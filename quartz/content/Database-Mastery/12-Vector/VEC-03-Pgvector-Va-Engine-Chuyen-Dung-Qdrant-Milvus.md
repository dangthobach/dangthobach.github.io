---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, vector-database, pgvector, postgresql, qdrant, milvus, hnsw, mvcc, vacuum, wal, learning]
aliases: [pgvector internals, pgvector vs Qdrant, pgvector vs Milvus, HNSW MVCC VACUUM, halfvec sparsevec bit, iterative index scan]
---

# VEC-03 — pgvector so với engine chuyên dụng: page, MVCC, WAL và segment

> **Bài này dành cho ai?** Bạn vững PostgreSQL và đang phân vân: thêm extension `vector` là đủ, hay phải dựng Qdrant/Milvus. Câu trả lời không nằm ở bảng benchmark mà ở việc hai kiến trúc **đặt đồ thị ở đâu, sửa nó lúc nào và ai trả chi phí**. Bài này mở page layout của pgvector, đường đi của một lệnh ghi và một lần VACUUM, rồi đối chiếu với kiến trúc segment.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Vector. Thuật toán HNSW, IVF và quantization ở [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một nút HNSW của pgvector gồm những tuple nào, và một page 8 kB chứa được mấy nút?
> 2. Vì sao `UPDATE` một cột **không liên quan** tới vector vẫn có thể phải trả giá của HNSW?
> 3. `DELETE` rồi chưa `VACUUM` thì truy vấn vector thấy gì, và `VACUUM` phải làm những việc gì trên đồ thị?
> 4. `halfvec`, `bit`, `sparsevec` tiết kiệm được gì, với giới hạn số chiều nào?
> 5. Segment bất biến của Qdrant/Milvus giải quyết vấn đề nào của "một đồ thị sửa tại chỗ", và đẻ ra vấn đề nào?
> 6. Khi nào PostgreSQL là đủ, và dấu hiệu nào cho biết đã hết đủ?

> [!summary] TL;DR (8 dòng)
> 1. pgvector là **một index access method** bình thường: đồ thị HNSW nằm trong page 8 kB, đi qua shared buffers, WAL, replication và PITR như B-tree.
> 2. Mỗi nút gồm một **element tuple** (chứa bản sao vector và tối đa 10 TID) và một **neighbor tuple** (danh sách láng giềng).
> 3. Index không biết gì về MVCC. Nó trả TID; heap mới quyết định dòng nào nhìn thấy được.
> 4. `DELETE` không chạm vào đồ thị. `VACUUM` mới gỡ TID, **vá đồ thị** rồi đánh dấu chỗ trống; file index không co lại.
> 5. `UPDATE` không HOT chèn lại TID vào HNSW, kể cả khi vector không đổi.
> 6. Từ pgvector 1.0, **iterative index scan** bật mặc định: thiếu kết quả thì quay lại đồ thị lấy thêm, trong một ngân sách giới hạn.
> 7. Qdrant/Milvus chia dữ liệu thành **segment**: ghi vào phần chưa index, dựng index nền, xoá bằng đánh dấu, dọn bằng dựng lại segment.
> 8. PostgreSQL đủ khi index vừa RAM, tải ghi vừa phải và bạn cần giao dịch, JOIN, filter SQL. Hết đủ khi dựng, vacuum hoặc bộ nhớ của **một** đồ thị trở thành nút thắt.

---

## 0. Ẩn dụ: sổ mục lục viết tay và thư viện nhập sách theo lô

- **pgvector là một cuốn mục lục duy nhất, sửa trực tiếp.** Sách mới về thì lật đúng trang, chèn dòng, sửa các dòng "xem thêm" liên quan. Sách bị huỷ thì mục lục vẫn ghi, tới đợt kiểm kê mới gạch đi và nối lại các dòng "xem thêm". Ưu điểm: mục lục luôn khớp với kho.
- **Engine segment là mỗi lô sách một cuốn mục lục riêng.** Sách vừa về để trên xe đẩy (chưa có mục lục, ai tìm thì lục cả xe). Đủ một lô thì in mục lục cho lô đó và không sửa nữa. Sách huỷ thì dán tem; lô nhiều tem quá thì in lại. Tìm sách phải tra **mọi** cuốn rồi gộp.

---

## 1. Phiên bản đang nói tới

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> | Hệ | Phiên bản mới nhất thấy được | Điểm đáng chú ý |
> |---|---|---|
> | pgvector | 1.0.0 (2026-12-08) | Iterative scan HNSW bật mặc định; `ivfflat.probes` mặc định `sqrt(lists)`; async I/O cho index; tiến trình vacuum; bỏ PostgreSQL 13 và 14. [P2] |
> | pgvector nhánh 0.8 | 0.8.7 (2026-10-01) | 0.8.3 sửa khả năng hỏng index HNSW khi vacuum. [P2] |
> | Qdrant | v1.20.3 (2026-12-01) theo changelog | 1.20.3 sửa lỗi mất dữ liệu; 1.20.2 đưa HNSW cổ điển trở lại làm mặc định. Một số trang docs nói tới tính năng "v1.21.0". [Q1] |
> | Milvus | 3.0.8 (2026-12-16) | 3.0.6 sửa lỗi truy vấn có thể bỏ sót dòng. [M1] |
>
> Nếu còn chạy pgvector dưới 0.8.3, đọc kỹ CHANGELOG trước khi làm gì khác: lỗi hỏng index khi vacuum là loại lỗi không tự lộ ra.

---

## 2. pgvector cất HNSW trong page như thế nào

![[Database-Mastery/assets/dbm-vec-03-pgvector-hnsw-trong-page.svg]]

### 2.1 Bố cục

Theo mã nguồn tag `v1.0.0` [P3]:

- **Block 0 là meta page:** `magicNumber`, `version`, `dimensions`, `m`, `efConstruction`, vị trí entry point (`entryBlkno`, `entryOffno`, `entryLevel`) và `insertPage` (chỗ bắt đầu tìm chỗ trống khi chèn).
- **Từ block 1 là element page**, nối nhau bằng `nextblkno` trong phần special của page.
- **`HnswElementTupleData`:** `type`, `level`, `deleted`, `version`, `heaptids[10]`, `neighbortid`, rồi chính **dữ liệu vector**.
- **`HnswNeighborTupleData`:** `type`, `version`, `count`, mảng `indextids` cỡ `(level + 2) × m` con trỏ. Con số `level + 2` là vì tầng 0 được `2m` chỗ, mỗi tầng trên được `m` chỗ.

Ba hệ quả:

1. **Vector được chép vào index.** Index lớn hơn phần vector trong heap, không nhỏ hơn. Đổi lại, tính khoảng cách không phải đọc heap.
2. **"Con trỏ cạnh" là TID trong index** (block, offset). Đi một bước trên đồ thị là một lần lấy buffer: pin, lock chia sẻ, đọc tuple. Đây là phần chi phí mà thư viện thuần RAM không có.
3. **Vector giống hệt nhau dùng chung một nút.** Khi chèn, `FindDuplicateOnDisk` so sánh từng byte (`datumIsEqual`) với các láng giềng gần nhất; trùng thì chỉ thêm TID vào `heaptids`, tối đa 10, hết chỗ mới tạo nút mới. [P3]

### 2.2 Tính kích thước trước khi dựng

Với `vector(d)`, dữ liệu chiếm `8 + 4d` byte. Cho `d = 128`, `m = 16`, nút ở tầng 0:

```
element  = 4 (đầu) + 60 (heaptids) + 6 (neighbortid) + 2 (đệm) + 520 (vector) = 592 B
neighbor = 4 (đầu) + 32 × 6 (con trỏ), làm tròn MAXALIGN                   = 200 B
thêm 2 line pointer × 4 B                                                   =   8 B
tổng ≈ 800 B  →  10 nút mỗi page 8 kB  →  khoảng 10 000 page cho 100 000 vector
```

Đo thật: **10 165 page = 83,3 MB** (833 byte mỗi vector), trong khi bảng heap chỉ 58,8 MB.

Công thức này có **bậc thang**, vì một nút không bị cắt ngang hai page. Áp cùng phép tính cho số chiều phổ biến (◇ đây là suy từ công thức, tôi chỉ đo ở 128 chiều):

| Kiểu | `d` | element + neighbor | Nút mỗi page | Byte index mỗi vector |
|---|---|---|---|---|
| `vector` | 768 | khoảng 3,36 kB | 2 | khoảng 4 kB |
| `vector` | 1536 | khoảng 6,4 kB | 1 | khoảng 8 kB |
| `halfvec` | 1536 | khoảng 3,36 kB | 2 | khoảng 4 kB |

Ở 1536 chiều, mỗi page bỏ phí gần 1,8 kB, và chuyển sang `halfvec` giảm index đi một nửa.

### 2.3 Các kiểu dữ liệu và giới hạn

| Kiểu | Lưu trữ | Số chiều lưu được | Số chiều index được (HNSW) |
|---|---|---|---|
| `vector` | `4d + 8` byte | tới 16 000 | tới 2 000 |
| `halfvec` | `2d + 8` byte | tới 16 000 | tới 4 000 |
| `bit` | `d/8 + 8` byte | | tới 64 000 |
| `sparsevec` | `8 × nnz + 16` byte | tới 16 000 phần tử khác 0 | tới 1 000 phần tử khác 0 |

Nguồn: README. [P1] Giới hạn 2 000 chiều của `vector` là giới hạn của **index**, sinh ra từ việc một nút phải nằm trọn trong một page. Model 3072 chiều vì thế phải đi qua `halfvec`, `binary_quantize` hoặc cắt chiều (subvector) bằng expression index:

```sql
CREATE INDEX ON docs USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);
-- truy vấn phải viết đúng biểu thức thì planner mới dùng index
SELECT id FROM docs ORDER BY embedding::halfvec(3072) <=> $1::halfvec(3072) LIMIT 10;
```

Hai điều dễ quên: index chỉ được dùng cho dạng `ORDER BY <toán tử khoảng cách> ... LIMIT` theo chiều tăng dần; vector `NULL`, và vector 0 với cosine, không được đưa vào index. [P1]

**Số đo** (69 846 dòng, 128 chiều, `ef_search = 40`, `LIMIT 10`):

| Index | Dựng | WAL lúc dựng | Kích thước | B/vector | recall@10 | ms |
|---|---|---|---|---|---|---|
| HNSW `vector` | 10,0 s | 56,8 MB | 58,2 MB | 833 | 0,999 | 0,52 |
| HNSW `halfvec` | 11,6 s | 38,8 MB | 39,8 MB | 570 | 0,998 | 0,85 |
| HNSW `bit`, không rerank | 13,5 s | 21,9 MB | 22,3 MB | 319 | 0,375 | 0,65 |
| `bit` + rerank top-40 | | | | | 0,736 | 0,75 |
| `bit` + rerank top-200 | | | | | 0,994 | 1,78 |
| IVFFlat `lists = 100`, `probes` mặc định | 0,6 s | 37,9 MB | 38,6 MB | 553 | 1,000 | 2,17 |

Dòng `bit` rơi xuống 0,375 vì chỉ có 128 bit (xem VEC-02 mục 4.3). Rerank làm bằng SQL:

```sql
SELECT id FROM (
  SELECT id, embedding FROM items
  ORDER BY binary_quantize(embedding)::bit(128) <~> binary_quantize($1::vector) LIMIT 200
) c ORDER BY embedding <-> $1::vector LIMIT 10;
```

### 2.4 IVFFlat trong page

IVFFlat lưu danh sách centroid (mỗi mục có `startPage`, `insertPage`, `center`) và mỗi list là một chuỗi page. `lists` mặc định 100, tối đa 32 768; k-means lúc dựng chạy trên mẫu lấy kiểu reservoir sampling. [P3] Nó dựng nhanh và xoá rẻ, nhưng centroid cố định từ lúc dựng.

---

## 3. MVCC, VACUUM và WAL

![[Database-Mastery/assets/dbm-vec-03-mvcc-vacuum-vong-doi.svg]]

### 3.1 Đường ghi

`INSERT` ghi tuple vào heap, rồi `hnswinsert` chạy đúng Algorithm 1 của HNSW **trên page**: tìm láng giềng với `ef_construction`, tìm chỗ cho hai tuple mới, ghi chúng, rồi sửa neighbor tuple của từng láng giềng. [P3] Một lần chèn vì thế làm bẩn nhiều page nằm rải rác.

Về khoá: inserter lấy một lock cấp index (`HNSW_UPDATE_LOCK`) ở chế độ **share**, nên nhiều inserter chạy song song. Chỉ khi nút mới có tầng cao hơn entry point hiện tại, nó nhả ra và lấy lại ở chế độ **exclusive** để đổi entry point. [P3]

**Không có index-only scan và không có parallel index scan:** access method khai `amcanreturn = NULL` và `amcanparallel = false`; dựng index thì song song được (`amcanbuildparallel = true`). [P3]

### 3.2 WAL

- **Lúc dựng:** pgvector không ghi WAL từng bước. Dựng xong mới ghi toàn bộ các page của index một lượt bằng `log_newpage_range`. [P3] Số đo khớp: index 83,2 MB sinh 81,4 MB WAL.
- **Lúc chèn và vacuum:** dùng **generic WAL**. Cơ chế này ghi phần chênh lệch theo byte của từng page (hoặc full-page image), mỗi bản ghi phủ một số page giới hạn, và **logical decoding bỏ qua** nó. [G1]

Hệ quả cho replication: physical standby phát lại được index y hệt; logical replication chỉ chở dữ liệu bảng, subscriber tự dựng và tự duy trì đồ thị của nó (đồ thị sẽ khác, vì thứ tự chèn khác). Bảng `UNLOGGED` không sinh WAL. [G1]

Số đo: cập nhật 5 000 vector **sang giá trị mới** mất 14,2 s, 52 417 bản ghi, 9,6 MB WAL (khoảng 1,9 kB và 2,8 ms mỗi dòng, gồm cả heap).

### 3.3 DELETE: đồ thị không biết gì

`DELETE` chỉ đặt `xmax` trên heap tuple. Nút HNSW còn nguyên, vẫn trỏ tới tuple chết. Khi truy vấn, index trả TID như cũ, executor đọc heap và bỏ dòng không nhìn thấy được. Tuple chết vì thế **ăn vào ngân sách `ef_search`**: với `ef_search = 40` mà 80 % ứng viên đã chết thì một lượt quét chỉ còn khoảng 8 dòng.

Số đo: xoá 30 % của 100 000 dòng, tắt autovacuum. Index không đổi kích thước; `LIMIT 10` vẫn đủ 10 dòng ở cả `iterative_scan = off` lẫn `strict_order`, recall 0,97. Ở tỉ lệ này 40 ứng viên còn dư chỗ.

### 3.4 VACUUM: vá đồ thị

`hnswbulkdelete` chạy năm lượt [P3]:

1. **RemoveHeapTids:** gỡ TID chết khỏi mọi element. Nút hết TID trở thành nút chờ xoá.
2. **RepairGraph:** nút còn sống nào đang trỏ tới nút chờ xoá thì được **tìm láng giềng lại**, tức gần như chèn lại.
3. **RepairDeleting:** sửa cả các nút đang chờ xoá, để lượt tìm kiếm đang đi qua chúng vẫn thoát ra được.
4. **ConfirmRepaired:** rà lại, không còn ai cần sửa.
5. **MarkDeleted:** chờ các scan đang chạy (qua `HNSW_SCAN_LOCK`) rồi mới đặt cờ `deleted`. Chỗ này được lần chèn sau tái dùng; tuple có số `version` để con trỏ cũ không nhận nhầm nút mới.

Đây chính là câu trả lời của pgvector cho việc bài báo HNSW không định nghĩa xoá. Cái giá là CPU: lượt 2 tỉ lệ với số nút bị ảnh hưởng, mà với 30 % nút chết thì gần như mọi nút đều có láng giềng chết.

Số đo, hai lần chạy:

| | Lần A | Lần B |
|---|---|---|
| Bối cảnh | Xoá 30 % của 100 000 | Như A, nhưng trước đó đã cập nhật 5 000 vector sang giá trị mới |
| Dựng index ban đầu | 18,9 s | 26,9 s |
| `VACUUM` | 68 s, 150 MB WAL | 97 s, 187 MB WAL |
| Kích thước index trước khi update → sau vacuum | 83,3 → 83,3 MB | 83,2 → 87,4 MB |
| `REINDEX` sau đó | | 9 s, 57 MB WAL, còn 58,1 MB |

87,4 MB của lần B là do 5 000 nút mới sinh ra từ bước update (5 000 × khoảng 833 B), không phải do vacuum làm phình. Máy lab dùng chung nên thời gian dao động nhiều, nhưng tương quan rõ: **vacuum chậm hơn dựng lại nhiều lần**. README khuyên đúng như vậy: vacuum HNSW có thể lâu, chạy `REINDEX INDEX CONCURRENTLY` trước rồi `VACUUM` sau thì nhanh hơn. [P1]

---

## 4. Iterative index scan

Index ANN trả một tập ứng viên cỡ `ef_search` rồi mới tới lượt `WHERE` và visibility lọc bớt. Trước 0.8.0, lọc mạnh nghĩa là trả thiếu dòng. Iterative scan (từ 0.8.0) cho phép **quay lại đồ thị lấy thêm** từ chỗ đã dừng, cho tới khi đủ `LIMIT` hoặc hết ngân sách. [P1][P2]

| Tham số | Mặc định 1.0.0 | Ý nghĩa |
|---|---|---|
| `hnsw.iterative_scan` | `strict_order` | `off`, `strict_order` (đúng thứ tự khoảng cách), `relaxed_order` (có thể lệch thứ tự nhẹ, recall tốt hơn) |
| `hnsw.max_scan_tuples` | 20 000 | Trần gần đúng số tuple được thăm thêm; không áp lên lượt quét đầu |
| `hnsw.scan_mem_multiplier` | 1 | Trần bộ nhớ của scan, bằng bội số của `work_mem` |
| `ivfflat.iterative_scan`, `ivfflat.max_probes` | xem README | Tương tự cho IVFFlat, theo kiểu mở thêm list |

[P1][P3]

Scan dừng khi chạm `max_scan_tuples` **hoặc** khi bộ nhớ (chủ yếu là tập nút đã thăm) vượt `work_mem × multiplier`. [P3] Tăng một trong hai mà quên cái kia thì không có tác dụng.

Ảnh hưởng tới filtered search được đo đầy đủ ở VEC-04. Tóm tắt: với filter giữ lại 1 % dòng, `off` trả trung bình 0,4 dòng trên 10, `strict_order` trả đủ với recall 0,90.

**Bẫy nâng cấp lên 1.0.** Truy vấn có **ngưỡng khoảng cách** trong `WHERE` có thể chậm đi nhiều khi iterative bật:

```sql
-- rủi ro: khi số dòng thoả ngưỡng ít hơn LIMIT, scan cứ đi tiếp tới hết ngân sách
SELECT * FROM items WHERE embedding <-> $1 < 5 ORDER BY embedding <-> $1 LIMIT 10;

-- README đề xuất: lấy top-k trước, lọc ngưỡng ở ngoài CTE MATERIALIZED
WITH nearest AS MATERIALIZED (
  SELECT id, embedding <-> $1 AS distance FROM items ORDER BY distance LIMIT 10
) SELECT * FROM nearest WHERE distance < 5 ORDER BY distance;
```

Cách khác là `ALTER DATABASE ... SET hnsw.iterative_scan = off`. [P1]

---

## 5. Engine chuyên dụng: segment

![[Database-Mastery/assets/dbm-vec-03-segment-vs-postgres.svg]]

### 5.1 Qdrant

Một collection chia thành shard, mỗi shard chia thành **segment**. Mỗi segment tự có kho vector, kho payload, index và bảng ánh xạ id. [Q5]

- **Segment appendable** nhận ghi mới. Segment **non-appendable** chỉ cho đọc và xoá. Luôn có ít nhất một segment appendable. [Q5]
- **WAL trước:** mỗi thao tác được đánh số tuần tự; mỗi point nhớ phiên bản đã áp dụng nên thao tác cũ phát lại bị bỏ qua. [Q5]
- **Optimizer nền** [Q4]:
  - *Indexing:* segment vượt `indexing_threshold_kb` (mặc định 10 000) mới được dựng HNSW; dưới ngưỡng thì quét thẳng.
  - *Vacuum:* segment có tỉ lệ điểm đã xoá vượt ngưỡng thì được dựng lại.
  - *Merge:* gộp segment nhỏ để giữ số segment quanh mục tiêu.
- **Trong lúc tối ưu**, segment cũ được bọc bằng proxy: vẫn đọc được, thay đổi đổ vào một segment copy-on-write, nên không chặn truy vấn. [Q4]
- **Bộ nhớ:** vector có thể mmap, payload mặc định ở tầng đĩa, còn giá trị của field có index nằm trong RAM. [Q5]

Cái giá lộ ra ở **độ tươi**: dữ liệu vừa ghi nằm trong phần chưa index. Tìm nó thì quét thẳng (chậm khi lô lớn); bật `indexed_only` để giữ độ trễ thì điểm mới có thể tạm thời "biến mất" khỏi kết quả trong lúc đang tối ưu. [Q4][Q6]

### 5.2 Milvus

Milvus 3.0 tách hẳn các vai [M2]:

- **Proxy** không trạng thái nhận request; **Coordinator** (một bản active) điều phối.
- **Streaming Node** giữ WAL, phục vụ truy vấn trên *growing segment* và đóng (seal) segment.
- **Data Node** làm compaction và dựng index trên *sealed segment*.
- **Query Node** nạp sealed segment từ object storage để phục vụ.
- Hạ tầng phụ thuộc: etcd cho metadata, object storage (MinIO, S3, Azure), và WAL trên Kafka, Pulsar hoặc Woodpecker.

Một lệnh insert đi: Streaming Node → WAL → đã tìm được → segment được seal → Data Node dựng index → Query Node nạp. Kết quả tìm kiếm được rút gọn dần ở từng cấp. [M2] Mỗi loại index ghép từ cấu trúc, quantization và refiner tuỳ chọn; tài liệu ước lượng cho 1 triệu vector 128 chiều: IVF-PQ khoảng 11 MB, IVF-SQ8 131 MB, IVF-FLAT 515 MB, HNSW 640 MB. [M3]

Kiến trúc này co giãn được từng vai, đổi lại bạn vận hành một hệ phân tán với ít nhất ba hạ tầng phụ.

### 5.3 Đối chiếu

| Khía cạnh | pgvector | Qdrant / Milvus |
|---|---|---|
| Đơn vị đồ thị | Một đồ thị cho một index (một bảng hoặc partition) | Một đồ thị mỗi segment |
| Ghi | Sửa đồ thị ngay trong giao dịch | Ghi log và segment đang ghi, index sau |
| Đọc sau ghi | Theo MVCC của PostgreSQL | Tuỳ cấu hình nhất quán và trạng thái index |
| Xoá | MVCC, rồi VACUUM vá đồ thị | Đánh dấu, rồi dựng lại segment |
| Filter | Planner chọn giữa B-tree và ANN; iterative scan | Index payload và đồ thị thiết kế chung |
| Giao dịch, JOIN | Có | Không (theo nghĩa của PostgreSQL) |
| Scale ngang | Replica đọc; sharding qua Citus hoặc công cụ ngoài [P1] | Shard có sẵn |

---

## 6. Khi nào PostgreSQL là đủ

**Đủ khi phần lớn các điều sau đúng:**

- Index (ước theo mục 2.2) vừa RAM của máy, còn chỗ cho dữ liệu nghiệp vụ. README nói index không bắt buộc phải nằm gọn trong bộ nhớ [P1], nhưng độ trễ khi tràn là chuyện khác (VEC-02 mục 7.5).
- Dựng lại index xong trong cửa sổ chấp nhận được.
- Tải cập nhật vector vừa phải so với khả năng chèn (mỗi dòng vài ms trong lab nhỏ này).
- Cần vector **nhất quán giao dịch** với dữ liệu gốc, cần JOIN, phân quyền theo dòng, backup và PITR chung.

**Cân nhắc engine riêng khi:**

- Hàng trăm triệu vector trở lên, cần quantization sâu, mmap hoặc index trên đĩa.
- Tải ghi liên tục làm autovacuum và WAL của cả cluster nghiệp vụ bị ảnh hưởng.
- Cần scale tìm kiếm độc lập với OLTP.
- Filter và multi-tenant phức tạp mà planner cộng iterative scan không đạt recall hay độ trễ.

Có một bậc trung gian hay bị bỏ qua: **PostgreSQL riêng cho vector** (instance khác, đồng bộ bằng logical replication hoặc CDC). Vẫn SQL, vẫn công cụ cũ, nhưng cô lập được tài nguyên.

---

## 7. Những vấn đề hóc búa

### 7.1 Cập nhật cột chẳng liên quan cũng trả giá HNSW

- **Hiện tượng.** `UPDATE orders SET status = ...` chậm gấp nhiều lần sau khi bảng có thêm cột `embedding` và index HNSW.
- **Nguyên nhân.** MVCC ghi phiên bản dòng mới với TID mới. Nếu không làm được HOT (page hết chỗ, hoặc cột bị sửa nằm trong một index nào đó), **mọi index** phải nhận TID mới, kể cả HNSW. Với HNSW điều đó nghĩa là một lượt tìm trên đồ thị để phát hiện vector trùng, rồi thêm TID vào nút cũ; quá 10 TID thì tạo nút mới. [P3]
- **Số đo.** 3 500 dòng, bảng đầy page (0 HOT): 1,96 s khi có HNSW, 0,02 s khi không có. Với `fillfactor = 70`, 5 000 dòng: 2 000 HOT, khoảng 1,0 s; thêm B-tree trên chính cột bị sửa thì 0 HOT, 2,7 s.
- **Giới hạn.** `fillfactor` chỉ giúp khi page còn chỗ; sau nhiều lần cập nhật chỗ đó cũng cạn.
- **Cách đo.** `n_tup_hot_upd / n_tup_upd` trong `pg_stat_user_tables`; `EXPLAIN (ANALYZE, WAL, BUFFERS)`.
- **Xử lý.** Tách vector sang bảng riêng `item_embeddings(item_id, model, embedding)`, chỉ ghi khi nội dung đổi. Đây là thay đổi schema rẻ nhất và hiệu quả nhất. Hạ `fillfactor` là biện pháp phụ.

### 7.2 VACUUM của một đồ thị lớn

- **Hiện tượng.** Autovacuum chạy trên bảng vector hàng giờ; WAL tăng vọt; standby trễ.
- **Nguyên nhân.** Mục 3.4: vá đồ thị là tìm lại láng giềng cho hàng loạt nút, mỗi page bị sửa sinh generic WAL.
- **Hệ thống xử lý.** Vacuum vẫn chạy song song với đọc ghi; pgvector 1.0 thêm tiến trình vacuum và giảm bộ nhớ dùng khi vacuum HNSW. [P2]
- **Cách đo.** `pg_stat_progress_vacuum`, `n_dead_tup`, lượng WAL (`pg_stat_wal`), độ trễ replication.
- **Xử lý.** Sau đợt xoá lớn: `REINDEX INDEX CONCURRENTLY` rồi `VACUUM`. Dữ liệu hết hạn theo thời gian thì partition và `DROP` partition, không `DELETE`.

### 7.3 Dựng index không vừa `maintenance_work_mem`

- **Hiện tượng.** `CREATE INDEX` chạy rất lâu, log báo đồ thị không còn vừa bộ nhớ.
- **Nguyên nhân.** Khi đồ thị còn nằm trong `maintenance_work_mem`, dựng là thao tác trên RAM. Vượt ngưỡng, phần còn lại được chèn **trên đĩa** từng dòng một, chậm hơn nhiều. [P1]
- **Cách đo.** `pg_stat_progress_create_index` (phase và số tuple), và dòng NOTICE trong log.
- **Xử lý.** Ước lượng theo mục 2.2 rồi đặt `maintenance_work_mem` đủ cho phiên dựng; tăng `max_parallel_maintenance_workers` (mặc định 2); production dùng `CREATE INDEX CONCURRENTLY`; nạp dữ liệu trước, tạo index sau. [P1]

### 7.4 Iterative scan che một thiết kế sai

- **Hiện tượng.** Kết quả đủ dòng, recall ổn trung bình, nhưng p99 vọt lên hàng trăm ms cho vài giá trị filter.
- **Nguyên nhân.** Filter giữ quá ít dòng nên scan phải đi rất xa trên đồ thị. Trong lab, filter 0,1 %: 78 ms bằng HNSW iterative, trong khi quét tuần tự chính xác chỉ 28 ms và B-tree + sort 0,12 ms.
- **Giới hạn.** Ngân sách (`max_scan_tuples`, bộ nhớ) cắt cả độ trễ lẫn recall.
- **Cách đo.** `EXPLAIN (ANALYZE, BUFFERS)` theo từng mức selectivity, không chỉ trung bình.
- **Xử lý.** Có B-tree trên cột filter để planner có đường khác; partial index hoặc partition theo giá trị. Chi tiết ở VEC-04.

### 7.5 Hai nguồn sự thật

- **Hiện tượng.** Khi dùng engine riêng: tài liệu đã xoá trong PostgreSQL vẫn được tìm thấy, hoặc tài liệu mới không bao giờ xuất hiện.
- **Nguyên nhân.** Ghi hai nơi (dual write) không có giao dịch chung: một bên thành công, bên kia lỗi, hoặc hai cập nhật tới sai thứ tự.
- **Hệ thống xử lý.** Qdrant và Milvus chỉ bảo đảm phần bên trong chúng (WAL, phiên bản point). Đồng bộ với nguồn là việc của bạn.
- **Cách đo.** Đối soát định kỳ số lượng và version theo id giữa hai bên; đo độ trễ từ commit tới lúc tìm thấy.
- **Xử lý.** Outbox hoặc CDC, upsert idempotent mang theo version của nguồn, tombstone tường minh cho xoá; khi trả kết quả, **đọc lại quyền và trạng thái từ PostgreSQL** thay vì tin payload. pgvector xoá bỏ toàn bộ lớp vấn đề này, và đó là lợi thế lớn nhất của nó.

### 7.6 Lỗi nằm ở engine, không ở dữ liệu của bạn

- **Hiện tượng.** Truy vấn thiếu dòng hoặc index hỏng mà không có thay đổi nào từ phía ứng dụng.
- **Nguyên nhân.** Các hệ này còn trẻ so với B-tree. Ba ví dụ trong vài tháng: pgvector 0.8.3 (khả năng hỏng HNSW khi vacuum), Milvus 3.0.6 (bỏ sót dòng), Qdrant 1.20.3 (mất dữ liệu). [P2][M1][Q1]
- **Xử lý.** Theo dõi release notes như một việc vận hành; đo recall định kỳ trên index đang chạy (phát hiện được cả lỗi lẫn suy thoái); giữ khả năng **dựng lại toàn bộ index từ nguồn**, và đã tập làm.

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> 2026-12-23, **PostgreSQL 16.16** và **pgvector 1.0.0** dựng từ mã nguồn, máy ảo 2 vCPU dùng chung, `shared_buffers` 128 MB, dữ liệu **tổng hợp** 100 000 vector 128 chiều (200 cụm). **Qdrant và Milvus không chạy** (không tải được image trong sandbox); mọi điều về chúng lấy từ tài liệu.

```sql
CREATE EXTENSION vector;
CREATE TABLE items (id bigint, sel int, note text, embedding vector(128));
-- nạp 100 000 dòng bằng COPY, rồi:
SET maintenance_work_mem = '1GB';
SELECT pg_current_wal_lsn() AS l0 \gset
CREATE INDEX items_hnsw ON items USING hnsw (embedding vector_l2_ops);
SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'l0')) AS wal,
       pg_relation_size('items_hnsw') / 8192 AS pages;

-- MVCC
ALTER TABLE items SET (autovacuum_enabled = off);
DELETE FROM items WHERE sel % 10 < 3;
EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM items
  ORDER BY embedding <-> (SELECT embedding FROM items LIMIT 1) LIMIT 10;
VACUUM (VERBOSE) items;
REINDEX INDEX items_hnsw;

-- chi phí của UPDATE không HOT
EXPLAIN (ANALYZE, WAL) UPDATE items SET note = 'x' WHERE id < 5000;
```

Bài tập: chạy lệnh `UPDATE` trên một lần khi có và một lần khi không có `items_hnsw`, so thời gian và WAL.

> [!warning] Bẫy khi tự đo
> Driver hay tự prepare câu lệnh, và generic plan bị cache khiến việc đổi GUC hay `enable_*` không có tác dụng như bạn tưởng. Lần đo filter đầu tiên của tôi sai vì vậy. Tắt auto-prepare (psycopg: `prepare_threshold=None`) và luôn `EXPLAIN` để xác nhận plan.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Index HNSW chỉ lưu cạnh, vector vẫn ở heap?"
> Vector được chép vào element tuple. Index 83 MB so với heap 59 MB trong lab.

> [!question]- "DELETE xong là vector biến khỏi index?"
> Chỉ biến khỏi **kết quả**. Nút còn đó tới khi VACUUM, và chỗ của nó chỉ được tái dùng, file không co.

> [!question]- "UPDATE cột khác không đụng tới HNSW?"
> Chỉ đúng khi là HOT update.

> [!question]- "Iterative scan bảo đảm luôn đủ LIMIT?"
> Không. Nó dừng khi chạm `max_scan_tuples` hoặc trần bộ nhớ.

> [!question]- "Logical replication mang theo index vector?"
> Không. Generic WAL bị logical decoding bỏ qua; subscriber tự duy trì index của nó. [G1]

> [!question]- "Engine chuyên dụng ghi là tìm được ngay với tốc độ index?"
> Dữ liệu mới nằm trong segment chưa index cho tới khi optimizer hoặc Data Node dựng xong.

> [!question]- "Dùng pgvector thì không scale được?"
> Đọc scale bằng replica, ghi bằng sharding. Giới hạn thực tế thường là chi phí dựng và vacuum của một đồ thị lớn; partition chia nhỏ đồ thị ra.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Bảng 1 triệu dòng, `vector(1536)`, index HNSW. Ước lượng kích thước index.
> Mỗi nút khoảng 6,4 kB nên mỗi page chỉ chứa một nút: khoảng 1 triệu page, tức khoảng 8 GB. Dùng `halfvec` được hai nút mỗi page, còn khoảng 4 GB. (Suy từ công thức, chưa đo.)

> [!question]- Câu 2. Vì sao dựng 83 MB index chỉ sinh khoảng 81 MB WAL, còn vacuum xoá 30 % lại sinh 150–187 MB?
> Dựng ghi mỗi page đúng một lần ở cuối. Vacuum sửa cùng các page nhiều lần qua nhiều lượt, mỗi lần sinh generic WAL, có thể kèm full-page image sau checkpoint.

> [!question]- Câu 3. 90 % dòng trong index đã chết mà chưa vacuum, `ef_search = 40`, `iterative_scan = off`, `LIMIT 10`. Chuyện gì xảy ra?
> Trung bình chỉ khoảng 4 trong 40 ứng viên còn sống, nên trả thiếu dòng. Bật iterative scan sẽ đi tiếp để gom đủ, đổi bằng độ trễ.

> [!question]- Câu 4. Model 3072 chiều, muốn index HNSW trong pgvector. Lựa chọn?
> `vector` chỉ index tới 2 000 chiều. Dùng expression index `halfvec(3072)` (tới 4 000), hoặc `binary_quantize` kèm rerank, hoặc cắt chiều nếu model cho phép.

> [!question]- Câu 5. Vì sao segment bất biến làm việc dọn rác rẻ hơn dự đoán được, nhưng truy vấn đắt hơn?
> Dọn rác là dựng lại một segment, phạm vi có giới hạn và không sửa tại chỗ. Truy vấn phải chạy trên mọi segment rồi gộp, tổng số phép tính lớn hơn một đồ thị duy nhất.

---

## 11. Checklist thực hành

- [ ] `SELECT extversion FROM pg_extension WHERE extname = 'vector'` và đã đọc CHANGELOG từ bản đó tới 1.0.0.
- [ ] Ước lượng byte index mỗi vector (chú ý bậc thang theo page) và so với RAM.
- [ ] Vector nằm ở bảng riêng nếu bảng chính bị `UPDATE` nhiều.
- [ ] `maintenance_work_mem` đủ cho lần dựng index; dùng `CONCURRENTLY`.
- [ ] Có quy trình cho đợt xoá lớn: partition drop, hoặc `REINDEX CONCURRENTLY` rồi `VACUUM`.
- [ ] Rà các truy vấn có ngưỡng khoảng cách trước khi lên 1.0.
- [ ] Nếu dùng engine riêng: outbox/CDC, đối soát, và đường dựng lại từ nguồn đã được tập.
- [ ] Đo recall định kỳ trên index đang chạy.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall]] · [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN]]. VEC-04 (filtered, hybrid, reindex, đa tenant) được liệt kê ở hub khi hoàn thành.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Kiểu dữ liệu, giới hạn chiều, expression index, rerank, điều kiện dùng index, tham số iterative scan, bẫy ngưỡng khoảng cách, `maintenance_work_mem`, REINDEX trước VACUUM, scale | P1 |
| Phiên bản và thay đổi của 1.0.0, 0.8.x | P2 |
| Meta/element/neighbor tuple, trùng vector, khoá, WAL lúc dựng, năm lượt vacuum, điều kiện dừng iterative scan, cờ của access method, IVFFlat | P3 |
| Generic WAL: delta theo byte, logical decoding bỏ qua, bảng unlogged | G1 |
| Qdrant: segment, WAL, bộ nhớ | Q5 |
| Qdrant: optimizer, ngưỡng index, proxy segment, `indexed_only` | Q4, Q6 |
| Phiên bản và sửa lỗi Qdrant | Q1 |
| Milvus: kiến trúc và đường ghi | M2 |
| Milvus: cấu trúc index và ước lượng bộ nhớ | M3 |
| Phiên bản và sửa lỗi Milvus | M1 |
| Mọi số đo ở mục 2.2, 2.3, 3, 7.1, 7.4 | Tôi chạy trực tiếp ngày 2026-12-23 |
| ◇ Bảng kích thước ở 768/1536 chiều và câu tự kiểm tra 1 | Suy từ công thức trong P3, chưa đo |

### Danh mục nguồn

- **P1** — pgvector README: https://raw.githubusercontent.com/pgvector/pgvector/master/README.md
- **P2** — pgvector CHANGELOG: https://raw.githubusercontent.com/pgvector/pgvector/master/CHANGELOG.md
- **P3** — Mã nguồn pgvector tag `v1.0.0` (`src/hnsw.h`, `hnsw.c`, `hnswbuild.c`, `hnswinsert.c`, `hnswscan.c`, `hnswvacuum.c`, `ivfflat.h`): https://github.com/pgvector/pgvector
- **G1** — PostgreSQL docs, *Generic WAL Records*: https://www.postgresql.org/docs/current/generic-wal.html
- **Q1** — Qdrant changelog: https://qdrant.tech/changelog/
- **Q4** — Qdrant docs, *Optimizer*: https://qdrant.tech/documentation/concepts/optimizer/
- **Q5** — Qdrant docs, *Storage*: https://qdrant.tech/documentation/concepts/storage/
- **Q6** — Qdrant docs, *Search*: https://qdrant.tech/documentation/concepts/search/
- **M1** — Milvus release notes: https://milvus.io/docs/release_notes.md
- **M2** — Milvus docs, *Architecture Overview*: https://milvus.io/docs/architecture_overview.md
- **M3** — Milvus docs, *Index Explained*: https://milvus.io/docs/index-explained.md

> Lưu ý trung thực: (1) Số đo lấy từ bảng nhỏ (100 000 dòng), 128 chiều, máy dùng chung: dùng để hiểu **tương quan**, không phải để lập kế hoạch dung lượng. (2) Hai lần đo vacuum chạy trên hai instance và hai trạng thái bảng khác nhau nên con số lệch nhau. (3) Bài chạy trên PostgreSQL 16; async I/O của pgvector 1.0 phụ thuộc bản PostgreSQL mới hơn ◇ và không được đo. (4) Cách đọc mã nguồn là đọc chọn lọc các hàm liên quan, không phải kiểm toán toàn bộ. (5) Không chạy Qdrant hay Milvus. (6) Bậc trung gian "PostgreSQL riêng cho vector" và các mẫu đồng bộ ở 7.5 là thực hành kỹ thuật chung ◇, không lấy từ tài liệu của hệ nào.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|VEC-02 Thuật toán index vector: HNSW, IVF, quantization và DiskANN]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant|VEC-04 Vận hành vector search: filter, hybrid, cập nhật, đổi model, đa tenant]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|VEC-02 Thuật toán index vector: HNSW, IVF, quantization và DiskANN]] · [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant|VEC-04 Vận hành vector search: filter, hybrid, cập nhật, đổi model, đa tenant]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
