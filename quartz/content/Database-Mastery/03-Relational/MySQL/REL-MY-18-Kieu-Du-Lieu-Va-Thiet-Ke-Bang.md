---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, innodb, data-types, decimal, timezone, auto-increment, generated-column, schema-design]
aliases: [MySQL data types, DATETIME vs TIMESTAMP, MySQL AUTO_INCREMENT gap, MySQL generated column, thiết kế bảng MySQL]
---

# REL-MY-18 — Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column

> **Bài này dành cho ai?** Bạn đã viết schema MySQL nhiều lần nhưng vẫn gặp: số tiền lệch một xu, giờ hẹn lệch 7 tiếng sau khi đổi cấu hình server, `id` nhảy cóc, hoặc index trên biểu thức JSON không được dùng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `DECIMAL(19,4)` chiếm bao nhiêu byte, và vì sao?
> 2. `DATETIME` và `TIMESTAMP` khác nhau ở bước nào của đường ghi và đọc?
> 3. Vì sao một phép trừ hai cột dương lại làm câu lệnh lỗi?
> 4. Ai "đốt" số `AUTO_INCREMENT`, và số đó có sống qua restart không?
> 5. `VIRTUAL` và `STORED` đánh đổi gì khi đọc, ghi và `ALTER`?
> 6. Khoá chính rộng làm phình những cấu trúc nào?

> [!summary] TL;DR
> 1. Số chính xác (`INT`, `DECIMAL`) và số xấp xỉ (`FLOAT`, `DOUBLE`) theo hai bộ luật so sánh và làm tròn khác nhau.
> 2. `TIMESTAMP` được đổi từ múi giờ session sang UTC khi ghi và đổi ngược khi đọc; `DATETIME` thì không. `TIMESTAMP` dừng ở năm 2038.
> 3. Múi giờ có DST làm ánh xạ giờ địa phương sang UTC không còn một-một: có giờ không tồn tại, có giờ xuất hiện hai lần.
> 4. `AUTO_INCREMENT` bảo đảm giá trị mới lớn hơn, không bảo đảm liên tục, không phải thứ tự commit.
> 5. Generated column là cách đưa biểu thức vào index; optimizer chỉ khớp khi biểu thức và kiểu kết quả trùng.
> 6. Mỗi record của index phụ mang theo khoá chính, nên chọn khoá chính là chọn kích thước của mọi index.

---

## 0. Ẩn dụ: khuôn đúc

Kiểu dữ liệu là cái khuôn. Giá trị rót vào bị ép theo khuôn: cắt, làm tròn, đổi múi giờ, hoặc bị từ chối. Phần thừa bị gọt đi ở lúc ghi thì không câu `SELECT` nào lấy lại được.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Đợt phát hành tháng 10/2026 gồm MySQL 8.4.13 (LTS), 9.7.4 (LTS) và 26.10 (Innovation). [S1] Bài đối chiếu tài liệu 8.4. Lab chạy trên **MySQL 8.0.46** (gói `mysql-server-core-8.0` 8.0.46-0ubuntu0.24.04.6 của Ubuntu), instance riêng, `sql_mode` mặc định, `innodb_autoinc_lock_mode=2`, `explicit_defaults_for_timestamp=ON`, múi giờ hệ thống `+07`. **Chưa chạy trên 8.4 hay 9.7.**

`sql_mode` mặc định của 8.4 gồm `ONLY_FULL_GROUP_BY`, `STRICT_TRANS_TABLES`, `NO_ZERO_IN_DATE`, `NO_ZERO_DATE`, `ERROR_FOR_DIVISION_BY_ZERO`, `NO_ENGINE_SUBSTITUTION`. [S2] Mọi hành vi "lỗi" trong bài giả định strict mode. Khi tắt strict, giá trị tràn khoảng bị cắt về biên của kiểu kèm warning, chẳng hạn 256 vào `TINYINT` thành 127. [S3]

---

## 2. Số nguyên

| Kiểu | Byte | Signed | Unsigned tối đa |
|---|---|---|---|
| `TINYINT` | 1 | −128 … 127 | 255 |
| `SMALLINT` | 2 | −32768 … 32767 | 65535 |
| `MEDIUMINT` | 3 | −8388608 … 8388607 | 16777215 |
| `INT` | 4 | ≈ ±2,1 tỷ | 4294967295 |
| `BIGINT` | 8 | −2^63 … 2^63−1 | 2^64−1 |

Bảng theo tài liệu. [S4] Vài hệ quả thiết kế:

- `INT(11)` không phải "11 chữ số". Display width và `ZEROFILL` đã deprecated; `UNSIGNED` trên `FLOAT`, `DOUBLE`, `DECIMAL` cũng vậy, thay bằng `CHECK`. [S5]
- Tràn số **trong biểu thức** luôn là lỗi, không phụ thuộc `sql_mode`: `9223372036854775807 + 1` trả lỗi 1690. [S3]
- Nếu một toán hạng là `UNSIGNED`, hiệu số nguyên cũng là `UNSIGNED`; kết quả âm là lỗi, trừ khi bật `NO_UNSIGNED_SUBTRACTION`. [S3]

Đã chạy: bảng `u(a INT UNSIGNED, b INT UNSIGNED)` với `(1,2)`, `SELECT a-b` báo `ERROR 1690 BIGINT UNSIGNED value is out of range`; `CAST` cả hai sang `SIGNED` cho `-1`; bật `NO_UNSIGNED_SUBTRACTION` cũng cho `-1`.

---

## 3. Số thập phân: chính xác và xấp xỉ

### 3.1 `DECIMAL` trên đĩa

![[Database-Mastery/assets/dbm-rel-my-18-02-decimal.svg]]

`DECIMAL` được lưu dạng nhị phân gói chữ số: cứ 9 chữ số thập phân vào 4 byte, phần nguyên và phần lẻ tính riêng; phần dư 1–2, 3–4, 5–6, 7–9 chữ số tốn 1, 2, 3, 4 byte. Precision tối đa 65, scale tối đa 30. [S6]

Áp quy tắc: `DECIMAL(19,4)` có 15 chữ số nguyên (một nhóm 9 cộng 6 dư, 4 + 3 byte) và 4 chữ số lẻ (2 byte), tổng **9 byte**. `DECIMAL(18,2)`: 16 nguyên (4 + 4) cộng 2 lẻ (1) cũng 9 byte. (Phép cộng là của bài, không phải của tài liệu.)

### 3.2 Làm tròn

- Với số chính xác, `ROUND()` làm tròn nửa ra xa số 0; với số xấp xỉ, kết quả phụ thuộc thư viện C, nhiều hệ làm tròn nửa về số chẵn. [S7]
- Khi **chèn** vào cột `DECIMAL` hoặc số nguyên, làm tròn luôn là nửa ra xa số 0, và việc cắt phần lẻ chỉ sinh Note 1265, không phải lỗi, kể cả ở strict mode. [S7]
- Phép chia hai số chính xác cho scale bằng scale toán hạng đầu cộng `div_precision_increment`, mặc định 4. [S8]

Đã chạy:

```sql
SELECT 0.1+0.2=0.3, 0.1e0+0.2e0=0.3e0;   -- 1, 0
SELECT ROUND(2.5), ROUND(25e-1);         -- 3, 2
SELECT 1/3;                              -- 0.3333
```

Điểm mấu chốt: literal `0.1` là số chính xác, `0.1e0` là `DOUBLE`. Ứng dụng bind một `double` của ngôn ngữ lập trình vào cột tiền là đã đi vào nhánh xấp xỉ trước khi tới server.

### 3.3 `FLOAT` và `DOUBLE`

Tài liệu cảnh báo: giá trị dấu phẩy động là xấp xỉ, so sánh bằng có thể sai và kết quả tuỳ nền tảng; cách đúng là so với một ngưỡng sai số. [S9] Đã chạy: chèn `16777217` vào cột `FLOAT` rồi đọc ra thấy `16777200`, và điều kiện `f = 16777216` **đúng**. `FLOAT` không đủ chữ số để giữ một số nguyên 8 chữ số.

### 3.4 Tiền: `DECIMAL` hay số nguyên đơn vị nhỏ nhất

Đây là lựa chọn thiết kế, không phải quy định của MySQL:

| Tiêu chí | `DECIMAL(19,4)` | `BIGINT` (đơn vị 1/10000) |
|---|---|---|
| Byte | 9 | 8 |
| Ai giữ quy ước scale | schema | mọi ứng dụng đọc dữ liệu |
| Java | `BigDecimal` | `long`, nhanh hơn, dễ tràn khi nhân ◇ |
| Nhiều loại tiền có số lẻ khác nhau | chọn scale đủ lớn | phải lưu scale theo loại tiền |

---

## 4. Thời gian và múi giờ

### 4.1 Năm kiểu

| Kiểu | Byte | Phạm vi |
|---|---|---|
| `DATE` | 3 | 1000-01-01 … 9999-12-31 |
| `TIME` | 3 + phần lẻ | |
| `DATETIME` | 5 + phần lẻ | 1000-01-01 … 9999-12-31 23:59:59 |
| `TIMESTAMP` | 4 + phần lẻ | 1970-01-01 00:00:01 UTC … 2038-01-19 03:14:07 UTC |
| `YEAR` | 1 | |

Phần lẻ tốn 0, 1, 2, 3 byte cho precision 0, 1–2, 3–4, 5–6. [S10] Phạm vi theo [S11].

Precision mặc định là **0**, khác mặc định 6 của chuẩn SQL; chèn nhiều chữ số lẻ hơn thì bị **làm tròn** mà không có warning, trừ khi bật `TIME_TRUNCATE_FRACTIONAL`. [S12] Đã chạy: chèn `'2026-12-31 23:59:59.7'` vào `DATETIME(0)` lưu thành `2027-01-01 00:00:00`. Một giao dịch cuối năm vừa chuyển sang năm sau.

### 4.2 Hai đường đi

![[Database-Mastery/assets/dbm-rel-my-18-01-timestamp-datetime.svg]]

`TIMESTAMP` được đổi từ múi giờ của session sang UTC để lưu và đổi ngược khi đọc; `DATETIME` không qua bước này. [S11][S13] `time_zone` có bản global và bản theo session; `UTC_TIMESTAMP()` và giá trị trong `DATE`, `TIME`, `DATETIME` không bị nó tác động, còn `NOW()` thì có. [S13]

Đã chạy (ghi ở `+07:00`, đọc ở `+00:00`):

| id | ghi | `TIMESTAMP` đọc ra | `DATETIME` đọc ra |
|---|---|---|---|
| 2 | `2026-06-01 10:00:00` | `03:00:00` | `10:00:00` |

Literal có offset (`'2026-06-01 10:00:00+07:00'`) được chấp nhận; offset nằm trong khoảng −13:59 … +14:00, không dùng tên múi giờ, và không được hiển thị lại khi đọc. [S14] Đã chạy: ở session `+00:00`, literal này lưu `03:00:00` vào **cả** `DATETIME` lẫn `TIMESTAMP`. Nghĩa là với literal có offset, `DATETIME` nhận giá trị đã đổi sang múi giờ session.

### 4.3 Múi giờ có tên và `SYSTEM`

- Múi giờ dạng `'Europe/Helsinki'` chỉ dùng được khi các bảng time zone trong schema `mysql` đã được nạp, ví dụ bằng `mysql_tzinfo_to_sql`. Server cache dữ liệu này, nên sau khi luật DST đổi phải cập nhật bảng và khởi động lại. [S13]
- Khi `time_zone='SYSTEM'`, mỗi phép tính phụ thuộc múi giờ gọi thư viện hệ thống, có thể bị tuần tự hoá bởi một mutex toàn cục. [S13]

Đã chạy: trước khi nạp bảng, `CONVERT_TZ(..., 'Asia/Ho_Chi_Minh')` trả **`NULL`** chứ không lỗi. Câu báo cáo dùng nó sẽ âm thầm ra cột rỗng.

### 4.4 Khởi tạo tự động

`DEFAULT CURRENT_TIMESTAMP` và `ON UPDATE CURRENT_TIMESTAMP` dùng được cho cả `TIMESTAMP` lẫn `DATETIME`, và precision phải khớp trong toàn định nghĩa cột. `ON UPDATE` chỉ kích hoạt khi có cột khác thực sự đổi giá trị. Khi `explicit_defaults_for_timestamp` tắt, cột `TIMESTAMP` đầu tiên tự nhận cả hai thuộc tính. [S15] Server cũ chuyển cấu hình sang server mới hay dính đúng chỗ này.

---

## 5. Chuỗi, `ENUM`, ràng buộc và giới hạn hàng

- Trần kích thước hàng của MySQL là 65535 byte (cột `TEXT`/`BLOB` chỉ tính 9–12 byte). Riêng InnoDB còn yêu cầu phần lưu trong page nhỏ hơn khoảng nửa page, tức dưới chừng 8 KB với page 16 KB; vượt thì cột độ dài biến đổi bị đẩy ra off-page. [S16] Đã chạy: hai cột `VARCHAR(20000)` `latin1` tạo được trong một bảng (tổng dưới trần); hai cột `VARCHAR(16000)` `utf8mb4` (tối đa 128000 byte) bị lỗi 1118.
- `VARCHAR(M)` tốn thêm 1 byte độ dài nếu cột không bao giờ quá 255 byte, ngược lại 2 byte. [S10]
- `ENUM` lưu **chỉ số** (1, 2, …), sắp xếp theo chỉ số chứ không theo chữ cái; `ENUM('b','a')` xếp `b` trước `a`. [S17] Đổi tập giá trị là đổi schema; danh mục hay thay đổi nên là bảng tham chiếu.
- `CHECK` cho qua khi biểu thức là `UNKNOWN`, nên `CHECK (qty > 0)` vẫn nhận `NULL`. [S18] Muốn cấm thì thêm `NOT NULL`.

Chi tiết charset, collation và độ dài khoá index: xem [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13]].

---

## 6. `AUTO_INCREMENT`

### 6.1 Cấp số và khoá

![[Database-Mastery/assets/dbm-rel-my-18-03-auto-increment.svg]]

Cột `AUTO_INCREMENT` phải đứng đầu một index nào đó. `innodb_autoinc_lock_mode` có ba giá trị [S19]:

| Mode | Cơ chế | Tính chất |
|---|---|---|
| 0 traditional | khoá `AUTO-INC` mức bảng tới hết câu lệnh | liên tục trong câu lệnh, kém đồng thời |
| 1 consecutive | bulk insert giữ khoá bảng; insert biết trước số hàng chỉ giữ mutex nhẹ | liên tục trong câu lệnh |
| 2 interleaved (mặc định 8.4) | không dùng khoá bảng | nhanh nhất; số của một bulk insert có thể xen kẽ |

Mode 2 không an toàn cho statement-based replication; row-based hoặc mixed thì cả ba mode đều an toàn. [S19]

### 6.2 Bộ đếm sống ở đâu

Bộ đếm nằm trong bộ nhớ; mỗi thay đổi giá trị lớn nhất được ghi vào redo log và được lưu vào data dictionary ở mỗi checkpoint. Sau crash, InnoDB đọc từ dictionary rồi quét redo để lấy giá trị lớn hơn; nếu redo chưa được flush thì không bảo đảm số đã cấp không bị dùng lại. [S19]

Đã chạy: chèn 3 hàng, xoá `id=3`, shutdown sạch, khởi động lại, chèn tiếp nhận `id=4` (không quay về 3).

---

## 7. Generated column

### 7.1 `VIRTUAL` và `STORED`

`VIRTUAL` (mặc định) không chiếm chỗ trong hàng và được tính khi đọc; `STORED` được tính lúc ghi và chiếm chỗ. Biểu thức phải tất định: không `NOW()`, không subquery, không stored function, không biến. Foreign key không tham chiếu được cột virtual. [S20]

InnoDB cho tạo index phụ trên cột virtual: giá trị được **vật chất hoá trong record của index**, nên chi phí tính dồn sang `INSERT`/`UPDATE`; tài liệu coi cách này có thể tốt hơn `STORED`, vốn làm clustered index phình ra. [S21]

| Thao tác (theo tài liệu 8.4) [S22] | Instant | In place | Cho DML đồng thời |
|---|---|---|---|
| Thêm cột `VIRTUAL` | có | có (bảng không phân vùng) | có |
| Thêm cột `STORED` | không | không | không |
| Xoá cột `STORED` | không | có (rebuild) | có |

Đã chạy 8.0.46: thêm `VIRTUAL` với `ALGORITHM=INSTANT` được; thêm `STORED` với `INSTANT` hoặc `INPLACE` đều lỗi 1845, chỉ còn `COPY`. Tức là thêm cột `STORED` vào bảng lớn là việc chặn ghi; xem [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07]].

### 7.2 Đưa JSON vào index

```sql
CREATE TABLE g (
  id INT AUTO_INCREMENT PRIMARY KEY,
  doc JSON, price DECIMAL(12,2), qty INT,
  sku VARCHAR(32) AS (doc->>'$.sku') VIRTUAL,
  KEY (sku)
);
ALTER TABLE g ADD INDEX fx ((price*qty*2));   -- functional index
```

Đã chạy: cả `WHERE sku='A-1'` lẫn `WHERE doc->>'$.sku'='A-1'` đều dùng index `sku` (`type=ref`). Một tác dụng phụ: chèn `doc` có `sku` dài 40 ký tự **bị từ chối** với lỗi 1406. Cột sinh có index trở thành một ràng buộc lên dữ liệu JSON.

---

## 8. Thiết kế khoá chính

InnoDB lấy `PRIMARY KEY` làm clustered index; nếu không có thì lấy `UNIQUE` đầu tiên toàn cột `NOT NULL`; nếu không nữa thì sinh index ẩn trên row ID 6 byte. Mỗi record của index phụ chứa thêm các cột khoá chính. [S23]

Đã đo: ba bảng 100 000 hàng, mỗi bảng có một index phụ trên cột `INT`, `utf8mb4`; kích thước lấy từ `information_schema.tables` sau `ANALYZE` (byte, là ước lượng):

| Khoá chính | `data_length` | `index_length` |
|---|---|---|
| `BIGINT AUTO_INCREMENT` | 3 686 400 | 2 637 824 |
| `BINARY(16)` = `UUID_TO_BIN(UUID(),1)` | 4 734 976 | 3 686 400 |
| `CHAR(36)` = `UUID()` | 6 864 896 | 5 783 552 |

Index phụ của bảng khoá `CHAR(36)` lớn hơn khoảng 2,2 lần so với `BIGINT`. Lab nạp bằng một phiên trên bảng nhỏ nằm trọn trong buffer pool, nên **không** đo được thiệt hại của chèn ngẫu nhiên.

`UUID()` là UUID phiên bản 1. `UUID_TO_BIN(u, 1)` hoán đổi nhóm time-low và time-high để phần biến đổi nhanh nằm bên phải, giúp index tốt hơn; cờ này vô ích với UUID không phải v1, và `BIN_TO_UUID` phải dùng cùng cờ. [S24] UUIDv4 sinh ở ứng dụng vì vậy vẫn là khoá ngẫu nhiên; cơ chế page split xem [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01]].

Nếu không kiểm soát được schema bên ngoài, `sql_generate_invisible_primary_key` (mặc định `OFF`) tự thêm cột ẩn `my_row_id BIGINT UNSIGNED AUTO_INCREMENT` cho bảng không có khoá chính; thiết lập này không được replicate. [S25]

---

## 9. Những vấn đề hóc búa

### 9.1 Giờ lùi một tiếng biến mất (DST)

**Hiện tượng.** Hai sự kiện cách nhau đúng một giờ được lưu trùng thời điểm; hoặc insert lúc 02:30 bị lỗi một lần mỗi năm.

**Nguyên nhân.** `TIMESTAMP` nhận giờ địa phương của session. Ngày lùi giờ, 01:30 xảy ra hai lần; ngày tiến giờ, khoảng 02:00–03:00 không tồn tại. Tài liệu nói rõ chuyển đổi giữa giờ địa phương không phải UTC và Unix timestamp là mất thông tin. [S26]

**Đo** (đã chạy, `time_zone='America/New_York'`):

```sql
INSERT INTO dst(ts) VALUES('2026-03-08 02:30:00');   -- ERROR 1292 (strict)
INSERT INTO dst(ts) VALUES(FROM_UNIXTIME(1793511000));       -- 05:30 UTC
INSERT INTO dst(ts) VALUES(FROM_UNIXTIME(1793511000+3600));  -- 06:30 UTC
```

Hai lệnh sau cho ra **cùng** `UNIX_TIMESTAMP(ts) = 1793511000`: hàng thứ hai mất một giờ mà không có lỗi hay warning. Ngược lại, literal có offset `'2026-11-01 01:30:00-05:00'` và `-04:00` cho hai giá trị khác nhau, đúng như mong muốn.

**Cách hệ thống xử lý và giới hạn.** MySQL chỉ lưu UTC, không lưu múi giờ gốc; chuỗi mơ hồ được gán về một phía.

**Phát hiện.** `SELECT @@global.time_zone, @@system_time_zone` trên mọi node; soát cấu hình driver.

**Xử lý.** Đặt `time_zone='+00:00'` cho server và session, đổi sang giờ địa phương ở tầng hiển thị. Cần giữ "9 giờ sáng theo giờ cửa hàng" trong tương lai thì lưu `DATETIME` địa phương **cộng** cột tên múi giờ.

> [!question]- Hiểu lầm: "Dùng `TIMESTAMP` là tự động đúng múi giờ"
> Chỉ đúng nếu `time_zone` của session mô tả đúng ý nghĩa chuỗi mà client gửi. Session khai sai thì UTC lưu vào cũng sai.

> [!question]- Tự kiểm: ứng dụng ở `+07` kết nối tới session `+00` và gửi giờ địa phương, điều gì xảy ra?
> Server coi đó là giờ UTC, lưu lệch +7 giờ. Đọc lại qua cùng cấu hình thì vẫn "đúng", nên lỗi chỉ lộ khi có client khác.

### 9.2 Năm 2038

**Hiện tượng.** Ngày hết hạn hợp đồng dài hạn không ghi được.

**Nguyên nhân.** Trần của `TIMESTAMP` là 2038-01-19 03:14:07 UTC. [S11]

**Đo** (đã chạy): ở `+00:00`, chèn `'2038-01-19 03:14:08'` vào `TIMESTAMP` lỗi 1292, vào `DATETIME` được. Trong khi đó `FROM_UNIXTIME(2147483648)` trả `2038-01-19 03:14:08`: hàm này đã có miền 64-bit (tài liệu 8.4 ghi tới năm 3001) [S26], **cột** `TIMESTAMP` thì không.

**Phát hiện.**

```sql
SELECT table_schema, table_name, column_name
FROM information_schema.columns WHERE data_type='timestamp';
```

**Xử lý.** Cột chỉ thời điểm tương lai (hạn, lịch, hiệu lực) dùng `DATETIME` theo quy ước UTC. Cột audit đổi dần bằng công cụ online DDL.

> [!question]- Tự kiểm: đổi `TIMESTAMP` sang `DATETIME` bằng `ALTER` thì giá trị nào được giữ?
> Giá trị hiển thị theo `time_zone` của session chạy `ALTER` ◇. Hãy đặt `+00:00` trước và kiểm trên bản sao.

### 9.3 `id` nhảy cóc và cạn số

**Hiện tượng.** Bảng ít hàng nhưng `id` lớn; một ngày mọi insert lỗi trùng khoá.

**Nguyên nhân.** Số được cấp trước khi biết hàng có vào không. Ở mọi mode, số của giao dịch rollback bị mất. [S19]

**Đo** (đã chạy, `a(id PK AUTO_INCREMENT, k UNIQUE)`): sau ba hàng, một `INSERT IGNORE` trùng cả ba và một `ON DUPLICATE KEY UPDATE`, hàng mới kế tiếp nhận `id=8`. Với `TINYINT UNSIGNED`, sau khi tới 255 lệnh chèn kế tiếp báo `Duplicate entry '255'`, một thông báo dễ làm người trực đi tìm lỗi trùng dữ liệu.

**Phát hiện.**

```sql
SELECT * FROM sys.schema_auto_increment_columns ORDER BY auto_increment_ratio DESC;
```

View này cho tỷ lệ đã dùng trên miền của kiểu. Lưu ý `information_schema_stats_expiry` mặc định 86400 giây (quan sát trên 8.0.46), số liệu có thể cũ; đặt 0 khi cần số hiện tại.

**Xử lý.** Dùng `BIGINT` từ đầu cho bảng tăng trưởng. Với upsert tần suất cao, cân nhắc `UPDATE` trước rồi mới `INSERT` khi không có hàng nào khớp. Cảnh báo ở ngưỡng 70 %.

> [!question]- Hiểu lầm: "`ORDER BY id` là thứ tự commit"
> Số được cấp lúc insert; giao dịch lấy số nhỏ có thể commit sau. Consumer đọc `WHERE id > last_id` sẽ bỏ sót. Đây là suy luận từ cơ chế cấp số ◇ (chưa chạy lab hai phiên).

> [!question]- Tự kiểm: vì sao mode 0 không chữa được khoảng trống do rollback?
> Khoá `AUTO-INC` nhả ở cuối câu lệnh, không phải cuối giao dịch; số đã cấp không được trả lại. [S19]

### 9.4 Index trên biểu thức không được dùng

**Hiện tượng.** Đã tạo functional index, `EXPLAIN` vẫn `ALL`.

**Nguyên nhân.** Optimizer chỉ thay biểu thức bằng cột sinh khi biểu thức **giống hệt** và **cùng kiểu kết quả**; `1 + f1` không khớp `f1 + 1`. Áp dụng cho `=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN()`. [S27]

**Đo** (đã chạy, index `((price*qty*2))`, `price DECIMAL(12,2)`):

| `WHERE` | `key` |
|---|---|
| `price*qty*2 = 20.00` hoặc `= 20.0` | `fx` |
| `price*qty*2 = 20` | không |
| `qty*price*2 = 20.00` | không |
| `2*(price*qty) = 20.00` | không |

**Giới hạn.** Không có suy luận đại số.

**Phát hiện.** `EXPLAIN` từng biến thể câu lệnh mà ORM thật sự sinh ra, gồm cả kiểu của tham số bind.

**Xử lý.** Đặt tên cột sinh và để ứng dụng truy vấn theo **tên cột**. Với JSON, bọc `JSON_UNQUOTE` trong định nghĩa. [S27]

> [!question]- Tự kiểm: vì sao literal `20` làm mất index?
> Kiểu của vế so không trùng kiểu `DECIMAL` của biểu thức; quan sát này khớp với điều kiện "cùng kiểu kết quả". [S27]

### 9.5 Một xu lệch khi cộng nhiều dòng

**Hiện tượng.** Tổng các dòng đã làm tròn khác làm tròn của tổng.

**Nguyên nhân.** Hai thứ tự phép tính khác nhau; thêm vào đó insert vào cột `DECIMAL` cắt bớt số lẻ chỉ với Note. [S7]

**Đo** (đã chạy): chèn `2.675` vào `DECIMAL(10,2)` lưu `2.68`, không lỗi.

**Phát hiện.** Bật kiểm tra warning ở tầng ứng dụng; đối soát `SUM(ROUND(x,2))` với `ROUND(SUM(x),2)`.

**Xử lý.** Lưu số trung gian với scale cao hơn scale hiển thị, quy định **một** nơi làm tròn và kiểu làm tròn, từ chối ở tầng ghi nếu `BigDecimal.scale()` vượt scale cột.

> [!question]- Tự kiểm: chuyển sang strict mode có chặn được việc cắt số lẻ không?
> Không. Tài liệu nói đó là Note, kể cả ở strict. [S7]

### 9.6 `UNSIGNED` làm hỏng báo cáo chênh lệch

**Hiện tượng.** Câu `SELECT stock - reserved` lỗi đúng ở những hàng cần phát hiện nhất.

**Nguyên nhân.** Kết quả mang kiểu `UNSIGNED` (mục 2).

**Phát hiện.** Lỗi 1690 trong log ứng dụng.

**Xử lý.** Dùng kiểu signed cộng `CHECK (stock >= 0)`; hoặc `CAST` hai vế. Bật `NO_UNSIGNED_SUBTRACTION` cho cả server là đổi ngữ nghĩa toàn cục, cần rà mọi câu lệnh.

> [!question]- Tự kiểm: `UPDATE` cột unsigned xuống âm ở strict mode cho gì?
> Lỗi, cột giữ nguyên. [S3]

---

## 10. So với PostgreSQL

Phần này là kiến thức nền, chưa đối chiếu trong phiên này ◇: PostgreSQL không có `UNSIGNED`; `timestamptz` lưu thời điểm UTC với miền rộng hơn nhiều so với 2038; sequence của identity cũng tạo khoảng trống khi rollback. Phần kiểu dữ liệu của PostgreSQL xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41]]. Khi di chuyển schema, ba chỗ phải đặt lại là `UNSIGNED`, ánh xạ `DATETIME`/`TIMESTAMP`, và khoá chính (PostgreSQL dùng heap, không có clustered index bắt buộc).

---

## 11. Lab tự chạy

> [!info] Đã chạy thật trên MySQL 8.0.46, ngày 2026-12-24

```sql
CREATE DATABASE d18; USE d18;
SET time_zone='+07:00';
CREATE TABLE t(id INT PRIMARY KEY, ts TIMESTAMP NULL, dt DATETIME NULL);
INSERT INTO t VALUES(1,'2026-12-31 23:59:59.7','2026-12-31 23:59:59.7'),
                    (2,'2026-06-01 10:00:00','2026-06-01 10:00:00');
SET time_zone='+00:00'; SELECT * FROM t;

CREATE TABLE a(id INT AUTO_INCREMENT PRIMARY KEY, k INT UNIQUE, v INT);
INSERT INTO a(k) VALUES(1),(2),(3);
INSERT IGNORE INTO a(k) VALUES(1),(2),(3);
INSERT INTO a(k) VALUES(1) ON DUPLICATE KEY UPDATE v=1;
INSERT INTO a(k) VALUES(4); SELECT * FROM a;   -- id của k=4 là 8
```

Phần DST cần nạp bảng múi giờ trước (`mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql mysql`).

---

## 12. Checklist

- [ ] Tiền và tỷ lệ dùng `DECIMAL` hoặc số nguyên đơn vị nhỏ nhất; không `FLOAT`/`DOUBLE`.
- [ ] `time_zone` đặt tường minh, giống nhau trên mọi node; bảng múi giờ đã nạp nếu dùng tên.
- [ ] Không có cột thời điểm tương lai nào dùng `TIMESTAMP`.
- [ ] Đã chọn precision phần lẻ có chủ đích (mặc định là 0, làm tròn).
- [ ] Khoá chính ngắn, tăng dần; `BIGINT` cho bảng tăng nhanh; có cảnh báo cạn số.
- [ ] Không dùng `id` làm số chứng từ liên tục hay con trỏ thứ tự commit.
- [ ] Cột sinh được truy vấn theo tên; đã `EXPLAIN` câu lệnh do ORM sinh.
- [ ] Thêm cột `STORED` vào bảng lớn được lên kế hoạch như một lần dựng lại bảng.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]
- [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản hiện hành | S1 |
| `sql_mode`, tràn số, unsigned | S2, S3 |
| Số nguyên, thuộc tính deprecated | S4, S5 |
| `DECIMAL`, làm tròn, phép chia, float | S6–S9 |
| Thời gian, múi giờ, offset, khởi tạo tự động | S10–S15, S26 |
| Giới hạn hàng, `ENUM`, `CHECK` | S16–S18 |
| `AUTO_INCREMENT` | S19 |
| Generated column, online DDL, khớp biểu thức | S20–S22, S27 |
| Khoá chính, UUID, GIPK | S23–S25 |

- **S1** https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **S2** https://dev.mysql.com/doc/refman/8.4/en/sql-mode.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/out-of-range-and-overflow.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/integer-types.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/numeric-type-attributes.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/precision-math-decimal-characteristics.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/precision-math-rounding.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/arithmetic-functions.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/problems-with-float.html
- **S10** https://dev.mysql.com/doc/refman/8.4/en/storage-requirements.html
- **S11** https://dev.mysql.com/doc/refman/8.4/en/datetime.html
- **S12** https://dev.mysql.com/doc/refman/8.4/en/fractional-seconds.html
- **S13** https://dev.mysql.com/doc/refman/8.4/en/time-zone-support.html
- **S14** https://dev.mysql.com/doc/refman/8.4/en/date-and-time-literals.html
- **S15** https://dev.mysql.com/doc/refman/8.4/en/timestamp-initialization.html
- **S16** https://dev.mysql.com/doc/refman/8.4/en/column-count-limit.html
- **S17** https://dev.mysql.com/doc/refman/8.4/en/enum.html
- **S18** https://dev.mysql.com/doc/refman/8.4/en/create-table-check-constraints.html
- **S19** https://dev.mysql.com/doc/refman/8.4/en/innodb-auto-increment-handling.html
- **S20** https://dev.mysql.com/doc/refman/8.4/en/create-table-generated-columns.html
- **S21** https://dev.mysql.com/doc/refman/8.4/en/create-table-secondary-indexes.html
- **S22** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html
- **S23** https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
- **S24** https://dev.mysql.com/doc/refman/8.4/en/miscellaneous-functions.html
- **S25** https://dev.mysql.com/doc/refman/8.4/en/create-table-gipks.html
- **S26** https://dev.mysql.com/doc/refman/8.4/en/date-and-time-functions.html
- **S27** https://dev.mysql.com/doc/refman/8.4/en/generated-column-index-optimizations.html

> Lưu ý trung thực: (1) Lab chỉ trên 8.0.46; hành vi trên 8.4/9.7 chưa chạy. (2) ◇ chưa kiểm chứng: `long` nhanh hơn `BigDecimal`; hành vi giá trị khi `ALTER` từ `TIMESTAMP` sang `DATETIME`; thứ tự commit khác thứ tự `id`; toàn bộ mục 10. (3) Các mục "Xử lý" và bảng so `DECIMAL`/`BIGINT` là khuyến nghị thiết kế của bài. (4) Hình `DECIMAL` minh hoạ cách chia nhóm, không khẳng định thứ tự byte chính xác trên đĩa.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
