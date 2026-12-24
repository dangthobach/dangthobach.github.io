---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 34 min
tags: [database, database-mastery, sql-server, backup, recovery, pitr, transaction-log, adr, learning]
aliases: [SQL Server backup, recovery model, log chain, SQL Server PITR, tail-log backup, log truncation]
---

# REL-MS-07 — SQL Server: backup, recovery model, log chain và PITR

> **Bài này dành cho ai?** Bạn biết có job backup chạy mỗi đêm, nhưng chưa chắc trả lời được "lúc 14:40 có người `DELETE` nhầm, ta lấy lại được gì và mất bao lâu".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhánh SQL Server. Bài liên quan: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Ba recovery model khác nhau ở khả năng mất dữ liệu nào?
> 2. Vì sao database `FULL` mà không backup log thì log phình mãi?
> 3. Điều gì làm đứt log chain?
> 4. Tail-log backup là gì, khi nào dùng `NORECOVERY`, khi nào `NO_TRUNCATE`?
> 5. Vì sao rollback một transaction 2 giờ có thể khiến database "kẹt" sau restart, và ADR đổi điều đó thế nào?
> 6. `RESTORE VERIFYONLY` thành công đã đủ yên tâm chưa?

> [!summary] TL;DR (7 dòng)
> 1. Mọi thay đổi ghi vào **transaction log trước** (WAL); log được đánh số bằng LSN tăng dần.
> 2. `SIMPLE` không có log backup nên chỉ khôi phục tới cuối một bản backup; `FULL` cho phép tới một thời điểm.
> 3. Trong `FULL`, **chỉ log backup** (sau checkpoint) mới cho phép cắt log.
> 4. Chuỗi khôi phục: full → differential mới nhất → mọi log sau đó → dừng ở `STOPAT`.
> 5. Crash recovery gồm analysis, redo, undo; ADR làm undo gần như tức thì.
> 6. Trước khi restore đè lên database còn đọc được log, hãy **backup tail** trước.
> 7. Backup chưa được restore thử thì chưa phải backup.

---

## 0. Ẩn dụ: sổ cái và ảnh chụp kho

Full backup là **ảnh chụp toàn bộ kho** vào chủ nhật. Differential là danh sách các kệ đã đổi kể từ ảnh đó. Log backup là các trang **sổ nhật ký** đánh số liên tiếp. Muốn dựng lại kho lúc 14:40: bày theo ảnh, thay các kệ đã đổi, rồi làm lại từng dòng nhật ký tới 14:40. Thiếu một trang giữa chừng thì chỉ dựng được tới trang trước đó.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - **2019:** Accelerated Database Recovery (ADR). [B7]
> - **2022:** Transact-SQL snapshot backup (`SUSPEND_FOR_SNAPSHOT_BACKUP`). [B9]
> - **2025:** nén backup **ZSTD**; full và differential backup chạy được trên secondary replica (trước đó chỉ copy-only); ADR cho tempdb. [B11]

---

## 2. Transaction log: nền của mọi thứ

### 2.1 LSN và VLF

Mỗi log record mang một **LSN** dạng `VLF : log block : record`, record sau luôn lớn hơn. [B2] File log được chia thành các **virtual log file (VLF)**; log block là đơn vị I/O, bội của 512 byte, tối đa 60 KB. [B2] Quy tắc WAL: page dữ liệu không được xuống đĩa trước log record của nó; commit ép flush log. [B2]

Số VLF sinh ra khi file log tăng phụ thuộc bước tăng [B2]:

| Bước tăng | Số VLF (2014+) |
|---|---|
| Nhỏ hơn 1/8 kích thước log hiện tại | 1 |
| Ngược lại, dưới 64 MB | 4 (2022+: 1 nếu bước ≤ 64 MB) |
| 64 MB đến 1 GB | 8 |
| Trên 1 GB | 16 |

Hàng trăm nghìn VLF làm chậm recovery, restore, attach; nên giữ ở mức vài nghìn là nhiều. [B2]

### 2.2 Checkpoint và truncation

Checkpoint đẩy dirty page xuống đĩa để rút ngắn redo. **Truncation** là việc khác: đánh dấu VLF không còn cần để ghi vòng lại. `SIMPLE` cắt sau checkpoint; `FULL` và `BULK_LOGGED` cắt sau **log backup**, với điều kiện đã có checkpoint từ lần backup trước. [B2] Cắt log **không làm file nhỏ đi**.

![[Database-Mastery/assets/dbm-rel-ms-07-03-truncation.svg]]

| `log_reuse_wait_desc` | Nghĩa | Việc cần làm |
|---|---|---|
| `LOG_BACKUP` | Chờ log backup | Chạy backup log, kiểm job |
| `ACTIVE_TRANSACTION` | Transaction mở lâu | Tìm và kết thúc |
| `ACTIVE_BACKUP_OR_RESTORE` | Đang backup dữ liệu | Chờ |
| `AVAILABILITY_REPLICA` | Secondary chưa áp xong | Kiểm replica và đường truyền |
| `REPLICATION` | Chưa chuyển tới distributor | Kiểm log reader |
| `OLDEST_PAGE` | Indirect checkpoint chưa kịp | Kiểm I/O ghi |
| `XTP_CHECKPOINT` | In-Memory OLTP cần checkpoint | Thường tự xảy ra |

[B10]

---

## 3. Ba recovery model

| | `SIMPLE` | `FULL` | `BULK_LOGGED` |
|---|---|---|---|
| Log backup | Không | Bắt buộc | Bắt buộc |
| Mất dữ liệu khi sự cố | Mọi thay đổi sau backup gần nhất | Thường không mất, trừ khi tail hỏng | Mất từ log backup gần nhất nếu log hỏng hoặc có bulk operation từ đó |
| Point-in-time | Chỉ cuối một backup | Được | Chỉ cuối một log backup có chứa bulk |

[B1][B5]

**Minimal logging** (ở `SIMPLE`, `BULK_LOGGED`) áp dụng cho bulk import, `SELECT INTO`, `CREATE INDEX`, `ALTER INDEX REBUILD`…; ở `FULL` chúng được log đầy đủ. [B10] Log nhỏ hơn khi ghi, nhưng **log backup có thể vẫn lớn** vì phải kèm các extent đã đổi. [B1]

> [!warning] Database `FULL` không có log backup
> Kết hợp mặc định hay gặp nhất: database ở `FULL`, chỉ có job full backup đêm. Log lớn dần cho đến khi đầy đĩa (lỗi 9002), và bạn **tưởng** có PITR nhưng thực ra không có log backup nào để phát lại.

Lưu ý: chuyển sang `FULL` chưa bắt đầu chuỗi log cho tới khi có full backup đầu tiên. [B2]

---

## 4. Ba loại backup

```sql
BACKUP DATABASE shop TO DISK = N'/bk/shop_full.bak' WITH CHECKSUM, COMPRESSION;
BACKUP DATABASE shop TO DISK = N'/bk/shop_diff.bak' WITH DIFFERENTIAL, CHECKSUM, COMPRESSION;
BACKUP LOG      shop TO DISK = N'/bk/shop_1415.trn' WITH CHECKSUM, COMPRESSION;
```

- **Full** chứa dữ liệu và đủ phần log để bản khôi phục nhất quán. [B8] Nó chạy online; DML vẫn chạy, nhưng thêm/bớt file và shrink thì không. [B8]
- **Differential** dựa trên full gần nhất (*base*). Engine đọc **differential bitmap**: mỗi bit ứng với một extent 8 page đã đổi kể từ base; differential chứa đúng các extent đó và **tích luỹ**, nên càng xa base càng to. [B6] Khi restore chỉ cần base và differential **mới nhất**. [B6]
- **Log** chứa các log record kể từ log backup trước, nên phải đủ và đúng thứ tự.
- **`COPY_ONLY`:** full copy-only không làm base, không reset bitmap; log copy-only không cắt log, không đụng chuỗi. [B8][B6] Dùng khi cần bản sao ngoài lịch.

Tuỳ chọn nên nhớ: **`CHECKSUM` không phải mặc định** (`NO_CHECKSUM` mới là mặc định); 2025 có `COMPRESSION (ALGORITHM = ZSTD, LEVEL = LOW|MEDIUM|HIGH)`, `LOW` mặc định; backup có thể mã hoá bằng certificate hoặc asymmetric key trong `master`. [B8] Mất certificate là **mất khả năng restore**: backup certificate và private key riêng ◇.

### 4.1 Snapshot backup (2022+)

```sql
ALTER DATABASE shop SET SUSPEND_FOR_SNAPSHOT_BACKUP = ON;   -- ngừng ghi, vẫn đọc
-- chụp snapshot ở tầng storage
BACKUP DATABASE shop TO DISK = N'/bk/shop.bkm' WITH METADATA_ONLY, FORMAT;
```

Sau đó restore kiểu attach, `NORECOVERY`, rồi áp log backup để tới thời điểm cần. [B9] Thời gian không còn tỉ lệ với kích thước dữ liệu ở phía SQL Server. Cẩn trọng: suspend xoá differential bitmap theo mặc định; nếu thaw mà không ghi được backup thì dùng `MODE = COPY_ONLY` là cách phòng. [B9]

---

## 5. Restore và PITR

![[Database-Mastery/assets/dbm-rel-ms-07-01-chuoi-backup.svg]]

Restore database gồm: tạo file, copy page từ media, rồi recovery áp log. [B3] Mọi bước trung gian dùng `WITH NORECOVERY` để database còn nhận thêm log; sau `RECOVERY`, undo chạy, database online và **không áp thêm log được nữa**. [B3] `STANDBY` cho đọc giữa các lần áp log ◇.

```sql
-- 0. Giữ lại phần log chưa backup
BACKUP LOG shop TO DISK = N'/bk/shop_tail.trn' WITH NORECOVERY, CHECKSUM;

-- 1..n. Khôi phục sang tên khác để so sánh, không đè bản đang chạy
RESTORE DATABASE shop_pitr FROM DISK = N'/bk/shop_full.bak'
  WITH NORECOVERY,
       MOVE N'shop'     TO N'/data/shop_pitr.mdf',
       MOVE N'shop_log' TO N'/data/shop_pitr.ldf';
RESTORE DATABASE shop_pitr FROM DISK = N'/bk/shop_diff.bak' WITH NORECOVERY;
RESTORE LOG shop_pitr FROM DISK = N'/bk/shop_1415.trn'
  WITH NORECOVERY, STOPAT = '2026-12-22T14:39:00';
RESTORE LOG shop_pitr FROM DISK = N'/bk/shop_tail.trn'
  WITH RECOVERY,   STOPAT = '2026-12-22T14:39:00';
```

Lưu ý ở bước 0: `NORECOVERY` đưa `shop` gốc vào trạng thái restoring, ngừng phục vụ. Nếu chỉ muốn lấy lại vài hàng trong khi hệ thống vẫn chạy, backup log **thường** (không `NORECOVERY`) rồi restore sang `shop_pitr` và copy hàng về.

Quy tắc `STOPAT` [B5]:
- Full backup phải kết thúc **trước** thời điểm đích.
- Mọi `RESTORE LOG` trong chuỗi nên dùng **cùng** mệnh đề `STOPAT`.
- Đích nằm sau cuối log thì database ở lại trạng thái chưa recover.
- `BULK_LOGGED`: không dừng được giữa một log backup có bulk operation.

Ngoài thời gian, có thể dừng theo LSN hoặc marked transaction (`STOPATMARK`, `STOPBEFOREMARK`) ◇.

### 5.1 Tail-log backup

| Tình huống | Tuỳ chọn |
|---|---|
| Database online, sắp restore đè | `WITH NORECOVERY` (bắt buộc) |
| Database offline, không khởi động được | `WITH NO_TRUNCATE` |
| Database hỏng | thêm `CONTINUE_AFTER_ERROR` |

[B4] Với database hỏng, tail backup chỉ thành công khi file log nguyên vẹn và không có thay đổi bulk-logged; không lấy được thì mất mọi commit sau log backup cuối. [B4]

### 5.2 Restore một phần

- **Page restore**: chỉ `FULL`/`BULK_LOGGED`, Enterprise, cần chuỗi log liền tới hiện tại. [B3]
- **Piecemeal restore**: đưa filegroup online theo giai đoạn (Enterprise). [B3]

---

## 6. Crash recovery và ADR

![[Database-Mastery/assets/dbm-rel-ms-07-02-recovery.svg]]

Sau khi dừng không sạch: **analysis** dựng dirty page table và active transaction table; **redo** áp lại thay đổi chưa xuống data file; **undo** đảo các transaction chưa commit. [B3] Đây là khung ARIES. Không có ADR, thời gian recovery xấp xỉ tỉ lệ với transaction dài nhất đang chạy lúc sập. [B7] Enterprise có **fast recovery**: database mở sau redo, undo chạy tiếp (chỉ khi khởi động lại service, không phải khi `SET ONLINE`). [B3]

**ADR** thay đổi ba chỗ [B7]:
- **PVS** (persistent version store) giữ phiên bản hàng ngay trong database.
- **Logical revert**: transaction bị huỷ được "hoàn tác" bằng cách coi phiên bản cũ là hiện hành, nhả lock ngay.
- **SLOG**: log phụ trong bộ nhớ cho thao tác không sinh phiên bản; redo từ SLOG rồi từ checkpoint gần nhất.

Kết quả: rollback và recovery nhanh, log cắt mạnh tay kể cả khi có transaction dài (trừ khi dùng transactional/snapshot replication hoặc CDC). [B7] Cái giá: hàng phình thêm, PVS tốn chỗ, cleaner tốn tài nguyên, và một transaction treo vẫn có thể làm PVS phình ◇. Luôn bật trên Azure SQL; trên SQL Server phải bật theo database. [B7] Không hỗ trợ database mirroring. [B7]

So với PostgreSQL: PostgreSQL không có pha undo vì phiên bản cũ nằm ngay trong bảng ◇; ADR đưa SQL Server một phần theo hướng đó, và cũng rước theo bài toán dọn phiên bản.

---

## 7. Thiết kế lịch theo RPO và RTO

- **RPO** quyết định tần suất log backup. Tài liệu gợi ý 15 đến 30 phút. [B2]
- **RTO** quyết định tần suất full và differential. Ước lượng: `T ≈ restore(full) + restore(diff) + replay(log kể từ diff) + undo`.

Ví dụ: full 2 TB ở 500 MB/s mất khoảng 70 phút; differential 200 GB thêm 7 phút; log 60 GB phát lại ở 150 MB/s thêm 7 phút. RTO 30 phút là **không đạt được** bằng restore, dù lịch backup dày đến đâu; lúc đó cần replica (HA) hoặc snapshot backup. Các tốc độ trên là giả định để tính, hãy đo trên hạ tầng của bạn.

HA **không thay** backup: `DELETE` nhầm được nhân bản sang replica ngay.

---

## 8. Những vấn đề hóc búa

### 8.1 Log đầy (9002)

**Hiện tượng.** Ghi thất bại, đĩa log đầy.
**Cơ chế.** Có thứ giữ điểm cắt, xem bảng mục 2.2.
**Phát hiện.** `SELECT name, log_reuse_wait_desc FROM sys.databases;` và `DBCC SQLPERF(LOGSPACE)` ◇.
**Xử lý.** Xử đúng nguyên nhân. Thiếu chỗ cấp bách thì thêm log file hoặc đĩa. **Không** chuyển sang `SIMPLE` để "xả" nếu còn cần PITR: nó làm đứt chuỗi và phải full (hoặc differential) backup lại.
**Giới hạn.** Kill một transaction khổng lồ khi không có ADR sẽ kéo theo rollback dài; rollback cũng cần chỗ log.

### 8.2 Chuỗi đứt mà không ai biết

**Cơ chế.** Chuyển `FULL → SIMPLE → FULL`, hoặc ai đó chụp một log backup thủ công rồi xoá file. Chuỗi LSN hở.
**Phát hiện.** So `first_lsn` của mỗi log backup với `last_lsn` của cái trước:

```sql
SELECT backup_start_date, first_lsn, last_lsn,
       LAG(last_lsn) OVER (ORDER BY backup_start_date) AS prev_last_lsn
FROM msdb.dbo.backupset
WHERE database_name = N'shop' AND type = 'L'
ORDER BY backup_start_date DESC;
```

(dùng `msdb` và các cột này là kiến thức ◇). **Xử lý.** Lấy ngay full hoặc differential để nối lại; quy định mọi backup ngoài lịch dùng `COPY_ONLY`.

### 8.3 Restore mất gấp nhiều lần dự tính

**Cơ chế.** Phát lại nhiều log; rất nhiều VLF [B2]; file được tạo và khởi tạo zero khi không có instant file initialization ◇; transaction dở dang cần undo dài.
**Xử lý.** Restore thử định kỳ và **đo**; thêm differential; bật IFI; đặt bước tăng log hợp lý.

### 8.4 Backup "xanh" nhưng không dùng được

**Cơ chế.** `RESTORE VERIFYONLY` kiểm backup set đọc được, đủ volume, một số trường header, checksum nếu có; **không** kiểm cấu trúc dữ liệu bên trong. [B12] Hỏng đã có sẵn trong database được sao chép trung thành.
**Xử lý.** Luôn `WITH CHECKSUM`; restore thật ra máy khác rồi chạy `DBCC CHECKDB`; giữ certificate; giữ bản sao ở nơi tách quyền (chống xoá và mã hoá tống tiền).

### 8.5 Database phụ thuộc nhau phải về cùng một điểm

**Cơ chế.** Mỗi database có log và LSN riêng; `STOPAT` theo giờ không bảo đảm cắt đúng ranh giới giao dịch nghiệp vụ trải hai database.
**Xử lý.** Marked transaction (`BEGIN TRAN … WITH MARK`) rồi `STOPATMARK` ◇; hoặc thiết kế đối soát ở ứng dụng. Đối với hệ có outbox hay message broker, khôi phục database về quá khứ còn làm lệch trạng thái bên ngoài: phải có kế hoạch phát lại hoặc bù.

### 8.6 Minimal logging phá PITR đúng lúc cần

**Cơ chế.** Đổi sang `BULK_LOGGED` cho đợt nạp; sự cố xảy ra trong khoảng đó thì không dừng được giữa log backup chứa bulk. [B5]
**Xử lý.** Log backup ngay trước và ngay sau đợt nạp, đổi lại `FULL`.

---

## 9. Lab tự chạy

> [!info] Chưa chạy
> Môi trường viết bài không có SQL Server. Các kỳ vọng suy ra từ tài liệu.

```sql
CREATE DATABASE lab07; ALTER DATABASE lab07 SET RECOVERY FULL; GO
CREATE TABLE lab07.dbo.orders(id int IDENTITY PRIMARY KEY, note varchar(100), at datetime2 DEFAULT SYSDATETIME());
BACKUP DATABASE lab07 TO DISK='lab07_full.bak' WITH CHECKSUM, INIT;
INSERT lab07.dbo.orders(note) VALUES ('a'),('b'),('c');
WAITFOR DELAY '00:00:05';
SELECT SYSDATETIME() AS truoc_khi_xoa;          -- ghi lại giá trị này
WAITFOR DELAY '00:00:05';
DELETE lab07.dbo.orders;
BACKUP LOG lab07 TO DISK='lab07_1.trn' WITH CHECKSUM, INIT;
-- restore sang lab07_pitr bằng NORECOVERY + STOPAT = giá trị đã ghi + RECOVERY (dùng MOVE)
```

Kỳ vọng: `lab07_pitr` còn đủ 3 hàng; `lab07` gốc rỗng. Thử thêm: (1) đổi sang `SIMPLE` rồi về `FULL` và chạy `BACKUP LOG` để thấy bị từ chối do đứt chuỗi ◇; (2) mở transaction không commit rồi xem `log_reuse_wait_desc`; (3) huỷ một `UPDATE` lớn khi tắt và bật ADR, so thời gian.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Full backup đêm là đủ PITR"
> Không có log backup thì chỉ về được thời điểm của một bản backup. [B1]

> [!question]- "Full backup cắt log"
> Trong `FULL`, truncation đến từ log backup. [B2]

> [!question]- "Shrink log là xử lý được log đầy"
> Shrink chỉ trả chỗ trống cuối file; nguyên nhân giữ VLF vẫn còn, và lần tăng sau tạo thêm VLF.

> [!question]- "Differential là phần đổi từ differential trước"
> Nó chứa mọi extent đổi từ **base full**. [B6]

> [!question]- "Có Always On thì khỏi backup"
> Replica sao chép cả lỗi logic. Cần backup có thể quay về quá khứ.

> [!question]- "VERIFYONLY đạt nghĩa là restore được và dữ liệu lành"
> Nó không kiểm cấu trúc dữ liệu. [B12]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Full CN 00:00, diff mỗi ngày 00:00, log mỗi 15 phút. Sự cố 14:40 thứ Ba. Restore những gì?
> Full CN, diff thứ Ba 00:00, các log từ sau diff đó tới log chứa 14:40 (hoặc tail), với `STOPAT`.

> [!question]- Câu 2. Diff thứ Ba bị hỏng thì sao?
> Vẫn khôi phục được: full, diff thứ Hai, rồi mọi log từ sau diff thứ Hai, miễn chuỗi log liền.

> [!question]- Câu 3. Đồng nghiệp chạy một full backup `không COPY_ONLY` ra máy riêng rồi xoá file. Hậu quả?
> Chuỗi log không đứt, nhưng base của differential đã đổi; các differential sau đó phụ thuộc file đã mất.

> [!question]- Câu 4. `log_reuse_wait_desc = LOG_BACKUP` dù vừa backup log. Vì sao?
> Giá trị phản ánh lần kiểm gần nhất; cũng có thể phần log hoạt động chưa rời VLF hiện tại, cần thêm ghi/checkpoint rồi backup lần nữa ◇.

> [!question]- Câu 5. Vì sao restore `STOPAT` phải nằm trên chuỗi log chứ không trên full backup?
> Full chỉ cho một trạng thái nhất quán tại lúc nó kết thúc; mọi thời điểm sau đó được dựng bằng cách phát lại log. [B5]

---

## 12. Checklist

- [ ] RPO, RTO được ghi ra và lịch backup suy ra từ đó.
- [ ] Mọi database `FULL` có job log backup; cảnh báo khi quá hạn.
- [ ] `CHECKSUM` trong mọi lệnh backup.
- [ ] Restore thử tự động sang máy khác + `DBCC CHECKDB` + đo thời gian.
- [ ] Certificate mã hoá và TDE được lưu ngoài server.
- [ ] Backup ngoài lịch bắt buộc `COPY_ONLY`.
- [ ] Runbook có bước tail-log trước khi restore đè.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Ba recovery model, mức mất dữ liệu | B1 |
| LSN, VLF, log block, WAL, checkpoint, truncation, chuỗi log, tần suất | B2 |
| Pha restore, recovery, fast recovery, page và piecemeal restore | B3 |
| Tail-log backup | B4 |
| `STOPAT` và giới hạn | B5 |
| Differential và bitmap | B6 |
| ADR | B7 |
| Tuỳ chọn `BACKUP` | B8 |
| Snapshot backup | B9 |
| `log_reuse_wait_desc`, minimal logging | B10 |
| Tính năng 2025 | B11 |
| `VERIFYONLY` | B12 |

- **B1** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/recovery-models-sql-server
- **B2** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-log-architecture-and-management-guide
- **B3** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/restore-and-recovery-overview-sql-server
- **B4** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/tail-log-backups-sql-server
- **B5** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/restore-a-sql-server-database-to-a-point-in-time-full-recovery-model
- **B6** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/differential-backups-sql-server
- **B7** https://learn.microsoft.com/en-us/sql/relational-databases/accelerated-database-recovery-concepts
- **B8** https://learn.microsoft.com/en-us/sql/t-sql/statements/backup-transact-sql
- **B9** https://learn.microsoft.com/sql/relational-databases/backup-restore/create-a-transact-sql-snapshot-backup
- **B10** https://learn.microsoft.com/sql/relational-databases/logs/the-transaction-log-sql-server
- **B11** https://learn.microsoft.com/en-us/sql/sql-server/what-s-new-in-sql-server-2025
- **B12** https://learn.microsoft.com/sql/t-sql/statements/restore-statements-verifyonly-transact-sql

> Lưu ý trung thực: (1) **Chưa chạy lab nào.** (2) Điểm ◇: `STANDBY`; `STOPATMARK` và marked transaction; bảo quản certificate; `DBCC SQLPERF`; truy vấn `msdb.backupset`; IFI và restore; PVS phình; so sánh PostgreSQL; câu 4 phần tự kiểm tra; việc từ chối `BACKUP LOG` sau khi đổi model. (3) Số liệu tốc độ ở mục 7 là giả định. (4) Giới hạn theo edition nêu theo trang tổng quan restore; kiểm lại bảng edition của phiên bản bạn dùng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
