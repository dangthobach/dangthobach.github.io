---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, compression, encoding, dictionary, rle, delta, bit-packing, zstd, lz4, columnar, toast, wal, learning]
aliases: [Nen du lieu, Data compression, Lightweight encoding, Dictionary encoding, Prefix compression, Frame of reference]
---

# L1-16 — Nén và mã hoá dữ liệu trong database

> **Bài này dành cho ai?** Bạn biết "bật nén thì đỡ tốn đĩa, tốn thêm CPU". Bài này mổ câu đó ra: có những phép mã hoá nào, mỗi phép cần dữ liệu có trật tự gì, vì sao row store và column store nén khác nhau nhiều lần, khi nào nén làm truy vấn **nhanh hơn**, và những chỗ nén đụng nhau với cập nhật, WAL và đọc ngẫu nhiên.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Nên đọc trước: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] (page, overflow), [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]] (full-page image).
> Chữ "mã hoá" ở đây là **encoding**. Mã hoá bảo mật (encryption) không thuộc phạm vi bài này.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Dictionary, RLE, delta, frame-of-reference, bit-packing mỗi cái cần dữ liệu có tính chất gì?
> 2. Encoding "nhẹ" khác bộ nén đa dụng (LZ4, ZSTD) ở đâu, và vì sao thường dùng chồng lên nhau?
> 3. Vì sao cùng một dữ liệu, xếp theo cột lại nhỏ hơn xếp theo hàng?
> 4. Với băng thông đĩa nào thì đọc dữ liệu nén nhanh hơn đọc dữ liệu thô?
> 5. Vì sao nén trong một engine cập nhật tại chỗ khó hơn nhiều so với engine ghi file bất biến?
> 6. PostgreSQL nén cái gì, không nén cái gì?

> [!summary] TL;DR
> 1. Nén được là nhờ **dữ liệu có trật tự**: ít giá trị khác nhau, lặp liền nhau, tăng dần, nằm trong khoảng hẹp, chung tiền tố.
> 2. **Encoding nhẹ** biết kiểu dữ liệu, giải rất nhanh, nhiều phép cho tính toán thẳng trên dữ liệu đã mã hoá. **Bộ nén đa dụng** chỉ thấy byte, bắt mẫu lặp bất kỳ, nhưng phải giải cả khối.
> 3. **Thứ tự sắp xếp** quyết định tỷ lệ nén nhiều hơn việc chọn codec.
> 4. Nén làm đọc nhanh hơn khi băng thông đọc nhỏ hơn xấp xỉ `tốc_độ_giải × (1 − 1/tỷ_lệ_nén)`.
> 5. Đơn vị nén càng lớn thì bộ nén càng thấy nhiều trùng lặp (thường), nhưng đọc một giá trị phải giải càng nhiều.
> 6. Update làm kích thước nén thay đổi: engine update tại chỗ cần chỗ đệm, nhật ký sửa đổi, hole punching; engine ghi bất biến tránh được bài toán này.
> 7. PostgreSQL nén **giá trị lớn** (TOAST), khoá trùng trong B-tree (deduplication) và tuỳ chọn full-page image trong WAL; heap page bình thường không được nén.

---

## 0. Ẩn dụ: đóng thùng chuyển nhà

Một thùng toàn sách cùng cỡ xếp khít hơn một thùng lẫn sách, nồi và đèn. Ghi ngoài thùng "20 cuốn giống nhau" gọn hơn liệt kê 20 lần. Nhưng đã hút chân không cả thùng chăn thì muốn lấy một chiếc phải mở cả thùng, và nhét thêm một chiếc có thể làm thùng không còn vừa chỗ cũ.

Ba ý đó lần lượt là: **column store**, **RLE**, và **bài toán đọc ngẫu nhiên và cập nhật trên dữ liệu nén**.

---

## 1. Hai họ công cụ

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu PostgreSQL trích ở bản "current"; lab chạy trên PostgreSQL **16.16**. MySQL theo Reference Manual **8.4**. Số tốc độ codec trích từ README của zstd (nhánh `dev`, đo bằng zstd 1.5.7, lz4 1.10.0, snappy 1.2.1). Parquet, LevelDB, ClickHouse theo tài liệu và mã nguồn hiện hành lúc mở.

| | Encoding nhẹ | Bộ nén đa dụng |
|---|---|---|
| Ví dụ | Dictionary, RLE, delta, FOR, bit-packing, prefix | LZ4, Snappy, Zstandard, zlib |
| Đầu vào nó hiểu | Giá trị có kiểu (số nguyên, chuỗi, cột) | Dãy byte |
| Trật tự khai thác | Một loại cụ thể cho mỗi phép | Chuỗi byte lặp lại trong một cửa sổ, cộng mã hoá entropy (tuỳ codec) |
| Đọc một phần | Thường được | Phải giải từ đầu khối |
| Tính toán không cần giải | Nhiều trường hợp được | Không |

Hai họ không loại trừ nhau: encoding chạy trước để biến trật tự ngữ nghĩa thành byte nhỏ và đều, bộ nén đa dụng chạy sau để vét phần còn lại. Ví dụ ClickHouse cho khai báo chuỗi `CODEC(Delta, ZSTD)`: `Delta` chỉ biến đổi, không tự thu nhỏ, nên phải ghép với một codec nén thật. [C2] Mặc định của nó là ZSTD(3), riêng part nhỏ hơn 100 MiB dùng LZ4 và được nén lại bằng ZSTD(3) khi merge. [C1]

---

## 2. Năm phép mã hoá nhẹ

![[Database-Mastery/assets/dbm-l1-16-nam-phep-ma-hoa-nhe.svg]]

### 2.1 Dictionary encoding

Gom các giá trị khác nhau vào một từ điển, thay mỗi giá trị bằng **mã số** của nó. Với *d* giá trị khác nhau, mỗi mã cần ⌈log₂ d⌉ bit.

- Lọc bằng nhau trở thành so sánh số nguyên: tra hằng số trong từ điển một lần, rồi quét mã.
- Hằng số không có trong từ điển thì bỏ qua được cả khối.
- Trong Parquet, từ điển được ghi vào một *dictionary page*, data page chứa mã ở dạng lai RLE/bit-packing; từ điển phình quá lớn thì writer quay về ghi PLAIN. [PQ]

**Điều kiện biên:** *d* gần bằng số hàng (UUID, email) thì từ điển to bằng dữ liệu cộng thêm mảng mã, tức lỗ.

### 2.2 Run-length encoding (RLE)

Thay một đoạn giá trị giống nhau **liên tiếp** bằng cặp (giá trị, độ dài). `count`, `sum` tính được trên run: cộng độ dài, hoặc cộng `giá trị × độ dài`. Parquet dùng dạng lai: header số nguyên biến độ dài, bit thấp cho biết nhóm tiếp theo là run lặp hay các nhóm 8 giá trị bit-pack, để đoạn không lặp không bị phạt. [PQ]

**Điều kiện biên:** không lặp liền nhau thì mỗi giá trị thành một run và kết quả **phình ra**.

### 2.3 Delta encoding

Lưu hiệu giữa hai giá trị kề nhau: id tăng dần, timestamp, số đo thay đổi chậm. Bản thân delta chưa tiết kiệm byte nào nếu vẫn lưu int64; nó chỉ làm số **nhỏ đi** để bước sau đóng gói. Giá phải trả: lấy giá trị thứ *k* phải cộng dồn từ một mốc, nên dữ liệu được chia khối, mỗi khối có giá trị mốc riêng.

`DELTA_BINARY_PACKED` của Parquet chia khối thành miniblock; mỗi khối lấy **delta nhỏ nhất** làm mốc, trừ đi để mọi số không âm, rồi mỗi miniblock dùng độ rộng bit riêng. Ví dụ trong đặc tả: dãy 7, 5, 3, 1, 2, 3, 4, 5 có delta nhỏ nhất −2; sau khi trừ còn 0, 0, 0, 3, 3, 3, 3, mỗi số 2 bit. [PQ]

Biến thể *delta-of-delta* (ClickHouse gọi là `DoubleDelta`) lưu hiệu của hiệu, hợp với chuỗi tăng bước gần cố định như timestamp lấy mẫu đều. [C2]

### 2.4 Frame of reference (FOR)

Chọn một mốc cho cả khối (thường là min), lưu `giá_trị − mốc`. Lấy ngẫu nhiên một phần tử là O(1): đọc đúng số bit ở vị trí `k × w` rồi cộng mốc. Điểm yếu: **một** giá trị ngoại lai làm cả khối phải dùng độ rộng lớn. Họ PFOR tách ngoại lệ ra lưu riêng, không nén. [PF]

### 2.5 Bit-packing

Mọi giá trị trong khối dùng đúng *w* bit, xếp sát nhau. Tám số 0..7 ở int32 tốn 32 byte; ở 3 bit tốn 3 byte. [PQ] Vì mọi phần tử cùng độ rộng, vòng giải mã không rẽ nhánh theo dữ liệu và chạy tốt với SIMD [LB]. Đây là bước cuối của dictionary, delta và FOR.

### 2.6 Số đo trên một triệu hàng

Dữ liệu tổng hợp "đơn hàng" (mã ở phụ lục): `id` tăng liên tục, `ts` tăng ngẫu nhiên 0–2000 ms mỗi hàng, `status` 5 giá trị lệch (65% là `DONE`), `amount` ngẫu nhiên đều, `customer_id` từ 1 đến 50 000.

| Cột | Cách lưu | Kích thước |
|---|---|---|
| `id` | int64 thô | 8,000 MB |
| | FOR + bit-pack (20 bit) | 2,500 MB |
| | delta + FOR, khối 1024 | **0,009 MB** |
| | zstd-3 trên int64 | 1,015 MB |
| `ts` | delta + FOR, khối 1024 | **1,384 MB** |
| | zstd-3 trên int64 | 2,068 MB |
| | delta (int16) rồi zstd-3 | 1,601 MB |
| `status` | text | 5,651 MB |
| | dictionary + bit-pack (3 bit) | **0,375 MB** |
| | RLE khi chưa sắp (539 210 run) | 2,696 MB |
| | RLE khi đã sắp (5 run) | **25 byte** |
| | zstd-3 trên text | 0,618 MB |
| `amount` | FOR + bit-pack (23 bit) | **2,875 MB** |
| | zstd-3 trên int64 | 3,552 MB |

Ba điều đọc ra:

1. Encoding đúng kiểu thắng zstd ở mọi cột trong bảng. `id` chênh hơn trăm lần vì delta là hằng số 1, biết được điều đó thì mỗi giá trị cần 0 bit.
2. `amount` là ngẫu nhiên đều: không có trật tự nào ngoài khoảng giá trị, nên 23 bit gần như là sàn.
3. Cùng cột `status`, RLE tốt nhất hoặc tệ tuỳ **thứ tự hàng**.

---

## 3. Nén trong cây và trong khối khoá đã sắp

![[Database-Mastery/assets/dbm-l1-16-prefix-va-page-so-voi-cot.svg]]

### 3.1 Prefix (front) compression

Khoá đã sắp thì hai khoá kề nhau thường chung tiền tố. LevelDB ghi mỗi mục trong data block gồm: số byte **dùng chung** với khoá trước, số byte riêng, độ dài value (ba số varint), phần khoá riêng, rồi value. Cứ mỗi `block_restart_interval` mục lại có một **restart point** lưu khoá đầy đủ; cuối block là mảng offset các restart point. [LV]

Tra một khoá: tìm nhị phân trên mảng restart (ở đó khoá đọc được ngay), rồi quét tuyến tính trong một đoạn, dựng lại khoá dần. Khoảng cách restart là núm đánh đổi: lớn thì nén tốt, quét dài.

Parquet có ý tưởng tương tự cho chuỗi (`DELTA_BYTE_ARRAY`): "axis", "axle", "babble", "babyhood" thành độ dài tiền tố 0, 2, 0, 3 và phần đuôi nối liền. [PQ] RocksDB nén thêm từng block sau khi dựng xong, tuỳ cấu hình. [RDB]

### 3.2 Deduplication trong B-tree của PostgreSQL

PostgreSQL không prefix-compress khoá, nhưng gộp các mục **trùng khoá** thành một *posting list tuple*: khoá ghi một lần, kèm mảng TID đã sắp. [PG1]

- Làm **lười**: chỉ khi một lá sắp phải split (sau khi đã thử dọn mục chết), nên không thêm việc cho mỗi insert bình thường.
- Bật mặc định (`deduplicate_items`).
- Không áp dụng cho một số trường hợp: `numeric`, `jsonb`, `float4`/`float8`, `text` với collation không tất định, kiểu container, index có `INCLUDE`. Lý do chung: hai giá trị "bằng nhau" có thể khác nhau về biểu diễn, gộp lại sẽ mất thông tin. [PG1]

Đo trên 1 triệu hàng (Lab 3):

| Index | Có dedup | Tắt dedup |
|---|---|---|
| `(cust)`, khoảng 20 hàng mỗi giá trị | 7800 kB (975 page) | 21 MB (2749 page) |
| `(st)`, 5 giá trị | 6800 kB (850 page) | 21 MB (2749 page) |
| `UNIQUE (id)` | 21 MB (2745 page) | — |

---

## 4. Page, cột, và đơn vị nén

### 4.1 Vì sao row store nén kém hơn

Một page của row store trộn id, thời gian, trạng thái, số tiền của nhiều hàng. Một cột thì chỉ có một kiểu, giá trị kề nhau cùng phân phối. Đo trên cùng 1 triệu hàng, 40 byte mỗi hàng:

| Bố cục và cách nén | Kích thước | Tỷ lệ |
|---|---|---|
| Theo hàng, thô | 40,00 MB | 1,00× |
| Theo hàng, zstd-3 cả file | 12,91 MB | 3,10× |
| Theo hàng, zstd-3 từng page 8 kB | 11,29 MB | 3,54× |
| Theo cột, zstd-3 | 9,67 MB | 4,14× |
| Theo cột, encoding nhẹ, **không** nén chung | 6,64 MB | 6,02× |

Dòng thứ ba nhỏ hơn dòng thứ hai là điều ngược trực giác, giải thích ở mục 6.6.

Column store còn có lợi ích thứ hai: truy vấn chỉ đọc cột nó cần, và có thể lọc trên mã trước rồi mới dựng lại giá trị cho những hàng còn lại (*late materialization*) [AB]. Cái giá: đọc hoặc ghi **một hàng đầy đủ** phải đụng nhiều vùng.

### 4.2 PostgreSQL: nén theo giá trị, không theo page

Heap page của PostgreSQL không được nén. Cơ chế **TOAST** chỉ kích hoạt khi một hàng vượt khoảng 2 kB: nén các giá trị biến độ dài và, nếu vẫn lớn, đẩy ra bảng TOAST; chiến lược chọn theo cột (`PLAIN`, `EXTENDED`, `EXTERNAL`, `MAIN`). [PG2] Thuật toán chọn được theo cột: `pglz` hoặc `lz4` (cần build có hỗ trợ).

Hệ quả: một bảng 500 triệu hàng, mỗi hàng 300 byte JSON lặp đi lặp lại tên khoá, **không được nén chút nào**, vì không hàng nào chạm ngưỡng.

### 4.3 InnoDB: hai cơ chế khác nhau

**Page compression** (`COMPRESSION="zlib"` hoặc `lz4`): page được nén lúc ghi ra, rồi phần thừa được trả cho filesystem bằng **hole punching**; chỉ dùng với file-per-table. Chỉ có lợi khi page nén không lớn hơn *kích thước page trừ một block filesystem*: page 16 kB trên block 4 kB phải nén còn tối đa 12 kB. `ALTER TABLE` chỉ tác động page ghi mới cho tới khi `OPTIMIZE TABLE`. [MY1] Trong buffer pool page ở dạng không nén.

**Table compression** (`ROW_FORMAT=COMPRESSED`): page trên đĩa có kích thước nén cố định; nén bằng zlib (LZ77). [MY2] Cơ chế này đáng mổ ở mục 6.1.

---

## 5. Khi nào nén làm truy vấn nhanh hơn

Gọi *S* là kích thước thô, *r* tỷ lệ nén, *B* băng thông đọc, *D* tốc độ giải (tính theo byte thô). Đọc thô tốn `S/B`. Đọc nén, giả sử đọc và giải **nối tiếp** nhau, tốn `S/(rB) + S/D`. Nén thắng khi:

```
B < D × (1 − 1/r)
```

Thay số của bảng lzbench trong README zstd (i7-9700K, corpus Silesia) [ZS]:

| Codec | Tỷ lệ | Nén | Giải | Ngưỡng *B* (suy ra) |
|---|---|---|---|---|
| lz4 1.10.0 | 2,101 | 675 MB/s | 3850 MB/s | ≈ 2,0 GB/s |
| snappy 1.2.1 | 2,089 | 520 MB/s | 1500 MB/s | ≈ 780 MB/s |
| zstd 1.5.7 `-1` | 2,896 | 510 MB/s | 1550 MB/s | ≈ 1,0 GB/s |
| zlib 1.3.1 `-1` | 2,743 | 105 MB/s | 390 MB/s | ≈ 250 MB/s |

Cách đọc: với đĩa hoặc mạng chậm hơn ngưỡng, một luồng đọc nén xong sớm hơn đọc thô. Công thức là mô hình thô: nhiều luồng giải song song nâng *D* lên; dữ liệu đã nằm trong RAM thì *B* rất lớn và nén chỉ còn lợi nhờ **chứa được nhiều hơn trong cache**, hoặc nhờ tính thẳng trên mã.

**Tính trên dữ liệu đã mã hoá** là chỗ thắng tuyệt đối, vì không có bước giải. Đếm số hàng `status = DONE` trên 1 triệu giá trị (numpy, một lần chạy):

| Cách | Thời gian |
|---|---|
| So sánh chuỗi | 21 ms |
| So sánh mã dictionary 1 byte | 5 ms |
| Cộng độ dài run (bảng đã sắp) | 19 µs |

Lần chạy trước đó trên cùng sandbox cho 88 ms, 0,95 ms và 53 µs. Con số tuyệt đối dao động mạnh; khoảng cách về bậc độ lớn thì ổn định.

---

## 6. Những vấn đề hóc búa

### 6.1 Update một page đã nén

**Hiện tượng.** Bảng `ROW_FORMAT=COMPRESSED` dưới tải update có CPU cao, page split nhiều hơn, redo phình ra.

**Cơ chế.** Sửa vài byte trong dữ liệu nén làm thay đổi cả dòng nén phía sau, và kích thước mới không đoán trước được. Nếu vượt kích thước page nén thì không có chỗ để ghi. InnoDB xử lý bằng nhiều lớp [MY2]:

1. Mỗi page nén có một **modification log** không nén; thay đổi nhỏ được ghi nối vào đó.
2. Log đầy thì giải nén, áp thay đổi, **nén lại** cả page.
3. Nén lại không vừa (**compression failure**) thì split page rồi thử lại.
4. Để giảm lần hỏng, InnoDB tự chừa chỗ trống trong page khi tỷ lệ hỏng cao (`innodb_compression_failure_threshold_pct`, `innodb_compression_pad_pct_max`).
5. Mỗi lần tổ chức lại page nén, cả page nén được chép vào redo log.
6. Buffer pool có thể giữ bản nén, bản giải, hoặc cả hai, và tự điều chỉnh giữa tiết kiệm I/O với tiết kiệm CPU.

**Giới hạn.** Dữ liệu đã nén sẵn (ảnh JPEG) không nén thêm được, chỉ tốn CPU và gây hỏng nén. [MY2]

**Đo.** Tỷ lệ thao tác nén thành công trong `INFORMATION_SCHEMA.INNODB_CMP` (cột `compress_ops` và `compress_ops_ok`; đã xem trên MySQL 8.0.46).

**Xử lý.** Dành cho bảng đọc nhiều, chuỗi dài lặp nhiều; thử bằng dữ liệu và tải thật trước; tăng `KEY_BLOCK_SIZE` nếu hỏng nén nhiều.

**Lối thoát bằng kiến trúc.** Engine ghi file bất biến (LSM, column store) không bao giờ sửa khối nén tại chỗ: thay đổi đi vào bộ nhớ hoặc file mới, merge sau đó nén lại một lần. Cái giá chuyển sang write amplification và đọc phải gộp nhiều file.

### 6.2 Hole punching: nén mà không chắc giải phóng được gì

**Hiện tượng.** Bật page compression nhưng `du` gần như không giảm, hoặc giảm rồi nhưng thao tác với file chậm và sao lưu lại to ra.

**Cơ chế.** InnoDB vẫn đặt page ở offset bội số 16 kB; chỗ tiết kiệm chỉ là các block filesystem bị đục lỗ ở đuôi mỗi page. [MY1] Tiết kiệm bị **lượng tử hoá** theo block: page nén còn 12,1 kB trên block 4 kB thì chiếm đủ 16 kB. Công cụ sao chép không hiểu sparse file có thể điền lại các lỗ ◇, và file nhiều lỗ làm tăng phân mảnh ◇.

**Đo.** `INFORMATION_SCHEMA.INNODB_TABLESPACES`: so `FILE_SIZE` với `ALLOCATED_SIZE`, xem `FS_BLOCK_SIZE`. [MY1]

**Xử lý.** Kiểm tra filesystem hỗ trợ hole punching, đo tỷ lệ thật trước khi áp dụng đại trà, và diễn tập backup/restore.

### 6.3 Trùng lặp giữa các hàng mà không ai thấy

**Hiện tượng.** Hàng triệu bản ghi JSON nhỏ, cùng bộ khoá, dung lượng không giảm dù "đã bật lz4".

**Cơ chế.** Nén **theo từng giá trị** chỉ thấy trùng lặp bên trong giá trị đó. Tên khoá lặp ở mọi hàng là trùng lặp **giữa** các hàng. Với PostgreSQL, giá trị nhỏ còn không được nén vì chưa tới ngưỡng TOAST. [PG2]

**Cách hệ khác xử lý.** Nén theo block (LSM, column store) thấy nhiều hàng cùng lúc. Zstandard có chế độ **huấn luyện từ điển** từ mẫu (`zstd --train`) để nén tốt các bản ghi cỡ 1 kB. [ZS]

**Trong PostgreSQL.** Tách các khoá ổn định thành cột có kiểu; chuyển giá trị chuỗi lặp nhiều sang bảng tra cứu (dictionary encoding thủ công); hoặc nén ở tầng filesystem và chấp nhận cái giá vận hành.

**Đo.** `pg_column_size(col)` so với `octet_length(col)`; `pg_column_compression(col)` trả NULL nghĩa là giá trị không được nén.

### 6.4 Thứ tự sắp xếp: chỉ chọn được một

**Hiện tượng.** Cùng schema, cùng codec, hai bảng columnar chênh dung lượng nhiều lần.

**Cơ chế.** RLE và delta sống nhờ giá trị kề nhau giống hoặc gần nhau. Trong bảng đo ở mục 2.6, `status` chưa sắp cho 539 210 run (2,7 MB), đã sắp cho 5 run. Nhưng bảng chỉ có **một** thứ tự vật lý: sắp theo `status` thì `id` và `ts` mất tính tăng dần trên toàn bảng.

**Cách hệ thống xử lý.** Sắp theo khoá nhiều cột, **cardinality thấp đứng trước**: `(status, ts)` cho `status` thành vài run dài, còn `ts` vẫn tăng dần bên trong mỗi run. Một số hệ giữ thêm bản sao với thứ tự khác (projection) [AB], trả bằng dung lượng và chi phí ghi (phần chi phí ghi là suy luận của tôi).

**Giới hạn.** Cột không nằm trong khoá sắp và không tương quan với khoá gần như không được hưởng gì.

**Thực tế.** Chọn khoá sắp theo **cả** truy vấn lọc lẫn tỷ lệ nén, rồi đo trên mẫu dữ liệu thật.

### 6.5 Đơn vị nén lớn hay đọc một hàng nhanh

**Hiện tượng.** Tăng kích thước block nén làm file nhỏ đi nhưng tra cứu theo khoá chậm đi.

**Cơ chế.** Bộ nén đa dụng tham chiếu ngược tới byte đã giải trước đó, nên không nhảy vào giữa khối được. Đọc 100 byte trong khối 128 kB nghĩa là đọc và giải phần lớn khối. Đây là **read amplification** do nén.

**Cách xử lý ở mức định dạng.** Chia nhỏ thành đơn vị có điểm vào: restart point [LV], miniblock [PQ], block trong SSTable [RDB]. Giữ block đã giải trong cache thì lần sau không giải lại, nhưng tốn chỗ; giữ bản nén thì chứa được nhiều hơn nhưng giải mỗi lần đọc.

**Đo.** Số byte giải trên mỗi byte trả về; phân vị độ trễ của point lookup trước và sau khi đổi kích thước block.

### 6.6 Nén từng page lại nhỏ hơn nén cả file

**Hiện tượng.** Cùng dữ liệu theo hàng, zstd mức 3: cả file 12,91 MB, cắt từng khúc 8 kB rồi nén riêng 11,29 MB.

**Kỳ vọng thông thường** là ngược lại, vì cả file cho bộ nén cửa sổ rộng hơn.

**Nguyên nhân (đã kiểm bằng thực nghiệm).** "Mức nén" của zstd không phải một bộ tham số cố định: thư viện chọn tham số **theo kích thước đầu vào** [CL]. Ở mức 3, đầu vào lớn và đầu vào cỡ 8 kB khác nhau ở cửa sổ (`window_log` 21 so với 13), hai bảng băm, `search_log` và `min_match` (5 so với 4). Ép cả bộ tham số của đầu vào 8 kB lên **cả file** cho 11,16 MB, nhỏ hơn cả hai.

Đổi từng tham số một cho thấy yếu tố chính là **cửa sổ**: giữ nguyên bộ tham số lớn và chỉ hạ `window_log` xuống 13 đã cho 11,16 MB; nâng dần 15, 17, 19, 21 cho 11,40, 11,85, 12,76, 12,91 MB. Ngược lại, chỉ đổi `min_match` từ 5 thành 4 làm kết quả **tệ hơn** (13,00 MB). Cách hiểu của tôi ◇: cửa sổ rộng cho bộ nén chọn những đoạn khớp ở rất xa, mã hoá khoảng cách đó tốn hơn phần tiết kiệm được.

| Kích thước khúc | zstd-3, tổng |
|---|---|
| 8 kB | 11,29 MB |
| 16 kB | 11,30 MB |
| 64 kB | 11,58 MB |
| 256 kB | 12,14 MB |
| cả file | 12,91 MB |

**Bài học.** Mức cao hơn không bảo đảm nhỏ hơn trên mọi dữ liệu. Đo trên dữ liệu của chính mình, đúng kích thước đơn vị mà engine sẽ dùng. Kết quả này là đặc thù của bộ dữ liệu tổng hợp, không phải quy luật.

### 6.7 Nén WAL: đổi CPU lấy băng thông ghi

**Hiện tượng.** Sau mỗi checkpoint, lượng WAL tăng vọt.

**Cơ chế.** Lần sửa đầu tiên trên một page sau checkpoint ghi **cả page** vào WAL (full-page write, xem L1-03). Đó là phần nén được. `wal_compression` mặc định tắt, nhận `pglz`, `lz4`, `zstd`. [PG3]

**Đo (Lab 4).** Update 8000 hàng rải đều ngay sau `CHECKPOINT`, bảng mới tạo cho mỗi lần:

| `wal_compression` | Full-page image | Byte WAL | Thời gian update |
|---|---|---|---|
| off | 5319 | 44 598 732 | 105 ms |
| pglz | 5319 | 29 827 547 | 950 ms |
| lz4 | 5319 | 30 679 950 | 181 ms |
| zstd | 5318 | 20 157 991 | 492 ms |

Đây là một lần chạy trên một máy nhỏ, đĩa ảo rất nhanh, nên thời gian chủ yếu phản ánh CPU. Trên đĩa hoặc đường replication chậm, bớt 30–55% byte có thể làm commit nhanh hơn ◇.

**Xử lý.** Bật khi WAL hoặc băng thông replication là nút cổ chai; ưu tiên `lz4` nếu nhạy CPU, `zstd` nếu nhạy băng thông; giãn checkpoint để giảm số full-page image ngay từ đầu.

---

## 7. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Lab 1 chạy bằng Python 3 với numpy, zstandard, zlib (hạt giống cố định 42). Lab 2–4 chạy trên PostgreSQL 16.16 build có lz4 và zstd, `shared_buffers = 32MB`. Kích thước lặp lại được; thời gian thì dao động.

### Lab 1 — Encoding và codec

Chạy `enc.py` ở phụ lục. Tốc độ một luồng trên dữ liệu theo hàng ở lần chạy cuối:

| Codec | Tỷ lệ | Nén | Giải |
|---|---|---|---|
| zlib-6 | 2,94× | 32 MB/s | 513 MB/s |
| zstd-1 | 3,37× | 460 MB/s | 1447 MB/s |
| zstd-3 | 3,10× | 283 MB/s | 1152 MB/s |
| zstd-9 | 3,61× | 53 MB/s | 1084 MB/s |

Một lần chạy trước đó trên cùng sandbox cho tốc độ thấp hơn vài lần, nên chỉ dùng bảng này để so tương đối.

### Lab 2 — TOAST với pglz, lz4, EXTERNAL

```sql
CREATE TABLE src AS SELECT g id, (SELECT string_agg(format(
  '{"sku":"SKU-%s","qty":%s,"status":"DELIVERED","note":"%s"}',
  (g*i)%5000, i%7, md5((g*i)::text)), ',') FROM generate_series(1,60) i) body
FROM generate_series(1,5000) g;
CREATE TABLE doc_pglz(id int, body text COMPRESSION pglz);
CREATE TABLE doc_lz4 (id int, body text COMPRESSION lz4);
CREATE TABLE doc_ext (id int, body text);
ALTER TABLE doc_ext ALTER body SET STORAGE EXTERNAL;
INSERT INTO doc_pglz SELECT id, body||'' FROM src;   -- tương tự cho hai bảng kia
```

| | pglz | lz4 | EXTERNAL (không nén) |
|---|---|---|---|
| Tổng dung lượng | 15 MB | 15 MB | 30 MB |
| Trung bình mỗi giá trị (thô 5386 byte) | 2675 byte | 2707 byte | 5386 byte |
| `INSERT` 5000 hàng | 460 ms | 116 ms | 114 ms |
| `sum(length(body))` | 105 ms | 76 ms | 75 ms |
| `LIKE '%SKU-4999"%'` | 59 ms | 39 ms | 43 ms |

Ở đây lz4 nén gần bằng pglz mà ghi nhanh gấp bốn. Chuỗi `md5` chiếm phần lớn nên tỷ lệ chỉ khoảng 2 lần; một lần chạy khác với văn bản lặp nhiều hơn cho tỷ lệ gần 10 lần. Tỷ lệ nén là thuộc tính của **dữ liệu**.

### Lab 3 — B-tree deduplication

```sql
CREATE TABLE ev AS SELECT g id, g%5 st, (random()*50000)::int cust FROM generate_series(1,1000000) g;
CREATE INDEX ev_cust_dedup   ON ev(cust);
CREATE INDEX ev_cust_nodedup ON ev(cust) WITH (deduplicate_items=off);
CREATE INDEX ev_st_dedup     ON ev(st);
CREATE INDEX ev_st_nodedup   ON ev(st) WITH (deduplicate_items=off);
CREATE UNIQUE INDEX ev_id    ON ev(id);
SELECT relname, pg_relation_size(oid)/8192 pages FROM pg_class WHERE relname ~ '^ev';
```

### Lab 4 — wal_compression

```sql
CREATE TABLE ev2 AS SELECT g id, g%5 st, (random()*50000)::int cust, md5(g::text) pad
  FROM generate_series(1,400000) g;
CREATE INDEX ON ev2(cust); CREATE UNIQUE INDEX ON ev2(id); VACUUM ANALYZE ev2;
SET wal_compression = lz4;   -- off | pglz | lz4 | zstd, tạo lại ev2 cho mỗi giá trị
CHECKPOINT;
EXPLAIN (ANALYZE, WAL, COSTS OFF, TIMING OFF) UPDATE ev2 SET cust = cust + 1 WHERE id % 50 = 0;
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "Nén luôn làm database chậm đi"
> Khi I/O là nút cổ chai thì đọc ít byte hơn thắng. Khi tính được trên mã thì còn không phải giải.

> [!question]- "PostgreSQL bật lz4 là cả bảng được nén"
> Chỉ giá trị biến độ dài trong những hàng vượt ngưỡng TOAST. Heap page không được nén. [PG2]

> [!question]- "Mức nén cao hơn thì file nhỏ hơn"
> Thường vậy, không phải luôn luôn (mục 6.6).

> [!question]- "Column store nhỏ hơn vì dùng codec tốt hơn"
> Phần lớn lợi thế đến từ bố cục: cùng zstd-3, theo cột 9,67 MB so với theo hàng 12,91 MB; thêm encoding đúng kiểu còn 6,64 MB.

> [!question]- "Delta encoding tự nó đã tiết kiệm chỗ"
> Delta chỉ làm số nhỏ đi. Tiết kiệm đến từ bit-packing, FOR hoặc codec chạy sau. [C2]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Cột 10 triệu hàng, 200 giá trị khác nhau, phân bố ngẫu nhiên. Dictionary + bit-pack tốn khoảng bao nhiêu?
> 8 bit mỗi mã (2⁷ < 200 ≤ 2⁸), khoảng 10 MB, cộng từ điển không đáng kể. RLE vô ích vì hiếm khi lặp liền.

> [!question]- Câu 2. Khối 1024 timestamp chênh nhau đúng 1000 ms. Delta + FOR cần mấy bit mỗi giá trị?
> Mọi delta bằng 1000, trừ mốc còn 0: **0 bit**, chỉ còn phần đầu khối (giá trị đầu, mốc, độ rộng).

> [!question]- Câu 3. Codec tỷ lệ 3, giải 1500 MB/s. Đĩa đọc 3 GB/s, một luồng. Nén có làm quét nhanh hơn không?
> Ngưỡng 1500 × (1 − 1/3) = 1000 MB/s. Đĩa nhanh hơn ngưỡng nên không, trừ khi giải song song, tính trên mã, hoặc nhờ cache chứa được nhiều hơn.

> [!question]- Câu 4. Vì sao index trên cột `numeric` không được deduplicate?
> Hai giá trị bằng nhau (1.0 và 1.00) khác biểu diễn; gộp chung một khoá sẽ mất số chữ số thập phân hiển thị. [PG1]

> [!question]- Câu 5. Vì sao prefix compression cần restart point?
> Mỗi khoá chỉ có nghĩa khi biết khoá trước. Restart point là chỗ đọc được khoá đầy đủ, cho phép tìm nhị phân và giới hạn đoạn phải quét. [LV]

> [!question]- Câu 6. Nên nén trước hay mã hoá bảo mật trước?
> Nén trước: dữ liệu đã mã hoá trông ngẫu nhiên, không nén được. [C2]

---

## 10. Checklist thực hành

- [ ] Biết engine nén **đơn vị nào**: giá trị, block, page hay cột.
- [ ] Đo tỷ lệ thật trên mẫu dữ liệu thật, không lấy số quảng cáo.
- [ ] Với column store: khoá sắp được chọn có tính đến tỷ lệ nén.
- [ ] Đo cả point lookup sau khi đổi kích thước block hoặc mức nén.
- [ ] Không nén lại dữ liệu đã nén (ảnh, video, file zip).
- [ ] WAL compression được quyết định bằng số byte WAL, CPU và lag đo được.

---

## Phụ lục: `enc.py` (rút gọn phần đo kích thước)

```python
import numpy as np, zstandard
rng=np.random.default_rng(42); N=1_000_000
ids=np.arange(1,N+1,dtype=np.int64)+5_000_000_000
ts=np.int64(1_766_000_000_000)+np.cumsum(rng.integers(0,2000,N)).astype(np.int64)
status=rng.choice(5,N,p=[.05,.10,.15,.65,.05]).astype(np.int64)
amount=rng.integers(10_000,5_000_000,N).astype(np.int64)
cust=rng.integers(1,50_001,N).astype(np.int64)
bits=lambda m: max(1,int(m).bit_length()); packed=lambda n,w:(n*w+7)//8
def for_bp(a): return packed(len(a),bits(a.max()-a.min()))+8
def delta_for(a,block=1024):
    d=np.diff(a); tot=8
    for i in range(0,len(d),block):
        b=d[i:i+block]; r=int(b.max()-b.min()); tot+=9+packed(len(b),bits(r) if r else 0)
    return tot
z=zstandard.ZstdCompressor(level=3); zs=lambda b:len(z.compress(b))
rec=np.zeros(N,dtype=[(n,'<i8') for n in ('id','ts','st','am','cu')])
for n,a in zip(rec.dtype.names,(ids,ts,status,amount,cust)): rec[n]=a
rb=rec.tobytes(); cb=b"".join(a.tobytes() for a in (ids,ts,status,amount,cust))
print("row zstd", zs(rb), "col zstd", zs(cb))
print("page 8k", sum(zs(rb[i:i+8192]) for i in range(0,len(rb),8192)))
print("light", delta_for(ids)+delta_for(ts)+packed(N,3)+50+for_bp(amount)+for_bp(cust))
# muc 6.6: tham so cua dau vao 8 kB ap len ca file
p=zstandard.ZstdCompressionParameters.from_level(3,source_size=8192)
print("ca file, tham so 8k", len(zstandard.ZstdCompressor(compression_params=p).compress(rb)))
# chi ha window_log, giu cac tham so khac cua dau vao lon
P=zstandard.ZstdCompressionParameters; big=P.from_level(3,source_size=len(rb))
kw={n:getattr(big,n) for n in ("chain_log","hash_log","search_log","min_match","target_length","strategy")}
for w in (13,15,17,19,21):
    print(w, len(zstandard.ZstdCompressor(compression_params=P(window_log=w,**kw)).compress(rb)))
```

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng tầng L1: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]] · [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]] · [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| Dictionary page và fallback PLAIN, lai RLE/bit-packing, DELTA_BINARY_PACKED, DELTA_BYTE_ARRAY và các ví dụ | PQ |
| Bảng tốc độ, tỷ lệ codec; huấn luyện từ điển | ZS |
| Định dạng mục trong data block, restart point | LV, RDB |
| B-tree deduplication và ngoại lệ | PG1 |
| TOAST: ngưỡng, chiến lược | PG2 |
| `wal_compression` | PG3 |
| Page compression, hole punching | MY1 |
| `ROW_FORMAT=COMPRESSED` | MY2 |
| Codec mặc định của ClickHouse | C1 |
| Delta, DoubleDelta là bước tiền xử lý; nén trước mã hoá bảo mật | C2 |
| Mọi số đo ở mục 2.6, 3.2, 4.1, 5 (bảng cuối), 6.6, 6.7, 7 | Chạy trực tiếp trong phiên viết bài |
| Ngưỡng *B* ở mục 5 | Tôi suy ra từ số của ZS bằng công thức trong bài |

- **PQ** — Apache Parquet, *Encodings*: https://parquet.apache.org/docs/file-format/data-pages/encodings/
- **ZS** — Zstandard README: https://raw.githubusercontent.com/facebook/zstd/dev/README.md
- **LV** — LevelDB, `table/block_builder.cc`: https://raw.githubusercontent.com/google/leveldb/main/table/block_builder.cc
- **RDB** — RocksDB wiki, *BlockBasedTable format*: https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format
- **PG1** — PostgreSQL, *B-Tree Indexes*: https://www.postgresql.org/docs/current/btree.html
- **PG2** — PostgreSQL, *TOAST*: https://www.postgresql.org/docs/current/storage-toast.html
- **PG3** — PostgreSQL, *Write Ahead Log configuration*: https://www.postgresql.org/docs/current/runtime-config-wal.html
- **MY1** — MySQL 8.4, *InnoDB Page Compression*: https://dev.mysql.com/doc/refman/8.4/en/innodb-page-compression.html
- **MY2** — MySQL 8.4, *How Compression Works for InnoDB Tables*: https://dev.mysql.com/doc/refman/8.4/en/innodb-compression-internals.html
- **C1** — ClickHouse, *CREATE TABLE*: https://clickhouse.com/docs/sql-reference/statements/create/table
- **C2** — ClickHouse, *Column compression codecs*: https://clickhouse.com/docs/reference/statements/create/table/codec.md
- **PF** — Zukowski, Héman, Nes, Boncz, *Super-Scalar RAM-CPU Cache Compression*, ICDE 2006: https://core.ac.uk/download/301631126.pdf
- **LB** — Lemire & Boytsov, *Decoding billions of integers per second through vectorization*: https://arxiv.org/pdf/1209.2137v5.pdf
- **AB** — Abadi và cộng sự, *The Design and Implementation of Modern Column-Oriented Database Systems*: https://ir.cwi.nl/pub/21772/1900000024-Abadi-Vol5-DBS-024.pdf
- **CL** — Zstandard 1.5.7, `lib/compress/clevels.h`: https://raw.githubusercontent.com/facebook/zstd/v1.5.7/lib/compress/clevels.h

> Lưu ý trung thực: (1) Dữ liệu đo là dữ liệu **tổng hợp**; `id` liên tục tuyệt đối là trường hợp đẹp nhất của delta. (2) Kích thước ở Lab 1 là kích thước tính theo công thức đóng gói cho các encoding nhẹ (chưa gồm metadata của một định dạng file thật), còn số zstd/zlib là nén thật. (3) Tốc độ lz4 và snappy lấy từ README zstd, không đo ở đây. (4) Mô hình ngưỡng ở mục 5 bỏ qua pipeline đọc và giải song song. (5) Các điểm ◇ chưa mở nguồn đối chiếu: hành vi công cụ sao chép và phân mảnh với sparse file, lợi ích độ trễ của WAL compression trên đường chậm. (6) Giải thích mục 6.6 dựa trên tham số mà thư viện python-zstandard trả về và phép đổi từng tham số trên bộ dữ liệu này; phiên bản libzstd khác có thể chọn khác. Lý do vì sao cửa sổ rộng làm kết quả tệ đi chưa được kiểm chứng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15 Phần cứng và hệ điều hành dưới database]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17 Quản lý bộ nhớ và thay trang]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15 Phần cứng và hệ điều hành dưới database]] · [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17 Quản lý bộ nhớ và thay trang]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
