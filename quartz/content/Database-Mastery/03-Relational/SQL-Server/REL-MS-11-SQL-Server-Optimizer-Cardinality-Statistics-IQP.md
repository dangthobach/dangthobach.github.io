---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, sql-server, relational, optimizer, cardinality-estimation, statistics, histogram, iqp, parameter-sniffing, learning]
aliases: [SQL Server optimizer, cardinality estimator, SQL Server statistics, Intelligent Query Processing, PSP optimization, CE feedback, ascending key]
---

# REL-MS-11 — SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing

> **Bài này dành cho ai?** Bạn đọc được execution plan và muốn biết con số "Estimated Rows" từ đâu ra, vì sao nó sai, và engine đời mới tự sửa được tới đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bài cùng track: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism]] (memory grant, parallelism).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Histogram chứa gì, và cột thứ hai của index có histogram không?
> 2. Bảng 10 triệu dòng phải đổi bao nhiêu dòng thì statistics bị coi là cũ?
> 3. Hai điều kiện lọc 10% và 20% cho ra ước lượng bao nhiêu dòng?
> 4. Đổi compatibility level thay đổi những gì?
> 5. PSP optimization giải quyết parameter sniffing tới đâu?
> 6. CE feedback khác gì việc tự thêm query hint?

> [!summary] TL;DR
> 1. Optimizer là **cost-based**; đầu vào quan trọng nhất là **số dòng ước lượng** ở mỗi operator.
> 2. Statistics gồm **histogram** (tối đa 200 step, chỉ cột đầu) và **density** theo từng tiền tố cột.
> 3. Auto update kích hoạt theo số lần sửa: từ compat 130 là `MIN(500 + 0,2n, SQRT(1000n))`.
> 4. CE 70 giả định độc lập; CE 120+ giả định **tương quan một phần**.
> 5. **IQP** thích nghi lúc chạy (adaptive join, grant) hoặc qua các lần chạy (feedback, PSP).
> 6. Công cụ lớn nhất vẫn là dữ liệu đầu vào tốt: statistics đúng, predicate để optimizer hiểu được.

---

## 0. Ẩn dụ: người lập tuyến giao hàng

Người điều phối không đi đếm từng nhà. Họ nhìn bảng thống kê: quận này khoảng bao nhiêu đơn. Từ con số đó họ chọn xe máy hay xe tải. Bảng cũ, hoặc hai đặc điểm vốn đi cùng nhau bị coi là độc lập, thì chọn nhầm xe.

---

## 1. Từ SQL tới plan

Chi phí của một plan phụ thuộc hai thứ: **cardinality** ở mỗi tầng, và mô hình chi phí của từng thuật toán. Cardinality chủ yếu suy từ histogram, đôi khi nhờ constraint và viết lại logic. [CE]

Một số trường hợp engine không tính chính xác được [CE]:

- so sánh hai cột cùng bảng;
- cột không có statistics, hoặc phân bố lệch mà lại tìm tập rất chọn lọc;
- `!=`, `NOT`;
- hàm trên đối số không phải hằng;
- join qua biểu thức số học hay nối chuỗi;
- biến mà giá trị chưa biết lúc compile.

Plan được cache và dùng lại; với tham số, giá trị của lần compile đầu định hình plan (**parameter sniffing**). `OPTION (RECOMPILE)` biến tham số và biến cục bộ thành hằng lúc compile, đổi lại tốn CPU compile mỗi lần. [QPA]

---

## 2. Statistics

![[Database-Mastery/assets/dbm-rel-ms-11-histogram.svg]]

### 2.1 Histogram

- Chỉ xây cho **cột đầu tiên** của statistics. [ST]
- Tối đa **200 step**. Mỗi step có `range_high_key`, `equal_rows`, `range_rows`, `distinct_range_rows`, `average_range_rows`. [ST]
- Khi dựng, engine gộp các khoảng liền nhau theo thuật toán maximum difference để mất ít thông tin nhất; cột có hơn 200 giá trị khác nhau vẫn có thể ít hơn 200 step. [ST]
- Thường dựng từ **mẫu**; khi đó mọi con số là ước lượng. [ST]

Hệ quả: với 1 triệu `customer_id` và vài nghìn khách rất lớn, 200 step không thể giữ riêng hết. Khách lớn không được làm biên step bị ước lượng bằng trung bình của khoảng.

### 2.2 Density

`density = 1 / số giá trị khác nhau`, tính cho **từng tiền tố** cột: `(A)`, `(A,B)`, `(A,B,C)`. Density thấp nghĩa là chọn lọc cao. [ST] Đây là nơi duy nhất statistics nhiều cột cho biết tương quan; không có histogram hai chiều.

So với PostgreSQL ◇: PostgreSQL giữ MCV list riêng cộng histogram, và có extended statistics. SQL Server dồn cả giá trị phổ biến vào biên step.

### 2.3 Tạo và cập nhật

`AUTO_CREATE_STATISTICS` tạo statistics một cột cho cột xuất hiện trong predicate; index tự có statistics. Không tự tạo filtered statistics. [ST]

Ngưỡng coi statistics là cũ (bảng thường, n > 500) [ST]:

| Compatibility level | Ngưỡng số sửa đổi | n = 10 triệu |
|---|---|---|
| < 130 | `500 + 0,20 n` | 2.000.500 |
| ≥ 130 | `MIN(500 + 0,20 n, SQRT(1000 n))` | 100.000 |

Cập nhật diễn ra khi **một truy vấn cần dùng** statistics đó. Mặc định là **đồng bộ**: truy vấn đó phải đợi. `AUTO_UPDATE_STATISTICS_ASYNC` cho compile bằng bản cũ rồi cập nhật nền; bản cập nhật nền cần lock `Sch-M` và có thể gây xếp hàng, SQL Server 2022 thêm `ASYNC_STATS_UPDATE_WAIT_AT_LOW_PRIORITY`. [ST]

**Incremental statistics** (mặc định tắt) giữ thống kê theo partition để chỉ quét partition đổi. [ST]

Rebuild index cập nhật statistics của index bằng full scan (trừ resumable hoặc partitioned); reorganize không cập nhật. [RR]

---

## 3. Cardinality estimator và các giả định

### 3.1 Hai thế hệ mô hình

| Giả định [CE] | CE 70 | CE 120 trở lên |
|---|---|---|
| Nhiều điều kiện một bảng | Độc lập | Có tương quan |
| Join và filter | Simple containment | Base containment |
| Giá trị ngoài max đã biết | Không tính tới | Hiểu cột tăng dần có thể có giá trị mới |

CE được chọn theo compatibility level: 120 trở lên dùng mô hình mới, 110 trở xuống dùng CE 70. Có thể giữ level mới mà quay về CE cũ bằng `LEGACY_CARDINALITY_ESTIMATION` ở database, `USE HINT ('FORCE_LEGACY_CARDINALITY_ESTIMATION')` ở truy vấn, hoặc Query Store hint. [CE]

### 3.2 Kết hợp nhiều predicate

![[Database-Mastery/assets/dbm-rel-ms-11-ce-tuong-quan.svg]]

Tài liệu gọi mặc định của CE 120+ là tương quan một phần, tính bằng một biến thể **exponential backoff**, xếp predicate từ chọn lọc nhất. [CEF] Công thức hay được nêu là `s1 × s2^(1/2) × s3^(1/4) × …` ◇. Số 44.721 trong hình tính theo công thức đó.

Không giả định nào đúng cho mọi dữ liệu. `city = 'Hà Nội' AND country = 'VN'` tương quan hoàn toàn; `color` và `created_day` gần độc lập.

### 3.3 Cột tăng dần

Statistics thu ngày 30 biết max là ngày 30; truy vấn hỏi ngày 31 trở đi. CE 120+ tính tới khả năng có dữ liệu mới, CE cũ thì không. [CE] Con số ước lượng cụ thể vẫn chỉ là suy đoán, nên bảng chèn theo thời gian cần cập nhật statistics chủ động hơn ngưỡng mặc định.

---

## 4. Intelligent Query Processing

Phần lớn tính năng bật theo compatibility level [IQP]:

| Compat | Tính năng tiêu biểu |
|---|---|
| 140 | adaptive join (batch mode), interleaved execution cho MSTVF, batch mode memory grant feedback |
| 150 | batch mode on rowstore, scalar UDF inlining, table variable deferred compilation, row mode grant feedback |
| 160 | PSP optimization, CE feedback, DOP feedback |
| 170 (SQL Server 2025) | Optional parameter plan optimization (OPPO) |

SQL Server 2025 còn thêm CE feedback cho expression (compat 160) và `OPTIMIZED_SP_EXECUTESQL` để giảm compile storm. [IQP]

### 4.1 Thích nghi trong một lần chạy

- **Adaptive join**: hoãn chọn hash hay nested loops tới sau khi đọc input đầu, so số dòng với ngưỡng. [IQPD]
- **Interleaved execution**: tạm dừng tối ưu, chạy multi-statement TVF để lấy số dòng thật. Không có nó, ước lượng cố định là 100 (từ 2014). Chỉ áp cho câu lệnh chỉ đọc. [IQPD]
- **Table variable deferred compilation**: dùng số dòng thật thay cho ước lượng 1 dòng; **vẫn không** tạo statistics cột. [IQPD]

### 4.2 Thích nghi qua các lần chạy

![[Database-Mastery/assets/dbm-rel-ms-11-thich-nghi.svg]]

**Parameter Sensitive Plan (PSP).** Khi compile, engine nhìn histogram tìm predicate lệch mạnh, tạo **dispatcher plan**; lúc chạy, dispatcher xếp giá trị tham số vào một trong ba khoảng cardinality và dùng **query variant** tương ứng, mỗi variant có plan riêng. Giới hạn [PSP]:

- hiện chỉ cho **predicate bằng**;
- chọn tối đa ba predicate; ở compat 160, nhiều predicate trên cùng một tham chiếu bảng thì chỉ lấy cái lệch nhất;
- cải tiến của 2025 cần compat 170.

**CE feedback.** Với truy vấn lặp lại, khi actual lệch estimate, engine thử một giả định khác (correlation, join containment, row goal) ở lần chạy sau. Chỉ giữ khi **xác minh** là tốt hơn, áp dưới dạng Query Store hint; tệ hơn thì bỏ. Cần compat 160 và Query Store `READ_WRITE`. Tắt cho một truy vấn bằng `DISABLE_CE_FEEDBACK`. [CEF]

So với hint tay: feedback có bước xác minh, và hiện trong plan với `QueryStoreStatementHintSource = CE feedback`. [CEF] Nó chỉ chọn được giữa các mô hình có sẵn; statistics sai thì không sửa được.

---

## 5. Những vấn đề hóc búa

### 5.1 Parameter sniffing: cùng procedure, lúc 5 ms lúc 50 giây

**Hiện tượng.** Procedure chậm đột ngột sau restart, failover hoặc cập nhật statistics.

**Cơ chế.** Plan được compile với tham số của lần gọi đầu. Khách 3 đơn cho plan seek cộng lookup; dùng lại cho khách 3 triệu đơn thì thành hàng triệu lookup.

**Phát hiện.** Query Store có nhiều plan cho một query với thời gian chênh lớn; trong plan XML so `ParameterCompiledValue` với `ParameterRuntimeValue` ◇.

**Xử lý, theo thứ tự ít xâm lấn.**

| Cách | Đánh đổi |
|---|---|
| Index covering để một plan đúng cho mọi giá trị | tốn ghi và dung lượng |
| Compat 160+ để PSP hoạt động | chỉ predicate bằng |
| `OPTION (RECOMPILE)` | CPU compile; mất memory grant feedback [MGF] |
| `OPTIMIZE FOR` | cố định một giả thiết |
| Ép plan bằng Query Store | plan đóng băng khi dữ liệu đổi |

### 5.2 Biến cục bộ và tham số không cho cùng plan

**Cơ chế.** Giá trị biến cục bộ chưa biết lúc compile, engine không tra histogram được, phải dùng ước lượng mặc định (thường từ density) ◇. Tài liệu khuyên dùng tham số hoặc literal thay cho biến cục bộ, hoặc chuyển qua `sp_executesql`. [CE]

**Phát hiện.** Ước lượng giống hệt nhau cho mọi giá trị là dấu hiệu.

Tương tự, đừng gán lại tham số trong procedure trước khi dùng: ước lượng dựa trên giá trị truyền vào, không phải giá trị mới. [ST]

### 5.3 Ascending key: statistics luôn đi sau dữ liệu

**Hiện tượng.** Truy vấn "đơn hôm nay" chọn nested loops cho 500.000 dòng.

**Cơ chế.** Bảng 100 triệu dòng cần `SQRT(10^11) ≈ 316.000` sửa đổi mới cập nhật. Dữ liệu mới nằm ngoài histogram trong suốt thời gian đó.

**Phát hiện.** `sys.dm_db_stats_properties` cho `last_updated`, `rows_sampled`, `modification_counter` ◇.

```sql
SELECT s.name, p.last_updated, p.rows, p.rows_sampled, p.modification_counter
FROM sys.stats s
CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) p
WHERE s.object_id = OBJECT_ID('dbo.orders');
```

**Xử lý.** Job cập nhật statistics của riêng index thời gian theo lịch dày; filtered statistics cho vùng nóng, nhớ rằng nó cũng có ngưỡng cập nhật; incremental statistics nếu bảng partition. [ST]

### 5.4 Mẫu quá nhỏ cho phân bố lệch

**Cơ chế.** Auto update dùng mẫu; giá trị hiếm có thể bị bỏ, số distinct bị ước lượng sai.

**Xử lý.** `UPDATE STATISTICS ... WITH FULLSCAN, PERSIST_SAMPLE_PERCENT = ON` cho số ít statistics thật sự nhạy; `PERSIST_SAMPLE_PERCENT` giữ tỷ lệ cho các lần auto update sau. [RR][ST]

**Giới hạn.** Full scan vẫn chỉ có 200 step.

### 5.5 Nâng compatibility level làm vài truy vấn chậm đi

**Cơ chế.** Level mới đổi CE và bật nhiều IQP cùng lúc.

**Quy trình.** (1) Nâng engine nhưng giữ level cũ. (2) Bật Query Store, thu baseline đủ chu kỳ nghiệp vụ. (3) Nâng level. (4) Truy vấn regressed: ép plan cũ hoặc Query Store hint CE cũ cho đúng truy vấn đó. [CE] Tránh hạ level cả database chỉ vì vài truy vấn.

### 5.6 Predicate "bắt tất cả"

`WHERE (@status IS NULL OR status = @status) AND (@from IS NULL OR created >= @from)` buộc một plan phục vụ mọi tổ hợp. Trước 2025, cách quen dùng là dynamic SQL có tham số hoặc `OPTION (RECOMPILE)` ◇. SQL Server 2025 compat 170 có **OPPO**, chọn plan theo tham số `NULL` hay không. [IQP] Kiểm trên plan thật xem truy vấn của bạn có được áp không.

---

## 6. Phòng thí nghiệm (tự chạy)

> Script **chưa được chạy**: môi trường viết bài không có SQL Server. Kết quả là kỳ vọng theo tài liệu.

```sql
CREATE DATABASE lab11;
GO
ALTER DATABASE lab11 SET QUERY_STORE = ON;
ALTER DATABASE lab11 SET COMPATIBILITY_LEVEL = 160;
GO
USE lab11;
CREATE TABLE dbo.o(id int IDENTITY PRIMARY KEY, cust int, city int, region int, pad char(100) DEFAULT 'x');
-- cust = 1 chiếm khoảng nửa bảng; city quyết định region
INSERT dbo.o(cust, city, region)
SELECT CASE WHEN n % 2 = 0 THEN 1 ELSE n END, n % 100, (n % 100) / 10
FROM (SELECT TOP (500000) ROW_NUMBER() OVER(ORDER BY (SELECT 1)) n
      FROM sys.all_objects a CROSS JOIN sys.all_objects b) x;
CREATE INDEX ix_cust ON dbo.o(cust);

-- A. histogram
DBCC SHOW_STATISTICS('dbo.o', ix_cust);

-- B. tương quan: actual = 5000; so estimate giữa hai CE
SELECT COUNT(*) FROM dbo.o WHERE city = 42 AND region = 4;
SELECT COUNT(*) FROM dbo.o WHERE city = 42 AND region = 4
OPTION (USE HINT ('FORCE_LEGACY_CARDINALITY_ESTIMATION'));

-- C. PSP: xem dispatcher trong actual plan
GO
CREATE PROC dbo.p @c int AS SELECT COUNT(pad) FROM dbo.o WHERE cust = @c;
GO
EXEC dbo.p 3; EXEC dbo.p 1;
SELECT * FROM sys.query_store_query_variant;
```

PSP chỉ kích hoạt khi engine đánh giá độ lệch đủ lớn; không thấy variant chưa chắc là lỗi.

---

## 7. Hiểu lầm thường gặp

> [!warning]- "Index nhiều cột thì có histogram nhiều cột"
> Histogram chỉ cho cột đầu; cột sau chỉ góp density theo tiền tố. [ST]

> [!warning]- "Auto update statistics chạy nền theo lịch"
> Nó chạy khi truy vấn cần statistics đã cũ. [ST]

> [!warning]- "Estimated cost là thời gian chạy"
> Là chi phí mô hình để so các plan, tính trước khi chạy.

> [!warning]- "Compat mới tự sửa parameter sniffing"
> PSP chỉ xử lý một phần: predicate bằng, độ lệch thấy được trên histogram. [PSP]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng 4 triệu dòng, compat 150. Ngưỡng cập nhật statistics?
> `MIN(800.500, SQRT(4×10^9) ≈ 63.245)` → khoảng 63.000.

> [!question]- Câu 2. Hai predicate 1% và 4% trên 10 triệu dòng: độc lập và backoff cho bao nhiêu?
> Độc lập: 4.000. Backoff ◇: `0,01 × 0,2 = 0,002` → 20.000.

> [!question]- Câu 3. Vì sao thêm `OPTION (RECOMPILE)` làm memory grant feedback mất tác dụng?
> Plan không được cache nên không có chỗ lưu feedback. [MGF]

> [!question]- Câu 4. Sau index rebuild truy vấn nhanh hẳn. Có chắc do hết fragmentation?
> Không. Rebuild cũng cập nhật statistics và gây compile lại. [RR] Thử `UPDATE STATISTICS` riêng để tách nguyên nhân.

---

## 9. Checklist thực hành

- [ ] Biết compatibility level của từng database và lý do.
- [ ] Query Store bật trước mọi lần nâng level.
- [ ] Theo dõi `modification_counter` cho bảng chèn theo thời gian.
- [ ] Khi plan sai: so estimate và actual ở operator **thấp nhất** bị lệch.
- [ ] Mỗi hint hoặc forced plan có người chịu trách nhiệm và ngày rà lại.
- [ ] Không dùng biến cục bộ thay tham số trong predicate quan trọng.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism]]

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** SQL Server 2025 (17.x), compatibility level 170. Tài liệu đọc từ kho chính thức `MicrosoftDocs` trên GitHub.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Cost-based, giả định CE 70/120, hint CE cũ, giới hạn ước lượng | CE |
| RECOMPILE, plan cache | QPA |
| Histogram, density, ngưỡng, async, incremental | ST |
| Statistics khi rebuild, persist sample | RR |
| Bảng IQP theo compat, OPPO, 2025 | IQP |
| Adaptive join, interleaved, table variable | IQPD |
| PSP | PSP |
| CE feedback, backoff | CEF |
| Grant feedback và RECOMPILE | MGF |

### Danh mục nguồn

- [CE] Cardinality estimation: https://learn.microsoft.com/sql/relational-databases/performance/cardinality-estimation-sql-server
- [ST] Statistics: https://learn.microsoft.com/sql/relational-databases/statistics/statistics
- [QPA] Query processing architecture guide: https://learn.microsoft.com/sql/relational-databases/query-processing-architecture-guide
- [IQP] Intelligent query processing: https://learn.microsoft.com/sql/relational-databases/performance/intelligent-query-processing
- [IQPD] IQP details: https://learn.microsoft.com/sql/relational-databases/performance/intelligent-query-processing-details
- [PSP] Parameter sensitive plan optimization: https://learn.microsoft.com/sql/relational-databases/performance/parameter-sensitive-plan-optimization
- [CEF] CE feedback: https://learn.microsoft.com/sql/relational-databases/performance/intelligent-query-processing-cardinality-estimation-feedback
- [MGF] Memory grant feedback: https://learn.microsoft.com/sql/relational-databases/performance/intelligent-query-processing-memory-grant-feedback
- [RR] Reorganize and rebuild indexes: https://learn.microsoft.com/sql/relational-databases/indexes/reorganize-and-rebuild-indexes

> Lưu ý trung thực: (1) Không lab hay câu SQL nào được chạy. (2) Điểm ◇ chưa đối chiếu: công thức backoff và các số tính theo nó, so sánh với PostgreSQL, thuộc tính tham số trong plan XML, cách ước lượng biến cục bộ, `sys.dm_db_stats_properties`, cách xử lý predicate "bắt tất cả" trước 2025. (3) Ví dụ histogram trong hình là số tự đặt để minh hoạ. (4) Quy trình và bảng đánh đổi ở mục 5 là gợi ý của bài.
>
> Về đường dẫn: nội dung được đọc từ file nguồn trong kho `MicrosoftDocs` (`sql-docs`, `SupportArticles-docs`) trên GitHub. Ngày 2026-12-24 đã đối chiếu từng link `learn.microsoft.com` với file nguồn tương ứng trong kho (link có tồn tại); không phải mọi trang đều được mở trực tiếp trên `learn.microsoft.com`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing|REL-MS-05 SQL Server: execution plan, Query Store và parameter sniffing]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
