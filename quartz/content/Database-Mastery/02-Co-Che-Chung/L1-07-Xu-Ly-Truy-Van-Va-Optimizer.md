---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, query-optimizer, cost-model, statistics, cardinality-estimation, join-ordering, plan-cache, postgresql, learning]
aliases: [Query optimizer, Cost-based optimizer, Cardinality estimation, Join ordering, Plan cache, Parameter sniffing, Xử lý truy vấn]
---

# L1-07 — Xử lý truy vấn và optimizer

> **Bài này dành cho ai?** Bạn đọc được `EXPLAIN`, biết thêm index khi thấy `Seq Scan`, nhưng chưa trả lời được vì sao cùng một câu SQL hôm nay chạy 5 ms, mai chạy 5 giây, và vì sao optimizer "có đủ thống kê" vẫn chọn sai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1 (cơ chế chung của mọi database). Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Bài này nói về **việc chọn plan**; việc **chạy plan** nằm ở L1-13.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Giữa chuỗi SQL và plan có những biểu diễn trung gian nào, và giai đoạn nào được phép dùng thống kê?
> 2. `rows=18` trong `EXPLAIN` được tính ra từ những con số nào trong catalog?
> 3. Vì sao sai số ước lượng tăng theo số join, và vì sao nó thường lệch về phía **thấp**?
> 4. Vì sao 12 bảng lập plan lâu gấp trăm lần 8 bảng, và optimizer làm gì khi không gian tìm kiếm quá lớn?
> 5. Prepared statement chạy nhanh 5 lần đầu rồi đổi plan ở lần thứ 6: cơ chế nào gây ra?
> 6. Khi ước lượng sai hàng nghìn lần mà plan "sai" lại chạy nhanh hơn, điều đó nói gì về cost model?

> [!summary] TL;DR (8 dòng)
> 1. Câu SQL đi qua **parser → rewriter → planner → executor**. Chỉ planner dùng thống kê và chỉ planner có quyền chọn giữa nhiều cách làm tương đương.
> 2. Planner là một bài toán tìm kiếm: sinh các plan ứng viên, gán cho mỗi plan một **cost** (đơn vị trừu tượng), giữ plan rẻ nhất.
> 3. Cost = số trang phải đọc × giá trang + số hàng phải xử lý × giá CPU. **Số hàng là số ước lượng.**
> 4. Ước lượng dựa trên thống kê lấy mẫu của từng cột: số hàng, MCV, histogram, `n_distinct`, và ba giả định: phân bố đều, các cột độc lập, khoá join bao hàm nhau.
> 5. Sai số ở mỗi bước **nhân** với nhau, nên truy vấn nhiều join có thể lệch hàng nghìn lần. Đây là nguồn sai lớn nhất, lớn hơn sai số của chính cost model.
> 6. Thứ tự join có không gian tìm kiếm giai thừa. Dưới một ngưỡng, optimizer dùng quy hoạch động; trên ngưỡng, dùng heuristic hoặc thuật toán ngẫu nhiên.
> 7. Plan cache tiết kiệm thời gian lập plan nhưng buộc phải chọn: một plan chung cho mọi tham số, hay lập lại plan cho từng giá trị.
> 8. "Optimizer chọn sai" gần như luôn quy về một trong bốn nguyên nhân: thống kê cũ hoặc thiếu, tương quan giữa các cột, dữ liệu lệch gặp plan chung, hoặc hằng số giá không khớp phần cứng.

---

## 0. Ẩn dụ: người điều phối giao hàng không được ra đường

Một người điều phối phải lên lộ trình giao 8 kiện hàng. Anh ta **không được ra đường xem**, chỉ có một tờ báo cáo cũ: mỗi quận có bao nhiêu nhà, vài địa chỉ đông nhất, và bảng giá xăng.

| Ở phòng điều phối | Trong database |
|---|---|
| Đơn giao hàng viết tay | Chuỗi SQL |
| Chuẩn hoá địa chỉ, tra mã quận | Parser + analyzer |
| Thay "giao như tuần trước" bằng danh sách cụ thể | Rewriter mở view |
| Liệt kê các lộ trình, ước tính xăng từng cái | Planner sinh path và tính cost |
| Tờ báo cáo cũ về mật độ nhà | Thống kê từ `ANALYZE` |
| Bảng giá xăng, phí qua cầu | `seq_page_cost`, `random_page_cost`… |
| Thuộc lòng một lộ trình cho mọi ngày | Generic plan trong plan cache |
| Tài xế chạy đúng lộ trình đã chọn, dù kẹt xe | Executor không đổi plan giữa chừng |

Điểm mấu chốt của ẩn dụ: người điều phối **tối ưu trên mô hình của thế giới, không phải trên thế giới**. Mô hình lệch thì lộ trình "tối ưu" có thể là lộ trình tệ nhất.

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Trang tài liệu "current" của PostgreSQL hiện là **PostgreSQL 19**; mọi mặc định trích trong bài lấy từ đó. [P1][P3]
> - Lab chạy trên **PostgreSQL 16.16** (gói Ubuntu 24.04) vì đó là bản có sẵn trong sandbox. Các cơ chế trong bài (thống kê, công thức selectivity, quy tắc 5 lần của plan cache) không đổi giữa 16 và 19 theo các trang đã đọc; chỗ nào tôi không chắc sẽ ghi rõ.
> - SQL Server: Parameter Sensitive Plan optimization có từ SQL Server 2022 (compatibility level 160), mở rộng ở SQL Server 2025 (level 170). [M1]
> - MySQL: trích từ Reference Manual 8.4. [Y1] Oracle: trích từ SQL Tuning Guide 19c. [O1]

Bài lấy PostgreSQL làm hệ quy chiếu vì nó cho xem được gần hết trạng thái bên trong (`pg_stats`, `EXPLAIN`), rồi đối chiếu sang hệ khác ở mục 8.

---

## 2. Ba giai đoạn trước khi một hàng được đọc

![[Database-Mastery/assets/dbm-l1-07-duong-di-cau-sql.svg]]

**Parser và analyzer.** Parser chỉ kiểm tra cú pháp và dựng *parse tree*; nó chưa biết bảng `orders` có tồn tại hay không. Analyzer tra catalog để gắn mỗi tên với một object, mỗi biểu thức với một kiểu, và sinh ra *query tree*: một cấu trúc đã mang ngữ nghĩa (bảng nào, cột nào, toán tử nào) nhưng **chưa** nói gì về cách thực hiện. [P7]

**Rewriter.** Biến đổi query tree thành query tree khác tương đương: thay view bằng định nghĩa của nó, áp rule và row-level security. Rewriter không so sánh chi phí; nó áp quy tắc một cách máy móc. [P7][P8]

**Planner.** Đây là nơi duy nhất có lựa chọn. Planner làm việc trên các *path*, một dạng plan rút gọn chỉ giữ thông tin cần cho quyết định; sau khi tìm ra path rẻ nhất mới dựng *plan tree* đầy đủ cho executor. [P5] Ba lớp quyết định:

1. **Cách đọc từng bảng.** Sequential scan luôn được sinh ra. Index scan được thêm khi có điều kiện dạng `cột toán_tử hằng_số` khớp với index, hoặc khi thứ tự của index khớp `ORDER BY` hay có ích cho merge join. [P5]
2. **Thứ tự và thuật toán join.** Kết quả của nhiều bảng được dựng thành cây các bước join hai đầu vào; mỗi bước có thể là nested loop, merge join hoặc hash join. [P5]
3. **Các tầng phía trên.** Gom nhóm, sắp xếp, `LIMIT`, song song hoá.

Một hệ quả quan trọng: executor **chạy đúng plan đã chọn**. Nếu ước lượng nói 10 hàng mà thực tế là 10 triệu, plan không tự đổi giữa chừng (ngoại lệ ở vài hệ, xem mục 8).

---

## 3. Cost model: một phép cộng có trọng số

Cost của một path là tổng hai thành phần: I/O (số trang × giá mỗi trang) và CPU (số hàng, số entry index, số lần gọi toán tử × giá mỗi đơn vị). Các hằng số mặc định của PostgreSQL [P3]:

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `seq_page_cost` | 1.0 | Một trang đọc tuần tự. Đây là đơn vị gốc. |
| `random_page_cost` | 4.0 | Một trang đọc ngẫu nhiên |
| `cpu_tuple_cost` | 0.01 | Xử lý một hàng |
| `cpu_index_tuple_cost` | 0.005 | Xử lý một entry index |
| `cpu_operator_cost` | 0.0025 | Một lần chạy toán tử hoặc hàm |
| `parallel_setup_cost` / `parallel_tuple_cost` | 1000 / 0.1 | Khởi động worker; chuyển một hàng từ worker về |
| `effective_cache_size` | 4GB | Giả định về kích thước cache, chỉ dùng để ước lượng |

Ba điều cần hiểu đúng:

- **Cost không phải mili-giây.** Nó là đơn vị trừu tượng, chỉ có nghĩa khi **so sánh hai plan của cùng một truy vấn**.
- **Tỉ lệ giữa các hằng số mới quan trọng.** `random_page_cost / seq_page_cost = 4` là một khẳng định về phần cứng: đọc ngẫu nhiên đắt gấp bốn đọc tuần tự. Với dữ liệu nằm trọn trong RAM, tỉ lệ thật gần 1; planner mặc định sẽ định giá index scan đắt hơn thực tế. Mục 9.5 đo đúng hiện tượng này.
- **Cost model tuyến tính theo số hàng.** Vì vậy nó chính xác đến đâu phụ thuộc hoàn toàn vào số hàng ước lượng. Leis và cộng sự đo trên Join Order Benchmark: thay cost model mặc định của PostgreSQL bằng một model được hiệu chỉnh chỉ cải thiện khoảng 41% (trung bình nhân), và một model thô sơ chỉ đếm số tuple cũng cải thiện 34%; cả hai nhỏ so với lợi ích khi đưa cho planner số hàng thật. [L1]

---

## 4. Thống kê: planner biết gì về dữ liệu

![[Database-Mastery/assets/dbm-l1-07-thong-ke-toi-so-hang.svg]]

### 4.1 Cấp bảng

`pg_class.reltuples` và `relpages` là ước lượng số hàng và số trang. Chúng **không** được cập nhật theo từng lệnh ghi; `VACUUM`, `ANALYZE` và vài lệnh DDL như `CREATE INDEX` mới cập nhật. Khi lập plan, planner co giãn hai con số này theo kích thước vật lý hiện tại của bảng. [P1]

### 4.2 Cấp cột

`ANALYZE` lấy **mẫu** của bảng và ghi vào `pg_statistic` (xem qua view `pg_stats`). Thống kê luôn là xấp xỉ. [P1] Bốn thành phần chính:

| Thành phần | Nội dung | Trả lời câu hỏi |
|---|---|---|
| `most_common_vals` / `most_common_freqs` (MCV) | Các giá trị xuất hiện nhiều nhất kèm tần suất | `col = hằng_số` khi hằng số là giá trị phổ biến |
| `histogram_bounds` | Các mốc chia phần dữ liệu **ngoài MCV** thành các bucket có số hàng bằng nhau (equi-depth) | `col < hằng_số`, `BETWEEN` |
| `n_distinct` | Số giá trị khác nhau; số âm nghĩa là tỉ lệ so với số hàng (−1 = duy nhất) | `col = hằng_số` khi hằng số không nằm trong MCV; kích thước kết quả join và `GROUP BY` |
| `correlation` | Mức khớp giữa thứ tự vật lý và thứ tự giá trị | Index scan sẽ đọc tuần tự hay nhảy cóc [P9] |

Số entry tối đa của MCV và histogram do `default_statistics_target` quyết định, mặc định **100**; có thể đặt riêng cho từng cột bằng `ALTER TABLE … SET STATISTICS`. [P1][P3]

Dữ liệu thật trong lab (bảng `orders` 2 triệu hàng, 99% là `DONE`, khách số 1 chiếm 30% đơn):

```
 attname     | n_distinct | most_common_vals | most_common_freqs        | correlation
 status      |          2 | {DONE,NEW}       | {0.98873335,0.011266666} |  0.97773504
 customer_id |      48975 | {1}              | {0.29943332}             |  0.13730912
 id          |         -1 |                  |                          |  1
```

Hai quan sát: tần suất `NEW` là 0.0113 trong khi giá trị thật là đúng 0.01 (sai số lấy mẫu); và `n_distinct` của `customer_id` là 48 975 trong khi `count(distinct)` cho 140 001. Mục 9.2 quay lại con số thứ hai.

### 4.3 Thống kê nhiều cột

Mặc định mỗi cột được mô tả **riêng rẽ**. `CREATE STATISTICS` cho phép khai báo thêm ba loại thống kê trên nhóm cột [P1]:

- `dependencies`: phụ thuộc hàm giữa các cột. Chỉ áp cho điều kiện bằng với hằng số và `IN` với hằng số; không áp cho range, `LIKE`, hay so sánh cột với cột.
- `ndistinct`: số tổ hợp giá trị khác nhau của nhóm cột, cải thiện ước lượng `GROUP BY`.
- `mcv`: danh sách tổ hợp giá trị phổ biến nhất.

`CREATE STATISTICS` chỉ ghi nhận ý định; dữ liệu được thu ở lần `ANALYZE` kế tiếp, trên cùng mẫu với thống kê từng cột. [P1]

---

## 5. Cardinality estimation: từ thống kê ra `rows=`

Mọi ước lượng đều có dạng `số hàng = số hàng đầu vào × selectivity`. Các công thức dưới đây lấy từ chương ví dụ ước lượng của tài liệu PostgreSQL. [P2]

**Bằng một giá trị có trong MCV.** Selectivity là tần suất đã lưu. Không có giả định nào; sai số chỉ đến từ việc lấy mẫu.

**Bằng một giá trị ngoài MCV.**

```
sel = (1 − tổng tần suất MCV − null_frac) / (n_distinct − số entry MCV)
```

Giả định: mọi giá trị ngoài MCV có cùng tần suất. Công thức này chia cho `n_distinct`, nên `n_distinct` bị thấp k lần thì ước lượng cao lên k lần.

**Range.** Với histogram equi-depth, selectivity của `col < c` là số bucket nằm trọn bên trái `c` cộng phần lẻ nội suy tuyến tính trong bucket chứa `c`, chia tổng số bucket. Nếu cột có cả MCV thì cộng thêm tần suất các MCV thoả điều kiện:

```
sel = sel_MCV + sel_histogram × (phần dữ liệu thuộc histogram)
```

**Nhiều điều kiện nối bằng AND.** Nhân các selectivity. Đây là **giả định độc lập**, và nó sai mỗi khi các cột có quan hệ (thành phố và mã bưu chính, hãng xe và dòng xe, trạng thái và ngày hoàn tất). Tài liệu nói thẳng rằng sai lệch có thể tới nhiều bậc độ lớn. [P1]

**Equi-join.** Trong trường hợp đơn giản nhất (không MCV, cả hai phía duy nhất):

```
sel = (1 − null_frac1) × (1 − null_frac2) / max(num_rows1, num_rows2)
số hàng = (số hàng ngoài × số hàng trong) × sel
```

Khi khoá không duy nhất, mẫu số được thay bằng số giá trị khác nhau; khi có MCV ở cả hai phía, hai danh sách MCV được so khớp trực tiếp. [P2] Giả định ngầm ở đây thường gọi là *containment*: mọi giá trị khoá ở phía ít giá trị hơn đều xuất hiện ở phía kia. [P10]

### Vì sao sai số nhân lên

![[Database-Mastery/assets/dbm-l1-07-sai-so-va-join-search.svg]]

Kích thước kết quả sau k join là một tích của k+1 kích thước bảng (sau lọc) và k selectivity. Mỗi thừa số lệch q lần thì tích có thể lệch tới q^(số thừa số). Sai số chỉ triệt tiêu nếu tình cờ có thừa số lệch ngược chiều.

Vì sao hay lệch **thấp**: giả định độc lập biến mỗi điều kiện thêm vào thành một phép nhân với số nhỏ hơn 1. Dữ liệu thật thường tương quan dương (các điều kiện "đi cùng nhau"), nên tích selectivity nhỏ hơn thực tế. Càng nhiều điều kiện và join, kết quả ước lượng càng tiến về 1 hàng.

Số đo của Leis và cộng sự trên Join Order Benchmark (dữ liệu IMDB, 113 truy vấn, 3 đến 16 join): PostgreSQL ước lượng lệch từ 10 lần trở lên ở 16% kết quả một join, 32% với hai join, 52% với ba join. Mọi hệ được thử (PostgreSQL, HyPer và ba hệ thương mại) đều có trường hợp lệch từ 1000 lần trở lên. [L1]

Hệ quả nguy hiểm nhất của ước lượng thấp: planner tin rằng phía ngoài chỉ có vài hàng nên chọn **nested loop**, vì nested loop rẻ nhất khi đầu vào nhỏ. Khi đầu vào thật là hàng triệu, chi phí tăng tuyến tính theo số hàng ngoài nhân chi phí mỗi lần dò phía trong. Trong nghiên cứu trên, phần lớn truy vấn bị timeout là do PostgreSQL chọn nested loop không có index; tắt lựa chọn đó thì hết timeout và không truy vấn nào chậm đi. [L1]

---

## 6. Join ordering: bài toán tìm kiếm

Với n bảng, số thứ tự join theo chuỗi là n!; nếu tính cả hình dạng cây thì lớn hơn nữa. Thứ tự quyết định kích thước các kết quả trung gian, nên chênh lệch giữa thứ tự tốt và tệ có thể là nhiều bậc độ lớn.

### 6.1 Quy hoạch động (kiểu System R)

Ý tưởng từ bài báo của Selinger và cộng sự (1979): plan tốt nhất cho một **tập** bảng chỉ cần được dựng từ plan tốt nhất của các tập con của nó. Thuật toán đi theo tầng: tầng 1 tìm cách scan rẻ nhất cho từng bảng; tầng k ghép các tập ở tầng thấp hơn để được mọi tập k bảng, mỗi tập giữ plan rẻ nhất. [L2]

Hai tinh chỉnh làm cho nguyên lý này đúng trong thực tế:

- **Thứ tự sắp xếp có ích.** Một plan đắt hơn một chút nhưng cho ra dữ liệu đã sắp theo khoá join kế tiếp (hoặc theo `ORDER BY`) có thể làm tổng thể rẻ hơn. Vì vậy mỗi tập giữ plan rẻ nhất **cho mỗi thứ tự sắp xếp có ích**, không chỉ một plan. [L2] (System R gọi là *interesting orders*; PostgreSQL gọi là pathkeys.)
- **Tránh tích Descartes.** PostgreSQL ưu tiên ghép các cặp có điều kiện join trong `WHERE`; cặp không có điều kiện join chỉ được xét khi một bảng không còn lựa chọn nào khác. [P5]

Độ phức tạp vẫn là hàm mũ theo n (số tập con là 2^n). Tài liệu PostgreSQL mô tả phép tìm này là "gần vét cạn" khi số bảng dưới `geqo_threshold`. [P5]

### 6.2 Khi không gian quá lớn

PostgreSQL có hai van an toàn [P3]:

- `join_collapse_limit` và `from_collapse_limit` (mặc định **8**): planner chỉ gộp các `JOIN` tường minh và subquery vào một bài toán sắp thứ tự chung khi danh sách kết quả không quá 8 mục. Vượt quá, thứ tự bạn viết trong SQL được giữ một phần. Đặt `join_collapse_limit = 1` nghĩa là giữ nguyên thứ tự `JOIN` đã viết.
- `geqo_threshold` (mặc định **12**): từ 12 mục `FROM` trở lên, thay quy hoạch động bằng **GEQO**, một thuật toán di truyền.

GEQO mã hoá mỗi thứ tự join thành một chuỗi số nguyên (giống bài toán người bán hàng), dùng thuật toán di truyền kiểu *steady-state* (thay cá thể tệ nhất thay vì cả thế hệ) với phép lai *edge recombination*; mỗi ứng viên được định giá bằng chính cost model chuẩn. Kết quả phụ thuộc bộ sinh số ngẫu nhiên, nhưng với `geqo_seed` và thống kê cố định thì cùng truy vấn cho cùng plan. [P6]

Số đo trong lab (self-join bảng `orders` theo khoá chính, PostgreSQL 16.16):

| Số bảng | Cách tìm | Planning Time |
|---|---|---|
| 8 | Quy hoạch động | 19.5 ms |
| 12 | Quy hoạch động (`geqo = off`, hai giới hạn collapse = 12) | 2 128 ms |
| 12 | GEQO | 85.6 ms |

Thêm 4 bảng làm thời gian lập plan tăng khoảng 109 lần. GEQO nhanh hơn 25 lần nhưng cho một cây lệch trái hoàn toàn, khác hình dạng cây mà quy hoạch động chọn.

### 6.3 Hình dạng cây

Cây *left-deep* (mỗi bước ghép một bảng gốc vào kết quả đang có) dễ tìm hơn cây *bushy* (ghép hai kết quả trung gian). Trên Join Order Benchmark với số hàng thật: giới hạn ở left-deep làm plan tệ nhất chậm hơn 4.5 lần so với bushy tối ưu; cây right-deep tệ hơn nhiều, trung vị chậm 47 lần. Còn heuristic thay cho quy hoạch động có thể tệ hơn 21 đến 32 lần ở trường hợp xấu nhất. [L1]

---

## 7. Plan cache và vấn đề tham số

Lập plan tốn CPU (mục 6.2 cho thấy có thể tới giây). Với truy vấn OLTP lặp lại hàng nghìn lần mỗi giây, hệ thống muốn lập plan một lần rồi dùng lại. Nhưng plan tốt phụ thuộc **giá trị tham số**: `customer_id = 1` (30% bảng) và `customer_id = 77` (10 hàng) cần hai plan khác nhau.

Có hai kiểu plan cho một câu lệnh có tham số:

- **Custom plan**: lập lại cho mỗi lần chạy, biết giá trị cụ thể, dùng được MCV và histogram.
- **Generic plan**: lập một lần cho `$1` chưa biết, ước lượng bằng trung bình (dùng `n_distinct`), dùng lại mãi.

Quy tắc của PostgreSQL khi `plan_cache_mode = auto` (mặc định) [P4]:

1. Năm lần chạy đầu luôn dùng custom plan; server ghi lại cost ước lượng trung bình của chúng.
2. Sau đó dựng một generic plan và so cost của nó với trung bình trên.
3. Các lần sau dùng generic plan nếu cost của nó không cao hơn trung bình custom tới mức việc lập lại plan mỗi lần là đáng.

Điểm yếu nằm ở bước 2: phép so sánh dùng **cost ước lượng**, không dùng thời gian chạy thật. Nếu năm lần đầu toàn giá trị hiếm, generic plan (được ước lượng cho "giá trị trung bình") trông rẻ tương đương và được chọn; lần thứ sáu trở đi, giá trị phổ biến cũng phải chạy plan của giá trị hiếm. Có thể ép bằng `plan_cache_mode = force_custom_plan` hoặc `force_generic_plan`. [P3][P4]

> [!warning] Với ứng dụng Java
> Driver JDBC của PostgreSQL chỉ chuyển sang prepared statement phía server sau một số lần chạy cùng câu lệnh (tham số `prepareThreshold`, mặc định 5 [J1]), rồi server lại cần thêm năm lần custom plan. Hiện tượng "đổi plan" vì vậy xuất hiện muộn, sau khi kết nối đã dùng một lúc, và khác nhau giữa các kết nối trong pool.

---

## 8. Các hệ khác làm thế nào

| Chủ đề | PostgreSQL | MySQL (InnoDB) | SQL Server | Oracle |
|---|---|---|---|---|
| Thống kê cột | MCV + histogram equi-depth, tự cập nhật qua autovacuum/analyze [P1] | Histogram *singleton* hoặc *equi-height*, lưu trong data dictionary, tạo khi được yêu cầu; **mặc định cập nhật thủ công** (`MANUAL UPDATE`), bật `AUTO UPDATE` thì tự cập nhật [Y1][Y2] | Histogram chỉ trên cột khoá đầu tiên của đối tượng thống kê [M2] | Nhiều loại: frequency, top frequency, height-balanced (cũ), hybrid [O2] |
| Ưu tiên nguồn ước lượng | Thống kê cột | Với cột có index, ước lượng từ *index dive* (dò index thật) được ưu tiên hơn histogram [Y1] | — | — |
| Tương quan nhiều cột | `CREATE STATISTICS` [P1] | — | Thống kê nhiều cột (density theo tiền tố cột) [M2] | Extended statistics (column group) ◇ |
| Tham số và plan cache | 5 lần custom rồi so cost với generic [P4] | Cache prepared statement theo từng phiên, không chia sẻ giữa các phiên [Y3] | Plan được dựng theo giá trị tham số của lần biên dịch đầu (*parameter sniffing*); từ 2022 có PSP: tối đa ba predicate bằng, mỗi predicate chia ba khoảng cardinality, một *dispatcher plan* chọn *query variant* lúc chạy [M1] | *Bind peeking* ở lần hard parse đầu; *adaptive cursor sharing* đánh dấu cursor là bind-sensitive rồi bind-aware và tạo child cursor mới khi selectivity của giá trị bind nằm ngoài các khoảng đã lưu [O1] |
| Không gian tìm kiếm lớn | GEQO từ 12 bảng [P3][P6] | Tìm kiếm tham lam có giới hạn độ sâu (`optimizer_search_depth`) [Y4] | Tối ưu theo giai đoạn có timeout ◇ | — |

Hai trường phái xử lý vấn đề tham số: PostgreSQL chọn **giữa** một plan chung và lập lại mỗi lần; SQL Server và Oracle giữ **nhiều plan** cho một câu lệnh, chọn theo khoảng selectivity của tham số. Cách thứ hai tốn bộ nhớ cache hơn (tài liệu SQL Server cảnh báo về phình plan cache [M1]) nhưng tránh được cả hai cực đoan.

---

## 9. Những vấn đề hóc búa

### 9.1 Hai cột tương quan: ước lượng lệch 111 lần chỉ với hai điều kiện

**Hiện tượng.** Bảng `customers` 200 000 hàng, mỗi `zip` thuộc đúng một `city`. Truy vấn `WHERE city='city7' AND zip='zip7_7'`:

```
Parallel Seq Scan on customers  (rows=11 …) (actual rows=1000 loops=2)     -- tổng: ước lượng 18, thực tế 2000
```

**Nguyên nhân.** Mỗi điều kiện có selectivity 1/100. Planner nhân lại thành 1/10 000 → khoảng 20 hàng. Thực tế điều kiện thứ hai đã kéo theo điều kiện thứ nhất, nên selectivity chung vẫn là 1/100.

**Hệ thống xử lý được gì.** Sau `CREATE STATISTICS st_cz (dependencies, mcv) ON city, zip FROM customers; ANALYZE customers;` ước lượng thành **1 880** (thực tế 2 000).

**Giới hạn còn lại.** Thống kê `dependencies` chỉ dùng cho điều kiện bằng với hằng số và giả định các điều kiện là tương thích: nếu **chỉ** khai báo `dependencies`, `city='city7' AND zip='zip8_8'` (thực tế 0 hàng) vẫn được ước lượng như trường hợp hợp lệ [P1] (chạy lại khi rà soát: `rows=2020`). Thêm `mcv` như câu lệnh trên thì ca này được sửa (`rows=1`) vì cả 100 tổ hợp đều nằm trong danh sách; với cột nhiều giá trị, danh sách MCV không phủ hết. Tương quan **giữa hai bảng** (ví dụ khách VIP có nhiều đơn hơn) không có loại thống kê nào mô tả. Bạn phải biết trước nhóm cột nào tương quan; hệ thống không tự phát hiện.

**Cách phát hiện.** Trong `EXPLAIN ANALYZE`, tìm node **thấp nhất** trong cây có `rows` ước lượng và `actual rows × loops` lệch nhau trên 10 lần. Sai số ở các node phía trên phần lớn là hậu quả.

### 9.2 `n_distinct` bị ước lượng thấp trên bảng lớn

**Hiện tượng.** Cột `customer_id` có 140 001 giá trị khác nhau; `ANALYZE` mặc định báo 48 975 (thấp 2.9 lần).

**Nguyên nhân.** Đếm số giá trị khác nhau từ một mẫu là bài toán khó về bản chất: mẫu vài chục nghìn hàng của bảng 2 triệu hàng không phân biệt được "140 nghìn giá trị, mỗi giá trị 10 lần" với "50 nghìn giá trị, mỗi giá trị 28 lần" nếu phần lớn giá trị chỉ xuất hiện một lần trong mẫu. (PostgreSQL ngoại suy bằng ước lượng Duj1 của Haas và Stokes, `n·d / (n − f1 + f1·n/N)`, với `d` là số giá trị khác nhau trong mẫu và `f1` là số giá trị xuất hiện đúng một lần; mẫu tối thiểu 300 × statistics target hàng. [P11])

**Hậu quả.** Công thức "bằng giá trị ngoài MCV" chia cho `n_distinct`: ước lượng cho `customer_id = 77` là 29 hàng (custom plan) trong khi thực tế là 10. Sai số này đi vào mọi join và `GROUP BY` trên cột đó.

**Xử lý.** Hai cách, đều đã chạy trong lab:

```sql
ALTER TABLE orders ALTER COLUMN customer_id SET STATISTICS 1000;  ANALYZE orders;   -- n_distinct = 130235
ALTER TABLE orders ALTER COLUMN customer_id SET (n_distinct = 140001); ANALYZE orders;  -- ghi đè bằng giá trị biết trước
```

Cách đầu làm `ANALYZE` chậm hơn và plan lâu hơn một chút (danh sách MCV dài hơn). Cách hai đúng tuyệt đối hôm nay và sai dần khi dữ liệu đổi; nếu số giá trị tăng theo số hàng, đặt số âm (tỉ lệ) thay vì số tuyệt đối.

### 9.3 Plan đổi ở lần chạy thứ sáu

**Hiện tượng.** Prepared statement `q($1)`: join `orders` với `items` theo `customer_id = $1`. Tôi chạy `q(1)` một lần và `q(77)` bốn lần, rồi xem plan lần thứ sáu và thứ bảy:

```
-- lần 6, q(77): Index Cond: (customer_id = $1)   rows=41, actual rows=10
-- lần 7, q(1):  cùng plan nested loop            rows=41, actual rows=600000 ; join: rows=82, actual 1200000
SELECT name, generic_plans, custom_plans FROM pg_prepared_statements;   --  q | 2 | 5
```

Dấu hiệu nhận biết generic plan là ký hiệu `$1` trong điều kiện thay vì giá trị cụ thể. [P4]

**Nguyên nhân.** Đúng quy tắc mục 7: năm custom plan đầu có cost trung bình không thấp hơn nhiều so với generic plan (cost 634), nên generic thắng. Generic plan ước lượng cho một khách "trung bình" (41 đơn) và áp cho khách số 1 (600 000 đơn): lệch 14 600 lần.

**Giới hạn của cơ chế.** Quyết định được đưa ra một lần dựa trên năm mẫu đầu và trên cost ước lượng. Nó không quan sát thời gian chạy, không xét lại khi phân bố tham số đổi.

**Phát hiện.** `pg_prepared_statements.generic_plans/custom_plans` trong phiên; `EXPLAIN (ANALYZE) EXECUTE`; ở mức hệ thống, cùng một `queryid` trong `pg_stat_statements` có thời gian trung bình thấp nhưng độ lệch chuẩn (`stddev_exec_time`) rất cao. [P12]

**Xử lý.** `SET plan_cache_mode = force_custom_plan` cho phiên hoặc cho role chạy truy vấn đó (trả giá bằng thời gian lập plan mỗi lần); hoặc tách riêng đường xử lý cho các giá trị lệch nặng đã biết; hoặc dùng partial index để cả hai plan đều chấp nhận được.

### 9.4 Thống kê đúng nhưng cũ

**Hiện tượng.** Bảng nhận dữ liệu theo thời gian; truy vấn "hôm nay" ước lượng 1 hàng trong khi có hàng triệu.

**Nguyên nhân.** Histogram mô tả dữ liệu tại thời điểm `ANALYZE` gần nhất. Nếu cột **không có B-tree index**, giá trị nằm ngoài mốc cuối của histogram được coi là gần như không tồn tại; nếu có, PostgreSQL dò index để lấy min/max thật cho hai đầu histogram [P10]. Đo khi rà soát (thêm 100 000 hàng mới, chưa `ANALYZE`, hỏi `> 100000`): cột có index ước lượng 1 977 hàng, cột không index ước lượng 20, thực tế 100 000. Số hàng của bảng được co giãn theo kích thước vật lý hiện tại [P1], nhưng **phân bố** thì không. Bảng tạm, bảng vừa nạp lô lớn, partition mới tạo là các trường hợp điển hình.

**Xử lý.** `ANALYZE` tường minh ngay sau khi nạp lô; hạ ngưỡng autovacuum analyze cho bảng lớn tăng nhanh. Với MySQL cần nhớ thêm: histogram mặc định không tự cập nhật, nên lệch dần cho tới khi chạy lại `ANALYZE TABLE ... UPDATE HISTOGRAM`, trừ khi đã khai báo `AUTO UPDATE`. [Y2]

### 9.5 Ước lượng sai 14 600 lần, và plan "sai" chạy nhanh gấp ba

**Hiện tượng.** Vẫn truy vấn ở 9.3, khách số 1 (600 000 đơn, 1.2 triệu dòng `items`), đo bằng `\timing`:

| Plan | Ước lượng | Thời gian (2 lần chạy) |
|---|---|---|
| Custom: parallel hash join, 2 worker, quét toàn bộ `items` | 499 056 hàng mỗi worker (thực tế 400 000) | 2 834 ms; 1 600 ms |
| Generic: nested loop + index-only scan | 82 hàng (thực tế 1 200 000) | 521 ms; 599 ms |

Plan có ước lượng gần đúng lại **chậm hơn** plan có ước lượng sai bốn bậc độ lớn. Đây là kết quả tôi không kỳ vọng trước khi chạy.

**Nguyên nhân (suy luận, chưa chứng minh bằng thử nghiệm tách biến).** Toàn bộ dữ liệu nằm trong cache, nên 600 000 lần dò index không tốn I/O; mặc định `random_page_cost = 4` vẫn định giá chúng như đọc đĩa quay. Máy chỉ có 2 core, và plan hash phải quét 4 triệu hàng của `items` rồi dựng hash table vượt `work_mem` (`Batches: 4`). Lần chạy đầu còn gánh chi phí JIT.

**Bài học.** (1) Ước lượng số hàng đúng là điều kiện cần, không đủ: hằng số giá phải khớp phần cứng. (2) Một plan "sai" có thể vô hại trên dữ liệu trong RAM và thảm hoạ khi dữ liệu lớn hơn RAM; kết quả lab này **không** được suy rộng. (3) Đừng kết luận về chất lượng plan từ `cost`; hãy đo.

**Xử lý.** Trên SSD/NVMe hoặc khi dữ liệu nóng nằm trọn trong RAM, hạ `random_page_cost` về gần `seq_page_cost` và đặt `effective_cache_size` sát thực tế, rồi đo lại bằng tải thật.

### 9.6 Thời gian lập plan bùng nổ và plan không ổn định

**Hiện tượng.** Truy vấn sinh bởi ORM hoặc công cụ báo cáo join 12 đến 20 bảng: lập plan mất hàng trăm mili-giây tới giây (mục 6.2: 2.1 giây cho 12 bảng).

**Đánh đổi.** Hạ `join_collapse_limit` hoặc để GEQO tiếp quản thì lập plan nhanh nhưng có thể bỏ lỡ thứ tự tốt. Plan của GEQO tất định khi thống kê không đổi [P6], nhưng một lần `ANALYZE` thay đổi nhỏ có thể dẫn tới một plan khác hẳn, vì quá trình tìm kiếm không vét cạn.

**Xử lý.** Viết thứ tự join hợp lý và đặt `join_collapse_limit = 1` cho riêng truy vấn đó để tự quyết thứ tự; tách truy vấn thành các bước qua CTE vật chất hoá hoặc bảng tạm (kèm `ANALYZE`), vừa giảm không gian tìm kiếm vừa cho planner số hàng thật ở giữa chừng.

---

## 10. Phòng thí nghiệm

> [!info] Đã chạy thật
> Mọi số liệu ở mục 4.2, 6.2 và 9.1–9.5 do tôi chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (Ubuntu 24.04, 2 vCPU, cấu hình mặc định). Con số tuyệt đối sẽ khác trên máy bạn; tỉ lệ ước lượng/thực tế thì lặp lại được.

```sql
-- Dữ liệu
CREATE TABLE customers(id int PRIMARY KEY, city text, zip text);
INSERT INTO customers SELECT g, 'city'||(g%100), 'zip'||(g%100)||'_'||(g%10) FROM generate_series(1,200000) g;
CREATE TABLE orders(id int PRIMARY KEY, customer_id int, status text, created date);
INSERT INTO orders SELECT g, CASE WHEN g%10<3 THEN 1 ELSE 1+(g%200000) END,
       CASE WHEN g%100=0 THEN 'NEW' ELSE 'DONE' END, date '2026-01-01'+(g%300) FROM generate_series(1,2000000) g;
CREATE INDEX ON orders(customer_id);
CREATE TABLE items(id int PRIMARY KEY, order_id int, sku int);
INSERT INTO items SELECT g, 1+(g%2000000), g%5000 FROM generate_series(1,4000000) g;
CREATE INDEX ON items(order_id);
ANALYZE;

-- Lab 1: xem thống kê
SELECT attname, n_distinct, most_common_vals, most_common_freqs, correlation
FROM pg_stats WHERE tablename='orders';

-- Lab 2: tương quan (9.1)
EXPLAIN (ANALYZE, TIMING OFF) SELECT * FROM customers WHERE city='city7' AND zip='zip7_7';
CREATE STATISTICS st_cz (dependencies, mcv) ON city, zip FROM customers; ANALYZE customers;
EXPLAIN (ANALYZE, TIMING OFF) SELECT * FROM customers WHERE city='city7' AND zip='zip7_7';

-- Lab 3: plan cache (9.3, 9.5)
PREPARE q(int) AS SELECT count(*) FROM orders o JOIN items i ON i.order_id=o.id WHERE o.customer_id=$1;
EXPLAIN (ANALYZE, TIMING OFF) EXECUTE q(1);          -- custom: hash join
EXECUTE q(77); EXECUTE q(77); EXECUTE q(77); EXECUTE q(77);
EXPLAIN (ANALYZE, TIMING OFF) EXECUTE q(1);          -- lần 6: generic, nested loop, điều kiện hiện $1
SELECT name, generic_plans, custom_plans FROM pg_prepared_statements;

-- Lab 4: thời gian lập plan (6.2): self-join 8 rồi 12 lần bảng orders theo id,
-- với SET join_collapse_limit=12; SET from_collapse_limit=12; rồi bật/tắt geqo.
```

Một chi tiết của Lab 3: lần chạy `q(1)` đầu tiên trong phiên của tôi là custom plan thứ nhất; sau tổng cộng năm custom plan, lần thứ sáu chuyển sang generic. Nếu năm lần đầu của bạn toàn `q(1)`, cost trung bình của custom sẽ cao hơn hẳn generic và kết quả so sánh có thể khác; hãy thử cả hai thứ tự.

---

## 11. Hiểu lầm thường gặp

> [!question]- "Có index thì optimizer phải dùng index"
> Planner so cost của mọi path. Khi điều kiện giữ lại phần lớn bảng, đọc tuần tự rẻ hơn dò index rồi nhảy vào heap. Index không được dùng không phải là lỗi; ước lượng sai dẫn tới bỏ index mới là lỗi.

> [!question]- "`cost` trong EXPLAIN là thời gian"
> Là đơn vị trừu tượng lấy một lần đọc trang tuần tự làm 1.0. [P3] Chỉ so sánh được giữa các plan của cùng truy vấn trên cùng cấu hình.

> [!question]- "Chạy ANALYZE là thống kê chính xác"
> ANALYZE lấy mẫu; MCV và `n_distinct` là xấp xỉ [P1], và không mô tả tương quan giữa các cột trừ khi bạn khai báo thống kê mở rộng.

> [!question]- "Prepared statement luôn nhanh hơn"
> Nó tiết kiệm parse và có thể tiết kiệm plan. Nhưng generic plan bỏ mất thông tin về giá trị cụ thể; với dữ liệu lệch, đó có thể là cái giá lớn hơn nhiều so với thời gian lập plan.

> [!question]- "Viết JOIN theo thứ tự nào cũng như nhau"
> Đúng khi số mục không quá `join_collapse_limit` (mặc định 8). Vượt ngưỡng đó, thứ tự bạn viết bắt đầu ràng buộc planner. [P3]

> [!question]- "Ước lượng sai thì plan chắc chắn chậm"
> Không chắc. Mục 9.5 là một phản ví dụ đo được. Ước lượng sai làm plan **rủi ro**, và rủi ro đó hiện thực hoá khi dữ liệu đủ lớn hoặc không nằm trong cache.

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Cột `status` có MCV `{DONE: 0.989, NEW: 0.011}`, `n_distinct = 2`. Truy vấn `status = 'CANCELLED'` được ước lượng bao nhiêu hàng trên bảng 2 triệu hàng?
> Tổng tần suất MCV là 1.0 và không còn giá trị khác nhau nào ngoài MCV, nên phần dành cho giá trị lạ là `1 − 1.0 = 0` (mã nguồn chỉ chia khi số giá trị còn lại lớn hơn 1). Số hàng được làm tròn lên tối thiểu là 1. [P10] Nếu ngày mai có 100 000 hàng `CANCELLED` mà chưa `ANALYZE`, ước lượng vẫn là 1: đây là dạng "thống kê cũ" ở mục 9.4.

> [!question]- Câu 2. Vì sao thống kê `dependencies` không giúp cho `WHERE city = 'A' AND created > '2026-06-01'`?
> Vì nó chỉ áp dụng cho điều kiện bằng với hằng số (và `IN`), không áp cho range. [P1]

> [!question]- Câu 3. Một truy vấn 5 join có node dưới cùng ước lượng 14, thực tế 1000. Sửa ở đâu trước?
> Ở node dưới cùng. Sai số phía trên phần lớn là hệ quả lan truyền; sửa thống kê cho điều kiện ở đáy (thống kê mở rộng, tăng target, `ANALYZE`) rồi xem lại toàn bộ plan.

> [!question]- Câu 4. Sau khi deploy, một endpoint chậm dần sau vài phút dù không đổi dữ liệu. Giả thuyết nào khớp với cơ chế ở mục 7?
> Driver bắt đầu dùng prepared statement phía server, rồi sau năm lần custom plan server chuyển sang generic plan không hợp với các giá trị tham số lệch. Kiểm tra bằng `EXPLAIN EXECUTE` (thấy `$1`) và thử `plan_cache_mode = force_custom_plan`.

> [!question]- Câu 5. Vì sao GEQO có thể cho plan khác sau một lần ANALYZE dù dữ liệu gần như không đổi?
> GEQO không vét cạn; nó dò một phần không gian theo chuỗi số ngẫu nhiên cố định bởi `geqo_seed`. Thống kê đổi nhẹ làm cost của các ứng viên đổi, thứ hạng đổi, và quá trình tiến hoá đi theo nhánh khác. [P6]

> [!question]- Câu 6. Dữ liệu nằm trọn trong RAM trên NVMe. `random_page_cost = 4` gây lệch theo hướng nào?
> Định giá index scan và nested loop có index đắt hơn thực tế, nên planner nghiêng về seq scan và hash join. Mục 9.5 đo được một trường hợp như vậy.

---

## 13. Checklist thực hành

- [ ] Với mỗi truy vấn chậm: chạy `EXPLAIN (ANALYZE, BUFFERS)`, tìm node thấp nhất có ước lượng lệch trên 10 lần.
- [ ] Biết nhóm cột nào trong schema có phụ thuộc hàm, và đã có `CREATE STATISTICS` cho chúng.
- [ ] Bảng lớn tăng nhanh có ngưỡng autovacuum analyze riêng; các job nạp lô gọi `ANALYZE` khi xong.
- [ ] Cột khoá ngoại trên bảng hàng chục triệu hàng: đã so `n_distinct` trong `pg_stats` với `count(distinct)` thật ít nhất một lần.
- [ ] `random_page_cost` và `effective_cache_size` phản ánh phần cứng thật, đã kiểm bằng tải thật.
- [ ] Truy vấn có tham số trên cột lệch nặng: đã kiểm plan ở lần chạy thứ sáu trở đi, không chỉ lần đầu.
- [ ] Truy vấn trên 8 bảng: biết `join_collapse_limit` đang ảnh hưởng thế nào, và đã đo Planning Time.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| `reltuples`/`relpages` do VACUUM, ANALYZE, DDL cập nhật và được co giãn theo kích thước hiện tại; thống kê cột lấy mẫu và là xấp xỉ; `default_statistics_target` = 100; ba loại thống kê mở rộng và giới hạn của `dependencies`; giả định độc lập có thể sai nhiều bậc độ lớn | P1 |
| Công thức selectivity: MCV, ngoài MCV, range theo histogram, nhân selectivity cho AND, equi-join với `max(num_rows)` | P2 |
| Mặc định các hằng số giá, `geqo_threshold` 12, `from/join_collapse_limit` 8, `plan_cache_mode` auto | P3 |
| Năm lần custom plan, so cost trung bình với generic; `$n` trong EXPLAIN là dấu hiệu generic plan | P4 |
| Path rồi mới plan; ba chiến lược join; tìm gần vét cạn dưới `geqo_threshold`; ưu tiên cặp có điều kiện join | P5 |
| GEQO: mã hoá kiểu TSP, steady-state, edge recombination, tất định theo `geqo_seed` | P6 |
| JOB (IMDB, 113 truy vấn); tỉ lệ lệch ≥10 lần theo số join; lệch ≥1000 lần ở mọi hệ; cost model 41%/34%; nested loop gây timeout; left-deep 4.5 lần, right-deep trung vị 47 lần; heuristic 21–32 lần | L1 |
| PSP: SQL Server 2022 level 160, ba predicate, ba khoảng, dispatcher plan và query variant, cảnh báo phình plan cache | M1 |
| Bind peeking, bind-sensitive, bind-aware, child cursor theo khoảng selectivity | O1 |
| MySQL: histogram singleton/equi-height, mặc định cập nhật thủ công (có `AUTO UPDATE`), ưu tiên range optimizer và index dive | Y1 |
| Mọi số liệu `EXPLAIN`, `pg_stats`, thời gian | Tôi chạy trên PostgreSQL 16.16 ngày 2026-12-23 |

### Danh mục nguồn

- **P1** — PostgreSQL docs, *Statistics Used by the Planner*: https://www.postgresql.org/docs/current/planner-stats.html
- **P2** — PostgreSQL docs, *Row Estimation Examples*: https://www.postgresql.org/docs/current/row-estimation-examples.html
- **P3** — PostgreSQL docs, *Query Planning* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-query.html
- **P4** — PostgreSQL docs, `PREPARE`: https://www.postgresql.org/docs/current/sql-prepare.html
- **P5** — PostgreSQL docs, *Planner/Optimizer*: https://www.postgresql.org/docs/current/planner-optimizer.html
- **P6** — PostgreSQL docs, *Genetic Query Optimization in PostgreSQL*: https://www.postgresql.org/docs/current/geqo-pg-intro.html
- **L1** — Leis, Gubichev, Mirchev, Boncz, Kemper, Neumann, *How Good Are Query Optimizers, Really?*, PVLDB 9(3), 2015: https://www.vldb.org/pvldb/vol9/p204-leis.pdf
- **M1** — Microsoft Learn, *Parameter Sensitive Plan optimization*: https://learn.microsoft.com/en-us/sql/relational-databases/performance/parameter-sensitive-plan-optimization
- **O1** — Oracle Database 19c SQL Tuning Guide, *Improving Real-World Performance Through Cursor Sharing*: https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/improving-rwp-cursor-sharing.html
- **Y1** — MySQL 8.4 Reference Manual, *Optimizer Statistics*: https://dev.mysql.com/doc/refman/8.4/en/optimizer-statistics.html
- **L2** — Selinger et al., *Access Path Selection in a Relational Database Management System*, SIGMOD 1979: https://courses.cs.washington.edu/courses/cse444/25wi/papers/selinger79.pdf
- **P7** — PostgreSQL docs source, *Query path*: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/arch-dev.sgml
- **P8** — PostgreSQL source, `rewriteHandler.c`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/rewrite/rewriteHandler.c
- **P9** — PostgreSQL docs source, view `pg_stats`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/system-views.sgml
- **P10** — PostgreSQL source, `selfuncs.c`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/utils/adt/selfuncs.c
- **P11** — PostgreSQL source, `analyze.c`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/commands/analyze.c
- **P12** — PostgreSQL docs source, `pg_stat_statements`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/pgstatstatements.sgml
- **J1** — pgJDBC source, `PGProperty.java`: https://raw.githubusercontent.com/pgjdbc/pgjdbc/master/pgjdbc/src/main/java/org/postgresql/PGProperty.java
- **M2** — Microsoft Learn, *Statistics*: https://learn.microsoft.com/en-us/sql/relational-databases/statistics/statistics
- **O2** — Oracle SQL Tuning Guide (bản 26, không phải 19c), *Histograms*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/histograms.html
- **Y2** — MySQL 8.4, `ANALYZE TABLE`: https://dev.mysql.com/doc/refman/8.4/en/analyze-table.html
- **Y3** — MySQL 8.4, *Caching of Prepared Statements and Stored Programs*: https://dev.mysql.com/doc/refman/8.4/en/statement-caching.html
- **Y4** — MySQL source 8.4, `sql_planner.cc`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/sql/sql_planner.cc

> Lưu ý trung thực: (1) Các điểm còn đánh dấu ◇ (tối ưu theo giai đoạn có timeout của SQL Server; extended statistics của Oracle) chưa có nguồn đối chiếu đủ. (2) Lab chạy trên PostgreSQL 16.16, không phải bản 19 hiện hành. (3) Giải thích nguyên nhân ở mục 9.5 là suy luận từ plan và cấu hình, tôi chưa chạy thử nghiệm tách từng yếu tố (đổi `random_page_cost`, tắt JIT, tắt parallel). (4) Trang Oracle tôi đọc có một câu tự mâu thuẫn về điều kiện để cursor là bind-sensitive; bài chỉ dùng phần mô tả cơ chế chung. (5) Con số 111 lần ở mục 9.1 là 2 000 / 18; phép nhân lý thuyết cho 20.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03 WAL, checkpoint và crash recovery]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|L1-08 Họ cấu trúc index]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13 Engine thực thi truy vấn]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
