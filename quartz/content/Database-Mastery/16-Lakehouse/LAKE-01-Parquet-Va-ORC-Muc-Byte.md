---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, lakehouse, parquet, orc, columnar, file-format, learning]
aliases: [Parquet internals, ORC internals, định dạng file cột, Parquet mức byte]
---

# LAKE-01 — Parquet và ORC ở mức byte

> **Bài này dành cho ai?** Bạn đã xuất dữ liệu ra file Parquet hoặc đọc nó bằng một engine phân tích, nhưng chưa biết vì sao cùng một dữ liệu lại cho ra hai file nhanh chậm khác nhau hàng chục lần khi đọc.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Data lake và lakehouse. Đây là tầng thấp nhất: file. Các tầng trên nằm ở [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02]] và [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao Parquet được đọc từ cuối file trước?
> 2. Row group, column chunk, page khác nhau thế nào, và đơn vị nào giải mã độc lập?
> 3. `NULL`, list rỗng và list có phần tử `NULL` được phân biệt bằng gì khi file không lưu giá trị null?
> 4. Vì sao min/max trong footer có thể hoàn toàn vô dụng?
> 5. Khi nào dictionary encoding làm file to hơn?
> 6. Một bit bị lật trong file có chắc bị phát hiện không?

> [!summary] TL;DR
> 1. Cả hai định dạng cắt bảng thành **dải hàng** (Parquet: row group; ORC: stripe), trong mỗi dải lưu **theo cột**.
> 2. Metadata nằm ở **cuối file**: writer ghi một lượt, reader đọc đuôi trước rồi chỉ tải đúng byte range cần thiết.
> 3. Nhỏ nhất trong Parquet là **page**; một column chunk gồm tối đa một dictionary page và nhiều data page.
> 4. Kích thước file đến từ hai tầng: **encoding** (dictionary, RLE, delta…) rồi mới tới **codec nén** (Snappy, ZSTD…).
> 5. Lọc sớm dựa vào min/max, page index và bloom filter. Chúng chỉ hữu ích khi dữ liệu được **sắp hoặc gom cụm** theo cột lọc.
> 6. File là **bất biến trên thực tế**: sửa một hàng nghĩa là viết file mới. Đó là lý do cần table format ở tầng trên.

---

## 0. Ẩn dụ: kho hồ sơ có phiếu mục lục ở cuối

Hình dung một thùng tài liệu gồm nhiều **tập** (row group). Trong mỗi tập, thay vì đóng từng hồ sơ liền nhau, người ta tách ra: một xấp chỉ chứa mã đơn, một xấp chỉ chứa trạng thái, một xấp chỉ chứa số tiền. Tờ **mục lục** nằm ở đáy thùng, ghi mỗi xấp bắt đầu ở đâu và giá trị nhỏ nhất, lớn nhất trong đó. Muốn tính tổng số tiền, bạn lật mục lục rồi rút đúng các xấp số tiền.

## Ghi chú phiên bản (kiểm tra ngày 2026-12-24)

- Bản `parquet-format` mới nhất được trang phiên bản liệt kê là **2.14.0**: thêm encoding ALP (mức Preview), logical type FILE và thứ tự thời gian cho INT96. Trước đó, 2.12.0 thêm VARIANT, 2.11.0 thêm GEOMETRY/GEOGRAPHY. Số phiên bản không theo semantic versioning, nên bản minor vẫn có thể thêm tính năng mà reader cũ không đọc được. [P4]
- ORC: bài này theo đặc tả **ORC v1**; trang v2 được ghi là bản nháp đang tiến hoá. [O1]
- Lab: **pyarrow 27.0.0**, chạy ngày 2026-12-24 trong sandbox Linux, ghi ra đĩa cục bộ (không phải object storage).

---

## 1. Vì sao cần định dạng cột

Một bảng `orders(order_id, status, customer_id, amount, …)` lưu theo hàng (heap của PostgreSQL) đặt mọi cột của một hàng cạnh nhau. Truy vấn `SELECT sum(amount)` vẫn phải đọc cả `status`, địa chỉ, ghi chú… vì chúng nằm chung page.

Lưu theo cột đổi đánh đổi:

| Thao tác | Theo hàng | Theo cột |
|---|---|---|
| Lấy 1 đơn đầy đủ theo khoá | 1 index lookup, 1 heap page | Phải ghép lại từ N column chunk |
| Tổng một cột trên 100 triệu hàng | Đọc toàn bộ bảng | Đọc đúng một cột |
| Nén | Giá trị khác kiểu nằm xen nhau | Giá trị cùng kiểu, cùng phân bố nằm liền nhau |
| Sửa một giá trị | Ghi một phiên bản hàng | Viết lại file |

---

## 2. Parquet: bố cục vật lý

![[Database-Mastery/assets/dbm-lake-01-bo-cuc-parquet.svg]]

File mở đầu bằng 4 byte `PAR1`, tiếp theo là dữ liệu các column chunk gom theo row group, rồi **FileMetaData**, rồi **4 byte little-endian** ghi độ dài metadata, cuối cùng lại là `PAR1`. Metadata chứa vị trí bắt đầu của mọi column chunk, và reader đọc nó trước. [P1]

Ba tầng phân cấp:

| Tầng | Là gì | Vai trò khi đọc |
|---|---|---|
| Row group | Một dải hàng liên tiếp | Đơn vị chia việc cho song song; đơn vị bỏ qua thô nhất |
| Column chunk | Toàn bộ giá trị của một cột trong một row group, liền một khối | Đơn vị tải (một byte range) |
| Page | Một lát của column chunk | Đơn vị mã hoá và nén nhỏ nhất |

### 2.1 Bên trong một data page

Sau page header là ba phần nối liền, không đệm: **repetition level**, **definition level**, rồi **giá trị đã mã hoá**. Cột không lồng thì không có repetition level; cột `required` thì không có definition level. [P2]

Page header khai `type`, kích thước trước và sau nén, và một trường `crc` **tuỳ chọn** (CRC32 tính trên thân page đúng như được ghi, sau nén và mã hoá, không gồm header). [P3]

Data page V2 khác V1 ở chỗ: levels luôn mã hoá RLE và **không nén**, header ghi sẵn `num_rows`, `num_nulls` và độ dài hai khối levels, và page bắt đầu, kết thúc đúng ranh giới hàng. [P3]

### 2.2 Một column chunk

Với dictionary encoding, column chunk có **tối đa một dictionary page**, đặt đầu tiên; các giá trị trong dictionary ghi dạng PLAIN, còn data page chỉ chứa **chỉ số** vào dictionary. Khi dictionary phình quá lớn, writer quay về PLAIN cho phần còn lại. [P2]

---

## 3. Encoding: nơi phần lớn việc thu nhỏ xảy ra

| Encoding | Cơ chế | Hợp với |
|---|---|---|
| PLAIN | INT32 4 byte, INT64 8 byte little-endian; BYTE_ARRAY = 4 byte độ dài + nội dung | Dữ liệu ngẫu nhiên |
| RLE_DICTIONARY | 1 byte độ rộng bit, rồi chỉ số ở dạng hybrid RLE/bit-packing | Ít giá trị phân biệt |
| RLE / bit-packing hybrid | Run lặp: varint `run_len << 1` + giá trị; run bit-packed: varint `(số nhóm 8) << 1 \| 1` | Levels, chỉ số dictionary, boolean |
| DELTA_BINARY_PACKED | Lưu giá trị đầu, rồi chênh lệch theo block; mỗi block có min delta, mỗi miniblock một độ rộng bit | INT32/INT64 tăng đều: khoá tuần tự, timestamp |
| DELTA_BYTE_ARRAY | Độ dài tiền tố chung + phần đuôi | Chuỗi đã sắp (URL, đường dẫn) |
| BYTE_STREAM_SPLIT | Tách byte thứ i của mọi số vào luồng thứ i | Số thực, **kết hợp với nén** |

Nguồn: [P2]. Trang versions cho biết BYTE_STREAM_SPLIT được mở rộng thêm kiểu ở 2.11.0 [P4].

Ví dụ tính tay cho hybrid RLE: cột `status` có 1000 hàng liên tiếp cùng mã dictionary `2`, độ rộng 2 bit. Header là varint của `1000 << 1 = 2000`, tức 2 byte; giá trị làm tròn lên 1 byte. Tổng **3 byte cho 1000 giá trị**. Cũng 1000 giá trị ấy nhưng xáo trộn thì phải bit-pack: 2 bit × 1000 = 250 byte cộng header. Đây là lý do sắp xếp dữ liệu làm file nhỏ đi mà không cần đổi codec.

Sau encoding mới tới **codec nén**, áp theo từng page. Encoding hiểu kiểu dữ liệu; codec chỉ thấy byte.

---

## 4. Lọc sớm: statistics, page index, bloom filter

![[Database-Mastery/assets/dbm-lake-01-bon-tang-loc.svg]]

### 4.1 Statistics

Mỗi column chunk (và page header) có thể mang `min_value`, `max_value`, `null_count`, `distinct_count`, và từ 2.13.0 thêm `nan_count`. **Mọi trường đều tuỳ chọn.** Thiếu `null_count` không có nghĩa là bằng 0. Hai trường cũ `min`/`max` đã deprecated vì so sánh kiểu signed; reader nên dùng `min_value`/`max_value`. [P3]

### 4.2 Page index

Ban đầu statistics của page nằm ngay trong page header, nên muốn biết có bỏ qua được page không thì đã phải đọc tới page đó. Page index tách thông tin ra gần footer [P6]:

- **ColumnIndex**: min/max (và tuỳ chọn null count) cho từng page, kèm cờ `boundary_order` (tăng, giảm, không thứ tự). Cột có thứ tự thì tìm nhị phân; không thứ tự thì quét tuần tự.
- **OffsetIndex**: offset, kích thước và số thứ tự hàng đầu tiên của mỗi page. Nhờ số hàng, engine lọc ở cột `order_id` rồi nhảy đúng dải hàng ở cột `amount`.

Mục tiêu công bố: tra một hàng trên cột sắp xếp chỉ đọc **một data page mỗi cột**, và scan không chọn lọc không phải trả thêm chi phí. [P6] Cả hai cấu trúc là tuỳ chọn [P3]; `pyarrow` 27.0.0 mặc định `write_page_index=False` (đọc từ chữ ký `ParquetWriter`).

### 4.3 Bloom filter

Parquet dùng **split block bloom filter**: mỗi block 256 bit gồm 8 từ 32 bit; hash XXH64 của giá trị chọn một block bằng phần cao 32 bit, phần thấp dùng 8 hằng salt để bật một bit ở mỗi từ. Một lookup chỉ chạm một block. Khoảng 10,5 bit mỗi giá trị phân biệt cho tỉ lệ dương tính giả cỡ 1%. [P2] Bloom filter chỉ giúp phép **bằng** (và `IN`), không giúp khoảng.

So với PostgreSQL: min/max theo row group giống ý tưởng của **BRIN** (tóm tắt theo dải block, hiệu quả khi dữ liệu tương quan với vị trí vật lý). ◇

---

## 5. ORC: cùng ý tưởng, tổ chức khác

![[Database-Mastery/assets/dbm-lake-01-bo-cuc-orc.svg]]

Đặc điểm theo đặc tả [O1]:

- Thân file là chuỗi **stripe** (cỡ điển hình khoảng 200 MB), mỗi stripe chứa trọn các hàng. Trong stripe: **index streams**, **data streams**, rồi **stripe footer** (nơi ghi loại, cột và vị trí của từng stream, cùng column encoding và múi giờ của writer).
- Đuôi file gồm Metadata (statistics theo stripe), Footer, PostScript và 1 byte độ dài PostScript. Reader đọc một khối cuối file (đặc tả gợi ý 16 KB), lấy byte cuối để tìm PostScript; PostScript không bao giờ nén và chứa codec, độ dài footer, magic `ORC`.
- **Ba tầng statistics**: file (Footer), stripe (Metadata) và **row group 10 000 hàng** (row index, mặc định `rowIndexStride`). Lưu ý "row group" của ORC nhỏ hơn hẳn row group của Parquet.
- Bloom filter theo từng row group, khai báo cột muốn tạo; chỉ được kiểm tra với row group đã qua được min/max.
- Cột có null dùng stream **PRESENT** (một bit mỗi giá trị, RLE); cột không có null trong stripe thì bỏ stream này.
- Số nguyên dùng RLE v2 với bốn kiểu con: Short Repeat, Direct, Patched Base, Delta.
- Nén theo **chunk**: header 3 byte little-endian bằng `độ_dài × 2 + isOriginal`; nếu nén không nhỏ hơn thì giữ bản gốc và bật cờ. Kích thước chunk mặc định theo đặc tả là 256 KB.

| | Parquet | ORC |
|---|---|---|
| Dải hàng | Row group | Stripe |
| Đơn vị giải mã | Page | Compression chunk + row group 10k hàng |
| Null và lồng nhau | Definition/repetition level (Dremel) [P7] | PRESENT stream + cây kiểu đánh số pre-order, stream LENGTH cho list |
| Index mịn | Page index (tuỳ chọn) | Row index (theo stride) |
| Metadata | Thrift, một footer (+ index gần đó) | PostScript → Footer → Metadata, cộng stripe footer |

---

## 6. Những vấn đề hóc búa

### 6.1 Dữ liệu không gom cụm làm mọi statistics vô dụng

**Hiện tượng.** Hai file cùng 1 triệu hàng, cùng schema; `WHERE order_id = 500000` trên file này đọc 1 row group, trên file kia đọc cả 10.

**Cơ chế.** Min/max chỉ tóm tắt khoảng. Nếu giá trị được rải ngẫu nhiên, khoảng của mọi row group đều gần bằng khoảng toàn cục, nên không loại được gì. Format không có lỗi; thứ tự ghi quyết định.

**Đo.** Lab 2 dưới đây: file sắp theo `order_id` còn **1/10** row group phải đọc, file xáo trộn **10/10**. Trên hệ thật, so số row group bị bỏ qua trong thống kê truy vấn của engine.

**Xử lý và giới hạn.** Sắp (sort hoặc cluster) theo cột lọc thường gặp **khi ghi**. Một file chỉ có một thứ tự sắp; cột thứ hai không tương quan vẫn không được lợi. Bloom filter cứu phép bằng trên cột cardinality cao, đổi lại dung lượng. Table format giải quyết tiếp bằng clustering và thống kê theo file (LAKE-03).

### 6.2 Quá nhiều row group và file nhỏ: metadata nuốt hiệu năng

**Hiện tượng.** File nhỏ xíu mà mở lâu; planning tốn nhiều thời gian hơn đọc dữ liệu.

**Cơ chế.** Footer tỷ lệ với `số row group × số cột`, và reader phải parse toàn bộ trước khi biết phải đọc gì. Trang cấu hình nêu đánh đổi ngược lại: row group lớn cho I/O tuần tự dài hơn nhưng cần nhiều bộ đệm khi ghi. [P5]

**Đo.** Trong lab: 1 triệu hàng, 4 cột, row group 100 000 hàng cho footer **5 942 byte**; row group 1 000 hàng cho footer **460 097 byte** (gấp 77 lần), tức khoảng 460 byte mỗi row group. Bảng vài trăm cột sẽ tệ hơn nhiều lần.

**Xử lý.** Gộp file định kỳ (compaction, LAKE-03), đặt row group theo byte đủ lớn, không để mỗi micro-batch sinh một file vĩnh viễn.

**Mâu thuẫn cần biết về kích thước khuyến nghị.** Trang định dạng khuyên row group 512 MB–1 GB (gắn với block HDFS) và page 8 KB [P2][P5]; nhưng `parquet-java` 1.13.1 mặc định row group **128 MB**, page **1 MB** [P8], còn `pyarrow` tính row group theo **số hàng** (mặc định tối đa 1024×1024 hàng) và page 1 MB (docstring 27.0.0). Đừng coi con số nào là chuẩn chung: đo theo engine và nơi lưu.

### 6.3 Dictionary trên cột không lặp lại

**Hiện tượng.** File có cột khoá tăng dần lại to đúng bằng, thậm chí hơn, dữ liệu thô.

**Cơ chế.** Writer bật dictionary mặc định. Với cột toàn giá trị khác nhau, dictionary chứa lại chính các giá trị, cộng thêm chỉ số; vượt giới hạn thì chuyển sang PLAIN, nhưng phần đã ghi vẫn mang chi phí đó. [P2]

**Đo** (không nén, 1 triệu hàng, Lab 3):

| Cột | Mặc định (dictionary) | `use_dictionary=False` |
|---|---|---|
| `order_id` (tăng dần) | 8 275 154 byte | 8 004 418 byte |
| `amount` (double ngẫu nhiên) | 8 275 138 byte | 8 004 402 byte |
| `customer_id` (100 nghìn giá trị) | 2 916 466 byte | 8 004 424 byte |
| `status` (4 giá trị) | 255 134 byte | 8 501 060 byte |

Và `order_id` với `DELTA_BINARY_PACKED`: **24 512 byte**, nhỏ hơn khoảng 330 lần.

**Xử lý và giới hạn.** Chọn encoding theo cột thay vì một công tắc cho cả file. Không phải engine nào cũng đọc được mọi encoding; trang Parquet có mục implementation status, hãy kiểm với reader thật trước khi bật.

### 6.4 NULL, list rỗng và dữ liệu lồng

**Hiện tượng.** Xử lý file bằng code tự viết thì list rỗng và `NULL` bị lẫn vào nhau.

**Cơ chế.** Parquet **không lưu giá trị null** trong vùng dữ liệu; thông tin nằm ở definition level: có bao nhiêu trường optional trên đường dẫn cột thực sự được định nghĩa. Repetition level cho biết giá trị bắt đầu lại ở trường lặp nào. [P2][P7] Mô hình này đến từ paper Dremel của Google (Melnik và cộng sự, 2010).

**Ví dụ.** Cột `x: list<int64>` mà mọi tầng đều optional có max definition level 3, max repetition level 1 (đúng như pyarrow báo trong lab). Bốn hàng `[1,2]`, `[]`, `NULL`, `[3]` được mã hoá thành:

| Giá trị logic | rep | def | Có giá trị trong data? |
|---|---|---|---|
| phần tử `1` | 0 | 3 | có |
| phần tử `2` | 1 | 3 | có |
| `[]` | 0 | 1 | không |
| `NULL` | 0 | 0 | không |
| phần tử `3` | 0 | 3 | có |

`def = 2` sẽ nghĩa là "có phần tử nhưng phần tử là NULL". Bảng rep/def này là tôi suy từ định nghĩa, không phải dump byte từ file.

**Giới hạn.** Lọc trên cột lồng sâu khó tận dụng statistics, và muốn biết ranh giới hàng phải giải mã repetition level. Data page V2 ràng buộc page theo ranh giới hàng giúp bỏ qua dễ hơn. [P3]

### 6.5 Statistics có thể không chính xác theo nghĩa bạn nghĩ

**Cơ chế.**
- `min_value`/`max_value` là **cận**, có thể bị cắt ngắn; hai cờ `is_min_value_exact`/`is_max_value_exact` cho biết đó có phải giá trị thật không [P3]. Page index cũng cho phép cận rút gọn [P2].
- `NaN` bị loại khỏi min/max của kiểu float; nếu `nan_count` vắng mặt, reader phải giả định có thể có NaN [P3].
- Thứ tự so sánh do `column_orders` quyết định; file cũ dùng `min`/`max` signed cho chuỗi có thể cho kết quả sai nếu tin vào đó [P3].

**Hệ quả.** Engine có thể trả lời `count` từ metadata, nhưng `max` chuỗi từ metadata chỉ đúng khi cờ exact bật. Code tự viết tối ưu "đọc footer lấy max" phải kiểm cờ này.

### 6.6 Hỏng dữ liệu âm thầm

**Hiện tượng.** Một bit sai trong file; truy vấn vẫn chạy, số liệu sai.

**Cơ chế.** `crc` của page là tuỳ chọn [P3]. Writer không ghi, hoặc reader không kiểm, thì dữ liệu không nén bị lật bit vẫn giải mã "hợp lệ".

**Đo.** Lab 4: lật 1 bit trong file không nén. Đọc mặc định: **thành công**, bảng khác bản gốc. Đọc với `page_checksum_verification=True`: báo lỗi CRC ở page 0.

**Xử lý và giới hạn.** Bật `write_page_checksum` và kiểm khi đọc (pyarrow 27.0.0 mặc định tắt ghi checksum); dựa thêm vào checksum của object storage ([[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02]]). CRC của page không bảo vệ page header hay footer. Đặc tả mô tả phạm vi hỏng: footer hỏng thì mất cả file; page header hỏng thì mất phần còn lại của chunk; dữ liệu page hỏng thì chỉ mất page đó. [P2]

### 6.7 Không sửa tại chỗ được

**Cơ chế.** Footer chứa offset tuyệt đối và nằm cuối file; chèn hay đổi một giá trị làm lệch mọi thứ phía sau. Lab 5: cắt 100 byte cuối thì pyarrow từ chối mở cả file vì không thấy magic.

**Hệ quả.** File đang ghi dở không đọc được; streaming phải đóng file mới "nhìn thấy" dữ liệu. `UPDATE`/`DELETE` và giao dịch phải do tầng trên làm, bằng viết file mới hoặc file đánh dấu xoá ([[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03]]).

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật ngày 2026-12-24, pyarrow 27.0.0
> Dữ liệu sinh ngẫu nhiên với `random.seed(1)`; con số byte phụ thuộc phiên bản thư viện.

### Lab 1 — Đọc đuôi file bằng tay

```python
import struct, random, pyarrow as pa, pyarrow.parquet as pq
random.seed(1); N = 1_000_000
t = pa.table({
  'order_id':    pa.array(range(N), pa.int64()),
  'status':      pa.array([random.choice(['NEW','PAID','SHIPPED','DONE']) for _ in range(N)]),
  'customer_id': pa.array([random.randrange(100000) for _ in range(N)], pa.int64()),
  'amount':      pa.array([random.random()*1000 for _ in range(N)])})
pq.write_table(t, 'sorted.parquet', row_group_size=100_000,
               compression='snappy', write_page_index=True)
b = open('sorted.parquet','rb').read()
n = struct.unpack('<I', b[-8:-4])[0]
print(b[:4], b[-4:], n, len(b))
```

Quan sát: `b'PAR1' b'PAR1'`, footer **5 942** byte trên file **21 166 491** byte (0,03%).

### Lab 2 — Gom cụm quyết định pruning

```python
shuffled = t.take(pa.array(random.sample(range(N), N)))
pq.write_table(shuffled, 'shuffled.parquet', row_group_size=100_000, compression='snappy')
for f in ['sorted.parquet','shuffled.parquet']:
    md = pq.ParquetFile(f).metadata
    stats = [md.row_group(i).column(0).statistics for i in range(md.num_row_groups)]
    print(f, sum(s.min <= 500000 <= s.max for s in stats))
```

Quan sát: `1` và `10`. Kích thước file: 21 166 491 so với 22 100 496 byte.

### Lab 3 — Encoding theo cột

```python
pq.write_table(t.select(['order_id']), 'x.parquet', compression='none',
               use_dictionary=False,
               column_encoding={'order_id':'DELTA_BINARY_PACKED'})
```

Kết quả ở mục 6.3. Thêm phép đo codec trên cả bảng: không nén 19 721 270, Snappy 15 375 842, ZSTD 11 736 313 byte; không nén và tắt dictionary 32 513 676 byte. Riêng `amount` với ZSTD, không dictionary: PLAIN 7 526 174 byte, BYTE_STREAM_SPLIT 6 909 454 byte (nhỏ hơn khoảng 8%).

### Lab 4 — Lật một bit

```python
pq.write_table(t, 'crc.parquet', compression='none',
               write_page_checksum=True, use_dictionary=False)
b = bytearray(open('crc.parquet','rb').read()); b[5000] ^= 1
open('bad.parquet','wb').write(b)
print(pq.read_table('bad.parquet').equals(t))             # False, không lỗi
pq.read_table('bad.parquet', page_checksum_verification=True)  # OSError: CRC failed
```

### Lab 5 — Cắt đuôi

Ghi `b[:-100]` ra file khác rồi đọc: `ArrowInvalid ... Parquet magic bytes not found in footer`.

### Lab 6 — ORC

```python
import pyarrow.orc as orc
orc.write_table(t, 't.orc', compression='zlib'); o = orc.ORCFile('t.orc')
print(o.nstripes, o.row_index_stride, o.compression_size, o.file_footer_length, o.file_postscript_length)
```

Quan sát: 1 stripe, stride 10 000, compression size **65 536**, footer 209 byte, PostScript 24 byte, byte cuối file đúng bằng `24`; file 11 115 527 byte. Chunk 64 KB là mặc định của thư viện ghi, khác con số 256 KB trong đặc tả [O1]. Không so file ORC/zlib với Parquet/Snappy như một phép so định dạng: codec khác nhau.

---

## 8. Quy tắc thực hành

- Chọn **một thứ tự ghi** phục vụ bộ lọc chính; đó là "index" rẻ nhất bạn có.
- Khoá tăng dần và timestamp: delta encoding, không dictionary. Số thực: thử BYTE_STREAM_SPLIT cùng ZSTD rồi đo.
- Ghi page index và bloom filter cho cột tra điểm, sau khi kiểm engine đọc có dùng.
- Theo dõi **số file, số row group, kích thước footer** như theo dõi bloat.
- Bật checksum nếu dữ liệu là bản lưu dài hạn.
- File Parquet không phải bảng: đừng tự dựng "bảng" bằng cách liệt kê thư mục rồi đọc mọi file.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Parquet đã nén nên không cần quan tâm thứ tự dữ liệu."
> Thứ tự quyết định cả độ dài run cho RLE lẫn độ hẹp của min/max.

> [!question]- "Parquet có index."
> Không có index kiểu B-tree trỏ tới hàng. Chỉ có tóm tắt (min/max, bloom) để **loại** khối.

> [!question]- "Đọc một cột thì I/O chia đúng theo số cột."
> Theo **byte**, không theo số cột: một cột chuỗi dài có thể chiếm phần lớn file.

> [!question]- "Có magic và footer đúng là file nguyên vẹn."
> Không. Xem lab 4.

> [!question]- "ORC và Parquet khác nhau căn bản."
> Cùng mô hình lai hàng-cột; khác ở đơn vị index, cách biểu diễn lồng nhau và bố cục metadata.

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao metadata đặt cuối file thay vì đầu?
> Writer chỉ biết offset, kích thước và min/max sau khi đã ghi dữ liệu. Đặt cuối cho phép ghi một lượt, không seek ngược.

> [!question]- Câu 2. Đọc `sum(amount)` từ một file trên mạng cần tối thiểu những lượt đọc nào?
> Đọc đuôi (độ dài + magic), đọc footer (có thể gộp bằng cách đọc dư một khối cuối), rồi một range cho chunk `amount` của mỗi row group.

> [!question]- Câu 3. Cột `country` 200 giá trị, đã sắp. Encoding nào làm việc chính?
> Dictionary cộng RLE trên chỉ số: run rất dài.

> [!question]- Câu 4. `WHERE email = ?` trên cột không sắp. Cơ chế nào còn giúp được?
> Bloom filter (nếu writer đã tạo). Min/max gần như vô dụng.

> [!question]- Câu 5. Footer có `max_value = "Nguyen"` và `is_max_value_exact = false`. Kết luận gì?
> Chỉ là cận trên; giá trị lớn nhất thật không vượt nó, nhưng không được trả nó làm kết quả `max`.

## 11. Checklist

- [ ] Biết writer của mình dùng row group, page, codec, encoding nào (đọc metadata, đừng đoán).
- [ ] Cột lọc chính được sắp hoặc cluster; đã đo số row group bị bỏ qua.
- [ ] Không có cột unique nào bị dictionary hoá vô ích.
- [ ] Kích thước file và footer được giám sát.
- [ ] Đã quyết định rõ về page checksum.
- [ ] Reader cũ nhất trong hệ thống đọc được mọi encoding và logical type đang ghi.

---

## Đọc tiếp

- [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ]]
- [[Database-Mastery/00-Hub-Database-Mastery|Hub]]

---

## Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Magic `PAR1`, độ dài footer 4 byte, metadata đọc trước | P1 |
| Thứ tự phần trong page, hybrid RLE, delta, byte stream split, dictionary, bloom filter, phạm vi hỏng | P2 |
| Trường statistics, DataPageHeaderV2, CRC, ColumnIndex/OffsetIndex | P3 |
| Phiên bản 2.10–2.14 | P4 |
| Khuyến nghị row group/page và đánh đổi | P2, P5 |
| Động cơ và cách dùng page index | P6 |
| Definition/repetition level | P7 |
| Mặc định parquet-java: 128 MB, 1 MB, dictionary 1 MB | P8 |
| Mọi chi tiết ORC | O1 |
| Mặc định pyarrow (`write_page_index`, `write_page_checksum`, row group, page) | Chữ ký và docstring pyarrow 27.0.0 cài trong sandbox |
| Mọi con số đo | Lab của tôi, mục 7 |

### Danh mục nguồn

- **P1** — Apache Parquet, *File Format*: https://parquet.apache.org/docs/file-format/
- **P2** — Apache Parquet, tài liệu định dạng bản gộp: https://parquet.apache.org/docs/file-format/_print
- **P3** — `parquet.thrift`, tag 2.13.0: https://raw.githubusercontent.com/apache/parquet-format/apache-parquet-format-2.13.0/src/main/thrift/parquet.thrift
- **P4** — *Parquet format versions*: https://parquet.apache.org/docs/file-format/versions/
- **P5** — *Configurations*: https://parquet.apache.org/docs/file-format/configurations/
- **P6** — *Page Index*: https://parquet.apache.org/docs/file-format/pageindex/
- **P7** — *Nested Encoding*: https://parquet.apache.org/docs/file-format/nestedencoding/
- **P8** — Javadoc `ParquetOutputFormat` 1.13.1: https://www.javadoc.io/static/org.apache.parquet/parquet-hadoop/1.13.1/org/apache/parquet/hadoop/ParquetOutputFormat.html
- **O1** — *ORC Specification v1*: https://orc.apache.org/specification/ORCv1

> Lưu ý trung thực: (1) ◇ So sánh với BRIN là kiến thức nền, chưa mở tài liệu PostgreSQL trong bài này. (2) Paper Dremel chỉ được nêu tên, chưa mở trong đợt này. (3) Bảng rep/def và ví dụ đếm byte RLE là suy luận từ đặc tả, không phải dump file. (4) Lab chạy trên đĩa cục bộ, một thư viện ghi; `parquet-java`/Spark có thể cho bố cục khác.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN|OLAP-05 Nạp dữ liệu và materialized view: insert theo lô, MV là trigger, dictionary, JOIN, Kafka/CDC]] · [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]] · [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
