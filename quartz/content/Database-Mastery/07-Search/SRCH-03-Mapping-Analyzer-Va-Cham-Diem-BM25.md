---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, search, elasticsearch, opensearch, lucene, mapping, analyzer, bm25, relevance, nested, learning]
aliases: [text vs keyword, analyzer chain, mapping explosion, dynamic mapping, BM25 scoring, nested vs object vs join, dfs_query_then_fetch]
---

# SRCH-03 — Mapping, analyzer và chấm điểm BM25

> **Bài này dành cho ai?** Bạn quen với schema cứng và kiểu dữ liệu của PostgreSQL, và muốn hiểu ba thứ quyết định một truy vấn tìm kiếm trả về gì và xếp hạng ra sao: mapping (kiểu field), analyzer (biến chuỗi thành term) và hàm chấm điểm.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search. Cần nắm term dictionary, norms và doc values ở [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]]; phần "doc đã xoá vẫn nằm trong thống kê" liên quan tới [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `text` và `keyword` khác nhau ở những cấu trúc nào trên đĩa, và vì sao `term` query trên field `text` hay trả 0 kết quả?
> 2. Analyzer gồm những bước gì, chạy khi nào, và vì sao đổi analyzer buộc phải reindex?
> 3. Dynamic mapping đoán kiểu thế nào, và "mapping explosion" làm hỏng cái gì?
> 4. Công thức BM25 của Lucene gồm những thành phần nào, mỗi thành phần lấy số liệu từ đâu?
> 5. Vì sao cùng một doc, cùng một truy vấn lại có điểm khác nhau giữa hai shard, hoặc giữa primary và replica?
> 6. Mảng object bị "dàn phẳng" nghĩa là gì, và `nested`, `join` trả giá gì để sửa điều đó?

> [!summary] TL;DR (8 dòng)
> 1. **Mapping** quyết định mỗi field được dựng thành cấu trúc nào: inverted index, doc values, norms, vị trí. Sai mapping là sai từ lúc ghi, không sửa được lúc truy vấn.
> 2. `text` đi qua **analyzer** thành nhiều term, có norms và vị trí, không có doc values. `keyword` giữ nguyên thành **một** term, có doc values, không norms. [M9]
> 3. Analyzer = **0..n char filter → đúng 1 tokenizer → 0..n token filter**. [M8] Term lúc index và lúc truy vấn phải trùng byte.
> 4. **Dynamic mapping** biến chuỗi lạ thành `text` + sub-field `.keyword` (ignore_above 256), số nguyên thành `long`, số thực thành `float`. [M2][M9]
> 5. **Mapping explosion**: field mọc không kiểm soát; mặc định chặn ở 1000 field cho mỗi index, và multi-field, object cha, alias đều bị đếm. [M1][M10]
> 6. **BM25** = idf × tf bão hoà có chuẩn hoá độ dài; mặc định `k1 = 1.2`, `b = 0.75`. [M3][M4]
> 7. Thống kê cho idf là **của từng shard** và vẫn đếm doc đã xoá, nên điểm lệch giữa shard và giữa các bản sao. Thuốc: một shard, `dfs_query_then_fetch`, `preference`. [M5]
> 8. Mảng object mặc định bị **dàn phẳng**, mất liên kết giữa các field của cùng một phần tử. `nested` giữ liên kết bằng cách index mỗi phần tử thành một doc Lucene ẩn. [M6]

---

## 0. Ẩn dụ: thủ thư làm phiếu tra cứu

Một thủ thư nhận sách và phải viết **phiếu tra cứu**. Với mỗi loại thông tin, thủ thư làm khác nhau:

| Việc của thủ thư | Tương ứng |
|---|---|
| Quy định "ô này là nhan đề, ô này là mã số, ô này là ngày nhập" | Mapping |
| Với nhan đề: tách từng từ, viết thường, bỏ dấu câu, mỗi từ một phiếu | Field `text` + analyzer |
| Với mã số: chép nguyên văn vào một phiếu | Field `keyword` |
| Bạn đọc hỏi "HỢP ĐỒNG": thủ thư áp **cùng quy tắc** tách và viết thường rồi mới lục phiếu | Phân tích lúc truy vấn |
| Từ hiếm thì phiếu ít, tìm thấy là đáng giá; từ nào sách nào cũng có thì gần như vô giá trị | idf |
| Gặp sách có loại thông tin chưa từng thấy, thủ thư tự kẻ thêm ô mới | Dynamic mapping |
| Mỗi ngày có sách mang một ô mới: tủ phiếu thành vài nghìn ngăn gần như rỗng | Mapping explosion |

---

## 1. Mapping là gì ở mức cơ chế

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Tài liệu Elasticsearch đối chiếu là bản hiện hành (dòng 9.x). Lucene dùng cho lab là 10.5.0. OpenSearch (mới nhất 3.10.1) dùng cùng Lucene và cùng khái niệm mapping/analyzer/BM25; tôi **không** đối chiếu riêng các mặc định bên OpenSearch trong bài này, và một số giới hạn mặc định có thể khác.

Một field trong JSON có thể được dựng thành tới năm cấu trúc độc lập (xem SRCH-01):

| Cấu trúc | Trả lời | `text` | `keyword` | số, ngày |
|---|---|---|---|---|
| Inverted index (term → doc) | tìm theo từ / giá trị | có, nhiều term | có, một term | dùng cây points cho khoảng ◇ |
| Vị trí trong posting | phrase, proximity | có | không (`index_options: docs`) [M9] | — |
| Norms | độ dài field cho BM25 | có | tắt [M9] | — |
| Doc values (cột) | sort, aggregation, script | **không** theo mặc định | có [M9] | có |
| `_source` (hàng) | trả nội dung gốc | chung cho cả doc | | |

Mapping là bản khai "field này dựng những cấu trúc nào, bằng analyzer nào". Hệ quả: kiểu của một field đã có dữ liệu **không đổi được tại chỗ** ◇, vì các segment bất biến đã được dựng theo kiểu cũ. Muốn đổi phải tạo index mới và reindex.

Khác biệt tư duy so với PostgreSQL: ở đó kiểu cột quyết định cách *lưu* và bạn thêm index sau; ở đây kiểu field quyết định luôn *những index nào tồn tại*, và không có "seq scan" cứu vãn khi thiếu.

---

## 2. `text` và `keyword`

![[Database-Mastery/assets/dbm-srch-03-analyzer-text-keyword.svg]]

**`keyword`** dành cho nội dung có cấu trúc: mã, email, hostname, trạng thái, tag; dùng cho sort, aggregation và truy vấn mức term. Tài liệu khuyên không dùng nó cho full-text. [M9] Các tham số đáng biết [M9]:

- `ignore_above`: giá trị dài hơn ngưỡng **không được index** (vẫn còn trong `_source`). Không có ngưỡng thì một giá trị vượt 32766 byte UTF-8 (giới hạn term của Lucene) làm **cả doc bị từ chối**; tài liệu khuyên đặt từ 8191 trở xuống. Mặc định với index thường là gần như vô hạn; với sub-field `.keyword` do dynamic mapping tạo là **256**.
- `normalizer`: mặc định không có, giá trị giữ nguyên. Đặt normalizer (ví dụ viết thường) nếu muốn so khớp không phân biệt hoa thường mà vẫn là một term.
- `doc_values: true`, `norms: false`, `index_options: docs`, `eager_global_ordinals: false` là các mặc định.
- **Mã số định danh nên là `keyword`** chứ không phải số, nếu bạn không truy vấn khoảng trên nó: term query trên keyword thường nhanh hơn trên kiểu số.

Cùng họ còn có `constant_keyword` (mọi doc trong index cùng một giá trị) và `wildcard` (nội dung máy sinh, cần truy vấn wildcard/regexp trên giá trị lớn hoặc cardinality cao). [M9]

**`text`** dành cho nội dung người đọc gõ từ khoá để tìm. Giá trị đi qua analyzer; index lưu term, tần suất, vị trí và norms. `text` không có doc values theo mặc định (xem SRCH-01), nên sort và aggregation trên nó cần một cơ chế khác tốn heap (fielddata, bàn ở bài về thực thi truy vấn).

**Multi-field** là cách dùng cả hai: `title` kiểu `text` để tìm, `title.keyword` kiểu `keyword` để sort và gom nhóm. Cái giá: dữ liệu được index hai lần, và mỗi sub-field được đếm vào giới hạn số field. [M1]

---

## 3. Analyzer: dây chuyền biến chuỗi thành term

### 3.1 Ba khối

Một analyzer gồm đúng ba loại khối, áp dụng theo thứ tự [M8]:

1. **Character filter** (0 hoặc nhiều): làm việc trên dòng ký tự thô, thêm, bỏ hoặc đổi ký tự. Ví dụ bỏ thẻ HTML.
2. **Tokenizer** (đúng một): cắt dòng ký tự thành token, ghi **vị trí** của từng token và **offset** ký tự đầu, cuối.
3. **Token filter** (0 hoặc nhiều): thêm, bỏ hoặc đổi token: viết thường, bỏ stop word, thêm từ đồng nghĩa. Token filter không được đổi vị trí hay offset của token.

### 3.2 Kết quả thật

Tôi chạy các analyzer của Lucene 10.5.0 trên chuỗi `Hợp-đồng VAY vốn số HD_2026/001, email: An.Nguyen@Example.com` (định dạng `[term@vị trí]`):

| Analyzer | Kết quả |
|---|---|
| `standard` | `[hợp@0] [đồng@1] [vay@2] [vốn@3] [số@4] [hd_2026@5] [001@6] [email@7] [an.nguyen@8] [example.com@9]` |
| `whitespace` | `[Hợp-đồng@0] [VAY@1] [vốn@2] [số@3] [HD_2026/001,@4] [email:@5] [An.Nguyen@Example.com@6]` |
| `keyword` | một token duy nhất là cả chuỗi |
| standard + `lowercase` + `asciifolding` | `[hop@0] [dong@1] [vay@2] [von@3] [so@4] [hd_2026@5] [001@6] ...` |
| standard + `lowercase` + `edge_ngram(2,4)` trên `hopdong vay` | `[ho@0] [hop@0] [hopd@0] [va@1] [vay@1]` |

Những điều đọc ra từ bảng:

- `standard` cắt ở dấu gạch nối và dấu `/`, nhưng **giữ** dấu gạch dưới (`hd_2026`) và cắt email ở `@`. Mã hợp đồng `HD_2026/001` thành **hai** term. Tìm chính xác theo mã thì phải có sub-field keyword.
- Tiếng Việt: mỗi **âm tiết** là một token (`hợp`, `đồng`), vì từ tiếng Việt cách nhau bằng dấu cách ngay trong một từ ghép. Truy vấn `match` cho "hợp đồng" mặc định là `hợp OR đồng` ◇; muốn đúng nghĩa từ ghép phải dùng `match_phrase` hoặc một tokenizer tách từ tiếng Việt (plugin ngoài, tôi không khảo sát trong bài).
- `asciifolding` cho phép gõ không dấu vẫn tìm thấy, đổi lại **mất phân biệt**: `vốn`, `vờn`, `vón` thành một term. Cách thường dùng là hai sub-field: một giữ dấu (chính xác, điểm cao hơn), một bỏ dấu (bao phủ).
- `edge_ngram` sinh nhiều token tại **cùng một vị trí**: nền của gợi ý khi gõ. Số term tăng theo bậc độ dài, index phình tương ứng.

### 3.3 Hai thời điểm

Analyzer chạy **lúc index** (để sinh term ghi vào segment) và **lúc truy vấn** (để sinh term đem đi tra). `match` phân tích câu hỏi bằng analyzer của field; `term` thì **không phân tích gì**, đem nguyên chuỗi đi tra. Vì vậy `term: {title: "VAY"}` trên field `text` trả 0 kết quả: index chỉ có `vay`.

Đổi analyzer của một field đã có dữ liệu thì term cũ trong segment không đổi theo; index nửa cũ nửa mới là index hỏng. Đó là lý do đổi analyzer đồng nghĩa với reindex.

---

## 4. Dynamic mapping và mapping explosion

### 4.1 Quy tắc đoán kiểu

Khi doc có field chưa khai báo và `dynamic` là `true`, kiểu được suy từ giá trị JSON [M2]:

| JSON | Field sinh ra |
|---|---|
| `true` / `false` | `boolean` |
| số nguyên | `long` |
| số thực | `float` |
| chuỗi qua được kiểm tra ngày (mặc định **bật**) | `date` |
| chuỗi số (kiểm tra số mặc định **tắt**) | `float` hoặc `long` nếu bật |
| chuỗi khác | `text` kèm sub-field `.keyword` |
| object | `object` (mỗi khoá con lại theo quy tắc này) |
| mảng | theo phần tử khác null đầu tiên |
| `null` | không sinh field |

Tham số `dynamic` có bốn giá trị: `true` (thêm field), `runtime` (thêm dưới dạng runtime field, không index), `false` (bỏ qua field lạ: vẫn nằm trong `_source` nhưng không tìm được), `strict` (từ chối doc có field lạ). [M2]

Điểm chết người: **doc đầu tiên quyết định kiểu**. Nếu doc đầu có `"amount": 100` thì field là `long`; doc sau gửi `"amount": 99.5` sẽ bị cắt hoặc từ chối tuỳ kiểu ◇; doc gửi `"amount": "N/A"` bị từ chối vì không ép được sang số.

### 4.2 Mapping explosion

Là tình trạng số field của index tăng không kiểm soát, thường do dynamic mapping gặp dữ liệu có **khoá động** (dùng ID, timestamp hay tên người dùng làm tên field). [M10]

Vì sao nó nguy hiểm ở mức cơ chế:

- Mapping là một phần của **cluster state**; mỗi field mới là một lần cập nhật cluster state do master xử lý và phát tới mọi node (chi tiết ở bài về cluster). Triệu chứng tài liệu liệt kê: heap và CPU cao trên master và data node, hàng đợi tác vụ `put-mapping` dồn lại, tìm kiếm và index chậm trên các index liên quan. [M10]
- Mỗi field có cấu trúc riêng trong **mỗi segment** (mục riêng trong term dictionary, cột doc values riêng), dù chỉ vài doc có giá trị.

Hàng rào mặc định [M1]:

| Thiết lập | Mặc định | Ý nghĩa |
|---|---|---|
| `index.mapping.total_fields.limit` | 1000 | Tổng số field; vượt thì lệnh ghi lỗi |
| `index.mapping.total_fields.ignore_dynamic_beyond_limit` | `false` | Nếu `true`: field động vượt giới hạn bị bỏ qua và ghi tên vào `_ignored` thay vì làm lỗi request |
| `index.mapping.depth.limit` | 20 | Độ sâu lồng object |
| `index.mapping.nested_fields.limit` | 100 | Số mapping `nested` khác nhau |
| `index.mapping.nested_objects.limit` | 10000 | Số nested object trong **một** doc |

Thứ được đếm vào 1000: field lá, **mỗi cấp object cha**, mỗi sub-field của multi-field, field alias và runtime field. Metadata field (`_id`, `_source`…) không đếm. [M1] Vậy một chuỗi động nằm sâu ba cấp tiêu ít nhất năm đơn vị: ba object, một `text`, một `.keyword`.

Phòng [M10]: giữ giới hạn mặc định (tài liệu cảnh báo nâng lên 100000 thường gây ảnh hưởng mạnh tới hiệu năng); với tập khoá tuỳ ý dùng kiểu `flattened` (cả object thành một field); tắt dynamic mapping; lưu ý `nested` **không** giải quyết gốc vấn đề. Chữa sau khi đã xảy ra rất khó: thực chất là reindex sang index có mapping đúng. [M10]

---

## 5. BM25: công thức và nguồn số liệu

![[Database-Mastery/assets/dbm-srch-03-bm25-va-shard.svg]]

### 5.1 Công thức như Lucene tính

BM25 là similarity mặc định, với `k1 = 1.2`, `b = 0.75`, `discount_overlaps = true`. [M3][M4] Với một term `t` và doc `d`, đúng theo output `explain` của Lucene 10.5.0 mà tôi chạy:

```
score(t, d) = boost × idf × tf

idf = ln( 1 + (N − n + 0.5) / (n + 0.5) )
tf  = f / ( f + k1 × (1 − b + b × dl / avgdl) )
```

| Ký hiệu | Nghĩa | Lấy từ đâu |
|---|---|---|
| `f` | số lần term xuất hiện trong field của doc | posting list (khối freq) |
| `n` | số doc chứa term | `docFreq` trong term dictionary |
| `N` | số doc **có field này** | `docCount` trong thống kê field [M4] |
| `dl` | độ dài field của doc (số token) | norms |
| `avgdl` | độ dài trung bình | `sumTotalTermFreq / docCount` [M4] |

Điểm của truy vấn nhiều term là tổng điểm từng term.

> [!note] Thừa số `(k1 + 1)` đi đâu?
> Công thức BM25 trong sách giáo khoa có `(k1 + 1)` ở tử số. Output `explain` của Lucene 10.5.0 in đúng dòng `tf, computed as freq / (freq + k1 * (1 - b + b * dl / avgdl))`, không có thừa số đó. Vì `(k1 + 1)` là hằng số nhân vào mọi doc nên bỏ nó **không đổi thứ tự xếp hạng**; chỉ giá trị tuyệt đối của điểm nhỏ đi. Hệ quả thực tế: đừng so điểm tuyệt đối giữa các phiên bản lớn, và đừng đặt ngưỡng `min_score` cứng rồi quên.

### 5.2 Ba trực giác

1. **Bão hoà tần suất.** Với `dl = avgdl`: `f = 1` cho tf 0,45; `f = 2` cho 0,63; `f = 10` cho 0,89; trần là 1. Lặp một từ 100 lần không thắng nổi một doc khớp thêm một term hiếm. `k1` điều khiển tốc độ bão hoà.
2. **Chuẩn hoá độ dài.** Một lần xuất hiện trong field 3 token đáng giá hơn trong field 9 token (lab: 0,515 so với 0,310). `b = 0` tắt chuẩn hoá, `b = 1` chuẩn hoá hoàn toàn. Độ dài lấy từ norms, vốn chỉ một byte cho mỗi doc nên field dài bị làm tròn ◇.
3. **Độ hiếm.** `idf` giảm về gần 0 khi term có mặt ở hầu hết doc (lab: `n = N = 5` cho idf 0,087).

Similarity cấu hình được **cho từng field** trong mapping; đổi similarity mặc định của index đã tạo đòi đóng index, cập nhật, mở lại. [M3] Ngoài BM25 còn DFR, DFI, IB, LM Dirichlet, LM Jelinek-Mercer và similarity viết bằng script; tài liệu coi đó là tính năng cho chuyên gia. [M3]

### 5.3 Vì sao điểm khác nhau giữa các shard

`n`, `N`, `avgdl` được tính **trong phạm vi một shard**: mặc định mỗi shard chấm điểm bằng thống kê của riêng nó. [M5] Node điều phối sau đó gộp kết quả các shard theo **điểm thô**.

Lab (mục 9): cùng doc `hop dong vay`, cùng truy vấn `title:hop`:

- Shard A có 5 doc, 2 doc chứa `hop` → điểm **0,4506**.
- Shard B có 5 doc, cả 5 chứa `hop` → điểm **0,0424**.

Chênh hơn mười lần chỉ vì bối cảnh thống kê. Trong shard B từ `hop` vô giá trị; trong shard A nó hiếm. Khi gộp, mọi kết quả của shard A đè lên shard B dù nội dung như nhau.

Cách này chỉ ổn khi các shard có thống kê tương tự nhau, điều thường đúng khi dữ liệu nhiều và rải đều. Nó hỏng khi: dùng routing tuỳ chỉnh lúc index (mỗi shard một nhóm khách hàng), tìm trên nhiều index cùng lúc, hoặc **quá ít dữ liệu**. [M5]

---

## 6. Object, nested, join

### 6.1 Object: dàn phẳng

Lucene không có khái niệm object lồng. Mảng object

```json
{ "items": [ { "sku": "A", "color": "red" }, { "sku": "B", "color": "blue" } ] }
```

được index thành hai field đa trị: `items.sku: [A, B]` và `items.color: [red, blue]`. **Liên kết "A đi với red" mất.** Truy vấn `items.sku = A AND items.color = blue` khớp doc này dù không phần tử nào thoả cả hai. [M6] Lab xác nhận: 1 hit.

### 6.2 Nested: mỗi phần tử một doc ẩn

Kiểu `nested` index **mỗi object trong mảng thành một doc Lucene riêng, ẩn**, để truy vấn độc lập bằng `nested` query. [M6]

```
 docID 0   { n.sku: A, n.color: red  }   ← doc con (ẩn)
 docID 1   { n.sku: B, n.color: blue }   ← doc con (ẩn)
 docID 2   { type: order, ... }           ← doc cha, luôn đứng CUỐI khối
```

Cha và con được ghi thành **một khối liền nhau** trong cùng segment; phép nối cha–con chỉ là "doc cha kế tiếp sau docID này", không cần tra bảng ◇. Lab: cùng truy vấn chéo cho 0 hit trên nested, truy vấn đúng cặp cho 1 hit; một đơn hàng hai item chiếm **ba** doc Lucene.

Giá phải trả:

- Số doc Lucene nhân lên (đếm vào trần ~2 tỷ doc mỗi shard); mặc định chặn 10000 nested object mỗi doc. [M1][M6]
- Sửa một phần tử là **index lại cả khối**, vì khối phải liền nhau.
- Nested doc chỉ truy cập được qua `nested` query, aggregation `nested`/`reverse_nested` và inner hits; tài liệu ghi rõ nested thường đắt. [M6]
- `include_in_parent`/`include_in_root` (mặc định `false`) chép field của con lên cha dưới dạng phẳng để truy vấn thường cũng dùng được, đổi lấy dung lượng. [M6]

### 6.3 Join: cha con là hai doc độc lập

Kiểu `join` tạo quan hệ cha–con giữa các doc **trong cùng một index**. [M7]

- Mỗi index chỉ có **một** field join.
- Cha và con phải nằm **cùng shard**: doc con phải được index với `routing` là ID của tổ tiên gốc; get, update, delete doc con cũng cần đúng routing đó.
- Một doc có nhiều con nhưng chỉ một cha.
- Truy vấn `has_child`, `has_parent` tốn kém đáng kể và có thể kích hoạt dựng **global ordinals**; chúng được dựng sẵn lúc refresh theo mặc định.

So với nested: thêm hoặc sửa một doc con **không** buộc index lại cha (điểm mạnh), nhưng phép nối lúc truy vấn đắt hơn nhiều. Tài liệu chỉ khuyên dùng join cho quan hệ một–nhiều rất lệch (ví dụ sản phẩm và các chào giá) và khuyên **phi chuẩn hoá** dữ liệu trong các trường hợp khác. [M7]

### 6.4 Chọn gì

| Tình huống | Chọn |
|---|---|
| Không bao giờ hỏi "cùng một phần tử thoả cả hai điều kiện" | `object` (mặc định) |
| Cần đúng theo từng phần tử; phần tử ít và sửa cùng lúc với cha | `nested` |
| Con rất nhiều, thay đổi độc lập, cha ít đổi | `join`, và chấp nhận routing |
| Tập khoá tuỳ ý, chỉ cần lọc chính xác | `flattened` [M6][M10] |
| Còn lại | Phi chuẩn hoá: chép field của cha vào từng doc con |

---

## 7. Những vấn đề hóc búa

### 7.1 Xếp hạng "vô lý" trên index nhiều shard

**Hiện tượng.** Trong môi trường thử (vài trăm doc, 5 shard), doc rõ ràng liên quan nhất lại đứng sau doc kém hơn. Lên sản phẩm (hàng triệu doc) thì hết.

**Nguyên nhân.** idf và avgdl theo từng shard (mục 5.3). Ít dữ liệu thì thống kê mỗi shard dao động mạnh; lab cho thấy chênh mười lần.

**Hệ thống xử lý tới đâu.** `search_type=dfs_query_then_fetch` thêm một vòng đi trước: gom thống kê của mọi shard, gộp, gửi lại để shard nào cũng chấm bằng cùng số liệu toàn cục. Chi phí thường nhỏ nhưng tăng với truy vấn nhiều field, nhiều term hoặc fuzzy, vì mọi term phải được tra trong term dictionary để lấy thống kê. [M5]

**Phát hiện.** `explain: true` rồi so `n`, `N`, `avgdl` giữa các hit đến từ shard khác nhau (trường `_shard` trong kết quả explain).

**Xử lý.** Dữ liệu nhỏ: **một shard** (cũng là mặc định). [M5] Dữ liệu lớn rải đều: để mặc định. Có routing theo khách hàng: hoặc luôn tìm kèm routing (chỉ chạm một shard nên nhất quán), hoặc dùng `dfs_query_then_fetch` cho truy vấn cần xếp hạng chính xác.

### 7.2 Cùng truy vấn, F5 ra thứ tự khác

**Hiện tượng.** Người dùng tải lại trang, hai kết quả đổi chỗ cho nhau.

**Nguyên nhân.** Truy vấn được chia vòng tròn giữa các bản sao của shard. Thống kê giữa các bản sao lệch nhau vì doc đã xoá vẫn được đếm cho tới khi segment của chúng được merge, và mỗi bản sao merge theo lịch riêng. [M5] SRCH-01 đã đo điều này ở tầng Lucene: `docFreq` không giảm sau khi xoá.

**Giới hạn.** Không thể ép hai bản sao có cùng tập segment (trừ segment replication của OpenSearch, nơi replica chép đúng segment của primary; xem SRCH-02).

**Xử lý.** Truyền `preference` bằng ID người dùng hoặc ID phiên: cùng một người luôn tới cùng các bản sao, điểm ổn định và thứ tự của các kết quả đồng điểm cũng nhất quán hơn. [M5] Thêm một tiêu chí sort phụ xác định (ví dụ theo ID) để phá thế đồng điểm.

### 7.3 Mapping explosion từ khoá động

**Hiện tượng.** Index log ứng dụng đột nhiên từ chối ghi với thông báo vượt giới hạn tổng số field; master bận, tác vụ `put-mapping` xếp hàng.

**Nguyên nhân.** Một service ghi `{"attributes": {"<userId>": ...}}` hoặc đưa header HTTP tuỳ ý vào JSON. Mỗi khoá mới là một (hoặc nhiều) field mới và một lần cập nhật cluster state. [M10]

**Phát hiện.** Tìm lỗi "Limit of total fields" trong log; gọi field capabilities API với `fields=*`; đếm `"type"` trong output của get-mapping. [M10]

**Xử lý.** Đổi hình dạng dữ liệu: `{"attributes": [{"key": "...", "value": "..."}]}`, hoặc khai báo `attributes` kiểu `flattened`. Đặt `dynamic: strict` (hoặc `false`) ở gốc cho index nghiệp vụ, chỉ mở `dynamic: true` ở nhánh thật sự cần. Đừng "chữa" bằng nâng giới hạn. [M10]

### 7.4 Dynamic mapping đoán sai, và doc đầu tiên thắng

**Hiện tượng.** Một phần doc bị từ chối với lỗi phân tích kiểu; hoặc field mã bưu chính thành `long` và mất số 0 đầu khi aggregation.

**Nguyên nhân.** Kiểu được chốt theo giá trị đầu tiên gặp. [M2] Chuỗi trông như ngày thành `date` vì kiểm tra ngày bật mặc định; từ đó mọi chuỗi không phải ngày ở field ấy bị từ chối.

**Xử lý.** Khai báo mapping tường minh cho mọi field nghiệp vụ; dùng index template để index mới sinh ra đã đúng; tắt `date_detection` nếu dữ liệu có chuỗi giống ngày [M2]; định danh luôn là `keyword`. [M9] Nếu đã sai: reindex.

### 7.5 "Cùng một phần tử" bị khớp chéo

**Hiện tượng.** Lọc đơn hàng "có item màu xanh **và** là SKU A" trả về cả đơn có SKU A màu đỏ và SKU B màu xanh.

**Nguyên nhân.** Mảng object bị dàn phẳng (mục 6.1). [M6]

**Xử lý.** `nested` nếu thật sự cần ngữ nghĩa theo phần tử. Trước khi chuyển, ước lượng: số doc Lucene = số doc cha + tổng số phần tử; mỗi lần sửa đơn là index lại cả khối. Phương án rẻ hơn khi điều kiện cố định: sinh sẵn một field ghép lúc index (`item_key: ["A|red", "B|blue"]`) kiểu keyword rồi lọc trên đó.

### 7.6 Tìm không dấu, tìm theo mã, tìm theo tiền tố: ba analyzer cho một field

**Hiện tượng.** Người dùng gõ `hop dong` không ra `hợp đồng`; gõ `HD_2026/001` ra hàng trăm kết quả không liên quan chứa `001`.

**Nguyên nhân.** Một analyzer không phục vụ được mọi kiểu tìm: `standard` giữ dấu và xé mã thành mảnh (mục 3.2).

**Xử lý.** Multi-field có chủ đích: `title` (standard, giữ dấu), `title.folded` (thêm asciifolding), `code` kiểu keyword có normalizer viết thường, và nếu cần gợi ý thì một sub-field edge n-gram chỉ dùng lúc index. Truy vấn kết hợp các sub-field với trọng số, sub-field chính xác được ưu tiên. Mỗi sub-field là một inverted index nữa: đo dung lượng trước khi thêm, và nhớ rằng chúng đếm vào giới hạn 1000. [M1]

---

## 8. Hiểu lầm thường gặp

> [!question]- "Elasticsearch không có schema?"
> Có, và cứng hơn bạn nghĩ: kiểu của field đã tồn tại không đổi được. Chỉ là schema có thể được **suy ra tự động** từ doc đầu tiên, điều thường gây hại hơn là giúp. [M2]

> [!question]- "`keyword` và `text` chỉ khác ở chỗ có phân tích hay không?"
> Chúng dựng các cấu trúc khác nhau: keyword có doc values, không norms, không vị trí; text ngược lại. Vì thế text không sort/aggregation được theo mặc định và keyword không phrase được. [M9]

> [!question]- "Điểm BM25 là độ liên quan tuyệt đối, so được giữa các truy vấn?"
> Điểm chỉ có nghĩa **tương đối trong một truy vấn trên một bối cảnh thống kê**. Nó đổi theo shard, theo lượng doc đã xoá, theo phiên bản (thừa số `k1 + 1`). [M5]

> [!question]- "Nhiều shard hơn không ảnh hưởng tới xếp hạng?"
> Có, khi dữ liệu ít hoặc phân bố lệch: mỗi shard tự tính idf. [M5]

> [!question]- "`nested` là cách chữa mapping explosion?"
> Không. Tài liệu ghi rõ dùng nested không giải quyết gốc vấn đề; thứ cần là `flattened` hoặc đổi hình dạng dữ liệu. [M10]

> [!question]- "Từ đồng nghĩa, bỏ dấu… cứ thêm vào analyzer, lúc nào sửa cũng được?"
> Thay đổi ở phía index-time đòi reindex vì term trong segment không tự đổi.

> [!question]- "`dynamic: false` làm mất dữ liệu?"
> Field lạ vẫn nằm trong `_source` và được trả về; nó chỉ không được index nên không tìm, không sort, không aggregation được. [M2]

---

## 9. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> Không cài được Elasticsearch/OpenSearch (máy chủ tải gói bị chặn). Lab 1–3 chạy trực tiếp trên **Lucene 10.5.0**, OpenJDK 21, ngày 2026-12-23: analyzer là các lớp của Lucene mà Elasticsearch gói lại; BM25 là `BM25Similarity` mặc định; "shard" là hai index Lucene độc lập; "nested" là `IndexWriter.addDocuments` ghi một khối con + cha, đúng cách Elasticsearch làm ◇. Lab 4 (REST) **chưa chạy**.

### Lab 1 — Analyzer (đã chạy)

Kết quả ở bảng mục 3.2. Trên cluster thật, lệnh tương ứng là `POST _analyze {"analyzer": "standard", "text": "..."}` (chưa chạy).

### Lab 2 — BM25 và hai shard (đã chạy)

Shard A gồm 5 tiêu đề: `hop dong vay`, `hop dong the chap nha dat o ha noi`, `giay to nha`, `bao cao thue`, `don xin nghi`. Truy vấn `title:hop`:

```
doc 'hop dong vay'                        score = 0.45060888
doc 'hop dong the chap nha dat o ha noi'  score = 0.2711628

0.45060888 = score(freq=1.0), computed as boost * idf * tf from:
  0.87546873 = idf, computed as log(1 + (N - n + 0.5) / (n + 0.5))   [n = 2, N = 5]
  0.5147059  = tf, computed as freq / (freq + k1 * (1 - b + b * dl / avgdl))
               [freq = 1.0, k1 = 1.2, b = 0.75, dl = 3.0, avgdl = 4.2]
```

Kiểm tay: `ln(1 + 3,5/2,5) = 0,8755`; `1 / (1 + 1,2 × (0,25 + 0,75 × 3/4,2)) = 0,5147`; tích = 0,4506. Khớp.

Shard B gồm `hop dong vay`, `hop dong mua ban`, `hop dong lao dong`, `hop dong thue nha`, `bien ban hop`. Cùng truy vấn:

```
'hop dong vay'      0.04244457
'bien ban hop'      0.04244457
'hop dong mua ban'  0.03783103   (và hai doc 4 token còn lại)
```

`idf = ln(1 + 0,5/5,5) = 0,0870`; doc `hop dong vay` giống hệt ở shard A nhưng điểm chỉ bằng một phần mười.

### Lab 3 — Object dàn phẳng và nested (đã chạy)

```
object (dàn phẳng): sku=A AND color=blue → 1 hit   (sai về nghiệp vụ)
nested (khối con + cha): sku=A AND color=blue → 0 hit ; sku=A AND color=red → 1 hit
maxDoc = 4  (1 doc phẳng + 2 doc con + 1 doc cha)
```

Lưu ý: ở lab này các truy vấn nested trả về **doc con**; Elasticsearch còn thêm bước nối từ con lên cha (block join) để trả doc cha, bước đó tôi không chạy.

### Lab 4 — Trên cluster thật (chưa chạy, kỳ vọng theo tài liệu)

```bash
PUT lab-map
{ "settings": { "number_of_shards": 2,
    "analysis": { "analyzer": { "vi_folded": { "tokenizer": "standard", "filter": ["lowercase", "asciifolding"] } } } },
  "mappings": { "dynamic": "strict",
    "properties": {
      "title": { "type": "text", "fields": { "folded": { "type": "text", "analyzer": "vi_folded" }, "raw": { "type": "keyword", "ignore_above": 256 } } },
      "code":  { "type": "keyword" },
      "items": { "type": "nested", "properties": { "sku": { "type": "keyword" }, "color": { "type": "keyword" } } } } } }

POST lab-map/_analyze { "field": "title.folded", "text": "Hợp đồng VAY vốn" }
POST lab-map/_doc { "title": "x", "unknown": 1 }            # kỳ vọng: bị từ chối vì dynamic = strict
GET  lab-map/_search?explain=true { "query": { "match": { "title": "hop" } } }
GET  lab-map/_search?search_type=dfs_query_then_fetch { "query": { "match": { "title": "hop" } } }
GET  lab-map/_field_caps?fields=*
```

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Field `status` được dynamic mapping tạo từ giá trị `"ACTIVE"`. Truy vấn `term: {status: "ACTIVE"}` trả 0 kết quả. Vì sao, và hai cách sửa?
> `status` là `text`; standard analyzer đã viết thường thành `active`. Sửa: truy vấn `term` trên `status.keyword`, hoặc tốt hơn là khai báo `status` kiểu `keyword` từ đầu.

> [!question]- Câu 2. Index có 1 shard, 1 triệu doc; term X xuất hiện ở 10 doc. Bạn xoá 400 nghìn doc không chứa X nhưng chưa merge. idf của X đổi thế nào ngay sau khi xoá? Sau merge?
> Ngay sau khi xoá: không đổi, vì N vẫn đếm doc đã xoá. Sau merge N giảm còn 600 nghìn nên idf giảm nhẹ. Điểm của các doc chứa X vì vậy đổi dù không ai sửa chúng.

> [!question]- Câu 3. Doc có 3 cấp object, lá là 40 chuỗi động. Tốn bao nhiêu trong giới hạn 1000?
> 3 object + 40 `text` + 40 `.keyword` = 83.

> [!question]- Câu 4. Vì sao `b = 0` hợp với field tiêu đề ngắn có độ dài gần như nhau, hoặc field mà độ dài không nói gì về độ liên quan?
> Chuẩn hoá độ dài khi đó chỉ thêm nhiễu: chênh 3 với 4 token đã đổi tf đáng kể (lab: 0,488 so với 0,435 trong shard B), trong khi về nghĩa chúng tương đương.

> [!question]- Câu 5. Đơn hàng có trung bình 50 item, mỗi ngày sửa trạng thái từng item vài lần. `nested` hay `join`?
> Nested buộc index lại 51 doc cho mỗi lần sửa một item. Nếu tần suất sửa cao, cân nhắc `join` (sửa riêng doc con, trả giá lúc truy vấn và phải routing) hoặc tách item thành index riêng có chép field cần lọc của đơn hàng.

> [!question]- Câu 6. `dfs_query_then_fetch` sửa được lệch điểm giữa shard. Nó có sửa được lệch điểm giữa primary và replica không?
> Không hoàn toàn: thống kê toàn cục vẫn được gom từ các bản sao được chọn cho lần truy vấn đó, và các bản sao mang lượng doc đã xoá khác nhau. Cần `preference` để cố định bản sao.

---

## 11. Checklist thực hành

- [ ] Mọi index nghiệp vụ có mapping tường minh; `dynamic` là `strict` hoặc `false` ở gốc.
- [ ] Định danh, mã, trạng thái là `keyword`; có `ignore_above` hợp lý.
- [ ] Mỗi field `text` có analyzer được chọn có chủ đích; đã chạy `_analyze` với dữ liệu thật (tiếng Việt có dấu, mã có ký tự đặc biệt).
- [ ] Biết số field hiện tại của các index lớn so với giới hạn; không có khoá động làm tên field.
- [ ] Index nhỏ dùng 1 shard; truy vấn cần xếp hạng ổn định có `preference` và sort phụ.
- [ ] Không có ngưỡng `min_score` cứng phụ thuộc giá trị điểm tuyệt đối.
- [ ] Mỗi chỗ dùng `nested` đã ước lượng số doc Lucene và chi phí sửa; mỗi chỗ dùng `join` đã có quy ước routing.
- [ ] Có quy trình reindex + alias để đổi mapping/analyzer.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Các giới hạn mapping và mặc định (1000, 20, 100, 10000); cái gì được đếm vào tổng số field; `ignore_dynamic_beyond_limit` | M1 |
| Bảng suy kiểu của dynamic mapping; date detection bật, numeric detection tắt; bốn giá trị của `dynamic` | M2 |
| BM25 là mặc định; `k1` 1.2, `b` 0.75, `discount_overlaps`; similarity theo field; đổi mặc định phải đóng/mở index; các similarity khác | M3 |
| Công thức idf; `avgdl = sumTotalTermFreq / docCount`; mặc định của `BM25Similarity` | M4 |
| Công thức tf không có `(k1 + 1)`; các giá trị số của ví dụ | Output `explain` của Lucene 10.5.0 trong lab |
| Thống kê theo shard; doc đã xoá vẫn được đếm; chia vòng tròn giữa bản sao; `preference`; một shard cho dữ liệu nhỏ; `dfs_query_then_fetch` và chi phí | M5 |
| Dàn phẳng mảng object và ví dụ khớp chéo; nested là doc ẩn; `include_in_parent/root`; giới hạn; nested đắt; gợi ý `flattened` | M6 |
| Join: một field mỗi index, cùng shard và routing, một cha; chi phí và global ordinals; khuyên phi chuẩn hoá | M7 |
| Ba khối của analyzer, số lượng và thứ tự; token filter không đổi vị trí/offset | M8 |
| keyword: công dụng, `ignore_above` (32766 byte, 8191, 256), normalizer, doc_values/norms/index_options, định danh số nên là keyword; constant_keyword, wildcard | M9 |
| Mapping explosion: định nghĩa, triệu chứng, phòng, chẩn đoán, chữa; nested không giải quyết gốc | M10 |
| text không có doc values theo mặc định | Nguồn E4 của SRCH-01 |
| Kết quả Lab 1–3 | Tôi chạy trực tiếp trên Lucene 10.5.0 ngày 2026-12-23 |
| ◇ Các mục đánh dấu ◇ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **M1** — Elasticsearch docs, *Mapping limit settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/mapping-limit
- **M2** — Elasticsearch docs, *Dynamic field mapping*: https://www.elastic.co/docs/manage-data/data-store/mapping/dynamic-field-mapping
- **M3** — Elasticsearch docs, *Similarity settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/similarity
- **M4** — Lucene 10.5.0, `BM25Similarity`: https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/search/similarities/BM25Similarity.html
- **M5** — Elasticsearch docs, *Getting consistent scoring*: https://www.elastic.co/docs/solutions/search/full-text/search-relevance/consistent-scoring
- **M6** — Elasticsearch docs, *Nested field type*: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/nested
- **M7** — Elasticsearch docs, *Join field type*: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/parent-join
- **M8** — Elasticsearch docs, *Anatomy of an analyzer*: https://www.elastic.co/docs/manage-data/data-store/text-analysis/anatomy-of-an-analyzer
- **M9** — Elasticsearch docs, *Keyword type family*: https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/keyword
- **M10** — Elasticsearch docs, *Mapping explosion*: https://www.elastic.co/docs/troubleshoot/elasticsearch/mapping-explosion
- Nền lý thuyết: Robertson & Zaragoza, *The Probabilistic Relevance Framework: BM25 and Beyond*, 2009 (trích theo tên; tôi không mở trong đợt này).

> Lưu ý trung thực: (1) Lab chạy trên **Lucene trần**; không lệnh REST nào được chạy, kể cả `_analyze` và `explain` của Elasticsearch. (2) Các điểm ◇ chưa đối chiếu: kiểu field đã tồn tại không đổi được; số và ngày dùng cây points; `match` mặc định dùng toán tử OR; hành vi khi gửi số thực vào field `long`; norms một byte làm tròn độ dài; nested dùng block join với doc cha đứng cuối khối và Elasticsearch ghi khối bằng đúng cơ chế `addDocuments`. (3) Trang M6 ghi `nested_fields.limit` mặc định **100**; nhiều tài liệu cũ ghi 50. Trang đó còn có một thiết lập khác (`index.mapping.nested_parents.limit`) mặc định 50. Tôi dùng con số của trang hiện hành. (4) Phần tiếng Việt (tách âm tiết, bỏ dấu) dựa trên kết quả lab với analyzer chuẩn; tôi không khảo sát plugin tách từ tiếng Việt nào. (5) Nhận xét "bỏ `(k1+1)` không đổi thứ tự" là lập luận toán học của tôi (hằng số nhân), không trích từ tài liệu. (6) Không mặc định nào của OpenSearch được đối chiếu riêng trong bài.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|SRCH-02 Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|SRCH-04 Thực thi truy vấn và aggregation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|SRCH-04 Thực thi truy vấn và aggregation]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
