---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, vector-database, filtered-search, hybrid-search, rrf, bm25, multi-tenancy, reindex, evaluation, pgvector, qdrant, milvus, learning]
aliases: [Filtered vector search, Pre-filter post-filter, Hybrid search RRF, Đổi embedding model, Vector đa tenant, Đánh giá retrieval]
---

# VEC-04 — Vận hành vector search: filter, hybrid, cập nhật, đổi model, đa tenant

> **Bài này dành cho ai?** Index của bạn đã đạt recall đẹp trong benchmark. Rồi ứng dụng thêm `WHERE tenant_id = ?`, thêm tìm theo từ khoá, dữ liệu bị sửa xoá liên tục, và một ngày nhóm ML đổi model embedding. Bài này nói về đúng những chỗ đó, nơi hệ vector hỏng **âm thầm**: không lỗi, không exception, chỉ là kết quả kém đi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Vector. Nên đọc [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN]] và [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus]] trước.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao thêm một `WHERE` có thể khiến truy vấn top-10 trả về 0 dòng dù dữ liệu khớp có hàng trăm?
> 2. Pre-filter, post-filter và filter trong lúc duyệt đồ thị hỏng ở đâu, mỗi cách?
> 3. Vì sao không cộng thẳng điểm BM25 với cosine, và RRF giải quyết bằng cách nào?
> 4. Đổi model embedding thì vì sao không thể cập nhật dần trong cùng một index?
> 5. Index dùng chung cho nhiều tenant rò rỉ điều gì giữa các tenant, ngoài dữ liệu?
> 6. Làm sao biết chất lượng đang giảm khi không có lỗi nào được ném ra?

> [!summary] TL;DR (8 dòng)
> 1. ANN chọn ứng viên theo **khoảng cách**, filter chọn theo **thuộc tính**; hai tiêu chí không biết nhau.
> 2. Post-filter sụp recall khi filter hẹp; pre-filter đúng tuyệt đối nhưng đắt khi filter rộng; lọc trong lúc duyệt giữ recall nhưng chậm dần khi filter hẹp.
> 3. Cần **cả ba** và một bộ chọn dựa trên selectivity. Đó là việc của query planner.
> 4. Filter **tương quan** với vector (tenant, ngôn ngữ, chủ đề) khó hơn nhiều filter ngẫu nhiên cùng selectivity.
> 5. Hybrid search hợp nhất hai bảng xếp hạng; RRF chỉ dùng thứ hạng nên không cần chuẩn hoá điểm.
> 6. Đổi model = đổi không gian toạ độ: phải tính lại toàn bộ, chạy song song rồi chuyển đổi nguyên tử.
> 7. Đa tenant: chung một đồ thị thì tenant này ảnh hưởng recall và độ trễ của tenant kia; tách riêng thì tốn tài nguyên.
> 8. Đo recall so với exact search theo từng lát cắt (tenant, filter), định kỳ, trên index đang chạy.

---

## 0. Ẩn dụ: hỏi đường rồi mới hỏi điều kiện

Bạn nhờ người thổ địa: "chỉ 10 quán **gần nhất**". Họ chỉ xong, bạn mới nói thêm: "chỉ lấy quán **chay**". Cả 10 quán đều không chay, và bạn kết luận khu này không có quán chay, trong khi cách đó ba dãy phố có cả chục quán. Người thổ địa không sai; câu hỏi được đặt sai thứ tự.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> pgvector **1.0.0** (2026-12-08): iterative HNSW scan bật mặc định. [P2] Qdrant changelog tới **v1.20.3** (2026-12-01); vài trang docs mô tả tính năng ghi "v1.21.0" (`require_tenant_filter`, weighted DBSF), hãy kiểm lại trên bản bạn chạy. [Q1] Milvus **3.0.8** (2026-12-16). [M1]

---

## 2. Filtered search

![[Database-Mastery/assets/dbm-vec-04-ba-chien-luoc-loc.svg]]

Gọi `s` là **selectivity**: phần dữ liệu khớp filter (`s` nhỏ là filter hẹp).

### 2.1 Post-filter

Lấy `k′` láng giềng gần nhất rồi mới bỏ các dòng không khớp. Nếu filter độc lập với khoảng cách, số dòng sống sót kỳ vọng là `k′ × s`. Để còn 10 dòng ở `s = 1 %` cần `k′` ít nhất cỡ 1 000, và đó mới là trung bình.

pgvector không có iterative scan chính là post-filter với `k′ = ef_search`. Với mặc định 40 và filter giữ 10 %, kỳ vọng 4 dòng. [P1]

### 2.2 Pre-filter rồi quét chính xác

Dùng index có cấu trúc (B-tree, bitmap, inverted) lấy tập khớp, tính khoảng cách tới **tất cả**. Recall 1,0 theo định nghĩa. Chi phí tỉ lệ `s × N`: với `N` = 100 triệu và `s = 10 %` là 10 triệu phép tính mỗi truy vấn.

### 2.3 Lọc trong lúc duyệt đồ thị

Duyệt HNSW như thường, nhưng chỉ nút khớp mới được đưa vào tập kết quả. Ở đây có hai biến thể mà tên gọi giống nhau nhưng hành vi khác hẳn:

- **Ngân sách duyệt cố định** (chỉ lọc kết quả trong số nút đã thăm): vẫn thiếu dòng khi filter hẹp.
- **Đi tiếp tới khi đủ** `ef` nút khớp: giữ được recall, nhưng phải thăm khoảng `ef / s` nút.

Còn một cách tưởng là hiển nhiên mà sai: **chỉ đi trên cạnh nối giữa các nút khớp**. Đồ thị con đó không được xây để liên thông; khi `s` nhỏ nó vỡ thành nhiều đảo. Lý thuyết percolation cho ngưỡng cỡ `1/⟨k⟩` với `⟨k⟩` là bậc trung bình. [Q7]

### 2.4 Số đo

![[Database-Mastery/assets/dbm-vec-04-filter-recall-va-do-tre.svg]]

200 000 vector 128 chiều, `k = 10`, `M = 16`. Cột "duyệt tới đủ" mô phỏng bằng cách `mark_deleted` mọi điểm không khớp trong hnswlib; cột "lọc kết quả" là `IDSelector` của Faiss.

| `s` | Pre-filter exact (ms) | Post `k′`=100: recall | Post `k′`=1000: recall | Lọc kết quả `ef`=40: recall | Duyệt tới đủ `ef`=40: recall / ms |
|---|---|---|---|---|---|
| 50 % | 0,613 | 0,999 | 1,000 | 0,989 | 0,999 / 0,32 |
| 10 % | 0,087 | 0,879 | 1,000 | 0,946 | 1,000 / 0,59 |
| 1 % | 0,011 | 0,093 | 0,845 | 0,380 | 1,000 / 4,74 |
| 0,1 % | 0,003 | 0,010 | 0,101 | 0,045 | 1,000 / 51,1 |
| 1 %, **tương quan** | 0,032 | 0,010 | 0,056 | 0,017 | 0,970 / 36,4 |

Đọc bảng:

1. **Không cột nào thắng mọi dòng.** `s` = 50 %: duyệt đồ thị nhanh nhất trong các cách đúng. `s` ≤ 10 %: quét chính xác tập đã lọc thắng tuyệt đối ở quy mô này.
2. **Dòng cuối là dòng quan trọng nhất.** Filter chỉ giữ 2 trong 200 cụm, tức dữ liệu khớp nằm co cụm, thường xa truy vấn. Cùng 1 % nhưng duyệt tới đủ chậm hơn gần 8 lần, post-filter gần như trả rỗng. Tenant, ngôn ngữ, loại tài liệu trong thực tế thường là filter kiểu này. Benchmark bằng filter ngẫu nhiên sẽ lạc quan giả.
3. Con số ms của quét chính xác nhỏ vì tập khớp nhỏ và nằm trong RAM; ở hàng trăm triệu vector, điểm giao nhau dịch về phía `s` nhỏ hơn.

### 2.5 Trong pgvector

Cùng ý tưởng, đo trên pgvector 1.0.0 (100 000 dòng, `ef_search = 40`, `LIMIT 10`, ép dùng HNSW):

| `s` | `off`: số dòng TB / recall | `strict_order`: recall / ms | `relaxed_order`: recall / ms |
|---|---|---|---|
| 50 % | đủ 10 / 0,999 | 0,999 / 2,5 | 0,999 / 4,3 |
| 10 % | 3,9 / 0,39 | 0,997 / 2,7 | 0,999 / 4,8 |
| 1 % | 0,40 / 0,040 | 0,896 / 12,4 | 0,954 / 9,7 |
| 0,1 % | 0,03 / 0,003 | 0,872 / 77,9 | 0,935 / 116 |

Ảnh hưởng của ngân sách ở `s` = 0,1 %, `strict_order`:

| `hnsw.max_scan_tuples` | Số dòng TB | recall | ms |
|---|---|---|---|
| 2 000 | 2,5 | 0,24 | 7 |
| 20 000 (mặc định) | 10 | 0,87 | 78 |
| 200 000 | 10 | 0,90 | 97 |

**Planner đóng vai bộ chọn chiến lược, nếu bạn cho nó lựa chọn.** Không có B-tree trên cột filter, planner chọn HNSW ở cả bốn mức. Thêm `CREATE INDEX ON items(sel)`: ở 0,1 % planner chuyển sang Bitmap Heap Scan rồi Sort, **recall 1,0 trong 0,12 ms**. Nhưng ở 1 % nó vẫn chọn HNSW (recall 0,90, 9 ms) dù quét chính xác tập khớp sẽ đúng tuyệt đối: planner ước lượng chi phí, không ước lượng recall.

Các công cụ còn lại, theo README [P1]: partial index (`WHERE category_id = 123`) khi số giá trị ít; partition khi nhiều giá trị.

### 2.6 Trong Qdrant và Milvus

**Qdrant** làm cả ba và tự chọn **theo từng segment** [Q2]:

- Filter rất hẹp (ước lượng số điểm khớp dưới ngưỡng): dùng payload index rồi chấm điểm toàn bộ.
- Filter lỏng: dùng đồ thị HNSW thường.
- Khoảng giữa, nơi đồ thị suy giảm: **filterable HNSW** thêm cạnh dựa trên payload, để tập con theo một giá trị vẫn liên thông. Điều kiện: payload index phải có **trước** khi dựng đồ thị, nên hãy tạo ngay sau khi tạo collection.
- **ACORN** (từ 1.16.0, tắt mặc định): khi láng giềng trực tiếp bị lọc hết thì xét tiếp láng giềng của láng giềng; tài liệu ghi chậm hơn khoảng 2 tới 10 lần.

Ý tưởng ACORN đến từ bài báo của Patel, Kraft, Guestrin, Zaharia: duyệt "đồ thị con theo predicate". [A1] Cạnh bổ sung theo payload chỉ giúp cho field đã khai trước; tổ hợp nhiều filter tuỳ ý vẫn là trường hợp khó.

**Milvus** mặc định lọc trước rồi tìm ANN trong tập khớp; có thể gợi ý `iterative_filter` để tìm trước rồi kiểm từng thực thể, hợp với biểu thức lọc đắt. [M4]

---

## 3. Hybrid search

![[Database-Mastery/assets/dbm-vec-04-hybrid-rrf.svg]]

### 3.1 Vì sao cần hai đường

Embedding bắt ý nghĩa nhưng yếu với **chuỗi phải khớp đúng**: mã lỗi `ORA-01555`, số đơn hàng, tên hàm, từ viết tắt nội bộ ◇. BM25 ngược lại: khớp chính xác tốt, không biết từ đồng nghĩa. Hybrid chạy cả hai rồi hợp nhất.

### 3.2 Vì sao không cộng điểm

BM25 không chặn trên và phụ thuộc thống kê của corpus; cosine nằm trong [−1, 1] và thường dồn vào một dải hẹp. `0,5 × bm25 + 0,5 × cosine` thực chất là chỉ dùng BM25. Chuẩn hoá min-max theo từng truy vấn thì nhạy với một điểm ngoại lai.

### 3.3 Reciprocal Rank Fusion

`RRF(d) = Σ 1 / (k + rᵢ(d))`, `rᵢ(d)` là hạng của `d` trong danh sách thứ `i`. Bài báo gốc (Cormack, Clarke, Büttcher, SIGIR 2009) cố định `k = 60` từ một thử nghiệm sơ bộ, ghi nhận giá trị gần tối ưu nhưng không nhạy, và thấy RRF thắng Condorcet Fuse cũng như hệ đơn tốt nhất. [R1]

Ví dụ tính thật (hình trên): với `k = 60`, `d2` (hạng 2 ở cả hai) đứng đầu với 0,03226, sát sau là `d7` (hạng 1 và 4) với 0,03202. Với `k = 1` thứ tự đảo: `d7` 0,700, `d2` 0,667. `k` điều khiển mức ưu ái hạng đầu.

> [!warning] Công thức "RRF" khác nhau giữa các hệ
> Qdrant dùng hạng đếm từ **0** và `k` mặc định **2**; đặt `k` từ 1.16.0, trọng số từ 1.17.0. [Q8] Chuyển cấu hình giữa hệ mà không để ý sẽ đổi thứ tự kết quả.

Cái mà RRF **vứt đi**: khoảng cách giữa hạng 1 và hạng 2. Một kết quả BM25 áp đảo và một kết quả chỉ nhỉnh hơn được đối xử như nhau. Qdrant có thêm **DBSF** (từ 1.11.0): chuẩn hoá điểm mỗi nguồn theo trung bình ± 3 độ lệch chuẩn rồi cộng. [Q8]

### 3.4 Trong PostgreSQL

```sql
WITH vec AS (
  SELECT id, row_number() OVER (ORDER BY embedding <=> $1) AS r
  FROM docs WHERE tenant_id = $3 ORDER BY embedding <=> $1 LIMIT 50
), kw AS (
  SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, q) DESC) AS r
  FROM docs, plainto_tsquery('simple', $2) q
  WHERE tenant_id = $3 AND tsv @@ q ORDER BY ts_rank_cd(tsv, q) DESC LIMIT 50
)
SELECT id, sum(1.0 / (60 + r)) AS score
FROM (SELECT * FROM vec UNION ALL SELECT * FROM kw) u
GROUP BY id ORDER BY score DESC LIMIT 10;
```

Lưu ý: `ts_rank_cd` **không phải BM25** (không dùng IDF toàn corpus ◇). README pgvector gợi ý kết hợp full-text của PostgreSQL với RRF hoặc cross-encoder. [P1] Filter phải có ở **cả hai** nhánh.

### 3.5 Trong Qdrant

`prefetch` chạy nhiều truy vấn con (từ 1.10.0) rồi hợp nhất hoặc chấm lại ở tầng ngoài, gồm cả chuỗi nhiều tầng (thô trước, tinh sau). Vector sparse được tìm **chính xác**, hỗ trợ IDF modifier. [Q8][Q2] Thống kê IDF tính theo shard; tham số `idf` (1.19.0) cho phép giới hạn theo tenant. [Q8]

---

## 4. Cập nhật và xoá liên tục

Cơ chế đã mổ ở VEC-02 (mục 2.5) và VEC-03 (mục 3). Phần vận hành:

- **Cập nhật vector là xoá cộng chèn.** Không hệ đồ thị nào "dịch chuyển" nút rồi giữ nguyên cạnh cho đúng.
- **Tombstone làm chậm, tái dùng chỗ làm sót.** Đo với hnswlib (VEC-02): 50 % tombstone chậm khoảng 2,6 lần; thay 100 % dữ liệu bằng cách tái dùng chỗ, recall tụt từ 0,998 còn 0,973.
- **Chunk mồ côi.** Một tài liệu sinh nhiều vector. Sửa tài liệu làm số chunk từ 12 còn 9; upsert theo `(doc_id, chunk_no)` để lại 3 chunk cũ vẫn tìm thấy được. Cách đúng: ghi theo `doc_version`, xoá mọi chunk của version cũ trong cùng giao dịch (pgvector), hoặc đánh dấu version hiện hành và lọc theo nó (engine riêng).
- **Không tính lại khi không cần.** Lưu hash của nội dung đã embed; chỉ gọi model và chỉ ghi vector khi hash đổi.

---

## 5. Đổi model embedding

Hai model sinh hai **không gian toạ độ không liên quan**: chiều thứ `i` của model này không nói gì về chiều thứ `i` của model kia, kể cả khi số chiều bằng nhau. Trộn hai loại vector trong một đồ thị cho ra khoảng cách vô nghĩa, và **không có lỗi nào được báo**.

Quy trình không downtime:

1. **Thêm chỗ cho vector mới**, không ghi đè.
2. **Ghi đôi:** dữ liệu mới và sửa đổi được embed bằng cả hai model.
3. **Backfill** dữ liệu cũ, có checkpoint, idempotent, không đè lên bản mới hơn (so version).
4. **Dựng index** mới sau khi backfill xong.
5. **Đánh giá** trên tập truy vấn có nhãn: so model mới với cũ (mục 7).
6. **Chuyển đọc**: query phải embed bằng đúng model của index đang đọc.
7. Giữ bản cũ một thời gian để quay lại, rồi xoá.

| Hệ | Cơ chế chuyển đổi |
|---|---|
| pgvector | Bảng `embeddings(item_id, model_id, ...)`, partition hoặc partial expression index theo model; đổi bằng cấu hình ứng dụng hoặc view |
| Qdrant | Dựng collection mới rồi đổi **alias**: `delete_alias` và `create_alias` trong một request, áp dụng nguyên tử. Hoặc thêm **named vector** vào collection có sẵn (từ 1.18.0); điểm cũ chưa có giá trị cho tới khi được upsert. [Q9] |

Chi phí phải tính trước: gấp đôi bộ nhớ index trong thời gian chạy song song, tiền gọi model cho toàn bộ corpus, và ngưỡng điểm similarity cũ (kiểu "dưới 0,75 thì bỏ") **mất hiệu lực** vì phân bố điểm của model mới khác.

---

## 6. Đa tenant

Một đồ thị chung rò rỉ giữa các tenant không phải dữ liệu (filter chặn) mà là **hiệu năng và recall**: tenant A chiếm 90 % đồ thị thì tìm cho tenant B (0,1 %) là đúng bài toán filter hẹp và tương quan ở mục 2. README pgvector nói thẳng rằng với index chung, tenant này có thể ảnh hưởng recall của tenant khác, và gợi ý list partitioning hoặc bảng riêng. [P1]

| Mô hình | Cách làm | Được | Mất |
|---|---|---|---|
| Chung index, lọc theo tenant | `WHERE tenant_id` | Đơn giản, tiết kiệm | Recall và p99 phụ thuộc hàng xóm; quên filter là lộ dữ liệu |
| Chung collection, đồ thị theo tenant | Qdrant: keyword index `is_tenant: true`, `payload_m: 16`, `m: 0` | Mỗi tenant một đồ thị con, dữ liệu gom cạnh nhau | Truy vấn xuyên tenant chậm [Q10] |
| Partition theo tenant | pgvector `PARTITION BY LIST`; Milvus partition key | Đồ thị nhỏ, xoá tenant rẻ | Nhiều partition là nhiều thứ phải quản |
| Bảng, collection, database riêng | Một đơn vị mỗi tenant | Cô lập mạnh nhất | Không lên được hàng chục nghìn tenant |

Giới hạn cụ thể:

- **Qdrant:** khuyên một collection với `is_tenant` thay vì nhiều collection; bậc tenant (1.16.0) cho phép đẩy tenant lớn sang shard riêng, tài liệu gợi ý ngưỡng khoảng 20 000 điểm và tối đa cỡ 1 000 shard riêng; `require_tenant_filter` (ghi 1.21.0) chặn request quên filter. [Q10]
- **Milvus:** mặc định tối đa 64 database, 65 536 collection, 1 024 partition; partition key phục vụ hàng triệu tenant trên mặc định 16 partition vật lý, cô lập chỉ ở mức logic. [M5]
- **PostgreSQL:** kết hợp Row Level Security để filter không phụ thuộc vào việc lập trình viên nhớ viết. RLS là một điều kiện lọc như mọi điều kiện khác, nên vẫn chịu đủ hành vi ở mục 2 ◇.

Thiết kế thực dụng: **lai**. Tenant lớn có partition hoặc shard riêng; đuôi dài các tenant nhỏ ở chung và được **quét chính xác** (vài nghìn vector thì exact vừa nhanh vừa đúng).

---

## 7. Đánh giá chất lượng

Có hai câu hỏi khác nhau, đừng gộp:

| | Câu hỏi | Ground truth | Đo bằng |
|---|---|---|---|
| **Tầng index** | ANN có tìm đúng thứ exact search sẽ tìm không? | Exact search trên cùng dữ liệu, cùng filter | recall@k |
| **Tầng truy hồi** | Kết quả có **liên quan** tới nhu cầu người dùng không? | Nhãn do người (hoặc phản hồi thật) | nDCG, MRR, precision/recall theo nhãn |

Recall@10 = 1,0 vẫn có thể cho kết quả vô dụng (model tệ, chunk tệ). Ngược lại, sửa model khi lỗi ở `ef_search` là phí công.

Đo recall tầng index trong pgvector, ngay trên production replica:

```sql
BEGIN;
SET LOCAL enable_indexscan = off;   -- exact
SELECT id FROM docs WHERE tenant_id = 42 ORDER BY embedding <=> $1 LIMIT 10;
ROLLBACK;
-- so với cùng câu lệnh khi index được dùng; luôn EXPLAIN để chắc plan đúng
```

`SET LOCAL enable_indexscan = off` không tắt Bitmap Index Scan, nên B-tree trên `tenant_id` vẫn dùng được cho phần lọc còn thứ tự khoảng cách được tính chính xác ◇. Engine riêng thường có tham số tương đương (Qdrant: `exact`). [Q6]

Thói quen tối thiểu:

- Một tập truy vấn cố định, lấy từ truy vấn thật, **chia lát** theo tenant lớn, tenant nhỏ, filter hẹp, filter rộng.
- Chạy định kỳ và sau mỗi lần: nâng phiên bản, đổi tham số, đợt xoá lớn, đổi model.
- Theo dõi trên production: **tỉ lệ truy vấn trả thiếu dòng so với `LIMIT`**. Đây là tín hiệu rẻ nhất của filter sụp.

---

## 8. Những vấn đề hóc búa

### 8.1 Trả rỗng mà dữ liệu vẫn có

- **Hiện tượng.** Người dùng của một tenant nhỏ thấy "không có kết quả".
- **Nguyên nhân.** ANN chọn ứng viên không biết filter (mục 2.1).
- **Hệ thống xử lý.** Iterative scan, filterable HNSW, ACORN, hoặc chuyển sang quét tập đã lọc. Mỗi cách có trần: ngân sách scan, cạnh chỉ cho field khai trước.
- **Cách đo.** Số dòng trả về so với `LIMIT`, chia theo tenant.
- **Xử lý.** B-tree hoặc payload index trên mọi cột filter; partial index hoặc partition cho giá trị nóng; exact cho tập nhỏ.

### 8.2 Filter tương quan làm benchmark nói dối

- **Hiện tượng.** Test với filter ngẫu nhiên rất đẹp, production chậm và sót.
- **Nguyên nhân.** Dữ liệu khớp nằm xa vùng truy vấn: đồ thị dẫn tới nơi toàn nút bị lọc (mục 2.4, dòng cuối).
- **Giới hạn.** Không có tham số nào sửa được cho mọi phân bố.
- **Cách đo.** Benchmark bằng **đúng** filter và truy vấn thật, không bằng cột ngẫu nhiên.
- **Xử lý.** Đưa thuộc tính đó thành ranh giới vật lý (partition, shard, đồ thị theo tenant).

### 8.3 Planner tối ưu độ trễ, không tối ưu recall

- **Hiện tượng.** Cùng một truy vấn, sau `ANALYZE` hoặc khi dữ liệu lớn lên, kết quả khác hẳn.
- **Nguyên nhân.** PostgreSQL chọn giữa ANN (xấp xỉ) và B-tree + sort (chính xác) theo chi phí. Hai plan **không tương đương ngữ nghĩa**, điều hiếm gặp với index thông thường.
- **Cách đo.** `auto_explain` để biết plan nào đang chạy.
- **Xử lý.** Với truy vấn cần đúng tuyệt đối trên tập nhỏ, ép rõ ràng: lọc trong CTE `MATERIALIZED` rồi `ORDER BY` khoảng cách.

### 8.4 Hợp nhất che mất nguồn hỏng

- **Hiện tượng.** Một nhánh của hybrid trả rỗng hoặc trả rác (tokenizer sai ngôn ngữ, model query khác model index) nhưng hệ vẫn "có kết quả".
- **Nguyên nhân.** RRF vẫn ra một danh sách hợp lệ từ một nguồn duy nhất.
- **Cách đo.** Log đóng góp từng nhánh trong top-k; cảnh báo khi một nhánh về gần 0.
- **Xử lý.** Đánh giá từng nhánh riêng trước khi đánh giá kết quả hợp nhất. Với tiếng Việt, kiểm tra cách tách từ và bỏ dấu của full-text ◇.

### 8.5 Query và index lệch model

- **Hiện tượng.** Chất lượng rớt về gần ngẫu nhiên ngay sau một lần deploy.
- **Nguyên nhân.** Service embed query bằng model mới trong khi index còn vector model cũ. Cùng số chiều nên database không phát hiện được.
- **Xử lý.** Lưu `model_id` cạnh vector và trong cấu hình đọc; từ chối truy vấn khi lệch. Coi (model, phiên bản, tiền xử lý, chuẩn hoá) là một phần của **schema**.

### 8.6 Nhất quán sau ghi

- **Hiện tượng.** Vừa upload tài liệu, tìm không thấy; vừa xoá, vẫn thấy.
- **Nguyên nhân.** Pipeline embedding là bất đồng bộ; engine segment còn thêm bước dựng index, và `indexed_only` có thể giấu tạm điểm mới. [Q4] IVF hay HNSW trong pgvector thì theo MVCC, độ trễ chỉ nằm ở pipeline.
- **Cách đo.** Độ trễ từ commit nguồn tới lúc tìm thấy, p99.
- **Xử lý.** Xoá và thu hồi quyền phải được **kiểm ở lúc trả kết quả** bằng nguồn sự thật, không đợi index đuổi kịp.

---

## 9. Phòng thí nghiệm

> [!info] Đã chạy thật
> 2026-12-23, máy ảo 2 vCPU dùng chung. Mục 2.4: **faiss-cpu 1.16.1**, **hnswlib 0.8.0**, 200 000 vector. Mục 2.5: **PostgreSQL 16.16 + pgvector 1.0.0**, 100 000 vector. Dữ liệu tổng hợp 200 cụm, 128 chiều. Ví dụ RRF mục 3 được tính bằng script. **Chưa chạy:** Qdrant, Milvus, hybrid trên corpus thật, quy trình đổi model, đo nDCG. Câu SQL hybrid ở 3.4 là mẫu, chưa chạy trong lab.

**Lab 1 — ba chiến lược lọc (hnswlib):**

```python
import hnswlib, numpy as np
p = hnswlib.Index("l2", 128); p.init_index(N, M=16, ef_construction=100); p.add_items(xb, np.arange(N))
match = rng.random(N) < 0.01                      # thử thêm: filter theo cụm (tương quan)
# post-filter
p.set_ef(100); I, _ = p.knn_query(xq, k=100); post = [[i for i in row if match[i]][:10] for row in I]
# duyệt tới đủ: đánh dấu xoá mọi điểm không khớp
for i in np.where(~match)[0]: p.mark_deleted(int(i))
p.set_ef(40); aware, _ = p.knn_query(xq, k=10)
```

**Lab 2 — trong pgvector:**

```sql
SET enable_seqscan = off;
SET hnsw.iterative_scan = off;            -- rồi strict_order, relaxed_order
SELECT id FROM items WHERE sel < 10 ORDER BY embedding <-> $1 LIMIT 10;   -- sel trong [0,1000)
SET enable_seqscan = on;
CREATE INDEX ON items (sel); ANALYZE items;   -- xem planner đổi plan ở mức nào
```

Tắt auto-prepare của driver khi đổi GUC giữa các lần đo, nếu không plan cũ bị dùng lại.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Tăng `ef_search` là chữa được filter?"
> Cần `ef_search` cỡ `k / s`, và pgvector giới hạn 1 000. Ở `s` = 0,1 % không đủ. [P3]

> [!question]- "Pre-filter luôn chậm?"
> Với filter hẹp nó là cách nhanh nhất **và** đúng nhất: 0,011 ms so với 4,7 ms ở 1 % trong lab.

> [!question]- "Hybrid luôn tốt hơn vector thuần?"
> Chỉ khi cả hai nhánh đều có tín hiệu. Phải đo trên tập có nhãn của bạn.

> [!question]- "Cùng số chiều thì đổi model không cần reindex?"
> Không. Toạ độ của hai model không so được với nhau.

> [!question]- "Filter theo tenant là đủ cô lập?"
> Đủ cho dữ liệu nếu không quên; không đủ cho recall và độ trễ.

> [!question]- "Recall của index cao nghĩa là tìm kiếm tốt?"
> Nó chỉ nói ANN giống exact. Exact trên embedding kém vẫn kém.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. `ef_search = 40`, iterative tắt, filter giữ 5 %, filter độc lập với vector. `LIMIT 10` trả trung bình mấy dòng?
> `40 × 0,05 = 2` dòng.

> [!question]- Câu 2. Vì sao filter tương quan khó hơn filter ngẫu nhiên cùng selectivity?
> Nút khớp không nằm quanh truy vấn theo tỉ lệ `s`; vùng gần truy vấn có thể không có nút khớp nào, nên phải duyệt rất xa mới tới.

> [!question]- Câu 3. `k = 60`. Tài liệu A hạng 1 ở một danh sách, vắng ở danh sách kia; B hạng 50 ở cả hai. Ai cao hơn?
> A: 1/61 ≈ 0,0164. B: 2/110 ≈ 0,0182. B thắng. RRF thưởng sự đồng thuận.

> [!question]- Câu 4. Vì sao không backfill vector model mới đè lên cột cũ rồi để index tự cập nhật?
> Trong lúc backfill, đồ thị chứa hai không gian trộn lẫn: cạnh và khoảng cách vô nghĩa, truy vấn của cả hai model đều sai. Ngoài ra mỗi update là một lần xoá và chèn vào HNSW.

> [!question]- Câu 5. Tenant có 3 000 vector trong bảng 50 triệu. Chọn chiến lược gì?
> B-tree trên `tenant_id` rồi quét chính xác 3 000 vector: đúng tuyệt đối và nhanh, không cần đồ thị.

> [!question]- Câu 6. Kể một chỉ số production rẻ để phát hiện filtered search sụp.
> Tỉ lệ truy vấn trả ít dòng hơn `LIMIT`, chia theo tenant và loại filter.

---

## 12. Checklist thực hành

- [ ] Mọi cột filter có index có cấu trúc (B-tree hoặc payload index), tạo trước khi nạp dữ liệu nếu engine yêu cầu.
- [ ] Biết selectivity thấp nhất và filter tương quan nhất trong production, đã benchmark đúng chúng.
- [ ] Theo dõi số dòng trả về so với `LIMIT`.
- [ ] Hybrid: filter áp ở cả hai nhánh, biết `k` và quy ước đếm hạng, đo từng nhánh.
- [ ] `model_id` được lưu cùng vector và kiểm ở đường đọc.
- [ ] Có runbook đổi model: ghi đôi, backfill, đánh giá, chuyển, quay lại.
- [ ] Sửa tài liệu xoá sạch chunk cũ.
- [ ] Đa tenant: quyết định rõ mô hình, có đường tách tenant lớn.
- [ ] Bộ truy vấn đánh giá chạy định kỳ, chia lát theo tenant và filter.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall]] · [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN]] · [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| pgvector: filtering, partial index, partition, iterative scan, đa tenant ảnh hưởng recall, hybrid với full-text | P1 |
| Iterative bật mặc định ở 1.0.0 | P2 |
| Giới hạn `ef_search` 1 000 | P3 |
| Qdrant: query planner, filterable HNSW, ACORN, sparse index | Q2 |
| `indexed_only` và độ tươi | Q4 |
| Tham số `exact` | Q6 |
| Ngưỡng percolation | Q7 |
| Prefetch, RRF, DBSF, `idf` | Q8 |
| Alias nguyên tử, named vector | Q9 |
| Đa tenant trong Qdrant | Q10 |
| Milvus: filtered search; đa tenant | M4, M5 |
| ACORN | A1 |
| RRF gốc, `k = 60` | R1 |
| Mọi số đo mục 2.4, 2.5 và ví dụ RRF | Tôi chạy trực tiếp ngày 2026-12-23 |

### Danh mục nguồn

- **P1** — pgvector README: https://raw.githubusercontent.com/pgvector/pgvector/master/README.md
- **P2** — pgvector CHANGELOG: https://raw.githubusercontent.com/pgvector/pgvector/master/CHANGELOG.md
- **P3** — Mã nguồn pgvector tag `v1.0.0`: https://github.com/pgvector/pgvector
- **Q1** — Qdrant changelog: https://qdrant.tech/changelog/
- **Q2** — Qdrant, *Indexing*: https://qdrant.tech/documentation/concepts/indexing/
- **Q4** — Qdrant, *Optimizer*: https://qdrant.tech/documentation/concepts/optimizer/
- **Q6** — Qdrant, *Search*: https://qdrant.tech/documentation/concepts/search/
- **Q7** — Qdrant, *Filtrable HNSW* (bài viết mô tả thiết kế năm 2019): https://qdrant.tech/articles/filtrable-hnsw/
- **Q8** — Qdrant, *Hybrid Queries*: https://qdrant.tech/documentation/concepts/hybrid-queries/
- **Q9** — Qdrant, *Collections*: https://qdrant.tech/documentation/concepts/collections/
- **Q10** — Qdrant, *Multitenancy*: https://qdrant.tech/documentation/guides/multiple-partitions/
- **M1** — Milvus release notes: https://milvus.io/docs/release_notes.md
- **M4** — Milvus, *Filtered Search*: https://milvus.io/docs/filtered-search.md
- **M5** — Milvus, *Multi-tenancy*: https://milvus.io/docs/multi_tenancy.md
- **A1** — Patel và cộng sự, *ACORN*: https://arxiv.org/abs/2403.04871
- **R1** — Cormack, Clarke, Büttcher, *Reciprocal Rank Fusion*: https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf

> Lưu ý trung thực: (1) Dữ liệu lab tổng hợp; độ trễ đo trên máy dùng chung, chỉ nên đọc theo tỉ lệ. (2) "Duyệt tới đủ" ở 2.4 là **mô phỏng** bằng `mark_deleted` của hnswlib, không phải cài đặt filtered search của một engine nào. (3) Các điểm đánh dấu ◇ (điểm yếu của embedding với chuỗi chính xác, `ts_rank_cd` so với BM25, RLS, hành vi của `enable_indexscan` với bitmap scan, tách từ tiếng Việt) là kiến thức nền chưa đối chiếu trong đợt này. (4) Quy trình đổi model, chunk theo version và thiết kế đa tenant lai là thực hành kỹ thuật chung, không lấy từ tài liệu của hệ nào. (5) Không chạy Qdrant và Milvus.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|VEC-03 pgvector so với engine chuyên dụng: page, MVCC, WAL và segment]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|VEC-03 pgvector so với engine chuyên dụng: page, MVCC, WAL và segment]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
