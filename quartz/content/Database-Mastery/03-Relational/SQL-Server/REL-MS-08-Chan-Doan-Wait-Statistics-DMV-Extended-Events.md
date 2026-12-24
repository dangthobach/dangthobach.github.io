---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 34 min
tags: [database, database-mastery, sql-server, wait-statistics, dmv, extended-events, blocking, deadlock, troubleshooting, learning]
aliases: [SQL Server wait stats, SQL Server DMV, Extended Events, blocking chain, system_health]
---

# REL-MS-08 — SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events

> **Bài này dành cho ai?** Ứng dụng báo timeout, CPU trông bình thường, và bạn cần một phương pháp để trả lời "server đang **chờ cái gì**" thay vì đoán.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhánh SQL Server. Bài liên quan: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Signal wait khác resource wait thế nào, và nói gì về CPU?
> 2. Vì sao đọc `dm_os_wait_stats` thô gần như vô dụng?
> 3. `CXPACKET`, `ASYNC_NETWORK_IO`, `WRITELOG` chỉ về đâu?
> 4. Làm sao tìm head blocker khi nó đang "ngủ"?
> 5. Deadlock xảy ra lúc 3 giờ sáng thì lấy đồ thị ở đâu?
> 6. Khi server không nhận nổi kết nối mới, vào bằng đường nào?

> [!summary] TL;DR (7 dòng)
> 1. Mỗi lúc một worker hoặc **chạy**, hoặc **chờ tài nguyên**, hoặc **chờ tới lượt CPU**.
> 2. `sys.dm_os_wait_stats` cộng dồn từ lúc khởi động: luôn đo **chênh lệch trong một cửa sổ**.
> 3. Wait cho biết **chỗ nghẽn**, không tự nói **nguyên nhân**; phải đi tiếp xuống query và plan.
> 4. `dm_exec_requests` + `dm_os_waiting_tasks` cho hiện tại; Query Store cho quá khứ.
> 5. Extended Events ghi sự kiện với chi phí thấp nếu có predicate; `system_health` chạy sẵn.
> 6. Blocking xử ở **đầu chuỗi**; deadlock xử bằng đồ thị và retry.
> 7. Có baseline trước khi có sự cố, nếu không mọi con số đều "trông lạ".

---

## 0. Ẩn dụ: phòng cấp cứu

Bác sĩ không mổ ngay. Họ đo **dấu hiệu sinh tồn** (wait stats), hỏi **đau ở đâu lúc này** (DMV), xem **camera ghi lại** (Extended Events) và lật **bệnh án** (Query Store). Một chỉ số cao chưa phải bệnh: tim đập 150 khi đang chạy bộ là bình thường.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - `CXCONSUMER` tách khỏi `CXPACKET` từ 2016 SP2 / 2017 CU3; từ 2022 còn có `CXSYNC_PORT`, `CXSYNC_CONSUMER`. [D1]
> - Query Store wait stats từ 2017. [D9]
> - 2025 thêm phiên Extended Events **có thời hạn** (`MAX_DURATION`). [D5]

---

## 2. Mô hình thực thi: nền của mọi wait

SQL Server tự lập lịch (SQLOS): mỗi logical CPU có một scheduler, worker chạy **hợp tác**, tối đa 4 ms một quantum rồi tự nhường; từ 2016 có thuật toán Large Deficit First để không worker nào độc chiếm. [D10]

![[Database-Mastery/assets/dbm-rel-ms-08-01-trang-thai-worker.svg]]

- **RUNNING:** đang chạy trên scheduler.
- **RUNNABLE:** xếp hàng FIFO chờ CPU. [D10]
- **SUSPENDED:** chờ tài nguyên (lock, latch, I/O, bộ nhớ, mạng). [D10]

`wait_time_ms` **gồm cả** `signal_wait_time_ms`; signal wait là khoảng từ lúc được báo hiệu đến lúc thật sự chạy. Resource wait = hiệu của hai số. [D1] Tỷ lệ signal wait cao và bền là dấu hiệu thiếu CPU ◇; ngưỡng cụ thể là kinh nghiệm, không phải quy định.

Số worker mặc định với máy 64 bit: 512 khi ≤ 4 logical CPU; `512 + (n−4)×16` khi 5 đến 64; `512 + (n−4)×32` khi trên 64. [D11] Ví dụ 16 CPU có 704 worker. Một request song song tốn nhiều worker.

So với PostgreSQL: mỗi kết nối là một process do hệ điều hành lập lịch, `pg_stat_activity` cho **wait event tức thời** và không có bộ đếm cộng dồn theo wait type trong lõi ◇. SQL Server cho sẵn lịch sử tích luỹ, đổi lại phải biết lấy delta.

---

## 3. Bốn câu hỏi, bốn công cụ

![[Database-Mastery/assets/dbm-rel-ms-08-02-bon-tang.svg]]

---

## 4. Wait statistics

### 4.1 Đo bằng delta

```sql
SELECT wait_type, waiting_tasks_count, wait_time_ms, signal_wait_time_ms
INTO #w0 FROM sys.dm_os_wait_stats;
WAITFOR DELAY '00:01:00';

SELECT TOP (15) w1.wait_type,
       w1.wait_time_ms - w0.wait_time_ms                 AS wait_ms,
       w1.signal_wait_time_ms - w0.signal_wait_time_ms   AS signal_ms,
       w1.waiting_tasks_count - w0.waiting_tasks_count   AS waits
FROM sys.dm_os_wait_stats w1 JOIN #w0 w0 ON w0.wait_type = w1.wait_type
WHERE w1.wait_time_ms > w0.wait_time_ms
  AND w1.wait_type NOT LIKE 'SLEEP%' AND w1.wait_type NOT LIKE '%IDLE%'
ORDER BY wait_ms DESC;
```

Bộ lọc wait "nhàn rỗi" ở trên là tối giản ◇; danh sách đầy đủ dài hơn nhiều. Bộ đếm mất khi khởi động lại; xoá tay bằng `DBCC SQLPERF('sys.dm_os_wait_stats', CLEAR)` (cần `ALTER SERVER STATE`) [D1][D6], nhưng trên production nên lấy delta để không phá dữ liệu của công cụ giám sát khác.

Để so với tải: chia `wait_ms` cho thời gian cửa sổ. 180.000 ms chờ trong 60 giây nghĩa là trung bình **3 worker** luôn ở trạng thái đó.

### 4.2 Từ điển rút gọn

| Wait | Nghĩa [D1] | Bước tiếp theo |
|---|---|---|
| `PAGEIOLATCH_*` | Chờ đọc page từ đĩa | Query đọc nhiều nhất, thiếu index, độ trễ file |
| `WRITELOG` | Chờ flush log | Độ trễ đĩa log, quá nhiều commit nhỏ |
| `LOGBUFFER` | Chờ chỗ trong log buffer | Đĩa log không theo kịp |
| `LCK_M_*` | Chờ lock | Tìm head blocker |
| `PAGELATCH_*` | Tranh chấp page trong bộ nhớ | tempdb (REL-MS-06) hoặc last-page insert |
| `RESOURCE_SEMAPHORE` | Chờ memory grant | Grant quá lớn, quá nhiều query đồng thời |
| `SOS_SCHEDULER_YIELD` | Đã nhường CPU, chờ chạy lại | Query tốn CPU, plan regression |
| `THREADPOOL` | Hết worker | Gốc thường là blocking hoặc query dài |
| `ASYNC_NETWORK_IO` | Client chưa nhận kết quả | Ứng dụng đọc chậm, lấy quá nhiều hàng |
| `CXPACKET` / `CXCONSUMER` | Đồng bộ song song; consumer chờ producer là bình thường | Xem lệch hàng giữa thread, cân nhắc DOP và cost threshold |
| `HADR_SYNC_COMMIT` | Commit chờ secondary đồng bộ harden log | Mạng và đĩa của replica |

> [!warning] Wait lớn nhất không nhất thiết là vấn đề
> `CXPACKET` đứng đầu trên hệ báo cáo có thể hoàn toàn bình thường. Hỏi "request người dùng quan tâm đang chờ gì", không hỏi "server chờ gì nhiều nhất".

### 4.3 I/O theo file

```sql
SELECT DB_NAME(v.database_id) AS db, f.physical_name,
       v.io_stall_read_ms  / NULLIF(v.num_of_reads,0)  AS ms_read,
       v.io_stall_write_ms / NULLIF(v.num_of_writes,0) AS ms_write
FROM sys.dm_io_virtual_file_stats(NULL, NULL) v
JOIN sys.master_files f ON f.database_id = v.database_id AND f.file_id = v.file_id
ORDER BY ms_write DESC;
```

Đây cũng là số cộng dồn từ lúc service khởi động [D7], nên trung bình che mất đỉnh. Lấy delta như trên.

---

## 5. DMV cho hiện tại

```sql
SELECT r.session_id, r.status, r.wait_type, r.wait_time, r.wait_resource,
       r.blocking_session_id, r.cpu_time, r.logical_reads,
       s.host_name, s.program_name, t.text
FROM sys.dm_exec_requests r
JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE s.is_user_process = 1 AND r.session_id <> @@SPID
ORDER BY r.wait_time DESC;
```

- `dm_exec_requests`: một hàng cho mỗi request **đang chạy**.
- `dm_os_waiting_tasks`: một hàng cho mỗi **task** đang chờ; query song song cần view này.
- `dm_exec_sessions`: cả session đang ngủ.
- `dm_tran_locks`: ai giữ lock gì. (Mô tả bốn view này là kiến thức nền ◇.)

---

## 6. Blocking và deadlock

![[Database-Mastery/assets/dbm-rel-ms-08-03-blocking-chain.svg]]

Head blocker thường ở trạng thái `sleeping`: đã chạy xong câu lệnh nhưng chưa commit. Nó **không** có trong `dm_exec_requests`, nên truy vấn chỉ nhìn request sẽ thấy một "blocker vô hình".

```sql
SELECT s.session_id, s.status, s.open_transaction_count, s.last_request_end_time,
       s.program_name, t.text AS last_sql
FROM sys.dm_exec_sessions s
JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
CROSS APPLY sys.dm_exec_sql_text(c.most_recent_sql_handle) t
WHERE s.session_id IN (SELECT blocking_session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0)
  AND s.session_id NOT IN (SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0);
```

Để ghi lại blocking đã qua, bật **blocked process report** (mặc định tắt, đơn vị giây) [D8]:

```sql
EXEC sp_configure 'show advanced options', 1; RECONFIGURE;
EXEC sp_configure 'blocked process threshold', 10; RECONFIGURE;
```

rồi bắt event `blocked_process_report`. Báo cáo là best effort và có thể trễ vài giây; ngưỡng quá thấp sinh rất nhiều báo cáo. [D8]

**Deadlock** khác blocking: chu trình chờ không tự gỡ. Lock monitor kiểm mỗi **5 giây**, rút xuống tới 100 ms khi vừa phát hiện deadlock; nạn nhân mặc định là transaction **rẻ nhất để rollback**, trừ khi `SET DEADLOCK_PRIORITY` khác nhau; nạn nhân nhận lỗi **1205**. [D12] Ứng dụng phải retry cả transaction, có độ trễ ngẫu nhiên. [D12] Với Spring: retry phải bao **ngoài** `@Transactional`.

---

## 7. Extended Events

Mô hình [D2]: **event** (điểm phát trong engine) → **predicate** (lọc ngay tại chỗ) → **action** (gắn thêm ngữ cảnh) → **target** (ring buffer, event file, …), gom trong một **session**. Predicate được đánh giá trước khi thu dữ liệu, là lý do chính khiến nó rẻ hơn kiểu trace thu hết rồi lọc ◇.

```sql
CREATE EVENT SESSION slow_and_blocked ON SERVER
ADD EVENT sqlserver.rpc_completed(
    ACTION (sqlserver.client_app_name, sqlserver.query_hash)
    WHERE duration > 1000000),              -- micro giây ◇
ADD EVENT sqlserver.sql_batch_completed(
    WHERE duration > 1000000),
ADD EVENT sqlserver.blocked_process_report
ADD TARGET package0.event_file(SET filename = N'slow.xel', max_file_size = 100, max_rollover_files = 5)
WITH (MAX_MEMORY = 4 MB, EVENT_RETENTION_MODE = ALLOW_SINGLE_EVENT_LOSS, MAX_DISPATCH_LATENCY = 30 SECONDS);
ALTER EVENT SESSION slow_and_blocked ON SERVER STATE = START;
```

`MAX_MEMORY` mặc định 4 MB, `MAX_DISPATCH_LATENCY` mặc định 30 giây. [D5] Chế độ giữ event là đánh đổi: cho phép mất event để không chặn workload, hoặc `NO_EVENT_LOSS` và chấp nhận engine phải chờ buffer ◇.

Ứng dụng Java dùng prepared statement chủ yếu đi qua **RPC**, nên chỉ bắt `sql_batch_completed` sẽ bỏ sót phần lớn ◇.

### 7.1 `system_health`: hộp đen có sẵn

Session mặc định ghi [D3]:
- chờ lock quá **30 giây**; chờ latch quá **15 giây**;
- preemptive wait dài;
- lỗi severity ≥ 20 và một số lỗi bộ nhớ;
- **mọi deadlock**, kèm đồ thị.

Target là ring buffer và event file, có giới hạn kích thước và số file (khác nhau theo phiên bản, edition) nên dữ liệu cũ **bị đè** [D3]. Sau sự cố hãy sao chép file `.xel` sớm.

```sql
SELECT CAST(event_data AS xml) AS x
FROM sys.fn_xe_file_target_read_file('system_health*.xel', NULL, NULL, NULL)
WHERE object_name = 'xml_deadlock_report';
```

### 7.2 Đọc đồ thị deadlock

Ba phần cần xem: `victim-list`, `process-list` (mỗi process có `inputbuf`, isolation level, lock mode đang xin), và `resource-list` (ai giữ, ai chờ trên key/page/object nào) ◇. Câu hỏi: hai transaction lấy tài nguyên **theo thứ tự nào**? Có index nào thiếu khiến quét rộng và khoá nhiều hơn cần không?

---

## 8. Query Store: phần "quá khứ"

Query Store gộp wait thành category: `CPU` (SOS_SCHEDULER_YIELD), `Lock` (LCK_M_%), `Latch`, `Buffer Latch` (PAGELATCH_%), `Buffer IO` (PAGEIOLATCH_%), `Tran Log IO` (WRITELOG, LOGBUFFER, …), `Network IO`, `Parallelism`, `Memory`. [D9]

```sql
SELECT TOP (10) q.query_id, ws.wait_category_desc, SUM(ws.total_query_wait_time_ms) AS ms
FROM sys.query_store_wait_stats ws
JOIN sys.query_store_runtime_stats_interval i ON i.runtime_stats_interval_id = ws.runtime_stats_interval_id
JOIN sys.query_store_plan p  ON p.plan_id = ws.plan_id
JOIN sys.query_store_query q ON q.query_id = p.query_id
WHERE i.start_time >= DATEADD(hour, -3, SYSUTCDATETIME())
GROUP BY q.query_id, ws.wait_category_desc
ORDER BY ms DESC;
```

Đây là cầu nối từ "server chờ gì" sang "**query nào** chờ". Xem cách đọc plan ở REL-MS-05.

---

## 9. Quy trình khi có sự cố

1. **Phạm vi:** một query, một database hay cả instance? Bắt đầu từ lúc nào? Có deploy, job, hay thay đổi dữ liệu?
2. **Hiện tại:** chạy truy vấn mục 5; có chuỗi blocking không.
3. **Cửa sổ 60 giây:** delta wait stats và file stats; so baseline.
4. **Khoanh query:** Query Store theo CPU, reads, wait.
5. **Plan:** có đổi plan không; ước lượng so thực tế.
6. **Giảm đau** có đảo ngược được (force plan, kill head blocker, tắt job), rồi mới sửa gốc.
7. **Lưu bằng chứng** trước khi restart: restart xoá wait stats, DMV và plan cache.

**Baseline:** job mỗi vài phút ghi delta wait, file stats và một số counter vào bảng riêng. Không có nó, không ai biết 5 ms `WRITELOG` là thường hay bất thường.

---

## 10. Những vấn đề hóc búa

### 10.1 Con số trung bình từ lúc khởi động đánh lừa

**Hiện tượng.** Top wait là thứ của đợt backup tuần trước.
**Cơ chế.** Bộ đếm cộng dồn, không có chiều thời gian. [D1]
**Xử lý.** Luôn delta; lưu chuỗi thời gian.
**Giới hạn.** Delta 60 giây vẫn có thể trượt một cơn nghẽn 2 giây; cần XE cho sự kiện ngắn.

### 10.2 Hết worker: server "đứng" mà CPU thấp

**Hiện tượng.** Không kết nối được, timeout hàng loạt, `THREADPOOL`.
**Cơ chế.** Mọi worker bận, thường vì hàng trăm session cùng bị chặn sau một head blocker; request mới xếp hàng chờ worker. [D1][D11]
**Phát hiện.** Kết nối bằng **DAC** (dedicated administrator connection), dùng được khi server không còn phản hồi thường [D11]: `sqlcmd -S admin:ten_server` ◇. Kiểm DAC từ xa đã được cho phép **trước** khi cần ◇.
**Xử lý.** Kill head blocker. Tăng `max worker threads` chỉ mua thời gian; tài liệu khuyên tìm thứ đang giữ worker trước. [D11] Ở ứng dụng: trần pool kết nối hợp lý và timeout.

### 10.3 `ASYNC_NETWORK_IO` bị đổ cho mạng

**Cơ chế.** Server đã có kết quả nhưng client chưa đọc; lock và worker vẫn bị giữ trong lúc đó. [D1]
**Thường gặp ở ứng dụng.** Duyệt `ResultSet` và gọi dịch vụ ngoài cho từng hàng; lấy cả triệu hàng rồi lọc trong bộ nhớ.
**Xử lý.** Đọc hết rồi mới xử lý theo lô, phân trang, chỉ lấy cột cần. Chỉ kiểm mạng sau khi loại trừ ứng dụng.

### 10.4 Chẩn đoán song song sai hướng

**Cơ chế.** `CXCONSUMER` là chờ bình thường; `CXPACKET` cao có thể do **lệch phân phối hàng** giữa các thread, một thread làm 95% việc. [D1]
**Phát hiện.** Actual plan: số hàng theo từng thread ◇.
**Xử lý.** Sửa ước lượng và index trước; hạ `MAXDOP` hay tăng cost threshold là biện pháp toàn cục, ảnh hưởng mọi query.

### 10.5 Công cụ quan sát tự gây sự cố

**Cơ chế.** Session XE bắt event tần suất cực cao (`wait_info` không lọc, plan XML sau thực thi) tốn CPU; `NO_EVENT_LOSS` khiến workload chờ telemetry ◇. Truy vấn DMV lấy plan XML cho cả cache cũng nặng.
**Xử lý.** Predicate chặt, không dùng `NO_EVENT_LOSS`, đặt `MAX_DURATION` (2025) [D5], xoá session thử nghiệm sau khi dùng.

### 10.6 Deadlock trên "hai câu lệnh không liên quan"

**Cơ chế.** Một câu đọc đi qua nonclustered index rồi lookup clustered index; câu ghi sửa clustered rồi cập nhật nonclustered. Hai thứ tự ngược nhau trên cùng một hàng tạo chu trình.
**Phát hiện.** Đồ thị deadlock cho thấy hai `KEY` thuộc hai index.
**Xử lý.** Index phủ để bỏ lookup; RCSI để người đọc không xin shared lock ◇; giữ transaction ngắn; retry lỗi 1205. [D12]

---

## 11. Lab tự chạy

> [!info] Chưa chạy
> Không có SQL Server ở môi trường viết bài. Kỳ vọng suy ra từ tài liệu.

```sql
CREATE TABLE dbo.acc(id int PRIMARY KEY, bal int); INSERT dbo.acc VALUES (1,100),(2,100);
-- Lab 1: head blocker ngủ
-- session A: BEGIN TRAN; UPDATE dbo.acc SET bal=bal+1 WHERE id=1;   (không commit)
-- session B: UPDATE dbo.acc SET bal=bal+1 WHERE id=1;
-- session C: chạy truy vấn mục 5 và mục 6. Kỳ vọng B chờ LCK_M_*, A không có trong dm_exec_requests.
-- Lab 2: deadlock
-- A: BEGIN TRAN; UPDATE dbo.acc SET bal=1 WHERE id=1;
-- B: BEGIN TRAN; UPDATE dbo.acc SET bal=2 WHERE id=2;
-- A: UPDATE dbo.acc SET bal=1 WHERE id=2;
-- B: UPDATE dbo.acc SET bal=2 WHERE id=1;   -- một bên nhận 1205
-- Sau đó đọc xml_deadlock_report từ system_health.
```

Lab 3: chạy một `SELECT` trả vài triệu hàng bằng client cố ý đọc chậm (ngủ giữa các hàng) và quan sát `ASYNC_NETWORK_IO`.

---

## 12. Hiểu lầm thường gặp

> [!question]- "CPU thấp nghĩa là server rảnh"
> Worker có thể đang chờ lock, I/O hay memory grant; hoặc đã hết worker.

> [!question]- "Thấy CXPACKET thì đặt MAXDOP = 1"
> Bạn tắt song song cho mọi query, kể cả những query cần nó. Tìm query lệch trước.

> [!question]- "`NOLOCK` giải quyết blocking"
> Nó đọc dữ liệu chưa commit, có thể thiếu hoặc lặp hàng ◇. Cân nhắc RCSI.

> [!question]- "Deadlock là bug của database"
> Đó là hệ quả của thứ tự lấy khoá; engine phát hiện và phá chu trình, ứng dụng phải retry. [D12]

> [!question]- "Restart là cách sửa"
> Restart xoá bằng chứng và plan cache, nguyên nhân vẫn còn.

---

## 13. Tự kiểm tra

> [!question]- Câu 1. Trong cửa sổ 60 giây, `wait_ms` = 600.000 cho `LCK_M_X`. Nghĩa là gì?
> Trung bình khoảng 10 worker liên tục chờ lock X. Tìm head blocker.

> [!question]- Câu 2. `wait_time_ms` = 10.000, `signal_wait_time_ms` = 7.000. Đọc sao?
> Phần lớn thời gian là chờ CPU sau khi tài nguyên đã sẵn: nghi áp lực CPU, không phải tài nguyên đó.

> [!question]- Câu 3. 16 logical CPU, `max worker threads` = 0. Bao nhiêu worker?
> `512 + 12 × 16 = 704`. [D11]

> [!question]- Câu 4. Deadlock đêm qua, không bật gì thêm. Lấy ở đâu?
> `system_health`, event `xml_deadlock_report`, nếu file chưa bị đè. [D3]

> [!question]- Câu 5. Vì sao bật XE `sql_batch_completed` mà không thấy query của service Java?
> Prepared statement đi theo RPC; cần `rpc_completed`.

---

## 14. Checklist

- [ ] Có baseline delta wait stats và file stats.
- [ ] Query Store bật, wait capture `ON`.
- [ ] Blocked process threshold và một XE session gọn, có rollover.
- [ ] Biết cách kết nối DAC và đã thử.
- [ ] Ứng dụng xử lý lỗi 1205 bằng retry toàn transaction.
- [ ] Runbook ghi: thu gì trước khi restart hoặc kill.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Cột wait stats, signal wait, ý nghĩa các wait type | D1 |
| Mô hình Extended Events | D2 |
| `system_health` | D3 |
| `MAX_MEMORY`, dispatch latency, retention, `MAX_DURATION` | D5 |
| Xoá wait stats | D6 |
| File stats cộng dồn | D7 |
| Blocked process threshold | D8 |
| Category wait trong Query Store | D9 |
| Lập lịch hợp tác, quantum, trạng thái | D10 |
| Công thức max worker, DAC | D11 |
| Deadlock monitor, victim, 1205 | D12 |

- **D1** https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-objects/sys-dm-os-wait-stats-transact-sql
- **D2** https://learn.microsoft.com/en-us/sql/relational-databases/extended-events/extended-events
- **D3** https://learn.microsoft.com/en-us/sql/relational-databases/extended-events/use-the-system-health-session
- **D5** https://learn.microsoft.com/en-us/sql/t-sql/statements/create-event-session-transact-sql
- **D6** https://learn.microsoft.com/en-us/sql/t-sql/database-console-commands/dbcc-sqlperf-transact-sql
- **D7** https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-objects/sys-dm-io-virtual-file-stats-transact-sql
- **D8** https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/blocked-process-threshold-server-configuration-option
- **D9** https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-query-store-wait-stats-transact-sql
- **D10** https://learn.microsoft.com/en-us/sql/relational-databases/thread-and-task-architecture-guide
- **D11** https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option
- **D12** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-deadlocks-guide

> Lưu ý trung thực: (1) **Chưa chạy lab hay câu lệnh nào.** (2) Điểm ◇: ngưỡng signal wait; so sánh PostgreSQL; bộ lọc wait nhàn rỗi; mô tả các DMV ở mục 5; đơn vị `duration` của XE; predicate và `NO_EVENT_LOSS`; RPC của JDBC; cấu trúc XML deadlock; cú pháp và cấu hình DAC; thống kê theo thread; `NOLOCK` và RCSI. Các truy vấn mẫu (kể cả `fn_xe_file_target_read_file`) viết theo hiểu biết, hãy chạy thử trước khi đưa vào runbook. (3) Tài liệu đọc qua công cụ tóm tắt.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
