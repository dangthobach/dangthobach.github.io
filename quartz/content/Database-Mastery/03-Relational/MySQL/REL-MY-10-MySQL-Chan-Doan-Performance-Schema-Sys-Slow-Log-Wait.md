---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mysql, innodb, relational, performance, performance-schema, sys-schema, slow-query-log, wait-analysis, pt-query-digest, learning]
aliases: [MySQL performance_schema, MySQL sys schema, MySQL slow query log, MySQL wait analysis, events_statements_summary_by_digest]
---

# REL-MY-10 — Chẩn đoán: performance_schema, sys, slow log và phân tích wait

> **Bài này dành cho ai?** Bạn quen `pg_stat_statements`, `pg_stat_activity.wait_event` và `auto_explain`, và cần biết công cụ tương ứng của MySQL đo **cái gì**, bỏ sót **cái gì**, và làm sao đi từ "database chậm" tới một nguyên nhân kiểm chứng được.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Phần khoá dựa trên [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Performance Schema thu số liệu bằng cấu trúc nào, và vì sao mặc định không thấy mutex?
> 2. Vì sao top query trong `events_statements_summary_by_digest` có thể **không chứa** câu nặng nhất của ứng dụng?
> 3. Latency trung bình 1,5 ms. Vì sao người dùng vẫn than chậm?
> 4. Câu lệnh chờ khoá 3 giây hiện ra thế nào trong slow log? Chờ MDL thì sao?
> 5. Phiên chặn người khác đang `Sleep`. Tìm câu lệnh gây khoá ở đâu?
> 6. Bật hết instrument tốn bao nhiêu?

> [!summary] TL;DR (8 dòng)
> 1. **Performance Schema** = instrument (điểm đo) → event → bảng current/history và bảng cộng dồn, đều nằm trong bộ nhớ kích thước cố định. **sys** là các view đọc lại cho dễ.
> 2. Mặc định đo statement, transaction, I/O và table lock; **không** đo mutex, rwlock, cond (`wait/synch`).
> 3. **Digest** gom câu lệnh theo dạng chuẩn hoá. Bảng đầy thì câu mới dồn vào hàng `DIGEST = NULL`.
> 4. Câu chạy bằng **server-side prepared statement** không vào bảng digest.
> 5. Trung bình che đuôi: dùng `QUANTILE_95/99` hoặc histogram.
> 6. **Slow log** bắt từng lần chạy vượt ngưỡng; `long_query_time` mặc định 10 giây, gần như vô dụng cho OLTP.
> 7. Phân tích wait = lấy mẫu phiên đang hoạt động theo thời gian; "không có wait" không đồng nghĩa với CPU.
> 8. Đọc số cộng dồn bằng **hiệu hai lần chụp**, trong đúng cửa sổ sự cố.

---

## 0. Ẩn dụ: camera, sổ nhật ký và bác sĩ trực

| Bệnh viện | MySQL |
|---|---|
| Cảm biến gắn trên từng thiết bị, bật hay tắt từng cái | Instrument |
| Chọn lưu băng ghi hay chỉ đếm số lượt | Consumer |
| Bảng thống kê theo loại ca bệnh, số dòng có hạn | Digest summary |
| Sổ chỉ ghi ca kéo dài quá ngưỡng | Slow log |
| Đi một vòng mỗi vài giây xem ai đang chờ gì | Lấy mẫu wait |

---

## 1. Phiên bản và môi trường

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> LTS hiện hành 9.7.4 và 8.4.13; 8.0 đã hết hỗ trợ ngày 30/04/2026. [E1] Tài liệu trích là 8.4. **Lab chạy trên 8.0.46** (gói Ubuntu 24.04), buffer pool 512 MB, 2 vCPU dùng chung với công cụ tạo tải; không chạy lại trên 8.4/9.7. Mọi con số tuyệt đối chỉ có ý nghĩa trong lab.

---

## 2. Kiến trúc Performance Schema

![[Database-Mastery/assets/dbm-rel-my-10-pfs-duong-so-lieu.svg]]

### 2.1 Instrument, consumer, lọc trước

- **Instrument** là điểm đo trong mã server, tên dạng cây: `wait/synch/mutex/innodb/...`, `wait/io/file/...`, `statement/sql/select`, `stage/...`, `memory/...`. Mỗi instrument có `ENABLED` và `TIMED` trong `setup_instruments`.
- **Consumer** (`setup_consumers`) là đích nhận event: `*_current`, `*_history`, `*_history_long`, `statements_digest`...
- Lọc xảy ra **trước** khi sinh số liệu: instrument tắt thì không có event; event không consumer nào nhận thì không được sinh ra. Thay đổi có hiệu lực ngay (trừ `setup_actors`, chỉ áp cho thread mới). [F4]

Bản thân biến `performance_schema` và các kích thước bảng phải đặt lúc khởi động. [F5]

Mặc định theo tài liệu 8.4: bật `statements_digest`, `events_statements_current/history`, `events_transactions_current/history`; **tắt** mọi consumer của waits và stages. [F6] Trong lab (8.0.46):

| Nhóm instrument | Bật / tổng |
|---|---|
| `wait/io` | 52 / 55 |
| `wait/lock` | 2 / 2 |
| `wait/synch` | **0 / 313** |
| `statement/sql` | 159 / 159 |
| `stage/sql` | 4 / 119 |

### 2.2 Bộ nhớ cố định và hệ quả

Performance Schema không ghi đĩa; restart là mất. Lab đo `SUM(current_number_of_bytes_used)` của các instrument `memory/performance_schema%` được khoảng **230 MB** ở cấu hình mặc định; riêng bảng digest (10 000 hàng) khoảng 42 MB. Trên instance nhỏ đây là phần RAM đáng kể.

Bảng có giới hạn hàng nên **luôn có thể mất số liệu**. Các biến trạng thái `Performance_schema_%_lost` đếm việc đó.

### 2.3 Digest

Parser thay literal bằng `?`, giữ tên bảng/cột, bỏ comment, chuẩn hoá khoảng trắng, rồi băm. [F2] Vì thế:

- `WHERE id=1` và `WHERE id=2` là một digest.
- Đổi tên bảng, alias hay số lượng cột là digest khác. ORM sinh alias ngẫu nhiên hoặc sharding theo tên bảng làm số digest bùng nổ.
- `max_digest_length` (lab: 1024 byte) giới hạn phần được băm: hai câu dài chỉ khác nhau ở đuôi sẽ **trùng digest**. [F2]

Cột dùng nhiều trong `events_statements_summary_by_digest`: `COUNT_STAR`, `SUM_TIMER_WAIT` (**pico giây**), `SUM_LOCK_TIME`, `SUM_ROWS_EXAMINED`, `SUM_ROWS_SENT`, `SUM_CREATED_TMP_DISK_TABLES`, `SUM_NO_INDEX_USED`, `QUANTILE_95/99/999`, `QUERY_SAMPLE_TEXT`. [F3]

### 2.4 sys schema

View tiện dùng, đọc từ Performance Schema và `information_schema` nên thừa hưởng mọi giới hạn ở trên:

| View | Trả lời |
|---|---|
| `sys.statement_analysis` | Câu nào tốn tổng thời gian nhất |
| `sys.statements_with_full_table_scans` | Câu nào quét toàn bảng |
| `sys.schema_table_statistics` | Bảng nào chịu I/O, đọc ghi |
| `sys.io_global_by_wait_by_latency` | Loại I/O nào tốn thời gian |
| `sys.innodb_lock_waits` | Ai đang chờ khoá hàng của ai, kèm lệnh `KILL` gợi ý [F7] |
| `sys.schema_table_lock_waits` | Chờ metadata lock |
| `sys.schema_unused_indexes` | Index chưa được dùng từ lúc khởi động |

### 2.5 So với PostgreSQL

| Việc | MySQL | PostgreSQL ◇ |
|---|---|---|
| Thống kê theo câu | Digest summary (có percentile) | `pg_stat_statements` (mean, stddev, buffer) |
| Phiên đang làm gì | `processlist`, `threads`, `events_waits_current` | `pg_stat_activity.wait_event` (bật sẵn) |
| Plan của câu chậm | `EXPLAIN ANALYZE` chạy lại thủ công | `auto_explain` |
| Block đọc theo câu | Không có trong digest (chỉ rows examined) | `shared_blks_hit/read` |

---

## 3. Slow query log

Quy tắc lọc theo thứ tự [S1]: không phải lệnh quản trị (trừ khi bật `log_slow_admin_statements`) → thời gian ≥ `long_query_time` **hoặc** (bật `log_queries_not_using_indexes` và không dùng index) → `rows_examined` ≥ `min_examined_row_limit` → không bị `log_throttle_queries_not_using_indexes` chặn.

- `long_query_time` mặc định **10 giây**, chỉnh được tới micro giây. [S1]
- Tài liệu nói thời gian lấy khoá ban đầu không tính vào thời gian thực thi, và dòng log được ghi **sau khi** câu chạy xong và nhả khoá, nên thứ tự trong log có thể khác thứ tự chạy. [S1] (Hành vi với row lock: mục 6.4.)
- `log_slow_extra` thêm các bộ đếm theo câu (`Read_*`, `Sort_*`, `Created_tmp_disk_tables`...), chỉ cho output dạng FILE. [S1]
- Replica mặc định không log câu được replicate, và với ROW thì bật `log_slow_replica_statements` cũng không log. [S1]

Đọc bằng `pt-query-digest`: gom theo **fingerprint**, xếp hạng theo tổng `Query_time`, cột `V/M` (phương sai/trung bình) chỉ ra nhóm có thời gian thất thường; "Lock time" là một phần của exec time. [T1]

`long_query_time = 0` ghi **mọi** câu: trong lab, 8 giây sysbench sinh 166 nghìn câu và file khoảng 40 MB. Chỉ bật ngắn, có kế hoạch dung lượng.

---

## 4. Phân tích wait

Ý tưởng: thời gian database = thời gian chạy CPU + thời gian chờ. Lấy mẫu định kỳ "phiên nào đang hoạt động, đang chờ gì"; tỷ lệ mẫu xấp xỉ tỷ lệ thời gian, số mẫu trung bình mỗi lượt là **average active sessions** (AAS).

```sql
SELECT COALESCE(w.event_name, '(khong co wait event)') AS ev, COUNT(*)
  FROM performance_schema.threads t
  LEFT JOIN performance_schema.events_waits_current w
    ON w.thread_id = t.thread_id AND w.end_event_id IS NULL
 WHERE t.type = 'FOREGROUND' AND t.processlist_command NOT IN ('Sleep','Daemon')
   AND t.processlist_id <> CONNECTION_ID()
 GROUP BY ev;
```

Cần bật consumer `events_waits_current`. Chạy câu này 10–20 lần mỗi giây từ một script.

![[Database-Mastery/assets/dbm-rel-my-10-wait-sampling.svg]]

Đã chạy, `oltp_write_only` 16 luồng:

| Cấu hình | AAS | Thấy gì |
|---|---|---|
| Mặc định + consumer waits | 11,4 | 88,1% "không có wait event"; 9,0% table I/O; 2,7% file binlog |
| Bật `wait/%` | 12,8 | 55,8% `cond MYSQL_BIN_LOG::COND_done`; 5,2% mutex `LOCK_log`; 2,1% `LOCK_done`; 12,3% không có wait |

Kết luận đảo ngược hoàn toàn. Với cấu hình đầu, người đọc dễ kết luận "nghẽn CPU". Thực tế phần lớn phiên đang **đứng chờ group commit** (follower chờ leader `fsync`, REL-MY-02). Cách xử lý của hai kết luận khác hẳn nhau.

Đọc đúng `COND_done`: chờ nhiều ở đây là hành vi bình thường của group commit dưới tải ghi; muốn giảm thì giảm chi phí `fsync` hoặc số commit, không phải "tối ưu mutex".

---

## 5. Quy trình chẩn đoán

1. **Xác định cửa sổ và triệu chứng**: latency, throughput, hay lỗi timeout; từ mấy giờ.
2. **Bức tranh tải**: `Threads_running`, AAS, CPU và I/O của máy.
3. **Nếu phiên chờ khoá**: `sys.innodb_lock_waits`, `sys.schema_table_lock_waits`, `information_schema.INNODB_TRX` sắp theo `trx_started`.
4. **Nếu tốn CPU/I/O**: hiệu hai snapshot digest, xếp theo tổng thời gian và `rows_examined / rows_sent`.
5. **Một câu cụ thể**: lấy `QUERY_SAMPLE_TEXT`, chạy `EXPLAIN ANALYZE` (lưu ý: chạy thật câu lệnh).
6. **Kiểm chứng giả thuyết**: thay đổi một thứ, đo lại cùng chỉ số.

Chụp snapshot để lấy hiệu:

```sql
CREATE TABLE diag.d0 AS SELECT * FROM performance_schema.events_statements_summary_by_digest;
-- đợi 60 giây
SELECT LEFT(n.digest_text,60), n.count_star - COALESCE(o.count_star,0) AS calls,
       (n.sum_timer_wait - COALESCE(o.sum_timer_wait,0))/1e12 AS sec
  FROM performance_schema.events_statements_summary_by_digest n
  LEFT JOIN diag.d0 o ON o.digest <=> n.digest AND o.schema_name <=> n.schema_name
 ORDER BY sec DESC LIMIT 10;
```

`TRUNCATE` bảng summary cũng được nhưng xoá luôn histogram đi kèm và phá số liệu của công cụ monitoring khác. [F3]

---

## 6. Những vấn đề hóc búa

### 6.1 Prepared statement biến mất khỏi bảng digest

**Hiện tượng.** Dashboard dựa trên digest cho thấy câu tốn nhất là `BEGIN`. Trong khi database đang bận.

**Đo** (đã chạy). `sysbench oltp_read_write` 16 luồng, 20 giây, hai chế độ:

| | Server-side prepare (`--db-ps-mode=auto`) | Text (`disable`) |
|---|---|---|
| Hàng đầu bảng digest | chỉ có `BEGIN` là câu của tải | `COMMIT`, các `SELECT`... |
| `events_statements_summary_global_by_event_name` | `statement/com/Execute` = 348 935 | `statement/sql/select` = 239 377, ... |
| `prepared_statements_instances` trong lúc chạy | 592 hàng | 0 |
| Sau khi ngắt kết nối | **0 hàng** | 0 |

**Cơ chế.** Thống kê của lần `EXECUTE` được cộng vào hàng của **instance statement đó trong phiên đó**; hàng bị xoá khi statement đóng. [F8] Trong lab các lần thực thi qua binary protocol không xuất hiện trong bảng digest.

**Giới hạn.** 592 instance cho vài câu SQL: phải tự gom theo `SQL_TEXT`, và số liệu của phiên đã đóng mất hẳn. Bảng có trần `performance_schema_max_prepared_statements_instances`; vượt thì tăng `Performance_schema_prepared_statements_lost`. [F8]

**Xử lý.** Biết driver đang dùng gì. Connector/J mặc định `useServerPrepStmts=false` (prepare phía client) [J1], nên ứng dụng Java mặc định vẫn vào digest; Go, Rust, .NET và cấu hình Java bật server prepare thì phải kiểm tra. Cách kiểm nhanh: `statement/com/Execute` lớn so với `statement/sql/*`. Nguồn thay thế: slow log (lab: `pt-query-digest` thấy đủ `COMMIT`, `SELECT`, `UPDATE` của tải sysbench dùng prepare).

### 6.2 Bảng digest đầy

**Hiện tượng.** Câu chạy nhiều nhất không có trong top.

**Đo** (đã chạy, `performance_schema_digests_size = 200`): 1000 câu có alias khác nhau, rồi 2000 lần cùng một point select.

```
số hàng trong bảng:          200
count_star của hàng NULL:    2803 / 3003
hàng cho point select:       0
Performance_schema_digest_lost: 2805
```

**Cơ chế.** Bảng đầy thì câu có digest chưa tồn tại được cộng vào một hàng đặc biệt có `SCHEMA_NAME`, `DIGEST` = `NULL`. [F2] Câu đến **sau**, dù chạy nhiều tới đâu, không có chỗ.

**Xử lý.** Theo dõi tỷ lệ hàng `NULL`; tăng kích thước bảng (cần restart); sửa nguồn sinh digest (alias động, `IN` list, tên bảng theo ngày). Công cụ monitoring truncate định kỳ cũng "giải quyết" việc đầy, đồng thời làm mất lịch sử.

### 6.3 Trung bình che đuôi

**Đo** (đã chạy): 2000 lần `SELECT SUM(amount) FROM orders WHERE customer_id=?`, trong đó 1/50 là một khách có 200 000 đơn.

| `COUNT_STAR` | avg | p95 | p99 | max |
|---|---|---|---|---|
| 2000 | 1,47 ms | 0,87 ms | **54,95 ms** | 92,27 ms |

Trung bình lớn hơn cả p95: một nhóm nhỏ kéo nó lên, và nó không mô tả lần chạy nào. `QUANTILE_99` là ước lượng **trên** tính từ histogram. [F3] `QUERY_SAMPLE_TEXT` của digest này đúng là câu `customer_id=999999`, nhưng đừng coi mẫu là đại diện.

**Cơ chế.** Một digest gộp mọi giá trị tham số; dữ liệu lệch thì một dạng câu có nhiều phân phối latency, thậm chí nhiều plan.

**Xử lý.** Cảnh báo theo p99 và max, không chỉ avg; xem `events_statements_histogram_by_digest` để thấy hai đỉnh; chạy `EXPLAIN ANALYZE` với **cả** giá trị phổ biến lẫn giá trị lệch.

### 6.4 Slow log: hai kiểu chờ khoá hiện ra khác nhau

![[Database-Mastery/assets/dbm-rel-my-10-cho-khoa-va-blocker.svg]]

**Đo** (đã chạy, `long_query_time = 1`):

```
# Query_time: 3.007408  Lock_time: 3.006895  Rows_examined: 1
UPDATE orders SET amount=amount+1 WHERE id=500000;      -- chờ row lock
# Query_time: 2.514620  Lock_time: 0.000001  Rows_examined: 0
SELECT amount FROM orders WHERE id=2;                   -- chờ metadata lock
```

`ALTER TABLE` chờ 3 giây trong cùng thí nghiệm **không** vào log (lệnh quản trị).

**Cơ chế.** Ở 8.0.46, thời gian chờ row lock được tính vào cả `Query_time` và `Lock_time`, và câu vẫn được ghi dù phần "không phải khoá" gần bằng 0. Thời gian chờ MDL nằm trong `Query_time` nhưng **không** nằm trong `Lock_time`. Câu chữ trong tài liệu về "initial locks" [S1] không dự đoán được điều này, nên hãy đo trên phiên bản của bạn.

**Hệ quả.** Một câu 2,5 giây, `Lock_time` gần 0, `Rows_examined` 0 trông như server chậm vô cớ. Nghi MDL đầu tiên.

**Xử lý.** Đối chiếu thời điểm với DDL; thu `sys.schema_table_lock_waits` định kỳ; bật `log_slow_admin_statements` để DDL chờ lâu cũng có dấu vết.

### 6.5 Thủ phạm đang ngủ

**Đo** (đã chạy). Phiên A: `BEGIN; UPDATE ... id=500000; SELECT 'xong';` rồi không commit. Phiên B `UPDATE` cùng hàng.

```
sys.innodb_lock_waits:  wait_age_secs=3  waiting_query=UPDATE ...  blocking_query=NULL  locked_index=PRIMARY
threads (phiên A):      processlist_command=Sleep  processlist_info=NULL
events_statements_history (phiên A): SET..., BEGIN, UPDATE orders ... id=500000, SELECT 'xong'
```

**Cơ chế.** `blocking_query` là `NULL` khi phiên chặn đã rảnh. [F7] Khoá thuộc về **transaction**, không thuộc câu lệnh. History giữ vài câu gần nhất mỗi thread; transaction dài hơn thế thì câu gây khoá đã trôi mất.

Với MDL, `sys.schema_table_lock_waits` trong lab trả nhiều hàng, trong đó có hàng ghi **chính `ALTER`** (đang giữ `SHARED_UPGRADABLE`) là bên chặn. Gốc thật là phiên giữ `SHARED_READ` đang ngủ. Đừng `KILL` theo hàng đầu tiên; dựng cả chuỗi chờ.

**Xử lý.** Lấy history ngay trước khi `KILL`; đặt `performance_schema_events_statements_history_size` lớn hơn nếu hay mất dấu; đặt tên/comment trace id vào SQL để lần về code; giới hạn thời gian transaction ở tầng ứng dụng.

### 6.6 Quan sát tốn bao nhiêu

**Đo** (đã chạy): sysbench 8 luồng, 3 vòng xen kẽ, mỗi lượt 15 giây.

| Cấu hình | point_select (TPS, 3 vòng) | read_write (TPS, 3 vòng) |
|---|---|---|
| `performance_schema=OFF` | 64 565 · 61 813 · 106 024 | 1203 · 919 · 885 |
| Mặc định | 94 414 · 80 096 · 66 350 | 1154 · 887 · 869 |
| Bật **mọi** instrument và consumer | 59 506 · 53 878 · 44 224 | 976 · 742 · 835 |

Nhiễu rất lớn (máy 2 vCPU, dùng chung): OFF và mặc định **không phân biệt được**, có vòng OFF còn chậm hơn. Riêng "bật tất cả" thấp hơn mặc định trong mọi vòng: khoảng một phần ba với point select, 4–16% với read_write. Một benchmark của Percona năm 2017 trên 5.7 cũng kết luận instrument **wait** là phần đắt nhất. [P1]

**Xử lý.** Giữ mặc định trong production; bật `wait/synch` có thời hạn, đúng nhóm nghi ngờ, rồi tắt. Muốn biết chi phí thật, đo trên phần cứng và tải của mình, nhiều vòng.

### 6.7 Bằng chứng biến mất trước khi kịp xem

**Hiện tượng.** Sự cố 03:00, sáng ra mọi bảng `*_current` đã trống, server đã restart.

**Cơ chế.** Performance Schema nằm trong RAM; history là vòng nhỏ; số cộng dồn trộn cả tuần vào một con số.

**Xử lý.** Thu thập liên tục ra ngoài (Percona PMM, exporter, hoặc job tự viết): digest delta mỗi phút, mẫu wait, `INNODB_TRX` cũ nhất, `SHOW ENGINE INNODB STATUS` khi vượt ngưỡng. Bật `innodb_print_all_deadlocks`. Slow log với ngưỡng thấp vừa phải (ví dụ 100–500 ms) là "hộp đen" bền qua restart.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật
> Mục 2, 4, 6: MySQL 8.0.46, sysbench 1.0.20 (bảng 4 × 100 000), pt-query-digest 3.2.1, ngày 2026-12-24. **Chưa chạy**: stage instrumentation, `events_statements_histogram_by_digest`, `log_slow_extra`, PMM.

```sql
-- 6.3
UPDATE orders SET customer_id=999999 WHERE id<=200000;
SELECT count_star, avg_timer_wait/1e9, quantile_95/1e9, quantile_99/1e9, max_timer_wait/1e9
  FROM performance_schema.events_statements_summary_by_digest WHERE digest_text LIKE 'SELECT SUM%';
-- 6.4, 6.5: hai cửa sổ
BEGIN; UPDATE orders SET amount=amount+1 WHERE id=500000;          -- A, không commit
UPDATE orders SET amount=amount+1 WHERE id=500000;                 -- B
SELECT * FROM sys.innodb_lock_waits\G                              -- C
SELECT sql_text FROM performance_schema.events_statements_history h
  JOIN performance_schema.threads t USING(thread_id)
 WHERE t.processlist_id = <blocking_pid> ORDER BY event_id;
```

```bash
sysbench oltp_read_write --db-ps-mode=auto    --threads=16 --time=20 run   # 6.1
sysbench oltp_read_write --db-ps-mode=disable --threads=16 --time=20 run
pt-query-digest --limit 5 slow.log
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "Performance Schema bật rồi thì thấy hết?"
> Mặc định không có mutex/cond, không có consumer waits, và bảng có giới hạn. [F6]

> [!question]- "Slow log không có gì nghĩa là không có câu chậm?"
> Ngưỡng mặc định 10 giây. [S1] Và 10 000 câu 50 ms mỗi giây không câu nào "chậm" mà vẫn chiếm trọn máy.

> [!question]- "`rows_examined` thấp là câu tốt?"
> Câu chờ MDL có `rows_examined = 0`.

> [!question]- "Index trong `schema_unused_indexes` thì xoá được?"
> Nó chỉ nói chưa được dùng từ lúc khởi động trên **instance này**. Báo cáo cuối tháng, hoặc replica, có thể dùng. ◇

> [!question]- "`KILL` phiên đầu tiên trong danh sách chặn là xong?"
> Với MDL, hàng đầu có thể chính là `ALTER`. Tìm gốc chuỗi chờ.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. `SUM_TIMER_WAIT = 5.4e13` là bao lâu?
> Đơn vị pico giây, nên 54 giây.

> [!question]- Câu 2. AAS = 40 trên máy 16 vCPU, 90% "không có wait". Kết luận được gì?
> Có nhiều phiên hơn số core, nhưng chưa biết chúng chạy CPU, đợi lịch CPU hay chờ thứ chưa instrument. Kiểm CPU của máy và bật tạm `wait/synch`.

> [!question]- Câu 3. Vì sao phải lấy hiệu hai snapshot?
> Số cộng dồn từ lúc khởi động (hoặc lần truncate); câu nặng tuần trước có thể đứng đầu dù hôm nay không chạy.

> [!question]- Câu 4. Ứng dụng Go chuyển từ interpolate phía client sang prepare phía server, dashboard "giảm tải" 80%. Giải thích.
> Câu lệnh rời khỏi bảng digest sang `prepared_statements_instances`; tải không giảm. [F8]

> [!question]- Câu 5. Câu nào trong slow log: chờ row lock 3 giây, hay `ALTER` chờ MDL 3 giây, với cấu hình mặc định và `long_query_time=1`?
> Theo lab 8.0.46: chỉ câu chờ row lock; `ALTER` là lệnh quản trị. [S1]

---

## 10. Checklist thực hành

- [ ] Đã ghi lại cấu hình `setup_consumers`/`instruments` đang chạy; biết cái gì **không** được đo.
- [ ] `long_query_time` đặt theo SLO (dưới 1 giây), có xoay log.
- [ ] Cảnh báo tỷ lệ hàng digest `NULL` và mọi biến `Performance_schema_%_lost` tăng.
- [ ] Biết driver dùng prepare phía server hay không.
- [ ] Dashboard có p99, không chỉ avg.
- [ ] Thu thập định kỳ: digest delta, lock wait, MDL wait, transaction cũ nhất.
- [ ] Runbook sự cố: chụp bằng chứng **trước** khi `KILL` hay restart.
- [ ] Có sẵn script lấy mẫu wait và đã chạy thử lúc bình thường để có baseline.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · Bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản, EOL 8.0 | E1 |
| Chuẩn hoá digest, `max_digest_length`, hàng `NULL` | F2 |
| Cột summary, percentile, sample, truncate | F3 |
| Lọc trước theo instrument/consumer | F4 |
| Cấu hình lúc khởi động | F5 |
| Consumer mặc định | F6 |
| `sys.innodb_lock_waits` | F7 |
| Vòng đời và giới hạn của prepared statement instances | F8 |
| Quy tắc slow log | S1 |
| pt-query-digest | T1 |
| `useServerPrepStmts` mặc định false | J1 |
| Wait instrument đắt nhất (5.7.17) | P1 |
| Mọi số liệu lab | Tôi đo trên 8.0.46 ngày 2026-12-24 |

### Danh mục nguồn

- **E1** — https://endoflife.date/mysql (bên thứ ba)
- **F2** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-statement-digests.html
- **F3** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-statement-summary-tables.html
- **F4** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-pre-filtering.html
- **F5** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-startup-configuration.html
- **F6** — https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/performance-schema-quick-start.html
- **F7** — https://dev.mysql.com/doc/refman/8.4/en/sys-innodb-lock-waits.html
- **F8** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-prepared-statements-instances-table.html
- **S1** — https://dev.mysql.com/doc/refman/8.4/en/slow-query-log.html
- **T1** — https://docs.percona.com/percona-toolkit/pt-query-digest.html
- **J1** — https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-prepared-statements.html
- **P1** — Sveta Smirnova, *Performance Schema Benchmarks: OLTP RW*, Percona, 26/01/2017: https://www.percona.com/blog/performance-schema-benchmarks-oltp-rw/

> Lưu ý trung thực: (1) Lab trên 8.0.46; 8.4/9.7 có thể khác ở mặc định và ở cách tính `Lock_time`. (2) ◇: cột PostgreSQL trong bảng so sánh; lưu ý về `schema_unused_indexes`. (3) Danh sách view `sys` ở 2.4 là kiến thức nền trừ `innodb_lock_waits`; `statement_analysis` và `schema_table_lock_waits` đã được gọi trong lab. (4) Kết luận "binary protocol không vào digest" là quan sát trên 8.0.46 kết hợp mô tả bảng instances; tôi không tìm thấy câu tài liệu nào nói thẳng như vậy. (5) Benchmark overhead rất nhiễu, chỉ rút ra chiều hướng của cấu hình "bật tất cả". (6) Mẫu wait lấy khoảng 290 lượt mỗi cấu hình, một lần chạy. (7) Tài liệu quick start minh hoạ có một mutex `ENABLED=YES`, trong khi lab thấy toàn bộ `wait/synch` tắt.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
