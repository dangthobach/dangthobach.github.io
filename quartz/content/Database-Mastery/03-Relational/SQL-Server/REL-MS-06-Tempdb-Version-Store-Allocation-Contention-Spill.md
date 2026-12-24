---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, sql-server, tempdb, version-store, pagelatch, spill, memory-grant, learning]
aliases: [SQL Server tempdb, version store, PAGELATCH tempdb, tempdb spill, allocation contention]
---

# REL-MS-06 — SQL Server tempdb: version store, tranh chấp cấp phát và spill

> **Bài này dành cho ai?** Bạn từng thấy đĩa tempdb đầy lúc nửa đêm, hoặc server còn dư CPU mà hàng trăm session đứng chờ `PAGELATCH` ở database số 2.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhánh SQL Server. Bài liên quan: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Những thứ gì nằm trong tempdb dù bạn không hề tạo bảng tạm?
> 2. Vì sao tempdb ghi log ít hơn và không cần recovery?
> 3. `PAGELATCH_UP` trên `2:1:1` nghĩa là gì?
> 4. Một transaction đọc treo 2 giờ làm đầy đĩa bằng cách nào?
> 5. Vì sao thêm RAM chưa chắc hết spill?
> 6. Làm sao tìm **ai** đang chiếm tempdb ngay lúc này?

> [!summary] TL;DR (7 dòng)
> 1. tempdb là **một database dùng chung cả instance**, tạo lại mỗi lần khởi động, recovery model `SIMPLE`.
> 2. Bốn nhóm người dùng: user object, internal object (sort, hash, spool), version store, và metadata của object tạm.
> 3. Cấp phát page đi qua PFS, GAM, SGAM; nhiều session cấp phát cùng lúc tạo **latch contention**.
> 4. Cách giảm: nhiều data file bằng nhau (tối đa 8 lúc đầu), bản mới hơn, memory-optimized tempdb metadata.
> 5. Version store không dọn được qua transaction dài nhất còn cần nó.
> 6. Spill là triệu chứng của **ước lượng sai** hoặc grant bị giới hạn.
> 7. SQL Server 2025 thêm giới hạn tempdb theo workload group và ADR cho tempdb.

---

## 0. Ẩn dụ: bàn làm việc chung

tempdb giống **một cái bàn nháp chung** của cả toà nhà. Ai cũng được bày giấy ra, mỗi tối lau sạch bàn. Vấn đề không phải giấy của riêng ai, mà là: cuốn sổ ghi "ô nào trên bàn còn trống" chỉ có một, và một người giữ bản photo cũ thì cả chồng bản cũ không ai được bỏ đi.

| Ở bàn chung | Trong tempdb |
|---|---|
| Sổ ghi ô trống | PFS, GAM, SGAM page |
| Xếp hàng xem sổ | PAGELATCH contention |
| Chia bàn thành nhiều khu, mỗi khu một sổ | Nhiều data file |
| Bản photo trạng thái cũ cho người đang đọc | Version store |
| Trải tạm ra bàn vì hai tay không ôm hết | Spill |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - **2016:** mọi cấp phát tempdb dùng uniform extent và các file tự tăng cùng nhau (không còn cần trace flag 1117, 1118); setup tạo sẵn nhiều data file. [T1]
> - **2019:** cập nhật PFS đồng thời giảm latch contention [T2]; thêm memory-optimized tempdb metadata. [T1]
> - **2022:** cập nhật GAM và SGAM đồng thời. [T1]
> - **2025:** tempdb space resource governance, ADR trong tempdb, tempdb trên tmpfs cho Linux, thuật toán nén backup ZSTD (không liên quan tempdb). [T8]

---

## 2. tempdb chứa gì

![[Database-Mastery/assets/dbm-rel-ms-06-01-bon-nguoi-thue.svg]]

| Nhóm | Ví dụ | Ai tạo |
|---|---|---|
| User objects | `#temp`, `##global`, table variable, TVF, cursor | Code của bạn |
| Internal objects | Worktable cho spool, cursor, sort, LOB tạm; workfile của hash join và hash aggregate; kết quả sort trung gian (`SORT_IN_TEMPDB`, một số `GROUP BY`, `ORDER BY`, `UNION`) | Query processor |
| Version stores | Phiên bản hàng cho RCSI, SNAPSHOT, online index, MARS, `AFTER` trigger | Storage engine |

[T1] Mỗi internal object tốn ít nhất 9 page (một IAM page và một extent 8 page). [T1] Ngoài ba nhóm trên còn **metadata**: mỗi bảng tạm là các hàng trong system table của tempdb, và các system table đó cũng có thể bị tranh chấp.

### 2.1 Vì sao tempdb "rẻ" hơn database thường

- Recovery model cố định `SIMPLE`; không backup, không restore. [T1]
- Thao tác được **minimal logging**; delayed durability luôn bật trên thực tế dù thuộc tính hiển thị `DISABLED`. [T1]
- Khởi động lại là tạo mới hoàn toàn nên không có gì để recovery. [T1]

Rẻ không phải miễn phí: log vẫn cần cho **rollback** trong phiên chạy. Một transaction lớn trên bảng tạm, hoặc bất kỳ transaction dài nào đụng tempdb, vẫn giữ log không cắt được ◇. ADR trong tempdb (2025) nhắm đúng điểm này: rollback tức thì và cắt log mạnh tay, đổi lại PVS tốn thêm chỗ trong data file. [T1][T6]

So với PostgreSQL: bảng tạm PostgreSQL thuộc riêng một session, file riêng và buffer riêng (`temp_buffers`); file sort/hash tạm là file rời ◇. PostgreSQL không có một database tạm tập trung, nên ít gặp tranh chấp kiểu này nhưng lại gặp phình system catalog.

---

## 3. Cấp phát page và latch contention

### 3.1 Ba loại "sổ"

| Page | Theo dõi | Khoảng phủ |
|---|---|---|
| PFS | Trạng thái và độ đầy từng page | Khoảng 8.000 page (page number chia hết cho 8088 là PFS) [T2] |
| GAM | Extent nào còn trống | Khoảng 4 GB ◇ |
| SGAM | Mixed extent còn chỗ | Khoảng 4 GB [T2] |

Sửa các page này cần **latch** (khoá ngắn hạn bảo vệ cấu trúc trong buffer pool, khác lock của transaction: latch không giữ tới commit). Tạo và xoá hàng nghìn object tạm mỗi giây nghĩa là hàng nghìn lần sửa cùng vài page.

![[Database-Mastery/assets/dbm-rel-ms-06-02-latch.svg]]

### 3.2 Đọc wait resource

`2:1:1` là `database_id : file_id : page_id`; database 2 là tempdb. Triệu chứng điển hình là `PAGELATCH_UP` trên `2:1:1` (PFS) hoặc `2:1:3` (SGAM). [T2]

Phân biệt ba thứ hay bị lẫn:

| Wait | Nghĩa |
|---|---|
| `PAGELATCH_*` | Tranh chấp page **đã ở trong bộ nhớ** |
| `PAGEIOLATCH_*` | Đang chờ **đọc page từ đĩa** |
| `LCK_M_*` | Chờ lock logic của transaction |

`PAGELATCH_EX` trên tempdb cũng có thể là tranh chấp **metadata** (page của system table), khi đó thêm data file không giúp. Muốn biết page thuộc object nào, dùng `sys.dm_db_page_info` (2019+) ◇:

```sql
SELECT r.session_id, r.wait_type, r.wait_time, r.wait_resource,
       OBJECT_NAME(p.object_id, p.database_id) AS object_name, p.page_type_desc
FROM sys.dm_exec_requests r
CROSS APPLY sys.fn_PageResCracker(r.page_resource) pr
CROSS APPLY sys.dm_db_page_info(pr.db_id, pr.file_id, pr.page_id, 'DETAILED') p
WHERE r.wait_type LIKE 'PAGELATCH%' AND pr.db_id = 2;
```

### 3.3 Proportional fill

Engine ưu tiên cấp phát ở file còn **nhiều chỗ trống hơn**. File to lệch sẽ hút hầu hết cấp phát và hàng chờ quay lại đúng một PFS. Vì vậy mọi data file phải cùng kích thước ban đầu và cùng mức tăng. [T1]

Khuyến nghị số file: số logical processor ≤ 8 thì bằng số processor; lớn hơn thì bắt đầu với 8, còn tranh chấp thì thêm theo bội số 4. [T1]

### 3.4 Memory-optimized tempdb metadata

Chuyển các system table quản lý object tạm thành bảng memory-optimized không latch:

```sql
ALTER SERVER CONFIGURATION SET MEMORY_OPTIMIZED TEMPDB_METADATA = ON;  -- cần restart
SELECT SERVERPROPERTY('IsTempdbMetadataMemoryOptimized');
```

[T1] Đánh đổi và giới hạn [T1]:
- Một transaction không thể truy cập memory-optimized table của user database cùng lúc với metadata tempdb (lỗi 41317).
- Không tạo được columnstore index trên bảng tạm.
- Có thể ngốn bộ nhớ XTP; nên gắn vào resource pool có trần.

Chỉ bật khi đã xác định tranh chấp nằm ở metadata.

---

## 4. Version store

Khi RCSI hoặc SNAPSHOT bật (xem chủ đề khoá và isolation ở REL-MS-02 trong đề cương), mỗi lần sửa hàng, phiên bản cũ được giữ lại cho người đọc. Không bật ADR ở user database thì phiên bản nằm trong tempdb; bật ADR thì nằm trong chính database đó (PVS). [T3]

- Hàng được gắn thêm **tối đa 14 byte** thông tin phiên bản; với hàng 100 byte là phình tới 14%, có thể gây page split, cần cân nhắc fill factor. [T3]
- Cleanup bị hoãn bởi transaction dài đang dùng row versioning, trigger, MARS, online index, hoặc đang sinh phiên bản. [T3]

Ước lượng dung lượng: `2 × (dữ liệu phiên bản sinh ra mỗi phút) × (số phút của transaction dài nhất)`; online index build tính riêng. [T3]

Ví dụ: ghi sinh 200 MB phiên bản mỗi phút, có một báo cáo SNAPSHOT chạy 90 phút thì cần cỡ `2 × 200 × 90 = 36 GB`, dù báo cáo đó chỉ đọc một bảng khác hoàn toàn.

### 4.1 Khi tempdb hết chỗ

Engine cố thu nhỏ version store và đánh dấu các transaction dài nhất **chưa sinh phiên bản** làm nạn nhân (message 3967); nạn nhân đọc phiên bản sau đó nhận 3966 và bị rollback. Nếu vẫn không đủ, lệnh ghi tiếp tục **không sinh phiên bản** (3959) và transaction cần phiên bản thiếu sẽ lỗi 3958. [T3]

Nghĩa là: người **ghi** được ưu tiên sống, người **đọc** theo snapshot chịu lỗi.

---

## 5. Spill và memory grant

![[Database-Mastery/assets/dbm-rel-ms-06-03-spill.svg]]

Trước khi chạy, query có sort hoặc hash xin một **memory grant** dựa trên ước lượng số hàng và độ rộng hàng. Chưa đủ bộ nhớ trống thì chờ với wait `RESOURCE_SEMAPHORE`. [T4]

- Row mode không vượt được grant ban đầu; thiếu thì spill. Hash spill dùng workfile, sort spill dùng worktable trong tempdb. Batch mode có thể nới grant tới một ngưỡng nội bộ. [T4]
- Một request mặc định được lấy tối đa **25%** bộ nhớ workspace của resource pool (`REQUEST_MAX_MEMORY_GRANT_PERCENT`). [T5] Vì vậy thêm RAM tăng trần, nhưng một ước lượng sai 500 lần vẫn spill.
- Grant thừa cũng hại: nó chiếm chỗ làm query khác phải chờ.

### 5.1 Chi phí của spill

Sort vừa bộ nhớ là `O(n log n)` trong RAM. Sort spill phải ghi các run ra đĩa rồi merge: thêm ít nhất một lượt ghi và một lượt đọc toàn bộ dữ liệu; nếu số run lớn hơn khả năng merge một lần thì nhiều lượt ◇. Hash spill chia partition xuống đĩa; khóa lệch nặng khiến một partition không chia nhỏ được nữa (bailout) ◇, được báo qua Hash Warning. [T4]

### 5.2 Phát hiện

```sql
SELECT TOP (20) qs.total_spills, qs.execution_count,
       qs.total_grant_kb, qs.total_used_grant_kb, qs.total_ideal_grant_kb,
       st.text
FROM sys.dm_exec_query_stats qs
CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
ORDER BY qs.total_spills DESC;
```

Cột `total_spills` có từ 2016 SP2 / 2017 CU3. [T7] `used` rất nhỏ so với `grant` là cấp thừa; `ideal` lớn hơn nhiều so với `grant` là bị ép. Đang chạy: `sys.dm_exec_query_memory_grants` ◇. Trong actual plan: cảnh báo trên operator Sort hoặc Hash Match.

Memory grant feedback (2017+ batch mode, 2019+ row mode, lưu bền từ 2022 nhờ Query Store) tự điều chỉnh cho lần sau. Nó không giúp query chạy một lần, và có thể dao động khi tham số khác nhau xa.

---

## 6. Ai đang dùng tempdb

Theo nhóm [T1]:

```sql
SELECT SUM(unallocated_extent_page_count)*8/1024.0          AS free_mb,
       SUM(version_store_reserved_page_count)*8/1024.0      AS version_mb,
       SUM(internal_object_reserved_page_count)*8/1024.0    AS internal_mb,
       SUM(user_object_reserved_page_count)*8/1024.0        AS user_mb
FROM tempdb.sys.dm_db_file_space_usage;
```

Theo session đang chạy:

```sql
SELECT t.session_id,
       SUM(t.user_objects_alloc_page_count - t.user_objects_dealloc_page_count)*8/1024.0 AS user_mb,
       SUM(t.internal_objects_alloc_page_count - t.internal_objects_dealloc_page_count)*8/1024.0 AS internal_mb
FROM sys.dm_db_task_space_usage t
GROUP BY t.session_id
ORDER BY internal_mb + user_mb DESC;
```

`dm_db_task_space_usage` tính theo task (query song song có nhiều task), không gồm IAM page, và số liệu bị ảnh hưởng bởi caching và deferred drop. [T9] Task xong thì số chuyển sang `sys.dm_db_session_space_usage`; muốn đủ phải cộng cả hai. [T9]

Version store không thuộc session nào trong hai view trên. Xem theo database sinh ra nó bằng `sys.dm_tran_version_store_space_usage`, và tìm transaction giữ chân bằng `sys.dm_tran_active_snapshot_database_transactions` ◇:

```sql
SELECT database_id, reserved_space_kb/1024 AS mb FROM sys.dm_tran_version_store_space_usage;
SELECT TOP (5) session_id, elapsed_time_seconds, transaction_sequence_num
FROM sys.dm_tran_active_snapshot_database_transactions
ORDER BY elapsed_time_seconds DESC;
```

---

## 7. Giới hạn theo workload (2025)

Resource governor có thể đặt trần tempdb data cho từng workload group bằng `GROUP_MAX_TEMPDB_DATA_MB` hoặc `..._PERCENT`. Request làm vượt trần bị huỷ với lỗi **1138**. [T10]

- **Được tính:** bảng tạm, table variable, cursor, spool, spill, worktable, workfile. [T10]
- **Không tính:** version store (kể cả PVS của tempdb) và transaction log. [T10]
- Trần theo phần trăm chỉ có hiệu lực khi cấu hình file xác định được "100%" (mọi file có `MAXSIZE` hữu hạn và còn tăng, hoặc pregrow không tăng). [T10]

```sql
ALTER WORKLOAD GROUP [default] WITH (GROUP_MAX_TEMPDB_DATA_MB = 20480);
ALTER RESOURCE GOVERNOR RECONFIGURE;
```

Nó chặn được "một báo cáo hỏng làm sập cả instance", nhưng **không** chặn được transaction đọc dài làm phình version store.

---

## 8. Những vấn đề hóc búa

### 8.1 Throughput đứng yên dù CPU còn dư

**Hiện tượng.** Procedure dùng `#temp` gọi vài nghìn lần/giây, `PAGELATCH_*` chiếm đầu bảng wait.
**Cơ chế.** Tạo, ghi, xoá object tạm sửa cùng page cấp phát và cùng page metadata.
**Engine xử lý.** Cache temporary object để tái dùng (2016+ cải thiện) [T1]; PFS/GAM/SGAM cập nhật đồng thời ở 2019/2022.
**Phát hiện.** Query ở mục 3.2 để biết là PFS, SGAM hay system table.
**Xử lý.** Page cấp phát: cân bằng data file. Metadata: memory-optimized metadata, giảm DDL trên bảng tạm (tạo index bằng khai báo inline thay vì `CREATE INDEX` sau đó, vì DDL sau tạo cản caching ◇).

### 8.2 Đĩa đầy vì một session "không làm gì"

**Hiện tượng.** version_mb tăng đều, không query nào nặng.
**Cơ chế.** Một transaction SNAPSHOT (hoặc câu lệnh RCSI rất dài) mở trước; mọi phiên bản sinh sau đó có thể bị giữ lại. Connection pool trả connection còn transaction mở là nguyên nhân phổ biến ở ứng dụng.
**Phát hiện.** `elapsed_time_seconds` lớn; session ở trạng thái `sleeping` có `open_transaction_count > 0`.
**Xử lý.** `KILL` đúng session; ở ứng dụng đặt `@Transactional(timeout=…)`, không gọi HTTP trong transaction.
**So sánh.** Cùng bệnh với transaction dài làm bloat trong PostgreSQL, khác ở chỗ rác nằm trong tempdb chứ không trong bảng.

### 8.3 Spill chỉ xảy ra với một số tham số

**Cơ chế.** Plan và grant được tính theo giá trị sniff lúc biên dịch; giá trị khác kéo nhiều hàng hơn.
**Xử lý.** Xem [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing]]. Index cung cấp sẵn thứ tự để bỏ hẳn Sort thường tốt hơn chỉnh grant. `MIN_GRANT_PERCENT` hint là thuốc tạm ◇.

### 8.4 Table variable ước lượng sai

**Cơ chế.** Table variable không có distribution statistics và không kích hoạt recompile; ước lượng thường rất thấp. [T11] Từ compatibility level 150, **deferred compilation** dùng được số hàng thật ở lần biên dịch đầu, nhưng vẫn không có histogram. [T11]
**Xử lý.** Trên khoảng vài trăm hàng và còn join, dùng `#temp`. Lưu ý: rollback **không** hoàn tác table variable, và câu lệnh sửa table variable không chạy song song. [T11]

### 8.5 Log tempdb phình

**Cơ chế.** Transaction dài có thay đổi trong tempdb giữ điểm cắt log; transaction khác ghi tiếp làm log dài ra ◇.
**Xử lý.** Chia nhỏ giao dịch; đặt `MAXSIZE` cho log để lỗi sớm thay vì đầy đĩa; cân nhắc ADR trong tempdb (cần restart). [T1]

### 8.6 Autogrowth giữa giờ cao điểm

**Cơ chế.** Sau restart tempdb về kích thước cấu hình; tải lên thì file tăng từng 64 MB (mặc định) [T1], mỗi lần là một quãng chờ. Instant file initialization giúp data file; từ 2022 log tăng tới 64 MB cũng được hưởng. [T1]
**Xử lý.** Pregrow theo mức đỉnh đã đo, file bằng nhau, đặt trên đĩa nhanh.

---

## 9. Lab tự chạy

> [!info] Chưa chạy
> Không có SQL Server trong môi trường viết bài. Kỳ vọng dưới đây suy ra từ tài liệu.

```sql
-- Lab 1: spill do ước lượng sai (table variable, level 140)
ALTER DATABASE lab06 SET COMPATIBILITY_LEVEL = 140;
DECLARE @t TABLE (id int, pad char(400));
INSERT @t SELECT TOP (500000) ROW_NUMBER() OVER (ORDER BY (SELECT 1)), 'x'
FROM sys.all_objects a CROSS JOIN sys.all_objects b;
SELECT id, pad FROM @t ORDER BY pad, id;   -- kỳ vọng: sort warning trong actual plan
-- đổi sang 150 rồi chạy lại: ước lượng số hàng đúng hơn, spill giảm hoặc hết

-- Lab 2: version store bị giữ
ALTER DATABASE lab06 SET ALLOW_SNAPSHOT_ISOLATION ON;
CREATE TABLE dbo.t (id int PRIMARY KEY, v int, pad char(500));
-- session A:
SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRAN; SELECT COUNT(*) FROM dbo.t;
-- session B (lặp nhiều lần):
UPDATE dbo.t SET v = v + 1;
-- session C: chạy truy vấn version_mb ở mục 6, kỳ vọng tăng cho tới khi A commit
```

Lab 3 (tranh chấp): gọi một procedure tạo `#temp` rồi `CREATE INDEX` từ 100 connection, chụp `sys.dm_os_waiting_tasks`; thử bản khai báo index inline và so. Chỉ chạy trên máy thử.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Không dùng bảng tạm thì không đụng tempdb"
> Sort, hash, spool, version store và trigger đều dùng nó. [T1]

> [!question]- "Table variable nằm trong RAM"
> Cả table variable lẫn temp table đều là object trong tempdb, page của chúng nằm trong buffer pool khi còn chỗ. [T1]

> [!question]- "Số file = số core"
> Khuyến nghị dừng ở 8 rồi mới tăng theo bội 4 nếu còn tranh chấp. [T1]

> [!question]- "Shrink tempdb định kỳ cho gọn"
> Nó sẽ lại lớn lên đúng như cũ, kèm chi phí autogrowth. Đo mức đỉnh và cấp sẵn.

> [!question]- "Trần tempdb của 2025 chặn được mọi thứ làm đầy tempdb"
> Version store và log không nằm trong trần. [T10]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Wait resource `2:3:905856` là loại page gì?
> Database 2, file 3, page 905856. `905856 = 8088 × 112`, nên là PFS page.

> [!question]- Câu 2. Thêm 7 data file nhưng file cũ đã lớn gấp 20 lần file mới. Có hết tranh chấp?
> Khó. Proportional fill dồn cấp phát theo free space; phải làm các file bằng nhau.

> [!question]- Câu 3. Ghi 50 MB phiên bản mỗi phút, transaction dài nhất 4 giờ. Cần cỡ bao nhiêu?
> `2 × 50 × 240 = 24.000 MB`, khoảng 23 GB.

> [!question]- Câu 4. tempdb đầy vì version store. Ai sẽ lỗi?
> Transaction đọc theo phiên bản (3967, 3966, 3958); lệnh ghi được tiếp tục bằng cách bỏ sinh phiên bản. [T3]

> [!question]- Câu 5. Instance có 256 GB RAM mà một query vẫn spill. Vì sao?
> Grant tính theo ước lượng và bị trần theo request (mặc định 25% workspace). Ước lượng thấp thì xin ít, RAM dư cũng không tự cấp thêm ở row mode.

---

## 12. Checklist

- [ ] Data file bằng kích thước, bằng growth, pregrow theo đỉnh đo được.
- [ ] Đĩa tempdb có cảnh báo dung lượng, tách theo version / internal / user.
- [ ] Cảnh báo transaction mở quá N phút.
- [ ] Biết RCSI/SNAPSHOT/ADR đang bật ở database nào.
- [ ] Có báo cáo định kỳ top `total_spills`.
- [ ] Đã xác định loại page trước khi "thêm file" hoặc bật memory-optimized metadata.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Nội dung tempdb, đặc tính, file mặc định, số file, caching, metadata tối ưu bộ nhớ, IFI, ADR, truy vấn theo dõi | T1 |
| PFS/SGAM, wait resource, cải tiến theo phiên bản | T2 |
| Version store, 14 byte, công thức, hành vi khi đầy | T3 |
| Memory grant, `RESOURCE_SEMAPHORE`, spill | T4 |
| Trần grant 25% | T5 |
| ADR | T6 |
| `total_spills` và cột grant | T7 |
| Tính năng 2025 | T8 |
| View theo task | T9 |
| Resource governance cho tempdb | T10 |
| Table variable | T11 |

- **T1** https://learn.microsoft.com/en-us/sql/relational-databases/databases/tempdb-database
- **T2** https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/recommendations-reduce-allocation-contention
- **T3** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide
- **T4** https://learn.microsoft.com/en-us/sql/relational-databases/memory-management-architecture-guide
- **T5** https://learn.microsoft.com/en-us/sql/t-sql/statements/create-workload-group-transact-sql
- **T6** https://learn.microsoft.com/en-us/sql/relational-databases/accelerated-database-recovery-concepts
- **T7** https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-objects/sys-dm-exec-query-stats-transact-sql
- **T8** https://learn.microsoft.com/en-us/sql/sql-server/what-s-new-in-sql-server-2025
- **T9** https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-objects/sys-dm-db-task-space-usage-transact-sql
- **T10** https://learn.microsoft.com/en-us/sql/relational-databases/resource-governor/tempdb-space-resource-governance
- **T11** https://learn.microsoft.com/en-us/sql/t-sql/data-types/table-transact-sql

> Lưu ý trung thực: (1) **Chưa chạy lab nào.** (2) Điểm ◇ chưa đối chiếu: khoảng phủ GAM; `dm_db_page_info` và `fn_PageResCracker`; các view memory grant và version store ở mục 5.2, 6; nguyên nhân log tempdb bị giữ; so sánh với PostgreSQL; chi phí external sort và hash bailout; DDL cản caching; `MIN_GRANT_PERCENT`. (3) Ngưỡng "vài trăm hàng" cho table variable là kinh nghiệm; tài liệu nêu mốc khoảng 100 hàng. (4) Tài liệu đọc qua công cụ tóm tắt, hãy mở lại nguồn trước khi chốt cấu hình production.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing|REL-MS-05 SQL Server: execution plan, Query Store và parameter sniffing]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01 Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
