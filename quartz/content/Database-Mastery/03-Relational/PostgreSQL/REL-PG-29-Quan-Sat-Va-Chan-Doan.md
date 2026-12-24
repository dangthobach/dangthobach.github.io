---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, relational, observability, pg_stat_statements, wait-event, auto_explain, locking, performance, learning]
aliases: [PostgreSQL monitoring, pg_stat_statements, wait events, auto_explain, lock tree, pg_blocking_pids, chẩn đoán PostgreSQL]
---

# REL-PG-29 — PostgreSQL: quan sát và chẩn đoán

> **Bài này dành cho ai?** Database "đang chậm", bạn có quyền `psql`, và muốn đi từ triệu chứng tới nguyên nhân bằng bằng chứng, không phải đoán.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Bài này nói về **cách quan sát**; kỹ thuật tối ưu từng loại truy vấn thuộc các bài khác.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. CPU thấp mà latency cao: nhìn đâu?
> 2. `pg_stat_statements` mất dữ liệu và chia nhỏ số liệu khi nào?
> 3. Vì sao thêm một cột làm cả ứng dụng đứng?
> 4. Vì sao câu SQL của "thủ phạm" hiển thị lại chẳng liên quan tới khoá?
> 5. Bật `auto_explain.log_analyze` tốn bao nhiêu?
> 6. Vì sao số liệu đọc trong một transaction không đổi?

> [!summary] TL;DR
> 1. `pg_stat_activity` cho biết **đang chờ gì**; `pg_stat_statements` cho biết **câu nào tốn**; `auto_explain` cho biết **vì sao lần đó chậm**.
> 2. Wait event không được lưu lịch sử: phải tự lấy mẫu.
> 3. Một lệnh chờ `ACCESS EXCLUSIVE` chặn cả những `SELECT` đến sau.
> 4. Tìm **gốc** của cây khoá bằng `pg_blocking_pids`, đừng giết người đang chờ.
> 5. `log_analyze` đo **mọi** câu lệnh, không chỉ câu chậm.
> 6. `queryid` không bền: tới bản 17, tạo lại bảng là thành câu "mới" (OID đổi); từ 18, bảng được gộp theo tên.

---

## 0. Ẩn dụ: phòng cấp cứu

Đo mạch ngay lúc này (`pg_stat_activity`), đọc bệnh án cộng dồn (`pg_stat_statements`), chụp cắt lớp một cơn cụ thể (`auto_explain`), xem camera hành lang (log). Đọc nhầm loại hồ sơ cho câu hỏi sẽ ra chẩn đoán sai.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Hiện hành **PostgreSQL 19**. [V1]
> - **18**: `EXPLAIN ANALYZE` tự kèm `BUFFERS`; `pg_stat_io` có số byte; `pg_stat_statements` thêm `wal_buffers_full` và cột parallel worker. [V2]
> - **19**: view `pg_stat_lock`; `log_lock_waits` bật mặc định; `pg_stat_statements` đếm generic/custom plan; `auto_explain.log_io`; `EXPLAIN (ANALYZE, IO)`; đổi tên wait event (`BufferPin` → `BufferCleanup`, `BufferContent` tách ba). [V3] Tham số mới `timing_clock_source` (mặc định `auto`: dùng TSC trên CPU x86-64 được hỗ trợ) giảm overhead đo thời gian. [V3][D19][B1]
> - Lab chạy trên **16.16**, nên tên wait event và view theo bản 16.

---

## 2. Bốn nguồn quan sát

![[Database-Mastery/assets/dbm-rel-pg-29-bon-nguon.svg]]

### 2.1 `pg_stat_activity` và wait event

Mỗi backend công bố `state`, `wait_event_type`, `wait_event`. Hai trường này **độc lập và không đồng bộ với nhau** để giữ overhead thấp; `state = active` kèm wait event nghĩa là đang chạy truy vấn nhưng bị chặn ở đâu đó. [M1]

| Loại | Ý nghĩa [M1] | Hướng nghi ngờ |
|---|---|---|
| `Lock` | Khoá nặng (bảng, transaction, tuple) | Tranh chấp ở mức ứng dụng, DDL |
| `LWLock` | Khoá nhẹ bảo vệ shared memory | Tranh chấp nội bộ (lock manager, buffer mapping, WAL) |
| `IO` | Chờ đọc/ghi | Đĩa, cache thiếu |
| `IPC` | Chờ process khác | Parallel query, synchronous replication |
| `Client` | Chờ socket của ứng dụng | Ứng dụng chậm đọc, hoặc idle trong transaction |
| `Timeout` | Ngủ có chủ ý | `pg_sleep`, vacuum delay |
| (null) + `active` | Đang dùng CPU (hoặc đang ở đoạn không đo) | Plan tốn CPU |

### 2.2 Thống kê cộng dồn trễ

Mỗi process đẩy số liệu lên shared memory khi sắp rảnh và không dày hơn khoảng một giây; transaction đang chạy chưa tính vào tổng. Trong một transaction, số liệu đã đọc được **cache** tới khi kết thúc (chỉnh bằng `stats_fetch_consistency`, xoá bằng `pg_stat_clear_snapshot()`). [M1]

Lab: trong `BEGIN`, đếm phiên `late` được 0; 2 giây sau phiên đó đã chạy nhưng vẫn 0; sau `pg_stat_clear_snapshot()` thành 1. Script giám sát bọc trong một transaction dài sẽ vẽ đường thẳng.

### 2.3 `pg_stat_statements`

- Gộp câu lệnh theo cây sau phân tích: hằng số thành `$n`. `queryid` tính từ cây đó, gồm cả định danh nội bộ (OID) của nhiều đối tượng; riêng bảng thì từ PostgreSQL 18 được tính theo **tên** thay vì OID [V2][S1] (bản 16: theo OID [S16]); ổn định giữa primary và physical replica, không bảo đảm với logical replica hay qua phiên bản major. [S1]
- `max` mặc định **5000** (đổi phải restart); đầy thì bỏ các mục ít được gọi và tăng `pg_stat_statements_info.dealloc`. `track` mặc định `top` (không thấy câu bên trong hàm); `track_utility` bật; `track_planning` tắt vì có thể tốn đáng kể khi nhiều kết nối tranh nhau cập nhật vài mục. [S1]

### 2.4 `auto_explain`

`log_min_duration` mặc định `-1` (tắt); `log_analyze` tắt, `log_timing` bật (chỉ có tác dụng khi analyze); `log_nested_statements` tắt; `sample_rate` 1. [A1] Cảnh báo chính thức: khi `log_analyze` bật, việc đo từng node xảy ra cho **mọi** câu lệnh, kể cả câu không đủ chậm để ghi log. [A1]

---

## 3. Quy trình chẩn đoán

```
 latency tăng
   │
   ├─ 1. pg_stat_activity: đếm theo (state, wait_event_type, wait_event)
   │       ├─ Lock      → dựng cây khoá, tìm gốc
   │       ├─ IO        → pg_stat_io, buffers trong EXPLAIN, đĩa
   │       ├─ LWLock    → tên cụ thể nói cấu trúc nào tranh chấp
   │       ├─ Client    → idle in transaction? ứng dụng chậm?
   │       └─ CPU       → bước 2
   ├─ 2. pg_stat_statements: chênh lệch giữa hai snapshot → câu chiếm tổng
   ├─ 3. auto_explain / EXPLAIN (ANALYZE, BUFFERS) cho câu đó
   └─ 4. log: lock waits, checkpoint, autovacuum, temp file
```

Luôn so **hai thời điểm**: tổng cộng dồn từ sáu tháng trước không nói gì về sự cố 10 phút qua.

---

## 4. Những vấn đề hóc búa

### Vấn đề 1 — CPU rảnh mà throughput bão hoà

**Đo.** `pgbench` scale 1 (một hàng `branches`), 16 client, 12 giây: 1.605 TPS, latency 10 ms. Lấy mẫu `pg_stat_activity` 150 lần cách 50 ms, chỉ phiên `active`:

| Wait | Mẫu |
|---|---|
| `Lock:transactionid` | **1.726** |
| `Lock:tuple` | 231 |
| `LWLock:LockManager` | 58 |
| không chờ (CPU) | 38 |
| `IO:WALSync` | 32 |

Hơn 90% mẫu là chờ nhau vì cùng cập nhật một hàng. Thêm CPU hay đĩa không đổi gì.

**Đọc đúng.** `transactionid`: chờ transaction đã sửa hàng kết thúc. `tuple`: xếp hàng để được là người chờ kế tiếp của hàng đó.

**Cách làm thường trực.** Lấy mẫu định kỳ (1 giây một lần) ghi vào bảng hoặc hệ metric; số mẫu theo wait event là xấp xỉ thời gian chờ (cách mà các công cụ kiểu "active session history" làm). Sự kiện ngắn hơn chu kỳ chỉ hiện theo xác suất.

### Vấn đề 2 — Hàng đợi khoá: một `ALTER TABLE` làm đứng mọi `SELECT`

![[Database-Mastery/assets/dbm-rel-pg-29-cay-khoa.svg]]

**Cơ chế.** `ACCESS EXCLUSIVE` xung đột với mọi mode, kể cả `ACCESS SHARE` của `SELECT`. [L1] Yêu cầu mới phải xét cả những yêu cầu **đang xếp hàng phía trước**: tài liệu gọi đó là *soft block*. [F1]

**Đo.**

```
 app       | blocked_by | state  | wait            | mode                 granted
 report    | {}         | active | Timeout:PgSleep | AccessShareLock      t
 migration | {report}   | active | Lock:relation   | AccessExclusiveLock  f
 api-1     | {migration}| active | Lock:relation   | AccessShareLock      f
 api-2     | {migration}| active | Lock:relation   | AccessShareLock      f
```

`api-1` không xung đột gì với `report`, nhưng vẫn đứng.

**Truy vấn cây khoá** (đã chạy):

```sql
with recursive b as (
  select pid, pg_blocking_pids(pid) bb from pg_stat_activity where datname = current_database()),
tree as (
  select pid, 0 lvl, array[pid] path from b
   where cardinality(bb)=0 and pid in (select unnest(bb) from b)
  union all
  select b.pid, lvl+1, path||b.pid from b join tree on tree.pid = any(b.bb)
   where not b.pid = any(path) and lvl < 10)
select repeat('  ',max(lvl))||a.application_name, max(lvl) from tree
join pg_stat_activity a using(pid) group by a.application_name, pid order by 2,1;
```

Lưu ý khi dùng: `pg_blocking_pids` cần truy cập độc quyền trạng thái lock manager trong chốc lát, **đừng gọi dày**; PID `0` là prepared transaction; với parallel query PID có thể lặp. [F1] Gốc là prepared transaction sẽ không xuất hiện trong câu đệ quy trên vì không có hàng trong `pg_stat_activity`: kiểm `pg_prepared_xacts`.

**Xử lý.** DDL luôn kèm `lock_timeout` ngắn và thử lại (chi tiết ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung]]). Khi đã kẹt: huỷ **lệnh DDL đang chờ** trước (`pg_cancel_backend`), thường rẻ hơn giết báo cáo.

### Vấn đề 3 — Gốc là phiên `idle in transaction`, câu SQL hiển thị đánh lừa

**Đo.** Phiên `bug`: `UPDATE` một hàng, chạy `select 1`, rồi ngồi im.

```
 bug | idle in transaction | Client:ClientRead   | {}    | select 1
 w   | active              | Lock:transactionid  | {bug} | update pgbench_accounts ...
```

Cột `query` của `bug` là **câu cuối cùng** nó chạy, không phải câu giữ khoá: khi `state` không phải `active`, cột này chỉ hiện câu đã chạy gần nhất [M1].

**Xử lý.** Đặt `application_name` và `log_line_prefix` để lần ra mã nguồn; `idle_in_transaction_session_timeout`; ở tầng ứng dụng không gọi HTTP giữa transaction.

### Vấn đề 4 — `pg_stat_statements` nói thiếu hoặc nói lệch

Bốn cách, ba cách đã đo:

1. **Mảnh vụn do `IN` độ dài khác nhau.** Trên 16.16, `in (1,2)`, `in (1,2,3)`, `in (1,2,3,4,5)` thành **ba** `queryid` riêng. Từ PostgreSQL 18, danh sách hằng được gộp khi tính `queryid` [V2], hiện thành `IN ($1 /*, ... */)` [S1]. Với bản cũ hơn, dùng `= any($1::int[])`.
2. **Tạo lại đối tượng.** `select * from k`, `drop table k`, tạo lại, chạy lại: hai `queryid` khác nhau cho cùng một chuỗi (trên 16.16, đúng với tài liệu bản 16 [S16]). Bảng tạm và thao tác swap bảng làm đứt chuỗi thời gian. **Từ 18 thì khác:** truy vấn dùng cùng tên bảng được gộp, kể cả khi bảng ở schema khác nhau và có cột khác nhau [V2]; tài liệu hiện hành nói hai câu giống nhau trước và sau khi tạo lại bảng có thể được coi là một [S1]. Hàm bị tạo lại thì vẫn thành mục mới [S1].
3. **Bị đẩy ra.** Sinh 6.000 bảng tạm khác tên: `dealloc = 29`, view giữ 4.759 mục; câu gọi nhiều (`id=$1`, 3 lần) vẫn còn. Câu hiếm nhưng nặng (báo cáo tháng) là ứng viên bị mất.
4. **Không thấy bên trong hàm** khi `track = top`. [S1]

**Cách xử lý.** Chụp snapshot định kỳ và lấy hiệu; cảnh báo `dealloc` tăng; nhìn cả `calls × mean`, `rows/calls`, `shared_blks_read`, `temp_blks_written`, `stddev_exec_time` (độ lệch lớn gợi ý plan hoặc tham số lệch).

### Vấn đề 5 — Chi phí của chính việc quan sát

**Đo**, một câu `count/sum` qua 100.000 hàng, `jit` và parallel tắt, ngưỡng log 10 giây nên **không ghi dòng log nào**:

| Cấu hình | Latency trung bình |
|---|---|
| Không `auto_explain` | 12,8 ms |
| `log_analyze = on` (timing bật) | 20,1 ms (**+57%**) |
| `log_analyze = on`, `log_timing = off` | 14,4 ms (+13%) |

`pg_test_timing` trên máy này: 47 ns mỗi lần đọc đồng hồ, chậm hơn nhiều so với phần cứng tốt, nên con số +57% là **trường hợp xấu**, không phải hằng số. Câu quét nhiều hàng qua nhiều node bị nặng nhất.

Một bài pganalyze (14/12/2026) đề xuất cho production: `log_analyze = on`, `log_timing = off`, `log_buffers = on`, `log_nested_statements = on`, định dạng JSON, chỉnh `sample_rate` khi ngưỡng thấp; tác giả không kèm số đo. [B2] Cảnh giác: `log_analyze` kèm `sample_rate` thấp giảm chi phí, nhưng cũng có thể bỏ lỡ đúng lần chậm.

**Cách xử lý.** Đo trên chính workload của mình (A/B như trên). Kế hoạch trong log chứa **giá trị tham số** (`log_parameter_max_length` mặc định `-1` là ghi đầy đủ [A1]): coi log là dữ liệu nhạy cảm, đừng dán lên công cụ công cộng.

### Vấn đề 6 — Chậm thỉnh thoảng

Trung bình che mất đuôi. Ba công cụ bổ sung nhau: slow query log bắt từng câu nhưng bỏ sót "nhiều câu hơi chậm"; `auto_explain` giữ plan của lần xấu; `pg_stat_statements` thấy tổng tải nhưng không thấy lần ngoại lệ. [C1] Khi latency nhảy mà plan trong log vẫn đẹp, hãy tìm ngoài executor: chờ khoá (`log_lock_waits`), checkpoint (`log_checkpoints`), lập kế hoạch (`track_planning`, tạm thời), commit chờ WAL hay replica, và thời gian chờ kết nối trong pool của ứng dụng (database không nhìn thấy).

---

## 5. Phòng thí nghiệm

> [!info] Đã chạy thật trên PostgreSQL 16.16 ngày 2026-12-24
> `shared_preload_libraries = 'pg_stat_statements,auto_explain'`, máy ảo 2 vCPU.

```bash
pgbench -i -s 1 db
pgbench -n -c 16 -j 2 -T 12 db &
for i in $(seq 150); do
  echo "select coalesce(wait_event_type,'CPU')||':'||coalesce(wait_event,'-')
        from pg_stat_activity where state='active' and pid<>pg_backend_pid();"
  echo "select pg_sleep(0.05);"
done | psql -XAtq db | grep -v '^$' | sort | uniq -c | sort -rn
```

```sql
-- hàng đợi khoá: ba phiên
-- A: begin; select count(*) from t; select pg_sleep(8); commit;
-- B: alter table t add column c int;
-- C: select v from t where id = 1;        -- bị treo
```

```bash
# overhead auto_explain
PGOPTIONS="-c session_preload_libraries=auto_explain -c auto_explain.log_min_duration=10000 \
  -c auto_explain.log_analyze=on" pgbench -n -c 1 -T 8 -f agg.sql db
```

---

## 6. Hiểu lầm thường gặp

> [!question]- "Buffer hit ratio 99% nên I/O ổn?"
> Tỷ lệ trung bình che câu quét đĩa; hãy xem theo từng câu và `pg_stat_io`.

> [!question]- "Không chờ gì nghĩa là rảnh?"
> `active` mà `wait_event` null là đang chạy.

> [!question]- "`SELECT` không bao giờ bị chặn?"
> Bị chặn bởi `ACCESS EXCLUSIVE`, kể cả đang xếp hàng. [L1][F1]

> [!question]- "`auto_explain` chỉ tốn khi ghi log?"
> Với `log_analyze`, không. [A1]

---

## 7. Tự kiểm tra

> [!question]- Câu 1. Toàn bộ phiên active chờ `Lock:relation`. Làm gì trước?
> Dựng cây khoá, tìm gốc và phiên đang xin mode mạnh ở giữa.

> [!question]- Câu 2. `pg_stat_statements` không có câu báo cáo chạy đêm. Hai lý do?
> Bị đẩy ra (xem `dealloc`), hoặc chạy trong hàm với `track = top`.

> [!question]- Câu 3. Nhiều phiên `Client:ClientRead` ở `idle`. Vấn đề?
> Bình thường nếu `idle`; đáng lo khi `idle in transaction`.

---

## 8. Checklist

- [ ] `pg_stat_statements` bật, có snapshot định kỳ.
- [ ] Wait event được lấy mẫu và lưu.
- [ ] `log_lock_waits`, `log_temp_files`, `log_autovacuum_min_duration`, `log_checkpoints` được cấu hình.
- [ ] `application_name` đặt theo service.
- [ ] `idle_in_transaction_session_timeout`, `statement_timeout` theo vai trò.
- [ ] `auto_explain` đã đo overhead trên workload thật.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Wait event, state, độ trễ và cache thống kê | M1 |
| `queryid`, `max`, `dealloc`, `track*`, gộp `IN` | S1 |
| Tham số và cảnh báo `auto_explain` | A1 |
| Xung đột `ACCESS EXCLUSIVE` | L1 |
| `pg_blocking_pids`, soft block, cảnh báo | F1 |
| Cột `query` của phiên chặn | M1 |
| `timing_clock_source` | D19 |
| Ba cách tìm slow query | C1 |
| TSC ở bản 19; cấu hình `auto_explain` đề xuất | B1, B2 |
| Thay đổi 18, 19 | V2, V3 |

- **M1** https://www.postgresql.org/docs/current/monitoring-stats.html
- **S1** https://www.postgresql.org/docs/current/pgstatstatements.html
- **S16** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/pgstatstatements.sgml
- **A1** https://www.postgresql.org/docs/current/auto-explain.html
- **L1** https://www.postgresql.org/docs/current/explicit-locking.html
- **F1** https://www.postgresql.org/docs/current/functions-info.html
- **D19** https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/config.sgml (`timing_clock_source`)
- **C1** CYBERTEC, H.-J. Schönig, 2018, cập nhật 08/2026: https://www.cybertec-postgresql.com/en/3-ways-to-detect-slow-queries-in-postgresql/
- **B1** pganalyze, 11/04/2026: https://pganalyze.com/blog/5mins-postgres-19-reduced-timing-overhead-explain-analyze
- **B2** pganalyze, R. Booz, 14/12/2026: https://pganalyze.com/blog/postgres-auto-explain-for-sql-server-dbas
- **V1** https://www.postgresql.org/support/versioning/
- **V2** https://www.postgresql.org/docs/release/18.0/
- **V3** https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) B1 viết trước khi 19 phát hành; chi tiết TSC đã đối chiếu lại với tài liệu cấu hình của 19.0 [D19]. (2) Lab trên 16.16. Số overhead đo một lần mỗi cấu hình. (3) Không đo `pg_stat_io` và `log_lock_waits`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-28-PLpgSQL-Function-Trigger-Procedure|REL-PG-28 PostgreSQL: PL/pgSQL, function, trigger, procedure]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung|REL-PG-30 PostgreSQL: nâng cấp phiên bản và đổi schema không dừng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
