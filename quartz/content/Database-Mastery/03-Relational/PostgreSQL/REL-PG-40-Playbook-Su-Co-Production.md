---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 phút
tags: [database, postgresql, incident, runbook, connections, locks, wal, plan-regression]
aliases: [PostgreSQL incident playbook, runbook sự cố PostgreSQL, đầy đĩa WAL]
---

# REL-PG-40 — Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột

Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan trong track: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]] (cơ chế khoá), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]] (bloat), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong]] (đo I/O).

> **Bài này dành cho ai:** người trực on-call cần thứ tự hành động khi database đang hỏng, và cần biết **vì sao** mỗi bước đúng hoặc nguy hiểm.

> [!question] Đọc xong bạn trả lời được
> 1. Hai thông báo "remaining connection slots are reserved" khác nhau ở đâu?
> 2. `pg_blocking_pids` trả về `{0}` nghĩa là gì?
> 3. Vì sao `pg_cancel_backend` trả `true` mà sự cố không hết?
> 4. Khi nào đầy đĩa chỉ gây lỗi, khi nào làm sập server?
> 5. Vì sao một câu đang nhanh bỗng chạy mãi dù không ai deploy?

> [!summary] TL;DR
> - Thứ tự: **ghi bằng chứng → cầm máu bằng thao tác đảo ngược được → sửa gốc → đặt rào chắn**.
> - Giữ sẵn đường vào cho người trực (`superuser_reserved_connections`, `reserved_connections`).
> - Gốc của chuỗi khoá có thể không phải một backend: prepared transaction hiện ra là PID 0.
> - `cancel` chỉ huỷ câu đang chạy; phiên `idle in transaction` cần `terminate`.
> - Đầy đĩa WAL: PANIC. Đừng xoá file trong `pg_wal` bằng tay; thêm chỗ trống.
> - Plan đổi: so `rows` ước lượng với thực tế trước khi đụng tới tham số planner.

## Ẩn dụ

Cấp cứu: cầm máu trước, mổ sau, nhưng phải ghi lại mạch và huyết áp trước khi tiêm thuốc, vì sau đó không còn đo được trạng thái ban đầu.

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24):** các bản hỗ trợ là 19.x, 18.x, 17.x, 16.x, 15.x. Mọi lab chạy trên **16.16**. `transaction_timeout`, `pg_replication_slots.inactive_since` và `invalidation_reason` có từ **17**. `idle_replication_slot_timeout` và `pg_aios` thuộc bản mới hơn 16, chưa chạy. PG19 bật `log_lock_waits` mặc định.

## 1. Khung xử lý chung

![[Database-Mastery/assets/dbm-rel-pg-40-phan-loai.svg]]

Ảnh chụp tối thiểu (lưu ra file trước khi can thiệp):

```sql
SELECT now(), pid, backend_type, usename, application_name, state, wait_event_type, wait_event,
       xact_start, state_change, pg_blocking_pids(pid) AS blocked_by, left(query,200)
FROM pg_stat_activity;  -- không lọc: cần cả autovacuum worker, vì nó cũng có thể đang giữ khoá
SELECT * FROM pg_locks;
SELECT * FROM pg_prepared_xacts;
SELECT slot_name, active, restart_lsn, wal_status FROM pg_replication_slots;
SELECT * FROM pg_stat_archiver;
```

`pg_blocking_pids` cần khoá trạng thái lock manager trong chốc lát, nên đừng gọi dồn dập trong vòng lặp dày.

## 2. Kịch bản A: cạn connection

### Cơ chế

Mỗi kết nối là một process và một slot trong shared memory, số lượng cố định từ lúc khởi động (`max_connections`, thường 100). Phần cuối được dự trữ: `reserved_connections` (mặc định 0, từ 16) cho role có `pg_use_reserved_connections`, rồi `superuser_reserved_connections` (mặc định 3) cho superuser.

### Lab

`max_connections=20`, `reserved_connections=2`, `superuser_reserved_connections=3`. Role `app` mở 15 phiên chạy lâu:

```
app, phiên thứ 16:
FATAL:  remaining connection slots are reserved for roles with privileges
        of the "pg_use_reserved_connections" role
oncall (có quyền), sau khi mở thêm 2 phiên:
FATAL:  remaining connection slots are reserved for roles with the SUPERUSER attribute
superuser: vẫn vào được
```

Câu chữ trong thông báo cho biết **bạn đã ăn tới tầng dự trữ nào**.

### Xử lý

1. Vào bằng role on-call. Đếm theo `state`, `usename`, `application_name`, `client_addr`.
2. Nhiều `idle in transaction`: kết thúc phiên cũ nhất. Nhiều `active` cùng chờ `Lock`: chuyển sang kịch bản B, vì connection cạn là **triệu chứng**. Nhiều `idle`: pool cấu hình quá lớn hoặc nhiều instance ứng dụng cộng lại.
3. Đừng vội tăng `max_connections`: phải restart, tốn thêm shared memory, standby phải có giá trị không nhỏ hơn primary, và nếu nghẽn là khoá hay CPU thì thêm phiên làm nặng hơn.

### Rào chắn

Tổng kích thước pool của mọi instance nhỏ hơn `max_connections` trừ phần dự trữ; pooler ở giữa; `idle_in_transaction_session_timeout` theo role. `idle_session_timeout` cần thận trọng khi có pooler vì docs cảnh báo lớp trung gian có thể phản ứng xấu với kết nối bị đóng bất ngờ. `client_connection_check_interval` (mặc định 0) giúp huỷ truy vấn mà client đã bỏ đi.

## 3. Kịch bản B: khoá dây chuyền

Cơ chế hàng đợi khoá và soft block đã trình bày ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]]. Ở đây là hai bẫy lúc xử lý.

### Bẫy 1: gốc không phải là backend

Lab: một transaction `UPDATE` rồi `PREPARE TRANSACTION 'orphan-42'` và bị bỏ quên.

```
 app | w                  | pg_blocking_pids
 w1  | Lock:transactionid | {0}
 w2  | Lock:transactionid | {8875}      -- 8875 là w1
```

Không có phiên nào để `terminate`. `pg_locks` cho thấy các khoá có `pid` null; `pg_prepared_xacts` cho thấy `gid`, tuổi và chủ sở hữu. `ROLLBACK PREPARED 'orphan-42'` giải phóng cả chuỗi, `w1` và `w2` chạy tiếp.

**Cẩn trọng:** `COMMIT` hay `ROLLBACK PREPARED` là quyết định nghiệp vụ. Transaction này thường do một transaction manager (XA) điều phối; tự quyết có thể làm lệch dữ liệu giữa các hệ. Nếu không dùng 2PC, giữ `max_prepared_transactions = 0`.

### Bẫy 2: cancel không đủ

```
cancel    -> true    ; state vẫn là "idle in transaction", khoá vẫn giữ
terminate -> true    ; FATAL: terminating connection due to administrator command
```

`pg_cancel_backend` huỷ **câu đang chạy**. Phiên đang ngồi im không có câu nào để huỷ; giá trị `true` chỉ cho biết tín hiệu đã gửi.

| Trạng thái của gốc | Hành động nhẹ nhất có tác dụng |
|---|---|
| `active` (báo cáo, DDL đang chờ) | `pg_cancel_backend` |
| `idle in transaction` | `pg_terminate_backend` |
| PID 0 | `COMMIT`/`ROLLBACK PREPARED` |
| autovacuum chống wraparound | đừng giết theo phản xạ: nó không tự nhường khoá, và huỷ tay thì bị phóng lại khi tuổi XID chưa giảm (lab 16.16); tìm cái đang giữ tuổi XID ([docs, Routine Vacuuming](https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/maintenance.sgml)) |

### Rào chắn

`lock_timeout` cho mọi migration; `statement_timeout` và `idle_in_transaction_session_timeout` theo role (`ALTER ROLE ... SET`). Docs khuyến cáo không đặt `statement_timeout`, `lock_timeout` và `transaction_timeout` trong `postgresql.conf`; với `idle_in_transaction_session_timeout` docs không có cảnh báo đó, đặt theo role ở đây là lựa chọn của bài. `lock_timeout` lớn hơn hoặc bằng `statement_timeout` thì vô nghĩa. Từ 17 có `transaction_timeout`; nó không áp dụng cho prepared transaction, nên bẫy 1 vẫn cần giám sát riêng.

## 4. Kịch bản C: đầy đĩa WAL

![[Database-Mastery/assets/dbm-rel-pg-40-wal-day.svg]]

### Cơ chế

WAL chỉ được tái sử dụng hay xoá khi không còn ai cần: checkpoint đã đi qua, archiver đã lưu, slot đã tiến. Một bên đứng yên là `pg_wal` phình. `max_wal_size` là mục tiêu cho checkpoint, không phải trần.

### Lab 1: slot bị bỏ quên

Instance riêng trên tmpfs 300 MB, `max_wal_size=64MB`:

| Sau lượt ghi | `pg_wal` |
|---|---|
| ban đầu | 16 MB |
| 1 / 2 / 3 (mỗi lượt có checkpoint) | 48 / 80 / 112 MB |

`pg_replication_slots` báo `active = f`, `wal_status = extended`, đang giữ 92 MB. Đặt `max_slot_wal_keep_size='64MB'`, reload, `CHECKPOINT`: log ghi `invalidating obsolete replication slot "dead"`, `wal_status = lost`, `pg_wal` về 64 MB.

Đó là đánh đổi: **cứu primary bằng cách hy sinh consumer**. Standby hay CDC dùng slot đó có thể phải dựng lại (standby còn có thể lấy segment từ archive nếu có). Mặc định `-1` là không giới hạn.

### Lab 2: archive hỏng, rồi PANIC

`archive_command='/bin/false'`: `pg_wal` tăng đều tới hàng trăm MB, log lặp `archive command failed`, `pg_stat_archiver.failed_count` tăng. Server vẫn chạy cho tới khi hết chỗ. Hai kết cục đã quan sát:

- **Data file hết chỗ trước:** `ERROR: could not extend file "base/5/16485": No space left on device`. Câu lệnh thất bại, server vẫn nhận kết nối.
- **WAL hết chỗ:** `PANIC: could not write to file "pg_wal/xlogtemp.9081": No space left on device`. Mọi phiên bị cắt, crash recovery cũng không ghi được segment mới nên **server tắt hẳn**. Khởi động lại khi đĩa vẫn đầy lại thất bại.

Trong lab, có một file "ballast" chiếm chỗ từ trước; xoá nó đi thì server khởi động, redo xong trong chớp mắt và nhận kết nối.

### Xử lý

1. Xác định ai giữ WAL: slot (`restart_lsn` cũ nhất), `pg_stat_archiver`, hay tốc độ ghi.
2. **Thêm chỗ** (mở rộng volume) hoặc xoá thứ chắc chắn không thuộc PostgreSQL (ballast, log cũ). **Không xoá tay file trong `pg_wal`**: bạn có thể mất file cần cho crash recovery. Lab 16.16: tắt server kiểu `immediate`, xoá segment chứa redo point rồi khởi động lại, server dừng với `PANIC: could not locate a valid checkpoint record`.
3. Sửa gốc: sửa archive, hoặc drop slot sau khi chủ của consumer đồng ý.
4. Kiểm tra `pg_wal` thu lại sau vài checkpoint. Trong lab, sau khi đổi sang `archive_command='/bin/true'` và `CHECKPOINT`, thư mục về 64 MB. (`/bin/true` chỉ dùng cho lab: trên production nó **vứt** WAL mà vẫn báo thành công, phá chuỗi PITR.)

Docs xác nhận: khi volume chứa `pg_wal` đầy, server PANIC; transaction đã commit không mất nhưng database offline cho tới khi có chỗ ([Continuous Archiving](https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/backup.sgml)). Trang [Disk Full Failure](https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/diskusage.sgml) cũng nói data disk đầy không làm hỏng dữ liệu nhưng có thể làm hệ thống ngừng làm được việc, còn đĩa WAL đầy có thể khiến server PANIC và tắt.

### Rào chắn

Cảnh báo theo **tốc độ** tăng và thời gian còn lại, không chỉ theo phần trăm; `max_slot_wal_keep_size` khác -1; giám sát slot không active (17+ có `inactive_since`; bản mới có `idle_replication_slot_timeout`, mặc định 0 tức tắt); cân nhắc đặt `pg_wal` trên volume riêng.

## 5. Kịch bản D: plan đổi đột ngột

### D1. Thống kê cũ sau khi nạp dữ liệu

Lab (autovacuum tắt để cô lập hiện tượng): `ANALYZE` khi chưa có `batch = 100`, sau đó nạp 20.000 dòng `batch = 100` vào hai bảng, rồi join.

```
Nested Loop  (rows=1)
  Join Filter: (o.id = i.order_id)
  -> Index Scan on o2  (rows=1)   batch = 100
  -> Index Scan on i2  (rows=1)   batch = 100
```

Planner tin mỗi bên 1 dòng nên chọn nested loop. Thực tế 20.000 × 20.000: **bị huỷ ở `statement_timeout` 10 giây**. Sau `ANALYZE`, plan thành hash join, **7,9 ms**.

Không phải lần nào ước lượng sai cũng gây thảm hoạ: một biến thể khác trong cùng lab ước lượng 1 dòng nhưng thực tế 30.000 vẫn chọn hash join và chạy 25 ms. Thiệt hại phụ thuộc hình dạng join.

### D2. Generic plan ở lần thứ sáu

Theo docs: năm lần đầu dùng custom plan; sau đó so chi phí generic plan với trung bình custom, nếu không đắt hơn đáng kể thì dùng generic.

Lab: bảng `job` 500.000 dòng, chỉ 50 dòng `NEW`, còn lại `DONE`.

- Gọi toàn `NEW`: sau 8 lần, `custom_plans = 8`, `generic_plans = 0`. Heuristic giữ custom vì generic ước lượng 250.000 dòng, đắt hơn.
- Gọi `DONE` năm lần rồi lần sáu: chuyển sang **generic**, Index Scan lấy 499.950 dòng (69,5 ms) thay vì Seq Scan của custom plan (63,1 ms).

Chênh lệch ở lab nhỏ vì mọi thứ trong cache; cái đáng nhớ là **plan phụ thuộc lịch sử của session**. Với JDBC, server-side prepare chỉ bắt đầu sau một số lần gọi (`prepareThreshold`, mặc định 5 trong [pgJDBC 42.7.15](https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.15/pgjdbc/src/main/java/org/postgresql/PGProperty.java)), nên hiện tượng có thể xuất hiện "ngẫu nhiên" theo từng connection trong pool.

### Xử lý

1. Lấy plan thật (`auto_explain` hoặc `EXPLAIN (ANALYZE, BUFFERS)` với đúng tham số; cẩn thận vì `ANALYZE` chạy thật câu lệnh).
2. So `rows` ước lượng và thực tế từ node sâu nhất đi lên.
3. Lệch do thống kê: `ANALYZE bảng` (rẻ, đảo ngược không cần thiết). Do generic plan: `SET plan_cache_mode = force_custom_plan` cho role hoặc transaction liên quan.
4. Không tắt `enable_nestloop` toàn cục: nó đổi plan của mọi câu khác.

### Rào chắn

`ANALYZE` ngay sau bulk load; hạ `autovacuum_analyze_scale_factor` cho bảng lớn; theo dõi `mean_exec_time` theo `queryid` giữa hai snapshot `pg_stat_statements`.

## Những vấn đề hóc búa

Mỗi vấn đề dưới đây là chỗ playbook "máy móc" sẽ sai.

### 1. Một sự cố, nhiều triệu chứng

**Hiện tượng:** hết connection, CPU thấp, API timeout. **Cơ chế:** một phiên giữ khoá, các phiên sau xếp hàng, pool mở thêm cho tới khi cạn slot. **Phát hiện:** đa số phiên `wait_event_type = 'Lock'`. **Xử lý:** xử gốc khoá; tăng pool chỉ kéo dài hàng đợi. **Giới hạn:** nếu log khoá chưa bật, sau khi terminate bạn không dựng lại được cây.

### 2. Retry của ứng dụng tự duy trì sự cố

**Cơ chế:** timeout ở client, client thử lại, nhưng truy vấn cũ có thể vẫn chạy trên server. Tải nhân lên đúng lúc hệ yếu nhất. **Xử lý:** `statement_timeout` ngắn hơn timeout của client, retry có backoff và giới hạn, `client_connection_check_interval`. **Phát hiện:** nhiều phiên cùng `query` với `query_start` cách nhau đúng bằng timeout của client.

### 3. Timeout đặt sai tầng

`statement_timeout` trong `postgresql.conf` cắt cả `pg_dump`, migration và báo cáo đêm. Đặt theo role; migration dùng `lock_timeout` ngắn kèm retry. Với pooler ở transaction mode, `SET` ở mức session không được hỗ trợ: transaction sau có thể chạy trên server connection khác ([PgBouncer 1.26.2, features](https://raw.githubusercontent.com/pgbouncer/pgbouncer/pgbouncer_1_26_2/doc/features.md)); dùng `SET LOCAL` hoặc `ALTER ROLE`.

### 4. Failover không phải nút cứu hộ vạn năng

**Cơ chế:** khoá, slot và cấu hình sai không tự biến mất theo cách mong đợi: nghẽn do ứng dụng sẽ lặp lại trên primary mới, còn standby được promote có cache lạnh. **Xử lý:** chỉ failover khi node hỏng (đĩa, máy, mạng) và đã biết độ trễ replica; fencing primary cũ trước. **Giới hạn:** với đầy đĩa WAL, standby cùng cỡ volume chỉ gặp lại sự cố nếu nguyên nhân giữ WAL cũng có mặt ở đó (ví dụ `archive_command` hỏng được cấu hình giống hệt và standby là primary mới, hoặc consumer tạo lại slot trên nó). Slot không đi theo `pg_basebackup`: thư mục `pg_replslot` được chép rỗng ([protocol, BASE_BACKUP](https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/protocol.sgml)). Ngoại lệ từ 17 là logical failover slot được đồng bộ sang standby ([Logical Decoding](https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/logicaldecoding.sgml)).

### 5. Sửa nhanh để lại nợ

Drop slot làm CDC mất chuỗi sự kiện; `force_custom_plan` thêm chi phí planning; tăng `max_connections` che pool sai. Mỗi thao tác cầm máu cần một việc theo sau có người phụ trách và hạn.

## Lab tự chạy

Chỉ chạy trên instance thử nghiệm.

```bash
# A: cạn connection
pg_ctl restart -D $D -o "-c max_connections=20 -c reserved_connections=2"
psql -c "CREATE ROLE app LOGIN; CREATE ROLE oncall LOGIN; GRANT pg_use_reserved_connections TO oncall"
for i in $(seq 15); do psql -U app -c "select pg_sleep(12)" & done; sleep 1
psql -U app -c "select 1"
```

```sql
-- B: gốc ẩn (cần max_prepared_transactions > 0)
CREATE TABLE acc(id int primary key, v int); INSERT INTO acc VALUES (1,0),(2,0);
BEGIN; UPDATE acc SET v=1 WHERE id=1; PREPARE TRANSACTION 'orphan-42';
-- phiên khác: UPDATE acc SET v=2 WHERE id=1;  rồi xem pg_blocking_pids
ROLLBACK PREPARED 'orphan-42';
```

```bash
# C: đầy đĩa WAL (cần root để mount tmpfs; dùng instance riêng)
mount -t tmpfs -o size=300m tmpfs /mnt/pgtest
initdb -D /mnt/pgtest/d && pg_ctl -D /mnt/pgtest/d -o "-p 5467 -c max_wal_size=64MB" start
# tạo slot, ghi nhiều lần; sau đó archive_command=/bin/false, thêm file ballast,
# rồi: SELECT pg_logical_emit_message(false,'x',repeat('x',4000000));  lặp tới PANIC
```

```sql
-- D1
CREATE TABLE o2(id int, batch int); CREATE TABLE i2(order_id int, batch int, qty int);
INSERT INTO o2 SELECT g, g%100 FROM generate_series(1,100000) g;
INSERT INTO i2 SELECT g, g%100, 1 FROM generate_series(1,100000) g;
CREATE INDEX ON o2(batch); CREATE INDEX ON i2(batch); ANALYZE o2; ANALYZE i2;
INSERT INTO o2 SELECT 100000+g, 100 FROM generate_series(1,20000) g;
INSERT INTO i2 SELECT 100000+g, 100, 1 FROM generate_series(1,20000) g;
SET statement_timeout = '10s';
EXPLAIN (ANALYZE) SELECT sum(i.qty) FROM o2 o JOIN i2 i ON i.order_id=o.id
WHERE o.batch=100 AND i.batch=100;
```

> [!question]- Hiểu lầm thường gặp
> - "`pg_cancel_backend` trả `true` là đã gỡ khoá." Không với phiên idle in transaction.
> - "Cạn connection thì tăng `max_connections`." Thường chỉ là triệu chứng.
> - "`max_wal_size` giới hạn `pg_wal`." Không; slot và archiver có thể giữ nhiều hơn.
> - "Đầy đĩa thì PostgreSQL luôn PANIC." Data file hết chỗ chỉ gây `ERROR`.
> - "Không ai deploy thì plan không đổi." Dữ liệu, thống kê và lịch sử session đều đổi được plan.

> [!question]- Tự kiểm tra (có đáp án)
> 1. `pg_blocking_pids` trả `{0}`: nhìn đâu? `pg_prepared_xacts`.
> 2. Thông báo dự trữ cho SUPERUSER khi role on-call đăng nhập nghĩa là gì? Cả tầng `reserved_connections` cũng đã đầy.
> 3. Đặt `max_slot_wal_keep_size` đổi rủi ro gì lấy rủi ro gì? Bảo vệ đĩa primary, chấp nhận consumer mất slot.
> 4. Câu chậm, `rows=1` nhưng actual 20000: làm gì trước? `ANALYZE`, rồi xem lại plan.
> 5. Sau PANIC vì đầy WAL, restart thôi có đủ không? Không, phải có thêm chỗ.

## Checklist

- [ ] Có role on-call được `pg_use_reserved_connections`, đã thử đăng nhập.
- [ ] Script chụp ảnh sự cố chạy được bằng một lệnh.
- [ ] Timeout theo role; migration có `lock_timeout`.
- [ ] Cảnh báo cho slot không active, `failed_count` của archiver, dung lượng và tốc độ tăng `pg_wal`, tuổi prepared transaction.
- [ ] Có quy trình mở rộng volume đã diễn tập.
- [ ] `ANALYZE` là bước cuối của mọi bulk load.

## Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| `max_connections`, hai tầng dự trữ, check interval | docs, Connections and Authentication |
| Các timeout và cảnh báo khi đặt toàn cục | docs, Client Connection Defaults |
| `max_slot_wal_keep_size`, `idle_replication_slot_timeout` | docs, Replication |
| Archive lỗi, đĩa đầy gây PANIC | docs, Continuous Archiving |
| Luật năm lần của generic plan | docs, PREPARE |
| `transaction_timeout`, cột slot mới ở 17 | release notes 17.0 |
| `log_lock_waits` mặc định ở 19 | release notes 19.0 |
| `pg_blocking_pids` (PID 0), `pg_cancel_backend` | docs, System Information và Administration Functions |
| `prepareThreshold` mặc định 5 | mã nguồn pgJDBC 42.7.15 |
| `SET` qua pooler transaction mode | PgBouncer 1.26.2, features |
| Slot không nằm trong base backup; failover slot | docs, protocol và Logical Decoding |
| Thông báo lỗi, PID 0, cancel/terminate, PANIC, plan | lab PG 16.16 |

## Nguồn

- https://www.postgresql.org/support/versioning/
- https://www.postgresql.org/docs/current/runtime-config-connection.html
- https://www.postgresql.org/docs/current/runtime-config-client.html
- https://www.postgresql.org/docs/current/runtime-config-replication.html
- https://www.postgresql.org/docs/current/continuous-archiving.html
- https://www.postgresql.org/docs/current/sql-prepare.html
- https://www.postgresql.org/docs/release/17.0/
- https://www.postgresql.org/docs/release/19.0/
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/config.sgml (bản gốc các trang cấu hình, đã đối chiếu nguyên văn)
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/backup.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/diskusage.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/maintenance.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/func/func-info.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/func/func-admin.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/protocol.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/logicaldecoding.sgml
- https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.15/pgjdbc/src/main/java/org/postgresql/PGProperty.java
- https://raw.githubusercontent.com/pgbouncer/pgbouncer/pgbouncer_1_26_2/doc/features.md
- Đọc thêm: https://wiki.postgresql.org/wiki/Performance_Optimization (mục lục tới các trang chẩn đoán)

## Lưu ý trung thực

- Đợt soát ngày 2026-12-24 đã đối chiếu các điểm từng đánh dấu chưa kiểm chứng (autovacuum chống wraparound, xoá tay file `pg_wal`, `prepareThreshold`, `SET` qua pooler, standby), và chạy lại trên 16.16: cạn connection, PID 0, cancel/terminate, slot bị invalidate, PANIC đầy WAL, mất segment redo.
- Hành vi qua pooler và failover dựa trên tài liệu, chưa chạy.
- Chưa chạy: mọi thứ của PG17 trở lên; failover; pooler; retry storm (vấn đề 2 và 4 là phân tích, không phải kết quả đo).
- Lab nhỏ trên tmpfs và VM 2 vCPU; con số chỉ minh hoạ cơ chế.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
