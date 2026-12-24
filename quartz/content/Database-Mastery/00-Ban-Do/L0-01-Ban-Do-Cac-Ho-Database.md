---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐
estimated-read: 25 min
tags: [database, database-mastery, data-model, storage-engine, nosql, newsql, replication, learning]
aliases: [Bản đồ các họ database, Database families map, Phân loại database, SQL vs NoSQL tổng quan]
---

# L0-01 — Bản đồ các họ database: mô hình dữ liệu, cách lưu, cách nhân bản

> **Bài này dành cho ai?** Bạn đã dùng thành thạo một relational database (ví dụ PostgreSQL) và muốn có **một khung phân loại** để đặt mọi database khác vào đúng chỗ, thay vì nhớ từng sản phẩm như một danh sách rời rạc.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đây là bài mở đầu; mỗi họ có track chuyên sâu riêng.

> [!question] Đọc xong bạn trả lời được 5 câu này
> 1. "NoSQL" thực ra gồm những họ nào, và chúng khác nhau ở điểm gì ngoài cú pháp truy vấn?
> 2. Vì sao cùng một bảng hồ sơ mà PostgreSQL, Cassandra, ClickHouse và Elasticsearch đặt byte trên đĩa theo bốn kiểu khác hẳn nhau?
> 3. Vì sao ClickHouse đếm 1 tỷ dòng nhanh nhưng sửa 1 dòng lại đắt?
> 4. Khi một node chết, database nào có thể mất ghi đã được xác nhận, và vì sao?
> 5. Một hệ thống nghiệp vụ điển hình nên giữ dữ liệu gốc ở đâu và nhân bản phục vụ đọc ra những họ nào?

> [!summary] TL;DR (6 dòng)
> 1. Mọi database là câu trả lời cho **ba câu hỏi độc lập**: dữ liệu có hình dạng gì (mô hình), byte nằm trên đĩa thế nào (lưu trữ), nhiều máy đồng ý với nhau ra sao (nhân bản).
> 2. Có **4 cách xếp dữ liệu** chính: row store, LSM-tree, column store, inverted index. Hầu hết database là một trong bốn, hoặc ghép chúng lại.
> 3. Có **3 mô hình nhân bản** chính: single-leader, leaderless, đồng thuận theo từng mảnh dữ liệu (Raft/Paxos per range).
> 4. Mười họ database trong bản đồ dưới đây chỉ là **các tổ hợp hay gặp** của ba câu trả lời đó.
> 5. Không có họ nào thắng mọi workload: tối ưu cho đọc, cho ghi và cho dung lượng kéo nhau như ba góc tam giác.
> 6. Hệ thống thực tế thường có **một bản ghi gốc** (thường là relational) và nhiều **bản sao dẫn xuất** ở các họ khác, đồng bộ qua CDC hoặc event.

---

## 0. Ẩn dụ: kho hồ sơ giấy của một chi nhánh

Hình dung phòng lưu trữ hồ sơ vay của một chi nhánh ngân hàng. Cùng một chồng hồ sơ, người quản lý kho có thể tổ chức theo nhiều cách:

| Cách tổ chức kho giấy | Tương ứng |
|---|---|
| Mỗi hồ sơ một bìa, xếp vào tủ theo mã hồ sơ, có sổ mục lục | Row store + B-tree index |
| Hồ sơ mới cứ đặt lên chồng "mới về"; cuối ngày sắp xếp và gộp vào các thùng đã đánh số | LSM-tree |
| Tách riêng: một tập chỉ ghi số tiền của mọi hồ sơ, một tập chỉ ghi ngày giải ngân | Column store |
| Một cuốn sổ "từ khoá → những hồ sơ có từ đó" | Inverted index |
| Photo mỗi hồ sơ thành 3 bản gửi 3 kho khác nhau | Replication |

Không cách nào "đúng nhất". Cách xếp theo bìa trả lời nhanh câu "đưa tôi hồ sơ số 1001", cách tách theo tập trả lời nhanh câu "tổng dư nợ quý này". Phần còn lại của bài làm cho ẩn dụ này chính xác về kỹ thuật.

---

## 1. Ba câu hỏi phân loại

```
                     MỘT DATABASE BẤT KỲ
                             │
     ┌───────────────────────┼────────────────────────┐
     │                       │                        │
 ① MÔ HÌNH DỮ LIỆU     ② CÁCH LƯU TRÊN ĐĨA      ③ CÁCH NHÂN BẢN
 "dữ liệu có hình gì,   "byte xếp thế nào,       "nhiều máy đồng ý
  hỏi nó bằng gì"        tối ưu đọc hay ghi"      với nhau ra sao"
     │                       │                        │
 bảng · tài liệu ·       row store · LSM ·        single-leader ·
 key-value · đồ thị ·    column store ·           leaderless ·
 văn bản · vector        inverted index           đồng thuận theo mảnh
```

Ba câu hỏi này **độc lập với nhau**. Hai ví dụ cho thấy điều đó:

- CockroachDB cho bạn mô hình **bảng SQL** (câu ①) nhưng bên dưới lưu bằng **LSM-tree** (câu ②) và nhân bản bằng **Raft theo từng range** (câu ③). [S5]
- MongoDB cho bạn mô hình **tài liệu** nhưng storage engine mặc định WiredTiger dùng MVCC, journal kiểu write-ahead log và checkpoint, tức là rất gần một relational engine ở tầng lưu trữ. [S2]

Vì vậy câu "SQL hay NoSQL?" quá thô: nó chỉ hỏi câu ①. Hai database cùng là "NoSQL" có thể khác nhau ở ② và ③ nhiều hơn là khác PostgreSQL.

![[Database-Mastery/assets/dbm-l0-01-ban-do-10-ho-database.svg]]

---

## 2. Câu hỏi ②: bốn cách xếp dữ liệu trên đĩa

![[Database-Mastery/assets/dbm-l0-01-mot-ban-ghi-bon-cach-luu.svg]]

### 2.1 Row store: cả hàng nằm cạnh nhau

Mỗi bản ghi được lưu **trọn vẹn tại một chỗ** trong một page. Index là cấu trúc riêng trỏ tới vị trí hàng.

- PostgreSQL: hàng nằm trong **heap**, mọi index (kể cả primary key) trỏ tới địa chỉ `(page, slot)`. Chi tiết: [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]].
- MySQL InnoDB: hàng nằm **ngay trong lá của B-tree primary key** (clustered index); mỗi secondary index lưu kèm giá trị primary key để tra ngược. [S8] Chi tiết: [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]].

Hệ quả: đọc hoặc sửa **một** bản ghi rất rẻ (một vài page). Quét **một cột** của hàng triệu bản ghi thì đắt, vì phải kéo cả những cột không cần.

### 2.2 LSM-tree: ghi nối đuôi, sắp xếp sau

Ghi mới đi vào **commit log** (để bền) và **memtable** trong RAM (đã sắp xếp). Khi memtable đầy, nó được ghi xuống đĩa thành một file **SSTable bất biến**. Tiến trình nền **compaction** gộp các SSTable lại. Đây đúng là đường ghi mà tài liệu Cassandra mô tả: commit log → memtable → SSTable, kèm compaction. [S3]

Hệ quả:

- **Ghi nhanh** vì chỉ ghi tuần tự, không sửa tại chỗ.
- **Đọc đắt hơn** vì một key có thể nằm ở memtable và nhiều SSTable; phải gộp kết quả (bloom filter giúp bỏ qua file chắc chắn không chứa key, xem [[concepts/probabilistic-data-structures]]).
- **Xoá là ghi thêm** một dấu "đã xoá" (tombstone); dữ liệu chỉ biến mất thật khi compaction.
- Compaction tạo **write amplification**: cùng một byte bị ghi lại nhiều lần. [S3]

Tự dựng từ đầu để hiểu: [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]] · [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format]] · [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]].

### 2.3 Column store: mỗi cột một dãy

Giá trị của **cùng một cột** nằm liền nhau. Truy vấn phân tích chỉ đọc các cột nó cần, và vì các giá trị cùng kiểu đứng cạnh nhau nên nén rất tốt.

ClickHouse (họ MergeTree) là ví dụ điển hình: mỗi lần insert tạo một **part**, các part được gộp dần ở nền; trong mỗi part dữ liệu **sắp theo primary key**, và index chỉ lưu **một mốc cho mỗi khối 8192 hàng** (granule) thay vì một mục cho mỗi hàng. [S4] Index thưa như vậy đủ nhỏ để nằm trong RAM, và nhiệm vụ của nó là **loại bỏ khối**, không phải tìm đúng một hàng.

Hệ quả: tổng hợp trên hàng tỷ dòng rất nhanh; sửa hoặc xoá từng hàng thì đắt, và tra một hàng theo khoá chậm hơn row store.

### 2.4 Inverted index: từ → danh sách tài liệu

Thay vì "tài liệu → các từ trong nó", cấu trúc lưu "từ → những tài liệu chứa từ đó". Tìm `hợp đồng` là giao hai danh sách.

Elasticsearch xây trên Lucene: dữ liệu mới vào bộ đệm trong RAM, định kỳ được ghi thành một **segment** mới (thao tác **refresh**), sau đó mới tìm kiếm được. Tài liệu chính thức gọi đây là *near real-time search*: tài liệu thường tìm được trong vòng 1 giây sau khi index, không phải ngay lập tức. [S6] Segment cũng **bất biến** và được gộp dần, rất giống tinh thần LSM.

### 2.5 Tam giác đánh đổi

```
                 ĐỌC NHANH
                    ▲
        B-tree      │      Column store (đọc phân tích)
        Hash table  │      Inverted index (đọc tìm kiếm)
                    │
   GHI NHANH ◄──────┴──────► ÍT DUNG LƯỢNG
        LSM-tree               Column store (nén)
        Append-only log
```

Không cấu trúc nào tối ưu cả ba góc cùng lúc. Tài liệu nghiên cứu gọi đây là *RUM conjecture* (Read, Update, Memory). [P6] Cách dùng thực tế của tam giác: khi ai đó nói "database X nhanh", hãy hỏi lại **nhanh ở góc nào và trả giá ở góc nào**.

---

## 3. Mười họ database

Bảng dưới đọc theo hàng ngang. Cột "Truy vấn tự nhiên" là loại câu hỏi mà họ đó trả lời rẻ nhất.

| Họ | Đại diện | Truy vấn tự nhiên | Lưu trữ chính | Điểm cần nhớ |
|---|---|---|---|---|
| **Relational** | PostgreSQL, MySQL, Oracle | Join nhiều bảng, giao dịch nhiều hàng | Row store + B-tree + WAL | Giao dịch ACID đầy đủ; mở rộng ghi chủ yếu theo chiều dọc. Oracle dựng lại bản cũ từ **undo** để đọc nhất quán [S9] |
| **Key-value trong RAM** | Redis, Valkey | Lấy/ghi theo đúng một key | Hash table trong RAM, value có kiểu | Rất nhanh; độ bền là tuỳ chọn. Xem [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] |
| **Document** | MongoDB | Đọc/ghi trọn một tài liệu lồng nhau | B-tree (WiredTiger), MVCC, journal | Khoá ở mức tài liệu, nén snappy mặc định [S2] |
| **Search** | Elasticsearch, OpenSearch | Tìm toàn văn, lọc nhiều trường, chấm điểm | Inverted index theo segment | Gần thời gian thực, không phải tức thời [S6]; không nên là bản ghi gốc |
| **Wide-column** | Cassandra, ScyllaDB | Ghi rất nhiều, đọc theo partition key | LSM-tree | Phải mô hình hoá theo truy vấn; không join [S3] |
| **Columnar OLAP** | ClickHouse | Tổng hợp trên rất nhiều hàng, ít cột | Column store, part đã sắp, index thưa | Sửa/xoá từng hàng đắt [S4] |
| **Time-series** | TimescaleDB, InfluxDB | Khoảng thời gian + tổng hợp | Chia chunk theo thời gian, nén dạng cột | TimescaleDB là extension của PostgreSQL: hypertable tự chia chunk, mặc định 7 ngày [S10] |
| **Distributed SQL** | CockroachDB, TiDB, Spanner | SQL và giao dịch trên nhiều node | SQL → key-value, chia range, Raft, LSM | Mỗi range mặc định 3 bản sao, ghi cần đa số đồng ý [S5] |
| **Vector** | pgvector, Qdrant, Milvus | "Tìm k vector gần nhất" | Index ANN: HNSW, IVF | Kết quả **gần đúng**; HNSW truy vấn tốt hơn nhưng build chậm và tốn RAM hơn IVFFlat [S7] |
| **Graph** | Neo4j | Đi theo quan hệ nhiều bước | Node trỏ trực tiếp tới quan hệ kề | *Index-free adjacency*: mỗi bước đi không cần tra index [S11] |

> [!tip] Hai họ "ẩn" trong PostgreSQL
> Trước khi thêm một hệ thống mới, kiểm tra xem PostgreSQL đã đủ chưa: JSONB cho dữ liệu dạng tài liệu ([[Database-Patterns/PostgreSQL/16-JSON-JSONB-Complete-Guide]]), recursive CTE cho đồ thị nhỏ ([[Database-Patterns/PostgreSQL/14-CTE-Recursive-Advanced-SQL]]), partition + BRIN cho time-series ([[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]]), pgvector cho vector. Thêm một họ mới là thêm một hệ thống phải vận hành, sao lưu và đồng bộ.

---

## 4. Câu hỏi ③: ba mô hình nhân bản

| Mô hình | Ai nhận ghi | Khi node nhận ghi chết | Đại diện |
|---|---|---|---|
| **Single-leader** | Một node (leader/primary); các replica chép lại | Bầu hoặc chỉ định leader mới. Nếu nhân bản **bất đồng bộ**, ghi đã xác nhận nhưng chưa kịp chép có thể mất | PostgreSQL, MySQL, MongoDB replica set, Redis |
| **Leaderless** | Bất kỳ node nào giữ bản sao; client chọn cần bao nhiêu node xác nhận | Không cần bầu lại; nhất quán phụ thuộc số node đọc/ghi phải đồng ý | Cassandra, ScyllaDB (dòng Dynamo) |
| **Đồng thuận theo mảnh** | Leader của từng mảnh (range/region), ghi phải được đa số bản sao chấp nhận | Đa số còn sống thì bầu leader mới, không mất ghi đã commit | CockroachDB, TiDB, Spanner |

Điểm then chốt cho thiết kế hệ thống: **"đã trả OK cho client" không đồng nghĩa "không thể mất"**. Với single-leader bất đồng bộ, khoảng giữa lúc leader xác nhận và lúc replica nhận được là cửa sổ mất dữ liệu khi failover. Redis ghi thẳng điều này trong đặc tả cluster của họ. [S1] Nền tảng lý thuyết: [[concepts/consistency-models-spectrum]] · [[concepts/consensus-raft-paxos]].

---

## 5. Khung chọn nhanh

Đi từ trên xuống, dừng ở dòng đầu tiên khớp.

| Nếu nhu cầu chính là… | Bắt đầu từ | Lý do |
|---|---|---|
| Giao dịch nhiều bảng, ràng buộc toàn vẹn, là **bản ghi gốc** | Relational | Chỉ họ này cho ACID + join + constraint trọn gói |
| Tra theo key trong dưới mili-giây, dữ liệu tái tạo được | Key-value trong RAM | Không có I/O đĩa trên đường đọc |
| Tìm toàn văn, lọc tự do nhiều trường | Search | Inverted index sinh ra cho việc này |
| Báo cáo tổng hợp trên hàng trăm triệu dòng trở lên | Columnar OLAP | Chỉ đọc cột cần, nén tốt |
| Ghi cực lớn, truy vấn biết trước, chịu được mô hình cứng | Wide-column | LSM + leaderless mở rộng ghi tuyến tính |
| Cần SQL + giao dịch nhưng một node không còn đủ | Distributed SQL | Giữ ngữ nghĩa SQL khi phân tán |
| Tìm theo độ giống ngữ nghĩa | Vector (thử pgvector trước) | ANN index |
| Câu hỏi là "đi qua nhiều tầng quan hệ" | Graph (thử recursive CTE trước) | Duyệt quan hệ rẻ theo từng bước |

Bài L0-02 (dự kiến) sẽ mở rộng bảng này thành quy trình chọn có số liệu workload.

---

## 6. Một kiến trúc polyglot điển hình

> [!note] Mức chắc chắn
> Phần này là **kiến trúc minh hoạ** cho cách ghép các họ database quanh một bản ghi gốc. Nó không mô tả một hệ thống cụ thể nào; các nhánh ghi "nếu cần" chỉ nên thêm khi đo được nhu cầu.

```
                 ┌──────────────────────────────┐
   ghi nghiệp vụ │  Relational = BẢN GHI GỐC    │  đơn hàng, trạng thái, phân quyền
   ─────────────►│  (ACID, constraint, audit)   │
                 └──────────────┬───────────────┘
                                │ log thay đổi → CDC → message broker
        ┌───────────────┬───────┴────────┬──────────────────┐
        ▼               ▼                ▼                  ▼
   Cache            Search           Read model          Kho phân tích
   key-value        tìm kiếm         dạng tài liệu       báo cáo tổng hợp
   trong RAM        toàn văn         (nếu cần)           (nếu cần)
```

- **Bản ghi gốc ở relational.** Đơn hàng, trạng thái xử lý, quyền truy cập cần giao dịch và ràng buộc. Mọi họ khác là **bản dẫn xuất**, có thể dựng lại từ gốc.
- **Đồng bộ một chiều qua log, không ghi kép.** Ứng dụng chỉ ghi vào bản ghi gốc; các hệ khác nhận thay đổi từ log (CDC hoặc outbox). Ghi kép từ ứng dụng vào hai hệ không có giao dịch chung, nên một lần lỗi giữa chừng là hai bên lệch nhau mà không ai biết.
- **Cache chỉ chứa thứ dựng lại được.** Mất toàn bộ cache thì hệ thống chậm đi chứ không sai; phải thiết kế sẵn cho trường hợp cache lệch so với gốc (TTL, vô hiệu hoá theo sự kiện).
- **Search là chỉ mục dẫn xuất.** Nó phục vụ tra cứu theo nội dung, chậm hơn gốc một nhịp và có thể dựng lại từ đầu. Điều kiện lọc theo quyền phải được dịch sang truy vấn của search engine, không lọc sau ở ứng dụng.
- **Báo cáo nặng không chạy trên primary OLTP.** Truy vấn dài tranh I/O và bộ nhớ với giao dịch, và trên engine MVCC còn giữ lại các phiên bản cũ khiến bảng phình. Đưa chúng sang replica hoặc kho phân tích.

---

## 7. Hiểu lầm thường gặp

> [!question]- "NoSQL nghĩa là không có giao dịch, không nhất quán?"
> Không. Đó là hai trục khác nhau. MongoDB có MVCC và journal ở tầng lưu trữ [S2]; distributed SQL cho giao dịch serializable trên nhiều node [S5]. Ngược lại, một relational database nhân bản bất đồng bộ vẫn có thể mất ghi khi failover.

> [!question]- "LSM-tree luôn ghi nhanh hơn B-tree?"
> Nhanh hơn ở **đường ghi trực tiếp**, nhưng compaction trả lại chi phí ở nền dưới dạng I/O và write amplification [S3]. Khi compaction không theo kịp, độ trễ đọc tăng vì phải gộp nhiều file hơn.

> [!question]- "Column store là bảng có nhiều index?"
> Không. Nó đổi **cách đặt byte**: mỗi cột một dãy riêng. Index của ClickHouse còn thưa hơn hẳn index của row store (một mốc cho 8192 hàng) [S4].

> [!question]- "Elasticsearch làm database chính được không?"
> Nó không được thiết kế cho vai đó: dữ liệu vừa ghi chưa tìm được ngay [S6], và không có giao dịch nhiều tài liệu. Dùng làm chỉ mục dẫn xuất từ bản ghi gốc.

> [!question]- "Vector database trả về kết quả chính xác?"
> Index ANN trả kết quả **gần đúng**: tài liệu pgvector nói rõ sau khi thêm index gần đúng, kết quả truy vấn có thể khác đi [S7]. Phải đo recall, không chỉ đo tốc độ.

> [!question]- "Thêm database chuyên dụng luôn tốt hơn nhồi vào PostgreSQL?"
> Mỗi hệ thống thêm vào là thêm một đường đồng bộ, một nơi dữ liệu có thể lệch, một thứ phải sao lưu và nâng cấp. Chỉ thêm khi đo được PostgreSQL không đáp ứng.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. CockroachDB thuộc "SQL" hay "NoSQL" nếu xét riêng tầng lưu trữ?
> Tầng lưu trữ là key-value trên LSM-tree, nhân bản bằng Raft; tầng trên cùng mới là SQL. Câu hỏi cho thấy nhãn SQL/NoSQL chỉ nói về mô hình dữ liệu.

> [!question]- Câu 2. Vì sao xoá trong Cassandra lại làm tốn thêm dung lượng trong ngắn hạn?
> Vì SSTable bất biến: xoá là ghi thêm một tombstone. Dữ liệu cũ và tombstone chỉ biến mất khi compaction gộp các file đó.

> [!question]- Câu 3. Bảng 500 triệu hàng, 40 cột. Truy vấn `SELECT status, count(*) GROUP BY status`. Row store và column store khác nhau ở đâu?
> Row store phải đọc qua các page chứa cả 40 cột (hoặc một index phù hợp). Column store chỉ đọc đúng dãy `status`, vốn nén rất tốt vì ít giá trị khác nhau.

> [!question]- Câu 4. Redis master trả `OK` cho một lệnh ghi rồi chết ngay. Replica được đưa lên. Lệnh đó còn không?
> Có thể mất: nhân bản mặc định là bất đồng bộ, master không chờ replica trước khi trả lời.

> [!question]- Câu 5. Nêu một lý do để **không** đưa Elasticsearch vào khi chỉ cần tìm theo tiền tố mã hồ sơ.
> B-tree index của PostgreSQL (hoặc `pg_trgm` cho tìm gần đúng) đã đáp ứng; thêm ES là thêm một pipeline đồng bộ và độ trễ gần thời gian thực. Xem [[Database-Patterns/PostgreSQL/12-UNION-and-LIKE-Optimization]].

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · bản đồ bài cũ: [[Database-Mastery/01-Ban-Do-Bai-Cu]]
- Lưu trữ: [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]] · [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]] · [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]]
- Phân tán: [[concepts/consistency-models-spectrum]] · [[concepts/consensus-raft-paxos]] · [[concepts/distributed-clocks-ordering]]
- Bài tiếp theo trong series: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn | Đã mở trang ngày 2026-12-23? |
|---|---|---|
| Redis nhân bản bất đồng bộ; ghi đã xác nhận có thể mất khi failover | S1 | Có |
| MongoDB: WiredTiger mặc định, khoá mức tài liệu, MVCC, journal + checkpoint, nén snappy | S2 | Có |
| Cassandra: commit log → memtable → SSTable bất biến; compaction gây write amplification | S3 | Có |
| ClickHouse MergeTree: part gộp nền, sắp theo primary key, index thưa, granule 8192 hàng | S4 | Có |
| CockroachDB: SQL → KV, range mặc định 3 bản sao, Raft, storage LSM (Pebble) | S5 | Có |
| Elasticsearch: segment, refresh, near real-time trong khoảng 1 giây | S6 | Có |
| pgvector: HNSW và IVFFlat; index gần đúng làm kết quả thay đổi; đánh đổi build/RAM | S7 | Có |
| InnoDB: clustered index chứa hàng; secondary index chứa cột primary key | S8 | Có |
| Oracle: đọc nhất quán đa phiên bản dựa trên undo và SCN | S9 | Có |
| TimescaleDB: hypertable chia chunk theo thời gian, mặc định 7 ngày, columnstore | S10 | Có |
| Neo4j: index-free adjacency | S11 | Có |
| Tam giác Read/Update/Memory | P6 | Không (trích theo tên bài báo) |
| TiDB, Spanner, ScyllaDB, OpenSearch, InfluxDB, Qdrant, Milvus được xếp vào họ tương ứng | P1–P5 và kiến thức nền | Không; chỉ dùng để **xếp loại**, bài không nêu chi tiết cơ chế của các hệ này |

### Tài liệu chính thức (đã mở)

- **S1** — Redis, *Cluster specification* và *Replication*: https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/ · https://redis.io/docs/latest/operate/oss_and_stack/management/replication/
- **S2** — MongoDB Manual, *WiredTiger Storage Engine*: https://docs.mongodb.com/manual/core/wiredtiger/
- **S3** — Apache Cassandra, *Storage Engine*: https://cassandra.apache.org/doc/latest/cassandra/architecture/storage-engine.html
- **S4** — ClickHouse, *MergeTree* và *Primary indexes*: https://clickhouse.com/docs/engines/table-engines/mergetree-family/mergetree · https://clickhouse.com/docs/primary-indexes
- **S5** — CockroachDB, *Architecture Overview*: https://www.cockroachlabs.com/docs/dev/architecture/overview
- **S6** — Elastic, *Near real-time search*: https://www.elastic.co/docs/manage-data/data-store/near-real-time-search
- **S7** — pgvector README: https://github.com/pgvector/pgvector
- **S8** — MySQL 8.4 Reference Manual, *Clustered and Secondary Indexes*: https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
- **S9** — Oracle Database Concepts 19c, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/data-concurrency-and-consistency.html
- **S10** — Tiger Data (TimescaleDB), *Partition a hypertable*: https://www.tigerdata.com/docs/learn/hypertables/partitioning-hypertables
- **S11** — Neo4j, *Native vs. non-native graph database*: https://neo4j.com/blog/native-vs-non-native-graph-technology/

### Sách và bài báo nền (trích theo tên)

- **P1** — M. Kleppmann, *Designing Data-Intensive Applications* (chương 3 về storage engine, chương 5–6 về replication và partitioning).
- **P2** — P. O'Neil và cộng sự, *The Log-Structured Merge-Tree (LSM-Tree)*, Acta Informatica, 1996.
- **P3** — G. DeCandia và cộng sự, *Dynamo: Amazon's Highly Available Key-value Store*, SOSP 2007.
- **P4** — J. C. Corbett và cộng sự, *Spanner: Google's Globally-Distributed Database*, OSDI 2012.
- **P5** — Y. Malkov, D. Yashunin, *Efficient and Robust Approximate Nearest Neighbor Search Using Hierarchical Navigable Small World Graphs*, IEEE TPAMI.
- **P6** — M. Athanassoulis và cộng sự, *Designing Access Methods: The RUM Conjecture*, EDBT 2016.

> Lưu ý trung thực: bài này là **bản đồ**, mỗi dòng về một họ database chỉ nêu đặc điểm đã có nguồn ở bảng trên. Số liệu mặc định (granule 8192, chunk 7 ngày, 3 bản sao) lấy từ tài liệu tại ngày 2026-12-23 và có thể đổi theo phiên bản. Sơ đồ ở mục 6 là kiến trúc minh hoạ, không phải mô tả hệ thống đang chạy.


## Đính chính phạm vi nguồn (2026-12-23)

- Dòng **Wide-column** ở mục 3 và dòng **Leaderless** ở mục 4: nguồn S3 chỉ chứng minh phần lưu trữ (commit log, memtable, SSTable, compaction). Các ý "không join, mô hình hoá theo truy vấn" và "client chọn số node xác nhận" là kiến thức nền theo P1 và P3, tôi chưa mở trang Cassandra tương ứng trong đợt này; sẽ có nguồn trực tiếp ở WC-01 và WC-03.
- Việc xếp MongoDB replica set, PostgreSQL, MySQL vào **single-leader** ở mục 4 cũng là kiến thức nền theo P1, chưa mở tài liệu replication của từng hệ trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
