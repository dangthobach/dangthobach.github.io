---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, in-memory, imcu, sharding, distributed, txeventq, advanced-queuing, learning]
aliases: [Oracle Database In-Memory IMCU SMU, Oracle Globally Distributed Database, Oracle Sharding, TxEventQ Kafka API]
---

# REL-ORA-24 — In-Memory, sharding và Transactional Event Queues

> **Bài này dành cho ai?** Bạn đang đứng trước ba lời mời "không cần thêm hệ thống": phân tích ngay trên OLTP, mở rộng ngang bằng shard, và message queue nằm trong database. Bài này nói cơ chế và cái giá của từng thứ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Nền: [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] (SCN), [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]] (partitioning, không lặp lại ở đây), [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]] (RAC, Data Guard).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao IMCU không bao giờ được sửa tại chỗ, và DML được phản ánh thế nào?
> 2. Khi nào bật In-Memory làm truy vấn **không** nhanh hơn?
> 3. Request có và không có sharding key đi hai đường khác nhau ra sao?
> 4. Chunk, table family, duplicated table giải quyết vấn đề gì?
> 5. TxEventQ giữ thứ tự trong phạm vi nào?
> 6. Vì sao "DML và gửi message trong một transaction" bỏ được outbox, và đổi lại cái gì?

> [!summary] TL;DR
> 1. In-Memory giữ thêm bản **columnar** trong SGA; bản row vẫn là gốc. DML đánh dấu hàng stale trong SMU rồi repopulate. Là option trả phí trên EE (Base Level ≤ 16 GB có sẵn).
> 2. Sharding là nhiều database độc lập không chung storage; có key thì đi thẳng tới shard, không có thì qua coordinator ở shard catalog. Không có ở SE2.
> 3. Global index trên sharded table không được hỗ trợ.
> 4. TxEventQ là queue phân vùng theo event stream, có cache trong Streams pool; thứ tự đảm bảo trong một stream, giữa các stream chỉ là best effort. Có ở mọi offering.
> 5. Kafka API (OKafka) cho phép DML và publish commit cùng nhau, nhưng chỉ là một tập con của API Kafka.

---

## 0. Ẩn dụ: bảng tổng hợp, chi nhánh và hộp thư nội bộ

In-Memory là bản sao kẻ theo cột của sổ cái, ai sửa sổ cái thì gạch dòng tương ứng trên bản sao. Sharding là mở nhiều chi nhánh mỗi nơi giữ một phần khách hàng; hỏi đúng chi nhánh thì nhanh, hỏi "tổng toàn quốc" thì phải gọi mọi nơi. TxEventQ là hộp thư đặt trong toà nhà: bỏ thư và ghi sổ là một việc, nhưng hộp thư ăn chính diện tích của toà nhà.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu dùng cho bài là 26ai; một số mục In-Memory và Kafka API đọc ở bản 19c/23. "Oracle Sharding" nay được gọi là **Oracle Globally Distributed (AI) Database**.
> **Phí và edition (Licensing Information 26ai) [S1].**
> - Database In-Memory: **option trả thêm** trên EE; không có ở SE2.
> - In-Memory Base Level: có ở EE và Free, giới hạn 16 GB, không có Automatic In-Memory.
> - Globally Distributed Database: EE; Free giới hạn ba shard; **không** ở SE2. Raft replication: EE/EE-ES, không ở SE2. Các cơ chế HA cho shard (Data Guard nâng cao, RAC, GoldenGate) có license riêng ◇.
> - TxEventQ: mọi offering kể cả SE2, kèm quyền dùng hạn chế Partitioning cho chính queue.

---

## 1. Database In-Memory

### 1.1 Dual format

**IM column store** nằm trong In-Memory Area, một phần của SGA. Nó bổ sung chứ không thay buffer cache, giữ bản columnar nhất quán theo transaction. [S2] Đơn vị lưu là **IMCU** (In-Memory Compression Unit): chứa các cột cho một tập con hàng của segment. Storage index giúp bỏ qua IMCU không liên quan. [S2]

![[Database-Mastery/assets/dbm-rel-ora-24-imcu-smu.svg]]

Điểm quyết định: IMCU **chỉ đọc**. Khi một hàng bị DML sửa, rowid được ghi vào **SMU** đi kèm; transaction journal chỉ lưu rowid và SCN, không lưu giá trị mới. Truy vấn gặp hàng stale thì lấy bản hiện hành từ buffer cache hoặc đĩa. [S3] So với HNSW ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23]] thì cùng một ý: cấu trúc đọc tối ưu được dựng theo lô, thay đổi ghi vào sổ phụ.

### 1.2 Population và repopulation

```sql
ALTER SYSTEM SET inmemory_size = 8G SCOPE=SPFILE;            -- cần restart ◇
ALTER TABLE sales INMEMORY PRIORITY HIGH MEMCOMPRESS FOR QUERY LOW;
```

`PRIORITY NONE` (mặc định) chỉ nạp khi có full scan (index scan hay fetch theo rowid không kích hoạt) hoặc khi gọi `DBMS_INMEMORY.POPULATE`; priority khác nạp tự động sau khi instance khởi động. [S4] Store đầy thì object mới **không** được nạp; segment đã nạp chỉ bị đẩy ra khi bị drop/move, đặt `NO INMEMORY`, hoặc theo thao tác thủ công/ADO. [S4] Với Automatic In-Memory (`INMEMORY_AUTOMATIC_LEVEL=HIGH`), database tự chọn và đẩy segment lạnh. [S2] Index, IOT, hash cluster, segment từ 64 KB trở xuống không được nạp. [S4]

Repopulation có hai kiểu [S3]:

- **Theo ngưỡng**: số hàng stale của IMCU vượt ngưỡng nội bộ, ưu tiên IMCU được truy cập nhiều.
- **Trickle**: tiến trình IMCO thức dậy định kỳ (hai phút) làm mới dần, trần bằng `INMEMORY_TRICKLE_REPOPULATE_SERVERS_PERCENT`.

Cả hai dùng double buffering: IMCU cũ vẫn phục vụ trong khi dựng bản mới. [S3]

PostgreSQL không có tầng columnar tương đương trong lõi; đường tương tự là extension hoặc đẩy sang hệ OLAP qua CDC. ◇

---

## 2. Globally Distributed Database (sharding)

### 2.1 Thành phần

Mỗi **shard** là một database Oracle độc lập giữ một phần dữ liệu, không cần shared storage. [S5] **Shard catalog** quản lý triển khai và kiêm query coordinator cho truy vấn đa shard hoặc không có key; **shard director** nhận sharding key lúc xin kết nối và chỉ tới shard đúng. [S5]

![[Database-Mastery/assets/dbm-rel-ora-24-shard-routing.svg]]

- **Direct routing**: ứng dụng cung cấp sharding key qua driver, kết nối thẳng vào shard; chỉ thao tác được dữ liệu của shard đó. Đây là đường được khuyến nghị. [S6]
- **Proxy routing**: không có key hoặc cần nhiều shard thì coordinator định tuyến; `UPDATE/INSERT/DELETE` xuyên shard chạy song song. [S6]

### 2.2 Mô hình dữ liệu

```sql
CREATE SHARDED TABLE customers (
  cust_id NUMBER NOT NULL,
  name    VARCHAR2(50),
  CONSTRAINT cust_pk PRIMARY KEY (cust_id)
)
PARTITION BY CONSISTENT HASH (cust_id)
PARTITIONS AUTO
TABLESPACE SET ts1;
```

- **Table family**: bảng cha con chia cùng cách, partition tương ứng nằm cùng shard, để join không phải đi mạng. [S7]
- **Chunk**: tập partition tương ứng của cả family; là đơn vị di chuyển giữa các shard. [S7]
- **Duplicated table**: cùng nội dung trên mọi shard, cho dữ liệu tham chiếu nhỏ ít đổi. [S7] DML lên nó được chuyển về bản chính ở coordinator. [S6]
- Global index trên sharded table không được hỗ trợ; local index thì được. [S7]

---

## 3. Transactional Event Queues

### 3.1 Cấu trúc

TxEventQ tự quản một queue table phân vùng. Mỗi session enqueue được gán một **event stream**, gồm chuỗi event stream partition, mỗi cái ứng với một table partition, được tạo khi cần rồi truncate và tái dùng khi mọi message đã được lấy và không cần giữ nữa. [S8] Ứng dụng có thể tự chọn stream theo khoá. [S8]

**Thứ tự** đảm bảo theo thời điểm enqueue trong một stream; giữa các stream chỉ là best effort. [S8] Đây chính là ngữ nghĩa partition của Kafka, và trong API Kafka, số partition ánh xạ sang stream ID. [S9]

Một **message cache** trong Streams pool đổi bộ nhớ SGA lấy throughput; message nonpersistent chỉ sống trong cache và mất khi instance crash. Trên RAC mỗi stream thuộc một instance, enqueue ở instance khác được chuyển qua interconnect. [S8]

So với AQ cổ điển: AQ lưu trong queue table và IOT (enqueue gần như `SELECT`+`INSERT`, dequeue gần như `SELECT`+`DELETE`); TxEventQ dựa vào cache, mỗi queue table một queue. TxEventQ không hỗ trợ một số tính năng AQ như transaction grouping, message transformation; thang priority ngược nhau (TxEventQ 0 thấp nhất; AQ giá trị nhỏ ưu tiên cao hơn). [S8]

```sql
BEGIN
  DBMS_AQADM.CREATE_TRANSACTIONAL_EVENT_QUEUE(
      queue_name => 'order_events', multiple_consumers => TRUE);
  DBMS_AQADM.START_QUEUE(queue_name => 'order_events');
END;
/
```

(Cú pháp ◇.)

### 3.2 Kafka API

Thư viện `okafka` cài đặt một tập con API client Kafka (dựa trên 2.8.0 trong bản 23). Producer/consumer transactional cho phép lấy `getDBConnection()` và chạy DML trong **cùng** transaction với send hoặc consume: commit thì cả hai cùng hiện, abort thì cả hai cùng mất. [S9]

```java
props.put("oracle.transactional.producer", "true");
producer.initTransactions();
Connection conn = ((KafkaProducer<String,String>) producer).getDBConnection();
producer.beginTransaction();
insertOrder(conn, order);            // DML cùng transaction
producer.send(new ProducerRecord<>("orders", order.id(), order.json()));
producer.commitTransaction();
```

Giới hạn [S9]: consumer chỉ subscribe một topic; không commit tới offset cụ thể; transactional producer không thread-safe và không batch; chỉ `acks=all` có ý nghĩa.

---

## 4. Những vấn đề hóc búa

### 4.1 In-Memory không nhanh hơn

**Hiện tượng.** Bật `INMEMORY` cho bảng lớn mà báo cáo không đổi.

**Cơ chế.** Object chưa được nạp (priority `NONE` chưa ai full scan, hoặc store đầy) [S4]; hoặc optimizer chọn index path; hoặc truy vấn lấy ít hàng theo khoá, thứ columnar không giúp ◇.

**Đo.** `V$IM_SEGMENTS` (cột trạng thái nạp và số byte chưa nạp) ◇; plan có `TABLE ACCESS INMEMORY FULL` ◇.

**Xử lý.** Định cỡ theo dung lượng **sau nén** đo được, ưu tiên bảng và cột quét nhiều, đặt priority cho bảng phải sẵn sàng sau restart. [S4]

### 4.2 DML dày làm cột hoá mất tác dụng

**Hiện tượng.** Truy vấn phân tích nhanh lúc đêm, chậm dần trong giờ cao điểm.

**Cơ chế.** Hàng stale phải lấy lại từ row format; journal lớn dần, SMU phình. Sửa rải khắp bảng tệ hơn sửa tập trung; `INSERT` thường rẻ hơn `UPDATE/DELETE`; mức nén cao làm repopulate đắt hơn. [S3]

**Đo.** Số hàng invalid trong `V$IM_SMU_HEAD`/`V$IM_HEADER` ◇.

**Xử lý.** Chỉ nạp partition lạnh (`ALTER TABLE ... MODIFY PARTITION ... INMEMORY`), dùng `MEMCOMPRESS FOR DML` hoặc `QUERY LOW` cho phần nóng, tăng tiến trình populate; `DBMS_INMEMORY.REPOPULATE` sau đợt nạp lớn. [S3]

### 4.3 Sharding key sai, mọi truy vấn thành đa shard

**Hiện tượng.** Thêm shard mà latency tăng.

**Cơ chế.** Truy vấn không mang key đi qua coordinator và chạm mọi shard [S6]; latency bằng shard chậm nhất, catalog thành điểm nghẽn ◇. Không có global index để tra khoá phụ. [S7]

**Đo.** Tỷ lệ request direct so với qua coordinator ◇.

**Xử lý.** Chọn key theo truy vấn chiếm đa số (thường là tenant hoặc khách hàng), đưa bảng liên quan vào cùng family, dữ liệu tham chiếu thành duplicated [S7]; tra theo khoá phụ cần bảng ánh xạ do ứng dụng giữ ◇. Đổi sharding key sau này là di chuyển dữ liệu toàn bộ ◇.

### 4.4 Shard lệch và giới hạn của giao dịch xuyên shard

**Hiện tượng.** Một shard quá tải trong khi shard khác rảnh.

**Cơ chế ◇.** Hash rải đều **khoá**, không rải đều tải: một tenant khổng lồ vẫn nằm trọn một chunk.

**Xử lý.** Di chuyển chunk để cân bằng [S6][S7] chỉ chia được giữa các khoá khác nhau; khoá quá lớn cần thiết kế khoá ghép hoặc tách riêng ◇. Giao dịch trên direct routing bị bó trong một shard [S6], nên thiết kế nghiệp vụ để không cần atomic xuyên shard.

### 4.5 Thứ tự message bị hiểu sai

**Hiện tượng.** Consumer thấy "đơn đã huỷ" trước "đơn đã tạo".

**Cơ chế.** Hai message đi vào hai event stream (mặc định stream gắn với session enqueue, mà pool cấp session tuỳ lúc); giữa các stream chỉ best effort. [S8] Dùng seek cũng có thể phá thứ tự. [S8]

**Xử lý.** Khoá message theo aggregate (order id) để luôn vào cùng stream [S8][S9]; consumer idempotent và kiểm phiên bản.

### 4.6 Queue trong database ăn tài nguyên của OLTP

**Hiện tượng.** Consumer chậm, message tồn đọng, redo và Streams pool căng, latency OLTP tăng.

**Cơ chế.** Queue dùng chung SGA, redo, I/O với bảng nghiệp vụ; partition chỉ được tái dùng khi mọi message trong đó đã được lấy [S8]. Cache thiếu thì phải đọc từ đĩa ◇.

**Đo.** `GV$AQ_MESSAGE_CACHE_ADVICE` để định cỡ cache. [S8]

**Xử lý.** Đặt `STREAMS_POOL_SIZE` tối thiểu theo mức MINIMUM được advice, giám sát lag của subscriber chậm nhất, đặt hạn retention. [S8] Fan-out lớn hoặc giữ lịch sử dài là dấu hiệu nên đưa ra Kafka (qua connector [S9]).

### 4.7 Atomic publish không có nghĩa exactly-once đầu cuối

**Hiện tượng.** Đã dùng transactional producer mà tác dụng ở hệ ngoài vẫn lặp.

**Cơ chế.** Tính nguyên tử chỉ bao gồm những gì nằm trong cùng transaction database: DML và enqueue/dequeue. [S9] Gọi HTTP hay ghi sang hệ khác không rollback được; consumer abort thì message được giao lại. [S9]

**Xử lý.** Nếu mọi tác dụng là DML trong cùng database, dùng consume + DML + `commitSync` [S9]; còn lại phải idempotency key như mọi hệ messaging.

---

## 5. Chọn hay không chọn

| Câu hỏi | Nên dùng tính năng Oracle | Nên tách hệ |
|---|---|---|
| Phân tích cần dữ liệu tới giây? | In-Memory | Trễ vài phút được: CDC ([[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate\|REL-ORA-21]]) sang kho phân tích |
| Một máy/RAC không đủ, truy vấn chủ yếu theo một khoá? | Sharding | Truy vấn đa chiều nhiều: sharding không giải quyết |
| Message phải atomic với DML, lưu lượng vừa? | TxEventQ | Nhiều consumer, retention dài, độc lập vận hành: Kafka + outbox |

Bảng này là đánh giá thiết kế ◇, không phải khẳng định của tài liệu. Trước khi sharding, hãy kiểm xem partitioning cộng phần cứng lớn hơn đã đủ chưa: sharding là quyết định khó đảo ngược nhất trong ba.

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng theo tài liệu.

**Lab 1 — IMCU stale.** Nạp bảng vài triệu hàng vào column store, chạy `SUM`; update 30% hàng rải đều và commit, chạy lại ngay rồi chạy lại sau vài phút. Kỳ vọng: ngay sau update chậm hơn, sau repopulate nhanh trở lại.

**Lab 2 — Priority.** Một bảng `PRIORITY NONE`, một `HIGH`; restart instance và xem bảng nào được nạp mà không cần truy vấn.

**Lab 3 — Routing.** Trên Oracle AI Database Free (tối đa ba shard [S1]), so plan và thời gian một truy vấn theo `cust_id` qua direct routing và một truy vấn theo `name` qua catalog. Cài đặt môi trường sharding không đơn giản; chỉ làm khi đã có sẵn.

**Lab 4 — Thứ tự.** Hai session enqueue xen kẽ, có và không chỉ định khoá; một consumer đọc và ghi lại thứ tự. Kỳ vọng: cùng khoá thì đúng thứ tự.

---

## 7. Hiểu lầm thường gặp

> [!question]- "In-Memory là đưa cả database lên RAM."
> Không. Đó là bản columnar bổ sung cho object được chọn; buffer cache vẫn hoạt động. [S2]

> [!question]- "Journal của SMU chứa giá trị mới."
> Chỉ rowid và SCN. [S3]

> [!question]- "Sharding là RAC ở quy mô lớn hơn."
> RAC nhiều instance trên một database chung storage; shard là các database độc lập không chung storage. [S5]

> [!question]- "Dùng Kafka API thì TxEventQ là Kafka."
> Chỉ một tập con API, với các giới hạn nêu ở 3.2. [S9]

## 8. Tự kiểm tra

> [!question]- Câu 1. Hàng bị update có được sửa trong IMCU không?
> Không; bị đánh dấu trong SMU, đọc bản mới từ row format cho tới khi repopulate. [S3]

> [!question]- Câu 2. Truy vấn không có sharding key chạy ở đâu?
> Qua coordinator ở shard catalog. [S5][S6]

> [!question]- Câu 3. Thứ tự toàn cục của một queue nhiều stream có đảm bảo không?
> Không, chỉ best effort giữa các stream. [S8]

> [!question]- Câu 4. SE2 có TxEventQ, sharding, In-Memory không?
> Có TxEventQ; không có sharding và In-Memory. [S1]

## 9. Checklist

- [ ] Đã xác nhận license trước khi đặt `INMEMORY_SIZE` hay dựng shard.
- [ ] In-Memory: biết object nào đã nạp, tỷ lệ stale lúc cao điểm.
- [ ] Sharding: trên đa số request có key; family và duplicated table đã thiết kế.
- [ ] Queue: message có khoá ổn định, consumer idempotent, giám sát tồn đọng.
- [ ] Đã so phương án tách hệ.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Edition và option | S1 |
| IM column store, IMCU, Base Level, Automatic In-Memory | S2 |
| SMU, journal, repopulation, ảnh hưởng DML | S3 |
| Priority, population, eviction, object không nạp được | S4 |
| Shard, catalog, director | S5 |
| Direct và proxy routing | S6 |
| Table family, chunk, duplicated table, index | S7 |
| TxEventQ, thứ tự, cache, khác AQ | S8 |
| Kafka API | S9 |

- **S1** https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html
- **S2** https://docs.oracle.com/en/database/oracle/oracle-database/26/inmem/intro-to-in-memory-column-store.html
- **S3** https://docs.oracle.com/en/database/oracle/oracle-database/23/inmem/repopulation-and-dml.html
- **S4** https://docs.oracle.com/en/database/oracle/oracle-database/19/inmem/populating-objects-in-memory.html
- **S5** https://docs.oracle.com/en/database/oracle/oracle-database/26/shard/architecture-components.html
- **S6** https://docs.oracle.com/en/database/oracle/oracle-database/26/shard/how-database-requests-are-routed-shards.html
- **S7** https://docs.oracle.com/en/database/oracle/oracle-database/26/shard/schema-objects.html
- **S8** https://docs.oracle.com/en/database/oracle/oracle-database/26/adque/aq-performance-scalability.html
- **S9** https://docs.oracle.com/en/database/oracle/oracle-database/23/adque/interoperability_TEQ_AQ.html

> Lưu ý trung thực: không lab nào được chạy. Chỗ đánh dấu ◇ là kiến thức nền chưa đối chiếu, gồm: license HA cho shard, restart khi đổi `INMEMORY_SIZE`, so sánh PostgreSQL, cú pháp tạo queue, các view `V$IM_*` và tên thao tác plan, hành vi của coordinator khi fan-out, tra khoá phụ, lệch tải shard, đọc đĩa khi cache thiếu, bảng chọn phương án. Ví dụ Java và SQL chưa được biên dịch hay chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
