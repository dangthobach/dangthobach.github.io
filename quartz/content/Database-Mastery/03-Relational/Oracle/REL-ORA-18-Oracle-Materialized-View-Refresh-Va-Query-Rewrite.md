---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, materialized-view, mview-log, fast-refresh, query-rewrite, data-warehouse, learning]
aliases: [Oracle materialized view, Oracle MV refresh, Oracle query rewrite, materialized view log]
---

# REL-ORA-18 — Materialized view, refresh và query rewrite

> **Bài này dành cho ai?** Bạn đã dùng materialized view của PostgreSQL (chỉ refresh toàn bộ ◇) và muốn hiểu Oracle cập nhật tăng dần ra sao, vì sao optimizer tự đổi câu SQL sang MV, và vì sao đôi khi nó im lặng không đổi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Query transformation nói chung ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15]]; partition ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `ON COMMIT`, `ON DEMAND`, `ON STATEMENT` khác nhau ở đâu?
> 2. `COMPLETE`, `FAST`, `FORCE`, PCT lấy thay đổi từ đâu?
> 3. MV log phải chứa gì thì fast refresh mới chạy?
> 4. `atomic_refresh` và `out_of_place` đổi trải nghiệm người đọc ra sao?
> 5. Một câu SQL phải qua những điều kiện nào mới được rewrite?
> 6. Khi nào rewrite trả kết quả cũ hoặc sai mà không báo lỗi?

> [!summary] TL;DR
> 1. MV là kết quả truy vấn được lưu thành segment; mặc định `FORCE`, `ON DEMAND`, `BUILD IMMEDIATE`. [S1][S4]
> 2. Fast refresh cần dấu vết thay đổi: MV log, direct loader log hoặc theo dõi partition. [S2]
> 3. `atomic_refresh` mặc định `TRUE`; đặt `FALSE` cho phép truncate, nhanh hơn nhưng người đọc có thể thấy rỗng. [S2][S5][S6]
> 4. Query rewrite dựa trên cost và trên mức tin cậy `QUERY_REWRITE_INTEGRITY`, mặc định `ENFORCED`. [S3]
> 5. Real-time MV ghép dữ liệu MV cũ với delta trong log lúc truy vấn. [S4]
> 6. MV log là cái giá ghi trả cho mọi DML trên bảng gốc, và có thể phình. ◇ [S6]

---

## 0. Ẩn dụ: bảng tổng kết treo tường

Quản lý kho treo một bảng tổng kết thay vì đếm lại mỗi lần được hỏi. Có ba cách giữ bảng đúng: đếm lại từ đầu; ghi sổ mọi phiếu nhập xuất rồi cộng trừ; hoặc chỉ đếm lại kệ nào vừa bị đụng. Query rewrite là người lễ tân tự biết câu hỏi nào trả lời được bằng bảng treo tường, và chỉ làm thế khi tin bảng đủ đúng.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Nguồn chính là tài liệu 26ai; một số chi tiết refresh lấy từ Data Warehousing Guide 21c [S2]. Tài liệu 26ai cho biết on-commit MV nay có thể refresh đồng thời (`ENABLE CONCURRENT REFRESH`, mặc định tắt). [S5]

---

## 1. Định nghĩa và vòng đời

```sql
CREATE MATERIALIZED VIEW LOG ON sales
  WITH SEQUENCE, ROWID (prod_id, amount) INCLUDING NEW VALUES;

CREATE MATERIALIZED VIEW sales_by_prod
  BUILD IMMEDIATE
  REFRESH FAST ON DEMAND
  ENABLE QUERY REWRITE
AS SELECT prod_id,
          COUNT(*)      AS cnt,
          COUNT(amount) AS cnt_amt,
          SUM(amount)   AS sum_amt
   FROM sales GROUP BY prod_id;
```

| Mệnh đề | Lựa chọn | Ghi chú |
|---|---|---|
| Build | `IMMEDIATE` (mặc định), `DEFERRED` | Deferred tạo MV rỗng, chưa dùng cho rewrite tới khi complete refresh [S1][S4] |
| Method | `COMPLETE`, `FAST`, `FORCE` (mặc định), `NEVER` | [S1] |
| Mode | `ON DEMAND` (mặc định), `ON COMMIT`, `ON STATEMENT` | [S1][S4] |
| Khoá theo dõi | `WITH PRIMARY KEY` (mặc định), `WITH ROWID` | [S4] |
| `ON PREBUILT TABLE` | Đăng ký bảng có sẵn làm MV | Tên trùng, cùng schema [S4] |

`ON COMMIT` refresh khi giao dịch sửa bảng gốc commit; phải fast refreshable, làm commit chậm, không hỗ trợ bảng gốc ở xa. `ON STATEMENT` refresh ngay theo DML, không cần MV log nhưng vẫn phải fast refreshable. `ON DEMAND` chỉ đổi khi bạn gọi `DBMS_MVIEW`. [S1] Bỏ cả `START WITH` và `NEXT` thì không có lịch tự động. [S4]

`WITH ROWID` chỉ cho MV trên một bảng, không aggregate, không join; sau khi tổ chức lại bảng gốc phải complete refresh một lần. [S4]

---

## 2. Refresh: lấy thay đổi từ đâu

![[Database-Mastery/assets/dbm-rel-ora-18-duong-refresh.svg]]

### 2.1 MV log

Fast refresh sau DML thường cần MV log trên từng bảng gốc. Với MV tổng hợp, log phải có `ROWID`, mọi cột MV tham chiếu, `INCLUDING NEW VALUES`, và thêm `SEQUENCE` nếu bảng có lẫn insert, delete, update. [S1] MV chỉ gồm join nên có index trên các cột rowid. [S1]

### 2.2 Vì sao cần `COUNT` đi kèm

Để áp delta, database phải biết nhóm còn hàng hay không và tổng có còn là `NULL` hay không:

- `COUNT(*)` bắt buộc; `AVG(x)` cần `COUNT(x)`; `SUM(x)` cần `COUNT(x)`; `VARIANCE`/`STDDEV` cần `COUNT(x)` và `SUM(x)`; mọi cột `GROUP BY` phải nằm trong `SELECT`.
- MV có `MIN`/`MAX`, hoặc `SUM` không kèm `COUNT`, hoặc thiếu `COUNT(*)` thì chỉ fast refresh được khi bảng gốc **chỉ insert**. [S1]

Lý do trực giác: xoá hàng đang giữ `MAX` thì không thể suy ra `MAX` mới chỉ từ delta ◇.

### 2.3 Direct load và PCT

Nạp direct path hay DML thường đều cần MV log theo hướng dẫn 21c; nên refresh sau mỗi bước nạp và tránh trộn delete với direct load. Với `ON COMMIT`, đừng trộn `INSERT` direct path và DML bảng khác trong cùng giao dịch. [S2]

**Partition Change Tracking (PCT)** dùng quan hệ giữa partition bảng gốc và hàng MV: chỉ tính lại phần liên quan. Sau thao tác bảo trì partition (drop, truncate, exchange), PCT là cách tăng dần duy nhất. `FORCE` (`?`) thử log-based, rồi PCT, rồi complete. [S2]

### 2.4 Gọi refresh

```sql
BEGIN
  DBMS_MVIEW.REFRESH('SALES_BY_PROD', method => 'F', atomic_refresh => TRUE);
END;
/
```

Mã method: `F` fast, `P` fast PCT, `?` force, `C` complete. [S2] Mặc định `atomic_refresh => TRUE`, `out_of_place => FALSE`. [S6]

| Chế độ | Cách làm | Người đọc | Tài nguyên |
|---|---|---|---|
| `atomic_refresh=TRUE` | Một giao dịch cho mọi MV trong lời gọi [S2] | Thấy dữ liệu cũ tới khi commit ◇ | Complete phải delete rồi insert: nhiều undo/redo ◇ |
| `atomic_refresh=FALSE` | Mỗi MV một giao dịch; được dùng `TRUNCATE`, parallel DML [S2] | Có thể thấy rỗng tới khi xong [S7] | Nhanh hơn delete [S2] |
| `out_of_place=TRUE` (đi với atomic `FALSE`) | Dựng bảng ngoài rồi switch hoặc exchange partition [S2] | Vẫn đọc được bản cũ lúc dựng ◇ | Cần chỗ cho bản thứ hai ◇ |

Dùng `atomic_refresh=TRUE` cùng `out_of_place=TRUE` thì báo lỗi. [S2]

MV lồng MV: `REFRESH` mặc định dùng nội dung hiện có của MV bên dưới; cần `nested => TRUE` để làm theo chuỗi phụ thuộc. [S2]

---

## 3. Query rewrite

![[Database-Mastery/assets/dbm-rel-ora-18-query-rewrite.svg]]

Người viết SQL truy vấn bảng gốc; optimizer quyết định đọc MV. Điều kiện: session cho phép rewrite, MV có `ENABLE QUERY REWRITE` (mặc định tắt), mức integrity chấp nhận MV, và kết quả suy được (toàn bộ hay một phần) từ MV. [S3][S4]

- `QUERY_REWRITE_ENABLED`: `TRUE` mặc định; `FORCE` rewrite cả khi cost bản gốc thấp hơn. [S3]
- `OPTIMIZER_MODE` phải là chế độ cost-based. [S3]
- Cách khớp: so text SQL với định nghĩa MV trước; không được thì so join, điều kiện lọc, cột dữ liệu, cột nhóm và hàm tổng hợp. [S3]
- Hint `REWRITE(mv)` giới hạn MV được xét, `NOREWRITE` tắt cho câu đó. [S3]
- Rewrite áp cho `SELECT`, CTAS, `INSERT ... SELECT`, và subquery trong DML. [S3]

| `QUERY_REWRITE_INTEGRITY` [S3] | Dùng MV stale? | Tin gì |
|---|---|---|
| `ENFORCED` (mặc định) | Không | Chỉ key đã `ENABLED VALIDATED` |
| `TRUSTED` | Không ◇ | Thêm `RELY`, quan hệ dimension, khoá khai báo chưa validate |
| `STALE_TOLERATED` | Có (MV còn valid) | Ưu tiên rewrite tối đa, chấp nhận sai lệch |

Để rewrite được, hàm người dùng trong MV phải `DETERMINISTIC`; không dùng `SYSDATE`, `ROWNUM`, `USER`, sequence, bảng remote. [S4] Quyền rewrite xét theo bảng gốc: cần `QUERY REWRITE` cho MV trong schema mình, `GLOBAL QUERY REWRITE` khi tham chiếu schema khác. [S3]

### 3.1 Real-time MV

`ENABLE ON QUERY COMPUTATION` (mặc định tắt) cho optimizer ghép hàng trong MV với thay đổi trong MV log hoặc direct loader log, trả dữ liệu tươi dù MV chưa refresh. Truy vấn thẳng MV thì dùng hint `FRESH_MV`; rewrite thì tự động. Cần MV log dùng được, MV phải refresh được theo log, PCT hoặc out-of-place, và không được là `ON COMMIT`; cursor truy vấn trực tiếp nó không được chia sẻ. [S4] Đây là đổi chi phí refresh lấy chi phí mỗi truy vấn: delta càng lớn, đọc càng đắt ◇.

### 3.2 Quy trình chẩn đoán từ đầu tới cuối

Đi theo thứ tự này, mỗi bước trả lời một câu hỏi.

```sql
-- 1. MV đang tươi không, lần refresh cuối kiểu gì?
SELECT mview_name, staleness, stale_since, last_refresh_type, last_refresh_date,
       refresh_method, refresh_mode, rewrite_enabled
  FROM user_mviews;

-- 2. MV này CÓ THỂ làm gì? (cần bảng MV_CAPABILITIES_TABLE, tạo bằng utlxmv.sql ◇)
EXEC DBMS_MVIEW.EXPLAIN_MVIEW('SALES_BY_PROD');
SELECT capability_name, possible, msgtxt
  FROM mv_capabilities_table WHERE mvname = 'SALES_BY_PROD';

-- 3. Vì sao câu này không rewrite? (cần REWRITE_TABLE, tạo bằng utlxrw.sql ◇)
EXEC DBMS_MVIEW.EXPLAIN_REWRITE( -
  'SELECT prod_id, SUM(amount) FROM sales GROUP BY prod_id', 'SALES_BY_PROD');
SELECT message FROM rewrite_table;
```

Bước 1 dùng `STALENESS` và `STALE_SINCE` mà tài liệu mô tả [S1]; bước 2 và 3 là hai procedure được tài liệu chỉ định cho việc kiểm khả năng refresh và lý do rewrite thất bại [S2][S3]. Tên cột ngoài `CAPABILITY_NAME`/`POSSIBLE` chưa đối chiếu ◇.

### 3.3 Khi nào không nên dùng MV

| Tình huống | Vấn đề | Thay thế hợp lý ◇ |
|---|---|---|
| Bảng gốc ghi rất nóng, cần số tức thời | Log và refresh đè lên đường ghi | Bảng đếm tự quản, stream processing |
| Truy vấn mỗi lần một dạng | Một MV không phủ nổi | In-memory/columnar, index |
| Delta mỗi chu kỳ gần bằng cả bảng | Fast refresh đắt hơn complete | Complete out-of-place, partition |
| Cần đúng tuyệt đối theo từng giao dịch | Độ trễ refresh | Truy vấn bảng gốc |

Quy tắc ước lượng ◇: MV đáng giá khi (số lần đọc × tài nguyên tiết kiệm) lớn hơn rõ rệt (chi phí ghi log + chi phí refresh + dung lượng). Hãy đo cả hai vế bằng AWR hoặc Statspack trước và sau.

---

## 4. Những vấn đề hóc búa

### 4.1 "Fast" mà chạy hàng giờ

**Hiện tượng.** Job refresh vốn 30 giây một hôm thành 2 giờ.

**Cơ chế.** `REFRESH FORCE` rơi về complete khi fast không khả thi [S1], và không lỗi. Nguyên nhân thường: log bị purge hoặc tạo lại, có thao tác partition, định nghĩa thiếu `COUNT`. Tài liệu troubleshooting nêu force refresh chậm bất thường có thể do MV log đã bị drop. [S7]

**Đo.** `DBMS_MVIEW.EXPLAIN_MVIEW` cho từng khả năng (`CAPABILITY_NAME`, `POSSIBLE`) [S2]; cột `LAST_REFRESH_TYPE` trong `USER_MVIEWS` ◇.

**Xử lý và giới hạn.** Với SLA chặt, khai `REFRESH FAST` để lỗi lộ ra thay vì âm thầm complete. Giá: job đỏ cho tới khi có người complete refresh.

### 4.2 `ON COMMIT` biến bảng gốc thành hàng đợi

**Hiện tượng.** Throughput ghi giảm, nhiều session cùng cập nhật một nhóm thì xếp hàng ở commit.

**Cơ chế.** Refresh nằm trong đường commit và làm commit chậm [S1]; các giao dịch đụng cùng hàng tổng hợp phải nối đuôi ◇. Refresh đồng thời 26ai chỉ áp khi các session cùng cập nhật một bảng gốc và tập hàng refresh không chồng nhau. [S5]

**Đo.** Thời gian `log file sync` và wait `enq` quanh commit, trace một commit ◇.

**Xử lý.** Đường OLTP nóng: dùng `ON DEMAND` định kỳ hoặc real-time MV. `ON COMMIT` hợp với tỉ lệ ghi thấp.

Cũng cần nhớ: nếu refresh lúc commit thất bại, database ghi danh sách MV chưa refresh vào alert log và bạn phải refresh tay. [S2] Ứng dụng không nên coi "commit thành công" là "MV đã đúng".

### 4.3 Người dùng thấy báo cáo trống, hoặc undo nổ

**Hiện tượng.** Lúc 2 giờ dashboard trả 0 dòng; hoặc đổi sang atomic thì job chết vì undo/temp.

**Cơ chế.** Complete refresh một MV đơn dùng `TRUNCATE` thì nhanh, ít rollback nhưng người dùng có thể không thấy dữ liệu tới khi xong; refresh group không truncate mà gộp một giao dịch lớn. [S7] `atomic_refresh` điều khiển cùng đánh đổi đó. [S2]

**Đo.** `V$SESSION_LONGOPS` xem tiến độ [S5]; `V$UNDOSTAT` cho áp lực undo ◇.

**Xử lý và giới hạn.** `out_of_place` cho bảng lớn (cần dung lượng gấp đôi ◇); nhiều MV phải nhất quán với nhau thì giữ atomic và cấp đủ undo.

### 4.4 MV log phình, bảng gốc chậm dần

**Hiện tượng.** Segment log lớn hơn bảng; DML chậm.

**Cơ chế.** Log giữ thay đổi tới khi mọi MV đăng ký đã tiêu thụ ◇. Một MV bị bỏ mà database gốc không biết (lỗi mạng) khiến log không được dọn. [S7]

**Đo.** `DBA_SEGMENTS` của bảng `MLOG$_*`; `DBA_REGISTERED_MVIEWS`, `DBA_MVIEW_LOGS` ◇.

**Xử lý.** `DBMS_MVIEW.PURGE_LOG` hoặc `UNREGISTER_MVIEW` [S6][S7]. Giới hạn: purge quá tay làm MV còn sống hỏng fast refresh (`ORA-12034`, `ORA-12004`), phải complete lại. [S7]

### 4.5 Có MV mà optimizer phớt lờ

**Hiện tượng.** Câu tổng hợp vẫn full scan bảng gốc.

**Cơ chế.** Trượt một trong các cửa: MV stale dưới `ENFORCED`, thiếu `ENABLE QUERY REWRITE`, join dựa trên FK không được validate, cost, hoặc thiếu quyền. [S3] Join thừa trong MV chỉ bỏ được an toàn khi có constraint chứng minh không mất và không nhân hàng ◇.

**Đo.** `DBMS_MVIEW.EXPLAIN_REWRITE` nói lý do; plan xác nhận, tốc độ không phải bằng chứng. [S3] `STALENESS` trong `USER_MVIEWS`. [S1]

**Xử lý.** Sửa đúng cửa bị trượt; thu thống kê cho MV sau khi tạo [S4]; không bật `FORCE` toàn hệ thống để "chữa".

### 4.6 Số liệu đúng cú pháp nhưng sai

**Hiện tượng.** Cùng câu, lúc dùng MV ra khác lúc dùng `NOREWRITE`.

**Cơ chế.** `STALE_TOLERATED` dùng dữ liệu cũ; `TRUSTED` tin `RELY` và khai báo chưa validate, sai khai báo thì sai kết quả. [S3] Liên hệ constraint ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17]].

**Đo.** Đối soát định kỳ: chạy câu với `/*+ NOREWRITE */` rồi so.

**Xử lý.** Giữ `ENFORCED` cho giao dịch tiền bạc; chỉ hạ mức theo session cho báo cáo chấp nhận độ trễ, và ghi rõ độ trễ trên báo cáo.

### 4.7 Chuỗi MV refresh sai thứ tự

**Hiện tượng.** MV tổng cấp hai lệch một chu kỳ.

**Cơ chế.** Refresh MV trên không tự refresh MV dưới. [S2]

**Đo.** `*_MVIEW_DETAIL_RELATIONS` để dựng cây phụ thuộc [S5]; so `LAST_REFRESH_DATE` ◇.

**Xử lý.** `nested => TRUE` hoặc điều phối thứ tự trong job; giới hạn là tổng thời gian cộng dồn theo độ sâu.

---

## 5. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng theo tài liệu.

```sql
CREATE TABLE ord (id NUMBER PRIMARY KEY, cust NUMBER NOT NULL, amt NUMBER);
CREATE MATERIALIZED VIEW LOG ON ord WITH SEQUENCE, ROWID (cust, amt) INCLUDING NEW VALUES;
CREATE MATERIALIZED VIEW ord_mv REFRESH FAST ON DEMAND ENABLE QUERY REWRITE AS
  SELECT cust, COUNT(*) c, COUNT(amt) ca, SUM(amt) s FROM ord GROUP BY cust;

INSERT INTO ord VALUES (1, 10, 100); COMMIT;
EXPLAIN PLAN FOR SELECT cust, SUM(amt) FROM ord GROUP BY cust;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY);   -- kỳ vọng: KHÔNG rewrite (MV stale, ENFORCED)

EXEC DBMS_MVIEW.REFRESH('ORD_MV', 'F');
EXPLAIN PLAN FOR SELECT cust, SUM(amt) FROM ord GROUP BY cust;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY);   -- kỳ vọng: đọc ORD_MV (cost có thể khiến optimizer chọn khác)
```

Bước thêm: tạo lại MV không có `COUNT(amt)`, `DELETE` một hàng rồi refresh `'F'` để thấy bị từ chối.

---

## 6. Hiểu lầm thường gặp

> [!question]- "MV là view có cache tự động."
> Mặc định `ON DEMAND` không lịch: không gọi thì không đổi. [S1][S4]

> [!question]- "`FORCE` nghĩa là ép fast."
> Là fast nếu được, không thì complete. [S1]

> [!question]- "Có MV là truy vấn tự nhanh."
> Cần qua đủ cửa rewrite, và cost quyết định. [S3]

> [!question]- "`atomic_refresh=FALSE` chỉ là nhanh hơn."
> Đổi cả tính nhất quán mà người đọc thấy. [S2][S7]

## 7. Tự kiểm tra

> [!question]- Câu 1. MV `SUM(amt)` theo khách, thiếu `COUNT(amt)`. Fast refresh sau `DELETE`?
> Không; chỉ fast được với insert. [S1]

> [!question]- Câu 2. Mức integrity nào cho phép dùng MV stale?
> `STALE_TOLERATED`. [S3]

> [!question]- Câu 3. Sau `TRUNCATE PARTITION` bảng gốc, đường tăng dần nào còn lại?
> PCT. [S2]

> [!question]- Câu 4. Muốn dữ liệu tươi mà không refresh ở commit?
> Real-time MV (`ON QUERY COMPUTATION`), trả giá lúc đọc. [S4]

## 8. Checklist

- [ ] Mỗi MV có chủ, lịch refresh, ngưỡng độ trễ chấp nhận.
- [ ] Đã chạy `EXPLAIN_MVIEW` và `EXPLAIN_REWRITE`.
- [ ] Giám sát `STALENESS`, thời gian refresh, kích thước `MLOG$`.
- [ ] Chọn `atomic_refresh` có chủ đích.
- [ ] Đã tính chi phí MV log lên đường ghi.
- [ ] Gỡ MV thì dọn đăng ký và log.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Mode, method, mặc định, MV log, điều kiện aggregate, `STALENESS` | [S1](https://docs.oracle.com/en/database/oracle/oracle-database/26/dwhsg/basic-materialized-views.html) |
| Mã method, atomic/out-of-place, PCT, direct load, nested, lỗi on commit, `EXPLAIN_MVIEW` | [S2](https://docs.oracle.com/en/database/oracle/oracle-database/21/dwhsg/refreshing-materialized-views.html) |
| Điều kiện rewrite, tham số, integrity, hint, quyền | [S3](https://docs.oracle.com/en/database/oracle/oracle-database/26/dwhsg/basic-query-rewrite-materialized-views.html) |
| Cú pháp, `ON QUERY COMPUTATION`, `WITH ROWID`, prebuilt, hạn chế rewrite | [S4](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/CREATE-MATERIALIZED-VIEW.html) |
| Concurrent on-commit refresh, view theo dõi | [S5](https://docs.oracle.com/en/database/oracle/oracle-database/26/dwhsg/refreshing-materialized-views.html) |
| Mặc định `REFRESH`, `PURGE_LOG`, `UNREGISTER_MVIEW` | [S6](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_MVIEW.html) |
| Log phình, truncate khi complete, lỗi sau purge | [S7](https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/troubleshooting-problems-with-read-only-materialized-views.html) |

> Lưu ý trung thực: không lab nào được chạy. Tài liệu được đọc qua công cụ tóm tắt; S1, S2 và S5 chỉ đọc một phần. S7 viết trong ngữ cảnh MV replication giữa hai database. Mục ◇ chưa đối chiếu: so sánh PostgreSQL, cơ chế direct loader log, lý do `MIN/MAX`, hành vi người đọc trong atomic/out-of-place, chi phí undo, cơ chế giữ log, tên view/cột chẩn đoán, `TRUSTED` với MV stale.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
