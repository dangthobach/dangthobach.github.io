---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, parallel-execution, direct-path, append, nologging, batch, dbms-parallel-execute, learning]
aliases: [Oracle parallel query, Oracle parallel DML, direct path insert, APPEND hint, DBMS_PARALLEL_EXECUTE, Oracle bulk processing]
---

# REL-ORA-16 — Parallel execution, direct path và xử lý lô lớn

> **Bài này dành cho ai?** Bạn phải nạp hoặc sửa hàng trăm triệu hàng trong một cửa sổ giới hạn và cần biết parallel, direct path, chia lô đổi cái gì lấy cái gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Bulk trong PL/SQL ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]]; exchange partition ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. DOP 4 dùng mấy process, và chúng trao dữ liệu thế nào?
> 2. Direct-path insert bỏ qua những gì, và không bỏ qua những gì?
> 3. `NOLOGGING` có hiệu lực khi nào, và giá là gì?
> 4. Vì sao hint `APPEND` đôi khi im lặng không tác dụng?
> 5. Một câu parallel khác chạy `DBMS_PARALLEL_EXECUTE` ở điểm nào?
> 6. Chạy lại job hỏng giữa chừng thế nào cho an toàn?

> [!summary] TL;DR
> 1. Query coordinator chia việc cho các PX server; kế hoạch có sort/join dùng hai tập server (2 × DOP).
> 2. Parallel đổi tài nguyên lấy thời gian; không giảm tổng công việc.
> 3. Direct path ghi phía trên HWM, bỏ buffer cache và undo dữ liệu; phải commit mới đọc lại được.
> 4. Bảng có trigger hoặc FK thì `APPEND` âm thầm thành conventional.
> 5. `DBMS_PARALLEL_EXECUTE` chia chunk và commit từng chunk: khởi động lại được, nhưng **không nguyên tử**.
> 6. Parallel query/DML chỉ có ở Enterprise Edition.

---

## 0. Ẩn dụ: chuyển kho

Parallel là thuê thêm người khuân: nhanh hơn nếu cửa kho đủ rộng. Direct path là xếp thẳng thùng mới vào khoảng đất trống sau kho thay vì tìm chỗ hở trên kệ. `NOLOGGING` là không ghi sổ từng thùng: nhanh, nhưng cháy thì không dựng lại được.

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-24)
> Theo bảng giấy phép 19c, **parallel query/DML** và **parallel statement queuing** không có ở Standard Edition 2. [X5] Tài liệu dùng cho bài là 19c.

---

## 1. Kiến trúc parallel execution

Session phát lệnh trở thành **query coordinator (QC)**: xin PX server từ pool, làm phần không song song được và trả kết quả. Kế hoạch là chuỗi data flow operation; server **producer** đổ dữ liệu cho server **consumer**, mỗi tập gọi là server set; số server mỗi set là **DOP**; coordinator có tối đa hai set hoạt động cùng lúc. [X1]

![[Database-Mastery/assets/dbm-rel-ora-16-producer-consumer.svg]]

**Granule** là đơn vị chia việc [X1]:

- **Block range granule** (mặc định cho phần lớn thao tác, kể cả bảng partition), số lượng tính lúc chạy; plan hiện `PX BLOCK ITERATOR`.
- **Partition granule**: mỗi server nhận trọn partition; DOP tối đa bằng số partition, tài liệu khuyên số partition khoảng 3 lần DOP; plan hiện `PX PARTITION RANGE`.

**Phân phối** giữa producer và consumer (cột `PQ Distrib`): hash, broadcast, range, hybrid hash (chọn broadcast hay hash lúc chạy theo số hàng phía trái). [X1]

```sql
SELECT /*+ PARALLEL(4) */ c.region, SUM(s.amount)
FROM   sales s JOIN customers c ON c.id = s.customer_id
GROUP  BY c.region;
```

Plan note báo DOP; một câu có nhiều parallelizer có thể dùng hơn 2 × DOP server. [X1] Khi pool cạn, coordinator chạy **serial** (downgrade). [X1] `PARALLEL_DEGREE_POLICY`, statement queuing và Resource Manager điều khiển việc xếp hàng thay vì tụt DOP ◇ ([[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12]]).

---

## 2. Direct-path insert

![[Database-Mastery/assets/dbm-rel-ora-16-direct-path.svg]]

Direct path nối dữ liệu **sau** dữ liệu hiện có, ghi thẳng data file, bỏ qua buffer cache và không dùng lại chỗ trống; mặc định khi insert vào bảng khai báo parallel. Gọi bằng hint `APPEND` (cho `INSERT … SELECT`) hoặc `APPEND_VALUES` (cho bind mảng). [X2]

| | Conventional | Direct path [X2] |
|---|---|---|
| Undo dữ liệu | Đầy đủ | Không (vẫn có undo/redo cho metadata) |
| Redo dữ liệu | Đầy đủ | Tuỳ chế độ, bảng dưới |

| Chế độ database | Bảng `LOGGING` | Bảng `NOLOGGING` |
|---|---|---|
| Không `ARCHIVELOG`, hoặc `FORCE LOGGING` mà không archive | Không redo dữ liệu | Không redo dữ liệu |
| `ARCHIVELOG` | Có redo | Không |
| `ARCHIVELOG` + `FORCE LOGGING` | Có redo | **Có redo** |

(Hàng đầu theo cách tài liệu nhóm: database không ở `ARCHIVELOG` hoặc `FORCE LOGGING` thì không sinh redo dữ liệu. [X2]) Môi trường có Data Guard thường bật `FORCE LOGGING`, nên `NOLOGGING` không còn tác dụng ◇.

**Rơi về conventional mà không báo lỗi** khi bảng đích: nằm trong cluster, có cột object type, là IOT có mapping table, được materialized view tham chiếu, **có trigger hoặc ràng buộc toàn vẹn tham chiếu**, được replicate, hoặc transaction là phân tán. [X2]

**Sau direct insert**, truy vấn hay sửa lại dữ liệu trong cùng transaction lỗi `ORA-12838` cho tới khi `COMMIT`. [X2]

---

## 3. Parallel DML và chia lô

**Parallel DML** phải được bật cho session (`ALTER SESSION ENABLE PARALLEL DML`) rồi mới có tác dụng [X6]; không bật thì DML chạy serial [X6] (phần đọc vẫn có thể song song ◇). Không dùng được `RETURNING` với parallel DML. [X2] Cả câu lệnh là **một** transaction: nguyên tử, nhưng lỗi ở phút cuối thì rollback hết ◇.

**`DBMS_PARALLEL_EXECUTE`** đi hướng ngược: tạo task, chia bảng thành chunk (theo rowid, cột `NUMBER`, hoặc SQL tự viết), chạy cùng một câu với `:start_id`, `:end_id` trên nhiều job, **commit sau mỗi chunk**. [X4] Cần quyền `CREATE JOB`. [X4]

```sql
BEGIN
  DBMS_PARALLEL_EXECUTE.CREATE_TASK('t1');
  DBMS_PARALLEL_EXECUTE.CREATE_CHUNKS_BY_ROWID('t1', USER, 'ORDERS', TRUE, 10000);
  DBMS_PARALLEL_EXECUTE.RUN_TASK('t1',
    'UPDATE orders SET total_vnd = total * 25000
      WHERE rowid BETWEEN :start_id AND :end_id AND total_vnd IS NULL',
    DBMS_SQL.NATIVE, parallel_level => 8);
END;
/
SELECT status, COUNT(*) FROM user_parallel_execute_chunks WHERE task_name='t1' GROUP BY status;
```

`RESUME_TASK` chạy lại chunk lỗi (`FINISHED_WITH_ERROR`) hoặc tiếp tục task `CRASHED`; câu lệnh có thể bị chạy lại nên **phải idempotent** [X4] (ví dụ trên dùng `total_vnd IS NULL`).

**Lỗi từng hàng:** `LOG ERRORS INTO err_tab REJECT LIMIT n` (bảng tạo bằng `DBMS_ERRLOG`); reject limit mặc định 0. Với direct path, vi phạm unique **không** được ghi vào log mà làm cả câu thất bại; `LOB`, `LONG`, object type không theo dõi được. [X2]

| Cách | Nguyên tử | Khởi động lại | Redo/undo | Khi nào |
|---|---|---|---|---|
| Một câu SQL | Có | Chạy lại từ đầu | Đầy đủ | Mặc định; đủ cửa sổ và undo |
| Parallel DML / direct CTAS | Có | Từ đầu | Direct insert ít undo | EE, rảnh tài nguyên |
| `DBMS_PARALLEL_EXECUTE` | Không (theo chunk) | Theo chunk | Đầy đủ, rải đều | Job dài, hệ thống đang phục vụ |
| CTAS rồi đổi tên / exchange | Đổi ở bước cuối | Từ đầu | Ít nhất nếu `NOLOGGING` | Sửa phần lớn bảng |

---

## 4. Những vấn đề hóc búa

### 4.1 Parallel làm mọi thứ chậm hơn

**Hiện tượng.** Ban ngày vài người thêm hint `PARALLEL(16)`; OLTP chậm, còn chính báo cáo lúc nhanh lúc rất chậm.

**Cơ chế.** Mỗi câu chiếm tới 2 × DOP server [X1], mỗi server có work area riêng ◇; hết pool thì câu sau tụt serial [X1] mà vẫn giữ plan chọn cho parallel ◇. Scan song song thường đọc trực tiếp vào PGA, đẩy tải xuống đĩa ◇.

**Đo.** `V$PQ_SYSSTAT`, `V$PX_PROCESS`; cột requested DOP so actual DOP trong SQL Monitor (Tuning Pack); wait `PX Deq` ◇.

**Xử lý.** Không để hint rải rác; đặt trần theo resource plan; parallel cho batch trong cửa sổ riêng.

### 4.2 Lệch phân phối: một server làm hết việc

**Hiện tượng.** DOP 8 nhưng thời gian gần bằng serial; bảy server xong sớm.

**Cơ chế.** Phân phối hash theo khoá join gửi mọi hàng cùng khoá về một server [X1]; một khoá chiếm 40% thì server đó thành nút cổ chai.

**Đo.** `V$PQ_TQSTAT` (trong cùng session, ngay sau câu lệnh) cho số hàng mỗi server nhận ◇.

**Xử lý.** Broadcast phía nhỏ; hybrid hash; histogram để optimizer thấy lệch ([[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15]]); tách xử lý khoá nóng.

### 4.3 `APPEND` không có tác dụng

**Cơ chế.** Một trigger hoặc FK đủ để database chuyển sang conventional **không thông báo**. [X2]

**Đo.** Plan hiện `LOAD AS SELECT` là direct, `LOAD TABLE CONVENTIONAL` là không ◇; thử `SELECT` ngay sau insert: có `ORA-12838` nghĩa là đã direct [X2].

**Xử lý.** Nạp vào staging sạch rồi exchange; hoặc disable/enable constraint có kiểm soát (biết rằng enable validate là một lần quét) ◇.

### 4.4 Direct path và đồng thời, chỗ trống

**Cơ chế.** Ghi trên HWM và không dùng lại chỗ trống [X2]: vòng lặp `DELETE` rồi `INSERT /*+ APPEND */` làm segment nở mãi ([[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13]]). Direct path giữ khoá bảng mode exclusive tới khi commit, chặn DML khác ◇. `APPEND_VALUES` cho từng hàng đơn lẻ là thảm hoạ: mỗi lần tốn block mới ◇.

**Xử lý.** Chỉ dùng cho lô lớn, vào partition hoặc bảng không có ghi đồng thời.

### 4.5 `NOLOGGING` và ngày phải khôi phục

**Cơ chế.** Không có redo dữ liệu thì media recovery và standby không dựng lại được các block đó; đọc chúng báo lỗi do block được nạp kiểu `NOLOGGING` (`ORA-26040`) [X7].

**Đo.** `V$DATAFILE.UNRECOVERABLE_TIME`, `V$NONLOGGED_BLOCK` ◇.

**Xử lý.** Backup ngay sau nạp ([[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]]); chỉ dùng cho dữ liệu nạp lại được; hỏi người vận hành DR trước.

### 4.6 Job chia lô nửa vời

**Hiện tượng.** Job chết ở 60%; báo cáo đọc bảng thấy trộn cũ và mới.

**Cơ chế.** Commit theo chunk nghĩa là không nguyên tử [X4]; chunk theo rowid cố định lúc chia, hàng chèn sau có thể nằm ngoài mọi chunk ◇; job song song cập nhật cùng block có thể tranh ITL hay deadlock trên index bitmap ◇.

**Xử lý.** Idempotent; cột phiên bản hoặc cờ để người đọc phân biệt; quét vét hàng sót sau khi task xong; theo dõi view chunk và `RESUME_TASK` [X4]. Cần nguyên tử đối với người đọc thì xây bảng/partition mới rồi exchange.

---

## 5. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng. Phần parallel cần Enterprise Edition.

```sql
CREATE TABLE src AS SELECT level id, RPAD('x',200,'x') pad FROM dual CONNECT BY level <= 500000;
CREATE TABLE dst AS SELECT * FROM src WHERE 1=0;
SELECT value FROM v$mystat JOIN v$statname USING (statistic#) WHERE name IN ('redo size','undo change vector size');

INSERT INTO dst SELECT * FROM src; COMMIT;                 -- đo lại redo, undo
TRUNCATE TABLE dst;
INSERT /*+ APPEND */ INTO dst SELECT * FROM src;
SELECT COUNT(*) FROM dst;                                  -- kỳ vọng ORA-12838
COMMIT;

CREATE OR REPLACE TRIGGER dst_t BEFORE INSERT ON dst FOR EACH ROW BEGIN NULL; END;
/
INSERT /*+ APPEND */ INTO dst SELECT * FROM src;
SELECT COUNT(*) FROM dst;                                  -- kỳ vọng chạy được: đã rơi về conventional
ROLLBACK;
```

Kỳ vọng: direct path có undo nhỏ hơn nhiều; redo chỉ nhỏ khi điều kiện logging cho phép.

---

## 6. Hiểu lầm thường gặp

> [!question]- "`APPEND` nghĩa là không sinh redo."
> Chỉ khi chế độ database và thuộc tính bảng cho phép. [X2]

> [!question]- "DOP càng cao càng nhanh."
> Giới hạn bởi đĩa, CPU, pool và độ lệch khoá.

> [!question]- "`NOLOGGING` tắt redo cho mọi DML trên bảng."
> Không: conventional DML luôn sinh đủ redo và undo. [X2]

> [!question]- "`DBMS_PARALLEL_EXECUTE` là parallel DML."
> Một bên là nhiều transaction qua job, một bên là một transaction qua PX. [X4][X1]

## 7. Tự kiểm tra

> [!question]- Câu 1. DOP 8, plan có scan rồi sort. Bao nhiêu PX server?
> 16. [X1]

> [!question]- Câu 2. Bảng có FK, `INSERT /*+ APPEND */`. Điều gì xảy ra?
> Chạy conventional, không báo. [X2]

> [!question]- Câu 3. Direct-path insert gặp trùng unique, có `LOG ERRORS`. Hàng lỗi vào bảng lỗi?
> Không, cả câu thất bại và rollback. [X2]

> [!question]- Câu 4. Vì sao bảng partition cho DOP tốt hơn khi dùng partition granule cần nhiều partition hơn DOP?
> Mỗi server nhận trọn partition; ít hoặc lệch thì có server ngồi chơi. [X1]

## 8. Checklist

- [ ] Thử viết thành một câu SQL trước khi nghĩ tới song song.
- [ ] Biết edition cho phép gì.
- [ ] Xác nhận plan thật sự direct và thật sự parallel.
- [ ] `NOLOGGING` đã được người phụ trách backup/DR đồng ý.
- [ ] Job idempotent, có cách chạy tiếp và kiểm đếm sau cùng.
- [ ] Thu thống kê sau nạp.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| QC, server set, DOP, granule, phân phối, downgrade | X1 |
| Direct path, redo/undo, fallback, `ORA-12838`, `RETURNING`, error logging | X2 |
| `DBMS_PARALLEL_EXECUTE` | X4 |
| Parallel chỉ EE | X5 |
| Bật parallel DML cho session | X6 |
| `ORA-26040` | X7 |

- **X1** https://docs.oracle.com/en/database/oracle/oracle-database/19/vldbg/parallel-exec-intro.html
- **X2** https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/INSERT.html
- **X4** https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_PARALLEL_EXECUTE.html
- **X5** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html
- **X6** https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/ALTER-SESSION.html
- **X7** https://docs.oracle.com/en/error-help/db/ora-26040/

> Lưu ý trung thực: không lab nào được chạy. Bảng redo theo chế độ database là diễn giải lại ba gạch đầu dòng của X2; tổ hợp "không `ARCHIVELOG` nhưng `FORCE LOGGING`" nên được kiểm lại trên tài liệu gốc trước khi dựa vào. ◇ gồm: phần đọc song song khi chưa bật parallel DML, queuing và policy, khoá bảng khi direct path, các view liên quan nologging, các view đo parallel, direct read, rủi ro chunk sót.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
