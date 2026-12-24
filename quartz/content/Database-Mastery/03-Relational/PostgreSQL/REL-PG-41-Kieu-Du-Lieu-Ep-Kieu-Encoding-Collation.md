---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, data-types, type-conversion, encoding, collation, unicode, learning]
aliases: [PostgreSQL type system, Implicit cast, Collation version mismatch, Nondeterministic collation, Unicode normalization]
---

# REL-PG-41 — Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation

> **Bài này dành cho ai?** Bạn đã dùng `bigint`, `text`, `timestamptz` hằng ngày. Bài này trả lời phần dưới: server chọn toán tử thế nào, kiểu dữ liệu nằm trên page ra sao, và vì sao một lần nâng cấp hệ điều hành có thể làm index **sai** mà không báo lỗi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Bản đồ chung: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `WHERE id = $1` dùng index với tham số `int` nhưng quét cả bảng với tham số `numeric`?
> 2. Vì sao đổi thứ tự cột làm bảng nhỏ đi hơn 20%?
> 3. Đổi kiểu cột nào chỉ sửa catalog, đổi kiểu nào rewrite cả bảng?
> 4. Hai chuỗi hiển thị giống hệt nhau vì sao vẫn lọt qua `UNIQUE`?
> 5. Collation version mismatch phá index theo cơ chế nào?
> 6. Muốn so khớp không phân biệt hoa thường thì chọn `lower()`, `citext` hay nondeterministic collation?

> [!summary] TL;DR
> 1. Kiểu là một hàng trong `pg_type`; độ dài, alignment và cách lưu quyết định bố cục tuple.
> 2. Toán tử được **phân giải lúc parse** theo kiểu đầu vào. Nếu kết quả là ép kiểu **cột**, index thường của cột đó không dùng được.
> 3. `numeric` chính xác nhưng tính bằng phần mềm; `float` nhanh nhưng xấp xỉ; `timestamptz` lưu một mốc thời gian, không lưu timezone.
> 4. Encoding quyết định byte hợp lệ; collation quyết định thứ tự. Hai thứ độc lập.
> 5. Collation do thư viện ngoài (glibc, ICU) định nghĩa. Thư viện đổi thì index B-tree trên chuỗi có thể hỏng.
> 6. Unicode cho phép một chữ có nhiều dạng byte; hãy chuẩn hoá NFC ở ranh giới ghi.

---

## 0. Ẩn dụ

Một thư viện xếp phiếu mục lục theo "thứ tự từ điển". Thủ thư tìm phiếu bằng cách mở ngăn giữa, so sánh, rồi đi trái hoặc phải. Nếu năm nay nhà xuất bản từ điển đổi quy tắc xếp dấu nối, các ngăn **vẫn như cũ** nhưng thủ thư đi theo quy tắc mới. Phiếu không mất, chỉ là không ai tìm thấy.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16**; hành vi của 17–19 dưới đây **chưa chạy**.
> - **17:** thêm collation provider `builtin` (`C`, `C.UTF-8`), không phụ thuộc thư viện hệ điều hành. [S8]
> - **18:** `LIKE` và các hàm tìm vị trí chạy được với nondeterministic collation; thêm `casefold()`, locale builtin `PG_UNICODE_FAST`; full-text search dùng provider mặc định của cluster thay vì luôn dùng libc, sau `pg_upgrade` nên reindex index full-text và `pg_trgm`. [S9]

---

## 2. Một kiểu dữ liệu gồm những gì

Mỗi kiểu là một hàng trong `pg_type`, đi kèm hàm vào/ra dạng text và (tuỳ chọn) dạng binary. Bốn thuộc tính quyết định bố cục vật lý:

| Kiểu | `typlen` | `typalign` | `typstorage` | Ý nghĩa |
|---|---|---|---|---|
| `bool` | 1 | c (1 byte) | p | cố định |
| `int2` | 2 | s (2 byte) | p | cố định |
| `int4` | 4 | i (4 byte) | p | cố định |
| `int8`, `timestamptz` | 8 | d (8 byte) | p | cố định |
| `uuid` | 16 | c | p | cố định, truyền theo tham chiếu |
| `text` | -1 | i | x | độ dài biến đổi, nén và đẩy ra TOAST được |
| `numeric` | -1 | i | m | biến đổi, ưu tiên giữ trong hàng |

(Bảng trên đọc trực tiếp từ `pg_type` của instance lab.)

### 2.1 Alignment padding

Giá trị 8 byte phải bắt đầu ở offset chia hết cho 8. Xếp `bool` trước `bigint` sinh 7 byte đệm. Lab, hai bảng cùng dữ liệu một triệu hàng:

| Thứ tự cột | Kích thước hàng (`pg_column_size`) | Kích thước heap |
|---|---|---|
| `bool, bigint, smallint, timestamptz, int, bool` | 61 byte | 68 272 128 byte |
| `bigint, timestamptz, int, smallint, bool, bool` | 48 byte | 52 183 040 byte |

Quy tắc thực dụng: cột cố định 8 byte trước, rồi 4, 2, 1, cuối cùng là cột biến đổi. Đánh đổi: thứ tự cột chỉ chọn được thoải mái lúc tạo bảng; đổi sau đó đồng nghĩa dựng lại bảng.

### 2.2 `char(n)`, `varchar(n)`, `text`

Ba kiểu dùng chung cách lưu varlena. `varchar(n)` chỉ thêm kiểm tra độ dài; `char(n)` đệm khoảng trắng và không nhanh hơn [S2]. `n` đếm **ký tự**, không đếm byte. Vì giới hạn độ dài là ràng buộc nghiệp vụ, `text` kèm `CHECK` cho phép đổi giới hạn bằng constraint `NOT VALID` rồi `VALIDATE`.

### 2.3 Số

- `int2/4/8`: tính bằng phần cứng, tràn thì báo lỗi.
- `numeric`: thập phân chính xác, lưu theo nhóm chữ số, chậm hơn và to hơn. [S3]
- `real`, `double precision`: nhị phân IEEE 754, xấp xỉ. [S3]

Lab: `0.1::float8 + 0.2::float8 = 0.3::float8` trả về `f`; cộng 100 000 lần `0.1` kiểu `real` ra **9998.557**, kiểu `numeric` ra **10000.0**. Với `real`, `16777216 + 1` vẫn là `1.6777216e+07` vì phần định trị chỉ có 24 bit. Tiền và số lượng cần đối soát: dùng `numeric` hoặc số nguyên ở đơn vị nhỏ nhất.

### 2.4 Thời gian

`timestamptz` chuyển đầu vào về UTC, lưu 8 byte, và đổi ra theo `TimeZone` của session khi hiển thị; timezone gốc **không** được lưu. `timestamp` (không timezone) **lặng lẽ bỏ** phần offset trong literal. [S4] Lab, `timezone = 'Asia/Ho_Chi_Minh'`:

```sql
SELECT '2026-03-01 10:00:00+09'::timestamp,    -- 2026-03-01 10:00:00
       '2026-03-01 10:00:00+09'::timestamptz;  -- 2026-03-01 08:00:00+07
```

Nếu cần biết người dùng ở timezone nào, lưu thêm một cột tên zone. Lịch hẹn trong tương lai theo giờ địa phương nên lưu `timestamp` + tên zone, vì luật múi giờ có thể đổi trước ngày hẹn.

---

## 3. Chuyển đổi kiểu và phân giải toán tử

### 3.1 Ba ngữ cảnh cast

`pg_cast.castcontext` cho biết cast được tự động dùng ở đâu [S5]:

| Giá trị | Nghĩa | Ví dụ đọc từ catalog |
|---|---|---|
| `i` implicit | dùng được trong biểu thức | `int4 → int8`, `int8 → numeric`, `int8 → float8` |
| `a` assignment | chỉ khi gán vào cột | `int8 → int4` |
| `e` explicit | phải viết `::` hoặc `CAST` | phần còn lại |

Cast implicit đi theo chiều "mở rộng". Nhờ vậy `int8 = numeric` được giải bằng cách đẩy **int8 lên numeric**.

### 3.2 Thuật toán chọn toán tử

Parser gom các toán tử cùng tên nhìn thấy được, ưu tiên khớp đúng kiểu; nếu không có thì loại ứng viên không ép implicit được, rồi ưu tiên số vị trí khớp chính xác và **preferred type** của nhóm kiểu. Literal chưa có kiểu (`unknown`) được gán theo toán hạng còn lại. [S6]

Vì thế `id = '5'` vẫn dùng index: `'5'` là `unknown` và trở thành `bigint`. Còn tham số đã **khai báo** `numeric` thì không còn là `unknown`.

### 3.3 Toán tử liên kiểu và operator family

Index B-tree trên `bigint` phục vụ được mọi toán tử thuộc opfamily `integer_ops`, gồm cả `bigint = int` và `bigint = smallint` (lab liệt kê đủ 9 toán tử bằng của family này). Không có toán tử nào giữa `bigint` và `numeric` trong family, nên server phải ép cột.

![[Database-Mastery/assets/dbm-rel-pg-41-phan-giai-toan-tu.svg]]

Lab, bảng `ord(id bigint primary key, code varchar(20) unique)` 200 000 hàng:

| Điều kiện | Plan |
|---|---|
| `id = 5` | `Index Scan`, `Index Cond: (id = 5)` |
| `id = '5'` | `Index Scan`, `Index Cond: (id = '5'::bigint)` |
| `id = 5::numeric` | `Seq Scan`, `Filter: ((id)::numeric = '5'::numeric)` |
| `id = 5::float8` | `Seq Scan`, `Filter: ((id)::double precision = ...)` |
| `PREPARE p(numeric) ... id = $1` | `Seq Scan`, cột bị ép |
| `code = 'C5'::text` | `Index Scan` (`varchar` và `text` tương thích nhị phân) |

Ở chiều ngược lại, không có cast implicit thì truy vấn **lỗi** chứ không chậm: `uuid = varchar` cho `operator does not exist`.

---

## 4. Encoding

`server_encoding` cố định theo database và quyết định byte nào hợp lệ trên đĩa. `client_encoding` là encoding của kết nối; server tự chuyển đổi hai chiều, ký tự không có trong encoding đích thì lỗi. [S7] Với `SQL_ASCII`, server **không kiểm tra, không chuyển đổi** byte ngoài ASCII [S7]: dữ liệu từ nhiều client trộn lẫn và không còn cách biết byte nào thuộc encoding nào.

Lab trên database UTF8:

```text
SELECT chr(0);      -- ERROR: null character not permitted
SELECT E'\xff';     -- ERROR: invalid byte sequence for encoding "UTF8": 0xff
```

Hệ quả thực tế: chuỗi chứa byte `0x00` (hay gặp khi nhập file nhị phân hoặc fixed-width) phải được làm sạch trước khi vào `text`/`jsonb`; muốn giữ nguyên byte thì dùng `bytea`.

---

## 5. Collation

Collation quyết định thứ tự và đẳng thức của chuỗi; nó gắn vào database, cột, index hoặc từng biểu thức.

| Provider | Định nghĩa bởi | Đặc điểm |
|---|---|---|
| `libc` | thư viện C của hệ điều hành | đổi theo bản OS |
| `icu` | thư viện ICU | nhiều tuỳ chọn, hỗ trợ nondeterministic [S10] |
| `builtin` (17+) | chính PostgreSQL | ổn định giữa các máy; sắp theo code point [S8][S9] |
| `C`/`POSIX` | so sánh byte | nhanh, ổn định, không theo ngôn ngữ |

Lab sắp 16 chuỗi:

| Collation | Kết quả |
|---|---|
| `C` | `A B a b d e ma mà má mã mạ mả z â ă đ` |
| `vi-x-icu` | `a A ă â b B d đ e ma mà mả mã má mạ z` |
| `en-x-icu` | `a A ă â b B d đ e ma má mà mã mả mạ z` |

Ba kết quả khác nhau cho cùng dữ liệu: `C` đẩy `â ă đ` ra sau `z`; `vi-x-icu` xếp thanh theo thứ tự ngang, huyền, hỏi, ngã, sắc, nặng; `en-x-icu` thì không. `ORDER BY` và index phải dùng **cùng** collation thì index mới cung cấp được thứ tự.

---

## 6. Những vấn đề hóc búa

### 6.1 Kiểu tham số từ driver làm index biến mất

**Hiện tượng.** Truy vấn chạy tay trong `psql` mất dưới 1 ms, qua ứng dụng mất hàng trăm ms.

**Cơ chế.** Giao thức mở rộng gửi kèm OID kiểu của tham số. Driver ánh xạ kiểu ngôn ngữ sang OID; ví dụ `setBigDecimal` của pgjdbc gửi tham số với OID `numeric` [S18]. Theo mục 3, cột `bigint` bị ép sang `numeric`.

**Cách hệ thống xử lý và giới hạn.** Toán tử `=` liên kiểu của B-tree chỉ có trong cùng family; trên 16.16, truy vấn `pg_amop` cho đúng bốn nhóm: `int2/4/8`, `float4/8`, `date/timestamp/timestamptz` và `text/name` [S19]. Planner không tự viết lại `id::numeric = $1` thành `id = $1::bigint`, vì hai biểu thức không tương đương khi `$1` có phần lẻ.

**Phát hiện.** `auto_explain` hoặc `EXPLAIN (GENERIC_PLAN)` (16+) và tìm `(cột)::` trong `Filter`. Đừng tái hiện bằng literal trong `psql`; hãy `PREPARE` với đúng kiểu driver gửi. `pg_prepared_statements.parameter_types` cho biết kiểu trong session.

**Xử lý.** Sửa kiểu ở ứng dụng cho khớp cột; hoặc ép tham số trong SQL (`id = $1::bigint`). Với cột `uuid`/`jsonb`/`enum` nhận chuỗi, pgjdbc có tuỳ chọn `stringtype=unspecified` để server tự suy kiểu [S11], đổi lại mất một phần kiểm tra kiểu.

### 6.2 Thư viện collation đổi: index sai mà không báo lỗi

![[Database-Mastery/assets/dbm-rel-pg-41-collation-hong-index.svg]]

**Hiện tượng.** Sau khi nâng OS (hoặc chuyển data directory sang máy khác, hoặc dựng standby trên bản phân phối khác), một số `SELECT` không thấy hàng rõ ràng đang tồn tại; bảng có `UNIQUE` xuất hiện bản trùng.

**Cơ chế.** B-tree là một cấu trúc **đã sắp sẵn**. Tính đúng của tìm kiếm dựa trên giả định: hàm so sánh hôm nay giống hàm lúc chèn. glibc 2.28 thay đổi lớn dữ liệu locale; index B-tree trên `text`/`varchar`/`char` (trừ collation `C`/`POSIX` và ICU) cần reindex, bảng range partition theo cột chuỗi cần kiểm tra hàng nằm sai partition. [S12] Nâng ICU cũng gây vấn đề tương tự cho collation ICU. [S13]

**Cách hệ thống xử lý và giới hạn.** PostgreSQL lưu version của collation và **cảnh báo** khi version thư viện khác [S13]; nó không chặn truy vấn và không tự reindex. Với glibc, version thư viện chỉ là chỉ dấu gián tiếp vì bản phân phối có thể backport thay đổi. [S13] Physical replication chép nguyên page nên standby trên OS khác chịu cùng vấn đề. [S12]

**Lab.** Sửa `collversion` trong catalog để giả lập (chỉ làm trên instance vứt đi). Lần dùng kế tiếp server in:

```text
WARNING:  collation "vi-x-icu" has version mismatch
DETAIL:  The collation in the database was created using version 1.0,
         but the operating system provides version 153.121.44.8.
```

Truy vấn đối tượng phụ thuộc theo tài liệu [S13] trả về `column name of table v` và `index v_name_idx`. Lab này chỉ tái hiện **cảnh báo**, không tái hiện index trả sai kết quả.

**Phát hiện.**

```sql
SELECT collname, collversion, pg_collation_actual_version(oid)
FROM pg_collation WHERE collversion <> pg_collation_actual_version(oid);
SELECT datname, datcollversion, pg_database_collation_actual_version(oid) FROM pg_database;
```

Kiểm chứng index thật sự đúng thứ tự bằng `bt_index_check` của `amcheck` ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu]]).

**Xử lý.** `REINDEX INDEX CONCURRENTLY` mọi đối tượng phụ thuộc, dọn bản trùng nếu có, **sau đó** mới `ALTER COLLATION ... REFRESH VERSION` hoặc `ALTER DATABASE ... REFRESH COLLATION VERSION`. Lệnh refresh không kiểm tra gì; chạy trước khi reindex là xoá mất cảnh báo duy nhất. [S13] Khi nâng OS, đường an toàn hơn là logical replication hoặc dump/restore vì index được dựng lại [S12]. Với cột định danh (mã, email, khoá), khai báo `COLLATE "C"` ngay từ đầu.

### 6.3 Hai chuỗi giống hệt nhau lọt qua UNIQUE

**Hiện tượng.** Hai tài khoản cùng tên "Hiệp"; tìm theo tên lúc được lúc không.

**Cơ chế.** Unicode cho phép "ệ" là một code point dựng sẵn (NFC) hoặc chữ `e` cộng hai dấu kết hợp (NFD). Deterministic collation coi hai chuỗi bằng nhau chỉ khi byte giống nhau [S10].

**Lab.** `UNIQUE(name)` nhận cả hai:

| name | `length` | `octet_length` | bằng dạng NFC |
|---|---|---|---|
| Hiệp | 4 | 6 | t |
| Hiệp | 6 | 8 | f |

**Cách hệ thống xử lý và giới hạn.** `normalize()` và `IS NFC NORMALIZED` có sẵn cho database UTF8 [S14]; nondeterministic ICU collation coi hai dạng là bằng (`normalize(...,NFC) = normalize(...,NFD) COLLATE nd` trả `t`). Không có gì tự chuẩn hoá lúc ghi.

**Phát hiện.** `SELECT count(*) FROM t WHERE name IS NOT NFC NORMALIZED;`

**Xử lý.** Chuẩn hoá ở ứng dụng và chặn ở database:

```sql
ALTER TABLE n ADD CONSTRAINT name_nfc CHECK (name IS NFC NORMALIZED) NOT VALID;
```

Lab: chèn dạng NFD vào cột có check này bị từ chối. Dữ liệu cũ phải gộp bản trùng trước khi `VALIDATE`. Chuẩn hoá NFC không xử lý ký tự nhìn giống nhau từ bảng chữ khác (homoglyph).

### 6.4 So khớp không phân biệt hoa thường

**Hiện tượng.** `WHERE lower(email) = lower($1)` chậm; thêm nondeterministic collation thì `LIKE` lỗi.

**Cơ chế và lựa chọn.**

| Cách | Index | `LIKE`/regex | Lưu ý |
|---|---|---|---|
| Expression index trên `lower(email)` | có, nếu truy vấn viết đúng biểu thức | được | mọi câu lệnh phải nhớ gọi `lower` |
| `citext` | có | được | so sánh bằng cách hạ chữ thường [S15] |
| Nondeterministic ICU collation | có, `UNIQUE` tự không phân biệt hoa thường | 16: lỗi; 18: `LIKE` được [S9] | B-tree không dedup [S10]; so sánh đắt hơn |

**Lab (16.16).** Với `email text COLLATE ci UNIQUE`, chèn `an@x.vn` sau `An@x.vn` bị báo trùng; `email = 'AN@X.VN'` tìm thấy hàng. `email LIKE 'an%'` cho `nondeterministic collations are not supported for LIKE`, regex cũng vậy. Tài liệu `citext` hiện khuyên cân nhắc nondeterministic collation [S15].

**Giới hạn.** Đổi hoa thường phụ thuộc locale: lab cho `upper('ß' COLLATE "en-x-icu")` = `SS`, collation `C` giữ `ß`, và `tr-x-icu` biến `i` thành `İ`.

### 6.5 `LIKE 'abc%'` không dùng index thường

**Cơ chế.** `LIKE` so sánh theo ký tự, còn B-tree sắp theo luật ngôn ngữ, nơi các chuỗi cùng tiền tố không nhất thiết nằm liền nhau. Cần index `text_pattern_ops` hoặc collation `C`. [S16]

**Lab.** Cột `code text COLLATE "en-x-icu"`, ép `enable_seqscan = off`:

- Index thường: `Bitmap Index Scan` **không có** `Index Cond`, tức là duyệt cả index rồi lọc.
- Index `text_pattern_ops`: `Index Cond: ((code ~>=~ 'C55') AND (code ~<~ 'C56'))`.

**Xử lý.** Cột mã/định danh: `COLLATE "C"` để một index phục vụ cả `=`, khoảng và tiền tố. Cột cần sắp theo ngôn ngữ và tìm tiền tố: hai index. Tìm chuỗi con dùng trigram.

### 6.6 Đổi kiểu cột: catalog-only hay rewrite

**Cơ chế.** Không cần rewrite nếu nội dung không đổi và kiểu cũ binary coercible sang kiểu mới; index vẫn có thể phải dựng lại, ví dụ khi đổi collation. Các trường hợp còn lại rewrite bảng và index, giữ `ACCESS EXCLUSIVE`. [S17]

**Lab** (theo dõi `pg_relation_filenode`):

| Lệnh | Filenode bảng |
|---|---|
| `varchar(10)` → `varchar(100)` | giữ nguyên |
| `varchar(100)` → `text` | giữ nguyên |
| `numeric(10,2)` → `numeric(14,2)` | giữ nguyên |
| `text` → `varchar(50)` | **đổi** (rewrite) |
| `int` → `bigint` (khoá chính) | **đổi**, cả index |

**Xử lý cho `int` sắp cạn.** Thêm cột `bigint`, đồng bộ bằng trigger, backfill theo lô, dựng unique index `CONCURRENTLY`, rồi đổi tên trong một giao dịch ngắn có `lock_timeout`. Cột FK tham chiếu cũng phải đổi theo. Theo dõi `last_value` của sequence để làm việc này trước khi chạm 2 147 483 647.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16 (gói Ubuntu 24.04), ICU 153.x, instance riêng, database UTF8 với locale `C.UTF-8`

```sql
-- padding
CREATE TABLE bad (a bool, b bigint, c smallint, d timestamptz, e int, f bool);
CREATE TABLE good(b bigint, d timestamptz, e int, c smallint, a bool, f bool);
INSERT INTO bad  SELECT true,g,1,now(),g,false FROM generate_series(1,1000000) g;
INSERT INTO good SELECT g,now(),g,1,true,false FROM generate_series(1,1000000) g;
SELECT pg_relation_size('bad'), pg_relation_size('good');

-- ép kiểu phá index
CREATE TABLE ord(id bigint PRIMARY KEY, code varchar(20) UNIQUE);
INSERT INTO ord SELECT g,'C'||g FROM generate_series(1,200000) g; ANALYZE ord;
PREPARE p(numeric) AS SELECT * FROM ord WHERE id = $1;
EXPLAIN (COSTS OFF) EXECUTE p(5);

-- NFC / NFD và collation
CREATE TABLE n(name text UNIQUE);
INSERT INTO n VALUES (normalize('Hiệp',NFC)), (normalize('Hiệp',NFD));
SELECT name, length(name), octet_length(name) FROM n;
CREATE COLLATION ci (provider=icu, locale='und-u-ks-level2', deterministic=false);

-- LIKE
CREATE TABLE l(code text COLLATE "en-x-icu");
INSERT INTO l SELECT 'C'||g FROM generate_series(1,100000) g;
CREATE INDEX ON l(code); CREATE INDEX ON l(code text_pattern_ops); ANALYZE l;
SET enable_seqscan = off;
EXPLAIN (COSTS OFF) SELECT * FROM l WHERE code LIKE 'C55%';
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "`varchar(255)` nhanh hơn `text`"
> Cùng cách lưu; `n` chỉ thêm một phép kiểm tra. [S2]

> [!question]- "`timestamptz` lưu cả timezone"
> Không. Nó lưu mốc UTC; timezone chỉ dùng khi đọc vào và hiển thị. [S4]

> [!question]- "UTF8 rồi thì không còn vấn đề tiếng Việt"
> Encoding đúng vẫn cho phép hai dạng NFC và NFD của cùng một chữ.

> [!question]- "Collation chỉ ảnh hưởng thứ tự hiển thị"
> Nó quyết định vị trí của khoá trong B-tree, biên range partition và kết quả merge join.

> [!question]- "`ALTER COLLATION REFRESH VERSION` sửa được lỗi"
> Nó chỉ ghi lại version mới, không kiểm tra hay dựng lại gì. [S13]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Cột `user_id int`, tham số gửi kiểu `int8`. Index có dùng được không?
> Có. `int4 = int8` thuộc opfamily `integer_ops`, không cần ép cột.

> [!question]- Câu 2. Cột `amount real`, truy vấn `WHERE amount = 0.1`. Có tìm thấy hàng đã chèn `0.1`?
> Không: `0.1` được so ở độ chính xác `float8`, khác với giá trị `real` đã làm tròn. Lab 16.16: chèn `0.1` rồi đếm `WHERE amount = 0.1` ra 0 hàng.

> [!question]- Câu 3. Sau nâng OS, thứ tự đúng giữa `REINDEX` và `REFRESH VERSION`?
> `REINDEX` (và dọn trùng) trước, refresh sau.

> [!question]- Câu 4. Vì sao primary key kiểu chuỗi nên cân nhắc `COLLATE "C"`?
> So sánh byte nhanh hơn, không phụ thuộc thư viện ngoài, và một index phục vụ được `LIKE` tiền tố.

## 10. Checklist

- [ ] Kiểu tham số ở ứng dụng khớp kiểu cột (kiểm tra bằng `EXPLAIN` của prepared statement).
- [ ] Tiền dùng `numeric` hoặc số nguyên; thời điểm dùng `timestamptz`.
- [ ] Cột định danh dạng chuỗi dùng `COLLATE "C"`.
- [ ] Dữ liệu người nhập được chuẩn hoá NFC, có `CHECK`.
- [ ] Runbook nâng OS có bước kiểm tra collation version và chạy `amcheck`.
- [ ] Theo dõi mức dùng của mọi sequence `int4`.
- [ ] Không dùng `SQL_ASCII` cho database mới.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản đang hỗ trợ | S1 |
| Kiểu ký tự, số, thời gian | S2, S3, S4 |
| Ngữ cảnh cast, phân giải toán tử | S5, S6 |
| Encoding, `SQL_ASCII` | S7 |
| Builtin provider; thay đổi ở 18 | S8, S9 |
| Provider, nondeterministic collation | S10 |
| `stringtype=unspecified` | S11 |
| glibc 2.28 | S12 |
| Version mismatch, refresh, truy vấn phụ thuộc | S13 |
| `normalize`, `IS NORMALIZED` | S14 |
| `citext` | S15 |
| `text_pattern_ops` | S16 |
| Rewrite khi `ALTER TABLE` | S17 |
| OID của `setBigDecimal`; toán tử liên kiểu | S18, S19 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/current/datatype-character.html
- **S3** — https://www.postgresql.org/docs/current/datatype-numeric.html
- **S4** — https://www.postgresql.org/docs/current/datatype-datetime.html
- **S5** — https://www.postgresql.org/docs/current/catalog-pg-cast.html
- **S6** — https://www.postgresql.org/docs/current/typeconv-oper.html
- **S7** — https://www.postgresql.org/docs/current/multibyte.html
- **S8** — https://www.postgresql.org/docs/17/release-17.html
- **S9** — https://www.postgresql.org/docs/18/release-18.html
- **S10** — https://www.postgresql.org/docs/current/collation.html
- **S11** — https://jdbc.postgresql.org/documentation/use/
- **S12** — https://wiki.postgresql.org/wiki/Locale_data_changes
- **S13** — https://www.postgresql.org/docs/current/sql-altercollation.html
- **S14** — https://www.postgresql.org/docs/current/functions-string.html
- **S15** — https://www.postgresql.org/docs/current/citext.html
- **S16** — https://www.postgresql.org/docs/current/indexes-opclass.html
- **S17** — https://www.postgresql.org/docs/current/sql-altertable.html
- **S18** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.8/pgjdbc/src/main/java/org/postgresql/jdbc/PgPreparedStatement.java
- **S19** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/include/catalog/pg_amop.dat (đối chiếu bằng truy vấn trên instance lab 16.16)

> [!warning] Lưu ý trung thực
> Đã đối chiếu lại (2026-12-24); không còn đánh dấu chưa kiểm. Hành vi của pgjdbc lấy từ mã nguồn 42.7.8, không chạy. Chưa chạy: mọi hành vi của 17, 18, 19. Lab collation chỉ giả lập cảnh báo version bằng cách sửa catalog, **không** tái hiện index trả sai kết quả; sơ đồ collation dùng thứ tự giả định để minh hoạ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert|F-10 SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
