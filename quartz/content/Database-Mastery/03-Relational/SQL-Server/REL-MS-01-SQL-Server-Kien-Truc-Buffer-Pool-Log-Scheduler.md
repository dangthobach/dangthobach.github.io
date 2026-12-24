---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, sql-server, relational, buffer-pool, transaction-log, sqlos, scheduler, checkpoint, adr, learning]
aliases: [SQL Server architecture, SQL Server buffer pool, SQL Server transaction log, VLF, SQLOS scheduler, indirect checkpoint]
---

# REL-MS-01 — SQL Server: buffer pool, transaction log và scheduler

> **Bài này dành cho ai?** Bạn nắm vững PostgreSQL (shared buffers, WAL, checkpoint, một process cho mỗi kết nối) và muốn hiểu SQL Server làm ba việc đó khác ra sao: giữ page trong bộ nhớ, làm cho commit bền, và chia CPU cho hàng nghìn yêu cầu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bản đồ tổng: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một `UPDATE` đã commit nằm ở đâu trên đĩa, và phần nào vẫn chỉ ở trong bộ nhớ?
> 2. Vì sao log của một database có thể đầy dù đã bật recovery model `SIMPLE`?
> 3. Checkpoint, lazy writer và eager write khác nhau ở mục đích nào?
> 4. Vì sao một máy còn dư CPU vẫn có thể "đứng hình", không nhận thêm truy vấn?
> 5. Khi một wait kéo dài, làm sao tách phần chờ tài nguyên khỏi phần chờ CPU?
> 6. Accelerated Database Recovery đổi cơ chế undo thế nào và phải trả giá gì?

> [!summary] TL;DR (8 dòng)
> 1. SQL Server là **một process đa luồng**; lớp **SQLOS** tự quản lý bộ nhớ và lập lịch.
> 2. Đơn vị dữ liệu là **page 8 KB**; mọi đọc ghi đi qua **buffer pool**.
> 3. Luật **write-ahead logging**: log tới đĩa trước, data page tới đĩa sau.
> 4. Log là **vòng các VLF**; chỗ chỉ được tái dùng khi không còn ai cần phần log đó.
> 5. **Indirect checkpoint** (mặc định cho database mới từ 2016, mục tiêu 1 phút) giới hạn thời gian redo.
> 6. Scheduler **hợp tác**: worker chạy tối đa 4 ms rồi tự nhường; số worker có trần.
> 7. Recovery cổ điển undo lâu theo tuổi transaction; **ADR** giữ phiên bản hàng trong chính database để undo gần như tức thì.
> 8. Chẩn đoán bắt đầu từ câu hỏi: task đang chạy, chờ CPU, hay chờ tài nguyên?

---

## 0. Ẩn dụ: quầy bếp, sổ ghi món và đầu bếp

Bếp có **mặt bàn** (buffer pool) để nguyên liệu đang dùng, **kho** (data file) ở xa, và **cuốn sổ** (transaction log) ghi liên tục mọi thay đổi. Đầu bếp báo "xong món" chỉ sau khi dòng ghi đã vào sổ, chưa cần cất gì vào kho. Mỗi **bếp lò** (scheduler) tại một thời điểm chỉ một người đứng; ai phải đợi nguyên liệu thì rời lò cho người khác.

| Trong bếp | Trong SQL Server |
|---|---|
| Mặt bàn | Buffer pool |
| Kho | Data file `.mdf`, `.ndf` |
| Sổ ghi nối tiếp | Transaction log `.ldf` |
| Định kỳ cất đồ vào kho | Checkpoint |
| Dọn bàn vì hết chỗ | Lazy writer |
| Bếp lò | Scheduler |
| Đầu bếp | Worker thread |

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản chính hiện hành là **SQL Server 2025 (17.x)**; Cumulative Update 11 phát hành 2026-11-12, build 17.0.5065.9. [C1]
> - Nguồn cơ chế là tài liệu Microsoft Learn, đọc ở view `sql-server-ver17`.
> - Azure SQL Database và Managed Instance dùng chung engine nhưng khác mặc định (ví dụ ADR luôn bật). Bài nói về bản cài đặt (box product) nếu không ghi khác.

Các chủ đề có bài riêng trong đề cương và chỉ được chạm tới ở đây: page, extent và allocation map (REL-MS-09); memory grant và parallelism (REL-MS-10); tempdb (REL-MS-06); backup và log chain (REL-MS-07).

---

## 2. Toàn cảnh: ba tầng

```
 Client (TDS) ──► Relational engine   parser → optimizer → executor
                      │
                      ▼
                  Storage engine      access method · lock · log · buffer manager
                      │
                      ▼
                  SQLOS               scheduler · memory · wait · I/O bất đồng bộ
                      │
                      ▼
                  Windows / Linux
```

◇ Cách chia ba tầng là mô hình giải thích phổ biến (sách *SQL Server Internals*), không phải ranh giới có API công khai.

Khác biệt nền tảng so với PostgreSQL: PostgreSQL tạo **một process cho mỗi kết nối** và để hệ điều hành lập lịch. ◇ SQL Server chạy **một process**, và một *request* được tách thành một hay nhiều **task**; mỗi task chạy trên một **worker** (biểu diễn logic của thread hệ điều hành), worker gắn vào một **scheduler**. [T1] Kết nối nhàn rỗi vì thế không giữ thread riêng cho mình. [T1]

---

## 3. Buffer pool

### 3.1 Cấu trúc

Buffer pool giữ các page đọc từ database. Mỗi buffer là 8 KB, đúng bằng một page. [M1] Lúc khởi động, engine đặt trước một vùng địa chỉ ảo theo *memory target* nhưng chỉ commit bộ nhớ vật lý khi tải cần; trong giai đoạn *ramp-up* nó biến một yêu cầu đọc đơn thành đọc cả extent 8 page để làm nóng nhanh. [M1] Vì thế một instance vừa khởi động có số physical read và kiểu I/O khác hẳn lúc đã chạy ổn định.

Hai chỉ số trong `sys.dm_os_sys_info` cho biết mục tiêu và mức đã commit: `committed_target_kb`, `committed_kb`. [M1]

`max server memory` giới hạn trên cho buffer pool **và các cache khác** của engine; mặc định là 2.147.483.647 MB, tức gần như không giới hạn. [M1] Thread stack và cấp phát trực tiếp từ Windows nằm ngoài giới hạn này. [M1] Edition cũng đặt trần: Standard của SQL Server 2025 là 256 GB cho buffer pool, so với 128 GB ở các bản trước. [M1]

### 3.2 Đọc: logical, physical, read-ahead

Mỗi lần engine hỏi buffer pool một page là một **logical read**; nếu page chưa có, một **physical read** nạp nó trước. [R1] Với scan, **read-ahead** đọc trước theo kế hoạch thực thi, tối đa 64 page liên tiếp (512 KB) của một file trong một lần scatter-gather vào các buffer không nhất thiết liền nhau. [R1] Enterprise prefetch mạnh hơn các edition khác và mức này không cấu hình được. [R1]

Hệ quả khi đo: cùng một plan, số logical read là thước đo ổn định của công việc; physical read và thời gian phụ thuộc cache đang nóng hay nguội.

### 3.3 Ghi: ba lý do một dirty page rời bộ nhớ

![[Database-Mastery/assets/dbm-rel-ms-01-duong-ghi.svg]]

Sửa dữ liệu chỉ sửa page trong bộ nhớ (đánh dấu **dirty**) và thêm log record vào log cache. [L1] Page được ghi ra data file sau, bởi: [W1]

| Đường ghi | Mục đích | Kích hoạt bởi |
|---|---|---|
| **Checkpoint** | Giới hạn khối lượng redo khi crash | Thời gian, lượng log, lệnh `CHECKPOINT`, backup, thêm hoặc bớt file, shutdown |
| **Lazy writer** | Giữ đủ buffer trống | Áp lực bộ nhớ; loại page ít dùng, ghi trước nếu dirty |
| **Eager write** | Không để thao tác minimal logging dồn dirty page | `BULK INSERT`, `SELECT INTO` |

Cả ba dùng I/O bất đồng bộ. [W1] Khi ghi một page, buffer manager tìm các page dirty kề nó (page ID liên tiếp cùng file) để gộp vào một **gather write**, dừng khi gặp page sạch, đủ 32 page, gặp page mà log tới LSN của nó chưa được flush, hoặc không latch được page ngay. [W1] Điều kiện thứ ba chính là luật WAL được cưỡng chế ngay trong đường ghi.

Chính sách chọn page để loại: tài liệu chỉ nói lazy writer bỏ các page ít được dùng. [W1] ◇ Các sách internals mô tả đó là xấp xỉ LRU-K (K=2) kết hợp bộ đếm kiểu clock; tôi không tìm thấy nguồn chính thức hiện hành cho chi tiết này.

So với PostgreSQL: shared buffers thường chỉ chiếm một phần RAM và dựa vào page cache của hệ điều hành; SQL Server đọc ghi data file bỏ qua cache hệ điều hành nên buffer pool là tầng cache chính và được cấp phần lớn RAM. ◇

---

## 4. Transaction log

### 4.1 LSN, log block, VLF

Mỗi log record mang một **LSN** tăng dần, có cấu trúc ba phần `VLF : log block : record`. [L1] Log record của một transaction nối ngược với nhau để rollback đi lùi nhanh. [L1]

Đơn vị I/O của log là **log block**: bội số của 512 byte, tối đa 60 KB; record căn theo 4 byte. [L1] Commit của một transaction nhỏ có thể chỉ đẩy một block vài KB; nhiều commit đồng thời lấp đầy block hơn nên chia nhau một lần ghi. ◇ (đó là group commit, tài liệu tôi đọc không dùng từ này).

File log vật lý được chia thành các **virtual log file (VLF)**. Số VLF mới tạo khi file lớn lên được quyết định như sau [L1]:

| Điều kiện lần tăng | Số VLF |
|---|---|
| Nhỏ hơn 1/8 kích thước log hiện tại (2014+) | 1 |
| Ngược lại, tới 64 MB | 4 (từ SQL Server 2022 và Azure SQL: 1) |
| 64 MB đến 1 GB | 8 |
| Trên 1 GB | 16 |

Hàng trăm nghìn VLF làm recovery, restore, attach chậm và gây trễ cho replication, CDC và redo của availability group; khuyến nghị giữ ở mức vài nghìn là tối đa. [L1]

### 4.2 Write-ahead logging và commit

Luật WAL: không data page nào được ghi ra đĩa trước log record tương ứng. [L1] Log buffer được flush khi một transaction commit hoặc khi buffer đầy. [L1] Commit bền chỉ tốn một lần ghi **tuần tự** vào log, không phải ghi các page đã sửa rải rác.

**Delayed durability** nới chính bước này: commit trả về trước khi log tới đĩa; dữ liệu được đẩy theo lô khi có transaction bền khác commit, khi gọi `sp_flush_log`, hoặc theo nhịp của engine (không có bảo đảm cứng). [D1] Đổi lại, crash hay kể cả shutdown có kế hoạch có thể làm mất transaction đã báo thành công; khôi phục vẫn nhất quán. [D1] Cấu hình ở mức database (`DISABLED` là mặc định, `ALLOWED`, `FORCED`), atomic block, hoặc từng `COMMIT`; giao dịch cross-database và phân tán luôn bền hoàn toàn. [D1] Tương tự `synchronous_commit = off` của PostgreSQL. ◇

### 4.3 Log là vòng tròn: truncation

![[Database-Mastery/assets/dbm-rel-ms-01-vlf.svg]]

**MinLSN** là record cũ nhất còn cần để rollback toàn database; phần log từ đó tới cuối là *active log* và không bao giờ bị cắt. [L1] Truncation giải phóng các VLF trước mốc đó để ghi đè:

- `SIMPLE`: sau checkpoint. [L1]
- `FULL`, `BULK_LOGGED`: sau **log backup**, với điều kiện đã có checkpoint từ lần backup trước. [L1]

Truncation **không thu nhỏ file**; nó chỉ cho phép dùng lại chỗ. Mỗi transaction còn **đặt trước** chỗ log cho khả năng rollback của mình. [L1] Hết chỗ và không tăng được file thì báo lỗi 9002. [L1]

---

## 5. Checkpoint và thời gian khôi phục

Một checkpoint ghi mốc bắt đầu, xác định MinLSN, ghi danh sách transaction đang sửa database, đẩy mọi dirty page và log xuống đĩa, ghi mốc kết thúc và lưu LSN vào boot page. [L1]

Có bốn loại [K1]:

| Loại | Điều khiển |
|---|---|
| Automatic | server option `recovery interval` (phút) |
| Indirect | `TARGET_RECOVERY_TIME` của từng database |
| Manual | `CHECKPOINT [duration]` |
| Internal | backup, snapshot, thêm/bớt file, shutdown |

Từ SQL Server 2016, database **mới** (gồm `model`, `tempdb`) dùng **indirect checkpoint** với mục tiêu 1 phút; database nâng cấp hoặc restore từ bản cũ giữ hành vi automatic cho tới khi bạn đổi. [K1] Indirect checkpoint giữ số dirty page dưới ngưỡng bằng một tiến trình ghi nền chạy liên tục, đổi lại có thể tăng I/O và ảnh hưởng tải OLTP. [K1]

Automatic checkpoint tự ghìm khi độ trễ ghi vượt 50 ms; ở `SIMPLE` nó còn được kích hoạt khi log đầy 70%. [K1]

Performance counter phân biệt ai đang ghi: `Checkpoint pages/sec`, `Background writer pages/sec` (của indirect checkpoint), `Lazy writes/sec`. [P1]

---

## 6. Crash recovery và Accelerated Database Recovery

### 6.1 Cổ điển

Sau crash, engine **roll forward** các thay đổi đã log nhưng chưa tới data file, rồi **roll back** các transaction chưa hoàn tất. [L1] Cả hai theo mô hình ARIES gồm analysis, redo, undo. ◇ Hai hệ quả:

- Redo phụ thuộc khoảng cách tới checkpoint.
- Undo phụ thuộc **khối lượng công việc của transaction dài nhất** đang dở. Giết một `UPDATE` đã chạy ba giờ thì rollback cũng có thể mất hàng giờ.

Transaction mở lâu còn giữ MinLSN đứng yên, làm log phình và recovery vượt `recovery interval`, kể cả ở `SIMPLE`. [L1]

### 6.2 ADR

ADR (từ SQL Server 2019) đổi công thức [A1]:

- **PVS (persistent version store):** phiên bản cũ của hàng được lưu **ngay trong database đó**, trên chính data page hoặc trong bảng hệ thống riêng.
- **Logical revert:** transaction bị huỷ chỉ cần được đánh dấu; người đọc lấy phiên bản đúng từ PVS, lock được thả ngay.
- **SLOG:** luồng log phụ trong bộ nhớ cho các thao tác không có phiên bản (ví dụ lock của DDL, vô hiệu hoá metadata).
- **Cleaner:** tiến trình nền dọn phiên bản không còn cần.

Redo lúc khôi phục chỉ cần đi từ checkpoint gần nhất (cộng phần SLOG), undo gần như tức thì, và log được cắt tích cực hơn. [A1] Azure SQL luôn bật; SQL Server 2025 cho bật thêm ADR trong `tempdb`. [A1] ◇ Ở bản cài đặt, ADR mặc định tắt cho user database và bật bằng `ALTER DATABASE ... SET ACCELERATED_DATABASE_RECOVERY = ON`.

Ý tưởng này đưa SQL Server về gần PostgreSQL: rollback rẻ vì phiên bản cũ còn đó, đổi lại cần một tiến trình dọn rác và không gian trong database. ◇

---

## 7. SQLOS scheduler

![[Database-Mastery/assets/dbm-rel-ms-01-scheduler.svg]]

Mỗi CPU logic ứng với một **scheduler**; tại một thời điểm một scheduler chạy đúng một worker. Lập lịch **hợp tác** (non-preemptive): worker có quantum tối đa 4 ms rồi **tự nhường**. [T1] Ba trạng thái quan trọng:

- **RUNNING**: đang giữ CPU.
- **SUSPENDED**: chờ tài nguyên (lock, latch, I/O...). [T1]
- **RUNNABLE**: đủ điều kiện chạy, xếp hàng FIFO chờ CPU. [T1]

Từ 2016, **Large Deficit First** theo dõi mức dùng quantum để một worker không chiếm scheduler. [T1]

Vì sao tự lập lịch? Engine biết điểm nào an toàn để nhường, và chuyển ngữ cảnh ở mức user rẻ hơn để kernel cắt ngang giữa lúc đang giữ tài nguyên. ◇

### 7.1 Trần số worker

`max worker threads` để 0 thì engine tự tính lúc khởi động. Với máy 64-bit từ 2016 SP2/2017 [W2]:

| CPU logic | 4 trở xuống | 8 | 16 | 32 | 64 | 128 | 256 |
|---|---|---|---|---|---|---|---|
| Worker | 512 | 576 | 704 | 960 | 1472 | 4480 | 8576 |

Công thức: 512 cộng 16 cho mỗi CPU vượt quá 4 (tới 64 CPU); trên 64 CPU hệ số là 32. [W2]

### 7.2 Request song song

Request song song có một task cha điều phối và các task con; số worker giữ chỗ là `số nhánh đồng thời × DOP lúc chạy` (không tính cha), nên `MAXDOP 8` với hai nhánh cần 16 worker con. [T1] Đây là lý do một ít truy vấn song song lớn có thể ăn hết worker nhanh hơn hàng trăm truy vấn nhỏ.

---

## 8. Những vấn đề hóc búa

### 8.1 Log đầy dù "đã backup" hoặc đang ở SIMPLE

**Hiện tượng.** Lỗi 9002, file `.ldf` chiếm hết đĩa.

**Cơ chế.** Truncation bị một thứ giữ MinLSN hoặc VLF: transaction mở lâu, chưa có log backup (ở `FULL`), replication chưa chuyển log đi [L1]; ◇ tương tự với secondary của availability group tụt lại, hoặc CDC.

**Đo.** ◇ `SELECT name, log_reuse_wait_desc FROM sys.databases;` cho giá trị như `LOG_BACKUP`, `ACTIVE_TRANSACTION`, `AVAILABILITY_REPLICA`, `REPLICATION`, `CHECKPOINT`. `DBCC OPENTRAN` chỉ transaction cũ nhất. `sys.dm_db_log_info` liệt kê VLF và trạng thái.

**Xử lý.** Sửa đúng nguyên nhân: chạy log backup, commit hoặc kill transaction, sửa replica. **Không** chuyển sang `SIMPLE` như thuốc chữa: nó cắt log chain và mất khả năng point-in-time restore. Sau khi giải quyết mới shrink rồi cấp lại kích thước hợp lý một lần để gom VLF, sau khi đã có backup hợp lệ. [L1]

**Giới hạn.** ADR giúp cắt log dù có transaction dài [A1], nhưng không giúp khi nguyên nhân là chưa backup log hay consumer tụt lại.

### 8.2 Database `FULL` nhưng không ai backup log

**Hiện tượng.** Log tăng đều mãi, mọi transaction đều ngắn.

**Cơ chế.** Ở `FULL`, chỉ log backup mới giải phóng log; full backup không làm việc đó. [L1] ◇ Một database mới đặt `FULL` vẫn hành xử như `SIMPLE` cho tới full backup đầu tiên, nên sự cố thường xuất hiện đúng sau khi ai đó thiết lập full backup.

**Xử lý.** Lập lịch log backup (tài liệu gợi ý 15 đến 30 phút có thể đủ, thường xuyên hơn giảm mất mát và giảm cỡ mỗi bản) [L1], hoặc chủ động chọn `SIMPLE` nếu chấp nhận chỉ khôi phục tới bản full/differential cuối.

### 8.3 Cạn worker (THREADPOOL)

**Hiện tượng.** Kết nối mới treo hoặc timeout, CPU có khi rất thấp.

**Cơ chế.** Chuỗi blocking khiến hàng trăm request ngồi SUSPENDED nhưng vẫn giữ worker; khi chạm trần, request mới không có worker để chạy. Tài liệu mô tả server có vẻ không phản hồi khi mọi worker bận, và khuyên vào bằng **Dedicated Administrator Connection** để kill. [W2]

**Đo.** ◇ Wait type `THREADPOOL`; `sys.dm_os_schedulers.work_queue_count` lớn hơn 0.

**Xử lý.** Tìm đầu chuỗi blocking trước (xem REL-MS-02). Giới hạn `MAXDOP`, giới hạn connection pool phía ứng dụng. Tăng `max worker threads` chỉ khi đã loại các nguyên nhân trên; tài liệu lưu ý vấn đề hiệu năng thường không phải do thiếu worker mà do những chờ khác như I/O. [T1] Nếu đặt tay, giá trị phải ít nhất gấp 7 lần số CPU. [T1]

### 8.4 Chờ CPU ẩn trong số liệu wait

**Hiện tượng.** Mọi wait type đều "cao", ai cũng đổ cho đĩa hay lock.

**Cơ chế.** `wait_time_ms` gồm cả `signal_wait_time_ms`, là khoảng từ lúc worker được đánh thức tới lúc thực sự chạy. [S1] Nếu CPU bão hoà, worker nhận được tài nguyên rồi vẫn xếp hàng RUNNABLE, thời gian đó bị tính vào wait của tài nguyên.

**Đo.** Tính `resource = wait_time_ms - signal_wait_time_ms` và tỉ lệ signal trên tổng; kèm `runnable_tasks_count` ◇. Số liệu `sys.dm_os_wait_stats` là tích luỹ từ lúc khởi động, nên lấy hai ảnh chụp rồi trừ.

**Xử lý.** Signal cao thì giảm công việc CPU (plan, compile, parallelism) hoặc thêm CPU; resource cao thì đi theo wait type cụ thể.

### 8.5 Commit chậm vì log (WRITELOG)

**Hiện tượng.** Thông lượng ghi kẹt, CPU thấp, wait `WRITELOG` đứng đầu ◇.

**Cơ chế.** Mỗi commit bền phải chờ log block tới đĩa. [L1] Nhiều transaction một-hàng tuần tự trên một phiên tương đương một chuỗi ghi đồng bộ, thông lượng bị chặn bởi độ trễ một lần ghi.

**Đo.** ◇ `sys.dm_io_virtual_file_stats` cho file log: `io_stall_write_ms / num_of_writes`; `num_of_bytes_written / num_of_writes` cho biết block trung bình.

**Xử lý.** Gộp nhiều thay đổi vào một transaction có biên rõ ràng (đừng quá lớn, xem 8.1); đặt log trên thiết bị độ trễ thấp; cân nhắc delayed durability chỉ khi nghiệp vụ chấp nhận mất dữ liệu [D1]; bỏ index thừa vì mỗi index thêm log.

### 8.6 "Page life expectancy tụt" và memory pressure

**Hiện tượng.** PLE rơi đột ngột, physical read tăng vọt.

**Cơ chế.** PLE là số giây một page dự kiến ở lại buffer pool khi không được tham chiếu [P1]. Một scan lớn, rebuild index, hay memory grant khổng lồ đẩy page ra. ◇ Trên máy NUMA mỗi node có PLE riêng, số tổng che mất node đang khổ.

**Đo.** Nhìn xu hướng cùng `Free list stalls/sec` (yêu cầu phải chờ page trống) và `Lazy writes/sec`. [P1] ◇ Ngưỡng "300 giây" lan truyền từ thời máy vài GB RAM; đừng dùng làm ngưỡng cảnh báo tuyệt đối.

**Xử lý.** Tìm truy vấn đọc nhiều nhất và sửa index trước khi thêm RAM. Đặt `max server memory` để chừa bộ nhớ cho hệ điều hành và phần ngoài giới hạn (thread stack). [M1]

---

## 9. Phòng thí nghiệm

> [!warning] Các lab dưới đây CHƯA được chạy
> Môi trường viết bài không chạy SQL Server. Kết quả ghi là **kỳ vọng theo tài liệu**. Chạy trên instance thử (Developer edition), không chạy trên production.

**Lab 1 — Xem VLF và lý do log không tái dùng.**

```sql
CREATE DATABASE LabLog;
ALTER DATABASE LabLog SET RECOVERY FULL;
BACKUP DATABASE LabLog TO DISK = 'NUL';        -- chỉ để lab: bắt đầu log chain
USE LabLog;
CREATE TABLE dbo.t (id int IDENTITY PRIMARY KEY, pad char(4000) NOT NULL DEFAULT 'x');
INSERT dbo.t DEFAULT VALUES;
GO 20000
SELECT COUNT(*) AS vlf, SUM(CASE WHEN vlf_active = 1 THEN 1 ELSE 0 END) AS active
FROM sys.dm_db_log_info(DB_ID());
SELECT log_reuse_wait_desc FROM sys.databases WHERE name = 'LabLog';   -- kỳ vọng LOG_BACKUP
BACKUP LOG LabLog TO DISK = 'NUL';             -- KHÔNG làm vậy trên production
CHECKPOINT;
```

**Lab 2 — Transaction mở giữ log.** Ở phiên A: `BEGIN TRAN; UPDATE TOP (1) dbo.t SET pad='y';` và để đó. Ở phiên B lặp insert rồi log backup. Kỳ vọng: `log_reuse_wait_desc = ACTIVE_TRANSACTION`, số VLF active không giảm.

**Lab 3 — Chi phí commit từng hàng.** Chèn 50.000 hàng một lần mỗi hàng một autocommit, rồi chèn lại trong một transaction; so `sys.dm_io_virtual_file_stats(DB_ID(), 2)` trước và sau. Kỳ vọng: số lần ghi log giảm mạnh và byte trung bình mỗi lần ghi tăng ở lần hai.

**Lab 4 — Rollback có và không ADR.** `UPDATE` cả bảng trong transaction, đo thời gian `ROLLBACK`; bật `ACCELERATED_DATABASE_RECOVERY = ON` rồi lặp lại. Kỳ vọng: lần hai rollback gần như tức thì, đổi lại database lớn hơn vì PVS.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Commit xong thì dữ liệu đã nằm trong data file"
> Chỉ log chắc chắn đã bền. Data page đi sau bằng checkpoint hoặc lazy writer. [L1][W1]

> [!question]- "`SIMPLE` thì log không bao giờ đầy"
> Transaction mở lâu vẫn giữ MinLSN. [L1]

> [!question]- "Full backup làm log được cắt"
> Ở `FULL`, việc đó là của log backup. [L1]

> [!question]- "Checkpoint là thứ làm commit bền"
> Không. Checkpoint rút ngắn recovery; tính bền đến từ log flush. [L1]

> [!question]- "SQL Server dùng gần hết RAM là rò rỉ bộ nhớ"
> Buffer pool giữ page theo thiết kế, tới mức `max server memory`. [M1]

> [!question]- "Tăng `max worker threads` sẽ chữa được blocking"
> Chỉ cho phép nhiều request cùng ngồi chờ hơn. [T1]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Server mất điện ngay sau khi client nhận "commit thành công". Page đã sửa chưa ra data file. Có mất dữ liệu không?
> Không, nếu commit bền hoàn toàn: log đã trên đĩa, redo dựng lại page. Với delayed durability thì có thể mất.

> [!question]- Câu 2. Máy 16 CPU logic, chưa đổi cấu hình. Trần worker là bao nhiêu?
> 512 + (16 − 4) × 16 = 704.

> [!question]- Câu 3. Một wait có `wait_time_ms` 100.000 và `signal_wait_time_ms` 60.000. Kết luận?
> 60% thời gian là chờ CPU sau khi tài nguyên đã sẵn sàng; nút thắt chính là CPU chứ không phải tài nguyên mang tên wait đó.

> [!question]- Câu 4. Vì sao lazy writer vẫn chạy khi checkpoint đã ghi đều?
> Mục đích khác: checkpoint giới hạn redo; lazy writer tạo buffer trống và có thể loại cả page sạch.

> [!question]- Câu 5. ADR làm undo nhanh bằng cách nào và chi phí ở đâu?
> Giữ phiên bản hàng trong PVS của chính database nên rollback là đánh dấu logic; chi phí là không gian, ghi thêm và tiến trình cleaner.

---

## 12. Checklist thực hành

- [ ] `max server memory` được đặt tường minh.
- [ ] Mỗi database `FULL` có lịch log backup và cảnh báo khi trễ.
- [ ] Theo dõi `log_reuse_wait_desc` và tuổi transaction cũ nhất.
- [ ] File log được cấp sẵn kích thước; số VLF ở mức vài nghìn trở xuống.
- [ ] Biết database nào còn `TARGET_RECOVERY_TIME = 0` sau nâng cấp.
- [ ] Bật DAC từ xa nếu quy trình sự cố cần, và đã thử đăng nhập bằng nó.
- [ ] Đọc wait stats bằng hiệu hai ảnh chụp, tách signal wait.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Buffer 8 KB, memory target, ramp-up, `max server memory` và mặc định, trần Standard | M1 |
| Request, task, worker, quantum 4 ms, LDF, RUNNABLE/SUSPENDED, giữ chỗ worker song song, tối thiểu 7 × CPU | T1 |
| Bảng và công thức max worker threads, DAC | W2 |
| Lazy writer, eager write, checkpoint, gather write 32 page | W1 |
| Logical/physical read, read-ahead 64 page | R1 |
| LSN, log block 60 KB, công thức VLF, WAL, MinLSN, truncation, lỗi 9002, các bước checkpoint, roll forward/back | L1 |
| Loại checkpoint, indirect mặc định 1 phút, 50 ms, 70% | K1 |
| ADR: PVS, logical revert, SLOG, cleaner, ADR trong tempdb | A1 |
| Delayed durability | D1 |
| Định nghĩa `wait_time_ms`, `signal_wait_time_ms` | S1 |
| Page life expectancy, Free list stalls, Lazy writes, Background writer pages | P1 |
| SQL Server 2025 CU11 | C1 |

### Danh mục nguồn

- **M1** https://learn.microsoft.com/en-us/sql/relational-databases/memory-management-architecture-guide?view=sql-server-ver17
- **T1** https://learn.microsoft.com/en-us/sql/relational-databases/thread-and-task-architecture-guide?view=sql-server-ver17
- **W2** https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option?view=sql-server-ver17
- **W1** https://learn.microsoft.com/en-us/sql/relational-databases/writing-pages?view=sql-server-ver17
- **R1** https://learn.microsoft.com/en-us/sql/relational-databases/reading-pages?view=sql-server-ver17
- **L1** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-log-architecture-and-management-guide?view=sql-server-ver17
- **K1** https://learn.microsoft.com/en-us/sql/relational-databases/logs/database-checkpoints-sql-server?view=sql-server-ver17
- **A1** https://learn.microsoft.com/en-us/sql/relational-databases/accelerated-database-recovery-concepts?view=sql-server-ver17
- **D1** https://learn.microsoft.com/en-us/sql/relational-databases/logs/control-transaction-durability?view=sql-server-ver17
- **S1** https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-objects/sys-dm-os-wait-stats-transact-sql?view=sql-server-ver17
- **P1** https://learn.microsoft.com/en-us/sql/relational-databases/performance-monitor/sql-server-buffer-manager-object?view=sql-server-ver17
- **C1** https://support.microsoft.com/en-us/help/5129223

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Mục đánh dấu ◇ và các so sánh với PostgreSQL là kiến thức nền chưa đối chiếu trong đợt này: mô hình ba tầng, LRU-K, group commit, ADR mặc định tắt trên bản cài đặt, tên và ý nghĩa các wait type `WRITELOG`/`THREADPOOL`, các cột DMV được gắn ◇. (3) Trang wait stats chỉ được đọc phần đầu (định nghĩa cột), chưa đọc mô tả từng wait type.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
