---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, mysql, innodb, relational, replication, binlog, gtid, semi-sync, group-replication, paxos, high-availability, innodb-cluster, learning]
aliases: [MySQL replication, GTID, semi-synchronous replication, Group Replication, InnoDB Cluster, replication lag, parallel applier, errant transaction]
---

# REL-MY-04 — Replication và HA: binlog, GTID, semi-sync, Group Replication

> **Bài này dành cho ai?** Bạn biết streaming replication của PostgreSQL (gửi WAL vật lý, `synchronous_commit`, replication slot) và cần hiểu replication của MySQL, vốn dựa trên một log **logic** tách khỏi storage engine: client nhận `OK` ở thời điểm nào, replica chậm vì đâu, và trong những kịch bản nào dữ liệu mất hoặc lệch mà không ai báo lỗi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational (xem [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Cần đọc trước [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] (binlog, two-phase commit, group commit); phần xung đột dùng lại khái niệm từ [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Source trả `OK` rồi chết. Với async, semi-sync và Group Replication, transaction đó còn ở đâu?
> 2. GTID giải quyết bài toán gì mà cặp (tên file binlog, vị trí) không giải quyết được?
> 3. Vì sao replica một luồng chậm hơn source dù phần cứng như nhau, và "parallel applier" song song hoá được cái gì?
> 4. Semi-sync có phải đồng bộ không? Điều gì xảy ra khi replica không trả lời?
> 5. Trong Group Replication, hai thành viên cùng sửa một hàng. Ai thắng, bên thua thấy gì?
> 6. Nhóm 3 thành viên mất 2. Thành viên còn lại có nhận ghi không?

> [!summary] TL;DR (8 dòng)
> 1. Replication của MySQL gửi **binlog** (log logic ở tầng server), không gửi redo. Replica kéo binlog về **relay log** rồi áp lại.
> 2. Định dạng **ROW** (mặc định) ghi hàng trước/sau thay đổi; **STATEMENT** ghi câu SQL và sai với hàm không tất định. `binlog_format` đã bị đánh dấu deprecated; chỉ nên dùng ROW.
> 3. **GTID** = `source_uuid:số_thứ_tự` gắn với mỗi transaction, đi theo nó qua mọi server. Mỗi GTID chỉ được áp một lần trên một server; replica tự tìm điểm bắt đầu bằng phép trừ tập hợp.
> 4. **Async** (mặc định): source không chờ ai. Transaction đã `OK` có thể chưa rời source.
> 5. **Semi-sync**: chờ ít nhất một replica xác nhận **đã ghi relay log** (chưa áp). Hết timeout thì **tự lùi về async**.
> 6. **Lag** đến từ: transaction lớn, áp tuần tự trong khi source ghi song song, và phụ thuộc giữa các transaction. Applier đa luồng dùng **writeset** để biết transaction nào độc lập.
> 7. **Group Replication**: mỗi transaction ghi phải được nhóm đồng thuận thứ tự (Paxos, cần đa số) và qua **certification**; xung đột thì "ai được xếp trước thắng". Mất đa số thì nhóm **đứng**.
> 8. Không cơ chế nào ở trên làm replica **áp** transaction trước khi trả `OK`: đọc từ replica vẫn có thể thấy dữ liệu cũ.

---

## 0. Ẩn dụ: sổ gửi chi nhánh

Trụ sở ghi mọi giao dịch đã chốt vào một cuốn **sổ gửi chi nhánh**, theo ngôn ngữ nghiệp vụ. Mỗi chi nhánh có một người **chạy sổ** tới chép về, và một nhóm **kế toán** nhập lại vào sổ của chi nhánh.

| Ở ngân hàng | Trong MySQL |
|---|---|
| Sổ gửi chi nhánh | Binlog |
| Số chứng từ duy nhất toàn hệ thống, in trên từng giao dịch | GTID |
| Người chạy sổ | Receiver (I/O) thread |
| Bản chép tay nằm ở chi nhánh, chưa nhập | Relay log |
| Kế toán nhập lại | Applier (SQL) thread, worker |
| Trụ sở trả biên nhận cho khách ngay khi vào sổ của mình | Async |
| Trụ sở chờ một chi nhánh báo "đã chép xong" rồi mới trả biên nhận; chờ quá 10 giây thì thôi | Semi-sync |
| Mọi chi nhánh họp, biểu quyết thứ tự từng giao dịch; không đủ quá bán thì không giao dịch nào được chốt | Group Replication |

Chi tiết quan trọng: "đã chép xong" không phải "đã nhập xong". Khách hỏi số dư ở chi nhánh ngay sau khi nhận biên nhận vẫn có thể thấy số cũ.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Dòng LTS hiện hành: **9.7** (9.7.4) và **8.4** (8.4.13); Innovation mới nhất: **26.10**. [M1][M3] Bản 9.7 đưa một số tính năng trước đây chỉ có ở Enterprise sang Community, trong đó có thống kê applier và thống kê flow control của Group Replication. [M2]
> - Từ **8.4**, cú pháp cũ bị gỡ hẳn: `CHANGE MASTER TO`, `START SLAVE`, `SHOW SLAVE STATUS`, `SHOW MASTER STATUS`… báo lỗi cú pháp; dùng `CHANGE REPLICATION SOURCE TO`, `START REPLICA`, `SHOW REPLICA STATUS`, `SHOW BINARY LOG STATUS`. [M4]
> - Từ 8.4, `binlog_transaction_dependency_tracking` bị gỡ: source **luôn** dùng writeset để ghi thông tin phụ thuộc. Mặc định của Group Replication đổi: `group_replication_consistency` từ `EVENTUAL` sang `BEFORE_ON_PRIMARY_FAILOVER`, `group_replication_exit_state_action` từ `READ_ONLY` sang `OFFLINE_MODE`. [M4]
> - Lab chạy trên **8.0.46** (Ubuntu 24.04): hai instance cho replication thường, ba instance cho Group Replication, tất cả trên một máy. Mặc định quan sát được trong lab là của 8.0.

---

## 2. Đường đi của một transaction

![[Database-Mastery/assets/dbm-rel-my-04-replication-pipeline.svg]]

Ba luồng chính [P4]:

1. **Binlog dump thread** trên source: mỗi replica kết nối tới có một luồng, đọc binlog và gửi đi.
2. **Receiver (I/O) thread** trên replica: kết nối tới source, nhận event, ghi vào **relay log**.
3. **Applier (SQL) thread** trên replica: đọc relay log và thực thi. Khi `replica_parallel_workers` ≥ 1, có một **coordinator** đọc relay log tuần tự và phân việc cho N **worker**.

Nhận và áp tách rời nhau qua relay log: replica có thể đã **nhận** hết mà chưa **áp** xong. Hai tập GTID trong `SHOW REPLICA STATUS` phản ánh đúng hai mốc đó: `Retrieved_Gtid_Set` (đã nhận) và `Executed_Gtid_Set` (đã áp). [P9]

So với PostgreSQL: streaming replication gửi WAL vật lý, replica áp ở mức block nên replica là bản sao từng byte và phải cùng phiên bản chính; logical replication mới tương đương về bản chất với binlog ROW. ◇ MySQL chỉ có một kiểu: logic. Hệ quả: replica MySQL là một server **độc lập**, tự có redo, undo, binlog riêng, và có thể nhận lệnh ghi nếu bạn không khoá nó lại.

---

## 3. Định dạng binlog

| | STATEMENT | ROW (mặc định) | MIXED |
|---|---|---|---|
| Ghi gì | Câu SQL | Ảnh hàng trước và sau thay đổi | Thường là câu SQL; tự chuyển sang ROW khi câu lệnh không an toàn ◇ |
| Kích thước log | Nhỏ; một `UPDATE` triệu hàng là một dòng | Lớn; mỗi hàng bị sửa một bản ghi | Ở giữa |
| Tính đúng | Sai với hàm không tất định | An toàn nhất | |
| Khoá trên source | `INSERT … SELECT` và `UPDATE` quét bảng cần nhiều khoá hàng hơn | Ít khoá hơn | |

(Theo [P3].)

Các hàm tài liệu liệt kê là không nhân bản đúng được ở STATEMENT gồm `UUID()`, `UUID_SHORT()`, `RAND()`, `SYSDATE()`, `USER()`, `LOAD_FILE()`, `FOUND_ROWS()`, `SLEEP()`, `VERSION()`, cùng `UPDATE`/`DELETE` có `LIMIT` mà không `ORDER BY`. `NOW()` thì **được** nhân bản đúng. [P3]

`binlog_format` đã bị đánh dấu deprecated; tài liệu nói chỉ nên dùng ROW cho mọi hệ thống mới. [R7] `binlog_row_image=minimal` giảm đáng kể kích thước log ROW. [P3]

Một nhược điểm của ROW: trên replica bạn không thấy câu SQL gốc; phải dùng `mysqlbinlog --base64-output=DECODE-ROWS --verbose` hoặc bật `binlog_rows_query_log_events`. [P3]

---

## 4. GTID

### 4.1 Định danh toàn cục

Một GTID có dạng `source_id:transaction_id`, trong đó `source_id` thường là `server_uuid` của server nơi transaction commit lần đầu, và `transaction_id` tăng dần từ 1, không có lỗ. Từ 8.4 có thêm dạng gắn nhãn `source_id:tag:transaction_id`. [P2] GTID đi theo transaction qua mọi tầng replica.

Tập GTID viết gọn theo khoảng: `uuid:1-5:11:47-49`. Hai biến quan trọng: `gtid_executed` (mọi GTID đã áp trên server này) và `gtid_purged` (đã áp nhưng binlog chứa chúng không còn). [P2]

### 4.2 Hai bảo đảm

1. **Áp tối đa một lần.** Khi một transaction có GTID nào đó đã commit trên một server, mọi lần thử áp transaction cùng GTID sau đó bị **bỏ qua, không báo lỗi**. [P2]
2. **Tự định vị.** Với `SOURCE_AUTO_POSITION=1`, replica gửi tập GTID nó đã có; source gửi phần còn thiếu. Không cần biết tên file và vị trí binlog, nên đổi source khi failover chỉ là một lệnh `CHANGE REPLICATION SOURCE TO`. ◇ (Trang khái niệm GTID tôi mở không mô tả auto-position; đây là hành vi tôi dùng trong lab.)

GTID được lưu bền trong bảng `mysql.gtid_executed`, nhờ đó replica dùng được GTID kể cả khi tắt binlog. [P2]

### 4.3 GTID như một phép toán tập hợp

```sql
SELECT GTID_SUBTRACT('<gtid_executed của A>', '<gtid_executed của B>');  -- A có mà B không có
SELECT GTID_SUBSET('<tập 1>', '<tập 2>');                                -- tập 1 ⊆ tập 2 ?
```

Hai câu này trả lời hai câu hỏi vận hành quan trọng nhất: "replica còn thiếu gì" và "replica có gì mà source **không** có" (errant transaction, mục 8.4).

---

## 5. Ba mức bảo đảm

![[Database-Mastery/assets/dbm-rel-my-04-async-semisync-group.svg]]

### 5.1 Async

Mặc định. Source ghi binlog, commit, trả `OK`; nó không biết replica có nhận và xử lý transaction hay chưa, và khi nào. [P1]

### 5.2 Semi-sync

Cài bằng plugin (`semisync_source.so` trên source, `semisync_replica.so` trên replica). Luồng commit trên source **chờ** cho tới khi ít nhất một replica semi-sync xác nhận đã nhận đủ event của transaction, hoặc tới khi hết thời gian chờ. Replica chỉ xác nhận sau khi event đã được **ghi vào relay log và flush xuống đĩa**; không cần đã áp. [P1]

Các nút vặn [P10]:

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` | Chờ ACK **sau khi sync binlog, trước khi commit trong engine** |
| `rpl_semi_sync_source_timeout` | 10000 ms | Chờ quá thì lùi về async |
| `rpl_semi_sync_source_wait_for_replica_count` | 1 | Số ACK cần có |

Khác biệt giữa hai wait point [P10]:

- **`AFTER_SYNC`**: binlog đã sync → chờ ACK → commit trong engine → trả `OK`. Mọi client thấy transaction **cùng lúc**, sau khi replica đã có nó. Nếu source chết, mọi transaction đã commit trên source đều đã nằm trong relay log của replica: failover không mất dữ liệu.
- **`AFTER_COMMIT`**: binlog sync → commit trong engine → chờ ACK → trả `OK`. Client đã commit thì chờ, nhưng các phiên **khác** có thể thấy dữ liệu trước khi replica nhận được nó.

Hai điều phải nhớ:

1. Hết timeout mà không có ACK, source **tự chuyển về async**; khi có replica semi-sync bắt kịp thì tự quay lại. [P1]
2. Sau failover, source cũ **không được dùng lại**: nó có thể chứa transaction chưa được replica nào xác nhận. Tài liệu nói phải loại bỏ nó. [P1][P10]

### 5.3 Group Replication

![[Database-Mastery/assets/dbm-rel-my-04-group-replication-certification.svg]]

Mỗi transaction đọc-ghi chỉ commit sau khi được **nhóm** chấp thuận; commit không còn là quyết định đơn phương của server khởi tạo. [P5] Các bước:

1. Transaction **thực thi cục bộ** trên thành viên nhận nó, dùng khoá cục bộ như thường.
2. Tới `COMMIT`, thành viên đó phát đi một cách nguyên tử **giá trị ghi** (các hàng bị đổi) và **write set** (định danh duy nhất của các hàng đó). [P5]
3. Tầng truyền thông nhóm bảo đảm: hoặc mọi thành viên nhận được, hoặc không ai nhận; và mọi thành viên nhận theo **cùng một thứ tự toàn cục**. [P5] Tầng này dựa trên một biến thể Paxos; mọi quyết định cần **đa số** thành viên. [P8]
4. **Certification**: mỗi thành viên so write set của transaction với các transaction đồng thời đã được xếp trước nó. Hai transaction đồng thời chạy ở hai thành viên khác nhau cùng sửa một hàng là xung đột. Transaction được xếp trước commit ở mọi nơi; transaction xếp sau bị rollback ở nơi khởi tạo và bị bỏ ở các nơi khác. Tài liệu gọi đây là quy tắc "first commit wins" phân tán. [P5]
5. Transaction chỉ đọc không cần phối hợp, commit ngay. [P5]

Hai chế độ: **single-primary** (một thành viên nhận ghi, các thành viên khác `super_read_only`; mặc định) và **multi-primary**. Tài liệu tự khuyên: hai transaction hay xung đột thì nên chạy trên cùng một server, để chúng xếp hàng qua khoá cục bộ thay vì bị rollback do certification. [P5]

**Flow control.** Nhóm chỉ chờ đa số *nhận* và *đồng ý thứ tự*, không chờ ai *áp*. Thành viên yếu sẽ tụt lại, đọc ở đó thấy dữ liệu rất cũ. Flow control theo dõi hai hàng đợi (certification và applier) trên mọi thành viên; khi một hàng đợi vượt ngưỡng, nó bóp tốc độ ghi của các thành viên đang ghi. [P6] Trong lab (8.0.46): `group_replication_flow_control_mode = QUOTA`, hai ngưỡng đều 25000.

**Mức nhất quán** (`group_replication_consistency`) [P7]:

| Mức | Bảo đảm |
|---|---|
| `EVENTUAL` | Không chờ gì. Đọc có thể cũ; ngay sau failover, primary mới nhận truy vấn khi chưa áp hết tồn đọng |
| `BEFORE_ON_PRIMARY_FAILOVER` (mặc định từ 8.4 [M4]) | Primary mới giữ mọi transaction cho tới khi áp hết tồn đọng của primary cũ |
| `BEFORE` | Transaction chờ mọi transaction trước nó được áp xong trên thành viên này rồi mới chạy: đọc được bản mới nhất |
| `AFTER` | Transaction ghi chờ tới khi thay đổi của nó được áp trên **mọi** thành viên khác |
| `BEFORE_AND_AFTER` | Cả hai |

Tài liệu nói rõ chọn các mức từ `BEFORE_ON_PRIMARY_FAILOVER` trở lên là ưu tiên nhất quán hơn sẵn sàng. [P7] Bản thân Group Replication được mô tả là hệ **nhất quán cuối cùng**: khi lưu lượng ngừng, mọi thành viên có cùng dữ liệu; trong lúc chạy, transaction có thể hiện ra ở thành viên này trước thành viên kia. [P5]

**InnoDB Cluster** là gói vận hành quanh Group Replication: MySQL Shell (AdminAPI) để dựng và quản trị, MySQL Router để định tuyến client tới đúng thành viên, MySQL Clone để cấp phát thành viên mới; tối thiểu ba instance, thường chạy single-primary. [P11]

---

## 6. Applier đa luồng

Applier một luồng là nút cổ chai cố hữu: source thực thi song song và gom `fsync` qua group commit (REL-MY-02), còn replica áp tuần tự, mỗi transaction tự trả một lần commit.

Để áp song song mà không sai, replica cần biết transaction nào **độc lập**. Source ghi vào binlog hai số cho mỗi transaction (`last_committed`, `sequence_number`); transaction B chạy song song được với A nếu `last_committed` của B nhỏ hơn `sequence_number` của A. ◇ Có hai cách tính:

- **Theo thứ tự commit** (mặc định ở 8.0): các transaction cùng một nhóm group commit trên source được coi là độc lập. Source càng ít song song, replica càng ít song song.
- **Theo writeset**: hai transaction độc lập nếu tập hàng chúng ghi (băm theo khoá chính và khoá unique) không giao nhau, bất kể chúng commit lúc nào. Từ 8.4 đây là cách **duy nhất**, và nó yêu cầu binlog ROW. [M4]

`replica_preserve_commit_order` (bật trong lab) buộc các worker **commit** theo đúng thứ tự của relay log, nên replica không bao giờ hiện ra một trạng thái mà source chưa từng có. ◇

Trong lab (8.0.46): `replica_parallel_workers = 4`, `replica_parallel_type = LOGICAL_CLOCK`, `replica_preserve_commit_order = ON`, `binlog_transaction_dependency_tracking = COMMIT_ORDER`.

---

## 7. Đo lag

`Seconds_Behind_Source` = đồng hồ hiện tại của replica trừ timestamp gốc của event **đang được áp**; bằng 0 khi không có event nào đang áp. [P9] Ba cạm bẫy tài liệu nêu [P9]:

- Receiver chậm (mạng chậm) nhưng applier đã áp hết phần đã nhận → giá trị là **0** dù replica đang trễ so với source. Cột này chỉ có ý nghĩa trên mạng nhanh.
- Là `NULL` khi applier không chạy, hoặc applier đã áp hết relay log và receiver không chạy.
- Với applier đa luồng, giá trị dựa trên `Exec_Source_Log_Pos`, một mốc thấp, nên có thể không phản ánh transaction mới commit nhất.

Thước đo đáng tin hơn là hiệu của hai tập GTID (mục 4.3), hoặc một bảng heartbeat do ứng dụng tự ghi trên source và đọc trên replica. ◇

---

## 8. Những vấn đề hóc búa

### 8.1 Async: `OK` không có nghĩa là transaction đã rời máy

**Hiện tượng.** Source chết, replica được đưa lên thay. Vài giao dịch cuối mà ứng dụng đã nhận `OK` biến mất.

**Cơ chế.** Async trả `OK` ngay sau commit cục bộ. Việc gửi cho replica xảy ra sau, do dump thread làm, không ai chờ.

**Đo** (đã chạy). Dừng receiver của replica, chèn 5 hàng trên source (cả 5 trả `OK` tức thì):

```
source  gtid_executed: b313aa4c-…:1-9
replica gtid_executed: b313aa4c-…:1-4
GTID_SUBTRACT(source, replica) = b313aa4c-…:5-9        -- 5 transaction chỉ tồn tại trên source
số hàng: source 5, replica 0
```

Nếu source mất hẳn lúc này, 5 transaction đó mất. Nếu source cũ sống lại sau khi replica đã lên thay, nó mang 5 transaction mà "source mới" không có: hai bên rẽ nhánh.

**Giới hạn còn lại.** Không có cách nào trong async để biết trước. `sync_binlog=1` bảo đảm binlog của source bền trên đĩa của **nó**, không liên quan tới replica.

**Xử lý.** Dữ liệu không được phép mất: semi-sync `AFTER_SYNC` với timeout rất lớn, hoặc Group Replication. Còn dùng async thì quy trình failover phải có bước: so GTID, quyết định giữ hay bỏ phần chênh, và **không** nối source cũ trở lại trước khi dựng lại nó.

### 8.2 Semi-sync không phải sync

**Hiện tượng.** Hệ thống "đã bật semi-sync" vẫn mất dữ liệu khi failover; hoặc mọi lệnh ghi treo đúng 10 giây rồi lại chạy.

**Cơ chế.** Ba khe hở: (a) hết timeout, source lùi về async **không báo lỗi cho client**; (b) ACK nghĩa là "đã ghi relay log", không phải "đã áp": replica lên thay phải áp hết relay log trước khi phục vụ, nếu không sẽ trả dữ liệu cũ; (c) với `AFTER_COMMIT`, các phiên khác trên source đã thấy dữ liệu trước khi có ACK. [P1][P10]

**Đo** (đã chạy, `rpl_semi_sync_source_timeout` hạ xuống 3000 ms):

| Bước | Quan sát |
|---|---|
| Replica hoạt động, 500 commit | `Rpl_semi_sync_source_status = ON`, `yes_tx = 500`, `no_tx = 0` |
| Dừng receiver, commit một transaction | Lệnh treo **3,01 s** rồi trả `OK`; `status = OFF`, `no_tx = 1` |
| Commit tiếp | 0,001 s: đã là async |
| Bật lại receiver | `status = ON` tự động |
| Dừng receiver lần nữa; một phiên đang chờ ACK, phiên khác `SELECT` | Phiên khác **chưa thấy** hàng mới (208 hàng); hết 3 s mới thấy (209). Đúng hành vi `AFTER_SYNC` |

Tôi cũng đo 500 commit có và không có semi-sync (0,56 s và 1,00 s), nhưng lần đo async chạy trong lúc replica cùng máy đang bận áp, nên **không** rút kết luận gì về chi phí của semi-sync từ hai con số đó.

**Xử lý.** Theo dõi `Rpl_semi_sync_source_status` và `Rpl_semi_sync_source_no_tx`: `no_tx` tăng nghĩa là đã có transaction commit mà không có ACK. Muốn "thà đứng còn hơn mất" thì đặt timeout thật lớn và chấp nhận ghi sẽ treo khi không còn replica. Có ít nhất hai replica semi-sync để mất một cái không làm source treo. Sau failover, dựng lại source cũ từ bản sao của source mới.

### 8.3 Lag: ba nguyên nhân có cơ chế khác nhau

**Hiện tượng.** Replica trễ vài giây tới vài giờ; có lúc `Seconds_Behind_Source` nhảy vọt rồi về 0.

**Cơ chế và số đo** (đã chạy, hai instance cùng máy):

*(a) Transaction lớn.* Binlog chỉ có sau khi source **commit**, nên replica bắt đầu áp một transaction dài T giây muộn đúng T giây, rồi mất thêm thời gian áp. `INSERT … SELECT` 200 000 hàng: source chạy 3,66 s; replica xong sau commit của source thêm 3,66 s. `UPDATE` 200 000 hàng: 6,49 s và 5,67 s. Ngay khi replica bắt đầu áp, `Seconds_Behind_Source` đã là 4 rồi tăng tiếp: nó đếm từ lúc câu lệnh **bắt đầu** trên source.

*(b) Áp tuần tự.* 16 client, tổng 24 000 commit một hàng: source xong trong 6,75 s. Replica với **1 worker** mất 15,98 s để áp cùng lượng đó. Source hưởng group commit (một `fsync` cho nhiều transaction); một worker đơn thì không.

*(c) Phụ thuộc.* Cùng tải 16 client, **4 worker**: 10,81 s khi source ghi phụ thuộc theo thứ tự commit; 8,53 s khi theo writeset. Rõ hơn với tải **tuần tự** từ một client (6000 commit, source mất 3,6 s): theo thứ tự commit thì không có gì để song song; theo writeset, 1 worker mất 4,99 s còn 4 worker mất **1,96 s**, nhanh hơn cả source, vì các lệnh chèn chạm các hàng khác nhau.

**Giới hạn còn lại.** Writeset không giúp được khi tải dồn vào ít hàng nóng, khi có khoá ngoại nối các transaction, hay khi là DDL. ◇ Một transaction khổng lồ thì không song song hoá được.

**Xử lý.** Chia nhỏ thao tác hàng loạt; bật đủ worker; trên 8.0 đặt `binlog_transaction_dependency_tracking=WRITESET` (8.4 trở đi là mặc nhiên [M4]); mọi bảng có khoá chính, vì writeset và việc tìm hàng khi áp event ROW đều dựa vào đó ◇; đo lag bằng GTID hoặc heartbeat thay vì chỉ `Seconds_Behind_Source`.

### 8.4 Lệch dữ liệu: errant transaction và ghi nhầm lên replica

**Hiện tượng.** Replication dừng với lỗi 1032 (không tìm thấy hàng) hoặc 1062 (trùng khoá). Tệ hơn: không dừng, nhưng dữ liệu hai bên khác nhau.

**Cơ chế.** Replica là một server đầy đủ; mặc định nó **không** read-only. Một lệnh ghi chạy thẳng trên replica tạo transaction mang GTID với UUID của chính replica: một *errant transaction*. Hậu quả: (a) dữ liệu lệch; event ROW tới sau không tìm thấy hàng nó mong đợi thì applier dừng; (b) nếu replica này được đưa lên làm source, errant transaction sẽ được gửi cho mọi server khác, hoặc nếu binlog chứa nó đã bị xoá thì các replica không nối được.

**Đo** (đã chạy). `@@read_only` và `@@super_read_only` trên replica đều là 0. Xoá một hàng trực tiếp trên replica:

```
replica gtid_executed: b313aa4c-…:1-112014, ea60dc54-…:1      -- UUID thứ hai là của chính replica
GTID_SUBTRACT(replica, source) = ea60dc54-…:1                  -- errant
```

Sau đó `UPDATE` đúng hàng ấy trên source: `Replica_SQL_Running = No`, `Last_SQL_Errno = 1032`; `performance_schema.replication_applier_status_by_worker` ghi worker 1 thất bại khi thực thi `Update_rows` trên `lab.ev`. Ở định dạng ROW, lệch được phát hiện **khi có event chạm vào hàng lệch**; hàng lệch không ai đụng tới thì nằm im.

**Xử lý.** Đặt `super_read_only=ON` trên mọi replica. Trước mọi lần chuyển vai, chạy `GTID_SUBTRACT(replica, source)`; kết quả khác rỗng thì dừng lại. Định kỳ so checksum bảng giữa source và replica ◇.

### 8.5 STATEMENT và hàm không tất định

**Hiện tượng.** Replication không báo lỗi gì, nhưng một cột chứa giá trị khác nhau giữa source và replica.

**Cơ chế.** Ở STATEMENT, replica **chạy lại câu SQL**. Hàm phụ thuộc vào server cho kết quả khác.

**Đo** (đã chạy). `SET SESSION binlog_format = STATEMENT; INSERT INTO tok(t, r) VALUES (UUID(), RAND());`

- Client nhận cảnh báo 1592: câu lệnh không an toàn ở định dạng statement.
- Cột `t`: source `5becaa0b-…-97df-…`, replica `5bed74f2-…-a2e9-…`. **Khác nhau**, không có lỗi nào.
- Cột `r`: giống nhau (0,046899) ở cả hai. Nguyên nhân: với câu lệnh gọi `RAND()`, source chuyển hai giá trị seed cho replica; replica đặt biến phiên `rand_seed1`, `rand_seed2` theo đó nên `RAND()` sinh ra cùng giá trị [P12]. Trang P3 thì vẫn liệt kê `RAND()` trong nhóm không nhân bản đúng ở STATEMENT và không nêu ngoại lệ này; hai trang không khớp nhau. Bài chỉ khẳng định điều đã đo (một câu `INSERT … VALUES (RAND())` đơn) và không khuyên dựa vào STATEMENT cho `RAND()`.
- Cùng câu lệnh ở ROW: cả hai cột giống hệt.

**Xử lý.** Dùng ROW. Nếu thừa hưởng hệ thống STATEMENT/MIXED, tìm cảnh báo 1592 trong log trước khi tin dữ liệu replica.

### 8.6 Group Replication: xung đột chỉ lộ ra lúc `COMMIT`

**Hiện tượng.** Ở multi-primary, hai `UPDATE` lên cùng hàng ở hai thành viên đều chạy xong tức thì; tới `COMMIT`, một bên nhận lỗi.

**Cơ chế.** Khoá hàng là **cục bộ** từng thành viên; không có khoá xuyên thành viên. Xung đột được phát hiện sau, bằng certification, theo thứ tự toàn cục. Đây là điều khiển đồng thời lạc quan: rẻ khi ít xung đột, đắt khi nhiều (mỗi lần thua là mất toàn bộ công của transaction).

**Đo** (đã chạy, 3 thành viên, multi-primary, 30 lần: hai phiên ở hai thành viên cùng `UPDATE` hàng `id = 2` rồi cùng `COMMIT`):

| Kết quả | Số lần |
|---|---|
| Đúng một bên commit, bên kia lỗi **3101** ("Plugin instructed the server to rollback the current transaction") | 25 |
| Đúng một bên commit, bên kia lỗi **1180** ("Lock deadlock; Retry transaction" lúc COMMIT) | 5 |
| Cả hai commit | 0 |

`count_conflicts_detected` trong `replication_group_member_stats` tăng đúng 25. Năm ca 1180 là khi transaction từ xa được áp **trước khi** transaction cục bộ kịp phát đi: applier giành khoá hàng của transaction cục bộ; đây là diễn giải của tôi từ thứ tự sự kiện, tôi không mở nguồn mô tả đường đi này. ◇ Giá trị cuối giống nhau trên cả ba thành viên.

**Xử lý.** Single-primary cho hầu hết hệ thống. Nếu multi-primary: phân vùng ghi theo thành viên để các transaction hay đụng nhau chạy cùng chỗ [P5], và ứng dụng phải thử lại khi `COMMIT` lỗi.

### 8.7 Group Replication: mất đa số thì đứng

**Hiện tượng.** Hai trong ba thành viên chết. Thành viên còn lại vẫn chạy, vẫn đọc được, nhưng mọi lệnh ghi treo vô thời hạn.

**Cơ chế.** Mọi quyết định cần đa số. Thành viên còn sống không phân biệt được "hai máy kia chết" với "tôi bị cô lập khỏi hai máy đang sống": nếu nó tự nhận ghi và trường hợp sau mới đúng, sẽ có hai nhóm cùng nhận ghi (split brain). Nên nó đứng, và không tự cấu hình lại. [P8] Rời nhóm **chủ động** thì khác: thành viên báo trước, nhóm tính lại đa số, nên rút dần từ 5 xuống 2 vẫn giữ được quorum. [P8]

**Đo** (đã chạy):

1. `kill -9` primary của nhóm 3: sau 5,3 s các thành viên còn lại đánh dấu nó `UNREACHABLE`; sau **21,2 s** nó bị loại khỏi nhóm và một secondary lên `PRIMARY`; lệnh ghi lên primary mới chạy ngay (0,012 s). Nhóm còn 2.
2. `kill -9` thêm một thành viên: thành viên cuối thấy bạn nó `UNREACHABLE` và **không** loại được (1 trên 2 không phải đa số). `SELECT` vẫn trả kết quả. `UPDATE` treo; sau 15 giây vẫn ở trạng thái `waiting for handler commit`.

Con số 21 giây đến từ cấu hình mặc định của 8.0.46 (`group_replication_member_expel_timeout = 5` trong lab) cộng các khoảng phát hiện lỗi; tôi không tách từng thành phần.

**Xử lý.** Tính số thành viên theo số lỗi đồng thời muốn chịu: 3 chịu 1, 5 chịu 2. Trải thành viên qua các vùng lỗi độc lập sao cho mất một vùng không mất đa số. Lối thoát khi đã mất đa số là `group_replication_force_members`; tài liệu cảnh báo phải chắc chắn các thành viên bị loại đã **tắt hẳn**, nếu không chính lệnh này tạo split brain. [P8] Đặt `group_replication_unreachable_majority_timeout` để thành viên thiểu số tự rời nhóm thay vì giữ client treo vô hạn (trong lab mặc định là 0, tức chờ mãi).

---

## 9. Lab tự chạy

> [!info] Đã chạy thật
> Mục 8.1–8.5: hai instance MySQL **8.0.46** trên một máy (replica tạo bằng cách sao thư mục dữ liệu rồi xoá `auto.cnf`), `gtid_mode=ON`, `SOURCE_AUTO_POSITION=1`. Mục 8.6–8.7: ba instance mới, plugin `group_replication.so`, giao tiếp nhóm qua cổng cục bộ. Ngày 2026-12-23. Mọi thời gian đo trên một máy dùng chung CPU và đĩa nên chỉ có ý nghĩa **tương đối**; không có độ trễ mạng. Tôi **không** thử InnoDB Cluster (MySQL Shell, Router) và không thử phân vùng mạng thật (chỉ giết tiến trình).

Dựng replica GTID (cú pháp 8.0.23 trở lên):

```sql
-- cả hai server: gtid_mode=ON, enforce_gtid_consistency=ON, server_id khác nhau
-- source
CREATE USER repl@'%' IDENTIFIED BY '…'; GRANT REPLICATION SLAVE ON *.* TO repl@'%';
-- replica
CHANGE REPLICATION SOURCE TO SOURCE_HOST='…', SOURCE_PORT=3306, SOURCE_USER='repl',
  SOURCE_PASSWORD='…', SOURCE_AUTO_POSITION=1, GET_SOURCE_PUBLIC_KEY=1;
START REPLICA;
SHOW REPLICA STATUS\G
```

So hai server:

```sql
SELECT @@GLOBAL.gtid_executed;                                   -- chạy trên từng server
SELECT GTID_SUBTRACT('<của source>', '<của replica>') AS thieu_tren_replica,
       GTID_SUBTRACT('<của replica>', '<của source>') AS errant;
```

Semi-sync:

```sql
INSTALL PLUGIN rpl_semi_sync_source  SONAME 'semisync_source.so';    -- trên source
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';   -- trên replica
SET GLOBAL rpl_semi_sync_source_enabled = 1;  SET GLOBAL rpl_semi_sync_source_timeout = 3000;
SET GLOBAL rpl_semi_sync_replica_enabled = 1; STOP REPLICA IO_THREAD; START REPLICA IO_THREAD;
SHOW GLOBAL STATUS LIKE 'Rpl_semi_sync_source%';
-- STOP REPLICA IO_THREAD trên replica rồi commit trên source: lệnh treo đúng timeout
```

Group Replication (rút gọn; mỗi thành viên cần `plugin_load_add=group_replication.so`, `loose-group_replication_group_name=<uuid>`, `loose-group_replication_local_address`, `loose-group_replication_group_seeds`):

```sql
SET GLOBAL group_replication_bootstrap_group = ON;  START GROUP_REPLICATION;   -- chỉ thành viên đầu
SET GLOBAL group_replication_bootstrap_group = OFF;
START GROUP_REPLICATION;                                                       -- các thành viên sau
SELECT member_port, member_state, member_role FROM performance_schema.replication_group_members;
SELECT group_replication_switch_to_multi_primary_mode();                       -- để thử xung đột
```

Một bẫy tôi gặp: đặt biến `group_replication_*` không có tiền tố `loose-` trong file cấu hình làm `mysqld --initialize` thất bại với "unknown variable", vì lúc khởi tạo plugin chưa được nạp.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Replica là bản sao chỉ đọc của source?"
> Mặc định replica **nhận ghi bình thường**. Phải tự đặt `super_read_only`. (Lab: `@@read_only = 0` trên replica mới dựng.)

> [!question]- "Semi-sync bảo đảm replica có dữ liệu trước khi client nhận `OK`?"
> Chỉ khi chưa hết timeout. Sau timeout source chạy async mà client không biết. Và "có" nghĩa là nằm trong relay log, chưa áp. [P1]

> [!question]- "`Seconds_Behind_Source = 0` nghĩa là replica đã bắt kịp?"
> Nó chỉ nói applier đã áp hết phần **đã nhận**. Receiver chậm thì vẫn ra 0. [P9]

> [!question]- "Bật nhiều worker là replica áp song song?"
> Chỉ song song được các transaction mà source đánh dấu là độc lập. Với cách tính theo thứ tự commit, tải tuần tự trên source cho độ song song bằng 0 trên replica. (Lab mục 8.3.)

> [!question]- "Group Replication là replication đồng bộ?"
> Nhóm đồng thuận về **thứ tự**; việc áp trên từng thành viên là bất đồng bộ. Tài liệu gọi nó là hệ nhất quán cuối cùng. [P5] Muốn đọc sau ghi nhất quán phải nâng `group_replication_consistency`.

> [!question]- "Multi-primary cho phép ghi ở đâu cũng được, tăng thông lượng ghi?"
> Mọi thành viên vẫn phải áp mọi transaction; thông lượng ghi bị chặn bởi thành viên chậm nhất, và xung đột biến thành rollback lúc commit. [P5][P6]

> [!question]- "Còn một thành viên sống thì nhóm vẫn chạy?"
> Không có đa số thì nhóm đứng, có chủ đích, để tránh split brain. [P8]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. `gtid_executed` của A là `u1:1-100`, của B là `u1:1-97, u2:1-2`. Mô tả tình trạng và việc phải làm trước khi cho B thay A.
> B thiếu `u1:98-100` (trễ 3 transaction) và có `u2:1-2` mà A không có (hai errant transaction, tạo trên chính B). Phải cho B áp nốt 98–100 nếu A còn sống, và xử lý hai errant transaction (đối chiếu nội dung, hoặc dựng lại B) trước khi đưa B lên; nếu không các replica khác sẽ nhận hoặc đòi hai transaction đó.

> [!question]- Câu 2. Semi-sync `AFTER_SYNC`, một replica. Source sync binlog xong, chưa nhận ACK thì chết. Sau failover sang replica, transaction đó còn không? Client đã thấy gì?
> Client chưa nhận `OK`. Replica có thể đã nhận hoặc chưa. Nếu chưa: transaction không có trên source mới; nhưng nó **nằm trong binlog của source cũ** và sẽ được source cũ commit khi khởi động lại (binlog là trọng tài của crash recovery). Đó là lý do tài liệu yêu cầu bỏ source cũ. [P10]

> [!question]- Câu 3. Vì sao một `UPDATE` 10 triệu hàng trên source gây lag lớn hơn nhiều so với 10 triệu `UPDATE` một hàng, dù tổng lượng thay đổi như nhau?
> Một transaction lớn chỉ xuất hiện trong binlog sau khi commit, là một khối không chia được, một worker áp. Mười triệu transaction nhỏ được gửi dần ngay khi từng cái commit và có thể chia cho nhiều worker nếu độc lập.

> [!question]- Câu 4. Bảng không có khoá chính, binlog ROW. Điều gì có thể xảy ra trên replica khi source `DELETE` 100 000 hàng?
> Mỗi row event phải tìm hàng tương ứng trên replica; không có khoá chính thì có thể phải quét bảng cho từng hàng, làm applier chậm cực độ. ◇ (Kiến thức nền; tài liệu tôi mở không mô tả điều này.)

> [!question]- Câu 5. Nhóm 5 thành viên trải trên 2 trung tâm dữ liệu (3 + 2). Trung tâm có 3 thành viên mất điện. Chuyện gì xảy ra, và làm gì?
> Hai thành viên còn lại không đủ đa số (cần 3): nhóm đứng, không ghi được. Chỉ còn cách can thiệp tay bằng `group_replication_force_members`, sau khi **chắc chắn** ba thành viên kia đã tắt. Muốn tự chịu được mất một trung tâm thì cần ba vùng lỗi.

> [!question]- Câu 6. Ứng dụng ghi vào primary rồi đọc ngay từ một secondary và thấy dữ liệu cũ. Hai cách khắc phục trong Group Replication và giá của mỗi cách?
> `BEFORE` trên phiên đọc: truy vấn chờ secondary áp hết tồn đọng (giá: độ trễ đọc). `AFTER` trên phiên ghi: commit chờ mọi thành viên áp xong (giá: độ trễ ghi, và một thành viên chậm làm chậm mọi commit). [P7]

---

## 12. Checklist thực hành

- [ ] `binlog_format=ROW`, `gtid_mode=ON`, `enforce_gtid_consistency=ON` trên mọi server.
- [ ] `super_read_only=ON` trên mọi replica; có kiểm tra tự động `GTID_SUBTRACT(replica, source)`.
- [ ] Đã viết rõ mức bảo đảm đang dùng (async, semi-sync hay nhóm) và lượng dữ liệu chấp nhận mất khi failover.
- [ ] Semi-sync: theo dõi `Rpl_semi_sync_source_status` và `no_tx`; timeout được chọn có chủ ý; có từ hai replica semi-sync.
- [ ] Quy trình failover ghi rõ: source cũ không được nối lại trước khi dựng lại.
- [ ] Applier đa luồng bật; trên 8.0 dùng writeset; mọi bảng có khoá chính.
- [ ] Lag được đo bằng GTID hoặc heartbeat, không chỉ `Seconds_Behind_Source`.
- [ ] Thao tác hàng loạt được chia lô để không tạo transaction khổng lồ.
- [ ] Group Replication: số thành viên lẻ, trải trên ít nhất ba vùng lỗi; single-primary trừ khi có lý do; `group_replication_consistency` được chọn có chủ ý; ứng dụng thử lại khi `COMMIT` lỗi.
- [ ] Đã diễn tập: giết primary, mất đa số, và khôi phục bằng tay.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Dòng LTS/Innovation hiện hành và cách đánh số | M1, M3 |
| Tính năng chuyển sang Community ở 9.7 | M2 |
| 8.4: gỡ cú pháp master/slave; gỡ `binlog_transaction_dependency_tracking`, luôn dùng writeset, cần ROW; đổi mặc định `group_replication_consistency` và `group_replication_exit_state_action` | M4 |
| Semi-sync: chờ ít nhất một ACK; ACK sau khi ghi và flush relay log; lùi về async khi timeout; source cũ phải bỏ; so sánh với async và sync | P1 |
| Dạng GTID, dạng có tag từ 8.4, tập GTID, `gtid_executed`/`gtid_purged`, bỏ qua transaction trùng GTID, bảng `mysql.gtid_executed` | P2 |
| Ưu nhược của STATEMENT và ROW; danh sách hàm không an toàn; `NOW()` an toàn; cảnh báo; `binlog_row_image`; cách xem nội dung ROW | P3 |
| Dump thread, receiver thread, applier, coordinator và worker, relay log | P4 |
| Commit cần nhóm chấp thuận; phát write set nguyên tử; thứ tự toàn cục; certification theo hàng; "first commit wins"; khuyên chạy cùng server; chỉ đọc không cần phối hợp; nhất quán cuối cùng | P5 |
| Mục đích flow control; hai hàng đợi được theo dõi | P6 |
| Năm mức `group_replication_consistency` và ý nghĩa; đánh đổi nhất quán/sẵn sàng | P7 |
| Cần đa số; mất đa số thì nhóm đứng và không tự cấu hình lại; rời chủ động khác lỗi; `group_replication_force_members` và rủi ro split brain | P8 |
| Định nghĩa và các cạm bẫy của `Seconds_Behind_Source`; `Retrieved_Gtid_Set`, `Executed_Gtid_Set` | P9 |
| `rpl_semi_sync_source_wait_point` (AFTER_SYNC/AFTER_COMMIT), `_timeout` 10000 ms, `_wait_for_replica_count` 1 | P10 |
| Thành phần của InnoDB Cluster, tối thiểu ba instance, single-primary | P11 |
| `binlog_format` mặc định ROW và đã deprecated | R7 |
| Source chuyển hai seed để replica đặt `rand_seed1`/`rand_seed2` cho câu lệnh gọi `RAND()` | P12 |
| Mỗi thành viên nhóm giữ một khối GTID liên tiếp; cỡ khối mặc định 1 triệu | P13 |
| Mọi số liệu lab ở mục 5, 6, 8 | Tôi chạy trực tiếp trên MySQL 8.0.46 ngày 2026-12-23 |

### Danh mục nguồn

- **M1** — *MySQL Releases: Innovation and LTS*: https://dev.mysql.com/doc/refman/26.10/en/mysql-releases.html
- **M2** — Oracle MySQL blog, *MySQL 9.7 LTS is here*: https://blogs.oracle.com/mysql/mysql-9-7-lts-is-here-upgrade-and-modernize-on-a-stronger-community-edition
- **M3** — Oracle MySQL blog, *The October 2026 MySQL releases are now available*: https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **M4** — *What Is New in MySQL 8.4*: https://dev.mysql.com/doc/refman/8.4/en/mysql-nutshell.html
- **P1** — *Semisynchronous Replication*: https://dev.mysql.com/doc/refman/8.4/en/replication-semisync.html
- **P2** — *GTID Format and Storage*: https://dev.mysql.com/doc/refman/8.4/en/replication-gtids-concepts.html
- **P3** — *Advantages and Disadvantages of Statement-Based and Row-Based Replication*: https://dev.mysql.com/doc/refman/8.4/en/replication-sbr-rbr.html
- **P4** — *Replication Threads*: https://dev.mysql.com/doc/refman/8.4/en/replication-threads.html
- **P5** — *Group Replication* (tổng quan): https://dev.mysql.com/doc/refman/8.4/en/group-replication-summary.html
- **P6** — *Flow Control*: https://dev.mysql.com/doc/refman/8.4/en/group-replication-flow-control.html
- **P7** — *Configuring Transaction Consistency Guarantees*: https://dev.mysql.com/doc/refman/8.4/en/group-replication-configuring-consistency-guarantees.html
- **P8** — *Network Partitioning*: https://dev.mysql.com/doc/refman/8.4/en/group-replication-network-partitioning.html
- **P9** — *SHOW REPLICA STATUS Statement*: https://dev.mysql.com/doc/refman/8.4/en/show-replica-status.html
- **P10** — *Replication Source Options and Variables*: https://dev.mysql.com/doc/refman/8.4/en/replication-options-source.html
- **P11** — *InnoDB Cluster* (giới thiệu): https://dev.mysql.com/doc/refman/8.4/en/mysql-innodb-cluster-introduction.html
- **R7** — *Binary Logging Options and Variables*: https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html
- **P12** — *Server System Variables (`rand_seed1`, `rand_seed2`)*: https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html#sysvar_rand_seed1
- **P13** — *GTIDs and Group Replication*: https://dev.mysql.com/doc/refman/8.0/en/group-replication-gtids.html

> Lưu ý trung thực: (1) Lab chạy trên **8.0.46**, mọi instance trên một máy; không có độ trễ mạng, CPU và đĩa dùng chung, nên các tỷ lệ thời gian chỉ minh hoạ cơ chế. Tôi không chạy lại trên 8.4/9.7/26.10. (2) Các điểm ◇ là kiến thức nền **chưa mở nguồn đối chiếu** trong đợt này: so sánh với PostgreSQL; cách MIXED chuyển định dạng; mô tả `SOURCE_AUTO_POSITION`; ý nghĩa `last_committed`/`sequence_number`; ngữ nghĩa `replica_preserve_commit_order`; giới hạn của writeset (hàng nóng, khoá ngoại, DDL); vai trò của khoá chính khi áp event ROW; heartbeat và so checksum; diễn giải lỗi 1180 trong Group Replication. (3) Phép tính "đa số = ⌊n/2⌋ + 1" trong hình là số học thông thường; trang P8 chỉ nêu ví dụ nhóm 5 mất 3. (4) Trang P10 bị cắt trước phần biến trạng thái; tên `Rpl_semi_sync_source_status`, `_yes_tx`, `_no_tx` lấy từ output thật của lab. (5) Trang P6 không nêu mặc định của flow control; các giá trị `QUOTA` và 25000 là quan sát trên 8.0.46. (6) Về `RAND()`: P3 xếp `RAND()` vào nhóm không nhân bản đúng ở STATEMENT, còn P12 mô tả cơ chế chuyển seed khiến giá trị trùng nhau; lab khớp với P12 (`UUID()` thì khác nhau như P3 nêu). Tôi không thử `RAND()` trong stored routine hay `ORDER BY RAND()`. (7) Sau khi nhóm được dựng lại, `gtid_executed` của hai thành viên có dạng `…:1-507:1000003`, tức GTID nhảy cóc một khoảng lớn khi thành viên khác trở thành nơi ghi. Điều này khớp với tài liệu: mỗi thành viên giữ riêng một khối GTID liên tiếp, cỡ khối do `group_replication_gtid_assignment_block_size` đặt, mặc định 1 triệu [P13]. Tôi không kiểm giá trị biến này trên lab và bài không dựa vào chi tiết này. (8) Phép so sánh thời gian commit có và không có semi-sync trong lab không hợp lệ (bị nhiễu bởi tải nền) và đã được nêu rõ ở mục 8.2. (9) Tôi không thử InnoDB Cluster, MySQL Router hay phân vùng mạng thật.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03 Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
