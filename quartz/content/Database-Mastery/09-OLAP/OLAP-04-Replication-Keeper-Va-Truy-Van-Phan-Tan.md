---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, olap, clickhouse, replication, clickhouse-keeper, raft, quorum, deduplication, distributed, sharding, consistency, learning]
aliases: [ReplicatedMergeTree, ClickHouse Keeper, insert_quorum, block deduplication, Distributed table, GLOBAL JOIN, ClickHouse sharding, eventual consistency ClickHouse]
---

# OLAP-04 — Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed

> **Bài này dành cho ai?** Bạn hiểu streaming replication của PostgreSQL (một primary, WAL, replica chỉ đọc) và sắp vận hành một cụm ClickHouse nhiều shard, nhiều replica. Bạn cần biết: `INSERT` trả OK nghĩa là gì, đọc ở replica khác thấy gì, và vì sao một câu `JOIN` đúng trên một node lại sai trên cụm.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Columnar OLAP. Cần nắm part và merge ở [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Replica của ClickHouse đồng bộ với nhau qua cái gì, và Keeper giữ phần nào?
> 2. `INSERT` trả OK thì dữ liệu đang ở mấy replica?
> 3. Khử trùng lặp block hoạt động ra sao, và khi nào retry vẫn sinh trùng?
> 4. Bảng `Distributed` chứa gì, và `INSERT` qua nó đi đường nào?
> 5. Vì sao `JOIN` giữa hai bảng phân tán có thể thiếu kết quả mà không báo lỗi?
> 6. Muốn "ghi xong đọc thấy ngay ở mọi replica" thì phải trả giá gì?

> [!summary] TL;DR (8 dòng)
> 1. Replication là **theo từng bảng**, **multi-master**, **bất đồng bộ**: insert vào replica nào cũng được.
> 2. Đơn vị nhân bản là **part**. Replica ghi sự kiện ("có part X") vào **replication log trong Keeper**; replica khác phát lại log và **fetch part trực tiếp** từ nhau.
> 3. Keeper (Raft) chỉ giữ **metadata và thứ tự**, không giữ dữ liệu. `SELECT` không đụng tới Keeper.
> 4. Mặc định `INSERT` được xác nhận khi **một** replica có dữ liệu. `insert_quorum` buộc chờ nhiều replica.
> 5. **Khử trùng lặp block**: server nhớ hash của các block gần đây; gửi lại đúng block đó thì bị bỏ qua. Nhờ vậy retry là idempotent, có điều kiện.
> 6. **Sharding** không tự động: mỗi shard là một bảng độc lập; bảng `Distributed` chỉ là lớp định tuyến.
> 7. `INSERT` qua `Distributed` mặc định **bất đồng bộ qua hàng đợi file** trên node nhận.
> 8. Truy vấn phân tán đẩy lọc và gộp xuống shard, initiator gộp trạng thái. `JOIN`/`IN` chỉ đúng khi dữ liệu **cùng shard** hoặc dùng `GLOBAL`.

---

## 0. Ẩn dụ: chuỗi kho hàng và sổ điều phối

Một công ty có nhiều **khu vực** (shard), mỗi khu vực có hai **kho song sinh** (replica) phải chứa cùng hàng. Giữa các kho có một **sổ điều phối trung tâm** do ba thư ký cùng giữ và biểu quyết từng dòng (Keeper).

| Ở công ty | Trong ClickHouse |
|---|---|
| Xe hàng tới kho nào cũng được nhận | Multi-master: insert vào replica bất kỳ |
| Kho nhận xong ghi vào sổ: "tôi có thùng X" | Mục trong replication log |
| Kho song sinh đọc sổ, cho xe sang **chở thùng về** | Replica khác fetch part |
| Sổ chỉ ghi tên thùng, không chứa hàng | Keeper giữ metadata, không giữ dữ liệu |
| Tài xế chưa nhận biên lai, chở lại đúng thùng đó; kho nhận ra mã niêm phong và không nhập lần hai | Khử trùng lặp block |
| Tổng đài nhận đơn, chia theo mã khách về từng khu vực | Bảng `Distributed` và sharding key |
| Hỏi tổng tồn: mỗi khu vực tự đếm, tổng đài cộng | Gộp cục bộ trên shard, gộp cuối ở initiator |

---

## 1. Replication: log trong Keeper, dữ liệu đi ngang

![[Database-Mastery/assets/dbm-olap-04-replication-qua-keeper.svg]]

### 1.1 Mô hình

Trạng thái của một bảng là **tập các part cộng metadata** (tên cột, kiểu). Ba loại thao tác đưa trạng thái tiến lên: insert thêm một part; merge thêm part mới và bỏ các part nguồn; mutation và DDL thêm/bỏ part hoặc đổi metadata. Mỗi thao tác được thực hiện cục bộ trên một node và được ghi thành **một bước chuyển trạng thái trong replication log chung**. [C4]

Log đó do một nhóm thường gồm ba tiến trình ClickHouse Keeper duy trì bằng đồng thuận Raft. Các node khác **phát lại log một cách bất đồng bộ**. Hệ quả trực tiếp: các replica chỉ *eventually consistent*, một node có thể đang đọc trạng thái cũ trong lúc đuổi theo. [C4]

Các tính chất ở mức bảng [C1]:

- Replication là **theo bảng**, không theo server. Trên cùng server có thể có bảng replicated và bảng không.
- **Multi-master và bất đồng bộ.** Dữ liệu được chèn ở server nhận lệnh rồi mới chép sang các server khác.
- Cái được nhân bản là **dữ liệu nén** của `INSERT` và `ALTER`. `CREATE`, `DROP`, `ATTACH`, `DETACH`, `RENAME` chỉ chạy trên server nơi lệnh được gõ.
- `SELECT` **không dùng Keeper**.

### 1.2 Một insert đi qua những đâu

Ví dụ ba node trong bài báo VLDB: node 1 nhận hai insert và ghi chúng vào log; node 2 đọc mục đầu và tải part của nó từ node 1; node 3 phát lại cả hai mục; sau đó node 3 gộp hai part thành một, xoá hai nguồn và ghi mục merge vào log. [C4]

Chi tiết hoá thành trình tự (các tên đường dẫn trong Keeper như `/blocks`, `/log`, `/replicas/<tên>/queue` có trong mã nguồn [M1]; thứ tự các bước dưới đây là kiến thức nền ◇):

1. Replica nhận insert sắp xếp, nén và ghi part vào thư mục tạm, y như bảng không replicated.
2. Nó tính hash của block và, trong các giao dịch với Keeper, vừa đăng ký hash (để khử trùng) vừa thêm mục "có part mới" vào log. Tài liệu cho con số: mỗi block chèn sinh khoảng **mười mục** trong Keeper qua vài giao dịch. [C1]
3. Part được công bố (đổi tên thành active) và client nhận OK.
4. Mỗi replica khác kéo mục log về **hàng đợi riêng** của nó.
5. Nó thực hiện mục đó: với insert là **fetch part** từ một replica đang có.

Hai điểm thiết kế:

- **Keeper không nằm trên đường dữ liệu.** Một part 100 GB chỉ tốn vài znode nhỏ. Vì vậy ba node Keeper khiêm tốn phục vụ được cả cụm lớn; tài liệu nhắc tới cụm sản xuất khoảng 300 server không cần tách Keeper riêng theo shard. [C1]
- **Merge cũng đi qua log.** Quyết định "gộp part A, B thành C" được ghi vào log, nên mọi replica đi tới **cùng một tập part**. Replica phát lại mục merge có thể **tự gộp cục bộ** hoặc **fetch part kết quả** từ node khác; lựa chọn này cấu hình được để đổi CPU lấy băng thông. [C4] Tài liệu replication nhấn rằng chỉ dữ liệu nguồn đi qua mạng và merge được thực hiện giống nhau trên mọi replica, nên nhân bản xuyên datacenter hoạt động tốt. [C1]

Node mới không phát lại log từ đầu; nó **sao chép trạng thái** của một replica đang cập nhật. Các mục log độc lập (fetch của các insert liên tiếp, thao tác trên các bảng khác nhau) được phát lại song song. [C4]

### 1.3 So với streaming replication của PostgreSQL

| | PostgreSQL | ClickHouse ReplicatedMergeTree |
|---|---|---|
| Ai nhận ghi | Một primary | Replica bất kỳ |
| Luồng nhân bản | WAL, mức byte của page | Log các sự kiện mức part + fetch part |
| Thứ tự toàn cục | LSN của primary | Thứ tự mục log trong Keeper |
| Replica chậm | Đọc thấy snapshot cũ nhất quán | Đọc thấy tập part cũ |
| Failover | Promote replica, có thể mất WAL chưa gửi | Không cần promote; có thể mất part chưa kịp fetch |
| Phụ thuộc ngoài | Không bắt buộc | **Bắt buộc** có Keeper để ghi |

### 1.4 ClickHouse Keeper

Keeper là dịch vụ điều phối thay ZooKeeper, viết bằng C++, dùng thuật toán **Raft** qua thư viện NuRaft, chạy riêng hoặc nhúng trong `clickhouse-server`. Nó nói giao thức client tương thích ZooKeeper, nhưng định dạng snapshot, log và giao thức giữa các node thì không, nên không trộn hai loại trong một cụm. [C3]

Bảo đảm: **ghi là linearizable; đọc mặc định không linearizable**, trừ khi bật `quorum_reads` để đọc cũng đi qua đồng thuận. [C3] Các mặc định thời gian trong tài liệu: `operation_timeout_ms` 10 000, `session_timeout_ms` 100 000, `heart_beat_interval_ms` 500, timeout bầu cử từ 1000 tới 2000 ms. [C3]

Khi Keeper không dùng được [C1]:

- Lúc khởi động mà không có Keeper, bảng replicated chuyển sang **chỉ đọc** và hệ thống thử lại định kỳ.
- `INSERT` trong lúc Keeper lỗi sẽ ném exception.
- `SELECT` vẫn chạy, vì nó không cần Keeper.

---

## 2. `INSERT` trả OK nghĩa là gì

### 2.1 Mặc định: một replica

Mặc định `INSERT` chỉ chờ xác nhận từ **một** replica. Nếu server đó biến mất trước khi dữ liệu kịp lan sang replica khác, dữ liệu có thể mất. [C1] Cộng thêm việc part mới mặc định không được `fsync` [C4], một insert "thành công" có thể đang chỉ nằm trong page cache của một máy.

### 2.2 Quorum insert

`insert_quorum` bật ghi theo quorum: nhỏ hơn 2 là tắt; từ 2 trở lên là số replica phải ghi xong; `'auto'` là đa số (`số_replica / 2 + 1`). `INSERT` chỉ thành công khi đủ số replica đó ghi đúng dữ liệu trong `insert_quorum_timeout` (600 000 ms trên bản lab); quá hạn thì ném exception và client phải gửi lại cùng block, tới replica đó hoặc replica khác. [S]

`insert_quorum_parallel` (mặc định 1) cho phép nhiều insert quorum chạy đồng thời; tắt đi thì trong lúc một insert quorum chưa xong, insert khác vào bảng bị từ chối. [S]

### 2.3 Đọc nhất quán

`select_sequential_consistency = 1` làm `SELECT` chỉ được phục vụ trên replica đã có mọi dữ liệu của các insert quorum trước đó. Nó **đòi `insert_quorum_parallel` phải tắt**. [S] Tức là muốn bảo đảm "đọc thấy mọi thứ đã ghi", bạn trả ba giá cùng lúc: insert chờ nhiều replica, insert quorum tuần tự hoá, và mỗi `SELECT` phải hỏi trạng thái.

Mô tả tích hợp ghi rõ cả hai setting quorum **không áp dụng** cho SharedMergeTree của ClickHouse Cloud, nơi có mô hình nhất quán riêng. [S]

### 2.4 Bậc thang lựa chọn

| Cấu hình | `INSERT` OK nghĩa là | Đọc ở replica khác |
|---|---|---|
| Mặc định | 1 replica có part (có thể chưa `fsync`) | Có thể chưa thấy |
| `insert_quorum = 2` hoặc `'auto'` | Đủ số replica có part | Replica ngoài quorum có thể chưa thấy |
| Thêm `insert_quorum_parallel = 0`, `select_sequential_consistency = 1` | Như trên | Chỉ replica đã đủ dữ liệu mới trả lời |

---

## 3. Khử trùng lặp block: idempotent có điều kiện

### 3.1 Bài toán và cơ chế

Sau một timeout, client không biết insert đã vào hay chưa. Cách kinh điển là gửi lại và dựa vào ràng buộc duy nhất, nhưng ràng buộc duy nhất cần index đắt đỏ ở quy mô lớn. ClickHouse chọn hướng khác: server giữ **hash của N block chèn gần nhất**; block gửi lại có hash đã biết thì bị bỏ qua. Hash nằm cục bộ với bảng thường và nằm trong Keeper với bảng replicated. Client có thể cấp một **insert token** đóng vai hash để tự điều khiển. [C4]

"Giống nhau" được tài liệu định nghĩa chặt: cùng kích thước, cùng các hàng, **cùng thứ tự**. [C1]

Cửa sổ trên bản lab: `replicated_deduplication_window` = 10 000 block và `replicated_deduplication_window_seconds` = 3600 cho bảng replicated; `non_replicated_deduplication_window` = 0, tức **bảng MergeTree thường mặc định không khử trùng**. (Bài báo lấy ví dụ N = 100 [C4]; mô tả tích hợp của `insert_deduplicate` cũng còn nhắc con số 100 [S]; giá trị thật trên bản 26.12 tôi đọc được là 10 000.)

### 3.2 Thấy bằng lab

Vì bản nhúng không có Keeper, tôi bật `non_replicated_deduplication_window = 100` trên bảng MergeTree thường để quan sát cùng cơ chế:

| Thao tác | Số hàng sau đó | Diễn giải |
|---|---|---|
| `INSERT ... VALUES (1,'a'),(2,'b')` | 2 | |
| Gửi lại y hệt | 2 | Bị bỏ qua, vẫn trả OK |
| Gửi `(2,'b'),(1,'a')` (đảo thứ tự) | 4 | Block khác → không trùng |
| Hai `INSERT` khác dữ liệu, cùng `insert_deduplication_token = 'batch-42'` | chỉ cái đầu vào | Token quyết định, không phải dữ liệu |
| `INSERT ... SELECT ... FROM numbers(1000)` hai lần | 2000 | **Không** khử trùng |
| Như trên với `insert_deduplicate = 0` | cộng thêm | Tắt hẳn |

Dòng `INSERT ... SELECT` đáng chú ý. Bản 26.12 có setting `deduplicate_insert_select` mặc định `enable_when_possible`: với `INSERT SELECT`, khử trùng chỉ bật khi kết quả `SELECT` **ổn định** (có `ORDER BY ALL` và pipeline kết thúc ở một luồng) hoặc có token. [S] Lý do: cùng một `SELECT` chạy hai lần có thể cắt block khác nhau, hash khác nhau, nên khử trùng theo hash là không đáng tin.

### 3.3 Ý nghĩa

Trong cửa sổ khử trùng, "gửi lại đúng lô đó" là an toàn: bạn có **at-least-once ở phía gửi + khử trùng ở phía nhận = hiệu quả như exactly-once**. Ngoài các điều kiện đó (lô bị cắt lại khác đi, quá cửa sổ, `INSERT SELECT` không ổn định) thì không. OLAP-05 dùng lại cơ chế này cho bài toán nạp từ Kafka.

---

## 4. Sharding và bảng `Distributed`

![[Database-Mastery/assets/dbm-olap-04-truy-van-phan-tan.svg]]

### 4.1 Shard là bảng độc lập

Một bảng được chia thành các shard theo một biểu thức sharding; mỗi shard là **một bảng độc lập**, thường ở node khác. Client có thể truy vấn thẳng từng shard, hoặc dùng engine `Distributed` để có góc nhìn toàn cục. Sharding dành cho dữ liệu vượt sức một node (hàng chục TB) và để dàn tải đọc/ghi; mỗi shard lại có thể có nhiều replica. [C4]

Khác biệt cốt lõi với các hệ distributed SQL (CockroachDB, TiDB): ở đó hệ thống sở hữu việc chia range, tái cân bằng và giao dịch xuyên shard. Ở ClickHouse mã nguồn mở, **bạn** sở hữu topology.

### 4.2 Bảng `Distributed` là gì

Bảng `Distributed` **không lưu gì**; nó phát truy vấn ra các shard và song song hoá việc đọc. Tham số: tên cluster (khai trong cấu hình server), database, bảng local, sharding key tuỳ chọn. [C2]

Cấu hình cluster cho mỗi shard có `weight` (mặc định 1) và cờ `internal_replication` [C2]:

- `true`: mỗi lần ghi chỉ gửi tới **một** replica khoẻ của shard, để ReplicatedMergeTree tự nhân bản. Đây là giá trị được khuyên khi bảng local là Replicated.
- `false` (**mặc định**): bảng `Distributed` tự ghi vào **mọi** replica. Tài liệu đánh giá cách này tệ hơn vì không ai kiểm tra các replica có giống nhau không, và chúng có thể lệch dần.

### 4.3 `INSERT` qua `Distributed`

Chọn shard: lấy phần dư của biểu thức sharding khi chia cho tổng weight; phần dư rơi vào khoảng nào (các khoảng tỉ lệ với weight) thì hàng về shard đó. Với weight 1 và 2, khoảng một phần ba số hàng về shard đầu. [C2] Thiếu sharding key thì insert vào cụm nhiều shard bị từ chối, trừ khi bật `insert_distributed_one_random_shard`. [S]

Đường đi mặc định là **bất đồng bộ**: dữ liệu trước tiên được ghi vào một **hàng đợi file cục bộ** trên node nhận insert, rồi luồng nền gửi tới các shard. [C2] `distributed_foreground_insert = 1` đổi sang đồng bộ: `INSERT` chỉ thành công khi dữ liệu đã được lưu ở mọi shard (ít nhất một replica mỗi shard nếu `internal_replication` bật). [S]

Rủi ro tài liệu nêu: server sập hoặc khởi động lại ngay sau `INSERT` thì dữ liệu chờ gửi có thể mất; file hỏng bị chuyển vào thư mục `broken`. [C2]

### 4.4 `SELECT` qua `Distributed`

Node nhận truy vấn là **initiator**. Trình tối ưu của nó cố đẩy càng nhiều việc xuống node khác càng tốt, theo bốn mức: (1) node xa chỉ gửi cột thô; (2) lọc rồi gửi hàng còn lại; (3) lọc **và gộp**, gửi các nhóm kèm **trạng thái gộp dở**; (4) chạy trọn truy vấn kể cả sắp xếp rồi gửi kết quả. [C4]

Mức (3) là trường hợp điển hình cho `GROUP BY`: mỗi shard gộp phần của mình, initiator gộp các trạng thái lại rồi mới sắp xếp cuối. [C4] Đây chính là máy móc `-State`/`-Merge` ở OLAP-03 chạy qua mạng: `uniq` trên cụm đúng vì initiator gộp **trạng thái**, không cộng **kết quả**.

Trong mỗi shard, **một** replica được chọn theo `load_balancing` (mặc định `random`); `prefer_localhost_replica = 1` ưu tiên replica trên chính initiator. [C2][S] Với bảng replicated bên dưới, replica chậm quá `max_replica_delay_for_distributed_queries` (300 giây) bị loại, nhưng `fallback_to_stale_replicas_for_distributed_queries = 1` cho phép vẫn dùng replica cũ nếu không có replica nào đủ mới. [S]

`optimize_skip_unused_shards` (mặc định 0) cho phép bỏ qua shard không thể chứa dữ liệu khi `WHERE` có điều kiện trên sharding key. Mô tả tích hợp cảnh báo: nó **giả định dữ liệu thật sự được phân theo sharding key**, nếu không truy vấn cho kết quả sai. [S]

### 4.5 `JOIN` và `IN` phân tán

Khi truy vấn tới shard, mỗi shard thực thi nó **trên dữ liệu cục bộ**. Với `JOIN`/`IN` có vế phải là bảng khác, có ba khả năng:

| Cách viết | Vế phải được tính ở đâu | Đúng khi |
|---|---|---|
| Vế phải là bảng **local** | Mỗi shard, trên phần của nó | Hai bảng **cùng sharding key**: hàng cần ghép luôn cùng shard |
| Vế phải là bảng **Distributed** (không `GLOBAL`) | Mỗi shard lại phát truy vấn con ra mọi shard | Luôn đúng nhưng số truy vấn con nhân theo số shard; mặc định bị chặn |
| `GLOBAL JOIN` / `GLOBAL IN` | Initiator tính một lần, gửi kết quả tới mọi shard | Luôn đúng; vế phải phải vừa bộ nhớ và mạng |

Setting `distributed_product_mode` điều khiển trường hợp giữa và mặc định là **`deny`**: truy vấn vào bảng phân tán có truy vấn con không `GLOBAL` tới một bảng phân tán khác bị từ chối (chỉ áp dụng cho `IN`/`JOIN`, khi bảng có hơn một shard). [S] `prefer_global_in_and_join` (mặc định 0) tự thay `IN`/`JOIN` bằng bản `GLOBAL`. [S] Tài liệu `Distributed` nêu lợi ích của việc chọn sharding key tốt: `IN`/`JOIN` theo sharding key chạy cục bộ được thay vì `GLOBAL`. [C2]

Cách shard thực thi truy vấn con trong ba trường hợp theo tài liệu distributed subqueries. [C5]

### 4.6 Parallel replicas

Mặc định chỉ một replica mỗi shard làm việc cho một truy vấn. `enable_parallel_replicas` (mặc định 0) cho phép dùng tới `max_parallel_replicas` replica của mỗi shard cùng đọc, việc đọc được chia và điều phối động. [S] Đây là cách dùng replica để tăng thông lượng của **một** truy vấn, khác với vai trò mặc định là chịu lỗi và chia tải giữa các truy vấn. Tôi chưa chạy tính năng này.

---

## 5. Phòng thí nghiệm

> [!warning] Phần lớn bài này **chưa chạy được**
> Môi trường của tôi chỉ có **chdb 4.6.0** (engine `v26.12.1.1-stable`, bản nhúng một tiến trình). Tạo `ReplicatedMergeTree` ở đó lỗi `Can't create replicated table without ZooKeeper (NO_ZOOKEEPER)`, và không có server nào để dựng cluster. Vì vậy: lab 1 **đã chạy thật**; lab 2 và 3 là **kịch bản kỳ vọng theo tài liệu, chưa chạy**.

### Lab 1 — Khử trùng lặp block (đã chạy)

```sql
CREATE TABLE lab.dd (a UInt32, b String) ENGINE = MergeTree ORDER BY a
SETTINGS non_replicated_deduplication_window = 100;

INSERT INTO lab.dd SETTINGS async_insert = 0 VALUES (1,'a'),(2,'b');
INSERT INTO lab.dd SETTINGS async_insert = 0 VALUES (1,'a'),(2,'b');
SELECT count() FROM lab.dd;                                   -- 2, và chỉ 1 part
INSERT INTO lab.dd SETTINGS async_insert = 0 VALUES (2,'b'),(1,'a');
SELECT count() FROM lab.dd;                                   -- 4

INSERT INTO lab.dd SETTINGS insert_deduplication_token = 'batch-42' SELECT number + 5000, 'y' FROM numbers(10);
INSERT INTO lab.dd SETTINGS insert_deduplication_token = 'batch-42' SELECT number + 7000, 'z' FROM numbers(10);
SELECT countIf(b = 'z') FROM lab.dd;                          -- 0: insert thứ hai bị coi là trùng

INSERT INTO lab.dd SELECT number, 'x' FROM numbers(1000);
INSERT INTO lab.dd SELECT number, 'x' FROM numbers(1000);     -- KHÔNG bị khử: thêm 1000 hàng nữa
SELECT event, value FROM system.events WHERE event = 'DuplicatedInsertedBlocks';
```

Trên bản lab, `VALUES` lặp lại bị khử cả khi để mặc định (`async_insert = 1` ở bản nhúng này) lẫn khi ép đồng bộ.

### Lab 2 — Quan sát replication (chưa chạy)

Dựng 1 Keeper và 2 server, tạo bảng trên cả hai:

```sql
CREATE TABLE t (id UInt64, v String)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/t', '{replica}') ORDER BY id;
```

Kỳ vọng theo tài liệu: insert vào server 1 rồi `SELECT count()` ngay trên server 2 có thể trả số cũ trong chốc lát; `system.replication_queue` trên server 2 có mục fetch; dừng Keeper thì `INSERT` lỗi còn `SELECT` vẫn chạy [C1]; với `SET insert_quorum = 2` và server 2 dừng, `INSERT` chờ rồi lỗi sau `insert_quorum_timeout` [S].

### Lab 3 — `JOIN` phân tán sai lặng lẽ (chưa chạy)

Hai shard, `orders_local` phân theo `cityHash64(order_id)`, `customers_local` phân theo `cityHash64(customer_id)`, mỗi bảng có một bảng `Distributed` tương ứng.

```sql
SELECT count() FROM orders_dist o JOIN customers_local c ON o.customer_id = c.id;          -- kỳ vọng: thiếu hàng
SELECT count() FROM orders_dist o GLOBAL JOIN customers_dist c ON o.customer_id = c.id;    -- kỳ vọng: đủ
SELECT count() FROM orders_dist o JOIN customers_dist c ON o.customer_id = c.id;           -- kỳ vọng: lỗi do distributed_product_mode = deny
```

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — `INSERT` đã OK rồi mất

**Hiện tượng.** Ứng dụng nhận OK, vài giây sau node đó hỏng đĩa. Sau khi thay node, lô dữ liệu không có ở replica nào.

**Nguyên nhân ở mức cơ chế.** OK mặc định được trả khi **một** replica đã công bố part và ghi log; việc fetch sang replica khác là bất đồng bộ. [C1] Mục log vẫn nằm trong Keeper nói rằng part đó tồn tại, nhưng nơi duy nhất giữ byte của nó đã mất. Cộng với việc part mới không được `fsync` theo mặc định [C4], ngay cả mất điện rồi lên lại cùng máy cũng có thể mất.

**Hệ thống xử lý tới đâu.** `insert_quorum` thu hẹp cửa sổ này bằng cách chờ nhiều replica. [S] Khi một replica khởi động lại, nó so dữ liệu cục bộ với trạng thái mong đợi trong Keeper, fetch part thiếu, và chuyển part hỏng vào `detached` thay vì xoá; lệch quá nhiều thì từ chối khởi động cho tới khi người vận hành xác nhận. [C1]

**Giới hạn còn lại.** Quorum làm insert chậm hơn và nhạy với một replica chậm. Không quorum thì luôn có cửa sổ mất dữ liệu bằng thời gian fetch.

**Phát hiện.** Độ trễ replication theo bảng (`system.replicas`, `system.replication_queue` [C6][C7]; ví dụ cột `absolute_delay`, `log_pointer`, `num_tries`, `last_exception`); các part bị đưa vào `detached`.

**Xử lý thực tế.** Dữ liệu không dựng lại được: `insert_quorum = 'auto'`. Dữ liệu dựng lại được từ nguồn (Kafka còn giữ, OLTP còn đó): giữ mặc định và bảo đảm quy trình nạp lại. Trong mọi trường hợp, client phải **retry cùng một lô nguyên vẹn** để khử trùng lặp phát huy.

### Vấn đề 2 — Retry sinh trùng, hoặc dữ liệu hợp lệ bị nuốt

**Hiện tượng.** (a) Sau một đợt timeout, bảng có hàng trùng. (b) Ngược lại: hai lô hợp lệ có nội dung y hệt (ví dụ hai tín hiệu heartbeat giống nhau) chỉ vào một.

**Nguyên nhân.** Khử trùng dựa trên **hash của cả block**, không dựa trên khoá của hàng. (a) Lô gửi lại bị cắt khác đi (thêm vài hàng mới, đổi thứ tự, đổi kích thước lô) thì hash khác (lab: đảo thứ tự hai hàng là đủ). Hoặc lô gửi lại tới sau khi hash đã trôi khỏi cửa sổ. Hoặc là `INSERT ... SELECT` không ổn định, mặc định không được khử. [S] (b) Hai block y hệt nhau trong cửa sổ bị coi là retry và bị bỏ, đúng như thiết kế. [C1]

**Hệ thống hỗ trợ.** `insert_deduplication_token` cho client tự định danh lô, độc lập với nội dung. [C4] `insert_deduplicate = 0` (hoặc `deduplicate_insert = 'disable'`) tắt khử trùng cho các insert cần giữ bản lặp. [S]

**Giới hạn.** Cửa sổ hữu hạn (10 000 block và 3600 giây trên bản lab). Khử trùng block không thay được khử trùng theo khoá nghiệp vụ.

**Xử lý thực tế.** Bên gửi giữ lô **bất biến** qua các lần retry: cùng hàng, cùng thứ tự, cùng ranh giới; tốt nhất gắn token xác định (ví dụ topic, partition và khoảng offset). Với nhu cầu khử trùng theo khoá: ReplacingMergeTree ở tầng bảng (OLAP-03).

### Vấn đề 3 — Ghi xong đọc không thấy

**Hiện tượng.** Dịch vụ insert một lô rồi lập tức chạy `SELECT` kiểm tra qua load balancer và nhận kết quả thiếu; chạy lại thì đủ.

**Nguyên nhân.** `SELECT` không hỏi Keeper [C1]; nó trả lời bằng tập part mà replica được chọn đang có. Replication bất đồng bộ nên replica khác chậm một khoảng. Với bảng `Distributed`, replica của mỗi shard được chọn ngẫu nhiên theo mặc định [S], nên hai lần chạy liên tiếp có thể rơi vào hai replica khác nhau, cho hai kết quả khác nhau, thậm chí kết quả sau **cũ hơn** kết quả trước.

**Hệ thống xử lý tới đâu.** `max_replica_delay_for_distributed_queries` loại replica chậm quá 300 giây: một ngưỡng thô, không phải bảo đảm. `select_sequential_consistency` cho bảo đảm thật nhưng với các giá đã nêu ở 2.3. [S]

**Giới hạn.** Không có "read-your-writes" miễn phí. Mô hình mặc định là eventual consistency giữa các replica.

**Xử lý thực tế.** Phổ biến nhất: định tuyến **dính** (cùng một phiên/đối tượng luôn tới cùng replica, ví dụ `load_balancing = in_order` hoặc định tuyến ở tầng proxy). Hoặc đọc lại trên chính replica vừa ghi. Chỉ bật sequential consistency cho số ít luồng thật sự cần.

### Vấn đề 4 — Hàng đợi của bảng `Distributed`

**Hiện tượng.** Insert qua bảng `Distributed` trả OK nhanh, nhưng số liệu trên shard tăng chậm; thư mục dữ liệu của node nhận insert phình to; sau một lần restart, một phần dữ liệu biến mất.

**Nguyên nhân.** Mặc định insert chỉ ghi file vào hàng đợi cục bộ rồi trả OK; gửi đi là việc của luồng nền. [C2] Shard đích chậm hoặc không tới được thì file tích tụ. Độ bền của các file này phụ thuộc các setting `fsync_*` riêng. [C2]

**Thêm một bẫy cấu hình.** `internal_replication` mặc định là `false`: bảng `Distributed` tự ghi vào từng replica. Với bảng Replicated bên dưới, điều đó vừa thừa vừa làm các replica có thể lệch nhau. [C2]

**Hệ thống hỗ trợ.** `distributed_foreground_insert = 1` biến insert thành đồng bộ. [S] Theo dõi hàng đợi qua `system.distribution_queue`. [C8]

**Xử lý thực tế.** Hai lối phổ biến: (1) bật `distributed_foreground_insert` và chấp nhận insert chậm hơn nhưng có nghĩa; (2) **không insert qua `Distributed`**: client tự chọn shard và ghi thẳng vào bảng local, giữ `Distributed` chỉ để đọc. Luôn đặt `internal_replication = true` khi dùng ReplicatedMergeTree.

### Vấn đề 5 — `JOIN` phân tán thiếu hàng mà không lỗi

**Hiện tượng.** Truy vấn ghép `orders` với `customers` trên cụm 4 shard trả về khoảng một phần tư số hàng so với khi chạy trên bản sao một node. Không có cảnh báo nào.

**Nguyên nhân.** Vế phải viết là bảng **local**. Mỗi shard ghép đơn hàng của nó với khách hàng **có mặt trên chính shard đó**. Hai bảng phân theo hai khoá khác nhau nên khách của một đơn hàng nằm ở shard khác với xác suất 3/4. Engine không có cách biết bạn *định* ghép toàn cục.

**Hệ thống xử lý tới đâu.** Nếu viết vế phải là bảng `Distributed` mà không `GLOBAL`, mặc định `distributed_product_mode = deny` sẽ từ chối, buộc bạn chọn tường minh. [S] Nhưng viết vế phải là bảng local thì **không có gì chặn**, vì đó cũng là cách viết đúng khi dữ liệu cùng shard.

**Giới hạn của `GLOBAL`.** Initiator phải tính xong vế phải và gửi nó tới mọi shard: vế phải lớn thì nghẽn bộ nhớ và mạng. ClickHouse mã nguồn mở không có shuffle join phân tán tổng quát kiểu Spark (◇ nhận định dựa trên kiến thức nền; tôi không khảo sát các tính năng kế hoạch phân tán mới của 26.x).

**Phát hiện.** So `count()` của cùng truy vấn khi chạy qua `Distributed` và khi chạy trên dữ liệu gộp; thử thay bằng `GLOBAL JOIN` xem kết quả có đổi.

**Xử lý thực tế.** Thiết kế **co-location**: các bảng hay ghép với nhau dùng chung sharding key. Bảng chiều nhỏ thì nhân bản đầy đủ trên mọi shard (hoặc dùng dictionary, xem OLAP-05) để ghép cục bộ luôn đúng. `GLOBAL` chỉ cho vế phải nhỏ.

### Vấn đề 6 — Keeper: điểm nghẽn ẩn của đường ghi

**Hiện tượng.** Cụm chạy tốt với 10 bảng; sau khi lên vài nghìn bảng replicated và nhiều insert nhỏ, Keeper trễ, insert timeout, bảng chuyển sang chỉ đọc.

**Nguyên nhân.** Mỗi block chèn là khoảng mười mục trong Keeper qua vài giao dịch [C1], mỗi giao dịch là một vòng đồng thuận Raft với ghi log bền. Tải Keeper tỉ lệ với **số insert × số partition bị chạm × số bảng**, không tỉ lệ với số byte. Nhiều insert nhỏ vì thế đánh vào cả hai đầu: sinh quá nhiều part (OLAP-02) và quá nhiều giao dịch Keeper.

**Hệ thống xử lý tới đâu.** Keeper mất quorum hay phiên hết hạn thì bảng replicated thành chỉ đọc: hệ thống chọn **dừng ghi** thay vì ghi không điều phối. [C1] Đọc vẫn chạy.

**Giới hạn.** Keeper là thành phần bắt buộc cho ghi; nó cần đĩa nhanh và phải được giám sát như một cơ sở dữ liệu. Đọc từ Keeper mặc định không linearizable [C3], chấp nhận được vì ClickHouse dựa vào giao dịch ghi có điều kiện cho các quyết định quan trọng (◇ suy luận, chưa đối chiếu).

**Xử lý thực tế.** Gom lô insert (lợi kép). Hạn chế số bảng replicated và số partition mỗi insert chạm tới. Chạy Keeper trên máy riêng, số node lẻ. Cảnh báo trên độ trễ Keeper và số bảng đang chỉ đọc.

### Vấn đề 7 — Thêm shard: không có tái cân bằng tự động

**Hiện tượng.** Cụm 4 shard đầy 80%; thêm shard thứ 5. Một tháng sau shard mới vẫn gần trống còn bốn shard cũ đầy 90%.

**Nguyên nhân.** Chọn shard là phép tính thuần tuý trên sharding key và weight tại thời điểm **insert**. [C2] Không có tiến trình nền nào di chuyển dữ liệu cũ. Tài liệu nói thẳng: thêm shard không cần chuyển dữ liệu cũ; có thể tăng weight cho shard mới để nó nhận nhiều dữ liệu mới hơn, phân bố sẽ lệch nhưng truy vấn vẫn đúng. [C2]

**Cái bẫy đi kèm.** Đổi số shard hay weight làm **cùng một khoá rơi vào shard khác trước và sau**. Mọi thứ dựa vào giả định "một khoá ở một shard" đều vỡ: `JOIN` cục bộ theo co-location, khử trùng của ReplacingMergeTree (hai bản của một khoá ở hai shard không bao giờ gặp nhau trong merge), và `optimize_skip_unused_shards` (sẽ cho kết quả sai, đúng như cảnh báo trong mô tả của nó [S]).

**Xử lý thực tế.** Quy hoạch số shard dư từ đầu. Với dữ liệu chuỗi thời gian có TTL, để dữ liệu cũ tự hết hạn và chấp nhận lệch trong giai đoạn chuyển tiếp. Nếu phải cân bằng lại: nạp lại qua bảng `Distributed` mới hoặc chuyển partition thủ công; coi đó là một dự án, không phải một lệnh.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Keeper lưu dữ liệu nên phải rất lớn?"
> Keeper chỉ lưu metadata: log sự kiện, hash block, hàng đợi của replica. Dữ liệu part đi trực tiếp giữa các replica. [C1][C4]

> [!question]- "Có 3 replica thì insert OK là có 3 bản?"
> Mặc định OK nghĩa là 1 bản. Hai bản còn lại tới sau, bất đồng bộ. [C1]

> [!question]- "Khử trùng lặp insert nghĩa là ClickHouse chống trùng hàng?"
> Nó chống **gửi lại nguyên một block** trong một cửa sổ. Hai hàng trùng khoá ở hai block khác nhau vẫn vào cả hai. [C1]

> [!question]- "Bảng `Distributed` tự cân bằng dữ liệu giữa các shard?"
> Nó chỉ định tuyến tại lúc insert theo sharding key và weight. Không có tái cân bằng. [C2]

> [!question]- "Keeper chết thì cụm ngừng hoạt động?"
> Ghi vào bảng replicated ngừng; đọc vẫn chạy vì `SELECT` không dùng Keeper. [C1]

> [!question]- "`JOIN` trên cụm tự động đúng như trên một node?"
> Chỉ khi dữ liệu cùng shard hoặc dùng `GLOBAL`. Viết vế phải là bảng local trên dữ liệu không co-located sẽ thiếu hàng mà không lỗi.

> [!question]- "Replica là để đọc nhanh hơn?"
> Mặc định một truy vấn chỉ dùng một replica mỗi shard; replica giúp chịu lỗi và chia tải giữa các truy vấn. Dùng nhiều replica cho một truy vấn là tính năng parallel replicas, phải bật. [S]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Cụm 1 shard, 3 replica, mặc định. Client insert vào R1, nhận OK, R1 cháy ngay. Dữ liệu còn không?
> Không chắc. Nếu R2 hoặc R3 chưa kịp fetch part thì byte của part đã mất dù log trong Keeper còn ghi nhận. `insert_quorum = 2` sẽ không trả OK trước khi một replica nữa có part.

> [!question]- Câu 2. Client gửi lô 10 000 hàng, timeout, gửi lại lô 10 000 hàng đó cộng 50 hàng mới. Kết quả?
> Block khác (kích thước và nội dung khác) nên hash khác; nếu lần đầu thật ra đã thành công thì 10 000 hàng bị trùng. Phải gửi lại đúng lô cũ, 50 hàng mới đi lô sau.

> [!question]- Câu 3. Vì sao `select_sequential_consistency` đòi tắt `insert_quorum_parallel`?
> Để định nghĩa được "mọi insert quorum trước đó": khi các insert quorum được tuần tự hoá, có một thứ tự toàn phần và replica biết mình đã có đủ tới điểm nào. Với insert quorum song song, không có điểm cắt đơn giản như vậy.

> [!question]- Câu 4. `orders` và `order_items` cùng phân theo `cityHash64(order_id)`. `JOIN` hai bảng local qua `Distributed` có đúng không?
> Đúng: mọi item của một đơn hàng nằm cùng shard với đơn hàng đó, nên ghép cục bộ trên từng shard là đủ. Điều kiện ngầm: số shard và weight không đổi từ khi dữ liệu được ghi.

> [!question]- Câu 5. `uniq(user_id)` qua bảng `Distributed` 4 shard cho kết quả đúng dù một user có thể ở nhiều shard. Vì sao?
> Mỗi shard gửi **trạng thái** của `uniq`, initiator gộp các trạng thái rồi mới chốt. Nếu shard gửi con số đã chốt và initiator cộng lại thì sẽ đếm thừa.

> [!question]- Câu 6. Insert qua `Distributed` nhanh nhưng dữ liệu đến chậm. Kiểm tra gì trước?
> Hàng đợi file trên node nhận insert (đang tích tụ?), shard đích có tới được không, và `distributed_foreground_insert` đang là 0 (mặc định, tức gửi nền).

---

## 9. Checklist thực hành

- [ ] Biết mỗi luồng ghi đang dựa vào bảo đảm nào: mặc định (1 replica), quorum, hay sequential consistency.
- [ ] Client retry **nguyên lô, không đổi**, tốt nhất kèm `insert_deduplication_token` xác định.
- [ ] `internal_replication = true` cho mọi shard dùng ReplicatedMergeTree.
- [ ] Đã quyết định tường minh: insert qua `Distributed` (đồng bộ hay nền) hay ghi thẳng bảng local.
- [ ] Các bảng hay `JOIN` với nhau dùng chung sharding key; bảng chiều nhỏ có mặt trên mọi shard.
- [ ] Mọi `JOIN`/`IN` trên bảng phân tán đã được kiểm đúng bằng cách so với `GLOBAL`.
- [ ] Keeper: số node lẻ, đĩa nhanh, có giám sát độ trễ; có cảnh báo khi bảng chuyển sang chỉ đọc.
- [ ] Theo dõi độ trễ replication và kích thước hàng đợi replication theo bảng.
- [ ] Có kế hoạch (và dung lượng dự phòng) cho việc thêm shard; biết những giả định nào vỡ khi đổi số shard.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa]] · [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index]] · [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Replication theo bảng, multi-master, bất đồng bộ; cái gì được nhân bản; `SELECT` không dùng Keeper; khoảng mười mục Keeper mỗi block; mặc định chờ một replica và có thể mất dữ liệu; block giống nhau chỉ ghi một lần (cùng kích thước, hàng, thứ tự); hành vi khi Keeper không dùng được; phục hồi, `detached`; cụm 300 server; merge giống nhau trên mọi replica, chỉ dữ liệu nguồn qua mạng | C1 |
| `Distributed` không lưu dữ liệu; tham số; `weight`, `internal_replication` (mặc định `false`, khuyên `true` với Replicated); insert nền qua hàng đợi file; cách chọn shard; rủi ro mất dữ liệu chờ gửi, thư mục `broken`; đọc gửi tới mọi shard, gộp cuối ở node yêu cầu; chọn replica theo `load_balancing`; thêm shard không cần chuyển dữ liệu cũ; lợi ích sharding key với `IN`/`JOIN` | C2 |
| Keeper: Raft/NuRaft, tương thích giao thức client ZooKeeper, ghi linearizable, đọc không linearizable mặc định, `quorum_reads`, các timeout mặc định | C3 |
| Mô hình trạng thái bảng và replication log; ví dụ ba node; eventual consistency; replica tự merge hoặc fetch; node mới sao chép trạng thái; phát lại song song; khử trùng bằng hash N block, insert token; part mới không `fsync`; sharding và bốn mức đẩy việc xuống node xa; gộp trạng thái ở initiator | C4 |
| Ngữ nghĩa và mặc định của `insert_quorum`, `insert_quorum_parallel`, `insert_quorum_timeout`, `select_sequential_consistency`, `deduplicate_insert`, `deduplicate_insert_select`, `distributed_foreground_insert`, `insert_distributed_one_random_shard`, `prefer_localhost_replica`, `load_balancing`, `max_replica_delay_for_distributed_queries`, `fallback_to_stale_replicas_for_distributed_queries`, `optimize_skip_unused_shards`, `distributed_product_mode`, `prefer_global_in_and_join`, `enable_parallel_replicas`; các cửa sổ khử trùng | S |
| Kết quả lab 1 (khử trùng lặp block) và lỗi `NO_ZOOKEEPER` | Tôi chạy trực tiếp trên chdb 4.6.0 / engine 26.12.1.1 ngày 2026-12-23 |
| Tên znode `/blocks`, `/log`, `/replicas/<r>/queue` | M1 |
| Cách thực thi `IN`/`JOIN` local, distributed, `GLOBAL` | C5 |
| `system.replicas`, `system.replication_queue`, `system.distribution_queue` | C6, C7, C8 |
| ◇ Chi tiết thứ tự bước 2–3 của insert; nhận định về shuffle join; khuyến nghị số node Keeper lẻ và đĩa nhanh | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — ClickHouse docs, *Data replication*: https://clickhouse.com/docs/engines/table-engines/mergetree-family/replication
- **C2** — ClickHouse docs, *Distributed table engine*: https://clickhouse.com/docs/engines/table-engines/special/distributed
- **C3** — ClickHouse docs, *ClickHouse Keeper*: https://clickhouse.com/docs/guides/sre/keeper/clickhouse-keeper
- **C4** — ClickHouse docs, *Architecture overview* (bản web của bài báo VLDB 2024): https://clickhouse.com/docs/academic_overview
- **C5** — ClickHouse docs, *IN operators (distributed subqueries)*: https://clickhouse.com/docs/sql-reference/operators/in
- **C6** — ClickHouse docs, *system.replicas*: https://clickhouse.com/docs/operations/system-tables/replicas
- **C7** — ClickHouse docs, *system.replication_queue*: https://clickhouse.com/docs/operations/system-tables/replication_queue
- **C8** — ClickHouse docs, *system.distribution_queue*: https://clickhouse.com/docs/operations/system-tables/distribution_queue
- **M1** — Mã nguồn `StorageReplicatedMergeTree.cpp`: https://github.com/ClickHouse/ClickHouse/blob/master/src/Storages/StorageReplicatedMergeTree.cpp
- **S** — Mô tả tích hợp của setting trong `system.settings` và `system.merge_tree_settings`, đọc từ engine 26.12.1.1 của lab.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Các setting và mặc định đọc từ engine `v26.12.1.1-stable`. Hai điểm mới so với tài liệu cũ: (1) `deduplicate_insert` và `deduplicate_insert_select` nay là setting điều khiển chính, thay vai trò của `insert_deduplicate`/`async_insert_deduplicate`; (2) cửa sổ khử trùng của bảng replicated là 10 000 block và 3600 giây, trong khi bài báo 2024 và một đoạn mô tả cũ còn nhắc 100. ClickHouse Cloud dùng SharedMergeTree với mô hình nhất quán khác; bài này chỉ nói về ReplicatedMergeTree mã nguồn mở.

> Lưu ý trung thực: (1) **Tôi không chạy được replication, quorum, bảng `Distributed` hay `JOIN` phân tán**: bản nhúng không có Keeper và không dựng được cụm. Mọi mô tả hành vi ở các phần đó dựa vào tài liệu và mô tả tích hợp của setting; lab 2 và 3 là kỳ vọng. (2) Lab khử trùng dùng bảng MergeTree thường với `non_replicated_deduplication_window`; tôi giả định đường đi logic giống bảng replicated ngoài nơi lưu hash, đúng theo bài báo, nhưng chưa kiểm trên bảng replicated thật. (3) Trang về parallel replicas chưa được mở (trang distributed subqueries và các bảng `system` đã mở ngày 2026-12-24). (4) Tôi không khảo sát các tính năng kế hoạch truy vấn phân tán mới của dòng 26.x (changelog 26.11 có nhắc tới "distributed query plans"), nên nhận định về giới hạn của `JOIN` phân tán có thể đã lỗi thời một phần.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|OLAP-03 Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN|OLAP-05 Nạp dữ liệu và materialized view: insert theo lô, MV là trigger, dictionary, JOIN, Kafka/CDC]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04 Lightweight transaction, batch, counter và giao dịch Accord]] · [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|SRCH-05 Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
