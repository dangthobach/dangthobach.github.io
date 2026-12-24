---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, data-pump, sqlldr, logminer, goldengate, cdc, migration, learning]
aliases: [Oracle Data Pump internals, SQL Loader direct path, LogMiner supplemental logging, Oracle GoldenGate CDC]
---

# REL-ORA-21 — Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate

> **Bài này dành cho ai?** Bạn phải đưa dữ liệu vào, ra, hoặc sao chép liên tục khỏi một database Oracle và muốn biết vì sao bản copy có thể sai dù công cụ báo "thành công".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Nền: [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] (SCN, undo), [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]] (redo), [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]] (direct path, không lặp lại ở đây).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao một file dump có thể chứa dòng hàng của một đơn hàng không tồn tại trong chính dump đó?
> 2. `expdp` bị ngắt kết nối thì job có chết không?
> 3. Direct path load nhanh hơn nhờ bỏ qua những gì, và để lại nợ gì?
> 4. Vì sao đọc redo không đủ để biết hàng nào vừa bị `UPDATE`?
> 5. Extract, trail, Replicat: mỗi thứ nhớ vị trí ở đâu?
> 6. Nối bản nạp đầu với dòng thay đổi bằng cách nào để không mất, không trùng?

> [!summary] TL;DR
> 1. Data Pump là job chạy **trong server**; client chỉ điều khiển. Dump file nằm trên máy database, qua `DIRECTORY`.
> 2. Mặc định mỗi bảng nhất quán riêng, các bảng có thể ở SCN khác nhau. Cần nhất quán toàn cục thì đặt `FLASHBACK_SCN`/`FLASHBACK_TIME`.
> 3. SQL*Loader direct path ghi thẳng block, khoá bảng, hoãn kiểm tra một số constraint và có thể để index `UNUSABLE`.
> 4. LogMiner biến redo thành SQL; cần supplemental logging bật **trước** khi redo được sinh.
> 5. GoldenGate: Extract → trail → Distribution → Replicat, mỗi chặng có checkpoint riêng.
> 6. Tính phí: Data Pump song song và XStream chỉ EE; nén/mã hoá dump cần option; GoldenGate là sản phẩm license riêng (◇).

---

## 0. Ẩn dụ: chụp ảnh kho và ghi sổ xuất nhập

Data Pump và SQL*Loader là đội khuân kho: chở cả kiện đi. LogMiner và GoldenGate là người chép sổ xuất nhập: kho đổi gì thì chép đúng điều đó. Muốn dựng một kho thứ hai giống hệt, bạn cần cả hai, và phải biết sổ bắt đầu chép từ **dòng nào** so với lúc kiện hàng được đóng.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu chính dùng cho bài: *Utilities* 26ai (một mục LogMiner dùng 19c) và Oracle GoldenGate Core 26 (một trang Integrated Extract dùng 21.3).
> **Phí và edition.** Parallel Data Pump và XStream: có từ EE, không có ở SE2. [S4] `COMPRESSION=ALL|DATA_ONLY` cần option Advanced Compression (EE); `ENCRYPTION=ALL|DATA_ONLY|METADATA_ONLY` không dùng mật khẩu cần option Advanced Security. [S2] GoldenGate được license riêng với database ◇ (trang *Licensing Guide* tôi mở chỉ có bìa).

---

## 1. Bản đồ công cụ

| Nhu cầu | Công cụ | Đơn vị di chuyển |
|---|---|---|
| Chép schema, bảng, cả database giữa hai Oracle | Data Pump | Object + hàng (hoặc data file) |
| Nạp file phẳng vào bảng | SQL*Loader, external table | Bản ghi trong file |
| Điều tra: ai sửa hàng này, câu undo là gì | LogMiner | Bản ghi redo |
| Sao chép liên tục, ít downtime, sang hệ khác | GoldenGate | Transaction đã commit |

External table được bàn ở phần schema object; ở đây chỉ cần biết Data Pump cũng dùng nó làm một đường di chuyển dữ liệu. [S1]

---

## 2. Data Pump

### 2.1 Job sống trong server

![[Database-Mastery/assets/dbm-rel-ora-21-data-pump-job.svg]]

`expdp`/`impdp` chỉ là client. Mọi đọc ghi file xảy ra trên máy chủ database, nên người dùng thường phải được cấp quyền trên một `DIRECTORY` object do DBA tạo. [S1] Đường dẫn ở máy bạn gõ lệnh không có ý nghĩa gì.

```sql
CREATE DIRECTORY dp_dir AS '/u01/dp';
GRANT READ, WRITE ON DIRECTORY dp_dir TO app_owner;
```

```bash
expdp app_owner@orcl schemas=app_owner directory=dp_dir \
      dumpfile=app_%U.dmp logfile=app_exp.log flashback_time=systimestamp
```

Trái tim của job là **master table** (control table): một bảng thường trong schema của người chạy job, mang tên job, ghi trạng thái công việc. Export ghi nó vào cuối dump file; import nạp nó ra trước để biết phải làm gì theo thứ tự nào. Job xong thì bảng bị xoá (trừ khi `KEEP_MASTER=YES`); job lỗi hoặc bị `STOP_JOB` thì bảng còn lại để restart; `KILL_JOB` xoá luôn, không restart được. [S1]

Hệ quả thực tế: mất phiên SSH không làm job dừng. Gắn lại bằng `ATTACH=<tên job>`, xem trạng thái ở `DBA_DATAPUMP_JOBS`, tiến độ dữ liệu ở `V$SESSION_LONGOPS`. [S1]

### 2.2 Năm đường đi của dữ liệu

Data Pump tự chọn cách chuyển tuỳ cấu trúc bảng. [S1]

| Đường | Cơ chế | Khi nào bị dùng / bị loại |
|---|---|---|
| Copy data file (transportable) | Chép file, Data Pump chỉ chở metadata | Nhanh nhất; khác endian phải chuyển đổi |
| Direct path | Bỏ qua tầng SQL | Bị loại bởi trigger đang bật, referential constraint, cột mã hoá, cluster, `QUERY`, `REMAP_DATA`… |
| External table | Driver `ORACLE_DATAPUMP`, chạy được parallel SQL | Bảng rất lớn, có global/domain index, hoặc direct path không dùng được |
| Conventional path | `INSERT` thường | Khi hai đường trên đều không được; chậm |
| Network link | `INSERT … SELECT` qua database link, không có dump file | Import với `NETWORK_LINK` (direct path nếu được) |

Định dạng dump của direct path và external table giống nhau, nên export bằng đường này và import bằng đường kia được. [S1]

Một chi tiết đắt tiền: nếu import vào bảng **có sẵn** kèm unique index và trigger, bạn có thể rơi xuống conventional path mà không để ý, và thời gian tăng nhiều lần. Đo bằng `METRICS=YES` và `LOGTIME=ALL`. [S3]

### 2.3 Nhất quán: cái bẫy mặc định

Theo tài liệu best practices của Oracle, mặc định Data Pump giữ **từng bảng** nhất quán, nhưng các bảng khác nhau có thể được export ở SCN khác nhau. [S3] Muốn cả bộ cùng một thời điểm phải chỉ định `FLASHBACK_SCN` hoặc `FLASHBACK_TIME` (hai tham số loại trừ nhau); `FLASHBACK_TIME` được đổi ra SCN gần nhất. [S2] Cả hai dựa trên Flashback Query [S2], tức dựng lại ảnh cũ từ undo (REL-ORA-02): export càng dài, undo càng phải giữ lâu, thiếu thì gặp `ORA-01555` ◇.

### 2.4 Song song, metadata và thống kê

`PARALLEL=n` là trần số worker và PX process, không tính control process; dùng `%U` hoặc `%L` trong tên dump file, vì một file duy nhất khiến worker ghi tuần tự. [S3] Standard Edition bị giới hạn `PARALLEL=1`. [S1][S4]

Index lớn khi import do một worker dựng một index, nên một index khổng lồ kéo dài cả job; cách lách được tài liệu gợi ý: loại index đó, sinh DDL bằng `SQLFILE`, rồi tự tạo sau với độ song song cao. [S3] Cũng nên `EXCLUDE=STATISTICS` và thu thập lại trên đích. [S3]

---

## 3. SQL*Loader

SQL*Loader đọc file dữ liệu theo mô tả trong **control file** rồi nạp vào bảng. Ví dụ tối thiểu (cú pháp ◇):

```text
LOAD DATA
INFILE 'readings.csv'
APPEND INTO TABLE sensor_readings
FIELDS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '"'
(sensor_id, read_at TIMESTAMP "YYYY-MM-DD HH24:MI:SS", value)
```

### 3.1 Conventional và direct path

| | Conventional | Direct path [S5] |
|---|---|---|
| Cách ghi | `INSERT` qua bind array | Tự định dạng data block rồi ghi thẳng vào data file |
| Chỗ trống | Lấp block còn dở | Không dùng block dở; nâng high water mark ở mỗi data save |
| Constraint | Kiểm từng hàng | `NOT NULL` kiểm khi nạp; `UNIQUE` kiểm khi nạp và sau đó nhưng hàng vi phạm **không** bị loại; check và FK bị disable rồi kiểm lại cả bảng |
| Index | Cập nhật theo từng hàng | Dựng khoá mới, sort trong temp, trộn với index cũ lúc kết thúc |
| Đồng thời | Cạnh tranh bình thường | Khoá bảng và index từ đầu đến cuối |
| Redo | Đầy đủ | Bỏ được khi `NOARCHIVELOG`, `UNRECOVERABLE` hoặc object `NOLOGGING` |

`ROWS` mang hai nghĩa: số hàng mỗi lần commit (conventional) hoặc mỗi lần data save (direct). Hàng đã data save thì thấy được và không rollback được, trong khi index vẫn chưa dùng được cho tới khi load xong. [S5]

Direct path không nạp được clustered table, bảng có VPD policy cho `INSERT`, và không lấy được default khai trong database (dùng `DEFAULTIF`). [S5]

---

## 4. LogMiner: đọc redo như đọc lịch sử

Redo mô tả thay đổi ở mức block (xem REL-ORA-03), không phải câu SQL. LogMiner cần **dictionary** để đổi số object thành tên, rồi trình bày trong view `V$LOGMNR_CONTENTS` với các cột như `OPERATION`, `SCN`, `COMMIT_SCN`, `SEG_NAME`, `SQL_REDO`, `SQL_UNDO`. [S6] Không có dictionary thì bạn chỉ thấy `OBJ#` và `HEXTORAW(...)`. [S6]

| Dictionary | Đặc điểm [S6] |
|---|---|
| Online catalog | Tiện, cần database mở; không dựng được SQL cho phiên bản cũ của bảng đã bị `ALTER`; không đi với `DDL_DICT_TRACKING` |
| Ghi vào redo | Cần `ARCHIVELOG`; nhất quán; hợp để mang redo đi phân tích nơi khác |
| Flat file | Không đảm bảo nhất quán, giữ lại để tương thích |

```sql
EXEC DBMS_LOGMNR.ADD_LOGFILE('/arch/1_1201.arc', DBMS_LOGMNR.NEW);   -- cú pháp ◇
EXEC DBMS_LOGMNR.START_LOGMNR(OPTIONS => -
  DBMS_LOGMNR.DICT_FROM_ONLINE_CATALOG + DBMS_LOGMNR.COMMITTED_DATA_ONLY);
SELECT scn, operation, sql_redo, sql_undo
  FROM v$logmnr_contents WHERE seg_name = 'ORDERS';
EXEC DBMS_LOGMNR.END_LOGMNR;
```

`COMMITTED_DATA_ONLY` chỉ trả transaction đã commit, theo thứ tự commit, nhưng phải giữ toàn bộ redo của mỗi transaction trong bộ nhớ cho tới khi gặp commit record; transaction khổng lồ có thể làm hết bộ nhớ. Mỗi lần query view là đọc lại redo. [S6] Chế độ `CONTINUOUS_MINE` đã bị desupport từ 19c, nên đừng dựng CDC tự chế dựa trên nó. [S6]

### 4.1 Supplemental logging

Để `UPDATE` một cột, redo chỉ cần đủ cho recovery: block nào, slot nào, giá trị đổi ra sao. Bản sao ở nơi khác lại cần biết **hàng nào về mặt logic** (khoá), vì `ROWID` của nó khác. Supplemental logging bảo database ghi thêm thông tin đó vào redo.

- **Minimal**: bắt buộc cho LogMiner; giúp xử lý được hàng chained và các kiểu lưu như cluster table, IOT. [S6][S7]
- **Identification key**: `ALL`, `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, bật ở mức database hoặc bảng. [S7]
- **Log group**: chọn cột cụ thể; `ALWAYS` (unconditional) ghi cả khi nhóm không đổi. [S7]

```sql
ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;
ALTER TABLE orders ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS;
SELECT supplemental_log_data_min FROM v$database;  -- YES hoặc IMPLICIT
```

Phải bật **trước** khi sinh redo cần phân tích; redo cũ không được bổ sung ngược. [S6][S7] Khi minimal logging bật, LogMiner không hỗ trợ tên bảng/cột dài quá 30 ký tự; các hàng đó hiện `UNSUPPORTED`. [S6]

---

## 5. GoldenGate

![[Database-Mastery/assets/dbm-rel-ora-21-duong-cdc.svg]]

- **Extract** bắt các transaction đã commit từ log (hoặc đọc thẳng bảng cho initial load) và ghi vào **trail**: chuỗi file, tên hai ký tự cộng số thứ tự chín chữ số. [S8]
- **Distribution path** chuyển trail sang đích; **Replicat** đọc trail, dựng lại DML/DDL và áp. [S8]
- Extract, path và Replicat lưu vị trí trong checkpoint file; Replicat còn có thể giữ **checkpoint table** trong database đích, được coi là nguồn sự thật về transaction đã áp. [S8]
- Integrated Extract lấy thay đổi dưới dạng logical change record từ **logmining server** của database; RMAN tự giữ lại archived log mà Extract còn cần. [S9]

| Kiểu Replicat [S10] | Ý chính |
|---|---|
| Classic | Một luồng, SQL thường |
| Coordinated | Một coordinator, nhiều thread, một file tham số |
| Integrated | Dùng apply process trong database, apply server song song, giữ nguyên tử từng transaction |
| Parallel | Song song có tính phụ thuộc giữa transaction; cần trail đủ metadata |

Chuẩn bị phía Oracle: `ARCHIVELOG`, `ENABLE_GOLDENGATE_REPLICATION=TRUE`, và tài liệu khuyến nghị `UNDO_RETENTION=86400` cho việc đọc lại giá trị hàng. [S11] Supplemental logging cho bảng được sao chép cũng cần thiết ◇.

---

## 6. Những vấn đề hóc búa

### 6.1 Dump "mồ côi": các bảng lệch thời điểm

**Hiện tượng.** Import xong, `ENABLE CONSTRAINT` báo `order_items` trỏ tới đơn không tồn tại.

**Cơ chế.** `orders` được đọc ở SCN nhỏ hơn `order_items`; đơn tạo ở giữa chỉ xuất hiện ở bảng con. [S3]

**Đo.** Đếm mồ côi sau import; tìm `flashback` trong log export.

**Xử lý.** `FLASHBACK_TIME=SYSTIMESTAMP` hoặc lấy `current_scn` rồi truyền `FLASHBACK_SCN`. [S2][S3] Giới hạn: phụ thuộc undo (◇); với bảng rất lớn, cân nhắc transportable hoặc dựng bản sao rồi export từ đó.

### 6.2 Import chạy gấp nhiều lần dự kiến

**Hiện tượng.** Dữ liệu vào nhanh, rồi job "đứng" hàng giờ.

**Cơ chế.** Phần còn lại là dựng index (mỗi index một worker), kiểm constraint, thống kê; hoặc đường dữ liệu đã tụt xuống conventional vì trigger/constraint trên bảng có sẵn. [S1][S3]

**Đo.** `LOGTIME=ALL`, `METRICS=YES`, `V$SESSION_LONGOPS`. [S1][S3]

**Xử lý.** Disable trigger và FK trước khi nạp vào bảng có sẵn, tạo index lớn riêng, loại thống kê. Đổi lại bạn phải tự bảo đảm bật lại và validate.

### 6.3 Direct path "thành công" nhưng ứng dụng lỗi

**Hiện tượng.** Sau khi nạp, câu truy vấn hoặc `INSERT` báo index unusable; hoặc bảng có khoá trùng.

**Cơ chế.** Index bị để `UNUSABLE` khi: hết chỗ, dữ liệu không đúng thứ tự đã khai `SORTED INDEXES`, tiến trình chết khi dựng, khoá trùng ở unique index, hoặc load hỏng sau một data save. `UNIQUE` không loại hàng vi phạm. [S5]

**Đo.**
```sql
SELECT index_name, status FROM user_indexes WHERE table_name = 'SENSOR_READINGS';
SELECT constraint_name, status, validated FROM user_constraints WHERE table_name = 'SENSOR_READINGS';
```

**Xử lý.** Nạp vào staging table không index, kiểm tra rồi `INSERT /*+ APPEND */` hoặc exchange partition ([[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]]). Cần temp tạm thời xấp xỉ 1,3 lần dung lượng khoá (xấu nhất 2). [S5]

### 6.4 Nạp không redo, CDC và standby không thấy

**Hiện tượng.** Bảng nguồn đủ hàng, bản sao thiếu cả lô nạp đêm.

**Cơ chế.** `UNRECOVERABLE`/`NOLOGGING` bỏ redo của dữ liệu [S5]; công cụ đọc redo không có gì để đọc, standby và media recovery nhận block không dùng được ◇.

**Xử lý.** Ở database đang được sao chép hoặc có standby, bật `FORCE LOGGING` ◇ và chấp nhận chi phí redo. Nhiều người nhầm rằng `APPEND` luôn không sinh redo: không, direct path trong `ARCHIVELOG` vẫn ghi redo trừ khi bạn yêu cầu bỏ. [S5]

### 6.5 `UPDATE` không xác định được hàng ở đích

**Hiện tượng.** Replicat báo không tìm thấy hàng, hoặc `UPDATE` chạm nhiều hàng.

**Cơ chế.** Redo thiếu khoá logic vì supplemental logging chưa bật khi thay đổi xảy ra, hoặc bảng không có khoá nên phải ghi mọi cột ◇.

**Đo.** `V$DATABASE.SUPPLEMENTAL_LOG_DATA_*`, `DBA_LOG_GROUPS` ◇; liệt kê bảng không có PK/UK trước khi dựng CDC.

**Xử lý.** Đặt primary key; nếu không được, `(ALL) COLUMNS` cho bảng đó và đo lượng redo tăng thêm. Redo đã sinh trước đó không cứu được: phải nạp lại bảng.

### 6.6 Transaction dài kéo cả đường CDC

**Hiện tượng.** Độ trễ tăng vọt, bộ nhớ capture phình, archived log không xoá được, sau đó một "cục" thay đổi đổ xuống đích.

**Cơ chế.** Chỉ transaction đã commit mới được phát đi theo thứ tự commit; trước đó phải giữ redo của nó. [S6][S8] Extract còn cần log từ điểm bắt đầu transaction đang mở để khôi phục ◇, nên RMAN giữ lại. [S9]

**Đo.** `V$TRANSACTION.START_TIME` để tìm transaction cũ ◇; lag của Extract/Replicat ◇.

**Xử lý.** Chia job batch thành transaction có kích thước giới hạn (xem cái giá ở REL-ORA-11), cảnh báo transaction mở quá N phút.

### 6.7 Nối initial load với dòng thay đổi

**Hiện tượng.** Sau cutover, vài hàng thiếu hoặc bị áp hai lần.

**Cơ chế.** Ba mốc phải khớp: SCN của bản nạp, vị trí Extract bắt đầu, và commit mà Replicat bắt đầu áp.

**Xử lý (trình tự ◇).**
1. Bật supplemental logging, tạo và **khởi động Extract trước**, để không có khe hở.
2. Đảm bảo không còn transaction mở bắt đầu trước điểm đó, rồi lấy `SCN = S`.
3. Export với `FLASHBACK_SCN=S`, import vào đích.
4. Khởi động Replicat chỉ áp transaction commit **sau** S.
5. Đối soát theo khoảng khoá trước khi chuyển tải.

Đảo bước 1 và 3 là mất dữ liệu. Áp trùng thay vì lọc theo S cần logic xử lý collision, chỉ nên là giải pháp tạm ◇.

---

## 7. Lab tự chạy

> [!warning] CHƯA chạy
> Môi trường viết bài không có Oracle. Kết quả nêu dưới đây là kỳ vọng theo tài liệu.

**Lab 1 — Mồ côi.** Tạo `orders`/`order_items`; một session chèn cặp đơn–dòng liên tục; export không flashback, rồi có flashback; import vào schema khác (`REMAP_SCHEMA`) và đếm mồ côi. Kỳ vọng: lần đầu có thể lệch (tuỳ thời điểm), lần sau luôn khớp.

**Lab 2 — Restart.** Chạy export lớn, `Ctrl+C` vào chế độ tương tác, `STOP_JOB`, sau đó `expdp ... attach=<job>` và `START_JOB`. Kỳ vọng: job chạy tiếp, master table còn trong schema.

**Lab 3 — Unusable index.** Nạp direct path một file có khoá trùng vào bảng có unique index. Kỳ vọng: hàng vẫn vào, index `UNUSABLE`.

**Lab 4 — Supplemental logging.** `UPDATE` một cột rồi mine trước và sau khi bật `(PRIMARY KEY) COLUMNS`; so `SQL_REDO`. Kỳ vọng: sau khi bật, thông tin khoá xuất hiện trong dữ liệu khai thác được.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Export là một bản backup."
> Không. Nó là bản copy logic ở một hay nhiều SCN, không roll forward được. Backup và PITR ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]].

> [!question]- "Ngắt terminal là dừng job Data Pump."
> Job chạy trong server; dùng `STOP_JOB`/`KILL_JOB`. [S1]

> [!question]- "LogMiner cho tôi đúng câu SQL ứng dụng đã chạy."
> Nó dựng SQL tương đương từ redo, thường theo từng hàng; câu `UPDATE` một triệu hàng không còn là một câu ◇.

> [!question]- "CDC đọc redo thì không ảnh hưởng nguồn."
> Có: supplemental logging làm redo nhiều hơn, log phải giữ lâu hơn, capture ăn bộ nhớ và CPU ◇.

## 9. Tự kiểm tra

> [!question]- Câu 1. `FLASHBACK_SCN` và `FLASHBACK_TIME` cùng dùng được không?
> Không, loại trừ nhau. [S2]

> [!question]- Câu 2. Vì sao SE2 export chậm hơn hẳn EE trên cùng phần cứng?
> `PARALLEL` bị giới hạn bằng 1. [S1][S4]

> [!question]- Câu 3. Sau direct path, constraint nào có thể cho dữ liệu sai lọt vào bảng?
> `UNIQUE`: hàng vi phạm không bị loại, hậu quả là index unusable. [S5]

> [!question]- Câu 4. Checkpoint nào là nguồn sự thật về transaction Replicat đã áp?
> Checkpoint table trong database đích. [S8]

## 10. Checklist

- [ ] Export có `FLASHBACK_*` và undo đủ cho thời lượng dự kiến.
- [ ] Đã biết edition cho phép `PARALLEL`, option cho phép nén/mã hoá.
- [ ] Sau nạp: kiểm index status, constraint validated, số hàng, checksum theo khoảng.
- [ ] Mọi bảng cần CDC có PK/UK; supplemental logging bật trước khi Extract chạy.
- [ ] Không có nạp `NOLOGGING` trên bảng được sao chép.
- [ ] Runbook cutover ghi rõ SCN nối.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Đường di chuyển dữ liệu, master table, restart, directory, `PARALLEL` ở SE | S1 |
| `FLASHBACK_SCN/TIME`, `COMPRESSION`, `ENCRYPTION` | S2 |
| Nhất quán mặc định theo bảng, parallel, index khi import, thống kê, `LOGTIME` | S3 |
| Edition cho Parallel Data Pump, XStream | S4 |
| Conventional và direct path, unusable index | S5 |
| LogMiner: dictionary, view, `COMMITTED_DATA_ONLY`, giới hạn | S6 |
| Các mức supplemental logging, log group | S7 |
| Thành phần GoldenGate, trail, checkpoint | S8 |
| Integrated Extract | S9 |
| Các kiểu Replicat | S10 |
| Thiết lập database cho GoldenGate | S11 |

- **S1** https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/oracle-data-pump-overview.html
- **S2** https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/parameters-available-command-line-mode-export-oracle-data-pump.html
- **S3** https://oracle.com/a/ocom/docs/oracle-data-pump-best-practices.pdf (tài liệu best practices của Oracle, không phải reference manual)
- **S4** https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html
- **S5** https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/oracle-sql-loader-conventional-and-direct-loads.html
- **S6** https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/oracle-logminer-utility.html
- **S7** https://docs.oracle.com/en/database/oracle/oracle-database/19/sutil/oracle-logminer-utility.html
- **S8** https://docs.oracle.com/en/database/goldengate/core/26/coredoc/overview-components-data-replication-oracle-goldengate.html
- **S9** https://docs.oracle.com/en/middleware/goldengate/core/21.3/ggcab/integrated-extract.html
- **S10** https://docs.oracle.com/en/database/goldengate/core/26/coredoc/replicat-types-replicat.html
- **S11** https://docs.oracle.com/en/database/goldengate/core/26/coredoc/prepare-database-connection-system-and-parameter-settings-oracle.html

> Lưu ý trung thực: không lab nào được chạy. Các trang S1, S2, S5, S6, S7 chỉ đọc được một phần (trang dài bị cắt). Chỗ đánh dấu ◇ là kiến thức nền chưa đối chiếu, gồm: license GoldenGate, cú pháp control file và `ADD_LOGFILE`, `ORA-01555` khi export, hành vi `NOLOGGING` với standby/CDC và `FORCE LOGGING`, supplemental logging cho GoldenGate, xử lý bảng không khoá, các view đo lag/transaction, trình tự cutover, xử lý collision.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04 Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
