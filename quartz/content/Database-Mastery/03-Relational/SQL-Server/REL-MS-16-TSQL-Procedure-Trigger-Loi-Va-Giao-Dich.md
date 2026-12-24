---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, sql-server, t-sql, stored-procedure, trigger, error-handling, transaction]
aliases: [T-SQL error handling, XACT_ABORT, XACT_STATE, SQL Server trigger, SQL Server stored procedure, "@@TRANCOUNT"]
---

# REL-MS-16 — T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch

> **Bài này dành cho ai?** Bạn quen `@Transactional` và ngoại lệ Java, nay phải đọc hoặc viết T-SQL. Mô hình lỗi của T-SQL **không** giống exception: lỗi có thể chỉ huỷ một lệnh, huỷ cả transaction, làm transaction "hỏng nhưng còn mở", hoặc đi vòng qua `CATCH`.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track SQL Server.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao sau một lỗi vi phạm khoá, lệnh tiếp theo trong transaction vẫn chạy và `COMMIT` thành công?
> 2. `XACT_STATE() = -1` nghĩa là gì và làm được gì tiếp?
> 3. `COMMIT` bên trong một procedure lồng thực sự commit gì?
> 4. Khi client timeout, `CATCH` có chạy không, transaction đi đâu?
> 5. Vì sao trigger đúng với một hàng lại sai âm thầm với 500 hàng?
> 6. Khi nào scalar function làm truy vấn chậm hàng trăm lần?

> [!summary] TL;DR (7 dòng)
> 1. Mặc định `XACT_ABORT OFF`: nhiều lỗi run-time chỉ huỷ **lệnh**, transaction đi tiếp. Trong trigger mặc định `ON`.
> 2. Khuôn an toàn: `SET XACT_ABORT ON` + `TRY/CATCH` + `ROLLBACK` + `THROW`.
> 3. `CATCH` **không** bắt attention (timeout/huỷ), `KILL`, mất kết nối và một số lỗi compile cùng cấp.
> 4. Không có nested transaction thật: chỉ có bộ đếm `@@TRANCOUNT`; rollback xoá tất cả, trừ khi dùng savepoint.
> 5. Trigger chạy **một lần mỗi lệnh**, kể cả khi 0 hàng, trong cùng transaction.
> 6. Procedure chỉ nên commit/rollback transaction **do chính nó mở**.
> 7. Scalar UDF không inline được thì chạy từng hàng, thông dịch và ép plan tuần tự.

---

## 0. Ẩn dụ: phiếu nghiệp vụ nhiều bước

| Ở quầy | Trong T-SQL |
|---|---|
| Một dòng trên phiếu bị gạch, các dòng khác vẫn làm | Lỗi mức lệnh khi `XACT_ABORT OFF` |
| Cả phiếu bị đóng dấu "không được duyệt", chỉ còn đọc | Uncommittable transaction |
| Đánh dấu trang để quay lại | Savepoint |
| Khách bỏ về giữa chừng, phiếu nằm trên bàn kèm chìa tủ | Attention khi `XACT_ABORT OFF`: transaction còn mở, giữ lock |
| Người kiểm soát đứng sau, ký một lần cho cả chồng | Trigger theo lệnh |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - `THROW` là cách được khuyến nghị thay `RAISERROR` cho ứng dụng mới; `THROW` tuân theo `XACT_ABORT`, `RAISERROR` thì không. [S3]
> - Scalar UDF inlining đủ điều kiện khi database ở compatibility level 150 (SQL Server 2019) trở lên. [S9]
> - Bản hiện hành là SQL Server 2025 (thêm các hàm regular expression, `sp_executesql` tối ưu, optimized locking…). [S10]

---

## 2. Stored procedure: nền móng

```sql
CREATE OR ALTER PROCEDURE sales.GetOrders @customer_id bigint
AS
BEGIN
  SET NOCOUNT ON;
  SELECT order_id, total FROM sales.Orders WHERE customer_id = @customer_id;
END
```

- **`SET NOCOUNT ON`** ngăn server gửi thông điệp `DONEINPROC` sau mỗi lệnh, giảm đáng kể traffic với procedure nhiều lệnh hoặc vòng lặp. [S8] Nó cũng tránh việc driver JDBC gặp các update count trước result set ◇.
- **Luôn ghi schema**, tránh tiền tố `sp_` (dành cho procedure hệ thống). [S7]
- **Plan được compile theo giá trị tham số của lần compile** (parameter sniffing). Khi giá trị đó không tiêu biểu, có ba công cụ: `WITH RECOMPILE` cả procedure, hint `OPTION (RECOMPILE)` cho một lệnh, hoặc `sp_recompile`. [S11] Chẩn đoán bằng Query Store thuộc bài REL-MS-05.
- Table-valued parameter phải khai `READONLY`. [S7]

---

## 3. Mô hình lỗi

### 3.1 `XACT_ABORT`

| | `OFF` (mặc định của session) | `ON` (mặc định trong trigger) |
|---|---|---|
| Lỗi run-time | Có khi chỉ huỷ lệnh gây lỗi, transaction tiếp tục | Huỷ và rollback toàn bộ transaction |

[S2] Mức nghiêm trọng của lỗi có thể khiến cả transaction bị huỷ dù đang `OFF`; lỗi compile không chịu ảnh hưởng của tuỳ chọn này. [S2]

```sql
SET XACT_ABORT OFF;
BEGIN TRAN;
INSERT dbo.t(id) VALUES (1);
INSERT dbo.t(id) VALUES (1);   -- trùng khoá: lệnh này lỗi
INSERT dbo.t(id) VALUES (2);   -- vẫn chạy
COMMIT;                        -- 1 và 2 được commit
```

Người quen JDBC dễ ngạc nhiên: PostgreSQL đưa cả transaction vào trạng thái aborted sau **bất kỳ** lỗi nào ◇; SQL Server mặc định thì không.

### 3.2 `TRY...CATCH`

`CATCH` bắt các lỗi run-time có severity trên 10 mà không đóng kết nối. Lỗi đã bắt **không** tự trả về client; phải `THROW` lại. [S1] Các hàm `ERROR_NUMBER()`, `ERROR_MESSAGE()`, `ERROR_PROCEDURE()`, `ERROR_LINE()` chỉ có giá trị trong phạm vi `CATCH`. [S1] Không dùng được `TRY...CATCH` trong user-defined function. [S1]

**Những gì không bị bắt** [S1]:

- thông báo severity ≤ 10;
- lỗi severity ≥ 20 làm đứt kết nối;
- **attention**: client yêu cầu ngắt, hoặc kết nối client hỏng;
- `KILL`;
- **ở cùng cấp thực thi**: lỗi compile, lỗi khi recompile mức lệnh, lỗi phân giải tên object (deferred name resolution). Nếu chúng xảy ra ở cấp thấp hơn (procedure con, `sp_executesql`) thì `CATCH` bên ngoài bắt được.

### 3.3 Transaction "doomed"

Trong `TRY`, một lỗi lẽ ra kết thúc transaction sẽ đưa nó vào trạng thái **uncommittable**: chỉ đọc được và chỉ còn `ROLLBACK`. [S1] `XACT_STATE()` cho biết [S4]:

| Giá trị | Nghĩa |
|---|---|
| `1` | Có transaction, commit được |
| `0` | Không có transaction của người dùng |
| `-1` | Có transaction nhưng không commit được, không rollback về savepoint được, không ghi được |

`@@TRANCOUNT` không phát hiện được trạng thái `-1`. [S4]

![[Database-Mastery/assets/dbm-rel-ms-16-02-catch-xact-state.svg]]

### 3.4 `THROW` so với `RAISERROR`

`THROW` không tham số, đặt trong `CATCH`, ném lại lỗi giữ nguyên số và severity; `THROW 50001, '...', 1` luôn severity 16 và không cần khai trong `sys.messages`. Lệnh đứng trước `THROW` phải kết thúc bằng `;`. [S3]

---

## 4. Transaction lồng và savepoint

![[Database-Mastery/assets/dbm-rel-ms-16-01-trancount-savepoint.svg]]

SQL Server **không** hỗ trợ nested transaction quản lý độc lập: `BEGIN TRAN` tăng `@@TRANCOUNT`; `COMMIT` bên trong chỉ giảm bộ đếm; `ROLLBACK` không kèm savepoint huỷ từ transaction ngoài cùng và đưa bộ đếm về 0. [S5][S6]

Savepoint (`SAVE TRAN tên`) cho phép huỷ một phần [S5]:

- `ROLLBACK TRAN tên` không giảm `@@TRANCOUNT` [S6];
- lock lấy sau savepoint được nhả, **trừ** lock đã escalate hoặc đã chuyển mode [S5];
- tên trùng được phép, rollback về savepoint gần nhất [S5];
- không dùng được trong distributed transaction [S5].

### 4.1 Khuôn procedure: chỉ kết thúc cái mình mở

```sql
CREATE OR ALTER PROCEDURE sales.AddLine @order_id bigint, @qty int
AS
BEGIN
  SET NOCOUNT ON;
  SET XACT_ABORT ON;
  DECLARE @owns bit = IIF(@@TRANCOUNT = 0, 1, 0);

  BEGIN TRY
    IF @owns = 1 BEGIN TRAN;

    INSERT sales.OrderLine(order_id, qty) VALUES (@order_id, @qty);
    UPDATE sales.Orders SET line_count += 1 WHERE order_id = @order_id;

    IF @owns = 1 COMMIT;
  END TRY
  BEGIN CATCH
    IF @owns = 1 AND XACT_STATE() <> 0 ROLLBACK;
    THROW;
  END CATCH
END
```

Khi không sở hữu transaction, procedure chỉ ném lỗi; bên mở quyết định. Nếu cần "lỗi ở đây không làm hỏng việc của bên gọi" thì dùng savepoint, **và khi đó phải để `XACT_ABORT OFF`**, vì với `ON` transaction đã bị huỷ hoặc doomed trước khi bạn kịp quay về savepoint.

```sql
SET XACT_ABORT OFF;
SAVE TRAN try_optional;
BEGIN TRY
  INSERT sales.Coupon(order_id, code) VALUES (@order_id, @code);
END TRY
BEGIN CATCH
  IF XACT_STATE() = 1 ROLLBACK TRAN try_optional;  -- chỉ bỏ coupon
  ELSE THROW;
END CATCH
```

---

## 5. Trigger

### 5.1 Cơ chế

![[Database-Mastery/assets/dbm-rel-ms-16-03-trigger-theo-lenh.svg]]

- Hai loại DML trigger: `AFTER` (chạy sau khi lệnh, cascade và kiểm tra ràng buộc thành công) và `INSTEAD OF` (chạy thay lệnh; tối đa một cho mỗi hành động trên mỗi đối tượng). [S12]
- Trigger chạy khi có sự kiện hợp lệ **dù không hàng nào bị ảnh hưởng**. [S12]
- Bảng `inserted`/`deleted` chứa **toàn bộ tập** hàng bị đổi. Với `AFTER` trigger chúng dựng từ row version; không có index hay thống kê, nên lô lớn dễ cho plan xấu. [S13]
- `@@TRANCOUNT` tăng 1 khi vào trigger, kể cả ở autocommit: trigger luôn nằm trong transaction của lệnh. [S6]
- Thứ tự giữa nhiều `AFTER` trigger không xác định; chỉ chỉ định được cái đầu và cái cuối bằng `sp_settriggerorder`. [S12]
- Lồng nhau tối đa 32 tầng. Tắt `RECURSIVE_TRIGGERS` chỉ chặn đệ quy trực tiếp. [S14]

### 5.2 Viết theo tập

```sql
CREATE OR ALTER TRIGGER sales.trg_Orders_Audit ON sales.Orders AFTER UPDATE
AS
BEGIN
  SET NOCOUNT ON;
  IF NOT EXISTS (SELECT 1 FROM inserted) RETURN;

  INSERT sales.OrderAudit(order_id, old_status, new_status, at)
  SELECT i.order_id, d.status, i.status, SYSUTCDATETIME()
  FROM inserted i JOIN deleted d ON d.order_id = i.order_id
  WHERE EXISTS (SELECT i.status EXCEPT SELECT d.status);   -- an toàn với NULL
END
```

Join theo khoá chính giả định khoá **không** bị update; nếu khoá đổi thì không ghép được cũ với mới ◇. `IF UPDATE(status)` chỉ cho biết cột có nằm trong lệnh, không cho biết giá trị có đổi ◇.

---

## 6. Function

Scalar UDF kiểu cũ đắt vì ba lẽ [S9]: **gọi lặp** một lần mỗi hàng; **thông dịch** từng lệnh, không tối ưu xuyên lệnh; **ép tuần tự** (truy vấn gọi UDF không được chạy song song).

**Inlining** biến thân hàm thành biểu thức/subquery trong truy vấn gọi. Nhưng không phải hàm nào cũng được: hàm gọi `GETDATE()`, dùng table variable, có nhiều `RETURN`, chứa CTE, tham chiếu `STRING_AGG`; hoặc ngữ cảnh gọi như trong `ORDER BY`, computed column, check constraint. [S9] `is_inlineable = 1` trong `sys.sql_modules` chỉ nói về **thân hàm**, không bảo đảm truy vấn cụ thể được inline. [S9]

```sql
SELECT OBJECT_NAME(object_id) AS fn, is_inlineable, inline_type
FROM sys.sql_modules WHERE is_inlineable IS NOT NULL;
```

Kiểm tra thật bằng plan XML: còn node `<UserDefinedFunction>` là **chưa** inline. [S9] Phương án chắc chắn là **inline table-valued function** (một `RETURN SELECT`) dùng với `CROSS APPLY` ◇.

---

## 7. Những vấn đề hóc búa

### 7.1 Ghi một nửa mà vẫn commit

**Hiện tượng.** Đơn hàng có header nhưng thiếu một dòng; log ứng dụng có lỗi vi phạm ràng buộc nhưng transaction vẫn commit.

**Cơ chế.** `XACT_ABORT OFF`: lỗi chỉ huỷ lệnh, batch đi tiếp tới `COMMIT`. [S2]

**Phát hiện.** Rà module không đặt `XACT_ABORT` và không có `TRY`:

```sql
SELECT OBJECT_SCHEMA_NAME(object_id) s, OBJECT_NAME(object_id) p
FROM sys.sql_modules
WHERE definition LIKE '%BEGIN TRAN%'
  AND (definition NOT LIKE '%XACT_ABORT ON%' OR definition NOT LIKE '%BEGIN TRY%');
```

(Truy vấn lọc bằng chuỗi, chỉ là điểm khởi đầu, có thể sót và báo nhầm.)

**Xử lý.** Khuôn ở mục 4.1 làm chuẩn review.

### 7.2 Client timeout để lại transaction mở

**Hiện tượng.** Một session `sleeping` giữ lock, `open_transaction_count > 0`; hàng loạt request khác bị chặn.

**Cơ chế.** Hết command timeout, client gửi **attention**. Batch dừng ngay, `CATCH` không chạy [S1], nên lệnh `ROLLBACK` trong `CATCH` cũng không chạy. Với `XACT_ABORT OFF`, transaction có thể ở lại trên connection; với `ON`, attention dẫn tới rollback ◇. Connection trả về pool có thể giữ trạng thái tới khi được reset ◇.

**Đo.**

```sql
SELECT s.session_id, s.status, s.open_transaction_count,
       s.last_request_end_time, s.program_name
FROM sys.dm_exec_sessions s
WHERE s.open_transaction_count > 0 AND s.status = 'sleeping';
```

**Xử lý.** `SET XACT_ABORT ON` ở đầu mọi procedure ghi; ở phía ứng dụng luôn `rollback` trong đường lỗi (Spring làm điều này cho transaction nó quản), và đặt timeout của ứng dụng lớn hơn thời gian xử lý hợp lệ.

### 7.3 `COMMIT`/`ROLLBACK` trong procedure lồng

**Hiện tượng.** Lỗi thứ hai che lỗi gốc: "COMMIT TRANSACTION request has no corresponding BEGIN", hoặc thông báo số `BEGIN`/`COMMIT` không khớp.

**Cơ chế.** Procedure con `ROLLBACK` đưa `@@TRANCOUNT` về 0; procedure cha vẫn tưởng còn transaction. Số đếm lúc ra khác lúc vào sinh thông báo, và các lệnh sau đó chạy ở autocommit [S6], tức là **được lưu ngay**.

**Xử lý.** Quy tắc sở hữu (mục 4.1). Kiểm thử mỗi procedure ở cả hai chế độ: gọi trực tiếp và gọi trong transaction ngoài rồi rollback, khẳng định không còn hàng nào.

### 7.4 `@Transactional` phía Java gặp `BEGIN TRAN` phía T-SQL

**Hiện tượng.** Procedure "commit rồi" nhưng dữ liệu biến mất khi service ném exception; hoặc `@@TRANCOUNT` là 2 chỗ bạn nghĩ là 1.

**Cơ chế.** Khi `IMPLICIT_TRANSACTIONS ON`, một `BEGIN TRANSACTION` tạo cả transaction ngoài lẫn trong, `@@TRANCOUNT = 2`. [S15] `COMMIT` trong procedure khi đó chỉ giảm về 1 [S5]; commit thật thuộc về bên gọi. JDBC driver của Microsoft hiện thực `autoCommit=false` bằng implicit transaction ◇.

**Xử lý.** Coi đó là hành vi đúng: ranh giới transaction nằm ở **một** phía. Nếu Java quản, procedure không tự quyết; nếu cần bền độc lập (ghi nhật ký lỗi) thì ghi từ connection khác (`REQUIRES_NEW`) vì trong T-SQL không có autonomous transaction đơn giản ◇. Mẹo giữ dữ liệu chẩn đoán qua rollback: chép vào **table variable** trước khi `ROLLBACK` ◇.

### 7.5 Trigger viết cho một hàng

**Hiện tượng.** Audit thiếu bản ghi sau một đợt cập nhật lô; không có lỗi.

**Cơ chế.** `DECLARE @id = (SELECT id FROM inserted)` hoặc `SELECT @id = id FROM inserted` giả định một hàng, trong khi trigger chạy một lần cho cả tập. [S13] Dạng đầu lỗi khi nhiều hàng; dạng sau lấy đại một giá trị và **im lặng** ◇.

**Phát hiện.** Test bắt buộc: lệnh ảnh hưởng 0, 1 và nhiều hàng.

**Xử lý.** Viết theo tập. Cân nhắc thay thế: temporal table cho lịch sử, ràng buộc khai báo cho toàn vẹn, outbox ghi tường minh trong procedure.

### 7.6 Trigger là chi phí và lock ẩn

**Hiện tượng.** `UPDATE` một hàng chậm bất thường, deadlock giữa hai bảng mà mã ứng dụng không hề chạm cùng lúc.

**Cơ chế.** Trigger chạy trong transaction của lệnh gốc: mọi lock nó lấy (bảng audit, bảng tổng hợp) được giữ tới commit. Bảng tổng hợp một hàng trở thành điểm tuần tự hoá. Trigger gọi trigger, tới 32 tầng [S14].

**Đo.** `sys.dm_exec_trigger_stats` cho thời gian theo trigger ◇; deadlock graph từ phiên `system_health` ◇.

**Xử lý.** Giữ trigger ngắn, không gọi dịch vụ ngoài, truy cập bảng theo cùng thứ tự; chuyển tổng hợp sang xử lý bất đồng bộ.

### 7.7 `ROLLBACK` trong trigger

**Hiện tượng.** Trigger kiểm tra nghiệp vụ, rollback, nhưng vẫn có hàng được ghi; các lệnh sau trong batch không chạy.

**Cơ chế** [S6]: `ROLLBACK` huỷ mọi thay đổi của transaction; trigger **vẫn chạy tiếp** các lệnh sau đó và thay đổi của chúng không bị huỷ; phần còn lại của batch gọi không thực thi.

**Xử lý.** Dùng `THROW` thay cho `ROLLBACK` + `RETURN`: với `XACT_ABORT` mặc định `ON` trong trigger, lỗi huỷ transaction và truyền lên bên gọi rõ ràng. [S2][S3]

```sql
IF EXISTS (SELECT 1 FROM inserted WHERE total < 0)
  THROW 50010, 'total không được âm', 1;   -- ví dụ; CHECK constraint mới là cách đúng
```

---

## 8. Phòng thí nghiệm

> [!warning] Chưa chạy
> Không chạy được SQL Server trong môi trường viết bài. Kết quả là kỳ vọng theo tài liệu; T-SQL chưa được thực thi kiểm cú pháp.

**Lab 1 — `XACT_ABORT`.** Chạy đoạn ở mục 3.1 với `OFF` (kỳ vọng còn 2 hàng) rồi `ON` (kỳ vọng 0 hàng).

**Lab 2 — Doomed.**

```sql
SET XACT_ABORT ON;
BEGIN TRY
  BEGIN TRAN;
  INSERT dbo.t(id) VALUES (1);
  INSERT dbo.t(id) VALUES (1);
END TRY
BEGIN CATCH
  SELECT XACT_STATE() AS xs, @@TRANCOUNT AS tc;  -- kỳ vọng -1, 1
  ROLLBACK;
END CATCH
```

**Lab 3 — Attention.** Trong SSMS chạy `BEGIN TRAN; UPDATE ...; WAITFOR DELAY '00:01:00';` rồi bấm Cancel; kiểm `SELECT @@TRANCOUNT`. Lặp lại với `XACT_ABORT ON`. Đây là cách tự xác minh điểm ◇ ở mục 7.2.

**Lab 4 — UDF.** Tạo scalar UDF tính tổng theo khách, gọi trên 1 triệu hàng ở compatibility level 140 rồi 150+, so CPU bằng `SET STATISTICS TIME ON`.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Có `TRY...CATCH` là bắt được hết"
> Không: attention, `KILL`, mất kết nối, lỗi compile cùng cấp. [S1]

> [!question]- "`COMMIT` trong procedure con là đã lưu"
> Không, nếu có transaction ngoài. [S5]

> [!question]- "`SET XACT_ABORT ON` làm `CATCH` vô dụng"
> `CATCH` vẫn chạy; khác là transaction ở trạng thái không commit được, bạn phải rollback. [S1][S4]

> [!question]- "Trigger chạy cho từng hàng như PostgreSQL `FOR EACH ROW`"
> SQL Server chạy một lần cho mỗi lệnh. [S13]

> [!question]- "Gói logic vào scalar function cho sạch, không ảnh hưởng hiệu năng"
> Chỉ đúng khi được inline; phải kiểm trên plan. [S9]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. `BEGIN TRAN; BEGIN TRAN; COMMIT; ROLLBACK;` — còn gì?
> Không còn gì. `COMMIT` đầu chỉ giảm bộ đếm; `ROLLBACK` huỷ từ ngoài cùng.

> [!question]- Câu 2. Trong `CATCH` thấy `XACT_STATE() = -1`, muốn ghi bảng `ErrorLog`. Làm thế nào?
> `ROLLBACK` trước rồi mới `INSERT`; khi doomed không ghi được.

> [!question]- Câu 3. Procedure dùng savepoint để bỏ qua lỗi phụ nhưng luôn rơi vào `ELSE THROW`. Vì sao?
> `XACT_ABORT ON` làm transaction doomed (`-1`) ngay khi có lỗi.

> [!question]- Câu 4. `UPDATE` không khớp hàng nào. `AFTER UPDATE` trigger chạy không?
> Có. `inserted` và `deleted` rỗng; nên thoát sớm.

> [!question]- Câu 5. Truy vấn gọi scalar UDF không bao giờ song song. Kiểm gì?
> `is_inlineable`, compatibility level, ngữ cảnh gọi, và node `UserDefinedFunction` trong plan.

---

## 11. Checklist thực hành

- [ ] Mọi procedure ghi có `SET NOCOUNT ON; SET XACT_ABORT ON;` và `TRY/CATCH` kết thúc bằng `THROW;`.
- [ ] Chỉ commit/rollback transaction do chính procedure mở.
- [ ] Ranh giới transaction được quyết định ở một phía (Java hoặc T-SQL).
- [ ] Trigger viết theo tập, test 0/1/nhiều hàng, không trả result set.
- [ ] Đã rà scalar UDF trên đường nóng.
- [ ] Giám sát session `sleeping` có transaction mở.
- [ ] Ứng dụng retry cả transaction khi gặp deadlock (lỗi 1205) ◇, thao tác phải idempotent.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit]] (ownership chaining, dynamic SQL) · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| `TRY...CATCH`, lỗi không bắt được, uncommittable | S1 |
| `XACT_ABORT` | S2 |
| `THROW` | S3 |
| `XACT_STATE` | S4 |
| Savepoint, bộ đếm transaction | S5, S6 |
| Procedure: tên, `READONLY` | S7 |
| `SET NOCOUNT` | S8 |
| Scalar UDF inlining | S9 |
| SQL Server 2025 | S10 |
| Recompile và parameter sniffing | S11 |
| Trigger | S6, S12, S13, S14 |
| `IMPLICIT_TRANSACTIONS` và `@@TRANCOUNT` | S15 |

### Danh mục nguồn

Đọc từ kho chính thức của Microsoft Learn (`github.com/MicrosoftDocs/sql-docs`, nhánh `main`).

- **S1** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/language-elements/try-catch-transact-sql.md
- **S2** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/set-xact-abort-transact-sql.md
- **S3** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/language-elements/throw-transact-sql.md
- **S4** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/functions/xact-state-transact-sql.md
- **S5** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/language-elements/save-transaction-transact-sql.md
- **S6** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/language-elements/rollback-transaction-transact-sql.md
- **S7** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/create-procedure-transact-sql.md
- **S8** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/set-nocount-transact-sql.md
- **S9** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/user-defined-functions/scalar-udf-inlining.md
- **S10** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/sql-server/what-s-new-in-sql-server-2025.md
- **S11** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/stored-procedures/recompile-a-stored-procedure.md
- **S12** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/create-trigger-transact-sql.md
- **S13** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/triggers/use-the-inserted-and-deleted-tables.md
- **S14** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/triggers/create-nested-triggers.md
- **S15** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/language-elements/begin-transaction-transact-sql.md

> [!warning] Lưu ý trung thực
> (1) Không lab hay đoạn T-SQL nào được chạy. (2) Mục ◇ chưa đối chiếu nguồn chính thức: hành vi JDBC (`DONEINPROC`, implicit transaction); so sánh PostgreSQL; `XACT_ABORT ON` rollback khi attention; reset connection trong pool; autonomous transaction và table variable; khoá chính bị update và `UPDATE()`; biến gán từ `inserted`; inline TVF; DMV trigger stats và `system_health`; mã lỗi 1205. (3) Bài không bao gồm CLR, Service Broker, natively compiled module (REL-MS-03) và cursor.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP|REL-MS-03 SQL Server: In-Memory OLTP]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
