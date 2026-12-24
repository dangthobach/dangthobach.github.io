---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, graph, neo4j, storage-engine, block-format, page-cache, locking, isolation, raft, supernode, cypher-planner, learning]
aliases: [Neo4j internals, Neo4j block format, Neo4j record format, index-free adjacency, Neo4j dense node, Neo4j cluster Raft]
---

# GR-02 — Neo4j bên trong: lưu trữ native, khoá, isolation và cluster Raft

> **Bài này dành cho ai?** Bạn đã biết Cypher ở mức viết được `MATCH … RETURN`, hiểu WAL, buffer pool và MVCC của PostgreSQL, và muốn biết Neo4j thật sự đặt node và relationship xuống đĩa thế nào, vì sao một node nhiều cạnh làm chậm cả hệ thống, và transaction của nó bảo đảm được gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Graph. Bài trước: [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi]] (mô hình, ngôn ngữ, chi phí một hop).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Index-free adjacency" được cài bằng cấu trúc dữ liệu nào trong record format, và block format thay đổi điều gì?
> 2. Vì sao định danh nội bộ của node không nên dùng làm khoá nghiệp vụ?
> 3. Neo4j chạy ở isolation level nào, và ba bất thường nào bạn phải tự phòng?
> 4. Tạo một relationship khoá những gì? Vì sao hai transaction nối chéo hai node dễ deadlock?
> 5. Supernode làm chậm đọc và nghẽn ghi theo hai cơ chế khác nhau nào?
> 6. Trong cluster, ghi được xác nhận khi nào, và vì sao đọc ngay sau ghi có thể không thấy dữ liệu?

> [!summary] TL;DR (8 dòng)
> 1. Neo4j lưu đồ thị **native**: bản ghi node trỏ thẳng tới quan hệ của nó bằng vị trí vật lý, không qua index.
> 2. **Record format** (aligned, standard, high_limit): bản ghi kích thước cố định ở các file riêng, nối thành danh sách liên kết. **Block format**: mỗi node một block 128 byte chứa luôn label, thuộc tính và vài quan hệ đầu; phần tràn sang các store chuyên biệt.
> 3. Block là mặc định của **Enterprise** từ 5.22; **Community** dùng aligned; standard và high_limit bị deprecated từ 5.23.
> 4. Mọi dữ liệu đi qua **page cache**; độ bền đến từ **transaction log**; **checkpoint** đẩy trang bẩn xuống store và cho phép cắt log.
> 5. Isolation mặc định và duy nhất: **read committed**. Bên đọc không lấy khoá. Lost update, non-repeatable read, và đọc sót/đọc trùng khi quét index đều có thể xảy ra.
> 6. Tạo/xoá relationship khoá **cả hai node đầu mút**; node "dày" (từng có từ 50 quan hệ) dùng khoá chia sẻ để giảm tranh chấp.
> 7. Planner dựa trên thống kê; ba runtime: **slotted** (từng hàng, Community), **pipelined** (theo lô, Enterprise), **parallel** (đa luồng, chỉ đọc).
> 8. Cluster: mỗi database một nhóm **Raft** giữa các primary; commit cần đa số; secondary nhận log bất đồng bộ; **bookmark** cho đọc-được-cái-mình-ghi.

---

## 0. Ẩn dụ: tủ hồ sơ có số ngăn

Một phòng lưu trữ có ba dãy tủ: tủ **người**, tủ **quan hệ**, tủ **thuộc tính**. Mọi ngăn trong một tủ rộng đúng bằng nhau, đánh số từ 0. Muốn mở ngăn số 42 chỉ cần bước tới vị trí `42 × bề rộng ngăn`: không cần mục lục.

| Trong phòng lưu trữ | Trong Neo4j |
|---|---|
| Số ngăn | ID nội bộ của node / relationship |
| Trong ngăn "người" có tờ ghi "quan hệ đầu tiên ở ngăn 7 tủ quan hệ" | Con trỏ `nextRel` trong bản ghi node |
| Mỗi tờ quan hệ ghi "quan hệ kế tiếp của người A ở ngăn 19, của người B ở ngăn 3" | Danh sách liên kết đôi cho mỗi đầu mút |
| Bàn làm việc chỉ để được vài trăm ngăn kéo cùng lúc | Page cache |
| Sổ nhật ký ghi mọi thay đổi trước khi sửa ngăn | Transaction log |
| Cải tiến: gộp giấy tờ của một người vào **một** ngăn lớn | Block format |

---

## 1. Neo4j hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Từ bản 2025.01, Neo4j dùng **đánh số theo lịch** `YYYY.MM.Patch` thay cho SemVer. [N10] Trang release notes ghi bản mới nhất là **2026.11.0**; nhánh LTS **5.26** vẫn được vá (5.26.35). [N11]
> - Tài liệu store format ghi một bản LTS kế tiếp được lên kế hoạch cho tháng 11/2026 và là bản cuối còn mang standard và high_limit, hỗ trợ dự kiến tới tháng 11/2029. [N1] Release notes có nhắc "2026.LTS" nhưng phần tôi đọc được không nói rõ bản nào mang nhãn đó; **tôi không xác nhận được** 2026.11 có phải LTS hay không.
> - Neo4j 2025.01 yêu cầu **Java 21**; Java 25 được hỗ trợ từ 2025.10. [N12]
> - **Cypher 5** đóng băng từ 2025.06, **Cypher 25** nhận tính năng mới và là mặc định trong `neo4j.conf` phát hành kèm từ 2026.02. [N10]
> - Clustering, block format, pipelined và parallel runtime, online backup thuộc **Enterprise Edition**. [N1][N8][N10]

---

## 2. Record format: danh sách liên kết trên đĩa

![[Database-Mastery/assets/dbm-gr-02-record-format-chuoi-quan-he.svg]]

Ba format aligned, standard và high_limit cùng một họ: tài liệu mô tả chúng lưu dữ liệu đồ thị trong các cấu trúc **giống danh sách liên kết** trên đĩa. Aligned dựa trên standard nhưng dùng bộ nhớ hiệu quả hơn, đổi lại tốn thêm chút đĩa; high_limit chậm hơn standard một chút nhưng chứa được nhiều node và quan hệ hơn. [N1]

Cấu trúc chi tiết dưới đây là mô tả kinh điển của họ format này. ◇ Tôi trình bày theo sách *Graph Databases* (Robinson, Webber, Eifrem, O'Reilly, ấn bản 2) và kiến thức nền; tài liệu vận hành hiện hành không còn in bố cục từng byte, nên hãy coi các tên trường là mô hình khái niệm.

### 2.1 Ba kho, bản ghi cố định

- **Node store**: mỗi bản ghi giữ cờ đang-dùng, ID của **quan hệ đầu tiên**, ID của **thuộc tính đầu tiên**, và thông tin label.
- **Relationship store**: mỗi bản ghi giữ ID node đầu, node cuối, type, **bốn con trỏ** (quan hệ trước/sau trong chuỗi của node đầu; trước/sau trong chuỗi của node cuối), và ID thuộc tính đầu tiên.
- **Property store**: bản ghi chứa vài khối giá trị nội tuyến và con trỏ tới bản ghi kế; chuỗi dài và mảng nằm ở kho động riêng.

Vì bản ghi có kích thước cố định, `offset = id × kích thước`: ID **chính là** địa chỉ. Đây là toàn bộ bí mật của index-free adjacency: không có cấu trúc tra cứu nào giữa "biết ID" và "đọc được bản ghi".

> [!warning] Hệ quả: ID nội bộ không phải khoá nghiệp vụ
> ID gắn với vị trí vật lý. Tài liệu store format ghi rõ việc đổi format viết lại toàn bộ dữ liệu và **có thể đổi ID nội bộ** của node và relationship. [N1] Hãy luôn có một thuộc tính khoá riêng kèm ràng buộc unique. ◇ ID của phần tử đã xoá có thể được cấp lại; đây là kiến thức nền.

### 2.2 Chuỗi quan hệ

Mỗi relationship thuộc **hai** danh sách liên kết đôi cùng lúc: danh sách của node đầu và của node cuối. Duyệt láng giềng của A: đọc bản ghi A, nhảy tới quan hệ đầu, rồi lần theo `next(A)` tới hết. Chi phí `O(bậc của A)`, không phụ thuộc kích thước đồ thị.

Giá phải trả:

1. **Mỗi bước là một lần đọc ngẫu nhiên.** Node, quan hệ, thuộc tính nằm ở ba file; các quan hệ của cùng một node rải rác theo thứ tự tạo.
2. **Lọc theo type vẫn phải đi cả chuỗi** nếu node thưa. Với node dày, record format nhóm quan hệ theo type và hướng (mục 6).
3. **Đọc thuộc tính là thêm một chuỗi con trỏ nữa.**

---

## 3. Block format: đưa dữ liệu của node về một chỗ

![[Database-Mastery/assets/dbm-gr-02-block-format.svg]]

Block format được giới thiệu ở dạng beta trong Enterprise 5.14 [N13], thành mặc định cho database mới của Enterprise từ **5.22** [N1]. Ý tưởng: bố trí để mỗi trang chứa nhiều dữ liệu **liên quan** hơn, từ đó giảm số trang phải nạp và số con trỏ phải theo cho mỗi truy vấn. [N1][N13]

Bố cục theo tài liệu [N1]:

| Store | Nội dung | Kích thước |
|---|---|---|
| `block.x1.db` (small store) | Mỗi node một block cố định tại offset `128 B × nodeId`, gồm hai record 64 B: một cho label và thuộc tính, một cho quan hệ | Thường chứa khoảng 10 label, 6–7 thuộc tính, tới 5 quan hệ |
| `block.node.xd.db` | Label và thuộc tính tràn khỏi small store | Record theo bước 128 B, tối đa 8192 B |
| `block.relationship.xd.db` | Quan hệ tràn | Tối đa 2047 B mỗi record |
| `block.big_values.db` | Giá trị có kích thước mã hoá trên khoảng 31 B; phần tử chỉ giữ tham chiếu | Bước 64 B, tối đa 8192 B, lớn hơn thì nối chuỗi record |
| `block.relationship.dense.db` | **Một B+tree cho mỗi node dày**, sắp theo type rồi hướng | Không có cận trên |
| `block.huge.db` | Dữ liệu label/thuộc tính không store nào khác chứa nổi | Phần tử có hàng nghìn thuộc tính |

Các điểm đáng chú ý:

- **Thuộc tính nằm cùng node và cùng quan hệ**, không còn ở kho riêng. [N1]
- Quan hệ của một node có thể chia giữa store động và store dày, nhưng **mọi quan hệ cùng type nằm trong cùng một store**. [N1]
- Giới hạn: `2^48` node; số quan hệ và thuộc tính không có cận trên định sẵn; tên token (label, type, khoá thuộc tính) tối đa 16 383 ký tự. So với aligned: `2^35` node, `2^35` quan hệ, `2^16` type. [N1]
- Số liệu hãng công bố lúc ra mắt: nhanh hơn khoảng 40% khi toàn bộ đồ thị nằm trong RAM và khoảng 70% khi chỉ một phần ba vừa RAM, đo trên đồ thị 180 GB. [N13] Đây là benchmark của nhà sản xuất, tôi không tái lập được.

**Chuyển format** là thao tác offline, nặng I/O, cần chừng bằng dung lượng database ở dạng đĩa trống, index được dựng lại khi khởi động [N1]:

```bash
# kiểm tra format hiện tại
#   SHOW DATABASES YIELD name, store     → ví dụ "record-aligned-1.1"
neo4j-admin database migrate --to-format="block" mydb     # sau khi STOP DATABASE mydb
```

So với PostgreSQL: heap page 8 KB chứa các tuple của **một bảng**; hàng liên quan ở bảng khác nằm trang khác và phải tìm qua index. Block format gần với ý "clustered theo thực thể": đọc một node là có luôn phần lớn thứ gắn với nó.

---

## 4. Page cache, transaction log, checkpoint

![[Database-Mastery/assets/dbm-gr-02-duong-ghi-va-raft.svg]]

### 4.1 Page cache

Page cache giữ dữ liệu trên đĩa của Neo4j trong RAM: file store của đồ thị và các index native; kích thước đặt bằng `server.memory.pagecache.size`, tách biệt với JVM heap (`server.memory.heap.*`). Nếu không đặt, Neo4j tự tính giá trị heuristic lúc khởi động. [N5]

Quy tắc sizing của tài liệu: tổng kích thước dữ liệu và index native, nhân khoảng 1,2 để dự phòng tăng trưởng (ví dụ 35 GB dữ liệu → 42 GB page cache); lệnh `neo4j-admin server memory-recommendation` cho gợi ý ban đầu. [N5]

Vì sao page cache quan trọng với graph hơn với relational: traversal là chuỗi truy cập **ngẫu nhiên**. Một truy vấn ba hop có thể chạm hàng nghìn trang không liền nhau. Trong cache, mỗi lần chạm tốn cỡ trăm nano-giây; ngoài cache là một lần đọc đĩa. Không có "quét tuần tự" nào để hệ điều hành đọc trước giúp.

### 4.2 Transaction log

Transaction log ghi lại mọi thao tác ghi (dữ liệu, index, ràng buộc) để bảo đảm nhất quán và phục hồi. [N3] Vai trò tương đương WAL của PostgreSQL.

| Thiết lập | Mặc định | Ý nghĩa |
|---|---|---|
| `db.tx_log.rotation.size` | 256 MiB | Kích thước xoay file log [N3] |
| `db.tx_log.rotation.retention_policy` | `2 days 2G` (từ 5.13; trước đó `2 days`) | Giữ log trong 2 ngày và trong 2 G dung lượng [N3][N4] |
| `db.tx_log.preallocate` | `true` | Cấp chỗ trước để giảm phân mảnh [N3] |
| Vị trí | `<NEO4J_HOME>/data/transactions/<database>` | Nên đặt trên thiết bị riêng [N3] |

Xoá file log bằng tay không được hỗ trợ. [N3]

### 4.3 Checkpoint

Checkpoint đẩy mọi cập nhật đang chờ từ bộ nhớ xuống bộ lưu trữ bền, rồi ghi một mục checkpoint vào log đánh dấu transaction cuối đã an toàn. Khi khởi động sau sự cố, những transaction chưa được xác nhận là đã xuống store sẽ được phát lại từ log. [N4]

- Chính sách mặc định `PERIODIC`: checkpoint khi đạt `db.checkpoint.interval.time` = 15 phút hoặc `db.checkpoint.interval.tx` = 100 000 transaction. Các chính sách khác: `VOLUME`, và riêng Enterprise có `CONTINUOUS`, `VOLUMETRIC`. [N4]
- Tốc độ checkpoint bị giới hạn bằng `db.checkpoint.iops.limit` (từ 2025.07 có thêm `db.checkpoint.throughput.limit` tính theo byte/giây) để không tranh I/O với transaction. [N4]
- **Cắt log chỉ xảy ra sau checkpoint**, và một file log chỉ bị cắt khi đã xoay và checkpoint mới nhất nằm ở file sau nó. [N3][N4]

---

## 5. Khoá và isolation

### 5.1 Read committed, bên đọc không lấy khoá

Isolation mặc định là **read committed**; bên đọc không chặn bên ghi trên cùng node hay relationship. Muốn mạnh hơn phải tự lấy khoá ghi tường minh. [N2] Không có mức `REPEATABLE READ` hay `SERIALIZABLE` để bật.

Tài liệu liệt kê ba bất thường [N2]:

| Bất thường | Diễn biến | Cách phòng theo tài liệu |
|---|---|---|
| **Lost update** | Hai transaction cùng đọc `n.count = 5`, cùng ghi 6 | Cypher tự lấy khoá ghi khi vế phải `SET` đọc chính thuộc tính đó (`SET n.count = n.count + 1`); phụ thuộc phức tạp hơn thì **không** |
| **Non-repeatable read** | Đọc cùng một thuộc tính hai lần trong một truy vấn, ra hai giá trị | Đọc một lần, giữ vào biến |
| **Đọc sót / đọc trùng khi quét index** | Thuộc tính bị đổi trong lúc toán tử quét index (như `NodeIndexScan`) đang chạy: phần tử có thể xuất hiện hai lần hoặc không xuất hiện | Lấy khoá tường minh, hoặc thiết kế truy vấn chịu được |

Mẫu lấy khoá tường minh: ghi vào một thuộc tính giả **trước** khi đọc.

```cypher
MATCH (n:Counter {id: $id})
SET n._LOCK_ = true            // lấy khoá ghi trên n, giữ tới hết transaction
WITH n, n.value AS v
SET n.value = v + $delta
REMOVE n._LOCK_
```

So với PostgreSQL: cùng tên "read committed" nhưng PostgreSQL có thêm `REPEATABLE READ` (snapshot) và `SERIALIZABLE` (SSI) để chọn, và có `SELECT … FOR UPDATE`. Ở Neo4j, "ghi vào thuộc tính giả" đóng vai trò của `FOR UPDATE`.

### 5.2 Thao tác nào khoá gì

Theo bảng khoá mặc định của tài liệu [N2]:

| Thao tác | Khoá |
|---|---|
| Thêm/sửa/xoá thuộc tính của node hoặc relationship | Khoá ghi trên phần tử đó |
| Đổi label của node | Khoá node |
| Tạo hoặc xoá relationship | Khoá relationship **và cả hai node đầu mút**: với node thưa là khoá node; với node dày là khoá ngăn-xoá-node kèm khoá relationship |
| Xoá node | Khoá ghi trên node |

Khoá được giữ tới khi transaction kết thúc. `db.lock.acquisition.timeout` mặc định `0`, tức **không có timeout** chờ khoá, và không đổi được lúc đang chạy. [N2]

### 5.3 Deadlock

Neo4j phát hiện deadlock và huỷ một transaction với lỗi `Neo.TransientError.Transaction.DeadlockDetected` (từ 5.25 kèm GQLSTATUS 50N05). Khuyến nghị: thử lại có giới hạn và có nghỉ giữa các lần, cập nhật theo thứ tự nhất quán; `MERGE` có thể lấy khoá không theo thứ tự nên ưu tiên `CREATE` khi được. [N2]

---

## 6. Supernode (node dày)

Một node là **dày** nếu nó **từng** có từ 50 quan hệ trở lên; ngưỡng do `db.relationship_grouping_threshold` quy định. [N2] Chữ "từng" quan trọng: xoá bớt quan hệ không đưa node về trạng thái thưa.

**Ảnh hưởng tới đọc.** Chi phí một hop là bậc của node. Với node thưa trong record format, lọc theo type vẫn phải đi cả chuỗi. Node dày được tổ chức theo nhóm (type, hướng): trong block format là một B+tree riêng cho node, sắp theo type rồi hướng [N1], nên `(celebrity)<-[:FOLLOWS]-()` không phải đọc qua các quan hệ `:POSTED`. Nhưng nếu chính nhóm cần đọc có một triệu phần tử thì vẫn là một triệu phần tử.

**Ảnh hưởng tới ghi.** Nếu mọi lần thêm quan hệ đều lấy khoá độc quyền trên node, một supernode sẽ tuần tự hoá toàn bộ ghi chạm tới nó. Vì vậy với node dày, Neo4j tránh khoá độc quyền trên node: dùng khoá **chia sẻ** (chỉ để ngăn node bị xoá), một cấu trúc đếm bậc cho phép cập nhật đồng thời, chèn quan hệ vào vị trí không tranh chấp lúc commit và chỉ khoá độc quyền các quan hệ lân cận. [N2] Tranh chấp giảm, không biến mất: đổi label hay thuộc tính của chính supernode vẫn cần khoá node.

---

## 7. Query planner và runtime của Cypher

Chuỗi xử lý: chuỗi truy vấn được **parse**; planner (bộ tối ưu) sinh **logical plan** theo trạng thái hiện tại của database; logical plan được chuyển thành **physical plan** để runtime chạy. Planner dùng thống kê như số node theo label, số quan hệ theo type và độ chọn lọc của index. Mỗi toán tử có *Estimated Rows* lấy từ thống kê. [N9] ◇ Chi tiết thuật toán tìm kế hoạch (dạng quy hoạch động IDP) là kiến thức nền, tôi chưa đối chiếu trong đợt này.

`EXPLAIN` in kế hoạch mà không chạy; `PROFILE` chạy và báo số hàng qua từng toán tử cùng mức tương tác với tầng lưu trữ. [N15]

**Lazy và eager.** Phần lớn toán tử đẩy từng hàng lên cha ngay khi có. Toán tử eager (sắp xếp, gộp nhóm) phải gom **toàn bộ** đầu vào trước; đôi khi planner chèn eager để giữ đúng ngữ nghĩa Cypher khi một truy vấn vừa đọc vừa ghi. [N9] Eager trên tập lớn nghĩa là giữ cả tập trong bộ nhớ.

**Ba runtime** [N8]:

| Runtime | Cách chạy | Mặc định ở | Ghi chú |
|---|---|---|---|
| `slotted` | Kéo từng hàng (mô hình iterator), thông dịch, một luồng | Community | Lập kế hoạch nhanh, hợp truy vấn ngắn ít lặp lại |
| `pipelined` | Đẩy theo lô ("morsel") khoảng 100–1000 hàng, các toán tử gộp thành pipeline, phần lớn được biên dịch; một luồng mỗi truy vấn | Enterprise | Hợp tải giao dịch nhiều truy vấn đồng thời |
| `parallel` | Như pipelined nhưng đa luồng | Không mặc định; bật bằng `CYPHER runtime = parallel` | **Chỉ đọc**; cho truy vấn phân tích dài (trên khoảng 500 ms); có thể chậm hơn với truy vấn ngắn và làm giảm thông lượng khi nhiều truy vấn cùng chạy |

Dùng **tham số** thay cho hằng trong truy vấn để kế hoạch được dùng lại thay vì parse và lập kế hoạch lại. [N14]

---

## 8. Cluster: Raft cho từng database

Một cluster là tập server chạy nhiều database; mỗi database có topology riêng gồm **primary** và **secondary**. [N6]

- **Primary** xử lý ghi. Tại một thời điểm chỉ một primary là writer (leader) của database. Leader đẩy ghi **đồng bộ** tới các primary khác và chỉ hoàn tất commit khi đủ thành viên xác nhận. [N6]
- **Raft**: leader xếp thứ tự ghi vào log của database, follower nhân bản. Follower mất liên lạc với leader sẽ ứng cử; thắng khi được đa số bầu; server không bầu cho ứng viên kém cập nhật hơn mình; mỗi database tối đa một leader. Mỗi database là một nhóm Raft riêng, nên một server có thể là leader của database này và follower của database khác. Neo4j tự phân bố vai trò leader cho đều. [N7]
- **Chịu lỗi**: cần `2F + 1` primary để chịu `F` lỗi; ghi còn khả dụng chừng nào đa số primary còn hoạt động. Khuyến nghị tối đa 11 primary. [N6]
- **Secondary** nhận dữ liệu **bất đồng bộ** bằng cách định kỳ kéo transaction mới từ một thành viên thượng nguồn; có thể trễ; tối đa 20 cho mỗi database; mất một secondary chỉ giảm thông lượng đọc. [N6]
- **Bookmark**: client lấy bookmark từ một transaction và gửi kèm transaction sau; chỉ server đã xử lý tới bookmark đó mới chạy nó. Đây là cơ chế đọc-được-cái-mình-ghi. [N6]
- **Định tuyến**: driver lấy routing table (writer, reader, router) và gửi ghi tới leader; với server-side routing, một thành viên nhận lệnh ghi mà không phải leader sẽ chuyển tiếp nội bộ. [N7]

So với PostgreSQL streaming replication: ở đó primary cố định cho cả instance và failover cần công cụ ngoài; ở Neo4j bầu leader là một phần của giao thức và theo từng database. Điểm giống: bản sao phục vụ đọc đều có thể trễ.

---

## 9. Những vấn đề hóc búa

### 9.1 Bộ đếm sai dưới tải đồng thời

**Hiện tượng.** Tồn kho hoặc bộ đếm lượt thích thấp hơn thực tế sau một đợt tải cao; không có lỗi nào được ném ra.

**Nguyên nhân.** Read committed không ngăn lost update. Mẫu "đọc ở một câu lệnh, tính trong ứng dụng, ghi ở câu lệnh sau" để hai transaction cùng đọc giá trị cũ. Cả mẫu trong một câu lệnh cũng hỏng nếu phụ thuộc không trực tiếp, ví dụ `SET n.total = n.a + n.b`: tài liệu nói rõ khoá tự động chỉ áp cho trường hợp vế phải đọc **chính** thuộc tính đang gán. [N2]

**Phát hiện.** Kiểm thử đồng thời: N luồng mỗi luồng tăng M lần, so tổng cuối với `N × M`.

**Xử lý.** Viết `SET n.x = n.x + $d` trong một câu lệnh khi có thể; còn lại dùng mẫu `_LOCK_` ở 5.1. Với bất biến trải trên nhiều node, lấy khoá trên một node "đại diện" theo thứ tự cố định.

**Giới hạn còn lại.** Khoá tường minh tuần tự hoá mọi transaction qua node đó; nếu node đó nóng thì đây là nút cổ chai mới.

### 9.2 Một node nóng kéo chậm cả cluster

**Hiện tượng.** Thông lượng ghi tụt mạnh khi một sự kiện khiến mọi người cùng tạo quan hệ tới một node (sản phẩm đang hot, node `:Country`).

**Nguyên nhân.** Hai cơ chế chồng nhau: (a) tạo quan hệ khoá hai node đầu mút [N2], nên mọi transaction chạm node nóng xếp hàng hoặc tranh chấp; (b) mọi truy vấn đi **qua** node đó phải đọc danh sách quan hệ khổng lồ.

**Hệ thống xử lý tới đâu.** Node dày dùng khoá chia sẻ và chèn không tranh chấp [N2]; block format dùng B+tree theo (type, hướng) [N1]. Chúng giúp ghi song song và giúp lọc theo type, không giúp khi truy vấn cần duyệt chính nhóm lớn.

**Phát hiện.**

```cypher
MATCH (n) WITH n, COUNT { (n)--() } AS deg
WHERE deg > 10000 RETURN labels(n), n.id, deg ORDER BY deg DESC LIMIT 20
```

(chưa chạy; trên đồ thị lớn hãy giới hạn theo label). `PROFILE` cho thấy toán tử mở rộng với số hàng vọt lên tại một bước.

**Xử lý.** Thay node danh mục bằng thuộc tính có index; tách type theo ngữ nghĩa hoặc theo thời gian (`:FOLLOWS_2026`); viết pattern luôn có type và hướng; neo truy vấn từ phía bậc nhỏ; đưa dữ liệu dạng "bảng sự kiện" ra khỏi đồ thị.

### 9.3 Deadlock khi nối chéo

**Hiện tượng.** `DeadlockDetected` xuất hiện từng đợt khi nhiều worker cùng nạp quan hệ.

**Nguyên nhân.** Transaction 1 tạo `(a)-[:R]->(b)` rồi `(c)-[:R]->(d)`; transaction 2 tạo `(c)-[:R]->(d)` trước. Mỗi lần tạo khoá cả hai đầu mút [N2]; thứ tự lấy khoá ngược nhau tạo chu trình chờ. `MERGE` làm tình hình khó đoán hơn vì nó có thể lấy khoá không theo thứ tự. [N2]

**Xử lý.** Sắp lô ghi theo khoá nghiệp vụ trước khi gửi; chia việc cho worker theo phân vùng của node để hai worker không cùng chạm một node; giữ transaction nhỏ; bọc thử lại có giới hạn và có nghỉ. Driver chính thức có hàm transaction tự thử lại lỗi tạm thời. ◇ Chi tiết API driver tôi chưa đối chiếu.

**Lưu ý.** `db.lock.acquisition.timeout` mặc định tắt [N2]: transaction chờ khoá (không phải deadlock) sẽ chờ tới khi bên kia xong. Nên đặt giá trị dương trong production.

### 9.4 Traversal chậm gấp trăm lần sau khi khởi động lại

**Hiện tượng.** Cùng truy vấn: 5 ms lúc bình thường, 800 ms sau restart hoặc khi dữ liệu vượt RAM.

**Nguyên nhân.** Index-free adjacency chỉ bảo đảm **số bước**, không bảo đảm giá mỗi bước. Mỗi con trỏ trỏ tới một trang bất kỳ; trang không có trong page cache là một lần đọc đĩa. Record format làm nặng thêm vì node, quan hệ, thuộc tính ở ba file.

**Hệ thống xử lý tới đâu.** Block format đặt dữ liệu liên quan cạnh nhau để mỗi trang nạp lên hữu ích hơn [N1]; lợi thế hãng công bố lớn nhất chính ở kịch bản thiếu RAM. [N13]

**Phát hiện.** Số page fault của page cache trong `PROFILE` và trong metric; tỷ lệ hit của page cache. ◇ Tên metric cụ thể tôi chưa đối chiếu.

**Xử lý.** Sizing page cache theo quy tắc 1,2 × (store + index native) [N5]; làm ấm cache sau restart bằng các truy vấn đại diện; chỉ trả về thuộc tính cần dùng thay vì cả node. [N14]

### 9.5 Ghi xong đọc không thấy

**Hiện tượng.** API tạo đơn hàng trả 201, lời gọi GET ngay sau đó trả 404.

**Nguyên nhân.** Ghi tới leader và commit khi đa số **primary** xác nhận; đọc được định tuyến tới secondary, vốn kéo log bất đồng bộ và có thể chưa có transaction đó. [N6]

**Xử lý.** Truyền **bookmark** của transaction ghi sang transaction đọc; server chưa tới bookmark sẽ không chạy truy vấn đó. [N6] Trong một session của driver việc này thường tự động; qua hai request HTTP khác nhau của ứng dụng thì bạn phải tự mang bookmark theo. ◇ Hành vi tự động của từng driver tôi chưa đối chiếu.

**Giới hạn.** Bookmark đổi độ trễ lấy tính đúng: truy vấn chờ secondary bắt kịp. Mất đa số primary thì database ngừng nhận ghi dù các secondary vẫn đọc được. [N6]

### 9.6 Ổ đĩa log đầy và recovery kéo dài

**Hiện tượng.** Thư mục `transactions` phình hàng chục GB; sau một lần sập, khởi động lại mất nhiều phút.

**Nguyên nhân.** Log chỉ được cắt **sau** checkpoint và chỉ với file đã xoay nằm trước checkpoint mới nhất. [N3][N4] Một đợt nạp dữ liệu lớn giữa hai checkpoint (mặc định 15 phút hoặc 100 000 transaction [N4]) sinh ra nhiều log chưa cắt được; nếu sập lúc đó, toàn bộ phần sau checkpoint cuối phải phát lại. Chính sách giữ `2 days 2G` cũng giữ log lại có chủ đích cho backup vi sai và cho thành viên cluster bắt kịp. [N3][N4]

**Xử lý.** Đặt log trên thiết bị riêng [N3]; khi nạp lô lớn, chủ động gọi `CALL db.checkpoint()` [N3] hoặc cân nhắc chính sách `VOLUME`/`VOLUMETRIC` [N4]; không đặt `keep_none` trên Enterprise production vì backup vi sai cần log [N3]; không xoá file log bằng tay.

---

## 10. Lab tự chạy

> [!warning] Chưa chạy
> Sandbox của tôi không tải được bản cài Neo4j, nên **toàn bộ** mục này chưa chạy. Kết quả ghi bên dưới là **kỳ vọng theo tài liệu** [N1][N2][N8], không phải quan sát. Chạy trên Neo4j Community (Docker image chính thức) là đủ cho lab 1–3.

**Lab 1 — Format và runtime đang dùng**

```cypher
SHOW DATABASES YIELD name, store;
// Kỳ vọng: Community → "record-aligned-…"; Enterprise mới tạo từ 5.22 → block
EXPLAIN MATCH (n:Person)-[:KNOWS]->(m) RETURN m LIMIT 10;
// Kỳ vọng: phần đầu kế hoạch ghi runtime SLOTTED (Community) hoặc PIPELINED (Enterprise)
```

**Lab 2 — Lost update**

```cypher
CREATE (:Counter {id: 1, a: 0, b: 0, total: 0});
```

Mở hai phiên `cypher-shell`, mỗi phiên `:begin`, rồi cùng chạy:

```cypher
MATCH (c:Counter {id: 1}) RETURN c.a;          // cả hai cùng thấy 0
// ứng dụng tính 0 + 1
MATCH (c:Counter {id: 1}) SET c.a = 1;         // phiên thứ hai chờ khoá
```

`:commit` lần lượt. Kỳ vọng: `c.a = 1`, mất một lần tăng. Lặp lại với `SET c.a = c.a + 1` trong một câu lệnh: kỳ vọng `2`. Lặp lại với mẫu `SET c._LOCK_ = true` đặt **trước** câu đọc: kỳ vọng `2`.

**Lab 3 — Deadlock**

```cypher
CREATE (:P {id: 'a'}), (:P {id: 'b'});
// phiên 1:  :begin   MATCH (x:P {id:'a'}) SET x.t = 1;
// phiên 2:  :begin   MATCH (x:P {id:'b'}) SET x.t = 2;
// phiên 1:           MATCH (x:P {id:'b'}) SET x.t = 1;     // chờ
// phiên 2:           MATCH (x:P {id:'a'}) SET x.t = 2;     // kỳ vọng: DeadlockDetected ở một trong hai phiên
```

**Lab 4 — Node dày**

```cypher
CREATE (h:Hub {id: 1});
CREATE (n:Hub {id: 0}) WITH n
UNWIND range(1, 100000) AS i CREATE (:Leaf {id: i})-[:A]->(n);   // nhiễu: một hub khác
MATCH (h:Hub {id: 1}) UNWIND range(1, 100000) AS i CREATE (h)<-[:A]-(:Leaf {id: -i});
MATCH (h:Hub {id: 1}) CREATE (h)-[:B]->(:Leaf {id: 0});
PROFILE MATCH (:Hub {id: 1})-[:B]->(x) RETURN x;
```

Kỳ vọng: số db hit của bước mở rộng theo `:B` nhỏ, không tỷ lệ với 100 000 quan hệ `:A`, vì node dày được nhóm theo type.

---

## 11. Hiểu lầm thường gặp

> [!question]- "Neo4j là ACID nên không lo bất thường đồng thời?"
> ACID không quy định mức isolation. Neo4j chạy read committed; lost update, non-repeatable read và đọc sót/trùng khi quét index đều được tài liệu nêu rõ. [N2]

> [!question]- "Index-free adjacency nghĩa là traversal luôn nhanh?"
> Nó bảo đảm số bước tỷ lệ với bậc, không phụ thuộc kích thước đồ thị. Giá mỗi bước phụ thuộc trang đó có trong page cache không, và bậc của supernode vẫn là bậc của supernode.

> [!question]- "Block format là mặc định ở mọi bản Neo4j mới?"
> Chỉ ở Enterprise (từ 5.22). Community mặc định aligned. [N1]

> [!question]- "ID của node là khoá ổn định?"
> ID nội bộ gắn với vị trí lưu trữ và có thể đổi khi chuyển format. [N1] Dùng thuộc tính khoá riêng.

> [!question]- "Thêm secondary là tăng khả năng chịu lỗi ghi?"
> Không. Chịu lỗi ghi phụ thuộc số primary (`2F + 1`); secondary chỉ mở rộng đọc. [N6]

> [!question]- "Parallel runtime làm mọi truy vấn nhanh hơn?"
> Nó chỉ cho truy vấn đọc, có lợi với truy vấn phân tích dài trên máy nhiều CPU ít tải đồng thời, và có thể làm chậm truy vấn ngắn. [N8]

> [!question]- "Checkpoint là lúc dữ liệu trở nên bền?"
> Độ bền đến từ transaction log lúc commit. Checkpoint chỉ rút ngắn recovery và cho phép cắt log. [N3][N4]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Vì sao record format đọc được bản ghi node 42 mà không cần index?
> Bản ghi có kích thước cố định nên offset = ID × kích thước. ID chính là địa chỉ. Block format giữ nguyên ý này cho node: offset = 128 B × nodeId. [N1]

> [!question]- Câu 2. Node có 60 quan hệ, xoá còn 10. Nó còn là node dày không?
> Còn. Định nghĩa là "từng có từ 50 quan hệ trở lên". [N2]

> [!question]- Câu 3. `SET n.total = n.a + n.b` chạy đồng thời với một transaction khác đổi `n.a`. Có an toàn không?
> Không bảo đảm. Khoá ghi tự động chỉ được lấy sớm khi vế phải đọc chính thuộc tính đang gán. Cần khoá tường minh bằng cách ghi thuộc tính giả trước khi đọc. [N2]

> [!question]- Câu 4. Cluster có 3 primary và 5 secondary. Hai primary chết. Chuyện gì xảy ra với ghi và đọc?
> Mất đa số primary nên database ngừng nhận ghi. Các secondary và primary còn lại vẫn phục vụ đọc được dữ liệu đã có. [N6]

> [!question]- Câu 5. Vì sao sau khi nạp 50 triệu quan hệ trong 10 phút, thư mục log rất lớn và chưa giảm?
> Chưa có checkpoint nào sau các file log đó (mặc định 15 phút hoặc 100 000 transaction, và checkpoint còn bị giới hạn tốc độ I/O), và chính sách giữ `2 days 2G` cũng giữ log lại. [N3][N4]

> [!question]- Câu 6. Truy vấn 2 hop chạy 3 ms trên máy A (page cache 64 GB) và 400 ms trên máy B (page cache 4 GB), cùng dữ liệu 40 GB. Giải thích.
> Trên B phần lớn trang cần đọc không nằm trong cache; mỗi con trỏ là một lần đọc đĩa ngẫu nhiên. Số bước như nhau, giá mỗi bước khác hàng nghìn lần.

---

## 13. Checklist

- [ ] Biết database đang ở format nào (`SHOW DATABASES YIELD name, store`) và có kế hoạch rời standard/high_limit.
- [ ] Mọi thực thể có thuộc tính khoá riêng với ràng buộc unique; không lưu ID nội bộ ra ngoài.
- [ ] Page cache ≥ kích thước store + index native, có dự phòng tăng trưởng.
- [ ] Mọi mẫu đọc-rồi-ghi đã được rà: một câu lệnh `SET x = x + d`, hoặc khoá tường minh.
- [ ] `db.lock.acquisition.timeout` có giá trị dương; ứng dụng thử lại `DeadlockDetected` có giới hạn.
- [ ] Đã đo top node theo bậc và có phương án cho supernode.
- [ ] Ứng dụng truyền bookmark giữa ghi và đọc khi cần đọc-được-cái-mình-ghi.
- [ ] Số primary là số lẻ ≥ 3; log nằm trên thiết bị riêng; có cảnh báo dung lượng log.
- [ ] Truy vấn dùng tham số; `PROFILE` các truy vấn nóng sau mỗi thay đổi mô hình.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi]]
- Bài trước: [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|GR-01]]. Bài tiếp theo: [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|GR-03]] về đồ thị trên PostgreSQL, đồ thị phân tán và Zanzibar.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Bốn format; block mặc định Enterprise từ 5.22, aligned cho Community; standard/high_limit deprecated từ 5.23, bản LTS cuối dự kiến 11/2026; bố cục block (128 B, hai record 64 B, các store tràn, B+tree cho node dày); giới hạn block và aligned; record format là cấu trúc giống danh sách liên kết; đổi format offline và có thể đổi ID | N1 |
| Read committed; ba bất thường; khoá tự động cho `SET n.p = n.p + 1`; mẫu `_LOCK_`; bảng khoá theo thao tác; node dày từ 50 quan hệ và `db.relationship_grouping_threshold`; khoá chia sẻ cho node dày; `db.lock.acquisition.timeout` mặc định 0; `DeadlockDetected`, GQLSTATUS 50N05 từ 5.25; khuyến nghị về `MERGE` | N2 |
| Transaction log: vai trò, vị trí, xoay 256 MiB, giữ `2 days 2G` từ 5.13, preallocate, không xoá tay, `db.checkpoint()`; cắt log sau checkpoint | N3 |
| Checkpoint: vai trò, bốn chính sách, 15 phút / 100 000 transaction, giới hạn IOPS và throughput (2025.07), điều kiện cắt log | N4 |
| `server.memory.pagecache.size`, nội dung page cache, heuristic khi không đặt, quy tắc 1,2×, `memory-recommendation` | N5 |
| Primary/secondary, ghi đồng bộ tới primary, `2F + 1`, tối đa 11 primary và 20 secondary, secondary kéo log bất đồng bộ, bookmark | N6 |
| Raft: leader xếp thứ tự log, bầu cử theo đa số, không bầu ứng viên kém cập nhật, mỗi database một nhóm Raft, cân bằng leader; routing table và server-side routing | N7 |
| Ba runtime, mặc định theo edition, kích thước morsel, parallel chỉ đọc và ngưỡng khoảng 500 ms | N8 |
| Parse → logical plan → physical plan; thống kê dùng cho planner; Estimated Rows; lazy và eager | N9 |
| Đánh số theo lịch từ 2025.01; Cypher 5 đóng băng, Cypher 25 mặc định trong `neo4j.conf` từ 2026.02 | N10 |
| Bản mới nhất 2026.11.0; nhánh 5.26.x còn phát hành; nhắc tới "2026.LTS" | N11 |
| Java 21 từ 2025.01, Java 25 từ 2025.10; block mặc định cho Enterprise ở 5.26; bỏ discovery service v1 | N12 |
| Block format beta ở 5.14; số liệu 40% / 70% trên đồ thị 180 GB | N13 (benchmark của hãng) |
| Dùng tham số để tái sử dụng kế hoạch; đặt cận trên cho pattern độ dài biến đổi; chỉ trả thuộc tính cần | N14 |
| `EXPLAIN` không chạy truy vấn; `PROFILE` chạy và báo số hàng, mức tương tác với tầng lưu trữ | N15 |
| ◇ Bố cục trường của bản ghi node/relationship/property; ID được cấp lại sau khi xoá | Sách *Graph Databases* (Robinson, Webber, Eifrem) và kiến thức nền, **chưa đối chiếu tài liệu hiện hành** |
| ◇ Thuật toán IDP của planner; tên metric page cache; hành vi tự động của driver với bookmark và thử lại | Kiến thức nền, **chưa đối chiếu trong đợt này** |
| Mọi kết quả ở mục 10 | **Chưa chạy**; kỳ vọng theo N1, N2, N8 |

### Danh mục nguồn

- **N1** — Neo4j Operations Manual, *Store formats*: https://neo4j.com/docs/operations-manual/current/database-internals/store-formats/
- **N2** — Neo4j Operations Manual, *Concurrent data access*: https://neo4j.com/docs/operations-manual/current/database-internals/concurrent-data-access/
- **N3** — Neo4j Operations Manual, *Transaction logging*: https://neo4j.com/docs/operations-manual/current/database-internals/transaction-logs/
- **N4** — Neo4j Operations Manual, *Checkpointing and log pruning*: https://neo4j.com/docs/operations-manual/current/database-internals/checkpointing/
- **N5** — Neo4j Operations Manual, *Memory configuration*: https://neo4j.com/docs/operations-manual/current/performance/memory-configuration/
- **N6** — Neo4j Operations Manual, *Clustering — Introduction*: https://neo4j.com/docs/operations-manual/current/clustering/introduction/
- **N7** — Neo4j Operations Manual, *Clustering — Leadership, routing*: https://neo4j.com/docs/operations-manual/current/clustering/setup/routing/
- **N8** — Neo4j Cypher Manual, *Runtime concepts*: https://neo4j.com/docs/cypher-manual/current/planning-and-tuning/runtimes/concepts/
- **N9** — Neo4j Cypher Manual, *Understanding execution plans*: https://neo4j.com/docs/cypher-manual/current/planning-and-tuning/execution-plans/
- **N10** — Neo4j Operations Manual, *Introduction*: https://neo4j.com/docs/operations-manual/current/introduction/
- **N11** — Neo4j release notes: https://neo4j.com/release-notes/database/neo4j-2026-08-1/ · https://neo4j.com/release-notes/database/page/2/
- **N12** — Neo4j Upgrade and Migration Guide, *Changes from 5.26 LTS to 2025.01 and later*: https://neo4j.com/docs/upgrade-migration-guide/current/version-2025-2026/upgrade/
- **N13** — Neo4j blog, *Try Neo4j's next-gen graph-native store format*: https://neo4j.com/blog/developer/neo4j-graph-native-store-format/
- **N14** — Neo4j Cypher Manual, *Query tuning*: https://neo4j.com/docs/cypher-manual/current/planning-and-tuning/query-tuning/
- **N15** — Neo4j Cypher Manual, *Execution plans and query tuning*: https://neo4j.com/docs/cypher-manual/current/planning-and-tuning/

> Lưu ý trung thực: (1) **Không có lab nào của bài này được chạy**: sandbox không tải được Neo4j. Mọi "kỳ vọng" ở mục 10 cần bạn tự kiểm. (2) Kích thước từng byte của bản ghi trong record format (các con số 9/15 byte cho node, 33/34 byte cho relationship, 41 byte cho property thường được trích) **không** được đưa vào bài vì tôi không mở được nguồn chính thức hiện hành xác nhận; bài viết Knowledge Base liên quan đã chuyển hướng sang cổng hỗ trợ. (3) Trang checkpoint của tài liệu tự mâu thuẫn một chỗ: phần mô tả chính sách PERIODIC nói kiểm tra mỗi 10 phút, còn bảng thiết lập ghi `db.checkpoint.interval.time` mặc định 15 phút; bài dùng giá trị trong bảng. (4) Tôi không xác nhận được bản nào mang nhãn LTS của năm 2026. (5) Cách Neo4j bảo đảm bên đọc không thấy dữ liệu chưa commit ở mức cấu trúc dữ liệu (đa phiên bản hay cơ chế khác) không được tài liệu vận hành mô tả; bài không khẳng định gì về điểm này. (6) Mô tả khoá cho node dày lấy từ một trang tài liệu duy nhất [N2] và được diễn đạt lại; chi tiết cài đặt có thể khác giữa record và block format.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|GR-01 Mô hình và truy vấn đồ thị: property graph, RDF, và vì sao join sâu thì đắt]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|GR-03 Đồ thị không cần graph database, đồ thị phân tán, và phân quyền kiểu Zanzibar]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|SRCH-05 Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
