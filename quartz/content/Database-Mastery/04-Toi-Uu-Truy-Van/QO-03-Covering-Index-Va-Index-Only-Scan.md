---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, performance, query-optimization, covering-index, index-only-scan, mvcc, postgresql, mysql]
aliases: [covering index, index-only scan, INCLUDE, visibility map, Using index, HOT update và covering index]
---

# QO-03 — Covering index và index-only scan: đọc nhanh, trả giá khi ghi

> **Bài này dành cho ai?** Bạn đã thêm `INCLUDE` hay thêm cột vào index để "khỏi đọc bảng", và muốn biết khi nào lời hứa đó giữ được, khi nào nó lặng lẽ mất, và cái giá thật.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm Tối ưu truy vấn. Đọc trước: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Đọc 20 000 hàng qua index tốn gì nếu phải lấy thêm một cột ngoài index?
> 2. Vì sao `Index Only Scan` của PostgreSQL vẫn đọc heap?
> 3. Một transaction đọc đang mở ở đâu đó ảnh hưởng gì tới covering index?
> 4. MySQL in `Using index` thì chắc chắn không chạm clustered index?
> 5. `INCLUDE` khác thêm cột khoá ở đâu?
> 6. Một cột "chỉ để kèm theo" làm `UPDATE` đắt thêm bao nhiêu?

> [!summary] TL;DR (7 dòng)
> 1. **Covering index**: mọi cột câu truy vấn cần đều nằm trong index, nên bỏ được bước lấy hàng.
> 2. Lợi ích tỷ lệ với **số hàng** phải lấy và độ rải của chúng; lấy một hàng thì chỉ tiết kiệm một lần đọc.
> 3. PostgreSQL: index không biết hàng nào "nhìn thấy được", phải hỏi **visibility map**; đến bản 18 bit do `VACUUM` (và `COPY ... FREEZE`) bật, từ 19 query quét bảng cũng bật được.
> 4. InnoDB: secondary index không có trx id theo từng record; page "mới hơn snapshot" thì phải về clustered index.
> 5. Secondary index của InnoDB luôn chứa sẵn khoá chính.
> 6. `INCLUDE` không tham gia tìm kiếm, sắp xếp, hay unique, nhưng **vẫn làm mất HOT** khi cột đó bị sửa.
> 7. Index phủ là khoản vay: trả bằng dung lượng, WAL, bộ đệm và thông lượng ghi.

---

## 0. Ẩn dụ: mục lục có in sẵn giá

Mục lục cuối sách chỉ ghi "trà ô long, trang 212". Nếu bạn chỉ cần **giá**, và mục lục in luôn giá cạnh tên, khỏi lật trang. Nhưng mỗi lần đổi giá phải sửa cả trang hàng **lẫn** mục lục; và nếu sách đang được đính chính, bạn vẫn phải lật tới trang gốc để xem bản giá nào áp dụng cho "ấn bản" mình đang đọc.

## 1. Phiên bản và dữ liệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành 19.0; MySQL được hỗ trợ 8.4 LTS, 9.7 LTS. [S1] **Lab chạy trên PostgreSQL 16.16 và MySQL 8.0.46.**

Bảng `q4`: 1 000 000 đơn, `customer_id` rải ngẫu nhiên khắp bảng (mỗi khách 20 hàng), `note` 80 byte. Câu dùng xuyên suốt:

```sql
SELECT customer_id, sum(total) FROM q4
WHERE customer_id BETWEEN 1000 AND 1999
GROUP BY customer_id;     -- 20 000 hàng đầu vào, 1 000 hàng ra
```

---

## 2. Cơ chế: phần đắt của một index scan

Một index scan có hai phần:

1. Đi cây và quét lá: `O(log N + k)`, các entry nằm **liền nhau**, vài chục page cho hàng chục nghìn entry.
2. Lấy hàng: tối đa **mỗi entry một lần** truy cập page dữ liệu, ở vị trí bất kỳ.

Phần 2 áp đảo khi hàng rải khắp bảng. Covering index xoá phần 2. Đo trên câu trên:

| | Không phủ `(customer_id)` | Phủ thêm `total` |
|---|---|---|
| PostgreSQL | Bitmap Heap Scan, **12 973** buffer (12 948 page heap), 21,7 ms | Index Only Scan, **81** buffer, 3,7 ms |
| MySQL | range + tra clustered index, 59 ms | `Covering index range scan`, 5,6 ms |

Buffer giảm 160 lần, thời gian giảm 6 đến 10 lần (dữ liệu đã nằm trong RAM; phải đọc đĩa thì chênh lệch còn lớn hơn ◇). Ngược lại, lấy một hàng thì chỉ bớt được một lần truy cập: Use The Index, Luke nhấn rằng lợi ích phụ thuộc số hàng và clustering factor. [S2]

### 2.1 Khai báo

```sql
-- PostgreSQL: cột phụ chỉ nằm ở lá
CREATE INDEX q4_cov ON q4 (customer_id) INCLUDE (total);
-- MySQL không có INCLUDE: thêm làm cột khoá
CREATE INDEX q4_cov ON q4 (customer_id, total);
-- MySQL: khoá chính luôn đi kèm secondary index
EXPLAIN SELECT id, total FROM q4 WHERE customer_id = 42;   -- Using index
```

Câu cuối không khai báo `id` mà vẫn covering, vì entry secondary của InnoDB là `(khoá index, khoá chính)` ([[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]]). Hệ quả: khoá chính càng to, mọi secondary index càng to.

`INCLUDE` ở PostgreSQL [S3][S4]:

- Cột include **không** dùng để tìm hay sắp; không tính vào ràng buộc `UNIQUE` (`UNIQUE (x) INCLUDE (y)` là unique trên `x`).
- Kiểu không cần có toán tử B-tree; không include được biểu thức; chỉ B-tree, GiST, SP-GiST.
- Luôn bị cắt khỏi các tầng trên của cây.
- Index có `INCLUDE` **không dùng được deduplication**. [S5]

Gạch cuối đo được ngay, index trên `status` (4 giá trị):

| Index | Kích thước |
|---|---|
| `(status)` | 6,8 MB (dedup gom nhiều ctid dưới một khoá) |
| `(status) INCLUDE (total)` | 30 MB |
| `(status, total)` | 30 MB (`numeric` cũng không dedup được [S5]) |

Cũng vì vậy `q4_c` chỉ 950 page còn `q4_cov` 3 853 page: chi phí không chỉ là "thêm 8 byte mỗi hàng".

---

## 3. PostgreSQL: index không biết hàng nào còn sống

Entry index không mang `xmin`/`xmax`. Để biết hàng có nhìn thấy được với snapshot hiện tại, phải xem heap, trừ khi **visibility map** nói rằng page heap đó *all-visible*. [S3]

![[Database-Mastery/assets/dbm-qo-03-01-visibility-map.svg]]

Visibility map là fork riêng của bảng, hai bit mỗi page heap (all-visible và all-frozen). **Đến PostgreSQL 18, chỉ `VACUUM` và `COPY ... FREEZE` bật bit; mọi thao tác sửa page đều tắt bit.** [S6] Từ PostgreSQL 19, query quét bảng cũng đánh dấu được page all-visible khi prune ([release notes 19](https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/release-19.sgml); chưa chạy). Lab dưới đây là 16.

Diễn biến đo được:

| Bước | Plan | Heap Fetches | Buffer | ms |
|---|---|---|---|---|
| Vừa `VACUUM` | Index Only Scan | 0 | 81 | 3,7 |
| `UPDATE` 5 000 trong 20 000 hàng (cột `note`) | Index Only Scan | **13 769** | 13 926 | 29,6 |
| `VACUUM` lại | Index Only Scan | 0 | 157 | 4,0 |

Hai điều đáng chú ý:

- Sửa 25% số hàng làm 69% số entry phải vào heap: bit là **theo page**, một hàng bị sửa làm cả page mất bit, kéo theo các hàng hàng xóm.
- Ở dòng giữa, "Index Only Scan" còn **chậm hơn** bitmap heap scan không phủ (29,6 so với 21,7 ms): nó vào heap theo thứ tự index thay vì theo thứ tự vật lý.

(Buffer tăng từ 81 lên 157 sau đó vì index giờ còn entry của các phiên bản mới.)

---

## 4. InnoDB: kiểm visibility theo page index

Clustered record mang `DB_TRX_ID` và con trỏ undo; **secondary record thì không**. Nếu record secondary đã bị delete-mark, hoặc page secondary được sửa bởi transaction mới hơn snapshot, InnoDB bỏ kỹ thuật covering và tra clustered index, rồi dựng phiên bản đúng từ undo. [S7] (Trong mã nguồn, mốc đó là `PAGE_MAX_TRX_ID` ở header page: [lock_sec_rec_cons_read_sees](https://raw.githubusercontent.com/mysql/mysql-server/mysql-8.4.0/storage/innobase/lock/lock0lock.cc).)

![[Database-Mastery/assets/dbm-qo-03-02-innodb-covering-mvcc.svg]]

Sửa một cột nằm trong secondary index không sửa entry tại chỗ: entry cũ bị delete-mark, entry mới được chèn, purge dọn sau. [S7]

Lab: phiên A mở snapshot (`REPEATABLE READ`), phiên B sửa 25% số hàng của khoảng, rồi chạy `SELECT sum(total) ... FORCE INDEX(q4_cov)`. Đo `Innodb_buffer_pool_read_requests` (bộ đếm toàn server, máy lab không có tải khác):

| | Phiên B sửa `total` (có trong index) | Phiên B sửa `note` (ngoài index) |
|---|---|---|
| A trước khi B sửa | 64 | 64 |
| A sau khi B sửa | **86 237** | 64 |
| Phiên mới (snapshot sau update) | 98 | 64 |

Cùng kết quả đúng cho A (tổng không đổi giữa hai lần), cùng plan `Using index`, nhưng công việc tăng hơn 1 000 lần. Phiên mới gần như không bị ảnh hưởng: với nó các page đã đủ cũ.

### So sánh hai cơ chế

| | PostgreSQL | InnoDB |
|---|---|---|
| Đơn vị kiểm tra | page **heap** (visibility map) | page **secondary index** (trx id) |
| Sửa cột ngoài index | vẫn làm mất bit | không ảnh hưởng page index |
| Ai bị ảnh hưởng | **mọi** phiên đọc, tới khi VACUUM | chủ yếu phiên có snapshot **cũ hơn** lần sửa |
| Phục hồi | cần `VACUUM` | tự hết khi snapshot cũ đóng (purge dọn entry chết) |

---

## 5. Cái giá khi ghi

Mỗi index thêm một lần chèn cho mỗi hàng mới. Index phủ còn thêm ba thứ: entry to hơn (nhiều page, nhiều WAL/redo, chiếm buffer pool), nhiều `UPDATE` phải đụng index, và page split thường hơn.

Với PostgreSQL, khoản đắt nhất là **HOT**. Update là HOT khi không đổi cột nào được index tham chiếu (trừ summarizing index như BRIN) và page còn chỗ. [S8] Cột trong `INCLUDE` cũng là cột được index tham chiếu, và lab xác nhận:

![[Database-Mastery/assets/dbm-qo-03-03-hot.svg]]

| 200 000 hàng, `UPDATE h SET b = b+1` cho 20% | HOT | WAL | Tổng index trước → sau |
|---|---|---|---|
| Không index nào chứa `b` | 40 000 | 25,0 MB | 4,5 → 4,5 MB |
| `(a) INCLUDE (b)` | **0** | 42,2 MB | 9,0 → 18,0 MB |
| `(a, b)` | **0** | 41,9 MB | 9,0 → 18,0 MB |

Chú ý dòng 2 và 3: với đường ghi, `INCLUDE` **không rẻ hơn** cột khoá. Hai dòng sau có thêm một index nên xuất phát ở 9,0 MB; sau update **cả hai** index phình gấp đôi, kể cả primary key (4,5 → 9,0 MB) vốn không liên quan gì tới `b`, vì không HOT thì mọi index đều nhận entry mới.

InnoDB không có khái niệm HOT: sửa cột không nằm trong secondary index nào thì không đụng secondary index; sửa cột nằm trong nó thì delete-mark cộng insert. [S7]

---

## 6. Những vấn đề hóc búa

### 6.1 "Index Only Scan" trên bảng nóng

**Hiện tượng.** Truy vấn dashboard nhanh sau deploy, chậm dần trong ngày, sáng hôm sau lại nhanh.

**Nguyên nhân.** Ghi liên tục tắt bit visibility; autovacuum chưa tới lượt. Ngưỡng kích hoạt tỷ lệ theo số hàng chết hoặc chèn, bảng lớn thì chờ lâu ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]]).

**Hệ thống xử lý và giới hạn.** Kết quả luôn đúng; chỉ mất phần "only". Planner ước lượng tỷ lệ all-visible từ `pg_class.relallvisible` (thử sửa cột này thì cost index-only scan đổi), con số có thể cũ.

**Phát hiện.** `Heap Fetches` trong `EXPLAIN ANALYZE`; `SELECT relpages, relallvisible FROM pg_class WHERE relname='q4'`.

**Xử lý.** Hạ `autovacuum_vacuum_scale_factor` và `autovacuum_vacuum_insert_scale_factor` cho riêng bảng; `fillfactor` để tăng HOT và pruning. Nếu phần dữ liệu nóng luôn bị sửa thì đừng trông vào index-only scan cho phần đó.

> [!question]- Hiểu lầm: "`ANALYZE` là đủ"
> `ANALYZE` cập nhật thống kê, không bật bit visibility. Việc đó của `VACUUM` (từ 19 thêm pruning khi query quét bảng). [S6]

### 6.2 Một transaction cũ làm mất covering trên cả bảng

**Hiện tượng.** `VACUUM` chạy đều mà `Heap Fetches` không giảm; hoặc plan đổi sang bitmap scan.

**Nguyên nhân.** Một snapshot cũ (báo cáo dài, `idle in transaction`, replication slot, replica bật `hot_standby_feedback`) giữ mốc dọn dẹp. `VACUUM` không xoá được phiên bản cũ nên page không thể all-visible.

**Đo được.** Với một phiên `REPEATABLE READ` đang ngủ (trên bảng **khác**, `customers`): `VACUUM (VERBOSE) q4` báo `5000 are dead but not yet removable`; câu truy vấn bị planner chuyển về `Bitmap Heap Scan`, 13 195 buffer. Phiên đó đóng, `VACUUM` lại: Index Only Scan, 157 buffer.

**Phát hiện.** `pg_stat_activity.backend_xmin`, `pg_replication_slots.xmin`, `pg_prepared_xacts`.

**Xử lý.** `idle_in_transaction_session_timeout`; đưa báo cáo dài sang replica **không** feedback (chấp nhận bị huỷ truy vấn) hoặc kho phân tích.

> [!question]- Tự kiểm: transaction kia không hề đọc `q4`, sao vẫn chặn?
> Nó có thể đọc `q4` bất cứ lúc nào bằng snapshot của mình, nên các phiên bản cũ phải được giữ.

### 6.3 `Using index` mà vẫn đọc clustered index

**Hiện tượng.** MySQL: báo cáo chạy trong transaction dài chậm dần dù plan không đổi.

**Nguyên nhân.** Mục 4. Mỗi entry trên page "quá mới" phải tra clustered index và lội chuỗi undo.

**Giới hạn.** `EXPLAIN` không hiện; `EXPLAIN ANALYZE` cũng vẫn in `Covering index`.

**Phát hiện.** Chênh lệch `Innodb_buffer_pool_read_requests` quanh câu truy vấn (ở môi trường không tải); `trx_started` cũ trong `information_schema.innodb_trx`; `History list length` trong `SHOW ENGINE INNODB STATUS`.

**Xử lý.** Cắt transaction đọc dài thành nhiều đoạn; `READ COMMITTED` cho báo cáo không cần một snapshot duy nhất.

> [!question]- Hiểu lầm: "MVCC của MySQL nằm ở undo nên index không bị ảnh hưởng"
> Lab: 64 lượt đọc thành 86 237.

### 6.4 Index phủ trở thành bảng thứ hai

**Hiện tượng.** Index có 8 cột `INCLUDE`; `UPDATE` chậm, index lớn gần bằng bảng, và truy vấn mới thêm một cột vào `SELECT` là mất covering.

**Nguyên nhân.** Covering gắn chặt với **danh sách cột của một câu**. `SELECT *`, hay ORM lấy cả entity, không bao giờ được phủ. Cột rộng còn có thể làm `INSERT` lỗi vì entry vượt kích thước tối đa. [S3]

**Phát hiện.** `pg_relation_size` của index so với bảng; `n_tup_hot_upd / n_tup_upd` trong `pg_stat_user_tables`.

**Xử lý.** Chỉ phủ cho đường đọc nóng, ít cột, cột ít đổi. Ở tầng ứng dụng dùng projection (DTO) thay vì nạp entity.

> [!question]- Tự kiểm: thêm điều kiện lọc trên cột không có trong index thì sao?
> Phải vào bảng để kiểm, mất covering hoàn toàn, có thể chậm hơn cả trước khi tối ưu; đây là ví dụ của [S2].

### 6.5 Không phủ được thì "lấy hàng muộn"

**Hiện tượng.** `ORDER BY ... LIMIT 20 OFFSET 100000` đọc 100 020 hàng đầy đủ chỉ để bỏ 100 000.

**Nguyên nhân.** Hàng được lấy **trước** khi bị bỏ.

**Xử lý.** *Deferred join*: chọn khoá bằng index hẹp, rồi mới join lại lấy cột rộng. Được đo ở QO-04.

```sql
SELECT o.* FROM (SELECT id FROM q4 ORDER BY created_at, id LIMIT 20 OFFSET 100000) k
JOIN q4 o USING (id) ORDER BY o.created_at, o.id;
```

Giới hạn: vẫn quét 100 020 entry; chỉ bỏ được phần lấy hàng.

> [!question]- Hiểu lầm: "Subquery luôn chậm hơn"
> Ở đây subquery chính là phần rẻ: nó chỉ đụng index.

### 6.6 Expression index và index-only scan

**Hiện tượng.** Index trên `lower(email)` phục vụ `WHERE` tốt, nhưng `SELECT lower(email)` vẫn không index-only.

**Nguyên nhân.** Planner PostgreSQL chỉ xét index-only khi mọi **cột** cần dùng có trong index; nó không suy ra rằng `email` chỉ cần bên trong `lower`. [S3]

**Xử lý.** `CREATE INDEX ON t (lower(email)) INCLUDE (email);` như tài liệu gợi ý [S3], rồi xác nhận bằng `EXPLAIN` (chạy thử trên 16.16: ra `Index Only Scan`).

> [!question]- Tự kiểm: cái giá của cách này?
> Lưu cả biểu thức lẫn cột gốc, và `email` đổi thì mất HOT.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16 và MySQL 8.0.46, ngày 2026-12-24. Autovacuum được tắt **riêng cho bảng lab** để điều khiển visibility map.

```sql
-- PostgreSQL
CREATE TABLE q4 (id bigint PRIMARY KEY, customer_id bigint NOT NULL,
  total numeric(12,2) NOT NULL, note varchar(120) NOT NULL)
  WITH (autovacuum_enabled = off);
INSERT INTO q4 SELECT g, 1 + ((g*7919) % 50000), ((g*37)%100000)/100.0, repeat('x',80)
  FROM generate_series(1::bigint,1000000) g;
CREATE INDEX q4_cov ON q4 (customer_id) INCLUDE (total);
VACUUM ANALYZE q4;
-- chạy EXPLAIN (ANALYZE, BUFFERS) câu ở mục 1, rồi:
UPDATE q4 SET note = repeat('y',80) WHERE customer_id BETWEEN 1000 AND 1999 AND id % 4 = 0;
-- EXPLAIN lại, VACUUM q4, EXPLAIN lại
```

```sql
-- MySQL, phiên A
SET SESSION transaction_isolation = 'REPEATABLE-READ';
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read_requests';
SELECT sum(total) FROM q4 FORCE INDEX (q4_cov) WHERE customer_id BETWEEN 1000 AND 1999;
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read_requests';
-- phiên B: UPDATE q4 SET total = total + 1 WHERE customer_id BETWEEN 1000 AND 1999 AND id % 4 = 1;
-- phiên A: đo lại, rồi COMMIT
```

---

## 8. Checklist

- [ ] Đã đo số hàng phải lấy; covering chỉ đáng khi con số đó lớn.
- [ ] Danh sách cột của câu truy vấn nhỏ và ổn định.
- [ ] PostgreSQL: theo dõi `Heap Fetches`, `relallvisible`, tuổi snapshot.
- [ ] Đã kiểm cột thêm vào có bị `UPDATE` thường xuyên không (HOT).
- [ ] MySQL: không lặp lại khoá chính trong định nghĩa index nếu không cần thứ tự của nó.
- [ ] Đã đo kích thước index trước và sau (dedup có thể mất).
- [ ] Không còn index hẹp trùng tiền tố mà không ai cần.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] · [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Lợi ích phụ thuộc số hàng và clustering; rủi ro khi thêm điều kiện lọc | S2 |
| Index-only scan cần visibility map; `INCLUDE`; expression index; entry quá rộng | S3 |
| Cột include chỉ ở lá | S3, S4 |
| Dedup không dùng được với `INCLUDE`, `numeric` | S5 |
| Visibility map: hai bit, ai bật ai tắt | S6 |
| InnoDB: delete-mark, khi nào bỏ covering | S7 |
| Điều kiện HOT | S8 |
| Số đo, plan; `INCLUDE` làm mất HOT | Lab của bài |

### Danh mục

- **S1** https://www.postgresql.org/support/versioning/ và https://endoflife.date/mysql
- **S2** https://use-the-index-luke.com/sql/clustering/index-only-scan-covering-index
- **S3** https://www.postgresql.org/docs/current/indexes-index-only-scans.html
- **S4** https://www.postgresql.org/docs/current/indexes-multicolumn.html
- **S5** https://www.postgresql.org/docs/current/btree.html
- **S6** https://www.postgresql.org/docs/current/storage-vm.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html
- **S8** https://www.postgresql.org/docs/current/storage-hot.html

> Lưu ý trung thực: (1) Chỉ chạy trên 16.16 và 8.0.46. (2) ◇ chưa kiểm chứng: mức chênh khi dữ liệu không nằm trong RAM. (3) Số `read_requests` là bộ đếm toàn server, có thể gồm vài lượt đọc nền; bậc độ lớn mới là điều đáng tin. (4) Đoạn SQL lab rút gọn so với bảng lab gốc (ít cột hơn) nên số buffer bạn đo có thể khác.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
