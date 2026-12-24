---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, mysql, json, fulltext, spatial, indexing]
aliases: [MySQL JSON, multi-valued index, MySQL fulltext, MySQL spatial index, partial JSON update]
---

# REL-MY-15 — JSON, full-text và spatial

> **Bài này dành cho ai?** Bạn quen `jsonb`, `tsvector` và PostGIS, và cần biết ba tính năng tương ứng của MySQL làm việc ra sao bên trong, giới hạn ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Khi nào sửa một trường JSON không phải ghi lại cả document?
> 2. Vì sao functional index trên `->>` không được dùng?
> 3. Index mảng JSON hoạt động thế nào?
> 4. Vì sao hàng vừa chèn chưa tìm được bằng `MATCH`?
> 5. Vì sao tìm "ăn" không ra gì?
> 6. Vì sao spatial index có đó mà vẫn quét bảng?

> [!summary] TL;DR
> 1. `JSON` lưu dạng nhị phân; partial update chỉ xảy ra khi **đủ mọi** điều kiện.
> 2. Không index trực tiếp cột JSON: dùng generated column, functional index, hoặc multi-valued index.
> 3. Functional index chỉ được dùng khi biểu thức và **collation** khớp.
> 4. FULLTEXT cập nhật lúc commit, xoá chỉ đánh dấu.
> 5. Mặc định từ ngắn hơn 3 ký tự và stopword không được index.
> 6. Spatial index chỉ được optimizer dùng khi cột khai `SRID`.

---

## 0. Ẩn dụ: ba loại mục lục phụ

JSON giống phong bì nhiều ngăn có bảng chỉ ngăn ở ngoài; full-text là mục từ cuối sách; spatial là bản đồ chia ô. Cả ba đều là cấu trúc phụ, có luật riêng về việc khi nào nó được dùng.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Theo tài liệu 8.4 LTS. Lab: **MySQL 8.0.46**. Chưa chạy trên 8.4; riêng phần spatial có thay đổi ở 8.4 (mục 5).

---

## 2. JSON: định dạng và cập nhật

Server lưu `JSON` ở dạng nhị phân, tra được khoá hoặc phần tử mảng mà không phải đọc các giá trị đứng trước. Khi phân tích chuỗi: khoá trùng thì **khoá cuối thắng**, khoá được sắp lại, khoảng trắng bị bỏ. [S1] Đã chạy: `'{"b":1,"a":1,"b":2}'` thành `{"a": 1, "b": 2}`. Vậy cột JSON không giữ nguyên văn: đừng dùng nó để lưu payload cần kiểm chữ ký.

Kích thước bị chặn bởi `max_allowed_packet`; chỗ chiếm tương đương `LONGTEXT`/`LONGBLOB`. [S1]

### 2.1 Partial in-place update

![[Database-Mastery/assets/dbm-rel-my-15-partial-update.svg]]

Cần **tất cả** [S1]:

1. Cột kiểu `JSON`.
2. Dùng `JSON_SET`, `JSON_REPLACE` hoặc `JSON_REMOVE`; gán thẳng chuỗi mới thì không.
3. Nguồn và đích là cùng một cột.
4. Chỉ thay giá trị đang có, không thêm phần tử.
5. Giá trị mới không lớn hơn chỗ cũ (có thể tận dụng chỗ trống do lần sửa trước; xem `JSON_STORAGE_FREE`).

Trên binlog, `binlog_row_value_options=PARTIAL_JSON` ghi phần thay đổi ở dạng gọn; đó là chuyện tách biệt với việc sửa tại chỗ trong bảng. [S1]

---

## 3. Index cho JSON

### 3.1 Generated column và functional index

Cột JSON không index trực tiếp được; index trên giá trị trích ra. [S1]

Cái bẫy nằm ở collation: `CAST(... AS CHAR)` cho `utf8mb4_0900_ai_ci`, còn `->>` (tức `JSON_UNQUOTE`) cho `utf8mb4_bin`. Optimizer chỉ nhận ra index khi collation khớp. [S2]

**Đo** (đã chạy, 1 000 hàng):

| Index | Điều kiện | Kế hoạch |
|---|---|---|
| `(CAST(data->>'$.name' AS CHAR(30)))` | `data->>'$.name' = 'User7'` | **quét bảng** |
| cùng index | `CAST(data->>'$.name' AS CHAR(30)) = 'user7'` | index lookup, không phân biệt hoa thường |
| `(CAST(...) COLLATE utf8mb4_bin)` | `data->>'$.name' = 'User7'` | index lookup, phân biệt hoa thường |

Hai cách sửa cho kết quả **khác nhau về ngữ nghĩa** (dòng 2 khớp `user7` với `User7`).

### 3.2 Multi-valued index

Index thường: một hàng một entry. Multi-valued: một hàng **nhiều** entry, mỗi phần tử mảng một cái. [S2]

```sql
ALTER TABLE e ADD INDEX i_z((CAST(data->'$.zips' AS UNSIGNED ARRAY)));
SELECT * FROM e WHERE 5007 MEMBER OF(data->'$.zips');
```

Dùng được cho `MEMBER OF`, `JSON_CONTAINS`, `JSON_OVERLAPS`. Giới hạn [S2]:

- Mỗi index chỉ một phần mảng; không làm primary key, không covering, không range scan.
- Mảng rỗng không sinh entry, nên index không tìm được hàng đó.
- Phần tử JSON `null` gây lỗi.
- Chuỗi chỉ hỗ trợ `utf8mb4_0900_as_cs` (hoặc `binary`).
- Tài liệu ghi việc tạo index không online, dùng `ALGORITHM=COPY`.

**Đo** (đã chạy): `MEMBER OF` đi index lookup; `JSON_EXTRACT(data,'$.zips[0]') = 7` quét bảng. Một điểm lệch: trên 8.0.46 lệnh `ALTER ... ALGORITHM=INPLACE` tạo multi-valued index **được chấp nhận**, trái với tài liệu 8.4; đừng dựa vào điều đó khi lập kế hoạch.

So với PostgreSQL: một GIN trên `jsonb` phục vụ containment cho mọi đường dẫn; MySQL cần khai **từng đường dẫn** ◇.

---

## 4. Full-text

![[Database-Mastery/assets/dbm-rel-my-15-fulltext.svg]]

### 4.1 Cấu trúc

InnoDB dùng inverted index: từ → danh sách (DOC_ID, vị trí byte). [S3]

- Sáu bảng phụ `fts_*_index_N`, chia từ theo trọng số của ký tự đầu. [S3]
- Mỗi hàng có `FTS_DOC_ID`; bảng chưa có cột này thì InnoDB thêm cột ẩn và **rebuild bảng**. Khai sẵn `FTS_DOC_ID BIGINT UNSIGNED NOT NULL` để tránh. [S3]
- Từ mới vào cache trong RAM rồi mới ghi theo lô; tìm kiếm gộp cả cache và bảng phụ. [S3]
- Xoá chỉ ghi DOC_ID vào danh sách đã xoá; `OPTIMIZE TABLE` với `innodb_optimize_fulltext_only=ON` mới dọn. [S3]
- Cập nhật index xử lý **lúc commit**. [S3]

### 4.2 Tách từ

`innodb_ft_min_token_size` trên lab là 3, stopword bật, `ngram_token_size` là 2. Đổi kích thước token cần restart, và đổi token size hay stopword đều phải **drop rồi tạo lại** index. [S4] Với tiếng Trung, Nhật có parser `ngram`, không chịu giới hạn độ dài từ kia. [S4]

---

## 5. Spatial

MySQL dùng index kiểu R-tree cho cột hình học ◇. Điều kiện để **optimizer dùng** [S5]:

- cột `NOT NULL`;
- cột khai `SRID` cụ thể, mọi giá trị cùng SRID. Thiếu khai báo thì index vẫn được duy trì nhưng bị bỏ qua.

SRID Descartes tính hộp bao phẳng, SRID địa lý tính theo mặt cầu; tài liệu cho biết trước 8.4 so sánh dùng phép Descartes và kết quả với SRID không Descartes là không xác định. [S5]

**Đo** (đã chạy, 1 000 điểm, `MBRContains(polygon, p)`):

| Cột | Kế hoạch | cost |
|---|---|---|
| `p POINT NOT NULL` | quét bảng | 101 |
| `p POINT NOT NULL SRID 0` | index range scan trên `p` | 2,06 |

`MBRContains` là kiểm theo **hộp bao**; với đa giác không phải hình chữ nhật phải lọc tiếp bằng `ST_Contains` ◇.

---

## 6. Những vấn đề hóc búa

### 6.1 Sửa một trường nhỏ, ghi cả trăm KB

**Hiện tượng.** Đổi `status` trong document lớn làm replica lag và redo tăng vọt.

**Nguyên nhân.** Một điều kiện partial update bị vi phạm, thường là giá trị mới dài hơn hoặc ORM gán cả document.

**Đo** (đã chạy, document 200 KB, theo `Innodb_os_log_written`):

| Lệnh | Redo |
|---|---|
| `JSON_SET` đổi `'NEW00'` → `'PAID0'` | khoảng 5 KB |
| `JSON_SET` sang chuỗi dài hơn | khoảng 238 KB |

Sau đó đổi sang chuỗi ngắn hơn, `JSON_STORAGE_FREE` là 25.

**Cách hệ thống xử lý và giới hạn.** MySQL tự quyết, không báo lỗi khi rơi về full update. Ngay cả partial update vẫn khoá và tạo phiên bản cho **cả hàng**: hai giao dịch sửa hai khoá JSON khác nhau vẫn chờ nhau.

**Phát hiện.** So redo/binlog trước sau; `JSON_STORAGE_SIZE`, `JSON_STORAGE_FREE`.

**Xử lý.** Trường đổi thường xuyên thì tách thành cột thật; dùng giá trị độ dài cố định; cấu hình ORM phát `JSON_SET` thay vì gán cả cột.

> [!question]- Hiểu lầm: "Dùng `JSON_SET` là chắc chắn partial"
> Phải đủ cả năm điều kiện.

> [!question]- Tự kiểm: thêm khoá mới bằng `JSON_SET` thì sao?
> Full update, vì thêm phần tử.

### 6.2 Index có mà không dùng

**Hiện tượng.** Đã tạo functional index, `EXPLAIN` vẫn quét bảng.

**Nguyên nhân.** Biểu thức hoặc collation trong truy vấn khác trong index (mục 3.1).

**Phát hiện.** `EXPLAIN FORMAT=TREE` in biểu thức đầy đủ; so từng ký tự với định nghĩa index, gồm cả kiểu cast.

**Xử lý.** Ưu tiên generated column đặt tên rõ, khai kiểu và collation một lần, truy vấn theo tên cột. Số và ngày phải `CAST` đúng kiểu, so chuỗi `'10' < '9'`.

> [!question]- Tự kiểm: giá trị dài hơn `CHAR(30)` thì sao?
> Cast có thể cắt hoặc báo lỗi tuỳ `sql_mode` ◇; chọn độ dài theo dữ liệu thật và thêm ràng buộc.

### 6.3 JSON thay cho schema

**Hiện tượng.** Báo cáo cần điều kiện trên mười đường dẫn; mỗi đường một index; ghi chậm dần.

**Nguyên nhân.** Không có index tổng quát; thống kê cho biểu thức không được index rất hạn chế nên optimizer đoán ◇.

**Cách hệ thống xử lý và giới hạn.** Server chỉ kiểm cú pháp; hình dạng document do bạn bảo đảm, có thể bằng `CHECK (JSON_SCHEMA_VALID(...))` ◇.

**Xử lý.** Quy tắc: trường nào tham gia join, filter, ràng buộc thì là cột; JSON dành cho phần thưa và ít truy vấn.

> [!question]- Tự kiểm: foreign key trỏ vào trường trong JSON?
> Không trực tiếp; phải trích ra cột thật hoặc stored generated column ◇.

### 6.4 Tìm kiếm thiếu kết quả

**Hiện tượng.** Tìm "ăn" không ra; tìm "the" không ra; tìm "don" lại ra "đơn".

**Nguyên nhân.** Ba luật khác nhau: độ dài token tối thiểu, stopword, và collation của cột.

**Đo** (đã chạy, bốn tài liệu):

| Tìm (boolean mode) | Số kết quả |
|---|---|
| `ăn` (2 ký tự) | 0 |
| `đơn` | 1 |
| `don` | 1 (khớp "đơn" do `_ai_ci`) |
| `the` | 0 (stopword) |
| `shipped` | 1 |

**Giới hạn.** Tách từ theo khoảng trắng và dấu câu: tiếng Việt bị tách thành **âm tiết**, "đơn hàng" là hai từ rời. Không có bộ phân tích ngôn ngữ, synonym hay ranking cấu hình sâu như search engine ◇.

**Phát hiện.** Đặt `innodb_ft_aux_table='db/table'` rồi xem `information_schema.INNODB_FT_INDEX_CACHE` và `..._INDEX_TABLE`.

**Xử lý.** Hạ `innodb_ft_min_token_size` còn 2 (restart, tạo lại index); thay danh sách stopword; muốn khớp cụm dùng `"đơn hàng"` trong boolean mode. Cần chất lượng tìm kiếm thật thì đồng bộ sang search engine.

> [!question]- Tự kiểm: chỉ đổi biến, không tạo lại index?
> Index cũ vẫn được dựng theo luật cũ. [S4]

### 6.5 Không thấy hàng của chính mình, và index phình sau khi xoá

**Hiện tượng.** Trong một giao dịch, chèn rồi `MATCH` trả 0. Sau nhiều đợt xoá, tìm chậm dần.

**Nguyên nhân.** Index full-text chỉ cập nhật lúc commit; xoá chỉ đánh dấu. [S3]

**Đo** (đã chạy): trước commit đếm 0, sau commit đếm 1; xoá hàng đó thì `INNODB_FT_DELETED` có đúng DOC_ID 6, cache vẫn còn entry.

**Cách hệ thống xử lý và giới hạn.** Đây không theo MVCC thông thường: đừng dùng `MATCH` cho logic kiểm trùng trong giao dịch.

**Xử lý.** `OPTIMIZE TABLE` với `innodb_optimize_fulltext_only=ON` theo lịch; theo dõi số DOC_ID đã xoá. Đọc lại bằng khoá chính trong cùng giao dịch.

> [!question]- Tự kiểm: nạp lô lớn nên tạo full-text index lúc nào?
> Sau khi nạp xong thường rẻ hơn ◇, đổi lại bảng không tìm được trong lúc dựng.

### 6.6 Spatial index bị bỏ qua sau di chuyển schema

**Hiện tượng.** Truy vấn "điểm trong vùng" quét toàn bảng dù có `SPATIAL INDEX`.

**Nguyên nhân.** Cột không khai `SRID` (mục 5).

**Phát hiện.** `EXPLAIN`; `SELECT DISTINCT ST_SRID(p) FROM t;`; cột `SRS_ID` trong `information_schema.ST_GEOMETRY_COLUMNS` ◇.

**Xử lý.** Chuẩn hoá dữ liệu về một SRID rồi khai trên cột và dựng lại index. Với toạ độ địa lý dùng SRID 4326, nhớ thứ tự trục theo định nghĩa SRS (vĩ độ trước) ◇.

> [!question]- Tự kiểm: tìm "10 điểm gần nhất" có dùng được R-tree không?
> Không có KNN qua index như toán tử `<->` của PostGIS ◇; lọc bằng hộp bao rồi sắp theo `ST_Distance_Sphere`.

---

## 7. Chọn công cụ

| Nhu cầu | Đủ với MySQL | Nên tách ra |
|---|---|---|
| vài thuộc tính thưa | JSON + generated column | truy vấn tự do trên mọi đường dẫn |
| tìm từ đơn giản trong tiêu đề | FULLTEXT | xếp hạng, gợi ý, tiếng Việt tách từ |
| lọc điểm theo hộp | spatial index SRID | phân tích hình học phức tạp, KNN |

---

## 8. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24.

```sql
CREATE TABLE d(id INT PRIMARY KEY, doc JSON);
INSERT INTO d VALUES (1, JSON_OBJECT('status','NEW00','blob',REPEAT('x',200000)));
SHOW GLOBAL STATUS LIKE 'Innodb_os_log_written';
UPDATE d SET doc=JSON_SET(doc,'$.status','PAID0');          -- chạy lại SHOW, rồi thử chuỗi dài hơn

CREATE TABLE f(id INT AUTO_INCREMENT PRIMARY KEY, body TEXT, FULLTEXT(body));
INSERT INTO f(body) VALUES ('đơn hàng đã giao'),('ăn uống tại chỗ'),('the order was shipped');
SELECT * FROM f WHERE MATCH(body) AGAINST('ăn' IN BOOLEAN MODE);

CREATE TABLE g(id INT AUTO_INCREMENT PRIMARY KEY, p POINT NOT NULL SRID 0, SPATIAL INDEX(p));
```

---

## 9. Checklist

- [ ] Trường nóng của JSON đã tách cột hoặc đảm bảo partial update.
- [ ] Mọi index trên JSON được xác nhận bằng `EXPLAIN`, đúng collation.
- [ ] Multi-valued index: đã xử lý mảng rỗng và `null`.
- [ ] Full-text: token size và stopword đặt **trước** khi tạo index; có lịch optimize.
- [ ] Spatial: cột `NOT NULL SRID ...`.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Định dạng JSON, chuẩn hoá, kích thước, partial update, `PARTIAL_JSON` | S1 |
| Multi-valued index, collation của functional index | S2 |
| Cấu trúc full-text | S3 |
| Token, stopword, ngram, rebuild | S4 |
| Spatial index và SRID | S5 |

- **S1** https://dev.mysql.com/doc/refman/8.4/en/json.html
- **S2** https://dev.mysql.com/doc/refman/8.4/en/create-index.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/innodb-fulltext-index.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/fulltext-fine-tuning.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/spatial-index-optimization.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46; số redo đo một lần. (2) ◇ chưa kiểm chứng: R-tree; so sánh PostgreSQL/PostGIS; thống kê cho biểu thức JSON; `JSON_SCHEMA_VALID`; foreign key với JSON; cắt chuỗi khi cast; thời điểm tạo full-text index; thứ tự trục SRID 4326; `ST_Contains`; view `ST_GEOMETRY_COLUMNS`. (3) Việc hai giao dịch sửa hai khoá JSON chờ nhau suy từ khoá mức record, chưa chạy riêng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-14-Stored-Procedure-Function-Trigger-Event-View|REL-MY-14 Procedure, function, trigger, event, view]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
