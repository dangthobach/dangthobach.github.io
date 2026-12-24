---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, extension, postgis, pg_partman, pg_cron, fdw, citus, learning]
aliases: [PostgreSQL extensions, postgres_fdw, pg_partman, pg_cron, PostGIS internals, Citus]
---

# REL-PG-31 — Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus

> **Bài này dành cho ai?** Bạn đã gõ `CREATE EXTENSION` nhiều lần và muốn biết điều gì thật sự được đưa vào server, vì sao một extension có thể chặn đường nâng cấp, và năm extension phổ biến hỏng theo kiểu nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `CREATE EXTENSION` ghi gì vào catalog, và `pg_dump` giữ lại gì?
> 2. Vì sao một người không phải superuser cài được `pg_trgm` nhưng không cài được `pageinspect`?
> 3. Vì sao `ST_Distance(...) < 2000` quét toàn bảng còn `ST_DWithin` thì không?
> 4. Partition `DEFAULT` gây ra chuyện gì khi job bảo trì ngừng chạy?
> 5. `COMMIT` chạm hai foreign server có nguyên tử không?
> 6. Job pg_cron chạy lâu hơn chu kỳ thì có chạy chồng không?

> [!summary] TL;DR
> 1. Extension là một **gói**: file control, script SQL, đôi khi thư viện native `.so` chạy **ngay trong backend**. Lỗi bộ nhớ trong đó là lỗi của server.
> 2. Catalog chỉ nhớ "đối tượng nào thuộc extension nào"; dump chỉ ghi lại câu `CREATE EXTENSION`.
> 3. PostGIS nhanh nhờ **lọc hai pha** (hộp bao bằng GiST, rồi tính chính xác). Viết sai dạng là mất pha một.
> 4. pg_partman và pg_cron là **tự động hoá**: khi chúng im lặng ngừng, hậu quả đến sau nhiều ngày.
> 5. `postgres_fdw` không có two-phase commit; điều kiện không đẩy được xuống từ xa sẽ kéo cả bảng về.
> 6. Citus phân mảnh theo một **distribution column**; chọn sai cột là trả giá ở gần như mọi truy vấn.

---

## 0. Ẩn dụ: thợ được cấp chìa khoá tổng

Cài extension giống thuê một nhà thầu và đưa họ chìa khoá tổng. Họ lắp thêm thiết bị (kiểu dữ liệu, toán tử, index) mà toà nhà không tự có. Nhưng họ làm việc **bên trong** toà nhà: chập điện thì cả toà mất điện, và khi cải tạo toà nhà (nâng major) bạn phải chờ họ có bản vẽ mới.

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - PostgreSQL **19** phát hành ngày 2026-11-19 [PG19]. Bản này có `postgres_fdw` với tuỳ chọn `import_stats` để lấy thống kê của bảng từ xa, và đổi mặc định `jit` thành tắt [PG19][FDW].
> - **Citus 14.0** (tháng 2/2026) công bố hỗ trợ PostgreSQL 18; bài công bố không nói gì về 19 [CIT14].
> - **pg_partman 5.x** yêu cầu PostgreSQL 14 trở lên và đã bỏ partitioning kiểu trigger [PART].
> - Lab chạy trên 16.16 (pg_cron 1.6, pg_partman 5.0.1, PostGIS 3.4.2 theo gói Ubuntu) và 19.0 (`postgres_fdw`, `pg_trgm`). Đây không phải bản mới nhất của các extension.

---

## 2. Cơ chế: extension thật sự là gì

![[Database-Mastery/assets/dbm-rel-pg-31-giai-phau-extension.svg]]

### 2.1 Ba thành phần trên đĩa

- **`name.control`**: metadata. Các tham số đáng nhớ: `superuser` (mặc định `true`), `trusted` (mặc định `false`), `relocatable`, `requires`, `schema` [EXT].
- **Script** `name--1.0.sql` và các script nâng cấp `name--1.0--1.1.sql`. PostgreSQL tự nối chuỗi script và chọn đường ngắn nhất; `pg_extension_update_paths()` cho xem trước, vì một script hạ cấp có thể vô tình tạo đường tắt [EXT].
- **Thư viện `.so`** (nếu có mã C), biên dịch riêng cho từng major.

### 2.2 Thành viên và phụ thuộc

Mọi đối tượng do script tạo ra trở thành **thành viên** của extension. Hệ quả: không `DROP` lẻ được một thành viên, còn `DROP EXTENSION` thì xoá hết [EXT]. Trong catalog, quan hệ đó là các dòng `pg_depend` có `deptype = 'e'`. PostGIS 3.4.2 trong lab của tôi có **893** thành viên.

`pg_dump` không dump từng thành viên mà chỉ ghi `CREATE EXTENSION`, nên máy đích **phải có sẵn file** của extension [EXT]. Riêng bảng cấu hình do extension tạo, nội dung chỉ được dump nếu extension đánh dấu nó bằng `pg_extension_config_dump()` [EXT]. Đây là chỗ dễ mất dữ liệu khi tự viết extension có bảng.

### 2.3 Chen vào engine: preload, hook, worker

Extension chỉ thêm hàm và kiểu thì backend nạp `.so` khi gọi lần đầu. Extension cần cấp phát shared memory, đăng ký background worker hoặc gắn **hook** (planner, executor, utility) thì phải nằm trong `shared_preload_libraries`, đổi tham số này cần restart. pg_partman nói rõ điều đó cho background worker của nó [PART]. ◇ Cơ chế hook là kiến thức từ mã nguồn, không có một trang docs liệt kê đầy đủ.

So với Java: hook gần giống Java agent can thiệp bytecode, chỉ khác là không có JVM che chắn. Một segfault trong C làm postmaster phải khởi động lại toàn bộ backend ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]]).

### 2.4 Ai được cài

Nếu control file đặt `superuser = true` và không `trusted`, chỉ superuser cài được. Nếu `trusted = true`, user có quyền `CREATE` trên database cài được, **script chạy dưới quyền bootstrap superuser** [EXT]. Lab trên 19.0, role thường `u1`:

```text
extdb=> create extension pg_trgm;       CREATE EXTENSION
extdb=> create extension pageinspect;   ERROR:  permission denied to create extension "pageinspect"
extname pg_trgm   owner: u1             similarity() owner: postgres
```

Extension thuộc về `u1`, còn các hàm bên trong thuộc superuser.

---

## 3. PostGIS: lọc hai pha

PostGIS thêm kiểu `geometry`/`geography`, hàm không gian, và opclass cho GiST (R-tree trên **hộp bao**; xem [[Database-Mastery/00-Hub-Database-Mastery]] để tìm bài về họ index).

![[Database-Mastery/assets/dbm-rel-pg-31-loc-hai-pha-postgis.svg]]

`ST_DWithin` có kèm phép so hộp bao để tận dụng index; với `geography` khoảng cách tính bằng mét, mặc định đo trên spheroid; với `geometry` đơn vị là **đơn vị của hệ toạ độ** [DW]. Trong plan, nó hiện thành hai tầng:

```text
Bitmap Heap Scan on shop  (actual rows=22)
  Filter: st_dwithin((g)::geography, …, '2000', true)   Rows Removed by Filter: 10
  ->  Bitmap Index Scan on shop_g_idx1  (actual rows=32)
        Index Cond: ((g)::geography && _st_expand(…, '2000'))
```

Toán tử `<->` cho phép GiST trả hàng theo thứ tự khoảng cách (k láng giềng gần nhất) mà không sort: lab cho `Index Scan … Order By: (g <-> …) Limit 5`, chạm 9 buffer. Lưu ý `<->` trên `geometry` 4326 sắp theo **độ**, không theo mét; một độ kinh và một độ vĩ không dài bằng nhau ngoài xích đạo.

---

## 4. pg_partman: tự động hoá trên nền declarative partitioning

pg_partman không thêm cơ chế partition mới. Nó giữ cấu hình trong bảng `part_config` và gọi DDL chuẩn đã nói ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]].

| Thiết lập | Mặc định | Nguồn |
|---|---|---|
| `premake` (số partition tạo trước) | 4 | [PART] |
| Tạo partition `DEFAULT` | có | [PART] |
| `retention` | NULL, giữ mãi | [PART] |
| `retention_keep_table` | `true`: chỉ detach, không xoá | [PART] |
| `infinite_time_partitions` | `false`: không có dữ liệu mới thì không tạo thêm | [PART] |
| `run_maintenance(p_analyze)` | `false` | [PART] |
| BGW `interval` | 3600 giây, chỉ chạy nếu đặt `pg_partman_bgw.dbname` | [PART] |

Hai mặc định hay làm người ta ngạc nhiên: đặt `retention` mà dung lượng đĩa không giảm (vì `retention_keep_table = true`), và `run_maintenance` không `ANALYZE` bảng cha.

---

## 5. pg_cron

pg_cron là một background worker đọc bảng `cron.job` trong **một** database (`cron.database_name`, mặc định `postgres`), múi giờ mặc định `GMT` [CRON]. Mỗi job mặc định mở một **kết nối libpq** như client thường; có thể chuyển sang background worker (khi đó bị giới hạn bởi `max_worker_processes`) [CRON].

- Nhiều job khác nhau chạy song song, nhưng **một job chỉ có một instance**; lần kích hoạt tới trong lúc đang chạy được xếp hàng [CRON].
- Trên hot standby không chạy job nào; promote xong thì tự chạy [CRON].
- `cron.job_run_details` **không tự dọn** [CRON].

---

## 6. postgres_fdw: một client SQL nằm trong planner

Foreign table không chứa dữ liệu. Khi lập plan, `postgres_fdw` quyết định phần nào **đẩy xuống** thành `Remote SQL`; phần còn lại làm tại chỗ. `EXPLAIN (VERBOSE)` là công cụ quan trọng nhất vì nó in đúng câu SQL gửi đi.

- Điều kiện `WHERE` chỉ được gửi nếu dùng kiểu, toán tử, hàm built-in (hoặc của extension khai trong tuỳ chọn `extensions`) và phải `IMMUTABLE` [FDW].
- `fetch_size` mặc định 100 hàng mỗi lượt; `batch_size` mặc định 1 hàng mỗi insert [FDW].
- `use_remote_estimate` mặc định `false`; `async_capable` mặc định `false` [FDW].
- Giao dịch từ xa dùng `SERIALIZABLE` nếu giao dịch cục bộ là `SERIALIZABLE`, ngược lại `REPEATABLE READ`; **không hỗ trợ two-phase commit** [FDW].
- Phiên từ xa bị ép `search_path = pg_catalog`, `TimeZone = UTC` [FDW]. Trigger hay view bên kia viết tên không kèm schema có thể hỏng chỉ khi đi qua FDW.

---

## 7. Citus: phân mảnh thành nhiều bảng thật

Citus biến một PostgreSQL thành coordinator cộng nhiều worker. Bảng phân tán được băm theo **distribution column** thành các shard, mỗi shard là một bảng thường trên worker. Các bảng cùng nhóm **co-location** đặt shard cùng dải hash trên cùng node; bảng nhỏ dùng chung thì làm **reference table** có bản sao mọi nơi [CIT].

- Truy vấn lọc theo distribution column trên các bảng co-located được **router** gửi trọn tới một node [CIT].
- Ghi nhiều node dùng 2PC, có daemon khôi phục prepared transaction và dò deadlock phân tán [CIT].
- **Không có distributed snapshot isolation:** một câu đa shard có thể thấy một giao dịch đã commit ở node này mà chưa ở node kia [CIT].

Điểm cuối là khác biệt lớn nhất so với PostgreSQL một node. So sánh với các hệ có đồng hồ toàn cục: họ Distributed SQL làm thêm TSO hoặc TrueTime chính là để có điều này.

---

## 8. Những vấn đề hóc búa

### 8.1 Extension là một phần của engine, kể cả khi nâng cấp

**Hiện tượng.** `pg_upgrade --check` dừng vì thiếu thư viện; hoặc sau khi `apt upgrade`, hàm mới không xuất hiện.

**Nguyên nhân.** Có ba phiên bản độc lập: file `.so` trên đĩa, phiên bản SQL ghi trong `pg_extension`, và major của server. Cài gói mới chỉ đổi file; catalog chỉ đổi khi chạy `ALTER EXTENSION … UPDATE`, **ở từng database**.

**Cách hệ thống xử lý và giới hạn.** Script nâng cấp được tự nối chuỗi [EXT], nhưng không có gì tự chạy chúng. Extension ra bản cho major mới chậm hơn core; bạn bị giữ lại theo extension chậm nhất.

**Phát hiện.**

```sql
SELECT e.extname, e.extversion AS dang_cai, a.default_version AS co_tren_dia
FROM pg_extension e JOIN pg_available_extensions a ON a.name = e.extname
WHERE e.extversion IS DISTINCT FROM a.default_version;
```

**Thực tế.** Lập bảng tương thích "major × extension" trước khi hẹn lịch nâng cấp ([[Database-Mastery/00-Hub-Database-Mastery]] có bài về nâng cấp khi đã đăng). Trên dịch vụ cloud, danh sách extension được phép do nhà cung cấp quyết; kiểm trước khi thiết kế phụ thuộc vào nó.

### 8.2 Cài extension là mở rộng bề mặt tấn công

**Hiện tượng.** Một user thường leo quyền thông qua hàm của extension hoặc trong lúc superuser chạy `CREATE/ALTER EXTENSION`.

**Nguyên nhân.** Hàm SQL/PL được phân tích lúc chạy nên tên không kèm schema phụ thuộc `search_path`. Kẻ tấn công tạo sẵn hàm hoặc toán tử trùng tên, khớp kiểu tốt hơn, trong schema được tìm trước [EXT]. Script cài đặt chạy với quyền cao nên cùng lỗi đó nguy hiểm hơn.

**Cách xử lý của hệ thống.** Docs yêu cầu script tự `SET search_path TO pg_catalog, pg_temp`, ghi tên schema tường minh, ép kiểu đối số chính xác [EXT]. Server không tự bảo đảm thay tác giả.

**Thực tế.** Cài extension vào schema riêng mà user thường không có `CREATE`; thu hồi `CREATE` trên schema `public` ở các database cũ ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat]]); coi extension bên thứ ba như một dependency có mã native phải rà CVE.

### 8.3 PostGIS: ba cách viết sai làm truy vấn chậm hoặc sai

**Hiện tượng.** Truy vấn "cửa hàng trong 2 km" mất nửa giây, hoặc trả về **mọi** cửa hàng.

**Nguyên nhân và lab** (200.000 điểm, 16.16, PostGIS 3.4.2):

```sql
CREATE TABLE shop(id int primary key, g geometry(Point,4326));
INSERT INTO shop SELECT i, st_setsrid(st_makepoint(105+random()*3, 9+random()*3),4326)
FROM generate_series(1,200000) i;
CREATE INDEX ON shop USING gist(g);
CREATE INDEX ON shop USING gist((g::geography));
VACUUM ANALYZE shop;
-- A: quét toàn bảng
SELECT count(*) FROM shop WHERE st_distance(g::geography,
  st_setsrid(st_makepoint(106.7,10.77),4326)::geography) < 2000;
-- B: dùng index
SELECT count(*) FROM shop WHERE st_dwithin(g::geography,
  st_setsrid(st_makepoint(106.7,10.77),4326)::geography, 2000);
-- C: sai đơn vị
SELECT count(*) FROM shop WHERE st_dwithin(g,
  st_setsrid(st_makepoint(106.7,10.77),4326), 2000);
```

| Câu | Kế hoạch | Thời gian | Kết quả |
|---|---|---|---|
| A | Parallel Seq Scan | 579 ms | 22 hàng |
| B | Bitmap Index Scan, 37 buffer | 0,45 ms | 22 hàng |
| C | (đơn vị là **độ**) | không đo | **200.000** hàng |

C không báo lỗi: 2000 ở đây là 2000 độ. Trong cùng lab, một độ vĩ đo bằng `geography` là khoảng 110,6 km. Lỗi thứ ba là index `gist(g)` không phục vụ được điều kiện trên `g::geography`: index phải trùng biểu thức.

**Phát hiện.** `EXPLAIN` thấy `Seq Scan` với `Filter: st_distance(...)`. **Xử lý.** Dùng `ST_DWithin`; chọn `geography` cho dữ liệu toàn cầu, hoặc chiếu sang SRID đơn vị mét cho một vùng hẹp.

### 8.4 pg_partman và partition DEFAULT: quả mìn hẹn giờ

**Hiện tượng.** Job bảo trì hỏng vài tuần không ai biết. Ứng dụng vẫn chạy vì dữ liệu rơi vào `DEFAULT`. Khi sửa job, việc tạo partition lại lỗi.

**Nguyên nhân.** `DEFAULT` nhận mọi hàng không khớp. Tạo partition mới có khoảng trùng với hàng đang nằm trong `DEFAULT` thì ràng buộc của `DEFAULT` bị vi phạm. Lab (16.16):

```sql
CREATE TABLE ev(ts timestamptz NOT NULL, v int) PARTITION BY RANGE(ts);
SELECT partman.create_parent(p_parent_table:='public.ev', p_control:='ts', p_interval:='1 day');
-- tạo 4 ngày trước, hôm nay, 4 ngày sau, cộng ev_default
INSERT INTO ev SELECT now()+interval '30 days', 1 FROM generate_series(1,3);
SELECT * FROM partman.check_default();          -- public.ev_default | 3
CREATE TABLE ev_x PARTITION OF ev FOR VALUES FROM (/* ngày +30 */) TO (/* +31 */);
-- 23514 updated partition constraint for default partition "ev_default" would be violated by some row
```

**Cách xử lý của hệ thống.** `check_default()` đếm hàng lạc; `partition_data_proc` chuyển dần sang partition đúng, commit sau mỗi vòng [PART]. Giới hạn: đây là di chuyển dữ liệu thật (delete và insert), sinh WAL và bloat.

**Phát hiện.** Cảnh báo khi `check_default()` khác 0 và khi partition xa nhất trong tương lai còn dưới N ngày. **Thực tế.** Coi "có hàng trong DEFAULT" là sự cố, không phải lưới an toàn.

### 8.5 FDW: kéo cả bảng về

**Hiện tượng.** Truy vấn tổng hợp qua foreign table chậm gấp nhiều lần chạy trực tiếp.

**Nguyên nhân và lab** (19.0, bảng `orders` 200.000 hàng ở database `ra`, gọi qua loopback):

```sql
EXPLAIN (VERBOSE, COSTS OFF)
SELECT customer, sum(amt) FROM forders
WHERE created > now() - interval '1 hour' GROUP BY customer ORDER BY 2 DESC LIMIT 5;
--  HashAggregate
--    -> Foreign Scan:  Filter: (created > (now() - '01:00:00'::interval))
--                      Remote SQL: SELECT customer, created, amt FROM public.orders
```

`now()` là `STABLE`, không phải `IMMUTABLE`, nên điều kiện thời gian ở lại phía cục bộ. Kéo theo cả aggregate cũng không đẩy được. Tương tự với hàm PL/pgSQL tự viết: `lb(amt) = 2` cho `Remote SQL: SELECT amt FROM public.orders`, 160.000 hàng bị lọc sau khi đã truyền về, 297 ms. Cùng logic viết bằng hàm **SQL** `immutable` thì planner inline thành biểu thức, đẩy được cả `count(*)`, 59 ms.

Join giữa bảng cục bộ 3 hàng và `forders`:

| Cấu hình | Kế hoạch | Hàng truyền về | Thời gian |
|---|---|---|---|
| Mặc định | Hash Join, `Remote SQL` không có `WHERE` | 200.000 | 175 ms |
| `use_remote_estimate 'true'` | Nested Loop, `WHERE customer = $1`, 3 lần | 600 | 28 ms |

**Giới hạn còn lại.** `use_remote_estimate` tốn thêm vòng hỏi lúc lập plan (lab: planning 3,3 ms so với 0,2 ms). Nested loop tham số hoá với hàng vạn hàng ngoài lại thành N+1 qua mạng.

**Xử lý.** Tính mốc thời gian ở ứng dụng rồi truyền hằng số/tham số; `ANALYZE` foreign table (hoặc `import_stats` trên 19 [FDW]); đưa phần tổng hợp thành view ở phía xa.

### 8.6 FDW: COMMIT không nguyên tử

**Hiện tượng.** Ứng dụng nhận lỗi khi `COMMIT`, retry, và phát hiện một nửa dữ liệu đã nằm đó.

**Nguyên nhân.** Không có pha prepare [FDW]. Ở thời điểm commit cục bộ, `postgres_fdw` gửi `COMMIT TRANSACTION` **lần lượt** tới từng kết nối từ xa.

![[Database-Mastery/assets/dbm-rel-pg-31-fdw-commit-khong-nguyen-tu.svg]]

**Lab** (19.0): hai database `ra`, `rb`, mỗi bên một bảng `t(id, unique(id) deferrable initially deferred)` để lỗi chỉ nổ lúc commit.

```sql
BEGIN; INSERT INTO ta VALUES (1,'x'); INSERT INTO tb VALUES (1,'x'),(1,'y'); COMMIT;
-- ERROR: duplicate key …  CONTEXT: remote SQL command: COMMIT TRANSACTION
-- đếm: ta = 1, tb = 0      <- giao dịch "thất bại" nhưng ta đã ghi
BEGIN; INSERT INTO ta VALUES (9,'x'); PREPARE TRANSACTION 'g1';
-- ERROR: cannot PREPARE a transaction that has operated on postgres_fdw foreign tables
```

Khi đảo vai (bên `ta` vi phạm), bên `tb` không được commit: thứ tự gửi `COMMIT` không theo thứ tự câu lệnh, nên đừng thiết kế dựa vào nó.

**Giới hạn và xử lý.** Chỉ ghi vào **một** server mỗi giao dịch; nếu phải ghi hai nơi, dùng outbox cùng tiêu thụ idempotent thay vì FDW ([[Database-Mastery/00-Hub-Database-Mastery]], bài giao dịch phân tán L1-14).

### 8.7 pg_cron thất bại trong im lặng

**Hiện tượng.** Job dọn dữ liệu đã lỗi cả tháng; hoặc job "mỗi phút" thực chất chạy liên tục.

**Nguyên nhân.** Lỗi chỉ được ghi vào `cron.job_run_details` và log server; không ai nhận ngoại lệ. Job chậm hơn chu kỳ thì bị xếp hàng nối đuôi [CRON].

**Lab** (16.16, `shared_preload_libraries=pg_cron`):

```sql
SELECT cron.schedule('slow','1 second','select pg_sleep(3)');
SELECT cron.schedule('bad','2 seconds','select 1/0');
```

Kết quả: `slow` chạy 39,16→42,17, rồi 42,17→45,18, rồi 45,18→48,18: không chồng lấn, lần sau bắt đầu vài mili-giây sau lần trước. `bad` cho `failed`, `ERROR: division by zero` đều đặn mỗi 2 giây và không có gì khác xảy ra.

**Phát hiện.**

```sql
SELECT j.jobname, max(d.end_time) FILTER (WHERE d.status='succeeded') AS ok_cuoi,
       count(*) FILTER (WHERE d.status='failed' AND d.start_time > now()-interval '1 day') AS loi_24h
FROM cron.job j LEFT JOIN cron.job_run_details d USING (jobid)
GROUP BY 1;
```

**Thực tế.** Cảnh báo theo "lần thành công cuối quá cũ"; tự lên lịch dọn `job_run_details`; job xoá lớn thì xoá theo lô.

### 8.8 Citus: cột phân phối quyết định gần như mọi thứ

**Hiện tượng.** Sau khi phân mảnh, một số truy vấn chậm hơn một node, một số không chạy, khoá chính cũ không tạo được.

**Nguyên nhân.** Truy vấn không lọc theo distribution column phải fan-out ra mọi shard. Join hai bảng không cùng cột phân phối cần repartition dữ liệu giữa các node; GUC `citus.enable_single_hash_repartition_joins` mặc định tắt, khi đó cả hai bảng bị chia lại [CIT]. ◇ Ràng buộc PK/UNIQUE phải chứa distribution column là hệ quả của việc index nằm riêng trên từng shard; tôi không mở được trang docs nói câu này.

**Thực tế.** Với SaaS nhiều tenant, `tenant_id` thường là cột phân phối, nhưng một tenant khổng lồ vẫn là hotspot. Kiểm mọi truy vấn nóng có lọc theo cột đó trước khi di chuyển. Báo cáo cần ảnh chụp nhất quán toàn cục không nên dựa vào truy vấn đa shard [CIT]. **Tôi chưa chạy lab Citus** (sandbox không có gói cài).

---

## 9. Hiểu lầm thường gặp

> [!question]- "Extension chỉ là một đống hàm SQL, vô hại"
> Nhiều extension có mã C chạy trong backend, một số gắn hook vào mọi truy vấn.

> [!question]- "`apt upgrade` là extension đã được nâng"
> Chỉ file được thay. Catalog cần `ALTER EXTENSION … UPDATE` trong từng database.

> [!question]- "`trusted` nghĩa là extension an toàn tuyệt đối"
> Nó chỉ nghĩa là người có quyền `CREATE` được phép cài, script vẫn chạy dưới superuser [EXT].

> [!question]- "Đặt `retention` là đĩa sẽ được trả"
> Mặc định `retention_keep_table = true`, partition chỉ bị detach [PART].

> [!question]- "FDW là cách join hai database như một"
> Không chung snapshot, không 2PC, và điều kiện không đẩy được thì dữ liệu đi qua mạng.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Restore dump sang máy mới lỗi "extension is not available". Vì sao?
> Dump chỉ chứa `CREATE EXTENSION`; máy đích thiếu file control, script, `.so`.

> [!question]- Câu 2. `WHERE created > now() - interval '1 day'` trên foreign table kéo cả bảng về. Sửa?
> Truyền mốc thời gian đã tính sẵn dưới dạng tham số timestamp, rồi kiểm `Remote SQL`.

> [!question]- Câu 3. Job pg_cron mỗi 5 phút chạy mất 12 phút. Có 3 bản chạy song song không?
> Không. Một instance tại một thời điểm, lần tới xếp hàng.

> [!question]- Câu 4. Vì sao partman không tạo thêm partition cho bảng đã ngừng nhận dữ liệu?
> `infinite_time_partitions` mặc định `false`.

> [!question]- Câu 5. Citus: báo cáo tổng số dư toàn hệ lệch vài giao dịch so với đối soát. Có phải mất dữ liệu?
> Không nhất thiết. Không có distributed snapshot isolation nên câu đa shard có thể thấy giao dịch nhiều node ở trạng thái nửa hiện.

---

## 11. Checklist

- [ ] Có danh sách extension theo từng database, kèm phiên bản đang cài và trên đĩa.
- [ ] Mỗi extension có người chịu trách nhiệm và đã kiểm khả dụng trên major kế tiếp.
- [ ] Extension nằm trong schema mà user thường không `CREATE` được.
- [ ] Truy vấn không gian dùng `ST_DWithin`/`<->`, index trùng biểu thức, đơn vị đã kiểm.
- [ ] Cảnh báo hàng trong `DEFAULT` và job bảo trì/pg_cron không thành công.
- [ ] Mọi truy vấn FDW nóng đã xem `Remote SQL`; không ghi hai server trong một giao dịch.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Control file, script nâng cấp, thành viên, dump, config table, bảo mật `search_path`, trusted | EXT |
| Đẩy điều kiện, `IMMUTABLE`, mặc định fetch/batch/remote estimate/async, isolation từ xa, không 2PC, `import_stats` | FDW |
| Mặc định pg_partman, BGW, check_default, partition_data_proc | PART |
| pg_cron: database, múi giờ, không chồng instance, standby, job_run_details | CRON |
| `ST_DWithin` dùng index, đơn vị | DW |
| Citus: router, co-location, 2PC, không có distributed snapshot isolation, repartition | CIT |
| Citus 14 hỗ trợ PG18 | CIT14 |
| PostgreSQL 19: ngày phát hành, thay đổi | PG19 |
| Số đo, plan, hành vi commit, cron, default partition | Lab của tôi ngày 2026-12-24 (16.16, 19.0) |

- **EXT** — https://www.postgresql.org/docs/19/extend-extensions.html
- **FDW** — https://www.postgresql.org/docs/19/postgres-fdw.html
- **PG19** — https://www.postgresql.org/docs/19/release-19.html
- **PART** — https://raw.githubusercontent.com/pgpartman/pg_partman/master/doc/pg_partman.md
- **CRON** — https://raw.githubusercontent.com/citusdata/pg_cron/main/README.md
- **DW** — https://postgis.net/docs/manual-3.6/ST_DWithin.html
- **CIT** — https://raw.githubusercontent.com/citusdata/citus/main/src/backend/distributed/README.md
- **CIT14** — https://www.citusdata.com/blog/2026/02/17/distribute-postgresql-18-with-citus-14/

> Lưu ý trung thực: (1) Citus không được chạy thử; phần Citus dựa trên README kỹ thuật (chỉ đọc được phần đầu) và bài công bố. (2) ◇ Cơ chế hook và ràng buộc PK/UNIQUE của Citus là kiến thức nền. (3) Thứ tự `postgres_fdw` commit các kết nối được suy ra từ hai lần thử; tôi không đọc mã nguồn để xác định quy tắc. (4) Thời gian đo trên máy ảo 2 CPU, cache nóng, một lần chạy; chỉ nên đọc theo bậc độ lớn.
