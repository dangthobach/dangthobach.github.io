---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, configuration, huge-pages, oom, page-cache, tablespace, linux, learning]
aliases: [PostgreSQL server tuning, GUC precedence, PostgreSQL huge pages, OOM killer PostgreSQL, Tablespace]
---

# REL-PG-42 — Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace

> **Bài này dành cho ai?** Bạn từng sửa `postgresql.conf`. Bài này giải thích một giá trị cấu hình thực sự có hiệu lực từ đâu, PostgreSQL xin bộ nhớ của kernel thế nào, và những quyết định ở tầng hệ điều hành có thể làm cả cluster chết.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Kiến trúc process và bộ nhớ có bài riêng (REL-PG-20); bài này tập trung vào cấu hình và ranh giới với OS. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một tham số có giá trị ở năm chỗ thì chỗ nào thắng?
> 2. Vì sao `ALTER SYSTEM` xong, `pg_reload_conf()` trả `t` mà giá trị không đổi?
> 3. `huge_pages = try` và `on` khác nhau thế nào khi thiếu huge page?
> 4. Vì sao một backend bị kill làm mọi kết nối khác đứt theo?
> 5. `work_mem = 64MB` có thể khiến server dùng bao nhiêu RAM?
> 6. Vì sao đặt tablespace lên ổ tạm là rủi ro cho cả cluster?

> [!summary] TL;DR
> 1. Thứ tự đè: file → `ALTER SYSTEM` → dòng lệnh → database → role → role trong database → tuỳ chọn lúc kết nối → `SET`.
> 2. Mỗi tham số có `context`: `postmaster` cần restart, `sighup` cần reload.
> 3. Shared memory cấp một lần; bộ nhớ riêng (`work_mem`...) cấp theo nhu cầu và **không có trần tổng**.
> 4. OOM killer giết một backend thì postmaster khởi tạo lại toàn bộ shared memory và chạy crash recovery.
> 5. Huge page phải được kernel đặt trước; `on` thì thiếu là không khởi động.
> 6. Tablespace là một phần của cluster, không backup hay chuyển riêng được.

---

## 0. Ẩn dụ

Một bếp trung tâm. Kệ chung (shared buffers) được đóng cố định khi mở cửa. Mỗi đầu bếp tự lấy thêm thớt và nồi khi nhận món (`work_mem`). Không ai đếm tổng số nồi. Khi bếp hết chỗ, quản lý toà nhà (kernel) đuổi một đầu bếp bất kỳ; vì không biết người đó đang để dở gì trên kệ chung, bếp trưởng cho cả ca dừng tay, dọn kệ và làm lại theo sổ ghi (WAL).

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16**.
> - **17:** thêm `huge_pages_status` (biết `try` có thực sự dùng huge page không), `allow_alter_system`, `transaction_timeout`. [S2]
> - **18:** thêm hệ thống asynchronous I/O (`io_method`, `io_combine_limit`); `initdb` bật data checksum mặc định. [S3] Đường I/O được nói sâu ở REL-PG-39.
> - Hành vi của 17 trở lên **chưa chạy** trong lab này.

---

## 2. Một giá trị cấu hình đến từ đâu

PostgreSQL gọi mỗi tham số là một GUC. Cùng một tên có thể được đặt ở nhiều nguồn; nguồn "gần" hơn đè nguồn xa. [S4]

![[Database-Mastery/assets/dbm-rel-pg-42-thu-tu-uu-tien-guc.svg]]

Lab đặt `work_mem` ở bốn chỗ: `ALTER SYSTEM` 8MB, `ALTER DATABASE` 16MB, `ALTER ROLE` 32MB, `ALTER ROLE ... IN DATABASE` 64MB:

| Trạng thái | `setting` | `source` |
|---|---|---|
| Đủ cả bốn | 65536 kB | `database user` |
| Bỏ mức role-trong-database | 32768 kB | `user` |
| Bỏ tiếp mức role | 16384 kB | `database` |
| `SET work_mem='1MB'` | 1024 kB | `session` |

Tuỳ chọn client gửi lúc kết nối (`PGOPTIONS`, tham số `options`) cũng đè mặc định của database và role: lab `PGOPTIONS="-c work_mem=2MB"` cho `setting = 2048`, `source = client`. [S4][S11]

Mức database và role chỉ được đọc **khi mở session mới** [S4]; kết nối đang nằm trong pool giữ giá trị cũ tới khi được tạo lại.

### 2.1 Context: khi nào có hiệu lực

| `context` | Ví dụ (đọc từ `pg_settings`) | Cần làm gì |
|---|---|---|
| `internal` | `data_checksums` | không đổi được bằng cấu hình |
| `postmaster` | `shared_buffers`, `max_connections`, `huge_pages`, `wal_level` | restart |
| `sighup` | `autovacuum`, `max_wal_size` | reload |
| `superuser` | `log_min_duration_statement` | superuser hoặc role được cấp `SET` |
| `user` | `work_mem`, `random_page_cost`, `effective_cache_size` | đổi trong session |

### 2.2 Kiểm tra sau khi đổi

`pg_reload_conf()` trả `t` chỉ nghĩa là tín hiệu đã được gửi. Lab: `ALTER SYSTEM SET shared_buffers='256MB'` rồi reload:

```text
name           | setting | pending_restart
shared_buffers | 16384   | t              -- đơn vị 8kB: vẫn là 128MB
```

và `pg_file_settings` cho:

| Nguồn | `setting` | `applied` | `error` |
|---|---|---|---|
| `postgresql.conf` | 128MB | f | (trống: chỉ vì bị đè) |
| `postgresql.auto.conf` | 256MB | f | `setting could not be applied` |

`ALTER SYSTEM` ghi vào `postgresql.auto.conf`, nên người sửa `postgresql.conf` bằng tay (hoặc công cụ quản lý cấu hình) có thể bị đè mà không biết. [S4]

---

## 3. Bộ nhớ: cái gì cố định, cái gì không

![[Database-Mastery/assets/dbm-rel-pg-42-ngan-sach-bo-nho.svg]]

| Tham số | Mặc định | Đơn vị cấp phát |
|---|---|---|
| `shared_buffers` | 128MB | một lần, lúc khởi động; gợi ý khởi điểm 25% RAM, quá 40% ít có lợi [S5] |
| `work_mem` | 4MB | cho **mỗi** thao tác sort/hash [S5] |
| `hash_mem_multiplier` | 2.0 | thao tác hash được `work_mem × 2` [S5] |
| `maintenance_work_mem` | 64MB | mỗi thao tác bảo trì; autovacuum có thể nhân tới `autovacuum_max_workers` lần [S5] |
| `temp_buffers` | 8MB | mỗi session dùng bảng tạm [S5] |

Ước lượng trần thô: `shared_buffers + số process hoạt động × số node sort/hash × work_mem × (1 hoặc hash_mem_multiplier)`. Một truy vấn có 3 hash join và 1 sort, chạy với 2 worker cộng leader, ở `work_mem = 64MB` có thể dùng cỡ 3 × (3×128 + 64) = 1 344MB. Con số này là phép tính, không phải số đo.

`effective_cache_size` **không cấp phát gì**; planner dùng nó để đoán khả năng một trang đã nằm trong cache.

**Spill và giới hạn file tạm.** Lab, sắp 500 000 hàng:

| `work_mem` | `Sort Method` | Thời gian |
|---|---|---|
| 4MB | `external merge Disk: 23000kB` | 316 ms |
| 64MB | `quicksort Memory: 43539kB` | 344 ms |

Ở quy mô này "tràn đĩa" không chậm hơn, vì file tạm nằm trong page cache của máy lab; đừng kết luận từ một lần đo rằng tăng `work_mem` luôn nhanh hơn. Đặt `temp_file_limit` để một truy vấn lỗi không lấp đầy đĩa: lab với `1MB` cho `ERROR: temporary file size exceeds temp_file_limit (1024kB)`. Giới hạn này không tính bảng tạm tạo tường minh. [S5]

---

## 4. Ranh giới với kernel

### 4.1 Huge page

Với shared buffers lớn, page 4 KB tạo ra bảng trang lớn ở **mỗi** backend. Huge page (2 MB trên x86-64) làm bảng trang nhỏ đi và tốn ít CPU quản lý bộ nhớ hơn. [S11] Cách làm [S6]:

```bash
postgres -D $PGDATA -C shared_memory_size_in_huge_pages   # số trang cần, khi server đang dừng
sysctl -w vm.nr_hugepages=<số đó, cộng dư>                # root; ghi vào sysctl.conf để bền
```

`huge_pages = try` (mặc định) rơi về page thường nếu không đủ; `on` thì server không khởi động. [S6] Trên Linux cần `shared_memory_type = mmap`. [S5] Transparent Huge Pages là cơ chế khác của kernel, không thay cho tham số này; tài liệu hiện khuyên không dùng THP vì có trường hợp làm PostgreSQL chậm đi. [S11]

Lab (máy không đặt trước huge page nào, `HugePages_Total: 0`): `shared_memory_size` 143MB, `shared_memory_size_in_huge_pages` 72; đặt `huge_pages = on` rồi restart:

```text
FATAL:  could not map anonymous shared memory: Cannot allocate memory
```

Server **không lên lại**, và không còn SQL nào để chạy. Phải sửa `postgresql.auto.conf` bằng tay, hoặc khởi động đè bằng dòng lệnh `pg_ctl start -o "-c huge_pages=try"` rồi `ALTER SYSTEM RESET huge_pages` (đã thử trong lab). Đây là lý do thử tham số `postmaster` trên standby trước.

### 4.2 Overcommit và OOM killer

Linux mặc định cho xin nhiều bộ nhớ hơn thực có. Tài liệu khuyến nghị cân nhắc `vm.overcommit_memory = 2` để giảm khả năng bị OOM kill: khi đó yêu cầu cấp phát vượt trần sẽ lỗi ngay trong truy vấn (`out of memory`) thay vì một process bị giết. Chế độ này không loại trừ hoàn toàn OOM, và cần xem lại `vm.overcommit_ratio`. [S6]

Để bảo vệ postmaster: đặt `oom_score_adj = -1000` cho nó, đồng thời đặt `PG_OOM_ADJUST_FILE=/proc/self/oom_score_adj` và `PG_OOM_ADJUST_VALUE=0` để process con **không** thừa hưởng sự miễn trừ. [S6] Trong container, giới hạn thật là cgroup; OOM xảy ra theo cgroup dù host còn RAM. [S12]

Một lưu ý khác trên systemd: `RemoveIPC=yes` có thể xoá shared memory của user `postgres` khi user đó đăng xuất nếu nó không phải system user. [S6]

### 4.3 Page cache và writeback

PostgreSQL ghi qua page cache của OS, và chỉ `fsync` ở checkpoint (cho file dữ liệu) hoặc commit (cho WAL). Kernel tích quá nhiều trang bẩn thì `fsync` cuối checkpoint dồn I/O. `checkpoint_flush_after` (256kB trên Linux) yêu cầu kernel đẩy dần. [S7] Giá trị đọc được trong lab, đơn vị 8kB: `checkpoint_flush_after = 32`, `bgwriter_flush_after = 64`, `backend_flush_after = 0`.

Hai tham số không nên tắt: `fsync` và `full_page_writes`; tắt có thể làm hỏng dữ liệu không khôi phục được sau mất điện. Muốn giảm độ trễ commit cho giao dịch ít quan trọng, dùng `synchronous_commit = off`: mất được vài giao dịch cuối nhưng không hỏng cluster. [S7]

Khi `fsync` **thất bại**, mặc định `data_sync_retry = off` khiến server PANIC và phục hồi từ WAL, thay vì thử lại và có thể tin nhầm rằng dữ liệu đã bền. [S8]

---

## 5. Tablespace

Tablespace là một thư mục ngoài data directory, được trỏ tới bằng symlink trong `pg_tblspc`. [S9] Dùng khi cần đặt một số bảng/index hay file tạm lên thiết bị khác, kèm tham số chi phí riêng.

Lab:

```text
CREATE TABLESPACE ts1 LOCATION '/tmp/dbm41/ts1' WITH (random_page_cost = 1.1);
pg_relation_filepath  → pg_tblspc/16462/PG_16_202307071/16384/16463
ls -l pg_tblspc       → 16462 -> /tmp/dbm41/ts1
```

Cấu trúc đường dẫn: OID tablespace / thư mục theo version catalog / OID database / relfilenode.

Ràng buộc cần nhớ [S9]:

- Tablespace **không tự đứng được**: metadata nằm ở data directory chính; không gắn sang cluster khác, không backup riêng.
- Mất một tablespace có thể làm cả cluster không đọc được hoặc không khởi động.
- Không đặt trên RAM disk hay ổ tạm.
- `temp_tablespaces` chuyển bảng tạm và file tạm sang chỗ khác.

Chuyển bảng giữa tablespace (`ALTER TABLE ... SET TABLESPACE`) chép cả file dưới khoá `ACCESS EXCLUSIVE`. [S13]

---

## 6. Những vấn đề hóc búa

### 6.1 "Đã đổi cấu hình" nhưng không có gì thay đổi

**Hiện tượng.** Chỉnh `shared_buffers`, reload, số liệu không đổi; hoặc chỉnh `work_mem` trong file mà ứng dụng vẫn thấy giá trị cũ.

**Cơ chế.** Một trong ba: context `postmaster` (chờ restart); có nguồn đè (`auto.conf`, role, database, `SET` do driver hay pool gửi); session cũ chưa đọc lại mặc định của role.

**Hệ thống cung cấp gì, giới hạn.** `pg_settings` cho `source`, `sourcefile`, `pending_restart`; nhưng nó chỉ phản ánh **session đang hỏi**. Muốn biết role khác đặt gì, đọc `pg_db_role_setting`.

**Phát hiện.**

```sql
SELECT name, setting, source, pending_restart FROM pg_settings
WHERE source NOT IN ('default','override') ORDER BY source, name;
SELECT d.datname, s.setrole::regrole, s.setconfig
FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase;
SELECT * FROM pg_file_settings WHERE error IS NOT NULL;
```

(`setdatabase = 0` nghĩa là mọi database, hiện ra `datname` trống; `setrole = 0` nghĩa là mọi role, hiện `-`.)

**Xử lý.** Chọn **một** nơi làm nguồn chuẩn (file do công cụ quản lý, hoặc `ALTER SYSTEM`, không cả hai); trên 17+ có thể đặt `allow_alter_system = off` [S2]; đưa bước "kiểm tra `pending_restart`" vào runbook.

### 6.2 Một backend chết, mọi kết nối đứt

**Hiện tượng.** Ứng dụng đồng loạt nhận lỗi mất kết nối trong vài giây; log có `terminated by signal 9: Killed`.

**Cơ chế.** Process chết đột ngột có thể đang giữa chừng sửa shared memory (buffer, bảng khoá). Postmaster không xác minh được, nên kết thúc mọi process, khởi tạo lại shared memory và chạy crash recovery từ checkpoint gần nhất.

**Lab.** `kill -9` một backend đang `pg_sleep`. Session **khác** nhận:

```text
WARNING:  terminating connection because of crash of another server process
server closed the connection unexpectedly
```

Log server:

```text
server process (PID 6507) was terminated by signal 9: Killed
terminating any other active server processes
all server processes terminated; reinitializing
database system was not properly shut down; automatic recovery in progress
redo done ... elapsed: 0.00 s
database system is ready to accept connections
```

**Giới hạn.** `restart_after_crash` (mặc định `on`) chỉ quyết định có tự dậy không [S8]; thời gian recovery phụ thuộc lượng WAL từ checkpoint cuối. Cache mất sạch nên hiệu năng còn thấp một lúc sau đó.

**Phát hiện.** `dmesg`/journal của kernel có dòng OOM; log PostgreSQL có `signal 9`; `pg_postmaster_start_time()` **không đổi** trong trường hợp này vì postmaster vẫn sống (đã kiểm trong lab), nên đừng dựa vào nó để phát hiện.

**Xử lý.** Không bao giờ `kill -9` backend; dùng `pg_cancel_backend` rồi `pg_terminate_backend`. Giảm trần bộ nhớ (mục 6.3), cân nhắc strict overcommit, bảo vệ postmaster. Ứng dụng phải retry được giao dịch.

### 6.3 Không có trần bộ nhớ tổng

**Cơ chế.** Không tham số nào giới hạn tổng bộ nhớ của mọi backend. `work_mem` là trần theo node; số node do plan quyết định, và plan đổi khi thống kê đổi. Một lần đổi plan từ 1 hash join sang 5 hash join có thể nhân 5 nhu cầu.

**Giảm thiểu.** Để `work_mem` toàn cục thấp; nâng theo role báo cáo (`ALTER ROLE report SET work_mem='256MB'`) và giới hạn số kết nối của role đó (`CONNECTION LIMIT`); đặt pooler để số process hoạt động gần số core; dùng `log_temp_files` để biết truy vấn nào thật sự thiếu.

**Phát hiện.** `pg_log_backend_memory_contexts(pid)` ghi cây memory context của một backend vào log [S14]; ở OS xem `Private_Dirty` trong `/proc/<pid>/smaps_rollup` (RSS tính cả shared buffers đã chạm nên dễ gây hiểu nhầm). [S15]

### 6.4 Huge page và tham số `postmaster` làm server không lên

**Hiện tượng.** Sau cửa sổ bảo trì, server không khởi động.

**Cơ chế.** `ALTER SYSTEM` chấp nhận giá trị hợp lệ về cú pháp; việc kernel có cấp được hay không chỉ biết lúc khởi động. Huge page còn có thể không đặt đủ do phân mảnh. [S6]

**Xử lý.** Chạy `postgres -C shared_memory_size_in_huge_pages` trước; giữ `try` trừ khi muốn **cố ý** fail; kiểm tra `huge_pages_status` (17+) [S2]; runbook phải ghi cách sửa `postgresql.auto.conf` khi server không lên. Cluster HA nên đổi ở standby trước.

### 6.5 Tablespace làm backup và khôi phục phức tạp

**Hiện tượng.** Restore base backup sang máy khác thì ghi đè nhầm đường dẫn hoặc thất bại.

**Cơ chế.** Symlink trong `pg_tblspc` mang đường dẫn **tuyệt đối**; standby và máy restore phải có đường dẫn tương ứng, hoặc ánh xạ bằng `--tablespace-mapping` của `pg_basebackup`. [S16] Snapshot volume phải bao gồm **mọi** tablespace và WAL một cách nhất quán.

**Xử lý.** Nếu không có nhu cầu rõ (khác loại ổ, khác dung lượng) thì đừng dùng; LVM hay volume lớn hơn thường đơn giản hơn. Nếu dùng, kiểm thử restore gồm cả tablespace (REL-PG-23).

### 6.6 Benchmark cấu hình cho kết quả sai

**Cơ chế.** Page cache làm lần chạy sau nhanh hơn lần đầu; checkpoint và autovacuum chen ngẫu nhiên; bộ dữ liệu nhỏ hơn `shared_buffers` che mọi khác biệt về I/O.

**Cách làm.** Đổi **một** tham số mỗi lần; dữ liệu lớn hơn RAM nếu muốn đo I/O; chạy đủ dài qua vài checkpoint; so phân vị độ trễ chứ không chỉ trung bình. Bảng ở mục 3 là ví dụ: một lần đo cho kết quả ngược trực giác.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16 (gói Ubuntu 24.04), 2 vCPU, instance riêng. **Không** đổi tham số kernel nào.

```sql
-- thứ tự ưu tiên
ALTER SYSTEM SET work_mem='8MB'; SELECT pg_reload_conf();
CREATE ROLE app LOGIN;
ALTER DATABASE lab SET work_mem='16MB';
ALTER ROLE app SET work_mem='32MB';
ALTER ROLE app IN DATABASE lab SET work_mem='64MB';
\c lab app
SELECT setting, source FROM pg_settings WHERE name='work_mem';

-- pending_restart
ALTER SYSTEM SET shared_buffers='256MB'; SELECT pg_reload_conf();
SELECT name, setting, pending_restart FROM pg_settings WHERE name='shared_buffers';

-- tablespace và spill
CREATE TABLESPACE ts1 LOCATION '/duong/dan/rong';   -- thư mục thuộc user postgres
CREATE TABLE big(a int, b text) TABLESPACE ts1;
INSERT INTO big SELECT g, md5(g::text) FROM generate_series(1,500000) g; ANALYZE big;
SET max_parallel_workers_per_gather=0; SET work_mem='4MB';
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT * FROM big ORDER BY b;
SET temp_file_limit='1MB'; SELECT * FROM big ORDER BY b OFFSET 499999;
```

Phần `huge_pages = on` và `kill -9` **chỉ chạy trên instance vứt đi**.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`work_mem` là bộ nhớ của mỗi kết nối"
> Là của mỗi thao tác sort/hash trong mỗi process. [S5]

> [!question]- "`effective_cache_size` cấp thêm cache"
> Nó chỉ là số planner dùng để ước lượng chi phí.

> [!question]- "shared_buffers càng to càng tốt"
> Page cache của OS vẫn làm việc; tài liệu cho rằng quá 40% RAM hiếm khi hơn. [S5]

> [!question]- "Reload trả `t` là đã áp dụng"
> Chỉ là tín hiệu đã gửi. Xem `pg_settings` và `pg_file_settings`.

> [!question]- "Tablespace giống filegroup, backup riêng được"
> Không; nó không gắn hay backup độc lập được. [S9]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. `ALTER ROLE app SET work_mem='32MB'` nhưng ứng dụng vẫn thấy 4MB. Nêu hai nguyên nhân.
> Kết nối trong pool mở trước lệnh; hoặc ứng dụng đăng nhập bằng role khác rồi `SET ROLE` (mặc định của role chỉ áp dụng cho role đăng nhập; `SET ROLE` không nạp chúng). [S17]

> [!question]- Câu 2. 200 kết nối, `work_mem=64MB`, mỗi truy vấn một sort. Trần cho sort là bao nhiêu?
> 200 × 64MB = 12,8GB, chưa kể parallel worker và hash.

> [!question]- Câu 3. Vì sao đặt `oom_score_adj=-1000` cho postmaster mà không reset cho con là nguy hiểm?
> Backend thừa hưởng sự miễn trừ, kernel không giết được backend ngốn bộ nhớ và có thể giết thứ khác. [S6]

> [!question]- Câu 4. `synchronous_commit=off` và `fsync=off` khác nhau về hậu quả?
> Cái đầu mất vài giao dịch cuối; cái sau có thể hỏng cả cluster. [S7]

## 10. Checklist

- [ ] Một nguồn cấu hình chuẩn; không còn giá trị lạ trong `auto.conf` và `pg_db_role_setting`.
- [ ] Cảnh báo khi `pending_restart = true`.
- [ ] Đã tính trần bộ nhớ theo số process hoạt động.
- [ ] `temp_file_limit` và `log_temp_files` được đặt.
- [ ] Kernel: overcommit và `oom_score_adj` đã xem xét; huge page đặt đủ nếu dùng.
- [ ] `fsync` và `full_page_writes` đang `on`.
- [ ] Mọi tablespace nằm trong kế hoạch backup và restore.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Tham số mới ở 17, 18 | S2, S3 |
| Thứ tự ưu tiên, `ALTER SYSTEM`, `pg_file_settings` | S4 |
| Mặc định bộ nhớ, `temp_file_limit` | S5 |
| Huge page, overcommit, OOM, `RemoveIPC` | S6 |
| `checkpoint_flush_after`, `fsync`, `full_page_writes` | S7 |
| `data_sync_retry`, `restart_after_crash` | S8 |
| Tablespace | S9 |
| Đối chiếu lại: huge page/THP, tuỳ chọn kết nối, cgroup, khoá, memory context, smaps, mapping, `SET ROLE` | S10–S17 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/17/release-17.html
- **S3** — https://www.postgresql.org/docs/18/release-18.html
- **S4** — https://www.postgresql.org/docs/current/config-setting.html
- **S5** — https://www.postgresql.org/docs/current/runtime-config-resource.html
- **S6** — https://www.postgresql.org/docs/current/kernel-resources.html
- **S7** — https://www.postgresql.org/docs/current/runtime-config-wal.html
- **S8** — https://www.postgresql.org/docs/current/runtime-config-error-handling.html
- **S9** — https://www.postgresql.org/docs/current/manage-ag-tablespaces.html
- **S10** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/runtime.sgml (huge page, overcommit, OOM)
- **S11** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/config.sgml
- **S12** — https://raw.githubusercontent.com/torvalds/linux/v6.8/Documentation/admin-guide/cgroup-v2.rst
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/ref/alter_table.sgml
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/func.sgml
- **S15** — https://raw.githubusercontent.com/torvalds/linux/v6.8/Documentation/filesystems/proc.rst
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/ref/pg_basebackup.sgml
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/ref/set_role.sgml

> [!warning] Lưu ý trung thực
> Đã đối chiếu lại (2026-12-24); không còn đánh dấu chưa kiểm. Công thức trần bộ nhớ là ước lượng tính tay. Không đo lợi ích huge page, không tái hiện OOM thật (kể cả OOM theo cgroup).

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
