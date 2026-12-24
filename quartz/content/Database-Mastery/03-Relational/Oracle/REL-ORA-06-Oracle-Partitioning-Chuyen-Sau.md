---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, oracle, relational, partitioning, partition-pruning, local-index, global-index, exchange-partition, interval-partitioning, incremental-statistics, learning]
aliases: [Oracle partitioning, Oracle partition pruning, Oracle local global index, Oracle exchange partition, Oracle interval partition, asynchronous global index maintenance, orphaned index entries]
---

# REL-ORA-06 — Oracle: partitioning chuyên sâu

> **Bài này dành cho ai?** Bạn biết partition là "chia bảng lớn thành nhiều mảnh", giờ cần biết chính xác khi nào Oracle bỏ qua được mảnh, index nằm ra sao so với mảnh, và làm thế nào xoá hoặc nạp hàng chục triệu hàng mà không làm hệ thống đứng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Phần nhập môn về chiến lược chia và so sánh ngắn với PostgreSQL nằm ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]]; bài này đi vào pruning, index và bảo trì. Nền index: [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `Pstart = KEY` trong plan nghĩa là gì, và khác `1 … 1048575` ở đâu?
> 2. Vì sao bọc cột partition key trong `TRUNC` làm mất pruning?
> 3. Local index dò chậm khi nào, và global index trả giá ở đâu?
> 4. `DROP PARTITION … UPDATE INDEXES` trả về gần như ngay, vậy entry cũ trong global index đi đâu?
> 5. Exchange partition "không chép dữ liệu" nhưng vẫn chạy nửa giờ: tại sao?
> 6. Nạp xong partition mới mà plan sai: statistics nào đang thiếu?

> [!summary] TL;DR
> 1. Partition là một **segment** riêng; partitioning key quyết định hàng vào segment nào. Lợi ích chỉ có khi truy vấn hoặc thao tác bảo trì tách được theo key đó.
> 2. **Static pruning** biết partition lúc parse; **dynamic pruning** (`KEY`) biết lúc chạy. Hàm trên cột key thường làm mất cả hai.
> 3. **Local index** đi theo bảng, bảo trì rẻ, nhưng truy vấn thiếu key phải dò mọi cây, và chỉ unique được khi khoá index chứa partitioning key.
> 4. **Global index** unique được trên bất kỳ cột nào, nhưng nhiều thao tác partition làm nó `UNUSABLE` nếu thiếu `UPDATE INDEXES`.
> 5. `DROP`/`TRUNCATE` partition bảo trì global index **bất đồng bộ**: entry mồ côi được dọn sau.
> 6. **Exchange** hoán đổi segment qua data dictionary; thời gian thật nằm ở validation, constraint và global index.
> 7. Bảng partition có statistics ở hai tầng; **incremental statistics** (mặc định tắt) giúp không phải quét lại toàn bảng.

---

## 0. Ẩn dụ: kho hồ sơ chia theo ngăn kéo

Mỗi tháng một ngăn. Tìm hồ sơ biết ngày thì mở đúng một ngăn (pruning). Chỉ biết mã số thì hoặc mở **từng ngăn** tra mục lục riêng (local index), hoặc tra một **mục lục chung** ghi rõ ngăn nào (global index). Bỏ cả ngăn cũ rất nhanh, nhưng mục lục chung còn những dòng trỏ vào ngăn đã không còn; phải có người gạch dần.

---

## 1. Cái gì thực sự được chia

Một bảng partition là một object logic; mỗi partition (hoặc subpartition) là một segment có storage riêng. Một bảng có thể tới 1 000 000 partition. Mọi partition của một object phải nằm trong tablespace cùng block size; bảng có cột `LONG` hoặc `LONG RAW` không chia được. [PC]

| Chiến lược | Điểm cần nhớ khi thiết kế | Nguồn |
|---|---|---|
| Range | Nền của quản lý vòng đời theo thời gian | [PC] |
| Interval | Range tự sinh partition khi dữ liệu vượt điểm chuyển tiếp; phải có ít nhất một range partition định nghĩa trước | [PC] |
| List, Hash | Theo tập giá trị rời rạc; hoặc rải đều | [PC] |
| Reference | Bảng con thừa hưởng cách chia của cha qua PK/FK đang enable; bảo trì partition lan xuống con | [PC] |
| Composite | Hai tầng, ví dụ range-hash, range-list, hash-hash | [PC] |

```sql
CREATE TABLE sales (
  sale_id     NUMBER        NOT NULL,
  sold_at     DATE          NOT NULL,
  customer_id NUMBER        NOT NULL,
  amount      NUMBER(12,2)
)
PARTITION BY RANGE (sold_at)
  INTERVAL (NUMTOYMINTERVAL(1,'MONTH'))
  SUBPARTITION BY HASH (customer_id) SUBPARTITIONS 8
( PARTITION p0 VALUES LESS THAN (DATE '2026-01-01') );
```

**Chọn key** theo hai câu hỏi, theo thứ tự: (1) dữ liệu bị **xoá hoặc lưu trữ** theo trục nào; (2) truy vấn nặng nhất lọc theo cột nào. Nếu hai câu trả lời khác nhau, composite là chỗ thoả hiệp, nhưng nhân số segment lên.

**Cái bẫy của số partition quá lớn:** 36 tháng × 64 subpartition = 2304 segment, mỗi index local thêm chừng ấy nữa. Metadata, thời gian parse và statistics đều tăng theo ◇. Hash subpartition chỉ đáng khi cần parallel hoặc phân tán điểm nóng.

---

## 2. Partition pruning

Pruning là việc chỉ đọc những partition có thể chứa hàng cần tìm. Nó hoạt động với mọi kiểu index, join và parallel access. [PC]

### 2.1 Static và dynamic

| Plan hiện | Ý nghĩa | Nguồn |
|---|---|---|
| `PARTITION RANGE SINGLE`, `Pstart=17 Pstop=17` | Static: biết lúc compile | [PA] |
| `Pstart = KEY`, `Pstop = KEY` | Dynamic: tính lúc chạy (bind variable, subquery, star transformation, nested loop) | [PA] |
| `KEY(I)`, `KEY(SQ)` | Từ IN-list, từ subquery | [PA] |
| `:BF0000` | Lọc partition bằng bloom filter dựng từ phía kia của join | [PA] |
| `PARTITION RANGE ALL` | Không prune | [PA] |

Với bảng interval, `PARTITION RANGE ALL` hiện `1` tới `1048575` [PA]: đó là giới hạn lý thuyết của số partition, không phải số segment thật.

```
| Id | Operation                  | Name  | Pstart | Pstop |
|  1 |  PARTITION RANGE ITERATOR  |       |  KEY   |  KEY  |
|* 2 |   TABLE ACCESS FULL        | SALES |  KEY   |  KEY  |
```

`KEY` **không phải** dấu hiệu xấu. Một câu dùng bind nên có `KEY`: một plan dùng chung cho mọi giá trị, mỗi lần chạy tự tính partition. Muốn biết bao nhiêu partition thực sự được mở, xem `Starts` trong `DBMS_XPLAN.DISPLAY_CURSOR(format => 'ALLSTATS LAST +PARTITION')` ◇.

### 2.2 Thứ làm hỏng pruning

Bất kỳ hàm hay phép biến đổi ngầm nào trên **cột** partition key nhìn chung đều chặn pruning, kể cả `TRUNC` và `CAST`. [PA]

```sql
-- Đọc mọi partition
SELECT SUM(amount) FROM sales WHERE TO_CHAR(sold_at,'YYYY') = '2026';

-- Prune
SELECT SUM(amount) FROM sales
WHERE  sold_at >= DATE '2026-01-01' AND sold_at < DATE '2027-01-01';
```

Ép kiểu ngầm ở **phía hằng số** (so cột `DATE` với chuỗi) làm pruning bị đẩy xuống runtime; viết `TO_DATE` tường minh thì lại static. [PA] Nguy hiểm hơn là chiều ngược: bind kiểu `TIMESTAMP` so với cột `DATE` khiến chính cột bị chuyển kiểu ◇, dấu hiệu là `INTERNAL_FUNCTION("SOLD_AT")` ở phần predicate. Từ Java, `setTimestamp` cho cột `DATE` là đường dẫn phổ biến tới tình huống này ◇.

Nếu truy vấn nghiệp vụ luôn lọc theo biểu thức, chia theo **virtual column** chứa biểu thức đó. [PA]

### 2.3 Partition-wise join

Khi hai bảng cùng chia theo khoá join (hoặc quan hệ reference), phép join lớn được tách thành nhiều join nhỏ theo cặp partition, lợi cho cả serial lẫn parallel. [PC] Full partition-wise join ghép từng cặp; **partial** chỉ cần một bảng chia theo khoá join, Oracle chia lại bảng kia lúc chạy và chỉ làm được khi parallel. [PA] Tác dụng phụ quan trọng là mỗi hash join nhỏ cần work area nhỏ, giảm tràn xuống temp.

---

## 3. Index trên bảng partition

![[Database-Mastery/assets/dbm-rel-ora-06-local-vs-global.svg]]

### 3.1 Local index

Mỗi index partition ứng đúng một table partition; không tự thêm bớt được, nó đi theo bảng. [PC]

- **Prefixed**: khoá index bắt đầu bằng partitioning key. **Nonprefixed**: không; tài liệu nêu là hữu ích cho dữ liệu lịch sử. [PC]
- Local index chỉ **unique** được khi partitioning key nằm trong khoá. [PC] Lý do cơ chế: kiểm tra trùng chỉ nhìn một cây; nếu hai giá trị bằng nhau có thể rơi vào hai partition thì không cây nào phát hiện được.

Truy vấn theo `sale_id` (không có `sold_at`) trên local index nonprefixed phải dò **mọi** index partition: plan có `PARTITION RANGE ALL` phía trên index scan. Với 60 partition và cây cao 3 tầng là khoảng 180 lần đọc block trước khi tới bảng, so với 3–4 của một cây duy nhất. Hiếm truy vấn thì chấp nhận được; đường nóng OLTP thì không.

### 3.2 Global index

Global index có cách chia riêng (range hoặc hash) hoặc không chia; partition cao nhất của global range index phải là `MAXVALUE`. Nó unique được trên cột bất kỳ. Global **hash** partition giúp rải tranh chấp của khoá tăng đơn điệu. Hướng dẫn chung trong tài liệu: global cho OLTP, local cho DSS và kho dữ liệu; bitmap index bắt buộc local. [PC]

Thao tác `ADD`/`COALESCE` (hash), `DROP`, `EXCHANGE`, `MERGE`, `MOVE`, `SPLIT`, `TRUNCATE` partition đánh dấu global index `UNUSABLE`, trừ khi thêm `UPDATE INDEXES`. [PC] Với IOT dùng `UPDATE GLOBAL INDEXES`. [AD]

### 3.3 Partial index

Chỉ index những partition được bật indexing; dùng được cho cả local lẫn global, **không** dùng cho unique index. [PC]

```sql
ALTER TABLE sales MODIFY PARTITION p0 INDEXING OFF;

CREATE INDEX sales_cust_gix ON sales(customer_id)
  GLOBAL INDEXING PARTIAL;
```

Hợp khi dữ liệu nóng cần index cho truy vấn điểm, dữ liệu cũ chỉ bị quét phân tích: tiết kiệm dung lượng và chi phí nạp. Truy vấn phủ cả hai vùng được optimizer ghép index scan ở vùng này với full scan ở vùng kia ◇.

### 3.4 Ma trận quyết định

| Nhu cầu | Chọn |
|---|---|
| Truy vấn luôn kèm partitioning key | Local |
| Khoá chính không chứa partitioning key, cần unique toàn bảng | Global unique |
| Drop partition thường xuyên, chịu được thêm key vào PK | Local (PK gồm `sold_at`) |
| Cột ít giá trị trong kho dữ liệu | Local bitmap |

---

## 4. Bảo trì partition

### 4.1 DROP và TRUNCATE với global index bất đồng bộ

![[Database-Mastery/assets/dbm-rel-ora-06-global-index-bat-dong-bo.svg]]

Với `UPDATE INDEXES`, `DROP PARTITION` và `TRUNCATE PARTITION` chỉ sửa metadata, global index vẫn dùng được. [AD] Việc xoá entry trỏ vào segment đã mất được hoãn lại; từ 12.1 đây là hành vi mặc định, mệnh đề `UPDATE INDEXES` vẫn cần để tương thích ngược. [AG]

Entry còn sót (orphaned) được dọn bằng một trong các cách [AG]:

- Job scheduler `SYS.PMO_DEFERRED_GIDX_MAINT_JOB`, chạy định kỳ theo mặc định, có thể chạy tay.
- `DBMS_PART.CLEANUP_GIDX`.
- `ALTER INDEX … [PARTITION] COALESCE CLEANUP`, hoặc `REBUILD`.

Giới hạn: chỉ cho heap table; không hỗ trợ bảng có object type hoặc domain index; không áp cho object của `SYS`. [AG]

```sql
SELECT index_name, status, orphaned_entries
FROM   user_indexes WHERE table_name = 'SALES';
```

`ORPHANED_ENTRIES` và cách truy vấn lọc bỏ entry mồ côi (dựa trên data object number trong rowid) là chi tiết ◇. Hệ quả thực tế: index giữ nguyên kích thước cho tới khi được dọn, và job dọn tạo redo/undo vào giờ bạn có thể không ngờ tới.

### 4.2 Interval partition: các luật riêng

- Drop một interval partition xoá dữ liệu nhưng định nghĩa khoảng vẫn còn; chèn lại vào khoảng đó thì partition được tạo lại. [AD]
- Chỉ drop được partition đã "vật chất hoá". [AD]
- **Không drop được range partition cao nhất** của phần range trong bảng interval. [AD] Job "xoá partition cũ hơn N tháng" chạy trơn nhiều năm rồi lỗi đúng khi tới lượt `p0`; cách quen dùng là `TRUNCATE` nó, hoặc `SET INTERVAL` lại để đẩy điểm chuyển tiếp ◇.
- Partition bị drop **không vào recycle bin**. [AD]
- Tên partition sinh tự động (`SYS_P…`); script nên dùng `PARTITION FOR (giá_trị)` thay vì tên. [AD]

```sql
ALTER TABLE sales DROP PARTITION FOR (DATE '2024-03-15') UPDATE INDEXES;
```

### 4.3 Exchange partition

![[Database-Mastery/assets/dbm-rel-ora-06-exchange-partition.svg]]

`EXCHANGE PARTITION` hoán đổi segment giữa một partition và một bảng không partition. [AD] Khi bỏ validation, nó chỉ cập nhật data dictionary nên rất nhanh. [MT]

Quy trình nạp theo lô, giả sử `sales` chia **một tầng** (bản ở mục 1 bỏ phần `SUBPARTITION`):

```sql
-- 1. Bảng staging đúng khuôn
CREATE TABLE sales_stg FOR EXCHANGE WITH TABLE sales;
-- 2. Nạp direct path, rồi tạo index giống hệt các local index
INSERT /*+ APPEND */ INTO sales_stg SELECT …;  COMMIT;
CREATE INDEX sales_stg_cust_ix ON sales_stg(customer_id);
-- 3. Constraint kiểm tra khoảng, statistics
ALTER TABLE sales_stg ADD CONSTRAINT stg_ck
  CHECK (sold_at >= DATE '2026-12-01' AND sold_at < DATE '2027-01-01');
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'SALES_STG')
-- 4. Interval: partition đích phải tồn tại trước; lệnh LOCK này vật chất hoá nó
LOCK TABLE sales PARTITION FOR (DATE '2026-12-01') IN SHARE MODE;
ALTER TABLE sales EXCHANGE PARTITION FOR (DATE '2026-12-01')
  WITH TABLE sales_stg INCLUDING INDEXES WITHOUT VALIDATION UPDATE INDEXES;
```

Với composite partitioning, cấu trúc staging khác đi (staging phải được chia hash tương ứng, hoặc exchange từng subpartition) ◇.

Bốn chỗ thời gian bị ăn mất:

1. **`WITH VALIDATION`** (mặc định ◇) quét toàn bộ staging để kiểm hàng đúng khoảng. [AD]
2. **PK/unique đang enable**: kể cả viết `WITHOUT VALIDATION`, thao tác vẫn kiểm như có validation. [AD] Tài liệu gợi ý `DISABLE CONSTRAINT … KEEP INDEX` rồi enable sau. [MT]
3. **Global index**: cần `UPDATE INDEXES`, nếu không sẽ `UNUSABLE`. [AD] Đây không phải trường hợp bất đồng bộ như drop/truncate [AG], nên bảo trì có thể lâu ◇.
4. **Index local không khớp** với index trên staging: `INCLUDING INDEXES` lỗi ◇.

`WITHOUT VALIDATION` đặt trách nhiệm đúng dữ liệu lên bạn; `ORA_PARTITION_VALIDATION` giúp tìm hàng lạc chỗ. [AD] Hàng nằm sai partition sẽ **biến mất** khỏi truy vấn có pruning nhưng vẫn hiện khi full scan.

### 4.4 Di chuyển và đổi trạng thái online

`ALTER TABLE … MOVE PARTITION … ONLINE` và `ALTER TABLE … MODIFY PARTITION BY … ONLINE` (biến bảng thường thành partition) cho phép DML trong lúc chạy ◇. Phiên bản và điều kiện cụ thể cần kiểm trên bản đang dùng. Mọi DDL vẫn cần lấy khoá ngắn trên object; đặt `DDL_LOCK_TIMEOUT` để lệnh chờ thay vì lỗi ngay với `ORA-00054` ◇.

PostgreSQL có `ATTACH`/`DETACH PARTITION` đóng vai trò tương tự exchange, trong đó `CHECK` khớp sẵn giúp bỏ bước quét khi attach ◇.

---

## 5. Statistics hai tầng

Optimizer cần statistics của từng partition (khi prune được về một partition) và statistics **global** (khi đụng nhiều partition) ◇. Số giá trị khác nhau (NDV) toàn bảng không cộng được từ NDV các partition: cùng một khách hàng xuất hiện ở nhiều tháng.

**Incremental statistics** duy trì global statistics mà không quét toàn bảng, bằng *synopsis* mô tả giá trị từng partition. Preference `INCREMENTAL` mặc định `FALSE`; tài liệu khuyên bật cho bảng range mà chỉ vài partition cuối thay đổi. Với exchange, đặt `INCREMENTAL = TRUE` và `INCREMENTAL_LEVEL = TABLE` **trên bảng staging** để thu synopsis mức bảng trước khi đổi. [OS]

```sql
EXEC DBMS_STATS.SET_TABLE_PREFS(USER,'SALES','INCREMENTAL','TRUE')
EXEC DBMS_STATS.SET_TABLE_PREFS(USER,'SALES_STG','INCREMENTAL','TRUE')
EXEC DBMS_STATS.SET_TABLE_PREFS(USER,'SALES_STG','INCREMENTAL_LEVEL','TABLE')
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'SALES_STG')
```

Synopsis chiếm chỗ trong `SYSAUX` ◇; theo dõi dung lượng khi bảng có hàng nghìn partition và cột.

---

## 6. Những vấn đề hóc búa

### 6.1 Truy vấn "có lọc ngày" vẫn quét mọi partition

**Hiện tượng.** Sau khi đổi ORM hoặc kiểu bind, một truy vấn từ 50 ms lên vài chục giây, buffer gets tăng gần bằng số partition lần.

**Cơ chế.** Cột partition key bị bọc trong hàm hoặc chuyển kiểu ngầm nên không còn so được với biên partition. [PA]

**Đo.** `PARTITION RANGE ALL`; predicate có `TO_CHAR(`, `TRUNC(` hoặc `INTERNAL_FUNCTION(` quanh cột key.

**Xử lý.** Viết thành khoảng nửa mở; bind đúng kiểu cột; nếu không sửa được ứng dụng thì cân nhắc virtual column. [PA]

**Giới hạn.** Predicate chỉ có trên bảng chiều (`calendar.year = 2026` join sang fact) dựa vào dynamic pruning, phụ thuộc cách join được chọn.

### 6.2 Điểm truy vấn theo ID chậm sau khi chuyển sang partition

**Hiện tượng.** Bảng trước đây trả `WHERE sale_id = :id` trong 4 buffer, giờ vài trăm.

**Cơ chế.** Index được chuyển thành local; không có `sold_at` thì phải dò mọi cây.

**Đo.** Plan có `PARTITION RANGE ALL` bọc `INDEX RANGE SCAN`; `Starts` của index scan bằng số partition ◇.

**Xử lý.** Ba lựa chọn: global unique index (trả giá ở bảo trì); đưa `sold_at` vào điều kiện (ứng dụng phải giữ cả ngày); hoặc nhúng thời gian vào ID và suy ra khoảng `sold_at` ở tầng truy cập dữ liệu. Không có lựa chọn miễn phí.

### 6.3 Job dọn dữ liệu làm hỏng index

**Hiện tượng.** Sau đêm chạy `DROP PARTITION`, API báo `ORA-01502` (index ở trạng thái unusable) hoặc chuyển sang full scan.

**Cơ chế.** Thiếu `UPDATE INDEXES` thì global index bị đánh dấu `UNUSABLE`, trừ khi partition bị drop rỗng. [AD] Vì vậy lỗi **không** xuất hiện khi thử trên partition rỗng ở môi trường test.

**Đo.** `DBA_INDEXES.STATUS`, `DBA_IND_PARTITIONS.STATUS`.

**Xử lý.** Luôn viết `UPDATE INDEXES`; kiểm tra status trong chính job; nếu đã hỏng thì `ALTER INDEX … REBUILD ONLINE`.

### 6.4 Global index phình dù dữ liệu được xoá đều

**Hiện tượng.** Bảng giữ 24 tháng ổn định, nhưng global index ngày càng to.

**Cơ chế.** Drop bất đồng bộ để lại entry mồ côi cho tới khi được dọn [AG]; job bị tắt, bị resource plan bỏ đói hoặc lỗi thì entry tích lại ◇. Ngoài ra, khoá dồn về mép phải trong khi xoá ở mép trái để lại leaf thưa ◇.

**Đo.** `ORPHANED_ENTRIES`; `DBA_SCHEDULER_JOB_RUN_DETAILS` của job; `leaf_blocks` theo thời gian.

**Xử lý.** Chạy `CLEANUP_GIDX` chủ động sau đợt drop, giờ thấp điểm; `COALESCE CLEANUP`. [AG]

### 6.5 Exchange "tức thì" chạy nửa giờ

**Hiện tượng.** Câu exchange treo với I/O đọc lớn, phiên khác chờ library cache lock ◇.

**Cơ chế.** PK/unique đang enable buộc validation [AD]; hoặc quên `WITHOUT VALIDATION`; hoặc đang bảo trì global index đồng bộ.

**Đo.** `V$SESSION_LONGOPS`, SQL Monitor, hoặc ASH (xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM]]) để thấy full scan nào đang chạy bên trong lệnh DDL.

**Xử lý.** Diễn tập trên bản sao có cỡ dữ liệu thật; disable constraint giữ index [MT]; ưu tiên thiết kế chỉ dùng local index cho bảng nạp bằng exchange.

### 6.6 Partition mới, plan cũ: statistics trống

**Hiện tượng.** Đầu tháng, truy vấn trên partition hiện tại chọn nested loop cho hàng triệu hàng.

**Cơ chế.** Partition interval vừa sinh chưa có statistics, hoặc statistics được gather khi nó gần rỗng; giá trị ngày mới nằm ngoài min/max đã biết nên cardinality ước lượng gần bằng 0 ◇.

**Đo.** `DBA_TAB_PARTITIONS.NUM_ROWS`, `LAST_ANALYZED`; so `E-Rows` với `A-Rows`.

**Xử lý.** Gather ngay sau khi nạp; bật incremental [OS]; với bảng nạp liên tục, chép statistics từ partition trước bằng `DBMS_STATS.COPY_TABLE_STATS` rồi khoá lại ◇.

---

## 7. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Chưa chạy
> Lab **chưa được chạy**; kết quả "kỳ vọng" suy ra từ tài liệu. Kiểm bản bạn dùng có bật Partitioning trước.

```sql
CREATE TABLE lab_sales (id NUMBER NOT NULL, d DATE NOT NULL, pad VARCHAR2(200))
PARTITION BY RANGE (d) INTERVAL (NUMTOYMINTERVAL(1,'MONTH'))
(PARTITION p0 VALUES LESS THAN (DATE '2026-01-01'));

INSERT INTO lab_sales
SELECT level, DATE '2025-12-15' + MOD(level, 360), RPAD('x',200,'x')
FROM dual CONNECT BY level <= 200000;
COMMIT;
CREATE INDEX lab_sales_l ON lab_sales(id) LOCAL;
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'LAB_SALES')
```

**Lab 1 — Pruning.** `EXPLAIN PLAN` cho ba điều kiện: khoảng `DATE` literal (kỳ vọng số partition cụ thể), bind (kỳ vọng `KEY`), `TO_CHAR(d,'YYYY')='2026'` (kỳ vọng `ALL`).

**Lab 2 — Local so với global.** Chạy `SELECT * FROM lab_sales WHERE id = 12345` với `AUTOTRACE`, ghi consistent gets. Drop index, tạo lại dạng global (bỏ chữ `LOCAL`), đo lại. Kỳ vọng global thấp hơn nhiều.

**Lab 3 — Unusable và mồ côi.** Với global index: `ALTER TABLE lab_sales DROP PARTITION FOR (DATE '2026-03-10');` rồi xem `STATUS` (kỳ vọng `UNUSABLE`). Rebuild, sau đó drop partition tháng khác kèm `UPDATE INDEXES` và xem `STATUS`, `ORPHANED_ENTRIES`; chạy `DBMS_PART.CLEANUP_GIDX` rồi xem lại.

**Lab 4 — Partition thấp nhất.** `ALTER TABLE lab_sales DROP PARTITION p0;` — kỳ vọng lỗi vì đó là range partition cao nhất (và duy nhất) của phần range.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Partition làm mọi truy vấn nhanh hơn"
> Chỉ truy vấn prune được. Truy vấn thiếu key có thể chậm hơn vì phải đi qua nhiều segment và nhiều cây local.

> [!question]- "`Pstart = KEY` là không prune"
> Ngược lại: đó là dynamic pruning [PA].

> [!question]- "`UPDATE INDEXES` luôn đắt"
> Với `DROP`/`TRUNCATE` trên heap table, nó chỉ sửa metadata và dọn sau [AG]. Với split, merge, move, exchange thì không có ưu đãi đó.

> [!question]- "Partition thay cho index"
> Pruning thu hẹp tới một partition có thể vẫn chứa hàng chục triệu hàng.

> [!question]- "Partitioning là tính năng có sẵn mọi nơi"
> Đây là tính năng có điều kiện license tuỳ edition và nền tảng ◇; kiểm tài liệu Licensing Information trước khi thiết kế.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng chia theo tháng, PK là `(sale_id)`. PK được cưỡng chế bằng index loại nào?
> Global. Local unique index đòi khoá chứa partitioning key [PC].

> [!question]- Câu 2. Test drop partition rỗng, index vẫn `VALID`. Kết luận "không cần `UPDATE INDEXES`" sai ở đâu?
> Partition rỗng là ngoại lệ; có dữ liệu thì global index thành `UNUSABLE` [AD].

> [!question]- Câu 3. Vì sao không suy được NDV toàn bảng từ NDV từng partition?
> Giá trị trùng giữa các partition; cần synopsis để gộp đúng.

> [!question]- Câu 4. Exchange với `WITHOUT VALIDATION` vẫn quét bảng staging. Nguyên nhân đầu tiên cần kiểm?
> PK hoặc unique constraint đang enable [AD].

> [!question]- Câu 5. Muốn xoá dữ liệu theo tháng nhưng truy vấn điểm theo `customer_id`. Thiết kế?
> Range/interval theo ngày cho vòng đời; cho truy vấn điểm dùng global index (chấp nhận bảo trì bất đồng bộ khi drop) hoặc subpartition hash theo `customer_id` kèm local index, khi đó vẫn dò một cây mỗi tháng.

---

## 10. Checklist thực hành

- [ ] Partitioning key phục vụ được cả vòng đời dữ liệu lẫn truy vấn nặng nhất.
- [ ] Mọi truy vấn đường nóng đã xem `Pstart`/`Pstop`.
- [ ] Mọi lệnh bảo trì partition có `UPDATE INDEXES` và bước kiểm `STATUS`.
- [ ] Có giám sát `ORPHANED_ENTRIES` và job dọn.
- [ ] Script dùng `PARTITION FOR (…)`, xử lý riêng range partition đầu tiên.
- [ ] Quy trình exchange đã diễn tập với cỡ dữ liệu thật.
- [ ] Statistics của partition mới có trước giờ cao điểm.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]]. Chẩn đoán ở REL-ORA-07.

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Tham chiếu chính là VLDB and Partitioning Guide 26ai; hai trang lấy từ bản 21c và 12.2 được đánh dấu riêng ([MT], [AG]) và có thể đã thay đổi ở 26ai. 26ai đánh số `23.26.x` [RN].

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Chiến lược, interval, reference, local/global, prefixed, unique, partial index, thao tác làm `UNUSABLE`, giới hạn 1 000 000 partition | PC |
| Static/dynamic pruning, các dạng `KEY`, hàm và ép kiểu, virtual column, partition-wise join | PA |
| Luật drop interval partition, exchange và validation, metadata-only khi drop/truncate | AD |
| Dọn orphaned entries, job, giới hạn | AG (12.2) |
| Exchange không validation chỉ sửa dictionary, `DISABLE CONSTRAINT … KEEP INDEX` | MT (21c) |
| `INCREMENTAL`, `INCREMENTAL_LEVEL`, synopsis mức bảng cho exchange | OS |

### Danh mục nguồn

- [PC] Partitioning Concepts: https://docs.oracle.com/en/database/oracle/oracle-database/26/vldbg/partition-concepts.html
- [PA] Partitioning for Availability, Manageability, and Performance: https://docs.oracle.com/en/database/oracle/oracle-database/26/vldbg/partition-availability.html
- [AD] Partition Administration: https://docs.oracle.com/en/database/oracle/oracle-database/26/vldbg/partition-admin.html
- [MT] Maintenance Operations (21c): https://docs.oracle.com/en/database/oracle/oracle-database/21/vldbg/maintenance-partition-tables-indexes.html
- [AG] Asynchronous Global Index Maintenance (12.2): https://docs.oracle.com/en/database/oracle/oracle-database/12.2/vldbg/maintenance-partition-can-be-performed.html
- [OS] SQL Tuning Guide, Options for Optimizer Statistics Gathering: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/options-for-optimizer-statistics-gathering.html
- [RN] Release numbers: https://docs.oracle.com/en/database/oracle/oracle-database/26/upgrd/oracle-database-release-numbers.html

> Lưu ý trung thực: (1) Không lab nào được chạy; các đoạn SQL chưa được kiểm cú pháp trên server. (2) Điểm có ◇ là kiến thức nền chưa đối chiếu, đáng chú ý: hành vi bind `TIMESTAMP` với cột `DATE`, cột `ORPHANED_ENTRIES`, mặc định `WITH VALIDATION`, mã lỗi `ORA-01502`/`ORA-00054`, thao tác online, statistics hai tầng, license, so sánh PostgreSQL. (3) Trang Partition Administration rất dài, chỉ đọc một số đoạn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-24-Oracle-In-Memory-Sharding-Va-Transactional-Event-Queues|REL-ORA-24 In-Memory, sharding và Transactional Event Queues]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
