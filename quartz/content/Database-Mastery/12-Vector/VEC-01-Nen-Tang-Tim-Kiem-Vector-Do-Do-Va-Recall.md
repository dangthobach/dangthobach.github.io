---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, vector-database, embedding, similarity-search, ann, recall, cosine, curse-of-dimensionality, learning]
aliases: [Vector search nền tảng, Embedding và độ đo, Recall@k, Lời nguyền số chiều, ANN vs exact search]
---

# VEC-01 — Nền tảng tìm kiếm vector: embedding, độ đo, lời nguyền số chiều và recall

> **Bài này dành cho ai?** Bạn đã viết `ORDER BY embedding <=> $1 LIMIT 10` hoặc gọi API search của một vector database, nhưng chưa trả lời chắc được: vì sao kết quả là "gần đúng", gần đúng tới mức nào, và ai chịu trách nhiệm đo điều đó.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Vector (xem vị trí của họ này ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài nền; VEC-02 đi vào thuật toán index, VEC-03 so pgvector với engine chuyên dụng, VEC-04 bàn các bài toán vận hành.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. L2, cosine và inner product khác nhau ở đâu, và vì sao sau khi chuẩn hoá chúng cho **cùng một top-k**?
> 2. Vì sao B-tree, GiST hay KD-tree không giúp được gì với vector 768 chiều?
> 3. "Lời nguyền số chiều" nói mọi điểm cách đều nhau. Vậy tại sao tìm kiếm vector vẫn hoạt động?
> 4. Recall@10 = 0,97 nghĩa chính xác là gì, và nó che giấu điều gì?
> 5. Quét chính xác (brute force) chậm tới đâu, và khi nào nó vẫn là lựa chọn đúng?
> 6. Bốn đại lượng nào luôn đổi chác cho nhau khi chỉnh một index vector?

> [!summary] TL;DR (7 dòng)
> 1. Embedding là một mảng `float32` dài `d`; **4·d byte mỗi vector** trước khi tính index. Một triệu vector 1536 chiều là 6,1 GB dữ liệu thô.
> 2. Ba độ đo phổ biến liên hệ bằng một đẳng thức: `‖a−b‖² = ‖a‖² + ‖b‖² − 2⟨a,b⟩`. Khi mọi vector có độ dài 1, L2, cosine và inner product **xếp hạng giống hệt nhau**.
> 3. Trên vector **chưa** chuẩn hoá, inner product thiên vị vector dài; trong lab của tôi top-10 theo L2 và theo inner product không trùng phần tử nào.
> 4. Ở số chiều cao, khoảng cách tới điểm gần nhất tiến sát khoảng cách trung bình, nên mọi cấu trúc chia không gian mất khả năng cắt tỉa. Tìm kiếm vector sống được nhờ dữ liệu thật có **số chiều nội tại thấp**.
> 5. Tìm chính xác là `O(N·d)` mỗi truy vấn. Index ANN (approximate nearest neighbor) đổi một phần độ đúng lấy tốc độ.
> 6. **Recall@k** = tỉ lệ phần tử của top-k chính xác mà index trả về. Phải đo bằng cách so với quét chính xác, trên truy vấn thật, và nhìn cả **phân bố theo truy vấn** chứ không chỉ trung bình.
> 7. Chỉnh index là đi trên mặt đánh đổi **recall – latency – memory – build time**; không tham số nào cải thiện cả bốn.

---

## 0. Ẩn dụ: thư viện xếp sách theo ý nghĩa

Một thư viện thông thường xếp sách theo mã số: muốn tìm cuốn có mã `QA76.9` thì đi thẳng tới kệ (đó là B-tree). Bây giờ hình dung một thư viện xếp sách theo **ý nghĩa**: mỗi cuốn được đặt ở một toạ độ trong một căn phòng khổng lồ, hai cuốn nói về cùng chủ đề nằm gần nhau. Câu hỏi của bạn cũng được đổi thành một toạ độ, và "tìm kiếm" là đi tới toạ độ đó rồi nhặt những cuốn nằm quanh.

| Trong thư viện | Trong tìm kiếm vector |
|---|---|
| Toạ độ của một cuốn sách | Embedding: vector `d` chiều |
| Người quyết định đặt sách ở đâu | Model embedding (không phải database) |
| "Gần" đo bằng thước nào | Độ đo: L2, cosine, inner product |
| Đo khoảng cách tới **mọi** cuốn rồi chọn | Tìm chính xác, `O(N·d)` |
| Đi theo biển chỉ dẫn, chấp nhận có thể sót vài cuốn | Index ANN |
| Tỉ lệ cuốn đúng mà bạn nhặt được | Recall@k |

Điểm mấu chốt của ẩn dụ: **database không biết gì về ý nghĩa.** Nó chỉ trả lời câu hỏi hình học "những điểm nào gần điểm này nhất". Nếu model đặt sai chỗ, một index hoàn hảo vẫn trả kết quả vô dụng.

---

## 1. Bối cảnh phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **pgvector 1.0.0** phát hành 2026-12-08, là bản lớn đầu tiên sau chuỗi 0.8.x (0.8.7 ngày 2026-10-01). [P2]
> - **Qdrant**: trang changelog liệt kê bản mới nhất là v1.20.3 (2026-12-01). [Q1] Một số trang tài liệu của Qdrant đã gắn nhãn tính năng cho "v1.21.0", tức tài liệu đi trước bản phát hành mà changelog hiển thị.
> - **Milvus 3.0.8** phát hành 2026-12-16. [M1]
> - Thư viện dùng cho lab trong bài: **Faiss 1.16.1**, **hnswlib 0.8.0**, NumPy 2.5.3, Python 3.13.
> - Nội dung bài này (hình học, độ đo, recall) không phụ thuộc phiên bản; phiên bản chỉ ảnh hưởng tới cú pháp và mặc định được nhắc ở vài chỗ.

---

## 2. Embedding nhìn từ phía database

### 2.1 Chỉ là một mảng số thực

Với database, một embedding là mảng `d` số `float32`. Mọi thứ còn lại (nó đến từ văn bản, ảnh hay âm thanh; model nào sinh ra) nằm ngoài tầm nhìn của engine.

| Số chiều `d` | Byte mỗi vector (`4·d`) | 1 triệu vector | 100 triệu vector |
|---|---|---|---|
| 384 | 1 536 | 1,5 GB | 154 GB |
| 768 | 3 072 | 3,1 GB | 307 GB |
| 1 536 | 6 144 | 6,1 GB | 614 GB |
| 3 072 | 12 288 | 12,3 GB | 1,2 TB |

pgvector lưu kiểu `vector` đúng theo công thức này cộng 8 byte header: `4 * dimensions + 8` byte. [P1] Hệ quả đầu tiên cho người làm PostgreSQL: một vector 1536 chiều (6 152 byte) vượt ngưỡng TOAST khoảng 2 kB nên mặc định bị đẩy ra bảng TOAST ◇; README của pgvector khuyên dùng `STORAGE PLAIN` nếu muốn giữ vector trong dòng. [P1]

### 2.2 Ba tính chất quyết định mọi thứ phía sau

1. **Không gian do model định nghĩa.** Hai vector chỉ so được với nhau khi cùng một model (và cùng phiên bản) sinh ra. Đổi model là đổi hệ toạ độ: toàn bộ index cũ vô nghĩa. Đây là gốc của bài toán reindex ở VEC-04.
2. **Độ đo cũng do model quyết định.** Model được huấn luyện để tối ưu một hàm tương đồng cụ thể. Dùng độ đo khác với lúc huấn luyện vẫn chạy, không báo lỗi, chỉ trả kết quả kém hơn một cách âm thầm.
3. **Không có thứ tự toàn phần.** Số nguyên xếp được trên một đường thẳng nên B-tree hoạt động. Vector `d` chiều không có thứ tự nào bảo toàn "gần nhau" ◇. Mọi index vector vì thế phải là một cấu trúc khác hẳn: đồ thị, cụm, hoặc mã nén (VEC-02).

---

## 3. Ba độ đo và quan hệ giữa chúng

![[Database-Mastery/assets/dbm-vec-01-do-do-va-chuan-hoa.svg]]

### 3.1 Định nghĩa

Với `a, b ∈ ℝᵈ`:

| Độ đo | Công thức | Hướng | Nhạy với độ dài? |
|---|---|---|---|
| Khoảng cách Euclid (L2) | `‖a−b‖ = √Σ(aᵢ−bᵢ)²` | nhỏ = giống | Có |
| Inner product (IP) | `⟨a,b⟩ = Σ aᵢbᵢ = ‖a‖‖b‖cos θ` | lớn = giống | Có, rất mạnh |
| Cosine similarity | `cos θ = ⟨a,b⟩ / (‖a‖‖b‖)` | lớn = giống | Không |

Ba chi tiết cài đặt đáng biết:

- Engine thường bỏ phép khai căn của L2 vì nó không đổi thứ hạng. Tài liệu Milvus nói rõ giá trị trả về cho metric L2 là giá trị **trước khi** khai căn. [M2] So ngưỡng khoảng cách giữa hai hệ thống mà quên điều này là sai gấp bậc hai.
- PostgreSQL chỉ quét index theo thứ tự **tăng dần** của toán tử khoảng cách, nên pgvector định nghĩa `<#>` là inner product **âm**, và `<=>` là cosine *distance* (tức `1 − cos θ`). Viết `ORDER BY 1 - (embedding <=> q) DESC` là tự tay vô hiệu hoá index. [P1]
- Danh sách toán tử của pgvector: `<->` L2, `<#>` inner product âm, `<=>` cosine, `<+>` L1, `<~>` Hamming và `<%>` Jaccard cho vector bit. [P1]

### 3.2 Một đẳng thức nối cả ba

Khai triển bình phương khoảng cách:

```
‖a − b‖² = ‖a‖² + ‖b‖² − 2⟨a,b⟩
```

Nếu mọi vector đã được chuẩn hoá về độ dài 1 (`‖a‖ = ‖b‖ = 1`):

```
⟨a,b⟩   = cos θ
‖a − b‖² = 2 − 2·cos θ
```

`2 − 2x` là hàm giảm đơn điệu theo `x`. Vậy **xếp theo L2 tăng dần, theo cosine giảm dần hay theo inner product giảm dần đều cho đúng một thứ tự**. Ba độ đo chỉ còn khác nhau ở chi phí tính: inner product rẻ nhất vì không trừ, không chia. Cả README của pgvector lẫn tài liệu Milvus đều nêu cùng kết luận: với vector đã chuẩn hoá, dùng inner product. [P1][M2]

### 3.3 Khi chưa chuẩn hoá: ba câu trả lời khác nhau

Tôi sinh 20 000 vector Gauss 64 chiều rồi nhân mỗi vector với một hệ số ngẫu nhiên trong `[0,5; 3,0]` để độ dài khác nhau, và so top-10 của 200 truy vấn:

| Cặp độ đo | Phần trùng nhau của top-10, vector thô | Sau khi chuẩn hoá |
|---|---|---|
| L2 và cosine | 13,6 % | 100 % |
| Inner product và cosine | 24,0 % | 100 % |
| L2 và inner product | **0,0 %** | 100 % |

Hai quan sát từ cùng lần chạy:

- Sai số lớn nhất giữa `‖a−b‖²` và `2 − 2cos θ` trên vector đã chuẩn hoá là `4,8 × 10⁻⁷`, tức đúng tới giới hạn của `float32`.
- Vector đứng đầu theo inner product có độ dài trung bình **24,1**, trong khi độ dài trung bình của cả tập là 14,0. Inner product kéo các vector dài lên đầu bất kể hướng.

Điểm thứ hai có tên gọi riêng: tìm theo inner product trên vector không chuẩn hoá là bài toán **MIPS** (maximum inner product search). Nó **không** phải tìm láng giềng gần nhất theo nghĩa hình học: một vector không nhất thiết là "láng giềng gần nhất" của chính nó (vector dài hơn cùng hướng cho tích lớn hơn), và bất đẳng thức tam giác không áp dụng ◇. Các index dựa trên đồ thị vẫn chạy được với MIPS nhưng chất lượng đồ thị kém đi; đây là lý do các model nhúng hiện nay hầu hết xuất vector đã chuẩn hoá ◇.

> [!tip] Quy tắc chọn độ đo
> 1. Đọc tài liệu của model: nó được huấn luyện với cosine, dot product hay L2?
> 2. Nếu là cosine hoặc model đã xuất vector độ dài 1: **chuẩn hoá một lần khi ghi**, rồi dùng inner product.
> 3. Chỉ dùng inner product trên vector thô khi độ dài mang nghĩa (ví dụ mô hình gợi ý mã hoá độ phổ biến vào độ dài) và bạn hiểu đó là MIPS.
> 4. Tự kiểm: `SELECT avg(vector_norm(embedding)), stddev(vector_norm(embedding)) FROM items;` phải cho trung bình 1 và độ lệch gần 0 nếu bạn tin rằng dữ liệu đã chuẩn hoá.

---

## 4. Lời nguyền số chiều

![[Database-Mastery/assets/dbm-vec-01-loi-nguyen-so-chieu.svg]]

### 4.1 Hiện tượng: khoảng cách co cụm

Lấy `N` điểm ngẫu nhiên đều trong khối `[0,1]ᵈ` và một điểm truy vấn. Khi `d` tăng, khoảng cách từ truy vấn tới **mọi** điểm tập trung quanh một giá trị: điểm gần nhất và điểm xa nhất gần như cách bằng nhau. Kết quả kinh điển của Beyer và cộng sự (1999) phát biểu điều này dưới dạng một định lý về tỉ số khoảng cách xa nhất trên gần nhất tiến về 1 trong những điều kiện khá rộng. [B1]

Số đo của tôi (10 000 điểm, 100 truy vấn):

| `d` | d(gần nhất) ÷ d(trung bình) | (d_max − d_min) ÷ d_min | Độ lệch chuẩn ÷ trung bình |
|---|---|---|---|
| 2 | 0,010 | 315,8 | 0,444 |
| 8 | 0,239 | 6,09 | 0,203 |
| 32 | 0,610 | 1,21 | 0,098 |
| 128 | 0,804 | 0,466 | 0,049 |
| 512 | 0,907 | 0,204 | 0,024 |
| 2048 | 0,953 | 0,098 | 0,012 |

Ở 2 chiều, điểm gần nhất gần hơn trung bình 100 lần. Ở 2048 chiều, nó chỉ gần hơn 5 %.

### 4.2 Vì sao điều đó giết các index dạng cây

KD-tree, R-tree, và các cây chia không gian nói chung tăng tốc bằng **cắt tỉa**: nếu biết cả một nhánh nằm xa hơn ứng viên tốt nhất hiện có thì bỏ qua nhánh đó. Lập luận cắt tỉa cần một khoảng hở rõ rệt giữa "gần" và "xa". Khi tỉ số ở cột hai tiến về 1, ranh giới của hầu hết các nhánh đều cắt qua quả cầu bán kính d_min quanh truy vấn, nên thuật toán phải thăm gần hết cây và trở nên chậm hơn cả quét tuần tự. Với PostgreSQL, đây là lý do không có opclass GiST hay SP-GiST nào dùng được cho embedding hàng trăm chiều, và pgvector phải cài hai access method riêng (HNSW và IVFFlat). [P1]

### 4.3 Vì sao tìm kiếm vector vẫn hoạt động

Bảng trên dùng dữ liệu **rải đều**, trường hợp xấu nhất. Embedding thật thì không rải đều: các toạ độ tương quan mạnh với nhau và dữ liệu nằm gần một đa tạp có **số chiều nội tại** (intrinsic dimension) thấp hơn nhiều so với `d`.

Cột xanh trong hình là một tập 128 chiều tôi sinh bằng cách lấy điểm trong không gian ẩn 24 chiều (hỗn hợp 200 cụm) rồi ánh xạ phi tuyến lên 128 chiều. Tỉ số của nó là **0,38**, tương phản tốt hơn cả dữ liệu rải đều 32 chiều (0,61), dù số cột gấp bốn. Trang hướng dẫn tham số của hnswlib dùng đúng khái niệm này khi khuyên chọn `M`: giá trị lớn cho dữ liệu có số chiều nội tại cao, nhỏ cho số chiều nội tại thấp. [H1]

> [!warning] Hệ quả thực hành
> Độ khó của một tập dữ liệu với ANN **không đọc được từ số chiều `d`**. Hai tập cùng 768 chiều có thể cần `ef_search` khác nhau cả chục lần để đạt cùng recall. Vì vậy mọi con số "tham số tốt nhất" trên mạng chỉ là điểm xuất phát; phải đo trên dữ liệu của chính bạn (mục 6).

---

## 5. Tìm chính xác và tìm gần đúng

### 5.1 Chi phí của quét chính xác

Quét chính xác tính khoảng cách từ truy vấn tới mọi vector: `N·d` phép nhân-cộng, không có cách nào ít hơn nếu muốn bảo đảm đúng. Số đo của tôi với Faiss `IndexFlatL2`, 128 chiều, một luồng:

| `N` | ms mỗi truy vấn |
|---|---|
| 50 000 | 0,37 |
| 100 000 | 0,63 |
| 200 000 | 1,35 |

Tăng tuyến tính đúng như lý thuyết. Ngoại suy thô từ dòng cuối (khoảng 19 tỉ phép nhân-cộng mỗi giây trên một lõi của máy này): 10 triệu vector 1536 chiều cần cỡ **0,8 giây mỗi truy vấn mỗi lõi**. Đó là ước lượng, không phải số đo, nhưng bậc độ lớn đủ để thấy vì sao cần index.

### 5.2 Khi nào quét chính xác vẫn là câu trả lời đúng

- **Tập nhỏ.** Vài chục nghìn vector quét xong trong dưới một mili-giây; index không đáng công bảo trì.
- **Bộ lọc mạnh.** Nếu `WHERE tenant_id = 42` chỉ còn 5 000 dòng thì lọc bằng B-tree rồi quét chính xác vừa nhanh vừa đúng tuyệt đối. README của pgvector đề xuất đúng hướng này cho điều kiện khớp ít dòng. [P1]
- **Sinh ground truth** để đo recall (mục 6).
- **Ít truy vấn.** Hướng dẫn chọn index của Faiss nêu rằng nếu chỉ chạy vài nghìn truy vấn thì thời gian dựng index không kịp hoàn vốn, và chỉ index Flat mới bảo đảm kết quả chính xác. [F1]

Mặc định của pgvector cũng là tìm chính xác: không có index thì truy vấn là sequential scan với recall hoàn hảo. Chỉ khi bạn tạo index HNSW hoặc IVFFlat thì kết quả mới trở thành gần đúng, và README cảnh báo thẳng rằng khác với index thông thường, thêm index loại này **làm thay đổi kết quả truy vấn**. [P1]

### 5.3 ANN đổi cái gì lấy cái gì

Index ANN không tìm ra đáp án bằng cách khác thông minh hơn; nó **chỉ xem một phần nhỏ dữ liệu** và hi vọng đáp án nằm trong phần đó. Trong lab ở VEC-02, HNSW trên 200 000 vector chỉ tính khoảng 520 khoảng cách mỗi truy vấn, tức 0,26 % tập dữ liệu, mà vẫn đạt recall trên 0,99. Cái giá: không có bảo đảm nào cho từng truy vấn riêng lẻ.

---

## 6. Recall@k: định nghĩa và cách đo

![[Database-Mastery/assets/dbm-vec-01-recall-latency.svg]]

### 6.1 Định nghĩa

Với một truy vấn `q`, gọi `Tₖ(q)` là tập `k` láng giềng gần nhất **thật** (từ quét chính xác) và `Aₖ(q)` là tập `k` kết quả index trả về:

```
recall@k(q) = |Tₖ(q) ∩ Aₖ(q)| / k
recall@k    = trung bình của recall@k(q) trên tập truy vấn
```

Ba điều cần hiểu đúng:

- Recall **không xét thứ tự** bên trong top-k. Trả đúng 10 phần tử nhưng đảo lộn vị trí vẫn là 1,0.
- Recall đo index so với **quét chính xác trên cùng embedding**, không đo embedding có tốt hay không. Recall 1,0 nghĩa là "index không làm mất gì", không phải "kết quả hữu ích".
- Một số bài báo dùng biến thể khác, ví dụ "1-recall@1" trong bài DiskANN: xác suất láng giềng số một thật xuất hiện ở vị trí đầu. [D1] Khi đọc benchmark phải xem họ dùng định nghĩa nào.

### 6.2 Quy trình đo

1. Lấy mẫu truy vấn **thật** từ log (vài trăm tới vài nghìn). Truy vấn tự sinh từ chính dữ liệu thường dễ hơn truy vấn của người dùng.
2. Với mỗi truy vấn, chạy quét chính xác để có `Tₖ`. Trong pgvector, README chỉ cách làm ngay trong một transaction: `SET LOCAL enable_indexscan = off` rồi chạy lại đúng câu truy vấn. [P1]
3. Chạy cùng truy vấn qua index, lấy `Aₖ`, tính phần giao.
4. Báo cáo **trung bình và phân vị thấp** (p5, min), kèm độ trễ p50/p99 ở cùng cấu hình.
5. Lặp lại khi dữ liệu tăng đáng kể, sau khi đổi tham số, và sau khi đổi model.

ann-benchmarks, bộ benchmark công khai phổ biến nhất, làm đúng như vậy: mỗi tập dữ liệu kèm sẵn top-100 láng giềng thật, mỗi thuật toán được chạy qua nhiều cấu hình, và chỉ các điểm nằm trên biên recall–tốc độ mới được giữ lại. [A1]

### 6.3 Trung bình che giấu cái gì

Kết quả HNSW (`M = 16`, `ef_construction = 200`) trên 200 000 vector 128 chiều, 1 000 truy vấn:

| `ef` | recall@10 trung bình | Phân vị 5 % | Truy vấn tệ nhất | Tỉ lệ truy vấn đạt 10/10 | ms mỗi truy vấn |
|---|---|---|---|---|---|
| 10 | 0,898 | 0,7 | 0,3 | 39,3 % | 0,077 |
| 20 | 0,974 | 0,9 | 0,5 | 79,2 % | 0,120 |
| 40 | 0,996 | 1,0 | 0,7 | 96,7 % | 0,188 |
| 80 | 0,9996 | 1,0 | 0,9 | 99,6 % | 0,221 |
| 160 | 0,9999 | 1,0 | 0,9 | 99,9 % | 0,346 |
| 320 | 1,000 | 1,0 | 1,0 | 100 % | 0,679 |
| quét chính xác | 1,000 | | | 100 % | 1,354 |

Dòng `ef = 20` là dòng đáng nhìn nhất: trung bình 0,974 nghe rất ổn, nhưng **một trong năm truy vấn** thiếu ít nhất một kết quả, và có truy vấn chỉ đúng một nửa. Với ứng dụng mà "sót kết quả" là lỗi nghiệp vụ (tìm tài liệu trùng lặp, đối soát), con số cần theo dõi là cột thứ năm chứ không phải cột thứ hai.

Cũng từ lab: với `ef = 100` cố định, recall@1 = 1,000, recall@10 = 0,9996, recall@100 = 0,998. **`k` lớn hơn cần ngân sách tìm kiếm lớn hơn** để giữ cùng recall. Đổi `LIMIT 10` thành `LIMIT 100` mà giữ nguyên tham số là âm thầm hạ chất lượng.

---

## 7. Mặt đánh đổi bốn chiều

Mọi index ANN là một điểm trong không gian bốn chiều. Bảng dưới dùng số đo thật trên cùng tập 200 000 × 128 (chi tiết ở VEC-02):

| Cần cải thiện | Cần vặn (HNSW) | Cái giá | Số đo minh hoạ |
|---|---|---|---|
| Recall | Tăng `ef` lúc tìm | Độ trễ | `ef` 40 → 320: recall 0,996 → 1,000, độ trễ ×3,6 |
| Recall | Tăng `ef_construction` | Thời gian dựng | 40 → 400: recall (ở `ef`=40) 0,955 → 0,996; thời gian dựng 17 s → 65 s |
| Recall ở vùng cao | Tăng `M` | Bộ nhớ, thời gian dựng | `M` 16 → 32: phần đồ thị 149 → 276 byte mỗi vector; dựng 19 s → 42 s |
| Bộ nhớ | Giảm `M`, hoặc quantization | Recall | `M` = 8: 85 byte mỗi vector nhưng recall ở `ef`=40 còn 0,970 |
| Độ trễ | Giảm `ef` | Recall | xem dòng đầu, đọc ngược |

Cách đọc đường cong trong hình: nó **lồi và bão hoà**. Mười phần trăm recall đầu tiên gần như miễn phí; phần nghìn cuối cùng tốn nhiều hơn tất cả phần trước cộng lại. Mục tiêu "recall 100 %" với ANN vì thế thường là mục tiêu sai: nếu thật sự cần 100 %, hãy dùng quét chính xác trên một tập đã lọc nhỏ.

> [!note] Về độ tin cậy của các con số thời gian
> Máy lab là 2 vCPU dùng chung, tải nền dao động mạnh (cùng một kiểu dựng index có lần chậm gấp vài lần). Hãy tin **recall** và **số phép tính khoảng cách** hơn là mili-giây tuyệt đối; dùng thời gian để so sánh tương đối trong cùng một bảng.

---

## 8. Những vấn đề hóc búa

### 8.1 Recall trung bình đẹp, đuôi xấu

- **Hiện tượng.** Dashboard báo recall@10 = 0,97; người dùng vẫn phàn nàn "tài liệu đó rõ ràng có trong hệ thống mà tìm không ra".
- **Nguyên nhân ở mức cơ chế.** Một truy vấn ANN thất bại khi quá trình duyệt mắc ở một vùng của đồ thị (hoặc một cụm) không chứa láng giềng thật. Điều này không xảy ra đều: truy vấn nằm giữa hai cụm, ở vùng thưa, hoặc khác phân bố với dữ liệu đã index dễ thất bại hơn hẳn. Trung bình cộng dồn chín mươi mấy phần trăm truy vấn hoàn hảo với vài phần trăm truy vấn hỏng nặng.
- **Hệ thống xử lý tới đâu.** Tăng ngân sách tìm kiếm (`ef`, `nprobe`) thu hẹp đuôi nhưng không triệt tiêu: ở `ef = 160` trong bảng 6.3 vẫn còn truy vấn đạt 0,9. Không index ANN nào cho bảo đảm theo từng truy vấn.
- **Cách đo.** Lưu `recall@k(q)` theo từng truy vấn, báo cáo p5 và tỉ lệ truy vấn hoàn hảo. Gắn nhãn truy vấn theo nguồn (loại người dùng, ngôn ngữ, độ dài) để thấy nhóm nào chịu thiệt.
- **Xử lý thực tế.** Đặt SLO trên phân vị ("95 % truy vấn có recall@10 ≥ 0,9") thay vì trung bình. Với nghiệp vụ không chấp nhận sót, thiết kế đường đi chính xác: lọc trước bằng điều kiện có cấu trúc rồi quét chính xác.

### 8.2 Sai độ đo, không ai báo lỗi

- **Hiện tượng.** Kết quả "tạm được" nhưng kém bản demo của nhà cung cấp model; vài tài liệu dài xuất hiện ở đầu gần như mọi truy vấn.
- **Nguyên nhân.** Dùng inner product trên vector chưa chuẩn hoá (thiên vị vector dài, mục 3.3), hoặc dùng L2 khi model được huấn luyện cho cosine và độ dài vector dao động. Không có lỗi runtime vì cả ba độ đo đều định nghĩa được trên mọi vector.
- **Giới hạn của hệ thống.** Database không biết model. pgvector yêu cầu khai báo opclass theo độ đo khi tạo index (`vector_l2_ops`, `vector_ip_ops`, `vector_cosine_ops`) và mỗi độ đo cần một index riêng [P1]; truy vấn dùng toán tử khác opclass sẽ **không dùng index** mà rơi về sequential scan, đúng nhưng chậm.
- **Cách phát hiện.** Thống kê `‖x‖` của dữ liệu đã lưu; `EXPLAIN` để chắc truy vấn đi qua index; đếm tần suất mỗi id xuất hiện trong top-k của nhiều truy vấn (một id xuất hiện ở khắp nơi là dấu hiệu "hub").
- **Xử lý.** Chuẩn hoá ở đường ghi, kiểm bằng `CHECK` constraint nếu dùng PostgreSQL, và ghi độ đo vào cùng nơi với tên model.

### 8.3 Hubness: vài điểm là láng giềng của tất cả

- **Hiện tượng.** Ngay cả khi đã chuẩn hoá, một số ít vector xuất hiện trong top-k của số truy vấn nhiều bất thường.
- **Nguyên nhân.** Một hệ quả khác của số chiều cao: phân bố "số lần một điểm lọt vào top-k của điểm khác" trở nên lệch phải mạnh ◇. Các điểm gần tâm khối dữ liệu gần với mọi thứ hơn mức trung bình một chút, và ở số chiều cao "một chút" đủ để thắng.
- **Giới hạn.** Đây là tính chất của dữ liệu và độ đo, index không sửa được. Tìm chính xác cũng trả về hub.
- **Cách đo.** Histogram số lần xuất hiện trong top-k trên một mẫu truy vấn lớn.
- **Xử lý.** Trừ vector trung bình trước khi chuẩn hoá (centering) ◇, đa dạng hoá kết quả ở tầng ứng dụng, hoặc rerank bằng một model khác. Phải đo lại chất lượng sau mỗi can thiệp vì chúng đổi hình học.

### 8.4 Tập truy vấn không đại diện

- **Hiện tượng.** Recall đo trong phòng lab 0,99, ra production thấp hơn rõ rệt.
- **Nguyên nhân.** Ground truth được sinh từ truy vấn lấy mẫu **trong chính tập dữ liệu** (ví dụ dùng embedding của tài liệu làm truy vấn). Index đồ thị được dựng để các điểm dữ liệu tìm thấy nhau dễ dàng; truy vấn của người dùng là câu hỏi ngắn, nằm ở vùng khác của không gian so với đoạn văn dài, nên điểm vào và đường đi của chúng tệ hơn ◇.
- **Cách đo.** So recall trên hai tập: truy vấn nội phân bố và truy vấn thật từ log. Chênh lệch chính là mức lạc quan của phép đo cũ.
- **Xử lý.** Luôn giữ một tập truy vấn thật có phiên bản; làm mới định kỳ; chỉnh tham số theo tập đó.

### 8.5 Recall không phải chất lượng tìm kiếm

- **Hiện tượng.** Recall 0,999 nhưng người dùng vẫn không hài lòng; hoặc ngược lại, hạ recall xuống 0,95 mà chỉ số nghiệp vụ không đổi.
- **Nguyên nhân.** Có hai lớp sai số độc lập: (a) model đặt tài liệu liên quan xa truy vấn; (b) index bỏ sót láng giềng thật. Recall chỉ đo (b).
- **Cách đo.** Lớp (a) cần tập nhãn liên quan do người đánh giá và các độ đo của information retrieval (nDCG, MRR, recall theo nhãn). Đo riêng hai lớp để biết tiền nên đổ vào đâu.
- **Xử lý.** Nếu quét chính xác cho chất lượng nghiệp vụ kém thì không tham số index nào cứu được: phải đổi model, cách cắt đoạn văn bản, hoặc thêm tìm kiếm từ khoá (hybrid, VEC-04). Nếu hạ recall không làm đổi chỉ số nghiệp vụ, bạn đang trả tiền thừa cho độ trễ.

### 8.6 Kết quả không ổn định giữa các lần gọi

- **Hiện tượng.** Cùng một truy vấn, hai lần gọi trả hai danh sách hơi khác; phân trang `OFFSET` lặp hoặc sót phần tử.
- **Nguyên nhân.** (1) Index ANN thay đổi theo dữ liệu chèn và theo thứ tự chèn; cùng dữ liệu dựng lại có thể cho đồ thị khác. (2) Các phần tử đồng khoảng cách không có thứ tự xác định. (3) Trang 2 của một truy vấn ANN không phải "phần tiếp theo" của trang 1: nó là một lần tìm mới với `k` lớn hơn, có thể đi đường khác.
- **Giới hạn.** Đây là bản chất của tìm gần đúng; không hệ thống nào hứa snapshot ổn định cho thứ hạng ANN qua các lần gọi.
- **Xử lý.** Lấy một lần top-`K` đủ lớn rồi phân trang trong bộ nhớ hoặc cache; thêm khoá phụ (`id`) vào thứ tự ở tầng ứng dụng để phá thế hoà; không dùng kết quả ANN làm đầu vào cho logic đòi hỏi tất định.

---

## 9. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Chạy ngày 2026-12-23 trên máy ảo 2 vCPU, Python 3.13, NumPy 2.5.3, **faiss-cpu 1.16.1**, **hnswlib 0.8.0**. Dữ liệu là **tổng hợp** (không phải embedding thật): hỗn hợp 200 cụm trong không gian ẩn 24 chiều, ánh xạ `tanh` lên 128 chiều, cộng nhiễu nhỏ. Dữ liệu thật của bạn sẽ cho con số khác; hình dạng các đường cong thì giống.

### Lab 1 — Ba độ đo trùng nhau khi nào

```python
import numpy as np
rng = np.random.default_rng(1)
x = rng.normal(size=(20000, 64)).astype("float32") * rng.uniform(0.5, 3.0, size=(20000, 1)).astype("float32")
q = rng.normal(size=(200, 64)).astype("float32")

def top(scores, largest):                      # top-10 theo điểm
    return np.argsort(-scores if largest else scores, axis=1)[:, :10]
def l2(q, x):  return (q**2).sum(1)[:, None] - 2*q@x.T + (x**2).sum(1)[None, :]
def cos(q, x): return (q@x.T) / np.linalg.norm(q, axis=1)[:, None] / np.linalg.norm(x, axis=1)[None, :]
overlap = lambda a, b: np.mean([len(set(a[i]) & set(b[i])) / 10 for i in range(len(a))])

print(overlap(top(l2(q, x), False), top(q@x.T, True)))            # vector thô: 0.0
xn, qn = x/np.linalg.norm(x, axis=1, keepdims=True), q/np.linalg.norm(q, axis=1, keepdims=True)
print(overlap(top(l2(qn, xn), False), top(qn@xn.T, True)))        # đã chuẩn hoá: 1.0
```

### Lab 2 — Tự đo đường cong recall–latency

```python
import numpy as np, time, faiss, hnswlib
# xb: (N, d) float32 dữ liệu;  xq: (nq, d) float32 truy vấn THẬT của bạn
flat = faiss.IndexFlatL2(xb.shape[1]); flat.add(xb)
_, gt = flat.search(xq, 10)                                      # ground truth bằng quét chính xác

p = hnswlib.Index("l2", xb.shape[1])
p.init_index(len(xb), M=16, ef_construction=200); p.add_items(xb); p.set_num_threads(1)
for ef in (10, 20, 40, 80, 160, 320):
    p.set_ef(ef); t = time.perf_counter(); I, _ = p.knn_query(xq, k=10)
    ms = (time.perf_counter() - t) / len(xq) * 1000
    per_q = np.array([len(set(I[i]) & set(gt[i])) / 10 for i in range(len(xq))])
    print(ef, per_q.mean(), np.percentile(per_q, 5), per_q.min(), (per_q == 1).mean(), round(ms, 3))
```

Kết quả của tôi là bảng ở mục 6.3. Hãy in cả năm cột; nếu bạn chỉ in `per_q.mean()` thì đã bỏ qua nửa câu chuyện.

### Lab 3 — Khoảng cách co cụm

```python
for d in (2, 8, 32, 128, 512, 2048):
    xb, xq = rng.uniform(size=(10000, d)), rng.uniform(size=(100, d))
    D = np.sqrt(np.maximum(l2(xq, xb), 0))
    print(d, (D.min(1) / D.mean(1)).mean())
```

Kết quả là bảng ở mục 4.1. Thay `xb` bằng embedding thật của bạn: nếu tỉ số gần 1, tập đó khó cho mọi index; nếu thấp hơn nhiều, ANN sẽ hoạt động tốt.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Cosine similarity và L2 là hai lựa chọn khác nhau, phải thử cả hai?"
> Chỉ khác nhau khi vector chưa chuẩn hoá. Đã chuẩn hoá thì cả ba độ đo cho cùng thứ hạng (mục 3.2); khi đó chọn inner product vì rẻ nhất. [P1][M2]

> [!question]- "Vector database tìm theo ý nghĩa?"
> Nó tìm theo khoảng cách hình học. Ý nghĩa do model embedding mã hoá vào toạ độ. Database không thể sửa một embedding tồi.

> [!question]- "Số chiều càng cao càng chính xác?"
> Số chiều cao hơn cho model nhiều chỗ để mã hoá thông tin, nhưng tốn bộ nhớ và CPU tuyến tính theo `d`, và nếu số chiều nội tại cũng tăng thì ANN khó hơn. Độ khó phụ thuộc số chiều nội tại, không phải số cột (mục 4.3).

> [!question]- "Recall 0,99 nghĩa là 99 % truy vấn đúng?"
> Không. Nó là trung bình của tỉ lệ giao trên mọi truy vấn. Trong bảng 6.3, recall 0,974 đi kèm chỉ 79 % truy vấn đúng hoàn toàn.

> [!question]- "Thêm index vector vào PostgreSQL chỉ làm truy vấn nhanh hơn, kết quả không đổi?"
> Sai với index gần đúng. README của pgvector nói rõ kết quả truy vấn sẽ khác sau khi thêm index HNSW hoặc IVFFlat. [P1] Đây là khác biệt căn bản so với B-tree.

> [!question]- "Brute force là giải pháp tạm, hệ thống nghiêm túc phải dùng ANN?"
> Với tập nhỏ hoặc sau một bộ lọc mạnh, quét chính xác nhanh hơn, đúng tuyệt đối và không cần bảo trì index. Nhiều hệ thống đa tenant tốt nhất là "B-tree theo tenant + quét chính xác".

> [!question]- "Khoảng cách trả về so sánh được giữa các hệ thống?"
> Không mặc nhiên. Có hệ trả L2 bình phương (Milvus [M2]), pgvector trả inner product âm và cosine distance thay vì similarity. [P1] Luôn quy đổi trước khi đặt ngưỡng.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Hai vector đã chuẩn hoá có cosine similarity 0,82. Khoảng cách L2 giữa chúng là bao nhiêu?
> `‖a−b‖² = 2 − 2·0,82 = 0,36`, vậy `‖a−b‖ = 0,6`. Nếu hệ thống trả L2 bình phương, bạn sẽ thấy 0,36.

> [!question]- Câu 2. Bạn chuyển từ `vector_cosine_ops` sang `vector_ip_ops` trên dữ liệu đã chuẩn hoá. Kết quả có đổi không? Câu truy vấn phải đổi gì?
> Thứ hạng không đổi. Câu truy vấn phải đổi toán tử từ `<=>` sang `<#>`, vì index chỉ được dùng khi toán tử khớp opclass. Giá trị trả về của `<#>` là inner product âm.

> [!question]- Câu 3. Tập A có 384 chiều, tập B có 1536 chiều. Tập nào khó hơn cho HNSW?
> Không kết luận được từ số chiều. Phải đo: tỉ số d(gần nhất)/d(trung bình) hoặc trực tiếp đường cong recall–`ef` trên từng tập.

> [!question]- Câu 4. Recall@10 trung bình 0,95 trên 1 000 truy vấn. Tối đa bao nhiêu truy vấn có thể đạt recall 0?
> Tổng "điểm" là 950. Nếu 950 truy vấn đạt 1,0 thì 50 truy vấn còn lại có thể bằng 0. Trung bình 0,95 tương thích với việc 5 % truy vấn trả toàn kết quả sai.

> [!question]- Câu 5. Ứng dụng đổi `LIMIT 10` thành `LIMIT 200` và thấy recall giảm. Vì sao, và sửa thế nào?
> Ngân sách tìm kiếm (`ef`) phải lớn hơn hoặc bằng `k` và cần dư ra để giữ recall; `k` lớn hơn cần `ef` lớn hơn. Tăng `ef_search` tương ứng, rồi đo lại.

> [!question]- Câu 6. Bảng có 30 000 vector mỗi tenant, 2 000 tenant, mọi truy vấn đều lọc theo một tenant. Nên dùng index nào?
> Ứng viên đầu tiên là B-tree trên `tenant_id` rồi quét chính xác 30 000 vector (dưới một mili-giây theo số đo ở mục 5.1 với 128 chiều; nhân theo tỉ lệ số chiều của bạn). Đúng tuyệt đối, không phải chỉnh recall.

---

## 12. Checklist thực hành

- [ ] Biết model embedding được huấn luyện với độ đo nào, và index đang dùng đúng độ đo đó.
- [ ] Đã kiểm thống kê độ dài vector; nếu dùng inner product thì dữ liệu thật sự đã chuẩn hoá.
- [ ] Có một tập truy vấn thật (không phải lấy mẫu từ dữ liệu) kèm ground truth từ quét chính xác.
- [ ] Theo dõi recall theo **phân vị** và tỉ lệ truy vấn hoàn hảo, không chỉ trung bình.
- [ ] Đo recall ở đúng giá trị `k` mà ứng dụng dùng.
- [ ] Đã cân nhắc quét chính xác sau bộ lọc trước khi dựng index ANN.
- [ ] Phân biệt hai chỉ số: recall của index và chất lượng liên quan của model.
- [ ] Biết đơn vị của khoảng cách hệ thống trả về (bình phương hay không, dấu âm hay không) trước khi đặt ngưỡng.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track Vector (VEC-02 thuật toán index, VEC-03 pgvector và engine chuyên dụng, VEC-04 vận hành) được liệt kê ở hub khi hoàn thành.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Kích thước `vector` = `4 * dimensions + 8` byte; khuyến nghị `STORAGE PLAIN`; danh sách toán tử; `<#>` là inner product âm; `ORDER BY` phải là toán tử khoảng cách tăng dần mới dùng index | P1 |
| Mặc định tìm chính xác; thêm index gần đúng làm đổi kết quả; đo recall bằng `enable_indexscan = off`; vector chuẩn hoá nên dùng inner product; mỗi độ đo một index; lọc ít dòng nên dùng index chính xác | P1 |
| pgvector 1.0.0 ngày 2026-12-08; 0.8.7 ngày 2026-10-01 | P2 |
| Qdrant v1.20.3 ngày 2026-12-01 | Q1 |
| Milvus 3.0.8 ngày 2026-12-16 | M1 |
| Milvus trả L2 chưa khai căn; IP trên vector chuẩn hoá tương đương cosine | M2 |
| Chọn `M` theo số chiều nội tại | H1 |
| Chỉ Flat bảo đảm chính xác; ít truy vấn thì không cần index | F1 |
| ann-benchmarks: ground truth top-100 kèm dữ liệu, giữ biên recall–tốc độ, một CPU | A1 |
| Định lý co cụm khoảng cách | B1 (chỉ thấy trong kết quả tìm kiếm, **chưa mở toàn văn**) |
| Định nghĩa "1-recall@1" trong bài DiskANN | D1 |
| Mọi bảng số trong mục 3.3, 4.1, 5.1, 6.3, 7 | Tôi chạy trực tiếp ngày 2026-12-23 (mục 9) |
| ◇ Ngưỡng TOAST khoảng 2 kB; MIPS không thoả bất đẳng thức tam giác; hubness; centering; truy vấn ngoài phân bố khó hơn; model hiện đại xuất vector chuẩn hoá | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **P1** — pgvector README (bản v1.0.0, đọc từ mã nguồn đã clone và từ): https://raw.githubusercontent.com/pgvector/pgvector/master/README.md
- **P2** — pgvector CHANGELOG: https://raw.githubusercontent.com/pgvector/pgvector/master/CHANGELOG.md
- **Q1** — Qdrant changelog: https://qdrant.tech/changelog/
- **M1** — Milvus release notes: https://milvus.io/docs/release_notes.md
- **M2** — Milvus docs, *Metric types*: https://milvus.io/docs/metric.md
- **H1** — hnswlib, *ALGO_PARAMS.md*: https://github.com/nmslib/hnswlib/blob/master/ALGO_PARAMS.md
- **F1** — Faiss wiki, *Guidelines to choose an index*: https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index
- **A1** — ann-benchmarks: https://github.com/erikbern/ann-benchmarks
- **B1** — Beyer, Goldstein, Ramakrishnan, Shaft, *When Is Nearest Neighbor Meaningful?*, ICDT 1999: https://www.doi.org/10.1007/3-540-49257-7_15
- **D1** — Subramanya và cộng sự, *DiskANN: Fast Accurate Billion-point Nearest Neighbor Search on a Single Node*, NeurIPS 2019: https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html

> Lưu ý trung thực: (1) Dữ liệu lab là tổng hợp, có cấu trúc cụm rõ nên **dễ hơn** nhiều tập embedding thật; đừng dùng các giá trị `ef` trong bài làm khuyến nghị. (2) Thời gian đo trên máy 2 vCPU dùng chung, nhiễu lớn; lần dựng HNSW `ef_construction = 200` của bảng 6.3 mất 141 giây khi máy đang bận, trong khi các lần dựng ở mục 7 chạy lúc máy rảnh hơn, nên hai nhóm thời gian dựng **không** so trực tiếp được với nhau. (3) Con số "0,8 giây mỗi truy vấn" ở mục 5.1 là ngoại suy, không phải số đo. (4) Bài Beyer và cộng sự tôi chỉ dẫn theo tên và DOI xuất hiện trong kết quả tìm kiếm; phát biểu định lý trong bài là diễn đạt lại theo hiểu biết nền. (5) Các mục 8.3 và 8.4 (hubness, truy vấn ngoài phân bố) dựa trên kiến thức nền, chưa có thí nghiệm riêng trong đợt này. (6) Tài liệu Qdrant nhắc tới v1.21.0 trong khi changelog tôi đọc được dừng ở v1.20.3; tôi không xác định được 1.21.0 đã phát hành hay chưa.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|VEC-02 Thuật toán index vector: HNSW, IVF, quantization và DiskANN]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]] · [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|VEC-02 Thuật toán index vector: HNSW, IVF, quantization và DiskANN]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
