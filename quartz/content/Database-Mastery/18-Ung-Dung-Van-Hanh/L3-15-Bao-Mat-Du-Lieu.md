---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, l3, security, authentication, authorization, rls, encryption, tls, audit, masking]
aliases: [Bảo mật dữ liệu, Database security, Row-level security, Mã hoá at-rest in-transit, Data masking, Audit database]
---

# L3-15 — Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit

> **Bài này dành cho ai?** Bạn cấp cho ứng dụng một user database, bật `sslmode=require`, bật mã hoá đĩa và coi là xong. Bài này chỉ ra mỗi biện pháp đó chặn được ai, không chặn được ai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3. Chi tiết từng engine nằm ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat]], [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit]] và [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing]]. Bài này là khung chung và những chỗ khó xuyên engine.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `sslmode=require` chưa chắc chống được kẻ đứng giữa?
> 2. Mã hoá at-rest bảo vệ khỏi ai, và không bảo vệ khỏi ai?
> 3. Vì sao bật row-level security mà chủ bảng vẫn thấy mọi hàng?
> 4. Connection pool làm rò dữ liệu giữa các tenant bằng cách nào?
> 5. Mã hoá cột ngay trong database để khoá lộ ở đâu?
> 6. Audit log thế nào thì dùng được khi điều tra?

> [!summary] TL;DR (7 dòng)
> 1. Bắt đầu từ **mô hình đe doạ**: ai tấn công, họ đã có gì. Không có biện pháp nào chặn tất cả.
> 2. Xác thực bằng cơ chế challenge-response (SCRAM) hoặc chứng chỉ; TLS phải **xác minh danh tính server**, không chỉ mã hoá.
> 3. Ứng dụng không chạy bằng superuser hay chủ schema; tách role migrate, role runtime, role đọc báo cáo.
> 4. RLS là lưới an toàn thêm, có lối đi vòng: superuser, `BYPASSRLS`, chủ bảng, view, ràng buộc toàn vẹn.
> 5. Mã hoá đĩa/TDE chống mất phương tiện lưu trữ; chỉ mã hoá **ở client** mới giấu được dữ liệu khỏi server và DBA.
> 6. Khoá quản lý tách khỏi dữ liệu, dùng hai tầng (envelope) để xoay khoá không phải ghi lại toàn bộ.
> 7. Audit phải nằm ngoài tầm sửa của người bị audit, và log chính nó không được thành kho bí mật.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu PostgreSQL trích từ nhánh `REL_18_STABLE`; nhánh 19 đã có release notes ghi ngày 2026-11-19 [P19]. MySQL trích bản 8.4. Lab chạy trên **PostgreSQL 16.16** (gói Ubuntu 24.04); không chạy MySQL, MongoDB.

---

## 0. Ẩn dụ: toà nhà nhiều khoá

Cửa chính kiểm thẻ (xác thực). Thẻ chỉ mở một số tầng (phân quyền). Trong phòng hồ sơ, mỗi người chỉ được mở ngăn của phòng ban mình (row-level). Xe chở hồ sơ ra ngoài được niêm phong (mã hoá đường truyền). Kho có két (mã hoá at-rest), nhưng két **đang mở** trong giờ làm việc: ai đứng trong kho đều đọc được. Camera (audit) chỉ có giá trị nếu người bị quay không tự xoá được băng.

---

## 1. Mô hình đe doạ trước, công cụ sau

| Đối tượng | Đã có trong tay | Biện pháp có tác dụng |
|---|---|---|
| Người ngoài mạng | Địa chỉ, cổng | Không mở database ra Internet, `pg_hba`/firewall, xác thực mạnh |
| Kẻ nghe lén / đứng giữa | Gói tin | TLS có xác minh chứng chỉ và host name |
| Kẻ khai thác ứng dụng (SQL injection) | Quyền của user ứng dụng | Prepared statement, quyền tối thiểu, RLS, giới hạn lượng đọc |
| Người lấy được đĩa, snapshot, backup | File | Mã hoá volume/TDE/backup với khoá để nơi khác |
| DBA, người vận hành | Quyền quản trị, quyền OS | Mã hoá ở client, tách nhiệm vụ, audit đẩy ra ngoài |

Cột cuối quan trọng: mỗi hàng cần biện pháp **khác nhau**.

---

## 2. Xác thực

### 2.1 Luật khớp đầu tiên

PostgreSQL dùng `pg_hba.conf`: bản ghi **đầu tiên** khớp loại kết nối, địa chỉ, database và user sẽ được dùng; không có chuyện thử tiếp bản ghi sau khi xác thực thất bại, và không bản ghi nào khớp nghĩa là từ chối [HBA]. Hệ quả: một dòng `trust` rộng đặt phía trên sẽ vô hiệu hoá mọi dòng chặt bên dưới. Phương thức `reject` dùng để loại trước một host [HBA].

### 2.2 Mật khẩu

`scram-sha-256` là cơ chế challenge-response theo RFC 7677, chống nghe lén mật khẩu trên đường truyền không tin cậy [HBA]. Hỗ trợ mật khẩu MD5 đã bị **deprecated** và sẽ bị bỏ ở bản tương lai [ENC]. Chuyển đổi không tự động: phải đảm bảo mọi driver hỗ trợ SCRAM, đặt `password_encryption = 'scram-sha-256'`, **đặt lại mật khẩu** cho từng user rồi đổi `pg_hba.conf` [HBA].

### 2.3 Không dùng mật khẩu dài hạn khi tránh được

Chứng chỉ client, Kerberos/GSSAPI, hoặc token ngắn hạn từ hệ danh tính giảm số bí mật phải cất. Hai ví dụ: IAM database authentication của Amazon RDS (MariaDB, MySQL, PostgreSQL) dùng token sống 15 phút thay mật khẩu [IAM]; database secrets engine của Vault sinh tài khoản riêng cho từng client, có lease và bị thu hồi sau khi hết hạn [VAULT].

OWASP khuyên: database luôn yêu cầu xác thực kể cả kết nối cục bộ; thông tin đăng nhập không nằm trong web root, không commit vào repo, quyền đọc file giới hạn [ODB].

---

## 3. Mã hoá đường truyền: mã hoá chưa đủ

Kẻ đứng giữa có thể tự làm một đầu TLS. Chỉ khi client **xác minh** chứng chỉ thì TLS mới chống được.

| Client | Mặc định | Mức xác minh đầy đủ |
|---|---|---|
| libpq (PostgreSQL) | `sslmode=prefer`: thử SSL, thất bại thì **kết nối không mã hoá** [LIBPQ] | `verify-full`: CA tin cậy **và** host name khớp [LIBPQ] |
| MySQL client | `--ssl-mode=PREFERRED`: rơi về không mã hoá nếu không thiết lập được [MYTLS] | `VERIFY_IDENTITY` [MYTLS] |

`require` (PostgreSQL) và `REQUIRED` (MySQL) ép mã hoá; với MySQL thì `REQUIRED` không kiểm chứng chỉ [MYTLS]. Tài liệu libpq ghi thêm rằng nếu có file CA gốc thì `require` cư xử như `verify-ca` [LIBPQ], tức hành vi phụ thuộc một file trên máy client: đừng dựa vào điều đó, hãy ghi rõ `verify-full`. Khi dùng kho CA hệ thống (`sslrootcert=system`), libpq ép `verify-full` vì chứng chỉ từ CA công khai rất dễ xin [SRV].

Phía server, `hostssl` trong `pg_hba.conf` buộc SSL cho nhóm kết nối tương ứng [ENC]; MySQL có `require_secure_transport=ON`, từ chối kết nối TCP không SSL [MYTLS]. Kiểm cả hai phía: server ép mã hoá không làm client xác minh server.

---

## 4. Phân quyền: ai được làm gì trên hàng nào

### 4.1 Tách role theo nhiệm vụ

```
 owner_schema   (NOLOGIN)        sở hữu bảng
   └─ migrator  (LOGIN, CI/CD)   SET ROLE owner_schema khi chạy migration
 app_rw         (LOGIN)          SELECT/INSERT/UPDATE/DELETE đúng bảng cần
 app_ro         (LOGIN)          báo cáo, chỉ SELECT, statement_timeout ngắn
 dba_break_glass                 superuser, khoá mặc định, mở có phiếu, audit
```

OWASP khuyến nghị không dùng tài khoản `root`, `sa`, `SYS` cho ứng dụng, không cấp quyền quản trị instance, và giới hạn host được phép kết nối [ODB]. Superuser PostgreSQL bỏ qua mọi kiểm tra quyền (trừ quyền đăng nhập) [ROLE], nên ứng dụng chạy bằng superuser làm mọi phần còn lại của bài này vô nghĩa.

### 4.2 SQL injection là lỗi phân quyền bị khuếch đại

Dùng tham số hoá cho giá trị. Tên bảng, tên cột, hướng sắp xếp không tham số hoá được: ánh xạ lựa chọn của người dùng vào **danh sách cho phép** do ứng dụng sở hữu [OSQL]. ORM không tự miễn nhiễm (HQL nối chuỗi vẫn bị), và stored procedure nối chuỗi động bên trong vẫn bị [OSQL]. Quyền tối thiểu quyết định thiệt hại khi lỗi vẫn lọt.

### 4.3 Row-level security và các lối đi vòng

RLS gắn điều kiện vào bảng; hàng không thoả biểu thức sẽ không được xử lý [RLS]. Điều kiện được đánh giá trước các điều kiện của người dùng, trừ hàm `leakproof` mà optimizer có thể đẩy lên trước [RLS].

Các lối đi vòng được tài liệu nêu rõ [RLS][VIEW]:

| Lối | Hành vi |
|---|---|
| Superuser, role `BYPASSRLS` | Luôn bỏ qua |
| Chủ bảng | Thường bỏ qua, trừ khi `ALTER TABLE ... FORCE ROW LEVEL SECURITY` |
| View thường | Policy áp theo **chủ view**, không phải người gọi |
| View `security_invoker=true` | Policy và quyền theo người gọi |
| Ràng buộc unique, PK, FK | Kiểm tra toàn vẹn **luôn bỏ qua** RLS, tạo kênh ngầm |

View dùng để lọc hàng nên đặt `security_barrier` [VIEW].

![[Database-Mastery/assets/dbm-l3-15-02-tenant-qua-pool.svg]]

Ở mô hình đa tenant dùng chung user database, ngữ cảnh tenant thường truyền qua biến session, và pool tái sử dụng session. Xem vấn đề 6.2.

---

## 5. Mã hoá at-rest và quản lý khoá

![[Database-Mastery/assets/dbm-l3-15-01-lop-ma-hoa.svg]]

**Mã hoá volume.** Tài liệu PostgreSQL nói rõ: nó chặn đọc dữ liệu khi đĩa hoặc cả máy bị lấy cắp, nhưng **không** bảo vệ khi filesystem đang được mount [ENC].

**TDE ở database.** InnoDB dùng hai tầng khoá: master key nằm trong keyring mã hoá các tablespace key; tablespace key nằm (ở dạng mã hoá) trong header tablespace. `ALTER INSTANCE ROTATE INNODB MASTER KEY` chỉ mã hoá lại các tablespace key, không mã hoá lại dữ liệu [MYTDE]. Hai chỗ dễ quên: mã hoá redo log và undo log là tuỳ chọn **mặc định tắt** (`innodb_redo_log_encrypt`, `innodb_undo_log_encrypt`), và mất master key là mất dữ liệu [MYTDE]. Tài liệu cũng nói `component_keyring_file` không nhằm làm giải pháp tuân thủ quy định [MYTDE].

**Mã hoá cột phía server (`pgcrypto`).** Mọi hàm chạy trong server, nên dữ liệu và mật khẩu đi giữa client và server ở dạng rõ trừ khi kết nối được bảo vệ, và bạn phải tin cả quản trị hệ thống lẫn quản trị database [PGC][ENC].

**Mã hoá phía client.** Server chỉ nhận bản mã. MongoDB Queryable Encryption là một ví dụ truy vấn được trên bản mã, khoá ở client. Loại truy vấn phụ thuộc phiên bản: ngoài equality và range [MQE], prefix, suffix, substring chỉ là public preview ở 8.2/8.3 và GA từ 9.0; bản GA không tương thích dữ liệu đã tạo bằng bản preview [MQE9]. Đổi lại: tốn thêm dung lượng (metadata collection), mỗi trường mã hoá có index làm ghi chậm hơn [MQEF], và một số thông tin chẩn đoán bị che [MQE].

### 5.1 Khoá là bài toán chính

- Khoá mã hoá dữ liệu (DEK) được bọc bằng khoá mã hoá khoá (KEK); KEK phải mạnh ít nhất bằng khoá nó bảo vệ [OKEY].
- Mỗi khoá có **cryptoperiod**; giới hạn thời gian dùng làm giảm lượng dữ liệu lộ khi một khoá bị lộ. Lịch xoay khoá suy từ mô hình đe doạ và đánh giá rủi ro [OKEY].
- Khoá để **ở nơi khác** với dữ liệu và backup. Backup mã hoá mà khoá nằm cạnh trong cùng bucket là không mã hoá.
- Diễn tập **khôi phục backup cũ sau khi xoay khoá**: backup năm ngoái cần khoá năm ngoái.

---

## 6. Những vấn đề hóc búa

### 6.1 RLS bật rồi mà vẫn thấy hết

**Hiện tượng.** Test bằng user sở hữu bảng thấy mọi tenant; hoặc report qua view trả dữ liệu chéo.
**Nguyên nhân.** Chủ bảng bỏ qua RLS; view thường áp policy theo chủ view [RLS][VIEW].
**Giới hạn còn lại.** Superuser và `BYPASSRLS` luôn đi qua [RLS], nên công cụ dump chạy bằng các role này thấy mọi hàng.
**Phát hiện.** Truy vấn catalog tìm bảng có `relrowsecurity` nhưng chưa `relforcerowsecurity`, view trên các bảng đó chưa có `security_invoker`, role có `rolbypassrls`.
**Xử lý.** Ứng dụng không sở hữu bảng; `FORCE ROW LEVEL SECURITY`; view `security_invoker` (PostgreSQL 15+ [R15]); test âm tính chạy bằng đúng role runtime.

### 6.2 Ngữ cảnh tenant trôi theo connection

**Hiện tượng.** Thỉnh thoảng một request thấy dữ liệu của tenant khác; không tái hiện được trên máy dev.
**Nguyên nhân.** `SET app.tenant` là thiết lập mức session, sống qua `COMMIT`; pool trả connection đó cho request sau. Với pooler chế độ transaction, hai transaction liên tiếp của một client còn có thể rơi vào hai server connection khác nhau ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling]]).
**Cách xử lý.** Đặt bằng `SET LOCAL` (hoặc `set_config(..., true)`) **trong cùng transaction** với truy vấn. Một chi tiết quan sát được trong lab: sau khi transaction kết thúc, `current_setting('app.tenant', true)` trả về chuỗi rỗng chứ không phải NULL, nên policy phải viết `NULLIF(current_setting('app.tenant', true), '')::int`.
**Phát hiện.** Test hai tenant xen kẽ trên pool kích thước 1; log tenant cùng `pg_backend_pid()`.
**Giới hạn.** Ứng dụng bị SQL injection có thể tự đặt biến này. RLS theo biến session chống **lỗi lập trình**, không chống kẻ chạy được SQL tuỳ ý.

### 6.3 Kênh ngầm qua ràng buộc và qua policy đua nhau

**Hiện tượng.** Tenant A không đọc được hàng của B nhưng biết B có khoá nào: `INSERT` trùng trả lỗi unique.
**Nguyên nhân.** Kiểm tra toàn vẹn luôn bỏ qua RLS [RLS].
**Xử lý.** Khoá duy nhất gồm cả `tenant_id`; dùng khoá không đoán được; không đưa thông báo lỗi database thẳng ra ngoài.

Kênh khó hơn: policy chứa sub-select tới bảng phân quyền có thể có race. Tài liệu trình bày kịch bản: quyền của một người bị hạ trong khi người đó đang chờ lock hàng ở `READ COMMITTED`, và họ đọc được giá trị mới đáng lẽ không được thấy [RLS].

### 6.4 Mã hoá cột mà khoá nằm trong log

**Hiện tượng.** Cột đã mã hoá, nhưng khoá xuất hiện nguyên văn trong log server.
**Nguyên nhân.** Khoá được truyền như một tham số/literal trong câu SQL; bật `log_statement` (hoặc audit log kèm tham số, công cụ APM) là ghi lại cả câu. Lab dưới đây xác nhận.
**Xử lý.** Mã hoá ở ứng dụng; nếu buộc phải ở server thì dùng tham số bind và kiểm soát cấu hình log tham số. OWASP liệt kê mật khẩu và khoá trong nhóm dữ liệu không được ghi log [OLOG].
**Cái giá chung.** Cột mã hoá ngẫu nhiên không index được theo giá trị, không `ORDER BY`, không range. Mã hoá tất định cho phép equality nhưng lộ tần suất. Thiết kế "blind index" (HMAC của giá trị chuẩn hoá) là một cách tra cứu bằng equality; AWS Database Encryption SDK gọi đó là *beacon* (HMAC cắt ngắn). HMAC đủ độ dài vẫn tất định nên giữ nguyên phân bố tần suất; cắt ngắn tạo va chạm có chủ ý để giảm rò rỉ này [BEACON].

### 6.5 Masking không phải là bảo vệ

**Hiện tượng.** Màn hình hiện `**** 1234` nhưng người có quyền `SELECT` vẫn suy ra số đầy đủ.
**Nguyên nhân.** *Dynamic masking* biến đổi ở đầu ra, dữ liệu gốc vẫn ở bảng: người có quyền truy vấn tuỳ ý có thể suy ra bằng điều kiện `WHERE` thu hẹp dần, tài liệu SQL Server nêu rõ điều này [DDM]. *Static masking* (biến đổi chính dữ liệu trên bản sao dùng cho test) mới loại dữ liệu thật khỏi môi trường [ANON]; theo tác giả, bản sao đó còn phải giữ tính toàn vẹn tham chiếu và phân phối. Hành vi từng sản phẩm xem bài engine tương ứng.
**Xử lý.** Không cấp quyền bảng gốc cho người chỉ cần dữ liệu đã che; cấp qua view/hàm; môi trường không phải production chỉ nhận dữ liệu đã masking tĩnh hoặc sinh giả.

### 6.6 Audit dùng được khi điều tra

**Hiện tượng.** Log có hàng tỷ dòng nhưng không trả lời được "ai đã đọc hồ sơ X".
**Nguyên nhân.** Mọi request chung một user database; log chỉ có câu SQL, thiếu danh tính người dùng cuối; hoặc log nằm trên chính máy DBA quản lý.
**Cơ chế sẵn có.** pgAudit ghi audit mức session hoặc mức đối tượng qua logging chuẩn; object audit logging giúp giảm khối lượng bằng cách chỉ ghi các relation được chọn; chỉ superuser đổi được thiết lập; `pgaudit.log_parameter` mặc định `off` [AUD]. README cảnh báo khối lượng log có thể rất lớn và ảnh hưởng latency [AUD].
**Giới hạn của pgAudit.** Ghi log là best-effort, không theo transaction (commit xong vẫn có thể mất dòng audit), và không audit superuser một cách tin cậy được [AUD].
**Xử lý.** Truyền danh tính người dùng cuối (khuyến nghị của tác giả): `application_name` đưa được vào mỗi dòng log bằng `%a` trong `log_line_prefix` [CFG]; biến tuỳ biến đặt bằng `SET LOCAL` không có escape tương ứng nên phải ghi ra tường minh. Cả hai do client đặt, chỉ tin được khi client là ứng dụng của bạn; đẩy log ngay sang hệ lưu trữ chỉ-ghi-thêm do nhóm khác quản lý; cảnh báo theo hành vi (đọc hàng loạt, ngoài giờ); không ghi dữ liệu nhạy cảm vào log [OLOG]. Chống sửa bằng hash chain: chủ đề của track LOG trong đề cương.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, ngày 2026-12-24.

```sql
CREATE ROLE owner_r LOGIN; CREATE ROLE app LOGIN;
GRANT CREATE, USAGE ON SCHEMA public TO owner_r;
SET ROLE owner_r;
CREATE TABLE doc(id int PRIMARY KEY, tenant int NOT NULL, title text);
INSERT INTO doc VALUES (1,10,'bi mat cua tenant 10'), (2,20,'bi mat cua tenant 20');
ALTER TABLE doc ENABLE ROW LEVEL SECURITY;
CREATE POLICY t ON doc USING (tenant = current_setting('app.tenant', true)::int);
GRANT SELECT, INSERT ON doc TO app;
CREATE VIEW v_doc AS SELECT * FROM doc;
CREATE VIEW v_inv WITH (security_invoker = true) AS SELECT * FROM doc;
GRANT SELECT ON v_doc, v_inv TO app;
SELECT count(*) FROM doc;                 -- 2 : chủ bảng bỏ qua RLS

RESET ROLE; SET ROLE app;
SELECT count(*) FROM doc;                 -- 0 : chưa đặt tenant
SET app.tenant = '10';
SELECT count(*) FROM doc;                 -- 1
SELECT count(*) FROM v_doc;               -- 2 : rò qua view của chủ bảng
SELECT count(*) FROM v_inv;               -- 1

BEGIN; SET app.tenant = '20'; COMMIT;
SELECT current_setting('app.tenant');     -- 20 : còn lại sau COMMIT

RESET app.tenant;
BEGIN; SET LOCAL app.tenant = '10'; SELECT count(*) FROM doc; COMMIT;   -- 1
SELECT quote_literal(current_setting('app.tenant', true));              -- ''
SELECT count(*) FROM doc;   -- ERROR: invalid input syntax for type integer: ""

SET app.tenant = '10';
INSERT INTO doc VALUES (2, 10, 'x');      -- ERROR duplicate key: lộ sự tồn tại của id=2
```

Sau đó đổi policy sang `tenant = NULLIF(current_setting('app.tenant', true), '')::int`: trong transaction có `SET LOCAL` thấy 1 hàng, ngoài transaction thấy 0 hàng, không còn lỗi.

Phần thứ hai, mã hoá và nơi bản rõ còn lại:

```sql
CREATE EXTENSION pgcrypto;
CREATE TABLE s(plain text, enc bytea);
SET log_statement = 'all';
INSERT INTO s VALUES ('PLAINTEXT-4111',
                      pgp_sym_encrypt('SECRETVALUE-9999', 'KHOA-BI-MAT-123'));
```

Kết quả quan sát: chuỗi `KHOA-BI-MAT-123` và giá trị định mã hoá nằm nguyên văn trong log server. Cột không mã hoá (`PLAINTEXT-...`) tìm thấy bằng `grep -a` ngay trong file dữ liệu của bảng và trong `pg_wal`. Ai đọc được file thì đọc được dữ liệu; chỉ quyền OS đang bảo vệ.

Chưa chạy: TLS `verify-full` với chứng chỉ tự ký, pgAudit, TDE của MySQL.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Đã mã hoá đĩa nên SQL injection không đọc được dữ liệu"
> Truy vấn đi qua database đang mở khoá nhận bản rõ. Mã hoá đĩa chỉ chống lấy file khi hệ tắt hoặc đĩa rời máy [ENC].

> [!question]- "`sslmode=require` là an toàn"
> Mã hoá nhưng việc xác minh server tuỳ file CA ở client. Ghi rõ `verify-full` [LIBPQ].

> [!question]- "RLS thay được kiểm tra quyền ở ứng dụng"
> RLS không biết quy tắc nghiệp vụ theo hành động, và biến session do chính ứng dụng đặt. Nó là lớp thứ hai.

> [!question]- "Hash mật khẩu người dùng cuối bằng SHA-256 trong database là đủ"
> Mật khẩu người dùng cần hàm chậm có salt (Argon2id; scrypt; bcrypt cho hệ cũ; PBKDF2 khi cần FIPS); SHA-256 quá nhanh nên không phù hợp [OPW]. Theo tác giả, nên băm ở ứng dụng.

> [!question]- "Có audit log là đạt yêu cầu"
> Không nếu người bị audit sửa được log, hoặc log không gắn được hành động với con người.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. `pg_hba.conf` có dòng 1 `host all all 10.0.0.0/8 trust`, dòng 2 `host all app 10.1.2.3/32 scram-sha-256`. `app` từ 10.1.2.3 xác thực thế nào?
> `trust`: dòng đầu tiên khớp thắng, không xét tiếp [HBA].

> [!question]- Câu 2. Backup được mã hoá bằng DEK; bạn xoay KEK. Phải làm gì với backup cũ?
> Mã hoá lại DEK của chúng bằng KEK mới (rẻ), hoặc giữ KEK cũ cho tới khi backup hết hạn. Thử khôi phục để xác nhận.

> [!question]- Câu 3. Đội phân tích cần đếm khách theo tỉnh, không được thấy số căn cước. Cấp gì?
> View hoặc bảng dẫn xuất không chứa cột đó; không cấp `SELECT` trên bảng gốc. Masking đầu ra không đủ.

> [!question]- Câu 4. Vì sao `UNIQUE(email)` trong bảng đa tenant là một lỗ hổng nhỏ?
> Lỗi trùng cho tenant A biết email tồn tại ở tenant khác. Dùng `UNIQUE(tenant_id, email)` nếu nghiệp vụ cho phép.

> [!question]- Câu 5. DBA không được đọc nội dung y tế. Biện pháp nào đạt, biện pháp nào không?
> TDE, mã hoá đĩa, RLS đều không đạt với người có superuser/quyền OS. Cần mã hoá ở client với khoá mà DBA không truy cập được.

---

## 10. Checklist

- [ ] Có mô hình đe doạ viết ra; mỗi biện pháp chỉ rõ chặn ai.
- [ ] Không dòng `trust` trên mạng; SCRAM hoặc chứng chỉ; không còn MD5.
- [ ] Client ghi rõ `verify-full` / `VERIFY_IDENTITY`; server ép TLS.
- [ ] Role runtime không sở hữu bảng, không superuser, không `BYPASSRLS`.
- [ ] RLS: `FORCE`, view `security_invoker`, `SET LOCAL`, test chéo tenant tự động.
- [ ] Volume, backup, WAL/binlog, redo/undo đều mã hoá; khoá để nơi khác; đã thử khôi phục sau xoay khoá.
- [ ] Log không chứa mật khẩu, khoá, dữ liệu nhạy cảm.
- [ ] Audit đẩy ra ngoài, có người đọc và có cảnh báo.

---

## Chuỗi tri thức liên quan

- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]] — backup cũng là bản sao dữ liệu cần bảo vệ.
- [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant]] — lọc theo tenant trong tìm kiếm vector.
- [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar]] — mô hình phân quyền theo quan hệ.

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Khớp đầu tiên, `reject`, SCRAM, chuyển từ MD5 | HBA |
| MD5 deprecated; giới hạn mã hoá volume; `hostssl`; mã hoá cột | ENC |
| `sslmode` | LIBPQ; `sslrootcert=system`: SRV |
| MySQL `ssl-mode`, `require_secure_transport` | MYTLS |
| RLS: bỏ qua, leakproof, toàn vẹn tham chiếu, race | RLS |
| View và `security_invoker`, `security_barrier` | VIEW |
| Superuser | ROLE |
| TDE InnoDB | MYTDE |
| `pgcrypto` giới hạn | PGC |
| Queryable Encryption | MQE |
| Quyền tối thiểu, lưu credential | ODB |
| Tham số hoá, allow-list | OSQL |
| KEK, cryptoperiod | OKEY |
| Dữ liệu không ghi log | OLOG |
| pgAudit và giới hạn | AUD |
| Token ngắn hạn | IAM, VAULT |
| Queryable Encryption theo phiên bản, chi phí | MQE9, MQEF |
| `security_invoker` từ PostgreSQL 15 | R15 |
| Beacon / blind index | BEACON |
| Dynamic, static masking | DDM, ANON |
| `%a` trong `log_line_prefix` | CFG |
| Lưu mật khẩu người dùng | OPW |
| Kết quả lab | Tôi chạy trên PG 16.16 |

## Danh mục nguồn

- **HBA** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/client-auth.sgml
- **ENC, SRV** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/runtime.sgml
- **LIBPQ** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/libpq.sgml
- **RLS** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ddl.sgml
- **VIEW** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_view.sgml
- **ROLE** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/user-manag.sgml
- **PGC** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/pgcrypto.sgml
- **P19** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/release-19.sgml
- **MYTLS** — https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html
- **MYTDE** — https://dev.mysql.com/doc/refman/8.4/en/innodb-data-encryption.html
- **MQE** — https://www.mongodb.com/docs/manual/core/queryable-encryption/
- **ODB** — https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Database_Security_Cheat_Sheet.md
- **OSQL** — https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.md
- **OKEY** — https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Key_Management_Cheat_Sheet.md
- **OLOG** — https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Logging_Cheat_Sheet.md
- **AUD** — https://raw.githubusercontent.com/pgaudit/pgaudit/main/README.md
- **IAM** — https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html
- **VAULT** — https://developer.hashicorp.com/vault/docs/secrets/databases
- **MQE9** — https://www.mongodb.com/docs/manual/release-notes/9.0-compatibility/
- **MQEF** — https://www.mongodb.com/docs/manual/core/queryable-encryption/fundamentals/encrypt-and-query/
- **R15** — https://raw.githubusercontent.com/postgres/postgres/REL_15_STABLE/doc/src/sgml/release-15.sgml
- **BEACON** — https://docs.aws.amazon.com/database-encryption-sdk/latest/devguide/beacons.html
- **DDM** — https://github.com/MicrosoftDocs/sql-docs/blob/live/docs/relational-databases/security/dynamic-data-masking.md
- **ANON** — PostgreSQL Anonymizer: https://raw.githubusercontent.com/neondatabase/postgresql_anonymizer/master/README.md
- **CFG** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **OPW** — https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Password_Storage_Cheat_Sheet.md

> [!note] Lưu ý trung thực
> (1) Các mục trước đây đánh dấu chưa đối chiếu đã được đối chiếu nguồn ngày 2026-12-24; phần gắn nhãn "theo tác giả" hoặc "khuyến nghị của tác giả" là phán đoán. (2) Ma trận ở hình 1 và bảng mô hình đe doạ là khung suy luận của tác giả. (3) Các trang MySQL, MongoDB, AWS, Vault, Microsoft được đọc qua công cụ đọc trang (trích đoạn). (4) Lab không kiểm thử TLS, pgAudit, TDE.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning|L3-14 Benchmark và capacity planning: workload model, percentile, coordinated omission]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu|L3-16 Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor|L3-07 Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
