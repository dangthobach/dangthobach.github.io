---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, scylladb, cassandra, wide-column, seastar, shard-per-core, io-scheduler, tablets, raft, learning]
aliases: [ScyllaDB internals, ScyllaDB kiến trúc, shard per core, Seastar, ScyllaDB I/O scheduler, ScyllaDB tablets, ScyllaDB vs Cassandra]
---

# WC-05 — ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets

> **Bài này dành cho ai?** Bạn đã nắm bốn bài trước của track về mô hình dữ liệu, storage engine, phân tán và giao dịch trên Cassandra. ScyllaDB nói cùng ngôn ngữ CQL và dùng cùng mô hình LSM + Dynamo, nhưng được viết lại từ đầu bằng C++ với một kiến trúc thực thi khác hẳn. Bài này trả lời: khác ở **đâu**, khác đó sinh ra **hành vi** gì, và khi nào khác biệt ấy quyết định lựa chọn của bạn.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column. Bài nền: [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]] · [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair]] · [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Shard-per-core" nghĩa là gì ở mức luồng, bộ nhớ và dữ liệu? Nó bỏ được chi phí nào của mô hình thread pool?
> 2. Vì sao ScyllaDB tự lập lịch I/O trong userspace thay vì giao cho kernel, và nó cần biết gì về ổ đĩa?
> 3. Vì sao ScyllaDB không dùng page cache của Linux?
> 4. Tablet khác vnode ở đơn vị chia, thời điểm chia và cách di chuyển dữ liệu như thế nào?
> 5. Một partition nóng gây hại trên ScyllaDB **khác** thế nào so với trên Cassandra?
> 6. "Tương thích Cassandra" chính xác là tương thích với phiên bản nào, và những tính năng 4.x/5.x nào **không** có nghĩa tương ứng?

> [!summary] TL;DR (7 dòng)
> 1. ScyllaDB chạy **một luồng cho mỗi core**, ghim cố định; mỗi luồng (shard) sở hữu riêng một phần dữ liệu, bộ nhớ, cache, SSTable. Các shard nói chuyện bằng thông điệp, không chia sẻ bộ nhớ.
> 2. Không lock trên đường dữ liệu, không JVM, không GC. Đổi lại: lập lịch **hợp tác** (một tác vụ dài chặn cả shard) và tài nguyên chia cứng theo shard.
> 3. I/O được xếp hàng và ưu tiên **trong database**; đĩa chỉ nhận lượng request nó xử lý kịp. Cần hồ sơ năng lực đĩa đo trước bằng `iotune`.
> 4. Đọc **bỏ qua page cache của Linux**; thay bằng một cache hợp nhất ở mức **hàng**, tự điều chỉnh.
> 5. **Tablets** thay vnode: chia theo **từng bảng**, tự tách/gộp theo kích thước, di chuyển bằng cách stream nguyên file SSTable, topology do Raft điều phối.
> 6. Tương thích ở mức **Cassandra 3.11 cộng một số tính năng 4.0**; không phải 5.0. Secondary index mặc định là **global**; LWT ít lượt đi-về hơn; không có Accord, UCS, BTI.
> 7. Từ 2025.1 ScyllaDB phát hành theo giấy phép **source-available**, không còn bản open source riêng.

---

## 0. Ẩn dụ: quầy riêng thay cho bàn làm việc chung

Hình dung hai cách tổ chức một văn phòng xử lý hồ sơ.

**Văn phòng A (thread pool):** một kho hồ sơ chung, nhiều nhóm nhân viên (nhóm nhận, nhóm đọc, nhóm ghi, nhóm dọn kho). Ai cũng vào được kho, nên mỗi tủ có khoá; quản lý toà nhà (hệ điều hành) liên tục điều người từ việc này sang việc khác; thỉnh thoảng cả văn phòng dừng để tổng vệ sinh (GC).

**Văn phòng B (shard-per-core):** mỗi nhân viên một quầy kín với tủ hồ sơ **riêng**. Hồ sơ số nào thuộc quầy nào được tính bằng công thức. Không ai mở tủ người khác; cần thì chuyển giấy qua khe. Không cần khoá, không ai bị điều đi. Nhưng nếu một hồ sơ được hỏi dồn dập, **chỉ quầy đó** quá tải trong khi quầy bên cạnh ngồi không, và nếu một nhân viên mải làm một việc dài thì hàng trước quầy đó đứng chờ.

---

## 1. Phiên bản và giấy phép

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Tài liệu ổn định hiện hành của ScyllaDB là nhánh **2026.4**. [T1][T2] Bản **2026.1** (23/03/2026) là bản LTS [T10]; **2026.3** phát hành 08/09/2026. [S2]
> - **2025.1** (08/04/2025) là bản đầu tiên theo giấy phép **source-available**, gộp mã của nhánh Enterprise (tới 2024.2) và Open Source (tới 6.2) thành một. [T3]
> - **Tablets:** 2025.1 bật mặc định cho keyspace **mới**, nhưng khi đó chưa hỗ trợ materialized view, secondary index, CDC, LWT, counter, Alternator trên bảng dùng tablets. [T3] Tới 2026.1 các khoảng trống đó được lấp (counter là mảnh cuối) [T10]; bài công bố 2026.3 nói từ 2026.1 tablets đạt đầy đủ tính năng và được khuyên dùng cho mọi cụm mới. [S2]
> - Trang tương thích mô tả ScyllaDB là thay thế tương thích cho **Apache Cassandra 3.11 kèm một số tính năng của 4.0**. [T2]
> - Phía Cassandra, bài so với **5.0.9** (GA mới nhất). [C1]

---

## 2. Shard-per-core

![[Database-Mastery/assets/dbm-wc-05-shard-per-core.svg]]

### 2.1 Mô hình Seastar

ScyllaDB xây trên framework **Seastar**. Seastar chạy **một luồng ứng dụng cho mỗi core** và dựa vào **truyền thông điệp tường minh**, không dùng bộ nhớ chia sẻ giữa các luồng; mọi request được "shard" về từng core riêng. Thiết kế này tránh các primitive khoá chậm, khó mở rộng và hiện tượng cache line bị giật qua lại giữa các core. Mọi chia sẻ phải làm tường minh: ví dụ `smp::submit_to(cpu, lambda)` chạy một hàm trên core đích và trả về một future. [T4]

Áp vào database: mỗi shard gắn với một core cùng phần RAM và lưu trữ của nó, và các shard hoạt động gần như độc lập [T11]. Theo mô tả của chính đội phát triển, vì các shard độc lập nên không cần khoá; mỗi luồng ghim vào một core và không bị context switch; và thiết kế thân thiện NUMA vì bộ nhớ của shard nằm cục bộ trên socket của nó. [T7]

### 2.2 Dữ liệu thuộc về shard nào

Bên trong một node, mỗi partition thuộc về **đúng một shard**, xác định từ token của nó ◇ (thuật toán ánh xạ token → shard không nằm trong các trang tôi mở). Một request tới nhầm shard phải được chuyển tiếp sang shard chủ bằng thông điệp nội bộ. **Driver shard-aware** tránh bước nhảy đó: chúng nói chuyện trực tiếp với node, và shard, đang giữ dữ liệu. [T11]

So với Cassandra: một node Cassandra chỉ chia dữ liệu **theo node**; bên trong node, mọi luồng của các thread pool dùng chung memtable, cache và các SSTable reader ◇. Hệ quả mà kỹ sư từng vận hành cả hai nêu ra: trên Cassandra một partition nóng có thể làm quá tải cả node. [T7] Trên ScyllaDB nó làm quá tải **một core** (mục 7.1).

### 2.3 Cái được và cái giá

| | Thread pool + JVM (Cassandra) | Shard-per-core (ScyllaDB) |
|---|---|---|
| Đồng bộ hoá | Lock, CAS, cấu trúc đồng thời | Không cần trên đường dữ liệu [T7] |
| Lập lịch CPU | Hệ điều hành, có chiếm quyền | Reactor trong userspace, **hợp tác** ◇ |
| Bộ nhớ | Một heap, GC | Chia cho từng shard, cấp phát thủ công [T7] |
| Mở rộng theo core | Bị chặn bởi tranh chấp | Gần tuyến tính theo số core (theo nhà phát triển) [T7] |
| Điểm yếu đặc trưng | Dừng GC, context switch | Shard nóng; tác vụ dài chặn shard; tài nguyên không san được giữa shard |

Vì lập lịch là hợp tác, mọi đoạn mã trong ScyllaDB phải tự nhường CPU sau một khoảng ngắn; một thao tác không nhường (xử lý một cell hay một collection khổng lồ) gây ra *reactor stall*: mọi request khác của shard đó chờ ◇.

---

## 3. I/O scheduler trong userspace

![[Database-Mastery/assets/dbm-wc-05-io-scheduler-userspace.svg]]

### 3.1 Bài toán

Đọc phục vụ truy vấn, ghi commit log, flush memtable, compaction và repair cùng tranh một ổ đĩa. Nếu mọi request được đẩy thẳng xuống, chúng xếp hàng trong kernel và trong chính ổ đĩa, nơi database **không còn sắp lại ưu tiên được**. Giữ request trong database cho phép gắn nhãn và ưu tiên, để một lần đọc không phải chờ sau các lệnh ghi nền. Mục tiêu là giữ đủ request đang bay để tận dụng tính song song bên trong đĩa mà không làm nó quá tải. [T5]

Đường đi của một request: I/O scheduler của Seastar → AIO của kernel Linux → filesystem → I/O scheduler của kernel → đĩa. [T6]

### 3.2 Cơ chế

- **Lớp ưu tiên.** Request vào các hàng đợi theo lớp (truy vấn, commit log, compaction, flush…); scheduler cân bằng giữa các hàng đợi bằng một thuật toán kiểu *virtual runtime*. [T5][T6]
- **Mục tiêu độ trễ.** Mặc định **0,5 ms**: scheduler ước lượng lượng dữ liệu đĩa xử lý xong trong cửa sổ đó và chỉ phát chừng ấy. [T6]
- **Hồ sơ đĩa.** Công cụ `iotune` đo trước các tham số của đĩa và lưu vào file *IO properties*; Seastar nạp file này khi khởi động để đặt giới hạn năng lực bốn chiều (IOPS và băng thông, cho đọc và cho ghi). `iotune` đo hiệu năng **bền vững**, không phải đỉnh ngắn hạn. [T6]
- **Chia năng lực giữa các shard.** Mô hình shared-nothing tạo ra một vấn đề: chia đều năng lực đĩa cho từng shard thì mỗi shard nhận quá ít (ví dụ 20 shard trên đĩa 1 GB/s: khoảng 25 kB mỗi nhịp, trong khi NVMe cần request lớn hơn mới đạt băng thông đỉnh). Vì vậy các shard phải phối hợp tường minh: từ 2021 chúng dùng chung một nhóm bộ đếm giới hạn tổng năng lực và cho các shard đặt chỗ công bằng. [T6][T5]
- **Mô hình đọc/ghi hỗn hợp (2022).** Mô hình cũ giới hạn số request và số byte riêng rẽ và bỏ qua việc đọc và ghi **cản trở nhau**. Mô hình mới khớp một phương trình tuyến tính với hồ sơ đĩa đo được và cài bằng **token bucket**: token đến với tốc độ cố định, request chỉ được phát khi đủ token cho chi phí của nó. Một bucket thứ hai được nạp lại bởi các request **đã hoàn tất**, để scheduler cũng tôn trọng tốc độ thực của đĩa (ví dụ khi SSD tự dọn rác). [T5]
- Kết quả công bố khi so ScyllaDB 5.0 với 4.6: compaction bị kìm nhiều hơn, độ trễ commit log trong đĩa giảm từ khoảng 1,5 ms xuống khoảng 0,5 ms, độ trễ truy vấn trong đĩa giảm khoảng hai lần. [T5]

Tỷ trọng (shares) của các lớp nền như compaction và flush được các *controller* điều chỉnh động theo backlog ◇ (cơ chế này không nằm trong các trang tôi mở).

### 3.3 So với Cassandra

Cassandra không có scheduler I/O riêng: nó dựa vào kernel, và kìm compaction bằng một giới hạn tĩnh `compaction_throughput` (mặc định 64 MiB/s) cùng `concurrent_compactors`. [C4] Giá trị đó do người vận hành chọn: đặt thấp thì compaction tụt lại, đặt cao thì đọc chịu ảnh hưởng (WC-02 mục 7.4).

---

## 4. Cache hợp nhất, bỏ qua page cache

ScyllaDB bỏ qua hoàn toàn cache của Linux khi đọc và dùng cache theo hàng của riêng nó. [T11] Lý do đội phát triển nêu [T8]:

- Kernel xử lý file theo khối 4 KB; nhiều thao tác database chạm dữ liệu nhỏ hơn 4 KB, nên đọc bị khuếch đại.
- Phần dữ liệu thừa đi kèm hiếm khi hữu ích cho truy vấn sau (tính cục bộ kém).
- Trang chưa có trong bộ nhớ gây page fault và context switch trong lúc luồng chờ đĩa: với mô hình một luồng mỗi core, đó là chặn cả shard.

Cache của ScyllaDB lưu **đối tượng hàng**, một phiên bản đã gộp từ mọi SSTable liên quan, và theo dõi cả tính liên tục của dải cũng như tombstone. Nó dùng toàn bộ bộ nhớ còn trống và co lại khi memtable hay các tác vụ khác cần. Không có bước chia bộ nhớ giữa key cache và row cache như Cassandra; cache tự điều chỉnh lúc chạy. Đọc mặc định sẽ nạp cache; mệnh đề `BYPASS CACHE` dùng cho quét hàng loạt để không đẩy các mục hữu ích ra. [T8]

Đối chiếu WC-02: ở Cassandra, một lần đọc trúng page cache vẫn phải đi qua bloom filter, index, giải nén chunk và **gộp** nhiều SSTable. Ở ScyllaDB, trúng cache nghĩa là có ngay hàng đã gộp.

---

## 5. Tablets

![[Database-Mastery/assets/dbm-wc-05-vnode-so-voi-tablet.svg]]

### 5.1 Tablet là gì

Mỗi bảng được chia thành các **tablet**; mỗi partition ánh xạ tất định vào một tablet; mỗi tablet có các replica trên các node khác nhau theo replication factor. [T1] Khác vnode ở ba điểm: đơn vị chia là **bảng** chứ không phải node; số mảnh **thay đổi theo kích thước dữ liệu**; và vị trí của mảnh là metadata được quản lý tập trung, không suy ra từ token mà node chọn lúc bootstrap. Trang kỹ thuật của ScyllaDB ghi mỗi tablet khoảng **5 GB**, và nhấn mạnh vnode cố định từ lúc bootstrap còn tablet điều chỉnh được mà không gián đoạn. [T11]

### 5.2 Vòng đời

- **Tách và gộp.** Số tablet của một bảng được xét lại định kỳ: **gấp đôi** khi kích thước tablet trung bình vượt hai lần mục tiêu, **giảm một nửa** khi xuống dưới nửa mục tiêu. [T1]
- **Cân bằng.** Một balancer nền di chuyển tablet giữa các node **và giữa các shard trong một node**, dựa trên dung lượng đĩa thực dùng, không gián đoạn dịch vụ. [T1]
- **Di chuyển bằng file.** Di chuyển tablet stream **nguyên file SSTable** thay vì từng mảnh mutation, giảm lưu lượng mạng và CPU, nhất là với mô hình dữ liệu nhiều cell nhỏ. [T3][T1]
- **Topology nhất quán.** Thay đổi topology đi qua Raft: có thể thêm **nhiều node cùng lúc**; dọn dữ liệu thừa tự động theo từng tablet. [T1] Từ 2026.1, việc rút dữ liệu khi `decommission`/`removenode` chạy song song được với các thay đổi topology khác, kể cả bootstrap. [T10]
- **Repair.** Incremental repair chỉ có trên cụm dùng tablets; với 1% dữ liệu thay đổi nhà phát triển nêu mức nhanh hơn khoảng 100 lần so với full. Repair mức cụm dùng `nodetool cluster repair`. [T10]

### 5.3 Ràng buộc

- Bật/tắt theo keyspace: `tablets = {'enabled': true|false}`; mặc định cho keyspace mới do `tablets_mode_for_new_keyspaces` quyết định. **Không** `ALTER KEYSPACE` để chuyển qua lại được: phải xoá và tạo lại keyspace. [T1] (2026.2/2026.3 có tính năng *experimental* di trú vnode → tablet không dừng hệ thống. [S2])
- Keyspace có materialized view hoặc secondary index phải giữ điều kiện "RF-rack-valid"; thay đổi vi phạm bị từ chối. [T1] RF dạng danh sách rack là mô hình được khuyên; RF dạng số dự kiến bị loại dần. [T10]
- Số shard của node không giảm được sau khi khởi động lại, và dữ liệu không được chia lại theo shard khi restart. [T1]
- LWT trên bảng tablets dùng một bảng trạng thái Paxos riêng `<tên bảng>$paxos`, tạo ở lần LWT đầu tiên (gây một nhịp trễ nhỏ) và dùng chung tablet với bảng người dùng để di chuyển/tách/gộp nhất quán. [T9]

Tablet **không** tách được một partition: partition vẫn là đơn vị nguyên tử. Mọi cảnh báo về wide partition ở WC-01 giữ nguyên.

---

## 6. Khác biệt hành vi so với Cassandra

| Chủ đề | Cassandra 5.0 | ScyllaDB (2026.x) | Nguồn |
|---|---|---|---|
| Mốc tương thích | — | CQL 3.3.1 đầy đủ + vài tính năng sau; protocol v4 đầy đủ + một phần v5; công cụ dựa trên 3.11 | [T2] |
| Định dạng SSTable | `big` (tới `oa`), BTI `da` | Các định dạng 3.11 (`mc`, `md`, `me`) và cũ hơn; có chỉ mục trie tuỳ chọn `ms`, mặc định tắt | [C3][T2][T10] |
| Secondary index | Cục bộ (2i, SAI) | **Global** (dựng trên materialized view), có local index | [S1], WC-01 |
| SAI | Có | Tên lớp SAI trên cột vector được viết lại thành `vector_index` riêng; không phải SAI của Cassandra | [T2] |
| Compaction | STCS mặc định, LCS, TWCS, UCS | LCS, TWCS; `STCS` được nhận nhưng là bí danh lỗi thời của ICS | [K1][T2] |
| `speculative_retry` | Phân vị (mặc định `99PERCENTILE`) | Chỉ nhận `ALWAYS` và `NONE` | [C2][T2] |
| Tuỳ chọn bảng `caching`, `memtable_flush_period_in_ms` | Có hiệu lực | Bị bỏ qua | [T2] |
| LWT | Paxos v1: ~4 lượt; v2: 2 lượt | Gộp bước prepare và read (trả kèm hàng cũ trong Prepare); thêm vòng *prune* nền; `paxos_grace_seconds` 10 ngày | [C4][T9] |
| LWT: phép toán | Không | `SET col = col + value` trong cập nhật có điều kiện (mở rộng riêng) | [T9] |
| Batch có điều kiện | — | Luôn logged; `UNLOGGED` bị bỏ qua lặng lẽ; không sửa nhiều partition | [T9] |
| Giao dịch nhiều partition | Accord (6.0, alpha) | Không có Accord; có chế độ strong consistency *experimental* bằng Raft theo tablet | WC-04, [S2] |
| Phân bố dữ liệu | Vnode (16 token) | Tablets (khuyên dùng cho cụm mới) | [C4][S2] |
| Thay đổi topology | Gossip (5.0) | Raft, mặc định cho cụm mới từ 2025.1 | [Y1][T3] |
| Repair tự động | Không có trong 5.0 | Bộ lập lịch auto-repair; incremental trên tablets | [Y4][T10] |
| Cache | Key cache + row cache tuỳ chọn + page cache | Một row cache hợp nhất, bỏ qua page cache | [T8] |
| Thrift, UDF | — | Thrift đã bỏ; UDF ở mức experimental | [T2] |
| API khác | — | Tương thích API DynamoDB (Alternator) | [T11] |
| Vận hành | JMX, nodetool Java | nodetool bản native; JMX server bị gỡ khỏi cài đặt mặc định | [T3] |
| Giấy phép | Apache License 2.0 ◇ | Source-available từ 2025.1 | [T3] |

### Khi nào khác biệt quan trọng

- **Độ trễ đuôi (p99/p999) là yêu cầu cứng.** Không GC, I/O có ưu tiên và cache theo hàng nhắm thẳng vào đuôi phân phối. Đây là lý do kỹ thuật mạnh nhất để chọn ScyllaDB.
- **Máy nhiều core, ít node.** Shard-per-core tận dụng tốt máy lớn; nhà phát triển khuyên mở rộng dọc trước khi mở rộng ngang. [T11]
- **Co giãn nhanh và thường xuyên.** Tablets + stream nguyên file + thêm nhiều node cùng lúc rút ngắn thời gian mở rộng so với vnode.
- **Truy vấn theo cột không phải khoá.** Global index đổi hẳn phép tính chi phí so với index cục bộ: đọc rẻ hơn, ghi đắt hơn, và index có độ trễ nhất quán riêng (WC-01 mục 7.3).
- **Bạn cần tính năng mới của Cassandra.** SAI đúng nghĩa, UCS, BTI, và nhất là Accord không có trên ScyllaDB. Ngược lại, nếu bạn cần giấy phép Apache hoặc một dự án do tổ chức trung lập quản trị, đó là Cassandra.
- **Di trú giữa hai hệ.** Định dạng SSTable của Cassandra 4.x/5.x không nằm trong danh sách ScyllaDB đọc được [T2]; di trú phải đi qua CQL (ghi kép, hoặc công cụ sao chép) thay vì chép file.

---

## 7. Những vấn đề hóc búa

### 7.1 Partition nóng thành shard nóng

**Hiện tượng.** Node 32 core, CPU trung bình 12%, nhưng p99 tệ và có timeout. Nhìn theo từng core: một core 100%, 31 core còn lại gần như rảnh.

**Nguyên nhân.** Mỗi partition thuộc đúng một shard (mục 2.2). Mọi đọc/ghi vào partition đó được xử lý bởi một luồng duy nhất trên mỗi replica. Không có cơ chế mượn CPU của shard khác: đó chính là điều kiện để không cần khoá.

**Khác Cassandra ở đâu.** Trên Cassandra, tải của partition nóng được chia cho cả thread pool nên node chịu được lâu hơn rồi suy giảm toàn bộ. Trên ScyllaDB, trần là **một core**, chạm sớm hơn nhưng không kéo các partition ở shard khác xuống theo.

**Hệ thống xử lý tới đâu.** Balancer của tablets chuyển tablet giữa các shard theo dung lượng [T1], giúp khi một **shard** gánh nhiều tablet bận; không giúp khi một **partition** tự nó quá tải. Bản 2026.3 thêm guardrail cảnh báo/chặn partition, hàng, cell và collection quá lớn. [S2]

**Phát hiện.** Giám sát CPU và độ trễ **theo shard**, không theo node. Trung bình node che mất vấn đề này.

**Xử lý.** Sửa mô hình dữ liệu như WC-01 mục 9.2: thêm xô vào partition key. Thêm core hay thêm node đều không giúp.

### 7.2 Driver không biết shard và bước nhảy giữa các core

**Hiện tượng.** Chuyển từ driver Cassandra chuẩn sang driver của ScyllaDB mà không đổi gì khác, độ trễ giảm rõ.

**Nguyên nhân.** Driver không shard-aware chọn đúng node nhưng kết nối rơi vào shard bất kỳ. Shard nhận phải chuyển request sang shard chủ rồi chờ trả lời: hai lần chuyển thông điệp giữa các core cho mỗi request. Driver shard-aware gửi thẳng tới shard giữ dữ liệu. [T11]

**Giới hạn.** Cần đủ kết nối để phủ mọi shard của mọi node; các lớp trung gian đổi cổng nguồn (NAT, một số proxy) có thể phá việc định tuyến theo shard ◇.

**Xử lý.** Dùng driver shard-aware chính thức; với bảng tablets dùng bản driver biết tablet ◇; kiểm tra số kết nối mỗi node so với số shard.

### 7.3 Reactor stall: một tác vụ dài chặn cả shard

**Hiện tượng.** Độ trễ tăng vọt theo từng đợt ngắn trên một shard, không tương quan với tải.

**Nguyên nhân.** Lập lịch hợp tác (mục 2.3): nếu một đoạn mã chạy lâu mà không nhường, không gì khác trên shard đó chạy được: không truy vấn, không gossip, không I/O hoàn tất. Nguồn điển hình là dữ liệu "to theo một chiều": một cell vài chục MB, một collection hàng trăm nghìn phần tử, một hàng rất rộng ◇. Trên JVM, kiểu dữ liệu đó gây áp lực GC; ở đây nó gây stall.

**Hệ thống xử lý tới đâu.** Mã của ScyllaDB được viết để chia nhỏ công việc và nhường định kỳ ◇; guardrail dữ liệu lớn ở 2026.3 [S2].

**Phát hiện.** Log báo reactor stall kèm backtrace ◇; bảng hệ thống ghi nhận partition/hàng/cell lớn ◇.

**Xử lý.** Giữ cell và collection nhỏ (WC-01 mục 6); bật guardrail ở mức cảnh báo từ sớm.

### 7.4 Tài nguyên chia cứng theo shard

**Hiện tượng.** Một shard liên tục đẩy dữ liệu khỏi cache hoặc chặn ghi vì memtable đầy, trong khi node còn nhiều RAM trống ở các shard khác.

**Nguyên nhân.** Mỗi shard có phần bộ nhớ riêng [T7][T11]; không có bể chung để shard thiếu vay của shard thừa. Phân bố dữ liệu lệch giữa các shard thành phân bố tài nguyên lệch. Tương tự với đĩa: số shard cố định sau khi khởi tạo và dữ liệu không được chia lại theo shard khi restart. [T1]

**Hệ thống xử lý tới đâu.** Tablets cho phép cân bằng lại **dữ liệu** giữa các shard [T1]; cụm trộn node có số core khác nhau được hỗ trợ từ 2025.1 [T3].

**Xử lý.** Chọn máy có RAM mỗi core đủ lớn; theo dõi mức dùng theo shard; tránh mô hình dữ liệu có vài partition khổng lồ.

### 7.5 I/O scheduler chỉ tốt bằng hồ sơ đĩa của nó

**Hiện tượng.** Hai cụm cùng phần cứng, một cụm đạt nửa thông lượng; hoặc độ trễ đọc xấu đi mỗi khi compaction chạy dù scheduler "đáng lẽ" phải bảo vệ.

**Nguyên nhân.** Scheduler phát request theo năng lực ghi trong file IO properties. Số quá thấp: đĩa bị bỏ phí. Số quá cao: hàng đợi lại hình thành trong đĩa, nơi không còn ưu tiên. `iotune` đo hiệu năng bền vững [T6], nhưng đĩa đám mây có tín dụng burst hoặc bị hàng xóm ảnh hưởng thì năng lực thật thay đổi theo thời gian. Thêm vào đó đọc và ghi cản trở nhau theo cách phụ thuộc từng loại đĩa, lý do của mô hình 2022. [T5]

**Hệ thống xử lý tới đâu.** Bucket thứ hai nạp theo request hoàn tất cho phép tự kìm khi đĩa chậm đi [T5]; scheduler cũng giới hạn độ dài request ghi vì workload hỗn hợp làm đọc chậm hẳn khi có ghi. [T6]

**Xử lý.** Chạy lại `iotune` trên đúng loại đĩa production, không sao chép file giữa các loại máy; ưu tiên NVMe cục bộ; xem độ trễ "trong đĩa" so với "trong hàng đợi" của từng lớp ưu tiên để biết nghẽn ở đâu ◇.

### 7.6 "Tương thích Cassandra" không phải "giống Cassandra 5"

**Hiện tượng.** Ứng dụng chạy tốt trên Cassandra 5.0 lỗi schema hoặc đổi hành vi khi trỏ sang ScyllaDB.

**Nguyên nhân.** Mốc tương thích là 3.11 + một phần 4.0 [T2]. Các khác biệt có thể cắn: `speculative_retry` theo phân vị không được nhận; `CREATE INDEX` tạo index **global** với đặc tính nhất quán và chi phí ghi khác [S1]; `USING 'sai'` trên cột vector bị viết lại thành loại index khác [T2]; compaction strategy khai báo trong schema có thể không tồn tại (UCS) hoặc được ánh xạ sang thứ khác (STCS → ICS) [T2]; protocol v5 chỉ hỗ trợ một phần [T2]; ngữ nghĩa batch có điều kiện khác [T9].

**Xử lý.** Coi việc chuyển hệ là một cuộc di trú thật: chạy toàn bộ schema và bộ test trên ScyllaDB; rà từng tuỳ chọn bảng; đo lại các truy vấn dùng index; không giả định hành vi timeout/retry giống nhau.

### 7.7 Tablets: quyết định một chiều lúc tạo keyspace

**Hiện tượng.** Keyspace tạo từ thời vnode không dùng được incremental repair hay co giãn nhanh; muốn chuyển sang tablets.

**Nguyên nhân.** Không có `ALTER KEYSPACE` để đổi; con đường chính thức là tạo keyspace mới và chuyển dữ liệu, hoặc tính năng di trú còn ở mức experimental. [T1][S2] Ngược lại, keyspace tablets kéo theo các ràng buộc về rack và RF (mục 5.3) phải thoả ngay từ đầu.

**Xử lý.** Với cụm mới: dùng tablets, RF dạng danh sách rack, số rack ≥ RF. Với cụm cũ: lên kế hoạch di trú theo keyspace, bắt đầu từ keyspace nhỏ.

---

## 8. Lab

> [!info] Chưa chạy
> Sandbox không cài được ScyllaDB (kho gói và registry container nằm ngoài danh sách cho phép; không có Docker daemon). **Không lệnh nào dưới đây được chạy**; kết quả ghi kèm là **kỳ vọng theo tài liệu**. Tên một số bảng hệ thống và cờ dòng lệnh là kiến thức nền (◇); hãy đối chiếu với tài liệu của phiên bản bạn cài.

```bash
# Lab 1 — nhìn thấy shard
docker run --name scylla -d scylladb/scylla:2026.1 --smp 4 --memory 4G --overprovisioned 1
docker exec -it scylla nodetool status
docker exec -it scylla cqlsh -e "SELECT * FROM system.local;" | head
# Kỳ vọng: tiến trình scylla có 4 luồng reactor; top -H cho thấy mỗi luồng ghim một core.

# Lab 2 — tablets
docker exec -it scylla cqlsh -e "
  CREATE KEYSPACE lab WITH replication = {'class':'NetworkTopologyStrategy','replication_factor':1}
    AND tablets = {'enabled': true};
  CREATE TABLE lab.t (k int PRIMARY KEY, v text);
  SELECT keyspace_name, table_name, tablet_count FROM system.tablets;"      # ◇ tên bảng/cột
# Thử: ALTER KEYSPACE lab WITH tablets = {'enabled': false};  -> kỳ vọng bị từ chối [T1]

# Lab 3 — partition nóng = shard nóng
# Nạp tải vào MỘT partition key bằng cassandra-stress hoặc một script nhỏ, rồi so:
#   top -H -p $(pidof scylla)     # kỳ vọng: một luồng 100%, các luồng khác thấp
# Lặp lại với 10 000 partition key ngẫu nhiên: kỳ vọng tải chia đều các luồng.

# Lab 4 — khác biệt schema
docker exec -it scylla cqlsh -e "
  CREATE TABLE lab.u (id int PRIMARY KEY, email text) WITH speculative_retry = '99PERCENTILE';"
# Kỳ vọng: bị từ chối, vì chỉ nhận ALWAYS / NONE [T2]
docker exec -it scylla cqlsh -e "
  CREATE TABLE lab.u (id int PRIMARY KEY, email text);
  CREATE INDEX ON lab.u (email);  DESCRIBE KEYSPACE lab;"
# Kỳ vọng: thấy một materialized view ẩn dạng u_email_idx_index đứng sau index [S1]

# Lab 5 — LWT trên bảng tablets
docker exec -it scylla cqlsh -e "INSERT INTO lab.t (k, v) VALUES (1, 'a') IF NOT EXISTS;"
# Kỳ vọng: sau lệnh đầu tiên xuất hiện bảng trạng thái t\$paxos (chỉ superuser thấy) [T9]
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "ScyllaDB là Cassandra viết lại bằng C++ nên hành vi giống hệt?"
> Giống giao thức và mô hình dữ liệu ở mốc 3.11 + một phần 4.0. Mô hình thực thi, cache, lập lịch I/O, phân bố dữ liệu (tablets), index mặc định (global) và nhiều tuỳ chọn bảng đều khác. [T2]

> [!question]- "Nhiều core hơn thì mọi truy vấn nhanh hơn?"
> Thông lượng tổng tăng theo core. Một partition vẫn do một core phục vụ; partition nóng không hưởng lợi gì.

> [!question]- "Không có GC nghĩa là không có khựng?"
> Không có dừng do GC. Vẫn có reactor stall khi một tác vụ không nhường CPU, và nó chặn cả shard.

> [!question]- "Tablets giải quyết wide partition?"
> Không. Tablet tách một **bảng** thành nhiều mảnh; một partition vẫn nằm trọn trong một tablet.

> [!question]- "ScyllaDB dùng page cache như mọi database trên Linux?"
> Đường đọc bỏ qua page cache; cache là của ScyllaDB, ở mức hàng. Vì thế nó muốn được cấp gần hết RAM của máy. [T8][T11]

> [!question]- "CREATE INDEX trên ScyllaDB và Cassandra là một?"
> Cú pháp giống. ScyllaDB tạo index global dựng trên materialized view: đọc không fan-out, ghi tốn thêm. [S1]

> [!question]- "ScyllaDB là open source?"
> Từ 2025.1 phát hành theo giấy phép source-available; nhánh Open Source dừng ở 6.2. [T3]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Node 16 core phục vụ 16 000 req/s rải đều trên rất nhiều partition. Một partition bắt đầu nhận 5000 req/s. Chuyện gì xảy ra với các partition khác?
> Các partition cùng shard với partition nóng (khoảng 1/16 số partition của node) bị chậm theo vì chung một luồng. Các partition ở 15 shard còn lại gần như không bị ảnh hưởng.

> [!question]- Câu 2. Vì sao một lần page fault tệ với ScyllaDB hơn với một database dùng thread pool?
> Luồng bị chặn là luồng **duy nhất** của shard; trong lúc chờ đĩa không request nào của shard đó được xử lý. Với thread pool, các luồng khác vẫn chạy.

> [!question]- Câu 3. Vì sao I/O scheduler cần biết năng lực đĩa thay vì cứ gửi hết xuống?
> Để hàng đợi nằm trong database, nơi còn sắp ưu tiên được. Gửi quá năng lực làm hàng đợi hình thành trong kernel/đĩa và đọc phải chờ sau ghi nền. [T5]

> [!question]- Câu 4. Bảng 400 GB với mục tiêu tablet 5 GB. Khoảng bao nhiêu tablet? Chuyện gì xảy ra khi bảng lên 900 GB?
> Khoảng 64–128 tablet (số tablet đổi theo luỹ thừa của hai và mỗi tablet nằm trong khoảng nửa tới hai lần mục tiêu). Khi dữ liệu lớn dần và tablet trung bình vượt 10 GB, số tablet được gấp đôi. [T1][T11]

> [!question]- Câu 5. Nêu hai lý do thêm node trên cụm tablets nhanh hơn trên cụm vnode.
> (1) Stream nguyên file SSTable thay vì từng mảnh mutation. (2) Topology qua Raft cho phép thêm nhiều node cùng lúc; dọn dẹp tự động theo tablet. [T1][T3]

> [!question]- Câu 6. Một đội đang dùng Cassandra 5.0 với SAI và UCS, dự định dùng Accord khi GA. Rủi ro chính khi chuyển sang ScyllaDB?
> Cả ba đều không có nghĩa tương ứng: index sẽ là global/local index kiểu ScyllaDB, compaction phải chọn lại, và giao dịch nhiều partition không có Accord (chỉ có một chế độ strong consistency còn experimental). [T2][S2]

---

## 11. Checklist thực hành

- [ ] Dashboard có số liệu **theo shard** (CPU, độ trễ, hàng đợi I/O), không chỉ theo node.
- [ ] Ứng dụng dùng driver shard-aware; số kết nối đủ phủ các shard.
- [ ] `iotune` đã chạy trên đúng loại đĩa production.
- [ ] Guardrail partition/hàng/cell/collection lớn được bật ở mức cảnh báo.
- [ ] Keyspace mới dùng tablets với RF theo danh sách rack; đã kiểm ràng buộc với MV/index.
- [ ] Mọi `CREATE INDEX` được hiểu là global index và đã tính chi phí ghi.
- [ ] Schema đã rà các tuỳ chọn ScyllaDB bỏ qua hoặc không nhận (`speculative_retry`, `caching`, compaction class).
- [ ] Điều khoản giấy phép source-available đã được bộ phận phụ trách xem xét.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]] · [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair]] · [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord]]
- Mô hình "một luồng, không khoá" cũng là nền của Redis (họ Key-value trong hub): Redis dùng một luồng thực thi cho cả tiến trình, ScyllaDB dùng một luồng cho mỗi core.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Tablets: định nghĩa, tách/gộp theo 2×/½ mục tiêu, balancer giữa node và shard theo dung lượng đĩa, thêm nhiều node qua Raft, cleanup tự động, stream nguyên file, cách bật, không ALTER được, RF-rack-valid, giới hạn về số shard; nhánh docs 2026.4 | T1 |
| Mốc tương thích 3.11 + 4.0; CQL 3.3.1; protocol v4 (+ một phần v5); định dạng SSTable; Thrift bỏ; STCS là bí danh của ICS; `speculative_retry` chỉ ALWAYS/NONE; `caching` và `memtable_flush_period_in_ms` bị bỏ qua; SAI trên vector viết lại thành `vector_index`; UDF experimental; công cụ dựa trên 3.11 | T2 |
| 2025.1: giấy phép source-available, gộp hai nhánh; tablets mặc định cho keyspace mới và các tính năng chưa hỗ trợ lúc đó; topology nhất quán mặc định cho cụm mới; stream theo file; nodetool native, gỡ JMX; cụm trộn số core | T3 |
| Seastar: một luồng mỗi core, truyền thông điệp, không khoá, `smp::submit_to` | T4 |
| Lý do có scheduler userspace; các lớp (query, commitlog, compaction, flush); mô hình 2022 và token bucket hai tầng; kết quả 5.0 so 4.6; bộ đếm dùng chung giữa các shard | T5 |
| Đường đi request; thuật toán kiểu virtual runtime; mục tiêu 0,5 ms; ví dụ 20 shard; `iotune` và file IO properties, đo hiệu năng bền vững; giới hạn độ dài request ghi | T6 |
| Phát biểu của đội phát triển về shard độc lập, không khoá, ghim core, NUMA, mở rộng theo core, so với Cassandra về partition nóng | T7 |
| Lý do bỏ page cache; cache theo hàng đã gộp; tự điều chỉnh; `BYPASS CACHE`; so với key/row cache của Cassandra | T8 |
| LWT của ScyllaDB: gộp prepare và read, vòng prune, `system.paxos` và `<bảng>$paxos`, mở rộng phép toán, batch có điều kiện luôn logged, `paxos_grace_seconds`, các hạn chế | T9 |
| 2026.1 (23/03/2026, LTS): counter trên tablets, MV/SI/LWT/CDC trên tablets từ sau 2025.1, RF theo rack, rút dữ liệu song song, incremental repair chỉ trên tablets và mức tăng tốc, `nodetool cluster repair`, auto-repair, chỉ mục trie `ms` | T10 |
| C++; shard gắn core + RAM + lưu trữ; bỏ qua cache Linux; driver shard-aware; tablet 5 GB; khuyên mở rộng dọc trước; API DynamoDB | T11 |
| 2026.3 (08/09/2026): guardrail dữ liệu lớn, strong consistency experimental bằng Raft theo tablet, di trú vnode → tablet experimental, tablets đủ tính năng từ 2026.1 | S2 |
| Global secondary index dựng trên materialized view | S1 |
| Cassandra: 5.0.9; định dạng SSTable; mặc định compaction và giới hạn throughput; num_tokens; gossip; repair không tự chạy; speculative_retry mặc định | C1, C2, C3, C4, K1, Y1, Y4 |
| ◇ Thuật toán ánh xạ token → shard; luồng và cấu trúc dùng chung bên trong Cassandra; lập lịch hợp tác và reactor stall, log stall; controller chỉnh shares theo backlog; ảnh hưởng của NAT tới định tuyến theo shard; driver biết tablet; tên bảng `system.tablets` và các cờ `--smp`, `--overprovisioned`; số liệu "trong đĩa/trong hàng đợi"; giấy phép Apache 2.0 của Cassandra | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **T1** — ScyllaDB Manual 2026.4, *Data Distribution with Tablets*: https://docs.scylladb.com/manual/stable/architecture/tablets.html
- **T2** — ScyllaDB Manual 2026.4, *ScyllaDB and Apache Cassandra Compatibility*: https://docs.scylladb.com/manual/stable/using-scylla/cassandra-compatibility.html
- **T3** — ScyllaDB blog, *Announcing ScyllaDB 2025.1* (08/04/2025): https://www.scylladb.com/2025/04/08/announcing-scylladb-2025-1/
- **T4** — Seastar, *Shared-nothing design*: https://seastar.io/shared-nothing/
- **T5** — ScyllaDB blog, *Implementing a New IO Scheduler Algorithm for Mixed Read/Write Workloads* (03/08/2022): https://www.scylladb.com/2022/08/03/implementing-a-new-io-scheduler-algorithm-for-mixed-read-write-workloads/
- **T6** — ScyllaDB blog, *What We've Learned after 6 Years of IO Scheduling* (15/09/2021): https://www.scylladb.com/2021/09/15/what-weve-learned-after-6-years-of-io-scheduling/
- **T7** — ScyllaDB blog, *Why ScyllaDB's Shard Per Core Architecture Matters* (21/10/2024): https://www.scylladb.com/2024/10/21/why-scylladbs-shard-per-core-architecture-matters/
- **T8** — ScyllaDB blog, *Inside ScyllaDB's Internal Cache* (08/01/2024): https://www.scylladb.com/2024/01/08/inside-scylladbs-internal-cache/
- **T9** — ScyllaDB Manual 2026.4, *Lightweight Transactions*: https://docs.scylladb.com/manual/stable/features/lwt.html
- **T10** — ScyllaDB forum, *[RELEASE] ScyllaDB 2026.1*: https://forum.scylladb.com/t/release-scylladb-2026-1/5327
- **T11** — ScyllaDB, *Technology / Architecture*: https://www.scylladb.com/product/technology/
- **S1** — ScyllaDB Manual 2026.4, *Global Secondary Indexes*: https://docs.scylladb.com/manual/stable/features/secondary-indexes.html
- **S2** — ScyllaDB blog, *ScyllaDB 2026.3* (08/09/2026): https://www.scylladb.com/2026/09/08/scylladb-2026-3/
- **C1** — *Downloading Cassandra*: https://cassandra.apache.org/_/download.html
- **C2** — Cassandra 5.0 docs, *DDL*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/ddl.html
- **C3** — Cassandra 5.0 docs, *Storage Engine*: https://cassandra.apache.org/doc/latest/cassandra/architecture/storage-engine.html
- **C4** — `cassandra.yaml` nhánh 5.0: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/conf/cassandra.yaml
- **K1** — Cassandra 5.0 docs, *Compaction overview*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/overview.html
- **Y1** — Cassandra 5.0 docs, *Dynamo*: https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
- **Y4** — Cassandra 5.0 docs, *Repair*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html

> Lưu ý trung thực: (1) Toàn bộ lab **chưa chạy**. (2) Phần lớn nguồn về ScyllaDB là tài liệu và blog **của chính nhà phát triển**; các phát biểu về hiệu năng (mở rộng tuyến tính theo core, nhanh hơn 100 lần cho incremental repair, giảm độ trễ sau khi đổi scheduler) là số của họ, tôi không có phép đo độc lập. (3) **Điểm chưa khớp giữa các trang chính thức:** trang tương thích (2026.4) ghi "vNodes: enabled by default", trong khi bài 2025.1 nói tablets bật mặc định cho keyspace mới và bài 2026.3 nói tablets được khuyên dùng cho mọi cụm mới; trang tablets nói mặc định do `tablets_mode_for_new_keyspaces` quyết định. Hãy kiểm tra giá trị cấu hình này trên bản bạn cài. (4) Trong bản trích của trang tương thích, phần lớn ô trạng thái hỗ trợ bị trống, nên tôi chỉ nêu các dòng có ghi chú rõ; việc trang đó **không liệt kê** UCS, BTI hay Accord là căn cứ cho nhận định "không có", không phải một câu phủ định tường minh. (5) Công thức chính xác của mô hình I/O hỗn hợp không đọc được từ bản lưu của bài 2022, nên bài chỉ mô tả định tính. (6) Trang secondary index mang nhãn 2026.4 nhưng ghi cập nhật lần cuối tháng 9/2024. (7) Tôi không kiểm được liệu đã có bản ScyllaDB mới hơn 2026.3 phát hành hay chưa, ngoài việc nhánh tài liệu ổn định mang nhãn 2026.4.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04 Lightweight transaction, batch, counter và giao dịch Accord]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-06-Bigtable-Va-HBase-Tablet-Region-Server-HDFS|WC-06 Bigtable và HBase: tablet, region server, tầng file phân tán]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02 Đường ghi, đường đọc, tombstone và compaction]] · [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene|SRCH-01 Inverted index và segment của Lucene]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
