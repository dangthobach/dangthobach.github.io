---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, index, gin, gist, sp-gist, brin, partial-index, expression-index, covering-index, learning]
aliases: [PostgreSQL index nâng cao, GIN internals, GiST internals, SP-GiST, BRIN revmap, Partial index, Expression index, Covering index]
---

# REL-PG-36 — Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering

> **Bài này dành cho ai?** Bạn đã biết mỗi loại index dùng cho toán tử nào. Bài này đi vào bên trong: trang nào chứa gì, thao tác ghi đi đường nào, và vì sao một index "đúng loại" vẫn có thể chậm, bị bỏ qua, hoặc trả kết quả sai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Bản đồ chung: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. GIN lưu một key xuất hiện trong một triệu hàng như thế nào, và vì sao `INSERT` nhanh có thể làm `SELECT` chậm?
> 2. GiST chia trang dựa vào đâu khi dữ liệu không có thứ tự?
> 3. SP-GiST khác GiST ở điểm cấu trúc nào?
> 4. Vì sao 500 hàng "đến muộn" trên 2 triệu hàng có thể làm BRIN đọc nhiều gấp hơn 100 lần?
> 5. Vì sao partial index chạy tốt khi thử tay nhưng biến mất khi ứng dụng dùng prepared statement?
> 6. Khi nào một expression index khiến truy vấn **mất hàng** mà không báo lỗi?

> [!summary] TL;DR
> 1. **GIN** = B-tree trên từng phần tử; mỗi key kèm posting list nén hoặc posting tree; ghi có thể hoãn qua pending list.
> 2. **GiST** = cây cân bằng mà "khoá" nội bộ là vị từ bao trùm; hành vi do operator class quyết định; các hình bao được phép chồng lấn.
> 3. **SP-GiST** = cây **phân hoạch không gian** (quadtree, k-d, radix), không chồng lấn, không nhất thiết cân bằng.
> 4. **BRIN** = một tóm tắt cho mỗi dải trang, tra bằng phép tính địa chỉ qua revmap.
> 5. **Partial index** chỉ dùng được khi planner **chứng minh** được từ lúc lập kế hoạch rằng `WHERE` kéo theo predicate.
> 6. **Expression index** tin hoàn toàn vào nhãn `IMMUTABLE`.
> 7. **Covering index** chỉ tránh được heap khi visibility map sạch; cột `INCLUDE` vẫn làm mất HOT.

---

## 0. Ẩn dụ

Một toà soạn lưu trữ bài báo. **GIN** là bảng tra từ khoá cuối sách: từ → danh sách bài; bài mới đến được bỏ vào khay "chờ vào sổ". **GiST** là tủ hồ sơ mà nhãn mỗi ngăn ghi "trong này có đồ thuộc vùng từ đây tới đây", các vùng có thể chồng nhau. **SP-GiST** là tủ chia theo quy tắc cứng: chữ cái đầu, rồi chữ cái thứ hai. **BRIN** là tờ giấy dán mỗi kệ: "báo từ ngày nào đến ngày nào".

---

## 1. Phiên bản và khung chung

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản đang được hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1]
> - **Mọi lab trong bài chạy trên PostgreSQL 16.16.**
> - PostgreSQL 18 thêm *skip scan* cho B-tree nhiều cột, dựng GIN song song, và dựng theo thứ tự (sorted build) cho GiST kiểu range và `btree_gist`. [S8] **Chưa chạy** các tính năng này.

Mọi index access method của PostgreSQL trả về **TID** (số trang, số slot) trỏ vào heap; visibility chỉ nằm ở heap. Ba hệ quả lặp lại suốt bài: (1) muốn biết hàng còn thấy được không phải đọc heap hoặc hỏi visibility map; (2) một `UPDATE` không dùng được HOT phải thêm entry mới; (3) method nào chỉ lưu tóm tắt thì phải **recheck**.

| Method | Lưu gì | Ordered output | Index-only scan | `INCLUDE` |
|---|---|---|---|---|
| B-tree | giá trị + TID | Có | Có | Có |
| GIN | phần tử + tập TID | Không | **Không** | Không |
| GiST | vị từ bao trùm + TID | Theo khoảng cách | Tuỳ opclass | Có |
| SP-GiST | phân hoạch + TID | Theo khoảng cách | Tuỳ opclass | Có |
| BRIN | tóm tắt mỗi dải | Không | Không | Không |

GIN không bao giờ làm được index-only scan vì mỗi entry chỉ giữ một phần của giá trị gốc; chỉ B-tree, GiST, SP-GiST nhận `INCLUDE`. [S6]

---

## 2. GIN từ bên trong

![[Database-Mastery/assets/dbm-rel-pg-36-gin.svg]]

### 2.1 Entry tree, posting list, posting tree

Một GIN index gồm metapage, một B-tree trên các **key** (entry tree), các trang posting tree, và có thể có các trang pending list. [S9]

- Trong index nhiều cột, key là cặp (số cột, giá trị). Vì vậy `gin(a, b)` là **một** cây chứ không phải cây sắp theo `a` rồi `b`; điều kiện chỉ trên `b` không bị thiệt như ở B-tree. [S2][S9]
- Ít TID: chúng nằm ngay trong tuple lá (posting list). Quá nhiều: tách thành **posting tree**, một B-tree lấy chính TID làm khoá. [S9]
- TID đã sắp nên được nén: ghép (block, offset) thành một số nguyên, lưu hiệu số với phần tử trước bằng varbyte. Trang lá của posting tree chứa **nhiều segment nén độc lập**, để nhảy tới đúng đoạn và chỉ mã hoá lại đoạn bị sửa. [S9]
- Entry tree **không bao giờ xoá key**: VACUUM chỉ rút TID chết khỏi posting list. [S9] Cột có phần tử sinh mới liên tục (token ngẫu nhiên, UUID trong mảng) làm index giữ lại cả key đã hết hàng; `REINDEX` mới bỏ được.
- Mảng rỗng và giá trị NULL được ghi bằng key giữ chỗ, để quét toàn index vẫn đúng. [S9]

Lab nhìn bằng `pageinspect` (1 triệu hàng, cột `int[]` 4 phần tử, 5 000 key khác nhau): metapage báo 579 entry page và **1 156 data page**, tức phần lớn index là posting tree.

### 2.2 Đọc: nhiều key, một bitmap

Opclass cung cấp `extractValue` (tách phần tử khỏi giá trị), `extractQuery` (tách phần tử khỏi điều kiện) và `consistent`/`triConsistent` (từ việc key nào có mặt, quyết định hàng có khớp không, có cần recheck không). [S2] Kết quả đi ra dưới dạng bitmap; GIN không dùng cơ chế đánh dấu tuple chết trong index như B-tree (`kill_prior_tuple`) [S9], nên hàng chết chưa vacuum vẫn kéo theo lượt đọc heap.

`gin_fuzzy_search_limit` (mặc định 0) cho phép trả một **tập con ngẫu nhiên** của kết quả [S2]; đừng bật nhầm ở truy vấn cần đúng.

### 2.3 `jsonb_ops` và `jsonb_path_ops`

`jsonb_ops` (mặc định) hỗ trợ `@>`, `@?`, `@@`, `?`, `?|`, `?&`; `jsonb_path_ops` chỉ có ba toán tử đầu nhưng nhanh hơn cho chúng. [S2] Cách hiểu: `jsonb_ops` tách key và value thành các entry riêng, `jsonb_path_ops` băm value cùng các key dẫn tới nó thành một entry [S14]. Lab 500 000 document, điều kiện `{"type":"t3","user":{"country":"de"}}`:

| | `jsonb_ops` | `jsonb_path_ops` |
|---|---|---|
| Kích thước | 12 MB | 10 072 kB |
| Buffer ở Bitmap Index Scan | **436** | **52** |

Đường `user → country → de` là một entry duy nhất nên chọn lọc ngay; `jsonb_ops` phải giao nhiều posting list lớn của những key mà hầu như hàng nào cũng có.

---

## 3. GiST: cây cân bằng do operator class định nghĩa

GiST không biết "lớn hơn", "bé hơn". Mỗi entry nội bộ là một **vị từ đúng cho toàn bộ cây con** (hình bao, range bao). Opclass cung cấp [S3]:

| Hàm | Vai trò |
|---|---|
| `consistent` | Cây con này **có thể** chứa hàng khớp không; kèm cờ `recheck` |
| `union` | Gộp nhiều entry thành vị từ bao trùm |
| `penalty` | Chi phí chèn vào một nhánh; chèn đi theo nhánh phạt nhỏ nhất |
| `picksplit` | Khi trang đầy, entry nào ở lại, entry nào sang trang mới |
| `distance` | (tuỳ chọn) cận dưới khoảng cách, cho `ORDER BY ... <->` |
| `compress` / `fetch` | Dạng lưu trên trang và khôi phục giá trị gốc (cho index-only scan) |
| `sortsupport` | Thứ tự giữ tính cục bộ để dựng index nhanh |

Chất lượng index nằm ở `penalty` và `picksplit`: hình bao chồng lấn càng nhiều, truy vấn càng phải đi nhiều nhánh.

**Đồng thời.** Một scan đọc trang cha, nhả lock, rồi mới đọc con; trong khoảng đó con có thể bị tách. GiST đánh dấu trang bằng **NSN** (node sequence number) và cờ `F_FOLLOW_RIGHT`: nếu NSN của con mới hơn LSN đã thấy ở cha, hoặc cờ còn bật, scan đi theo liên kết phải. [S10]

**Ba cách dựng.** Nếu mọi opclass có `sortsupport`, PostgreSQL sắp dữ liệu rồi đóng trang từ dưới lên (mặc định khi có thể). Không thì chèn từng tuple, và chuyển sang **buffering build** (đệm tuple ở các nút trung gian) khi index đạt cỡ `effective_cache_size`; tham số `buffering` cho phép ép. [S3]

Lab, 2 triệu điểm ngẫu nhiên đều:

| Index | Dựng | Kích thước | Buffer, hộp 20×20 (788 hàng) | Buffer, 10 gần nhất |
|---|---|---|---|---|
| GiST sorted | 3,0 s | 127 MB | 17 | 16 |
| GiST `buffering=on` | 10,6 s | 142 MB | 20 | 14 |
| SP-GiST (quadtree) | 6,3 s | 89 MB | 43 | 17 |

Với dữ liệu đều, hai kiểu dựng cho chất lượng đọc tương đương; khác biệt rõ là thời gian dựng. Đừng ngoại suy sang dữ liệu lệch: tôi chưa đo.

### 3.1 Exclusion constraint: GiST làm việc mà UNIQUE không làm được

"Không có hai lượt đặt phòng chồng giờ cho cùng một phòng" không biểu diễn được bằng unique B-tree. Extension `btree_gist` cho phép đưa `int` vào GiST để ghép với range:

```sql
CREATE EXTENSION btree_gist;
CREATE TABLE booking(room int, during tstzrange,
  EXCLUDE USING gist (room WITH =, during WITH &&));
INSERT INTO booking VALUES (1,'[2026-01-01 09:00,2026-01-01 10:00)');
INSERT INTO booking VALUES (1,'[2026-01-01 09:30,2026-01-01 11:00)'); -- ERROR: conflicting key value violates exclusion constraint
INSERT INTO booking VALUES (1,'[2026-01-01 10:00,2026-01-01 11:00)'); -- OK, khoảng nửa mở
```

Đã chạy đúng như chú thích. So với "SELECT kiểm tra rồi INSERT" ở ứng dụng, constraint này đúng cả dưới `READ COMMITTED` vì index tự phát hiện entry chưa commit và chờ. Lab 16.16: phiên thứ hai chèn khoảng chồng lấn thì chờ `Lock:transactionid` của phiên đầu, và nhận lỗi exclusion constraint sau khi phiên đầu commit.

---

## 4. SP-GiST: phân hoạch không gian

SP-GiST dành cho cấu trúc mà các nhánh **không giao nhau**: quadtree, k-d tree, radix trie. Inner tuple có thể có *prefix* và một số *node*, mỗi node có nhãn tuỳ chọn và trỏ xuống inner tuple khác hoặc một chuỗi ngắn leaf tuple **trên cùng một trang**. Lá ở tầng sâu có thể chỉ giữ phần đuôi; giá trị gốc được dựng lại từ đường đi. [S4]

- `choose` quyết định: khớp node có sẵn, thêm node, hay **tách prefix** của inner tuple; `picksplit` chia một tập lá thành các node. [S4]
- Nếu không chia được (mọi giá trị giống nhau), tuple được đánh dấu `allTheSame` và lá được rải ngẫu nhiên vào các node trùng nhãn. [S4] Dữ liệu trùng lặp nặng làm cây mất khả năng cắt nhánh.
- Cây có node nhỏ nên nhiều tuple chung một trang, và khi phải chuyển một chuỗi sang trang khác, SP-GiST để lại **redirect tuple** cho scan đang chạy; VACUUM về sau đổi thành placeholder khi không còn giao dịch nào cần. [S11] Hệ quả: VACUUM chỉ đổi redirect khi XID của nó đã qua horizon, nên một giao dịch rất dài cũng giữ cả rác của SP-GiST [S11][S15].
- Khoá trang theo đường đi không có thứ tự cố định, nên để tránh deadlock, việc chèn lấy lock thứ hai theo kiểu có điều kiện và **làm lại từ đầu** nếu không được. [S11]

Lab chuỗi, 1 triệu URL có chung tiền tố dài `https://shop.example.com/category/...`: B-tree `text_pattern_ops` nặng 71 MB, SP-GiST `text_ops` nặng **32 MB**, vì radix trie không lặp lại tiền tố ở mỗi entry.

---

## 5. BRIN: revmap và tóm tắt dải

![[Database-Mastery/assets/dbm-rel-pg-36-brin.svg]]

### 5.1 Cấu trúc

Heap được chia thành các dải `pages_per_range` trang (mặc định 128 [S16]). Index gồm metapage, **revmap** (range map) nằm ở các block đầu, và các trang chứa tuple tóm tắt. Revmap là mảng phần tử cỡ cố định, nên địa chỉ ô của một heap page tính bằng số học; ô chứa TID của tuple tóm tắt. Không có cây để đi xuống. [S12]

- **Đọc:** quét tuần tự revmap; dải nào `consistent` thì mọi trang của nó vào bitmap dạng lossy; dải **chưa tóm tắt** luôn bị đưa vào. BRIN chỉ có `amgetbitmap`, không trả từng tuple. [S12]
- **Ghi vào dải đã tóm tắt:** nếu giá trị mới nằm ngoài tóm tắt thì nới tóm tắt.
- **Ghi vào dải chưa tóm tắt:** không làm gì. Tóm tắt được tạo khi VACUUM, khi gọi `brin_summarize_new_values()`, hoặc bởi autovacuum nếu bật `autosummarize` (mặc định tắt). [S5][S12]
- **Xoá:** tóm tắt **không co lại**; VACUUM không cần quét index này. [S12] Muốn co: `brin_desummarize_range` rồi tóm tắt lại, hoặc `REINDEX`. [S5]

### 5.2 Ba họ opclass

| Họ | Mỗi dải lưu | Hợp với |
|---|---|---|
| `minmax` | min, max | dữ liệu tăng theo vị trí vật lý, không ngoại lai |
| `minmax-multi` | tối đa `values_per_range` giá trị (mặc định 32, từ 8 đến 256): nhiều khoảng và điểm lẻ | gần tăng dần, có ngoại lai |
| `bloom` | một Bloom filter | điều kiện `=` trên cột không có thứ tự; `false_positive_rate` mặc định 0,01 [S5] |

---

## 6. Partial, expression, covering

### 6.1 Partial index: bài toán chứng minh lúc lập kế hoạch

Planner chỉ dùng partial index khi `WHERE` **suy ra được** predicate. PostgreSQL không có bộ chứng minh tổng quát: nó nhận ra vài suy diễn bất đẳng thức đơn giản (`x < 1` kéo theo `x < 2`), còn lại predicate phải khớp một phần của `WHERE`; việc này làm **lúc lập kế hoạch**, nên tham số không giúp được. [S7]

`CREATE UNIQUE INDEX ... WHERE` là cách chuẩn để ép duy nhất trên tập con (ví dụ chỉ một đơn `ACTIVE` mỗi khách). [S7] Ngược lại, tạo hàng loạt partial index `WHERE category = 1..N` thay cho một index `(category, data)` là phản mẫu: planner phải xét từng cái. [S7]

Một lợi ích ít biết: predicate của partial index không cần là cột trong index mà vẫn được index-only scan, vì mọi entry đều đã thoả nó. [S6]

### 6.2 Expression index

Index lưu **kết quả của biểu thức**, tính lúc ghi. Truy vấn phải chứa đúng biểu thức đó. Hai điều ít để ý:

- `ANALYZE` thu thống kê **riêng cho biểu thức**, hiện trong `pg_stats` với `tablename` là tên index.
- Với `SELECT f(x) ... WHERE f(x) < 1`, planner không suy ra được rằng `x` chỉ cần bên trong `f`, nên không chọn index-only scan; cách lách là `INCLUDE (x)`. [S6]

Lab về thống kê, 500 000 hàng, `lower(email) = 'user5@ex.com'`:

| Thời điểm | Ước lượng số hàng | Plan |
|---|---|---|
| Chưa có index | 2 500 | Seq Scan |
| Vừa `CREATE INDEX` | 2 500 | Bitmap Heap Scan |
| Sau `ANALYZE` | **5** | Index Scan |

2 500 là 0,5% mặc định khi planner không biết gì. Tạo expression index xong hãy `ANALYZE` ngay.

### 6.3 Covering index

`INCLUDE` thêm cột *payload* vào lá: không tham gia tìm kiếm, không tham gia kiểm tra duy nhất (`UNIQUE (x) INCLUDE (y)` chỉ duy nhất theo `x`), không hỗ trợ biểu thức. B-tree cắt cột không phải khoá khỏi các tầng trên (*suffix truncation*). Cột rộng làm index phình và có thể vượt kích thước tuple tối đa khiến `INSERT` lỗi. [S6]

---

## 7. Những vấn đề hóc búa

### 7.1 GIN pending list: ghi rẻ, đọc trả góp

**Hiện tượng.** Độ trễ truy vấn GIN tăng dần sau đợt ghi rồi tự hết; thỉnh thoảng một `INSERT` chậm bất thường.

**Cơ chế.** Với `fastupdate` bật, entry mới được nối vào danh sách chưa sắp. Mọi lần tìm phải quét cả danh sách. Danh sách được dồn khi VACUUM, autoanalyze, gọi `gin_clean_pending_list`, hoặc vượt `gin_pending_list_limit` (mặc định 4 MB trên bản lab); lần chèn làm vượt ngưỡng tự gánh việc dồn. [S2][S9] Với `SERIALIZABLE`, mọi scan còn lấy predicate lock trên metapage; khi `fastupdate` bật, điều đó gần như khoá cả index, gây nhiều xung đột giả. [S9]

**Đo (lab).** Nâng `gin_pending_list_limit` lên 64 MB, chèn thêm 100 000 hàng:

| Trạng thái | `n_pending_pages` | Buffer của `tags @> ARRAY[7,500]` | Thời gian |
|---|---|---|---|
| Sạch | 0 | 187 | 0,6 ms |
| Sau khi chèn | 980 | **1 184** | 7,1 ms |
| Sau `gin_clean_pending_list` | 0 | 206 | 0,9 ms |

**Phát hiện.** `SELECT n_pending_pages, n_pending_tuples FROM gin_metapage_info(get_raw_page('idx',0));` (extension `pageinspect`) hoặc `pgstatginindex('idx')` của `pgstattuple`.

**Xử lý.** Giữ autovacuum đủ thường xuyên trên bảng ghi nhiều; hạ `gin_pending_list_limit` theo từng index; hoặc `fastupdate = off` khi cần độ trễ đọc đều, chấp nhận chèn đắt hơn. **Giới hạn còn lại:** không có cấu hình nào vừa hoãn ghi vừa miễn chi phí đọc.

### 7.2 BRIN bị ngoại lai và dải chưa tóm tắt phá

**Hiện tượng.** Index BRIN nhỏ xíu đang chạy tốt bỗng đọc gần cả bảng.

**Cơ chế.** `minmax` chỉ giữ một khoảng. Một hàng có giá trị rất cũ (backfill, đồng hồ sai) kéo `min` của dải xuống; khoảng `[min, max]` giờ phủ mọi thứ ở giữa.

**Đo (lab).** 2 triệu hàng theo thời gian, cứ 4 000 hàng có một hàng mang ngày `2025-01-01`; lọc một giờ (3 600 hàng):

| Index | Buffer | Hàng bị loại khi recheck | Thời gian |
|---|---|---|---|
| `minmax` | 18 874 | 1 222 640 | 100 ms |
| `minmax-multi` (64 kB) | **141** | 4 720 | 1,1 ms |

Biến thể thứ hai của cùng vấn đề, `pages_per_range = 32`, chèn thêm 200 000 hàng rồi không vacuum: cùng truy vấn đọc **3 203** buffer (toàn bộ dải mới bị đưa vào); sau `brin_summarize_new_values` (tạo 96 tóm tắt) còn **133**.

**Phát hiện.** `EXPLAIN (ANALYZE, BUFFERS)`: `Heap Blocks: lossy` và `Rows Removed by Index Recheck` lớn; `pg_stats.correlation`; `brin_page_items` để xem từng tóm tắt.

**Xử lý.** Dùng `minmax-multi` nếu có ngoại lai; bật `autosummarize` cho bảng chèn liên tục; nạp dữ liệu lịch sử vào partition riêng. **Giới hạn:** `UPDATE` và tái sử dụng chỗ trống sau `DELETE` làm mất tương quan vật lý dần; không opclass nào cứu được dữ liệu ngẫu nhiên.

### 7.3 Partial index biến mất với generic plan

**Hiện tượng.** Chạy tay với hằng số thì nhanh; qua JDBC, sau vài lần gọi, có khi chậm hẳn.

**Cơ chế.** Prepared statement có thể chuyển sang *generic plan* dùng cho mọi giá trị tham số. `status = $1` không suy ra `status = 'NEW'`. [S7]

**Đo (lab).** 1 triệu đơn, 1% `NEW`, index `ON ord(created) WHERE status='NEW'`:

```sql
PREPARE p(text) AS SELECT id FROM ord WHERE status=$1 ORDER BY created LIMIT 10;
SET plan_cache_mode = force_custom_plan;   EXPLAIN (ANALYZE,BUFFERS) EXECUTE p('NEW');
SET plan_cache_mode = force_generic_plan;  EXPLAIN (ANALYZE,BUFFERS) EXECUTE p('NEW');
```

| Plan | Truy cập | Buffer | Thời gian |
|---|---|---|---|
| custom | Index Scan `ord_new` | 9 | 0,05 ms |
| generic | Seq Scan + top-N sort | 6 370 | 45 ms |

Ở lab tôi **ép** generic plan; ở chế độ `auto`, planner so chi phí trước khi chuyển nên nhiều trường hợp chênh lệch lớn thế này sẽ giữ custom plan [S17]. Lab bổ sung trên 16.16 (cùng kiểu bảng, `plan_cache_mode = auto`): sau 8 lần `EXECUTE p('NEW')`, `custom_plans = 8`, `generic_plans = 0`.

**Xử lý.** Viết hằng số `status = 'NEW'` thẳng trong SQL (đây là phần cố định của nghiệp vụ, không phải dữ liệu người dùng); hoặc `plan_cache_mode = force_custom_plan` cho câu đó. Lưu ý thêm: `status IN ('NEW','HOLD')` cũng không dùng được index `WHERE status='NEW'` (lab: Seq Scan).

### 7.4 `IMMUTABLE` nói dối: kết quả sai, không báo lỗi

**Hiện tượng.** Sau khi sửa thân một function, cùng một truy vấn cho hai đáp số ở hai session.

**Cơ chế.** Index chứa giá trị tính bằng định nghĩa **cũ**. `CREATE OR REPLACE FUNCTION` không dựng lại index. Truy vấn mới tính vế so sánh bằng định nghĩa mới rồi tìm trong dữ liệu cũ.

**Đo (lab).** Function SQL `n3(t) = lower(t)`, index `ON k3(n3(c))`, rồi đổi thân thành `upper(t)`:

| | Plan | `WHERE n3(c)='KEY42'` |
|---|---|---|
| Cùng session vừa đổi | Seq Scan (biểu thức index còn bản cũ trong cache nên không khớp) | 1 hàng |
| Session mới | **Index Scan** | **0 hàng** |

Seq scan và index scan cho đáp số khác nhau mà không có cảnh báo. Với function `plpgsql` tôi thấy sai ngay trong cùng session, và `bt_index_check(idx, true)` của `amcheck` báo `heap tuple ... lacks matching index tuple`.

**Vấn đề rộng hơn.** Cùng loại lỗi xảy ra khi thứ mà biểu thức phụ thuộc đổi. Đổi phiên bản thư viện collation thì mọi đối tượng phụ thuộc phải được dựng lại, ví dụ bằng `REINDEX` [S18]. Với full-text search, đổi tham số thesaurus dictionary bắt buộc reindex; với đa số loại dictionary khác, thay đổi nhỏ như thêm bớt stopword không buộc reindex [S19].

**Xử lý.** Đổi logic thì tạo function **tên mới** và index mới bằng `CREATE INDEX CONCURRENTLY`; nếu lỡ sửa tại chỗ thì `REINDEX` ngay; chạy `amcheck` định kỳ cho index trên biểu thức.

### 7.5 Cột "chỉ để kèm theo" vẫn làm mất HOT

**Cơ chế.** HOT yêu cầu không cột nào được index tham chiếu bị đổi, trừ index tóm tắt như BRIN. [S13] "Tham chiếu" gồm cả cột `INCLUDE` và cột trong predicate của partial index.

**Đo (lab).** Bốn bảng giống nhau (`fillfactor = 70`), `UPDATE ... SET v = v+1` trên 5 000 hàng:

| Index thêm vào | HOT update / tổng |
|---|---|
| Không | 5 000 / 5 000 |
| BRIN trên `v` | 5 000 / 5 000 (PostgreSQL 16) |
| `(s) INCLUDE (v)` | **0** / 5 000 |
| `(s) WHERE v >= 0` | **0** / 5 000 |

**Xử lý.** Trước khi thêm `INCLUDE`, hỏi: cột này đổi bao lâu một lần? Theo dõi `n_tup_hot_upd` trong `pg_stat_user_tables` trước và sau.

### 7.6 Index-only scan phụ thuộc VACUUM

**Cơ chế.** Entry index không mang visibility; scan hỏi **visibility map** (một bit all-visible mỗi heap page). Bit tắt thì vẫn phải đọc heap. [S6]

**Đo (lab).** Index `(id) INCLUDE (a)`, đọc 10 001 hàng:

| Trạng thái | `Heap Fetches` | Buffer |
|---|---|---|
| Vừa `VACUUM` | 0 | 32 |
| Sau khi sửa 101 hàng rải đều (cột không được index) | 10 102 | 286 |
| `VACUUM` lại | 0 | 32 |

Sửa 1% số hàng đủ làm gần như **mọi trang** mất bit, vì mỗi trang chứa hơn 100 hàng.

**Xử lý.** Đọc `Heap Fetches` trong `EXPLAIN ANALYZE`; hạ `autovacuum_vacuum_scale_factor` cho bảng dựa vào index-only scan. **Giới hạn:** bảng bị sửa đều khắp sẽ không bao giờ giữ được map sạch; khi đó `INCLUDE` chỉ làm index to thêm.

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16 (Ubuntu 24.04), instance riêng, `shared_buffers = 256MB`, `autovacuum = off` để số liệu lặp lại được, `jit = off`, không parallel query. Mỗi số đo là một lần chạy; hãy tin số buffer hơn số mili-giây.

```sql
CREATE EXTENSION pageinspect; CREATE EXTENSION btree_gist;

-- GIN
CREATE TABLE doc(id int, tags int[]) WITH (autovacuum_enabled=off);
INSERT INTO doc SELECT g, ARRAY[g%1000, g%977, g%13, (g*7)%5000] FROM generate_series(1,1000000) g;
CREATE INDEX doc_gin ON doc USING gin(tags);  VACUUM ANALYZE doc;
ALTER INDEX doc_gin SET (gin_pending_list_limit = 65536);
INSERT INTO doc SELECT g, ARRAY[g%1000, g%977, g%13, (g*7)%5000] FROM generate_series(1000001,1100000) g;
SELECT n_pending_pages, n_pending_tuples FROM gin_metapage_info(get_raw_page('doc_gin',0));
EXPLAIN (ANALYZE,BUFFERS) SELECT count(*) FROM doc WHERE tags @> ARRAY[7,500];
SELECT gin_clean_pending_list('doc_gin');

-- BRIN với ngoại lai
CREATE TABLE m2(ts timestamptz, v int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO m2 SELECT CASE WHEN g%4000=0 THEN timestamptz '2025-01-01'
       ELSE timestamptz '2026-01-01' + g*interval '1 sec' END, g, repeat('x',80)
FROM generate_series(1,2000000) g;
VACUUM ANALYZE m2;
SET enable_seqscan = off;
CREATE INDEX m2_i ON m2 USING brin(ts);
EXPLAIN (ANALYZE,BUFFERS) SELECT count(*) FROM m2 WHERE ts BETWEEN '2026-01-10' AND '2026-01-10 01:00';
DROP INDEX m2_i; CREATE INDEX m2_i ON m2 USING brin(ts timestamptz_minmax_multi_ops);
EXPLAIN (ANALYZE,BUFFERS) SELECT count(*) FROM m2 WHERE ts BETWEEN '2026-01-10' AND '2026-01-10 01:00';
RESET enable_seqscan;

-- IMMUTABLE nói dối
CREATE FUNCTION n3(t text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT lower(t)';
CREATE TABLE k3 AS SELECT 'Key'||g c FROM generate_series(1,100000) g;
CREATE INDEX k3_i ON k3(n3(c)); ANALYZE k3;
CREATE OR REPLACE FUNCTION n3(t text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT upper(t)';
\c
SET enable_seqscan = off;
SELECT count(*) FROM k3 WHERE n3(c)='KEY42';   -- 0 hàng dù dữ liệu có
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "GIN là B-tree cho JSON"
> Entry tree là B-tree trên **phần tử**, không trên document. Nó không sắp được kết quả, không phục vụ range trên giá trị bên trong JSON, không index-only scan. Cần `(d->>'price')::numeric > 10` thì dùng expression index B-tree.

> [!question]- "BRIN tự cập nhật nên không cần để ý"
> Dải đã tóm tắt được nới khi ghi; dải **mới** thì không được tóm tắt cho tới VACUUM. [S12]

> [!question]- "Xoá dữ liệu thì BRIN chọn lọc lại"
> Tóm tắt không co lại. [S12]

> [!question]- "GiST và SP-GiST thay nhau được"
> Chúng trùng nhiều toán tử trên `point`, range, nhưng GiST cân bằng với vùng chồng lấn, SP-GiST phân hoạch không chồng và có thể lệch. Đo trên dữ liệu của bạn.

> [!question]- "Partial index luôn được dùng nếu dữ liệu khớp"
> Planner không nhìn dữ liệu để quyết định tính hợp lệ, nó nhìn **câu lệnh**. [S7]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao điều kiện chỉ trên cột thứ hai của `gin(a,b)` không tệ như ở B-tree?
> Key là (số cột, giá trị) trong một cây, nên tra thẳng được (2, x). [S9]

> [!question]- Câu 2. Sau nạp đêm, truy vấn BRIN trên dữ liệu vừa nạp chậm; sáng hôm sau tự nhanh. Vì sao?
> Các dải mới chưa tóm tắt cho tới khi autovacuum chạy. Gọi `brin_summarize_new_values` cuối job.

> [!question]- Câu 3. `EXPLAIN` hiện `Index Only Scan` nhưng `Heap Fetches` bằng số hàng. Nghĩa là gì?
> Visibility map bẩn; thực chất chi phí như index scan thường. Xem lại nhịp vacuum.

> [!question]- Câu 4. Bạn muốn đổi quy tắc chuẩn hoá mã sản phẩm đang có unique expression index. Trình tự an toàn?
> Function mới tên mới; kiểm tra trùng theo quy tắc mới; `CREATE UNIQUE INDEX CONCURRENTLY`; chuyển ứng dụng; xoá index cũ.

> [!question]- Câu 5. Thêm `INCLUDE (updated_at)` để được index-only scan. Rủi ro lớn nhất?
> Mọi `UPDATE` đổi `updated_at` mất HOT, mọi index đều nhận entry mới, và visibility map càng bẩn.

## 11. Checklist thực hành

- [ ] GIN trên bảng ghi nhiều: đã đo pending list và quyết định `fastupdate`.
- [ ] `jsonb` chỉ dùng `@>`: đã cân nhắc `jsonb_path_ops`.
- [ ] BRIN: đã xem `correlation`, ngoại lai, `autosummarize`.
- [ ] Partial index: predicate xuất hiện dưới dạng **hằng** trong SQL thật của ứng dụng.
- [ ] Sau khi tạo expression index: đã `ANALYZE`.
- [ ] Không sửa tại chỗ function đang nằm trong index.
- [ ] Trước khi thêm `INCLUDE`: đã xem tần suất đổi của cột và `Heap Fetches`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản đang hỗ trợ | S1 |
| Opclass GIN, pending list, fuzzy limit, `jsonb_ops`/`jsonb_path_ops` | S2 |
| Hàm hỗ trợ GiST, sorted/buffered build | S3 |
| Cấu trúc SP-GiST, `choose`, `picksplit`, `allTheSame` | S4 |
| `autosummarize`, hàm tóm tắt, tham số minmax-multi và bloom | S5 |
| Điều kiện index-only scan, visibility map, `INCLUDE`, suffix truncation | S6 |
| Suy diễn predicate, tham số, partial unique, phản mẫu | S7 |
| Tính năng index của PostgreSQL 18 | S8 |
| Định dạng GIN trên đĩa, nén TID, không xoá key, predicate lock | S9 |
| NSN, `F_FOLLOW_RIGHT` | S10 |
| Redirect/placeholder, tránh deadlock ở SP-GiST | S11 |
| Revmap, tóm tắt, không co lại | S12 |
| Điều kiện HOT | S13 |
| `jsonb_path_ops` băm value kèm key | S14 |
| Thời điểm VACUUM đổi redirect của SP-GiST | S15 |
| `pages_per_range` mặc định | S16 |
| Luật chọn custom/generic plan | S17 |
| Collation đổi phiên bản | S18 |
| Dictionary đổi và reindex | S19 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/current/gin.html
- **S3** — https://www.postgresql.org/docs/current/gist.html
- **S4** — https://www.postgresql.org/docs/current/spgist.html
- **S5** — https://www.postgresql.org/docs/current/brin.html
- **S6** — https://www.postgresql.org/docs/current/indexes-index-only-scans.html
- **S7** — https://www.postgresql.org/docs/current/indexes-partial.html
- **S8** — https://www.postgresql.org/docs/release/18.0/
- **S9** — GIN README (nhánh 16): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/gin/README
- **S10** — GiST README: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/gist/README
- **S11** — SP-GiST README: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/spgist/README
- **S12** — BRIN README: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/brin/README
- **S13** — https://www.postgresql.org/docs/current/storage-hot.html (đã đối chiếu nguyên văn tại https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/storage.sgml)
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/json.sgml
- **S15** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/spgist/spgvacuum.c
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/access/brin.h
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/cache/plancache.c
- **S18** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/charset.sgml
- **S19** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/textsearch.sgml

> [!warning] Lưu ý trung thực
> Đợt soát ngày 2026-12-24 đã đối chiếu các điểm từng đánh dấu chưa kiểm chứng bằng tài liệu, mã nguồn nhánh 16 và lab 16.16. Trang tài liệu "current" tại thời điểm kiểm tra là của PostgreSQL 19, còn lab là 16.16; README lấy từ nhánh 16.

---

## Đọc thêm từ nguồn chuyên gia (mở ngày 2026-12-24)

- **pganalyze, Lukas Fittl, *Understanding Postgres GIN Indexes* (2021-12-02)** — https://pganalyze.com/blog/gin-index . Bổ sung cho mục 7.1: hạ `gin_pending_list_limit` để dồn nhỏ và đều hơn (hoặc tăng nếu muốn dồn ngoài giờ cao điểm); bộ nhớ dùng khi dồn lấy từ `work_mem` (ghi thường), `maintenance_work_mem` (gọi tay) hay `autovacuum_work_mem` (autovacuum), không phải từ chính limit. Bài nêu một trường hợp ở GitLab: GIN trigram trên bảng ghi nhiều bị dồn khoảng mỗi 2,7 giây giờ cao điểm, mỗi lần gọi `gin_clean_pending_list` mất 465–3155 ms. Đó là số của một hệ cụ thể theo phiên bản năm 2021, không dùng làm chuẩn chung.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
