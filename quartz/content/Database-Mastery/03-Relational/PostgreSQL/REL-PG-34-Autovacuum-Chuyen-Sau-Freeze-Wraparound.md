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
> 1. Bảng 1 tỷ hàng bị vacuum khi có bao nhiêu dead tuple trên PostgreSQL 16 và 19?
> 2. Vì sao thêm worker thường không làm autovacuum nhanh hơn?
> 3. Freeze giải bài toán số học nào?
> 4. Vì sao một transaction bị bỏ quên có thể làm **cả cụm** ngừng ghi?
> 5. Multixact cạn khác XID cạn ở đâu?
> 6. Khi database đã từ chối ghi, làm gì theo thứ tự nào?

> [!summary] TL;DR
> 1. Từ PostgreSQL 18, ngưỡng vacuum có trần `autovacuum_vacuum_max_threshold` (100 triệu) nên bảng khổng lồ không còn đợi 20% [REL18]; 16 không có trần này.
> 2. Cost limit mặc định 200 và delay 2 ms đặt **trần băng thông**, được **chia** giữa các worker.
> 3. XID 32-bit so sánh theo vòng; freeze đánh dấu hàng cũ là "luôn thấy được".
> 4. Mốc: ép autovacuum ở 200 triệu, failsafe 1,6 tỷ, cảnh báo khi còn 40 triệu (16) hoặc 100 triệu (19), từ chối khi còn 3 triệu.
> 5. Thứ chặn freeze là thứ giữ horizon: transaction dài, prepared transaction, replication slot.
> 6. Giới hạn tính theo database **cũ nhất**, kể cả `template0`.

---

## 0. Ẩn dụ: đồng hồ số chỉ có một vòng

XID giống số trên đồng hồ kim: "10 giờ" trước hay sau "2 giờ" chỉ có nghĩa nếu bạn biết hai mốc cách nhau dưới nửa vòng. Freeze là gỡ mốc giờ khỏi những giấy tờ đã quá cũ và đóng dấu "đã xong từ lâu", để kim đồng hồ quay tiếp mà không ai đọc nhầm.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> **Server và gói của lab.** PostgreSQL **16.16**, gói `16.16-0ubuntu0.24.04.1` từ kho Ubuntu 24.04 (noble-updates/security), máy ảo 2 vCPU, chạy lại ngày 2026-12-24. Kho PGDG `apt.postgresql.org` bị chính sách mạng của môi trường lab từ chối (HTTP 403), nên **không có lab nào chạy trên PostgreSQL 19**; hành vi chỉ có ở 19 được ghi rõ "chưa chạy" và dẫn tài liệu chính thức.
>
> **Quy ước nguồn.** `[MÃ]` trỏ tới danh mục nguồn cuối bài (URL đã mở khi soạn lại); `[LAB]` là số đo, plan, log của lab trong bài; đoạn **Hiện tượng** là kịch bản minh hoạ; ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn. Các phần tóm tắt, hỏi đáp và checklist nhắc lại nội dung đã dẫn nguồn ở thân bài.
>
> PostgreSQL **19** thêm: chấm điểm ưu tiên và view `pg_stat_autovacuum_scores`; autovacuum song song trên index (`autovacuum_max_parallel_workers`, mặc định 0); member của multixact thành 64-bit; cảnh báo wraparound bắt đầu khi còn **100 triệu** (trước là 40 triệu); `pg_get_multixact_stats()` [REL19][CFG19]. PostgreSQL **18** thêm `autovacuum_vacuum_max_threshold`, eager freezing và `autovacuum_worker_slots` [REL18]. **Không tính năng nào trong hai danh sách này được chạy.**

---

## 1. Autovacuum chọn việc thế nào

### 1.1 Ba ngưỡng

```text
vacuum  : dead      > min(max_threshold, 50 + 0.2 × reltuples)
insert  : inserted  > 1000 + 0.2 × reltuples × (phần CHƯA frozen của bảng)
analyze : thay đổi  > autovacuum_analyze_threshold + scale × reltuples
```

Công thức trên là của 19 [VAC19]. Ở **16** không có `max_threshold`, và ngưỡng insert là `1000 + 0.2 × reltuples` [VAC][AVC] (không nhân phần chưa frozen). Hai điểm hay bị bỏ sót ở bản mới (**chưa chạy**):
- `autovacuum_vacuum_max_threshold = 100.000.000` [CFG19]: bảng 1 tỷ hàng kích hoạt ở 100 triệu dead tuple thay vì 200 triệu như ở 16.
- Ngưỡng insert ở 19 nhân với **phần chưa frozen** [VAC19], nên bảng chỉ-insert đã frozen phần lớn được vacuum theo phần mới, không theo toàn bảng.

### 1.2 Điểm số (chỉ từ 19, chưa chạy)

Theo tài liệu 19 [VAC19]: trong một database, mỗi bảng có điểm bằng **thành phần lớn nhất** trong: tuổi XID so với `autovacuum_freeze_max_age`, tuổi multixact, dead tuple so với ngưỡng, insert so với ngưỡng, thay đổi so với ngưỡng analyze; mỗi thành phần có trọng số. Đặt mọi trọng số 0 thì quay về thứ tự trước 19. Database có nguy cơ wraparound được chọn trước. View `pg_stat_autovacuum_scores` cho xem điểm hiện tại.

---

## 2. Ngân sách I/O: cái hãm

![[Database-Mastery/assets/dbm-rel-pg-34-ngan-sach-cost.svg]]

VACUUM cộng điểm cost theo trang: trúng buffer 1, đọc ngoài buffer 2, làm bẩn trang 20; đủ `vacuum_cost_limit` (200) thì ngủ [RES]. Với autovacuum, thời gian ngủ là `autovacuum_vacuum_cost_delay` (2 ms) [AVC].

Suy ra trần lý thuyết (bỏ qua thời gian làm việc): 500 chu kỳ/giây × 200 = 100.000 đơn vị/giây, tức khoảng 390 MB/s nếu chỉ đọc trượt buffer, hoặc 39 MB/s nếu trang nào cũng bị làm bẩn. [RES][AVC]

**Cách chia** [AV][VAC]: `autovacuum_vacuum_cost_limit` (mặc định −1, lấy `vacuum_cost_limit`) được chia cho số worker tham gia cân bằng. Bảng nào có `autovacuum_vacuum_cost_limit` hoặc `cost_delay` **riêng** thì **bị loại khỏi phép chia** và dùng trọn giá trị của nó [AV][VAC19]. Nghĩa là đặt cost riêng cho một bảng không "lấy phần" của bảng khác mà **cộng thêm** vào tổng I/O.

Lab (16.16, hai bảng giống nhau, 200.000 dead tuple mỗi bảng, `VACUUM` thủ công, 3 lần): [LAB]

| `vacuum_cost_delay` | Thời gian |
|---|---|
| 2 ms | 7,7 – 11,3 s |
| 0 | 0,33 – 0,55 s |

Cùng một khối việc, chênh khoảng 20 lần trở lên, gần như toàn bộ là thời gian ngủ [LAB]. (`VACUUM` thủ công mặc định không hãm [RES]; tôi bật delay để mô phỏng.)

### 2.1 Bộ nhớ dead TID và bỏ qua dọn index

Danh sách TID chết nằm trong `autovacuum_work_mem`/`maintenance_work_mem`; ở 16 nó là mảng phẳng dùng tối đa 1 GB [RES]. Đầy thì phải chạy một lượt dọn **mọi index** rồi quét tiếp [LAZY]. Từ **PostgreSQL 17** (**chưa chạy**), mảng này được thay bằng **`TidStore`**, cấu trúc lưu TID trên radix tree (khoá là số block, giá trị là bitmap các offset) [TIDS]. `VACUUM` không còn bị giới hạn ngầm ở 1 GB khi `maintenance_work_mem`/`autovacuum_work_mem` đặt cao hơn, và `pg_stat_progress_vacuum` đổi sang đếm theo byte (`max_dead_tuple_bytes`, `dead_tuple_bytes`, `num_dead_item_ids`) [REL17]. Thông cáo phát hành nêu mức giảm bộ nhớ **tối đa** 20 lần [ANN17]; đó là mức trần, không phải mức điển hình.

Khi số trang có dead item dưới **2%** số trang của bảng, VACUUM bỏ qua pha dọn index [LAZY] (với điều kiện số TID chết còn nhỏ). Lab 16.16, xoá rải 200 hàng:

```text
index scan bypassed: 200 pages from table (0.97% of total) have 200 dead item identifiers
```

---

## 3. Freeze

### 3.1 Số học vòng

XID là số 32-bit. Với XID thường, "a trước b" được tính bằng hiệu **có dấu** modulo 2^32, nên mỗi XID chỉ so đúng được với khoảng 2 tỷ XID về mỗi phía. Một hàng chèn cách đây hơn 2^31 giao dịch mà vẫn mang `xmin` cũ sẽ bị coi là ở **tương lai** và biến mất khỏi mọi truy vấn. Freeze đặt cờ trên tuple để nó luôn được coi là cũ hơn mọi snapshot [VAC].

`relfrozenxid` (bảng) và `datfrozenxid` (database) là mốc "mọi XID cũ hơn đã được freeze". [VAC]

### 3.2 Ba chế độ VACUUM

| Chế độ | Trang được quét | Khi nào |
|---|---|---|
| Thường | Bỏ trang all-visible (và all-frozen) | Mặc định |
| Thường + eager scan (**từ 18, chưa chạy**) | Thêm một phần trang all-visible chưa frozen | `vacuum_max_eager_freeze_failure_rate = 0.03` [CFG19], theo vùng 4.096 block [LAZY19] |
| Aggressive | Mọi trang chưa all-frozen | Tuổi vượt `vacuum_freeze_table_age` (150 triệu) [VAC][CLI] |

`vacuum_freeze_min_age` (50 triệu) [CLI] tránh freeze sớm những hàng sắp bị sửa [VAC]. Eager scan (từ 18) freeze sớm một phần trang trong các lần vacuum thường, để lần aggressive sau được bỏ qua chúng, tức bớt dồn chi phí [VAC19].

### 3.3 Các mốc

![[Database-Mastery/assets/dbm-rel-pg-34-nguong-tuoi-xid.svg]]

- 200 triệu (`autovacuum_freeze_max_age` [AVC]): autovacuum chạy **kể cả khi đã tắt** [VAC].
- 1,6 tỷ (`vacuum_failsafe_age`): bỏ cost delay, bỏ việc không thiết yếu như dọn index, dùng toàn bộ shared buffers [CLI].
- Cảnh báo: còn 40 triệu ở 16 [VAC][VS], còn 100 triệu ở 19 [VAC19]. Còn 3 triệu: không cấp XID mới; transaction đang chạy và truy vấn chỉ đọc vẫn tiếp tục [VAC].

---

## 4. Multixact

Khi nhiều transaction cùng khoá một hàng (`FOR SHARE`, FK check), `xmax` chỉ chứa được một số, nên PostgreSQL cấp một **MultiXactId** trỏ tới danh sách thành viên [VAC]. Lab (16.16), hai phiên cùng `FOR SHARE` một hàng:

```text
SELECT xmax FROM m;                                -- 1   (multixact id, không phải XID)
SELECT * FROM pg_get_multixact_members('1');       -- 2 dòng, mode 'sh', hai xid của hai phiên
```

`pg_get_multixact_stats()` chỉ có từ 19 [REL19], chưa chạy.

Điểm khác với XID [VAC][AVC]:
- Ngưỡng ép riêng `autovacuum_multixact_freeze_max_age` = 400 triệu; theo `relminmxid`.
- Ở 16, khi vùng member quá lớn (hơn khoảng 10 GB), autovacuum chạy dày hơn; vùng này lớn tối đa khoảng 20 GB trước khi wraparound [VAC].
- Cạn MXID thì hệ thống từ chối sinh MXID mới [VAC]; cạn MXID chỉ chặn một phần giao dịch ghi (những giao dịch có row lock cần MXID), còn cạn XID chặn mọi giao dịch ghi [VAC].
- Trên 19, offset của member là 64-bit [REL19][CH], gỡ giới hạn cũ của **không gian member**; bản thân MultiXactId vẫn là số 32-bit nên vẫn có ngưỡng wraparound [CH].

Chi phí tranh chấp của multixact (SLRU) thuộc về bài REL-PG-37.

---

## 5. Những vấn đề hóc búa

### 5.1 Bảng nóng: autovacuum chạy liên tục mà dead tuple vẫn tăng

**Hiện tượng** (kịch bản). `last_autovacuum` mới, worker luôn bận, `n_dead_tup` chỉ đi lên.

**Nguyên nhân** (các khả năng). Tốc độ dọn bị trần cost khống chế [RES]; hoặc 3 worker đang kẹt trong các bảng lớn khác [VAC]; hoặc dead tuple chưa "chết hẳn" vì horizon [VAC].

**Phát hiện.** `pg_stat_progress_vacuum` (cột `phase`, `index_vacuum_count`) [MON]; dòng `are dead but not yet removable` trong log (`log_autovacuum_min_duration`) [LAB]; 19 có `pg_stat_autovacuum_scores` để thấy hàng đợi [VAC19].

**Xử lý, theo thứ tự** (◇ khuyến nghị). (1) Gỡ horizon. (2) Nâng `vacuum_cost_limit` hoặc `autovacuum_vacuum_cost_limit` toàn cục tới mức đĩa chịu được. (3) Mới tăng `autovacuum_max_workers` (từ 18, trong giới hạn `autovacuum_worker_slots`, mặc định thường 16 [CFG19]; mặc định của `max_workers` là 3 [AVC]). Tăng worker **mà không tăng cost limit** chỉ cắt nhỏ cùng chiếc bánh.

**Giới hạn còn lại.** Với quá nhiều index, pha dọn index là phần đắt; 19 cho phép song song hoá nó nhưng mặc định tắt [REL19][CFG19], và leader cùng các worker song song dùng cùng cost delay, chia chung cost limit [VAC19].

### 5.2 Đặt cost riêng cho "vài bảng quan trọng" rồi bão I/O

**Hiện tượng** (kịch bản). Sau khi tuning từng bảng, có lúc I/O nền vọt gấp nhiều lần.

**Nguyên nhân.** Mục 2: mỗi bảng có tham số riêng đứng ngoài cân bằng [AV]. Ba bảng đặt `cost_limit = 2000` chạy cùng lúc là 6000 cộng phần chung.

**Phát hiện.** `SELECT relname, reloptions FROM pg_class WHERE reloptions::text LIKE '%autovacuum_vacuum_cost%';` (đã chạy trên 16.16 [LAB])

**Xử lý** (◇ khuyến nghị). Ưu tiên chỉnh toàn cục; dùng tham số riêng cho ít bảng và tính tổng trường hợp xấu nhất.

### 5.3 "Anti-wraparound vacuum" nổ đúng giờ cao điểm

**Hiện tượng** (kịch bản). Một autovacuum ghi `(to prevent wraparound)` quét bảng vài trăm GB, không nhường khoá.

**Nguyên nhân.** Bảng tĩnh vẫn tích tuổi và cứ sau một khoảng XID lại bị ép vacuum [VAC]; ◇ hàng loạt bảng tạo cùng thời điểm (sau restore, migration) chạm 200 triệu gần như cùng lúc. Autovacuum thường bị huỷ khi có lệnh cần khoá xung đột, nhưng bản chống wraparound thì **không** [VAC], nên một `ALTER TABLE` xếp hàng sau nó kéo theo cả hàng truy vấn. Lab 16.16: `ALTER TABLE` chờ worker chống wraparound, `SELECT` đến sau lại bị `ALTER TABLE` chặn (`pg_blocking_pids`) tới khi hết `statement_timeout`; huỷ tay worker thì nó được phóng lại ngay sau đó (`autovacuum_naptime = 1s`) [LAB].

**Phát hiện** (đã chạy trên 16.16 [LAB]).

```sql
SELECT c.oid::regclass, age(relfrozenxid) AS xid_age, mxid_age(relminmxid) AS mxid_age,
       pg_size_pretty(pg_table_size(c.oid))
FROM pg_class c WHERE relkind IN ('r','m','t') ORDER BY xid_age DESC LIMIT 20;
```

**Xử lý** (◇ khuyến nghị). Chủ động `VACUUM (FREEZE)` bảng tĩnh ngoài giờ cao điểm; partition bảng lớn để autovacuum làm việc trên nhiều partition song song (một chuyên gia Cybertec khuyên trong phần bình luận [CYB]); `COPY … FREEZE` khi nạp mới. Đừng tắt hay huỷ nó lặp đi lặp lại: nó sẽ quay lại, muộn hơn và gấp hơn.

### 5.4 Một prepared transaction làm cả cụm ngừng ghi

**Lab (16.16).** Tạo `PREPARE TRANSACTION 'forgotten'`, dừng server, dùng `pg_resetwal -x` đẩy XID kế tiếp tới sát trần (chỉ làm trên cụm vứt đi [RW]), rồi chạy:

```text
ERROR:  database is not accepting commands to avoid wraparound data loss in database "template1"
HINT:  Stop the postmaster and vacuum that database in single-user mode.
       You might also need to commit or roll back old prepared transactions, or drop stale replication slots.

VACUUM (VERBOSE) t;
  WARNING: cutoff for removing and freezing tuples is far in the past
  WARNING: bypassing nonessential maintenance of table "postgres.public.t" as a failsafe after 0 index scans
  removable cutoff: 732, which was 2144499268 XIDs old when operation ended

SELECT datname, datfrozenxid FROM pg_database;
  postgres | 732      <- kẹt đúng ở XID của prepared transaction
```

**Nguyên nhân.** `VACUUM` chạy "thành công" nhưng không freeze được quá XID của transaction còn chưa kết thúc [LAB]; tài liệu yêu cầu giải quyết prepared transaction cũ trước [VAC].

**Thoát.**

![[Database-Mastery/assets/dbm-rel-pg-34-thoat-wraparound.svg]]

1. `COMMIT PREPARED 'forgotten'` (hoặc rollback).
2. `VACUUM` trong từng database kết nối được. `postgres` và `template1` về tuổi 0. [VAC][LAB]
3. `INSERT` **vẫn** lỗi, lần này chỉ đích danh `template0`, database không cho kết nối. [LAB]
4. Trong lần chạy này, sau khoảng 30 giây autovacuum tự xử lý `template0` (log ghi `automatic aggressive vacuum to prevent wraparound`); tuổi cả ba về 1 và `INSERT` chạy được [LAB]. Không cần single-user mode.

**Lưu ý về HINT.** Thông báo vẫn gợi ý single-user mode, nhưng ngay tài liệu 16 nói gợi ý đó không đúng: không cần dừng server, cứ `VACUUM` khi đang chạy, và lý do duy nhất để dùng single-user mode là muốn `TRUNCATE`/`DROP` bảng không cần nữa [VAC]. Tài liệu cũng dặn **không** dùng `VACUUM FULL` và `VACUUM FREEZE` [VAC].

### 5.5 Replication slot và replica giữ horizon

**Hiện tượng** (kịch bản). Không có transaction dài nào trên primary mà vẫn không dọn được.

**Nguyên nhân.** Slot giữ `xmin`/`catalog_xmin` [VAC]; `hot_standby_feedback` báo cho primary về truy vấn đang chạy trên standby, đổi lại có thể gây bloat trên primary [HSF].

**Phát hiện** (đã chạy trên 16.16 [LAB]).

```sql
SELECT 'xact' src, pid::text id, age(backend_xmin) FROM pg_stat_activity WHERE backend_xmin IS NOT NULL
UNION ALL SELECT 'slot', slot_name, age(coalesce(xmin, catalog_xmin)) FROM pg_replication_slots
UNION ALL SELECT '2pc', gid, age(transaction) FROM pg_prepared_xacts
ORDER BY 3 DESC NULLS LAST;
```

**Xử lý.** Xoá slot bỏ hoang (replica tương ứng có thể phải dựng lại [VAC]); `max_slot_wal_keep_size` chỉ gỡ horizon gián tiếp: khi slot tụt quá giới hạn WAL và bị invalidate, `xmin` của nó không còn được tính [SLOT]; nó không giới hạn theo tuổi XID. ◇ Đặt giới hạn thời gian transaction; cảnh báo theo **tuổi**, không theo thời gian.

### 5.6 Failsafe là phanh khẩn, không phải kế hoạch

Khi failsafe bật, vacuum chạy hết tốc lực và bỏ dọn index [CLI]. Bạn đổi dead index entry còn lại và một đợt I/O không hãm [CLI] lấy việc tránh ngừng ghi. Nếu từng thấy dòng `as a failsafe` trong log, hãy coi là sự cố cần phân tích, và chạy vacuum đầy đủ sau đó để dọn index.

### 5.7 Cảnh báo theo mốc nào

◇ Mặc định ép ở 200 triệu nghĩa là tuổi dao động quanh đó là **bình thường**. Đặt cảnh báo cao hơn hẳn (ví dụ 500 triệu: "autovacuum không theo kịp"; 1 tỷ: "gọi người"). Đây là ngưỡng gợi ý, không phải chuẩn. Đừng đợi `WARNING` của server: lúc đó chỉ còn 40 triệu ở 16 (100 triệu ở 19), với tải 20.000 giao dịch ghi mỗi giây là khoảng 33 phút (83 phút ở 19).

---

## 6. Hiểu lầm thường gặp

> [!question]- "Tắt autovacuum thì không có vacuum nào chạy"
> Chống wraparound vẫn chạy [VAC].

> [!question]- "Tăng `autovacuum_max_workers` là dọn nhanh gấp đôi"
> Cost limit được chia [AV].

> [!question]- "Tăng `autovacuum_freeze_max_age` là hết lo"
> Chỉ hoãn. Theo tài liệu, nhược điểm duy nhất của việc tăng là `pg_xact` và `pg_commit_ts` lớn hơn (khoảng 0,5 GB và 20 GB ở mức tối đa) [VAC]. ◇ Theo số học, khoảng cách còn lại từ lúc bị ép vacuum tới wraparound cũng ngắn đi, nên có ít thời gian xử lý hơn nếu autovacuum không theo kịp.

> [!question]- "Database của tôi ổn thì không lo"
> Giới hạn theo database cũ nhất trong cụm (lab 5.4) [LAB].

> [!question]- "`VACUUM` không báo lỗi nghĩa là đã freeze"
> Xem `new relfrozenxid` và `removable cutoff`.

---

## 7. Phòng thí nghiệm

```sql
-- 16.16: hãm cost và bỏ qua index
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

Lab wraparound (16.16, chỉ trên cụm dùng một lần, `max_prepared_transactions > 0`): prepare một transaction; `pg_ctl stop`; tạo file segment `pg_xact` toàn số 0 cho XID đích; `pg_resetwal -x <XID>`; khởi động lại. Lưu ý dung lượng: vì còn prepared transaction cũ, lúc khởi động server ghi `pg_subtrans` cho cả dải XID từ đó đến XID mới, khoảng 8,6 GB trong lab; thiếu đĩa thì server không lên được [LAB]. `pg_resetwal` chỉ là phương án cuối cùng cho cụm hỏng [RW]; **không bao giờ** chạy để thử trên cụm thật.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng 2 tỷ hàng, mặc định. Bao nhiêu dead tuple thì vacuum?
> Trên 19: 100 triệu (trần `max_threshold`). Trên 16: 400 triệu (50 + 0,2 × 2 tỷ).

> [!question]- Câu 2. Cost limit 200, 4 worker trên 4 bảng không có tham số riêng. Mỗi worker?
> 50.

> [!question]- Câu 3. Vì sao đã `COMMIT PREPARED` và vacuum database của mình mà vẫn không ghi được?
> Database khác (kể cả `template0`) còn `datfrozenxid` cũ.

> [!question]- Câu 4. Khác nhau giữa cạn MXID và cạn XID?
> Cạn MXID chỉ chặn một phần giao dịch ghi (row lock cần MXID); cạn XID chặn mọi giao dịch ghi [VAC].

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
| Mốc cảnh báo/từ chối (16), thủ tục khôi phục, multixact, freeze, cân bằng cost | VAC |
| Công thức ngưỡng và điểm số của 19, cảnh báo 100 triệu | VAC19 |
| Mặc định autovacuum (16) | AVC |
| Cost vacuum, bộ nhớ (16) | RES |
| Freeze age, failsafe (16) | CLI |
| Ngưỡng XID trong mã 16 | VS |
| Mặc định tham số mới | CFG19 |
| Tính năng của 18 | REL18 |
| PG 17: bỏ giới hạn ngầm 1 GB của `VACUUM`; đổi tên/thêm cột `pg_stat_progress_vacuum` | REL17 |
| `TidStore` lưu TID trên radix tree, khoá là số block, giá trị là bitmap offset | TIDS |
| Bộ nhớ cho vacuum giảm tối đa 20 lần ở PG 17 | ANN17 |
| `pg_resetwal` | RW |
| Cân bằng cost, bảng có tham số riêng đứng ngoài | AV |
| Bỏ qua index dưới 2% trang (16) | LAZY |
| Vùng eager scan 4.096 block (19) | LAZY19 |
| Thay đổi 19 | REL19 |
| `MultiXactOffset` là `uint64` | CH |
| Gợi ý partition bảng lớn (bình luận trong bài 2017, trang sửa đổi 2026) | CYB |
| Cột của view tiến độ vacuum | MON |
| `hot_standby_feedback` | HSF |
| Slot bị invalidate không còn giữ `xmin` | SLOT |
| Mọi số đo, log | LAB: lab của tôi, PostgreSQL 16.16 (gói Ubuntu), 2026-12-24, không có URL |

- **VAC** — https://www.postgresql.org/docs/16/routine-vacuuming.html (đối chiếu nguyên văn tại https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/maintenance.sgml)
- **VAC19** — https://www.postgresql.org/docs/19/routine-vacuuming.html (đối chiếu nguyên văn tại https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/maintenance.sgml)
- **AVC** — https://www.postgresql.org/docs/16/runtime-config-autovacuum.html
- **RES** — https://www.postgresql.org/docs/16/runtime-config-resource.html
- **CLI** — https://www.postgresql.org/docs/16/runtime-config-client.html
- **CFG19** — https://www.postgresql.org/docs/19/runtime-config-vacuum.html
- **REL18** — https://www.postgresql.org/docs/release/18.0/
- **REL17** — https://www.postgresql.org/docs/release/17.0/
- **TIDS** — Mã nguồn PostgreSQL nhánh `REL_17_STABLE`, `src/backend/access/common/tidstore.c` (chú thích đầu file): https://github.com/postgres/postgres/blob/REL_17_STABLE/src/backend/access/common/tidstore.c
- **ANN17** — Thông cáo *PostgreSQL 17 Released!*: https://www.postgresql.org/about/news/postgresql-17-released-2936/
- **RW** — https://www.postgresql.org/docs/16/app-pgresetwal.html
- **VS** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/varsup.c
- **REL19** — https://www.postgresql.org/docs/19/release-19.html
- **AV** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/postmaster/autovacuum.c
- **LAZY** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/heap/vacuumlazy.c
- **LAZY19** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/heap/vacuumlazy.c
- **CH** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/c.h
- **CYB** — https://www.cybertec-postgresql.com/en/autovacuum-wraparound-protection-in-postgresql/
- **MON** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/monitoring.sgml
- **HSF** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/config.sgml
- **SLOT** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/replication/slot.c

> Lưu ý trung thực: (1) Mọi điểm ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn. (2) Trần 390/39 MB/s là phép tính từ tham số, không phải số đo. (3) Lab wraparound dùng XID giả lập bằng `pg_resetwal`. (4) Thời gian chờ autovacuum xử lý `template0` phụ thuộc `autovacuum_naptime`. (5) Không tính năng nào của 18/19 được chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
