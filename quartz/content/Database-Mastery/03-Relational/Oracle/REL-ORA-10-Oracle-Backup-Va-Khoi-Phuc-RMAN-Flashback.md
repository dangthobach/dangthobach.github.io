---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, backup, recovery, rman, flashback, pitr, restore-point, disaster-recovery, learning]
aliases: [Oracle RMAN, Oracle backup recovery, Flashback Database, guaranteed restore point, Oracle PITR, block change tracking, RESETLOGS incarnation]
---

# REL-ORA-10 — Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục

> **Bài này dành cho ai?** Bạn cần trả lời được câu "mất thứ gì thì lấy lại bằng cách nào, trong bao lâu, và đã thử chưa", chứ không chỉ "job backup báo xanh".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Dựng trên [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] (data file, control file), [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] (redo, archive, `NOLOGGING`) và [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]] (undo, Flashback Query).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao RMAN sao chép được data file đang ghi mà vẫn dùng được?
> 2. Incremental differential và cumulative khác nhau ở đâu khi khôi phục?
> 3. Retention "recovery window 7 ngày" có thể giữ cả backup 15 ngày tuổi. Vì sao?
> 4. Khi nào Flashback Database dùng được, khi nào chỉ còn restore?
> 5. `OPEN RESETLOGS` làm gì với lịch sử?
> 6. `RESTORE … PREVIEW` và `RESTORE … VALIDATE` khác nhau thế nào?

> [!summary] TL;DR (8 dòng)
> 1. Khôi phục vật lý = **restore** (chép file từ backup) rồi **recover** (áp incremental và redo để tiến tới).
> 2. Backup lúc database đang mở là *inconsistent*, chỉ có nghĩa cùng redo; cần `ARCHIVELOG`.
> 3. RMAN hiểu định dạng block nên xử lý được **fractured block**, không cần đặt tablespace vào backup mode.
> 4. Level 0 là nền; level 1 chỉ chứa block đã đổi. **Block change tracking** tránh quét toàn file.
> 5. **Retention policy** quyết định cái gì *obsolete*; RMAN không tự xoá.
> 6. **Flashback Database** lùi nhanh khi file còn lành; không chữa hỏng media.
> 7. **Guaranteed restore point** giữ file cần thiết không cho xoá, có thể làm đầy recovery area và dừng database.
> 8. Backup chưa restore thử chưa phải backup. `PREVIEW` không đọc file; `VALIDATE` có đọc.

---

## 0. Ẩn dụ: ảnh chụp nhà và nhật ký sửa nhà

**Backup** là ảnh chụp căn nhà. **Redo** là nhật ký mọi việc làm sau đó. Cháy nhà thì dựng lại theo ảnh rồi làm lại theo nhật ký, dừng ở bất kỳ dòng nào bạn muốn. Thủng một trang nhật ký là không đi qua được trang đó. **Flashback** khác: căn nhà còn nguyên, bạn có sổ "trước khi sửa tường này nó trông thế nào" nên tháo ngược lại. Nhà cháy thì sổ đó vô dụng.

---

## 1. Phạm vi phiên bản và giấy phép

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Theo *Backup and Recovery User's Guide* và *Reference* **26ai**.
> - **Data Recovery Advisor** (`LIST FAILURE`, `ADVISE FAILURE`, `REPAIR FAILURE`) đã bị **desupport** từ 26ai, không có thay thế. [B2] Runbook cũ dựa vào nó cần viết lại.
> - Standard Edition 2 **không** có Flashback Database, Flashback Table, block media recovery, block change tracking, backup song song, tablespace PITR; các mục này có ở Enterprise Edition. [L1]

---

## 2. Phải bảo vệ cái gì

| Thành phần | Mất thì sao | Bảo vệ bằng |
|---|---|---|
| Data file | Mất dữ liệu trong đó | Backup + redo |
| Control file | Không mount được | Multiplex + autobackup |
| SPFILE | Không khởi động đúng cấu hình | Autobackup |
| Online redo log | Có thể mất giao dịch mới nhất | Multiplex (REL-ORA-03) |
| Archived redo log | Không recover qua được đoạn thiếu | Backup archive log, giữ đủ bản |
| Khoá mã hoá (TDE wallet/keystore) | Backup mã hoá thành rác | Sao lưu riêng ◇ |

**Control file autobackup** mặc định **bật** với CDB và database đơn (tài liệu nêu mức `COMPATIBLE` từ 12.x trở lên; hai trang ghi 12.0 và 12.2). [B4][B1] Nó chạy khi có bản ghi backup mới, và trong `ARCHIVELOG` cả khi cấu trúc trong control file đổi. [B4] DBID nằm trong tên file autobackup; hãy ghi DBID vào runbook. [B5]

---

## 3. RMAN bên trong

### 3.1 Backup set, image copy

`BACKUP` mặc định tạo **backup set**, định dạng riêng của RMAN (chỉ loại này ghi ra tape được). `BACKUP AS COPY` tạo **image copy**, bản sao từng bit. [B1] RMAN tự bỏ qua block chưa dùng trong một số điều kiện; nén nhị phân là lựa chọn thêm (`AS COMPRESSED BACKUPSET`). [B1] Với file rất lớn, `SECTION SIZE` cho phép nhiều channel cùng backup các đoạn của một file. [B1] Mã hoá backup trên đĩa cần Advanced Security Option; `COMPATIBLE` từ 23 thì thuật toán mặc định là AES256 (XTS). [B1]

### 3.2 Fractured block và backup "không nhất quán"

Chép một file đang được ghi, công cụ hệ điều hành có thể đọc trúng block mới cập nhật một nửa (*fractured*). RMAN biết định dạng block, phát hiện và **đọc lại**; đọc lại vẫn gãy y như vậy thì coi block là hỏng thật. Vì thế không cần `BEGIN BACKUP`. [B1]

Ngay cả khi mọi block đều nguyên vẹn, backup lúc database mở gồm các block thuộc nhiều thời điểm: *inconsistent*. Restore xong bắt buộc phải media recovery mới mở được; `NOARCHIVELOG` thì RMAN không cho tạo loại này, chỉ backup được sau khi tắt sạch. [B1]

### 3.3 Incremental

| Loại | Chứa | Khôi phục cần |
|---|---|---|
| Level 0 | Mọi block có dữ liệu | Là nền |
| Level 1 **differential** (mặc định) | Thay đổi từ level 1 hoặc 0 gần nhất | Level 0 + **mọi** level 1 sau đó |
| Level 1 **cumulative** | Thay đổi từ level 0 gần nhất | Level 0 + level 1 cumulative mới nhất |

Nguồn hai cột đầu: [B1]; cột thứ ba suy ra trực tiếp. Cumulative tốn chỗ hơn, đổi lấy restore nhanh hơn. [B1]

Không có gì hỗ trợ thì level 1 phải **đọc cả file** để tìm block đổi. **Block change tracking** ghi lại vị trí block đã đổi vào một file nhị phân nhỏ, RMAN dùng khi level > 0. [B1]

```sql
ALTER DATABASE ENABLE BLOCK CHANGE TRACKING;           -- đường dẫn tuỳ OMF ◇
SELECT status, filename, bytes FROM v$block_change_tracking;
```

**Incrementally updated backup:** giữ một image copy và định kỳ *trộn* incremental vào nó, nên luôn có một bản đầy đủ khá mới. [B1]

```rman
RUN {
  RECOVER COPY OF DATABASE WITH TAG 'iu';
  BACKUP INCREMENTAL LEVEL 1 FOR RECOVER OF COPY WITH TAG 'iu' DATABASE;
}
```

(Cú pháp kịch bản ◇.) Đánh đổi: bản copy chỉ có một phiên bản, nên nó tiến tới đâu thì không lùi về trước đó được.

### 3.4 Retention: obsolete và expired

Hai chính sách loại trừ nhau [B1]:

- `REDUNDANCY n` (mặc định 1): giữ n bản full/level 0 mới nhất.
- `RECOVERY WINDOW OF n DAYS`: bảo đảm khôi phục được về **bất kỳ điểm nào trong n ngày**.

Với window, mỗi data file phải còn ít nhất một backup có checkpoint **cũ hơn** n ngày. Ví dụ của tài liệu: window 7 ngày, hôm nay 30/1, điểm khôi phục xa nhất là 23/1, nên bản ngày 15/1 và toàn bộ archive log từ đó phải giữ, dù đã có bản ngày 29/1. [B1] Archive log và level 1 chỉ obsolete khi không còn bản nền được giữ nào cần chúng. [B1]

**Obsolete** là theo chính sách thì không cần nữa; **expired** là `CROSSCHECK` không tìm thấy file. RMAN **không tự xoá** obsolete: phải `DELETE OBSOLETE`. [B1] Chính sách xoá archive log mặc định là `NONE`; có standby thì cân nhắc đặt theo standby. [B4] (vế sau ◇)

---

## 4. Restore và recover

![[Database-Mastery/assets/dbm-rel-ora-10-chuoi-backup-pitr.svg]]

`RESTORE` chép file từ backup; `RECOVER` áp incremental và redo để đưa file tiến lên. [B2] RMAN tự chọn incremental trước, redo sau ◇.

**Khôi phục trọn vẹn** (mất data file, redo còn đủ) [B5]:

```rman
STARTUP MOUNT;
RESTORE DATABASE;
RECOVER DATABASE;
ALTER DATABASE OPEN;
```

**Point-in-time recovery** (xoá nhầm, batch sai): đưa cả database về trước sự cố, mọi giao dịch sau đó bị mất, rồi `OPEN RESETLOGS`. [B2][B3]

```rman
RUN {
  SET UNTIL TIME "TO_DATE('2026-12-24 09:14:00','YYYY-MM-DD HH24:MI:SS')";
  RESTORE DATABASE;
  RECOVER DATABASE;
}
ALTER DATABASE OPEN RESETLOGS;
```

(Khối lệnh ◇.) Phạm vi hẹp hơn: **PDB PITR** (chỉ RMAN) và **tablespace PITR**, đưa một phần về quá khứ trong khi phần còn lại giữ nguyên. [B2] Khi chỉ vài block hỏng, **block media recovery** sửa đúng các block đó, giảm thời gian ngừng. [B2] Danh sách block nghi hỏng nằm ở `V$DATABASE_BLOCK_CORRUPTION`. [B6]

Nếu phải dùng control file từ backup thì cũng phải media recovery cả database và mở `RESETLOGS`. [B5]

### 4.1 RESETLOGS và incarnation

![[Database-Mastery/assets/dbm-rel-ora-10-incarnation.svg]]

`OPEN RESETLOGS` tạo **incarnation** mới, đặt log sequence về 1 và archive các online log hiện tại nếu đọc được. Incarnation trước là *parent*; backup thuộc nhánh ngoài đường tổ tiên trực tiếp gọi là *orphaned*. [B2] Sau PITR, việc đầu tiên nên làm là một backup mới.

---

## 5. Flashback

![[Database-Mastery/assets/dbm-rel-ora-10-flashback-vs-pitr.svg]]

### 5.1 Flashback logging

Khi bật, database định kỳ chép **ảnh của block đã sửa** vào flashback log; tiến trình **RVWR** ghi theo đợt thưa. Flashback đưa mỗi block về ảnh ngay trước thời điểm đích rồi áp lại redo cho tới đúng đích, nên redo của cả khoảng đó vẫn phải còn. [B7] Cần fast recovery area. [B3]

- `DB_FLASHBACK_RETENTION_TARGET` mặc định **1440 phút**. Đây là **mục tiêu**: recovery area chật thì cửa sổ thực ngắn hơn, và flashback log cũ bị tái sử dụng. [B7]
- Cửa sổ thực xem ở `V$FLASHBACK_DATABASE_LOG.OLDEST_FLASHBACK_TIME`; đích nằm ngoài thì lệnh lỗi `ORA-38729`, database không đổi. [B3]
- Truy vấn không sinh flashback log; tải ghi nặng thì overhead đáng kể. Wait event `flashback buf free by RVWR` đứng đầu nghĩa là ổ flashback không theo kịp. Từ 26ai có thể đặt flashback log ở vị trí đĩa nhanh riêng. [B7]

```sql
ALTER SYSTEM SET db_flashback_retention_target = 2880;
ALTER DATABASE FLASHBACK ON;
```

### 5.2 Restore point

| | Normal | Guaranteed |
|---|---|---|
| Bản chất | Tên gắn với SCN trong control file | Cam kết giữ đủ file để quay về |
| Hết hạn | Tự già đi | Chỉ mất khi drop |
| Flashback logging tắt | Không tự cho khả năng flashback | Vẫn quay về đúng điểm đó (chỉ ghi ảnh ở lần sửa **đầu** sau điểm) |

Nguồn: [B7].

```sql
CREATE RESTORE POINT before_release GUARANTEE FLASHBACK DATABASE;
-- nếu release hỏng:
SHUTDOWN IMMEDIATE
STARTUP MOUNT
FLASHBACK DATABASE TO RESTORE POINT before_release;
ALTER DATABASE OPEN RESETLOGS;
-- nếu ổn: DROP RESTORE POINT before_release;
```

Bật flashback logging **sau** sự cố thì không lùi qua sự cố được. [B3]

### 5.3 Giới hạn

Flashback Database **không** chữa data file hỏng hoặc mất, không hoàn tác việc xoá data file, đổi tên database hay đổi compatibility, không lùi qua lần restore/tạo lại control file. [B3] Lùi tới thời điểm đang có thao tác `NOLOGGING` dễ để lại block hỏng. [B7] Với PDB: phải đóng PDB đó, các PDB khác vẫn mở; không thể flashback riêng root. [B3]

### 5.4 Công cụ nhỏ hơn cho sự cố nhỏ hơn

| Sự cố | Công cụ | Dựa trên | Điều kiện |
|---|---|---|---|
| Cập nhật/xoá sai vài hàng | Flashback Query (`AS OF`) rồi sửa | Undo | Undo còn (REL-ORA-02) |
| Cả bảng bị ghi sai | `FLASHBACK TABLE … TO SCN` | Undo | Bật row movement, cấu trúc bảng không đổi [B3] |
| `DROP TABLE` | `FLASHBACK TABLE … TO BEFORE DROP` | Recycle bin | Object còn trong bin; ràng buộc tham chiếu phải tạo lại [B3] |
| Release hỏng, nhiều bảng | Guaranteed restore point | Flashback log | Đặt trước |
| `TRUNCATE`, `DROP … PURGE`, hỏng ổ đĩa | PITR, TSPITR hoặc restore | Backup | ◇ cho hai lệnh đầu |

Flashback Table tắt trigger mặc định; recycle bin không có kích thước cố định nên đừng coi nó là cam kết. [B3]

---

## 6. Kiểm thử khôi phục

| Lệnh | Làm gì | Không chứng minh được |
|---|---|---|
| `RESTORE … PREVIEW` | Liệt kê backup sẽ dùng, chỉ đọc metadata | File có đọc được không [B6] |
| `RESTORE … PREVIEW HEADER` | Thêm kiểm header file | Nội dung [B6] |
| `RESTORE … VALIDATE` | Đọc mọi block của các backup sẽ dùng, không ghi file ra; database vẫn mở | Thủ tục, thời gian ghi, việc mở được database [B6] |
| `VALIDATE BACKUPSET n` | Kiểm một backup set cụ thể | Các set khác [B5] |
| Restore thật sang máy khác | Toàn bộ chuỗi | — |

```rman
RESTORE DATABASE PREVIEW SUMMARY;
RESTORE DATABASE VALIDATE;
RESTORE ARCHIVELOG ALL VALIDATE;
```

`RESTORE` có tuỳ chọn `CHECK LOGICAL` để tìm hỏng logic (row piece, index entry) ở block đã qua kiểm vật lý. [B6]

Diễn tập thật nên đo: thời gian restore, thời gian recover, thời gian tới khi ứng dụng chạy được, và SCN cuối đạt được (RPO thực). Công cụ tạo bản sao để tập là `DUPLICATE` ◇.

---

## 7. Những vấn đề hóc búa

### 7.1 Chuỗi redo bị thủng

**Hiện tượng.** `RECOVER` dừng giữa chừng vì thiếu một archived log.
**Cơ chế.** Redo phải áp tuần tự; thiếu một sequence là không qua được, dù mọi log sau đó còn. File bị xoá bằng lệnh hệ điều hành, job dọn đĩa, hay FRA tự dọn file đã backup ra tape mà tape thì mất. [B1]
**Đo.** `CROSSCHECK ARCHIVELOG ALL;` `LIST EXPIRED ARCHIVELOG ALL;` và `RESTORE ARCHIVELOG ALL VALIDATE;`.
**Xử lý.** Chỉ xoá archive log qua RMAN; backup archive log tới ít nhất hai đích; cảnh báo khi crosscheck ra expired. Đã thủng thì PITR tới ngay trước lỗ và ngay lập tức backup lại. Level 1 incremental lấy sau lỗ có thể bắc qua khoảng thiếu, vì nó mang block thay đổi chứ không mang redo ◇.

### 7.2 Recovery area đầy vì restore point bị quên

**Hiện tượng.** Vài tuần sau một release, database đứng: không archive được.
**Cơ chế.** File cần cho guaranteed restore point không được xoá hay tái sử dụng; khi không còn gì thu hồi được, database hành xử như đầy đĩa. [B7] Thêm nữa, khi đang có guaranteed restore point mà RVWR gặp lỗi I/O thì instance chết. [B7]
**Đo.** `V$RESTORE_POINT.STORAGE_SIZE` [B7]; `V$RECOVERY_FILE_DEST` ◇.
**Xử lý.** Mỗi restore point có ngày hết hạn ghi trong runbook và cảnh báo theo tuổi. Đầy rồi thì drop restore point hoặc tăng `DB_RECOVERY_FILE_DEST_SIZE` ◇.

### 7.3 `NOLOGGING` làm thủng khả năng khôi phục

**Hiện tượng.** Restore xong, query vào bảng nạp đêm báo block hỏng.
**Cơ chế.** Direct-path `NOLOGGING` không ghi nội dung block vào redo (REL-ORA-03).
**Đo.** `REPORT UNRECOVERABLE;` ◇, `V$DATAFILE.UNRECOVERABLE_CHANGE#` ◇.
**Xử lý.** `FORCE LOGGING`, hoặc backup ngay file liên quan sau khi nạp; tài liệu khuyên như vậy cho bối cảnh flashback. [B7]

### 7.4 Backup "xanh" nhưng khôi phục quá chậm

**Hiện tượng.** RTO cam kết 2 giờ, restore thật mất 11 giờ.
**Cơ chế.** Thời gian ≈ đọc backup + ghi data file + áp incremental + áp redo. Level 0 hằng tuần với differential hằng ngày để lại chuỗi dài; thư viện tape tuần tự; redo của bảy ngày phải áp lại.
**Đo.** Diễn tập; `V$RMAN_BACKUP_JOB_DETAILS`, `V$SESSION_LONGOPS` ◇.
**Xử lý.** Cumulative hoặc incrementally updated copy; nhiều channel và `SECTION SIZE`; `SWITCH DATABASE TO COPY` ◇ để khỏi chép; yêu cầu RTO tính bằng phút thì dùng standby (REL-ORA-04), không trông vào restore.

### 7.5 Sự cố logic trên một bảng, không muốn lùi cả database

**Hiện tượng.** Một job cập nhật sai một bảng lúc 9 giờ, phát hiện lúc 15 giờ; hệ thống vẫn nhận giao dịch.
**Cơ chế.** PITR cả database vứt 6 giờ giao dịch hợp lệ. Flashback Table cũng vứt các sửa đổi hợp lệ trên chính bảng đó sau 9 giờ, và cần undo đủ 6 giờ (tài liệu gợi ý `UNDO_RETENTION` từ 86400 giây). [B3]
**Xử lý.** Lấy ảnh cũ ra **bảng phụ** (`CREATE TABLE … AS SELECT … AS OF TIMESTAMP`), đối chiếu và vá có chọn lọc. Hết undo thì TSPITR, hoặc restore sang máy phụ tới 8:59 rồi chuyển dữ liệu về ◇. Việc khó thật sự là quyết định hàng nào "đúng", không phải lấy lại ảnh cũ.

### 7.6 Data Guard và Flashback không thay được backup

**Hiện tượng.** "Đã có standby nên bỏ backup."
**Cơ chế.** Standby áp mọi thay đổi, kể cả lệnh xoá nhầm; flashback log nằm cùng hệ thống lưu trữ và chỉ có cửa sổ ngắn.
**Xử lý.** Giữ backup ở nơi mà kẻ có quyền DBA hoặc ransomware không xoá được (object lock, tape rời) ◇; thử khôi phục từ chính bản đó.

---

## 8. Phòng thí nghiệm

> [!warning] CHƯA được chạy
> Không có Oracle trong môi trường viết bài. Chỉ làm trên database bỏ đi. Lab 2 và 3 cần Enterprise Edition hoặc Free. Kết quả là kỳ vọng theo tài liệu.

**Lab 1 — Cái gì sẽ được dùng để khôi phục.**

```rman
SHOW ALL;
BACKUP INCREMENTAL LEVEL 0 DATABASE PLUS ARCHIVELOG;
BACKUP INCREMENTAL LEVEL 1 DATABASE;
RESTORE DATABASE PREVIEW SUMMARY;
RESTORE DATABASE VALIDATE;
REPORT OBSOLETE;
```

Kỳ vọng: cần database ở `ARCHIVELOG`; preview liệt kê level 0 và các log; validate đọc xong không lỗi.

**Lab 2 — Guaranteed restore point.** Tạo bảng 1.000 hàng, `CREATE RESTORE POINT lab GUARANTEE FLASHBACK DATABASE;`, `TRUNCATE TABLE`, rồi `FLASHBACK DATABASE TO RESTORE POINT lab` theo mục 5.2. Kỳ vọng: bảng đủ 1.000 hàng. Xem `storage_size`, rồi drop restore point.

**Lab 3 — Flashback Table và Drop.**

```sql
CREATE TABLE t (id NUMBER) ENABLE ROW MOVEMENT;
INSERT INTO t SELECT level FROM dual CONNECT BY level <= 100; COMMIT;
SELECT dbms_flashback.get_system_change_number FROM dual;   -- :s
DELETE FROM t; COMMIT;
FLASHBACK TABLE t TO SCN :s;      -- kỳ vọng 100 hàng
DROP TABLE t;
FLASHBACK TABLE t TO BEFORE DROP;
```

Nếu vừa tạo bảng xong đã lấy SCN mà lỗi `ORA-01466`, đợi vài giây rồi lấy lại ◇.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Snapshot đĩa là đủ, khỏi RMAN"
> Snapshot không kiểm block và phải bảo đảm nhất quán giữa mọi file. Chi tiết tuỳ công nghệ lưu trữ ◇; dù dùng gì vẫn phải thử khôi phục.

> [!question]- "Window 7 ngày nghĩa là xoá mọi thứ cũ hơn 7 ngày"
> Phải giữ một bản nền **cũ hơn** mốc 7 ngày cùng redo từ đó. [B1]

> [!question]- "RMAN tự dọn backup cũ"
> Obsolete chỉ là đánh dấu logic; cần `DELETE OBSOLETE`. [B1]

> [!question]- "`PREVIEW` thành công là khôi phục được"
> Nó không đọc file backup. [B6]

> [!question]- "Flashback Database cứu được mọi thứ nhanh hơn"
> Chỉ khi data file còn lành và đích nằm trong cửa sổ. [B3]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Level 0 chủ nhật, differential thứ hai đến thứ năm, hỏng đĩa thứ sáu. Cần gì?
> Level 0, cả bốn level 1, rồi archive log và online log sau bản thứ năm. Dùng cumulative thì chỉ cần level 0 và bản thứ năm.

> [!question]- Câu 2. Vì sao backup khi database mở phải đi cùng redo?
> Các block được chép ở nhiều thời điểm; chỉ redo đưa chúng về cùng một SCN.

> [!question]- Câu 3. Trước release bạn đặt guaranteed restore point nhưng không bật flashback logging. Lùi về được những đâu?
> Đúng điểm đó (sau đó có thể recover tiến lên), không phải mọi thời điểm.

> [!question]- Câu 4. Sau PITR, backup trước sự cố còn dùng được không?
> Còn: chúng thuộc incarnation tổ tiên. Vẫn nên backup mới ngay.

> [!question]- Câu 5. Mất toàn bộ control file, có autobackup. Hệ quả khi mở?
> Restore control file, media recovery cả database, `OPEN RESETLOGS`; flashback log tích luỹ trước đó bị bỏ.

---

## 11. Checklist

- [ ] RPO, RTO viết thành số và được nghiệp vụ đồng ý.
- [ ] `ARCHIVELOG`, `FORCE LOGGING` đúng chủ đích; autobackup bật; DBID ghi trong runbook.
- [ ] Keystore/wallet được sao lưu riêng.
- [ ] Retention đặt rõ; có job `CROSSCHECK`, `DELETE OBSOLETE`; chỉ xoá log qua RMAN.
- [ ] `RESTORE … VALIDATE` định kỳ và restore thật sang máy khác theo lịch, có đo thời gian.
- [ ] Mỗi guaranteed restore point có người chủ và hạn.
- [ ] Có một bản backup nằm ngoài tầm xoá của tài khoản quản trị database.
- [ ] Runbook không còn dựa vào Data Recovery Advisor.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Backup set/image copy, incremental, BCT, fractured block, consistent/inconsistent, retention, obsolete/expired, nén, multisection, mã hoá, incrementally updated | B1 |
| Restore/recover, DBPITR, PDB và tablespace PITR, RESETLOGS, incarnation, block media recovery, desupport Data Recovery Advisor | B2 |
| Flashback Database và giới hạn, `ORA-38729`, PDB, Flashback Table, Flashback Drop | B3 |
| Autobackup, mặc định chính sách xoá archive log | B4 |
| Các bước khôi phục trọn vẹn, preview/validate, control file, DBID | B5 |
| `PREVIEW`, `VALIDATE`, `HEADER`, `CHECK LOGICAL`, view corruption | B6 |
| Flashback logging, retention target, restore point, FRA đầy, overhead, `NOLOGGING` | B7 |
| Tính năng theo edition | L1 |

### Danh mục nguồn

- **B1** — Backup and Recovery User's Guide 26ai, *RMAN Backup Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/rman-backup-concepts.html
- **B2** — *RMAN Data Repair Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/rman-data-repair-concepts.html
- **B3** — *Performing Flashback and Database Point-in-Time Recovery*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/rman-performing-flashback-dbpitr.html
- **B4** — *Configuring the RMAN Environment*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/configuring-rman-client-basic.html
- **B5** — *Performing Complete Database Recovery*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/rman-complete-database-recovery.html
- **B6** — Backup and Recovery Reference, `RESTORE`: https://docs.oracle.com/en/database/oracle/oracle-database/26/rcmrf/RESTORE.html
- **B7** — *Using Flashback Database and Restore Points*: https://docs.oracle.com/en/database/oracle/oracle-database/26/bradv/using-flasback-database-restore-points.html
- **L1** — *Licensing Information* 26ai: https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html

> Lưu ý trung thực: (1) Không lệnh RMAN hay SQL nào được chạy. (2) ◇: sao lưu keystore; cú pháp bật BCT và kịch bản incrementally updated; chính sách xoá log theo standby; thứ tự áp incremental trước redo; khối lệnh PITR; `TRUNCATE`/`PURGE` cần backup; `DUPLICATE`; incremental bắc qua lỗ log; `V$RECOVERY_FILE_DEST`; `REPORT UNRECOVERABLE`; view đo tiến độ; `SWITCH … TO COPY`; restore sang máy phụ; backup bất biến; nhận xét về snapshot đĩa; độ trễ sau khi tạo bảng khi flashback. (3) Hai trang tài liệu nêu mức `COMPATIBLE` khác nhau (12.0 và 12.2) cho autobackup mặc định bật. (4) Nhiều trang dài chỉ được đọc qua bản trích; một số bị cắt.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
