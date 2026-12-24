---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, vector-database, hnsw, ivf, product-quantization, scalar-quantization, binary-quantization, diskann, vamana, ann, learning]
aliases: [HNSW internals, IVF nprobe, Product quantization, DiskANN Vamana, Thuật toán index vector, efConstruction efSearch M]
---

# VEC-02 — Thuật toán index vector: HNSW, IVF, quantization và DiskANN

> **Bài này dành cho ai?** Bạn biết index vector là "gần đúng" và đã thấy các tham số `m`, `ef_construction`, `ef_search`, `lists`, `probes`, nhưng đang chỉnh chúng theo cảm tính. Bài này mở từng thuật toán ra tới mức cấu trúc dữ liệu và thứ tự thao tác, kèm số đo thật để bạn biết mỗi tham số mua được gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Vector. Nền tảng về độ đo và recall ở [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. HNSW có mấy tầng, một điểm được xếp vào tầng nào, và vì sao tìm kiếm chỉ chạm vào chưa tới 1 % dữ liệu?
> 2. `M`, `efConstruction` và `efSearch` mỗi cái điều khiển phần nào của thuật toán, và cái nào **không sửa lại được** sau khi dựng?
> 3. Xoá một điểm khỏi đồ thị HNSW thì chuyện gì xảy ra với các điểm từng nối tới nó?
> 4. IVF bỏ sót láng giềng trong trường hợp nào, và `nprobe` chữa được tới đâu?
> 5. Product quantization nén 512 byte xuống 8 byte bằng cách nào, và tại sao gần như luôn phải rerank?
> 6. DiskANN để gì trong RAM, để gì trên SSD, và vì sao HNSW không làm được như vậy?

> [!summary] TL;DR (8 dòng)
> 1. **HNSW** là đồ thị láng giềng nhiều tầng: tầng 0 chứa mọi điểm, mỗi tầng trên chứa khoảng `1/M` số điểm tầng dưới. Tìm kiếm đi tham lam từ tầng cao xuống rồi tìm theo chùm ở tầng 0.
> 2. `M` = số cạnh mỗi nút (bộ nhớ, chất lượng). `efConstruction` = độ kỹ lúc dựng (thời gian dựng, chất lượng đồ thị **vĩnh viễn**). `efSearch` = độ kỹ lúc tìm (độ trễ, recall), chỉnh được theo từng truy vấn.
> 3. Bài báo gốc **không định nghĩa thao tác xoá**. Mọi cài đặt thực tế tự chế: đánh dấu chết (đồ thị phình, tìm chậm dần) hoặc gỡ và vá (recall tụt dần nếu vá không đủ).
> 4. **IVF** chia dữ liệu thành `nlist` cụm bằng k-means và chỉ quét `nprobe` cụm gần truy vấn. Rẻ bộ nhớ, dựng nhanh, nhưng sót các điểm nằm sát biên cụm.
> 5. **Quantization** thay vector bằng mã ngắn: scalar (1 byte mỗi chiều, nén 4 lần), binary (1 bit mỗi chiều, 32 lần), product (vài chục byte cho cả vector). Khoảng cách trên mã chỉ là xấp xỉ.
> 6. Nén mạnh thì **bắt buộc rerank**: lấy dư ứng viên theo mã, tính lại bằng vector gốc. Trong lab, PQ 16 byte tự nó chỉ đạt recall 0,31; ghép với IVF và rerank top-100 thì lên 0,9998.
> 7. **DiskANN** giữ mã PQ trong RAM để dẫn đường và đặt đồ thị Vamana cùng vector đầy đủ trên SSD, mỗi nút một khối cố định; mỗi truy vấn tốn vài chục lần đọc đĩa.
> 8. Không có thuật toán thắng tuyệt đối. Bảng ở mục 6 quy mọi lựa chọn về byte mỗi vector và số phép tính mỗi truy vấn.

---

## 0. Ẩn dụ: ba cách tìm một quán ăn trong thành phố lạ

- **HNSW là đi đường có cao tốc.** Từ bất kỳ đâu, bạn lên cao tốc (tầng trên, ít nút, cạnh dài) để tới đúng quận, xuống đường lớn (tầng giữa) để tới đúng phường, rồi đi bộ từng ngõ (tầng 0) hỏi quanh.
- **IVF là tra theo mã bưu chính.** Thành phố được chia sẵn thành các quận; bạn chỉ lùng sục vài quận gần nhất. Quán nằm sát ranh giới ở quận bên cạnh sẽ bị bỏ qua.
- **Quantization là bản đồ thu nhỏ.** Mỗi quán chỉ còn là một chấm ở ô lưới; đủ để biết khu nào đáng tới, không đủ để phân biệt hai quán cạnh nhau. Muốn chắc phải tới tận nơi (rerank).
- **DiskANN là cầm bản đồ thu nhỏ trong tay, còn sổ địa chỉ chi tiết để ở kho.** Dùng bản đồ để quyết định mở trang sổ nào; mỗi lần mở sổ là một lần đi xuống kho.

---

## 1. Bối cảnh phiên bản và mặc định

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> | Hệ | Phiên bản | Mặc định HNSW | Ghi chú |
> |---|---|---|---|
> | pgvector | 1.0.0 (2026-12-08) | `m = 16`, `ef_construction = 64`, `hnsw.ef_search = 40` | Giới hạn trong mã nguồn: `m` 2–100, `ef_construction` 4–1000, `ef_search` 1–1000. IVFFlat mặc định `lists = 100`, tối đa 32 768. [P1][P3] |
> | Qdrant | changelog tới v1.20.3 (2026-12-01) | `m = 16`; `ef_construct` suy ra từ `indexing_effort`, mức mặc định ứng với 100 | Tài liệu ghi cơ chế `indexing_effort` cho "v1.21.0". [Q1][Q2] |
> | Milvus | 3.0.8 (2026-12-16) | Người dùng chọn loại index và tham số | Hỗ trợ FLAT, IVF_FLAT, IVF_SQ8, IVF_PQ, IVF_RABITQ, HNSW, HNSW_SQ/PQ/PRQ, DISKANN, SCANN và các index GPU. [M1][M3] |
> | Thư viện lab | Faiss 1.16.1, hnswlib 0.8.0 | hnswlib: không có mặc định bắt buộc, tôi đặt tường minh | |

---

## 2. HNSW: đồ thị nhiều tầng

![[Database-Mastery/assets/dbm-vec-02-hnsw-tang-va-duong-tim.svg]]

### 2.1 Cấu trúc

HNSW (Hierarchical Navigable Small World, Malkov và Yashunin) là một chồng đồ thị láng giềng trên các tập con lồng nhau của dữ liệu. [N1]

- **Tầng 0** chứa mọi điểm. Mỗi điểm nối tới tối đa `Mmax0` láng giềng; bài báo đề xuất `Mmax0 = 2·M` và ghi nhận rằng đặt `Mmax0 = M` làm hiệu năng ở vùng recall cao giảm mạnh. [N2] pgvector cài đúng quy tắc này: macro `HnswGetLayerM` trả `2·m` cho tầng 0 và `m` cho các tầng trên. [P3]
- **Tầng `l` của một điểm** được bốc ngẫu nhiên lúc chèn: `l = ⌊−ln(U) · mL⌋` với `U` đều trong (0,1). Bài báo đề xuất `mL = 1/ln(M)`; pgvector định nghĩa `HnswGetMl(m)` đúng bằng `1 / log(m)`. [N2][P3] Một điểm ở tầng `l` có mặt ở mọi tầng từ 0 tới `l`.
- Với `mL = 1/ln(M)`, xác suất một điểm lên được tầng kế tiếp là `1/M`. Đây chính là skip list, thay "đồng xu 1/2" bằng "đồng xu 1/M", và thay danh sách liên kết bằng đồ thị láng giềng.

Số đo trên index Faiss HNSW của tôi (`N = 200 000`, `M = 16`): số điểm có mặt ở tầng 0 tới tầng 5 lần lượt là 200 000 · 12 631 · 749 · 40 · 2 · 1. Tỉ lệ giữa hai tầng liên tiếp là 15,8 · 16,9 · 18,7, sát với `M = 16` như lý thuyết dự đoán.

**Invariant quan trọng:** mọi điểm phải tới được từ **entry point** (điểm duy nhất ở tầng cao nhất) bằng cách đi theo các cạnh. Không có cấu trúc nào khác để tìm ra một điểm; nếu một điểm mất hết cạnh trỏ vào, nó tồn tại trong index nhưng không truy vấn nào thấy nó.

### 2.2 Tìm kiếm

Thuật toán tìm `k` láng giềng của `q` [N2]:

1. Bắt đầu ở entry point, tầng cao nhất `L`.
2. Ở mỗi tầng từ `L` xuống 1: chạy tìm kiếm tham lam với `ef = 1`, tức liên tục nhảy sang láng giềng gần `q` hơn cho tới khi không còn láng giềng nào gần hơn. Điểm dừng là điểm vào của tầng dưới.
3. Ở tầng 0: chạy **SEARCH-LAYER** với `ef = efSearch`. Thuật toán giữ hai hàng đợi ưu tiên: `C` (ứng viên chưa mở, gần nhất trước) và `W` (kết quả tốt nhất hiện có, tối đa `ef` phần tử). Lặp: lấy ứng viên gần nhất `c` khỏi `C`; **nếu `c` xa hơn phần tử xa nhất trong `W` thì dừng**; nếu không, xét mọi láng giềng chưa thăm của `c`, cái nào gần hơn phần tử xa nhất của `W` (hoặc `W` chưa đầy) thì đưa vào cả `C` lẫn `W`.
4. Trả `k` phần tử gần nhất trong `W`.

Điều kiện dừng ở bước 3 là toàn bộ bản chất của `efSearch`: `W` càng rộng thì ngưỡng "xa nhất trong `W`" càng lỏng, thuật toán càng chịu khó mở các ứng viên trông có vẻ kém, và càng khó mắc kẹt ở cực tiểu địa phương. `efSearch` phải ít nhất bằng `k`. [H1]

**Vì sao nhanh.** Bài báo nêu độ phức tạp tìm kiếm tăng theo `log N`, kèm lưu ý rằng lập luận này dựa trên giả thiết lý tưởng và chỉ được kiểm bằng thực nghiệm. [N2] Số đo của tôi (Faiss HNSW, `M = 16`, `efConstruction = 100`, `efSearch = 40`):

| `N` | Phép tính khoảng cách mỗi truy vấn | Phần dữ liệu bị chạm | Số bước nhảy | Tầng cao nhất |
|---|---|---|---|---|
| 12 500 | 388 | 3,10 % | 47 | 3 |
| 50 000 | 369 | 0,74 % | 49 | 4 |
| 200 000 | 519 | 0,26 % | 52 | 5 |

Dữ liệu tăng 16 lần, công việc mỗi truy vấn tăng 1,34 lần.

### 2.3 Chèn một điểm

![[Database-Mastery/assets/dbm-vec-02-hnsw-chen-va-xoa.svg]]

Chèn `q` (Algorithm 1 trong bài báo) [N2]:

1. Bốc tầng `l` cho `q`.
2. Từ entry point, đi tham lam (`ef = 1`) từ tầng `L` xuống tầng `l + 1`.
3. Với mỗi tầng từ `min(L, l)` xuống 0:
   a. Chạy SEARCH-LAYER với `ef = efConstruction` để có tập ứng viên.
   b. Chọn `M` láng giềng từ tập đó bằng **heuristic** (xem dưới).
   c. Thêm cạnh **hai chiều** giữa `q` và các láng giềng được chọn.
   d. Láng giềng nào vì thế vượt quá bậc tối đa (`Mmax`, hoặc `Mmax0` ở tầng 0) thì bị tỉa lại bằng chính heuristic đó.
4. Nếu `l > L`, `q` trở thành entry point mới.

**Heuristic chọn láng giềng** là chi tiết làm nên chất lượng của HNSW. Duyệt ứng viên từ gần tới xa; nhận ứng viên `e` chỉ khi `e` gần `q` hơn là gần bất kỳ điểm nào **đã được nhận**. [N2] Hiệu quả: các láng giềng được chọn toả ra nhiều hướng thay vì chụm vào cụm gần nhất, nên đồ thị giữ được các cạnh nối giữa các cụm. Chọn đơn thuần `M` điểm gần nhất trên dữ liệu phân cụm mạnh sẽ cho các cụm nối chặt bên trong và đứt với nhau.

Bài báo ước lượng độ phức tạp dựng là `O(N log N)` và bộ nhớ cho cạnh khoảng 60–450 byte mỗi điểm với `M` từ 6 tới 48. [N2]

### 2.4 Ba tham số, đo trên cùng một tập

hnswlib 0.8.0, 200 000 vector 128 chiều, 1 000 truy vấn, một luồng lúc tìm:

| `M` | `efConstruction` | Dựng (s, 2 luồng) | Byte đồ thị mỗi vector | recall@10 tại `ef` = 10 / 40 / 100 / 400 |
|---|---|---|---|---|
| 8 | 100 | 29 | 85 | 0,753 / 0,970 / 0,996 / 0,9997 |
| 16 | 40 | 17 | 149 | 0,826 / 0,955 / 0,981 / **0,994** |
| 16 | 100 | 19 | 149 | 0,882 / 0,996 / 0,9997 / 1,000 |
| 16 | 400 | 65 | 149 | 0,894 / 0,996 / 0,9999 / 1,000 |
| 32 | 100 | 42 | 276 | 0,911 / 0,998 / 0,9998 / 1,000 |

Đọc bảng:

- **`M` quyết định bộ nhớ.** Phần đồ thị khớp với công thức cấu trúc của hnswlib: tầng 0 lưu `2M` id 4 byte cộng bộ đếm và nhãn. Hướng dẫn của hnswlib ước lượng 8–10 byte nhân `M` cho mỗi phần tử; Faiss dùng `d·4 + M·2·4` byte cho cả vector lẫn cạnh. [H1][F1]
- **`efConstruction` thấp để lại sẹo vĩnh viễn.** Dòng `efConstruction = 40` không bao giờ đạt 1,000 dù tăng `ef` lúc tìm lên 400 (dừng ở 0,994). Đồ thị thiếu những cạnh mà tìm kiếm kỹ hơn cũng không bù được, vì chúng không tồn tại.
- **`efConstruction` cao có lợi suất giảm rất nhanh.** Từ 100 lên 400 tốn gấp ba thời gian dựng, recall gần như không đổi. hnswlib đưa một phép thử: tìm `M` láng giềng với `ef = efConstruction`; nếu recall dưới 0,9 thì còn chỗ để tăng. [H1]
- **`M` lớn giúp chủ yếu ở vùng `ef` thấp** trên dữ liệu này. Khuyến nghị của hnswlib: 12–48 cho đa số trường hợp, 48–64 cho dữ liệu số chiều nội tại cao cần recall cao. [H1]

> [!note] Thời gian dựng trong bảng bị nhiễu
> Máy lab dùng chung CPU. Dòng `M = 8` dựng lâu hơn `M = 16` là do tải nền lúc đó, không phải tính chất của thuật toán. Chỉ nên đọc cột thời gian theo bậc độ lớn.

### 2.5 Xoá: phần bài báo để trống

Bài báo HNSW không định nghĩa thao tác xoá hay cập nhật; phần thảo luận xếp chúng vào việc tương lai. [N2] Mọi hệ thống vì thế phải tự chọn một trong hai hướng, và mỗi hướng có kiểu suy thoái riêng.

**Hướng 1 — đánh dấu chết (tombstone).** Nút vẫn nằm trong đồ thị, vẫn giữ cạnh, vẫn được duyệt qua; chỉ bị loại khỏi kết quả. Đồ thị nguyên vẹn nên recall không giảm, nhưng công việc mỗi truy vấn tăng vì phải lội qua xác chết để gom đủ `ef` ứng viên còn sống. Số đo (hnswlib `mark_deleted`, gốc 100 000 vector, `ef = 40`):

| Tỉ lệ đã xoá | recall@10 | ms mỗi truy vấn | ms nếu dựng lại trên phần còn sống | Chậm hơn |
|---|---|---|---|---|
| 0 % | 0,998 | khoảng 0,07 | | |
| 20 % | 0,999 | 0,117 | 0,068 | 1,7 lần |
| 50 % | 1,000 | 0,141 | 0,055 | 2,6 lần |
| 80 % | 1,000 | 0,223 | 0,034 | 6,5 lần |
| 95 % | 1,000 | 0,731 | 0,022 | 34 lần |

**Hướng 2 — gỡ và tái dùng chỗ.** Chỗ của nút chết được cấp cho điểm mới. Các nút từng nối tới nó mất một cạnh; nếu không nối lại chúng với nhau, đồ thị thưa dần và có thể tách thành đảo. Số đo (hnswlib `allow_replace_deleted`, mỗi vòng xoá 10 % điểm đang sống rồi chèn 10 % điểm mới vào chỗ vừa xoá):

| Sau vòng | Phần dữ liệu đã bị thay | recall@10 | recall nếu dựng lại |
|---|---|---|---|
| 1 | 10 % | 0,997 | 0,998 |
| 2 | 20 % | 0,992 | 0,999 |
| 5 | 50 % | 0,984 | 0,999 |
| 10 | 100 % | 0,973 | 0,998 |
| 20 | 200 % | 0,975 | 0,999 |

Recall tụt khoảng 2,5 điểm phần trăm rồi đi ngang. Trên dữ liệu khó hơn hoặc với tham số chặt hơn, khoảng tụt có thể lớn hơn; điều chắc chắn là **một index HNSW chịu cập nhật liên tục không còn là index bạn đã đo lúc mới dựng.**

Các engine xử lý thế nào: pgvector sửa đồ thị trong `VACUUM` bằng một chuỗi nhiều lượt (gỡ TID, vá các nút có láng giềng chết, xác nhận, rồi mới đánh dấu chỗ trống) [P3], chi tiết ở VEC-03; engine dạng segment (Qdrant, Milvus) đánh dấu xoá rồi **dựng lại segment** khi tỉ lệ rác vượt ngưỡng. [Q4]

---

## 3. IVF: chia để quét ít hơn

![[Database-Mastery/assets/dbm-vec-02-ivf-va-pq.svg]]

### 3.1 Dựng và tìm

IVF (inverted file) gồm hai bước:

1. **Huấn luyện:** chạy k-means trên một mẫu dữ liệu để có `nlist` centroid. Mỗi centroid xác định một ô Voronoi.
2. **Gán:** mỗi vector vào danh sách của centroid gần nó nhất.

Tìm kiếm: tính khoảng cách từ truy vấn tới `nlist` centroid, chọn `nprobe` centroid gần nhất, quét **toàn bộ** vector trong các danh sách đó. Chi phí mỗi truy vấn xấp xỉ `nlist + nprobe · N / nlist` phép tính khoảng cách. Cực tiểu theo `nlist` (với `nprobe` cố định) nằm quanh `√(nprobe·N)`, là nguồn gốc của các quy tắc kiểu "`nlist` cỡ căn `N`":

- pgvector: `lists = rows / 1000` tới một triệu dòng, `sqrt(rows)` khi nhiều hơn. Từ bản 1.0, `ivfflat.probes` mặc định là `-1`, nghĩa là `sqrt(lists)` (trước đó mặc định là 1). [P1][P2]
- Faiss: `nlist` từ `4·√N` tới `16·√N` cho dưới một triệu vector, với 30 tới 256 điểm huấn luyện cho mỗi centroid; ở quy mô lớn hơn dùng cả một index HNSW để tìm centroid. [F1]

### 3.2 Số đo

Faiss `IVF1024,Flat` trên 200 000 vector 128 chiều (huấn luyện trên 60 000 điểm):

| `nprobe` | recall@10 | Phép tính khoảng cách mỗi truy vấn | ms |
|---|---|---|---|
| 1 | 0,548 | 239 | 0,027 |
| 4 | 0,963 | 851 | 0,072 |
| 16 | 1,000 | 3 147 | 0,231 |
| 64 | 1,000 | 12 611 | 0,819 |
| 256 | 1,000 | 50 372 | 2,636 |

- Huấn luyện 4,6 giây, gán 1,3 giây: nhanh hơn dựng HNSW cùng dữ liệu (19 giây) cỡ ba lần. Kích thước index 104,5 MB so với 102,4 MB dữ liệu thô: IVF gần như **không tốn thêm bộ nhớ**.
- `nprobe = 1` chỉ đạt 0,548: gần một nửa láng giềng thật nằm ở ô khác với ô của truy vấn. Đây là điểm yếu cấu trúc của IVF, và là lý do pgvector 1.0 bỏ mặc định `probes = 1`.
- Kích thước danh sách rất lệch: nhỏ nhất 1, trung vị 176, lớn nhất 1 031. Truy vấn rơi vào ô lớn chậm hơn nhiều so với trung bình.

> [!warning] Đừng đọc bảng này thành "IVF tốt hơn HNSW"
> Dữ liệu lab là hỗn hợp 200 cụm tách bạch, hoàn cảnh lý tưởng cho k-means. Ở cùng recall 0,996, HNSW trong lab cần khoảng 520 phép tính còn IVF cần 850 tới 3 100. README của pgvector cũng xếp HNSW trên IVFFlat về đánh đổi tốc độ–recall, đổi lại IVFFlat dựng nhanh và tốn ít bộ nhớ hơn. [P1]

### 3.3 Điều IVF giả định về dữ liệu

Centroid được tính **một lần** từ dữ liệu có mặt lúc huấn luyện. Vector chèn sau chỉ được gán vào centroid có sẵn. Nếu phân bố dữ liệu dịch chuyển (chủ đề mới, model mới, tenant mới), các ô cũ phân chia kém dần: vài ô phình to, nhiều ô rỗng. README của pgvector vì thế yêu cầu tạo index IVFFlat **sau khi** bảng đã có dữ liệu, và giải thích hiện tượng truy vấn trả thiếu kết quả bằng việc index được tạo khi còn quá ít dữ liệu so với số `lists`. [P1] HNSW không có bước huấn luyện nên có thể tạo trên bảng rỗng. [P1]

---

## 4. Quantization: nén vector

### 4.1 Ba họ

| Họ | Cách mã hoá | Byte mỗi vector (`d` chiều) | Tỉ lệ nén so với float32 |
|---|---|---|---|
| Scalar (SQ8) | Mỗi chiều: ánh xạ tuyến tính khoảng giá trị vào 256 mức | `d` | 4 |
| Binary | Mỗi chiều: 1 bit (thường là dấu) | `d / 8` | 32 |
| Product (PQ) | Cắt vector thành `m` đoạn; mỗi đoạn thay bằng chỉ số của centroid gần nhất trong codebook 256 mục của đoạn đó | `m` | `4d / m` |

Tài liệu Qdrant nêu cùng các tỉ lệ: scalar khoảng 4 lần, binary 32 lần, product tới 64 lần; và lưu ý PQ chậm hơn scalar vì phép tính trên mã PQ không hợp với SIMD. [Q3] Tài liệu Milvus mô tả một index như ba phần ghép lại: cấu trúc dữ liệu (IVF hoặc đồ thị), quantization (tuỳ chọn) và **refiner** (tuỳ chọn) tính lại khoảng cách ở độ chính xác cao cho các ứng viên. [M3]

### 4.2 PQ hoạt động thế nào

Xem nửa phải của hình ở mục 3. Với `d = 128`, `m = 8`:

- **Huấn luyện:** cắt mọi vector thành 8 đoạn 16 chiều. Với mỗi vị trí đoạn, chạy k-means riêng để có 256 centroid. Kết quả: 8 codebook, mỗi cái 256 × 16 số thực.
- **Mã hoá:** mỗi đoạn của một vector được thay bằng chỉ số (1 byte) của centroid gần nhất. Vector 512 byte còn 8 byte.
- **Tìm kiếm (ADC, asymmetric distance computation):** truy vấn **không** bị nén. Tính trước bảng `m × 256` khoảng cách bình phương từ mỗi đoạn của truy vấn tới mọi centroid của đoạn đó. Khoảng cách xấp xỉ tới một vector bất kỳ là tổng `m` lần tra bảng theo mã của nó.

Số tổ hợp mã là `256ᵐ`, nên 8 byte biểu diễn được `2⁶⁴` "ô" trong không gian mà chỉ cần lưu `8 × 256` centroid. Đó là điều làm PQ khác với k-means thông thường. ◇ (Kỹ thuật gốc: Jégou, Douze, Schmid, *Product Quantization for Nearest Neighbor Search*, 2011; tôi không mở lại bài báo trong đợt này.)

### 4.3 Nén tới đâu thì gãy

Quét toàn bộ 200 000 mã (không có IVF hay đồ thị phía trên), rồi rerank bằng vector gốc:

| Biểu diễn | Byte mỗi vector | recall@10, không rerank | Rerank top-40 | Rerank top-100 |
|---|---|---|---|---|
| float32 | 512 | 1,000 | | |
| SQ8 | 128 | 0,988 | 1,000 | 1,000 |
| SQ4 | 64 | 0,833 | 0,9999 | 1,000 |
| PQ, `m` = 32 | 32 | 0,668 | 0,981 | 0,9998 |
| PQ, `m` = 16 | 16 | 0,310 | 0,632 | 0,842 |
| Binary (dấu sau khi trừ trung bình) | 16 | 0,305 | 0,629 | 0,839 (top-400: 0,989) |
| PQ, `m` = 8 | 8 | 0,058 | 0,153 | 0,299 |

Ba bài học:

1. **SQ8 gần như miễn phí:** nén 4 lần, mất 1,2 điểm recall, lấy lại hết bằng rerank 40 ứng viên.
2. **Dưới khoảng 2 bit mỗi chiều, mã tự nó vô dụng** trên vector 128 chiều: PQ16 và binary chỉ đưa 3 trong 10 láng giềng thật vào top-10. Chúng chỉ còn giá trị như **bộ lọc thô** cho bước rerank.
3. **Binary cần số chiều cao.** Với 128 chiều, mã chỉ có 128 bit, khoảng cách Hamming chỉ nhận 129 giá trị nên hoà hàng loạt. Tài liệu Qdrant báo recall 0,98 trở lên cho các model 1536 tới 4096 chiều với oversampling 2–4 lần và rescoring, nhưng ở 512 chiều chỉ 53–55 % khi không rescoring. [Q3] Kết quả 128 chiều của tôi nằm đúng trên xu hướng đó.

### 4.4 Ghép lại: IVF-PQ với rerank

Faiss `IVF1024,PQ16` trên cùng dữ liệu: index **5,5 MB** (27 byte mỗi vector, so với 102,4 MB thô). Với `nprobe = 16`: recall 0,634 khi không rerank, **0,9998** khi rerank top-100, độ trễ phần index 0,11 ms. Hai quan sát:

- IVF-PQ mã hoá **phần dư** (vector trừ centroid của ô) nên chính xác hơn PQ16 trần (0,634 so với 0,310) ◇.
- Tăng `nprobe` từ 16 lên 64 không cải thiện gì (vẫn 0,634): sai số lúc này đến từ mã, không phải từ việc chọn ô. Mỗi tầng xấp xỉ có trần riêng, phải biết đang kẹt ở tầng nào.

Rerank cần vector gốc ở **đâu đó**. Nếu chúng nằm trên đĩa, mỗi ứng viên rerank là một lần đọc ngẫu nhiên. Bộ nhớ tiết kiệm được chuyển thành I/O, và đây chính là ý tưởng của DiskANN.

---

## 5. DiskANN và Vamana

![[Database-Mastery/assets/dbm-vec-02-diskann-va-bo-nho.svg]]

### 5.1 Vì sao HNSW không sống được trên đĩa

Một truy vấn HNSW ở mục 2.2 tính khoảng 500 khoảng cách, tới 500 vector nằm rải rác trong bộ nhớ. Khi index lớn hơn RAM, mỗi lần chạm đó có thể là một lần đọc đĩa ngẫu nhiên. Vài trăm lần đọc nối tiếp nhau (bước sau phụ thuộc kết quả bước trước) là hàng chục mili-giây ngay cả trên NVMe. HNSW được thiết kế cho RAM; cấu trúc nhiều tầng và bậc nút vừa phải của nó tối ưu số phép tính, không tối ưu số lần đọc.

### 5.2 Vamana: đồ thị một tầng, đường kính nhỏ

DiskANN (Subramanya và cộng sự, NeurIPS 2019) dùng đồ thị **Vamana** [D2]:

- **Một tầng duy nhất**, không phân cấp. Tìm kiếm luôn bắt đầu từ **medoid** của tập dữ liệu.
- **Khởi tạo** bằng đồ thị ngẫu nhiên bậc `R`, rồi **hai lượt** duyệt qua mọi điểm theo thứ tự ngẫu nhiên. Với mỗi điểm `p`: chạy tìm kiếm tham lam từ medoid tới `p` với danh sách cỡ `L`, lấy **mọi nút đã thăm** làm ứng viên, rồi chạy **RobustPrune** để chọn tối đa `R` láng giềng; thêm cạnh ngược và tỉa nút nào vượt bậc.
- **RobustPrune** lặp: nhận ứng viên gần `p` nhất là `p*`, rồi loại mọi ứng viên `p'` thoả `α · d(p*, p') ≤ d(p, p')`. Lượt một dùng `α = 1`, lượt hai dùng `α > 1` (bài báo dùng 1,2).

Với `α = 1`, đây là cùng ý tưởng với heuristic của HNSW (bỏ ứng viên gần một láng giềng đã chọn hơn gần `p`). `α > 1` làm điều kiện loại **khó thoả hơn**, nên giữ lại nhiều cạnh dài hơn: bậc cao hơn đổi lấy đường kính đồ thị nhỏ hơn. Bài báo báo cáo Vamana cần ít bước nhảy hơn HNSW và NSG 2–3 lần trên dữ liệu lớn, và mỗi bước nhảy trên đĩa là một vòng đọc. [D2]

### 5.3 Bố cục trên đĩa và một truy vấn

- **RAM:** mã PQ của mọi điểm (bài báo lấy ví dụ khoảng 32 byte mỗi điểm), dùng để tính khoảng cách xấp xỉ khi quyết định mở nút nào. [D2]
- **SSD:** mỗi nút là một bản ghi **kích thước cố định**: vector đầy đủ, theo sau là tối đa `R` id láng giềng (thiếu thì đệm số 0). Vì kích thước cố định, vị trí của nút `i` tính được bằng số học, không cần bảng offset trong RAM. [D2]
- **Beam search:** mỗi vòng lấy `W` ứng viên gần nhất chưa mở và đọc `W` bản ghi **trong một lượt** I/O; bài báo gợi ý `W` bằng 2, 4 hoặc 8. [D2]
- **Rerank ngầm:** vector đầy đủ nằm cùng khối với danh sách láng giềng nên đi kèm mỗi lần đọc; top-k cuối cùng được xếp lại bằng khoảng cách chính xác mà không tốn thêm I/O. [D2]
- Mục tiêu thiết kế: vài chục lần đọc ngẫu nhiên và dưới mười vòng I/O mỗi truy vấn. [D2] Phần tóm tắt báo cáo hơn 5 000 truy vấn mỗi giây với độ trễ trung bình dưới 3 ms và 1-recall@1 trên 95 % cho một tỉ điểm SIFT trên máy 64 GB RAM. [D1]

Cái giá: dựng index rất nặng (index một tỉ điểm trong bài báo mất khoảng 5 ngày theo cách chia shard rồi gộp, hoặc 2 ngày với 1 100 GB RAM đỉnh), và cập nhật tại chỗ trên đĩa khó hơn nhiều so với trong RAM. [D2] Milvus cung cấp `DISKANN` như một loại index và khuyên dùng khi chỉ khoảng một phần tư dữ liệu thô vừa bộ nhớ. [M3]

---

## 6. Độ phức tạp và bộ nhớ: một bảng, một ví dụ

`N` vector, `d` chiều, float32.

| Index | Bộ nhớ mỗi vector | Phép tính mỗi truy vấn | Dựng | Chèn thêm | Điểm yếu |
|---|---|---|---|---|---|
| Flat | `4d` | `N` (chính xác) | Không | Ghi nối | Tuyến tính theo `N` |
| HNSW | `4d` + khoảng `8M`–`10M` byte | Cỡ `efSearch · M`, tăng rất chậm theo `N` | `O(N log N)`, hằng số lớn theo `efConstruction` | Được, mỗi lần là một lần tìm kiếm | RAM; xoá |
| IVF-Flat | `4d` + không đáng kể | `nlist + nprobe · N/nlist` | k-means + một lượt gán | Rẻ, nhưng centroid cũ dần | Biên ô; lệch phân bố |
| IVF-PQ | `m` + vài byte | Như IVF nhưng mỗi phép là `m` lần tra bảng | Thêm huấn luyện codebook | Rẻ | Phải rerank; codebook cũ dần |
| HNSW + SQ8 | `d` + cạnh (vector gốc trên đĩa nếu rerank) | Như HNSW, mỗi phép rẻ hơn | Như HNSW | Như HNSW | Mất ít recall |
| DiskANN | RAM: mã PQ. SSD: `4d + 4R` | Vài chục lần đọc SSD | Rất nặng | Khó | Phụ thuộc SSD; dựng |

**Ví dụ số: 100 triệu vector 768 chiều.**

- Dữ liệu thô: `100M × 3 072 B` = **307 GB**.
- HNSW `M = 16` theo công thức Faiss `d·4 + M·2·4` = 3 200 byte mỗi vector = **320 GB RAM**. [F1]
- HNSW trên SQ8: `768 + 128` = 896 byte = **90 GB RAM**, vector gốc 307 GB để trên đĩa cho rerank.
- IVF-PQ với `m = 96`: khoảng 100 byte mỗi vector = **10 GB RAM**; cộng centroid (Faiss gợi ý 262 144 centroid cho khoảng 10–100 triệu vector [F1], tức `262 144 × 3 072 B` ≈ 0,8 GB).
- Binary: `768 / 8` = 96 byte mỗi vector = **9,6 GB**, cũng cần vector gốc để rerank.
- DiskANN `R = 64`: RAM khoảng 3–10 GB cho mã PQ; SSD `3 072 + 256` = 3 328 byte mỗi nút, vừa một sector 4 kB, tổng khoảng **400 GB SSD**.

Chênh lệch giữa phương án đắt nhất và rẻ nhất về RAM là hơn 30 lần. Ở quy mô này, chọn index là quyết định về chi phí hạ tầng trước khi là quyết định về thuật toán.

---

## 7. Những vấn đề hóc búa

### 7.1 Đồ thị dựng ẩu không chữa được bằng tìm kỹ

- **Hiện tượng.** Tăng `ef_search` mãi mà recall dừng dưới mục tiêu.
- **Nguyên nhân.** `efConstruction` quá thấp làm mỗi điểm chọn láng giềng từ một tập ứng viên nghèo. Các cạnh "đúng" không bao giờ được tạo; tìm kiếm chỉ đi được trên cạnh có thật.
- **Hệ thống xử lý tới đâu.** Không hệ nào tự nâng cấp đồ thị đã dựng. Trong bảng 2.4, `efConstruction = 40` kẹt ở 0,994 tại `ef = 400`, trong khi `efConstruction = 100` đạt 1,000.
- **Cách đo.** Vẽ recall theo `ef_search` tới giá trị rất lớn. Nếu đường cong bão hoà dưới 1 thì lỗi nằm ở đồ thị (hoặc ở tầng quantization), không nằm ở tham số tìm kiếm.
- **Xử lý.** Dựng lại với `efConstruction` cao hơn. Vì đây là chi phí một lần, nên thừa còn hơn thiếu: lợi suất giảm nhanh nhưng không âm.

### 7.2 Index chịu cập nhật không còn là index đã benchmark

- **Hiện tượng.** Sau vài tháng vận hành, độ trễ p99 tăng dần hoặc recall giảm dần dù số vector không đổi.
- **Nguyên nhân.** Mục 2.5: tombstone làm đồ thị phình (chậm), còn gỡ-và-thay làm đồ thị thưa (sót). Thuật toán gốc không có thao tác xoá nên không có bất biến nào được bảo toàn qua xoá.
- **Hệ thống xử lý.** Sửa đồ thị cục bộ (pgvector trong `VACUUM`), hoặc gom rác bằng cách dựng lại từng segment (Qdrant, Milvus). Cả hai đều tốn CPU nền và đều có độ trễ giữa lúc xoá và lúc đồ thị sạch.
- **Cách đo.** Giữ một tập truy vấn kèm ground truth và **đo lại định kỳ trên index đang chạy**; theo dõi tỉ lệ điểm chết trong index.
- **Xử lý.** Lên lịch dựng lại (`REINDEX CONCURRENTLY`, hoặc tối ưu segment) theo tỉ lệ dữ liệu đã thay, không theo lịch cố định. Với tải cập nhật rất cao, cân nhắc IVF (xoá chỉ là gỡ khỏi danh sách) hoặc kiến trúc segment bất biến.

### 7.3 IVF sau khi dữ liệu đổi phân bố

- **Hiện tượng.** Recall của index IVF giảm dần theo thời gian ở cùng `nprobe`; một số truy vấn chậm bất thường.
- **Nguyên nhân.** Centroid cố định từ lúc huấn luyện (mục 3.3). Dữ liệu mới dồn vào ít ô: ô đó dài ra (quét chậm) và ranh giới giữa các ô không còn chia đều mật độ.
- **Giới hạn.** IVF không tự huấn luyện lại. pgvector ghi rõ cần tạo index khi đã có dữ liệu đại diện. [P1]
- **Cách đo.** Phân bố kích thước danh sách (trong lab: 1 / 176 / 1 031 cho nhỏ nhất / trung vị / lớn nhất ngay sau khi dựng); recall định kỳ.
- **Xử lý.** Dựng lại index khi dữ liệu tăng nhiều lần hoặc đổi tính chất; tăng `nprobe` như biện pháp tạm.

### 7.4 Nén xong không biết mình đang mất gì

- **Hiện tượng.** Bật binary hoặc product quantization để giảm RAM, chất lượng kết quả tụt mạnh, hoặc độ trễ đĩa tăng vọt.
- **Nguyên nhân.** Mã ngắn hoà hàng loạt (mục 4.3). Hệ thống phải lấy dư ứng viên (`oversampling`) và rerank bằng vector gốc; nếu vector gốc đã bị đẩy ra đĩa thì mỗi ứng viên là một lần đọc ngẫu nhiên.
- **Hệ thống xử lý.** Qdrant bật rescoring mặc định cho binary và các mã ít bit, và có tham số `oversampling`: số ứng viên bằng `oversampling × limit`. [Q3] pgvector làm rerank bằng SQL: subquery lấy ứng viên theo `binary_quantize(embedding)` rồi `ORDER BY` lại bằng vector gốc. [P1]
- **Cách đo.** Ba con số cho mỗi cấu hình: recall không rerank, recall có rerank, và số lần đọc đĩa (hoặc `Buffers: read` trong `EXPLAIN`) mỗi truy vấn.
- **Xử lý.** Bắt đầu từ SQ8 (hoặc `halfvec` trong pgvector). Chỉ dùng binary khi số chiều cỡ nghìn trở lên, và luôn kèm rerank. Tính lại ngân sách: RAM tiết kiệm được có đáng số I/O phát sinh không.

### 7.5 Index lớn hơn RAM

- **Hiện tượng.** Index vừa vượt kích thước bộ nhớ, độ trễ nhảy từ dưới 1 ms lên hàng chục, hàng trăm ms, không tăng dần.
- **Nguyên nhân.** HNSW truy cập ngẫu nhiên và nối tiếp (mục 5.1). Không có tính cục bộ để cache hay read-ahead tận dụng: các nút kề nhau trong đồ thị không nằm kề nhau trên đĩa. Khi tỉ lệ cache hit giảm từ 100 % xuống 90 %, một truy vấn 500 lần chạm đã có 50 lần đọc đĩa.
- **Hệ thống xử lý.** Hoặc thu nhỏ thứ phải nằm trong RAM (quantization), hoặc đổi sang cấu trúc sinh ra cho đĩa (DiskANN), hoặc chia nhỏ dữ liệu để mỗi phần vừa RAM (sharding, partition theo tenant).
- **Cách đo.** So kích thước index với RAM khả dụng **trước** khi sự cố xảy ra; theo dõi tỉ lệ đọc đĩa mỗi truy vấn.
- **Xử lý.** Lập bảng như mục 6 cho dữ liệu của bạn ở quy mô dự kiến sau một tới hai năm, và chọn index theo bảng đó.

### 7.6 Kết quả phụ thuộc thứ tự chèn và ngẫu nhiên

- **Hiện tượng.** Hai index dựng từ cùng dữ liệu cho kết quả khác nhau ở vài truy vấn; index dựng song song khác index dựng tuần tự.
- **Nguyên nhân.** Tầng của mỗi điểm là ngẫu nhiên; láng giềng của một điểm được chọn từ các điểm **đã có mặt** lúc nó được chèn; dựng song song làm thứ tự đó không xác định. k-means của IVF cũng khởi tạo ngẫu nhiên.
- **Giới hạn.** Đây là tính chất, không phải lỗi. Recall trung bình ổn định giữa các lần dựng, kết quả từng truy vấn thì không.
- **Xử lý.** Không so sánh hai hệ thống bằng "kết quả có giống nhau không"; so bằng recall đối với ground truth. Test tự động không nên khẳng định danh sách id cố định cho truy vấn ANN.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Ngày 2026-12-23, máy ảo 2 vCPU dùng chung, Python 3.13, **faiss-cpu 1.16.1**, **hnswlib 0.8.0**. Dữ liệu **tổng hợp**: hỗn hợp 200 cụm trong không gian ẩn 24 chiều, ánh xạ `tanh` lên 128 chiều. Ground truth bằng `faiss.IndexFlatL2`. Tôi **không** chạy DiskANN; mọi nội dung mục 5 lấy từ bài báo.

### Lab 1 — Quét `M`, `efConstruction`, `ef`

```python
import hnswlib, numpy as np, time, os
def trial(xb, xq, gt, M, efc):
    p = hnswlib.Index("l2", xb.shape[1]); p.init_index(len(xb), M=M, ef_construction=efc, random_seed=1)
    t = time.perf_counter(); p.add_items(xb); build = time.perf_counter() - t
    p.save_index("/tmp/h.bin"); graph_bytes = os.path.getsize("/tmp/h.bin") / len(xb) - xb.shape[1] * 4
    p.set_num_threads(1)
    for ef in (10, 40, 100, 400):
        p.set_ef(ef); I, _ = p.knn_query(xq, k=10)
        r = np.mean([len(set(I[i]) & set(gt[i, :10])) / 10 for i in range(len(xq))])
        print(M, efc, round(build), round(graph_bytes), ef, round(r, 4))
```

### Lab 2 — Đếm phép tính khoảng cách của HNSW theo `N`

```python
import faiss
for n in (12500, 50000, 200000):
    ix = faiss.IndexHNSWFlat(128, 16); ix.hnsw.efConstruction = 100; ix.add(xb[:n])
    ix.hnsw.efSearch = 40; faiss.cvar.hnsw_stats.reset(); ix.search(xq, 10)
    st = faiss.cvar.hnsw_stats
    print(n, st.ndis / len(xq), st.nhops / len(xq), ix.hnsw.max_level)
```

### Lab 3 — Xoá mềm và độ trễ

```python
p = hnswlib.Index("l2", 128); p.init_index(N, M=16, ef_construction=100, allow_replace_deleted=True); p.add_items(xb, np.arange(N))
for i in ids_to_delete: p.mark_deleted(int(i))          # tombstone
# đo lại recall và ms trên phần còn sống; so với một index dựng mới chỉ từ phần còn sống
p.add_items(x_new, new_ids, replace_deleted=True)        # tái dùng chỗ: lặp nhiều vòng để thấy recall trôi
```

### Lab 4 — Quantization và rerank

```python
pq = faiss.IndexPQ(128, 16, 8); pq.train(xb[:60000]); pq.add(xb)
_, cand = pq.search(xq, 100)                             # ứng viên theo mã
def rerank(c, q): return c[np.argsort(((xb[c] - q) ** 2).sum(1))[:10]]
I = np.array([rerank(cand[i], xq[i]) for i in range(len(xq))])
```

Thay `IndexPQ` bằng `IndexScalarQuantizer(128, faiss.ScalarQuantizer.QT_8bit)` hoặc `faiss.index_factory(128, "IVF1024,PQ16")` để tái tạo các dòng còn lại của bảng 4.3 và mục 4.4.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Tăng `ef_search` đủ lớn thì HNSW thành tìm chính xác?"
> Chỉ khi đồ thị liên thông tốt. Với đồ thị dựng bằng `efConstruction` thấp hoặc đã qua nhiều lần xoá, recall có thể bão hoà dưới 1 (bảng 2.4, dòng thứ hai).

> [!question]- "`M` lớn hơn luôn tốt hơn?"
> `M` lớn tốn bộ nhớ tuyến tính và làm mỗi bước mở nút đắt hơn. Trên dữ liệu số chiều nội tại thấp, `M = 16` đã đủ; hnswlib khuyên 12–48 cho đa số trường hợp. [H1]

> [!question]- "HNSW hỗ trợ xoá như mọi index khác?"
> Thuật toán gốc không có thao tác xoá. [N2] Xoá là phần mỗi engine tự thiết kế, và luôn kèm một quy trình dọn dẹp nền.

> [!question]- "IVF với `nprobe = 1` là đủ vì truy vấn nằm trong ô của nó?"
> Láng giềng của truy vấn thường nằm ở ô bên cạnh. Trong lab, `nprobe = 1` chỉ đạt recall 0,548. pgvector 1.0 đã đổi mặc định từ 1 sang `sqrt(lists)`. [P2]

> [!question]- "Quantization giảm RAM mà không mất gì nếu có rerank?"
> Rerank cần vector gốc. Nếu chúng nằm trong RAM thì không tiết kiệm được gì; nếu nằm trên đĩa thì đổi RAM lấy I/O ngẫu nhiên.

> [!question]- "Binary quantization nén 32 lần cho mọi model?"
> Nó dựa vào số chiều cao để còn phân biệt được. Ở 128 chiều recall không rerank trong lab là 0,31; tài liệu Qdrant cũng ghi kết quả kém ở 512 chiều khi không rescoring. [Q3]

> [!question]- "DiskANN là HNSW đặt trên SSD?"
> Khác về cấu trúc: một tầng, bậc cao hơn, tham số `α` để rút ngắn đường kính, mã PQ trong RAM để dẫn đường, bản ghi cố định trên đĩa. [D2]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Index HNSW có `M = 16`, một triệu điểm. Ước lượng số điểm ở tầng 2 và số tầng.
> Mỗi tầng còn khoảng 1/16: tầng 1 ≈ 62 500, tầng 2 ≈ 3 900, tầng 3 ≈ 244, tầng 4 ≈ 15, tầng 5 ≈ 1. Khoảng 6 tầng (0 tới 5).

> [!question]- Câu 2. Vì sao bước đi xuống ở các tầng trên dùng `ef = 1` mà không dùng `efSearch`?
> Tầng trên chỉ cần đưa tìm kiếm tới đúng vùng; sai lệch nhỏ được sửa ở tầng dưới, nơi dày hơn. Dùng `ef` lớn ở tầng trên tốn phép tính mà ít cải thiện kết quả. Gần như toàn bộ chi phí và chất lượng nằm ở tầng 0.

> [!question]- Câu 3. IVF có `N` = 4 triệu, `nlist` = 2 000, `nprobe` = 20. Ước lượng số phép tính khoảng cách mỗi truy vấn.
> `2 000` (tới centroid) + `20 × 4 000 000 / 2 000` = `2 000 + 40 000` = 42 000, tức khoảng 1 % dữ liệu, nếu các danh sách cân bằng.

> [!question]- Câu 4. PQ với `d = 768`, `m = 96`. Mỗi đoạn mấy chiều, mã dài bao nhiêu, tỉ lệ nén?
> Mỗi đoạn 8 chiều; mã 96 byte; nén `3 072 / 96` = 32 lần. Bảng tra lúc tìm có `96 × 256` mục.

> [!question]- Câu 5. Index HNSW có 40 % nút là tombstone. Recall và độ trễ thay đổi thế nào so với lúc mới dựng?
> Recall gần như không đổi (đồ thị nguyên vẹn); độ trễ tăng vì tìm kiếm phải duyệt cả nút chết để gom đủ `ef` nút sống. Trong lab, 50 % tombstone làm chậm khoảng 2,6 lần so với dựng lại.

> [!question]- Câu 6. Trong RobustPrune, tăng `α` từ 1,0 lên 1,5 làm đồ thị thay đổi ra sao?
> Điều kiện loại `α·d(p*,p') ≤ d(p,p')` khó thoả hơn nên ít ứng viên bị loại, nút giữ nhiều cạnh hơn, trong đó có cạnh dài. Bậc trung bình tăng, đường kính giảm, số bước nhảy (và số lần đọc đĩa) mỗi truy vấn giảm.

---

## 11. Checklist thực hành

- [ ] Biết index đang dùng thuật toán nào và giá trị thật của `M`, `efConstruction`, `efSearch` (hoặc `lists`, `probes`).
- [ ] Đã vẽ đường recall theo `efSearch` tới giá trị lớn để biết đồ thị bão hoà ở đâu.
- [ ] `efSearch` ≥ `k` lớn nhất mà ứng dụng yêu cầu, có dư.
- [ ] Có ước lượng byte mỗi vector cho quy mô dự kiến, so với RAM.
- [ ] Nếu dùng quantization: biết recall trước và sau rerank, và vector gốc nằm ở đâu.
- [ ] Nếu dùng IVF: index được tạo sau khi có dữ liệu đại diện; có kế hoạch dựng lại khi phân bố đổi.
- [ ] Có số liệu tỉ lệ xoá/cập nhật và lịch dọn dẹp hoặc dựng lại tương ứng.
- [ ] Test tự động kiểm recall theo ground truth, không kiểm danh sách id cố định.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall]] (độ đo, recall, mặt đánh đổi). VEC-03 và VEC-04 được liệt kê ở hub khi hoàn thành.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| HNSW: đồ thị nhiều tầng trên tập con lồng nhau; tầng chọn theo phân bố mũ; heuristic chọn láng giềng | N1 |
| Công thức tầng, `mL = 1/ln(M)`, `Mmax0 = 2M`; các bước INSERT; điều kiện dừng SEARCH-LAYER; quy tắc heuristic; K-NN-SEARCH; độ phức tạp; 60–450 byte mỗi điểm; không có xoá/cập nhật | N2 |
| Ý nghĩa và khoảng khuyến nghị của `M`, `ef_construction`, `ef`; 8–10 byte × `M`; phép thử `ef_construction`; `ef ≥ k` | H1 |
| Mặc định và mô tả tham số pgvector; IVFFlat `lists`/`probes`; HNSW tốt hơn IVFFlat về tốc độ–recall; IVFFlat cần dữ liệu trước; rerank bằng subquery | P1 |
| pgvector 1.0.0: `probes` mặc định `sqrt(lists)`; ngày phát hành | P2 |
| Hằng số trong mã nguồn pgvector 1.0.0 (`HNSW_DEFAULT_M`, giới hạn, `HnswGetLayerM`, `HnswGetMl`, `IVFFLAT_MAX_LISTS`); các lượt của `hnswbulkdelete` | P3 |
| Bộ nhớ HNSW `d·4 + M·2·4`; `nlist` theo `√N`; số điểm huấn luyện; index cho 10–100 triệu vector | F1 |
| Qdrant: `m = 16`, `ef_construct` theo `indexing_effort`; changelog | Q1, Q2 |
| Tỉ lệ nén và ghi chú độ chính xác của các loại quantization; rescoring, oversampling; số liệu binary theo số chiều | Q3 |
| Optimizer của Qdrant dựng lại segment theo ngưỡng xoá | Q4 |
| Milvus: danh sách index, mô hình ba phần, khuyến nghị DiskANN | M1, M3 |
| DiskANN: số liệu trong phần tóm tắt | D1 |
| Vamana (khởi tạo, hai lượt, RobustPrune, `α`), bố cục RAM/SSD, beam search, rerank ngầm, số liệu dựng | D2 |
| Mọi bảng số ở mục 2.1, 2.2, 2.4, 2.5, 3.2, 4.3, 4.4 | Tôi chạy trực tiếp ngày 2026-12-23 |
| ◇ Chi tiết PQ (codebook, ADC, mã hoá phần dư trong IVF-PQ) | Kiến thức nền; bài báo Jégou và cộng sự 2011 **chưa mở trong đợt này** |

### Danh mục nguồn

- **N1** — Malkov, Yashunin, *Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs* (trang tóm tắt): https://arxiv.org/abs/1603.09320
- **N2** — Cùng bài báo, toàn văn: https://arxiv.org/pdf/1603.09320
- **H1** — hnswlib, *ALGO_PARAMS.md*: https://github.com/nmslib/hnswlib/blob/master/ALGO_PARAMS.md
- **P1** — pgvector README: https://raw.githubusercontent.com/pgvector/pgvector/master/README.md
- **P2** — pgvector CHANGELOG: https://raw.githubusercontent.com/pgvector/pgvector/master/CHANGELOG.md
- **P3** — Mã nguồn pgvector, tag `v1.0.0`, các file `src/hnsw.h`, `src/ivfflat.h`, `src/hnswvacuum.c` (đọc từ bản clone của https://github.com/pgvector/pgvector)
- **F1** — Faiss wiki, *Guidelines to choose an index*: https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index
- **Q1** — Qdrant changelog: https://qdrant.tech/changelog/
- **Q2** — Qdrant docs, *Indexing*: https://qdrant.tech/documentation/concepts/indexing/
- **Q3** — Qdrant docs, *Quantization*: https://qdrant.tech/documentation/guides/quantization/
- **Q4** — Qdrant docs, *Optimizer*: https://qdrant.tech/documentation/concepts/optimizer/
- **M1** — Milvus release notes: https://milvus.io/docs/release_notes.md
- **M3** — Milvus docs, *Index Explained*: https://milvus.io/docs/index-explained.md
- **D1** — DiskANN, trang NeurIPS 2019: https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html
- **D2** — DiskANN, toàn văn: https://www.cs.utexas.edu/~rak/papers/neurips19-diskann.pdf

> Lưu ý trung thực: (1) Dữ liệu lab tổng hợp và phân cụm rõ, **thuận lợi bất thường cho IVF** và tương đối dễ cho HNSW; con số tuyệt đối không chuyển sang dữ liệu thật được. (2) Thời gian dựng và độ trễ đo trên máy dùng chung, nhiễu lớn (xem ghi chú ở 2.4); cột "ms" của bảng xoá mềm ở 2.5 đo trong cùng một lần chạy nên so được với nhau, nhưng không so được với bảng khác. (3) Tôi không chạy DiskANN/Vamana; mục 5 là tóm lược bài báo. (4) Các ví dụ số ở mục 6 là tính toán từ công thức, không phải số đo. (5) Thí nghiệm "gỡ và tái dùng chỗ" dùng cơ chế `allow_replace_deleted` của hnswlib 0.8.0; tôi không đọc mã nguồn hnswlib để xác nhận chính xác nó vá láng giềng thế nào, nên mô tả cơ chế ở hình C là mô tả chung của hướng tiếp cận, còn con số là quan sát thực nghiệm. (6) Dòng "0 %" của bảng tombstone lấy recall từ index dựng mới cùng tham số; độ trễ ghi "khoảng" vì không đo trong đúng lượt đó. (7) Tài liệu Qdrant ghi tính năng `indexing_effort` cho v1.21.0 trong khi changelog tôi đọc được dừng ở v1.20.3.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall|VEC-01 Nền tảng tìm kiếm vector: embedding, độ đo, lời nguyền số chiều và recall]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|VEC-03 pgvector so với engine chuyên dụng: page, MVCC, WAL và segment]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall|VEC-01 Nền tảng tìm kiếm vector: embedding, độ đo, lời nguyền số chiều và recall]] · [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|VEC-03 pgvector so với engine chuyên dụng: page, MVCC, WAL và segment]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
