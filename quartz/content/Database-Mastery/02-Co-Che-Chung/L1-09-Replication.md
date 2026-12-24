---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, replication, single-leader, multi-leader, leaderless, quorum, replication-lag, failover, split-brain, crdt, learning]
aliases: [Replication, Nhân bản dữ liệu, Synchronous replication, Semi-sync, Replication lag, Read-your-writes, Quorum, Sloppy quorum, Read repair, Split-brain, Failover]
---

# L1-09 — Replication

> **Bài này dành cho ai?** Bạn đang chạy một primary và vài replica, đọc từ replica để giảm tải, và có một quy trình failover. Bạn muốn biết chính xác một commit "đã xong" nghĩa là dữ liệu đang nằm ở đâu, vì sao người dùng vừa lưu xong lại không thấy dữ liệu của mình, và failover có thể làm mất gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Bài này nói về **sao chép cùng một dữ liệu ra nhiều máy**; chia dữ liệu ra nhiều máy là việc của L1-10.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Chép "trang đĩa đã đổi" và chép "hàng đã đổi" khác nhau ở đâu, và mỗi cách cho phép làm gì?
> 2. Giữa lúc client gửi `COMMIT` và lúc nhận `OK`, có bốn điểm mà hệ thống có thể chọn để dừng chờ. Mỗi điểm bảo đảm điều gì?
> 3. Vì sao replication "đồng bộ" vẫn không bảo đảm đọc từ replica thấy ghi vừa xong?
> 4. `R + W > N` bảo đảm điều gì, và những tình huống nào làm nó không còn đúng?
> 5. Last-write-wins "giải quyết" xung đột bằng cách nào, và cái giá là gì?
> 6. Vì sao failover tự động cần fencing, và thiếu nó thì hai nút cùng nhận ghi trông ra sao?

> [!summary] TL;DR (8 dòng)
> 1. Replication giữ **cùng một dữ liệu** trên nhiều máy để chịu lỗi, chia tải đọc và đặt dữ liệu gần người dùng.
> 2. Ba kiến trúc: **single-leader** (một nút nhận ghi), **multi-leader** (nhiều nút nhận ghi), **leaderless** (client ghi thẳng nhiều replica theo quorum).
> 3. Single-leader chép log theo hai kiểu: **physical** (thay đổi mức trang, replica giống hệt byte) và **logical** (thay đổi mức hàng, linh hoạt hơn).
> 4. Mức đồng bộ là lựa chọn commit chờ tới đâu: chỉ đĩa cục bộ, replica đã nhận, replica đã ghi bền, hay replica đã áp dụng.
> 5. Bất đồng bộ nghĩa là có **replication lag**; lag sinh ra các hiện tượng đọc sai thứ tự thời gian: không thấy ghi của chính mình, thời gian đi lùi.
> 6. Nhiều nơi cùng nhận ghi thì **xung đột là tất yếu**; phải chọn luật hội tụ (LWW, CRDT, hoặc ứng dụng tự gộp).
> 7. Quorum `R + W > N` làm tập đọc và tập ghi giao nhau, nhưng không tự cho linearizability.
> 8. Failover là lúc mọi giả định bị thử: ghi chưa chép kịp bị mất, và nếu nút cũ chưa bị cô lập thì có **split-brain**.

---

## 0. Ẩn dụ: sổ cái và các bản chép tay

Một văn phòng có một cuốn sổ cái. Để phòng cháy, họ thuê người chép lại sang các cuốn khác đặt ở chi nhánh.

| Ở văn phòng | Trong database |
|---|---|
| Một người duy nhất được ghi sổ gốc; người khác chỉ chép theo | Single-leader |
| Người ghi sổ không chờ người chép | Asynchronous |
| Người ghi sổ chờ ít nhất một chi nhánh báo "đã chép xong" rồi mới trả biên lai | Synchronous |
| Khách hỏi ở chi nhánh, nơi chưa chép tới dòng mới nhất | Đọc dữ liệu cũ do replication lag |
| Hai chi nhánh cùng tự ghi rồi trao đổi sổ, gặp hai dòng mâu thuẫn | Xung đột multi-leader |
| Khách tự mang phiếu tới ba chi nhánh, chỉ cần hai nơi nhận | Leaderless quorum |
| Người ghi sổ bị kẹt thang máy, văn phòng cử người khác; người cũ ra khỏi thang máy và ghi tiếp | Split-brain |

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - PostgreSQL: tài liệu "current" là bản 19 (trang tài liệu ghi phát hành ngày 2026-11-19). [W1][W2] Lab chạy trên **PostgreSQL 16.16**: một primary và một standby streaming trên cùng máy.
> - MySQL: semisynchronous replication theo Reference Manual 8.4. [Y2]
> - Leaderless: theo bài báo Dynamo (SOSP 2007) [D1] và tài liệu kiến trúc của Apache Cassandra. [C2]
> - Bài này **không** bàn thuật toán đồng thuận (Raft, Paxos). Replication dựa trên đồng thuận là một dạng single-leader trong đó việc bầu leader và xác nhận ghi đều theo đa số; nó thuộc một bài khác của tầng L1.

---

## 2. Ba kiến trúc

![[Database-Mastery/assets/dbm-l1-09-ba-kien-truc-replication.svg]]

Câu hỏi phân loại duy nhất: **nút nào được nhận lệnh ghi?**

- Một nút: thứ tự các lệnh ghi do nút đó quyết, mọi replica áp cùng một chuỗi thay đổi. Không có xung đột ghi; đổi lại, mọi lệnh ghi phải đi qua một điểm.
- Nhiều nút: ghi được ở gần người dùng và khi mất kết nối giữa các vùng; đổi lại, hai lệnh ghi đồng thời lên cùng dữ liệu không có thứ tự tự nhiên.
- Không có leader: client (hoặc một nút điều phối) gửi lệnh ghi tới nhiều replica cùng lúc; tính đúng dựa vào việc tập nút đã ghi và tập nút được đọc **giao nhau**.

---

## 3. Single-leader

### 3.1 Chép cái gì: physical và logical

| | Physical (chép WAL) | Logical (chép thay đổi mức hàng) |
|---|---|---|
| Đơn vị | Thay đổi trên trang đĩa, theo địa chỉ block | Hàng được thêm/sửa/xoá, định danh bằng *replica identity* (thường là khoá chính) |
| Replica | Bản sao giống hệt từng byte; chỉ đọc | Một database độc lập, có thể có index, bảng và lệnh ghi riêng |
| Phạm vi | Cả cụm | Chọn bảng (publication/subscription) |
| Khác phiên bản lớn | Không | Được |
| Rủi ro | Lỗi đã đi vào WAL (bug, page hỏng lọt vào full-page image) cũng được chép theo; hỏng riêng trên đĩa của primary thì không tự lan sang ◇ | Có thể xung đột nếu subscriber cũng nhận ghi |

Tài liệu PostgreSQL mô tả đúng sự phân biệt này: physical chép theo địa chỉ block, từng byte; logical chép đối tượng dữ liệu và thay đổi của chúng dựa trên replica identity. Logical replication dùng mô hình publish/subscribe, bắt đầu bằng một ảnh chụp bảng rồi gửi liên tục các thay đổi theo đúng thứ tự commit ở publisher; dùng được để chép một phần database, gộp nhiều database, và chép giữa các phiên bản lớn. [W2]

Với streaming replication (physical), standby kết nối tới primary và nhận các bản ghi WAL ngay khi chúng được sinh ra, không chờ đầy file. Mặc định là bất đồng bộ; nếu standby theo kịp, độ trễ thường dưới một giây. [W1]

Một chi tiết vận hành dễ bị bỏ quên: primary có thể **tái sử dụng WAL cũ trước khi standby kịp nhận**, khi đó standby phải dựng lại từ base backup. Hai cách phòng: `wal_keep_size`, hoặc *replication slot* (primary giữ WAL cho tới khi mọi bên đã nhận). Slot có mặt trái: standby chết lâu thì WAL tích lại đầy đĩa primary; `max_slot_wal_keep_size` đặt trần cho việc đó. [W1]

### 3.2 Chờ tới đâu: bốn điểm xác nhận

![[Database-Mastery/assets/dbm-l1-09-commit-cho-toi-dau.svg]]

Trong PostgreSQL, tham số `synchronous_commit` chọn điểm dừng chờ; nó chỉ có hiệu lực với standby khi `synchronous_standby_names` khác rỗng [W1]:

| `synchronous_commit` | Commit trả về khi | Primary chết ngay sau đó | Đọc trên standby thấy ngay? |
|---|---|---|---|
| `off` | Chưa chắc WAL cục bộ đã fsync [W3] | Có thể mất vài giao dịch gần nhất kể cả khi không failover | Không |
| `local` | WAL đã fsync trên primary [W3] | Mất nếu phải failover sang standby | Không |
| `remote_write` | Standby đã nhận và ghi ra hệ điều hành, chưa fsync | An toàn nếu chỉ tiến trình PostgreSQL của standby chết; mất nếu máy standby sập | Không |
| `on` (mặc định) | Standby đã ghi bản ghi commit xuống lưu trữ bền | Không mất khi một trong hai máy chết | **Không** |
| `remote_apply` | Standby đã replay giao dịch | Như `on` | Có |

Chỉ commit của giao dịch có ghi mới chờ; giao dịch chỉ đọc và rollback không chờ. [W1]

**Nhiều standby.** `synchronous_standby_names = 'FIRST 2 (s1, s2, s3)'` chọn theo ưu tiên: s1 và s2 là đồng bộ, s3 thay thế khi một trong hai hỏng. `'ANY 2 (s1, s2, s3)'` là **quorum**: commit chờ bất kỳ hai trong ba xác nhận. [W1]

**MySQL semisynchronous.** Phiên commit chờ ít nhất một replica xác nhận đã **nhận** toàn bộ sự kiện của giao dịch, tức đã ghi vào relay log và flush xuống đĩa; không chờ replica thực thi. Số xác nhận cần có cấu hình được, mặc định một. Khác biệt quan trọng với PostgreSQL: nếu hết thời gian chờ mà không có xác nhận, source **tự chuyển về bất đồng bộ**, và quay lại semisync khi có replica bắt kịp. Mặc định, source chờ xác nhận sau khi sync binary log xuống đĩa nhưng trước khi commit vào storage engine. [Y2]

Hai triết lý: PostgreSQL chọn **đứng yên** khi không có standby đồng bộ (ưu tiên không mất dữ liệu); MySQL semisync chọn **chạy tiếp** sau timeout (ưu tiên sẵn sàng, chấp nhận một cửa sổ không còn bảo đảm).

### 3.3 Số đo: mỗi mức tốn bao nhiêu

Lab, `pgbench` một client, 3 000 giao dịch `INSERT` một hàng, primary và standby trên cùng máy (không có độ trễ mạng):

| `synchronous_commit` | Độ trễ trung bình | TPS |
|---|---|---|
| `off` | 0.032 ms | 31 251 |
| `local` | 0.179 ms | 5 583 |
| `remote_write` | 0.270 ms | 3 701 |
| `on` | 0.232 ms | 4 315 |
| `remote_apply` | 0.235 ms | 4 250 |

Bước nhảy lớn nhất là từ `off` sang `local`: chi phí của một lần fsync cục bộ. Ba mức có standby nằm trong khoảng nhiễu của nhau vì standby ở cùng máy; trên mạng thật, mỗi mức cộng thêm ít nhất một vòng mạng.

---

## 4. Replication lag và các hiện tượng khi đọc

Bất đồng bộ nghĩa là tại mọi thời điểm, replica chậm hơn leader một khoảng. Khoảng đó thường là mili-giây, nhưng không có **trần**: một giao dịch lớn, một replica bận, một đường mạng chậm đều kéo nó lên giây hoặc phút. Đọc từ replica trong lúc đó sinh ra ba hiện tượng kinh điển ◇ (thuật ngữ theo Kleppmann, *Designing Data-Intensive Applications*, chương 5):

| Hiện tượng | Người dùng thấy gì | Bảo đảm cần có | Cách đạt được |
|---|---|---|---|
| Mất *read-your-writes* | Vừa bấm lưu, tải lại trang thì dữ liệu cũ | Người vừa ghi phải đọc thấy ghi của chính mình | Sau khi ghi, đọc từ leader trong một khoảng thời gian; hoặc ghi nhớ vị trí log của lần ghi và chỉ đọc từ replica đã đạt vị trí đó |
| Mất *monotonic reads* | Tải lại hai lần: lần đầu thấy bình luận mới, lần sau không thấy nữa | Một người dùng không bao giờ thấy thời gian đi lùi | Gắn mỗi người dùng với một replica cố định (theo hash của id), hoặc dùng vị trí log như trên |
| Mất *consistent prefix* | Thấy câu trả lời trước câu hỏi | Các ghi có quan hệ nhân quả phải được thấy đúng thứ tự | Phát sinh chủ yếu khi dữ liệu được chia nhiều shard có log riêng; cần ghi các dữ liệu liên quan vào cùng shard hoặc theo dõi nhân quả |

**Vị trí log là công cụ cụ thể nhất.** Trong PostgreSQL: sau khi commit, lấy `pg_current_wal_lsn()` trên primary; trước khi đọc trên standby, so với `pg_last_wal_replay_lsn()`. Lab ở mục 9 cho thấy cả hai giá trị và khoảng cách giữa "đã nhận" và "đã áp dụng".

---

## 5. Multi-leader và giải quyết xung đột

Khi hai leader cùng nhận ghi lên một khoá trước khi kịp trao đổi, mỗi bên đều đã trả `OK` cho client của mình. Không còn cách nào để "từ chối" một trong hai; hệ thống chỉ có thể bảo đảm mọi replica **cuối cùng hội tụ** về cùng một giá trị. Ba họ luật hội tụ:

**Last-write-wins (LWW).** Gắn dấu thời gian cho mỗi ghi, giữ ghi có dấu lớn nhất. Hội tụ chắc chắn, cài đặt đơn giản. Cái giá: mọi ghi "thua" bị **xoá im lặng** dù đã được xác nhận; và "lớn nhất" phụ thuộc đồng hồ. Cassandra dùng cách này: mỗi mutation mang một timestamp (từ client hoặc coordinator), ghi mới nhất thắng, và tài liệu nói rõ tính đúng phụ thuộc đồng bộ đồng hồ như NTP. [C2]

**Giữ cả hai rồi gộp.** Dynamo gắn *vector clock* (danh sách cặp nút và bộ đếm) cho mỗi phiên bản. Nếu mọi bộ đếm của phiên bản A không lớn hơn của B thì A là tổ tiên của B và bị loại; ngược lại hai phiên bản **đồng thời** và cả hai được trả cho client để gộp theo nghĩa nghiệp vụ. Ví dụ của bài báo là giỏ hàng: gộp hai giỏ thì thao tác "thêm vào giỏ" không bao giờ mất, nhưng món đã xoá có thể xuất hiện lại. [D1]

**CRDT.** Thiết kế kiểu dữ liệu để các replica tự hội tụ. Loại *state-based* đòi phép gộp trạng thái giao hoán, kết hợp và luỹ đẳng; loại *operation-based* đòi các cập nhật đồng thời giao hoán, và kênh truyền giao mỗi thao tác đúng một lần theo thứ tự nhân quả [S1]. Ví dụ: bộ đếm chỉ tăng theo từng nút, tập hợp có ghi nhận "đã xoá", văn bản cộng tác. Hội tụ tự động và không mất cập nhật **trong phạm vi ngữ nghĩa của kiểu**; đổi lại phải lưu thêm siêu dữ liệu, và không phải bất biến nghiệp vụ nào cũng biểu diễn được (ví dụ "số dư không âm" cần phối hợp ◇). (Shapiro et al., 2011. [S1])

Lưu ý với logical replication của PostgreSQL: nếu subscriber chỉ được đọc thì một subscription không sinh xung đột; khi ứng dụng hoặc subscription khác cũng ghi vào cùng bảng thì xung đột có thể xảy ra. [W2]

---

## 6. Leaderless và quorum

Ba tham số, theo Dynamo: mỗi khoá được chép lên **N** nút; một lần ghi thành công khi **W** nút xác nhận; một lần đọc hỏi và chờ **R** nút. Nếu `R + W > N`, tập đọc và tập ghi chắc chắn có ít nhất một nút chung, nên lần đọc nhìn thấy ít nhất một bản đã nhận ghi gần nhất. Độ trễ do nút chậm nhất trong R (hoặc W) quyết định, nên R và W thường nhỏ hơn N; cấu hình phổ biến trong bài báo là (N, R, W) = (3, 2, 2). [D1]

Cassandra dùng đúng quy tắc đó dưới dạng *consistency level* cho từng truy vấn: `ONE`, `QUORUM` (đa số của hệ số nhân bản), `LOCAL_QUORUM`, `ALL`… Lệnh ghi **luôn được gửi tới mọi replica**; consistency level chỉ quyết định coordinator chờ bao nhiêu xác nhận. [C2]

Ba cơ chế kéo các replica lệch về lại:

- **Read repair.** Khi một lần đọc thấy replica trả bản cũ, coordinator ghi bản mới nhất cho nó. Chỉ sửa được dữ liệu **được đọc**. [D1][C2]
- **Hinted handoff.** Nếu một replica đang chết lúc ghi, một nút khác giữ hộ bản ghi kèm "lời nhắn" và chuyển lại khi nút kia sống dậy. [D1][C2]
- **Anti-entropy.** Mỗi nút giữ một *Merkle tree* cho từng dải khoá; hai nút so hash gốc, nếu khác thì đi xuống các nhánh để tìm đúng những khoá lệch (Cassandra dựng các cây này khi chạy repair). [D1][C2]

**Sloppy quorum.** Quorum chặt làm hệ thống từ chối ghi khi không đủ W trong N nút "nhà" của khoá. Dynamo nới ra: ghi tới **N nút khoẻ đầu tiên** trong danh sách ưu tiên, kể cả nút không thuộc nhà của khoá, kèm hint. [D1] Tăng khả năng nhận ghi; nhưng một lần đọc với R nút nhà có thể không gặp nút nào trong W nút đã nhận ghi, nên `R + W > N` không còn bảo đảm giao nhau cho tới khi hint được chuyển về.

---

## 7. Failover và split-brain

Failover của single-leader có ba việc, mỗi việc có một cách sai:

1. **Phát hiện leader chết.** Chỉ có thể dùng timeout. Ngắn quá thì failover giả khi leader chỉ chậm; dài quá thì thời gian gián đoạn dài. Không phân biệt được "chết" với "bị cắt mạng".
2. **Chọn leader mới.** Phải là replica có log dài nhất, nếu không sẽ mất thêm dữ liệu. Với nhiều ứng viên, cần một cơ chế để chỉ **một** được chọn (đồng thuận, hoặc một trọng tài bên ngoài).
3. **Chuyển hướng client và vô hiệu hoá leader cũ.** Nếu leader cũ còn sống và vẫn nhận ghi, hệ thống có hai dòng lịch sử.

Với PostgreSQL, standby rời chế độ standby khi gọi `pg_ctl promote` hoặc `pg_promote()`. [W1] Lệnh đó **không** làm gì với primary cũ. Tài liệu MySQL nêu thẳng hệ quả ở phía kia: sau failover từ một source bị sập, nên **bỏ** source cũ thay vì dùng lại, vì nó có thể chứa giao dịch chưa replica nào xác nhận. [Y2]

*Fencing* là tên chung cho việc bảo đảm leader cũ không còn gây hại được: cắt nguồn hoặc mạng của nó, thu hồi quyền ghi ở tầng lưu trữ, hoặc gắn cho mỗi nhiệm kỳ leader một số tăng dần và để mọi bên từ chối lệnh mang số cũ. ◇ Chủ đề này được đào sâu ở L1-18.

---

## 8. Những vấn đề hóc búa

### 8.1 "Đồng bộ" không có nghĩa là đọc thấy

**Hiện tượng (lab).** `synchronous_standby_names = 'l1b_s'`, `synchronous_commit = on`, standby đang tạm dừng replay. Lệnh `UPDATE … SET bal = 40` trả về ngay; đọc trên standby vẫn thấy `100`.

**Cơ chế.** Mức `on` chờ standby **ghi bền** bản ghi commit, không chờ **áp dụng**. [W1] Nhận WAL và replay WAL là hai tiến trình khác nhau trên standby; replay có thể tụt lại vì I/O, vì một truy vấn dài trên standby đang giữ ảnh chụp cũ, hoặc vì bị tạm dừng.

**Đo.** Ba vị trí trong `pg_stat_replication` trên primary: `sent_lsn`, `flush_lsn`, `replay_lsn`, và ba cột `write_lag`, `flush_lag`, `replay_lag`. Trong lab, lúc replay bị dừng: `flush_lsn = 0/302A208`, `replay_lsn = 0/302A188`.

**Xử lý.** `remote_apply` cho giao dịch cần read-your-writes qua standby (trả giá bằng độ trễ commit phụ thuộc tốc độ replay), hoặc kỹ thuật so LSN ở mục 4.

### 8.2 Standby đồng bộ chết: commit treo, và `statement_timeout` không cứu

**Hiện tượng (lab).** Dừng standby khi `synchronous_standby_names` còn hiệu lực rồi chạy `INSERT`. Phiên treo với `wait_event = SyncRep`. Tôi đã đặt `statement_timeout = '3s'`; lệnh **không** bị huỷ sau 3 giây. Ở một lần thử khác (replay bị dừng, mức `remote_apply`) phiên treo khoảng 7 phút cho tới khi tôi cho replay chạy lại. Khi huỷ bằng `pg_cancel_backend`, server trả:

```
WARNING:  canceling wait for synchronous replication due to user request
DETAIL:  The transaction has already committed locally, but might not have been replicated to the standby.
```

**Cơ chế.** Giao dịch đã được commit vào WAL cục bộ **trước** khi bắt đầu chờ. Việc chờ chỉ trì hoãn câu trả lời cho client. Vì thế "huỷ" không rollback được gì. Tuy vậy, **trong lúc còn đang chờ**, các phiên khác trên primary **chưa** thấy thay đổi đó, vì backend chỉ rời danh sách transaction đang chạy sau khi chờ xong [W4]; khi việc chờ kết thúc (có xác nhận, bị huỷ, hoặc server khởi động lại) thì thay đổi mới hiện ra. Đo khi rà soát: đang chờ `SyncRep`, phiên khác đếm 0 hàng; sau `pg_cancel_backend`, đếm 1. Tài liệu xác nhận hai nửa của hành vi này: commit có thể không bao giờ hoàn tất nếu standby đồng bộ chết; và nếu primary khởi động lại trong lúc có giao dịch đang chờ, các giao dịch đó được coi là đã commit hoàn toàn khi primary hồi phục. [W1] Còn việc `statement_timeout` không cắt được giai đoạn chờ là quan sát trên 16.16, khớp với mã nguồn: `finish_xact_command()` tắt timer `statement_timeout` **trước** khi gọi commit. [W5]

**Hệ quả cho ứng dụng.** Client nhận timeout ở tầng driver sẽ tưởng giao dịch thất bại và thử lại, trong khi nó đã thành công cục bộ. Mọi lệnh ghi qua cấu hình đồng bộ phải **idempotent**.

**Xử lý.** Có ít nhất hai standby đồng bộ ứng viên (`FIRST 1 (s1, s2)` hoặc `ANY 1 (s1, s2)`), để mất một máy không làm dừng ghi; giám sát `pg_stat_activity` theo `wait_event = 'SyncRep'`; có quy trình hạ cấu hình đồng bộ và reload như tài liệu hướng dẫn. [W1]

### 8.3 Ghi đã xác nhận biến mất sau failover

**Cơ chế.** Với bất đồng bộ, khoảng giữa "primary đã trả OK" và "standby đã nhận" luôn tồn tại. Primary chết trong khoảng đó và standby được đưa lên: các giao dịch trong khoảng đó không có trên leader mới. Tài liệu PostgreSQL gọi đây là cửa sổ mất dữ liệu của log shipping. [W1] Nếu primary cũ sau đó sống lại, nó mang những giao dịch **không tồn tại ở nơi nào khác**; đây chính là lý do tài liệu MySQL khuyên bỏ source cũ. [Y2]

**Hệ quả lan ra ngoài database.** Nếu trong khoảng đó ứng dụng đã phát sự kiện, gửi email, hoặc cấp một id từ sequence cho hệ thống khác, thế giới bên ngoài nhớ một thứ mà database đã quên. Id có thể được cấp lại cho một thực thể khác. ◇

**Xử lý.** Đồng bộ ít nhất một replica cho dữ liệu không được mất; khi phải failover bất đồng bộ, ghi lại LSN cuối cùng đã nhận của replica được chọn và coi mọi thứ sau đó là cần đối soát.

### 8.4 Split-brain trong 3 lệnh

**Lab.** Primary cũ vẫn chạy. Trên standby gọi `SELECT pg_promote();`. Sau đó:

```
-- trên primary cũ:   UPDATE acct SET bal = bal - 10 …   →  20   "written on OLD primary"
-- trên standby cũ:   UPDATE acct SET bal = bal + 500 …  → 530   "written on NEW primary"
-- file 00000002.history trên nút mới:   1   0/332C2C8   no recovery target specified
```

Cả hai nút nhận ghi cho cùng một hàng, mỗi bên một giá trị. Nút mới chuyển sang **timeline 2**, tách khỏi timeline 1 tại LSN `0/332C2C8`. Không có cảnh báo nào ở phía primary cũ; nó chỉ thấy `pg_stat_replication` trống.

**Cơ chế.** Promote là quyết định cục bộ của standby. Không thành phần nào của PostgreSQL thông báo hay ngăn primary cũ. Timeline cho phép **phát hiện** hai lịch sử khi cố nối lại, nhưng không ngăn chúng hình thành.

**Xử lý.** Failover tự động phải gồm bước fencing **trước** khi promote, do một thành phần có quan điểm duy nhất về ai là leader (thường dựa trên đồng thuận). Sau split-brain, một trong hai lịch sử phải bị bỏ: nút thua được tua lại hoặc dựng lại từ nút thắng, và các ghi trên nó phải được đối soát bằng tay. ◇ (`pg_rewind` là công cụ tua lại của PostgreSQL [W6]; tôi chưa chạy nó trong lab này.)

### 8.5 Last-write-wins và đồng hồ

**Hiện tượng.** Hai client ghi cùng khoá qua hai nút; client B ghi **sau** client A theo thời gian thật nhưng đồng hồ của nút nhận B chậm 200 ms. Ghi của A thắng. Không lỗi, không log.

**Cơ chế.** LWW chỉ so timestamp. Đồng hồ lệch biến "sau" thành "trước". Tệ hơn: nếu một nút có đồng hồ chạy nhanh vài phút, các ghi của nó thắng mọi ghi đúng trong vài phút đó. Cassandra nêu rõ sự phụ thuộc vào đồng bộ đồng hồ. [C2]

**Giới hạn không vượt được.** Với hai ghi thật sự đồng thời, LWW luôn vứt một cái. Không tham số nào thay đổi điều đó.

**Xử lý.** Dùng LWW cho dữ liệu mà ghi đè là ngữ nghĩa đúng (cache, trạng thái cảm biến mới nhất); với dữ liệu tích luỹ (bộ đếm, tập hợp, giỏ hàng) dùng kiểu dữ liệu gộp được hoặc ghi dạng sự kiện chỉ thêm; với bất biến cần kiểm tra trước khi ghi, dùng giao dịch có điều kiện hoặc một hệ single-leader.

### 8.6 `R + W > N` không phải là linearizability

Quorum bảo đảm tập đọc giao tập ghi **của một lần ghi đã hoàn tất**. Những tình huống nó không phủ ◇ (lập luận theo Kleppmann chương 5, trừ điểm đầu có nguồn):

- **Sloppy quorum**: W xác nhận có thể đến từ nút ngoài N nút nhà. [D1]
- **Hai ghi đồng thời**: mỗi replica có thể nhận chúng theo thứ tự khác nhau; kết quả phụ thuộc luật hội tụ, không phụ thuộc quorum.
- **Ghi thất bại một phần**: ghi tới được ít hơn W nút rồi báo lỗi; các nút đã nhận không rollback. Lần đọc sau có thể thấy hoặc không thấy giá trị "đã thất bại".
- **Đọc đồng thời với ghi**: ghi mới chỉ tới một phần replica; hai lần đọc liên tiếp có thể thấy mới rồi cũ.
- **Khôi phục nút từ bản cũ**: số nút giữ giá trị mới tụt dưới W mà không ai biết.

Số đo của Dynamo cho thấy phân kỳ là hiếm trong vận hành bình thường: trong 24 giờ của dịch vụ giỏ hàng, 99.94% yêu cầu chỉ thấy một phiên bản; và nguyên nhân tăng số phiên bản được quy cho ghi đồng thời (thường từ client tự động) hơn là cho lỗi. [D1] "Hiếm" là thước đo của vận hành; tính đúng của ứng dụng phải chịu được trường hợp hiếm đó.

---

## 9. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-23, PostgreSQL 16.16 trên Ubuntu 24.04. Hai instance riêng trên cùng máy: primary cổng 5451, standby cổng 5452 tạo bằng `pg_basebackup -R -X stream`. Mặc định quan sát được trên primary: `wal_level = replica`, `max_wal_senders = 10`, `synchronous_commit = on`, `synchronous_standby_names = ''`, `wal_sender_timeout = 1min`, `wal_keep_size = 0`; trên standby: `max_standby_streaming_delay = 30s`, `hot_standby_feedback = off`.

```bash
initdb -D p; echo "port=5451" >> p/postgresql.conf; pg_ctl -D p start
pg_basebackup -p 5451 -D s -R -X stream -c fast        # -R ghi primary_conninfo và tạo standby.signal
sed -i 's/port=5451/port=5452/' s/postgresql.conf; pg_ctl -D s start
psql -p 5451 -xc "SELECT application_name, state, sync_state, sent_lsn, replay_lsn, replay_lag FROM pg_stat_replication"
#   state=streaming  sync_state=async  replay_lag=00:00:00.000093
```

```sql
-- Lab 1: đọc cũ (trên standby)   SELECT pg_wal_replay_pause();
-- trên primary:                  UPDATE acct SET bal = 50 WHERE id = 1;  SELECT pg_current_wal_lsn();   -- 0/302A208
-- trên standby:                  SELECT bal FROM acct;                   -- 100 (cũ)
--                                SELECT pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();           -- 0/302A208 | 0/302A188

-- Lab 2: đồng bộ nhưng chưa đọc thấy (primary)
ALTER SYSTEM SET synchronous_standby_names = 'l1b_s';  SELECT pg_reload_conf();   -- sync_state chuyển thành sync
SET synchronous_commit = on;            UPDATE acct SET bal = 40 WHERE id = 1;    -- trả về ngay; standby vẫn 100
SET synchronous_commit = remote_apply;  UPDATE acct SET bal = 30 WHERE id = 1;    -- treo tới khi standby replay

-- Lab 3: dừng standby rồi INSERT trên primary → treo; phiên khác: SELECT pg_cancel_backend(pid) … WHERE wait_event = 'SyncRep';
-- Lab 4: split-brain:  trên standby  SELECT pg_promote();  rồi UPDATE cùng một hàng trên cả hai nút.
```

Tên standby trong `synchronous_standby_names` phải khớp `application_name` của kết nối replication; trong lab nó lấy từ `cluster_name` của standby.

Phần leaderless (quorum, read repair, hinted handoff) tôi **chưa chạy lab**; nội dung dựa trên bài báo Dynamo và tài liệu Cassandra.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Có replica đồng bộ thì đọc ở đâu cũng nhất quán"
> Mức `on` chỉ bảo đảm standby đã ghi bền WAL; replay có thể chưa xong. Chỉ `remote_apply` bảo đảm đọc thấy. [W1]

> [!question]- "Replication là backup"
> Replication chép mọi thay đổi, kể cả `DELETE` nhầm và `DROP TABLE`, trong vài mili-giây. Backup là khả năng quay về một thời điểm **trước** lỗi.

> [!question]- "Semisync của MySQL bảo đảm không mất dữ liệu"
> Chỉ trong lúc nó còn ở chế độ semisync. Hết timeout không có xác nhận thì source chuyển về bất đồng bộ. [Y2]

> [!question]- "Quorum đa số là nhất quán mạnh"
> `R + W > N` làm hai tập giao nhau cho ghi đã hoàn tất; ghi đồng thời, ghi thất bại một phần và sloppy quorum đều nằm ngoài bảo đảm đó (mục 8.6).

> [!question]- "Huỷ một commit đang treo vì chờ replica là rollback"
> Giao dịch đã commit cục bộ; huỷ chỉ dừng việc chờ. Server nói rõ điều đó trong cảnh báo (mục 8.2).

> [!question]- "Promote standby xong là failover xong"
> Promote không chạm tới primary cũ. Chưa fencing thì đó là khởi đầu của split-brain (mục 8.4).

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Người dùng đổi mật khẩu rồi đăng nhập lại ngay, bị báo sai mật khẩu. Kiến trúc: ghi vào primary, đọc từ replica async. Giải thích và nêu hai cách sửa.
> Mất read-your-writes: lần đọc tới replica chưa áp dụng thay đổi. Sửa: (a) đọc từ primary cho các thao tác ngay sau khi chính người đó ghi; (b) lưu LSN của lần ghi trong phiên và chỉ dùng replica có `replay_lsn` không nhỏ hơn giá trị đó.

> [!question]- Câu 2. `synchronous_standby_names = 'ANY 1 (a, b)'`, `synchronous_commit = on`. Máy `a` sập. Ghi có dừng không? Có mất dữ liệu nếu primary sập ngay sau đó không?
> Không dừng: `b` vẫn xác nhận. Mất hay không thì **chưa chắc**: một commit trước lúc `a` sập có thể mới chỉ được `a` xác nhận trong khi `b` còn tụt. Commit đó an toàn khi `b` đã nhận tới LSN của nó, chẳng hạn sau khi có một commit mới hơn được `b` xác nhận (WAL được nhận tuần tự). Primary sập trước đó thì đưa `b` lên có thể mất. Vì vậy với `ANY`, lúc failover phải so LSN giữa các ứng viên, và nếu không đọc được `a` thì coi đoạn cuối là cần đối soát.

> [!question]- Câu 3. N = 3, W = 2, R = 1. Một lần đọc ngay sau một lần ghi thành công có chắc thấy giá trị mới?
> Không. R + W = 3 không lớn hơn N; lần đọc có thể rơi vào đúng replica chưa nhận ghi.

> [!question]- Câu 4. Vì sao logical replication cho phép nâng cấp phiên bản lớn gần như không dừng, còn physical thì không?
> Physical chép thay đổi mức trang, đòi định dạng lưu trữ giống hệt nhau. Logical chép thay đổi mức hàng nên hai phía có thể khác phiên bản lớn. [W2]

> [!question]- Câu 5. Hệ thống đếm lượt xem dùng multi-leader với LWW trên cột `views`. Sai ở đâu?
> Hai leader cùng đọc 100 và ghi 101; LWW giữ một giá trị 101, mất một lượt. Bộ đếm cần kiểu gộp được (mỗi nút một bộ đếm riêng, giá trị là tổng) hoặc ghi sự kiện tăng thay vì ghi giá trị.

> [!question]- Câu 6. Sau split-brain ở lab 4, vì sao không thể "gộp" hai nút lại bằng cách cho nút cũ làm standby của nút mới?
> Nút cũ có WAL sau điểm rẽ nhánh `0/332C2C8` mà nút mới không có; hai lịch sử đã phân kỳ. Nút cũ phải được tua về điểm rẽ nhánh hoặc dựng lại, và các ghi riêng của nó phải được xử lý bằng tay.

---

## 12. Checklist thực hành

- [ ] Với mỗi loại dữ liệu: đã quyết commit chờ tới điểm nào (bảng mục 3.2) và biết cái giá.
- [ ] Có ít nhất hai ứng viên standby đồng bộ nếu dùng replication đồng bộ.
- [ ] Giám sát `replay_lag` và số phiên có `wait_event = 'SyncRep'`.
- [ ] Mọi đường đọc từ replica đã được xét: có cần read-your-writes hay monotonic reads không, và cơ chế nào bảo đảm.
- [ ] Replication slot có `max_slot_wal_keep_size`; có cảnh báo khi slot không hoạt động.
- [ ] Quy trình failover ghi rõ bước fencing **trước** bước promote, và bước xử lý nút cũ khi nó sống lại.
- [ ] Mọi lệnh ghi có thể bị thử lại đều idempotent.
- [ ] Nếu dùng LWW: đã liệt kê dữ liệu nào chấp nhận mất ghi đồng thời, và giám sát độ lệch đồng hồ.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Streaming replication gửi WAL ngay khi sinh, mặc định async, trễ thường dưới một giây; WAL có thể bị tái sử dụng; `wal_keep_size`, replication slot, `max_slot_wal_keep_size`; ý nghĩa `on` / `remote_write` / `remote_apply`; chỉ commit có ghi mới chờ; cú pháp `FIRST n` / `ANY n`; commit có thể không hoàn tất khi standby đồng bộ chết; giao dịch đang chờ được coi là đã commit sau khi primary hồi phục; `pg_promote()` | W1 |
| Physical chép theo block, logical theo replica identity; publish/subscribe; ảnh chụp ban đầu; các trường hợp dùng; xung đột khi subscriber nhận ghi khác | W2 |
| MySQL semisync: chờ replica nhận và flush relay log, không chờ thực thi; mặc định một xác nhận; hết timeout thì về async; điểm chờ mặc định; nên bỏ source cũ sau failover | Y2 |
| N, R, W và `R + W > N`; (3,2,2); sloppy quorum và hinted handoff; vector clock, gộp ở client, ví dụ giỏ hàng; read repair; Merkle tree; 99.94% yêu cầu thấy một phiên bản | D1 |
| Cassandra: consistency level, ghi luôn gửi mọi replica, LWW theo timestamp và phụ thuộc đồng hồ, hinted handoff, read repair, anti-entropy | C2 |
| Mọi kết quả lab (LSN, thông báo, độ trễ, timeline) | Tôi chạy trên PostgreSQL 16.16 ngày 2026-12-23 |

### Danh mục nguồn

- **W1** — PostgreSQL docs, *Log-Shipping Standby Servers*: https://www.postgresql.org/docs/current/warm-standby.html
- **W2** — PostgreSQL docs, *Logical Replication*: https://www.postgresql.org/docs/current/logical-replication.html
- **Y2** — MySQL 8.4 Reference Manual, *Semisynchronous Replication*: https://dev.mysql.com/doc/refman/8.4/en/replication-semisync.html
- **D1** — DeCandia et al., *Dynamo: Amazon's Highly Available Key-value Store*, SOSP 2007: https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- **C2** — Apache Cassandra docs, *Dynamo* (kiến trúc): https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
- **W3** — PostgreSQL docs source, `config.sgml` (`synchronous_commit`): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **W4** — PostgreSQL source, `xact.c`: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/xact.c
- **W5** — PostgreSQL source, `postgres.c`: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/tcop/postgres.c
- **W6** — PostgreSQL docs source, `pg_rewind`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/pg_rewind.sgml
- **S1** — Shapiro et al., *Conflict-free Replicated Data Types*, SSS 2011: https://www.cs.tufts.edu/~nr/cs257/archive/marc-shapiro/CRDTs_SSS-2011.pdf
- Trích theo tên, không mở: Kleppmann, *Designing Data-Intensive Applications*, chương 5.

> Lưu ý trung thực: (1) Các điểm ◇ là kiến thức nền chưa đối chiếu nguồn trong đợt này: thuật ngữ và cách xử lý ba hiện tượng đọc; giới hạn của CRDT với bất biến nghiệp vụ; danh sách tình huống ở 8.6 ngoài sloppy quorum; fencing; hệ quả với sequence và hệ thống ngoài ở 8.3; nhận định về hỏng trang được chép theo trong physical replication. (2) Việc `statement_timeout` không cắt được giai đoạn chờ xác nhận đồng bộ được quan sát trên 16.16 và đối chiếu mã nguồn bản 16; chưa thử trên bản 19. (3) Số đo độ trễ ở 3.3 lấy trên một máy, không có mạng; chỉ cho thấy chi phí của fsync, không cho thấy chi phí thật của replication đồng bộ. (4) Tôi không chạy lab cho MySQL semisync, Cassandra hay bất kỳ hệ leaderless nào. (5) Trang logical replication tôi đọc có mục lục nhắc tới việc chép sequence nhưng không có nội dung, nên bài không khẳng định gì về việc này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|L1-08 Họ cấu trúc index]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding|L1-10 Partitioning và sharding]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18 Mô hình lỗi và kiểm chứng]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
