---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, tablespace, segment, extent, assm, high-water-mark, shrink, temp, learning]
aliases: [Oracle tablespace, Oracle space management, segment shrink, bigfile tablespace, ORA-01653]
---

# REL-ORA-13 — Lưu trữ: tablespace, segment, extent và quản lý không gian

> **Bài này dành cho ai?** Bạn gặp câu "đã xoá nửa bảng mà đĩa không giảm" hoặc "tablespace đầy lúc 2 giờ sáng" và cần biết chỗ trống nằm ở tầng nào, ai dùng lại được, và lệnh nào trả được về đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Cấu trúc block, ITL, `PCTFREE` và row migration đã có ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]]; bài này nhìn từ tầng quản lý không gian.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một extent mới được tìm bằng cách nào?
> 2. `AUTOALLOCATE` và `UNIFORM` đánh đổi gì?
> 3. Sau `DELETE`, chỗ trống ai dùng lại được?
> 4. `SHRINK SPACE`, `MOVE`, `DEALLOCATE UNUSED`, `TRUNCATE` khác nhau thế nào?
> 5. Vì sao tablespace còn trống 40% mà data file không thu nhỏ được?
> 6. Temp và undo đầy khác bảng dữ liệu đầy ở điểm nào?

> [!summary] TL;DR
> 1. Tablespace → segment → extent → block. Extent trống được theo dõi bằng bitmap trong data file.
> 2. ASSM theo dõi mức đầy của block bằng bitmap; có hai mốc low HWM và HWM.
> 3. Extent đã cấp cho segment không tự quay về tablespace khi `DELETE`.
> 4. `SHRINK SPACE` làm tại chỗ, DML vẫn chạy, chỉ chặn ngắn ở cuối; có nhiều giới hạn.
> 5. Thu data file là bài toán khác: vướng extent nằm cuối file.
> 6. Temporary segment sinh và mất theo câu lệnh; thay đổi trong đó không ghi redo (trừ thao tác quản lý không gian).

---

## 0. Ẩn dụ: kho cho thuê theo lô

Toà kho là data file. Người thuê (segment) nhận từng lô liền nhau (extent). Vứt bớt đồ trong lô (`DELETE`) không trả lô cho chủ kho. Muốn trả phải dồn đồ lại rồi bàn giao lô trống. Và muốn phá bớt phần cuối toà kho thì chỉ cần một người còn ở lô cuối là không phá được.

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-24)
> Tablespace bigfile là mặc định cho `SYSTEM`, `SYSAUX`, `USERS` của database tạo mới từ 26ai (xem REL-ORA-01). `ALTER TABLE … MOVE ONLINE`, `DBMS_REDEFINITION` và basic compression chỉ có ở Enterprise Edition; Advanced Row Compression cần option **Advanced Compression**; partitioning cần option **Partitioning**. [S4]

---

## 1. Tablespace

| Loại | Chứa | Ghi chú |
|---|---|---|
| `SYSTEM`, `SYSAUX` | Dictionary; thành phần phụ như AWR ◇ | Đầy `SYSAUX` thường do lịch sử thống kê ◇ |
| Permanent | Bảng, index, LOB | |
| Undo | Undo segment | [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] |
| Temporary | Sort, hash, global temporary table | Dùng temp file |

**Bigfile và smallfile.** Bigfile có đúng một data file, tối đa 4G block (32 TB với block 8 KB, 128 TB với 32 KB); smallfile có nhiều file, mỗi file nhỏ hơn; một database thường cho tối đa 64K data file. Bigfile (trừ undo, temporary, `SYSTEM`) yêu cầu locally managed + ASSM, và nên đặt trên ASM hoặc volume có striping. [S2]

---

## 2. Extent: cấp phát thế nào

Segment nhận initial extent khi được tạo; đầy thì nhận extent kế. Database tìm dải block trống liền nhau trong **bitmap của data file**; file hết chỗ thì tìm file khác. Extent của một segment có thể nằm ở nhiều file nhưng một extent không bao giờ vắt qua hai file. [S1]

| Chính sách | Cách chọn kích thước | Đánh đổi |
|---|---|---|
| `AUTOALLOCATE` (mặc định) | Database tự chọn, tối thiểu 64 KB [S2]; thường tăng dần theo cỡ segment ◇ | Hợp segment nhiều cỡ; lỗ trống không đều có thể khó tái dụng ◇ |
| `UNIFORM SIZE n` | Mọi extent bằng nhau, mặc định 1 MB [S2] | Không phân mảnh ngoài; segment tí hon vẫn chiếm n |

Temporary tablespace locally managed chỉ dùng được uniform. [S1]

**Deferred segment creation** (mặc định): bảng mới tạo chưa có segment cho tới hàng đầu tiên [S1], nên `USER_SEGMENTS` không thấy nó.

---

## 3. Trong segment: ASSM và hai mốc nước

ASSM dùng bitmap để theo dõi chỗ trống thay cho free list. Một block thuộc một trong các trạng thái: trên HWM (chưa dùng), dưới HWM nhưng chưa định dạng, đã định dạng có dữ liệu, hoặc đã định dạng và rỗng sau xoá. **Low HWM** là mốc mà dưới đó mọi block đã định dạng; full scan đọc hết tới low HWM rồi chỉ đọc block đã định dạng giữa hai mốc. [S1]

![[Database-Mastery/assets/dbm-rel-ora-13-hwm-assm.svg]]

Vì sao có hai mốc: nhiều session insert cùng lúc được rải vào các block khác nhau, nên giữa vùng đã cấp có block chưa định dạng. ◇ Bitmap cũng giảm tranh chấp so với một danh sách free list chung ◇.

---

## 4. Lấy lại chỗ: bốn công cụ

![[Database-Mastery/assets/dbm-rel-ora-13-ba-tang-cho-trong.svg]]

| Lệnh | Làm gì | Cái giá và giới hạn |
|---|---|---|
| `DEALLOCATE UNUSED [KEEP n]` | Trả phần **trên** HWM [S3] | Rẻ; không động tới chỗ trống dưới HWM |
| `TRUNCATE` | Bỏ toàn bộ; giữ `MINEXTENTS` trừ khi `DROP ALL STORAGE` [S1] | DDL, không chọn lọc hàng |
| `SHRINK SPACE [COMPACT] [CASCADE]` | Dồn hàng tại chỗ, hạ HWM, trả extent [S3] | Cần ASSM và row movement; rowid đổi |
| `MOVE` / `DBMS_REDEFINITION` | Chép sang segment mới [S3] | Cần gấp đôi chỗ tạm; redefinition đổi được thuộc tính |

**Shrink** gồm pha dời hàng (DML và query vẫn chạy) và pha nhả chỗ (chặn DML một khoảng ngắn). `COMPACT` chỉ làm pha đầu, chạy lại không `COMPACT` để kết thúc vào giờ thấp điểm. [S3]

```sql
ALTER TABLE orders ENABLE ROW MOVEMENT;
ALTER TABLE orders SHRINK SPACE COMPACT;   -- ban ngày
ALTER TABLE orders SHRINK SPACE CASCADE;   -- giờ thấp điểm, kéo theo index
```

**Không shrink được:** IOT mapping table, bảng có materialized view theo rowid, bảng có function-based index, SecureFiles LOB, bảng nén BASIC, nén cột cho warehouse hoặc archive. Nén Advanced Row thì được. Trigger dựa rowid phải tắt trước. [S3]

`MOVE` thường làm index `UNUSABLE` và phải rebuild; `MOVE ONLINE` tránh được cả việc chặn DML lẫn hỏng index nhưng chỉ có ở Enterprise Edition. ◇ (giấy phép: [S4])

---

## 5. Temporary và undo: hai vùng quay vòng

**Temporary segment** của query được tạo khi cần và bỏ khi câu xong; thao tác ở trong bộ nhớ nếu đủ. Thay đổi trên đó không ghi redo, trừ thao tác quản lý không gian. Segment của global temporary table được cấp ở `INSERT` đầu tiên. [S1]

- Temp file trên một số hệ điều hành không chiếm đĩa cho tới khi block được dùng, nên tạo nhanh nhưng đĩa có thể hết **lúc chạy**. [S2]
- **Temporary tablespace group** cho một user tiêu temp ở nhiều tablespace, giúp câu sort quá lớn và parallel server. [S2]
- Thu nhỏ online: `ALTER TABLESPACE temp SHRINK SPACE KEEP 2G;` [S2]
- **Local temporary tablespace** (từ 12.2): temp file riêng cho từng instance, dùng cho tràn của sort/hash/join. [S2]

Undo tái dùng theo vòng extent ◇; đầy undo gây `ORA-30036` cho người ghi [E1], còn undo bị ghi đè sớm gây `ORA-01555` cho người đọc [E2].

---

## 6. Thu nhỏ data file và cảnh báo

`ALTER DATABASE DATAFILE … RESIZE` chỉ cắt được phần sau extent cuối cùng đang dùng, nếu không sẽ báo `ORA-03297`. [E3] Với bigfile tablespace, bản 26ai có `DBMS_SPACE.SHRINK_TABLESPACE` sắp xếp lại rồi thu file về nhỏ nhất có thể; chạy chế độ phân tích trước để lấy đích gợi ý. [S2]

```sql
SET SERVEROUTPUT ON
EXEC DBMS_SPACE.SHRINK_TABLESPACE('APP_DATA', shrink_mode => DBMS_SPACE.TS_SHRINK_MODE_ANALYZE);
```

Nếu shrink khi autoextend tắt, tablespace có thể gần như không còn chỗ trống. [S2]

**Cảnh báo.** Ngưỡng mặc định của database mới: warning 85%, critical 97%, đặt bằng `DBMS_SERVER_ALERT.SET_THRESHOLD`, xem ở `DBA_OUTSTANDING_ALERTS`. [S3] **Segment Advisor** dùng thống kê AWR và lấy mẫu segment để gợi ý đối tượng nên thu hồi (kết quả ở `DBA_ADVISOR_*`; AWR/Advisor có thể đòi pack, xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07]]). [S3]

---

## 7. Những vấn đề hóc búa

### 7.1 Xoá 80% bảng, dung lượng không đổi

**Hiện tượng.** `DBA_SEGMENTS.BYTES` như cũ, full scan vẫn chậm.

**Cơ chế.** `DELETE` không thu hồi block; extent chỉ quay về tablespace khi drop, truncate, shrink, move hay rebuild. [S1] HWM không lùi nên full scan vẫn đi qua vùng rỗng.

**Đo.** `DBMS_SPACE.SPACE_USAGE` cho phân bố block theo mức đầy (ASSM), `UNUSED_SPACE` cho phần trên HWM. [S3]

**Xử lý.** Nếu bảng sẽ lại đầy (hàng đợi, staging tuần hoàn) thì **đừng thu**: chỗ trống được tái dùng và thu rồi lại nở chỉ tốn công. Thu khi mức giảm là vĩnh viễn: `SHRINK SPACE`, hoặc thiết kế partition theo thời gian để `DROP PARTITION`.

### 7.2 Shrink làm đổi rowid và có thể vẫn chặn

**Hiện tượng.** Ứng dụng lưu rowid để tra nhanh trả sai hàng; lệnh shrink đứng ở cuối.

**Cơ chế.** Dời hàng nên rowid đổi (vì thế cần row movement). [S3] Pha cuối cần chặn DML ngắn [S3]; nếu có transaction dài đang mở trên bảng thì phải đợi nó, và người đến sau xếp hàng. ◇ Shrink cũng là DML khối lượng lớn: sinh redo và undo, làm xấu clustering factor ◇ ([[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]]).

**Xử lý.** Không lưu rowid lâu dài; `COMPACT` trước, pha nhả chỗ sau; kiểm tra transaction dài.

### 7.3 `ORA-01653` lúc nạp dữ liệu

**Hiện tượng.** Nạp 8 giờ thì chết vì tablespace không mở rộng được, rollback thêm nhiều giờ.

**Cơ chế.** Không tìm được extent trống trong bitmap ở mọi data file và file không autoextend thêm được. [S1] (mã lỗi: [S3])

**Xử lý.** **Resumable space allocation**: câu lệnh treo chờ thay vì lỗi; cần quyền `RESUMABLE`, bật bằng `ALTER SESSION ENABLE RESUMABLE TIMEOUT 3600`; theo dõi ở `DBA_RESUMABLE`, báo động bằng trigger `AFTER SUSPEND`. Xử được hết chỗ, hết max extent, vượt quota. [S3] Mặt trái: câu treo vẫn giữ lock và undo ◇.

### 7.4 Tablespace trống nhiều mà file không thu được

**Cơ chế.** Một extent của object nhỏ (hay object trong recycle bin ◇) nằm gần cuối file chặn `RESIZE`.

**Đo.** `DBA_EXTENTS` sắp theo `BLOCK_ID DESC` tìm chủ của extent cuối; `DBA_FREE_SPACE` cho phần trống. ◇

**Xử lý.** Move/rebuild đúng các object ở đuôi xuống vị trí thấp (hoặc sang tablespace khác) rồi resize; `PURGE` recycle bin ◇; hoặc `SHRINK_TABLESPACE` với bigfile. [S2]

### 7.5 Temp đầy nhưng nhìn lại thì trống

**Hiện tượng.** `ORA-01652` [E4] vài lần mỗi đêm; sáng kiểm tra temp trống.

**Cơ chế.** Temporary segment bị bỏ khi câu xong [S1], nên đỉnh sử dụng biến mất theo nó. Nguyên nhân thường là plan ước lượng sai làm hash join tràn lớn, hoặc parallel nhân số work area ([[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]]). ◇

**Đo.** `V$TEMPSEG_USAGE` tại thời điểm chạy; ASH lưu temp theo mẫu (cần Diagnostics Pack). ◇

**Xử lý.** Sửa plan trước; rồi mới tăng temp. Tăng temp không chữa phép join Cartesian.

### 7.6 Một LOB lớn làm sổ không gian khó đọc

**Hiện tượng.** Bảng nhỏ nhưng schema phình; shrink bảng không giảm.

**Cơ chế.** LOB có segment riêng [S1]; SecureFiles không shrink được. [S3] LOB nhỏ có thể nằm trong hàng, lớn thì ra segment LOB ◇.

**Đo.** `DBA_LOBS` nối `DBA_SEGMENTS` ◇.

**Xử lý.** `ALTER TABLE … MOVE LOB (col) STORE AS (…)` (cần chỗ tạm) ◇; vòng đời dữ liệu bằng partition.

---

## 8. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng.

```sql
CREATE TABLE t_sp (id NUMBER, pad CHAR(500));
INSERT INTO t_sp SELECT level, 'x' FROM dual CONNECT BY level <= 200000; COMMIT;
SELECT blocks, extents, bytes/1024/1024 mb FROM user_segments WHERE segment_name = 'T_SP';

DELETE FROM t_sp WHERE MOD(id, 5) <> 0; COMMIT;
SELECT blocks, extents, bytes/1024/1024 mb FROM user_segments WHERE segment_name = 'T_SP';

ALTER TABLE t_sp ENABLE ROW MOVEMENT;
SELECT rowid FROM t_sp WHERE id = 100000;
ALTER TABLE t_sp SHRINK SPACE;
SELECT rowid FROM t_sp WHERE id = 100000;
SELECT blocks, extents, bytes/1024/1024 mb FROM user_segments WHERE segment_name = 'T_SP';
```

Kỳ vọng: sau `DELETE`, ba con số không đổi; sau shrink giảm còn khoảng một phần năm và rowid của hàng 100000 có thể khác. Thử thêm một function-based index rồi shrink để thấy bị từ chối.

---

## 9. Hiểu lầm thường gặp

> [!question]- "`DELETE` trả đĩa."
> Không trả extent, càng không trả đĩa. [S1]

> [!question]- "Shrink và move như nhau."
> Shrink tại chỗ, không cần chỗ gấp đôi; move chép sang segment mới. [S3]

> [!question]- "Nhiều extent là phân mảnh, phải reorg."
> Với bitmap, số extent tự nó hiếm khi là vấn đề; thứ đáng đo là block trống dưới HWM. ◇

> [!question]- "Temp tablespace đầy thì tăng là xong."
> Đỉnh temp thường là triệu chứng của plan.

## 10. Tự kiểm tra

> [!question]- Câu 1. `DEALLOCATE UNUSED` có giúp sau khi xoá hàng loạt ở giữa bảng không?
> Gần như không: nó chỉ trả phần trên HWM. [S3]

> [!question]- Câu 2. Vì sao full scan bỏ qua vài block dưới HWM?
> Chúng nằm giữa low HWM và HWM và chưa định dạng. [S1]

> [!question]- Câu 3. Bảng nén BASIC cần thu chỗ, làm gì?
> Không shrink được; dùng move hoặc redefinition. [S3]

## 11. Checklist

- [ ] Biết tablespace nào autoextend, `MAXSIZE` bao nhiêu, đĩa còn đủ không.
- [ ] Cảnh báo theo ngưỡng và theo tốc độ tăng.
- [ ] Job nạp lớn bật resumable và có người được báo.
- [ ] Trước khi shrink: bảng có lại đầy không, có ai giữ rowid không, object có shrink được không.
- [ ] Dữ liệu có hạn lưu được partition theo thời gian.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Cấp phát extent, uniform cho temp, trạng thái block, low HWM, temporary segment, khi nào extent được trả | S1 |
| Bigfile/smallfile, `AUTOALLOCATE` 64 KB, `UNIFORM` 1 MB, temp file, group, local temp, shrink temp và bigfile | S2 |
| Segment shrink và giới hạn, Segment Advisor, resumable, ngưỡng cảnh báo, `DEALLOCATE UNUSED` | S3 |
| Giấy phép | S4 |
| `ORA-30036`, `ORA-01555`, `ORA-03297`, `ORA-01652` | E1, E2, E3, E4 |

- **S1** https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/logical-storage-structures.html
- **S2** https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-tablespaces.html
- **S3** https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-space-for-schema-objects.html
- **S4** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html
- **E1** https://docs.oracle.com/en/error-help/db/ora-30036/
- **E2** https://docs.oracle.com/en/error-help/db/ora-01555/
- **E3** https://docs.oracle.com/en/error-help/db/ora-03297/
- **E4** https://docs.oracle.com/en/error-help/db/ora-01652/

> Lưu ý trung thực: không lab nào được chạy. S1, S2 và S3 dài hơn phần công cụ đọc trả về. ASM không được trình bày trong bài. ◇ gồm: nội dung `SYSAUX`, cách `AUTOALLOCATE` tăng cỡ, tác động của `MOVE` lên index, recycle bin, các view đo và lệnh di chuyển LOB.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01 Oracle: kiến trúc instance và database]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler|REL-MS-01 SQL Server: buffer pool, transaction log và scheduler]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
