---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, cloud-native, aurora, neon, disaggregated-storage, wal, quorum]
aliases: [Tách compute và storage, Aurora internals, Neon internals, log là database, disaggregated database]
---

# CLOUD-01 — Tách compute và storage: Aurora, Neon, "log là database"

> **Bài này dành cho ai?** Bạn hiểu WAL, checkpoint và streaming replication của PostgreSQL, và muốn biết các database cloud-native đã cắt kiến trúc đó ở đâu, được gì, mất gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Cloud-native.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao gửi redo log thay vì page qua mạng lại giảm mạnh I/O của writer?
> 2. Vì sao Aurora dùng 6 bản sao chứ không phải 3?
> 3. Aurora xác nhận commit mà không cần 2PC bằng cách nào?
> 4. Vì sao crash recovery không còn tỷ lệ với khoảng cách tới checkpoint?
> 5. Safekeeper và pageserver của Neon khác vai nhau thế nào?
> 6. Cái giá phải trả khi compute không còn giữ dữ liệu là gì?

> [!summary] TL;DR
> 1. Database truyền thống ghi một thay đổi hai lần: **log** (khi commit) và **page** (khi flush). Trên storage qua mạng, page là phần đắt nhất.
> 2. Ý tưởng chung: compute chỉ gửi **log**; tầng storage tự dựng page từ log. Page chỉ còn là **cache của log**.
> 3. **Aurora:** volume chia thành segment 10 GB, mỗi protection group 6 bản trên 3 AZ, ghi 4/6, đọc 3/6 chỉ khi recovery. [R1]
> 4. **Neon:** WAL của PostgreSQL đi tới quorum **safekeeper** (độ bền), **pageserver** dựng page theo `(page, LSN)`, object storage giữ lịch sử. [R4][R5][R6]
> 5. Vẫn chỉ có **một writer**. Tách tầng không làm ghi scale ngang.
> 6. Đổi lại: cache miss đắt hơn, hành vi hiệu năng phụ thuộc dịch vụ bạn không quan sát được tới đáy.

---

## 0. Ẩn dụ: gửi phiếu thay đổi thay vì photo cả trang sổ

Kế toán chi nhánh sửa một số dư. Cách cũ: chép phiếu vào nhật ký, sau đó photo **cả trang sổ** gửi về kho, kho lại photo cho kho dự phòng. Cách mới: chỉ gửi **phiếu thay đổi**; nhân viên kho tự cập nhật trang sổ khi rảnh, hoặc đúng lúc có người hỏi trang đó.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Cơ chế Aurora trong bài dựa trên hai paper SIGMOD 2017 và 2018 [R1][R2], tức là mô tả thiết kế tại thời điểm công bố. Con số giới hạn hiện hành lấy từ tài liệu: cluster volume tới **256 TiB** tuỳ engine version [R3] (paper 2017 ghi 64 TB [R1]).
> - Phần Neon dựa trên trang kiến trúc [R4] và tài liệu thiết kế trong repo mã nguồn [R5][R6][R7]; tài liệu repo có thể chậm hơn mã hiện tại.
> - Tôi **không có tài khoản cloud**: không có lab nào trên Aurora hay Neon được chạy.

---

## 1. Vấn đề gốc: page đi qua mạng

Trong một RDBMS cổ điển, commit chỉ cần log xuống đĩa (xem cơ chế WAL trong mọi engine). Nhưng page bẩn sớm muộn cũng phải ghi ra, kèm cơ chế chống torn page (double-write ở InnoDB, full-page write ở PostgreSQL ◇). Khi "đĩa" là một volume mạng được nhân bản, mỗi byte đó được nhân lên qua mạng.

Paper Aurora phân tích một cấu hình MySQL mirror đa AZ: redo log, binlog, data page, bản double-write và file metadata đều phải đi xuống volume, được mirror, rồi chuyển sang standby và mirror tiếp; nhiều bước chạy **tuần tự và đồng bộ** nên độ trễ cộng dồn. [R1] Trong phép đo 30 phút của họ, Aurora xử lý 27.378.000 transaction so với 780.000 của MySQL mirror, với 0,95 so với 7,4 I/O trên mỗi transaction ở database node. [R1] Đây là benchmark **của chính vendor**, workload thiên ghi; đừng suy ra hệ số 35 lần cho ứng dụng của bạn.

![[Database-Mastery/assets/dbm-cloud-01-log-la-database.svg]]

---

## 2. Aurora: log applicator chuyển xuống storage

### 2.1 Phân vai

Engine (parser, optimizer, transaction, lock, buffer pool, undo) vẫn ở compute. Thứ duy nhất đi xuống storage là **redo log record**; database tier không ghi page nào. Storage áp redo để tạo page, ở nền hoặc khi được yêu cầu. Về mặt đúng đắn, việc materialize page chỉ là tối ưu: **log mới là database**. [R1]

Storage node làm tám việc, chỉ hai việc đầu nằm trên đường chờ của commit [R1]:

| # | Việc | Tiền cảnh? |
|---|---|---|
| 1 | Nhận log record, đưa vào hàng đợi trong RAM | Có |
| 2 | Ghi bền xuống đĩa, ACK | Có |
| 3 | Sắp xếp, phát hiện lỗ hổng trong log | Không |
| 4 | Gossip với peer để lấp lỗ hổng | Không |
| 5 | Gộp log thành page mới | Không |
| 6 | Định kỳ đẩy log và page lên S3 | Không |
| 7 | Thu gom phiên bản cũ | Không |
| 8 | Kiểm CRC của page | Không |

Hệ quả: việc "checkpoint" được phân tán, chạy nền, và không còn là nút thắt chung của cả database. Chỉ page nào có chuỗi log dài mới cần gộp.

### 2.2 Segment, protection group và quorum

Volume chia thành các **segment 10 GB**; sáu segment (2 mỗi AZ, 3 AZ) tạo một **protection group**. Ghi cần 4/6, đọc theo quorum cần 3/6, thoả `Vr + Vw > V` và `Vw > V/2`. [R1]

![[Database-Mastery/assets/dbm-cloud-01-quorum-az.svg]]

Vì sao không phải 2/3? Lỗi không độc lập: mất một AZ là mất đồng thời một bản ở **mọi** quorum. Nếu lúc đó đã có sẵn một bản khác đang hỏng, ba bản chỉ còn một, không thể biết nó có mới nhất hay không. Sáu bản cho phép mất một AZ mà vẫn ghi được, và mất **AZ + 1 node** mà không mất dữ liệu. [R1]

Nửa còn lại của lập luận là **thời gian sửa**. Mất dữ liệu cần lỗi thứ hai rơi vào đúng cửa sổ đang sửa lỗi thứ nhất; khó giảm xác suất hỏng thì giảm MTTR. Segment 10 GB được dựng lại trong khoảng 10 giây trên đường 10 Gbps. [R1]

Paper 2018 mô tả thêm biến thể **full/tail**: trong 6 segment, 3 segment *full* giữ cả log và data page, 3 segment *tail* chỉ giữ log. Quorum ghi là 4/6 bất kỳ **hoặc** 3/3 full; quorum đọc là 3/6 bất kỳ **và** 1/3 full. [R2] Đây là ví dụ quorum không đồng nhất: vẫn giao nhau, nhưng rẻ hơn 6 bản đầy đủ. (Hình vẽ đặt mỗi AZ một full và một tail; cách xếp theo AZ này là giả định của hình ◇.)

### 2.3 Các mốc LSN: đồng thuận không cần vòng bỏ phiếu

Writer là nơi **duy nhất** cấp LSN, nên không cần đồng thuận về thứ tự. Việc còn lại chỉ là biết log đã bền tới đâu:

| Mốc | Ai tính | Ý nghĩa |
|---|---|---|
| **SCL** (Segment Complete LSN) | Storage node | LSN lớn nhất mà segment có đủ mọi record, không lỗ |
| **PGCL** (Protection Group Complete) | Database instance | Điểm mà 4/6 thành viên đã đạt tới |
| **VCL** (Volume Complete) | Instance | Mọi protection group đều đã bền tới đây |
| **VDL** (Volume Durable) | Instance | Điểm nhất quán cuối cùng không vượt VCL: ranh giới của một mini-transaction |
| **PGMRPL** | Instance | Điểm đọc thấp nhất còn đang dùng; storage chỉ được dọn phiên bản cũ hơn nó |

Nguồn: [R1][R2]. Các mốc này được tính **cục bộ** từ ACK trả về; paper 2018 nói rõ không cần đồng thuận để tiến SCL, PGCL, VCL. [R2]

**Commit bất đồng bộ:** luồng xử lý ghi lại LSN của commit record, xếp transaction vào hàng đợi rồi làm việc khác; một luồng riêng trả `OK` cho client khi mốc bền vượt qua LSN đó. [R1][R2] Không có 2PC giữa các protection group, dù một transaction ghi vào nhiều group.

**Back-pressure:** LSN được cấp không được vượt VDL quá một giới hạn (LSN Allocation Limit, paper ghi 10 triệu), để writer không chạy quá xa storage. [R1]

### 2.4 Đọc không cần quorum

Quorum đọc 3/6 cho mỗi cache miss sẽ rất đắt. Aurora không làm thế: instance biết segment nào đã đủ tới điểm đọc cần thiết và hỏi **một** segment, thường là nơi có độ trễ thấp nhất; nếu chậm thì gửi thêm request sang segment khác và lấy câu trả lời về trước (*hedged read*). Quorum đọc chỉ dùng khi recovery. [R1][R2]

Một invariant đi kèm ở compute: một page chỉ được đẩy khỏi buffer pool khi mọi thay đổi trên nó đã nằm trong log bền, nhờ đó lần miss sau chỉ cần xin bản tại VDL hiện hành là đủ mới. [R1] Về ký hiệu, bản paper viết điều kiện là page LSN "lớn hơn hoặc bằng" VDL, nhưng mục tiêu nó nêu lại đòi page LSN không vượt VDL; tôi hiểu đó là lỗi đánh máy ◇. Engine **không ghi page ra** khi evict, chỉ bỏ.

### 2.5 Recovery và fencing

Khởi động lại sau crash, writer **không phát lại log**. Nó hỏi quorum đọc của từng protection group để tìm VDL, rồi ra lệnh cắt bỏ (truncate) mọi record phía trên; storage vốn đã áp redo liên tục. Paper ghi recovery thường dưới 10 giây, kể cả khi trước đó đang chạy hơn 100.000 lệnh ghi mỗi giây. [R1] Undo của transaction dở dang vẫn phải làm, nhưng sau khi database đã mở ◇.

Chống writer cũ "đội mồ sống dậy": sau recovery, **volume epoch** được tăng và ghi vào một quorum; storage từ chối request mang epoch cũ. Không cần chờ lease hết hạn. Thay đổi thành viên quorum cũng dùng **membership epoch**, qua hai bước đảo ngược được (ABCDEF, rồi cả ABCDEF lẫn ABCDEG, rồi bỏ F). [R2]

### 2.6 Read replica

Tối đa 15 replica dùng chung volume với writer. [R1][R8] Replica nhận cùng luồng log: record nào thuộc page đang có trong cache thì áp, không thì bỏ; chỉ áp record đã tới VDL, và áp trọn mini-transaction một cách nguyên tử. [R1] Vì không phải tự ghi dữ liệu, lag trong paper thường dưới 20 ms. [R1] Replica lag **khác không**: đọc ngay sau ghi trên reader endpoint vẫn có thể thấy dữ liệu cũ.

Failover: có replica thì thường dưới 60 giây, hay dưới 30 giây; không có replica thì dựng lại instance, thường dưới 10 phút. Replica được chọn theo promotion tier (0 cao nhất, 15 thấp nhất), cùng tier thì ưu tiên instance lớn hơn. [R8]

---

## 3. Neon: tách PostgreSQL ở ranh giới WAL

Neon giữ PostgreSQL làm compute nhưng thay tầng file dưới nó. Compute không sở hữu trạng thái bền nào; RAM và NVMe cục bộ chỉ là cache. [R4]

![[Database-Mastery/assets/dbm-cloud-01-neon.svg]]

### 3.1 Safekeeper: độ bền của WAL

Một background worker trong Postgres (*WAL proposer*) **đẩy** WAL tới các safekeeper. Một record được coi là bền khi **đa số** safekeeper đã flush xuống đĩa; transaction commit dựa trên ACK đó, theo một giao thức kiểu Paxos. [R4][R5] Cùng giao thức bảo đảm chỉ một primary được ghi vào quorum tại một thời điểm, kể cả khi trong chốc lát có hai compute cùng chạy (một đang lên, một đang tắt). [R5]

Cơ chế chọn leader: proposer thu handshake từ quorum, đề xuất `max(term)+1`, được quorum chấp thuận thì tải phần WAL thiếu từ safekeeper tiến xa nhất rồi mới ghi tiếp; `commitLSN` là vị trí mà đa số đã flush. [R7] Cấu trúc này gần với Raft hơn là với synchronous replication của PostgreSQL, nơi danh sách standby được cấu hình tĩnh.

### 3.2 Pageserver: biến WAL thành page truy cập được theo thời gian

Pageserver nhận WAL đã commit, cắt theo relation và page, gom trong RAM rồi ghi ra **layer file bất biến** [R6]:

- **Delta layer:** các WAL record (hoặc page image) của một dải key trong một dải LSN.
- **Image layer:** ảnh chụp mọi key trong một dải key tại một LSN.
- **L0 → L1:** file L0 phủ toàn bộ dải key; khi đủ nhiều thì được gộp và cắt lại thành L1 phủ dải key hẹp hơn nhưng dải LSN rộng hơn. File cũ không còn cần thì GC. [R6]

Đây là một **LSM hai chiều** (key, LSN). Khi compute miss cache, nó xin `GetPage@LSN`; pageserver tìm image gần nhất và áp các delta tới LSN được hỏi. [R4][R6] Nếu WAL tương ứng chưa tới, pageserver chờ chứ không trả bản cũ. [R5]

Object storage giữ layer file lâu dài; compute không bao giờ đọc trực tiếp từ đó, và nó không nằm trên đường truy vấn. [R4] Vì lịch sử theo LSN được giữ, **branch** đơn giản là một timeline mới rẽ ra từ timeline cha tại một LSN: page chưa đổi được đọc từ tổ tiên. [R6][R9]

### 3.3 So sánh ba thiết kế

| | PostgreSQL cổ điển | Aurora | Neon |
|---|---|---|---|
| Thứ compute gửi xuống | WAL + page | Redo record | WAL |
| Bền nhờ | fsync cục bộ (+ standby) | 4/6 segment | Đa số safekeeper |
| Ai dựng page | Chính backend | Storage node | Pageserver |
| Đơn vị nhân bản | Cả cluster | Protection group | WAL (safekeeper), layer file (object storage) |
| Đọc miss | Đĩa cục bộ | Một storage node | Pageserver |
| Lịch sử để PITR/branch | Base backup + WAL archive | Log + page trên S3 [R1] | Layer file theo LSN [R6] |

**Socrates** (Azure SQL Hyperscale) là biến thể thứ ba đáng biết: tách riêng **XLOG service** (độ bền của log), **page server** (mỗi cái một phần database) và Azure Storage; luận điểm chính của paper là tách *durability* (log và XStore) khỏi *availability* (compute và page server, hỏng thì mất dịch vụ tạm thời chứ không mất dữ liệu). [R10]

---

## 4. Những vấn đề hóc búa

### 4.1 Cache miss trở thành một RPC

**Hiện tượng.** Truy vấn nhanh khi working set nằm trong cache, chậm hẳn khi vượt; p99 xấu đi sau failover hoặc sau khi compute vừa bật.

**Cơ chế.** Page không ở compute thì phải xin qua mạng, và nếu page có nhiều delta chưa gộp thì storage còn phải áp trước khi trả. Nested loop đọc ngẫu nhiên hàng triệu page trả giá độ trễ mạng theo từng lần.

**Hệ thống xử lý.** Hedged read ở Aurora [R2]; cache NVMe cục bộ ở Neon [R4] và cache SSD RBPEX ở Socrates [R10]. **Giới hạn:** không thiết kế nào xoá được chênh lệch RAM và mạng.

**Đo.** Buffer hit ratio và thời gian I/O trong `EXPLAIN (ANALYZE, BUFFERS)` với `track_io_timing`; so trước và sau failover.

**Thực tế.** Chọn compute đủ chứa working set; ưu tiên index giúp đọc ít page; sau bảo trì, hâm cache bằng truy vấn đại diện.

### 4.2 Một writer duy nhất

**Hiện tượng.** Thêm replica tăng đọc, không tăng ghi. CPU writer, lock hay contention trên hàng nóng vẫn là trần.

**Cơ chế.** Cả Aurora (một writer cấp LSN) [R1] lẫn Neon (chỉ một primary ghi vào quorum) [R5] dựa vào **một nguồn thứ tự duy nhất**; đó chính là lý do không cần 2PC.

**Xử lý.** Scale dọc, giảm lượng log (bỏ index thừa, gộp batch), rồi mới tới sharding ở tầng trên. Đừng kỳ vọng "cloud-native" thay được thiết kế partition.

**Đo.** CPU và wait event của writer; tốc độ sinh WAL (`pg_stat_wal` với PostgreSQL).

### 4.3 Giữ snapshot lâu ở replica ghì dọn rác toàn cluster

**Hiện tượng.** Báo cáo chạy hàng giờ trên reader; writer phình bảng, undo hoặc dead tuple tăng.

**Cơ chế.** Storage chỉ dọn phiên bản cũ khi điểm đọc thấp nhất **của mọi instance** đã đi qua (PGMRPL). [R2] Storage dùng chung nghĩa là reader và writer không còn cô lập về lịch sử.

**Đo.** Tuổi transaction dài nhất trên **từng** instance, không chỉ writer.

**Xử lý.** Đặt timeout cho truy vấn phân tích, hoặc đẩy chúng sang bản sao dẫn xuất riêng.

### 4.4 Trên quorum: chậm và chết một phần

**Hiện tượng.** Một storage node chậm (gray failure), hoặc hỏng thành viên đúng lúc đang thay thành viên khác.

**Cơ chế.** Quorum che được đuôi chậm vì chỉ cần 4 ACK đầu tiên. [R1] Thay thành viên mà phải chờ lease hoặc dừng ghi thì biến sự cố nhỏ thành gián đoạn; Aurora dùng chuyển tiếp hai bước có epoch, lùi lại được nếu node "chết" quay lại. [R2]

**Giới hạn.** Mất 3/6 của một protection group là mất khả năng ghi của cả volume phần đó; bạn không tự sửa được.

**Phát hiện.** Ở phía khách hàng chỉ thấy độ trễ commit và sự kiện dịch vụ. Theo dõi percentile commit, không chỉ trung bình.

### 4.5 Endpoint đổi nhưng ứng dụng không biết

**Hiện tượng.** Failover xong trong chục giây nhưng ứng dụng lỗi thêm nhiều phút.

**Cơ chế.** Cluster endpoint luôn trỏ writer hiện tại [R8], nhưng connection pool giữ TCP tới instance cũ và JVM có thể cache DNS ◇.

**Xử lý.** TTL DNS ngắn ở JVM (`networkaddress.cache.ttl`) ◇, pool có kiểm tra connection và `maxLifetime` hữu hạn, retry toàn transaction với khoá idempotency (commit có thể đã thành công dù client nhận lỗi).

**Lab tại chỗ.** Dùng PostgreSQL với một standby, promote nó và đổi alias host; đếm số request lỗi theo từng cấu hình pool.

### 4.6 Vendor lock-in nằm ở tầng vận hành, không ở SQL

**Hiện tượng.** Ứng dụng chạy y nguyên, nhưng quy trình backup, quan sát và khôi phục không mang đi được.

**Cơ chế.** Bạn không truy cập được file, WAL segment thô theo cách tự quản, hay storage node. Dump logic vẫn là đường ra chung.

**Xử lý.** Định kỳ diễn tập xuất dữ liệu (logical dump hoặc logical replication) ra PostgreSQL/MySQL thường; đo thời gian, coi đó là RTO thoát hiểm.

---

## 5. Lab tự chạy (tại máy, không cần cloud)

> [!warning] Chưa chạy
> Tôi **chưa chạy** lab nào trong bài. Kết quả nêu dưới là kỳ vọng.

**Lab 1. Đo phần "page" trong WAL của PostgreSQL.**

```sql
CREATE TABLE t(id int primary key, v int);
INSERT INTO t SELECT g,0 FROM generate_series(1,100000) g;
CHECKPOINT;
EXPLAIN (ANALYZE, WAL) UPDATE t SET v=v+1 WHERE id % 100 = 0;
-- chạy lại câu UPDATE ngay, so WAL bytes và "fpi"
```

Kỳ vọng: lần đầu sau checkpoint có nhiều full page image, lần sau ít hơn hẳn. Đó chính là loại byte mà kiến trúc "chỉ gửi log" muốn tránh.

**Lab 2. Chi phí cache miss khi đọc xa.** Thêm độ trễ mạng 1 ms bằng `tc netem` giữa một máy và volume NFS chứa dữ liệu (chỉ máy thử), chạy cùng nested loop với `shared_buffers` lớn và nhỏ.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Aurora là PostgreSQL/MySQL chạy trên đĩa nhanh hơn"
> Không. Đường ghi bị thay: engine không ghi page, không checkpoint theo nghĩa cũ; storage hiểu redo và tự dựng page. [R1]

> [!question]- "6 bản sao nghĩa là commit chờ cả 6"
> Chỉ cần 4 ACK. [R1] Hai bản chậm nhất không nằm trong độ trễ commit.

> [!question]- "Mỗi lần đọc phải hỏi 3 bản"
> Không. Đường đọc thường chỉ hỏi một segment đã biết là đủ mới. [R2]

> [!question]- "Neon ghi thẳng lên S3 khi commit"
> Không. Commit dựa trên quorum safekeeper; upload object storage diễn ra sau. [R4][R5]

> [!question]- "Storage nhiều bản thì khỏi cần backup"
> Quorum chống hỏng phần cứng, không chống `DELETE` nhầm: lệnh xoá được nhân bản trung thành. Vẫn cần PITR và diễn tập khôi phục.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. Mất AZ B (2 bản) và một node ở AZ A. Ghi được không? Mất dữ liệu không?
> Còn 3/6: không đạt quorum ghi 4/6, nhưng còn quorum đọc 3/6 nên dựng lại được bản thiếu; không mất dữ liệu đã commit.

> [!question]- Câu 2. Vì sao không cần 2PC khi transaction ghi vào ba protection group?
> Chỉ có một writer cấp LSN; commit được xác nhận khi mốc bền của toàn volume vượt LSN của commit record. [R2]

> [!question]- Câu 3. Volume epoch giải quyết lỗi gì?
> Writer cũ còn sống sau khi writer mới đã recovery: request của nó mang epoch cũ và bị storage từ chối. [R2]

> [!question]- Câu 4. Pageserver của Neon chết. Dữ liệu đã commit có mất không?
> Không: WAL nằm ở safekeeper và layer file ở object storage; pageserver khác dựng lại. [R4] Trong lúc đó các cache miss phải chờ.

---

## 8. Checklist

- [ ] Biết engine mình dùng đặt độ bền ở đâu (quorum nào, mấy AZ) và RPO trong cùng region.
- [ ] Đo p99 sau failover và sau khi compute khởi động lại, không chỉ lúc cache ấm.
- [ ] Ứng dụng retry toàn transaction một cách idempotent.
- [ ] Có timeout cho transaction dài trên cả reader.
- [ ] Đã diễn tập đường xuất dữ liệu ra khỏi dịch vụ.

---

## Chuỗi tri thức

[[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Đường ghi MySQL mirror; số transaction và I/O; chỉ redo qua mạng; 8 bước storage node; segment 10 GB, quorum, AZ+1, MTTR; VDL, eviction, recovery, replica, LAL | R1 |
| SCL/PGCL/VCL/PGMRPL; full/tail; đọc không quorum, hedged read; epoch; commit không 2PC | R2 |
| Volume tới 256 TiB, 3 AZ | R3 |
| Vai compute/safekeeper/pageserver/object storage | R4 |
| Đa số safekeeper, một primary, pageserver chờ WAL | R5 |
| Layer file, L0/L1, GetPage@LSN, timeline cha | R6 |
| Bầu term, commitLSN, flushLSN | R7 |
| Thời gian failover, promotion tier, cluster endpoint, 15 replica | R8 |
| Branch và LSN | R9 |
| Socrates bốn tầng, tách durability/availability | R10 |

- **R1** — Verbitski và cộng sự, *Amazon Aurora: Design Considerations…*, SIGMOD 2017: <https://pdos.csail.mit.edu/6.824/papers/aurora.pdf>
- **R2** — Verbitski và cộng sự, *Amazon Aurora: On Avoiding Distributed Consensus…*, SIGMOD 2018: <https://www.cs.purdue.edu/homes/bb/cs542-20Spr/readings/impl/sigmod-18-amazon-aurora-avoiding-consensus.pdf>
- **R3** — Aurora storage and reliability: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Overview.StorageReliability.html>
- **R4** — Neon architecture overview: <https://neon.com/docs/introduction/architecture-overview>
- **R5** — Neon, `docs/walservice.md`: <https://raw.githubusercontent.com/neondatabase/neon/main/docs/walservice.md>
- **R6** — Neon, `docs/pageserver-storage.md`: <https://raw.githubusercontent.com/neondatabase/neon/main/docs/pageserver-storage.md>
- **R7** — Neon, `docs/safekeeper-protocol.md`: <https://raw.githubusercontent.com/neondatabase/neon/main/docs/safekeeper-protocol.md>
- **R8** — High availability for Amazon Aurora: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.AuroraHighAvailability.html>
- **R9** — Neon glossary: <https://raw.githubusercontent.com/neondatabase/neon/main/docs/glossary.md>
- **R10** — Antonopoulos và cộng sự, *Socrates*, SIGMOD 2019: <https://www.microsoft.com/en-us/research/uploads/prod/2019/05/socrates.pdf>

> [!note] Lưu ý trung thực
> (1) Các mục đánh ◇ là kiến thức nền chưa đối chiếu trong đợt này: full-page write/double-write ở mục 1, cách xếp full/tail theo AZ, undo sau recovery, cache DNS của JVM, cách đọc điều kiện eviction ở mục 2.4. (2) Các phần "Thực tế", "Đo" và lab trong mục 4 và 5 là khuyến nghị kỹ thuật của tác giả bài, không phải phát biểu của vendor. (3) Paper 2017/2018 có thể đã khác cách Aurora chạy hiện nay. (4) Đọc trang web qua công cụ trả bản tóm lược; riêng tài liệu Neon trên GitHub được tải nguyên văn. (5) Không lab nào được chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
