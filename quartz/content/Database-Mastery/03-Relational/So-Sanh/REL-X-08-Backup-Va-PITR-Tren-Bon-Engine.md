---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, relational, postgresql, mysql, oracle, sqlserver, backup, pitr, disaster-recovery, comparison]
aliases: [So sánh backup bốn RDBMS, PITR bốn engine, Recovery model, WAL binlog redo log backup]
---

# REL-X-08 — Backup và PITR: cùng một sự cố trên bốn engine

> **Bài này dành cho ai?** Bạn phải viết runbook cho nhiều engine và cần biết điểm nào giống để dùng chung khung, điểm nào khác để không áp nhầm phản xạ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Đào sâu từng engine: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Engine nào nhảy qua được đúng một transaction sai khi replay?
> 2. "Log dùng cho PITR" trên MySQL khác PostgreSQL ở đâu?
> 3. Điều gì xảy ra với log khi **không ai** backup nó, trên từng engine?
> 4. Đơn vị khôi phục nhỏ nhất của mỗi engine là gì?
> 5. Vì sao `SIMPLE` recovery model và `NOARCHIVELOG` làm mất PITR?
> 6. Có cách nào lùi nhanh mà không restore không?

> [!summary] TL;DR
> 1. Bốn engine chung công thức: **bản nền + log liên tục + điểm dừng**.
> 2. PostgreSQL, Oracle, SQL Server phát lại log vật lý/mức thấp; MySQL phát lại **binlog logic**, nên bỏ qua được một transaction.
> 3. Đơn vị: PostgreSQL = cả cluster; Oracle = database, PDB, tablespace; SQL Server = từng database; MySQL = theo cách bạn dump.
> 4. Log không được backup: đầy đĩa (PostgreSQL archive lỗi, SQL Server FULL) hoặc mất khả năng PITR (binlog hết hạn).
> 5. Oracle có thêm Flashback để lùi mà không restore.
> 6. Không engine nào cho bạn biết RTO trước khi bạn **đo**.

---

## 0. Ẩn dụ: bản đồ và nhật ký hành trình

Bản nền là tấm ảnh chụp đoàn xe tại một trạm; log là nhật ký từng khúc đường sau đó. Ba đoàn ghi nhật ký bằng vệt bánh xe: chạy lại được đúng vệt, dừng được ở bất kỳ đâu, nhưng không thể bỏ một khúc giữa. Đoàn thứ tư ghi bằng lời ("rẽ trái, chở thêm hai thùng"): bỏ được một dòng, nhưng các dòng sau có thể giả định dòng đó đã xảy ra.

## 1. Phạm vi và ký hiệu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab: **PostgreSQL 16.16** và **MySQL 8.0.46** (đã hết hỗ trợ). Incremental backup của PostgreSQL (17+), XtraBackup, **Oracle và SQL Server không chạy trong bài này**.

Ký hiệu: `[Đ]` đo trong lab của bài; `[TL]` theo tài liệu (hoặc bài series đã đối chiếu tài liệu); `◇` chưa đối chiếu.

---

## 2. Bản đồ khái niệm

![[Database-Mastery/assets/dbm-rel-x-08-02-chuoi-khoi-phuc.svg]]

| Khái niệm | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Bản nền vật lý | `pg_basebackup` `[Đ]` | XtraBackup, MEB, clone `[TL]` | RMAN backup set / image copy `[TL]` | `BACKUP DATABASE` `[TL]` |
| Bản logic | `pg_dump` `[Đ]` | `mysqldump`, mydumper `[Đ]`/`[TL]` | Data Pump ◇ | bcp, script, BACPAC ◇ |
| Incremental | block-level từ 17 `[TL]` | XtraBackup theo LSN `[TL]` | level 1 + block change tracking `[TL]` | differential `[TL]` [M4] |
| Log cho PITR | WAL (cũng là log crash recovery) `[TL]` | binlog, **tách khỏi** redo `[TL]` | redo archive `[TL]` | transaction log backup `[TL]` |
| Bật PITR | `archive_mode=on` `[Đ]` | `log_bin` (mặc định bật) `[Đ]` | `ARCHIVELOG` `[TL]` | recovery model **FULL** + log backup `[TL]` [M1] |
| Điểm dừng | time, xid, LSN, restore point `[TL]` | vị trí, GTID, thời gian `[TL]` | time, SCN, restore point `[TL]` | `STOPAT` `[TL]` [M2] |
| Sau khôi phục | timeline mới `[Đ]` | không có timeline; GTID quyết định `[TL]` | incarnation mới sau `RESETLOGS` `[TL]` | recovery fork ◇ |

---

## 3. Một kịch bản, hai engine chạy thật

Bảng 1.000.000 hàng. Lấy backup nền; T1 chèn 1.000 hàng; **T2** `DELETE FROM o WHERE region=3` (100.100 hàng); T3 chèn 500 hàng.

![[Database-Mastery/assets/dbm-rel-x-08-01-kich-ban-pitr.svg]]

### 3.1 PostgreSQL `[Đ]`

```bash
pg_basebackup -D bk -c fast -X stream            # 0,74 s, 391 MB (cả cluster)
# tìm xid của lệnh xoá trong WAL đã archive
pg_waldump -p arch <segment_đầu> <segment_cuối> | grep 'desc: DELETE ' | ...   # tx 778
# bản khôi phục
restore_command = 'cp /arch/%f %p'
recovery_target_xid = '778'
recovery_target_inclusive = off
recovery_target_action = 'promote'
touch recovery.signal
```

Log: `recovery stopping before commit of transaction 778`, `selected new timeline ID: 2`. Chép bản nền, replay và promote mất 1,3 s. Kết quả 1.001.000 hàng: 100.100 hàng `region=3` đã về, T1 còn, **T3 mất**.

Một lần thử đầu trong lab chọn nhầm xid (lấy `DELETE` đầu tiên trong WAL còn lại, thuộc việc cũ): server dừng với `FATAL: recovery ended before configured recovery target was reached`. Đó là hành vi tốt, và cũng là lý do runbook phải xác định xid theo **số hàng và thời điểm**, không lấy kết quả `grep` đầu tiên.

### 3.2 MySQL `[Đ]`

```bash
mysqldump --single-transaction --source-data=2 x > dump.sql     # 0,9 s, 78 MB; ghi binlog.000001:59237614
# tìm vị trí đầu và cuối transaction xoá
mysqlbinlog --base64-output=decode-rows -v binlog.000001
mysql x < dump.sql                                                # 47 s
mysqlbinlog --start-position=59237614 --stop-position=59282087 binlog.000001 | mysql
mysqlbinlog --start-position=65201690 binlog.000001 | mysql       # chạy tiếp sau T2
```

Sau lệnh replay đầu: 1.001.000 hàng, đúng như PostgreSQL. Sau lệnh thứ hai: **1.001.500** hàng, T3 được giữ. Lab tắt GTID; với GTID thì dùng `--exclude-gtids` (xem MY-09).

### 3.3 Thời gian đo được, cùng kiểu so với cùng kiểu

| | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Backup vật lý | 0,74 s `[Đ]` | không chạy | — | — |
| Restore vật lý + replay | 1,3 s `[Đ]` | không chạy | — | — |
| Dump logic | 1,2 s, 17 MB nén `[Đ]` | 0,9 s, 78 MB không nén `[Đ]` | — | — |
| Nạp lại dump logic | 4,1 s `[Đ]` | 47 s `[Đ]` | — | — |

Đừng kết luận "engine A nhanh hơn" từ bảng này: cấu hình khác nhau, `pg_restore` và `mysql` nạp khác cách, bảng MySQL có nhiều index hơn (thêm functional và composite index từ lab REL-X-06), dữ liệu nằm trong cache. Điều rút ra được: **nạp logic đắt gấp nhiều lần dump**, và chi phí đó chủ yếu là dựng lại index.

---

## 4. Khác biệt quyết định thiết kế runbook

### 4.1 Đơn vị khôi phục

| Muốn khôi phục | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Cả instance/cluster | tự nhiên `[TL]` | tự nhiên `[TL]` | `[TL]` | từng database một ◇ |
| Một database | không PITR riêng được: restore cả cluster ra chỗ khác rồi dump `[TL]` | binlog lọc `--database` ◇ | PDB PITR `[TL]` | tự nhiên `[TL]` |
| Một bảng | restore phụ rồi `pg_dump -t` `[TL]` | restore phụ rồi dump bảng `[TL]` | Flashback Table, hoặc Query `AS OF` `[TL]` | restore dưới tên khác rồi chép ◇ |

### 4.2 Khi log không được backup

| Engine | Điều xảy ra |
|---|---|
| PostgreSQL | `archive_command` lỗi: WAL dồn trong `pg_wal`, đầy đĩa thì server dừng `[TL]` |
| MySQL | binlog tự hết hạn theo `binlog_expire_logs_seconds` (mặc định 30 ngày) `[TL]`: **im lặng** mất đoạn |
| Oracle | recovery area đầy thì không archive được, database đứng `[TL]` |
| SQL Server | ở FULL, log không được cắt cho tới khi có log backup, file log phình ◇ |

Ba engine "kêu to" bằng cách dừng; MySQL âm thầm xoá. Cảnh báo cần giám sát hai phía: **log chưa được chép** và **đĩa**.

### 4.3 Chế độ không có PITR

`SIMPLE` của SQL Server không cho log backup: mọi thay đổi sau bản backup gần nhất là mất; `BULK_LOGGED` khôi phục được tới cuối một log backup nhưng không tới điểm giữa nếu backup đó chứa thao tác bulk `[TL]` [M1][M2]. `NOARCHIVELOG` của Oracle và PostgreSQL không archive cũng chỉ về được tới bản backup `[TL]`.

---

## 5. Những vấn đề hóc búa

### 5.1 Bỏ một transaction: được, nhưng không "sạch"

**Hiện tượng.** MySQL giữ được T3; đội vận hành coi đó là khôi phục hoàn hảo.

**Nguyên nhân.** Binlog là thay đổi logic trên hàng. Transaction sau T2 đã chạy trên một database **thiếu 100.100 hàng**: `UPDATE` nhắm vào hàng đã xoá không sinh row event nào.

**Giới hạn.** Replay không tái tạo ý định nghiệp vụ; T3 của lab vô hại vì chỉ chèn khoá mới.

**Phát hiện.** Đối chiếu tổng nghiệp vụ; lỗi trùng khoá hay "không tìm thấy hàng" khi replay.

**Xử lý.** Khôi phục ra instance riêng rồi vá có chọn lọc. Đây cũng là cách làm với ba engine còn lại để giữ T3: restore phụ tới trước T2, chép các hàng bị xoá về production.

> [!question]- Tự kiểm: PostgreSQL có thể giữ T3 bằng cách nào?
> Không bằng replay. Restore phụ tới trước T2, `COPY` các hàng `region=3` ra, nạp vào primary (vẫn còn T3).

### 5.2 Tìm đúng điểm dừng

**Hiện tượng.** Khôi phục thiếu hoặc thừa vài giao dịch.

**Nguyên nhân.** Người vận hành nhớ "khoảng 9:45", còn log sắp theo thứ tự commit. Ba loại log đọc bằng ba công cụ: `pg_waldump`, `mysqlbinlog -v`, LogMiner ◇.

**Cách hệ thống hỗ trợ.** Restore point đặt trước (PostgreSQL `pg_create_restore_point`, Oracle restore point) biến việc đoán thành tra tên.

**Xử lý.** Đặt dấu mốc trước mọi batch nguy hiểm; dừng ở trạng thái đọc được trước khi mở ghi (`recovery_target_action=pause` `[TL]`).

> [!question]- Hiểu lầm: "Dừng theo thời gian là đủ chính xác"
> Đủ để tìm vùng; hãy chốt bằng vị trí, xid, SCN.

### 5.3 Replay "thành công" nhưng không làm gì, hoặc làm hai lần

**Hiện tượng.** Lệnh chạy exit 0, dữ liệu không đổi (hoặc nhân đôi).

**Nguyên nhân.** MySQL bỏ qua transaction có GTID đã thực thi `[TL]`; bỏ GTID đi thì áp lại cả những gì đã có. PostgreSQL và Oracle không gặp dạng này vì replay gắn với vị trí vật lý trong bản khôi phục.

**Xử lý.** Luôn replay lên instance phụ sạch; kiểm bằng đếm và tổng trước khi tin exit code.

> [!question]- Tự kiểm: lệnh thứ hai ở 3.2 nếu chạy hai lần thì sao?
> Chèn trùng khoá chính, `mysql` dừng ở lỗi đầu tiên; bảng không khoá unique thì nhân đôi.

### 5.4 Backup đầy đủ nhưng thiếu thứ ngoài dữ liệu

**Hiện tượng.** Restore được nhưng ứng dụng không đăng nhập được, hoặc file mã hoá không mở.

**Nguyên nhân.** Mỗi engine có phần nằm **ngoài** bản backup hiển nhiên: role/tablespace (`pg_dumpall --globals-only`) `[TL]`; schema `mysql`, cấu hình, keyring ◇; wallet TDE của Oracle ◇; login và certificate trong `master` của SQL Server ◇.

**Xử lý.** Liệt kê "vật tuỳ thân" trong runbook, diễn tập trên máy trắng.

> [!question]- Hiểu lầm: "Restore database là restore server"
> Không ở engine nào khi đối tượng nằm ở cấp instance.

### 5.5 RTO nằm ở replay và ở dựng lại

**Hiện tượng.** Ước lượng RTO bằng thời gian backup, thực tế gấp nhiều lần.

**Nguyên nhân.** Logical: dựng index (4 s và 47 s ở lab so với quanh 1 s dump). Physical: lượng log phải phát lại. SQL Server có Accelerated Database Recovery làm crash recovery và rollback gần như không phụ thuộc transaction dài `[TL]` [M3], nhưng nó không rút ngắn việc restore file và log backup ◇.

**Xử lý.** Đo định kỳ; tăng tần suất bản nền hoặc incremental; yêu cầu RTO phút thì dùng standby, xem bài HA trong series so sánh chéo và PG-21.

> [!question]- Tự kiểm: replica có thay được PITR cho `DELETE` nhầm không?
> Không, lệnh xoá được nhân bản. Replica trễ có chủ ý giúp được trong cửa sổ trễ ◇.

---

## 6. Lab tự chạy

Các lệnh ở mục 3 đủ để lặp lại. Kiểm sau mỗi lần khôi phục:

```sql
SELECT count(*),
       count(*) FILTER (WHERE region = 3),            -- MySQL: sum(region=3)
       count(*) FILTER (WHERE id > 1001000)
FROM o;
```

## 7. Checklist chung

- [ ] RPO/RTO viết bằng số cho từng database.
- [ ] Log được chép ra ngoài máy, có cảnh báo "tuổi log mới nhất đã chép".
- [ ] Biết đơn vị khôi phục nhỏ nhất của engine.
- [ ] Runbook có cách **tìm** điểm dừng bằng công cụ đọc log của engine đó.
- [ ] Vật tuỳ thân (role, khoá, cấu hình) được backup.
- [ ] Khôi phục thử ra máy trắng theo lịch, có đo.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Recovery model, PITR chỉ ở FULL, mức mất dữ liệu | M1 |
| Thứ tự restore với `NORECOVERY`, `STOPAT`, giới hạn bulk-logged | M2 |
| Accelerated Database Recovery | M3 |
| Differential backup | M4 |
| `pg_basebackup`, `archive_mode`, timeline, không PITR riêng một database, `archive_command` lỗi làm đầy `pg_wal`, incremental từ 17 | P1 |
| `pg_dumpall --globals-only` | P2 |
| Replay binlog theo vị trí | Y1 |
| `log_bin` mặc định bật, binlog hết hạn sau 30 ngày | Y2 |
| Bỏ qua transaction có GTID đã thực thi | Y3 |
| XtraBackup incremental theo LSN | PX |
| Oracle PITR theo time, SCN, restore point; `RESETLOGS` | O1 |
| Archiver lỗi (thường do hết chỗ) làm Oracle ngừng giao dịch | O2 |
| Phần còn lại về PostgreSQL, MySQL, Oracle | bài PG-23, MY-09, ORA-10 và danh mục nguồn trong đó |
| Mọi số `[Đ]` | lab của bài, 2026-12-24 |

- **M1** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/recovery-models-sql-server?view=sql-server-ver17
- **M2** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/restore-a-sql-server-database-to-a-point-in-time-full-recovery-model?view=sql-server-ver17
- **M3** https://learn.microsoft.com/en-us/sql/relational-databases/accelerated-database-recovery-concepts?view=sql-server-ver17
- **M4** https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/differential-backups-sql-server
- **P1** https://www.postgresql.org/docs/current/continuous-archiving.html
- **P2** https://www.postgresql.org/docs/current/app-pg-dumpall.html
- **Y1** https://dev.mysql.com/doc/refman/8.0/en/point-in-time-recovery-positions.html
- **Y2** https://dev.mysql.com/doc/refman/8.0/en/replication-options-binary-log.html
- **Y3** https://dev.mysql.com/doc/refman/8.0/en/replication-gtids-concepts.html
- **PX** https://docs.percona.com/percona-xtrabackup/8.0/create-incremental-backup.html
- **O1** https://docs.oracle.com/en/database/oracle/oracle-database/19/bradv/rman-performing-flashback-dbpitr.html
- **O2** https://docs.oracle.com/en/error-help/db/ora-00257/

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy. (2) Dữ liệu nhỏ, cùng một máy, một lần đo; thời gian chỉ minh hoạ. (3) Bản nền MySQL trong lab là `mysqldump`, không phải backup vật lý. (4) Mọi ô ◇ chưa đối chiếu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07 Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
