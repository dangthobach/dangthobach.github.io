---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, olap, columnar, clickhouse, compression, codec, vectorized-execution, simd, late-materialization, learning]
aliases: [Columnar storage, Column store internals, ClickHouse codec, LowCardinality, Vectorized execution, Late materialization, PREWHERE]
---

# OLAP-01 — Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization

> **Bài này dành cho ai?** Bạn vững PostgreSQL (heap page, B-tree, MVCC) và đã nghe "column store nhanh cho phân tích", nhưng chưa nhìn thấy cơ chế: nhanh vì đâu, mỗi lớp đóng góp bao nhiêu, và ở đâu thì chính những lựa chọn đó khiến nó thua row store.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Columnar OLAP (xem vị trí trên [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài mở đầu của track OLAP; ví dụ và lab dùng ClickHouse, có đối chiếu ngắn với DuckDB và Parquet.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Lưu theo cột tiết kiệm I/O theo cơ chế nào, và tiết kiệm đó biến mất khi nào?
> 2. Vì sao `CODEC(Delta, LZ4)` nén timestamp tốt gấp hàng trăm lần `CODEC(LZ4)` dù vẫn là LZ4?
> 3. Gorilla sinh ra cho số thực, vì sao trên nhiều cột số thực nó lại thua ZSTD?
> 4. "Vector hoá" khác "mỗi lần một hàng" ở đâu, và đo được chênh lệch bao nhiêu?
> 5. PREWHERE và lazy materialization khác nhau thế nào, và khi nào PREWHERE không giảm được byte đọc?
> 6. Vì sao `SELECT *` theo khoá và `UPDATE` một hàng là điểm yếu cấu trúc của column store chứ không phải lỗi cài đặt?

> [!summary] TL;DR (7 dòng)
> 1. Column store lưu **mỗi cột thành một dãy giá trị liền nhau, nén riêng**. Truy vấn phân tích chỉ chạm vài cột nên bỏ qua phần lớn byte của bảng.
> 2. Giá trị cùng cột giống nhau hơn giá trị cùng hàng, nên nén tốt hơn. **Thứ tự sắp xếp** quyết định mức độ giống nhau đó.
> 3. Codec có hai lớp: **biến đổi** (Delta, DoubleDelta, Gorilla, T64, ALP…) làm dữ liệu đều đặn hơn, rồi **nén tổng quát** (LZ4, ZSTD) mới thu nhỏ thật. Chọn sai lớp một thì lớp hai vô ích.
> 4. `LowCardinality` là **dictionary encoding ở mức kiểu dữ liệu**: phép lọc và gom nhóm chạy trên chỉ số nguyên, không chạy trên chuỗi.
> 5. Thực thi **vector hoá** xử lý hàng chục nghìn giá trị mỗi lời gọi hàm; trong lab, hạ kích thước khối từ 65 409 xuống 1 làm cùng truy vấn chậm đi khoảng 2 800 lần.
> 6. **Late materialization** hoãn việc đọc cột tới khi biết chắc hàng nào còn sống: PREWHERE hoãn tới sau bộ lọc, lazy materialization hoãn tới sau `LIMIT`.
> 7. Cái giá: ghi và sửa từng hàng, đọc trọn một hàng theo khoá. Đó là việc của row store.

---

## 0. Ẩn dụ: sổ cái theo dòng và tủ hồ sơ theo mục

Một cửa hàng ghi mỗi đơn hàng thành **một dòng** trong sổ cái: mã đơn, khách, ngày, quốc gia, số tiền, ghi chú. Muốn xem trọn một đơn thì lật đúng một dòng. Muốn biết tổng tiền theo quốc gia thì phải lật **cả cuốn sổ**, mắt lướt qua mọi ghi chú dài dòng không liên quan.

Một kế toán khác xé sổ ra, dán **mỗi cột vào một cuộn giấy riêng**: cuộn "quốc gia", cuộn "số tiền", cuộn "ghi chú". Tính tổng tiền theo quốc gia giờ chỉ cần trải hai cuộn. Nhưng muốn xem trọn đơn số 4242 thì phải mở sáu cuộn và dò tới đúng vị trí ở từng cuộn; sửa một đơn là động vào sáu cuộn.

| Ở cửa hàng | Trong column store |
|---|---|
| Mỗi cột một cuộn giấy | Mỗi cột một file (hoặc một stream) trên đĩa |
| Cuộn "quốc gia" toàn chữ lặp lại, viết tắt được | Dictionary encoding, nén theo cột |
| Trải hai cuộn thay vì cả sổ | Column pruning: chỉ đọc cột truy vấn cần |
| Cộng cả một đoạn cuộn "số tiền" bằng máy tính bấm một lần | Thực thi vector hoá, SIMD |
| Chỉ mở cuộn "ghi chú" cho ba đơn lớn nhất | Late materialization |
| Xem trọn một đơn phải dò sáu cuộn | Point lookup đắt, `SELECT *` đắt |

---

## 1. Lưu theo cột: tiết kiệm đến từ đâu

![[Database-Mastery/assets/dbm-olap-01-row-store-vs-column-store.svg]]

### 1.1 Hai cách xếp cùng một bảng

Trong PostgreSQL, một heap page 8 KB chứa nhiều **tuple trọn vẹn**; đọc một cột của một hàng nghĩa là nạp cả page chứa hàng đó. Cách xếp này tối ưu cho thao tác "lấy/sửa hàng có khoá X": một lần tra index, một page.

Column store đảo trục: toàn bộ giá trị của cột `amount` nằm liền nhau, rồi tới toàn bộ giá trị của `country`. Trong ClickHouse, một *part* dạng Wide là một thư mục có **mỗi cột một file** `.bin` đã nén; part nhỏ (mặc định dưới 10 MB) gộp các cột vào một file để bớt số file. [C3] Mục 6 liệt kê thư mục thật của một part.

Hàng thứ *i* của bảng không còn là một vùng byte liền nhau mà là **vị trí thứ *i* trong mọi cột**. Bất biến cốt lõi của mọi column store: *các cột trong cùng một đơn vị lưu trữ (part, row group) có cùng số hàng và cùng thứ tự*. Nhờ đó "hàng thứ i" là một số nguyên dùng chung, không cần lưu khoá ở từng cột.

### 1.2 Ba nguồn tiết kiệm, tách bạch

1. **Column pruning.** Truy vấn dùng *k* trong *n* cột thì chỉ đọc *k* file. Với bảng `orders` trong lab (10 triệu hàng, 9 cột, có cột `payload` 200 byte), `sum(amount) WHERE country='VN'` đọc 90 MB; buộc đọc mọi cột là 2,73 GB.
2. **Nén theo cột.** Một cột chỉ có một kiểu và thường một miền giá trị hẹp, nên mật độ thông tin thấp hơn hẳn so với các byte xen kẽ nhiều kiểu trong một hàng.
3. **Thực thi trên mảng đồng nhất.** Vòng lặp trên mảng `UInt8[]` không có rẽ nhánh theo kiểu, không gọi hàm ảo cho từng giá trị, và trình biên dịch tự sinh mã SIMD được (mục 4).

Ba nguồn này **nhân** với nhau, và cũng **mất** độc lập với nhau: `SELECT *` mất nguồn 1; dữ liệu ngẫu nhiên mất nguồn 2; biểu thức phải chạy từng hàng mất nguồn 3.

### 1.3 Thứ tự sắp xếp là tham số nén quan trọng nhất

Codec nào cũng khai thác **sự giống nhau giữa các giá trị kề nhau**. Giá trị nào kề nhau do thứ tự vật lý của hàng quyết định, mà trong ClickHouse thứ tự đó là `ORDER BY` của bảng. Trong lab, bảng sắp theo `(customer_id, created_at)`:

| Cột | Chưa nén | Đã nén | Vì sao |
|---|---|---|---|
| `customer_id` (đứng đầu khoá sắp xếp) | 38,15 MiB | 1,0 MiB | Các giá trị bằng nhau nằm thành dải dài |
| `order_id` (ngẫu nhiên so với khoá) | 76,29 MiB | 28,66 MiB | Kề nhau không liên quan gì nhau |
| `created_at` (đứng thứ hai trong khoá) | 38,15 MiB | 30,61 MiB | Chỉ tăng dần trong phạm vi một `customer_id`, tức vài chục hàng |

Cùng kiểu số nguyên 4 byte, cùng engine, tỉ lệ nén chênh nhau hơn 30 lần chỉ vì vị trí trong khoá sắp xếp. Bài OLAP-02 quay lại chủ đề này từ phía index.

### 1.4 Đối chiếu nhanh: Parquet và DuckDB

- **Parquet** là *định dạng file* columnar: file chia thành các **row group**, mỗi row group có một **column chunk** cho từng cột, và metadata nằm **cuối file** kèm vị trí bắt đầu của mọi column chunk. [P1] Nó không có engine, không có merge nền: một file ghi xong là bất biến.
- **DuckDB** là engine columnar nhúng, lưu dữ liệu theo **row group** tương đương row group của Parquet, và dùng họ nén "nhẹ" chọn theo dữ liệu: constant, RLE, bit packing, frame of reference, dictionary, FSST, ALP, Chimp… [D1]
- **ClickHouse MergeTree** thêm vào ý tưởng chung đó hai thứ: dữ liệu **được sắp theo khoá** trong mỗi part, và **merge nền** gộp part nhỏ thành part lớn (chi tiết ở OLAP-02).

Ba hệ cùng một nguyên lý; khác nhau ở đơn vị ghi, có sắp xếp toàn cục hay không, và ai chịu trách nhiệm gộp file.

---

## 2. Codec: biến đổi trước, nén sau

![[Database-Mastery/assets/dbm-olap-01-chuoi-codec.svg]]

### 2.1 Đơn vị nén là block, không phải cả cột

Một cột không được nén thành một khối duy nhất; nó được cắt thành các **compressed block** độc lập để có thể nhảy vào giữa cột mà không giải nén từ đầu. Bài báo VLDB 2024 của ClickHouse mô tả việc đọc/ghi diễn ra ở mức block (mặc định khoảng 1 MB), và mỗi cột kèm một bảng ánh xạ từ granule sang *vị trí block nén* và *vị trí bên trong block sau khi giải nén*. [C3] Trong lab tôi đọc trực tiếp header các block của một cột `UInt64`: mỗi block có 16 byte checksum, 1 byte mã phương thức, kích thước nén và kích thước gốc; phần lớn block có kích thước gốc đúng 65 536 byte.

### 2.2 Codec tổng quát

| Codec | Đặc điểm | Ghi chú mặc định |
|---|---|---|
| `NONE` | Không nén | Có ích khi dữ liệu đã ngẫu nhiên hoặc đã nén sẵn |
| `LZ4` | Tìm chuỗi byte lặp trong cửa sổ gần; giải nén rất nhanh | Dùng cho part MergeTree nhỏ [C1] |
| `LZ4HC(level)` | LZ4 nén kỹ hơn, giải nén vẫn nhanh | Mức mặc định 9 [C1] |
| `ZSTD(level)` | LZ77 + mã hoá entropy; tỉ lệ cao hơn, CPU nhiều hơn | Mức 1–22, viết `ZSTD` không tham số là mức 1 [C1] |

### 2.3 Codec chuyên biệt

| Codec | Làm gì | Hợp với | Nguồn |
|---|---|---|---|
| `Delta` | Thay mỗi giá trị bằng hiệu với giá trị trước | Số tăng đều, id, timestamp. Chỉ là tiền xử lý, **không dùng một mình** | [C1] |
| `DoubleDelta` | Lưu hiệu của các hiệu | Dãy đơn điệu bước gần cố định (timestamp định kỳ) | [C1], Gorilla paper |
| `Gorilla` | XOR giá trị thực với giá trị trước, ghi phần bit khác | Số thực đổi chậm | [C1], Gorilla paper mục 4.1 |
| `ALP` | Biến số thực "gốc thập phân" thành số nguyên rồi nén | `Float32`/`Float64`; tài liệu gọi là lựa chọn tốt nhất cho số thực trong đa số trường hợp | [C1] |
| `T64` | Cắt các bit cao không dùng của số nguyên | Số nguyên miền hẹp | [C1] |
| `GCD` | Chia cho ước chung lớn nhất | Số là bội của một bước; chỉ là tiền xử lý | [C1] |
| `FPC` | Dự đoán giá trị thực kế tiếp, ghi phần sai lệch | Số thực | [C1] |

`DoubleDelta` và `Gorilla` chính là hai nửa của thuật toán nén trong Gorilla TSDB của Facebook: nửa thứ nhất cho timestamp, nửa thứ hai cho giá trị đo. [C1]

**Vì sao phải nối chuỗi.** Hầu hết codec chuyên biệt không làm dữ liệu nhỏ đi bao nhiêu; chúng làm dữ liệu **đều đặn** hơn để codec tổng quát phía sau tìm được chuỗi lặp. Tài liệu vì thế khuyên ghép dạng `CODEC(Delta, ZSTD)`. [C1] Thứ tự trong `CODEC(...)` là thứ tự áp dụng khi ghi.

### 2.4 Số đo thật

5 triệu hàng, mỗi giây một điểm đo, nhiệt độ làm tròn một chữ số thập phân có nhiễu, 50 trạm đo (lab 1 ở mục 6):

| Cột | Codec | Chưa nén | Đã nén | Tỉ lệ |
|---|---|---|---|---|
| timestamp | `NONE` | 19,07 MiB | 19,08 MiB | 1,0 |
| timestamp | `LZ4` | 19,07 MiB | 19,16 MiB | 1,0 |
| timestamp | `ZSTD(3)` | 19,07 MiB | 12,69 MiB | 1,5 |
| timestamp | `Delta, LZ4` | 19,07 MiB | 97 KiB | 201 |
| timestamp | `DoubleDelta, LZ4` | 19,07 MiB | 23 KiB | 843 |
| timestamp | `DoubleDelta` (một mình) | 19,07 MiB | 622 KiB | 31 |
| nhiệt độ | `LZ4` | 38,15 MiB | 13,18 MiB | 2,9 |
| nhiệt độ | `ZSTD(3)` | 38,15 MiB | 5,95 MiB | 6,4 |
| nhiệt độ | `Gorilla, LZ4` | 38,15 MiB | 14,09 MiB | 2,7 |
| nhiệt độ | `FPC, LZ4` | 38,15 MiB | 13,26 MiB | 2,9 |
| nhiệt độ | `ALP, LZ4` | 38,15 MiB | 2,80 MiB | 13,6 |
| số đếm 0–999 | `LZ4` | 38,15 MiB | 14,91 MiB | 2,6 |
| số đếm 0–999 | `T64, LZ4` | 38,15 MiB | 6,02 MiB | 6,3 |

Ba điều rút ra:

- LZ4 trên timestamp tăng đều **không nén được gì** (còn to hơn bản gốc vì header): mỗi giá trị 4 byte khác giá trị trước ở byte thấp, không có chuỗi lặp đủ dài. Sau `Delta`, cả cột là một dãy `01 00 00 00` lặp lại, và LZ4 nén gần như tuyệt đối.
- `DoubleDelta` một mình đã nén 31 lần vì nó tự mã hoá theo bit, nhưng đầu ra vẫn còn cấu trúc lặp, nên thêm LZ4 phía sau thu nhỏ tiếp 27 lần nữa.
- `Gorilla` thua `ZSTD(3)` trên dữ liệu này. Nguyên nhân ở mục 7, vấn đề 1.

---

## 3. LowCardinality: dictionary encoding thành kiểu dữ liệu

`LowCardinality(String)` thay cột chuỗi bằng **một từ điển các giá trị khác nhau** và **một cột chỉ số nguyên** trỏ vào từ điển. Trong part Wide của lab, cột `site_lc` tạo đúng hai stream trên đĩa: `site_lc.dict.bin` (247 byte, 50 chuỗi) và `site_lc.bin` (chỉ số). Kích thước trước nén giảm từ 70,57 MiB xuống 4,78 MiB, tức xấp xỉ 1 byte mỗi hàng.

Khác với nén tổng quát, dictionary encoding **giữ nguyên khi tính toán**:

- Lọc `status = 'PAID'`: tra hằng số trong từ điển một lần, rồi so sánh chỉ số nguyên trên cả cột.
- `GROUP BY status`: băm chỉ số nguyên thay vì băm chuỗi.
- Chỉ khi trả kết quả mới tra ngược từ điển lấy chuỗi.

Trong lab, đếm theo `status = 'PAID'` trên 10 triệu hàng mất 0,032 s một luồng; ép về chuỗi trước khi so sánh (`toString(status) = 'PAID'`) mất 0,062 s.

Tài liệu đưa ra ngưỡng kinh nghiệm: dưới khoảng **10 000** giá trị khác nhau thì `LowCardinality` thường hiệu quả hơn cả về đọc lẫn lưu; trên khoảng **100 000** thì có thể tệ hơn kiểu thường. Với chuỗi, tài liệu khuyên dùng `LowCardinality` thay cho `Enum` vì linh hoạt hơn mà hiệu quả tương đương hoặc tốt hơn. [C5]

Cơ chế tương ứng ở các hệ khác: Parquet và DuckDB áp dictionary như **một phương án nén trong từng đơn vị lưu trữ**, engine tự chọn [D1]; ClickHouse đưa nó lên thành **kiểu dữ liệu do người thiết kế schema chọn**, đổi lại toàn bộ đường thực thi biết mình đang cầm chỉ số.

---

## 4. Thực thi vector hoá và SIMD

### 4.1 Từ "mỗi lần một hàng" tới "mỗi lần một khối"

Executor kinh điển theo mô hình Volcano: mỗi toán tử có hàm `next()` trả **một hàng**; toán tử cha gọi con, con gọi cháu. Với 10 triệu hàng và 5 toán tử là 50 triệu lời gọi hàm ảo, mỗi lời gọi kèm việc diễn giải kiểu dữ liệu. Chi phí *diễn giải* lấn át chi phí *tính toán*.

Engine vector hoá (dòng MonetDB/X100) giữ nguyên cây toán tử nhưng mỗi `next()` trả **một khối gồm nhiều hàng**, biểu diễn bằng một mảng cho mỗi cột. ClickHouse theo đúng mô hình này. [C3] Hệ quả:

- Chi phí gọi hàm và rẽ nhánh theo kiểu được **chia cho kích thước khối**.
- Vòng lặp trong cùng là `for i in 0..n: out[i] = a[i] + b[i]` trên mảng kiểu cố định, đúng dạng trình biên dịch tự vector hoá.
- Một khối cỡ vài chục nghìn giá trị 1–8 byte nằm gọn trong CPU cache.

Trong bản tôi chạy, `max_block_size` (số hàng tối đa của một khối khi đọc bảng) là 65 409. Mô tả tích hợp của setting này nêu đúng đánh đổi: khối quá nhỏ thì chi phí cố định mỗi khối lộ ra; khối quá lớn thì tốn bộ nhớ khi nhiều luồng đọc nhiều cột, mất tính cục bộ của cache và làm truy vấn có `LIMIT` chậm trả hàng đầu tiên. [S]

**Đo:** `SELECT sum(items) FROM orders` (10 triệu hàng `UInt8`), một luồng:

| `max_block_size` | Thời gian |
|---|---|
| 65 409 (mặc định của bản lab) | 0,015 s |
| 64 | 0,995 s |
| 1 | 41,8 s |

Cùng dữ liệu, cùng kế hoạch, cùng số byte đọc (10 MB). Khác biệt khoảng 2 800 lần hoàn toàn là chi phí điều phối mỗi khối: đó chính là thứ một executor "mỗi lần một hàng" phải trả.

### 4.2 SIMD và chọn mã lúc chạy

SIMD cho một lệnh CPU xử lý nhiều phần tử: một thanh ghi AVX2 256 bit chứa 32 giá trị `UInt8`. Theo bài báo, các kernel nóng của ClickHouse được biên dịch thành nhiều biến thể (không vector hoá, AVX2 tự vector hoá, AVX-512 viết tay); lúc chạy engine hỏi `cpuid` rồi chọn bản nhanh nhất mà CPU hỗ trợ. Yêu cầu tối thiểu là SSE 4.2. [C3]

Song song hoá có ba tầng lồng nhau: phần tử dữ liệu trong một thanh ghi (SIMD), các khối trên nhiều luồng, và các shard trên nhiều máy. [C3]

### 4.3 Biên dịch biểu thức

Với biểu thức ghép nhiều phép tính, ClickHouse có thể dùng LLVM gộp các toán tử kề nhau thành một hàm máy, tránh tạo cột trung gian. Việc biên dịch chỉ khởi động khi cùng một biểu thức đã được thực thi quá một số lần cấu hình được, và mã sinh ra được cache. [C3] Trong bản lab, `compile_expressions = 1` và `min_count_to_compile_expression = 3`.

### 4.4 Hash table chuyên biệt

`GROUP BY` và `JOIN` là nơi vector hoá thuần tuý khó nhất, vì băm là truy cập ngẫu nhiên. ClickHouse xử lý bằng cách có hơn 30 biến thể hash table sinh từ một khuôn chung (tính tới tháng 3/2024) và chọn theo kiểu khoá, số khoá dự đoán: bảng tra trực tiếp cho khoá ít giá trị, bảng riêng cho chuỗi, bố cục hai tầng gồm 256 bảng con cho tập khoá lớn. [C3]

---

## 5. Late materialization: đọc càng muộn càng tốt

![[Database-Mastery/assets/dbm-olap-01-vector-hoa-late-materialization.svg]]

"Materialize" một cột nghĩa là thật sự đọc, giải nén và dựng mảng giá trị của nó trong bộ nhớ. Vì các cột độc lập trên đĩa, engine được quyền **chọn thời điểm** cho từng cột. Nguyên tắc: hoãn cột đắt (rộng, nhiều byte) tới khi tập hàng cần đọc đã nhỏ nhất.

### 5.1 PREWHERE: hoãn tới sau bộ lọc

Với PREWHERE, ClickHouse đọc trước **chỉ những cột cần cho điều kiện**, tính điều kiện, rồi mới đọc các cột còn lại, và chỉ ở những khối có ít nhất một hàng thoả. [C4] Mặc định ClickHouse **tự chuyển** điều kiện phù hợp từ `WHERE` sang `PREWHERE`; tắt bằng `optimize_move_to_prewhere = 0`. Chỉ họ MergeTree hỗ trợ. [C4]

Kế hoạch thật trên bản lab cho `WHERE country = 'VN' AND items = 7`:

```
ReadFromMergeTree (lab.orders)
  Parts: 1 | Granules: 1221
  Prewhere filter column: country = 'VN' AND items = 7
```

Hai chi tiết đáng nhớ:

- Đơn vị "bỏ qua" là **khối/granule**, không phải hàng. Điều này dẫn thẳng tới vấn đề hóc búa số 3.
- PREWHERE được tính **trước `FINAL`**. Với các engine gộp hàng theo khoá (bài OLAP-03), lọc trước khi gộp trên cột không thuộc khoá sắp xếp có thể cho kết quả khác với lọc sau khi gộp; vì thế việc tự chuyển sang PREWHERE khi có `FINAL` cần bật thêm `optimize_move_to_prewhere_if_final`. [C4]

### 5.2 Lazy materialization: hoãn tới sau LIMIT

Mẫu truy vấn "top-N theo một cột, trả về vài cột rộng" không có bộ lọc để PREWHERE bám vào. Lazy materialization xử lý nó: engine chỉ đọc cột cần cho sắp xếp, sắp xếp, áp `LIMIT`, rồi mới đọc các cột còn lại **cho đúng N hàng sống sót**. [C6] Kế hoạch thật trên bản lab:

```
JoinLazyColumnsStep
├── Limit (preliminary LIMIT)
│   └── Sorting (Sorting for ORDER BY)
│       └── ReadFromMergeTree (lab.orders)
└── LazilyReadFromMergeTree
```

Điều kiện để làm được: mỗi hàng phải mang theo một **địa chỉ vật lý** (part nào, hàng thứ mấy) xuyên qua các bước sắp xếp, để cuối cùng nhảy đúng tới nó. Trong kế hoạch trên, đó là bước "Calculate global row index". Tối ưu này không áp dụng khi `LIMIT` lớn hơn `query_plan_max_limit_for_lazy_materialization` hoặc dùng `LIMIT ... WITH TIES`. [S]

Các tầng giảm I/O xếp chồng lên nhau theo thứ tự: primary index bỏ granule theo khoá → PREWHERE lọc trên cột ngoài khoá → lazy materialization hoãn cột không tham gia lọc và sắp xếp. [C6] Bài viết giới thiệu tính năng báo cáo một truy vấn top-N trên 150 triệu hàng giảm từ 219 s xuống 0,139 s ở cache lạnh. [C6]

---

## 6. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 bằng **chdb 4.6.0** (ClickHouse nhúng trong Python, engine báo `v26.12.1.1-stable`), 2 vCPU Intel Xeon có AVX2 và AVX-512, đĩa cục bộ. Đây là bản nhúng, không phải `clickhouse-server`: một số mặc định có thể khác bản server. Thời gian đo một lần, cache hệ điều hành ấm; hãy coi là bậc độ lớn, không phải benchmark.

### Lab 1 — So codec trên cùng dữ liệu

```sql
CREATE TABLE lab.codec (
  ts_raw DateTime CODEC(NONE), ts_lz4 DateTime CODEC(LZ4), ts_zstd DateTime CODEC(ZSTD(3)),
  ts_delta DateTime CODEC(Delta, LZ4), ts_dd DateTime CODEC(DoubleDelta, LZ4), ts_dd_only DateTime CODEC(DoubleDelta),
  temp_lz4 Float64 CODEC(LZ4), temp_zstd Float64 CODEC(ZSTD(3)), temp_gor Float64 CODEC(Gorilla, LZ4),
  temp_alp Float64 CODEC(ALP, LZ4), temp_fpc Float64 CODEC(FPC, LZ4),
  site_str String CODEC(LZ4), site_lc LowCardinality(String) CODEC(LZ4),
  cnt_lz4 UInt64 CODEC(LZ4), cnt_t64 UInt64 CODEC(T64, LZ4)
) ENGINE = MergeTree ORDER BY ts_raw SETTINGS min_bytes_for_wide_part = 0;

INSERT INTO lab.codec
SELECT toDateTime('2026-01-01 00:00:00') + number AS t, t, t, t, t, t,
       round(20 + 5 * sin(number / 5000) + (rand() % 10) / 10, 1) AS x, x, x, x, x,
       concat('site-', toString(rand() % 50)) AS s, s,
       rand() % 1000 AS c, c
FROM numbers(5000000);

OPTIMIZE TABLE lab.codec FINAL;

SELECT name, compression_codec,
       formatReadableSize(data_compressed_bytes)   AS compressed,
       formatReadableSize(data_uncompressed_bytes) AS uncompressed
FROM system.columns WHERE database = 'lab' AND table = 'codec';
```

Kết quả là bảng ở mục 2.4.

### Lab 2 — Nhìn thư mục của một part Wide

```sql
SELECT path FROM system.parts WHERE database = 'lab' AND table = 'codec' AND active;
```

Liệt kê thư mục đó, tôi thấy (rút gọn):

```
ts_delta.bin        ts_delta.cmrk2        -- dữ liệu nén và mark của một cột
site_str.bin        site_str.size.bin     -- String tách stream độ dài riêng
site_lc.bin         site_lc.dict.bin      -- LowCardinality: chỉ số và từ điển
primary.cidx        columns.txt   count.txt   checksums.txt
default_compression_codec.txt   serialization.json   columns_substreams.txt
```

Một cột logic có thể là **nhiều stream vật lý**. Hệ quả thú vị: trên bản lab, `sum(length(payload))` được kế hoạch viết lại thành `sum(payload.size)` và chỉ đọc stream độ dài, không đọc nội dung chuỗi.

### Lab 3 — Column pruning và PREWHERE

Bảng `lab.orders`: 10 triệu hàng, `ORDER BY (customer_id, created_at)`, có `note` 40 byte và `payload` 200 byte ngẫu nhiên. Số "byte đọc" lấy từ trường `statistics` của định dạng `JSON` (tính theo dữ liệu đã giải nén).

| Truy vấn | Hàng đọc | Byte đọc | Thời gian |
|---|---|---|---|
| `sum(amount)` | 10 000 000 | 80 MB | 0,089 s |
| `sum(amount) WHERE country='VN'` | 10 000 000 | 90 MB | 0,36 s |
| đọc mọi cột (`WHERE NOT ignore(*)`) | 10 000 000 | 2,73 GB | 5,84 s |
| `sum(cityHash64(payload)) WHERE order_id = 4242`, PREWHERE bật | 10 000 000 | 81,7 MB | 0,070 s |
| như trên, `optimize_move_to_prewhere = 0` | 10 000 000 | 2,11 GB | 2,24 s |
| `sum(cityHash64(payload)) WHERE country='VN' AND items=7`, PREWHERE bật | 10 000 000 | 2,05 GB | 3,06 s |
| như trên, PREWHERE tắt | 10 000 000 | 2,05 GB | 2,30 s |
| `sum(cityHash64(payload)) WHERE customer_id = 4242` (theo khoá sắp xếp) | 8 192 | 1,7 MB | 0,007 s |

Các phép đo PREWHERE chạy với `use_query_condition_cache = 0` để lần chạy sau không hưởng kết quả lần trước.

### Lab 4 — Kích thước khối

```sql
SELECT sum(items) FROM lab.orders SETTINGS max_threads = 1;                       -- 0,015 s
SELECT sum(items) FROM lab.orders SETTINGS max_threads = 1, max_block_size = 64;  -- 0,995 s
SELECT sum(items) FROM lab.orders SETTINGS max_threads = 1, max_block_size = 1;   -- 41,8 s
```

### Lab 5 — Lazy materialization

```sql
EXPLAIN SELECT order_id, payload FROM lab.orders ORDER BY amount DESC LIMIT 5;
```

Kế hoạch có `JoinLazyColumnsStep` và `LazilyReadFromMergeTree` như ở mục 5.2. Với `LIMIT 3`, bật tối ưu: 85 MB đọc, 0,127 s. Tắt (`query_plan_optimize_lazy_materialization = 0`): 0,223 s, nhưng thống kê chỉ báo 327 680 hàng và 30 MB đọc, tức bản này còn một tối ưu top-N khác đã cắt bớt việc đọc. Tôi **chưa xác định** được đó là tối ưu nào, nên không dùng cặp số này để kết luận về mức lợi của lazy materialization.

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — Codec "đúng sách" mà nén tệ hơn codec tổng quát

**Hiện tượng.** Cột nhiệt độ `Float64` dùng `CODEC(Gorilla, LZ4)` chiếm 14,09 MiB; cùng dữ liệu với `ZSTD(3)` chỉ 5,95 MiB; `LZ4` trần cũng chỉ 13,18 MiB.

**Nguyên nhân ở mức cơ chế.** Gorilla XOR biểu diễn bit IEEE 754 của hai giá trị kề nhau và chỉ ghi đoạn bit khác nhau. Nó hiệu quả khi hai giá trị kề nhau **giống nhau ở mức bit**: bằng hẳn nhau, hoặc chỉ khác vài bit thấp của mantissa. Nhưng `21.5` và `21.6` là hai số gần nhau về giá trị mà **xa nhau về bit**: `21.6` không biểu diễn chính xác trong nhị phân nên mantissa của nó là một dãy bit tuần hoàn dài, XOR với `21.5` cho ra hàng chục bit có nghĩa. Dữ liệu "làm tròn một chữ số thập phân có nhiễu" là trường hợp xấu điển hình. Đầu ra của Gorilla lại là dòng bit không thẳng hàng byte, khiến LZ4 phía sau mất luôn các chuỗi byte lặp mà nó vốn tìm được trên dữ liệu gốc.

**Hệ thống xử lý tới đâu.** ALP sinh ra đúng cho lớp dữ liệu này: nhận ra số thực vốn là số thập phân, nhân với luỹ thừa 10 để thành số nguyên, rồi nén số nguyên. Trên lab nó đạt 2,80 MiB. Bản tôi chạy còn có `enable_adaptive_codec_selection` (vấn đề 6): khi merge, engine tự thử nhiều codec cho cột **không khai báo** `CODEC` và giữ phương án nhỏ nhất. [S] Cột đã khai báo `CODEC` thì engine tôn trọng lựa chọn của bạn, kể cả khi nó tệ.

**Phát hiện và đo.** So `data_compressed_bytes` với `data_uncompressed_bytes` trong `system.columns` theo từng cột; cột nào tỉ lệ dưới 2 mà kiểu là số thì đáng nghi.

**Xử lý thực tế.** Tạo bảng thử có cùng một cột lặp lại với nhiều codec (như lab 1), nạp **dữ liệu thật theo đúng thứ tự sắp xếp thật**, rồi mới chốt. Đừng chọn codec theo tên kiểu dữ liệu.

### Vấn đề 2 — `LowCardinality` trên cột không hề low

**Hiện tượng.** Đổi một cột chuỗi sang `LowCardinality(String)` cho "tiết kiệm", sau đó insert chậm đi và dung lượng không giảm.

**Nguyên nhân.** Dictionary encoding trả hai chi phí cố định: lưu từ điển và tra/dựng từ điển khi ghi. Khi số giá trị khác nhau tiến gần số hàng, từ điển to gần bằng chính cột, chỉ số cần nhiều byte hơn, và mỗi khối ghi phải băm mọi chuỗi để tìm chỉ số. Lợi ích tính toán trên chỉ số cũng mất vì gần như mỗi hàng một chỉ số riêng. Bản lab có `low_cardinality_max_dictionary_size = 8192`: đây là giới hạn kích thước từ điển dùng chung khi ghi; mô tả đầy đủ hành vi khi vượt ngưỡng tôi **chưa đối chiếu** tài liệu (◇).

**Giới hạn còn lại.** Tài liệu chỉ cho ngưỡng kinh nghiệm 10 000 và 100 000 giá trị khác nhau [C5]; giữa hai ngưỡng là vùng phải đo.

**Phát hiện.** `SELECT uniqExact(col), count() FROM t` trước khi đổi kiểu. Với số nguyên và ngày giờ, `LowCardinality` trên kiểu vốn đã nhỏ thường vô ích, và ClickHouse chặn bằng `allow_suspicious_low_cardinality_types = 0` (giá trị trong bản lab).

**Xử lý thực tế.** Dùng cho mã trạng thái, mã quốc gia, tên dịch vụ, mã lỗi. Không dùng cho id, email, URL đầy đủ, nội dung tự do.

### Vấn đề 3 — PREWHERE lọc được 99% hàng mà byte đọc không giảm

**Hiện tượng.** `WHERE country = 'VN' AND items = 7` chỉ giữ khoảng 0,6% số hàng. Vậy mà bật hay tắt PREWHERE đều đọc 2,05 GB của cột `payload`. Trong khi `WHERE order_id = 4242` (một hàng) thì PREWHERE giảm từ 2,11 GB xuống 81,7 MB.

**Nguyên nhân ở mức cơ chế.** PREWHERE quyết định đọc cột còn lại theo **khối**, không theo hàng: khối nào có ít nhất một hàng thoả thì cột còn lại của khối đó vẫn phải được đọc và giải nén. [C4] Dữ liệu trong lab sắp theo `customer_id`, còn `country` và `items` phân bố ngẫu nhiên, nên mỗi granule 8 192 hàng chứa trung bình khoảng 51 hàng thoả. Không granule nào trống, không granule nào được bỏ. Với `order_id = 4242`, chỉ một granule có hàng thoả, 1 220 granule còn lại bỏ được.

Gốc rễ sâu hơn: giá trị trong một cột nén không định địa chỉ được theo từng hàng. Muốn lấy hàng thứ *i* của `payload` phải giải nén cả block chứa nó. Đơn vị nhỏ nhất bỏ qua được là block/granule.

**Giới hạn còn lại.** Mức lợi của PREWHERE phụ thuộc vào **độ tụ** của hàng thoả trong không gian vật lý, không phụ thuộc trực tiếp vào độ chọn lọc của điều kiện.

**Phát hiện.** `EXPLAIN indexes = 1` cho số granule được chọn; so byte đọc khi bật và tắt `optimize_move_to_prewhere`. Nếu hai số gần bằng nhau, hàng thoả đang rải đều.

**Xử lý thực tế.** Đưa cột lọc thường dùng vào khoá sắp xếp để hàng thoả tụ lại, hoặc dùng projection/skipping index (OLAP-02). Giảm `index_granularity` làm granule nhỏ hơn nhưng tăng kích thước index và mark; đó là đánh đổi, không phải thuốc chữa.

### Vấn đề 4 — Lấy trọn một hàng theo khoá: nơi column store thua về cấu trúc

**Hiện tượng.** `SELECT * FROM orders WHERE customer_id = 4242` trên ClickHouse trả về nhanh trong lab, nhưng trên bảng 300 cột và dưới tải hàng nghìn truy vấn mỗi giây, nó thua xa PostgreSQL.

**Nguyên nhân.** Một hàng trong column store là *n* vị trí ở *n* cột. Lấy trọn hàng nghĩa là với **mỗi cột**: tra mark, định vị block nén, đọc block, giải nén cả block, lấy một giá trị. Chi phí tỉ lệ với số cột và với kích thước block, không tỉ lệ với kích thước hàng. PostgreSQL trả cùng câu hỏi bằng một lần đi B-tree và một heap page 8 KB. Thêm nữa, index của MergeTree là index thưa: nó đưa bạn tới một granule 8 192 hàng chứ không tới một hàng (lab: truy vấn theo `customer_id` đọc đúng 8 192 hàng để lấy 48 hàng).

**Chiều ngược lại.** `sum(amount)` trên 10 triệu hàng ở lab mất 0,089 s vì chỉ đọc 80 MB liên tục. Row store phải đi qua mọi page của bảng (ở đây hàng gigabyte) và giải mã từng tuple. Mỗi bên thua đúng ở chỗ bên kia tối ưu.

**Ghi và sửa.** Chèn một hàng vào column store là nối thêm vào *n* file; sửa một giá trị giữa một block nén là viết lại block, và trong MergeTree là viết lại cả file cột của part (OLAP-03). Row store sửa tại chỗ trong một page và ghi WAL.

**Xử lý thực tế.** Giữ bản ghi gốc và các thao tác theo khoá ở OLTP; đẩy bản sao phục vụ phân tích sang column store. Khi bắt buộc tra theo khoá trên ClickHouse: chọn ít cột, đặt khoá tra vào đầu `ORDER BY`, và đừng kỳ vọng độ trễ kiểu OLTP ở độ đồng thời cao.

### Vấn đề 5 — Nén tốt hay không do thứ tự hàng, và thứ tự đó cũng là index

**Hiện tượng.** Hai bảng cùng schema, cùng dữ liệu, khác `ORDER BY`, chênh nhau vài lần dung lượng và vài chục lần thời gian truy vấn.

**Nguyên nhân.** Mục 1.3 cho thấy `customer_id` nén 38 lần vì đứng đầu khoá, còn `created_at` gần như không nén được vì trong mỗi khách chỉ có vài chục đơn. Khoá sắp xếp quyết định cùng lúc: (a) cột nào có dải giá trị lặp dài, (b) cột nào đơn điệu để Delta phát huy, (c) điều kiện lọc nào tụ hàng lại để bỏ granule. Ba mục tiêu này thường **xung đột**: sắp theo thời gian thì timestamp nén tuyệt vời và truy vấn theo khoảng thời gian nhanh, nhưng truy vấn theo khách phải quét hết.

**Giới hạn.** Mỗi part chỉ có một thứ tự vật lý. Muốn thứ tự thứ hai phải trả thêm dung lượng và chi phí ghi (projection, bảng phụ qua materialized view).

**Xử lý thực tế.** Quy tắc khởi đầu hay dùng: đặt cột **lực lượng thấp, hay lọc** lên trước, cột thời gian sau cùng; rồi đo nén từng cột bằng `system.columns` và đo truy vấn chính. Đây là quy tắc kinh nghiệm (◇), không phải định lý.

### Vấn đề 6 — "Mặc định là LZ4" không còn đúng hẳn, và tài liệu với thực nghiệm lệch nhau

**Hiện tượng.** Trong lab, cột `UInt64` không khai báo codec chứa dãy số liên tiếp: ngay sau `INSERT` chiếm đúng bằng cột `CODEC(LZ4)` (nén 2 lần). Sau `OPTIMIZE ... FINAL`, cột đó nhỏ hơn cả cột `CODEC(ZSTD(3))`: 4,7 MB so với 20,5 MB trên 160 MB dữ liệu gốc. Trong khi `system.parts.default_compression_codec` vẫn báo `LZ4`.

**Nguyên nhân.** Đọc byte phương thức trong header từng block nén: sau insert là `0x82` (LZ4); sau merge là `0x91` (chuỗi nhiều codec) với hai codec bên trong, mã `0x93` rồi `0x82` cho cột số nguyên và ngày giờ, `0x9c` rồi `0x82` cho cột số thực. Bản 26.12 có setting MergeTree `enable_adaptive_codec_selection = 1`: khi merge hoặc mutation, với cột dùng codec mặc định, engine thử codec mặc định, `NONE` và các codec chuyên biệt hợp kiểu, rồi giữ kết quả nhỏ nhất. Việc "định giá" chỉ làm trên một block trong mỗi `adaptive_codec_selection_period` block (mặc định 8), các block ở giữa dùng lại codec thắng. [S] Tôi suy ra `0x93` là T64 và `0x9c` là ALP từ ngữ cảnh; ánh xạ mã này **chưa đối chiếu** mã nguồn (◇).

**Mâu thuẫn tài liệu và thực nghiệm.** Trang codec hiện hành viết rằng mặc định là `ZSTD(3)`, part dưới 100 MiB lúc ghi dùng `LZ4` và merge sẽ nén lại bằng `ZSTD(3)`. [C1][C2] Trên bản nhúng tôi chạy, part 125 MB sau merge vẫn có `default_compression_codec = LZ4` và các block dùng LZ4 (kèm codec chuyên biệt do cơ chế adaptive chọn), không thấy ZSTD. Bài báo VLDB 2024 thì viết mặc định là LZ4. [C3] Cách hiểu hợp lý nhất: mặc định đã đổi theo phiên bản và còn phụ thuộc cấu hình `compression` của server mà bản nhúng không có. Tôi không khẳng định được hành vi của một `clickhouse-server` 26.12 cài mặc định.

**Xử lý thực tế.** Đừng suy luận từ tài liệu hay từ bài viết cũ. Trên đúng cụm của bạn: xem `default_compression_codec` trong `system.parts`, xem tỉ lệ nén từng cột trong `system.columns`, và nếu cần chắc chắn thì khai báo `CODEC` tường minh cho các cột lớn.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Column store nhanh vì nén tốt?"
> Nén chỉ là một trong ba nguồn. Ngay cả không nén, bỏ được cột không cần và chạy vòng lặp chặt trên mảng đồng nhất đã tạo khác biệt lớn. Lab 4 cho thấy chỉ riêng kích thước khối đã thay đổi thời gian 2 800 lần trên cùng số byte đọc.

> [!question]- "Cứ ZSTD mức cao là nén tốt nhất?"
> Không. Timestamp tăng đều: `ZSTD(3)` nén 1,5 lần, `Delta, LZ4` nén 201 lần. Biến đổi đúng trước khi nén quan trọng hơn sức mạnh của bộ nén.

> [!question]- "Delta là một thuật toán nén?"
> Delta không làm dữ liệu nhỏ đi: đầu ra dài bằng đầu vào. Nó chỉ biến dãy tăng dần thành dãy lặp lại để bộ nén phía sau làm việc. Tài liệu xếp nó vào nhóm chỉ tiền xử lý. [C1]

> [!question]- "PREWHERE chỉ đọc các hàng thoả điều kiện?"
> Nó đọc cột còn lại cho mọi **khối** còn ít nhất một hàng thoả. Hàng thoả rải đều thì gần như không tiết kiệm I/O (vấn đề 3).

> [!question]- "LowCardinality chỉ là một kiểu nén?"
> Nó là một biểu diễn dữ liệu mà engine tính toán trực tiếp trên đó: lọc và gom nhóm chạy trên chỉ số nguyên. Nén tổng quát thì phải giải nén xong mới tính được.

> [!question]- "Vector hoá nghĩa là dùng SIMD?"
> Vector hoá là xử lý theo khối để khấu hao chi phí diễn giải. SIMD là một tầng tăng tốc nữa bên trong vòng lặp của mỗi khối. Có engine vector hoá mà gần như không dùng SIMD tường minh, và ngược lại.

> [!question]- "Column store không làm được point lookup?"
> Làm được, nhưng chi phí tỉ lệ với số cột lấy ra và kích thước block nén, và index thưa chỉ dẫn tới granule. Chấp nhận được ở tần suất thấp, không thay được OLTP.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng 200 cột, truy vấn dùng 3 cột. Row store và column store khác nhau bao nhiêu byte đọc, giả sử các cột rộng bằng nhau và chưa tính nén?
> Row store đọc mọi page của bảng, tức 100% byte. Column store đọc 3/200 = 1,5%. Nén theo cột và bỏ granule theo index còn giảm tiếp.

> [!question]- Câu 2. Cột `event_time DateTime` trong bảng `ORDER BY (tenant_id, event_time)` với 5 tenant lớn. Nên thử codec nào trước, vì sao?
> `Delta` hoặc `DoubleDelta` rồi `LZ4`/`ZSTD`. Trong mỗi tenant, thời gian tăng dần trên những dải rất dài nên hiệu giữa hai giá trị kề nhau nhỏ và lặp lại. Nếu là 5 triệu tenant nhỏ thì mỗi dải chỉ vài hàng và lợi ích giảm mạnh.

> [!question]- Câu 3. Vì sao `CODEC(Gorilla)` trên cột giá tiền `Float64` dạng `19.99`, `24.50` thường thất vọng?
> Các số thập phân này không biểu diễn chính xác trong nhị phân, hai giá trị gần nhau vẫn khác nhau ở rất nhiều bit mantissa, nên XOR dài. Nên dùng `Decimal` (thực chất là số nguyên), hoặc ALP nếu buộc phải là số thực.

> [!question]- Câu 4. Truy vấn `WHERE flag = 1` giữ 1% số hàng nhưng PREWHERE không giảm byte đọc. Thay đổi nào ở phía lưu trữ giúp được?
> Làm hàng `flag = 1` tụ lại về mặt vật lý: đưa `flag` vào khoá sắp xếp, hoặc tạo projection sắp theo `flag`. Khi đó phần lớn granule không có hàng thoả và bị bỏ.

> [!question]- Câu 5. `max_block_size = 1` làm truy vấn chậm hàng nghìn lần dù số byte đọc không đổi. Thời gian đi đâu?
> Vào chi phí cố định mỗi khối: lời gọi hàm ảo giữa các toán tử, cấp phát và giải phóng cột, kiểm tra kiểu, cập nhật thống kê. Đó là chi phí diễn giải mà xử lý theo khối chia nhỏ cho hàng chục nghìn hàng.

> [!question]- Câu 6. Lazy materialization cần thông tin gì đi kèm mỗi hàng qua bước sắp xếp?
> Một địa chỉ vật lý của hàng (part và số thứ tự hàng trong part), để sau `LIMIT` nhảy lại đúng vị trí và đọc các cột bị hoãn.

---

## 10. Checklist thực hành

- [ ] Với mỗi bảng lớn, đã xem `system.columns` để biết cột nào chiếm dung lượng và tỉ lệ nén từng cột.
- [ ] Cột timestamp và id tăng dần đã thử `Delta`/`DoubleDelta`; cột số thực đã thử `ALP` và `ZSTD`, đo trên dữ liệu thật.
- [ ] Cột chuỗi dưới khoảng 10 000 giá trị khác nhau dùng `LowCardinality`; đã kiểm `uniqExact` trước khi đổi.
- [ ] Biết bản đang chạy dùng codec mặc định nào (`system.parts.default_compression_codec`) thay vì tin tài liệu.
- [ ] Truy vấn nóng không `SELECT *`; cột rộng chỉ xuất hiện khi thật cần.
- [ ] Đã so byte đọc khi bật/tắt `optimize_move_to_prewhere` cho các bộ lọc chính để biết PREWHERE có đang giúp.
- [ ] Không dùng ClickHouse làm nơi tra/sửa từng hàng tần suất cao.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track OLAP (MergeTree bên trong, sửa/xoá, replication, nạp dữ liệu) sẽ được nối từ hub.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Part là thư mục mỗi cột một file; part nhỏ (mặc định dưới 10 MB) gộp cột vào một file; granule 8192 hàng; đọc/ghi theo block khoảng 1 MB; ánh xạ granule → vị trí block nén và vị trí trong block | C3 |
| Danh sách codec tổng quát và chuyên biệt, mức mặc định `LZ4HC` 9, `ZSTD` mức 1 khi không tham số; Delta và GCD chỉ là tiền xử lý; DoubleDelta và Gorilla là hai thành phần của Gorilla TSDB; ALP được khuyên cho số thực; khuyến nghị nối codec chuyên biệt với codec tổng quát | C1 |
| Tài liệu hiện hành nói mặc định `ZSTD(3)`, part dưới 100 MiB dùng `LZ4` | C1, C2 |
| Bài báo nói mặc định LZ4 | C3 |
| Ngưỡng 10 000 / 100 000 của `LowCardinality`; khuyên dùng thay `Enum` cho chuỗi | C5 |
| Thực thi vector hoá kiểu MonetDB/X100; ba biến thể kernel SIMD chọn bằng `cpuid`; tối thiểu SSE 4.2; biên dịch LLVM theo số lần thực thi; ba tầng song song; hơn 30 biến thể hash table | C3 |
| PREWHERE đọc cột điều kiện trước, cột khác chỉ đọc ở khối có hàng thoả; tự chuyển từ `WHERE`; tương tác với `FINAL`; chỉ họ MergeTree | C4 |
| Cơ chế lazy materialization; thứ tự xếp chồng các tầng giảm I/O; số đo 219 s → 0,139 s | C6 |
| Điều kiện không áp dụng lazy materialization; đánh đổi của `max_block_size`; mô tả `enable_adaptive_codec_selection` và `adaptive_codec_selection_period` | S |
| Parquet: row group, column chunk, metadata cuối file | P1 |
| DuckDB: row group, danh sách phương pháp nén nhẹ | D1 |
| Phiên bản: 26.11 ngày 2026-11-24 | C7, C8 |
| Mọi con số ở mục 1.3, 2.4, 3, 4.1, 6, 7 | Tôi chạy trực tiếp trên chdb 4.6.0 / engine 26.12.1.1 ngày 2026-12-23 |
| ◇ Hành vi khi từ điển `LowCardinality` vượt `low_cardinality_max_dictionary_size`; ánh xạ mã codec `0x93`/`0x9c`; quy tắc "lực lượng thấp đứng trước" trong `ORDER BY`; mô tả mô hình Volcano; giải thích mức bit vì sao Gorilla kém trên số thập phân | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — ClickHouse docs, *Column compression codecs*: https://clickhouse.com/docs/reference/statements/create/table/codec
- **C2** — ClickHouse docs, `CREATE TABLE`: https://clickhouse.com/docs/sql-reference/statements/create/table
- **C3** — ClickHouse docs, *Architecture overview* (bản web của bài báo VLDB 2024 "ClickHouse — Lightning Fast Analytics for Everyone"): https://clickhouse.com/docs/academic_overview
- **C4** — ClickHouse docs, `PREWHERE`: https://clickhouse.com/docs/sql-reference/statements/select/prewhere
- **C5** — ClickHouse docs, `LowCardinality`: https://clickhouse.com/docs/sql-reference/data-types/lowcardinality
- **C6** — ClickHouse blog, *ClickHouse gets lazier (and faster): Introducing lazy materialization*: https://clickhouse.com/blog/clickhouse-gets-lazier-and-faster-introducing-lazy-materialization
- **C7** — ClickHouse blog, *ClickHouse release 26.11*: https://clickhouse.com/blog/clickhouse-release-26-11
- **C8** — ClickHouse docs, changelog 2026: https://clickhouse.com/docs/whats-new/changelog
- **S** — Mô tả tích hợp của setting trong `system.settings` và `system.merge_tree_settings`, đọc từ chính engine 26.12.1.1 của lab.
- **P1** — Apache Parquet, *File format*: https://parquet.apache.org/docs/file-format/
- **D1** — DuckDB docs, *Storage*: https://duckdb.org/docs/2.0/internals/storage.html
- Sách/paper trích theo tên (không mở trong đợt này): Pelkonen và cộng sự, *Gorilla: A Fast, Scalable, In-Memory Time Series Database*, VLDB 2015 · Boncz, Zukowski, Nes, *MonetDB/X100: Hyper-Pipelining Query Execution*, CIDR 2005 · Abadi, Madden, Hachem, *Column-Stores vs. Row-Stores: How Different Are They Really?*, SIGMOD 2008 · Abadi và cộng sự, *Materialization Strategies in a Column-Oriented DBMS*, ICDE 2007 · Afroozeh, Kuffo, Boncz, *ALP: Adaptive Lossless floating-Point Compression*, SIGMOD 2024.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Changelog 2026 ghi bản **26.11** phát hành ngày 2026-11-24 [C8]; bài blog phát hành đề ngày 2026-12-04 [C7]. Engine nhúng trong chdb 4.6.0 tự báo `v26.12.1.1-stable`; tôi **chưa đọc** ghi chú phát hành của 26.12. Hai điểm khác theo phiên bản đã gặp trong bài: codec mặc định (vấn đề 6) và `query_plan_max_limit_for_lazy_materialization` (bài blog năm 2025 ghi mặc định 10 [C6], bản lab là 10 000).

> Lưu ý trung thực: (1) Lab chạy trên bản **nhúng** chdb, không phải `clickhouse-server`; mặc định của bản server có thể khác, đặc biệt về nén. (2) Thời gian đo một lần trên máy 2 vCPU, cache ấm; chỉ nên đọc theo bậc độ lớn. (3) Cặp số ở lab 5 không cô lập được tác dụng của lazy materialization vì có một tối ưu top-N khác tôi chưa xác định. (4) Phần Parquet và DuckDB chỉ dựa trên hai trang tổng quan; kích thước row group mặc định, encoding cụ thể của Parquet và kích thước vector của DuckDB **không** được nêu vì tôi chưa đối chiếu. (5) Các mục đánh dấu ◇ là kiến thức nền chưa kiểm chứng trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree bên trong: part, granule, mark, sparse index và merge]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|SRCH-02 Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản]] · [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree bên trong: part, granule, mark, sparse index và merge]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]] · [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
