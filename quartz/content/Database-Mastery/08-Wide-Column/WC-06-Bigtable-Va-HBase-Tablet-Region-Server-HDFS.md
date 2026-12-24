---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 34 min
tags: [database, database-mastery, wide-column, bigtable, hbase, hdfs, lsm-tree, tablet, region-server]
aliases: [Bigtable internals, HBase internals, tablet server, RegionServer, HFile, hbase meta]
---

# WC-06 — Bigtable và HBase: tablet, region server, tầng file phân tán

> **Bài này dành cho ai?** Bạn đã biết mô hình wide-column kiểu Cassandra và muốn hiểu nhánh còn lại: **một server sở hữu mỗi dải khoá**, dữ liệu nằm trên file system phân tán.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column. Nên đọc cùng [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02]] (LSM, compaction) và [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03]] (phân tán kiểu ring).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Client tìm ra server giữ một row bằng cách nào mà không hỏi master?
> 2. Nếu dữ liệu nằm trên file system dùng chung thì "di chuyển tablet" thật ra di chuyển cái gì?
> 3. Vì sao một commit log chung cho cả server làm khôi phục phức tạp hơn?
> 4. Khi một RegionServer chết, vì sao một dải khoá không đọc được một lúc?
> 5. Row key tăng đơn điệu gây gì, và các cách chữa đánh đổi gì?
> 6. Bảo đảm nguyên tử dừng ở đâu?

> [!summary] TL;DR
> 1. Bigtable là một **map thưa, sắp xếp, nhiều chiều**: `(row, column family:qualifier, timestamp) → bytes`. [R1]
> 2. Bảng cắt theo dải row thành **tablet** (HBase: **region**); mỗi tablet do đúng một server phục vụ tại một thời điểm. [R1]
> 3. Ghi: commit log, rồi memtable, rồi flush thành **SSTable/HFile** bất biến; nhân bản do **GFS/Colossus/HDFS** lo ở tầng file. [R1][R2]
> 4. Tách phục vụ khỏi lưu trữ: chuyển tablet rẻ (chỉ đổi metadata), nhưng server chết thì dải khoá **tạm ngưng** cho tới khi server khác nhận. [R1][R3]
> 5. Nguyên tử chỉ trong **một row**. [R1][R5]
> 6. Thiết kế row key quyết định hầu hết hiệu năng.

---

## 0. Ẩn dụ: thủ thư giữ dải kệ

Thư viện xếp sách theo tên, chia dải: A–C, D–H... Mỗi dải có **một** thủ thư phụ trách. Sách nằm trong kho chung mà thủ thư nào cũng vào được. Thủ thư nghỉ thì không cần chuyển sách, chỉ cần giao danh mục dải cho người khác, sau khi người mới chép lại các phiếu mượn trả còn dang dở trong sổ.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Apache HBase: 3.0.0 (2026-08-05), 2.6.7 (2026-10-01), 2.5.16 (2026-10-01, đánh dấu stable). [R10] Mặc định cấu hình trong bài lấy từ `hbase-default.xml` **nhánh 2.6**. [R4]
> - Phần Bigtable nội bộ theo paper OSDI 2006 [R1] (thiết kế thời đó, trên GFS). Phần dịch vụ Google Cloud Bigtable hiện hành theo tài liệu [R6][R7][R8].
> - Không lab nào được chạy.

---

## 1. Mô hình dữ liệu trong ba dòng

- Row key là chuỗi byte; bảng được sắp **theo thứ tự từ điển** của row key, nên range scan là phép toán tự nhiên. [R1]
- Cột thuộc **column family** (khai báo trước, là đơn vị kiểm soát truy cập và tính đĩa/RAM); **qualifier** tuỳ ý. Cột không dùng ở một row không tốn chỗ. [R1][R6]
- Mỗi ô có nhiều phiên bản theo **timestamp**, mới nhất trước; GC giữ N phiên bản gần nhất hoặc theo tuổi. [R1]

So với Cassandra: Cassandra băm **partition key** để rải dữ liệu và chỉ sắp trong partition bằng clustering column; Bigtable/HBase sắp **toàn bảng** theo row key và cắt thành dải ([[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01]]).

| | Ring kiểu Cassandra | Bigtable/HBase |
|---|---|---|
| Chia dữ liệu | Hash token | Dải row key |
| Ai phục vụ một key | Nhiều replica ngang hàng | Một server |
| Nhân bản | Database tự làm, consistency level | File system bên dưới |
| Server chết | Replica khác phục vụ ngay (tuỳ CL) | Chờ gán lại và replay log |
| Range scan toàn bảng theo thứ tự key | Không | Có |

---

## 2. Kiến trúc Bigtable

![[Database-Mastery/assets/dbm-wc-06-bigtable-kien-truc.svg]]

### 2.1 Định vị tablet ba tầng

Một file trong **Chubby** trỏ tới **root tablet**; root trỏ tới các **METADATA tablet**; METADATA trỏ tới user tablet. Root tablet không bao giờ bị tách, nên độ sâu cố định. Với METADATA tablet 128 MB, sơ đồ địa chỉ hoá được 2^34 tablet. [R1] Client cache vị trí và nạp trước nhiều mục; cache rỗng cần ba vòng, cache cũ có thể tới sáu. [R1]

Đây là một B+-tree phân tán ba tầng: cùng ý tưởng với index, áp cho việc tìm server.

### 2.2 Master, tablet server, Chubby

- **Master** gán tablet, phát hiện server vào/ra, cân bằng tải, dọn file rác, xử lý đổi schema. Client **không** đọc ghi qua master, nên master tải nhẹ. [R1]
- Mỗi **tablet server** giữ cỡ 10 tới 1.000 tablet, mỗi tablet mặc định cỡ 100–200 MB, và tự tách tablet quá lớn. [R1]
- **Chubby** (lock service năm replica, Paxos) giữ: bầu master, vị trí root, danh sách server còn sống, schema. [R1]

**Fencing:** tablet server giữ exclusive lock trên một file trong thư mục `servers` của Chubby; mất lock thì **ngừng phục vụ**; file bị xoá thì tự kết liễu. Master nghi server chết thì tự chiếm lock rồi xoá file trước khi gán tablet đi nơi khác. [R1] Nhờ vậy không có hai server cùng phục vụ một tablet. Master mất session Chubby cũng tự thoát. [R1]

### 2.3 Đường ghi và đọc

1. Kiểm tra quyền và định dạng.
2. Ghi vào **commit log** (group commit).
3. Chèn vào **memtable** trong RAM. [R1]

Đọc là phép **trộn** memtable với các SSTable. SSTable bất biến, chia block (thường 64 KB) với block index nạp sẵn vào RAM, nên một lookup cần một lần đọc đĩa. [R1]

### 2.4 Ba loại compaction [R1]

| Loại | Làm gì | Mục đích |
|---|---|---|
| **Minor** | Đóng băng memtable đầy, ghi thành SSTable | Giải phóng RAM, rút ngắn replay |
| **Merging** | Gộp vài SSTable và memtable | Chặn số file phải đọc |
| **Major** | Viết lại thành đúng một SSTable | Loại dữ liệu đã xoá thật sự |

Delete là một bản ghi đánh dấu; dữ liệu chỉ biến mất khi compaction đủ rộng đi qua ([[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02]]).

### 2.5 Các tinh chỉnh đáng học [R1]

- **Locality group:** gom column family vào SSTable riêng; có thể đặt in-memory.
- **Nén hai lượt** theo block; với dữ liệu web lặp nhiều đạt khoảng 10:1.
- **Hai tầng cache:** Scan Cache (key-value) và Block Cache (block SSTable).
- **Bloom filter** theo locality group, để phần lớn lookup cho row/cột không tồn tại không chạm đĩa.
- **Một commit log cho cả tablet server** thay vì mỗi tablet một log: tránh hàng nghìn file ghi đồng thời. Giá: khi khôi phục phải **sort log** theo (table, row, sequence) để mỗi server mới đọc một đoạn liền; việc sort được chia mảnh 64 MB chạy song song. [R1]
- Ghi log có hai luồng để đổi sang file khác khi GFS chậm; sequence number giúp bỏ bản trùng. [R1]
- Chuyển tablet chủ động: server nguồn làm hai lần minor compaction trước, server đích không phải replay. [R1]
- Tách tablet: hai con **dùng chung SSTable** của cha, không phải viết lại. [R1]

---

## 3. HBase: cùng khuôn, tên khác

| Bigtable | HBase |
|---|---|
| Tablet | Region |
| Tablet server | RegionServer |
| Master | HMaster |
| Chubby | ZooKeeper |
| GFS | HDFS |
| Commit log | WAL |
| Memtable | MemStore (mỗi column family một **Store**) |
| SSTable | HFile (StoreFile) |
| METADATA | `hbase:meta` |

RegionServer ghi WAL **trước** rồi mới áp vào MemStore của Store tương ứng; ghi WAL lỗi thì thao tác lỗi. [R2] MemStore đầy thì ghi ra StoreFile. HFile có index nhiều tầng, block mặc định 64 KB; BucketCache giữ data block còn index và bloom block ở LRU cache trên heap. [R2]

### 3.1 Các ngưỡng mặc định (nhánh 2.6) [R4]

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `hbase.hregion.memstore.flush.size` | 128 MB | Ngưỡng flush |
| `hbase.hregion.memstore.block.multiplier` | 4 | Chặn ghi khi memstore đạt 4 lần ngưỡng flush |
| `hbase.hstore.compactionThreshold` | 3 | Số StoreFile kích hoạt compaction |
| `hbase.hstore.blockingStoreFiles` | 16 | Quá số này thì hoãn flush |
| `hbase.hstore.blockingWaitTime` | 90 s | Thời gian chặn tối đa trước khi cho đi tiếp |
| `hbase.hregion.majorcompaction` | 7 ngày (jitter 0,5) | Chu kỳ major compaction |
| `hbase.hregion.max.filesize` | 10 GB | Ngưỡng tách region |
| `hfile.block.cache.size` | 0,4 heap | Block cache |
| `zookeeper.session.timeout` | 90 s | Ngưỡng coi RegionServer đã chết |

### 3.2 HDFS và nghĩa của "bền"

HFile và WAL nằm trên HDFS, nơi block được nhân bản giữa các DataNode (thường 3 bản ◇). Tài liệu ACID của HBase nói rõ "bền trên đĩa" ở đây nghĩa là đã `hflush()`: dữ liệu ở **OS cache của mọi replica**, chưa chắc đã `fsync` xuống thiết bị; mất điện toàn trung tâm dữ liệu vẫn có thể mất edit. [R5] So sánh: PostgreSQL mặc định `fsync` WAL trước khi báo commit ◇.

---

## 4. Google Cloud Bigtable ngày nay

- Node **không chứa dữ liệu**, chỉ giữ con trỏ tới tablet trên **Colossus**; thêm node tăng năng lực phục vụ. [R6]
- Mỗi tablet gắn với một node; cân bằng lại chỉ đổi con trỏ, không chép dữ liệu; node hỏng thì chỉ phải chuyển metadata, không mất dữ liệu. [R6]
- Ghi được lưu vào shared log trên Colossus khi được xác nhận. [R6]
- Compaction tự động, không cấu hình; trung bình mất cỡ một tuần để hoàn tất, nên dữ liệu đã xoá **còn chiếm chỗ** khá lâu. [R6]
- Giới hạn thiết kế: row key tối đa 4 KB; giữ một row dưới 100 MB (không vượt 256 MB); tối đa khoảng 100 column family mỗi bảng. [R7]
- **Replication** giữa cluster là eventual, độ trễ thường vài giây đến vài phút; cùng ô cùng timestamp ghi ở hai nơi thì *last write wins* theo giờ server. Read-your-writes có với single-cluster routing. [R8]

---

## 5. Khôi phục khi server chết

![[Database-Mastery/assets/dbm-wc-06-khoi-phuc-wal.svg]]

Trình tự ở HBase:

1. Session ZooKeeper của RegionServer hết hạn (mặc định 90 giây) ◇ (tham số theo [R4]; hành vi phát hiện theo kiến thức nền).
2. HMaster xử lý: đổi tên thư mục WAL với hậu tố `-splitting` (để tiến trình cũ không ghi tiếp được), gom edit theo region vào các file `recovered.edits`. [R3]
3. Region được mở ở RegionServer khác; edit được phát lại khi mở. [R3]

Trong suốt chuỗi này, các region đó không nhận ghi và không trả đọc mạnh. **HFile không phải chép đi đâu**; chỉ có phần trong MemStore cần dựng lại từ log.

---

## 6. Những vấn đề hóc búa

### 6.1 Hotspot do row key tăng đơn điệu

**Hiện tượng.** Một server 100% CPU, các server khác rảnh; thêm node không tăng thông lượng.

**Cơ chế.** Vì sắp theo key, mọi key mới lớn hơn key cũ (timestamp, sequence) rơi vào **region cuối cùng**. Tách region chỉ đẩy điểm nóng sang nửa phải.

**Xử lý và giá.**

| Cách | Được | Mất |
|---|---|---|
| Field dẫn đầu có lực lượng cao: `userId#timestamp` [R7] | Rải ghi, vẫn scan theo user | Scan theo thời gian toàn bảng phải quét khắp |
| Đảo ngược ID tuần tự [R7] | Rải đều | Mất thứ tự tự nhiên |
| Salt `bucket#key` ◇ | Rải đều có kiểm soát | Range scan thành N scan song song |
| Băm cả key | Rải rất đều | Mất range scan; tài liệu Bigtable khuyên tránh [R7] |

**Phát hiện.** Request/giây theo region (HBase UI), Key Visualizer (Bigtable). [R7]

**Lưu ý.** Bảng HBase mới chỉ có một region; nạp lớn nên **pre-split** theo phân bố khoá dự kiến ◇.

### 6.2 MTTR: phát hiện chậm, replay lâu

**Hiện tượng.** Mất một máy, một phần khoá lỗi tới vài phút.

**Cơ chế.** Cửa sổ = phát hiện + tách log + gán + replay. Timeout ngắn thì GC pause dài của JVM bị coi là chết nhầm; timeout dài thì ngưng lâu. WAL lớn chưa flush thì replay lâu.

**Hệ thống xử lý.** Tách log theo region; ở HBase có *region replica* cho đọc **timeline-consistent** (đọc được bản có thể cũ khi primary chết) [R9]; Cloud Bigtable chỉ chuyển metadata [R6].

**Đo.** Thời điểm mất ZooKeeper session tới thời điểm region `OPEN` trong log master.

**Xử lý.** Tune GC trước rồi mới giảm timeout; giữ số region mỗi server vừa phải; client có timeout và retry rõ ràng.

### 6.3 Ghi bị chặn vì compaction không theo kịp

**Hiện tượng.** Thông lượng ghi có dạng răng cưa; `RegionTooBusyException` ◇.

**Cơ chế.** Flush tạo file nhỏ; compaction gộp không kịp thì số StoreFile vượt 16, flush bị hoãn tới 90 giây, MemStore phình tới 4 lần ngưỡng rồi ghi bị chặn. [R4] Toàn bộ MemStore còn bị trần heap chung 40%. [R9]

**Đo.** Số StoreFile mỗi region, hàng đợi flush và compaction, thời gian chặn.

**Xử lý.** Giảm số column family (mỗi family một Store, một chuỗi flush riêng), pre-split, điều tiết tốc độ nạp, hoặc **bulk load** HFile trực tiếp thay vì đi qua WAL và MemStore ◇.

### 6.4 Major compaction và tombstone

**Hiện tượng.** Độ trễ tăng đột ngột theo chu kỳ; xoá nhiều mà đĩa không giảm, scan chậm.

**Cơ chế.** Major compaction viết lại toàn bộ Store (mặc định mỗi 7 ngày, có jitter) [R4], ngốn I/O và mạng. Trước đó delete marker và dữ liệu bị che vẫn phải đọc qua. [R1]

**Xử lý.** Nhiều nơi tắt chu kỳ tự động và chạy major compaction theo lịch giờ thấp tải ◇; dùng TTL/GC policy thay vì xoá từng ô; thiết kế key để loại cả dải cũ cùng lúc.

### 6.5 Data locality sau khi chuyển region

**Hiện tượng.** Sau restart hoặc rebalance, đọc chậm hơn dù không có lỗi.

**Cơ chế.** HDFS thường đặt một bản của block trên máy ghi nó; RegionServer mới phải đọc qua mạng cho tới khi compaction viết lại file tại chỗ ◇. Đây là giá ẩn của việc "chuyển chỉ là đổi metadata".

**Đo.** Chỉ số locality của RegionServer ◇.

**Xử lý.** Rolling restart trả region về chỗ cũ; compaction có chủ đích. Cloud Bigtable chạy trên Colossus, node không có đĩa dữ liệu riêng [R6], nên khái niệm locality này không lộ ra cho người dùng.

### 6.6 Nguyên tử chỉ một row

**Hiện tượng.** Ghi "đơn hàng" và "index theo khách" ở hai row, lỗi giữa chừng để lại index mồ côi.

**Cơ chế.** Mutation trong một row là nguyên tử, kể cả qua nhiều column family; batch nhiều row thì từng row thành công hoặc thất bại riêng. Scan **không** phải snapshot nhất quán: mỗi row trả về là một phiên bản đầy đủ đã từng tồn tại. [R5] Bigtable cũng chỉ có single-row transaction. [R1]

**Xử lý.** Gom thứ cần nguyên tử vào một row (wide row, nhưng nhớ giới hạn kích thước [R7]); với index phụ, ghi index trước, bản chính sau, đọc index thì xác minh lại bản chính; job đối soát dọn mồ côi. Cần giao dịch đa row thật thì chọn hệ khác.

**Kiểm tra.** `checkAndMutate` là compare-and-set trên một row, không mở rộng ra nhiều row ◇.

### 6.7 Đọc trễ đuôi vì đọc nhiều file

**Hiện tượng.** p99 đọc điểm cao hơn p50 nhiều lần.

**Cơ chế.** Một `Get` phải xét MemStore và nhiều StoreFile; không có bloom filter phù hợp thì mỗi file tốn một lần tra, cache miss thì một vòng HDFS. [R1]

**Xử lý.** Bloom filter row hoặc row+column khớp kiểu truy cập; giữ số file thấp; block size nhỏ cho đọc điểm, lớn cho scan ◇.

---

## 7. Chọn gì

| Nhu cầu | Nên cân nhắc (khuyến nghị của tác giả) |
|---|---|
| Range scan theo key, strong consistency trên một row, đã có Hadoop | HBase |
| Cùng mô hình, không muốn vận hành | Cloud Bigtable |
| Sẵn sàng cao, multi-datacenter multi-master | Cassandra/ScyllaDB ([[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05]]) |
| Giao dịch đa row, join | Database quan hệ hoặc distributed SQL |
| Phân tích quét cột | Định dạng cột, không phải wide-column |

"Wide-column" **không** phải "columnar": HFile lưu từng cell (row, family, qualifier, timestamp, value) liền nhau theo row, không tách mỗi cột thành một file ◇.

---

## 8. Lab tự chạy

> [!warning] Chưa chạy
> Tôi **chưa chạy** lab này; kết quả dưới là kỳ vọng.

```bash
# HBase standalone, trong `hbase shell`
create 'orders', {NAME => 'd', BLOOMFILTER => 'ROW', VERSIONS => 3}
put 'orders', 'u42#2026-12-01', 'd:total', '90'
put 'orders', 'u42#2026-12-01', 'd:total', '95'
get 'orders', 'u42#2026-12-01', {COLUMN => 'd:total', VERSIONS => 3}
flush 'orders'
delete 'orders', 'u42#2026-12-01', 'd:total'
flush 'orders'
scan 'orders', {RAW => true, VERSIONS => 10}
major_compact 'orders'
scan 'orders', {RAW => true, VERSIONS => 10}
```

Kỳ vọng: scan `RAW` đầu tiên còn thấy delete marker và giá trị bị che; sau major compaction chúng biến mất.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Master chết là cả cluster ngừng"
> Đường đọc ghi không qua master; chỉ việc gán, cân bằng, đổi schema bị ảnh hưởng. [R1]

> [!question]- "Thêm node là dữ liệu phải chép sang"
> Ở Cloud Bigtable chỉ đổi con trỏ. [R6]

> [!question]- "HDFS ba bản thì RegionServer chết không ảnh hưởng"
> Dữ liệu còn, nhưng quyền phục vụ và phần trong MemStore phải được khôi phục. [R3]

> [!question]- "Commit là đã fsync"
> Theo tài liệu HBase, mức bền là `hflush`. [R5]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Client có cache vị trí đã cũ. Điều gì xảy ra?
> Server từ chối, client đi ngược lên METADATA/meta để tìm lại; tối đa vài vòng. [R1]

> [!question]- Câu 2. Vì sao tách tablet rất nhanh?
> Hai tablet con dùng chung SSTable của cha; việc viết lại để compaction lo sau. [R1]

> [!question]- Câu 3. Tablet server mất liên lạc Chubby nhưng vẫn sống. Nguy cơ hai server cùng phục vụ?
> Không: mất lock thì ngừng phục vụ, master chiếm và xoá file trước khi gán lại. [R1]

> [!question]- Câu 4. Xoá 90% dữ liệu hôm nay, mai đĩa chưa giảm. Bình thường không?
> Có: chỉ compaction đủ rộng mới thu hồi. [R1][R6]

---

## 11. Checklist

- [ ] Row key được thiết kế từ truy vấn; không có tiền tố tăng đơn điệu.
- [ ] Số column family ít.
- [ ] Đã đo thời gian khôi phục bằng cách giết một RegionServer ở môi trường thử.
- [ ] Theo dõi số StoreFile, thời gian chặn ghi, tải theo region.
- [ ] Không giả định nguyên tử hay snapshot qua nhiều row.
- [ ] Biết mức bền của WAL và có backup độc lập.

---

## Chuỗi tri thức

[[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02]] · [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04]]

---

## Tài liệu dẫn chứng

- **R1** — Chang và cộng sự, *Bigtable: A Distributed Storage System for Structured Data*, OSDI 2006: <https://static.googleusercontent.com/media/research.google.com/en//archive/bigtable-osdi06.pdf>
- **R2** — HBase, RegionServer: <https://hbase.apache.org/docs/architecture/regionserver/> (WAL, MemStore, HFile, cache)
- **R3** — Cùng trang R2, phần WAL splitting: <https://hbase.apache.org/docs/architecture/regionserver/>
- **R4** — `hbase-default.xml`, nhánh 2.6: <https://raw.githubusercontent.com/apache/hbase/branch-2.6/hbase-common/src/main/resources/hbase-default.xml>
- **R5** — Apache HBase ACID semantics: <https://hbase.apache.org/acid-semantics.html>
- **R6** — Bigtable overview: <https://docs.cloud.google.com/bigtable/docs/overview>
- **R7** — Bigtable schema design: <https://docs.cloud.google.com/bigtable/docs/schema-design>
- **R8** — Bigtable replication overview: <https://docs.cloud.google.com/bigtable/docs/replication-overview>
- **R9** — HBase Reference Guide: <https://hbase.apache.org/book.html> (global memstore 40%; mục lục có Timeline-consistent High Available Reads)
- **R10** — HBase downloads: <https://hbase.apache.org/downloads.html>

> [!note] Lưu ý trung thực
> (1) ◇ chưa đối chiếu: hành vi phát hiện qua ZooKeeper, số replica HDFS, mặc định fsync của PostgreSQL, salt và pre-split, `RegionTooBusyException`, bulk load, lịch major compaction, locality, `checkAndMutate`, block size, mô tả HFile là lưu theo cell. (2) Về region replica, tôi chỉ thấy tên mục trong mục lục của R9, **chưa đọc nội dung**. (3) Ý "đổi tên thư mục để tiến trình cũ không ghi tiếp" là diễn giải; trang R2 chỉ xác nhận việc đổi tên. (4) Paper Bigtable 2006 không phản ánh chi tiết dịch vụ hiện nay. (5) Cột "xử lý" và bảng mục 7 là khuyến nghị của tác giả. (6) Lab chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05 ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho|REL-PG-20 PostgreSQL: kiến trúc process và bộ nhớ]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
