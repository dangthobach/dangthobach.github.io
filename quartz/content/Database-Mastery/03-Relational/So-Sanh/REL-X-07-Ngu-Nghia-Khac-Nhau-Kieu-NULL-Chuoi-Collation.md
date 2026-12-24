---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, relational, postgresql, mysql, oracle, sqlserver, null, collation, implicit-conversion, comparison]
aliases: [Khác biệt ngữ nghĩa SQL, NULL bốn engine, Chuỗi rỗng Oracle, Collation so sánh, Implicit conversion]
---

# REL-X-07 — Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation

> **Bài này dành cho ai?** Bạn sắp viết SQL chạy trên nhiều engine, hoặc chuyển engine, và cần biết những chỗ **cùng một câu lệnh, không lỗi, nhưng kết quả khác**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Liên quan: [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `WHERE cot_chuoi = 12` vừa trả sai hàng vừa mất index trên MySQL?
> 2. Chuỗi rỗng là `NULL` ở đâu, và điều đó phá những gì?
> 3. `'a' = 'a '` đúng hay sai?
> 4. Engine nào coi `'ABC' = 'abc'`?
> 5. Unique index cho bao nhiêu `NULL`?
> 6. Vì sao câu `SELECT` chạy được mà `UPDATE` cùng `WHERE` lại lỗi?

> [!summary] TL;DR
> 1. Khác biệt nguy hiểm là khác biệt **không sinh lỗi**.
> 2. MySQL ép kiểu dễ dãi nhất; PostgreSQL từ chối sớm nhất.
> 3. Oracle coi chuỗi độ dài 0 là `NULL`.
> 4. Thứ tự `NULL` mặc định chia đôi: PostgreSQL/Oracle xếp cuối, MySQL/SQL Server xếp đầu (khi `ASC`).
> 5. So sánh chuỗi phụ thuộc **collation**, gồm cả chuyện khoảng trắng đuôi.
> 6. Ràng buộc unique và `NOT IN` đổi nghĩa theo cách `NULL` được xử lý.

---

## 0. Ẩn dụ: bốn người soát vé

Vé ghi "012". Một người đòi vé phải đúng kiểu mới xem. Một người tự đọc "012" là số 12 rồi cho vào. Hai người còn lại cũng quy về số, nhưng gặp vé ghi "12abc" thì dừng cả hàng. Không ai nói trước mình thuộc loại nào.

## 1. Phạm vi và ký hiệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab: **PostgreSQL 16.16** (locale `C.UTF-8`) và **MySQL 8.0.46** (`sql_mode` mặc định gồm `STRICT_TRANS_TABLES`, `ONLY_FULL_GROUP_BY`; collation database `utf8mb4_0900_ai_ci`). Oracle và SQL Server **không chạy được**.

Ký hiệu: `[Đ]` đo; `[TL]` tài liệu chính thức; `◇` kiến thức nền chưa đối chiếu, **phải tự kiểm** trước khi dựa vào.

---

## 2. Ép kiểu ngầm

![[Database-Mastery/assets/dbm-rel-x-07-01-so-chuoi-voi-so.svg]]

| Biểu thức | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| `'1' = 1` | true `[Đ]` | 1 `[Đ]` | true ◇ | true ◇ |
| `'abc' = 0` | lỗi `invalid input syntax` `[Đ]` | **1**, kèm warning 1292 `[Đ]` | lỗi ◇ | lỗi ◇ |
| `cot_varchar = 12` | lỗi `operator does not exist` `[Đ]` | đổi cột sang số `[Đ]` | đổi cột sang số `[TL]` [O2] | đổi cột sang `int` `[TL]` [M3] |

PostgreSQL chấp nhận `'1' = 1` vì `'1'` là literal **chưa có kiểu**, được suy ra là integer; còn cột `varchar` đã có kiểu nên không có toán tử nào khớp.

Lab MySQL, cột `k VARCHAR` có index, ba hàng `'12'`, `'12abc'`, `'012'`:

```sql
SELECT k FROM tt WHERE k = 12;   -- trả CẢ BA hàng, 1 warning
EXPLAIN ...                      -- type=ALL, key=NULL dù có index trên k
UPDATE tt SET n=9 WHERE k = 12;  -- ERROR 1292, không hàng nào đổi
```

Cùng điều kiện, `SELECT` chạy còn `UPDATE` lỗi vì strict mode nâng cảnh báo chuyển đổi thành lỗi cho câu ghi `[Đ]`. Một quy trình "chạy `SELECT` kiểm tra trước, rồi `UPDATE`" vì thế cho cảm giác an toàn giả.

---

## 3. Chuỗi rỗng và NULL

| Biểu thức | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| `'' IS NULL` | false `[Đ]` | 0 `[Đ]` | **true** `[TL]` [O1] | false ◇ |
| nối chuỗi với `NULL` bằng toán tử | `'a' \|\| NULL` là NULL `[Đ]` | `\|\|` là **OR logic** theo mặc định `[Đ]` | ra `'a'` `[TL]` [O1] | `'a' + NULL` là NULL ◇ |
| `concat('a', NULL)` | `'a'` `[Đ]` | `NULL` `[Đ]` | `'a'` ◇ | `'a'` ◇ |

Ba điểm dễ vấp:

- MySQL: `SELECT 'a' || 'b'` trả **0** `[Đ]`, vì `||` là `OR` và hai chuỗi đều thành số 0. Chế độ `PIPES_AS_CONCAT` đổi hành vi ◇.
- `concat()` của PostgreSQL và MySQL trả **ngược nhau** với `NULL`.
- Oracle: tài liệu nói chuỗi độ dài 0 hiện được coi là `NULL`, đồng thời khuyên **không dựa vào** điều đó vì có thể đổi ([O1]). Hệ quả: cột `NOT NULL` từ chối chuỗi rỗng; `WHERE col = ''` không bao giờ đúng.

---

## 4. NULL: thứ tự, unique, NOT IN

![[Database-Mastery/assets/dbm-rel-x-07-02-null.svg]]

| Hành vi | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| `ORDER BY v ASC` | NULL cuối `[Đ]` | NULL đầu `[Đ]` | NULL cuối ◇ | NULL đầu `[TL]` [M2] |
| Unique một cột, hai hàng `NULL` | được `[Đ]` | được `[Đ]` | được ◇ | **chỉ một** `[TL]` [M1] |
| Unique `(a,b)`, hai hàng `(1,NULL)` | được `[Đ]` | được `[Đ]` | **bị chặn** ◇ | bị chặn ◇ |
| Cú pháp đổi hành vi | `NULLS FIRST/LAST`; `UNIQUE NULLS NOT DISTINCT` (15+) `[Đ]` | `ORDER BY v IS NULL, v` | `NULLS FIRST/LAST` ◇ | filtered unique index `WHERE a IS NOT NULL` `[TL]` [M1] |

`1 NOT IN (2, NULL)` cho `NULL` chứ không phải true `[Đ]` (PostgreSQL); đây là logic ba trị chuẩn nên các engine khác cũng vậy ◇. Riêng Oracle còn thêm cửa vào: một giá trị `''` trong danh sách cũng là `NULL`. Xem [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] nếu cần phần ảnh hưởng tới index.

Aggregate thì giống nhau ở hai engine đo được: với `{1, NULL, 5}`, `count(*)=3`, `count(v)=2`, `avg(v)=3` `[Đ]`.

---

## 5. Số, ngày và tràn

| Biểu thức | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| `7/2` | **3** `[Đ]` | **3.5000** (`7 DIV 2` mới là 3) `[Đ]` | 3.5 ◇ | 3 ◇ |
| `SELECT 1/0` | lỗi `[Đ]` | `NULL` + warning `[Đ]` | lỗi ◇ | lỗi ◇ |
| `INSERT ... VALUES (1/0)` | lỗi `[Đ]` | lỗi (strict) `[Đ]` | lỗi ◇ | lỗi ◇ |
| `2147483647 + 1` | lỗi `integer out of range` `[Đ]` | 2147483648 (tính bằng BIGINT) `[Đ]` | NUMBER, không tràn ◇ | lỗi tràn ◇ |
| `'abcd'` vào `VARCHAR(3)` | lỗi `[Đ]` | lỗi (strict) `[Đ]` | lỗi ◇ | lỗi ◇ |
| ngày `2026-02-30` | lỗi `[Đ]` | lỗi (strict) `[Đ]` | lỗi ◇ | lỗi ◇ |
| Kiểu `DATE` | chỉ ngày ◇ | chỉ ngày ◇ | **có cả giờ** `[TL]` [O2] | chỉ ngày ◇ |

`DATE` của Oracle là bẫy di chuyển kinh điển: `WHERE d = DATE '2026-03-01'` chỉ khớp đúng 00:00:00; ánh xạ sang `date` của PostgreSQL thì **mất phần giờ** khi nạp. Phải ánh xạ sang `timestamp(0)`.

Số thực: `0.1 + 0.2 = 0.3` đúng khi là literal thập phân và sai khi ép float, giống nhau ở PostgreSQL và MySQL `[Đ]`. Tiền tệ luôn dùng `numeric`/`decimal`.

Múi giờ: `timestamptz` của PostgreSQL lưu một thời điểm và **hiển thị theo `TimeZone` phiên**: cùng `10:00+00` hiện thành `17:00+07` sau `SET timezone` `[Đ]`. Các kiểu có cùng chữ "timestamp" ở engine khác có ngữ nghĩa khác (MySQL `TIMESTAMP` chuyển đổi theo phiên, `DATETIME` thì không ◇). Đừng ánh xạ theo tên kiểu.

---

## 6. Collation, hoa thường, khoảng trắng đuôi

| Biểu thức | PostgreSQL | MySQL 8 | Oracle | SQL Server |
|---|---|---|---|---|
| `'ABC' = 'abc'` | false `[Đ]` | **1** (`_ci`) `[Đ]` | false ◇ | true với collation CI mặc định phổ biến ◇ |
| `'a' = 'a '` (varchar) | false `[Đ]` | **0** với `0900_ai_ci`, **1** với `general_ci` `[Đ]` | false (non-padded) `[TL]` [O2] | **true** `[TL]` [M4] |
| `'a' = 'á'` | false `[Đ]` | **1** (`_ai`) `[Đ]` | false ◇ | tuỳ `_AS`/`_AI` ◇ |
| `'ab    '` vào `VARCHAR(3)` | cắt còn `'ab '`, im lặng `[Đ]` | cắt còn `'ab '`, warning `[Đ]` | lỗi `ORA-12899` (khoảng trắng đuôi tính vào độ dài `VARCHAR2`) `[TL]` [O2] | cắt khoảng trắng đuôi thành `'ab '`, im lặng (bỏ qua khoảng trắng đuôi khi kiểm vượt độ dài kể cả khi `ANSI_WARNINGS ON`) `[TL]` [M5] |

Trong MySQL, chuyện khoảng trắng đuôi **đổi theo collation**: collation `0900` không đệm (NO PAD), collation cũ đệm (PAD SPACE). Hai cột cùng bảng, khác collation, trả lời khác nhau cho cùng điều kiện; lab đo đúng vậy. Nâng cấp hoặc chuyển đổi collation vì thế có thể làm unique index phát sinh trùng.

`CHAR(n)` ở PostgreSQL bỏ qua khoảng trắng đệm khi so (`'a'::char(3) = 'a '::char(3)` là true, `length` là 1) `[Đ]`.

**Muốn không phân biệt hoa thường trên PostgreSQL** có thể dùng collation ICU không tất định:

```sql
CREATE COLLATION nd (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE TABLE ci(e text COLLATE nd UNIQUE);
```

Lab: `'user@x.io'` bị unique chặn sau `'User@x.io'`, so bằng khớp; nhưng `LIKE` **báo lỗi** `nondeterministic collations are not supported for LIKE` trên 16 `[Đ]`. Bản mới hơn có thể đã hỗ trợ ◇.

**Client charset cũng là một biến.** Trong lab, client `mysql` mặc định kết nối bằng `latin1` / `latin1_swedish_ci`, và `'a' = 'á'` gõ từ terminal UTF-8 trả 0; sau `SET NAMES utf8mb4` trả 1 `[Đ]`.

---

## 7. Định danh, GROUP BY, isolation

| Hành vi | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Tên không nháy | hạ thành chữ thường `[Đ]` | tên bảng phân biệt hoa thường trên Linux `[Đ]` | nâng thành chữ HOA ◇ | theo collation ◇ |
| `SELECT k, n … GROUP BY k` | lỗi `[Đ]` | lỗi khi có `ONLY_FULL_GROUP_BY` `[Đ]` | lỗi ◇ | lỗi ◇ |
| Isolation mặc định | read committed ◇ | **REPEATABLE READ** `[Đ]` | read committed ◇ | read committed ◇ |

`CREATE TABLE "Ab"` rồi `SELECT * FROM Ab` lỗi trên PostgreSQL vì tên tra cứu thành `ab` `[Đ]`. Isolation được mổ xẻ ở REL-X-01 và [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi]] nếu bạn cần lý thuyết.

---

## 8. Những vấn đề hóc búa

### 8.1 Tham số sai kiểu từ ứng dụng

**Hiện tượng.** Mã đơn hàng là `VARCHAR`, ứng dụng bind `long`. Trên MySQL truy vấn chậm dần và thỉnh thoảng trả thêm đơn lạ.

**Nguyên nhân.** So chuỗi với số được thực hiện trên số, nên mỗi giá trị cột phải chuyển đổi: B-tree xếp theo chuỗi không dùng được, và `'012'`, `'12abc'` đều bằng 12.

**Cách hệ thống xử lý và giới hạn.** Chỉ warning. PostgreSQL thì lỗi ngay, nên lỗi lộ lúc kiểm thử.

**Phát hiện.** `EXPLAIN` có `possible_keys` mà `key=NULL`; `SHOW WARNINGS`.

**Xử lý.** Bind đúng kiểu; không sửa bằng `CAST` phía cột.

> [!question]- Tự kiểm: chiều ngược lại, cột số so với chuỗi `'12'`, có mất index không?
> Không: hằng số được chuyển sang số một lần, cột giữ nguyên ◇.

### 8.2 "Trùng" tuỳ engine

**Hiện tượng.** Chuyển dữ liệu từ PostgreSQL sang MySQL, nạp unique `email` lỗi duplicate dù nguồn không trùng.

**Nguyên nhân.** `_ai_ci` coi `User@x.io`, `user@x.io`, `usér@x.io` là một.

**Giới hạn.** Chiều ngược lại còn tệ hơn: nạp thành công, nhưng ứng dụng đăng nhập bằng chữ thường không còn thấy tài khoản.

**Phát hiện.** Trước khi nạp, trên nguồn:

```sql
SELECT lower(email), count(*) FROM users GROUP BY 1 HAVING count(*) > 1;
```

Câu này chưa bắt được khác dấu; phải kiểm trên đích bằng chính collation đích.

**Xử lý.** Quyết định nghiệp vụ trước: định danh có phân biệt hoa thường không; rồi chọn collation cột (`utf8mb4_0900_as_cs` hoặc `_bin` ◇) hoặc expression index `lower()`.

> [!question]- Hiểu lầm: "Collation chỉ ảnh hưởng thứ tự sắp xếp"
> Nó quyết định cả bằng nhau, tức unique, join, `GROUP BY`, `DISTINCT`.

### 8.3 `NOT NULL` và chuỗi rỗng khi rời Oracle

**Hiện tượng.** Sau khi chuyển sang PostgreSQL, báo cáo "chưa có ghi chú" thiếu hàng.

**Nguyên nhân.** Oracle lưu `''` thành `NULL`; dữ liệu cũ sang đích là `NULL`, dữ liệu mới ứng dụng ghi `''` thì **không** là `NULL`. `IS NULL` chỉ bắt một nửa.

**Phát hiện.** `count(*) FILTER (WHERE col = '')` sau cutover.

**Xử lý.** Chọn một biểu diễn và ép bằng `CHECK (col <> '')`, hoặc chuẩn hoá `NULLIF(col,'')` ở tầng ghi.

> [!question]- Tự kiểm: ràng buộc `NOT NULL` trên Oracle có ngăn ứng dụng gửi `''` không?
> Có, vì `''` là `NULL`. Sang PostgreSQL ràng buộc đó không còn ngăn nữa.

### 8.4 Phân trang đổi thứ tự

**Hiện tượng.** Keyset pagination theo cột nullable bỏ sót hàng sau khi đổi engine.

**Nguyên nhân.** Vị trí `NULL` khác nhau, và `WHERE (c, id) > (?, ?)` không bao giờ đúng với `c IS NULL`.

**Xử lý.** Khai `NOT NULL` cho khoá phân trang; nếu không được thì viết `NULLS LAST` tường minh (hoặc `ORDER BY c IS NULL, c`) và xử lý nhánh `NULL` riêng. Xem [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination]].

> [!question]- Tự kiểm: thiếu `ORDER BY` thì thứ tự có giống giữa hai engine không?
> Không engine nào bảo đảm thứ tự.

### 8.5 Test trên engine khác engine chạy thật

**Hiện tượng.** Test trên H2 hoặc SQLite xanh, production lỗi hoặc sai.

**Nguyên nhân.** Mọi bảng ở trên là chỗ trình giả lập phải bắt chước, và "compatibility mode" không bắt chước đủ ◇.

**Xử lý.** Chạy test bằng đúng engine, đúng major version, đúng collation và `sql_mode`.

> [!question]- Hiểu lầm: "ORM che hết khác biệt"
> ORM sinh SQL theo dialect, nhưng so sánh và `NULL` được quyết định **trong database**.

---

## 9. Lab tự chạy

```sql
-- MySQL (chạy sau SET NAMES utf8mb4)
CREATE TABLE tt(k varchar(20) PRIMARY KEY, n int);
INSERT INTO tt VALUES ('12',1),('12abc',2),('012',3);
SELECT k FROM tt WHERE k = 12; SHOW WARNINGS;
UPDATE tt SET n = 9 WHERE k = 12;
SELECT 7/2, 'a' || 'b', concat('a', NULL), 'a' = 'a ', 'a' = 'á';

-- PostgreSQL
SELECT 7/2, concat('a', NULL), 'a' || NULL, 'a'::varchar = 'a '::varchar;
SELECT v FROM (VALUES (2),(NULL),(1)) t(v) ORDER BY v;
CREATE TABLE un(a int UNIQUE NULLS NOT DISTINCT);
INSERT INTO un VALUES (NULL), (NULL);   -- lỗi
```

## 10. Checklist khi chuyển engine

- [ ] Liệt kê mọi so sánh khác kiểu; bind đúng kiểu.
- [ ] Chọn collation theo quy tắc nghiệp vụ, kiểm trùng trên đích.
- [ ] Rà `''` và `NULL`.
- [ ] Rà `ORDER BY` trên cột nullable.
- [ ] Rà chia số nguyên, chia cho 0, `||`, `concat`.
- [ ] Ánh xạ `DATE`/`TIMESTAMP` theo ngữ nghĩa.
- [ ] Ghi rõ isolation level thay vì dựa mặc định.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Oracle: chuỗi rỗng là NULL, ngoại lệ phép nối | O1 |
| Oracle: `DATE` có giờ, so sánh non-padded, ưu tiên số trên chuỗi | O2 |
| SQL Server: NULL trong unique, filtered unique index | M1 |
| SQL Server: NULL thấp nhất khi sắp xếp | M2 |
| SQL Server: `int` ưu tiên hơn `varchar` | M3 |
| SQL Server: đệm khoảng trắng khi so sánh | M4 |
| SQL Server: bỏ qua khoảng trắng đuôi khi kiểm vượt độ dài `char`/`varchar` (`ANSI_WARNINGS`) | M5 |
| Mọi ô `[Đ]` | lab của bài, 2026-12-24 |

- **O1** https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Nulls.html
- **O2** https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Data-Types.html
- **M1** https://learn.microsoft.com/en-us/sql/t-sql/statements/create-index-transact-sql?view=sql-server-ver17
- **M2** https://learn.microsoft.com/en-us/sql/t-sql/queries/select-order-by-clause-transact-sql?view=sql-server-ver17
- **M3** https://learn.microsoft.com/en-us/sql/t-sql/data-types/data-type-precedence-transact-sql?view=sql-server-ver17
- **M4** https://learn.microsoft.com/en-us/sql/t-sql/language-elements/string-comparison-assignment?view=sql-server-ver17
- **M5** https://learn.microsoft.com/en-us/sql/t-sql/statements/set-ansi-warnings-transact-sql?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy; nhiều ô của hai engine là ◇ (kiến thức nền), đừng coi là đã kiểm. (2) Kết quả MySQL gắn với `sql_mode` và collation mặc định của 8.0.46; đổi cấu hình thì đổi kết quả. (3) `'12abc'` gây lỗi trên Oracle/SQL Server trong hình là ◇.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
