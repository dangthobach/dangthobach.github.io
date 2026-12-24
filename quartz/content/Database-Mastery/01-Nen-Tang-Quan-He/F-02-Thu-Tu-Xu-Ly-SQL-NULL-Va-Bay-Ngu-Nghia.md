---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, sql, null, three-valued-logic, query-semantics, foundations, learning]
aliases: [Thứ tự xử lý logic SQL, NULL và logic ba trị, NOT IN NULL, SQL semantics traps]
---

# F-02 — Thứ tự xử lý logic của SQL, NULL và các bẫy ngữ nghĩa

> **Bài này dành cho ai?** Bạn viết SQL thành thạo, nhưng thỉnh thoảng vẫn gặp câu chạy không lỗi mà kết quả sai: thiếu hàng, thừa hàng, tổng lệch, hoặc nhanh ở máy này và treo ở máy khác.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Nên đọc trước [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `WHERE` không thấy alias khai trong `SELECT`, còn `ORDER BY` thì thấy?
> 2. Thứ tự logic có phải thứ tự máy thực thi không?
> 3. Vì sao `id NOT IN (2, NULL)` không trả hàng nào?
> 4. `UNIQUE` và `CHECK` đối xử với NULL ra sao?
> 5. `sum()` của không hàng nào bằng bao nhiêu?
> 6. Vì sao `CASE` không chắn được lỗi chia cho 0 trong mọi trường hợp?

> [!summary] TL;DR (7 dòng)
> 1. Một `SELECT` được **định nghĩa** bằng chuỗi: WITH → FROM → WHERE → GROUP BY/HAVING → SELECT → DISTINCT → set op → ORDER BY → LIMIT → khoá hàng.
> 2. Đó là đặc tả kết quả. Planner được chạy theo thứ tự khác.
> 3. NULL nghĩa là "không biết"; phép so sánh với nó cho **UNKNOWN**.
> 4. `WHERE`, `HAVING`, `ON` chỉ giữ TRUE; `CHECK` chỉ chặn FALSE. Cùng một UNKNOWN, hai số phận.
> 5. `NOT IN` với một NULL trong danh sách không bao giờ TRUE; `NOT EXISTS` không dính.
> 6. Aggregate bỏ qua NULL (trừ `count(*)`, `array_agg`…); không có hàng thì aggregate thông dụng trả NULL, riêng `count` trả 0.
> 7. Thứ tự đánh giá biểu thức **không được bảo đảm**.

---

## 0. Ẩn dụ: đề thi và cách làm bài

Đề bài nói: "lấy danh sách lớp, bỏ người vắng, nhóm theo tổ, tính điểm trung bình, xếp hạng, lấy ba tổ đầu". Đó là **định nghĩa** đáp án. Người làm bài giỏi có thể cộng điểm ngay khi đọc từng phiếu, hoặc dừng sớm khi đã chắc ba tổ đầu, miễn đáp án trùng với làm tuần tự. SQL cũng vậy. Còn NULL là ô điểm **để trống**: không phải 0, cũng không phải "bằng ô trống khác".

---

## 1. Thứ tự xử lý logic

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Mô tả dựa trên tài liệu PostgreSQL 19 (GA 2026-11-19). Lab chạy trên **PostgreSQL 16.16**, gói chính thức của bản phân phối (`postgresql-16` 16.16-0ubuntu0.24.04.1, kho Ubuntu), máy 2 vCPU. **Chưa chạy** (PostgreSQL 19, không truy cập được kho PGDG): biến `NOT IN` thành anti-join khi không có NULL, và đơn giản hoá `IS [NOT] DISTINCT FROM` trên đầu vào không NULL [S7] (https://www.postgresql.org/docs/19/release-19.html).

Tài liệu `SELECT` mô tả trình tự chung [S1]:

![[Database-Mastery/assets/dbm-f-02-thu-tu-logic.svg]]

Các bước theo [S1]:

| Bước | Làm gì | Hệ quả hay gặp |
|---|---|---|
| 1. `WITH` | Tính các CTE | |
| 2. `FROM` | Tạo tập hàng nguồn, gồm join | `ON` thuộc bước này |
| 3. `WHERE` | Lọc hàng | Không dùng alias, aggregate, window |
| 4. `GROUP BY`, `HAVING` | Gom nhóm, lọc nhóm | `HAVING` không dùng alias đầu ra |
| 5. `SELECT` | Tính biểu thức đầu ra | Alias sinh ở đây |
| 6. `DISTINCT [ON]` | Khử trùng | |
| 7. `UNION`/`INTERSECT`/`EXCEPT` | Ghép kết quả | |
| 8. `ORDER BY` | Sắp | Được dùng tên cột đầu ra |
| 9. `LIMIT`/`OFFSET` | Cắt | |
| 10. `FOR UPDATE`… | Khoá hàng | |

### 1.1 Quy tắc tên

- Tên cột đầu ra dùng được trong `ORDER BY` và `GROUP BY`, **không** dùng được trong `WHERE`/`HAVING` [S1].
- Khi một tên trùng cả cột đầu ra lẫn cột đầu vào: `ORDER BY` chọn **đầu ra**, `GROUP BY` chọn **đầu vào** [S1]. Đây là nguồn lỗi thầm lặng khi viết `select lower(email) as email ... group by email`.
- Trong `ORDER BY`, alias phải đứng một mình: `order by d+1` báo `column "d" does not exist` [S9] (đã kiểm trên 16.16).

Window function được tính sau lọc và gom nhóm, nên `where row_number() over (...) = 1` bị từ chối (`window functions are not allowed in WHERE`, lab). Bọc nó trong subquery.

### 1.2 `DISTINCT ON`

Cú pháp riêng của PostgreSQL: giữ hàng đầu tiên của mỗi nhóm. Biểu thức trong `DISTINCT ON` phải khớp phần trái cùng của `ORDER BY`; không có `ORDER BY` thích hợp thì hàng được giữ là **không xác định** [S1].

```sql
select distinct on (location) location, time, report
  from weather_reports
 order by location, time desc;   -- báo cáo mới nhất mỗi nơi
```

---

## 2. NULL và logic ba trị

### 2.1 Bảng chân trị

Bảng theo [S3].

So sánh thông thường (`=`, `<>`, `<`…) cho NULL khi một vế là NULL; vì thế `x = NULL` không bao giờ đúng, phải dùng `IS NULL` [S2].

| a | b | a AND b | a OR b |
|---|---|---|---|
| TRUE | NULL | NULL | TRUE |
| FALSE | NULL | FALSE | NULL |
| NULL | NULL | NULL | NULL |

`NOT NULL` vẫn là NULL [S3]. Mẹo nhớ ◇: coi NULL là "chưa biết đúng hay sai"; nếu kết quả không phụ thuộc vào điều chưa biết thì có đáp án (`FALSE AND ?` = FALSE).

### 2.2 So sánh coi NULL như một giá trị

`IS DISTINCT FROM` và `IS NOT DISTINCT FROM` luôn trả TRUE/FALSE: `NULL IS NOT DISTINCT FROM NULL` là TRUE [S2]. Dùng khi đồng bộ dữ liệu: `WHERE (a.col1, a.col2) IS DISTINCT FROM (b.col1, b.col2)` phát hiện hàng thay đổi kể cả khi có NULL.

`IS NULL` trên **row** có bẫy riêng: đúng khi mọi field đều NULL; `IS NOT NULL` đúng khi mọi field đều khác NULL. Chúng **không phải phủ định của nhau** [S2]:

```sql
select row(1,null) is null, row(1,null) is not null, row(null,null) is null;
--        f                        f                          t
```

### 2.3 Cùng một UNKNOWN, mỗi nơi xử một kiểu

| Ngữ cảnh | UNKNOWN được coi là | Nguồn |
|---|---|---|
| `WHERE`, `HAVING`, `ON` | Loại | [S2] |
| `CHECK` | **Cho qua** (đạt nếu TRUE hoặc NULL) | [S8] |
| `UNIQUE` mặc định | Hai NULL **không** trùng nhau; `NULLS NOT DISTINCT` để coi là trùng | [S8] |
| `GROUP BY`, `DISTINCT` | Các NULL gộp **một nhóm** | lab mục 3.3 |
| `ORDER BY` | NULL lớn hơn mọi giá trị: `ASC` → `NULLS LAST`, `DESC` → `NULLS FIRST` | [S9] |

---

## 3. Aggregate và nhóm

### 3.1 Bỏ qua NULL

Hầu hết aggregate bỏ qua đầu vào NULL. Ngoại lệ: `count(*)` đếm mọi hàng; `array_agg`, `json_agg` giữ NULL [S5].

```sql
create table t(v int); insert into t values (10),(null),(20);
select count(*),count(v),sum(v),avg(v), sum(v)::numeric/count(*) from t;
--        3        2      30     15            10
```

`avg(v)` là `sum/count(v)` [S5], không phải `sum/count(*)`. Nếu "thiếu" nghĩa là 0 thì phải `avg(coalesce(v,0))`: đây là quyết định nghiệp vụ.

### 3.2 Tập rỗng

Ngoài `count` (trả 0), các aggregate thông dụng (general-purpose) trên không hàng trả **NULL**, kể cả `sum` và `array_agg` [S5]. Không phải *mọi* aggregate: trên 16.16, `regr_count` trả 0 và `rank(1) within group (...)` trả 1. `coalesce(sum(amount),0)` là thói quen đúng khi cộng tiền.

Tinh tế hơn: `select count(*) from t where false` trả **một hàng** chứa 0; thêm `group by v` thì trả **không hàng nào** (lab). Mã ứng dụng đọc "hàng đầu tiên" sẽ vỡ ở trường hợp sau.

### 3.3 `FILTER`, `GROUP BY` và phân hoạch

```sql
select count(*) total,
       count(*) filter (where v>15)               p,
       count(*) filter (where not v>15)           not_p,
       count(*) filter (where (v>15) is not true) not_true
  from t;                        -- 3, 1, 1, 2
```

`p + not_p ≠ total` vì hàng NULL không thuộc bên nào. Muốn phân hoạch đủ, phủ định phải là `IS NOT TRUE`. Cùng lý do, "tách một bảng thành hai file theo điều kiện và điều kiện ngược" sẽ **đánh rơi** hàng NULL.

`select v,count(*) from t group by v` sau khi chèn thêm một NULL cho nhóm NULL có `count = 2`.

---

## 4. Những vấn đề hóc búa

Lab trong mục này **đã chạy thật** ngày 2026-12-24 trên PostgreSQL 16.16.

### 4.1 `NOT IN` và một NULL

**Hiện tượng.**

```sql
create table users(id int primary key, name text);
create table blocked(user_id int);
insert into users values (1,'An'),(2,'Binh'),(3,'Chi');
insert into blocked values (2),(null);

select * from users where id not in (select user_id from blocked);  -- 0 hàng
select * from users u where not exists
  (select 1 from blocked b where b.user_id=u.id);                  -- An, Chi
```

**Cơ chế.** `NOT IN` tương đương `<> ALL`: không có phần tử bằng nhưng có NULL thì kết quả là NULL, không phải TRUE [S4].

![[Database-Mastery/assets/dbm-f-02-not-in-null.svg]]

**Điều kiện biên.** Subquery rỗng: `NOT IN` là TRUE kể cả khi vế trái NULL, `IN` là FALSE [S4]. Với vế trái NULL và subquery không rỗng, `NOT IN` cho NULL (hàng bị loại), còn `NOT EXISTS` **giữ** hàng đó. Vậy hai cách **không** thay thế nhau một cách máy móc.

**Phát hiện.** ◇ `select count(*) from blocked where user_id is null`; rà code tìm `NOT IN (select`.

**Xử lý.** Ưu tiên `NOT EXISTS`; khai cột khoá `NOT NULL`. Nếu danh sách đến từ ứng dụng (`not (id = any(?))`), lọc phần tử null trước khi bind.

### 4.2 `NOT IN` còn là bẫy hiệu năng

**Hiện tượng.** Một câu chạy vài chục mili-giây bỗng chạy hơn một phút khi tập trong không còn vừa bộ nhớ.

```sql
create table u(id int not null primary key); create table b(user_id int not null);
insert into u select generate_series(1,200000);
insert into b select generate_series(1,200000,2);  analyze u,b;
set max_parallel_workers_per_gather=0;
set work_mem='64kB';
select count(*) from u where id not in (select user_id from b where user_id<=20000);
```

**Cơ chế.** Trên 16.16, `NOT IN (subquery)` không thành join mà thành *SubPlan*: nếu planner ước lượng bảng băm vừa bộ nhớ thì dùng *hashed SubPlan* (chạy một lần, mỗi hàng ngoài tra hash) [S12]; không vừa thì mỗi hàng ngoài **quét lại** tập trong (đã materialize), chi phí O(N·M). Theo release notes, PostgreSQL 19 biến được `NOT IN` thành anti-join khi không có NULL [S7] (https://www.postgresql.org/docs/19/release-19.html); **chưa chạy**.

Quan sát trên 16.16 (`max_parallel_workers_per_gather=0`):

| Câu, cấu hình | Kế hoạch | Thời gian |
|---|---|---|
| `NOT IN`, `work_mem=4MB`, tập trong 100 000 | `hashed SubPlan` | 36 – 46 ms |
| `NOT IN`, `work_mem=64kB`, tập trong 10 000 | `SubPlan` + `Materialize` | **66 – 68 s** |
| `NOT EXISTS`, `work_mem=64kB`, tập trong 10 000 | `Hash Anti Join` | 21 – 32 ms |

![[Database-Mastery/assets/dbm-f-02-not-in-ke-hoach.svg]]

**Giới hạn còn lại.** Trên 16.16, khai `NOT NULL` hay thêm `where user_id is not null` **không** đổi được kế hoạch của `NOT IN` (đã kiểm: vẫn là SubPlan). Theo mã nguồn PostgreSQL 19 (chưa chạy) [S18], chỉ chuyển thành anti-join khi planner chứng minh được **cả hai vế** không NULL: vế ngoài dựa trên ràng buộc (`NOT NULL`), không xét điều kiện `IS NOT NULL` trong `WHERE`; cột của subquery thì ràng buộc hoặc điều kiện `IS NOT NULL` trong subquery đều được. Con số 64kB là để tái hiện; trên production ngưỡng phụ thuộc `work_mem` và kích thước tập.

**Phát hiện.** `EXPLAIN` thấy `SubPlan` (không có chữ `hashed`) nằm trong `Filter` của một bảng lớn. **Xử lý:** viết `NOT EXISTS`, không dựa vào tăng `work_mem`.

### 4.3 Thứ tự đánh giá không được bảo đảm

**Hiện tượng.** `where x > 0 and y/x > 1.5` thỉnh thoảng vẫn ném `division by zero`, hoặc đổi phiên bản thì bắt đầu ném.

**Cơ chế.** `AND`/`OR` không bảo đảm đánh giá trái sang phải [S3]; thứ tự đánh giá biểu thức con nói chung không xác định [S6]. `CASE` là cách ép thứ tự tốt hơn, nhưng có hai lỗ hổng [S6]:

1. Biểu thức **hằng** có thể được gập lúc lập kế hoạch: `case when v>0 then v else 1/0 end` ném lỗi dù mọi `v` đều dương (đã tái hiện trên 16.16).
2. **Aggregate** được tính trước khi `CASE` xét: `case when min(n)>0 then avg(x/n) end` vẫn có thể chia cho 0 (đã tái hiện trên 16.16).

**Xử lý.** ◇ Dùng `x / nullif(n,0)`; lọc hàng xấu bằng `WHERE` hoặc `FILTER` **trước** aggregate; `CHECK` dữ liệu ngay từ lúc ghi.

**Phát hiện.** ◇ Test với dữ liệu biên (0, NULL, chuỗi không ép kiểu được), không chỉ với dữ liệu đẹp.

### 4.4 Side effect làm lộ thứ tự vật lý

**Hiện tượng.** Theo thứ tự logic, `SELECT` (bước 5) chạy trước `ORDER BY` và `LIMIT`. Vậy câu dưới có "tiêu" 100 số không?

```sql
create sequence s;
select nextval('s') n, g from generate_series(1,100) g order by g desc limit 2;
select last_value from s;
```

Kết quả trên 16.16: `(1,100)`, `(2,99)`, `last_value = 2`. PostgreSQL hoãn gọi `nextval` đến sau khi sắp và cắt; tài liệu cũng nêu biểu thức đầu ra không tham gia `DISTINCT`/`ORDER BY`/`GROUP BY` được tính sau `ORDER BY` và `LIMIT` [S1].

**Bài học.** Thứ tự logic là hợp đồng về **kết quả** của biểu thức thuần. Với hàm có side effect (gửi thông báo, cấp số, khoá advisory), số lần và thứ tự gọi phụ thuộc kế hoạch. `select pg_advisory_lock(id) from jobs limit 10` là ví dụ nguy hiểm cùng loại [S13]: `LIMIT` không bảo đảm được áp trước khi hàm khoá chạy. Muốn chắc chắn, giới hạn hàng trong subquery trước rồi mới gọi hàm ở tầng ngoài [S13].

### 4.5 `ORDER BY ... FOR UPDATE` và kết quả sai thứ tự

**Hiện tượng.** Ở `READ COMMITTED`, câu có cả `ORDER BY` và `FOR UPDATE` trả hàng **không đúng thứ tự**.

**Cơ chế.** Sắp xếp (bước 8) diễn ra trước khi khoá (bước 10). Nếu phải chờ khoá, giao dịch kia đã đổi giá trị cột sắp xếp, câu lệnh nhận phiên bản mới của hàng nhưng vị trí vẫn theo giá trị cũ [S1].

**Cách vòng và giới hạn.** `select * from (select * from t for update) ss order by c;` cho thứ tự đúng nhưng **khoá mọi hàng**, chậm hơn nhiều. Ở `REPEATABLE READ`/`SERIALIZABLE`, tình huống này thành lỗi serialization `40001` [S1].

**Trong thực tế.** ◇ Đừng sắp theo cột mà giao dịch khác hay sửa; hoặc chấp nhận và sắp lại ở ứng dụng; hoặc khoá theo khoá bất biến (`ORDER BY id`) để tránh deadlock. Lab hai phiên trên 16.16: phiên 1 `update o set c=10 where id=1` và giữ giao dịch; phiên 2 `select * from o order by c for update` (dữ liệu `c` = 1, 2, 3).

| Phiên 2 | Kết quả |
|---|---|
| `read committed` | `1\|10`, `2\|2`, `3\|3`: sai thứ tự |
| `repeatable read` | `ERROR: could not serialize access due to concurrent update` |

### 4.6 `LIMIT` không `ORDER BY` và phân trang

`LIMIT` không `ORDER BY` trả một tập con **không đoán được**, và các `OFFSET` khác nhau có thể không nhất quán [S1]. Ngay cả có `ORDER BY created_at`, nếu nhiều hàng cùng `created_at` thì ranh giới trang vẫn trôi. Sắp theo khoá duy nhất [S1], và ưu tiên keyset pagination [S10]:

```sql
select * from orders
 where (created_at, id) < ($1, $2)
 order by created_at desc, id desc
 limit 20;
```

Khi có index khớp thứ tự sắp, keyset giữ chi phí theo cỡ trang, trong khi hàng bị `OFFSET n` bỏ qua vẫn phải được tính trong server [S14][S10] (lab 16.16, 200 000 hàng: `OFFSET 100000 LIMIT 20` đọc 100 020 entry index, keyset đọc 20). Nếu cột nullable, so sánh bộ `(a,b) < (x,y)` cho NULL khi NULL rơi vào cặp quyết định kết quả [S15], và hàng đó bị loại: khai `NOT NULL` cho cột phân trang.

---

## 5. Hiểu lầm thường gặp

Cơ sở: các mục 2–4 và nguồn ở bảng cuối bài.

> [!question]- "NULL bằng NULL"
> `NULL = NULL` cho NULL. Muốn coi bằng nhau dùng `IS NOT DISTINCT FROM`.

> [!question]- "`x <> 'A'` lấy mọi hàng khác 'A'"
> Không lấy hàng `x IS NULL`. Cần `x IS DISTINCT FROM 'A'`.

> [!question]- "`CHECK (amount > 0)` bảo đảm amount dương"
> NULL lọt qua [S8]. Thêm `NOT NULL`.

> [!question]- "`UNIQUE (email, deleted_at)` chặn trùng email chưa xoá"
> Hàng chưa xoá có `deleted_at` NULL, mà các NULL không trùng nhau [S8]. Dùng `NULLS NOT DISTINCT` hoặc partial unique index `... (email) where deleted_at is null`.

> [!question]- "`coalesce(col,'') = ''` là cách xử lý NULL vô hại"
> Nó gộp "rỗng" với "không biết", và trong lab 16.16, điều kiện `coalesce(c,'')='v5'` trên cột có index thường không tạo được `Index Cond` (chỉ còn `Filter`), trong khi `c='v5'` thì có.

> [!question]- "CTE luôn chạy trước và một lần"
> Từ PostgreSQL 12, CTE không đệ quy, không side effect, được tham chiếu một lần thì mặc định được gộp vào câu ngoài; `MATERIALIZED` để ép tách [S16][S17].

---

## 6. Tự kiểm tra

> [!question]- Câu 1. `select 1 in (1,null), 1 not in (2,null);`
> `t`, `NULL`. `IN` tìm thấy một phần tử bằng là đủ; `NOT IN` cần chắc chắn khác **mọi** phần tử.

> [!question]- Câu 2. Bảng rỗng: `select coalesce(sum(a),0), count(*) from t;` và thêm `group by b`?
> Câu đầu một hàng `0, 0`. Có `group by` thì không hàng nào.

> [!question]- Câu 3. `left join o ... where o.id is null or o.status <> 'PAID'` diễn đạt "khách không có đơn PAID"?
> Sai: khách có một đơn PAID và một đơn NEW vẫn xuất hiện qua đơn NEW. Đúng là `NOT EXISTS (... o.status='PAID')`.

> [!question]- Câu 4. Vì sao `select dept as d, count(*) from e where d='IT' group by d` lỗi?
> `WHERE` chạy trước `SELECT`, chưa có `d`. Viết `where dept='IT'`.

> [!question]- Câu 5. `order by score desc limit 10` với `score` nullable trả gì đầu tiên?
> Các hàng NULL, vì `DESC` mặc định `NULLS FIRST`. Thêm `NULLS LAST` (và index khai cùng thứ tự nếu cần).

> [!question]- Câu 6. Trên PostgreSQL 19 (chưa chạy), điều kiện gì để `NOT IN` thành anti-join?
> Planner phải chứng minh cả biểu thức bên ngoài lẫn cột đầu ra của subquery không thể NULL [S18][S7] (đọc từ mã nguồn, chưa chạy trên 19).

---

## 7. Checklist thực hành

- [ ] Mọi cột khoá và cột dùng để lọc/phân trang khai `NOT NULL` trừ khi NULL có nghĩa rõ ràng.
- [ ] Không dùng `NOT IN (subquery)`; dùng `NOT EXISTS`.
- [ ] Tổng tiền có `coalesce`; trung bình đã quyết định NULL tính hay không.
- [ ] Tách dữ liệu hai nhánh dùng `IS TRUE` / `IS NOT TRUE`.
- [ ] Phép chia có `nullif`; không trông vào thứ tự `AND`.
- [ ] Không gọi hàm có side effect trong `SELECT` của câu có `ORDER BY`/`LIMIT` mà dựa vào số lần gọi.
- [ ] `ORDER BY` kết thúc bằng khoá duy nhất, và nêu rõ `NULLS FIRST/LAST` khi cột nullable.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]]
- [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

Mọi URL dưới đây đã được mở để đối chiếu ngày 2026-12-24.

| Mã | Khẳng định trong bài | Nguồn (URL) |
|---|---|---|
| S1 | Trình tự xử lý `SELECT`; quy tắc tên; `DISTINCT ON`; biểu thức đầu ra tính sau `LIMIT`; `FOR UPDATE` với `ORDER BY`; `LIMIT` không `ORDER BY` | https://www.postgresql.org/docs/19/sql-select.html |
| S2 | So sánh với NULL; `IS DISTINCT FROM`; `IS NULL` trên row | https://www.postgresql.org/docs/19/functions-comparison.html |
| S3 | Bảng chân trị; thứ tự `AND`/`OR` không bảo đảm | https://www.postgresql.org/docs/19/functions-logical.html |
| S4 | `IN`, `NOT IN`, `ANY`, `ALL` với NULL và tập rỗng | https://www.postgresql.org/docs/19/functions-subquery.html |
| S5 | Aggregate với NULL và tập rỗng | https://www.postgresql.org/docs/19/functions-aggregate.html |
| S6 | Thứ tự đánh giá biểu thức, lỗ hổng của `CASE` | https://www.postgresql.org/docs/19/sql-expressions.html |
| S7 | PostgreSQL 19: `NOT IN` thành anti-join, `IS DISTINCT FROM` (chưa chạy) | https://www.postgresql.org/docs/19/release-19.html |
| S8 | `CHECK` cho NULL qua; `UNIQUE NULLS NOT DISTINCT` | https://www.postgresql.org/docs/19/ddl-constraints.html |
| S9 | Thứ tự NULL mặc định; tên cột đầu ra trong `ORDER BY` phải đứng một mình | https://www.postgresql.org/docs/19/queries-order.html |
| S10 | `OFFSET` phải đọc rồi bỏ; chèn dữ liệu làm trang lặp; đánh đổi của keyset | https://use-the-index-luke.com/no-offset |
| S11 | `WHERE` so với `CHECK` với UNKNOWN; tính năng F571 | https://modern-sql.com/concept/three-valued-logic |
| S12 | Hashed SubPlan cho `NOT IN` | https://www.postgresql.org/docs/19/using-explain.html |
| S13 | Cảnh báo advisory lock với `LIMIT` | https://www.postgresql.org/docs/19/explicit-locking.html |
| S14 | Hàng bị `OFFSET` bỏ qua vẫn được tính | https://www.postgresql.org/docs/19/queries-limit.html |
| S15 | So sánh row constructor có NULL | https://www.postgresql.org/docs/19/functions-comparisons.html |
| S16 | Gộp CTE, `MATERIALIZED` | https://www.postgresql.org/docs/19/queries-with.html |
| S17 | CTE được inline từ PostgreSQL 12 | https://www.postgresql.org/docs/release/12.0/ |
| S18 | Điều kiện chuyển `NOT IN` thành anti-join (mã nguồn REL_19; chưa chạy) | https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/optimizer/plan/subselect.c |
| Lab | Mọi kết quả SQL, thời gian, kế hoạch | Tự chạy trên PostgreSQL 16.16 (gói Ubuntu), 2026-12-24 |
| ◇ | Các chỗ đánh dấu ◇ trong bài | Kiến thức nền hoặc khuyến nghị, chưa đối chiếu nguồn |

> Quy ước nguồn: đoạn không gắn mã [S#] là kết quả quan sát trong lab (dòng Lab), ví dụ minh hoạ, ẩn dụ, hoặc suy luận trực tiếp từ các mục đã dẫn; khẳng định nền chưa đối chiếu được đánh dấu ◇.

> Lưu ý trung thực: (1) Thời gian đo ít lần trên sandbox, dùng để so bậc độ lớn. (2) Hành vi riêng của PostgreSQL 19 chưa được chạy. (3) Bài mô tả PostgreSQL; MySQL, Oracle, SQL Server có thể khác ở thứ tự NULL, chuỗi rỗng và quy tắc tên ◇, không được bàn ở đây. (4) Phần xử lý, checklist và tự kiểm tra là khuyến nghị suy ra từ cơ chế.

Ghi chú thêm [S11]: `IS [NOT] TRUE/FALSE` thuộc tính năng tuỳ chọn F571, không phải database nào cũng có; cách viết khả chuyển cho `(<điều kiện>) IS NOT TRUE` là `CASE WHEN <điều kiện> THEN 0 ELSE 1 END = 1` (đã kiểm trên 16.16: cùng đếm được 2 hàng như mục 3.3).

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven|F-03 Ràng buộc toàn vẹn: database hay ứng dụng?]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
