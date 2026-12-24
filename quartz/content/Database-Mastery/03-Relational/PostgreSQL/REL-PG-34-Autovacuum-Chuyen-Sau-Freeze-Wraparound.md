---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 38 min
tags: [database, database-mastery, postgresql, autovacuum, freeze, xid-wraparound, multixact, failsafe, learning]
aliases: [Autovacuum tuning, XID wraparound, Multixact wraparound, Vacuum freeze, vacuum_cost_delay, pg_stat_autovacuum_scores]
---

# REL-PG-34 — Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound

> **Bài này dành cho ai?** Bạn đã hiểu dead tuple, HOT, visibility map và ba pha của `VACUUM` (xem các bài heap/MVCC đã có). Bài này không lặp lại chúng, mà trả lời: autovacuum **chọn việc** thế nào, **bị hãm** ra sao, **freeze** khi nào, và khi mọi thứ sụp thì thoát ra bằng cách nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Bảng 1 tỷ hàng bị vacuum khi có bao nhiêu dead tuple trên PostgreSQL 19?
> 2. Vì sao thêm worker thường không làm autovacuum nhanh hơn?
> 3. Freeze giải bài toán số học nào?
> 4. Vì sao một transaction bị bỏ quên có thể làm **cả cụm** ngừng ghi?
> 5. Multixact cạn khác XID cạn ở đâu?
> 6. Khi database đã từ chối ghi, làm gì theo thứ tự nào?

> [!summary] TL;DR
> 1. Ngưỡng vacuum có trần `autovacuum_vacuum_max_threshold` (100 triệu) nên bảng khổng lồ không còn đợi 20%.
> 2. Cost limit mặc định 200 và delay 2 ms đặt **trần băng thông**, được **chia** giữa các worker.
> 3. XID 32-bit so sánh theo vòng; freeze đánh dấu hàng cũ là "luôn thấy được".
> 4. Mốc: ép autovacuum ở 200 triệu, failsafe 1,6 tỷ, cảnh báo khi còn 100 triệu, từ chối khi còn 3 triệu.
> 5. Thứ chặn freeze là thứ giữ horizon: transaction dài, prepared transaction, replication slot.
> 6. Giới hạn tính theo database **cũ nhất**, kể cả `template0`.

---

## 0. Ẩn dụ: đồng hồ số chỉ có một vòng

XID giống số trên đồng hồ kim: "10 giờ" trước hay sau "2 giờ" chỉ có nghĩa nếu bạn biết hai mốc cách nhau dưới nửa vòng. Freeze là gỡ mốc giờ khỏi những giấy tờ đã quá cũ và đóng dấu "đã xong từ lâu", để kim đồng hồ quay tiếp mà không ai đọc nhầm.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL **19** thêm: chấm điểm ưu tiên và view `pg_stat_autovacuum_scores`; autovacuum song song trên index (`autovacuum_max_parallel_workers`, mặc định 0); member của multixact thành 64-bit; cảnh báo wraparound bắt đầu khi còn **100 triệu** (trước là 40 triệu) [REL19]. Lab vacuum chạy trên **19.0**; lab wraparound chạy trên **16.16** vì cần `pg_resetwal` (bản 19 tôi có không kèm công cụ này), nên câu chữ lỗi và ngưỡng cảnh báo trong lab là của 16.

---

## 1. Autovacuum chọn việc thế nào

### 1.1 Ba ngưỡng

```text
vacuum  : dead      > min(max_threshold, 50 + 0.2 × reltuples)
insert  : inserted  > 1000 + 0.2 × reltuples × (phần CHƯA frozen của bảng)
analyze : thay đổi  > autovacuum_analyze_threshold + scale × reltuples
```

[VAC][CFG]. Hai điểm hay bị bỏ sót:
- `autovacuum_vacuum_max_threshold = 100.000.000`: bảng 1 tỷ hàng kích hoạt ở 100 triệu dead tuple thay vì 200 triệu.
- Ngưỡng insert nhân với **phần chưa frozen**, nên bảng chỉ-insert đã frozen phần lớn được vacuum theo phần mới, không theo toàn bảng.

### 1.2 Điểm số (19)

Trong một database, mỗi bảng có điểm bằng **thành phần lớn nhất** trong: tuổi XID so với `autovacuum_freeze_max_age`, tuổi multixact, dead tuple so với ngưỡng, insert so với ngưỡng, thay đổi so với ngưỡng analyze; mỗi thành phần có trọng số. Đặt mọi trọng số 0 thì quay về thứ tự trước 19 [VAC]. Database có nguy cơ wraparound được chọn trước [VAC].

Lab (19.0): bảng 10.000 hàng, xoá 3.000, `scale_factor = 0.01`, `threshold = 10`:

```text
 relname | score | xid    | vac   | ins  | do_vacuum
 s       | 27.27 | 0.0000 | 27.27 | 3.33 | f
```

27,27 = 3000 / (10 + 0,01 × 10000). `do_vacuum = f` vì bảng đặt `autovacuum_enabled = off`: view chấm điểm cả bảng sẽ không được dọn.

---

## 2. Ngân sách I/O: cái hãm

![[Database-Mastery/assets/dbm-rel-pg-34-ngan-sach-cost.svg]]

VACUUM cộng điểm cost theo trang: trúng buffer 1, đọc ngoài buffer 2, làm bẩn trang 20. Đủ `vacuum_cost_limit` (200) thì ngủ `autovacuum_vacuum_cost_delay` (2 ms) [CFG].

Suy ra trần lý thuyết (bỏ qua thời gian làm việc): 500 chu kỳ/giây × 200 = 100.000 đơn vị/giây, tức khoảng 390 MB/s nếu chỉ đọc trượt buffer, hoặc 39 MB/s nếu trang nào cũng bị làm bẩn.

**Cách chia** [AV]: `autovacuum_vacuum_cost_limit` (mặc định −1, lấy `vacuum_cost_limit`) được chia cho số worker tham gia cân bằng. Bảng nào có `autovacuum_vacuum_cost_limit` hoặc `cost_delay` **riêng** thì **bị loại khỏi phép chia** và dùng trọn giá trị của nó. Nghĩa là đặt cost riêng cho một bảng không "lấy phần" của bảng khác mà **cộng thêm** vào tổng I/O.

Lab (19.0, hai bảng giống nhau, 200.000 dead tuple mỗi bảng, `VACUUM` thủ công):

| `vacuum_cost_delay` | Thời gian |
|---|---|
| 2 ms | 11,35 s |
| 0 | 0,62 s |

Cùng một khối việc, chênh 18 lần, gần như toàn bộ là thời gian ngủ. (`VACUUM` thủ công mặc định không hãm; tôi bật delay để mô phỏng.)

### 2.1 Bộ nhớ dead TID và bỏ qua dọn index

Danh sách TID chết nằm trong `autovacuum_work_mem`/`maintenance_work_mem`; đầy thì phải chạy một lượt dọn **mọi index** rồi quét tiếp. `VACUUM VERBOSE` in `memory usage: dead item storage … across N reset`.

Khi số trang có dead item dưới **2%** số trang của bảng, VACUUM bỏ qua pha dọn index [LAZY]. Lab: xoá rải 200 hàng:

```text
index scan bypassed: 200 pages from table (0.97% of total) have 200 dead item identifiers
```

---

## 3. Freeze

### 3.1 Số học vòng

XID là số 32-bit. Với XID thường, "a trước b" được tính bằng hiệu **có dấu** modulo 2^32, nên mỗi XID chỉ so đúng được với khoảng 2 tỷ XID về mỗi phía. Một hàng chèn cách đây hơn 2^31 giao dịch mà vẫn mang `xmin` cũ sẽ bị coi là ở **tương lai** và biến mất khỏi mọi truy vấn. Freeze đặt cờ trên tuple để nó luôn được coi là cũ hơn mọi snapshot [VAC].

`relfrozenxid` (bảng) và `datfrozenxid` (database) là mốc "mọi XID cũ hơn đã được freeze".

### 3.2 Ba chế độ VACUUM

| Chế độ | Trang được quét | Khi nào |
|---|---|---|
| Thường | Bỏ trang all-visible (và all-frozen) | Mặc định |
| Thường + eager scan | Thêm một phần trang all-visible chưa frozen | `vacuum_max_eager_freeze_failure_rate = 0.03`, theo vùng 4.096 block [CFG][LAZY] |
| Aggressive | Mọi trang chưa all-frozen | Tuổi vượt `vacuum_freeze_table_age` |

`vacuum_freeze_min_age` (50 triệu) tránh freeze sớm những hàng sắp bị sửa. Eager scan tồn tại để **trải** chi phí freeze ra các lần vacuum thường, thay vì dồn vào một lần aggressive khổng lồ.

### 3.3 Các mốc

![[Database-Mastery/assets/dbm-rel-pg-34-nguong-tuoi-xid.svg]]

- 200 triệu (`autovacuum_freeze_max_age`): autovacuum chạy **kể cả khi đã tắt** [VAC].
- 1,6 tỷ (`vacuum_failsafe_age`): bỏ cost delay, bỏ việc không thiết yếu như dọn index, dùng toàn bộ shared buffers [CFG].
- Còn 100 triệu: cảnh báo. Còn 3 triệu: không cấp XID mới; transaction đang chạy và truy vấn chỉ đọc vẫn tiếp tục [VAC].

---

## 4. Multixact

Khi nhiều transaction cùng khoá một hàng (`FOR SHARE`, FK check), `xmax` chỉ chứa được một số, nên PostgreSQL cấp một **MultiXactId** trỏ tới danh sách thành viên. Lab (19.0), hai phiên cùng `FOR SHARE` một hàng:

```text
SELECT xmax FROM m;                      -- 1   (đây là multixact id, không phải XID)
SELECT * FROM pg_get_multixact_stats();  -- num_mxids 1, num_members 2, members_size 10
```

Điểm khác với XID [VAC][CFG]:
- Ngưỡng ép riêng `autovacuum_multixact_freeze_max_age` = 400 triệu; theo `relminmxid`.
- Khi vùng member quá lớn (khoảng 2 tỷ entry, ~10 GB), autovacuum chạy dày hơn.
- Cạn MXID chỉ chặn giao dịch cần tạo row-lock kiểu multixact; cạn XID chặn mọi lệnh ghi.
- Trên 19, offset của member là 64-bit [REL19][CH], gỡ giới hạn cũ của **không gian member**; bản thân MultiXactId vẫn có ngưỡng wraparound.

Chi phí tranh chấp của multixact (SLRU) thuộc về bài REL-PG-37.

---

## 5. Những vấn đề hóc búa

### 5.1 Bảng nóng: autovacuum chạy liên tục mà dead tuple vẫn tăng

**Hiện tượng.** `last_autovacuum` mới, worker luôn bận, `n_dead_tup` chỉ đi lên.

**Nguyên nhân.** Tốc độ dọn bị trần cost khống chế; hoặc 3 worker đang kẹt trong các bảng lớn khác; hoặc dead tuple chưa "chết hẳn" vì horizon.

**Phát hiện.** `pg_stat_progress_vacuum` (pha, `index_vacuum_count`); dòng `are dead but not yet removable` trong log (`log_autovacuum_min_duration`); 19 có `pg_stat_autovacuum_scores` để thấy hàng đợi.

**Xử lý, theo thứ tự.** (1) Gỡ horizon. (2) Nâng `vacuum_cost_limit` hoặc `autovacuum_vacuum_cost_limit` toàn cục tới mức đĩa chịu được. (3) Mới tăng `autovacuum_max_workers` (trong giới hạn `autovacuum_worker_slots`, mặc định thường 16 [CFG]). Tăng worker **mà không tăng cost limit** chỉ cắt nhỏ cùng chiếc bánh.

**Giới hạn còn lại.** Với quá nhiều index, pha dọn index là phần đắt; 19 cho phép song song hoá nó nhưng mặc định tắt, và các worker song song cũng chịu chung cost delay [REL19][CFG].

### 5.2 Đặt cost riêng cho "vài bảng quan trọng" rồi bão I/O

**Hiện tượng.** Sau khi tuning từng bảng, có lúc I/O nền vọt gấp nhiều lần.

**Nguyên nhân.** Mục 2: mỗi bảng có tham số riêng đứng ngoài cân bằng [AV]. Ba bảng đặt `cost_limit = 2000` chạy cùng lúc là 6000 cộng phần chung.

**Phát hiện.** `SELECT relname, reloptions FROM pg_class WHERE reloptions::text LIKE '%autovacuum_vacuum_cost%';`

**Xử lý.** Ưu tiên chỉnh toàn cục; dùng tham số riêng cho ít bảng và tính tổng trường hợp xấu nhất.

### 5.3 "Anti-wraparound vacuum" nổ đúng giờ cao điểm

**Hiện tượng.** Một autovacuum ghi `(to prevent wraparound)` quét bảng vài trăm GB, không nhường khoá.

**Nguyên nhân.** Bảng nạp một lần rồi ít đổi tích tuổi đều; hàng loạt bảng tạo cùng thời điểm (sau restore, migration) chạm 200 triệu gần như cùng lúc. Autovacuum thường bị huỷ khi có lệnh cần khoá xung đột, nhưng bản chống wraparound thì **không** [VAC], nên một `ALTER TABLE` xếp hàng sau nó kéo theo cả hàng truy vấn.

**Phát hiện.**

```sql
SELECT c.oid::regclass, age(relfrozenxid) AS xid_age, mxid_age(relminmxid) AS mxid_age,
       pg_size_pretty(pg_table_size(c.oid))
FROM pg_class c WHERE relkind IN ('r','m','t') ORDER BY xid_age DESC LIMIT 20;
```

**Xử lý.** Chủ động `VACUUM (FREEZE)` bảng tĩnh ngoài giờ cao điểm; partition theo thời gian để mỗi lần chỉ freeze một phần [CYB]; `COPY … FREEZE` khi nạp mới. ◇ Đừng tắt hay huỷ nó lặp đi lặp lại: nó sẽ quay lại, muộn hơn và gấp hơn [CYB].

### 5.4 Một prepared transaction làm cả cụm ngừng ghi

**Lab (16.16).** Tạo `PREPARE TRANSACTION 'forgotten'`, dừng server, dùng `pg_resetwal -x` đẩy XID kế tiếp tới sát trần (chỉ làm trên cụm vứt đi), rồi chạy:

```text
ERROR:  database is not accepting commands to avoid wraparound data loss in database "template1"
HINT:  Stop the postmaster and vacuum that database in single-user mode.
       You might also need to commit or roll back old prepared transactions, or drop stale replication slots.

VACUUM (VERBOSE) t;
  WARNING: cutoff for removing and freezing tuples is far in the past
  WARNING: bypassing nonessential maintenance ... as a failsafe after 0 index scans
  new relfrozenxid: 731          <- kẹt đúng ở XID của prepared transaction
```

**Nguyên nhân.** VACUUM không thể freeze quá XID của transaction còn chưa kết thúc. `VACUUM` chạy "thành công" nhưng mốc gần như không nhích.

**Thoát.**

![[Database-Mastery/assets/dbm-rel-pg-34-thoat-wraparound.svg]]

1. `COMMIT PREPARED 'forgotten'` (hoặc rollback).
2. `VACUUM` trong từng database kết nối được. `postgres` và `template1` về tuổi 0.
3. `INSERT` **vẫn** lỗi, lần này chỉ đích danh `template0`, database không cho kết nối.
4. Sau chừng hai phút, autovacuum tự xử lý `template0`; tuổi cả ba về nhỏ và `INSERT 0 1` chạy được. Không cần single-user mode.

**Lưu ý về HINT.** Bản 16 còn gợi ý single-user mode; docs 19 nói chỉ cần dừng postmaster/single-user khi muốn `TRUNCATE`/`DROP` bảng không cần nữa, còn lại cứ `VACUUM` khi server đang chạy [VAC]. Docs cũng dặn **không** dùng `VACUUM FULL` (cần XID) và không cần `VACUUM FREEZE` [VAC].

### 5.5 Replication slot và replica giữ horizon

**Hiện tượng.** Không có transaction dài nào trên primary mà vẫn không dọn được.

**Nguyên nhân.** Slot giữ `xmin`/`catalog_xmin`; `hot_standby_feedback` cho truy vấn dài trên replica đẩy xmin về primary.

**Phát hiện.**

```sql
SELECT 'xact' src, pid::text id, age(backend_xmin) FROM pg_stat_activity WHERE backend_xmin IS NOT NULL
UNION ALL SELECT 'slot', slot_name, age(coalesce(xmin, catalog_xmin)) FROM pg_replication_slots
UNION ALL SELECT '2pc', gid, age(transaction) FROM pg_prepared_xacts
ORDER BY 3 DESC NULLS LAST;
```

**Xử lý.** Xoá slot bỏ hoang (replica tương ứng có thể phải dựng lại [VAC]); giới hạn WAL giữ lại và thời gian transaction; cảnh báo theo **tuổi**, không theo thời gian.

### 5.6 Failsafe là phanh khẩn, không phải kế hoạch

Khi failsafe bật, vacuum chạy hết tốc lực và bỏ dọn index [CFG]. Bạn đổi dead index entry còn lại và một đợt I/O không hãm lấy việc tránh ngừng ghi. Nếu từng thấy dòng `as a failsafe` trong log, hãy coi là sự cố cần phân tích, và chạy vacuum đầy đủ sau đó để dọn index.

### 5.7 Cảnh báo theo mốc nào

Mặc định ép ở 200 triệu nghĩa là tuổi dao động quanh đó là **bình thường** [CYB]. Đặt cảnh báo cao hơn hẳn (ví dụ 500 triệu: "autovacuum không theo kịp"; 1 tỷ: "gọi người"). Đây là ngưỡng gợi ý, không phải chuẩn. Đừng đợi `WARNING` của server: lúc đó chỉ còn 100 triệu, với tải 20.000 giao dịch ghi mỗi giây là khoảng 83 phút.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Tắt autovacuum thì không có vacuum nào chạy"
> Chống wraparound vẫn chạy [VAC].

> [!question]- "Tăng `autovacuum_max_workers` là dọn nhanh gấp đôi"
> Cost limit được chia [AV].

> [!question]- "Tăng `autovacuum_freeze_max_age` là hết lo"
> Chỉ hoãn; `pg_xact` và `pg_commit_ts` lớn hơn (khoảng 0,5 GB và 20 GB ở mức tối đa [VAC]) và quỹ thời gian khi sự cố ngắn lại.

> [!question]- "Database của tôi ổn thì không lo"
> Giới hạn theo database cũ nhất trong cụm (lab 5.4).

> [!question]- "`VACUUM` không báo lỗi nghĩa là đã freeze"
> Xem `new relfrozenxid` và `removable cutoff`.

---

## 7. Phòng thí nghiệm

```sql
-- 19.0: hãm cost và bỏ qua index
CREATE TABLE a(id int PRIMARY KEY, v int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO a SELECT g,0,repeat('x',100) FROM generate_series(1,1000000) g;
CREATE TABLE b (LIKE a INCLUDING ALL); INSERT INTO b SELECT * FROM a;
ALTER TABLE b SET (autovacuum_enabled=off);
VACUUM ANALYZE a, b;
UPDATE a SET v=1 WHERE id%5=0; UPDATE b SET v=1 WHERE id%5=0; CHECKPOINT;
\timing on
SET vacuum_cost_delay=2; VACUUM a;
SET vacuum_cost_delay=0; VACUUM b;
DELETE FROM b WHERE id%5000=7; VACUUM (VERBOSE) b;   -- index scan bypassed
```

Lab wraparound (chỉ trên cụm dùng một lần, `max_prepared_transactions > 0`): prepare một transaction; `pg_ctl stop`; tạo file segment `pg_xact` toàn số 0 cho XID đích; `pg_resetwal -x <XID>`; khởi động lại. `pg_resetwal` có thể phá dữ liệu; **không bao giờ** chạy trên cụm thật.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng 2 tỷ hàng, mặc định 19. Bao nhiêu dead tuple thì vacuum?
> 100 triệu (trần `max_threshold`), không phải 400 triệu.

> [!question]- Câu 2. Cost limit 200, 4 worker trên 4 bảng không có tham số riêng. Mỗi worker?
> 50.

> [!question]- Câu 3. Vì sao đã `COMMIT PREPARED` và vacuum database của mình mà vẫn không ghi được?
> Database khác (kể cả `template0`) còn `datfrozenxid` cũ.

> [!question]- Câu 4. Khác nhau giữa cạn MXID và cạn XID?
> MXID chỉ chặn lệnh cần tạo multixact; XID chặn mọi lệnh ghi.

> [!question]- Câu 5. Autovacuum `(to prevent wraparound)` đang chặn một `ALTER TABLE`. Huỷ nó?
> Nó không tự nhường. Huỷ `ALTER TABLE` để gỡ hàng đợi, để vacuum chạy xong, rồi chạy DDL với `lock_timeout`.

---

## 9. Checklist

- [ ] Giám sát tuổi XID và MXID theo database và bảng.
- [ ] Cảnh báo tuổi của transaction, prepared transaction, slot.
- [ ] Biết tổng I/O xấu nhất của autovacuum, kể cả bảng có cost riêng.
- [ ] Bảng tĩnh lớn có lịch `VACUUM (FREEZE)` ngoài giờ.
- [ ] `log_autovacuum_min_duration` đủ thấp để thấy lượt dọn đáng kể.
- [ ] Có runbook thoát wraparound, đã tập trên cụm thử.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Công thức ngưỡng, điểm số, mốc cảnh báo/từ chối, thủ tục khôi phục, multixact | VAC |
| Mặc định tham số, failsafe | CFG |
| Cân bằng cost, bảng có tham số riêng đứng ngoài | AV |
| Bỏ qua index dưới 2% trang, vùng eager scan 4.096 block | LAZY |
| Thay đổi 19 | REL19 |
| `MultiXactOffset` là `uint64` | CH |
| Góc nhìn thực hành về anti-wraparound (bài 2017, trang ghi sửa đổi 2026) | CYB |
| Mọi số đo, log | Lab của tôi (19.0 và 16.16), 2026-12-24 |

- **VAC** — https://www.postgresql.org/docs/19/routine-vacuuming.html
- **CFG** — https://www.postgresql.org/docs/19/runtime-config-vacuum.html
- **REL19** — https://www.postgresql.org/docs/19/release-19.html
- **AV** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/postmaster/autovacuum.c
- **LAZY** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/heap/vacuumlazy.c
- **CH** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/c.h
- **CYB** — https://www.cybertec-postgresql.com/en/autovacuum-wraparound-protection-in-postgresql/

> Lưu ý trung thực: (1) ◇ Gợi ý `COPY … FREEZE`. (2) Trần 390/39 MB/s là phép tính từ tham số, không phải số đo. (3) Lab wraparound dùng XID giả lập bằng `pg_resetwal` trên 16.16; câu chữ và ngưỡng khác ở 19. (4) Thời gian hai phút để autovacuum xử lý `template0` phụ thuộc `autovacuum_naptime`.
