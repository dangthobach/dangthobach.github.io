---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, security, authentication, privileges, roles, tls, encryption, audit]
aliases: [MySQL security, caching_sha2_password, MySQL roles, partial revokes, InnoDB encryption]
---

# REL-MY-12 — Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit

> **Bài này dành cho ai?** Bạn quen `pg_hba.conf` và role của PostgreSQL, và cần biết MySQL quyết định "bạn là ai, được làm gì" theo thuật toán khác ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao đúng mật khẩu mà vẫn `Access denied`?
> 2. Vì sao một client đăng nhập được hôm qua, sáng nay lại lỗi 2061?
> 3. Cấp role rồi mà vẫn không đọc được bảng là do đâu?
> 4. `REVOKE` có hiệu lực ngay với session đang mở không?
> 5. Bật `ENCRYPTION='Y'` thì dữ liệu còn nằm bản rõ ở đâu?
> 6. `SQL SECURITY DEFINER` mở ra đường leo thang quyền nào?

> [!summary] TL;DR
> 1. Account là cặp `user@host`. Server sắp xếp danh sách và lấy **dòng khớp đầu tiên**, không lấy dòng "hợp nhất".
> 2. `caching_sha2_password` cần TLS hoặc RSA cho lần đầu; các lần sau đi đường tắt qua cache trong RAM.
> 3. Role được cấp **chưa** có tác dụng cho tới khi được kích hoạt.
> 4. Thời điểm quyền mới có hiệu lực khác nhau theo mức global, database, table.
> 5. Mã hoá tablespace không bao gồm redo, undo, binlog trừ khi bật riêng.
> 6. Client mặc định `PREFERRED`: có mã hoá nhưng không kiểm danh tính server.

---

## 0. Ẩn dụ: quầy lễ tân và chùm chìa khoá

Lễ tân giữ một danh sách khách đã sắp theo thứ tự ưu tiên và dừng ở dòng khớp đầu tiên. Nếu dòng đó là "khách vãng lai", bạn bị đối xử như khách vãng lai dù phía dưới có tên bạn. Vào trong rồi, mỗi cánh cửa hỏi bạn có chìa không. Role là chùm chìa để trong tủ: được phát chưa phải là đang cầm.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Bài theo tài liệu 8.4 LTS; dòng mới hơn gồm 9.7 LTS và 26.10. [S1] Lab: **MySQL 8.0.46** (gói Ubuntu 24.04), instance riêng trên cổng 33712. Khác biệt đáng nhớ: `mysql_native_password` bị deprecated từ 8.0.34, **tắt mặc định ở 8.4** và bị **bỏ ở 9.0**. [S2]

---

## 2. Chọn account: thuật toán quyết định tất cả

![[Database-Mastery/assets/dbm-rel-my-12-chon-account.svg]]

Kiểm soát truy cập có hai giai đoạn: chọn account (và xác thực), rồi kiểm quyền từng câu lệnh. Ở giai đoạn đầu, server nạp `mysql.user` vào RAM, sắp xếp, và dùng dòng **đầu tiên** khớp cả host lẫn user. [S3]

- Khoá sắp xếp thứ nhất là **host**: literal (IP, hostname, CIDR) cụ thể hơn wildcard; `%` gần như thấp nhất, chuỗi rỗng đứng sau cả `%`.
- Khoá thứ hai là **user**: trong cùng host, account có tên đứng trước account ẩn danh (`''`).
- Hai dòng cụ thể ngang nhau có thứ tự không xác định. [S3]

Hệ quả: `''@'localhost'` thắng `'u1'@'%'` cho mọi kết nối từ localhost, vì host được so trước.

`USER()` là tên client gửi lên; `CURRENT_USER()` là account thật sự được chọn. Hai giá trị khác nhau là dấu hiệu chẩn đoán số một. [S3]

So với PostgreSQL: `pg_hba.conf` cũng "dòng đầu tiên thắng", nhưng thứ tự do bạn viết; MySQL **tự sắp xếp** ◇. Và ở PostgreSQL role là một danh tính toàn cluster, còn ở MySQL `'app'@'10.%'` và `'app'@'%'` là hai account độc lập, hai mật khẩu, hai bộ quyền.

---

## 3. Xác thực: `caching_sha2_password`

Đây là plugin mặc định ở 8.4. [S4] Nó có hai đường đi:

| Đường | Khi nào | Điều kiện kênh truyền |
|---|---|---|
| Đầy đủ | cache chưa có entry cho account | mật khẩu phải đi qua kênh an toàn (TLS, Unix socket, shared memory) hoặc được mã bằng cặp khoá RSA |
| Cache | đã xác thực thành công trước đó | challenge-response, không gửi bản rõ, không cần TLS |

Cache nằm trong RAM và mất khi server tắt. Nó bị xoá cho một account khi đổi mật khẩu, đổi plugin, rename, drop; và bị xoá **toàn bộ** khi `FLUSH PRIVILEGES`. [S4]

**Đo** (đã chạy), account `u1@'%'`, kết nối TCP:

| Bước | Kết quả |
|---|---|
| Sau `FLUSH PRIVILEGES`, `--ssl-mode=DISABLED` | `ERROR 2061 ... requires secure connection` |
| Đăng nhập một lần với mặc định (TLS) | thành công |
| Lại `--ssl-mode=DISABLED` | thành công, đi từ cache |

Đây là nguồn của sự cố "tự dưng lỗi sau khi restart database": một client không TLS sống nhờ cache do client khác (hoặc lần trước) nạp. Restart làm rỗng cache, client đó chết trước. Cách đúng là bật TLS. Phương án phụ là phân phối public key cho client; để client tự xin key từ server tiện hơn nhưng kém an toàn hơn dùng file cục bộ. [S4]

Trên lab, `caching_sha2_password_digest_rounds` là 5000 và cặp khoá RSA được tự sinh (`auto_generate_rsa_keys=ON`).

---

## 4. Quyền

### 4.1 Các tầng

Quyền tĩnh có các mức global (`*.*`), database, table, column, routine. **Quyền động** (ví dụ `BINLOG_ENCRYPTION_ADMIN`, `SET_ANY_DEFINER`) chỉ cấp global và chia nhỏ quyền `SUPER` cũ. Quyền là phép **cộng**: không có lệnh "cấm".

### 4.2 Khi nào thay đổi có hiệu lực

`GRANT`/`REVOKE` làm server nạp lại ngay, nhưng session đang mở thấy thay đổi theo mức [S5]:

| Mức | Session đang mở thấy khi nào |
|---|---|
| Table, column | câu lệnh kế tiếp |
| Database | lần `USE db` kế tiếp |
| Global tĩnh, mật khẩu | chỉ session **mới** |
| Global động | ngay |

**Đo** (đã chạy): session của `u1` đang đứng trong `app_1`, admin thu hồi cả quyền database trên `app_1` lẫn quyền table trên `appx1.t`.

| Câu lệnh tiếp theo trong session đó | Kết quả |
|---|---|
| `SELECT` từ `app_1.t` (quyền database vừa bị thu) | **vẫn chạy** |
| `SELECT` từ `appx1.t` (quyền table) | lỗi 1142 |
| `USE app_1` | lỗi 1044 |
| `SELECT` từ `app_1.t` sau `USE` thất bại | **vẫn chạy** |

Dòng cuối đáng sợ: `USE` thất bại không đổi database hiện tại, nên quyền cũ còn đó. Thu hồi khẩn cấp phải kèm `KILL` các session của account.

### 4.3 Wildcard trong tên database

Ở `GRANT ... ON db.*`, `_` và `%` trong tên database là **wildcard** (đã deprecated). [S6]

**Đo** (đã chạy): `GRANT SELECT ON `app_1`.*` cho `u1` đọc được cả `appx1.t`. Muốn đúng một database phải viết `app\_1`. Khi nhiều mẫu cùng khớp, MySQL chỉ dùng mẫu khớp **đầu tiên**, không cộng dồn. [S6]

### 4.4 Partial revoke

Muốn "đọc mọi thứ trừ schema `mysql`" thì bật `partial_revokes`:

```sql
SET GLOBAL partial_revokes = ON;
GRANT SELECT ON *.* TO u1;
REVOKE SELECT ON mysql.* FROM u1;
```

Đã chạy: `SHOW GRANTS` hiện dòng `REVOKE SELECT ON `mysql`.* ...` và `SELECT` trên `mysql.user` bị lỗi 1142. Lưu ý tác dụng phụ: khi biến này bật, `_` và `%` trong tên database được hiểu theo nghĩa đen [S6], nên grant wildcard cũ đổi nghĩa.

---

## 5. Role

Role thực chất là một account bị khoá, không mật khẩu; user và role có thể cấp cho nhau. [S7] Điểm khác trực giác: **cấp role không kích hoạt role**. [S7]

Role được bật lúc đăng nhập bằng một trong hai cách: `SET DEFAULT ROLE`, hoặc `activate_all_roles_on_login=ON` (mặc định `OFF`). Trong session dùng `SET ROLE`. `mandatory_roles` cấp role cho mọi account nhưng vẫn phải kích hoạt. [S7]

**Đo** (đã chạy):

```sql
SELECT CURRENT_ROLE();           -- NONE
SELECT * FROM appx1.t;           -- ERROR 1142
SET ROLE r_read;                 -- đọc được
SET DEFAULT ROLE r_read TO u1;   -- login sau: CURRENT_ROLE() = `r_read`@`%`
```

Với connection pool: role do `SET ROLE` sống theo connection vật lý, nên connection trả về pool mang theo role sang request sau ◇. Ưu tiên default role cố định cho account của service.

---

## 6. TLS: mã hoá chưa phải là xác thực server

| `--ssl-mode` | Mã hoá | Kiểm chứng chỉ | Kiểm hostname |
|---|---|---|---|
| `DISABLED` | không | không | không |
| `PREFERRED` (mặc định) | nếu được | không | không |
| `REQUIRED` | bắt buộc | không | không |
| `VERIFY_CA` | bắt buộc | có | không |
| `VERIFY_IDENTITY` | bắt buộc | có | có |

[S8] Kẻ đứng giữa có thể làm `PREFERRED` rơi về không mã hoá. Phía server có hai công cụ: `require_secure_transport=ON` từ chối kết nối TCP không TLS (socket file vẫn được), và ràng buộc theo account `REQUIRE SSL` / `X509` / `ISSUER` / `SUBJECT`. [S8]

Chứng chỉ server tự sinh khi khởi động là self-signed và **không** dùng được với `VERIFY_IDENTITY`. [S8] Trên lab, `require_secure_transport` mặc định `OFF`, TLS 1.2 và 1.3 bật. Với JDBC, kiểm thuộc tính `sslMode` của Connector/J thay vì tin mặc định ◇.

---

## 7. Mã hoá dữ liệu lưu trữ

![[Database-Mastery/assets/dbm-rel-my-12-ma-hoa.svg]]

### 7.1 Khoá hai tầng

Mỗi tablespace mã hoá có **tablespace key** riêng, được mã bằng **master key** và cất trong header của tablespace. Master key do keyring component/plugin quản. `ALTER INSTANCE ROTATE INNODB MASTER KEY` chỉ mã lại các tablespace key; dữ liệu không bị mã lại. Muốn đổi tablespace key phải tắt rồi bật mã hoá, tức rebuild bảng. [S9]

Phạm vi: file-per-table, general tablespace và tablespace `mysql` (mặc định chưa mã). System tablespace của InnoDB không hỗ trợ. Page doublewrite của tablespace mã hoá được mã tự động. Redo và undo có công tắc riêng, mặc định tắt. Thuật toán là AES. [S9]

`component_keyring_file` cất khoá trong file trên chính máy chủ; tài liệu nói rõ nó không nhằm đáp ứng tuân thủ kiểu PCI/FIPS, vốn đòi KMS hoặc HSM. [S9] Keyring kết nối KMS thuộc bản Enterprise. [S9]

### 7.2 Binlog

`binlog_encryption` mặc định `OFF`; bật lên thì binlog và relay log được mã, file index thì không, file cũ không được mã hồi tố. `mysqlbinlog` không đọc trực tiếp file đã mã; đọc qua server (`--read-from-remote-server`) thì bản sao nhận được là **bản rõ**. [S10]

---

## 8. Audit

MySQL Enterprise Audit (plugin `audit_log`) là tính năng **thương mại**; nó ghi kết nối, ngắt kết nối và hoạt động truy cập, mặc định XML không nén không mã. [S11] Bản Community không có plugin này. Phương án thay thế đều có giới hạn ◇: general log ghi mọi câu lệnh (tốn I/O, chứa dữ liệu nhạy cảm, người có quyền admin tắt được); Performance Schema không phải nhật ký bền; binlog chỉ ghi thay đổi, không ghi đọc. Plugin audit của bên thứ ba cần được đánh giá nguồn gốc và tương thích phiên bản.

---

## 9. Những vấn đề hóc búa

### 9.1 Đúng mật khẩu vẫn `Access denied`

**Hiện tượng.** `u1@'%'` tồn tại, mật khẩu đúng, từ localhost bị lỗi 1045; từ máy khác thì được.

**Nguyên nhân.** Account ẩn danh `''@'localhost'` đứng trước trong thứ tự sắp xếp (mục 2). Mật khẩu bị so với account ẩn danh.

**Đo** (đã chạy): không gửi mật khẩu thì vào được và `CURRENT_USER()` trả `@localhost`; gửi mật khẩu đúng của `u1` thì 1045, cả qua socket lẫn qua TCP `127.0.0.1` (server phân giải địa chỉ này thành `localhost`).

**Cách hệ thống xử lý và giới hạn.** Không có "thử dòng tiếp theo" khi xác thực thất bại.

**Phát hiện.** `SELECT user, host FROM mysql.user WHERE user = '';`

**Xử lý.** `DROP USER ''@'localhost'`; đặt host của account ứng dụng theo một quy ước duy nhất.

> [!question]- Hiểu lầm: "MySQL chọn account có tên khớp chính xác nhất"
> Host được so trước tên. Một dòng ẩn danh với host cụ thể thắng dòng có tên với host `%`.

> [!question]- Tự kiểm: có `app@'10.0.%'` và `app@'%'` với hai mật khẩu. Từ 10.0.0.5, mật khẩu nào dùng được?
> Chỉ mật khẩu của `app@'10.0.%'`.

### 9.2 Client cũ chết sau restart hoặc `FLUSH PRIVILEGES`

**Hiện tượng.** Lỗi 2061 đồng loạt, không ai đổi cấu hình client.

**Nguyên nhân.** Cache xác thực rỗng, lần đầu cần kênh an toàn (mục 3).

**Cách hệ thống xử lý và giới hạn.** Server không tự hạ cấp xuống bản rõ. Đổi về `mysql_native_password` là đường cụt vì nó bị bỏ ở 9.0.

**Phát hiện.** Lỗi 2061 ở client; rà account nào kết nối không TLS bằng `performance_schema.status_by_thread` với biến `Ssl_cipher` rỗng ◇.

**Xử lý.** Bật TLS ở client rồi khoá bằng `REQUIRE SSL`. Không chạy `FLUSH PRIVILEGES` theo thói quen: các lệnh `GRANT` không cần nó. [S5]

> [!question]- Tự kiểm: vì sao môi trường test không bắt được lỗi này?
> Test thường kết nối nhiều lần trên server chạy lâu nên cache luôn ấm, hoặc dùng socket.

### 9.3 Thu hồi quyền mà session vẫn đọc được

**Hiện tượng.** Đã `REVOKE` nhưng công việc batch vẫn đọc dữ liệu hàng giờ.

**Nguyên nhân.** Quyền database được ghim theo database hiện hành, quyền global tĩnh ghim theo session (mục 4.2).

**Giới hạn.** MySQL không tự ngắt session.

**Phát hiện.** `SELECT id, user, host, db, time FROM information_schema.processlist WHERE user='u1';`

**Xử lý.** Quy trình thu hồi gồm ba bước: `ALTER USER ... ACCOUNT LOCK` (chặn đăng nhập mới), `REVOKE`, `KILL` từng session. Với pool, nhớ rằng connection có thể sống nhiều giờ.

> [!question]- Tự kiểm: chỉ cấp quyền ở mức table thì sao?
> `REVOKE` có hiệu lực ở câu lệnh kế tiếp, đổi lại phải quản rất nhiều grant.

### 9.4 Mã hoá bảng nhưng dữ liệu vẫn đọc được trên đĩa

**Hiện tượng.** Kiểm toán tìm thấy số thẻ bằng cách quét file, dù bảng đã `ENCRYPTION='Y'`.

**Nguyên nhân.** Page trong buffer pool là bản rõ; redo, undo, binlog được ghi từ bản rõ trừ khi bật mã hoá riêng.

**Đo** (đã chạy, plugin `keyring_file` của 8.0.46): chèn chuỗi đánh dấu, bật mã hoá bảng, `UPDATE` sang chuỗi thứ hai, rồi quét file. File `.ibd` không còn chuỗi nào. Redo log còn **cả hai** chuỗi; undo và doublewrite còn chuỗi cũ; binlog còn cả hai.

**Giới hạn.** Kể cả bật đủ công tắc, ai đọc được bộ nhớ process hoặc đăng nhập với quyền `SELECT` vẫn thấy bản rõ. Mã hoá at-rest chỉ chống mất đĩa, mất file backup vật lý. Dump logic là bản rõ.

**Phát hiện.** Quét chuỗi đánh dấu như trên, trên bản sao thử.

**Xử lý.** Bật `innodb_redo_log_encrypt`, `innodb_undo_log_encrypt`, `binlog_encryption`; đặt `default_table_encryption=ON`; mã hoá riêng file backup; cột cực nhạy thì mã hoá ở ứng dụng.

> [!question]- Hiểu lầm: "`SELECT` trên bảng mã hoá trả ciphertext cho người lạ"
> Mã hoá tablespace trong suốt với mọi account có quyền đọc.

> [!question]- Tự kiểm: xoay master key sau khi lộ tablespace key có đủ không?
> Không. Rotation chỉ bọc lại cùng tablespace key; phải rebuild bảng.

### 9.5 Mất keyring là mất dữ liệu

**Hiện tượng.** Khôi phục backup vật lý sang máy mới, mọi bảng mã hoá không đọc được.

**Nguyên nhân.** Master key nằm ngoài datadir và không có trong backup.

**Đo** (đã chạy): khởi động khi file keyring bị chuyển đi. Server 8.0.46 **vẫn khởi động**, error log ghi không giải mã được thông tin mã hoá, `SELECT` trả lỗi 3185. Trả file lại và restart thì đọc bình thường. Tài liệu 8.4 mô tả nghiêm trọng hơn (server không khởi động hoặc recovery thất bại khi keyring không nạp được) [S9], nên đừng suy từ kết quả này cho mọi tình huống; lab đóng sạch trước khi restart.

**Xử lý.** Backup keyring sau khi tạo tablespace mã hoá đầu tiên và quanh mỗi lần xoay khoá [S9], cất **tách** khỏi backup dữ liệu, và diễn tập khôi phục (REL-MY-09).

> [!question]- Tự kiểm: cất keyring chung chỗ với backup thì mất gì?
> Kẻ lấy được backup có luôn chìa; mã hoá gần như vô nghĩa.

### 9.6 Definer: leo thang quyền và object mồ côi

**Hiện tượng.** Account chỉ có `EXECUTE` mà đọc được bảng bí mật; hoặc một view đột nhiên lỗi sau khi xoá account người nghỉ việc.

**Nguyên nhân.** `SQL SECURITY DEFINER` là mặc định: thân routine/view chạy bằng quyền definer. Trigger và event **luôn** chạy theo definer. [S12]

**Đo** (đã chạy): `u1` `CALL app_1.p_def()` trả dữ liệu của `secret`, trong khi `SELECT` trực tiếp bị 1142. Xoá account definer của một view: 8.0.46 cho xoá, sau đó view lỗi 1449. Tài liệu 8.4 nói `DROP USER` sẽ **thất bại** trong trường hợp này trừ khi có quyền `ALLOW_NONEXISTENT_DEFINER`. [S12]

**Giới hạn.** Tạo lại account trùng tên sẽ "nhận nuôi" object mồ côi. [S12]

**Phát hiện.** Truy vấn cột `DEFINER` trong `information_schema.ROUTINES`, `VIEWS`, `TRIGGERS`, `EVENTS`.

**Xử lý.** Definer là account chuyên dụng, quyền tối thiểu, không dùng để đăng nhập (`ACCOUNT LOCK`); dùng `SQL SECURITY INVOKER` khi được; hạn chế `SET_ANY_DEFINER`. [S12]

> [!question]- Tự kiểm: role cấp cho definer có hiệu lực trong routine không?
> Chỉ default role của definer, trừ khi `activate_all_roles_on_login` bật. [S12]

---

## 10. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24, instance riêng. Không chạy trên 8.4. TLS `VERIFY_*`, `REQUIRE X509`, mã hoá redo/undo/binlog và audit **chưa** chạy.

```sql
CREATE DATABASE app_1; CREATE DATABASE appx1;
CREATE TABLE app_1.t(a INT); CREATE TABLE appx1.t(a INT);
CREATE USER u1@'%' IDENTIFIED BY 'Lab-pw-1';
CREATE USER ''@'localhost';                       -- thử 9.1 rồi DROP
GRANT SELECT ON `app_1`.* TO u1@'%';              -- đọc được cả appx1
CREATE ROLE r_read; GRANT SELECT ON appx1.* TO r_read; GRANT r_read TO u1@'%';
```

Mã hoá: khởi động `mysqld` với `--early-plugin-load=keyring_file.so --keyring_file_data=<thư mục thử>/k` (chỉ 8.0; 8.4 dùng component), tạo bảng, `ALTER TABLE ... ENCRYPTION='Y'`, rồi tìm chuỗi đánh dấu trong datadir.

---

## 11. Checklist

- [ ] Không có account ẩn danh; không account ứng dụng nào dùng `%` khi biết được dải mạng.
- [ ] Mọi client bật TLS, tối thiểu `VERIFY_CA`; account có `REQUIRE SSL`.
- [ ] Không còn account dùng `mysql_native_password` trước khi nâng lên 8.4/9.x.
- [ ] Tên database trong grant đã escape `_`.
- [ ] Role của service là default role.
- [ ] Runbook thu hồi có bước `KILL`.
- [ ] Mã hoá: tablespace, redo, undo, binlog, backup; keyring được backup riêng.
- [ ] Đã rà `DEFINER` của routine, view, trigger, event.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| `mysql_native_password` | S2 |
| Thứ tự khớp account, ẩn danh, `CURRENT_USER()` | S3 |
| Cache, RSA, lỗi 2061, plugin mặc định | S4 |
| Thời điểm quyền có hiệu lực | S5 |
| Wildcard và partial revoke | S6 |
| Role | S7 |
| TLS | S8 |
| Mã hoá InnoDB, keyring | S9 |
| Binlog encryption | S10 |
| Audit | S11 |
| Definer, object mồ côi | S12 |

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://dev.mysql.com/doc/refman/8.4/en/native-pluggable-authentication.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/connection-access.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/caching-sha2-pluggable-authentication.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/privilege-changes.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/grant.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/roles.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/innodb-data-encryption.html
- **S10** https://dev.mysql.com/doc/refman/8.4/en/replication-binlog-encryption.html
- **S11** https://dev.mysql.com/doc/refman/8.4/en/audit-log.html
- **S12** https://dev.mysql.com/doc/refman/8.4/en/stored-objects-security.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46. (2) ◇ chưa đối chiếu: hành vi `pg_hba.conf`; role theo connection pool; `sslMode` của Connector/J; cách tìm session không TLS; so sánh các phương án audit cho bản Community. (3) Trang S6 dài, chỉ đọc phần đầu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat|REL-PG-25 PostgreSQL: bảo mật từ kết nối tới từng hàng]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
