---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, sql-plan-management, sql-plan-baseline, sql-profile, sql-patch, adaptive-plan, optimizer, plan-stability, learning]
aliases: [Oracle SPM, SQL Plan Management, SQL plan baseline, Oracle SQL profile, Oracle SQL patch, adaptive plan, plan regression]
---

# REL-ORA-09 — Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan

> **Bài này dành cho ai?** Bạn đã gặp cảnh một câu SQL đổi plan sau một đêm và cần công cụ giữ nó yên mà không sửa mã, đồng thời không đóng băng hệ thống ở quá khứ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Dựng trên [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] (optimizer, plan) và [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing]] (cursor, ACS).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao một plan vừa được optimizer chọn lại có thể không được chạy?
> 2. "Enabled", "accepted", "fixed" khác nhau thế nào?
> 3. Khi mọi plan trong baseline đều không dựng lại được thì chuyện gì xảy ra?
> 4. SQL profile khác baseline ở chỗ nào về cơ chế, không chỉ về tên?
> 5. Adaptive plan đổi kiểu join lúc nào, và lần chạy thứ hai có đổi lại được không?
> 6. Trên Standard Edition 2, bạn được dùng những gì?

> [!summary] TL;DR (8 dòng)
> 1. **SQL plan baseline** là danh sách plan được phép. Plan mới được ghi lại nhưng chưa chạy cho tới khi được chấp nhận.
> 2. **Capture** tự động mặc định tắt; **sử dụng** baseline mặc định bật.
> 3. **Evolve** kiểm chứng plan chưa accepted; nạp tay từ cursor cache/AWR thì accepted ngay, không kiểm chứng.
> 4. Không dựng lại được plan accepted nào thì optimizer dùng plan chi phí thấp nhất, **không báo lỗi**.
> 5. **SQL profile** là statistics phụ trợ cho một câu, sửa ước lượng chứ không ghim plan. **SQL patch** gắn hint vào câu lệnh.
> 6. **Adaptive plan** chọn nhánh join trong lần chạy đầu rồi chốt vào child cursor.
> 7. Baseline, profile, patch đều khớp theo **signature** của văn bản SQL.
> 8. SE2 chỉ cho một baseline mỗi câu và không có evolve; SQL profile từ Tuning Advisor cần Tuning Pack.

---

## 0. Ẩn dụ: danh sách tuyến đường được duyệt

Công ty giao hàng cho phần mềm tự đề xuất tuyến. Muốn khỏi bất ngờ, điều hành giữ **danh sách tuyến đã duyệt**. Phần mềm đề xuất tuyến mới thì ghi vào sổ chờ, hôm nay xe vẫn đi tuyến đã duyệt; ai đó chạy thử tuyến mới, thấy tốt hơn thì duyệt. Nhưng nếu cây cầu trên mọi tuyến đã duyệt bị phá (index bị drop), tài xế đành đi tuyến phần mềm đề xuất. Còn "hiệu chỉnh bản đồ kẹt xe" (profile) không chỉ định tuyến nào, chỉ làm phần mềm ước lượng đúng hơn.

---

## 1. Phạm vi phiên bản và giấy phép

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Theo tài liệu **Oracle AI Database 26ai**: *SQL Tuning Guide*, *PL/SQL Packages and Types Reference*, *Reference*, *Licensing Information*.
> - Mặc định: `OPTIMIZER_CAPTURE_SQL_PLAN_BASELINES = FALSE`, `OPTIMIZER_USE_SQL_PLAN_BASELINES = TRUE`, `OPTIMIZER_ADAPTIVE_PLANS = TRUE`, `OPTIMIZER_ADAPTIVE_STATISTICS = FALSE`, `OPTIMIZER_ADAPTIVE_REPORTING_ONLY = FALSE`. [S2][T2]

| Tính năng | SE2 | EE | Ghi chú |
|---|---|---|---|
| SQL Plan Management | Có, hạn chế | Có | Không cần Diagnostics/Tuning Pack. SE2: **một** baseline mỗi câu, không evolve, không `CONFIGURE`, không nạp từ AWR/SQL tuning set, không tự purge |
| Automatic SQL Plan Management | Không | Có | |
| Adaptive execution plans | Không | Có | |
| Tuning Pack (SQL Tuning Advisor, profile do nó tạo) | Không | Tính phí thêm | Kèm yêu cầu Diagnostics Pack |

Nguồn: [L1].

---

## 2. Vấn đề cần giải

Plan là hàm của nhiều thứ: statistics, giá trị bind được peek, tham số, phiên bản optimizer, index hiện có. Đổi bất kỳ thứ nào, lần hard parse kế tiếp có thể ra plan khác (xem REL-ORA-08). Phần lớn thay đổi là tốt; rủi ro nằm ở số ít câu quan trọng bị xấu đi đột ngột. Ba công cụ can thiệp ở ba chỗ khác nhau:

![[Database-Mastery/assets/dbm-rel-ora-09-ba-can-thiep.svg]]

---

## 3. SQL Plan Management

### 3.1 Cái được lưu và ở đâu

**SQL Management Base (SMB)** nằm trong tablespace `SYSAUX`, chứa SQL statement log, plan history (trong đó có baseline), SQL profile và SQL patch. `SYSAUX` không dùng được thì SPM và tuning không hoạt động. Dữ liệu của PDB nằm trong chính PDB đó và đi theo khi unplug. [S1]

- **Statement log** chỉ giữ signature, một dạng băm của văn bản đã chuẩn hoá; signature xuất hiện lần hai chứng tỏ câu lệnh lặp lại. [S1]
- **Plan history** là mọi plan đã capture; **baseline** là phần **accepted** của nó. Mỗi plan được lưu kèm *outline*, tức một bộ hint đủ để dựng lại plan, cùng giá trị bind và môi trường optimizer. [S1]

Điểm cần khắc sâu: baseline **không lưu plan để phát lại**. Nó lưu công thức (hint); mỗi lần hard parse, optimizer phải **dựng lại** plan từ công thức trên schema hiện tại.

| Thuộc tính | Nghĩa |
|---|---|
| `ENABLED` | Được đưa vào xem xét. Plan accepted mà disabled vẫn không được dùng |
| `ACCEPTED` | Đã được phép chạy |
| `FIXED` | Được ưu tiên: khi có fixed plan thì chỉ chọn trong fixed; baseline đó không evolve |
| `AUTOPURGE` | Bị xoá nếu lâu không dùng |

Nguồn: [S1][P1].

### 3.2 Chọn plan lúc hard parse

![[Database-Mastery/assets/dbm-rel-ora-09-chon-plan-baseline.svg]]

Optimizer vẫn sinh plan chi phí thấp nhất như thường. Nếu plan đó nằm trong baseline thì chạy. Nếu không, nó được thêm vào history ở trạng thái chưa accepted, và optimizer lấy plan **fixed** rẻ nhất nếu có, nếu không thì plan baseline rẻ nhất; chỉ khi **không** plan baseline nào dựng lại được mới dùng plan vừa sinh. [S1]

Hệ quả: với câu có baseline, hard parse làm nhiều việc hơn (tối ưu rồi còn dựng lại plan trong baseline). Vì vậy baseline không phải công cụ giảm parse.

### 3.3 Đưa plan vào baseline

**Capture tự động** (`OPTIMIZER_CAPTURE_SQL_PLAN_BASELINES = TRUE`): áp cho câu lặp lại (chạy ít nhất hai lần). Plan đầu tiên trở thành accepted, các plan sau chờ kiểm chứng. Mặc định bỏ qua `CREATE TABLE` không `AS SELECT`, `DROP TABLE`, `INSERT … VALUES`. Lọc bằng `DBMS_SPM.CONFIGURE` theo SQL text, parsing schema, module, action. [S1][S2]

**Nạp tay**: từ cursor cache, AWR, SQL tuning set, staging table hoặc stored outline. Plan nạp tay **accepted ngay, không kiểm chứng hiệu năng**. [S1]

```sql
VARIABLE n NUMBER
EXEC :n := DBMS_SPM.LOAD_PLANS_FROM_CURSOR_CACHE(sql_id => :id, plan_hash_value => :phv);

SELECT sql_handle, plan_name, origin, enabled, accepted, fixed
FROM   dba_sql_plan_baselines
WHERE  signature = (SELECT exact_matching_signature FROM v$sql
                    WHERE sql_id = :id AND ROWNUM = 1);
```

Cột `SIGNATURE` của view baseline trong truy vấn trên là kiến thức nền ◇; `EXACT_MATCHING_SIGNATURE` được mô tả là chữ ký của văn bản đã bỏ khoảng trắng thừa và viết hoa phần không phải literal. [V2]

### 3.4 Chiêu chuyển plan "đã hint" sang câu gốc

Không sửa được mã nhưng biết hint đúng: chạy bản **có hint** để plan tốt xuất hiện trong cursor cache, rồi nạp plan đó vào baseline của câu **gốc**. `LOAD_PLANS_FROM_CURSOR_CACHE` có overload nhận `sql_id` + `plan_hash_value` của bản hint cùng `sql_handle` (baseline đã có) hoặc `sql_text` của câu gốc (tạo nếu chưa có). [P1]

```sql
EXEC :n := DBMS_SPM.LOAD_PLANS_FROM_CURSOR_CACHE( -
  sql_id => :hinted_sql_id, plan_hash_value => :hinted_phv, sql_handle => :orig_handle);
```

Sau đó kiểm tra plan cũ xấu trong baseline: hoặc `ALTER_SQL_PLAN_BASELINE(… 'enabled','NO')`, hoặc drop. [P1] Plan chỉ tái dựng được trên câu gốc nếu hint tương ứng với các query block và object của câu gốc ◇.

### 3.5 Evolution: cho plan mới cơ hội

Evolve có hai bước: **kiểm chứng** (plan chưa accepted phải chạy không kém plan đã accepted) và **thêm vào** baseline. [S1]

- Task `SYS_AUTO_SPM_EVOLVE_TASK` chạy hằng ngày trong maintenance window. [S1] Task tự động có giới hạn thời gian 3600 giây; `accept_plans` mặc định `true`, đặt `false` thì chỉ báo cáo. [P1]
- Chạy tay bằng `CREATE_EVOLVE_TASK`, `EXECUTE_EVOLVE_TASK`, `REPORT_EVOLVE_TASK`, `ACCEPT_SQL_PLAN_BASELINE`. `force => TRUE` chấp nhận cả plan advisor không khuyến nghị. [P1]
- Tài liệu chỉ nói plan được nhận khi cho thấy cải thiện đủ lớn, không nêu hệ số trong trang tôi đọc. [P1]

**Automatic SPM** (`DBMS_SPM.CONFIGURE('AUTO_SPM_EVOLVE_TASK', …)`, mặc định `OFF`) có hai kiểu [S1][S2]:

| Giá trị | Cách làm |
|---|---|
| `ON` (background verification) | Tác vụ tần suất cao soi AWR và automatic SQL tuning set, tìm plan thay thế cho câu tốn tài nguyên, chạy thử, rồi ép plan tốt nhất bằng baseline |
| `AUTO` (real-time) | Phát hiện đổi plan ở foreground; cuối lần thực thi so plan mới với plan rẻ nhất trước đó rồi nhận hoặc loại |

Real-time kiểm chứng **sau** khi plan mới đã chạy một lần: nó rút ngắn thời gian chịu đựng, không ngăn được lần chạy đầu. ◇ (suy ra từ mô tả trên)

### 3.6 Vòng đời SMB

`SPACE_BUDGET_PERCENT` mặc định 10% của `SYSAUX` (1–50); `PLAN_RETENTION_WEEKS` mặc định 53 (5–523). Tác vụ hằng tuần xoá plan lâu không dùng theo `LAST_EXECUTED`; vượt ngân sách thì ghi cảnh báo vào alert log. [S2]

---

## 4. SQL profile và SQL patch

### 4.1 SQL profile

Là **statistics phụ trợ cho một câu lệnh**: chủ yếu các hệ số hiệu chỉnh cardinality cho từng phần của `WHERE`, có thể thêm cài đặt bù statistics thiếu hoặc cũ. Optimizer kết hợp chúng với môi trường hiện tại; nó **không ghim plan**, nên statistics hay dữ liệu đổi thì plan vẫn đổi theo. [S3]

- Phải *accept* mới có hiệu lực. [S3]
- `CATEGORY` so với tham số `SQLTUNE_CATEGORY` của phiên: cho phép thử profile trong phiên test rồi mới chuyển về `DEFAULT`. [S3]
- `force_match => TRUE` khớp cả các câu chỉ khác literal; không áp dụng khi câu trộn literal với bind. [S3]
- Không ràng buộc chặt với baseline: khi baseline có nhiều plan, profile giúp chọn plan rẻ nhất. [S3]

Đánh đổi: hệ số hiệu chỉnh là **tương đối so với ước lượng tại thời điểm tạo**. Dữ liệu đổi nhiều thì hệ số cũ có thể đẩy ước lượng sai thêm. ◇ Tài liệu cũng lưu ý nội dung profile có thể lỗi thời. [S3]

### 4.2 SQL patch

Patch gắn một chuỗi hint vào câu lệnh; bình thường do SQL Repair Advisor tạo để né lỗi biên dịch hay thực thi, nhưng tạo tay được. [P2]

```sql
DECLARE p VARCHAR2(128);
BEGIN
  p := DBMS_SQLDIAG.CREATE_SQL_PATCH(
         sql_id    => :id,
         hint_text => 'INDEX(@"SEL$1" "O"@"SEL$1" ("ORDERS"."STATUS"))',
         name      => 'patch_orders_status');
END;
/
-- kiểm chứng và gỡ
SELECT sql_patch, sql_profile, sql_plan_baseline FROM v$sql WHERE sql_id = :id;
EXEC DBMS_SQLDIAG.DROP_SQL_PATCH('patch_orders_status')
```

Chuỗi hint theo cú pháp query block là ví dụ ◇. Ba cột `SQL_PATCH`, `SQL_PROFILE`, `SQL_PLAN_BASELINE` của `V$SQL` cho biết cái nào đang tác động. [V2] Hint sai cú pháp không gây lỗi mà bị bỏ qua, kể cả các hint đứng sau nó trong cùng block; xem hint report của `DBMS_XPLAN`. [S4]

### 4.3 Chọn công cụ

| Tình huống | Công cụ | Lý do |
|---|---|---|
| Plan tốt đã biết, muốn giữ | Baseline | Chỉ plan đó được chạy |
| Ước lượng sai do tương quan, dữ liệu vẫn biến động | Profile (hoặc extended statistics) | Sửa đầu vào, không ghim đầu ra |
| Cần một hint cụ thể, không sửa được mã, ví dụ tắt một phép biến đổi gây lỗi | Patch | Hint đi thẳng vào tối ưu |
| Trước khi nâng cấp phiên bản | Capture baseline | Plan mới sau nâng cấp phải chờ kiểm chứng |

Oracle khuyên dùng SPM thay vì hạ `OPTIMIZER_FEATURES_ENABLE` để né hồi quy plan. [S4]

---

## 5. Adaptive plan và adaptive statistics

![[Database-Mastery/assets/dbm-rel-ora-09-adaptive-plan.svg]]

**Adaptive plan** chèn *statistics collector* tại điểm quyết định. Collector đệm hàng tới một ngưỡng nội bộ: ít hàng thì nested loops, nhiều thì hash join. Sau lần chạy đầu nó thôi đếm, plan cuối được lưu vào child cursor và dùng lại cho tới khi cursor bị đẩy ra hoặc bị tính năng khác (ACS, statistics feedback) làm mất hiệu lực. [T2] Cùng cơ chế dùng cho cách phân phối song song (hybrid hash chuyển sang broadcast khi số hàng dưới 2 × DOP) và bỏ bớt bitmap index trong star transformation. [T2]

Trong `DBMS_XPLAN` với format `+ADAPTIVE`, các hàng có dấu `-` là nhánh không chạy. [T2]

**Adaptive statistics** (tắt mặc định) gồm SQL plan directive, statistics feedback cho join và adaptive dynamic sampling. *Statistics feedback* so ước lượng với thực tế sau lần chạy đầu, lưu số đã sửa để lần sau tối ưu lại và có thể tạo directive. *SQL plan directive* là ghi chú bền trong `SYSAUX`, áp cho biểu thức truy vấn nên ảnh hưởng cả câu khác giống nhau. [T2]

Hệ quả: **lần chạy thứ hai có thể dùng plan khác lần đầu** dù không ai đổi gì. `V$SQL.IS_REOPTIMIZABLE = Y` báo lần kế sẽ tối ưu lại. [V2] Ghi chú `statistics feedback used for this statement` trong plan là dấu vết. [T2]

`OPTIMIZER_ADAPTIVE_REPORTING_ONLY = TRUE` là chế độ chỉ báo cáo; mặc định `FALSE`. [T2]

So với PostgreSQL ◇: không có cơ chế baseline, profile hay đổi kiểu join giữa chừng trong lõi; ổn định plan thường dựa vào thống kê, tham số `plan_cache_mode`, viết lại truy vấn hoặc extension như `pg_hint_plan`.

---

## 6. Những vấn đề hóc búa

### 6.1 Baseline "im lặng mất tác dụng"

**Hiện tượng.** Câu đã ghim plan bỗng đổi plan, baseline vẫn hiện `ENABLED = YES, ACCEPTED = YES`.
**Cơ chế.** Plan được dựng lại từ hint. Index bị drop, đổi tên hoặc cột đổi thì không dựng lại được, optimizer dùng plan chi phí thấp nhất. [S1] Không có lỗi.
**Đo.** `V$SQL.SQL_PLAN_BASELINE` rỗng dù baseline tồn tại [V2]; `DBMS_XPLAN.DISPLAY_SQL_PLAN_BASELINE` [S1].
**Xử lý.** Sau mọi DDL về index trên bảng có baseline, chạy lại các câu đó và đối chiếu `plan_hash_value`. Đưa danh sách index được baseline tham chiếu vào checklist review DDL. SPM không chữa được thay đổi không đảo ngược như drop index. [S1]

### 6.2 Baseline đóng băng quá khứ

**Hiện tượng.** Đã thêm index tốt hơn nhiều, câu lệnh vẫn đi đường cũ.
**Cơ chế.** Plan dùng index mới được ghi vào history nhưng chưa accepted; nếu có fixed plan thì plan mới còn không dùng được cho tới khi được đánh dấu fixed. [S1]
**Đo.** Đếm plan `ACCEPTED = 'NO'` theo `sql_handle`.
**Xử lý.** Evolve có kiểm chứng; xem lại mọi `FIXED = YES` định kỳ; không fixed "cho chắc".

### 6.3 Một baseline, nhiều lớp giá trị bind

**Hiện tượng.** Ghim plan index cho câu lọc theo trạng thái; giá trị phổ biến giờ chạy rất chậm.
**Cơ chế.** Baseline chỉ có một plan accepted thì mọi giá trị bind đều nhận plan đó; ACS không thể đưa ra plan ngoài danh sách.
**Xử lý.** Accept **cả hai** plan (index và full scan); tài liệu nêu đúng tình huống một câu chạy tốt với nhiều plan tuỳ bind là lý do cần evolve. [S1] Việc chọn plan nào theo selectivity khi cả hai accepted dựa trên chi phí với giá trị peek và ACS ◇. Trên SE2 chỉ được một baseline nên phải tách thành hai câu SQL. [L1]

### 6.4 Signature không khớp

**Hiện tượng.** Deploy xong, baseline/profile không còn tác dụng.
**Cơ chế.** Khớp theo signature của văn bản chuẩn hoá: chỉ khác hoa thường và khoảng trắng thì vẫn khớp; thêm cột, đổi alias, đổi literal, đổi số phần tử `IN` thì là câu khác. [V2][S3] ORM sinh alias và thứ tự cột theo phiên bản thư viện là nguồn hay gặp ◇. Comment cũng là một phần văn bản ◇.
**Đo.** So `exact_matching_signature` của câu đang chạy với signature của baseline.
**Xử lý.** Giữ ổn định SQL của các câu sống còn (native query viết tay); sau nâng cấp Hibernate, kiểm lại danh sách baseline không còn được dùng. Với literal, profile có `force_match`; baseline thì khớp chính xác ◇.

### 6.5 Plan đổi giữa lần 1 và lần 2

**Hiện tượng.** Báo cáo chạy nhanh lần đầu, chậm từ lần hai (hoặc ngược lại).
**Cơ chế.** Statistics feedback hoặc adaptive plan: lần đầu quan sát, lần sau dùng ước lượng đã sửa; ước lượng sửa theo một bộ bind không đại diện cho bộ khác. [T2] (phần bind ◇)
**Đo.** Nhiều child cho cùng `sql_id`; `USE_FEEDBACK_STATS = Y` trong `V$SQL_SHARED_CURSOR`; note trong plan. [T2]
**Xử lý.** Sửa nguồn ước lượng (extended statistics) để feedback không còn cần thiết; nếu phải chặn thì ghim baseline. Đừng tắt `OPTIMIZER_ADAPTIVE_PLANS` toàn hệ thống vì một câu.

### 6.6 Nâng cấp phiên bản

**Hiện tượng.** Sau nâng cấp, vài câu nhỏ tần suất cao đổi plan và kéo sập CPU.
**Cơ chế.** `OPTIMIZER_FEATURES_ENABLE` và hành vi mới của optimizer thay đổi lựa chọn. [S4]
**Xử lý.** Trước nâng cấp capture plan hiện tại (cursor cache, SQL tuning set hoặc AWR) và nạp làm baseline; sau nâng cấp, plan mới xuất hiện ở trạng thái chưa accepted để evolve dần. [S1] Nhớ rằng nạp từ AWR cần Diagnostics Pack ◇ dù SPM không cần [L1], và không có trên SE2 [L1].

---

## 7. Phòng thí nghiệm

> [!warning] CHƯA được chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng theo tài liệu. Cần Enterprise Edition hoặc Free cho evolve, quyền `ADMINISTER SQL MANAGEMENT OBJECT` và quyền đọc `V$`.

**Lab 1 — Ghim plan rồi thêm index.**

```sql
CREATE TABLE o AS SELECT level id, MOD(level,100) cust, RPAD('x',100) pad
FROM dual CONNECT BY level <= 200000;
EXEC DBMS_STATS.GATHER_TABLE_STATS(user,'O')
SELECT /* spm */ COUNT(pad) FROM o WHERE cust = :c;           -- full scan
-- lấy sql_id, phv từ v$sql rồi:
EXEC :n := DBMS_SPM.LOAD_PLANS_FROM_CURSOR_CACHE(sql_id => :id, plan_hash_value => :phv);
CREATE INDEX o_cust ON o(cust, pad);
ALTER SYSTEM FLUSH SHARED_POOL;                                -- chỉ trên máy lab
SELECT /* spm */ COUNT(pad) FROM o WHERE cust = :c;
SELECT plan_name, accepted, fixed FROM dba_sql_plan_baselines ORDER BY created;
```

Kỳ vọng: vẫn chạy full scan; xuất hiện plan thứ hai `ACCEPTED = NO`.

**Lab 2 — Evolve.**

```sql
VARIABLE t VARCHAR2(128)
VARIABLE e VARCHAR2(128)
EXEC :t := DBMS_SPM.CREATE_EVOLVE_TASK(sql_handle => :h);
EXEC :e := DBMS_SPM.EXECUTE_EVOLVE_TASK(task_name => :t);
SELECT DBMS_SPM.REPORT_EVOLVE_TASK(task_name => :t) FROM dual;
```

Kỳ vọng: báo cáo so hai plan; nếu plan index tốt hơn đủ nhiều thì được accept (theo `accept_plans`) hoặc được khuyến nghị.

**Lab 3 — Baseline không dựng lại được.** Drop `o_cust` sau khi accept plan index, giữ lại chỉ plan index (disable plan full scan), chạy lại câu lệnh. Kỳ vọng: không lỗi, plan full scan chạy, `V$SQL.SQL_PLAN_BASELINE` rỗng.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Baseline ép đúng một plan"
> Nó là danh sách được phép, có thể nhiều plan; chỉ một plan thì mới thành ép.

> [!question]- "Capture bật sẵn nên đã được bảo vệ"
> Capture mặc định **tắt**; chỉ việc sử dụng baseline bật sẵn. [S2]

> [!question]- "SQL profile ghim plan"
> Nó sửa ước lượng; plan vẫn thay đổi khi môi trường đổi. [S3]

> [!question]- "Plan nạp tay đã được kiểm chứng"
> Không, accepted ngay. [S1] Nạp nhầm plan xấu là ép plan xấu.

> [!question]- "Adaptive plan tự đổi lại mỗi lần chạy"
> Chỉ quyết định ở lần đầu rồi chốt. [T2]

> [!question]- "Plan hash giống nhau là hiệu năng giống nhau"
> Cùng hình dạng nhưng số hàng theo từng bind có thể chênh hàng nghìn lần.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Baseline có plan A (accepted), B (accepted, fixed). Optimizer sinh plan C. Plan nào chạy?
> B nếu dựng lại được; C được thêm vào history, chưa accepted (theo mô tả fixed plan, plan mới chưa dùng được cho tới khi được đánh dấu fixed).

> [!question]- Câu 2. Vì sao baseline "mất tác dụng" không sinh lỗi?
> Thiết kế ưu tiên câu lệnh vẫn chạy: không dựng lại được plan accepted thì dùng plan chi phí thấp nhất.

> [!question]- Câu 3. Khi nào chọn profile thay vì baseline?
> Khi gốc là ước lượng sai và dữ liệu còn biến động, muốn optimizer vẫn tự do đổi plan.

> [!question]- Câu 4. Bạn muốn thử profile mới trên production mà không ảnh hưởng người dùng?
> Đổi `CATEGORY` sang `TEST`, đặt `SQLTUNE_CATEGORY = 'TEST'` chỉ trong phiên thử. [S3]

> [!question]- Câu 5. SE2 cần giữ plan cho câu có hai lớp bind. Làm gì?
> Không giữ được hai baseline cho một câu; tách thành hai văn bản SQL, mỗi câu một baseline.

---

## 10. Checklist

- [ ] Biết edition và pack mình có trước khi dùng AWR, ASH, Tuning Advisor.
- [ ] Có danh sách câu sống còn và baseline tương ứng, kèm người chịu trách nhiệm.
- [ ] Theo dõi plan `ACCEPTED = NO` tồn đọng và evolve định kỳ.
- [ ] Mọi `FIXED = YES` có lý do ghi lại và ngày xem lại.
- [ ] DDL index được đối chiếu với baseline.
- [ ] Sau nâng cấp ORM hoặc đổi SQL, kiểm baseline nào không còn được dùng.
- [ ] Theo dõi dung lượng `SYSAUX`.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Thành phần SPM, SMB, capture, chọn plan, evolve, automatic SPM, fixed/enabled, khác biệt với profile | S1 |
| Tham số mặc định, `AUTO_SPM_EVOLVE_TASK`, filter, nạp từ AWR/cursor cache, ngân sách và retention | S2 |
| SQL profile: nội dung, category, force match, quan hệ với baseline | S3 |
| Hint bị bỏ qua, hint report, khuyên dùng SPM thay hạ `OPTIMIZER_FEATURES_ENABLE` | S4 |
| Tham số evolve task, `LOAD_PLANS_FROM_CURSOR_CACHE`, `ALTER_SQL_PLAN_BASELINE` | P1 |
| SQL patch và cú pháp | P2 |
| Adaptive plan, adaptive statistics, directive | T2 |
| Cột `V$SQL` | V2 |
| Giấy phép theo edition | L1 |

### Danh mục nguồn

- **S1** — SQL Tuning Guide 26ai, *Overview of SQL Plan Management*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/overview-of-sql-plan-management.html
- **S2** — SQL Tuning Guide, *Managing SQL Plan Baselines*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/managing-sql-plan-baselines.html
- **S3** — SQL Tuning Guide, *Managing SQL Profiles*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/managing-sql-profiles.html
- **S4** — SQL Tuning Guide, *Influencing the Optimizer*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/influencing-the-optimizer.html
- **T2** — SQL Tuning Guide, *Query Optimizer Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/query-optimizer-concepts.html
- **P1** — PL/SQL Packages Reference 26ai, `DBMS_SPM`: https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_SPM.html
- **P2** — PL/SQL Packages Reference, `DBMS_SQLDIAG`: https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_SQLDIAG.html
- **V2** — Database Reference, `V$SQL`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/V-SQL.html
- **L1** — *Licensing Information* 26ai: https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) ◇: cột `SIGNATURE` trong truy vấn `dba_sql_plan_baselines`; điều kiện tái dựng plan từ bản hint; chuỗi hint ví dụ; nhận xét về real-time SPM; hệ số profile lỗi thời; cách chọn giữa nhiều plan accepted theo bind; ORM và comment làm đổi signature; baseline không force-match; yêu cầu Diagnostics Pack khi nạp từ AWR; so sánh PostgreSQL. (3) Nhiều trang tài liệu dài chỉ được đọc qua bản trích theo câu hỏi. (4) Tôi không tìm thấy hệ số cải thiện tối thiểu để evolve nhận plan trong trang đã đọc nên không nêu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
