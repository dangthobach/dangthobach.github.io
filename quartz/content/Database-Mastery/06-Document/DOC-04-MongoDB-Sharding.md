---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mongodb, sharding, shard-key, chunk, balancer, mongos, config-server, resharding, distributed-transaction, learning]
aliases: [MongoDB sharding, shard key, jumbo chunk, MongoDB balancer, mongos, scatter-gather, orphan document, reshardCollection]
---

# DOC-04 — MongoDB: sharding

> **Bài này dành cho ai?** Bạn đã vận hành replica set và đang cân nhắc (hoặc đang chịu đựng) một sharded cluster. Bạn muốn biết chính xác dữ liệu được chia theo luật nào, một truy vấn đi tới những shard nào, dữ liệu di chuyển giữa các shard ra sao, và vì sao một shard key chọn sai là loại lỗi đắt nhất trong MongoDB.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document. Bài trước: [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Chunk là gì, nó được định nghĩa và lưu ở đâu?
> 2. Ba thuộc tính nào của shard key quyết định dữ liệu có chia đều được không?
> 3. Khi nào mongos gửi truy vấn tới một shard, khi nào tới mọi shard, và `sort`/`limit`/`skip` được xử lý ở đâu?
> 4. Tài liệu mồ côi (orphan) sinh ra lúc nào, ai lọc chúng, và khi nào chúng lọt vào kết quả?
> 5. Vì sao unique index trên sharded collection phải chứa shard key?
> 6. Một transaction chạm hai shard được commit bằng cơ chế gì, và đắt hơn bao nhiêu?

> [!summary] TL;DR (8 dòng)
> 1. Sharding chia một collection theo **shard key** thành các **chunk**: khoảng liên tục `[min, max)` của giá trị shard key (hoặc của giá trị băm). Mỗi chunk thuộc đúng một shard.
> 2. Bản đồ chunk → shard nằm ở **config server**; **mongos** giữ bản sao trong RAM và định tuyến theo đó.
> 3. Truy vấn có shard key (hoặc tiền tố của nó) đi tới đúng shard. Không có thì **scatter-gather**: mọi shard, và không nhanh hơn khi thêm shard.
> 4. Shard key tốt cần **cardinality cao, tần suất thấp, không đơn điệu**, và khớp với đường truy vấn chính. Thiếu một trong ba là lệch tải hoặc jumbo chunk.
> 5. **Balancer** chạy trên primary của config server, so **lượng dữ liệu** giữa các shard, và dời range khi chênh quá 3 lần kích thước range (mặc định 128 MB → 384 MB).
> 6. Di chuyển range là sao chép trước, đổi quyền sở hữu sau; bản cũ thành **tài liệu mồ côi** cho tới khi range deleter dọn.
> 7. Shard key đổi được bằng `refineCollectionShardKey` hoặc `reshardCollection`, nhưng resharding viết lại toàn bộ collection.
> 8. Transaction nhiều shard dùng **two-phase commit**; trong lab chậm gấp khoảng bốn lần transaction một shard.

---

## 0. Ẩn dụ: thư viện nhiều chi nhánh

Một thư viện quá lớn được tách thành nhiều chi nhánh. Sách được phân theo **một quy tắc duy nhất** in trên bìa, ví dụ theo mã số.

| Ở thư viện | Trong sharded cluster |
|---|---|
| Quy tắc phân sách (theo mã số) | Shard key |
| "Mã 000–199 ở chi nhánh A" | Chunk và chủ của nó |
| Sổ phân bổ ở văn phòng trung tâm | Config server |
| Quầy hướng dẫn có bản photo sổ phân bổ | mongos |
| Hỏi theo mã số: chỉ đúng một chi nhánh | Truy vấn targeted |
| Hỏi theo tên tác giả: gọi điện mọi chi nhánh | Scatter-gather |
| Nhân viên điều phối chuyển bớt sách từ chi nhánh đầy | Balancer |
| Sách đã photo sang chi nhánh mới, bản cũ chưa kịp huỷ | Tài liệu mồ côi |
| Một bộ sách 5 000 cuốn cùng mã, không tách được | Jumbo chunk |
| Mọi sách mới đều có mã lớn nhất → dồn về một chi nhánh | Shard key đơn điệu |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MongoDB hiện hành: **9.0** (GA 2026-09-28; 9.0.10 ngày 2026-12-16). [S11]
> - Từ 8.0: config server có thể kiêm lưu dữ liệu ứng dụng (*config shard*) [S7]; `reshardCollection` nhận `forceRedistribution` để chia lại mà không đổi key; có `sh.shardAndDistributeCollection()` [S5][S8]; hashed sharding trên collection rỗng tạo mặc định một chunk mỗi shard [S3].
> - 9.0: thêm các kiểu bất nhất mới trong `checkMetadataConsistency`, `sh.shardDrainingStatus()`, tham số `sessionCatalogPartitions`. [S11]
> - Lab chạy trên **MongoDB 9.0.9**: một config server, hai shard (mỗi cái là replica set một node), một mongos, tất cả trên một máy; kích thước range hạ xuống 1 MB để thấy balancer hoạt động với dữ liệu nhỏ.

---

## 2. Các thành phần và ai giữ gì

![[Database-Mastery/assets/dbm-doc-04-dinh-tuyen.svg]]

**Shard.** Mỗi shard là một replica set giữ một phần dữ liệu. Mọi cơ chế của DOC-02 và DOC-03 áp dụng nguyên vẹn bên trong từng shard.

**Config server (CSRS).** Một replica set chứa metadata của cluster trong database `config`: `chunks` (mọi khoảng và shard chứa nó), `collections`, `databases`, `shards`, `settings`, `changelog`… Nó không được có arbiter, không có thành viên trễ. Mọi lần ghi vào đây dùng write concern `majority`, mọi lần đọc dùng read concern `majority`. [S7] Nếu CSRS mất primary và không bầu được, metadata thành **chỉ đọc**: vẫn đọc ghi dữ liệu trên các shard được, nhưng không di chuyển hay tách chunk. Nếu mọi config server cùng mất, cluster có thể không hoạt động được. [S7]

**mongos.** Bộ định tuyến, là giao diện duy nhất của ứng dụng. Nó cache metadata từ config server và **không có trạng thái bền**. [S6] Lệnh `hello` trên mongos trả `msg: "isdbgrid"` (lab).

**Primary shard của database.** Mỗi database có một shard "chính" chứa các collection **chưa** shard của nó. ◇ Lab: `config.databases` ghi `primary: "shB"` cho database thử.

---

## 3. Shard key và chunk

### 3.1 Định nghĩa

Shard key là một field có index, hoặc nhiều field được phủ bởi một compound index; nó quyết định tài liệu nằm ở shard nào. [S1] Giá trị `1` cho field nghĩa là chia theo khoảng (ranged), `"hashed"` nghĩa là chia theo giá trị băm. [S1]

Chunk là một khoảng dữ liệu có **cận dưới bao gồm, cận trên loại trừ** tính theo shard key. Chunk nhỏ nhất có thể là **một** giá trị shard key duy nhất. [S4] Kích thước range mặc định là 128 MB. [S4]

Vài luật đáng nhớ:

- Index của shard key phải là index tăng dần, compound bắt đầu bằng shard key tăng dần, hoặc hashed. Không được là descending, partial, geospatial, multikey, text hay wildcard. [S10]
- Tài liệu **thiếu** field của shard key được xếp vào cùng khoảng với giá trị null. [S1]
- Giá trị shard key của một tài liệu **sửa được** (trừ khi shard key là `_id`); việc đó có thể chuyển tài liệu sang shard khác. [S1]
- Unique index chỉ được phép khi **toàn bộ shard key là tiền tố của index**. [S10]

### 3.2 Chunk ban đầu

| Tình huống lúc `shardCollection` | Kết quả | Nguồn |
|---|---|---|
| Collection đã có dữ liệu | Một chunk lớn phủ toàn bộ; balancer dời dần các range ra | [S4] |
| Rỗng, ranged | Một chunk rỗng | [S4], lab |
| Rỗng, hashed | Một chunk mỗi shard (từ 8.0) | [S3], lab |

Lab: `{ts: 1}` cho 1 chunk trên một shard; `{_id: "hashed"}` cho 2 chunk, mỗi shard một.

### 3.3 Ba thuộc tính của shard key

![[Database-Mastery/assets/dbm-doc-04-ranged-vs-hashed.svg]]

**Cardinality.** Số giá trị phân biệt quyết định số chunk tối đa, vì mỗi giá trị chỉ nằm trong một chunk tại một thời điểm. Shard theo `continent` có cardinality 7: tối đa 7 chunk, và thêm shard thứ tám không ích gì. [S2]

**Frequency.** Tần suất xuất hiện của từng giá trị. Nếu phần lớn tài liệu chỉ mang một nhóm nhỏ giá trị, các chunk chứa chúng thành nút cổ chai, và khi lớn lên chúng thành chunk không tách được. [S2]

**Monotonicity.** Mọi cluster có một chunk có cận trên là `MaxKey`. Shard key luôn tăng thì **mọi insert mới** đều rơi vào chunk đó; shard chứa nó thành nút cổ chai ghi. [S2]

Tài liệu nhấn mạnh rằng không thuộc tính nào tự nó bảo đảm chia đều; cả ba cùng quyết định. [S2] Và điều thứ tư: shard key phải khớp truy vấn, vì truy vấn không chứa shard key bị gửi tới mọi shard. [S2]

### 3.4 Hashed sharding

Hashed index lưu giá trị băm của **một** field; giá trị băm đó là shard key. Compound shard key được phép có một field `hashed`. [S3]

- **Được:** field đơn điệu như ObjectId hay timestamp được rải đều. [S3]
- **Mất:** hai giá trị gần nhau gần như chắc chắn ở hai chunk khác nhau, nên truy vấn **khoảng** trên field đó thường thành broadcast. So khớp **bằng** vẫn nhắm được một shard. [S3]
- **Bẫy:** hashed index cắt số thực về số nguyên 64-bit trước khi băm: 2,2, 2,3 và 2,9 cho cùng một giá trị lưu. Đừng băm field số thực. [S3]

Mẫu thường dùng: compound `{tenant: 1, _id: "hashed"}`. Tiền tố cho phép nhắm shard theo tenant và đặt zone; phần băm phá tính đơn điệu trong từng tenant. [S3]

---

## 4. Định tuyến truy vấn

### 4.1 Targeted và broadcast

- Bộ lọc chứa shard key hoặc **tiền tố** của compound shard key: mongos tìm chunk và chỉ gửi tới shard chứa nó. Với key `{a, b, c}`, các bộ lọc trên `{a}`, `{a, b}`, `{a, b, c}` đều nhắm được. [S6]
- Thiếu shard key: gửi mọi shard, chờ, rồi gộp. [S6]
- `updateMany` và `deleteMany` là broadcast trừ khi bộ lọc chỉ định đủ shard key. [S6]
- Mỗi tài liệu của `insertMany` nhắm một shard; cả mảng có thể đi nhiều shard. [S6]

Lab (hai collection 80 000 tài liệu, `explain` qua mongos):

| Collection (shard key) | Bộ lọc | Stage | Shard | Tài liệu duyệt |
|---|---|---|---|---|
| `orders_r` (`ts`) | `ts` bằng | `SINGLE_SHARD` | 1 | 1 |
| `orders_r` | khoảng `ts` 50 giây | `SINGLE_SHARD` | 1 | 50 |
| `orders_r` | `_id: 42` | `SHARD_MERGE` | 2 | 2 |
| `orders_r` | `customer: 42` (không index) | `SHARD_MERGE` | 2 | 118 233 |
| `orders_h` (`_id` hashed) | `_id` bằng | `SINGLE_SHARD` | 1 | 1 |
| `orders_h` | khoảng `_id` 10 giá trị | `SHARD_MERGE` | 2 | 10 |
| `orders_h` | `customer: 42`, sort `ts`, limit 3 | `SHARD_MERGE_SORT` | 2 | 80 000 |

Hai dòng đáng dừng lại: tìm theo **`_id`** trên collection shard theo field khác phải hỏi **mọi shard**; và con số 118 233 lớn hơn 80 000 vì có tài liệu mồ côi (mục 6).

### 4.2 Sort, limit, skip, aggregation

- **Sort:** mỗi shard tự sắp, mongos trộn các luồng đã sắp. [S6]
- **Limit:** được đẩy xuống shard, rồi mongos áp lại lần nữa. [S6]
- **Skip:** mongos **không** đẩy skip xuống được. Có `limit` thì shard nhận `limit + skip`. [S6] Trang thứ 1 000 với 20 dòng mỗi trang nghĩa là mỗi shard trả 20 020 tài liệu để mongos bỏ đi 20 000.
- **Aggregation:** pipeline bị tách thành phần chạy trên shard và phần gộp. Phần gộp chạy trên mongos, trên một shard bất kỳ trong số được nhắm (khi có stage ghi đĩa như `$group` kèm `allowDiskUse`), hoặc trên một shard cụ thể (ví dụ `$lookup` tới collection chưa shard). `explain` trả `mergeType` và `splitPipeline`. [S6]

Lab: `$match → $group → $sort → $limit` cho `mergeType: "router"`; `shardsPart` gồm `$match` và `$group`; `mergerPart` bắt đầu bằng `$mergeCursors` rồi một `$group` thứ hai cộng các tổng con. Phép gộp hai tầng này chỉ đúng với các phép tích luỹ kết hợp được (tổng, đếm, min, max).

### 4.3 Bảng định tuyến cũ

mongos chỉ có bản cache. Khi một chunk đổi chủ, mongos nào chưa biết sẽ gửi nhầm chỗ. Mỗi yêu cầu vì thế mang theo version của bảng định tuyến; shard phát hiện version cũ thì từ chối, mongos làm mới bảng từ config server rồi gửi lại, client không thấy gì. ◇ (Cơ chế *shard versioning*; tôi không mở được tài liệu nội bộ tương ứng trong đợt này.)

---

## 5. Balancer và di chuyển range

![[Database-Mastery/assets/dbm-doc-04-di-chuyen-range.svg]]

### 5.1 Khi nào balancer hành động

Balancer là tiến trình nền chạy trên **primary của config server**, theo dõi lượng dữ liệu của từng collection trên từng shard. Một collection được coi là cân bằng khi chênh lệch dữ liệu giữa các shard nhỏ hơn **ba lần** kích thước range; với mặc định 128 MB, cần chênh ít nhất 384 MB mới có migration. [S5]

Cluster chỉ tách chunk khi cần di chuyển, nên chunk có thể lớn hơn `chunkSize` rất nhiều; `chunkSize` thật ra giới hạn lượng dữ liệu tối đa của **một lần di chuyển**. [S5]

### 5.2 Quy trình

Theo tài liệu [S5]:

1. Balancer gửi `moveRange` cho shard nguồn.
2. Nguồn bắt đầu; nó vẫn nhận đọc ghi trên range.
3. Đích dựng các index nó còn thiếu.
4. Đích yêu cầu và sao chép tài liệu của range.
5. Sau tài liệu cuối, đích đồng bộ các thay đổi phát sinh trong lúc di chuyển.
6. Khi đã đồng bộ, nguồn cập nhật vị trí mới của range trong config database. Đọc và ghi trên collection bị **tạm dừng ngắn** ở nguồn trong bước này.
7. Sau khi metadata đã cập nhật và không còn cursor nào mở trên range, nguồn xoá bản của mình. Balancer có thể bắt đầu migration tiếp theo mà không chờ việc xoá.

Giới hạn song song: một shard tham gia tối đa một migration; cluster n shard chạy tối đa ⌊n/2⌋ migration cùng lúc. [S5]

### 5.3 Chi phí

- **Xoá range tốn tài nguyên** và gây áp lực lên cache và I/O; điều chỉnh bằng `rangeDeleterBatchSize` và `rangeDeleterBatchDelayMS` (mặc định 20 ms). Việc xoá có thể đứng lại khi còn đọc hoặc cursor mở trên collection. [S5]
- **Bước cập nhật metadata chặn CRUD** một thời gian ngắn; bảng định tuyến càng lớn, khoảng chặn càng dài. [S5]
- `_secondaryThrottle` không đặt thì migration **không chờ** secondary nhân bản từng tài liệu. [S5] Một đợt cân bằng lớn vì thế có thể làm replica lag tăng.
- Có thể giới hạn bằng **balancing window**. [S5]

### 5.4 Jumbo chunk

Một range không di chuyển được nếu số tài liệu của nó vượt 2 × (kích thước range ÷ kích thước tài liệu trung bình). Balancer có thể tách bớt một range con để lọt giới hạn. [S5] Nhưng chunk chỉ chứa **một giá trị shard key** thì không tách được nữa: đó là nguyên nhân phổ biến nhất của jumbo chunk. [S4]

Lối ra theo tài liệu: `refineCollectionShardKey` để thêm field vào cuối key, hoặc reshard. [S4] `forceJumbo` trên `moveRange` cho phép di chuyển range quá lớn. [S5]

---

## 6. Tài liệu mồ côi

Giữa bước 6 và bước 7 ở trên, bản cũ của range trên shard nguồn vẫn nằm trên đĩa nhưng không còn thuộc shard đó. Đó là **orphan**.

- Truy vấn qua mongos với read concern từ `local` trở lên: shard tự lọc, chỉ trả tài liệu nó **sở hữu** theo bảng chunk. ◇
- Read concern `available` trên sharded collection **có thể trả tài liệu mồ côi**. [P4 trong DOC-03; nhắc lại ở đây theo trang read concern]
- Kết nối thẳng vào một shard (bỏ qua mongos): không có lọc.

Lab sau khi balancer dời 38 233 tài liệu từ shB sang shA:

| Phép đo | Kết quả |
|---|---|
| `count` qua mongos | 80 000 |
| Tổng `estimatedDocumentCount` khi nối thẳng hai shard | 118 233 |
| `$shardedDataDistribution` cho shB | `numOwnedDocuments: 41767`, `numOrphanedDocs: 38233` |
| `totalDocsExamined` của truy vấn quét toàn bộ qua mongos | 118 233 |

Bản cũ vẫn bị **quét** (tốn I/O) rồi mới bị lọc bỏ. Trên node lab, `orphanCleanupDelaySecs` là 3 600 giây, nên chúng nằm đó cả giờ.

---

## 7. Đổi shard key và resharding

- **Refine:** thêm field vào cuối shard key hiện có. [S1] Rẻ: không di chuyển dữ liệu ngay, chỉ cho phép tách chunk mịn hơn về sau.
- **Reshard:** đổi hẳn shard key. [S1] Config server primary làm điều phối; mỗi shard vừa là donor vừa là recipient. [S8]

Yêu cầu và giới hạn của resharding [S8]:

| Hạng mục | Con số |
|---|---|
| Dung lượng trống mỗi shard nhận | ((kích thước lưu trữ collection + kích thước index) × 2) ÷ số shard |
| Tải trước khi bắt đầu | I/O dưới 50%, CPU dưới 80% |
| Thời gian tối thiểu | Luôn ít nhất 5 phút |
| Chặn ghi | Ứng dụng phải chịu được 2 giây bị chặn ghi trên collection |
| Song song | Chỉ một thao tác trong nhóm `reshardCollection`, `moveCollection`, `unshardCollection`, `rewriteCollection` tại một thời điểm |
| Bị cấm trong lúc chạy | `createIndexes`, `dropIndexes`, `collMod`, `drop`, `renameCollection`, `convertToCapped` trên collection đó |

Resharding **tránh được việc dọn range** nên ít gây áp lực hơn một đợt cân bằng lớn; đó là lý do có `sh.shardAndDistributeCollection()` và `forceRedistribution` để "reshard về chính key cũ" khi cần chia lại nhanh, ví dụ sau khi thêm shard. [S5][S8]

---

## 8. Transaction trên nhiều shard

- Transaction chỉ chạm **một** shard có hiệu năng như transaction trên replica set. Chạm nhiều shard thì đắt hơn. [S9]
- Chỉ read concern `snapshot` cho ảnh nhất quán **xuyên** các shard. [S9]
- Bất kể write concern của transaction, việc commit có các phần dùng `{w: "majority", j: true}`. [S9]
- Transaction ghi trên nhiều shard **lỗi và abort** nếu có thao tác chạm shard chứa arbiter. [S9]
- Trong lúc một transaction nhiều shard đang commit, người đọc ngoài với `snapshot`, `linearizable` hoặc trong causally consistent session **chờ** tới khi mọi ghi của nó nhìn thấy được; người đọc với read concern khác không chờ và thấy bản trước transaction. [S9]

Lab cho thấy cơ chế bên dưới. Oplog của **cả hai** shard sau một transaction chạm hai shard:

```
shA  ts (…435, 193)  { applyOps: [1 op], prepare: true }
shA  ts (…435, 195)  { commitTransaction: 1, commitTimestamp: Timestamp(…435, 193) }
shB  ts (…435, 193)  { applyOps: [1 op], prepare: true }
shB  ts (…435, 195)  { commitTransaction: 1, commitTimestamp: Timestamp(…435, 193) }
```

Đây là **two-phase commit**: pha một, mỗi shard ghi bền một entry *prepare*; pha hai, mỗi shard ghi `commitTransaction` với **cùng** `commitTimestamp`. Timestamp chung đó là thứ làm cho đọc `snapshot` xuyên shard thấy hoặc cả hai nửa, hoặc không nửa nào. (Trang tài liệu về transaction trên sharded cluster không dùng từ "two-phase commit"; tên gọi là của tôi dựa trên hình dạng oplog. ◇)

Đo độ trễ, 100 transaction mỗi loại, mỗi cái hai lệnh `updateOne`:

| | p50 | p95 |
|---|---|---|
| Hai tài liệu cùng shard | 5,2 ms | 13,4 ms |
| Hai tài liệu ở hai shard | 21,0 ms | 50,4 ms |

---

## 9. Những vấn đề hóc búa

### 9.1 Shard key đơn điệu: cluster N shard với thông lượng ghi của một shard

**Hiện tượng.** Thêm shard nhưng thông lượng ghi không tăng. Một shard luôn nóng; balancer chạy liên tục.

**Nguyên nhân.** Insert với shard key tăng dần luôn rơi vào chunk có cận trên `MaxKey`. [S2] Lab với `{ts: 1}`: trong lúc nạp 80 000 tài liệu, phân bố (shA, shB) lần lượt là (0, 20 000), (0, 40 000), (2 249, 80 000). Sau đó balancer mất 18 giây dời 38 233 tài liệu sang shA; kết quả là 17 chunk trên shA và 1 chunk trên shB. Mỗi byte được ghi **hai lần** và xoá một lần. Cùng dữ liệu với `{_id: "hashed"}`: (39 638, 40 362) ngay trong lúc nạp, không migration nào.

**Phát hiện.** `$shardedDataDistribution`; `sh.status()`; so sánh số thao tác ghi mỗi shard.

**Xử lý.** Băm field đơn điệu, hoặc đặt trước nó một field không đơn điệu (`{tenant: 1, ts: 1}`): trong mỗi tenant vẫn đơn điệu, nhưng có nhiều "mép phải" rải trên các shard. Giá của băm thuần là mất truy vấn khoảng theo thời gian.

### 9.2 Jumbo chunk: một giá trị, một khối không tách được

**Hiện tượng.** Một shard đầy đĩa trong khi shard khác trống; `sh.status()` có chunk gắn cờ `jumbo`.

**Nguyên nhân.** Cardinality thấp hoặc một giá trị quá phổ biến. Mọi tài liệu cùng giá trị shard key phải ở cùng chunk. [S2][S4]

**Đo (lab).** Collection shard theo `{country: 1}`, 90% tài liệu là `"VN"`, range 1 MB. Kết cục: hai chunk, `[MinKey, "VN")` trên shA và `["VN", MaxKey)` trên shB với `jumbo: true`. Balancer chuyển được phần nhỏ đi rồi dừng; `balancerCollectionStatus` báo đã tuân thủ dù shB giữ 18 000 trên 20 000 tài liệu.

**Xử lý.** `refineCollectionShardKey` thêm field có cardinality cao vào cuối (`{country: 1, _id: 1}`) để chunk tách được. Nếu key gốc sai hẳn thì reshard. Phòng bệnh: kiểm tra phân bố tần suất của ứng viên shard key trên dữ liệu thật trước khi shard; `analyzeShardKey` làm việc này. ◇

### 9.3 Scatter-gather và `_id` không phải khoá toàn cục

**Hiện tượng.** Truy vấn theo `_id` chậm hơn hẳn truy vấn theo shard key; độ trễ đuôi tăng khi thêm shard.

**Nguyên nhân.** `_id` không phải shard key thì mongos không biết tài liệu ở đâu: hỏi mọi shard (lab: `SHARD_MERGE`, 2 shard). Độ trễ của một scatter-gather là độ trễ của shard **chậm nhất**; càng nhiều shard, xác suất dính một shard đang chậm càng cao. Tài liệu nói thẳng loại truy vấn này không co giãn tuyến tính khi thêm shard. [S2]

**Chi tiết ít người biết.** Unique index `_id` được cưỡng chế **trên từng shard**. Nếu `_id` không nằm trong shard key, tính duy nhất toàn cục của nó là trách nhiệm của ứng dụng. ◇ Lab chạm đúng điều này: thông báo lỗi ở 9.4 viết rằng hoặc có orphan, hoặc `_id` của collection không duy nhất toàn cục.

**Xử lý.** Đưa shard key vào mọi truy vấn trên đường nóng, kể cả khi đã có `_id`. Với đường truy cập thứ hai không tránh được, giữ một collection tra cứu nhỏ (khoá phụ → shard key). Scatter-gather vẫn hợp lý cho phân tích trên lượng lớn dữ liệu, nơi chạy song song trên mọi shard là điều mong muốn. [S2]

### 9.4 Orphan: đếm sai, quét thừa, và cập nhật shard key thất bại

**Hiện tượng.** (a) Script vận hành nối thẳng vào shard đếm ra nhiều hơn mongos. (b) Truy vấn quét duyệt nhiều tài liệu hơn tổng số tài liệu. (c) Cập nhật giá trị shard key của một tài liệu lỗi trùng khoá.

**Nguyên nhân.** Bản cũ của range đã di chuyển còn nằm trên shard nguồn tới khi range deleter dọn. Lab cho cả ba: (a) 118 233 so với 80 000; (b) `totalDocsExamined: 118233`; (c) `updateOne` đổi `ts` của tài liệu `_id: 5` sang một giá trị thuộc shard khác trả `DuplicateKeyError`, thông báo nêu rõ lỗi ở bước insert của việc cập nhật shard key và hai khả năng: có orphan của tài liệu này, hoặc `_id` không duy nhất toàn cục. Đổi shard key xuyên shard là xoá ở shard cũ rồi insert ở shard mới; bản orphan cùng `_id` trên shard đích chặn bước insert qua unique index `_id`.

**Hệ thống xử lý đến đâu.** Lọc orphan là tự động cho mọi đọc qua mongos trừ read concern `available`. Dọn dẹp là tự động nhưng trễ có chủ đích (`orphanCleanupDelaySecs`) để các truy vấn đang chạy trên secondary kịp xong. [S5]

**Phát hiện.** `$shardedDataDistribution` (`numOrphanedDocs`, `orphanedSizeBytes`); `config.rangeDeletions`. ◇

**Xử lý.** Không đọc nghiệp vụ bằng kết nối thẳng vào shard; không dùng `available` cho sharded collection. Sau một đợt cân bằng lớn, chờ range deleter xong rồi mới chạy job đổi shard key hàng loạt. Tính cả orphan khi dự phòng đĩa.

### 9.5 Ràng buộc duy nhất chỉ có trong phạm vi shard key

**Hiện tượng.** `createIndex({email: 1}, {unique: true})` trên collection shard theo `customerId` bị từ chối.

**Nguyên nhân.** Mỗi shard chỉ thấy index của mình. Để bảo đảm duy nhất mà không hỏi mọi shard ở mỗi lần ghi, mọi tài liệu có cùng giá trị khoá duy nhất phải rơi vào **cùng một shard**, tức là shard key phải là tiền tố của unique index. [S10] Lab: lỗi mã 67 khi tạo unique index trên field ngoài shard key.

**Xử lý.** Một collection riêng shard theo chính field cần duy nhất (`{_id: email}` hoặc shard key `email`), ghi cùng tài liệu chính trong một transaction; hoặc chọn shard key sao cho ràng buộc quan trọng nhất nằm trong nó. PostgreSQL phân vùng gặp đúng hạn chế này: unique index trên bảng partitioned phải chứa khoá phân vùng. ◇

### 9.6 Transaction nhiều shard: đúng, nhưng đừng để thành đường chính

**Hiện tượng.** Sau khi shard, các transaction vốn chạy tốt trên replica set chậm đi nhiều lần và thỉnh thoảng abort trong lúc balancer chạy.

**Nguyên nhân.** Hai pha, mỗi pha một lần ghi bền trên **mỗi** shard tham gia, cộng một bên điều phối. Lab: p50 từ 5,2 ms lên 21,0 ms. Thêm vào đó, migration cần khoá độc quyền collection ở vài giai đoạn và phải chờ transaction nhả khoá; ngược lại, transaction bắt đầu khi một migration đang chạy mà migration xong trước khi transaction khoá collection thì transaction **lỗi lúc commit**. [S9]

**Xử lý.** Thiết kế shard key để bất biến nghiệp vụ nằm gọn trong một shard (cùng tenant, cùng tài khoản), tức là áp dụng lại ý "bất biến trong một tài liệu" của [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] ở cấp shard. Luôn có vòng retry cho lỗi tạm thời (DOC-06). Không đặt arbiter trong shard.

---

## 10. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Chạy ngày 2026-12-23 trên **MongoDB 9.0.9** (bản conda-forge): `mongod --configsvr` (27030), hai `mongod --shardsvr` (27031 shA, 27032 shB), `mongos` (27040), PyMongo 4.20.3. Kích thước range đặt 1 MB bằng `config.settings`. Mỗi shard chỉ một node nên không có nhân bản thật.

### Lab 1 — Dựng cluster và hai collection

```python
c = MongoClient("mongodb://127.0.0.1:27040")
c.admin.command("addShard", "shA/127.0.0.1:27031"); c.admin.command("addShard", "shB/127.0.0.1:27032")
c.config.settings.update_one({"_id": "chunksize"}, {"$set": {"value": 1}}, upsert=True)
c.admin.command("enableSharding", "shop")
c.admin.command("shardCollection", "shop.orders_r", key={"ts": 1})
c.admin.command("shardCollection", "shop.orders_h", key={"_id": "hashed"})
```

Nạp 80 000 tài liệu khoảng 450 byte vào mỗi collection, `ts` tăng một giây mỗi tài liệu; sau mỗi 20 000 đọc `estimated_document_count()` bằng kết nối thẳng vào từng shard.

### Lab 2 — Xem định tuyến

```python
e = db.command("explain", {"find": "orders_r", "filter": {"_id": 42}}, verbosity="executionStats")
w = e["queryPlanner"]["winningPlan"]
print(w["stage"], [s["shardName"] for s in w["shards"]], e["executionStats"]["totalDocsExamined"])
```

### Lab 3 — Orphan

```python
list(c.admin.aggregate([{"$shardedDataDistribution": {}}, {"$match": {"ns": "shop.orders_r"}}]))
# shB: numOwnedDocuments 41767, numOrphanedDocs 38233
db.orders_r.update_one({"_id": 5, "ts": t5}, {"$set": {"ts": t5 + timedelta(days=400)}})
# DuplicateKeyError: Failed to update document's shard key field …
```

### Lab 4 — Jumbo

```python
c.admin.command("shardCollection", "shop.byc", key={"country": 1})
# nạp 20 000 tài liệu, 90% country = "VN"
for ch in c.config.chunks.find({"uuid": uuid_of("shop.byc")}): print(ch["min"], ch["max"], ch["shard"], ch.get("jumbo"))
```

### Lab 5 — Transaction một shard và hai shard

```python
with c.start_session() as s:
    with s.start_transaction():
        db.orders_h.update_one({"_id": a}, {"$inc": {"cnt": 1}}, session=s)
        db.orders_h.update_one({"_id": b}, {"$inc": {"cnt": 1}}, session=s)
```

Chọn `a`, `b` cùng shard hoặc khác shard bằng cách `explain` từng `_id` trước. Sau đó đọc `local.oplog.rs` trên từng shard, lọc `op: "c"`.

**Chưa chạy:** `reshardCollection` (thời gian tối thiểu 5 phút và tôi ưu tiên các lab khác); mất config server; bảng định tuyến cũ với nhiều mongos; zone sharding. Các mô tả tương ứng dựa trên tài liệu.

---

## 11. Hiểu lầm thường gặp

> [!question]- "Sharding làm mọi truy vấn nhanh hơn"
> Chỉ truy vấn có shard key được lợi. Truy vấn thiếu shard key đi mọi shard và không co giãn khi thêm shard. [S2]

> [!question]- "Băm shard key là giải quyết xong việc chia đều"
> Băm xử lý tính đơn điệu. Nó không tăng cardinality và không giảm tần suất: một giá trị phổ biến vẫn băm về một điểm và thành jumbo chunk.

> [!question]- "Chunk luôn khoảng 128 MB"
> Cluster chỉ tách chunk khi cần di chuyển; chunk có thể lớn hơn nhiều. `chunkSize` giới hạn lượng dữ liệu của một lần di chuyển. [S5]

> [!question]- "Balancer cân theo số chunk"
> Nó theo dõi **lượng dữ liệu** mỗi shard cho từng collection, ngưỡng là ba lần kích thước range. [S5] Lab kết thúc với 17 chunk và 1 chunk mà vẫn được coi là cân bằng.

> [!question]- "`_id` là duy nhất trên toàn cluster"
> Chỉ khi shard key chứa `_id`. Còn không, tính duy nhất được cưỡng chế theo từng shard. ◇

> [!question]- "`updateOne` bắt buộc phải có shard key hoặc `_id`"
> Trang query router còn ghi vậy. [S6] Trên 9.0.9, `updateOne({customer: 42}, …)` không có cả hai vẫn thành công trong lab. Hãy kiểm trên phiên bản bạn dùng.

> [!question]- "Chọn sai shard key thì sửa bằng một lệnh"
> Có lệnh, nhưng resharding viết lại toàn bộ collection, cần dung lượng gấp đôi chia cho số shard, ít nhất 5 phút, và chặn ghi 2 giây. [S8]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Shard key `{tenant: 1, createdAt: 1}`. Truy vấn nào nhắm được shard: (a) `{tenant: 7}`; (b) `{createdAt: hôm nay}`; (c) `{tenant: 7, status: "NEW"}`?
> (a) và (c): cả hai chứa tiền tố `tenant`. (b) thiếu tiền tố nên là scatter-gather.

> [!question]- Câu 2. Shard key `{status: 1}` với 5 giá trị trạng thái. Cluster dùng hiệu quả tối đa bao nhiêu shard?
> Tối đa 5 chunk, mỗi chunk một giá trị, nên không quá 5 shard có dữ liệu. Thực tế còn tệ hơn vì các trạng thái có tần suất rất lệch, và tài liệu đổi trạng thái là đổi shard key, tức là di chuyển giữa các shard.

> [!question]- Câu 3. `find().sort({ts: -1}).skip(100000).limit(20)` qua mongos trên 4 shard: mỗi shard trả bao nhiêu tài liệu?
> Tối đa 100 020 mỗi shard (limit + skip), tổng tới 400 080 để mongos trộn và bỏ 100 000. Dùng phân trang theo khoá (`ts < mốc cuối`) thay cho skip.

> [!question]- Câu 4. Vì sao `totalDocsExamined` có thể lớn hơn số tài liệu của collection?
> Vì tài liệu mồ côi sau migration vẫn nằm trên shard nguồn; chúng bị quét rồi mới bị bộ lọc sở hữu loại ra.

> [!question]- Câu 5. Balancer báo collection đã cân bằng, nhưng một shard giữ 90% dữ liệu. Lý do khả dĩ nhất?
> Jumbo chunk: một giá trị shard key chiếm phần lớn dữ liệu và không tách được, nên không còn gì balancer có thể di chuyển.

> [!question]- Câu 6. Transaction ghi vào hai shard, một shard là P-S-A. Chuyện gì xảy ra?
> Transaction lỗi và abort: arbiter không tham gia được các thao tác dữ liệu mà transaction nhiều shard cần. [S9]

> [!question]- Câu 7. Sau khi thêm shard thứ ba vào cluster 2 TB, cách nào chia lại ít gây áp lực hơn: để balancer tự dời, hay reshard về chính key cũ?
> Reshard với `forceRedistribution` (hoặc `sh.shardAndDistributeCollection`): nó viết collection ở vị trí mới và tránh pha dọn range vốn gây áp lực cache và I/O. Đổi lại cần dung lượng trống theo công thức và cửa sổ chặn ghi 2 giây. [S5][S8]

---

## 13. Checklist thực hành

- [ ] Trước khi shard: đã liệt kê các truy vấn đường nóng và xác nhận shard key (hoặc tiền tố) có trong tất cả.
- [ ] Đã kiểm cardinality, phân bố tần suất và tính đơn điệu của ứng viên shard key trên dữ liệu thật.
- [ ] Mọi ràng buộc duy nhất cần thiết nằm trong phạm vi shard key, hoặc có collection riêng cho nó.
- [ ] Dashboard có phân bố dữ liệu và số thao tác theo shard; cảnh báo khi một shard lệch.
- [ ] Theo dõi `numOrphanedDocs` và có cửa sổ balancer ngoài giờ cao điểm.
- [ ] Không có đường đọc nghiệp vụ nối thẳng vào shard; không dùng read concern `available` cho sharded collection.
- [ ] Không phân trang bằng `skip` lớn qua mongos.
- [ ] Transaction được thiết kế để nằm trong một shard; có retry cho lỗi tạm thời; không có arbiter trong shard.
- [ ] Config server là replica set ba node dữ liệu, được sao lưu và giám sát như dữ liệu quan trọng nhất.
- [ ] Có số đo dung lượng trống đủ cho một lần reshard nếu phải làm.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]] · [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]] · các bài tiếp theo theo mã: DOC-05 Index và aggregation, DOC-06 Transaction.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Định nghĩa shard key; `1` và `"hashed"`; sửa giá trị shard key; refine và reshard; tài liệu thiếu field xếp với null | S1 |
| Cardinality, frequency, monotonicity và cơ chế của từng cái; scatter-gather không co giãn tuyến tính; ngoại lệ cho phân tích | S2 |
| Hashed index một field; compound hashed; rải đều field đơn điệu; truy vấn khoảng thành broadcast; cắt số thực; một chunk mỗi shard từ 8.0 | S3 |
| Chunk `[min, max)`; 128 MB; chunk ban đầu; jumbo do một giá trị; đánh đổi kích thước range | S4 |
| Balancer trên primary CSRS, theo lượng dữ liệu, ngưỡng 3× (384 MB); bảy bước di chuyển; giới hạn song song; `_secondaryThrottle`; chi phí xoá range; giới hạn số tài liệu của range; `forceJumbo`; chunk lớn hơn `chunkSize`; resharding tránh dọn range | S5 |
| mongos cache metadata, không trạng thái bền; targeted và broadcast; sort, limit, skip; tách pipeline và `mergeType`; `isdbgrid` | S6 |
| Nội dung database `config`; hạn chế CSRS; config shard 8.0; đọc ghi `majority`; hành vi khi mất primary | S7 |
| Công thức dung lượng, 50%/80%, 5 phút, 2 giây, các lệnh bị cấm, `forceRedistribution`, điều phối viên | S8 |
| Transaction một shard và nhiều shard; `snapshot` xuyên shard; phần commit dùng majority; arbiter; tương tác với migration; người đọc ngoài lúc commit | S9 |
| Hạn chế của index shard key; unique index cần shard key làm tiền tố | S10 |
| 9.0 GA, 9.0.10, thay đổi sharding trong 9.0 | S11 |
| Phân bố lúc nạp, 18 giây, 17 và 1 chunk, bảng `explain`, 118 233, `numOrphanedDocs`, lỗi trùng khoá khi đổi shard key, chunk jumbo, lỗi 67, `updateOne` không shard key, hình dạng oplog của transaction hai shard, độ trễ p50/p95, `orphanCleanupDelaySecs` 3600, `mergeType: router` | Tôi chạy trực tiếp trên MongoDB 9.0.9 ngày 2026-12-23 |
| ◇ Primary shard; shard versioning và làm mới bảng định tuyến; shard lọc orphan theo quyền sở hữu; `_id` chỉ duy nhất theo shard; `analyzeShardKey`; `config.rangeDeletions`; tên gọi two-phase commit; so sánh với PostgreSQL partitioning | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **S1** — MongoDB Manual, *Shard Keys*: https://www.mongodb.com/docs/manual/core/sharding-shard-key/
- **S2** — MongoDB Manual, *Choose a Shard Key*: https://www.mongodb.com/docs/manual/core/sharding-choose-a-shard-key/
- **S3** — MongoDB Manual, *Hashed Sharding*: https://www.mongodb.com/docs/manual/core/hashed-sharding/
- **S4** — MongoDB Manual, *Data Partitioning with Chunks*: https://www.mongodb.com/docs/manual/core/sharding-data-partitioning/
- **S5** — MongoDB Manual, *Sharded Cluster Balancer*: https://www.mongodb.com/docs/manual/core/sharding-balancer-administration/
- **S6** — MongoDB Manual, *mongos (Query Router)*: https://www.mongodb.com/docs/manual/core/sharded-cluster-query-router/
- **S7** — MongoDB Manual, *Config Servers*: https://www.mongodb.com/docs/manual/core/sharded-cluster-config-servers/
- **S8** — MongoDB Manual, *Reshard a Collection*: https://www.mongodb.com/docs/manual/core/sharding-reshard-a-collection/
- **S9** — MongoDB Manual, *Transactions on Sharded Clusters* (Production Considerations): https://www.mongodb.com/docs/manual/core/transactions-sharded-clusters/
- **S10** — MongoDB Manual, *MongoDB Limits and Thresholds*: https://www.mongodb.com/docs/manual/reference/limits/
- **S11** — MongoDB Manual, *Release Notes for MongoDB 9.0*: https://www.mongodb.com/docs/manual/release-notes/9.0/
- Read concern `available` trả tài liệu mồ côi: MongoDB Manual, *Read Concern*: https://www.mongodb.com/docs/manual/reference/read-concern/

> Lưu ý trung thực: (1) Ba chỗ tài liệu và thực nghiệm (hoặc hai trang tài liệu) không khớp: trang data partitioning ghi hashed tạo 2 chunk mỗi shard, trang hashed sharding ghi 1 chunk mỗi shard từ 8.0, lab cho 1; trang query router ghi `updateOne` phải có shard key hoặc `_id`, lab 9.0.9 cho thấy không bắt buộc; tôi nhớ `orphanCleanupDelaySecs` từng là 900 nhưng node lab trả 3 600 và trang balancer không nêu con số. (2) Lab dùng range 1 MB và shard một node; hành vi cân bằng trên dữ liệu thật với range 128 MB chậm và thô hơn nhiều. (3) Tôi không mở được tài liệu nội bộ về sharding trong mã nguồn; các mục về versioning và lọc orphan đánh dấu ◇. (4) Tên "two-phase commit" được suy ra từ các entry `prepare` và `commitTransaction` quan sát trong oplog, trang tài liệu tôi đọc không dùng từ đó. (5) Số đo độ trễ transaction lấy trên một máy, mọi tiến trình chung CPU và đĩa; tỷ lệ mới đáng tin.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|DOC-03 MongoDB: replica set]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|DOC-05 MongoDB: index và aggregation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]] · [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03 Phân tán: token ring, tunable consistency và ba cơ chế sửa replica]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
