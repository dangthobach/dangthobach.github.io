---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, cassandra, scylladb, wide-column, data-modeling, partition-key, clustering-key, secondary-index, sai, materialized-view, learning]
aliases: [Cassandra data model, Cassandra partition key, clustering key, wide partition, Cassandra SAI, Cassandra materialized view, mô hình dữ liệu Cassandra]
---

# WC-01 — Wide-column: mô hình dữ liệu, partition key và clustering key

> **Bài này dành cho ai?** Bạn vững PostgreSQL và quen thiết kế bảng theo chuẩn hoá, nay cần hiểu vì sao Cassandra/ScyllaDB bắt bạn thiết kế bảng **theo truy vấn**, một partition thật sự nằm thế nào trên đĩa, và vì sao một `WHERE` trông vô hại có thể quét cả cụm.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column (xem bản đồ các họ ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài mở đầu track WC; các bài WC-02 đến WC-05 đi tiếp vào storage engine, phân tán, giao dịch và ScyllaDB.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Partition key và clustering key khác nhau ở đâu về mặt **vật lý**, không chỉ về cú pháp?
> 2. Vì sao Cassandra không có JOIN và vì sao "một truy vấn, một bảng" là hệ quả tất yếu chứ không phải thói quen?
> 3. Một partition 5 GB gây hại ở những chỗ nào, và vì sao guardrail mặc định không chặn được nó?
> 4. Ghi `null` vào một cột, hay ghi đè cả một `list`, sinh ra thứ gì trên đĩa?
> 5. Secondary index của Cassandra, SAI và global index của ScyllaDB khác nhau ở **số node phải hỏi** như thế nào?
> 6. Materialized view rẻ ở đường đọc thì đắt ở đâu, và vì sao Cassandra tắt nó theo mặc định?

> [!summary] TL;DR (7 dòng)
> 1. Khoá chính có hai phần: **partition key** được băm thành token để chọn node; **clustering key** chỉ xếp thứ tự hàng **bên trong** partition.
> 2. Trên đĩa, một partition là một dải byte liền nhau trong mỗi SSTable: header, static row, rồi các row đã sắp theo clustering key.
> 3. Truy vấn rẻ = biết trọn partition key + đọc một lát liên tục theo clustering key. Mọi thứ khác đều là đi đường vòng.
> 4. Vì không có JOIN, mỗi kiểu truy vấn cần một bảng riêng; cái giá là ghi nhiều lần và tự lo việc các bảng khớp nhau.
> 5. Partition là **đơn vị không chia được**: nó nằm trọn trên mỗi replica. Partition phình vô hạn là lỗi thiết kế số một.
> 6. Mỗi cell mang timestamp riêng; xoá và ghi `null` đều sinh **tombstone**, không xoá tại chỗ.
> 7. Index cục bộ (2i, SAI) không biết node nào có dữ liệu nên phải hỏi nhiều node; materialized view đọc rẻ nhưng trả giá ở đường ghi và có thể lệch bảng gốc.

---

## 0. Ẩn dụ: tủ hồ sơ nhiều ngăn kéo

Hình dung một kho lưu trữ có rất nhiều tủ, mỗi tủ nhiều **ngăn kéo**. Trên mỗi ngăn kéo dán một nhãn; trong ngăn, các tập hồ sơ được xếp **theo thứ tự ngày**.

| Ở kho | Trong Cassandra |
|---|---|
| Nhãn ngăn kéo | Partition key |
| Bảng tra "nhãn → tủ số mấy" tính bằng công thức | Hàm băm → token → node |
| Thứ tự tập hồ sơ trong ngăn | Clustering key |
| Tờ ghi chú dán ở mặt trong ngăn, dùng chung cho cả ngăn | Static column |
| "Lấy 20 tập mới nhất trong ngăn X" | Truy vấn lý tưởng |
| "Tìm mọi tập có chữ ký ông A" | Phải mở từng ngăn của từng tủ |
| Một ngăn nhét 5 tấn giấy | Wide partition quá lớn: không chia sang tủ khác được |

Điểm ẩn dụ nhấn mạnh: kho được tổ chức để trả lời nhanh **một loại câu hỏi đã biết trước**. Muốn hỏi kiểu khác, bạn dựng thêm một kho xếp theo nhãn khác.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Apache Cassandra 5.0.9** là bản GA mới nhất trên trang tải về (phát hành 2026-08-07); 4.1.12 và 4.0.21 còn được bảo trì. [C1] Tài liệu `doc/latest` hiện là tài liệu 5.0 và có băng thông báo trỏ sang bản **6.0-alpha2**, tức 6.0 chưa GA tại ngày kiểm tra. [C2]
> - Cassandra 5.0 thêm Storage-Attached Index (SAI), trie memtable, định dạng SSTable chỉ mục trie (BTI), Unified Compaction Strategy, kiểu `vector`, công cụ `sstablepartitions`. [C12]
> - **ScyllaDB**: nhánh tài liệu ổn định hiện hành là **2026.4**. [S1] Mô hình dữ liệu CQL của ScyllaDB tương thích Cassandra; khác biệt lớn nhất trong phạm vi bài này là secondary index **toàn cục** (mục 7.3).
> - Các mặc định trong bài lấy từ `cassandra.yaml` nhánh 5.0 [C4] và trang CQL DDL 5.0 [C2].

---

## 2. Từ PRIMARY KEY tới vị trí dữ liệu

![[Database-Mastery/assets/dbm-wc-01-primary-key-toi-bo-cuc-partition.svg]]

```sql
CREATE TABLE readings (
  sensor_id text,
  day       date,
  ts        timestamp,
  value     double,
  unit      text STATIC,
  PRIMARY KEY ((sensor_id, day), ts)
) WITH CLUSTERING ORDER BY (ts DESC);
```

### 2.1 Hai phần của khoá, hai vai trò vật lý

- **Partition key** là thành phần đầu của khoá chính (một cột, hoặc nhiều cột trong ngoặc đơn). Mọi hàng có cùng giá trị partition key tạo thành một **partition**, và vị trí của partition được quyết định bởi **hàm băm** của partition key. [C2] Partitioner mặc định là `Murmur3Partitioner`. [C4]
- **Clustering column** là phần còn lại của khoá chính. Chúng xác định **thứ tự hàng trong partition** và cùng partition key tạo nên tính duy nhất của hàng. [C2]

Hệ quả trực tiếp của việc băm: hai partition key "gần nhau" về giá trị (`s-17` và `s-18`) nằm ở hai vị trí ngẫu nhiên trên vòng token, gần như chắc chắn trên các node khác nhau. Vì thế **không có range scan theo partition key**: `WHERE sensor_id > 's-10'` không tương ứng với một dải liên tục nào. Ngược lại, bên trong partition các hàng đã sắp sẵn nên range theo clustering key (`WHERE ... AND ts > ? AND ts <= ?`) là một lần đọc tuần tự. [C2]

So với PostgreSQL: một bảng Cassandra gần với một tập các **index-organized table** nhỏ (mỗi partition là một bảng con đã sắp theo clustering key) được rải bằng hash lên các máy. "Partition" ở đây **không** phải table partitioning của PostgreSQL: nó là đơn vị phân tán và đơn vị định vị, số lượng có thể tới hàng tỷ.

### 2.2 Ghi là upsert, không đọc trước

`INSERT` với một khoá chính đã tồn tại không báo lỗi trùng khoá mà **ghi đè** hàng đó. [C2] Đường ghi không đọc dữ liệu cũ; nó chỉ nối thêm một phiên bản mới có timestamp lớn hơn (cơ chế LSM, bài WC-02). Hai hệ quả mà người từ PostgreSQL hay vấp:

- Không có ràng buộc UNIQUE theo nghĩa "từ chối nếu đã có". Muốn "chỉ tạo nếu chưa tồn tại" phải dùng `IF NOT EXISTS`, tức lightweight transaction với chi phí hoàn toàn khác (WC-04).
- Không có khoá ngoại, không có trigger kiểm tra chéo bảng trong đường ghi.

### 2.3 Truy vấn nào được phép

Quy tắc thực dụng, suy ra từ bố cục vật lý:

1. Cho **đủ mọi cột** của partition key bằng `=` (hoặc `IN`): coordinator tính được token, hỏi đúng các replica.
2. Tuỳ chọn thêm điều kiện trên clustering column **theo thứ tự khai báo**: bằng trên các cột đầu, range trên cột cuối cùng được dùng. Kết quả là một lát liên tục.
3. Mọi điều kiện khác (cột thường, bỏ qua một clustering column ở giữa) cần index hoặc `ALLOW FILTERING`. ◇

`ORDER BY` chỉ nhận đúng thứ tự clustering đã khai báo hoặc đảo ngược hoàn toàn; thứ tự này cố định khi tạo bảng, và đọc ngược chiều chậm hơn đọc xuôi. Tài liệu khuyên khai báo `DESC` cho chuỗi thời gian đọc "mới nhất trước". [C2]

---

## 3. Bố cục một partition trên đĩa

### 3.1 Trong file dữ liệu

Trong `Data.db`, các hàng được gom theo partition; các partition xếp theo **thứ tự token**; hàng trong partition xếp theo clustering key. Một partition thường **rải trên nhiều SSTable** vì dữ liệu của nó được ghi ở nhiều thời điểm. [C3]

Bên trong partition, định dạng (từ storage engine 3.0, xem `UnfilteredSerializer` [C5]) là một chuỗi các **unfiltered**; mỗi unfiltered mở đầu bằng một byte cờ (có thể kèm byte cờ mở rộng) rồi là một **row** hoặc một **range tombstone marker**:

| Thành phần của row | Ý nghĩa | Ghi chú |
|---|---|---|
| Cờ | Loại unfiltered và trường nào có mặt | `IS_MARKER`, `HAS_TIMESTAMP`, `HAS_TTL`, `HAS_DELETION`, `HAS_ALL_COLUMNS`, `HAS_COMPLEX_DELETION`, `IS_STATIC` (cờ mở rộng), `END_OF_PARTITION` |
| Clustering | Giá trị các clustering column | Không có ở static row |
| Kích thước | Kích thước unfiltered này và unfiltered trước | Chỉ có trong SSTable, để nhảy qua |
| Primary key liveness | Timestamp, TTL, local deletion time của **bản thân hàng** | Từng phần có hay không tuỳ cờ |
| Row deletion | Thời điểm xoá cả hàng | Nếu có cờ |
| Tập cột có mặt | Bitmap/danh sách cột | Bỏ qua khi hàng có đủ mọi cột của header |
| Dữ liệu cột | Cột đơn: 1 cell. Cột phức (collection chưa frozen, UDT chưa frozen): `[deletion] n cell₁…cellₙ` | [C5] |

Ba điều rút ra từ bảng này:

- **Cột vắng mặt không tốn chỗ.** Mỗi hàng chỉ ghi các cột nó có; đó là gốc của tên gọi "wide-column" và lý do bảng thưa rẻ.
- **Mỗi cell có timestamp riêng.** Hai lệnh `UPDATE` vào hai cột khác nhau của cùng một hàng được gộp **theo từng cell**, không theo cả hàng. Không có khái niệm "phiên bản hàng" như tuple của PostgreSQL.
- **Xoá là dữ liệu.** Xoá hàng ghi một row deletion; xoá một dải hàng ghi một cặp marker mở/đóng; xoá cả partition ghi deletion time vào header. Dữ liệu cũ vẫn nằm trong các SSTable khác cho tới khi compaction gộp lại (WC-02).

### 3.2 Chỉ mục trong partition

Để không phải đọc cả partition khi chỉ cần một lát, Cassandra ghi **row index**: khi partition có nhiều hơn một hàng và lớn hơn một khối chỉ mục, cứ mỗi khối nó lưu một mốc. Với định dạng `big` (mặc định), row index nằm kèm trong `Index.db`; với định dạng BTI (5.0), nó nằm trong `Rows.db`, còn `Partitions.db` là chỉ mục partition dạng trie. [C3] Kích thước khối trong `cassandra.yaml` 5.0 là `column_index_size: 4KiB` (dòng đang ở dạng chú thích). [C4]

Chi phí đọc một lát vì thế là: tìm partition (bloom filter, partition index) → tìm khối trong row index → đọc tuần tự từ khối đó. Phần row index của một partition rất lớn bản thân nó cũng lớn; đây là một trong các lý do wide partition đắt (mục 9.1).

---

## 4. Mô hình hoá theo truy vấn

![[Database-Mastery/assets/dbm-wc-01-mo-hinh-hoa-theo-truy-van.svg]]

### 4.1 Quy trình

Trong PostgreSQL bạn mô hình hoá **thực thể** rồi để planner lo truy vấn. Ở đây làm ngược lại:

1. Liệt kê các truy vấn của ứng dụng (Q1, Q2…), kèm tần suất và kích thước kết quả.
2. Với mỗi truy vấn, chọn partition key sao cho truy vấn chạm **một** partition, và clustering key sao cho kết quả là **một lát liên tục** theo đúng thứ tự cần.
3. Ước lượng kích thước partition (mục 4.2). Nếu không có chặn trên, thêm cột vào partition key (bucketing).
4. Chấp nhận nhân bản dữ liệu: cùng một đơn hàng nằm trong `orders_by_customer` và `orders_by_status_day`.

Đánh đổi: đọc luôn là O(kích thước kết quả) bất kể bảng lớn cỡ nào; đổi lại, số lần ghi nhân theo số bảng và **không có gì bảo đảm các bảng khớp nhau** ngoài kỷ luật của ứng dụng (mục 9.3).

### 4.2 Ước lượng kích thước partition

Tài liệu data modeling đưa hai công thức [C11]:

- Số giá trị (cell) trong partition: **Nv = Nr × (Nc − Npk − Ns) + Ns**, với Nr số hàng, Nc tổng số cột, Npk số cột khoá chính, Ns số cột static.
- Kích thước trên đĩa (một replica, chưa nén): tổng kích thước partition key + static + Nr × (cột thường + clustering column) + Nv × metadata mỗi cell, ước lượng khoảng **8 byte** mỗi cell.

Giới hạn cứng là **2 tỷ cell mỗi partition**, nhưng tài liệu nói rõ vấn đề hiệu năng xuất hiện từ rất lâu trước mốc đó. [C11]

Ví dụ với bảng `readings`: cảm biến gửi 1 mẫu/giây, partition theo `(sensor_id, day)` có Nr = 86 400 hàng, Nv = 86 400 × (5 − 3 − 1) + 1 = 86 401 cell; mỗi hàng khoảng 8 (ts) + 8 (value) + 8 (metadata) = 24 byte, tức cỡ 2 MB/partition. Nếu partition key chỉ là `sensor_id`, sau một năm partition đó có 31,5 triệu hàng và vẫn tiếp tục lớn: sai thiết kế.

### 4.3 Bucketing

Kỹ thuật chuẩn để chặn kích thước: thêm một cột "xô" vào partition key (ngày, tháng, hoặc `hash(id) % N`). [C11] Cái giá: truy vấn vượt ranh giới xô phải hỏi nhiều partition (ứng dụng tự lặp, hoặc `IN` trên cột xô), và phải chọn độ rộng xô **trước** khi biết tải thật.

> [!warning] Tự phản biện hình ở trên
> Bảng `orders_by_status_day` có partition key `(status, day)`. Nếu mỗi ngày có 2 triệu đơn `PAID`, đó là một partition 2 triệu hàng **và** là một partition nóng: mọi lệnh ghi đơn mới của ngày dồn vào cùng RF node. Thiết kế đúng cho tải đó cần thêm xô, ví dụ `((status, day, bucket))` với `bucket = hash(order_id) % 16`, và job đọc quét 16 xô.

---

## 5. Static column

Cột `STATIC` có **một giá trị dùng chung cho mọi hàng của partition**. Ràng buộc: bảng không có clustering column thì không được có static column, và chỉ cột ngoài khoá chính mới là static được. [C2] Trên đĩa nó nằm trong một **static row** riêng ở đầu partition (cờ `IS_STATIC`). [C5]

Dùng khi có thuộc tính của "cha" đi kèm danh sách "con" trong cùng partition (đơn vị đo của cảm biến, tên khách hàng trong partition các đơn). Lợi: đọc cha và con trong một lần, cập nhật cha là một lần ghi. Bẫy: đọc `SELECT DISTINCT sensor_id, day, unit` thì rẻ, nhưng static row sống cùng vòng đời partition; xoá hết các hàng con không xoá static row. ◇

---

## 6. Collection và kiểu lồng

| Kiểu | Lưu thế nào | Điểm cần biết |
|---|---|---|
| `set`, `map` chưa frozen | Cột phức: mỗi phần tử một cell riêng | Thêm/xoá phần tử không cần đọc trước [C6] |
| `list` chưa frozen | Cột phức, mỗi phần tử một cell | Gán/xoá theo vị trí và xoá theo giá trị phải **đọc trước khi ghi**; append/prepend **không idempotent** [C6] |
| `frozen<…>` | Một cell duy nhất chứa cả giá trị đã tuần tự hoá | Chỉ thay được nguyên khối ◇ |
| `tuple` | Luôn frozen | Không sửa từng phần [C6] |
| `vector<float, n>` | Mảng cố định, không null | Thay nguyên khối [C6] |
| `counter` | Kiểu riêng | Bảng có counter chỉ chứa counter; không TTL; không idempotent [C6] |

Tài liệu nói thẳng collection dành cho **lượng dữ liệu nhỏ**: collection chưa frozen không có chỉ mục bên trong, đọc một phần tử là đọc cả collection, và lần đọc đó không được phân trang. Collection lớn dần không giới hạn là anti-pattern; hãy chuyển nó thành một bảng có clustering column. [C6]

Vì mỗi phần tử là một cell có timestamp và TTL riêng, TTL đặt khi ghi chỉ áp cho các phần tử **vừa ghi**. [C6] Và vì cột phức có trường deletion riêng (cờ `HAS_COMPLEX_DELETION` [C5]), thao tác **gán nguyên collection** (`SET tags = {'a','b'}`) phải ghi một tombstone "xoá mọi phần tử cũ" rồi mới ghi phần tử mới ◇, khác với `SET tags = tags + {'a'}` chỉ ghi thêm cell.

---

## 7. Index và materialized view

![[Database-Mastery/assets/dbm-wc-01-ba-duong-doc-index-mv.svg]]

### 7.1 Secondary index kiểu cũ (2i)

Index được **dựng cục bộ trên từng node** cho dữ liệu node đó giữ, và vì vậy truy vấn chỉ dựa vào index có hiệu năng kém. [C8] Coordinator không thể tính token từ giá trị cột được index, nên phải hỏi lần lượt các dải token. Tài liệu liệt kê các trường hợp **không** nên dùng [C9]:

- Cột cardinality cao, truy vấn trả ít kết quả: mỗi lần tra tốn nhiều seek trên nhiều node.
- Cardinality rất thấp (boolean): index thành vài hàng khổng lồ.
- Cột được cập nhật/xoá thường xuyên: tombstone tích tụ trong index; vượt ngưỡng 100 nghìn cell tombstone, truy vấn theo giá trị đó thất bại.
- Bảng có counter.

Trong 5.0, `default_secondary_index` vẫn là `legacy_local_table` (dòng chú thích trong yaml) [C4], nghĩa là `CREATE INDEX` không nói rõ kiểu vẫn tạo 2i.

### 7.2 Storage-Attached Index (SAI)

SAI (5.0, CEP-7 [C12]) vẫn là index **cục bộ**, nhưng gắn vào vòng đời memtable/SSTable thay vì là một bảng ẩn riêng [C7]:

- **Ghi:** mỗi mutation vào memtable đồng thời cập nhật một *memtable index* (giá trị → khoá chính). Bộ nhớ index tính vào hạn mức memtable, nên càng nhiều cột được index thì flush càng dày.
- **Flush:** mỗi hàng nhận một *row ID* trong SSTable; với cột chuỗi, postings được ghi ra và trỏ tới bởi một **trie** trên đĩa; với cột số, giá trị vào một **cây kd cân bằng** với postings ở lá và ở các mức trong.
- **Compaction:** index được dựng lại cùng SSTable mới và hoán đổi nguyên tử; khi streaming zero-copy, index đi kèm SSTable, không phải dựng lại.
- **Đọc:** coordinator chọn index chọn lọc nhất, quét dải token theo từng đợt với mức song song ước lượng lại sau mỗi đợt. Ở replica, kết quả của các index SSTable được hợp, các mệnh đề `AND` được giao; sau đó **đọc lại partition và lọc** (post-filtering) vì tombstone không được index và có thể có điều kiện trên cột không index.

Khác biệt thực dụng so với 2i: một truy vấn dùng được **nhiều** index cùng lúc (2i tối đa một), và tốn ít đĩa hơn. [C7] Điều **không** đổi: thiếu partition key trong `WHERE` thì vẫn phải hỏi nhiều node. Guardrail `sai_sstable_indexes_per_query_warn_threshold` mặc định 32 (dòng chú thích) nhắc rằng số SSTable-index phải chạm trong một truy vấn là đại lượng cần theo dõi. [C4]

### 7.3 ScyllaDB: index toàn cục

Secondary index mặc định của ScyllaDB là **global**: mỗi index được dựng trên một **materialized view** ẩn có partition key là cột được index và clustering key là khoá chính của bảng gốc. Truy vấn chạy hai bước: đọc bảng index để lấy khoá, rồi đọc bảng gốc theo các khoá đó. Đọc co giãn tốt vì bước một đi thẳng tới node giữ hàng index; đổi lại ghi chậm hơn index cục bộ vì phải cập nhật view. [S1] ScyllaDB cũng có *local secondary index* cho trường hợp truy vấn luôn kèm partition key. ◇

### 7.4 Materialized view

View là một bảng khác với khoá chính khác, do hệ thống tự cập nhật khi bảng gốc đổi; không ghi trực tiếp vào view được. Ràng buộc định nghĩa: khoá của view phải chứa **mọi** cột khoá chính của bảng gốc, thêm được **tối đa một** cột ngoài khoá, và mỗi cột khoá của view phải có `IS NOT NULL`. [C10]

Trong Cassandra 5.0 tính năng này **tắt theo mặc định** (`materialized_views_enabled: false`) [C4]. Lý do kỹ thuật: để cập nhật view, replica của bảng gốc phải **đọc giá trị cũ** của hàng (để biết hàng view cũ cần xoá) rồi mới ghi vào view ◇; việc ghi vào view là bất đồng bộ với xác nhận cho client ◇, nên view có thể lệch bảng gốc và không có cơ chế rẻ để phát hiện. Trang tài liệu còn cảnh báo việc xoá cột không được chọn vào view có thể che mất cập nhật đến muộn (CASSANDRA-13826). [C10]

---

## 8. Bảng giới hạn và mặc định đáng nhớ (Cassandra 5.0)

| Đại lượng | Giá trị | Nguồn |
|---|---|---|
| Cell tối đa mỗi partition | 2 tỷ (giới hạn cứng) | [C11] |
| `partition_size_warn_threshold` / `fail` | Không đặt (tắt) theo mặc định | [C4] |
| `tombstone_warn_threshold` / `tombstone_failure_threshold` | 1000 / 100000 | [C4] |
| `collection_size_warn_threshold`, `items_per_collection_warn_threshold` | Tắt theo mặc định | [C4] |
| `batch_size_warn_threshold` / `fail` | 5 KiB / 50 KiB | [C4] |
| `materialized_views_enabled`, `sasi_indexes_enabled` | `false` | [C4] |
| `gc_grace_seconds` (bảng) | 864000 (10 ngày) | [C2] |
| `bloom_filter_fp_chance` (bảng) | 0.00075 theo bảng tuỳ chọn trên trang DDL | [C2] |
| Compaction mặc định của bảng | `SizeTieredCompactionStrategy` | [C2] |
| `allow_filtering_enabled` | `true` | [C4] |

Guardrail kích thước partition có ba giới hạn ghi rõ trong chú thích của yaml: chỉ kiểm tra **lúc ghi SSTable** (flush, compaction); vượt ngưỡng `fail` cũng chỉ **ghi log lỗi** chứ không dừng thao tác; và tính **theo từng SSTable**, nên không thấy một partition lớn rải trên nhiều SSTable. [C4]

---

## 9. Những vấn đề hóc búa

### 9.1 Partition phình không giới hạn

**Hiện tượng.** Hệ thống chạy tốt nhiều tháng rồi một số truy vấn chậm dần, GC dài, compaction và repair kéo lê, thỉnh thoảng timeout chỉ trên vài key.

**Nguyên nhân ở mức cơ chế.** Partition là đơn vị **nguyên tử về vị trí**: toàn bộ nó nằm trên mỗi replica, không thể tách một nửa sang node khác. Kích thước partition vì thế chi phối nhiều thứ cùng lúc: (a) row index của nó lớn theo; (b) compaction phải viết lại cả partition mỗi khi SSTable chứa nó bị gộp; (c) repair và streaming xử lý nó như một khối; (d) mọi truy vấn không có điều kiện clustering phải duyệt qua mọi hàng và mọi tombstone trong nó.

**Hệ thống xử lý tới đâu.** Row index cho phép nhảy tới lát cần đọc (mục 3.2), nên đọc "20 hàng mới nhất" của một partition 10 GB vẫn nhanh. Nhưng guardrail kích thước tắt theo mặc định và, kể cả khi bật, không chặn ghi (mục 8). Không có cơ chế tự tách partition.

**Phát hiện.** `nodetool tablehistograms <ks> <table>` cho phân vị kích thước partition và số cell; công cụ offline `sstablepartitions` (mới ở 5.0) tìm partition lớn trong SSTable [C12]; log có cảnh báo large partition lúc compaction. ◇ (tên metric và định dạng log chưa đối chiếu trong đợt này)

**Xử lý.** Sửa mô hình: thêm xô vào partition key, viết dữ liệu mới theo khoá mới, di trú dữ liệu cũ bằng job đọc theo lát. Không có `ALTER TABLE` nào đổi được khoá chính.

### 9.2 Partition nóng và phân bố lệch

**Hiện tượng.** Cụm 12 node, CPU trung bình 30%, nhưng 3 node luôn 95% và timeout.

**Nguyên nhân.** Hàm băm rải đều **partition**, không rải đều **tải**. Partition key cardinality thấp (`status`, `country`, `tenant_id` khi một tenant chiếm 60% lưu lượng) dồn tải vào đúng RF node. Thêm node không giúp: token của partition đó vẫn thuộc về RF node.

**Giới hạn của hệ thống.** Cassandra không tách tải bên trong một partition. (ScyllaDB với tablets cân bằng theo tablet, vẫn không tách được một partition; xem WC-05.)

**Phát hiện.** So sánh tải giữa các node; `nodetool toppartitions` lấy mẫu partition bị truy cập nhiều ◇.

**Xử lý.** Thêm thành phần có cardinality cao vào partition key (xô băm). Với tenant khổng lồ: partition key `(tenant_id, bucket)`.

### 9.3 Nhiều bảng cho một thực thể: ai giữ chúng khớp nhau

**Hiện tượng.** Đơn hàng có trong `orders_by_customer` nhưng không có trong `orders_by_status_day`, hoặc có ở cả hai với trạng thái khác nhau.

**Nguyên nhân.** Hai lệnh ghi vào hai bảng là hai thao tác độc lập, có thể tới hai tập replica khác nhau. Ứng dụng chết giữa chừng, hoặc một lệnh timeout rồi không được thử lại, là đủ để lệch. Đổi trạng thái còn khó hơn: `status` nằm trong partition key của bảng thứ hai, nên "cập nhật" thực chất là **xoá ở partition cũ + chèn ở partition mới**.

**Công cụ hệ thống cho và giới hạn.** *Logged batch* bảo đảm cuối cùng mọi lệnh trong batch đều được áp, nhưng không có isolation: người đọc có thể thấy trạng thái nửa chừng (WC-04). Materialized view tự động hoá việc nhân bản nhưng có các giới hạn ở mục 7.4. Giao dịch Accord nhắm đúng bài toán này nhưng thuộc Cassandra 6.0, chưa GA tại ngày viết (WC-04).

**Xử lý thực tế.** Thiết kế mọi lệnh ghi **idempotent** (cùng khoá, cùng timestamp do client đặt) để thử lại an toàn; dùng logged batch cho nhóm ghi phải đi cùng nhau; có job đối soát định kỳ; và cân nhắc để bảng "nguồn sự thật" ở một hệ có giao dịch nếu nghiệp vụ không chịu được lệch.

### 9.4 `WHERE` vô hại quét cả cụm

**Hiện tượng.** Một truy vấn theo cột có index chạy 5 ms ở môi trường thử 3 node, chạy 2 giây ở production 60 node.

**Nguyên nhân.** Index cục bộ không cho coordinator biết node nào có kết quả. Số node phải hỏi tăng theo kích thước cụm, độ trễ là của node **chậm nhất** trong mỗi đợt, và với `LIMIT` nhỏ trên dữ liệu thưa coordinator có thể phải đi hết vòng token. `ALLOW FILTERING` còn tệ hơn: không có index nào, mỗi replica đọc và bỏ.

**Giới hạn còn lại sau SAI.** SAI giảm chi phí mỗi node và cho giao nhiều index, nhưng vẫn post-filter trên partition thật và vẫn fan-out. [C7]

**Phát hiện.** Bật tracing cho truy vấn (`TRACING ON` trong cqlsh) và đếm số replica/số dải được hỏi ◇; theo dõi cảnh báo guardrail.

**Xử lý.** Quy tắc: index cục bộ chỉ dùng khi `WHERE` **đã có partition key** (lọc trong một partition) hoặc cho truy vấn hiếm, chấp nhận chậm. Truy vấn nóng theo cột khác thì dựng bảng riêng (hoặc global index trên ScyllaDB), chấp nhận chi phí ghi.

### 9.5 `null`, ghi đè collection và tombstone tự sinh

**Hiện tượng.** Bảng chỉ có `INSERT`, không ai `DELETE`, nhưng log báo đọc trúng hàng nghìn tombstone.

**Nguyên nhân.** Ba nguồn tombstone không đến từ `DELETE`:

1. Gán `null` cho một cột (thường do prepared statement bind `null` cho trường không có giá trị) ghi một **cell tombstone**, vì hệ thống không đọc trước nên không biết cột đó vốn đã trống. ◇
2. Gán nguyên một collection chưa frozen ghi tombstone phủ các phần tử cũ (mục 6). ◇
3. TTL: cell hết hạn trở thành tombstone. ◇

Khi một truy vấn quét quá `tombstone_warn_threshold` (1000) tombstone, node ghi cảnh báo; quá `tombstone_failure_threshold` (100000), truy vấn bị huỷ. [C4]

**Xử lý.** Không bind `null` (driver Java có khái niệm *unset* để bỏ qua cột ◇); dùng `frozen` cho collection luôn thay nguyên khối; cập nhật collection bằng phép cộng/trừ phần tử thay vì gán lại. Cơ chế dọn tombstone và `gc_grace_seconds` thuộc WC-02.

### 9.6 `INSERT` và `UPDATE` không hoàn toàn giống nhau

**Hiện tượng.** Một hàng "biến mất" sau khi đặt cột cuối cùng của nó về `null`, dù không ai xoá hàng.

**Nguyên nhân.** Định dạng hàng có trường **primary key liveness** riêng (mục 3.1). `INSERT` ghi liveness cho hàng; `UPDATE` chỉ ghi các cell. Một hàng tạo ra **chỉ bằng** `UPDATE` tồn tại nhờ các cell của nó: khi mọi cell ngoài khoá đều bị xoá hoặc hết TTL, hàng không còn gì để "sống". Hàng tạo bằng `INSERT` vẫn còn (với các cột `null`) vì liveness của nó còn. ◇ Trường liveness có trong định dạng theo [C5]; hành vi CQL nêu ở đây là kiến thức nền, chưa chạy kiểm chứng trong đợt này.

**Xử lý.** Chọn một kiểu ghi nhất quán cho mỗi bảng. Nếu cần hàng tồn tại độc lập với các cột, dùng `INSERT`. Lưu ý TTL đặt trên `INSERT` áp cả cho liveness của hàng.

---

## 10. Lab

> [!info] Chưa chạy
> Sandbox viết bài này không tải được Cassandra hay ScyllaDB (máy chủ tải về và kho Maven đều bị chặn, không có Docker daemon). Các lệnh dưới đây **chưa được chạy**; kết quả ghi kèm là **kỳ vọng theo tài liệu**. Chạy được trên một node Cassandra 5.0 đơn (`docker run cassandra:5.0`) với `cqlsh`.

```sql
CREATE KEYSPACE lab WITH replication = {'class':'SimpleStrategy','replication_factor':1};
USE lab;
CREATE TABLE readings (sensor_id text, day date, ts timestamp, value double, unit text STATIC,
  PRIMARY KEY ((sensor_id, day), ts)) WITH CLUSTERING ORDER BY (ts DESC);

-- (1) upsert: hai INSERT cùng khoá, còn một hàng, giá trị sau thắng
INSERT INTO readings (sensor_id, day, ts, value, unit) VALUES ('s-17','2026-12-23','2026-12-23 12:00:00+0000', 1.0, 'C');
INSERT INTO readings (sensor_id, day, ts, value) VALUES ('s-17','2026-12-23','2026-12-23 12:00:00+0000', 2.0);
SELECT ts, value, unit, writetime(value) FROM readings WHERE sensor_id='s-17' AND day='2026-12-23';

-- (2) token của partition
SELECT token(sensor_id, day), sensor_id, day FROM readings;

-- (3) thiếu một nửa partition key: kỳ vọng bị từ chối, gợi ý ALLOW FILTERING
SELECT * FROM readings WHERE sensor_id='s-17';

-- (4) UPDATE-only so với INSERT (mục 9.6)
CREATE TABLE t (k int, c int, v text, PRIMARY KEY (k, c));
UPDATE t SET v='a' WHERE k=1 AND c=1;
INSERT INTO t (k, c, v) VALUES (1, 2, 'b');
UPDATE t SET v=null WHERE k=1 AND c=1;
UPDATE t SET v=null WHERE k=1 AND c=2;
SELECT * FROM t WHERE k=1;      -- kỳ vọng: chỉ còn hàng c=2 với v=null

-- (5) tombstone do gán nguyên collection
CREATE TABLE tg (id int PRIMARY KEY, tags set<text>);
INSERT INTO tg (id, tags) VALUES (1, {'a'});       -- có kèm tombstone phủ collection
UPDATE tg SET tags = tags + {'b'} WHERE id = 1;    -- chỉ thêm cell
```

Sau bước 5, chạy `nodetool flush lab tg` rồi `sstabledump` trên file `Data.db` của bảng `tg` để nhìn thấy `deletion_info` của cột `tags` ở hàng đầu và không có ở lần ghi thứ hai. Với bước 4, `sstabledump` cho thấy hàng `c=2` có `liveness_info`, hàng `c=1` thì không. (Tên trường theo đầu ra `sstabledump` ◇.)

---

## 11. Hiểu lầm thường gặp

> [!question]- "Partition key giống khoá phân vùng bảng của PostgreSQL?"
> Không. Trong PostgreSQL, partitioning chia một bảng thành vài chục tới vài nghìn bảng con trên **cùng một máy**. Ở đây partition key quyết định **máy nào** giữ dữ liệu và số partition thường tính bằng triệu hay tỷ.

> [!question]- "Clustering key cũng giúp tìm dữ liệu trên toàn bảng?"
> Không. Nó chỉ có nghĩa **bên trong** một partition. Không có partition key thì clustering key không giúp định vị gì.

> [!question]- "Tạo index là truy vấn theo cột nào cũng nhanh?"
> Index của Cassandra là cục bộ từng node. Thiếu partition key thì coordinator vẫn phải hỏi nhiều node; chi phí tăng theo kích thước cụm. [C8]

> [!question]- "Wide-column nghĩa là lưu theo cột như ClickHouse?"
> Không. Dữ liệu vẫn lưu **theo hàng**, gom theo partition. "Wide" nói về việc một partition có thể có rất nhiều hàng/cột thưa. Lưu theo cột là họ Columnar OLAP.

> [!question]- "Không DELETE thì không có tombstone?"
> Sai. Gán `null`, gán nguyên collection và TTL đều sinh tombstone (mục 9.5).

> [!question]- "Materialized view là cách chuẩn để có bảng thứ hai?"
> Trong Cassandra 5.0 nó tắt theo mặc định [C4] và có các giới hạn về tính nhất quán. Nhiều đội chọn tự ghi hai bảng để kiểm soát được hành vi lỗi.

> [!question]- "Partition càng lớn thì đọc một lát càng chậm tương ứng?"
> Không tuyến tính: row index cho phép nhảy tới lát. Cái đắt của partition lớn nằm ở compaction, repair, streaming, bộ nhớ cho index và các truy vấn phải duyệt cả partition.

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Bảng `PRIMARY KEY ((a, b), c, d)`. Truy vấn nào chạy được không cần index hay `ALLOW FILTERING`: (i) `a=1 AND b=2`; (ii) `a=1`; (iii) `a=1 AND b=2 AND c>5`; (iv) `a=1 AND b=2 AND d=7`?
> (i) và (iii). (ii) thiếu một cột của partition key nên không tính được token. (iv) bỏ qua clustering column `c` nên kết quả không phải một lát liên tục.

> [!question]- Câu 2. Bảng log `PRIMARY KEY (service, ts)` nhận 5000 sự kiện/giây cho một service. Vấn đề gì sẽ đến và sửa thế nào?
> Partition `service` lớn vô hạn (432 triệu hàng/ngày) và nóng. Sửa: partition key `(service, hour, bucket)` với bucket băm để vừa chặn kích thước vừa rải tải ghi.

> [!question]- Câu 3. Vì sao guardrail `partition_size_fail_threshold` không phải lưới an toàn đủ tin?
> Mặc định tắt; chỉ kiểm tra khi ghi SSTable; vượt ngưỡng chỉ ghi log lỗi; và tính theo từng SSTable nên bỏ sót partition lớn rải trên nhiều SSTable. [C4]

> [!question]- Câu 4. Hai client cùng lúc `UPDATE users SET email=… WHERE id=1` và `UPDATE users SET phone=… WHERE id=1`. Kết quả?
> Cả hai đều được giữ: gộp diễn ra theo từng cell với timestamp riêng, không theo cả hàng. Nếu cả hai cùng sửa `email`, cell có timestamp lớn hơn thắng (WC-03).

> [!question]- Câu 5. Cụm tăng từ 6 lên 60 node. Truy vấn theo partition key và truy vấn chỉ theo cột có SAI thay đổi chi phí thế nào?
> Theo partition key: không đổi, vẫn hỏi số replica theo consistency level. Chỉ theo cột SAI: số node/dải token phải hỏi tăng theo cụm.

> [!question]- Câu 6. Vì sao đổi `status` của đơn hàng trong `orders_by_status_day` không phải là một `UPDATE`?
> `status` thuộc partition key. Đổi nó nghĩa là hàng thuộc partition khác (có thể ở node khác): phải `DELETE` ở partition cũ và `INSERT` ở partition mới, hai thao tác không nguyên tử trừ khi bọc trong logged batch.

---

## 13. Checklist thực hành

- [ ] Mỗi bảng gắn với một truy vấn có tên; truy vấn đó chạm một partition và đọc một lát liên tục.
- [ ] Mỗi partition key có **chặn trên** về số hàng và dung lượng, tính bằng công thức ở mục 4.2 với tải của 2 năm tới.
- [ ] Không partition key nào có cardinality thấp hoặc phân bố lệch mạnh mà không kèm xô.
- [ ] Không có collection lớn dần không giới hạn; collection thay nguyên khối thì khai báo `frozen`.
- [ ] Ứng dụng không bind `null` vào prepared statement.
- [ ] Mọi `CREATE INDEX` đều có câu trả lời cho "truy vấn này có kèm partition key không?".
- [ ] Đã bật các guardrail kích thước partition/collection ở mức cảnh báo để có tín hiệu sớm.
- [ ] Có kế hoạch cho việc các bảng nhân bản lệch nhau: ghi idempotent, batch, đối soát.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track (WC-02 storage engine, WC-03 phân tán, WC-04 giao dịch, WC-05 ScyllaDB) được liên kết từ hub khi hoàn tất.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| 5.0.9 là GA mới nhất (2026-08-07); 4.1.12, 4.0.21 còn bảo trì | C1 |
| Định nghĩa partition key, clustering column; partition định vị bằng hash; range theo clustering; INSERT là upsert; static column và ràng buộc; CLUSTERING ORDER; mặc định `gc_grace_seconds`, `bloom_filter_fp_chance`, compaction; băng thông báo 6.0-alpha2 | C2 |
| `Data.db` xếp partition theo token, hàng theo clustering; partition rải nhiều SSTable; `Index.db`/`Partitions.db`/`Rows.db`; định dạng `big` mặc định, BTI mới ở 5.0 | C3 |
| Partitioner mặc định; `column_index_size`; ngưỡng tombstone; ngưỡng batch; `materialized_views_enabled`, `sasi_indexes_enabled`; guardrail partition/collection tắt mặc định và ba giới hạn của guardrail kích thước partition; `default_secondary_index`; ngưỡng SAI 32 | C4 |
| Cấu trúc unfiltered/row/marker, các cờ, cột đơn và cột phức | C5 |
| Collection cho dữ liệu nhỏ, không phân trang; list đọc trước khi ghi, append không idempotent; TTL theo phần tử; tuple luôn frozen; hạn chế của counter; vector | C6 |
| Cơ chế SAI: memtable index, flush hai pha, trie/kd-tree, compaction, đường đọc và post-filtering; so với 2i | C7 |
| 2i dựng cục bộ từng node, hiệu năng kém, khuyến nghị SAI | C8 |
| Khi nào không dùng 2i; ngưỡng 100K tombstone | C9 |
| Ràng buộc định nghĩa MV; cảnh báo CASSANDRA-13826 | C10 |
| Công thức Nv và kích thước partition; 8 byte metadata/cell; giới hạn 2 tỷ cell; bucketing | C11 |
| Tính năng mới của 5.0 (SAI/CEP-7, trie, UCS, vector, `sstablepartitions`) | C12 |
| ScyllaDB 2026.4 là nhánh docs ổn định; global secondary index dựng trên materialized view, truy vấn hai bước | S1 |
| ◇ Quy tắc đầy đủ của mệnh đề WHERE; static row sống sau khi xoá hết hàng con; frozen là một cell; tombstone khi gán nguyên collection và khi bind `null`; TTL thành tombstone; MV đọc-trước-khi-ghi và cập nhật bất đồng bộ; liveness của INSERT so với UPDATE; local index của ScyllaDB; tên công cụ/trường trong `nodetool`, `sstabledump`, tracing | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — Apache Cassandra, *Downloading Cassandra*: https://cassandra.apache.org/_/download.html
- **C2** — Cassandra 5.0 docs, *Data Definition (DDL)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/ddl.html
- **C3** — Cassandra 5.0 docs, *Storage Engine*: https://cassandra.apache.org/doc/latest/cassandra/architecture/storage-engine.html
- **C4** — `cassandra.yaml` nhánh `cassandra-5.0`: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/conf/cassandra.yaml
- **C5** — Mã nguồn `UnfilteredSerializer.java` nhánh 5.0: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/src/java/org/apache/cassandra/db/rows/UnfilteredSerializer.java
- **C6** — Cassandra 5.0 docs, *Data Types*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/types.html
- **C7** — Cassandra 5.0 docs, *SAI concepts*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/indexing/sai/sai-concepts.html
- **C8** — Cassandra 5.0 docs, *Secondary indexes (2i) concepts*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/indexing/2i/2i-concepts.html
- **C9** — Cassandra 5.0 docs, *When to use an index (2i)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/indexing/2i/2i-when-to-use.html
- **C10** — Cassandra 5.0 docs, *Materialized Views*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/mvs.html
- **C11** — Cassandra 5.0 docs, *Data modeling: refining*: https://cassandra.apache.org/doc/latest/cassandra/developing/data-modeling/data-modeling_refining.html
- **C12** — Cassandra 5.0 docs, *New features in 5.0*: https://cassandra.apache.org/doc/latest/cassandra/new/index.html
- **S1** — ScyllaDB Manual (2026.4), *Global Secondary Indexes*: https://docs.scylladb.com/manual/stable/features/secondary-indexes.html

> Lưu ý trung thực: (1) Toàn bộ lab ở mục 10 **chưa chạy**; kết quả là kỳ vọng. (2) Các điểm đánh dấu ◇ là kiến thức nền về hành vi Cassandra mà tôi không mở được trang tài liệu chứng minh trong đợt này; đặc biệt mục 9.6 (liveness của `INSERT` so với `UPDATE`) và cơ chế cập nhật materialized view nên được tự kiểm bằng lab trước khi dựa vào. (3) Trang 2i concepts tự mâu thuẫn ở một câu (gọi 2i là "globally-distributed" trong khi mô tả nó dựng cục bộ từng node); bài theo mô tả cục bộ. (4) Giá trị `bloom_filter_fp_chance = 0.00075` lấy từ bảng tuỳ chọn trên trang DDL; nhiều tài liệu cũ ghi 0.01 cho STCS, tôi chưa đối chiếu mã nguồn để biết con số nào áp dụng cho chiến lược nào. (5) `cassandra.yaml` nhánh 5.0 đặt `storage_compatibility_mode: CASSANDRA_4`, nghĩa là một số định dạng mới của 5.0 chỉ được dùng sau khi đổi chế độ này; bài không đi sâu. (6) Trang secondary index của ScyllaDB mang nhãn 2026.4 nhưng ghi cập nhật lần cuối tháng 9/2024; tôi chưa kiểm tra hành vi index trên bảng dùng tablets.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02 Đường ghi, đường đọc, tombstone và compaction]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON|DOC-01 MongoDB: mô hình tài liệu và BSON]] · [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|GR-01 Mô hình và truy vấn đồ thị: property graph, RDF, và vì sao join sâu thì đắt]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
