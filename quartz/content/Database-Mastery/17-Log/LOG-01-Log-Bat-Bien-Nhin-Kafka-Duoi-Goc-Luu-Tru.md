---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, log, kafka, storage, compaction, retention, replication, learning]
aliases: [Kafka storage internals, Log bất biến, Log compaction, Kafka segment và index]
---

# LOG-01 — Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ

> **Bài này dành cho ai?** Bạn đã viết producer/consumer và hiểu partition, offset. Bài này nhìn Kafka như một **storage engine**: dữ liệu nằm thành file nào, tìm một offset ra sao, cái gì bị xoá, và một bản ghi "đã được xác nhận" còn có thể mất theo đường nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Log và event store. Partition, offset, consumer group đã có ở [[Microservices-Patterns/Kafka-Partition-and-Offset-Internals]] và [[Microservices-Patterns/Kafka-Configuration-Deep-Dive]] nên không lặp lại.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một fetch ở offset bất kỳ tốn bao nhiêu phép đọc, khi index không ghi mọi offset?
> 2. Compaction giữ gì, bỏ gì, và vì sao sau khi compact vẫn còn nhiều bản ghi cùng key?
> 3. Tombstone sống bao lâu, và consumer chậm hơn mức đó thì thấy gì?
> 4. Kafka không `fsync` mỗi lần ghi, vậy độ bền đến từ đâu và thủng ở đâu?
> 5. Vì sao cắt log theo high watermark từng làm mất dữ liệu?
> 6. Khi nào log làm "nguồn sự thật" được, khi nào không?

> [!summary] TL;DR
> 1. Mỗi partition là một chuỗi **segment**; chỉ segment cuối (active) được ghi thêm.
> 2. Mỗi segment kèm **index thưa** (mặc định cứ khoảng 4 KiB dữ liệu một entry): tìm nhị phân rồi quét đoạn ngắn.
> 3. Đơn vị ghi là **record batch** có CRC, producer id, sequence, leader epoch; recovery quét lại và cắt đuôi hỏng.
> 4. `cleanup.policy=delete` bỏ **cả segment**; `compact` viết lại segment, giữ bản mới nhất theo key, **không đổi offset**.
> 5. Compaction là **tối thiểu hoá muộn**, không phải ràng buộc duy nhất theo key.
> 6. Độ bền dựa trên **nhân bản** (`acks=all` + `min.insync.replicas` + ISR/ELR), không dựa trên `fsync`; mặc định `min.insync.replicas=1` là lỏng.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Bản mới nhất tìm thấy là **Apache Kafka 4.4.0**, phát hành 2026-10-22 ([announcement](https://kafka.apache.org/blog/2026/10/22/apache-kafka-4.4.0-release-announcement/)). Mã nguồn trích trong bài là nhánh `4.4`; các trang tài liệu trích ở đường dẫn `/43/` (và `/44/` cho ELR). Mặc định cấu hình lấy từ trang 4.3, đối chiếu thêm hằng số trong `LogConfig` 4.4.

---

## 0. Ẩn dụ: sổ nhật ký đóng thành tập

Một sổ cái viết bằng bút mực: chỉ viết tiếp vào trang cuối, không tẩy. Đầy một tập thì đóng tập đó lại, mở tập mới. Bìa mỗi tập ghi số dòng đầu tiên (tên file). Trong tập có vài thẻ đánh dấu "dòng 236 bắt đầu ở trang 12" (index thưa). Dọn kho có hai cách: **huỷ cả tập cũ** (delete), hoặc **chép lại tập cũ, chỉ giữ dòng mới nhất của mỗi hồ sơ, giữ nguyên số dòng** (compact).

---

## 1. Trên đĩa có gì

Thư mục của một partition (ví dụ `orders-0/`) chứa nhiều bộ file, tên file là **base offset** 20 chữ số. Các hậu tố khai báo trong [LogFileUtils](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogFileUtils.java):

| File | Nội dung |
|---|---|
| `.log` | Các record batch nối tiếp nhau |
| `.index` | offset → vị trí byte trong `.log` |
| `.timeindex` | timestamp → offset |
| `.txnindex` | thông tin transaction bị abort |
| `.snapshot` | ảnh trạng thái producer (cho idempotence/transaction) |
| `.cleaned`, `.swap` | file tạm của compaction |
| `.deleted` | file chờ xoá |

### 1.1 Record batch: đơn vị thật sự được ghi

Theo [đặc tả message format](https://kafka.apache.org/43/implementation/message-format/), header của batch gồm: `baseOffset` (8 byte), `batchLength` (4), `partitionLeaderEpoch` (4), `magic` (1, hiện là 2), `crc` (4, CRC-32C), `attributes` (2), `lastOffsetDelta` (4), `baseTimestamp` (8), `maxTimestamp` (8), `producerId` (8), `producerEpoch` (2), `baseSequence` (4), `recordsCount` (4). Cộng các trường lại được **61 byte header** (phép tính của tôi từ bảng kiểu dữ liệu), sau đó là các record.

Bit trong `attributes`: 0–2 codec nén, 3 loại timestamp, 4 transactional, 5 control batch, 6 "có delete horizon" [(message format)](https://kafka.apache.org/43/implementation/message-format/).

Record bên trong dùng **varint** và lưu `offsetDelta`, `timestampDelta` so với header. Hệ quả:

- Batch càng nhiều record thì chi phí header chia càng nhỏ; một batch một record trả nguyên 61 byte cho một bản ghi.
- Nén áp trên cả khối record của batch, nên batch lớn nén tốt hơn (liên hệ: [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu]]).
- Offset là thuộc tính được **lưu**, không phải vị trí vật lý. Nhờ vậy compaction bỏ record mà offset còn lại không đổi.

### 1.2 Index thưa

![[Database-Mastery/assets/dbm-log-01-segment-sparse-index.svg]]

- `.index`: mỗi entry **8 byte** (offset tương đối so với base offset, và vị trí byte) ([OffsetIndex](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/OffsetIndex.java)).
- `.timeindex`: mỗi entry **12 byte** (timestamp 8 byte, offset tương đối 4 byte), timestamp trong file tăng đơn điệu; file không có checksum và được dựng lại sau crash ([TimeIndex](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/TimeIndex.java)).
- Lúc append, broker chỉ thêm entry khi đã tích luỹ quá `index.interval.bytes` kể từ entry trước ([LogSegment](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogSegment.java)); mặc định **4096** ([topic configs](https://kafka.apache.org/43/configuration/topic-configs/)).

Segment **cuộn** (đóng và mở mới) khi một trong các điều kiện đúng ([LogSegment.shouldRoll](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogSegment.java)): sắp vượt `segment.bytes` (mặc định 1 GiB); đã quá `segment.ms` (7 ngày, trừ jitter); offset index hoặc time index đầy (`segment.index.bytes` mặc định 10 MiB); hoặc offset tương đối không còn vừa 4 byte.

Ước tính (tính toán của tôi): segment 1 GiB với một entry mỗi 4 KiB có khoảng 262 nghìn entry, tức `.index` cỡ 2 MiB và `.timeindex` cỡ 3 MiB.

### 1.3 Tìm nhị phân "thân thiện page cache"

Tìm nhị phân ngây thơ trên file mmap chạm các trang rải rác, có trang đã lâu không dùng và phải đọc đĩa. [AbstractIndex](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/AbstractIndex.java) chia index thành vùng "warm" 8192 byte cuối và phần còn lại: target nằm trong vùng warm thì chỉ tìm ở đó. Consumer và follower đang theo kịp hầu hết rơi vào nhánh này, nên các trang cần đọc luôn nóng.

So với [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|B+tree]]: index thưa này không hỗ trợ chèn giữa, nhưng vì key (offset) chỉ tăng nên không cần split, ghi index gần như miễn phí.

---

## 2. Ghi và đọc: log giao việc cho hệ điều hành

Kafka ghi vào page cache của kernel và không yêu cầu đẩy xuống đĩa ngay; thiết kế dựa trên việc ghi tuần tự nhanh hơn ghi ngẫu nhiên nhiều bậc ([design](https://kafka.apache.org/43/design/design/)). `flush.messages` và `flush.ms` mặc định là giá trị cực lớn (coi như không đặt), và tài liệu khuyên dựa vào nhân bản hơn là ép `fsync` ([topic configs](https://kafka.apache.org/43/configuration/topic-configs/)). Đường đọc dùng zero-copy, xem [[Microservices-Patterns/Kafka-Partition-and-Offset-Internals]]; nền tảng `fsync` và page cache ở [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]].

So với [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|WAL của PostgreSQL]]:

| | WAL PostgreSQL | Log Kafka |
|---|---|---|
| Vai trò | Bảo vệ heap/index; dữ liệu thật ở trang | **Log chính là dữ liệu** |
| Bền lúc commit | Mặc định chờ flush WAL ([wal_level và synchronous_commit](https://www.postgresql.org/docs/18/runtime-config-wal.html)) | Mặc định không chờ flush; chờ replica trong ISR |
| Cắt bớt | Sau checkpoint | Theo retention/compaction, do cấu hình nghiệp vụ |

### 2.1 Recovery sau crash

Broker tắt sạch thì bỏ qua recovery. Nếu không, mọi segment từ **recovery point** trở đi được quét lại: kiểm tra từng batch, dựng lại offset/time index, cập nhật leader epoch cache và trạng thái producer; gặp batch hỏng thì cắt tại byte hợp lệ cuối cùng và bỏ các segment sau đó ([LogLoader](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogLoader.java), [LogSegment.recover](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogSegment.java)). CRC phát hiện ghi dở; nó **không** lấy lại được phần chưa từng xuống đĩa. Phần đó phải lấy từ replica khác.

---

## 3. Retention: xoá theo segment, không theo bản ghi

Với `cleanup.policy=delete` (mặc định), ngưỡng là `retention.ms` (7 ngày) và `retention.bytes` (-1, không giới hạn, tính theo **partition**) ([topic configs](https://kafka.apache.org/43/configuration/topic-configs/)). Ba chi tiết đọc từ [UnifiedLog](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/UnifiedLog.java):

1. Đơn vị xoá là segment. Theo thời gian, điều kiện là `now - largestTimestamp(segment) > retention.ms`: một bản ghi cũ còn đó chừng nào segment còn một bản ghi mới hơn.
2. Segment chỉ bị xoá khi **high watermark đã vượt** nó, và xét từ cũ nhất, dừng ở segment đầu tiên không đạt.
3. Segment chứa timestamp **ở tương lai** không đủ điều kiện xoá theo thời gian; broker ghi cảnh báo.

Hệ quả cho dữ liệu phải xoá đúng hạn: thời gian tồn tại thực tế xấp xỉ `retention.ms` **cộng** thời gian một segment còn mở (tối đa `segment.ms`) cộng chu kỳ kiểm tra. Topic lưu lượng thấp mà cần xoá sau 1 ngày thì `segment.ms` phải nhỏ tương ứng.

---

## 4. Compaction: log thành bảng

`cleanup.policy=compact` (kết hợp được thành `delete,compact`). Cam kết theo [design](https://kafka.apache.org/43/design/design/): giá trị cuối của mỗi key luôn được giữ; offset không đổi và thứ tự giữ nguyên; record có key và value `null` là **tombstone**, xoá các bản trước đó và được giữ `delete.retention.ms` (24 giờ).

![[Database-Mastery/assets/dbm-log-01-compaction.svg]]

### 4.1 Thuật toán

Log chia làm **tail** (đã clean) và **head** (bẩn). Mỗi lượt:

1. **Chọn log.** Cleaner tính tỉ lệ byte bẩn; chỉ xét log vượt `min.cleanable.dirty.ratio` (0.5) hoặc đã đến hạn `max.compaction.lag.ms`, rồi chọn log bẩn nhất ([LogCleanerManager](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleanerManager.java)).
2. **Chặn trên.** Không clean quá giá trị nhỏ nhất của: last stable offset, base offset của **active segment**, và segment còn trong `min.compaction.lag.ms` (cùng nguồn).
3. **Dựng offset map.** Quét đoạn bẩn, ghi `hash(key) → offset cuối` vào một bảng băm trong bộ nhớ, không lưu key ([Cleaner](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/Cleaner.java), [SkimpyOffsetMap](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/SkimpyOffsetMap.java)).
4. **Viết lại.** Gom các segment thành nhóm, chép record cần giữ sang file `.cleaned`, `flush`, rồi **swap** thay segment cũ ([Cleaner](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/Cleaner.java)).

Quy tắc giữ một record (hàm `shouldRetainRecord`, cùng file): offset lớn hơn phạm vi của map thì giữ; không có key thì bỏ; còn lại giữ nếu nó là bản mới nhất của key **và** (có value, hoặc là tombstone chưa quá delete horizon).

**Delete horizon** được đóng vào batch: lần đầu cleaner gặp batch có tombstone, nó đặt `deleteHorizon = currentTime + delete.retention.ms` ([MemoryRecords](https://raw.githubusercontent.com/apache/kafka/4.4/clients/src/main/java/org/apache/kafka/common/record/internal/MemoryRecords.java)), ghi vào `baseTimestamp` và bật bit 6 ([message format](https://kafka.apache.org/43/implementation/message-format/)). Đồng hồ 24 giờ tính từ **lúc được clean**, không phải lúc producer gửi.

Sau compaction, header batch vẫn giữ offset và sequence đầu/cuối của batch gốc để phục hồi trạng thái producer; batch có thể rỗng ([message format](https://kafka.apache.org/43/implementation/message-format/)).

### 4.2 Giới hạn bộ nhớ của offset map

Mặc định cleaner có **1 thread**, `dedupe.buffer.size` 128 MiB, load factor 0.9, băm MD5 ([CleanerConfig](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/CleanerConfig.java)). Mỗi entry tốn `16 + 8 = 24` byte ([SkimpyOffsetMap](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/SkimpyOffsetMap.java)). Tính ra: 134 217 728 / 24 ≈ 5,59 triệu slot, dùng được khoảng **5,03 triệu key khác nhau mỗi lượt**. Đoạn bẩn có nhiều key hơn thì một lượt chỉ clean được một phần, phải chạy nhiều lượt.

---

## 5. Nhân bản và cái gì gọi là "đã ghi"

Ghi được coi là **committed** khi mọi replica trong ISR đã có; consumer chỉ thấy tới mức đó (high watermark); `acks=all` cần ISR đạt `min.insync.replicas` ([design](https://kafka.apache.org/43/design/design/)). Mặc định `min.insync.replicas` là **1** ([topic configs](https://kafka.apache.org/43/configuration/topic-configs/)).

**ELR** (KIP-966, mặc định bật cho cluster mới từ 4.1): high watermark không tiến khi ISR nhỏ hơn `min.insync.replicas`, và controller nhớ các replica ngoài ISR nhưng vẫn an toàn để bầu. Thứ tự bầu: ISR, rồi ELR, rồi leader cuối cùng đã biết nếu nó không bị fence ([ELR](https://kafka.apache.org/44/operations/eligible-leader-replicas/)). `unclean.leader.election.enable` mặc định `false`; bật lên là đổi nhất quán lấy sẵn sàng ([design](https://kafka.apache.org/43/design/design/), [LogConfig](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogConfig.java)).

---

## 6. Tiered storage

Segment đã đóng có thể chuyển ra kho ngoài (object storage); broker giữ phần nóng theo `local.retention.ms`. Broker phải bật `remote.log.storage.system.enable=true`, rồi bật theo topic bằng `remote.storage.enable=true` (mặc định `false`); Kafka không kèm sẵn `RemoteStorageManager` cho môi trường thật, và **không hỗ trợ compacted topic** ([tiered storage](https://kafka.apache.org/43/operations/tiered-storage/)). Vậy "giữ lịch sử vô hạn rẻ" áp dụng cho topic `delete`, không cho topic `compact`.

---

## 7. Những vấn đề hóc búa

### 7.1 "Đã ack mà vẫn mất"

**Hiện tượng.** Producer nhận thành công, sau sự cố bản ghi biến mất.

**Cơ chế.** Dữ liệu nằm trong page cache, chưa chắc đã trên đĩa. `acks=1` chỉ cần leader. `acks=all` cần "toàn bộ ISR", nhưng nếu ISR co còn một mình leader và `min.insync.replicas=1`, "toàn bộ" là một. Mất điện đồng thời nhiều broker hoặc unclean election làm phần còn lại thủng.

**Cách hệ thống xử lý, giới hạn.** `min.insync.replicas=2` với RF=3 buộc có hai bản; ELR thêm ràng buộc high watermark. Giới hạn: replica tương quan lỗi (cùng rack, cùng nguồn điện) vẫn mất phần chưa flush; bản ghi bị từ chối (`NotEnoughReplicas`) phải được ứng dụng retry.

**Đo.** `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `IsrShrinksPerSec`, `UncleanLeaderElectionsPerSec`, `OfflinePartitionsCount` ([monitoring](https://kafka.apache.org/43/operations/monitoring/)).

**Thực tế.** RF=3, `min.insync.replicas=2`, `acks=all`, idempotent producer, `unclean.leader.election.enable=false`, rải replica khác rack.

### 7.2 Cắt log sai sau khi restart

**Hiện tượng.** Hai replica cùng partition có nội dung khác nhau, hoặc bản ghi đã committed biến mất sau hai lần lỗi liên tiếp.

**Cơ chế.** High watermark truyền tới follower **chậm một nhịp**. Follower restart, cắt log về high watermark cũ của mình, xoá một bản ghi mà thực ra đã committed; nếu leader chết ngay sau đó, follower lên thay và bản ghi mất hẳn ([KIP-101](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/67634337/KIP-101+-+Alter+Replication+Protocol+to+use+Leader+Epoch+rather+than+High+Watermark+for+Truncation)).

**Xử lý.** Mỗi batch mang `partitionLeaderEpoch`; replica giữ bảng epoch → start offset. Follower hỏi leader offset kết thúc của epoch cuối mà nó biết rồi mới cắt ([KIP-101](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/67634337/KIP-101+-+Alter+Replication+Protocol+to+use+Leader+Epoch+rather+than+High+Watermark+for+Truncation)). KIP ghi rõ cách này không che được cluster bật unclean election.

![[Database-Mastery/assets/dbm-log-01-leader-epoch.svg]]

Đây cùng một bài toán với timeline của PostgreSQL và term của Raft: **vị trí trong log chưa đủ định danh, cần thêm "ai viết nó, ở nhiệm kỳ nào"**. Xem [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]].

### 7.3 Compaction không phải ràng buộc UNIQUE

**Hiện tượng.** Topic đã bật compact mà đọc lại vẫn thấy nhiều giá trị cho một key.

**Cơ chế.** Active segment không bao giờ được clean; phải vượt dirty ratio 0.5; `max.compaction.lag.ms` mặc định vô hạn; cleaner một thread phải xếp hàng nhiều partition. Tài liệu cũng nói chặn trên của max lag không phải cam kết cứng ([design](https://kafka.apache.org/43/design/design/)).

**Đo.** `max-compaction-delay-secs`, `max-dirty-percent`, `uncleanable-partitions-count`, `uncleanable-bytes` (tên gauge đọc trong [LogCleaner](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleaner.java) và [LogCleanerManager](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleanerManager.java)).

**Thực tế.** Consumer **luôn** phải áp dụng theo thứ tự và để bản sau đè bản trước. Cần compact nhanh thì giảm `segment.ms`, giảm dirty ratio, đặt `max.compaction.lag.ms`, tăng `log.cleaner.threads`; đánh đổi bằng I/O viết lại (write amplification, như compaction của LSM ở [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]]).

### 7.4 Consumer chậm và delete bị "nuốt"

**Hiện tượng.** Bảng dựng từ topic compact còn giữ hàng đã bị xoá ở nguồn.

**Cơ chế.** Consumer đã đọc giá trị của key `b`, rồi dừng lâu. Trong lúc đó tombstone được ghi, được clean, và qua delete horizon nên bị bỏ hẳn. Khi consumer quay lại, trong log không còn gì nói `b` đã bị xoá. Cả consumer đọc từ đầu mà kéo dài quá horizon cũng có thể đọc giá trị cũ ở đoạn đầu rồi không gặp tombstone (suy ra từ quy tắc ở mục 4.1).

**Giới hạn.** Kafka không biết consumer nào còn cần tombstone.

**Thực tế.** Đặt `delete.retention.ms` lớn hơn thời gian ngừng tối đa chấp nhận được, cảnh báo consumer lag theo **thời gian**, và khi lag vượt ngưỡng thì xoá bảng đích dựng lại từ offset 0.

### 7.5 Một transaction treo chặn cả đọc lẫn dọn

**Hiện tượng.** Consumer `read_committed` đứng yên dù producer khác vẫn ghi; topic compact phình ra.

**Cơ chế.** `read_committed` chỉ trả bản ghi của transaction đã commit và bản ghi không transaction; mặc định `read_uncommitted` trả cả bản ghi abort ([design](https://kafka.apache.org/43/design/design/)). Giới hạn đó là **last stable offset** (LSO): offset của bản ghi đầu tiên thuộc transaction còn mở sớm nhất, hoặc bằng high watermark khi không còn transaction mở ([KafkaConsumer](https://raw.githubusercontent.com/apache/kafka/4.4.0/clients/src/main/java/org/apache/kafka/clients/consumer/KafkaConsumer.java)); cleaner cũng không vượt LSO ([LogCleanerManager](https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleanerManager.java)).

**Đo, xử lý.** So LSO với high watermark (lag của consumer `read_committed` tăng trong khi log end vẫn tiến); tìm producer treo, để transaction timeout abort nó. Giữ transaction ngắn. `kafka-transactions.sh` có `find-hanging`, `describe-producers` và `abort` để tìm và huỷ transaction treo ([TransactionsCommand](https://raw.githubusercontent.com/apache/kafka/4.4.0/tools/src/main/java/org/apache/kafka/tools/TransactionsCommand.java); chưa chạy).

### 7.6 Log làm "nguồn sự thật" thiếu gì

Một log cho thứ tự **trong một partition** và đọc lại được. Nó không cho: truy vấn theo giá trị, ràng buộc duy nhất, kiểm tra điều kiện trước khi ghi ("chỉ ghi nếu trạng thái đang là X"), thứ tự giữa các partition. Vì vậy thường có một trong hai cách: (a) database giữ quyết định, log phát tán qua [[Microservices-Patterns/Transactional-Outbox|outbox]] hoặc [[Microservices-Patterns/Debezium-CDC-Deep-Dive|CDC]]; (b) một thành phần đơn luồng theo key kiểm tra điều kiện rồi mới ghi. LOG-02 đi tiếp ở hướng event store.

Muốn log là bản ghi gốc thì phải chốt: retention đủ dài hoặc compact, schema tiến hoá được cho bản ghi nhiều năm tuổi, cách xoá dữ liệu cá nhân (tombstone chỉ xoá **sau** khi compact, và chỉ với topic compact), và bản sao ngoài cluster, vì nhân bản sao chép trung thành cả thao tác xoá nhầm topic.

---

## 8. Phòng thí nghiệm

### 8.1 Lab mô phỏng (đã chạy)

> [!info] Đây là mô phỏng bằng Python, không phải Kafka
> Chạy ngày 2026-12-24 trên Python 3.13.18. Sandbox không tải được bản phân phối Kafka (`downloads.apache.org` và Maven Central bị chặn). Mã mô phỏng lại quy tắc đọc từ source 4.4; nó kiểm tra **logic**, không đo hiệu năng.

```python
import bisect, random, hashlib
random.seed(7)
INTERVAL = 4096
log, index, pos, since, off = [], [], 0, 0, 0
for i in range(50000):                      # mỗi vòng là một batch
    n = random.randint(1, 20); size = 61 + n * random.randint(80, 160); last = off + n - 1
    if since > INTERVAL:                    # entry thưa
        index.append((last, pos)); since = 0
    log.append((off, last, pos, size)); pos += size; since += size; off += n

starts = [b[2] for b in log]
def find(target):
    keys = [o for o, _ in index]
    i = bisect.bisect_right(keys, target) - 1
    p = index[i][1] if i >= 0 else 0
    j = bisect.bisect_left(starts, p); scanned = 0
    while log[j][1] < target:
        scanned += 1; j += 1
    assert log[j][0] <= target <= log[j][1]
    return scanned

def compact(recs, dirty_from, active_from, now, delete_retention, horizon):
    m = {}
    for o, k, v in recs:
        if dirty_from <= o < active_from: m[k] = o
    latest = max(m.values()) if m else -1
    out = []
    for o, k, v in recs:
        if o > latest: out.append((o, k, v)); continue
        if o < m.get(k, -1): continue
        if v is None and now >= horizon.setdefault(o, now + delete_retention): continue
        out.append((o, k, v))
    return out
```

Kết quả quan sát:

- 50 000 batch, 524 235 record, log 66 017 248 byte; index 13 325 entry = 106 600 byte, bằng **0,161%** kích thước log.
- 2000 lần tra ngẫu nhiên: trung bình quét **2,35 batch** sau khi nhảy theo index, tối đa 8; trung bình 2739 byte, tối đa 6979.
- Compaction trên 9 record (active từ offset 7): lượt 1 còn offset 4, 5, 6, 7, 8 (off 5 còn vì bản mới của `a` ở active); lượt 2 (active rỗng, `now=50`) còn 4, 6, 7, 8; lượt 3 (`now=150`, retention 100) tombstone ở offset 4 biến mất, còn 6, 7, 8.

### 8.2 Lab trên Kafka thật (chưa chạy, kết quả là kỳ vọng theo tài liệu và source)

```bash
# topic compact, cuộn nhanh để thấy cleaner làm việc (chỉ dùng cho lab)
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic orders-state \
  --partitions 1 --replication-factor 1 \
  --config cleanup.policy=compact --config segment.ms=10000 \
  --config min.cleanable.dirty.ratio=0.01

bin/kafka-console-producer.sh --bootstrap-server localhost:9092 --topic orders-state \
  --reader-property parse.key=true --reader-property key.separator=:

bin/kafka-dump-log.sh --files /tmp/kraft-combined-logs/orders-state-0/00000000000000000000.log \
  --print-data-log
bin/kafka-dump-log.sh --files /tmp/kraft-combined-logs/orders-state-0/00000000000000000000.index
```

Tuỳ chọn `--files`, `--print-data-log`, `--verify-index-only`, `--index-sanity-check` có trong [DumpLogSegments](https://raw.githubusercontent.com/apache/kafka/4.4/tools/src/main/java/org/apache/kafka/tools/DumpLogSegments.java). `/tmp/kraft-combined-logs` là `log.dirs` trong [server.properties](https://raw.githubusercontent.com/apache/kafka/4.4.0/config/server.properties) của 4.4. Ở 4.4, `--property` của console producer đã deprecated, thay bằng `--reader-property` ([ConsoleProducer](https://raw.githubusercontent.com/apache/kafka/4.4.0/tools/src/main/java/org/apache/kafka/tools/ConsoleProducer.java)); bản cũ hơn có thể chỉ có `--property`. Kỳ vọng: sau khi segment cũ đóng (cần gửi thêm bản ghi sau `segment.ms` để cuộn) và cleaner chạy, dump thấy offset bị hổng nhưng tăng dần.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Offset liên tục, đếm được số bản ghi bằng end − start"
> Sai với topic compact (có lỗ) và topic transaction (control record chiếm offset).

> [!question]- "Retention 7 ngày nghĩa là bản ghi bị xoá đúng sau 7 ngày"
> Xoá theo segment, tính theo timestamp lớn nhất của segment.

> [!question]- "Kafka ghi xuống đĩa rồi mới ack"
> Không theo mặc định. Độ bền đến từ nhân bản.

> [!question]- "Compact là database key-value"
> Không tra được theo key: muốn đọc giá trị của một key, consumer phải tự dựng bảng.

> [!question]- "`acks=all` là đủ"
> "All" là các replica **đang trong ISR**. Phải kèm `min.insync.replicas`.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao index thưa không làm fetch chậm đáng kể?
> Phần quét tuần tự bị chặn bởi khoảng cách giữa hai entry (khoảng 4 KiB cộng một batch) và đọc tuần tự từ page cache rất rẻ.

> [!question]- Câu 2. Topic có `retention.ms` 1 ngày, lưu lượng 1 bản ghi mỗi giờ, `segment.ms` mặc định. Bản ghi cũ nhất có thể sống bao lâu?
> Cỡ 8 ngày: segment mở tới 7 ngày, rồi còn đợi 1 ngày sau bản ghi cuối (cộng chu kỳ kiểm tra; `segment.jitter.ms`, nếu đặt, chỉ làm segment đóng sớm hơn).

> [!question]- Câu 3. Vì sao cleaner không clean quá LSO?
> Chưa biết transaction mở sẽ commit hay abort, nên chưa biết bản ghi nào là "mới nhất hợp lệ" của key.

> [!question]- Câu 4. 20 triệu key khác nhau, cấu hình cleaner mặc định. Chuyện gì xảy ra?
> Một lượt chỉ nạp khoảng 5 triệu key vào offset map, nên cần nhiều lượt; độ trễ compaction tăng. Tăng `log.cleaner.dedupe.buffer.size`.

> [!question]- Câu 5. Follower cắt log theo leader epoch khác cắt theo high watermark ở đâu?
> Nó hỏi leader ranh giới thật của epoch thay vì tin con số cũ của chính mình.

---

## 11. Checklist

- [ ] Mỗi topic có chủ ý rõ: `delete`, `compact`, hay cả hai.
- [ ] RF=3, `min.insync.replicas=2`, `acks=all`, unclean election tắt.
- [ ] `segment.ms` phù hợp với hạn xoá dữ liệu.
- [ ] Theo dõi `max-compaction-delay-secs`, `uncleanable-partitions-count`, `UnderMinIsrPartitionCount`.
- [ ] `delete.retention.ms` lớn hơn thời gian dừng tối đa của consumer dựng bảng.
- [ ] Có kịch bản dựng lại read model từ đầu và đã thử.
- [ ] Không coi nhân bản là backup.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng nhánh: [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store]] · [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và chống sửa]]
- [[Microservices-Patterns/Kafka-Partition-and-Offset-Internals]] · [[Microservices-Patterns/Kafka-Configuration-Deep-Dive]] · [[Microservices-Patterns/Kafka-Troubleshooting-and-Tips]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| 4.4.0 phát hành 2026-10-22 | S1 |
| Trường header batch, bit attributes, giữ offset/sequence sau compact | S2 |
| Page cache, committed/ISR, cam kết compaction, unclean election, read_committed | S3 |
| Mặc định topic | S4 |
| Entry 8 byte / 12 byte, vùng warm, điều kiện cuộn, lúc thêm index | S5–S8 |
| Thuật toán cleaner, offset map, mặc định cleaner, delete horizon | S9–S12, S16 |
| Recovery, hậu tố file, retention theo segment | S13–S15 |
| Lỗi cắt theo high watermark, leader epoch | S18 |
| Tiered storage và giới hạn | S19 |
| ELR | S20 |
| Metric | S17, S12, S21 |
| Số 61 byte, kích thước index, số key mỗi lượt | Tôi tính từ S2, S4, S10, S11 |

### Danh mục nguồn

- **S1** https://kafka.apache.org/blog/2026/10/22/apache-kafka-4.4.0-release-announcement/
- **S2** https://kafka.apache.org/43/implementation/message-format/
- **S3** https://kafka.apache.org/43/design/design/
- **S4** https://kafka.apache.org/43/configuration/topic-configs/
- **S5** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/OffsetIndex.java
- **S6** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/TimeIndex.java
- **S7** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogSegment.java
- **S8** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/AbstractIndex.java
- **S9** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/Cleaner.java
- **S10** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/SkimpyOffsetMap.java
- **S11** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/CleanerConfig.java
- **S12** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleanerManager.java
- **S13** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogLoader.java
- **S14** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogFileUtils.java
- **S15** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/UnifiedLog.java
- **S16** https://raw.githubusercontent.com/apache/kafka/4.4/clients/src/main/java/org/apache/kafka/common/record/internal/MemoryRecords.java
- **S17** https://raw.githubusercontent.com/apache/kafka/4.4/storage/src/main/java/org/apache/kafka/storage/internals/log/LogCleaner.java
- **S18** https://cwiki.apache.org/confluence/spaces/KAFKA/pages/67634337/KIP-101+-+Alter+Replication+Protocol+to+use+Leader+Epoch+rather+than+High+Watermark+for+Truncation
- **S19** https://kafka.apache.org/43/operations/tiered-storage/
- **S20** https://kafka.apache.org/44/operations/eligible-leader-replicas/
- **S21** https://kafka.apache.org/43/operations/monitoring/
- **S23** https://www.postgresql.org/docs/18/runtime-config-wal.html (`synchronous_commit` mặc định `on`)
- **S22** https://raw.githubusercontent.com/apache/kafka/4.4/tools/src/main/java/org/apache/kafka/tools/DumpLogSegments.java

> [!warning] Lưu ý trung thực
> - **Chưa chạy trên Kafka thật.** Mục 8.1 là mô phỏng; mục 8.2 chưa chạy.
> - Rà soát 2026-12-24 đã đối chiếu: LSO và việc control record chiếm offset ([KafkaConsumer](https://raw.githubusercontent.com/apache/kafka/4.4.0/clients/src/main/java/org/apache/kafka/clients/consumer/KafkaConsumer.java)); Raft định danh entry bằng (index, term) ([Raft](https://raft.github.io/raft.pdf)); PostgreSQL tạo timeline mới sau khi recovery ([backup.sgml](https://raw.githubusercontent.com/postgres/postgres/REL_18_1/doc/src/sgml/backup.sgml)). Hai so sánh ở mục 7.2 là phép tương tự của tác giả.
> - Các trang tài liệu `/43/` được đọc qua công cụ tóm tắt; mặc định quan trọng đã đối chiếu thêm với source 4.4 khi có hằng số tương ứng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02 Đường ghi, đường đọc, tombstone và compaction]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
