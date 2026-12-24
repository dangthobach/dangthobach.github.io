---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, security, roles, privileges, row-level-security, scram, tls, pg-hba, security-definer, audit, learning]
aliases: [PostgreSQL security, RLS, row-level security, pg_hba.conf, SCRAM, search_path attack, SECURITY DEFINER, default privileges, multi-tenant PostgreSQL]
---

# REL-PG-25 — PostgreSQL: bảo mật từ kết nối tới từng hàng

> **Bài này dành cho ai?** Ứng dụng kết nối bằng một role "cho tiện", phân tách tenant dựa vào `WHERE tenant_id = ?`, và bạn muốn database tự giữ được ranh giới đó, biết rõ nó giữ được tới đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]] (mỗi kết nối một backend), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]] (`pg_dump`). Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao cấp quyền xong mà bảng tạo ngày mai lại "permission denied"?
> 2. `SECURITY DEFINER` thiếu `search_path` bị chiếm quyền thế nào?
> 3. Ai đi vòng qua được row-level security?
> 4. Vì sao bật RLS làm một index đang tốt bị bỏ qua?
> 5. Biến tenant đặt bằng `SET` hỏng ra sao khi dùng connection pool?
> 6. `sslmode=require` chống được gì và không chống được gì?

> [!summary] TL;DR (8 dòng)
> 1. `pg_hba.conf`: dòng **khớp đầu tiên** quyết định, không thử dòng sau. [S7]
> 2. Quyền có nhiều tầng: database → schema → đối tượng → cột/hàng. `PUBLIC` có sẵn một số quyền, gồm `EXECUTE` trên mọi hàm mới. [S2]
> 3. Default privilege gắn với **role tạo đối tượng**, không kế thừa qua membership. [S3]
> 4. Mọi hàm `SECURITY DEFINER` phải đặt `search_path`, với `pg_temp` ở **cuối**. [S6]
> 5. RLS không áp cho superuser, `BYPASSRLS`, chủ bảng (trừ `FORCE`), và các kiểm tra ràng buộc. [S5]
> 6. Hàm không `LEAKPROOF` không được đẩy xuống trước policy, kể cả khi vì thế mất index. [S8]
> 7. Chỉ `sslmode=verify-full` chống được man-in-the-middle một cách đầy đủ. [S10]
> 8. `log_statement` có thể ghi mật khẩu dạng rõ; audit cần công cụ đúng. [S11]

---

## 0. Ẩn dụ: toà nhà văn phòng

| Toà nhà | PostgreSQL |
|---|---|
| Bảo vệ cổng đọc danh sách từ trên xuống, gặp dòng khớp là dừng | `pg_hba.conf` |
| Xuất trình thẻ | Xác thực (SCRAM, cert…) |
| Chìa khoá tầng, chìa khoá phòng | `USAGE` schema, quyền bảng |
| Trong phòng hồ sơ chung, mỗi người chỉ mở được ngăn của mình | Row-level security |
| Nhân viên trực ban làm hộ bằng chìa của mình | `SECURITY DEFINER` |
| Sổ ra vào | Log, pgaudit |

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **15**: database mới không còn cho mọi người `CREATE` trên schema `public`; database nâng cấp từ 14 trở về trước **giữ nguyên** quyền cũ. [S4]
> - **16**: `CREATEROLE` bị thu hẹp (cần `ADMIN OPTION`); `GRANT … WITH INHERIT/SET`. [S13]
> - **18**: MD5 bị đánh dấu deprecated; thêm xác thực `oauth`; AFTER trigger chạy bằng role lúc sự kiện được xếp hàng. [S14]
> - **19**: bỏ RADIUS; cảnh báo khi đăng nhập bằng MD5; `password_expiration_warning_threshold` (7 ngày); SNI phía server qua `pg_hosts.conf`; `GRANT/REVOKE … GRANTED BY`. [S15]
> - Lab chạy trên **16.16**.

![[Database-Mastery/assets/dbm-rel-pg-25-cac-cong-kiem-soat.svg]]

---

## 2. Cổng vào: pg_hba, xác thực, TLS

### 2.1 pg_hba.conf

Mỗi dòng gồm loại kết nối (`local`, `host`, `hostssl`, `hostnossl`, `hostgssenc`…), database, user, địa chỉ, phương thức. Dòng khớp đầu tiên được dùng; xác thực thất bại **không** rơi xuống dòng sau; không dòng nào khớp thì bị từ chối. File được đọc khi khởi động và khi reload; view `pg_hba_file_rules` cho kiểm lỗi trước. [S7]

- `trust` cho vào vô điều kiện; `password` gửi mật khẩu rõ, tránh trên mạng không tin cậy. [S7]
- `md5` đã deprecated. Nếu dòng ghi `md5` mà mật khẩu lưu dạng SCRAM thì SCRAM được dùng tự động. [S7][S9]

### 2.2 Mật khẩu

`scram-sha-256` là challenge-response (RFC 7677), lưu mật khẩu dạng hash; `md5` không bảo vệ được khi hash bị lấy. `password_encryption` **tại thời điểm đặt mật khẩu** quyết định dạng lưu. Chuyển đổi: xác nhận driver hỗ trợ SCRAM → đặt `password_encryption` → đặt lại mật khẩu từng role → đổi `pg_hba.conf`; kiểm dạng hash trong `pg_authid`. [S9] Đổi tham số mà không đặt lại mật khẩu thì hash cũ vẫn là MD5.

### 2.3 TLS và sslmode

| `sslmode` | Nghe lén | Giả mạo server (MITM) [S10] |
|---|---|---|
| `disable` | Không chống | Không |
| `allow`, `prefer` (mặc định) | Có thể | Không |
| `require` | Có | Không (xem ghi chú) |
| `verify-ca` | Có | Tuỳ chính sách CA |
| `verify-full` | Có | Có |

Ghi chú: nếu có sẵn file root CA, `require` hành xử như `verify-ca` để tương thích ngược; đừng dựa vào điều đó. [S10]

Mặc định `prefer` chỉ giữ để tương thích ngược, không khuyến nghị cho triển khai an toàn. [S10] Phía server dùng `hostssl` để **ép** TLS; phía client dùng `verify-full` để biết mình đang nói chuyện với ai. Hai việc độc lập.

---

## 3. Role và quyền

### 3.1 Role, membership, kế thừa

Không có "user" và "group" riêng, chỉ có role. Membership có hai công tắc [S1]:

- `INHERIT`: thành viên dùng quyền của role cha ngay, không cần làm gì.
- `SET`: thành viên được `SET ROLE` để "trở thành" role cha; đối tượng tạo lúc đó thuộc role cha.

`LOGIN`, `SUPERUSER`, `CREATEDB`, `CREATEROLE` **không bao giờ** kế thừa; phải `SET ROLE`. [S1] Lab: `bob` là thành viên với `INHERIT FALSE, SET TRUE` bị `permission denied` cho tới khi `SET ROLE`. Đó là cách làm "sudo": quyền nguy hiểm chỉ có khi chủ động bật.

Role dựng sẵn đáng chú ý [S12]: `pg_read_all_data`/`pg_write_all_data` đọc/ghi mọi bảng nhưng **không** tự vượt RLS; `pg_execute_server_program` và `pg_read_server_files` bỏ qua kiểm tra quyền khi truy cập file và có thể leo lên superuser.

### 3.2 Quyền mặc định của PUBLIC

`PUBLIC` là mọi role. Mặc định nó có [S2]: `CONNECT` và `TEMPORARY` trên database, `EXECUTE` trên function/procedure, `USAGE` trên language, type, domain. Bảng, sequence, schema: không có gì. Muốn chặt, `REVOKE` trong cùng transaction tạo đối tượng. [S2] Riêng schema `public`, mọi người có `USAGE`. [S4]

### 3.3 Default privilege

`ALTER DEFAULT PRIVILEGES` chỉ tác động đối tượng tạo **sau đó**, **bởi role được nêu** (hoặc role hiện tại nếu bỏ `FOR ROLE`). Nó không kế thừa qua membership. Và quyền theo schema được **cộng thêm** vào quyền toàn cục, nên không thể dùng `IN SCHEMA … REVOKE` để gỡ một quyền mặc định toàn cục. [S3]

---

## 4. search_path và SECURITY DEFINER

`search_path` mặc định là `"$user", public`. `pg_catalog` luôn được tìm; bảng tạm (`pg_temp`), nếu không liệt kê, được tìm **đầu tiên** cho tên bảng và kiểu dữ liệu (không cho hàm và toán tử). [S16]

Thêm một schema vào `search_path` là tin mọi người có `CREATE` trên đó: họ có thể đặt đối tượng trùng tên và chạy mã với quyền của bạn. [S4] Ba mẫu dùng tài liệu nêu: schema riêng cho mỗi user (khuyến nghị); bỏ `public` khỏi đường tìm; hoặc giữ mặc định và cho `CREATE` trên `public`, mẫu cuối **không bao giờ an toàn** trừ khi chỉ có người tin nhau. [S4]

![[Database-Mastery/assets/dbm-rel-pg-25-security-definer-search-path.svg]]

Hàm `SECURITY DEFINER` chạy với quyền chủ hàm. Cách viết an toàn [S6]:

```sql
BEGIN;
CREATE FUNCTION admin.check_pin(u text, p text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = admin, pg_temp
  AS $$ ... $$;
REVOKE ALL ON FUNCTION admin.check_pin(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin.check_pin(text,text) TO login_service;
COMMIT;
```

---

## 5. Row-level security

### 5.1 Mô hình [S5]

- `ENABLE ROW LEVEL SECURITY` mà chưa có policy: **từ chối tất cả**.
- `USING` lọc hàng đang có được thấy/sửa; `WITH CHECK` kiểm hàng mới hoặc sau sửa; bỏ `WITH CHECK` thì dùng `USING`.
- Policy permissive (mặc định) nối bằng **OR**; restrictive nối bằng **AND**.
- Biểu thức policy được đánh giá **trước** điều kiện và hàm của người dùng, trừ hàm `LEAKPROOF`.
- Superuser và role `BYPASSRLS` luôn bỏ qua; chủ bảng bỏ qua trừ khi `FORCE ROW LEVEL SECURITY`.
- `row_security = off` không vượt policy; nó biến việc bị lọc thành **lỗi**, hữu ích khi backup.

### 5.2 View

View thường kiểm quyền và **policy theo chủ view**; view `security_invoker = true` dùng quyền và policy của người truy vấn. [S17] `security_barrier` ngăn hàm của người dùng nhận giá trị hàng trước khi điều kiện của view lọc xong, đổi lại plan có thể chậm hơn; nó không chặn suy luận qua `EXPLAIN`, thời gian chạy hay thống kê. [S8]

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — "Hôm qua còn đọc được, bảng mới thì permission denied"

**Hiện tượng.** Đã chạy `ALTER DEFAULT PRIVILEGES … GRANT SELECT … TO app`, bảng mới vẫn không đọc được.

**Nguyên nhân.** Lệnh đó chỉ áp cho bảng do đúng role được nêu tạo. Lab: với `FOR ROLE migrator IN SCHEMA shop`, `app` đọc được bảng do `migrator` tạo (`t`) nhưng không đọc được bảng do `alice` tạo (`f`). Thường gặp khi một người chạy migration bằng tài khoản cá nhân.

Biến thể: `ALTER DEFAULT PRIVILEGES … IN SCHEMA shop REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` **không làm gì**: lab cho `bob` vẫn `execute` được. Chỉ dạng không có `IN SCHEMA` mới gỡ được (lab: `f`). [S3]

**Đo.** `\ddp` trong psql [V1], catalog `pg_default_acl`, `has_table_privilege()`.

**Xử lý.** Mọi DDL chạy dưới một role chủ sở hữu duy nhất (`SET ROLE` nếu cần); đặt default privilege cho role đó; thêm test CI kiểm `has_table_privilege` sau migration.

### Vấn đề 2 — Chiếm quyền qua bảng tạm

**Hiện tượng.** Hàm kiểm PIN trả `true` cho giá trị sai.

**Nguyên nhân.** Hàm `SECURITY DEFINER` đọc `pwds` không ghi schema và không đặt `search_path`. Người gọi quyết định đường tìm, và bảng tạm của họ được tìm trước. Lab: `mallory` không đọc được `admin.pwds`, nhưng tạo `TEMP TABLE pwds` chứa giá trị mình chọn rồi gọi hàm: **`t`**. Sau `ALTER FUNCTION … SET search_path = admin, pg_temp`: **`f`**.

(Trong lab chủ hàm là superuser, và người tấn công cấp `SELECT` trên bảng tạm cho `public`.)

**Giới hạn.** Quyền `TEMPORARY` mặc định thuộc `PUBLIC`. [S2] `SET search_path = admin` mà quên `pg_temp` vẫn hỏng, vì bảng tạm không liệt kê thì được tìm trước. [S16]

**Xử lý.** Đặt `search_path` kết thúc bằng `pg_temp`, ghi rõ schema trong thân hàm, chủ hàm là role hẹp nhất đủ dùng, thu hồi `EXECUTE` của `PUBLIC`. Rà soát mọi hàm `SECURITY DEFINER` không đặt `search_path`:

```sql
select p.oid::regprocedure, p.proconfig from pg_proc p
where p.prosecdef
  and not exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) c
                  where c like 'search_path=%');
```

Đừng lọc bằng `proconfig is null`: trên 16.16, hàm chỉ có `SET work_mem` vẫn thiếu `search_path` nhưng `proconfig` khác null nên lọt qua. Với hàm đã đặt, còn phải xem `pg_temp` có ở cuối không. [V2]

### Vấn đề 3 — RLS bật rồi mà vẫn thấy tất cả

**Hiện tượng.** Ứng dụng đa tenant đọc được dữ liệu của mọi tenant.

**Nguyên nhân và số đo** (bảng 100.000 hàng, 100 tenant):

| Đường đi | Số hàng thấy |
|---|---|
| Kết nối bằng **chủ bảng**, chưa `FORCE` | 100.000 |
| Chủ bảng sau `FORCE`, tenant 7 | 1.000 |
| Role thường, chưa đặt tenant | 0 |
| Role thường, qua view thường do chủ bảng sở hữu | **100.000** |
| Role thường, qua view `security_invoker` | 1.000 |

Hai dòng in đậm là hai lỗi phổ biến: ứng dụng dùng chung role với migration (là chủ bảng), và một view báo cáo tạo ra "cửa sau".

**Xử lý.** Role ứng dụng không sở hữu bảng, không `BYPASSRLS`; bật `FORCE`; mọi view trên bảng có RLS đặt `security_invoker`; test tích hợp chạy bằng **đúng role ứng dụng** và khẳng định số hàng.

**Policy thứ hai mở rộng, không thu hẹp.** Thêm `CREATE POLICY … FOR SELECT USING (amount > 990)` (permissive) làm tenant 7 thấy 1.900 hàng của **10 tenant**. Điều kiện nhằm siết phải là `AS RESTRICTIVE`.

**Policy có subquery** (ví dụ tra bảng thành viên) còn có thể rò dữ liệu do tranh chấp ở `READ COMMITTED`; tài liệu nêu các cách: `FOR SHARE` trong subquery, hàm security definer, hoặc khoá bảng được tham chiếu khi sửa nó. [S5]

### Vấn đề 4 — Ngữ cảnh tenant và connection pool

![[Database-Mastery/assets/dbm-rel-pg-25-ngu-canh-tenant-trong-pool.svg]]

**Hiện tượng.** Thỉnh thoảng một request thấy dữ liệu tenant khác; hoặc lỗi `invalid input syntax for type integer: ""`.

**Nguyên nhân.** Policy đọc `current_setting('app.tenant', true)::int`. `SET` thường sống tới hết session sau khi commit; `SET LOCAL` hết cùng transaction. [S18] Kết nối trong pool là một session dùng chung. Lab còn cho thấy: sau khi biến tuỳ biến đã từng được đặt trong session, `current_setting(…, true)` trả **chuỗi rỗng**, không phải NULL, nên ép kiểu `::int` lỗi.

**Xử lý.**

```sql
create policy tenant on crm.orders
  using (tenant_id = nullif(current_setting('app.tenant', true), '')::int);
```

và đặt bằng `SET LOCAL` (hoặc `set_config(..., true)` [V3]) **bên trong** transaction của request. Lab: với `nullif`, sau khi transaction kết thúc, truy vấn trả **0 hàng**: hỏng theo hướng đóng. Trong Spring, đặt ở đầu transaction và chạy trên đúng kết nối của transaction đó: `DataSourceTransactionManager` gắn một `Connection` vào thread hiện tại, và mã JDBC phải lấy nó qua `JdbcTemplate` hoặc `DataSourceUtils.getConnection` thay vì gọi thẳng `DataSource.getConnection()`. [V4]

**Giới hạn phải nói thẳng.** Bất kỳ ai chạy được SQL trên kết nối đó đều `SET app.tenant` được. Mô hình này chống **lỗi lập trình** (quên `WHERE`), không chống SQL injection hay ứng dụng bị chiếm. Muốn ranh giới mạnh hơn phải gắn tenant với role/đăng nhập (`current_user`) hoặc tách database, đổi lại khó pool.

### Vấn đề 5 — Bật RLS, truy vấn mất index

**Hiện tượng.** `where lower(email) = 'user107@example.com'` chạy 0,026 ms với chủ bảng, 0,6 ms với role ứng dụng.

**Nguyên nhân.** Để không rò dữ liệu, hàm không `LEAKPROOF` của người dùng không được chạy trên hàng chưa qua policy; điều kiện dùng nó không trở thành điều kiện index trước policy. [S8] `lower` có `proleakproof = f` (`texteq`, `int4eq` là `t`; `textlike`, `int4div` là `f`).

| Role | Plan (lab) |
|---|---|
| Chủ bảng | `Index Scan using orders_lower_idx`, 1 hàng |
| Role ứng dụng | `Bitmap Index Scan on orders_tenant_id_idx` rồi `Filter: lower(email) = …`, `Rows Removed by Filter: 999` |

Với tenant lớn, 999 thành hàng triệu.

**Xử lý.** Thiết kế index bắt đầu bằng cột của policy (`(tenant_id, …)`); lưu sẵn dạng chuẩn hoá thành cột (`email_lower`) và so bằng `=`; `LIKE`/tìm mờ trên bảng RLS cần đo bằng đúng role. Đánh dấu hàm là `LEAKPROOF` cần superuser và là một lời cam kết bảo mật: hàm không được lộ gì về đối số, kể cả qua thông báo lỗi. [S6]

### Vấn đề 6 — Kênh rò gián tiếp

**Hiện tượng.** Policy đúng, nhưng vẫn đoán được dữ liệu tenant khác.

**Nguyên nhân và quan sát.**
- **Ràng buộc.** Unique/PK/FK luôn bỏ qua RLS. [S5] Lab: tenant 7 chèn `id = 8` (của tenant 8, không nhìn thấy) nhận `duplicate key value violates unique constraint`. Vậy `id` 8 tồn tại. Ở bảng có RLS, thông báo không kèm dòng `DETAIL: Key (id)=…`; ở bảng thường thì có.
- **EXPLAIN.** Khi ép seq scan, `EXPLAIN ANALYZE` của role ứng dụng in `Rows Removed by Filter: 99000`: biết tổng số hàng của các tenant khác. [S8] nêu cùng loại kênh: `EXPLAIN`, thời gian chạy, thống kê.
- **Hàm có side effect.** Qua view **không** `security_barrier`, lab dùng hàm `COST` cực nhỏ in ra `LEAK tenant 1…4`. Cùng hàm đó trên bảng có RLS: không in gì.

**Xử lý.** Khoá chính không đoán được (UUID) hoặc unique ghép `(tenant_id, …)`; không cho tenant chạy SQL tự do; coi RLS là chống rò nội dung hàng, không phải chống mọi suy luận.

### Vấn đề 7 — Backup, log và audit

**`pg_dump`.** Chạy bằng role bị RLS, lab cho:

```
pg_dump: error: query failed: ERROR:  query would be affected by row-level security policy for table "orders"
```

Đó là hành vi mong muốn: thà lỗi còn hơn bản dump thiếu hàng. Backup chạy bằng role có `BYPASSRLS`; kiểm mã thoát.

**Log.** `log_statement` (`none`/`ddl`/`mod`/`all`) có thể ghi dữ liệu nhạy cảm và cả mật khẩu rõ trong câu lệnh. [S11] Đặt mật khẩu bằng `\password` của psql thay vì gõ trong SQL [S9], và giới hạn quyền đọc log. Từ 18, `log_connections` không còn chỉ là boolean mà chọn được mức chi tiết (`receipt`, `authentication`, `authorization`…); xác thực thất bại luôn được ghi. [S11][S20]

**Audit.** `log_statement` ghi điều người dùng **gửi**, không ghi điều database **làm**. Lab: chạy `DO $$ … execute 'delete from plain …' $$` và log chỉ có câu `do`; không có dòng `delete` nào dạng câu lệnh riêng. pgaudit ghi được câu lệnh bên trong và tên đối tượng, có chế độ theo lớp (session) và theo đối tượng; tài liệu của nó nói không thể audit superuser một cách đáng tin. [S19]

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-24, **PostgreSQL 16.16** (Ubuntu 24.04), cluster dùng xong bỏ. Kết nối local dùng `trust`, chuyển role bằng `SET ROLE`/`SET SESSION AUTHORIZATION`.
> **Chưa chạy:** xác thực bằng mật khẩu (SCRAM/MD5), pgaudit, OAuth, SNI và mọi tính năng 18/19.

### Lab 1 — Kế thừa và default privilege

```sql
grant dev_group to bob with inherit false, set true;
set session authorization bob;
select * from secrets;      -- ERROR: permission denied
set role dev_group;
select * from secrets;      -- 1
alter default privileges for role migrator in schema shop grant select on tables to app;
-- bảng do migrator tạo: app đọc được; bảng do alice tạo: không
```

### Lab 2 — SECURITY DEFINER

```sql
-- hàm không SET search_path, thân hàm đọc "pwds"
set session authorization mallory; set search_path = admin;
create temp table pwds(username text, pin text);
insert into pwds values ('root','guess'); grant select on pwds to public;
select admin.check_pin('root','guess');     -- t
-- sau khi: alter function admin.check_pin(text,text) set search_path = admin, pg_temp;  → f
```

### Lab 3 — RLS

```sql
create table crm.orders(id int primary key, tenant_id int not null, email text, amount int);
insert into crm.orders select g, g%100, 'user'||g||'@example.com', g%1000
  from generate_series(1,100000) g;
create index on crm.orders(tenant_id);
create index on crm.orders(lower(email));
alter table crm.orders enable row level security;
create policy tenant on crm.orders
  using (tenant_id = current_setting('app.tenant', true)::int);
set role web; set app.tenant = '7';
update crm.orders set amount=1 where id=8;          -- UPDATE 0
update crm.orders set tenant_id=8 where id=7;       -- ERROR: new row violates row-level security policy
insert into crm.orders values (200001, 9, 'x', 1);  -- ERROR (WITH CHECK)
```

### Lab 4 — TLS và pg_hba

Chứng chỉ tự ký cho `db.lab.test`; `pg_hba.conf` có `hostssl … trust` và `hostnossl … reject`.

| Client | Kết quả |
|---|---|
| `sslmode=disable` | `pg_hba.conf rejects connection … no encryption` |
| `sslmode=require`, nối tới `127.0.0.1` | TLSv1.3, thành công (không kiểm tên) |
| `verify-full`, `host=127.0.0.1` | `server certificate for "db.lab.test" (and 1 other name) does not match host name` |
| `verify-full`, `host=db.lab.test hostaddr=127.0.0.1` | Thành công |

Thứ tự dòng: `reject all` đứng trước `trust web` → `web` bị từ chối; đảo lại → `web` vào được. Dòng sai (`trsut`): `pg_hba_file_rules` chỉ đúng số dòng và lỗi; sau reload, log ghi `was not reloaded` và cấu hình **cũ** tiếp tục có hiệu lực, nên đừng suy ra reload đã thành công chỉ vì `pg_reload_conf()` trả `t`.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`GRANT SELECT ON ALL TABLES` là đủ cho cả bảng tương lai"
> Nó chỉ áp bảng đang có. Bảng mới cần default privilege của đúng role tạo. [S3]

> [!question]- "Bật RLS là an toàn đa tenant"
> Không nếu ứng dụng là chủ bảng, superuser, có `BYPASSRLS`, hoặc đi qua view thường. [S5][S17]

> [!question]- "`sslmode=require` chống được giả mạo server"
> Không. [S10]

> [!question]- "Đổi `password_encryption` là xong việc chuyển sang SCRAM"
> Mật khẩu phải được đặt lại. [S9]

> [!question]- "Hết dòng `pg_hba` này thì thử dòng sau"
> Không có fall-through. [S7]

> [!question]- "`pg_read_all_data` đọc được mọi thứ kể cả dưới RLS"
> Không, trừ khi role có `BYPASSRLS`. [S12]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Role ứng dụng có `INHERIT FALSE, SET TRUE` vào role quản trị. Truy vấn thường có quyền quản trị không?
> Không. Chỉ sau `SET ROLE`.

> [!question]- Câu 2. Hàm security definer đặt `SET search_path = app`. Còn lỗ hổng không?
> Còn: `pg_temp` không liệt kê nên được tìm trước cho bảng và kiểu. Ghi `app, pg_temp`.

> [!question]- Câu 3. Policy `USING (owner = current_user)`, không có `WITH CHECK`. `UPDATE` đổi `owner` sang người khác được không?
> Không: `USING` được dùng làm `WITH CHECK`.

> [!question]- Câu 4. Sau khi bật RLS, truy vấn `LIKE` theo tên chậm hẳn. Vì sao?
> `textlike` không leakproof nên không đi trước policy được.

> [!question]- Câu 5. Request chạy ngoài transaction dùng `SET LOCAL app.tenant`. Chuyện gì xảy ra?
> `SET LOCAL` ngoài transaction chỉ cảnh báo và không có hiệu lực. [S18] Policy thấy NULL hoặc rỗng.

> [!question]- Câu 6. Log chỉ thấy `DO $$…$$` nhưng dữ liệu bị xoá. Vì sao không thấy `DELETE`?
> `log_statement` ghi câu client gửi. Cần pgaudit, hoặc trigger audit ghi lại từng hàng bị thêm, sửa, xoá [V5].

---

## 10. Checklist thực hành

- [ ] `pg_hba.conf`: không `trust` qua mạng, `hostssl` + `scram-sha-256`; client `verify-full`.
- [ ] Role tách ba loại: chủ schema (migration), ứng dụng (DML tối thiểu), người vận hành (cá nhân).
- [ ] `REVOKE CREATE ON SCHEMA public FROM PUBLIC` ở database nâng cấp.
- [ ] Default privilege đặt theo role chạy migration.
- [ ] Mọi `SECURITY DEFINER` có `search_path … , pg_temp` và `REVOKE` khỏi `PUBLIC`.
- [ ] RLS: `FORCE`, view `security_invoker`, `SET LOCAL` + `nullif`, index bắt đầu bằng cột tenant.
- [ ] Test tự động chạy bằng role ứng dụng, khẳng định không thấy chéo tenant.
- [ ] Log không lộ mật khẩu; audit có chủ đích; superuser hạn chế.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| INHERIT, SET, thuộc tính không kế thừa | S1 |
| Quyền mặc định của PUBLIC, `REVOKE` cùng transaction | S2 |
| Phạm vi default privilege | S3 |
| Schema `public`, ba mẫu dùng, tấn công search_path | S4 |
| Toàn bộ quy tắc RLS, kênh ràng buộc, tranh chấp subquery, `row_security` | S5 |
| `LEAKPROOF`, viết `SECURITY DEFINER` an toàn | S6 |
| pg_hba: khớp đầu tiên, loại dòng, reload, phương thức | S7 |
| Leaky view, `security_barrier`, kênh suy luận | S8 |
| SCRAM, MD5, `password_encryption`, chuyển đổi | S9 |
| sslmode | S10 |
| `log_statement`, `log_connections` | S11 |
| Role dựng sẵn | S12 |
| Thay đổi theo phiên bản | S4, S13, S14, S15 |
| `search_path`, vị trí `pg_temp` | S16 |
| `security_invoker` | S17 |
| `SET` và `SET LOCAL` | S18 |
| pgaudit | S19 |
| Kết quả lab, chuỗi rỗng sau `SET LOCAL`, `proleakproof`, `DETAIL` bị ẩn | Lab trên 16.16 |
| `\ddp`, `pg_default_acl` | V1 |
| Truy vấn rà `prosecdef` | V2 và lab trên 16.16 |
| `set_config` | V3 |
| Kết nối gắn với transaction trong Spring | V4 |
| Trigger audit | V5 |

### Danh mục nguồn

- **S1** https://www.postgresql.org/docs/current/role-membership.html
- **S2** https://www.postgresql.org/docs/current/ddl-priv.html
- **S3** https://www.postgresql.org/docs/current/sql-alterdefaultprivileges.html
- **S4** https://www.postgresql.org/docs/current/ddl-schemas.html
- **S5** https://www.postgresql.org/docs/current/ddl-rowsecurity.html
- **S6** https://www.postgresql.org/docs/current/sql-createfunction.html
- **S7** https://www.postgresql.org/docs/current/auth-pg-hba-conf.html
- **S8** https://www.postgresql.org/docs/current/rules-privileges.html
- **S9** https://www.postgresql.org/docs/current/auth-password.html
- **S10** https://www.postgresql.org/docs/current/libpq-ssl.html
- **S11** https://www.postgresql.org/docs/current/runtime-config-logging.html
- **S12** https://www.postgresql.org/docs/current/predefined-roles.html
- **S13** https://www.postgresql.org/docs/release/16.0/
- **S14** https://www.postgresql.org/docs/release/18.0/
- **S15** https://www.postgresql.org/docs/release/19.0/
- **S16** https://www.postgresql.org/docs/current/runtime-config-client.html
- **S17** https://www.postgresql.org/docs/current/sql-createview.html
- **S18** https://www.postgresql.org/docs/current/sql-set.html
- **S20** PostgreSQL 18 release notes: https://www.postgresql.org/docs/18/release-18.html
- **S19** pgAudit README: https://raw.githubusercontent.com/pgaudit/pgaudit/master/README.md
- **V1** `psql-ref.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/psql-ref.sgml
- **V2** `catalogs.sgml` (19.0), `pg_proc`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/catalogs.sgml
- **V3** `func-admin.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/func/func-admin.sgml
- **V4** Spring Framework 7.0.0, `DataSourceTransactionManager`: https://raw.githubusercontent.com/spring-projects/spring-framework/v7.0.0/spring-jdbc/src/main/java/org/springframework/jdbc/datasource/DataSourceTransactionManager.java
- **V5** `plpgsql.sgml` (19.0), *A PL/pgSQL Trigger Function for Auditing*: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/plpgsql.sgml

> Lưu ý trung thực: (1) Các trang "current" là tài liệu bản 19, lab chạy 16.16. (2) Không đăng nhập bằng mật khẩu trong lab, nên phần SCRAM/MD5 hoàn toàn theo tài liệu. (3) Release notes 19 tôi đọc không thấy mục nào về RLS. (4) Bài không phải quy trình hardening đầy đủ: không bàn mã hoá dữ liệu lúc nghỉ, quản lý khoá, hay bảo mật hệ điều hành.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|REL-PG-24 PostgreSQL: TOAST và giá trị lớn]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
