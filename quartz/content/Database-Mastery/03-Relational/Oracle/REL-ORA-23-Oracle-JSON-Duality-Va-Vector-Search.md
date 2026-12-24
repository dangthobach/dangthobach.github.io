---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, json, oson, duality-view, vector-search, hnsw, ivf, learning]
aliases: [Oracle JSON OSON, JSON Relational Duality View, Oracle AI Vector Search, HNSW transaction journal]
---

# REL-ORA-23 — JSON, JSON duality và vector search

> **Bài này dành cho ai?** Bạn đang cân nhắc để dữ liệu dạng tài liệu và embedding ngay trong Oracle thay vì thêm một document store và một vector database, và muốn biết cái giá ở mức cơ chế.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Nền: [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] (SCN, read consistency), [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]] (index).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `JSON` type khác lưu JSON trong `CLOB` ở đâu?
> 2. Ba loại index cho JSON, mỗi loại hợp câu hỏi nào?
> 3. Duality view phát hiện lost update không cần khoá bằng cách nào?
> 4. HNSW nằm trong bộ nhớ thì transaction nhìn thấy đúng dữ liệu của mình ra sao?
> 5. IVF và HNSW suy giảm theo DML theo hai kiểu nào?
> 6. Vì sao đổi metric khoảng cách làm index "biến mất" mà không báo lỗi?

> [!summary] TL;DR
> 1. `JSON` type lưu nhị phân OSON, tránh parse lại văn bản; cần `COMPATIBLE` ≥ 20.
> 2. Index: function-based trên `JSON_VALUE` (một giá trị), multivalue (mảng), JSON search index (ad hoc và full-text).
> 3. Duality view dựng tài liệu từ bảng; `etag` là hash nội dung cho optimistic concurrency.
> 4. `VECTOR` tối đa 65535 chiều (65528 với `BINARY`), format `INT8`/`FLOAT32`/`FLOAT64`/`BINARY`, dense hoặc sparse.
> 5. HNSW: đồ thị trong vector pool, thay đổi nằm trong journal; kết quả được hợp nhất theo SCN.
> 6. IVF: chia không gian thành partition, chỉ quét vài partition gần nhất; độ chính xác trôi theo DML.

---

## 0. Ẩn dụ: hồ sơ, bản in và bản đồ

Bảng quan hệ là ngăn hồ sơ gốc. Duality view là máy in ra "bộ hồ sơ đầy đủ" mỗi khi bạn xin, và khi bạn nộp bản đã sửa thì tách ra cất lại đúng ngăn. Vector index là bản đồ "ai ở gần ai": vẽ sẵn nên tra nhanh, nhưng người mới dọn tới phải ghi vào tờ ghi chú kẹp kèm cho tới lần vẽ lại.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu dùng cho bài là 26ai; hai mục (JSON type, IVF) đọc ở bản 23.
> **Phí và edition.** Tôi **không** xác minh được bảng license cho JSON, duality view và AI Vector Search (phần bảng tôi đọc không có các hàng này). Theo hiểu biết của tôi chúng có ở mọi edition ◇; kiểm [Licensing Information](https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html) trước khi quyết định. Partitioning, RAC và In-Memory dùng kèm vẫn tính phí riêng ◇.

---

## 1. JSON trong Oracle

### 1.1 OSON so với văn bản

JSON lưu trong `VARCHAR2`, `CLOB` hay `BLOB` là chuỗi ký tự chưa parse: mỗi lần truy vấn phải parse. Kiểu `JSON` lưu định dạng nhị phân **OSON**, tối ưu cho truy vấn và cập nhật ở cả server lẫn client, nên tránh parse lại. Kiểu này yêu cầu `COMPATIBLE` ≥ 20. [S1]

```sql
CREATE TABLE events (
  id      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payload JSON
);
SELECT e.payload.device.id.string()
  FROM events e
 WHERE e.payload.type.string() = 'temp';   -- cú pháp dot notation ◇
```

Giới hạn đáng nhớ: khi SQL tự so sánh hay sort giá trị `JSON` (`ORDER BY`, `GROUP BY`), kích thước mã hoá của mỗi giá trị phải dưới 32K. [S1] So sánh bên trong ngôn ngữ JSON path không bị giới hạn này. [S1]

PostgreSQL: `jsonb` cũng là nhị phân đã parse; khác biệt lớn khi vận hành là PostgreSQL tạo phiên bản hàng mới khi update, còn Oracle dùng undo (REL-ORA-02). ◇

### 1.2 Index cho JSON

| Index [S2] | Cho câu hỏi | Ghi chú |
|---|---|---|
| Function-based trên `JSON_VALUE` (B-tree/bitmap) | Lọc theo một đường dẫn scalar biết trước | Bitmap chỉ khi ít giá trị khác nhau |
| Multivalue (trên `JSON_EXISTS`) | Phần tử trong mảng | Chỉ với kiểu `JSON`; nếu đường dẫn là một scalar thì B-tree tốt hơn |
| JSON search index (Oracle Text) | Truy vấn ad hoc, `JSON_TEXTCONTAINS` | Không gắn với đường dẫn cố định |

```sql
CREATE INDEX ev_type_ix ON events (JSON_VALUE(payload, '$.type' RETURNING VARCHAR2(20)));
CREATE SEARCH INDEX ev_sidx ON events (payload) FOR JSON;
```

(Cú pháp ◇.) Đường dẫn dùng để định nghĩa index không được chứa filter expression. [S2] Nên dùng AL32UTF8, vì chuyển đổi ký tự mất mát khi lập index có thể làm thiếu hàng trong kết quả. [S2]

---

## 2. JSON-Relational Duality View

![[Database-Mastery/assets/dbm-rel-ora-23-duality.svg]]

Dữ liệu nằm chuẩn hoá trong bảng; view định nghĩa tài liệu gồm field nào lấy từ cột nào. Đọc thì nhận tài liệu, ghi tài liệu thì database phân rã thành DML trên bảng. Sửa một hàng ở bảng nền làm đổi **mọi** tài liệu lấy dữ liệu từ hàng đó. [S3]

```sql
CREATE OR REPLACE JSON RELATIONAL DUALITY VIEW order_dv AS
  orders @insert @update @delete
  {
    _id    : order_id
    status : status
    customer : customers @noupdate { customerId : customer_id  name : name }
    lines  : order_lines @insert @update @delete
             [ { lineNo : line_no  sku : sku  qty : qty } ]
  };
```

(Cú pháp rút gọn kiểu GraphQL ◇; tài liệu dùng cả dạng SQL với `WITH NOINSERT/NOUPDATE/NODELETE`.) [S3]

Quyền ghi được khai theo từng bảng; cột nằm dưới `NOUPDATE` mà bị sửa thì lỗi `ORA-40940`. Thêm hoặc bớt field đã khai tường minh phải định nghĩa lại view. [S3]

### 2.1 etag: optimistic concurrency không khoá

Mỗi tài liệu có `_metadata` gồm `etag` và `asof`. `etag` là hash của phần nội dung được "check". Ghi lại phải gửi kèm `etag` đã đọc; nếu nội dung đã commit hiện tại không còn khớp thì lỗi `ORA-42699` (REST: `412`), client đọc lại rồi thử lại. [S4] Cột đánh dấu `NOCHECK` không tham gia tính `etag`. [S4]

Điểm then chốt: cập nhật **một phần** (`json_transform`) không gửi `etag` nên database không so sánh. [S3] Đường đó không có bảo vệ optimistic.

---

## 3. Vector search

### 3.1 Kiểu `VECTOR`

`VECTOR(số chiều, format, DENSE|SPARSE)`; mỗi phần có thể để `*`. Format gồm `INT8`, `FLOAT32`, `FLOAT64`, `BINARY`; tối đa 65535 chiều (BINARY 65528, bội số của 8). [S5] Cột vector không làm được primary key, foreign key, unique, partition key; không `ORDER BY`, `GROUP BY`, so sánh `=`; không có B-tree/bitmap index. [S5]

```sql
CREATE TABLE doc_chunk (
  id   NUMBER PRIMARY KEY,
  lang VARCHAR2(8),
  emb  VECTOR(768, FLOAT32)
);

SELECT id
  FROM doc_chunk
 WHERE lang = 'vi'
 ORDER BY VECTOR_DISTANCE(emb, :q, COSINE)
 FETCH APPROX FIRST 10 ROWS ONLY;          -- APPROX cho phép dùng vector index ◇
```

Bộ nhớ: 1 triệu vector 768 chiều `FLOAT32` = 1.000.000 × 768 × 4 byte ≈ 2,9 GiB dữ liệu thô, chưa tính cạnh của đồ thị.

### 3.2 Hai họ index

| | HNSW (`INMEMORY NEIGHBOR GRAPH`) | IVF (`NEIGHBOR PARTITIONS`) |
|---|---|---|
| Cấu trúc | Đồ thị phân tầng trong vector pool | Centroid + partition trên đĩa ◇ |
| Tìm kiếm | Đi trên đồ thị | Chọn i centroid gần nhất rồi quét hết các partition đó [S7] |
| Mặc định | `NEIGHBORS`, `EFCONSTRUCTION` chỉnh được [S6] | k ≈ √n partition, dò √k [S7] |
| Suy giảm theo DML | Journal dài ra, phải snapshot/repopulate [S8] | Độ chính xác trôi, cần rebuild [S6] |

Mỗi cột vector chỉ một loại index; metric mặc định `COSINE`. [S6] Index **không được dùng** nếu metric của truy vấn khác metric lúc tạo, hoặc `vector_distance()` bị bọc trong hàm khác. [S6] Không lập được vector index trên IOT, cluster table, global temporary table, materialized view và vài loại khác. [S6]

---

## 4. HNSW và giao dịch

![[Database-Mastery/assets/dbm-rel-ora-23-hnsw-journal.svg]]

Đồ thị HNSW đắt khi sửa tại chỗ, nên Oracle không sửa nó theo từng DML. Thay vào đó: [S8]

- **Private journal** trong vector pool giữ vector mà transaction đang mở thêm hay xoá. [S9]
- **Shared journal**, một bảng trên đĩa, giữ thay đổi đã commit kèm commit SCN. [S9]
- Truy vấn gộp bốn nguồn: đồ thị, private journal, shared journal và thay đổi đã commit từ lần refresh cuối. Nó lọc vector đã xoá khi tìm gần đúng trên đồ thị, **tìm chính xác** trên vector mới trong journal, rồi trộn hai kết quả. Update được coi là delete cộng insert. [S8]

Hệ quả: tính đúng giữ được, nhưng journal càng dài thì phần tìm chính xác càng đắt. Hệ thống refresh theo hai cách [S8]:

| Cách | Khi nào | Chi phí bộ nhớ |
|---|---|---|
| Incremental snapshot: chép đồ thị, thêm vector mới, ẩn vector xoá bằng bit vector | Journal quá lớn | Khoảng 10% insert mới ≈ thêm 10% bộ nhớ đồ thị; giữ hai snapshot |
| Full repopulation: dựng đồ thị mới | Xoá và phân mảnh vượt ngưỡng | Đỉnh khoảng 2,1 lần, sau đó khoảng 1,1 lần |

Snapshot không được hỗ trợ trên RAC. [S8] Đĩa còn lưu **checkpoint** gồm topology và metadata (không gồm vector) để nạp lại nhanh. [S9] Theo dõi bằng `V$VECTOR_GRAPH_INDEX`, `V$VECTOR_GRAPH_INDEX_SNAPSHOTS`, `V$VECTOR_GRAPH_INDEX_CHECKPOINTS`. [S8]

---

## 5. Những vấn đề hóc búa

### 5.1 JSON "linh hoạt" và truy vấn chậm

**Hiện tượng.** Truy vấn trên `payload` full scan dù "đã có index".

**Cơ chế.** Index function-based chỉ khớp khi biểu thức truy vấn tương đương đường dẫn đã định nghĩa; đường dẫn khác, kiểu trả về khác, hoặc nằm trong mảng thì không ◇. Loại index phải khớp hình dạng câu hỏi. [S2]

**Đo.** `DBMS_XPLAN` xem access path ◇; `USER_JSON_INDEXES` liệt kê index JSON. [S2]

**Xử lý.** Đường nóng: đưa field ổn định thành cột thật hoặc virtual column; mảng: multivalue; ad hoc: search index, chấp nhận chi phí ghi ◇.

### 5.2 Lost update qua cửa sau

**Hiện tượng.** Hai service sửa cùng đơn hàng, một thay đổi biến mất dù "dùng duality view có etag".

**Cơ chế.** Đường cập nhật một phần không mang `etag` [S3]; hoặc field đó khai `NOCHECK` [S4]; hoặc có luồng ghi thẳng vào bảng bằng SQL mà không kiểm phiên bản ◇.

**Đo.** Rà mã tìm `json_transform` trên view và `UPDATE` trực tiếp bảng nền.

**Xử lý.** Chọn một quy ước: hoặc ghi toàn tài liệu kèm `etag` và retry, hoặc tự khoá (`SELECT … FOR UPDATE` hàng gốc) ◇. Chỉ đặt `NOCHECK` cho field mà ghi đè mù là chấp nhận được, ví dụ bộ đếm hiển thị được tính lại ◇.

### 5.3 Một hàng dùng chung, hàng nghìn tài liệu đổi

**Hiện tượng.** Đổi tên khách trong một đơn làm mọi đơn khác đổi theo; hoặc client khác liên tục nhận lỗi etag.

**Cơ chế.** Tài liệu chỉ là phép chiếu; field lồng từ bảng dùng chung không phải bản sao. [S3] Nếu cột đó được check, `etag` của mọi tài liệu chứa nó đổi ◇.

**Xử lý.** Khai `NOUPDATE` cho phần tham chiếu [S3]; nếu nghiệp vụ cần "tên tại thời điểm đặt", lưu cột riêng ở bảng đơn (bài toán mô hình hoá, không phải của view).

### 5.4 Index vector không được dùng mà không có lỗi

**Hiện tượng.** Truy vấn trả đúng nhưng chậm như quét toàn bộ.

**Cơ chế.** Metric lệch, hàm bọc ngoài `vector_distance()`, hoặc dùng mệnh đề partition row-limiting. [S6] Cũng có thể optimizer thấy bộ lọc chọn lọc đến mức quét chính xác rẻ hơn ◇.

**Đo.** Xem plan có thao tác trên vector index không ◇.

**Xử lý.** Chốt metric theo model embedding, viết metric tường minh ở cả DDL lẫn query. Đo recall bằng cách so với truy vấn `FETCH EXACT` ◇; `DBMS_VECTOR.INDEX_ACCURACY_QUERY` cho IVF. [S6]

### 5.5 Recall trôi và phân vùng làm hỏng index

**Hiện tượng.** Sau vài tháng nạp dữ liệu, kết quả "kém liên quan"; hoặc sau bảo trì partition, truy vấn chậm hẳn.

**Cơ chế.** IVF giữ centroid học từ phân bố cũ, độ chính xác giảm theo DML. `TRUNCATE` làm IVF `UNUSABLE` và không được bảo trì cho tới khi rebuild; phần lớn thao tác quản lý partition làm global vector index unusable. [S6]

**Đo.** `INDEX_ACCURACY_QUERY` [S6]; status index trong dictionary ◇.

**Xử lý.** Lịch `REBUILD_INDEX`, chuẩn bị đủ temp tablespace vì IVF dùng nhiều [S6]; đưa rebuild vào runbook của mọi thao tác partition.

### 5.6 `ORA-51815` và đỉnh bộ nhớ

**Hiện tượng.** Truy vấn flashback hay transaction đọc lâu lỗi "snapshot is too old"; vector pool hết chỗ khi đang nạp mạnh.

**Cơ chế.** Đồ thị chỉ phục vụ từ SCN dựng của snapshot mới nhất trở đi; khi repopulate, hai đồ thị cùng tồn tại. [S8]

**Đo.** `BUILD_SCN`, `NUM_DELETES` trong view snapshot. [S8]

**Xử lý.** Định cỡ vector pool theo **đỉnh** (hơn hai lần đồ thị), tránh transaction đọc dài trên bảng vector đang ghi mạnh, retry khi gặp lỗi; gom DELETE hàng loạt vào cửa sổ thấp tải rồi chủ động rebuild ◇.

### 5.7 Lọc theo thuộc tính cộng tìm gần đúng

**Hiện tượng.** Thêm `WHERE tenant_id = :t` rất chọn lọc thì trả ít hơn K hàng hoặc recall kém.

**Cơ chế ◇.** Lọc sau khi đi đồ thị có thể loại hết ứng viên; lọc trước thì đồ thị bị đứt. Optimizer phải chọn thứ tự lọc dựa trên ước lượng độ chọn lọc.

**Xử lý.** Đo recall theo từng mức độ chọn lọc; với tenant nhỏ, tìm chính xác trên tập đã lọc bằng B-tree thường rẻ hơn ◇. Bàn chung ở các hệ vector trong series; không lặp ở đây.

---

## 5A. Khi nào nên giữ trong Oracle, khi nào tách hệ riêng

Đây là đánh giá thiết kế, không phải khẳng định từ tài liệu ◇.

| Tiêu chí | Nghiêng về để trong Oracle | Nghiêng về hệ riêng |
|---|---|---|
| Nhất quán | Tài liệu, embedding và hàng nghiệp vụ phải đổi trong cùng một transaction | Chấp nhận trễ vài giây qua CDC ([[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21]]) |
| Truy vấn | Lọc theo join và quyền phức tạp rồi mới tìm gần | Gần như chỉ tìm vector, lưu lượng rất cao |
| Tài nguyên | Vector nhỏ so với dữ liệu chính | Đồ thị HNSW cần nhiều bộ nhớ hơn phần còn lại cộng lại |
| Vận hành | Một quy trình backup, bảo mật, HA | Muốn co giãn tầng tìm kiếm độc lập |

Một ràng buộc cần nhớ nếu hệ sẽ được shard: cột vector không làm sharding key, và Raft replication không hỗ trợ cột vector. [S5]

Cách quyết định có cơ sở: lấy một tập truy vấn thật, tính đáp án đúng bằng tìm chính xác, rồi đo recall@K, latency p99 khi **đang có ghi**, và đỉnh bộ nhớ lúc repopulate. Số đo lúc database đứng yên không nói lên điều gì về journal.

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng theo tài liệu. Cú pháp trong lab cũng chưa được kiểm trên máy thật.

**Lab 1 — CLOB và JSON.** Cùng 500.000 tài liệu, hai bảng; so thời gian một `JSON_VALUE` full scan. Kỳ vọng: bảng `JSON` nhanh hơn vì không parse văn bản.

**Lab 2 — etag.** Đọc một tài liệu ở hai session, cả hai ghi lại toàn tài liệu kèm etag cũ. Kỳ vọng: lần ghi thứ hai lỗi `ORA-42699`. Lặp lại bằng `json_transform`: cả hai thành công.

**Lab 3 — Journal.** Tạo HNSW; ở session A chèn một vector gần câu hỏi, chưa commit. Kỳ vọng: A thấy nó trong top-K, B không; sau commit B thấy.

**Lab 4 — Metric lệch.** Tạo index `COSINE`, truy vấn bằng `EUCLIDEAN`, so plan.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Duality view lưu thêm một bản JSON."
> Không. Dữ liệu ở bảng; tài liệu được dựng từ đó. [S3]

> [!question]- "Có etag thì mọi đường ghi đều an toàn."
> Không. Partial update không so etag [S3]; `NOCHECK` bị loại khỏi hash [S4].

> [!question]- "HNSW ở trong bộ nhớ nên chỉ eventually consistent."
> Truy vấn gộp journal theo SCN để nhất quán. [S8]

> [!question]- "Vector index cho kết quả đúng như `ORDER BY distance`."
> Nó gần đúng; có target accuracy để đánh đổi. [S7]

## 8. Tự kiểm tra

> [!question]- Câu 1. Index nào cho `$.tags[*]`?
> Multivalue index, cột kiểu `JSON`. [S2]

> [!question]- Câu 2. IVF với 1.000.000 vector, mặc định dò bao nhiêu partition?
> k ≈ √n = 1000 partition, dò √k ≈ 32. [S7]

> [!question]- Câu 3. Update một vector được HNSW journal ghi thế nào?
> Delete cộng insert. [S8]

> [!question]- Câu 4. Vì sao cột `VECTOR` không làm primary key được?
> Tài liệu liệt kê đó là hạn chế; kiểu này cũng không hỗ trợ so sánh bằng. [S5]

## 9. Checklist

- [ ] JSON đường nóng đã có index đúng hình dạng; field ổn định là cột thật.
- [ ] Mọi đường ghi qua duality view có chiến lược concurrency rõ ràng.
- [ ] Metric và số chiều cố định, ghi tường minh.
- [ ] Vector pool định cỡ cho đỉnh repopulation.
- [ ] Có phép đo recall định kỳ và kế hoạch rebuild.
- [ ] Đã xác minh license trên đúng edition đang dùng.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| OSON, `COMPATIBLE`, giới hạn 32K | S1 |
| Ba loại index JSON | S2 |
| Cập nhật qua duality view, annotation, partial update | S3 |
| etag, `NOCHECK`, `ORA-42699` | S4 |
| Kiểu `VECTOR` và hạn chế | S5 |
| Metric, khi index không dùng, DML và partition | S6 |
| IVF | S7 |
| Truy vấn nhất quán, snapshot, repopulation, `ORA-51815` | S8 |
| Journal, checkpoint | S9 |

- **S1** https://docs.oracle.com/en/database/oracle/oracle-database/23/adjsn/json-data-type.html
- **S2** https://docs.oracle.com/en/database/oracle/oracle-database/26/adjsn/overview-indexing-json-data.html
- **S3** https://docs.oracle.com/en/database/oracle/oracle-database/26/jsnvu/updating-documents-data-duality-views.html
- **S4** https://docs.oracle.com/en/database/oracle/oracle-database/26/jsnvu/using-optimistic-concurrency-control-duality-views.html
- **S5** https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/create-tables-using-vector-data-type.html
- **S6** https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/guidelines-using-vector-indexes.html
- **S7** https://docs.oracle.com/en/database/oracle/oracle-database/23/vecse/understand-inverted-file-flat-vector-indexes.html
- **S8** https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/transaction-support-hnsw-indexes.html
- **S9** https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/hnsw-index-architecture-transaction-support-and-persistence.html

> Lưu ý trung thực: không lab nào được chạy. Chỗ đánh dấu ◇ là kiến thức nền chưa đối chiếu, gồm: license của JSON/duality/vector, cú pháp dot notation, tạo index JSON, duality view kiểu GraphQL, `FETCH APPROX/EXACT`, so sánh với `jsonb`, hành vi khớp biểu thức với index, cách IVF nằm trên đĩa, hành vi lọc kết hợp ANN, các cách chẩn đoán plan.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-24-Oracle-In-Memory-Sharding-Va-Transactional-Event-Queues|REL-ORA-24 In-Memory, sharding và Transactional Event Queues]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]] · [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall|VEC-01 Nền tảng tìm kiếm vector: embedding, độ đo, lời nguyền số chiều và recall]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
