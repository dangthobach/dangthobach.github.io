---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, performance, query-optimization, composite-index, order-by, skip-scan, postgresql, mysql]
aliases: [composite index, index nhiều cột, thứ tự cột index, skip scan, indexed order by, multicolumn index]
---

# QO-02 — Composite index: thứ tự cột, bằng và khoảng, sort, skip scan

> **Bài này dành cho ai?** Bạn biết quy tắc "leftmost prefix", nhưng muốn trả lời được: với đúng bộ truy vấn này thì cần **index nào**, thứ tự ra sao, và vì sao optimizer đôi khi chọn index tệ dù index tốt đang nằm đó.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm Tối ưu truy vấn. Đọc trước: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `(status, created_at)` và `(created_at, status)` khác nhau bao nhiêu lần công việc, khi cả hai đều "dùng được"?
> 2. "Cột chọn lọc nhất đứng đầu" đúng hay sai?
> 3. Vì sao `IN (...)` cộng `ORDER BY ... LIMIT` lại phải sort, và né thế nào?
> 4. Khi nào cần index có cột `DESC`?
> 5. Thiếu điều kiện trên cột đầu thì index còn dùng được không?
> 6. Vì sao thêm đúng index rồi mà PostgreSQL vẫn không dùng?

> [!summary] TL;DR (7 dòng)
> 1. Index nhiều cột là danh sách sắp theo **bộ** `(c1, c2, c3)`: `c2` chỉ có thứ tự **bên trong** một giá trị của `c1`.
> 2. Thiết kế: cột điều kiện **bằng** trước, rồi **một** cột khoảng hoặc cột `ORDER BY`.
> 3. Với các phép bằng thuần tuý, đổi thứ tự cột không đổi số entry phải quét; "chọn lọc nhất đứng đầu" không phải quy tắc.
> 4. `IN` trên cột đầu phá thứ tự toàn cục của cột sau.
> 5. Đảo chiều **cả** danh sách `ORDER BY` thì quét ngược được; **trộn** chiều cần index khai báo `DESC`.
> 6. Skip scan: MySQL có từ 8.0.13 (chỉ khi covering), PostgreSQL có từ 18; chỉ đáng khi cột bị bỏ qua có ít giá trị.
> 7. `ORDER BY ... LIMIT` làm optimizer cược rằng hàng khớp rải đều theo thứ tự sort; cược sai thì quét cả index.

---

## 0. Ẩn dụ: sổ điểm danh xếp theo lớp rồi theo tên

Sổ xếp theo (lớp, tên). "Lớp 10A, tên từ H đến K" là một đoạn liền. "Mọi lớp, tên bắt đầu bằng H" là nhiều đoạn nhỏ, mỗi lớp một đoạn: muốn lấy nhanh phải nhảy từ lớp này sang lớp kia (skip scan). "10A và 10B, xếp chung theo tên" thì phải trộn hai đoạn. Mọi điều trong bài là ba câu này.

## 1. Phiên bản và dữ liệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành là 19.0, MySQL được hỗ trợ là 8.4 LTS và 9.7 LTS. **Lab chạy trên PostgreSQL 16.16 và MySQL 8.0.46** (bản đã hết hỗ trợ). Điểm đổi quan trọng nhất cho bài này là skip scan của PostgreSQL 18, chỉ nêu theo tài liệu. [S1][S2][S3]

Bảng `q2`: 1 000 000 hàng, giống hệt ở hai hệ.

| Cột | Phân bố |
|---|---|
| `id` | khoá chính |
| `customer_id` | 50 000 giá trị, mỗi khách 20 hàng |
| `status` | `DONE` 96%, `PAID` 3%, `NEW` 1%, `CANCELLED` 1% (làm tròn) |
| `created_at` | tăng đều theo `id`, từ 01/2025 đến 12/2026 |

PostgreSQL chạy không song song; thời gian là một lần đo trên 2 vCPU.

---

## 2. Cơ chế: thứ tự từ điển

Entry trong B+tree được so theo `c1`, bằng nhau mới tới `c2`, rồi `c3`, cuối cùng là con trỏ hàng (ctid ở PostgreSQL, khoá chính ở InnoDB). Từ đó suy ra gần như mọi thứ:

| Điều kiện trên `(a, b, c)` | Biên quét do | Chỉ lọc |
|---|---|---|
| `a=1 AND b=2 AND c=3` | a, b, c | |
| `a=1 AND b>2 AND c=3` | a, b | c |
| `a>1 AND b=2` | a | b |
| `a=1 ORDER BY b` | a, kết quả đã sắp theo b | |
| `b=2` | không có (trừ skip scan) | b |

Tài liệu PostgreSQL phát biểu đúng như vậy: các phép bằng trên những cột dẫn đầu, cộng bất đẳng thức trên cột đầu tiên không có phép bằng, **luôn** giới hạn phần index phải quét; điều kiện trên cột bên phải vẫn được kiểm trong index (đỡ phải đọc bảng) nhưng không nhất thiết thu hẹp phần quét. [S3] MySQL mô tả cùng ý dưới tên leftmost prefix. [S4]

### 2.1 Bằng trước, khoảng sau

![[Database-Mastery/assets/dbm-qo-02-01-thu-tu-cot.svg]]

```sql
SELECT count(*) FROM q2
WHERE status = 'NEW' AND created_at >= '2025-03-01' AND created_at < '2025-09-01';
```

| Index | PostgreSQL | MySQL |
|---|---|---|
| `(status, created_at)` | 13 buffer, 0,41 ms | range 2 523 entry, 0,85 ms |
| `(created_at, status)` | 973 buffer, 10,7 ms | range **252 343** entry, lọc còn 2 523, 51,7 ms |

Hai index **cùng kích thước** (30 MB ở PostgreSQL). Chênh nhau khoảng 75 lần về buffer chỉ do thứ tự. Khoảng thời gian càng rộng, khoảng cách càng lớn, đúng như ví dụ của Use The Index, Luke. [S5]

Điểm cần cảnh giác: **plan text không tự tố cáo**. PostgreSQL in cả hai điều kiện trong `Index Cond` ở cả hai index. MySQL `EXPLAIN` in cùng `key_len = 55` và `Using where; Using index` ở cả hai; dấu vết chỉ nằm ở `rows` (2 523 so với 495 729) và `filtered` (100 so với 33,33; lần chạy lại khi rà soát ra 10, ước lượng này đổi theo thống kê). Muốn biết chắc, nhìn số entry **thật** đọc ra.

### 2.2 "Chọn lọc nhất đứng đầu" là quy tắc sai

`status='DONE'` khớp 96%, `customer_id=42` khớp 0,002%:

| Index | PostgreSQL | MySQL |
|---|---|---|
| `(status, customer_id)` | 20 hàng, 23 buffer | lookup, 20 hàng |
| `(customer_id, status)` | 20 hàng, 23 buffer | lookup, 20 hàng |

Cả hai cột đều là phép bằng thì biên quét là đoạn `(v1, v2)`, có đúng bằng số hàng thoả **cả hai**, bất kể thứ tự. (PostgreSQL đo với `enable_bitmapscan = off` để ép index scan.) Tiêu chí đúng để chọn cột đầu là: **truy vấn nào khác cũng cần dùng lại index này**. `(customer_id, status)` phục vụ được "mọi đơn của khách"; `(status, customer_id)` thì không.

---

## 3. ORDER BY và LIMIT

Index trả hàng theo thứ tự khoá, nên có thể **bỏ bước sort** và dừng sớm khi đủ `LIMIT`. Điều kiện: phần index được quét phải đã đúng thứ tự mà `ORDER BY` đòi. [S6][S7]

```sql
SELECT * FROM q2 WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 5;
-- (customer_id, created_at): PostgreSQL "Index Scan Backward", 0,05 ms
--                            MySQL "Index lookup ... (reverse)", 0,06 ms
```

Không có node `Sort`, chỉ đọc 5 hàng. Cột `customer_id` cố định bằng một giá trị nên "biến mất" khỏi bài toán sắp.

### 3.1 IN phá thứ tự

```sql
SELECT * FROM q2 WHERE status IN ('NEW','PAID') ORDER BY created_at DESC LIMIT 20;
```

![[Database-Mastery/assets/dbm-qo-02-02-in-order-by.svg]]

Trên `(status, created_at)`: PostgreSQL 16.16 gom 40 000 hàng rồi top-N sort (58,9 ms, 11 069 buffer); MySQL cũng đọc 40 000 rồi `Sort` (138 ms). Viết lại:

```sql
(SELECT * FROM q2 WHERE status='NEW'  ORDER BY created_at DESC LIMIT 20)
UNION ALL
(SELECT * FROM q2 WHERE status='PAID' ORDER BY created_at DESC LIMIT 20)
ORDER BY created_at DESC LIMIT 20;
```

PostgreSQL dùng `Merge Append` (0,06 ms, 17 buffer). MySQL vật chất hoá 40 hàng rồi sort 40 hàng (3,2 ms). Đúng vì top-20 toàn cục chắc chắn nằm trong hợp các top-20 từng nhóm; `UNION ALL` an toàn vì các nhánh rời nhau. Chi phí tăng tuyến tính theo số giá trị trong `IN`: 3 giá trị thì tốt, 500 giá trị thì không.

### 3.2 Chiều sắp: ASC, DESC

B+tree liên kết lá hai chiều nên `ORDER BY a DESC, b DESC` chỉ là quét ngược. Trộn chiều thì không:

```sql
SELECT * FROM q2 ORDER BY customer_id ASC, created_at DESC LIMIT 10;
```

| Index | PostgreSQL 16.16 | MySQL 8.0.46 |
|---|---|---|
| `(customer_id, created_at)` | `Incremental Sort`, presorted `customer_id` | **table scan + Sort** |
| `(customer_id, created_at DESC)` | Index Scan, không sort | index scan, không sort |
| (câu `DESC, DESC` trên index thường) | Index Scan Backward | index scan (reverse) |

PostgreSQL có lối giữa: `Incremental Sort` chỉ sắp trong từng nhóm `customer_id` đã tới theo thứ tự. MySQL trong lab rơi thẳng về sort toàn bảng. InnoDB hỗ trợ index giảm dần thật, với vài giới hạn: secondary index có cột `DESC` không dùng change buffer. [S8] PostgreSQL còn phải khớp cả vị trí `NULLS FIRST/LAST`: index mặc định là `ASC NULLS LAST`, nên `ORDER BY x DESC NULLS LAST` không khớp chiều ngược của nó ([indices.sgml](https://raw.githubusercontent.com/postgres/postgres/REL_18_1/doc/src/sgml/indices.sgml); trên 16.16 câu đó thành `Seq Scan` + `Sort`).

### 3.3 Sort theo cột khác sau một khoảng

`WHERE created_at > X ORDER BY total`: không index một mình nào vừa thu hẹp theo `created_at` vừa sắp theo `total`, vì sau một điều kiện khoảng, thứ tự cột tiếp theo chỉ đúng cục bộ. Chọn một trong hai: index theo lọc rồi sort (tốt khi khoảng hẹp), hoặc index theo sort rồi lọc (tốt khi khoảng rộng và có `LIMIT`). Mục 6.4 cho thấy lựa chọn thứ hai nguy hiểm thế nào.

---

## 4. Thiếu cột đầu: skip scan

Index `(status, created_at)`, truy vấn chỉ lọc `created_at` một ngày (1 372 hàng). Skip scan làm như sau: với **mỗi giá trị khác nhau** của `status`, tìm thẳng đoạn `(status, ngày đó)`. Chi phí cỡ `D × log N + k`, với `D` là số giá trị khác nhau của cột bị bỏ qua.

**MySQL 8.0.46** tự làm, không cần sửa gì: `Covering index skip scan on q2 using q2_sc`, 0,59 ms. Ép tắt bằng `/*+ NO_SKIP_SCAN(q2) */` thì quét 1e+6 entry, 167 ms. Điều kiện khá chặt: một bảng, không `GROUP BY`/`DISTINCT`, chỉ tham chiếu cột **nằm trong index**, điều kiện trên cột đầu (nếu có) là phép bằng với hằng, và có điều kiện khoảng trên cột sau. [S9] Có từ 8.0.13. [S10] `SELECT *` là mất điều kiện covering.

**PostgreSQL 16.16** không có. Đo trên index `(customer_id, created_at)` (`D` = 50 000): plan vẫn in `Index Only Scan` với `Index Cond` trên `created_at`, nhưng đọc **3 835 buffer**, tức gần cả index, 37 ms. Với `(status, created_at)` có ba cách giả lập:

```sql
-- Cách 1: liệt kê đủ giá trị (18 buffer, 0,40 ms)
WHERE status IN ('NEW','PAID','CANCELLED','DONE') AND created_at >= ... AND created_at < ...

-- Cách 2: "loose index scan" bằng recursive CTE, không cần biết trước giá trị (35 buffer)
WITH RECURSIVE s AS (
  (SELECT status FROM q2 ORDER BY status LIMIT 1)
  UNION ALL
  SELECT (SELECT status FROM q2 WHERE status > s.status ORDER BY status LIMIT 1)
  FROM s WHERE s.status IS NOT NULL
)
SELECT count(*) FROM s JOIN q2 o ON o.status = s.status
 AND o.created_at >= '2026-03-15' AND o.created_at < '2026-03-16';

-- Cách 3: thêm index (created_at): đơn giản nhất, trả giá khi ghi
```

**PostgreSQL 18** đưa skip scan vào B-tree [S2]: nó sinh điều kiện bằng động cho cột bị bỏ qua, và planner thường chỉ chọn khi cột đó có ít giá trị; nó cũng có thể "nhảy" giữa các nhóm khi điều kiện nằm sau một cột khoảng. [S3] **Chưa chạy** bản 18 trong đợt này.

Đừng thiết kế index **dựa vào** skip scan. Nó là lưới đỡ cho truy vấn phụ, không thay được index đúng cho đường nóng.

---

## 5. Quy trình thiết kế cho một bộ truy vấn

1. Liệt kê truy vấn kèm tần suất: cột bằng, cột khoảng, cột sort, `LIMIT`.
2. Mỗi truy vấn: khoá lý tưởng là `(bằng..., sort hoặc khoảng)`.
3. Gộp: khoá này là **tiền tố** của khoá kia thì bỏ khoá ngắn. Trong nhóm cột bằng, sắp sao cho gộp được nhiều truy vấn nhất.
4. Đếm chi phí ghi: mỗi index thêm một lần chèn entry cho mỗi hàng; ở PostgreSQL, `UPDATE` đổi cột có trong index làm mất HOT ([[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]]).
5. Đo bằng dữ liệu có **phân bố giống thật**, không phải dữ liệu random đều.

Với bộ lọc tuỳ ý trên nhiều cột, không tồn tại một index phục vụ mọi tổ hợp. Lúc đó cân nhắc vài index đơn để engine gộp bitmap (PostgreSQL) hoặc index merge (MySQL), hoặc đưa đường tìm kiếm sang công cụ khác.

---

## 6. Những vấn đề hóc búa

### 6.1 Index "được dùng" nhưng sai thứ tự

**Hiện tượng.** Truy vấn ổn lúc bảng nhỏ, chậm dần theo tuổi dữ liệu.

**Nguyên nhân.** Cột khoảng đứng trước cột bằng: phần quét tỷ lệ với **độ rộng khoảng**, không phải số kết quả.

**Hệ thống xử lý và giới hạn.** Kiểm cột sau ngay trong index nên không đọc bảng thừa, nhưng vẫn đi hết đoạn. ICP của MySQL cũng chỉ giảm số lần đọc clustered index, không rút ngắn đoạn.

**Phát hiện.** PostgreSQL: `Buffers` của node index lớn bất thường so với `rows`. Từ 18, `EXPLAIN ANALYZE` còn in số lần tìm kiếm index [S2]. MySQL: `EXPLAIN ANALYZE`, so `actual rows` của node range với node `Filter` phía trên.

**Xử lý.** Đảo thứ tự; tạo index mới trước (`CONCURRENTLY` / online DDL), xác nhận, rồi mới bỏ index cũ.

> [!question]- Hiểu lầm: "Cả hai điều kiện đều trong `Index Cond` nên thứ tự đã tối ưu"
> Lab 2.1 cho thấy hai index in `Index Cond` như nhau mà chênh 13 với 973 buffer.

### 6.2 IN nhỏ, sort to

**Hiện tượng.** API "20 đơn mới nhất đang mở" chậm tỷ lệ với số đơn đang mở.

**Nguyên nhân.** Mục 3.1: các đoạn sắp riêng.

**Giới hạn.** PostgreSQL 16 và MySQL 8.0 trong lab không tự trộn các đoạn. PostgreSQL 17 cải thiện việc B-tree tìm một tập giá trị [S11], nhưng đó là chuyện tìm kiếm: một lượt quét vẫn trả theo thứ tự khoá `(status, created_at)`, không trộn theo `created_at` (chưa chạy 17).

**Phát hiện.** Node `Sort` dưới `Limit` với `rows` đầu vào lớn hơn `LIMIT` nhiều bậc.

**Xử lý.** `UNION ALL` từng nhánh; hoặc đổi mô hình khoá: partial index `(created_at) WHERE status IN ('NEW','PAID')` cho PostgreSQL (một đoạn duy nhất, đã sắp; trên 16.16 là `Index Scan Backward`, 9 buffer, không `Sort`); MySQL không có partial index, dùng generated column `is_open` rồi index `(is_open, created_at)` (8.0.46: `Index lookup` quét ngược, không sort).

> [!question]- Tự kiểm: vì sao partial index trên giải được mà index `(status, created_at)` thì không?
> Partial index không có `status` trong khoá: mọi hàng đang mở nằm chung một danh sách sắp theo `created_at`.

### 6.3 Mỗi truy vấn một index, rồi ghi chậm

**Hiện tượng.** Bảng có hàng chục index trùng tiền tố; `INSERT` chậm, bộ đệm bị chiếm.

**Nguyên nhân.** Index được thêm theo từng sự cố, không ai gộp.

**Phát hiện.** PostgreSQL: `pg_stat_user_indexes.idx_scan = 0` (nhớ kiểm cả replica, mỗi node đếm riêng: thử 3 lượt quét trên standby, `idx_scan` ở primary vẫn 0). MySQL: `sys.schema_redundant_indexes`, `sys.schema_unused_indexes`.

**Xử lý.** Xoá `(a)` khi đã có `(a, b)`, trừ khi `(a)` là unique/constraint hoặc đường nóng cần index nhỏ. MySQL cho đặt index `INVISIBLE` để thử trước khi xoá. Lưu ý InnoDB nối khoá chính vào cuối mỗi secondary index, nên `(a)` thực chất đã sắp theo `(a, pk)`; bỏ nó để giữ `(a, b)` thì `WHERE a=? ORDER BY pk` mất thứ tự.

> [!question]- Hiểu lầm: "Index trùng tiền tố thì vô hại vì optimizer tự chọn cái tốt"
> Đọc thì có thể vô hại; ghi và bộ nhớ thì trả đủ, và thêm ứng viên còn tăng cơ hội chọn nhầm (6.4).

### 6.4 Bẫy ORDER BY + LIMIT: thêm đúng index vẫn không dùng

**Hiện tượng.** Bảng `q3`: 1 triệu hàng, `region = 7` chiếm khoảng 2%, **toàn bộ 20 000 hàng đầu nằm ở đầu cũ nhất**. Có index `(created_at)` và `(region)`.

```sql
SELECT * FROM q3 WHERE region = 7 ORDER BY created_at DESC LIMIT 10;
```

![[Database-Mastery/assets/dbm-qo-02-03-bay-order-by.svg]]

PostgreSQL quét ngược `(created_at)`, `Rows Removed by Filter: 980000`, 199 ms. Thêm `(region, created_at)`, `ANALYZE`, chạy lại: **vẫn plan cũ** (65 ms khi cache ấm).

**Nguyên nhân.** Planner ước lượng đúng **số** hàng khớp (19 800 đến 20 800) nhưng giả định chúng rải đều theo `created_at`, nên đi theo index thời gian chỉ cần vài trăm bước. Cost của plan đó là **23,54**. Bỏ `(created_at)` trong một transaction rồi `EXPLAIN` lại, cost dùng `(region, created_at)` là **25,61** và chạy 0,05 ms. Hai con số sát nhau, plan sai thắng vì rẻ hơn **trên giấy**. Thống kê mỗi cột (`correlation`) không nói được "region 7 chỉ có ở quá khứ". MySQL tài liệu cũng thừa nhận thuật toán chọn index theo thứ tự giả định phân bố đều. [S12]

**Hai hệ xử lý khác nhau.** MySQL 8.0.46, khi có `(region, created_at)`, chọn nó (1,1 ms). Khi không có: index thời gian mất 2,3 s; tắt `prefer_ordering_index` thì tra `(region)` rồi sort, 82 ms. [S12]

**Phát hiện.** `LIMIT` nhỏ, `rows` ước lượng của node index lớn, `Rows Removed by Filter` khổng lồ.

**Cách xử lý trên PostgreSQL, đã đo:**

| Cách | Kết quả |
|---|---|
| Xoá `(created_at)` nếu không ai cần | 0,05 ms, gốc rễ nhất |
| `ORDER BY created_at + interval '0'` | 7 ms: chặn index thời gian, nhưng lại chọn `(region)` + sort |
| CTE `AS MATERIALIZED` lọc trước, sort sau | 6,7 ms |
| `ORDER BY region DESC, created_at DESC` | **không ăn thua** (73 ms): `region` đã là hằng nên planner bỏ nó khỏi thứ tự cần sắp |

Mẹo cuối được truyền miệng khá nhiều; trên 16.16 nó không đổi plan. Luôn đo trên bản của bạn.

> [!question]- Tự kiểm: với `region = 3` (rải đều, khoảng 16%), plan đi theo `(created_at)` có sai không?
> Không. Đo được 47 hàng bị loại, 5 buffer, 0,08 ms. Cùng câu SQL, cùng index; chỉ phân bố khác.

> [!question]- Hiểu lầm: "`ANALYZE` hoặc tăng statistics target sẽ sửa được"
> Sai số ở đây không nằm ở số hàng khớp mà ở **vị trí** của chúng theo thứ tự sort. Cách ước lượng này không có chỗ chứa thông tin đó.

### 6.5 `Index Cond` mà không thu hẹp gì

**Hiện tượng.** Truy vấn lọc cột thứ hai của index, plan trông đẹp, thời gian tỷ lệ với cả bảng.

**Nguyên nhân.** PostgreSQL 16 cho phép điều kiện trên cột không dẫn đầu nằm trong `Index Cond`: nó được kiểm trong index, nhưng không có biên. [S3]

**Phát hiện.** `Buffers` xấp xỉ số page của index (`pg_relation_size / 8192`). Lab: 3 835 buffer.

**Xử lý.** Index đúng, hoặc 18+ với skip scan khi `D` nhỏ.

> [!question]- Tự kiểm: vì sao planner 16 vẫn chọn quét cả index thay vì Seq Scan?
> Index chỉ-đủ-cột nhỏ hơn heap nhiều (mỗi hàng `q2` còn mang `note` 80 byte), nên đọc hết index rẻ hơn đọc hết bảng.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, MySQL 8.0.46, ngày 2026-12-24.

```sql
-- PostgreSQL; MySQL dùng cùng dữ liệu nạp từ CSV
CREATE TABLE q3 AS
SELECT g::bigint AS id,
       (CASE WHEN g <= 20000 THEN 7 ELSE 1 + (g % 6) END)::int AS region,
       timestamp '2025-01-01' + g * interval '63 seconds' AS created_at,
       repeat('x',80) AS note
FROM generate_series(1,1000000) g;
CREATE INDEX q3_created ON q3(created_at);
CREATE INDEX q3_region  ON q3(region);
ANALYZE q3;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM q3 WHERE region = 7 ORDER BY created_at DESC LIMIT 10;
CREATE INDEX q3_rc ON q3(region, created_at);
ANALYZE q3;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM q3 WHERE region = 7 ORDER BY created_at DESC LIMIT 10;
BEGIN; DROP INDEX q3_created;
EXPLAIN (ANALYZE) SELECT * FROM q3 WHERE region = 7 ORDER BY created_at DESC LIMIT 10;
ROLLBACK;
```

(`DROP INDEX` trong transaction giữ khoá `ACCESS EXCLUSIVE` trên bảng tới khi rollback: chỉ làm ở máy thử.)

---

## 8. Checklist

- [ ] Cột bằng đứng trước cột khoảng và cột sort.
- [ ] Đã đo `hàng đọc / hàng trả`, không dừng ở việc thấy tên index.
- [ ] `ORDER BY ... LIMIT` không có node sort lớn; `IN` + sort đã xét `UNION ALL`.
- [ ] Chiều sort trộn đã có index `DESC` tương ứng.
- [ ] Không dựa vào skip scan cho đường nóng.
- [ ] Với `LIMIT`, đã thử giá trị **hiếm và lệch**, không chỉ giá trị phổ biến.
- [ ] Không có index thừa tiền tố; đã tính chi phí ghi.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]] · [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Skip scan và số lần tìm kiếm index ở PostgreSQL 18 | S2, S3 |
| Quy tắc biên quét, điều kiện của skip scan PostgreSQL | S3 |
| Leftmost prefix | S4 |
| Bằng trước khoảng sau, access và filter predicate | S5 |
| Indexed `ORDER BY` | S6, S7 |
| Descending index InnoDB | S8 |
| Điều kiện skip scan MySQL, từ 8.0.13 | S9, S10 |
| PostgreSQL 17 và tập giá trị `IN` | S11 |
| `prefer_ordering_index`, giả định phân bố đều | S12 |
| Mọi số đo và plan | Lab của bài |

### Danh mục

- **S1** https://www.postgresql.org/support/versioning/ và https://endoflife.date/mysql
- **S2** https://www.postgresql.org/docs/release/18.0/
- **S3** https://www.postgresql.org/docs/current/indexes-multicolumn.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/multiple-column-indexes.html
- **S5** https://use-the-index-luke.com/sql/where-clause/searching-for-ranges/greater-less-between-tuning-sql-access-filter-predicates
- **S6** https://use-the-index-luke.com/sql/sorting-grouping/indexed-order-by
- **S7** https://dev.mysql.com/doc/refman/8.4/en/order-by-optimization.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/descending-indexes.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html
- **S10** https://dev.mysql.com/doc/relnotes/mysql/8.0/en/news-8-0-13.html
- **S11** https://www.postgresql.org/docs/release/17.0/
- **S12** https://dev.mysql.com/doc/refman/8.4/en/switchable-optimizations.html

> Lưu ý trung thực: (1) Chưa chạy PostgreSQL 17–19 hay MySQL 8.4/9.x; kết quả chọn plan ở 6.4 có thể khác theo bản và theo cấu hình cost. (2) Quy tắc `NULLS`, bộ đếm trên replica, view `sys.schema_*_indexes`, invisible index và partial index ở 6.2 đã chạy thử khi rà soát. (3) Thời gian đo một lần, chênh giữa cache nóng và nguội thấy rõ ở 6.4 (199 ms so với 65 ms).

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable|QO-01 Điều kiện SARGable: viết sao để index còn dùng được]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable|QO-01 Điều kiện SARGable: viết sao để index còn dùng được]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
