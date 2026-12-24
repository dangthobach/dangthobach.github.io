---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, oracle, relational, performance, awr, ash, addm, wait-event, db-time, sql-trace, diagnostics, learning]
aliases: [Oracle AWR, Oracle ASH, Oracle ADDM, Oracle wait event, DB time, average active sessions, Oracle 10046 trace, TKPROF, Oracle Diagnostics Pack]
---

# REL-ORA-07 — Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM

> **Bài này dành cho ai?** Bạn được gọi lúc "database chậm" và cần đi từ câu than phiền tới một nguyên nhân có số liệu, thay vì lướt một report 40 trang tìm con số trông lạ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Nền cơ chế: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] và [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. DB time là gì, và vì sao một phút đồng hồ có thể chứa 40 phút DB time?
> 2. Wait event đứng đầu report có chắc là vấn đề không?
> 3. ASH và AWR khác nhau ở bản chất dữ liệu nào?
> 4. Vì sao không được tính độ trễ trung bình từ mẫu ASH?
> 5. ADDM bỏ lỡ loại sự cố nào?
> 6. Không có Diagnostics Pack thì chẩn đoán bằng gì?

> [!summary] TL;DR
> 1. Đơn vị đo chung là **DB time**: CPU cộng wait không idle của các foreground session. Mọi thứ khác là phân rã của nó.
> 2. **Wait event** cho biết session đang đợi gì; `P1/P2/P3` cho biết đợi *cái nào*.
> 3. Bộ đếm cộng dồn → **AWR** (ảnh chụp mỗi giờ, giữ 8 ngày); mẫu trạng thái mỗi giây → **ASH**.
> 4. AWR trả lời "cả giai đoạn tiêu thời gian vào đâu"; ASH trả lời "ai, câu nào, chặn bởi ai, lúc mấy giờ".
> 5. **ADDM** tự phân tích cặp snapshot và xếp finding theo DB time.
> 6. ASH, ADDM và phần lớn `DBA_HIST_*` cần **Diagnostics Pack** trên Enterprise Edition. Kiểm license trước khi truy vấn.
> 7. Khi cần chính xác từng lệnh của một session: **SQL trace** + `TKPROF`.

---

## 0. Ẩn dụ: phòng cấp cứu

`V$SYS_TIME_MODEL` và wait event là các chỉ số tổng như nhiệt độ, mạch. AWR là bệnh án ghi mỗi giờ. ASH là camera chụp phòng mỗi giây: thấy ai đang nằm đâu, chờ ai, nhưng bỏ qua việc xảy ra giữa hai khung hình. SQL trace là máy monitor gắn riêng cho một bệnh nhân: ghi đủ, nhưng không gắn cho cả bệnh viện được.

---

## 1. DB time: đơn vị của mọi phép so sánh

**DB time** là tổng thời gian trong các lời gọi database của foreground session, gồm CPU và wait không idle, cộng dồn từ lúc instance khởi động. Nó có thể lớn hơn thời gian trôi qua: 4 session cùng bận trong 30 phút cho khoảng 120 phút DB time. [MDP]

![[Database-Mastery/assets/dbm-rel-ora-07-db-time-aas.svg]]

Chia DB time cho độ dài cửa sổ được **average active sessions (AAS)**: trung bình có bao nhiêu session đang làm việc hoặc đang chờ việc gì đó ◇. AAS là con số đầu tiên nên nhìn:

- AAS rất thấp mà người dùng kêu chậm: thời gian mất **ngoài** database (pool cạn, GC, mạng, vòng lặp N+1 gửi hàng nghìn lệnh nhỏ).
- AAS vượt số core nhiều và chủ yếu là CPU: thiếu CPU; các wait khác bị phóng đại vì session xếp hàng chờ core.
- AAS cao và dồn vào một wait class: theo class đó mà đi.

Vì DB time cộng dồn, mọi phân tích phải lấy **hiệu** hai thời điểm:

```sql
SELECT stat_name, ROUND(value/1e6) AS sec
FROM   v$sys_time_model
WHERE  stat_name IN ('DB time','DB CPU','sql execute elapsed time',
                     'parse time elapsed','hard parse elapsed time','PL/SQL execution elapsed time');
```

Các dòng time model **lồng nhau** (hard parse nằm trong parse), không cộng lại thành DB time ◇.

---

## 2. Wait event

### 2.1 Wait class

Wait event được gom thành các class: `Administrative`, `Application`, `Cluster`, `Commit`, `Concurrency`, `Configuration`, `Idle`, `Network`, `Other`, `Scheduler`, `System I/O`, `User I/O`. Ví dụ: chờ khoá hàng thuộc `Application`, chờ redo sau commit thuộc `Commit`, chờ đọc block thuộc `User I/O`. Session được coi là **active** khi đang trên CPU hoặc chờ một event không thuộc `Idle`. [MDP]

### 2.2 Các event phải đọc được ngay

| Event | Nghĩa | Tham số | Hướng đi tiếp |
|---|---|---|---|
| `db file sequential read` | Chờ đọc **một** block [WE] | `file#, block#, blocks` | Đường index; xem SQL nào đọc nhiều |
| `db file scattered read` | Chờ đọc **nhiều** block vào cache [WE] | như trên | Full scan hoặc fast full scan |
| `direct path read` | Chờ I/O bất đồng bộ đọc thẳng, không qua buffer cache [WE] | `descriptor, first dba, block cnt` | Parallel query, serial direct read bảng lớn |
| `log file sync` | Commit chờ LGWR ghi redo và báo lại [WE] | `buffer#` | Tần suất commit; độ trễ đĩa redo |
| `log file parallel write` | LGWR ghi redo xuống file [WE] | `files, blocks, requests` | Phần I/O của `log file sync` |
| `buffer busy waits` | Không pin được buffer do phiên khác đang pin [WE] | `file#, block#, class#` | Block nóng |
| `read by other session` | Chờ phiên khác đọc xong block vào cache [WE] | `file#, block#, class#` | Nhiều phiên cùng đọc một vùng lạnh |
| `enq: TX - row lock contention` | Chờ hàng bị transaction khác khoá, trùng unique key, hoặc đoạn bitmap [WE] | | Tìm blocker |
| `latch free` | Chờ latch bận [WE] | `address, number, tries` | `V$LATCHNAME` |
| `cursor: pin S wait on X` | Chờ mutex của cursor đang bị giữ exclusive [WE] | `P1` hash của cursor, `P2` chứa SID đang giữ | Hard parse, mutex |
| `log file switch (checkpoint incomplete / archiving needed)` | Không xoay được redo log [WE] | | Cỡ redo, archiver |
| `SQL*Net message from client` | Server chờ client gửi lệnh tiếp [WE] | | **Idle**; bỏ qua khi xếp hạng |

`log file sync` cao mà `log file parallel write` thấp thì đĩa không phải thủ phạm: thời gian nằm ở khâu đánh thức LGWR và foreground, thường do CPU bão hoà ◇.

### 2.3 Đọc trạng thái hiện tại

```sql
SELECT sid, serial#, sql_id, event, wait_class, state,
       p1, p2, p3, blocking_session, row_wait_obj#
FROM   v$session
WHERE  type = 'USER' AND status = 'ACTIVE' AND wait_class <> 'Idle';
```

Chú ý `state`: khi nó khác `WAITING`, cột `event` là **lần chờ gần nhất** đã xong, và session đang dùng CPU ◇. Đây là lỗi đọc số liệu rất phổ biến.

Ở mức tích luỹ: `V$SYSTEM_EVENT` (toàn instance), `V$SESSION_EVENT` (từng session), `V$SESSION_WAIT` (đang chờ, kèm `P1..P3`). Xếp hạng theo **thời gian chờ**, không theo số lần. [TG]

Trung bình che mất đuôi. `V$EVENT_HISTOGRAM` cho phân bố độ trễ theo bucket ◇: trung bình 2 ms có thể là 99% ở 0,5 ms và 1% ở 150 ms.

---

## 3. Đường đi của số liệu

![[Database-Mastery/assets/dbm-rel-ora-07-nguon-so-lieu.svg]]

### 3.1 AWR

AWR thu thập và giữ thống kê: thống kê theo object, time model, một phần system và session statistics, SQL tốn elapsed và CPU nhiều nhất, và dữ liệu ASH. Mặc định chụp **mỗi giờ**, giữ **8 ngày**, lưu trong `SYSAUX`; một hệ khoảng 10 active session cần cỡ 200–300 MB. Đặt interval bằng 0 là tắt thu thập, điều tài liệu khuyến cáo mạnh là đừng làm. [GS]

Một **AWR report** là hiệu của hai snapshot. Hai hệ quả:

- Sự cố 3 phút trong khung 60 phút bị pha loãng 20 lần.
- Instance restart giữa hai snapshot làm hiệu vô nghĩa ◇.

```sql
EXEC DBMS_WORKLOAD_REPOSITORY.CREATE_SNAPSHOT;                 -- chụp tay trước và sau một bài test
EXEC DBMS_WORKLOAD_REPOSITORY.MODIFY_SNAPSHOT_SETTINGS(interval => 30, retention => 45*24*60);
@?/rdbms/admin/awrrpt.sql
@?/rdbms/admin/awrddrpt.sql   -- so sánh hai giai đoạn
```

Hai script report và thủ tục trên là kiến thức nền ◇.

**Baseline** là một tập snapshot được giữ khỏi bị purge, dùng để so sánh; có loại cố định, moving window (mặc định bằng retention, 8 ngày) và template lặp lại. [GS] Tạo baseline cho một tuần "khoẻ mạnh" là việc rẻ nhất giúp chẩn đoán về sau: không có mốc so sánh thì mọi con số đều trông đáng ngờ.

**Thứ tự đọc một AWR report** (quy trình gợi ý, không phải quy định):

1. Elapsed và DB time → AAS.
2. Top timed events, kể cả dòng `DB CPU`.
3. Load profile: redo/giây, logical reads, hard parse, commit.
4. SQL ordered by elapsed, CPU, gets, reads; đối chiếu với event đứng đầu.
5. Segment statistics để tìm object nóng.
6. Cuối cùng mới tới các hit ratio. Buffer cache hit 99,9% hoàn toàn có thể đi cùng một câu SQL đọc logic hàng tỷ block.

### 3.2 ASH

Database lấy mẫu các session active **mỗi giây** và giữ trong buffer vòng ở SGA; chỉ một phần mẫu được ghi xuống đĩa, xem qua `DBA_HIST_ACTIVE_SESS_HISTORY`. Trên Active Data Guard standby và ASM instance, mẫu chỉ có trong `V$ACTIVE_SESSION_HISTORY`, không ghi xuống. [MDP] Tỷ lệ ghi xuống thường được nêu là 1 trên 10 ◇.

Buffer vòng có kích thước hữu hạn: hệ rất bận thì lịch sử trong bộ nhớ ngắn lại, nên sự cố đêm qua có thể chỉ còn trong bản `DBA_HIST` ◇.

Mỗi mẫu là một hàng: thời điểm, session, `sql_id`, trạng thái (`ON CPU` hoặc `WAITING`), event, object, blocker ◇. Đó là một bảng fact; chẩn đoán là `GROUP BY`:

```sql
-- 15 phút qua: thời gian đi đâu
SELECT CASE session_state WHEN 'ON CPU' THEN 'CPU' ELSE event END AS what,
       sql_id, COUNT(*) AS approx_sec,
       ROUND(100*RATIO_TO_REPORT(COUNT(*)) OVER (), 1) AS pct
FROM   v$active_session_history
WHERE  sample_time > SYSTIMESTAMP - INTERVAL '15' MINUTE
GROUP  BY CASE session_state WHEN 'ON CPU' THEN 'CPU' ELSE event END, sql_id
ORDER  BY approx_sec DESC FETCH FIRST 15 ROWS ONLY;

-- AAS theo phút: tìm đúng lúc bắt đầu xấu
SELECT TRUNC(sample_time,'MI') AS minute, ROUND(COUNT(*)/60,1) AS aas
FROM   v$active_session_history
WHERE  sample_time > SYSTIMESTAMP - INTERVAL '2' HOUR
GROUP  BY TRUNC(sample_time,'MI') ORDER BY 1;
```

Report dựng sẵn `ashrpt.sql` có các phần Top Events, Top SQL (kể cả SQL dùng literal), Top Blocking Sessions, Top DB Objects, Activity Over Time. [ASH]

### 3.3 Thiên lệch của lấy mẫu

![[Database-Mastery/assets/dbm-rel-ora-07-ash-lay-mau.svg]]

- **Đếm mẫu** ước lượng được **thời gian**: 45 mẫu trên một event nghĩa là khoảng 45 giây-session.
- Không đếm được **số lần**: một mẫu có thể là một wait 1 giây hoặc một trong hàng trăm wait 10 ms.
- Sự kiện ngắn hơn một giây và hiếm có thể không để lại mẫu nào.
- `AVG(time_waited)` trên mẫu bị kéo lên vì wait dài có xác suất bị chụp cao hơn ◇.
- Vài mẫu là nhiễu. Kết luận từ 6 mẫu trong một giờ không có giá trị.

---

## 4. ADDM

ADDM phân tích một cặp AWR snapshot, đi từ triệu chứng xuống nguyên nhân gốc với mục tiêu giảm DB time. Mỗi finding có **impact** (phần DB time ước lượng) và các recommendation kèm **benefit**; loại finding gồm problem, symptom, information, warning. Impact chồng lấn nhau nên tổng có thể quá 100%. Nó chạy tự động sau mỗi snapshot và chạy tay được qua `DBMS_ADDM`. [ADDM]

| Chế độ | Phạm vi | Nguồn |
|---|---|---|
| Database mode | Mọi instance của RAC, DB time cộng lại | [ADDM] |
| Instance / Partial | Một hoặc một nhóm instance | [ADDM] |
| Real-Time ADDM | MMON kiểm tra mỗi 3 giây, kích hoạt khi tải cao, nghẽn CPU hoặc I/O, hung session, deadlock | [ADDM] |

**Cấu hình cần biết**: `STATISTICS_LEVEL` là `TYPICAL` (mặc định) hoặc `ALL`, đặt `BASIC` sẽ tắt ADDM; `CONTROL_MANAGEMENT_PACK_ACCESS` mặc định `DIAGNOSTIC+TUNING`, đặt `NONE` cũng tắt. Tham số `DBIO_EXPECTED` (thời gian đọc một block kỳ vọng, mặc định 10000 µs) nên được đo và đặt đúng theo phần cứng, nếu không ADDM đánh giá I/O lệch. [ADDM]

```sql
SELECT type, impact, message
FROM   dba_addm_findings
WHERE  task_name = (SELECT MAX(task_name) KEEP (DENSE_RANK LAST ORDER BY task_id)
                    FROM dba_addm_tasks)
ORDER  BY impact DESC;
```

Truy vấn này dùng tên view theo kiến thức nền cho `DBA_ADDM_TASKS` ◇.

**Giới hạn.** ADDM chỉ thấy những gì AWR ghi; retention ngắn làm giảm độ chính xác [GS]. Trong một PDB, nó bỏ các vấn đề cấp CDB như buffer cache hay SGA quá nhỏ, nghẽn CPU, thông điệp cluster. [ADDM] Và nó không biết nghiệp vụ: finding "SQL này tốn nhiều CPU" không nói được rằng câu đó lẽ ra không cần chạy 40 000 lần mỗi phút.

---

## 5. SQL trace: khi cần từng lệnh một

`DBMS_MONITOR` bật trace theo session, theo client identifier, theo service/module/action, hoặc toàn instance. `waits => true` ghi cả wait event, `binds => true` ghi giá trị bind. [TR]

```sql
BEGIN
  DBMS_MONITOR.CLIENT_ID_TRACE_ENABLE(client_id => 'order-api:req-7f3a',
                                      waits => TRUE, binds => FALSE);
END;
/
-- tái hiện lỗi, rồi
EXEC DBMS_MONITOR.CLIENT_ID_TRACE_DISABLE(client_id => 'order-api:req-7f3a')
```

```bash
tkprof ora_12345.trc out.prf sys=no sort=prsela,exeela,fchela
```

Trong output, `query` là buffer đọc ở consistent mode, `current` là current mode (logical I/O là tổng hai cột), `disk` là đọc vật lý; dòng row source cho `cr`, `r`, `w`, `time`. [TR]

Bẫy mà tài liệu nêu [TR]:

- Trace tốn tài nguyên; bật hẹp và nhớ tắt. Trace mức database đè lên trace mức session.
- `explain=` chạy lại plan với giả định bind là `VARCHAR`, có thể hiện plan khác plan thật.
- TKPROF không báo `COMMIT`/`ROLLBACK`.
- Recursive SQL được liệt kê riêng, không cộng vào câu gây ra nó.
- Cursor chưa đóng thì không có plan thực tế.

Với connection pool, một session vật lý phục vụ nhiều request, nên trace theo SID thường bắt nhầm. Đặt `CLIENT_IDENTIFIER`, `MODULE`, `ACTION` từ ứng dụng (JDBC: `Connection.setClientInfo` ◇) là điều kiện để cả trace lẫn ASH quy được tải về đúng chức năng.

---

## 6. License và phương án không cần pack

Trên Enterprise Edition, **Oracle Diagnostics Pack** là gói trả thêm, gồm AWR, ADDM, ASH và các tính năng liên quan; nó đi kèm bản **Free** và một số dịch vụ cloud, và không có cho SE2. Theo [LIC], những thứ cần license gồm:

- `V$ACTIVE_SESSION_HISTORY` (và `X$ASH`).
- Mọi view `DBA_HIST_*` trừ một số ngoại lệ (`DBA_HIST_SNAPSHOT`, `DBA_HIST_DATABASE_INSTANCE`, `DBA_HIST_SNAP_ERROR`, `DBA_HIST_SEG_STAT`, `DBA_HIST_SEG_STAT_OBJ`, `DBA_HIST_UNDOSTAT`).
- Mọi view `DBA_ADDM_*`.

**SQL Monitoring** (`V$SQL_MONITOR`, `V$SQL_PLAN_MONITOR`, `DBMS_SQL_MONITOR`) thuộc **Tuning Pack**, gói này lại đòi Diagnostics Pack. [LIC]

`CONTROL_MANAGEMENT_PACK_ACCESS` điều khiển chức năng được bật, không phải bằng chứng bạn có license: mặc định của nó là bật cả hai [ADDM]. Truy vấn được **không** có nghĩa là được phép.

| Nhu cầu | Không có pack |
|---|---|
| Ai đang chờ gì | `V$SESSION`, `V$SESSION_WAIT` |
| Thời gian đi đâu | Tự chụp hiệu `V$SYSTEM_EVENT`, `V$SYS_TIME_MODEL` |
| Lịch sử theo snapshot | Statspack ◇ |
| Thay ASH | Job tự lấy mẫu `V$SESSION` vào bảng riêng |
| Plan thực tế | `DBMS_XPLAN.DISPLAY_CURSOR` với `ALLSTATS LAST` |
| Một session | SQL trace + TKPROF |

---

## 7. Những vấn đề hóc búa

### 7.1 Report "không có gì lạ" nhưng người dùng kêu treo

**Hiện tượng.** AWR của giờ sự cố trông gần giống giờ thường.

**Cơ chế.** Report lấy trung bình cả khoảng. Một lần khoá dây chuyền 90 giây trong 3600 giây bị hoà vào nền. [GS]

**Đo.** ASH theo phút (mục 3.2) để tìm đỉnh AAS, rồi phân rã riêng khoảng đó.

**Xử lý.** Thu hẹp cửa sổ quan sát; cân nhắc snapshot dày hơn; giám sát AAS liên tục ở độ phân giải giây. Kiểm cả report Real-Time ADDM trong `DBA_HIST_REPORTS`. [ADDM]

**Giới hạn.** Không có mẫu thì không dựng lại được. Sự cố đã rời buffer ASH chỉ còn độ phân giải thưa trong DBA_HIST ◇, quá retention thì mất hẳn.

### 7.2 Top event là triệu chứng, không phải gốc

**Hiện tượng.** `enq: TX - row lock contention` chiếm 70% DB time.

**Cơ chế.** Người chờ được ghi nhận; người **giữ** khoá có thể đang idle (ứng dụng mở transaction rồi gọi HTTP) nên không active và không có mặt trong ASH.

**Đo.** Lần theo `BLOCKING_SESSION` tới gốc:

```sql
SELECT blocking_session, blocking_session_serial#, COUNT(*) AS samples,
       COUNT(DISTINCT session_id) AS victims
FROM   v$active_session_history
WHERE  event = 'enq: TX - row lock contention'
AND    sample_time > SYSTIMESTAMP - INTERVAL '30' MINUTE
GROUP  BY blocking_session, blocking_session_serial#
ORDER  BY samples DESC;
```

Sau đó xem blocker trong `V$SESSION`: `status = 'INACTIVE'`, `prev_sql_id`, `module`, `last_call_et` ◇.

**Xử lý.** Sửa ranh giới transaction: không gọi mạng khi đang giữ khoá; đặt timeout; `SELECT … FOR UPDATE NOWAIT` hoặc `WAIT n` ở chỗ có thể chọn thất bại nhanh ◇.

### 7.3 `log file sync`: đĩa chậm hay commit quá nhiều

**Cơ chế.** Mỗi commit chờ LGWR ghi redo và báo lại [WE]; thời gian đó gồm I/O, lập lịch CPU và xếp hàng sau lần ghi trước ◇.

**Đo.** So trung bình và histogram của `log file sync` với `log file parallel write`; tính commit cộng rollback mỗi giây từ `V$SYSSTAT`. [TG]

**Xử lý.** Parallel write cao: đưa redo sang đĩa trễ thấp. Số commit cao: gộp transaction, batch DML trong JDBC với một commit cho cả lô. Parallel write thấp, sync cao: xem CPU. `COMMIT WRITE NOWAIT` đổi độ bền lấy tốc độ, chỉ dùng cho dữ liệu mất được ◇.

### 7.4 CPU bão hoà làm mọi wait trông xấu

**Hiện tượng.** I/O, latch, commit đều tăng cùng lúc.

**Cơ chế.** Khi session phải chờ core, thời gian chờ lịch bị tính lẫn vào wait đang đo và phần còn lại không được ghi là CPU, khiến DB time lớn hơn tổng CPU cộng wait thật ◇.

**Đo.** Load profile và thống kê OS trong AWR; số mẫu `ON CPU` mỗi giây so với số core; run queue.

**Xử lý.** Tìm SQL đốt CPU trước (thường là logical read khổng lồ hoặc hard parse), rồi mới bàn thêm CPU. Đừng sửa các wait "phụ".

### 7.5 Cùng SQL, hôm nay chậm: plan đổi hay dữ liệu đổi

**Đo.**

```sql
SELECT s.snap_id, t.plan_hash_value, t.executions_delta,
       ROUND(t.elapsed_time_delta/NULLIF(t.executions_delta,0)/1000,1) AS ms_per_exec,
       ROUND(t.buffer_gets_delta/NULLIF(t.executions_delta,0))       AS gets_per_exec
FROM   dba_hist_sqlstat t JOIN dba_hist_snapshot s
       ON s.snap_id = t.snap_id AND s.dbid = t.dbid AND s.instance_number = t.instance_number
WHERE  t.sql_id = :sql_id
ORDER  BY s.snap_id;
```

(Tên cột theo kiến thức nền ◇; `DBA_HIST_SQLSTAT` cần Diagnostics Pack [LIC].)

| Quan sát | Kết luận hướng tới |
|---|---|
| `plan_hash_value` đổi, gets/exec tăng | Plan đổi: statistics, bind peeking (bài 03) |
| Plan giữ nguyên, gets/exec tăng dần | Dữ liệu lớn lên hoặc phân bố đổi |
| Gets/exec giữ nguyên, ms/exec tăng | Chờ: I/O, khoá, CPU |
| Mọi thứ giữ nguyên, executions tăng vọt | Ứng dụng gọi nhiều hơn |

Bảng này là công cụ rẻ và mạnh nhất trong bài: nó tách bốn nguyên nhân mà một biểu đồ "thời gian đáp ứng" gộp làm một.

### 7.6 SQL tốn nhất không hiện trong "Top SQL"

**Hiện tượng.** DB time cao, không câu nào chiếm quá 2%.

**Cơ chế.** Ứng dụng nối literal nên mỗi lần là một `sql_id` khác; tải bị chia nhỏ thành hàng vạn câu, kèm hard parse và áp lực shared pool.

**Đo.** Gom theo `FORCE_MATCHING_SIGNATURE` trong `V$SQL` ◇; hard parse/giây; phần "Top SQL Using Literals" của ASH report [ASH].

**Xử lý.** Bind variable ở ứng dụng. `CURSOR_SHARING = FORCE` là biện pháp tạm có tác dụng phụ lên plan ◇ (chi tiết ở REL-ORA-08 trong lộ trình).

---

## 8. Quy trình 20 phút khi có sự cố

1. **Xác định triệu chứng và thời điểm**: chức năng nào, từ mấy giờ, toàn bộ hay một phần. [TG] khuyên đi từ trên xuống: định nghĩa vấn đề, xem host, rồi mới xem thống kê Oracle, và đổi mỗi lần một thứ.
2. **Host**: CPU, run queue, swap, độ trễ đĩa.
3. **Đang xảy ra**: truy vấn `V$SESSION` ở mục 2.3, gom theo `event`, `sql_id`, `blocking_session`.
4. **Đã qua**: ASH theo phút để khoanh cửa sổ.
5. **Phân rã cửa sổ đó** theo event, SQL, object, blocker.
6. **Đối chiếu** với một cửa sổ khoẻ mạnh (baseline).
7. **Một giả thuyết, một thay đổi, đo lại** bằng cùng thước đo: gets/exec, ms/exec, AAS.

---

## 9. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Chưa chạy
> Lab **chưa được chạy**; kết quả "kỳ vọng" suy ra từ tài liệu. Bản Free có Diagnostics Pack đi kèm [LIC]; vẫn chỉ làm trên database thử.

```sql
CREATE TABLE diag_t (id NUMBER PRIMARY KEY, v NUMBER, pad VARCHAR2(200));
INSERT INTO diag_t SELECT level, 0, RPAD('x',200,'x') FROM dual CONNECT BY level <= 100000;
COMMIT;
```

**Lab 1 — Row lock và blocker idle.** Session A: `UPDATE diag_t SET v=1 WHERE id=1;` rồi để yên. Session B, C chạy cùng lệnh. Session D chạy truy vấn mục 2.3 và 7.2. Kỳ vọng: B, C chờ `enq: TX - row lock contention`; `blocking_session` dẫn về A hoặc qua một waiter khác về A; A không active.

**Lab 2 — Commit từng hàng.**

```sql
BEGIN
  FOR i IN 1..50000 LOOP
    UPDATE diag_t SET v = v + 1 WHERE id = i;
    COMMIT;
  END LOOP;
END;
/
```

So `user commits` và `log file sync` với bản commit một lần ở cuối. Lưu ý: PL/SQL có tối ưu riêng cho commit trong vòng lặp nên `log file sync` có thể thấp hơn hẳn so với cùng tải gửi từ JDBC ◇. Đó là một quan sát đáng tự kiểm.

**Lab 3 — Sampling bỏ sót.** Chạy một vòng lặp gồm nhiều truy vấn rất ngắn trong 30 giây, so số mẫu ASH của `sql_id` với `executions` và `elapsed_time` trong `V$SQL`.

**Lab 4 — Trace.** Bật `DBMS_SESSION.SESSION_TRACE_ENABLE(waits => TRUE)`, chạy một full scan và một lookup theo PK, chạy TKPROF, so `query`, `disk` và các wait.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Hit ratio cao nghĩa là database khoẻ"
> Ratio không nói thời gian đi đâu. Đọc logic thừa hàng tỷ block vẫn cho hit ratio đẹp.

> [!question]- "Wait event nào đứng đầu thì tăng tài nguyên đó"
> Event là triệu chứng. `db file sequential read` cao có thể do plan đọc thừa gấp nghìn lần, không phải do đĩa.

> [!question]- "Một dòng ASH là một lần chạy SQL"
> Là một mẫu trạng thái ở một giây [MDP].

> [!question]- "`CONTROL_MANAGEMENT_PACK_ACCESS` đang bật nên được dùng"
> Đó là công tắc kỹ thuật; quyền dùng do license [LIC].

> [!question]- "`event` trong `V$SESSION` luôn là thứ session đang chờ"
> Chỉ khi `state = 'WAITING'` ◇.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Cửa sổ 10 phút, DB time 100 phút, máy 8 core, 90% là CPU. Kết luận?
> AAS = 10, khoảng 9 session cần CPU cùng lúc trên 8 core: bão hoà CPU. Tìm SQL đốt CPU trước.

> [!question]- Câu 2. ASH có 300 mẫu `db file sequential read` cho một `sql_id` trong 5 phút. Suy ra được gì, không suy ra được gì?
> Khoảng 300 giây-session, trung bình 1 session luôn đang đợi đọc. Không suy ra được số lần đọc hay độ trễ mỗi lần.

> [!question]- Câu 3. Blocker không xuất hiện trong ASH. Vì sao?
> ASH chỉ lấy session active [MDP]; blocker đang chờ client nên idle.

> [!question]- Câu 4. ADDM cho ba finding impact 60%, 45%, 30%. Tổng 135% có sai không?
> Không; impact chồng lấn [ADDM].

> [!question]- Câu 5. Gets/exec không đổi nhưng ms/exec tăng 20 lần. Có nên sửa SQL trước?
> Chưa. Công việc logic không đổi; thời gian tăng do chờ hoặc thiếu CPU.

---

## 12. Checklist thực hành

- [ ] Biết hệ mình có Diagnostics Pack và Tuning Pack hay không.
- [ ] AWR interval, retention đã đặt theo nhu cầu điều tra; có baseline giờ cao điểm khoẻ mạnh.
- [ ] Ứng dụng đặt module, action, client identifier.
- [ ] Có giám sát AAS theo wait class ở độ phân giải phút hoặc mịn hơn.
- [ ] `DBIO_EXPECTED` phản ánh đúng phần cứng.
- [ ] Mọi kết luận "đã sửa được" có số trước và sau trên cùng thước đo.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau]]

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Tham chiếu bộ tài liệu 26ai (`23.26.x` [RN]). Tên view và hành vi trên 19c phần lớn tương tự nhưng cần đối chiếu ◇.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| DB time, wait class, định nghĩa active, ASH mỗi giây, ghi một phần xuống đĩa | MDP |
| Nội dung AWR, snapshot 1 giờ, giữ 8 ngày, dung lượng, baseline | GS |
| Nội dung ASH report | ASH |
| ADDM: cách phân tích, impact, chế độ, Real-Time, tham số | ADDM |
| Mô tả và tham số các wait event | WE |
| Xếp hạng theo thời gian chờ, phương pháp top-down, `log file sync` | TG |
| `DBMS_MONITOR`, TKPROF, các bẫy | TR |
| Phạm vi Diagnostics Pack và Tuning Pack | LIC |

### Danh mục nguồn

- [MDP] Measuring Database Performance: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/measuring-database-performance.html
- [GS] Gathering Database Statistics: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/gathering-database-statistics.html
- [ASH] Analyzing Sampled Data: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/analyzing-sampled-data.html
- [ADDM] Automatic Performance Diagnostics: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/automatic-performance-diagnostics.html
- [WE] Descriptions of Wait Events: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html
- [TG] Instance Tuning Using Performance Views: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/instance-tuning-using-performance-views.html
- [TR] Performing Application Tracing: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/performing-application-tracing.html
- [LIC] Licensing Information: https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html?embed=1
- [RN] Release numbers: https://docs.oracle.com/en/database/oracle/oracle-database/26/upgrd/oracle-database-release-numbers.html

> Lưu ý trung thực: (1) Không lab hay câu SQL nào được chạy. (2) Điểm có ◇ là kiến thức nền chưa đối chiếu, đáng chú ý: công thức AAS, tỷ lệ ghi ASH 1/10, cột `state` của `V$SESSION`, tên cột `DBA_HIST_SQLSTAT` và view `DBA_ADDM_TASKS`, Statspack, script `awrrpt.sql`/`awrddrpt.sql`, `FORCE_MATCHING_SIGNATURE`. (3) Quy trình ở mục 3.1 và 8 là gợi ý thực hành của bài viết. (4) Điều kiện license phải kiểm lại theo hợp đồng và đúng phiên bản; bài này không phải tư vấn license.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
