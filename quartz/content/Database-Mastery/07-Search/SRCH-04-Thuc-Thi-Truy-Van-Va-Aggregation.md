---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, search, elasticsearch, opensearch, lucene, query-execution, pagination, aggregation, hyperloglog, doc-values, fielddata, learning]
aliases: [query then fetch, deep pagination, search_after, point in time, terms shard_size, cardinality HyperLogLog, filter cache, fielddata vs doc values]
---

# SRCH-04 — Thực thi truy vấn và aggregation

> **Bài này dành cho ai?** Bạn đọc được `EXPLAIN ANALYZE` của PostgreSQL và muốn có mô hình tương đương cho Elasticsearch/OpenSearch: một lệnh `_search` chạy qua những pha nào, tốn bộ nhớ ở đâu, vì sao trang 1000 chậm hơn trang 1, và vì sao con số của aggregation có thể sai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search. Dựa trên: posting list và doc values ở [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]], refresh ở [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]], BM25 theo shard ở [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Query then fetch" là hai pha gì, pha nào chạm tới `_source`?
> 2. Vì sao `from=9990&size=10` đắt gấp nhiều lần `from=0&size=10`, và giới hạn 10 000 từ đâu ra?
> 3. `search_after`, point in time và scroll khác nhau ở điểm nào; cái nào dùng cho việc gì?
> 4. Vì sao `hits.total` hay dừng ở "10000 trở lên", và đếm chính xác tốn thêm gì?
> 5. `terms` aggregation sai ở đâu, `doc_count_error_upper_bound` nói gì, và `cardinality` đổi độ chính xác lấy gì?
> 6. Doc values và fielddata khác nhau thế nào về nơi ở và thời điểm trả chi phí?

> [!summary] TL;DR (8 dòng)
> 1. Tìm kiếm chạy **hai pha**: *query* (mọi shard trả docID + giá trị sort của top `from + size`) rồi *fetch* (chỉ lấy nội dung của các hit thắng cuộc). [R1][Q1]
> 2. Mỗi shard phải giữ **`from + size`** mục; node điều phối gộp `số shard × (from + size)`. Vì vậy `from + size` bị chặn ở `index.max_result_window` = 10 000. [Q1][E1]
> 3. Trang sâu dùng **`search_after` + point in time**; scroll không còn được khuyến nghị cho phân trang. [Q1]
> 4. Mặc định chỉ đếm chính xác tới **10 000** hit (`track_total_hits`); nhờ đó Lucene được phép bỏ qua khối posting không thể lọt top-k. [Q2]
> 5. **Filter context** không chấm điểm và kết quả được cache theo segment (node query cache, mặc định 10% heap), chỉ cho segment đủ lớn. [Q5]
> 6. `terms` aggregation **gần đúng** khi nhiều shard: mỗi shard chỉ gửi top `shard_size` (mặc định `size × 1,5 + 10`). [Q3]
> 7. `cardinality` dùng **HyperLogLog++**: bộ nhớ cố định (khoảng `precision_threshold × 8` byte), đổi lại sai số vài phần trăm khi vượt ngưỡng. [Q4]
> 8. Sort và aggregation đọc **doc values** (cột trên đĩa, dựng lúc index). **Fielddata** là cấu trúc tương đương dựng **trên heap lúc truy vấn** cho field `text`, tắt mặc định. [Q7]

---

## 0. Ẩn dụ: cuộc thi có vòng loại ở từng tỉnh

Ban tổ chức muốn 10 thí sinh giỏi nhất cả nước.

| Cuộc thi | Tìm kiếm |
|---|---|
| Mỗi tỉnh tự chấm và gửi **bảng điểm** của top 10 (chỉ số báo danh + điểm) | Pha query: mỗi shard trả docID + điểm |
| Trung ương gộp các bảng, chọn 10 người | Node điều phối gộp |
| Chỉ lúc này mới xin **hồ sơ đầy đủ** của 10 người đó | Pha fetch: đọc `_source` |
| Muốn "hạng 991 tới 1000" thì mỗi tỉnh phải gửi top 1000 | `from + size` trên từng shard |
| "Tỉnh nào cũng gửi 3 trường đông thí sinh nhất" rồi trung ương cộng lại: một trường đứng thứ 4 ở mọi tỉnh bị bỏ sót dù cộng lại là lớn nhất | `terms` aggregation với `shard_size` |
| Đếm số trường khác nhau bằng cách ước lượng thay vì gửi cả danh sách tên | `cardinality` (HyperLogLog++) |

---

## 1. Hai pha của một lệnh search

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Tài liệu Elasticsearch đối chiếu là bản hiện hành (dòng 9.x). Lab chạy trên Lucene 10.5.0 và trên mô phỏng Python tự viết. OpenSearch (mới nhất 3.10.1) có cùng mô hình hai pha, `search_after`, point in time, `terms` và `cardinality`; tôi **không** đối chiếu riêng từng mặc định bên OpenSearch.

![[Database-Mastery/assets/dbm-srch-04-query-then-fetch.svg]]

### 1.1 Điều phối

Node nhận request là *coordinating node*. Nó [R1]:

1. Phân giải request ra tập shard liên quan.
2. Chọn **một bản sao đang hoạt động** cho mỗi shard (primary hoặc replica). Mặc định dùng *adaptive replica selection*; tham số `preference` cho phép cố định lựa chọn. [R1][Q2]
3. Gửi request cấp shard, gộp kết quả, trả lời.

Nếu một shard không trả lời, node điều phối thử bản sao khác. Search có thể trả **kết quả từng phần** với mã 200; lỗi của shard nằm trong `_shards` và `timed_out`. `allow_partial_search_results` mặc định `true`. [R1][Q2]

Hai van điều tiết mặc định [Q2]: `max_concurrent_shard_requests` = 5 request shard đồng thời cho mỗi node, và `batched_reduce_size` = 512 kết quả shard được gộp mỗi lượt để chặn bộ nhớ khi request chạm rất nhiều shard. Khi request nhắm hơn 128 shard, hoặc có index chỉ đọc, hoặc sort chính theo một field có index, có thêm một **vòng lọc trước** để loại sớm các shard chắc chắn không có kết quả. [Q2]

### 1.2 Pha query trên một shard

Một shard là một Lucene index gồm nhiều segment. Với mỗi segment, Lucene dựng một cây iterator từ truy vấn (giao, hợp các posting list, xem SRCH-01), duyệt các docID khớp, bỏ doc đã xoá, tính điểm hoặc đọc giá trị sort, và đẩy vào một **hàng đợi ưu tiên cỡ `from + size`**. Kết quả trả về node điều phối chỉ gồm docID và giá trị sort.

Hai chế độ dùng mệnh đề:

- **Query context**: mệnh đề đóng góp vào điểm (BM25).
- **Filter context** (`filter`, `must_not` của `bool`): chỉ trả lời có/không, không tính điểm ◇, và kết quả có thể được cache (mục 3).

### 1.3 Pha fetch

Node điều phối sắp toàn bộ danh sách, cắt lấy `size` hit từ vị trí `from`, rồi gửi yêu cầu tới **đúng các shard chứa chúng** để lấy nội dung: `_source`, highlight, `docvalue_fields`. Đây là lúc stored fields được giải nén (SRCH-01, mục 4.2). Lệnh get theo ID chỉ chạm một shard nên không có bước gộp. [R1]

### 1.4 Đếm tổng: `track_total_hits`

Mặc định `track_total_hits` = **10 000**: tổng số hit được đếm chính xác tới ngưỡng đó; vượt thì response có `hits.total.relation = "gte"` (giá trị là cận dưới). `true` đếm chính xác và tốn hiệu năng; `false` bỏ đếm. [Q2]

Vì sao đếm lại đắt: để lấy top 10 theo điểm, Lucene dùng *impacts* trong skip data để **bỏ qua cả khối posting** không thể chứa doc đủ điểm (SRCH-01, mục 3.3). Đếm chính xác buộc nó thăm mọi doc khớp, vô hiệu hoá tối ưu này. Số đo ở Lab 1: top 10 với ngưỡng đếm thấp mất 1,1 ms; top 10 kèm đếm chính xác 1,8 triệu hit mất 77,8 ms.

---

## 2. Phân trang: from/size, search_after, PIT, scroll

### 2.1 Vì sao trang sâu đắt

Để trả hit thứ 9991–10000, **mỗi shard** phải tìm và sắp 10 000 hit tốt nhất của nó, vì không shard nào biết hit của mình đứng đâu trên toàn cục. Tài liệu nói thẳng: mỗi shard phải nạp vào bộ nhớ các hit được yêu cầu cộng với mọi hit của các trang trước, nên trang sâu có thể làm giảm hiệu năng hoặc làm node hỏng. [Q1] Do đó `from + size` bị chặn ở `index.max_result_window`, mặc định 10 000. [Q1][E1]

So với PostgreSQL: `OFFSET 9990 LIMIT 10` cũng phải sinh rồi bỏ 9990 hàng, nhưng trên **một** nút. Ở đây chi phí nhân với số shard, và phần gộp nằm trên heap của node điều phối.

### 2.2 `search_after`: keyset pagination

Thay vì "bỏ qua N hit", client gửi **giá trị sort của hit cuối trang trước**; mỗi shard chỉ cần tìm `size` hit đứng ngay sau mốc đó. [Q1] Đây đúng là keyset pagination (`WHERE (ts, id) > (?, ?) ORDER BY ts, id LIMIT 10`).

Điều kiện để đúng [Q1]:

- `query` và `sort` giữ nguyên giữa các request.
- `sort` phải có một **tiêu chí phá hoà duy nhất**; thiếu nó, các hit đồng giá trị ở ranh giới trang có thể bị lặp hoặc bị sót.
- Một lần refresh giữa hai request có thể đổi thứ tự. Muốn nhất quán thì dùng point in time.

Hạn chế: chỉ đi tới, không nhảy thẳng tới trang 500.

### 2.3 Point in time (PIT)

`POST /<index>/_pit?keep_alive=1m` trả về một ID đại diện cho **ảnh chụp** của index tại thời điểm đó. Các lệnh search sau gửi `pit.id` (và không ghi tên index trên đường dẫn); mỗi lệnh có thể gia hạn `keep_alive`; nên dùng ID mới nhất mà response trả về; xong thì `DELETE /_pit`. Search trong PIT tự có tiêu chí phá hoà ngầm `_shard_doc`, duy nhất cho mỗi doc và không đổi trong PIT. [Q1]

Cơ chế bên dưới chính là reader của Lucene: một reader là ảnh chụp tập segment tại lúc mở (Lab 1 của SRCH-02 đã cho thấy reader cũ không thấy doc mới). Giữ PIT nghĩa là **giữ các segment đó không bị xoá** dù merge đã thay chúng bằng segment mới. Cái giá, như tài liệu nêu cho scroll (cùng cơ chế giữ segment): tốn thêm đĩa và file handle, và thêm heap nếu dữ liệu đang bị xoá hoặc cập nhật. [Q1]

### 2.4 Scroll

Scroll cũng giữ một ảnh chụp từ request đầu và trả từng lô. Tài liệu hiện ghi không còn khuyến nghị scroll cho phân trang sâu; thay bằng `search_after` + PIT. Scroll còn hợp cho xử lý hàng loạt. Mặc định tối đa 500 scroll mở cùng lúc (`search.max_open_scroll_context`). [Q1]

Cả scroll lẫn PIT hỗ trợ **slice**: chia công việc thành các phần độc lập để nhiều worker xuất song song; mặc định chia theo shard rồi theo băm của `_id`. [Q1]

### 2.5 Bảng chọn

| Nhu cầu | Dùng | Lưu ý |
|---|---|---|
| Vài trang đầu cho người dùng | `from` / `size` | Trong 10 000 hit đầu |
| Cuộn vô hạn, "trang kế" | `search_after` (+ PIT nếu cần nhất quán) | Sort phải có tiêu chí phá hoà |
| Xuất toàn bộ kết quả | PIT + `search_after`, có thể kèm slice | Nhớ đóng PIT |
| Nhảy tới trang bất kỳ rất sâu | Không có cách rẻ | Thu hẹp bằng bộ lọc, hoặc đổi yêu cầu |

---

## 3. Cache: thứ gì được nhớ lại

**Node query cache** (thường gọi filter cache) [Q5]:

- Cache kết quả của truy vấn chạy trong **filter context**. Term query và truy vấn ngoài filter context không được cache.
- Một cache cho **mỗi node**, dùng chung mọi shard, loại theo LRU; mặc định `indices.queries.cache.size` = 10% heap, tối đa 10 000 truy vấn.
- Cache **theo segment**, và chỉ khi segment có ít nhất 10 000 doc **và** ít nhất 3% tổng số doc của shard. Merge có thể làm mất hiệu lực mục đã cache.

Vì sao theo segment: segment bất biến nên "tập doc của segment S khớp bộ lọc F" không bao giờ đổi (chỉ cần giao thêm với live docs). Kết quả được giữ dưới dạng tập docID nén kiểu roaring bitmap: chia theo khối 65 536, khối thưa là mảng, khối đặc là bitmap. [E8]

Vì sao bỏ qua segment nhỏ: segment nhỏ sống ngắn (sắp bị merge) và quét lại chúng rẻ.

**Shard request cache**: nhớ **kết quả cục bộ của cả request** trên từng shard; chỉ áp dụng cho request có `size = 0` (tức aggregation, đếm) khi bật; mặc định tối đa 1% heap; mục cũ tự mất hiệu lực khi index được refresh. [Q6][Q2] Hệ quả: dashboard chạy lặp lại trên index cũ không còn ghi được hưởng lợi nhiều; trên index đang ghi với refresh 1 giây thì gần như không.

**Page cache của hệ điều hành** vẫn là cache quan trọng nhất: mọi file segment được đọc qua nó (SRCH-01, mục 5).

---

## 4. Aggregation: chạy trên cột, gộp trên node điều phối

### 4.1 Mô hình

Aggregation chạy trong pha query: với mỗi doc khớp, đọc giá trị từ **doc values** và cập nhật bucket hoặc metric. Mỗi shard trả một kết quả trung gian; node điều phối **gộp (reduce)**.

Phép gộp chính xác khi kết quả trung gian "cộng được" mà không mất thông tin: `sum`, `min`, `max`, `count`, `avg` (gửi sum và count), histogram có biên cố định. Nó **không** chính xác khi mỗi shard buộc phải cắt bớt: top-N theo term, đếm giá trị khác nhau, phân vị.

### 4.2 `terms` và global ordinals

Trên field keyword, `terms` mặc định chạy theo `global_ordinals`. [Q3] Nhắc lại SRCH-01: doc values keyword lưu ordinal (số nguyên) theo từng segment. Ordinal của segment này không so được với segment kia, nên shard dựng một bảng ánh xạ *ordinal segment → ordinal toàn shard*; khi đó đếm bucket chỉ là tăng một phần tử mảng, và chuỗi chỉ được tra cho các bucket thắng cuộc. Bảng ánh xạ phải dựng lại khi tập segment đổi (sau refresh có segment mới); `eager_global_ordinals` (mặc định `false` cho keyword) chuyển chi phí đó từ truy vấn đầu tiên sang lúc refresh. Chi tiết dựng bảng ◇.

### 4.3 `terms` gần đúng thế nào

![[Database-Mastery/assets/dbm-srch-04-aggregation-gan-dung.svg]]

`size` mặc định 10. Mỗi shard chỉ gửi top **`shard_size`** term của riêng nó, mặc định `size × 1,5 + 10` (tức 25 khi `size = 10`). [Q3] Một term đứng ngay dưới ngưỡng cắt trên nhiều shard sẽ bị thiếu số đếm, thậm chí rớt khỏi kết quả cuối, như ví dụ trong hình.

Hai con số tự chẩn đoán trong response [Q3]:

- `sum_other_doc_count`: số doc không nằm trong các bucket được trả.
- `doc_count_error_upper_bound`: tổng, trên các shard, của bucket lớn nhất không lọt vào `shard_size`. Đây là **cận trên** số doc có thể bị thiếu ở một bucket. Chỉ tính được khi sắp theo số đếm giảm dần. Bật `show_term_doc_count_error` để có cận theo từng bucket.

Tài liệu khuyên mạnh **không** sắp theo `_count` tăng dần (sai số không chặn được); tìm term hiếm thì dùng `rare_terms`. Cần **mọi** term thì dùng `composite` aggregation (có phân trang). [Q3]

### 4.4 `cardinality` và HyperLogLog++

Đếm chính xác số giá trị khác nhau đòi nạp mọi giá trị vào một hash set và **gửi các tập đó giữa các node** để hợp; tài liệu nêu chính lý do này khiến cách chính xác không mở rộng được với cardinality cao. [Q4]

HyperLogLog (HLL) thay tập bằng một bản phác thảo cỡ cố định:

1. Băm mỗi giá trị thành một số 64 bit phân bố đều.
2. `p` bit đầu chọn một trong `m = 2^p` thanh ghi.
3. Trong phần bit còn lại, đếm số bit 0 liên tiếp ở đầu rồi cộng 1. Gặp một chuỗi dài `k` bit 0 là sự kiện có xác suất `2^-k`, nên "chuỗi dài nhất từng thấy" là bằng chứng về số giá trị khác nhau đã đi qua.
4. Mỗi thanh ghi giữ giá trị lớn nhất nó từng thấy. Ước lượng là trung bình điều hoà của `2^thanh_ghi` trên mọi thanh ghi, nhân hệ số hiệu chỉnh.

Tính chất làm nó hợp với hệ phân tán: **gộp hai bản phác thảo = lấy max từng thanh ghi**. Kết quả giống hệt như phác thảo dựng từ hợp của hai tập; giá trị trùng nhau giữa hai shard không bị đếm hai lần vì cùng giá trị cho cùng băm. Sai số chuẩn cỡ `1,04 / √m` ◇.

Biến thể **HyperLogLog++** mà Elasticsearch dùng [Q4] thêm hiệu chỉnh sai lệch ở vùng cardinality nhỏ và một biểu diễn thưa chính xác hơn khi còn ít giá trị ◇. Tham số của nó:

- `precision_threshold` mặc định **3000**, tối đa **40 000**: dưới ngưỡng, kết quả được kỳ vọng gần chính xác (tài liệu ghi rõ là không bảo đảm); trên ngưỡng thì mờ hơn.
- Bộ nhớ khoảng `precision_threshold × 8` byte cho **mỗi bucket** chứa aggregation này, không phụ thuộc số giá trị.
- Theo biểu đồ trong tài liệu, ngay cả ngưỡng 100 cũng giữ sai số trong khoảng 1–6% với hàng triệu giá trị.

---

## 5. Doc values và fielddata

Cả hai trả lời cùng câu hỏi "doc này có giá trị gì ở field này".

| | Doc values | Fielddata |
|---|---|---|
| Dựng khi nào | Lúc index, ghi vào segment | **Lúc truy vấn** đầu tiên cần tới |
| Nằm ở đâu | File trên đĩa, đọc qua page cache | **Heap** của JVM (field data cache) |
| Áp dụng cho | Mọi kiểu hỗ trợ, bật mặc định trừ `text` | Field `text` |
| Mặc định | Bật | **Tắt**; sort/aggregation/script trên `text` ném lỗi báo fielddata bị tắt |
| Rủi ro | Tốn đĩa | Đột biến độ trễ, chiếm nhiều heap |

[Q7][E4]

Fielddata là cách duy nhất để sort, aggregation hay script truy cập các **token đã phân tích** của field `text`: aggregation trên "New York" cho hai bucket `new` và `york`, hiếm khi là điều bạn muốn. Tài liệu khuyên thay bằng sub-field `keyword` và nói bật fielddata trên text thường không có ý nghĩa. [Q7] Nếu buộc phải bật, `fielddata_frequency_filter` giới hạn term được nạp theo tần suất. [Q7]

Khác biệt cốt lõi là **ai trả tiền và khi nào**: doc values trả bằng đĩa và thời gian index, một lần, nằm ngoài heap; fielddata trả bằng heap lúc truy vấn, đúng lúc hệ thống đang chịu tải.

---

## 6. Những vấn đề hóc búa

### 6.1 Trang sâu làm node điều phối hết heap

**Hiện tượng.** Một client (thường là crawler hoặc job xuất dữ liệu) gọi `from=50000&size=100` trên index đã nâng `max_result_window`; độ trễ toàn cluster tăng, có node bị GC dài.

**Nguyên nhân.** Mỗi shard dựng hàng đợi 50 100 mục; node điều phối giữ `số shard × 50 100` mục trên heap để gộp. [Q1] Lab 1 ở tầng một shard: gom top 10 mất 30 ms, top 1 000 010 mất 3,6 giây trên 2 triệu doc.

**Hệ thống chặn tới đâu.** `index.max_result_window` = 10 000 từ chối request vượt ngưỡng. Nâng ngưỡng là gỡ cầu chì.

**Phát hiện.** Slow log của search (xem `from` và `size`), `GET _nodes/stats/breaker`, tìm request có `from` lớn trong log truy cập.

**Xử lý.** Không nâng `max_result_window`. Chuyển sang `search_after`; trong lab, lấy trang ở vị trí 1 000 000 bằng `searchAfter` mất 46 ms, tức ngang một trang đầu. Giao diện người dùng: bỏ nút "trang cuối", thay bằng "xem thêm" và bộ lọc.

### 6.2 `search_after` lặp hoặc sót bản ghi

**Hiện tượng.** Job xuất dữ liệu bằng `search_after` ra số bản ghi lệch vài phần nghìn so với `_count`, có bản ghi trùng.

**Nguyên nhân.** (a) Sort theo field không duy nhất (ví dụ timestamp theo giây) mà không có tiêu chí phá hoà: các hit đồng giá trị nằm vắt qua ranh giới trang. (b) Không dùng PIT: refresh giữa hai request làm doc mới chen vào hoặc doc bị cập nhật đổi chỗ; mỗi request còn có thể rơi vào bản sao khác nhau. [Q1]

**Xử lý.** Mở PIT (có sẵn `_shard_doc` làm tiêu chí phá hoà), giữ nguyên query và sort, luôn dùng PIT ID mới nhất, đóng PIT khi xong. [Q1] Đặt `keep_alive` vừa đủ cho **một trang** (mỗi request gia hạn lại), không phải cho cả job.

### 6.3 PIT hoặc scroll bị bỏ quên làm đĩa không được giải phóng

**Hiện tượng.** Dung lượng đĩa tăng dù số doc không tăng; số file mở cao; merge vẫn chạy bình thường.

**Nguyên nhân.** Ngữ cảnh đang mở giữ các segment cũ sống. Merge tạo segment mới nhưng không xoá được segment nguồn chừng nào còn reader giữ chúng. Trên index update nhiều, chi phí này lớn. [Q1]

**Phát hiện.** `GET _nodes/stats/indices/search` (số scroll và PIT đang mở ◇ tên trường tuỳ phiên bản), so dung lượng thư mục shard với `_cat/segments`.

**Xử lý.** `keep_alive` ngắn; luôn đóng PIT/scroll trong khối `finally`; theo dõi số ngữ cảnh mở; nhớ trần 500 scroll mặc định. [Q1]

### 6.4 Top-N của `terms` sai mà không báo lỗi

**Hiện tượng.** Báo cáo "top 10 khách hàng theo số đơn" đổi kết quả khi đổi số shard; tổng theo bucket không khớp truy vấn đếm trực tiếp.

**Nguyên nhân.** Cắt ở `shard_size` trên từng shard (mục 4.3). Mức độ sai phụ thuộc **phân bố** term giữa các shard. Mô phỏng tôi chạy (Lab 2, 400 000 doc, 2000 term phân bố Zipf, 5 shard, top 10):

| Phân bố | `shard_size` | Bucket có số đếm sai | Sai lệch lớn nhất | Cận trên báo về |
|---|---|---|---|---|
| Rải ngẫu nhiên đều | 10 | 0 / 10 | 0 | 4662 |
| Rải ngẫu nhiên đều | 25 (mặc định) | 0 / 10 | 0 | 1938 |
| Lệch (60% doc của mỗi term dồn về một shard) | 10 | **7 / 10** | 2764 | 4875 |
| Lệch | 25 (mặc định) | 1 / 10 | 408 | 1878 |
| Lệch | 100 | 0 / 10 | 0 | 455 |
| Bất kỳ | 2000 (mọi term) | 0 / 10 | 0 | 0 |

Hai điều đáng chú ý: với dữ liệu rải đều, kết quả đúng ngay cả khi cận trên báo về rất lớn (cận trên là trường hợp xấu nhất, không phải sai số thật); với routing lệch, mặc định 25 vẫn sai.

**Phát hiện.** Đọc `doc_count_error_upper_bound`; bật `show_term_doc_count_error`. [Q3]

**Xử lý.** Tăng `shard_size` cho tới khi cận trên về 0 hoặc đủ nhỏ; dữ liệu nhỏ thì một shard; cần đủ mọi nhóm (đối soát, xuất báo cáo) thì `composite`; số liệu cần chính xác tuyệt đối thì tính ở database gốc hoặc kho phân tích.

### 6.5 `cardinality` không phải `COUNT(DISTINCT)`

**Hiện tượng.** "Số người dùng duy nhất" trên dashboard lệch 1–2% so với báo cáo tài chính; cộng số duy nhất của từng ngày không bằng số duy nhất của cả tuần.

**Nguyên nhân.** HLL++ là ước lượng (mục 4.4). Lab 3 với HLL thường tự viết: `m = 1024` thanh ghi cho sai số −1,94% ở 2 triệu giá trị; `m = 16 384` cho −0,13%. Còn chuyện cộng theo ngày không khớp là bản chất của đếm duy nhất (một người xuất hiện nhiều ngày), không phải lỗi của thuật toán.

**Giới hạn.** `precision_threshold` tối đa 40 000; trên đó không có nút vặn nào nữa. [Q4]

**Xử lý.** Nói rõ trên dashboard rằng đây là ước lượng. Đặt `precision_threshold` cao cho metric quan trọng và tính bộ nhớ: 40 000 × 8 byte ≈ 320 KB **cho mỗi bucket cha**; đặt nó dưới một `terms` 10 000 bucket là vài GB. Cần chính xác: đếm ở nơi khác, hoặc khi số nhóm nhỏ thì dùng `composite` trên chính field đó rồi đếm bucket.

### 6.6 Bật fielddata, hoặc aggregation trên keyword cardinality cực cao

**Hiện tượng.** Sau khi ai đó đặt `fielddata: true` để "sort theo tiêu đề", heap tăng vọt, truy vấn bị circuit breaker từ chối ◇ hoặc node rơi vào GC liên tục. Biến thể: `terms` trên field keyword vài trăm triệu giá trị khác nhau làm truy vấn đầu tiên sau mỗi refresh rất chậm.

**Nguyên nhân.** Fielddata nạp token của mọi doc lên heap và giữ ở đó. [Q7] Với keyword, thủ phạm là dựng global ordinals: phải gộp từ điển của mọi segment, chi phí tỷ lệ số giá trị khác nhau, lặp lại mỗi khi tập segment đổi.

**Phát hiện.** `GET _cat/fielddata?v`, `GET _nodes/stats/indices/fielddata`, `GET _nodes/stats/breaker`.

**Xử lý.** Không bật fielddata trên text; thêm sub-field keyword (có normalizer nếu cần sort không phân biệt hoa thường) rồi reindex. [Q7] Với keyword cardinality cao: tránh `terms` trực tiếp; lọc hẹp trước; dùng `composite`; nếu truy vấn thường xuyên và refresh thưa thì cân nhắc `eager_global_ordinals`.

### 6.7 Bộ lọc không được cache như tưởng

**Hiện tượng.** Chuyển điều kiện sang `filter` mà độ trễ không giảm.

**Nguyên nhân theo cơ chế.** (a) Term query đơn không được cache (tra posting list đã đủ rẻ). (b) Segment dưới 10 000 doc hoặc dưới 3% shard không được cache; index refresh dày có nhiều segment như vậy. [Q5] (c) Bộ lọc khoảng thời gian dùng `now` đổi từng mili-giây nên mỗi lần là một khoá cache khác ◇.

**Xử lý.** Làm tròn thời gian trong bộ lọc (`now/m`, `now/h`) ◇; đặt bộ lọc chọn lọc nhất, rẻ nhất lên trước về mặt thiết kế dữ liệu (ví dụ tách index theo thời gian để cả index bị loại ở vòng lọc trước [Q2]); đo bằng `profile: true` thay vì đoán.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Mỗi shard trả về `_source` rồi node điều phối chọn?"
> Pha query chỉ trả docID và giá trị sort. `_source` chỉ được đọc ở pha fetch cho các hit thắng cuộc. [R1]

> [!question]- "`from`/`size` giống `OFFSET`/`LIMIT`, sâu mấy cũng được?"
> Chi phí là `from + size` trên **mỗi shard** cộng phần gộp trên heap node điều phối; mặc định bị chặn ở 10 000. [Q1]

> [!question]- "`hits.total = 10000` nghĩa là có đúng 10 000 kết quả?"
> Xem `relation`: `gte` nghĩa là "ít nhất". Muốn con số thật đặt `track_total_hits: true` và chấp nhận chậm hơn. [Q2]

> [!question]- "Aggregation của Elasticsearch chính xác như `GROUP BY`?"
> Các phép cộng được (sum, min, max, avg) thì có. `terms` nhiều shard, `cardinality`, phân vị là gần đúng theo thiết kế. [Q3][Q4]

> [!question]- "`doc_count_error_upper_bound` lớn nghĩa là kết quả sai nhiều?"
> Đó là cận của trường hợp xấu nhất. Trong mô phỏng với dữ liệu rải đều, cận là 1938 mà sai số thật bằng 0.

> [!question]- "Scroll là cách chuẩn để phân trang sâu?"
> Tài liệu hiện khuyên `search_after` + PIT; scroll dành cho xử lý hàng loạt. [Q1]

> [!question]- "Đặt điều kiện vào `filter` là chắc chắn được cache?"
> Chỉ truy vấn đủ điều kiện, trên segment đủ lớn, và cache có thể mất sau merge. [Q5]

---

## 8. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> Không cài được Elasticsearch/OpenSearch (máy chủ tải gói bị chặn), nên **không lệnh REST nào được chạy**. Ba lab dưới đây chạy thật ngày 2026-12-23: Lab 1 trên **Lucene 10.5.0** (một index 2 triệu doc trong RAM, một segment, OpenJDK 21, máy 2 vCPU); Lab 2 và 3 là **mô phỏng Python tự viết** của thuật toán, không phải mã của Elasticsearch. Chúng kiểm chứng cơ chế, không kiểm chứng cài đặt.

### Lab 1 — Chi phí theo độ sâu trang (Lucene, đã chạy)

Truy vấn khớp mọi doc, sort theo một cột số (doc values) rồi theo docID, lấy 10 hit sau `from`:

| `from` | Số mục phải gom | Thời gian |
|---|---|---|
| 0 | 10 | 30 ms |
| 1 000 | 1 010 | 37 ms |
| 10 000 | 10 010 | 202 ms |
| 100 000 | 100 010 | 311 ms |
| 1 000 000 | 1 000 010 | 3 615 ms |
| `searchAfter` tại vị trí 1 000 000 | 10 | **46 ms** |

Đây là **một** shard. Trên cluster, nhân phần gom với số shard và cộng phần gộp ở node điều phối.

Cùng index, truy vấn term khớp 1,8 triệu doc:

| Cách hỏi | Thời gian | `totalHits` |
|---|---|---|
| Top 10 theo điểm, ngưỡng đếm mặc định của Lucene (1000) | 1,1 ms | `1001+` |
| Top 10 + đếm chính xác | 77,8 ms | 1 800 000 |
| Chỉ đếm (`count`) | 0,16 ms | 1 800 000 |

Dòng cuối nhanh vì với một term và segment không có doc bị xoá, số đếm chính là `docFreq` đọc từ term dictionary. Tôi suy ra điều này từ tốc độ, chưa đọc mã để xác nhận.

### Lab 2 — `terms` với `shard_size` (mô phỏng, đã chạy)

Kết quả ở bảng mục 6.4. Cách mô phỏng: mỗi shard đếm cục bộ, gửi top `shard_size`, bên gộp cộng theo term rồi lấy top 10; cận trên tính như tài liệu mô tả (tổng bucket lớn nhất bị cắt ở mỗi shard).

### Lab 3 — HyperLogLog (mô phỏng, đã chạy)

HLL **thường** (không có các cải tiến của HLL++), băm BLAKE2b 64 bit:

| Thanh ghi `m` | Giá trị thật | Ước lượng | Sai số | `1,04 / √m` |
|---|---|---|---|---|
| 1 024 | 1 000 | 991 | −0,89% | 3,25% |
| 1 024 | 100 000 | 100 103 | +0,10% | 3,25% |
| 1 024 | 2 000 000 | 1 961 150 | −1,94% | 3,25% |
| 16 384 | 1 000 | 996 | −0,44% | 0,81% |
| 16 384 | 100 000 | 99 304 | −0,70% | 0,81% |
| 16 384 | 2 000 000 | 1 997 383 | −0,13% | 0,81% |

Mỗi dòng là **một** lần chạy, nên chỉ cho thấy sai số nằm trong tầm lý thuyết, không phải phân bố của nó.

### Lab 4 — Trên cluster thật (chưa chạy, kỳ vọng theo tài liệu)

```bash
GET orders/_search { "from": 9995, "size": 10 }        # kỳ vọng: lỗi vượt max_result_window
POST orders/_pit?keep_alive=1m                          # → { "id": "..." }
GET _search { "size": 100, "pit": { "id": "...", "keep_alive": "1m" },
              "sort": [ { "created_at": "asc" } ] }     # hit cuối có mảng "sort": [ts, _shard_doc]
GET _search { "size": 100, "pit": {...}, "sort": [...], "search_after": [<ts>, <shard_doc>] }
DELETE _pit { "id": "..." }

GET orders/_search { "size": 0, "track_total_hits": true,
  "aggs": { "top": { "terms": { "field": "customer_id", "size": 10, "show_term_doc_count_error": true } },
            "uniq": { "cardinality": { "field": "customer_id", "precision_threshold": 40000 } } } }
GET orders/_search { "profile": true, "query": { ... } }
```

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Index 10 shard, request `from=5000, size=50`. Node điều phối phải gộp bao nhiêu mục? Pha fetch đọc bao nhiêu `_source`?
> 10 × 5050 = 50 500 mục (docID + giá trị sort). Pha fetch chỉ đọc 50 `_source`.

> [!question]- Câu 2. Sort theo `created_at` (độ phân giải giây), có 300 doc cùng giây ở ranh giới trang, không PIT. Điều gì có thể xảy ra với `search_after`?
> Không có tiêu chí phá hoà duy nhất nên thứ tự trong nhóm 300 doc không xác định; trang sau lấy "lớn hơn hẳn giá trị mốc" sẽ bỏ sót phần còn lại của nhóm, hoặc lặp tuỳ cách đặt mốc. Thêm tiêu chí phá hoà (PIT cho sẵn `_shard_doc`).

> [!question]- Câu 3. Vì sao filter cache lưu theo segment chứ không theo shard?
> Segment bất biến nên kết quả của một bộ lọc trên segment không bao giờ sai; refresh chỉ thêm segment mới, các mục cache của segment cũ vẫn dùng được. Cache theo shard sẽ mất hiệu lực sau mỗi refresh.

> [!question]- Câu 4. `terms` với `size=5` trên 3 shard, mặc định `shard_size` là bao nhiêu? Khi nào kết quả chắc chắn chính xác?
> 5 × 1,5 + 10 = 17 (làm tròn xuống). Chắc chắn chính xác khi mỗi shard có không quá `shard_size` term khác nhau, hoặc khi chỉ có một shard; khi đó `doc_count_error_upper_bound` = 0.

> [!question]- Câu 5. Hai shard có bản phác thảo HLL với thanh ghi `[3,1,4,2]` và `[2,5,4,1]`. Bản gộp là gì, và vì sao giá trị xuất hiện ở cả hai shard không bị đếm hai lần?
> `[3,5,4,2]` (max từng vị trí). Cùng giá trị cho cùng băm, tức cùng thanh ghi và cùng số bit 0; lấy max không đổi gì khi gặp lại.

> [!question]- Câu 6. Một `cardinality` có `precision_threshold=10000` đặt dưới `date_histogram` 365 bucket và `terms` 200 bucket. Ước lượng bộ nhớ tệ nhất?
> 365 × 200 × 10 000 × 8 byte ≈ 5,8 GB trên các shard và node điều phối cộng lại ở trường hợp xấu nhất. Cần hạ ngưỡng hoặc bỏ một tầng lồng.

---

## 10. Checklist thực hành

- [ ] Không index nào bị nâng `max_result_window`; trang sâu dùng `search_after`.
- [ ] Mọi job xuất dữ liệu dùng PIT, có tiêu chí phá hoà, và đóng PIT khi xong.
- [ ] Có giám sát số scroll/PIT đang mở.
- [ ] `track_total_hits: true` chỉ ở nơi thật sự cần con số chính xác.
- [ ] Mỗi `terms` quan trọng đã được kiểm `doc_count_error_upper_bound`; `shard_size` được đặt có chủ đích.
- [ ] Mọi chỗ dùng `cardinality` được ghi chú là ước lượng; `precision_threshold` và bộ nhớ theo số bucket cha đã được tính.
- [ ] Không field `text` nào bật fielddata; sort/aggregation dùng sub-field keyword.
- [ ] Bộ lọc thời gian được làm tròn; đã dùng `profile` để xem thời gian thật của từng mệnh đề.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]] · [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Node điều phối chọn một bản sao mỗi shard, adaptive replica selection, thử bản khác khi lỗi, kết quả từng phần với mã 200; get theo ID chỉ chạm một shard | R1 |
| Giới hạn 10 000 của `from + size` và lý do bộ nhớ; `search_after` và điều kiện; PIT (mở, `keep_alive`, `_shard_doc`, xoá); scroll không còn khuyến nghị, giữ segment cũ, trần 500; slice | Q1 |
| `index.max_result_window` = 10 000 | E1 (đã mở khi viết SRCH-01) |
| `track_total_hits` 10 000 và `relation`; `batched_reduce_size` 512; `max_concurrent_shard_requests` 5; điều kiện của vòng lọc trước; `allow_partial_search_results`; `request_cache` áp dụng cho `size = 0`; `preference` | Q2 |
| `terms`: size 10; `shard_size = size × 1,5 + 10`; vì sao gần đúng; `doc_count_error_upper_bound`; `sum_other_doc_count`; không sắp `_count` tăng dần; `global_ordinals` mặc định cho keyword; `composite` cho mọi term; text cần fielddata | Q3 |
| `cardinality`: HyperLogLog++; `precision_threshold` 3000 / tối đa 40 000; bộ nhớ `c × 8` byte; độ chính xác; vì sao đếm chính xác không mở rộng được | Q4 |
| Node query cache: filter context, không cache term query, một cache mỗi node, LRU, 10% heap, 10 000 truy vấn, điều kiện 10 000 doc và 3% | Q5 |
| Shard request cache: 1% heap, mất hiệu lực khi refresh | Q6 |
| Fielddata trên text: tắt mặc định, nằm trên heap, rủi ro, khuyên dùng sub-field keyword, `fielddata_frequency_filter` | Q7 |
| Doc values bật mặc định trừ text | E4 (đã mở khi viết SRCH-01) |
| Roaring bitmap cho filter cache (khối 65 536, ngưỡng 4096) | E8 (blog 2015, đã mở khi viết SRCH-01) |
| `eager_global_ordinals` mặc định false cho keyword | M9 (đã mở khi viết SRCH-03) |
| Số đo Lab 1 | Tôi chạy trên Lucene 10.5.0 ngày 2026-12-23 |
| Số liệu Lab 2, Lab 3 | Mô phỏng Python tự viết, chạy ngày 2026-12-23 |
| ◇ Các mục đánh dấu ◇ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **Q1** — Elasticsearch docs, *Paginate search results*: https://www.elastic.co/docs/reference/elasticsearch/rest-apis/paginate-search-results
- **Q2** — Elasticsearch API, *Run a search*: https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-search
- **Q3** — Elasticsearch docs, *Terms aggregation*: https://www.elastic.co/docs/reference/aggregations/search-aggregations-bucket-terms-aggregation
- **Q4** — Elasticsearch docs, *Cardinality aggregation*: https://www.elastic.co/docs/reference/aggregations/search-aggregations-metrics-cardinality-aggregation
- **Q5** — Elasticsearch docs, *Node query cache settings*: https://www.elastic.co/docs/reference/elasticsearch/configuration-reference/node-query-cache-settings
- **Q6** — Elasticsearch docs, *Shard request cache settings*: https://www.elastic.co/docs/reference/elasticsearch/configuration-reference/shard-request-cache-settings
- **Q7** — Elasticsearch docs, *Text field type*: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/text
- **R1** — Elasticsearch docs, *Reading and writing documents*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/reading-and-writing-documents
- Bài báo: Flajolet, Fusy, Gandouet, Meunier — *HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm* (2007); Heule, Nunkesser, Hall — *HyperLogLog in Practice* (2013). Trích theo tên; tôi không mở trong đợt này.

> Lưu ý trung thực: (1) **Không lệnh REST nào được chạy.** Lab 1 đo Lucene một shard trong RAM trên máy 2 vCPU; con số tuyệt đối không chuyển sang cluster thật. Lab 2–3 là mô phỏng của tôi, một lần chạy cho mỗi cấu hình. (2) Các điểm ◇ chưa đối chiếu: filter context không tính điểm; cách dựng global ordinals; sai số chuẩn `1,04/√m` và các cải tiến của HLL++ (lấy từ hai bài báo nêu tên, không mở); circuit breaker; tên trường thống kê PIT/scroll; ảnh hưởng của `now` tới cache và cú pháp làm tròn. (3) Trang Q6 chỉ đọc được phần thiết lập; phần mô tả "cache cái gì" tôi ghép từ Q2 (`request_cache` cho `size = 0`) và Q6. (4) Mô tả pha query bên trong shard (cây iterator, hàng đợi ưu tiên) là kiến thức về Lucene, phù hợp với hành vi đo được ở Lab 1 nhưng không trích từ một trang cụ thể. (5) Câu về chi phí giữ segment của PIT dựa trên đoạn tài liệu viết cho scroll; trang Q1 không nêu riêng chi phí của PIT. (6) Giải thích vì sao `count` nhanh là suy đoán có ghi rõ. (7) Không mặc định nào của OpenSearch được đối chiếu riêng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25|SRCH-03 Mapping, analyzer và chấm điểm BM25]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|SRCH-05 Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25|SRCH-03 Mapping, analyzer và chấm điểm BM25]] · [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search|SRCH-06 Đồng bộ từ database gốc, và vector/hybrid search]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
