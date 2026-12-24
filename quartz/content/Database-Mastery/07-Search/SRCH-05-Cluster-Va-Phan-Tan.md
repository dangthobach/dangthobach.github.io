---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, search, elasticsearch, opensearch, cluster, master-election, quorum, shard-allocation, split-brain, rollover, data-tiers, learning]
aliases: [cluster state, master election, split brain, voting configuration, shard allocation, shard sizing, rollover, alias, reindex, data tiers, Elasticsearch vs OpenSearch license]
---

# SRCH-05 — Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index

> **Bài này dành cho ai?** Bạn đã vận hành PostgreSQL có replica và biết Raft ở mức khái niệm. Bạn muốn hiểu một cluster Elasticsearch/OpenSearch tự điều phối thế nào: ai quyết định shard nằm ở đâu, điều gì xảy ra khi mạng đứt, vì sao số shard là quyết định khó sửa, và dữ liệu già đi thì chuyển đi đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search. Mô hình nhân bản dữ liệu (primary, in-sync set) đã bàn ở [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]]; bài này bàn tầng **điều phối** nằm trên nó.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Cluster state chứa gì, ai được sửa, và một thay đổi được công bố qua mấy pha?
> 2. Master được bầu theo quy tắc nào, và vì sao hai nửa của một cluster bị đứt mạng không thể cùng có master?
> 3. "Split-brain" từng xảy ra thế nào ở các bản cũ, và các bản từ 7.0 chặn nó bằng cơ chế gì?
> 4. Vì sao không đổi được số primary shard tại chỗ, và split, shrink, reindex khác nhau ở đâu?
> 5. Bao nhiêu shard là quá nhiều, một shard bao lớn là quá lớn, và các con số đó từ đâu ra?
> 6. Alias, rollover, data stream và data tier phối hợp thế nào để dữ liệu theo thời gian không cần đổi số shard?

> [!summary] TL;DR (8 dòng)
> 1. **Cluster state** (danh sách node, thiết lập, mapping, bảng định tuyến shard) chỉ do **master được bầu** sửa, từng lô một. [K3]
> 2. Công bố **hai pha**: gửi state mới → đủ **đa số** node master-eligible xác nhận thì *commit* → các node áp dụng. Quá 30 giây chưa commit thì master thoái vị. [K3][K5]
> 3. Bầu master và công bố state đều cần **hơn một nửa** của *voting configuration*; tập này được hệ thống tự điều chỉnh khi node vào, ra. [K1][K2]
> 4. Từ 7.0 không còn `minimum_master_nodes` phải đặt tay; cluster mới chỉ cần khai báo `cluster.initial_master_nodes` **một lần** lúc khởi tạo. [K6][K5]
> 5. Mất **từ một nửa trở lên** số node bỏ phiếu thì cluster **ngừng** chứ không đoán: ưu tiên an toàn hơn sẵn sàng. [K1][K6]
> 6. Số primary shard cố định từ lúc tạo index vì định tuyến là phép băm chia lấy dư; đổi tuỳ ý nghĩa là reindex. [E1][K11]
> 7. Khuyến nghị: shard **10–50 GB**, dưới **200 triệu doc**; mỗi node không quá **1000 shard** (không tính frozen). [K7]
> 8. Dữ liệu theo thời gian: **data stream + rollover** thay cho đổi số shard, **data tier** (hot → warm → cold → frozen) thay cho một loại phần cứng, **xoá cả index** thay cho xoá doc. [K12][K9][K7]

---

## 0. Ẩn dụ: ban quản lý một chuỗi kho

| Chuỗi kho | Cluster |
|---|---|
| Một **sổ cái tổng** ghi: có những kho nào, mỗi lô hàng nằm ở kho nào, bản nào là bản chính | Cluster state |
| Chỉ **giám đốc điều hành** được sửa sổ cái; mỗi lần sửa phải được đa số hội đồng ký | Master được bầu, công bố cần quorum |
| Hội đồng gồm vài người có quyền bỏ phiếu, không phải mọi nhân viên | Node master-eligible, voting configuration |
| Đường dây đứt, hội đồng tách hai nhóm: chỉ nhóm còn đa số được bầu giám đốc và sửa sổ | Phía thiểu số từ chối ghi |
| Giám đốc quyết định lô nào chuyển sang kho nào khi một kho đầy hoặc hỏng | Shard allocation |
| Hàng cũ chuyển dần từ kho trung tâm đắt tiền ra kho ngoại ô, rồi kho lạnh | Data tier |
| Mỗi tháng mở một dãy kệ mới thay vì nới dãy kệ cũ | Rollover |

---

## 1. Hai lớp trong một cluster

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-23)
> - **Elasticsearch**: release notes có dòng 9.5.x và 9.6.0. Mã nguồn hiện được cấp theo ba lựa chọn: **SSPL 1.0, AGPLv3, Elastic License 2.0**, người dùng tự chọn; AGPLv3 được thêm từ tháng 9/2024. Trước đó, từ bản 7.11 (2021) Elastic đã chuyển từ Apache 2.0 sang cấp phép kép SSPL + ELv2 và không còn phát hành bản Apache 2.0. [K13]
> - **OpenSearch**: bản mới nhất 3.10.1 (nhánh 2.x còn vá tới 2.19.8). [O1] Giấy phép **Apache 2.0**; kho mã ghi rõ dự án chứa một phần mã Elasticsearch từng được cấp phép Apache. [K15] Dự án được lập năm 2021, do AWS chủ trì cho tới khi chuyển về **OpenSearch Software Foundation** thuộc Linux Foundation, công bố ngày 16/9/2024. [K14]
> - Hệ quả thực dụng: hai hệ chung tổ tiên nên phần lớn khái niệm trong bài (cluster state, quorum, shard, alias, rollover) có ở cả hai, nhưng **API quản lý vòng đời, tên một số thiết lập và các tính năng thương mại đã tách xa**. Mọi thiết lập và mặc định trong bài lấy từ tài liệu Elasticsearch; với OpenSearch hãy coi là điểm xuất phát để kiểm tra, không phải sự thật. OpenSearch gọi vai trò master là *cluster manager* ◇ và có cơ chế quản lý vòng đời riêng (ISM) ◇.

Một cluster có hai lớp nhất quán khác hẳn nhau:

| | Lớp dữ liệu | Lớp điều phối |
|---|---|---|
| Quản lý cái gì | Doc trong shard | Cluster state |
| Mô hình | Primary-backup: primary chờ **mọi** bản in-sync (SRCH-02) | **Quorum**: đa số node master-eligible |
| Ai quyết | Primary của từng shard | Một master cho cả cluster |
| Tần suất thay đổi | Rất cao | Thấp (lý tưởng) |

Hai lớp móc vào nhau: in-sync set và việc "ai là primary" là dữ liệu **nằm trong cluster state**. Tính đúng của lớp dữ liệu vì thế dựa trên tính đúng của lớp điều phối.

Vai trò node đáng phân biệt: *master-eligible* (được bầu và được bỏ phiếu), *data* (giữ shard), *coordinating* (nhận request, tản ra, gộp lại; mọi node đều làm được). Tài liệu nêu yêu cầu tối thiểu cho sẵn sàng cao: ít nhất **ba** node master-eligible. [K2]

---

## 2. Cluster state và cách nó được công bố

![[Database-Mastery/assets/dbm-srch-05-cluster-state-quorum.svg]]

### 2.1 Nội dung

Cluster state giữ: danh tính và thuộc tính các node, thiết lập toàn cluster, metadata của index (mapping và settings), vị trí và trạng thái của **mọi bản sao shard**. [K3] Mỗi node giữ một bản. Vì vậy số index, số shard và số field đều là chi phí **trên mọi node**, không riêng node chứa dữ liệu.

### 2.2 Công bố hai pha

Chỉ master được bầu sửa cluster state, và nó xử lý **một lô thay đổi mỗi lần**: tính state mới, công bố xong mới làm lô kế tiếp. [K3]

1. **Publish.** Master phát state mới tới mọi node (thường là *diff* so với state trước; node vừa nhập lại nhận bản đầy đủ). Node xác nhận đã nhận nhưng **chưa áp dụng**.
2. **Commit.** Khi đủ node master-eligible xác nhận, state được coi là đã commit. Master bảo các node áp dụng; mỗi node xác nhận lần hai sau khi áp dụng.

Hai đồng hồ canh [K3][K5]:

- `cluster.publish.timeout` = **30s** tính từ lúc bắt đầu công bố. Không commit kịp thì thay đổi bị từ chối và master **tự thoái vị** để kích hoạt bầu lại.
- `cluster.follower_lag.timeout` = **90s** sau commit. Node vẫn chưa áp dụng xong bị coi là hỏng và bị loại khỏi cluster. (Tài liệu tự lệch nhau: trang fault detection ghi mặc định 2 phút; hãy xem giá trị thực trên cluster của bạn.)

Vì sao hai pha: nếu master cho áp dụng ngay khi gửi, một master đang bị cô lập có thể làm một phần node chạy theo state mà đa số chưa hề chấp nhận. Tách "nhận" khỏi "áp dụng" bảo đảm chỉ state đã được đa số ghi nhận mới có hiệu lực. Ý tưởng tương đương commit index của Raft; cài đặt là của riêng Elasticsearch ◇.

### 2.3 Phát hiện lỗi

Master kiểm tra định kỳ từng node (*follower check*); mỗi node kiểm tra master (*leader check*). Mặc định cả hai: chu kỳ **1s**, timeout **10s**, **3** lần thất bại liên tiếp mới kết luận. [K4][K5] Nghĩa là một node **treo nhưng còn giữ kết nối** có thể mất cỡ 30 giây mới bị phát hiện. Nếu kết nối **đứt hẳn**, các timeout bị bỏ qua: master cố loại node ngay, và node mất master khởi động lại việc tìm, bầu master. [K4]

Ngoài ra mỗi node định kỳ ghi rồi xoá một file nhỏ để kiểm tra đường dẫn dữ liệu; đĩa không khoẻ thì node bị đưa ra khỏi cluster cho tới khi hồi phục. [K4]

---

## 3. Bầu master và quorum

### 3.1 Voting configuration

Quyết định (bầu master, commit state) cần câu trả lời từ **hơn một nửa** số node trong *voting configuration*: tập các node master-eligible mà phiếu được tính. [K1] Tập này thường trùng với mọi node master-eligible đang có mặt, nhưng không bắt buộc. [K2]

Ba chi tiết thiết kế:

- **Tự điều chỉnh.** Khi node master-eligible vào hoặc ra, master phát một cập nhật cluster state để sửa voting configuration. Việc này mất một lúc; phải chờ nó xong trước khi tắt thêm node. [K1] `cluster.auto_shrink_voting_configuration` mặc định `true`. [K2]
- **Số chẵn thì bỏ bớt một.** Với số node master-eligible chẵn, hệ thống thường để một node ngoài voting configuration cho kích thước tập là lẻ. Lý do: mạng tách cluster thành hai nửa bằng nhau thì với 4 phiếu không nửa nào có đa số, cả cluster đứng; với 3 phiếu thì một nửa giữ 2 trên 3 và chạy tiếp. Khả năng chịu lỗi không giảm. [K2]
- **Phải được mồi từ bên ngoài.** Cluster hoàn toàn mới không tự suy ra được voting configuration đầu tiên một cách an toàn; nó phải được khai báo qua `cluster.initial_master_nodes`. Khai báo sai có thể làm hình thành **hai cluster riêng**. Thiết lập này chỉ dùng lần đầu; tài liệu dặn xoá nó sau khi cluster hình thành và không bao giờ đặt lại cho cluster đó, không đặt trên node gia nhập cluster có sẵn hay node khởi động lại. [K2][K5]

Bầu cử có thời gian chờ ngẫu nhiên tăng dần để tránh các ứng viên đụng nhau: `cluster.election.initial_timeout` 100ms, `back_off_time` 100ms, `max_timeout` 10s. [K5] Bài blog ra mắt cơ chế này cho biết một cuộc bầu điển hình xong trong chưa tới một giây. [K6]

### 3.2 Vì sao không thể có hai master cùng hiệu lực

Hai tập, mỗi tập chiếm hơn một nửa của **cùng một** voting configuration, luôn có ít nhất một node chung. Node chung đó chỉ chấp nhận state của term cao hơn. Vậy sau khi phía đa số bầu master mới, master cũ ở phía thiểu số không gom đủ xác nhận để commit bất kỳ thay đổi nào, và quá 30 giây thì thoái vị (mục 2.2).

Phía thiểu số làm gì: không có master, mặc định `cluster.no_master_block = write`, tức **từ chối ghi** nhưng vẫn cho đọc dữ liệu đang có; có thể đặt `all` để chặn cả đọc. [K5] Đây là điểm cần nhớ khi đọc mục 7.3 của SRCH-02 (dirty read): node bị cô lập vẫn có thể trả kết quả tìm kiếm cũ.

### 3.3 Mất đa số

Không được tắt cùng lúc từ một nửa số node trong voting configuration trở lên. Với ba hoặc bốn node master-eligible, chịu được một node vắng; với hai node trở xuống, **mọi** node phải có mặt. [K1] Nếu mất từ một nửa, cluster không khả dụng cho tới khi đủ node quay lại. [K1]

Mất **vĩnh viễn** từ một nửa: cluster không tự hồi phục, theo chủ ý. Thứ tự lựa chọn mà bài blog nêu: khởi động lại các node đã mất với thư mục dữ liệu còn nguyên; khôi phục từ snapshot; cuối cùng mới là công cụ khôi phục không an toàn `elasticsearch-node`. [K6]

---

## 4. Split-brain: ngày trước và bây giờ

**Trước 7.0 (Zen Discovery).** Người vận hành phải tự đặt `discovery.zen.minimum_master_nodes` đúng trên **mọi** node và sửa lại mỗi khi cluster đổi kích thước. Hệ thống không phát hiện được cấu hình sai, và quên sửa sau khi thêm bớt node là chuyện dễ xảy ra. [K6] Đặt thấp hơn đa số (ví dụ để 1 trong cluster 3 node) thì khi mạng tách, **mỗi nửa tự bầu master riêng**, cùng nhận ghi, và hai lịch sử không gộp lại được: đó là split-brain ◇ (bài blog mô tả hậu quả là hai master độc lập ra quyết định mâu thuẫn dẫn tới mất dữ liệu, không dùng đúng từ này). Bài blog còn nhắc một lỗi hiếm của Zen: phân vùng mạng lặp lại có thể làm mất cập nhật cluster state. [K6]

**Từ 7.0.** [K6]

- `minimum_master_nodes` bị bỏ. Quorum là đa số đơn giản của voting configuration do hệ thống tự duy trì và lưu bền qua các lần khởi động lại.
- Thứ duy nhất phải khai báo là `cluster.initial_master_nodes`, một lần.
- Thiết kế được kiểm bằng phương pháp hình thức (có công bố mô hình).
- Lỗi mất cập nhật do phân vùng lặp lại được nêu là không còn xảy ra.

**Giới hạn còn lại** (đừng hiểu "đã hết split-brain" thành "không còn gì phải lo"):

1. An toàn được mua bằng sẵn sàng: mất đa số là dừng.
2. Cluster hai node master-eligible không chịu được lỗi nào. [K1]
3. Mồi sai `initial_master_nodes` (đặt lại khi khởi động lại, hoặc đặt khác nhau trên các node của một cluster mới) vẫn có thể tạo hai cluster. [K2][K5]
4. Bảo đảm này là cho **cluster state**. Ở lớp dữ liệu, ghi chưa xác nhận trên một primary bị cô lập vẫn có thể bị đọc thấy rồi biến mất (SRCH-02).

---

## 5. Phân bổ shard

Master quyết định mỗi bản sao shard nằm ở node nào, và ghi quyết định vào bảng định tuyến trong cluster state. Quyết định là kết quả của các ràng buộc cứng và một hàm cân bằng.

**Ràng buộc cứng (ví dụ)** [K8]:

- Mức đĩa (*watermark*), tính theo phần trăm đĩa **đã dùng**:

| Mức | Mặc định | Hệ quả |
|---|---|---|
| Low | 85% | Không cấp shard mới cho node (không áp dụng cho primary của index vừa tạo, nhưng chặn replica của chúng) |
| High | 90% | Cố chuyển shard ra khỏi node |
| Flood stage | 95% | Mọi index có shard trên node bị đặt khoá chỉ-đọc-cho-phép-xoá; khoá tự gỡ khi mức dùng xuống dưới high |

- *Awareness*: khai thuộc tính node (rack, zone) để primary và replica không chung một vùng lỗi; *forced awareness* ngăn dồn mọi bản sao về vùng còn lại khi một vùng mất.
- `cluster.routing.allocation.enable`: `all` (mặc định), `primaries`, `new_primaries`, `none`; dùng khi bảo trì.
- Nhịp độ: mỗi node 2 recovery đồng thời, toàn cluster 2 rebalance đồng thời theo mặc định.

**Cân bằng.** Bộ phân bổ mặc định là `desired_balance` (bộ cũ `balanced` bị deprecated từ 8.8): nó tính một trạng thái đích rồi di chuyển dần tới đó, với trọng số cho số shard mỗi node, số shard của cùng index mỗi node, mức dùng đĩa và tải ghi. Tài liệu dặn **không chỉnh** các trọng số này. [K8]

Hai giới hạn số lượng bảo vệ cluster: không quá 1000 shard không-frozen cho mỗi node (và 3000 shard frozen cho mỗi node frozen chuyên dụng) [K7]; `index.number_of_shards` tối đa 1024 cho một index. [E1]

---

## 6. Số shard và kích thước shard

### 6.1 Vì sao là quyết định khó sửa

Doc được định tuyến bằng phép băm: với index tạo từ 9.4, `shard = hash(_routing) % number_of_shards`. [E1] Đổi mẫu số thì gần như mọi doc đổi shard. Tôi tính trên 200 000 ID giả lập (băm CRC32, chỉ để minh hoạ tính chất của phép chia lấy dư):

| Đổi số shard | Tỷ lệ doc phải đổi shard |
|---|---|
| 5 → 6 | 83,4% |
| 5 → 7 | 85,7% |
| 5 → 10 | 50,0%, và mỗi doc ở shard `s` chỉ ở lại `s` hoặc sang `s + 5` |
| 8 → 16 | 49,8% |

Dòng thứ ba là lý do **split** khả thi mà đổi tuỳ ý thì không: khi số shard mới là bội của số cũ, mỗi shard nguồn tự tách thành các shard đích mà không cần nhìn sang shard khác.

### 6.2 Ba cách đổi

| Cách | Ràng buộc | Cơ chế | Chi phí |
|---|---|---|---|
| **Split** | Số shard đích là **bội** của nguồn (và là ước của `number_of_routing_shards` với index cũ); index nguồn phải bị khoá ghi; cluster xanh | Tạo index đích, **hard-link** segment từ nguồn (không hỗ trợ hard link thì chép), băm lại và xoá các doc thuộc shard khác | Cần đĩa trống cho một bản sao nữa; không tái phân tích doc [K11] |
| **Shrink** | Giảm số shard theo ước số ◇ | Dồn về ít shard hơn | Dùng cho index đã thôi ghi [K7] |
| **Reindex** | Không ràng buộc về số shard; cần `_source` | Đọc từng doc, index lại vào index mới | Trả lại toàn bộ chi phí index; đổi được cả mapping và analyzer |

Tài liệu định cỡ nói thẳng: shard đã quá lớn thì sửa bằng split hoặc reindex; khôi phục snapshot hay clone index **không** sửa được kích thước. [K7]

### 6.3 Con số khuyến nghị và lý do [K7]

- **10–50 GB mỗi shard.** Shard rất lớn làm tìm kiếm chậm và **khôi phục lâu** (khi node hỏng, cả shard phải được chép). Shard nhỏ thì tốn chi phí cố định: tìm trên một nghìn shard 50 MB đắt hơn đáng kể so với một shard 50 GB chứa cùng dữ liệu.
- **Dưới 200 triệu doc mỗi shard.** Trần cứng của Lucene là 2 147 483 519 doc, tính cả doc đã xoá chưa merge.
- **Mỗi shard chạy một lệnh search trên một luồng.** Truy vấn tản ra nhiều shard có thể làm cạn thread pool search của node.
- **Chi phí cố định theo index, shard, segment, field.** Metadata của segment nằm trên heap; mỗi field được map thêm chi phí bộ nhớ và đĩa, và mỗi segment tốn heap **cho từng field**.
- **Master:** ít nhất 1 GB heap cho mỗi 3000 index trên mỗi node master-eligible.
- **Xoá index, không xoá doc.** Doc bị xoá vẫn chiếm tài nguyên tới khi merge; xoá cả index giải phóng ngay.

Các con số này là kinh nghiệm được nhà sản xuất công bố, không phải định luật; chúng cho bạn khoảng để bắt đầu đo.

---

## 7. Alias, rollover, data stream, tier

![[Database-Mastery/assets/dbm-srch-05-rollover-alias-tier.svg]]

### 7.1 Alias: tầng gián tiếp

Alias là một tên trỏ tới một hoặc nhiều index (hoặc data stream); hầu hết API nhận alias thay cho tên thật. [K10]

- Nhiều hành động `add`/`remove` trong một lệnh `POST _aliases` chạy như **một thao tác nguyên tử**: alias không bao giờ trỏ tới cả đích cũ lẫn đích mới. Đây là nền của reindex không gián đoạn.
- `is_write_index: true` chỉ định index nhận ghi khi alias trỏ tới nhiều index; không chỉ định thì lệnh ghi bị từ chối.
- Alias có thể kèm `filter` (giới hạn doc nhìn thấy; không áp dụng cho get theo ID) và `routing`.

### 7.2 Reindex không gián đoạn

Quy trình chuẩn dựa trên các viên gạch đã có:

1. Ứng dụng chỉ dùng alias `orders`, không bao giờ dùng tên thật `orders_v1`.
2. Tạo `orders_v2` với mapping, analyzer, số shard mới.
3. Chép dữ liệu `orders_v1 → orders_v2` (reindex; cần `_source`).
4. Trong lúc chép, ghi mới vẫn đi vào `v1`: phải có cách bắt kịp (phát lại thay đổi từ nguồn dữ liệu gốc, hoặc ghi kép; xem bài đồng bộ của track).
5. Đổi alias nguyên tử sang `v2`. [K10]
6. Giữ `v1` một thời gian để lùi lại, rồi xoá.

Bước 4 là phần khó; các bước còn lại là cơ học.

### 7.3 Data stream và rollover

Data stream là một lớp trên các **backing index** ẩn, tự sinh, dành cho dữ liệu chuỗi thời gian chỉ nối thêm. [K12]

- Mỗi doc phải có `@timestamp`.
- Ghi chỉ vào **write index** (backing index mới nhất). **Rollover** tạo backing index mới làm write index; thường do chính sách vòng đời kích hoạt khi write index đạt tuổi hoặc kích thước định trước.
- Đọc tản ra mọi backing index.
- Không gửi update/delete theo ID vào data stream được; phải nhắm thẳng backing index, hoặc dùng update-by-query/delete-by-query.
- Tên có dạng `.ds-<tên>-<yyyy.MM.dd>-<thế hệ 6 chữ số>`.

Rollover theo **kích thước primary shard** giữ cho shard luôn trong khoảng khuyến nghị bất kể lưu lượng tăng giảm [K7]: thay vì đoán trước số shard cho ba năm, bạn chốt số shard cho *một* backing index và để số backing index co giãn.

### 7.4 Data tier

Tier là nhóm node cùng vai trò phần cứng; index mang thiết lập `index.routing.allocation.include._tier_preference` (danh sách ưu tiên, để index không bị bỏ không cấp phát khi tier mong muốn không có node). [K9]

| Tier | Dành cho | Đặc điểm |
|---|---|---|
| Content | Dữ liệu không theo thời gian (danh mục sản phẩm); mặc định của index thường | Tối ưu cho tốc độ truy vấn |
| Hot | Dữ liệu chuỗi thời gian mới nhất; mặc định của backing index | Ghi và đọc nhanh, SSD |
| Warm | Vài tuần gần đây, ít truy vấn hơn | Phần cứng yếu hơn |
| Cold | Hiếm khi tìm, không cập nhật | Có thể dùng *searchable snapshot gắn đầy đủ*: chỉ đọc, **không cần replica** vì khôi phục được từ snapshot, giảm khoảng một nửa lưu trữ cục bộ |
| Frozen | Gần như không truy vấn | Chỉ dùng snapshot **gắn một phần**: dữ liệu được tải từ kho snapshot khi cần; chậm hơn cold |

Chuyển tier do chính sách vòng đời thực hiện (hành động `migrate` được thêm tự động vào mỗi pha của ILM). [K9] Searchable snapshot và một số tính năng vòng đời nằm sau giấy phép trả phí của Elastic ◇; OpenSearch có cơ chế riêng ◇.

---

## 8. Những vấn đề hóc búa

### 8.1 Mất đa số node master-eligible

**Hiện tượng.** Hai trong ba node master-eligible bị tắt cùng lúc khi bảo trì; cluster không nhận ghi, log báo không tìm hoặc không bầu được master.

**Nguyên nhân.** Thiếu quorum (mục 3.3). Biến thể tinh vi: tắt lần lượt nhưng quá nhanh, trước khi voting configuration kịp co lại sau node đầu tiên. [K1]

**Hệ thống xử lý tới đâu.** Chờ. Không tự hạ chuẩn.

**Phát hiện.** `GET _cluster/health` treo hoặc báo lỗi không có master; log của node còn sống.

**Xử lý.** Đưa node cũ trở lại với đĩa nguyên vẹn. Phòng: ba node master-eligible trên ba vùng lỗi khác nhau; tự động hoá bảo trì theo kiểu "tắt một, chờ cluster ổn định, mới tắt tiếp"; không bao giờ coi công cụ khôi phục không an toàn là một bước quy trình. [K6]

### 8.2 Oversharding

**Hiện tượng.** Cluster 20 node có 40 000 shard, đa số vài chục MB. Heap các node luôn cao; khởi động lại cluster mất hàng giờ; mỗi thay đổi mapping chậm.

**Nguyên nhân.** Index theo ngày × nhiều tenant × 5 shard mặc định kiểu cũ. Mỗi shard, mỗi segment, mỗi field là chi phí heap cố định trên data node; mỗi index và shard làm cluster state lớn hơn trên **mọi** node. [K7]

**Phát hiện.** `GET _cat/shards?v&s=store`, `GET _cat/allocation?v`, `GET _cluster/stats` (số shard, số index); so với ngưỡng 1000 shard mỗi node.

**Xử lý.** Gộp theo thời gian dài hơn (tuần, tháng thay vì ngày); rollover theo kích thước; xoá index rỗng; shrink và force merge index đã thôi ghi; reindex nhiều index nhỏ thành một. [K7] Với đa tenant: một index dùng chung + routing theo tenant thay cho mỗi tenant một index, trừ tenant rất lớn.

### 8.3 Shard quá lớn, hoặc chọn sai số shard

**Hiện tượng.** Một shard 400 GB: mỗi lần node khởi động lại, shard đó mất nhiều giờ để xanh; truy vấn không song song hoá được.

**Nguyên nhân.** Index tạo với 1 shard rồi dữ liệu tăng ngoài dự tính; số shard không đổi được tại chỗ (mục 6.1).

**Xử lý.** Split nếu chấp nhận bội số và có đĩa trống [K11]; reindex nếu cần số shard bất kỳ hoặc đổi mapping. Về lâu dài chuyển sang mô hình rollover để không phải dự báo.

### 8.4 Đĩa đầy: từ một node tới cả cluster bị khoá ghi

**Hiện tượng.** Lệnh ghi bắt đầu bị từ chối với thông báo index bị khoá chỉ đọc; trước đó vài giờ shard được chuyển qua lại liên tục.

**Nguyên nhân.** Chuỗi watermark [K8]: một node chạm 90% → shard của nó bị chuyển sang node khác → các node kia vượt 85% (không nhận shard mới) rồi 90% → không còn chỗ chuyển → một node chạm 95% → mọi index có shard trên node đó bị khoá.

**Hệ thống xử lý tới đâu.** Khoá tự gỡ khi mức dùng xuống dưới high watermark. [K8] Nó không tự tạo ra dung lượng.

**Phát hiện.** `GET _cat/allocation?v`, cảnh báo ở 75–80% đĩa (sớm hơn low watermark).

**Xử lý.** Xoá index hết hạn; thêm node; hạ số replica của dữ liệu ít quan trọng; nhớ rằng merge và force merge **cần dung lượng tạm** (SRCH-01) nên đĩa đầy còn làm việc dọn dẹp thất bại.

### 8.5 Cluster state phình và node "lắc"

**Hiện tượng.** Node bị loại khỏi cluster rồi tự vào lại theo chu kỳ; log master có thông báo node chậm áp dụng state; tác vụ chờ của master tăng.

**Nguyên nhân.** State lớn (nhiều index, mapping phình: xem mapping explosion ở SRCH-03) cộng với cập nhật dày (dynamic mapping thêm field liên tục, tạo/xoá index liên tục). Master xử lý từng lô; mỗi lô phải được mọi node áp dụng. Node áp dụng chậm (GC dài, đĩa chậm) quá 90 giây bị loại [K3]; khi nó rời đi, shard của nó bị cấp phát lại, sinh thêm cập nhật state. Vòng xoắn.

**Phát hiện.** `GET _cluster/pending_tasks`, `GET _cluster/state?filter_path=metadata.cluster_uuid,version` để xem tốc độ tăng version ◇, log `node-left`/`node-join`.

**Xử lý.** Chặn nguồn cập nhật: mapping tường minh, không tạo index theo từng request; giảm số index và shard; node master chuyên dụng không gánh dữ liệu và không nhận truy vấn.

### 8.6 Một node rời đi: cơn bão khôi phục

**Hiện tượng.** Một node khởi động lại mất 3 phút; trong lúc đó cluster bắt đầu dựng lại hàng trăm replica ở node khác, làm bão hoà mạng và đĩa; node quay lại thì phần lớn việc đó thành thừa.

**Nguyên nhân.** Khi node rời, replica còn lại được thăng primary (nếu cần) và master lên kế hoạch dựng bản sao thay thế. Có một độ trễ trước khi bắt đầu ◇ (`index.unassigned.node_left.delayed_timeout`, mặc định một phút ◇); node vắng lâu hơn thế thì việc chép bắt đầu.

**Xử lý.** Bảo trì có kế hoạch: đặt `cluster.routing.allocation.enable: primaries` trước khi tắt node, trả về `all` sau khi node vào lại [K8]; giữ thời gian vắng mặt ngắn để replica quay lại chỉ cần phát lại thao tác (SRCH-02, mục 7.5); nới độ trễ cho hạ tầng khởi động chậm.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Elasticsearch dùng Raft?"
> Nó dùng một thuật toán đồng thuận riêng dựa trên quorum cho cluster state, cùng họ ý tưởng (term, đa số, commit hai pha) ◇. Dữ liệu trong shard thì **không** dùng quorum mà dùng primary-backup. [K3]

> [!question]- "Từ 7.0 hết split-brain nên hai node master-eligible là đủ?"
> Hai node thì mất một là mất đa số: cluster dừng. Cần ít nhất ba. [K1][K2]

> [!question]- "Số node master-eligible chẵn là sai?"
> Không sai; hệ thống tự để một node ngoài voting configuration. Nhưng node thứ tư không tăng khả năng chịu lỗi so với ba. [K2]

> [!question]- "Nhiều shard hơn thì nhanh hơn?"
> Mỗi shard thêm chi phí cố định và mỗi truy vấn phải tản ra, gộp lại. Nhanh hơn chỉ khi một shard đã quá lớn so với một luồng CPU. [K7]

> [!question]- "Sau này thiếu thì tăng số shard?"
> Không tăng tuỳ ý được; chỉ split theo bội số hoặc reindex. [K11]

> [!question]- "Replica là backup?"
> Replica chép mọi thao tác, kể cả lệnh xoá nhầm. Backup là snapshot.

> [!question]- "Đặt lại `cluster.initial_master_nodes` cho chắc mỗi lần khởi động?"
> Đó chính là cách tạo ra hai cluster. Chỉ đặt một lần khi khởi tạo cluster mới. [K5]

> [!question]- "OpenSearch là Elasticsearch đổi tên?"
> Chung gốc mã và khái niệm, nhưng là hai dự án độc lập với giấy phép khác nhau (Apache 2.0 so với SSPL/AGPLv3/ELv2), phiên bản khác nhau và ngày càng nhiều tính năng không tương thích. [K13][K14][K15]

---

## 10. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> Bài này cần một cluster nhiều node. Tôi **không cài được** Elasticsearch/OpenSearch (máy chủ tải gói bị chặn), nên **không lab cluster nào được chạy**. Thứ duy nhất chạy thật là phép tính định tuyến ở mục 6.1 (Python, 200 000 ID, băm CRC32 thay cho hàm băm thật của Elasticsearch; nó minh hoạ tính chất số học của phép chia lấy dư, không tái hiện phân bố thật). Mọi lệnh dưới đây là **kỳ vọng theo tài liệu**.

### Lab 1 — Nhìn cluster state và bảng định tuyến (chưa chạy)

```bash
GET _cluster/health
GET _cat/nodes?v&h=name,node.role,master,heap.percent,disk.used_percent
GET _cluster/state/master_node,version
GET _cluster/state/routing_table/my-index        # shard nào ở node nào, primary hay replica
GET _cluster/state/metadata?filter_path=metadata.cluster_coordination   # voting configuration
GET _cluster/allocation/explain                  # vì sao một shard chưa được cấp phát
GET _cluster/pending_tasks
```

### Lab 2 — Phân vùng mạng trên cluster 3 node (chưa chạy)

Dựng 3 node master-eligible bằng container. Ngắt mạng của node đang là master (ví dụ ngắt nó khỏi mạng ảo). Kỳ vọng: hai node còn lại bầu master mới trong khoảng một giây cộng thời gian phát hiện lỗi; node bị cô lập trả lỗi cho lệnh ghi (không có master) nhưng vẫn trả lời `_search` trên dữ liệu cục bộ; nối mạng lại thì nó gia nhập với tư cách follower và nhận state mới. Lặp lại với **hai** node bị ngắt: kỳ vọng node còn lại không bầu được master.

### Lab 3 — Alias đổi nguyên tử và split (chưa chạy)

```bash
PUT orders_v1 { "settings": { "number_of_shards": 2 } }
POST _aliases { "actions": [ { "add": { "index": "orders_v1", "alias": "orders", "is_write_index": true } } ] }

PUT orders_v2 { "settings": { "number_of_shards": 3 }, "mappings": { ... } }
POST _reindex { "source": { "index": "orders_v1" }, "dest": { "index": "orders_v2" } }
POST _aliases { "actions": [
  { "remove": { "index": "orders_v1", "alias": "orders" } },
  { "add":    { "index": "orders_v2", "alias": "orders", "is_write_index": true } } ] }

PUT orders_v1/_block/write
POST orders_v1/_split/orders_v1_x2 { "settings": { "index.number_of_shards": 4 } }   # 2 → 4: hợp lệ
POST orders_v1/_split/orders_v1_x3 { "settings": { "index.number_of_shards": 3 } }   # 2 → 3: kỳ vọng bị từ chối
```

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Cluster có 5 node master-eligible. Mạng tách thành nhóm 3 và nhóm 2. Mỗi nhóm làm gì?
> Nhóm 3 có đa số (3/5): bầu master, tiếp tục nhận ghi. Nhóm 2 không bầu được: từ chối ghi theo `no_master_block`, vẫn có thể trả lời đọc trên dữ liệu cục bộ.

> [!question]- Câu 2. Vì sao master phải thoái vị khi không commit được state trong 30 giây, thay vì cứ thử lại?
> Không gom được đa số là dấu hiệu nó có thể đang ở phía thiểu số. Thoái vị cho phép phía có đa số (nếu có) bầu master khác, và ngăn master cũ tiếp tục coi mình có thẩm quyền.

> [!question]- Câu 3. Index 3 shard cần lên 5 shard. Dùng split được không?
> Không: 5 không phải bội của 3. Phải reindex (hoặc split lên 6).

> [!question]- Câu 4. Cluster 6 data node, 300 GB dữ liệu mỗi ngày, giữ 30 ngày, 1 replica. Vì sao "mỗi ngày một index 1 shard" không ổn, và "mỗi ngày một index 60 shard" cũng không ổn?
> 1 shard: 300 GB mỗi shard, gấp sáu lần mức trên của khuyến nghị, khôi phục chậm và không song song hoá. 60 shard: 5 GB mỗi shard, thành 3600 shard (cả replica) cho 30 ngày, gần hết ngân sách 1000 shard mỗi node. Khoảng 8–10 primary shard (30–40 GB mỗi shard), hoặc rollover theo kích thước, là hợp lý.

> [!question]- Câu 5. Đĩa một node chạm 95%. Điều gì xảy ra với lệnh **xoá** doc trên các index liên quan?
> Khoá ở flood stage là "chỉ đọc, cho phép xoá": lệnh xoá index vẫn chạy được để giải phóng chỗ. Xoá từng doc thì không giải phóng dung lượng ngay (cần merge).

> [!question]- Câu 6. Trong lúc reindex `v1 → v2`, một doc ở `v1` được cập nhật sau khi nó đã được chép. Chuyện gì xảy ra nếu bạn chỉ đổi alias khi reindex xong?
> `v2` giữ bản cũ của doc đó: mất cập nhật. Cần bắt kịp bằng cách phát lại thay đổi từ nguồn gốc với thứ tự phiên bản đúng, hoặc ghi kép trong lúc chuyển.

---

## 12. Checklist thực hành

- [ ] Đúng ba (hoặc nhiều hơn, lẻ) node master-eligible, trên các vùng lỗi khác nhau; node master chuyên dụng với cluster lớn.
- [ ] `cluster.initial_master_nodes` không còn trong cấu hình của cluster đã chạy.
- [ ] Quy trình bảo trì tắt từng node một và chờ cluster ổn định.
- [ ] Có cảnh báo đĩa trước mức low watermark; biết ba mức 85/90/95 đang đặt thế nào.
- [ ] Biết tổng số shard, số shard mỗi node, kích thước shard lớn nhất và nhỏ nhất.
- [ ] Ứng dụng chỉ truy cập qua alias hoặc data stream, không dùng tên index thật.
- [ ] Dữ liệu theo thời gian dùng rollover theo kích thước; hết hạn thì xoá cả index.
- [ ] Có snapshot định kỳ và đã thử khôi phục; không coi replica là backup.
- [ ] Biết mình chạy Elasticsearch hay OpenSearch, bản nào, theo giấy phép nào, và tính năng vòng đời nào thật sự có.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]] · [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25]] · [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Quorum = hơn một nửa voting configuration; tự điều chỉnh, phải chờ; không tắt từ một nửa trở lên; 3–4 node chịu được một, ≤ 2 thì không; mất đa số thì không khả dụng | K1 |
| Voting configuration khác tập master-eligible; `auto_shrink` mặc định true; số chẵn bỏ bớt một và lý do; cần ít nhất ba node; bootstrap phải từ bên ngoài, sai thì thành hai cluster | K2 |
| Nội dung cluster state; chỉ master sửa, từng lô; hai pha publish/commit; diff; 30s và 90s cùng hệ quả | K3 |
| Follower/leader check; bỏ qua timeout khi đứt kết nối; kiểm tra đường dẫn dữ liệu | K4 |
| Mặc định 1s/10s/3; tham số bầu cử; `publish.timeout`, `follower_lag.timeout`; `no_master_block` = write; chỉ dẫn về `initial_master_nodes` | K5 |
| Vấn đề của Zen và `minimum_master_nodes`; thay đổi ở 7.0; bầu dưới một giây; kiểm chứng hình thức; không tự hồi phục khi mất nửa số node; thứ tự khôi phục | K6 (blog 2019) |
| 10–50 GB; 200 triệu doc; trần 2 147 483 519; 1000/3000 shard mỗi node; 1 GB heap cho 3000 index; một luồng mỗi shard; chi phí theo segment và field; xoá index thay vì doc; cách sửa oversharding và shard quá lớn; rollover theo kích thước | K7 |
| Watermark 85/90/95 và hệ quả; `allocation.enable`; 2 recovery, 2 rebalance; `desired_balance` và trọng số; awareness | K8 |
| Định nghĩa các tier; searchable snapshot ở cold/frozen; `_tier_preference` và mặc định; `migrate` | K9 |
| Alias: đổi nguyên tử, `is_write_index`, filter, routing | K10 |
| Split: hard link, băm lại, ràng buộc bội số, khoá ghi, cluster xanh | K11 |
| Data stream: backing index, write index, `@timestamp`, rollover, đọc tản ra, hạn chế update/delete, cách đặt tên | K12 |
| Giấy phép Elasticsearch: SSPL/AGPLv3/ELv2; AGPL từ 9/2024; đổi từ Apache 2.0 ở 7.11 | K13 |
| OpenSearch Software Foundation thuộc Linux Foundation, 16/9/2024; dự án lập năm 2021, trước đó do AWS chủ trì | K14 |
| OpenSearch cấp phép Apache 2.0; chứa mã Elasticsearch từng cấp phép Apache | K15 |
| Phiên bản OpenSearch | O1 |
| Công thức định tuyến cho index tạo từ 9.4; `number_of_shards` mặc định 1, tối đa 1024 | E1 (đã mở khi viết SRCH-01) |
| Bảng tỷ lệ doc đổi shard ở mục 6.1 | Tôi tính bằng Python ngày 2026-12-23 (CRC32, 200 000 ID) |
| ◇ Các mục đánh dấu ◇ | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **K1** — Elasticsearch docs, *Quorum-based decision making*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/discovery-cluster-formation/modules-discovery-quorums
- **K2** — Elasticsearch docs, *Voting configurations*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/discovery-cluster-formation/modules-discovery-voting
- **K3** — Elasticsearch docs, *Cluster state*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/discovery-cluster-formation/cluster-state-overview
- **K4** — Elasticsearch docs, *Cluster fault detection*: https://www.elastic.co/docs/deploy-manage/distributed-architecture/discovery-cluster-formation/cluster-fault-detection
- **K5** — Elasticsearch docs, *Discovery and cluster formation settings*: https://www.elastic.co/docs/reference/elasticsearch/configuration-reference/discovery-cluster-formation-settings
- **K6** — Elastic blog (2019), *A new era for cluster coordination in Elasticsearch*: https://www.elastic.co/blog/a-new-era-for-cluster-coordination-in-elasticsearch
- **K7** — Elasticsearch docs, *Size your shards*: https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/size-shards
- **K8** — Elasticsearch docs, *Cluster-level shard allocation and routing settings*: https://www.elastic.co/docs/reference/elasticsearch/configuration-reference/cluster-level-shard-allocation-routing-settings
- **K9** — Elasticsearch docs, *Data tiers*: https://www.elastic.co/docs/manage-data/lifecycle/data-tiers
- **K10** — Elasticsearch docs, *Aliases*: https://www.elastic.co/docs/manage-data/data-store/aliases
- **K11** — Elasticsearch API, *Split an index*: https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-indices-split
- **K12** — Elasticsearch docs, *Data streams*: https://www.elastic.co/docs/manage-data/data-store/data-streams
- **K13** — Elastic, *FAQ on software licensing*: https://www.elastic.co/pricing/faq/licensing
- **K14** — Linux Foundation, thông cáo ngày 16/9/2024 về OpenSearch Software Foundation: https://www.linuxfoundation.org/press/linux-foundation-announces-opensearch-software-foundation-to-foster-open-collaboration-in-search-and-analytics
- **K15** — Kho mã OpenSearch: https://github.com/opensearch-project/OpenSearch
- **O1** — OpenSearch releases: https://github.com/opensearch-project/OpenSearch/releases

> Lưu ý trung thực: (1) **Không lab cluster nào được chạy**; phép tính ở mục 6.1 dùng CRC32 chứ không phải hàm băm của Elasticsearch. (2) Các điểm ◇ chưa đối chiếu: tên gọi *cluster manager* và ISM của OpenSearch; mô tả kịch bản split-brain cổ điển (hai nửa cùng bầu master khi `minimum_master_nodes` đặt thấp) là kiến thức phổ biến, bài K6 chỉ nêu hậu quả chung; so sánh với Raft; ràng buộc của shrink; độ trễ cấp phát lại khi node rời và mặc định một phút của nó; tính năng nào của Elastic cần giấy phép trả phí; lệnh xem version cluster state. (3) Trang K8 bị cắt trước `cluster.max_shards_per_node`; con số 1000 lấy từ trang K7, vốn mô tả giới hạn chứ không gọi đích danh đó là mặc định. (4) Trang K13 không liệt kê ELv2 cấm gì và tính năng nào miễn phí; tôi không nêu. (5) Trang K14 không nhắc tới giấy phép; Apache 2.0 lấy từ K15. (6) Quy trình reindex ở mục 7.2 và phần giải thích "vì sao hai pha", "vì sao không thể có hai master" là diễn giải của tôi từ K1–K3, K10, không phải trích nguyên từ tài liệu. (7) Lời giải câu tự kiểm tra 4 là ước lượng theo các khuyến nghị ở K7. (8) Tôi không tìm được tài liệu OpenSearch tương ứng cho các mặc định trong bài.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|SRCH-04 Thực thi truy vấn và aggregation]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search|SRCH-06 Đồng bộ từ database gốc, và vector/hybrid search]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed]] · [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|GR-02 Neo4j bên trong: lưu trữ native, khoá, isolation và cluster Raft]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
