---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, sql-server, relational, sqlos, memory-grant, parallelism, maxdop, scheduler, wait-stats, learning]
aliases: [SQLOS, SQL Server scheduler, memory grant, RESOURCE_SEMAPHORE, THREADPOOL, CXPACKET, MAXDOP, max server memory]
---

# REL-MS-10 — SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism

> **Bài này dành cho ai?** Bạn quen mô hình một process một connection của PostgreSQL và cần hiểu vì sao SQL Server lại nói về worker, scheduler, grant và `CXPACKET`.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bài cùng track: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Request, task, worker, scheduler khác nhau thế nào?
> 2. Signal wait cho biết điều gì mà wait time không cho biết?
> 3. Vì sao một truy vấn MAXDOP 8 có thể chiếm 17 worker trở lên?
> 4. `max server memory` không bao gồm những gì?
> 5. Vì sao một truy vấn trả 10 dòng vẫn có thể phải xếp hàng chờ memory?
> 6. Thấy `CXPACKET` đứng đầu thì có nên đặt MAXDOP = 1?

> [!summary] TL;DR
> 1. **SQLOS** tự lập lịch kiểu cooperative: mỗi scheduler gắn một CPU logic, mỗi lúc một worker chạy, quantum tối đa 4 ms.
> 2. Số **worker** có hạn (`max worker threads`); hết worker thì task mới đợi `THREADPOOL`.
> 3. **MAXDOP giới hạn theo task trên mỗi branch**, không phải theo truy vấn.
> 4. Sort và hash phải có **memory grant** trước khi chạy; thiếu thì xếp hàng `RESOURCE_SEMAPHORE`, ước lượng sai thì tràn `tempdb` hoặc giữ thừa.
> 5. `max server memory` không gồm thread stack và cấp phát ngoài memory manager.
> 6. Wait về parallelism là triệu chứng: xem plan và độ lệch dữ liệu trước khi đổi cấu hình.

---

## 0. Ẩn dụ: bếp nhà hàng

Mỗi bếp (scheduler) chỉ một người đứng nấu tại một thời điểm và tự nhường sau một lát ngắn. Đầu bếp (worker) có số lượng cố định. Món lớn được chia cho nhiều người (parallelism). Trước khi nấu món cần nồi lớn (sort, hash), phải mượn nồi (memory grant); hết nồi thì đứng chờ, dù bếp đang rảnh.

---

## 1. Request, task, worker, scheduler

| Khái niệm | Là gì [TTA] |
|---|---|
| Request | Một query hoặc batch (cả tác vụ hệ thống như checkpoint) |
| Task | Đơn vị công việc của request; truy vấn serial có một task active, song song có task cha và nhiều task con |
| Worker | Biểu diễn logic của một OS thread; mỗi task active gắn một worker |
| Scheduler (SOS) | Quản lý các worker cần CPU; mỗi scheduler ánh xạ một CPU logic |

Lập lịch là **cooperative**: worker chạy tối đa một quantum 4 ms rồi phải nhường. Từ SQL Server 2016, cơ chế Large Deficit First theo dõi mức dùng quantum để một worker dài hơi không lấn các worker ngắn. [TTA]

So với PostgreSQL ◇: PostgreSQL giao mỗi backend process cho kernel lập lịch. SQL Server chủ động nhường CPU trong user mode, nên nó đo được chính xác ai đang chờ cái gì, kể cả chờ CPU.

![[Database-Mastery/assets/dbm-rel-ms-10-trang-thai-worker.svg]]

### 1.1 Signal wait

`wait_time_ms` của một wait type **đã bao gồm** `signal_wait_time_ms`, là khoảng từ lúc được signal tới lúc thật sự chạy. [WS] Tỷ lệ signal cao nghĩa là tài nguyên đã có nhưng phải xếp hàng chờ CPU.

### 1.2 Giới hạn worker

`max worker threads` mặc định 0 (tự tính). Trên máy 64-bit, SQL Server 2016 SP2 trở lên [MWT]:

| CPU logic | Công thức | Ví dụ |
|---|---|---|
| ≤ 4 | 512 | 512 |
| 5–64 | 512 + (CPU − 4) × 16 | 16 CPU → 704 |
| > 64 | 512 + (CPU − 4) × 32 | 128 CPU → 4480 |

Mỗi thread x64 dùng stack 2.048 KB, không tính vào `max server memory`. [MMA] 704 worker là khoảng 1,4 GB nếu dùng hết stack dự trữ (phép tính từ hai con số trên; lượng commit thực tế có thể thấp hơn).

Khi hết worker, task chờ `THREADPOOL`, kể cả việc đăng nhập mới. Nguyên nhân phổ biến nhất theo tài liệu là các batch chạy lâu bất thường giữ worker. [WS] Tài liệu cũng khuyên tìm gốc trước khi tăng cấu hình. [TTA]

---

## 2. Bộ nhớ

![[Database-Mastery/assets/dbm-rel-ms-10-bo-nho-grant.svg]]

### 2.1 Buffer pool và memory manager

Buffer pool là tập buffer 8 KB, chiếm phần lớn bộ nhớ. Page ở lại tới khi cần chỗ; chỉ page đã sửa mới được ghi về đĩa. Khi khởi động, engine đặt chỗ không gian địa chỉ nhưng chỉ commit theo tải; trong giai đoạn ramp-up, một yêu cầu đọc một page được nâng thành đọc cả 8 page. [MMA]

Buffer pool nhận biết NUMA. Page được bảo vệ bằng checksum (mặc định) tính lúc ghi và kiểm lúc đọc; đọc lỗi được thử lại bốn lần trước khi báo lỗi 824. [MMA]

So với PostgreSQL ◇: không có tầng double buffering kiểu shared buffers cộng page cache; data file được mở không qua cache của OS, nên buffer pool được cấp gần hết RAM.

### 2.2 `max server memory` bao gồm gì

Gồm: buffer pool, compile memory, mọi cache, **query memory grant**, lock manager, CLR (tức các memory clerk). **Không gồm**: thread stack và các cấp phát Windows trực tiếp (DLL ngoài, linked server provider, extended procedure). [MMA] Engine còn có thể commit vượt nhẹ trong chốc lát khi phân mảnh, rồi Resource Monitor kéo về. [MMA]

Mặc định là 2.147.483.647 MB, tức không giới hạn thực tế; nếu cấp quyền Lock pages in memory, Microsoft khuyến nghị mạnh đặt giá trị cụ thể. [MMA] Standard edition bị trần buffer pool 256 GB ở 2025 và 128 GB ở 2022 trở về trước. [MMA]

Vài kích thước để ước lượng: mỗi lock 64 byte cộng 32 byte mỗi owner; mỗi connection khoảng 3 × network packet size + 94 KB. [MMA] 10 triệu row lock là cỡ 1 GB ((64+32) × 10⁷, phép tính minh hoạ).

---

## 3. Memory grant

Trước khi chạy plan có sort hoặc hash, request xin một **grant** từ query workspace memory. Kích thước dựa trên ước lượng số dòng và độ rộng dòng của optimizer.

| Cột trong `sys.dm_exec_query_memory_grants` [MG] | Nghĩa |
|---|---|
| `required_memory_kb` | tối thiểu để chạy được |
| `ideal_memory_kb` | đủ để mọi thứ nằm trong RAM, theo ước lượng |
| `requested_memory_kb`, `granted_memory_kb` | xin và được |
| `max_used_memory_kb` | đã dùng thật |
| `grant_time IS NULL` | đang xếp hàng |

Quy tắc cần thuộc:

- Đợi grant sinh wait `RESOURCE_SEMAPHORE`. [MMA]
- `query wait` mặc định −1: timeout bằng **25 lần cost ước lượng** (tính bằng giây). Transaction đang chờ có thể giữ lock trong lúc đó. [QW]
- Một request mặc định được tối đa **25%** workspace memory của resource pool (`REQUEST_MAX_MEMORY_GRANT_PERCENT`). [WG]
- **Row mode** không xin thêm được khi đang chạy: thiếu là tràn. **Batch mode** có thể tăng grant tới một ngưỡng nội bộ. [MMA]
- Hash tràn thì chia partition đệ quy; hết mức đệ quy thì **hash bailout** sang thuật toán khác. [MMA]

### 3.1 Memory grant feedback

Plan cache có thể học từ lần chạy trước: grant lớn hơn **2 lần** mức dùng thì tính lại (grant dưới 1 MB bỏ qua); batch mode bị tràn thì tăng. Batch mode cần compatibility level 140, row mode cần 150. SQL Server 2022 thêm percentile (nhìn nhiều lần chạy) và lưu feedback vào Query Store. [MGF]

Feedback bản cũ tự tắt khi nhu cầu dao động do parameter sensitivity; `OPTION (RECOMPILE)` không sinh feedback vì không cache plan. [MGF]

---

## 4. Parallelism

### 4.1 Khi nào plan song song được chọn

Optimizer chỉ xét plan song song khi plan serial vượt **cost threshold for parallelism** (mặc định **5**, tài liệu nói đó chỉ là điểm bắt đầu) và plan song song rẻ hơn. [QPA][CT] Lúc chạy, DOP thực tế còn tuỳ worker rảnh và bộ nhớ; thiếu worker thì DOP bị hạ hoặc chạy serial. [QPA][TTA]

`max degree of parallelism` = 0 cho phép tới 64 CPU. Khuyến nghị từ 2016 [DOP]:

| Cấu hình | MAXDOP |
|---|---|
| 1 NUMA node, ≤ 8 CPU logic | không quá số CPU |
| 1 NUMA node, > 8 | 8 |
| Nhiều node, ≤ 16 CPU mỗi node | không quá số CPU mỗi node |
| Nhiều node, > 16 mỗi node | một nửa số CPU mỗi node, tối đa 16 |

Có thể ghi đè ở query hint, database scoped configuration, workload group. [DOP] SQL Server 2022 thêm **DOP feedback** cho truy vấn lặp lại. [DOP]

### 4.2 Số worker thật sự

![[Database-Mastery/assets/dbm-rel-ms-10-song-song.svg]]

Plan được cắt thành **branch** tại các exchange operator. Số worker giữ chỗ xấp xỉ `số branch chạy đồng thời × DOP`, **chưa kể** worker điều phối. Ví dụ trong tài liệu: MAXDOP 8, 3 branch, 2 chạy đồng thời → 16 worker reserved, tất cả trên cùng một nhóm 8 scheduler. [TTA]

Vì vậy 50 truy vấn như thế cần khoảng 850 worker, vượt 704 của máy 16 CPU. `THREADPOOL` trên hệ OLTP lẫn báo cáo thường bắt đầu từ đây.

### 4.3 Các wait liên quan [WS]

| Wait | Ý nghĩa |
|---|---|
| `CXCONSUMER` | consumer chờ producer gửi dòng; phần bình thường của plan song song |
| `CXPACKET` | đồng bộ tại exchange, khi sản xuất và tiêu thụ dòng |
| `CXSYNC_PORT`, `CXSYNC_CONSUMER` (2022+) | mở, đóng, đồng bộ port; sort dài làm `CXSYNC_PORT` tăng |

---

## 5. Những vấn đề hóc búa

### 5.1 `THREADPOOL`: server "chết" khi CPU còn thấp

**Hiện tượng.** Không đăng nhập được, CPU thấp, disk rảnh.

**Nguyên nhân.** Một head blocker giữ lock; hàng trăm request xếp sau, mỗi cái ôm một worker ở trạng thái SUSPENDED. Cộng vài truy vấn song song, pool worker cạn.

**Phát hiện.** `work_queue_count > 0` trong `sys.dm_os_schedulers` là task đang đợi worker. [SCH] Vào bằng Dedicated Admin Connection, vốn có scheduler riêng ◇, rồi tìm gốc chuỗi block.

```sql
SELECT scheduler_id, current_workers_count, runnable_tasks_count, work_queue_count
FROM sys.dm_os_schedulers WHERE status = N'VISIBLE ONLINE';
```

**Xử lý.** Gỡ head blocker; sau đó sửa transaction dài và timeout ở ứng dụng. Tăng `max worker threads` chỉ dời điểm cạn.

### 5.2 `RESOURCE_SEMAPHORE`: truy vấn nhỏ đứng sau truy vấn tham lam

**Nguyên nhân.** Ước lượng thừa (statistics cũ, cột `nvarchar(4000)` khai rộng làm độ rộng dòng ước lượng lớn ◇) khiến mỗi request xin gần trần 25%. Vài request như vậy là đầy.

**Phát hiện.**

```sql
SELECT session_id, requested_memory_kb/1024 AS req_mb, granted_memory_kb/1024 AS granted_mb,
       max_used_memory_kb/1024 AS used_mb, wait_time_ms, grant_time
FROM sys.dm_exec_query_memory_grants ORDER BY requested_memory_kb DESC;
```

`granted` lớn mà `used` nhỏ là thừa; `grant_time` `NULL` là đang đợi.

**Xử lý.** Sửa ước lượng (statistics, kiểu cột vừa đủ, index cho đúng thứ tự để bỏ sort). Chặn tạm bằng `OPTION (MAX_GRANT_PERCENT = n)` hoặc qua Query Store hint [HINT]; dùng Resource Governor để tách báo cáo khỏi OLTP ◇.

### 5.3 Spill: ước lượng thiếu

**Nguyên nhân.** Parameter sniffing hoặc dữ liệu mới làm ước lượng thấp; row mode không xin thêm được.

**Phát hiện.** Cảnh báo sort/hash trên actual plan; Extended Events `sort_warning`, `hash_warning` ◇; I/O `tempdb` tăng.

**Giới hạn còn lại.** Feedback cần truy vấn chạy lại với cùng plan cache; truy vấn một lần không được hưởng.

### 5.4 `CXPACKET` cao: đừng tắt parallelism ngay

**Cơ chế.** Exchange phân dòng cho các thread. Nếu một giá trị chiếm 90% dữ liệu, một thread làm gần hết, các thread khác đợi. Wait cao là vì **lệch**, không vì parallelism tự thân.

**Phát hiện.** Actual execution plan cho số dòng theo từng thread ở mỗi operator; cộng thêm wait của plan.

**Xử lý theo thứ tự.** (1) index để giảm dữ liệu phải quét; (2) sửa ước lượng và lệch; (3) nâng cost threshold để truy vấn nhỏ chạy serial; (4) hạ MAXDOP cho phạm vi hẹp (hint, database). Tài liệu cũng gợi ý hai cách cuối khi không tối ưu được truy vấn. [WS] MAXDOP 1 toàn server làm chậm cả index build và `DBCC CHECKDB`, vốn chịu cùng cấu hình. [DOP]

### 5.5 `SOS_SCHEDULER_YIELD` và signal wait

Wait này nghĩa là task dùng hết lượt và chờ được chạy lại. Kéo dài thường chỉ ra truy vấn scan nhiều có thể tối ưu. [WS] Nó không có "tài nguyên" để sửa: hãy tìm câu lệnh ăn CPU. Kiểm thêm `runnable_tasks_count`: lớn hơn 0 liên tục là thiếu CPU. [SCH] Trên máy ảo, CPU bị tranh ở hypervisor cũng cho triệu chứng tương tự ◇.

### 5.6 Áp lực bộ nhớ từ ngoài

Resource Monitor theo dõi tín hiệu bộ nhớ của OS và trong tiến trình; khi OS thiếu RAM, engine hạ target và cắt cache. [MMA] Triệu chứng: I/O đọc tăng đột ngột, compile lại nhiều, grant phải đợi.

```sql
SELECT physical_memory_in_use_kb/1024 AS in_use_mb, memory_utilization_percentage,
       process_physical_memory_low, process_virtual_memory_low
FROM sys.dm_os_process_memory;
```

Đặt `max server memory` chừa đủ cho OS, thread stack và tiến trình khác. Nếu OS đã đẩy bộ nhớ SQL Server ra pagefile, errorlog ghi lỗi 17890. [MMA]

---

## 6. Phòng thí nghiệm (tự chạy)

> Script **chưa được chạy**: môi trường viết bài không có SQL Server. Chỉ dùng trên instance thử nghiệm, vì các bước đổi cấu hình toàn instance.

```sql
-- A. grant và spill
CREATE DATABASE lab10;
GO
USE lab10;
CREATE TABLE dbo.t(id int IDENTITY PRIMARY KEY, grp int, pad char(400) DEFAULT 'x');
INSERT dbo.t(grp) SELECT TOP (1000000) ABS(CHECKSUM(NEWID())) % 1000
FROM sys.all_objects a CROSS JOIN sys.all_objects b;
UPDATE STATISTICS dbo.t WITH FULLSCAN;
-- bật Include Actual Execution Plan
SELECT * FROM dbo.t ORDER BY grp, pad OPTION (MAXDOP 1);
SELECT * FROM dbo.t ORDER BY grp, pad OPTION (MAXDOP 1, MAX_GRANT_PERCENT = 1);
-- kỳ vọng: lần hai có cảnh báo spill, logical I/O tempdb tăng

-- B. đếm worker của truy vấn song song (đọc từ session khác khi truy vấn đang chạy)
SELECT session_id, COUNT(*) AS tasks, COUNT(DISTINCT scheduler_id) AS schedulers
FROM sys.dm_os_tasks WHERE session_id > 50 GROUP BY session_id;

-- C. wait theo thời gian: chụp hai lần rồi lấy hiệu
SELECT wait_type, wait_time_ms, signal_wait_time_ms, waiting_tasks_count
INTO #w1 FROM sys.dm_os_wait_stats;
```

---

## 7. Hiểu lầm thường gặp

> [!warning]- "MAXDOP 8 nghĩa là truy vấn dùng tối đa 8 thread"
> Giới hạn áp theo task trên mỗi branch; một truy vấn nhiều branch dùng nhiều hơn 8 worker. [DOP][TTA]

> [!warning]- "SQL Server ăn hết RAM là rò rỉ"
> Mặc định nó giữ page trong cache tới khi có áp lực. [MMA]

> [!warning]- "`CXCONSUMER` cao là phải sửa"
> Đây là phần bình thường của parallel execution. [WS]

> [!warning]- "Thêm RAM thì hết chờ grant"
> Trần 25% và ước lượng sai tăng theo pool; request vẫn xin theo tỷ lệ.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Máy 32 CPU logic có mặc định bao nhiêu worker?
> `512 + 28 × 16 = 960`.

> [!question]- Câu 2. Wait `LCK_M_X` có `signal_wait_time_ms` chiếm 60%. Kết luận gì?
> Phần lớn thời gian sau khi được lock là chờ CPU; xem tải CPU song song với blocking.

> [!question]- Câu 3. Vì sao một truy vấn `SELECT TOP 10 ... ORDER BY` vẫn có thể cần grant?
> Nếu không có index đúng thứ tự, engine phải đọc và sắp xếp đầu vào; Top N Sort cần bộ nhớ làm việc ◇.

> [!question]- Câu 4. `work_queue_count = 0`, `runnable_tasks_count = 15` trên mọi scheduler. Thiếu gì?
> CPU, không phải worker. [SCH]

---

## 9. Checklist thực hành

- [ ] `max server memory` đặt cụ thể, có chừa thread stack và OS.
- [ ] MAXDOP theo bảng khuyến nghị; cost threshold đã đo, không để 5 theo quán tính.
- [ ] Cảnh báo cho `work_queue_count > 0` và cho grant đang đợi.
- [ ] Phân tích wait bằng hiệu hai thời điểm, không bằng tổng từ lúc khởi động.
- [ ] Tải báo cáo tách khỏi OLTP (workload group hoặc replica đọc).
- [ ] Bật DAC từ xa nếu quy trình sự cố cần.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap]]

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Tài liệu áp cho SQL Server 2017 trở lên, gồm 2025 (17.x); ở 2025, `lightweight pooling` và hot add CPU đã deprecated. [TTA] Trang được đọc từ kho chính thức `MicrosoftDocs` trên GitHub; trang workload group đọc trên Microsoft Learn.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Task, worker, scheduler, quantum, LDF, reserve worker | TTA |
| Bảng worker mặc định | MWT |
| Buffer pool, max server memory, stack, grant, spill, áp lực bộ nhớ | MMA |
| Cột grant DMV | MG |
| query wait 25 × cost | QW |
| Trần 25% mỗi request | WG |
| Memory grant feedback | MGF |
| Điều kiện chọn plan song song | QPA, CT |
| MAXDOP | DOP |
| Wait type | WS |
| Đọc scheduler DMV | SCH |
| Query hint | HINT |

### Danh mục nguồn

- [TTA] Thread and task architecture guide: https://learn.microsoft.com/sql/relational-databases/thread-and-task-architecture-guide
- [MMA] Memory management architecture guide: https://learn.microsoft.com/sql/relational-databases/memory-management-architecture-guide
- [QPA] Query processing architecture guide: https://learn.microsoft.com/sql/relational-databases/query-processing-architecture-guide
- [MWT] max worker threads: https://learn.microsoft.com/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option
- [DOP] max degree of parallelism: https://learn.microsoft.com/sql/database-engine/configure-windows/configure-the-max-degree-of-parallelism-server-configuration-option
- [CT] cost threshold for parallelism: https://learn.microsoft.com/sql/database-engine/configure-windows/configure-the-cost-threshold-for-parallelism-server-configuration-option
- [QW] query wait: https://learn.microsoft.com/sql/database-engine/configure-windows/configure-the-query-wait-server-configuration-option
- [WG] CREATE WORKLOAD GROUP: https://learn.microsoft.com/sql/t-sql/statements/create-workload-group-transact-sql
- [MG] sys.dm_exec_query_memory_grants: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-exec-query-memory-grants-transact-sql
- [MGF] Memory grant feedback: https://learn.microsoft.com/sql/relational-databases/performance/intelligent-query-processing-memory-grant-feedback
- [WS] sys.dm_os_wait_stats: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-os-wait-stats-transact-sql
- [SCH] sys.dm_os_schedulers: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-os-schedulers-transact-sql
- [HINT] Query hints: https://learn.microsoft.com/sql/t-sql/queries/hints-transact-sql-query

> Lưu ý trung thực: (1) Không lab hay câu SQL nào được chạy. (2) Điểm ◇ chưa đối chiếu: so sánh với PostgreSQL, I/O không qua cache OS, scheduler của DAC, ảnh hưởng của khai báo cột rộng, Resource Governor tách tải, tên Extended Events, Top N Sort, hiệu ứng hypervisor. (3) Ví dụ 50 truy vấn, 1,4 GB stack và 1 GB lock là phép tính minh hoạ. (4) Thứ tự xử lý ở mục 5 là gợi ý của bài.
>
> Về đường dẫn: nội dung được đọc từ file nguồn trong kho `MicrosoftDocs` (`sql-docs`, `SupportArticles-docs`) trên GitHub. Ngày 2026-12-24 đã đối chiếu từng link `learn.microsoft.com` với file nguồn tương ứng trong kho (link có tồn tại); không phải mọi trang đều được mở trực tiếp trên `learn.microsoft.com`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh|REL-X-03 Heap và clustered index: hệ quả tới đọc, ghi và khoá chính]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
