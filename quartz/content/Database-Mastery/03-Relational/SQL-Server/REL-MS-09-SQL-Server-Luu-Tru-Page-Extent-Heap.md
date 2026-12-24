---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, sql-server, relational, storage, page, extent, heap, pfs, gam, ghost-record, learning]
aliases: [SQL Server page extent, SQL Server heap, forwarded record, ghost cleanup, PFS GAM SGAM IAM, SQL Server storage internals]
---

# REL-MS-09 — SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup

> **Bài này dành cho ai?** Bạn đã hiểu heap và page của PostgreSQL, giờ cần biết SQL Server đặt byte ở đâu, ai quản lý chỗ trống, và vì sao một bảng "không đổi số dòng" vẫn đọc nhiều page hơn tháng trước.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bản đồ tổng quan: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Khi chèn một dòng, SQL Server tìm chỗ trống bằng những cấu trúc nào?
> 2. Một dòng 100 byte thật sự chiếm bao nhiêu chỗ trên page?
> 3. Heap khác bảng clustered ở điểm nào khi đọc qua index?
> 4. Forwarded record sinh ra lúc nào, và vì sao index không phải sửa?
> 5. `DELETE` xong, vì sao dung lượng chưa giảm?
> 6. Tại sao `PAGELATCH` trên page 1, 2, 3 của một file là chuyện cấp phát chứ không phải chuyện đĩa?

> [!summary] TL;DR
> 1. Data file là dãy **page 8 KiB**; 8 page liền nhau là một **extent 64 KiB**.
> 2. Cấp phát được ghi bằng bitmap: **GAM/SGAM** (mỗi extent một bit), **PFS** (mỗi page một byte), **IAM** (extent nào thuộc allocation unit nào).
> 3. Trong page, record mọc từ đầu, **slot array** 2 byte mỗi dòng mọc từ cuối; thứ tự logic nằm ở slot.
> 4. **Heap** định vị dòng bằng RID `file:page:slot`; `UPDATE` làm dòng phình quá chỗ trống sẽ để lại **forwarding pointer**.
> 5. Xoá ở leaf của index chỉ đánh dấu **ghost**; một task nền dọn sau.
> 6. Heap bị `DELETE` bằng row/page lock có thể giữ lại cả page rỗng.
> 7. Đo bằng `sys.dm_db_index_physical_stats` (mode `SAMPLED` hoặc `DETAILED` mới thấy forwarded và ghost).

---

## 0. Ẩn dụ: kho hàng có sổ quản lý

Data file là một kho chia thành ngăn bằng nhau (page), cứ 8 ngăn là một kệ (extent). Thủ kho không đi mở từng ngăn để tìm chỗ trống: có sổ ghi kệ nào chưa cấp (GAM), sổ ghi từng ngăn đầy cỡ nào (PFS), và mỗi mặt hàng có danh sách kệ của mình (IAM). Trong mỗi ngăn, mục lục dán ở đáy cho biết món thứ n nằm ở đâu (slot array).

---

## 1. Page, extent và các trang quản lý

Data file (`.mdf`, `.ndf`) được chia thành page đánh số từ 0, và I/O dữ liệu diễn ra theo đơn vị page. Transaction log (`.ldf`) **không** gồm page mà là chuỗi log record độ dài thay đổi. [PEG]

![[Database-Mastery/assets/dbm-rel-ms-09-allocation-map.svg]]

### 1.1 Extent: uniform và mixed

- **Uniform extent**: cả 8 page thuộc một object.
- **Mixed extent**: tối đa 8 object chia nhau.

Trước SQL Server 2016, bảng nhỏ lấy 8 page đầu từ mixed extent. Từ 2016, user database và `tempdb` mặc định cấp uniform extent (`MIXED_PAGE_ALLOCATION = OFF`), trừ 8 page đầu của một IAM chain; trace flag 1118 không còn tác dụng. `master`, `model`, `msdb` giữ hành vi cũ. [PEG]

Hệ quả: một bảng vài dòng trong user database vẫn có thể giữ cả một extent 64 KiB. Với hàng chục nghìn bảng nhỏ (mô hình mỗi tenant một schema), con số này đáng tính.

### 1.2 GAM, SGAM, PFS, IAM

| Trang | Đơn vị ghi | Trả lời câu hỏi | Vị trí |
|---|---|---|---|
| GAM | 1 bit mỗi extent (1 = trống) | Extent nào chưa cấp? | Page 2, lặp mỗi ~64.000 extent (~4 GiB) |
| SGAM | 1 bit mỗi extent (1 = mixed và còn page trống) | Mixed extent nào còn chỗ? | Page 3, cùng chu kỳ |
| PFS | 1 byte mỗi page | Page đã cấp chưa, đầy cỡ nào? | Page 1, 8088, 16176, … |
| IAM | bitmap theo extent | Extent nào của allocation unit này? | Cấp khi cần, nối thành chain |
| DCM | 1 bit mỗi extent | Đổi từ full backup gần nhất? | Cùng chu kỳ GAM |
| BCM | 1 bit mỗi extent | Bị bulk-logged sửa từ log backup trước? | Cùng chu kỳ GAM |

Toàn bộ theo [PEG]. PFS ghi độ đầy theo **bậc**: rỗng, 1–50%, 51–80%, 81–95%, 96–100%. Độ trống chỉ được duy trì cho page của **heap và LOB/text**: B-tree không cần, vì chỗ chèn do key quyết định; page đầy thì split, chuyển khoảng một nửa sang page mới. [PEG]

Thuật toán cấp phát ở mức khái niệm: xin uniform extent thì tìm bit 1 trên GAM rồi đặt 0; tìm mixed extent thì tìm bit 1 trên SGAM. Trong filegroup nhiều file, engine dùng **proportional fill**: file còn trống gấp đôi nhận gấp đôi số page. [PEG]

Kích thước file lệch nhau làm proportional fill dồn cấp phát vào file trống nhiều. Đây là lý do các file `tempdb` nên bằng nhau.

DCM giải thích vì sao thời gian differential backup tỷ lệ với số extent đã đổi, không theo cỡ database. [PEG]

### 1.3 Allocation unit

Mỗi partition của heap hoặc index có tối đa ba loại allocation unit: `IN_ROW_DATA` (luôn có), `ROW_OVERFLOW_DATA`, `LOB_DATA`. [PEG] Mỗi allocation unit có IAM chain riêng.

---

## 2. Bên trong một page

![[Database-Mastery/assets/dbm-rel-ms-09-data-page.svg]]

Page bắt đầu bằng **header 96 byte** (số page, loại page, object và index sở hữu). Cuối page là **slot array**, mỗi phần tử 2 byte chứa offset của một record. Xoá và update tạo lỗ; record mới có thể lấp vào lỗ, nên thứ tự byte không phản ánh thứ tự key. Thứ tự logic được giữ bằng slot array. [PEG]

### 2.1 Tính chỗ một dòng thật sự chiếm

Công thức ước lượng chính thức cho heap chưa nén [EHS]:

```
null_bitmap = 2 + (số_cột + 7) / 8                     (lấy phần nguyên)
var_data    = 2 + 2 * số_cột_biến_đổi + số_byte_dữ_liệu_biến_đổi
row_size    = fixed + var_data + null_bitmap + 4       (4 = row header)
rows/page   = 8096 / (row_size + 2)                    (2 = slot)
```

Ví dụ bảng `orders(id bigint, status tinyint, amount int, note varchar(200))`:

| `note` trung bình | row_size | dòng/page | page cho 10 triệu dòng | dung lượng |
|---|---|---|---|---|
| 20 byte | 13 + 24 + 3 + 4 = 44 | 176 | 56.819 | ~444 MiB |
| 200 byte | 13 + 204 + 3 + 4 = 224 | 35 | 285.715 | ~2,2 GiB |

Đây là số tính từ công thức, chưa đo trên server. Nó chưa gồm 14 byte versioning (mục 5.3), IAM, LOB hay nén.

### 2.2 Dòng lớn: row overflow và LOB

Phần in-row của một dòng tối đa **8.060 byte**. [PEG]

- Cột `varchar/nvarchar/varbinary/sql_variant` cộng lại vượt 8.060: engine đẩy cột **rộng nhất** trước sang `ROW_OVERFLOW_DATA`, để lại con trỏ 24 byte. Update làm dòng ngắn lại thì cột có thể được kéo về. [PEG]
- Cột `(max)`, `xml`, `json`: nằm in-row nếu còn chỗ; nếu không, dòng giữ con trỏ 16 byte tới cây page LOB. Điều khiển bằng `large value types out of row`. [PEG]

So với PostgreSQL ◇: TOAST nén và cắt giá trị thành chunk trong một bảng phụ khi tuple vượt khoảng 2 KB. SQL Server không tự nén dữ liệu tràn và ngưỡng đẩy ra cao hơn nhiều, nên bảng có cột văn bản vài KB dễ rơi vào cảnh mỗi page chỉ chứa một, hai dòng.

---

## 3. Heap

Bảng không có clustered index là **heap** (`index_id = 0`). Page dữ liệu của heap không theo thứ tự nào và không liên kết với nhau; thông tin nối duy nhất là IAM. Scan heap đi theo IAM nên đọc tuần tự theo vị trí trong file. [HEAP]

Dòng được định danh bằng **RID** 8 byte gồm file, page, slot. Nonclustered index trên heap chứa RID. Không có index thì tìm một dòng phải quét cả bảng. [HEAP]

So với PostgreSQL ◇: RID tương tự `ctid`. Khác biệt lớn: PostgreSQL ghi version mới thành tuple mới (có thể đổi `ctid`, index phải thêm entry trừ khi HOT), còn SQL Server sửa tại chỗ và chỉ dời dòng khi không còn đủ chỗ.

Heap hợp với bảng staging nạp rồi `TRUNCATE`; bảng bị update nhiều thì tài liệu khuyên không để heap. [HEAP]

---

## 4. Forwarded record

![[Database-Mastery/assets/dbm-rel-ms-09-forwarded-record.svg]]

Khi update làm record cần nhiều chỗ hơn page còn lại, heap chuyển record sang page khác và ghi **forwarding pointer** ở chỗ cũ. [HEAP] Nhờ đó RID không đổi và không nonclustered index nào phải cập nhật. Cái giá:

- Đọc qua index: tới page gốc, rồi theo con trỏ tới page thật.
- Scan: phải đi theo con trỏ, làm hỏng read-ahead. [HEAP]
- Một dòng logic thành hai record, nên `record_count` của heap có thể lớn hơn `COUNT(*)`. [IPS]

Bảng clustered không có forwarded record: dòng không vừa thì page split, và nonclustered index trỏ bằng clustering key nên vẫn đúng ◇.

---

## 5. Xoá, ghost record và dọn dẹp

### 5.1 Ghost record

Dòng bị xoá ở **leaf của index** không bị gỡ ngay mà được đánh dấu bằng một bit trong row header. Việc này làm `DELETE` nhanh hơn và phục vụ row-level locking cùng snapshot isolation, vốn có thể cần bản cũ. [GHOST]

Một **ghost cleanup task** chạy nền định kỳ sẽ gỡ thật. Task dùng **một thread cho mọi database** của instance, chỉ quét database được đánh dấu là có ghost, và bỏ qua database không lấy được shared lock để thử lại lần sau. [GHOST] Tài liệu không công bố chu kỳ chạy.

Hai bộ đếm cần phân biệt [IPS]:

| Cột | Nghĩa |
|---|---|
| `ghost_record_count` | ghost đã sẵn sàng để dọn |
| `version_ghost_record_count` | ghost còn bị giữ vì một transaction snapshot chưa kết thúc |

### 5.2 Heap rỗng nhưng không trả page

`DELETE` trên heap dùng row hoặc page lock có thể để lại **page rỗng vẫn thuộc heap**, object khác không dùng được. Muốn giải phóng: `DELETE ... WITH (TABLOCK)`, `TRUNCATE TABLE`, hoặc `ALTER TABLE ... REBUILD`. [DEL]

Với bảng làm hàng đợi (insert liên tục, delete liên tục) để dạng heap, đây là nguồn phình kinh điển.

### 5.3 Versioning thêm 14 byte

Khi bật `READ_COMMITTED_SNAPSHOT` hoặc snapshot isolation, có trigger, MARS, online index build, hay Accelerated Database Recovery (ADR), mỗi dòng được sửa hoặc chèn có thể mang thêm tới **14 byte** (số giao dịch và con trỏ tới version). Trang đang đầy có thể split chỉ vì phần thêm này. [RV]

---

## 6. Đo đạc

```sql
SELECT OBJECT_NAME(object_id) AS obj, index_id, alloc_unit_type_desc,
       page_count, avg_page_space_used_in_percent,
       avg_fragmentation_in_percent,
       forwarded_record_count, ghost_record_count, version_ghost_record_count
FROM sys.dm_db_index_physical_stats(DB_ID(), OBJECT_ID('dbo.orders'), NULL, NULL, 'SAMPLED');
```

| Mode | Đọc gì | Lưu ý [IPS] |
|---|---|---|
| `LIMITED` (mặc định) | ít page nhất; heap chỉ xem IAM, PFS | độ đầy, forwarded, ghost là `NULL` |
| `SAMPLED` | dưới 10.000 page thì đọc hết, trên đó khoảng 1% | heap: `avg_fragmentation_in_percent` trả 0, không có nghĩa là không phân mảnh |
| `DETAILED` | mọi page, mọi level | chậm nhất |

Mọi mode lấy lock `IS` trên bảng. [IPS]

Hai chỉ số khác nhau bản chất [RR]:

- **Fragmentation**: thứ tự logic lệch thứ tự vật lý. Ảnh hưởng đọc tuần tự lớn.
- **Page density**: page đầy bao nhiêu. Ảnh hưởng cả dung lượng, I/O và buffer pool. Tài liệu nhận định trong nhiều workload, tăng density lợi hơn giảm fragmentation.

Bộ đếm theo thời gian, từ `sys.dm_db_index_operational_stats`: `forwarded_fetch_count` (số lần đọc qua con trỏ), `leaf_ghost_count`, `leaf_allocation_count` (với index, mỗi lần cấp page là một page split). [IOS]

Xem một page cụ thể: `sys.dm_db_page_info` (từ SQL Server 2019) trả header, cờ ghost, bậc PFS. [PEG][DPI] `sys.dm_db_database_page_allocations` và `DBCC PAGE` không được hỗ trợ chính thức. [PEG]

---

## 7. Những vấn đề hóc búa

### 7.1 Bảng heap chậm dần dù số dòng không đổi

**Hiện tượng.** Logical reads của cùng một truy vấn tăng theo tháng.

**Nguyên nhân.** Update kéo dài cột `varchar` (ví dụ trạng thái, ghi chú) sinh forwarded record. Mỗi dòng bị dời tốn thêm một lần đọc khi đi qua index.

**Phát hiện.** `forwarded_record_count` (mode `SAMPLED`/`DETAILED`) và tốc độ tăng của `forwarded_fetch_count`. Tỷ lệ forwarded chỉ đáng lo khi `forwarded_fetch_count` thật sự tăng.

**Xử lý.** `ALTER TABLE dbo.t REBUILD` dọn một lần. Sửa gốc: tạo clustered index trên khoá hẹp, ổn định. Lưu ý tạo hoặc bỏ clustered index ghi lại cả bảng và dựng lại mọi nonclustered index. [HEAP]

**Giới hạn.** Rebuild trên bảng lớn tốn log và lock; `ONLINE = ON` phụ thuộc edition ◇.

### 7.2 Xoá 80% dữ liệu mà file và bảng không nhỏ lại

**Ba tầng khác nhau**, thường bị gộp làm một:

1. Record đã xoá nhưng còn là ghost: chờ task nền.
2. Page rỗng hoặc thưa vẫn thuộc object: heap cần `TABLOCK`/`REBUILD`; B-tree thưa cần `REORGANIZE`/`REBUILD`.
3. Extent đã trả cho database nhưng **file** không co: phải shrink file, và shrink dời page làm phân mảnh trở lại ◇.

**Phát hiện.** So `sys.dm_db_partition_stats` (reserved, used) trước và sau; đọc `avg_page_space_used_in_percent`.

**Xử lý.** Xoá theo lịch sử thì dùng partition và truncate/switch thay vì `DELETE`. Nếu bảng sẽ đầy lại, giữ nguyên dung lượng.

### 7.3 Ghost tích tụ

**Nguyên nhân có thể.** Tốc độ xoá vượt khả năng một thread cleanup; hoặc transaction snapshot cũ giữ version (`version_ghost_record_count` cao); hoặc ai đó đã bật trace flag 661 để tắt cleanup. Microsoft cảnh báo không nên tắt lâu dài: database phình, thêm I/O, page split, có thể hết chỗ; khi đã tắt, rebuild index là cách gỡ ghost. [GHOST]

**Phát hiện.**

```sql
SELECT DB_NAME(database_id) AS db, SUM(ghost_record_count) AS ghosts,
       SUM(version_ghost_record_count) AS version_ghosts
FROM sys.dm_db_index_physical_stats(NULL, NULL, NULL, NULL, 'SAMPLED')
GROUP BY database_id ORDER BY ghosts DESC;
```

Truy vấn này quét mọi database, đừng chạy giờ cao điểm.

**Xử lý.** Tìm transaction dài trước (`sys.dm_tran_active_snapshot_database_transactions` ◇). Chỉ rebuild/reorganize khi ghost thật sự làm chậm truy vấn.

### 7.4 ADR: version nằm ngay trong page

Với ADR (và các tính năng dựa trên nó), version cũ được lưu trong **persistent version store** của chính database: dòng nhỏ thì cả bản cũ nằm **in-row**, cỡ vừa thì lưu phần khác biệt in-row, lớn thì đẩy sang bảng nội bộ off-row. [RV] Tải ghi nhiều có thể làm page split nhiều hơn để chứa version in-row, và sinh thêm log. [ADR]

**Phát hiện.** Cột `total_inrow_version_payload_size_in_bytes` của `dm_db_index_physical_stats`; `persistent_version_store_size_kb` của `sys.dm_tran_persistent_version_store_stats`. [RV]

**Xử lý.** Tránh transaction dài và tỷ lệ abort cao vì cả hai cản cleaner; chừa chỗ cho PVS. [ADR]

### 7.5 Tranh chấp cấp phát: `PAGELATCH` trên PFS, GAM, SGAM

**Hiện tượng.** Nhiều session chờ `PAGELATCH_UP`/`PAGELATCH_EX`, resource dạng `2:1:1`, `2:1:3` (database 2 là `tempdb`). Page id chia hết cho 8088 cũng là PFS. [AC]

**Nguyên nhân.** Cấp và trả page phải sửa vài trang quản lý dùng chung. Đây là latch trên page trong bộ nhớ, đĩa nhanh hơn không giải quyết được.

**Engine đã cải thiện.** SQL Server 2019 cho cập nhật PFS dưới shared latch; 2022 cho cập nhật đồng thời GAM và SGAM. [TDB]

**Xử lý.** Nhiều data file `tempdb` cùng cỡ: số file bằng số logical processor nếu ≤ 8, ngược lại bắt đầu từ 8 rồi tăng theo bội 4 nếu còn tranh chấp. [TDB] Giảm tạo/xoá object tạm không cần thiết. Nếu chờ nằm ở **system table của tempdb** (metadata) thì là vấn đề khác, dùng memory-optimized tempdb metadata khi đã xác nhận. [TDB]

### 7.6 Fill factor: chữa split bằng cách làm bảng to ra

Fill factor chỉ áp lúc tạo, rebuild (và reorganize khi nén page lại), mặc định 0 tức đầy. Đặt 50 làm I/O và bộ nhớ để đọc cùng lượng dữ liệu gấp đôi. Key tăng dần thì chỗ trống chừa giữa index không bao giờ được dùng. [FF]

Chỉ hạ fill factor cho index đã đo được page split giữa index, ví dụ key GUID ngẫu nhiên; khoảng 70–95 khi rebuild. [FF][RR]

---

## 8. Phòng thí nghiệm (tự chạy)

> Các script dưới **chưa được chạy**: môi trường viết bài không có SQL Server. Kết quả nêu là kỳ vọng suy từ tài liệu. Dùng instance Developer/Express riêng, không chạy trên production.

```sql
CREATE DATABASE lab09; ALTER DATABASE lab09 SET RECOVERY SIMPLE;
GO
USE lab09;
CREATE TABLE dbo.h(id int IDENTITY, note varchar(2000) NOT NULL);
CREATE INDEX ix_h ON dbo.h(id);
INSERT dbo.h(note) SELECT TOP (100000) 'x'
FROM sys.all_objects a CROSS JOIN sys.all_objects b;

-- 1) trước khi update
SELECT index_id, page_count, avg_page_space_used_in_percent, forwarded_record_count
FROM sys.dm_db_index_physical_stats(DB_ID(),OBJECT_ID('dbo.h'),0,NULL,'DETAILED');

-- 2) làm dòng phình
UPDATE dbo.h SET note = REPLICATE('y', 500) WHERE id % 2 = 0;
-- chạy lại (1): kỳ vọng forwarded_record_count lớn, page_count tăng

SET STATISTICS IO ON;
SELECT MAX(LEN(note)) FROM dbo.h WITH (INDEX(ix_h)) WHERE id <= 1000;
SET STATISTICS IO OFF;

-- 3) dọn và đo lại
ALTER TABLE dbo.h REBUILD;

-- 4) xoá không TABLOCK rồi có TABLOCK, so page_count
DELETE dbo.h WHERE id <= 50000;
DELETE dbo.h WITH (TABLOCK) WHERE id > 50000;

-- 5) ghost: trên bảng clustered, giữ một transaction snapshot ở session khác rồi DELETE
ALTER DATABASE lab09 SET ALLOW_SNAPSHOT_ISOLATION ON;
```

Ở bước 5: tạo bảng có clustered primary key, session A `SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRAN; SELECT COUNT(*)`, session B xoá, rồi đọc `version_ghost_record_count`; commit A và đọc lại.

---

## 9. Hiểu lầm thường gặp

> [!warning]- "Page rỗng thì tự trả về"
> Không đúng cho heap bị xoá bằng row/page lock. [DEL]

> [!warning]- "Rebuild index là việc bảo trì bắt buộc hằng đêm"
> Rebuild tốn CPU, I/O, log. Đo density và fragmentation, và đo truy vấn có nhanh hơn không. Cải thiện sau rebuild đôi khi đến từ statistics mới: rebuild cập nhật statistics của index bằng full scan (trừ resumable và partitioned), reorganize thì không. [RR]

> [!warning]- "Fragmentation = 0 là khoẻ"
> Heap ở mode `SAMPLED` luôn trả 0. [IPS] Và một index liền mạch nhưng page đầy 40% vẫn lãng phí.

> [!warning]- "Forwarded record xuất hiện ở mọi bảng bị update"
> Chỉ ở heap. [IPS]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Bảng có row_size 500 byte. Một page heap chứa mấy dòng theo công thức?
> `8096 / 502 = 16` dòng.

> [!question]- Câu 2. Vì sao B-tree không cần PFS theo dõi độ trống?
> Chỗ chèn do key quyết định, không phải đi tìm page còn trống. [PEG]

> [!question]- Câu 3. `ghost_record_count = 0` nhưng `version_ghost_record_count` rất lớn. Làm gì?
> Tìm transaction snapshot chưa kết thúc; cleanup không thể gỡ khi version còn cần.

> [!question]- Câu 4. `dm_db_index_physical_stats` mode mặc định trả `forwarded_record_count = NULL`. Bảng không có forwarded record?
> Chưa biết. `LIMITED` không đọc nội dung page. [IPS]

> [!question]- Câu 5. Vì sao thêm đĩa NVMe không hết chờ `PAGELATCH_UP` trên `2:1:1`?
> Đó là latch trên page PFS trong bộ nhớ, không phải I/O.

---

## 11. Checklist thực hành

- [ ] Liệt kê các heap (`sys.indexes.type = 0`) và lý do mỗi cái còn là heap.
- [ ] Theo dõi `forwarded_fetch_count` cho heap bị update.
- [ ] Bảng hàng đợi dạng heap có cơ chế trả page.
- [ ] Đo density trước khi đặt fill factor.
- [ ] Data file trong một filegroup và file `tempdb` cùng kích thước, cùng growth.
- [ ] Tính trước 14 byte/dòng khi bật RCSI trên database lớn.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Tài liệu Microsoft cho SQL Server 2017 trở lên, có nội dung cho SQL Server 2025 (17.x). Các trang được đọc từ kho mã nguồn chính thức `MicrosoftDocs` trên GitHub; riêng trang ghost cleanup đọc trên Microsoft Learn.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Page, extent, slot array, GAM/SGAM/PFS/IAM/DCM/BCM, proportional fill, 8.060 byte, overflow | PEG |
| Heap, RID, forwarding pointer, IAM scan | HEAP |
| Công thức kích thước dòng | EHS |
| Ghost record, task một thread, TF 661 | GHOST |
| Mode quét, cột forwarded/ghost, lock IS | IPS |
| Bộ đếm vận hành | IOS |
| Page rỗng của heap sau DELETE | DEL |
| 14 byte, PVS in-row/off-row | RV |
| ADR: split, log, cleaner | ADR |
| Tranh chấp tempdb, số file, cải tiến 2019/2022 | TDB, AC |
| Density và fragmentation, statistics khi rebuild | RR |
| Fill factor | FF |

### Danh mục nguồn

- [PEG] Page and extent architecture guide: https://learn.microsoft.com/sql/relational-databases/pages-and-extents-architecture-guide
- [HEAP] Heaps: https://learn.microsoft.com/sql/relational-databases/indexes/heaps-tables-without-clustered-indexes
- [EHS] Estimate the size of a heap: https://learn.microsoft.com/sql/relational-databases/databases/estimate-the-size-of-a-heap
- [GHOST] Ghost record cleanup process guide: https://learn.microsoft.com/en-us/sql/relational-databases/ghost-record-cleanup-process-guide
- [IPS] sys.dm_db_index_physical_stats: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-db-index-physical-stats-transact-sql
- [IOS] sys.dm_db_index_operational_stats: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-db-index-operational-stats-transact-sql
- [DPI] sys.dm_db_page_info: https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-db-page-info-transact-sql
- [DEL] DELETE (Transact-SQL): https://learn.microsoft.com/sql/t-sql/statements/delete-transact-sql
- [RV] Transaction locking and row versioning guide: https://learn.microsoft.com/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide
- [ADR] Accelerated database recovery: https://learn.microsoft.com/sql/relational-databases/accelerated-database-recovery-concepts
- [TDB] tempdb database: https://learn.microsoft.com/sql/relational-databases/databases/tempdb-database
- [AC] Reduce allocation contention: https://learn.microsoft.com/troubleshoot/sql/database-engine/performance/recommendations-reduce-allocation-contention
- [RR] Reorganize and rebuild indexes: https://learn.microsoft.com/sql/relational-databases/indexes/reorganize-and-rebuild-indexes
- [FF] Specify fill factor: https://learn.microsoft.com/sql/relational-databases/indexes/specify-fill-factor-for-an-index

> Lưu ý trung thực: (1) Không lab hay câu SQL nào được chạy; bảng kích thước ở mục 2.1 là tính tay theo công thức. (2) Các điểm ◇ và nhận định sau chưa đối chiếu: so sánh với PostgreSQL, hành vi bảng clustered khi dòng phình, `ONLINE` theo edition, shrink làm phân mảnh, DMV snapshot transaction ở 7.3, page 0 là file header trong hình. (3) Hình forwarded record nói rebuild heap dựng lại nonclustered index: đây là kiến thức nền ◇. (4) Ngưỡng "khi nào đáng lo" và quy trình xử lý là gợi ý của bài.
>
> Về đường dẫn: nội dung được đọc từ file nguồn trong kho `MicrosoftDocs` (`sql-docs`, `SupportArticles-docs`) trên GitHub. Ngày 2026-12-24 đã đối chiếu từng link `learn.microsoft.com` với file nguồn tương ứng trong kho (link có tồn tại); không phải mọi trang đều được mở trực tiếp trên `learn.microsoft.com`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler|REL-MS-01 SQL Server: buffer pool, transaction log và scheduler]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
