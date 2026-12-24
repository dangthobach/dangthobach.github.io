---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, postgresql, relational, replication, high-availability, streaming-replication, synchronous-commit, replication-slot, logical-replication, failover, pg-rewind, patroni, learning]
aliases: [PostgreSQL replication, PostgreSQL HA, streaming replication, synchronous_commit, replication slot, hot standby, logical replication, pg_rewind, split-brain, Patroni]
---

# REL-PG-21 — PostgreSQL: replication và high availability

> **Bài này dành cho ai?** Bạn đã chạy PostgreSQL có standby (tự dựng hoặc dịch vụ quản lý) nhưng chưa trả lời chắc được: một `COMMIT` đã trả `OK` thì còn sống sau failover không, vì sao đĩa của primary đầy khi standby tắt, và vì sao truy vấn báo cáo trên replica bị huỷ giữa chừng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational, track PostgreSQL. Bài trước trong track: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]] (các process walsender, walreceiver, startup được giới thiệu ở đó). Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `synchronous_commit` có năm mức. Mỗi mức chờ đúng sự kiện nào, và mức nào cho "đọc trên standby thấy ngay"?
> 2. Client huỷ một `COMMIT` đang chờ standby. Transaction đó đã commit hay chưa?
> 3. Replication slot bảo vệ standby bằng cách nào, và vì sao chính nó là nguyên nhân phổ biến làm đầy đĩa primary?
> 4. Vì sao `VACUUM` trên primary có thể huỷ một `SELECT` trên standby?
> 5. Sau failover, primary cũ có những ghi mà primary mới không có. Chúng đi đâu?
> 6. Logical replication khác physical ở đâu, và những thứ gì nó **không** chép?

> [!summary] TL;DR (8 dòng)
> 1. Physical replication là **chuyển WAL**: standby phát lại đúng các thay đổi mức byte của primary, nên nó là bản sao của cả cluster và chỉ đọc được. [W1]
> 2. Mặc định là **bất đồng bộ**: commit trả về khi WAL đã bền trên primary; standby chậm hơn một chút, thường dưới một giây. [W1]
> 3. Đồng bộ là thoả thuận hai tham số: `synchronous_standby_names` chọn **ai và bao nhiêu**, `synchronous_commit` chọn **chờ tới đâu** (write, flush hay apply). [W4][W5]
> 4. Chờ đồng bộ diễn ra **sau khi** transaction đã commit cục bộ. Huỷ lúc đang chờ không rollback được. [W11]
> 5. Replication slot bắt primary giữ WAL cho tới khi consumer nhận. Consumer biến mất thì WAL dồn lại tới khi đầy đĩa, trừ khi đặt `max_slot_wal_keep_size`. [W1][W4]
> 6. Standby phải chọn giữa "phát lại WAL kịp thời" và "cho truy vấn dài chạy xong": đó là **recovery conflict**. [W3]
> 7. PostgreSQL **không tự phát hiện sự cố và không tự failover**. Promote tạo **timeline** mới; primary cũ phải được chặn lại (fencing) rồi `pg_rewind` hoặc dựng lại. [W2][W8]
> 8. Logical replication chép **thay đổi mức hàng** của các bảng được chọn; không chép DDL, và sequence chỉ được đồng bộ theo yêu cầu. [W7]

---

## 0. Ẩn dụ: sổ cái và bản sao ở chi nhánh

Một kế toán trưởng ghi mọi bút toán vào **sổ nhật ký** (WAL) trước khi sửa sổ cái. Chi nhánh có một người chép lại nhật ký và tự cập nhật sổ cái của mình.

| Ở phòng kế toán | Trong PostgreSQL |
|---|---|
| Gửi từng trang nhật ký sang chi nhánh ngay khi viết | Streaming replication |
| Số trang nhật ký | LSN |
| "Tôi chỉ báo xong với khách khi chi nhánh ký nhận" | `synchronous_commit = on` với standby đồng bộ |
| "Giữ lại mọi trang chi nhánh chưa nhận, dù tủ có đầy" | Replication slot |
| Chi nhánh đang cho người tra sổ thì nhận được lệnh xé trang đó | Recovery conflict |
| Trụ sở cháy, chi nhánh lên làm trụ sở và mở **quyển nhật ký mới** | Promote, timeline mới |
| Kế toán trưởng cũ quay lại, vẫn tưởng mình là trụ sở và ghi tiếp | Split-brain |

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành: **PostgreSQL 19** (2026-11-19). Còn hỗ trợ: 19, 18, 17, 16, 15. [W14]
> - **18**: `idle_replication_slot_timeout` (tự vô hiệu slot không hoạt động); xung đột khi apply logical replication được ghi log và đếm trong `pg_stat_subscription_stats`; `CREATE SUBSCRIPTION` mặc định `streaming = parallel`; replicate được generated column. [W12]
> - **19**: lệnh `WAIT FOR LSN` cho phép một phiên trên standby chờ tới khi một LSN đã được write, flush hoặc replay (read-your-writes); logical replication bật được mà không restart khi `wal_level = replica` (xem `effective_wal_level`); đồng bộ giá trị sequence qua `ALTER SUBSCRIPTION … REFRESH SEQUENCES`; `wal_sender_shutdown_timeout`; view `pg_stat_recovery`. [W13]
> - Đồng bộ logical slot sang standby (`sync_replication_slots`, `synchronized_standby_slots`, `pg_sync_replication_slots()`) có **từ bản 17**. [R1][W4]
> - **Patroni 5.0.0** là bản tài liệu "latest", hỗ trợ PostgreSQL 9.3 tới 19. [W10]

---

## 2. Physical streaming replication

![[Database-Mastery/assets/dbm-rel-pg-21-streaming-va-synchronous-commit.svg]]

### 2.1 Cơ chế

1. Standby được dựng từ một **base backup** của primary và khởi động với file `standby.signal` trong data directory. [W1]
2. Process **startup** của standby phát lại WAL liên tục. Nguồn WAL được thử theo vòng: kho lưu trữ (`restore_command`) → thư mục `pg_wal` cục bộ → streaming từ primary; hỏng nguồn nào thì quay lại vòng. [W1]
3. Khi stream, **walreceiver** của standby nối tới primary bằng `primary_conninfo`; primary sinh một **walsender** phục vụ nó. [W1][W4]
4. walreceiver ghi WAL nhận được vào `pg_wal` của standby, và định kỳ báo ngược về primary ba vị trí: đã write, đã flush, đã replay (ít nhất mỗi `wal_receiver_status_interval`, mặc định 10 giây, và mỗi khi vị trí write/flush đổi). [W4]

Vì standby áp dụng thay đổi mức page, nó giống primary tới từng byte: cùng index, cùng bloat, cùng phiên bản chính. Không thể replicate một phần cluster, và standby không nhận lệnh ghi (kể cả vào bảng tạm). [W3]

### 2.2 LSN và bốn vị trí

LSN (*Log Sequence Number*) là vị trí byte trong dòng WAL, in dạng `0/40089F0`. `pg_stat_replication` trên primary cho bốn mốc của từng standby [W6]:

| Cột | Ý nghĩa |
|---|---|
| `sent_lsn` | Primary đã gửi tới đây |
| `write_lsn` | Standby đã ghi vào file (có thể còn trong page cache của OS) |
| `flush_lsn` | Standby đã fsync |
| `replay_lsn` | Standby đã phát lại, truy vấn trên standby thấy được |

Cột `state` cho biết standby đang `catchup` hay `streaming`; chỉ standby ở `streaming` mới được tính là đồng bộ. [W1][W6]

### 2.3 Đồng bộ: hai tham số, hai câu hỏi

**Ai và bao nhiêu** — `synchronous_standby_names` [W4]:

| Cú pháp | Nghĩa |
|---|---|
| rỗng (mặc định) | Không có standby đồng bộ; commit không chờ ai |
| `FIRST 2 (s1, s2, s3)` | Theo **ưu tiên**: chờ 2 standby đứng đầu danh sách đang kết nối; s3 thế chỗ khi s1 hoặc s2 rớt |
| `ANY 2 (s1, s2, s3)` | Theo **quorum**: chờ bất kỳ 2 trong 3 |
| `s1, s2` | Tương đương `FIRST 1 (s1, s2)` |

Tên được so với `application_name` của kết nối replication; mặc định lấy từ `primary_conninfo`, sau đó `cluster_name`, cuối cùng là `walreceiver`. [W4]

**Chờ tới đâu** — `synchronous_commit` (đổi được theo từng transaction) [W5]:

| Mức | Commit trả về khi | Cửa sổ mất dữ liệu |
|---|---|---|
| `off` | Ngay, chưa flush cục bộ | Tới 3 × `wal_writer_delay` nếu primary sập; database vẫn nhất quán |
| `local` | WAL đã flush trên primary | Mất nếu failover sang standby chưa nhận |
| `remote_write` | Thêm: standby đã write (chưa fsync) | Mất nếu OS của standby sập trước khi fsync |
| `on` (mặc định) | Thêm: standby đã flush | Chỉ mất khi cả primary và standby đồng bộ cùng hỏng |
| `remote_apply` | Thêm: standby đã replay | Như `on`, cộng bảo đảm truy vấn trên standby thấy dữ liệu |

Khi `synchronous_standby_names` rỗng, ba mức `remote_apply`, `remote_write`, `local` đều hành xử như `on`: chỉ chờ flush cục bộ. [W5]

Transaction chỉ đọc và rollback không chờ. [W1] Trong lúc chờ, transaction vẫn giữ các khoá của nó. [W1]

### 2.4 Replication slot

Không có slot, primary chỉ giữ WAL cũ theo `wal_keep_size` (mặc định 0) và nhu cầu checkpoint; standby tụt lại quá xa sẽ gặp lỗi "requested WAL segment has already been removed" và phải lấy từ kho lưu trữ hoặc dựng lại. [W4]

Slot là một bản ghi bền trên primary mang hai con trỏ [W1]:

- `restart_lsn`: WAL từ đây trở đi không được xoá.
- `xmin`: tuple chết mà consumer còn có thể cần thì VACUUM không được dọn (dùng khi `hot_standby_feedback` bật).

Slot tồn tại **độc lập với kết nối**: standby tắt, slot vẫn giữ. Đó vừa là mục đích vừa là rủi ro (vấn đề 3).

---

## 3. Hot standby và recovery conflict

Standby cho phép truy vấn chỉ đọc trong lúc đang phát lại WAL (`hot_standby = on`, mặc định). [W4] Truy vấn trên standby dùng MVCC snapshot như thường, nhưng dòng WAL đến từ primary không biết gì về các snapshot đó. Khi một bản ghi WAL cần làm điều mà một truy vấn đang chạy không cho phép, có **xung đột** [W3]:

| WAL muốn làm | Truy vấn trên standby đang | Loại |
|---|---|---|
| Dọn tuple chết (VACUUM, HOT pruning) | Giữ snapshot còn thấy các tuple đó | snapshot |
| Áp `ACCESS EXCLUSIVE` lock (DDL, `TRUNCATE`…) | Giữ lock trên bảng đó | lock |
| Dọn một page | Đang pin page đó | buffer pin |
| Xoá database / tablespace | Đang kết nối tới / dùng làm chỗ file tạm | database / tablespace |

Startup process chờ, tối đa `max_standby_streaming_delay` (30 giây) **tính từ lúc WAL được nhận**, không phải từ lúc truy vấn bắt đầu; nếu standby đang tụt sẵn thì thời gian ân hạn ngắn hơn, có thể bằng không. Hết hạn, truy vấn bị huỷ. Giá trị `-1` nghĩa là chờ vô hạn, đổi lại standby có thể tụt xa tuỳ ý. [W3][W4]

Vài tham số trên standby phải **bằng hoặc lớn hơn** primary: `max_connections`, `max_prepared_transactions`, `max_locks_per_transaction`, `max_wal_senders`, `max_worker_processes`. Nếu thấp hơn, recovery tạm dừng và hot standby không khả dụng. Quy tắc: tăng trên standby trước, giảm trên primary trước. [W3]

Standby không có mức `SERIALIZABLE`. [W3]

---

## 4. Failover, timeline và `pg_rewind`

![[Database-Mastery/assets/dbm-rel-pg-21-failover-timeline-pg-rewind.svg]]

### 4.1 PostgreSQL không tự làm gì cả

Tài liệu nói thẳng: PostgreSQL không cung cấp phần mềm phát hiện primary hỏng và báo cho standby. [W2] Promote là thao tác do bên ngoài kích hoạt: `pg_ctl promote` hoặc `SELECT pg_promote()`. [W2]

### 4.2 Timeline

Khi được promote, standby không ghi tiếp vào dòng WAL cũ. Nó mở một **timeline** mới: ID tăng một, và 8 chữ số hex đầu của tên file WAL là timeline ID. Một file `.history` ghi lại timeline mới rẽ ra từ timeline nào, tại LSN nào. [W9]

Lý do: sau thời điểm rẽ nhánh, primary cũ có thể đã sinh WAL ở cùng các LSN đó với nội dung khác. Nếu hai lịch sử dùng chung tên file, kho lưu trữ sẽ bị ghi đè và không còn phân biệt được. [W9]

Các standby khác (cascade) tự chuyển sang timeline mới nếu `recovery_target_timeline = latest`, là mặc định. [W1][W5]

### 4.3 Primary cũ

Sau failover, primary cũ có thể chứa WAL mà primary mới không có (những commit chưa kịp gửi đi, và mọi thứ nó ghi sau đó nếu chưa bị chặn). Nó **không thể** đơn giản nối lại làm standby: lịch sử của nó đã rẽ nhánh.

Hai cách đưa nó về: dựng lại từ base backup mới, hoặc `pg_rewind`. Thuật toán của `pg_rewind` [W8]:

1. So timeline history của hai bên để tìm điểm rẽ nhánh.
2. Đọc WAL **của máy đích** (primary cũ) từ checkpoint cuối cùng trước điểm rẽ nhánh, ghi lại mọi block đã bị chạm tới.
3. Chép đúng các block đó từ máy nguồn (primary mới), cùng với mọi file khác: file relation mới, WAL, `pg_xact`, và **cả file cấu hình**.
4. Tạo `backup_label` để lần khởi động sau phát lại WAL của nguồn từ checkpoint lúc failover.

Điều kiện: máy đích bật `wal_log_hints` hoặc data checksum (mặc định bật từ bản 18 [W12]); `full_page_writes = on`; máy đích phải ở trạng thái tắt sạch (nếu chưa, `pg_rewind` mặc định tự chạy crash recovery ở chế độ single-user trước; `--no-ensure-shutdown` thì báo lỗi ngay); và `pg_wal` của máy đích còn đủ WAL lùi về tới checkpoint ở bước 2 (thiếu thì dùng `--restore-target-wal` để lấy từ kho lưu trữ). Nếu `pg_rewind` hỏng giữa chừng, data directory đích coi như bỏ. [W8]

`pg_rewind` **vứt bỏ** các ghi chỉ có trên primary cũ. Nó không hoà giải.

### 4.4 Split-brain và fencing

Nếu primary cũ còn sống (chỉ bị cô lập mạng với công cụ giám sát) và standby được promote, cả hai cùng nhận ghi. Tài liệu gọi cơ chế báo cho primary cũ biết nó hết vai trò là **STONITH**, và cảnh báo thiếu nó thì kết cục là mất dữ liệu. [W2] Bản thân PostgreSQL không có gì ngăn điều này: một primary không cần ai cho phép để tiếp tục nhận ghi.

---

## 5. Logical replication

Thay vì chuyển WAL thô, primary **giải mã** WAL thành các thay đổi mức hàng (`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE`) và gửi cho subscriber, nơi một *apply worker* thực hiện lại chúng bằng thao tác bình thường.

| | Physical | Logical |
|---|---|---|
| Đơn vị | Cả cluster | Các bảng trong publication |
| Đích | Chỉ đọc, giống từng byte | Một database độc lập, ghi được, có thể khác index và khác phiên bản chính |
| Nhận diện hàng | Vị trí vật lý | **Replica identity** (mặc định là khoá chính) |
| Cần | `wal_level = replica` | `wal_level = logical` (từ 19 có thể bật động [W13]) |
| Tiến độ | Physical slot | Logical slot + replication origin |

Giới hạn theo tài liệu bản 19 [W7]:

- **DDL không được chép.** Schema hai bên phải tự giữ đồng bộ; nên áp thay đổi kiểu "thêm" ở subscriber trước.
- **Sequence** không được chép liên tục. Giá trị cột serial/identity đi theo dữ liệu bảng, nhưng trạng thái sequence ở subscriber chỉ đúng tại lần đồng bộ gần nhất; từ 19 có `REFRESH SEQUENCES`, yêu cầu publisher cũng là 19.
- **Large object** không được chép.
- Chỉ **bảng** (kể cả bảng partition); view, materialized view, foreign table thì không.
- `TRUNCATE` trên nhóm bảng có khoá ngoại tới bảng ngoài subscription sẽ lỗi ở subscriber.
- Bảng partition: mặc định publish theo từng partition lá; `publish_via_partition_root` đổi sang publish theo bảng gốc.

---

## 6. Patroni: lớp điều phối bên ngoài

PostgreSQL cung cấp cơ chế (streaming, promote, rewind) nhưng không cung cấp **quyết định**. Patroni là một khung viết bằng Python điền chỗ trống đó, dùng một kho cấu hình phân tán (etcd, Consul, ZooKeeper hoặc Kubernetes) làm nơi đồng thuận. [W10]

Ý tưởng cốt lõi: mỗi node chạy một agent Patroni; agent của primary giữ một **khoá leader có thời hạn** (`ttl`, mặc định 30 giây) trong DCS và gia hạn định kỳ [R4]. Không gia hạn được thì agent hạ PostgreSQL của mình xuống [R3]; các replica tranh khoá, node thắng tự promote. Tính đúng đắn dựa vào thuật toán đồng thuận của DCS, không dựa vào việc các node PostgreSQL tự phán đoán lẫn nhau.

Các điểm tài liệu Patroni nói rõ [W11]:

- **Chế độ bất đồng bộ**: lượng mất tối đa bị chặn bởi `maximum_lag_on_failover` byte WAL cộng với ghi trong `ttl` giây cuối.
- **`synchronous_mode`**: Patroni tự quản `synchronous_standby_names` và ghi danh sách standby đồng bộ vào khoá `/sync` trong DCS. Chỉ leader hoặc một standby có tên trong `/sync` mới được tự động promote. Nếu không còn standby phù hợp, primary **tự chuyển về chạy đơn lẻ** để giữ khả năng ghi; lúc đó primary hỏng thì không ai được promote.
- **`synchronous_mode_strict`**: không cho chuyển về đơn lẻ; không có standby thì ghi bị chặn.
- **`synchronous_mode: quorum`**: dùng `ANY n (…)`; bảo đảm mọi tập node đủ quorum đều chứa ít nhất một node có commit mới nhất.
- Cảnh báo riêng: commit bị huỷ trong lúc chờ đồng bộ vẫn hiện ra với phiên khác dù chưa được nhân bản, và có thể mất khi failover.

Hai cơ chế bổ sung:

- **Watchdog** lo trường hợp agent không kịp hạ PostgreSQL (Patroni crash, máy quá tải, VM bị tạm dừng, tắt PostgreSQL quá chậm): thiết bị watchdog reset cả máy nếu không nhận được keepalive đúng hạn. Mặc định nó hết hạn trước `ttl` 5 giây, và hiện chỉ hỗ trợ giao diện watchdog của Linux. Tài liệu nói rõ vẫn có một khe hở nếu tiến trình Patroni bị treo đúng lúc và lâu hơn khoảng an toàn đó. [R2]
- **DCS failsafe mode** (`failsafe_mode`): khi không cập nhật được khoá leader vì DCS lỗi, primary được tiếp tục làm primary nếu **mọi** thành viên đã biết đều xác nhận qua REST API của Patroni; một thành viên không trả lời là bị hạ. [R3]

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — "Đã commit" nghĩa là gì khi có standby đồng bộ

**Hiện tượng.** Ứng dụng đặt timeout 5 giây cho câu lệnh. Standby đồng bộ rớt. Ứng dụng nhận lỗi timeout, coi như giao dịch thất bại và thử lại. Sau đó dữ liệu bị ghi hai lần.

**Nguyên nhân.** Thứ tự bên trong một commit đồng bộ:

1. Ghi commit record vào WAL và flush cục bộ. Từ đây transaction **đã bền trên primary** và không rollback được nữa.
2. Chờ standby xác nhận tới mức yêu cầu.
3. Đánh dấu transaction hoàn tất cho các phiên khác thấy, trả `COMMIT` cho client.

Thứ tự này đọc được trong mã nguồn: transaction đã được đánh dấu commit trong CLOG nhưng vẫn còn trong ProcArray và giữ khoá khi vào `SyncRepWaitForLSN`. [R5]

Huỷ ở bước 2 (do `statement_timeout`, `pg_cancel_backend`, hay client ngắt) không quay lại được bước 1. Lab 2 cho thấy đúng điều đó: trong lúc chờ, phiên khác chưa thấy hàng mới; ngay sau khi huỷ, server trả cảnh báo "The transaction has already committed locally, but might not have been replicated to the standby", lệnh `INSERT` báo thành công, và hàng hiện ra.

**Giới hạn còn lại.** Một lỗi hoặc timeout ở `COMMIT` là **kết quả không xác định**, không phải thất bại. Nếu primary khởi động lại lúc có commit đang chờ, các transaction đó được coi là đã commit khi recovery xong, dù standby có thể chưa có. [W1]

**Cách đo.** `pg_stat_activity` với `wait_event = 'SyncRep'`.

**Cách xử lý.** Thao tác ghi phải idempotent (khoá nghiệp vụ duy nhất, `ON CONFLICT`); sau lỗi ở commit thì **đọc lại để xác minh** thay vì thử lại mù. Không đặt `statement_timeout` ngắn rồi coi timeout là rollback.

### Vấn đề 2 — Đồng bộ đổi độ bền lấy tính sẵn sàng

**Hiện tượng.** Bật đồng bộ với một standby. Standby bảo trì 10 phút: mọi lệnh ghi trên primary treo 10 phút.

**Nguyên nhân.** PostgreSQL thuần không tự hạ cấp: tài liệu ghi rằng nếu standby đồng bộ hỏng, các commit cần nó có thể không bao giờ hoàn tất. [W1]

**Các lựa chọn và giá của chúng.**

| Cấu hình | Chịu được | Giá |
|---|---|---|
| `FIRST 1 (s1)` | Không gì cả: s1 rớt là ngừng ghi | |
| `ANY 1 (s1, s2)` | Mất một standby bất kỳ | Cần 3 node; độ trễ commit theo standby **nhanh hơn** |
| `ANY 2 (s1, s2, s3)` | Mất một standby; dữ liệu trên 3 máy | Độ trễ theo standby nhanh thứ hai |
| Tự hạ về async khi hết standby (kiểu `synchronous_mode` của Patroni) | Mọi thứ | Trong lúc hạ cấp, không còn bảo đảm; primary hỏng lúc đó thì không tự failover [W11] |

Với quorum, phải nhớ hệ quả khi failover: trong `ANY 1 (s1, s2)`, một commit có thể chỉ nằm trên s2. Công cụ failover phải chọn standby có LSN lớn nhất trong số đủ quorum, không phải standby bất kỳ. [W11]

**Chi phí độ trễ.** Lab 1, một client ghi liên tục, primary và standby cùng máy (độ trễ mạng gần bằng không): `off` 39.589 TPS; `local` 6.026; `on` 4.824; `remote_write` 4.578; `remote_apply` 4.610. Khoảng cách `off` → `local` là giá của fsync cục bộ; `local` → `on` là giá của vòng đi về và fsync thứ hai. Ba mức remote gần như bằng nhau ở đây vì standby rảnh và không có độ trễ mạng; ngoài thực tế khoảng cách lớn hơn và `remote_apply` còn bị kéo dài bởi recovery conflict.

**Cách xử lý.** Hạ mức theo từng transaction (`SET LOCAL synchronous_commit = local`) cho dữ liệu dựng lại được; dùng quorum với ít nhất hai standby; để một công cụ HA quản danh sách standby thay vì cấu hình tĩnh.

### Vấn đề 3 — Replication slot: giữ WAL tới khi đầy đĩa, hoặc cắt và mất standby

**Hiện tượng.** Một standby (hoặc một consumer CDC) bị tắt cuối tuần. Sáng thứ hai primary dừng vì `pg_wal` đầy.

**Nguyên nhân.** Slot không có khái niệm "consumer đã chết". `restart_lsn` đứng yên, checkpoint không được xoá WAL sau mốc đó. `max_wal_size` chỉ là giới hạn mềm và không thắng được slot. [W5] Khi `pg_wal` hết chỗ, PostgreSQL dừng kiểu PANIC: không mất transaction đã commit nhưng offline cho tới khi có chỗ. [W9]

Lab 3: `max_wal_size = 64MB`, standby tắt, primary chèn 600 nghìn hàng. Slot đang giữ 12 MB thành 282 MB; `pg_wal` lên 305 MB; `wal_status` chuyển từ `reserved` sang `extended`.

**Hệ thống xử lý tới đâu.** `max_slot_wal_keep_size` (mặc định `-1`, không giới hạn) đặt trần; vượt trần, slot bị **vô hiệu** ở checkpoint kế tiếp. [W4] Từ 18 có thêm `idle_replication_slot_timeout` theo thời gian. [W12] Trong lab, đặt trần 48 MB rồi `CHECKPOINT`: `wal_status` thành `lost`, `pg_wal` về 65 MB, và standby khi bật lại nhận `requested WAL segment … has already been removed`.

**Giới hạn còn lại.** Trần không phân biệt standby tắt với standby đang chạy nhưng chậm. Trong lúc làm lab, tôi để quên trần 48 MB và chạy một đợt `DELETE` lớn: primary ghi log `terminating process … to release replication slot` và vô hiệu slot của một standby **đang stream**, chỉ vì nó tụt quá 48 MB tại thời điểm checkpoint. Trần quá sát biến một lần chậm tạm thời thành việc phải dựng lại standby.

**Cách đo.** `pg_replication_slots`: `active`, `wal_status` (`reserved` / `extended` / `unreserved` / `lost`), `safe_wal_size`; và `pg_current_wal_lsn() - restart_lsn`.

**Cách xử lý.** Cảnh báo theo lượng WAL slot đang giữ; đặt `max_slot_wal_keep_size` theo dung lượng đĩa thật (thà mất standby hơn mất primary) nhưng đủ rộng cho các đợt ghi lớn; có kho WAL archive để standby bị cắt vẫn đuổi kịp qua `restore_command`; xoá slot của consumer đã bỏ.

### Vấn đề 4 — Truy vấn trên standby bị huỷ, và cái giá của việc ngăn nó

**Hiện tượng.** Báo cáo chạy 5 phút trên replica thỉnh thoảng chết với `canceling statement due to conflict with recovery`.

**Nguyên nhân.** Mục 3. Lab 4 tái hiện hai loại với `max_standby_streaming_delay = 2s`:

- *Snapshot:* standby mở transaction `REPEATABLE READ` và đếm hàng; primary `DELETE` một nửa rồi `VACUUM`. Standby nhận: "User query might have needed to see row versions that must be removed."
- *Lock:* standby giữ transaction mở sau một `SELECT`; primary chạy `ALTER TABLE … ADD COLUMN`. Standby nhận: "User was holding a relation lock for too long."

**Ba cách giảm, mỗi cách một giá.**

| Cách | Hiệu quả | Giá |
|---|---|---|
| Tăng `max_standby_streaming_delay` | Truy vấn có thêm thời gian | Replay dừng trong lúc chờ: **mọi** phiên trên standby thấy dữ liệu cũ hơn; standby dùng để failover thì RTO tăng |
| `hot_standby_feedback = on` | Standby báo `xmin` về; primary không dọn tuple mà standby còn cần | Truy vấn dài trên standby gây **bloat trên primary**, như thể nó chạy trên primary [W3][W4] |
| Standby riêng cho báo cáo, đặt delay lớn hoặc `-1` | Tách hai nhu cầu | Thêm máy |

Lab 4 phần ba: bật feedback, slot trên primary có `xmin` khác null; `VACUUM VERBOSE` trên primary báo `66667 are dead but not yet removable` trong lúc truy vấn standby còn chạy, và truy vấn đó chạy xong không bị huỷ. Sau khi nó kết thúc, `VACUUM` lần hai dọn được cả 66.667 tuple.

Hai chi tiết: feedback chỉ ngăn xung đột **snapshot**, không ngăn xung đột lock. Và feedback được gửi theo chu kỳ `wal_receiver_status_interval`: trong lần chạy đầu của lab, với chu kỳ mặc định 10 giây, 2 giây sau khi truy vấn bắt đầu thì `xmin` của slot vẫn là null.

**Cách đo.** `pg_stat_database_conflicts` trên standby (`confl_snapshot`, `confl_lock`, `confl_bufferpin`…); `log_recovery_conflict_waits`. [W3]

### Vấn đề 5 — Failover: ghi đã ACK biến mất, và hai primary

**Hiện tượng.** Sau một lần failover tự động, vài đơn hàng khách đã nhận xác nhận không còn trong database. Tệ hơn: hai đơn hàng khác nhau mang cùng một ID.

**Nguyên nhân.** Lab 5 dựng lại từng bước:

1. Làm đứng walsender của primary `n1` (mô phỏng mạng đứt một chiều). `n1` vẫn nhận `INSERT` và trả `id = 100001`: replication bất đồng bộ không chờ ai.
2. Promote `n2`. `n2` nhận một `INSERT` khác và **cũng trả `id = 100001`**: sequence của nó tiếp tục từ trạng thái đã nhận.
3. `n1` không hề biết: nó nhận tiếp một `INSERT`, trả `id = 100002`.
4. Tên file WAL: `n1` ở `00000001…04`, `n2` ở `00000002…04`. File `00000002.history` ghi điểm rẽ nhánh `0/4000000`.

Hai lịch sử đều hợp lệ theo góc nhìn của từng node. Không có thông tin nào trong PostgreSQL cho `n1` biết nó phải dừng.

**Đưa `n1` quay lại.** Khởi động `n1` làm standby của `n2` mà không rewind: log ghi `new timeline 2 forked off current database system timeline 1 before current recovery point`, nó không theo được, và vẫn giữ hai hàng "ma". Chạy `pg_rewind`: "servers diverged at WAL location 0/4000000 on timeline 1", "rewinding from last common checkpoint at 0/3000060". Sau đó `n1` có hàng của `n2` và **không còn** hai hàng nó từng xác nhận.

**Hai cái bẫy gặp thật trong lab.**

- Lần chạy đầu, `pg_rewind` thất bại: `could not open file ".../00000001000000000000005F": No such file or directory`. WAL cần để quét lùi về checkpoint chung đã bị tái sử dụng. Không có kho archive nên chỉ còn cách dựng lại từ base backup. Lần chạy lại tôi đặt `wal_keep_size = 512MB`.
- `pg_rewind -R` chép cả file cấu hình từ nguồn, nên `n1` thừa hưởng `primary_slot_name = 'n2_slot'` (tên slot mà `n2` từng dùng khi nó là standby). Slot đó không tồn tại trên `n2`, và `n1` lặp lỗi `replication slot "n2_slot" does not exist`. Tài liệu có cảnh báo đúng điểm này. [W8]

**Cách xử lý.**
- Chặn primary cũ **trước** khi promote (fencing: tắt nguồn, thu hồi IP/endpoint, watchdog). Không có fencing thì không có HA đúng nghĩa, chỉ có hai bản sao.
- Dùng đồng bộ cho dữ liệu không được mất, để bước 1 không thể xảy ra.
- Giữ WAL archive để `pg_rewind` luôn có đủ WAL.
- Định tuyến client theo vai trò thật (qua DCS hoặc `target_session_attrs=read-write`), không theo địa chỉ cố định.
- Kết nối cũ tới primary cũ là kênh split-brain âm thầm nhất: pool của ứng dụng phải bị ngắt khi node mất vai trò.

### Vấn đề 6 — Logical replication không phải một bản sao sẵn sàng thay thế

**Hiện tượng.** Dùng logical replication để nâng cấp phiên bản. Chuyển ứng dụng sang cluster mới: lỗi trùng khoá chính ngay lệnh `INSERT` đầu tiên. Hoặc trước đó: replication dừng âm thầm nhiều giờ và đĩa của publisher đầy.

**Nguyên nhân, theo lab 6.**

1. **DDL.** `ALTER TABLE docs ADD COLUMN tags` ở publisher rồi `UPDATE`: apply worker ở subscriber lỗi `logical replication target relation "public.docs" is missing replicated column: "tags"` và lặp lại (đếm được trong `pg_stat_subscription_stats.apply_error_count`). Thêm cột ở subscriber thì tự chạy tiếp.
2. **Replica identity.** Bảng `audit_log` không có khoá chính nằm trong publication: `UPDATE` và `DELETE` bị từ chối **ngay tại publisher** với `cannot update table "audit_log" because it does not have a replica identity and publishes updates`. Thêm một bảng vào publication có thể làm hỏng lệnh ghi của ứng dụng đang chạy.
3. **Sequence.** Sau khi 500 hàng được chép sang, subscriber có `max(id) = 500` nhưng sequence của nó vẫn `last_value = 1`. `INSERT` đầu tiên ở subscriber: `duplicate key value violates unique constraint "tickets_pkey"`.
4. **Xung đột.** Subscriber có sẵn hàng `id = 5000`; publisher chèn `id = 5000` rồi `id = 5001`. Apply worker lỗi trùng khoá ở hàng thứ nhất và **dừng tại đó**: hàng 5001 không tới. Logical slot ở publisher chuyển `active = f`, và từ lúc đó nó giữ WAL y như vấn đề 3.

**Giới hạn.** Xung đột không tự giải quyết; phải sửa dữ liệu ở subscriber hoặc bỏ qua transaction lỗi. Từ 18 xung đột được ghi log và thống kê rõ hơn. [W12]

**Cách xử lý.** Mọi bảng được publish có khoá chính; DDL theo trình tự subscriber-trước cho thay đổi kiểu thêm; đồng bộ sequence như một bước bắt buộc trước khi chuyển (bản 19: `REFRESH SEQUENCES` [W7]); subscriber không nhận ghi của ứng dụng vào bảng đang được replicate; giám sát `pg_stat_subscription` và lượng WAL logical slot giữ.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (Ubuntu 24.04), nhiều instance trên cùng một máy 2 vCPU, nối qua Unix socket, xác thực `trust`. Bản hiện hành là 19. Số TPS chỉ có ý nghĩa so sánh tương đối. Các lệnh dưới đây rút gọn; `$P`, `$S` là `psql` tới primary và standby.

### Lab 0 — Dựng primary và standby

```bash
initdb -D n1 -k
# postgresql.conf: wal_level=logical, wal_log_hints=on, wal_keep_size=512MB
psql -c "select pg_create_physical_replication_slot('n2_slot')"
pg_basebackup -D n2 -R -S n2_slot -X stream -c fast     # -R ghi standby.signal + primary_conninfo
pg_ctl -D n2 start
```

Quan sát: process `walsender … START_REPLICATION` trên primary, `walreceiver` và `startup` trên standby; `pg_stat_replication` cho `state = streaming`, `sync_state = async`; `INSERT` trên standby bị từ chối với `cannot execute INSERT in a read-only transaction`.

### Lab 1 — Giá của từng mức `synchronous_commit`

```bash
psql -c "alter system set synchronous_standby_names='ANY 1 (s21)'" -c "select pg_reload_conf()"
for lvl in off local remote_write on remote_apply; do
  PGOPTIONS="-c synchronous_commit=$lvl" pgbench -n -f ins.sql -c 1 -T 4 postgres
done
```

`sync_state` chuyển thành `quorum`. TPS: 39.589 / 6.026 / 4.578 / 4.824 / 4.610.

### Lab 2 — Commit treo, rồi "huỷ" mà vẫn commit

```bash
pg_ctl -D standby stop
$P -c "insert into orders(cust,note) values(2,'hang')" &      # treo
$P -c "select wait_event_type, wait_event from pg_stat_activity where query like '%hang%'"   # IPC | SyncRep
$P -c "select count(*) from orders where note='hang'"         # 0
$P -c "select pg_cancel_backend(<pid>)"
# WARNING:  canceling wait for synchronous replication due to user request
# DETAIL:  The transaction has already committed locally, but might not have been replicated to the standby.
# INSERT 0 1
$P -c "select count(*) from orders where note='hang'"         # 1
```

### Lab 3 — Slot giữ WAL

```sql
-- standby đang tắt, max_wal_size = 64MB
select wal_status, pg_size_pretty(pg_current_wal_lsn()-restart_lsn) from pg_replication_slots;  -- reserved | 12 MB
insert into orders(cust,note) select g, repeat(md5(g::text),10) from generate_series(1,600000) g;
checkpoint;
-- extended | 282 MB ; du -sh pg_wal → 305M
alter system set max_slot_wal_keep_size='48MB'; select pg_reload_conf(); checkpoint;
-- wal_status = lost ; restart_lsn = NULL ; pg_wal → 65M
```

Log primary: `invalidating obsolete replication slot "s21_slot"`, `The slot's restart_lsn 0/6CF4450 exceeds the limit by 238074800 bytes`.

### Lab 4 — Recovery conflict

```sql
-- standby (max_standby_streaming_delay = 2s):
begin isolation level repeatable read; select count(*) from orders; select pg_sleep(6); select count(*) from orders;
-- primary, trong lúc đó:
delete from orders where id % 2 = 0; vacuum orders;
-- standby: ERROR: canceling statement due to conflict with recovery
```

`pg_stat_database_conflicts`: `confl_snapshot = 1`. Biến thể lock (primary chạy `ALTER TABLE`): `confl_lock = 1`. Với `hot_standby_feedback = on` và `wal_receiver_status_interval = 1s`: truy vấn standby chạy xong, primary báo 66.667 tuple "dead but not yet removable".

### Lab 5 — Failover, split-brain, rewind

```bash
kill -STOP <pid walsender của n1>
$N1 -c "insert into orders(cust,note) values(1,'lost') returning id"     # 100001
$N2 -c "select pg_promote()"
$N2 -c "insert into orders(cust,note) values(1,'new') returning id"      # 100001
$N1 -c "insert into orders(cust,note) values(1,'split') returning id"    # 100002
cat n2/pg_wal/00000002.history        # 1  0/4000000  no recovery target specified
pg_ctl -D n1 stop
pg_rewind --target-pgdata=n1 --source-server="port=5522 dbname=postgres" -R
# servers diverged at WAL location 0/4000000 on timeline 1
# rewinding from last common checkpoint at 0/3000060 on timeline 1
pg_ctl -D n1 start
# n1: in_recovery = t, lost = 0, split = 0, new = 1
```

### Lab 6 — Giới hạn của logical replication

```sql
-- publisher (n2):
create publication pub_docs for table docs, audit_log;
-- subscriber (n3), bảng đã tạo sẵn cùng cấu trúc:
create subscription sub_docs connection 'port=5522 dbname=postgres' publication pub_docs;
```

Bản sao ban đầu 1.000 hàng tới nơi; publisher có slot `sub_docs` với plugin `pgoutput`; subscriber có process `logical replication apply worker`. Bốn thí nghiệm DDL, replica identity, sequence, xung đột cho kết quả như mô tả ở vấn đề 6.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Có standby là không mất dữ liệu?"
> Mặc định là bất đồng bộ: commit trả về trước khi standby nhận. Cửa sổ thường dưới một giây nhưng khác không. [W1]

> [!question]- "`synchronous_commit = on` nghĩa là standby đã thấy dữ liệu?"
> Nó nghĩa là standby đã **flush** WAL. Truy vấn trên standby chỉ thấy sau khi replay; muốn chờ tới đó dùng `remote_apply`, hoặc lệnh `WAIT FOR LSN` của bản 19. [W5][W13]

> [!question]- "Huỷ một commit đang treo là rollback?"
> Không. Nó đã commit cục bộ; huỷ chỉ thôi chờ standby. [W11]

> [!question]- "Slot là để standby nhanh hơn?"
> Slot là lời hứa giữ WAL. Nó không tăng tốc gì và có thể làm đầy đĩa primary. [W1]

> [!question]- "`hot_standby_feedback` miễn phí?"
> Truy vấn dài trên standby sẽ giữ tuple chết trên primary. [W4]

> [!question]- "PostgreSQL tự failover?"
> Không. Phát hiện sự cố, quyết định và fencing đều do công cụ bên ngoài. [W2]

> [!question]- "Primary cũ sống lại sẽ tự đuổi theo primary mới?"
> Nếu nó đã ghi gì sau điểm rẽ nhánh thì không; phải `pg_rewind` hoặc dựng lại. [W2][W8]

> [!question]- "Logical replication chép cả schema?"
> Không DDL, không large object; sequence chỉ theo yêu cầu. [W7]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. `synchronous_standby_names = 'ANY 1 (a, b)'`, `synchronous_commit = on`. Một commit vừa trả về. Chắc chắn nó nằm ở đâu?
> Trên đĩa của primary và trên đĩa của **ít nhất một** trong a, b; không biết là máy nào. Khi failover phải chọn standby có LSN lớn hơn.

> [!question]- Câu 2. Cùng cấu hình, ứng dụng ghi vào primary rồi đọc ngay từ standby `a` và không thấy. Vì sao, và sửa thế nào?
> `on` chỉ bảo đảm flush, và có thể `b` mới là máy đã xác nhận. Dùng `remote_apply` (vẫn chỉ bảo đảm trên một trong hai), đọc từ primary cho luồng cần read-your-writes, hoặc trên bản 19 chờ LSN trên standby bằng `WAIT FOR LSN`.

> [!question]- Câu 3. `pg_replication_slots` có một hàng `active = f`, `wal_status = extended`. Cần làm gì?
> Consumer không kết nối và slot đang giữ WAL vượt `max_wal_size`. Tìm consumer; nếu đã bỏ thì xoá slot; và đặt `max_slot_wal_keep_size` để lần sau không đầy đĩa.

> [!question]- Câu 4. Báo cáo trên standby bị huỷ lúc 02:00 hằng đêm. `hot_standby_feedback = on`. Nguyên nhân khả dĩ?
> Xung đột **lock**: một job DDL (`TRUNCATE`, `ALTER`, `REINDEX` không concurrently…) trên primary. Feedback không ngăn loại này. Xem `confl_lock`.

> [!question]- Câu 5. Sau failover, kỹ sư khởi động lại primary cũ với `standby.signal` trỏ tới primary mới và thấy nó "chạy". Rủi ro?
> Nếu nó đã ghi WAL sau điểm rẽ nhánh, nó không theo được timeline mới và vẫn giữ dữ liệu phân kỳ. Phải rewind hoặc dựng lại.

> [!question]- Câu 6. Vì sao `pg_rewind` cần `wal_log_hints` hoặc checksum?
> Nó xác định block đã đổi bằng cách đọc WAL của máy đích. Việc đặt hint bit bình thường không sinh WAL, nên có block đã đổi mà WAL không ghi nhận; hai tuỳ chọn trên buộc lần sửa đầu tiên của page sau checkpoint, kể cả chỉ là hint bit, phải được ghi vào WAL. [R6][R7][W8]

---

## 11. Checklist thực hành

- [ ] Biết chính xác RPO của từng loại dữ liệu và `synchronous_commit` tương ứng.
- [ ] Nếu đồng bộ: có ít nhất hai standby ứng viên, dùng quorum.
- [ ] Code xử lý lỗi/timeout ở `COMMIT` như kết quả không xác định.
- [ ] Mọi slot được giám sát theo lượng WAL giữ; `max_slot_wal_keep_size` được đặt có chủ ý.
- [ ] Có kho WAL archive mà standby và `pg_rewind` dùng được.
- [ ] Standby phục vụ báo cáo tách khỏi standby dùng failover, hoặc đã chấp nhận rõ đánh đổi delay/feedback.
- [ ] Tham số "phải ≥ primary" giống nhau trên mọi node.
- [ ] Có cơ chế fencing đã được thử; đã diễn tập switchover định kỳ.
- [ ] Sau `pg_rewind`/dựng lại: kiểm lại `primary_conninfo`, `primary_slot_name`.
- [ ] Logical replication: mọi bảng có khoá chính; quy trình DDL và đồng bộ sequence được viết ra.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Standby mode, vòng thử nguồn WAL, streaming bất đồng bộ mặc định, slot và rủi ro giữ WAL, cascading, ngữ nghĩa đồng bộ (FIRST/ANY, ai không chờ, giữ khoá khi chờ, hành vi khi primary restart) | W1 |
| Không có phát hiện sự cố tích hợp; STONITH và split-brain; promote; cần dựng lại hoặc `pg_rewind` | W2 |
| Lệnh được phép trên hot standby; các loại xung đột; cách tính thời gian ân hạn; feedback và bloat; tham số phải ≥ primary; không có SERIALIZABLE | W3 |
| Mặc định và cú pháp: `synchronous_standby_names`, `wal_keep_size`, `max_slot_wal_keep_size`, `idle_replication_slot_timeout`, `max_standby_streaming_delay`, `hot_standby_feedback`, `wal_receiver_status_interval`, slot sync | W4 |
| Năm mức `synchronous_commit` và cửa sổ của `off`; `max_wal_size` là giới hạn mềm; `recovery_target_timeline` mặc định `latest` | W5 |
| Cột của `pg_stat_replication`, giá trị `state` và `sync_state` | W6 |
| Giới hạn của logical replication | W7 |
| Thuật toán, điều kiện và cảnh báo của `pg_rewind` | W8 |
| Timeline, file `.history`, tên file WAL; PANIC khi `pg_wal` đầy | W9 |
| Patroni là gì, DCS hỗ trợ, phiên bản 5.0.0 | W10 |
| Patroni: giới hạn mất dữ liệu ở chế độ async, `synchronous_mode`, strict, quorum, khoá `/sync`, cảnh báo về commit bị huỷ khi chờ | W11 |
| Thay đổi bản 18 | W12 |
| Thay đổi bản 19 | W13 |
| Bảng phiên bản | W14 |
| Kết quả lab 0–6, kể cả hai lần `pg_rewind` (một thất bại, một thành công) và lần slot bị vô hiệu ngoài ý muốn | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Slot sync có từ bản 17 | R1 |
| Watchdog của Patroni | R2 |
| Hạ primary khi mất khoá; DCS failsafe mode | R3 |
| `ttl` của khoá leader | R4 |
| Thứ tự bên trong commit đồng bộ | R5 (khớp với quan sát ở lab 2) |
| Vì sao `pg_rewind` cần `wal_log_hints` hoặc checksum | R6, R7 |

### Danh mục nguồn

- **W1** — PostgreSQL docs, *Log-Shipping Standby Servers*: https://www.postgresql.org/docs/current/warm-standby.html
- **W2** — PostgreSQL docs, *Failover*: https://www.postgresql.org/docs/current/warm-standby-failover.html
- **W3** — PostgreSQL docs, *Hot Standby*: https://www.postgresql.org/docs/current/hot-standby.html
- **W4** — PostgreSQL docs, *Replication* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-replication.html
- **W5** — PostgreSQL docs, *Write Ahead Log* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-wal.html
- **W6** — PostgreSQL docs, *The Cumulative Statistics System*: https://www.postgresql.org/docs/current/monitoring-stats.html
- **W7** — PostgreSQL docs, *Logical Replication: Restrictions*: https://www.postgresql.org/docs/current/logical-replication-restrictions.html
- **W8** — PostgreSQL docs, `pg_rewind`: https://www.postgresql.org/docs/current/app-pgrewind.html
- **W9** — PostgreSQL docs, *Continuous Archiving and Point-in-Time Recovery*: https://www.postgresql.org/docs/current/continuous-archiving.html
- **W10** — Patroni docs (latest, 5.0.0): https://patroni.github.io/latest/
- **W11** — Patroni docs, *Replication modes*: https://patroni.github.io/latest/replication_modes.html
- **W12** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **W13** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/release/19.0/
- **W14** — PostgreSQL *Versioning Policy*: https://www.postgresql.org/support/versioning/
- **R1** — `release-17.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_17_0/doc/src/sgml/release-17.sgml
- **R2** — Patroni, `watchdog.rst`: https://raw.githubusercontent.com/patroni/patroni/51df722a26c8f0666edfe883a09e0b0cc720cbd4/docs/watchdog.rst
- **R3** — Patroni, `dcs_failsafe_mode.rst`: https://raw.githubusercontent.com/patroni/patroni/51df722a26c8f0666edfe883a09e0b0cc720cbd4/docs/dcs_failsafe_mode.rst
- **R4** — Patroni, `dynamic_configuration.rst`: https://raw.githubusercontent.com/patroni/patroni/51df722a26c8f0666edfe883a09e0b0cc720cbd4/docs/dynamic_configuration.rst
- **R5** — `xact.c`, hàm `RecordTransactionCommit` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/access/transam/xact.c
- **R6** — `pg_rewind.c` (19.0), hàm `sanityChecks`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/bin/pg_rewind/pg_rewind.c
- **R7** — `config.sgml` (19.0), `wal_log_hints`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/config.sgml

> Lưu ý trung thực: (1) Lab chạy trên 16.16; các tính năng của 18 và 19 (`idle_replication_slot_timeout`, `WAIT`, `REFRESH SEQUENCES`, thống kê xung đột logical) chỉ lấy từ tài liệu, tôi chưa chạy. (2) Mọi instance nằm trên một máy nên số TPS của các mức `synchronous_commit` không phản ánh độ trễ mạng; thứ tự `remote_write` < `on` trong lab là nhiễu đo, không phải quy luật. (3) "Mạng đứt" ở lab 5 được mô phỏng bằng `SIGSTOP` lên walsender. (4) Trang hot standby hiện hành liệt kê sáu tình huống xung đột; bảng ở mục 3 gom lại theo các cột của `pg_stat_database_conflicts` mà tôi quan sát được trên bản 16, và tôi chưa tái hiện loại buffer pin. (5) Phần Patroni chỉ dựa trên tài liệu trong repo Patroni; tôi không cài và không chạy Patroni, nên watchdog và failsafe chưa được kiểm bằng lab. (6) Trang giám sát bị cắt khi đọc nên danh sách đầy đủ cột của `pg_stat_database_conflicts` và các giá trị `wal_status` lấy từ kết quả lab và kiến thức nền.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho|REL-PG-20 PostgreSQL: kiến trúc process và bộ nhớ]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|REL-PG-22 PostgreSQL: declarative partitioning]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18 Mô hình lỗi và kiểm chứng]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
