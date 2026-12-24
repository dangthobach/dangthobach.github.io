---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, data-types, sequence, identity, temporary-table, external-table, cluster, constraint, data-dictionary, v-dollar, learning]
aliases: [Oracle data types, Oracle sequence identity, Oracle temporary table, Oracle data dictionary, Oracle dynamic performance views]
---

# REL-ORA-17 — Kiểu dữ liệu, schema object, constraint và data dictionary

> **Bài này dành cho ai?** Bạn viết schema và truy vấn trên Oracle bằng phản xạ PostgreSQL, rồi gặp số sequence thủng lỗ, bảng tạm cho plan lạ, constraint chỉ nổ lúc commit, hoặc cùng một câu `ALL_TABLES` mà hai session trả kết quả khác nhau.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Cấu trúc block ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]]; ánh xạ kiểu khi chuyển sang PostgreSQL ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `VARCHAR2`, `CHAR`, `NUMBER`, `DATE` lưu và so sánh thế nào, giới hạn ở đâu?
> 2. Vì sao sequence thủng số, và `CACHE`, `ORDER`, `SCALE`, `SESSION` đổi điều gì?
> 3. Global temporary table và private temporary table khác nhau ở đâu?
> 4. Khi nào table cluster có lợi, khi nào nó hại?
> 5. Bốn trạng thái constraint và `DEFERRABLE` có hệ quả gì tới index và giao dịch?
> 6. `DBA_*`, `ALL_*`, `USER_*`, `V$`, `GV$` là gì và lấy số liệu từ đâu?

> [!summary] TL;DR
> 1. `NUMBER` là thập phân tối đa 38 chữ số; `DATE` có giờ; chuỗi dài 0 hiện được coi là `NULL`. [S1][S2]
> 2. Sequence không theo transaction, mặc định cache 20; thủng số là bình thường. [S3]
> 3. Bảng tạm giữ định nghĩa (GTT) hoặc chỉ sống trong bộ nhớ (PTT); dữ liệu luôn riêng từng session. [S4][S5]
> 4. Indexed và hash cluster đặt hàng cùng khoá vào cùng block, đổi lại ghi và scan kém linh hoạt. [S4]
> 5. Constraint deferrable dùng index không unique; `NOVALIDATE` + `RELY` là lời hứa optimizer sẽ tin. [S6]
> 6. Data dictionary là bảng của `SYS` trên đĩa; `V$` là bảng ảo từ cấu trúc bộ nhớ, không read-consistent. [S9]

---

## 0. Ẩn dụ: sổ địa chính và bảng điện tử ở sảnh

Data dictionary là sổ địa chính: ghi nhà nào tồn tại, của ai, xây theo quy tắc gì. Sổ đổi khi có giấy tờ (DDL). Dynamic performance view là bảng điện tử ở sảnh: số người đang đứng, quầy nào đang bận. Nó đổi liên tục, đọc hai dòng có thể thuộc hai thời điểm, và mất sạch khi tắt điện.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Phần lớn nguồn là bộ tài liệu 26 (Oracle AI Database 26ai). Chi tiết identity column và external table clause lấy từ SQL Reference 19c [S7]. `BOOLEAN`, `JSON`, `VECTOR` là kiểu của các bản mới; đừng giả định 19c có đủ. ◇

---

## 1. Kiểu dữ liệu

### 1.1 Bảng tra

| Kiểu | Giới hạn và kích thước [S1] | Điều hay sai |
|---|---|---|
| `VARCHAR2(n [BYTE\|CHAR])` | 4000 khi `MAX_STRING_SIZE=STANDARD`, 32767 khi `EXTENDED` | Không ghi `BYTE`/`CHAR` thì `NLS_LENGTH_SEMANTICS` quyết định |
| `CHAR(n)` | tối đa 2000 byte, mặc định 1 | Được đệm khoảng trắng tới đủ độ dài |
| `NUMBER(p,s)` | p 1–38, s −84 tới 127, 1–22 byte | Thừa scale thì làm tròn, thừa precision thì lỗi |
| `BINARY_FLOAT` / `BINARY_DOUBLE` | 4 / 8 byte, nhị phân | Không dùng cho tiền ◇ |
| `DATE` | 7 byte, có giờ phút giây, không múi giờ | `WHERE d = DATE '2026-01-01'` chỉ khớp 00:00:00 |
| `TIMESTAMP(n)` | n mặc định 6; 7 hoặc 11 byte | |
| `TIMESTAMP WITH TIME ZONE` | 13 byte, lưu offset hoặc vùng | Khác loại `LOCAL` |
| `TIMESTAMP WITH LOCAL TIME ZONE` | chuẩn hoá về múi giờ database, hiển thị theo session | Không nhớ múi giờ gốc |
| `RAW(n)` | 2000 (standard) hoặc 32767 (extended) | So với chuỗi sẽ đổi qua hex |
| `CLOB`/`BLOB` | tới (4 GB − 1) × block size | |
| `ROWID` / `UROWID` | địa chỉ vật lý / logic (IOT) | Không phải khoá bền |
| `BOOLEAN` | `TRUE`, `FALSE`, và `NULL` | Ba trị, không phải hai |
| `JSON` | tối đa 32 MB; cần tablespace ASSM | |
| `VECTOR` | `INT8`, `FLOAT32`, `FLOAT64`, `BINARY` | |

`LONG` và `LONG RAW` đã deprecated: một bảng chỉ có một cột `LONG`, không index được, không dùng trong `WHERE`. [S1]

### 1.2 Ngữ nghĩa đáng nhớ

**Byte và ký tự.** Với AL32UTF8 một chữ tiếng Việt có dấu chiếm nhiều byte ◇. Cột `VARCHAR2(20 BYTE)` có thể từ chối một chuỗi 20 ký tự. Khai báo `CHAR` tường minh trong DDL để không phụ thuộc cấu hình session của người chạy migration.

**Chuỗi rỗng.** Oracle hiện coi giá trị ký tự dài 0 là `NULL`, đồng thời khuyến cáo đừng dựa vào điều đó vì có thể thay đổi. [S2] Hệ quả: `col = ''` không bao giờ đúng; phải viết `col IS NULL`.

**Chuyển kiểu ngầm.** Khi trộn số và chuỗi, kiểu số có thứ tự ưu tiên cao hơn kiểu ký tự [S1], nên so `varchar_col = 123` có xu hướng đổi **cột** sang số: index thường trên cột không dùng được, và một hàng chứa chữ làm cả câu lỗi. ◇ Luôn bind đúng kiểu; phía Java tránh `setObject` mơ hồ cho cột mã dạng chuỗi ◇.

**NULL trên đĩa.** `NULL` nằm giữa hai giá trị tốn 1 byte độ dài; các `NULL` ở cuối hàng không tốn gì. Thứ tự cột vật lý thường theo `CREATE TABLE` nhưng không được bảo đảm, và hàng từ 256 cột trở lên bị chia nhiều row piece. [S4] Vì vậy đặt cột thưa về cuối giúp hàng ngắn hơn chút ◇.

**Cột ảo và cột ẩn.** Virtual column tính từ biểu thức và không lưu trên đĩa (trừ khi được materialize, ví dụ qua index). Invisible column chỉ xuất hiện khi được nêu tên, tiện để thêm cột mà không làm vỡ `SELECT *` hay `INSERT` không liệt kê cột. [S4]

---

## 2. Sequence và identity

### 2.1 Cơ chế

Sequence là một object cấp số, tăng độc lập với giao dịch: rollback không trả số. Không khai gì thì tăng 1, bắt đầu 1, `NOCYCLE`, `NOORDER`, `NOKEEP`, `CACHE 20`. Sau sự cố, tối đa `CACHE` giá trị chưa dùng trong DML đã commit bị mất. [S3]

| Tuỳ chọn | Tác dụng [S3] | Đánh đổi |
|---|---|---|
| `CACHE n` | Cấp sẵn n số | Mất nhiều số hơn khi sự cố |
| `NOCACHE` | Không cấp sẵn | Mỗi lần lấy số phải cập nhật dictionary ◇ |
| `ORDER` | Bảo đảm cấp theo thứ tự yêu cầu | Trên RAC phải phối hợp giữa instance ◇ |
| `SCALE` | Thêm tiền tố từ instance id và session id | Số không còn tăng theo thời gian; không nên đi với `ORDER` |
| `KEEP` | Giữ giá trị `NEXTVAL` khi Application Continuity replay | Chỉ áp cho chủ schema, user khác cần object privilege |
| `SESSION` | Số chỉ unique trong một session, không bền | Dành cho GTT; `CACHE`/`ORDER` bị bỏ qua |

### 2.2 Identity column

`GENERATED ... AS IDENTITY` là sequence gắn vào cột. [S7]

- `ALWAYS` (mặc định): tự đưa giá trị vào `INSERT`/`UPDATE` là lỗi.
- `BY DEFAULT`: sinh khi bạn không đưa giá trị.
- `BY DEFAULT ON NULL`: sinh cả khi bạn đưa `NULL`.
- Một bảng một identity, kiểu số, kéo theo `NOT NULL`, không đi cùng `DEFAULT`, và `CREATE TABLE AS SELECT` **không** kế thừa tính identity.

Cách khác là `DEFAULT seq.NEXTVAL`; người insert cần `INSERT` trên bảng và `SELECT` trên sequence, và drop sequence làm insert dùng default đó lỗi. [S7]

> [!warning] Nạp dữ liệu rồi quên đồng bộ
> Với `BY DEFAULT`, nạp ID cũ vào không tự đẩy bộ sinh số lên. Lần insert sau có thể đụng primary key. ◇ Sau khi nạp phải chỉnh điểm bắt đầu của sequence.

---

## 3. Bảng tạm

| | Global temporary (GTT) | Private temporary (PTT) |
|---|---|---|
| Định nghĩa | Object bền, mọi session thấy | Chỉ trong bộ nhớ, chỉ session tạo thấy [S5] |
| Tên | Tự do | Bắt đầu bằng tiền tố `ORA$PTT_` theo tham số `PRIVATE_TEMP_TABLE_PREFIX` [S5] |
| Phạm vi dữ liệu | `ON COMMIT DELETE ROWS` hoặc `PRESERVE ROWS` | `ON COMMIT DROP DEFINITION` hoặc `PRESERVE DEFINITION` |
| Index | Tạo được, cũng tạm [S4] | Không [S4] |
| `DBMS_STATS` | Được | Không [S11] |

Segment chỉ được cấp khi session insert lần đầu; bảng theo giao dịch trả segment lúc kết thúc giao dịch, bảng theo session trả lúc hết session. [S4] Phần không gian temp đã bàn ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13]].

**Undo của bảng tạm.** Thay đổi trên bảng tạm vẫn cần undo để rollback. Mặc định (`TEMP_UNDO_ENABLED=false`) undo đó đi vào undo thường, mà undo thường lại sinh redo. Bật `true` thì undo của object tạm nằm ở temporary undo, giảm cả undo lẫn redo; đã tạo object tạm trong session rồi thì không đổi được nữa. Trên standby tham số bị bỏ qua vì temporary undo luôn bật. [S8]

**So với PostgreSQL ◇.** PostgreSQL tạo bảng tạm thật trong catalog mỗi lần, gây phình `pg_class`/`pg_attribute` khi tạo liên tục. GTT của Oracle tạo một lần lúc deploy, không DDL lúc chạy.

---

## 4. External table

External table cho đọc dữ liệu ngoài database như một bảng; database chỉ giữ metadata. Access driver gồm `ORACLE_LOADER` (mặc định), `ORACLE_DATAPUMP`, `ORACLE_HDFS`, `ORACLE_HIVE`, `ORACLE_BIGDATA`. [S4] Đường dẫn đi qua **directory object**. [S7]

Giới hạn: read-only (ngoại lệ là ghi ra file bằng CTAS với `ORACLE_DATAPUMP`) [S4]; không tạo index; không là bảng tạm; không có invisible column; constraint chỉ gồm `NOT NULL` và các khoá khai `RELY DISABLE`. `REJECT LIMIT` mặc định **0**: một dòng lỗi định dạng làm cả truy vấn thất bại. [S7]

```sql
CREATE TABLE ext_reading (sensor_id NUMBER, at_ts VARCHAR2(40), val NUMBER)
ORGANIZATION EXTERNAL (
  TYPE ORACLE_LOADER DEFAULT DIRECTORY data_in
  ACCESS PARAMETERS (RECORDS DELIMITED BY NEWLINE FIELDS TERMINATED BY ',')
  LOCATION ('reading.csv'))
REJECT LIMIT 100;
```

Cách dùng điển hình: đọc file, kiểm tra, rồi `INSERT /*+ APPEND */` vào bảng thật ([[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]]). Không có thống kê và index nên đừng join lặp lại trên external table. ◇

---

## 5. Table cluster

![[Database-Mastery/assets/dbm-rel-ora-17-cluster.svg]]

Table cluster là nhóm bảng có chung cột và cất dữ liệu liên quan vào cùng block; cột chung đó là **cluster key**. [S4]

**Indexed cluster** định vị block qua một B-tree trên cluster key; phải tạo cluster index **trước** khi insert hàng đầu tiên. [S4]

```sql
CREATE CLUSTER dept_cl (department_id NUMBER(4)) SIZE 512;
CREATE INDEX dept_cl_ix ON CLUSTER dept_cl;
```

**Hash cluster** thay index bằng hàm băm: `HASHKEYS` là số giá trị khoá dự kiến, `SIZE` là chỗ cho mỗi giá trị; chỗ cấp ban đầu xấp xỉ `HASHKEYS × SIZE / block_size` block. Hai khoá băm trùng làm block đầy thì nối overflow block, truy vấn tốn thêm I/O; sửa bằng cách tạo lại cluster với `HASHKEYS` khác. [S4]

Nên dùng hash cluster khi bảng đọc nhiều hơn ghi, truy vấn luôn bằng khoá, và đoán được số khoá lẫn lượng dữ liệu mỗi khoá. Nó không hỗ trợ range scan trên khoá không có index (phải full scan). Cluster nói chung không hợp khi bảng hay bị update, hay bị full scan, hoặc cần truncate. [S4]

Phép so: PostgreSQL `CLUSTER` chỉ sắp lại heap một lần, không duy trì ◇. Cluster của Oracle là cấu trúc lưu trữ được duy trì liên tục. Muốn sắp theo khoá chính của một bảng đơn thì xem index-organized table ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]].

---

## 6. Constraint

### 6.1 Thời điểm kiểm tra

Constraint được kiểm tra **sau khi cả câu lệnh chạy xong**, không phải từng hàng, nên một `UPDATE` dịch toàn bộ khoá tự tham chiếu vẫn hợp lệ. [S6]

| Khai báo | Khi vi phạm [S6] |
|---|---|
| `NOT DEFERRABLE` (mặc định) | Rollback câu lệnh |
| `DEFERRABLE INITIALLY IMMEDIATE` | Rollback câu lệnh; có thể hoãn bằng `SET CONSTRAINT` |
| `DEFERRABLE INITIALLY DEFERRED` | Kiểm tra lúc `COMMIT`; vi phạm thì rollback **cả giao dịch** |

`CHECK` cho qua khi điều kiện là true **hoặc unknown**; khoá unique cho phép `NULL`, nhưng khoá ghép có phần `NULL` thì các phần không `NULL` giống nhau vẫn bị từ chối. [S6] Điểm sau khác PostgreSQL, nơi mặc định `NULL` làm hai hàng luôn khác nhau ◇.

### 6.2 Trạng thái

| Trạng thái [S6] | Dữ liệu cũ | Dữ liệu mới | Ghi chú |
|---|---|---|---|
| `ENABLE VALIDATE` | phải đúng | phải đúng | bình thường |
| `ENABLE NOVALIDATE` | có thể sai | phải đúng | thêm constraint mà không quét dữ liệu cũ |
| `DISABLE VALIDATE` | đúng | không kiểm tra | drop index, cấm sửa cột bị ràng buộc |
| `DISABLE NOVALIDATE` | không biết | không biết | chỉ là khai báo |

`RELY` (đi với `NOVALIDATE`) cho phép optimizer tin constraint để suy luận join và rewrite sang materialized view; mặc định `NORELY`. [S6] 26ai còn có **assertion**: điều kiện boolean trên subquery, kiểm tra như constraint; tài liệu khuyên ưu tiên constraint thường. [S6]

### 6.3 Index đi kèm

Primary key và unique thường tạo unique index, hoặc dùng lại index phù hợp đã có. Constraint deferrable thì index sinh ra **không unique**. [S6] Foreign key nên có index ở bảng con: nếu không, xoá hoặc sửa khoá cha có thể phải khoá cả bảng con và quét nó. [S6] Chi tiết khoá `TM` ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]].

---

## 7. Data dictionary và dynamic performance views

![[Database-Mastery/assets/dbm-rel-ora-17-dictionary-va-v-dollar.svg]]

### 7.1 Data dictionary

Data dictionary là tập bảng gốc và view chỉ đọc chứa metadata. `SYS` sở hữu; chỉ Oracle được ghi, sửa tay có thể hỏng database vĩnh viễn. View giải mã bảng gốc đã chuẩn hoá. [S9]

| Tiền tố [S9] | Thấy gì |
|---|---|
| `USER_` | Object của chính bạn (không có cột `OWNER`) |
| `ALL_` | Object bạn có quyền, **phụ thuộc role đang bật** |
| `DBA_` | Toàn database (container hiện tại) |
| `CDB_` | Toàn CDB, thêm `CON_ID` |

`DICTIONARY` liệt kê mọi view từ điển; `DUAL` là bảng một cột một hàng. Phần từ điển hay dùng (chủ yếu cho parse) được giữ trong **data dictionary cache**. Trong CDB, định nghĩa object hệ thống chỉ nằm ở root và PDB trỏ tới qua metadata link, còn dữ liệu của PDB ở lại PDB. [S9] Kiến trúc CDB/PDB xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12]].

Truy vấn hay dùng:

```sql
SELECT object_name, object_type, status FROM user_objects WHERE status <> 'VALID';
SELECT constraint_name, constraint_type, status, validated, rely, deferrable
  FROM user_constraints WHERE table_name = 'ORDERS';
SELECT column_name, generation_type, sequence_name FROM user_tab_identity_cols;
SELECT parameter, gets, getmisses, modifications FROM v$rowcache ORDER BY getmisses DESC;
```

### 7.2 Dynamic performance views

`V$` là bảng ảo dựng từ cấu trúc bộ nhớ, cập nhật liên tục khi database chạy: tham số, bộ nhớ, trạng thái file, tiến độ job, SQL, thống kê. Chúng là fixed view (không sửa, không drop). View của `SYS` tên `V_$`, còn `V$` là public synonym trỏ tới; muốn cấp quyền thì cấp trên `V_$` ◇. `V$FIXED_TABLE` liệt kê tất cả. Gần như mỗi `V$` có `GV$` gom mọi instance RAC. [S9]

Hai tính chất quyết định cách đọc: **không bảo đảm read consistency**, và view đọc được tuỳ trạng thái database (ví dụ `V$INSTANCE` đọc được khi mới start, `V$DATAFILE` cần đã mount). [S9] Số liệu lịch sử phải đến từ AWR/ASH, có ràng buộc license ([[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07]]).

Tương ứng PostgreSQL ◇: data dictionary gần với `pg_catalog`/`information_schema`; `V$` gần với các view `pg_stat_*`.

---

## 8. Những vấn đề hóc búa

### 8.1 Số hoá đơn thủng và lộn thứ tự

**Hiện tượng.** ID nhảy từ 1012 sang 1041; hàng ID lớn lại được tạo trước.

**Cơ chế.** Rollback không trả số; sự cố làm mất phần cache chưa dùng. [S3] Trên RAC mỗi instance giữ cache riêng khi `NOORDER` ◇, nên thứ tự giữa hai instance không theo thời gian. `SCALE` cố ý làm số phân tán. [S3]

**Đo.** `SELECT sequence_name, cache_size, order_flag, scale_flag, last_number FROM user_sequences;` ◇

**Xử lý và giới hạn.** Không dùng sequence làm thứ tự sự kiện; thêm cột thời gian do database sinh (và ngay cả nó cũng không phải thứ tự commit). Cần dãy không thủng theo quy định thì dùng bảng đếm, khoá hàng trong cùng giao dịch: đúng nhưng tuần tự hoá mọi người ghi, nên giữ giao dịch ngắn và chia bộ đếm theo phạm vi nghiệp vụ.

### 8.2 Sequence thành điểm nghẽn

**Hiện tượng.** Insert đồng thời cao, wait nổi lên ở `row cache lock`, `enq: SQ - contention` hoặc `enq: SV - contention`.

**Cơ chế.** `row cache lock` là session đang chờ khoá trên data dictionary [S10]; `enq: SV` là chờ số từ sequence `ORDER` [S10]; `SQ` liên quan việc nạp lại cache của sequence ◇. Cache nhỏ hoặc `NOCACHE` biến mỗi vài lần lấy số thành một lần cập nhật từ điển ◇. Một nút thắt khác là index trên khoá tăng dần: mọi insert vào leaf block phải ([[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]]).

**Đo.** ASH/`V$SESSION` theo `event`; với `row cache lock`, tham số `cache id` nối sang `V$ROWCACHE.CACHE#` để biết cache nào. [S10][S12]

**Xử lý.** Tăng `CACHE` (tài liệu cũng khuyên lớn hơn 20 cho identity [S7]); bỏ `ORDER` nếu không thật sự cần; `SCALE` hoặc hash partition để tản index.

### 8.3 `ALL_*` nói khác nhau giữa hai session

**Hiện tượng.** Công cụ migration chạy tay thì thấy bảng, chạy trong stored procedure thì "không tồn tại".

**Cơ chế.** Kết quả `ALL_` phụ thuộc role đang bật; ví dụ trong tài liệu, `SET ROLE NONE` làm số object thấy được giảm rõ. [S9] Definer's rights PL/SQL không dùng role ◇ ([[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14]]).

**Đo.** So `SELECT * FROM session_roles;` ở hai ngữ cảnh. ◇

**Xử lý.** Cấp quyền trực tiếp cho schema chạy code, hoặc dùng `USER_` trong chính schema sở hữu. Giới hạn: cấp `SELECT ANY DICTIONARY` cho tiện là mở quá rộng ◇.

### 8.4 Bảng tạm, plan theo dữ liệu của người khác

**Hiện tượng.** Cùng câu join với GTT, job nạp 2 triệu dòng chạy nested loop vì optimizer nghĩ bảng có 10 dòng.

**Cơ chế.** Preference `GLOBAL_TEMP_TABLE_STATS` chọn `SHARED` hay `SESSION`. Với `SHARED`, một bộ thống kê dùng cho mọi session, và CTAS không tự gom thống kê. Với `SESSION`, optimizer ưu tiên thống kê của chính session, không có mới dùng bản shared; cursor dùng nó không được chia sẻ với session khác; gom thống kê chỉ invalidate cursor của chính session đó. [S13]

**Đo.** `DBMS_XPLAN.DISPLAY_CURSOR` so E-Rows với A-Rows; `DBA_TAB_STATISTICS.SCOPE` ◇; kiểm preference bằng `DBMS_STATS.GET_PREFS` ◇.

**Xử lý.** Đặt `SESSION` tường minh (đừng đoán mặc định; trang tôi đọc không nêu), gom thống kê sau khi nạp; hoặc để dynamic statistics. Bảng theo giao dịch chỉ giữ thống kê trong bộ nhớ và không có histogram. [S13] Cẩn thận: với `ON COMMIT DELETE ROWS`, một `COMMIT` thừa (kể cả do thủ tục gom thống kê ◇) có thể làm sạch dữ liệu vừa nạp.

### 8.5 Constraint deferred nổ ở `COMMIT`

**Hiện tượng.** Ứng dụng Java nhận `ORA-02091` lúc commit ◇, mất cả giao dịch, stack trace không chỉ ra câu lệnh sai.

**Cơ chế.** `INITIALLY DEFERRED` hoãn kiểm tra tới commit và rollback toàn bộ. [S6] Framework thường bọc lỗi commit khác với lỗi câu lệnh ◇.

**Đo.** Tìm `deferred = 'DEFERRED'` trong `USER_CONSTRAINTS` ◇; tái hiện với `SET CONSTRAINTS ALL IMMEDIATE` trước commit để lỗi chỉ đúng constraint ◇.

**Xử lý.** Mặc định dùng `INITIALLY IMMEDIATE`, chỉ hoãn trong giao dịch cần (hoán đổi thứ tự, nạp dữ liệu có vòng tham chiếu). Nhớ giá của deferrable: index không unique [S6], nên optimizer mất một số suy luận dựa trên tính unique ◇.

### 8.6 `RELY` nói dối, truy vấn trả sai mà không lỗi

**Hiện tượng.** Sau khi nạp kho dữ liệu với `RELY NOVALIDATE` để nhanh, báo cáo lệch tổng.

**Cơ chế.** Optimizer được phép dùng constraint chưa kiểm tra cho suy luận join và rewrite MV. [S6] Nếu dữ liệu vi phạm, phép biến đổi "đúng theo lời hứa" cho kết quả sai. ◇

**Đo.** Truy vấn đối soát tìm hàng con mồ côi và khoá trùng; `user_constraints` lọc `rely = 'RELY' AND validated = 'NOT VALIDATED'` ◇.

**Xử lý.** `RELY` chỉ khi pipeline nguồn đã bảo đảm và có đối soát tự động. Muốn thêm constraint cho bảng lớn đang chạy: `ENABLE NOVALIDATE` rồi `VALIDATE` sau, giá là một lần quét.

### 8.7 Hash cluster đoán sai `HASHKEYS`

**Hiện tượng.** Lúc đầu 1 I/O mỗi lookup, vài tháng sau 3–4.

**Cơ chế.** Dữ liệu vượt ước lượng, va chạm sinh chuỗi overflow. [S4]

**Đo.** `consistent gets` trên mỗi lookup bằng autotrace ◇; so số khoá thực với `HASHKEYS` trong `USER_CLUSTERS` ◇.

**Xử lý và giới hạn.** Phải tạo lại cluster và chép dữ liệu [S4]; không có "resize" tại chỗ. Vì vậy chỉ dùng cho tập khoá ổn định; còn lại B-tree hoặc hash partition linh hoạt hơn.

---

## 9. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài. Các "kỳ vọng" dưới đây suy từ tài liệu, không phải quan sát.

```sql
-- Lab 1: sequence và rollback
CREATE SEQUENCE s_demo;
SELECT s_demo.NEXTVAL FROM dual;
ROLLBACK;
SELECT s_demo.NEXTVAL FROM dual;          -- kỳ vọng: số kế tiếp, không lặp lại

-- Lab 2: deferred constraint
CREATE TABLE acc (id NUMBER, code VARCHAR2(10),
  CONSTRAINT acc_uk UNIQUE (code) DEFERRABLE INITIALLY DEFERRED);
SELECT uniqueness FROM user_indexes WHERE index_name = 'ACC_UK';  -- kỳ vọng NONUNIQUE
INSERT INTO acc VALUES (1,'A');
INSERT INTO acc VALUES (2,'A');           -- kỳ vọng chưa lỗi
COMMIT;                                   -- kỳ vọng lỗi, cả hai hàng bị rollback

-- Lab 3: chuỗi rỗng
INSERT INTO acc VALUES (3,'');
SELECT COUNT(*) FROM acc WHERE id = 3 AND code IS NULL;           -- kỳ vọng 1
ROLLBACK;
```

---

## 10. Hiểu lầm thường gặp

> [!question]- "Sequence bảo đảm ID liên tục."
> Không. Rollback và mất cache đều tạo lỗ. [S3]

> [!question]- "`ORDER BY id` là thứ tự tạo."
> Số được cấp trước commit; RAC với `NOORDER` còn lệch hơn. ◇

> [!question]- "`DATE` chỉ có ngày."
> Có cả giờ phút giây. [S1]

> [!question]- "GTT là bảng tạo ra rồi tự xoá."
> Định nghĩa bền; chỉ dữ liệu theo session hoặc giao dịch. [S4][S5]

> [!question]- "`V$` là bảng, snapshot nhất quán."
> Là view trên cấu trúc bộ nhớ, không read-consistent. [S9]

## 11. Tự kiểm tra

> [!question]- Câu 1. Bảng con không index foreign key, xoá một hàng cha gây gì?
> Phải quét bảng con và có thể khoá cả bảng. [S6]

> [!question]- Câu 2. Muốn thêm check constraint mà chưa sửa dữ liệu cũ sai, chọn trạng thái nào?
> `ENABLE NOVALIDATE`. [S6]

> [!question]- Câu 3. Vì sao external table có 1 dòng hỏng làm cả truy vấn lỗi?
> `REJECT LIMIT` mặc định 0. [S7]

> [!question]- Câu 4. DBA muốn thấy session trên mọi node RAC, dùng view nào?
> `GV$SESSION`. [S9]

## 12. Checklist

- [ ] DDL ghi rõ `CHAR`/`BYTE`; không dựa vào chuỗi rỗng khác `NULL`.
- [ ] Không nghiệp vụ nào giả định ID liên tục hay theo thời gian.
- [ ] `CACHE` đủ lớn cho bảng insert nóng.
- [ ] GTT có chiến lược thống kê rõ ràng.
- [ ] Mọi constraint `DEFERRABLE`, `NOVALIDATE`, `RELY` đều có lý do ghi lại.
- [ ] Foreign key có index, trừ khi khoá cha không bao giờ đổi.
- [ ] Script giám sát đọc `GV$` trên RAC và không coi `V$` là snapshot.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13]] — segment và temp
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15]] — thống kê và rewrite

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Giới hạn và kích thước kiểu dữ liệu, ưu tiên chuyển kiểu | [S1](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Data-Types.html) |
| Chuỗi dài 0 được coi là NULL | [S2](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Nulls.html) |
| Mặc định và tuỳ chọn sequence, mất cache, lỗ số | [S3](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/CREATE-SEQUENCE.html) |
| Lưu NULL, virtual/invisible column, segment bảng tạm, index GTT, external driver, cluster | [S4](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/tables-and-table-clusters.html) |
| GTT và PTT, tiền tố, `ON COMMIT` | [S5](https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-tables.html) |
| Constraint: deferrable, trạng thái, `RELY`, index, assertion | [S6](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-integrity.html) |
| Identity, `DEFAULT` sequence, external table clause và `REJECT LIMIT` | [S7](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/CREATE-TABLE.html) |
| `TEMP_UNDO_ENABLED` | [S8](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/TEMP_UNDO_ENABLED.html) |
| Data dictionary, tiền tố view, dictionary cache, `V$`/`GV$`/`V_$` | [S9](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-dictionary-and-dynamic-performance-views.html) |
| Mô tả `row cache lock`, `enq: SV - contention` | [S10](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html) |
| `DBMS_STATS` không gom cho private temporary table | [S11](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_STATS.html) |
| Cột `V$ROWCACHE` | [S12](https://docs.oracle.com/en/database/oracle/oracle-database/23/refrn/V-ROWCACHE.html) |
| Thống kê bảng tạm shared và session | [S13](https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/optimizer-statistics-concepts.html) |

> Lưu ý trung thực: không lab nào được chạy. Trang tài liệu được đọc qua công cụ tóm tắt; các trang dài (S1, S4, S5, S7, S11) chỉ đọc một phần. Mọi mục ◇ là kiến thức nền chưa đối chiếu trong phiên này, gồm: so sánh PostgreSQL, chuyển kiểu ngầm làm mất index, `enq: SQ`, hành vi `ORDER` trên RAC, mã `ORA-02091`, tên cột trong các truy vấn chẩn đoán (`order_flag`, `scale_flag`, `SCOPE`, `rely`...), role trong definer's rights.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07 Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
