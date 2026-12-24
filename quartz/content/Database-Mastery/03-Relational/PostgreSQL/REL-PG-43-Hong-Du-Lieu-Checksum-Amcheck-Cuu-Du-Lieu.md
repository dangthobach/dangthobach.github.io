---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, corruption, checksum, amcheck, pg-resetwal, recovery, learning]
aliases: [PostgreSQL data corruption, Data checksums, pg_amcheck, pg_surgery, zero_damaged_pages, pg_resetwal]
---

# REL-PG-43 — Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal

> **Bài này dành cho ai?** Bạn biết backup và crash recovery. Bài này nói về trường hợp chúng không đủ: dữ liệu trên đĩa sai, mà server vẫn chạy và vẫn trả lời.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation]] (index hỏng do collation), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh]] (`fsync`).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Data checksum bảo vệ cái gì và kiểm khi nào?
> 2. Vì sao `count(*)` trả đúng trên một bảng đang hỏng?
> 3. `bt_index_check` báo sạch có nghĩa index đúng không?
> 4. `zero_damaged_pages` làm gì với dữ liệu trên đĩa?
> 5. Vì sao sau `pg_resetwal` phải dump và `initdb` lại?
> 6. Việc đầu tiên khi nghi hỏng dữ liệu là gì?

> [!summary] TL;DR
> 1. Checksum phát hiện byte đổi **khi trang được đọc từ đĩa**; không sửa được.
> 2. Trang không ai đọc thì hỏng nằm im; index-only scan có thể không chạm heap.
> 3. `amcheck` kiểm cấu trúc và tính nhất quán; nó chỉ chứng minh được **có** hỏng, không chứng minh được không hỏng.
> 4. Nguồn khôi phục tốt nhất là standby khoẻ hoặc backup + PITR, không phải sửa tại chỗ.
> 5. `zero_damaged_pages`, `pg_surgery`, `pg_resetwal` đều đánh đổi dữ liệu lấy khả năng truy cập.
> 6. Trước mọi thao tác: chép nguyên data directory.

---

## 0. Ẩn dụ

Kho lưu trữ có tem niêm phong trên từng hộp. Tem rách cho biết hộp bị mở, không cho biết nội dung đúng ban đầu là gì. Hộp không ai lấy ra thì tem rách cũng không ai thấy. Và nếu đốt cuốn sổ giao nhận để kho "mở cửa lại được", bạn không còn biết hộp nào đang dở dang.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16**.
> - **18:** `initdb` bật data checksum mặc định (tắt bằng `--no-data-checksums`); thêm `gin_index_check()`. `pg_upgrade` đòi hai cluster cùng thiết lập checksum. [S2]
> - Cluster tạo bằng bản ≤17 thường **không** có checksum trừ khi đã chọn; kiểm tra bằng `SHOW data_checksums`.

---

## 2. Hỏng đến từ đâu

- Phần cứng: đĩa, controller, RAM không ECC.
- Phần mềm dưới database: firmware, filesystem, lớp ảo hoá, `fsync` không được tôn trọng.
- Vận hành: tắt `fsync`/`full_page_writes`, xoá file trong `pg_wal`, chép data directory khi server đang chạy mà không dùng quy trình backup.
- Logic: collation đổi (REL-PG-41), hàm khai `IMMUTABLE` nhưng kết quả thay đổi, lỗi của PostgreSQL hoặc extension.

Hai loại cần phân biệt: **hỏng vật lý** (byte khác với lúc ghi) và **hỏng logic** (byte đúng như đã ghi, nhưng các cấu trúc mâu thuẫn nhau). Checksum chỉ bắt được loại đầu.

---

## 3. Cái gì được bảo vệ

| Dữ liệu | Cơ chế | Ghi chú |
|---|---|---|
| Trang bảng, index | page checksum, nếu bật | tính khi ghi, kiểm khi đọc [S3] |
| Bản ghi WAL | CRC-32C mỗi record | kiểm khi recovery và replication [S4] |
| Full-page image trong WAL | checksum | [S4] |
| `pg_xact`, `pg_subtrans`, `pg_multixact`, ... | không có checksum trực tiếp | [S4] |
| File tạm | không | [S4] |
| Bộ nhớ | không; giả định ECC | [S4] |

**Torn page**: trang 8 KB có thể chỉ được ghi một phần khi mất điện; `full_page_writes` ghi nguyên ảnh trang vào WAL để recovery phục hồi. [S4]

Checksum bật/tắt ở mức cả cluster. Bật trên cluster có sẵn bằng `pg_checksums --enable` khi server **tắt**; cụm replication phải làm trên mọi node trước khi khởi động lại. [S3]

---

## 4. amcheck: kiểm tra logic

![[Database-Mastery/assets/dbm-rel-pg-43-lop-kiem-tra.svg]]

| Hàm | Khoá | Kiểm gì [S5] |
|---|---|---|
| `bt_index_check(index, heapallindexed)` | `ACCESS SHARE`, như một `SELECT` | invariant trong B-tree; tuỳ chọn: mọi tuple heap có trong index |
| `bt_index_parent_check(...)` | `SHARE`, chặn ghi và `VACUUM`; không chạy trên hot standby | thêm quan hệ cha–con, downlink thiếu |
| `verify_heapam(rel, ...)` | | header, line pointer, quan hệ TOAST (tuỳ chọn `check_toast`, chậm và có rủi ro crash) |

`heapallindexed` dựng một bản tóm tắt trong bộ nhớ (giới hạn bởi `maintenance_work_mem`) rồi quét heap; là phép kiểm xác suất, khoảng 2 byte mỗi tuple cho xác suất bỏ sót không quá 2%. [S5] `pg_amcheck` chạy hàng loạt các hàm này từ dòng lệnh.

Ba giới hạn quan trọng [S5]: `amcheck` chỉ chứng minh được hỏng tồn tại; nó đọc trang đang nằm trong shared buffers nên có thể không nhìn thấy nội dung trên đĩa; khi tìm thấy lỗi, **không có cách sửa tổng quát** và `REINDEX` chưa chắc giải quyết được.

---

## 5. Công cụ "mở đường" khi cứu dữ liệu

| Công cụ | Làm gì | Cái giá |
|---|---|---|
| `ignore_checksum_failure` | bỏ qua lỗi checksum, vẫn cảnh báo | có thể crash hoặc lan hỏng; header hỏng vẫn lỗi [S6] |
| `zero_damaged_pages` | trang header hỏng được coi là trang rỗng **trong bộ nhớ** | mất mọi hàng trên trang [S6] |
| `ignore_system_indexes` | bỏ qua index catalog khi đọc | dùng khi index hệ thống hỏng [S6] |
| `pg_surgery`: `heap_force_kill`, `heap_force_freeze` | đánh dấu chết hoặc đóng băng tuple theo `ctid` | có thể vi phạm ràng buộc, lệch index [S7] |
| `pg_resetwal` | xoá WAL, đặt lại `pg_control` | mất và không nhất quán dữ liệu [S8] |

---

## 6. Những vấn đề hóc búa

### 6.1 Hỏng nằm im: truy vấn vẫn chạy đúng

**Hiện tượng.** Ứng dụng bình thường nhiều tuần; `pg_dump` đêm nay bỗng báo `invalid page`, hoặc tệ hơn, backup vật lý đã mang theo trang hỏng suốt nhiều chu kỳ.

**Cơ chế.** Checksum chỉ được kiểm khi trang đi từ đĩa (hoặc page cache) vào shared buffers. Không đường truy cập nào đọc trang đó thì không có kiểm tra.

**Lab.** Bảng `doc` 20 000 hàng, 364 trang, checksum bật. Tắt server, sửa 4 byte trong block 3, bật lại:

```text
SELECT count(*) FROM doc;              -- 20000, không lỗi
EXPLAIN ...                            -- Index Only Scan using doc_pkey
SET enable_indexonlyscan=off; ... ;    -- ép seq scan
WARNING:  page verification failed, calculated checksum 24223 but expected 54720
ERROR:  invalid page in block 3 of relation base/5/16439
```

Vì bảng đã `VACUUM`, visibility map cho phép index-only scan không chạm heap. `pg_stat_database.checksum_failures` cũng chỉ tăng khi có lần đọc thất bại: trước đó là 0, sau đó là 4.

**Phát hiện.** `pg_checksums --check` quét mọi trang nhưng cần server tắt (chạy trên **bản restore từ backup** là cách kiểm không gián đoạn). Trên server đang chạy: `pg_amcheck`, hoặc định kỳ quét toàn bộ. `pg_dump` ra `/dev/null` chỉ đọc dữ liệu những bảng nó xuất: **không** đọc index, cũng không đọc materialized view (dump chỉ ghi lệnh `REFRESH`) [S16]; lab: matview có trang hỏng mà `pg_dump` vẫn thành công. Cảnh báo theo `checksum_failures`.

**Giới hạn.** `pg_basebackup` mặc định kiểm checksum khi chép và thoát với lỗi nếu sai [S11], nhưng có điểm mù: nó bỏ qua trang trông như mới và trang có LSN (đọc từ header) không nhỏ hơn LSN bắt đầu backup [S12]. Lab 16.16 với hai trang hỏng: chỉ báo block 3; block 7 (header bị ghi đè) **lọt**. Vì vậy backup không báo lỗi không thay được `pg_checksums --check`. `pg_checksums` cần cluster đã tắt sạch [S15], nên với bản restore phải recovery xong rồi tắt bình thường trước. Snapshot ở tầng storage thì không kiểm gì.

### 6.2 `bt_index_check` sạch nhưng truy vấn trả sai

**Hiện tượng.** Cùng điều kiện, seq scan thấy hàng, index scan không thấy.

**Cơ chế.** `bt_index_check` không có `heapallindexed` chỉ kiểm B-tree **tự nhất quán**. Nếu khoá lưu trong index khác với khoá tính lại từ heap, cây vẫn đúng thứ tự.

**Lab.** Index trên `g(v)` (hàm `plpgsql`; hàm SQL đơn giản sẽ bị inline và không tái hiện được), sau đó thay thân hàm `IMMUTABLE` (mô phỏng thư viện hoặc hàm đổi hành vi):

```text
bt_index_check('k2_g')            -- sạch
bt_index_check('k2_g', true)      -- ERROR: heap tuple (0,1) from table "k2"
                                  --        lacks matching index tuple within index "k2_g"
WHERE g(v) = -4000  (bitmap index scan) → 0 hàng
WHERE g(v) = -4000  (seq scan)          → 1 hàng
REINDEX INDEX k2_g;  bt_index_check('k2_g', true) → sạch
```

**Xử lý.** Kiểm định kỳ luôn bật `heapallindexed`; chạy trên replica hoặc bản restore nếu ngại tải. Khi index hỏng mà heap tốt, `REINDEX INDEX CONCURRENTLY` là đủ. Nhưng với unique index, có thể đã lọt bản trùng và `REINDEX` sẽ fail cho tới khi dọn.

**Giới hạn.** Standby vật lý chép đúng những gì primary ghi; hỏng logic thì standby hỏng theo.

### 6.3 Cứu dữ liệu từ bảng có trang hỏng

**Hiện tượng.** Không có backup dùng được; mọi `SELECT` toàn bảng dừng ở trang hỏng đầu tiên.

**Cơ chế.** Một trang lỗi huỷ cả câu lệnh. Cần cô lập lỗi theo từng trang.

**Cách 1: quét theo trang, bắt lỗi** (không sửa gì trên đĩa). Lab:

```sql
CREATE TABLE salvage (LIKE doc);
DO $$
DECLARE b int; n int := pg_relation_size('doc')/8192; bad int := 0;
BEGIN
  FOR b IN 0..n-1 LOOP
    BEGIN
      INSERT INTO salvage SELECT * FROM doc
      WHERE ctid = ANY (ARRAY(SELECT format('(%s,%s)', b, i)::tid
                              FROM generate_series(1,291) i));
    EXCEPTION WHEN data_corrupted THEN
      bad := bad + 1; RAISE NOTICE 'bo qua block %', b;
    END;
  END LOOP;
END $$;
```

Với hai trang hỏng (block 3 và 7), thu được **19 890** trên 20 000 hàng: mất đúng hai trang, mỗi trang 55 hàng. (`EXCEPTION` mỗi vòng tạo một subtransaction; bảng rất lớn nên chia lô và commit.)

**Cách 2: lấy lại cột nằm trong index.** Trên cùng bảng đã hỏng, index-only scan vẫn trả đủ 20 000 `id`. Nhờ đó biết chính xác **khoá nào bị mất** để tìm lại từ hệ khác. Đây chỉ đúng khi index còn tốt và visibility map còn đánh dấu trang là all-visible.

**Cách 3: `zero_damaged_pages`.** Lab: bật **cả** `ignore_checksum_failure` và `zero_damaged_pages`, `count(*)` (seq scan) còn **19 945**: block 3 (header còn nguyên, chỉ sai checksum) vẫn đọc được, block 7 (header nát) bị zero kèm cảnh báo `zeroing out page`. Chỉ bật `zero_damaged_pages` thì trang sai checksum **cũng bị zero** (còn 19 890), dù hàng trên đó còn cứu được [S14]. Vì vậy hãy thử `ignore_checksum_failure` trước.

Trang bị zero không bị ép ghi xuống đĩa [S6], nhưng bản rỗng nằm lại trong shared buffers: trong lab, một session **khác**, `zero_damaged_pages = off`, đếm được 19 890 mà không có cảnh báo nào. Một `INSERT` sau đó vào đúng trang ấy đã ghi đè vĩnh viễn dữ liệu gốc trên đĩa. Làm việc này trên bản sao, không cho ứng dụng ghi vào, chép dữ liệu sang bảng mới rồi restart.

**Giới hạn.** `ignore_checksum_failure` có thể trả dữ liệu rác trông hợp lệ. Luôn đối soát.

### 6.4 `pg_resetwal`: server lên lại, dữ liệu thì không

**Hiện tượng.** `pg_wal` hỏng hoặc bị ai đó xoá; server không khởi động. Ai đó đề nghị `pg_resetwal -f`.

**Cơ chế.** File dữ liệu chỉ đúng khi cộng với WAL từ checkpoint cuối. Bỏ WAL là bỏ phần đó; một số trang đã ghi, một số chưa. Bộ đếm XID được lấy lại từ checkpoint cuối ghi trong `pg_control` (hoặc phải đoán nếu file này hỏng), nên có thể chạy lùi; trạng thái commit ghi sau checkpoint có thể đã mất. [S8][S17]

**Lab.** Bảng `acc` 100 000 hàng, `CHECKPOINT`; sau đó **đã commit** thêm 100 000 hàng và trừ 1 đơn vị của 50 000 hàng; dừng `immediate`; `pg_resetwal -f`:

```text
SELECT count(*), sum(bal) FROM acc;   -- 100000 | 10000000
txid_current() trước khi dừng: 1111 ; sau khi reset: 1109
```

Trong lần chạy này (`shared_buffers` 128MB), mọi thay đổi đã commit sau checkpoint biến mất, server không báo gì. Đừng coi đó là kết quả chắc chắn: nó tuỳ trang nào đã kịp xuống đĩa. Tệ hơn, **XID chạy lùi**: giao dịch mới dùng lại số của giao dịch cũ.

**Lab thứ hai** (cùng kịch bản, `shared_buffers = 1MB` để trang bị đẩy xuống đĩa trước khi dừng, có đếm trước khi dừng):

```text
trước khi dừng:                    200000 | 19950000
ngay sau pg_resetwal -f:            50000 |  5000000
sau MỘT giao dịch INSERT bảng khác: 200000 | 19950000
```

Cùng một câu `SELECT` cho hai kết quả: tuple mang XID "ở tương lai" bị ẩn, rồi hiện lại khi bộ đếm đi qua số đó. Dữ liệu không chỉ mất, nó còn đổi theo thời gian.

**Xử lý.** Coi đây là công cụ cuối cùng: chạy trên bản sao; thử `-n` trước; sau khi server lên, **dump ngay, không ghi thêm gì**, `initdb` cluster mới, restore rồi kiểm tra nhất quán. [S8] Nếu `-f` phải đoán giá trị, chỉnh `-x`, `-m`, `-O` theo tên file trong `pg_xact`, `pg_multixact` như tài liệu mô tả. [S8]

Nếu nội dung `pg_wal` đã mất hẳn, `pg_resetwal` không tự biết số segment cũ: phải đặt `-l` lớn hơn mọi file WAL từng có (xem cả archive). [S8]

**Giới hạn.** `bt_index_check` trên `acc_pkey` sau cả hai lab vẫn **sạch**, kể cả với `heapallindexed`: công cụ kiểm cấu trúc không biết giao dịch nào đã mất. Chỉ đối soát nghiệp vụ mới thấy.

### 6.5 `fsync` lỗi và câu hỏi "tin được không"

**Cơ chế.** Khi kernel báo lỗi ghi ở `fsync`, trang bẩn trong page cache có thể đã bị bỏ; gọi `fsync` lại và nhận thành công không có nghĩa dữ liệu đã bền. [S9] Vì vậy mặc định `data_sync_retry = off`: server PANIC và phát lại WAL. [S9]

**Xử lý.** Coi PANIC do `fsync` là sự cố phần cứng cần điều tra, không phải thứ để tắt đi. Kiểm tra log kernel, SMART, lớp storage; chuyển sang node khác nếu có.

### 6.6 Hỏng catalog và hàng "không đọc được"

**Hiện tượng.** `could not access status of transaction`, `missing chunk number ... for toast value`, `could not open relation`.

**Cơ chế.** Tuple trỏ tới thứ không còn: trạng thái giao dịch trong `pg_xact`, chunk trong bảng TOAST, hoặc hàng catalog. Đây là hỏng logic; checksum từng trang vẫn đúng.

**Xử lý.** Xác định `ctid` hàng lỗi bằng chia đôi khoảng hoặc `verify_heapam`; sao chép phần còn lại; chỉ khi cần mới `heap_force_kill` đúng các `ctid` đó. [S7] Lab trên bảng nhỏ: `heap_force_kill('s', ARRAY['(0,2)']::tid[])` làm hàng biến mất; sau `VACUUM`, line pointer 2 có `lp_flags = 0` (được giải phóng). Sau phẫu thuật phải `REINDEX` và kiểm tra ràng buộc.

---

## 7. Trình tự khi có sự cố

![[Database-Mastery/assets/dbm-rel-pg-43-trinh-tu-cuu.svg]]

Wiki của dự án nhấn mạnh: dừng postmaster và chép toàn bộ data directory ở mức file **trước** mọi thử nghiệm, giữ lại cả bản hỏng làm bằng chứng. [S10] Nếu dịch vụ buộc phải chạy, hãy failover sang standby đã kiểm chứng (REL-PG-21) trong khi điều tra bản chính.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16, cluster riêng tạo bằng `initdb --data-checksums`, `autovacuum = off`. **Chỉ chạy trên cluster vứt đi.**

```bash
initdb -D $D --data-checksums
psql -c "create extension amcheck; create extension pageinspect; create extension pg_surgery"
psql -c "create table doc(id int primary key, title text)" \
     -c "insert into doc select g,'tai lieu '||g||' '||repeat('x',100) from generate_series(1,20000) g" \
     -c "vacuum analyze doc" -c checkpoint
F=$(psql -Atc "select pg_relation_filepath('doc')")
pg_ctl -D $D stop
# sửa 4 byte dữ liệu ở block 3
printf '\xde\xad\xbe\xef' | dd of=$D/$F bs=1 seek=$((3*8192+6000)) conv=notrunc
# đè header block 7
dd if=/dev/urandom of=$D/$F bs=1 seek=$((7*8192)) count=64 conv=notrunc
pg_checksums --check -D $D          # báo đúng block 3 và 7
pg_ctl -D $D start
pg_amcheck -d postgres --heapallindexed
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "Bật checksum là dữ liệu an toàn"
> Checksum chỉ phát hiện, không sửa, và không bao trùm `pg_xact` hay bộ nhớ. [S4]

> [!question]- "Có replica thì không lo hỏng"
> Byte hỏng nằm yên trên đĩa primary không tự sang standby. Nhưng hỏng logic thì lan, và full-page image chép nguyên trang đang có trong shared buffers [S13]: lab không bật checksum, sửa 4 byte trên đĩa primary rồi `UPDATE` một hàng cùng trang sau checkpoint, standby nhận luôn 4 byte hỏng. Với checksum bật, trang như vậy bị chặn ngay lúc đọc; hỏng xảy ra trong RAM sau khi đọc thì checksum không bắt được.

> [!question]- "Backup thành công nghĩa là dữ liệu lành"
> Chỉ restore và kiểm tra mới chứng minh được.

> [!question]- "`pg_resetwal` là cách sửa server không khởi động"
> Nó là cách lấy dữ liệu ra lần cuối; sau đó phải dựng cluster mới. [S8]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. `checksum_failures = 0` có chứng minh không trang nào hỏng?
> Không; nó chỉ đếm các lần đọc đã gặp lỗi.

> [!question]- Câu 2. Sau `zero_damaged_pages = on`, `count(*)` chạy được. Restart rồi tắt tham số thì sao?
> Lỗi lại: trang zero chỉ ở bộ nhớ, trừ khi sau đó có lệnh ghi vào trang (ví dụ `INSERT`). Trong lab 16.16, `SELECT`, `CHECKPOINT` và `VACUUM` (kể cả `DISABLE_PAGE_SKIPPING`) không làm đổi file.

> [!question]- Câu 3. Vì sao không nên chạy `VACUUM FULL` để "dọn" bảng hỏng?
> Nó đọc toàn bảng nên fail ở trang hỏng, và nếu bật `zero_damaged_pages` thì bản mới sẽ vĩnh viễn thiếu hàng.

> [!question]- Câu 4. Index nào kiểm được bằng `bt_index_check`?
> Chỉ B-tree; GIN có `gin_index_check` từ 18. [S5][S2]

## 11. Checklist

- [ ] `SHOW data_checksums` = `on`, hoặc có kế hoạch bật.
- [ ] Cảnh báo cho `checksum_failures` và các thông điệp `invalid page`, `could not access status`.
- [ ] Lịch `pg_amcheck --heapallindexed` (trên replica hoặc bản restore).
- [ ] Restore thử định kỳ, kèm `pg_checksums --check`.
- [ ] RAM ECC; `fsync`, `full_page_writes` luôn `on`.
- [ ] Runbook ghi rõ: chép data directory trước; ai được quyền chạy `pg_resetwal`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản; thay đổi ở 18 | S1, S2 |
| Checksum: phạm vi, bật offline | S3 |
| CRC của WAL, phần không được bảo vệ, torn page | S4 |
| amcheck, giới hạn | S5 |
| `zero_damaged_pages`, `ignore_checksum_failure` | S6 |
| `pg_surgery` | S7 |
| `pg_resetwal` | S8 |
| `data_sync_retry` | S9 |
| Bước đầu khi nghi hỏng | S10 |
| `pg_basebackup` kiểm checksum và điểm mù | S11, S12 |
| Full-page image chép từ buffer | S13 |
| Zero trang khi checksum sai | S14 |
| `pg_checksums` cần tắt sạch; `pg_dump` và matview; XID sau `pg_resetwal` | S15, S16, S17 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/18/release-18.html
- **S3** — https://www.postgresql.org/docs/current/checksums.html
- **S4** — https://www.postgresql.org/docs/current/wal-reliability.html
- **S5** — https://www.postgresql.org/docs/current/amcheck.html
- **S6** — https://www.postgresql.org/docs/current/runtime-config-developer.html
- **S7** — https://www.postgresql.org/docs/current/pgsurgery.html
- **S8** — https://www.postgresql.org/docs/current/app-pgresetwal.html
- **S9** — https://www.postgresql.org/docs/current/runtime-config-error-handling.html
- **S10** — https://wiki.postgresql.org/wiki/Corruption
- **S11** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/ref/pg_basebackup.sgml
- **S12** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/backup/basebackup.c
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/access/transam/xloginsert.c
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/storage/buffer/bufmgr.c
- **S15** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/bin/pg_checksums/pg_checksums.c
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/bin/pg_dump/pg_dump.c
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/bin/pg_resetwal/pg_resetwal.c

> [!warning] Lưu ý trung thực
> Đã đối chiếu lại (2026-12-24) bằng tài liệu, mã nguồn và lab 16.16; không còn đánh dấu chưa kiểm. Hỏng trong lab do chủ động ghi đè byte và thay thân hàm; không phải hỏng phần cứng thật, và không kiểm thử trên 17, 18, 19. Hành vi của kernel sau lỗi `fsync` lấy theo tài liệu PostgreSQL, không tái hiện. Kết quả sau `pg_resetwal` phụ thuộc thời điểm trang được ghi.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23 PostgreSQL: backup và point-in-time recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02 Redo, undo, binlog: MVCC, commit hai pha và crash recovery]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
