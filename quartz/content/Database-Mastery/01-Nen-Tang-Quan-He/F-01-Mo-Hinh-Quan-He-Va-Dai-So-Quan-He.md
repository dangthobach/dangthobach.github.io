---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, relational-model, relational-algebra, sql, query-optimization, foundations, learning]
aliases: [Mô hình quan hệ, Đại số quan hệ, Relational algebra, Relational division, Worst-case optimal join]
---

# F-01 — Mô hình quan hệ và đại số quan hệ

> **Bài này dành cho ai?** Bạn viết SQL hằng ngày và đọc được `EXPLAIN`, nhưng muốn biết thứ nằm bên dưới: vì sao optimizer được phép đổi thứ tự câu lệnh của bạn, khi nào nó **không** được phép, và giới hạn lý thuyết của việc "viết sao cũng được, database tự lo".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Nền tảng quan hệ. Xem toàn cảnh các họ database ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một *relation* khác một bảng SQL ở những điểm nào, và khác biệt đó phá luật tương đương nào?
> 2. Vì sao "key" là một tuyên bố về mọi trạng thái tương lai, không phải về dữ liệu đang có?
> 3. Sáu phép toán nguyên thuỷ nào đủ sinh ra phần còn lại?
> 4. Vì sao `LEFT JOIN` không tự do đổi thứ tự được như `INNER JOIN`?
> 5. Viết "đã nộp **đủ mọi** loại giấy tờ" thế nào cho đúng cả khi danh sách bắt buộc rỗng?
> 6. Vì sao có câu join mà **mọi** thứ tự join từng cặp đều tệ?

> [!summary] TL;DR (7 dòng)
> 1. Mô hình quan hệ tách **câu hỏi** (logic) khỏi **đường đi tới dữ liệu** (vật lý): thứ tự lưu, index, con trỏ không được xuất hiện trong ý nghĩa của truy vấn.
> 2. Relation là **tập** các tuple; SQL dùng **bag** (cho phép trùng), có NULL và có thứ tự cột. Ba khác biệt này làm nhiều luật đại số yếu đi.
> 3. Đại số quan hệ gồm σ, π, ×, ∪, −, ρ; join, giao, chia là phép dẫn xuất. Kết quả của phép toán lại là relation nên ghép được vô hạn.
> 4. SQL khai báo được vì có thể dịch thành cây đại số rồi **viết lại bằng luật tương đương** và chọn kế hoạch rẻ.
> 5. Inner join giao hoán và kết hợp; outer join thì không, trừ những trường hợp có điều kiện.
> 6. Đại số không diễn đạt được bao đóng bắc cầu; SQL cần `WITH RECURSIVE`.
> 7. Không optimizer nào nhận ra hết mọi cách viết tương đương: bài toán đó không giải được tổng quát.

---

## 0. Ẩn dụ: phiếu yêu cầu ở thư viện

Ở thư viện kiểu cũ, muốn lấy sách bạn phải tự biết: đi tới tủ 3, ngăn 2, lần theo phiếu kẹp trong cuốn trước. Đổi cách xếp kho là mọi "chỉ dẫn đường đi" hỏng. Mô hình quan hệ thay bằng **phiếu yêu cầu**: "cho tôi sách của tác giả X xuất bản sau 2020". Thủ thư chọn đường đi. Kho xếp lại thì phiếu vẫn đúng.

Đó chính là động cơ của bài báo Codd năm 1970: chương trình thời đó phụ thuộc vào **thứ tự** bản ghi, vào **index** cụ thể và vào **đường truy cập** của mô hình cây hay mạng; đổi cách tổ chức dữ liệu là chương trình hỏng. [S1]

| Ở thư viện | Trong database quan hệ |
|---|---|
| Phiếu yêu cầu mô tả *cái gì* | Câu SQL |
| Thủ thư chọn đường đi trong kho | Optimizer chọn kế hoạch |
| Xếp lại kho, thêm mục lục | Đổi heap, partition, thêm index |
| Phiếu không ghi số ngăn | Data independence |

---

## 1. Mô hình: domain, relation, key

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lý thuyết trong bài không phụ thuộc phiên bản. Phần thực nghiệm chạy trên **PostgreSQL 16.16**, gói chính thức của bản phân phối (`postgresql-16` 16.16-0ubuntu0.24.04.1, kho Ubuntu noble-updates/security), cấu hình `initdb` mặc định, máy 2 vCPU.
> **Chưa chạy** (chỉ theo tài liệu): PostgreSQL 18 thêm **self-join elimination** [S8] (https://www.postgresql.org/docs/release/18.0/); PostgreSQL 19 (GA 2026-11-19) cho phép biến `NOT IN` thành anti-join khi không có NULL, và đổi thêm nhiều `LEFT JOIN` thành anti-join [S7] (https://www.postgresql.org/docs/19/release-19.html). PostgreSQL 19 không chạy được vì môi trường lab không truy cập được kho PGDG (apt.postgresql.org).

### 1.1 Định nghĩa

- **Domain**: tập các giá trị hợp lệ của một thuộc tính (số nguyên dương, mã tỉnh, ngày).
- **Relation** trên các domain S1…Sn: một **tập** các n-tuple, phần tử thứ i lấy từ Si. n là *degree*. [S1]
- Định nghĩa trên đánh số thuộc tính theo **vị trí**. Chính Codd đề nghị người dùng làm việc với *relationship*, tức dạng không phụ thuộc thứ tự cột, trong đó thuộc tính được gọi theo tên [S1].
- **Schema** là phần khai báo (tên, thuộc tính, domain, ràng buộc); **instance** là tập tuple tại một thời điểm. Ràng buộc nói về **mọi instance hợp lệ**, không về instance hiện tại.

Vì relation là tập, ba tính chất kéo theo: không có tuple trùng, không có thứ tự giữa các tuple, và mỗi giá trị là "đơn" theo quan điểm của các phép toán (nền của 1NF, xem track chuẩn hoá trong cùng series) [S1].

### 1.2 Key

| Khái niệm | Định nghĩa |
|---|---|
| Superkey | Tập thuộc tính xác định duy nhất tuple trong mọi instance hợp lệ [S16] |
| Candidate key | Superkey **tối tiểu**: bỏ bất kỳ thuộc tính nào là mất tính duy nhất |
| Primary key | Một candidate key được chọn làm định danh chính (Codd gọi bản tối tiểu là *nonredundant*) [S1] |
| Foreign key | Thuộc tính của R mà giá trị của nó là giá trị khoá của một relation S (S có thể chính là R) [S1] |

Điểm hay bị hiểu sai: **bạn không thể suy ra key bằng cách nhìn dữ liệu**. Cột `email` đang không trùng trong 10 triệu hàng chỉ nói rằng dữ liệu **chưa bác bỏ** giả thuyết "`email` là key": dữ liệu có thể *bác bỏ* một key, không bao giờ *chứng minh* được nó. Key là quyết định nghiệp vụ, và muốn nó đúng thì phải khai báo thành ràng buộc.

*Surrogate key* ◇ (số tự tăng, UUID) không thay thế candidate key tự nhiên: nếu chỉ khai `id` làm primary key mà quên `UNIQUE (tenant_id, order_code)`, relation theo nghĩa nghiệp vụ vẫn có tuple trùng.

### 1.3 SQL lệch khỏi mô hình ở đâu

Cột "SQL thực tế" là hành vi quan sát được trên PostgreSQL 16.16 (trùng hàng, bảng không key, `NULL = NULL` không cho TRUE); riêng thứ tự hàng theo [S15].

| Mô hình quan hệ | SQL thực tế | Hệ quả |
|---|---|---|
| Tập tuple | **Bag (multiset)**: trùng được, phải `DISTINCT` mới thành tập | `R ∪ R ≠ R` với `UNION ALL`; phép đếm đổi theo cách viết |
| Không thứ tự | Cột có thứ tự; `ORDER BY` trả về một *danh sách* | `SELECT *` phụ thuộc thứ tự cột |
| Logic hai trị | NULL và logic ba trị | `x = x` không còn luôn đúng |
| Mọi relation có key | Bảng không key vẫn hợp lệ | Không định danh được một hàng |

---

## 2. Đại số quan hệ

### 2.1 Sáu phép nguyên thuỷ và các phép dẫn xuất

Ký hiệu và định nghĩa theo giáo trình ◇.

| Ký hiệu | Tên | Ý nghĩa | SQL gần đúng |
|---|---|---|---|
| σₚ(R) | selection | Giữ tuple thoả p | `WHERE` |
| π_A(R) | projection | Giữ các thuộc tính A (khử trùng) | `SELECT DISTINCT A` |
| R × S | tích Descartes | Mọi cặp | `CROSS JOIN` |
| R ∪ S | hợp | Cần cùng schema | `UNION` |
| R − S | hiệu | Có ở R, không ở S | `EXCEPT` |
| ρ | đổi tên | Để tự join | alias |

Dẫn xuất từ sáu phép trên (công thức giáo trình; `∩`, semi-join, anti-join và phép chia đã được thử trên 20 000 bộ dữ liệu ngẫu nhiên nhỏ):

```
R ⋈p S  = σp (R × S)                        theta join
R ∩ S   = R − (R − S)                       giao
R ⋉ S   = π_attr(R) (R ⋈ S)                 semi-join   (EXISTS)
R ▷ S   = R − (R ⋉ S)                       anti-join   (NOT EXISTS)
R ÷ S   = π_X(R) − π_X( (π_X(R) × S) − R )  phép chia   (R(X,Y), S(Y))
```

SQL cần thêm các phép **mở rộng** mà đại số cổ điển không có: γ (gom nhóm và aggregate), τ (sắp xếp), outer join (đệm NULL).

Hai tính chất làm đại số này mạnh:

1. **Đóng**: kết quả của mọi phép là relation, nên ghép tuỳ ý (view, subquery, CTE).
2. **Không nói cách làm**: `⋈` không quy định nested loop, hash hay merge.

### 2.2 Luật tương đương: nguyên liệu của optimizer

Các luật giáo trình trong bảng đã được thử trên 20 000 relation/bag ngẫu nhiên nhỏ (thử ngẫu nhiên không thay chứng minh); phản ví dụ cho π qua hiệu nằm ở mục 6, câu 1, còn thứ tự outer join theo [S5].

| Luật | Đúng với | Ghi chú |
|---|---|---|
| σ_{p∧q}(R) = σ_p(σ_q(R)) | set và bag | Tách, đổi thứ tự bộ lọc |
| σ_p(R ⋈ S) = σ_p(R) ⋈ S | khi p chỉ dùng cột của R; inner join | *Predicate pushdown* |
| σ_p(R ∪ S) = σ_p(R) ∪ σ_p(S) | set và bag | Lọc xuống từng nhánh |
| π_A(R ∪ S) = π_A(R) ∪ π_A(S) | set; bag với `UNION ALL` | |
| π_A(R − S) = π_A(R) − π_A(S) | **SAI** | Hai tuple khác nhau có thể trùng sau khi chiếu |
| R ⋈ S = S ⋈ R ; (R⋈S)⋈T = R⋈(S⋈T) | inner join | Cơ sở của join reordering |
| (R ⟕ S) = (S ⟕ R) | **SAI** | Left join không giao hoán |

![[Database-Mastery/assets/dbm-f-01-viet-lai-cay-dai-so.svg]]

Optimizer PostgreSQL biến cây này thành các *path* vật lý rồi tính chi phí. Số cách ghép n bảng tăng rất nhanh: cây **left-deep** có n! thứ tự, cây **bushy** có (2(n−1))!/(n−1)! (tính cả tích Descartes) [S10].

| n | left-deep | bushy |
|---|---|---|
| 4 | 24 | 120 |
| 6 | 720 | 30 240 |
| 10 | 3 628 800 | 17 643 225 600 |

Vì thế PostgreSQL có ba van an toàn (mặc định): `from_collapse_limit` = 8, `join_collapse_limit` = 8, `geqo_threshold` = 12 [S6]. Từ ngưỡng GEQO trở lên (mặc định 12 mục trong `FROM`), planner chuyển sang tìm kiếm di truyền: nhanh hơn nhưng có thể không ra kế hoạch tốt nhất [S5]. (Đó là số đếm không gian đầy đủ. PostgreSQL ưu tiên các cặp có mệnh đề join và chỉ ghép cặp không có mệnh đề khi không còn lựa chọn [S11].)

---

## 3. Vì sao SQL "khai báo" được

Có hai ngôn ngữ cùng diễn đạt một lớp câu hỏi [S12]:

- **Relational calculus**: viết điều kiện logic mà tuple kết quả phải thoả, kiểu `{ c | c ∈ customer ∧ ∃o (o ∈ orders ∧ o.customer_id = c.id) }`. SQL gần với dạng này.
- **Relational algebra**: viết chuỗi phép toán. Máy thực thi gần với dạng này.

**Định lý Codd**: relational algebra và relational calculus *domain-independent* có cùng sức diễn đạt [S12]. Đây là giấy phép cho toàn bộ kiến trúc: parser nhận câu calculus, dịch sang algebra, rewriter và optimizer đổi hình cây bằng luật tương đương, executor chạy.

Cái giá của sức diễn đạt [S4]:

| Lớp truy vấn | Data complexity (câu hỏi cố định, dữ liệu lớn dần) | Combined complexity (câu hỏi cũng là đầu vào) |
|---|---|---|
| Conjunctive query (select-project-join) | AC⁰ | NP-complete |
| Toàn bộ first-order (≈ đại số quan hệ) | AC⁰ | PSPACE-complete |

Data complexity thấp gợi ý vì sao truy vấn quan hệ có thể song song hoá tốt về nguyên tắc ◇. Combined complexity cao nhắc rằng **bản thân câu truy vấn** (nhiều join) cũng là nguồn độ khó.

Giới hạn diễn đạt: đại số quan hệ (tương đương logic bậc một) **không** viết được "mọi cấp dưới, ở mọi độ sâu" (bao đóng bắc cầu) [S13]. SQL bổ sung `WITH RECURSIVE`, được đánh giá **lặp**: chạy nhánh gốc vào *working table*, rồi áp nhánh đệ quy lên working table cho đến khi rỗng; `UNION` khử trùng với mọi hàng đã có, `UNION ALL` thì không nên dữ liệu có chu trình phải chặn bằng mảng đường đi hoặc mệnh đề `CYCLE` [S9].

---

## 4. Những vấn đề hóc búa

Toàn bộ kết quả lab trong mục này **đã chạy thật** ngày 2026-12-24 trên PostgreSQL 16.16 (gói Ubuntu).

Schema dùng chung:

```sql
create schema f01; set search_path=f01;
create table customer(id int primary key, name text not null, city text not null);
create table orders(id int primary key, customer_id int not null references customer,
                    status text not null);
insert into customer values (1,'An','HN'),(2,'Binh','HCM'),(3,'Chi','HN');
insert into orders values (10,1,'PAID'),(11,1,'PAID'),(12,2,'NEW');
```

### 4.1 Bag semantics: join âm thầm nhân bản hàng

**Hiện tượng.** "Liệt kê khách có đơn hàng":

```sql
select c.name from customer c
 where exists (select 1 from orders o where o.customer_id=c.id);   -- An, Binh
select c.name from customer c
  join orders o on o.customer_id=c.id;                            -- An, An, Binh
```

**Cơ chế.** Câu đầu là semi-join ⋉: mỗi tuple của `customer` xuất hiện tối đa một lần. Câu sau là ⋈: mỗi *cặp khớp* thành một hàng. Trong đại số tập, `π_name(customer ⋈ orders)` khử trùng nên hai câu bằng nhau; trong bag thì không. Tương tự, `select count(city), count(distinct city) from customer` cho `3` và `2`.

**Giới hạn còn lại.** `DISTINCT` không phải thuốc chữa tương đương: nếu hai khách cùng tên "An", `DISTINCT c.name` gộp cả hai, trong khi semi-join giữ hai hàng. Và `SUM` trên kết quả join bị **nhân bội** (fan-out) khi join hai nhánh một-nhiều từ cùng một cha: lab cho một cha có 3 dòng hàng (tổng 60) và 2 lần thanh toán (tổng 300), `SUM` sau join ra 120 và 900.

**Phát hiện.** So số hàng kết quả với số khoá phân biệt của thực thể bạn đang liệt kê: `count(*)` so với `count(distinct c.id)`. Trong `EXPLAIN`, `actual rows` của node join lớn hơn hẳn số hàng phía "một" là dấu hiệu fan-out.

**Xử lý.** Lọc theo tồn tại thì dùng `EXISTS`. Cần aggregate trên nhiều nhánh thì aggregate từng nhánh trong subquery/`LATERAL` rồi mới join theo khoá.

### 4.2 Outer join không kết hợp tự do

**Hiện tượng.** Cùng ba bảng, đổi ngoặc ra kết quả khác:

```sql
create table a(x int); create table b(x int, y int); create table c(y int);
insert into a values(1); insert into b values(1,7); insert into c values(8);

select a.x,b.y,c.y from (a left join b on a.x=b.x) join c on b.y=c.y;   -- 0 hàng
select a.x,bc.y,bc.cy from a left join
  (select b.x,b.y,c.y cy from b join c on b.y=c.y) bc on a.x=bc.x;      -- 1 hàng: (1, NULL, NULL)
```

**Cơ chế.** `(a ⟕ b) ⋈ c`: inner join đứng sau **lọc bỏ** hàng được giữ lại nếu không khớp `c`. `a ⟕ (b ⋈ c)`: hàng của `a` luôn sống. Điều kiện `b.y = c.y` là *null-rejecting* trên `b` (không thể đúng khi `b.y` là NULL), nên nó huỷ phần đệm NULL.

Họ hàng của bẫy này là `ON` so với `WHERE`:

```sql
select c.name,o.id from customer c left join orders o
  on o.customer_id=c.id and o.status='PAID';        -- An×2, Binh NULL, Chi NULL
select c.name,o.id from customer c left join orders o
  on o.customer_id=c.id where o.status='PAID';      -- chỉ An×2
```

`ON` quyết định **cặp nào được coi là khớp**; `WHERE` lọc **sau khi** đã đệm NULL, nên `o.status='PAID'` loại sạch hàng đệm và biến left join thành inner join.

**Cách database xử lý và giới hạn.** PostgreSQL coi inner/cross join là tự do sắp lại; `FULL JOIN` cố định hoàn toàn thứ tự; `LEFT`/`RIGHT` thường sắp lại được nhưng không phải lúc nào cũng vậy. Ví dụ tài liệu: `a LEFT JOIN (b JOIN c …)` bắt buộc join `b` với `c` trước [S5]. Muốn ép thứ tự viết tay: `join_collapse_limit = 1` [S5].

**Phát hiện.** Review mọi `WHERE` nhắc tới cột phía bên phải của `LEFT JOIN` mà không phải `IS NULL`. Trong `EXPLAIN`, thấy `Hash Join` ở nơi bạn viết `LEFT JOIN` nghĩa là planner đã chứng minh được nó tương đương inner join: hãy kiểm xem đó có phải ý bạn không.

### 4.3 Phép chia: câu hỏi "cho mọi"

**Hiện tượng.** "Đơn nào đã nộp đủ mọi loại giấy tờ bắt buộc?" SQL không có toán tử chia, và ba cách viết phổ biến có thể cho ba kết quả khác nhau (rõ nhất khi danh sách bắt buộc rỗng).

![[Database-Mastery/assets/dbm-f-01-phep-chia.svg]]

```sql
create table required_doc(doc_type text primary key);
create table submitted(app_id int, doc_type text, primary key(app_id,doc_type));
create table application(app_id int primary key);
insert into application values (1),(2),(3);
insert into required_doc values ('ID'),('INCOME');
insert into submitted values (1,'ID'),(1,'INCOME'),(1,'PHOTO'),(2,'ID'),(2,'PHOTO');

-- (A) hai tầng NOT EXISTS                                   → 1
select a.app_id from application a where not exists (
  select 1 from required_doc r where not exists (
    select 1 from submitted s where s.app_id=a.app_id and s.doc_type=r.doc_type));
-- (B) đếm thô — SAI                                         → 1, 2
select app_id from submitted group by app_id
 having count(*) >= (select count(*) from required_doc);
-- (C) đếm sau khi join với số chia                          → 1
select s.app_id from submitted s join required_doc r using(doc_type)
 group by s.app_id having count(*)=(select count(*) from required_doc);
```

**Cơ chế.** (A) là phủ định kép `∀r ∃s ≡ ¬∃r ¬∃s`. (B) đếm cả giấy tờ không bắt buộc. (C) đúng nhờ `submitted` có khoá `(app_id, doc_type)`; nếu cho nộp trùng loại thì phải `count(distinct doc_type)`.

**Điều kiện biên quyết định.** `delete from required_doc;` rồi chạy lại: (A) trả **3** đơn (mọi phần tử của tập rỗng đều thoả, *vacuous truth*, kể cả đơn chưa nộp gì), (C) trả **0** đơn (join rỗng, không còn nhóm nào). Không cách nào "đúng hơn": phải quyết định theo nghiệp vụ. Một cấu hình bắt buộc bị xoá nhầm sẽ làm (A) duyệt mọi hồ sơ.

**Giới hạn.** Trên 16.16, (A) ra `Nested Loop Anti Join` với điều kiện là một *hashed SubPlan* (chỉ tầng ngoài thành anti-join), phải ghép từng đơn với từng loại; (C) ra `Hash Join` rồi `HashAggregate`. Kế hoạch đổi theo dữ liệu và phiên bản, hãy đo bằng `EXPLAIN (ANALYZE, BUFFERS)` trên dữ liệu thật thay vì đoán.

### 4.4 Join vòng: mọi thứ tự từng cặp đều tệ

**Hiện tượng.** Đếm "tam giác" `R(a,b) ⋈ S(b,c) ⋈ T(a,c)`: ba quan hệ tạo thành vòng.

```sql
set max_parallel_workers_per_gather=0; set jit=off;
\set m 2000
create table r(a int,b int); create table s(b int,c int); create table t(a int,c int);
insert into r select 0,g from generate_series(0,:m) g
  union all select g,0 from generate_series(1,:m) g;
insert into s select * from r;  insert into t select * from r;  analyze r,s,t;
explain (analyze, costs off, timing off, buffers off)
select count(*) from r join s using(b) join t using(a,c);
```

Quan sát trên 16.16:

```
Merge Join (actual rows=6001)
  ->  Sort ... Seq Scan on t                      (4001 hàng)
  ->  Materialize (actual rows=4004002)
        ->  Sort  Sort Method: external merge  Disk: 70600kB
              ->  Hash Join (actual rows=4006001)
Execution Time: 1429.509 ms      (chạy lại hai lần: 1449 và 1566 ms)
```

Ba bảng 4 001 hàng, đầu ra 6 001 hàng, nhưng trung gian hơn **4 triệu** hàng và tràn khoảng 70 MB ra đĩa.

![[Database-Mastery/assets/dbm-f-01-join-tam-giac.svg]]

**Cơ chế.** **Cận AGM** nói đầu ra của tam giác không vượt √(|R|·|S|·|T|), tức N^1.5 khi các bảng cùng cỡ N. Nhưng có họ dữ liệu mà **bất kỳ** kế hoạch join từng cặp nào cũng tốn Ω(N²) [S2]. Đây không phải lỗi ước lượng: kế hoạch nhị phân tối ưu cũng vẫn tệ.

**Cách xử lý ở mức thuật toán.** *Worst-case optimal join* (NPRR, Leapfrog Triejoin, Generic Join) không ghép từng cặp bảng mà chọn giá trị cho **từng biến** bằng cách giao các tập ứng viên, đạt O(N^1.5) cho tam giác [S2]. PostgreSQL ghép cây kế hoạch từ các bước join **hai đầu vào** (nested loop, merge, hash) [S11].

**Phát hiện.** `actual rows` của một node join trung gian lớn hơn nhiều bậc so với cả đầu vào lẫn đầu ra, và đồ thị join có **chu trình** (A–B–C–A). Với join **acyclic** (dạng cây), thuật toán Yannakakis (1981) lọc trước bằng semi-join để bỏ hàng "treo", nhờ đó chạy O(N + OUT) với full acyclic join [S14][S2].

**Trong thực tế.** ◇ Lọc sớm để giảm khoá "nóng" (ở ví dụ là giá trị 0); xử lý riêng giá trị lệch bằng `UNION ALL`; vật chất hoá trước một cạnh; hoặc chuyển bài toán đồ thị dày sang công cụ có join đa chiều.

### 4.5 "Khai báo" không có nghĩa là mọi cách viết ra cùng kế hoạch

**Hiện tượng.** Optimizer làm được những phép rút gọn rất thông minh, rồi bỏ lỡ phép tưởng như hiển nhiên.

```sql
explain (costs off) select o.id from orders o left join customer c on c.id=o.customer_id;
--  Seq Scan on orders o                      ← bỏ hẳn join (16.16)
explain (costs off) select o1.id from orders o1 join orders o2 on o1.id=o2.id
 where o2.status='PAID';
--  Hash Join ...                             ← 16.16 vẫn join; PG18+ có self-join elimination (chưa chạy)
explain (costs off) select o.id from orders o join customer c on c.id=o.customer_id;
--  Hash Join ...                             ← KHÔNG bỏ, dù FK + NOT NULL bảo đảm khớp đúng 1
```

**Cơ chế.** Câu 1: `c.id` là primary key nên mỗi đơn khớp tối đa một khách, left join không thêm không bớt hàng, và không cột nào của `c` được dùng. Câu 2: tự join theo khoá duy nhất; từ PostgreSQL 18 planner có thể gộp thành một lần quét [S8] (https://www.postgresql.org/docs/release/18.0/, chưa chạy ở đây), còn trên 16.16 kế hoạch vẫn là Hash Join. Câu 3: theo lý thuyết, foreign key + `NOT NULL` cũng đủ, nhưng planner trong lab này không áp dụng phép đó.

**Giới hạn không thể vượt.** Với conjunctive query, kiểm tra hai câu có tương đương không là **NP-complete** (qua định lý homomorphism của Chandra và Merlin, 1977) [S3]. Với toàn bộ đại số quan hệ (có phủ định), tương đương, bao hàm và rỗng đều **không quyết định được**, hệ quả của định lý Trakhtenbrot [S4]. Vậy nên optimizer chỉ áp dụng một tập luật hữu hạn; nó không "hiểu" câu truy vấn.

**Phát hiện và xử lý.** Đừng giả định: chạy `EXPLAIN` cho các cách viết khác nhau và so. Khai đủ `NOT NULL`, `UNIQUE`, `PRIMARY KEY` vì chúng là tiền đề để planner chứng minh được phép rút gọn (ràng buộc là thông tin cho optimizer, không chỉ là hàng rào dữ liệu). Sau mỗi lần nâng major version, so lại plan của các câu quan trọng.

### 4.6 Sắp thứ tự: thuộc tính của kết quả, không của bảng

**Hiện tượng.** `SELECT ... LIMIT 20` không `ORDER BY` "luôn đúng thứ tự" nhiều tháng, rồi đảo lộn sau khi bảng được cập nhật nhiều, chạy song song, hoặc đổi kế hoạch.

**Cơ chế.** Relation không có thứ tự; thứ tự quan sát được là **hiệu ứng phụ** của kiểu scan, kiểu join và thứ tự trên đĩa [S15] (ví dụ node `Gather` của truy vấn song song đọc hàng từ các worker theo thứ tự tuỳ tiện [S17]). Đây đúng là *ordering dependence* mà Codd muốn loại [S1].

**Xử lý.** Luôn `ORDER BY` khi thứ tự có ý nghĩa, và kết bằng một cột duy nhất (`ORDER BY created_at, id`) để phân trang không lặp hoặc sót. **Phát hiện** trong test: chạy với `set enable_seqscan=off` hoặc chèn dữ liệu xáo trộn xem test còn xanh không.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Relation nghĩa là quan hệ (foreign key) giữa các bảng"
> Không. *Relation* là chính bảng theo nghĩa toán học: một tập tuple. Liên kết giữa các bảng là foreign key.

> [!question]- "Viết subquery luôn chậm hơn join"
> PostgreSQL có thể biến subquery `EXISTS`/`IN` trong `WHERE` thành semi-join [S18] (lab 16.16: câu `EXISTS` ở mục 4.1 chạy bằng Hash Join sau khi HashAggregate khoá phía trong, hoặc Hash Semi Join sau `ANALYZE`). Hai cách còn **không tương đương** khi có trùng (mục 4.1), nên chọn theo nghĩa trước.

> [!question]- "Thứ tự viết JOIN quyết định thứ tự thực thi"
> Với inner join thì không (tới ngưỡng `join_collapse_limit`). Với outer join, ngoặc và thứ tự có thể đổi **nghĩa**.

> [!question]- "`DISTINCT` sửa được join bị nhân hàng"
> Nó che triệu chứng, có thể gộp nhầm hai thực thể khác nhau, và tốn thêm một bước khử trùng. `SUM(DISTINCT ...)` cũng không cứu được tổng bị nhân bội: lab với hai dòng hàng cùng giá 10 cho 10 thay vì 20.

> [!question]- "Database quan hệ không làm được cây/đồ thị"
> `WITH RECURSIVE` làm được bao đóng bắc cầu [S9]. Giới hạn nằm ở **đại số thuần**, và ở hiệu năng với đồ thị dày, không phải ở SQL hiện đại.

> [!question]- "Optimizer đủ tốt thì join nhiều bảng kiểu gì cũng ổn"
> Với join vòng trên dữ liệu lệch, mọi kế hoạch nhị phân đều có thể Ω(N²) [S2].

---

## 6. Tự kiểm tra

> [!question]- Câu 1. `R(a,b) = {(1,x),(1,y)}`, `S(a,b) = {(1,y)}`. So `π_a(R − S)` với `π_a(R) − π_a(S)`.
> `R − S = {(1,x)}` nên vế trái là `{1}`. Vế phải là `{1} − {1} = ∅`. Projection không phân phối qua hiệu.

> [!question]- Câu 2. `A LEFT JOIN B ON ... WHERE B.deleted = false`. Lỗi gì?
> Hàng của A không khớp B có `B.deleted` NULL nên bị `WHERE` loại: thành inner join. Đưa `B.deleted = false` vào `ON`.

> [!question]- Câu 3. Muốn "khách **không có** đơn PAID nào". Viết bằng phép toán nào?
> Anti-join: `customer ▷ σ_{status='PAID'}(orders)`, SQL là `NOT EXISTS (... AND o.status='PAID')`.

> [!question]- Câu 4. Kết quả `R ÷ S` khi `S` rỗng?
> Toàn bộ `π_X(R)`. Lưu ý: đó là các X **có mặt trong R**. Cách (A) ở mục 4.3 duyệt `application` nên còn trả cả đơn chưa có hàng nào trong `submitted`.

> [!question]- Câu 5. Vì sao khai `UNIQUE` có thể làm truy vấn nhanh hơn ngoài việc có thêm index?
> Nó cho planner biết mỗi khoá khớp tối đa một hàng: bỏ được left join thừa (lab), gộp self-join (PG18+ [S8]), ước lượng selectivity chính xác hơn (planner dùng thông tin unique) [S19].

> [!question]- Câu 6. Ba bảng join theo A–B, B–C (không có A–C). Có rơi vào bẫy mục 4.4 không?
> Đồ thị join là acyclic, nên về lý thuyết lọc semi-join trước giữ được trung gian không quá đầu ra. Kế hoạch nhị phân cụ thể vẫn có thể phình nếu chọn thứ tự xấu, nhưng **tồn tại** thứ tự và cách lọc tốt.

---

## 7. Checklist thực hành

- [ ] Mỗi bảng có candidate key **nghiệp vụ** được khai bằng ràng buộc, không chỉ surrogate `id`.
- [ ] Lọc theo tồn tại dùng `EXISTS`/`NOT EXISTS`, không dùng join rồi `DISTINCT`.
- [ ] Mọi `LEFT JOIN`: điều kiện của bảng bên phải nằm ở `ON`, trừ khi cố ý thu hẹp.
- [ ] Aggregate trên hai nhánh một-nhiều được tính riêng từng nhánh.
- [ ] Câu "cho mọi" đã quyết định hành vi khi tập bắt buộc rỗng, và có test cho nó.
- [ ] Mọi kết quả phân trang có `ORDER BY` kết thúc bằng khoá duy nhất.
- [ ] Join có chu trình: đã đo `actual rows` trung gian với dữ liệu lệch.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Bản đồ các họ database: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## 📚 Tài liệu dẫn chứng

Mọi URL dưới đây đã được mở để đối chiếu ngày 2026-12-24.

| Mã | Khẳng định trong bài | Nguồn (URL) |
|---|---|---|
| S1 | E. F. Codd 1970: định nghĩa relation, primary/foreign key; phụ thuộc ordering, indexing, access path | https://www.engineering.upenn.edu/~zives/03f/cis550/codd.pdf |
| S2 | Ngo, Ré, Rudra: cận AGM; mọi kế hoạch từng cặp có thể Ω(N²); thuật toán O(N^1.5); Yannakakis cho truy vấn acyclic | https://arxiv.org/pdf/1310.3314 |
| S3 | Định lý homomorphism (Chandra, Merlin); CQ containment NP-complete | https://pages.cs.wisc.edu/~paris/lecture-notes/lecture2.pdf |
| S4 | Tương đương, bao hàm, rỗng của truy vấn first-order không quyết định được; data và combined complexity | https://iccl.inf.tu-dresden.de/w/images/1/12/DBT2016-Lecture-07.pdf |
| S5 | Ràng buộc thứ tự outer join; `join_collapse_limit = 1`; GEQO | https://www.postgresql.org/docs/19/explicit-joins.html |
| S6 | Mặc định `from_collapse_limit`, `join_collapse_limit`, `geqo_threshold` (lab 16.16 cũng cho 8, 8, 12) | https://www.postgresql.org/docs/19/runtime-config-query.html |
| S7 | PostgreSQL 19: ngày phát hành, `NOT IN` và `LEFT JOIN` thành anti-join (chưa chạy) | https://www.postgresql.org/docs/19/release-19.html |
| S8 | PostgreSQL 18: self-join elimination (chưa chạy) | https://www.postgresql.org/docs/release/18.0/ |
| S9 | Đánh giá lặp của `WITH RECURSIVE`, `UNION`, `CYCLE` | https://www.postgresql.org/docs/19/queries-with.html |
| S10 | Số cây join left-deep và bushy (TU München) | https://db.cit.tum.de/teaching/ws1819/queryopt/slides/chapter3.pdf |
| S11 | Join là cây các bước hai đầu vào; planner ưu tiên cặp có mệnh đề join | https://www.postgresql.org/docs/current/planner-optimizer.html |
| S12 | Định lý Codd (slide TU Wien) | https://dbai.tuwien.ac.at/staff/mlanzing/dbt/dbt_3.pdf |
| S13 | First-order không diễn đạt được bao đóng bắc cầu (Libkin) | https://homepages.inf.ed.ac.uk/libkin/papers/dbpl95b.pdf |
| S14 | Thuật toán Yannakakis | https://pages.cs.wisc.edu/~paris/lecture-notes/lecture4.pdf |
| S15 | Không `ORDER BY` thì thứ tự không được bảo đảm | https://www.postgresql.org/docs/19/queries-order.html |
| S16 | Superkey, candidate key (slide CS480, UIC) | https://www.cs.uic.edu/~bglavic/cs480/2025-spring/pdfs/slides/ch06-db-design-handout.pdf |
| S17 | `Gather` không giữ thứ tự (mã nguồn tài liệu, REL_19) | https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/parallel.sgml |
| S18 | Chuyển `IN`/`EXISTS` thành join (mã nguồn REL_19) | https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/optimizer/plan/subselect.c |
| S19 | Ước lượng selectivity dùng thông tin unique (mã nguồn REL_16) | https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/adt/selfuncs.c |
| Lab | Mọi kết quả SQL, kế hoạch, thời gian | Tự chạy trên PostgreSQL 16.16 (gói Ubuntu), 2026-12-24 |
| ◇ | Các chỗ đánh dấu ◇ trong bài | Kiến thức nền hoặc khuyến nghị, chưa đối chiếu nguồn |

> Quy ước nguồn: đoạn không gắn mã [S#] là kết quả quan sát trong lab (dòng Lab), ví dụ minh hoạ, ẩn dụ, hoặc suy luận trực tiếp từ các mục đã dẫn; khẳng định nền chưa đối chiếu được đánh dấu ◇.

> Lưu ý trung thực: (1) Lab chạy trên PostgreSQL 16.16 của Ubuntu, không phải phiên bản mới nhất; hành vi riêng của 18 và 19 chưa được chạy. (2) Thời gian chạy chỉ để so tương đối. (3) Bảng số lượng cây join là số tính từ công thức. (4) Phần "Xử lý", checklist và tự kiểm tra là khuyến nghị suy ra từ cơ chế, không phải khẳng định có nguồn riêng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema|F-11 Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia|F-02 Thứ tự xử lý logic của SQL, NULL và các bẫy ngữ nghĩa]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema|F-11 Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF|F-04 Chuẩn hoá: từ phụ thuộc hàm tới BCNF]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
