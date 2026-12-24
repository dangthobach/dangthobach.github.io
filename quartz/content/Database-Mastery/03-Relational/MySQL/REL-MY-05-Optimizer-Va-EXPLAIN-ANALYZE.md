---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, mysql, innodb, optimizer, explain-analyze, histogram, optimizer-trace, hints, performance]
aliases: [MySQL optimizer, MySQL EXPLAIN ANALYZE, optimizer trace, MySQL histogram, index dive, eq_range_index_dive_limit]
---

# REL-MY-05 — Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace

> **Bài này dành cho ai?** Bạn đã đọc được một plan và muốn trả lời câu khó hơn: con số `rows` kia **tính ra từ đâu**, optimizer đã cân những phương án nào, và vì sao nó loại đúng phương án bạn muốn.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL. Cách đọc cây plan cơ bản và thuật toán join đã có ở [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan]]; bài này đi vào phần bên trong riêng của MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. MySQL có mấy nguồn ước lượng số hàng, và khi nào dùng nguồn nào?
> 2. Vì sao thêm **một** giá trị vào danh sách `IN` có thể làm plan lật?
> 3. Histogram giúp gì khi nó không làm câu lệnh đọc ít hàng hơn?
> 4. Vì sao `ORDER BY ... LIMIT 10` có lúc quét gần hết bảng?
> 5. Đọc optimizer trace ở mục nào để biết plan bị đổi ở bước cuối?
> 6. Hint viết sai thì chuyện gì xảy ra?

> [!summary] TL;DR (7 dòng)
> 1. Optimizer là cost-based: ước lượng `rows`, `filtered`, nhân với hằng số chi phí, chọn thứ tự join và access path.
> 2. Nguồn ước lượng: **index dive** (đọc B-tree thật), **thống kê index** (lấy mẫu), **histogram** (cột), **hằng số heuristic**.
> 3. `IN` từ 200 giá trị trở lên (mặc định) chuyển từ dive sang thống kê; dữ liệu lệch thì ước lượng lệch hàng chục lần.
> 4. Histogram chủ yếu sửa `filtered`, tức sửa **thứ tự join**, không tạo ra đường truy cập mới.
> 5. `ORDER BY ... LIMIT` đặt cược rằng hàng khớp rải đều theo thứ tự sort.
> 6. `EXPLAIN ANALYZE` cho biết *sai ở đâu*; optimizer trace cho biết *vì sao chọn*.
> 7. Hint tên sai chỉ sinh warning, câu lệnh vẫn chạy.

---

## 0. Ẩn dụ: lập tuyến giao hàng

Người điều phối không đi thử mọi tuyến. Anh ta ước lượng quãng đường và lượng hàng ở mỗi điểm, từ vài nguồn: gọi điện hỏi trực tiếp (index dive: đúng nhưng tốn công), sổ thống kê cũ (index statistics), bảng phân bố theo khu vực (histogram), hoặc đoán theo kinh nghiệm (heuristic). Bản đồ tuyến đúng tới đâu phụ thuộc con số đầu vào.

## 1. Phiên bản và môi trường lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Bản đang được hỗ trợ: **8.4 LTS** (8.4.13) và **9.7 LTS** (9.7.4), cùng nhánh Innovation **26.10**. [S1][S2] 8.0 đã hết extended support ngày 30/04/2026. [S2]
> **Lab của bài chạy trên 8.0.46** (gói Ubuntu 24.04), nên không có hypergraph optimizer, không có histogram `AUTO UPDATE`.

Hai điểm mới đáng biết so với lab:

- 9.7.0 đưa **hypergraph optimizer** vào Community Edition, bật bằng `optimizer_switch='hypergraph_optimizer=on'` hoặc hint `SET_VAR` cho từng câu. [S3] Nó là một bộ tìm join order khác; mọi kết quả chọn plan trong bài là của optimizer cũ.
- 26.10.0 thêm vào optimizer trace đối tượng `test_if_cheaper_ordering` (cách đánh giá index cho `ORDER BY`), và `EXPLAIN` dạng iterator báo partition được chọn. [S4]

Dữ liệu lab: `customers` 100 000 (90% `country='VN'`); `orders` 1 000 000 đơn, index `customer_id`, `status`, `created_at`; khách 1..10 mỗi khách 20 000 đơn, còn lại khoảng 10 đơn mỗi khách; cột `channel` không index, `'partner'` chiếm 0,5%. Buffer pool 1 GB nên dữ liệu nằm trọn trong RAM.

---

## 2. Từ câu SQL tới iterator

Đường đi: parse → resolve → **biến đổi logic** (merge derived table/view, đổi `IN`/`EXISTS` thành semijoin, đẩy điều kiện) → **ước lượng** cho từng bảng → **tìm join order** cùng access path → tinh chỉnh (ICP, chọn lại index cho `ORDER BY`) → cây iterator để thực thi.

![[Database-Mastery/assets/dbm-rel-my-05-nguon-uoc-luong.svg]]

Với mỗi bảng ở một vị trí trong thứ tự join, optimizer giữ hai con số:

- `rows`: số hàng access path đó phải đọc cho **mỗi** tổ hợp hàng phía trước;
- `filtered`: tỷ lệ phần trăm còn lại sau các điều kiện mà access path chưa dùng tới. Số hàng đẩy sang bảng sau là `rows × filtered`. [S5]

Điều kiện chỉ được tính vào `filtered` nếu nó thuộc bảng hiện tại, phụ thuộc hằng số hoặc bảng đứng trước, và chưa được access method dùng. [S5] Cờ `condition_fanout_filter` (mặc định bật) điều khiển toàn bộ phần này. [S5]

### 2.1 Tìm join order

Số thứ tự join là giai thừa theo số bảng, nên MySQL tìm kiểu tham lam: `optimizer_search_depth` quyết định nhìn trước bao xa với mỗi plan dở dang (0 là tự chọn), `optimizer_prune_level = 1` (mặc định) bỏ sớm các nhánh dựa trên số hàng ước lượng. [S6] Lab đọc được giá trị `optimizer_search_depth = 62`. Với câu join rất nhiều bảng, thời gian **lập** plan có thể đáng kể; hạ search depth đổi chất lượng plan lấy thời gian lập. [S6]

Hệ quả của cắt tỉa dựa trên ước lượng: ước lượng sai không chỉ làm chọn nhầm ở bước so sánh cuối, nó có thể khiến phương án đúng **không bao giờ được xét**.

---

## 3. Thống kê InnoDB: mẫu 20 page

Thống kê persistent bật mặc định, lưu ở `mysql.innodb_table_stats` và `mysql.innodb_index_stats`, lấy mẫu `innodb_stats_persistent_sample_pages = 20` page mỗi index, tự tính lại ở nền khi hơn 10% hàng thay đổi. [S7] Việc tính lại là bất đồng bộ nên có thể trễ vài giây; `ANALYZE TABLE` tính ngay. [S7]

Đại lượng quan trọng nhất là `n_diff_pfxNN`: số giá trị phân biệt của N cột đầu trong index. Từ đó suy ra **records per key** = `n_rows / n_diff`, dùng cho join kiểu `ref` (khi giá trị chưa biết lúc lập plan).

**Đo** (đã chạy): số `customer_id` phân biệt thật là 80 002.

| `sample_pages` | `n_diff_pfx01` của `idx_customer` qua các lần `ANALYZE` |
|---|---|
| 20 (mặc định) | 80 080, 81 244, 80 163 |
| 200 | 79 609, 79 639 |
| 2000 (quét gần như cả index) | 80 002 |

Ở cột này sai số nhỏ. Nhưng với `idx_status`, cột có **3** giá trị trong đó `'NEW'` chỉ 1 000 hàng, thống kê ghi `n_diff_pfx01 = 2` (`sample_size = 4`): lấy mẫu dễ bỏ sót giá trị hiếm. Giá trị hiếm lại thường là thứ ta hay truy vấn.

Hai điều vận hành rút ra từ tài liệu [S7]:

- Thống kê là **cục bộ từng server**: việc tự tính lại không được replicate, nên source và replica có thể chọn plan khác nhau; `ANALYZE TABLE` thì được replicate.
- Có thể đặt `STATS_SAMPLE_PAGES`, `STATS_AUTO_RECALC` cho từng bảng.

So với PostgreSQL: PostgreSQL giữ thống kê theo **cột** (MCV, histogram, n_distinct) do autovacuum cập nhật. MySQL mặc định chỉ có thống kê theo **index**; thống kê theo cột (histogram) phải tự tạo.

---

## 4. Index dive và điểm chuyển 200

Khi điều kiện so một cột index với **hằng số**, range optimizer không cần đoán: nó "lặn" xuống B-tree ở hai đầu mỗi khoảng và ước lượng số record nằm giữa. Dive đọc dữ liệu **hiện tại**, nên không phụ thuộc thống kê cũ.

Mỗi khoảng tốn một cặp lần dò, nên với `IN` dài, MySQL bỏ dive khi số khoảng bằng đạt `eq_range_index_dive_limit` (0 là luôn dive; để cho phép dive tới N khoảng thì đặt N+1) và dùng records per key. [S8] Mặc định là **200** từ 5.7 (5.6 là 10). [S9]

![[Database-Mastery/assets/dbm-rel-my-05-dive-limit.svg]]

**Đo** (đã chạy):

```sql
SELECT sum(total) FROM orders WHERE customer_id IN (1, 2, ..., 199);  -- rồi thêm 200
```

| Số giá trị | Ước lượng | Plan | Thời gian |
|---|---|---|---|
| 199 | khoảng 355 000 (`filtered` 35,88% của 990 420) | Table scan | 189 ms |
| 200 | **2 400** (= 200 × khoảng 12) | Index range scan + ICP | **412 ms** |

Số hàng khớp thật khoảng 201 500. Thống kê trung bình "12 đơn mỗi khách" không biết gì về 10 khách nóng, nên ước lượng thấp 84 lần. Để ý thêm: dive cũng không chính xác (355 000 so với 201 500), nhưng đủ đúng để chọn plan tốt hơn.

Điều này giải thích kiểu sự cố "batch 100 ID thì nhanh, batch 500 ID thì chậm" dù dùng cùng index.

Một ngoại lệ: khi câu lệnh một bảng có `FORCE INDEX` đúng một index non-unique (không `FULLTEXT`), không subquery, không `DISTINCT`/`GROUP BY`/`ORDER BY`, MySQL **bỏ qua dive** vì dive không còn gì để quyết định; trace ghi `skipped_due_to_force_index`. [S8]

Một giới hạn khác nằm cạnh đó: `range_optimizer_max_mem_size` (lab: 8 MB). Vượt ngưỡng thì range access bị **bỏ hẳn**, câu lệnh nhận warning 3170 và có thể quét cả bảng; tài liệu ước tính khoảng 230 byte mỗi vị từ nối bằng `OR`, và `a IN (M) AND b IN (N)` sinh M × N tổ hợp. [S8]

---

## 5. Histogram

Histogram là thống kê **theo cột**, chỉ được tạo khi bạn yêu cầu:

```sql
ANALYZE TABLE orders UPDATE HISTOGRAM ON channel WITH 100 BUCKETS;   -- 1..1024, mặc định 100
ANALYZE TABLE orders DROP HISTOGRAM ON channel;
```

- **singleton** khi số giá trị phân biệt không vượt số bucket (mỗi bucket một giá trị); **equi-height** khi vượt. [S10]
- Bộ nhớ dựng bị chặn bởi `histogram_generation_max_mem_size` (lab: 20 000 000 byte); không đủ thì lấy mẫu theo page, tỷ lệ ghi ở `sampling-rate`. [S11]
- Không tạo được cho cột `JSON`, geometry, cột đã có index unique một cột, bảng mã hoá hay tạm. [S11]
- 8.4 cho chọn `AUTO UPDATE` (cập nhật cùng `ANALYZE TABLE` và cùng lần tính lại thống kê nền) hoặc `MANUAL UPDATE`; **mặc định là MANUAL**. [S11][S7]
- Nếu range optimizer áp dụng được cho một cột, ước lượng của nó được ưu tiên hơn histogram; so bằng trên cột index dùng dive thường tốt hơn. [S10]

**Đo** (đã chạy):

```sql
SELECT count(*), sum(o.total) FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.channel = 'partner' AND c.country = 'VN';
```

| | `filtered` của `channel` | Bảng dẫn đầu | Thời gian |
|---|---|---|---|
| Không histogram | 10,00% (heuristic) | `customers` (90 000 vòng dò `orders`) | 1 545 ms |
| Có histogram | **0,50%** | `orders` (5 000 vòng dò `customers`) | 238 ms |

Histogram **không** làm việc lọc `channel` rẻ hơn: bảng `orders` vẫn bị quét đủ 1 triệu hàng. Nó chỉ cho optimizer biết nhánh này ra ít hàng, nên đặt nó đứng đầu join. Đây là công dụng chính của histogram.

Lab cũng cho thấy histogram của `orders.channel` có `sampling-rate` 0,076: được dựng từ khoảng 7,6% dữ liệu.

---

## 6. Mô hình chi phí

Hằng số nằm ở `mysql.server_cost` và `mysql.engine_cost`; `NULL` nghĩa là dùng giá trị biên dịch sẵn, xem ở cột `default_value`. [S12] Đọc trên lab:

| Hằng số | Mặc định | Ý nghĩa |
|---|---|---|
| `row_evaluate_cost` | 0,1 | đánh giá một hàng |
| `key_compare_cost` | 0,05 | so khoá (ảnh hưởng chi phí filesort) |
| `memory_block_read_cost` | 0,25 | đọc block từ buffer pool |
| `io_block_read_cost` | 1 | đọc block từ đĩa |

Sửa xong phải `FLUSH OPTIMIZER_COSTS`, chỉ phiên **mới** nhận giá trị, và bảng này không được replicate. [S12] Đây là cái cần gạt cho toàn server; đừng dùng nó để chữa một câu lệnh.

---

## 7. EXPLAIN ANALYZE và optimizer trace

### 7.1 EXPLAIN ANALYZE

Nó **chạy thật** câu lệnh, chỉ hỗ trợ `SELECT`, `TABLE`, `UPDATE`/`DELETE` nhiều bảng, đầu ra luôn là `TREE`; `actual time` tính bằng mili giây, gồm cả iterator con, và là trung bình mỗi vòng khi `loops > 1`; dừng được bằng `KILL QUERY`. [S13]

```
-> Nested loop inner join  (cost=55224 rows=12894) (actual time=0.64..1544 rows=5000 loops=1)
    -> Filter: (c.country = 'VN')  (rows=10041) (actual ... rows=90000 loops=1)
    -> Filter: (o.channel = 'partner')  (rows=1.28) (actual time=0.0164..0.0167 rows=0.0556 loops=90000)
        -> Index lookup on o using idx_customer (customer_id=c.id)  (rows=12.8) (rows=10.2 loops=90000)
```

(Rút gọn từ lab, plan không histogram.) Đọc ba chỗ lệch: `c` ước lượng 10 041, thật 90 000 (lệch 9 lần vì `country` cũng bị gán 10%); `rows=0.0556` là trung bình, nhân 90 000 vòng được 5 000; `0.0167 ms × 90 000 ≈ 1,5 s`, chính là toàn bộ thời gian.

`EXPLAIN FORMAT=TRADITIONAL` cho `rows`/`filtered`/`Extra`; `FORMAT=TREE` cho cây iterator; `FORMAT=JSON` cho chi phí và `used_key_parts`.

### 7.2 Optimizer trace

```sql
SET optimizer_trace = 'enabled=on';
SELECT ...;                                  -- câu cần soi (EXPLAIN cũng được)
SELECT trace, missing_bytes_beyond_max_mem_size
FROM information_schema.optimizer_trace\G
SET optimizer_trace = 'enabled=off';
```

Trace là JSON, mỗi câu lệnh mặc định ghi đè trace trước; người xem cần quyền tương ứng với view/routine liên quan. [S14] Bản đồ đọc:

| Khoá trong trace | Trả lời câu hỏi |
|---|---|
| `join_preparation` | câu lệnh đã bị viết lại thế nào |
| `rows_estimation` → `range_analysis` | index nào dùng được, vì sao không (`cause`), chi phí từng range |
| `considered_execution_plans` | từng thứ tự join, từng access path, `chosen`/`cause` |
| `attaching_conditions_to_tables` | điều kiện nào được kiểm ở bảng nào |
| `reconsidering_access_paths_for_index_ordering` | có **đổi index ở phút chót** vì `ORDER BY`/`GROUP BY` không (`plan_changed`) |

Trace bị cắt khi vượt `optimizer_trace_max_mem_size` (lab: 1 MB). Phần bị mất nằm **ở cuối**, đúng chỗ thường cần xem. **Đo**: đặt 64 KB rồi chạy `IN` 3 000 giá trị, `missing_bytes_beyond_max_mem_size = 369 210`. Luôn đọc cột này trước khi kết luận "trace không có mục đó".

---

## 8. Hint

Hint viết trong `/*+ ... */` ngay sau `SELECT`, có hiệu lực theo từng câu và được ưu tiên hơn `optimizer_switch`. [S15]

| Nhóm | Ví dụ |
|---|---|
| Thứ tự join | `JOIN_ORDER`, `JOIN_PREFIX`, `JOIN_SUFFIX`, `JOIN_FIXED_ORDER` |
| Index | `INDEX`, `NO_INDEX`, `JOIN_INDEX`, `ORDER_INDEX`, `GROUP_INDEX`, `INDEX_MERGE`, `NO_ICP`, `MRR`, `SKIP_SCAN` |
| Subquery, derived | `SEMIJOIN`, `SUBQUERY`, `MERGE`, `DERIVED_CONDITION_PUSHDOWN` |
| Phiên | `SET_VAR(...)`, `MAX_EXECUTION_TIME(ms)` |

Bốn cái bẫy:

1. **Sai tên thì bị bỏ qua**, chỉ có warning 3128. Đã chạy: `SELECT /*+ INDEX(orders idx_customer) */ ... FROM orders o` sinh `Unresolved name`, vì bảng đã có alias nên hint phải gọi `o`. [S15]
2. `HASH_JOIN`/`NO_HASH_JOIN` không có tác dụng ở 8.4; dùng `BNL`/`NO_BNL`. [S15]
3. Hint join order xung đột với loại join (ví dụ `LEFT JOIN`) bị bỏ **không** kèm warning. [S15]
4. `MAX_EXECUTION_TIME` chỉ áp cho `SELECT` chỉ đọc và không có tác dụng trong stored program. [S15] Đã chạy: ngưỡng 50 ms trên một self-join nặng trả lỗi 3024.

---

## 9. Những vấn đề hóc búa

### 9.1 `ORDER BY ... LIMIT` quét gần hết bảng

**Hiện tượng.** Khách mới 999999 có 5 000 đơn, đều mới. Lấy 10 đơn cũ nhất của họ mất gần 1 giây.

```sql
SELECT * FROM orders WHERE customer_id = 999999 ORDER BY created_at LIMIT 10;
```

![[Database-Mastery/assets/dbm-rel-my-05-order-by-limit.svg]]

**Nguyên nhân.** Đi theo `idx_created` thì không cần sort và được dừng sớm. Optimizer tính số entry phải quét ≈ `LIMIT × bảng / khớp` = 10 × 990 420 / 5 000 ≈ 1 980. Giả định ẩn: hàng khớp rải đều theo `created_at`. Thật ra chúng nằm hết ở cuối.

**Đo** (đã chạy):

| Plan | `rows` ước lượng | `rows` thật của nút quét | Thời gian |
|---|---|---|---|
| `Index scan using idx_created` (mặc định) | 1 980 | 995 010 | 963 ms |
| `prefer_ordering_index=off` → `idx_customer` + sort | 5 000 | 5 000 | 6 ms |

Trace ghi ở `reconsidering_access_paths_for_index_ordering`: `"index": "idx_created", "plan_changed": true`. Tức là plan theo `idx_customer` từng thắng ở bước tìm kiếm, rồi bị đổi ở bước sau.

**Cách hệ thống xử lý và giới hạn.** `prefer_ordering_index` (mặc định bật) cho phép tắt việc ưu tiên này. [S16] Nhưng không có thống kê nào mô tả tương quan giữa `customer_id` và `created_at`, nên optimizer không thể tự biết.

**Phát hiện.** Trong `EXPLAIN`: `type=index`, `key` là cột sort, `rows` nhỏ lạ thường, `Extra` có `Using where`. Trong slow log: `Rows_examined` rất lớn so với số hàng trả về.

**Xử lý, theo thứ tự.** (a) Index `(customer_id, created_at)`: vừa lọc vừa đúng thứ tự, hết phải cược. (b) Nếu không thêm được index: `/*+ SET_VAR(optimizer_switch='prefer_ordering_index=off') */` hoặc `NO_ORDER_INDEX(orders idx_created)` cho đúng câu đó. (c) Đừng tắt cờ cho toàn server: với khách có nhiều đơn rải đều, plan "cược" mới là plan nhanh.

> [!question]- Hiểu lầm: "`ANALYZE TABLE` sẽ sửa được"
> Thống kê và histogram mô tả từng cột hoặc tiền tố index; không cái nào mô tả *vị trí* của hàng khớp theo một cột khác.

> [!question]- Tự kiểm: tăng `LIMIT` từ 10 lên 500 thì optimizer nghiêng về plan nào?
> Số entry dự tính tăng 50 lần (khoảng 99 000), đắt hơn đọc 5 000 hàng rồi sort, nên nghiêng về `idx_customer`. Plan phụ thuộc cả giá trị `LIMIT`.

### 9.2 Ngưỡng 200 và danh sách `IN` do ORM sinh ra

**Hiện tượng.** Cùng repository method, lô 100 ID nhanh, lô 1 000 ID chậm.

**Nguyên nhân.** Mục 4: qua ngưỡng, ước lượng đổi nguồn. Dữ liệu càng lệch thì bước nhảy càng lớn.

**Giới hạn.** Nâng `eq_range_index_dive_limit` làm mỗi lần lập plan tốn thêm hàng trăm, hàng nghìn lần dò B-tree; prepared statement của MySQL không giữ plan giữa các lần chạy ◇ nên trả giá mỗi lần.

**Phát hiện.** `EXPLAIN` cùng câu với 199 và 200 giá trị; trong trace xem `index_dives_for_eq_ranges`.

**Xử lý.** Chia lô dưới ngưỡng ở ứng dụng; hoặc `SET_VAR(eq_range_index_dive_limit=...)` riêng cho câu nóng; hoặc nạp ID vào bảng tạm rồi join khi danh sách rất dài. ◇

> [!question]- Hiểu lầm: "Thống kê mới là dive sẽ đúng, không mới thì sai"
> Ngược lại: dive không dùng thống kê. Thống kê cũ chỉ hại đường **thống kê** (join `ref`, `IN` dài).

> [!question]- Tự kiểm: vì sao 200 giá trị cho đúng 2 400?
> 200 khoảng × records per key (990 420 / 81 161 ≈ 12).

### 9.3 Thống kê đổi, plan đổi

**Hiện tượng.** Không deploy gì, một câu join đột nhiên chậm 10 lần; replica thì vẫn nhanh.

**Nguyên nhân.** Auto recalc ở nền lấy một mẫu 20 page khác, records per key đổi, hai plan có chi phí gần nhau đổi ngôi. Mỗi server lấy mẫu riêng. [S7]

**Cách hệ thống xử lý và giới hạn.** Có thể tăng `STATS_SAMPLE_PAGES` hoặc tắt `STATS_AUTO_RECALC` cho bảng nhạy cảm. Tắt thì bạn phải tự `ANALYZE` theo lịch; bảng tăng nhanh mà quên sẽ tệ hơn. Đã chạy: tạo bảng với `stats_auto_recalc=0`, `ANALYZE` lúc 1 000 hàng rồi nạp thêm 500 000, `innodb_table_stats.n_rows` vẫn là 1 000.

Trong cùng thí nghiệm, `WHERE tenant=5000` vẫn ước lượng 250 500 (thật 500 000): vì đó là dive. Dive thấy dữ liệu mới, nhưng với khoảng lớn nó chỉ là ước lượng, ở đây thấp một nửa.

**Phát hiện.** So `mysql.innodb_index_stats.last_update` với thời điểm sự cố. Lưu ý `information_schema.tables.table_rows` còn bị cache theo `information_schema_stats_expiry` (lab: 86 400 giây).

**Xử lý.** Lưu `EXPLAIN` của các câu nóng làm mốc; `ANALYZE TABLE` sau mỗi đợt nạp lớn; tăng sample pages cho bảng lớn có dữ liệu lệch. `ANALYZE` cũng cần metadata lock như DDL, tránh chạy khi có transaction dài. ◇

> [!question]- Tự kiểm: vì sao chạy `ANALYZE TABLE` trên source có thể đổi plan ở replica?
> `ANALYZE TABLE` được replicate, replica tự lấy mẫu lại. [S7]

### 9.4 Nhiều điều kiện nhân nhau

**Hiện tượng.** Ba điều kiện phụ thuộc nhau cho ước lượng gần 0, optimizer đặt bảng đó đầu join và chọn nested loop sai.

**Nguyên nhân.** `filtered` của các điều kiện được kết hợp như thể độc lập ◇. Ví dụ đo sẵn ở [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan]]: thêm histogram làm ước lượng của ba cột tương quan từ 199 xuống 1, trong khi thật là 2 000.

**Giới hạn.** MySQL không có extended statistics kiểu `CREATE STATISTICS` của PostgreSQL ◇.

**Cách xử lý.** Composite index trên các cột tương quan để dive đếm **tổ hợp** thật; generated column gộp các cột rồi index; `JOIN_ORDER` cho câu cụ thể; hoặc `condition_fanout_filter=off` qua `SET_VAR` khi chính việc lọc bị ước lượng quá tay. [S5]

> [!question]- Hiểu lầm: "Thêm histogram không bao giờ làm tệ hơn"
> Nó làm từng cột đúng hơn; tích của các con số đúng vẫn có thể xa sự thật hơn tích của các con số mơ hồ.

### 9.5 Ước lượng đúng mà vẫn chậm: chi phí không biết độ nóng của cache

**Hiện tượng.** `rows` sát thật, plan vẫn không nhanh nhất; hoặc nhanh ở staging, chậm ở production.

**Nguyên nhân.** Chi phí là số hàng và số block nhân hằng số. Trong lab, forced table scan cho `IN` 200 giá trị có `cost=151 006`, chạy 197 ms; index range scan chạy 412 ms. Một lần đọc clustered index ngẫu nhiên và một lần đọc tuần tự không tốn như nhau, còn ước lượng block trong RAM hay trên đĩa chỉ là xấp xỉ.

**Giới hạn.** Sửa `engine_cost` là đổi cho mọi câu.

**Phát hiện.** `EXPLAIN ANALYZE` cả hai plan bằng hint, đo khi cache nguội và nóng.

**Xử lý.** Cho optimizer một đường rẻ rõ ràng (covering index) thay vì chỉnh hằng số; xem [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]].

> [!question]- Tự kiểm: `cost` của hai plan có so được giữa hai server không?
> Không nên. Thống kê, cache và bảng cost là riêng từng server.

---

## 10. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, ngày 2026-12-24, instance riêng, buffer pool 1 GB. Mỗi số đo thời gian là một lần chạy; con số của bạn sẽ khác.

```sql
SET SESSION cte_max_recursion_depth = 2000000;
CREATE TABLE d(n INT PRIMARY KEY);
INSERT INTO d WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<1000000) SELECT n FROM s;
CREATE TABLE customers(id INT PRIMARY KEY, country CHAR(2) NOT NULL);
INSERT INTO customers SELECT n, IF(n%100<90,'VN',ELT(1+n%3,'JP','SG','US')) FROM d WHERE n<=100000;
CREATE TABLE orders(id INT PRIMARY KEY, customer_id INT NOT NULL, status VARCHAR(10) NOT NULL,
  channel VARCHAR(10) NOT NULL, created_at DATETIME NOT NULL, total DECIMAL(12,2) NOT NULL,
  note CHAR(100) NOT NULL DEFAULT '',
  KEY idx_customer(customer_id), KEY idx_status(status), KEY idx_created(created_at));
INSERT INTO orders(id,customer_id,status,channel,created_at,total)
SELECT n, IF(n%5=0, 1+(n DIV 5)%10, 11+(n*7919)%99990),
  IF(n>999000,'NEW', IF(n%50=0,'CANCEL','DONE')), IF(n%200=0,'partner',IF(n%2=0,'web','app')),
  TIMESTAMP('2025-01-01') + INTERVAL n*30 SECOND, (n%1000)+1 FROM d;
ANALYZE TABLE customers, orders;
-- làm các mục 3, 4, 5 trước; sau đó tạo khách "mới" cho mục 9.1
UPDATE orders SET customer_id = 999999 WHERE id > 995000;
ANALYZE TABLE orders;
```

---

## 11. Checklist

- [ ] Đã xác định `rows`/`filtered` sai đến từ nguồn nào: dive, thống kê, histogram hay heuristic.
- [ ] Danh sách `IN` dài đã được thử ở cả hai phía của `eq_range_index_dive_limit`.
- [ ] Cột lọc không index, phân bố lệch, nằm trong join: cân nhắc histogram, và có lịch cập nhật (hoặc `AUTO UPDATE` ở 8.4+).
- [ ] Câu `ORDER BY ... LIMIT` nóng có index chứa cả cột lọc lẫn cột sort.
- [ ] Đọc trace thì đã kiểm `missing_bytes_beyond_max_mem_size = 0`.
- [ ] Hint mới thêm đã được `SHOW WARNINGS` và có ghi chú vì sao.
- [ ] Trước khi nâng cấp major, đã chụp `EXPLAIN` của các câu nóng để so.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]]
- [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Các bản tháng 10/2026 | S1 |
| Thời hạn hỗ trợ, số bản mới nhất | S2 |
| Hypergraph ở Community từ 9.7.0 | S3 |
| `test_if_cheaper_ordering`, partition trong `EXPLAIN` từ 26.10 | S4 |
| `filtered`, `condition_fanout_filter` | S5 |
| `optimizer_search_depth`, `optimizer_prune_level` | S6 |
| Thống kê persistent, sample pages, auto recalc, replicate | S7 |
| Dive limit, bỏ dive với `FORCE INDEX`, `range_optimizer_max_mem_size` | S8 |
| Mặc định 10 → 200 | S9 |
| Singleton, equi-height, ưu tiên range optimizer | S10 |
| Cú pháp, bucket, sampling, hạn chế, AUTO/MANUAL | S11 |
| Bảng cost | S12 (giá trị mặc định đọc từ lab) |
| `EXPLAIN ANALYZE` | S13 |
| Trace | S14 (mục trace và giới hạn bộ nhớ: lab) |
| Hint | S15 |
| `prefer_ordering_index` | S16 |

### Danh mục

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://endoflife.date/mysql
- **S3** https://dev.mysql.com/doc/relnotes/mysql/9.7/en/news-9-7-0.html
- **S4** https://dev.mysql.com/doc/relnotes/mysql/26.10/en/news-26-10-0.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/condition-filtering.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/controlling-query-plan-evaluation.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/innodb-persistent-stats.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html
- **S9** https://dev.mysql.com/blog-archive/you-asked-for-it-new-default-for-eq_range_index_dive_limit/
- **S10** https://dev.mysql.com/doc/refman/8.4/en/optimizer-statistics.html
- **S11** https://dev.mysql.com/doc/refman/8.4/en/analyze-table.html
- **S12** https://dev.mysql.com/doc/refman/8.4/en/cost-model.html
- **S13** https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/explain.html
- **S14** https://dev.mysql.com/doc/dev/mysql-server/latest/PAGE_OPT_TRACE.html
- **S15** https://dev.mysql.com/doc/refman/8.4/en/optimizer-hints.html
- **S16** https://dev.mysql.com/doc/refman/8.4/en/limit-optimization.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46; 8.4/9.7/26.10 có thể chọn plan khác, nhất là khi bật hypergraph. (2) ◇ chưa kiểm chứng: prepared statement không giữ plan; dùng bảng tạm cho danh sách dài; `ANALYZE TABLE` và metadata lock; giả định độc lập khi gộp `filtered`; MySQL không có extended statistics. (3) Cách mô tả dive (ước lượng giữa hai đầu khoảng) là diễn giải ở mức khái niệm, tôi không mở mã nguồn trong đợt này. (4) Công thức cược ở 9.1 là mô hình giải thích khớp với số `rows=1980` quan sát được, không phải trích từ tài liệu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|REL-MY-04 Replication và HA: binlog, GTID, semi-sync, Group Replication]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
