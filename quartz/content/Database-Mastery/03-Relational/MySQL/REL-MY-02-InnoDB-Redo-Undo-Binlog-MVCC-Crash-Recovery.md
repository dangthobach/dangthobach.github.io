---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, mysql, innodb, relational, redo-log, undo-log, binlog, mvcc, two-phase-commit, group-commit, crash-recovery, learning]
aliases: [InnoDB redo log, InnoDB undo log, InnoDB MVCC, read view, history list length, binlog 2PC, group commit, InnoDB crash recovery]
---

# REL-MY-02 — Redo, undo, binlog: MVCC, commit hai pha và crash recovery

> **Bài này dành cho ai?** Bạn hiểu WAL và MVCC của PostgreSQL, và muốn biết vì sao MySQL cần tới **ba** loại log (redo, undo, binlog) cho cùng một việc, một `COMMIT` thật sự gồm những bước nào, và điều gì bảo đảm ba log đó không lệch nhau sau khi máy sập.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational (xem [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Nên đọc [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] trước: bài này dùng lại các khái niệm page, clustered index, `DB_TRX_ID`, `DB_ROLL_PTR`, flush list và doublewrite.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Redo log và binlog đều ghi "thay đổi dữ liệu". Vì sao không bỏ được cái nào?
> 2. InnoDB cập nhật hàng tại chỗ. Vậy transaction đang đọc lấy phiên bản cũ ở đâu, và quy tắc nào quyết định nó thấy phiên bản nào?
> 3. Một phiên `SELECT` để quên không commit làm chậm cả hệ thống bằng cơ chế nào?
> 4. Server chết đúng lúc đã ghi binlog nhưng InnoDB chưa commit. Sau khi khởi động lại, transaction đó còn hay mất?
> 5. Mỗi commit cần `fsync` hai file. Vì sao 16 client commit đồng thời lại không tốn 16 lần `fsync`?
> 6. Rollback ở PostgreSQL gần như tức thời. Vì sao ở InnoDB rollback một transaction lớn có thể lâu hơn chính transaction đó?

> [!summary] TL;DR (8 dòng)
> 1. **Redo log** là WAL vật lý của InnoDB: bảo đảm thay đổi đã commit không mất khi crash. **Undo log** giữ phiên bản cũ: phục vụ rollback và MVCC. **Binlog** là log logic ở tầng server: phục vụ replication và khôi phục theo thời điểm.
> 2. Vị trí trong redo là **LSN**, một số chỉ tăng. **Checkpoint LSN** là mốc mà mọi thay đổi trước nó đã nằm trong file dữ liệu; redo trước mốc này được tái sử dụng.
> 3. Hàng trong clustered index luôn là **bản mới nhất**; bản cũ được dựng lại bằng cách đi theo `DB_ROLL_PTR` vào undo log.
> 4. **Read view** gồm ngưỡng dưới, ngưỡng trên và danh sách transaction đang chạy lúc chụp. REPEATABLE READ chụp một lần ở lần đọc đầu tiên; READ COMMITTED chụp lại mỗi câu lệnh.
> 5. Undo chỉ được dọn (**purge**) khi không read view nào còn cần. Một transaction mở lâu chặn purge của toàn instance; thước đo là **history list length**.
> 6. `COMMIT` là **two-phase commit nội bộ**: InnoDB prepare → ghi và `fsync` binlog → InnoDB commit. **Binlog là trọng tài** khi recovery.
> 7. **Group commit** gom nhiều transaction vào một lần `fsync` qua ba stage flush → sync → commit, mỗi stage có một leader.
> 8. Crash recovery: tìm tablespace → áp redo từ checkpoint → đối chiếu binlog → mở cửa nhận kết nối → rollback transaction dở dang **ở nền**.

---

## 0. Ẩn dụ: sổ cái, giấy than và sổ gửi chi nhánh

Một phòng kế toán sửa số liệu trực tiếp trên sổ chính (cập nhật tại chỗ).

| Ở phòng kế toán | Trong MySQL |
|---|---|
| Trước khi sửa một dòng, chép giá trị cũ ra tờ giấy than, ghi kèm ai sửa | Undo log: phiên bản cũ + trx id |
| Người đang đối chiếu sổ từ sáng đọc giấy than để thấy số liệu lúc sáng | MVCC: read view + roll pointer |
| Nhật ký "trang 12 dòng 7 đổi thành X", viết liền tay và ký ngay | Redo log, `fsync` lúc commit |
| Sổ chính được chép sạch lại sau, khi rảnh | Page bẩn ghi ra file dữ liệu, checkpoint |
| Sổ gửi chi nhánh: "khách A chuyển 5 triệu", viết theo ngôn ngữ nghiệp vụ | Binlog (row event), dùng cho replication |
| Quy tắc: phiếu chỉ có hiệu lực khi đã vào sổ gửi chi nhánh | Two-phase commit, binlog là trọng tài |
| Giấy than chỉ được huỷ khi không còn ai đang đối chiếu số liệu cũ | Purge chờ read view cũ nhất |

---

## 1. Ba loại log, ba mục đích

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Dòng LTS hiện hành là 9.7 (9.7.4) và 8.4 (8.4.13); bản Innovation mới nhất là 26.10, theo cách đánh số theo lịch áp dụng từ 26.7. [M1][M3] Bài viết theo tài liệu **8.4**; lab chạy trên **8.0.46** (Ubuntu 24.04). Các cơ chế trong bài (redo, undo, read view, 2PC với binlog) có cùng thiết kế ở 8.0 và 8.4 theo các trang tôi đã mở; chỗ nào mặc định khác sẽ ghi rõ.

| | Redo log | Undo log | Binlog |
|---|---|---|---|
| Tầng | InnoDB | InnoDB | MySQL server (chung cho mọi engine) |
| Nội dung | Thay đổi vật lý trên page | Cách đảo ngược thay đổi mới nhất lên một record của clustered index [R2] | Sự kiện logic: hàng trước/sau thay đổi (ROW) hoặc câu SQL |
| Dùng để | Crash recovery [R1] | Rollback và consistent read [R2][R3] | Replication, point-in-time recovery [R5][R6] |
| Vị trí | Thư mục `#innodb_redo`, 32 file [R1] | Undo tablespace `undo_001`, `undo_002` [R10] | `binlog.NNNNNN` |
| Vòng đời | Ghi vòng, tái sử dụng sau checkpoint | Dọn bởi purge khi không ai cần | Giữ theo `binlog_expire_logs_seconds` (mặc định 30 ngày) [R7] |
| Ghi khi nào | Liên tục trong transaction | Liên tục trong transaction | **Một lần, lúc commit** [R6] |

Vì sao không gộp redo và binlog? Redo mô tả thay đổi theo page của **instance này**; một replica có bố cục page khác nên không áp được. Binlog mô tả theo hàng nên áp được ở đâu cũng được, nhưng chỉ có sau khi transaction commit và không biết gì về page, nên không dùng để sửa một buffer pool bị mất. Cái giá của việc có hai log độc lập là phải giữ chúng nhất quán: mục 6.

PostgreSQL chỉ có một WAL: replication vật lý gửi chính WAL đó, logical decoding dựng sự kiện logic **từ** WAL. Không có log thứ hai nên không cần two-phase commit nội bộ. ◇

---

## 2. Redo log

![[Database-Mastery/assets/dbm-rel-my-02-redo-checkpoint-recovery.svg]]

### 2.1 Mini-transaction và LSN

InnoDB không ghi redo theo từng câu SQL mà theo **mini-transaction (mtr)**: một nhóm thay đổi trên một vài page phải được áp trọn vẹn hoặc không áp gì, ví dụ "chèn một record và cập nhật page directory", hay "tách một page thành hai". Một câu `UPDATE` gồm nhiều mtr.

Khi một mtr kết thúc [B1]:

1. Các bản ghi redo của nó được chép vào **log buffer**, chiếm một dải LSN `[start_lsn, end_lsn)`. Nhiều mtr chép đồng thời; một cấu trúc theo dõi (`recent_written`) cho biết log buffer đã liền mạch tới đâu.
2. Các page nó làm bẩn được móc vào **flush list** của buffer pool.

**LSN** (log sequence number) là vị trí trong dòng redo, chỉ tăng. [R1] Mỗi page ghi LSN của thay đổi mới nhất vào header của nó (xem REL-MY-01, mục 3.1), nên khi recovery InnoDB biết một bản ghi redo đã được áp lên page hay chưa.

Các luồng nền của redo từ 8.0 [B1]: `log_writer` ghi log buffer xuống page cache của hệ điều hành và cập nhật `write_lsn`; `log_flusher` gọi `fsync` và cập nhật `flushed_to_disk_lsn`; `log_checkpointer` theo dõi page bẩn cũ nhất để ghi checkpoint. Luồng người dùng lúc commit **không tự `fsync`**: nó chờ tới khi `flushed_to_disk_lsn` vượt LSN cuối của mình.

### 2.2 File và dung lượng

- Từ 8.0.30 dung lượng redo do một biến `innodb_redo_log_capacity` quyết định và **đổi được lúc đang chạy**. InnoDB giữ **32 file** trong `#innodb_redo`, mỗi file bằng 1/32 dung lượng; file đang dùng tên `#ib_redoN`, file dự phòng có hậu tố `_tmp`. [R1]
- Trong lab (8.0.46, mặc định): capacity 104 857 600 byte, 31 file `#ib_redo49…79` cộng một file `_tmp`, mỗi file 3 276 800 byte.

### 2.3 Checkpoint

Redo ghi vòng nên phải có điểm cắt. **Checkpoint LSN** là mốc mà mọi page bị sửa trước nó đã được ghi ra file dữ liệu; recovery bắt đầu đọc redo từ đây. [R1] InnoDB dùng *fuzzy checkpoint*: không dừng hệ thống để ghi hết page bẩn, mà page cleaner ghi dần từ đầu cũ của flush list và checkpoint tiến theo. Ràng buộc bất biến: không được đặt checkpoint ở LSN L2 nếu còn page bẩn có thay đổi ở L1 < L2. [B1]

*Checkpoint age* = LSN hiện tại − checkpoint LSN là lượng redo còn "bị giữ". Khi nó tiến gần dung lượng redo:

- Adaptive flushing tăng tốc ghi page. Tài liệu nhắc tới mốc 75% dung lượng redo là nơi cơ chế ghi bất đồng bộ bắt đầu. [I10]
- Nếu vẫn không kịp, xảy ra **sharp checkpoint**: phải ghi hết page bẩn có redo nằm trong phần log sắp dùng lại, thông lượng tụt. [I10]

Mẫu tôi chụp từ `SHOW ENGINE INNODB STATUS` khi lab đang ghi nặng:

```
Log sequence number          366352643     -- LSN mới nhất
Log flushed up to            366352334     -- đã fsync
Pages flushed up to          346858442
Last checkpoint at           345554711     -- checkpoint age ≈ 20,8 MB trên capacity 100 MB
```

### 2.4 Độ bền lúc commit

`innodb_flush_log_at_trx_commit` [R8]:

| Giá trị | Lúc commit | Mất gì khi crash |
|---|---|---|
| `1` (mặc định) | Ghi và `fsync` redo | Không mất transaction đã commit |
| `2` | Ghi xuống page cache, `fsync` khoảng mỗi giây | Mất tới khoảng 1 giây nếu **máy** sập; `mysqld` chết riêng thì không mất ◇ |
| `0` | Ghi và `fsync` khoảng mỗi giây | Mất tới khoảng 1 giây kể cả khi chỉ `mysqld` chết |

Chu kỳ là `innodb_flush_log_at_timeout` (mặc định 1 giây) và không được bảo đảm tuyệt đối. Dù chọn mức nào, recovery vẫn đưa dữ liệu về trạng thái nhất quán: transaction hoặc còn nguyên hoặc mất hẳn. [R8]

---

## 3. Undo log

### 3.1 Cấu trúc

- Một **undo log** là tập các undo record của **một** transaction đọc-ghi; mỗi record mô tả cách đảo ngược thay đổi mới nhất lên một record của clustered index. [R2]
- Undo log nằm trong *undo log segment*, thuộc **rollback segment**, thuộc **undo tablespace**. [R2]
- Mặc định có hai undo tablespace `undo_001`, `undo_002` (ban đầu 16 MiB mỗi cái), tối đa 127. [R10] Mỗi undo tablespace có tối đa 128 rollback segment; mỗi rollback segment có `page_size / 16` undo slot, tức **1024 slot với page 16 KB**. [R2]
- Một transaction dùng tối đa bốn undo log: insert và update/delete, mỗi loại cho bảng thường và bảng tạm. [R2]

Phân biệt hai loại là cố ý [R3]:

- **Insert undo** chỉ cần cho rollback: hàng vừa chèn không có phiên bản trước để ai đọc. Bỏ được ngay khi transaction commit.
- **Update undo** (cho cả `UPDATE` lẫn `DELETE`) còn phục vụ consistent read. Chỉ bỏ được khi không còn transaction nào có snapshot cần tới nó.

### 3.2 Undo cũng được bảo vệ bởi redo

Undo nằm trong page của undo tablespace, đi qua buffer pool như mọi page khác, nên mọi thay đổi lên undo cũng sinh redo. ◇ Nhờ vậy sau khi áp redo lúc recovery, undo log trở lại đúng trạng thái lúc crash và dùng được để rollback transaction dở dang (mục 7).

---

## 4. MVCC: read view và roll pointer

![[Database-Mastery/assets/dbm-rel-my-02-mvcc-undo-read-view.svg]]

### 4.1 Ba cột ẩn

Mỗi hàng trong clustered index có [R3]: `DB_TRX_ID` (6 byte) là transaction cuối cùng chèn hoặc sửa hàng; `DB_ROLL_PTR` (7 byte) trỏ tới undo record chứa thông tin để dựng lại phiên bản ngay trước; `DB_ROW_ID` (6 byte) chỉ có ý nghĩa khi bảng không có khoá chính. `DELETE` được xử lý như một `UPDATE` bật bit đánh dấu xoá trên record.

Hàng trong page **luôn là phiên bản mới nhất**. Các phiên bản cũ tạo thành một chuỗi qua undo: undo record của lần sửa thứ N chứa giá trị cũ và roll pointer tới undo record của lần sửa thứ N−1.

### 4.2 Read view và thuật toán nhìn thấy

Read view là ảnh chụp "ai đang chạy" tại một thời điểm, gồm [S4]:

- `m_up_limit_id` (ngưỡng dưới): mọi transaction có id nhỏ hơn giá trị này đều đã kết thúc trước khi chụp.
- `m_low_limit_id` (ngưỡng trên): transaction có id từ giá trị này trở lên bắt đầu sau khi chụp.
- `m_ids`: tập các transaction đọc-ghi đang chạy lúc chụp, đã sắp xếp.
- `m_creator_trx_id`: chính transaction tạo view.

Hàm `changes_visible(id)` quyết định theo đúng thứ tự [S4]:

1. `id < m_up_limit_id` hoặc `id == m_creator_trx_id` → **thấy**.
2. `id >= m_low_limit_id` → **không thấy**.
3. `m_ids` rỗng → thấy.
4. Tìm nhị phân `id` trong `m_ids`: có → không thấy (lúc chụp nó chưa commit); không có → thấy.

Nếu không thấy, InnoDB theo `DB_ROLL_PTR` dựng phiên bản trước và hỏi lại với `trx_id` của phiên bản đó, cho tới khi gặp bản thấy được hoặc hết chuỗi. Chi phí đọc một hàng "nóng" vì thế tỷ lệ với **số phiên bản** nằm giữa bản hiện tại và bản mà view cần.

Tên biến ngược với trực giác: `up_limit` là ngưỡng **dưới**, `low_limit` là ngưỡng **trên**. Đây là tên trong mã nguồn; mô tả trong mã dùng "low water mark" và "high water mark". [S4]

### 4.3 Khi nào chụp

- **REPEATABLE READ** (mặc định): mọi consistent read trong transaction dùng view được chụp ở **lần đọc đầu tiên**, không phải lúc `BEGIN`. `START TRANSACTION WITH CONSISTENT SNAPSHOT` chụp ngay. [R9]
- **READ COMMITTED**: mỗi câu lệnh chụp view mới. [R9]
- View chỉ áp dụng cho `SELECT` thường. Câu lệnh DML đọc **bản mới nhất đã commit** và khoá nó; sau khi một transaction `UPDATE` trúng hàng do transaction khác vừa commit, chính nó sẽ thấy các hàng đó ở lần `SELECT` sau. [R9] (Hệ quả cho phantom: REL-MY-03.)

### 4.4 Secondary index không có phiên bản

Entry trong secondary index không có cột ẩn và không được sửa tại chỗ: đổi giá trị cột được index nghĩa là đánh dấu xoá entry cũ và chèn entry mới. Khi gặp entry bị đánh dấu xoá, hoặc page secondary index đã bị sửa bởi một transaction mới hơn view, InnoDB **bỏ kỹ thuật covering index** và tra clustered index để lấy đúng phiên bản. [R3] Một truy vấn "chỉ đọc index" trên bảng đang bị sửa nhiều vì thế vẫn có thể đọc clustered index.

### 4.5 So với PostgreSQL

| | InnoDB | PostgreSQL ◇ |
|---|---|---|
| Bản mới nhất | Trong page clustered index | Một tuple trong heap |
| Bản cũ | Trong undo log, dựng lại khi cần | Tuple cũ nằm nguyên trong heap |
| `UPDATE` | Sửa tại chỗ + ghi undo | Chèn tuple mới, đánh dấu `xmax` tuple cũ |
| Đọc bản hiện tại | Nhanh, không qua bản chết | Có thể phải bỏ qua nhiều tuple chết |
| Đọc bản cũ | Đi dọc chuỗi undo | Đọc thẳng tuple cũ |
| `ROLLBACK` | **Phải áp ngược undo**: tỷ lệ với lượng đã sửa | Chỉ đánh dấu transaction aborted |
| Dọn rác | Purge thread, theo history list, toàn instance | VACUUM, theo từng bảng |
| Khi dọn không kịp | Undo tablespace phình, đọc bản cũ chậm | Bảng và index phình (bloat) |

---

## 5. Purge và history list

Khi transaction commit, update undo log của nó được nối vào **history list**: danh sách undo của các transaction đã commit, do hệ thống transaction quản lý. [R4] **Purge** đi từ đầu cũ của danh sách và với mỗi undo record: gỡ hẳn record đã đánh dấu xoá khỏi clustered index, gỡ các entry secondary index cũ, rồi giải phóng undo page. [R3][R4]

Purge chỉ tiến được tới mốc mà **read view cũ nhất** không còn cần. Read view có trường `m_low_limit_no` cho biết undo của transaction có số thứ tự commit nhỏ hơn giá trị đó là không cần với view này. [S4]

Cấu hình [R4][R10]:

- `innodb_purge_threads`: mặc định 4 ở 8.0; ở 8.4 là 1 nếu máy có tới 16 CPU logic, ngược lại 4.
- `innodb_purge_batch_size` = 300 undo page mỗi lô.
- `innodb_max_purge_lag` = 0 (tắt). Đặt khác 0 thì khi độ trễ purge vượt ngưỡng, các lệnh DML bị **làm chậm có chủ đích** để purge đuổi kịp.
- Undo tablespace vượt `innodb_max_undo_log_size` (1 GiB) được đánh dấu để cắt về kích thước ban đầu, nhưng chỉ sau khi purge đã giải phóng hết rollback segment trong đó.

`History list length` trong phần TRANSACTIONS của `SHOW ENGINE INNODB STATUS` là thước đo; bình thường nó ở mức dưới vài nghìn. [R4]

---

## 6. COMMIT: two-phase commit giữa InnoDB và binlog

![[Database-Mastery/assets/dbm-rel-my-02-commit-2pc-group-commit.svg]]

### 6.1 Vấn đề

Nếu InnoDB commit rồi mới ghi binlog và server chết ở giữa: nguồn có dữ liệu, replica không bao giờ nhận được. Nếu ghi binlog rồi mới commit và chết ở giữa mà không có cơ chế gì thêm: replica có, nguồn mất sau khi rollback. Cả hai đều làm replica lệch vĩnh viễn.

### 6.2 Thứ tự

Trong lúc transaction chạy, các row event được gom trong **binlog cache** của phiên (`binlog_cache_size` 32 KB, tràn thì ra file tạm). [R6][R7] Tới `COMMIT`:

1. **Prepare.** InnoDB chuyển transaction sang trạng thái PREPARED. Thay đổi (kèm bản ghi prepare) đã nằm trong redo.
2. **Ghi binlog.** Toàn bộ binlog cache của transaction được ghi vào file binlog, kết thúc bằng `Xid` event. [R6]
3. **`fsync` binlog** theo `sync_binlog`. [R6]
4. **Commit trong InnoDB.**

Tài liệu mô tả đúng thứ tự "ghi transaction đã prepare vào binlog, sync, rồi mới commit trong InnoDB", và nói binlog được ghi trước khi khoá được nhả để log đúng theo thứ tự commit. [R6]

Binlog của một transaction trong lab (`SHOW BINLOG EVENTS`):

```
Anonymous_Gtid   SET @@SESSION.GTID_NEXT= 'ANONYMOUS'
Query            BEGIN
Table_map        table_id: 108 (lab.t_small)
Write_rows       table_id: 108 flags: STMT_END_F
Table_map        table_id: 108 (lab.t_small)
Update_rows      table_id: 108 flags: STMT_END_F
Xid              COMMIT /* xid=100 */
```

### 6.3 Binlog là trọng tài khi recovery

Sau khi InnoDB áp xong redo, server quét file binlog cuối cùng, thu thập các `xid` và tính vị trí hợp lệ cuối cùng. Rồi nó bảo InnoDB **commit** mọi transaction PREPARED có `xid` trong binlog, **rollback** phần còn lại, và cắt binlog về vị trí hợp lệ cuối. [R6]

| Crash lúc | Trạng thái | Recovery |
|---|---|---|
| Trước khi binlog được `fsync` | InnoDB: PREPARED; binlog: không có `Xid` | Rollback. Client chưa nhận `OK`. |
| Sau khi binlog `fsync`, trước InnoDB commit | InnoDB: PREPARED; binlog: có `Xid` | Commit nốt. |
| Sau InnoDB commit | Cả hai đã có | Không cần làm gì. |

Điểm quyết định số phận transaction là **`fsync` của binlog**, không phải bước commit trong InnoDB. Nếu khi recovery server thấy binlog **ngắn hơn** mức InnoDB đã ghi nhận, nó báo lỗi binlog ngắn hơn kích thước mong đợi và replication phải dựng lại từ snapshot; tài liệu nói điều này không xảy ra nếu `sync_binlog=1` và đĩa thật sự sync. [R6]

### 6.4 Group commit

Hai `fsync` mỗi commit là quá đắt nếu làm riêng cho từng transaction. Binlog group commit chia commit thành các stage, mỗi stage một hàng đợi [D1]:

- **Flush stage:** các transaction được flush xuống engine (redo của nhóm được đưa xuống đĩa) và binlog cache của chúng được ghi vào file binlog.
- **Sync stage:** `fsync` file binlog.
- **Commit stage:** commit trong engine theo thứ tự (khi `binlog_order_commits` bật; mặc định bật trong lab).
- Sau đó là stage chạy hook after-commit.

Cơ chế leader/follower [D1]: phiên đăng ký vào một hàng đợi sẽ là leader hoặc follower; follower ngủ cho tới khi leader xử lý xong; leader lấy **cả hàng đợi**, làm việc của stage cho mọi phiên trong đó, rồi đánh thức follower. Trong lúc leader đang `fsync`, các transaction tới sau dồn vào hàng đợi và thành nhóm kế tiếp: tải càng cao, nhóm càng lớn, chi phí `fsync` chia cho càng nhiều transaction.

`binlog_group_commit_sync_delay` (micro-giây, mặc định 0) cố ý chờ trước khi sync để nhóm lớn hơn: ít `fsync` hơn, đổi bằng độ trễ của từng transaction. `binlog_group_commit_sync_no_delay_count` cắt ngắn thời gian chờ khi đã đủ số transaction. [R7]

---

## 7. Crash recovery từng bước

Theo tài liệu [R5][R6][I5]:

1. **Tìm tablespace.** Quét các thư mục dữ liệu để biết file nào ứng với space id nào; nếu redo nhắc tới một tablespace không tìm thấy, recovery dừng.
2. **Áp redo** từ checkpoint LSN cuối cùng. Page hỏng do ghi dở được lấy lại từ doublewrite file trước khi áp. Xong bước này, buffer pool ở đúng trạng thái lúc crash, **kể cả** thay đổi của transaction chưa commit và nội dung undo log.
3. **Đối chiếu binlog** cho các transaction PREPARED (mục 6.3).
4. **Rollback transaction dở dang** bằng undo. Bước này chạy ở **luồng nền, song song với kết nối mới**; kết nối mới có thể vướng khoá của transaction đang được rollback. Tài liệu ước lượng rollback có thể lâu gấp ba, bốn lần thời gian transaction đã chạy.
5. **Merge change buffer và purge**: việc nền như bình thường.

So với PostgreSQL: recovery của PostgreSQL chỉ có phần "redo"; không có pha undo, vì tuple của transaction chưa commit tự nhiên không nhìn thấy được và sẽ được VACUUM dọn. ◇ InnoDB phải trả pha undo vì nó sửa tại chỗ.

---

## 8. Những vấn đề hóc búa

### 8.1 Transaction mở lâu làm undo phình và mọi thứ chậm dần

**Hiện tượng.** Hệ thống chậm dần trong nhiều giờ; undo tablespace lớn dần; truy vấn lên vài hàng "nóng" chậm bất thường. Không có truy vấn nào chạy lâu, chỉ có một phiên ở trạng thái `Sleep` với transaction còn mở.

**Cơ chế.** Phiên đó giữ một read view cũ. Purge không được vượt qua mốc mà view này cần, nên **mọi** update undo sinh sau đó, của mọi bảng, đều phải giữ lại. Hai hậu quả: (a) undo tablespace phình; (b) record bị đánh dấu xoá và entry secondary index cũ không được gỡ, nên các lượt quét phải bước qua chúng, còn transaction cũ thì phải đi chuỗi undo dài cho mỗi hàng nóng. Tài liệu nêu đúng hai thủ phạm điển hình: `mysqldump --single-transaction` chạy lâu khi đang có nhiều DML, và phiên tắt autocommit chạy `SELECT` rồi quên commit. [R4]

**Giới hạn.** Không có tương đương của `old_snapshot_threshold` hay "snapshot too old": InnoDB giữ undo vô thời hạn. `innodb_max_purge_lag` chỉ bóp DML, không ép view cũ kết thúc.

**Đo** (đã chạy, 8.0.46). Phiên A chạy `START TRANSACTION WITH CONSISTENT SNAPSHOT` rồi ngủ; phiên B chạy 5000 lệnh `UPDATE` autocommit lên **một** hàng:

| Thời điểm | `trx_rseg_history_len` | A đọc `note` của hàng id=10 |
|---|---|---|
| Trước | 6 | `q10` |
| B chạy xong, A còn mở | **5000** | `q10` (bản cũ 5000 phiên bản) |
| Ngay sau khi A commit | 0 (trong vòng 1 giây) | `n4999` |

Lưu ý history list đếm theo **undo log của transaction**, không theo số hàng: ba lệnh `UPDATE` mỗi lệnh 200 000 hàng chỉ làm nó tăng 3, dù làm hai file undo lớn từ 16 MB lên 32 MB và 48 MB. Phải nhìn cả hai chỉ số.

**Xử lý.** Cảnh báo theo `History list length` và theo tuổi transaction trong `information_schema.INNODB_TRX` (cột `trx_started`); đặt thời hạn cho phiên rảnh ở tầng ứng dụng hoặc connection pool; chạy báo cáo dài và backup logic trên replica. Sau sự cố, undo tablespace chỉ co lại khi vượt `innodb_max_undo_log_size`; trong lab, hai file vẫn giữ 32/48 MB sau khi purge xong.

### 8.2 "Đã commit" nghĩa là gì: ma trận hai nút vặn

**Hiện tượng.** Sau khi máy mất điện, nguồn và replica lệch nhau, hoặc mất vài giao dịch cuối dù ứng dụng đã nhận `OK`.

**Cơ chế.** Độ bền do **hai** biến quyết định và chúng tác động khác nhau:

| `innodb_flush_log_at_trx_commit` | `sync_binlog` | Khi **máy** sập |
|---|---|---|
| 1 | 1 | Không mất transaction đã `OK`; InnoDB và binlog khớp nhau. [R6][R8] |
| 1 | 0 hoặc N>1 | Binlog có thể mất phần đuôi trong khi InnoDB đã commit: nguồn có dữ liệu mà replica không bao giờ nhận. Server phát hiện binlog ngắn hơn mong đợi. [R6] |
| 2 hoặc 0 | 1 | Redo có thể mất phần đuôi trong khi binlog còn: binlog có transaction mà InnoDB không có. ◇ |
| 2 hoặc 0 | 0 | Mất tới khoảng một giây ở cả hai, không bảo đảm khớp. |

**Đo** (đã chạy): 2000 lệnh `INSERT` autocommit từ một client mất 0,96 s ở cấu hình (1, 1) với đúng 2000 lần sync file binlog; ở cấu hình (2, 0) mất 0,25 s với 0 lần sync binlog và 1 lần sync redo. Nhanh gấp bốn, đổi bằng cửa sổ mất dữ liệu.

**Xử lý.** Giữ (1, 1) trên mọi máy có thể trở thành nguồn. Nếu nới lỏng để lấy thông lượng thì phải coi instance đó là **dựng lại được**: sau crash, không tin binlog của nó, dựng lại replica từ snapshot. Điều kiện ngầm của mọi dòng trong bảng: thiết bị thật sự ghi xuống khi được yêu cầu `fsync`.

### 8.3 Redo quá nhỏ: thông lượng răng cưa

**Hiện tượng.** Thông lượng ghi tụt theo chu kỳ, dù tỷ lệ page bẩn thấp.

**Cơ chế.** Redo là vòng tròn; vùng từ checkpoint LSN tới LSN hiện tại không được ghi đè. Tải ghi sinh redo nhanh hơn page cleaner đẩy checkpoint thì checkpoint age chạm trần; InnoDB buộc phải ghi dồn page bẩn (sharp checkpoint), và các luồng người dùng phải chờ. [I10] Redo nhỏ còn làm cùng một page nóng bị ghi ra đĩa nhiều lần hơn mức cần thiết.

**Đánh đổi.** Redo lớn cho thông lượng mượt hơn nhưng crash recovery phải áp nhiều redo hơn, và cần buffer pool đủ lớn để giữ page bẩn.

**Đo.** `Innodb_redo_log_checkpoint_lsn`, `Innodb_redo_log_current_lsn`, `Innodb_redo_log_logical_size` và `Innodb_redo_log_physical_size`. [R1] Trong lab, các biến trạng thái này được làm mới theo nhịp chứ không tức thời: đọc ngay sau một lệnh `UPDATE` vẫn cho giá trị cũ, vài giây sau mới đổi. Phần LOG của `SHOW ENGINE INNODB STATUS` cho giá trị hiện thời.

**Xử lý.** Tăng `innodb_redo_log_capacity` (đổi nóng được) cho tới khi checkpoint age ở tải đỉnh còn cách trần một khoảng an toàn; kiểm tra `innodb_io_capacity` có phản ánh đúng thiết bị không. Mặc định 100 MB mà tôi thấy trên 8.0.46 là nhỏ cho tải ghi thật; tôi chưa đối chiếu mặc định của 8.4/9.7.

### 8.4 Transaction khổng lồ

**Hiện tượng.** Một lệnh `DELETE` vài chục triệu hàng chạy 40 phút; ai đó huỷ nó; hệ thống "treo" thêm hơn một giờ. Hoặc server được khởi động lại giữa chừng và sau đó chậm bất thường.

**Cơ chế.** (a) Rollback phải áp ngược từng undo record, thường chậm hơn chiều đi; tài liệu ước lượng gấp ba, bốn lần. [R5] (b) Rollback **không huỷ được**: khởi động lại server chỉ chuyển nó thành rollback nền sau recovery, vẫn giữ khoá. (c) Undo của transaction lớn giữ chỗ cho tới khi purge xong. (d) Binlog của nó vượt `binlog_cache_size` nên tràn ra file tạm, rồi được ghi vào binlog **một khối liền** lúc commit; mọi commit khác xếp hàng sau nó, và replica nhận một transaction khổng lồ (REL-MY-04).

**Đo** (đã chạy): một phiên `UPDATE` 200 000 hàng chưa commit, cùng lúc bốn client chèn autocommit; `kill -9` tiến trình `mysqld`. Khởi động lại: server nhận kết nối sau 2,3 giây; log ghi `Starting XA crash recovery...` / `XA crash recovery finished.` rồi `ready for connections`; ngay lúc đó `INNODB_TRX` vẫn có một transaction `ROLLING BACK` với 139 756 hàng còn phải hoàn tác. Sau khi rollback xong, tổng của cột bị sửa trở về đúng giá trị ban đầu.

**Xử lý.** Chia thao tác lớn thành lô vài nghìn hàng, commit từng lô. Không khởi động lại server để "thoát" một rollback. Nếu rollback sau crash quá dài, tài liệu nêu lối thoát khẩn cấp là `innodb_force_recovery` từ 3 trở lên (khi đó InnoDB chặn DML) [R5][R8]; đó là công cụ cứu dữ liệu, không phải cách vận hành.

### 8.5 Hai log có thật sự không lệch nhau không

**Hiện tượng cần kiểm.** Sau `kill -9` giữa lúc đang commit dồn dập, số transaction trong binlog có bằng số transaction InnoDB giữ lại không, và mọi transaction client đã nhận `OK` có còn không?

**Cơ chế.** Mục 6.3: binlog là trọng tài, InnoDB theo.

**Đo** (đã chạy trên 8.0.46, cùng lần `kill -9` với thí nghiệm ở mục 8.4). Bốn client ghi lại `LAST_INSERT_ID()` sau mỗi lệnh chèn thành công, ở chế độ không đệm đầu ra. Trước khi bị giết, id lớn nhất mà các client đã nhận là 2712, 2713, 2714, 2715. Sau recovery: bảng có **2715** hàng, `MAX(id) = 2715`, và `mysqlbinlog` đếm được **2715** `Xid` event trong file binlog tương ứng. Không lệch, không mất transaction đã xác nhận.

**Giới hạn của thí nghiệm.** Tôi giết tiến trình, không cắt điện: dữ liệu đã `write()` mà chưa `fsync` vẫn sống trong page cache. Thí nghiệm này kiểm tra logic 2PC và recovery, **không** kiểm tra độ bền trước mất điện. Tôi cũng không chủ động tạo được ca "PREPARED có trong binlog nhưng chưa commit trong InnoDB" (cần điểm dừng trong mã); kết quả chỉ cho thấy trạng thái cuối nhất quán.

**Xử lý.** Giữ `sync_binlog=1`. Coi cảnh báo binlog ngắn hơn mong đợi là tín hiệu phải dựng lại replica.

### 8.6 `fsync` là nút cổ chai và group commit che nó thế nào

**Hiện tượng.** Một luồng chèn tuần tự chỉ đạt khoảng một nghìn commit mỗi giây trên SSD; tăng số luồng thì thông lượng tăng gần tuyến tính dù đĩa không nhanh hơn.

**Cơ chế.** Một luồng đơn không có ai để gom nhóm: mỗi commit trả đủ một `fsync` binlog. Nhiều luồng thì leader gom cả hàng đợi (mục 6.4).

**Đo** (đã chạy, đếm `COUNT_MISC` của `wait/io/file/sql/binlog` trong `performance_schema.file_summary_by_event_name`, chủ yếu là thao tác sync):

| Tải | Commit | Thời gian | Sync binlog | Commit mỗi lần sync |
|---|---|---|---|---|
| 1 client | 2000 | 0,96 s | 2000 | 1,0 |
| 16 client | 8000 | 1,27 s | 1529 | 5,2 |
| 16 client, `binlog_group_commit_sync_delay = 2000` | 8000 | 2,45 s | 508 | 15,7 |

Bộ đếm tương ứng của file redo tăng khoảng 2000–2200 ở cả ba lần chạy.

**Đánh đổi.** `sync_delay` giảm hai phần ba số `fsync` nhưng gần **gấp đôi** tổng thời gian ở lab này: thiết bị ở đây `fsync` rất rẻ nên chờ 2 ms là lỗ. Trên thiết bị `fsync` đắt hoặc replica cần nhóm lớn để áp song song thì ngược lại. Phải đo trên chính hệ thống của mình.

**Xử lý.** Gom nhiều thao tác vào một transaction ở tầng ứng dụng khi nghiệp vụ cho phép (batch insert); dùng nhiều kết nối thay vì một luồng tuần tự; chỉ đụng tới `sync_delay` khi đã đo.

---

## 9. Lab tự chạy

> [!info] Đã chạy thật
> Toàn bộ số liệu ở mục 2, 6 và 8 đến từ MySQL **8.0.46** trên Ubuntu 24.04, cấu hình mặc định (`innodb_flush_log_at_trx_commit=1`, `sync_binlog=1`, `binlog_format=ROW`), chạy ngày 2026-12-23. Thiết bị lưu trữ của sandbox có `fsync` nhanh bất thường (khoảng 0,5 ms); số tuyệt đối sẽ khác trên máy bạn.

**Lab 1 — Snapshot và history list** (hai cửa sổ):

```sql
-- Cửa sổ A
START TRANSACTION WITH CONSISTENT SNAPSHOT;
SELECT note FROM t_small WHERE id = 10;
-- Cửa sổ B: chạy vài nghìn lần
UPDATE t_small SET note = CONCAT('n', FLOOR(RAND()*1e6)) WHERE id = 10;
-- Bất kỳ cửa sổ nào
SELECT count FROM information_schema.INNODB_METRICS WHERE name = 'trx_rseg_history_len';
SELECT trx_id, trx_state, trx_started FROM information_schema.INNODB_TRX;
-- Cửa sổ A
SELECT note FROM t_small WHERE id = 10;   -- vẫn giá trị cũ
COMMIT;                                    -- history list tụt về gần 0
```

**Lab 2 — LSN và checkpoint:**

```sql
SHOW ENGINE INNODB STATUS\G                -- phần LOG
SHOW GLOBAL STATUS LIKE 'Innodb_redo_log_%';
```

```bash
ls -la "$DATADIR/#innodb_redo"            # 32 file, mỗi file capacity/32
```

**Lab 3 — Đếm `fsync` cho group commit:**

```sql
SELECT event_name, count_misc FROM performance_schema.file_summary_by_event_name
 WHERE event_name IN ('wait/io/file/sql/binlog', 'wait/io/file/innodb/innodb_log_file');
-- chạy N client chèn autocommit song song, đọc lại, lấy hiệu
SET GLOBAL binlog_group_commit_sync_delay = 2000;   -- thử lại; nhớ trả về 0
```

**Lab 4 — Crash recovery (chỉ trên máy thử):**

```bash
mysql -e "BEGIN; UPDATE lab.orders_rnd SET amount = amount + 1; SELECT SLEEP(60)" &
sleep 5; kill -9 "$(cat "$PIDFILE")"
mysqld --defaults-file=my.cnf &          # khởi động lại
mysql -e "SELECT trx_id, trx_state, trx_rows_modified FROM information_schema.INNODB_TRX"
mysqlbinlog "$DATADIR/binlog.000003" | grep -c 'Xid ='
```

---

## 10. Hiểu lầm thường gặp

> [!question]- "Binlog là WAL của MySQL?"
> Không. WAL phục vụ crash recovery là **redo log** của InnoDB. Binlog là log logic cho replication và PITR, chỉ được ghi lúc commit. [R1][R6]

> [!question]- "Snapshot của REPEATABLE READ được chụp lúc `BEGIN`?"
> Chụp ở lần consistent read **đầu tiên**. Muốn chụp ngay thì dùng `START TRANSACTION WITH CONSISTENT SNAPSHOT`. [R9]

> [!question]- "Transaction chỉ đọc thì vô hại?"
> Một transaction chỉ đọc ở REPEATABLE READ vẫn giữ read view và chặn purge của toàn instance cho tới khi nó kết thúc. [R4]

> [!question]- "History list length là số hàng chưa dọn?"
> Nó đếm undo log của các transaction đã commit chưa được purge. Một transaction sửa một triệu hàng chỉ góp 1; một nghìn transaction mỗi cái sửa một hàng góp 1000. (Quan sát trong lab.)

> [!question]- "`ROLLBACK` thì nhanh, chỉ `COMMIT` mới tốn?"
> Ngược lại so với PostgreSQL. InnoDB commit rẻ (dữ liệu đã ở đúng chỗ), rollback phải áp ngược toàn bộ undo. [R5]

> [!question]- "Sau crash, server phải rollback xong mới nhận kết nối?"
> Chỉ phải áp redo xong. Rollback chạy nền, song song với kết nối mới, và có thể làm kết nối mới vướng khoá. [R5]

> [!question]- "`sync_binlog=1` nghĩa là mỗi transaction một `fsync`?"
> Là mỗi **nhóm commit** một `fsync`. Dưới tải đồng thời, một `fsync` phục vụ nhiều transaction. [R6][D1]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Read view có `up_limit_id = 200`, `low_limit_id = 250`, `m_ids = {200, 215, 230}`. Hàng có `DB_TRX_ID` lần lượt 180, 215, 220, 250. Bản nào thấy được ngay?
> 180: thấy (nhỏ hơn ngưỡng dưới). 215: không (đang chạy lúc chụp). 220: thấy (trong khoảng, không thuộc `m_ids`, tức đã commit trước khi chụp). 250: không (bắt đầu sau khi chụp). Với 215 và 250, InnoDB theo roll pointer tìm bản cũ hơn.

> [!question]- Câu 2. Vì sao insert undo bỏ được ngay khi commit còn update undo thì không?
> Hàng mới chèn không có phiên bản trước; transaction khác hoặc thấy hàng (đã commit) hoặc coi như không có. Update undo chứa phiên bản mà các read view cũ hơn vẫn phải đọc. [R3]

> [!question]- Câu 3. `sync_binlog=0`, `innodb_flush_log_at_trx_commit=1`. Máy mất điện. Điều tệ nhất có thể xảy ra với replica?
> InnoDB trên nguồn giữ các transaction mà phần đuôi binlog chứa chúng đã mất. Replica không bao giờ nhận được chúng: lệch âm thầm. Server có thể báo binlog ngắn hơn mong đợi; phải dựng lại replica. [R6]

> [!question]- Câu 4. Checkpoint age luôn sát trần dù `innodb_max_dirty_pages_pct` còn xa. Hai hướng xử lý và đánh đổi?
> Tăng `innodb_redo_log_capacity` (recovery lâu hơn, cần buffer pool đủ lớn) hoặc tăng tốc ghi nền qua `innodb_io_capacity` (tốn I/O nền, ghi lại page nóng nhiều lần hơn).

> [!question]- Câu 5. Vì sao một truy vấn "covering index" vẫn có thể đọc clustered index?
> Entry secondary index không mang thông tin phiên bản. Nếu entry bị đánh dấu xoá hoặc page đã bị sửa bởi transaction mới hơn view, InnoDB phải tra clustered index để lấy đúng phiên bản. [R3]

> [!question]- Câu 6. Server crash khi một transaction đã ở sync stage xong nhưng chưa tới commit stage. Client có nhận `OK` chưa? Sau recovery transaction còn không? Replica thì sao?
> Client chưa nhận `OK` (kết nối đứt), nhưng transaction **được commit** khi recovery vì `Xid` đã nằm trong binlog. Replica cũng nhận được nó. Đây là ca "kết quả không rõ" phía ứng dụng: phải thiết kế thao tác idempotent hoặc kiểm tra lại sau khi kết nối lại.

---

## 12. Checklist thực hành

- [ ] `innodb_flush_log_at_trx_commit=1` và `sync_binlog=1` trên mọi instance có thể làm nguồn; nếu khác, có văn bản ghi rõ cửa sổ mất dữ liệu chấp nhận.
- [ ] Cảnh báo theo `History list length` và theo tuổi transaction cũ nhất trong `INNODB_TRX`.
- [ ] Phiên rảnh có transaction mở bị giới hạn thời gian ở connection pool hoặc ứng dụng.
- [ ] `innodb_redo_log_capacity` được chọn theo checkpoint age đo ở tải đỉnh, không để mặc định.
- [ ] Thao tác hàng loạt được chia lô; không có transaction nào sửa hàng triệu hàng.
- [ ] Quy trình vận hành ghi rõ: không khởi động lại server để thoát rollback.
- [ ] Ứng dụng xử lý được ca "commit không rõ kết quả" khi kết nối đứt giữa `COMMIT`.
- [ ] Đã thử kịch bản `kill -9` trên môi trường thử và biết recovery mất bao lâu.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Phiên bản hiện hành và cách đánh số | M1, M3 |
| Redo dùng cho crash recovery; LSN chỉ tăng; `innodb_redo_log_capacity` đổi nóng; 32 file, tên `#ib_redoN`, hậu tố `_tmp`; checkpoint LSN ghi trong header file; các biến trạng thái | R1 |
| Undo log là gì; segment/rollback segment; 128 rollback segment; `page_size/16` slot; tối đa bốn undo log mỗi transaction | R2 |
| Ba cột ẩn; delete là update có bit đánh dấu; insert undo và update undo; khuyến nghị commit đều; secondary index không có cột ẩn và mất covering khi gặp entry đã đánh dấu xoá hoặc page mới hơn | R3 |
| Purge, history list, `innodb_purge_threads`, `innodb_purge_batch_size` 300, `innodb_max_purge_lag`, cách xem History list length, hai thủ phạm điển hình | R4 |
| Các bước crash recovery; rollback chạy nền; ước lượng 3–4 lần; PITR bằng binlog | R5 |
| Binlog ghi lúc commit trước khi nhả khoá; binlog cache; `sync_binlog`; thứ tự prepare → binlog → sync → commit; quét xid khi recovery; lỗi binlog ngắn hơn mong đợi | R6 |
| `binlog_group_commit_sync_delay`, `_no_delay_count`, `binlog_cache_size` 32768, `binlog_expire_logs_seconds` 30 ngày, `binlog_format` mặc định ROW | R7 |
| `innodb_flush_log_at_trx_commit` 0/1/2, `innodb_flush_log_at_timeout`, `innodb_force_recovery` | R8 |
| Thời điểm chụp snapshot ở RR và RC; snapshot không áp cho DML | R9 |
| Hai undo tablespace mặc định 16 MiB, tối đa 127; cắt tự động theo `innodb_max_undo_log_size` 1 GiB | R10 |
| Các trường của `ReadView` và thứ tự kiểm tra trong `changes_visible` | S4 |
| mtr chép vào log buffer theo dải LSN; `recent_written`; các luồng log_writer/log_flusher/log_checkpointer; luồng người dùng chờ `flushed_to_disk_lsn`; ràng buộc của fuzzy checkpoint | B1 |
| Các stage và hàng đợi của binlog group commit; leader/follower | D1 |
| Sharp checkpoint, mốc 75%, adaptive flushing | I10 |
| Doublewrite dùng khi recovery | I5 |
| Mọi số liệu lab (LSN, history list, thời gian, số lần sync, kết quả sau `kill -9`) | Tôi đo trực tiếp trên MySQL 8.0.46 ngày 2026-12-23 |

### Danh mục nguồn

- **M1** — *MySQL Releases: Innovation and LTS*: https://dev.mysql.com/doc/refman/26.10/en/mysql-releases.html
- **M3** — Oracle MySQL blog, *The October 2026 MySQL releases are now available*: https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **R1** — *Redo Log*: https://dev.mysql.com/doc/refman/8.4/en/innodb-redo-log.html
- **R2** — *Undo Logs*: https://dev.mysql.com/doc/refman/8.4/en/innodb-undo-logs.html
- **R3** — *InnoDB Multi-Versioning*: https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html
- **R4** — *Purge Configuration*: https://dev.mysql.com/doc/refman/8.4/en/innodb-purge-configuration.html
- **R5** — *InnoDB Recovery*: https://dev.mysql.com/doc/refman/8.4/en/innodb-recovery.html
- **R6** — *The Binary Log*: https://dev.mysql.com/doc/refman/8.4/en/binary-log.html
- **R7** — *Binary Logging Options and Variables*: https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html
- **R8** — *InnoDB Startup Options and System Variables*: https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html
- **R9** — *Consistent Nonlocking Reads*: https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html
- **R10** — *Undo Tablespaces*: https://dev.mysql.com/doc/refman/8.4/en/innodb-undo-tablespaces.html
- **S4** — Mã nguồn MySQL 8.4, `read0types.h`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/include/read0types.h
- **B1** — MySQL Server blog (lưu trữ), *MySQL 8.0: New Lock free, scalable WAL design*: https://dev.mysql.com/blog-archive/mysql-8-0-new-lock-free-scalable-wal-design/
- **D1** — MySQL source documentation, `Commit_stage_manager`: https://dev.mysql.com/doc/dev/mysql-server/latest/classCommit__stage__manager.html
- **I5** — *Doublewrite Buffer*: https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html
- **I10** — *Configuring Buffer Pool Flushing*: https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool-flushing.html

> Lưu ý trung thực: (1) Lab chạy trên **8.0.46**, không phải 8.4/9.7/26.10. (2) Các điểm ◇ là kiến thức nền **chưa mở nguồn đối chiếu** trong đợt này: toàn bộ cột PostgreSQL trong các bảng so sánh và nhận xét về WAL/recovery của PostgreSQL; việc thay đổi lên undo page cũng sinh redo; khác biệt giữa `mysqld` chết và máy sập ở mức `innodb_flush_log_at_trx_commit=2`; dòng (2 hoặc 0, 1) trong ma trận độ bền. (3) Mô tả bước PREPARE (InnoDB ghi trạng thái PREPARED kèm XID) dựa trên mô tả hành vi trong R6; tôi không mở mã nguồn phần này. (4) Trang D1 chỉ mô tả hàng đợi và cơ chế leader/follower; diễn giải "flush stage đưa redo của nhóm xuống đĩa" dựa trên mô tả hàng đợi "flushed to the engine" và trên số lần sync file redo quan sát được, không phải trên một câu khẳng định trực tiếp của tài liệu. (5) Thí nghiệm crash dùng `kill -9`, không mô phỏng mất điện. (6) Tôi không lấy được định nghĩa của `binlog_order_commits` (trang R7 bị cắt); chỉ xác nhận mặc định `ON` qua lab. (7) Tài liệu R1 không nêu mặc định của `innodb_redo_log_capacity`; con số 100 MB là giá trị quan sát trên 8.0.46. (8) Trang R10 tự mâu thuẫn về giới hạn số lần truncate giữa hai checkpoint (64 và 50000); bài không dùng con số này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01 InnoDB: kiến trúc page, index và buffer pool]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03 Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
