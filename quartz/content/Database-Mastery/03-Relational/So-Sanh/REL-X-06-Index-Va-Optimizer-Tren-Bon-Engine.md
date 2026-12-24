---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, relational, postgresql, mysql, oracle, sqlserver, index, optimizer, comparison]
aliases: [So sánh index bốn RDBMS, So sánh optimizer, Skip scan, Filtered index, Partial index]
---

# REL-X-06 — Index và optimizer: cùng một truy vấn trên bốn engine

> **Bài này dành cho ai?** Bạn tối ưu tốt trên một RDBMS và cần biết phản xạ nào **mang theo được** sang engine khác, phản xạ nào sẽ sai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Bài nền: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Thiếu cột dẫn đầu của composite index thì mỗi engine làm gì?
> 2. Vì sao "partial index cho hàng đang chờ xử lý" không chép thẳng sang MySQL được?
> 3. Hai index đơn có thay được một composite index không, trên engine nào?
> 4. Engine nào biết `city` quyết định `country`, và phải khai gì?
> 5. Một câu có tham số được lập plan lúc nào trên từng engine?
> 6. Vì sao MySQL có thể chọn index để đọc 99% bảng?

> [!summary] TL;DR
> 1. Cùng là "B-tree index" nhưng khác ở **hàng nằm đâu**: PostgreSQL heap; InnoDB clustered theo primary key; Oracle heap hoặc IOT; SQL Server heap hoặc clustered index.
> 2. Skip scan: Oracle có, MySQL có (điều kiện hẹp), PostgreSQL từ 18, SQL Server không seek được theo cột sau.
> 3. Index một phần: PostgreSQL (partial), SQL Server (filtered), Oracle (giả lập bằng biểu thức trả `NULL`), MySQL **không có**.
> 4. Tương quan cột: PostgreSQL và Oracle có thống kê đa cột phải khai; histogram của MySQL chỉ một cột.
> 5. MySQL tối ưu lại mỗi lần thực thi; ba engine kia cache plan và mỗi bên có cơ chế riêng chống "một plan cho mọi giá trị".
> 6. Kết luận từ lab: **đo lại trên engine đích**, đừng mang theo quy tắc ngón tay cái.

---

## 0. Ẩn dụ: bốn người thủ thư

Cùng một yêu cầu, bốn thủ thư có bốn thói quen. Người thứ nhất gom hết mã kệ rồi mới đi một vòng. Người thứ hai cất sách ngay trong tủ phiếu theo mã số. Người thứ ba biết lật từng ngăn khi bạn quên nói chữ cái đầu. Người thứ tư giữ sẵn lộ trình đã đi lần trước, đúng hay sai tuỳ người hỏi lần này có giống lần trước.

## 1. Phạm vi đo

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên **PostgreSQL 16.16** và **MySQL 8.0.46** (gói Ubuntu; MySQL 8.0 đã hết hỗ trợ). Bản hiện hành mới hơn: PostgreSQL 19, MySQL 8.4 LTS trở lên. **Oracle và SQL Server không chạy được** trong môi trường này: mọi cột của hai engine là từ tài liệu.

**Ký hiệu trong mọi bảng:** `[Đ]` đo trong lab của bài; `[TL]` theo tài liệu chính thức (hoặc bài trong series đã đối chiếu tài liệu); `◇` kiến thức nền chưa đối chiếu.

Dữ liệu: bảng `o` 1.000.000 hàng, hai engine sinh bằng cùng công thức.

```sql
-- id, region = n%10, status = 'new' cho 1% hàng, còn lại 'done',
-- customer_id = n*7919 % 10000, product_id = n*31 % 1000,
-- city = n%1000, country = city/100   (city quyết định country)
-- created_at cách nhau 30 giây, email 'User<n>@x.io', pad CHAR(100)
CREATE INDEX o_reg_cre ON o(region, created_at);
CREATE INDEX o_cust    ON o(customer_id);
CREATE INDEX o_prod    ON o(product_id);
CREATE INDEX o_email   ON o(email);
CREATE INDEX o_status  ON o(status);
```

PostgreSQL chạy với `shared_buffers` mặc định, `jit=off`, không parallel; MySQL với buffer pool 1 GB. Vì cấu hình khác nhau, **thời gian chỉ so trong cùng một engine** (trước và sau khi đổi index), không dùng để xếp hạng hai engine.

---

## 2. Khác biệt gốc: hàng nằm ở đâu

| | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Tổ chức bảng mặc định | heap `[TL]` | clustered theo PK `[TL]` | heap; IOT là tuỳ chọn `[TL]` | clustered index hoặc heap `[TL]` |
| Secondary index trỏ tới | TID `[TL]` | giá trị PK `[TL]` | rowid `[TL]` | khoá clustered hoặc RID `[TL]` |
| Đọc nhiều hàng rải rác | Bitmap Heap Scan sắp theo block `[Đ]` | MRR sắp theo PK `[TL]` | `BY INDEX ROWID BATCHED` `[TL]` | Nested Loops (kể cả Key/RID Lookup) có prefetch: `WITH UNORDERED PREFETCH` / `WITH ORDERED PREFETCH` trong plan; theo blog của kỹ sư Microsoft, không phải tài liệu sản phẩm [S10] |
| Ẩn index để thử xoá | không có lệnh chính thức ◇ | `INVISIBLE` `[TL]` | `INVISIBLE` `[TL]` | `DISABLE` (bỏ luôn dữ liệu index) ◇ |

Hệ quả trực tiếp: trong InnoDB và bảng clustered của SQL Server, cột khoá chính đã nằm sẵn trong mọi secondary index, nên nhiều truy vấn "tự nhiên covering"; khoá chính dài làm mọi index phình. SQL Server tự thêm khoá clustered vào nonclustered index ([S2]); InnoDB xem MY-06.

---

## 3. Bảy kịch bản

### 3.1 Thiếu cột dẫn đầu

```sql
SELECT region, created_at FROM o
WHERE created_at >= '2025-03-01' AND created_at < '2025-03-01 01:00';   -- 120 hàng
```

![[Database-Mastery/assets/dbm-rel-x-06-01-skip-scan.svg]]

| Engine | Hành vi | Số đo |
|---|---|---|
| PostgreSQL 16 | Index Only Scan **toàn bộ** `o_reg_cre` | 3.835 buffer, 43 ms `[Đ]` |
| PostgreSQL 18+ | Có B-tree skip scan `[TL]` [S5] | không đo |
| MySQL 8.0 | `Covering index skip scan` | 0,2 ms `[Đ]`; tắt `skip_scan`: 193 ms `[Đ]` |
| Oracle | `INDEX SKIP SCAN` khi cột đầu ít giá trị `[TL]` | — |
| SQL Server | Không seek được theo cột sau; chỉ scan `[TL]` [S2] | — |

Skip scan của MySQL có điều kiện ngặt: một bảng, chỉ tham chiếu cột nằm trong index, không `GROUP BY`/`DISTINCT`, phải có điều kiện khoảng ([S6]). Đổi `SELECT region, created_at` thành `SELECT sum(amount)` (không covering) thì MySQL quay về **table scan 209 ms** `[Đ]`, trong khi PostgreSQL 16 vẫn đi qua index rồi vào heap, 12 ms `[Đ]`.

Cách viết chạy tốt ở mọi engine khi cột đầu có ít giá trị cố định là tự liệt kê: `WHERE region IN (0,…,9) AND created_at …`. Đo được: MySQL 0,18 ms, PostgreSQL 1,6 ms `[Đ]`.

### 3.2 Hai index đơn, điều kiện `OR` và `AND`

| Truy vấn | PostgreSQL 16 | MySQL 8.0 | Oracle | SQL Server |
|---|---|---|---|---|
| `customer_id=5 OR product_id=7` (1.100 hàng) | `BitmapOr`, 5,5 ms `[Đ]` | `Deduplicate rows sorted by row ID` (index merge union), 5,3 ms `[Đ]` | OR expansion hoặc chuyển rowid sang bitmap ◇ | index union ◇ |
| `customer_id=19 AND product_id=311` (0 hàng) | `BitmapAnd`, 0,19 ms `[Đ]` | `Intersect rows sorted by row ID`, 0,47 ms `[Đ]` | gộp bitmap `[TL]` cho bitmap index | index intersection ◇ |

PostgreSQL dựng bitmap trong bộ nhớ từ bất kỳ B-tree nào. MySQL chỉ giao khi mỗi vế là so bằng đủ mọi cột của index (hoặc dải trên PK). Cả hai vẫn phải quét **hết dải của từng index**: composite index đúng vẫn thắng khi từng vế lớn mà giao nhỏ.

### 3.3 Hàm trên cột

```sql
SELECT id FROM o WHERE lower(email) = 'user5@x.io';
```

| Engine | Trước | Cách sửa | Sau |
|---|---|---|---|
| PostgreSQL | Seq Scan 235 ms `[Đ]` | expression index `(lower(email))` | 0,04 ms `[Đ]` |
| MySQL | quét cả index `o_email` 228 ms `[Đ]` | functional index `((lower(email)))`, hoặc bỏ `lower()` | 0,03 ms; 0,01 ms `[Đ]` |
| Oracle | full scan `[TL]` | function-based index | `[TL]` |
| SQL Server | scan ◇ | computed column rồi index lên nó `[TL]` [S2] | — |

Điểm khác nằm ở **collation**. Cột `email` của MySQL trong lab dùng collation mặc định không phân biệt hoa thường, nên `WHERE email = 'user5@x.io'` tìm ra `User5@x.io` bằng index thường `[Đ]`. Mang câu đó sang PostgreSQL hay Oracle là mất hàng, không báo lỗi. Chi tiết: [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation]].

### 3.4 Giá trị lệch: chỉ index phần cần

1% hàng `status='new'`, câu "20 việc mới nhất":

```sql
SELECT id, created_at FROM o WHERE status='new' ORDER BY created_at DESC LIMIT 20;
```

| Engine | Công cụ | Kết quả |
|---|---|---|
| PostgreSQL | `CREATE INDEX o_new ON o(created_at) WHERE status='new'` | 21,9 ms xuống 0,05 ms; index **240 kB** so với 6,8 MB `[Đ]` |
| MySQL | không có partial index `[TL]`; dùng `(status, created_at)` | 22,3 ms xuống 0,31 ms; index 21,5 MB `[Đ]` |
| Oracle | `CASE WHEN status='new' THEN created_at END` (hàng toàn `NULL` không vào index) `[TL]` | truy vấn phải viết đúng biểu thức đó |
| SQL Server | filtered index `… WHERE status='new'` `[TL]` [S2] | — |

Ba cái bẫy khi chuyển engine:

- PostgreSQL và SQL Server: câu có tham số `status = @s` **không chắc** dùng được index một phần, vì plan phải đúng cho mọi giá trị. Lab PostgreSQL với `plan_cache_mode=force_generic_plan`: `EXECUTE q('new')` bỏ `o_new`, quay sang `o_status` `[Đ]`. SQL Server ◇.
- Oracle: điều kiện gốc `status='new'` không khớp function-based index; phải viết `CASE …`.
- MySQL: index ghép chứa cả 99% hàng không ai tìm, nên trả giá ghi đầy đủ.

### 3.5 Covering

```sql
SELECT sum(amount) FROM o WHERE customer_id BETWEEN 100 AND 109;   -- 1.000 hàng
```

| Engine | Cú pháp | Trước / sau | Điều kiện để thật sự không đọc bảng |
|---|---|---|---|
| PostgreSQL | `(customer_id) INCLUDE (amount)` | 3,9 → 0,15 ms `[Đ]` | page all-visible trong visibility map (`Heap Fetches: 0` sau `VACUUM`) `[Đ]` |
| MySQL | `(customer_id, amount)`, không có `INCLUDE` | 2,8 → 0,28 ms `[Đ]` | MVCC có thể vẫn phải vào clustered index ◇ |
| Oracle | thêm cột vào khoá | `[TL]` | — |
| SQL Server | `INCLUDE` `[TL]` [S2] | — | — |

Xem [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]].

### 3.6 Hai cột tương quan

`city` quyết định `country`. Ước lượng cho `country=3 AND city=305` (thật 1.000):

![[Database-Mastery/assets/dbm-rel-x-06-02-uoc-luong.svg]]

| Engine | Mặc định | Công cụ | Sau |
|---|---|---|---|
| PostgreSQL | 99 `[Đ]` | `CREATE STATISTICS (dependencies, mcv)` + `ANALYZE` | 1.267 `[Đ]` |
| MySQL | 9.886 `[Đ]` | histogram **từng cột** | 99 `[Đ]`; không có thống kê đa cột ◇ |
| Oracle | giả định độc lập khi không có gì thêm `[TL]` [S8] | column group; SQL plan directive có thể dẫn tới tạo tự động nếu bật `AUTO_STAT_EXTENSIONS` (mặc định `OFF`) `[TL]` [S8] | — |
| SQL Server | CE 120 trở lên giả định **có thể** tương quan giữa các cột cùng bảng `[TL]` [S3] | thống kê nhiều cột ◇ | — |

Hai chi tiết đáng nhớ. MySQL không histogram đoán 9.886 vì nhân hai hằng số đoán cho cột không index (khoảng 10% mỗi vế ◇); có histogram thì ra 99, **đúng theo giả định độc lập nhưng sai hơn theo hướng nguy hiểm** (ước lượng thấp). Composite index `(country, city)` sẽ cho MySQL đếm trực tiếp bằng index dive.

### 3.7 Join và giá trị tham số

Join `o` với 10.000 khách rồi gộp theo hạng khách:

| Engine | Thuật toán join | Đo |
|---|---|---|
| PostgreSQL | nested loop, hash, merge; chọn **hash** | 258 ms `[Đ]` |
| MySQL | nested loop và hash (hash khi không index nào dùng được cho điều kiện join [S7]) | chọn nested loop qua index 381 ms; ép bỏ index thì hash 539 ms `[Đ]` |
| Oracle | nested loops, hash, sort merge; adaptive plan đổi NL sang hash lúc chạy `[TL]` [S9] | — |
| SQL Server | nested loops, hash, merge, adaptive join (compat ≥ 140, batch mode) `[TL]` [S1] | — |

Câu có tham số `count(amount) WHERE status = ?`:

| Engine | Lập plan khi nào | Chống lệch bằng |
|---|---|---|
| PostgreSQL | custom 5 lần đầu, sau đó so cost với generic `[TL]` | `plan_cache_mode` |
| MySQL | tối ưu lại mỗi lần thực thi `[Đ]` (plan `?='new'` và `?='done'` có ước lượng khác nhau) | không cần |
| Oracle | hard parse có bind peeking; adaptive cursor sharing về sau `[TL]` | ACS, SPM: [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing]] |
| SQL Server | cache plan theo giá trị lúc biên dịch | PSP: nhiều plan variant, compat ≥ 160, **chỉ cho vị từ bằng** `[TL]` [S4] |

---

## 4. Những vấn đề hóc búa

### 4.1 MySQL đọc 99% bảng qua secondary index

**Hiện tượng.** `WHERE status='done'` (990.000/1.000.000 hàng) chạy `Index lookup using o_status`: 935–1.172 ms. Thêm `IGNORE INDEX` thì table scan 325 ms `[Đ]`.

**Nguyên nhân.** Plan ghi `rows=494300`, chỉ khoảng nửa bảng, dù thật là 99%. Có vẻ ước lượng bị chặn ở nửa số hàng ◇; cost index vì thế (58.055) thấp hơn cost table scan (101.735).

**Cách hệ thống xử lý và giới hạn.** Không có cơ chế tự sửa trong câu này. PostgreSQL cùng dữ liệu chọn Seq Scan ngay (ước lượng 989.600) `[Đ]`.

**Phát hiện.** So `rows` với `actual rows` trong `EXPLAIN ANALYZE`; `actual` gấp đôi ước lượng ở mức hàng trăm nghìn là tín hiệu.

**Xử lý.** Đừng index cột hai giá trị đứng một mình; ghép `(status, created_at)` cho truy vấn thật; hoặc hint cho riêng câu quét phần lớn bảng.

> [!question]- Tự kiểm: vì sao không xoá luôn `o_status`?
> Truy vấn tìm 1% `'new'` vẫn cần một index bắt đầu bằng `status`.

### 4.2 "Đã có index một phần" mà ORM không dùng

**Hiện tượng.** Chạy tay trong console thì 0,05 ms, qua ứng dụng thì 20 ms.

**Nguyên nhân.** Ứng dụng gửi `status = $1`. Planner của PostgreSQL chỉ dùng partial index khi **chứng minh được** vị từ truy vấn kéo theo vị từ index; với tham số chưa biết thì không chứng minh được.

**Giới hạn.** Custom plan (5 lần đầu) vẫn dùng được, nên lỗi có thể chỉ xuất hiện **sau lần thứ sáu** trên một connection.

**Phát hiện.** `pg_prepared_statements.generic_plans`; `EXPLAIN` thấy `$1` trong điều kiện.

**Xử lý.** Viết hằng số `status = 'new'` thẳng trong câu cho trạng thái cố định; hoặc `force_custom_plan` cho câu đó.

> [!question]- Hiểu lầm: "Prepared statement luôn nhanh hơn"
> Nó tiết kiệm parse và plan, đổi lại có thể mất plan tốt nhất cho giá trị lệch.

### 4.3 Sửa ước lượng tương quan: ba cách không tương đương

**Hiện tượng.** Ước lượng thấp 10 lần làm planner chọn nested loop cho đầu vào lớn.

**Nguyên nhân.** Nhân selectivity theo giả định độc lập.

**Giới hạn.** `dependencies` của PostgreSQL không nhìn giá trị, nên tổ hợp mâu thuẫn vẫn bị ước lượng cao (PG-32 mục 4.2). Column group của Oracle và thống kê PostgreSQL đều chỉ trong một bảng. MySQL chỉ còn composite index hoặc hint.

**Xử lý.** Khi di chuyển engine, coi các `CREATE STATISTICS`, column group, histogram là **mã nguồn**: liệt kê, chuyển, đo lại. Công cụ chuyển schema thường bỏ qua chúng ◇.

> [!question]- Tự kiểm: histogram MySQL làm ước lượng từ 9.886 thành 99. Plan có chắc tốt hơn?
> Không. Ước lượng gần giả định độc lập hơn nhưng xa sự thật theo hướng thấp. Phải đo plan.

### 4.4 Quy tắc "cột chọn lọc nhất đứng đầu"

**Hiện tượng.** Index thiết kế theo quy tắc đó trên engine này chạy tệ trên engine khác.

**Nguyên nhân.** Thứ tự cột quyết định bởi **dạng vị từ** (bằng trước, khoảng sau, rồi sort) và bởi truy vấn nào dùng chung tiền tố; skip scan che khuyết điểm ở nơi này mà không ở nơi khác (3.1). Tài liệu SQL Server cũng đặt cột của vị từ bằng/khoảng lên đầu trước, rồi mới xét độ chọn lọc ([S2]).

**Xử lý.** Thiết kế theo tiền tố truy vấn thật; coi skip scan là phao cứu.

> [!question]- Tự kiểm: `(created_at, region)` có phục vụ tốt `region=3 AND created_at` trong một tháng?
> Không tối ưu: khoảng trên cột đầu làm `region` chỉ còn lọc, không thu hẹp dải.

### 4.5 Chuyển engine mang theo index thừa hoặc thiếu

**Hiện tượng.** Sau migration, ghi chậm hơn hoặc đọc chậm hơn dù "index y hệt".

**Nguyên nhân.** InnoDB tự có đuôi PK; PostgreSQL thì không, nên `(a)` trên MySQL phục vụ `ORDER BY a, id` còn PostgreSQL phải khai `(a, id)`. MySQL bắt buộc index cho cột foreign key còn PostgreSQL không tự tạo ◇. Partial index và `INCLUDE` không có chỗ ánh xạ sang MySQL.

**Phát hiện.** Chạy bộ truy vấn thật trên dữ liệu đủ lớn, thu plan ở cả hai bên rồi so.

**Xử lý.** Thiết kế lại index theo workload, không dịch DDL từng dòng. Xem [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine]].

> [!question]- Hiểu lầm: "Optimizer hiện đại tự lo, index giống nhau là đủ"
> Bảy kịch bản trên cho bảy chỗ khác nhau với cùng schema.

---

## 5. Lab tự chạy

```sql
-- PostgreSQL
EXPLAIN (ANALYZE, BUFFERS) SELECT region, created_at FROM o
 WHERE created_at >= '2025-03-01' AND created_at < '2025-03-01 01:00';
CREATE INDEX o_new ON o(created_at) WHERE status='new';
CREATE STATISTICS s_cc (dependencies, mcv) ON country, city FROM o; ANALYZE o;
SET plan_cache_mode = force_generic_plan;
PREPARE q(text) AS SELECT count(amount) FROM o WHERE status=$1;
EXPLAIN ANALYZE EXECUTE q('new');

-- MySQL
EXPLAIN ANALYZE SELECT region, created_at FROM o
 WHERE created_at >= '2025-03-01 00:00:00' AND created_at < '2025-03-01 01:00:00';
SET optimizer_switch='skip_scan=off';
ANALYZE TABLE o UPDATE HISTOGRAM ON country, city WITH 1024 BUCKETS;
EXPLAIN ANALYZE SELECT count(amount) FROM o WHERE status='done';
EXPLAIN ANALYZE SELECT count(amount) FROM o IGNORE INDEX(o_status) WHERE status='done';
```

## 6. Checklist

- [ ] Mỗi composite index: truy vấn nào dựa vào skip scan? Engine đích có không?
- [ ] Partial/filtered index: ứng dụng gửi hằng số hay tham số?
- [ ] Cặp cột tương quan đã được khai thống kê (hoặc composite index trên MySQL).
- [ ] Cột lệch: đã so `rows` với actual ở **cả** giá trị hiếm và giá trị phổ biến.
- [ ] So sánh chữ hoa thường: biết collation của từng engine.
- [ ] Không xếp hạng engine bằng số đo từ cấu hình khác nhau.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Thuật toán join, adaptive join của SQL Server | S1 |
| SQL Server: nested loops có prefetch, có và không giữ thứ tự (blog kỹ sư, không phải tài liệu sản phẩm) | S10 |
| Filtered index, included column, khoá clustered trong nonclustered, thứ tự cột | S2 |
| Giả định tương quan của CE SQL Server | S3 |
| PSP optimization | S4 |
| Skip scan PostgreSQL 18 | S5 |
| Điều kiện skip scan MySQL | S6 |
| Khi nào MySQL dùng hash join | S7 |
| Column group, SQL plan directive | S8 |
| Join method và adaptive plan của Oracle | S9 |
| Access path Oracle, index merge, invisible index | các bài ORA-05, MY-06 |
| Mọi số `[Đ]` | lab của bài, 2026-12-24 |

- **S1** https://learn.microsoft.com/en-us/sql/relational-databases/performance/joins?view=sql-server-ver17
- **S2** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-index-design-guide?view=sql-server-ver17
- **S3** https://learn.microsoft.com/en-us/sql/relational-databases/performance/cardinality-estimation-sql-server?view=sql-server-ver17
- **S4** https://learn.microsoft.com/en-us/sql/relational-databases/performance/parameter-sensitive-plan-optimization?view=sql-server-ver17
- **S5** https://www.postgresql.org/docs/release/18.0/
- **S6** https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/hash-joins.html
- **S8** https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/optimizer-statistics-concepts.html
- **S9** https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/joins.html
- **S10** Craig Freedman (Microsoft), *Random Prefetching*, blog lưu trữ trên Microsoft Learn: https://learn.microsoft.com/en-us/archive/blogs/craigfr/random-prefetching

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy. (2) Lab dùng PostgreSQL 16 và MySQL 8.0, cũ hơn bản hiện hành; skip scan của PostgreSQL 18 chưa đo. (3) Mỗi số đo lấy từ một đến hai lần chạy trên máy ảo nhỏ, chỉ nên đọc theo bậc độ lớn. (4) Mọi ô ◇ chưa đối chiếu; giải thích "ước lượng bị chặn ở nửa bảng" và "10% mỗi vế" là suy từ số trong plan.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07 Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-10-Index-Toan-Tap-Co-Che-Cac-Loai-Index-Va-Thiet-Ke-Theo-Bai-Toan|REL-X-10 Index toàn tập: cơ chế, các loại index trên bốn engine và thiết kế theo bài toán]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
