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
> 1. `Batches: 1048576 (originally 32)` nói điều gì?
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
> **Server và gói của lab.** PostgreSQL **16.16**, gói `16.16-0ubuntu0.24.04.1` từ kho Ubuntu 24.04 (noble-updates/security), máy ảo 2 vCPU, chạy lại ngày 2026-12-24. Kho PGDG `apt.postgresql.org` bị chính sách mạng của môi trường lab từ chối (HTTP 403), nên **không có lab nào chạy trên PostgreSQL 19**; hành vi chỉ có ở 19 được ghi rõ "chưa chạy" và dẫn tài liệu chính thức. Mã nguồn đối chiếu từ `REL_16_STABLE` (trừ chỗ ghi rõ 19). `jit` được tắt trong lab (mặc định của 16 là bật [QRY]). Ở 19, `jit` mặc định tắt, Memoize dùng được cho anti join và `EXPLAIN` hiện ước lượng của Memoize [REL19] (chưa chạy).
>
> **Quy ước nguồn.** `[MÃ]` trỏ tới danh mục nguồn cuối bài (URL đã mở khi soạn lại); `[LAB]` là số đo, plan, log của lab trong bài; đoạn **Hiện tượng** là kịch bản minh hoạ; ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn. Các phần tóm tắt, hỏi đáp và checklist nhắc lại nội dung đã dẫn nguồn ở thân bài.

---

## 1. Hash join bên trong

### 1.1 Chọn phía build

Planner băm phía mà nó cho là rẻ hơn khi tính cả kích thước lẫn mức dồn cục của khoá trong bucket (`final_cost_hashjoin` ước lượng cỡ bucket và tần suất giá trị phổ biến nhất của từng phía) [COST]. Lab: `b` 2 triệu hàng có **một nửa** mang `k = 1`, `pr` 4 triệu hàng khoá duy nhất. Planner đã băm `pr` (bảng **lớn hơn**) và dò bằng `b`, tránh đúng phía lệch:

```text
Hash Join   Hash Cond: (b.k = pr.k)
  -> Seq Scan on b
  -> Hash  Buckets: 262144  Batches: 32  Memory Usage: 6434kB
       -> Seq Scan on pr
```

### 1.2 Tăng batch và điểm bỏ cuộc

![[Database-Mastery/assets/dbm-rel-pg-33-hash-batch-khoa-lech.svg]]

Khi hash table trong lúc build vượt ngân sách, `ExecHashIncreaseNumBatches` gấp đôi `nbatch` và đẩy bớt hàng ra file tạm. Nếu một lần chia đẩy ra **không hàng nào hoặc tất cả**, nghĩa là các hàng còn lại cùng giá trị băm, nó đặt `growEnabled = false` và chấp nhận vượt trần [HASH]. Mã nguồn **PostgreSQL 19** có thêm một bước trước khi gấp đôi: nếu nới ngân sách bảng băm tốn ít bộ nhớ hơn nhân đôi số batch (mỗi batch cần bộ đệm file) thì nới ngân sách [HASH19]. Bước này **không có** trong mã 16, và chưa được chạy ở bài này.

Ngoài ra có **skew optimization**: một phần nhỏ ngân sách (2%) dành giữ trong RAM các hàng build khớp với giá trị phổ biến nhất của phía probe, chỉ bật khi các giá trị đó chiếm ít nhất 1% phía probe [HJH][HASH]. Nó tối ưu cho phía **probe** lệch, không cứu được phía build lệch.

### 1.3 Merge join, Materialize và mark/restore

Merge join với khoá trùng ở phía trong phải **quay lại** đọc lại nhóm trùng cho hàng ngoài kế tiếp (mark/restore) [MJ]. Planner có thể chèn `Materialize` trên phía trong khi ước tính là rẻ hơn, khi nguồn không hỗ trợ mark/restore, hoặc khi `Sort` phía trong dự kiến tràn đĩa (để lượt merge cuối làm ngay trong lúc đọc) [COST]. Lab đặt `enable_hashjoin = off` trên cùng dữ liệu cho đúng hình đó [LAB]: `Merge Join`, `Sort` hai phía ở chế độ `external merge` (47.056 kB phía `pr`, 23.528 kB phía `b`), rồi `Materialize` trên phía `b`. (16 không in dung lượng của node `Materialize`; dòng `Storage:` cho node này có từ 18 [REL18].)

---

## 2. Memoize và Incremental Sort

**Memoize** đặt giữa nested loop và phía trong: cache kết quả theo khoá tra cứu. Lab: 20.000 hàng ngoài nhưng chỉ 100 giá trị `d`: [MEMO][LAB]

```text
Nested Loop  (actual rows=20000)
  -> Seq Scan on f
  -> Memoize  Cache Key: f.d   Cache Mode: logical
       Hits: 19900  Misses: 100  Evictions: 0  Overflows: 0  Memory Usage: 11kB
       -> Index Scan using dim_pkey on dim  (loops=100)
```

20.000 lần dò còn 100 [LAB]. Cache đầy thì Memoize đuổi mục ít dùng gần đây nhất, không tràn ra đĩa [MEMO]. Planner tính tỉ lệ trúng dự kiến từ ước lượng số khoá khác nhau (`cost_memoize_rescan`) [COST]; ◇ vì thế `n_distinct` sai (xem REL-PG-32) thì Memoize có thể được chọn rồi `Evictions` liên tục. Đó là số cần nhìn đầu tiên. Dòng `Estimates:` (số khoá dự kiến, tỉ lệ trúng) chỉ có từ 19 [REL19].

**Incremental Sort** dùng khi đầu vào đã sắp theo tiền tố của khoá sắp [INC]. Lab `ORDER BY c, id LIMIT 10` với index chỉ trên `c`:

```text
Limit
  -> Incremental Sort  Sort Key: c, id   Presorted Key: c
       Peak Memory: 25kB
       -> Index Scan using f_c_idx on f  (actual rows=201)
```

Chỉ 201 hàng được đọc trong 200.000: sort từng nhóm `c` rồi dừng. Một sort thường phải xử lý toàn bộ dữ liệu để xác định n hàng đầu [IDX]. Điểm yếu: nhóm tiền tố rất lớn thì lợi ích biến mất; khi cột tiền tố chỉ có một giá trị, cùng truy vấn đọc đủ 200.000 hàng qua `Incremental Sort` (18,9 ms so với 0,2 ms) [LAB].

---

## 3. Parallel query

### 3.1 Bao nhiêu worker

![[Database-Mastery/assets/dbm-rel-pg-33-so-worker.svg]]

`compute_parallel_worker` [ALL]:
- Bảng có `parallel_workers` (storage parameter): dùng nó.
- Ngược lại: nhỏ hơn `min_parallel_table_scan_size` (8MB) thì 0; bắt đầu từ 1 worker, mỗi lần kích thước đạt **gấp 3** ngưỡng trước thì thêm 1.
- Cuối cùng cắt bởi `max_parallel_workers_per_gather`.
- Với index scan song song, tính thêm theo số trang index và lấy số nhỏ hơn.

Lab (`max_parallel_workers_per_gather = 16`, `parallel_setup_cost = parallel_tuple_cost = 0`): [LAB]

| Bảng | Kích thước | Workers Planned |
|---|---|---|
| w1 | 8,5 MB | 1 |
| w2 | 27 MB | 2 |
| w3 | 81 MB | 3 |
| w4 | 243 MB | 4 |

Hệ quả: tăng `max_parallel_workers_per_gather` lên 16 **không** làm bảng 243 MB dùng 16 worker. [ALL][LAB]

### 3.2 Khi nào không song song

Theo docs của 16 [PAR]: câu ghi dữ liệu hoặc khoá hàng (trừ phần `SELECT` của `CREATE TABLE AS`, `SELECT INTO`, materialized view); truy vấn có thể bị tạm dừng (cursor, vòng `FOR` của PL/pgSQL); có hàm `PARALLEL UNSAFE`, mà hàm người dùng **mặc định là unsafe**; nằm trong một truy vấn đang song song. Lúc chạy, plan song song vẫn có thể chỉ có leader làm nếu hết `max_worker_processes` hoặc `max_parallel_workers`, hoặc client dùng Execute với fetch count khác 0.

Điểm cuối đáng chú ý với Java: JDBC đọc theo lô (`setFetchSize`) dùng đúng cơ chế fetch count của giao thức, nên có thể biến plan song song thành chạy đơn tiến trình. pgJDBC 42.7.2 dùng cursor kiểu này khi `fetchSize > 0` và `autoCommit = false` (kèm điều kiện ResultSet không scrollable, không holdable) [PGJ]. Lab 16.16: cùng câu truy vấn, `setFetchSize(10)` với autocommit bật cho `Workers Planned: 2, Launched: 2`; tắt autocommit thì `Launched: 0` [LAB].

---

## 4. Những vấn đề hóc búa

### 4.1 Thống kê cũ: băm nhầm phía lệch

**Hiện tượng** (kịch bản). Truy vấn từng chạy êm bỗng ngốn RAM, `Batches` tăng vọt.

**Lab** (16.16, `work_mem` 4MB, trần hash 8MB ở `hash_mem_multiplier` mặc định 2 [LAB]). Bảng `b2` được `ANALYZE` khi khoá còn đều, sau đó một nửa bị đổi thành `k = 1` và không `ANALYZE` lại:

```text
Hash  (cost rows=3000000)  (actual rows=2000000)
  Buckets: 262144 (originally 262144)  Batches: 1048576 (originally 32)  Memory Usage: 35157kB
```

Đọc dòng này: planner dự tính 32 batch, executor gấp đôi liên tiếp tới **1.048.576** batch. Mã 16 chỉ ngừng khi một lần chia không tách được hàng nào (hoặc đẩy đi tất cả) [HASH], nên chừng nào còn vài khoá khác đi cùng khối 1 triệu hàng `k = 1` thì nó còn gấp đôi; cuối cùng khối đó vẫn nằm trọn trong RAM, **35 MB** so với trần danh nghĩa 8 MB. Lần chạy đầu đọc và ghi 41.655 trang tạm (khoảng 325 MB). Dòng `Memory Usage` chỉ cộng tuple và mảng bucket [HASH], không kể bộ đệm `BLCKSZ` của file batch mà chính mã 19 gọi là chi phí bộ nhớ của việc tăng gấp đôi [HASH19]. Mã 19 có bước nới ngân sách thay cho gấp đôi [HASH19] nên con số dự kiến khác; chưa chạy.

Sau `ANALYZE b2`, planner đổi phía build sang `pr`: `Batches: 32, Memory Usage: 6434kB`, thời gian từ 1,76–1,86 s (3 lần) xuống 0,99–1,02 s (2 lần) [LAB].

**Giới hạn.** Không có trần cứng cho bộ nhớ của một hash join. ◇ Với khoá trùng đủ lớn, đây là đường tới OOM.

**Phát hiện.** `(originally N)` và `Memory Usage` lớn hơn `work_mem × hash_mem_multiplier` trong `EXPLAIN ANALYZE` hoặc `auto_explain`; `temp_bytes` trong `pg_stat_database`. [LAB] (◇ cách dò)

**Xử lý** (◇ khuyến nghị). `ANALYZE`; xử lý riêng khoá nóng (ví dụ `WHERE k <> 1` cộng một nhánh riêng); gom nhóm trước khi join.

### 4.2 Hash Join dưới Gather so với Parallel Hash

![[Database-Mastery/assets/dbm-rel-pg-33-parallel-hash.svg]]

**Hiện tượng** (kịch bản). Plan song song nhưng không nhanh hơn, CPU và bộ nhớ lại tăng.

**Nguyên nhân.** Nếu node là `Hash` (không phải `Parallel Hash`), mỗi tiến trình quét **toàn bộ** phía build và dựng bản sao riêng. `Parallel Hash` cho các tiến trình cùng dựng một bảng trong shared memory, với ngân sách bằng ngân sách một tiến trình nhân (số worker + 1) [HASH].

**Lab** (16.16, join 4 triệu × 2 triệu, 2 worker, 5 lần mỗi cấu hình): [LAB]

| Plan | Build đọc | Thời gian |
|---|---|---|
| Parallel Hash Join | 666.667 × 3 = 2 triệu | 0,94–0,99 s |
| Hash Join dưới Gather (`enable_parallel_hash = off`) | 2.000.000 × 3 = 6 triệu | 1,36–1,58 s |

**Phát hiện.** `loops=3` kèm `rows=2000000` ở node build nghĩa là làm ba lần cùng một việc. [LAB]

**Thực tế** (◇ khuyến nghị). Giữ `enable_parallel_hash` bật. Khi thấy bản sao, kiểm xem phía build có thể quét song song không (hàm unsafe, CTE, loại node không hỗ trợ).

### 4.3 Workers Launched: 0

**Hiện tượng** (kịch bản). Giờ cao điểm, truy vấn báo cáo chậm gấp nhiều lần giờ vắng.

**Nguyên nhân.** Worker là tài nguyên chung; plan được chọn **trước** khi biết có xin được không. Lab: đặt `max_parallel_workers = 0` rồi chạy plan 4 worker: `Workers Planned: 4, Workers Launched: 0`, leader quét cả 1,8 triệu hàng. [PAR][LAB]

**Giới hạn.** Thiếu worker thì plan vẫn chạy với số ít hơn, kể cả 0, và planner không đổi sang plan khác; docs cảnh báo hiệu năng khi đó có thể kém [PARH].

**Phát hiện.** So hai dòng Planned/Launched trong `auto_explain`. PostgreSQL 18 thêm `parallel_workers_to_launch` và `parallel_workers_launched` vào `pg_stat_database` [REL18]; server lab (16) không có.

**Xử lý** (◇ khuyến nghị). Tính ngân sách: `max_parallel_workers` ≈ số core dành cho song song, không để một truy vấn lấy hết; tách tải phân tích sang replica.

### 4.4 Song song nhanh hơn bao nhiêu: phải đo

**Lab** (16.16). `count(*)` trên `w4` 243 MB, máy 2 vCPU, cache nóng, `parallel_setup_cost = parallel_tuple_cost = 0`, 7 lần mỗi cấu hình: [LAB]

| `max_parallel_workers_per_gather` | Khoảng thời gian đo (ms) | Trung vị (ms) |
|---|---|---|
| 0 | 121 – 136 | 122 |
| 2 | 89 – 120 | 96 |
| 4 | 83 – 115 | 87 |

Lần đo này song song có lợi, nhưng chỉ khoảng 1,4 lần với 4 worker cộng leader: máy chỉ có 2 vCPU. Các khoảng của 2 và 4 worker chồng lên nhau, nên đừng đọc chênh lệch giữa chúng là chắc chắn. **Đo trên phần cứng của bạn, nhiều lần.** [LAB]

**Thực tế.** `parallel_setup_cost` (mặc định 1000) và `parallel_tuple_cost` (mặc định 0,1) là ước lượng chi phí khởi động worker và chuyển tuple [CFG], nên truy vấn nhỏ thường không đáng song song; hạ chúng về 0 như trong lab chỉ để học.

### 4.5 Một hàm làm mất song song

**Hiện tượng** (kịch bản). Thêm một hàm định dạng vào `SELECT`, thời gian tăng nhiều lần.

**Lab.**

```sql
CREATE FUNCTION f_unsafe(int) RETURNS int LANGUAGE plpgsql AS 'begin return $1; end';
EXPLAIN (COSTS OFF) SELECT count(f_unsafe(g)) FROM w4;   -- Aggregate -> Seq Scan
ALTER FUNCTION f_unsafe(int) PARALLEL SAFE;
EXPLAIN (COSTS OFF) SELECT count(f_unsafe(g)) FROM w4;   -- Finalize Aggregate -> Gather (4) -> Partial
```

**Nguyên nhân.** Mặc định `PARALLEL UNSAFE` [PAR]; planner không tự suy ra mức an toàn của hàm [SAFE].

**Cảnh báo.** Gắn `SAFE` là lời **cam kết** của bạn. Khai sai (hàm ghi database, đổi setting lâu dài, dùng sequence là `UNSAFE`; đụng bảng tạm là `RESTRICTED`) có thể gây lỗi hoặc kết quả sai [SAFE].

**Phát hiện.** `SELECT proname, proparallel FROM pg_proc WHERE pronamespace = 'public'::regnamespace;` (`u` unsafe, `r` restricted, `s` safe) [CAT].

### 4.6 Khi planner chọn nhầm thuật toán

Công cụ chẩn đoán theo thứ tự (◇ khuyến nghị): (1) so `rows` ước lượng và thật ở node thấp nhất; (2) sửa thống kê (REL-PG-32); (3) tạm tắt `enable_nestloop`/`enable_hashjoin` **trong phiên** để xem phương án kia chạy thế nào; (4) trên 19, `pg_plan_advice` [REL19] (chưa chạy). Đừng đặt `enable_* = off` toàn cục.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Hash join không bao giờ vượt `work_mem`"
> Lab 4.1: 35 MB với trần 8 MB [LAB].

> [!question]- "Planner luôn băm bảng nhỏ hơn"
> Lab 1.1: nó băm bảng lớn hơn để tránh khoá lệch.

> [!question]- "Tăng `max_parallel_workers_per_gather` là mọi bảng dùng nhiều worker hơn"
> Số worker còn bị giới hạn bởi kích thước bảng theo thang lũy thừa 3.

> [!question]- "Plan có `Gather` là đang chạy song song"
> Kiểm `Workers Launched`.

> [!question]- "`work_mem` của Parallel Hash chia cho các worker"
> Ngược lại: ngân sách được **cộng** lại cho bảng chung.

---

## 6. Phòng thí nghiệm (16.16)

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

Tự làm thêm: đổi `parallel_workers` của một bảng (`ALTER TABLE pr SET (parallel_workers=6)`) và xem Planned: trên 16.16, bảng 100.000 hàng đặt `parallel_workers=6` cho `Workers Planned: 6` khi trần là 16 [LAB].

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
| Ngừng tăng batch, ngân sách gộp của Parallel Hash | HASH |
| Nới ngân sách thay vì tăng batch (chỉ mã 19) | HASH19 |
| Mark/restore của merge join | MJ |
| Ước lượng bucket khi chọn phía build, tỉ lệ trúng Memoize | COST |
| Sort phải xử lý hết trước `LIMIT` | IDX |
| Chạy với ít worker hơn; chi phí song song; `proparallel` | PARH, CFG, CAT |
| `fetchSize` của pgJDBC | PGJ |
| Khi nào chèn `Materialize` | COST |
| Memoize: LRU, không tràn đĩa | MEMO |
| Incremental sort | INC |
| Gắn nhãn an toàn song song | SAFE |
| Hằng số skew 2% và 1% | HJH, HASH |
| Công thức số worker | ALL |
| Điều kiện không song song | PAR |
| Thay đổi 19 (JIT, Memoize) | REL19 |
| Bộ nhớ của `Materialize` trong `EXPLAIN` từ 18 | REL18 |
| Mặc định `jit` của 16 | QRY |
| Mọi plan và số đo | LAB: lab của tôi trên PostgreSQL 16.16 (gói Ubuntu), 2026-12-24, không có URL |

- **IDX** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/indices.sgml
- **PARH** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/parallel.sgml (How Parallel Query Works)
- **CFG** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/config.sgml
- **CAT** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/catalogs.sgml (`pg_proc.proparallel`)
- **PGJ** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.2/pgjdbc/src/main/java/org/postgresql/jdbc/PgStatement.java
- **HASH** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeHash.c
- **HASH19** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/executor/nodeHash.c
- **MJ** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeMergejoin.c
- **COST** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/optimizer/path/costsize.c
- **MEMO** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeMemoize.c
- **INC** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeIncrementalSort.c
- **HJH** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/executor/hashjoin.h
- **ALL** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/optimizer/path/allpaths.c
- **PAR** — https://www.postgresql.org/docs/16/when-can-parallel-query-be-used.html
- **SAFE** — https://www.postgresql.org/docs/16/parallel-safety.html
- **REL19** — https://www.postgresql.org/docs/19/release-19.html
- **REL18** — https://www.postgresql.org/docs/release/18.0/
- **QRY** — https://www.postgresql.org/docs/16/runtime-config-query.html

> Lưu ý trung thực: (1) Mọi điểm ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn, chủ yếu là khuyến nghị và suy luận. (2) Lý do planner băm phía nào trong lab 1.1 được suy từ plan quan sát và cách tính chi phí trong `costsize.c`, không dùng debugger. (3) Không có lab nào chạy trên PostgreSQL 19. (4) Thời gian đo trên máy ảo 2 vCPU; chỗ không ghi số lần thì là một lần chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao|REL-PG-32 Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao|REL-PG-32 Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
