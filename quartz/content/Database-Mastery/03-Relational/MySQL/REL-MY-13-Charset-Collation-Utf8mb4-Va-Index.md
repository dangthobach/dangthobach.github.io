---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, mysql, charset, collation, utf8mb4, unicode, indexing]
aliases: [MySQL collation, utf8mb4_0900_ai_ci, illegal mix of collations, utf8mb3]
---

# REL-MY-13 — Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index

> **Bài này dành cho ai?** Bạn từng gặp `Illegal mix of collations`, một join đột nhiên không dùng index, hay hai tên khác dấu bị báo trùng khoá, và muốn biết luật đằng sau.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Byte, ký tự và trọng số so sánh khác nhau thế nào?
> 2. Vì sao `'ma' = 'má'` là đúng ở cấu hình mặc định?
> 3. Khi hai vế khác collation, ai thắng?
> 4. Vì sao đổi charset một bảng làm join chậm đi hàng trăm lần?
> 5. Dữ liệu "Ã " lạ trong bảng từ đâu ra?
> 6. Chuyển `utf8mb3` sang `utf8mb4` chặn ghi hay không?

> [!summary] TL;DR
> 1. Charset quy định **mã hoá byte**; collation quy định **thứ tự và đẳng thức**.
> 2. Mặc định `utf8mb4_0900_ai_ci`: bỏ qua dấu và hoa thường, `NO PAD`.
> 3. `UNIQUE`, `GROUP BY`, `ORDER BY` và B-tree đều dùng đẳng thức của collation.
> 4. Index chỉ dùng được khi phép so sánh giữ nguyên collation và kiểu của cột.
> 5. `utf8mb3` đã deprecated và không chứa được ký tự ngoài BMP.
> 6. Client khai sai charset tạo dữ liệu mã hoá hai lần mà nhìn từ chính client đó vẫn đúng.

---

## 0. Ẩn dụ: bộ quy tắc của người xếp danh bạ

Cùng một chồng thẻ tên, người xếp danh bạ quyết định "Ma" và "Má" là một hay hai, đứng trước hay sau. Mục lục (index) được xếp đúng theo quy tắc đó. Đổi người xếp thì mục lục cũ không dùng để tra theo quy tắc mới được.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Theo tài liệu 8.4 LTS. Lab: **MySQL 8.0.46**, `character_set_server=utf8mb4`, `collation_server=utf8mb4_0900_ai_ci`, `sql_mode` có `STRICT_TRANS_TABLES`. Chưa chạy trên 8.4.

---

## 2. Ba lớp khác nhau

| Lớp | Câu hỏi | Ví dụ với 'á' |
|---|---|---|
| Code point | ký tự Unicode nào | U+00E1, hoặc `a` + U+0301 |
| Encoding (charset) | lưu thành byte gì | `C3 A1` hoặc `61 CC 81` |
| Collation | bằng ai, đứng đâu | tuỳ quy tắc |

### 2.1 `utf8mb4` và `utf8mb3`

`utf8mb3` chỉ chứa ký tự BMP, tối đa 3 byte; đã deprecated, còn được hỗ trợ suốt vòng đời 8.0 và 8.4. Ứng dụng mới nên dùng `utf8mb4`. [S1] Tên `utf8` là alias cũ của `utf8mb3`. [S1]

Đã chạy: chèn `'x😀'` vào cột `utf8mb3` ở strict mode báo lỗi 1366. Tắt strict mode, `'y😀z'` được lưu thành `y?z` (hex `793F7A`) kèm warning: **mất dữ liệu vĩnh viễn**.

### 2.2 Đọc tên collation

`utf8mb4_vi_0900_as_cs`: charset, ngôn ngữ, phiên bản thuật toán (UCA 9.0.0), `as`/`ai` (nhạy dấu hay không), `cs`/`ci` (nhạy hoa thường hay không). [S2]

- Collation dựa trên UCA 9.0.0 trở lên là **NO PAD**: khoảng trắng cuối có nghĩa. Các collation cũ là **PAD SPACE**. [S2]
- `utf8mb4_bin` và `utf8mb4_0900_bin` cùng thứ tự, khác ở padding; tài liệu cho biết bản `0900_bin` nhanh hơn nhiều. [S2]
- `utf8mb4_general_ci` là collation đơn giản hoá đời cũ. `utf8mb4_unicode_ci` dựa trên UCA 4.0.0, hỗ trợ dấu kết hợp không đầy đủ; tài liệu nêu đích danh tiếng Việt chịu ảnh hưởng. [S2]

---

## 3. Đẳng thức theo trọng số

![[Database-Mastery/assets/dbm-rel-my-13-trong-so.svg]]

Collation biến mỗi chuỗi thành chuỗi **trọng số** nhiều mức: chữ cái gốc, rồi dấu, rồi hoa thường. `_ai_ci` chỉ nhìn mức một. Hàm `WEIGHT_STRING()` cho thấy điều này (đã chạy):

```
a  (0900_ai_ci) → 1C47
á  (0900_ai_ci) → 1C47
á  (0900_as_cs) → 1C47 0000 0020 0024 0000 0002 0002
```

Kết quả lab với tiếng Việt:

| Phép so | `0900_ai_ci` | `vi_0900_ai_ci` | `vi_0900_as_cs` |
|---|---|---|---|
| `'a' = 'â'`, `'a' = 'ă'` | đúng | sai | sai ◇ |
| `'d' = 'đ'`, `'o' = 'ơ'` | đúng | sai | sai ◇ |
| `'ma' = 'má'` | đúng | **đúng** | sai |
| `'a' = 'A'` | đúng | đúng | sai |

(Ô ◇ suy từ định nghĩa `as`; lab chỉ chạy `'ma'/'má'` và `'a'/'A'` cho `vi_0900_as_cs`.)

`vi_0900_ai_ci` coi `â`, `ă`, `đ`, `ơ` là chữ cái riêng nhưng vẫn **bỏ qua thanh điệu**. Đó là lựa chọn hợp cho tìm kiếm, không hợp cho khoá định danh.

Hai bất ngờ khác (đã chạy):

| Phép so | `0900_ai_ci` | `general_ci` | `bin` |
|---|---|---|---|
| `'á'` dựng sẵn = `a` + dấu rời (NFC vs NFD) | đúng | sai | sai |
| `'ß' = 'ss'` | đúng | sai | |
| `'😀' = '😁'` | sai | **đúng** | |

---

## 4. Collation của biểu thức

### 4.1 Từ client tới cột

Server chuyển câu lệnh từ `character_set_client` sang `character_set_connection`, và trả kết quả theo `character_set_results`. `SET NAMES x` đặt cả ba; ký tự không có trong tập đích có thể mất khi chuyển. [S3]

### 4.2 Coercibility: ai thắng

Mỗi toán hạng có một số ưu tiên, **số nhỏ thắng** [S4]:

| Giá trị | Nguồn collation |
|---|---|
| 0 | `COLLATE` tường minh |
| 1 | nối hai chuỗi khác collation |
| 2 | cột, tham số routine, biến cục bộ |
| 3 | hằng hệ thống như `USER()` |
| 4 | literal |
| 5 | số, thời gian |
| 6 | `NULL` |

Hoà nhau thì: cùng là Unicode (hoặc cùng không Unicode) là lỗi `Illegal mix of collations`; một bên Unicode một bên không thì bên Unicode thắng; cùng charset mà một bên `_bin` thì `_bin` thắng. [S4]

Nhờ literal (4) thua cột (2), `WHERE code = 'C5'` dùng collation của cột và đi được index.

---

## 5. Collation và B-tree

Index được sắp theo trọng số của collation cột. Muốn dò cây, giá trị tìm phải được so bằng đúng quy tắc đó.

**Đo** (đã chạy, bảng `a(code utf8mb4_0900_ai_ci PRIMARY KEY)`, 1 000 hàng):

| Điều kiện | `type` trong `EXPLAIN` | `rows` |
|---|---|---|
| `code = 'C5'` | `const` | 1 |
| `code = 5` | `index` (quét cả index) | 1000 |
| `code = 'C5' COLLATE utf8mb4_0900_as_cs` | `index` | 1000 |
| `code = 'C5' COLLATE utf8mb4_bin` | `range` | 1 |

Dòng 2: so cột chuỗi với số là so bằng `double`, vì nhiều chuỗi (`'5'`, `' 5'`, `'5a'`) cùng đổi ra 5, nên không dò index được. [S5] Dòng 4 là quan sát trên 8.0.46, đừng coi là bảo đảm chung; muốn so phân biệt hoa thường thường xuyên thì khai collation đó ngay trên cột.

Độ dài cũng bị charset chi phối: giới hạn khoá index là 3072 byte với row format `DYNAMIC` và page 16 KB (767 byte với `COMPACT`/`REDUNDANT`). [S6] `utf8mb4` tính tối đa 4 byte mỗi ký tự: `UNIQUE(VARCHAR(768))` tạo được, `VARCHAR(769)` báo lỗi 1071 (đã chạy).

---

## 6. Những vấn đề hóc búa

### 6.1 `UNIQUE` từ chối hai giá trị "khác nhau"

**Hiện tượng.** Đăng ký username `má` bị báo trùng với `ma`.

**Nguyên nhân.** Unique index kiểm đẳng thức theo collation (mục 3).

**Đo** (đã chạy): trên `UNIQUE(name)`, chèn `'ma'` thành công; `'má'` và `'MA'` lỗi 1062; `'ma '` (có khoảng trắng cuối) lại **thành công** vì NO PAD.

**Cách hệ thống xử lý và giới hạn.** MySQL làm đúng luật đã khai. Nó không chuẩn hoá khoảng trắng.

**Phát hiện.** Trước khi đổi collation:

```sql
SELECT name COLLATE utf8mb4_0900_ai_ci AS k, COUNT(*) FROM t GROUP BY k HAVING COUNT(*) > 1;
```

**Xử lý.** Chọn collation theo **nghĩa của cột**: mã, token, hash dùng `_bin`; tên để tìm kiếm dùng `_ai_ci`; định danh phải phân biệt dấu dùng `_as_cs` hoặc `_as_ci`. `TRIM` ở tầng ghi.

> [!question]- Hiểu lầm: "`utf8mb4` là đủ để phân biệt tiếng Việt"
> Charset chỉ lưu được; phân biệt hay không do collation.

> [!question]- Tự kiểm: cột lưu mã đơn `AbC1` và `abc1` là hai đơn. Collation?
> `utf8mb4_0900_bin` (hoặc `ascii_bin` nếu chắc chỉ có ASCII ◇).

### 6.2 `Illegal mix of collations` sau nâng cấp

**Hiện tượng.** Join giữa bảng cũ và bảng mới lỗi 1267.

**Nguyên nhân.** Bảng cũ còn `utf8mb4_general_ci` (hoặc khai tường minh), bảng mới lấy mặc định `0900_ai_ci`. Hai cột cùng coercibility 2, cùng Unicode: lỗi.

**Đo** (đã chạy): `a JOIN b ON a.code=b.code` lỗi 1267 với cả `STRAIGHT_JOIN`.

**Giới hạn.** MySQL không tự chọn một bên.

**Phát hiện.**

```sql
SELECT collation_name, COUNT(*) FROM information_schema.columns
WHERE table_schema='app' AND collation_name IS NOT NULL GROUP BY 1;
```

**Xử lý.** Thống nhất collation. `ON a.code = b.code COLLATE ...` chỉ là vá tạm: cột bị ép collation có thể mất index.

> [!question]- Tự kiểm: vì sao `WHERE b.code = 'x'` không lỗi dù session là `0900_ai_ci`?
> Cột (2) thắng literal (4).

### 6.3 Join mất index vì khác charset

**Hiện tượng.** Một bảng được chuyển sang `utf8mb4`, bảng kia còn `utf8mb3`; API join từ mili giây thành giây.

**Nguyên nhân.** Không lỗi, vì bên Unicode rộng hơn thắng: server bọc `CONVERT` quanh cột `utf8mb3`. Cột bị bọc hàm thì index của **nó** không dò được.

![[Database-Mastery/assets/dbm-rel-my-13-convert-index.svg]]

**Đo** (đã chạy, `a` mb4, `c` mb3, mỗi bảng 1 000 hàng):

| Câu lệnh | Plan | cost |
|---|---|---|
| `c STRAIGHT_JOIN a` | quét `c`, tra `a` bằng PRIMARY | 451 |
| `a STRAIGHT_JOIN c` | hash join, quét cả hai | 100 103 |
| `a JOIN c ... WHERE a.code='C5'` | quét toàn index của `c` | 101 |

**Giới hạn.** Chiều join chỉ cứu được khi bảng `utf8mb3` làm bảng dẫn.

**Phát hiện.** `EXPLAIN` rồi `SHOW WARNINGS`: lab nhận cảnh báo 1739 nói không dùng được `ref`/`range` trên index `code` do chuyển collation.

**Xử lý.** Chuyển cả hai bảng cùng một đợt; rà cả cột của foreign key, tham số routine và bảng tạm.

> [!question]- Tự kiểm: thêm index thứ hai trên `c.code` có giúp không?
> Không. Index nào cũng sắp theo collation của cột.

### 6.4 Mã hoá hai lần

**Hiện tượng.** Trong bảng là `HÃ ` thay vì `Hà`, nhưng ứng dụng cũ vẫn hiển thị đúng.

**Nguyên nhân.** Client gửi byte UTF-8 nhưng khai `latin1`. Server tin lời khai, coi mỗi byte là một ký tự rồi mã sang `utf8mb4`. Đọc qua cùng client thì phép chuyển ngược che mất lỗi.

**Đo** (đã chạy): chèn `Hà` với `--default-character-set=latin1`; hex lưu là `48C383C2A0` (5 byte, 3 ký tự) thay vì `48C3A0`. Client `utf8mb4` thấy chữ hỏng; client `latin1` thấy đúng.

**Giới hạn.** Server không phát hiện được: chuỗi byte nào cũng là `latin1` hợp lệ.

**Phát hiện.** `HEX()` và so `LENGTH` với `CHAR_LENGTH`; tìm mẫu byte `C383`.

**Xử lý.** Sửa client trước, rồi sửa dữ liệu bằng `CONVERT(CAST(CONVERT(s USING latin1) AS BINARY) USING utf8mb4)` trên bản sao và kiểm từng nhóm ◇. Chạy nhầm lên dữ liệu đúng sẽ phá nó.

> [!question]- Tự kiểm: vì sao không sửa bằng `ALTER TABLE ... CONVERT TO`?
> Lệnh đó chuyển **ký tự** hiện có sang charset khác, giữ nguyên chữ hỏng.

### 6.5 Chuyển `utf8mb3` sang `utf8mb4` trên bảng lớn

**Hiện tượng.** `ALTER ... CONVERT TO CHARACTER SET utf8mb4` chặn ghi.

**Nguyên nhân.** Cột phải đổi độ rộng byte; bảng và index được dựng lại.

**Theo tài liệu:** `CONVERT TO` dùng được `INPLACE`, rebuild nếu mã hoá khác, **không** cho DML đồng thời. [S7]

**Đo** (đã chạy 8.0.46) cho thấy điều kiện hẹp hơn:

| Bảng | `ALGORITHM=INPLACE` |
|---|---|
| `VARCHAR(10)` không index | được, kể cả `LOCK=NONE` |
| `VARCHAR(10)` có index trên cột | lỗi 1846, phải `COPY` |
| `VARCHAR(63)` không index | được |
| `VARCHAR(64)` không index | lỗi 1846 |

Ranh giới 63/64 khớp với việc số byte tối đa vượt 255 khiến tiền tố độ dài tăng từ 1 lên 2 byte ◇. Kết quả `LOCK=NONE` được chấp nhận trái với bảng tài liệu; hãy thử trên đúng bản và schema của bạn thay vì tin một trong hai.

**Xử lý.** Ghi tường minh `ALGORITHM`/`LOCK` để lệnh thất bại sớm; bảng lớn thì dùng gh-ost hoặc pt-osc (REL-MY-07); kiểm giới hạn index trước (mục 5).

> [!question]- Tự kiểm: đổi `ALTER TABLE t CHARACTER SET utf8mb4` (không `CONVERT`) làm gì?
> Đổi **mặc định** cho cột thêm sau; cột cũ giữ nguyên ◇.

### 6.6 Sắp xếp và phân trang theo collation khác index

**Hiện tượng.** `ORDER BY name COLLATE utf8mb4_vi_0900_ai_ci LIMIT 20` chậm dù có index trên `name`.

**Nguyên nhân.** Index theo collation của cột; thứ tự khác buộc filesort toàn bộ ◇.

**Xử lý.** Khai cột bằng collation cần hiển thị, hoặc thêm generated column hay functional index với collation thứ hai ◇. Nhớ rằng `_ai` tạo nhiều giá trị "bằng nhau", phân trang cần thêm khoá chính làm tie-breaker.

> [!question]- Tự kiểm: keyset `WHERE name > ?` dưới `_ai_ci` bỏ sót gì?
> Mọi tên chỉ khác dấu hoặc hoa thường với tên cuối trang; dùng `(name, id) > (?, ?)`.

---

## 7. Chọn collation theo cột và quy trình chuyển đổi

### 7.1 Bảng quyết định

| Loại cột | Đề xuất | Vì sao | Cái giá |
|---|---|---|---|
| Khoá nghiệp vụ, mã đơn, token | `utf8mb4_0900_bin` | đẳng thức theo byte, không có "trùng bất ngờ" | tìm kiếm phải đúng hoa thường |
| Email, username | `0900_ai_ci` hoặc `0900_as_ci` | chọn theo việc dấu có phân biệt người dùng hay không | cần `TRIM` và chuẩn hoá ở tầng ghi |
| Họ tên để tìm kiếm tiếng Việt | `utf8mb4_vi_0900_ai_ci` | giữ chữ cái riêng, bỏ qua thanh điệu | không dùng làm khoá duy nhất được |
| Danh sách cần thứ tự từ điển tiếng Việt chặt | `utf8mb4_vi_0900_as_cs` | phân biệt cả thanh điệu và hoa thường | người gõ không dấu sẽ không tìm ra |

Một cột phục vụ hai nhu cầu (tìm không dấu và định danh có dấu) thì nên thành hai cột: cột gốc và cột sinh ra (generated) mang collation tìm kiếm, mỗi cột một index ◇. Đánh đổi là thêm một B-tree phải cập nhật mỗi lần ghi.

Lưu ý với pattern `LIKE`: phép khớp cũng chạy theo collation, nên `LIKE 'ma%'` dưới collation `_ai_ci` trả cả `Má...` lẫn `Mã...` ◇. Đó thường là điều người tìm kiếm muốn, nhưng là lỗi nếu dùng `LIKE` để gom theo tiền tố mã.

### 7.2 Quy trình chuyển bộ mã

1. **Kiểm kê**: liệt kê charset và collation của mọi cột, tham số routine, và mặc định của database.
2. **Tìm rủi ro độ dài**: cột `VARCHAR(n)` nằm trong index mà `4n` cộng các cột khác vượt 3072 byte.
3. **Dò trùng** dưới collation đích cho mọi unique key (truy vấn ở mục 6.1). Collation đích có thể gộp những giá trị trước đây khác nhau.
4. **Nhóm theo quan hệ join**: các bảng join với nhau đổi trong cùng một đợt, kể cả bảng ít dùng.
5. **Chạy thử trên bản sao** với đúng `ALGORITHM`/`LOCK` để biết lệnh có bị từ chối hay không, và đo thời gian rebuild.
6. **Đổi client** sang `utf8mb4` trước hoặc cùng lúc; client còn khai `utf8mb3` sẽ không gửi và nhận được ký tự 4 byte.
7. **Xác nhận sau đổi**: chạy `EXPLAIN` cho các join nóng, đếm cảnh báo 1739, so số hàng và checksum theo cột.

Với foreign key, cột con và cột cha phải cùng charset và collation ◇, nên bước 4 là bắt buộc chứ không chỉ là tối ưu. Kế hoạch quay lui cũng cần viết trước: sau khi ứng dụng đã ghi emoji, chuyển ngược về `utf8mb3` sẽ lỗi hoặc mất ký tự.

---

## 8. So với PostgreSQL

PostgreSQL mặc định dùng collation **deterministic**: hai chuỗi khác byte thì không bằng nhau, nên `UNIQUE` phân biệt hoa thường; muốn không phân biệt phải dùng nondeterministic collation ICU hoặc index trên `lower()` ◇. MySQL mặc định ngược lại. Di chuyển dữ liệu giữa hai hệ phải dò trùng khoá trước (mục 6.1) và dò lỗi "tìm không ra" theo chiều kia.

---

## 9. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24.

```sql
SELECT 'ma'='má', 'd'='đ', 'a'='a ';                       -- 1, 1, 0
SET NAMES utf8mb4 COLLATE utf8mb4_vi_0900_ai_ci;
SELECT 'ma'='má', 'd'='đ';                                 -- 1, 0
CREATE TABLE a(code VARCHAR(20) PRIMARY KEY);
CREATE TABLE c(id INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(20) CHARACTER SET utf8mb3, KEY(code));
-- nạp 1000 mã giống nhau vào hai bảng rồi:
EXPLAIN FORMAT=TREE SELECT * FROM a STRAIGHT_JOIN c ON c.code=a.code;
SHOW WARNINGS;
```

---

## 10. Checklist

- [ ] Toàn schema dùng một charset (`utf8mb4`) và quy ước collation theo loại cột.
- [ ] Connection string khai đúng charset; test có ký tự tiếng Việt và emoji đọc lại bằng client khác.
- [ ] Cột định danh dùng `_bin`; đã quyết định có bỏ qua dấu cho tên hay không.
- [ ] Chuẩn hoá Unicode (NFC) và `TRIM` ở tầng ghi.
- [ ] Đã dò trùng trước khi đổi collation; đổi cả hai phía của join cùng đợt.
- [ ] `sql_mode` strict để không mất ký tự âm thầm.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| `utf8mb3` | S1 |
| Tên collation, UCA, padding, `bin`, tiếng Việt với UCA 4.0.0 | S2 |
| Ba biến charset của connection | S3 |
| Coercibility | S4 |
| So chuỗi với số | S5 |
| Giới hạn khoá index | S6 |
| Online DDL cho charset | S7 |

- **S1** https://dev.mysql.com/doc/refman/8.4/en/charset-unicode-utf8mb3.html
- **S2** https://dev.mysql.com/doc/refman/8.4/en/charset-unicode-sets.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/charset-connection.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/charset-collation-coercibility.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/type-conversion.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/innodb-limits.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46. (2) ◇ chưa kiểm chứng: hai ô của `vi_0900_as_cs`; công thức sửa mã hoá hai lần; lý do ranh giới 63/64; hành vi `ALTER ... CHARACTER SET`; filesort khi `ORDER BY COLLATE`; phần PostgreSQL; `ascii_bin`; cột sinh cho tìm kiếm, `LIKE` theo collation, ràng buộc charset của foreign key. (3) Lỗi 1846 và việc `LOCK=NONE` được chấp nhận là quan sát, lệch với bảng tài liệu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-14-Stored-Procedure-Function-Trigger-Event-View|REL-MY-14 Procedure, function, trigger, event, view]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
