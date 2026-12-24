---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, graph, property-graph, rdf, cypher, gql, sparql, traversal, recursive-join, learning]
aliases: [Graph data model, Property graph vs RDF, Cypher GQL SPARQL, Traversal vs join, Mô hình đồ thị]
---

# GR-01 — Mô hình và truy vấn đồ thị: property graph, RDF, và vì sao join sâu thì đắt

> **Bài này dành cho ai?** Bạn vững SQL và PostgreSQL, từng viết `WITH RECURSIVE`, từng nghe "graph database nhanh hơn vì không cần join" nhưng chưa thấy ai chứng minh câu đó bằng phép tính. Bài này dựng mô hình dữ liệu, ba ngôn ngữ truy vấn, và phân tích chi phí của một bước nhảy tới mức đếm trang.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Graph (xem vị trí của họ này trong [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài mở đầu của track GR.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Property graph và RDF khác nhau ở đơn vị dữ liệu nhỏ nhất nào, và hệ quả khi cần gắn thuộc tính lên một cạnh?
> 2. GQL, Cypher, SQL/PGQ và SPARQL quan hệ với nhau thế nào về mặt chuẩn hoá?
> 3. Chi phí một bước nhảy trong relational là bao nhiêu, trong native graph là bao nhiêu, và phần nào **không** hệ nào tránh được?
> 4. Vì sao cùng một pattern, Cypher, SPARQL và SQL có thể trả về số kết quả khác nhau?
> 5. Vì sao `-[*]->` không giới hạn vẫn kết thúc trong Cypher, và vì sao kết thúc không có nghĩa là nhanh?
> 6. Truy vấn nào là "graph-local", truy vấn nào là "graph-global", và vì sao chúng cần hai bộ máy thực thi khác nhau?

> [!summary] TL;DR (7 dòng)
> 1. **Property graph**: node và relationship là phần tử có định danh, cả hai mang thuộc tính. **RDF**: mọi thứ là triple (subject, predicate, object), tập triple là tập hợp.
> 2. **GQL** là chuẩn ISO/IEC 39075:2024 cho property graph; **SQL/PGQ** (ISO/IEC 9075-16:2023) đưa cùng kiểu pattern vào `FROM` của SQL; **Cypher** là ngôn ngữ gốc mà GQL kế thừa phần lớn cú pháp; **SPARQL** là chuẩn W3C cho RDF.
> 3. Một hop trong relational ≈ **một lần dò B-tree** (`log_f E` trang) + đọc `d` entry. Trong native graph ≈ đọc `d` phần tử của danh sách kề. Chênh nhau một **hằng số**, không phải bậc độ phức tạp.
> 4. Thứ làm truy vấn sâu chậm ở **mọi** hệ là số đường đi `d^k`. Đo thật trên PostgreSQL: mỗi tầng sâu thêm chậm thêm 7–10 lần, đúng bằng hệ số nhánh.
> 5. "Số đường đi" và "số node tới được" là hai câu hỏi khác nhau. Câu sau có lời giải tuyến tính (BFS có đánh dấu), câu trước thì không.
> 6. Ngữ nghĩa khớp pattern khác nhau giữa các ngôn ngữ: Cypher mặc định không đi lại một relationship; SPARQL không đếm số cách nối với `*`/`+`; SQL join không có ràng buộc nào.
> 7. Ba lớp truy vấn: **khớp pattern** (cục bộ), **đường đi** (reachability, shortest), **thuật toán toàn đồ thị** (PageRank, community). Lớp ba thường chạy trên một bản chiếu trong RAM chứ không trên kho giao dịch.

---

## 0. Ẩn dụ: danh bạ và sợi chỉ

Hình dung một thành phố mà quan hệ quen biết được ghi theo hai cách.

| Cách ghi | Tìm "bạn của An" | Tương ứng |
|---|---|---|
| **Một cuốn danh bạ chung** của cả thành phố, sắp theo tên người. Mỗi dòng: "An quen Bình". | Mở danh bạ, lật tới vần A (càng dày càng lật nhiều), đọc các dòng của An. Muốn biết bạn của Bình lại lật lần nữa. | Bảng cạnh + B-tree index. Mỗi hop là một lần tra index toàn cục. |
| **Sợi chỉ buộc từ nhà này sang nhà kia.** | Đứng ở nhà An, lần theo từng sợi. Không cần biết thành phố có bao nhiêu nhà. | Native graph storage: mỗi node giữ sẵn lối tới các quan hệ của nó. |

Cả hai cách đều có chung một giới hạn: nếu mỗi người quen 10 người thì "bạn của bạn của bạn… sáu tầng" là một triệu lượt lần chỉ hoặc một triệu lượt lật danh bạ. Sợi chỉ chỉ làm **mỗi lượt** rẻ hơn.

---

## 1. Hai mô hình dữ liệu

![[Database-Mastery/assets/dbm-gr-01-property-graph-vs-rdf.svg]]

### 1.1 Property graph

Một property graph gồm bốn loại thành phần:

- **Node** có định danh, mang một tập **label** (`:Person`, `:Customer`) và một map **thuộc tính**.
- **Relationship** (cạnh) có định danh riêng, có **hướng**, đúng **một type** (`:WORKS_AT`), đúng hai đầu mút, và cũng mang thuộc tính.
- Vì relationship có định danh riêng, hai node có thể nối bằng nhiều relationship cùng type: đây là **multigraph có hướng, có nhãn, có thuộc tính**.
- Không bắt buộc schema: hai node cùng label có thể có bộ thuộc tính khác nhau. Ràng buộc (unique, existence, kiểu) là phần thêm của từng sản phẩm.

Điểm mạnh nằm ở chỗ **cạnh là công dân hạng nhất**: "An làm ở Acme *từ 2021 với vai trò dev*" là một relationship với hai thuộc tính, không cần bảng trung gian.

### 1.2 RDF

RDF đi theo hướng ngược lại: không có bản ghi, chỉ có **phát biểu**. Theo bản RDF 1.2 Concepts (đang ở trạng thái Candidate Recommendation Draft, ngày 16/11/2026) [G6]:

- Một **triple** gồm *subject* (IRI hoặc blank node), *predicate* (IRI), *object* (IRI, blank node, literal, hoặc từ 1.2 là một **triple term**).
- **IRI** là định danh toàn cục; hai nguồn dữ liệu dùng cùng IRI thì tự động nói về cùng một thứ. Đây là lý do RDF hợp với tích hợp dữ liệu liên tổ chức.
- **RDF dataset** gồm một default graph và không hoặc nhiều **named graph** (cặp tên–đồ thị). Thêm vị trí "graph" vào triple cho ra *quad*.
- Một RDF graph là **tập** triple: phát biểu lại cùng một triple không tạo ra phần tử mới.

Hệ quả trực tiếp: RDF không có chỗ để đặt thuộc tính **lên một cạnh**, vì cạnh chỉ là một triple không có định danh. Ba cách vòng qua:

| Cách | Ý tưởng | Giá phải trả |
|---|---|---|
| Node trung gian (n-ary relation) | Tạo node `:employment1`, nối tới `:an`, `:acme`, và mang `:since` | Một cạnh thành ba triple; pattern dài hơn |
| Named graph | Đặt triple vào một graph riêng rồi phát biểu về graph đó | Dùng mất chiều "graph" cho mục đích khác |
| Triple term (RDF 1.2) | Một triple xuất hiện ở vị trí **object** của triple khác [G6] | Cần hệ thống hỗ trợ mức "full conformance" [G6] |

> [!note] Cú pháp trong hình
> Dòng `_:r rdf:reifies <<( … )>>` trong hình minh hoạ ý tưởng triple term. ◇ Cú pháp Turtle 1.2 cụ thể và thuộc tính `rdf:reifies` là kiến thức nền, tôi chưa mở tài liệu Turtle 1.2 để đối chiếu trong đợt này; phần đã đối chiếu là định nghĩa triple term và việc nó chỉ được đứng ở vị trí object. [G6]

### 1.3 Chọn mô hình nào

| Tiêu chí | Property graph | RDF |
|---|---|---|
| Thuộc tính trên cạnh | Tự nhiên | Phải reify |
| Hai cạnh song song cùng loại | Có (mỗi cạnh một định danh) | Không (tập hợp) |
| Định danh toàn cục, gộp nhiều nguồn | Tự lo | Có sẵn nhờ IRI |
| Suy diễn theo ontology (RDFS/OWL) | Ngoài mô hình | Thiết kế cho việc này |
| Ngôn ngữ chuẩn | GQL (ISO), SQL/PGQ (ISO) | SPARQL (W3C) |
| Bài toán điển hình | Traversal nghiệp vụ, gợi ý, phát hiện gian lận, phân quyền | Knowledge graph, dữ liệu liên kết, danh mục thuật ngữ |

Phần còn lại của track GR tập trung vào property graph vì đó là mô hình mà một backend engineer gặp nhiều nhất.

---

## 2. Ba ngôn ngữ và bản đồ chuẩn hoá

### 2.1 Cùng một câu hỏi

"Tên những người cách An đúng hai bước quen biết":

```cypher
// Cypher / GQL
MATCH (a:Person {name: 'An'})-[:KNOWS]->()-[:KNOWS]->(c:Person)
RETURN DISTINCT c.name
```

```sparql
# SPARQL 1.1: dấu / là phép nối tiếp trong property path
SELECT DISTINCT ?name WHERE {
  ?a :name "An" .
  ?a :knows/:knows ?c .
  ?c :name ?name .
}
```

```sql
-- SQL thuần
SELECT DISTINCT c.name
FROM person a
JOIN knows k1 ON k1.src = a.id
JOIN knows k2 ON k2.src = k1.dst
JOIN person c ON c.id = k2.dst
WHERE a.name = 'An';

-- SQL/PGQ (SQL:2023), có trong PostgreSQL 19
SELECT DISTINCT name FROM GRAPH_TABLE (social
  MATCH (a IS person WHERE a.name = 'An')-[IS knows]->()-[IS knows]->(c IS person)
  COLUMNS (c.name AS name));
```

Ba ngôn ngữ đầu là **khai báo pattern**: bạn vẽ hình dạng cần tìm, bộ tối ưu chọn điểm bắt đầu và thứ tự mở rộng. Cú pháp `()-[]->()` của Cypher gọi là "ASCII art" vì nó vẽ lại chính pattern.

### 2.2 Ai là chuẩn của ai

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **GQL**: ISO/IEC 39075:2024, *Information technology — Database languages — GQL*, ấn bản 1, công bố 12/04/2024, 610 trang, do ISO/IEC JTC 1/SC 32 quản lý; trang ISO hiện ghi giai đoạn 90.92 (sẽ được soát xét). [G1]
> - **SQL/PGQ**: phần 16 của chuẩn SQL (ISO/IEC 9075-16:2023). PostgreSQL 19 (phát hành 19/11/2026) có `CREATE PROPERTY GRAPH` và `GRAPH_TABLE`. [G11][G12]
> - **Cypher**: từ Neo4j 2025.06 tách thành **Cypher 5** (đóng băng, chỉ nhận sửa lỗi và cải thiện hiệu năng) và **Cypher 25** (nhận mọi tính năng mới); file `neo4j.conf` phát hành kèm đặt Cypher 25 làm mặc định từ bản 2026.02. [G7] Quantified path pattern có từ Neo4j 5.9. [G2]
> - **SPARQL 1.1 Query Language**: W3C Recommendation ngày 21/03/2013. [G5] Họ RDF 1.2 đang trên đường chuẩn hoá. [G6]

Quan hệ giữa chúng:

- GQL và SQL/PGQ dùng chung một ngôn ngữ con để **khớp pattern đồ thị**; khác nhau ở vỏ ngoài: GQL là ngôn ngữ độc lập trả về đồ thị hoặc bảng, SQL/PGQ nhúng pattern vào `FROM` và luôn trả về bảng. ◇ Nhận định này theo bài báo của Deutsch và cộng sự, *Graph Pattern Matching in GQL and SQL/PGQ* (SIGMOD 2022); tôi trích theo tên, chưa mở lại trong đợt này.
- Cypher là nguồn cú pháp chính của GQL. Tài liệu Neo4j đánh dấu rõ cú pháp nào "không tuân GQL": ví dụ cú pháp độ dài biến đổi cũ và hàm `shortestPath()` vẫn chạy nhưng được thay bằng quantified path pattern và từ khoá `SHORTEST`. [G2][G3]
- SPARQL thuộc một thế giới chuẩn khác (W3C) và mô hình khác (RDF). Không có ánh xạ một-một giữa SPARQL và GQL.

---

## 3. Chi phí của một bước nhảy

Đây là phần cốt lõi của bài. Ký hiệu: `N` số node, `E` số cạnh, `d` bậc trung bình (`E/N`), `f` hệ số phân nhánh của B-tree (vài trăm), `k` độ sâu truy vấn.

![[Database-Mastery/assets/dbm-gr-01-join-vs-traversal.svg]]

### 3.1 Relational: một hop là một lần dò index

Bảng cạnh `knows(src, dst)` có index B-tree trên `(src, dst)`. Tìm láng giềng của node 42:

1. Đi từ root xuống lá: `h = ⌈log_f E⌉` trang. Với `E = 10^9` và `f ≈ 300`, `h ≈ 4`.
2. Quét các entry có `src = 42` trong lá: `d` entry, thường nằm trong một hai trang lá vì chúng liền nhau.
3. Nếu cần cột ngoài index, đọc thêm heap: tới `d` trang rải rác.

Chi phí một hop ≈ `h + d` lần chạm trang (cộng heap nếu có). Nó **phụ thuộc E**, nhưng qua logarit với cơ số vài trăm, nên trong thực tế là một hằng số cỡ 3–5, và các tầng trên của cây gần như luôn nằm trong buffer cache.

### 3.2 Native graph: một hop là đọc danh sách kề

Trong kho lưu native, bản ghi node chứa sẵn **vị trí vật lý** của danh sách quan hệ của nó, và mỗi quan hệ chứa sẵn vị trí của node đầu kia. Không có bước "tìm": chỉ có "đi theo". Chi phí một hop ≈ `d`, **không phụ thuộc E hay N**. Tính chất này gọi là *index-free adjacency*.

Hai điều hay bị quên:

- Vẫn cần index để tìm **node xuất phát** (`name = 'An'`). Index-free chỉ áp dụng từ hop thứ nhất trở đi.
- "Đi theo con trỏ" là truy cập ngẫu nhiên. Nếu dữ liệu không nằm trong RAM, mỗi con trỏ có thể là một lần đọc đĩa. Lợi thế `O(d)` chỉ thành hiện thực khi phần đồ thị đang đi qua nằm trong cache.

### 3.3 Cộng lại theo độ sâu

Từ một node, đi sâu `k` tầng, giả sử bậc đều `d`:

| | Số lần dò / số danh sách kề phải đọc | Tổng chi phí |
|---|---|---|
| Relational, nested loop qua index | `1 + d + d² + … + d^(k-1)` | `≈ d^(k-1) · (h + d)` |
| Relational, hash join (khi frontier lớn) | mỗi tầng quét cả bảng cạnh | `≈ k · E + d^k` |
| Native graph | `1 + d + d² + … + d^(k-1)` | `≈ d^k` |

Tỷ số giữa hai dòng đầu và dòng cuối là `(h + d)/d`: **một hằng số**. Cả ba đều có `d^k`. Vậy câu "join đệ quy đắt dần theo độ sâu" đúng, nhưng lý do chính xác là:

1. **Số hàng trung gian tăng theo cấp số nhân** `d^k`, và đây là tính chất của câu hỏi (liệt kê đường đi), không phải của engine.
2. **Hằng số mỗi hop** của relational lớn hơn: dò B-tree, kiểm tra visibility của tuple, có thể đọc heap.
3. **Bộ tối ưu mất phương hướng dần**: ước lượng số hàng sau mỗi join là tích của các ước lượng trước đó, sai số nhân lên theo `k`. ◇ Đây là hành vi chung của optimizer dựa trên thống kê từng cột; tôi không đối chiếu tài liệu riêng cho điểm này.
4. **Khi độ sâu không biết trước**, phải dùng `WITH RECURSIVE`: mỗi vòng lặp ghi kết quả vào một working table tạm rồi join lại với bảng cạnh [G8], thêm chi phí vật chất hoá mà một traversal trong RAM không có.

### 3.4 Đo thật: mỗi tầng một bậc độ lớn

![[Database-Mastery/assets/dbm-gr-01-duong-di-theo-do-sau.svg]]

Tôi dựng đồ thị ngẫu nhiên 100 000 node, mỗi node 10 cạnh ra (1 000 000 cạnh) trên PostgreSQL 16.16 và chạy chuỗi `k` self-join từ một node (mã ở mục 6):

| Độ sâu k | Số đường đi (hàng join sinh ra) | Node phân biệt ở cuối | Thời gian |
|---|---|---|---|
| 1 | 10 | 10 | 0,7 ms |
| 2 | 100 | 100 | 0,7 ms |
| 3 | 1 000 | 996 | 5–9 ms |
| 4 | 10 000 | 9 475 | 71 ms |
| 5 | 100 000 | 61 177 | 520 ms |
| 6 | 1 000 000 | 99 779 | 3 040 ms |

Ba quan sát:

- **Thời gian bám theo số đường đi**, không theo số node: từ tầng 3 trở đi mỗi tầng chậm thêm 6–10 lần, đúng bằng `d`.
- **Số node phân biệt bão hoà**: tới tầng 6 gần như cả đồ thị (99 779 / 100 000) đã xuất hiện, nhưng engine vẫn phải sinh một triệu hàng rồi mới `DISTINCT`.
- **Planner đổi chiến thuật**: ở `k = 4`, kế hoạch là bốn nested loop lồng nhau, mỗi lần dò `knows_src` chạm khoảng 13 buffer (14 476 buffer cho 1 111 lần dò). Ở `k = 6`, tầng cuối chuyển thành *Hash Join* với *Parallel Seq Scan* trên toàn bảng cạnh, vì 100 000 lần dò index đã đắt hơn quét một lần.

Cùng câu hỏi "những node nào cách tối đa 6 bước" nhưng viết bằng BFS có khử trùng:

| Cách làm | Việc phải làm | Thời gian đo được |
|---|---|---|
| `WITH RECURSIVE … UNION` trên PostgreSQL 16.16 | ≈ 717 000 hàng join + khử trùng bằng hash | 4,8 s |
| BFS trên mảng kề trong RAM, viết bằng Python thuần (không phải graph database) | ≈ 650 000 lần xét cạnh | 0,22 s |

Hai cách có **cùng độ phức tạp tiệm cận** (tuyến tính theo số cạnh xét tới), chênh nhau hơn 20 lần về hằng số, dù một bên là C đã tối ưu còn bên kia là trình thông dịch. Đó là kích cỡ thật của lợi thế "traversal so với join": một đến hai bậc độ lớn về hằng số trên truy vấn sâu, và gần bằng không trên truy vấn một hai hop có index tốt.

> [!warning] Giới hạn của phép đo
> Đồ thị cho Python sinh bằng bộ sinh số ngẫu nhiên khác nên là một thể hiện khác cùng tham số (số node mới theo tầng 10, 100, 995, 9 337, 54 366, 35 041, cùng cỡ với PostgreSQL). Máy thử 2 vCPU, `shared_buffers` 128 MB, dữ liệu nằm trọn trong cache. Tôi **không** chạy được Neo4j trong sandbox, nên bài không có con số nào của Neo4j.

---

## 4. Ba lớp truy vấn đồ thị

| Lớp | Câu hỏi mẫu | Phạm vi chạm tới | Bộ máy phù hợp |
|---|---|---|---|
| **Khớp pattern** | "Khách nào mua hai sản phẩm cùng nhà cung cấp?" | Cục bộ quanh các node neo | Planner + traversal có index ở điểm xuất phát |
| **Đường đi** | "A có tới được B không? Đường ngắn nhất?" | Từ cục bộ tới rất rộng | BFS một hoặc hai chiều, có trạng thái đã thăm |
| **Thuật toán toàn đồ thị** | PageRank, thành phần liên thông, phát hiện cộng đồng | Toàn bộ node và cạnh, nhiều vòng lặp | Bản chiếu trong RAM, xử lý song song |

### 4.1 Khớp pattern

Về bản chất đây là bài toán tìm đồ thị con: gán mỗi biến trong pattern cho một phần tử của đồ thị sao cho label, hướng và điều kiện đều thoả. Engine chọn một hoặc vài **node neo** (anchor) có độ chọn lọc cao, tìm chúng bằng index, rồi mở rộng dần. Pattern có chu trình (tam giác) cần thêm bước kiểm tra hai nhánh gặp nhau.

### 4.2 Truy vấn đường đi

Cypher hiện có quantified path pattern: `((:Stop)-[:NEXT]->(:Stop)){1,3}`, và dạng rút gọn `-[:NEXT]->{1,10}` khi phần lặp chỉ là một relationship. Biến khai báo bên trong phần lặp trở thành **danh sách** (group variable). [G2] Từ khoá chọn đường [G3]:

- `SHORTEST k`: k đường ngắn nhất theo **số hop**; `ALL SHORTEST`: mọi đường đồng hạng ngắn nhất; `SHORTEST k GROUPS`: mọi đường thuộc k nhóm độ dài đầu tiên; `ANY`: chỉ cần một đường, dùng cho câu hỏi tới-được-hay-không.
- Khi có nhiều cặp (đầu, cuối), mỗi cặp là một phân hoạch riêng, chọn đường trong từng phân hoạch rồi hợp lại.
- Bộ lập kế hoạch dùng toán tử `StatefulShortestPath(All)` (BFS một chiều) theo mặc định, và `StatefulShortestPath(Into)` (BFS **hai chiều**) khi ước lượng mỗi đầu khớp tối đa một node.

BFS hai chiều đáng giá vì nó thay `d^k` bằng `2·d^(k/2)`: với `d = 10, k = 6` là 2 000 thay vì 1 000 000.

SPARQL có **property path** với các toán tử `/` (nối tiếp), `|` (hoặc), `^` (đảo chiều), `*`, `+`, `?` và `!` (phủ định tập predicate). [G5]

### 4.3 Thuật toán toàn đồ thị

PageRank hay Louvain đọc **mọi** cạnh nhiều lần. Kho giao dịch tối ưu cho truy cập cục bộ có khoá và log; quét toàn bộ nhiều vòng trên nó là dùng sai công cụ. Thư viện Graph Data Science của Neo4j vì thế nạp dữ liệu vào một **định dạng đồ thị riêng trong bộ nhớ** (graph catalog, tạo bằng *projection*, có thể lọc theo label và type) rồi chạy các cài đặt song song của thuật toán trên đó. [G9] Ngoài ra Neo4j có *parallel runtime* cho truy vấn Cypher chỉ-đọc dạng phân tích trên phần lớn đồ thị; tài liệu nói rõ nó không giúp gì cho truy vấn dưới khoảng nửa giây và có thể chậm hơn với truy vấn cục bộ ngắn. [G10]

---

## 5. Những vấn đề hóc búa

### 5.1 Hỏi "đường đi" khi thật ra cần "node"

**Hiện tượng.** Truy vấn `MATCH (a)-[:KNOWS*1..6]->(b) RETURN DISTINCT b` hoặc sáu self-join có `DISTINCT` chạy hàng giây trên đồ thị chỉ trăm nghìn node.

**Nguyên nhân.** Pattern độ dài biến đổi có ngữ nghĩa **liệt kê đường đi**: mỗi đường khác nhau là một kết quả. Số đường là `d^k`; `DISTINCT` chỉ chạy **sau** khi mọi đường đã được sinh ra. Bảng ở 3.4 cho thấy khoảng cách: 1 000 000 đường nhưng chỉ 99 779 node.

**Hệ thống xử lý tới đâu.** Tài liệu Cypher tự cảnh báo: quantified path pattern có thể khớp một số lượng đường rất lớn, và khi đồ thị lớn lên thì thời gian chạy tăng theo hàm mũ; biện pháp gợi ý là đặt cận trên hữu hạn, thêm label, hướng và điều kiện nội tuyến để tỉa sớm. [G2] Các planner có thể nhận ra một số dạng `DISTINCT` cuối đường và đổi sang mở rộng có khử trùng. ◇ Tôi không đối chiếu được danh sách chính xác các dạng mà planner của Neo4j tối ưu.

**Phát hiện.** Trong `EXPLAIN ANALYZE` (PostgreSQL) hoặc `PROFILE` (Cypher): số hàng qua các toán tử mở rộng tăng theo cấp số nhân trong khi số hàng sau `DISTINCT` nhỏ hơn nhiều.

**Xử lý.** Đổi câu hỏi sang dạng tới-được: BFS có tập đã thăm. Trong SQL là `WITH RECURSIVE … UNION` chỉ mang cột `id`; trong Cypher là `ANY`/`SHORTEST 1` cho từng cặp, hoặc thủ tục traversal có khử trùng theo node. Luôn đặt cận trên cho độ sâu.

### 5.2 Cùng pattern, ba ngôn ngữ, ba con số

**Hiện tượng.** Chuyển một truy vấn từ Cypher sang SQL hoặc SPARQL, số dòng trả về khác đi.

**Nguyên nhân.** Ba ngữ nghĩa khớp khác nhau:

| Ngôn ngữ | Một phần tử đồ thị có được dùng lại trong một lần khớp? |
|---|---|
| SQL join | Tuỳ ý. Join không biết gì về "cùng một cạnh". |
| Cypher (mặc định) | Relationship **không** được đi lại trong một lần khớp; node thì được. [G4] |
| Cypher 25 | Thêm `REPEATABLE ELEMENTS` (cho phép đi lại relationship, từ 2025.06) và `ACYCLIC` (cấm lặp node, từ 2026.03). [G4] |
| SPARQL | Pattern cơ bản: biến khác nhau được phép nhận cùng giá trị. Với `*` và `+`: chỉ hỏi "có nối được không", **không đếm** số cách nối. [G5] |

Ví dụ với pattern vô hướng `(a)-[:KNOWS]-(b)-[:KNOWS]-(c)` trên đồ thị chỉ có một cạnh An–Bình: SQL join hai lần bảng cạnh (đã đối xứng hoá) trả về cả đường An–Bình–An đi lại đúng cạnh đó; Cypher thì không.

**Bằng chứng từ lab.** Khi chạy Apache AGE 1.5.0 (Cypher trên PostgreSQL 16), kế hoạch thực thi của pattern hai hop là ba hash join **kèm** một `Join Filter: _ag_enforce_edge_uniqueness(...)`: ràng buộc "không đi lại relationship" được cài thành một bộ lọc thêm trên các join.

**Xử lý.** Khi dịch truy vấn giữa các ngôn ngữ, viết rõ ràng buộc: thêm `k1.id <> k2.id` trong SQL, hoặc chọn match mode tường minh trong Cypher 25. Đừng so sánh `count(*)` giữa hai hệ khi chưa thống nhất ngữ nghĩa.

### 5.3 Chu trình: kết thúc không có nghĩa là nhanh

**Hiện tượng.** Pattern không cận trên `-[:KNOWS*]->` trên đồ thị có chu trình không treo vô hạn trong Cypher, nhưng cũng không trả về.

**Nguyên nhân.** Quy tắc không đi lại relationship [G4] khiến mỗi đường dài tối đa `E` cạnh, nên tập kết quả hữu hạn. Nhưng số đường đi không lặp cạnh (trail) trong đồ thị có chu trình vẫn tăng theo hàm mũ của kích thước đồ thị. Đếm đường đi đơn giữa hai đỉnh là bài toán `#P`-đầy-đủ. ◇ Kết quả kinh điển của Valiant (1979), trích theo tên.

**Các ngôn ngữ chọn gì.**
- SQL `WITH RECURSIVE` không có quy tắc nào: `UNION ALL` trên đồ thị có chu trình lặp vô hạn, phải tự chặn bằng `UNION`, mảng đường đi, hoặc mệnh đề `CYCLE`. [G8] Chi tiết và lab ở bài GR-03 (dự kiến).
- SPARQL 1.1 chọn ngữ nghĩa **tồn tại** cho `*` và `+`: kết quả không mang số cách nối, và chu trình không gây kết quả vô hạn. [G5] Bản nháp trước đó dùng ngữ nghĩa đếm và bị chứng minh là không khả thi. ◇ Theo bài báo của Arenas, Conca, Pérez, *Counting Beyond a Yottabyte* (WWW 2012), trích theo tên.

**Xử lý.** Luôn có cận trên; ưu tiên câu hỏi tồn tại (`ANY`, `EXISTS`) thay vì liệt kê; nếu thật sự cần liệt kê mọi đường thì giới hạn cả độ sâu lẫn `LIMIT`.

### 5.4 Bậc trung bình nói dối: supernode

**Hiện tượng.** Truy vấn hai hop thường mất vài mili-giây, thỉnh thoảng mất vài giây với cùng hình dạng.

**Nguyên nhân.** Công thức `d^k` giả định bậc đều. Đồ thị thật có phân phối bậc lệch nặng: đa số node có vài cạnh, một số ít có hàng triệu (tài khoản người nổi tiếng, sản phẩm bán chạy, node "quốc gia"). Chi phí một hop là bậc của **chính node đó**. Đi qua một supernode là quét cả triệu cạnh dù chỉ cần mười cạnh thuộc một type.

**Phát hiện.** Đo phân phối bậc, không đo trung bình:

```sql
SELECT src, count(*) AS deg FROM knows GROUP BY src ORDER BY deg DESC LIMIT 20;
```

**Xử lý ở tầng mô hình.** Tránh tạo node "danh mục" có bậc khổng lồ nếu chỉ dùng để lọc (đổi thành thuộc tính có index); tách type relationship theo ngữ nghĩa để engine chỉ đọc nhóm cần; bắt đầu traversal từ phía có bậc nhỏ. Cách kho lưu của Neo4j nhóm cạnh của node dày theo type và hướng được đào sâu ở bài GR-02 (dự kiến).

### 5.5 Đường ngắn nhất có điều kiện: lọc trước hay lọc sau

**Hiện tượng.** `MATCH p = SHORTEST 1 (a)-[:LINK]-+(b) WHERE all(r IN relationships(p) WHERE r.active)` trả về rỗng dù tồn tại đường toàn cạnh `active`.

**Nguyên nhân.** `WHERE` ở mức `MATCH` chạy **sau** khi đường ngắn nhất đã được chọn. Nếu đường ngắn nhất duy nhất có một cạnh không `active`, nó bị loại và không còn gì. [G3]

**Xử lý.** Đưa điều kiện vào **trong** pattern (nội tuyến trên relationship) hoặc bọc pattern và điều kiện trong ngoặc đơn để nó thành tiền-lọc. [G3]

**Giới hạn còn lại.** `SHORTEST` tính theo số hop. [G3] Đường ngắn nhất theo **trọng số** là bài toán khác (Dijkstra, A*), thuộc về thư viện thuật toán chứ không phải pattern matching; tài liệu cũng nhắc rằng tìm theo khoảng cách mà không tỉa thì phải liệt kê mọi đường trước. [G2]

### 5.6 Quan hệ nhiều ngôi không vừa một cạnh

**Hiện tượng.** "An mua sản phẩm P từ cửa hàng S vào ngày D bằng voucher V" không biểu diễn được bằng một relationship: cạnh chỉ có hai đầu.

**Nguyên nhân.** Cả property graph lẫn RDF đều là đồ thị **nhị phân**. Thuộc tính trên cạnh của property graph chỉ giữ được giá trị vô hướng, không trỏ tới node khác.

**Xử lý.** Biến sự kiện thành **node** (`:Purchase`) nối tới các bên tham gia. Đây đúng là bảng trung gian của relational, và đúng là "n-ary relation" của RDF. Hệ quả: mỗi lần đi qua quan hệ đó tốn hai hop thay vì một, và node sự kiện dễ đẩy các node danh mục thành supernode (5.4).

---

## 6. Lab tự chạy

> [!info] Đã chạy thật
> Ngày 2026-12-23, PostgreSQL 16.16 (Ubuntu 24.04), cấu hình mặc định (`shared_buffers` 128 MB, `work_mem` 4 MB), máy 2 vCPU. Các con số ở mục 3.4 lấy từ lab này. Thời gian dao động giữa các lần chạy (tầng 3 lúc 5 ms lúc 9 ms).

```sql
CREATE TABLE person(id int PRIMARY KEY, name text);
CREATE TABLE knows(src int NOT NULL, dst int NOT NULL);
SELECT setseed(0.42);
INSERT INTO person SELECT g, 'p'||g FROM generate_series(1,100000) g;
INSERT INTO knows SELECT g, 1+floor(random()*100000)::int
FROM generate_series(1,100000) g, generate_series(1,10);
CREATE INDEX knows_src ON knows(src, dst);
ANALYZE;
\timing on

-- k = 3: đếm đường đi và node phân biệt. Thêm/bớt join để đổi k.
SELECT count(*) AS paths, count(DISTINCT k3.dst) AS nodes
FROM knows k1 JOIN knows k2 ON k2.src = k1.dst
              JOIN knows k3 ON k3.src = k2.dst
WHERE k1.src = 1;

-- Xem planner đổi từ nested loop sang hash join ở tầng sâu
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF)
SELECT count(*) FROM knows k1 JOIN knows k2 ON k2.src=k1.dst JOIN knows k3 ON k3.src=k2.dst
  JOIN knows k4 ON k4.src=k3.dst JOIN knows k5 ON k5.src=k4.dst JOIN knows k6 ON k6.src=k5.dst
WHERE k1.src = 1;

-- BFS có khử trùng tới độ sâu 6: đếm node theo tầng
WITH RECURSIVE r(id, depth) AS (
  SELECT 1, 0
  UNION
  SELECT k.dst, r.depth + 1 FROM r JOIN knows k ON k.src = r.id WHERE r.depth < 6
) SELECT depth, count(*) FROM r GROUP BY depth ORDER BY depth;
```

Kết quả tôi quan sát: bảng ở 3.4; BFS cho 1, 10, 100, 996, 9 475, 61 177, 99 779 node ở tầng 0 đến 6, mất 4,8 s. Truy vấn tới-được không giới hạn độ sâu (`UNION` chỉ trên `id`) trả 99 997 node trong 3,8–6,2 s.

**Phần chưa chạy.** Truy vấn Cypher tương đương dưới đây tôi **chưa chạy** (sandbox không tải được Neo4j); nó chỉ để bạn so sánh trên máy mình bằng `PROFILE`:

```cypher
MATCH (a:Person {id: 1})-[:KNOWS]->{1,6}(b)
RETURN count(*) AS paths, count(DISTINCT b) AS nodes
```

Kỳ vọng theo tài liệu: `paths` có thể nhỏ hơn 1 111 110 một chút vì Cypher loại các đường đi lại cùng một relationship, trong khi SQL join thì không (mục 5.2).

---

## 7. Hiểu lầm thường gặp

> [!question]- "Graph database nhanh vì không có join?"
> Traversal chính là join, chỉ khác cách tìm hàng khớp: theo vị trí vật lý thay vì dò index. Lợi thế là hằng số mỗi hop, rõ nhất ở truy vấn sâu và khi dữ liệu nằm trong RAM. Truy vấn một hai hop có index tốt trên relational không thua đáng kể.

> [!question]- "Index-free adjacency nghĩa là graph database không cần index?"
> Không. Index vẫn cần để tìm node xuất phát theo thuộc tính. "Index-free" chỉ nói về việc đi từ node sang láng giềng.

> [!question]- "Traversal không phụ thuộc kích thước đồ thị nên luôn nhanh?"
> Một hop không phụ thuộc `E`, nhưng phụ thuộc bậc của node đang đứng và số hop còn nhân với nhau. Đi sâu 6 tầng với bậc 10 vẫn là một triệu lần chạm cạnh ở mọi engine.

> [!question]- "GQL là tên mới của Cypher?"
> Không. GQL là chuẩn ISO độc lập [G1]; Cypher là ngôn ngữ của Neo4j, đang hội tụ dần về GQL và vẫn giữ một số cú pháp riêng được ghi rõ là không tuân GQL. [G2][G3]

> [!question]- "RDF với property graph chỉ khác cú pháp?"
> Khác ở mô hình: RDF là tập triple không có định danh cho cạnh, nên thuộc tính trên cạnh và cạnh song song đòi hỏi kỹ thuật riêng (mục 1.2).

> [!question]- "`SHORTEST` trả về đường rẻ nhất?"
> Nó trả về đường ít hop nhất. [G3] Trọng số cần thuật toán có trọng số.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng cạnh tăng từ 10 triệu lên 10 tỷ hàng. Chi phí một hop qua B-tree đổi thế nào? Qua native storage đổi thế nào?
> B-tree: chiều cao tăng khoảng một đến hai tầng (với `f ≈ 300`, từ 3 lên 4–5), tức thêm một hai lần chạm trang mỗi hop, nếu các tầng trên còn nằm trong cache. Native: không đổi về số bước, nhưng xác suất phần đồ thị cần đi nằm ngoài RAM tăng, và khi đó mỗi con trỏ là một lần đọc đĩa.

> [!question]- Câu 2. Vì sao ở lab, tầng 6 chạy 3 giây trong khi chỉ có 100 000 node?
> Vì truy vấn liệt kê 1 000 000 đường đi rồi mới đếm phân biệt. Thời gian tỷ lệ với số hàng trung gian, không với số node kết quả.

> [!question]- Câu 3. Trên đồ thị chỉ có một cạnh vô hướng A–B, pattern `(x)-[]-(y)-[]-(z)` trả về gì trong Cypher mặc định, và trong SQL join trên bảng cạnh đã đối xứng hoá?
> Cypher: không có kết quả, vì cần hai relationship khác nhau. SQL: hai hàng (A–B–A và B–A–B), vì join không cấm dùng lại cùng một cạnh.

> [!question]- Câu 4. Vì sao BFS hai chiều giảm chi phí tìm đường ngắn nhất, và khi nào Neo4j dùng nó?
> Hai BFS mỗi bên đi `k/2` tầng tốn `2·d^(k/2)` thay vì `d^k`. Planner dùng `StatefulShortestPath(Into)` khi ước lượng mỗi đầu mút khớp tối đa một node. [G3]

> [!question]- Câu 5. Cần gắn "độ tin cậy 0,8" lên phát biểu "An quen Bình" trong RDF. Nêu hai cách.
> (a) Tạo node trung gian đại diện cho quan hệ rồi gắn thuộc tính lên node đó; (b) dùng triple term của RDF 1.2: một triple khác có object là chính triple "An quen Bình". [G6] Cũng có thể dùng named graph.

> [!question]- Câu 6. Vì sao PageRank không nên chạy bằng truy vấn pattern trên kho giao dịch?
> Nó cần đọc mọi cạnh nhiều vòng. Kho giao dịch tối ưu cho truy cập cục bộ; thư viện thuật toán nạp đồ thị vào định dạng riêng trong RAM và chạy song song trên đó. [G9]

---

## 9. Checklist

- [ ] Với mỗi truy vấn đồ thị, viết ra được nó thuộc lớp nào: pattern, đường đi, hay toàn đồ thị.
- [ ] Mọi pattern độ dài biến đổi đều có cận trên.
- [ ] Đã tự hỏi "tôi cần đường đi hay cần node?" trước khi viết `DISTINCT` ở cuối.
- [ ] Đã đo phân phối bậc (top 20 node theo bậc), không chỉ bậc trung bình.
- [ ] Khi dịch truy vấn giữa Cypher, SQL, SPARQL: đã ghi rõ ngữ nghĩa dùng lại cạnh.
- [ ] Điều kiện trên đường ngắn nhất nằm trong pattern (tiền-lọc), không phải `WHERE` ngoài.
- [ ] Biết node xuất phát được tìm bằng index nào.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track GR: [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|GR-02]] về bên trong Neo4j; [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|GR-03]] về đồ thị trên PostgreSQL và đồ thị phân tán.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| GQL là ISO/IEC 39075:2024, ấn bản 1, công bố 12/04/2024, 610 trang, JTC 1/SC 32, giai đoạn 90.92 | G1 |
| Quantified path pattern và quantified relationship, group variable, có từ Neo4j 5.9; cú pháp cũ không tuân GQL; cảnh báo thời gian tăng theo hàm mũ và các cách tỉa | G2 |
| `SHORTEST k`, `ALL SHORTEST`, `SHORTEST k GROUPS`, `ANY`; tính theo hop; phân hoạch theo cặp đầu mút; tiền-lọc và hậu-lọc; `StatefulShortestPath(All)` và `(Into)` | G3 |
| Mặc định không đi lại relationship trong một lần khớp; `REPEATABLE ELEMENTS` từ 2025.06, `ACYCLIC` từ 2026.03, chỉ Cypher 25 | G4 |
| Toán tử property path của SPARQL 1.1; `*`/`+` không đếm số cách nối, chu trình không gây kết quả vô hạn; Recommendation 21/03/2013 | G5 |
| Định nghĩa triple, IRI, literal, triple term (chỉ ở vị trí object), RDF dataset, named graph; trạng thái CR Draft 16/11/2026 | G6 |
| Cypher 5 đóng băng từ 2025.06; Cypher 25 mặc định trong `neo4j.conf` phát hành kèm từ 2026.02 | G7 |
| Thuật toán đánh giá `WITH RECURSIVE` bằng working table; `UNION` khử trùng; mệnh đề `CYCLE` | G8 |
| GDS dùng định dạng đồ thị riêng trong bộ nhớ, nạp qua projection vào graph catalog, thuật toán song song | G9 |
| Parallel runtime: chỉ-đọc, cho truy vấn phân tích toàn đồ thị, không giúp truy vấn dưới khoảng 500 ms | G10 |
| SQL/PGQ là ISO/IEC 9075-16:2023; PostgreSQL 19 phát hành 19/11/2026, có `GRAPH_TABLE` | G11, G12 |
| Bảng đo theo độ sâu, kế hoạch thực thi, thời gian BFS; kế hoạch của Apache AGE có `_ag_enforce_edge_uniqueness` | Tôi chạy trực tiếp trên PostgreSQL 16.16 + AGE 1.5.0 và Python 3.13, ngày 2026-12-23 |
| ◇ GQL và SQL/PGQ dùng chung ngôn ngữ con khớp pattern | Deutsch và cộng sự, SIGMOD 2022, trích theo tên |
| ◇ Đếm đường đi đơn là `#P`-đầy-đủ; ngữ nghĩa đếm của bản nháp SPARQL 1.1 không khả thi | Valiant 1979; Arenas, Conca, Pérez, WWW 2012, trích theo tên |
| ◇ Cú pháp Turtle 1.2 của triple term; sai số ước lượng nhân theo số join; các dạng `DISTINCT` mà planner tự tối ưu | Kiến thức nền, **chưa đối chiếu trong đợt này** |

### Danh mục nguồn

- **G1** — ISO, *ISO/IEC 39075:2024 — GQL*: https://www.iso.org/standard/76120.html
- **G2** — Neo4j Cypher Manual, *Variable-length patterns*: https://neo4j.com/docs/cypher-manual/current/patterns/variable-length-patterns/
- **G3** — Neo4j Cypher Manual, *Shortest paths*: https://neo4j.com/docs/cypher-manual/current/patterns/shortest-paths/
- **G4** — Neo4j Cypher Manual, *Patterns* (trang tổng quan, phần match modes): https://neo4j.com/docs/cypher-manual/current/patterns/reference/
- **G5** — W3C, *SPARQL 1.1 Query Language* (mục 9 Property Paths): https://www.w3.org/TR/sparql11-query/
- **G6** — W3C, *RDF 1.2 Concepts and Abstract Data Model*: https://www.w3.org/TR/rdf12-concepts/
- **G7** — Neo4j Operations Manual, *Introduction*: https://neo4j.com/docs/operations-manual/current/introduction/
- **G8** — PostgreSQL docs, *WITH Queries (Common Table Expressions)*: https://www.postgresql.org/docs/current/queries-with.html
- **G9** — Neo4j Graph Data Science, *Introduction*: https://neo4j.com/docs/graph-data-science/current/introduction/
- **G10** — Neo4j Cypher Manual, *Runtime concepts*: https://neo4j.com/docs/cypher-manual/current/planning-and-tuning/runtimes/concepts/
- **G11** — PostgreSQL docs, *Property Graphs* và *Graph Queries*: https://www.postgresql.org/docs/19/ddl-property-graphs.html · https://www.postgresql.org/docs/19/queries-graph.html · danh sách phát hành: https://www.postgresql.org/docs/release/
- **G12** — Christophe Pettus, *SQL/PGQ in PostgreSQL 19* (blog, nguồn thứ cấp cho số hiệu chuẩn 9075-16:2023): https://thebuild.com/blog/sqlpgq-in-postgresql-19-graph-queries-without-the-graph-database/

> Lưu ý trung thực: (1) Tôi **không chạy được Neo4j** trong sandbox (không tải được bản cài), nên mọi điều về Cypher là theo tài liệu, và phép so sánh "traversal" dùng một BFS Python trên mảng kề làm đại diện, không phải một graph database. (2) Trang match modes riêng của Cypher Manual không đọc được bằng công cụ của tôi; thông tin về `REPEATABLE ELEMENTS` và `ACYCLIC` lấy từ trang tổng quan Patterns [G4], chưa có chi tiết về các hạn chế của từng mode. (3) Ví dụ SQL/PGQ ở mục 2.1 viết theo cú pháp trong tài liệu PostgreSQL 19 nhưng **chưa chạy** (sandbox chỉ có PostgreSQL 16). (4) Các mục ◇ là kiến thức nền hoặc trích theo tên bài báo, chưa mở nguồn trong đợt này. (5) Phân tích chi phí ở mục 3 dùng mô hình bậc đều; đồ thị thật lệch bậc nên con số thực tế phụ thuộc node xuất phát.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|GR-02 Neo4j bên trong: lưu trữ native, khoá, isolation và cluster Raft]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01 Wide-column: mô hình dữ liệu, partition key và clustering key]] · [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|GR-03 Đồ thị không cần graph database, đồ thị phân tán, và phân quyền kiểu Zanzibar]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
