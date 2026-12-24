---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mysql, innodb, relational, backup, restore, pitr, xtrabackup, mysqldump, binlog, gtid, learning]
aliases: [MySQL backup, MySQL PITR, XtraBackup, mysqldump single-transaction, mydumper, MySQL point-in-time recovery]
---

# REL-MY-09 — Backup và PITR: logical, physical, XtraBackup, binlog

> **Bài này dành cho ai?** Bạn biết `pg_basebackup` + WAL archiving của PostgreSQL và cần hiểu bên MySQL: một bản backup "nhất quán" được tạo ra bằng cơ chế gì khi server vẫn đang ghi, vì sao khôi phục chậm hơn backup nhiều lần, và những cách một quy trình PITR thất bại mà **không báo lỗi**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Nên đọc [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] (redo, undo, binlog) và [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]] (GTID) trước.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. XtraBackup chép file đang bị sửa liên tục. Vì sao bản chép đó vẫn khôi phục ra dữ liệu nhất quán?
> 2. `mysqldump --single-transaction` "không khoá" thật sự khoá gì, và lệnh nào của phiên khác làm hỏng nó?
> 3. Backup mất 5 phút. Vì sao khôi phục có thể mất cả giờ, và phần nào của RTO không song song hoá được?
> 4. Ai đó `DELETE` nhầm lúc 10:05. Làm sao khôi phục mà vẫn giữ các giao dịch sau 10:05?
> 5. Vì sao replay binlog có thể trả về thành công mà không thay đổi một hàng nào?
> 6. Replica có phải là backup không?

> [!summary] TL;DR (8 dòng)
> 1. **Logical backup** (mysqldump, mydumper, MySQL Shell) xuất câu lệnh/dữ liệu; **physical backup** (XtraBackup, MySQL Enterprise Backup, clone plugin, snapshot đĩa) chép page.
> 2. Physical backup nóng tạo ra bản chép **mờ** (mỗi page một thời điểm); **redo** chép kèm đưa mọi page về cùng một LSN, **undo** rollback phần dở dang.
> 3. Logical dump nhất quán nhờ một **read view** MVCC; read view không cách ly được **DDL** và chặn **purge** suốt lượt dump.
> 4. **PITR = bản nền + binlog từ đúng toạ độ của bản nền**. Không có binlog liên tục thì chỉ khôi phục được về thời điểm backup.
> 5. Với GTID, server **bỏ qua im lặng** transaction đã có trong `gtid_executed`.
> 6. Khôi phục thường đắt hơn backup (dựng lại index, replay tuần tự). RTO chỉ biết được bằng cách **đo**.
> 7. Replica chép cả lệnh `DELETE` nhầm; nó là HA, không phải backup.
> 8. Backup chưa từng được khôi phục thử thì chưa phải backup.

---

## 0. Ẩn dụ: chụp ảnh một công trường đang thi công

| Công trường | MySQL |
|---|---|
| Chép lại bản vẽ từng hạng mục thành danh sách hướng dẫn "xây cái này, rồi cái kia" | Logical backup: xuất SQL, khôi phục bằng cách làm lại từ đầu |
| Chụp ảnh từng góc công trường, mỗi góc một lúc | Physical backup: chép file |
| Camera ghi liên tục mọi thay đổi trong lúc đi chụp | Luồng chép redo |
| Dùng băng ghi hình "tua" mọi tấm ảnh về cùng một phút | Prepare: áp redo |
| Gỡ những bức tường đang xây dở | Prepare: áp undo |
| Nhật ký thi công sau phút đó, làm lại tới đúng dòng cần dừng | PITR bằng binlog |

---

## 1. Phiên bản và môi trường lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - LTS hiện hành 9.7 (9.7.4) và 8.4 (8.4.13), Innovation 26.10. **8.0 đã hết Extended Support ngày 30/04/2026** (bản cuối 8.0.46). [E1]
> - XtraBackup phải **cùng dòng major** với server: 8.4.x cho server 8.4.x; lệch thì dừng với lỗi, `--no-server-version-check` chỉ vượt được trong một số trường hợp và kết quả có thể hỏng. [X2] Dòng 9.7 đã có bản 9.7.2-3 (26/11/2026). [X3]
> - **Lab chạy trên 8.0.46** (gói Ubuntu 24.04) với **percona-xtrabackup 8.0.35-30**, mydumper 0.10.1, `gtid_mode=ON`, `sync_binlog=1`, buffer pool 512 MB, 2 vCPU. Đây là dòng đã EOL; dùng để quan sát cơ chế, không phải để khuyến nghị phiên bản. Không chạy trên 8.4/9.7.
> - Dữ liệu lab: schema `shop` khoảng 409 MB trên đĩa (`orders` 1 500 000 hàng, `audit` 300 000 hàng).

---

## 2. Phân loại theo thứ được chép

| Cách | Thứ được chép | Nhất quán nhờ | Khôi phục | Điểm yếu chính |
|---|---|---|---|---|
| mysqldump | SQL | Read view (InnoDB) | Chạy lại SQL | Một luồng, chậm khi lớn [B3] |
| mydumper, MySQL Shell dump | Dữ liệu chia chunk, nhiều file | Nhiều snapshot được đồng bộ bằng khoá ngắn [B9] | Nạp song song | Vẫn phải dựng lại index |
| XtraBackup / MySQL Enterprise Backup | Page + redo | Redo + undo khi prepare [X1] | Chép file lại | Gắn với phiên bản server [X2] |
| Clone plugin | Page InnoDB, từ server sang server | Trong server | Dùng ngay | Không chép binlog, config, dữ liệu non-InnoDB; không qua khác series [B6] |
| Snapshot đĩa (LVM, ZFS, cloud) | Block | Crash recovery, hoặc khoá lúc chụp | Gắn đĩa, khởi động | Phải chụp nguyên tử mọi volume |
| Chép binlog liên tục | Sự kiện logic | Thứ tự commit | Replay | Không dùng một mình được |

Tài liệu nói mysqldump không nhằm làm giải pháp nhanh hay mở rộng được cho lượng dữ liệu lớn, vì khôi phục phải chạy lại SQL, chèn và dựng index; khi đó physical backup phù hợp hơn. [B3] Sao chép file InnoDB bằng `cp` khi server đang chạy **không** hợp lệ. [B1]

**MySQL Shell** (`util.dumpInstance`, mặc định 4 luồng) làm nhất quán như sau: lấy global read lock, mỗi luồng mở `START TRANSACTION WITH CONSISTENT SNAPSHOT`, rồi chuyển sang `LOCK INSTANCE FOR BACKUP` và nhả global read lock. [B9] Nhờ vậy N luồng nhìn cùng một trạng thái, còn DML chỉ bị chặn trong tích tắc.

---

## 3. Physical backup nóng: XtraBackup

![[Database-Mastery/assets/dbm-rel-my-09-xtrabackup-redo-prepare.svg]]

### 3.1 Thứ tự thao tác

Theo tài liệu 8.4 [X1]:

1. **`LOCK INSTANCE FOR BACKUP`**: chặn DDL và các thao tác tạo/đổi tên/xoá file, `TRUNCATE`, `OPTIMIZE`, quản lý tài khoản; **DML vẫn chạy**. [B5]
2. Ghi nhận **checkpoint LSN**, khởi động luồng chép redo từ đó vào `xtrabackup_logfile`, liên tục đuổi theo đầu log.
3. Chép `ibdata1`, undo tablespace, mọi `.ibd` (song song theo `--parallel`).
4. Chép file non-InnoDB (có bảng MyISAM thì phải dùng `FLUSH TABLES WITH READ LOCK`, chặn cả ghi InnoDB).
5. **Điểm nhất quán**: `FLUSH NO_WRITE_TO_BINLOG BINARY LOGS`, rồi đọc `performance_schema.log_status` để lấy đồng thời toạ độ binlog, tập GTID và LSN. Bảng này chỉ chặn ghi log đủ lâu để điền dữ liệu. [B7]
6. Luồng redo chép tới LSN đó rồi dừng; nhả khoá; ghi `xtrabackup_checkpoints` và `xtrabackup_binlog_info`.

Điểm nhất quán của bản backup là **lúc kết thúc**, không phải lúc bắt đầu.

### 3.2 Vì sao bản chép mờ vẫn đúng

Page A được chép ở phút 1, page B ở phút 4; một transaction sửa cả hai ở phút 2. Trên đĩa bản chép: A cũ, B mới. Vì redo từ checkpoint LSN lúc bắt đầu được giữ đủ, khi **prepare** InnoDB chạy đúng thuật toán crash recovery: mỗi bản ghi redo chỉ áp lên page nếu page LSN cũ hơn nó, nên A được đưa tiến lên, B được bỏ qua. Sau đó undo rollback những gì chưa commit. [X1]

Hai điều kiện ngầm:

- **Redo phải liền mạch.** Mất một đoạn là mất khả năng prepare (mục 8.1).
- **DDL không được đổi cấu trúc file giữa chừng**, lý do của backup lock.

### 3.3 Incremental

Mỗi page mang LSN của lần sửa cuối. Bản incremental chỉ lấy page có LSN mới hơn `to_lsn` của bản trước. [X1] Trong lab:

```
full:        from_lsn = 0          to_lsn = 506710758     527 MB
incremental: from_lsn = 506710758  to_lsn = 524012337     186 MB
```

`from_lsn` của bản sau khớp `to_lsn` của bản trước: đó là chuỗi. Khi prepare, bản full và mọi incremental trừ bản cuối dùng `--apply-log-only` (chỉ redo, không rollback), vì rollback sớm sẽ làm bản sau không áp chồng được. [X1][X4] Thiếu hoặc sai thứ tự một mắt xích thì prepare thất bại. [X1]

Cái giá: nếu không có cơ chế theo dõi page đổi ở phía server, XtraBackup vẫn phải **đọc** mọi page để so LSN; incremental tiết kiệm dung lượng lưu trữ và băng thông hơn là thời gian đọc đĩa. ◇

---

## 4. Logical dump và read view

![[Database-Mastery/assets/dbm-rel-my-09-dump-snapshot-ddl.svg]]

Chuỗi lệnh thật mà `mysqldump --single-transaction --source-data` gửi (lấy từ general log của lab):

```
FLUSH TABLES
FLUSH TABLES WITH READ LOCK
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ
START TRANSACTION WITH CONSISTENT SNAPSHOT
SELECT @@GLOBAL.GTID_EXECUTED
SHOW MASTER STATUS
UNLOCK TABLES
... SAVEPOINT sp; SELECT ... từng bảng
```

- Global read lock chỉ giữ để **toạ độ binlog khớp với snapshot**. Nếu đang có câu `UPDATE` chạy lâu, `FLUSH TABLES WITH READ LOCK` phải chờ nó, và mọi lệnh ghi đến sau xếp hàng: server có thể đứng cho tới khi câu lệnh dài kết thúc. [B3]
- Chỉ bảng InnoDB nhất quán; MyISAM, MEMORY vẫn thay đổi được trong lúc dump. [B3]
- Trong lúc dump, phiên khác **không được** chạy `ALTER`, `CREATE`, `DROP`, `RENAME`, `TRUNCATE TABLE`: consistent read không cách ly khỏi chúng, kết quả sai hoặc lỗi. [B3]

`--set-gtid-purged` mặc định `AUTO`: file dump chèn `SET @@GLOBAL.gtid_purged` (tập GTID của **cả server**, kể cả khi chỉ dump một phần) và `SET @@SESSION.sql_log_bin=0`. [B3] Hệ quả: nạp file đó vào một server đang chạy sẽ không được ghi binlog, tức replica của server đó **không nhận được gì**.

---

## 5. PITR: bản nền cộng binlog

![[Database-Mastery/assets/dbm-rel-my-09-pitr-gtid.svg]]

PITR là replay binlog lên bản nền, bắt đầu từ toạ độ mà bản nền ghi lại (`xtrabackup_binlog_info`, hoặc dòng toạ độ trong dump). Ba quy tắc:

1. **Một kết nối duy nhất cho mọi file binlog**: `mysqlbinlog binlog.000001 binlog.000002 | mysql`, không chạy từng file một. [B4] Trạng thái phiên (ví dụ bảng tạm) mất khi kết nối đóng. [P1]
2. **Dừng theo vị trí hoặc GTID, không theo thời gian.** `--stop-datetime` có nguy cơ sót sự kiện; chỉ nên dùng thời gian để *tìm* vị trí. [B4b]
3. **Binlog phải còn.** `binlog_expire_logs_seconds` mặc định 30 ngày; việc xoá xảy ra lúc khởi động và khi xoay log. [B10] Và binlog nằm cùng đĩa với dữ liệu thì mất cùng dữ liệu: phải đẩy ra ngoài, ví dụ `mysqlbinlog --read-from-remote-server --raw --stop-never` giữ bản sao sống. [B11]

Một cách replay khác là gắn binlog vào một "source giả" rồi để replication áp (dùng `START REPLICA UNTIL`), tránh được việc một lỗi giữa chừng buộc làm lại từ đầu. [P1] (Bài của Percona năm 2017, dùng cú pháp cũ.)

---

## 6. So với PostgreSQL

| | MySQL | PostgreSQL ◇ |
|---|---|---|
| Bản nền vật lý | XtraBackup (bên thứ ba), MEB (Enterprise), clone | `pg_basebackup` (có sẵn) |
| Log dùng cho PITR | **Binlog** (logic), khác log crash recovery | WAL, cùng một log |
| Đích khôi phục | Vị trí, GTID, (thời gian) | `recovery_target_time/lsn/xid/name` |
| Bỏ qua **một** transaction rồi áp tiếp | Được (`--exclude-gtids`, hoặc dừng rồi chạy tiếp từ vị trí sau) | Không, replay WAL vật lý không nhảy qua được |
| Replay | Chạy lại thay đổi logic, cần khoá, cập nhật index | Áp thay đổi mức block |

Khả năng "bỏ đúng một transaction" đến từ tính logic của binlog, và cũng là rủi ro: transaction sau có thể phụ thuộc vào transaction bị bỏ (mục 8.3).

---

## 7. Đo thời gian: backup và khôi phục

Đã chạy, cùng dữ liệu, một máy, dữ liệu nằm trong cache (số tuyệt đối **không** ngoại suy được):

| Công cụ | Backup | Khôi phục | Kích thước |
|---|---|---|---|
| mysqldump | 1,4 s | 12,9 s (một luồng) | 262 MB SQL |
| mydumper / myloader, 4 luồng | 0,7 s | 10,3 s | 253 MB |
| XtraBackup | 4,8 s | prepare 4,4 s + copy-back 0,4 s + khởi động 1,1 s | 629 MB (cả instance) |

Đọc bảng này:

- Logical: khôi phục chậm hơn dump **9 đến 14 lần** ở đây, vì phải chèn lại và dựng secondary index.
- XtraBackup chậm hơn ở cỡ nhỏ: nó chép cả instance và một đoạn redo lớn (lab vừa nạp dữ liệu xong nên còn nhiều redo). Lợi thế của nó lộ ra khi dữ liệu lớn, index nhiều; lab này **không** đủ lớn để chứng minh điểm đó.
- 2 vCPU làm `-t 4` không phát huy.

---

## 8. Những vấn đề hóc búa

### 8.1 Redo bị ghi đè trước khi kịp chép

**Hiện tượng.** Backup chạy tốt nhiều tháng, rồi bắt đầu lỗi đúng giờ có batch ghi lớn.

**Cơ chế.** Redo là vòng tròn; server tái sử dụng file khi checkpoint đã qua. Luồng chép của công cụ backup chậm hơn tốc độ sinh redo thì đoạn chưa chép bị mất. [B8]

**Đo** (đã chạy). Hạ `innodb_redo_log_capacity` xuống 8 MB, ba luồng `UPDATE` dải 20 000 hàng liên tục:

| Chạy | Kết quả |
|---|---|
| XtraBackup mặc định | Thất bại sau 1,6 s: `Cannot open redo log file. Please consider increasing innodb_redo_log_capacity`, `read_logfile() failed` |
| Thêm `--register-redo-log-consumer` | `completed OK!` sau 3,7 s |

Trong lần thứ hai, redo sinh ra khoảng 44 MB trong 3,7 s so với 40 MB trong 1,6 s ở lần đầu: tốc độ ghi của server **giảm còn chừng một nửa**. Đó là giá của tuỳ chọn này theo quan sát: server không tái sử dụng phần redo người tiêu thụ chưa đọc, nên writer phải chờ. ◇ (Tôi không mở được trang tài liệu của tuỳ chọn; mô tả cơ chế là diễn giải từ kết quả.) Cấu hình 8 MB là cực đoan, cố ý để tái hiện.

**Xử lý.** Tăng `innodb_redo_log_capacity` (đổi nóng được); đưa đích backup sang thiết bị khác; redo log archiving (`innodb_redo_log_archive_dirs`, `innodb_redo_log_archive_start()`) ghi thêm bản tuần tự của redo cho công cụ backup đọc, hiện được MEB dùng khi cấu hình. [B8] Chỉ dùng consumer khi chấp nhận server bị ghìm trong lúc backup.

**Phát hiện.** So tốc độ tăng `Innodb_redo_log_current_lsn` ở giờ đỉnh với `innodb_redo_log_capacity`: capacity chia cho tốc độ là số giây luồng chép được phép tụt lại.

### 8.2 DDL giữa lượt dump và purge bị chặn

**Hiện tượng.** (a) Dump đêm thỉnh thoảng lỗi `Table definition has changed`, hoặc tệ hơn: script không kiểm tra exit code và lưu lại một file **thiếu bảng**. (b) Trong giờ dump, truy vấn lên hàng nóng chậm dần.

**Đo** (đã chạy). Dump schema `shop` qua một đường ống bị giữ 6 giây khi đang đọc bảng `audit`, rồi chạy DDL lên bảng chưa dump:

| DDL chen vào | Kết quả dump | Số `INSERT` của `orders` trong file |
|---|---|---|
| `ALTER TABLE orders ADD COLUMN c1 INT, ALGORITHM=INSTANT` (xong sau 0,3 s) | exit 3, `Error in field count for table: orders` | 0 |
| `ALTER TABLE orders FORCE, ALGORITHM=INPLACE` | exit 3, `Error 1412: Table definition has changed` | 0 |
| `TRUNCATE TABLE orders_copy` | exit 3, lỗi 1412 ở `orders_copy` | đủ (204), nhưng `orders_copy` 0 |

DDL **không bị dump chặn**: mysqldump dùng savepoint để nhả metadata lock sau mỗi bảng. ◇ File kết quả vẫn tồn tại, có kích thước lớn, trông như hợp lệ.

Về purge: để dump đứng và cho một luồng ghi chạy 30 giây, `trx_rseg_history_len` đi từ **21 lên 58 755**, về 0 sau khi dump kết thúc. Cơ chế giống transaction mở lâu ở REL-MY-02.

**Xử lý.** Kiểm tra exit code và dòng `-- Dump completed` cuối file; dùng `set -o pipefail` khi nối sang nén; cấm DDL trong cửa sổ backup hoặc dùng công cụ lấy `LOCK INSTANCE FOR BACKUP` (chặn DDL mà không chặn DML [B5]); chạy dump trên replica; dữ liệu lớn thì chuyển physical.

### 8.3 `DELETE` nhầm: khôi phục một phần mà giữ giao dịch sau đó

**Hiện tượng.** `DELETE FROM orders WHERE id <= 100000` thiếu điều kiện; phát hiện sau đó nhiều phút, ứng dụng vẫn đang ghi.

**Đo** (đã chạy, toàn bộ quy trình). Một client liên tục `UPDATE orders` và `INSERT audit`; chụp full, rồi incremental, rồi xoá nhầm, rồi ghi thêm vài giây.

```bash
# 1. Dựng bản nền
xtrabackup --prepare --apply-log-only --target-dir=prep
xtrabackup --prepare --target-dir=prep --incremental-dir=incr
xtrabackup --defaults-file=d2.cnf --copy-back --target-dir=prep
# 2. Tìm GTID của lệnh xoá
mysqlbinlog --verbose --base64-output=decode-rows binlog.000003 \
  | awk '/GTID_NEXT= /{g=$0} /### DELETE FROM/{print g; exit}'
# 3. Replay từ toạ độ của incremental, bỏ đúng transaction đó
mysqlbinlog --start-position=742 --exclude-gtids=<uuid>:63533 binlog.000003 \
  | mysql --binary-mode
```

Kết quả: instance khôi phục có đủ 1 500 000 hàng `orders`; 1 400 000 hàng không bị xoá có `SUM(amount)` **bằng đúng** server gốc (699 333 212); `audit` 335 591 hàng, khớp; `gtid_executed` có đúng một lỗ tại 63533.

**Giới hạn.** Bỏ một transaction chỉ an toàn khi các transaction sau không phụ thuộc nó. Ở đây `UPDATE` vào hàng đã bị xoá không sinh row event, nên 100 000 hàng khôi phục **thiếu** các lần cộng `amount` mà ứng dụng "tưởng" đã làm sau lúc xoá. Nếu sau đó có `INSERT` lại cùng khoá, replay sẽ lỗi trùng khoá. Binlog không biết ý định nghiệp vụ.

**Xử lý thực tế.** Khôi phục ra **instance riêng**, đối chiếu, rồi chỉ chép các hàng cần thiết về production; không thay cả production bằng bản khôi phục. Binlog ROW với `binlog_row_image=FULL` còn giữ ảnh hàng cũ, nên với sự cố nhỏ có thể dựng câu lệnh bù trực tiếp từ binlog. ◇

### 8.4 Replay "thành công" mà không làm gì

**Hiện tượng.** DBA replay binlog lên server đang chạy để lấy lại dữ liệu; lệnh chạy xong, exit 0, dữ liệu vẫn thiếu.

**Cơ chế.** Khi một GTID đã commit trên server, mọi lần chạy transaction cùng GTID bị **bỏ qua, không lỗi, không câu lệnh nào được thực thi**. [B12] Binlog chứa `SET @@SESSION.GTID_NEXT=...`, nên replay chịu đúng quy tắc đó.

**Đo** (đã chạy). Trên instance vừa khôi phục, xoá 591 hàng `audit`, rồi chạy lại đúng lệnh replay: `rc=0` sau 8,2 s, bảng vẫn 335 000 hàng.

**Xử lý.** Replay lên instance chưa có các GTID đó. Nếu buộc phải áp vào server đang có, `mysqlbinlog --skip-gtids` bỏ dòng GTID khỏi output để transaction nhận GTID mới [B11]; đi kèm rủi ro áp **hai lần** những gì vốn đã có, nên phải lọc rất hẹp.

### 8.5 RTO bị quyết định bởi replay

**Hiện tượng.** Full backup khôi phục 30 phút, nhưng tổng sự cố kéo dài nhiều giờ.

**Cơ chế.** `mysqlbinlog | mysql` là **một kết nối, tuần tự**, mỗi transaction một lần commit bền. Server gốc có nhiều client và group commit; replay thì không.

**Đo** (đã chạy): 26 269 transaction nhỏ mất 21 giây, khoảng **1 250 transaction/s**, gồm cả chi phí giải mã. Ở tốc độ đó, một ngày binlog của hệ ghi 2 000 transaction/s cần hơn một ngày rưỡi: **không bao giờ đuổi kịp** yêu cầu RTO.

**Xử lý.** Backup nền dày hơn (incremental) để đoạn replay ngắn; áp binlog bằng applier song song của replication thay vì `mysql` client [P1] (xem REL-MY-04); giữ một **delayed replica** (`SOURCE_DELAY`) làm "bản nền sống" cho sự cố logic ◇. Công thức ước lượng: `RTO = lấy file về + prepare + khởi động + (lượng transaction từ bản nền) / (tốc độ replay đo được) + đối chiếu`.

### 8.6 Khôi phục đúng nhưng cluster sai

**Hiện tượng.** Instance khôi phục được nối vào replication thì lỗi, hoặc tệ hơn, nhận/đẩy transaction không mong muốn.

**Cơ chế.** Bốn thứ đi kèm dữ liệu:

- **`auto.cnf` / `server_uuid`**: clone đĩa hay chép datadir giữ nguyên UUID, hai server trùng định danh. ◇ Trong lab, instance dựng bằng `--copy-back` có UUID **mới**.
- **`gtid_executed`** phải khớp dữ liệu; sai lệch làm replica thiếu hoặc áp trùng.
- **Khoá mã hoá** (nếu bật encryption at rest): không có keyring thì bản backup vô dụng. ◇
- **Cấu hình**: clone plugin không chép config [B6]; `lower_case_table_names`, `innodb_page_size` sai thì không khởi động được. ◇

**Xử lý.** Backup cả cấu hình và khoá (tách nơi lưu); bản khôi phục khởi động với `skip-replica-start`, `read_only`, không để ứng dụng tìm thấy cho tới khi đối chiếu xong. ◇

### 8.7 Backup chưa được kiểm chứng

**Hiện tượng.** Ngày cần khôi phục mới biết: file cụt, thiếu binlog ở giữa, công cụ không đọc được phiên bản, khôi phục vượt RTO nhiều lần.

**Cơ chế.** Mọi lỗi ở 8.1–8.4 đều là lỗi **chỉ lộ khi khôi phục** hoặc nằm trong log không ai đọc.

**Xử lý.** Job định kỳ: khôi phục tự động vào máy trống → khởi động → `CHECK TABLE` / đếm / checksum nghiệp vụ → replay binlog tới một mốc → ghi **thời gian** thực tế. Cảnh báo theo "tuổi của lần khôi phục thử thành công gần nhất", không chỉ theo "backup hôm nay chạy xong". Kiểm tra chuỗi binlog liên tục (không thiếu số thứ tự). Giữ ít nhất một bản **bất biến**, khác tài khoản/khác vùng.

---

## 9. Lab tự chạy

> [!info] Đã chạy thật
> Mục 4, 7 và 8.1–8.5: MySQL 8.0.46 + XtraBackup 8.0.35-30 + mydumper 0.10.1, ngày 2026-12-24, mọi instance trên một máy. **Chưa chạy**: clone plugin, MySQL Shell dump, redo log archiving, `--skip-gtids`, delayed replica, encryption.

Tạo dữ liệu và dump:

```sql
CREATE TABLE orders(id BIGINT AUTO_INCREMENT PRIMARY KEY, customer_id INT NOT NULL,
  status VARCHAR(10) NOT NULL, amount INT NOT NULL, created DATETIME NOT NULL,
  pad CHAR(120) NOT NULL, KEY ix_cust(customer_id), KEY ix_created(created));
SET SESSION cte_max_recursion_depth=2000000;
INSERT INTO orders(customer_id,status,amount,created,pad)
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<1500000)
SELECT n%50000,'NEW',n%1000,'2026-01-01'+INTERVAL n SECOND, REPEAT(MD5(n),3) FROM s;
```

```bash
mysqldump --single-transaction --source-data=2 --set-gtid-purged=ON shop > dump.sql
mydumper -B shop -o md -t 4 -r 100000     && myloader -d md -t 4 -o
xtrabackup --backup --target-dir=full
xtrabackup --backup --target-dir=incr --incremental-basedir=full
```

Tái hiện mục 8.2 (dump bị giữ để có cửa sổ chạy DDL):

```bash
(mysqldump --single-transaction shop; echo "rc=$?" >&2) | (sleep 6; cat > d.sql) &
sleep 2; mysql -e "ALTER TABLE shop.orders FORCE, ALGORITHM=INPLACE"; wait
```

```sql
SELECT count FROM information_schema.innodb_metrics WHERE name='trx_rseg_history_len';
```

---

## 10. Hiểu lầm thường gặp

> [!question]- "Có replica rồi thì không cần backup?"
> Replica áp trung thành mọi `DROP`, `DELETE` nhầm. Replica chống hỏng máy, không chống lỗi logic.

> [!question]- "`--single-transaction` là không khoá gì?"
> Khi cần toạ độ binlog nó lấy global read lock ngắn, và lock đó có thể phải chờ câu lệnh dài, kéo cả hàng đợi ghi. [B3] Nó cũng không bảo vệ khỏi DDL.

> [!question]- "Snapshot đĩa là đủ?"
> Đủ nếu chụp nguyên tử mọi volume chứa data, redo, undo (khi đó giống crash recovery ◇). Nhiều volume chụp lệch thời điểm thì không. Tài liệu minh hoạ cách chụp dưới `FLUSH TABLES WITH READ LOCK`. [B1]

> [!question]- "Binlog là backup?"
> Binlog chỉ là phần thay đổi. Thiếu bản nền, hoặc binlog đầu đã hết hạn, thì không dựng lại được.

> [!question]- "File backup to bằng mọi khi nghĩa là tốt?"
> Lượt dump hỏng vì DDL vẫn để lại hàng trăm MB (mục 8.2).

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Full xtrabackup chạy từ 01:00 tới 02:30. Bản khôi phục phản ánh thời điểm nào?
> Gần 02:30, lúc đọc `log_status`, không phải 01:00. Redo trong khoảng đó được chép kèm và áp khi prepare. [X1]

> [!question]- Câu 2. Chuỗi full → inc1 → inc2. Lệnh prepare nào không được có `--apply-log-only`?
> Chỉ lần cuối (inc2). Full và inc1 phải có, nếu không transaction dở dang bị rollback sớm và inc sau không áp đúng. [X1]

> [!question]- Câu 3. Vì sao dừng PITR bằng `--stop-datetime` nguy hiểm?
> Thời gian trong sự kiện có độ phân giải thô và thứ tự commit không đơn điệu theo thời gian ◇; tài liệu khuyên dùng thời gian để tìm, rồi dừng theo vị trí. [B4b]

> [!question]- Câu 4. Nạp dump có `SET sql_log_bin=0` vào primary đang có replica. Replica thấy gì?
> Không gì cả: dữ liệu nạp không vào binlog. [B3] Primary và replica lệch cho tới khi dựng lại hoặc nạp riêng.

> [!question]- Câu 5. Redo capacity 2 GB, giờ đỉnh sinh 40 MB/s. Luồng chép backup được phép đứng bao lâu?
> Tối đa khoảng 50 giây, thực tế ít hơn vì không phải toàn bộ capacity là vùng chưa ghi đè được. ◇

---

## 12. Checklist thực hành

- [ ] RPO và RTO được viết ra bằng số; RTO đã **đo** bằng một lần khôi phục thật.
- [ ] Công cụ backup cùng dòng major với server; kế hoạch nâng cấp gồm cả công cụ (8.0 đã EOL).
- [ ] Binlog được chép liên tục ra ngoài máy; thời gian giữ dài hơn khoảng cách giữa hai bản nền cộng biên an toàn.
- [ ] Mỗi bản backup lưu kèm toạ độ binlog/GTID, cấu hình, phiên bản, và khoá mã hoá (nơi khác).
- [ ] Script kiểm tra exit code, `pipefail`, dòng kết thúc file.
- [ ] Không chạy DDL trong cửa sổ logical dump; theo dõi history list trong lúc dump.
- [ ] `innodb_redo_log_capacity` đủ cho tốc độ ghi đỉnh trong lúc backup.
- [ ] Runbook PITR ghi rõ: khôi phục ra instance riêng, cách tìm GTID gây lỗi, cách đối chiếu, ai quyết định chép dữ liệu về.
- [ ] Có bản sao bất biến ngoài tầm với của tài khoản database production.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · Bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản, EOL của 8.0 | E1 |
| Thứ tự backup/prepare/copy-back, incremental theo LSN | X1 |
| Quy tắc khớp phiên bản XtraBackup | X2, X3 |
| `--apply-log-only` | X1, X4 |
| Các phương pháp backup, không chép file InnoDB đang chạy, snapshot | B1 |
| `--single-transaction`, DDL, `--source-data`, `--set-gtid-purged`, giới hạn mysqldump | B3 |
| Replay một kết nối | B4 |
| Ưu tiên vị trí hơn datetime | B4b |
| `LOCK INSTANCE FOR BACKUP` | B5 |
| Giới hạn clone plugin | B6 |
| `log_status` | B7 |
| Redo bị ghi đè, redo log archiving | B8 |
| Cách MySQL Shell dump làm nhất quán | B9 |
| Hết hạn binlog | B10 |
| `--raw`, `--stop-never`, `--skip-gtids` | B11 |
| GTID trùng bị bỏ qua | B12 |
| Lỗi replay từng file, replay bằng replication | P1 |
| Mọi số liệu và thông báo lỗi lab | Tôi đo trên 8.0.46 ngày 2026-12-24 |

### Danh mục nguồn

- **E1** — https://endoflife.date/mysql (trang tổng hợp bên thứ ba)
- **X1** — https://docs.percona.com/percona-xtrabackup/8.4/how-xtrabackup-works.html
- **X2** — https://docs.percona.com/percona-xtrabackup/8.4/server-backup-version-comparison.html
- **X3** — https://docs.percona.com/percona-xtrabackup/9.7/release-notes/release-notes.html
- **X4** — https://manpages.ubuntu.com/manpages/plucky/man1/xtrabackup.1.html
- **B1** — https://dev.mysql.com/doc/refman/8.4/en/backup-methods.html
- **B3** — https://dev.mysql.com/doc/refman/8.4/en/mysqldump.html
- **B4** — https://dev.mysql.com/doc/refman/8.4/en/point-in-time-recovery-binlog.html
- **B4b** — https://dev.mysql.com/doc/refman/8.4/en/point-in-time-recovery-positions.html
- **B5** — https://dev.mysql.com/doc/refman/8.4/en/lock-instance-for-backup.html
- **B6** — https://dev.mysql.com/doc/refman/8.4/en/clone-plugin-limitations.html
- **B7** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-log-status-table.html
- **B8** — https://dev.mysql.com/doc/refman/8.4/en/innodb-redo-log.html
- **B9** — https://dev.mysql.com/doc/mysql-shell/8.4/en/mysql-shell-utilities-dump-instance-schema.html
- **B10** — https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html
- **B11** — https://dev.mysql.com/doc/refman/8.4/en/mysqlbinlog.html
- **B12** — https://dev.mysql.com/doc/refman/8.4/en/replication-gtids-concepts.html
- **P1** — Marcelo Altmann, *MySQL Point in Time Recovery the Right Way*, Percona blog, 23/10/2017: https://www.percona.com/blog/mysql-point-in-time-recovery-right-way/

> Lưu ý trung thực: (1) Lab trên 8.0.46 (đã EOL) và XtraBackup 8.0.35, server mới hơn công cụ về số patch; chạy được ở đây không phải cam kết hỗ trợ. (2) Điểm ◇ chưa đối chiếu nguồn: chi phí đọc của incremental; cơ chế `--register-redo-log-consumer` (trang tài liệu không tải được); savepoint nhả MDL trong mysqldump; bảng PostgreSQL; `binlog_row_image` để dựng câu lệnh bù; delayed replica; `server_uuid` khi clone đĩa; keyring; tham số cấu hình bắt buộc khớp; độ phân giải thời gian trong binlog. (3) Số đo thời gian lấy trên dữ liệu nhỏ nằm trong cache, chỉ minh hoạ tỷ lệ. (4) Phép tính "hơn một ngày rưỡi" ở 8.5 là ngoại suy tuyến tính (2000/1250 = 1,6 lần), không phải đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02 Redo, undo, binlog: MVCC, commit hai pha và crash recovery]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
