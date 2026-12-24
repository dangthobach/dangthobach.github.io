---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, search, elasticsearch, opensearch, lucene, inverted-index, segment, posting-list, doc-values, merge, learning]
aliases: [Lucene segment, inverted index internals, posting list, term dictionary, doc values, TieredMergePolicy, live docs]
---

# SRCH-01 — Inverted index và segment của Lucene

> **Bài này dành cho ai?** Bạn đã gọi `_search` của Elasticsearch hoặc OpenSearch, đã quen B-tree và heap của PostgreSQL, nhưng chưa nhìn thấy thứ nằm trên đĩa của một shard: term được tra thế nào, danh sách tài liệu nén ra sao, vì sao xoá một tài liệu không làm index nhỏ đi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search (vị trí của họ này trên bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài nền của track SRCH; năm bài sau (đường ghi, mapping và chấm điểm, thực thi truy vấn, cluster, đồng bộ và vector) đều dựa trên các cấu trúc ở đây.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một shard Elasticsearch/OpenSearch trên đĩa gồm những file gì, và file nào phục vụ câu hỏi nào?
> 2. Tra một term trong hàng trăm triệu term mất mấy bước, và vì sao biết rất nhanh rằng term **không** tồn tại?
> 3. Một posting list 10 triệu docID được nén thế nào để vừa nhỏ vừa nhảy cóc được?
> 4. Vì sao cần cả ba thứ lưu cùng một giá trị: inverted index, doc values và stored fields?
> 5. `DELETE` một tài liệu thì byte nào trên đĩa thay đổi? Bao giờ dung lượng được trả lại?
> 6. Merge policy quyết định gộp segment nào, và vì sao `force merge` trên index còn ghi là một cái bẫy?

> [!summary] TL;DR (8 dòng)
> 1. Một shard là **một Lucene index** = tập các **segment** + một file commit point `segments_N`. Mỗi segment là một inverted index hoàn chỉnh, tự chứa. [L1]
> 2. **Segment bất biến**: ghi một lần, không sửa. Ghi mới tạo segment mới; xoá chỉ tắt một bit trong file **live docs** (`.liv`). [L1][E3]
> 3. Tra term đi ba bước: **term index** (`.tip`, một trie tiền tố) → **khối term dictionary** (`.tim`, 25–48 mục) → **posting list** (`.doc`). [L3]
> 4. Posting list lưu **khoảng cách giữa các docID**, đóng gói bit theo **khối 256**, kèm skip data hai tầng (256 và 8192 doc) và *impacts* để bỏ qua khối không thể lọt top-k. [L2]
> 5. Inverted index trả lời "term → doc nào"; **doc values** (cột) trả lời "doc → giá trị gì" cho sort/aggregation; **stored fields** (hàng, nén theo khối) trả lại `_source`. Ba cấu trúc, ba mẫu truy cập. [L5][L6][E4]
> 6. **Norms** giữ độ dài field của từng doc, là đầu vào của BM25. [L1]
> 7. **Merge** đọc nhiều segment, ghi một segment mới và bỏ hẳn doc đã xoá. `TieredMergePolicy` mặc định: trần ~5 GB mỗi segment, 8 segment mỗi tầng, cho phép tới 20% doc đã xoá. [L4]
> 8. Thống kê dùng để chấm điểm (docFreq) **vẫn đếm doc đã xoá** cho tới khi merge dọn chúng (tôi đã đo, mục 10).

---

## 0. Ẩn dụ: bộ sách in nhiều tập và tờ đính chính

Một nhà xuất bản in bộ bách khoa theo từng **tập**. Tập đã in thì không sửa được nữa.

| Ở nhà xuất bản | Trong Lucene |
|---|---|
| Mỗi tập có bảng tra cứu cuối sách: từ → các trang | Mỗi segment có inverted index: term → posting list |
| Tập đã in không sửa | Segment bất biến |
| Có bài mới thì in thêm một tập mỏng | Mỗi lần flush sinh một segment nhỏ |
| Bài sai thì kẹp **tờ đính chính** "bỏ trang 37" vào tập đó | File `.liv`: bitset đánh dấu doc đã xoá |
| Sửa một bài = đính chính bài cũ + in bài mới ở tập mới | Update = delete + add |
| Tra một từ phải mở bảng tra cứu của **mọi** tập | Truy vấn chạy trên từng segment rồi gộp |
| Quá nhiều tập mỏng thì tái bản gộp thành một tập dày, bỏ luôn các trang đã đính chính | Merge |

Điểm ẩn dụ không phủ được: bảng tra cứu của Lucene còn lưu tần suất, vị trí từng từ, và có thêm hai "phụ lục" tổ chức theo số trang (doc values, stored fields).

---

## 1. Từ shard tới file

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Lucene**: tài liệu định dạng file tôi đọc là của bản **10.5.0**; codec mặc định tên `Lucene104` (tên codec chỉ đổi khi định dạng đổi). [L1] Lab ở mục 10 chạy trên đúng Lucene 10.5.0.
> - **OpenSearch**: bản mới nhất trên trang release là **3.10.1** (nhánh 2.x còn vá tới 2.19.8); OpenSearch 3.8.0 đã nâng Lucene lên 10.5.0. [O1]
> - **Elasticsearch**: release notes hiện có dòng 9.5.x và **9.6.0**. [E9] Tôi không tìm được trong phần trang đọc được dòng nào nêu phiên bản Lucene của 9.6, nên không khẳng định ở đây.
> - Hai hệ dùng chung Lucene, nên **mọi thứ trong bài này đúng cho cả hai**, trừ các thiết lập mang tên `index.*` mà tôi chỉ đối chiếu trên tài liệu Elasticsearch. OpenSearch tách nhánh từ Elasticsearch 7.10 ◇ nên phần lớn tên thiết lập trùng nhau, nhưng hãy kiểm tra lại trên bản bạn dùng.

Thứ bậc lưu trữ:

```
index (logic)  ──►  N primary shard  ──►  mỗi shard = 1 Lucene index (1 thư mục)
                                              ├── segments_N        commit point: danh sách segment hợp lệ
                                              ├── _0.*              segment 0 (bất biến)
                                              ├── _1.*              segment 1
                                              └── write.lock        chỉ một IndexWriter được mở
```

Tên file trong một segment, theo tài liệu codec của Lucene 10.5 [L1] và khớp với thư mục thật tôi liệt kê ở mục 10:

| Phần | Đuôi file | Trả lời câu hỏi | Mẫu truy cập |
|---|---|---|---|
| Segment info, field infos | `.si`, `.fnm` | Segment có bao nhiêu doc, field nào, kiểu gì | Đọc một lần khi mở |
| Term index | `.tip` (+ `.tmd`) | Term này có thể nằm ở khối nào | Theo tiền tố của term |
| Term dictionary | `.tim` | Term có tồn tại không, bao nhiêu doc chứa nó, posting ở đâu | Theo term |
| Postings | `.doc`, `.pos`, `.pay` (+ `.psm`) | Term → docID, tần suất, vị trí, offset/payload | Tuần tự + nhảy cóc |
| Norms | `.nvd`, `.nvm` | Field này của doc dài bao nhiêu | Theo docID |
| Doc values | `.dvd`, `.dvm`, `.dvs` | docID → giá trị (cột) | Theo docID, quét cột |
| Stored fields | `.fdt`, `.fdx`, `.fdm` | docID → nội dung gốc (hàng) | Theo docID, giải nén khối |
| Points | `.kdd`, `.kdi`, `.kdm` | Khoảng số, ngày, toạ độ | Cây theo giá trị |
| Vectors | `.vec`, `.vem`, `.veq`, `.vex` | Láng giềng gần nhất | Đồ thị HNSW |
| Live docs | `.liv` | Doc nào còn sống | Bitset theo docID |
| Compound | `.cfs`, `.cfe` | Gói các file trên thành một (mặc định cho segment nhỏ) | — |

Một giới hạn cứng đáng nhớ: docID là kiểu `int` của Java và được ghi xuống đĩa dạng Int32 [L1], nên một shard không vượt được khoảng 2 tỷ doc (kể cả doc đã xoá chưa merge, và mỗi nested object cũng là một doc riêng ◇).

![[Database-Mastery/assets/dbm-srch-01-giai-phau-segment.svg]]

---

## 2. Term dictionary và term index

### 2.1 Bài toán

Một field văn bản lớn có thể chứa hàng chục triệu term khác nhau. Cần: (a) tìm đúng một term, (b) duyệt theo tiền tố hoặc khoảng (`hop*`, range trên keyword), (c) biết sớm term **không có** để khỏi đọc đĩa. Hash table giải (a) nhưng hỏng (b). B-tree giải cả ba nhưng tốn chỗ vì lặp tiền tố.

### 2.2 BlockTree: từ điển chia khối + chỉ mục tiền tố

Lucene sắp toàn bộ term của một field theo thứ tự byte rồi cắt thành **khối**. Theo tài liệu writer hiện hành [L3]:

- Mỗi khối trong `.tim` chứa mặc định **25–48 mục**; mỗi mục là một term hoặc một tham chiếu tới khối con. Khối nào có quá 48 mục sẽ bị tách thành các *floor block*, và chỉ mục ghi byte dẫn đầu của từng khối con.
- Với mỗi term, `.tim` lưu thống kê (`docFreq`: số doc chứa term; `totalTermFreq`: tổng số lần xuất hiện) và metadata trỏ tới posting.
- `.tip` là **chỉ mục tiền tố → khối trên đĩa**, mỗi field một cấu trúc riêng. Ở codec hiện hành nó là một **trie**, lưu theo thứ tự duyệt sâu, mỗi nút kèm nhãn các con và con trỏ file. [L3]
- `.tmd` giữ thống kê cấp field: số term, `sumDocFreq`, `sumTotalTermFreq`, `docCount`, term nhỏ nhất và lớn nhất. [L3] Chính các số này (và `docFreq` của term) là nguyên liệu của BM25.

> [!note] FST hay trie?
> Rất nhiều tài liệu (và cả đề cương của bài này) nói term index của Lucene là một **FST** (finite state transducer). Điều đó đúng với các codec cũ ◇; tài liệu writer mang tên `Lucene103BlockTreeTermsWriter` mà tôi đọc mô tả `.tip` là trie. [L3] Ý tưởng không đổi: một cấu trúc nhỏ, dùng chung tiền tố, ánh xạ **tiền tố của term → vị trí khối**. Nếu bạn đang chạy Elasticsearch 7/8 hay OpenSearch 2.x thì index của bạn gần như chắc chắn vẫn dùng FST ◇.

### 2.3 Thứ tự thao tác khi tra `title:hop`

1. Đi trên trie của field `title` theo từng byte `h`, `o`, `p` tới nút sâu nhất còn khớp. Nếu ngay từ byte đầu đã không có nhánh, kết luận **term không tồn tại** mà chưa chạm vào `.tim`. Tài liệu nêu đúng công dụng này: chỉ mục dùng để xác định khi nào term không thể có trong `.tim`, tiết kiệm một lần seek. [L3]
2. Nút đó cho con trỏ tới một khối trong `.tim`. Đọc khối (tối đa 48 mục), quét tìm `hop`.
3. Mục tìm được cho `docFreq`, `totalTermFreq` và con trỏ vào `.doc`. Riêng term chỉ xuất hiện trong **một** doc thì docID được ghi thẳng vào term dictionary, không cần con trỏ sang `.doc`. [L2]

Độ phức tạp: bước 1 là O(độ dài term), bước 2 là hằng số (một khối). Không phụ thuộc số term của field theo kiểu log N như B-tree, nhưng phải lặp lại **cho từng segment**.

So với PostgreSQL: gần nhất là GIN, cũng gồm một cây các key và với mỗi key một danh sách (hoặc cây) các TID đã nén. Khác biệt cốt lõi là GIN được cập nhật tại chỗ (có pending list để gom ghi) ◇, còn Lucene không bao giờ sửa mà chỉ viết segment mới.

---

## 3. Posting list: nén và nhảy cóc

![[Database-Mastery/assets/dbm-srch-01-nen-posting-list.svg]]

### 3.1 Vì sao nén được nhiều

DocID trong một posting list luôn tăng dần. Lưu **khoảng cách** giữa hai docID liên tiếp cho ra các số nhỏ; số nhỏ cần ít bit. Term càng phổ biến thì khoảng cách càng nhỏ: một term xuất hiện ở một nửa số doc có khoảng cách trung bình là 2, tức khoảng 2 bit mỗi doc thay vì 32.

Kỹ thuật này có tên *Frame of Reference* (FOR): mã hoá delta, cắt thành khối, mỗi khối tự chọn một độ rộng bit vừa đủ cho giá trị lớn nhất của nó. [E8]

### 3.2 Định dạng hiện hành (Lucene 10.5)

Theo tài liệu `Lucene104PostingsFormat` [L2]:

- **Khối đóng gói cố định 256 số.** Delta của docID được đóng gói bit *không* patching: cả khối dùng chung một độ rộng bit, quyết định bởi giá trị lớn nhất trong khối.
- **Tần suất** (số lần term xuất hiện trong doc) nằm trong khối riêng, đóng gói *có* patching: vài giá trị ngoại lệ rất lớn được lưu riêng để không kéo độ rộng bit của cả khối lên.
- **Phần đuôi** không đủ 256 docID được mã VInt. Ví dụ term có 259 doc: một khối đóng gói 256 và một khối VInt 3.
- **Vị trí** nằm ở `.pos`, offset và payload ở `.pay`. Truy vấn chỉ cần "doc nào chứa term" không phải đọc hai file này; truy vấn cụm từ (`match_phrase`) thì phải.

> [!note] Con số 128 hay 256?
> Bài blog kinh điển của Elastic về FOR (2015) đã nói Lucene dùng khối 256 [E8]; nhiều tài liệu khác ghi 128 vì một số thế hệ codec dùng cỡ đó ◇. Với Lucene 10.5 tài liệu ghi rõ 256. [L2] Chi tiết này đổi theo codec, đừng thuộc lòng; điều cần nhớ là **nén theo khối cỡ cố định, mỗi khối một độ rộng bit**.

### 3.3 Skip data và impacts

Giao hai posting list (`hop AND dong`) không duyệt từng phần tử của cả hai. Thuật toán là *leapfrog*: lấy docID hiện tại của danh sách ngắn, gọi `advance(target)` trên danh sách dài để nhảy tới docID đầu tiên ≥ target, rồi đổi vai. Để `advance` không phải giải mã mọi khối, mỗi posting list có **skip data** [L2]:

- **Tầng 0**: một mục cho mỗi khối đóng gói (mỗi 256 doc).
- **Tầng 1**: một mục cho mỗi 32 khối (8192 doc).
- Mỗi mục cho biết docID biên và con trỏ file để nhảy thẳng tới khối kế tiếp.

Khi field có lưu tần suất, mỗi mục skip còn mang **impacts**: danh sách các cặp (tần suất, norm) "cạnh tranh nhất" trong đoạn đó. [L2] Từ impacts, bộ chấm điểm tính được **cận trên của điểm** mà bất kỳ doc nào trong khối có thể đạt. Nếu cận trên thấp hơn điểm của kết quả thứ k hiện có, cả khối bị bỏ qua mà không giải mã. Đây là họ thuật toán thường gọi là block-max WAND ◇. Hệ quả trực tiếp cho người dùng: lấy top 10 theo điểm nhanh hơn nhiều so với đếm chính xác tổng số kết quả, vì đếm chính xác buộc phải thăm mọi doc khớp.

---

## 4. Ba cấu trúc "theo docID"

Inverted index trả lời *term → doc*. Nhưng sort, aggregation và việc trả kết quả cần chiều ngược lại: *doc → giá trị*. Đảo ngược inverted index lúc truy vấn là quá đắt, nên Lucene lưu thêm.

### 4.1 Doc values: cột trên đĩa

Doc values là cấu trúc **hướng cột, dựng lúc index**, phục vụ sort, aggregation và script. [E4] Mỗi field một cột; mã hoá chọn theo dữ liệu [L5]:

| Kiểu | Dùng cho | Cách mã hoá |
|---|---|---|
| NUMERIC | số, ngày (một giá trị mỗi doc) | Trừ min rồi đóng gói bit; hoặc bảng tra khi dưới 256 giá trị khác nhau; hoặc chia cho ước chung lớn nhất (ví dụ timestamp tròn giây); cột hằng thì không tốn byte nào cho từng doc |
| SORTED | keyword một giá trị | **Từ điển** các giá trị khác nhau đã sắp (nén tiền tố, khối 16) + mỗi doc một **ordinal** |
| SORTED_SET | keyword nhiều giá trị | Từ điển + danh sách ordinal cho từng doc |
| SORTED_NUMERIC | số nhiều giá trị | Danh sách giá trị + chỉ mục theo doc |
| BINARY | byte tuỳ ý | Nối liền + bảng địa chỉ |

Ordinal là chi tiết quan trọng nhất: `terms` aggregation trên keyword **đếm theo số nguyên**, chỉ tra ngược ordinal → chuỗi cho các bucket thắng cuộc. Nhưng ordinal là **cục bộ của từng segment**; để gộp đếm giữa các segment cần ánh xạ sang *global ordinals*, một chi phí sẽ gặp lại ở bài về aggregation của track này.

Field thưa (nhiều doc không có giá trị) không tốn chỗ cho doc trống: tập docID có giá trị được lưu theo khối 65536, mỗi khối chọn mảng short (tới 4095 doc), bitset (4096–65535) hoặc "tất cả" (đủ 65536). [L5] Bạn sẽ thấy đúng ý tưởng roaring bitmap này một lần nữa ở filter cache. [E8]

Trong Elasticsearch, doc values **bật mặc định cho mọi kiểu field hỗ trợ**, trừ `text` và `match_only_text`. Field số, ngày, boolean, IP, geo_point và keyword còn có thể đặt `index: false` để chỉ giữ doc values: vẫn truy vấn được nhưng chậm hơn nhiều vì phải quét cột. [E4]

### 4.2 Stored fields: hàng nén theo khối

Stored fields lưu **nguyên văn** từng doc, thứ quan trọng nhất là `_source` (JSON gốc; nó được lưu chứ không được index nên không tìm kiếm được trên nó). [E5]

Cơ chế [L6]: các doc được nối vào một bộ đệm; khi bộ đệm đạt khoảng **80 KB** thì nén và ghi thành một chunk. Chế độ mặc định nén LZ4 theo khối 8 KB có dùng chung từ điển; chế độ nén cao của Lucene dùng DEFLATE với khối 48 KB. File `.fdx` giữ hai mảng đơn điệu (docID đầu của mỗi chunk và offset của nó); tìm doc là tìm nhị phân trên mảng đó rồi giải nén chunk.

Trong Elasticsearch, `index.codec` mặc định nén stored fields bằng LZ4; `best_compression` dùng **ZSTD**, đổi lấy đọc stored fields chậm hơn. [E1] (Tức Elasticsearch thay bộ nén của chế độ nén cao so với Lucene gốc.)

Hệ quả: **đọc một doc phải giải nén cả chunk chứa nó**. Trả 10 hit thì không đáng kể; trả 10 000 hit rải rác là 10 000 lần giải nén. Đây là lý do pha fetch tách riêng và chỉ chạy cho top-k.

*Synthetic `_source`* đi theo hướng ngược lại: không lưu JSON, dựng lại nó lúc đọc từ doc values và stored fields. Tiết kiệm đĩa, đọc chậm hơn, và kết quả **không còn giống nguyên văn** (field bị sắp theo bảng chữ cái, mảng object bị dàn phẳng…). Tài liệu ghi tính năng này cần subscription. [E5]

### 4.3 Norms

Norms lưu, cho từng doc và từng field có chấm điểm, một hệ số chuẩn hoá theo **độ dài field**. [L1] Trong lab (mục 10) ba tiêu đề dài 4, 4 và 5 token cho norms đúng bằng `4, 4, 5`. Với field dài, độ dài được nén có tổn hao vào một byte ◇, nên hai doc dài 1000 và 1010 token có thể có cùng norm. Field `keyword` không cần norms (Elasticsearch tắt mặc định cho keyword ◇).

### 4.4 Bảng so sánh với PostgreSQL

| Câu hỏi | Lucene | PostgreSQL |
|---|---|---|
| Giá trị → hàng nào | Inverted index (term dict + postings) | B-tree / GIN |
| Hàng → toàn bộ nội dung | Stored fields (chunk nén) | Heap tuple (trang 8 KB, TOAST cho giá trị lớn) |
| Quét một cột cho mọi hàng | Doc values | Không có sẵn; phải đọc heap (hoặc index-only scan) |
| Hàng còn "sống" không | Live docs bitset theo segment | `xmin`/`xmax` trên từng tuple + visibility map |
| Dọn hàng chết | Merge (viết lại segment) | VACUUM (dọn tại chỗ) |

---

## 5. Segment bất biến: được gì, trả gì

Được:

- **Đọc không cần lock.** Reader giữ một tập file không đổi; writer không bao giờ chạm vào chúng. Không có latch trên trang như B-tree.
- **Nén mạnh.** Biết toàn bộ dữ liệu trước khi ghi nên chọn được mã hoá tối ưu cho từng khối, từng cột.
- **Hợp với page cache.** File không đổi nên trang đã vào cache của hệ điều hành không bao giờ bị bẩn. Vì vậy khuyến nghị dành ít nhất một nửa RAM cho filesystem cache. [E6]
- **Snapshot và sao chép rẻ.** Sao lưu gia tăng chỉ cần chép các file segment mới.

Trả:

- **Không sửa tại chỗ.** Đổi một field của một doc là viết lại cả doc.
- **Truy vấn trả chi phí theo số segment.** Mỗi segment một lần tra term dictionary.
- **Phải merge**, và merge tốn I/O, CPU, dung lượng tạm.
- **Dữ liệu đã xoá vẫn chiếm chỗ** cho tới khi merge.

Đây là cùng một đánh đổi với LSM-tree (ghi nối thêm, gộp nền), chỉ khác đơn vị là một inverted index hoàn chỉnh thay vì một SSTable.

---

## 6. Xoá và cập nhật: live docs

![[Database-Mastery/assets/dbm-srch-01-vong-doi-segment.svg]]

Lucene chỉ có hai thao tác ghi: **index một doc mới** và **xoá một doc**. Cập nhật được cài bằng xoá bản cũ rồi index bản mới. [E3]

Xoá doc có `_id = 2`:

1. Tra term `_id:2` trong từng segment để tìm docID nội bộ.
2. Tắt bit tương ứng trong bitset live docs của segment đó.
3. Ở lần commit kế tiếp, bitset được ghi ra một file `.liv` **thế hệ mới** (`_0_1.liv`, rồi `_0_2.liv`…). Các file dữ liệu của segment không đổi một byte. Lab mục 10 cho thấy đúng điều này.

Mọi truy vấn sau đó duyệt posting list như cũ, rồi bỏ các docID có bit bằng 0.

**Soft deletes trong Elasticsearch.** Một doc đã index mang đủ thông tin để phát lại, nhưng một lệnh xoá thì không. Vì vậy Elasticsearch giữ các doc vừa bị xoá hoặc bị thay thế trong index dưới dạng *soft-deleted* để có thể phát lại lịch sử thao tác cho replica vừa quay lại hoặc cho cross-cluster replication. [E3] Mỗi bản sao shard giữ một *retention lease* ghi số thứ tự thao tác đầu tiên nó chưa nhận; lịch sử chỉ bị bỏ khi không lease nào còn giữ, và lease hết hạn sau `index.soft_deletes.retention_lease.period` = **12h**. Thiết lập `index.soft_deletes.enabled` mặc định `true` và đã bị đánh dấu deprecated từ 7.6. [E1][E3] Hệ quả: một replica vắng mặt lâu có thể làm index phình cho tới khi lease của nó hết hạn. [E3]

---

## 7. Merge: ai quyết định gộp cái gì

### 7.1 TieredMergePolicy

Chính sách mặc định của Lucene gộp các segment **cỡ gần bằng nhau**. Thuật toán [L4]:

1. Tính **ngân sách**: số segment được phép tồn tại, suy từ kích thước index và `segmentsPerTier`.
2. Nếu vượt ngân sách: sắp các segment theo kích thước giảm dần (kích thước tính *sau khi trừ* phần doc đã xoá), rồi chọn tổ hợp merge có **chi phí thấp nhất**.
3. Hàm chi phí ưu tiên: độ lệch thấp (segment lớn nhất chia segment nhỏ nhất trong tổ hợp), tổng kích thước nhỏ, và thu hồi được nhiều doc đã xoá.
4. Nếu kết quả sẽ vượt trần kích thước, policy gộp ít segment hơn, có thể chỉ **một** segment với chính nó nếu segment đó có doc đã xoá (viết lại để dọn).

Mặc định, tôi đối chiếu cả trong tài liệu [L4] và bằng cách in đối tượng `TieredMergePolicy` của Lucene 10.5.0:

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `maxMergedSegmentMB` | 5120 (5 GB, xấp xỉ) | Trần kích thước segment do merge tự nhiên sinh ra |
| `floorSegmentMB` | 16 | Segment nhỏ hơn mức này được coi như bằng mức này, để gộp các segment tí hon mạnh tay hơn |
| `segmentsPerTier` | 8 | Số segment cho phép ở mỗi tầng; nhỏ hơn thì merge nhiều hơn, ít segment hơn |
| `maxMergeAtOnce` | 10 | Số segment tối đa gộp trong một lần |
| `deletesPctAllowed` | 20 (khoảng hợp lệ 0–50) | Tỷ lệ doc đã xoá được phép; đặt dưới 5 có thể làm chi phí merge rất cao |
| `forceMergeDeletesPctAllowed` | 10 | Ngưỡng cho merge chỉ để dọn xoá |

Đây là mặc định của **Lucene**. Elasticsearch và OpenSearch đặt giá trị riêng qua các thiết lập `index.merge.policy.*`; tôi không tìm thấy bảng mặc định của chúng trong phần tài liệu đọc được, nên đừng coi bảng trên là mặc định của cluster bạn.

### 7.2 Phía Elasticsearch

- Merge chạy trên thread pool riêng, bị **điều tiết I/O tự động** để không lấn át tìm kiếm; merge nhỏ được ưu tiên trước. Khi một shard có quá nhiều merge dồn lại, điều tiết I/O được gỡ và chính **việc index vào shard đó bị hãm** cho tới khi merge theo kịp. [E2]
- `index.merge.scheduler.max_thread_count` giới hạn số luồng merge đồng thời trên một shard; tài liệu khuyên đặt 1 cho đĩa quay. [E2]
- Tài liệu hiện hành có thiết lập `index.merge.policy.type` với hai giá trị: `tiered` (hợp với update/delete thường xuyên) và `time_based` (hợp với dữ liệu gần như chỉ nối thêm theo thời gian; là lựa chọn cho data stream và các index mode chuỗi thời gian/log). [E2] Nếu bạn chạy bản cũ hoặc OpenSearch, đừng giả định có thiết lập này.

### 7.3 Force merge

`_forcemerge?max_num_segments=1` ép gộp về số segment chỉ định. Khi số segment đích xung đột với trần 5 GB thì **số segment đích thắng**, trần bị phá. [L4] Tài liệu Elasticsearch khuyên chỉ force merge index **không còn ghi**: segment lớn hơn 5 GB sẽ không được merge tự nhiên chọn lại, nên doc bị xoá sau đó sẽ tích tụ trong nó; gộp về 1 segment còn có thể cần dung lượng trống tạm tới ba lần kích thước shard. [E7]

---

## 8. Những vấn đề hóc búa

### 8.1 Index update nhiều: đĩa phình, và doc đã xoá "kẹt" trong segment lớn

**Hiện tượng.** Index 200 GB có 100 triệu doc sống, nhưng `docs.deleted` cũng vài chục triệu; dung lượng lớn hơn nhiều so với dữ liệu thật; truy vấn chậm dần.

**Nguyên nhân ở mức cơ chế.** Mỗi update để lại một doc chết trong segment cũ. Doc chết chỉ biến mất khi segment chứa nó được merge. Nhưng segment đã chạm trần ~5 GB bị loại khỏi merge tự nhiên; nó chỉ được viết lại khi tỷ lệ xoá của index vượt `deletesPctAllowed`. [L4] Với mặc định Lucene là 20%, trạng thái ổn định của một index update liên tục là mang theo **tới khoảng một phần năm** doc chết.

**Giới hạn còn lại.** Hạ ngưỡng xuống thì merge viết lại các segment 5 GB thường xuyên hơn: I/O tăng mạnh (tài liệu cảnh báo dưới 5% chi phí rất cao). [L4] Không có cấu hình nào vừa không tốn đĩa vừa không tốn I/O.

**Phát hiện.** `GET _cat/segments/<index>?v` (cột `docs.count`, `docs.deleted`, `size` cho từng segment) và `GET <index>/_stats/docs,store`.

**Xử lý thực tế.** (1) Giảm update không cần thiết: gom nhiều thay đổi của một doc thành một lần ghi; bỏ các lần ghi không đổi nội dung. (2) Tách dữ liệu "nóng hay đổi" khỏi dữ liệu "lớn ít đổi" thành hai index để doc lớn không bị viết lại vì một bộ đếm. (3) Với dữ liệu theo thời gian, xoá cả index thay vì xoá từng doc. (4) Đừng force merge về 1 segment trên index còn ghi (xem 8.4).

### 8.2 Doc đã xoá vẫn làm lệch điểm BM25

**Hiện tượng.** Cùng một truy vấn, primary và replica trả thứ tự hơi khác nhau; hoặc điểm của một doc đổi sau một đợt merge dù không ai sửa nó.

**Nguyên nhân.** `docFreq` và các thống kê field nằm trong term dictionary của từng segment, được ghi lúc segment ra đời và **không được cập nhật khi doc bị xoá** (segment bất biến). Lab mục 10: sau khi xoá doc chứa `hop`, `docFreq(title:hop)` vẫn là 2; chỉ sau merge mới về 1. Primary và replica merge độc lập nên tại một thời điểm chúng mang lượng doc chết khác nhau, dẫn tới IDF khác nhau.

**Giới hạn.** Không có cách "sửa" thống kê mà không merge. Đây là hệ quả trực tiếp của bất biến.

**Phát hiện.** `explain: true` trên cùng truy vấn, so giá trị `n` và `N` giữa hai lần chạy; dùng `preference` để ép truy vấn vào một bản sao cố định.

**Xử lý.** Với người dùng cuối: đặt `preference` theo phiên người dùng để cùng một người luôn hỏi cùng bản sao. Với index ít ghi: thứ tự tự ổn định sau merge. Chủ đề chấm điểm lệch giữa các shard được mổ xẻ ở bài mapping và chấm điểm của track.

### 8.3 Quá nhiều segment nhỏ

**Hiện tượng.** Tốc độ index giảm theo đợt; log có thông báo hãm indexing; độ trễ tìm kiếm tăng khi tải ghi cao.

**Nguyên nhân.** Mỗi lần refresh biến buffer thành một segment mới. Refresh mỗi giây trên shard đang ghi nặng sinh segment tí hon liên tục; merge policy phải gộp chúng nhiều vòng (một doc bị viết lại ở mỗi tầng, tức *write amplification* cỡ logarit theo `segmentsPerTier` của kích thước index). Khi merge không theo kịp, Elasticsearch hãm chính việc index. [E2] Phía đọc, mỗi segment thêm một lần tra term dictionary cho mỗi term.

**Phát hiện.** `GET _cat/segments`, `GET _nodes/stats/indices/merges,indexing` (theo dõi thời gian bị throttle), `GET _cat/thread_pool/merge`.

**Xử lý.** Tăng `refresh_interval` (ví dụ `30s`) cho index ghi nặng mà không cần thấy dữ liệu ngay, hoặc `-1` khi nạp hàng loạt rồi bật lại [E6]; tăng indexing buffer để mỗi segment ra đời to hơn (mặc định 10% heap, không quá 512 MB cho mỗi shard ghi nặng thì không lợi thêm) [E6]; dùng bulk thay vì từng doc.

### 8.4 Force merge sai chỗ

**Hiện tượng.** Sau một lần `_forcemerge?max_num_segments=1` "cho gọn", vài tuần sau index phình to và chậm hơn trước.

**Nguyên nhân.** Segment khổng lồ (vượt 5 GB) nằm ngoài tầm merge tự nhiên. Mọi update sau đó tắt bit trong nó nhưng không gì dọn. [E7] Thêm nữa, sao lưu gia tăng mất tác dụng vì cả shard đã thành một file mới. [E7]

**Xử lý.** Chỉ force merge index đã thôi ghi (index cũ sau rollover). Nếu lỡ rồi: reindex sang index mới, hoặc chấp nhận force merge định kỳ như một việc vận hành có lịch. Lệnh force merge không huỷ được và chặn các lệnh force merge khác trên cùng index. [E7]

### 8.5 ID do ứng dụng cấp làm chậm ghi

**Hiện tượng.** Tốc độ index giảm dần khi index lớn lên, dù tài nguyên không đổi.

**Nguyên nhân.** Index một doc có `_id` chỉ định buộc phải kiểm tra `_id` đó đã tồn tại trong shard chưa, tức tra term `_id` trên **từng segment**; chi phí tăng theo kích thước index. ID tự sinh bỏ qua bước này. [E6] Kiểu ID cũng quan trọng: ID ngẫu nhiên hoàn toàn (UUID v4) rải đều khắp term dictionary nên mọi segment đều phải đọc khối `.tim` thật; ID có tiền tố tăng dần cho phép term index và min/max term của segment loại nhanh nhiều segment ◇.

**Xử lý.** Dữ liệu chỉ nối thêm (log, sự kiện): để hệ thống tự sinh ID. Dữ liệu đồng bộ từ database gốc cần ID xác định để ghi idempotent: chấp nhận chi phí, và ưu tiên ID có phần đầu đơn điệu theo thời gian nếu được chọn.

### 8.6 Lấy nhiều hit, đọc `_source` chậm

**Hiện tượng.** Truy vấn tìm 5000 doc mất 20 ms ở pha query nhưng 400 ms ở pha fetch.

**Nguyên nhân.** Mỗi hit là một lần định vị chunk trong `.fdx` và giải nén cả chunk ~80 KB [L6], dù bạn chỉ cần hai field nhỏ. Với `best_compression` còn chậm hơn. [E1]

**Xử lý.** Chỉ cần vài field keyword/số: lấy qua `docvalue_fields` hoặc `fields` (đọc cột, không giải nén `_source`); giới hạn trong `index.max_docvalue_fields_search` = 100 field. [E1] Cần xuất hàng loạt: đó là việc của `search_after` + PIT, không phải của một trang kết quả khổng lồ.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Xoá doc là giải phóng dung lượng?"
> Không. Xoá chỉ tắt một bit trong `.liv`. Byte chỉ được trả lại khi segment đó được merge. Trong lab, sau khi xoá, số file và kích thước các file dữ liệu của segment không đổi; chỉ thêm `_0_1.liv`.

> [!question]- "Update một field nhỏ thì rẻ?"
> Không có update tại chỗ. Elasticsearch đọc `_source` cũ, áp thay đổi, index lại **toàn bộ** doc (phân tích lại mọi field text) và đánh dấu bản cũ đã xoá. [E3]

> [!question]- "Inverted index là một hash map từ term sang danh sách?"
> Term được **sắp thứ tự** và chia khối, có chỉ mục tiền tố. Nhờ sắp thứ tự mới có truy vấn tiền tố, khoảng, và mới nén tiền tố được. [L3]

> [!question]- "Doc values và `_source` trùng dữ liệu, tắt một cái cho đỡ tốn?"
> Chúng phục vụ hai mẫu truy cập khác nhau: cột (sort/aggregation trên triệu doc) và hàng (trả vài doc nguyên văn). Tắt doc values thì mất sort/aggregation trên field đó; tắt `_source` thì mất update, reindex, highlight. [E4][E5]

> [!question]- "Force merge về 1 segment luôn tốt cho tìm kiếm?"
> Tốt cho index chỉ đọc. Với index còn ghi, nó tạo segment vượt trần mà merge tự nhiên không đụng tới nữa. [E7]

> [!question]- "docID là `_id`?"
> docID là số thứ tự trong segment, đổi sau mỗi lần merge. `_id` là một term bình thường trong inverted index, dùng để tìm ra docID.

---

## 10. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> Tôi **không cài được** Elasticsearch hay OpenSearch trong môi trường viết bài (máy chủ tải gói bị chặn). Thay vào đó tôi chạy trực tiếp **Apache Lucene 10.5.0** (codec `Lucene104`) trên OpenJDK 21 ngày 2026-12-23, bằng một chương trình Java gọi `IndexWriter`. Đây đúng là tầng mà bài này mô tả. Các lệnh REST ở Lab 3 thì **chưa chạy**.

### Lab 1 — Nhìn file, posting, norms, doc values (đã chạy)

Index ba doc có `title` lần lượt là `hop dong vay von`, `giay to nha dat`, `hop dong the chap nha`, tắt compound file để thấy từng đuôi file, commit.

Thư mục sau commit đầu tiên (kích thước tính bằng byte):

```
_0.fdm(157) _0.fdt(169) _0.fdx(64) _0.fnm(446) _0.nvd(62) _0.nvm(103) _0.si(534)
_0_Lucene104_0.doc(85) _0_Lucene104_0.pos(92) _0_Lucene104_0.psm(112)
_0_Lucene104_0.tim(165) _0_Lucene104_0.tip(92) _0_Lucene104_0.tmd(183)
_0_Lucene90_0.dvd(88) _0_Lucene90_0.dvm(358) _0_Lucene90_0.dvs(78)
segments_1(155) write.lock(0)
```

Duyệt `TermsEnum` của field `title` (định dạng `docID:f<freq>@<vị trí>`):

```
term=dong df=2 ttf=2 postings=0:f1@1 2:f1@1
term=hop  df=2 ttf=2 postings=0:f1@0 2:f1@0
term=nha  df=2 ttf=2 postings=1:f1@2 2:f1@4
term=vay  df=1 ttf=1 postings=0:f1@2
... (10 term, theo thứ tự bảng chữ cái)
norms(title):       0->4  1->4  2->5
docvalues(status):  0->ord0(NEW)  1->ord1(REVIEW)  2->ord0(NEW)   valueCount=2
```

Quan sát: term được trả về đã sắp; norms đúng bằng số token; cột `status` chỉ lưu hai chuỗi và ba ordinal.

### Lab 2 — Xoá, update, merge (đã chạy)

Với merge policy bị tắt (`NoMergePolicy`) để nhìn rõ từng bước:

| Bước | `numDocs` / `maxDoc` | Segment | File mới |
|---|---|---|---|
| Sau commit 1 | 3 / 3 | `_0{maxDoc=3, numDocs=3, liveDocs=null}` | — |
| `updateDocument(id=2)` + commit | 3 / 4 | `_0{3, 2, bitset}` `_1{1, 1, null}` | `_0_1.liv` (67 byte), bộ file `_1.*` |
| `deleteDocuments(id=1)` + commit | 2 / 4 | `_0{3, 1, bitset}` `_1{1, 1, null}` | `_0_2.liv` thay `_0_1.liv` |

Sau bước cuối, `docFreq(title:hop)` vẫn trả **2** dù chỉ còn một doc sống chứa `hop`. Kích thước mọi file `_0.*` khác không đổi qua cả ba bước.

Chạy lại với `TieredMergePolicy` mặc định rồi `forceMerge(1)`: còn một segment `_3{maxDoc=2, numDocs=2, liveDocs=null}`, không còn file `.liv`, và `docFreq(title:hop)` = **1**.

Một quan sát ngoài dự tính: với `TieredMergePolicy`, ngay sau bước update index đã tự gộp về một segment 3 doc mà không cần force merge. Tôi cho rằng nguyên nhân là tỷ lệ doc chết (1 trên 4) vượt `deletesPctAllowed` 20% trên một index tí hon, nhưng **chưa kiểm chứng** bằng log của merge policy.

### Lab 3 — Merge theo tầng (đã chạy phần Lucene)

Ghi 40 lượt, mỗi lượt 200 doc rồi flush, `TieredMergePolicy` mặc định, merge tuần tự:

```
sau flush 8 : 8 segment  [200 ×8]
sau flush 9 : 1 segment  [1800]
sau flush 16: 8 segment  [1800, 200 ×7]
sau flush 20: 4 segment  [3400, 200, 200, 200]
sau flush 28: 4 segment  [5000, 200, 200, 200]
sau flush 40: 8 segment  [6600, 200 ×7]
```

Số segment dao động trong khoảng 1–8 đúng với `segmentsPerTier = 8`. Vì mọi segment ở đây đều nhỏ hơn mức sàn 16 MB nên chúng bị coi là cùng cỡ và segment lớn tiếp tục bị gộp lại với các segment nhỏ; trên dữ liệu thật vượt mức sàn bạn sẽ thấy các tầng tách bạch hơn.

Lệnh tương ứng trên cluster thật (**chưa chạy**, kết quả là kỳ vọng theo tài liệu):

```bash
GET _cat/segments/my-index?v&h=shard,segment,docs.count,docs.deleted,size,committed,searchable
POST my-index/_forcemerge?max_num_segments=1      # chỉ trên index đã thôi ghi
```

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Vì sao tra một term không tồn tại thường nhanh hơn tra một term tồn tại?
> Term index (trie theo tiền tố) có thể kết luận không có nhánh nào khớp mà không cần đọc khối `.tim`. Term tồn tại thì phải đọc khối, rồi đọc posting.

> [!question]- Câu 2. Posting list của term A có 5 triệu doc, của term B có 200 doc. `A AND B` tốn cỡ bao nhiêu?
> Gần với 200 lần `advance` trên danh sách A, mỗi lần dùng skip data để nhảy tới đúng khối rồi giải mã một khối 256. Không phải 5 triệu bước.

> [!question]- Câu 3. Index có 10 triệu doc sống và 3 triệu doc đã xoá. `terms` aggregation có đếm doc đã xoá không? BM25 có bị ảnh hưởng không?
> Aggregation không đếm (doc bị lọc bởi live docs). BM25 có bị ảnh hưởng vì `docFreq` và thống kê field trong segment vẫn tính cả doc đã xoá cho tới khi merge.

> [!question]- Câu 4. Vì sao `terms` aggregation trên keyword nhanh hơn trên chuỗi thô?
> Doc values kiểu SORTED lưu ordinal (số nguyên) cho từng doc; đếm theo số nguyên vào mảng, chỉ tra chuỗi cho bucket thắng cuộc.

> [!question]- Câu 5. Bạn hạ `deletesPctAllowed` để đỡ tốn đĩa. Cái giá?
> Các segment lớn bị viết lại thường xuyên hơn để dọn doc chết: I/O và CPU cho merge tăng, có thể tới mức hãm indexing.

> [!question]- Câu 6. Sau `forcemerge` về 1 segment 40 GB, index tiếp tục nhận update. Chuyện gì xảy ra với segment đó?
> Doc bị thay thế trong nó chỉ bị tắt bit. Merge tự nhiên không chọn segment vượt trần 5 GB, nên doc chết tích tụ cho tới khi tỷ lệ xoá đủ cao hoặc có force merge lần nữa.

---

## 12. Checklist thực hành

- [ ] Biết số segment, `docs.deleted` và kích thước segment lớn nhất của các index quan trọng (`_cat/segments`).
- [ ] Field nào cần sort/aggregation đều có doc values; field không bao giờ sort/aggregation thì cân nhắc tắt.
- [ ] Không force merge index còn ghi; có lịch force merge cho index đã rollover nếu cần.
- [ ] `refresh_interval` khớp nhu cầu thật về độ tươi, không để mặc định vì quán tính.
- [ ] Biết `index.codec` đang dùng và chi phí đọc `_source` ở pha fetch.
- [ ] Với index update nhiều: theo dõi tỷ lệ doc đã xoá và thời gian indexing bị throttle.
- [ ] Trang kết quả lớn lấy field qua doc values khi có thể, không kéo cả `_source`.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Danh sách file và đuôi file của segment; docID là Int32; norms; live docs; compound file mặc định cho segment nhỏ | L1 |
| Khối đóng gói 256; delta docID không patching, freq có patching; đuôi VInt; ví dụ 259 doc; skip tầng 0 mỗi khối, tầng 1 mỗi 32 khối (8192 doc); impacts; term một doc lưu docID trong term dictionary; nội dung `.doc/.pos/.pay` | L2 |
| Khối term dictionary 25–48 mục; floor block; `.tip` là trie ánh xạ tiền tố → khối; `.tmd` và thống kê field; chỉ mục dùng để biết term không tồn tại | L3 |
| Thuật toán TieredMergePolicy (ngân sách, sắp theo kích thước trừ phần xoá, hàm chi phí); các mặc định 5 GB / 16 MB / 8 / 10 / 20% / 10%; khoảng 0–50 và cảnh báo dưới 5%; force merge phá trần kích thước | L4 (mặc định còn được in trực tiếp từ Lucene 10.5.0) |
| Mã hoá doc values: delta, bảng, GCD, hằng; SORTED = từ điển nén tiền tố khối 16 + ordinal; khối thưa 4095 / 4096–65535 / 65536; file `.dvs` | L5 |
| Stored fields: chunk khoảng 80 KB; LZ4 khối 8 KB, DEFLATE khối 48 KB; `.fdx` hai mảng đơn điệu | L6 |
| `index.codec` mặc định LZ4, `best_compression` dùng ZSTD; `index.max_docvalue_fields_search` = 100; `index.soft_deletes.enabled` mặc định true, deprecated 7.6 | E1 |
| Merge bị điều tiết I/O, merge nhỏ ưu tiên, hãm indexing khi merge dồn; `max_thread_count`; `index.merge.policy.type` tiered / time_based | E2 |
| Lucene chỉ có index và delete; update = delete + index; soft deletes, retention lease, 12h; replica vắng lâu làm index phình | E3 |
| Doc values là cấu trúc cột dựng lúc index; bật mặc định trừ text/match_only_text; field chỉ có doc values truy vấn chậm hơn | E4 |
| `_source` được lưu, không index; synthetic source và các biến đổi; cần subscription; hậu quả khi tắt `_source` | E5 |
| ID chỉ định buộc kiểm tra tồn tại, chi phí tăng theo kích thước index; refresh `-1`/`30s`; indexing buffer 10% heap, 512 MB mỗi shard; nửa RAM cho filesystem cache | E6 |
| Chỉ force merge index chỉ đọc; segment > 5 GB không được merge tự nhiên chọn; cần tới 3× dung lượng; không huỷ được | E7 |
| FOR: delta, chia khối, độ rộng bit theo khối; roaring bitmap khối 65536, ngưỡng 4096 | E8 (bài năm 2015) |
| Elasticsearch có 9.5.x và 9.6.0 | E9 |
| OpenSearch 3.10.1, 2.19.8; 3.8.0 nâng Lucene lên 10.5.0 | O1 |
| Kết quả Lab 1–3 (file, posting, norms, `.liv`, docFreq sau xoá, dãy merge) | Tôi chạy trực tiếp trên Lucene 10.5.0, OpenJDK 21, ngày 2026-12-23 |
| ◇ Các mục đánh dấu ◇ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** (xem Lưu ý trung thực) |

### Danh mục nguồn

- **L1** — Lucene 10.5.0, package `org.apache.lucene.codecs.lucene104` (file formats): https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene104/package-summary.html
- **L2** — Lucene 10.5.0, `Lucene104PostingsFormat`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene104/Lucene104PostingsFormat.html
- **L3** — Lucene 10.5.0, `Lucene103BlockTreeTermsWriter`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene103/blocktree/Lucene103BlockTreeTermsWriter.html
- **L4** — Lucene 10.5.0, `TieredMergePolicy`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/index/TieredMergePolicy.html
- **L5** — Lucene 10.5.0, `Lucene90DocValuesFormat`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene90/Lucene90DocValuesFormat.html
- **L6** — Lucene 10.5.0, `Lucene90StoredFieldsFormat`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene90/Lucene90StoredFieldsFormat.html
- **E1** — Elasticsearch docs, *Index modules / general index settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/index-modules
- **E2** — Elasticsearch docs, *Merge settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/merge
- **E3** — Elasticsearch docs, *History retention*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/history-retention
- **E4** — Elasticsearch docs, `doc_values`: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/doc-values
- **E5** — Elasticsearch docs, `_source` field: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/mapping-source-field
- **E6** — Elasticsearch docs, *Tune for indexing speed*: https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/indexing-speed
- **E7** — Elasticsearch API, *Force a merge*: https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-indices-forcemerge
- **E8** — Elastic blog (Adrien Grand, 2015), *Frame of Reference and Roaring Bitmaps*: https://www.elastic.co/blog/frame-of-reference-and-roaring-bitmaps
- **E9** — Elasticsearch release notes: https://www.elastic.co/docs/release-notes/elasticsearch
- **O1** — OpenSearch releases: https://github.com/opensearch-project/OpenSearch/releases

> Lưu ý trung thực: (1) Lab chạy trên **Lucene trần**, không phải Elasticsearch/OpenSearch; các thiết lập `index.*` và lệnh REST chưa được chạy. (2) Các điểm ◇ là kiến thức nền chưa đối chiếu trong đợt này: term index là FST ở codec cũ; khối 128 ở một số codec cũ; tên gọi block-max WAND; norms nén có tổn hao vào một byte với field dài và keyword tắt norms; mỗi nested object là một doc Lucene; OpenSearch tách từ Elasticsearch 7.10; pending list của GIN; lợi thế của ID có tiền tố đơn điệu. (3) Mặc định `index.merge.policy.*` của Elasticsearch và OpenSearch **không** được nêu vì tôi không đọc được bảng đó; bảng ở mục 7.1 là mặc định của Lucene. (4) Các trang tài liệu Elasticsearch rất dài, công cụ đọc của tôi chỉ lấy được phần đầu mỗi trang. (5) Giải thích cho lần merge tự động ở Lab 2 là suy đoán có ghi rõ. (6) Phiên bản Lucene bên trong Elasticsearch 9.6 chưa được xác nhận; toàn bộ tài liệu của OpenSearch về các thiết lập tương ứng chưa được mở trong bài này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|SRCH-02 Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05 ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|SRCH-02 Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
