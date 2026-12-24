---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, performance, query-optimization, join, explain, execution-plan, postgresql, mysql]
aliases: [đọc execution plan, EXPLAIN ANALYZE, tối ưu join, nested loop, hash join, fan-out]
---

# QO-05 — Tối ưu join và đọc execution plan từ đầu đến cuối

> **Bài này dành cho ai?** Bạn chạy được `EXPLAIN ANALYZE` nhưng trước một cây hai chục dòng thì không biết nhìn đâu trước. Bài này đưa một quy trình đọc, rồi áp vào các ca hỏng điển hình.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm Tối ưu truy vấn. Cơ chế của từng thuật toán join nằm ở [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van]] và [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query]]; ở đây là **cách dùng**.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Nên đọc cây plan theo thứ tự nào?
> 2. `rows=3 loops=1251` nghĩa là bao nhiêu hàng?
> 3. Thiếu index trên cột join thì hai hệ phản ứng khác nhau thế nào?
> 4. Vì sao ước lượng quá **thấp** nguy hiểm, và thêm histogram có thể làm nó tệ hơn?
> 5. Vì sao `SUM` sau khi join hai bảng con lại gấp đôi?
> 6. Top-N mỗi nhóm: window function hay `LATERAL`?

> [!summary] TL;DR (7 dòng)
> 1. Plan là một cây; dữ liệu chảy từ **lá** lên **gốc**.
> 2. So `rows` ước lượng với thật ở từng nút; chỗ lệch **sâu nhất** là gốc bệnh.
> 3. Số trong nút là trung bình **một lần**; nhân với `loops`.
> 4. Nested loop: rẻ khi phía ngoài nhỏ và phía trong có index. Hash join: cho hai tập lớn, điều kiện bằng.
> 5. Điều kiện tương quan làm ước lượng nhân xác suất thành gần 0, kéo theo nested loop.
> 6. Join nhiều quan hệ một-nhiều nhân số hàng: sai kết quả trước khi là chậm.
> 7. Sửa theo thứ tự: câu hỏi (SQL), thống kê, index, rồi mới tới hint và tham số.

---

## 0. Ẩn dụ: dây chuyền bếp

Mỗi nút plan là một trạm bếp. Trạm cuối (gốc) chỉ xin trạm dưới "cho tôi phần tiếp theo"; yêu cầu đi xuống tới kho (lá), nguyên liệu đi ngược lên. Muốn biết vì sao món ra chậm, đừng nhìn quầy trả món trước; tìm trạm nào nhận **khối lượng khác xa dự tính**.

## 1. Phiên bản và dữ liệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành 19.0; MySQL được hỗ trợ 8.4 LTS, 9.7 LTS. [S1] **Lab chạy trên PostgreSQL 16.16 (không song song) và MySQL 8.0.46.** PostgreSQL 18 đổi vài thứ khi đọc plan: `ANALYZE` kèm `BUFFERS` mặc định, `rows` có phần thập phân, in số lần tìm index [S2]; chưa chạy.

`customers` 50 000 · `orders` 1 000 000 · `items` 3 000 000 (3 dòng mỗi đơn) · `payments` 2 000 000 (2 dòng cho mỗi đơn, ở 1 000 000 đơn đầu).

---

## 2. Quy trình đọc plan

1. **Nhìn tổng**: thời gian thực thi, thời gian lập plan, tổng buffer.
2. **Đi từ lá lên**: nút lá đọc bao nhiêu để trả bao nhiêu (`Rows Removed by Filter`).
3. **So ước lượng với thật** ở từng nút; đánh dấu chỗ lệch từ khoảng 10 lần.
4. **Nhân với `loops`** trước khi kết luận nút nào đắt.
5. **Tìm thao tác chặn**: sort, hash, materialize, và chúng có tràn đĩa không (`Batches > 1`, `external merge`).
6. **Trừ thời gian con khỏi cha** để biết thời gian riêng của một nút.

Những cái bẫy của con số, theo tài liệu PostgreSQL [S3]:

- `actual time` và `rows` là **trung bình mỗi vòng lặp**.
- `Buffers` của nút cha **đã gồm** các con; đừng cộng dồn.
- Dưới `Limit`, nút con dừng sớm nên `actual rows` thấp hơn ước lượng mà không phải sai ước lượng. Merge join cũng có thể dừng sớm một đầu vào, hoặc quét lại phía trong khi khoá ngoài trùng làm số hàng cao bất thường.
- Đo thời gian bản thân nó có chi phí; câu `UPDATE`/`DELETE` chạy thật, hãy bọc trong `BEGIN ... ROLLBACK`.

MySQL `EXPLAIN ANALYZE` (dạng cây) in `actual time=A..B rows=N loops=L`: `A` là thời gian tới hàng đầu, `B` tới hết, gồm cả con; khi `L > 1`, là trung bình mỗi vòng. [S4]

---

## 3. Một ca đầy đủ

"10 khách có doanh thu cao nhất từ các đơn `NEW` trong quý 4/2026."

```sql
SELECT c.id, c.full_name, sum(i.qty * i.price) AS rev
FROM customers c
JOIN orders o ON o.customer_id = c.id
JOIN items  i ON i.order_id    = o.id
WHERE o.status = 'NEW' AND o.created_at >= '2026-10-01'
GROUP BY c.id, c.full_name
ORDER BY rev DESC LIMIT 10;
```

### 3.1 Trước: thiếu index

PostgreSQL, rút gọn:

```
Hash Join  (rows=3426) (actual rows=3753)
  ->  Seq Scan on items          (actual rows=3000000)          -- 22 059 buffer
  ->  Hash
        ->  Index Scan using orders_created  (actual rows=1251)
              Filter: status = 'NEW'    Rows Removed by Filter: 123778
```

Ước lượng tốt, plan **hợp lý** với những gì đang có: không có đường nào vào `items` theo `order_id` thì phải đọc cả 3 triệu dòng. 379 ms.

MySQL 8.0.46 làm khác: quét `items` (3e+6 hàng), với **mỗi** dòng tra `orders` theo khoá chính rồi mới lọc trạng thái: `loops=3e+6`, **4 583 ms**.

### 3.2 Sau: hai index

```sql
CREATE INDEX items_order           ON items(order_id);
CREATE INDEX orders_status_created ON orders(status, created_at);
```

![[Database-Mastery/assets/dbm-qo-05-01-doc-cay-plan.svg]]

| | Trước | Sau |
|---|---|---|
| PostgreSQL | 379 ms, 25 459 buffer | **19 ms**, 6 776 buffer |
| MySQL | 4 583 ms | **23 ms** |

Đọc plan "sau": lá `orders` lấy đúng 1 251 hàng; hash join với `customers`; rồi nested loop gọi index `items` **1 251 lần**, mỗi lần 3 hàng, tổng khoảng 3 753 hàng và 5 004 buffer. Đó là nút đắt nhất, dù con số in ra trông bé tí (`0.005 ms`, `rows=3`).

Khoá ngoại **không** tự tạo index ở phía con trong PostgreSQL; InnoDB thì tạo index cho cột khoá ngoại nếu chưa có (đã kiểm trên 16.16 và 8.0.46). Đây là chỗ nên rà đầu tiên.

---

## 4. Chọn thuật toán join: bảng tra nhanh

| Thuật toán | Chi phí cỡ | Tốt khi | Cần | Vỡ khi |
|---|---|---|---|---|
| Nested loop + index | `N_ngoài × log M` | ngoài nhỏ, cần vài hàng đầu | index ở phía trong | `N_ngoài` thực lớn hơn ước lượng nhiều |
| Hash join | `N + M` | hai tập lớn, điều kiện bằng | bộ nhớ cho phía build | tràn đĩa; khoá lệch |
| Merge join | `N + M` sau khi đã sắp | đầu vào đã theo thứ tự khoá | index hoặc sort | phải sort tập lớn |

MySQL có nested loop (kể cả BKA) và hash join, không có merge join (danh sách kiểu join trong [access_path.h](https://raw.githubusercontent.com/mysql/mysql-server/mysql-8.4.0/sql/join_optimizer/access_path.h) của 8.4). Hash join được dùng khi điều kiện join không có index dùng được, và bị giới hạn bởi `join_buffer_size`, vượt thì tràn file. [S5] Tài liệu 8.4 nói vậy; lab 3.1 nhắc rằng khi **có** đường index (khoá chính `orders`), 8.0.46 vẫn chọn nested loop dù phải lặp 3 triệu lần.

Use The Index, Luke nhấn: index đúng phụ thuộc thuật toán join được dùng. [S6] Với hash join, index trên **cột join** không giúp; index trên **điều kiện lọc** của từng phía mới giúp.

---

## 5. Những vấn đề hóc búa

### 5.1 Ước lượng thấp vì điều kiện tương quan

**Hiện tượng.** Ba điều kiện trên ba cột phụ thuộc nhau (`x = y = z` theo dữ liệu), mỗi cái 1%.

**Nguyên nhân.** Optimizer nhân xác suất như thể độc lập: `0,01³`. PostgreSQL ước lượng **2** hàng, thật **20 000**.

![[Database-Mastery/assets/dbm-qo-05-02-uoc-luong-thap.svg]]

Tin là 2 hàng thì nested loop rẻ nhất; thực tế tra khoá chính `dev` 20 000 lần: 92 739 buffer, 199 ms.

**Cách hệ thống xử lý và giới hạn.** PostgreSQL có extended statistics:

```sql
CREATE STATISTICS ev3_st (dependencies, mcv) ON x, y, z FROM ev3;
CREATE STATISTICS dev_st (dependencies, mcv) ON a, b, c FROM dev;
ANALYZE dev; ANALYZE ev3;
```

Ước lượng thành 20 467, plan đổi sang hash join: 15 209 buffer, 84 ms (lần chạy lại: buffer y như vậy nhưng cả hai plan đều khoảng 172 ms, nên hãy tin số buffer hơn thời gian). [S7] Giới hạn: chỉ cho cột **cùng bảng**; tương quan xuyên bảng không có chỗ khai ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]]).

Một điều trung thực: ở truy vấn khác trong lab, ước lượng sai 2 000 lần (1 so với 2 000) mà plan **không đổi**, vì phía kia không có index nên hash join vẫn thắng. Sai ước lượng chỉ hại khi nó lật quyết định.

**MySQL: histogram làm tệ hơn.** Cùng ba điều kiện trên `dev` (thật 2 000):

| | `rows` ước lượng |
|---|---|
| Không index, không histogram | 199 (hệ số mặc định nhân ba lần) |
| Sau `ANALYZE TABLE dev UPDATE HISTOGRAM ON a,b,c` | **1** |

Histogram cho mỗi điều kiện con số đúng 1%, rồi vẫn nhân như độc lập. Thống kê "chính xác hơn" theo từng cột có thể đẩy tổng đi xa sự thật. Với MySQL, phương án thường là composite index `(a,b,c)` để optimizer thăm dò index lấy số thật (chạy thử trên 8.0.46: `rows` = 2000, đúng).

**Phát hiện.** `auto_explain` với `log_analyze`; tìm nút **sâu nhất** có tỷ số thật/ước lượng lớn.

> [!question]- Hiểu lầm: "`ANALYZE` là sửa được ước lượng sai"
> Thống kê mới đến đâu vẫn là thống kê **từng cột**; giả định độc lập còn nguyên.

### 5.2 Loops giấu chi phí

**Hiện tượng.** Mọi nút đều "0,00x ms" mà câu mất vài giây.

**Nguyên nhân.** Số in là trung bình mỗi lần. MySQL lab 3.1: `Single-row index lookup ... actual time=0.00104..0.00107 rows=1 loops=3e+6`, tức khoảng 3 giây chỉ cho nút này.

**Phát hiện.** Sắp các nút theo `time × loops`.

**Cách xử lý và giới hạn.** Giảm số vòng (lọc sớm ở phía ngoài, đổi thứ tự join qua index hợp lý) hoặc đổi sang hash join. PostgreSQL có `Memoize` cache kết quả phía trong khi khoá ngoài lặp; nó chỉ có lợi khi tỷ lệ lặp cao, và planner phải ước lượng được tỷ lệ đó.

> [!question]- Tự kiểm: `rows=3 loops=1251`, `Buffers: shared hit=4252 read=752`. Trung bình mỗi vòng mấy buffer?
> (4252 + 752) / 1251 = 4: đúng bằng đi ba tầng index cộng một page heap (hoặc tương đương).

### 5.3 Fan-out: nhanh hay chậm chưa bàn, kết quả đã sai

**Hiện tượng.** Thêm join `payments` để lấy tổng đã trả, doanh thu tự gấp đôi.

![[Database-Mastery/assets/dbm-qo-05-03-fan-out.svg]]

**Nguyên nhân.** Mỗi đơn có 3 items và 2 payments thành 6 hàng.

**Giới hạn của "cách sửa" phổ biến.** `DISTINCT` hay `SUM(DISTINCT ...)` xoá cả những giá trị trùng **hợp lệ**.

**Cách xử lý.** Gộp từng nhánh về một hàng mỗi đơn rồi mới join:

```sql
WITH i AS (SELECT order_id, sum(qty*price) v FROM items
           WHERE order_id <= 1000 GROUP BY order_id),
     p AS (SELECT order_id, sum(amount) a FROM payments
           WHERE order_id <= 1000 GROUP BY order_id)
SELECT sum(i.v), sum(p.a)
FROM orders o
LEFT JOIN i ON i.order_id = o.id
LEFT JOIN p ON p.order_id = o.id
WHERE o.id <= 1000;          -- 449850.00 | 20000.00, 2,6 ms
```

Chú ý điều kiện lọc được **lặp lại trong CTE**: đừng trông vào optimizer đẩy điều kiện qua `GROUP BY` qua một `LEFT JOIN`; nếu không, mỗi CTE gộp cả bảng.

**Phát hiện.** `count(*)` trước và sau khi thêm join; test với dữ liệu có hơn một dòng con ở cả hai phía.

> [!question]- Hiểu lầm: "Join đúng khoá ngoại thì không thể nhân hàng"
> Đúng khoá, nhưng một-nhiều vẫn là nhiều.

### 5.4 Top-N mỗi nhóm

"3 đơn mới nhất của 100 khách đầu."

```sql
-- A: window
SELECT * FROM (SELECT o.*, row_number() OVER (PARTITION BY customer_id ORDER BY created_at DESC) rn
               FROM orders o WHERE customer_id <= 100) x WHERE rn <= 3;
-- B: LATERAL
SELECT t.* FROM customers c CROSS JOIN LATERAL (
  SELECT * FROM orders o WHERE o.customer_id = c.id ORDER BY created_at DESC LIMIT 3) t
WHERE c.id <= 100;
```

Với index `(customer_id, created_at DESC)`:

| | A | B |
|---|---|---|
| PostgreSQL | 3,9 ms, 2 004 buffer (bitmap + sort 2 000 hàng) | **0,63 ms**, 605 buffer |
| MySQL 8.0.46 | 13,9 ms | 7,0 ms |

**Nguyên nhân.** A đọc **mọi** đơn của 100 khách rồi đánh số và bỏ; `Run Condition` của PostgreSQL chỉ dừng việc tính, không ngăn việc đọc ở plan này. B dừng sau 3 hàng mỗi khách.

**Giới hạn.** B là nested loop: số nhóm càng lớn thì càng nhiều lần dò index; lấy top-3 cho **mọi** khách với mỗi khách ít đơn thì A (một lần quét, sort) thường thắng. Trên MySQL lab, B vẫn sort lại 20 hàng mỗi khách vì optimizer chọn index `(customer_id)`, nên chưa được dừng sớm; `LATERAL` cần 8.0.14 trở lên ([release notes](https://dev.mysql.com/doc/relnotes/mysql/8.0/en/news-8-0-14.html)).

> [!question]- Tự kiểm: B trả gì cho khách không có đơn?
> Không có hàng. Muốn giữ khách đó: `LEFT JOIN LATERAL (...) t ON true`.

### 5.5 DISTINCT để dọn hàng trùng do join

**Hiện tượng.** "Khách ở Huế từng đặt hàng" viết bằng `JOIN` + `DISTINCT`.

**Nguyên nhân.** Join sinh 200 000 hàng rồi mới khử còn 10 000. `EXISTS` là semi-join: gặp đơn đầu tiên thì dừng.

| | `DISTINCT` + join | `EXISTS` |
|---|---|---|
| PostgreSQL | 64 ms (200 000 hàng trung gian) | **17 ms** (`Nested Loop Semi Join`) |
| MySQL | 69 ms | 42 ms |

**Giới hạn.** Optimizer không phải lúc nào cũng tự đổi `DISTINCT` thành semi-join. MySQL ở lab đã tự dừng sớm trong plan `DISTINCT` (`Limit: 1 row(s)` phía trong), nên khoảng cách nhỏ hơn.

**Phát hiện.** Nút `HashAggregate`/`Temporary table with deduplication` nhận vào nhiều hơn trả ra hàng chục lần.

> [!question]- Hiểu lầm: "`IN (subquery)` luôn chậm hơn `EXISTS`"
> Cả hai hệ có thể biến `IN` thành semi-join; hãy đọc plan thay vì tin quy tắc. `NOT IN` mới là chỗ khác nghĩa (NULL).

### 5.6 Plan đổi mà code không đổi

**Hiện tượng.** Cùng câu SQL, sáng nhanh chiều chậm.

**Nguyên nhân.** Thống kê được cập nhật, dữ liệu vượt ngưỡng làm chi phí hai plan đổi ngôi, hoặc prepared statement chuyển sang generic plan (QO-01).

**Phát hiện.** `auto_explain.log_min_duration`; `pg_stat_statements` để thấy câu có thời gian trung bình nhảy bậc; MySQL có slow log và optimizer trace.

**Xử lý, theo thứ tự.** Sửa SQL cho rõ ý; sửa thống kê (extended statistics, statistics target); thêm/bỏ index; rồi mới đến tham số cho riêng giao dịch (`SET LOCAL enable_nestloop = off` để **chẩn đoán**) hay hint (MySQL `/*+ ... */`; PostgreSQL cần extension). Đừng tắt một phương thức join cho cả server.

> [!question]- Tự kiểm: tắt `enable_nestloop` thấy nhanh hơn. Đã xong chưa?
> Chưa. Đó chỉ xác nhận giả thuyết "nested loop bị chọn do ước lượng sai"; phần cần sửa là ước lượng.

---

## 6. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, MySQL 8.0.46, ngày 2026-12-24.

```sql
-- PostgreSQL: ca ước lượng thấp
CREATE TABLE dev(id bigint PRIMARY KEY, a int, b int, c int, pad text);
INSERT INTO dev SELECT g, g%100, g%100, g%100, repeat('d',50) FROM generate_series(1,200000) g;
CREATE TABLE ev3(dev_id bigint, x int, y int, z int);
INSERT INTO ev3 SELECT 1+(g*7919)%200000, g%100, g%100, g%100 FROM generate_series(1::bigint,2000000) g;
VACUUM ANALYZE dev; VACUUM ANALYZE ev3;
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM dev d JOIN ev3 e ON e.dev_id = d.id
WHERE d.a=1 AND d.b=1 AND d.c=1 AND e.x=1 AND e.y=1 AND e.z=1;
-- tạo hai extended statistics ở mục 5.1, ANALYZE, EXPLAIN lại

-- items / payments cho ca fan-out và ca doanh thu
CREATE TABLE items AS SELECT g::bigint id, 1+((g-1)/3) order_id, (1+g%5)::int qty,
  (((g*13)%1000)/10.0)::numeric(10,2) price FROM generate_series(1::bigint,3000000) g;
CREATE TABLE payments AS SELECT g::bigint id, 1+((g-1)/2) order_id, 10::numeric(12,2) amount
  FROM generate_series(1::bigint,2000000) g;
```

(Kết quả `count(*)` của câu ước lượng thấp là 0 vì hai tập không giao nhau; điều cần quan sát là plan và buffer.)

---

## 7. Checklist đọc plan

- [ ] Đã dùng `EXPLAIN (ANALYZE, BUFFERS)` với **tham số thật**.
- [ ] Đã tìm nút sâu nhất có ước lượng lệch lớn.
- [ ] Đã nhân `time` và `rows` với `loops`.
- [ ] Đã kiểm index trên cột join phía "nhiều".
- [ ] Sort/hash không tràn đĩa ngoài ý muốn.
- [ ] Không có fan-out trước `SUM`/`COUNT`.
- [ ] Join chỉ để kiểm tồn tại đã viết bằng `EXISTS`.
- [ ] Đã đo lại sau sửa, cả khi cache nguội nếu production như vậy.
- [ ] Không dán plan hay SQL nội bộ lên công cụ công khai.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination]]
- [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Thay đổi `EXPLAIN` ở PostgreSQL 18 | S2 |
| Cách đọc `actual rows`, `loops`, `Buffers`, `Limit`, merge join | S3 |
| Các trường của `EXPLAIN ANALYZE` MySQL | S4 |
| Hash join MySQL, `join_buffer_size` | S5 |
| Index phụ thuộc thuật toán join | S6 |
| Extended statistics | S7 (và lab) |
| Số đo, plan, histogram làm ước lượng về 1 | Lab của bài |

### Danh mục

- **S1** https://www.postgresql.org/support/versioning/ và https://endoflife.date/mysql
- **S2** https://www.postgresql.org/docs/release/18.0/
- **S3** https://www.postgresql.org/docs/current/using-explain.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/explain.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/hash-joins.html
- **S6** https://use-the-index-luke.com/sql/join
- **S7** https://www.postgresql.org/docs/current/planner-stats.html

> Lưu ý trung thực: (1) Chỉ chạy 16.16 và 8.0.46; optimizer của bản mới có thể chọn khác. (2) Index cho khoá ngoại và composite index trên MySQL đã chạy thử khi rà soát; phiên bản `LATERAL` và việc không có merge join đối chiếu từ release notes và source. (3) Câu `WITH` ở 5.3 và các số đo đều một lần chạy trên 2 vCPU, dữ liệu trong RAM. (4) Ca ước lượng thấp chỉ chênh khoảng 2 lần thời gian ở đây; đừng suy ra hệ số chung.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao|REL-PG-32 Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
