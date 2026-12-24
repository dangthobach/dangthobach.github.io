---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, mysql, innodb, index, icp, mrr, index-merge, covering-index, invisible-index, performance]
aliases: [MySQL index design, index condition pushdown, multi-range read, index merge, invisible index, functional index]
---

# REL-MY-06 — Thiết kế index: ICP, MRR, covering, index merge, invisible index

> **Bài này dành cho ai?** Bạn đã biết leftmost prefix và covering index, và cần hiểu InnoDB **thực thi** một index scan thế nào, để biết khi nào index "được dùng" mà vẫn đắt.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL. Thứ tự cột và skip scan: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]]. Covering và MVCC: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]]. Bố cục page: [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. ICP chuyển việc gì từ tầng server xuống engine, và đo nó bằng gì?
> 2. MRR đổi I/O ngẫu nhiên thành gì, và vì sao table scan vẫn có thể thắng?
> 3. Index merge intersection khác composite index ở đâu?
> 4. Khoá chính được gắn vào secondary index có dùng được để **tìm** không?
> 5. Invisible index thử được điều gì và không thử được điều gì?
> 6. Vì sao index `((upper(name)))` không giúp `upper(name) LIKE 'A%'`?

> [!summary] TL;DR (7 dòng)
> 1. Đọc qua secondary index = đọc entry + **một lần dò clustered index** cho mỗi hàng. Mọi kỹ thuật dưới đây là để giảm số lần đó hoặc làm chúng rẻ hơn.
> 2. **ICP** lọc trên entry index trước khi đọc hàng.
> 3. **MRR** sắp khoá chính trước khi đọc hàng.
> 4. **Covering** bỏ hẳn lần đọc clustered index.
> 5. **Index merge** là phương án chữa cháy khi không có composite index đúng.
> 6. Mỗi index thêm là thêm redo, page bẩn và dung lượng.
> 7. **Invisible index** cho diễn tập việc xoá index mà vẫn lùi được tức thì.

---

## 0. Ẩn dụ: phiếu tra kho

Secondary index là tập phiếu xếp theo tiêu đề, mỗi phiếu ghi mã hồ sơ (khoá chính). ICP là đọc ghi chú trên phiếu để loại ngay, khỏi vào kho. MRR là gom một xấp phiếu, xếp theo mã kệ rồi mới đi một vòng. Covering là phiếu đã ghi đủ thứ cần hỏi. Index merge là lấy hai xấp phiếu và so trùng.

## 1. Phiên bản và dữ liệu lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu dẫn theo 8.4 LTS; bản đang hỗ trợ còn có 9.7 LTS và 26.10. [S1] Lab chạy trên **MySQL 8.0.46** (đã hết hỗ trợ từ 30/04/2026 [S2]).

Bảng `it` 1 000 000 hàng, khoảng 270 byte mỗi hàng (`Data_length` 269 MB, mọi index phụ 144 MB):

```sql
CREATE TABLE it(id INT PRIMARY KEY, a INT NOT NULL, b INT NOT NULL, c INT NOT NULL,
  name VARCHAR(40) NOT NULL, pad CHAR(200) NOT NULL DEFAULT 'x',
  KEY abc(a,b,c), KEY kb(b), KEY kc(c), KEY kname(name));
INSERT INTO it(id,a,b,c,name)
SELECT n, n%100, (n*7)%1000, (n*13)%500, CONCAT('n',LPAD((n*7919)%1000000,7,'0'),'-',n%10) FROM d;
ANALYZE TABLE it;              -- d(n) là bảng số 1..1 000 000
```

Để thấy chi phí I/O, các phép đo ở mục 3 và 4 chạy với `innodb_buffer_pool_size=64M`, `innodb_flush_method=O_DIRECT`, tắt nạp lại buffer pool, **restart trước mỗi phép đo**, và đếm `Innodb_pages_read`.

---

## 2. Đường đi của một secondary index scan

1. Dò B-tree phụ tới đầu dải.
2. Đọc entry: (cột index, khoá chính).
3. Dò clustered index theo khoá chính, đọc hàng.
4. Trả hàng lên server; server kiểm các điều kiện còn lại.
5. Lặp tới hết dải.

Bước 2 rẻ: entry nhỏ, nằm liền nhau. Bước 3 đắt: mỗi hàng là một vị trí bất kỳ trong cây clustered. Khi số hàng lớn so với số page, scan phụ đọc nhiều lần cùng các page hoặc đọc gần hết bảng theo kiểu ngẫu nhiên.

So với PostgreSQL: ở đó index trỏ TID tới heap và `Bitmap Heap Scan` đóng vai trò gần giống MRR (sắp theo block trước khi đọc). InnoDB phải dò thêm một B-tree thay vì nhảy thẳng tới block.

---

## 3. Index condition pushdown

Index `(a,b,c)`, điều kiện `a = 5 AND c = 65`. Chỉ `a` thu hẹp được dải vì `b` bỏ trống. Nhưng `c` **nằm sẵn trong entry**.

![[Database-Mastery/assets/dbm-rel-my-06-icp.svg]]

Không có ICP, engine đọc entry, dò clustered index, trả hàng cho server rồi server mới loại. Có ICP, server đẩy phần điều kiện chỉ dùng cột index xuống engine; engine kiểm trên entry và chỉ đọc hàng khi đạt. [S3]

Giới hạn theo tài liệu [S3]: chỉ cho `range`, `ref`, `eq_ref`, `ref_or_null` khi phải đọc cả hàng; chỉ cho **secondary** index của InnoDB; không cho index trên virtual generated column; không đẩy được điều kiện có subquery hay stored function.

**Đo** (đã chạy, `FORCE INDEX (abc)`):

| | ICP | `/*+ NO_ICP(it) */` |
|---|---|---|
| `Extra` | `Using index condition` | `Using where` |
| `Handler_read_next` | 2 000 | 10 000 |
| `Innodb_pages_read` (cache lạnh) | 2 051 | 10 086 |
| Thời gian (3 lần) | 122–128 ms | 582–599 ms |

Ba cách thấy ICP đang làm việc: `Extra`, counter `Handler_read_next`, và số page đọc. `rows` trong `EXPLAIN` **không** giảm (cả hai đều 18 576): nó là số entry dự tính trong dải.

ICP không làm dải ngắn lại. Index `(a,c)` chỉ phải đọc 2 000 entry ngay từ đầu; ICP còn đọc 10 000.

---

## 4. Multi-Range Read

Scan `b BETWEEN 10 AND 30` trả 21 000 hàng. Trong `kb`, entry xếp theo `(b, id)`: hết `b=10` (id tăng dần trải khắp bảng) lại tới `b=11` từ đầu. Tức khoảng 21 lượt đi qua cả bảng.

![[Database-Mastery/assets/dbm-rel-my-06-mrr.svg]]

MRR đọc entry vào buffer, **sắp theo khoá chính**, rồi mới đọc hàng; làm theo từng đợt, lượng bộ nhớ mỗi đợt theo `read_rnd_buffer_size` (lab: 256 KB). [S4] Cờ `mrr` và `mrr_cost_based` mặc định bật; `mrr_cost_based=off` thì dùng MRR bất cứ khi nào được. MRR không dùng cho truy vấn covering, không dùng cho index trên virtual generated column; `EXPLAIN` hiện `Using MRR`. [S4]

**Đo** (đã chạy, mỗi dòng 3 lần, restart giữa các lần):

| Plan | `Innodb_pages_read` | Thời gian |
|---|---|---|
| `kb`, `NO_MRR` | 17 323–17 354 | 941–1 007 ms |
| `kb`, mặc định (optimizer tự chọn MRR) | 7 504–7 522 | 417–454 ms |
| Table scan (`IGNORE INDEX`) | khoảng 16 400 | 312–325 ms |

Hai điều đáng chú ý. MRR giảm page đọc hơn một nửa. Và table scan **vẫn nhanh hơn** dù đọc nhiều page hơn gấp đôi, chỉ để lấy 2% số hàng: đọc tuần tự được hưởng read-ahead, đọc rải rác thì không. Tỷ lệ này phụ thuộc thiết bị lưu trữ; đừng đem con số 2% đi áp nơi khác.

Đếm bằng `Innodb_pages_read`, đừng chỉ `Innodb_buffer_pool_reads`: trong lab counter sau chỉ ghi khoảng 100 cho table scan vì phần lớn page do read-ahead kéo lên.

---

## 5. Covering index và khoá chính gắn kèm

`Using index` nghĩa là không phải đọc clustered index (trừ trường hợp MVCC, xem QO-03). Đã chạy: `SELECT count(*), sum(c) FROM it WHERE a=5` qua `abc` mất 1,6 ms; cùng câu bằng table scan mất 155 ms (buffer pool 1 GB, cache nóng).

InnoDB gắn các cột khoá chính vào cuối mọi secondary index, và optimizer **dùng được** phần đuôi đó cho `ref`, `range`, sort, `MIN()`/`MAX()` (cờ `use_index_extensions`, mặc định bật). [S5]

```sql
EXPLAIN SELECT id FROM it WHERE b = 7 AND id > 500000;
```

| | `key_len` | `type` | `rows` |
|---|---|---|---|
| Mặc định | 8 (cả `b` và `id`) | `range` | 500 |
| `use_index_extensions=off` | 4 (chỉ `b`) | `ref` | 1 000 |

Hệ quả thiết kế: `KEY(b)` thực chất là `(b, id)`; khai thêm `KEY(b, id)` thường thừa. Ngược lại, khoá chính dài làm **mọi** index phụ to theo.

---

## 6. Index merge

Khi điều kiện rơi vào hai index khác nhau, MySQL có thể quét cả hai rồi gộp theo row ID. Ba biến thể [S6]:

| Biến thể | Dạng | Điều kiện áp dụng |
|---|---|---|
| Intersection | `AND` | mỗi vế là so bằng **đủ mọi cột** của index, hoặc dải trên khoá chính InnoDB |
| Union | `OR` | mỗi vế so bằng đủ cột, dải khoá chính, hoặc một intersection |
| Sort-union | `OR` với vế là dải | phải gom và sắp row ID trước khi trả hàng đầu |

**Đo** (đã chạy): `b = 7 OR c = 91` cho `Using union(kb,kc)`: 6,4 ms, đọc 3 000 hàng. Ép `NO_INDEX_MERGE` thì quét cả bảng: 201 ms. Với `OR` trên hai cột khác nhau, union là công cụ đúng: không composite index nào phục vụ được hai vế.

Với `AND` thì khác, xem 8.1.

---

## 7. Invisible, descending, functional, multi-valued

### 7.1 Invisible index

```sql
ALTER TABLE it ALTER INDEX kname INVISIBLE;   -- chỉ đổi metadata
```

Optimizer bỏ qua index, nhưng index **vẫn được duy trì** khi ghi, `UNIQUE` vẫn chặn trùng; khoá chính (kể cả khoá ngầm) không ẩn được. Bật lại cho một câu bằng `SET_VAR(optimizer_switch='use_invisible_indexes=on')`. [S7]

**Đo** (đã chạy): sau khi ẩn, `WHERE name = ...` quay về `type=ALL`; `FORCE INDEX(kname)` báo **lỗi** `1176 Key 'kname' doesn't exist`, không phải bỏ qua; hint `SET_VAR` ở trên làm plan dùng lại `kname`.

Dùng để: trước khi `DROP`, ẩn vài ngày; có vấn đề thì `VISIBLE` lại ngay thay vì dựng lại index. Chiều ngược lại: tạo index mới ở trạng thái invisible rồi thử bằng `SET_VAR` trên đúng câu cần thử.

Không thử được: **lợi ích ghi** của việc xoá, vì chi phí duy trì vẫn còn nguyên.

### 7.2 Descending

`KEY(a, created_at DESC)` phục vụ `ORDER BY a ASC, created_at DESC` mà không sort; index ascending chỉ đi xuôi hoặc ngược toàn bộ. Không hỗ trợ `DESC` cho multi-valued, spatial, hash. [S8]

### 7.3 Functional index

```sql
ALTER TABLE it ADD INDEX fx ((upper(name)));
```

Bên trong là một virtual generated column ẩn; biểu thức không được tham chiếu tiền tố cột, không dùng stored function hay subquery, không làm khoá chính. [S8] Optimizer chỉ thay thế biểu thức cho `=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN()`, biểu thức phải **giống hệt** và cùng kiểu kết quả. [S9]

**Đo** (đã chạy): `upper(name)='N0007919-1'` dùng `fx` (`type=ref`). `upper(name) LIKE 'N00079%'` cho `type=ALL` kể cả khi `FORCE INDEX(fx)`: `LIKE` không có trong danh sách trên. Muốn tiền tố không phân biệt hoa thường, hãy dùng collation `_ci` trên cột gốc, hoặc viết thành khoảng `>=` và `<`. ◇

### 7.4 Multi-valued

`CAST(data->'$.tags' AS CHAR(32) ARRAY)` cho mỗi phần tử một entry. Không covering, không range scan, chỉ một phần multi-valued mỗi index, tạo bằng `ALGORITHM=COPY`. [S8]

---

## 8. Những vấn đề hóc búa

### 8.1 Intersection thay cho composite index

**Hiện tượng.** `EXPLAIN` hiện `Using intersect(kb,kc)`, `rows=2`, nhìn rất đẹp.

![[Database-Mastery/assets/dbm-rel-my-06-merge.svg]]

**Nguyên nhân.** Hai index đơn được quét **hết dải của từng cái** rồi giao. Ước lượng giao nhân hai tỷ lệ như thể độc lập ◇. Dữ liệu lab cố ý tương quan hoàn toàn (mọi hàng `b=7` đều có `c=13`): ước lượng 2,03, thật 1 000, lệch 500 lần. Percona từng ghi nhận trường hợp intersection chậm hơn nhiều so với dùng một index (bài 2012). [S10]

**Cách hệ thống xử lý và giới hạn.** Composite `(b,c)` cho một dải liền và dive đếm được tổ hợp. Nhưng thử trong lab có một bất ngờ: khi đã có cả `kb`, `kc`, `bc`, optimizer chọn `ref` trên **`kb`**, không phải `bc`. Trace cho thấy chi phí hai phương án bằng nhau (944,776): vì tương quan hoàn toàn nên `bc` cũng phải đọc 1 000 hàng như `kb`, và index xét trước thắng. Kết quả đọc không khác; bài học là **index mới không tự động được dùng**, phải kiểm bằng `EXPLAIN`.

**Phát hiện.** `Using intersect` trong slow query; so `rows` với actual trong `EXPLAIN ANALYZE`.

**Xử lý.** Composite index theo truy vấn thật, bỏ index đơn thừa; chữa tạm bằng `NO_INDEX_MERGE` cho riêng câu đó.

> [!question]- Hiểu lầm: "Hai index đơn = một index ghép"
> Index ghép đi thẳng tới dải chung. Giao hai index phải đọc cả hai dải.

> [!question]- Tự kiểm: `b = 7 AND c > 13` có intersection được không?
> Không theo quy tắc ở mục 6: vế dải trên secondary index không đủ điều kiện; chỉ dải trên khoá chính mới được.

### 8.2 Index "đúng" nhưng optimizer chọn table scan

**Hiện tượng.** Có index trên cột lọc mà `type=ALL`.

**Nguyên nhân.** Chi phí dò clustered cho từng hàng. Lab mục 4 cho thấy optimizer không vô lý: ở 2% số hàng, table scan thật sự nhanh hơn.

**Giới hạn.** Ngưỡng phụ thuộc độ rộng hàng, độ nóng cache, thiết bị; cost model chỉ xấp xỉ.

**Phát hiện.** `EXPLAIN ANALYZE` cả hai plan bằng `FORCE INDEX`/`IGNORE INDEX`, ở cả cache nguội và nóng.

**Xử lý.** Làm index covering; đừng `FORCE INDEX` theo phản xạ: nó đóng băng quyết định khi dữ liệu đổi.

> [!question]- Tự kiểm: vì sao covering index đổi hẳn cán cân?
> Bỏ toàn bộ bước 3 ở mục 2, chỉ còn đọc tuần tự các lá nhỏ.

### 8.3 Mỗi index là một khoản thuế ghi

**Hiện tượng.** Nạp dữ liệu chậm dần sau vài đợt "thêm index cho nhanh".

**Nguyên nhân.** Một hàng mới là một lần chèn vào mỗi B-tree. Giá trị ngẫu nhiên rơi vào lá bất kỳ, nhiều page bẩn, page split. Change buffer từng giảm việc này nhưng 8.4 tắt mặc định (REL-MY-01).

**Đo** (đã chạy, chèn 500 000 hàng theo khoá chính tăng dần, buffer pool 128 MB):

| | Chỉ khoá chính | Thêm 4 index đơn + 1 index 4 cột |
|---|---|---|
| Thời gian `INSERT ... SELECT` | 1,75 s | 6,39 s |
| Page ghi ra (chờ 30 s) | 5 131 | 12 454 |
| Redo | 89 MB | 170 MB |
| Dung lượng index phụ | 0 | 59 MB (dữ liệu 76 MB) |

Đây là chạy với binlog bật mặc định của 8.0, một lần mỗi cấu hình.

**Giới hạn.** `UPDATE` cột nằm trong index là xoá entry cũ và chèn entry mới; cột không index thì không đụng index phụ.

**Phát hiện.** `sys.schema_redundant_indexes`, `sys.schema_unused_indexes`.

**Xử lý.** Gộp index trùng tiền tố; ẩn rồi mới xoá.

> [!question]- Tự kiểm: `abc(a,b,c)` và `ab(a,b)`, cái nào thừa?
> `ab`. Đã chạy: `schema_redundant_indexes` báo đúng `ab` bị `abc` bao. Ngoại lệ: nếu `ab` là `UNIQUE` thì nó mang ràng buộc, không thừa.

### 8.4 "Unused" không có nghĩa là xoá được

**Hiện tượng.** `sys.schema_unused_indexes` liệt kê `kb`, `kc`, `abc`.

**Nguyên nhân.** View dựa trên counter của `performance_schema` **tính từ lúc server khởi động** ◇. Trong lab, ngay sau khi restart, nó liệt kê cả những index vừa dùng ở các mục trên.

**Giới hạn.** Counter của source không phản ánh truy vấn chạy trên replica; job cuối quý không xuất hiện trong cửa sổ một tuần.

**Phát hiện/xử lý.** Đối chiếu `uptime` đủ dài và mọi node; kiểm foreign key và ràng buộc unique; ẩn index, chờ đủ một chu kỳ nghiệp vụ, rồi mới xoá.

> [!question]- Tự kiểm: ẩn index rồi thấy không ai kêu, đã đủ chưa?
> Chỉ đủ cho những truy vấn đã chạy trong thời gian ẩn.

### 8.5 ICP che giấu index sai thứ tự

**Hiện tượng.** `Using index condition` nên tưởng index tốt, nhưng thời gian tỷ lệ với tổng số hàng của một `a`.

**Nguyên nhân.** ICP lọc hàng nhưng vẫn quét mọi entry của `a`.

**Phát hiện.** `key_len` chỉ phủ một phần index trong khi `WHERE` dùng cột phía sau; `rows` lớn hơn nhiều so với kết quả.

**Xử lý.** Đổi thứ tự cột hoặc thêm `(a,c)`.

> [!question]- Hiểu lầm: "`Using index condition` cũng là `Using index`"
> `Using index` là covering. `Using index condition` vẫn đọc clustered index cho hàng đạt điều kiện.

---

## 9. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24, instance riêng.

Tạo `d` và `it` như mục 1, rồi:

```sql
FLUSH STATUS;
SELECT COUNT(pad) FROM it FORCE INDEX(abc) WHERE a=5 AND c=65;
SHOW SESSION STATUS LIKE 'Handler_read_next';
FLUSH STATUS;
SELECT /*+ NO_ICP(it) */ COUNT(pad) FROM it FORCE INDEX(abc) WHERE a=5 AND c=65;
SHOW SESSION STATUS LIKE 'Handler_read_next';

SHOW GLOBAL STATUS LIKE 'Innodb_pages_read';   -- trước và sau mỗi câu, sau khi restart
EXPLAIN ANALYZE SELECT /*+ NO_MRR(it) */ COUNT(pad) FROM it FORCE INDEX(kb) WHERE b BETWEEN 10 AND 30;
EXPLAIN ANALYZE SELECT COUNT(pad) FROM it FORCE INDEX(kb) WHERE b BETWEEN 10 AND 30;

EXPLAIN ANALYZE SELECT COUNT(pad) FROM it WHERE b=7 AND c=13;   -- intersect
ALTER TABLE it ADD INDEX bc(b,c);
EXPLAIN SELECT COUNT(pad) FROM it WHERE b=7 AND c=13;           -- xem optimizer chọn gì
```

---

## 10. Checklist

- [ ] Mỗi truy vấn nóng: biết `key_len` phủ tới cột nào.
- [ ] Không coi `Using index condition` là đã tối ưu.
- [ ] Dải lớn trên index phụ đã được so với table scan và covering.
- [ ] `Using intersect` đã được xem xét thay bằng composite.
- [ ] Không có index trùng tiền tố; không lặp lại khoá chính ở đuôi.
- [ ] Trước khi xoá index: invisible đủ một chu kỳ nghiệp vụ.
- [ ] Biểu thức trong query khớp từng chữ với functional index và dùng toán tử được hỗ trợ.
- [ ] Sau khi thêm index, `EXPLAIN` xác nhận nó được chọn.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE]]
- [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản hiện hành, hạn 8.0 | S1, S2 |
| ICP: cơ chế và giới hạn | S3 |
| MRR | S4 |
| Index extensions | S5 |
| Ba thuật toán index merge | S6 |
| Invisible index | S7 |
| Functional, multi-valued, descending | S8 |
| Toán tử thay thế biểu thức | S9 |
| Intersection có thể phản tác dụng | S10 |
| Mọi số đo, plan, trace | Lab của bài |

### Danh mục

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://endoflife.date/mysql
- **S3** https://dev.mysql.com/doc/refman/8.4/en/index-condition-pushdown-optimization.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/mrr-optimization.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/index-extensions.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/index-merge-optimization.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/invisible-indexes.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/create-index.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/generated-column-index-optimizations.html
- **S10** https://www.percona.com/blog/the-optimization-that-often-isnt-index-merge-intersection/

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46, máy ảo 2 vCPU; thời gian I/O phụ thuộc đĩa. (2) ◇ chưa kiểm chứng: giả định độc lập trong ước lượng intersection; counter của `schema_unused_indexes` tính từ lúc khởi động; cách viết thay `LIKE` bằng khoảng cho functional index. (3) Giải thích "index xét trước thắng khi chi phí bằng nhau" là suy từ trace một lần chạy, không phải từ tài liệu. (4) Mô tả `Bitmap Heap Scan` của PostgreSQL là so sánh khái niệm. (5) Ví dụ descending và multi-valued chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
