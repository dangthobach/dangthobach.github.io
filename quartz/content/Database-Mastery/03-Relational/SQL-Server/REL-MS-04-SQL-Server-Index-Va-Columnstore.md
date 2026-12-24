---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, sql-server, relational, index, clustered-index, nonclustered-index, columnstore, rowgroup, batch-mode, learning]
aliases: [SQL Server index, clustered index, included column, key lookup, columnstore index, rowgroup elimination]
---

# REL-MS-04 — SQL Server: index và columnstore

> **Bài này dành cho ai?** Bạn biết B-tree của PostgreSQL trỏ về heap. SQL Server mặc định tổ chức bảng **theo clustered index**, và có thêm **columnstore** ngay trong cùng engine. Hai điều đó đổi nhiều quyết định thiết kế.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đọc trước: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]] (page, buffer, log) và [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation]] (khoá).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Nonclustered index trỏ về hàng bằng gì, và điều đó khiến khoá clustered "đắt" thế nào?
> 2. Khi nào key lookup làm optimizer bỏ index?
> 3. Khác nhau giữa key column và included column?
> 4. Vì sao columnstore vừa nén mạnh vừa quét nhanh, và vì sao nó tệ với tra một hàng?
> 5. Vì sao nạp lô 100.000 hàng và lô 110.000 hàng cho kết quả rất khác?
> 6. Fragmentation 40% có bắt buộc phải rebuild không?

> [!summary] TL;DR (8 dòng)
> 1. **Clustered index** chính là bảng: leaf chứa toàn bộ hàng. Không có nó, bảng là **heap**.
> 2. **Nonclustered index** mang theo row locator: khoá clustered hoặc RID.
> 3. Khoá clustered nên hẹp, duy nhất, tăng dần, bất biến.
> 4. `INCLUDE` đưa cột vào leaf để **cover** mà không làm phình khoá; giới hạn khoá tối đa 32 cột (900 byte với clustered, 1.700 byte với nonclustered).
> 5. **Columnstore** chia bảng thành rowgroup tối đa 1.048.576 hàng, nén từng cột thành segment.
> 6. Lô từ 102.400 hàng được nén thẳng; nhỏ hơn vào **delta store**.
> 7. Đọc columnstore nhanh nhờ loại cột, loại segment và **batch mode**.
> 8. Bảo trì theo **tác động đo được**, không theo ngưỡng phần trăm cố định.

---

## 0. Ẩn dụ: danh bạ, mục lục và kho hàng

- **Clustered index**: cuốn danh bạ in theo họ tên; tìm ra tên là có luôn mọi thông tin.
- **Nonclustered index**: mục lục theo số điện thoại, cuối mỗi dòng ghi "xem tên X", phải lật lại danh bạ (**key lookup**).
- **Columnstore**: thay vì xếp theo người, xếp một kho chỉ chứa "thành phố", kho khác chỉ chứa "tuổi", đóng thùng có ghi min/max. Đếm người theo thành phố cực nhanh; ghép lại đủ thông tin một người thì phiền.

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - SQL Server 2025 thêm **ordered nonclustered columnstore**, build online cho ordered columnstore và cải thiện chất lượng sort, cải thiện shrink khi có clustered columnstore. [V1]
> - 2022: segment elimination mở rộng sang string, binary, guid; index cũ cần rebuild mới hưởng. [Q1]
> - 2019: tiến trình nền tự gộp/nén rowgroup; `ONLINE = ON` cho rebuild clustered columnstore. [Q1][M3]

---

## 2. Rowstore: clustered, heap, nonclustered

### 2.1 Clustered index

Là B+ tree trong đó **leaf là data page**, các page nối đôi, mỗi page có slot array giữ thứ tự khoá. [X1] Một bảng chỉ có một clustered index. Nếu khoá không duy nhất, engine thêm **uniqueifier** 4 byte vào các khoá trùng. [X1] Tính chất nên có của khoá: hẹp, duy nhất, tăng dần, bất biến, không null, độ dài cố định. [X1]

Lưu ý: `PRIMARY KEY` mặc định tạo clustered index nếu bảng chưa có ◇, nhưng khoá chính và khoá clustered là hai quyết định độc lập.

### 2.2 Nonclustered index và row locator

Cùng cấu trúc B+ tree, leaf chứa cột khoá, included column và **row locator** [X1]:

- Trên heap: **RID** (file, page, slot).
- Trên bảng clustered: **khoá clustered** (kèm uniqueifier nếu có).

Vị trí đặt locator phụ thuộc tính duy nhất của index: index không duy nhất đưa locator vào **khoá**, index duy nhất để nó ở phần included. [X1]

Hệ quả:

- Khoá clustered rộng bị nhân lên trong **mọi** nonclustered index.
- Sửa khoá clustered phải sửa mọi nonclustered index.
- Page split trong clustered index **không** làm nonclustered index phải đổi con trỏ, vì con trỏ là giá trị logic.

So với PostgreSQL: mọi index trỏ tới vị trí vật lý (ctid) trong heap; `UPDATE` tạo phiên bản mới nên có thể phải thêm entry vào mọi index trừ khi được HOT. InnoDB giống SQL Server ở điểm secondary index mang khoá chính. ◇

### 2.3 Key, included, filtered

![[Database-Mastery/assets/dbm-rel-ms-04-key-lookup.svg]]

```sql
CREATE INDEX IX_Order_Customer
ON dbo.Orders (CustomerId, CreatedAt DESC)
INCLUDE (Status, Total)
WHERE IsDeleted = 0;
```

- **Key column** tham gia thứ tự cây, dùng để seek và sắp xếp. Từ SQL Server 2016: tối đa **32 cột** cho cả clustered lẫn nonclustered (khoá clustered còn 31 cột nếu bảng có XML index); tối đa **900 byte** với clustered và **1.700 byte** với nonclustered. [X1][M4]
- **Included column** chỉ nằm ở leaf, không tính vào giới hạn khoá; tối đa 1.023 cột; không nhận `text`, `ntext`, `image`. Kiểu `(max)`, `json`, `vector` không làm khoá được nhưng include được. [X1]
- **Filtered index** có `WHERE` với phép so sánh đơn giản, nhỏ hơn và thống kê sát hơn cho tập con. [X1]

Thứ tự cột khoá quyết định: seek hiệu quả cần điều kiện bằng trên các cột đầu, rồi tối đa một khoảng; cột sau khoảng chỉ còn lọc (residual). ◇ Trong plan, so **Seek Predicate** với **Predicate**.

### 2.4 Heap

Heap không có thứ tự; khi một hàng nở ra không còn chỗ, nó được chuyển đi và để lại **forwarded record** ◇ (chi tiết ở REL-MS-09). Bảng OLTP thường nên có clustered index; heap hợp cho staging nạp rồi truncate. ◇

---

## 3. Columnstore

![[Database-Mastery/assets/dbm-rel-ms-04-columnstore.svg]]

### 3.1 Tổ chức

- **Rowgroup**: nhóm hàng được nén cùng lúc, tối đa 1.048.576. [C1] Rowgroup thuộc từng partition. [X1]
- **Column segment**: dữ liệu một cột trong một rowgroup, nén riêng, có metadata để bỏ qua mà không đọc. [C1]
- **Dictionary**: dùng cho cột chuỗi; predicate chuỗi có thể được đánh giá trên dictionary. [Q1]
- **Delta store**: B-tree tạm cho lô nhỏ; rowgroup delta ở trạng thái OPEN tới khi đủ 1.048.576 thì CLOSED, **tuple mover** nén nó; bản delta cũ thành TOMBSTONE. [C1][X1]
- **Xoá**: hàng trong rowgroup đã nén không bị sửa, chỉ được ghi nhận là đã xoá ◇ (delete bitmap; với nonclustered columnstore còn có delete buffer), tới khi reorganize hoặc rebuild loại thật.

Nén tới khoảng 10 lần so với không nén. [C1]

### 3.2 Hai dạng

| | Clustered columnstore (CCI) | Nonclustered columnstore (NCCI) |
|---|---|---|
| Vai trò | Là chính bảng | Bản sao cột bên cạnh rowstore |
| Hợp với | Fact table, dimension lớn | Phân tích thời gian thực trên OLTP |
| Chi phí ghi | Trung bình theo lô | Thêm một cấu trúc phải duy trì |

[C1]

### 3.3 Vì sao đọc nhanh

1. **Chỉ đọc cột cần.**
2. **Segment elimination**: min/max cho phép bỏ cả segment. Chỉ có ích khi dữ liệu **được xếp** theo cột lọc; ordered columnstore hiệu quả nhất trên cột đầu của thứ tự. [Q1]
3. **Batch mode**: toán tử xử lý theo lô tới khoảng 900 hàng; scan, filter, compute scalar, hash match, window aggregate, sort chạy được batch; merge join, nested loops, DML thì không. [Q1]
4. **Aggregate pushdown** `MIN`, `MAX`, `SUM`, `COUNT` xuống scan với điều kiện về kiểu (không `DISTINCT`, không chuỗi, numeric precision tối đa 18...). [Q1]
5. **String predicate pushdown** trên dictionary; không có với delta rowgroup hoặc dictionary quá 64K entry. [Q1]

Đo bằng `SET STATISTICS IO ON`, chú ý dòng `Segment reads N, segment skipped M`. [Q1]

PostgreSQL lõi không có columnstore tương đương; BRIN cho ý tưởng min/max trên heap nhưng không nén theo cột và không batch. ◇

---

## 4. Nạp dữ liệu

- Lô **từ 102.400 hàng** đi thẳng vào rowgroup nén; lô nhỏ hơn và phần dư cuối lô vào delta store. [L2]
- Rowgroup tối đa 1.048.576, có thể nhỏ hơn khi thiếu bộ nhớ. [L2]

```sql
INSERT INTO dbo.FactSales WITH (TABLOCK)
SELECT ... FROM staging.Sales ORDER BY SaleDate;   -- ORDER BY ở đây không bảo đảm thứ tự nén ◇
```

Muốn thứ tự bảo đảm thì khai báo `ORDER` trên index (ordered columnstore) thay vì trông vào câu nạp. ◇

---

## 5. Bảo trì

Microsoft **không** đưa ngưỡng cố định: quyết định bảo trì không nên dựa riêng vào phần trăm fragmentation hay page density, mà vào tác động đo được (ví dụ so trước sau bằng Query Store). [M3]

| | `REORGANIZE` | `REBUILD` |
|---|---|---|
| Khoá | Luôn online | Offline giữ khoá đối tượng; online khoá ngắn cuối |
| Rowstore | Chỉ leaf, nén theo fill factor | Mọi mức |
| Columnstore | Nén delta, loại hàng xoá, gộp rowgroup | Dựng lại toàn bộ |
| Statistics | Không cập nhật | Cập nhật kiểu fullscan (có ngoại lệ) |
| Ngắt giữa chừng | Giữ tiến độ | Resumable thì tạm dừng được |

[M3] Page density thường quan trọng hơn fragmentation logic; lợi ích thấy sau rebuild nhiều khi đến từ **statistics mới**, có thể có được rẻ hơn bằng `UPDATE STATISTICS`. [M3] Fill factor khác 100 chỉ đáng khi có nhiều page split, ví dụ khoá dẫn đầu là GUID ngẫu nhiên. [M3] Với columnstore, `REORGANIZE` loại hàng đã xoá khi rowgroup có từ 10% hàng xoá. [M3]

---

## 6. Những vấn đề hóc búa

### 6.1 Điểm gãy của key lookup

**Hiện tượng.** Truy vấn lọc 1 ngày dùng index và nhanh; lọc 7 ngày chuyển sang scan cả bảng, hoặc tệ hơn: plan index được cache từ tham số hẹp chạy cho tham số rộng và đọc hàng triệu trang.

**Cơ chế.** Mỗi hàng khớp trong nonclustered index tốn thêm một lần đi từ root clustered index. [X1] Chi phí tuyến tính theo số hàng và là I/O ngẫu nhiên, nên từ một tỉ lệ khá nhỏ, scan rẻ hơn. ◇ (không có ngưỡng cố định). Plan đóng băng theo tham số đầu tiên là parameter sniffing (REL-MS-05).

**Đo.** Toán tử `Key Lookup` (hay `RID Lookup`) trong actual plan; `Number of Executions` cao; logical reads.

**Xử lý.** `INCLUDE` các cột cần để cover; chọn lại khoá clustered theo đường truy cập chính; chấp nhận scan nếu đúng là rẻ hơn. Đừng include mọi thứ: mỗi included column là thêm một bản sao phải ghi và khoá.

### 6.2 Page split và khoá tăng dần: hai đầu của cùng một đánh đổi

**Hiện tượng.** Khoá GUID ngẫu nhiên: log tăng, page đầy khoảng 70%, buffer pool phí. Đổi sang `IDENTITY`: dưới tải chèn cao lại nghẽn `PAGELATCH_EX`.

**Cơ chế.** Chèn ngẫu nhiên rơi vào giữa cây, page đầy phải split. ◇ Chèn tăng dần dồn mọi phiên vào **một** page cuối và chúng xếp hàng lấy latch ◇ (chi tiết REL-MS-15).

**Đo.** `avg_page_space_used_in_percent` [M3]; ◇ wait `PAGELATCH_EX` trên cùng một page.

**Xử lý.** Ngẫu nhiên: khoá có tính tăng dần, hoặc hạ fill factor cho đúng index đó [M3]. Dồn trang cuối: ◇ tuỳ chọn `OPTIMIZE_FOR_SEQUENTIAL_KEY = ON` (từ 2019), hash partition, hoặc khoá dẫn đầu phân tán. Không có khoá nào tối ưu cho cả hai.

### 6.3 "Missing index" gợi ý thành rừng index

**Hiện tượng.** Bảng có 25 index gần trùng nhau; ghi chậm, deadlock nhiều.

**Cơ chế.** Mỗi index là một B-tree phải sửa khi ghi, thêm log, thêm khoá. Gợi ý missing index trong DMV và plan được sinh theo **từng truy vấn**, không gộp, không tính chi phí ghi. ◇

**Đo.** ◇ `sys.dm_db_index_usage_stats` (so `user_seeks + user_scans + user_lookups` với `user_updates`; số liệu reset khi restart).

**Xử lý.** Gộp index có cùng tiền tố khoá; disable rồi theo dõi trước khi drop; kiểm tra index phục vụ unique constraint hay báo cáo cuối tháng.

### 6.4 Rowgroup bị cắt cụt

**Hiện tượng.** CCI quét chậm, nén kém; hàng nghìn rowgroup chỉ vài chục nghìn hàng, hoặc nhiều delta rowgroup OPEN.

**Cơ chế.** Lô nhỏ hơn 102.400 rơi vào delta [L2]; thiếu memory grant làm rowgroup đóng sớm [L2]; ◇ dictionary đạt giới hạn kích thước hoặc nạp phân tán trên quá nhiều partition cũng vậy. Delta rowgroup không có dictionary pushdown. [Q1]

**Đo.**

```sql
SELECT state_desc, trim_reason_desc, COUNT(*) AS rowgroups,
       AVG(total_rows) AS avg_rows, SUM(deleted_rows) AS deleted
FROM sys.dm_db_column_store_row_group_physical_stats
WHERE object_id = OBJECT_ID('dbo.FactSales')
GROUP BY state_desc, trim_reason_desc;
```

(◇ cột `trim_reason_desc`.)

**Xử lý.** Gom lô đủ lớn; partition thô hơn (mỗi partition cần hàng triệu hàng để rowgroup đầy ◇); `REORGANIZE WITH (COMPRESS_ALL_ROW_GROUPS = ON)`; rebuild riêng partition hỏng. [M3]

### 6.5 Segment elimination không xảy ra

**Hiện tượng.** Lọc theo ngày trên CCI mà `segment skipped 0`.

**Cơ chế.** Mỗi segment chứa ngày trải khắp dải nên min/max chồng nhau. Columnstore không tự sắp xếp dữ liệu. Ngoài ra predicate bọc hàm, khác kiểu, hoặc cột `(max)` không loại được segment [Q1]; string chỉ từ 2022, sau khi rebuild. [Q1]

**Xử lý.** Ordered columnstore theo cột lọc phổ biến (cái giá: nạp chậm hơn vì sort) [C1]; partition theo thời gian; ◇ cách cũ: dựng clustered rowstore theo cột đó rồi chuyển thành CCI với `DROP_EXISTING = ON`, `MAXDOP = 1`.

### 6.6 Update/delete liên tục trên columnstore

**Hiện tượng.** NCCI trên bảng đơn hàng "nóng" làm ghi chậm dần, truy vấn phân tích cũng chậm theo.

**Cơ chế.** Sửa là xoá logic cộng chèn mới ◇; rowgroup đầy hàng chết vẫn phải đọc và lọc; delta phình.

**Đo.** Tỉ lệ `deleted_rows / total_rows` theo công thức của tài liệu. [M3]

**Xử lý.** NCCI có filter chỉ phủ dữ liệu đã nguội (ví dụ `WHERE Status = 'Closed'`) ◇; `COMPRESSION_DELAY` để hàng nóng ở lại delta lâu hơn ◇; xoá theo lô để tiến trình gộp nền xử lý [Q1]; partition switch cho vòng đời dữ liệu.

### 6.7 Rebuild online vẫn gây sự cố

**Hiện tượng.** Job bảo trì đêm làm log phình, availability group trễ, truy vấn sáng treo.

**Cơ chế.** Rebuild cần chỗ cho hai bản, ghi lượng log lớn, và online vẫn cần khoá ngắn (gồm khoá schema, xem REL-MS-02 mục 7.7). [M3]

**Xử lý.** Đo xem có cần không [M3]; ưu tiên `REORGANIZE` hoặc `UPDATE STATISTICS`; dùng `RESUMABLE = ON` ◇ và `WAIT_AT_LOW_PRIORITY` ◇; theo dõi log.

---

## 7. Phòng thí nghiệm

> [!warning] Các lab dưới đây CHƯA được chạy
> Môi trường viết bài không chạy SQL Server. Kết quả là **kỳ vọng theo tài liệu**.

```sql
CREATE TABLE dbo.Orders
( OrderId bigint IDENTITY PRIMARY KEY CLUSTERED,
  CustomerId int NOT NULL, CreatedAt datetime2 NOT NULL,
  Status tinyint NOT NULL, Total money NOT NULL, Note char(200) NOT NULL DEFAULT '' );

INSERT dbo.Orders (CustomerId, CreatedAt, Status, Total)
SELECT TOP (2000000) ABS(CHECKSUM(NEWID())) % 50000,
       DATEADD(second, ABS(CHECKSUM(NEWID())) % 31536000, '2026-01-01'),
       ABS(CHECKSUM(NEWID())) % 5, 10
FROM sys.all_objects a CROSS JOIN sys.all_objects b CROSS JOIN sys.all_objects c;

SET STATISTICS IO ON;
```

**Lab 1 — Lookup và cover.** Tạo index `(CreatedAt)`; chạy `SELECT CustomerId, Total ... WHERE CreatedAt >= @a AND CreatedAt < @b` với 1 giờ, 1 ngày, 30 ngày. Kỳ vọng plan chuyển từ seek + lookup sang scan. Thêm `INCLUDE (CustomerId, Total)` và lặp lại: luôn seek.

**Lab 2 — Ngưỡng 102.400.** Tạo CCI trên bảng rỗng; chèn một lô 100.000 rồi một lô 110.000 với `TABLOCK`; xem DMV ở 6.4. Kỳ vọng một rowgroup OPEN và một COMPRESSED.

**Lab 3 — Elimination.** CCI từ dữ liệu ngẫu nhiên, lọc một ngày, ghi lại `segment skipped`; dựng lại theo thứ tự `CreatedAt` và đo lại. Kỳ vọng số segment bị bỏ tăng rõ. Với 2 triệu hàng chỉ có vài rowgroup, nên tăng dữ liệu nếu muốn khác biệt lớn.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Khoá chính phải là clustered key"
> Hai quyết định độc lập; chọn clustered key theo đường truy cập và độ hẹp.

> [!question]- "Included column giúp seek"
> Không, chúng không tham gia thứ tự cây. [X1]

> [!question]- "Fragmentation trên 30% là phải rebuild"
> Tài liệu hiện hành bác bỏ việc dùng ngưỡng cố định. [M3]

> [!question]- "Columnstore thay được mọi index"
> Tra điểm và khoảng nhỏ vẫn là việc của rowstore. [C1]

> [!question]- "Batch mode chỉ có khi mọi thứ là columnstore"
> ◇ Từ 2019 optimizer có thể dùng batch mode trên rowstore trong một số điều kiện (REL-MS-11).

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Clustered key là `(TenantId int, Id uniqueidentifier)`, bảng có 8 nonclustered index. Hệ quả?
> 20 byte khoá lặp lại trong mọi entry của cả 8 index, làm index lớn và tốn buffer.

> [!question]- Câu 2. Vì sao page split của clustered index không làm nonclustered index phải cập nhật con trỏ?
> Con trỏ là giá trị khoá clustered, không phải địa chỉ vật lý.

> [!question]- Câu 3. Job nạp mỗi phút 5.000 hàng vào CCI. Điều gì xảy ra?
> Tất cả đi vào delta store; chỉ nén khi một delta rowgroup đủ 1.048.576 hàng (hơn ba giờ) hoặc được tiến trình nền/reorganize xử lý.

> [!question]- Câu 4. `WHERE LIKE '%abc'` trên CCI có loại segment không?
> Không; chỉ `LIKE` tiền tố từ 2022.

> [!question]- Câu 5. Sau rebuild truy vấn nhanh hẳn. Có kết luận được là do fragmentation không?
> Không; rebuild còn cập nhật statistics và có thể làm plan được biên dịch lại.

---

## 10. Checklist thực hành

- [ ] Mỗi bảng OLTP có clustered key hẹp và ổn định, hoặc có lý do rõ để là heap.
- [ ] Các truy vấn nóng không còn key lookup với số lần lớn.
- [ ] Định kỳ rà index trùng tiền tố và index không được đọc.
- [ ] Mọi đường nạp vào columnstore tạo lô từ 102.400 hàng trở lên.
- [ ] Theo dõi số delta rowgroup, rowgroup nhỏ và tỉ lệ hàng đã xoá.
- [ ] Bảo trì dựa trên số đo trước sau, không theo lịch mù.

---

## 🔗 Cùng track

[[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP]] · Hub [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Clustered, nonclustered, row locator, uniqueifier, giới hạn khoá, included, filtered, delta store, trạng thái rowgroup | X1 |
| Rowgroup, segment, nén, khi nào dùng, ordered CCI | C1 |
| Segment elimination, batch mode, pushdown, gộp nền | Q1 |
| Ngưỡng 102.400 và 1.048.576 | L2 |
| Reorganize, rebuild, không ngưỡng cố định, statistics, fill factor, 10% | M3 |
| Mới ở 2025 | V1 |
| Giới hạn 32 cột khoá (cả clustered và nonclustered), 900 byte clustered, 1.700 byte nonclustered | M4 |

### Danh mục nguồn

- **X1** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-index-design-guide?view=sql-server-ver17
- **C1** https://learn.microsoft.com/en-us/sql/relational-databases/indexes/columnstore-indexes-overview?view=sql-server-ver17
- **Q1** https://learn.microsoft.com/en-us/sql/relational-databases/indexes/columnstore-indexes-query-performance?view=sql-server-ver17
- **L2** https://learn.microsoft.com/en-us/sql/relational-databases/indexes/columnstore-indexes-data-loading-guidance?view=sql-server-ver17
- **M3** https://learn.microsoft.com/en-us/sql/relational-databases/indexes/reorganize-and-rebuild-indexes?view=sql-server-ver17
- **V1** https://learn.microsoft.com/en-us/sql/sql-server/what-s-new-in-sql-server-2025
- **M4** https://learn.microsoft.com/en-us/sql/sql-server/maximum-capacity-specifications-for-sql-server?view=sql-server-ver17

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Các mục ◇ chưa đối chiếu: mặc định clustered của primary key, quy tắc thứ tự cột khi seek, forwarded record, delete bitmap và delete buffer, `ORDER BY` khi nạp, latch trang cuối và `OPTIMIZE_FOR_SEQUENTIAL_KEY`, DMV sử dụng index, cột `trim_reason_desc`, giới hạn dictionary, `COMPRESSION_DELAY`, filtered NCCI, `RESUMABLE`, `WAIT_AT_LOW_PRIORITY`, batch mode trên rowstore, so sánh PostgreSQL và InnoDB.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP|REL-MS-03 SQL Server: In-Memory OLTP]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing|REL-MS-05 SQL Server: execution plan, Query Store và parameter sniffing]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
