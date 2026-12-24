---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, cassandra, scylladb, wide-column, consistent-hashing, vnode, tunable-consistency, quorum, hinted-handoff, read-repair, merkle-tree, gossip, failure-detector, last-write-wins, learning]
aliases: [Cassandra consistent hashing, vnode, tunable consistency, R + W > N, hinted handoff, read repair, anti-entropy repair, Merkle tree, gossip, phi accrual, last write wins]
---

# WC-03 — Phân tán: token ring, tunable consistency và ba cơ chế sửa replica

> **Bài này dành cho ai?** Bạn đã hiểu mô hình dữ liệu ([[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]]) và storage engine trên một node ([[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]]). Bài này trả lời phần còn lại: dữ liệu được rải lên các node ra sao, "QUORUM" bảo đảm đúng điều gì và không bảo đảm điều gì, các replica lệch nhau được kéo về bằng cách nào, và vì sao **đồng hồ** là một phần của tính đúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vnode giải quyết vấn đề gì của vòng token một-token-mỗi-node, và phải trả giá bằng gì?
> 2. `R + W > RF` bảo đảm chính xác điều gì? Vì sao nó **không** phải linearizability?
> 3. Một lệnh ghi bị timeout: nó đã được ghi hay chưa?
> 4. Hinted handoff, read repair và anti-entropy repair khác nhau ở thời điểm chạy, phạm vi và mức bảo đảm thế nào?
> 5. Failure detector quyết định một node "chết" sau bao lâu, và vì sao hai node có thể không đồng ý với nhau?
> 6. Vì sao một máy có đồng hồ nhanh 5 giây có thể làm mất lệnh ghi của máy khác mà không ai thấy lỗi?

> [!summary] TL;DR (7 dòng)
> 1. Partition key → token → vị trí trên vòng; RF replica là RF **node khác nhau** gặp đầu tiên theo chiều kim đồng hồ. Không có leader cho dữ liệu.
> 2. Vnode chia mỗi node thành nhiều dải nhỏ để cân bằng và mở rộng mượt; đổi lại, mỗi node chia replica với nhiều node hơn nên repair và xác suất mất quorum đều tăng.
> 3. Ghi luôn gửi tới **mọi** replica; consistency level chỉ quyết định coordinator **chờ** bao nhiêu xác nhận.
> 4. `R + W > RF` bảo đảm tập đọc giao tập đã xác nhận ghi. Nó không cho thứ tự toàn cục, không cho rollback, không cho isolation.
> 5. Xung đột được giải bằng **last-write-wins theo timestamp của từng cell**. Đồng hồ sai là dữ liệu sai, âm thầm.
> 6. Ba cơ chế chống lệch: hint (lúc ghi, best-effort, 3 giờ), read repair (lúc đọc, chỉ dữ liệu được đọc), repair bằng Merkle tree (toàn bộ, do người vận hành chạy).
> 7. Gossip mỗi giây lan trạng thái cụm; failure detector kiểu phi accrual quyết định **cục bộ** ai sống ai chết, với ngưỡng mặc định tương đương khoảng 18 giây im lặng.

---

## 0. Ẩn dụ: hội đồng không có chủ toạ

Hình dung một hội đồng lưu trữ gồm nhiều thư ký ngồi quanh bàn tròn. Mỗi hồ sơ được giao cho **ba thư ký ngồi liền nhau** tính từ một vị trí do số hồ sơ quyết định. Không ai là chủ toạ. Người mang hồ sơ tới đưa cho bất kỳ thư ký nào; thư ký đó chuyển cho cả ba người phụ trách, và báo "xong" khi đủ **hai** người gật đầu. Người thứ ba có thể đang ra ngoài: người chuyển ghi một mẩu giấy nhắc để đưa sau. Khi hai bản khác nhau, bản có **dấu giờ muộn hơn** thắng, và dấu giờ là do đồng hồ đeo tay của người gửi.

| Hội đồng | Cassandra |
|---|---|
| Vị trí quanh bàn | Token trên vòng |
| Ba thư ký liền nhau | RF = 3 replica |
| Thư ký nhận hồ sơ | Coordinator (bất kỳ node nào) |
| Chờ hai người gật đầu | Consistency level QUORUM |
| Mẩu giấy nhắc | Hint |
| Dấu giờ muộn hơn thắng | Last-write-wins |
| Hỏi thăm nhau mỗi giây xem ai còn ngồi đó | Gossip + failure detector |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Cassandra **5.0.9** là GA mới nhất; 6.0 ở giai đoạn alpha. [C1][C2] Bài mô tả 5.0.
> - Mặc định 5.0: `num_tokens: 16`, `allocate_tokens_for_local_replication_factor: 3`, `max_hint_window: 3h`, `phi_convict_threshold: 8` (dòng chú thích), `endpoint_snitch: SimpleSnitch`. [C4]
> - Từ 4.0: tuỳ chọn bảng `read_repair` (`BLOCKING`/`NONE`) thay cho `read_repair_chance`; read repair nền bị bỏ. [Y3]
> - Cassandra 6.0 (chưa GA) chuyển metadata cụm từ gossip sang một dịch vụ có log thứ tự (*Cluster Metadata Service*) và đưa điều phối repair tự động vào trong database, theo bài tổng hợp của Instaclustr. [I1] Tôi chưa mở được tài liệu 6.0 chính thức, nên bài không dựa vào chi tiết của hai tính năng này.

---

## 2. Vòng token và chọn replica

![[Database-Mastery/assets/dbm-wc-03-vong-token-replica-quorum.svg]]

### 2.1 Consistent hashing

Mỗi partition key được băm thành một token; các node chiếm các vị trí token trên một vòng. Để tìm replica của một key, đi từ token của nó theo chiều kim đồng hồ cho tới khi gặp đủ RF **node vật lý khác nhau**, bỏ qua các vnode của node đã chọn; replication strategy có thể bỏ qua thêm node cùng rack hoặc cùng datacenter. [Y1]

Điểm khác căn bản với sharding kiểu "hash mod N": thêm hay bớt một node chỉ làm đổi chủ các dải token **kề nó**, không xáo lại toàn bộ.

### 2.2 Vnode: nhiều token cho một node

Với một token mỗi node, thêm node thứ N+1 chỉ lấy dữ liệu của **một** hàng xóm, và muốn cân bằng phải dời token của mọi node. Vnode cho mỗi node nhiều token rải quanh vòng. Lợi ích theo tài liệu: node mới nhận lượng dữ liệu gần đều từ nhiều node; node rời đi trả dữ liệu gần đều; tải truy vấn của một node chết được chia cho nhiều node. [Y1]

Cái giá cũng được nêu rõ: mỗi token đưa thêm tới **2 × (RF − 1)** hàng xóm, nên càng nhiều token thì xác suất một sự cố nhiều node làm mất quorum ở một dải nào đó càng cao, và số thao tác repair trên toàn cụm tăng. Cassandra 2.x mặc định 256 token chọn ngẫu nhiên; từ 3.x có bộ cấp phát token tất định cho phép dùng ít token hơn nhiều. [Y1] Mặc định 5.0 là 16 token với bộ cấp phát theo RF = 3. [C4]

Tôi mô phỏng bằng Python (token **ngẫu nhiên**, 12 node, 200 lần thử) để thấy hai mặt của đánh đổi:

| Vnode mỗi node | Node nặng nhất / lý tưởng | Độ lệch chuẩn / lý tưởng | Số node chung replica với một node (cụm 60 node, RF = 3) |
|---|---|---|---|
| 1 | 3,08 | 0,90 | 4,0 |
| 4 | 1,90 | 0,44 | 14,3 |
| 16 | 1,45 | 0,24 | 38,5 |
| 64 | 1,22 | 0,12 | 58,2 |
| 256 | 1,11 | 0,06 | 59,0 |

Đọc bảng: với token ngẫu nhiên, 16 vnode vẫn để node nặng nhất gánh gần 1,5 lần mức lý tưởng (đó là lý do 5.0 dùng bộ cấp phát tất định thay vì ngẫu nhiên [Y1][C4]); còn với 256 vnode, **mọi** node khác trong cụm 60 node đều chung ít nhất một dải với bạn, tức bất kỳ hai node nào chết cùng lúc cũng làm một số dải chỉ còn 1/3 replica.

### 2.3 Replication strategy

- **NetworkTopologyStrategy (NTS):** RF đặt riêng cho từng datacenter. Nếu số rack ≥ RF, mỗi replica nằm ở một rack khác nhau. Tài liệu nói production nên dùng NTS kể cả khi chỉ có một datacenter. [Y1]
- **SimpleStrategy:** một RF cho cả cụm, bỏ qua datacenter và rack; chỉ hợp cho thử nghiệm. [Y1]
- Bẫy topology: rack kích thước không đều làm lệch tải; một node đơn lẻ được bootstrap vào **một rack mới** sẽ thành replica cho toàn bộ vòng. [Y1]
- `endpoint_snitch` mặc định là `SimpleSnitch` [C4], tức không biết rack/datacenter: phải đổi trước khi dùng NTS nhiều rack.

---

## 3. Tunable consistency

### 3.1 Coordinator làm gì

Bất kỳ node nào nhận request đều làm coordinator. **Ghi luôn được gửi tới mọi replica**; consistency level (CL) chỉ quy định coordinator chờ bao nhiêu xác nhận trước khi trả lời client. Đọc thì thường chỉ liên hệ đủ số replica để đạt CL (cộng thêm một nếu speculative retry kích hoạt). [Y1]

| CL | Chờ gì | Ghi chú |
|---|---|---|
| `ONE` / `TWO` / `THREE` | 1 / 2 / 3 replica | |
| `QUORUM` | Đa số trên **toàn bộ** replica: ⌊n/2⌋ + 1 | Tính trên tổng RF mọi datacenter |
| `LOCAL_QUORUM` | Đa số trong datacenter của coordinator | Không chờ datacenter khác |
| `EACH_QUORUM` | Đa số trong **mỗi** datacenter | |
| `LOCAL_ONE` | 1 replica, không đọc sang datacenter khác | |
| `ALL` | Mọi replica | Một node chết là thất bại |
| `ANY` | Chỉ cho ghi: 1 replica **hoặc** coordinator lưu được hint | Yếu nhất |

Nguồn: [Y1].

### 3.2 `R + W > RF` bảo đảm gì

Nếu lệnh ghi được W replica xác nhận và lệnh đọc hỏi R replica với R + W > RF, hai tập đó **giao nhau ít nhất một node**, nên lệnh đọc thấy ít nhất một bản chứa lệnh ghi đó; phép gộp theo timestamp chọn bản mới nhất. Với RF = 3, `QUORUM` cho cả đọc lẫn ghi là 2 + 2 > 3. [Y1]

Trang guarantees xếp Cassandra về phía Availability + Partition tolerance của CAP và mô tả bảo đảm cho ghi một bảng là **eventual consistency**: mọi cập nhật cuối cùng tới mọi replica, các phiên bản lệch nhau có thể tồn tại tạm thời. [Y5] Mục 7.1 chỉ ra những gì công thức quorum **không** cho.

### 3.3 Đường đọc có digest

Với CL lớn hơn ONE, coordinator gửi **một** yêu cầu đọc đầy đủ tới replica nhanh nhất (theo dynamic snitch) và yêu cầu **digest** (chỉ hash, tiết kiệm băng thông) tới các replica còn lại cần cho CL. Nếu hash của dữ liệu đầy đủ khớp các digest thì trả kết quả; nếu lệch thì chuyển sang read repair (mục 5.2). [Y3]

---

## 4. Last-write-wins và đồng hồ

![[Database-Mastery/assets/dbm-wc-03-lww-dong-ho-lech.svg]]

Mỗi mutation mang một timestamp, do **client** cung cấp hoặc lấy từ đồng hồ của **coordinator** nếu client không gửi. Xung đột được giải bằng last-write-wins; timestamp gắn theo **từng cột**, nên cập nhật vào các khoá chính khác nhau trong cùng partition không xung đột nhau. Tài liệu viết thẳng rằng tính đúng của Cassandra phụ thuộc vào các đồng hồ này và khuyên chạy đồng bộ thời gian như NTP. [Y1]

Ba tính chất cần khắc sâu:

1. **Không có phát hiện xung đột.** Hai lệnh ghi đồng thời vào một cell: một cái thắng, cái kia biến mất, cả hai client đều nhận thành công.
2. **Thứ tự theo timestamp, không theo thứ tự đến.** Lệnh đến sau với timestamp nhỏ hơn được ghi rồi bị che (hình trên).
3. **Gộp theo cell có thể tạo ra hàng chưa ai ghi.** Hai mutation vào cùng một hàng: `UPDATE … SET a = 1` ở t=10 và `UPDATE … SET a = 2, b = 2` ở t=9. Kết quả gộp là `(a = 1, b = 2)`: cột `a` lấy bản t=10, cột `b` chỉ có bản t=9. Không client nào từng ghi tổ hợp đó.

Khi hai cell có timestamp **bằng nhau**, kết quả được phân xử bằng quy tắc tất định trên nội dung cell ◇ (tombstone thắng dữ liệu sống, rồi so giá trị), nên các replica vẫn hội tụ, nhưng về giá trị nào thì không liên quan tới ý định của ai.

So với PostgreSQL: ở đó thứ tự commit do một primary quyết định bằng LSN; đồng hồ máy không tham gia vào tính đúng. Ở đây đồng hồ **là** bộ sắp thứ tự.

---

## 5. Ba cơ chế kéo replica về khớp nhau

![[Database-Mastery/assets/dbm-wc-03-ba-co-che-sua-replica.svg]]

### 5.1 Hinted handoff

Khi một replica chết hoặc lệnh ghi tới nó timeout (mặc định `write_request_timeout` 2000 ms), coordinator lưu một **hint** vào thư mục hints trên đĩa cục bộ của mình. Mỗi hint gồm ID, replica đích, mutation đã tuần tự hoá, timestamp của mutation và phiên bản; các hint nối vào cùng file, nén LZ4 mặc định. Khi replica quay lại (báo qua gossip), coordinator phát lại hint. [Y2]

Giới hạn [Y2][C4]:

- Chỉ giữ hint cho node chết tối đa `max_hint_window` = **3 giờ**. Chết lâu hơn: không còn hint mới.
- Phát lại bị giới hạn `hinted_handoff_throttle` = 1024 KiB/s mỗi luồng, `max_hints_delivery_threads` = 2. Ví dụ trong tài liệu: restart 10 phút ở lưu lượng 100 Mbps sinh khoảng 7 GiB hint, mất khoảng **2 giờ** để phát lại với mặc định.
- `hints_flush_period` 10 giây và flush không kèm fsync: hint có thể mất nếu coordinator sập.
- Hint giữ **timestamp gốc**, nên phát lại là idempotent và không đè được dữ liệu mới hơn.

Tài liệu gọi hint là best-effort và không thay thế repair. [Y2]

### 5.2 Read repair

Khi digest lệch (mục 3.3): coordinator gửi đọc đầy đủ tới replica chỉ trả digest, gộp các bản theo timestamp (gộp theo cột nếu cần), **ghi phần thiếu về các replica lạc hậu tham gia lần đọc**, rồi trả bản mới nhất. [Y3]

Tuỳ chọn bảng `read_repair` [Y3]:

| Giá trị | Hành vi | Cho | Không cho |
|---|---|---|---|
| `BLOCKING` (mặc định) | Chờ các lệnh ghi sửa đạt CL rồi mới trả lời | **Đọc quorum đơn điệu**: lần đọc quorum sau không trả dữ liệu cũ hơn lần trước, kể cả sau một lệnh ghi quorum thất bại | Tính nguyên tử ghi mức partition |
| `NONE` | Coordinator vẫn gộp để trả lời nhưng không ghi sửa | Tính nguyên tử ghi mức partition | Đọc quorum đơn điệu |

Vì sao `BLOCKING` phá tính nguyên tử: read repair chỉ sửa **phần dữ liệu mà SELECT đọc**. Một batch ghi 5 hàng vào một partition, mới tới 1 replica; một lần đọc **một hàng** sẽ sửa đúng hàng đó sang replica khác, làm batch "hiện ra một phần" trên các replica đó. [Y3]

Giới hạn khác: không có read repair ở `ONE`/`LOCAL_ONE` vì không gửi digest; dữ liệu không ai đọc thì không bao giờ được sửa theo đường này. [Y3]

### 5.3 Anti-entropy repair

Repair so sánh dữ liệu giữa các replica trên các dải token chung và stream phần khác biệt. Việc so sánh dùng **Merkle tree**: một cây các hash, cho phép hai node tìm ra dải nào khác nhau mà không gửi dữ liệu. [Y4] Mỗi replica phải đọc toàn bộ dữ liệu trong dải để dựng cây, nên repair tốn nhiều I/O đĩa và mạng. [Y4]

- **Full** xét mọi dữ liệu trong dải; **incremental** chỉ xét dữ liệu ghi từ lần incremental trước, và là kiểu **mặc định**. Dữ liệu đã đánh dấu repaired không được xét lại, nên tài liệu khuyên thỉnh thoảng vẫn chạy full để bắt hỏng dữ liệu, lỗi vận hành hay bug. [Y4]
- `-pr` chỉ repair các dải mà node là replica đầu tiên; chạy `nodetool repair -pr` trên **mọi** node ở mọi datacenter thì phủ đủ cụm mà không trùng việc. [Y4]
- `--preview` dựng cây và báo lượng cần stream mà không stream; `--validate` kiểm tra dữ liệu đã repaired có khớp giữa các node không. [Y4]
- Lịch gợi ý: incremental mỗi 1–3 ngày và full mỗi 1–3 tuần; nếu không dùng incremental thì full mỗi 5 ngày. Tối thiểu: với `gc_grace_seconds` 10 ngày, mỗi node được repair ít nhất mỗi 7 ngày. [Y4]
- Trong 5.0, repair **không tự chạy**; người vận hành gọi `nodetool` (hoặc dùng công cụ điều phối bên ngoài). [Y4]

Độ phân giải của Merkle tree là hữu hạn: một lá phủ một dải token chứa nhiều partition, nên chỉ một hàng lệch cũng khiến cả dải của lá đó bị stream lại ◇ (hiện tượng *over-streaming*; trang tài liệu tôi mở không mô tả độ sâu cây).

### 5.4 Ba cơ chế cạnh nhau

| | Hint | Read repair | Anti-entropy repair |
|---|---|---|---|
| Chạy khi | Ghi gặp replica chết/chậm | Đọc ở CL > ONE thấy digest lệch | Người vận hành kích hoạt |
| Phạm vi | Các mutation trong ≤ 3 giờ | Đúng dữ liệu vừa đọc | Toàn bộ dải token |
| Bảo đảm | Best-effort | Cho các replica tham gia lần đọc | Đầy đủ |
| Chi phí | Đĩa coordinator, lưu lượng phát lại | Thêm độ trễ cho lần đọc đó | Đọc toàn bộ + băm + stream |

Chỉ cơ chế thứ ba bảo đảm tombstone tới mọi replica trước `gc_grace_seconds`, điều kiện để dữ liệu đã xoá không sống lại (WC-02 mục 7.1).

---

## 6. Gossip và failure detector

### 6.1 Gossip

Gossip lan truyền thông tin thành viên, phiên bản giao thức, metadata token và phiên bản schema. Trạng thái được đánh phiên bản bằng cặp **(generation, version)**: generation là mốc thời gian tăng dần (đổi khi node khởi động lại), version là đồng hồ logic tăng khoảng mỗi giây. **Mỗi giây**, mỗi node: cập nhật heartbeat của mình, gossip với **một** node ngẫu nhiên, thử theo xác suất với các node đang không liên lạc được, và gossip với một seed nếu bước ngẫu nhiên chưa trúng seed. [Y1]

Thông tin lan theo kiểu dịch tễ: số vòng để tới mọi node tăng cỡ log của kích thước cụm ◇. Seed chỉ là điểm vào để tìm cụm; các node không cần thống nhất danh sách seed. [Y1]

### 6.2 Failure detector

Mỗi node chạy một biến thể của **Phi Accrual Failure Detector** (Hayashibara và cộng sự, 2004) và **tự quyết định** về từng node khác; trạng thái UP/DOWN là quyết định cục bộ, **không** được gossip. Khi heartbeat của một node ngừng tăng đủ lâu, nó bị "convict": đọc không còn được định tuyến tới nó, ghi thì thành hint. [Y1]

Mã nguồn 5.0 cho thấy cài đặt đơn giản hơn bài báo gốc [F1]:

- Mỗi node giữ một cửa sổ 1000 khoảng cách giữa các heartbeat gần nhất của từng peer.
- φ thô = (thời gian từ heartbeat cuối) / (trung bình các khoảng cách). Tuyến tính, không phải dạng log của bài báo.
- Convict khi `PHI_FACTOR × φ > phi_convict_threshold`, với `PHI_FACTOR = 1 / ln(10) ≈ 0,434`; chú thích trong mã nói hằng số này chỉ để tương thích ngược với ý nghĩa của ngưỡng.
- Khoảng cách lớn hơn mức tối đa bị **bỏ khỏi mẫu**; nếu chính node đang đánh giá vừa bị tạm dừng lâu (ví dụ GC), nó ghi cảnh báo và **không** convict ai trong lượt đó.

Hệ quả số học (tôi tính): với ngưỡng mặc định 8 [C4] và khoảng heartbeat trung bình 1 giây, convict xảy ra sau 8 / 0,434 ≈ **18,4 giây** im lặng. Mạng hay rớt làm trung bình tăng lên 2 giây thì thành khoảng 37 giây: detector tự nới theo chất lượng mạng quan sát được.

Cassandra **không** tự loại một node chết khỏi vòng: node chỉ bị gỡ khỏi gossip khi người vận hành decommission hoặc thay thế nó, để tránh cân bằng lại không cần thiết. [Y1]

---

## 7. Những vấn đề hóc búa

### 7.1 QUORUM đọc + QUORUM ghi không phải linearizable

**Hiện tượng.** Hệ thống dùng `QUORUM` cho mọi thao tác nhưng vẫn gặp: (a) lệnh ghi báo timeout mà dữ liệu vẫn hiện; (b) hai client đọc-sửa-ghi cùng một hàng, một cập nhật mất; (c) một batch hiện ra từng phần.

**Nguyên nhân ở mức cơ chế.**

- *Timeout không phải thất bại.* Ghi được gửi tới mọi replica [Y1]; nếu chỉ 1/3 kịp xác nhận, client nhận timeout nhưng replica đó **đã ghi** và không có rollback. Về sau hint/read repair/repair lan nó ra. Trạng thái đúng của một lệnh ghi timeout là "không biết".
- *Không có isolation.* Đọc-rồi-ghi của hai client đan xen; lệnh ghi sau (theo timestamp) thắng trọn vẹn. Quorum bảo đảm bạn **thấy** bản mới nhất đã xác nhận, không bảo đảm không ai ghi chen giữa đọc và ghi của bạn.
- *Không có thứ tự toàn cục ngoài timestamp* (mục 4).

**Hệ thống cho gì.** `read_repair = BLOCKING` cho đọc quorum đơn điệu sau một lệnh ghi dở dang [Y3]. Muốn compare-and-set thật phải dùng lightweight transaction (Paxos, WC-04), với chi phí gấp nhiều lần.

**Phát hiện.** Phân biệt trong mã lỗi: `WriteTimeout` (không biết) với `Unavailable` (coordinator biết ngay không đủ replica sống nên **không gửi**) ◇.

**Xử lý.** Mọi lệnh ghi idempotent để thử lại an toàn khi timeout; không đọc-sửa-ghi ở CL thường cho dữ liệu cần tính đúng; dùng LWT hoặc đẩy bất biến đó sang hệ có giao dịch.

### 7.2 Đồng hồ lệch: mất ghi âm thầm và "tombstone tương lai"

**Hiện tượng.** Một cập nhật "không ăn"; hoặc sau khi xoá một hàng, mọi lệnh `INSERT` lại hàng đó đều thành công nhưng đọc không thấy.

**Nguyên nhân.** LWW theo timestamp (mục 4). Trường hợp thứ hai: lệnh `DELETE` mang timestamp **ở tương lai** (đồng hồ nhanh, hoặc `USING TIMESTAMP` sai đơn vị mili/micro giây). Tombstone đó che mọi lệnh ghi có timestamp nhỏ hơn cho tới khi thời gian thật vượt qua nó; nếu lệch đơn vị ×1000 thì là hàng nghìn năm.

**Hệ thống có gì.** Guardrail `maximum_timestamp_warn_threshold` / `fail` và `minimum_timestamp_*` tồn tại trong `cassandra.yaml` nhưng **không đặt** theo mặc định; `user_timestamps_enabled` mặc định `true`. [C4]

**Phát hiện.** `SELECT writetime(col)` so với thời gian hiện tại; giám sát offset NTP trên mọi node **và mọi máy client** nếu driver sinh timestamp phía client (mặc định ở nhiều driver hiện đại ◇).

**Xử lý.** Đồng bộ thời gian nghiêm ngặt và cảnh báo khi lệch; bật guardrail timestamp; cấm `USING TIMESTAMP` trừ khi có lý do (di trú dữ liệu); với bất biến quan trọng dùng LWT (thứ tự do Paxos quyết định, không do đồng hồ).

### 7.3 Nhiều datacenter: `LOCAL_QUORUM` không giao nhau

**Hiện tượng.** Ghi ở DC1 bằng `LOCAL_QUORUM`, đọc ngay ở DC2 bằng `LOCAL_QUORUM`: thấy dữ liệu cũ.

**Nguyên nhân.** Với RF = 3 mỗi DC, tổng 6 replica. `LOCAL_QUORUM` ghi chờ 2 node của DC1; `LOCAL_QUORUM` đọc hỏi 2 node của DC2. Hai tập **không có node chung**. R + W > RF phải tính trên **cùng một tập replica**: ở đây R + W = 4 ≤ 6. Lệnh ghi vẫn được gửi sang DC2 [Y1] nhưng không ai chờ nó.

**Đánh đổi.** `QUORUM` (4/6) hoặc `EACH_QUORUM` cho giao nhau xuyên DC nhưng mỗi thao tác chịu độ trễ liên DC và **mất sẵn sàng khi đứt liên kết DC**. `LOCAL_QUORUM` giữ độ trễ thấp và sống sót khi mất một DC, đổi lại chỉ nhất quán trong từng DC.

**Xử lý.** Ghim mỗi người dùng/phiên vào một DC để "đọc cái mình vừa ghi" luôn đúng trong DC đó; chấp nhận eventual consistency giữa các DC; thiết kế ghi idempotent và giao hoán được.

### 7.4 Node chậm chứ không chết

**Hiện tượng.** Một node bị đĩa hỏng dần hoặc GC dài. p99 của cả cụm xấu đi dù 11/12 node khoẻ.

**Nguyên nhân.** Failure detector dựa trên heartbeat gossip: node chậm vẫn gossip đều nên **không bao giờ bị convict**. Coordinator vẫn gửi request tới nó và chờ.

**Hệ thống có gì.** (a) *Dynamic snitch* xếp hạng replica theo độ trễ quan sát và ưu tiên replica nhanh cho đọc đầy đủ [Y3]; (b) *speculative retry*: nếu replica được chọn trả lời chậm hơn ngưỡng (mặc định của bảng `99PERCENTILE` [C2]), coordinator gửi thêm yêu cầu tới replica khác [Y3]; (c) với ghi, CL < ALL nghĩa là không cần chờ node chậm nhất.

**Giới hạn.** Node chậm làm coordinator giữ request lâu hơn, tích hint cho nó, và khi nó hồi lại thì nhận một trận phát lại hint (mục 5.1).

**Xử lý.** Giám sát độ trễ **theo từng node**, không chỉ trung bình cụm; có quy trình chủ động cho node bệnh rời vòng phục vụ (`nodetool disablebinary`/`disablegossip` ◇) thay vì chờ nó chết hẳn.

### 7.5 Repair: bắt buộc, đắt, và dễ trễ

**Hiện tượng.** Repair chạy 9 ngày cho một vòng, `gc_grace_seconds` là 10 ngày; một lần repair thất bại là vỡ hạn.

**Nguyên nhân.** Chi phí repair tỷ lệ với **lượng dữ liệu** (đọc và băm toàn bộ) chứ không với lượng lệch; số dải phải xử lý tăng theo số vnode [Y1]; lệch một hàng kéo theo stream cả lá ◇.

**Hệ thống có gì.** Incremental repair giảm lượng phải băm bằng cách bỏ qua SSTable đã repaired [Y4], đổi lại ràng buộc compaction (hai tập SSTable không gộp chéo, WC-02 mục 6). `-pr` tránh làm trùng. [Y4]

**Phát hiện.** Ghi nhận thời điểm hoàn tất repair gần nhất cho từng bảng/dải; `nodetool repair --preview` để ước lượng độ lệch mà không stream. [Y4]

**Xử lý.** Dùng công cụ điều phối chia nhỏ theo dải con và thử lại từng phần ◇; giữ số vnode thấp (mặc định 16 [C4]); giữ node không quá đầy để một vòng repair luôn vừa trong một nửa `gc_grace_seconds`.

### 7.6 Vnode và xác suất mất quorum

**Hiện tượng.** Cụm 60 node, 256 vnode. Hai node bất kỳ chết cùng lúc là có request `QUORUM` lỗi.

**Nguyên nhân.** Với nhiều vnode, hầu như mọi cặp node đều cùng là replica của **một dải nào đó** (bảng mô phỏng ở 2.2: 59/59 node). RF = 3 mà mất 2 replica của một dải thì dải đó mất quorum. Với một token mỗi node, chỉ các node kề nhau trên vòng mới chung dải (4 node).

**Đánh đổi.** Ít vnode: sự cố hai node hiếm khi trùng dải, nhưng cân bằng kém và mở rộng phải dời token. Nhiều vnode: ngược lại. [Y1]

**Xử lý.** Dùng mặc định 16 với bộ cấp phát tất định [C4]; đặt replica theo rack (NTS) để hai node chết **cùng rack** không bao giờ là hai replica của cùng một dải [Y1]; thực hiện bảo trì theo từng rack.

---

## 8. Lab

> [!info] Trạng thái chạy
> **Đã chạy thật** (Python 3, ngày 2026-12-23): mô phỏng vòng token ở mục 2.2 và phép tính thời gian convict ở 6.2. Đây là **mô phỏng độc lập**, dùng token ngẫu nhiên, không phải bộ cấp phát token của Cassandra, và đo quyền sở hữu dải *primary* (chưa nhân RF).
> **Chưa chạy**: các lệnh `cqlsh`/`nodetool` bên dưới; sandbox không cài được Cassandra hay ScyllaDB. Kết quả ghi kèm là **kỳ vọng theo tài liệu**.

```python
# Đã chạy: độ lệch tải theo số vnode (rút gọn)
import random, statistics
random.seed(7); SPACE = 2**64
def share(nodes, vn):
    toks = sorted((random.randrange(SPACE), n) for n in range(nodes) for _ in range(vn))
    own = [0]*nodes
    for i, (t, n) in enumerate(toks):
        own[n] += (t - toks[i-1][0]) % SPACE          # dải (token trước, token này] thuộc node n
    return [o/SPACE for o in own]
for vn in (1, 4, 16, 64, 256):
    mx = [max(share(12, vn))*12 for _ in range(200)]
    print(vn, round(statistics.mean(mx), 2))           # 3.08, 1.90, 1.45, 1.22, 1.11
```

```sql
-- Chưa chạy. Lab LWW: chạy được trên MỘT node.
CREATE TABLE lab.o (id int PRIMARY KEY, status text);
INSERT INTO lab.o (id, status) VALUES (1, 'PAID')      USING TIMESTAMP 2000;
INSERT INTO lab.o (id, status) VALUES (1, 'CANCELLED') USING TIMESTAMP 1000;   -- đến SAU, timestamp NHỎ hơn
SELECT status, writetime(status) FROM lab.o WHERE id = 1;    -- kỳ vọng: PAID, 2000

-- "Tombstone tương lai"
DELETE FROM lab.o USING TIMESTAMP 9999999999999999 WHERE id = 1;
INSERT INTO lab.o (id, status) VALUES (1, 'NEW');             -- thành công
SELECT * FROM lab.o WHERE id = 1;                             -- kỳ vọng: 0 hàng
```

```bash
# Chưa chạy. Cần cụm 3 node (ví dụ ccm hoặc docker compose), keyspace RF = 3.
nodetool ring | head -30                       # các token của từng node
nodetool getendpoints lab o 1                  # 3 replica của key id=1
# dừng một replica, rồi trong cqlsh:
#   CONSISTENCY ALL;    SELECT ...  -> kỳ vọng lỗi Unavailable
#   CONSISTENCY QUORUM; INSERT ...  -> thành công; coordinator ghi hint
nodetool listpendinghints                      # kỳ vọng: có hint cho node đã dừng
# bật lại node; trong cqlsh: TRACING ON; CONSISTENCY QUORUM; SELECT ...
#   -> nếu hint chưa phát lại xong, trace kỳ vọng có dòng digest mismatch và read repair
nodetool repair --preview lab                  # ước lượng lượng cần stream
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "Consistency level quyết định ghi vào bao nhiêu replica?"
> Không. Ghi luôn gửi tới mọi replica; CL chỉ là số xác nhận coordinator chờ. [Y1]

> [!question]- "QUORUM nghĩa là nhất quán mạnh như một database quan hệ?"
> Nó bảo đảm đọc thấy bản mới nhất đã được quorum xác nhận. Không có isolation, không rollback khi ghi dở, thứ tự do timestamp quyết định. Linearizable chỉ có với LWT. [Y5]

> [!question]- "Ghi timeout nghĩa là ghi thất bại?"
> Nghĩa là coordinator không nhận đủ xác nhận kịp hạn. Một số replica có thể đã ghi, và dữ liệu đó sẽ lan ra.

> [!question]- "Có hint rồi thì không cần repair?"
> Hint chỉ giữ 3 giờ, flush không fsync, mất theo coordinator. Tài liệu nói rõ nó không thay repair. [Y2]

> [!question]- "Node chết thì cụm tự cân bằng lại dữ liệu?"
> Không. Cassandra không tự gỡ node khỏi vòng; dải của nó chạy thiếu một replica cho tới khi người vận hành thay thế hoặc gỡ bỏ. [Y1]

> [!question]- "Mọi node đều thấy cùng một danh sách node sống?"
> UP/DOWN là quyết định cục bộ của từng node và không được gossip. Trong lúc mạng chập chờn, hai coordinator có thể đánh giá khác nhau. [Y1]

> [!question]- "Timestamp do server đặt nên đồng hồ client không quan trọng?"
> Chỉ khi client không gửi timestamp. Tài liệu nêu cả hai đường: client cung cấp, hoặc coordinator đặt. [Y1] Kiểm tra cấu hình driver của bạn.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. RF = 3. Ghi ở `ONE`, đọc ở `ALL`. Có đọc thấy lệnh ghi vừa xác nhận không? Nhược điểm?
> Có: 1 + 3 > 3. Nhược điểm: đọc thất bại khi bất kỳ replica nào chết. Tổ hợp này dồn toàn bộ chi phí sẵn sàng sang phía đọc.

> [!question]- Câu 2. Hai DC, RF = 3 mỗi DC. `QUORUM` cần bao nhiêu xác nhận? Mất hẳn một DC thì `QUORUM` còn chạy không?
> ⌊6/2⌋ + 1 = 4. Mất một DC còn 3 replica: không đủ 4, `QUORUM` thất bại; `LOCAL_QUORUM` ở DC còn lại vẫn chạy.

> [!question]- Câu 3. Ghi `QUORUM` trả timeout. Client thử lại đúng lệnh đó. Khi nào việc thử lại an toàn?
> Khi lệnh idempotent: `INSERT`/`UPDATE` gán giá trị tuyệt đối (lý tưởng là cùng timestamp phía client). Không an toàn với tăng counter hay append vào list.

> [!question]- Câu 4. Bảng đặt `read_repair = NONE`. Được gì, mất gì?
> Được: một batch ghi vào partition không bị read repair làm hiện từng phần. Mất: đọc quorum đơn điệu; sau một lệnh ghi dở, hai lần đọc quorum liên tiếp có thể thấy mới rồi cũ. [Y3]

> [!question]- Câu 5. Node X ngừng gossip lúc 10:00:00, khoảng heartbeat trung bình 1 giây, ngưỡng mặc định. Khoảng mấy giờ các node khác coi X là chết? Trước đó chuyện gì xảy ra với request gửi tới X?
> Khoảng 10:00:18. Trước đó coordinator vẫn gửi tới X; ghi chờ tới `write_request_timeout` (2 giây) rồi thành hint, đọc dựa vào speculative retry để chuyển sang replica khác.

> [!question]- Câu 6. Vì sao tăng `gc_grace_seconds` không phải lời giải cho repair chậm?
> Nó nới hạn chót nhưng làm tombstone sống lâu hơn (đọc đắt hơn, đĩa nhiều hơn), trong khi lý do repair chậm, tức lượng dữ liệu mỗi node và số dải, vẫn nguyên.

---

## 11. Checklist thực hành

- [ ] Mọi keyspace production dùng `NetworkTopologyStrategy`, snitch biết rack/DC, số rack ≥ RF.
- [ ] Với mỗi luồng nghiệp vụ, đã viết ra cặp CL đọc/ghi và kiểm R + W > RF **trên cùng tập replica**.
- [ ] Ứng dụng coi `WriteTimeout` là "không biết" và mọi lệnh ghi thử lại được.
- [ ] Giám sát offset đồng hồ trên node và client; đã bật guardrail timestamp.
- [ ] Repair hoàn tất mỗi bảng trong chưa tới một nửa `gc_grace_seconds`; có cảnh báo khi trễ.
- [ ] Biết thời gian phát lại hint sau một lần restart node ở tải đỉnh.
- [ ] Giám sát độ trễ theo từng node để bắt node chậm-mà-chưa-chết.
- [ ] Bảo trì (restart, nâng cấp) đi theo từng rack.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]]
- Lightweight transaction (Paxos) và Accord là chủ đề bài WC-04 của track.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| 5.0.9 GA; 6.0 alpha; mặc định `speculative_retry`, `read_repair` của bảng | C1, C2 |
| `num_tokens` 16, bộ cấp phát theo RF 3, `max_hint_window` 3h, `phi_convict_threshold` 8, `SimpleSnitch`, guardrail timestamp không đặt, `user_timestamps_enabled` | C4 |
| Consistent hashing, chọn replica; vnode: lợi ích, 2×(RF−1) hàng xóm, 256 ngẫu nhiên ở 2.x và bộ cấp phát tất định từ 3.x; NTS/SimpleStrategy và bẫy rack; timestamp client/coordinator, LWW theo cột, phụ thuộc đồng hồ; bảng CL; W + R > RF; ghi gửi mọi replica; gossip mỗi giây, (generation, version), seed; phi accrual, convict, UP/DOWN cục bộ; không tự gỡ node | Y1 |
| Hint: khi nào ghi, nội dung, nơi lưu, 3 giờ, throttle 1024 KiB/s, 2 luồng, flush 10 s không fsync, ví dụ 7 GiB ≈ 2 giờ, idempotent, best-effort | Y2 |
| Read repair: digest, các bước, `BLOCKING`/`NONE` và bảo đảm của từng giá trị, không chạy ở ONE/LOCAL_ONE, chỉ sửa dữ liệu được đọc, phá tính nguyên tử batch, speculative retry, bỏ `read_repair_chance` ở 4.0 | Y3 |
| Repair: mục đích, Merkle tree là cây hash, full/incremental (mặc định incremental), `-pr`, preview/validate, lịch gợi ý, không tự chạy, tốn I/O | Y4 |
| CAP: chọn AP; eventual consistency cho ghi một bảng; LWT linearizable | Y5 |
| Cài đặt failure detector: cửa sổ 1000 mẫu, φ = t/mean, `PHI_FACTOR = 1/ln(10)`, điều kiện convict, bỏ mẫu quá lớn, bỏ qua convict khi tự bị tạm dừng | F1 |
| TCM và auto repair ở 6.0 | I1 (blog nhà cung cấp, không phải tài liệu Apache) |
| Bảng mô phỏng vnode; 18,4 s và 36,8 s | Tôi chạy Python ngày 2026-12-23 |
| Mô hình Dynamo; phi accrual | DeCandia và cộng sự, *Dynamo: Amazon's Highly Available Key-value Store*, SOSP 2007; Hayashibara và cộng sự, *The φ Accrual Failure Detector*, 2004 (trích theo tên, không mở trong đợt này) |
| ◇ Quy tắc phân xử khi timestamp bằng nhau; gossip hội tụ O(log N); over-streaming do độ phân giải Merkle tree; phân biệt `WriteTimeout`/`Unavailable`; driver mặc định sinh timestamp phía client; lệnh `nodetool disablebinary`, `listpendinghints`; công cụ điều phối repair theo dải con | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — *Downloading Cassandra*: https://cassandra.apache.org/_/download.html
- **C2** — Cassandra 5.0 docs, *Data Definition (DDL)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/ddl.html
- **C4** — `cassandra.yaml` nhánh `cassandra-5.0`: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/conf/cassandra.yaml
- **Y1** — Cassandra 5.0 docs, *Dynamo*: https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
- **Y2** — Cassandra 5.0 docs, *Hints*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/hints.html
- **Y3** — Cassandra 5.0 docs, *Read repair*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/read_repair.html
- **Y4** — Cassandra 5.0 docs, *Repair*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html
- **Y5** — Cassandra 5.0 docs, *Guarantees*: https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html
- **F1** — Mã nguồn `FailureDetector.java` nhánh 5.0: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/src/java/org/apache/cassandra/gms/FailureDetector.java
- **I1** — Instaclustr, *What's new in Cassandra 6?* (14/05/2026): https://www.instaclustr.com/blog/whats-new-in-cassandra-6-a-roundup-of-features-for-users-and-operators/

> Lưu ý trung thực: (1) Lab `cqlsh`/`nodetool` **chưa chạy**. (2) Mô phỏng vnode dùng token ngẫu nhiên và đo dải primary; nó minh hoạ xu hướng, không dự đoán con số trên cụm thật dùng bộ cấp phát tất định. (3) Con số 18,4 giây giả định khoảng heartbeat trung bình đúng 1 giây; giá trị trần của mẫu và ngưỡng tạm dừng cục bộ lấy từ system property mà tôi không thấy giá trị mặc định trong phần mã đọc được. (4) Trang repair 5.0 không mô tả độ sâu Merkle tree, anticompaction, hay các chế độ sequential/parallel; các điểm đó không được nêu như sự thật đã kiểm chứng. (5) Ở mục 4 tôi sửa giữa chừng một ví dụ: ví dụ đúng là hai mutation `SET a=1` (t=10) và `SET a=2, b=2` (t=9) cho kết quả `(a=1, b=2)`. (6) Thông tin về 6.0 đến từ blog nhà cung cấp; trang tài liệu 6.0-alpha2 của Apache không cho công cụ của tôi đọc.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02 Đường ghi, đường đọc, tombstone và compaction]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04 Lightweight transaction, batch, counter và giao dịch Accord]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|DOC-04 MongoDB: sharding]] · [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
