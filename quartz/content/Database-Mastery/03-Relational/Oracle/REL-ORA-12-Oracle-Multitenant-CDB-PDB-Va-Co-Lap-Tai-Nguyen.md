---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, multitenant, cdb, pdb, resource-manager, noisy-neighbor, learning]
aliases: [Oracle Multitenant, Oracle CDB PDB, PDB resource isolation, PDB clone relocate, common user local user]
---

# REL-ORA-12 — Multitenant: CDB, PDB và cô lập tài nguyên

> **Bài này dành cho ai?** Bạn đã biết "một cluster PostgreSQL chứa nhiều database" và muốn hiểu PDB khác gì: chung cái gì, riêng cái gì, chia CPU, bộ nhớ, I/O ra sao, và di chuyển một PDB đang chạy như thế nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Phần định nghĩa CDB/PDB đã có ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]] mục 7; bài này đi vào cô lập và vòng đời.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. PDB cô lập những gì một cách tự nhiên, và **không** cô lập những gì?
> 2. `shares` và `utilization_limit` khác nhau thế nào?
> 3. Vì sao một PDB vẫn làm chậm PDB khác dù đã giới hạn CPU?
> 4. Common user và local user khác nhau ra sao, và vì sao common user là rủi ro leo thang quyền?
> 5. Clone một PDB đang nhận ghi cần điều kiện gì?
> 6. Relocate một PDB thì client cũ đi đâu?

> [!summary] TL;DR
> 1. CDB có một instance, một bộ control file và redo; mỗi PDB có data file và dictionary riêng.
> 2. Cô lập tài nguyên **không mặc định**: phải cấu hình resource plan và tham số theo PDB.
> 3. `shares` là phần bảo đảm khi tranh chấp; `utilization_limit` (hoặc `CPU_COUNT`) là trần cứng.
> 4. Redo, LGWR, log switch, archive và nhiều cấu trúc trong SGA vẫn chung.
> 5. Hot clone cần `ARCHIVELOG` và local undo mode.
> 6. Resource Manager chỉ có ở Enterprise Edition; số PDB được dùng tuỳ giấy phép.

---

## 0. Ẩn dụ: toà nhà cho thuê

Mỗi PDB là một căn hộ: khoá riêng, đồ đạc riêng. Nhưng cả toà dùng chung một đường ống nước (redo), một thang máy (LGWR) và một công tơ tổng. Khoá cửa không ngăn được hàng xóm xả hết áp lực nước.

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-24)
> - Từ 21c chỉ còn kiến trúc CDB. [M1]
> - Theo bảng giấy phép 19c: không mua option thì tối đa **3 user PDB**; Enterprise Edition kèm option **Oracle Multitenant** (trả phí) tối đa 252. [M2] Bản mới hơn có thể khác; kiểm tra tài liệu giấy phép đúng phiên bản.
> - **Resource Manager** chỉ có ở Enterprise Edition, Standard Edition 2 không có. [M2] Toàn bộ phần CDB resource plan dưới đây vì thế không áp dụng cho SE2.

---

## 1. Chung và riêng

![[Database-Mastery/assets/dbm-rel-ora-12-chung-va-rieng.svg]]

| Tầng | Chung cả CDB | Riêng từng PDB |
|---|---|---|
| Bộ nhớ, tiến trình | SGA, background process [M1] | Phần được chia qua tham số (mục 3) |
| File | Control file, online redo log [M1] | Data file, dictionary [M1]; undo ở local undo mode |
| Tên và quyền | Common user, common role [M6] | Local user, local role, schema |
| Vận hành | Upgrade và patch instance ◇ | Mở/đóng, clone, relocate |

Một session luôn ở trong đúng một container (`SHOW CON_NAME`); service của PDB quyết định nối vào đâu. ◇ So với PostgreSQL: hai database trong một cluster cũng chung shared buffers và WAL; PDB thêm dictionary tách rời (rút ra cắm nơi khác được) và một lớp điều phối tài nguyên mà PostgreSQL không có sẵn. ◇

---

## 2. Người dùng và quyền xuyên container

- **Common user/role** tạo ở root (hoặc application root), tồn tại ở mọi PDB hiện tại và tương lai; tên phải bắt đầu bằng `COMMON_USER_PREFIX` (mặc định `C##`). Role có sẵn của Oracle như `DBA` được miễn. [M6]
- **Local user/role** chỉ tồn tại trong một PDB và không được mang tiền tố đó. [M6]
- `GRANT … CONTAINER=ALL` áp cho mọi container kể cả PDB tạo sau, phải chạy từ root. Bỏ mệnh đề thì grant là local. [M6]

```sql
-- ở CDB$ROOT
CREATE USER c##ops IDENTIFIED BY "..." CONTAINER=ALL;
GRANT CREATE SESSION TO c##ops CONTAINER=ALL;
-- trong PDB
ALTER SESSION SET CONTAINER = pdb_a;
CREATE USER app IDENTIFIED BY "...";
```

**Lockdown profile** giới hạn việc PDB được làm: gói truy cập mạng (`UTL_HTTP`, `UTL_TCP`…), truy cập hệ điều hành (`UTL_FILE`), thao tác trên common object, câu lệnh như `ALTER SYSTEM`. [M6] Theo mặc định, PDB chạy tác vụ hệ điều hành dưới user `oracle`; tài liệu khuyên đặt `PDB_OS_CREDENTIAL` riêng cho từng PDB. [M6]

---

## 3. Chia tài nguyên

### 3.1 CPU và parallel server: CDB resource plan

Mỗi PDB nhận một *directive* [M3]:

- `shares`: phần bảo đảm tương đối. Ba PDB có shares 3, 3, 1 được bảo đảm 3/7, 3/7, 1/7; khi không tranh chấp, PDB được vượt phần của mình.
- `utilization_limit`: trần phần trăm CPU (0–100).
- `parallel_server_limit`: phần trăm của `PARALLEL_SERVERS_TARGET` ở root trước khi câu parallel phải xếp hàng. Tài liệu khuyên đặt `PARALLEL_SERVERS_TARGET` trong PDB thay cho tham số này.

PDB không có directive riêng dùng *default directive*, giá trị ban đầu `shares=1`, `utilization_limit=100`, `parallel_server_limit=100`. [M3] Nghĩa là PDB mới cắm vào **không bị trần nào**.

![[Database-Mastery/assets/dbm-rel-ora-12-shares-va-limit.svg]]

```sql
BEGIN
  DBMS_RESOURCE_MANAGER.CREATE_PENDING_AREA;                       -- ◇ cú pháp khung
  DBMS_RESOURCE_MANAGER.CREATE_CDB_PLAN(plan => 'p_cdb');          -- ◇
  DBMS_RESOURCE_MANAGER.CREATE_CDB_PLAN_DIRECTIVE(                 -- ◇
    plan => 'p_cdb', pluggable_database => 'pdb_oltp',
    shares => 3, utilization_limit => 100);
  DBMS_RESOURCE_MANAGER.CREATE_CDB_PLAN_DIRECTIVE(
    plan => 'p_cdb', pluggable_database => 'pdb_batch',
    shares => 1, utilization_limit => 40);
  DBMS_RESOURCE_MANAGER.VALIDATE_PENDING_AREA;
  DBMS_RESOURCE_MANAGER.SUBMIT_PENDING_AREA;
END;
/
ALTER SYSTEM SET RESOURCE_MANAGER_PLAN = 'p_cdb';
```

Nhiều PDB cùng hạng nên dùng **performance profile**: PDB tham gia bằng `DB_PERFORMANCE_PROFILE` (phải đóng mở lại PDB), một directive áp cho cả nhóm. Để chủ PDB không tự đổi hạng, đưa tham số đó vào lockdown profile. [M3]

`CPU_COUNT` đặt trong PDB giới hạn số CPU khi Resource Manager bật, đi theo PDB khi chuyển CDB; có cả `utilization_limit` thì giới hạn thấp hơn thắng. [M3]

### 3.2 Bộ nhớ

Tham số theo PDB chỉ điều khiển được khi root đặt `NONCDB_COMPATIBLE=false` và `MEMORY_TARGET` bằng 0 hoặc không đặt. [M3]

| Tham số trong PDB | Ý nghĩa và ràng buộc [M3] |
|---|---|
| `SGA_TARGET` | Trần SGA của PDB; chỉ cưỡng chế khi root có `SGA_TARGET` khác 0. Đây là tham số Oracle khuyên đặt |
| `SGA_MIN_SIZE` | Phần sàn; tối đa 50% `SGA_TARGET`, tổng mọi PDB tối đa 50% của root |
| `PGA_AGGREGATE_TARGET` | Không vượt root, và không quá 50% `PGA_AGGREGATE_LIMIT` |
| `PGA_AGGREGATE_LIMIT` | Trần PGA; ít nhất 2 lần target của PDB |

`SGA_TARGET` là trần, **không** phải phần dành riêng: tổng trần các PDB có thể vượt SGA thật (over-subscription). ◇ Muốn bảo đảm tối thiểu thì dùng `SGA_MIN_SIZE`.

### 3.3 I/O

`MAX_IOPS` và `MAX_MBPS` đặt theo PDB, mặc định 0 (không giới hạn); đặt ở root thì thành mặc định cho mọi container. I/O trọng yếu (control file, password file) được miễn nhưng vẫn được đếm. Không áp dụng trên Exadata (dùng IORM). [M3]

---

## 4. Vòng đời: clone, refresh, snapshot, relocate

**Tạo và rút cắm.** PDB mới sao từ `PDB$SEED`. `UNPLUG` sinh mô tả XML (hoặc file nén) để cắm vào CDB khác; `DBMS_PDB.CHECK_PLUG_COMPATIBILITY` và view `PDB_PLUG_IN_VIOLATIONS` báo lệch phiên bản, component, tham số. ◇

**Hot clone.** Nguồn giữ read/write trong lúc sao chỉ khi CDB ở `ARCHIVELOG` **và** local undo mode; nếu không, nguồn phải mở read-only. Archived log sinh trong thời gian clone phải còn. [M4]

**Refreshable clone.** Bản sao được cập nhật bằng redo phát sinh từ lần áp trước; chế độ `MANUAL` hoặc `EVERY n MINUTES`; khi refresh bản sao phải đóng hoặc read-only. [M4]

```sql
CREATE PLUGGABLE DATABASE pdb_rpt FROM pdb_a@src_link REFRESH MODE EVERY 60 MINUTES;
```

**Snapshot copy.** `… SNAPSHOT COPY` dựa vào snapshot của storage, copy-on-write nên chỉ block sửa mới tốn chỗ; không unplug được và không xoá được snapshot nền khi PDB còn phụ thuộc. `ALTER PLUGGABLE DATABASE MATERIALIZE` biến nó thành bản đầy đủ. [M4] Dữ liệu mã hoá thì phải đưa mật khẩu keystore khi clone. [M4]

**Relocate.** Sao data file, redo và undo ở mức block trong khi nguồn vẫn read/write; khi đích mở thì session nguồn được rút dần và nguồn đóng; hai bản không bao giờ cùng mở. Nguồn còn lại một *tombstone PDB* trạng thái `RELOCATED` để chuyển tiếp. [M5] Với `AVAILABILITY MAX` (hai mạng listener tách rời), listener cũ được cấu hình chuyển tiếp; đây là biện pháp tạm cho tới khi đổi connect string. [M5]

---

## 5. Những vấn đề hóc búa

### 5.1 Hàng xóm ồn ào dù đã chia CPU

**Hiện tượng.** PDB OLTP chậm khi PDB batch chạy, dù batch bị giới hạn 40% CPU.

**Cơ chế.** CPU chỉ là một tài nguyên. Một LGWR và một chuỗi redo log phục vụ mọi PDB [M1]; batch sinh redo dồn dập làm `log file sync` của OLTP dài ra, log switch dày, archive không kịp thì **cả CDB** đứng. Buffer cache chung nên full scan lớn đẩy block nóng của người khác ra ngoài, trừ khi có sàn bộ nhớ. ◇

**Đo.** `V$RSRCPDBMETRIC` cho CPU đã dùng và bị throttle theo PDB; AWR theo PDB; wait `resmgr:cpu quantum` là dấu hiệu bị chặn CPU. ◇

**Xử lý.** Thêm `MAX_MBPS`/`MAX_IOPS` cho batch, `SGA_MIN_SIZE` cho OLTP; batch giảm redo (direct path, xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]]); nếu yêu cầu cô lập thật thì tách CDB.

**Giới hạn còn lại.** Không có cấu hình nào cho mỗi PDB một luồng redo riêng.

### 5.2 `shares` không phải quota

**Hiện tượng.** PDB được shares thấp nhất vẫn chiếm 100% CPU ban đêm; ban ngày người dùng của nó phàn nàn chậm thất thường.

**Cơ chế.** Shares chỉ có tác dụng khi tranh chấp; rảnh thì PDB nào cũng được vượt. [M3] Hiệu năng vì thế phụ thuộc hàng xóm.

**Xử lý.** Muốn hiệu năng **dự đoán được** (bán theo gói dịch vụ), đặt trần `utilization_limit`/`CPU_COUNT`, chấp nhận CPU để trống. Muốn thông lượng tối đa, chỉ dùng shares. Đây là đánh đổi, không có giá trị đúng chung.

### 5.3 Resource plan chưa bật hoặc PDB rơi vào default

**Hiện tượng.** Đã tạo directive mà không có tác dụng.

**Cơ chế.** Plan phải được kích hoạt bằng `RESOURCE_MANAGER_PLAN` ◇; PDB mới không có directive nhận default 1/100/100 [M3].

**Đo.** `DBA_CDB_RSRC_PLAN_DIRECTIVES` và `V$RSRC_PLAN` ◇.

**Xử lý.** Hạ default directive (`UPDATE_CDB_DEFAULT_DIRECTIVE`) để PDB mới bị trần an toàn. [M3]

### 5.4 Connection và process là tài nguyên chung

**Hiện tượng.** Một PDB rò connection làm PDB khác nhận `ORA-00020` hoặc `ORA-00018`.

**Cơ chế ◇.** `PROCESSES` là giới hạn của instance; không đặt trần theo PDB thì ai tới trước dùng trước. `SESSIONS` đặt được trong PDB.

**Xử lý.** Đặt `SESSIONS` cho từng PDB, dimension pool ứng dụng theo tổng của CDB chứ không theo một PDB.

### 5.5 Common user là cây cầu xuyên tường

**Hiện tượng.** Quản trị viên của một PDB leo thang được sang dữ liệu PDB khác.

**Cơ chế.** Common user tồn tại ở mọi container, và grant `CONTAINER=ALL` mở quyền ở cả PDB tương lai [M6]. Mã chạy dưới danh tính chung (proxy, object chung, truy cập OS bằng user `oracle`) là đường leo thang mà lockdown profile được thiết kế để chặn. [M6]

**Xử lý.** Common user chỉ cho vận hành; không `GRANT … TO PUBLIC CONTAINER=ALL`; lockdown profile + OS credential riêng cho PDB của bên thứ ba.

### 5.6 Clone và cắm: bản sao mang theo cả những thứ nguy hiểm

**Hiện tượng.** Bản clone cho môi trường test gửi email thật, gọi hệ thống thật, hoặc cắm vào CDB khác thì mở ở chế độ restricted.

**Cơ chế.** Clone sao nguyên data file và dictionary: database link, scheduler job, dữ liệu cá nhân đều đi theo ◇. Lệch phiên bản hay component được ghi vào `PDB_PLUG_IN_VIOLATIONS` ◇.

**Xử lý.** Script hậu clone: tắt job, đổi database link, che dữ liệu; kiểm tra violations trước khi mở cho người dùng.

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Môi trường viết bài không có Oracle; kết quả là kỳ vọng. Bản Free có giới hạn tài nguyên và giấy phép riêng ([[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]]); Lab 2 cần Enterprise Edition.

```sql
-- Lab 1: hình dạng CDB
SELECT con_id, name, open_mode FROM v$pdbs;
SELECT property_value FROM database_properties WHERE property_name = 'LOCAL_UNDO_ENABLED';
SELECT log_mode FROM v$database;

-- Lab 2: shares so với limit. Chạy vòng lặp CPU giống nhau ở hai PDB,
-- bật p_cdb ở mục 3.1 rồi quan sát:
SELECT con_id, cpu_utilization_limit, avg_running_sessions, avg_waiting_sessions
FROM   v$rsrcpdbmetric;                 -- ◇ tên cột

-- Lab 3: hot clone trong khi nguồn đang ghi
CREATE PLUGGABLE DATABASE pdb_copy FROM pdb_a;
ALTER PLUGGABLE DATABASE pdb_copy OPEN;
SELECT name, type, message, status FROM pdb_plug_in_violations;
```

Kỳ vọng Lab 2: PDB batch bị trần thì `avg_waiting_sessions` tăng dù máy còn CPU rảnh. Lab 3: thành công khi log mode là `ARCHIVELOG` và local undo bật; nếu không, lỗi trừ khi nguồn read-only.

---

## 7. Hiểu lầm thường gặp

> [!question]- "PDB giống VM, tài nguyên tách sẵn."
> Không. Chung instance và redo; mặc định không có trần CPU. [M1][M3]

> [!question]- "Đặt `SGA_TARGET` cho PDB là giữ chỗ bộ nhớ."
> Đó là trần. Sàn là `SGA_MIN_SIZE`. ◇

> [!question]- "Common user là user của root."
> Nó tồn tại ở root **và** mọi PDB. [M6]

> [!question]- "Snapshot copy là bản backup."
> Nó phụ thuộc snapshot nguồn cho tới khi materialize. [M4]

## 8. Tự kiểm tra

> [!question]- Câu 1. Shares 2, 1, 1, cả ba bận. Mỗi PDB được bảo đảm bao nhiêu?
> 1/2, 1/4, 1/4.

> [!question]- Câu 2. PDB mới tạo, plan đang bật nhưng không có directive cho nó. Trần CPU?
> Theo default directive, ban đầu `utilization_limit` 100. [M3]

> [!question]- Câu 3. CDB ở `NOARCHIVELOG`, muốn clone PDB đang chạy?
> Phải mở nguồn read-only, tức dừng ghi. [M4]

> [!question]- Câu 4. Batch bị giới hạn CPU mà OLTP vẫn chờ `log file sync`. Vì sao?
> Redo và LGWR chung; giới hạn CPU không chia luồng redo.

## 9. Checklist

- [ ] Biết số PDB và option đang được cấp phép.
- [ ] Có CDB resource plan đang bật, default directive không để 100%.
- [ ] PDB quan trọng có `SGA_MIN_SIZE`; PDB ồn ào có trần I/O.
- [ ] `SESSIONS` đặt theo PDB.
- [ ] Common user được rà định kỳ; PDB thuê ngoài có lockdown profile.
- [ ] Quy trình clone có bước vô hiệu hoá job, link và che dữ liệu.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]] (backup và khôi phục)

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| CDB/PDB, phần chung và riêng | M1 |
| Số PDB theo giấy phép, Resource Manager chỉ EE | M2 |
| Shares, limit, default directive, profile, tham số bộ nhớ, `CPU_COUNT`, `MAX_IOPS`/`MAX_MBPS` | M3 |
| Hot clone, refreshable, snapshot copy, keystore | M4 |
| Relocate, `AVAILABILITY MAX`, tombstone | M5 |
| Common/local user, `CONTAINER=ALL`, lockdown profile, `PDB_OS_CREDENTIAL` | M6 |

- **M1** https://docs.oracle.com/en/database/oracle/oracle-database/26/multi/introduction-to-the-multitenant-architecture.html (dẫn lại theo REL-ORA-01)
- **M2** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html
- **M3** https://docs.oracle.com/en/database/oracle/oracle-database/19/multi/using-oracle-resource-manager-for-pdbs-with-sql-plus.html
- **M4** https://docs.oracle.com/en/database/oracle/oracle-database/19/multi/cloning-a-pdb.html
- **M5** https://docs.oracle.com/en/database/oracle/oracle-database/19/multi/relocating-a-pdb.html
- **M6** https://docs.oracle.com/en/database/oracle/oracle-database/19/multi/managing-security-for-a-multitenant-environment.html

> Lưu ý trung thực: không lab nào được chạy. Các trang M3, M4, M6 dài hơn phần công cụ đọc trả về; tôi chỉ đọc phần đầu. Trang M1 không được mở lại trong phiên viết bài này. ◇ gồm: cú pháp PL/SQL tạo CDB plan, over-subscription SGA, `PROCESSES`/`SESSIONS`, các view đo và tên cột, unplug/plug, patching, nội dung đi theo clone.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
