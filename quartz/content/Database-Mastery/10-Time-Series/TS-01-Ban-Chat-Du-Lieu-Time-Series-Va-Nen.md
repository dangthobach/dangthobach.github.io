---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, time-series, compression, gorilla, delta-of-delta, xor, cardinality, downsampling, retention, learning]
aliases: [Time-series cơ bản, Gorilla compression, delta-of-delta, XOR float compression, high cardinality, nén time-series]
---

# TS-01 — Bản chất dữ liệu time-series và nén

> **Bài này dành cho ai?** Bạn vững PostgreSQL, đã từng nhét số đo vào một bảng `(time, device_id, value)` và thấy nó phình rất nhanh. Bạn muốn hiểu vì sao các time-series database nén được mười lần trở lên, cái giá của việc đó, và vì sao một nhãn `request_id` có thể làm sập cả hệ thống giám sát.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Time-series (xem vị trí của họ này ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài nền; TS-02 (TimescaleDB) và TS-03 (Prometheus TSDB, InfluxDB) dự kiến sẽ dùng lại các khái niệm ở đây.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một "series" là gì, và vì sao số series (cardinality) chứ không phải số điểm mới là thứ làm hệ thống quá tải?
> 2. Delta-of-delta biến một timestamp 64 bit thành 1 bit bằng cách nào, và điều gì làm nó mất tác dụng?
> 3. Vì sao 21.5 → 21.75 nén còn 14 bit, nhưng 22.0 → 21.3 tốn tới 63 bit?
> 4. Vì sao không thể chèn một điểm đến trễ vào giữa một chunk đã nén?
> 5. Vì sao "trung bình của các trung bình" và "percentile của các percentile" cho kết quả sai khi downsampling?
> 6. Vì sao retention xoá theo cả khối thời gian, và hệ quả là dữ liệu sống lâu hơn con số bạn cấu hình?

> [!summary] TL;DR (7 dòng)
> 1. Dữ liệu time-series là **ghi nối đuôi theo thời gian, hiếm khi sửa, đọc theo khoảng thời gian, giá trị giảm dần theo tuổi**. Mọi thiết kế lưu trữ đều khai thác bốn tính chất này.
> 2. Hai mô hình: **series** (metric + tập tag → dãy điểm) và **bảng rộng** (một hàng nhiều cột đo). Series linh hoạt về schema nhưng trả chi phí cố định cho **mỗi tổ hợp tag**.
> 3. **Cardinality** = số series = tích số giá trị của các tag. Tag không giới hạn (user ID, request ID) biến mỗi điểm thành một series riêng.
> 4. Timestamp nén bằng **delta-of-delta**: chu kỳ đều thì sai lệch của sai lệch bằng 0, tốn 1 bit.
> 5. Float nén bằng **XOR với giá trị trước**: giống nhau thì 1 bit, khác ít thì chỉ ghi các bit khác nhau.
> 6. Cả hai là mã hoá **dòng tuần tự**: phải giải từ đầu khối, và không chèn được vào giữa. Vì vậy ghi lệch thứ tự (out-of-order) là bài toán riêng.
> 7. **Downsampling** đổi độ phân giải lấy dung lượng; **retention** xoá theo cả khối. Cả hai đều có bẫy về tính đúng.

---

## 0. Ẩn dụ: sổ nhật ký nhiệt độ của kho lạnh

Một người gác kho ghi nhiệt độ mỗi 10 giây vào sổ. Sau vài ngày, họ nhận ra mình đang viết đi viết lại gần như cùng một dòng.

| Người gác kho | Trong time-series database |
|---|---|
| Mỗi tủ lạnh một trang sổ riêng | Một series: metric + tập tag |
| Không ghi lại giờ, chỉ đánh dấu "đúng 10 giây sau" | Delta-of-delta bằng 0, tốn 1 bit |
| Không ghi lại nhiệt độ, chỉ ghi "như trên" | XOR bằng 0, tốn 1 bit |
| Ghi "tăng 0,25 độ" thay vì cả con số | Chỉ ghi các bit khác nhau |
| Muốn biết số lúc 14:07 phải dò từ đầu trang | Giải mã tuần tự từ đầu chunk |
| Phát hiện quên một dòng lúc sáng: không còn chỗ chèn | Out-of-order write |
| Cuối tháng chép lại "trung bình mỗi giờ" rồi bỏ sổ chi tiết | Downsampling + retention |
| Mỗi kiện hàng một trang sổ riêng, chỉ ghi một dòng | High cardinality: sổ dày lên vì bìa và mục lục, không phải vì số liệu |

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Phần thuật toán dựa trên bài báo **Gorilla** (Facebook, VLDB 2015). [G1] Đây là nguồn gốc của cả hai kỹ thuật delta-of-delta và XOR float mà hầu hết hệ time-series hiện nay dùng hoặc biến thể.
> - **Prometheus** mới nhất là 3.16.0 (2026-11-04), bản 3.17.0-rc.0 đang chạy thử. Định dạng chunk hiện có `XOR` và một mã hoá mới hơn là `XOR2`. [P4][PR]
> - **TimescaleDB** mới nhất là 2.32.1 (2026-11-19). Từ 2.32.0, cột số nguyên và timestamp mặc định dùng *Adaptive Integer Compressor* thay cho tổ hợp delta-of-delta + Simple-8b + RLE của các bản trước; float vẫn dùng nén XOR dựa trên Gorilla. [T1][TR]
> - Bài này mô tả **nguyên lý**; định dạng cụ thể trên đĩa của từng hệ nằm ở các bài sau của track.

---

## 2. Dữ liệu time-series khác gì dữ liệu nghiệp vụ

Một bảng đơn hàng và một bảng số đo cảm biến đều "có cột thời gian", nhưng khối lượng công việc khác hẳn:

| Tính chất | Dữ liệu nghiệp vụ (OLTP) | Dữ liệu time-series |
|---|---|---|
| Ghi | Rải khắp bảng, có `UPDATE` | Gần như chỉ `INSERT`, tập trung ở "bây giờ" |
| Sửa/xoá | Thường xuyên, từng hàng | Hiếm; xoá theo cả khoảng thời gian cũ |
| Đọc | Theo khoá, từng hàng | Theo khoảng thời gian của vài series, thường kèm tổng hợp |
| Giá trị liền kề | Không liên quan | **Rất giống nhau** (cùng chu kỳ, cùng độ lớn) |
| Giá trị theo tuổi | Không đổi | Giảm nhanh: tuần trước cần từng giây, năm trước chỉ cần theo giờ |

Bốn hệ quả thiết kế, và cũng là bốn phần chính của bài:

1. Ghi tập trung ở hiện tại → chia dữ liệu thành **khối theo thời gian** (chunk, block); chỉ khối mới nhất cần ghi được.
2. Giá trị liền kề giống nhau → **nén theo sai lệch** thay vì nén tổng quát.
3. Hiếm khi sửa → khối cũ có thể **bất biến**, đổi lại ghi lệch thứ tự thành khó.
4. Giá trị giảm theo tuổi → **downsampling** và **retention** là tính năng lõi, không phải việc dọn dẹp phụ.

So với PostgreSQL thuần: một hàng `(timestamptz, bigint, double precision)` đã là 24 byte dữ liệu, cộng header của tuple và con trỏ trong page, cộng B-tree index trên thời gian. ◇ Bài báo Gorilla lấy mốc thô 16 byte cho một cặp (timestamp, giá trị) và nén xuống trung bình **1,37 byte**. [G1] Khoảng cách hơn một bậc độ lớn đó là lý do tồn tại của cả họ database này.

---

## 3. Hai mô hình dữ liệu và cardinality

![[Database-Mastery/assets/dbm-ts-01-mo-hinh-series-va-cardinality.svg]]

### 3.1 Mô hình series

Mỗi dãy số đo được nhận diện bằng **tên metric cộng một tập cặp nhãn** (label, tag). Trong Prometheus, đổi giá trị của một nhãn, thêm hoặc bớt một nhãn đều tạo ra series **mới**; mỗi mẫu gồm một giá trị float64 (hoặc native histogram) và một timestamp độ chính xác mili-giây. [P1] InfluxDB thế hệ TSM gọi khái niệm tương đương là *series key*: tổ hợp duy nhất của measurement và tag set; tag được lập chỉ mục, field (giá trị đo) thì không. [I1]

Mô hình này có ba đặc điểm:

- **Không cần khai báo schema.** Metric mới chỉ là một tên mới.
- **Mỗi series là một dòng dữ liệu độc lập**, có chunk nén riêng. Vì các điểm trong cùng series giống nhau nhất, nén theo series cho tỷ lệ tốt nhất.
- **Tra cứu là bài toán chỉ mục**: từ điều kiện trên nhãn (`site="hn"`) phải tìm ra tập series khớp, rồi mới đọc dữ liệu. Chỉ mục này là inverted index từ cặp nhãn tới danh sách series.

### 3.2 Mô hình bảng rộng

Một hàng là một lần đo của một thiết bị, các đại lượng đo cùng lúc nằm cùng hàng, tag là cột thường. Đây là cách các hệ dựng trên SQL (TimescaleDB, và các engine cột) tổ chức. Ưu điểm: dùng được JOIN, kiểu dữ liệu, ràng buộc; nhiều đại lượng cùng thời điểm chỉ lưu timestamp một lần. Nhược điểm: thêm đại lượng mới là đổi schema, và hệ thống phải tự tìm cách gom các hàng "cùng series" lại gần nhau thì nén mới hiệu quả (TimescaleDB làm việc này bằng `segmentby`, sẽ nói ở TS-02).

Hai mô hình không loại trừ nhau: bảng hẹp `(time, series_id, value)` trong SQL chính là mô hình series; còn một "series" có nhiều field của InfluxDB lại gần với bảng rộng.

### 3.3 Cardinality sinh ra từ đâu

Số series đang tồn tại bằng **tích** số giá trị phân biệt của các nhãn (trừ những tổ hợp không xảy ra). 50 metric × 20 site × 500 thiết bị là 500 nghìn series, một con số bình thường. Thêm một nhãn có 1 triệu giá trị mỗi ngày thì mỗi điểm đo trở thành một series riêng chỉ có một mẫu.

Vì sao đó là thảm hoạ chứ không chỉ là "nhiều dữ liệu hơn"? Vì mọi kỹ thuật nén trong bài này lấy lợi từ việc **nhiều điểm chung một series**, còn chi phí cho mỗi series là **cố định**:

- Một khối theo định dạng Gorilla chứa đúng một điểm tốn 64 bit header + 14 bit timestamp + 64 bit giá trị = **142 bit, khoảng 18 byte**, so với trung bình 1,37 byte mỗi điểm khi series dài. [G1] (Tôi kiểm lại con số 142 bit bằng lab ở mục 11.)
- Mỗi series cần một bản ghi trong chỉ mục: toàn bộ chuỗi nhãn của nó, cộng một phần tử trong danh sách của **từng** cặp nhãn.
- Hệ nào giữ series đang hoạt động trong RAM (Prometheus) thì trả chi phí này bằng bộ nhớ.

Tài liệu Prometheus cảnh báo đúng điều này: mỗi tổ hợp nhãn là một series mới, và không nên dùng nhãn cho những chiều có tập giá trị không giới hạn như user ID hay địa chỉ email. [P2]

---

## 4. Nén timestamp: delta-of-delta

![[Database-Mastery/assets/dbm-ts-01-nen-timestamp-delta-of-delta.svg]]

### 4.1 Ý tưởng

Số đo thường đến theo chu kỳ cố định. Nếu lưu:

- **timestamp thô**: mỗi điểm 64 bit;
- **delta** (hiệu với điểm trước): các số nhỏ và gần như giống hệt nhau (10, 10, 10, 11, 9…);
- **delta-of-delta** `D = (tₙ − tₙ₋₁) − (tₙ₋₁ − tₙ₋₂)`: gần như toàn số 0.

Một dãy toàn số 0 thì mã hoá độ dài biến thiên có thể gán cho số 0 đúng **1 bit**.

### 4.2 Định dạng trong Gorilla

Theo mục 4.1.1 của bài báo [G1]:

1. Đầu khối lưu một timestamp mốc 64 bit, căn theo cửa sổ **hai giờ**.
2. Timestamp đầu tiên lưu dạng hiệu với mốc, trong **14 bit** (đủ cho 16 384 giây, tức hơn 4 giờ).
3. Từ điểm thứ hai, tính `D` và ghi theo bảng:

| Khoảng của `D` | Tiền tố | Bit giá trị | Tổng |
|---|---|---|---|
| `D = 0` | `0` | 0 | **1 bit** |
| −63 … 64 | `10` | 7 | 9 bit |
| −255 … 256 | `110` | 9 | 12 bit |
| −2047 … 2048 | `1110` | 12 | 16 bit |
| còn lại | `1111` | 32 | 36 bit |

Trên dữ liệu thật của Facebook, khoảng **96%** timestamp rơi vào trường hợp 1 bit. [G1]

### 4.3 Ví dụ số

Cảm biến đo mỗi 10 giây, điểm thứ tư đến trễ 1 giây:

| # | t (giây) | delta | D | Bit ghi ra | Số bit |
|---|---|---|---|---|---|
| 0 | 10 | 10 (so với mốc 0) | — | hiệu 14 bit | 14 |
| 1 | 20 | 10 | 0 | `0` | 1 |
| 2 | 30 | 10 | 0 | `0` | 1 |
| 3 | 41 | 11 | +1 | `10` + 7 bit | 9 |
| 4 | 50 | 9 | −2 | `10` + 7 bit | 9 |
| 5 | 60 | 10 | +1 | `10` + 7 bit | 9 |
| 6 | 70 | 10 | 0 | `0` | 1 |

Tổng 44 bit cho 7 timestamp, thay vì 448 bit. Chú ý: **một** điểm lệch 1 giây sinh ra **ba** giá trị `D` khác 0 (+1, −2, +1), vì delta-of-delta là đạo hàm bậc hai: nó phạt cả lúc lệch đi, lúc quay về và lúc ổn định lại. Đây là gốc của vấn đề hóc búa số 2.

---

## 5. Nén giá trị float: XOR

![[Database-Mastery/assets/dbm-ts-01-nen-float-xor-gorilla.svg]]

### 5.1 Ý tưởng

Một `double` gồm 1 bit dấu, 11 bit số mũ, 52 bit định trị. Hai số đo liền nhau thường cùng dấu, cùng số mũ, và phần định trị chỉ khác ở vài bit đầu. Phép XOR hai biểu diễn 64 bit cho ra một số có **rất nhiều bit 0 ở đầu và ở cuối**; chỉ đoạn giữa mới mang thông tin.

### 5.2 Định dạng trong Gorilla

Theo mục 4.1.2 [G1], giá trị đầu khối lưu nguyên 64 bit. Với mỗi giá trị sau, XOR với giá trị liền trước rồi:

| Trường hợp | Ghi ra | Chi phí |
|---|---|---|
| XOR = 0 (không đổi) | `0` | **1 bit** |
| Khác 0, và đoạn có nghĩa nằm gọn trong "cửa sổ" (số 0 đầu, số 0 cuối) của lần trước | `10` + các bit trong cửa sổ cũ | 2 + độ dài cửa sổ cũ |
| Khác 0, không nằm gọn | `11` + 5 bit (số bit 0 đầu) + 6 bit (độ dài đoạn có nghĩa) + đoạn có nghĩa | 13 + độ dài |

Trường hợp giữa là một tối ưu tinh tế: nếu vùng khác biệt lần này nằm trong vùng lần trước thì khỏi tốn 11 bit mô tả lại cửa sổ, chấp nhận ghi thừa vài bit 0. Thống kê của bài báo: khoảng 51% giá trị tốn 1 bit, 30% dùng lại cửa sổ (trung bình 26,6 bit), 19% cần cửa sổ mới (trung bình 36,9 bit). [G1]

### 5.3 Ví dụ ở mức bit

```
21.5   = 0x4035800000000000 = 0 10000000011 0101 1000 0000 ... 0
21.75  = 0x4035C00000000000 = 0 10000000011 0101 1100 0000 ... 0
XOR    = 0x0000400000000000 = 0 00000000000 0000 0100 0000 ... 0
                              └── 17 bit 0 ──┘    │└── 46 bit 0 ──┘
                                                  1 bit có nghĩa
ghi ra: 11 | 10001 (17) | 000001 (1) | 1      = 2 + 5 + 6 + 1 = 14 bit
```

Áp cho cả dãy (kết quả do lab ở mục 11 in ra):

| Giá trị | So với giá trị trước | Số bit | Vì sao |
|---|---|---|---|
| 21.5 | đầu khối | 64 | lưu nguyên |
| 21.5 | bằng | 1 | XOR = 0 |
| 21.75 | khác 1 bit định trị | 14 | cửa sổ mới, 1 bit có nghĩa |
| 22.0 | khác 4 bit (số mũ giữ nguyên, định trị đổi) | 17 | cửa sổ mới, 4 bit có nghĩa |
| 21.3 | khác gần hết phần định trị | **63** | cửa sổ mới, 50 bit có nghĩa |
| 21.3 | bằng | 1 | XOR = 0 |

21.5, 21.75 và 22.0 là bội của 1/4 nên phần định trị chỉ có vài bit 1 ở đầu. Còn 21.3 **không biểu diễn chính xác được trong hệ nhị phân**: phần định trị của nó là dãy tuần hoàn `0100 1100 1100…` kín cả 52 bit (`0x40354CCCCCCCCCCD`). XOR của một số "sạch" với một số "kín" gần như không còn bit 0 ở cuối. Đây là gốc của vấn đề hóc búa số 3.

---

## 6. Từ Gorilla tới các hệ thật

| Hệ | Timestamp | Giá trị float | Đơn vị nén |
|---|---|---|---|
| Gorilla (bài báo) | Delta-of-delta, bucket 1/9/12/16/36 bit | XOR, 1 bit / dùng lại cửa sổ / cửa sổ mới | Khối 2 giờ cho mỗi series [G1] |
| Prometheus, chunk `XOR` | `ts_0` dạng varint, `ts_1` lưu delta, từ điểm thứ ba là delta-of-delta độ dài biến thiên (1–68 bit) | XOR độ dài biến thiên (1–77 bit) | Chunk của một series; đầy khi đủ 120 mẫu hoặc hết khoảng thời gian chunk [P4][P9] |
| Prometheus, chunk `XOR2` | Từ mẫu thứ ba, **một tiền tố chung** mã hoá cả delta-of-delta lẫn việc giá trị có đổi không | Như trên, có mã riêng cho giá trị đánh dấu "stale" | Như trên [P4] |
| TimescaleDB columnstore | Trước 2.32: delta, delta-of-delta, Simple-8b, RLE. Từ 2.32.0: Adaptive Integer Compressor chọn cách rẻ nhất cho từng khối | XOR dựa trên Gorilla | Lô tối đa 1000 giá trị mỗi cột [T1][T5] |

Ba điểm đáng chú ý:

- Prometheus lưu timestamp **mili-giây** nên dùng các bucket rộng hơn bài báo (tài liệu định dạng ghi tối đa 68 bit cho một delta-of-delta); kích thước từng bucket tôi không đối chiếu trong đợt này.
- Kích thước khối là một **đánh đổi**: khối dài thì nén tốt hơn (ít header hơn) nhưng đọc một khoảng ngắn phải giải mã nhiều hơn. Bài báo Gorilla chọn 2 giờ sau khi thấy khối dài hơn nữa cho lợi ích giảm dần. [G1]
- Số nguyên không cần XOR: delta rồi đóng gói bit (Simple-8b, frame-of-reference) hoặc RLE thường tốt hơn. TimescaleDB vì thế dùng họ thuật toán riêng cho cột nguyên. [T1]

---

## 7. Ghi lệch thứ tự (out-of-order)

Hai phép mã hoá trên đều là **dòng tuần tự**: bit thứ n chỉ có nghĩa khi đã giải xong n−1 giá trị trước. Chèn một điểm vào giữa nghĩa là giải nén toàn bộ khối, chèn, rồi nén lại; và mọi giá trị đứng sau điểm chèn đều đổi mã.

Các hệ xử lý theo ba hướng:

| Hướng | Cách làm | Ví dụ |
|---|---|---|
| **Từ chối** | Chỉ nhận điểm mới hơn điểm cuối của series | Prometheus trước 2.39: mẫu trong một series phải đúng thứ tự, và không cũ hơn mẫu mới nhất của toàn TSDB quá một giờ [P6] |
| **Vùng đệm riêng cho điểm trễ** | Giữ điểm trễ ở dạng chưa nén, gộp khi đọc, hợp nhất khi compaction | Prometheus từ 2.39 với `out_of_order_time_window` (mặc định 0, tức tắt): mỗi series giữ tối đa 30 mẫu lệch thứ tự chưa nén trong RAM, đủ 30 thì nén và ghi ra đĩa; có nhật ký riêng gọi là Write-Behind Log; khi truy vấn thì gộp hai nguồn [P7] |
| **Khối mới nhất không nén** | Dữ liệu gần đây nằm ở dạng hàng (có B-tree, chèn tuỳ ý); chỉ nén khi đã "nguội" | TimescaleDB: dữ liệu mới vào rowstore rồi mới chuyển sang columnstore [T5] |

Cả ba đều dựa trên cùng một giả định: **độ trễ có giới hạn**. Điểm đến trễ hơn cửa sổ cho phép sẽ bị loại, hoặc rơi vào đường chậm (ghi vào khối đã nén). Bạn phải biết độ trễ tối đa của nguồn dữ liệu trước khi chọn cấu hình.

---

## 8. Downsampling: đổi độ phân giải lấy dung lượng

Downsampling thay N điểm thô bằng một điểm tổng hợp cho mỗi khoảng thời gian (bucket). Một phút dữ liệu 10 giây thành 1 điểm là giảm 6 lần; một giờ là 360 lần.

Câu hỏi quyết định là: **giữ đại lượng nào để sau này còn tính tiếp được?**

| Muốn trả lời | Phải lưu cho mỗi bucket | Gộp bucket nhỏ thành lớn |
|---|---|---|
| Tổng, số đếm | `sum`, `count` | Cộng lại: đúng |
| Min, max | `min`, `max` | Lấy min/max: đúng |
| Trung bình | `sum` **và** `count` (không phải `avg`) | `Σsum / Σcount`: đúng |
| Percentile | Một cấu trúc gộp được (histogram, sketch) | Gộp cấu trúc rồi mới tính: xấp xỉ |
| Giá trị cuối | `last` kèm timestamp | Lấy cái mới nhất: đúng |

Ví dụ vì sao không lưu `avg`: giờ thứ nhất có 100 mẫu trung bình 10, giờ thứ hai có 1 mẫu giá trị 100. Trung bình thật của hai giờ là (1000 + 100) / 101 ≈ 10,9. Trung bình của hai trung bình là 55.

Trong các hệ SQL, downsampling thường là một materialized view cập nhật tăng dần. Continuous aggregate của TimescaleDB lưu kết quả trong một hypertable riêng, ghi nhận khoảng thời gian bị thay đổi và chỉ tính lại các bucket trong khoảng đó; có thể xếp tầng (theo giờ dựng từ dữ liệu thô, theo ngày dựng từ theo giờ). [T3] Prometheus không tự downsample: mọi dữ liệu trong TSDB cục bộ giữ nguyên độ phân giải cho tới khi hết hạn. ◇

---

## 9. Retention: xoá theo khối

Xoá từng hàng cũ bằng `DELETE` trong một heap PostgreSQL để lại dead tuple, cần `VACUUM`, và làm index phình. Time-series database tránh hoàn toàn việc này bằng cách **xoá cả khối thời gian**: gỡ một file hoặc một bảng con.

- TimescaleDB: chính sách retention bỏ cả chunk thay vì xoá từng hàng. [T4]
- Prometheus: mặc định giữ 15 ngày; một block chỉ bị xoá khi **toàn bộ** nó đã quá hạn, và việc dọn chạy nền có thể trễ tới hai giờ. [P3]

Hệ quả: **độ mịn của retention bằng kích thước khối.** Nếu khối dài 7 ngày và retention 30 ngày thì dữ liệu cũ nhất có thể gần 37 ngày tuổi. Và hai chính sách downsampling, retention phải được xếp thứ tự: dữ liệu thô chỉ được xoá **sau** khi bản tổng hợp tương ứng đã được tính xong. Tài liệu TimescaleDB cảnh báo đúng trường hợp ngược lại: nếu cửa sổ làm mới của bản tổng hợp chạm vào vùng dữ liệu thô đã xoá, lần làm mới sẽ thấy "không có dữ liệu" và xoá luôn bản tổng hợp. [T4]

---

## 10. Những vấn đề hóc búa

### 10.1 Nổ cardinality

- **Hiện tượng.** Dung lượng và RAM tăng vọt dù số điểm ghi mỗi giây không đổi; truy vấn theo nhãn chậm dần; byte trên mỗi điểm tăng từ khoảng 1–2 lên hàng chục.
- **Nguyên nhân ở mức cơ chế.** Chi phí mỗi series là cố định (header khối, bản ghi chỉ mục, phần tử trong danh sách của từng cặp nhãn), còn lợi ích nén đến từ độ dài series. Series ngắn thì phần cố định lấn át: một điểm duy nhất tốn 142 bit theo định dạng Gorilla, gấp hơn 10 lần mức trung bình. Thêm vào đó là **churn**: series cũ không còn ghi vẫn nằm trong chỉ mục của mọi khối chứa nó.
- **Hệ thống xử lý tới đâu.** Không hệ nào "giải" được; chỉ có giới hạn bảo vệ. Prometheus có `sample_limit`, `label_limit`, `label_value_length_limit` cho mỗi lần scrape, mặc định đều là 0 (không giới hạn), vượt thì cả lần scrape bị coi là thất bại. [P8] Mô hình bảng rộng chịu đựng tốt hơn vì tag chỉ là giá trị cột, nhưng nén vẫn kém đi khi mỗi nhóm chỉ còn vài hàng.
- **Phát hiện.** Đếm số tổ hợp nhãn phân biệt theo từng metric và từng nhãn; theo dõi tỷ số dung lượng đĩa / số điểm.
- **Xử lý thực tế.** Bỏ nhãn không giới hạn khỏi metric và đưa chúng sang log hoặc trace; gom giá trị thành nhóm (mã trạng thái theo lớp, đường dẫn theo mẫu route); đặt giới hạn ở tầng thu thập để một ứng dụng lỗi không kéo sập cả hệ.

### 10.2 Timestamp rung làm hỏng delta-of-delta

- **Hiện tượng.** Hai nguồn cùng chu kỳ 10 giây, cùng giá trị, nhưng một nguồn tốn gấp nhiều lần dung lượng.
- **Nguyên nhân.** Delta-of-delta chỉ rẻ khi bằng đúng 0. Mỗi lần lệch làm hỏng ba giá trị `D` liên tiếp (mục 4.3). Nếu timestamp có độ chính xác mili-giây và lấy từ đồng hồ lúc gửi, gần như **không** điểm nào có `D = 0`.
- **Đo.** Lab mục 11, cùng 720 điểm giá trị hằng: chu kỳ đều tuyệt đối tốn 0,27 byte/điểm; 20% điểm lệch ±1 giây tốn 0,70; timestamp mili-giây rung ±40 ms tốn 1,37, tức gấp 5 lần, và toàn bộ phần tăng nằm ở timestamp.
- **Hệ thống xử lý tới đâu.** Hệ kiểu kéo (pull) như Prometheus tự gán timestamp theo lịch scrape nên vấn đề nhẹ hơn. ◇ Hệ kiểu đẩy (push) nhận timestamp của client thì chịu hoàn toàn.
- **Xử lý thực tế.** Làm tròn timestamp về lưới chu kỳ ở nơi thu thập nếu nghiệp vụ cho phép; không dùng độ chính xác cao hơn mức cần; với mô hình bảng rộng, các đại lượng đo cùng lúc nên chung một timestamp.

### 10.3 Float "thập phân" nén kém

- **Hiện tượng.** Nhiệt độ làm tròn một chữ số thập phân nén kém hơn hẳn số đếm nguyên, dù "trông" đơn giản hơn.
- **Nguyên nhân.** Hầu hết số thập phân hữu hạn (0,1; 21,3) là số nhị phân vô hạn tuần hoàn; phần định trị kín 52 bit và thay đổi ở mọi vị trí khi giá trị đổi. XOR không còn dãy 0 ở cuối để cắt (mục 5.3).
- **Đo.** Lab mục 11, 720 điểm chu kỳ đều: số đếm nguyên tăng dần 1,33 byte/điểm; gauge nguyên ít giá trị 0,49; nhiệt độ bước 0,1 là **3,32**; float ngẫu nhiên 6,40 (gần như không nén được: 8 byte giá trị chỉ còn khoảng 6,4).
- **Hệ thống xử lý tới đâu.** XOR không biết gì về hệ thập phân. Các thuật toán mới hơn cho float thập phân tồn tại trong nghiên cứu, nhưng tôi không đối chiếu hệ nào trong bài đã dùng chúng mặc định. ◇
- **Xử lý thực tế.** Lưu **số nguyên đã nhân tỷ lệ** (213 thay cho 21,3) trong cột nguyên khi hệ cho phép, để dùng nén delta/đóng gói bit; không ghi nhiễu vượt quá độ chính xác thật của cảm biến; với counter, giữ dạng số nguyên.

### 10.4 Điểm đến trễ và khối bất biến

- **Hiện tượng.** Thiết bị mất mạng 3 giờ rồi gửi bù; một phần dữ liệu bị từ chối, hoặc việc ghi bù làm hệ thống chậm bất thường.
- **Nguyên nhân.** Khối đã nén không chèn được (mục 7). Điểm trễ hoặc bị loại, hoặc đi vào vùng đệm chưa nén (tốn RAM, tốn CPU khi gộp lúc đọc), hoặc buộc hệ thống giải nén và nén lại.
- **Giới hạn còn lại.** Cửa sổ chấp nhận là hữu hạn. Với Prometheus, cửa sổ mặc định là 0; bật lên thì CPU của thành phần nhận ghi có thể tăng, theo thử nghiệm của Grafana là từ không đổi tới khoảng 50% khi tỷ lệ lệch thứ tự cao. [P7] Điểm trễ còn tạo ra các khối **chồng thời gian** phải gộp khi đọc.
- **Phát hiện.** Đếm số mẫu bị từ chối vì quá cũ hoặc lệch thứ tự ở phía nhận; so số điểm gửi với số điểm lưu.
- **Xử lý thực tế.** Đo phân phối độ trễ thật của nguồn; đặt cửa sổ lớn hơn độ trễ ở percentile cao, không lớn hơn; với dữ liệu nạp bù theo lô (backfill) dùng đường nạp riêng tạo thẳng khối mới thay vì đi qua đường ghi trực tuyến.

### 10.5 Không có truy cập ngẫu nhiên trong một khối

- **Hiện tượng.** Truy vấn "giá trị tại đúng 14:07:30" trên dữ liệu cũ chậm hơn mong đợi; truy vấn khoảng thời gian rất ngắn không nhanh hơn bao nhiêu so với cả khối.
- **Nguyên nhân.** Muốn có điểm thứ k phải giải k−1 điểm trước. Đơn vị nhỏ nhất đọc được là **cả khối**.
- **Đánh đổi.** Khối nhỏ: đọc điểm nhanh, nhưng tỷ lệ header cao và nén kém. Khối lớn: ngược lại. Các hệ chọn điểm cân bằng khác nhau: 2 giờ mỗi series (Gorilla), 120 mẫu (Prometheus), 1000 giá trị mỗi cột (TimescaleDB). [G1][P9][T5] Để bỏ qua khối không liên quan, hệ thống giữ **siêu dữ liệu min/max thời gian** bên ngoài khối.
- **Xử lý thực tế.** Truy vấn theo khoảng thay vì theo điểm; luôn kèm điều kiện thời gian để hệ thống loại khối bằng siêu dữ liệu; đừng kỳ vọng time-series database làm tốt việc tra từng điểm như một KV store.

### 10.6 Downsampling làm sai phép tính

- **Hiện tượng.** Biểu đồ p99 theo tháng "đẹp" hơn thực tế; trung bình theo ngày lệch so với tính từ dữ liệu thô; đỉnh ngắn biến mất.
- **Nguyên nhân.** Trung bình và percentile **không gộp được**: `avg(avg)` bỏ mất trọng số, percentile của các percentile không có ý nghĩa thống kê. Lấy trung bình còn san phẳng đỉnh: một spike 5 giây trong bucket 1 giờ gần như không để lại dấu.
- **Xử lý thực tế.** Lưu `sum` + `count` + `min` + `max` cho mỗi bucket; với percentile lưu histogram hoặc sketch rồi gộp; với counter, tính tốc độ (rate) từ dữ liệu thô **trước** rồi mới tổng hợp, vì counter có thể reset về 0. Quyết định danh sách đại lượng cần giữ **trước** khi xoá dữ liệu thô: sau đó không tính lại được.

---

## 11. Phòng thí nghiệm: tự cài Gorilla và đo

> [!info] Kết quả dưới đây đã chạy thật
> Tôi viết và chạy script này ngày 2026-12-23 bằng **Python 3.13.18**. Script mã hoá theo mục 4.1 của bài báo, giải mã lại và kiểm tra khớp từng điểm (`assert`) trước khi in số liệu. Một chi tiết bài báo không nói rõ là cách biểu diễn số âm trong mỗi bucket; script dùng cách cộng offset. Dữ liệu C1–C7 là dữ liệu **tổng hợp** với `random.seed(7)`, không phải dữ liệu sản xuất.

```python
import struct, random

class BitW:
    def __init__(s): s.bits=[]
    def w(s,v,n):
        for i in range(n-1,-1,-1): s.bits.append((v>>i)&1)
    def __len__(s): return len(s.bits)
class BitR:
    def __init__(s,bits): s.b=bits; s.p=0
    def r(s,n):
        v=0
        for _ in range(n): v=(v<<1)|s.b[s.p]; s.p+=1
        return v

BUCKETS=[(-63,64,0b10,2,7),(-255,256,0b110,3,9),(-2047,2048,0b1110,4,12)]
def f2u(x): return struct.unpack('>Q',struct.pack('>d',x))[0]
def u2f(u): return struct.unpack('>d',struct.pack('>Q',u))[0]
def lz(x): return 64-x.bit_length()
def tz(x): return (x & -x).bit_length()-1

def encode(points, t_header):
    w=BitW(); w.w(t_header,64)
    t0,v0=points[0]; w.w(t0-t_header,14); w.w(f2u(v0),64)
    pt,pd,pv=t0,t0-t_header,f2u(v0); pl,ptz=-1,-1
    for t,v in points[1:]:
        d=t-pt; D=d-pd
        if D==0: w.w(0,1)
        else:
            for lo,hi,pre,pn,vn in BUCKETS:
                if lo<=D<=hi: w.w(pre,pn); w.w(D-lo,vn); break
            else: w.w(0b1111,4); w.w(D & 0xFFFFFFFF,32)
        u=f2u(v); x=u^pv
        if x==0: w.w(0,1)
        else:
            l=min(lz(x),31); z=tz(x)
            if pl>=0 and l>=pl and z>=ptz:            # dùng lại cửa sổ cũ
                w.w(0b10,2); w.w(x>>ptz,64-pl-ptz)
            else:                                     # cửa sổ mới
                m=64-l-z; w.w(0b11,2); w.w(l,5); w.w(m & 63,6); w.w(x>>z,m); pl,ptz=l,z
        pt,pd,pv=t,d,u
    return w

def decode(bits,n):
    r=BitR(bits); th=r.r(64); t=th+r.r(14); u=r.r(64); out=[(t,u2f(u))]; d=t-th; pl=ptz=0
    for _ in range(n-1):
        if r.r(1)==0: D=0
        elif r.r(1)==0: D=r.r(7)-63
        elif r.r(1)==0: D=r.r(9)-255
        elif r.r(1)==0: D=r.r(12)-2047
        else:
            D=r.r(32); D-= (1<<32) if D>=(1<<31) else 0
        d+=D; t+=d
        if r.r(1)==1:
            if r.r(1)==1: pl=r.r(5); m=r.r(6) or 64; ptz=64-pl-m
            u^= r.r(64-pl-ptz)<<ptz
        out.append((t,u2f(u)))
    return out

def run(name,pts,th):
    w=encode(pts,th); assert decode(w.bits,len(pts))==pts
    print("%-40s %5d bit  %.2f byte/diem"%(name,len(w),len(w)/8/len(pts)))

run("Figure 2 cua bai bao",[(7262,12.0),(7322,12.0),(7382,24.0)],7200)
run("Mot diem duy nhat",[(10,21.5)],0)
run("Vi du cam bien muc 4.3 va 5.3",[(10,21.5),(20,21.5),(30,21.5),(41,21.75),(50,22.0),(60,21.3),(70,21.3)],0)
random.seed(7); N=720
reg=[10*(i+1) for i in range(N)]
jit=[10*(i+1)+random.choice([-1,0,0,0,0,0,0,0,0,1]) for i in range(N)]
ms =[10000*(i+1)+random.randint(-40,40) for i in range(N)]
c=0; cnt=[]
for i in range(N): c+=random.randint(0,3); cnt.append(float(c))
gauge=[float(random.choice([40,40,40,41,42])) for _ in range(N)]
q=21.0; t01=[]
for i in range(N): q=round(q+random.choice([-0.1,0,0,0.1]),1); t01.append(q)
rnd=[20+random.random() for _ in range(N)]
const=[1.0]*N
run("C1 deu 10s + hang so",list(zip(reg,const)),0)
run("C2 deu 10s + counter nguyen",list(zip(reg,cnt)),0)
run("C3 deu 10s + gauge nguyen it gia tri",list(zip(reg,gauge)),0)
run("C4 deu 10s + nhiet do buoc 0.1",list(zip(reg,t01)),0)
run("C5 deu 10s + float ngau nhien",list(zip(reg,rnd)),0)
run("C6 20% diem lech +-1s + hang so",list(zip(jit,const)),0)
run("C7 timestamp ms rung +-40ms + hang so",list(zip(ms,const)),ms[0])
```

Kết quả tôi quan sát được:

| Trường hợp | Số bit | Byte/điểm | Ghi chú |
|---|---|---|---|
| Figure 2 của bài báo (3 điểm) | **167** | 6,96 | Khớp đúng con số 167 bit trong bài báo [G1] |
| Một điểm duy nhất | 142 | 17,75 | Chi phí cố định của một series một mẫu |
| Ví dụ cảm biến 7 điểm | 269 | 4,80 | Timestamp 44 bit, giá trị 161 bit, mốc 64 bit |
| C1 chu kỳ đều + hằng số | 1580 | 0,27 | 719 timestamp và 719 giá trị đều tốn 1 bit |
| C2 chu kỳ đều + counter nguyên | 7685 | 1,33 | 507 lần dùng lại cửa sổ, 28 lần cửa sổ mới |
| C3 chu kỳ đều + gauge nguyên ít giá trị | 2828 | 0,49 | |
| C4 chu kỳ đều + nhiệt độ bước 0,1 | 19114 | 3,32 | 112 lần phải mở cửa sổ mới |
| C5 chu kỳ đều + float ngẫu nhiên | 36842 | 6,40 | Gần như không nén được giá trị |
| C6 20% điểm lệch ±1 giây + hằng số | 4044 | 0,70 | 308 timestamp tốn 9 bit |
| C7 timestamp mili-giây rung ±40 ms + hằng số | 7906 | 1,37 | Chỉ 4 timestamp tốn 1 bit; 521 tốn 9 bit, 193 tốn 12 bit |

Ba việc nên tự thử thêm: (1) thay `round(..., 1)` ở C4 bằng số nguyên đã nhân 10 và so sánh; (2) tăng N từ 720 lên 7200 để thấy chi phí header bị pha loãng; (3) chèn một khoảng trống 5 phút vào `reg` và xem nó tốn bao nhiêu bit (gợi ý: hai lần `1110` + 12 bit).

> [!warning] Giới hạn của lab
> Đây là cài đặt để học, lưu từng bit trong một list Python. Nó không phải định dạng trên đĩa của bất kỳ hệ nào: Prometheus và TimescaleDB dùng bucket và cách đóng gói khác. Con số byte/điểm chỉ để **so sánh tương đối giữa các dạng dữ liệu**, không dùng để dự toán dung lượng.

---

## 12. Hiểu lầm thường gặp

> [!question]- "Time-series database chỉ là database có index trên cột thời gian?"
> Index thời gian chỉ giải quyết việc tìm. Khác biệt thật nằm ở ba thứ: chia khối theo thời gian để ghi và xoá rẻ, nén theo sai lệch giữa các điểm liền kề, và chỉ mục theo nhãn để tìm series.

> [!question]- "Nén kiểu Gorilla luôn đạt 12 lần?"
> Con số 1,37 byte/điểm là trung bình trên dữ liệu giám sát của Facebook. [G1] Lab ở mục 11 cho thấy cùng thuật toán dao động từ 0,27 tới 6,40 byte/điểm tuỳ dạng dữ liệu.

> [!question]- "Thêm nhãn thì chỉ tốn thêm vài byte mỗi điểm?"
> Nhãn không được lưu theo điểm mà theo **series**. Một nhãn mới có k giá trị nhân số series lên tới k lần, kéo theo chỉ mục và chi phí cố định của từng series.

> [!question]- "Nén làm đọc chậm đi?"
> Thường ngược lại với truy vấn theo khoảng: ít byte hơn nghĩa là ít I/O hơn, và giải mã XOR/delta rất rẻ. Thứ chậm đi là tra từng điểm và chèn vào giữa.

> [!question]- "Downsample xong thì xoá dữ liệu thô là an toàn?"
> Chỉ an toàn với những phép tính mà bản tổng hợp còn hỗ trợ. Nếu chỉ lưu `avg` thì không bao giờ tính lại được trung bình có trọng số hay percentile.

> [!question]- "Retention 30 ngày nghĩa là dữ liệu ngày thứ 31 biến mất?"
> Xoá theo cả khối, và chỉ khi cả khối quá hạn. Dữ liệu có thể tồn tại lâu hơn tới một độ dài khối, cộng độ trễ của tiến trình dọn nền. [P3]

---

## 13. Tự kiểm tra

> [!question]- Câu 1. Mốc đầu khối là 90. Chuỗi timestamp 100, 110, 120, 135, 145, 155 (giây). Viết dãy delta-of-delta và tổng số bit của năm điểm sau điểm đầu.
> Delta: 10 (so với mốc), 10, 10, 15, 10, 10. `D` của năm điểm sau: 0 (110), 0 (120), +5 (135), −5 (145), 0 (155). Số bit: 1 + 1 + 9 + 9 + 1 = 21 bit. Một khoảng trễ 5 giây ở đây tạo ra hai `D` khác 0, vì ngay sau đó chu kỳ quay về 10 giây mà không "bù" lại. Lưu ý điều kiện về mốc: nếu mốc là 0 thì delta đầu là 100, và `D` của điểm 110 là −90, tốn 12 bit (tôi đã kiểm bằng script ở mục 11: cả khối là 179 bit thay vì 168).

> [!question]- Câu 2. Vì sao 24.0 sau 12.0 chỉ tốn 14 bit?
> 12.0 và 24.0 khác nhau đúng một bit trong phần số mũ (nhân đôi là cộng 1 vào số mũ). XOR có 11 bit 0 ở đầu và 1 bit có nghĩa: 2 + 5 + 6 + 1 = 14 bit. Đây chính là ví dụ Figure 2 của bài báo. [G1]

> [!question]- Câu 3. Metric `http_requests` có nhãn `method` (5 giá trị), `status` (40), `path` (2000 đường dẫn chưa chuẩn hoá), `instance` (30). Tối đa bao nhiêu series? Nên sửa nhãn nào trước?
> 5 × 40 × 2000 × 30 = 12 triệu. Sửa `path` trước: thay đường dẫn thật bằng mẫu route (vài chục giá trị), và gom `status` theo lớp (2xx, 4xx…) nếu không cần chi tiết.

> [!question]- Câu 4. Một thiết bị gửi timestamp theo đồng hồ riêng, lệch ngẫu nhiên vài chục mili-giây. Giá trị đo gần như không đổi. Dung lượng dồn vào đâu?
> Gần như toàn bộ vào timestamp: hầu hết delta-of-delta khác 0 và rơi vào bucket 9 hoặc 12 bit, trong khi giá trị chỉ tốn 1 bit mỗi điểm (trường hợp C7 trong lab).

> [!question]- Câu 5. Bạn lưu `avg` và `max` theo giờ. Người dùng hỏi trung bình theo ngày và p95 theo ngày. Trả lời được câu nào?
> Không câu nào chính xác. Trung bình theo ngày cần `sum` và `count` theo giờ (hoặc giả định mỗi giờ có cùng số mẫu). p95 cần histogram hoặc sketch. Chỉ `max` theo ngày là tính đúng được.

> [!question]- Câu 6. Khối 7 ngày, retention 30 ngày, tiến trình dọn chạy mỗi ngày một lần. Dữ liệu cũ nhất có thể bao nhiêu ngày tuổi?
> Khối chỉ bị xoá khi điểm **mới nhất** của nó quá 30 ngày; lúc đó điểm cũ nhất đã 37 ngày. Cộng tối đa một chu kỳ dọn: gần 38 ngày.

---

## 14. Checklist thực hành

- [ ] Liệt kê được mọi nhãn/tag của hệ thống và số giá trị phân biệt của từng cái; không nhãn nào có tập giá trị không giới hạn.
- [ ] Biết chu kỳ đo và độ rung timestamp của từng nguồn; timestamp không mang độ chính xác thừa.
- [ ] Biết đại lượng nào là số nguyên, đại lượng nào là float thập phân; đã cân nhắc lưu số nguyên nhân tỷ lệ.
- [ ] Đã đo độ trễ tối đa của dữ liệu đến muộn và cấu hình cửa sổ out-of-order (hoặc đường nạp bù) tương ứng.
- [ ] Mỗi bản downsample lưu `sum`, `count`, `min`, `max`; percentile có cấu trúc gộp được.
- [ ] Retention của dữ liệu thô dài hơn cửa sổ làm mới của bản tổng hợp.
- [ ] Theo dõi byte trên mỗi điểm và số series theo thời gian, có cảnh báo khi tăng đột biến.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track Time-series: [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02]] TimescaleDB · [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|TS-03]] Prometheus TSDB và InfluxDB

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Khối 2 giờ; timestamp đầu 14 bit; bảng bucket 1/9/12/16/36 bit; 96% timestamp tốn 1 bit; XOR ba trường hợp với 5 bit + 6 bit; tỷ lệ 51% / 30% / 19%; 16 byte → 1,37 byte (12 lần); ví dụ Figure 2 tốn 167 bit; khối dài hơn 2 giờ lợi ích giảm dần | G1 |
| Series = tên metric + nhãn; đổi nhãn tạo series mới; mẫu là float64 hoặc native histogram + timestamp mili-giây | P1 |
| Mỗi tổ hợp nhãn là một series; không dùng nhãn cho tập giá trị không giới hạn | P2 |
| Retention mặc định 15 ngày; block chỉ bị xoá khi quá hạn hoàn toàn; dọn nền trễ tới 2 giờ; 1–2 byte mỗi mẫu | P3 |
| Bố cục dữ liệu chunk `XOR` (varint, delta, delta-of-delta 1–68 bit, XOR 1–77 bit); mã hoá `XOR2` với tiền tố chung và mã cho stale | P4 |
| Trước 2.39: mẫu phải đúng thứ tự trong series và không cũ quá 1 giờ; `out_of_order_time_window` | P6 |
| Mặc định cửa sổ là 0; 30 mẫu lệch thứ tự chưa nén mỗi series; Write-Behind Log; gộp khi truy vấn; CPU tăng tới khoảng 50% | P7 |
| `sample_limit`, `label_limit`, `label_value_length_limit` mặc định 0; vượt thì lần scrape thất bại | P8 |
| Chunk đầy khi đủ 120 mẫu hoặc hết khoảng thời gian chunk | P9 |
| Phiên bản Prometheus 3.16.0 / 3.17.0-rc.0 | PR |
| Series key = measurement + tag set; tag có chỉ mục, field không | I1 |
| Thuật toán nén theo kiểu dữ liệu; Adaptive Integer Compressor mặc định từ 2.32.0; float dùng XOR dựa trên Gorilla | T1 |
| Continuous aggregate: hypertable vật chất hoá, ghi nhận khoảng thay đổi, chỉ tính lại bucket bị ảnh hưởng, xếp tầng | T3 |
| Retention bỏ cả chunk; cảnh báo về cửa sổ làm mới chạm vùng đã xoá | T4 |
| Dữ liệu mới vào rowstore rồi chuyển sang columnstore; lô tối đa 1000 giá trị mỗi cột | T5 |
| Phiên bản TimescaleDB 2.32.1 | TR |
| Mọi con số ở mục 11 và các con số "byte/điểm" ở mục 10 | Tôi chạy trực tiếp bằng Python 3.13.18 ngày 2026-12-23 |
| ◇ Kích thước hàng PostgreSQL; Prometheus không tự downsample; pull giảm rung timestamp; thuật toán float thập phân mới | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **G1** — Pelkonen và cộng sự, *Gorilla: A Fast, Scalable, In-Memory Time Series Database*, VLDB 2015: https://www.vldb.org/pvldb/vol8/p1816-teller.pdf
- **P1** — Prometheus docs, *Data model*: https://prometheus.io/docs/concepts/data_model/
- **P2** — Prometheus docs, *Metric and label naming*: https://prometheus.io/docs/practices/naming/
- **P3** — Prometheus docs, *Storage*: https://prometheus.io/docs/prometheus/latest/storage/
- **P4** — Prometheus source, *Chunks disk format*: https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/chunks.md
- **P6** — PromLabs, *What's New in Prometheus 2.39?*: https://promlabs.com/blog/2022/10/05/whats-new-in-prometheus-2-39/
- **P7** — Grafana Labs, *Introducing out-of-order sample ingestion*: https://grafana.com/blog/2022/09/07/new-in-grafana-mimir-introducing-out-of-order-sample-ingestion
- **P8** — Prometheus docs, *Configuration*: https://prometheus.io/docs/prometheus/latest/configuration/configuration/
- **P9** — Ganesh Vernekar, *Prometheus TSDB (Part 1): The Head Block*: https://ganeshvernekar.com/blog/prometheus-tsdb-the-head-block/
- **PR** — Prometheus releases: https://github.com/prometheus/prometheus/releases/
- **I1** — InfluxDB v2 docs, *Data elements*: https://docs.influxdata.com/influxdb/v2/reference/key-concepts/data-elements/
- **T1** — TigerData docs, *Compression methods*: https://www.tigerdata.com/docs/learn/columnar-storage/compression-methods
- **T3** — TigerData docs, *About continuous aggregates*: https://www.tigerdata.com/docs/use-timescale/latest/continuous-aggregates/about-continuous-aggregates
- **T4** — TigerData docs, *Data lifecycle*: https://www.tigerdata.com/docs/learn/data-management/data-lifecycle
- **T5** — TigerData docs, *Hypercore*: https://www.tigerdata.com/docs/use-timescale/latest/hypercore/
- **TR** — TimescaleDB releases: https://github.com/timescale/timescaledb/releases

> Lưu ý trung thực: (1) Bài báo Gorilla không mô tả cách biểu diễn số âm trong từng bucket và cách xử lý khi đoạn có nghĩa dài đúng 64 bit hoặc số bit 0 ở đầu vượt 31; script của tôi chọn offset, ghi 0 cho độ dài 64 và chặn số bit 0 ở đầu tại 31. Vì vậy tổng số bit có thể lệch vài bit so với một cài đặt khác, trừ ví dụ Figure 2 đã khớp đúng 167 bit. (2) Dữ liệu C1–C7 là tổng hợp; tỷ lệ trên dữ liệu thật của bạn sẽ khác. (3) Tôi không đối chiếu kích thước từng bucket của Prometheus, chỉ dẫn lại khoảng 1–68 bit từ tài liệu định dạng. (4) Con số "CPU tăng tới 50%" là thử nghiệm của Grafana trên Mimir năm 2022, không phải phép đo trên Prometheus hiện hành. (5) Các dòng đánh dấu ◇ là kiến thức nền chưa mở nguồn trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02 TimescaleDB: hypertable, columnstore và continuous aggregate]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|OLAP-03 Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL]] · [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02 TimescaleDB: hypertable, columnstore và continuous aggregate]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
