---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, time-series, timescaledb, postgresql, hypertable, chunk, columnstore, compression, continuous-aggregate, partitioning, learning]
aliases: [TimescaleDB internals, hypertable, chunk exclusion, hypercore, columnstore TimescaleDB, segmentby orderby, continuous aggregate, cagg]
---

# TS-02 — TimescaleDB: hypertable, columnstore và continuous aggregate

> **Bài này dành cho ai?** Bạn vững PostgreSQL (heap, B-tree, MVCC, partitioning) và muốn biết TimescaleDB thật sự thêm gì bên trên: một hypertable trông ra sao trong `pg_class`, một chunk đã nén nằm thế nào trên đĩa, và vì sao một câu `UPDATE` trên dữ liệu cũ có thể bị từ chối.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Time-series ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Nên đọc [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen]] trước: bài này dùng lại delta-of-delta, XOR float và khái niệm cardinality.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Chunk là partition khai báo hay bảng con kế thừa, và hệ thống loại chunk khỏi truy vấn ở những thời điểm nào?
> 2. Một chunk 432 nghìn hàng sau khi nén còn bao nhiêu hàng vật lý, mỗi hàng chứa gì?
> 3. `segmentby` và `orderby` đổi dung lượng bao nhiêu, đổi chi phí đọc bao nhiêu?
> 4. `UPDATE` một hàng trong chunk đã nén làm gì ở mức lô, và giới hạn 100 000 tuple đến từ đâu?
> 5. Continuous aggregate biết phần nào cần tính lại bằng cách nào, và vì sao mặc định nó trả dữ liệu cũ?
> 6. So với `PARTITION BY RANGE` thuần PostgreSQL, bạn được gì và vẫn chịu chung giới hạn nào?

> [!summary] TL;DR (8 dòng)
> 1. **Hypertable** là một bảng cha rỗng; mỗi **chunk** là một bảng con kế thừa có `CHECK` trên cột thời gian, được tạo tự động khi có hàng rơi vào khoảng mới.
> 2. Chunk bị loại ở ba tầng: lúc lập kế hoạch (hằng số), lúc khởi động thực thi (`now()`, tham số), và trong chunk đã nén (min/max của từng lô).
> 3. **Columnstore** biến tối đa 1000 hàng cùng segment thành **một hàng** của một bảng PostgreSQL thường: vài cột siêu dữ liệu cộng mỗi cột dữ liệu một mảng đã nén nằm ở TOAST.
> 4. `segmentby` quyết định truy vấn theo khoá có phải giải nén hay không; `orderby` quyết định min/max có lọc được lô không. Tỷ lệ nén lại do **kiểu dữ liệu** quyết định nhiều hơn.
> 5. Ghi vào chunk đã nén vẫn được: hàng mới nằm ở phần rowstore của chunk; `UPDATE`/`DELETE` giải nén cả lô 1000 hàng chứa hàng đích, có trần 100 000 tuple mỗi transaction.
> 6. **Continuous aggregate** là một hypertable vật chất hoá cộng nhật ký vùng bị sửa; refresh chỉ tính lại bucket bị ảnh hưởng.
> 7. Real-time aggregation **tắt** theo mặc định từ 2.13: view chỉ trả phần đã vật chất hoá.
> 8. Giới hạn nền của PostgreSQL vẫn còn: khoá duy nhất phải chứa cột phân vùng, số chunk lớn làm chậm lập kế hoạch.

---

## 0. Ẩn dụ: kho lưu trữ theo ngày

Một kho hồ sơ xếp theo ngày. Mỗi ngày một ngăn; ngăn hôm nay để mở, giấy tờ xếp từng tờ, ai cũng thêm bớt được. Ngăn của tuần trước được đóng thùng: cứ 1000 tờ của cùng một khách đóng một thùng, ngoài thùng dán nhãn "khách nào, từ giờ nào tới giờ nào".

| Kho hồ sơ | TimescaleDB |
|---|---|
| Sổ danh mục các ngăn | Catalog chunk và dimension slice |
| Ngăn theo ngày, tự thêm khi có ngày mới | Chunk, tạo tự động |
| Ngăn hôm nay để mở | Chunk dạng rowstore (heap + B-tree) |
| Thùng 1000 tờ của một khách | Một lô (batch) của một segment |
| Nhãn ngoài thùng | `_ts_meta_min`, `_ts_meta_max`, `_ts_meta_count` |
| Tìm theo khách và giờ: đọc nhãn, mở đúng một thùng | Lọc theo segmentby và min/max |
| Tìm theo nội dung tờ giấy: mở mọi thùng | Lọc theo cột không có siêu dữ liệu |
| Sửa một tờ đã đóng thùng: dỡ cả thùng ra | Giải nén cả lô khi `UPDATE` |
| Bảng tổng kết theo giờ treo ở cửa, có ghi "cập nhật tới 0 giờ hôm nay" | Continuous aggregate và watermark |
| Bỏ cả ngăn của năm ngoái | `drop_chunks`, retention |

---

## 1. Phiên bản và tên gọi

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản mới nhất là **TimescaleDB 2.32.1** (2026-11-19), tương thích PostgreSQL 16, 17, 18. [TR]
> - Công ty Timescale đã đổi tên thành **TigerData**; tài liệu nằm ở `tigerdata.com/docs`. Tên extension vẫn là `timescaledb`.
> - **Đổi tên API từ 2.18:** "compression" thành **columnstore** / **hypercore**. `ALTER TABLE ... SET (timescaledb.enable_columnstore, segmentby, orderby)` thay cho nhóm tham số `compress_*`; `convert_to_columnstore()` và `add_columnstore_policy()` là tên mới. [T6][T7] Trong bản 2.32.1 tôi chạy, `compress_chunk()` vẫn dùng được và chính hệ thống còn gợi ý nó trong thông báo.
> - **2.31:** thêm `move_to_columnstore()` để nén mà không chặn DML đồng thời. **2.32.0:** *Adaptive Integer Compressor* (AIC) bật mặc định cho cột nguyên và thời gian. [TR][T1]
> - **2.13 trở đi:** real-time aggregation của continuous aggregate tắt theo mặc định. **2.25:** bỏ hẳn định dạng continuous aggregate cũ (trước 2.7). [T3]
> - Mọi kết quả "đo trong lab" của bài chạy trên **PostgreSQL 16.16 + TimescaleDB 2.32.1** do tôi tự biên dịch từ tag `2.32.1` (chi tiết ở mục 9).

---

## 2. Hypertable và chunk

![[Database-Mastery/assets/dbm-ts-02-hypertable-va-chunk.svg]]

### 2.1 Thực chất là gì trong catalog

```sql
CREATE TABLE conditions (
  time        timestamptz NOT NULL,
  device_id   int NOT NULL,
  temperature double precision,
  humidity    double precision
) WITH (timescaledb.hypertable,
        timescaledb.partition_column = 'time',
        timescaledb.chunk_interval   = '1 day');
```

Sau khi nạp 7 ngày dữ liệu, tôi quan sát được:

- `conditions` có `relkind = 'r'` (bảng thường, **không** phải `'p'` của bảng phân vùng khai báo) và kích thước 8 kB: nó không chứa hàng nào.
- Mỗi chunk là một bảng trong schema `_timescaledb_internal`, ví dụ `_hyper_1_3_chunk`, với `Inherits: conditions` và một ràng buộc `CHECK ("time" >= '2026-12-03 00:00:00+00' AND "time" < '2026-12-04 00:00:00+00')`.
- Mỗi chunk có bản sao riêng của index: `_hyper_1_3_chunk_conditions_time_idx btree ("time" DESC)`. Index trên cột thời gian được tạo mặc định. [T8]
- Khoảng thời gian của chunk nằm trong `_timescaledb_catalog.dimension_slice` dưới dạng số nguyên micro-giây (`1796256000000000 … 1796342400000000`).

Vậy hypertable dùng **kế thừa bảng** của PostgreSQL cộng catalog riêng, chứ không dùng declarative partitioning. Hệ quả: việc định tuyến hàng vào chunk và việc loại chunk khi truy vấn do mã của TimescaleDB làm, không phải cơ chế partition pruning có sẵn.

### 2.2 Tạo chunk tự động

Chèn một hàng có `time = 2027-03-01` vào bảng trên tạo ngay `_hyper_1_11_chunk` với khoảng `[2027-03-01, 2027-03-02)`. Không có khái niệm "chưa có partition cho hàng này". Mặc định `chunk_interval` là 7 ngày cho cột kiểu thời gian (hằng số `DEFAULT_CHUNK_TIME_INTERVAL` trong mã nguồn; tài liệu ghi cùng con số). [T2][SRC]

### 2.3 Ba tầng loại trừ

| Tầng | Điều kiện | Dấu hiệu trong `EXPLAIN` (đo trong lab) |
|---|---|---|
| Lúc lập kế hoạch | So sánh cột thời gian với **hằng số** | Plan chỉ còn `Bitmap Heap Scan on _hyper_1_3_chunk`; 6 chunk kia không xuất hiện |
| Lúc khởi động thực thi | `now()`, tham số của prepared statement | `Custom Scan (ChunkAppend)` kèm dòng `Chunks excluded during startup: 6` |
| Trong chunk đã nén | Điều kiện trên cột `orderby` hoặc `segmentby` | `Index Cond` trên `_ts_meta_v2_first_time`, `_ts_meta_v2_last_time` của bảng nén |

Không có điều kiện thời gian thì không tầng nào hoạt động: `WHERE device_id = 7` cho ra `Append` gồm `Seq Scan` trên **cả 7** chunk.

So với PostgreSQL thuần: `constraint_exclusion` (dựa trên `CHECK`, dùng cho kế thừa) chỉ chạy lúc lập kế hoạch và không tối ưu được với hàm không bất biến như `CURRENT_TIMESTAMP`; tài liệu còn khuyên chỉ dùng kiểu phân vùng kế thừa tới khoảng một trăm bảng con. [PG1] Nút `ChunkAppend` là thứ TimescaleDB thêm vào để vượt qua đúng hai hạn chế đó.

### 2.4 Chọn kích thước chunk

Quy tắc của tài liệu: đặt khoảng sao cho **index của các chunk đang nhận ghi vừa trong 25% bộ nhớ chính** (`shared_buffers`). Ví dụ của họ: máy 64 GB với khoảng 16 GB `shared_buffers`, index tăng 2 GB mỗi ngày thì chunk 7 ngày vừa; tăng 10 GB mỗi ngày thì nên 1 ngày. [T2]

Lý do ở mức cơ chế: ghi vào B-tree chạm ngẫu nhiên vào các trang lá. Nếu B-tree của chunk hiện tại không nằm trọn trong bộ đệm, mỗi lần chèn có thể kéo một trang từ đĩa lên và đẩy một trang bẩn xuống.

---

## 3. Columnstore: định dạng trên đĩa

![[Database-Mastery/assets/dbm-ts-02-dinh-dang-columnstore.svg]]

### 3.1 Một lô là một hàng

Khi một chunk được chuyển sang columnstore (`convert_to_columnstore`, hoặc chính sách chạy nền), TimescaleDB:

1. Gom hàng theo giá trị các cột `segmentby`.
2. Trong mỗi nhóm, sắp theo `orderby`.
3. Cắt thành các lô tối đa **1000 hàng** (hằng số `TARGET_COMPRESSED_BATCH_SIZE` trong mã nguồn; tài liệu nói "tới 1000 giá trị mỗi cột"). [SRC][T5]
4. Ghi mỗi lô thành **một hàng** của một bảng PostgreSQL thường, tên `<chunk>_compressed`.

Bảng nén tôi quan sát được (`\d+ _timescaledb_internal._hyper_1_3_chunk_compressed`):

| Cột | Kiểu | Lưu trữ | Vai trò |
|---|---|---|---|
| `_ts_meta_count` | `integer` | plain | Số hàng gốc trong lô |
| `device_id` | `integer` | plain | Cột segmentby: **giữ nguyên, không nén** |
| `_ts_meta_min_1`, `_ts_meta_max_1` | `timestamptz` | plain | Min, max của cột orderby thứ nhất |
| `_ts_meta_v2_first_time`, `_ts_meta_v2_last_time` | `timestamptz` | plain | Giá trị đầu, cuối theo thứ tự sắp |
| `time`, `temperature`, `humidity` | `_timescaledb_internal.compressed_data` | external | Mảng đã nén của 1000 giá trị |

Kèm một B-tree `(device_id, _ts_meta_v2_first_time, _ts_meta_v2_last_time)` và tuỳ chọn `toast_tuple_target = 128`. Tuỳ chọn này đẩy các mảng nén ra bảng TOAST: trong chunk của tôi, heap chính của bảng nén chỉ 64 kB, còn TOAST là 3496 kB trên tổng 3632 kB.

Điều quan trọng cần thấy: **columnstore của TimescaleDB không phải một storage engine mới**. Nó là một bảng heap bình thường, có MVCC, WAL, replication, backup như mọi bảng khác; chỉ có nội dung các ô là mảng nén, và các nút `ColumnarScan` / `VectorAgg` biết cách mở chúng ra.

### 3.2 Thuật toán theo cột

Hàm `_timescaledb_functions.compressed_data_info()` cho biết thuật toán của từng ô. Trong lab: cột `time` và `device_id` (khi không làm segmentby) dùng **AIC**; `temperature` và `humidity` kiểu `double precision` dùng **GORILLA**. Khớp với tài liệu: số nguyên và thời gian dùng AIC từ 2.32.0 (trước đó là delta, delta-of-delta, Simple-8b, RLE); float dùng nén XOR dựa trên Gorilla; các kiểu khác dùng dictionary. AIC chia cột thành khối và với mỗi khối chọn cách rẻ nhất trong sáu cách (run-length, delta run-length, frame-of-reference và các biến thể, dictionary). [T1]

### 3.3 `segmentby` và `orderby` đổi được gì

Tôi nén bốn chunk giống hệt nhau (432 000 hàng, 50 thiết bị, chu kỳ 10 giây, 29 MB mỗi chunk gồm cả index) với bốn cấu hình:

| Cấu hình | Sau nén | Tỷ lệ | Số lô | Cột `time` | Cột `device_id` | Cột `temperature` |
|---|---|---|---|---|---|---|
| Mặc định (không segmentby, `time DESC`) | 3760 kB | 7,9 | — | — | — | — |
| Không segmentby, `orderby time` | 3760 kB | 7,9 | 432 | 190 kB | 344 kB | 2514 kB |
| `segmentby device_id`, `orderby time` | 3632 kB | 8,1 | 450 | **10,8 kB** | 1,8 kB | 2481 kB |
| Không segmentby, `orderby device_id, time` | 3744 kB | 7,9 | — | 11,0 kB | 6,5 kB | 2480 kB |

Ba bài học:

- **Cột thời gian nén tốt hơn 17 lần** khi mỗi lô chỉ chứa một thiết bị (190 kB → 10,8 kB): lô 1000 giá trị cách đều 10 giây chỉ còn **24 byte**. Khi trộn 50 thiết bị trong một lô, dãy thời gian là 50 giá trị lặp rồi nhảy 10 giây, kém đều hơn hẳn.
- Nhưng **tổng dung lượng gần như không đổi**, vì khoảng 67% dung lượng nằm ở cột `temperature`: số thập phân một chữ số lưu bằng `double precision`, tốn 5,7 byte mỗi giá trị dù đã nén. Đây chính là vấn đề "float thập phân" của TS-01, hiện ra ở quy mô thật.
- Lợi ích lớn của `segmentby` là ở **đường đọc**, không phải dung lượng (mục 3.4).

Mặc định khi bạn không khai báo: `orderby` là cột thời gian giảm dần; `segmentby` được chọn tự động từ thống kê `pg_stats`, nếu chưa có thống kê thì từ index sẵn có; mặc định được tính cho từng chunk lúc chunk được tạo. [T6] Trong lab, bảng vừa tạo chưa có thống kê và chỉ có index thời gian nên `segmentby` rỗng.

### 3.4 Đường đọc trên chunk đã nén

Cùng một truy vấn `avg(temperature) WHERE device_id = 7 AND time` trong một giờ, trên ba chunk khác cấu hình:

| Chunk | Plan | Lô được mở | Hàng giải nén | Buffer |
|---|---|---|---|---|
| `segmentby device_id` | `Index Scan` trên bảng nén với `device_id = 7` và điều kiện first/last | **1** | 1000 (lọc còn 360) | **7** |
| Không segmentby, `orderby time` | `Seq Scan` trên bảng nén, lọc theo first/last | 18 | 18 000 (lọc còn 360) | 200 |
| Rowstore (chưa nén) | `Bitmap Index Scan` theo thời gian rồi lọc `device_id` | — | 18 000 hàng heap | 204 |

Và một truy vấn lọc theo cột **không** có siêu dữ liệu, `WHERE temperature > 26.4` trong một ngày: `Seq Scan` qua cả 450 lô, giải nén 432 000 giá trị, loại hết. Bộ lọc được đánh giá dạng vector (`Vectorized Filter`) nên vẫn nhanh, nhưng không lô nào được bỏ qua.

Cách khắc phục cho trường hợp cuối là **sparse index**: khai báo `minmax(cột)` cho lọc khoảng hoặc `bloom(cột)` cho lọc bằng trong `timescaledb.sparse_index`; hệ thống lưu thêm siêu dữ liệu cho mỗi lô để bỏ qua lô mà không giải nén. [T5][T6] Tôi không chạy thử sparse index trong đợt này.

### 3.5 Vectorized aggregation

`count(*)` và `max(temperature)` trên một ngày đã nén cho plan `VectorAgg` trên `ColumnarScan`: phép tổng hợp chạy trực tiếp trên mảng đã giải nén theo lô thay vì từng tuple. Tài liệu còn nói một số tổng hợp (`COUNT`, `MIN`, `MAX`, `FIRST`, `LAST`) có thể trả lời từ siêu dữ liệu của lô. [T5]

---

## 4. Sửa dữ liệu đã nén

Chunk đã nén vẫn nhận `INSERT`, `UPDATE`, `DELETE`, `UPSERT`. [T7] Cơ chế bên dưới giải thích cả tốc độ lẫn giới hạn.

### 4.1 `INSERT` muộn: chunk "nửa nén"

Chèn một hàng vào ngày đã nén: hàng nằm trong **chính bảng chunk gốc** (phần rowstore, lúc này 8 kB), bảng nén không đổi. Trường `status` của chunk trong catalog đổi từ `1` sang `9`: theo mã nguồn, bit 1 là `COMPRESSED`, bit 8 là `COMPRESSED_PARTIAL`. [SRC] Từ lúc đó mọi truy vấn trên chunk là `Append` của hai nhánh: `ColumnarScan` trên bảng nén và một lần quét thường trên phần rowstore.

Gọi lại `convert_to_columnstore` trên chunk đó nén nốt phần rowstore và đưa `status` về `1`. Chính sách columnstore làm việc này định kỳ.

### 4.2 `UPDATE` một hàng

```
Custom Scan (ModifyHypertable)
  Batches scanned: 9
  Compressed batches filtered: 8
  Batches decompressed: 1
  Tuples decompressed: 1000
  ->  Update on _hyper_1_3_chunk
        ->  Index Scan using _hyper_1_3_chunk_conditions_time_idx ...
```

Trình tự: (1) dùng `device_id = 7` tìm 9 lô của thiết bị trong ngày; (2) dùng min/max thời gian loại 8 lô; (3) **giải nén cả lô còn lại**: 1000 hàng được ghi vào phần rowstore, hàng tương ứng trong bảng nén bị xoá; (4) chạy `UPDATE` thông thường trên heap. Sau lệnh: phần rowstore có 1001 hàng, bảng nén còn 449 lô.

Sửa một hàng vì vậy tốn chi phí ghi của 1000 hàng (cộng WAL tương ứng), và làm chunk thành "nửa nén".

### 4.3 Khi điều kiện không dùng được siêu dữ liệu

- `UPDATE ... WHERE temperature > 26.4` (không hàng nào khớp): `Batches scanned: 449`, `Batches filtered after decompression: 449`. Mọi lô được giải nén trong bộ nhớ để kiểm tra; không lô nào bị ghi ra.
- `DELETE ... WHERE humidity = 61` trên một ngày: **lỗi** `tuple decompression limit exceeded by operation`, `current limit: 100000, tuples decompressed: 431000`. Tham số `timescaledb.max_tuples_decompressed_per_dml_transaction` mặc định 100 000; đặt 0 là bỏ giới hạn.
- `DELETE ... WHERE device_id = 9`: `Batches deleted: 9`, không giải nén gì. Khi điều kiện chỉ gồm cột segmentby, cả lô bị xoá như một hàng.

Giới hạn 100 000 tồn tại để một câu lệnh vô ý không âm thầm giải nén cả chunk vào rowstore, làm phình đĩa và WAL.

### 4.4 Khoá khi chuyển đổi

`convert_to_columnstore` lấy khoá độc quyền trên từng chunk, nên tranh chấp với ghi đồng thời vào chính chunk đó; các chunk khác nhau không chặn nhau. Tài liệu khuyên quy trình nạp bù: tạm dừng chính sách bằng `alter_job(<id>, scheduled => false)`, nạp, nén tay các chunk bị ảnh hưởng, rồi bật lại. [T7] Từ 2.31 có `move_to_columnstore()` nén mà không chặn DML đồng thời. [TR] Tôi chưa thử hàm này.

---

## 5. Continuous aggregate

![[Database-Mastery/assets/dbm-ts-02-continuous-aggregate.svg]]

### 5.1 Ba thành phần

```sql
CREATE MATERIALIZED VIEW cond_hourly WITH (timescaledb.continuous) AS
SELECT time_bucket('1 hour', time) AS bucket, device_id,
       count(*) n, sum(temperature) s, min(temperature) mn, max(temperature) mx
FROM conditions GROUP BY 1, 2 WITH NO DATA;
```

1. **Hypertable vật chất hoá** (`_timescaledb_internal._materialized_hypertable_3` trong lab): một cột cho mỗi biểu thức `GROUP BY` và mỗi hàm tổng hợp. Vì là hypertable nên nó cũng có chunk, cũng nén được. [T3]
2. **Ngưỡng invalidation**: mốc thời gian mà sau nó dữ liệu chưa từng được vật chất hoá, nên ghi vào vùng đó không cần sổ sách gì. [T3]
3. **Nhật ký invalidation**: với mỗi transaction ghi vào vùng **trước** ngưỡng, hệ thống ghi lại min và max timestamp của các hàng bị sửa. [T3] Trong catalog 2.32.1 đó là `continuous_aggs_hypertable_invalidation_log` (theo hypertable gốc) và `continuous_aggs_materialization_invalidation_log` (theo từng aggregate).

### 5.2 Refresh chạy thế nào

Engine vật chất hoá chạy **hai transaction**: transaction đầu chặn ngắn `INSERT`/`UPDATE`/`DELETE`, chọn khoảng cần vật chất hoá và đẩy ngưỡng lên; transaction sau mở lại ghi và làm phép tổng hợp thật. [T3] Tách đôi để phần tính toán nặng không giữ khoá trên bảng gốc.

Tôi kiểm lại bằng lab: sau `refresh_continuous_aggregate('cond_hourly', '2026-12-01', '2026-12-07')` view có 7200 hàng (6 ngày × 24 giờ × 50 thiết bị) và watermark là `2026-12-07 00:00`. Chèn một hàng trễ vào `2026-12-05 03:10:05`: nhật ký có một bản ghi `(lo, hi) = (03:10:05, 03:10:05)`; view **vẫn** trả `n = 360` cho bucket đó. Sau lần refresh kế tiếp: `n = 361`, nhật ký rỗng.

Một chi tiết dễ gây bất ngờ: khoảng invalidation là theo **transaction**. Một transaction sửa hai điểm lúc 10:00 và 15:00 làm toàn bộ khoảng 10:00–15:00 bị tính lại; hai transaction riêng thì chỉ hai bucket. [T3]

### 5.3 Real-time aggregation

Mặc định `materialized_only = true` (tôi xác nhận trong `timescaledb_information.continuous_aggregates`): truy vấn view chỉ đọc hypertable vật chất hoá. Trong lab, `max(bucket)` là `2026-12-06 23:00` dù dữ liệu gốc có tới hết ngày 07.

Bật `ALTER MATERIALIZED VIEW cond_hourly SET (timescaledb.materialized_only = false)` thì `max(bucket)` thành `2026-12-07 23:00`, và plan là `Append` của hai nhánh: `Index Scan` trên chunk vật chất hoá với `bucket < watermark`, và `HashAggregate` trên chunk gốc với `time >= watermark`. Tài liệu xác nhận mặc định này có từ 2.13; trước đó real-time bật sẵn. [T3]

Đánh đổi: real-time cho kết quả đầy đủ tới hiện tại nhưng mỗi truy vấn trả thêm chi phí tổng hợp trên dữ liệu thô chưa vật chất hoá. Nó **không** vá dữ liệu trễ nằm trước watermark: phần đó vẫn cũ cho tới lần refresh.

### 5.4 Giới hạn của định nghĩa

Từ 2.7, mọi hàm tổng hợp của PostgreSQL đều dùng được; `DISTINCT` chỉ được phép bên trong hàm tổng hợp. JOIN có từ 2.10 và mở rộng ở 2.16 (LEFT, LATERAL, nhiều bảng thường), nhưng **chỉ thay đổi trên hypertable được theo dõi**: sửa bảng thường được JOIN không làm aggregate bị đánh dấu cần tính lại. Có thể dựng aggregate trên aggregate (theo ngày từ theo giờ). [T3]

---

## 6. So với declarative partitioning thuần PostgreSQL

| Khía cạnh | PostgreSQL `PARTITION BY RANGE` | TimescaleDB hypertable |
|---|---|---|
| Cơ chế nền | Bảng phân vùng (`relkind 'p'`), partition bound | Bảng thường + bảng con kế thừa + `CHECK` + catalog riêng (quan sát trong lab) |
| Tạo phân vùng | Thủ công hoặc công cụ ngoài; chèn hàng không có partition là lỗi [PG1] | Tự động khi chèn (lab: chèn năm 2027 tạo chunk ngay) |
| Loại phân vùng | Partition pruning lúc lập kế hoạch và lúc thực thi (`Subplans Removed`) [PG1] | Loại lúc lập kế hoạch + `ChunkAppend` lúc khởi động |
| Khoá duy nhất | Phải chứa mọi cột khoá phân vùng [PG1] | **Cũng vậy** (lab: `cannot create a unique index without the column "time"`) |
| Số phân vùng | Vài nghìn vẫn ổn nếu pruning để lại ít; thời gian và bộ nhớ lập kế hoạch tăng theo số còn lại [PG1] | Quá khoảng 1000 chunk mỗi hypertable thì việc quét catalog chi phối thời gian lập kế hoạch [T2] |
| Xoá dữ liệu cũ | `DROP TABLE` / `DETACH PARTITION` [PG1] | `drop_chunks`, `add_retention_policy` [T4] |
| Nén theo cột | Không có sẵn (chỉ TOAST theo giá trị) | Columnstore theo lô, có chính sách tự động |
| Tổng hợp tăng dần | `MATERIALIZED VIEW` làm mới toàn bộ ◇ | Continuous aggregate, chỉ tính lại bucket bị sửa |
| Tác vụ nền | Tự lo (cron, `pg_cron`…) | Bộ lập lịch job có sẵn |

Hai điểm cần giữ thăng bằng:

- Partition pruning của PostgreSQL hiện đại **đã** làm được loại trừ lúc thực thi. Lý do chọn TimescaleDB không phải là pruning, mà là tự động hoá vòng đời chunk, columnstore và continuous aggregate.
- Lỗi tôi gặp trong lab khi thêm `UNIQUE (device_id)` trên bảng phân vùng thuần là `unique constraint on partitioned table must include all partitioning columns`. Hai hệ chung một giới hạn vì chung một nguyên nhân: mỗi phân vùng có B-tree riêng, không có index toàn cục để kiểm tra trùng xuyên phân vùng.

---

## 7. Vòng đời dữ liệu

Chuỗi chính sách điển hình theo tài liệu: 0–7 ngày ở rowstore; sau 7 ngày chuyển sang columnstore; sau 12 tháng `add_retention_policy` bỏ chunk thô; continuous aggregate giữ bản tổng hợp lâu hơn. [T4]

Hai điều tôi quan sát được cần biết trước:

- `CREATE TABLE ... WITH (timescaledb.hypertable)` **tự bật columnstore và tự tạo một chính sách**: `timescaledb_information.jobs` có sẵn job "Columnstore Policy" với `compress_after` bằng đúng `chunk_interval` (1 ngày trong lab), chạy mỗi ngày. Tài liệu mô tả đúng hành vi này. [T7] Nếu bạn quen với các bản cũ, nơi nén phải tự bật, đây là thay đổi dễ bỏ sót.
- Retention bỏ cả chunk chứ không xoá hàng. [T4] Kết hợp với continuous aggregate thì có bẫy ở vấn đề 8.5.

---

## 8. Những vấn đề hóc búa

### 8.1 Chunk quá nhỏ hoặc quá lớn

- **Hiện tượng.** Quá nhỏ: truy vấn đơn giản mất hàng chục mili-giây chỉ để lập kế hoạch, truy vấn rộng hết bộ nhớ. Quá lớn: tốc độ ghi tụt dần trong ngày rồi hồi lại khi sang chunk mới; retention xoá "trễ".
- **Nguyên nhân.** Mỗi chunk là một bảng thật, có mục trong `pg_class`, index riêng, thống kê riêng; planner phải xét từng cái còn lại sau loại trừ. Tài liệu ghi mốc khoảng 1000 chunk mỗi hypertable là lúc quét catalog bắt đầu chi phối, và chunk rất nhỏ còn nén kém hơn. [T2] Ở chiều ngược lại, B-tree của chunk đang ghi không vừa bộ đệm thì mỗi lần chèn thành I/O ngẫu nhiên.
- **Giới hạn của cách xử lý.** `set_chunk_time_interval()` chỉ áp cho chunk **mới**; chunk cũ giữ nguyên ranh giới. Nếu lịch sử đã bị băm vụn, tài liệu khuyên chuyển dữ liệu sang bảng mới. [T2]
- **Đo.** Đếm chunk trong `timescaledb_information.chunks`; so `Planning Time` với `Execution Time` trong `EXPLAIN ANALYZE`; so kích thước index của chunk mới nhất với `shared_buffers`.
- **Thực tế.** Bắt đầu từ quy tắc 25% bộ nhớ; ước lượng số chunk = thời gian lưu / khoảng chunk và giữ dưới vài trăm; nhớ rằng độ mịn của retention bằng đúng khoảng chunk.

### 8.2 Truy vấn không loại được chunk

- **Hiện tượng.** Truy vấn "lấy bản ghi mới nhất của thiết bị 7" quét toàn bộ lịch sử.
- **Nguyên nhân.** Loại chunk chỉ dựa trên cột phân vùng. Không có điều kiện thời gian, hoặc điều kiện bọc cột thời gian trong một biểu thức mà hệ thống không suy ra được khoảng, thì mọi chunk đều phải mở. Lab: `WHERE device_id = 7` cho `Seq Scan` trên cả 7 chunk.
- **Hệ thống xử lý tới đâu.** `ChunkAppend` xử lý được `now()` và tham số. Tài liệu còn mô tả *chunk skipping* cho cột khác cột phân vùng. [T5] Tôi không thử tính năng này.
- **Đo.** `EXPLAIN` và đếm số chunk xuất hiện; tìm dòng `Chunks excluded during startup`.
- **Thực tế.** Mọi truy vấn trên hypertable phải có khoảng thời gian tường minh, kể cả khi nghiệp vụ "không cần"; với truy vấn "mới nhất", giới hạn về một cửa sổ hợp lý rồi mở rộng nếu rỗng.

### 8.3 Chọn sai `segmentby`

- **Hiện tượng.** Tỷ lệ nén thấp bất ngờ, hoặc truy vấn theo khoá trên dữ liệu đã nén chậm hơn trên rowstore.
- **Nguyên nhân.** Hai chiều sai:
  - *Không segmentby* trong khi truy vấn luôn lọc theo khoá: mỗi lô trộn mọi khoá, phải giải nén toàn bộ lô giao khoảng thời gian (lab: 18 lô, 200 buffer, so với 1 lô, 7 buffer).
  - *Segmentby cardinality quá cao*: mỗi giá trị segmentby tạo ít nhất một lô cho mỗi chunk. Nếu mỗi segment chỉ có vài hàng trong một chunk thì mỗi "lô" là vài hàng, chi phí cố định của hàng nén (header, siêu dữ liệu, con trỏ TOAST) lấn át, và thuật toán nén không có gì để khai thác. Đây là bài toán cardinality của TS-01 trong hình hài khác. Tài liệu nêu cùng chiều: segmentby cardinality thấp hơn thì nén tốt hơn. [T7]
- **Giới hạn.** Đổi cấu hình chỉ áp cho chunk chưa nén; chunk đã nén giữ cấu hình cũ, nên một hypertable có thể chứa nhiều cấu hình cùng lúc. [T6] (Lab: mỗi lần `ALTER TABLE` đều kèm thông báo đúng như vậy.)
- **Đo.** `chunk_columnstore_stats()` cho tỷ lệ; `SELECT count(*), avg(_ts_meta_count)` trên bảng `_compressed` cho số lô và độ đầy trung bình; `pg_column_size()` từng cột cho biết byte nằm ở đâu.
- **Thực tế.** Segmentby theo cột mà truy vấn lọc bằng dấu bằng nhiều nhất và có đủ hàng mỗi chunk để lấp đầy lô (lý tưởng là nhiều lần 1000); orderby theo thời gian; cột lọc khác thì dùng sparse index.

### 8.4 `UPDATE`/`DELETE` trên dữ liệu đã nén

- **Hiện tượng.** Một job sửa dữ liệu cũ chạy chậm, WAL tăng vọt, chunk đã nén phình to trở lại; hoặc lệnh bị từ chối với `tuple decompression limit exceeded`.
- **Nguyên nhân.** Đơn vị sửa là **lô**, không phải hàng: sửa 1 hàng là giải nén 1000 hàng vào rowstore (mục 4.2). Điều kiện không dùng được siêu dữ liệu buộc giải nén mọi lô để kiểm tra (mục 4.3).
- **Giới hạn.** Trần mặc định 100 000 tuple giải nén mỗi transaction. Sau khi sửa, chunk ở trạng thái nửa nén và mọi truy vấn phải quét cả hai phần cho tới lần nén lại.
- **Đo.** `EXPLAIN (ANALYZE)` của câu DML in sẵn `Batches scanned`, `Batches decompressed`, `Tuples decompressed`; `status` của chunk trong `_timescaledb_catalog.chunk`.
- **Thực tế.** Luôn kèm cột segmentby và khoảng thời gian hẹp trong `WHERE`; sửa hàng loạt thì làm theo từng chunk: chuyển về rowstore, sửa, nén lại; xoá theo khoá thì đặt khoá đó làm segmentby để được xoá cả lô; đặt chính sách columnstore đủ trễ để phần lớn dữ liệu trễ tới trước khi nén.

### 8.5 Continuous aggregate trả số cũ, hoặc mất dữ liệu

- **Hiện tượng.** Bảng điều khiển thiếu giờ gần nhất; số của hôm qua không khớp bảng gốc; sau khi bật retention thì lịch sử tổng hợp cũng biến mất.
- **Nguyên nhân.** Ba cơ chế khác nhau:
  1. `materialized_only = true` theo mặc định: view dừng ở watermark.
  2. Dữ liệu trễ trước watermark chỉ được phản ánh sau lần refresh có **cửa sổ bao phủ** nó. Chính sách refresh có `start_offset`; dữ liệu trễ hơn `start_offset` không bao giờ được tính lại bởi chính sách.
  3. Refresh trên vùng mà dữ liệu thô đã bị xoá sẽ tính ra "không có gì" và xoá hàng tổng hợp tương ứng. Lab: sau `drop_chunks` ngày 01, view vẫn còn 1200 hàng của ngày đó; gọi refresh với cửa sổ bao trùm ngày 01 thì còn **0**. Tài liệu cảnh báo đúng điều này. [T4]
- **Đo.** So `max(bucket)` của view với `max(time)` của bảng gốc; xem watermark; đếm bản ghi trong các bảng invalidation log.
- **Thực tế.** Quyết định rõ từng view là real-time hay không; đặt `start_offset` lớn hơn độ trễ tối đa của dữ liệu; đặt retention của bảng gốc **dài hơn** `start_offset` của mọi aggregate dựng trên nó; lưu `sum` và `count` thay cho `avg` để còn dựng được tầng trên.

### 8.6 Kiểu dữ liệu quyết định tỷ lệ nén

- **Hiện tượng.** Tài liệu nói giảm hơn 90% dung lượng, bạn chỉ được khoảng 8 lần.
- **Nguyên nhân.** Lab: khoảng hai phần ba dung lượng sau nén (2481 kB trên 3632 kB) là cột `temperature` kiểu `double precision` chứa số thập phân một chữ số; Gorilla tốn 5,7 byte mỗi giá trị vì phần định trị nhị phân của các số này gần như ngẫu nhiên.
- **Đo.** Tôi tạo bản sao của cùng một ngày dữ liệu với `temp_x10 int` và `humidity int`, cùng `segmentby`/`orderby`: 26 MB → **1104 kB**, tỷ lệ **23,7** (so với 8,1). Cột nhiệt độ từ 2481 kB xuống 287 kB.
- **Thực tế.** Đại lượng có độ chính xác thập phân cố định nên lưu số nguyên nhân tỷ lệ; đừng dùng `double precision` cho số đếm; xem `pg_column_size()` theo cột trước khi kết luận "nén kém".

---

## 9. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên Ubuntu 24.04, **PostgreSQL 16.16** (gói của Ubuntu), **TimescaleDB 2.32.1** biên dịch từ mã nguồn (tag `2.32.1`, `./bootstrap -DCMAKE_BUILD_TYPE=Release`), `shared_preload_libraries = 'timescaledb'`, `max_parallel_workers_per_gather = 0`, `timescaledb.license = 'timescale'`. Mọi con số trong các mục 2–8 có ghi "lab" đều từ phiên này. Thời gian chạy phụ thuộc máy nên tôi không đưa vào làm kết luận.

### Lab 1 — Tạo, nạp, xem chunk

```sql
-- bảng như ở mục 2.1, rồi:
INSERT INTO conditions
SELECT t, d,
       round((20 + 5*sin(extract(epoch from t)/3600.0) + d*0.01 + (random()-0.5))::numeric, 1)::float8,
       round((60 + random()*4)::numeric, 0)::float8
FROM generate_series('2026-12-01 00:00:00+00'::timestamptz,
                     '2026-12-07 23:59:50+00', interval '10 seconds') t,
     generate_series(1, 50) d;                       -- 3 024 000 hàng

SELECT chunk_name, range_start, range_end, is_compressed
FROM timescaledb_information.chunks WHERE hypertable_name = 'conditions';
\d+ _timescaledb_internal._hyper_1_3_chunk
SELECT * FROM timescaledb_information.jobs;          -- thấy sẵn "Columnstore Policy"
```

Quan sát: 7 chunk, mỗi chunk 432 000 hàng, heap 25 MB + index 4 MB; toàn hypertable 202 MB.

### Lab 2 — Ba tầng loại trừ

```sql
EXPLAIN (COSTS OFF) SELECT avg(temperature) FROM conditions
 WHERE time >= '2026-12-03 10:00+00' AND time < '2026-12-03 11:00+00';   -- chỉ 1 chunk
EXPLAIN (COSTS OFF) SELECT avg(temperature) FROM conditions WHERE device_id = 7;  -- cả 7 chunk
SET plan_cache_mode = force_generic_plan;
PREPARE p(timestamptz) AS SELECT count(*) FROM conditions
 WHERE time >= $1 AND time < $1 + interval '1 hour';
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE p('2026-12-03 10:00+00');
-- Custom Scan (ChunkAppend) ... Chunks excluded during startup: 6
```

### Lab 3 — Nén với các cấu hình và mổ bảng nén

```sql
ALTER TABLE conditions SET (timescaledb.segmentby = 'device_id', timescaledb.orderby = 'time');
CALL convert_to_columnstore('_timescaledb_internal._hyper_1_3_chunk');
SELECT * FROM timescaledb_information.chunk_columnstore_settings;
SELECT chunk_name, before_compression_total_bytes, after_compression_total_bytes
FROM chunk_columnstore_stats('conditions');

\d+ _timescaledb_internal._hyper_1_3_chunk_compressed
SELECT count(*) batches, sum(_ts_meta_count) rows, min(_ts_meta_count), max(_ts_meta_count),
       sum(pg_column_size("time")) t, sum(pg_column_size(temperature)) temp,
       sum(pg_column_size(humidity)) hum
FROM _timescaledb_internal._hyper_1_3_chunk_compressed;
SELECT (_timescaledb_functions.compressed_data_info(temperature)).*
FROM _timescaledb_internal._hyper_1_3_chunk_compressed LIMIT 1;      -- GORILLA
```

Quan sát với `segmentby device_id`: 450 lô (mỗi thiết bị 8640 hàng mỗi ngày, thành 8 lô đầy 1000 và 1 lô 640), tổng 432 000 hàng; cột `time` 10 800 byte, `temperature` 2 480 640 byte, `humidity` 354 112 byte. Lặp lại với các cấu hình khác trên chunk khác để có bảng ở mục 3.3.

### Lab 4 — DML trên chunk đã nén

```sql
INSERT INTO conditions VALUES ('2026-12-03 10:00:05+00', 7, 21.0, 60);
SELECT relid::text, status FROM _timescaledb_catalog.chunk WHERE id = 3;     -- 9
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
 UPDATE conditions SET temperature = 99 WHERE device_id = 7 AND time = '2026-12-03 10:00:10+00';
BEGIN;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
 DELETE FROM conditions WHERE time >= '2026-12-03' AND time < '2026-12-04' AND humidity = 61;
ROLLBACK;                                                                    -- lỗi vượt 100000
CALL convert_to_columnstore('_timescaledb_internal._hyper_1_3_chunk');       -- status về 1
```

Quan sát: như mục 4. Sau lần nén lại cuối, bảng nén có 451 lô và 432 001 hàng.

### Lab 5 — Continuous aggregate

```sql
-- tạo view như mục 5.1, rồi:
CALL refresh_continuous_aggregate('cond_hourly', '2026-12-01', '2026-12-07');
SELECT max(bucket) FROM cond_hourly;                           -- 06-12 23:00
ALTER MATERIALIZED VIEW cond_hourly SET (timescaledb.materialized_only = false);
SELECT max(bucket) FROM cond_hourly;                           -- 07-12 23:00
INSERT INTO conditions VALUES ('2026-12-05 03:10:05+00', 7, 50.0, 60);
SELECT n, mx FROM cond_hourly WHERE bucket = '2026-12-05 03:00+00' AND device_id = 7;  -- 360 | 25.5
CALL refresh_continuous_aggregate('cond_hourly', '2026-12-01', '2026-12-07');
-- cùng truy vấn: 361 | 50
SELECT drop_chunks('conditions', older_than => '2026-12-02'::timestamptz);
CALL refresh_continuous_aggregate('cond_hourly', '2026-12-01', '2026-12-07');
SELECT count(*) FROM cond_hourly WHERE bucket < '2026-12-02';   -- 1200 trước refresh, 0 sau
```

### Lab 6 — Đối chứng với partitioning thuần

```sql
CREATE TABLE cond_native (time timestamptz NOT NULL, device_id int NOT NULL, temperature float8)
  PARTITION BY RANGE (time);
CREATE TABLE cond_native_1203 PARTITION OF cond_native FOR VALUES FROM ('2026-12-03') TO ('2026-12-04');
INSERT INTO cond_native VALUES ('2026-12-09 10:00+00', 1, 20);   -- ERROR: no partition of relation ... found for row
ALTER TABLE cond_native ADD CONSTRAINT nu UNIQUE (device_id);     -- ERROR: ... must include all partitioning columns
```

---

## 10. Hiểu lầm thường gặp

> [!question]- "Hypertable là declarative partitioning được bọc lại?"
> Không. Trong lab, bảng cha có `relkind 'r'` và chunk là bảng con kế thừa với `CHECK`. Định tuyến ghi và loại chunk do mã của extension làm.

> [!question]- "Columnstore là một storage engine riêng như Parquet?"
> Không. Mỗi lô là một hàng trong một bảng heap PostgreSQL, mảng nén nằm ở TOAST. Vì thế nó có MVCC, WAL và replication như mọi bảng.

> [!question]- "Dữ liệu đã nén thì chỉ đọc?"
> Vẫn ghi được. Nhưng đơn vị sửa là lô 1000 hàng và có trần 100 000 tuple giải nén mỗi transaction.

> [!question]- "`segmentby` chủ yếu để nén tốt hơn?"
> Trong lab nó chỉ đổi tỷ lệ từ 7,9 lên 8,1. Thứ đổi nhiều là đường đọc: 7 buffer thay vì 200 cho truy vấn theo thiết bị.

> [!question]- "Continuous aggregate luôn cập nhật tới hiện tại?"
> Mặc định từ 2.13 là không: view chỉ trả phần đã vật chất hoá. Phải đặt `materialized_only = false`, và ngay cả khi đó dữ liệu trễ trước watermark vẫn chờ refresh. [T3]

> [!question]- "Có TimescaleDB thì khỏi lo khoá chính?"
> Khoá duy nhất vẫn phải chứa cột thời gian, giống hệt bảng phân vùng thuần. Tính duy nhất theo `id` đơn lẻ phải bảo đảm bằng cách khác.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Chunk 1 ngày, 200 thiết bị, mỗi thiết bị một điểm mỗi phút, `segmentby device_id`. Mỗi thiết bị có bao nhiêu lô mỗi chunk, mỗi lô bao nhiêu hàng? Có vấn đề gì?
> 1440 hàng mỗi thiết bị mỗi ngày, thành 2 lô: 1000 và 440. Chấp nhận được nhưng lô thứ hai chưa đầy. Nếu chu kỳ là 15 phút (96 hàng mỗi ngày) thì mỗi lô chỉ 96 hàng: nên tăng khoảng chunk lên 7 ngày hoặc hơn để lô đầy hơn.

> [!question]- Câu 2. Vì sao truy vấn `WHERE time > now() - interval '1 hour'` vẫn loại được chunk dù `now()` không phải hằng số?
> Nút `ChunkAppend` đánh giá biểu thức lúc khởi động thực thi rồi loại các chunk có khoảng không giao. `constraint_exclusion` của PostgreSQL thì không làm được vì chỉ chạy lúc lập kế hoạch. [PG1]

> [!question]- Câu 3. `UPDATE conditions SET humidity = 0 WHERE time = '...'` (không có `device_id`) trên chunk `segmentby device_id` có 50 thiết bị. Ước lượng số tuple bị giải nén.
> Không có điều kiện segmentby nên phải xét lô của mọi thiết bị; min/max thời gian giữ lại một lô cho mỗi thiết bị: khoảng 50 lô × 1000 = 50 000 tuple, dưới trần 100 000 nhưng vẫn là 50 000 hàng ghi vào rowstore để sửa 50 hàng.

> [!question]- Câu 4. Một job nạp bù ghi 10 triệu hàng rải trên 30 ngày đã nén, mỗi lần commit 1000 hàng. Chuyện gì xảy ra với continuous aggregate theo giờ?
> Mỗi transaction ghi một bản ghi invalidation (min, max). Nếu 1000 hàng của một transaction trải rộng nhiều ngày thì cả khoảng đó bị đánh dấu. Lần refresh sau phải tính lại gần như toàn bộ 30 ngày, với điều kiện cửa sổ refresh bao phủ. Nên nạp bù theo thứ tự thời gian để mỗi transaction chỉ chạm một khoảng hẹp.

> [!question]- Câu 5. Retention 30 ngày trên bảng gốc, chính sách refresh có `start_offset = 60 ngày`. Hậu quả?
> Mỗi lần refresh xét lại vùng 30–60 ngày trước, nơi dữ liệu thô đã bị xoá. Nếu vùng đó có bản ghi invalidation hoặc bị refresh tay, hàng tổng hợp bị xoá theo. Retention phải dài hơn `start_offset`.

> [!question]- Câu 6. Bảng nén có 450 hàng, heap chính 64 kB, TOAST 3,5 MB. Vì sao `Seq Scan` trên bảng nén để lọc theo `_ts_meta_*` lại rẻ?
> Vì quét tuần tự chỉ đọc heap chính 64 kB chứa siêu dữ liệu; các mảng nén ở TOAST chỉ được đọc cho những lô vượt qua bộ lọc.

---

## 12. Checklist thực hành

- [ ] Biết `chunk_interval` của từng hypertable, số chunk hiện có, và index của chunk mới nhất có vừa 25% bộ nhớ không.
- [ ] Mọi truy vấn trong đường nóng có điều kiện thời gian; đã xem `EXPLAIN` để đếm chunk.
- [ ] Đã kiểm `timescaledb_information.jobs`: biết chính sách columnstore nào đang chạy và `compress_after` bao nhiêu.
- [ ] `segmentby` khớp với cột lọc bằng dấu bằng phổ biến nhất; đã đo độ đầy trung bình của lô.
- [ ] Đã xem `pg_column_size()` theo cột trên bảng `_compressed` để biết cột nào chiếm dung lượng.
- [ ] Không có job nào `UPDATE`/`DELETE` dữ liệu đã nén mà thiếu cột segmentby và khoảng thời gian.
- [ ] Mỗi continuous aggregate: đã quyết định `materialized_only`, `start_offset` lớn hơn độ trễ dữ liệu, và retention của bảng gốc dài hơn `start_offset`.
- [ ] Khoá duy nhất của hypertable chứa cột thời gian; có phương án cho tính duy nhất nghiệp vụ.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen]] · TS-03 Prometheus TSDB và InfluxDB (dự kiến)

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Phiên bản 2.32.1; 2.31 thêm `move_to_columnstore()`; 2.32.0 bật AIC mặc định | TR |
| Thuật toán theo kiểu dữ liệu; AIC chọn một trong sáu cách cho từng khối | T1 |
| `chunk_interval` mặc định 7 ngày; quy tắc 25% bộ nhớ và ví dụ 64 GB; quá khoảng 1000 chunk; `set_chunk_time_interval()` chỉ áp cho chunk mới | T2 |
| Hypertable vật chất hoá; ngưỡng invalidation; engine hai transaction; khoảng invalidation theo transaction; real-time tắt mặc định từ 2.13; hỗ trợ hàm tổng hợp, JOIN, xếp tầng; bỏ định dạng cũ ở 2.25 | T3 |
| Retention bỏ cả chunk; cảnh báo refresh trên vùng đã xoá; chuỗi vòng đời mẫu | T4 |
| Lô tới 1000 giá trị mỗi cột; chunk skipping; vectorized execution; sparse index `bloom`/`minmax`; tổng hợp từ siêu dữ liệu | T5 |
| Các tuỳ chọn `ALTER TABLE` của columnstore; mặc định `orderby`; cách chọn `segmentby` mặc định; cấu hình theo từng chunk; có từ 2.18 | T6 |
| `CREATE TABLE ... WITH` tự tạo chính sách columnstore với `after` bằng `chunk_interval`; DML trên columnstore; khoá khi chuyển đổi và quy trình nạp bù; gợi ý chọn segmentby/orderby | T7 |
| Cột phân vùng tự nhận từ cột `timestamptz` đầu tiên; index mặc định trên cột phân vùng | T8 |
| Giới hạn khoá duy nhất; lỗi khi không có partition; partition pruning lúc lập kế hoạch và thực thi; `constraint_exclusion` chỉ lúc lập kế hoạch, mặc định `partition`, khuyến nghị khoảng 100 bảng con; vài nghìn partition; `DROP`/`DETACH` | PG1 |
| `TARGET_COMPRESSED_BATCH_SIZE 1000`; `DEFAULT_CHUNK_TIME_INTERVAL` 7 ngày; các bit `CHUNK_STATUS_COMPRESSED = 1`, `CHUNK_STATUS_COMPRESSED_PARTIAL = 8` | SRC |
| Cấu trúc catalog và bảng nén, mọi plan, mọi con số kích thước, số lô, buffer, thông báo lỗi | Tôi chạy trực tiếp trên PostgreSQL 16.16 + TimescaleDB 2.32.1 ngày 2026-12-23 |
| ◇ `MATERIALIZED VIEW` thuần chỉ làm mới toàn bộ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **TR** — TimescaleDB releases: https://github.com/timescale/timescaledb/releases
- **T1** — TigerData docs, *Compression methods*: https://www.tigerdata.com/docs/learn/columnar-storage/compression-methods
- **T2** — TigerData docs, *Sizing hypertable chunks*: https://www.tigerdata.com/docs/learn/hypertables/sizing-hypertable-chunks
- **T3** — TigerData docs, *About continuous aggregates*: https://www.tigerdata.com/docs/use-timescale/latest/continuous-aggregates/about-continuous-aggregates
- **T4** — TigerData docs, *Data lifecycle*: https://www.tigerdata.com/docs/learn/data-management/data-lifecycle
- **T5** — TigerData docs, *Hypercore*: https://www.tigerdata.com/docs/use-timescale/latest/hypercore/
- **T6** — TigerData docs, *ALTER TABLE (hypercore)*: https://www.tigerdata.com/docs/reference/timescaledb/hypercore/alter_table
- **T7** — TigerData docs, *Set up hypercore*: https://www.tigerdata.com/docs/build/columnar-storage/setup-hypercore
- **T8** — TigerData docs, *Creating and configuring hypertables*: https://www.tigerdata.com/docs/learn/hypertables/creating-and-configuring-hypertables/index.md
- **PG1** — PostgreSQL docs, *Table Partitioning*: https://www.postgresql.org/docs/current/ddl-partitioning.html
- **SRC** — Mã nguồn TimescaleDB, tag `2.32.1`: `src/guc.h`, `src/dimension.h`, `src/chunk.h` (đọc trong bản clone dùng để biên dịch)

> Lưu ý trung thực: (1) Lab dùng dữ liệu **tổng hợp** có nhiễu ngẫu nhiên; tỷ lệ nén 7,9–8,1 và 23,7 phản ánh dữ liệu đó, không phải kỳ vọng chung. (2) Tôi không chạy thử sparse index, chunk skipping, `move_to_columnstore()`, `direct_compress`, chính sách refresh tự động hay tiering; các phần đó mô tả theo tài liệu. (3) Trong plan với `now()` (7 chunk, khoảng thời gian chạm 2 chunk), dòng `Chunks excluded during startup` ghi 4 chứ không phải 5; tôi không truy nguyên được chunk còn lại bị loại ở bước nào. (4) Tên bảng `_hyper_N_M_chunk_compressed` và việc catalog `chunk` không còn cột `compressed_chunk_id` là quan sát trên 2.32.1; các bản cũ hơn tổ chức khác, nên script soi catalog viết cho bản cũ sẽ không chạy. (5) Tôi không đo thời gian lập kế hoạch với hàng nghìn chunk; mốc "khoảng 1000 chunk" là của tài liệu. (6) Bản biên dịch từ mã nguồn dùng giấy phép cộng đồng (`timescaledb.license = 'timescale'`); bản chỉ có phần Apache 2 không có columnstore và continuous aggregate ◇.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|TS-01 Bản chất dữ liệu time-series và nén]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|TS-03 Prometheus TSDB và InfluxDB]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|TS-01 Bản chất dữ liệu time-series và nén]] · [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|TS-03 Prometheus TSDB và InfluxDB]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
