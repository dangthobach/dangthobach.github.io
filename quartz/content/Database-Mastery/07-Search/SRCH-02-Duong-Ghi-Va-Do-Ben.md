---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, search, elasticsearch, opensearch, lucene, translog, refresh, flush, durability, replication, sequence-number, learning]
aliases: [Elasticsearch write path, translog, refresh vs flush, near real-time search, global checkpoint, in-sync copies, segment replication]
---

# SRCH-02 — Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản

> **Bài này dành cho ai?** Bạn hiểu WAL, checkpoint và `synchronous_commit` của PostgreSQL, và muốn biết Elasticsearch/OpenSearch làm những việc tương ứng thế nào: một lệnh index đi qua những đâu, lúc nào tìm thấy được, lúc nào mới thật sự bền, và điều gì mất khi một node chết.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search. Bài này dựa trên khái niệm segment và commit point ở [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao doc vừa index xong (đã nhận `201`) lại chưa tìm thấy bằng `_search`, nhưng `GET` theo `_id` thì thấy?
> 2. Refresh và flush khác nhau ở đâu? Cái nào làm doc tìm được, cái nào làm doc bền?
> 3. Translog được `fsync` khi nào, trên những bản sao nào, trước hay sau khi trả lời client?
> 4. Sequence number, primary term, local checkpoint và global checkpoint dùng để làm gì?
> 5. Node giữ primary chết ngay sau khi trả lời. Lệnh ghi đó còn không? Trong điều kiện nào thì mất?
> 6. Segment replication và remote-backed storage của OpenSearch thay đổi phần nào của mô hình?

> [!summary] TL;DR (8 dòng)
> 1. Lệnh ghi vào **indexing buffer** của Lucene và được nối vào **translog**. Hai việc này độc lập với việc doc có tìm được hay chưa. [T1]
> 2. **Refresh** (mặc định mỗi giây, và chỉ khi shard có tìm kiếm trong 30 giây gần nhất) biến buffer thành segment mới nằm trong page cache: **tìm được nhưng chưa bền**. [N1][E1]
> 3. **Flush** = Lucene commit (fsync các segment, ghi `segments_N`) + mở translog thế hệ mới. Tự chạy khi translog chưa commit đạt `10 GB`. [T1]
> 4. Mặc định `index.translog.durability = request`: translog được **fsync trên primary và mọi replica được cấp phát trước khi trả lời**. Đặt `async` thì fsync mỗi 5 giây và có thể mất ghi đã xác nhận. [T1]
> 5. Nhân bản theo mô hình **primary-backup**: primary thực thi trước rồi gửi song song cho **mọi** bản trong *in-sync set*; không dùng quorum. [R1]
> 6. Mỗi thao tác mang cặp **(primary term, sequence number)**. *Global checkpoint* là mức mà mọi bản in-sync đều đã có; phía trên nó có thể bị rollback sau failover. [S1]
> 7. `wait_for_active_shards` mặc định là 1 và chỉ là **kiểm tra trước khi ghi**, không phải bảo đảm đã nhân bản. [C1]
> 8. OpenSearch có thêm **segment replication** (replica chép file segment thay vì index lại) và **remote-backed storage** (translog và segment đẩy lên kho ngoài). [OS1][OS2]

---

## 0. Ẩn dụ: quầy nhận hàng của một nhà kho

| Ở nhà kho | Trong shard |
|---|---|
| Hàng mới đặt tạm ở bàn nhận, chưa lên kệ | Indexing buffer (heap) |
| Mỗi kiện được ghi một dòng vào **sổ nhận hàng**, ký xong mới đưa biên nhận cho khách | Translog, fsync trước khi trả lời |
| Mỗi phút nhân viên xếp hàng từ bàn lên **kệ trưng bày** để khách tìm thấy | Refresh |
| Cuối ca **kiểm kê có niêm phong**, sau đó sổ nhận hàng cũ được cất đi | Flush (Lucene commit), translog thế hệ mới |
| Mất điện: kệ trưng bày chưa niêm phong coi như không tin được, dựng lại từ lần kiểm kê cuối + sổ nhận hàng | Khôi phục = commit point gần nhất + phát lại translog |
| Kho chi nhánh nhận bản sao từng kiện và cũng ghi sổ rồi mới báo về | Replica index lại và fsync translog |

---

## 1. Toàn cảnh một lệnh ghi

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Tài liệu Elasticsearch tôi đối chiếu là bản hiện hành (dòng 9.x; release notes có 9.5.x và 9.6.0). Bài blog về sequence number là của năm 2017 (bản 6.0) và được dùng cho **khái niệm**, không cho con số.
> - OpenSearch: bản mới nhất 3.10.1; hai trang tài liệu tôi đọc được là của nhánh 3.4 và 3.5 (trang 3.5 tự ghi là không còn được bảo trì), nội dung về segment replication và remote store có từ 2.x.
> - Mặc định nêu trong bài là của **Elasticsearch**, trừ khi ghi rõ OpenSearch. Hai hệ chung gốc nên tên thiết lập `index.translog.*`, `index.refresh_interval` phần lớn trùng ◇, nhưng tôi không đối chiếu từng mặc định bên OpenSearch.

Một lệnh `PUT orders/_doc/1001` đi qua ba chặng [R1]:

1. **Điều phối.** Node nhận request tính ra shard đích từ giá trị routing (mặc định là `_id`), rồi chuyển lệnh tới node đang giữ **primary** của shard đó. Với index tạo từ 9.4, công thức là `hash(_routing) % number_of_shards`. [E1]
2. **Primary.** Kiểm tra cấu trúc lệnh; thực thi cục bộ; gửi song song tới mọi bản trong in-sync set; chờ tất cả trả lời; trả lời client.
3. **Replica.** Mỗi bản thực thi lại lệnh trên Lucene của chính nó.

Ba chặng lồng nhau: thời gian sống của chặng trước bao trùm chặng sau, nên một lệnh ghi chỉ nhanh bằng bản sao chậm nhất. [R1]

Phần còn lại của bài mổ từng chặng.

---

## 2. Bên trong một shard: buffer, translog, refresh, flush

![[Database-Mastery/assets/dbm-srch-02-duong-ghi-mot-shard.svg]]

### 2.1 Bước ghi

Trên một bản sao shard, thứ tự là:

1. **Lucene index doc vào buffer.** Doc được phân tích (analyzer), các cấu trúc inverted index, doc values, stored fields được dựng dần trong bộ nhớ. Nếu lệnh có `_id` chỉ định, trước đó phải tra xem `_id` đã tồn tại chưa để quyết định là tạo mới hay thay thế. [E6]
2. **Nối thao tác vào translog.** Translog ghi lại mọi thao tác index và delete **sau khi Lucene đã xử lý nhưng trước khi lệnh được xác nhận**. [T1]
3. **fsync translog** (với `durability = request`).

Vì sao cần translog khi đã có Lucene? Thay đổi của Lucene chỉ xuống đĩa một cách bền vững ở **Lucene commit**, và commit quá đắt để làm cho từng thao tác. Translog là sổ nối đuôi rẻ tiền bù cho khoảng giữa hai commit. [T1] Vai trò giống WAL của PostgreSQL, với hai khác biệt đáng nhớ:

| | WAL của PostgreSQL | Translog |
|---|---|---|
| Ghi cái gì | Thay đổi vật lý ở mức trang (kèm ảnh cả trang sau checkpoint) ◇ | **Thao tác logic**: toàn bộ doc được index, hoặc lệnh delete |
| Thứ tự so với thay đổi dữ liệu | Ghi log **trước** khi trang dữ liệu được phép xuống đĩa (write-ahead) | Ghi **sau** khi Lucene xử lý xong, trước khi xác nhận |
| Phát lại | Áp lại thay đổi lên trang | Index lại doc từ đầu (phân tích lại) |

Thứ tự "Lucene trước, translog sau" có lý do: Lucene có thể từ chối doc (ví dụ giá trị keyword quá dài [R1]); ghi translog sau giúp sổ chỉ chứa thao tác chắc chắn áp dụng được.

### 2.2 Refresh: tìm được

Doc trong buffer chưa nằm trong segment nào nên truy vấn không thấy. **Refresh** ghi buffer thành một segment mới và mở nó cho tìm kiếm. Segment đó được ghi vào **filesystem cache** trước (rẻ), việc đẩy xuống đĩa để sau (đắt). Lucene cho phép mở segment mới mà không cần commit đầy đủ; đó là nền của *near real-time search*. [N1]

- Mặc định refresh mỗi **1 giây**. [N1][E1]
- **Search idle**: nếu không đặt `refresh_interval` tường minh, shard không nhận lệnh search hay get nào trong `index.search.idle.after` = **30s** sẽ ngừng refresh nền; lệnh search đầu tiên chạm vào shard đó sẽ kích hoạt refresh. Đặt `refresh_interval` tường minh là tắt hành vi này. [E1]
- `-1` tắt refresh định kỳ. [E1]

Mỗi refresh tạo một segment. Refresh dày nghĩa là nhiều segment nhỏ, kéo theo merge (xem SRCH-01, mục 8.3).

### 2.3 Flush: bền nhờ segment

**Flush** = thực hiện một Lucene commit + bắt đầu một thế hệ translog mới. [T1] Lucene commit fsync mọi file segment chưa bền và ghi file `segments_N` mới liệt kê tập segment hợp lệ. Sau đó các thao tác trước commit không cần nằm trong translog nữa.

Flush tự chạy để translog không lớn tới mức làm khôi phục chậm: `index.translog.flush_threshold_size` mặc định **10 GB**, và tài liệu ghi translog không bao giờ vượt 1% dung lượng đĩa. [T1] API flush thủ công tồn tại nhưng hiếm khi cần.

### 2.4 Bảng trạng thái

| Sau sự kiện | Doc nằm ở đâu | `_search` thấy? | Sống sót khi tiến trình chết? | Sống sót khi mất điện? |
|---|---|---|---|---|
| Lucene index + translog đã ghi (chưa fsync) | Buffer + page cache | Không | Có (page cache còn) | **Không** |
| Translog đã fsync | Buffer + đĩa (translog) | Không | Có | Có (phát lại translog) |
| Refresh | Segment trong page cache + translog | **Có** | Có | Có, nhờ translog |
| Flush | Segment đã fsync + commit point | Có | Có | Có, nhờ chính segment |

Hai cột giữa là hai trục **độc lập**: refresh quyết định *tìm được*, fsync translog quyết định *bền*. Nhầm hai trục này là nguồn gốc của phần lớn hiểu lầm về Elasticsearch.

### 2.5 Khôi phục sau sự cố

Mở commit point gần nhất (tập segment đã fsync), rồi phát lại mọi thao tác trong translog có sau commit đó. Segment đã refresh nhưng chưa nằm trong commit point nào bị bỏ. Lab 1 cho thấy đúng điều này ở tầng Lucene: bản sao thư mục chụp sau refresh **không mở được** vì chưa có `segments_N`.

### 2.6 Hai mức durability

`index.translog.durability` [T1]:

| Giá trị | fsync khi nào | Trả lời client khi nào | Mất gì khi sự cố |
|---|---|---|---|
| `request` (mặc định) | Sau mỗi request | Sau khi translog đã fsync trên primary **và mọi replica được cấp phát** | Không mất ghi đã xác nhận (trên bản sao đó) |
| `async` | Mỗi `index.translog.sync_interval` (mặc định `5s`, tối thiểu `100ms`) | Ngay, không chờ fsync | Mọi ghi đã xác nhận kể từ lần fsync gần nhất |

Lưu ý đơn vị là **request**, không phải doc: một bulk 5000 doc chỉ fsync một lần cho mỗi shard nó chạm tới. Đây là lý do bulk nhanh hơn hẳn 5000 lệnh lẻ.

So với PostgreSQL: `request` tương ứng `synchronous_commit = on` cộng nhân bản đồng bộ tới mọi standby; `async` tương ứng `synchronous_commit = off`.

---

## 3. Nhân bản: primary-backup và in-sync set

![[Database-Mastery/assets/dbm-srch-02-nhan-ban-checkpoint.svg]]

### 3.1 Mô hình

Elasticsearch dùng mô hình **primary-backup** dựa trên bài báo PacificA của Microsoft Research. [R1] Mỗi *replication group* (mọi bản sao của một shard) có một primary; mọi lệnh ghi đi qua primary.

**In-sync set** là tập các bản sao được bảo đảm đã xử lý mọi thao tác đã xác nhận. Tập này do **master** duy trì, không phải primary tự quyết. Primary phải gửi thao tác tới **mọi** bản trong tập. [R1]

Điểm khác với hệ quorum (Raft, Cassandra `QUORUM`): không có "đa số là đủ". Hoặc một bản sao nhận được thao tác, hoặc nó bị **loại khỏi in-sync set** trước khi lệnh được xác nhận. Nhờ vậy chỉ cần **hai** bản sao đã chịu được một lỗi, trong khi hệ quorum cần ba [R1]; cái giá là một bản chậm làm chậm cả nhóm.

### 3.2 Xử lý lỗi [R1]

- **Replica lỗi hoặc không trả lời.** Primary yêu cầu master loại bản đó khỏi in-sync set, và **chỉ trả lời client sau khi master xác nhận** việc loại. Master sau đó cho dựng một bản sao mới ở node khác.
- **Primary lỗi.** Node giữ nó báo master; lệnh đang dở chờ (mặc định tới một phút) cho master thăng một replica trong in-sync set lên làm primary rồi được chuyển tới primary mới.
- **Primary cũ bị cô lập.** Khi nó gửi thao tác cho replica, replica từ chối vì đã biết có primary mới hơn. Primary cũ hỏi lại master, biết mình đã bị thay và chuyển lệnh sang primary mới.
- **Không còn replica nào.** Primary tiếp tục nhận ghi một mình. Vì chính master là bên loại các bản khác, master biết đây là bản tốt duy nhất và sẽ không thăng một bản lỗi thời. Ghi đã xác nhận không mất *vì lý do nhân bản*, nhưng lúc này chỉ còn một bản vật lý.

### 3.3 Sequence number, primary term, checkpoint

Để hai bản sao so được lịch sử với nhau, mỗi thao tác mang hai số [S1]:

- **Primary term**: bộ đếm tăng mỗi lần một primary mới được thăng; lưu trong cluster state nên mọi node thống nhất. Khi hai lịch sử mâu thuẫn, term cao hơn thắng.
- **Sequence number** (`_seq_no`): primary gán cho từng thao tác, tăng dần, trước khi gửi cho replica.

Từ đó có hai mốc:

- **Local checkpoint** (mỗi bản sao tự giữ): số lớn nhất mà *mọi* thao tác có số nhỏ hơn hoặc bằng nó đều đã được xử lý trên bản đó. Trong hình, Replica B đã có thao tác 6 nhưng thiếu 5 nên local checkpoint dừng ở 4. Replica gửi local checkpoint về primary trong mỗi lần xác nhận ghi.
- **Global checkpoint** (primary tính): số lớn nhất mà mọi bản in-sync đều đã xử lý. Primary gửi giá trị này cho các bản khác kèm theo lệnh ghi kế tiếp.

**Bất biến:** mọi thao tác có số ≤ global checkpoint nằm trong lịch sử của mọi bản đang hoạt động và giống hệt nhau. Thao tác phía trên có thể chưa tới đủ các bản và **có thể bị rollback**. [S1]

Công dụng:

1. **Đồng bộ lại sau failover.** Primary mới và các replica chỉ so phần lịch sử **phía trên** global checkpoint thay vì toàn bộ. Primary cũ quay lại sẽ bỏ các thao tác thuộc term cũ mà primary mới không có, và nhận các thao tác term mới nó còn thiếu. [S1]
2. **Khôi phục theo thao tác.** Replica vắng mặt một lúc báo global checkpoint cuối cùng nó biết; primary chỉ phát lại phần sau đó thay vì chép toàn bộ file segment. Nếu lịch sử cần thiết không còn được giữ thì quay về chép file. [S1] Ở các bản hiện hành, lịch sử này được giữ bằng **soft deletes** trong Lucene và *retention lease* (hết hạn sau 12h) chứ không phải bằng translog; chi tiết ở SRCH-01 mục 6. Bài blog 2017 mô tả cơ chế giữ bằng translog của thời 6.0.
3. **Optimistic concurrency.** `_seq_no` và `_primary_term` được trả về trong response của index và GET; gửi lại chúng qua `if_seq_no` và `if_primary_term` thì lệnh ghi chỉ thành công nếu doc chưa đổi từ lúc bạn đọc. [OC]

### 3.4 `wait_for_active_shards` không phải quorum

Tham số này mặc định là **1** (chỉ cần primary đang hoạt động); có thể đặt `all` hoặc một số tới `number_of_replicas + 1`, qua request hoặc qua `index.write.wait_for_active_shards`. Tài liệu nói rõ kiểm tra này diễn ra **trước khi** thao tác ghi bắt đầu và không loại trừ hoàn toàn khả năng nhân bản thất bại sau đó. [C1]

Con số cho biết thực tế là trường `_shards` trong response: `total` (số bản sao thao tác cần chạy trên), `successful`, `failed`. [C1] Một response `201` với `"_shards": {"total": 2, "successful": 1}` nghĩa là lệnh đã bền trên **một** bản.

---

## 4. Đường đọc và tính "gần thời gian thực"

- **Search** chỉ thấy segment đã refresh. Độ trễ tối đa bình thường là một chu kỳ refresh.
- **GET theo `_id`** là *real-time* ◇: nó thấy doc vừa ghi dù chưa refresh. Vì vậy `GET orders/_doc/1001` ngay sau khi index trả về doc, trong khi `_search` thì chưa.
- Tham số `refresh` của lệnh ghi [RF][C1]:

| Giá trị | Hành vi | Chi phí |
|---|---|---|
| `false` (mặc định) | Không làm gì; doc hiện ra ở lần refresh kế tiếp | Không |
| `wait_for` | Không ép refresh; **chờ** lần refresh định kỳ kế tiếp rồi mới trả lời | Độ trễ tới một chu kỳ refresh; nếu refresh bị tắt (`-1`) thì chờ vô hạn |
| `true` | Refresh ngay các shard liên quan (cả primary lẫn replica) | Sinh segment tí hon, tốn ở cả lúc index, lúc search và lúc merge |

Với `wait_for`, mỗi shard chỉ giữ được `index.max_refresh_listeners` = 1000 request đang chờ; vượt quá thì request mới hành xử như `true` và response có `"forced_refresh": true`. Một bulk chỉ chiếm một chỗ cho mỗi shard nó chạm tới. [RF]

- Một lệnh đọc có thể thấy thay đổi **trước khi** lệnh ghi được xác nhận, vì primary index cục bộ trước rồi mới nhân bản. [R1]

---

## 5. OpenSearch: segment replication và remote-backed storage

Mọi thứ ở trên là *document replication*: mỗi replica **index lại** từng doc, tức trả lại toàn bộ chi phí CPU của phân tích và dựng segment. OpenSearch vẫn mặc định như vậy, và thêm hai lựa chọn.

**Segment replication** [OS1]: primary index một lần rồi **chép file segment** sang replica. Replica đồng bộ khi primary refresh. Replica vẫn ghi translog cục bộ và chỉ trả lời sau khi đã ghi. Bật bằng `index.replication.type: SEGMENT` lúc tạo index (bật cho index có sẵn đòi reindex). Được: thông lượng index cao hơn, replica tốn ít CPU và RAM hơn; mất: tốn băng thông hơn, replica **trễ hơn primary** và độ trễ tăng theo số replica. Tài liệu ghi rõ `refresh=wait_for` và `refresh=true` **không được hỗ trợ** ở chế độ này; cần đọc mạnh thì dùng Get/Multi-get (được định tuyến tới primary). Trong chính benchmark của tài liệu, cấu hình 9 replica cho thông lượng **thấp hơn** document replication và có tỷ lệ lỗi do backpressure.

**Remote-backed storage** (từ 2.10) [OS2]: translog của mỗi lệnh ghi được tải lên một kho ngoài (ví dụ object storage); segment được tải lên sau refresh, flush, merge; replica lấy segment từ kho đó. Lệnh ghi **không** được gửi tới replica; thay vào đó có bước kiểm tra primary term để một primary bị cô lập tự thất bại. Với `index.translog.durability = request`, dữ liệu khôi phục được tới lệnh ghi đã xác nhận cuối cùng **bất kể số replica**. Đây là thiết lập cấp cluster, chỉ bật được lúc khởi tạo. Đánh đổi: mỗi lệnh ghi trả thêm độ trễ tải lên; benchmark trong tài liệu có trường hợp thông lượng giảm 45% ở mức ít client và tăng ở mức nhiều client.

Elasticsearch bản tự vận hành không có hai chế độ này ◇ (kiến trúc tách lưu trữ của Elastic nằm ở sản phẩm serverless, tôi không đối chiếu trong bài).

---

## 6. Điều gì mất khi node chết

Giả sử index có 1 primary + 1 replica, `durability = request`, trừ khi ghi khác.

| Tình huống | Ghi đã xác nhận | Ghi chưa xác nhận | Ghi chú |
|---|---|---|---|
| Tiến trình của node giữ primary bị kill | **Còn**: replica in-sync được thăng, nó đã fsync translog trước khi primary trả lời | Có thể còn hoặc mất; client nên gửi lại (cần idempotent) | [T1][R1] |
| Cả hai node mất điện cùng lúc | **Còn**: translog đã fsync trên cả hai; khởi động lại phát lại | Mất nếu chưa fsync | Giả định đĩa tôn trọng fsync |
| Như trên nhưng `durability = async` | **Mất tới ~5 giây** ghi đã xác nhận | Mất | [T1] |
| `number_of_replicas = 0`, đĩa của node hỏng hẳn | **Mất toàn bộ shard** | — | Một bản vật lý duy nhất [R1] |
| Replica đã bị loại khỏi in-sync set (`successful: 1`), sau đó đĩa primary hỏng | **Mất** các ghi từ lúc replica bị loại; master không thăng bản lỗi thời nên shard chuyển sang đỏ thay vì âm thầm lùi dữ liệu | — | [R1] |
| Primary bị cô lập mạng, vẫn nhận ghi | Lệnh không được xác nhận vì replica từ chối; nhưng lệnh **đọc** trên primary đó có thể đã thấy doc | Bị bỏ khi primary cũ đồng bộ lại | *Dirty read*, mục 7.3 [R1] |
| Chỉ doc đã refresh, chưa flush; tiến trình chết | Còn (translog) | — | Segment chưa commit bị bỏ, dựng lại từ translog |

Kết luận thực dụng: với mặc định, ghi **đã xác nhận trên đủ bản sao** là bền. Các lỗ hổng thật nằm ở (a) `async`, (b) chạy không replica, (c) không đọc `_shards` trong response, (d) coi kết quả đọc là bằng chứng ghi đã bền.

---

## 7. Những vấn đề hóc búa

### 7.1 "Đã ghi xong mà tìm không thấy"

**Hiện tượng.** Test tích hợp index một doc rồi search ngay, lúc đỗ lúc trượt. Người dùng lưu xong quay về trang danh sách không thấy bản ghi mới.

**Nguyên nhân.** Doc đang ở buffer, chưa có segment. Tệ hơn với *search idle*: shard không ai search trong 30 giây đã ngừng refresh nền, nên lệnh search đầu tiên sau một quãng lặng phải kích hoạt refresh. [E1]

**Hệ thống xử lý tới đâu.** Real-time GET cho đọc theo `_id`; `refresh=wait_for` cho đọc-sau-ghi qua search. Không có cách nào làm search thấy ngay mà không trả giá refresh.

**Phát hiện.** `GET <index>/_stats/refresh` (số lần và tổng thời gian refresh), so thời điểm ghi và thời điểm tìm.

**Xử lý thực tế.** (1) Màn hình "vừa lưu xong" đọc theo `_id`, hoặc hiển thị từ dữ liệu client vừa gửi. (2) Luồng thật sự cần search thấy ngay: `refresh=wait_for` trên lệnh ghi cuối cùng của thao tác, gom nhiều doc vào một bulk. (3) Test: gọi `POST <index>/_refresh` một lần sau khi nạp dữ liệu, không rải `refresh=true` vào code sản phẩm. (4) Đừng hạ `refresh_interval` xuống dưới 1 giây để "chữa".

### 7.2 "Đã xác nhận mà vẫn mất"

**Hiện tượng.** Sau một sự cố hạ tầng, vài nghìn doc đã nhận `201` không còn.

**Nguyên nhân khả dĩ theo cơ chế.** (a) `index.translog.durability = async` được đặt để tăng tốc nạp dữ liệu rồi quên trả lại: mất tới một `sync_interval`. [T1] (b) `number_of_replicas = 0` trong lúc nạp ban đầu (đúng như khuyến nghị tăng tốc [E6]) và node hỏng trước khi bật lại replica. (c) Replica đã rời in-sync set, response có `successful: 1` nhưng ứng dụng không đọc.

**Giới hạn.** `wait_for_active_shards=all` chỉ kiểm tra **trước** khi ghi. [C1] Không có chế độ "chỉ xác nhận khi N bản đã fsync" ngoài chính in-sync set.

**Phát hiện.** `GET <index>/_settings?include_defaults=true` (tìm `durability`), `GET _cluster/health` (yellow = thiếu replica), ghi log `_shards.successful` phía ứng dụng.

**Xử lý.** Coi `async` và `replicas=0` là cấu hình **tạm**, có bước trả lại trong cùng một kịch bản; cảnh báo khi cluster yellow kéo dài; với dữ liệu không dựng lại được từ nguồn khác thì đặt `index.write.wait_for_active_shards` lớn hơn 1 để lệnh ghi **bị từ chối** thay vì chạy một mình. Và nguyên tắc nền: search engine không nên là bản ghi gốc duy nhất.

### 7.3 Dirty read: đọc được thứ sẽ không bao giờ được xác nhận

**Hiện tượng.** Một client đọc thấy doc D; ít lâu sau D biến mất dù không ai xoá.

**Nguyên nhân.** Primary index cục bộ **trước** khi nhân bản. Một primary bị cô lập chỉ phát hiện ra khi liên lạc với replica hoặc master; trong khoảng đó, lệnh đọc trên chính node ấy có thể thấy thao tác mà sau này bị bỏ khi primary cũ đồng bộ lại theo lịch sử của primary mới. [R1]

**Hệ thống xử lý tới đâu.** Các node ping master mỗi giây và từ chối index khi không biết master nào, giới hạn cửa sổ này. [R1] Nó không bị loại bỏ hoàn toàn.

**Xử lý.** Đừng dùng kết quả search làm điều kiện cho quyết định cần chính xác tuyệt đối (trừ tiền, cấp quyền). Quyết định đó đọc từ database gốc. Lệnh ghi có điều kiện thì dùng `if_seq_no`/`if_primary_term`. [OC]

### 7.4 Một bản sao chậm kéo chậm mọi lệnh ghi

**Hiện tượng.** p99 của bulk tăng vọt khi một node bị GC dài hoặc đĩa chậm, dù các node khác rảnh.

**Nguyên nhân.** Primary chờ **mọi** bản trong in-sync set, không chờ đa số. [R1] Hệ quorum che được một node chậm; primary-backup thì không.

**Hệ thống xử lý tới đâu.** Bản sao lỗi hẳn thì bị loại khỏi in-sync set; bản sao *chậm nhưng còn sống* thì không.

**Phát hiện.** `GET _nodes/hot_threads`, `GET _cat/thread_pool/write?v` (queue, rejected) theo từng node, so độ trễ ghi theo node giữ replica.

**Xử lý.** Đồng đều phần cứng giữa các node dữ liệu cùng tầng; tách node chịu tải search nặng khỏi index ghi nặng; giới hạn kích thước bulk; chấp nhận rằng thêm replica là thêm độ trễ ghi.

### 7.5 Replica quay lại: phát lại thao tác hay chép cả shard?

**Hiện tượng.** Khởi động lại lần lượt các node (rolling restart) mà mỗi node mất hàng giờ mới xanh, mạng bão hoà.

**Nguyên nhân.** Nếu lịch sử thao tác từ global checkpoint của bản quay lại còn được giữ thì chỉ cần phát lại phần thiếu; nếu không thì phải chép toàn bộ file segment. [S1] Lịch sử được giữ nhờ retention lease, hết hạn sau 12 giờ (xem SRCH-01). Ngược lại, giữ lịch sử lâu làm index phình vì doc soft-deleted không được merge dọn.

**Xử lý.** Giữ thời gian node vắng mặt ngắn hơn hạn của lease; giảm ghi trong lúc bảo trì; với thao tác có kế hoạch, làm theo quy trình rolling restart chính thức của bản đang dùng (tôi không trích các bước ở đây vì chưa mở trang đó trong đợt này).

### 7.6 fsync cho từng request: đắt tới đâu

**Hiện tượng.** Index từng doc một đạt vài trăm doc mỗi giây; chuyển sang bulk thì lên hàng chục nghìn.

**Nguyên nhân.** Mỗi request là một lần fsync translog trên mỗi bản sao. [T1] Thông lượng bị chặn bởi số fsync mỗi giây của thiết bị, không phải bởi CPU.

**Đo.** Ở tầng Lucene tôi đo được trên máy thử (mục 9, Lab 2): một lần refresh 10 doc mất khoảng 4,5 ms, một lần commit có fsync khoảng 10,5 ms sau khi JVM đã ấm. Tỷ lệ này **phụ thuộc hoàn toàn vào thiết bị lưu trữ**; trên đĩa ảo của máy thử khoảng cách chỉ cỡ hai lần, trên đĩa có fsync thật sự chậm sẽ lớn hơn nhiều.

**Xử lý.** Bulk, với kích thước dò bằng thực nghiệm (bắt đầu 100 doc rồi gấp đôi tới khi thông lượng không tăng; tránh vượt vài chục MB mỗi request). [E6] Chỉ đặt `async` khi dữ liệu dựng lại được và có người chịu trách nhiệm về cửa sổ mất.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Refresh là ghi xuống đĩa?"
> Refresh tạo segment trong filesystem cache và mở cho tìm kiếm; nó không fsync. Độ bền trong lúc đó đến từ translog. [N1][T1]

> [!question]- "Flush làm doc tìm thấy được?"
> Flush là Lucene commit + translog mới, phục vụ độ bền và giới hạn thời gian khôi phục. Tìm thấy được là việc của refresh. [T1]

> [!question]- "Elasticsearch cần đa số replica xác nhận như Raft?"
> Không. Primary chờ **mọi** bản trong in-sync set; bản không theo kịp bị master loại khỏi tập trước khi lệnh được xác nhận. [R1] (Raft-kiểu-quorum chỉ dùng cho cluster state, xem bài về cluster của track.)

> [!question]- "`wait_for_active_shards=all` bảo đảm ghi đã tới mọi replica?"
> Nó chỉ kiểm tra đủ bản sao đang hoạt động **trước khi** bắt đầu. Kết quả thật nằm ở `_shards.successful`. [C1]

> [!question]- "Translog giống hệt WAL, phát lại là áp thay đổi vật lý?"
> Translog chứa thao tác logic; phát lại là index lại doc vào Lucene, tốn CPU như lần đầu.

> [!question]- "Response `201` nghĩa là search sẽ thấy?"
> `201` nói về độ bền (theo mức durability), không nói về khả năng tìm thấy. Muốn cả hai thì `refresh=wait_for`. [RF]

> [!question]- "Đặt `refresh=true` cho mọi lệnh ghi là an toàn nhất?"
> Nó không tăng độ bền chút nào, chỉ sinh hàng loạt segment tí hon làm chậm cả index, search lẫn merge. [RF]

---

## 9. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> Không cài được Elasticsearch/OpenSearch trong môi trường viết bài (máy chủ tải gói bị chặn), nên **không lab nào ở tầng REST được chạy**. Tôi chạy tầng dưới: **Lucene 10.5.0** trên OpenJDK 21, hệ file ext4 trên đĩa ảo, ngày 2026-12-23. Ánh xạ: `DirectoryReader.open(writer)` = refresh; `writer.commit()` = phần Lucene của flush; chép thư mục index tại một thời điểm rồi mở bản chép = "mất điện đúng lúc đó". Lucene trần **không có translog**, nên lab cho thấy chính xác khoảng trống mà translog phải lấp.

### Lab 1 — Tìm được nhưng chưa bền (đã chạy)

Ghi 1000 doc, rồi lần lượt refresh, ghi thêm 500, commit. Sau mỗi bước chép thư mục và thử mở bản chép.

| Bước | File trong thư mục | Reader đang mở thấy | Mở bản chép ("sau mất điện") |
|---|---|---|---|
| 1. Sau 1000 `addDocument`, chưa refresh | `_0.fdm`, `_0.fdt`, hai file `.tmp`, `write.lock` | (chưa có reader) | **Không mở được** (`IndexNotFoundException`) |
| 2. Sau refresh | `_0.cfe`, `_0.cfs`, `_0.si` | 1000 doc | **Không mở được** |
| 3. Thêm 500 doc | — | Reader cũ vẫn 1000; reader mới 1500, 2 segment | — |
| 4. Sau commit | thêm `_1.*` và **`segments_1`** | 1500 | Mở được, 1500 doc |

Ba điều rút ra:

- Sau bước 2, doc **tìm được** (reader thấy 1000) nhưng bản chép trên đĩa vô dụng vì chưa có commit point. Đây là trạng thái "sau refresh, trước flush"; trong Elasticsearch chính translog cứu trạng thái này.
- Ở bước 1 đã có file `.fdt` trên đĩa dù chưa refresh: stored fields được ghi dần ra file ngay trong lúc index, không nằm hoàn toàn trong heap. "Buffer trong RAM" là mô tả gần đúng.
- Reader là **ảnh chụp tại một thời điểm**: reader mở ở bước 2 không thấy 500 doc mới cho tới khi mở lại. Một lệnh search dùng nhất quán một tập segment suốt thời gian chạy.

### Lab 2 — Chi phí refresh và commit (đã chạy)

Lặp 200 lần "thêm 10 doc rồi refresh" và 200 lần "thêm 10 doc rồi commit", ba vòng liên tiếp trong cùng một JVM:

| Vòng | Refresh trung bình | Commit trung bình |
|---|---|---|
| 0 (JVM lạnh) | 28,0 ms | 23,9 ms |
| 1 | 8,4 ms | 21,1 ms |
| 2 | 4,5 ms | 10,5 ms |

Thành thật về kết quả: vòng đầu refresh còn **chậm hơn** commit (chi phí JIT và mở reader lần đầu lấn át). Sau khi ấm, commit đắt hơn refresh khoảng 2,3 lần trên đĩa ảo này. Con số tuyệt đối không mang sang máy khác được; điều mang được là cả hai đều ở mức mili-giây cho một lô 10 doc, nên làm một trong hai **cho từng doc** là lãng phí.

### Lab 3 — Trên cluster thật (chưa chạy, kỳ vọng theo tài liệu)

```bash
PUT lab-write { "settings": { "number_of_shards": 1, "number_of_replicas": 1, "refresh_interval": "30s" } }

PUT lab-write/_doc/1 { "note": "a" }          # đọc _shards.total / successful trong response
GET lab-write/_doc/1                           # kỳ vọng: found = true (real-time GET)
GET lab-write/_search?q=note:a                 # kỳ vọng: 0 hit trong tối đa 30 giây
PUT lab-write/_doc/2?refresh=wait_for { "note": "b" }   # kỳ vọng: treo tới lần refresh kế tiếp
GET lab-write/_search?q=note:*                 # kỳ vọng: thấy cả hai

GET lab-write/_stats/translog,refresh,flush    # uncommitted_operations giảm về 0 sau POST lab-write/_flush
GET lab-write/_settings?include_defaults=true&filter_path=**.translog
PUT lab-write/_doc/1?if_seq_no=0&if_primary_term=1 { "note": "a2" }   # lặp lại lần hai: kỳ vọng lỗi xung đột phiên bản
```

---

## 10. Tự kiểm tra

> [!question]- Câu 1. `refresh_interval = 30s`, `durability = request`. Index một doc, 2 giây sau node mất điện. Sau khi khởi động lại, doc có còn không? Có tìm được không?
> Còn: translog đã fsync trước khi trả lời, khôi phục sẽ phát lại. Sau khi phát lại và refresh, doc tìm được. Việc nó chưa từng được refresh trước sự cố không liên quan tới độ bền.

> [!question]- Câu 2. Vì sao hai bản sao đủ chịu một lỗi, trong khi Raft cần ba?
> Vì primary-backup yêu cầu mọi bản in-sync xác nhận và nhờ một bên thứ ba (master) quyết định ai còn in-sync. Raft tự bầu trong nhóm nên cần đa số. Tính đúng của in-sync set lại dựa vào cluster state, thứ được bảo vệ bằng quorum của các node master.

> [!question]- Câu 3. Local checkpoint của ba bản là 120, 118, 95. Bản thứ ba vừa bị master loại khỏi in-sync set. Global checkpoint mới là bao nhiêu?
> 118: min của các bản còn in-sync.

> [!question]- Câu 4. Response trả `"_shards": {"total": 3, "successful": 2, "failed": 0}`. Diễn giải?
> Index có 2 replica; thao tác thành công trên primary và một replica. Bản thứ ba đang không hoạt động hoặc không in-sync (chưa được cấp phát, đang khôi phục). Không có lỗi nhưng dữ liệu chỉ nằm trên hai bản.

> [!question]- Câu 5. Bạn đặt `durability = async` để tăng tốc nạp ban đầu 10 lần. Hai điều kiện nào làm quyết định đó chấp nhận được?
> Dữ liệu nạp lại được từ nguồn (mất 5 giây cuối không sao), và có bước trả về `request` ngay sau khi nạp xong, được kiểm tra tự động.

> [!question]- Câu 6. Trên OpenSearch dùng segment replication, vì sao đọc từ replica ngay sau khi ghi dễ thấy dữ liệu cũ hơn so với document replication?
> Replica không index doc; nó chờ primary refresh rồi mới chép segment về. Độ trễ = chu kỳ refresh của primary + thời gian chép, và tăng theo số replica.

---

## 11. Checklist thực hành

- [ ] Biết `index.translog.durability` của từng index quan trọng; không index nào để `async` ngoài ý muốn.
- [ ] Không index sản phẩm nào chạy `number_of_replicas = 0`.
- [ ] Ứng dụng ghi log hoặc metric cho `_shards.successful < _shards.total`.
- [ ] Luồng đọc-sau-ghi dùng GET theo `_id` hoặc `refresh=wait_for`; không có `refresh=true` trong đường nóng.
- [ ] Ghi bằng bulk; kích thước bulk được dò bằng thực nghiệm.
- [ ] Lệnh ghi idempotent (có `_id` xác định) để gửi lại an toàn khi không nhận được trả lời.
- [ ] Cập nhật có điều kiện dùng `if_seq_no`/`if_primary_term`.
- [ ] Trên OpenSearch: biết index đang dùng DOCUMENT hay SEGMENT replication và hệ quả cho đọc-sau-ghi.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Translog ghi sau khi Lucene xử lý, trước khi xác nhận; flush = Lucene commit + translog thế hệ mới; `durability` request/async; `sync_interval` 5s, tối thiểu 100ms; `flush_threshold_size` 10 GB; translog không vượt 1% đĩa; async mất ghi đã xác nhận; request fsync trên primary và mọi replica được cấp phát | T1 |
| Buffer trong bộ nhớ; refresh ghi segment vào filesystem cache và mở cho search; refresh mỗi 1 giây; chỉ với index có search trong 30 giây | N1 |
| `refresh_interval`, search idle (`index.search.idle.after` 30s), `-1`; công thức routing cho index tạo từ 9.4 | E1 |
| Primary-backup theo PacificA; ba chặng; in-sync set do master giữ; xử lý lỗi primary/replica/primary cũ; không replica; đọc thấy ghi chưa xác nhận; hai bản đủ chịu lỗi; bản chậm làm chậm cả nhóm; dirty read; ping master mỗi giây; Lucene có thể từ chối giá trị keyword quá dài | R1 |
| Primary term, sequence number, local/global checkpoint, bất biến, rollback phía trên global checkpoint, đồng bộ lại và khôi phục theo thao tác | S1 (blog 2017, bản 6.0) |
| Lịch sử thao tác giữ bằng soft deletes + retention lease 12h | Nguồn E3 của SRCH-01 (History retention) |
| `wait_for_active_shards` mặc định 1, kiểm tra trước khi ghi; `_shards` total/successful/failed; `refresh` true/false/wait_for; `version_type` external | C1 |
| Chi tiết `refresh` (chi phí, `index.max_refresh_listeners` 1000, `forced_refresh`) | RF (tài liệu 8.19) |
| `_seq_no`, `_primary_term`, `if_seq_no`/`if_primary_term` | OC |
| ID chỉ định buộc kiểm tra tồn tại; replicas 0 khi nạp ban đầu; cách dò kích thước bulk | E6 |
| Segment replication: cơ chế, replica vẫn ghi translog, `replication.type`, không hỗ trợ `refresh=wait_for/true`, benchmark 9 replica | OS1 |
| Remote-backed storage: tải translog và segment, không gửi ghi tới replica, kiểm tra primary term, bền bất kể số replica, chỉ bật lúc khởi tạo, số liệu benchmark | OS2 |
| Kết quả Lab 1–2 | Tôi chạy trực tiếp trên Lucene 10.5.0, OpenJDK 21, ext4, ngày 2026-12-23 |
| ◇ Các mục đánh dấu ◇ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **T1** — Elasticsearch docs, *Translog settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/translog
- **N1** — Elasticsearch docs, *Near real-time search*: https://www.elastic.co/docs/manage-data/data-store/near-real-time-search
- **E1** — Elasticsearch docs, *General index settings*: https://www.elastic.co/docs/reference/elasticsearch/index-settings/index-modules
- **R1** — Elasticsearch docs, *Reading and writing documents*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/reading-and-writing-documents
- **S1** — Elastic blog (2017), *Sequence IDs: Coming Soon to an Elasticsearch Cluster Near You*: https://www.elastic.co/blog/elasticsearch-sequence-ids-6-0
- **C1** — Elasticsearch API, *Create a new document in the index*: https://www.elastic.co/docs/api/elasticsearch/operation/operation-create
- **RF** — Elasticsearch 8.19 reference, *`?refresh`*: https://www.elastic.co/guide/en/elasticsearch/reference/8.19/docs-refresh.html
- **OC** — Elasticsearch docs, *Optimistic concurrency control*: https://www.elastic.co/docs/reference/elasticsearch/rest-apis/optimistic-concurrency-control
- **E6** — Elasticsearch docs, *Tune for indexing speed*: https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/indexing-speed
- **OS1** — OpenSearch docs (3.4), *Segment replication*: https://docs.opensearch.org/3.4/tuning-your-cluster/availability-and-recovery/segment-replication/index
- **OS2** — OpenSearch docs (3.5), *Remote-backed storage*: https://docs.opensearch.org/3.5/tuning-your-cluster/availability-and-recovery/remote-store/index/
- Bài báo gốc của mô hình nhân bản: Lin, Yang, Zhang, Zhou — *PacificA: Replication in Log-Based Distributed Storage Systems*, Microsoft Research, 2008 (trích theo tên; tôi không mở bài báo trong đợt này).

> Lưu ý trung thực: (1) **Không lab REST nào được chạy**; Lab 1–2 là Lucene trần, vốn không có translog, nên chúng minh hoạ khoảng trống chứ không kiểm chứng hành vi translog của Elasticsearch. (2) Các điểm ◇ chưa đối chiếu: GET theo `_id` là real-time; WAL của PostgreSQL ghi ảnh cả trang; tên thiết lập bên OpenSearch trùng Elasticsearch; Elasticsearch tự vận hành không có segment replication. (3) Bảng "điều gì mất" ở mục 6 là **suy luận của tôi** từ T1, R1 và S1, không phải bảng có sẵn trong tài liệu; các dòng về mất điện giả định thiết bị tôn trọng fsync. (4) Số 12h của retention lease và việc lịch sử được giữ bằng soft deletes lấy từ trang History retention đã mở khi viết SRCH-01. (5) Trang OS2 tự ghi nhánh 3.5 không còn bảo trì; tôi không mở được trang của nhánh mới nhất. (6) Số đo ở Lab 2 chỉ có giá trị trên máy thử. (7) Trang OC bị cắt trước ví dụ lỗi, nên mã lỗi cụ thể của xung đột phiên bản không được nêu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene|SRCH-01 Inverted index và segment của Lucene]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25|SRCH-03 Mapping, analyzer và chấm điểm BM25]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene|SRCH-01 Inverted index và segment của Lucene]] · [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
