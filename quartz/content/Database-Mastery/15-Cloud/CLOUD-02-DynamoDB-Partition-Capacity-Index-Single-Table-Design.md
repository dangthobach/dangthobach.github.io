---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, cloud-native, dynamodb, key-value, partitioning, single-table-design, gsi]
aliases: [DynamoDB internals, DynamoDB partition, GSI LSI, single-table design, hot partition]
---

# CLOUD-02 — DynamoDB: partition, capacity, GSI/LSI, single-table design

> **Bài này dành cho ai?** Bạn quen thiết kế schema quan hệ và cần hiểu vì sao trong DynamoDB thứ tự làm việc bị đảo ngược: liệt kê truy vấn trước, rồi mới thiết kế khoá.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Cloud-native. Bài trước: [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một item nằm ở đâu, và ai phục vụ lệnh ghi?
> 2. Vì sao bảng còn thừa capacity mà vẫn bị throttle?
> 3. GSI khác LSI ở những bảo đảm nào?
> 4. Vì sao một GSI có thể làm **bảng gốc** ngừng nhận ghi?
> 5. Single-table design được gì và trả giá gì?
> 6. `TransactWriteItems` bảo đảm tới đâu, và không bảo đảm gì?

> [!summary] TL;DR
> 1. Partition key được băm để chọn **partition**; mỗi partition là nhóm 3 bản sao trên nhiều AZ, có leader bầu bằng Multi-Paxos, ghi xong khi 2/3 lưu log. [R1]
> 2. Trần mỗi partition: **3.000 đơn vị đọc và 1.000 đơn vị ghi mỗi giây**. [R2] Thêm capacity cho bảng không nâng trần này.
> 3. **GSI** là một bảng dẫn xuất cập nhật bất đồng bộ, chỉ đọc eventually consistent. **LSI** chung partition key, đọc mạnh được, nhưng phải tạo cùng bảng và giới hạn 10 GB mỗi item collection. [R3][R4]
> 4. GSI không theo kịp thì DynamoDB throttle ghi ở bảng gốc. [R5]
> 5. Không có join và không có query planner: **khoá chính là kế hoạch truy vấn**.

---

## 0. Ẩn dụ: kho hàng không có nhân viên đi tìm

Kho chia thành nhiều dãy. Mã khách hàng được quay qua một máy băm để ra số dãy; trong dãy, hộp xếp theo nhãn phụ. Lấy "mọi hộp của khách 42 từ tháng 3" thì tức thì. Hỏi "hộp nào màu đỏ" thì phải lục cả kho, trừ khi ai đó đã lập sẵn một kho phụ xếp theo màu.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> DynamoDB là dịch vụ quản lý, không có số phiên bản. Kiến trúc bên trong lấy từ paper USENIX ATC 2022 [R1]; quota và hành vi lấy từ Developer Guide [R2]–[R10] theo bản mà công cụ đọc trả về trong tháng 12/2026. Tôi **không có tài khoản AWS**, không chạy lệnh nào.

---

## 1. Đường đi của một request

![[Database-Mastery/assets/dbm-cloud-02-partition.svg]]

### 1.1 Partition và thứ tự

DynamoDB đưa giá trị partition key qua một hàm băm nội bộ; kết quả quyết định partition chứa item. Trong partition, item cùng partition key được xếp theo **sort key** tăng dần. [R6] Vì băm, không có range query **qua** partition key; range chỉ có **bên trong** một partition key.

Tập item cùng partition key gọi là **item collection**. Không có LSI thì DynamoDB có thể tách một item collection qua nhiều partition khi cần dung lượng hay throughput; số sort key dưới một partition key không có trần. [R6]

### 1.2 Replication group

Theo paper [R1]:

- Mỗi partition có ba replica ở ba AZ, hợp thành **replication group** dùng Multi-Paxos để bầu leader.
- Ghi được xác nhận khi **2 trên 3** replica đã lưu log record.
- Chỉ leader phục vụ **strongly consistent read**; eventually consistent read do replica bất kỳ phục vụ.
- Leader giữ quyền bằng lease gia hạn được; leader mới phải chờ lease cũ hết (cỡ vài giây) rồi mới nhận ghi hay đọc mạnh.
- Ngoài storage replica đầy đủ còn có **log replica** chỉ giữ write-ahead log gần đây: thêm vào mất vài giây thay vì vài phút, nên khôi phục quorum ghi rất nhanh.

Khác với Cassandra (leaderless, chọn consistency level theo request), đây là mô hình single-leader theo từng partition ([[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03]]).

### 1.3 Định tuyến và static stability

Request router xác thực rồi tra bản đồ partition. Paper kể một bài học đáng nhớ: cache ở router đạt hit khoảng 99,75%, nhưng khi router mới khởi động (cache lạnh) thì tải lên metadata service tăng đột biến (hành vi **hai chế độ**, bimodal). Giải pháp là cache MemDS được làm mới bất đồng bộ **cả khi hit**, để tải lên backend gần như không đổi dù hit ratio thế nào. [R1] Nguyên tắc này áp dụng được cho mọi hệ có cache đứng trước một dịch vụ nhỏ.

---

## 2. Capacity: đơn vị, chế độ và cơ chế chống tràn

### 2.1 Đơn vị

- 1 **RCU/RRU**: một strongly consistent read mỗi giây (hoặc hai eventually consistent) cho item tới 4 KB. [R7]
- 1 **WCU/WRU**: một write mỗi giây cho item tới 1 KB. [R7]
- Item tối đa **400 KB**, tính cả tên thuộc tính. [R7]

Hệ quả: item 3,5 KB được ghi lại để tăng một bộ đếm vẫn tốn 4 đơn vị ghi. Tên thuộc tính dài là tiền thật.

### 2.2 Ba thế hệ admission control

Paper kể lại lịch sử, hữu ích để hiểu các hiện tượng còn thấy [R1]:

1. **Chia đều cho partition.** Bảng 3.200 WCU chia bốn partition thì mỗi cái 800. Partition nóng bị throttle dù bảng còn thừa; split xong thì phần chia mỗi bên càng nhỏ (*throughput dilution*).
2. **Burst và adaptive capacity.** Giữ lại capacity chưa dùng tối đa 300 giây bằng token bucket; tự tăng cho partition đang nóng.
3. **Global Admission Control (GAC).** Một dịch vụ theo dõi token cấp bảng, router nạp token định kỳ; bucket ở mức partition vẫn giữ để phòng thủ nhiều lớp.

Tài liệu hiện hành: burst giữ tới 5 phút capacity chưa dùng và có thể bị chính dịch vụ tiêu cho việc nền; adaptive capacity luôn bật, miễn tổng không vượt capacity của bảng và trần partition. [R2]

**Split for consumption:** partition bị tiêu thụ vượt ngưỡng sẽ được tách, điểm tách chọn theo phân bố key quan sát được, thường xong trong vài phút. [R1] Một key đơn lẻ nóng thì không tách được: tối đa của nó là trần partition. [R2]

### 2.3 Provisioned và on-demand

| | Provisioned | On-demand |
|---|---|---|
| Trả cho | Capacity đặt trước (có auto scaling) | Request thực tế |
| Giới hạn đột biến | Capacity đã đặt + burst | Tức thì tới **gấp đôi đỉnh trước**; vượt trong vòng 30 phút có thể bị throttle [R8] |
| Bảng mới | Theo số bạn đặt | Chịu được 4.000 ghi và 12.000 đọc mỗi giây [R8] |
| Van an toàn chi phí | Max auto scaling | Đặt maximum throughput cho bảng/GSI [R8] |

On-demand **không phải vô hạn**: còn quota tài khoản (mặc định 40.000 đơn vị đọc và ghi mỗi bảng theo trang tài liệu, xin tăng được) và trần partition. [R8][R2] Sự kiện có lịch (mở bán, chiến dịch) nên được pre-warm thay vì chờ hệ tự nhân đôi.

---

## 3. Secondary index

### 3.1 GSI: một bảng dẫn xuất

GSI có partition key và sort key **riêng**, capacity riêng, được cập nhật **bất đồng bộ** nên chỉ đọc eventually consistent; bình thường độ trễ dưới một giây nhưng không có bảo đảm cứng. [R3]

- **Projection:** `KEYS_ONLY`, `INCLUDE`, `ALL`. Thuộc tính không chiếu thì phải quay về bảng gốc bằng request khác. [R3]
- **Đổi giá trị khoá index tốn hai lần ghi** vào GSI: xoá entry cũ, thêm entry mới. [R3]
- **Sparse index:** item thiếu thuộc tính khoá của GSI thì không xuất hiện trong GSI. [R3] Đây là công cụ rẻ để làm "hàng đợi việc cần xử lý".

### 3.2 LSI: cùng partition, sort khác

LSI dùng chung partition key, tạo tối đa 5 cái và **chỉ lúc tạo bảng**; đọc strongly consistent được. Đổi lại, mỗi item collection (bảng cộng index) không vượt **10 GB**, vượt thì ghi bị từ chối bằng `ItemCollectionSizeLimitExceededException`. [R4] Và adaptive capacity sẽ không tách item collection qua nhiều partition khi bảng có LSI. [R2]

| | GSI | LSI |
|---|---|---|
| Partition key | Tuỳ chọn | Giống bảng |
| Đọc mạnh | Không | Có |
| Thêm sau | Được | Không |
| Trần item collection | Không do index này | 10 GB |
| Capacity | Riêng | Chung với bảng ◇ |

---

## 4. Single-table design

![[Database-Mastery/assets/dbm-cloud-02-single-table-gsi.svg]]

### 4.1 Ý tưởng

Không có join, nên thứ sẽ được đọc cùng nhau được đặt **cùng partition key**. `PK` và `SK` là tên chung chung, giá trị mang tiền tố loại:

| Access pattern | Cách phục vụ |
|---|---|
| Lấy hồ sơ khách và mọi đơn | `Query PK = CUST#42` |
| Đơn của khách trong tháng | `Query PK = CUST#42 AND SK begins_with ORDER#2026-03` (khi mã đơn mở đầu bằng ngày) |
| Mọi đơn đang mở | `Query GSI1PK = STATUS#OPEN` (sparse) |
| Tra đơn theo mã | GSI đảo chiều, hoặc mã đơn chứa mã khách |

Với quan hệ nhiều-nhiều, mẫu **adjacency list** biến mỗi thực thể thành một partition, mỗi quan hệ thành một item có sort key là thực thể đích; GSI trên sort key cho chiều tra ngược. [R9]

### 4.2 Đánh đổi

Tài liệu AWS liệt kê cả hai phía [R10]:

- **Được:** đọc nhiều loại thực thể trong một lời gọi (hai item tổng dưới 4 KB đọc eventual tốn 0,5 RCU thay vì 1), ít bảng phải vận hành, traffic được làm phẳng.
- **Mất:** khó học; backup và mã hoá là tất cả-hoặc-không cho mọi loại dữ liệu; mọi thay đổi chảy vào một stream dù consumer chỉ cần một loại; GraphQL và các mapper như Java Enhanced Client khó xử lý kết quả lẫn nhiều class.

Vì vậy tài liệu trình bày **multiple-table** như một lựa chọn hợp lệ, không phải lỗi. [R10] Quy tắc thực dụng của tôi: gộp những thực thể **thật sự được đọc cùng nhau**; phần còn lại để bảng riêng.

---

## 5. Transaction và ghi có điều kiện

- `TransactWriteItems`/`TransactGetItems`: tối đa **100 item**, **4 MB**. [R7]
- Mỗi item tốn **hai** lần đọc hoặc ghi nền (prepare và commit), kể cả khi bị huỷ. [R11]
- Transaction **serializable** so với các lệnh đơn item; `Query` và `Scan` chỉ read-committed. `BatchGetItem`/`BatchWriteItem` như một khối thì không được cô lập. [R11]
- `ClientRequestToken` cho idempotency trong **10 phút**. [R11]
- Xung đột thì bị huỷ (`TransactionCanceledException`), SDK không tự retry lỗi này. [R11]
- Lan truyền sang GSI, Streams và backup diễn ra dần: consumer của stream **không được** giả định nguyên tử hay thứ tự của cả transaction. [R11]

Công cụ nhẹ hơn là **conditional write** trên một item (`ConditionExpression`), thường dùng với cột version như optimistic lock của JPA. [R12]

---

## 6. Những vấn đề hóc búa

### 6.1 Hot partition: throttle khi còn thừa capacity

**Hiện tượng.** `ProvisionedThroughputExceededException` hoặc `ThrottlingException` trong khi biểu đồ tiêu thụ của bảng thấp.

**Cơ chế.** Trần nằm ở partition: 3.000 đọc, 1.000 ghi mỗi giây. [R2] Một tenant lớn, một "bài viết viral", hay partition key kiểu `DATE#today` dồn mọi ghi về một chỗ.

**Hệ thống xử lý.** Burst, adaptive capacity, split. [R1][R2] **Giới hạn:** không chia được một key đơn; sort key tăng đơn điệu làm việc tách item collection kém tác dụng [R2]; có LSI thì không tách. [R2]

**Đo.** CloudWatch Contributor Insights liệt kê key được truy cập nhiều nhất ◇; log mã lỗi kèm khoá ở ứng dụng.

**Xử lý.** *Write sharding*: `PK = EVENT#2026-12-24#<0..N-1>`, shard chọn bằng băm một thuộc tính ổn định; đọc phải fan-out N query rồi trộn. N lớn giảm nóng, tăng chi phí đọc. Với đọc nóng: cache (DAX hoặc cache ứng dụng), chấp nhận stale.

### 6.2 GSI kéo sập đường ghi

**Hiện tượng.** Lệnh ghi vào bảng gốc bị throttle dù bảng gốc dư capacity.

**Cơ chế.** GSI không nhận kịp bản cập nhật thì DynamoDB tạo **back-pressure** lên bảng gốc. Nguyên nhân: capacity GSI thấp hơn bảng, max on-demand của GSI quá nhỏ, partition key của GSI lệch (ví dụ `status`), hoặc quota tài khoản. [R5]

**Phát hiện.** Lý do trong exception bắt đầu bằng `IndexWrite…` và `ResourceArn` trỏ tới GSI dù thao tác bị chặn là ghi bảng. [R5]

**Xử lý.** Capacity GSI tối thiểu tương xứng tốc độ ghi vào index; không dùng thuộc tính ít giá trị làm partition key GSI (thêm hậu tố shard); làm index sparse; bỏ index không dùng.

### 6.3 Đọc sau ghi qua GSI

**Hiện tượng.** Tạo đơn xong, màn danh sách (đọc GSI) chưa thấy.

**Cơ chế.** Cập nhật GSI bất đồng bộ, không có đọc mạnh. [R3]

**Xử lý.** Đọc bảng gốc bằng khoá chính với `ConsistentRead` ngay sau ghi; hoặc UI chèn lạc quan bản ghi vừa tạo; hoặc thiết kế lại khoá để access pattern đó nằm ở bảng gốc. Đừng `sleep` chờ.

### 6.4 `Scan`, filter và phân trang

**Hiện tượng.** Truy vấn "lọc theo thuộc tính" tốn capacity gấp nhiều lần số dòng trả về; đôi khi trang trả về rỗng mà vẫn còn dữ liệu.

**Cơ chế.** `Query` trả tối đa 1 MB mỗi lần [R7]; `FilterExpression` áp **sau** khi đọc, nên capacity tính theo dữ liệu đã đọc ◇. Phải lặp theo `LastEvaluatedKey` ◇.

**Xử lý.** Đưa điều kiện vào khoá (composite sort key `STATUS#OPEN#2026-12-24`), hoặc sparse GSI. Phân tích ad-hoc thì export sang kho phân tích.

### 6.5 Bất biến trải nhiều item

**Hiện tượng.** Tổng tồn kho âm, hoặc hai người dùng cùng email.

**Cơ chế.** Không có `UNIQUE` trên thuộc tính ngoài khoá chính và GSI không ép được duy nhất ◇. Read-modify-write không điều kiện bị lost update.

**Xử lý.** Unique giả lập bằng transaction: ghi item `EMAIL#a@x` với `attribute_not_exists(PK)` cùng lúc ghi user. Trừ tồn bằng `UpdateItem` có điều kiện `stock >= :q`. Retry kèm backoff và jitter.

**Đo.** Đếm `ConditionalCheckFailed` và `TransactionConflict`; tỷ lệ cao nghĩa là tranh chấp trên key nóng.

### 6.6 Thiết kế khoá không đổi được

**Hiện tượng.** Access pattern mới xuất hiện sau một năm.

**Cơ chế.** Khoá chính của bảng cố định; chỉ thêm được GSI.

**Xử lý.** Thêm GSI (và backfill thuộc tính khoá mới), hoặc chuyển bảng: bật stream, ghi bảng mới, backfill, đối soát, cắt đọc. Vì vậy hãy viết danh sách access pattern **trước** và xem nó như hợp đồng.

---

## 7. So với PostgreSQL

| Nhu cầu | PostgreSQL | DynamoDB |
|---|---|---|
| Truy vấn mới ngoài dự kiến | Viết SQL, thêm index | Thêm GSI hoặc chuyển bảng |
| Join | Planner chọn | Không có; denormalize trước |
| Scale ghi | Một primary (trừ khi shard) | Tự tách partition |
| Ràng buộc | FK, UNIQUE, CHECK | Conditional write trên khoá |
| Độ trễ khi dữ liệu lớn lên | Phụ thuộc plan, cache | Ổn định nếu khoá phân tán tốt [R1] |

---

## 8. Lab tự chạy

> [!warning] Chưa chạy
> Tôi **chưa chạy** các lệnh dưới. Có thể thử trên DynamoDB Local; Local **không** mô phỏng throttle theo partition hay độ trễ GSI thật ◇.

```bash
aws dynamodb create-table --table-name shop \
  --attribute-definitions AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S \
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST --endpoint-url http://localhost:8000

# giữ chỗ email duy nhất: chạy 2 lần, lần 2 phải bị từ chối
aws dynamodb put-item --table-name shop --endpoint-url http://localhost:8000 \
  --item '{"PK":{"S":"EMAIL#an@example.test"},"SK":{"S":"EMAIL"}}' \
  --condition-expression 'attribute_not_exists(PK)'
```

Kỳ vọng: lần hai trả `ConditionalCheckFailedException`.

---

## 9. Hiểu lầm thường gặp

> [!question]- "On-demand thì không bao giờ throttle"
> Vẫn có: vượt gấp đôi đỉnh trong 30 phút, vượt max bạn đặt, quota, và trần partition. [R8][R2]

> [!question]- "Adaptive capacity giải quyết mọi hot key"
> Một item đơn tối đa bằng trần partition. [R2]

> [!question]- "GSI là index như B-tree của PostgreSQL"
> Nó gần một bảng dẫn xuất được đồng bộ bất đồng bộ, có capacity và hot partition riêng. [R3][R5]

> [!question]- "Single-table là bắt buộc"
> Tài liệu nêu cả hai thiết kế cùng đánh đổi. [R10]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Bảng 10.000 WCU, ghi 1.500 item 1 KB mỗi giây vào cùng partition key và cùng sort key. Kết quả?
> Bị throttle phần vượt: một item không vượt được 1.000 WCU của partition. [R2]

> [!question]- Câu 2. Item 6 KB, strongly consistent read tốn mấy RCU?
> 2 (làm tròn lên bội 4 KB ◇ theo quy tắc đơn vị ở [R7]).

> [!question]- Câu 3. Transaction ghi 3 item, mỗi item 1 KB, tốn mấy WCU?
> 6. [R11]

> [!question]- Câu 4. Cần "đơn theo mã" đọc mạnh. GSI được không?
> Không. Đưa mã vào khoá chính của bảng gốc (hoặc ghi thêm một item tra cứu trong transaction).

---

## 11. Checklist

- [ ] Có bảng access pattern với tần suất, kích thước, yêu cầu consistency.
- [ ] Partition key nóng nhất dự kiến dưới 1.000 ghi/3.000 đọc mỗi giây, hoặc đã shard.
- [ ] Mỗi GSI có capacity và phân bố khoá được tính riêng.
- [ ] Đã cân nhắc LSI và trần 10 GB trước khi tạo bảng.
- [ ] Mọi read-modify-write có điều kiện; retry có backoff và idempotency.

---

## Chuỗi tri thức

[[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]] · [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01]]

---

## Tài liệu dẫn chứng

- **R1** — Elhemali và cộng sự, *Amazon DynamoDB: A Scalable, Predictably Performant…*, USENIX ATC 2022: <https://www.usenix.org/system/files/atc22-elhemali.pdf> (replication, log replica, admission control, split, MemDS)
- **R2** — Burst and adaptive capacity: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/burst-adaptive-capacity.html> (trần partition, 300 giây, hot item, ngoại lệ LSI)
- **R3** — Global secondary indexes: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.html>
- **R4** — Local secondary indexes: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html>
- **R5** — GSI write throttling and back pressure: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/gsi-throttling.html>
- **R6** — Partitions and data distribution: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.Partitions.html>
- **R7** — Constraints (kích thước, đơn vị, transaction, 1 MB): <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html>
- **R8** — On-demand capacity mode: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/on-demand-capacity-mode.html>
- **R9** — Adjacency list design: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-adjacency-graphs.html>
- **R10** — Data modeling foundations: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/data-modeling-foundations.html>
- **R11** — Transactions: how it works: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html>
- **R12** — Optimistic locking with version number: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BestPractices_OptimisticLocking.html>

> [!note] Lưu ý trung thực
> (1) ◇ chưa đối chiếu: capacity của LSI, Contributor Insights, cách tính filter và `LastEvaluatedKey`, giới hạn duy nhất ngoài khoá chính, hạn chế của DynamoDB Local, phép làm tròn ở câu 2. (2) Số lượng GSI mặc định mỗi bảng không được nêu vì tôi không thấy trên trang đã mở. (3) Paper 2022 mô tả thiết kế tại thời điểm đó. (4) Nội dung trang web được đọc qua công cụ trả bản tóm lược. (5) Các gợi ý xử lý là khuyến nghị của tác giả bài. (6) Không lệnh nào được chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01 Tách compute và storage: Aurora, Neon, "log là database"]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** ← [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01 Tách compute và storage: Aurora, Neon, "log là database"]] · [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
