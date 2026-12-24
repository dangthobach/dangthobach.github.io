---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, sql-server, latch, spinlock, pagelatch, contention, performance]
aliases: [SQL Server latch contention, spinlock contention, PAGELATCH_EX, last page insert, OPTIMIZE_FOR_SEQUENTIAL_KEY]
---

# REL-MS-15 — SQL Server: tranh chấp latch và spinlock

> **Bài này dành cho ai?** Bạn đã loại trừ thiếu index, blocking do lock và chậm đĩa, nhưng thêm CPU hay thêm thread mà throughput đứng yên hoặc giảm. Đây là tầng tranh chấp **bên trong engine**, nơi isolation level không giúp được gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track SQL Server.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Latch khác lock và spinlock ở điểm nào?
> 2. `PAGELATCH_EX` và `PAGEIOLATCH_EX` chỉ ra hai vấn đề khác nhau thế nào?
> 3. Vì sao khoá `IDENTITY` tăng dần lại nghẽn khi server nhiều core?
> 4. Từ `resource_description = 2:1:1` suy ra được gì?
> 5. Vì sao spinlock contention biểu hiện bằng CPU chứ không bằng wait?
> 6. Mỗi cách giảm tranh chấp bắt bạn trả giá gì?

> [!summary] TL;DR (7 dòng)
> 1. **Lock** bảo vệ tính đúng giao dịch; **latch** bảo vệ cấu trúc trong RAM trong lúc thao tác; **spinlock** bảo vệ cấu trúc cực nóng bằng cách quay vòng.
> 2. `PAGELATCH_*` là tranh chấp page **đã ở trong buffer pool**; `PAGEIOLATCH_*` là chờ I/O. Đừng gộp.
> 3. Chỉ coi là vấn đề khi thời gian chờ ngăn throughput tăng trong lúc CPU còn rảnh.
> 4. Ba kiểu điển hình: insert vào trang cuối, bảng nhỏ cập nhật dày, và page cấp phát (PFS/GAM/SGAM).
> 5. Công cụ: `OPTIMIZE_FOR_SEQUENTIAL_KEY`, đổi thứ tự khoá, hash partition, giảm mật độ hàng, thêm file tempdb, In-Memory OLTP.
> 6. Spinlock: đo **delta** `backoffs` theo khoảng thời gian, rồi lấy call stack.
> 7. Phần lớn CPU cao **không** phải do spinlock; loại trừ nguyên nhân thường trước.

---

## 0. Ẩn dụ: quầy đóng dấu

| Ở quầy | Trong SQL Server |
|---|---|
| Giữ hồ sơ tới khi giao dịch xong | Lock |
| Chỉ giữ cây bút trong lúc đang ký một dòng | Latch |
| Đứng chầu chực, liên tục hỏi "xong chưa" | Spinlock |
| Mọi người cùng ghi vào trang cuối của một cuốn sổ | Last page insert contention |
| Phát thêm nhiều cuốn sổ | Hash partition / nhiều file |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - SQL Server 2019: cập nhật PFS đồng thời dưới shared latch (mặc định bật) và **memory-optimized tempdb metadata**. [S3] `OPTIMIZE_FOR_SEQUENTIAL_KEY` cũng xuất hiện từ bản này [S4].
> - SQL Server 2022: cập nhật đồng thời page GAM và SGAM, giảm thêm tranh chấp cấp phát. [S3]
> - Bản hiện hành là SQL Server 2025. Hai whitepaper chẩn đoán [S1][S2] do nhóm SQLCAT viết trên phần cứng và phiên bản cũ; **phương pháp** còn giá trị, **con số** thì phải đo lại.

---

## 2. Ba tầng đồng bộ

![[Database-Mastery/assets/dbm-rel-ms-15-01-ba-tang-dong-bo.svg]]

Latch do engine tự quản, ứng dụng không điều khiển được, và chỉ giữ trong lúc thao tác vật lý trên cấu trúc, khác với lock kéo dài theo giao dịch logic. [S1] Vì vậy `READ UNCOMMITTED` hay RCSI không làm mất latch: ai sửa page cũng phải latch page.

Ba họ latch wait [S1]:

| Wait | Bảo vệ | Ý nghĩa |
|---|---|---|
| `PAGELATCH_*` | Page trong buffer pool (BUF latch) | Nhiều worker tranh một page đã nằm trong RAM |
| `PAGEIOLATCH_*` | Page đang được nạp từ đĩa | Chờ I/O; trung bình thường xuyên trên 10 ms thì xem lại hệ I/O |
| `LATCH_*` | Cấu trúc không phải page (non-BUF) | Xem chi tiết ở `sys.dm_os_latch_stats` |

Spinlock khác latch ở cách chờ: latch nhường CPU ngay khi không lấy được, còn spinlock chạy vòng lặp kiểm tra một lúc rồi mới **backoff** (ngủ). [S2]

### 2.1 Chế độ và tương thích

Năm mode: `KP` (giữ cho khỏi bị huỷ), `SH`, `UP`, `EX`, `DT` (huỷ). [S1]

| | KP | SH | UP | EX | DT |
|---|---|---|---|---|---|
| **KP** | ✓ | ✓ | ✓ | ✓ | ✗ |
| **SH** | ✓ | ✓ | ✓ | ✗ | ✗ |
| **UP** | ✓ | ✓ | ✗ | ✗ | ✗ |
| **EX** | ✓ | ✗ | ✗ | ✗ | ✗ |
| **DT** | ✗ | ✗ | ✗ | ✗ | ✗ |

Yêu cầu không tương thích được xếp hàng; bản thân hàng đợi được bảo vệ bằng một spinlock. [S1] Đây là chỗ hai tầng chạm nhau.

### 2.2 Superlatch

Trên máy từ 32 bộ xử lý logic, engine có thể biến latch của một page bị đọc rất nhiều thành **superlatch** chia thành nhiều sublatch, để `SH` chỉ chạm bộ nhớ cục bộ. Cái giá: lấy `EX` đắt hơn vì phải báo tới mọi sublatch, nên page bị ghi nhiều sẽ được hạ cấp. Root page của B-tree là ví dụ điển hình. [S1]

---

## 3. Đường đi của một insert và nơi latch nằm

Theo mô tả trong [S1], một insert vào index: duyệt từ root xuống để tìm trang lá, ghi log, đặt `PAGELATCH_EX` trên trang lá đích trong khi giữ `PAGELATCH_SH` trên các trang trên, sửa hàng, rồi nhả. Khi page split, các trang bị ảnh hưởng cần `EX`.

```
root (SH) ─► non-leaf (SH) ─► leaf (EX) ─► sửa hàng ─► nhả tất cả
                                  ▲
            mọi insert khoá tăng dần đều muốn đúng trang này
```

Lock mức hàng cho phép hai transaction cùng chèn hai hàng vào một trang; latch thì **không** cho hai thread sửa byte của trang cùng lúc. [S1] Vì thế bảng không hề có blocking theo lock vẫn nghẽn.

---

## 4. Ba kiểu tranh chấp latch

### 4.1 Insert vào trang cuối

![[Database-Mastery/assets/dbm-rel-ms-15-02-last-page-insert.svg]]

Index có cột dẫn đầu tăng dần (`IDENTITY`, sequence, thời điểm tạo) đẩy mọi insert vào mép phải của B-tree. Theo kinh nghiệm SQLCAT, hiện tượng chủ yếu thấy từ 16 CPU logic và phổ biến nhất từ 32. [S1] Nó xảy ra cả ở nonclustered index.

### 4.2 Bảng nhỏ, cây nông, truy cập dày

Bảng kiểu hàng đợi: hàng nhỏ (nhiều hàng mỗi page), B-tree sâu 2 đến 3 tầng, insert/update/delete liên tục. Kể cả khoá ngẫu nhiên như GUID vẫn nghẽn vì số page quá ít; page split và root split còn gây chờ `ACCESS_METHODS_HOBT_VIRTUAL_ROOT`, và có thể kèm `PAGELATCH_UP` trên PFS. [S1]

### 4.3 Page cấp phát

Mỗi data file có page **PFS** (bắt đầu từ page 1, lặp lại mỗi 8088 page) ghi mức trống và trạng thái cấp phát của từng page; cùng với GAM, SGAM, IAM chúng là page đặc biệt được mọi lần cấp phát động tới. [S1] Tải tạo và huỷ object liên tục (temp table) dồn vào các page này, điển hình ở `tempdb`.

Hướng dẫn hiện hành cho tempdb [S3]: số data file bằng số CPU logic nếu không quá 8, ngược lại dùng 8; còn tranh chấp thì tăng theo bội số 4; các file cùng kích thước. Chi tiết tempdb và version store nằm ở bài REL-MS-06 của track này.

---

## 5. Spinlock

Một thread không lấy được spinlock sẽ **quay**. `sys.dm_os_spinlock_stats` cho [S2]:

| Cột | Nghĩa |
|---|---|
| `collisions` | Số lần bị chặn |
| `spins` | Số vòng đã quay |
| `spins_per_collision` | Nhỏ + collisions lớn: nhiều người tranh, giữ ngắn. Lớn: giữ lâu (ví dụ duyệt chuỗi dài trong hash bucket) |
| `backoffs` | Số lần chịu thua và ngủ; chỉ dấu tranh chấp tốt nhất |

Engine dùng exponential backoff cho spinlock từ SQL Server 2012. [S2]

Triệu chứng là **CPU tăng không tương xứng với throughput**, kèm `spins`/`backoffs` cao; khi CPU căng thường thấy signal wait cao trên `SOS_SCHEDULER_YIELD`. Quan sát thấy chủ yếu trên máy từ 24 core, phổ biến trên 32. [S2] Tài liệu nhấn mạnh đa số trường hợp CPU cao là do nguyên nhân khác: plan xấu, dữ liệu lớn lên, compile nhiều. [S2]

---

## 6. Chẩn đoán

![[Database-Mastery/assets/dbm-rel-ms-15-03-chan-doan.svg]]

### 6.1 Số liệu tích luỹ phải lấy theo hiệu

Các DMV wait, latch, spinlock cộng dồn từ lúc khởi động (hoặc từ lần xoá). Chụp hai ảnh quanh khoảng tải đỉnh rồi trừ. [S1]

```sql
SELECT wait_type, waiting_tasks_count, wait_time_ms
INTO #w0 FROM sys.dm_os_wait_stats;
WAITFOR DELAY '00:01:00';
SELECT w.wait_type,
       w.waiting_tasks_count - z.waiting_tasks_count AS waits,
       w.wait_time_ms - z.wait_time_ms AS ms
FROM sys.dm_os_wait_stats w JOIN #w0 z ON z.wait_type = w.wait_type
WHERE w.wait_time_ms > z.wait_time_ms
ORDER BY ms DESC;
```

`DBCC SQLPERF('sys.dm_os_wait_stats', CLEAR)` chỉ nên dùng ở môi trường thử. [S1]

### 6.2 Từ page tới object

`resource_description` có dạng `database_id:file_id:page_id`. [S1] Từ SQL Server 2019 dùng `sys.dm_db_page_info` để biết page thuộc object, index nào mà không cần `DBCC PAGE`. [S5]

```sql
SELECT r.session_id, r.wait_type, r.wait_resource, p.object_id,
       OBJECT_NAME(p.object_id, p.database_id) AS object_name,
       p.index_id, p.page_type_desc
FROM sys.dm_exec_requests r
CROSS APPLY sys.fn_PageResCracker(r.page_resource) c
CROSS APPLY sys.dm_db_page_info(c.db_id, c.file_id, c.page_id, 'DETAILED') p
WHERE r.wait_type LIKE 'PAGELATCH%';
```

`sys.fn_PageResCracker` và cột `page_resource` là kiến thức nền ◇; nếu không có, tách chuỗi `wait_resource`. Quy tắc nhận nhanh: page 1 là PFS đầu tiên [S1]; page 2 và 3 là GAM và SGAM đầu tiên ◇. `database_id = 2` là tempdb ◇.

### 6.3 Index nào đang chịu latch

```sql
SELECT OBJECT_NAME(object_id) AS tbl, index_id, partition_number,
       page_latch_wait_count, page_latch_wait_in_ms,
       tree_page_latch_wait_count
FROM sys.dm_db_index_operational_stats(DB_ID(), NULL, NULL, NULL)
ORDER BY page_latch_wait_in_ms DESC;
```

[S1 nêu DMV này là nơi xem thời gian chờ latch theo index.]

---

## 7. Những vấn đề hóc búa

### 7.1 Last page insert contention

**Hiện tượng.** Tăng connection pool, TPS không tăng; `PAGELATCH_EX` đứng đầu, cùng một page và page đó dịch dần theo thời gian.

**Cơ chế.** Mục 4.1. Khi người giữ latch bị mất CPU (hết quantum), hàng đợi phía sau dài ra và không tự rút kịp: một *convoy* ◇.

**Cách engine hỗ trợ.** `OPTIMIZE_FOR_SEQUENTIAL_KEY = ON` (mặc định `OFF`) bật một tối ưu giúp giữ throughput khi nhiều thread cùng chèn vào index khoá tuần tự. [S4] Nó **không** tạo thêm trang nóng; nó điều tiết luồng vào, và khi đó bạn sẽ thấy wait `BTREE_INSERT_FLOW_CONTROL` thay cho một phần `PAGELATCH_EX` ◇. Trần throughput của một trang vẫn còn.

```sql
ALTER INDEX PK_Events ON dbo.Events SET (OPTIMIZE_FOR_SEQUENTIAL_KEY = ON);
```

**Các phương án và giá** [S1]:

| Phương án | Được | Giá |
|---|---|---|
| `OPTIMIZE_FOR_SEQUENTIAL_KEY` [S4] | Một lệnh, không đổi schema | Cải thiện có giới hạn |
| Đưa cột phân tán tự nhiên lên đầu (`store_id, id`) | Trải insert, giữ range scan theo cột đó | Truy vấn phải lọc theo cột dẫn đầu |
| Cột hash tính sẵn + hash partition | Nhiều cây, nhiều trang cuối | Truy vấn thăm mọi partition; không còn dùng partition cho sliding window |
| GUID dẫn đầu | Phân tán đều | Page split, mật độ page thấp, range scan kém |
| In-Memory OLTP (bài REL-MS-03) | Bỏ latch trên page | Đổi mô hình lập trình và giới hạn tính năng ◇ |

```sql
CREATE PARTITION FUNCTION pf_hash (tinyint)
  AS RANGE LEFT FOR VALUES (0,1,2,3,4,5,6);        -- 8 partition
CREATE PARTITION SCHEME ps_hash AS PARTITION pf_hash ALL TO ([PRIMARY]);
ALTER TABLE dbo.Events ADD bucket AS
  CAST(ABS(event_id % 8) AS tinyint) PERSISTED NOT NULL;
-- khoá clustered: (bucket, event_id)
```

SQLCAT ghi nhận 32 partition là đủ trên các máy 64 và 128 CPU logic họ thử, và số partition lý tưởng phải xác định bằng test. [S1] Cơ chế partition xem [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window]].

**Đo.** `page_latch_wait_in_ms` của index trước/sau, TPS ở cùng mức tải.

### 7.2 Hàng đợi trong bảng nhỏ

**Hiện tượng.** Bảng `job_queue` vài nghìn hàng, hàng chục worker; `PAGELATCH_EX` và `PAGELATCH_SH` trên vài page cố định.

**Cơ chế.** Quá nhiều hàng logic độc lập cùng nằm trên một page vật lý. Đổi khoá không đủ vì tổng số page nhỏ. [S1]

**Xử lý.** Giảm số hàng mỗi page để trải tải: thêm cột đệm `char(n)` hoặc đặt `FILLFACTOR` thấp (fill factor chỉ áp dụng lúc build/rebuild ◇). Kết hợp `READPAST, UPDLOCK, ROWLOCK` để worker không xếp hàng ở tầng lock ◇. Đánh đổi: tốn RAM và I/O cho mỗi hàng.

```sql
ALTER TABLE dbo.job_queue ADD pad char(4000) NOT NULL
  CONSTRAINT df_pad DEFAULT '';
ALTER INDEX ALL ON dbo.job_queue REBUILD;
```

### 7.3 Bão cấp phát trong tempdb

**Hiện tượng.** `PAGELATCH_UP`/`EX` trên `2:x:y` khi nhiều request cùng tạo temp table.

**Cơ chế.** Hai loại tranh chấp khác nhau: (a) page cấp phát PFS/GAM/SGAM; (b) **metadata** temp object, tức các bảng hệ thống của tempdb. [S3]

**Xử lý theo đúng loại.** (a) nhiều data file bằng nhau, và nâng phiên bản để hưởng cải tiến 2019/2022. [S3] (b) memory-optimized tempdb metadata:

```sql
ALTER SERVER CONFIGURATION SET MEMORY_OPTIMIZED TEMPDB_METADATA = ON;
-- cần khởi động lại instance
```

Tài liệu khuyên chỉ bật khi thật sự có tranh chấp metadata, nên gắn tempdb vào resource pool để giới hạn bộ nhớ, và biết đường gỡ bằng tham số `-f` nếu server không khởi động được. [S3]

**Giảm từ gốc.** Bớt tạo temp object trong đường nóng; table-valued function cũng góp phần tranh chấp tempdb. [S1]

### 7.4 Latch hay chỉ là truy vấn đọc quá nhiều page?

**Hiện tượng.** `PAGELATCH_SH` cao, đội ngũ định đổi khoá clustered.

**Cơ chế.** Một plan dùng nested loop chạm cùng vài page hàng triệu lần sẽ tạo lượng lấy latch khổng lồ; tranh chấp là hệ quả của số lần truy cập.

**Cách phân biệt.** Xem Query Store (bài REL-MS-05): logical reads mỗi lần chạy có nhảy vọt không; plan có đổi không. Sửa plan hoặc index trước khi đụng tới cấu trúc vật lý. Đây là lý do tiêu chí "có vấn đề" là chờ latch **ngăn throughput tăng khi CPU còn rảnh**, không phải con số wait tuyệt đối. [S1]

### 7.5 Spinlock: CPU 100% mà không biết vì ai

**Hiện tượng.** CPU vọt theo đợt, TPS tụt, wait không đáng kể.

**Đo.**

```sql
SELECT name, collisions, spins, spins_per_collision, backoffs
FROM sys.dm_os_spinlock_stats ORDER BY spins DESC;
```

Lấy delta trong đúng khoảng sự cố, nhìn `backoffs`. [S2] Bước tiếp: phiên Extended Events bắt `sqlos.spinlock_backoff` kèm call stack, gom bằng bucketizer; cần file symbol đúng build để đọc. [S2] `type` trong filter là mã số của spinlock, tra bằng `sys.dm_xe_map_values` vì **mã khác nhau giữa các build** ◇.

**Ví dụ trong whitepaper.** `SOS_CACHESTORE` với hàng trăm tỷ spin; call stack chỉ vào đường kiểm tra quyền và metadata; cho tài khoản ứng dụng làm `sysadmin` **ở môi trường test** thì hết, xác nhận giả thuyết (không bao giờ làm ở production). [S2] Hướng sửa: ghi đủ `schema.object`, tham số hoá truy vấn, rút ngắn đường code trong engine. [S2] `LOCK_HASH` thường do rất nhiều thread cùng khoá một hàng (dữ liệu tham chiếu): tách hoặc cache ở tầng khác. [S2] SQL Server 2025 cải tiến cache bảo mật để chỉ vô hiệu entry của login bị thay đổi. [S6]

**Giới hạn.** Không có nút chỉnh cho đa số spinlock. Sau khi giảm công việc và cập nhật CU mà vẫn còn, mở case với Microsoft kèm memory dump. [S2]

### 7.6 Thêm CPU làm chậm hơn

**Hiện tượng.** Nâng từ 16 lên 64 core, TPS giảm.

**Cơ chế.** Phần tuần tự (một page, một cấu trúc) không song song được; thêm core là thêm người xếp hàng, cộng chi phí chuyển cache line giữa các NUMA node ◇. Whitepaper có đồ thị throughput giảm khi CPU tăng trong tải insert tuần tự. [S1]

**Xử lý.** Load test ở **đúng số core production**; benchmark trên máy nhỏ không lộ được lớp lỗi này.

---

## 8. Phòng thí nghiệm

> [!warning] Chưa chạy
> Không chạy được SQL Server trong môi trường viết bài. Kết quả là kỳ vọng theo tài liệu. Trên máy ít core (dưới 16) hiện tượng có thể rất yếu.

**Lab 1 — Tạo trang nóng.**

```sql
CREATE TABLE dbo.Events (
  event_id bigint IDENTITY NOT NULL CONSTRAINT PK_Events PRIMARY KEY CLUSTERED,
  payload char(100) NOT NULL DEFAULT 'x');
```

Chạy 64 phiên song song chèn từng hàng (công cụ `ostress` hoặc một chương trình Java dùng pool 64). Đo bằng delta ở mục 6.1 và truy vấn mục 6.3. Lặp lại với `OPTIMIZE_FOR_SEQUENTIAL_KEY = ON`, rồi với khoá `(bucket, event_id)`. Ghi bảng TPS, `PAGELATCH_EX` ms, p99. Bật `delayed durability` hoặc log nhanh để `WRITELOG` không che mất latch ◇.

**Lab 2 — Bảng nhỏ.** 64 phiên `UPDATE` ngẫu nhiên trên bảng 200 hàng nhỏ; so trước và sau khi đệm hàng.

**Lab 3 — Spinlock.** Chụp delta `sys.dm_os_spinlock_stats` khi chạy lab 1 để biết **mức nền** của máy bạn; không có mức nền thì không đánh giá được con số lúc sự cố.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Latch là lock nhỏ, bật RCSI là hết"
> RCSI đổi cách **lock** cho đọc; page vẫn phải latch khi đọc và ghi. [S1]

> [!question]- "`PAGELATCH` cao thì mua đĩa nhanh hơn"
> Đĩa nhanh giúp `PAGEIOLATCH`. `PAGELATCH` là tranh chấp trong RAM. [S1]

> [!question]- "`spins` hàng tỷ là sự cố"
> Số cộng dồn lớn là bình thường trên hệ OLTP chạy lâu; phải xét theo khoảng và kèm CPU bất thường. [S2]

> [!question]- "Cứ thêm thật nhiều file tempdb"
> Hướng dẫn là 8 file rồi tăng theo nhu cầu đo được; và file không chữa tranh chấp metadata. [S3]

> [!question]- "`OPTIMIZE_FOR_SEQUENTIAL_KEY` nên bật mọi index"
> Nó dành cho index thật sự có điểm nóng; mặc định tắt. [S4] Trên index không nóng, điều tiết là thừa. ◇

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Hai transaction chèn hai hàng khác nhau vào cùng page. Lock và latch xử lý thế nào?
> Row lock của hai bên không xung đột; latch `EX` trên page buộc hai thao tác sửa byte nối tiếp nhau.

> [!question]- Câu 2. Wait trên `2:1:1`. Đó là gì, làm gì?
> Page PFS đầu tiên của file 1 trong tempdb: tranh chấp cấp phát. Thêm data file cùng kích thước, giảm tạo object tạm, kiểm tra phiên bản.

> [!question]- Câu 3. Sau khi chuyển sang hash partition, báo cáo theo khoảng `event_id` chậm đi. Vì sao?
> Predicate không chứa `bucket` nên phải seek ở mọi partition rồi gộp. Cơ chế ở REL-MS-13.

> [!question]- Câu 4. CPU 95%, TPS giảm một nửa, `backoffs` của `LOCK_HASH` tăng vọt. Nghi gì?
> Rất nhiều phiên khoá cùng một tài nguyên (hàng tham chiếu nóng). Tìm truy vấn và hàng đó, giảm số lần lấy lock hoặc chuyển đọc sang cache/snapshot.

> [!question]- Câu 5. `PAGEIOLATCH_SH` trung bình 40 ms. Có phải latch contention?
> Không. Đó là chờ đọc đĩa; xem hệ I/O, buffer pool và các truy vấn đọc nhiều.

---

## 11. Checklist thực hành

- [ ] Đã lấy delta wait theo khoảng, có mức nền lúc bình thường.
- [ ] Phân biệt `PAGELATCH` và `PAGEIOLATCH`.
- [ ] Đã giải mã page ra object/index trước khi đề xuất sửa.
- [ ] Đã loại trừ plan xấu và logical reads tăng.
- [ ] Mỗi phương án (đổi khoá, hash partition, đệm hàng) ghi rõ truy vấn nào bị thiệt.
- [ ] tempdb: số file, kích thước bằng nhau, phiên bản và CU.
- [ ] Load test trên cấu hình CPU tương đương production.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Latch và lock, mode, superlatch, loại wait, các kịch bản tranh chấp, cách xử lý theo mẫu bảng, ngưỡng CPU | S1 |
| Spinlock: cơ chế, cột DMV, triệu chứng, Extended Events, ví dụ `SOS_CACHESTORE` | S2 |
| Số file tempdb, cải tiến 2019/2022, memory-optimized metadata | S3 |
| `OPTIMIZE_FOR_SEQUENTIAL_KEY` | S4 |
| `sys.dm_db_page_info` | S5 |
| Cache bảo mật SQL Server 2025 | S6 |

### Danh mục nguồn

Đọc từ kho chính thức của Microsoft Learn (`github.com/MicrosoftDocs/sql-docs`, nhánh `main`).

- **S1** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/diagnose-resolve-latch-contention.md (whitepaper SQLCAT)
- **S2** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/diagnose-resolve-spinlock-contention.md (whitepaper SQLCAT)
- **S3** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/databases/tempdb-database.md
- **S4** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/create-index-transact-sql.md (mục Sequential keys)
- **S5** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/system-dynamic-management-objects/sys-dm-db-page-info-transact-sql.md
- **S6** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/sql-server/what-s-new-in-sql-server-2025.md

> [!warning] Lưu ý trung thực
> (1) Không lab hay truy vấn nào được chạy. (2) Mục ◇ chưa đối chiếu: convoy khi mất CPU; `BTREE_INSERT_FLOW_CONTROL`; `sys.fn_PageResCracker`/`page_resource`; page 2, 3 là GAM/SGAM; tempdb là database 2; giới hạn In-Memory OLTP; fill factor; hint cho hàng đợi; mã số spinlock thay đổi theo build; chi phí NUMA; delayed durability. (3) Các ngưỡng số core và số partition là kinh nghiệm SQLCAT trên phần cứng cũ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-16-TSQL-Procedure-Trigger-Loi-Va-Giao-Dich|REL-MS-16 T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]] · [[Database-Mastery/05-Key-Value/KV-06-Redis-Van-Hanh-Bo-Nho-Eviction-Do-Tre|KV-06 Redis: vận hành, bộ nhớ, eviction và độ trễ]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
