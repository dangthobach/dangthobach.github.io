---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, performance, query-optimization, sargable, index, postgresql, mysql]
aliases: [SARGable, predicate sargability, ép kiểu ngầm, implicit conversion, LIKE index, OR UNION]
---

# QO-01 — Điều kiện SARGable: viết sao để index còn dùng được

> **Bài này dành cho ai?** Bạn đã biết B-tree là gì, đã đọc `EXPLAIN`, nhưng vẫn gặp câu truy vấn "có index mà chậm". Bài này đi tới gốc: điều kiện nào biến thành **biên quét** của index, điều kiện nào chỉ là **bộ lọc** chạy sau.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm Tối ưu truy vấn. Mọi ví dụ chạy trên cùng một bộ dữ liệu ở PostgreSQL và MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Plan ghi `Index Only Scan` mà vẫn đọc cả triệu entry, vì sao?
> 2. `order_code = 1500000` (cột `VARCHAR`) chạy thế nào trên PostgreSQL và trên MySQL?
> 3. Vì sao truyền `BigDecimal` cho cột `BIGINT` làm PostgreSQL quét toàn bảng?
> 4. `LIKE '15000%'` đã không có wildcard ở đầu, sao vẫn không dùng được index?
> 5. `OR` nào index xử lý được, `OR` nào phải viết lại?
> 6. Điều kiện SARGable rồi thì index có chắc nhanh hơn không?

> [!summary] TL;DR (7 dòng)
> 1. **SARGable** (*search argument able*): điều kiện mà engine dịch được thành "bắt đầu quét index từ khoá này, dừng ở khoá kia".
> 2. Index sắp theo **giá trị cột**. Bọc cột trong hàm, phép tính hay ép kiểu là hỏi theo một thứ tự khác, cây không trả lời được.
> 3. Ép kiểu rơi vào **hằng số** thì vô hại; rơi vào **cột** thì mất index. PostgreSQL và MySQL chọn phía ép khác nhau.
> 4. `LIKE` chỉ thu hẹp được nhờ phần **trước wildcard đầu tiên**, và còn phụ thuộc collation và việc planner có biết giá trị tham số.
> 5. `OR` trong một bảng có thể gộp nhiều index (BitmapOr, index merge). `OR` nối hai bảng thì nên viết thành `UNION`.
> 6. Trong plan, phân biệt `Index Cond` / `range` (biên quét) với `Filter` / `type=index` (đọc rồi mới loại).
> 7. SARGable là điều kiện **cần**, không phải đủ: điều kiện khớp 98% bảng thì index không cứu được.

---

## 0. Ẩn dụ: danh bạ xếp theo họ

Danh bạ giấy xếp theo họ tên. "Tìm mọi người họ Trần" thì mở đúng vùng chữ T. "Tìm mọi người mà tên **viết ngược** bắt đầu bằng `na`" thì phải lật từng trang: thông tin vẫn nằm đó, nhưng **thứ tự xếp** không giúp gì. Index cũng vậy: nó là một danh sách đã sắp theo giá trị cột (kèm cây để nhảy tới giữa danh sách). Câu hỏi nào không diễn đạt được thành một đoạn liền nhau của danh sách ấy thì phải đọc hết.

## 1. Phiên bản và bộ dữ liệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - PostgreSQL mới nhất là 19.0; 18.7, 17.12, 16.16 còn được hỗ trợ. [S1]
> - MySQL: 8.0 đã hết Extended Support ngày 30/4/2026 (bản cuối 8.0.46); 8.4 LTS và 9.7 LTS đang được hỗ trợ. [S2]
> - **Lab trong bài chạy trên PostgreSQL 16.16 và MySQL 8.0.46** (gói Ubuntu 24.04), tức là không phải bản mới nhất. Chỗ nào bản mới đổi hành vi có ghi riêng theo tài liệu, **chưa chạy**.

Hai bảng, nạp **cùng một file CSV** vào hai hệ:

```sql
-- customers: 50 000 hàng
customers(id bigint PK, email varchar(80), full_name varchar(80), city varchar(40))
-- orders: 1 000 000 hàng
orders(id bigint PK, customer_id bigint, order_code varchar(20),  -- chuỗi toàn chữ số
       status varchar(12),                                       -- 96% là 'DONE'
       created_at timestamp /* datetime ở MySQL */, total numeric(12,2),
       coupon varchar(20),                                       -- 98% NULL
       note varchar(120))
-- index: orders(created_at), (order_code), (customer_id), (coupon); customers(email)
```

Môi trường: máy ảo 2 vCPU; PostgreSQL `shared_buffers = 512MB`, `max_parallel_workers_per_gather = 0`, collation database `C.UTF-8`; MySQL buffer pool 512 MB, `utf8mb4_0900_ai_ci`. Thời gian là **một lần chạy**, dùng để so bậc độ lớn, không phải benchmark.

---

## 2. Cơ chế: biên quét và bộ lọc

### 2.1 Ba thứ một điều kiện có thể trở thành

| Vai trò | Ý nghĩa | PostgreSQL in là | MySQL in là |
|---|---|---|---|
| **Access predicate** (biên quét) | Quyết định bắt đầu và dừng ở đâu trong index | `Index Cond` | `range`, `ref`, `eq_ref`, `const` |
| **Index filter** | Kiểm tra trên entry index, loại trước khi đọc hàng | `Filter` trên Index Only Scan, hoặc một phần `Index Cond` không thu hẹp được | `Using index condition` (ICP), `Using where; Using index` |
| **Table filter** | Đọc hàng rồi mới kiểm tra | `Filter` | `Using where` |

Chỉ loại đầu làm giảm lượng index phải đọc. Một chi phí ẩn: với B-tree, `Index Cond` của PostgreSQL có thể chứa cả điều kiện không thu hẹp được biên (chuyện của composite index, xem QO-02), nên khi nghi ngờ hãy nhìn `Buffers` và số hàng bị loại.

Về mặt thuật toán: access predicate cho chi phí `O(log N + k)` với `k` là số entry thoả; filter cho chi phí `O(N)` dù kết quả chỉ 1 hàng.

### 2.2 Vì sao bọc hàm là mất

B-tree lưu khoá theo thứ tự của toán tử so sánh trên **giá trị cột**. Với `f(col) = x`, engine cần biết tập `col` thoả mãn có liền nhau trong thứ tự đó không và biên ở đâu. Nói chung nó không biết: `f` là hộp đen. [S3] Có những hàm mà con người thấy rõ là đơn điệu (`date(created_at)`), nhưng optimizer chỉ suy ra khi có quy tắc viết sẵn cho đúng trường hợp đó; hai bản trong lab không tự làm.

![[Database-Mastery/assets/dbm-qo-01-01-access-vs-filter.svg]]

```sql
-- A: bọc hàm
SELECT count(*) FROM orders WHERE date(created_at) = '2026-03-15';
-- B: khoảng nửa mở, cùng kết quả (1 372 hàng)
SELECT count(*) FROM orders
WHERE created_at >= '2026-03-15' AND created_at < '2026-03-16';
```

Kết quả đo:

| | A | B |
|---|---|---|
| PostgreSQL plan | `Index Only Scan` + `Filter`, `Rows Removed by Filter: 998628` | `Index Only Scan` + `Index Cond` |
| PostgreSQL buffer, thời gian | 2 736 · 65 ms | 7 · 0,18 ms |
| MySQL plan | `Covering index scan` đọc 1e+6 entry, rồi `Filter: cast(created_at as date)` | `Covering index range scan`, 1 372 entry |
| MySQL thời gian | 149 ms | 0,55 ms |

Để ý dòng A của PostgreSQL: vẫn in **"Index Only Scan using orders_created"**. Tên node chứa chữ "Index" không chứng minh điều gì.

Dùng khoảng **nửa mở** `>= đầu AND < đầu kỳ sau` thay vì `BETWEEN ... '23:59:59'`: nó không bỏ sót phần lẻ giây và không phụ thuộc độ chính xác của kiểu. Phép tính cũng theo quy tắc này: chuyển nó sang phía hằng số.

```sql
WHERE id + 0 = 500                                   -- Seq Scan / table scan ở cả hai hệ
WHERE created_at + interval '1 day' > '2026-12-30'   -- Seq Scan (PostgreSQL)
WHERE created_at > timestamp '2026-12-30' - interval '1 day'   -- SARGable
```

### 2.3 Khi không viết lại được: index trên biểu thức

Nếu nghiệp vụ thật sự hỏi theo `lower(email)` hay một trường trong JSON, hãy **đổi thứ tự của index** cho khớp câu hỏi.

```sql
-- PostgreSQL: expression index
CREATE INDEX orders_created_date ON orders ((created_at::date));
-- MySQL 8.0.13+: functional key part, chú ý hai lớp ngoặc
CREATE INDEX orders_created_date ON orders ((date(created_at)));
```

Cả hai bản lab đều cho câu A dùng index mới **mà không sửa SQL**: PostgreSQL ra `Index Cond: (date(created_at) = ...)` 0,23 ms, MySQL ra `Index lookup` 1,4 ms. Giới hạn:

- Biểu thức trong query phải **khớp** biểu thức đã định nghĩa. [S3][S8]
- MySQL cài functional key part bằng **cột ảo ẩn**, chỉ cho hàm được phép trong generated column, không cho prefix, không làm primary key; `SUBSTRING(col,1,10)` không phục vụ được `SUBSTRING(col,1,9)`; so sánh chuỗi sinh bởi `CAST` còn phải khớp collation. [S8] Functional key part có từ 8.0.13. [S9]
- Mỗi index mới là một lần ghi thêm cho mọi `INSERT` và một phần `UPDATE`. Viết lại điều kiện thì không tốn gì; thêm index thì tốn mãi mãi.

---

## 3. Ép kiểu ngầm: phía nào bị ép

![[Database-Mastery/assets/dbm-qo-01-02-chieu-ep-kieu.svg]]

### 3.1 MySQL: chuỗi so với số được so như số

Khi so một chuỗi với một số, MySQL so cả hai dưới dạng **double**. [S10] Hệ quả với cột `VARCHAR`: `'1'`, `' 1'`, `'1a'` đều thành 1, nên không có đoạn liền nhau nào trong index chuỗi ứng với "bằng số 1", và MySQL không thể dùng index. [S10]

```sql
EXPLAIN SELECT * FROM orders WHERE order_code = 1500000;
-- type=ALL, possible_keys=orders_code, key=NULL, rows=990820
SHOW WARNINGS;
-- 1739: Cannot use ref access on index 'orders_code' due to type or collation conversion
-- 1739: Cannot use range access on index 'orders_code' due to type or collation conversion
```

Đo: quét 1 triệu hàng, 292 ms, trả về 1 hàng. Với `'1500000'`: `Index lookup`, tức là vài page. Không có lỗi nào; chỉ có chậm, và còn có thể **sai**: tài liệu cho ví dụ `WHERE c3 = 0` trên cột chuỗi trả về mọi hàng không phải số (kèm warning), và hai số 64-bit khác nhau có thể "bằng nhau" do làm tròn double. [S10]

Chiều ngược lại vô hại: cột số, hằng chuỗi (`id = '500'`) thì hằng được ép, plan vẫn `const`.

### 3.2 PostgreSQL: chặt hơn, nhưng có một cái bẫy riêng

PostgreSQL không có toán tử `varchar = integer`, nên câu trên **báo lỗi ngay**:

```
ERROR:  operator does not exist: character varying = integer
```

Lỗi sớm là may. Cái bẫy nằm ở các kiểu số: `bigint` so với `int` dùng được index (cùng họ toán tử số nguyên), nhưng `bigint` so với `numeric` thì **cột** bị nâng lên `numeric`:

```sql
EXPLAIN SELECT * FROM orders WHERE id = 500.0;
-- Seq Scan on orders
--   Filter: ((id)::numeric = 500.0)

PREPARE pn(numeric) AS SELECT * FROM orders WHERE id = $1;
EXPLAIN EXECUTE pn(500);          -- cũng Seq Scan, đọc 1 triệu hàng, ~78 ms
```

`::numeric` xuất hiện **trên tên cột** trong `Filter` là dấu hiệu nhận dạng. Cùng câu `id = 500.0` trên MySQL vẫn tra thẳng khoá chính.

### 3.3 Đường lỗi thật nằm ở tầng ứng dụng

SQL viết tay hiếm khi có `500.0`, nhưng driver thì gửi **kiểu** kèm tham số:

- pgjdbc: `setBigDecimal` gắn tham số với kiểu `numeric`. [S11] Một entity khai báo ID là `BigDecimal` hoặc `BigInteger` (ORM có thể ánh xạ sang `NUMERIC`) sẽ rơi đúng vào bẫy trên. Chuyên gia trên mailing list PostgreSQL chẩn đoán đúng ca này với composite primary key: cột `bigint` hiện thành `(col)::numeric` trong `Filter`; cách sửa là `setLong` hoặc `setObject(..., Types.BIGINT)`. [S12]
- pgjdbc `setString` gắn `varchar` hoặc "chưa xác định" tuỳ cấu hình `stringtype`. [S11]
- MySQL: `setLong` cho cột `VARCHAR` (mã đơn, số điện thoại, số tài liệu) sinh so sánh số, tức quét toàn bảng [S10]. Connector/J gắn `setLong` thành `BIGINT` ([NativeQueryBindings](https://raw.githubusercontent.com/mysql/mysql-connector-j/release/9.x/src/main/core-impl/java/com/mysql/cj/NativeQueryBindings.java)), và `PREPARE` với tham số số trên server 8.0.46 ra `type=ALL`; chưa chạy qua chính Connector/J.

### 3.4 Thời gian

`created_at` là `timestamp` (không múi giờ). So với hằng `timestamptz`, PostgreSQL **vẫn dùng index** (có toán tử liên kiểu trong cùng họ datetime), nhưng kết quả phụ thuộc `TimeZone` của phiên: máy lab đặt +07 nên `'2026-12-30 00:00+00'` hiện thành `07:00+07`. Còn nếu ép ngược, `created_at::timestamptz >= ...`, thì ra `Seq Scan`. Index còn hay mất, và kết quả đúng hay lệch 7 giờ, là **hai câu hỏi khác nhau**.

---

## 4. LIKE

Chỉ phần **trước wildcard đầu tiên** làm access predicate; phần còn lại là filter. [S4] `'WIN%D'` quét đoạn `WIN...` rồi lọc; `'%TERM'` không có biên nào.

### 4.1 Prefix còn phụ thuộc collation (PostgreSQL)

`order_code LIKE '15000%'`, index B-tree thường, database collation `C.UTF-8`:

```
Index Only Scan using orders_code ... (actual rows=100)
  Filter: ((order_code)::text ~~ '15000%'::text)
  Rows Removed by Filter: 999900          -- 60 ms
```

Index thường sắp theo luật collation của locale, không phải theo từng ký tự, nên khi database không dùng collation `C` cần opclass `text_pattern_ops` / `varchar_pattern_ops`. [S7] Lưu ý: `C.UTF-8` **không** được PostgreSQL 16 coi là `C`, như lab cho thấy.

```sql
CREATE INDEX orders_code_pat ON orders (order_code text_pattern_ops);
-- Index Cond: ((order_code ~>=~ '15000') AND (order_code ~<~ '15001'))   0,06 ms
```

Index `pattern_ops` không phục vụ `<`, `>` hay `ORDER BY` theo collation thường; cần cả hai thì giữ cả hai index (phép `=` thì nó làm được). [S7] Hoặc khai báo cột mã là `COLLATE "C"` ngay từ đầu.

MySQL với `utf8mb4_0900_ai_ci` làm `range` luôn trên index thường: `over ('15000' <= order_code <= '15000????...')`, 100 entry, 0,05 ms.

### 4.2 Wildcard ở đầu

`LIKE '%5000'`: cả hai đọc hết 1 triệu entry (PostgreSQL `Filter`, MySQL `Covering index scan` 176 ms). Lựa chọn:

| Nhu cầu | PostgreSQL | MySQL |
|---|---|---|
| Chứa chuỗi con bất kỳ | GIN/GiST `pg_trgm` | `ngram` FULLTEXT parser (khác `LIKE`: natural language mode trả cả hàng chỉ khớp một phần; từ khoá 1 ký tự không khớp khi `ngram_token_size` = 2) |
| Chỉ tìm theo **đuôi** | index trên `reverse(col)`, hỏi `reverse(col) LIKE '0005%'` | generated column đảo chuỗi |
| Tìm theo từ | full-text search | `MATCH ... AGAINST` |

### 4.3 Khi mẫu là tham số

Planner chỉ tính được biên `~>=~ '15000'` khi **biết** mẫu. Với generic plan, mẫu là `$1`:

```sql
SET plan_cache_mode = force_generic_plan;
PREPARE pl(text) AS SELECT count(*) FROM orders WHERE order_code LIKE $1;
EXPLAIN EXECUTE pl('15000%');
-- Index Only Scan using orders_code_pat
--   Filter: ((order_code)::text ~~ $1)        <-- mất biên quét dù có đúng index
```

Đây là điều Use The Index, Luke cảnh báo: với bind parameter, PostgreSQL có thể phải giả định mẫu bắt đầu bằng wildcard. [S4] Ở chế độ `auto`, năm lần đầu dùng custom plan, sau đó chỉ chuyển sang generic nếu chi phí ước lượng của nó không cao hơn đáng kể trung bình custom. [S13] Cơ chế chọn đã mổ ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]].

---

## 5. OR, IN, phủ định và NULL

### 5.1 OR trong một bảng

```sql
SELECT * FROM orders WHERE order_code = '1500000' OR customer_id = 42;
```

- PostgreSQL: `BitmapOr` hai index, 0,21 ms. Mỗi index dựng một bitmap vị trí hàng, OR lại, rồi đọc bảng theo thứ tự vật lý; vì vậy **thứ tự của index mất**, `ORDER BY` phải sort thêm. [S14]
- MySQL: index merge (plan in `Deduplicate rows sorted by row ID` trên hai range scan), 0,18 ms. Union chỉ áp dụng cho một số dạng điều kiện; dạng khác dùng sort-union, phải gom và sắp row ID trước khi trả hàng đầu tiên. [S15]

Điều kiện tiên quyết: **mọi nhánh** đều có index. Đổi một nhánh thành `total = 999.99` (không index) thì cả hai quét toàn bảng: một nhánh đã cần đọc hết, index của nhánh kia không tiết kiệm được gì.

### 5.2 OR nối hai bảng

```sql
SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.order_code = '1500000' OR c.email = 'user7@example.com';
```

![[Database-Mastery/assets/dbm-qo-01-03-or-union.svg]]

Không nhánh nào loại được hàng của **một** bảng trước khi join: một order sai `order_code` vẫn có thể được giữ nhờ email của khách. PostgreSQL join đủ rồi lọc (301 ms, `Rows Removed by Join Filter: 999979`); MySQL lặp 50 000 khách, mỗi khách tra 20 đơn (2 444 ms).

```sql
SELECT o.id FROM orders o WHERE o.order_code = '1500000'
UNION
SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE c.email = 'user7@example.com';
```

PostgreSQL 0,14 ms, MySQL khoảng 0,08 ms, cùng 21 hàng. Hai điều phải giữ đúng ngữ nghĩa:

- Dùng `UNION` (khử trùng) theo **khoá duy nhất** của hàng kết quả. Nếu danh sách SELECT không chứa khoá, `UNION` sẽ gộp nhầm hai hàng khác nhau có giá trị giống nhau; khi đó lấy `id` trong `UNION` rồi join lại lấy cột.
- `UNION ALL` chỉ đúng khi hai nhánh rời nhau; muốn dùng, thêm điều kiện loại trừ ở nhánh sau và cẩn thận với `NULL`.

### 5.3 IN

`IN` là một chuỗi phép bằng, SARGable ở cả hai: PostgreSQL viết thành `customer_id = ANY ('{1,2,3}')` trong `Index Cond`; MySQL làm ba range. Trên 16.16, viết tay `=1 OR =2 OR =3` lại ra `BitmapOr` ba lần quét; PostgreSQL 18 biết biến chuỗi `OR` như vậy thành mảng [S5] (chưa chạy). PostgreSQL 17 cũng cải thiện việc B-tree tìm một tập giá trị. [S6]

Danh sách **rất dài** đẻ ra vấn đề khác:

- MySQL: số khoảng bằng từ `eq_range_index_dive_limit` (lab: 200) trở lên thì ước lượng bằng thống kê index thay vì thăm dò index, rẻ hơn nhưng thô hơn: muốn thăm dò tới N khoảng thì đặt N + 1, còn `0` là luôn thăm dò. [S16] Vượt `range_optimizer_max_mem_size` (lab: 8 MB) thì optimizer bỏ range, có thể quét toàn bảng kèm warning 3170. [S16]
- Cả hai: số tham số thay đổi mỗi lần làm SQL text khác nhau, hỏng cache và thống kê theo câu lệnh. Với PostgreSQL, truyền **một mảng** (`= ANY (?)`) giữ được một câu lệnh.

### 5.4 Phủ định

`status <> 'DONE'` là hai khoảng `< 'DONE'` và `> 'DONE'`. MySQL làm đúng vậy: `range ... (status < 'DONE') OR ('DONE' < status)`. PostgreSQL thì `<>` không phải toán tử của B-tree nên nó chỉ là `Filter`, kể cả sau khi tạo index trên `status`. Cách chắc chắn ở cả hai là liệt kê phần cần lấy:

```sql
WHERE status IN ('NEW','PAID','CANCELLED')     -- Index Cond: status = ANY(...)
```

Đánh đổi: trạng thái mới thêm sau này sẽ bị bỏ sót. Với tập "chưa xong" cố định, partial index của PostgreSQL (`WHERE status <> 'DONE'`) thường hợp hơn.

### 5.5 NULL

- `IS NULL`, `IS NOT NULL` dùng được B-tree ở cả hai: lab ra `Index Cond: (coupon IS NULL)` và MySQL `lookup (coupon=NULL)`. (Oracle khác: xem chương NULL của [S3].)
- `col = NULL` không bao giờ đúng; `NOT IN` với danh sách có `NULL` trả rỗng. Đây là ngữ nghĩa ba trị, không phải hiệu năng.
- `COALESCE(coupon,'') = 'C50'` là bọc hàm: mất index. Viết `coupon = 'C50'`.
- PostgreSQL 17 tự bỏ `IS NOT NULL` thừa trên cột `NOT NULL`. [S6]

---

## 6. Những vấn đề hóc búa

### 6.1 Plan "có index" mà vẫn đọc tất cả

**Hiện tượng.** Review plan thấy `Index Scan` / `key: orders_created` là yên tâm, production vẫn chậm và tuyến tính theo kích thước bảng.

**Nguyên nhân.** Engine có thể quét **toàn bộ** index vì nó nhỏ hơn bảng (covering) hoặc để lấy thứ tự cho `ORDER BY`. Đó là `Index Only Scan` + `Filter` ở PostgreSQL, `type=index` ở MySQL.

**Cách hệ thống xử lý và giới hạn.** Đây là lựa chọn hợp lý của optimizer khi không có access predicate; nó không cảnh báo gì.

**Phát hiện.** `EXPLAIN (ANALYZE, BUFFERS)`: nhìn `Rows Removed by Filter` và `Buffers`. MySQL `EXPLAIN ANALYZE`: chữ **"index scan"** (đọc hết) khác **"index range scan"** và **"index lookup"**; so `actual rows` của node lá với số hàng trả ra.

**Trong thực tế.** Đặt ngưỡng theo tỷ số `hàng đọc / hàng trả`. Trong `pg_stat_statements`, câu có `shared_blks_hit + read` rất lớn so với `rows` là ứng viên; MySQL dùng `rows_examined / rows_sent` trong slow log.

**Lab.** Chạy hai câu A, B ở mục 2.2.

> [!question]- Hiểu lầm: "Thấy tên index trong plan là tối ưu rồi"
> Tên index chỉ cho biết đọc **cấu trúc nào**, không cho biết đọc **bao nhiêu** của nó.

### 6.2 Kiểu của tham số do framework quyết định

**Hiện tượng.** Câu chạy trong console vài mili-giây, từ ứng dụng thì vài giây.

**Nguyên nhân.** Console gõ literal (`id = 500`), ứng dụng bind `numeric` (hoặc số cho cột chuỗi). Hai câu **khác nhau** về kiểu nên khác plan (mục 3).

**Giới hạn.** PostgreSQL không tự ép ngược tham số về kiểu cột vì phép ép đó có thể đổi nghĩa (500.5 sang `bigint` là gì?). MySQL không chọn ép hằng sang chuỗi vì một số ứng với nhiều chuỗi. [S17]

**Phát hiện.** PostgreSQL: `auto_explain` để bắt plan của câu thật; tìm `(cot)::kieu` trong `Filter`. Tái hiện bằng `PREPARE p(numeric)` đúng kiểu driver gửi, **không** bằng literal. MySQL: `SHOW WARNINGS` sau `EXPLAIN` (mã 1739).

**Xử lý.** Sửa kiểu ở entity/mapper; không "vá" bằng index trên `(id::numeric)`. Kiểm tra cả schema: cùng một mã mà bảng này `BIGINT`, bảng kia `VARCHAR` thì join giữa chúng cũng dính đúng bệnh này.

> [!question]- Tự kiểm: vì sao `WHERE id = '500'` không sao mà `WHERE id = 500.0` lại sao (PostgreSQL)?
> `'500'` là literal chưa gắn kiểu, được hiểu theo kiểu của cột. `500.0` đã là `numeric`, nên phải tìm toán tử cho cặp `bigint, numeric`, và lời giải là nâng cột lên `numeric`.

### 6.3 Collation và charset lệch giữa hai cột join (MySQL)

**Hiện tượng.** Join hai bảng theo email, bảng cũ `utf8mb3`, bảng mới `utf8mb4`. Đảo thứ tự join thì từ mili-giây thành quét toàn bảng.

**Nguyên nhân.** Để so sánh, phía `utf8mb3` được chuyển sang `utf8mb4` (tập cha). Nếu phía bị chuyển là cột **dùng để tra** (bảng bên trong của nested loop), index của nó không dùng được. Lab, `c3.email` là `utf8mb3`, `customers.email` là `utf8mb4`:

```
-- c3 ngoài, customers trong: chuyển giá trị c3 rồi tra index utf8mb4
-> Index lookup on c using customers_email (email=c3.email)
-- ép customers ngoài (STRAIGHT_JOIN): index của c3 vô dụng
-> Inner hash join (<hash>(c.email)=<hash>(c3.email))
    -> Index scan on c3 ...   -> Table scan on c
```

Cùng charset nhưng **hai collation** (`utf8mb4_general_ci` và `utf8mb4_0900_ai_ci`) thì lab báo lỗi thẳng `ERROR 1267 Illegal mix of collations`.

**Phát hiện.** So `information_schema.COLUMNS.COLLATION_NAME` của các cặp cột join/khoá ngoại.

**Xử lý.** Đồng nhất charset và collation (đổi kiểu cột là thao tác nặng, lên kế hoạch DDL online). Tạm thời: ép ở phía **giá trị đem đi tra**, không ép phía cột được tra.

> [!question]- Hiểu lầm: "`COLLATE` trong WHERE là cách sửa vô hại"
> `col COLLATE x = ?` là một biểu thức trên cột; nếu `x` khác collation của index thì index không còn đúng thứ tự.

### 6.4 Một plan cho mọi tham số

**Hiện tượng.** Màn hình tìm kiếm nhiều bộ lọc tuỳ chọn, viết một SQL tĩnh:

```sql
WHERE (:customerId IS NULL OR customer_id = :customerId)
```

**Nguyên nhân.** Plan dùng chung phải đúng cả khi tham số là `NULL` (không lọc gì), nên điều kiện không thể làm biên quét. [S18]

**Đo trên PostgreSQL 16.16** với `count(*)`:

| Chế độ | Plan | Thời gian |
|---|---|---|
| custom plan | `Index Cond: (customer_id = '42')` (đã rút gọn `OR`) | dưới 1 ms |
| generic plan | `Filter: (($1 IS NULL) OR (customer_id = $1))`, loại 999 980 entry | 37 ms |

MySQL 8.0.46 thì khác: `PREPARE` rồi `EXECUTE` với `@a=42` ra `lookup (customer_id=42)`, với `@a=NULL` ra `Count rows in orders`: điều kiện được rút gọn lại theo giá trị **mỗi lần chạy**, khớp nhận định MySQL không bị vì không giữ plan cache. [S18]

**Giới hạn.** `plan_cache_mode = auto` thường tự giữ custom plan khi generic đắt hơn rõ [S13], nên lỗi không phải lúc nào cũng hiện; nó hiện khi chi phí **ước lượng** của hai loại gần nhau dù chi phí thật xa nhau.

**Xử lý.** Sinh SQL chỉ chứa điều kiện đang dùng, vẫn bind tham số (Criteria API, jOOQ, MyBatis `<if>`) [S18]; hoặc `SET LOCAL plan_cache_mode = force_custom_plan` cho riêng giao dịch đó, trả giá bằng thời gian lập plan mỗi lần.

> [!question]- Tự kiểm: với MySQL, mẫu này có an toàn tuyệt đối không?
> Trong lab thì plan thích ứng theo giá trị. Nhưng `col = IFNULL(?, col)` hay `col LIKE CONCAT('%', ?, '%')` vẫn là điều kiện trên cột không rút gọn được; hãy đo dạng bạn thật sự viết.

### 6.5 OR xuyên bảng do yêu cầu "tìm theo bất cứ gì"

**Hiện tượng.** Ô tìm kiếm khớp mã đơn **hoặc** email **hoặc** tên khách: thời gian bằng một lần join toàn bộ, kể cả khi kết quả 0 hàng.

**Nguyên nhân và giới hạn.** Mục 5.2. PostgreSQL 16 và MySQL 8.0 trong lab không tự tách thành `UNION`; phép biến đổi `OR` của PostgreSQL 18 là gộp thành mảng cho **cùng một cột** [S5], không phải trường hợp này.

**Phát hiện.** `Rows Removed by Join Filter` lớn; điều kiện `OR` nằm ở node join thay vì node scan.

**Xử lý.** `UNION` theo khoá; hoặc bảng/cột tìm kiếm gộp sẵn (phi chuẩn hoá, trigram hay full-text) nếu số nhánh nhiều; phân trang trên `UNION` cần nghĩ kỹ (QO-04).

> [!question]- Hiểu lầm: "UNION chậm vì phải sort khử trùng"
> Khử trùng trên 21 hàng gần như miễn phí. `UNION` đắt khi mỗi nhánh trả **nhiều** hàng; lúc đó đo lại.

### 6.6 SARGable nhưng index không giúp

**Hiện tượng.** Với `SELECT count(*)`, `coupon IS NULL` có `Index Cond` chuẩn chỉnh mà vẫn 88 ms; `coupon IS NOT NULL` chỉ 1,8 ms (còn `SELECT *` với `IS NULL` thì PostgreSQL chọn `Seq Scan`).

**Nguyên nhân.** 980 000 hàng thoả so với 20 000. Access predicate chỉ giảm việc khi nó **chọn lọc**. Khi phải lấy thêm cột ngoài index, mỗi entry còn là một lần nhảy vào heap (PostgreSQL) hoặc clustered index (MySQL), nên với tỷ lệ lớn, quét tuần tự thường rẻ hơn và optimizer sẽ bỏ index, đúng như thiết kế.

**Phát hiện.** So `rows` ước lượng với `actual`. MySQL trong lab ước lượng `coupon IS NULL` chỉ 495 410 hàng trong khi thực tế 980 000: thống kê của cột lệch phân bố mạnh có thể sai gấp đôi.

**Xử lý.** Partial index cho phía hiếm (PostgreSQL); với MySQL, ghép cột lệch vào composite index sau cột chọn lọc; hoặc chấp nhận quét.

> [!question]- Tự kiểm: `status <> 'DONE'` khớp 4% bảng. Vì sao viết thành `IN` vẫn đáng?
> 4% là đủ chọn lọc để index có ích, nhưng PostgreSQL chỉ dùng được nó làm biên quét khi điều kiện là các phép bằng/khoảng.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> Toàn bộ số liệu chạy ngày 2026-12-24 trên PostgreSQL 16.16 và MySQL 8.0.46.

Dựng dữ liệu PostgreSQL (MySQL: `\copy` ra CSV rồi `LOAD DATA INFILE`, `NULL` ghi là `\N`):

```sql
CREATE TABLE customers AS
SELECT g::bigint id, 'user'||g||'@example.com' email FROM generate_series(1,50000) g;
ALTER TABLE customers ADD PRIMARY KEY (id);
CREATE TABLE orders AS
SELECT g::bigint id,
       1+((g::bigint*7919)%50000) customer_id,
       (1000000+g)::text order_code,
       (CASE WHEN g%100=0 THEN 'NEW' WHEN g%100<4 THEN 'PAID'
             WHEN g%100<5 THEN 'CANCELLED' ELSE 'DONE' END)::varchar(12) status,
       timestamp '2025-01-01' + g*interval '63 seconds' created_at,
       (((g*37)%100000)/100.0)::numeric(12,2) total,
       (CASE WHEN g%50=0 THEN 'C'||(g%500) END)::varchar(20) coupon,
       repeat('x',80) note
FROM generate_series(1,1000000) g;
ALTER TABLE orders ADD PRIMARY KEY (id),
  ALTER order_code TYPE varchar(20);
CREATE INDEX orders_created  ON orders(created_at);
CREATE INDEX orders_code     ON orders(order_code);
CREATE INDEX orders_customer ON orders(customer_id);
CREATE INDEX orders_coupon   ON orders(coupon);
CREATE INDEX customers_email ON customers(email);
VACUUM ANALYZE;
```

(Lab gốc tạo bảng bằng `CREATE TABLE` tường minh; bản rút gọn trên cho cùng dữ liệu các cột được dùng.)

Bài tập: với mỗi câu ở mục 2 đến 5, **đoán trước** `Index Cond` hay `Filter` rồi mới chạy `EXPLAIN (ANALYZE, BUFFERS)`.

---

## 8. Checklist khi review câu truy vấn

- [ ] Cột trong `WHERE`/`ON` đứng **trần** một bên phép so sánh; phép tính và ép kiểu nằm ở phía hằng.
- [ ] Lọc thời gian bằng khoảng nửa mở.
- [ ] Kiểu tham số do driver gửi khớp kiểu cột; đã thử `EXPLAIN` bằng prepared statement đúng kiểu.
- [ ] Cột join cùng kiểu, cùng charset và collation.
- [ ] `LIKE` prefix: collation hoặc opclass phù hợp; đã kiểm cả trường hợp generic plan.
- [ ] Không có `%x%` trên bảng lớn mà thiếu index trigram/full-text.
- [ ] `OR` giữa hai bảng đã viết thành `UNION` theo khoá.
- [ ] Danh sách `IN` có giới hạn kích thước.
- [ ] Không còn `(:p IS NULL OR col = :p)` trên đường nóng của PostgreSQL.
- [ ] Đã xem `hàng đọc / hàng trả`, không chỉ xem tên node.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]] · [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]]
- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]] · [[Database-Patterns/PostgreSQL/12-UNION-and-LIKE-Optimization]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản PostgreSQL, MySQL | S1, S2 |
| Hàm là hộp đen với optimizer; index trên biểu thức phải khớp; MySQL dùng generated column / functional key part | S3, S8, S9 |
| `LIKE`: chỉ tiền tố làm access predicate; bind parameter | S4 |
| PostgreSQL 18: `OR` thành mảng | S5 |
| PostgreSQL 17: B-tree với `IN`, bỏ `IS NOT NULL` thừa | S6 |
| `pattern_ops` và collation | S7 |
| MySQL so chuỗi với số bằng double, không dùng được index | S10, S17 |
| pgjdbc gắn kiểu `numeric`, `varchar`/unspecified; ca bigint so như numeric | S11, S12 |
| Custom và generic plan | S13 |
| BitmapOr mất thứ tự index | S14 |
| Index merge | S15 |
| `eq_range_index_dive_limit = 0`, `range_optimizer_max_mem_size`, warning 3170 | S16 (giá trị 200 và 8 MB đọc từ server lab) |
| Mẫu "smart logic" và khác biệt giữa các hệ | S18 |
| Mọi plan, số hàng, thời gian, warning 1739, lỗi 1267 | Lab của bài |

### Danh mục

- **S1** https://www.postgresql.org/support/versioning/
- **S2** https://endoflife.date/mysql (trang tổng hợp bên thứ ba)
- **S3** https://use-the-index-luke.com/sql/where-clause và https://use-the-index-luke.com/sql/where-clause/functions/case-insensitive-search
- **S4** https://use-the-index-luke.com/sql/where-clause/searching-for-ranges/like-performance-tuning
- **S5** https://www.postgresql.org/docs/release/18.0/
- **S6** https://www.postgresql.org/docs/release/17.0/
- **S7** https://www.postgresql.org/docs/current/indexes-opclass.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/create-index.html
- **S9** https://dev.mysql.com/doc/relnotes/mysql/8.0/en/news-8-0-13.html
- **S10** https://dev.mysql.com/doc/refman/8.4/en/type-conversion.html
- **S11** https://raw.githubusercontent.com/pgjdbc/pgjdbc/master/pgjdbc/src/main/java/org/postgresql/jdbc/PgPreparedStatement.java
- **S12** https://www.postgresql.org/message-id/194ab08d4e0392152ed7dfd3fa4a6ea7de6250a6.camel%40cybertec.at
- **S13** https://www.postgresql.org/docs/current/sql-prepare.html
- **S14** https://www.postgresql.org/docs/current/indexes-bitmap-scans.html
- **S15** https://dev.mysql.com/doc/refman/8.4/en/index-merge-optimization.html
- **S16** https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html
- **S17** https://use-the-index-luke.com/sql/where-clause/obfuscation/numeric-strings
- **S18** https://use-the-index-luke.com/sql/where-clause/obfuscation/smart-logic

> Lưu ý trung thực: (1) Lab dùng PostgreSQL 16.16 và MySQL 8.0.46; hành vi 17/18/19 và 8.4/9.x chưa chạy. (2) Trang tài liệu `current`/8.4 được dùng để giải thích hành vi quan sát trên bản cũ hơn. (3) Chưa chạy qua Connector/J thật; phần đó dựa trên source driver và `PREPARE` trên server. (4) Thời gian đo một lần trên 2 vCPU, cache đã ấm một phần.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|DOC-05 MongoDB: index và aggregation]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
