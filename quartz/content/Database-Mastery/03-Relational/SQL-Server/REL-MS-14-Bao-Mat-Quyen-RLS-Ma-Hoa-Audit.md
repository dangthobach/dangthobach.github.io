---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, sql-server, security, row-level-security, tde, always-encrypted, audit]
aliases: [SQL Server security, SQL Server RLS, SQL Server TDE, Always Encrypted, ownership chaining, SQL Server Audit]
---

# REL-MS-14 — SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit

> **Bài này dành cho ai?** Bạn cần biết mỗi cơ chế bảo mật **chặn được ai, không chặn được ai**. Phần lớn sự cố không do thiếu tính năng mà do tin một tính năng làm nhiều hơn nó thật sự làm.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track SQL Server.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `DENY SELECT` trên bảng mà user vẫn đọc được dữ liệu qua stored procedure?
> 2. Dynamic SQL trong procedure thay đổi điều gì về quyền?
> 3. RLS lọc hàng ở đâu, và thông tin còn rò theo đường nào?
> 4. TDE bảo vệ khỏi kẻ tấn công nào, và hoàn toàn vô dụng với ai?
> 5. Always Encrypted đánh đổi những khả năng truy vấn nào?
> 6. Audit ghi gì khi đĩa audit đầy?

> [!summary] TL;DR (7 dòng)
> 1. Mô hình quyền phân cấp: server → database → schema → object → cột; `DENY` thường thắng `GRANT`, nhưng có ngoại lệ.
> 2. **Ownership chaining** bỏ qua kiểm tra quyền (kể cả `DENY`) khi các object cùng chủ; dynamic SQL làm đứt chuỗi.
> 3. RLS là predicate được engine tự gắn vào truy vấn; nó là kiểm soát truy cập, **không** phải rào chắn chống suy luận.
> 4. TDE mã hoá file data, log và backup; ai truy vấn được thì vẫn thấy plaintext.
> 5. Always Encrypted mã hoá ở driver, server không giữ khoá rõ; trả giá bằng khả năng truy vấn.
> 6. Audit dựng trên Extended Events; mặc định `ON_FAILURE = CONTINUE` tức là **có thể mất bản ghi audit**.
> 7. `sysadmin` nằm ngoài gần như mọi rào chắn trong database: phải kiểm soát bằng tổ chức và khoá ngoài.

---

## 0. Ẩn dụ: toà nhà lưu trữ

| Trong toà nhà | Trong SQL Server |
|---|---|
| Thẻ ra vào theo tầng, phòng, ngăn | `GRANT`/`DENY` theo securable |
| Nhờ thủ thư lấy hộ, thủ thư có chìa | Procedure + ownership chaining |
| Kính lọc chỉ cho thấy hồ sơ của mình | Row-Level Security |
| Két sắt khi chở toà nhà đi nơi khác | TDE |
| Khách tự niêm phong phong bì, thủ thư không mở được | Always Encrypted |
| Sổ ghi ai đã vào | SQL Server Audit |
| Người giữ chìa vạn năng | `sysadmin` |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản hiện hành là SQL Server 2025; trong nhóm bảo mật có: PBKDF2 mặc định cho hash mật khẩu, RSA-OAEP cho certificate/asymmetric key, cache bảo mật chỉ vô hiệu theo từng login, TLS 1.3 với TDS 8.0 cho thêm nhiều kênh. [S1]
> - RLS có từ SQL Server 2016. [S4] Secure enclave cho Always Encrypted từ SQL Server 2019 (VBS). [S8]
> - Intel SGX enclave (Azure SQL, DC-series) hết hỗ trợ ngày 2027-10-31. [S8]

---

## 2. Mô hình quyền

### 2.1 Ba khái niệm

- **Principal**: ai xin quyền (login cấp server, user và role cấp database).
- **Securable**: xin trên cái gì; phân cấp server chứa database chứa schema chứa object. [S2]
- **Permission**: hành động (`SELECT`, `EXECUTE`, `CONTROL`, `ALTER`…).

`CONTROL` trao quyền gần như chủ sở hữu trên securable và **ngầm định mọi thứ bên dưới**: `CONTROL` trên database bao gồm mọi quyền trong database. [S2] Cấp `CONTROL` cho tài khoản ứng dụng là cấp gần hết.

### 2.2 Thuật toán kiểm tra

![[Database-Mastery/assets/dbm-rel-ms-14-01-kiem-tra-quyen.svg]]

Tóm tắt từ tài liệu [S2]:

1. Login là `sysadmin`, hoặc user là `dbo` của database → cho qua, không kiểm gì.
2. Ownership chaining áp dụng và mắt xích trước đã qua kiểm tra → cho qua.
3. Gom security context: login, user, role, Windows group, và danh tính của certificate nếu module được ký.
4. Thu thập mọi `GRANT`/`DENY` trong permission space (object và các cấp chứa nó), kể cả quyền bao hàm. Gặp `DENY` chặn thì từ chối; không thì cần đủ `GRANT`.

Hai ngoại lệ đáng nhớ của quy tắc "`DENY` thắng":

- `DENY` không áp dụng cho chủ sở hữu object và thành viên `sysadmin`. [S3]
- `DENY` ở mức bảng **không** thắng `GRANT` ở mức cột, một điểm bất nhất được giữ để tương thích ngược. [S3]

```sql
DENY  SELECT ON dbo.Customer TO report_role;
GRANT SELECT ON dbo.Customer (customer_id, city) TO report_role;
-- report_role vẫn đọc được hai cột này
```

### 2.3 Thiết kế least privilege cho ứng dụng

```sql
CREATE ROLE app_orders;
GRANT SELECT, INSERT, UPDATE ON SCHEMA::sales TO app_orders;
ALTER ROLE app_orders ADD MEMBER orders_svc;
```

Cấp theo **schema** và **role**, tách tài khoản migration (có DDL) khỏi tài khoản chạy (chỉ DML). Ứng dụng chạy bằng `sa` hoặc `db_owner` vô hiệu gần như toàn bộ phần còn lại của bài.

---

## 3. Module: ownership chaining, `EXECUTE AS`, ký module

### 3.1 Ownership chaining

Khi procedure truy cập bảng **cùng chủ sở hữu**, engine chỉ kiểm quyền `EXECUTE` trên procedure, không kiểm quyền trên bảng. Chuỗi này [S5]:

- chỉ áp dụng cho `SELECT`, `INSERT`, `UPDATE`, `DELETE`;
- yêu cầu chủ của bên gọi và bên được gọi giống nhau;
- **không** áp dụng cho dynamic SQL trong module.

```sql
DENY SELECT ON sales.Orders TO clerk;
GO
CREATE PROCEDURE sales.GetOrder @id bigint AS
  SELECT order_id, total FROM sales.Orders WHERE order_id = @id;
GO
GRANT EXECUTE ON sales.GetOrder TO clerk;
-- clerk: SELECT trực tiếp lỗi; EXEC sales.GetOrder chạy được
```

Đây là tính năng: bạn phơi ra **thao tác** thay vì bảng. Nó cũng là bẫy: ai được `CREATE PROCEDURE` trong một schema cùng chủ với bảng nhạy cảm có thể tự viết đường vòng qua `DENY`. ◇

### 3.2 `EXECUTE AS`

Module khai `WITH EXECUTE AS <ai đó>` thì quyền trên object bên trong được kiểm theo user đó, sau khi đã kiểm người gọi có `EXECUTE`. [S5] Dynamic SQL bên trong chạy dưới ngữ cảnh mạo danh, nên chỉ cần cấp cho một user kỹ thuật đúng quyền cần thiết. Đánh đổi: các hàm như `USER_NAME()` trả user mạo danh; audit cần dùng `ORIGINAL_LOGIN()`. ◇

### 3.3 Ký module

Ký procedure bằng certificate, tạo user từ certificate đó và cấp quyền cho user: quyền được **cộng thêm** vào security context chỉ khi đang chạy module đã ký [S2]. Sửa thân module làm mất chữ ký ◇, nên người có `ALTER` không thể lén thêm lệnh mà vẫn hưởng quyền.

---

## 4. Row-Level Security

### 4.1 Cơ chế

RLS gồm một **inline table-valued function** làm predicate và một **security policy** gắn hàm đó vào bảng. Có hai loại [S4]:

- **Filter predicate**: âm thầm loại hàng khi đọc (`SELECT`, `UPDATE`, `DELETE`).
- **Block predicate**: chặn ghi vi phạm (`AFTER INSERT`, `AFTER UPDATE`, `BEFORE UPDATE`, `BEFORE DELETE`).

Về chức năng, filter predicate tương đương việc nối thêm một mệnh đề `WHERE`. [S4] Vì là inline TVF nên optimizer gộp nó vào plan; predicate phức tạp (join bảng phân quyền) sẽ trả giá trên **mọi** truy vấn.

![[Database-Mastery/assets/dbm-rel-ms-14-03-rls.svg]]

### 4.2 Mẫu cho ứng dụng dùng chung một database user

```sql
CREATE SCHEMA sec;
GO
CREATE FUNCTION sec.fn_tenant(@TenantId int)
RETURNS TABLE WITH SCHEMABINDING AS
RETURN SELECT 1 AS ok
WHERE @TenantId = CAST(SESSION_CONTEXT(N'TenantId') AS int);
GO
CREATE SECURITY POLICY sec.TenantPolicy
  ADD FILTER PREDICATE sec.fn_tenant(TenantId) ON dbo.Orders,
  ADD BLOCK  PREDICATE sec.fn_tenant(TenantId) ON dbo.Orders AFTER INSERT,
  ADD BLOCK  PREDICATE sec.fn_tenant(TenantId) ON dbo.Orders AFTER UPDATE
WITH (STATE = ON);
```

```sql
-- mỗi lần mượn connection
EXEC sp_set_session_context @key = N'TenantId', @value = 7, @read_only = 1;
```

`@read_only = 1` ngăn giá trị bị đổi tiếp cho tới khi connection được đóng (trả về pool). [S4] Nhờ đó một lỗ SQL injection chạy **sau** bước này không đổi được tenant. Nó không giúp gì nếu kẻ tấn công kiểm soát chính bước đặt context.

### 4.3 Những điều RLS không làm

- Policy áp dụng cho cả `dbo`, nhưng `dbo` có quyền tắt hoặc sửa policy; thay đổi đó có thể audit. [S4]
- `AFTER UPDATE` block predicate không được kiểm nếu các cột predicate dùng không đổi. [S4]
- Bảng lịch sử của temporal table **không** tự thừa hưởng predicate. [S4]
- Indexed view không tạo được trên bảng có policy; CDC và change tracking có thể làm lộ dữ liệu hoặc khoá cho người có quyền tương ứng. [S4]
- Với columnstore, predicate có thể khiến plan không dùng batch mode. [S4]

---

## 5. Mã hoá

![[Database-Mastery/assets/dbm-rel-ms-14-02-lop-ma-hoa.svg]]

### 5.1 TDE: mã hoá khi nằm yên

TDE mã hoá và giải mã **theo page** trong đường I/O: page được mã hoá trước khi ghi đĩa và giải mã khi đọc vào bộ nhớ; kích thước database không tăng. [S6]

Phân cấp khoá [S6]:

```
DPAPI (Windows) → Service Master Key (instance)
    → Database Master Key của master → certificate trong master
        → Database Encryption Key (lưu ở boot record của database)
            → page dữ liệu và log
```

```sql
USE master;
CREATE MASTER KEY ENCRYPTION BY PASSWORD = '<mật khẩu mạnh>';
CREATE CERTIFICATE TdeCert WITH SUBJECT = 'TDE';
BACKUP CERTIFICATE TdeCert TO FILE = 'D:\keys\tde.cer'
  WITH PRIVATE KEY (FILE = 'D:\keys\tde.pvk', ENCRYPTION BY PASSWORD = '<mật khẩu khác>');
USE Sales;
CREATE DATABASE ENCRYPTION KEY WITH ALGORITHM = AES_256
  ENCRYPTION BY SERVER CERTIFICATE TdeCert;
ALTER DATABASE Sales SET ENCRYPTION ON;
```

Những hệ quả vận hành [S6]:

- **Mất certificate và private key là mất dữ liệu.** Backup chúng ngay khi bật, giữ cả sau khi tắt TDE.
- Backup của database bật TDE cũng được mã hoá bằng DEK.
- Bật TDE kích hoạt **encryption scan** đọc từng page rồi ghi lại; có thể `SET ENCRYPTION SUSPEND`/`RESUME`.
- `tempdb` bị mã hoá theo, có thể ảnh hưởng hiệu năng database **khác** trên cùng instance.
- Instant file initialization không dùng được.
- Không mã hoá: dữ liệu FILESTREAM, file buffer pool extension, và kênh truyền.

**TDE chống được**: mất đĩa, mất file backup. **Không chống được**: tài khoản có quyền `SELECT`, SQL injection, DBA, ai đọc được bộ nhớ tiến trình.

### 5.2 Always Encrypted: server không thấy plaintext

Hai tầng khoá: **Column Encryption Key (CEK)** mã hoá dữ liệu cột; **Column Master Key (CMK)** mã hoá CEK và nằm trong kho khoá ngoài database (Azure Key Vault, Windows certificate store, HSM). Database chỉ lưu metadata và CEK ở dạng đã mã hoá. [S7] Driver mã hoá tham số trước khi gửi và giải mã kết quả khi nhận. [S7]

Thuật toán là `AEAD_AES_256_CBC_HMAC_SHA_256` (encrypt-then-MAC). Khác biệt hai kiểu nằm ở IV [S9]:

| | Deterministic | Randomized |
|---|---|---|
| Cùng plaintext | Cùng ciphertext | Ciphertext khác nhau |
| So sánh bằng, join, `GROUP BY`, index | Được | Không (nếu không có enclave) |
| Khoảng, `LIKE`, sắp xếp | Không | Chỉ với enclave |
| Rò rỉ | Lộ tần suất, đặc biệt khi ít giá trị | Thấp hơn nhiều |

[S7]

Ràng buộc với ứng dụng [S7]:

- Giá trị phải đi qua **tham số**; literal hay biến T-SQL không dùng được.
- Cột chuỗi mã hoá deterministic cần collation `BIN2` (thông báo lỗi operand type clash trong tài liệu thể hiện điều này).
- Khoá chính, unique, thống kê và khoá index trên cột randomized không được phép.
- Mã hoá dữ liệu có sẵn hay xoay khoá phải chuyển dữ liệu ra client rồi ghi lại, trừ khi dùng enclave.

Với JDBC, bật `columnEncryptionSetting=Enabled` và cấu hình provider cho kho khoá; Hibernate phải bind tham số đúng kiểu (ví dụ `nvarchar` so với `varchar`), nếu không sẽ gặp operand type clash. ◇

**Secure enclave** là vùng bộ nhớ được bảo vệ trong tiến trình server, cho phép so sánh khoảng, pattern matching và mã hoá tại chỗ; client có thể **attestation** để xác minh enclave là thật. SQL Server chỉ hỗ trợ VBS enclave, với HGS hoặc không attestation. [S8]

### 5.3 Ledger: chống sửa lén, không chống đọc

Ledger băm SHA-256 các hàng thay đổi theo cây Merkle, nối các transaction thành block; **digest** phải được cất ngoài database ở nơi không sửa được để về sau kiểm chứng. [S11] Nó phát hiện giả mạo, không ngăn chặn và không bảo mật nội dung.

---

## 6. SQL Server Audit

Audit dựng trên Extended Events. **Server audit** định nghĩa đích (file, Windows Application log, Security log); **server audit specification** và **database audit specification** chọn nhóm hành động. [S10]

```sql
USE master;
CREATE SERVER AUDIT a_main TO FILE (FILEPATH = 'E:\audit\')
  WITH (QUEUE_DELAY = 1000, ON_FAILURE = FAIL_OPERATION);
ALTER SERVER AUDIT a_main WITH (STATE = ON);
USE Sales;
CREATE DATABASE AUDIT SPECIFICATION s_orders FOR SERVER AUDIT a_main
  ADD (SELECT, UPDATE, DELETE ON dbo.Orders BY public),
  ADD (DATABASE_PERMISSION_CHANGE_GROUP)
  WITH (STATE = ON);
```

Hai tham số quyết định tính toàn vẹn [S12]:

| Tham số | Ý nghĩa | Mặc định |
|---|---|---|
| `QUEUE_DELAY` | Số ms tối đa trước khi sự kiện buộc được xử lý; `0` là đồng bộ | 1000 |
| `ON_FAILURE = CONTINUE` | Hoạt động tiếp tục, **bản ghi audit không được giữ** | Đây là mặc định |
| `ON_FAILURE = FAIL_OPERATION` | Hành động bị audit thì lỗi; hành động khác vẫn chạy | |
| `ON_FAILURE = SHUTDOWN` | Instance dừng nếu không ghi được | |

`MAX_ROLLOVER_FILES` và `MAXSIZE` mặc định `UNLIMITED` [S12]: không giới hạn thì đĩa đầy, giới hạn thì file cũ bị quay vòng, nên phải đẩy file ra kho ngoài.

---

## 7. Những vấn đề hóc búa

### 7.1 `DENY` mà vẫn đọc được

**Hiện tượng.** Kiểm toán thấy user đã bị `DENY SELECT` vẫn lấy được dữ liệu.

**Cơ chế.** Ownership chaining được xét trước khi thu thập `DENY` [S2]; hoặc `GRANT` mức cột thắng `DENY` mức bảng [S3]; hoặc user là `dbo`/`sysadmin`.

**Phát hiện.**

```sql
EXECUTE AS USER = 'clerk';
SELECT * FROM fn_my_permissions('sales.Orders', 'OBJECT');
REVERT;

SELECT referencing_id, OBJECT_NAME(referencing_id)
FROM sys.sql_expression_dependencies
WHERE referenced_id = OBJECT_ID('sales.Orders');
```

`fn_my_permissions` không phản ánh đường đi qua chain, nên phải rà cả danh sách module phụ thuộc và ai được `EXECUTE` chúng.

**Xử lý.** Coi quyền `EXECUTE` trên module là quyền dữ liệu; tách schema có chủ khác nhau khi muốn đứt chuỗi; giới hạn `CREATE`/`ALTER` trên schema nhạy cảm.

### 7.2 Dynamic SQL: injection và đứt chuỗi

**Hiện tượng.** Procedure chạy tốt cho admin, user thường bị "permission denied"; "sửa" bằng cách cấp `SELECT` trên bảng làm mất hết ý nghĩa của procedure.

**Cơ chế.** Ownership chaining không áp dụng cho dynamic SQL [S5]: chuỗi trong `sp_executesql` được kiểm quyền như người gọi gõ trực tiếp. Nếu chuỗi ghép từ input thì còn thêm injection.

**Xử lý.**

```sql
CREATE OR ALTER PROCEDURE sales.Search @city nvarchar(50), @sort sysname
AS
BEGIN
  IF @sort NOT IN (N'order_id', N'total') THROW 50001, 'sort không hợp lệ', 1;
  DECLARE @sql nvarchar(max) =
    N'SELECT order_id, total FROM sales.Orders WHERE city = @c ORDER BY '
    + QUOTENAME(@sort);
  EXEC sys.sp_executesql @sql, N'@c nvarchar(50)', @c = @city;
END
```

Giá trị đi bằng tham số; identifier đi qua danh sách cho phép và `QUOTENAME`; quyền giải bằng ký module hoặc `EXECUTE AS` một user hẹp. Tránh bật `TRUSTWORTHY` chỉ để gỡ lỗi quyền liên database ◇.

### 7.3 RLS rò thông tin qua kênh phụ

**Hiện tượng.** User chỉ thấy hàng của mình vẫn suy ra được giá trị ở hàng bị ẩn.

**Cơ chế.** Biểu thức của người dùng có thể được đánh giá trên hàng **trước** khi predicate loại nó; lỗi phát sinh để lộ giá trị. Ví dụ trong tài liệu: `SELECT 1/(salary-100000) ... WHERE name = ...` báo chia cho 0 khi lương đúng bằng con số đó. [S4] `DBCC SHOW_STATISTICS` báo cáo trên dữ liệu chưa lọc nên bị giới hạn người xem. [S4]

**Giới hạn còn lại.** RLS không phải ranh giới chống người dùng được chạy SQL tuỳ ý một cách ác ý.

**Xử lý.** Không trao SQL ad-hoc cho đối tượng cần cô lập mạnh; theo dõi lỗi số học/ép kiểu bất thường; tenant yêu cầu cô lập cao thì tách database.

### 7.4 RLS làm chậm và pool làm lẫn tenant

**Hiện tượng.** Bật policy xong một số truy vấn chuyển từ seek sang scan; hoặc request thấy kết quả rỗng.

**Cơ chế.** Predicate là một phần của truy vấn: index phải phục vụ nó. Hàm có ép kiểu trên **cột** làm mất seek. `SESSION_CONTEXT` thuộc kết nối; quên đặt thì so sánh với `NULL` và không hàng nào qua. Plan được compile một lần cho mọi tenant, nên tenant lớn và nhỏ dễ gây parameter sniffing ◇.

**Xử lý.** Index bắt đầu bằng `TenantId`; ép kiểu ở phía `SESSION_CONTEXT`, không ở cột; đặt context ở một chỗ duy nhất khi mượn connection (wrapper của `DataSource`), và test rằng thiếu context thì không thấy gì. Đo bằng actual execution plan có và không có policy.

### 7.5 Khôi phục database TDE sang máy khác

**Hiện tượng.** DR drill: `RESTORE` báo không tìm thấy certificate với thumbprint nào đó.

**Cơ chế.** DEK trong database được bảo vệ bằng certificate nằm ở `master` của instance **cũ**; backup database không chứa private key của nó. [S6]

**Phát hiện trước khi sự cố.**

```sql
SELECT DB_NAME(database_id) AS db, encryption_state, percent_complete,
       encryptor_thumbprint
FROM sys.dm_database_encryption_keys;
SELECT name, thumbprint, pvt_key_last_backup_date FROM master.sys.certificates;
```

**Xử lý.** Backup certificate + private key, cất **tách** khỏi backup dữ liệu; tạo certificate trên mọi replica và máy DR trước; diễn tập restore định kỳ.

### 7.6 Audit đầy đủ và sẵn sàng không thể cùng tối đa

**Hiện tượng.** Ổ audit đầy. Với `FAIL_OPERATION` ứng dụng lỗi hàng loạt; với `CONTINUE` hệ thống chạy êm và mất bằng chứng.

**Cơ chế.** Audit là hàng đợi sự kiện tới một đích có thể hỏng; `ON_FAILURE` chọn bên nào chịu thiệt. [S12] Thành viên `sysadmin` sửa được mọi thành phần audit, `db_owner` sửa được specification. [S10]

**Xử lý.** Chọn theo yêu cầu tuân thủ và ghi thành quyết định; giám sát dung lượng và `sys.dm_server_audit_status`; chuyển file sang kho chỉ-ghi-thêm do nhóm khác quản; audit cả nhóm thay đổi audit. Muốn khởi động lại instance bị chặn do `SHUTDOWN` thì dùng tham số `-m` hoặc `-f` [S10], quy trình này phải nằm trong runbook.

---

## 8. Phòng thí nghiệm

> [!warning] Chưa chạy
> Không chạy được SQL Server trong môi trường viết bài. Kết quả là kỳ vọng theo tài liệu. Chỉ chạy trên instance thử.

**Lab 1 — Ownership chain.** Tạo `USER clerk WITHOUT LOGIN`, chạy kịch bản mục 3.1, rồi `EXECUTE AS USER = 'clerk'` và thử cả hai đường. Sau đó đổi thân procedure thành `EXEC(N'SELECT ... FROM sales.Orders')`: kỳ vọng lỗi quyền.

**Lab 2 — RLS.** Chạy mục 4.2 với hai tenant. Kiểm: không đặt context → 0 hàng; đặt 7 rồi đặt lại 8 → lỗi vì read-only; `INSERT` hàng của tenant 8 → bị block predicate chặn. So plan trước và sau khi thêm index `(TenantId, order_date)`.

**Lab 3 — TDE.** Bật TDE, theo dõi `encryption_state` và `percent_complete`; backup database, restore sang instance thứ hai **không** nhập certificate để thấy lỗi, rồi nhập và restore lại.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Bật TDE là dữ liệu được mã hoá, DBA không đọc được"
> Sai. TDE giải mã khi page vào bộ nhớ; mọi truy vấn hợp lệ thấy plaintext. [S6]

> [!question]- "`DENY` luôn thắng"
> Có ngoại lệ: chủ sở hữu, `sysadmin`, `GRANT` mức cột, ownership chain. [S2][S3]

> [!question]- "Always Encrypted chỉ là TDE cho cột"
> Khác nơi giữ khoá: Always Encrypted mã hoá ở client và database không lưu khoá rõ. [S7]

> [!question]- "RLS thay được việc tách database cho tenant"
> Không, nếu mô hình đe doạ gồm người chạy được SQL tuỳ ý (kênh phụ) hoặc quản trị viên. [S4]

> [!question]- "Có audit là có đủ bằng chứng"
> Mặc định `CONTINUE` chấp nhận mất bản ghi khi đích hỏng. [S12]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. User bị `DENY SELECT` trên bảng nhưng có `EXECUTE` trên procedure cùng chủ. Đọc được không?
> Được, qua procedure, nếu procedure dùng SQL tĩnh.

> [!question]- Câu 2. Kẻ tấn công lấy được file `.bak` của database bật TDE. Đọc được không?
> Không, nếu không có private key của certificate. Nếu certificate backup nằm cùng chỗ với `.bak` thì coi như được.

> [!question]- Câu 3. Cần tìm theo số định danh chính xác và không muốn DBA đọc được. Chọn gì?
> Always Encrypted deterministic với CMK ngoài server, do nhóm khác DBA quản. Chấp nhận lộ tần suất bằng nhau.

> [!question]- Câu 4. Vì sao đặt `@read_only = 1` cho `SESSION_CONTEXT`?
> Để mã chạy sau đó trong cùng session (kể cả injection) không đổi được tenant.

> [!question]- Câu 5. Yêu cầu "không thao tác nào trên bảng X được thiếu log". Cấu hình gì, giá gì?
> `ON_FAILURE = FAIL_OPERATION` hoặc `SHUTDOWN`; giá là mất sẵn sàng khi đích audit hỏng. Kể cả vậy vẫn cần kiểm soát `sysadmin` và hiểu `QUEUE_DELAY` là bất đồng bộ.

---

## 11. Checklist thực hành

- [ ] Ứng dụng không chạy bằng `sa`/`db_owner`; quyền cấp qua role theo schema.
- [ ] Đã rà module nào đọc bảng nhạy cảm và ai được `EXECUTE`.
- [ ] Dynamic SQL dùng tham số và danh sách identifier cho phép.
- [ ] RLS: index theo cột predicate, test "thiếu context thì rỗng", bảng history cũng có policy.
- [ ] TDE: certificate đã backup, cất tách, restore đã diễn tập.
- [ ] Cột cần giấu với DBA dùng Always Encrypted, CMK do người khác quản.
- [ ] Audit: đã chọn `ON_FAILURE`, giới hạn dung lượng, chuyển file ra ngoài, có runbook.
- [ ] Kết nối bắt buộc TLS và kiểm certificate (không `trustServerCertificate=true` ở production). ◇

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Partitioning: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Tính năng bảo mật mới của SQL Server 2025 | S1 |
| Phân cấp securable, `CONTROL`, thuật toán kiểm tra quyền, chữ ký module | S2 |
| Ngoại lệ của `DENY` | S3 |
| RLS: loại predicate, `SESSION_CONTEXT`, giới hạn, kênh phụ | S4 |
| Ownership chaining, dynamic SQL, `EXECUTE AS` | S5 |
| TDE | S6 |
| Always Encrypted | S7, S9 |
| Secure enclave | S8 |
| Audit: kiến trúc, quyền can thiệp, khôi phục khi shutdown | S10 |
| Ledger | S11 |
| `QUEUE_DELAY`, `ON_FAILURE`, rollover | S12 |

### Danh mục nguồn

Đọc từ kho chính thức của Microsoft Learn (`github.com/MicrosoftDocs/sql-docs`, nhánh `main`).

- **S1** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/sql-server/what-s-new-in-sql-server-2025.md
- **S2** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/permissions-database-engine.md
- **S3** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/deny-transact-sql.md
- **S4** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/row-level-security.md
- **S5** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/execute-as-clause-transact-sql.md
- **S6** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/encryption/transparent-data-encryption.md
- **S7** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/encryption/always-encrypted-database-engine.md
- **S8** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/encryption/always-encrypted-enclaves.md
- **S9** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/encryption/always-encrypted-cryptography.md
- **S10** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/auditing/sql-server-audit-database-engine.md
- **S11** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/relational-databases/security/ledger/ledger-overview.md
- **S12** https://github.com/MicrosoftDocs/sql-docs/blob/main/docs/t-sql/statements/create-server-audit-transact-sql.md

> [!warning] Lưu ý trung thực
> (1) Không lab nào được chạy; T-SQL mẫu chưa được thực thi kiểm cú pháp. (2) Mục ◇ chưa đối chiếu: đường vòng bằng `CREATE PROCEDURE`; hành vi `USER_NAME()`/`ORIGINAL_LOGIN()`; mất chữ ký khi sửa module; chi tiết JDBC/Hibernate; `TRUSTWORTHY`; parameter sniffing dưới RLS; khuyến nghị TLS phía client. (3) Bài không đi sâu authentication (Windows, Entra, contained user) và dynamic data masking.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
