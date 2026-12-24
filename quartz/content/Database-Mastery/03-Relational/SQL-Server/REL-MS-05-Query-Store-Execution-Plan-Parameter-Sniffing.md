---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, sql-server, query-store, execution-plan, parameter-sniffing, plan-cache, psp, optimizer, learning]
aliases: [SQL Server parameter sniffing, Query Store, SQL Server execution plan, PSP optimization, plan forcing]
---

# REL-MS-05 — SQL Server: execution plan, Query Store và parameter sniffing

> **Bài này dành cho ai?** Bạn gặp một truy vấn "hôm qua 20 ms, sáng nay 20 giây" mà không ai đổi code, hoặc nhanh khi chạy trong SSMS nhưng chậm khi ứng dụng Java gọi. Bài này giải thích plan được sinh ra, giữ lại và thay đổi thế nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational, nhánh SQL Server.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Compiled plan và execution context khác nhau thế nào?
> 2. Vì sao cùng một câu SQL có thể có nhiều plan trong cache cùng lúc?
> 3. Parameter sniffing là tính năng hay lỗi, và khi nào nó hại?
> 4. Query Store lưu gì, ở đâu, mất gì khi server sập?
> 5. "Force plan" bảo đảm tới mức nào?
> 6. PSP và OPPO giải quyết phần nào của bài toán, phần nào không?

> [!summary] TL;DR (7 dòng)
> 1. Plan được biên dịch một lần rồi **dùng chung**; mỗi lần chạy chỉ tạo execution context mang giá trị tham số.
> 2. Lúc biên dịch, optimizer **nhìn giá trị tham số hiện tại** (sniffing) để ước lượng số hàng.
> 3. Dữ liệu lệch (skew) làm plan tốt cho giá trị này thành thảm hoạ cho giá trị khác.
> 4. **Query Store** ghi lịch sử query, plan, số liệu chạy và wait vào chính user database, nên sống qua restart.
> 5. Force plan là **yêu cầu tối ưu lại theo hướng plan đó**, có thể thất bại và khi thất bại thì tối ưu như thường.
> 6. SQL Server 2022 thêm **PSP** (nhiều plan cho một predicate dạng bằng); 2025 thêm **OPPO** cho mẫu `col = @p OR @p IS NULL`.
> 7. Sửa gốc thường là index phủ đúng và query đúng; hint và force plan là thuốc giữ chỗ.

---

## 0. Ẩn dụ: tờ chỉ đường in sẵn

Một quầy hỏi đường in tờ chỉ dẫn cho người **đầu tiên** hỏi "đi đến kho". Người đó đi bộ, nên tờ giấy chỉ lối tắt qua hẻm. Sau đó mọi người đều được phát lại đúng tờ ấy, kể cả xe tải 20 tấn.

| Quầy hỏi đường | SQL Server |
|---|---|
| Tờ chỉ dẫn in sẵn | Compiled plan trong plan cache |
| Người cầm tờ giấy đi | Execution context |
| Phương tiện của người hỏi đầu tiên | Giá trị tham số được sniff |
| Sổ ghi ai đi tuyến nào, mất bao lâu | Query Store |
| Quản lý ghim một tờ chỉ dẫn | Plan forcing |
| In ba tờ cho ba loại xe | PSP query variant |

---

## 1. Phiên bản và phạm vi

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản chính mới nhất là **SQL Server 2025 (17.x)**, compatibility level mặc định **170**. [M9][M10]
> - Query Store **bật sẵn** (`READ_WRITE`) cho database mới từ SQL Server 2022; 2016 đến 2019 phải tự bật. [M1]
> - **PSP** cần compatibility level 160 trở lên (SQL Server 2022+). [M5] **OPPO** cần SQL Server 2025 và level 170. [M6]
> - Query Store cho readable secondary bật mặc định ở SQL Server 2025. [M10]
> - Nâng engine **không tự** nâng compatibility level của database cũ ◇. Nhiều tính năng dưới đây im lặng không chạy nếu level còn thấp.

---

## 2. Từ câu SQL tới plan được dùng lại

### 2.1 Hai thứ trong plan cache

SQL Server tách [M3]:

- **Compiled plan**: cấu trúc chỉ đọc, mọi session dùng chung. Chứa các physical operator, thứ tự, ước lượng số hàng, worktable cần dùng. Không chứa giá trị của người dùng nào.
- **Execution context**: dữ liệu riêng của một lần chạy, trong đó có giá trị tham số. Được tái sử dụng nhưng nội dung khởi tạo lại.

So với PostgreSQL: PostgreSQL giữ plan **theo từng backend** (prepared statement của session đó) ◇. SQL Server giữ plan **toàn instance**. Lợi: ứng dụng mở hàng trăm connection chỉ biên dịch một lần. Hại: một plan xấu làm hại tất cả cùng lúc.

### 2.2 Khoá để tìm lại plan

Plan chỉ được dùng lại khi câu lệnh mới khớp **từng ký tự** với câu đã cache. [M3] Ngoài văn bản còn có ngữ cảnh: tên object không ghi schema, và một số `SET` option (`ANSI_NULLS`, `QUOTED_IDENTIFIER`, `ARITHABORT`, `LANGUAGE`…) khác nhau sẽ tạo **entry riêng**. [M3]

Hệ quả thường gặp: bạn chép câu SQL từ ứng dụng vào SSMS và nó chạy nhanh. Rất có thể SSMS đã nhận **một plan khác**, vì SSMS mặc định `ARITHABORT ON` còn nhiều driver thì không ◇. Bạn đang đo một thứ khác với thứ đang chậm.

### 2.3 Parameterization

| Cách | Cơ chế | Ghi chú |
|---|---|---|
| Explicit | `sp_executesql`, stored procedure, prepared statement | Cách nên dùng [M3] |
| Simple (mặc định) | Engine tự tham số hoá một lớp truy vấn đơn giản | Phạm vi hẹp [M3] |
| Forced | `ALTER DATABASE … SET PARAMETERIZATION FORCED` | Thay phần lớn literal trong DML; có thể mất khả năng khớp indexed view, computed column [M3] |

Không parameterize (ghép chuỗi literal) thì mỗi giá trị là một plan: tốn CPU biên dịch và phình cache. Parameterize thì gặp sniffing. Đây là hai đầu của một đánh đổi, không có lựa chọn miễn phí.

### 2.4 Plan rời cache khi nào

- **Recompile** ở mức từng statement: `ALTER` object, thêm/xoá index mà plan dùng, thống kê được cập nhật, `sp_recompile`, lượng thay đổi dữ liệu lớn… Extended event `sql_statement_recompile` cho biết `recompile_cause`. [M3]
- **Đẩy ra do áp lực bộ nhớ**: mỗi plan có một cost, được nạp lại mỗi lần dùng và giảm dần khi thiếu bộ nhớ; plan ad hoc dùng một lần bị loại trước. [M3]
- **Restart**, failover, `ALTER DATABASE SCOPED CONFIGURATION CLEAR PROCEDURE_CACHE`, `DBCC FREEPROCCACHE`. [M3]

Mỗi sự kiện trên là một lần "quay xổ số" lại: giá trị tham số nào đến trước sẽ định hình plan mới.

---

## 3. Parameter sniffing

![[Database-Mastery/assets/dbm-rel-ms-05-01-sniffing.svg]]

Lúc biên dịch hoặc recompile, giá trị tham số của stored procedure, `sp_executesql` và prepared query được đọc ra và dùng để ước lượng. [M3] Đây là điều **tốt**: optimizer tra đúng bước histogram thay vì đoán trung bình.

Nó thành vấn đề khi đủ ba điều kiện:

1. Phân bố dữ liệu lệch mạnh theo cột được lọc.
2. Plan tối ưu **khác hình dạng** giữa các giá trị (seek + lookup so với scan, nested loops so với hash join).
3. Plan được dùng lại.

Ví dụ xuyên suốt:

```sql
CREATE TABLE dbo.orders (
  id        bigint IDENTITY PRIMARY KEY,
  status    varchar(10)   NOT NULL,
  customer  bigint        NOT NULL,
  total     decimal(18,2) NOT NULL,
  created   datetime2     NOT NULL
);
CREATE INDEX ix_orders_status ON dbo.orders(status) INCLUDE (created);

CREATE OR ALTER PROCEDURE dbo.orders_by_status @status varchar(10) AS
  SELECT id, customer, total, created FROM dbo.orders WHERE status = @status;
```

Với `status` mà 95% là `DONE` và 0,1% là `FAILED`: index `ix_orders_status` không phủ `customer`, `total`, nên seek phải kèm **Key Lookup** vào clustered index cho từng hàng. Vài nghìn hàng thì rẻ; vài triệu hàng thì đắt hơn quét bảng nhiều lần.

Chi phí xấp xỉ: scan đọc `P` page theo kiểu tuần tự; seek + lookup đọc khoảng `k × h` page ngẫu nhiên, với `k` là số hàng khớp và `h` là số tầng của clustered index. Khi `k × h > P`, plan seek thua ngay cả trước khi tính tới I/O ngẫu nhiên.

### 3.1 Các biện pháp và cái giá

| Biện pháp | Cơ chế | Cái giá |
|---|---|---|
| Index phủ (`INCLUDE (customer, total)`) | Bỏ Key Lookup nên seek tốt cho mọi giá trị | Tốn ghi và dung lượng. Thường là lời giải **đúng nhất** |
| `OPTION (RECOMPILE)` | Biên dịch mỗi lần, giá trị thành hằng số [M3] | CPU biên dịch mỗi lần chạy; không hợp đường nóng |
| `OPTION (OPTIMIZE FOR (@status = 'DONE'))` | Luôn tối ưu cho một giá trị ◇ | Giá trị khác chịu thiệt; giá trị có thể lỗi thời |
| `OPTION (OPTIMIZE FOR UNKNOWN)` | Dùng mật độ trung bình, không sniff [M11] | Plan "trung bình" có thể dở cho cả hai |
| Gán vào biến cục bộ | Biến cục bộ không được sniff [M3] | Như trên, lại khó đọc: người sau tưởng là thừa |
| `PARAMETER_SNIFFING = OFF` | Tắt cho cả database [M11] | Đánh đổi mọi truy vấn đang hưởng lợi; tắt luôn PSP [M5] |
| Tách nhánh thành hai procedure | Mỗi nhánh một plan | Phải biết trước ranh giới |

Khi không có giá trị để sniff, optimizer dùng *All Density* trong thống kê; thiếu cả thống kê thì dùng ước lượng cố định (ví dụ 10% cho phép bằng, 30% cho khoảng). [M3]

---

## 4. Đọc execution plan

Có hai loại tài liệu cần phân biệt:

- **Estimated plan**: không chạy câu lệnh, chỉ có ước lượng. Đây cũng là thứ nằm trong plan cache.
- **Actual plan**: chạy thật, kèm số hàng thực, số lần thực thi, cảnh báo runtime.

Từ SQL Server 2019, có thể giữ **actual plan gần nhất** bằng `LAST_QUERY_PLAN_STATS = ON` (mặc định `OFF`) rồi đọc qua `sys.dm_exec_query_plan_stats`. [M11]

Thứ tự đọc thực dụng:

1. **Ước lượng so với thực tế** ở operator sâu nhất (phía phải nhất). Sai lệch một bậc trở lên ở đó lan lên mọi quyết định phía trên. Lưu ý *Estimated Number of Rows* tính cho **một lần thực thi**; ở nhánh trong của nested loops phải nhân với số lần chạy.
2. **Key Lookup / RID Lookup** với số lần thực thi lớn.
3. **Kiểu join**: nested loops với outer lớn hơn dự kiến là dấu hiệu sniffing kinh điển.
4. **Cảnh báo**: spill của sort/hash, `CONVERT_IMPLICIT` trên cột, thiếu thống kê.
5. **Memory grant**: cấp quá ít thì spill, quá nhiều thì người khác phải chờ.
6. **ParameterList** trong XML: so `ParameterCompiledValue` với `ParameterRuntimeValue` ◇. Đây là bằng chứng trực tiếp của sniffing.

Phần trăm "cost" hiển thị trong plan là **ước lượng**, kể cả trong actual plan. Đừng dùng nó để kết luận operator nào tốn thời gian nhất.

---

## 5. Query Store: hộp đen của optimizer

Plan cache chỉ cho thấy **hiện tại** và mất khi restart. Query Store giữ **lịch sử** ngay trong user database.

![[Database-Mastery/assets/dbm-rel-ms-05-02-query-store.svg]]

### 5.1 Ba kho

| Kho | Nội dung | View chính |
|---|---|---|
| Plan store | Query text, các plan | `sys.query_store_query`, `_query_text`, `_plan` |
| Runtime stats store | Số liệu chạy gộp theo khoảng thời gian | `sys.query_store_runtime_stats`, `_interval` |
| Wait stats store | Thời gian chờ theo **category** | `sys.query_store_wait_stats` |

[M1]

### 5.2 Đường ghi và điều bị mất

Khi biên dịch, query text và plan được gửi vào Query Store; khi thực thi, số liệu runtime được gửi. Dữ liệu vào **bộ nhớ trước**, ghi xuống đĩa sau; view hợp nhất cả hai. [M2] Plan được đẩy xuống gần như ngay, còn runtime stats nằm trong bộ nhớ tới `DATA_FLUSH_INTERVAL_SECONDS`. [M2]

Vì ghi bất đồng bộ, đây là **số liệu quan sát**, không phải sổ cái. Tài liệu nêu: khi dùng trace flag 7745 (không chờ flush lúc shutdown), sập hoặc tắt máy có thể mất tối đa một khoảng flush; câu lệnh bị huỷ do session kết thúc có thể không được ghi số liệu. [M2]

### 5.3 Mặc định đáng nhớ

| Option | Mặc định | Ý nghĩa |
|---|---|---|
| `MAX_STORAGE_SIZE_MB` | 100 (2016, 2017), 1000 (2019+) | Trần dung lượng, kiểm khi ghi đĩa |
| `DATA_FLUSH_INTERVAL_SECONDS` | 900 | Chu kỳ ghi runtime stats |
| `INTERVAL_LENGTH_MINUTES` | 60 | Độ mịn của số liệu |
| `QUERY_CAPTURE_MODE` | `ALL` (2016, 2017), `AUTO` (2019+) | `AUTO` bỏ truy vấn lặt vặt |
| `MAX_PLANS_PER_QUERY` | 200 | Tính cả variant |
| `STALE_QUERY_THRESHOLD_DAYS` | 30 | Dọn theo tuổi |
| `SIZE_BASED_CLEANUP_MODE` | `AUTO` | Kích hoạt ở 90% trần, dọn về khoảng 80% |
| `WAIT_STATS_CAPTURE_MODE` | `ON` | 2017+ |

[M4] Với `AUTO`, một truy vấn được ghi khi đạt một trong các ngưỡng: chạy 30 lần, hoặc tổng CPU biên dịch 1000 ms, hoặc tổng CPU thực thi 100 ms (xét trong cửa sổ 1 ngày theo chính sách capture). [M4]

> [!warning] Đầy kho thì ngừng ghi
> Khi hết dung lượng, Query Store chuyển sang `READ_ONLY` và quay lại `READ_WRITE` sau khi dọn đủ chỗ. [M4] Luôn kiểm `actual_state_desc` trong `sys.database_query_store_options`, đừng tin `desired_state_desc`.

### 5.4 Truy vấn tìm plan regression

```sql
SELECT q.query_id, p.plan_id, p.is_forced_plan,
       SUM(rs.count_executions) AS execs,
       SUM(rs.avg_duration * rs.count_executions) / SUM(rs.count_executions) / 1000.0 AS avg_ms,
       MAX(rs.max_logical_io_reads) AS max_reads
FROM sys.query_store_query q
JOIN sys.query_store_plan p          ON p.query_id = q.query_id
JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id
WHERE q.object_id = OBJECT_ID('dbo.orders_by_status')
GROUP BY q.query_id, p.plan_id, p.is_forced_plan
ORDER BY q.query_id, avg_ms DESC;
```

Chú ý phải lấy trung bình **có trọng số** theo `count_executions`; trung bình của các trung bình là sai.

---

## 6. Can thiệp mà không sửa code

### 6.1 Plan forcing

```sql
EXEC sys.sp_query_store_force_plan   @query_id = 42, @plan_id = 7;
EXEC sys.sp_query_store_unforce_plan @query_id = 42, @plan_id = 7;
```

Force không "đóng băng" plan. Engine **biên dịch lại** theo hướng plan đã chọn, thường ra đúng hoặc gần giống; không bảo đảm y hệt. [M7] Nếu thất bại, một extended event được phát và câu lệnh được tối ưu **bình thường**. [M8]

Do đó force thất bại là thất bại **im lặng** với ứng dụng. Cần giám sát:

```sql
SELECT plan_id, query_id, force_failure_count, last_force_failure_reason_desc
FROM sys.query_store_plan
WHERE is_forced_plan = 1;
```

`force_failure_count` chỉ tăng khi recompile, không phải mỗi lần chạy. [M7] Lý do hay gặp: `NO_INDEX` (index trong plan đã bị xoá), `NO_PLAN`, `TIME_OUT`, `HINT_CONFLICT`, `ONLINE_INDEX_BUILD`. [M7]

### 6.2 Query Store hints (2022+)

```sql
EXEC sys.sp_query_store_set_hints @query_id = 42, @query_hints = N'OPTION (RECOMPILE)';
EXEC sys.sp_query_store_clear_hints @query_id = 42;
```

Hint này ghi đè hint viết trong câu lệnh và plan guide. [M12] Nếu hint khiến không lập được plan, engine **bỏ qua hint** và vẫn chạy câu lệnh; lý do nằm ở `sys.query_store_query_hints`. [M12] Ngoại lệ có chủ đích là `ABORT_QUERY_EXECUTION` (chặn hẳn một truy vấn đã biết là gây hại). [M12][M10] `RECOMPILE` bị bỏ qua khi database đang `PARAMETERIZATION FORCED`. [M12]

### 6.3 Automatic plan correction

```sql
ALTER DATABASE shop SET AUTOMATIC_TUNING (FORCE_LAST_GOOD_PLAN = ON);
```

Mặc định `OFF` trên SQL Server; cần Query Store ở `READ_WRITE`. [M4] Engine tự force plan tốt trước đó khi ước lượng tiết kiệm được hơn **10 giây CPU**, hoặc plan mới gây nhiều lỗi hơn; sau đó kiểm chứng và gỡ nếu không tốt hơn. [M13] Ngưỡng theo tổng CPU nghĩa là một truy vấn hiếm chạy dù chậm có thể không bao giờ được sửa tự động.

---

## 7. Để optimizer giữ nhiều plan: PSP, OPPO và feedback

![[Database-Mastery/assets/dbm-rel-ms-05-03-psp.svg]]

### 7.1 Parameter Sensitive Plan (2022+)

Ở lần biên dịch đầu, engine dùng histogram để tìm phân bố không đều và chọn tối đa **ba** predicate dạng bằng rủi ro nhất. Kết quả là một **dispatcher plan** chứa biên thấp và cao, chia giá trị thành ba dải cardinality. Lúc chạy, dispatcher đưa mỗi lần gọi vào một **query variant**, mỗi variant là một prepared statement riêng với entry riêng trong plan cache và Query Store. [M5]

Giới hạn: chỉ phép bằng; bị vô hiệu khi tắt sniffing hoặc có `RECOMPILE`. [M5] SQL Server 2025 (level 170) mở rộng sang DML và cho phép chọn nhiều predicate trên cùng một bảng. [M5]

`plan_type_desc` trong `sys.query_store_plan` phân biệt `Dispatcher Plan` và `Query Variant Plan`; `sys.query_store_query_variant` nối chúng lại. [M5][M7] Báo cáo cũ nhóm theo `query_id` sẽ thấy truy vấn "bị xé" thành nhiều `query_id`: cần gộp theo `parent_query_id`.

### 7.2 Optional Parameter Plan Optimization (2025)

Mẫu tìm kiếm động:

```sql
WHERE (customer = @customer OR @customer IS NULL)
  AND (status   = @status   OR @status   IS NULL)
```

Một plan phải đúng cho cả hai trường hợp NULL và không NULL nên thường thành scan. OPPO dựng dispatcher với các variant, trong đó `@p IS NULL` được gấp thành hằng để có thể seek. [M6] Không áp dụng khi dùng biến cục bộ, có `OPTION (RECOMPILE)`, `ANSI_NULLS OFF`, hoặc câu lệnh được auto-parameterize. [M6]

Trước 2025: dùng dynamic SQL có tham số (chỉ ghép những điều kiện được truyền) hoặc `OPTION (RECOMPILE)`.

### 7.3 Các vòng phản hồi

| Tính năng | Level tối thiểu | Sửa cái gì |
|---|---|---|
| Memory grant feedback | 140 (batch), 150 (row) | Grant quá lớn hoặc quá nhỏ |
| CE feedback | 160 | Giả định của cardinality estimator |
| DOP feedback | 160 | Mức song song |
| Optimized plan forcing | 2022+ | Giảm chi phí biên dịch khi force |

[M9] Lưu bền feedback của memory grant cần Query Store ở `READ_WRITE`. [M14]

---

## 8. Những vấn đề hóc búa

### 8.1 "Tự nhiên chậm" sau restart, failover hoặc cập nhật thống kê

**Hiện tượng.** CPU và logical reads tăng vọt, không có deploy.
**Cơ chế.** Plan bị loại khỏi cache; lần gọi đầu sau đó mang một giá trị không đại diện; plan đó được dùng cho tất cả.
**Engine xử lý tới đâu.** PSP chỉ cứu predicate bằng đủ lệch; automatic plan correction chỉ cứu khi vượt ngưỡng.
**Phát hiện.** Query Store: một `query_id` có `plan_id` mới xuất hiện đúng thời điểm, kèm `avg_logical_io_reads` nhảy bậc.
**Xử lý.** Ngắn hạn: force plan cũ hoặc `sp_recompile` procedure (quay xổ số lại, không phải sửa). Dài hạn: index phủ, hoặc tách đường đi.

### 8.2 Nhanh trong SSMS, chậm trong ứng dụng

**Hiện tượng.** Cùng tham số, thời gian khác hàng trăm lần.
**Cơ chế.** (a) Khác `SET` option nên khác cache entry [M3]; (b) SSMS thử với literal hoặc biến cục bộ nên ước lượng khác; (c) driver gửi kiểu tham số khác.
**Phát hiện.** Lấy plan của **đúng entry mà ứng dụng dùng** qua `sys.dm_exec_query_stats` + `sys.dm_exec_plan_attributes` (xem `set_options`) ◇.
**Xử lý.** Tái hiện bằng `sp_executesql` đúng kiểu tham số và đúng `SET` option rồi mới phân tích.

### 8.3 Java và `nvarchar`: implicit conversion giết index

**Hiện tượng.** Cột `varchar` có index, truy vấn từ JDBC lại scan.
**Cơ chế.** Microsoft JDBC Driver mặc định `sendStringParametersAsUnicode=true`, tức gửi `String` dưới dạng Unicode. [M15] `nvarchar` có độ ưu tiên kiểu cao hơn `varchar`, nên **cột** bị chuyển kiểu, predicate có thể mất khả năng seek hoặc chỉ seek kém, tuỳ collation ◇.
**Phát hiện.** `CONVERT_IMPLICIT` trên cột trong plan.
**Xử lý.** Dùng `nvarchar` cho cột cần Unicode; hoặc đặt `sendStringParametersAsUnicode=false` khi mọi cột chuỗi là `varchar` và collation của nó biểu diễn được dữ liệu (tiếng Việt cần kiểm kỹ: gửi non-Unicode có thể làm hỏng ký tự). Phương thức `setNString` vẫn luôn gửi Unicode. [M15]
**Kèm theo.** `prepareMethod` mặc định `prepexec` (`sp_prepexec`), dùng giá trị lần đầu để lập plan; lần thực thi đầu tiên của một `PreparedStatement` đi qua `sp_executesql` vì `enablePrepareOnFirstPreparedStatementCall=false`. [M15]

### 8.4 Plan cache phình và compile storm

**Hiện tượng.** CPU cao, hàng nghìn plan giống nhau chỉ khác literal, hoặc hàng loạt session chờ biên dịch cùng một batch.
**Cơ chế.** Không parameterize sinh một plan cho mỗi văn bản. Với `sp_executesql`, khi cache trống, nhiều session có thể cùng biên dịch một câu.
**Xử lý.** Parameterize ở ứng dụng. `OPTIMIZE_FOR_AD_HOC_WORKLOADS = ON` chỉ cache stub ở lần đầu. [M11] SQL Server 2025 có `OPTIMIZED_SP_EXECUTESQL` (mặc định `OFF`): một session biên dịch, các session khác chờ rồi dùng lại. [M11]
**Đo.** `SELECT objtype, COUNT(*), SUM(size_in_bytes)/1048576 FROM sys.dm_exec_cached_plans GROUP BY objtype;`

### 8.5 Force plan mục nát theo thời gian

**Hiện tượng.** Nhiều tháng sau, plan bị ghim chậm dần, hoặc âm thầm không còn được áp dụng.
**Cơ chế.** Dữ liệu đổi phân bố; index trong plan bị đổi tên hay xoá làm force thất bại và quay về tối ưu thường. [M7][M8]
**Xử lý.** Mỗi forced plan và hint phải có người chịu trách nhiệm, lý do, ngày xem lại. Đưa `force_failure_count > 0` vào cảnh báo.

### 8.6 Query Store trở thành gánh nặng

**Hiện tượng.** Workload ad hoc làm kho đầy, chuyển `READ_ONLY`, mất dữ liệu đúng lúc cần.
**Cơ chế.** Mỗi văn bản khác nhau là một query mới; ghi và dọn tốn tài nguyên.
**Xử lý.** Dùng `AUTO` hoặc `CUSTOM` capture, tăng `MAX_STORAGE_SIZE_MB`, sửa parameterization. Tránh `QUERY_CAPTURE_MODE = ALL` trên hệ ad hoc.

---

## 9. Lab tự chạy

> [!info] Chưa chạy
> Môi trường viết bài **không có SQL Server**, nên các lệnh dưới đây **chưa được chạy**. Phần "kỳ vọng" là suy ra từ tài liệu; số liệu thật phụ thuộc phần cứng, thống kê và compatibility level.

```sql
CREATE DATABASE lab05;  GO
ALTER DATABASE lab05 SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL);
ALTER DATABASE lab05 SET COMPATIBILITY_LEVEL = 150;  -- tắt PSP để thấy sniffing trần
GO
USE lab05;
-- tạo bảng, index, procedure như mục 3, rồi nạp 2 triệu hàng lệch
;WITH n AS (
  SELECT TOP (2000000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i
  FROM sys.all_objects a CROSS JOIN sys.all_objects b CROSS JOIN sys.all_objects c)
INSERT dbo.orders(status, customer, total, created)
SELECT CASE WHEN i % 1000 = 0 THEN 'FAILED' WHEN i % 20 = 0 THEN 'NEW' ELSE 'DONE' END,
       i % 50000, i % 900, DATEADD(second, -i, SYSUTCDATETIME()) FROM n;
UPDATE STATISTICS dbo.orders WITH FULLSCAN;
GO
SET STATISTICS IO, TIME ON;
ALTER DATABASE SCOPED CONFIGURATION CLEAR PROCEDURE_CACHE;
EXEC dbo.orders_by_status 'FAILED';   -- kỳ vọng: seek + key lookup
EXEC dbo.orders_by_status 'DONE';     -- kỳ vọng: dùng lại plan, logical reads rất lớn
ALTER DATABASE SCOPED CONFIGURATION CLEAR PROCEDURE_CACHE;
EXEC dbo.orders_by_status 'DONE';     -- kỳ vọng: clustered index scan
EXEC dbo.orders_by_status 'FAILED';   -- kỳ vọng: cũng scan
GO
```

Sau đó thử lần lượt: (1) force plan bằng truy vấn ở mục 5.4; (2) đổi compatibility level sang 160 và xem có dispatcher plan không (PSP chỉ kích hoạt khi engine thấy đủ lệch, nên có thể không); (3) thêm `INCLUDE (customer, total)` và so lại.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Parameter sniffing là bug, nên tắt đi"
> Sniffing giúp ước lượng đúng cho giá trị thật. Tắt nó là đổi mọi truy vấn sang ước lượng trung bình, và tắt luôn PSP. [M5]

> [!question]- "`DBCC FREEPROCCACHE` là cách sửa"
> Nó xoá toàn bộ cache của instance, gây biên dịch lại hàng loạt, và lần gọi sau vẫn có thể ra plan xấu. Nếu cần, xoá đúng một plan bằng `plan_handle`.

> [!question]- "Đã force plan thì plan cố định"
> Forcing là tối ưu lại có ràng buộc; có thể ra plan tương tự, hoặc thất bại rồi tối ưu thường. [M7][M8]

> [!question]- "Query Store ghi mọi thứ chính xác"
> Số liệu được gộp theo interval, capture mode lọc bớt, ghi đĩa bất đồng bộ. Nó là công cụ quan sát xu hướng. [M2][M4]

> [!question]- "Cost 90% trong actual plan là chỗ tốn nhất"
> Cost luôn là ước lượng. Hãy nhìn số hàng thực, số lần chạy, reads và thời gian của operator.

> [!question]- "Nâng lên 2022/2025 là có PSP, OPPO"
> Cần compatibility level 160 hoặc 170 tương ứng. [M5][M6]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Procedure chạy nhanh cả tuần, sau job `UPDATE STATISTICS` đêm thì sáng chậm. Giải thích?
> Cập nhật thống kê làm plan bị recompile. Giá trị của lần gọi đầu sau đó định hình plan mới. Xem Query Store để thấy `plan_id` đổi tại thời điểm đó.

> [!question]- Câu 2. `force_failure_count` = 0 nhưng truy vấn vẫn chậm. Có thể do đâu?
> Plan được force đang được áp dụng đúng nhưng bản thân nó không còn hợp dữ liệu; hoặc ứng dụng gọi một `query_id` khác (khác văn bản hoặc khác ngữ cảnh), nên không bị force.

> [!question]- Câu 3. Vì sao thêm biến cục bộ `DECLARE @s = @status` "chữa" được sniffing?
> Biến cục bộ không được sniff nên optimizer dùng mật độ trung bình. Nó không tìm plan tốt nhất, chỉ tìm plan ổn định.

> [!question]- Câu 4. Sau khi nâng level 160, báo cáo top query theo `query_id` thiếu một truy vấn nặng. Vì sao?
> PSP tách nó thành nhiều query variant, mỗi cái có `query_id` riêng. Gộp qua `sys.query_store_query_variant`.

> [!question]- Câu 5. Truy vấn chạy 2 lần mỗi ngày, mỗi lần 4 giây CPU do plan mới xấu. Automatic plan correction có force ngay không?
> Chưa chắc. Ngưỡng là tổng CPU ước lượng tiết kiệm hơn 10 giây trong dữ liệu quan sát. Cần đủ số lần chạy.

---

## 12. Checklist

- [ ] Query Store `actual_state_desc = READ_WRITE` trên mọi database quan trọng.
- [ ] Biết compatibility level của từng database và lý do chọn.
- [ ] Đường nóng không có Key Lookup trên cột lệch mạnh.
- [ ] Ứng dụng JDBC: kiểu tham số chuỗi khớp kiểu cột.
- [ ] Danh sách forced plan và Query Store hint có chủ sở hữu và ngày xem lại.
- [ ] Cảnh báo cho `force_failure_count` tăng và Query Store chuyển `READ_ONLY`.
- [ ] Không chạy `DBCC FREEPROCCACHE` toàn instance trên production như phản xạ.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| Ba kho, mặc định bật từ 2022, view, forcing procedure | M1 |
| Đường ghi bộ nhớ rồi đĩa, mất dữ liệu | M2 |
| Compiled plan và context, khớp văn bản, SET option, parameterization, sniffing, recompile, eviction, ước lượng 10%/30% | M3 |
| Mặc định Query Store, ngưỡng AUTO, automatic tuning mặc định OFF | M4 |
| PSP: cơ chế, giới hạn, thay đổi ở 2025 | M5 |
| OPPO | M6 |
| Forced plan không bảo đảm, lý do thất bại, `plan_type` | M7 |
| Forcing thất bại thì tối ưu thường | M8 |
| Level tối thiểu của các tính năng IQP | M9 |
| Tính năng mới 2025: ABORT_QUERY_EXECUTION, secondary Query Store | M10 |
| `LAST_QUERY_PLAN_STATS`, `PARAMETER_SNIFFING`, `OPTIMIZE_FOR_AD_HOC_WORKLOADS`, `OPTIMIZED_SP_EXECUTESQL` | M11 |
| Query Store hints | M12 |
| Ngưỡng và kiểm chứng của automatic plan correction | M13 |
| Lưu bền feedback cần Query Store | M14 |
| Mặc định của JDBC driver | M15 |

- **M1** https://learn.microsoft.com/en-us/sql/relational-databases/performance/monitoring-performance-by-using-the-query-store
- **M2** https://learn.microsoft.com/en-us/sql/relational-databases/performance/how-query-store-collects-data
- **M3** https://learn.microsoft.com/en-us/sql/relational-databases/query-processing-architecture-guide
- **M4** https://learn.microsoft.com/en-us/sql/t-sql/statements/alter-database-transact-sql-set-options
- **M5** https://learn.microsoft.com/en-us/sql/relational-databases/performance/parameter-sensitive-plan-optimization
- **M6** https://learn.microsoft.com/en-us/sql/relational-databases/performance/optional-parameter-optimization
- **M7** https://learn.microsoft.com/sql/relational-databases/system-catalog-views/sys-query-store-plan-transact-sql
- **M8** https://learn.microsoft.com/sql/relational-databases/system-stored-procedures/sp-query-store-force-plan-transact-sql
- **M9** https://learn.microsoft.com/en-us/sql/relational-databases/performance/intelligent-query-processing
- **M10** https://learn.microsoft.com/en-us/sql/sql-server/what-s-new-in-sql-server-2025
- **M11** https://learn.microsoft.com/en-us/sql/t-sql/statements/alter-database-scoped-configuration-transact-sql
- **M12** https://learn.microsoft.com/en-us/sql/relational-databases/performance/query-store-hints
- **M13** https://learn.microsoft.com/en-us/sql/relational-databases/automatic-tuning/automatic-tuning
- **M14** https://learn.microsoft.com/en-us/sql/relational-databases/performance/intelligent-query-processing-memory-grant-feedback
- **M15** https://learn.microsoft.com/en-us/sql/connect/jdbc/setting-the-connection-properties

> Lưu ý trung thực: (1) **Không lab nào đã chạy** vì không có SQL Server. (2) Các điểm ◇ chưa đối chiếu tài liệu trong đợt này: compatibility level không tự nâng khi nâng engine; PostgreSQL cache plan theo backend; `ARITHABORT` mặc định của SSMS so với driver; hành vi `OPTIMIZE FOR (@p = giá trị)`; `ParameterCompiledValue`/`ParameterRuntimeValue`; cách lọc theo `set_options`; chi tiết độ ưu tiên kiểu và collation ở mục 8.3. (3) Ước lượng `k × h > P` là mô hình đơn giản hoá của tác giả, không phải công thức cost của optimizer. (4) Tôi đọc tài liệu qua công cụ tóm tắt; trước khi dựa vào một con số cho quyết định production, hãy mở lại trang nguồn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
