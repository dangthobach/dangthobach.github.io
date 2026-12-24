---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, graph, postgresql, recursive-cte, sql-pgq, apache-age, ltree, closure-table, graph-partitioning, janusgraph, dgraph, neptune, zanzibar, authorization, learning]
aliases: [Recursive CTE cycle detection, SQL/PGQ PostgreSQL 19, Apache AGE, Closure table vs ltree, Edge cut, Zanzibar zookie, Khi nào cần graph database]
---

# GR-03 — Đồ thị không cần graph database, đồ thị phân tán, và phân quyền kiểu Zanzibar

> **Bài này dành cho ai?** Bạn có dữ liệu dạng đồ thị (cây danh mục, sơ đồ tổ chức, nhóm lồng nhóm, quan hệ phân quyền) đang nằm trong PostgreSQL và cần quyết định: ở lại, thêm extension, hay chuyển sang một graph database. Bài này đi qua giới hạn thật của từng lựa chọn, có số đo.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Graph. Các bài trước: [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi]] (mô hình và chi phí một hop), [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster]] (bên trong Neo4j).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `WITH RECURSIVE` được đánh giá bằng thuật toán nào, và vì sao thêm một cột `depth` có thể biến truy vấn đang chạy tốt thành vòng lặp vô hạn?
> 2. Mệnh đề `CYCLE` chặn được gì và **không** chặn được gì?
> 3. Adjacency list, closure table và `ltree` đổi chác nhau thế nào giữa đọc cây con, đọc tổ tiên và di chuyển cây con?
> 4. `GRAPH_TABLE` của PostgreSQL 19 làm được gì, chưa làm được gì, và Apache AGE khác nó ở đâu?
> 5. Vì sao phân mảnh đồ thị khó hơn phân mảnh bảng, và JanusGraph, Dgraph, Neptune mỗi hệ né bài toán đó bằng cách nào?
> 6. Zanzibar biến câu hỏi "user có quyền không" thành bài toán đồ thị nào, và zookie giải quyết bất thường gì?

> [!summary] TL;DR (8 dòng)
> 1. `WITH RECURSIVE` là **vòng lặp trên working table**: mỗi vòng join tầng vừa tìm được với bảng cạnh. Nó không có "tập đã thăm" trừ khi bạn dùng `UNION`.
> 2. `UNION` khử trùng trên **cả hàng**: thêm cột thay đổi theo vòng (`depth`, `path`) là mất khả năng dừng trên đồ thị có chu trình.
> 3. `CYCLE` chặn **lặp vô hạn trên một đường**, không chặn **bùng nổ số đường**: đồ thị 39 node, 74 cạnh sinh ra 1 048 575 hàng trong lab.
> 4. Cây: adjacency list ghi rẻ đọc đắt; closure table đọc rẻ nhất, ghi và dung lượng đắt nhất; `ltree` ở giữa.
> 5. PostgreSQL 19 có SQL/PGQ (`CREATE PROPERTY GRAPH`, `GRAPH_TABLE`) nhưng **chưa có** pattern độ dài biến đổi; đường đi không biết trước độ sâu vẫn là việc của recursive CTE.
> 6. Phân mảnh đồ thị là bài toán **edge cut**: băm ngẫu nhiên ra `p` mảnh cắt kỳ vọng `1 − 1/p` số cạnh, mỗi cạnh cắt là một lượt mạng.
> 7. Zanzibar lưu quyền thành **tuple** `object#relation@user`; `check` là truy vấn tới-được có quy tắc viết lại; **zookie** bảo đảm check không dùng ACL cũ hơn nội dung.
> 8. Cần graph database khi truy vấn **sâu, không biết trước độ sâu, cục bộ, và nằm trên đường nóng**. Cây và đồ thị nông thì PostgreSQL đủ.

---

## 0. Ẩn dụ: lần theo gia phả

Bạn có một tủ phiếu, mỗi phiếu ghi "X là con của Y". Muốn liệt kê mọi hậu duệ của cụ tổ:

- **Cách 1 (adjacency list + vòng lặp):** rút phiếu của các con, rồi với từng người con lại rút phiếu, cứ thế từng thế hệ. Đúng là recursive CTE.
- **Cách 2 (closure table):** ai đó đã chép sẵn một cuốn sổ "cụ tổ → mọi hậu duệ". Tra một phát là xong, nhưng mỗi lần có người sinh ra phải chép thêm một dòng cho **mỗi** tổ tiên.
- **Cách 3 (ltree):** trên mỗi phiếu ghi luôn đường từ cụ tổ tới người đó. Tìm hậu duệ là tìm mọi phiếu có đường bắt đầu bằng "cụ tổ/…". Nhưng nếu một nhánh đổi chi, phải sửa mọi phiếu trong nhánh.

Nếu gia phả có người vừa là hậu duệ vừa là tổ tiên của chính mình (chu trình, điều không xảy ra ở gia phả nhưng xảy ra ở "nhóm lồng nhóm"), cách 1 sẽ đi vòng mãi nếu không ghi nhớ đã gặp ai.

---

## 1. Recursive CTE: cơ chế thật

![[Database-Mastery/assets/dbm-gr-03-recursive-cte-vong-lap.svg]]

### 1.1 Thuật toán đánh giá

Theo tài liệu PostgreSQL [P1], một truy vấn `WITH RECURSIVE` gồm nhánh không đệ quy, `UNION` hoặc `UNION ALL`, rồi nhánh đệ quy. Cách chạy:

1. Chạy nhánh không đệ quy. Với `UNION`, bỏ hàng trùng. Đưa các hàng còn lại vào kết quả **và** vào một *working table* tạm.
2. Chừng nào working table chưa rỗng: chạy nhánh đệ quy, trong đó tham chiếu tới chính CTE được thay bằng **nội dung hiện tại của working table**. Với `UNION`, bỏ hàng trùng nhau và hàng trùng với **bất kỳ hàng nào đã có trong kết quả**. Đưa các hàng còn lại vào kết quả và vào một *intermediate table*. Sau đó working table nhận nội dung của intermediate table.

Ba hệ quả mà cú pháp che mất:

- Đây là **lặp**, không phải đệ quy. Tài liệu nói rõ điều này, và nói thứ tự sinh ra theo tầng là chi tiết cài đặt không nên dựa vào. [P1]
- Nhánh đệ quy **chỉ thấy tầng vừa rồi**, không thấy toàn bộ kết quả. Bạn không thể viết `WHERE node NOT IN (SELECT node FROM w)` để tự làm tập đã thăm.
- "Tập đã thăm" duy nhất mà engine giữ giúp bạn là phép khử trùng của `UNION`, và nó so **cả hàng**.

So với BFS trong một graph engine: frontier ≈ working table; tập đã thăm ≈ bảng băm khử trùng của `UNION`. Khác biệt là mỗi tầng ở đây là một phép join đầy đủ có vật chất hoá.

### 1.2 Bốn cách xử lý chu trình

| Cách | Viết thế nào | Dừng trên đồ thị có chu trình? | Giữ được đường đi / độ sâu? |
|---|---|---|---|
| `UNION ALL` trần | không gì cả | Không | Có |
| `UNION` chỉ trên định danh node | CTE chỉ có cột `node` | Có | Không |
| Mảng đường đi tự viết | `path || id`, `id = ANY(path)`, `WHERE NOT is_cycle` | Có | Có |
| Mệnh đề `CYCLE` | `CYCLE node SET is_cycle USING path` | Có | Có |

Mệnh đề `CYCLE` là cú pháp chuẩn: liệt kê cột cần theo dõi, tên cột cờ và tên cột đường đi; hai cột này được thêm ngầm vào đầu ra, và bên trong nó được viết lại thành đúng dạng mảng đường đi tự viết. [P1] Kế hoạch thực thi trong lab cho thấy điều đó: nhánh đệ quy có `Filter: (NOT is_cycle)` trên `WorkTable Scan`. ◇ Tôi nhớ `SEARCH` và `CYCLE` có từ PostgreSQL 14, nhưng trang tài liệu hiện hành không ghi phiên bản nên chưa đối chiếu.

Mệnh đề `SEARCH DEPTH FIRST BY … SET ordercol` / `SEARCH BREADTH FIRST BY …` thêm một cột để `ORDER BY` theo thứ tự duyệt mong muốn. [P1]

> [!warning] `LIMIT` không phải cơ chế an toàn
> Tài liệu ghi nhận rằng `LIMIT` ở truy vấn ngoài có thể làm một CTE lặp vô hạn dừng lại vì chỉ những hàng được yêu cầu mới được tính, nhưng không khuyến nghị dựa vào đó trong production. [P1] Trong lab, `UNION ALL` trên chu trình 3 node kèm `LIMIT 20000` trả đúng 20 000 hàng với `depth` lên tới 12 000.

---

## 2. Lưu cây: ba cách mã hoá

![[Database-Mastery/assets/dbm-gr-03-ba-cach-luu-cay.svg]]

Cây là đồ thị đặc biệt (mỗi node một cha, không chu trình), và đủ phổ biến để có các mã hoá chuyên dụng.

| | Adjacency list | Closure table | `ltree` |
|---|---|---|---|
| Lưu gì | `parent_id` trên mỗi hàng | Một hàng cho **mỗi cặp** (tổ tiên, hậu duệ), kể cả cặp (x, x) | Đường đi từ gốc trong một cột |
| Số hàng | `n` | `n × (độ sâu trung bình + 1)` | `n` |
| Lấy cây con | Recursive CTE | Một lần quét dải index theo `anc` | `path <@ 'a.b'` qua GiST |
| Lấy tổ tiên | Recursive CTE đi ngược | Một lần quét dải index theo `des` | Tách chính `path` |
| Thêm lá | 1 hàng | `độ sâu + 1` hàng | 1 hàng |
| Chuyển cây con `m` node | 1 hàng | Xoá và chèn `m × (số tổ tiên)` hàng | Sửa `m` hàng |
| Toàn vẹn | Khoá ngoại bảo đảm cha tồn tại | Phải tự giữ đồng bộ (trigger hoặc ứng dụng) | Phải tự giữ đồng bộ |
| Dùng cho DAG (nhiều cha) | Cần bảng cạnh riêng | Được | Không (một đường mỗi node) |

`ltree` là extension đi kèm PostgreSQL: lưu *label path* gồm các nhãn cách nhau bằng dấu chấm; nhãn dài tối đa 1000 ký tự, đường đi tối đa 65 535 nhãn. Toán tử `@>` (là tổ tiên hoặc bằng), `<@` (là hậu duệ hoặc bằng), `~` (khớp `lquery`, một dạng biểu thức chính quy trên đường đi). Index: B-tree và hash cho so sánh; GiST (`gist_ltree_ops`, `siglen` mặc định 8 byte) cho `@>`, `<@`, `~`, `?`, `@`. [P6]

**Đo thật** (PostgreSQL 16.16, cây 5 nhánh sâu 7 tầng, 97 656 node; mã ở mục 7):

| Thao tác | Adjacency list + CTE | Closure table | `ltree` + GiST |
|---|---|---|---|
| Đếm cây con 3 906 node | 8 604 buffer, 12 ms | 14 buffer, 0,27 ms | 150 buffer, 1,5 ms |
| Tổ tiên của một lá (8 node) | 24 buffer, 0,06 ms | 4 buffer, 0,09 ms | không cần truy vấn |
| Chuyển cây con đó sang cha khác | 1 hàng | xoá 7 812 + chèn 7 812 hàng | 3 906 hàng |
| Kích thước | bảng + index 39 MB (gồm cả cột `path` và index của nó) | 756 836 hàng, 59 MB | GiST 17 MB, B-tree 8,9 MB |

Đọc cây con bằng CTE tốn gấp hơn 600 lần số buffer so với closure table vì mỗi node là một lần dò index `parent` (3 906 lần dò). Nhưng 12 ms vẫn là 12 ms: với cây vài nghìn node, adjacency list thường là đủ.

---

## 3. SQL/PGQ và Apache AGE

### 3.1 SQL/PGQ trong PostgreSQL 19

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> PostgreSQL **19.0** phát hành ngày 19/11/2026; các nhánh cũ đang ở 18.7, 17.12, 16.16. [P16] Lab trong bài chạy trên **16.16** nên **không** có `GRAPH_TABLE`.

SQL/PGQ là phần 16 của chuẩn SQL (ISO/IEC 9075-16:2023). [P5] Trong PostgreSQL 19:

- **Property graph là một lớp ánh xạ, không phải kho lưu mới.** `CREATE PROPERTY GRAPH` khai báo bảng nào là vertex, bảng nào là edge (kèm `SOURCE` và `DESTINATION`), label nào, cột nào lộ ra thành thuộc tính. Mặc định tên bảng thành label, tên cột thành thuộc tính. Tài liệu so nó với một view chỉ-đọc trên các bảng quan hệ. [P2]
- **Truy vấn bằng `GRAPH_TABLE`** trong `FROM`: `GRAPH_TABLE (g MATCH pattern COLUMNS (...))`. Pattern gồm vertex `(v IS label WHERE …)`, edge `-[e IS label]->`, `<-[]-`, `-[]-`; biểu thức label `IS a|b`; kết quả là bảng nên join, lọc, sắp xếp tiếp được. [P3]
- **Thực thi:** truy vấn đồ thị và truy vấn quan hệ dùng chung hạ tầng lập kế hoạch và thực thi. [P2] Theo phân tích của Christophe Pettus, pattern được **viết lại thành join** trên các bảng nền rồi đi qua planner thường; không có index hay optimizer riêng cho đồ thị; metadata nằm ở catalog `pg_propgraph_element`. [P5]

Ví dụ theo cú pháp tài liệu [P2][P3] (**chưa chạy**, sandbox không có PostgreSQL 19):

```sql
CREATE PROPERTY GRAPH social
  VERTEX TABLES (person)
  EDGE TABLES (knows SOURCE KEY (src) REFERENCES person (id)
                     DESTINATION KEY (dst) REFERENCES person (id));

SELECT friend_of_friend FROM GRAPH_TABLE (social
  MATCH (a IS person WHERE a.id = 1)-[IS knows]->()-[IS knows]->(c IS person)
  COLUMNS (c.name AS friend_of_friend));
```

**Giới hạn quan trọng nhất:** pattern có lượng từ (độ dài biến đổi, kiểu `{1,5}`) **chưa được hỗ trợ**. Trên pgsql-hackers ngày 02/09/2026, Ashutosh Bapat (một tác giả của tính năng) trả lời rằng phần này bị hoãn, chưa có đề xuất kèm patch bao quát, chưa có mục theo dõi, và gợi ý dùng recursive CTE cho duyệt không giới hạn độ sâu. [P4]

Vậy trong PostgreSQL 19, `GRAPH_TABLE` là **cú pháp gọn cho join độ sâu cố định**. Nó làm truy vấn dễ đọc và cho phép đặt tên cho mô hình đồ thị; nó không đổi chi phí thực thi và không thay được `WITH RECURSIVE`.

### 3.2 Apache AGE

Apache AGE là extension của PostgreSQL thêm chức năng graph database, mục tiêu là một kho lưu chung cho dữ liệu quan hệ và đồ thị, truy vấn bằng SQL cùng openCypher; nó kế thừa từ AgensGraph. [P7] Trang phát hành trên GitHub liệt kê 1.8.0 cho PG18 (đánh dấu mới nhất), 1.7.0 cho PG17 và PG18, 1.6.0 cho PG14 đến PG17. [P7]

Tôi cài bản đóng gói của Ubuntu (`postgresql-16-age`, báo `extversion` 1.5.0) và quan sát trực tiếp:

- Mỗi graph là một **schema**. Bên trong có hai bảng gốc `_ag_label_vertex`, `_ag_label_edge`; mỗi label là một bảng **kế thừa** từ một trong hai (`Person` kế thừa `_ag_label_vertex`, `KNOWS` kế thừa `_ag_label_edge`).
- Bảng vertex: `(id graphid, properties agtype)`. Bảng edge: `(id graphid, start_id graphid, end_id graphid, properties agtype)`. `agtype` là kiểu giống JSON; `graphid` là số 64-bit ghép mã label với số thứ tự.
- Cypher đi vào qua hàm `cypher('tên_graph', $$ … $$) AS (cột agtype)`.
- Pattern hai hop được dịch thành **ba hash join** trên các bảng đó, kèm `Join Filter: _ag_enforce_edge_uniqueness(...)` để giữ ngữ nghĩa "không đi lại một relationship" của Cypher.
- Pattern độ dài biến đổi `-[:KNOWS*1..3]->` **chạy được** và được dịch thành `Function Scan on age_vle` (một hàm C duyệt đồ thị) nối với bảng vertex bằng nested loop có `Join Filter: age_match_vle_terminal_edge(...)`.

So sánh nhanh:

| | SQL/PGQ (PG 19) | Apache AGE | Recursive CTE |
|---|---|---|---|
| Dữ liệu ở đâu | Bảng sẵn có của bạn | Bảng riêng của AGE, thuộc tính trong `agtype` | Bảng sẵn có |
| Ngôn ngữ | Chuẩn SQL | openCypher trong lời gọi hàm | SQL |
| Độ dài biến đổi | Chưa | Có (`age_vle`) | Có |
| Index, kiểu cột, ràng buộc | Giữ nguyên của bảng | Thuộc tính là JSON, index phải tự dựng trên biểu thức | Giữ nguyên |
| Cần cài extension | Không | Có | Không |

---

## 4. Đồ thị phân tán: bài toán edge cut

![[Database-Mastery/assets/dbm-gr-03-do-thi-phan-tan.svg]]

### 4.1 Vì sao đồ thị khó phân mảnh hơn bảng

Bảng đơn hàng phân mảnh theo `customer_id` là xong: mọi truy vấn của một khách nằm trong một mảnh. Đồ thị không có khoá nào như vậy, vì **mọi cạnh nối hai node**, và hai node đó có thể ở hai mảnh. Một cạnh như thế gọi là *cut edge*; đi qua nó cần giao tiếp giữa hai máy. [P9]

- Băm ngẫu nhiên node ra `p` mảnh: xác suất hai đầu một cạnh rơi cùng mảnh là `1/p`, nên kỳ vọng `1 − 1/p` số cạnh bị cắt. Với 4 mảnh là 75%, với 16 mảnh là gần 94%.
- Tìm phân hoạch cân bằng mà cắt ít cạnh nhất là bài toán NP-khó. ◇ Kết quả kinh điển (Garey, Johnson, Stockmeyer, 1976), trích theo tên. Thực tế dùng heuristic và phải phân hoạch lại khi đồ thị đổi.
- Traversal `k` hop cần tới `k` vòng mạng, mỗi vòng gửi cả frontier. Lợi thế "một hop = vài trăm nano-giây" của kho native (GR-02) thành "một hop = một RPC cỡ mili-giây".
- Supernode làm mọi phân hoạch xấu: dù đặt nó ở đâu, phần lớn cạnh của nó cũng bị cắt.

### 4.2 Ba câu trả lời ở mức kiến trúc

**JanusGraph: lớp đồ thị trên kho wide-column.** Mỗi vertex là **một hàng** trong kho kiểu Bigtable, khoá hàng là ID 64-bit của vertex; mỗi cạnh và mỗi thuộc tính là **một cell** trong hàng đó. Mỗi cạnh được lưu **hai lần**, một lần ở hàng của mỗi đầu mút. Cell được sắp theo label của cạnh rồi theo *sort key*, nhờ đó đọc được một phần danh sách kề (vertex-centric index). Giới hạn số cell mỗi hàng của kho nền chính là bậc tối đa của một vertex. [P8] Phân mảnh mặc định là ngẫu nhiên; tài liệu ghi phân mảnh tường minh hiện không được hỗ trợ. JanusGraph cũng có *vertex cut* (chia danh sách kề của một vertex ra nhiều mảnh, khai báo theo label) cho supernode, nhưng tài liệu cảnh báo tính năng này tốn kém, chưa sẵn sàng cho production. [P9]

**Dgraph: phân mảnh theo predicate.** Dữ liệu được chia theo **predicate** (loại cạnh/thuộc tính), không theo node: mỗi predicate được gán cho một nhóm Alpha, và truy vấn về predicate nào thì đi tới nhóm sở hữu nó. Mỗi nhóm là một nhóm Raft. Các node Zero quản lý thành viên, gán predicate cho nhóm, cấp timestamp giao dịch và UID, và cân bằng lại theo dung lượng đĩa (khoảng 8–10 phút một lần; predicate đang di chuyển tạm thời chỉ-đọc). Hệ quả được tài liệu nêu: truy vấn N hop chỉ cần N lượt mạng bất kể kích thước dữ liệu. Giao dịch dùng snapshot isolation. [P10] Cái giá: một predicate rất lớn nằm trọn trên một nhóm. ◇ Điểm yếu này là suy luận từ thiết kế; trang tài liệu tôi đọc không bàn tới.

**Amazon Neptune: không phân mảnh, chia sẻ storage.** Một cluster có đúng **một** instance ghi và tối đa **15** read replica, tất cả dùng chung một cluster volume; volume ghi theo quorum trên **6 bản sao ở 3 Availability Zone**, cần 4/6 xác nhận; replica thường trễ dưới 100 ms. [P13] Volume lớn tối đa 128 TiB. [P14] Mô hình dữ liệu là **quad** (subject, predicate, object, graph): cạnh lưu ID nguồn ở S, ID đích ở O, label ở P; thuộc tính lưu ID phần tử ở S, khoá ở P, giá trị ở O. [P11] Mặc định có ba index `SPOG`, `POGS`, `GPSO`; index duyệt ngược `OSGP` là tuỳ chọn, phải bật trên cluster rỗng, làm chậm chèn tới 23% và tăng dung lượng tới 20%. [P12] Neptune né edge cut bằng cách không cắt: mọi traversal chạy trên một máy với toàn bộ đồ thị; giới hạn là năng lực ghi của một instance.

Neo4j (GR-02) cùng trường phái với Neptune ở điểm này: nhân bản toàn bộ database, không chia đồ thị ra các máy.

---

## 5. Đồ thị phân quyền kiểu Zanzibar

![[Database-Mastery/assets/dbm-gr-03-zanzibar-tuple-check-zookie.svg]]

Zanzibar là hệ thống phân quyền toàn cầu của Google, công bố ở USENIX ATC 2019. [P15] Nó đáng học vì là ví dụ rõ nhất về một bài toán đồ thị quy mô rất lớn được giải **không** bằng graph database.

### 5.1 Mô hình: tuple và quy tắc viết lại

- **Relation tuple**: `object#relation@user`, trong đó `user` hoặc là một user ID, hoặc là một **userset** `object#relation`. Ví dụ `doc:readme#viewer@group:eng#member`: thành viên của nhóm eng là người xem của tài liệu readme. Userset là thứ cho phép nhóm lồng nhóm. [P15]
- **Namespace config** định nghĩa các relation và **userset rewrite rule** cho từng relation: cây biểu thức với hợp, giao, loại trừ, có ba loại lá: `this` (các tuple lưu trực tiếp), `computed_userset` (một relation khác trên cùng object, ví dụ editor cũng là viewer), `tuple_to_userset` (đi theo một tupleset như `parent` rồi lấy relation của object được trỏ tới, ví dụ viewer của thư mục cha là viewer của tài liệu). [P15]

Tập tuple là một **đồ thị có hướng**: đỉnh là các cặp `object#relation` và các user, cạnh là tuple (cộng các cạnh ngầm do quy tắc viết lại sinh ra).

### 5.2 Check là truy vấn tới-được

API gồm `Check` (user có relation với object không), `Read` (đọc tuple, không áp quy tắc), `Expand` (trả cây userset hiệu dụng), `Watch` (luồng thay đổi tuple), `Write`. [P15]

`Check(doc:readme#viewer, user:binh)` hỏi: từ đỉnh `doc:readme#viewer` có đường tới `user:binh` không? Zanzibar đánh giá nó như một biểu thức boolean: các lá được tính **đồng thời**, nhánh nào đã đủ để kết luận thì các nhánh còn lại bị huỷ. [P15]

Hai vấn đề của mọi traversal xuất hiện ở đây, và cách Zanzibar xử lý [P15]:

| Vấn đề | Cách xử lý |
|---|---|
| Nhóm lồng sâu hoặc rộng: lần theo từng tầng quá chậm | **Leopard**, một index chuyên dụng: lưu tập `GROUP2GROUP` (nhóm → mọi nhóm con cháu) và `MEMBER2GROUP` (user → các nhóm cha trực tiếp); user U thuộc nhóm G khi hai tập giao khác rỗng. Đây là một closure table (mục 2) được duy trì tăng dần |
| Object nóng: nhiều check cùng lúc trên cùng đỉnh | Cache phân tán theo consistent hashing cho kết quả đọc và kết quả check trung gian; **lock table** để chỉ một request tính, các request khác chờ kết quả |
| Độ trễ đuôi | *Request hedging* cho lời gọi tới Spanner và Leopard |

Một thay đổi tuple có thể sinh ra hàng chục nghìn sự kiện cập nhật Leopard [P15]: đúng cái giá "ghi đắt" của closure table.

### 5.3 Zookie và bài toán "new enemy"

Tình huống: An xoá Bình khỏi nhóm, **rồi** thêm nội dung mới vào tài liệu. Nếu check của Bình được trả lời bằng một bản ACL cũ hơn thao tác xoá, Bình đọc được nội dung mà đáng lẽ không bao giờ thấy. [P15]

Cách đơn giản là luôn đọc ACL mới nhất, nhưng đọc mới nhất trong một hệ phân tán toàn cầu thì chậm. Zanzibar chọn cách tinh hơn [P15]:

1. Khi lưu nội dung, client gọi một *content-change check* (chạy trên snapshot mới nhất) và nhận về một **zookie**: token mờ mã hoá một timestamp toàn cục.
2. Client lưu zookie **cùng** phiên bản nội dung.
3. Mọi check sau đó trên nội dung này gửi kèm zookie. Server phải đánh giá trên một snapshot **ít nhất mới bằng** zookie.

ACL nằm trong Spanner; timestamp TrueTime cho thứ tự nhất quán bên ngoài. [P15] Kết quả: quyết định phân quyền tôn trọng thứ tự nhân quả giữa thay đổi ACL và thay đổi nội dung, trong khi phần lớn check vẫn dùng được snapshot hơi cũ đã có trong cache. Để tăng tỷ lệ trúng cache, timestamp trong khoá cache được làm tròn lên theo bước 1 hoặc 10 giây. [P15]

Con số trong bài báo (mẫu tháng 12/2018): hơn 2 nghìn tỷ tuple, hơn 1 500 namespace, hơn 10 triệu request mỗi giây lúc đỉnh; check "safe" có p95 khoảng 11 ms; ghi chậm hơn nhiều (trung vị khoảng 127 ms); sẵn sàng trên 99,999% trong ba năm. [P15]

So với PostgreSQL: zookie cùng ý với việc ghi lại LSN sau khi commit rồi yêu cầu replica chờ tới LSN đó trước khi đọc.

---

## 6. Khung quyết định: khi nào cần graph database

Trả lời năm câu theo thứ tự.

| # | Câu hỏi | Nếu "không" | Nếu "có" |
|---|---|---|---|
| 1 | Dữ liệu có phải **cây** (một cha)? | sang câu 2 | Adjacency list; thêm `ltree` hoặc closure table khi đọc cây con nằm trên đường nóng |
| 2 | Truy vấn có độ sâu **cố định và ≤ 3**? | sang câu 3 | Join thường (hoặc `GRAPH_TABLE` trên PG 19) |
| 3 | Câu hỏi là **tới-được** (có/không, tập node), không phải liệt kê đường? | sang câu 4 | Recursive CTE với `UNION` trên định danh; nếu đọc nhiều ghi ít, vật chất hoá bao đóng |
| 4 | Truy vấn sâu, **không biết trước độ sâu**, cần đường đi hoặc đường ngắn nhất, và chạy **thường xuyên** trên đường nóng? | Recursive CTE hoặc AGE, chạy nền | Graph database native (GR-02) |
| 5 | Cần **thuật toán toàn đồ thị** (PageRank, community)? | — | Engine phân tích hoặc thư viện thuật toán trên bản chiếu trong RAM, không nhất thiết là kho giao dịch |

Ba điều kiện khiến lựa chọn nghiêng về **ở lại** PostgreSQL dù đã trả lời "có" ở câu 4:

- Đồ thị cần **giao dịch chung** với dữ liệu quan hệ (cùng commit với đơn hàng, số dư). Tách ra hai kho là nhận bài toán đồng bộ hai nguồn.
- Đồ thị nhỏ (vài triệu cạnh) và nằm trọn trong RAM: hằng số của recursive CTE vẫn chấp nhận được.
- Đội vận hành chưa có kinh nghiệm với hệ thứ hai. Một graph database là thêm sao lưu, giám sát, nâng cấp, mô hình isolation khác (read committed không có lựa chọn cao hơn, xem GR-02).

Và một điều kiện nghiêng về **chuyên biệt hoá hơn cả graph database**: nếu bài toán là phân quyền dạng quan hệ ở quy mô lớn, mô hình Zanzibar (tuple + check + token nhất quán) là đáp án đã được kiểm chứng, và nó được dựng trên kho phân tán thông thường kèm index chuyên dụng.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật
> Ngày 2026-12-23, PostgreSQL 16.16 (Ubuntu 24.04), cấu hình mặc định, 2 vCPU; extension `ltree` 1.2 và Apache AGE 1.5.0 (gói `postgresql-16-age`). Mọi con số trong bài lấy từ các lab này. Phần SQL/PGQ ở mục 3.1 **chưa chạy**.

### Lab 1 — Bốn cách đối xử với chu trình

```sql
CREATE TABLE edge(src text, dst text, PRIMARY KEY(src,dst));
INSERT INTO edge VALUES ('A','B'),('B','C'),('C','A'),('C','D'),('A','D');

-- (a) UNION trên node: dừng, trả A B D C
WITH RECURSIVE w(node) AS (
  SELECT 'A' UNION SELECT e.dst FROM w JOIN edge e ON e.src = w.node
) SELECT * FROM w;

-- (b) thêm cột depth: KHÔNG dừng. Luôn đặt statement_timeout khi thử.
SET statement_timeout = '2s';
WITH RECURSIVE w(node, depth) AS (
  SELECT 'A', 0 UNION SELECT e.dst, w.depth + 1 FROM w JOIN edge e ON e.src = w.node
) SELECT count(*) FROM w;          -- ERROR: canceling statement due to statement timeout
RESET statement_timeout;

-- (c) CYCLE: dừng, giữ được depth và path
WITH RECURSIVE w(node, depth) AS (
  SELECT 'A', 0 UNION ALL SELECT e.dst, w.depth + 1 FROM w JOIN edge e ON e.src = w.node
) CYCLE node SET is_cycle USING path
SELECT * FROM w ORDER BY path;
```

Kết quả (c) tôi nhận được: 6 hàng. `A`, `B`, `C` rồi `A` với `is_cycle = t` và path `{(A),(B),(C),(A)}`; `D` xuất hiện **hai lần** (qua `A,B,C,D` và qua `A,D`).

### Lab 2 — `CYCLE` không chặn bùng nổ đường đi

```sql
CREATE TABLE dag(src int, dst int, PRIMARY KEY(src,dst));
-- 19 tầng, mỗi tầng 2 node, mỗi node trỏ tới cả 2 node tầng sau; thêm gốc -1
INSERT INTO dag SELECT 2*i + a, 2*(i+1) + b
FROM generate_series(0,17) i, generate_series(0,1) a, generate_series(0,1) b;
INSERT INTO dag VALUES (-1,0),(-1,1);

WITH RECURSIVE w(node) AS (SELECT -1 UNION SELECT d.dst FROM w JOIN dag d ON d.src = w.node)
SELECT count(*) FROM w;                                  -- 39 hàng, 3 ms

WITH RECURSIVE w(node) AS (SELECT -1 UNION ALL SELECT d.dst FROM w JOIN dag d ON d.src = w.node)
CYCLE node SET is_cycle USING path
SELECT count(*), count(DISTINCT node), count(*) FILTER (WHERE is_cycle) FROM w;
-- 1 048 575 hàng, 39 node, 0 chu trình, 15,5 giây
```

Đồ thị 74 cạnh, không có chu trình nào, vẫn sinh hơn một triệu hàng: mỗi **đường** tới một node là một hàng riêng.

### Lab 3 — Ba cách lưu cây

```sql
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE TABLE cat(id int PRIMARY KEY, parent int, path ltree);
INSERT INTO cat
WITH RECURSIVE t(id, parent, path, d) AS (
  SELECT 1, NULL::int, '1'::ltree, 0
  UNION ALL
  SELECT t.id*5 - 3 + g, t.id, t.path || (t.id*5 - 3 + g)::text, d + 1
  FROM t, generate_series(0,4) g WHERE d < 7
) SELECT id, parent, path FROM t;                         -- 97 656 hàng
CREATE INDEX ON cat(parent);
CREATE INDEX ON cat USING gist(path);

CREATE TABLE cat_closure(anc int, des int, depth int, PRIMARY KEY(anc, des));
INSERT INTO cat_closure
WITH RECURSIVE c(anc, des, depth) AS (
  SELECT id, id, 0 FROM cat
  UNION ALL
  SELECT c.anc, k.id, c.depth + 1 FROM c JOIN cat k ON k.parent = c.des
) SELECT * FROM c;                                        -- 756 836 hàng
CREATE INDEX ON cat_closure(des);
VACUUM ANALYZE cat; VACUUM ANALYZE cat_closure;

-- cây con của node 7 (path 1.2.7), ba cách; so sánh Buffers
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) WITH RECURSIVE s AS (
  SELECT id FROM cat WHERE id = 7 UNION ALL SELECT c.id FROM s JOIN cat c ON c.parent = s.id
) SELECT count(*) FROM s;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) SELECT count(*) FROM cat_closure WHERE anc = 7;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) SELECT count(*) FROM cat WHERE path <@ '1.2.7';
```

### Lab 4 — Check kiểu Zanzibar bằng recursive CTE

```sql
CREATE TABLE rel_tuple(ns text, obj text, rel text,
  subj_ns text, subj_obj text, subj_rel text NOT NULL DEFAULT '',   -- '' = user đích danh
  PRIMARY KEY (ns, obj, rel, subj_ns, subj_obj, subj_rel));
INSERT INTO rel_tuple VALUES
 ('doc','readme','viewer','group','eng','member'),
 ('doc','readme','owner','user','an',''),
 ('group','eng','member','group','backend','member'),
 ('group','backend','member','user','binh',''),
 ('group','backend','member','group','eng','member'),    -- hai nhóm chứa lẫn nhau
 ('folder','root','viewer','user','chi',''),
 ('doc','readme','parent','folder','root','');

-- viewer := this ∪ computed_userset(owner) ∪ tuple_to_userset(parent → viewer)
WITH RECURSIVE us(ns, obj, rel) AS (
  SELECT 'doc','readme','viewer'
  UNION
  SELECT x.* FROM us CROSS JOIN LATERAL (
    SELECT t.subj_ns, t.subj_obj, t.subj_rel FROM rel_tuple t
      WHERE (t.ns,t.obj,t.rel) = (us.ns,us.obj,us.rel) AND t.subj_rel <> ''
    UNION ALL SELECT us.ns, us.obj, 'owner' WHERE us.ns = 'doc' AND us.rel = 'viewer'
    UNION ALL SELECT t.subj_ns, t.subj_obj, 'viewer' FROM rel_tuple t
      WHERE us.ns = 'doc' AND us.rel = 'viewer' AND (t.ns,t.obj,t.rel) = (us.ns,us.obj,'parent')
  ) x
)
SELECT u.name, EXISTS (
  SELECT 1 FROM us JOIN rel_tuple t ON (t.ns,t.obj,t.rel) = (us.ns,us.obj,us.rel)
  WHERE (t.subj_ns,t.subj_obj,t.subj_rel) = ('user', u.name, '')) AS allowed
FROM (VALUES ('an'),('binh'),('chi'),('dung')) u(name);
```

Kết quả: `an` t (qua owner), `binh` t (qua hai tầng nhóm), `chi` t (qua thư mục cha), `dung` f. Hai nhóm chứa lẫn nhau không gây lặp vì `UNION` khử trùng trên bộ ba `(ns, obj, rel)`. Khi tôi thêm cột `depth` vào CTE này với cận `depth < 10`, số userset đã thăm tăng từ 3 lên 11: chu trình được đi lại cho tới khi chạm cận.

### Lab 5 — Apache AGE

```sql
CREATE EXTENSION age; LOAD 'age'; SET search_path = ag_catalog, "$user", public;
SELECT create_graph('soc');
SELECT * FROM cypher('soc', $$
  CREATE (a:Person {name:'An'})-[:KNOWS {since:2020}]->(b:Person {name:'Binh'})-[:KNOWS]->(c:Person {name:'Chi'}),
         (c)-[:KNOWS]->(a) $$) AS (r agtype);
SELECT * FROM cypher('soc', $$ MATCH (a:Person {name:'An'})-[:KNOWS*1..3]->(x) RETURN x.name $$) AS (name agtype);
\d soc."KNOWS"
EXPLAIN (COSTS OFF) SELECT * FROM cypher('soc', $$
  MATCH (a:Person {name:'An'})-[:KNOWS]->(b)-[:KNOWS]->(c) RETURN c.name $$) AS (name agtype);
```

Kết quả: truy vấn `*1..3` trả `"An"`, `"Binh"`, `"Chi"` (An tới lại chính mình qua chu trình ba cạnh, mỗi cạnh đi một lần). Tên graph `'g'` bị từ chối với lỗi `graph name is invalid`; tôi đổi sang `'soc'`.

---

## 8. Những vấn đề hóc búa

### 8.1 Thêm một cột, mất điều kiện dừng

**Hiện tượng.** Truy vấn tới-được đang chạy tốt; ai đó thêm cột `depth` để hiển thị cấp; truy vấn treo.

**Nguyên nhân.** `UNION` khử trùng trên cả hàng. [P1] `(A, 3)` khác `(A, 0)`, nên chu trình không còn sinh hàng trùng (lab 1b, lab 4).

**Phát hiện.** `statement_timeout` nổ; `temp_bytes` trong `pg_stat_database` tăng nhanh vì working table tràn ra đĩa. ◇ Chỉ số theo dõi là kiến thức nền.

**Xử lý.** Dùng `CYCLE` khi cần mang theo cột thay đổi; hoặc giữ CTE tối giản chỉ có định danh rồi join lấy thông tin sau; luôn có cận `depth < N` làm lưới an toàn; đặt `statement_timeout` cho vai trò chạy truy vấn đệ quy.

### 8.2 `CYCLE` chặn vòng lặp, không chặn hàm mũ

**Hiện tượng.** Đã dùng `CYCLE`, đồ thị không có chu trình, truy vấn vẫn chạy hàng chục giây và trả hàng triệu hàng (lab 2: 39 node → 1 048 575 hàng, 15,5 s so với 3 ms).

**Nguyên nhân.** `CYCLE` theo dõi đường đi **của từng hàng**. Hai đường khác nhau tới cùng một node là hai hàng hợp lệ. Trên DAG có nhiều "hình thoi", số đường nhân đôi mỗi tầng.

**Giới hạn của hệ thống.** Recursive CTE không có tập đã thăm toàn cục ngoài `UNION`; nhánh đệ quy không được nhìn vào toàn bộ kết quả. [P1]

**Xử lý.** Nếu cần tập node: `UNION` trên định danh. Nếu cần **một** đường tới mỗi node: lấy tập node bằng `UNION`, rồi dựng đường bằng `DISTINCT ON (node)` theo `depth`, hoặc viết BFS bằng PL/pgSQL với bảng tạm đã-thăm. Nếu thật sự cần mọi đường: chấp nhận hàm mũ và đặt cận.

### 8.3 Closure table: đọc O(1), ghi và đồng bộ là của bạn

**Hiện tượng.** Truy vấn cây con nhanh tuyệt đối; một lần "chuyển phòng ban" khoá bảng vài giây; thỉnh thoảng cây con thiếu node.

**Nguyên nhân.** Chuyển cây con `m` node với `a` tổ tiên cũ và `a'` tổ tiên mới phải xoá `m × a` và chèn `m × a'` hàng (lab: 7 812 + 7 812 cho cây con 3 906 node). Và bảng bao đóng là dữ liệu **dẫn xuất**: không ràng buộc nào của PostgreSQL bảo đảm nó khớp với `parent`.

**Xử lý.** Cập nhật bao đóng trong **cùng transaction** với thay đổi `parent`, bằng trigger hoặc một hàm duy nhất; lấy khoá trên gốc cây con trước khi sửa để hai lần chuyển đồng thời không đan vào nhau; có truy vấn kiểm tra định kỳ dựng lại bao đóng bằng recursive CTE và so sánh. Với đồ thị không phải cây, bao đóng có thể tới `O(n²)` hàng: chỉ dùng khi đồ thị thưa và nông.

### 8.4 `GRAPH_TABLE` trông như graph database nhưng không phải

**Hiện tượng.** Đội nâng cấp lên PostgreSQL 19, viết lại truy vấn bằng `GRAPH_TABLE`, kỳ vọng nhanh hơn; không nhanh hơn. Truy vấn có `{1,5}` báo lỗi.

**Nguyên nhân.** Pattern được viết lại thành join trên chính các bảng đó và đi qua cùng planner [P2][P5]; chi phí là chi phí join đã phân tích ở GR-01. Lượng từ trên pattern chưa được cài. [P4]

**Xử lý.** Dùng `GRAPH_TABLE` vì tính dễ đọc và vì nó là chuẩn; index vẫn phải có trên cột khoá của bảng cạnh như với join thường; giữ recursive CTE cho độ sâu biến đổi. Theo dõi các bản PostgreSQL sau.

### 8.5 Phân mảnh xong, mỗi hop là một RPC

**Hiện tượng.** Chuyển từ một máy sang cluster phân mảnh để "scale"; truy vấn 3 hop chậm đi 10–100 lần.

**Nguyên nhân.** Với phân mảnh ngẫu nhiên, `1 − 1/p` số cạnh bị cắt. Tài liệu JanusGraph nói thẳng: lợi ích của việc giảm edge cut phần lớn mất đi nếu mỗi hop của traversal là một lời gọi mạng tới máy khác. [P9]

**Các hệ thống làm gì.** Đặt các vertex tạo trong cùng một transaction vào cùng mảnh (mặc định của JanusGraph) [P9]; chia theo predicate để số lượt mạng tỷ lệ với số hop chứ không với số node (Dgraph) [P10]; hoặc không chia (Neptune, Neo4j).

**Xử lý.** Trước khi phân mảnh, kiểm tra đồ thị có vừa một máy không: 128 TiB storage [P14] hay `2^48` node của block format là rất xa nhu cầu của đa số hệ thống. Nếu buộc phải chia, chia theo **ranh giới nghiệp vụ** mà traversal hiếm khi vượt qua (theo tenant, theo vùng), tức là nhiều đồ thị nhỏ độc lập thay vì một đồ thị lớn bị cắt.

### 8.6 Quyền đã thu hồi nhưng vẫn đọc được

**Hiện tượng.** Thu hồi quyền của một người, vài giây sau người đó vẫn mở được tài liệu, kể cả phần mới thêm.

**Nguyên nhân.** Hệ thống phân quyền trả lời từ cache hoặc replica trễ để đạt độ trễ thấp. Nếu snapshot ACL cũ hơn thao tác thu hồi, quyết định là sai, và là sai theo hướng nguy hiểm.

**Cách Zanzibar xử lý.** Zookie gắn với phiên bản nội dung buộc check dùng snapshot không cũ hơn nội dung. [P15]

**Giới hạn còn lại.** Zookie bảo vệ **nội dung mới**. Với nội dung không đổi, một check dùng snapshot cũ trong cửa sổ cho phép vẫn có thể trả "được" ngay sau khi thu hồi. Ứng dụng phải tự lưu và truyền zookie; quên là mất bảo đảm.

**Tự dựng trên PostgreSQL.** Ghi tuple và nội dung trong cùng database thì một transaction là đủ. Khi check đọc từ replica: lưu `pg_current_wal_lsn()` sau khi commit thay đổi nội dung và bắt replica bắt kịp LSN đó trước khi trả lời. ◇ Kỹ thuật chờ LSN trên replica là kiến thức nền, tôi chưa đối chiếu tài liệu trong đợt này.

---

## 9. Hiểu lầm thường gặp

> [!question]- "`WITH RECURSIVE` tự biết node nào đã thăm?"
> Không. Nó chỉ khử trùng khi bạn dùng `UNION`, và khử trên cả hàng. Nhánh đệ quy chỉ thấy tầng vừa rồi. [P1]

> [!question]- "Có `CYCLE` là an toàn?"
> An toàn trước lặp vô hạn. Không an toàn trước bùng nổ số đường trên đồ thị nhiều đường song song (lab 2).

> [!question]- "PostgreSQL 19 có graph query rồi, không cần recursive CTE nữa?"
> `GRAPH_TABLE` chưa có pattern độ dài biến đổi; chính người phát triển gợi ý dùng recursive CTE cho duyệt không giới hạn độ sâu. [P4]

> [!question]- "Apache AGE biến PostgreSQL thành native graph database?"
> AGE lưu vertex và edge trong bảng thường và dịch Cypher thành join (cộng một hàm duyệt cho độ dài biến đổi), như kế hoạch thực thi trong lab cho thấy. Không có index-free adjacency.

> [!question]- "Graph database phân tán thì scale ngang như key-value?"
> Key-value chia theo khoá vì truy vấn chỉ chạm một khoá. Traversal chạm nhiều node ở nhiều mảnh; mỗi cạnh bị cắt là một lượt mạng. [P9]

> [!question]- "Zanzibar là một graph database?"
> Không. Nó lưu tuple trong Spanner, thêm cache phân tán và index chuyên dụng Leopard. Mô hình là đồ thị; kho lưu thì không. [P15]

> [!question]- "Closure table luôn tốt hơn recursive CTE?"
> Chỉ khi đọc áp đảo ghi và bạn chấp nhận tự giữ đồng bộ. Trong lab nó lớn hơn bảng gốc và mỗi lần chuyển cây con chạm hàng nghìn hàng.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Trong nhánh đệ quy, tham chiếu tới CTE trả về những hàng nào?
> Chỉ các hàng của working table, tức các hàng sinh ra ở vòng liền trước, không phải toàn bộ kết quả tích luỹ. [P1]

> [!question]- Câu 2. Đồ thị `A→B, B→C, C→A`. CTE có cột `(node, depth)` và dùng `UNION`. Có dừng không? Vì sao?
> Không. `(A,3)` không trùng `(A,0)` nên không bị loại; mỗi vòng sinh hàng mới với `depth` lớn hơn.

> [!question]- Câu 3. Cây 1 triệu node, sâu trung bình 10. Closure table có khoảng bao nhiêu hàng? Chuyển một cây con 50 000 node sâu thêm 2 tầng tổ tiên chạm bao nhiêu hàng?
> Khoảng 11 triệu hàng (mỗi node một hàng cho mỗi tổ tiên và chính nó). Chuyển: xoá `50 000 × a` và chèn `50 000 × a'` hàng, với `a`, `a'` là số tổ tiên cũ và mới của gốc cây con.

> [!question]- Câu 4. Băm ngẫu nhiên đồ thị ra 8 mảnh. Tỷ lệ cạnh bị cắt kỳ vọng? Một truy vấn 4 hop cần tối đa mấy vòng mạng?
> `1 − 1/8 = 87,5%`. Tối đa 4 vòng (mỗi hop một vòng), mỗi vòng có thể tản ra nhiều mảnh.

> [!question]- Câu 5. Vì sao Leopard của Zanzibar có thể coi là một closure table?
> Nó lưu sẵn quan hệ nhóm → mọi nhóm con cháu (`GROUP2GROUP`), tức bao đóng bắc cầu của quan hệ lồng nhóm, để thay việc lần từng tầng bằng một phép giao tập. Cái giá cũng giống: một thay đổi tuple sinh nhiều cập nhật index. [P15]

> [!question]- Câu 6. Zookie được cấp lúc nào và được dùng lúc nào?
> Cấp khi client làm content-change check lúc lưu nội dung; lưu cùng phiên bản nội dung; gửi kèm mọi check về sau để server dùng snapshot không cũ hơn nó. [P15]

---

## 11. Checklist

- [ ] Mọi recursive CTE trên dữ liệu có thể có chu trình đều dùng `UNION` trên định danh hoặc `CYCLE`, và có cận độ sâu.
- [ ] Vai trò chạy truy vấn đệ quy có `statement_timeout`.
- [ ] Đã phân biệt rõ trong code: truy vấn nào cần tập node, truy vấn nào cần đường đi.
- [ ] Nếu dùng closure table hoặc `ltree`: cập nhật trong cùng transaction với `parent`, có truy vấn đối soát định kỳ.
- [ ] Bảng cạnh có index theo cả hai chiều nếu duyệt cả hai chiều.
- [ ] Trước khi chọn graph database: đã trả lời năm câu ở mục 6 và đã đo truy vấn thật bằng `EXPLAIN (ANALYZE, BUFFERS)`.
- [ ] Trước khi phân mảnh đồ thị: đã kiểm tra nó có vừa một máy không, và có ranh giới nghiệp vụ nào để chia.
- [ ] Hệ thống phân quyền có cơ chế để check không dùng ACL cũ hơn nội dung được bảo vệ.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi]] · [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Thuật toán working table / intermediate table; `UNION` khử trùng so với mọi hàng đã có; đánh giá là lặp; `SEARCH`, `CYCLE` và việc `CYCLE` được viết lại thành mảng đường đi; nhận xét về `LIMIT` | P1 |
| Property graph là ánh xạ trên bảng, như view chỉ-đọc; cú pháp `CREATE PROPERTY GRAPH`; dùng chung hạ tầng planner/executor | P2 |
| Cú pháp `GRAPH_TABLE`, vertex/edge pattern, biểu thức label, `COLUMNS` | P3 |
| Pattern có lượng từ bị hoãn, chưa có patch, gợi ý recursive CTE (Ashutosh Bapat, 02/09/2026) | P4 |
| SQL/PGQ là ISO/IEC 9075-16:2023; `GRAPH_TABLE` được viết lại thành join; `pg_propgraph_element` | P5 (blog, nguồn thứ cấp) |
| `ltree`: giới hạn nhãn và đường đi, toán tử, các loại index, `siglen` mặc định | P6 |
| Apache AGE là extension, openCypher, nguồn gốc AgensGraph; các bản phát hành theo phiên bản PostgreSQL | P7 |
| JanusGraph: vertex là hàng, cạnh và thuộc tính là cell, cạnh lưu hai lần, sắp theo label và sort key, giới hạn bậc | P8 |
| JanusGraph: phân mảnh ngẫu nhiên mặc định, edge cut, vertex cut và cảnh báo; nhận xét về lời gọi mạng mỗi hop | P9 |
| Dgraph: Zero/Alpha, phân mảnh theo predicate, Raft mỗi nhóm, cân bằng lại, N hop N lượt mạng, snapshot isolation | P10 |
| Neptune: mô hình quad và cách ánh xạ cạnh, thuộc tính | P11 |
| Neptune: ba index mặc định, `OSGP` tuỳ chọn và chi phí của nó | P12 |
| Neptune: một writer, tối đa 15 replica, 6 bản sao ở 3 AZ, quorum 4/6, độ trễ replica | P13 |
| Neptune: cluster volume tối đa 128 TiB | P14 |
| Zanzibar: tuple, userset, quy tắc viết lại, API, đánh giá check, Leopard, cache và lock table, hedging, new enemy, zookie, Spanner/TrueTime, số liệu vận hành | P15 |
| PostgreSQL 19.0 phát hành 19/11/2026; phiên bản các nhánh | P16 |
| Mọi con số ở mục 2, 7 và các kế hoạch thực thi của AGE | Tôi chạy trực tiếp trên PostgreSQL 16.16, ltree, AGE 1.5.0 ngày 2026-12-23 |
| ◇ `SEARCH`/`CYCLE` có từ PostgreSQL 14; phân hoạch đồ thị cân bằng là NP-khó; điểm yếu "predicate lớn" của Dgraph; chờ LSN trên replica; chỉ số `temp_bytes` | Kiến thức nền hoặc trích theo tên, **chưa đối chiếu trong đợt này** |

### Danh mục nguồn

- **P1** — PostgreSQL docs, *WITH Queries (Common Table Expressions)*: https://www.postgresql.org/docs/current/queries-with.html
- **P2** — PostgreSQL 19 docs, *Property Graphs*: https://www.postgresql.org/docs/19/ddl-property-graphs.html
- **P3** — PostgreSQL 19 docs, *Graph Queries*: https://www.postgresql.org/docs/19/queries-graph.html
- **P4** — pgsql-hackers, *Re: SQL/PGQ: quantified path patterns unsupported in GRAPH_TABLE*: https://www.postgresql.org/message-id/CAExHW5uFo%2B2x8bcBWRMMeX9S%2B0OkY6EBQ_8-f5%2BL%3Dkh%3DufwTzQ%40mail.gmail.com
- **P5** — Christophe Pettus, *SQL/PGQ in PostgreSQL 19: graph queries without the graph database*: https://thebuild.com/blog/sqlpgq-in-postgresql-19-graph-queries-without-the-graph-database/
- **P6** — PostgreSQL docs, *ltree*: https://www.postgresql.org/docs/current/ltree.html
- **P7** — Apache AGE: https://age.apache.org/ · tổng quan: https://age.apache.org/age-manual/master/intro/overview.html · phát hành: https://github.com/apache/age/releases
- **P8** — JanusGraph docs, *Data model*: https://docs.janusgraph.org/advanced-topics/data-model/
- **P9** — JanusGraph docs, *Graph partitioning*: https://docs.janusgraph.org/advanced-topics/partitioning/
- **P10** — Dgraph docs, *Architecture*: https://docs.dgraph.io/installation/dgraph-architecture
- **P11** — Amazon Neptune User Guide, *Graph data model*: https://docs.aws.amazon.com/neptune/latest/userguide/feature-overview-data-model.html
- **P12** — Amazon Neptune User Guide, *How statements are indexed*: https://docs.aws.amazon.com/neptune/latest/userguide/feature-overview-storage-indexing.html
- **P13** — Amazon Neptune User Guide, *DB clusters and instances*: https://docs.aws.amazon.com/neptune/latest/userguide/feature-overview-db-clusters.html
- **P14** — Amazon Neptune User Guide, *Storage, reliability and availability*: https://docs.aws.amazon.com/neptune/latest/userguide/feature-overview-storage.html
- **P15** — Pang và cộng sự, *Zanzibar: Google's Consistent, Global Authorization System*, USENIX ATC 2019: https://www.usenix.org/system/files/atc19-pang.pdf · trang tóm tắt: https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/
- **P16** — PostgreSQL, danh sách phát hành: https://www.postgresql.org/docs/release/

> Lưu ý trung thực: (1) Phần SQL/PGQ **chưa chạy**: sandbox chỉ có PostgreSQL 16.16. Hai câu lệnh ở mục 3.1 viết theo cú pháp tài liệu; mệnh đề `KEY … REFERENCES` có thể cần chỉnh theo bản 19 thật. (2) Trang release notes của PostgreSQL 19 quá dài, công cụ đọc của tôi không lấy được mục nói về SQL/PGQ; thông tin tính năng lấy từ hai trang tài liệu [P2][P3], thư trên pgsql-hackers [P4] và một blog [P5]. Việc "viết lại thành join" không được hai trang tài liệu nói trực tiếp mà đến từ [P5]. (3) AGE trong lab là **1.5.0** theo gói Ubuntu, trong khi bản mới nhất upstream là 1.8.0; bố cục bảng và kế hoạch thực thi có thể đã thay đổi. Mô tả về `agtype` và `graphid` là từ quan sát kết quả lab cộng kiến thức nền, không phải từ trang tài liệu AGE. (4) JanusGraph, Dgraph, Neptune chỉ được mô tả theo tài liệu, tôi **không chạy** hệ nào trong ba hệ đó; trang tài liệu JanusGraph và Dgraph không ghi phiên bản. (5) Số liệu Zanzibar là của năm 2018 theo bài báo. (6) Thời gian đo trên máy 2 vCPU với dữ liệu nằm trọn trong cache; tỷ lệ giữa các phương án có ý nghĩa hơn giá trị tuyệt đối. (7) Các mục ◇ chưa được đối chiếu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|GR-02 Neo4j bên trong: lưu trữ native, khoá, isolation và cluster Raft]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|GR-01 Mô hình và truy vấn đồ thị: property graph, RDF, và vì sao join sâu thì đắt]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
