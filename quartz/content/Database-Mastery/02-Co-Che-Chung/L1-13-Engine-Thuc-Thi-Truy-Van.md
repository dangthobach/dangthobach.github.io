---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, query-execution, volcano, vectorization, jit, hash-join, sort-merge, external-sort, aggregation, parallel-query, learning]
aliases: [Query execution engine, Volcano iterator model, Vectorized execution, JIT compilation, Hash join, Grace hash join, External merge sort, Engine thực thi]
---

# L1-13 — Engine thực thi truy vấn

> **Bài này dành cho ai?** Bạn đã biết optimizer chọn plan thế nào, giờ muốn biết plan đó **chạy** ra sao: mỗi node trong `EXPLAIN` là một đoạn mã gì, vì sao `work_mem` quyết định thuật toán, và vì sao engine phân tích nhanh hơn engine OLTP hàng chục lần trên cùng phần cứng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Bài trước trong mạch: [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Mô hình Volcano là gì, và vì sao nó chậm trên CPU hiện đại dù đúng về mặt thuật toán?
> 2. Vector hoá và biên dịch JIT sửa cùng một vấn đề theo hai hướng nào? Mỗi hướng thắng ở đâu?
> 3. Hash join làm gì khi phía build không vừa bộ nhớ, và trường hợp nào việc chia batch vô ích?
> 4. Vì sao `ORDER BY … LIMIT 10` trên 4 triệu hàng chỉ cần 25 kB bộ nhớ?
> 5. `work_mem = 64MB` có nghĩa một truy vấn dùng tối đa 64 MB không?
> 6. Vì sao bật JIT có thể làm truy vấn chậm đi, và thêm worker song song không tăng tốc tuyến tính?

> [!summary] TL;DR (8 dòng)
> 1. Plan là một cây toán tử. Trong mô hình **Volcano**, mỗi toán tử có `open / next / close`, và `next()` trả về **một hàng**.
> 2. Volcano đơn giản, ghép được mọi toán tử, tiết kiệm bộ nhớ; nhưng mỗi hàng tốn nhiều lời gọi hàm gián tiếp và diễn dịch kiểu.
> 3. **Vector hoá**: `next()` trả một lô khoảng nghìn giá trị theo cột; chi phí diễn dịch được chia cho cả lô.
> 4. **Biên dịch**: sinh mã máy riêng cho truy vấn, gộp cả pipeline thành một vòng lặp.
> 5. Ba thuật toán join: **nested loop** (tốt khi phía ngoài nhỏ và phía trong có index), **hash join** (tốt cho equi-join lớn không có thứ tự), **sort-merge** (tốt khi đầu vào đã sắp).
> 6. Khi không vừa bộ nhớ: hash join chia **batch** ra đĩa (Grace), sort tạo **run** rồi trộn, hash aggregate chia **partition**.
> 7. Giới hạn bộ nhớ áp cho **từng toán tử, từng tiến trình**, không phải cho cả truy vấn.
> 8. Song song trong một truy vấn chia dữ liệu cho nhiều worker rồi gom lại; điểm gom và phần tuần tự giới hạn mức tăng tốc.

---

## 0. Ẩn dụ: dây chuyền chuyền tay từng món

Một dây chuyền có ba công nhân: người lấy hàng từ kho, người kiểm tra, người đếm. Quy ước: người đứng sau **xin** người đứng trước từng món một.

| Ở dây chuyền | Trong engine |
|---|---|
| "Cho tôi món kế tiếp" | `next()` |
| Mỗi lần xin phải đi bộ sang bàn bên, đọc lại phiếu hướng dẫn | Lời gọi hàm gián tiếp + diễn dịch biểu thức cho từng hàng |
| Chuyển cả khay 1000 món một lần | Vector hoá |
| Gộp ba người thành một người làm cả ba việc tại chỗ | Biên dịch pipeline thành một vòng lặp |
| Bàn làm việc chật, phải xếp bớt xuống kho rồi lấy lên từng đợt | Tràn `work_mem` ra file tạm |
| Thuê thêm người, mỗi người một phần kho, một người gom kết quả | Parallel worker + Gather |

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Mặc định của PostgreSQL trích từ tài liệu "current" (PostgreSQL 19). [E1][P3]
> - Lab chạy trên **PostgreSQL 16.16** (Ubuntu 24.04, 2 vCPU, có LLVM JIT: `pg_jit_available()` trả `t`).
> - Phần so sánh vector hoá và biên dịch dựa trên Kersten et al. (PVLDB 2018) [K1]; phần ClickHouse dựa trên bài tổng quan kiến trúc của chính dự án. [C1]

---

## 2. Mô hình Volcano (iterator)

![[Database-Mastery/assets/dbm-l1-13-ba-mo-hinh-thuc-thi.svg]]

Mỗi toán tử (scan, filter, join, sort, aggregate) cài cùng một giao diện ba hàm: `open()` chuẩn bị trạng thái, `next()` trả về hàng kế tiếp hoặc báo hết, `close()` giải phóng. Toán tử gốc gọi `next()` của con, con gọi `next()` của cháu: dữ liệu được **kéo** từ lá lên gốc. Mô hình này được mô tả trong hệ Volcano của Goetz Graefe (1994), cùng với toán tử *exchange* để đóng gói song song hoá. [G1]

Vì sao mô hình này thống trị các engine OLTP:

- **Ghép tự do.** Toán tử nào cũng nối được với toán tử nào; thêm toán tử mới không đụng tới phần còn lại.
- **Tiết kiệm bộ nhớ.** Phần lớn toán tử chỉ giữ một hàng; chỉ các toán tử *chặn* (sort, phía build của hash join, hash aggregate) mới phải vật chất hoá đầu vào.
- **Dừng sớm tự nhiên.** `LIMIT 10` chỉ cần gọi `next()` mười lần.

Cái giá: với mỗi hàng, engine đi qua một chuỗi lời gọi hàm gián tiếp, kiểm tra kiểu dữ liệu, diễn dịch cây biểu thức. Khi đĩa là nút cổ chai, chi phí này không đáng kể. Khi dữ liệu nằm trong RAM, phần lớn chu kỳ CPU được tiêu vào **điều khiển**, không vào tính toán. Kersten và cộng sự mô tả đúng điểm này: chi phí gọi hàm và phân nhánh theo kiểu trên từng tuple không đóng góp gì cho công việc của truy vấn. [K1]

---

## 3. Hai lối thoát: vector hoá và biên dịch

### 3.1 Vector hoá

Giữ nguyên giao diện kéo, nhưng `next()` trả về một **lô** giá trị theo cột. Công việc được thực hiện bởi các *primitive* chuyên biệt theo kiểu (ví dụ: băm một mảng số nguyên). Phép lọc không chép dữ liệu mà sinh ra *selection vector*: danh sách vị trí các hàng thoả điều kiện. [K1]

Kích thước lô là tham số then chốt: quá nhỏ thì chi phí diễn dịch quay lại, quá lớn thì lô không còn nằm trong cache CPU. Trong thử nghiệm của Kersten, dưới 64 và trên 64 nghìn đều giảm hiệu năng; khoảng 1 000 là mặc định tốt. Với kích thước đó, chi phí diễn dịch còn dưới 1.5% thời gian chạy. [K1] ClickHouse truyền dữ liệu giữa các toán tử theo *chunk* nhiều hàng, và đơn vị nhỏ nhất của scan là *granule* 8 192 hàng. [C1]

### 3.2 Biên dịch (data-centric code generation)

Bỏ hẳn ranh giới toán tử: sinh mã cho truy vấn cụ thể, trong đó mỗi *pipeline* (đoạn plan giữa hai toán tử chặn) thành **một vòng lặp chặt** xử lý từng tuple, dữ liệu được **đẩy** từ dưới lên qua cặp hàm produce/consume. Giá trị trung gian có thể nằm trong thanh ghi CPU thay vì trong bộ nhớ. [K1] Hướng này được cài trong hệ HyPer (Neumann, 2011). [N1]

### 3.3 Cái nào thắng

Kersten và cộng sự cài cả hai mô hình trong cùng một nguyên mẫu (dùng chung thuật toán, hash table, plan vật lý) để mô hình thực thi là biến số duy nhất [K1]:

| Tiêu chí | Vector hoá | Biên dịch |
|---|---|---|
| Truy vấn nặng tính toán (TPC-H Q1) | Chậm hơn | Nhanh hơn 74% (đơn luồng) |
| Truy vấn nặng join, nhiều cache miss (Q9) | Nhanh hơn 32% | Chậm hơn |
| Vì sao | Vòng lặp đơn giản che độ trễ bộ nhớ tốt hơn (nhiều truy cập bộ nhớ độc lập cùng lúc) | Ít lệnh hơn, ít vật chất hoá hơn |
| SIMD | Có lợi trong microbenchmark, lợi ít trên truy vấn thật vì độ trễ bộ nhớ chi phối | — |
| Thời gian khởi động | Không có | Biên dịch có thể chiếm phần lớn thời gian của truy vấn ngắn |
| Profiling, thích nghi giữa chừng | Dễ hơn | Khó hơn |

Kết luận của bài báo: cả hai đều hiệu quả, khoảng cách giữa chúng nhỏ so với khoảng cách tới engine kiểu truyền thống. [K1]

### 3.4 JIT của PostgreSQL đứng ở đâu

PostgreSQL giữ mô hình Volcano và chỉ biên dịch **những phần nóng bên trong từng node**: đánh giá biểu thức (`WHERE`, target list, aggregate) và *tuple deforming* (chuyển tuple trên đĩa sang dạng trong bộ nhớ). Ngoài ra có thể inline các hàm nhỏ và chạy các bước tối ưu của LLVM. [E2] Nó không gộp pipeline thành một vòng lặp, nên không phải là "biên dịch" theo nghĩa mục 3.2.

JIT được bật theo **cost ước lượng** của truy vấn: `jit_above_cost` = 100 000; inline và tối ưu đắt tiền từ 500 000. [P3] Quyết định dựa trên ước lượng, nên chịu mọi sai số đã nói ở L1-07.

---

## 4. Ba thuật toán join

Ký hiệu: phía ngoài N hàng, phía trong M hàng.

| Thuật toán | Cách làm | Chi phí điển hình | Điều kiện | Bộ nhớ |
|---|---|---|---|---|
| Nested loop | Với mỗi hàng ngoài, quét (hoặc dò index) phía trong | N × M; với index: N × log M | Mọi loại điều kiện join | Không đáng kể |
| Hash join | Dựng hash table từ phía trong, rồi dò từng hàng phía ngoài | N + M | Chỉ equi-join | Toàn bộ phía build |
| Sort-merge | Sắp cả hai phía theo khoá, quét song song | Sắp xếp + N + M; không cần sắp nếu đầu vào đã có thứ tự | Equi-join (và một số so sánh thứ tự) | Bộ nhớ của sort |

Mô tả của tài liệu PostgreSQL khớp bảng này: nested loop quét phía phải một lần cho mỗi hàng phía trái, là lựa chọn tốt khi phía phải dò được bằng index; merge join cần hai phía đã sắp, mỗi phía chỉ quét một lần; hash join nạp phía phải vào hash table rồi dò bằng từng hàng phía trái. [P5]

Số đo trong lab (join `orders` 2 triệu hàng với `items` 4 triệu hàng theo `items.order_id = orders.id`, một tiến trình, JIT tắt, thời gian từ `EXPLAIN ANALYZE` với `TIMING OFF`):

| Plan | Cost ước lượng | Thời gian | Ghi chú |
|---|---|---|---|
| Hash join, `work_mem` 4MB | 186 737 | 4.0–5.1 s | `Batches: 16`, bộ nhớ 6 449 kB |
| Merge join trên hai index-only scan (ép bằng `enable_hashjoin = off`) | 216 504 | 1.8 s | Hai index đã cho sẵn thứ tự, không có node Sort |
| Nested loop + index-only scan, chỉ 200 000 hàng ngoài | 143 224 | 0.52 s | 200 000 lần dò index |

Planner chọn hash join vì cost thấp hơn, nhưng merge join chạy nhanh hơn hơn hai lần trong điều kiện lab (mọi thứ nằm trong cache, hai index sẵn thứ tự). Đây là một ví dụ nữa về khoảng cách giữa cost và thời gian thật.

---

## 5. Khi không vừa bộ nhớ

![[Database-Mastery/assets/dbm-l1-13-grace-hash-va-external-sort.svg]]

### 5.1 `work_mem` thật ra là gì

`work_mem` (mặc định **4MB**) là lượng bộ nhớ cơ sở mà **một thao tác** (một sort hoặc một hash table) được dùng trước khi ghi ra file tạm. Thao tác dựa trên hash được nhân thêm `hash_mem_multiplier` (mặc định **2.0**). Một truy vấn phức tạp có thể chạy nhiều sort và hash cùng lúc, mỗi cái được dùng tới chừng đó; với parallel query, giới hạn áp **riêng cho từng worker**. [E1]

Lab xác nhận hệ số 2: với `work_mem = 4MB`, hash join báo `Memory Usage: 6449kB` và hash aggregate báo `8209kB`, cả hai vượt 4 MB nhưng nằm quanh giới hạn 8 MB.

### 5.2 Grace hash join

Khi phía build không vừa giới hạn, hash join của PostgreSQL (biến thể *hybrid hash join* [NHJ]) chia **cả hai phía** thành các batch theo cùng một hàm băm trên khoá join. Hai hàng có khoá bằng nhau chắc chắn rơi vào cùng số batch, nên chỉ cần ghép batch i của phía build với batch i của phía probe. Batch đầu được xử lý ngay trong bộ nhớ, các batch khác ghi ra file tạm rồi xử lý lần lượt. (Grace hash join "thuần" chia xong cả hai phía ra đĩa rồi mới ghép từng cặp; việc giữ batch đầu trong RAM là phần thêm của hybrid. Tên "Grace" đến từ máy cơ sở dữ liệu GRACE của Đại học Tokyo. [GR])

Số đo: cùng truy vấn join ở mục 4, đổi `work_mem`:

| `work_mem` | Buckets | Batches | Bộ nhớ hash table |
|---|---|---|---|
| 64kB | 4 096 | 1 024 | 98 kB |
| 4MB | 262 144 | 16 | 6 449 kB |
| 256MB | 2 097 152 | 1 | 86 697 kB |

### 5.3 External merge sort

Sort đọc đầu vào theo từng mẻ vừa bộ nhớ, sắp mỗi mẻ, ghi ra đĩa thành một *run* đã sắp; sau đó trộn k run cùng lúc bằng một heap k phần tử. Mỗi lượt đọc và ghi toàn bộ dữ liệu một lần; số lượt trộn xấp xỉ log cơ số k của số run. PostgreSQL từ bản 15 dùng kiểu trộn k đường cân bằng này (trước đó là polyphase merge). [TS]

Ba chế độ quan sát được trong lab trên bảng `items` 4 triệu hàng:

```
work_mem=4MB : Sort Method: external merge   Disk: 86184kB
work_mem=1GB : Sort Method: quicksort        Memory: 254555kB
... LIMIT 10 : Sort Method: top-N heapsort   Memory: 25kB
```

Dòng thứ ba là lý do `ORDER BY … LIMIT n` rẻ: engine chỉ giữ một heap n phần tử và loại ngay mọi hàng không lọt vào top n. Chú ý thêm: cùng dữ liệu chiếm 86 MB trên đĩa nhưng 255 MB trong bộ nhớ, vì biểu diễn trong RAM có thêm phần đầu tuple và con trỏ.

### 5.4 Hash aggregate và sort aggregate

Gom nhóm có hai cách: **hash** (một hash table khoá nhóm → trạng thái tổng hợp; không cần thứ tự; bộ nhớ tỉ lệ số nhóm) và **sort** (sắp theo khoá nhóm rồi quét, mỗi lần khoá đổi thì chốt một nhóm; bộ nhớ không phụ thuộc số nhóm; cho kết quả đã sắp). Nếu đầu vào đã có thứ tự (từ index), sort aggregate không tốn bước sắp.

Lab, `SELECT order_id, count(*) FROM items GROUP BY order_id` (2 triệu nhóm):

| Plan | Chi tiết | Thời gian |
|---|---|---|
| GroupAggregate trên index-only scan (planner tự chọn) | Không sort, không hash | 0.54–0.59 s |
| HashAggregate, `work_mem` 4MB (tắt các loại index scan) | `Planned Partitions: 32  Batches: 33  Memory Usage: 8209kB  Disk Usage: 96064kB` | 1.9 s |
| HashAggregate, `work_mem` 512MB | `Batches: 1  Memory Usage: 229393kB` | 3.1 s |
| Sort + GroupAggregate, `work_mem` 4MB | `external merge  Disk: 47056kB` | 1.3 s |

Khi hash aggregate vượt giới hạn, các nhóm chưa có chỗ trong hash table được ghi ra các partition trên đĩa và xử lý ở lượt sau, tương tự Grace hash join. HashAggregate tràn đĩa được từ PostgreSQL 13. [R13]

---

## 6. Song song trong một truy vấn

PostgreSQL đặt một node `Gather` hoặc `Gather Merge` vào plan; phần cây bên dưới chạy trong nhiều tiến trình. `Gather` trả hàng theo thứ tự bất kỳ; `Gather Merge` trộn các luồng đã sắp và giữ thứ tự. Số worker không vượt `max_parallel_workers_per_gather` (mặc định 2), lấy từ nhóm `max_worker_processes` (mặc định 8). **Leader cũng chạy phần song song**, nhưng còn phải đọc mọi hàng worker gửi về; khi worker trả nhiều hàng, leader gần như chỉ làm việc gom. Nếu không xin đủ worker lúc chạy, plan vẫn chạy với ít worker hơn, có thể bằng không. [E3][E1]

Lab, `SELECT sku, count(*) FROM items GROUP BY sku`:

```
Finalize GroupAggregate
  -> Gather Merge (Workers Planned: 2, Launched: 2)
       -> Sort
            -> Partial HashAggregate            (mỗi tiến trình gom 5000 nhóm riêng)
                 -> Parallel Seq Scan on items  (actual rows=1333333 loops=3)
```

Thời gian: 1 223 ms tuần tự, 405 ms với 2 worker cộng leader. Điểm quan trọng của plan này là **gom nhóm hai tầng**: mỗi tiến trình tổng hợp cục bộ, chỉ 15 000 hàng (3 × 5 000) đi qua `Gather Merge` thay vì 4 triệu. Chuyển hàng giữa các tiến trình là phần đắt (`parallel_tuple_cost` = 0.1, gấp mười `cpu_tuple_cost` [P3]), nên plan song song tốt là plan giảm dữ liệu **trước** điểm gom.

Hướng khác của các engine phân tích: ClickHouse chia plan thành các *lane* độc lập theo số luồng tối đa (mặc định bằng số core), các luồng tự lấy việc và có thể lấy việc của lane khác, dùng các toán tử trao đổi (Repartition, Distribute, Gather) để cân bằng lại dữ liệu. [C1] Kersten đo được mức tăng 8 đến 9 lần trên 10 core với mô hình *morsel-driven* cho cả vector hoá lẫn biên dịch. [K1]

---

## 7. Những vấn đề hóc búa

### 7.1 `work_mem` nhân lên theo số node, số worker và số kết nối

**Hiện tượng.** Đặt `work_mem = 256MB` để hết sort ra đĩa; vài tuần sau máy bị OOM killer.

**Cơ chế.** Giới hạn là cho mỗi thao tác sort hoặc hash, trong mỗi tiến trình. Một truy vấn có 4 node hash, chạy với 2 worker và leader, có thể dùng tới 4 × 3 × 256 MB × 2 (hệ số hash) ≈ 6 GB; nhân tiếp với số phiên chạy đồng thời. Tài liệu nói thẳng tổng bộ nhớ có thể gấp nhiều lần `work_mem`. [E1]

**Giới hạn của hệ thống.** PostgreSQL không có ngân sách bộ nhớ cho cả truy vấn hay cả instance. `temp_file_limit` chỉ chặn dung lượng file tạm của một tiến trình (mặc định không giới hạn). [E1]

**Đo.** `EXPLAIN (ANALYZE)` in `Memory Usage`, `Batches`, `Disk` cho từng node; `log_temp_files` ghi lại file tạm; `pg_stat_database.temp_bytes`.

**Xử lý.** Giữ `work_mem` toàn cục thấp; nâng theo phiên hoặc theo role cho đúng các truy vấn cần (`SET LOCAL work_mem` trong transaction báo cáo); giới hạn số kết nối bằng pooler.

### 7.2 Hash join gặp khoá lệch: chia batch không giúp gì

**Hiện tượng.** `Batches` tăng lên hàng nghìn, file tạm phình, hoặc bộ nhớ vượt xa giới hạn dù đã chia batch.

**Cơ chế.** Chia batch dựa trên giá trị băm của khoá. Mọi hàng có **cùng khoá** có cùng giá trị băm, nên luôn rơi vào cùng một batch; tăng số batch gấp đôi không tách được chúng. Nếu một giá trị khoá chiếm 30% phía build, có một batch không bao giờ nhỏ hơn 30% phía build. PostgreSQL có tối ưu riêng cho các giá trị phổ biến nhất của phía probe (skew hash table); còn khi một lần nhân đôi số batch đẩy đi toàn bộ hoặc không đẩy được tuple nào, nó tắt việc chia tiếp và chấp nhận vượt giới hạn. [NH]

**Phát hiện.** Dữ liệu trong lab có sẵn độ lệch này: khách số 1 chiếm 30% bảng `orders`. Khi tôi join `orders` với chính nó theo `customer_id`, kết quả là 90 triệu hàng từ 1 000 hàng đầu vào; truy vấn chạy 29 giây. Dấu hiệu cần tìm: số hàng đầu ra của node join lớn hơn nhiều bậc so với cả hai đầu vào.

**Xử lý.** Tách riêng giá trị lệch (xử lý khoá "khổng lồ" bằng một truy vấn khác); lọc hoặc gom nhóm **trước** khi join; kiểm tra lại xem join theo khoá đó có đúng ý không, vì join nhiều-nhiều trên khoá lệch thường là lỗi logic.

### 7.3 Nhiều bộ nhớ hơn không chắc nhanh hơn

**Hiện tượng (đo trong lab, 2 lần mỗi cấu hình, máy 2 vCPU dùng chung nên nhiễu lớn).**

| Thao tác | Tràn ra đĩa (`work_mem` 4MB) | Trọn trong RAM |
|---|---|---|
| Sort 4 triệu hàng | external merge: 1.4 s; 1.6 s | quicksort 255 MB: 1.7 s; 2.8 s |
| Hash aggregate 2 triệu nhóm | 33 batch: 1.9 s | 1 batch 229 MB: 3.1 s |
| Hash join 2M × 4M (3 lần) | 16 batch: 1.3–2.0 s | 1 batch 87 MB: 1.0–2.8 s |

Với sort và hash aggregate, bản tràn đĩa **không chậm hơn**, thậm chí nhanh hơn. Với hash join, kết quả lẫn trong nhiễu.

**Giải thích (suy luận, chưa đo bằng bộ đếm phần cứng).** "Đĩa" ở đây là file tạm nằm trong page cache của hệ điều hành, nên không có I/O vật lý. Trong khi đó một hash table 229 MB hay một mảng sort 255 MB lớn hơn nhiều so với cache CPU: mỗi lần chạm là một cache miss. Chia nhỏ thành batch hoặc run vừa cache biến truy cập ngẫu nhiên thành truy cập tuần tự. Đây cũng là lý do các engine phân tích chủ động phân hoạch dữ liệu trước khi băm; ClickHouse có biến thể hash table hai tầng gồm 256 bảng con. [C1]

**Bài học.** Đừng tăng `work_mem` chỉ để xoá dòng `Disk:` khỏi `EXPLAIN`. Đo thời gian thật, trên máy thật, với đĩa thật.

### 7.4 JIT làm truy vấn chậm đi

**Hiện tượng.** Truy vấn tổng hợp trên 4 triệu hàng với biểu thức số học:

```
jit = off                         : Execution Time:  819 ms
jit = on, ép mọi ngưỡng về 0      : Execution Time: 1251 ms
   JIT: Functions: 5  Options: Inlining true, Optimization true, Expressions true, Deforming true
   Timing: Generation 3.2 ms, Inlining 150.2 ms, Optimization 107.6 ms, Emission 78.3 ms, Total 339.3 ms
```

Thời gian biên dịch 339 ms; phần còn lại (khoảng 911 ms) vẫn không nhanh hơn bản không JIT.

**Cơ chế.** Biên dịch là chi phí cố định trả trước cho mỗi lần chạy; mã sinh ra không được cache giữa các lần chạy. [JR] JIT chỉ tăng tốc biểu thức và tuple deforming [E2], nên truy vấn mà thời gian nằm ở quét trang và điều khiển giữa các node không hưởng lợi nhiều. Quyết định bật JIT dựa vào cost ước lượng [P3]: ước lượng cao giả tạo (ví dụ do sai số cardinality) làm một truy vấn ngắn phải trả vài trăm mili-giây biên dịch.

**Phát hiện.** Khối `JIT:` cuối `EXPLAIN ANALYZE`; so `Timing … Total` với `Execution Time`. Trong lab L1-07, một truy vấn có `Functions: 47`.

**Xử lý.** Với tải OLTP: tắt `jit` hoặc nâng `jit_above_cost`. Với truy vấn phân tích dài chạy lặp lại: đo cả hai chế độ rồi quyết định theo từng role.

### 7.5 Song song không tuyến tính

**Cơ chế.** Ba giới hạn chồng lên nhau: (1) phần tuần tự của plan (mọi thứ phía trên `Gather`) không được chia; (2) leader vừa làm việc vừa gom, và khi lượng hàng trả về lớn thì nó trở thành nút cổ chai [E3]; (3) worker được xin lúc chạy, nên dưới tải cao plan được lập cho 2 worker có thể chạy với 0 worker, tức là một plan vốn chỉ tốt khi có song song lại chạy tuần tự. [E3]

**Phát hiện.** So `Workers Planned` với `Workers Launched`. Nhìn số hàng đi qua `Gather`: nếu là hàng triệu, plan song song đang chuyển việc sang leader.

**Xử lý.** Nâng `max_worker_processes` và `max_parallel_workers` cho khớp số core, hoặc hạ `max_parallel_workers_per_gather` nếu thường xuyên không xin đủ. [E3] Nhớ rằng mỗi worker có `work_mem` riêng (7.1).

### 7.6 Nested loop: nhanh nhất và nguy hiểm nhất

Nested loop có chi phí khởi động gần bằng không và không cần bộ nhớ, nên là lựa chọn đúng khi phía ngoài nhỏ. Nhưng chi phí của nó tỉ lệ với số hàng phía ngoài, và số đó là **ước lượng**. Trong lab L1-07, generic plan ước lượng 41 hàng phía ngoài và gặp 600 000; cùng một plan cho thời gian chạy khác nhau hàng nghìn lần tuỳ tham số. Hash join và merge join có chi phí khởi động cao hơn nhưng **suy giảm êm** khi ước lượng sai. Đó là lý do có nghiên cứu đề xuất tránh nested loop không có index trừ khi chắc chắn (xem [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]] mục 5).

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-23, PostgreSQL 16.16, Ubuntu 24.04, 2 vCPU, cấu hình mặc định trừ các `SET` ghi trong từng bước. Dữ liệu là ba bảng `customers`, `orders`, `items` của lab L1-07. Máy dùng chung nên thời gian dao động tới ±50% giữa các lần chạy; các dòng `Sort Method`, `Batches`, `Memory Usage`, `Disk` thì ổn định.

```sql
SET max_parallel_workers_per_gather = 0; SET jit = off;

-- Lab 1: ba thuật toán join trên cùng truy vấn
EXPLAIN (ANALYZE, TIMING OFF) SELECT count(*) FROM orders o JOIN items i ON i.order_id = o.id;   -- hash
SET enable_hashjoin = off;
EXPLAIN (ANALYZE, TIMING OFF) SELECT count(*) FROM orders o JOIN items i ON i.order_id = o.id;   -- merge
SET enable_mergejoin = off;
EXPLAIN (ANALYZE, TIMING OFF) SELECT count(*) FROM orders o JOIN items i ON i.order_id = o.id
  WHERE o.id <= 200000;                                                                          -- nested loop
RESET enable_hashjoin; RESET enable_mergejoin;

-- Lab 2: batch của hash join theo work_mem (64kB, 4MB, 256MB): đọc dòng "Buckets … Batches … Memory Usage"
-- Lab 3: sort
SET work_mem = '4MB';  EXPLAIN (ANALYZE, TIMING OFF) SELECT * FROM items ORDER BY sku, id;
SET work_mem = '1GB';  EXPLAIN (ANALYZE, TIMING OFF) SELECT * FROM items ORDER BY sku, id;
SET work_mem = '4MB';  EXPLAIN (ANALYZE, TIMING OFF) SELECT * FROM items ORDER BY sku, id LIMIT 10;

-- Lab 4: hash aggregate tràn đĩa
SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off;
EXPLAIN (ANALYZE, TIMING OFF) SELECT order_id, count(*) FROM items GROUP BY order_id;
SET enable_hashagg = off;
EXPLAIN (ANALYZE, TIMING OFF) SELECT order_id, count(*) FROM items GROUP BY order_id;

-- Lab 5: JIT
SET jit = on; SET jit_above_cost = 0; SET jit_inline_above_cost = 0; SET jit_optimize_above_cost = 0;
EXPLAIN (ANALYZE) SELECT sum(sku*2 + id%7), count(*) FILTER (WHERE sku%3 = 1) FROM items WHERE order_id%5 <> 0;
```

Các tham số `enable_*` chỉ dùng để học và chẩn đoán; chúng không cấm hẳn một loại node. Đến PostgreSQL 17, node bị tắt bị cộng một cost phạt rất lớn (`disable_cost` = 1e10, áp cho bản 16.16 của lab); từ PostgreSQL 18, planner đếm số node bị tắt (`disabled_nodes`) và ưu tiên đường có ít node bị tắt hơn thay vì cộng cost. [CS]

---

## 9. Hiểu lầm thường gặp

> [!question]- "Hash join luôn nhanh hơn nested loop"
> Với phía ngoài vài hàng và phía trong có index, nested loop nhanh hơn nhiều vì không phải đọc và băm toàn bộ phía trong. Hash join thắng khi cả hai phía lớn.

> [!question]- "Thấy `Disk:` trong EXPLAIN là truy vấn có vấn đề"
> Không nhất thiết. Mục 7.3 đo được trường hợp tràn đĩa không chậm hơn. Vấn đề là khi file tạm lớn gặp đĩa chậm hoặc tranh chấp I/O.

> [!question]- "`work_mem` là bộ nhớ tối đa của một truy vấn"
> Là giới hạn cơ sở của **một thao tác trong một tiến trình**; thao tác hash được nhân `hash_mem_multiplier`. [E1]

> [!question]- "Bật JIT là có engine biên dịch như HyPer"
> JIT của PostgreSQL biên dịch biểu thức và tuple deforming bên trong mô hình iterator [E2]; nó không gộp pipeline.

> [!question]- "Engine cột nhanh chỉ vì lưu theo cột"
> Bố cục cột giảm I/O, nhưng một nửa lợi ích đến từ mô hình thực thi: xử lý theo lô trên mảng thuần kiểu, không diễn dịch từng hàng. [K1][C1]

> [!question]- "2 worker thì nhanh gấp 3"
> Chỉ khi phần song song chiếm gần hết công việc và dữ liệu được rút gọn trước `Gather`. Leader còn phải gom kết quả. [E3]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao `LIMIT 10` không giúp gì khi plan có node Sort đầy đủ hoặc HashAggregate bên dưới?
> Đó là các toán tử chặn: chúng phải tiêu thụ toàn bộ đầu vào trước khi trả hàng đầu tiên. `LIMIT` chỉ dừng sớm được các toán tử dạng dòng chảy. Ngoại lệ là top-N heapsort: vẫn đọc hết đầu vào nhưng chỉ giữ n hàng.

> [!question]- Câu 2. Hash join báo `Batches: 16`. Dữ liệu của mỗi phía được đọc/ghi tổng cộng mấy lần?
> Mỗi hàng không thuộc batch đầu được ghi ra file tạm một lần và đọc lại một lần, cho cả phía build lẫn phía probe. Nếu số batch phải tăng giữa chừng, một phần dữ liệu bị chia lại lần nữa.

> [!question]- Câu 3. Truy vấn có 3 hash join và 1 sort, chạy với 2 worker, `work_mem = 64MB`, `hash_mem_multiplier = 2`. Trần bộ nhớ lý thuyết?
> Mỗi tiến trình: 3 × 128 MB + 64 MB = 448 MB. Ba tiến trình (leader + 2 worker): khoảng 1.3 GB, nếu cả bốn node đều nằm dưới Gather.

> [!question]- Câu 4. Khi nào sort aggregate tốt hơn hash aggregate?
> Khi đầu vào đã có thứ tự theo khoá nhóm (từ index hoặc từ bước trước), khi số nhóm rất lớn so với bộ nhớ, hoặc khi kết quả cần được sắp theo khoá nhóm.

> [!question]- Câu 5. Vì sao vector hoá chịu cache miss tốt hơn mã biên dịch từng tuple?
> Vòng lặp primitive đơn giản xử lý cả lô cùng một thao tác (ví dụ dò hash cho 1000 khoá), nên CPU phát được nhiều truy cập bộ nhớ độc lập chồng lên nhau. Vòng lặp gộp xử lý trọn một tuple rồi mới sang tuple kế, các truy cập phụ thuộc nhau hơn. [K1]

> [!question]- Câu 6. `Workers Planned: 4, Workers Launched: 0`. Truy vấn có lỗi không?
> Không lỗi; leader chạy toàn bộ phần song song một mình. Nhưng plan được chọn với giả định có 4 worker, nên có thể chậm hơn plan tuần tự tốt nhất. [E3]

---

## 11. Checklist thực hành

- [ ] Đọc được mỗi node trong `EXPLAIN ANALYZE` như một toán tử: nó chặn hay dòng chảy, giữ gì trong bộ nhớ.
- [ ] `work_mem` toàn cục thấp; truy vấn báo cáo nâng theo phiên; đã tính trần bộ nhớ = node × tiến trình × phiên.
- [ ] Biết truy vấn nào đang ghi file tạm (`log_temp_files`) và file tạm nằm trên đĩa nào.
- [ ] Với tải OLTP: đã kiểm xem JIT có bị kích hoạt ngoài ý muốn không.
- [ ] Với plan song song: `Workers Launched` bằng `Workers Planned` ở giờ cao điểm; số hàng qua `Gather` nhỏ.
- [ ] Mọi join có số hàng ra lớn hơn nhiều bậc so với đầu vào đều đã được xem lại về logic.
- [ ] Mọi kết luận về "nhanh hơn" đều từ đo lặp lại nhiều lần, không từ cost.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| `work_mem` 4MB cho mỗi thao tác; `hash_mem_multiplier` 2.0; áp riêng cho từng worker; tổng có thể gấp nhiều lần; `temp_file_limit`; `max_worker_processes` 8, `max_parallel_workers_per_gather` 2 | E1 |
| JIT tăng tốc biểu thức và tuple deforming, inline, tối ưu LLVM | E2 |
| Gather / Gather Merge, leader tham gia và gom, chạy với ít worker hơn kế hoạch | E3 |
| Ngưỡng `jit_above_cost` 100 000, inline/optimize 500 000; `parallel_tuple_cost` 0.1 | P3 |
| Mô tả ba chiến lược join của PostgreSQL | P5 |
| Điểm yếu của Volcano; vector hoá (primitive, selection vector, kích thước lô, dưới 1.5% diễn dịch); biên dịch (produce/consume, vòng lặp gộp); Q1 +74%, Q9 +32%; SIMD; 8–9 lần trên 10 core; thời gian biên dịch; kết luận chung | K1 |
| ClickHouse: chunk, granule 8 192, LLVM, lane và toán tử trao đổi, hơn 30 biến thể hash table, bảng hai tầng 256 bảng con, thuật toán ngoài khi vượt bộ nhớ | C1 |
| Mọi dòng `EXPLAIN`, thời gian, kích thước | Tôi chạy trên PostgreSQL 16.16 ngày 2026-12-23 |

### Danh mục nguồn

- **E1** — PostgreSQL docs, *Resource Consumption*: https://www.postgresql.org/docs/current/runtime-config-resource.html
- **E2** — PostgreSQL docs, *What Is JIT compilation?*: https://www.postgresql.org/docs/current/jit-reason.html
- **E3** — PostgreSQL docs, *How Parallel Query Works*: https://www.postgresql.org/docs/current/how-parallel-query-works.html
- **P3** — PostgreSQL docs, *Query Planning* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-query.html
- **P5** — PostgreSQL docs, *Planner/Optimizer*: https://www.postgresql.org/docs/current/planner-optimizer.html
- **K1** — Kersten, Leis, Kemper, Neumann, Pavlo, Boncz, *Everything You Always Wanted to Know About Compiled and Vectorized Queries But Were Afraid to Ask*, PVLDB 11(13), 2018: https://www.vldb.org/pvldb/vol11/p2209-kersten.pdf
- **C1** — ClickHouse docs, *Architecture overview* (bản web của bài VLDB 2024): https://clickhouse.com/docs/academic_overview
- **G1** — Graefe, *Volcano: An Extensible and Parallel Query Evaluation System*, IEEE TKDE 1994. https://15721.courses.cs.cmu.edu/spring2016/papers/graefe-ieee1994.pdf
- **N1** — Neumann, *Efficiently Compiling Efficient Query Plans for Modern Hardware*, PVLDB 4(9), 2011: https://faculty.cc.gatech.edu/~jarulraj/courses/4420-s19/papers/03-compilation/p539-neumann.pdf
- **NHJ** — PostgreSQL source `nodeHashjoin.c` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeHashjoin.c
- **NH** — `nodeHash.c` (cùng nhánh): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeHash.c
- **GR** — IPSJ Computer Museum, *GRACE Parallel Relational Database Machine*: https://museum.ipsj.or.jp/en/computer/other/0014.html
- **TS** — `tuplesort.c`: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/sort/tuplesort.c
- **R13** — PostgreSQL 13 release notes (mã nguồn SGML): https://raw.githubusercontent.com/postgres/postgres/REL_13_STABLE/doc/src/sgml/release-13.sgml
- **JR** — `src/backend/jit/README`: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/jit/README
- **CS** — `costsize.c` ở REL_16_STABLE và REL_18_STABLE: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/optimizer/path/costsize.c
- Trích theo tên, không mở: Boncz, Zukowski, Nes, *MonetDB/X100: Hyper-Pipelining Query Execution*, CIDR 2005; Leis et al., *Morsel-Driven Parallelism*, SIGMOD 2014.

> Lưu ý trung thực: (1) Các điểm trước đây đánh dấu ◇ đã được đối chiếu với bài báo, mã nguồn hoặc release notes (2026-12-24). (2) Thời gian trong lab đo trên máy ảo 2 vCPU dùng chung, mỗi cấu hình 1–3 lần; chỉ nên đọc như chiều hướng. Riêng mức tăng 3 lần của plan song song trên máy 2 vCPU cao hơn mức tôi kỳ vọng và có thể do nhiễu. (3) Giải thích ở 7.3 về cache CPU là suy luận; tôi không đo bằng `perf`. (4) Trang tài liệu DuckDB về vector tôi mở chỉ là trang chuyển hướng, nên bài không nêu con số kích thước vector của DuckDB. (5) Trong hình, "Oracle (row mode)" và "Umbra" là kiến thức nền.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12 Thuật toán điều khiển đồng thời: 2PL, T/O, OCC, MVCC và SSI]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan|L1-14 Giao dịch phân tán]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07 Xử lý truy vấn và optimizer]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
