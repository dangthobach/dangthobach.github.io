---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, optimizer, query-transformation, statistics, histogram, join, cardinality, learning]
aliases: [Oracle query transformation, Oracle subquery unnesting, Oracle view merging, Oracle histogram, Oracle join methods]
---

# REL-ORA-15 — Optimizer chuyên sâu: query transformation, thống kê, join

> **Bài này dành cho ai?** Bạn đọc được execution plan và gặp plan "không giống câu SQL mình viết". Bài này giải thích optimizer đã viết lại câu gì, ước lượng từ số liệu nào và chọn join ra sao.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Không lặp lại: nhập môn optimizer ([[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]]), bind peeking và ACS ([[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08]]), SPM, SQL profile và adaptive plan ([[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09]]).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Transformation nào theo cost, điều gì khiến nó **không được phép** làm?
> 2. Vì sao một view có `GROUP BY` đôi khi được trộn, đôi khi không?
> 3. Histogram loại nào được tạo khi nào, và vì sao cột "chưa ai truy vấn" không có histogram?
> 4. Sau khi nạp 10 triệu hàng, thống kê "stale" được xử lý lúc nào?
> 5. `NOT IN` khác `NOT EXISTS` ra sao trong plan?
> 6. Plan tệ: sửa ước lượng, hay ép plan?

> [!summary] TL;DR
> 1. Optimizer viết lại câu lệnh trước khi chọn access path; phần lớn transformation được so cost.
> 2. Tính **hợp lệ** đứng trên cost và hint: hint không cứu được phép biến đổi làm đổi kết quả.
> 3. Histogram mặc định 254 bucket, bốn loại; chỉ được tự tạo cho cột đã xuất hiện trong predicate.
> 4. Thống kê stale khi hơn 10% hàng đổi, được thu trong maintenance window.
> 5. Nested loops cho tập nhỏ, hash join cho tập lớn equijoin, sort merge cho điều kiện không bằng.
> 6. Gốc của đa số plan tệ là số hàng ước lượng sai.

---

## 0. Ẩn dụ: điều phối viên giao hàng

Bạn đưa danh sách việc (SQL); điều phối viên được quyền **viết lại lịch** miễn hàng tới đúng chỗ, và ước lượng từ sổ thống kê cũ. Sổ sai thì lịch hợp lý trên giấy thành thảm hoạ ngoài đường.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Bài bám *SQL Tuning Guide* 19c, vẫn là bản Long Term Support phổ biến. Bản 26ai có thay đổi ở optimizer mà tôi không đối chiếu. Adaptive execution plan chỉ có ở Enterprise Edition. [T5]

---

## 1. Pipeline

`parse → query transformation → estimator (cardinality, cost) → plan generator → row source`. ◇ Đơn vị làm việc là **query block**: mỗi `SELECT` lồng là một block, trừ khi bị transformation trộn đi.

---

## 2. Query transformation

| Phép | Làm gì | Quyết định và điều kiện cản [T1] |
|---|---|---|
| Simple view merging | Trộn view select-project-join vào block ngoài | Một số trộn luôn, còn lại theo cost. Cản: `GROUP BY`, `DISTINCT`, outer join, aggregate, set operator, `CONNECT BY`, `MODEL`, subquery trong `SELECT` list, ở phía phải semi/antijoin |
| Complex view merging | Trộn view có `GROUP BY`/`DISTINCT`, tức join trước rồi mới gộp | Theo cost. Cản: bảng ngoài thiếu rowid hay cột unique, `GROUPING SETS`, `ROLLUP`, `PIVOT`, `MODEL` |
| Predicate pushing | Đẩy điều kiện ngoài vào view không trộn được (ví dụ view `UNION`) | Cho phép dùng index bên trong |
| Subquery unnesting | Subquery thành join | Chỉ khi bảo đảm cùng kết quả |
| OR expansion | `OR` cấp cao nhất thành `UNION ALL` | Theo cost |
| Join factorization | Rút bảng chung ra khỏi các nhánh `UNION ALL` | Theo cost; không hợp lệ nếu nhánh có `DISTINCT` |
| Star transformation | Dùng subquery trên dimension để lọc fact qua index | Theo cost; mặc định tắt (`STAR_TRANSFORMATION_ENABLED=false`); cần index trên cột join của fact |
| Materialized view rewrite | Thay bằng MV | Theo cost; mức `ENFORCED` chỉ dùng dữ liệu tươi và constraint đã validate |
| Cursor-duration temp table | Vật chất hoá kết quả subquery dùng lặp | Plan hiện `CURSOR DURATION MEMORY` |

Hai phép nữa hay thấy ◇: **join elimination** (FK bảo đảm thì bỏ hẳn bảng cha) và **transitive closure** (`a.id = b.id AND a.id = 5` suy ra `b.id = 5`). Vì thế khai báo đúng PK, FK, `NOT NULL` không chỉ để toàn vẹn: nó mở khoá transformation.

![[Database-Mastery/assets/dbm-rel-ora-15-unnesting.svg]]

Hint ghi đè được quyết định theo cost hay heuristic của view merging, nhưng **không** ghi đè được ràng buộc hợp lệ. [T1]

---

## 3. Thống kê

### 3.1 Thu khi nào

Job tự động chạy trong maintenance window của AutoTask, ưu tiên object chưa có hoặc rất cũ. Bảng bị coi là stale khi hơn 10% hàng đã đổi (`STALE_PERCENT` mặc định 10); xem `STALE_STATS` trong `DBA_TAB_STATISTICS`. [T3] Tài liệu khuyên đừng tắt job. [T3]

**Bảng partition**: bật `INCREMENTAL` để tổng hợp thống kê toàn cục từ partition; cần `PUBLISH=true`, `AUTO_SAMPLE_SIZE`, `GRANULARITY=AUTO`. [T3]

**Real-time statistics** có tham số `OPTIMIZER_REAL_TIME_STATISTICS`, mặc định `false`, có từ 19.10. [T6] Giới hạn nền tảng và giấy phép của tính năng này tôi không xác nhận được; kiểm tra trước khi bật ◇.

### 3.2 Histogram

Không có histogram, optimizer giả định phân bố đều: số hàng ≈ `num_rows / NDV`. ◇ Với n = 254 bucket (mặc định) [T2]:

| Loại | Điều kiện [T2] |
|---|---|
| Frequency | NDV ≤ n: mỗi giá trị một bucket |
| Top frequency | NDV > n và n giá trị đầu chiếm ≥ (1 − 1/n) số hàng (99,6% khi n = 254) |
| Hybrid | NDV > n, không đạt tiêu chí trên |
| Height-balanced | Kiểu cũ, chỉ khi không dùng `AUTO_SAMPLE_SIZE` |

`METHOD_OPT … SIZE AUTO` chỉ tạo histogram cho cột đã xuất hiện trong predicate, được ghi ở `SYS.COL_USAGE$`: bảng mới phân tích mà chưa ai truy vấn thì không có histogram, lần thu sau khi đã có truy vấn mới tạo. [T2]

### 3.3 Cột tương quan

`city = 'Huế' AND country = 'VN'`: optimizer nhân hai selectivity như thể độc lập ◇. Sửa bằng **extended statistics**:

```sql
SELECT DBMS_STATS.CREATE_EXTENDED_STATS(USER, 'ADDRESSES', '(COUNTRY,CITY)') FROM dual;  -- ◇
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER, 'ADDRESSES');
```

Khi thiếu thống kê, optimizer có thể lấy mẫu lúc parse (**dynamic statistics**, tham số `OPTIMIZER_DYNAMIC_SAMPLING`); plan ghi chú `dynamic statistics used`. [T3]

---

## 4. Join

| Phương pháp | Khi được chọn [T4] | Điểm yếu |
|---|---|---|
| Nested loops | Tập nhỏ, hoặc phía trong truy cập hiệu quả qua điều kiện join; cố đưa nguồn nhỏ nhất làm driving | Ước lượng thấp thì lặp hàng triệu lần |
| Hash join | Tập lớn, cần ít nhất một phần equijoin | Không đủ bộ nhớ thì partition và tràn temp |
| Sort merge | Điều kiện `<`, `<=`, `>`, `>=`, hoặc đã có sẵn thứ tự | Phải sort |
| Cartesian | Không có điều kiện join | Thường là lỗi viết SQL hoặc ước lượng một hàng |

**Thứ tự join.** Bảng chắc chắn cho tối đa một hàng (PK/unique) đi trước; bảng phía outer thường đi sau bảng kia; bảng trong subquery semi/antijoin đi sau bảng mà nó tương quan, riêng hash có thể đảo phía. [T4] Số thứ tự join tăng theo giai thừa nên optimizer phải cắt tỉa ◇.

**Semijoin** (`IN`, `EXISTS`, không nằm trong nhánh `OR`) dừng ở lần khớp đầu. **Antijoin** (`NOT IN`, `NOT EXISTS`, hoặc outer join kèm `IS NULL`) trả hàng không khớp. [T4] Một `NULL` trong tập của `NOT IN` làm cả câu trả về rỗng; thêm `IS NOT NULL`, `NVL` hoặc constraint `NOT NULL`. [T4] Plan có `ANTI NA` hoặc `SNA` là antijoin phải tính tới `NULL` ◇.

---

## 5. Những vấn đề hóc búa

### 5.1 Sai số lan theo cây

**Hiện tượng.** Câu 8 bảng bình thường chạy 0,2 giây, một hôm 20 phút; `A-Rows` gấp hàng trăm lần `E-Rows` ở một bước dưới sâu.

**Cơ chế.** Cardinality của mỗi join tính từ cardinality của con; sai ở lá nhân lên mọi tầng, và số hàng quyết định phương pháp và thứ tự join. [T4]

![[Database-Mastery/assets/dbm-rel-ora-15-lan-sai-so.svg]]

**Đo.**

```sql
SELECT /*+ GATHER_PLAN_STATISTICS */ ... ;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(format => 'ALLSTATS LAST'));
```

So `E-Rows × Starts` với `A-Rows` ◇; tìm bước **thấp nhất** bị lệch.

**Xử lý.** Sửa ở bước đó: thống kê tươi, histogram, extended statistics, bỏ hàm bọc cột. Chỉ khi không được mới tới SPM hoặc hint.

### 5.2 Out-of-range: dữ liệu mới nằm ngoài vùng đã biết

**Hiện tượng.** Truy vấn "đơn hàng hôm nay" đột ngột chọn plan cho một hàng.

**Cơ chế ◇.** Thống kê ghi min/max; điều kiện vượt max bị giảm selectivity dần theo khoảng cách. Cột thời gian tăng đơn điệu luôn đi trước thống kê, nhất là ngay sau nạp lô (10% của bảng rất lớn là rất nhiều hàng [T3]).

**Xử lý.** Hạ `STALE_PERCENT` cho bảng đó; thu thống kê như một bước của job nạp; partition theo thời gian với `INCREMENTAL` [T3]; online statistics khi direct-path vào bảng rỗng ◇.

### 5.3 Transformation làm chậm, hoặc không xảy ra

**Hiện tượng.** Plan có `VIEW` và `FILTER` chạy subquery hàng triệu lần; hoặc ngược lại view bị trộn khiến phải gộp sau một join khổng lồ.

**Cơ chế.** Phép biến đổi bị cản bởi ràng buộc hợp lệ, hoặc cost của phương án sau biến đổi được tính từ ước lượng sai. [T1]

**Đo.** Phần Query Block Name và Outline trong `DBMS_XPLAN` (`format => 'ADVANCED'`); trace 10053 ghi lý do từng phép ◇.

**Xử lý.** Viết lại để bỏ rào cản (thêm `NOT NULL`, tách `OR`, bỏ PL/SQL function ở block ngoài [T1]). Để thử nghiệm: hint `NO_MERGE`, `UNNEST`, `NO_UNNEST`, `NO_EXPAND` ◇.

### 5.4 `NOT IN` với cột nullable

**Cơ chế.** Ngữ nghĩa ba trị: một `NULL` làm điều kiện không bao giờ đúng [T4]; optimizer phải dùng antijoin nhận biết `NULL`, ít lựa chọn hơn ◇.

**Xử lý.** `NOT EXISTS`, hoặc khai `NOT NULL` nếu đúng nghiệp vụ. Lưu ý Oracle coi chuỗi rỗng là `NULL` ◇, nên bẫy này xuất hiện cả với dữ liệu "trống".

### 5.5 Histogram sinh ra plan thất thường

**Hiện tượng.** Sau đêm thu thống kê, câu vốn ổn định đổi plan.

**Cơ chế.** `SIZE AUTO` tạo histogram khi cột bắt đầu xuất hiện trong predicate [T2]: chỉ cần một báo cáo mới lọc trên cột là lần thu sau đổi cách ước lượng. Histogram kết hợp bind variable lại dẫn tới chuyện peek (REL-ORA-08).

**Xử lý.** Cố định `METHOD_OPT` cho bảng quan trọng bằng `DBMS_STATS.SET_TABLE_PREFS`; publish có kiểm soát bằng pending statistics ◇:

```sql
EXEC DBMS_STATS.SET_TABLE_PREFS(USER,'ORDERS','PUBLISH','FALSE');   -- ◇
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'ORDERS');
ALTER SESSION SET optimizer_use_pending_statistics = TRUE;          -- thử
EXEC DBMS_STATS.PUBLISH_PENDING_STATS(USER,'ORDERS');
```

### 5.6 Hash join tràn temp

**Cơ chế.** Phía build ước lượng nhỏ nhưng thật lớn: phải partition và đọc ghi temp [T4].

**Đo.** `V$SQL_WORKAREA_ACTIVE` cho số pass và temp đang dùng ◇; cột `Used-Tmp` trong `ALLSTATS` ◇.

**Xử lý.** Sửa ước lượng; lọc sớm; chọn đúng cột cần lấy. Parallel xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]].

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng.

```sql
CREATE TABLE cust(id NUMBER PRIMARY KEY, country VARCHAR2(2), city VARCHAR2(20));
INSERT INTO cust SELECT level,
  CASE WHEN level <= 9000 THEN 'VN' ELSE 'JP' END,
  CASE WHEN level <= 9000 THEN 'Hue' ELSE 'Kyoto' END
FROM dual CONNECT BY level <= 10000; COMMIT;
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'CUST');
EXPLAIN PLAN FOR SELECT * FROM cust WHERE country='JP' AND city='Kyoto';
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY);
-- tạo extended statistics (mục 3.3), thu lại, so E-Rows

-- NOT IN
SELECT COUNT(*) FROM cust WHERE id NOT IN (SELECT CAST(NULL AS NUMBER) FROM dual);  -- kỳ vọng 0
```

Kỳ vọng ◇: số hàng thật là 1000. Khi chưa có histogram (chưa truy vấn nào trước lần thu), giả định đều và độc lập cho khoảng 2500 (10000 × ½ × ½). Nếu đã truy vấn hai cột rồi mới thu (có histogram) thì khoảng 100 (10000 × 0,1 × 0,1). Extended statistics đưa ước lượng về gần 1000. Dynamic statistics hay cơ chế tự sửa có thể làm số bạn thấy khác; ghi lại phần Note của plan.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Thứ tự bảng trong `FROM` quyết định thứ tự join."
> Optimizer tự chọn. [T4]

> [!question]- "Hint ép được mọi thứ."
> Không ép được phép biến đổi không hợp lệ. [T1]

> [!question]- "Cost thấp hơn thì chạy nhanh hơn."
> Cost chỉ để so các plan của cùng câu dưới cùng giả định ◇.

> [!question]- "Thu thống kê nhiều hơn luôn tốt hơn."
> Mỗi lần thu có thể đổi plan.

## 8. Tự kiểm tra

> [!question]- Câu 1. Cột có 100 giá trị, 254 bucket, histogram loại gì?
> Frequency. [T2]

> [!question]- Câu 2. Bảng 1 tỉ hàng, nạp thêm 50 triệu. Job tự động có thu lại không?
> Chưa: 5% < 10%. [T3]

> [!question]- Câu 3. Điều kiện join là `a.ts BETWEEN b.from_ts AND b.to_ts`. Hash join được không?
> Không nếu không có phần equijoin; nested loops hoặc sort merge. [T4]

## 9. Checklist

- [ ] PK, FK, `NOT NULL` khai báo đúng.
- [ ] Bảng nạp lô có bước thu thống kê.
- [ ] Nhóm cột tương quan có extended statistics.
- [ ] Điều tra plan bằng `ALLSTATS LAST`, không chỉ `EXPLAIN PLAN`.
- [ ] Bảng trọng yếu có chính sách histogram và publish rõ ràng.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Transformation và điều kiện | T1 |
| Histogram, `COL_USAGE$` | T2 |
| Job tự động, staleness, incremental, dynamic statistics | T3 |
| Join method, thứ tự, semi/antijoin, `NOT IN` | T4 |
| Adaptive plan chỉ EE | T5 |
| Tham số real-time statistics | T6 |

- **T1** https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html
- **T2** https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/histograms.html
- **T3** https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/gathering-optimizer-statistics.html
- **T4** https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/joins.html
- **T5** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html
- **T6** https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/OPTIMIZER_REAL_TIME_STATISTICS.html

> Lưu ý trung thực: không lab nào được chạy; con số ước lượng trong lab là tính tay theo giả định độc lập. T3 và T4 dài hơn phần công cụ đọc trả về. ◇ gồm: pipeline, join elimination và transitive closure, công thức phân bố đều, hành vi out-of-range, extended và pending statistics, các view đo, tên hint.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
