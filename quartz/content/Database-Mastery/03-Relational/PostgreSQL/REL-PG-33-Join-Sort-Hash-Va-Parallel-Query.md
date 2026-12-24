---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, postgresql, hash-join, merge-join, memoize, incremental-sort, parallel-query, work-mem, learning]
aliases: [PostgreSQL parallel query, Parallel Hash Join, nbatch originally, Memoize, Incremental Sort, parallel_workers]
---

# REL-PG-33 — Join, sort, hash và parallel query trong PostgreSQL

> **Bài này dành cho ai?** Bạn đã đọc [[Database-Mastery/00-Hub-Database-Mastery]] và biết ba thuật toán join, external sort, `work_mem` nói chung (bài L1-13 của series). Bài này đi vào phần **riêng của PostgreSQL**: hash join tự tăng batch rồi tự bỏ cuộc ra sao, Memoize và Incremental Sort giải bài toán gì, số worker được tính thế nào và vì sao thường không đạt như kế hoạch.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `Batches: 2048 (originally 32)` nói điều gì?
> 2. Vì sao hash join có thể dùng gấp nhiều lần `work_mem × hash_mem_multiplier`?
> 3. `Parallel Hash` khác gì một `Hash Join` nằm dưới `Gather`?
> 4. Bảng 243 MB được lên kế hoạch mấy worker, và con số đó từ đâu ra?
> 5. Vì sao một câu gọi hàm tự viết bỗng mất hết song song?
> 6. Memoize cứu được gì, và khi nào vô dụng?

> [!summary] TL;DR
> 1. Planner chọn phía build của hash join theo cả kích thước lẫn **độ lệch**; thống kê cũ làm nó chọn nhầm.
> 2. `nbatch` chỉ tăng gấp đôi khi còn tách được hàng; gặp khối khoá trùng thì ngừng và **vượt ngân sách**.
> 3. Parallel Hash dùng chung một bảng băm với ngân sách gộp; không có nó, mỗi tiến trình build lại toàn bộ.
> 4. Số worker dự kiến theo thang lũy thừa 3 của kích thước; số worker **thật** quyết định lúc chạy.
> 5. Hàm người dùng mặc định `PARALLEL UNSAFE`.
> 6. Memoize cache kết quả phía trong nested loop; Incremental Sort tận dụng thứ tự có sẵn.

---

## 0. Ẩn dụ: chia bài vào ngăn

Grace hash join giống chia một đống thư vào ngăn theo mã bưu chính để mỗi ngăn đủ nhỏ mà xử lý trên bàn. Ngăn đầy thì kê thêm ngăn. Nhưng nếu một nửa số thư gửi **cùng một địa chỉ**, kê bao nhiêu ngăn cũng không tách được chồng thư đó: hoặc bày cả lên bàn, hoặc bỏ cuộc.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên PostgreSQL **19.0** (máy ảo 2 vCPU). Mã nguồn trích từ `REL_19_STABLE`. Trên 19, `jit` mặc định đã tắt [REL19]; 19 cũng cho Memoize dùng cho anti join và hiện ước lượng của Memoize trong `EXPLAIN` [REL19].

---

## 1. Hash join bên trong

### 1.1 Chọn phía build

Planner băm phía mà nó cho là rẻ hơn khi tính cả kích thước lẫn mức dồn cục của khoá trong bucket. Lab: `b` 2 triệu hàng có **một nửa** mang `k = 1`, `pr` 4 triệu hàng khoá duy nhất. Planner đã băm `pr` (bảng **lớn hơn**) và dò bằng `b`, tránh đúng phía lệch:

```text
Hash Join   Hash Cond: (b.k = pr.k)
  -> Seq Scan on b
  -> Hash  Buckets: 262144  Batches: 32  Memory Usage: 6434kB
       -> Seq Scan on pr
```

### 1.2 Tăng batch và điểm bỏ cuộc

![[Database-Mastery/assets/dbm-rel-pg-33-hash-batch-khoa-lech.svg]]

Khi hash table trong lúc build vượt ngân sách, `ExecHashIncreaseNumBatches` gấp đôi `nbatch` và đẩy bớt hàng ra file tạm. Nếu một lần chia đẩy ra **không hàng nào hoặc tất cả**, nghĩa là các hàng còn lại cùng giá trị băm, nó đặt `growEnabled = false` và chấp nhận vượt trần [HASH]. Trước khi gấp đôi, PostgreSQL 19 còn so: nới ngân sách bảng băm có tốn ít bộ nhớ hơn là nhân đôi số batch (mỗi batch cần bộ đệm file) không; nếu có thì nới ngân sách [HASH].

Ngoài ra có **skew optimization**: một phần nhỏ ngân sách (2%) dành giữ trong RAM các hàng build khớp với giá trị phổ biến nhất của phía probe, chỉ bật khi các giá trị đó chiếm ít nhất 1% phía probe [HJH][HASH]. Nó tối ưu cho phía **probe** lệch, không cứu được phía build lệch.

### 1.3 Merge join, Materialize và mark/restore

Merge join với khoá trùng ở phía trong phải **quay lại** đọc lại nhóm trùng cho hàng ngoài kế tiếp. Nếu nguồn phía trong không quay lại rẻ được, planner chèn `Materialize`. Lab ép bỏ hash join trên cùng dữ liệu cho thấy đúng hình đó: `Sort` (external merge) hai phía, rồi `Materialize` với `Storage: Disk  Maximum Storage: 27336kB` trên phía `b`.

---

## 2. Memoize và Incremental Sort

**Memoize** đặt giữa nested loop và phía trong: cache kết quả theo khoá tra cứu. Lab: 20.000 hàng ngoài nhưng chỉ 100 giá trị `d`:

```text
Nested Loop  (actual rows=20000)
  -> Seq Scan on f
  -> Memoize  Cache Key: f.d
       Estimates: distinct keys=100 lookups=20130 hit percent=99.50%
       Hits: 19900  Misses: 100  Evictions: 0  Memory Usage: 11kB
       -> Index Scan using dim_pkey on dim  (loops=100)
```

20.000 lần dò còn 100. Lợi ích phụ thuộc tỉ lệ trúng, mà tỉ lệ trúng phụ thuộc ước lượng số khoá khác nhau; `n_distinct` sai (xem REL-PG-32) thì Memoize có thể được chọn rồi `Evictions` liên tục. Đó là số cần nhìn đầu tiên.

**Incremental Sort** dùng khi đầu vào đã sắp theo tiền tố của khoá sắp. Lab `ORDER BY c, id LIMIT 10` với index chỉ trên `c`:

```text
Limit
  -> Incremental Sort  Sort Key: c, id   Presorted Key: c
       Peak Memory: 25kB
       -> Index Scan using f_c_idx on f  (actual rows=201)
```

Chỉ 201 hàng được đọc trong 200.000: sort từng nhóm `c` rồi dừng. Một sort thường phải đọc hết trước khi trả hàng đầu tiên. Điểm yếu: nhóm tiền tố rất lớn (cột ít giá trị) thì lợi ích biến mất.

---

## 3. Parallel query

### 3.1 Bao nhiêu worker

![[Database-Mastery/assets/dbm-rel-pg-33-so-worker.svg]]

`compute_parallel_worker` [ALL]:
- Bảng có `parallel_workers` (storage parameter): dùng nó.
- Ngược lại: nhỏ hơn `min_parallel_table_scan_size` (8MB) thì 0; bắt đầu từ 1 worker, mỗi lần kích thước đạt **gấp 3** ngưỡng trước thì thêm 1.
- Cuối cùng cắt bởi `max_parallel_workers_per_gather`.
- Với index scan song song, tính thêm theo số trang index và lấy số nhỏ hơn.

Lab (`max_parallel_workers_per_gather = 16`, `parallel_setup_cost = parallel_tuple_cost = 0`):

| Bảng | Kích thước | Workers Planned |
|---|---|---|
| w1 | 8,5 MB | 1 |
| w2 | 27 MB | 2 |
| w3 | 81 MB | 3 |
| w4 | 243 MB | 4 |

Hệ quả: tăng `max_parallel_workers_per_gather` lên 16 **không** làm bảng 243 MB dùng 16 worker.

### 3.2 Khi nào không song song

Theo docs [PAR]: câu ghi dữ liệu hoặc khoá hàng (trừ phần `SELECT` của `CREATE TABLE AS`, `SELECT INTO`, materialized view); truy vấn có thể bị tạm dừng (cursor, vòng `FOR` của PL/pgSQL); có hàm `PARALLEL UNSAFE`, mà hàm người dùng **mặc định là unsafe**; nằm trong một truy vấn đang song song. Lúc chạy, plan song song vẫn có thể chỉ có leader làm nếu hết `max_worker_processes` hoặc `max_parallel_workers`, hoặc client dùng Execute với fetch count khác 0.

Điểm cuối đáng chú ý với Java: JDBC đọc theo lô (`setFetchSize`) dùng đúng cơ chế fetch count của giao thức, nên có thể biến plan song song thành chạy đơn tiến trình. ◇ Tôi chưa đối chiếu hành vi của pgJDBC; kiểm bằng `auto_explain` và `Workers Launched`.

---

## 4. Những vấn đề hóc búa

### 4.1 Thống kê cũ: băm nhầm phía lệch

**Hiện tượng.** Truy vấn từng chạy êm bỗng ngốn RAM, `Batches` tăng vọt.

**Lab** (19.0, `work_mem` 4MB, trần hash 8MB). Bảng `b2` được `ANALYZE` khi khoá còn đều, sau đó một nửa bị đổi thành `k = 1` và không `ANALYZE` lại:

```text
Hash  (cost rows=3000000)  (actual rows=2000000)
  Buckets: 262144  Batches: 2048 (originally 32)  Memory Usage: 35172kB
```

Đọc dòng này: planner dự tính 32 batch, executor phải gấp đôi nhiều lần tới 2048, rồi một khối 1 triệu hàng cùng khoá vẫn nằm trọn trong RAM, **35 MB** so với trần danh nghĩa 8 MB.

Sau `ANALYZE b2`, planner đổi phía build sang `pr`: `Batches: 32, Memory Usage: 6434kB`, thời gian từ 2,4 s xuống 1,7 s.

**Giới hạn.** Không có trần cứng cho bộ nhớ của một hash join. Với khoá trùng đủ lớn, đây là đường tới OOM.

**Phát hiện.** `(originally N)` và `Memory Usage` lớn hơn `work_mem × hash_mem_multiplier` trong `EXPLAIN ANALYZE` hoặc `auto_explain`; `temp_bytes` trong `pg_stat_database`.

**Xử lý.** `ANALYZE`; xử lý riêng khoá nóng (ví dụ `WHERE k <> 1` cộng một nhánh riêng); gom nhóm trước khi join.

### 4.2 Hash Join dưới Gather so với Parallel Hash

![[Database-Mastery/assets/dbm-rel-pg-33-parallel-hash.svg]]

**Hiện tượng.** Plan song song nhưng không nhanh hơn, CPU và bộ nhớ lại tăng.

**Nguyên nhân.** Nếu node là `Hash` (không phải `Parallel Hash`), mỗi tiến trình quét **toàn bộ** phía build và dựng bản sao riêng. `Parallel Hash` cho các tiến trình cùng dựng một bảng trong shared memory, với ngân sách bằng ngân sách một tiến trình nhân (số worker + 1) [HASH].

**Lab** (join 4 triệu × 2 triệu, 2 worker):

| Plan | Build đọc | Thời gian |
|---|---|---|
| Parallel Hash Join | 666.667 × 3 = 2 triệu | 1,88 s |
| Hash Join dưới Gather (`enable_parallel_hash = off`) | 2.000.000 × 3 = 6 triệu | 2,35 s |

**Phát hiện.** `loops=3` kèm `rows=2000000` ở node build nghĩa là làm ba lần cùng một việc.

**Thực tế.** Giữ `enable_parallel_hash` bật. Khi thấy bản sao, kiểm xem phía build có thể quét song song không (hàm unsafe, CTE, loại node không hỗ trợ).

### 4.3 Workers Launched: 0

**Hiện tượng.** Giờ cao điểm, truy vấn báo cáo chậm gấp nhiều lần giờ vắng.

**Nguyên nhân.** Worker là tài nguyên chung; plan được chọn **trước** khi biết có xin được không. Lab: đặt `max_parallel_workers = 0` rồi chạy plan 4 worker: `Workers Planned: 4, Workers Launched: 0`, leader quét cả 1,8 triệu hàng.

**Giới hạn.** Không xếp hàng chờ worker, không lập lại plan.

**Phát hiện.** So hai dòng Planned/Launched trong `auto_explain`. ◇ PostgreSQL 18+ có thêm bộ đếm worker dự kiến và thực tế trong `pg_stat_database`; tôi chưa đối chiếu release notes trong đợt này.

**Xử lý.** Tính ngân sách: `max_parallel_workers` ≈ số core dành cho song song, không để một truy vấn lấy hết; tách tải phân tích sang replica.

### 4.4 Song song không tự nhanh hơn

**Lab.** `count(*)` trên `w4` 243 MB, máy 2 vCPU, 5 lần mỗi cấu hình:

| `max_parallel_workers_per_gather` | Khoảng thời gian đo (ms) |
|---|---|
| 0 | 138 – 220 |
| 2 | 161 – 211 |
| 4 | 127 – 172 |

Ba khoảng chồng lên nhau gần hết: với 2 core, thêm tiến trình không thêm CPU, và lần chạy đầu trên cache lạnh từng mất 348 ms. **Đừng** đọc bảng này là "song song vô ích"; hãy đọc là "đo trên phần cứng của bạn, nhiều lần".

**Thực tế.** `parallel_setup_cost` và `parallel_tuple_cost` tồn tại để tránh song song cho truy vấn nhỏ; hạ chúng về 0 như trong lab chỉ để học.

### 4.5 Một hàm làm mất song song

**Hiện tượng.** Thêm một hàm định dạng vào `SELECT`, thời gian tăng nhiều lần.

**Lab.**

```sql
CREATE FUNCTION f_unsafe(int) RETURNS int LANGUAGE plpgsql AS 'begin return $1; end';
EXPLAIN (COSTS OFF) SELECT count(f_unsafe(g)) FROM w4;   -- Aggregate -> Seq Scan
ALTER FUNCTION f_unsafe(int) PARALLEL SAFE;
EXPLAIN (COSTS OFF) SELECT count(f_unsafe(g)) FROM w4;   -- Finalize Aggregate -> Gather (4) -> Partial
```

**Nguyên nhân.** Mặc định `PARALLEL UNSAFE` [PAR]: PostgreSQL không kiểm được hàm có ghi dữ liệu hay dùng trạng thái phiên không.

**Cảnh báo.** Gắn `SAFE` là lời **cam kết** của bạn. Khai sai (hàm ghi bảng, đổi GUC, dùng sequence, bảng tạm) sẽ gây lỗi lúc chạy hoặc kết quả sai. ◇

**Phát hiện.** `SELECT proname, proparallel FROM pg_proc WHERE pronamespace = 'public'::regnamespace;` (`u` unsafe, `r` restricted, `s` safe).

### 4.6 Khi planner chọn nhầm thuật toán

Công cụ chẩn đoán theo thứ tự: (1) so `rows` ước lượng và thật ở node thấp nhất; (2) sửa thống kê (REL-PG-32); (3) tạm tắt `enable_nestloop`/`enable_hashjoin` **trong phiên** để xem phương án kia chạy thế nào; (4) trên 19, `pg_plan_advice`. Đừng đặt `enable_* = off` toàn cục.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Hash join không bao giờ vượt `work_mem`"
> Lab 4.1: 35 MB với trần 8 MB.

> [!question]- "Planner luôn băm bảng nhỏ hơn"
> Lab 1.1: nó băm bảng lớn hơn để tránh khoá lệch.

> [!question]- "Tăng `max_parallel_workers_per_gather` là mọi bảng dùng nhiều worker hơn"
> Số worker còn bị giới hạn bởi kích thước bảng theo thang lũy thừa 3.

> [!question]- "Plan có `Gather` là đang chạy song song"
> Kiểm `Workers Launched`.

> [!question]- "`work_mem` của Parallel Hash chia cho các worker"
> Ngược lại: ngân sách được **cộng** lại cho bảng chung.

---

## 6. Phòng thí nghiệm (19.0)

```sql
CREATE TABLE b2(k int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO b2 SELECT g, repeat('x',40) FROM generate_series(1,2000000) g;
CREATE TABLE pr(k int, pad text);
INSERT INTO pr SELECT g, repeat('y',120) FROM generate_series(1,4000000) g;
ANALYZE b2, pr;
UPDATE b2 SET k=1 WHERE k%2=0;
SET max_parallel_workers_per_gather=0; SET work_mem='4MB';
EXPLAIN (ANALYZE) SELECT count(*) FROM pr JOIN b2 USING(k);   -- (originally 32)
ANALYZE b2;
EXPLAIN (ANALYZE) SELECT count(*) FROM pr JOIN b2 USING(k);   -- đổi phía build
SET max_parallel_workers_per_gather=4; SET max_parallel_workers=0;
EXPLAIN (ANALYZE) SELECT count(*) FROM pr;                    -- Launched: 0
```

Tự làm thêm: đổi `parallel_workers` của một bảng (`ALTER TABLE pr SET (parallel_workers=6)`) và xem Planned.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. `Batches: 8 (originally 1)` và `Memory Usage` xấp xỉ trần. Vấn đề là gì?
> Planner đánh giá thấp phía build (ước lượng sai), nhưng khoá còn tách được nên tăng batch có tác dụng. Sửa thống kê.

> [!question]- Câu 2. Bảng 30 MB, `max_parallel_workers_per_gather = 8`. Planned?
> 2 (30 MB ≥ 24 MB, nhỏ hơn 72 MB), giả sử plan song song được chọn.

> [!question]- Câu 3. Vì sao `UPDATE … WHERE` quét bảng lớn không song song?
> Câu ghi dữ liệu không được lập plan song song (trừ các ngoại lệ tạo bảng và materialized view).

> [!question]- Câu 4. Memoize báo `Hits: 0, Misses: 100000, Evictions: lớn`. Ý nghĩa?
> Khoá gần như không lặp: cache chỉ tốn chi phí. Ước lượng số khoá khác nhau đã sai.

> [!question]- Câu 5. 2 worker, `work_mem=64MB`, `hash_mem_multiplier=2`. Trần của một Parallel Hash?
> 128 MB × 3 = 384 MB cho bảng chung.

---

## 8. Checklist

- [ ] Bật `auto_explain` với ngưỡng thời gian; tìm `originally` và `Workers Launched`.
- [ ] Tính trần bộ nhớ theo số node hash/sort × tiến trình × phiên đồng thời.
- [ ] Hàm gọi trong truy vấn lớn đã khai `PARALLEL` đúng.
- [ ] `max_parallel_workers` phù hợp số core; biết truy vấn nào được hưởng.
- [ ] Join trên khoá lệch đã được xem về logic.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Ngừng tăng batch, nới ngân sách thay vì tăng batch, ngân sách gộp của Parallel Hash | HASH |
| Hằng số skew 2% và 1% | HJH, HASH |
| Công thức số worker | ALL |
| Điều kiện không song song | PAR |
| Thay đổi 19 (JIT, Memoize) | REL19 |
| Mọi plan và số đo | Lab của tôi trên 19.0, 2026-12-24 |

- **HASH** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/executor/nodeHash.c
- **HJH** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/executor/hashjoin.h
- **ALL** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/optimizer/path/allpaths.c
- **PAR** — https://www.postgresql.org/docs/19/when-can-parallel-query-be-used.html
- **REL19** — https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) Các điểm ◇: hành vi fetch size của pgJDBC, bộ đếm worker trong `pg_stat_database`, hậu quả khai sai `PARALLEL SAFE`. (2) Cách planner cân nhắc độ lệch khi chọn phía build được tôi suy từ plan quan sát và hiểu biết chung về ước lượng bucket, không đọc `costsize.c`. (3) Thời gian đo trên máy ảo 2 vCPU, phần lớn một lần chạy.
