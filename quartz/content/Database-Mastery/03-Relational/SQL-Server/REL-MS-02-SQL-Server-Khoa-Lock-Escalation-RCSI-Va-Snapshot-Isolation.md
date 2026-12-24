---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, sql-server, relational, locking, lock-escalation, rcsi, snapshot-isolation, deadlock, optimized-locking, learning]
aliases: [SQL Server locking, lock escalation, RCSI, SQL Server snapshot isolation, optimized locking, error 1205, error 3960]
---

# REL-MS-02 — SQL Server: khoá, lock escalation, RCSI và snapshot isolation

> **Bài này dành cho ai?** Bạn quen PostgreSQL, nơi đọc không chặn ghi theo mặc định. Trên SQL Server cài đặt, `READ COMMITTED` mặc định đọc **bằng khoá**, nên một câu `SELECT` có thể bị một `UPDATE` chặn. Bài này giải thích cơ chế đó, cách tắt nó bằng row versioning, và cái giá.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Nền tảng buffer, log, worker và ADR: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao thêm `IS`, `IX` mà không chỉ khoá hàng?
> 2. Vì sao cần `U` lock khi đã có `S` và `X`?
> 3. Khi nào hàng nghìn khoá hàng biến thành một khoá bảng, và vì sao escalation có thể "làm sập" hệ thống?
> 4. RCSI và `SNAPSHOT` khác nhau thế nào khi **ghi**?
> 5. Bật RCSI thì ứng dụng nào có thể sai logic mà không báo lỗi?
> 6. Optimized locking giữ khoá gì tới lúc commit?

> [!summary] TL;DR (8 dòng)
> 1. Khoá có **phân cấp** (bảng, page, hàng) và **intent lock** để phát hiện xung đột mà không phải quét.
> 2. `READ COMMITTED` kiểu khoá lấy `S` và thả sau khi đọc; `X` giữ tới hết transaction.
> 3. **Escalation**: từ 5.000 khoá một câu lệnh trên một bảng/index, hoặc khi bộ nhớ khoá vượt ngưỡng; luôn lên bảng hoặc partition.
> 4. **RCSI** đổi `READ COMMITTED` sang đọc phiên bản, theo từng câu lệnh.
> 5. **SNAPSHOT** nhất quán cả transaction và huỷ khi xung đột ghi (lỗi 3960).
> 6. Phiên bản nằm ở `tempdb`, hoặc trong chính database khi bật ADR.
> 7. Deadlock monitor kiểm tra mỗi 5 giây, nạn nhân nhận lỗi 1205.
> 8. **Optimized locking** (SQL Server 2025, tắt mặc định) thay nhiều khoá hàng bằng một khoá trên TID.

---

## 0. Ẩn dụ: thư viện và bảng báo "đang có người bên trong"

Muốn sơn lại **cả toà nhà**, người thợ không thể đi mở từng phòng để xem có ai. Vì thế ai vào một phòng phải gắn trước một tấm bảng ở cửa toà nhà và cửa tầng: "bên dưới có người đang đọc" (IS) hoặc "đang sửa" (IX). Thợ sơn chỉ cần nhìn bảng ở cửa chính.

| Thư viện | SQL Server |
|---|---|
| Toà nhà, tầng, cuốn sách | Bảng, page, key/RID |
| Bảng báo ở cửa | Intent lock |
| Thủ thư mệt vì giữ 10.000 chìa, đổi lấy một chìa toà nhà | Lock escalation |
| Cho người đọc bản photo cũ | Row versioning |

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - SQL Server 2025 (17.x) là bản chính hiện hành. Optimized locking có ở bản này, **tắt mặc định**, bật theo từng database đã có ADR; Azure SQL luôn bật. [O1]
> - Trên Azure SQL Database RCSI bật sẵn [O1]; ◇ bản cài đặt mặc định `READ_COMMITTED_SNAPSHOT OFF`.
> - Các bản cũ hơn 2025 không có optimized locking.

---

## 2. Lock mode và phân cấp

### 2.1 Các mode

| Mode | Dùng khi | Ghi chú [G1] |
|---|---|---|
| `S` | Đọc | Thả sau khi đọc, trừ `REPEATABLE READ` trở lên hoặc hint |
| `U` | Đọc để chuẩn bị sửa | Tương thích `S`, mỗi tài nguyên chỉ một `U` |
| `X` | Sửa | Chỉ đọc bẩn (`NOLOCK`) đi qua được |
| `IS`, `IX`, `SIX` | Báo trước khoá ở mức thấp hơn | |
| `Sch-S`, `Sch-M` | Giữ ổn định schema, DDL | `Sch-M` chặn mọi thứ |
| `BU` | Bulk load với `TABLOCK` | |
| `RangeS-S`, `RangeI-N`... | Chống phantom | Chỉ ở `SERIALIZABLE` |

Ma trận cốt lõi [G1] (hàng: xin; cột: đang giữ):

| | IS | S | U | IX | SIX | X |
|---|---|---|---|---|---|---|
| IS | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| S | ✓ | ✓ | ✓ | ✗ | ✗ | ✗ |
| U | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ |
| IX | ✓ | ✗ | ✗ | ✓ | ✗ | ✗ |
| SIX | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |
| X | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |

### 2.2 Vì sao có `U`

Không có `U`, hai transaction cùng làm "đọc rồi sửa" một hàng sẽ cùng giữ `S`, rồi cùng xin `X` và chờ nhau: **conversion deadlock**. Vì chỉ một bên được giữ `U`, bên thứ hai phải chờ ngay từ bước đọc. [G1]

### 2.3 Key-range

Ở `SERIALIZABLE`, khoá không chỉ đặt lên hàng tồn tại mà lên **khoảng giữa các key của index**, để không ai chèn thêm hàng khớp điều kiện. [G1] ◇ Không có index phù hợp thì phạm vi bị khoá rộng, có khi cả bảng. PostgreSQL đạt `SERIALIZABLE` theo hướng khác: theo dõi phụ thuộc và huỷ transaction (SSI), không chặn. ◇

---

## 3. Lock escalation

![[Database-Mastery/assets/dbm-rel-ms-02-escalation.svg]]

Mỗi khoá tốn khoảng 100 byte bộ nhớ. [G1] Để chặn chi phí đó, engine **đổi nhiều khoá mịn lấy một khoá thô**:

- Ngưỡng theo câu lệnh: ít nhất **5.000** khoá trên một tham chiếu bảng hoặc index; kiểm tra lại sau mỗi **1.250** khoá mới. [G1]
- Ngưỡng theo bộ nhớ: khi `locks = 0` (mặc định), 24% bộ nhớ Database Engine; khi đặt `locks` khác 0 là 40% giá trị đó. [G1]
- Đích: **khoá bảng** `S` hoặc `X`, không bao giờ là page. [E1]
- Bảng partition: với `LOCK_ESCALATION = AUTO` thì lên mức partition. [G1] Nhưng `AUTO` có thể sinh deadlock giữa các partition; đặt `TABLE` tránh được, đổi lại giảm đồng thời. [K1]
- Không lấy được khoá thô vì xung đột thì giữ nguyên khoá mịn và thử lại sau. [G1]

Hint `ROWLOCK` **không** ngăn escalation. [E1]

Ba cách kiểm soát, theo thứ tự nên dùng [E1]:

1. Chia thao tác lớn thành lô nhỏ, mỗi lô một transaction.
2. Giảm số khoá phải lấy: index đúng, predicate SARGable, covering index.
3. Công tắc: `ALTER TABLE ... SET (LOCK_ESCALATION = DISABLE)`, trace flag 1211/1224 cho cả instance. Microsoft chỉ khuyên dùng tạm; không escalation thì có thể hết bộ nhớ khoá, lỗi 1204 và rollback. [E1]

PostgreSQL không có escalation cho khoá hàng vì khoá hàng được đánh dấu ngay trên tuple. ◇

---

## 4. Row versioning: RCSI và SNAPSHOT

![[Database-Mastery/assets/dbm-rel-ms-02-ba-cach-doc.svg]]

### 4.1 Cơ chế

Đây là copy-on-write: trước khi sửa hoặc xoá, bản cũ được cất vào **version store** cho transaction nào cần trạng thái trước đó; mỗi phiên bản mang số thứ tự transaction (XSN). [G2] Version store nằm ở **`tempdb`**, hoặc **trong chính database** nếu bật ADR. [G2]

Mỗi hàng có thể mang thêm tới **14 byte** (XSN và con trỏ phiên bản), được thêm khi sửa hoặc chèn lúc RCSI/SNAPSHOT bật, bảng có trigger, dùng MARS, online index build, hoặc ADR. [G2] Với hàng trung bình 100 byte, bảng có thể phình tới 14% và gây page split; hạ fill factor có thể giúp. [G2]

Với ADR, phiên bản nhỏ nằm trọn trong hàng, cỡ vừa lưu dạng delta trong hàng, cỡ lớn ra bảng nội bộ. [G2]

### 4.2 Bật

```sql
ALTER DATABASE Shop SET READ_COMMITTED_SNAPSHOT ON;    -- cần là kết nối duy nhất
ALTER DATABASE Shop SET ALLOW_SNAPSHOT_ISOLATION ON;   -- qua trạng thái PENDING_ON
```

`READ_COMMITTED_SNAPSHOT` chỉ đổi được khi không còn kết nối khác trong database; `ALLOW_SNAPSHOT_ISOLATION` đi qua `PENDING_ON` tới khi các transaction đang sửa kết thúc. [G2] Ứng dụng đang dùng `READ COMMITTED` tự hưởng RCSI; `SNAPSHOT` thì phải đặt tường minh trước khi transaction bắt đầu. [G2]

### 4.3 So sánh

| | READ COMMITTED (khoá) | RCSI | SNAPSHOT | SERIALIZABLE (khoá) |
|---|---|---|---|---|
| Đọc chặn ghi | Có (ngắn) | Không | Không | Có (tới commit) |
| Ảnh nhất quán | Không bảo đảm | Theo câu lệnh | Theo transaction | Theo khoá giữ |
| Khi ghi đụng nhau | Chờ | Chờ, rồi làm tiếp trên bản mới | Lỗi 3960 | Chờ, có thể deadlock |
| Write skew | Có | Có | Có ◇ | Không |

Khác biệt khi ghi (không optimized locking): `READ COMMITTED` dùng `U` lock để chọn hàng, **không** phát hiện xung đột cập nhật; `SNAPSHOT` chọn hàng bằng phiên bản và **huỷ transaction** khi xung đột. [G2] `SNAPSHOT` còn thất bại nếu DDL đồng thời đổi đối tượng nó tham chiếu, và không hỗ trợ distributed transaction. [G2]

`SERIALIZABLE` của PostgreSQL khác `SNAPSHOT` ở đây: nó dùng phiên bản **và** phát hiện phụ thuộc đọc-ghi. `REPEATABLE READ` của PostgreSQL mới là thứ tương đương `SNAPSHOT`. ◇

---

## 5. Deadlock

Lock monitor tìm chu trình mỗi **5 giây**, rút xuống tới 100 ms khi đang liên tục phát hiện deadlock. [K1] Nạn nhân là phiên có `DEADLOCK_PRIORITY` thấp hơn; bằng nhau thì phiên rollback rẻ hơn. [K1] Nạn nhân bị huỷ batch, rollback và nhận **lỗi 1205**. [K1]

Tài nguyên tham gia deadlock không chỉ là khoá: còn worker thread, memory grant, exchange của parallel query và MARS. [K1] Session `system_health` mặc định ghi `xml_deadlock_report`. [K1]

---

## 6. Optimized locking

![[Database-Mastery/assets/dbm-rel-ms-02-optimized-locking.svg]]

Hai thành phần [O1]:

**TID locking.** Mỗi hàng bị sửa được đóng dấu transaction ID. Transaction giữ **một** khoá `X` trên TID của mình; ai cần chờ thì xin `S` trên TID đó. Khoá page và hàng vẫn được lấy để sửa nhưng **thả ngay** sau mỗi hàng.

**Lock after qualification (LAQ).** Điều kiện `WHERE` được xét trên phiên bản đã commit mới nhất **mà không khoá**; chỉ hàng thoả mới bị khoá `X`. LAQ **cần RCSI**. Nếu phải xét lại mà toán tử trong plan không hỗ trợ, câu lệnh bị huỷ và chạy lại không dùng LAQ (sự kiện `lock_after_qual_stmt_abort`).

LAQ **không** dùng khi: có hint `UPDLOCK`, `READCOMMITTEDLOCK`, `XLOCK`, `HOLDLOCK`; isolation khác `READ COMMITTED` hoặc RCSI tắt; bảng có columnstore; DML gán biến; `OUTPUT` vào table variable hoặc trả result set; câu lệnh dùng hơn một seek/scan để đọc hàng bị sửa; `MERGE`; hoặc heuristic tự tắt. [O1]

```sql
ALTER DATABASE Shop SET ACCELERATED_DATABASE_RECOVERY = ON;
ALTER DATABASE Shop SET OPTIMIZED_LOCKING = ON;
SELECT name, is_optimized_locking_on FROM sys.databases;
```

Wait mới: `LCK_M_S_XACT_READ`, `LCK_M_S_XACT_MODIFY`, `LCK_M_S_XACT`. [O1]

---

## 7. Những vấn đề hóc búa

### 7.1 Blocking đầu chuỗi là một phiên đang ngủ

**Hiện tượng.** Hàng trăm request chờ `LCK_M_*`; phiên đầu chuỗi ở trạng thái `sleeping`, không chạy câu nào.

**Cơ chế.** Ứng dụng mở transaction, sửa hàng, rồi đi làm việc khác (gọi HTTP, chờ người dùng), hoặc client timeout huỷ câu lệnh nhưng **không rollback**. Khoá `X` giữ tới khi transaction kết thúc. [G1] Request chờ vẫn giữ worker, nên chuỗi dài dẫn tới cạn worker (REL-MS-01).

**Đo.** ◇ `sys.dm_exec_requests.blocking_session_id` để lần ngược; `sys.dm_exec_sessions.open_transaction_count > 0` với `status = 'sleeping'`.

**Xử lý.** ◇ `SET XACT_ABORT ON`; đóng transaction trong `finally`; đặt ranh giới transaction ngắn; `LOCK_TIMEOUT` cho đường đi nhạy cảm. Kill là biện pháp cuối, và rollback của nó cũng tốn thời gian nếu không có ADR.

### 7.2 Escalation biến một job dọn dữ liệu thành sự cố toàn bảng

**Hiện tượng.** `DELETE` vài triệu hàng cũ; mọi truy vấn trên bảng đứng lại.

**Cơ chế.** Vượt 5.000 khoá, engine xin `X` trên bảng [G1]; thành công thì cả đọc (kiểu khoá) lẫn ghi đều chờ tới commit. Ngược lại, nếu đang có người giữ intent lock thì escalation thất bại và job tiếp tục tích khoá, nên hành vi **phụ thuộc tải tại thời điểm chạy**: chạy thử lúc vắng và lúc đông cho kết quả khác nhau.

**Đo.** ◇ Extended Events `lock_escalation`; `sys.dm_tran_locks` thấy `resource_type = 'OBJECT'`, `request_mode = 'X'`.

**Xử lý.** Xoá theo lô dưới ngưỡng, mỗi lô tự commit [E1]:

```sql
WHILE 1 = 1
BEGIN
    DELETE TOP (2000) FROM dbo.Events WHERE CreatedAt < @cutoff;
    IF @@ROWCOUNT = 0 BREAK;
END;
```

Cần index trên `CreatedAt`, nếu không mỗi lô quét lại và vẫn lấy nhiều khoá. Một hàng có thể tốn nhiều khoá (mỗi nonclustered index một key) ◇, nên đừng đặt lô sát 5.000. Với dữ liệu theo thời gian, partition switch tốt hơn (REL-MS-13).

### 7.3 Bật RCSI làm logic "đọc rồi quyết định" sai âm thầm

**Hiện tượng.** Sau khi bật RCSI, tồn kho âm, mã bị cấp trùng, không lỗi nào.

**Cơ chế.** Trước đây `SELECT` bị chặn bởi writer nên vô tình tuần tự hoá. Với RCSI nó đọc bản đã commit cũ và đi tiếp. [G2] Ngay cả `READ COMMITTED` kiểu khoá cũng không bảo đảm đúng (khoá `S` thả ngay), nhưng cửa sổ lỗi hẹp hơn nhiều.

**Xử lý.** Viết bất biến vào chính câu ghi: `UPDATE stock SET qty = qty - @n WHERE sku = @sku AND qty >= @n` rồi kiểm tra số hàng; hoặc đọc bằng `WITH (UPDLOCK, ROWLOCK)` trong transaction; hoặc constraint và unique index. ◇ Trước khi bật, rà mọi chỗ "SELECT rồi IF rồi ghi", và các trigger/procedure dùng khoá đọc để cưỡng chế toàn vẹn (dùng hint `READCOMMITTEDLOCK` ◇).

### 7.4 Version store phình vì một transaction quên đóng

**Hiện tượng.** `tempdb` (hoặc database, nếu ADR) tăng liên tục.

**Cơ chế.** Transaction chạy lâu dùng row versioning giữ cho version store không được giải phóng. [G2] Khi `tempdb` đầy, update ngừng sinh phiên bản nhưng vẫn thành công, người đọc cần phiên bản thiếu thì lỗi. Với ADR, khi PVS đầy thì ngược lại: đọc vẫn được, `UPDATE`/`DELETE` lỗi. [G2]

**Đo.** `sys.dm_tran_version_store_space_usage` (rẻ); `sys.dm_tran_persistent_version_store_stats` cho PVS; hai DMV quét cả store thì đắt. [G2] Ước lượng cỡ: 2 × dữ liệu phiên bản sinh mỗi phút × số phút của transaction dài nhất. [G2]

**Xử lý.** Cảnh báo tuổi transaction; tách truy vấn báo cáo; chừa dung lượng.

### 7.5 Deadlock giữa hai truy vấn "không đụng nhau"

**Hiện tượng.** `SELECT` theo nonclustered index deadlock với `UPDATE` theo khoá chính.

**Cơ chế.** Hai đường đi lấy khoá **ngược thứ tự**: reader giữ `S` trên key của nonclustered index rồi xin `S` trên clustered key để lookup; writer giữ `X` trên clustered key rồi xin `X` trên key của nonclustered index. ◇ (ví dụ kinh điển; nguyên tắc truy cập cùng thứ tự có trong tài liệu [K1]).

**Xử lý.** Covering index để bỏ lookup; bật RCSI để reader không lấy `S` [K1]; transaction ngắn; luôn retry khi gặp 1205 với độ trễ ngẫu nhiên. [K1]

Trong Java/Spring: bắt `SQLServerException` có `getErrorCode() == 1205` và retry **cả transaction**, ở tầng ngoài `@Transactional`. ◇

### 7.6 Lỗi 3960 dưới SNAPSHOT

**Hiện tượng.** Transaction `SNAPSHOT` thất bại lúc `UPDATE`, dù cột nó sửa khác cột người kia sửa.

**Cơ chế.** Phát hiện xung đột ở mức **hàng** đã bị commit sau ảnh, không tắt được. [G2] Ví dụ của tài liệu: phiên 2 đổi `VacationHours`, phiên 1 sửa `SickLeaveHours` cùng hàng và nhận 3960. [G2]

**Xử lý.** Retry cả transaction; hoặc nếu chỉ cần ảnh theo câu lệnh thì dùng RCSI. Với bảng cha-con, ◇ kiểm tra khoá ngoại dưới SNAPSHOT cũng có thể sinh xung đột.

### 7.7 Đổi schema bị kẹt hàng đợi `Sch-M`

**Hiện tượng.** `ALTER TABLE` thêm cột treo, sau đó mọi truy vấn mới cũng treo.

**Cơ chế.** `Sch-M` không tương thích với `Sch-S` đang được truy vấn dài giữ [G1]; ◇ yêu cầu `Sch-M` đang chờ khiến người tới sau xếp sau nó. RCSI không cứu được vì đây là khoá schema.

**Xử lý.** ◇ Đặt `SET LOCK_TIMEOUT` ngắn và retry; dùng tuỳ chọn `WAIT_AT_LOW_PRIORITY` cho online index operation và partition switch.

---

## 8. Phòng thí nghiệm

> [!warning] Các lab dưới đây CHƯA được chạy
> Môi trường viết bài không chạy SQL Server. Kết quả là **kỳ vọng theo tài liệu**. Cần hai phiên A và B.

**Lab 1 — Đọc bị chặn rồi hết chặn.**

```sql
CREATE TABLE dbo.acct(id int PRIMARY KEY, hours int);
INSERT dbo.acct VALUES (1,48);
-- A
BEGIN TRAN; UPDATE dbo.acct SET hours = 40 WHERE id = 1;
-- B
SELECT hours FROM dbo.acct WHERE id = 1;     -- RCSI OFF: bị chặn; RCSI ON: trả 48
```

**Lab 2 — Tìm ngưỡng escalation.** Tạo bảng 20.000 hàng; trong transaction `UPDATE TOP (4000)` rồi xem `SELECT resource_type, request_mode, COUNT(*) FROM sys.dm_tran_locks WHERE request_session_id = @@SPID GROUP BY resource_type, request_mode;`. Lặp với `TOP (7000)`. Kỳ vọng: lần sau chỉ còn khoá `OBJECT X`. Ngưỡng quan sát được có thể không đúng từng đơn vị vì engine kiểm theo nhịp 1.250.

**Lab 3 — Lỗi 3960.** A: `SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRAN; SELECT * FROM dbo.acct;` B: update và commit hàng 1. A: update hàng 1. Kỳ vọng 3960.

**Lab 4 — Deadlock.** A khoá hàng 1 rồi 2, B khoá hàng 2 rồi 1. Kỳ vọng một phiên nhận 1205 trong vài giây; đọc báo cáo trong `system_health`.

**Lab 5 — Optimized locking (2025).** Lặp lab 2 với `OPTIMIZED_LOCKING = ON`. Kỳ vọng: số khoá giữ lại rất ít, có tài nguyên `XACT`.

---

## 9. Hiểu lầm thường gặp

> [!question]- "`NOLOCK` là đọc không khoá và chỉ hơi cũ"
> Nó đọc dữ liệu chưa commit. ◇ Khi scan theo thứ tự cấp phát còn có thể đọc trùng hoặc sót hàng. Nó vẫn lấy `Sch-S`.

> [!question]- "`ROWLOCK` ngăn escalation"
> Không. [E1]

> [!question]- "Bật RCSI thì hết deadlock"
> Chỉ loại các chu trình có khoá đọc; hai writer vẫn deadlock. [K1]

> [!question]- "RCSI và SNAPSHOT là một"
> Khác mốc ảnh (câu lệnh so với transaction) và khác cách xử lý xung đột ghi. [G2]

> [!question]- "Escalation lên page trước rồi mới lên bảng"
> Không, đi thẳng lên bảng hoặc partition. [E1]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao `IX` tương thích `IX` nhưng không tương thích `S`?
> Hai writer có thể sửa hàng khác nhau trong cùng bảng; còn người xin `S` cả bảng cần mọi hàng ổn định, điều mà `IX` báo là không đúng.

> [!question]- Câu 2. `UPDATE` 100.000 hàng, có người đang đọc bảng và giữ `IS`. Chuyện gì xảy ra ở ngưỡng escalation?
> Xin `X` bảng không tương thích `IS` nên escalation thất bại, câu lệnh giữ khoá hàng và thử lại sau.

> [!question]- Câu 3. Version store ở đâu khi ADR bật?
> Trong chính user database (PVS), không phải `tempdb`.

> [!question]- Câu 4. Với optimized locking, B muốn sửa hàng A đã sửa nhưng chưa commit. B chờ trên cái gì?
> Khoá `S` trên tài nguyên XACT của TID ghi trên hàng.

> [!question]- Câu 5. Vì sao RCSI không giúp `ALTER TABLE` bị chặn?
> Đó là xung đột `Sch-S`/`Sch-M`, không liên quan phiên bản hàng.

---

## 11. Checklist thực hành

- [ ] Biết RCSI đang bật hay tắt ở từng database và vì sao.
- [ ] Mọi job sửa hàng loạt chia lô và có index cho điều kiện.
- [ ] Ứng dụng retry 1205 và 3960 ở mức cả transaction, có giới hạn số lần.
- [ ] Không có transaction bao quanh lời gọi mạng.
- [ ] Cảnh báo transaction mở lâu và dung lượng version store.
- [ ] Logic "đọc rồi ghi" được bảo vệ bằng constraint, `UPDLOCK` hoặc ghi có điều kiện.
- [ ] Trước khi bật optimized locking: ADR, RCSI, và rà hint khoá trong code.

---

## 🔗 Cùng track

[[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler]] · Hub [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Lock mode, ma trận, key-range, ngưỡng escalation, 100 byte | G1 |
| Row versioning, XSN, 14 byte, vị trí version store, hành vi khi đầy, RCSI/SNAPSHOT, 3960, DMV | G2 |
| TID lock, LAQ, điều kiện, giới hạn, wait type, mặc định 2025 | O1 |
| Escalation lên bảng, phòng tránh, trace flag, `ROWLOCK`, lỗi 1204 | E1 |
| Lock monitor, chọn nạn nhân, 1205, tài nguyên, `system_health`, cách giảm | K1 |

### Danh mục nguồn

- **G1, G2** *Transaction locking and row versioning guide* (G1: phần khoá; G2: phần row versioning): https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide?view=sql-server-ver17
- **O1** https://learn.microsoft.com/en-us/sql/relational-databases/performance/optimized-locking?view=sql-server-ver17
- **E1** https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/resolve-blocking-problems-caused-lock-escalation
- **K1** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-deadlocks-guide?view=sql-server-ver17

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Các mục ◇ chưa đối chiếu: mặc định RCSI trên bản cài đặt, hành vi của PostgreSQL, cột DMV chẩn đoán blocking, `NOLOCK` đọc trùng/sót, cơ chế deadlock lookup, hàng đợi `Sch-M`, `WAIT_AT_LOW_PRIORITY`, xung đột khoá ngoại dưới SNAPSHOT, write skew dưới SNAPSHOT.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler|REL-MS-01 SQL Server: buffer pool, transaction log và scheduler]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP|REL-MS-03 SQL Server: In-Memory OLTP]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03 Oracle: redo, khoá và optimizer]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
