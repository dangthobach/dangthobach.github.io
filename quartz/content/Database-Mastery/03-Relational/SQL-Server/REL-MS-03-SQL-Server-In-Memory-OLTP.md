---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, sql-server, relational, in-memory-oltp, hekaton, mvcc, optimistic-concurrency, hash-index, bw-tree, learning]
aliases: [In-Memory OLTP, Hekaton, memory-optimized table, Bw-tree, error 41302]
---

# REL-MS-03 — SQL Server: In-Memory OLTP

> **Bài này dành cho ai?** Bạn biết MVCC của PostgreSQL (vẫn dùng page, buffer, khoá hàng khi ghi) và muốn xem một engine bỏ hẳn page, khoá và latch trên đường dữ liệu thì trông thế nào, đổi lại phải chịu gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đọc trước: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]] (log, scheduler) và [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation]] (khoá, row versioning).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Memory-optimized" khác gì "bảng nằm trọn trong buffer pool"?
> 2. Không có khoá thì hai transaction sửa cùng hàng được xử lý ra sao?
> 3. Dữ liệu trong bộ nhớ sống sót qua crash bằng cách nào?
> 4. Chọn hash index hay nonclustered index, và `BUCKET_COUNT` bao nhiêu?
> 5. Vì sao một transaction đọc có thể thất bại vì transaction **khác** thất bại?
> 6. Hết bộ nhớ thì chuyện gì xảy ra, và cách giới hạn?

> [!summary] TL;DR (8 dòng)
> 1. Hàng là **khối riêng trong bộ nhớ**, có timestamp bắt đầu và kết thúc; không tổ chức thành page.
> 2. Đồng thời **lạc quan**: không khoá, phát hiện xung đột và kiểm tra lúc commit, thua thì retry.
> 3. Index chỉ sống trong bộ nhớ: **hash** (tra điểm) và **nonclustered** kiểu **Bw-tree** (khoảng, thứ tự).
> 4. Bền nhờ **transaction log** cộng **checkpoint file pair** (data và delta).
> 5. `SCHEMA_ONLY` bỏ I/O, mất dữ liệu khi restart.
> 6. Native compiled module cắt chi phí CPU cho mỗi transaction.
> 7. Toàn bộ dữ liệu phải vừa RAM; khởi đầu nên dự trù gấp đôi kích thước dự kiến.
> 8. Lợi ích đến từ tải đồng thời cao và đường ghi nghẽn latch, không phải phép màu cho mọi truy vấn.

---

## 0. Ẩn dụ: phiếu dán bảng thay vì sổ đóng quyển

Sổ đóng quyển (bảng theo page) buộc người sửa phải giữ cả trang. Bảng ghim phiếu thì khác: sửa nghĩa là ghim **phiếu mới**, ghi trên phiếu cũ "hết hiệu lực từ giờ X". Ai đến xem chọn phiếu có hiệu lực tại giờ mình vào phòng. Trước khi "chốt sổ", người sửa kiểm tra xem điều mình dựa vào có bị ai đổi không.

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Xuất hiện từ SQL Server 2014; nhiều hạn chế đã được gỡ ở 2016, 2017. Ví dụ computed column được hỗ trợ từ 2017. [N1]
> - SQL Server 2025 thêm khả năng **gỡ** container và filegroup memory-optimized sau khi xoá hết đối tượng In-Memory OLTP. [V1] Trước đó việc thêm filegroup này là một chiều ◇.
> - Availability group được tách sang REL-MS-12 theo đề cương.

---

## 2. Hai thứ thường bị nhầm

Bảng disk-based nằm trọn trong buffer pool vẫn là B-tree hay heap gồm page 8 KB, vẫn cần latch để bảo vệ cấu trúc page và lock để cô lập. In-Memory OLTP thiết kế lại lưu trữ, truy cập và xử lý cho dữ liệu trong bộ nhớ và đồng thời cao; tài liệu nói nó loại bỏ tranh chấp lock và latch giữa các transaction đồng thời. [I1] Demo của Microsoft nhấn mạnh hàng không tổ chức thành page nên insert đồng thời không chặn nhau, và ghi nhận lợi ích dưới 2 lần với tải một luồng. [I2]

Cần một filegroup `MEMORY_OPTIMIZED_DATA`:

```sql
ALTER DATABASE Shop ADD FILEGROUP imoltp CONTAINS MEMORY_OPTIMIZED_DATA;
ALTER DATABASE Shop ADD FILE (NAME = 'imoltp1', FILENAME = 'D:\data\imoltp1') TO FILEGROUP imoltp;

CREATE TABLE dbo.Cart
(
    CartId     bigint        NOT NULL PRIMARY KEY NONCLUSTERED HASH WITH (BUCKET_COUNT = 2000000),
    UserId     int           NOT NULL,
    UpdatedAt  datetime2     NOT NULL,
    Payload    nvarchar(4000) NULL,
    INDEX ix_user NONCLUSTERED (UserId, UpdatedAt)
)
WITH (MEMORY_OPTIMIZED = ON, DURABILITY = SCHEMA_AND_DATA);
```

---

## 3. Cấu trúc hàng và index

![[Database-Mastery/assets/dbm-rel-ms-03-phien-ban-va-hash.svg]]

### 3.1 Hàng

Header giữ **begin/end timestamp** cho row versioning và **con trỏ index** để xâu chuỗi. Cỡ header: `24 + 8 × số index` byte; phần thân tới 8.060 byte trong hàng, cột không vừa được đưa ra bảng nội bộ (từ 2016). [R2]

Hệ quả: **index được "khâu" vào hàng**. Thêm index là thêm con trỏ trong mọi hàng, và mọi index đều là covering: con trỏ dẫn thẳng tới hàng đủ cột, nên không có khái niệm `INCLUDE` hay key lookup. [N1]

Sửa một hàng nghĩa là tạo phiên bản mới; phiên bản cũ được garbage collection gỡ khi không còn transaction nào thấy được. [X1]

### 3.2 Hash index

Một mảng bucket 8 byte, mỗi bucket trỏ tới danh sách liên kết các entry. [X1] `BUCKET_COUNT` được làm tròn lên luỹ thừa của 2: 5.000.000 thành 8.388.608, tức 64 MB cho mỗi hash index. [M2] Tối đa 1.073.741.824; đổi bằng `ALTER TABLE ... ALTER INDEX ... REBUILD`. [X1]

Hướng dẫn [H1]:

- Lý tưởng 1 đến 2 lần số giá trị khoá phân biệt.
- `avg_chain_length` 1 là lý tưởng, tới 10 thường chấp nhận được.
- Tỉ lệ bucket rỗng 33% là mục tiêu tốt; dưới 10% là quá thấp.
- Tỉ lệ hàng trên giá trị phân biệt từ 10 trở lên thì dùng nonclustered index.

Hash index không làm range scan, không trả theo thứ tự, không tra theo phần đầu của khoá ghép. [I2] Phải cho **đủ mọi cột khoá** mới băm được.

### 3.3 Nonclustered index: Bw-tree

Một biến thể B-tree không latch [X1]:

- Trang cha trỏ tới con bằng **page ID logic**, tra qua **mapping table** để ra địa chỉ.
- **Không sửa tại chỗ**: thay đổi được gắn thêm thành **delta record** vào đầu chuỗi của page, cài bằng một thao tác nguyên tử trên mapping table ◇ (compare-and-swap).
- Khi chuỗi delta chạm 16 phần tử, page được hợp nhất và dựng lại.
- Page tới 8 KB thì split bằng hai bước nguyên tử; page dưới 10% hoặc còn một hàng thì merge bằng ba bước.

Nó không hỗ trợ scan ngược. [I2] Khai báo `DESC` nếu cần thứ tự giảm.

So với PostgreSQL: B-tree của PostgreSQL sửa trong page dưới buffer content lock và ghi WAL cho từng thay đổi index. ◇ Ở đây index **không được ghi log hay ghi đĩa**; chúng được dựng lại khi nạp dữ liệu. ◇

---

## 4. Giao dịch lạc quan

![[Database-Mastery/assets/dbm-rel-ms-03-vong-doi-giao-dich.svg]]

Mỗi câu lệnh thấy bảng như tại thời điểm logic bắt đầu **transaction**; không thể xảy ra deadlock 1205 trên bảng memory-optimized. [T3]

**Isolation** [T3]: hỗ trợ `SNAPSHOT`, `REPEATABLE READ`, `SERIALIZABLE`. `READ COMMITTED` chỉ dùng được ở chế độ autocommit; trong transaction tường minh sẽ lỗi 41368 trừ khi nâng lên `SNAPSHOT` bằng hint hoặc `MEMORY_OPTIMIZED_ELEVATE_TO_SNAPSHOT = ON`. Không có `READ UNCOMMITTED`.

**Các lỗi cần retry** [T3]:

| Lỗi | Ý nghĩa |
|---|---|
| 41302 | Sửa hoặc xoá hàng đã bị transaction khác sửa sau khi mình bắt đầu (phát hiện ngay) |
| 41305 | Validation `REPEATABLE READ` thất bại: hàng đã đọc bị đổi và commit |
| 41325 | Validation `SERIALIZABLE` thất bại: có phantom trong khoảng đã scan |
| 41301 | Phụ thuộc commit: đã đọc dữ liệu của transaction sau đó không commit được |

`41305` và `41325` cũng có thể đến từ vi phạm khoá chính, unique, khoá ngoại do đồng thời. [T3]

**Commit**: validation (gán end timestamp, kiểm tra), ghi log và flush, trả điều khiển, rồi báo cho các transaction phụ thuộc. Transaction còn phụ thuộc chưa được gửi result set cho client. [T3] Giới hạn 8 commit dependency chỉ tồn tại ở SQL Server 2016 (lỗi 41839). [T3]

---

## 5. Độ bền và khôi phục

Hai mức [I1]:

- `SCHEMA_AND_DATA` (mặc định): thay đổi được ghi vào transaction log lúc commit.
- `SCHEMA_ONLY`: không I/O cho dữ liệu; sau restart còn schema, mất dữ liệu.

Log dùng **chung luồng** với bảng disk-based và phải tới đĩa trước khi báo commit. [D2] Một tiến trình nền sinh từ log các **checkpoint file pair** [D2]:

- **Data file**: hàng được chèn, nối theo thứ tự log. Cỡ mục tiêu khoảng 128 MB trên máy trên 16 GB RAM (16 MB nếu ít hơn; chế độ large checkpoint 1 GB).
- **Delta file**: danh sách hàng đã xoá, đi cặp với data file cùng dải transaction.
- **Merge**: các cặp kề nhau nhiều hàng chết được gộp lại.

Ghi chỉ nối thêm: không sửa tại chỗ trên đĩa. Khi database online, các cặp file được **nạp song song** vào bộ nhớ, delta lọc hàng đã xoá, sau đó áp phần log đuôi. [D2] Vì vậy **thời gian khôi phục tỉ lệ với lượng dữ liệu** phải nạp. Đĩa cho các cặp file đang hoạt động có thể tới gấp đôi kích thước bảng bền trong bộ nhớ. [D2]

---

## 6. Bộ nhớ

Ước lượng [M2]:

```
row      = 24 + 8 × số_index + dữ liệu cột
hash     = BUCKET_COUNT (làm tròn 2^n) × 8 byte
range    ≈ (8 + tổng cỡ cột khoá) × số hàng có khoá phân biệt
versions = giây của transaction dài nhất × đỉnh update/delete mỗi giây × row
```

Khuyến nghị khởi đầu gấp đôi kích thước bảng và index dự kiến rồi đo. [M2]

Mặc định database dùng resource pool `default`; nên gắn vào pool riêng để giới hạn và đo được. [P2] Tỉ lệ bộ nhớ của pool mà In-Memory OLTP được dùng trước khi lỗi OOM phụ thuộc target memory [P2]:

| Target | ≤ 8 GB | ≤ 16 GB | ≤ 32 GB | ≤ 96 GB | > 96 GB |
|---|---|---|---|---|---|
| Phần dùng được | 70% | 75% | 80% | 85% | 90% |

---

## 7. Native compiled module

Procedure, trigger và scalar UDF có thể được biên dịch thành mã máy [I1], giảm số lệnh CPU cho mỗi transaction. Đổi lại: chỉ truy cập bảng memory-optimized, không dùng được bảng disk-based hay `tempdb`, không nằm trong distributed transaction. [N1] Bảng memory-optimized vẫn dùng được từ T-SQL thường ("interop").

```sql
CREATE PROCEDURE dbo.usp_TouchCart @CartId bigint
WITH NATIVE_COMPILATION, SCHEMABINDING
AS BEGIN ATOMIC
    WITH (TRANSACTION ISOLATION LEVEL = SNAPSHOT, LANGUAGE = N'us_english')
    UPDATE dbo.Cart SET UpdatedAt = SYSUTCDATETIME() WHERE CartId = @CartId;
END;
```

---

## 8. Những vấn đề hóc búa

### 8.1 Hàng nóng: lạc quan biến thành bão retry

**Hiện tượng.** Đưa bộ đếm tồn kho vào bảng memory-optimized để "hết khoá", thông lượng lại giảm, lỗi 41302 dày đặc.

**Cơ chế.** Xung đột ghi không chờ mà **huỷ ngay**. [T3] Với một hàng bị N phiên cùng sửa, gần như chỉ một bên thắng mỗi vòng, công của N−1 bên bị vứt; retry tức thì làm họ đụng lại nhau.

**Đo.** ◇ Đếm lỗi theo mã ở ứng dụng; performance counter của XTP transactions.

**Xử lý.** Retry có giới hạn và jitter; chia hàng nóng thành nhiều shard rồi cộng khi đọc; tuần tự hoá theo khoá ở tầng ứng dụng hoặc hàng đợi; hoặc giữ bảng đó ở dạng disk-based, nơi xếp hàng chờ khoá rẻ hơn làm lại. Giới hạn: cơ chế lạc quan chỉ tốt khi xung đột hiếm.

### 8.2 Ứng dụng không retry

**Hiện tượng.** Sau khi chuyển bảng, lỗi lác đác lọt tới người dùng.

**Cơ chế.** Code cũ chỉ xử lý 1205; nay có 41302, 41305, 41325, 41301. Mẫu retry của tài liệu bắt cả bốn mã này cùng 41823, 41840, 41839 và 1205, và khuyên retry phía client. [T3]

**Xử lý.** Retry **toàn bộ** transaction, gồm cả phần đọc. Với Spring, đặt retry bên ngoài `@Transactional` và nhận diện theo vendor code ◇. Thao tác ngoài database trong transaction phải idempotent.

### 8.3 `BUCKET_COUNT` sai

**Hiện tượng.** Tra theo khoá chính chậm dần theo tăng trưởng; hoặc bộ nhớ phình bất thường.

**Cơ chế.** Mảng bucket cố định, không tự lớn theo dữ liệu. [I3] Quá ít bucket thì chuỗi dài; khoá trùng nhiều thì chuỗi dài **dù bucket nhiều** (cùng giá trị luôn vào cùng bucket).

**Đo.**

```sql
SELECT OBJECT_NAME(object_id), index_id, total_bucket_count, empty_bucket_count,
       avg_chain_length, max_chain_length
FROM sys.dm_db_xtp_hash_index_stats;
```

Chuỗi trung bình trên 10 mà bucket rỗng trên 10% là dấu hiệu trùng khoá, không phải thiếu bucket. [H1] DMV này quét toàn bộ nên đừng chạy liên tục trên bảng lớn ◇.

**Xử lý.** Rebuild index với số bucket mới, hoặc đổi sang nonclustered. [X1][H1]

### 8.4 Transaction dài chặn garbage collection

**Hiện tượng.** Bộ nhớ tăng dù số hàng không đổi.

**Cơ chế.** Phiên bản cũ chỉ được gỡ khi không còn transaction đang chạy nào có thể thấy nó. ◇ Lượng phiên bản tồn đọng xấp xỉ tuổi transaction dài nhất nhân tốc độ update/delete. [M2] Đây là anh em của việc VACUUM bị snapshot cũ cản ở PostgreSQL ◇.

**Đo.** ◇ `sys.dm_db_xtp_transactions`, `sys.dm_db_xtp_gc_cycle_stats`, `sys.dm_db_xtp_table_memory_stats`.

**Xử lý.** Transaction ngắn; không để báo cáo dài chạy trên bảng ghi nóng.

### 8.5 Hết bộ nhớ

**Hiện tượng.** Insert và update bắt đầu thất bại với lỗi OOM; đọc vẫn chạy ◇.

**Cơ chế.** Bảng memory-optimized không tràn ra đĩa. Giới hạn là phần trăm của pool theo bảng ở mục 6. [P2] Bộ nhớ của hàng đã `DELETE` được thu hồi ở nền khi có workload; hệ thống nhàn rỗi không thu ngay. [I3] File checkpoint trên đĩa cần thêm checkpoint và log backup mới đi hết vòng đời. [D2]

**Xử lý.** Pool riêng với `MIN_MEMORY_PERCENT = MAX_MEMORY_PERCENT` [P2]; cảnh báo ở ngưỡng thấp hơn giới hạn; chính sách xoá dữ liệu cũ. ◇ Khi đã OOM: tăng pool trước rồi mới xoá, vì xoá cũng cần thao tác được.

### 8.6 Khởi động và failover chậm

**Hiện tượng.** Restart xong database ở trạng thái recovering rất lâu.

**Cơ chế.** Phải nạp toàn bộ cặp data/delta và áp log đuôi trước khi online. [D2] Index được dựng lại trong lúc nạp ◇.

**Xử lý.** Đặt container trên đĩa đọc tuần tự nhanh, nhiều container trên nhiều ổ ◇; giữ log backup và checkpoint đều để log đuôi ngắn; tính thời gian này vào RTO và **đo thật**.

### 8.7 Kỳ vọng sai về tốc độ

**Hiện tượng.** Chuyển bảng xong, độ trễ không đổi.

**Cơ chế.** Nút thắt nằm ở chỗ khác: flush log vẫn phải chờ đĩa [I3]; truy vấn tổng hợp khoảng lớn không nhanh hơn, tài liệu gợi ý columnstore cho việc đó [I1].

**Xử lý.** Đo wait trước (REL-MS-01). Ứng viên tốt: tra điểm và insert đồng thời cao, `PAGELATCH` là nút thắt, session state, staging, thay temp table. [I1]

---

## 9. Giới hạn đáng nhớ

Không hỗ trợ [N1]: `TRUNCATE TABLE`, làm đích của `MERGE`, filtered index, nén `DATA_COMPRESSION`, full-text, sửa cột khoá chính, clustered index, khoá ngoại tới bảng disk-based, database snapshot, `AUTO_CLOSE`. `DBCC CHECKDB` **bỏ qua** bảng memory-optimized, nên kế hoạch kiểm tra toàn vẹn phải tính riêng (ví dụ restore thử từ backup ◇).

---

## 10. Phòng thí nghiệm

> [!warning] Các lab dưới đây CHƯA được chạy
> Môi trường viết bài không chạy SQL Server. Kết quả là **kỳ vọng theo tài liệu**.

**Lab 1 — Xung đột 41302.** A: `BEGIN TRAN; UPDATE dbo.Cart WITH (SNAPSHOT) SET UserId = 2 WHERE CartId = 1;` B: chạy cùng câu. Kỳ vọng B nhận 41302 **ngay**, không chờ. So với bảng disk-based, nơi B bị chặn.

**Lab 2 — Validation.** A: `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; BEGIN TRAN;` đọc hàng 1 với hint tương ứng. B: sửa hàng 1, commit. A: commit. Kỳ vọng 41305.

**Lab 3 — Chuỗi hash.** Tạo bảng với `BUCKET_COUNT = 1024`, chèn 1 triệu hàng, đọc DMV ở 8.3. Kỳ vọng chuỗi trung bình khoảng 1000. Rebuild lên 2 triệu bucket rồi đo lại.

**Lab 4 — Độ bền.** Tạo một bảng `SCHEMA_ONLY` và một `SCHEMA_AND_DATA`, chèn dữ liệu, restart instance thử. Kỳ vọng chỉ bảng thứ hai còn dữ liệu.

---

## 11. Hiểu lầm thường gặp

> [!question]- "Memory-optimized nghĩa là không ghi đĩa"
> Mặc định vẫn ghi log lúc commit và có checkpoint file. [I1][D2]

> [!question]- "Không khoá nghĩa là không xung đột"
> Xung đột vẫn có, được trả lời bằng lỗi thay vì chờ. [T3]

> [!question]- "Pin bảng vào RAM là đủ"
> Cấu trúc page, lock, latch vẫn còn nếu không đổi engine lưu trữ.

> [!question]- "`SNAPSHOT` ở đây tốn `tempdb`"
> Phiên bản nằm trong bộ nhớ của In-Memory OLTP; hệ row versioning dựa `tempdb` là của bảng disk-based. [T3]

> [!question]- "Đặt `BUCKET_COUNT` thật lớn là miễn phí"
> Mỗi bucket 8 byte [M2] và scan toàn index phải đi qua cả bucket rỗng ◇.

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Bảng có 3 index, mỗi hàng 200 byte dữ liệu. Cỡ một phiên bản?
> 24 + 8×3 + 200 = 248 byte.

> [!question]- Câu 2. Truy vấn `WHERE UserId = 5` trên hash index `(UserId, UpdatedAt)`?
> Không dùng được để seek: thiếu cột khoá thứ hai.

> [!question]- Câu 3. Transaction chỉ đọc vẫn nhận 41301. Vì sao?
> Nó đã đọc dữ liệu của một transaction đang commit, sau đó transaction kia thất bại.

> [!question]- Câu 4. Chuỗi trung bình 500, bucket rỗng 95%. Tăng bucket có giúp?
> Gần như không: vấn đề là khoá trùng. Dùng nonclustered index.

> [!question]- Câu 5. Vì sao xoá nhiều hàng không làm bộ nhớ giảm ngay?
> Phiên bản còn chờ garbage collection, còn file trên đĩa chờ checkpoint, merge và cắt log.

---

## 13. Checklist thực hành

- [ ] Đã đo và chứng minh nút thắt là latch, lock hoặc CPU trên đường OLTP.
- [ ] Mọi đường ghi vào bảng có retry cho 41302, 41305, 41325, 41301.
- [ ] `BUCKET_COUNT` tính theo dữ liệu vài năm tới; có giám sát độ dài chuỗi.
- [ ] Database gắn resource pool riêng, có cảnh báo bộ nhớ.
- [ ] Đã đo thời gian recovery với khối lượng thật.
- [ ] Đã rà danh sách tính năng không hỗ trợ và kế hoạch kiểm tra toàn vẹn.

---

## 🔗 Cùng track

[[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation]] · Hub [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Kịch bản dùng, hai mức durability, loại module biên dịch được | I1 |
| Hàng không theo page, không scan ngược, hạn chế hash | I2 |
| Lợi ích khi chạy một luồng, kích thước hash cố định, thu hồi bộ nhớ, log là nút thắt | I3 |
| Bw-tree, delta 16, split/merge, hash array, bucket tối đa, GC | X1 |
| Header, giới hạn hàng | R2 |
| Isolation, mã lỗi, validation, commit dependency, retry | T3 |
| Checkpoint file pair, merge, recovery, dung lượng đĩa | D2 |
| Công thức bộ nhớ | M2 |
| Resource pool và tỉ lệ | P2 |
| Ngưỡng bucket và chuỗi | H1 |
| Tính năng không hỗ trợ | N1 |
| Thay đổi ở 2025 | V1 |

### Danh mục nguồn

- **I1** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/overview-and-usage-scenarios?view=sql-server-ver17
- **I2** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/indexes-for-memory-optimized-tables?view=sql-server-ver17
- **I3** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/sample-database-for-in-memory-oltp?view=sql-server-ver17
- **X1** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-index-design-guide?view=sql-server-ver17
- **R2** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/table-and-row-size-in-memory-optimized-tables?view=sql-server-ver17
- **T3** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/transactions-with-memory-optimized-tables?view=sql-server-ver17
- **D2** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/durability-for-memory-optimized-tables?view=sql-server-ver17
- **M2** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/estimate-memory-requirements-for-memory-optimized-tables?view=sql-server-ver17
- **P2** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/bind-a-database-with-memory-optimized-tables-to-a-resource-pool?view=sql-server-ver17
- **H1** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/hash-indexes-for-memory-optimized-tables?view=sql-server-ver17
- **N1** https://learn.microsoft.com/en-us/sql/relational-databases/in-memory-oltp/transact-sql-constructs-not-supported-by-in-memory-oltp?view=sql-server-ver17
- **V1** https://learn.microsoft.com/en-us/sql/sql-server/what-s-new-in-sql-server-2025

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Bố cục từng trường của row header chỉ có trong hình của tài liệu, tôi không đọc được, nên chỉ nêu begin/end timestamp và con trỏ index. (3) Các mục ◇ chưa đối chiếu: compare-and-swap, việc index không được ghi log và được dựng lại khi nạp, điều kiện của garbage collection, hành vi khi OOM, tên một số DMV và counter, so sánh PostgreSQL.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-16-TSQL-Procedure-Trigger-Loi-Va-Giao-Dich|REL-MS-16 T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
