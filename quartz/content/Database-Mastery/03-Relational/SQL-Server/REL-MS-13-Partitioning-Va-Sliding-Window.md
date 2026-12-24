---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, sql-server, partitioning, sliding-window, partition-switch, partition-elimination]
aliases: [SQL Server partitioning, SQL Server sliding window, partition switching, partition function, partition scheme]
---

# REL-MS-13 — SQL Server: partitioning và sliding window

> **Bài này dành cho ai?** Bạn biết declarative partitioning của PostgreSQL và cần hiểu SQL Server làm khác thế nào: partition được biểu diễn ra sao, vì sao `SWITCH` chạy tức thì mà vẫn có thể treo cả hệ thống, và vì sao một `SPLIT` đặt sai chỗ biến thành một đợt ghi log khổng lồ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track SQL Server.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Partition function, partition scheme và aligned index liên hệ với nhau thế nào?
> 2. `RANGE LEFT` và `RANGE RIGHT` đặt giá trị biên vào đâu, và chọn sai thì hỏng gì?
> 3. Vì sao bảng partition có thể làm truy vấn điểm **chậm hơn** bảng thường?
> 4. `SWITCH` cần những điều kiện gì để chỉ là thao tác metadata?
> 5. Vì sao `SPLIT`/`MERGE` trên partition có dữ liệu lại nguy hiểm?
> 6. Muốn khoá duy nhất toàn bảng theo `order_id` mà vẫn `SWITCH` được thì sao?

> [!summary] TL;DR (7 dòng)
> 1. Partition là **chia ngang một bảng/index thành nhiều rowset** (mỗi rowset một heap hoặc B-tree riêng) theo đúng **một cột**, tối đa 15.000 partition.
> 2. Query processor nhìn bảng partition như một index ghép có `PartitionID` đứng đầu; nhờ đó có *partition elimination* và *partition skip scan*.
> 3. Partitioning là công cụ **quản lý vòng đời dữ liệu** trước, công cụ tăng tốc truy vấn sau.
> 4. Index **aligned** là điều kiện để `SWITCH` và `TRUNCATE ... WITH (PARTITIONS)`; cái giá là khoá unique phải chứa cột partition.
> 5. `SWITCH` chỉ sửa metadata nhưng cần khoá `Sch-M`, nên phải tính tới hàng đợi khoá.
> 6. `SPLIT`/`MERGE` trên partition có dữ liệu có thể sinh log gấp nhiều lần và giữ khoá nặng.
> 7. Sliding window đúng cách: **luôn giữ partition rỗng ở hai đầu**, split trước khi dữ liệu tới.

---

## 0. Ẩn dụ: tủ hồ sơ nhiều ngăn kéo

| Ở phòng lưu trữ | Trong SQL Server |
|---|---|
| Quy tắc "hồ sơ tháng nào vào ngăn nào" | Partition function |
| Sơ đồ "ngăn nào đặt ở phòng nào" | Partition scheme (partition → filegroup) |
| Mỗi ngăn có mục lục riêng | Mỗi partition có B-tree riêng |
| Rút cả ngăn cũ ra, chỉ sửa nhãn trên tủ | `SWITCH PARTITION` |
| Muốn rút ngăn phải chờ mọi người rời tủ | Khoá `Sch-M` |
| Chia đôi một ngăn đang đầy: bốc từng tờ sang | `SPLIT` partition có dữ liệu |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản hiện hành là **SQL Server 2025**. [S9]
> - Từ SQL Server 2016 SP1, partitioning không còn bị giới hạn ở edition cao; tối đa **15.000** partition cho mỗi bảng hoặc index. [S1]
> - Trên Azure SQL Database mọi partition nằm ở filegroup `PRIMARY`. [S1]

---

## 2. Mô hình ba lớp: function → scheme → rowset

![[Database-Mastery/assets/dbm-rel-ms-13-01-anh-xa.svg]]

### 2.1 Partition function: một hàm từ giá trị sang số thứ tự

Function chỉ biết **kiểu dữ liệu** và **danh sách biên**. `n` biên tạo `n + 1` partition; partition đầu kéo tới giá trị nhỏ nhất của kiểu, partition cuối kéo tới giá trị lớn nhất. [S1][S3] Nó không thuộc schema nào và có thể được nhiều bảng dùng chung. [S1]

```sql
CREATE PARTITION FUNCTION pf_order_month (date)
AS RANGE RIGHT FOR VALUES ('20260901','20261001','20261101','20261201','20270101');

CREATE PARTITION SCHEME ps_order_month
AS PARTITION pf_order_month ALL TO ([PRIMARY]);

CREATE TABLE dbo.Orders (
    order_id    bigint        NOT NULL,
    order_date  date          NOT NULL,
    customer_id bigint        NOT NULL,
    total       decimal(18,2) NOT NULL,
    CONSTRAINT PK_Orders PRIMARY KEY CLUSTERED (order_date, order_id)
) ON ps_order_month (order_date);

CREATE INDEX IX_Orders_customer ON dbo.Orders (customer_id)
    ON ps_order_month (order_date);
```

Khác PostgreSQL ở điểm cơ bản: ở PostgreSQL mỗi partition là **một bảng thật** có tên, `CREATE`/`ATTACH`/`DETACH` được và có index riêng. Ở SQL Server chỉ có **một** đối tượng bảng; partition được gọi bằng **số thứ tự**, và số này **dịch chuyển** sau mỗi `SPLIT`/`MERGE`. ◇ (phần PostgreSQL là kiến thức nền). Script vận hành vì thế phải tính số partition bằng `$PARTITION` thay vì viết cứng.

```sql
SELECT $PARTITION.pf_order_month('20261015') AS partition_no;   -- kỳ vọng: 3
```

### 2.2 `RANGE LEFT` và `RANGE RIGHT`

Loại range quyết định **giá trị biên thuộc partition nào**: `LEFT` (mặc định) xếp biên vào partition bên trái, `RIGHT` xếp vào bên phải. [S1][S3]

| Biên `'2026-10-01'` | `2026-10-01` nằm ở |
|---|---|
| `RANGE LEFT` | partition **kết thúc** tại biên (cùng tháng 9) |
| `RANGE RIGHT` | partition **bắt đầu** tại biên (cùng tháng 10) |

Với cột thời gian, `RIGHT` tự nhiên hơn: nửa đêm đầu tháng nằm cùng các giờ còn lại của tháng đó. [S1] Dùng `LEFT` cho `datetime2` buộc bạn viết biên kiểu `23:59:59.9999999`, rất dễ sai độ chính xác.

Hai quy tắc phụ:

- **NULL** rơi vào partition trái nhất, trừ khi `NULL` được khai làm biên đầu với `RANGE RIGHT`. [S1][S3] Nên để cột partition `NOT NULL`.
- Viết biên ngày theo dạng `yyyymmdd`; literal `datetime` kiểu khác phụ thuộc ngôn ngữ session. [S3]

### 2.3 Cột partition

Chỉ **một** cột. Muốn ghép nhiều thuộc tính phải tạo computed column `PERSISTED`. Không dùng được `timestamp`, các kiểu `(max)`, `xml`, kiểu CLR hay alias. [S1]

### 2.4 Aligned index

Index **aligned** là index chia cùng cách với bảng: cùng kiểu dữ liệu, cùng số partition, cùng giá trị biên (không nhất thiết cùng một function). [S1] Hệ quả trực tiếp lên khoá:

| Loại index | Cột partition |
|---|---|
| Clustered **unique** | Phải khai tường minh trong khoá |
| Clustered không unique | Engine tự thêm vào khoá |
| Nonclustered **unique** | Phải nằm trong khoá |
| Nonclustered không unique | Engine tự thêm làm cột included |

[S1]

Index không aligned (ví dụ unique chỉ trên `order_id`) vẫn tạo được, nhưng nó chặn `SWITCH`. Với hơn 1.000 partition, tạo hay rebuild index không aligned không được hỗ trợ. [S1]

---

## 3. Query processor làm gì với bảng partition

### 3.1 `PartitionID` là cột dẫn đầu ẩn

Bên trong, bảng `T(a,b,c)` partition theo `a`, clustered theo `b`, được xử lý như một index trên `(PartitionID, b)`. [S2] Từ đó có hai kiểu truy cập:

- **Partition elimination**: predicate trên cột partition được đổi thành khoảng `PartitionID`, chỉ seek/scan các partition cần thiết.
- **Partition skip scan**: seek cấp một để chọn partition theo cột partition, rồi trong **từng** partition seek cấp hai theo khoá index. Chi phí bằng từng ấy lần seek riêng. [S2]

Trong XML plan, hai phần tử `SeekKeys` trong `SeekPredicateNew` là dấu hiệu skip scan; thuộc tính *Actual Partition Count* cho biết đã chạm bao nhiêu partition. [S2]

### 3.2 Chi phí khi không lọc theo cột partition

Một seek một hàng theo `customer_id` trên bảng 36 partition là **36 lần seek** vào 36 cây. Tài liệu nói thẳng partitioning hiếm khi tăng tốc OLTP có kiểu truy vấn này; `TOP`, `MIN`, `MAX` theo cột khác cũng phải xét mọi partition. [S1]

```text
Bảng thường:     1 cây, độ sâu 4            → ~4 page đọc
36 partition:    36 cây, độ sâu ~3 mỗi cây  → ~108 page đọc   (ước lượng minh hoạ)
```

### 3.3 Collocated join và song song

Hai bảng partition cùng cách, join theo cột partition, có thể được join **từng cặp partition**, tốn ít bộ nhớ và thời gian hơn. [S1][S2] Với truy vấn song song, query processor xác định partition cần đọc rồi phân worker thread cho chúng, thường chia gần đều. [S2] Dữ liệu lệch (tháng khuyến mãi gấp 10 lần) khiến worker của partition lớn trở thành đuôi chậm. ◇

### 3.4 Lock escalation theo partition

Mặc định `LOCK_ESCALATION = TABLE`: khi escalate, khoá lên mức bảng, dù bảng đã partition. Đặt `AUTO` cho phép escalate tới mức **HoBT** (một partition). [S4]

```sql
ALTER TABLE dbo.Orders SET (LOCK_ESCALATION = AUTO);
```

Đánh đổi: hai transaction mỗi bên đã giữ `X` trên một partition rồi cùng với sang partition của nhau sẽ **deadlock**, điều không xảy ra khi escalate cả bảng (khi đó một bên chỉ đơn giản là chờ). ◇

### 3.5 Thống kê

Khi tạo hoặc rebuild một index đã partition, thống kê được tạo bằng **lấy mẫu mặc định**, không phải quét toàn bộ như index thường. [S1] `STATISTICS ... INCREMENTAL = ON` cho phép lưu thống kê theo partition để cập nhật từng phần; không hỗ trợ cho index không aligned, filtered index, view và vài trường hợp khác. [S8] Optimizer vẫn ước lượng bằng histogram gộp cấp bảng chứ không bằng histogram riêng từng partition ◇, nên partitioning **không** làm ước lượng mịn hơn.

---

## 4. `SWITCH`: chuyển dữ liệu bằng cách đổi chủ sở hữu

`ALTER TABLE ... SWITCH` không chép hàng. Nó gán lại một khối dữ liệu từ bảng/partition này sang bảng/partition khác, theo ba hướng: bảng thường → partition, partition → partition, partition → bảng thường. [S4]

```sql
-- staging phải cùng cấu trúc, cùng index, cùng filegroup, và đang rỗng
ALTER TABLE dbo.Orders SWITCH PARTITION 2 TO dbo.Orders_Out;
```

### 4.1 Điều kiện

| Nhóm | Yêu cầu chính | Nguồn |
|---|---|---|
| Đích | Phải tồn tại và **rỗng** | [S4] |
| Filegroup | Nguồn, đích và index tương ứng cùng filegroup | [S4] |
| Cột | Cùng tên, thứ tự, kiểu, collation, nullability | [S7] |
| Index | Cùng clustered index; index nonclustered của đích phải có bản y hệt ở nguồn; tất cả aligned | [S4][S7] |
| Switch **vào** | Nguồn có `CHECK` chứng minh dữ liệu nằm trong biên của partition đích | [S7] |
| Foreign key | Không bảng nào khác có FK trỏ vào bảng **nguồn** | [S7] |
| Khác | Không full-text index; trigger DML không chạy | [S7] |

[S7] là trang tài liệu của bản 2008 R2; danh sách có thể đã bổ sung (indexed view, temporal, replication), hãy đối chiếu trên bản bạn dùng.

Điều kiện `CHECK` là mấu chốt khi nạp: engine **không đọc dữ liệu** để kiểm tra lúc switch, nó chỉ tin ràng buộc đã được xác thực trước đó.

```sql
ALTER TABLE dbo.Orders_In WITH CHECK ADD CONSTRAINT CK_Orders_In
  CHECK (order_date >= '20261201' AND order_date < '20270101');
ALTER TABLE dbo.Orders_In SWITCH TO dbo.Orders PARTITION 5;
```

Việc quét dữ liệu diễn ra ở bước `ADD CONSTRAINT`, trên staging, nơi không ai tranh khoá.

### 4.2 `TRUNCATE` một partition

Nếu chỉ cần xoá, không cần staging:

```sql
TRUNCATE TABLE dbo.Orders WITH (PARTITIONS (2));      -- hoặc (2, 4, 6 TO 8)
```

Yêu cầu bảng và index aligned. [S5] So với `DELETE`, `TRUNCATE` chỉ ghi log việc giải phóng page chứ không từng hàng, và luôn lấy `Sch-M` trên bảng. [S5]

---

## 5. `SPLIT`, `MERGE` và sliding window

### 5.1 Hai thao tác sửa function

- `SPLIT RANGE (v)`: thêm biên `v`, cắt một partition thành hai. Partition **mới** là phía mang biên `v`. [S6]
- `MERGE RANGE (v)`: bỏ biên `v`, gộp partition chứa biên đó vào hàng xóm. [S6]

Một câu lệnh sửa **mọi** bảng và index dùng chung function, trong một thao tác nguyên tử, **offline**. [S6] Trước `SPLIT`, mọi scheme dùng function phải có filegroup đánh dấu `NEXT USED`; sau mỗi lần split dấu này bị mất và phải đặt lại. [S6]

```sql
ALTER PARTITION SCHEME ps_order_month NEXT USED [PRIMARY];
ALTER PARTITION FUNCTION pf_order_month() SPLIT RANGE ('20270201');
```

Với columnstore, chỉ split được partition **rỗng**, và không merge được hai partition đều có dữ liệu. [S6]

### 5.2 Sliding window

![[Database-Mastery/assets/dbm-rel-ms-13-02-sliding-window.svg]]

Mục tiêu: giữ N tháng gần nhất, mỗi tháng bỏ tháng cũ và mở chỗ cho tháng mới, **không di chuyển hàng nào**. Tài liệu khuyên luôn giữ partition rỗng ở hai đầu và tránh split/merge partition có dữ liệu. [S6]

```sql
DECLARE @oldest date = '20260901', @next date = '20270201';

-- 1. Đưa tháng cũ ra (hoặc TRUNCATE nếu không cần lưu)
ALTER TABLE dbo.Orders SWITCH PARTITION 2 TO dbo.Orders_Out;
-- 2. Bỏ biên cũ: gộp hai partition rỗng
ALTER PARTITION FUNCTION pf_order_month() MERGE RANGE (@oldest);
-- 3. + 4. Mở biên mới ở đầu phải, khi partition cuối còn rỗng
ALTER PARTITION SCHEME ps_order_month NEXT USED [PRIMARY];
ALTER PARTITION FUNCTION pf_order_month() SPLIT RANGE (@next);
```

Job sản xuất nên **kiểm tra trước khi làm**: đếm hàng từ `sys.dm_db_partition_stats` cho partition sắp merge/split, khác 0 thì dừng và báo động.

```sql
SELECT p.partition_number, p.row_count
FROM sys.dm_db_partition_stats AS p
WHERE p.object_id = OBJECT_ID('dbo.Orders') AND p.index_id = 1
ORDER BY p.partition_number;
```

---

## 6. Những vấn đề hóc búa

### 6.1 `SWITCH` "tức thì" nhưng làm treo cả ứng dụng

**Hiện tượng.** Job dọn dữ liệu lúc đêm bình thường mất vài mili-giây; một hôm ứng dụng timeout hàng loạt đúng lúc job chạy.

**Cơ chế.** `ALTER TABLE` lấy `Sch-M` trên **cả** bảng nguồn và đích. [S4] Mọi truy vấn, kể cả dưới row versioning, đều cần `Sch-S` nên xung đột với `Sch-M`. [S10] Một báo cáo đang chạy 10 phút giữ `Sch-S`; `SWITCH` chờ nó; truy vấn mới xếp sau yêu cầu `Sch-M` đang chờ. Tài liệu cũng cảnh báo `SWITCH` ngăn transaction mới bắt đầu trong lúc chờ. [S4]

![[Database-Mastery/assets/dbm-rel-ms-13-03-khoa-switch.svg]]

**Cách hệ thống xử lý và giới hạn.** `WAIT_AT_LOW_PRIORITY` cho `SWITCH` chờ ở hàng ưu tiên thấp trong `MAX_DURATION` phút, sau đó theo `ABORT_AFTER_WAIT`: `NONE` (tiếp tục chờ ở ưu tiên thường), `SELF` (tự huỷ), `BLOCKERS` (kill transaction đang chặn). Không khai báo gì tương đương `MAX_DURATION = 0, NONE`. [S4]

```sql
ALTER TABLE dbo.Orders SWITCH PARTITION 2 TO dbo.Orders_Out
WITH (WAIT_AT_LOW_PRIORITY (MAX_DURATION = 2 MINUTES, ABORT_AFTER_WAIT = SELF));
```

Giới hạn: cú pháp này gắn với `SWITCH`; `TRUNCATE ... PARTITIONS` và `SPLIT`/`MERGE` không có mệnh đề tương ứng [S5][S6], nên hãy bọc chúng bằng `SET LOCK_TIMEOUT` và retry.

**Phát hiện.** `sys.dm_tran_locks` lọc `request_status <> 'GRANT'`, `sys.dm_exec_requests.blocking_session_id`, wait type `LCK_M_SCH_M` và `LCK_M_SCH_S`; Extended Events `ddl_with_wait_at_low_priority`. [S4]

**Thực tế.** `SELF` + retry là mặc định an toàn. `BLOCKERS` chỉ khi mất transaction bị kill là chấp nhận được.

### 6.2 `SPLIT` đúng vào partition đầy

**Hiện tượng.** Quên tạo biên cho tháng mới; dữ liệu dồn vào partition cuối (`≥ biên lớn nhất`). Khi split, câu lệnh chạy hàng giờ, log phình, ứng dụng bị chặn.

**Cơ chế.** Hàng thuộc phía partition mới phải được **xoá khỏi rowset cũ và chèn vào rowset mới** trên mọi index aligned. Tài liệu cảnh báo split/merge partition có dữ liệu có thể sinh log gấp tới bốn lần và khoá rất nặng. [S6] Rollback khi huỷ giữa chừng cũng tốn tương đương. ◇

**Phát hiện.** Cảnh báo khi partition cuối có `row_count > 0`, hoặc khi biên lớn nhất cách hiện tại dưới 2 chu kỳ:

```sql
SELECT MAX(CONVERT(date, value)) AS last_boundary
FROM sys.partition_range_values v
JOIN sys.partition_functions f ON f.function_id = v.function_id
WHERE f.name = 'pf_order_month';
```

**Xử lý khi đã lỡ.** Không có cách nào "miễn phí". Phương án ít rủi ro: tạo bảng mới với function đúng, chép dần theo lô, rồi đổi tên trong một cửa sổ ngắn [S6 nêu phương án bảng mới + `INSERT ... SELECT`]; hoặc split trong cửa sổ bảo trì với log đã cấp đủ.

### 6.3 Muốn unique toàn bảng mà vẫn switch được

**Hiện tượng.** Nghiệp vụ yêu cầu `order_id` duy nhất; khoá aligned bắt buộc là `(order_date, order_id)`, nên hai đơn cùng `order_id` khác ngày vẫn chèn được.

**Cơ chế.** Mỗi partition là một B-tree riêng. Kiểm tra trùng khi chèn chỉ nhìn **một** cây, nên khoá unique aligned chỉ cưỡng chế được nếu cột partition nằm trong khoá. [S1]

**Các lựa chọn.**

| Phương án | Được | Mất |
|---|---|---|
| Sinh id từ `SEQUENCE`, chấp nhận không có ràng buộc | Giữ `SWITCH` | Lỗi ứng dụng không bị chặn |
| Unique index không aligned trên `order_id` | Cưỡng chế thật | Không `SWITCH`/`TRUNCATE` partition khi index còn hoạt động [S1][S5] |
| Bảng khoá riêng `OrderKeys(order_id PRIMARY KEY)` | Cưỡng chế + giữ switch | Thêm một lần ghi; phải dọn theo vòng đời |
| Mã hoá thời gian vào id và partition theo id | Unique tự nhiên trong khoá | Biên theo id khó đọc, phụ thuộc bộ sinh id |

PostgreSQL có cùng giới hạn: unique constraint trên bảng partition phải chứa khoá partition. ◇

Lưu ý thêm: foreign key từ bảng khác trỏ vào bảng partition cũng chặn việc switch dữ liệu **ra** khỏi nó. [S7]

### 6.4 Partition elimination không xảy ra

**Hiện tượng.** Truy vấn "trong tháng 10" vẫn đọc mọi partition.

**Cơ chế và nguyên nhân thường gặp.** Elimination chỉ suy ra được khi predicate so sánh trực tiếp cột partition. Bọc cột trong hàm (`WHERE YEAR(order_date) = 2026`), hoặc truyền tham số kiểu có độ ưu tiên cao hơn cột khiến cột bị ép kiểu, đều làm mất khả năng này. ◇ (cùng nguyên lý SARGability).

```sql
-- xấu
WHERE CONVERT(varchar(7), order_date, 23) = '2026-10'
-- tốt: khoảng nửa mở trên chính cột
WHERE order_date >= '20261001' AND order_date < '20261101'
```

**Đo.** `SET STATISTICS XML ON`, xem *Actual Partition Count* và *Actual Partitions Accessed* trên toán tử seek/scan [S2]; `SET STATISTICS IO ON` để thấy *scan count*.

**Giới hạn còn lại.** Với truy vấn tham số hoá, partition cụ thể được xác định lúc chạy, nhưng plan và ước lượng số hàng là chung cho mọi giá trị; dữ liệu lệch giữa các tháng vẫn gây parameter sniffing. ◇

### 6.5 Quá nhiều partition

**Hiện tượng.** Partition theo ngày, giữ 5 năm: compile chậm, DDL và `DBCC CHECKDB` lâu, thỉnh thoảng lỗi thiếu bộ nhớ khi rebuild.

**Cơ chế.** Metadata, sort table khi build index (tối thiểu 40 page mỗi partition) và seek theo từng partition đều tăng tuyến tính. Với index không aligned, các sort table được dựng **đồng thời**. Tài liệu khuyên tránh vài trăm tới hàng nghìn partition nếu không thật cần, và tối thiểu 16 GB RAM khi số partition lớn. [S1]

**Xử lý.** Chọn hạt theo **đơn vị dọn dữ liệu** (xoá theo tháng thì partition theo tháng), không theo mong muốn truy vấn nhanh. Muốn nhanh hơn trong một tháng thì dùng index.

---

## 7. Phòng thí nghiệm

> [!warning] Chưa chạy
> Tôi **không chạy được SQL Server** trong môi trường viết bài. Mọi kết quả dưới đây là kỳ vọng theo tài liệu. Chạy trên instance thử (Developer edition), không chạy trên production.

### Lab 1 — Đếm partition bị chạm

Dùng DDL ở mục 2.1, nạp dữ liệu trải 5 tháng rồi so sánh:

```sql
SET STATISTICS IO, XML ON;
SELECT COUNT(*) FROM dbo.Orders WHERE order_date >= '20261001' AND order_date < '20261101';
SELECT COUNT(*) FROM dbo.Orders WHERE customer_id = 42;
```

Kỳ vọng: câu đầu chạm 1 partition; câu sau seek `IX_Orders_customer` trên mọi partition.

### Lab 2 — Giá của split trên partition có dữ liệu

```sql
-- nạp 1 triệu hàng tháng 2/2027 vào partition cuối, rồi:
BEGIN TRAN;
ALTER PARTITION SCHEME ps_order_month NEXT USED [PRIMARY];
ALTER PARTITION FUNCTION pf_order_month() SPLIT RANGE ('20270201');
SELECT database_transaction_log_bytes_used
FROM sys.dm_tran_database_transactions
WHERE transaction_id = CURRENT_TRANSACTION_ID() AND database_id = DB_ID();
ROLLBACK;
```

Lặp lại khi partition cuối rỗng và so số byte log.

### Lab 3 — Hàng đợi `Sch-M`

```sql
-- cửa sổ 1
BEGIN TRAN; SELECT COUNT(*) FROM dbo.Orders WITH (HOLDLOCK, TABLOCK);
-- cửa sổ 2
ALTER TABLE dbo.Orders SWITCH PARTITION 2 TO dbo.Orders_Out;
-- cửa sổ 3
SELECT TOP (1) * FROM dbo.Orders WHERE order_date = '20261105';
```

Kỳ vọng: cửa sổ 3 bị treo. Thêm `WAIT_AT_LOW_PRIORITY (..., ABORT_AFTER_WAIT = SELF)` ở cửa sổ 2 thì cửa sổ 3 chạy.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Partitioning làm truy vấn nhanh hơn"
> Chỉ khi predicate loại được partition. Truy vấn điểm không lọc theo cột partition chậm hơn. [S1]

> [!question]- "Phải mỗi partition một filegroup"
> Không. Lợi ích switch/truncate có ngay cả khi mọi partition ở một filegroup; tài liệu khuyên một filegroup nếu không tận dụng backup theo filegroup hay tiered storage. [S1]

> [!question]- "`SWITCH` là metadata nên không chặn ai"
> Nó cần `Sch-M`; thời gian thực thi ngắn nhưng thời gian **chờ khoá** có thể dài. [S4]

> [!question]- "`LOCK_ESCALATION` tự theo partition sau khi partition bảng"
> Không. Mặc định vẫn là `TABLE`. [S4]

> [!question]- "Partition là sharding"
> Không. Mọi partition nằm trong cùng một database [S1], chung transaction log và buffer pool.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. `RANGE LEFT FOR VALUES (1, 100, 1000)`: giá trị 100 ở partition mấy? Còn với `RANGE RIGHT`?
> `LEFT`: partition 2 (khoảng `(1, 100]`). `RIGHT`: partition 3 (khoảng `[100, 1000)`).

> [!question]- Câu 2. Switch staging vào partition tháng 12 báo lỗi dù dữ liệu toàn tháng 12. Vì sao?
> Staging thiếu `CHECK` (đã xác thực) chứng minh miền giá trị, hoặc lệch nullability/index/filegroup. Engine không quét dữ liệu để tự chứng minh.

> [!question]- Câu 3. Vì sao giữ cả partition rỗng **đầu trái**, không chỉ đầu phải?
> Để `MERGE` biên cũ nhất gộp hai partition đều rỗng. Nếu gộp với partition có dữ liệu, engine có thể phải chuyển hàng.

> [!question]- Câu 4. Hai bảng dùng chung `pf_order_month`. Chạy `SPLIT` để phục vụ bảng A. Bảng B thế nào?
> Bị split theo, trong cùng thao tác. Nếu partition tương ứng của B có dữ liệu thì B trả giá di chuyển. [S6]

> [!question]- Câu 5. Muốn xoá tháng cũ và không cần lưu trữ. `DELETE`, `SWITCH` hay `TRUNCATE`?
> `TRUNCATE ... WITH (PARTITIONS)`: ít log, không cần bảng phụ. Dùng `SWITCH` khi cần giữ dữ liệu để chuyển đi, hoặc cần `WAIT_AT_LOW_PRIORITY`.

---

## 10. Checklist thực hành

- [ ] Lý do partition là vòng đời dữ liệu hoặc bảo trì, được ghi thành văn.
- [ ] Cột partition `NOT NULL`, có mặt trong mọi predicate đường nóng.
- [ ] Mọi index aligned; yêu cầu unique toàn bảng đã có phương án.
- [ ] Function không bị dùng chung ngoài ý muốn.
- [ ] Partition rỗng ở hai đầu; job tạo biên trước ít nhất 2–3 chu kỳ và có cảnh báo.
- [ ] Job kiểm `row_count` trước `MERGE`/`SPLIT`.
- [ ] `SWITCH` dùng `WAIT_AT_LOW_PRIORITY`; các lệnh khác có `LOCK_TIMEOUT` và retry.
- [ ] Đã quyết định `LOCK_ESCALATION` và đo deadlock sau khi đổi.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Thành phần function/scheme/cột, aligned index, 15.000 partition, NULL, bộ nhớ và chi phí truy vấn, thống kê lấy mẫu | S1 |
| `PartitionID`, skip scan, collocated join, thông tin trong plan, phân worker | S2 |
| `LEFT`/`RIGHT`, mặc định, định dạng literal | S3 |
| `SWITCH`, `LOCK_ESCALATION`, `WAIT_AT_LOW_PRIORITY`, `Sch-M` | S4 |
| `TRUNCATE ... WITH (PARTITIONS)` | S5 |
| `SPLIT`/`MERGE`, `NEXT USED`, log, columnstore, offline | S6 |
| Điều kiện chi tiết của `SWITCH` | S7 |
| Incremental statistics | S8 |
| SQL Server 2025 | S9 |
| Truy vấn cần `Sch-S` và bị `Sch-M` chặn | S10 |

### Danh mục nguồn

Các trang S1–S6, S8–S10 được đọc từ kho mã nguồn chính thức của Microsoft Learn (`github.com/MicrosoftDocs/sql-docs`, nhánh `main`), cùng nội dung với learn.microsoft.com.

- **S1** — Partitioned tables and indexes: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/relational-databases/partitions/partitioned-tables-and-indexes.md
- **S2** — Query processing architecture guide: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/relational-databases/query-processing-architecture-guide.md
- **S3** — CREATE PARTITION FUNCTION: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/t-sql/statements/create-partition-function-transact-sql.md
- **S4** — ALTER TABLE: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/t-sql/statements/alter-table-transact-sql.md
- **S5** — TRUNCATE TABLE: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/t-sql/statements/truncate-table-transact-sql.md
- **S6** — ALTER PARTITION FUNCTION: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/t-sql/statements/alter-partition-function-transact-sql.md
- **S7** — Transferring Data Efficiently by Using Partition Switching (bản 2008 R2): https://learn.microsoft.com/en-us/previous-versions/sql/sql-server-2008-r2/ms191160(v=sql.105)
- **S8** — UPDATE STATISTICS: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/t-sql/statements/update-statistics-transact-sql.md
- **S9** — What's new in SQL Server 2025: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/sql-server/what-s-new-in-sql-server-2025.md
- **S10** — Transaction locking and row versioning guide: https://raw.githubusercontent.com/MicrosoftDocs/sql-docs/main/docs/relational-databases/sql-server-transaction-locking-and-row-versioning-guide.md

> [!warning] Lưu ý trung thực
> (1) Không lab nào được chạy. (2) Mục ◇ chưa đối chiếu nguồn: so sánh với PostgreSQL; deadlock khi `LOCK_ESCALATION = AUTO`; histogram gộp cấp bảng; lệch tải giữa worker; chi phí rollback của split; nguyên nhân mất elimination và ảnh hưởng parameter sniffing. (3) Số page ở mục 3.2 là ước lượng minh hoạ, không phải số đo. (4) Danh sách điều kiện `SWITCH` lấy từ tài liệu bản cũ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-24-Oracle-In-Memory-Sharding-Va-Transactional-Event-Queues|REL-ORA-24 In-Memory, sharding và Transactional Event Queues]] · [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|DOC-04 MongoDB: sharding]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
