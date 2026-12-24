---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mongodb, wiredtiger, storage-engine, b-tree, mvcc, checkpoint, journal, eviction, compression, learning]
aliases: [WiredTiger internals, MongoDB storage engine, WiredTiger cache, history store, WiredTiger checkpoint, WiredTiger eviction]
---

# DOC-02 — MongoDB: WiredTiger internals

> **Bài này dành cho ai?** Bạn hiểu heap, WAL, MVCC và VACUUM của PostgreSQL, và muốn biết MongoDB làm những việc tương ứng bằng cơ chế nào: tài liệu nằm ở đâu trong B-tree, bản cũ của một tài liệu đi đâu, vì sao một transaction đọc treo lâu làm cả hệ thống ghi chậm, và "cache đầy" thật sự nghĩa là gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document. Bài trước: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một collection là mấy B-tree, khoá của chúng là gì?
> 2. Một page trong cache khác page trên đĩa thế nào, và update được gắn vào đâu?
> 3. Bản cũ của một tài liệu sống ở đâu, ai dọn, và điều gì ngăn việc dọn?
> 4. Checkpoint 60 giây và journal 100 ms chia nhau trách nhiệm ra sao? Trên replica set có gì khác?
> 5. Ba cặp ngưỡng eviction là gì, và lúc nào luồng của client bị kéo vào làm việc eviction?
> 6. Vì sao xoá dữ liệu không làm file nhỏ lại?

> [!summary] TL;DR (8 dòng)
> 1. Mỗi collection là **một B-tree** `RecordId → tài liệu BSON`; mỗi index là một B-tree riêng `khoá → RecordId`. Mỗi B-tree một file `.wt`.
> 2. Page trên đĩa **không bao giờ bị sửa tại chỗ**. Trong cache, thay đổi treo ngoài ảnh đĩa: **update chain** (mới nhất ở đầu) cho key có sẵn, **skip list** cho key mới.
> 3. Ghi page ra đĩa gọi là **reconciliation**: bản commit mới nhất vào data file ở một block mới; các bản cũ còn cần thì vào **history store** (`WiredTigerHS.wt`).
> 4. MVCC = snapshot theo transaction id + timestamp. Người đọc cũ **ghim** lịch sử; lịch sử bị ghim làm history store phình và ghi chậm.
> 5. **Checkpoint** mỗi 60 giây là ảnh nhất quán copy-on-write; **journal** (WAL, nén snappy, sync mỗi 100 ms) lấp khoảng giữa.
> 6. Trên replica set, bảng dữ liệu người dùng không ghi journal; journal chủ yếu chứa **oplog**, và khôi phục là nạp checkpoint ổn định rồi phát lại oplog.
> 7. Cache mặc định = max(50% × (RAM − 1 GB), 256 MB). Eviction có ba thước đo (tổng 80/95%, bẩn 5/20%, update 2,5/10%); vượt trigger thì **luồng client tự evict**.
> 8. Nén mặc định: snappy theo block cho collection, prefix compression cho index, zstd cho time series.

---

## 0. Ẩn dụ: sổ cái không bao giờ tẩy xoá

Một phòng kế toán có quy tắc: **trang sổ đã đóng vào tủ thì không ai được sửa**.

| Ở phòng kế toán | Trong WiredTiger |
|---|---|
| Trang sổ trong tủ | Block trên đĩa (bất biến) |
| Bản photo trang sổ đặt trên bàn | Ảnh đĩa của page trong cache |
| Giấy nhớ dán chồng lên một dòng, tờ mới nhất nằm trên | Update chain |
| Dải giấy chèn giữa hai dòng cho mục mới | Skip list của khe giữa hai key |
| Chép lại trang sạch từ bản photo + giấy nhớ, cất vào chỗ trống mới trong tủ | Reconciliation, copy-on-write |
| Giấy nhớ cũ mà kiểm toán viên còn cần được chuyển vào hộp lưu trữ | History store |
| Mỗi phút cập nhật mục lục tủ một lần, sau khi mọi trang mới đã vào chỗ | Checkpoint |
| Sổ nháp ghi mọi việc theo thứ tự thời gian | Journal |
| Bàn đầy thì người đang chờ phục vụ phải tự dọn bớt | Luồng client làm eviction |

PostgreSQL thì sửa ngay trên trang trong tủ, và bù lại bằng sổ nháp ghi cả ảnh trang (full-page write). ◇

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MongoDB hiện hành: **9.0** (GA 2026-09-28, bản vá 9.0.10 ngày 2026-12-16). [W10]
> - WiredTiger là storage engine duy nhất cho dữ liệu trên đĩa. Từ 6.1 journal luôn bật; tuỳ chọn tắt journal đã bị gỡ. [W2]
> - 9.0.9 thêm danh sách cho phép (allowlist) cho các khoá `configString` của WiredTiger mà người dùng được đặt. [W10]
> - Tài liệu kiến trúc WiredTiger tôi đọc mang nhãn phiên bản 12.0.0 và tự cảnh báo rằng nó có thể lệch so với mã nguồn của một bản phát hành cụ thể. [W3][W9]
> - Lab chạy trên **MongoDB 9.0.9**, một node replica set với `--wiredTigerCacheSizeGB 0.25`, và một standalone mặc định, trên máy 8 GB RAM.

---

## 2. Bố cục trên đĩa: một B-tree một file

Liệt kê `dbPath` của một server vừa tạo vài collection (lab):

```
collection-0af79a9e-….wt      ← B-tree của một collection
index-204ae539-….wt           ← B-tree của một index
WiredTigerHS.wt               ← history store (bản cũ)
WiredTiger.wt                 ← metadata của engine (vị trí root, checkpoint của từng file)
WiredTiger.turtle             ← trỏ tới checkpoint mới nhất của file metadata
_mdb_catalog.wt, sizeStorer.wt← catalog và bộ đếm kích thước của MongoDB
journal/WiredTigerLog.0000000002   journal/WiredTigerPreplog.…   ← WAL và file cấp phát sẵn
```

Chuỗi cấu hình tạo bảng mà lab đọc được qua `collStats` cho thấy thiết kế:

| | Collection | Index |
|---|---|---|
| `key_format` | `q` (số nguyên 64-bit: **RecordId**) | `u` (chuỗi byte: khoá index đã mã hoá) |
| `value_format` | `u` (chuỗi byte: tài liệu BSON) | `u` |
| `leaf_page_max` | 32 KB | 16 KB |
| `internal_page_max` | 4 KB | 16 KB |
| `allocation_size` | 4 KB | — |
| `memory_page_max` | 10 MB | — |
| `block_compressor` | `snappy` | (không) |
| `prefix_compression` | `false` | `true` |
| `split_pct` | 90 | — |

Ba điều rút ra:

1. **Collection không phải heap.** Nó là một B-tree được sắp theo RecordId. Tìm theo `_id` là hai lần xuống cây: B-tree index `_id → RecordId`, rồi B-tree collection `RecordId → tài liệu`. Về số bước, giống PostgreSQL tra index rồi tra heap; khác ở chỗ "heap" của MongoDB tự nó là cây có thứ tự.
2. **Mỗi block gồm một page kèm header**, kích thước là bội số của `allocation_size` 4 KB. [W9] `leaf_page_max` 32 KB là kích thước **trước khi nén**; sau snappy thường chỉ còn vài block 4 KB.
3. **Giá trị lớn** (tài liệu vài MB) không nằm gọn trong page 32 KB; chúng được lưu ngoài page lá dưới dạng overflow. ◇ `leaf_value_max` lab đọc được là 64 MB.

Mỗi block có checksum, mặc định bật và phủ toàn bộ block; địa chỉ của block (*address cookie*) gồm offset, kích thước và checksum, nên page cha "biết" checksum của page con và phát hiện được block hỏng hoặc đặt sai chỗ khi đọc. [W9]

---

## 3. Một page trong cache

![[Database-Mastery/assets/dbm-doc-02-page-va-update-chain.svg]]

### 3.1 Cấu trúc

Khi một page được nạp, block manager trả về buffer của block; nó được giải mã, giải nén, rồi WiredTiger dựng cấu trúc chỉ mục để tìm nhị phân trên các key. [W3]

- `WT_REF`: đại diện cho một page, **đang** trong cache hoặc **chưa** nạp. Page nội bộ giữ một mảng `WT_REF` trỏ tới các con. [W3]
- `WT_PAGE`: page trong cache; trỏ tới buffer chứa ảnh đĩa đã giải nén. Page lá row-store có mảng `WT_ROW`, mỗi phần tử một cặp key–value, cho phép tìm nhị phân. [W3]
- `WT_PAGE_MODIFY`: chỉ được cấp phát ở **lần sửa đầu tiên**. Với page lá, nó giữ một mảng con trỏ `WT_UPDATE`, mỗi phần tử ứng với một cặp key–value trên page. [W3]
- **Update chain:** nhiều lần sửa cùng một key được nối thành danh sách liên kết đơn, **bản mới nhất ở đầu**. [W3][W8] Xoá là thêm một update mang giá trị *tombstone*. [W3]
- **Skip list cho key mới:** mỗi khe giữa hai key có sẵn có một skip list `WT_INSERT`, cộng một cho khe trước key đầu và một cho khe sau key cuối. [W3]

Gần như mọi thao tác trên các cấu trúc này là **lock-free**. [W3] Đó là nền của "document-level concurrency": hai client sửa hai tài liệu khác nhau trên cùng một page không chặn nhau; MongoDB chỉ dùng intent lock ở mức global, database và collection. [W1]

### 3.2 Vì sao thiết kế như vậy

Ảnh đĩa bất biến cho ba lợi ích cùng lúc: người đọc không cần latch để chống người ghi; không cần full-page write vì block cũ không bị ghi đè nên không có trang rách; và chính update chain **là** dữ liệu MVCC, không cần cấu trúc riêng. Giá phải trả là bộ nhớ: mỗi update là một cấp phát riêng mang **toàn bộ giá trị mới** của tài liệu (hoặc một bản ghi delta với thay đổi nhỏ ◇), và page chỉ "sạch" lại sau reconciliation.

---

## 4. MVCC: snapshot, timestamp và history store

### 4.1 Luật nhìn thấy

Mỗi transaction nhận một id duy nhất toàn cục trước lần ghi đầu tiên, và id đó được ghi lên từng thao tác của nó. Transaction snapshot chụp danh sách các transaction đang chạy lúc nó bắt đầu; một update **không** nhìn thấy được nếu id của nó nằm trong danh sách đó hoặc lớn hơn id lớn nhất trong snapshot. [W8]

Bên trên là lớp **timestamp** 64-bit do tầng trên (MongoDB) gán; MongoDB dùng thời gian của oplog. Một thao tác chỉ nhìn thấy được khi **cả** transaction id **và** timestamp của nó đều nhìn thấy được với người đọc. [W8] Hai mốc toàn cục quan trọng [W8]:

- **oldest timestamp:** mọi transaction đang chạy đều nhìn thấy tới mốc này; lịch sử cũ hơn không ai cần.
- **stable timestamp:** mốc mà checkpoint lấy làm ranh giới; với MongoDB nó bám theo điểm majority commit (DOC-03).

Chỉ isolation **snapshot** được hỗ trợ cho ghi, và là mặc định. [W8]

### 4.2 Thứ tự đọc một key

Người đọc đi theo đúng ba bước [W5][W8]:

1. Duyệt update chain từ đầu, dừng ở update đầu tiên nhìn thấy được.
2. Nếu không có, xét giá trị trong ảnh đĩa của page.
3. Nếu vẫn không nhìn thấy được, tra **history store** bằng `search_near`, từ bản mới nhất của key đó lùi dần về bản cũ.

### 4.3 History store

`WiredTigerHS.wt` là **một** bảng row-store dùng chung cho mọi bảng người dùng. [W5]

| Thành phần | Nội dung |
|---|---|
| Khoá | (id của B-tree nguồn, key của bản ghi, **start timestamp**, bộ đếm) |
| Giá trị | (**stop timestamp**, durable timestamp, kiểu update, giá trị) |

Bản ghi vào history store **lúc reconciliation**: bản commit mới nhất thành giá trị trên đĩa của data file, các bản cũ hơn sang history store trừ khi đã lỗi thời. [W5] Dọn dẹp cũng dựa trên mốc toàn cục: một bản có stop timestamp nhỏ hơn oldest timestamp và stop transaction id nhìn thấy được với mọi transaction thì bị bỏ khi page history store đó được reconcile; checkpoint có thể xoá cả page chỉ còn những bản như vậy. [W5]

MongoDB giữ lịch sử ít nhất `minSnapshotHistoryWindowInSeconds` giây [W1]; trên node lab tham số này là **300**. Nghĩa là ngay cả khi không có người đọc nào, một replica set vẫn giữ khoảng năm phút lịch sử ghi.

### 4.4 So với PostgreSQL

| | PostgreSQL ◇ | WiredTiger |
|---|---|---|
| Bản cũ nằm ở | Ngay trong heap, cạnh bản mới (tuple chết) | Update chain trong RAM, rồi history store |
| Ghi đè | Tại chỗ trên page 8 KB | Không bao giờ; block mới mỗi lần ghi page |
| Chống trang rách | Full-page write trong WAL | Không cần: block cũ còn nguyên tới khi checkpoint mới hoàn tất |
| Dọn bản cũ | VACUUM quét heap và index | Trong lúc reconciliation, eviction và checkpoint |
| Điều ngăn dọn dẹp | Transaction cũ nhất (xmin horizon) | Người đọc cũ nhất và oldest timestamp |
| Bệnh mạn tính | Bloat trong heap và index | History store phình, cache bị ghim |
| Index trỏ tới | Vị trí vật lý (ctid): update phải chạm index trừ khi HOT | RecordId logic: update không đổi field có index thì **không** chạm index ◇ |

Điểm chung cốt lõi: **một người đọc treo lâu là kẻ thù của mọi engine MVCC.**

---

## 5. Reconciliation và block manager

**Reconciliation** biến page trong cache (ảnh đĩa + update chain + skip list) thành một hoặc nhiều ảnh page mới; page vượt `leaf_page_max` bị tách (`split_pct` 90 nghĩa là page mới được nhồi tới 90%). ◇ Nó chạy trong hai hoàn cảnh: eviction cần giải phóng một page bẩn, hoặc checkpoint cần mọi page bẩn có bản sạch trên đĩa. [W4][W6]

**Block manager** quản lý chỗ trống trong mỗi file bằng ba danh sách extent cho mỗi checkpoint [W9]:

- `alloc`: vùng đã cấp cho checkpoint này (skip list theo offset).
- `avail`: vùng trống (hai skip list: theo offset và theo kích thước).
- `discard`: vùng được giải phóng trong checkpoint hiện tại.

Luật bất biến: **block đã ghi không bao giờ bị sửa tại chỗ.** Sửa một page rồi reconcile sinh ra block mới; block cũ chỉ về `avail` khi không còn checkpoint nào tham chiếu nó. [W6][W9] Cấp phát mặc định theo *best fit* trên skip list kích thước. [W9]

Hệ quả trực tiếp: file chỉ co lại khi vùng trống nằm ở **cuối file**; còn không thì phải chạy `compact`, vốn chuyển page về đầu file theo *first fit* và cần hai checkpoint mới bỏ được block cũ. [W6][W9]

---

## 6. Độ bền: checkpoint và journal

![[Database-Mastery/assets/dbm-doc-02-checkpoint-va-journal.svg]]

### 6.1 Checkpoint

MongoDB cấu hình WiredTiger tạo checkpoint mỗi **60 giây**. [W1] Trình tự [W6]:

1. Chỉ một checkpoint chạy tại một thời điểm. Trước khi mở transaction của mình, checkpoint chờ eviction hạ lượng dữ liệu bẩn về mức mục tiêu, để phần việc trong vùng tới hạn nhỏ lại.
2. **Prepare:** dưới khoá schema và khoá transaction toàn cục, checkpoint mở một transaction snapshot và gom các B-tree cần xử lý. B-tree sạch bị loại.
3. **Data files:** với mỗi B-tree, page bẩn được reconcile, page sạch bỏ qua.
4. **History store** được checkpoint **sau** data files, vì bước 3 có thể sinh thêm ghi vào history store.
5. **Flush:** fsync mọi file đã checkpoint.
6. **Metadata:** ghi mục metadata mới cho từng file; file metadata được checkpoint cuối cùng, và vị trí của nó ghi vào file **turtle**. WiredTiger giữ hai checkpoint.

Checkpoint cũ vẫn hợp lệ trong lúc cái mới đang ghi; cái mới chỉ thành chính thức khi metadata được cập nhật một cách nguyên tử, sau đó page của checkpoint cũ mới được giải phóng. [W1] Với `use_timestamp=true`, `stable_timestamp` hiện hành được ghi vào metadata của checkpoint; khi khởi động lại, WiredTiger khôi phục mốc đó và cuộn lùi các update mới hơn. [W6]

Lab: checkpoint gần nhất trên node thử mất 76 ms cho 41 B-tree bẩn, 13 B-tree bị bỏ qua vì sạch.

### 6.2 Journal

Journal là write-ahead log của WiredTiger, giữ mọi thay đổi giữa hai checkpoint. [W1] Chi tiết [W2]:

- Bản ghi journal được đệm trong RAM; phần còn trong bộ đệm **có thể mất** khi `mongod` chết đột ngột.
- Journal được sync xuống đĩa: mỗi **100 ms** (`storage.journal.commitIntervalMs`); khi có lệnh ghi kèm hoặc ngầm định `j: true`; khi tạo file journal mới (mỗi file khoảng 100 MB); và trên secondary, sau mỗi lô áp dụng oplog.
- Nén snappy theo mặc định; bản ghi từ 128 byte trở xuống không nén.
- File tên `WiredTigerLog.<số thứ tự>` trong thư mục `journal`; WiredTiger cấp phát sẵn file và tự xoá file cũ không còn cần cho khôi phục.

Lab (thống kê `wiredTiger.log` sau các bài thử): 105 400 lần ghi log, 8 871 lần sync, 8 871 bản ghi "quá nhỏ để nén", 402 bản ghi được nén.

### 6.3 Replica set: oplog là WAL của dữ liệu

Tài liệu mô tả hai quy trình khôi phục khác nhau [W2]:

| | Standalone | Thành viên replica set |
|---|---|---|
| Bước 1 | Nạp checkpoint cuối | Nạp checkpoint **ổn định** cuối, lấy recovery timestamp |
| Bước 2 | Phát lại journal từ sau checkpoint | Cắt oplog để bỏ các lỗ hổng |
| Bước 3 | — | Phát lại **oplog** từ recovery timestamp |
| Journal chứa | Ghi vào mọi collection | Phần lớn là insert vào collection oplog |

Lab xác nhận ở tầng cấu hình bảng: trên standalone, collection người dùng có `log=(enabled=true)`; trên node replica set, collection người dùng có `log=(enabled=false)` trong khi `local.oplog.rs` có `log=(enabled=true)`. Dữ liệu người dùng trên replica set bền nhờ chuỗi: checkpoint ổn định + oplog được journal. So với PostgreSQL, đây là dùng **log logic** (oplog) cho cả nhân bản lẫn khôi phục, thay vì WAL vật lý.

---

## 7. Cache và eviction

![[Database-Mastery/assets/dbm-doc-02-nguong-eviction.svg]]

### 7.1 Hai tầng bộ nhớ

- **Cache nội bộ của WiredTiger:** page ở dạng đã giải nén. Mặc định là giá trị lớn hơn giữa 50% × (RAM − 1 GB) và 256 MB. [W1] Lab: máy 8 GB, log khởi động ghi `cache_size=3499M`.
- **Filesystem cache của hệ điều hành:** block ở dạng **trên đĩa**, tức đã nén. MongoDB dùng mọi RAM trống còn lại theo đường này. [W1]

Tài liệu khuyên **không tăng** cache nội bộ vượt mặc định. [W1] Lý do: RAM cho cache nội bộ là RAM lấy khỏi filesystem cache (nơi dữ liệu gọn hơn nhiều lần nhờ nén) và khỏi bộ nhớ cho kết nối, sort, aggregation.

### 7.2 Máy eviction

Một *eviction server* duyệt lần lượt các cây, nhớ vị trí trong từng cây, gom ứng viên, sắp theo lần truy cập cuối và giữ lại **một phần ba cũ nhất** (LRU xấp xỉ), rồi đẩy vào hàng đợi; các *worker* lấy page từ hàng đợi và evict. Có hai hàng đợi thường và một hàng đợi khẩn. [W4] MongoDB cấu hình `eviction=(threads_min=4,threads_max=4)` (log khởi động của lab).

- Page **sạch**: bỏ khỏi bộ nhớ là xong.
- Page **bẩn**: phải reconcile trước; nội dung lỗi thời bị bỏ, giá trị mới nhất ghi vào data store, giá trị cũ hơn vào history store. [W4]
- Một page không evict được khi có luồng khác đang đọc nó; eviction cần quyền truy cập độc quyền. [W4]

### 7.3 Ba cặp ngưỡng

| Thước đo | Target | Trigger | Nguồn |
|---|---|---|---|
| Tổng dung lượng cache đã dùng | 80% | 95% | [W7], lab |
| Dữ liệu bẩn | 5% | 20% | [W7], lab |
| Bộ nhớ cho update | 2,5% | 10% | lab (thống kê `eviction threshold updates …`) |

Ở **target**, các luồng eviction nền bắt đầu làm việc. Ở **trigger**, luồng ứng dụng bắt đầu tự evict page và bị ghìm lại, làm độ trễ tăng; nếu luồng nền không theo kịp, mức dùng cache có xu hướng nằm sát trigger. Ở 100%, thao tác đứng chờ. [W7] Tài liệu kiến trúc nói thẳng: khi cache quá đầy, luồng ứng dụng **phải làm việc eviction trước khi được đọc hoặc ghi tiếp**. [W4]

### 7.4 Nén

| Đối tượng | Mặc định | Lựa chọn khác |
|---|---|---|
| Collection | snappy theo block | zlib, zstd, none |
| Time series collection | zstd | — |
| Index | prefix compression | tắt được |
| Journal | snappy | đổi được, kể cả không nén |

Nguồn: [W1]. Lab trên 20 000 tài liệu trung bình 1 034 byte (một đoạn văn lặp lại cộng 40 ký tự ngẫu nhiên):

| `block_compressor` | Kích thước logic | `storageSize` | Tỷ lệ |
|---|---|---|---|
| none | 20,7 MB | 21,3 MB | 0,97 |
| snappy | 20,7 MB | 2,24 MB | 9,2 |
| zlib | 20,7 MB | 1,50 MB | 13,8 |
| zstd | 20,7 MB | 1,47 MB | 14,1 |

Dữ liệu thử rất dễ nén; đừng lấy tỷ lệ này làm dự báo. Điều đáng nhớ là **thứ bậc** và việc dữ liệu trong cache nội bộ luôn ở dạng chưa nén: 2,24 MB trên đĩa là 20,7 MB trong cache.

---

## 8. Những vấn đề hóc búa

### 8.1 Người đọc treo lâu làm ghi chậm và history store phình

**Hiện tượng.** Một job báo cáo mở transaction snapshot (hoặc một cursor dài) rồi chạy nhiều phút. Trong lúc đó thông lượng ghi giảm, `WiredTigerHS.wt` lớn nhanh, đĩa đầy dần.

**Nguyên nhân.** Người đọc cũ nhất giữ chân các mốc dọn dẹp. Mọi bản cũ mà nó còn có thể cần đều phải sống: ban đầu trong update chain (tốn cache), rồi qua reconciliation sang history store (tốn I/O và đĩa). Mỗi lần ghi page giờ kéo theo ghi vào history store, và chính history store cũng là một B-tree cần cache và eviction.

**Đo (lab).** Collection 100 000 tài liệu khoảng 850 byte, cache 256 MB, mỗi vòng `updateMany` tăng một field trên toàn bộ:

| Tình huống | Thời gian mỗi vòng | `WiredTigerHS.wt` sau vòng |
|---|---|---|
| Không có người đọc cũ (3 vòng) | 5,3 s · 5,0 s · 5,1 s | 80 → 99 → 110 MB |
| Có một transaction snapshot mở (4 vòng) | 5,4 s · 12,9 s · 10,2 s · 17,2 s | 125 → 138 → 174 → 276 MB |

Sau đó người đọc cũ quét cả collection và vẫn thấy đúng 100 000 tài liệu ở phiên bản lúc nó bắt đầu, nhưng mất **2,9 s**; một người đọc mới quét cùng dữ liệu mất **0,3 s**. Người đọc cũ phải lần qua history store cho từng key (bước 3 ở mục 4.2).

Hai quan sát phụ: history store lớn lên **ngay cả khi không có người đọc** (từ 4 MB lên 110 MB), khớp với cửa sổ lịch sử 300 giây ở mục 4.3; và thời gian ghi không tăng đều mà giật theo từng đợt eviction.

**Hệ thống tự bảo vệ đến đâu.** Transaction có trần thời gian sống mặc định 60 giây (DOC-06). Cursor và thao tác đọc thường không giữ snapshot xuyên suốt mà nhả định kỳ. ◇ Nhưng không có trần cứng cho kích thước history store.

**Phát hiện.** `serverStatus().wiredTiger.cache`: `history store table on-disk size`, `history store table insert calls`; `db.currentOp()` lọc theo thời gian chạy và theo transaction đang mở; kích thước file `WiredTigerHS.wt`.

**Xử lý.** Đặt `maxTimeMS` cho truy vấn báo cáo; không giữ transaction mở trong lúc chờ I/O ngoài; đọc báo cáo dài từ một secondary dành riêng; chia việc quét lớn thành nhiều đoạn theo khoảng `_id`.

### 8.2 Cache đầy: khi client tự làm eviction

**Hiện tượng.** p99 đột ngột tăng gấp nhiều lần trong khi CPU và đĩa chưa bão hoà rõ ràng. Thường đi kèm một đợt ghi dồn dập hoặc một truy vấn quét lớn.

**Nguyên nhân.** Một trong ba thước đo vượt trigger. Phổ biến nhất không phải "tổng 95%" mà là **bẩn 20%** hoặc **update 10%**: ghi nhanh hơn tốc độ các luồng eviction reconcile và ghi ra đĩa. Khi đó luồng xử lý request của client bị buộc tự evict. Một request `find` vô hại vì thế có thể phải trả chi phí nén và ghi page của người khác.

**Đo.** Trong lab 8.1, mức bẩn dao động 5,5% tới 17,5% và mức update tới 8,1% trên cache 256 MB; bộ đếm `application thread time evicting (usecs)` tăng từ 0,2 s lên 3,1 s tích luỹ. Các thống kê đáng theo dõi: `tracked dirty bytes in the cache`, `bytes allocated for updates`, `bytes currently in the cache` so với `maximum bytes configured`, và các bộ đếm `application threads eviction requested with cache fill ratio …`.

**Giới hạn của việc "tăng cache".** Tăng cache làm ngưỡng tuyệt đối xa hơn nhưng không tăng tốc độ ghi của đĩa; nếu tốc độ sinh dữ liệu bẩn vượt khả năng ghi kéo dài, cache lớn hơn chỉ hoãn thời điểm chạm trigger và làm mỗi checkpoint nặng hơn.

**Xử lý.** Giảm lượng byte bẩn sinh ra cho mỗi thao tác logic: tài liệu nhỏ hơn (mỗi update mang cả giá trị mới), ít index hơn (mỗi index là một cây bị làm bẩn thêm), ghi theo lô vừa phải. Bảo đảm đĩa đủ IOPS cho checkpoint và eviction cùng lúc. Giữ working set vừa cache.

### 8.3 Tài liệu "nóng": write conflict và retry ngầm

**Hiện tượng.** Một bộ đếm toàn cục hoặc một tài liệu "tổng hợp" được nhiều luồng `$inc` cùng lúc. Kết quả đúng, nhưng thông lượng thấp bất thường và CPU cao.

**Nguyên nhân.** WiredTiger dùng optimistic concurrency: không khoá tài liệu trước. Khi phát hiện hai thao tác đụng nhau, một bên nhận write conflict và MongoDB **tự thử lại** thao tác đó một cách trong suốt. [W1] Với một lệnh ghi đơn lẻ, client không thấy lỗi; thấy độ trễ.

**Đo (lab).** 8 luồng, mỗi luồng 2 000 lần `$inc` trên **cùng một** tài liệu: giá trị cuối đúng 16 000, mất 26,5 s, và bộ đếm `metrics.operation.writeConflicts` tăng **65 628**. Trung bình mỗi lần ghi thành công phải trả hơn bốn lần thử hỏng.

**So với PostgreSQL.** PostgreSQL xếp hàng: `UPDATE` thứ hai chờ row lock rồi chạy tiếp. WiredTiger để các bên chạy rồi cho bên thua làm lại. Ít tranh chấp thì optimistic rẻ hơn; tranh chấp cao trên một key thì nó đốt CPU cho việc làm lại.

**Xử lý.** Tránh tài liệu mà mọi request đều ghi. Chia bộ đếm thành nhiều mảnh rồi cộng khi đọc; gom tăng giảm ở ứng dụng rồi ghi theo nhịp; hoặc dùng pattern computed với cập nhật theo lô. Trong transaction đa tài liệu, write conflict **không** được retry ngầm mà trả lỗi (DOC-06).

### 8.4 "Đã trả OK" chưa chắc đã bền

**Hiện tượng.** Standalone hoặc ghi với `w: 1`, server mất điện, vài lệnh ghi vừa được xác nhận biến mất.

**Nguyên nhân.** Xác nhận mặc định không chờ journal sync. Bản ghi journal nằm trong bộ đệm tới lần sync kế tiếp, tối đa khoảng 100 ms. [W2] Muốn chờ phải yêu cầu `j: true`.

**Trên replica set.** `w: "majority"` ngầm định `j: true` khi `writeConcernMajorityJournalDefault` là true. Nếu đặt nó thành false, ghi majority được xác nhận trước khi tới journal trên đĩa, và **có thể bị rollback** nếu đa số node cùng mất dữ liệu tạm thời, ví dụ cùng sập rồi khởi động lại. [W2]

**So với PostgreSQL.** `j: false` tương đương `synchronous_commit = off`: mất một cửa sổ nhỏ, không hỏng dữ liệu. `j: true` tương đương `synchronous_commit = on`. ◇

**Xử lý.** Dữ liệu không được mất: `w: "majority"` và giữ nguyên mặc định journal. Chi tiết về write concern ở DOC-03.

### 8.5 Xoá dữ liệu nhưng đĩa không nhỏ lại

**Hiện tượng.** Xoá 70% tài liệu của một collection; `storageSize` gần như không đổi.

**Nguyên nhân.** Block được giải phóng vào danh sách `avail` **của file đó** để dùng lại cho lần ghi sau, không trả cho hệ điều hành. File chỉ được cắt ngắn khi vùng trống nằm ở cuối. [W6][W9] Thêm một độ trễ: block chỉ thật sự trống khi mọi checkpoint cũ tham chiếu nó đã bị xoá. [W6]

**Đây chưa chắc là vấn đề.** Collection còn nhận ghi sẽ dùng lại chỗ trống. Chỉ là vấn đề khi dữ liệu giảm vĩnh viễn và cần lấy lại đĩa.

**Xử lý.** `compact` trên từng collection (chạy first fit, cần hai checkpoint để bỏ block cũ [W9]); hoặc đồng bộ lại một secondary từ đầu rồi luân phiên. Với dữ liệu hết hạn theo thời gian, xoá cả collection (mỗi tháng một collection) trả lại file ngay; TTL index thì không.

### 8.6 Tài liệu lớn nhân chi phí ở mọi tầng

**Hiện tượng.** Hai hệ thống cùng số thao tác ghi mỗi giây; hệ có tài liệu 200 KB chạm trigger eviction, hệ có tài liệu 2 KB thì không.

**Nguyên nhân.** Xâu chuỗi các cơ chế ở trên: (1) mỗi update tạo một phần tử chain mang giá trị mới của tài liệu; (2) reconciliation ghi lại cả page lá chứa nó, hoặc cả chuỗi overflow; (3) bản cũ còn cần thì thành một bản ghi history store, cũng mang giá trị; (4) oplog nhận một entry (DOC-03). Lab ở mục 4: 80 000 lần update sinh khoảng 69 000 lần insert vào history store.

**Xử lý.** Đây là lý do tầng storage đứng sau lời khuyên mô hình hoá ở [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]]: tách phần hay đổi (bộ đếm, trạng thái) khỏi phần lớn và ít đổi (nội dung, mảng lịch sử).

---

## 9. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Chạy ngày 2026-12-23 trên **MongoDB 9.0.9** (bản conda-forge), PyMongo 4.20.3, máy 8 GB RAM. Node replica set khởi động với `--replSet rs0 --wiredTigerCacheSizeGB 0.25`. Số thời gian chỉ có ý nghĩa tương đối.

### Lab 1 — Đọc cấu hình bảng và file

```python
st = db.command("collStats", "d")
print(st["wiredTiger"]["creationString"])            # leaf_page_max=32KB, block_compressor=snappy, key_format=q …
print(st["indexDetails"]["x_1"]["creationString"])   # prefix_compression=true, leaf_page_max=16k …
```

```bash
ls $DBPATH $DBPATH/journal
grep -o '"config":"[^"]*"' mongod.log | head -1      # cache_size=…, eviction=(threads_min=4,threads_max=4), log=(…compressor=snappy)
```

### Lab 2 — So sánh bộ nén

```python
for name, comp in (("c_snappy", "snappy"), ("c_zstd", "zstd"), ("c_zlib", "zlib"), ("c_none", "none")):
    db.create_collection(name, storageEngine={"wiredTiger": {"configString": "block_compressor=" + comp}})
    db[name].insert_many(docs)
client.admin.command("fsync")
for name in (...):
    s = db.command("collStats", name); print(name, s["size"], s["storageSize"])
```

### Lab 3 — Write conflict trên tài liệu nóng

```python
before = client.admin.command("serverStatus")["metrics"]["operation"]["writeConflicts"]
# 8 luồng, mỗi luồng 2000 lần: update_one({"_id": 1}, {"$inc": {"n": 1}})
after = client.admin.command("serverStatus")["metrics"]["operation"]["writeConflicts"]
# n == 16000; after - before == 65628 trong lần chạy của tôi
```

### Lab 4 — Người đọc cũ và history store

```python
from pymongo.read_concern import ReadConcern
s = client.start_session(); s.start_transaction(read_concern=ReadConcern("snapshot"))
v0 = db.p.find_one({"_id": 7}, session=s)["v"]
for r in range(4):
    db.p.update_many({}, {"$inc": {"v": 1}})                      # đo thời gian, đọc thống kê cache
sum(1 for d in db.p.find({}, {"v": 1}, session=s) if d["v"] == v0)   # 100000, chậm ~10 lần so với người đọc mới
```

Theo dõi song song: kích thước `WiredTigerHS.wt` và các khoá `tracked dirty bytes in the cache`, `bytes allocated for updates`, `application thread time evicting (usecs)` trong `serverStatus().wiredTiger.cache`.

### Lab 5 — Bảng nào được ghi journal

```python
import re
cs = db.command("collStats", "d")["wiredTiger"]["creationString"]
print(re.search(r"log=\(([^)]*)\)", cs).group(1))
# standalone: enabled=true · replica set, collection người dùng: enabled=false · local.oplog.rs: enabled=true
```

**Chưa chạy:** thử nghiệm giật điện (`kill -9` giữa lúc ghi `j: false`) để đo cửa sổ mất dữ liệu; và thử nghiệm đẩy cache tới 95%/100%. Các mô tả tương ứng dựa trên tài liệu.

---

## 10. Hiểu lầm thường gặp

> [!question]- "MongoDB lưu collection dạng heap như PostgreSQL"
> Collection là một B-tree có khoá là RecordId 64-bit (`key_format=q` trong lab). Index trỏ tới RecordId, không trỏ tới vị trí vật lý.

> [!question]- "WiredTiger khoá ở mức tài liệu"
> Không có khoá tài liệu theo nghĩa pessimistic. Engine dùng optimistic concurrency với intent lock ở mức global, database, collection; xung đột được phát hiện rồi thao tác thua được thử lại. [W1]

> [!question]- "Cache càng lớn càng tốt"
> Tài liệu khuyên không tăng cache nội bộ quá mặc định. RAM ngoài cache nội bộ không bỏ phí: nó là filesystem cache giữ block đã nén. [W1]

> [!question]- "Checkpoint 60 giây nghĩa là có thể mất 60 giây dữ liệu"
> Không. Journal lấp khoảng giữa hai checkpoint; cửa sổ mất tối đa là khoảng sync journal 100 ms với ghi không yêu cầu `j: true`. [W1][W2]

> [!question]- "Trên replica set mọi lần ghi đều vào journal hai lần (dữ liệu và oplog)"
> Trên node lab 9.0.9, collection người dùng có `log=(enabled=false)`; chỉ oplog được ghi journal. Khôi phục dựa trên checkpoint ổn định cộng phát lại oplog. [W2]

> [!question]- "MongoDB không cần VACUUM nên không có bloat"
> Việc dọn bản cũ diễn ra ngầm trong reconciliation và checkpoint, nhưng vẫn bị người đọc cũ ngăn lại, và chỗ trống sau khi xoá không tự trả cho hệ điều hành. Bloat đổi dạng, không biến mất.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. `find({_id: X})` chạm bao nhiêu B-tree?
> Hai: index `_id` để lấy RecordId, rồi B-tree của collection để lấy tài liệu. Nếu truy vấn được phủ hoàn toàn bởi index thì chỉ một.

> [!question]- Câu 2. Một key có chain B3 (chưa commit) → B2 (ts 80) → B1 (ts 70), ảnh đĩa là B. Người đọc có read timestamp 75 thấy gì?
> B3 không thấy (chưa commit). B2 có ts 80 > 75, không thấy. B1 có ts 70 ≤ 75 và đã commit: thấy **B1**.

> [!question]- Câu 3. Page đó vừa được reconcile và evict. Cùng người đọc đó quay lại. Nó tìm B1 ở đâu?
> Page nạp lại có giá trị trên đĩa B2 (bản commit mới nhất lúc reconcile), không nhìn thấy được với read timestamp 75. Nó tra history store theo (btree, key) và gặp bản có start ts 70, stop ts 80: B1.

> [!question]- Câu 4. Vì sao history store được checkpoint sau các data file?
> Vì reconcile data file trong checkpoint có thể đẩy thêm bản cũ sang history store. Checkpoint history store trước sẽ bỏ sót chúng.

> [!question]- Câu 5. Mức bẩn đang 19%, tổng cache 70%. Hệ thống đang ở trạng thái nào và điều gì sắp xảy ra?
> Tổng còn dưới target 80%, nhưng bẩn đã vượt target 5% từ lâu và sát trigger 20%. Luồng eviction nền đang chạy hết sức; chạm 20% thì luồng client bị ghìm và phải tự evict.

> [!question]- Câu 6. Trên replica set, vì sao không ghi journal cho collection người dùng mà vẫn bền?
> Mọi thay đổi dữ liệu đã có một entry trong oplog, và oplog được journal. Sau khi sập, engine nạp checkpoint ổn định rồi phát lại oplog từ recovery timestamp, dựng lại đúng các thay đổi đó.

> [!question]- Câu 7. Xoá 90% tài liệu rồi `storageSize` vẫn như cũ. Insert tiếp có làm file lớn thêm không?
> Trước mắt thì không: block trống nằm trong danh sách `avail` của file và được cấp lại theo best fit. File chỉ lớn thêm khi `avail` không còn extent phù hợp.

---

## 12. Checklist thực hành

- [ ] Biết kích thước cache nội bộ đang dùng và không tăng nó nếu không có số đo chứng minh cần.
- [ ] Dashboard có ba tỷ lệ: tổng cache, bẩn, update, đặt cạnh ngưỡng 80/95, 5/20, 2,5/10.
- [ ] Theo dõi kích thước `WiredTigerHS.wt` và có cảnh báo khi nó tăng bất thường.
- [ ] Mọi truy vấn báo cáo và job dài có `maxTimeMS`; không có transaction mở chờ I/O ngoài.
- [ ] Theo dõi `metrics.operation.writeConflicts`; tìm và tách các tài liệu mà mọi request đều ghi.
- [ ] Ghi quan trọng dùng `w: "majority"`; `writeConcernMajorityJournalDefault` giữ mặc định.
- [ ] Biết collection nào giảm dữ liệu vĩnh viễn và có kế hoạch `compact` hoặc đồng bộ lại; dữ liệu theo thời gian được chia collection để xoá cả file.
- [ ] Chọn bộ nén có chủ đích: snappy cho đường nóng, zstd cho dữ liệu lưu trữ; đã đo trên dữ liệu thật.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] · các bài tiếp theo theo mã: DOC-03 Replica set, DOC-04 Sharding, DOC-05 Index và aggregation, DOC-06 Transaction.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Document-level concurrency, optimistic, intent lock, retry trong suốt; checkpoint 60 giây và tính hợp lệ của checkpoint cũ; `minSnapshotHistoryWindowInSeconds`; nén mặc định; công thức cache; filesystem cache giữ dạng nén; khuyến nghị không tăng cache | W1 |
| Journal: đệm, các thời điểm sync, 100 ms, file 100 MB, tên file, nén và ngưỡng 128 byte, luôn bật từ 6.1, quy trình khôi phục standalone và replica set, `writeConcernMajorityJournalDefault` | W2 |
| `WT_REF`, `WT_PAGE`, `WT_ROW`, `WT_PAGE_MODIFY`, `WT_UPDATE`, tombstone, skip list `WT_INSERT`, quy trình nạp page, lock-free | W3 |
| Eviction server, worker, hàng đợi, LRU xấp xỉ, sạch và bẩn, luồng ứng dụng bị kéo vào eviction, ý nghĩa target và trigger | W4 |
| History store: file, khoá, giá trị, thời điểm ghi, thứ tự đọc, điều kiện dọn | W5 |
| Các bước checkpoint, stable timestamp trong metadata, turtle, giữ hai checkpoint, điều kiện dùng lại block, cắt cuối file | W6 |
| Mặc định 80/95 và 5/20; hành vi ở trigger và ở 100% | W7 |
| Transaction id, snapshot, luật nhìn thấy, timestamp, oldest và stable, chain mới nhất ở đầu, chỉ snapshot cho ghi | W8 |
| Block, header, address cookie, checksum, `allocation_size` 4 KB, ba danh sách extent, best fit và first fit, không sửa tại chỗ, compaction | W9 |
| 9.0 GA, 9.0.10, allowlist `configString` | W10 |
| `creationString`, danh sách file, `cache_size=3499M`, 4 luồng eviction, ngưỡng update 2,5/10, tỷ lệ nén, 65 628 write conflict, số đo history store, `log=(enabled=…)`, cửa sổ 300 giây | Tôi chạy trực tiếp trên MongoDB 9.0.9 ngày 2026-12-23 |
| ◇ Mọi mô tả về PostgreSQL; overflow cho giá trị lớn; delta update; ý nghĩa `split_pct`; update không chạm index khi field index không đổi; cursor nhả snapshot định kỳ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **W1** — MongoDB Manual, *WiredTiger Storage Engine*: https://www.mongodb.com/docs/manual/core/wiredtiger/
- **W2** — MongoDB Manual, *Journaling*: https://www.mongodb.com/docs/manual/core/journaling/
- **W3** — WiredTiger Architecture Guide, *Cache*: https://source.wiredtiger.com/develop/arch-cache.html
- **W4** — WiredTiger Architecture Guide, *Eviction*: https://source.wiredtiger.com/develop/arch-eviction.html
- **W5** — WiredTiger Architecture Guide, *History Store*: https://source.wiredtiger.com/develop/arch-hs.html
- **W6** — WiredTiger Architecture Guide, *Checkpoint*: https://source.wiredtiger.com/develop/arch-checkpoint.html
- **W7** — WiredTiger, *Cache and eviction tuning*: https://source.wiredtiger.com/develop/tune_cache.html
- **W8** — WiredTiger Architecture Guide, *Transactions*: https://source.wiredtiger.com/develop/arch-transaction.html
- **W9** — WiredTiger Architecture Guide, *Block Manager*: https://source.wiredtiger.com/develop/arch-block.html
- **W10** — MongoDB Manual, *Release Notes for MongoDB 9.0*: https://www.mongodb.com/docs/manual/release-notes/9.0/

> Lưu ý trung thực: (1) Tài liệu kiến trúc WiredTiger là của nhánh `develop` và tự ghi rằng có thể lệch với mã của từng bản; tôi không đối chiếu với mã nguồn WiredTiger đóng trong MongoDB 9.0.9. (2) Ngưỡng update 2,5%/10% chỉ có từ thống kê của server lab, trang tune cache không nêu. (3) Trang kiến trúc transaction không mô tả luật phát hiện write conflict; bài chỉ dùng mô tả ở mức MongoDB [W1] và số đo. (4) Phần so sánh PostgreSQL là kiến thức nền, đánh dấu ◇. (5) Thí nghiệm history store chạy một lần trên cache 256 MB cố tình nhỏ; trên cache lớn hiệu ứng xuất hiện muộn hơn nhưng cùng cơ chế. (6) Trang journaling có câu về "kích thước checkpoint tối đa mặc định 2 GB" mà tôi không hiểu đủ rõ để diễn giải, nên không đưa vào bài.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON|DOC-01 MongoDB: mô hình tài liệu và BSON]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|DOC-03 MongoDB: replica set]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|KV-02 Redis: cấu trúc dữ liệu bên trong]] · [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite: định dạng file, B-tree, rollback journal, WAL và khoá]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
