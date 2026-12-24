---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, security, privilege, vpd, tde, auditing, row-level-security, learning]
aliases: [Oracle security, Oracle VPD, DBMS_RLS, Oracle TDE, Oracle unified auditing, definer rights invoker rights]
---

# REL-ORA-14 — Bảo mật: privilege, VPD, TDE và unified auditing

> **Bài này dành cho ai?** Bạn biết `GRANT` và row-level security của PostgreSQL, cần hiểu Oracle cưỡng chế quyền ở đâu, mỗi công cụ chống được mối đe doạ nào, và những lỗ hổng nằm giữa chúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Common user và lockdown profile đã có ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao procedure "chạy được trong SQL*Plus" mà biên dịch báo thiếu quyền?
> 2. Definer's rights và invoker's rights khác nhau thế nào?
> 3. VPD thêm điều kiện lọc ở đâu, và ai không bị lọc?
> 4. Vì sao policy type sai gây rò dữ liệu?
> 5. TDE chống được gì và **không** chống được gì?
> 6. Unified audit trail nằm ở đâu và tăng không giới hạn thì sao?

> [!summary] TL;DR
> 1. Subprogram mặc định là definer's rights, và trong đó **mọi role bị tắt**.
> 2. VPD để hàm policy trả về mệnh đề `WHERE`; nhiều policy nối bằng `AND`.
> 3. `SYS` và người có `EXEMPT ACCESS POLICY` không bị VPD lọc.
> 4. Policy type cache predicate; chọn `STATIC` cho predicate phụ thuộc người dùng là lỗi rò dữ liệu.
> 5. TDE bảo vệ file và backup bị đánh cắp, không bảo vệ trước người dùng có quyền.
> 6. 26ai bỏ hỗ trợ traditional auditing; unified auditing bật mặc định.
> 7. VPD chỉ có ở Enterprise Edition; TDE cần thêm option Advanced Security.

---

## 0. Ẩn dụ: toà nhà văn phòng

Thẻ từ là xác thực; danh sách phòng được vào là privilege; tủ hồ sơ tự ẩn ngăn không phải của bạn là VPD; két sắt chống trộm khiêng cả tủ đi là TDE; camera là audit. Két sắt không ngăn được người đang giữ chìa khoá.

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-24)
> Theo bảng giấy phép 19c: **VPD** và **fine-grained auditing** chỉ có ở Enterprise Edition; **TDE** (cột và tablespace) và **Data Redaction** cần option trả phí **Oracle Advanced Security**. [B7] Một số dịch vụ cloud gói sẵn TDE theo điều kiện riêng; kiểm tra hợp đồng. ◇ Unified auditing cơ bản không nằm trong bảng trích được, tôi không khẳng định gì về giấy phép của nó.

---

## 1. Privilege và role

![[Database-Mastery/assets/dbm-rel-ora-14-cac-lop.svg]]

| Loại | Ví dụ | Lưu ý |
|---|---|---|
| System privilege | `CREATE TABLE`, `SELECT ANY TABLE` | Họ `… ANY …` vượt ranh giới schema ◇ |
| Object privilege | `SELECT ON app.orders` | Cấp theo đối tượng, một số tới mức cột ◇ |
| Role | Gói privilege | Bật/tắt theo session ◇ |
| Schema privilege (23ai trở đi) | `SELECT ANY TABLE ON SCHEMA app` | ◇ chưa đối chiếu trong bài này |

Trong Oracle, **schema** gắn với user sở hữu object ◇. Mẫu an toàn: một user sở hữu (không đăng nhập), một user chạy ứng dụng chỉ có quyền tối thiểu trên object của user kia.

### 1.1 Definer's rights và invoker's rights

- **Definer's rights** (mặc định, `AUTHID DEFINER`): chạy bằng quyền chủ sở hữu và phân giải tên object trong schema chủ sở hữu. [B1] **Mọi role bị tắt**: không dùng để kiểm tra quyền, và không `SET ROLE` được. [B2]
- **Invoker's rights** (`AUTHID CURRENT_USER`): chạy bằng quyền và schema của người gọi [B1]; role bật, trừ khi được gọi (trực tiếp hay gián tiếp) từ một unit definer's rights. [B2]
- Từ 12.1, `SYSDBA` không có hiệu lực trong unit definer's rights, kể cả khi người gọi nối `AS SYSDBA`. [B1]

Hệ quả hay gặp: DBA cấp quyền qua role, `SELECT` tay chạy được, nhưng `CREATE PROCEDURE` báo `ORA-00942`. Cách sửa là grant trực tiếp object privilege cho chủ procedure.

Definer's rights là công cụ tốt: cho ứng dụng `EXECUTE` trên package mà **không** cho chạm bảng. Đổi lại, một lỗ SQL injection trong đó chạy bằng quyền chủ sở hữu (bind variable ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]]). Invoker's rights có rủi ro ngược: mã của người khác chạy bằng quyền **của bạn**, được kiểm soát bằng `INHERIT PRIVILEGES` ◇.

---

## 2. Virtual Private Database

VPD gắn một **hàm policy** vào bảng, view hay synonym. Khi câu lệnh chạm đối tượng, database gọi hàm, nhận chuỗi predicate và viết lại câu lệnh, ứng dụng không hay biết. [B3]

```sql
CREATE OR REPLACE CONTEXT app_ctx USING app.ctx_pkg;   -- chỉ package này được ghi context ◇

CREATE OR REPLACE FUNCTION app.tenant_pred(p_schema VARCHAR2, p_object VARCHAR2)
RETURN VARCHAR2 IS
BEGIN
  RETURN 'tenant_id = SYS_CONTEXT(''app_ctx'',''tenant'')';
END;
/
BEGIN
  DBMS_RLS.ADD_POLICY(
    object_schema => 'APP', object_name => 'ORDERS', policy_name => 'p_tenant',
    function_schema => 'APP', policy_function => 'tenant_pred',
    statement_types => 'SELECT,INSERT,UPDATE,DELETE',
    update_check => TRUE);
END;
/
```

Các quy tắc [B4]:

- Predicate của nhiều policy trên cùng object nối bằng `AND`.
- Hàm trả chuỗi rỗng nghĩa là **không hạn chế gì**.
- `update_check` mặc định `FALSE`; dùng `statement_types` có `INSERT` thì phải bật, nếu không lỗi `ORA-28104`.
- Hàm policy không được ghi database; predicate giới hạn 4000 byte (32K nếu `long_predicate`).
- `SYS` và user có `EXEMPT ACCESS POLICY` không bị lọc.

VPD không lọc DDL như `TRUNCATE` hay `ALTER TABLE`. [B3] Muốn ẩn giá trị cột thay vì ẩn hàng, dùng `sec_relevant_cols_opt => DBMS_RLS.ALL_ROWS`: trả đủ hàng, cột nhạy cảm là `NULL`, chỉ áp cho `SELECT`. [B3]

So với RLS của PostgreSQL ◇: RLS khai báo biểu thức ngay trong `CREATE POLICY`, policy permissive nối bằng `OR` và bảng bật RLS mà không có policy thì từ chối tất cả. VPD sinh chuỗi SQL động và nối bằng `AND`; trả rỗng là mở toang. Hai mặc định ngược nhau.

---

## 3. Transparent Data Encryption

![[Database-Mastery/assets/dbm-rel-ora-14-tde.svg]]

Master key nằm trong keystore **ngoài** database (wallet, Oracle Key Vault, OCI KMS). Nó mã hoá khoá tầng dưới: một table key cho mỗi bảng có cột mã hoá, hoặc một khoá cho mỗi tablespace. [B5]

| | Column encryption | Tablespace encryption |
|---|---|---|
| Phạm vi | Cột chỉ định | Mọi object trong tablespace và redo của nó |
| Thuật toán mặc định | AES192 (CBC) | AES128 (CFB); Oracle khuyên AES256 |
| Index | Index cần `NO SALT`; không range scan | Range scan bình thường |
| Nén | | Không cản Advanced Compression, RMAN compression |

[B5] Vì mã hoá cột làm mất range scan, tablespace encryption là lựa chọn mặc định hợp lý. ◇

TDE bảo vệ data file và media backup khi bị đánh cắp. Nó **không** bảo vệ trước người dùng được cấp quyền: dữ liệu được giải mã trong suốt cho họ. [B5] Nó cũng không phải TLS: đường mạng cần cấu hình riêng ◇.

---

## 4. Unified auditing

Unified auditing bật mặc định và ghi vào một trail chung; traditional auditing bị bỏ hỗ trợ từ 26ai (cấu hình cũ còn chạy nhưng chỉ xoá được, không tạo hay sửa). [B6]

- Bản ghi vào bảng `AUD$UNIFIED` (schema `AUDSYS`, mặc định ở `SYSAUX`, chỉ cho `INSERT`); khi database không ghi được (đóng, read-only như Active Data Guard) thì tràn ra file `.BIN` và vẫn thấy qua `UNIFIED_AUDIT_TRAIL`. [B6]
- Nên chuyển trail sang tablespace riêng bằng `DBMS_AUDIT_MGMT.SET_AUDIT_TRAIL_LOCATION`; SE chỉ đặt được một lần trước khi có bản ghi nào; partition trail chỉ ở EE. [B6]
- Policy sẵn: `ORA_SECURECONFIG` (database tạo từ 12.2), `ORA_LOGIN_LOGOUT` (26ai); nâng cấp **không** tự bật. Một số hoạt động luôn bị audit và không tắt được. [B6]
- Role tách nhiệm vụ: `AUDIT_ADMIN` và `AUDIT_VIEWER`. Fine-grained auditing (`DBMS_FGA`) audit theo giá trị, ghi vào cùng trail. [B6]

```sql
CREATE AUDIT POLICY p_orders ACTIONS SELECT ON app.orders, DELETE ON app.orders;   -- ◇
AUDIT POLICY p_orders EXCEPT app_batch;                                          -- ◇
SELECT event_timestamp, dbusername, action_name, object_name, sql_text
FROM   unified_audit_trail
WHERE  object_name = 'ORDERS' ORDER BY event_timestamp DESC FETCH FIRST 20 ROWS ONLY;
```

---

## 5. Những vấn đề hóc búa

### 5.1 Quyền qua role "biến mất" trong PL/SQL

**Hiện tượng.** Câu lệnh chạy tay được, trong procedure hoặc view thì báo không thấy bảng.

**Cơ chế.** Definer's rights tắt mọi role. [B2] Quyền chỉ còn lại những gì grant trực tiếp. View cũng kiểm tra quyền của chủ view tương tự ◇.

**Đo.** `DBA_TAB_PRIVS` cho grant trực tiếp so với `DBA_ROLE_PRIVS`; chạy `SET ROLE NONE` rồi thử câu lệnh. ◇

**Xử lý.** Grant trực tiếp cho chủ object; hoặc invoker's rights nếu thật sự muốn dùng quyền người gọi.

### 5.2 Predicate cache sai người

**Hiện tượng.** Tenant B thấy đơn hàng của tenant A sau khi "tối ưu" policy.

**Cơ chế.** `DYNAMIC` (mặc định) chạy hàm mỗi lần truy cập. `STATIC` lưu predicate trong SGA và áp **cùng một chuỗi** cho mọi user của instance; `CONTEXT_SENSITIVE` cache tới khi application context đổi. [B3] Nếu hàm trả literal (`tenant_id = 7`) mà khai `STATIC`, người sau dùng literal của người trước.

**Đo.** Test hai session khác tenant; `V$VPD_POLICY` cho predicate đang gắn vào cursor. ◇

**Xử lý.** Hàm trả predicate **bất biến** chứa `SYS_CONTEXT(...)`, giá trị được đánh giá lúc thực thi [B3]; khi đó `SHARED_STATIC`/`CONTEXT_SENSITIVE` mới an toàn. Phát triển bằng `DYNAMIC` trước.

### 5.3 VPD mở toang khi context chưa đặt, hoặc đóng kín khó hiểu

**Cơ chế.** Hàm viết kiểu "không có context thì trả `NULL`" tức không lọc gì. [B4] Ngược lại `tenant_id = SYS_CONTEXT(...)` khi context rỗng so sánh với `NULL` nên không hàng nào ◇. Connection pool còn làm context của request trước sống tiếp nếu không xoá ◇.

**Xử lý.** Fail closed: thiếu context thì trả `'1=0'`. Đặt context khi mượn connection, xoá khi trả, và chỉ cho một package tin cậy ghi.

### 5.4 Đường vòng quanh VPD

**Hiện tượng.** Báo cáo tổng hợp lộ số liệu tenant khác.

**Cơ chế.** `SYS` và `EXEMPT ACCESS POLICY` không bị lọc [B4]; policy gắn vào bảng gốc hay view là tuỳ bạn, nên bản sao (materialized view, bảng staging, export) không tự mang policy ◇. Thông báo lỗi ràng buộc UNIQUE/FK cũng tiết lộ sự tồn tại của hàng bị ẩn ◇.

**Xử lý.** Rà ai có `EXEMPT ACCESS POLICY`; gắn policy cho mọi bản sao; đưa `tenant_id` vào khoá unique.

### 5.5 Policy làm plan xấu đi

**Cơ chế.** Predicate thêm vào tham gia tối ưu như mọi điều kiện khác; thiếu index trên cột lọc hoặc predicate chứa subquery thì mọi câu lệnh trên bảng cùng chịu. ◇ View merging quanh policy còn bị hạn chế để hàm người dùng không nhìn trộm hàng ẩn ◇ ([[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15]]).

**Đo.** `DBMS_XPLAN` cho thấy predicate đã nối trong phần Predicate Information ◇.

**Xử lý.** Index bắt đầu bằng cột tenant; predicate là phép so sánh đơn giản với context.

### 5.6 TDE: mất khoá và ảo giác an toàn

**Hiện tượng.** Khôi phục backup trên máy mới không mở được dữ liệu; hoặc dữ liệu vẫn rò dù "đã mã hoá".

**Cơ chế.** Dữ liệu không đọc được nếu không có master key; keystore giữ cả khoá cũ để mở backup cũ. [B5] Còn tài khoản ứng dụng bị chiếm vẫn đọc bình thường. [B5]

**Đo.** `V$ENCRYPTION_WALLET`, `DBA_TABLESPACES.ENCRYPTED` ◇. Kiểm thử khôi phục kèm keystore.

**Xử lý.** Backup keystore tách nơi với backup database, quản lý mật khẩu độc lập; mã hoá **cả** tablespace chứa bản sao (temp, audit nếu cần). Tablespace encryption bảo vệ cả redo và dữ liệu khi sort/join ra temp. [B5]

### 5.7 Audit trail phình và audit không ai đọc

**Cơ chế.** Policy rộng trên bảng nóng sinh một bản ghi cho mỗi truy cập; mặc định đổ vào `SYSAUX` [B6], nơi còn phục vụ thành phần hệ thống khác.

**Đo.** Đếm theo `UNIFIED_AUDIT_POLICIES` và giờ trong `UNIFIED_AUDIT_TRAIL`. ◇

**Xử lý.** Tablespace riêng, purge theo lịch bằng `DBMS_AUDIT_MGMT`, xuất ra hệ thống ngoài mà DBA không sửa được, audit hẹp theo rủi ro. Ứng dụng dùng một DB user chung thì truyền danh tính người dùng cuối qua `client_identifier` ◇, nếu không trail chỉ toàn tên service.

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng. VPD cần Enterprise Edition.

```sql
-- Lab 1: role bị tắt. APP có bảng T; U chỉ nhận quyền qua role R.
GRANT SELECT ON app.t TO r;  GRANT r TO u;
-- u:
SELECT * FROM app.t;                       -- chạy được
CREATE VIEW v AS SELECT * FROM app.t;      -- kỳ vọng ORA-00942 / thiếu quyền
CREATE PROCEDURE p IS n NUMBER; BEGIN SELECT COUNT(*) INTO n FROM app.t; END;
/                                          -- kỳ vọng lỗi biên dịch

-- Lab 2: STATIC sai. Cho hàm policy trả literal theo context, khai STATIC,
-- đặt context khác nhau ở hai session và so kết quả với DYNAMIC.
```

---

## 7. Hiểu lầm thường gặp

> [!question]- "Có role DBA là làm gì cũng được trong procedure."
> Role bị tắt trong definer's rights. [B2]

> [!question]- "Bật TDE là chống SQL injection lộ dữ liệu."
> Không; người có quyền nhận bản rõ. [B5]

> [!question]- "VPD bảo vệ trước DBA."
> `SYS` không bị lọc. [B4] Chống người quản trị cần công cụ khác như Database Vault (option) ◇.

## 8. Tự kiểm tra

> [!question]- Câu 1. Hai policy trên `ORDERS`: `region='VN'` và `status<>'X'`. Kết quả?
> Hàng thoả cả hai. [B4]

> [!question]- Câu 2. Hàm policy trả `NULL` cho user quản trị. Họ thấy gì?
> Mọi hàng (không bị policy đó hạn chế). [B4]

> [!question]- Câu 3. Đĩa chứa data file bị lấy trộm, tablespace đã mã hoá, keystore để cùng đĩa với auto-login. An toàn không?
> Không đáng kể: kẻ lấy đĩa có luôn khoá. ◇

## 9. Checklist

- [ ] Ứng dụng nối bằng user không sở hữu schema, không có quyền `ANY`.
- [ ] Mỗi policy VPD fail closed và được test hai tenant.
- [ ] Danh sách người có `EXEMPT ACCESS POLICY` được rà.
- [ ] Keystore được backup riêng và đã thử khôi phục.
- [ ] Audit trail có tablespace, lịch purge và nơi lưu ngoài.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| DR/IR, mặc định DR, `SYSDBA` | B1 |
| Role trong DR/IR | B2 |
| VPD viết lại câu lệnh, policy type, context, column masking, DDL | B3 |
| Miễn trừ, `update_check`, `AND`, predicate rỗng, giới hạn độ dài | B4 |
| TDE | B5 |
| Unified auditing | B6 |
| Giấy phép | B7 |

- **B1** https://docs.oracle.com/en/database/oracle/oracle-database/26/dbseg/definers-rights-and-invokers-rights.html
- **B2** https://docs.oracle.com/en/database/oracle/oracle-database/26/adobj/roles-with-invokers-rights-subprograms.html
- **B3** https://docs.oracle.com/en/database/oracle/oracle-database/21/dbseg/using-oracle-vpd-to-control-data-access.html
- **B4** https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_RLS.html
- **B5** https://docs.oracle.com/en/database/oracle/oracle-database/19/asoag/introduction-to-transparent-data-encryption.html
- **B6** https://docs.oracle.com/en/database/oracle/oracle-database/26/dbseg/introduction-to-auditing.html
- **B7** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html

> Lưu ý trung thực: không lab nào được chạy. B3 và B7 dài hơn phần công cụ đọc trả về. B3 (bản 21c) có câu cho rằng user có role DBA không bị VPD bảo vệ theo bản tóm lược tôi nhận được, nhưng trang `DBMS_RLS` không nhắc role DBA; tôi chỉ khẳng định `SYS` và `EXEMPT ACCESS POLICY`. Bài không trình bày phương thức xác thực (Kerberos, IAM…), network encryption, Database Vault, Data Redaction ở mức sâu. ◇ là kiến thức nền chưa đối chiếu, gồm cú pháp audit policy, schema privilege, so sánh với PostgreSQL và các view đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
