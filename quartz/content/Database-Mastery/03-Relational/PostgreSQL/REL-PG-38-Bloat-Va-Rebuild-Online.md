---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, bloat, vacuum, reindex-concurrently, pg-repack, repack, pgstattuple, learning]
aliases: [PostgreSQL bloat, Index bloat, REINDEX CONCURRENTLY, pg_repack internals, REPACK CONCURRENTLY, pg_squeeze]
---

# REL-PG-38 — Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack

> **Bài này dành cho ai?** Bạn đã biết vì sao MVCC sinh dead tuple. Bài này trả lời phần sau: đo chỗ phí thế nào cho đúng, và viết lại bảng hoặc index **khi hệ thống đang chạy** thì rủi ro nằm ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan trong track: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Cùng xoá 90% hàng, vì sao có index được "dọn" còn index khác giữ nguyên độ thưa?
> 2. Công cụ đo nào chính xác, công cụ nào chỉ ước lượng, và cái giá của mỗi loại?
> 3. `REINDEX CONCURRENTLY` chờ ai, và vì sao một giao dịch trên **bảng khác** chặn được nó?
> 4. pg_repack làm những bước gì, khoá mạnh ở đâu, và mặc định nó làm gì với session cản đường?
> 5. Vì sao một giao dịch có thể thấy bảng **rỗng** sau khi repack?
> 6. PostgreSQL 19 thay đổi gì?

> [!summary] TL;DR
> 1. Bloat là chỗ trống không tái dùng kịp. Chỗ trống ổn định là bình thường; **xu hướng tăng** mới là bệnh.
> 2. VACUUM thường chỉ trả đĩa khi các trang cuối bảng rỗng; B-tree chỉ gỡ trang **rỗng hẳn**, không gộp trang thưa.
> 3. Chữa nguyên nhân trước (horizon, autovacuum, HOT), viết lại sau.
> 4. `REINDEX CONCURRENTLY`: nhiều pha, chờ các snapshot cũ, lỗi giữa chừng để lại index `INVALID`.
> 5. pg_repack: trigger + bảng mới + swap; cần khoảng trống đĩa lớn; **mặc định giết session cản khoá**; không MVCC-safe.
> 6. PostgreSQL 19 có `REPACK (CONCURRENTLY)` trong lõi, cũng không MVCC-safe.

---

## 0. Ẩn dụ

Kho hàng có nhiều kệ. Lấy hàng ra thì ô trống để dành cho hàng mới; toà nhà không tự nhỏ lại. Muốn trả bớt mặt bằng phải dựng kho mới bên cạnh, chuyển đồ sang trong lúc vẫn bán, ghi sổ những gì thay đổi trong lúc chuyển, rồi đổi biển hiệu trong một khoảnh khắc đóng cửa.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1]
> - **Lab: PostgreSQL 16.16 với `pg_repack` 1.5.0** (gói Ubuntu).
> - Trang dự án pg_repack ghi bản mới nhất 1.5.3, hỗ trợ PostgreSQL 9.5–18; trong các thay đổi có sửa lỗi overflow cache subtransaction và đổi khoá khi repack toàn bảng. [S5] Hãy dùng bản mới hơn bản lab.
> - PostgreSQL 19 thêm `REPACK` và `REPACK (CONCURRENTLY)`. [S4] **Chưa chạy.**

---

## 2. Bloat hình thành thế nào

`UPDATE`/`DELETE` để lại phiên bản chết; VACUUM biến chúng thành chỗ tái dùng. Nó không trả dung lượng cho hệ điều hành, trừ trường hợp các trang **cuối file** rỗng hẳn và lấy được khoá exclusive dễ dàng. [S6]

Với B-tree, VACUUM chỉ xoá một trang lá khi nó **hoàn toàn rỗng**; không gộp hai trang đầy một phần, và không bao giờ xoá trang ngoài cùng bên phải của một tầng. Trang bị xoá được gỡ qua trạng thái *half-dead* và chỉ tái dùng sau khi không còn ai có thể đang đi tới nó. [S7]

![[Database-Mastery/assets/dbm-rel-pg-38-hai-kieu-bloat.svg]]

Lab: hai bảng 1 triệu hàng (heap 142 MB, pkey 21 MB, index `k` 6,8 MB), xoá 90% rồi `VACUUM`:

| Kiểu xoá | `heap_free` | pkey: mật độ lá | pkey: `deleted_pages` | index `k` (giá trị băm): mật độ lá |
|---|---|---|---|---|
| Trước khi xoá | 0,3% | 90,1 | 0 | 89,3 |
| Rải đều (`id % 10 <> 0`) | 87,4% | **9,3** | 0 | 11,6 |
| Liên tục (`id <= 900000`) | 89,7% | 89,8 | **2 467** | 35,2 |

Trong cả hai trường hợp **không file nào nhỏ lại**. Cùng một lệnh xoá liên tục theo `id`, index trên `id` được gỡ trang gọn, còn index trên cột băm thì thưa đều, vì thứ tự của nó không liên quan `id`.

---

## 3. Đo bloat

| Cách | Làm gì | Chính xác | Chi phí |
|---|---|---|---|
| `pgstattuple` | quét toàn bảng, khoá đọc | đếm thật (không phải ảnh chụp tức thời) | đọc hết bảng |
| `pgstattuple_approx` | bỏ qua trang all-visible, lấy free space từ FSM | dead tuple chính xác; live và free là ước lượng | rẻ hơn nhiều khi map sạch |
| `pgstatindex` | duyệt B-tree: `leaf_pages`, `deleted_pages`, `avg_leaf_density` | chính xác | đọc hết index |
| Câu SQL ước lượng từ `pg_stats` | suy kích thước "lý tưởng" | thô | gần như miễn phí |

Nguồn cho ba dòng đầu: [S8]. Lab: `pgstattuple_approx` báo `approx_free_percent = 87,3` với `scanned_percent = 0` (bảng vừa vacuum), khớp `pgstattuple` là 87,4.

Lưu ý: `avg_leaf_density` chỉ tính trên trang lá **còn dùng**. Ở dòng "liên tục", mật độ 89,8 trông khoẻ trong khi phần lớn file là trang `deleted`. Luôn xem kèm `index_size` và `deleted_pages`.

---

## 4. REINDEX CONCURRENTLY

### 4.1 Các pha

Mỗi bước là giao dịch riêng, khoá `SHARE UPDATE EXCLUSIVE` mức session [S2]:

1. Thêm định nghĩa index tạm vào `pg_index`.
2. Quét lần một, dựng index; bật `indisready` để giao dịch khác bắt đầu ghi vào nó.
3. Quét lần hai, bổ sung các hàng chèn trong lúc bước 2.
4. Chuyển constraint, đổi tên, bật `indisvalid` cho index mới.
5. Tắt `indisready` của index cũ, chờ các truy vấn còn dùng nó.
6. Xoá index cũ.

Giữa các bước, nó **chờ những giao dịch có thể sửa hoặc dùng index**. [S2]

### 4.2 Giới hạn

Không chạy trong transaction block; không áp dụng cho catalog hệ thống và index của exclusion constraint; bảng tạm luôn reindex kiểu thường; mỗi bảng chỉ một lượt dựng concurrent tại một thời điểm; một lượt chạy lâu làm VACUUM của **bảng khác** không dọn được. [S2]

### 4.3 pg_repack và REPACK

**pg_repack** (extension + chương trình client), khi repack toàn bảng [S5]:

![[Database-Mastery/assets/dbm-rel-pg-38-repack-mvcc.svg]]

1. Tạo log table. 2. Gắn trigger ghi lại INSERT/UPDATE/DELETE. 3. Tạo bảng mới và chép mọi hàng. 4. Dựng index trên bảng mới. 5. Phát lại log. 6. Swap qua system catalog. 7. Xoá bảng cũ.

`ACCESS EXCLUSIVE` chỉ lấy ở phần khởi tạo và phần swap-drop; giữa chừng là `SHARE UPDATE EXCLUSIVE`. Bảng cần primary key hoặc unique index trên cột `NOT NULL`. Đĩa trống cần khoảng **gấp đôi** bảng cộng index. DDL trên bảng bị chặn trong suốt quá trình. `--wait-timeout` mặc định 60 s. [S5]

**REPACK (CONCURRENTLY)** của PostgreSQL 19 chép bảng rồi bắt thay đổi bằng **logical decoding** thay vì trigger; phần lớn thời gian giữ `SHARE UPDATE EXCLUSIVE`, chỉ `ACCESS EXCLUSIVE` lúc đổi file. Cần primary key hoặc replica identity dựa trên index; không dùng cho bảng partitioned, unlogged, catalog, TOAST; cần còn slot trong `max_repack_replication_slots`; đĩa trống ít nhất bằng bảng cộng index, chưa kể chỗ lưu thay đổi đồng thời; hỏng nếu quá khoảng 104 triệu hàng bị sửa/xoá trong lúc chạy. [S4]

**pg_squeeze** (CYBERTEC) cũng dùng logical decoding, cần `wal_level = logical`, `shared_preload_libraries` và primary key. [S9]

| | `VACUUM FULL` | `REINDEX CONCURRENTLY` | `pg_repack` | `REPACK CONCURRENTLY` (19) |
|---|---|---|---|---|
| Thu nhỏ | bảng + index | chỉ index | bảng + index | bảng + index |
| Chặn đọc ghi | suốt thời gian | không | hai đầu | lúc swap |
| Bắt thay đổi | — | hai lượt quét | trigger | logical decoding |
| MVCC-safe | có (lab) | không đổi heap | **không** (lab) | **không** [S4] |

---

## 5. Những vấn đề hóc búa

### 5.1 Giao dịch trên bảng khác chặn REINDEX CONCURRENTLY

**Hiện tượng.** Reindex một index nhỏ mà chạy hàng giờ.

**Cơ chế.** Trước khi đánh dấu index mới dùng được, phải chắc không còn snapshot nào cũ hơn có thể cần thấy hàng mà index mới thiếu. Snapshot không gắn với một bảng.

**Đo (lab).** Session A: `REPEATABLE READ`, chỉ đọc bảng `other`, ngủ 8 s. Session B: `REINDEX INDEX CONCURRENTLY a_k`.

```
phase = waiting for old snapshots, lockers_total = 1
B: wait_event_type = Lock, wait_event = virtualxid
Time: 7512 ms
```

**Phát hiện.** `pg_stat_progress_create_index` (`phase`, `current_locker_pid`).

**Xử lý.** Trước khi chạy, tìm giao dịch cũ (`backend_xmin`, `xact_start`); tạm dừng báo cáo dài; đặt `idle_in_transaction_session_timeout`. **Giới hạn:** trên hệ có tải phân tích liên tục, thời gian chờ không đoán trước được.

### 5.2 Index INVALID bị bỏ lại

**Cơ chế.** Vì gồm nhiều giao dịch, lỗi giữa chừng không rollback được tất cả. Index tạm hậu tố `_ccnew` ở lại, không phục vụ truy vấn nhưng **vẫn tốn chi phí ghi**. Hậu tố `_ccold` nghĩa là rebuild đã xong, chỉ chưa xoá được bản cũ. [S2]

**Đo (lab).** `statement_timeout = '2s'` trong lúc có snapshot cũ:

| Index | `indisvalid` | `indisready` | Kích thước |
|---|---|---|---|
| `a_pkey` | t | t | 21 MB |
| `a_pkey_ccnew` | **f** | **t** | 2,2 MB |

**Xử lý.** `DROP INDEX a_pkey_ccnew;` rồi chạy lại. Giám sát:

```sql
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
```

Đặt `lock_timeout` thì được, nhưng nhớ `statement_timeout` của ứng dụng/role cũng áp cho lệnh bảo trì.

### 5.3 pg_repack mặc định giết session của bạn, và "thành công" khi không làm gì

**Cơ chế.** Để lấy `ACCESS EXCLUSIVE`, sau `--wait-timeout` nó huỷ truy vấn đang cản; sau gấp đôi thời gian thì terminate backend. Với `--no-kill-backend` nó bỏ qua bảng. [S5]

**Đo (lab).** Session A đã đọc bảng `m` trong một transaction rồi ngủ 20 s.

| Lệnh | Kết quả | Exit code |
|---|---|---|
| `--wait-timeout=4 --no-kill-backend` | `WARNING: timed out ... Skipping repack public.m` | **0** |
| `--wait-timeout=4` | `WARNING: canceling conflicted backends` | 0 |

Session A nhận `ERROR: canceling statement due to user request`.

**Hệ quả.** Cron chỉ nhìn exit code sẽ tưởng đã repack. Phải đọc log hoặc so kích thước sau khi chạy.

**Xử lý.** Chạy với `--no-kill-backend` trên hệ nhạy cảm, kiểm tra kết quả, và chủ động dọn giao dịch dài. **Giới hạn:** trong lúc pg_repack **chờ** `ACCESS EXCLUSIVE`, request đến sau xếp hàng sau nó (xem hàng đợi khoá ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]]).

### 5.4 Bảng "rỗng" với snapshot cũ

**Hiện tượng.** Báo cáo chạy trùng giờ bảo trì trả về 0 hàng, không lỗi.

**Cơ chế.** Bảng mới được nạp bằng `INSERT ... SELECT`, nên mọi hàng mang xid của pg_repack. Snapshot lấy **trước khi** xid đó commit coi các hàng này chưa tồn tại. Chỉ giao dịch **chưa chạm** bảng mới gặp, vì đã chạm thì đang giữ `ACCESS SHARE` và lệnh viết lại phải đợi. Tài liệu PostgreSQL ghi hành vi này cho `TRUNCATE`, `ALTER TABLE` viết lại bảng và `REPACK (CONCURRENTLY)`. [S10]

**Đo (lab).** Bảng `big` 3 000 000 hàng; mở `REPEATABLE READ` **trong lúc** pg_repack đang chép, đọc bảng khác để chốt snapshot, đợi repack xong rồi:

```
07:43:04  BEGIN ISOLATION LEVEL REPEATABLE READ;  SELECT count(*) FROM other;
07:43:08  (pg_repack xong)
07:43:24  SELECT count(*) FROM big;   -->  0
          -- giao dịch mới:           -->  3000000
```

Với giao dịch đã mở **trước khi** pg_repack bắt đầu, bản 1.5.0 đợi nó kết thúc (`NOTICE: Waiting for 1 transactions to finish`) nên không gặp lỗi. Khe hở là snapshot lấy **trong lúc** repack chạy.

Đối chứng: cùng kịch bản đọc sau `VACUUM FULL` trả đủ 1 000 hàng.

**Xử lý.** Lên lịch repack ngoài giờ chạy report/ETL/`pg_dump`-kiểu đọc nhiều bảng trong một snapshot; không coi "online" là "vô hình với ứng dụng".

### 5.5 Đỉnh độ trễ và chi phí phụ khi viết lại online

**Đo (lab).** Bảng 1 triệu hàng đã bloat, `pgbench` cập nhật 500 tx/s trong 30 s, pg_repack chạy giữa chừng:

| | Trước | Sau |
|---|---|---|
| Heap | 216 MB | 143 MB |
| pkey | 43 MB | 21 MB |
| index `k` | 11 MB | 6,8 MB |

pg_repack chạy 1,8 s; độ trễ trung bình cả phiên 1,6 ms, lớn nhất **105 ms**, 4 trên 15 134 giao dịch vượt 100 ms; không giao dịch nào lỗi. Số này là của một bảng nhỏ trên máy 2 vCPU: với bảng hàng trăm GB, thời gian trigger ghi log, WAL sinh ra và độ trễ replica mới là vấn đề ◇.

**Xử lý.** Ước lượng đĩa (bảng + index + log + WAL); theo dõi lag replication và slot; repack từng partition thay vì một bảng khổng lồ; thử trên bản sao.

### 5.6 Rebuild mãi mà bloat quay lại

**Cơ chế.** Viết lại chỉ xoá triệu chứng. Nguồn thường gặp: horizon bị giữ, autovacuum không theo kịp, mất HOT vì index trên cột hay đổi (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]]), xoá hàng loạt theo lịch. Bảng update đều cần một lượng chỗ trống để hoạt động; ép nó về 100% đầy thì ngay đợt update sau lại phải cấp trang mới và mất HOT, vì HOT cần chỗ trống trên chính trang chứa hàng cũ [S11]. Lab 16.16, cùng bảng 100 000 hàng và `UPDATE` 5 000 hàng rải đều: `fillfactor = 100` cho 0 HOT update, `fillfactor = 80` cho 5 000.

**Xử lý.** Đo tốc độ tăng kích thước theo tuần; `fillfactor` 80–90 cho bảng update nhiều; partition theo thời gian rồi `DROP` thay cho `DELETE`; hàng đợi/log toàn bộ xoá định kỳ thì `TRUNCATE`. [S6]

---

## 6. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16 + pg_repack 1.5.0, `autovacuum_enabled = off` trên bảng lab

```sql
CREATE EXTENSION pgstattuple; CREATE EXTENSION pg_repack;
CREATE TABLE a(id bigint PRIMARY KEY, k int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO a SELECT g, (hashint4(g::int)&1000000), repeat('x',100) FROM generate_series(1,1000000) g;
CREATE INDEX a_k ON a(k); VACUUM ANALYZE a;

DELETE FROM a WHERE id % 10 <> 0;   -- thử lại với: id <= 900000
VACUUM a;
SELECT avg_leaf_density, deleted_pages, pg_size_pretty(index_size) FROM pgstatindex('a_pkey');
SELECT free_percent FROM pgstattuple('a');
SELECT approx_free_percent, scanned_percent FROM pgstattuple_approx('a');
```

Khe MVCC (hai terminal):

```bash
psql -c "CREATE TABLE big(id bigint PRIMARY KEY, pad text); INSERT INTO big SELECT g, repeat('x',200) FROM generate_series(1,3000000) g; CREATE TABLE other(x int)"
pg_repack -d l38 -t big &           # terminal 1
# terminal 2, ngay sau đó:
#   BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM other; SELECT pg_sleep(20);
#   SELECT count(*) FROM big;
```

Kịch bản phụ thuộc thời điểm: snapshot phải được chốt khi pg_repack còn đang chép.

---

## 7. Hiểu lầm thường gặp

> [!question]- "VACUUM sẽ thu nhỏ index"
> Nó chỉ gỡ trang lá rỗng và để tái dùng; file không nhỏ đi. [S7]

> [!question]- "Online nghĩa là không khoá"
> Cả ba công cụ đều có đoạn cần khoá mạnh hoặc phải chờ giao dịch khác. [S2][S4][S5]

> [!question]- "Kích thước giảm sau repack là đã chữa xong"
> Nếu nguyên nhân còn, bảng sẽ phình lại.

> [!question]- "REINDEX CONCURRENTLY lỗi thì tự dọn"
> Không; phải xoá index `INVALID`. [S2]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. `avg_leaf_density = 89` nhưng index to gấp bốn kỳ vọng. Giải thích?
> Phần lớn là trang `deleted` hoặc rỗng chờ tái dùng; mật độ không tính chúng.

> [!question]- Câu 2. Bảng 200 GB, index 80 GB, đĩa còn 300 GB. pg_repack được không?
> Không an toàn: cần khoảng gấp đôi 280 GB, chưa kể WAL và log table. Repack từng index trước, hoặc chia partition.

> [!question]- Câu 3. Vì sao giao dịch đã `SELECT` từ bảng trước khi repack không thấy bảng rỗng?
> Nó giữ `ACCESS SHARE` tới hết giao dịch nên bước cần `ACCESS EXCLUSIVE` phải đợi. [S10]

> [!question]- Câu 4. Muốn trả đĩa sau khi xoá 90% dữ liệu cũ mỗi tháng. Thiết kế nào tốt hơn repack?
> Partition theo tháng và `DROP`/`DETACH` partition cũ.

## 9. Checklist

- [ ] Có số đo xu hướng kích thước, không chỉ một lần đo.
- [ ] Đã xử lý nguyên nhân (horizon, autovacuum, HOT).
- [ ] Đủ đĩa, đã tính WAL và replica.
- [ ] Không có report/ETL chạy trùng cửa sổ viết lại.
- [ ] `--no-kill-backend` đã cân nhắc; kết quả được kiểm bằng kích thước, không bằng exit code.
- [ ] Sau reindex: không còn index `indisvalid = false`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Pha, khoá, giới hạn, `_ccnew`/`_ccold` | S2 |
| REPACK của 19 | S4 |
| Bước, khoá, yêu cầu, tuỳ chọn pg_repack | S5 |
| VACUUM và dung lượng, khuyến nghị `TRUNCATE` | S6 |
| Xoá trang B-tree, không gộp | S7 |
| pgstattuple | S8 |
| pg_squeeze | S9 |
| Thao tác không MVCC-safe | S10 |
| Điều kiện HOT và `fillfactor` | S11 |
| Mọi số đo | Lab ngày 2026-12-23/24 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/current/sql-reindex.html
- **S4** — https://www.postgresql.org/docs/current/sql-repack.html
- **S5** — https://reorg.github.io/pg_repack/
- **S6** — https://www.postgresql.org/docs/current/routine-vacuuming.html
- **S7** — nbtree README (16): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/nbtree/README
- **S8** — https://www.postgresql.org/docs/current/pgstattuple.html
- **S9** — CYBERTEC, *pg_squeeze: Optimizing PostgreSQL storage* (2020, sửa 2024-10): https://www.cybertec-postgresql.com/en/pg_squeeze-optimizing-postgresql-storage/
- **S10** — https://www.postgresql.org/docs/current/mvcc-caveats.html
- **S11** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/storage.sgml

> [!warning] Lưu ý trung thực
> (1) Trang pg_repack và mvcc-caveats không nói thẳng pg_repack không MVCC-safe (mvcc-caveats chỉ liệt kê lệnh trong lõi); kết luận đó đến từ lab trên 1.5.0, chưa thử trên 1.5.3. (2) Giải thích "hàng mang xid của pg_repack" là suy luận từ cơ chế MVCC và khớp kết quả lab. (3) Chưa chạy REPACK của 19 và pg_squeeze. (4) Điểm ◇: hành vi ở bảng rất lớn (chưa đo).

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03 Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
