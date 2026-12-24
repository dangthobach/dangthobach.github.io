---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, performance, query-optimization, pagination, keyset, offset, postgresql, mysql]
aliases: [pagination, phân trang, keyset pagination, seek method, OFFSET, đếm tổng]
---

# QO-04 — Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng

> **Bài này dành cho ai?** Bạn có API danh sách: trang đầu nhanh, trang 5 000 chậm, thỉnh thoảng người dùng thấy một dòng hai lần, và câu `count` còn đắt hơn câu lấy dữ liệu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm Tối ưu truy vấn. Đọc trước: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `OFFSET 500000` bắt database làm gì?
> 2. Vì sao hai trang liên tiếp có thể trùng dòng dù **không ai ghi** gì?
> 3. Con trỏ keyset gồm những gì?
> 4. Vì sao `(created_at, id) < (?, ?)` nhanh trên PostgreSQL mà chậm trên MySQL?
> 5. `NULL` trong cột sắp xếp phá keyset thế nào?
> 6. Có cách nào trả "tổng số kết quả" mà không đếm hết?

> [!summary] TL;DR (7 dòng)
> 1. `OFFSET n` vẫn **tính** đủ `n` hàng rồi vứt: chi phí tăng tuyến tính theo số trang.
> 2. `ORDER BY` không duy nhất thì thứ tự giữa các hàng bằng nhau **không xác định**; luôn thêm khoá chính làm cột cuối.
> 3. **Keyset** (seek): "cho tôi 20 hàng đứng sau bộ khoá này", chi phí không phụ thuộc độ sâu.
> 4. PostgreSQL dùng được so sánh row value làm biên index; MySQL 8.0 thì không, phải khai triển thành `OR`.
> 5. Dạng `OR` trên PostgreSQL lại cần thêm một điều kiện biên thừa (`created_at <= ?`).
> 6. Keyset không nhảy tới trang bất kỳ và cần cột sắp không `NULL`.
> 7. Đếm chính xác là `O(N)`; đa số giao diện chỉ cần "còn trang sau không" hoặc "hơn 10 000".

---

## 0. Ẩn dụ: đánh dấu trang

`OFFSET` là "lật qua đúng 500 000 dòng rồi đọc tiếp": lần nào cũng đếm lại từ đầu, và nếu ai chèn thêm dòng ở trước thì bạn lệch chỗ. Keyset là **kẹp sách** vào dòng cuối vừa đọc: mở thẳng tới đó, bất kể phía trước thêm bớt bao nhiêu. Đổi lại, kẹp sách không giúp bạn "mở trang 1 234".

## 1. Phiên bản và dữ liệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành 19.0; MySQL được hỗ trợ 8.4 LTS, 9.7 LTS. [S1] **Lab chạy trên PostgreSQL 16.16 và MySQL 8.0.46**, chạy không song song ở PostgreSQL.

Bảng `p`: 1 000 000 hàng, `created_at` cắt tròn về **giờ** nên chỉ có 17 501 giá trị khác nhau (mỗi giờ khoảng 57 hàng), mô phỏng thời điểm trùng.

```sql
CREATE INDEX p_cid ON p (created_at DESC, id DESC);
```

---

## 2. OFFSET: chi phí và cơ chế

`LIMIT 20 OFFSET n` là một node đứng trên nguồn hàng đã sắp: nó kéo `n + 20` hàng và bỏ `n` hàng đầu. Tài liệu PostgreSQL nói thẳng là các hàng bị bỏ vẫn phải được tính trong server. [S2]

| `OFFSET` | PostgreSQL: buffer, ms | MySQL 8.0.46: plan, ms |
|---|---|---|
| 0 | 4 · 0,03 | index scan, 0,09 |
| 10 000 | 224 · 1,2 | **table scan + sort**, 437 |
| 500 000 | 11 010 · 60 | table scan + sort, 534 |

Dòng MySQL ở 10 000 là một bất ngờ: optimizer bỏ index để quét 1 triệu hàng rồi sort. Ép `FORCE INDEX (p_cid)` thì còn **19 ms**; nhưng ở `OFFSET 500000` ép index lại **tệ hơn** (1 269 ms so với 534 ms), vì mỗi entry là một lần tra clustered index (lần chạy lại khi rà soát, trên bảng rút gọn, ra 416 ms ép index so với 465 ms: chiều hơn kém ở độ sâu này phụ thuộc dữ liệu và bộ đệm). Cùng một câu, plan tối ưu đổi theo độ sâu, và optimizer không phải lúc nào cũng đổi đúng chỗ.

### 2.1 Deferred join: bớt đau, không hết bệnh

Lấy khoá trên index hẹp, chỉ tra hàng cho 20 khoá cuối:

```sql
SELECT p.* FROM (SELECT id FROM p ORDER BY created_at DESC, id DESC
                 LIMIT 20 OFFSET 500000) k
JOIN p USING (id)
ORDER BY p.created_at DESC, p.id DESC;    -- sort lại: join không bảo đảm thứ tự
```

| | Trực tiếp | Deferred join |
|---|---|---|
| PostgreSQL | 11 010 buffer, 60 ms | 1 999 buffer (index-only), 51 ms |
| MySQL | 534 ms | 70 ms (covering index scan) |

MySQL hưởng lợi nhiều vì bỏ được 500 000 lần tra clustered index. PostgreSQL ở đây ít lợi về thời gian (dữ liệu nằm sẵn trong RAM, heap lại cùng thứ tự với index) dù buffer giảm 5 lần. Cả hai **vẫn duyệt 500 020 entry**.

---

## 3. Thứ tự phải toàn phần

Khi nhiều hàng bằng nhau theo `ORDER BY`, server được trả chúng theo bất kỳ thứ tự nào, và thứ tự đó có thể đổi theo plan, kể cả chỉ vì có `LIMIT`. [S2][S4]

Đo trên bản sao `t` **không có index**, không ai ghi:

```sql
-- trang 1 và trang 2, ORDER BY created_at DESC
SELECT id FROM t ORDER BY created_at DESC LIMIT 20;
SELECT id FROM t ORDER BY created_at DESC LIMIT 20 OFFSET 20;
```

PostgreSQL 16.16: hai trang **trùng 9 trên 20 id**. 40 hàng hiển thị chỉ có 31 hàng khác nhau, tức 9 hàng khác không bao giờ xuất hiện ở hai trang này. Nguyên nhân: top-N heapsort giữ `OFFSET + LIMIT` phần tử, đổi `N` là đổi cách các phần tử bằng nhau được xếp.

Sửa: thêm cột duy nhất làm **tie-breaker**: `ORDER BY created_at DESC, id DESC`, và đưa nó vào index. [S5]

---

## 4. Keyset (seek method)

Thay vì "bỏ n hàng", hỏi "hàng nào đứng **sau** hàng cuối tôi đã thấy". [S5]

![[Database-Mastery/assets/dbm-qo-04-01-offset-vs-keyset.svg]]

```sql
SELECT * FROM p
WHERE (created_at, id) < ('2025-12-31 14:00:00', 500001)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

Con trỏ là **toàn bộ khoá sắp xếp** của hàng cuối.

![[Database-Mastery/assets/dbm-qo-04-02-con-tro-ghep.svg]]

### 4.1 Ba cách viết, ba số phận

| Điều kiện | PostgreSQL 16.16 | MySQL 8.0.46 |
|---|---|---|
| `(created_at, id) < (?, ?)` | `Index Cond: ROW(...) < ROW(...)`, 4 buffer, **0,04 ms** | quét index từ đầu rồi `Filter`, 500 020 entry, **911 ms** |
| `created_at < ? OR (created_at = ? AND id < ?)` | chỉ `Filter`, bỏ 500 000 hàng, **40 ms** | `Index range scan`, **0,8 ms** |
| `created_at <= ? AND (created_at < ? OR id < ?)` | `Index Cond: created_at <= ?` + Filter, **0,03 ms** | range, **0,56 ms** |

PostgreSQL hỗ trợ row value làm access predicate; MySQL tính đúng nhưng không dùng nó để định vị trong index. [S5] Tài liệu MySQL cũng khuyên khai triển row constructor thành biểu thức thường khi muốn dùng đủ cột index. [S6]

Dạng thứ ba chạy tốt ở **cả hai**: thêm điều kiện thừa `created_at <= ?` cho engine một biên liền mạch, phần `OR` chỉ lọc vài hàng trùng giờ (57 hàng trong lab). Giới hạn: nếu một giá trị cột đầu trùng ở hàng triệu hàng thì phần lọc đó lại thành quét dài; khi ấy PostgreSQL dùng row value vẫn định vị chính xác.

### 4.2 Trang trước và chiều trộn

Trang trước: đảo dấu so sánh **và** đảo `ORDER BY`, lấy 20 hàng, rồi lật lại ở ứng dụng.

```sql
SELECT * FROM (
  SELECT * FROM p WHERE (created_at, id) > (?, ?)
  ORDER BY created_at ASC, id ASC LIMIT 20
) x ORDER BY created_at DESC, id DESC;
```

Sắp trộn chiều (`price ASC, id DESC`) thì một phép so row value không diễn đạt được; phải viết dạng `OR` (`price > ? OR (price = ? AND id < ?)`, kèm biên `price >= ?`) và có index khai đúng chiều (QO-02).

---

### 4.3 Phân trang trên join và trên UNION

**Join một-nhiều.** `LIMIT` đếm **hàng sau join**, không đếm đơn hàng: 20 hàng của `orders JOIN order_items` có thể chỉ là 3 đơn, và đơn cuối bị cắt dở. Phân trang bảng cha trước, rồi mới lấy con:

```sql
WITH page AS (
  SELECT id, created_at FROM orders
  WHERE (created_at, id) < (?, ?)
  ORDER BY created_at DESC, id DESC LIMIT 20
)
SELECT page.id, page.created_at, i.*
FROM page JOIN order_items i ON i.order_id = page.id
ORDER BY page.created_at DESC, page.id DESC, i.id;
```

Với ORM, kết hợp fetch join một collection và phân trang khiến Hibernate 6.6 cảnh báo HHH90003004 và phân trang trong bộ nhớ ([QueryLogging](https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/hibernate-core/src/main/java/org/hibernate/query/QueryLogging.java)); kiểm SQL sinh ra ([[Database-Patterns/Hibernate-Performance-Deep-Dive]]).

**UNION** (cách viết lại `OR` ở QO-01). Đẩy điều kiện con trỏ, `ORDER BY` và `LIMIT` xuống **từng nhánh**, rồi sắp và `LIMIT` lần nữa ở ngoài:

```sql
(SELECT id, created_at FROM orders WHERE <nhánh A> AND (created_at, id) < (?, ?)
 ORDER BY created_at DESC, id DESC LIMIT 20)
UNION
(SELECT id, created_at FROM orders WHERE <nhánh B> AND (created_at, id) < (?, ?)
 ORDER BY created_at DESC, id DESC LIMIT 20)
ORDER BY created_at DESC, id DESC LIMIT 20;
```

Mỗi nhánh góp tối đa 20 hàng nên kết quả đúng: hàng thuộc top 20 chung chắc chắn nằm trong top 20 của ít nhất một nhánh. Với `OFFSET n` thì mỗi nhánh phải lấy `n + 20` hàng và **không** được đặt `OFFSET` trong nhánh. (Mẫu `UNION ALL` + `LIMIT` từng nhánh đã đo ở QO-02; dạng `UNION` có con trỏ ở đây chưa đo.)

---

## 5. Đếm tổng

"Trang 1 / 50 000" đòi `count(*)` trên toàn bộ tập lọc.

| Câu | PostgreSQL | MySQL |
|---|---|---|
| `count(*)` cả bảng | 105 ms (index-only trên pkey) | 97 ms |
| `count(*) WHERE status='DONE'` (950 000) | 119 ms (seq scan) | 295 ms |
| đếm có trần: `LIMIT 10001` trong subquery | **2 ms** | **6 ms** |
| `SELECT *, count(*) OVER () ... LIMIT 20` | 267 ms | **4 969 ms** |

Cả hai là MVCC nên không có sẵn "số hàng đúng cho snapshot của bạn" để đọc ra; phải đi qua các hàng ([[Database-Patterns/PostgreSQL/07-Count-Star-vs-Count-Column]]). `count(*) OVER()` nhìn gọn nhưng buộc sinh **mọi** hàng kèm mọi cột trước khi `LIMIT` cắt.

```sql
-- đếm có trần: hiển thị "hơn 10 000" khi kết quả = 10001
SELECT count(*) FROM (SELECT 1 FROM p WHERE status = 'DONE' LIMIT 10001) s;
```

Trần chỉ rẻ khi hàng khớp **dễ gặp**; điều kiện hiếm không có index thì vẫn phải quét cả bảng để biết là không đủ 10 001.

Ước lượng: `pg_class.reltuples` (PostgreSQL) hay `information_schema.tables.table_rows` (MySQL, lab: 991 458 so với 1 000 000) là số **xấp xỉ cho cả bảng**, không dùng cho tập đã lọc.

`SQL_CALC_FOUND_ROWS` / `FOUND_ROWS()` của MySQL đã **deprecated** từ 8.0.17; khuyến nghị thay bằng hai câu truy vấn. [S7][S4]

---

## 6. Tầng ứng dụng

- **Con trỏ mờ**: trả cho client một token (ví dụ base64 của `{created_at, id, hướng, bộ lọc}`), có chữ ký để không bị sửa. Token phải gắn với đúng `ORDER BY` và filter đã tạo ra nó.
- **"Có trang sau không"**: xin `LIMIT 21`, trả 20; hàng thứ 21 chỉ để trả lời câu đó.
- **Spring Data**: `Window` với `ScrollPosition.keyset()` làm keyset sẵn; thuộc tính sắp phải không null, phải nằm trong kết quả, và khoá chính được tự thêm cho duy nhất. [S8]
- Nhưng hãy xem SQL sinh ra: mã nguồn `KeysetScrollDelegate` (nhánh `main`) dựng dạng `OR` của các `AND`, **không** dùng row value [S9]. Theo bảng 4.1, dạng đó không có biên thừa nên trên PostgreSQL có thể thành `Filter`. Tôi đo bằng SQL viết tay tương đương, **chưa** chạy qua Hibernate: hãy `EXPLAIN` câu thật. Nếu dính, viết native query với row value, hoặc thêm điều kiện biên.

---

## 7. Những vấn đề hóc búa

### 7.1 Trang sâu chậm tuyến tính

**Hiện tượng.** P99 của API danh sách do vài client "cào" đến trang hàng nghìn.

**Nguyên nhân.** Mục 2.

**Cách hệ thống xử lý và giới hạn.** PostgreSQL dừng sớm sau `n+20` hàng nếu có index đúng thứ tự; không có thì top-N sort với `N = n+20`. Không engine nào "nhảy" qua `n` entry vì trang trong của B-tree chỉ giữ khoá phân cách và con trỏ trang con, không lưu số entry của mỗi nhánh ([nbtree README](https://raw.githubusercontent.com/postgres/postgres/REL_17_0/src/backend/access/nbtree/README), [InnoDB btr0btr](https://raw.githubusercontent.com/mysql/mysql-server/mysql-8.4.0/storage/innobase/btr/btr0btr.cc)).

**Phát hiện.** Log tham số `page`; `actual rows` của node dưới `Limit` lớn hơn `LIMIT` nhiều.

**Xử lý.** Keyset cho cuộn/đồng bộ/export; giới hạn số trang tối đa cho giao diện đánh số; deferred join nếu buộc phải `OFFSET`.

> [!question]- Hiểu lầm: "Có index đúng thì OFFSET nhanh"
> Nhanh hơn sort, nhưng vẫn đi qua `n` entry: 60 ms so với 0,04 ms trong lab.

### 7.2 Dữ liệu đổi giữa hai trang

**Hiện tượng.** Người dùng thấy lại một dòng ở trang sau, hoặc một dòng biến mất.

**Nguyên nhân.** `OFFSET` đánh số theo vị trí tại **lúc chạy**. Đo: trang 1 là `{1000000, 999999, 999998}`; chèn một hàng mới hơn; trang 2 (`OFFSET 3`) là `{999998, 999997, 999996}`, `999998` lặp lại. Xoá một hàng ở trang đã xem thì ngược lại: một hàng bị nhảy qua.

**Cách xử lý và giới hạn.** Keyset neo vào giá trị nên chèn/xoá phía trước không làm lệch. [S5] Nó **không** cho một ảnh chụp nhất quán: nếu khoá sắp của một hàng bị **sửa** (sắp theo `updated_at`), hàng đó vẫn có thể xuất hiện hai lần hoặc bị sót.

**Trong thực tế.** Export toàn bộ: keyset theo khoá **bất biến** (id), hoặc một transaction `REPEATABLE READ` duy nhất nếu chịu được snapshot dài (xem cái giá ở QO-03).

> [!question]- Tự kiểm: sắp theo `updated_at DESC`, keyset có an toàn không?
> Không hoàn toàn: hàng vừa được sửa nhảy lên đầu, phía đã đi qua, nên client chưa thấy nó sẽ sót cho tới lần tải lại.

### 7.3 Tie-breaker bị quên

**Hiện tượng.** Lỗi "trùng/sót" chỉ xuất hiện ở dữ liệu import theo lô (cùng timestamp).

**Nguyên nhân.** Mục 3; với keyset một cột thì `<` bỏ sót cả nhóm trùng, `<=` lặp lại.

**Phát hiện.** `SELECT created_at, count(*) FROM p GROUP BY 1 HAVING count(*) > 20`; test phân trang toàn tập và so số id duy nhất với `count(*)`.

**Xử lý.** `ORDER BY ..., id` ở mọi danh sách; review cả sort do người dùng chọn.

> [!question]- Hiểu lầm: "Heap/khoá chính tự cho thứ tự ổn định"
> Không có `ORDER BY` đầy đủ thì không có lời hứa nào. [S2]

### 7.4 NULL trong cột sắp xếp

**Hiện tượng.** Đơn "chưa giao" (`shipped IS NULL`) không bao giờ xuất hiện khi cuộn.

**Nguyên nhân.** So sánh với `NULL` cho `unknown`. Đo trên 5 hàng, `ORDER BY shipped DESC, id DESC`:

| | Kết quả |
|---|---|
| MySQL (NULL đứng cuối khi `DESC`) | đầy đủ: 3,5,1,4,2; sau con trỏ `('2026-01-02',5)` chỉ còn **1**, mất 4 và 2 |
| PostgreSQL (NULL đứng **đầu** khi `DESC`) | con trỏ rơi vào hàng NULL `(NULL,4)` trả **0 hàng**, cuộn dừng |

**Xử lý.** Sắp theo cột `NOT NULL`; hoặc cột sinh/biểu thức với giá trị thay thế (`coalesce(shipped, '-infinity')`) kèm index trên đúng biểu thức đó; hoặc tách hai pha: nhóm có giá trị rồi nhóm NULL. Spring Data cũng yêu cầu thuộc tính keyset không null. [S8]

> [!question]- Tự kiểm: vì sao hai hệ hỏng theo hai cách?
> Vị trí mặc định của NULL trong thứ tự sắp khác nhau, nên NULL nằm sau hoặc trước con trỏ.

### 7.5 Optimizer chọn sai plan theo độ sâu

**Hiện tượng.** Một số trang chậm hơn hẳn trang sâu hơn chúng.

**Nguyên nhân.** Ở điểm chuyển giữa "đi index" và "quét + sort", ước lượng chi phí lệch (mục 2: MySQL ở `OFFSET 10000` chọn plan chậm hơn 20 lần).

**Phát hiện.** `EXPLAIN ANALYZE` ở **nhiều** độ sâu, không chỉ trang 1.

**Xử lý.** Keyset loại bỏ biến số độ sâu; nếu giữ `OFFSET`, deferred join cho plan ổn định hơn. `FORCE INDEX` là con dao hai lưỡi như lab cho thấy.

> [!question]- Hiểu lầm: "Thêm hint là xong"
> Hint đúng ở độ sâu này sai ở độ sâu khác.

### 7.6 Count đắt hơn dữ liệu

**Hiện tượng.** Trang lấy 20 dòng mất 1 ms, câu count đi kèm mất vài trăm ms, chạy ở mọi lần chuyển trang.

**Nguyên nhân.** Mục 5.

**Xử lý.** Theo thứ tự ưu tiên: bỏ con số; "còn trang sau" bằng `LIMIT n+1` (Spring `Slice`); đếm có trần; cache theo bộ lọc với TTL; bảng đếm duy trì bằng trigger hay event (trả giá tranh chấp khoá trên hàng đếm, [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat]]).

> [!question]- Tự kiểm: keyset có bỏ được count không?
> Không liên quan: keyset giải bài toán lấy trang; tổng số là câu hỏi riêng.

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, MySQL 8.0.46, ngày 2026-12-24.

```sql
-- PostgreSQL
CREATE TABLE p AS
SELECT g::bigint AS id,
       date_trunc('hour', timestamp '2025-01-01' + g * interval '63 seconds') AS created_at,
       repeat('x',80) AS note
FROM generate_series(1,1000000) g;
ALTER TABLE p ADD PRIMARY KEY (id);
CREATE INDEX p_cid ON p (created_at DESC, id DESC);
VACUUM ANALYZE p;
-- so sánh OFFSET 0 / 10000 / 500000, rồi ba dạng keyset ở mục 4.1
```

Bảng lab gốc có thêm `customer_id`, `status`, `total`, nên số buffer của bạn sẽ nhỏ hơn một chút.

---

## 9. Checklist

- [ ] Mọi `ORDER BY` phân trang kết thúc bằng cột duy nhất.
- [ ] Index khớp đúng thứ tự và chiều của `ORDER BY`, sau các cột lọc bằng.
- [ ] Đường cuộn vô hạn, đồng bộ, export dùng keyset.
- [ ] Đã `EXPLAIN` điều kiện keyset trên đúng engine (row value hay `OR` + biên).
- [ ] Cột sắp không `NULL`.
- [ ] Trang đánh số có giới hạn độ sâu.
- [ ] Không có `count(*)` chính xác trên đường nóng nếu không ai cần.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Hàng bị `OFFSET` vẫn được tính; cần `ORDER BY` duy nhất | S2 |
| MySQL: hàng bằng nhau có thứ tự không xác định; `LIMIT` đổi thứ tự | S4 |
| Seek method, tie-breaker, hỗ trợ row value, hạn chế | S5 |
| Khai triển row constructor | S6 |
| Deprecate `SQL_CALC_FOUND_ROWS` | S7 (và warning 1287 đo trên 8.0.46) |
| Spring Data keyset | S8, S9 |
| Số đo, trùng trang, NULL | Lab của bài |

### Danh mục

- **S1** https://www.postgresql.org/support/versioning/ và https://endoflife.date/mysql
- **S2** https://www.postgresql.org/docs/current/queries-limit.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/limit-optimization.html
- **S5** https://use-the-index-luke.com/sql/partial-results/fetch-next-page
- **S6** https://dev.mysql.com/doc/refman/8.0/en/row-constructor-optimization.html
- **S7** https://dev.mysql.com/worklog/task/?id=12615
- **S8** https://docs.spring.io/spring-data/data-commons/reference/repositories/scrolling.html
- **S9** https://raw.githubusercontent.com/spring-projects/spring-data-jpa/main/spring-data-jpa/src/main/java/org/springframework/data/jpa/repository/query/KeysetScrollDelegate.java

> Lưu ý trung thực: (1) Chỉ chạy 16.16 và 8.0.46; MySQL 8.4/9.x có thể xử lý row value hoặc chọn plan khác. (2) Ý về cấu trúc trang B-tree đối chiếu từ source. (3) Ảnh hưởng tới Spring Data là suy luận từ mã nguồn cộng SQL tương đương, chưa chạy qua Hibernate. (4) Con số 17 501 giá trị và các phép đo gắn với bộ dữ liệu này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan|QO-05 Tối ưu join và đọc execution plan từ đầu đến cuối]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13 Engine thực thi truy vấn]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan|QO-05 Tối ưu join và đọc execution plan từ đầu đến cuối]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
