---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, mysql, upgrade, compatibility, lts, replication, operations]
aliases: [MySQL upgrade, nâng cấp MySQL 8.4, MySQL downgrade, upgrade checker]
---

# REL-MY-17 — Nâng cấp phiên bản và tương thích

> **Bài này dành cho ai?** Bạn phải đưa một hệ đang chạy từ 8.0 lên 8.4 (hoặc xa hơn) và cần biết cái gì hỏng, cái gì không quay lại được.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Đường nâng cấp nào được hỗ trợ?
> 2. Lần khởi động đầu bằng bản mới làm gì với dữ liệu?
> 3. Nâng xong muốn lùi thì làm cách nào?
> 4. Những gì của 8.0 không còn chạy trên 8.4?
> 5. Replication giữa hai bản khác nhau có giới hạn gì?
> 6. Vì sao công cụ kiểm tra cũ có thể báo "ổn" sai?

> [!summary] TL;DR
> 1. Đi theo chặng: 5.7 → 8.0 → 8.4 → 9.x.
> 2. Bản mới nâng data dictionary và bảng hệ thống lúc khởi động.
> 3. Lùi không phải là cài lại binary cũ.
> 4. Chạy upgrade checker **của phiên bản đích**.
> 5. Replica mới hơn source thì được; ngược lại nói chung không.
> 6. Đọc cả danh sách default đổi, không chỉ tính năng bị bỏ.

---

## 0. Ẩn dụ: đổi nền nhà khi đang ở

Sửa sơn thì sơn lại được. Đổi móng (data dictionary) là việc một chiều: muốn về như cũ phải có bản sao căn nhà cũ. Kế hoạch nâng cấp tốt viết đường lui trước đường tới.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Dòng hiện hành gồm 8.4 LTS, 9.7 LTS và Innovation 26.10. [S1] Lab: chỉ có **MySQL 8.0.46** (gói Ubuntu); **không** thực hiện nâng cấp thật lên 8.4. Lab dừng ở bước kiểm tra trước nâng cấp.

---

## 2. Mô hình phát hành và đường đi

LTS dành cho hệ cần ổn định; Innovation ra tính năng mới giữa hai LTS. Đường được hỗ trợ [S2]:

![[Database-Mastery/assets/dbm-rel-my-17-duong-nang-cap.svg]]

| Từ → tới | Cách |
|---|---|
| trong cùng series LTS | in-place, dump/load, replication, clone |
| 8.0 → 8.4 LTS | in-place, dump/load, replication |
| 8.4 → 9.x Innovation | in-place, dump/load, replication |
| Innovation cũ → Innovation sau LTS kế tiếp | phải dừng ở LTS trước |
| 5.7 → 8.4 | không; qua 8.0 |

Tên bản kiểu 26.10 là cách đánh số theo lịch ◇; đường lên 9.7 và sau đó phải kiểm trên manual của chính bản đích.

---

## 3. Lần khởi động đầu làm gì

Nâng cấp in-place gồm hai bước, server tự chạy khi khởi động [S3]:

1. **Data dictionary**: tạo bảng dictionary mới, chép metadata, thay thế nguyên tử; nâng cả Performance Schema và `INFORMATION_SCHEMA`.
2. **Server**: bảng hệ thống trong `mysql`, schema `sys`, và kiểm bảng người dùng bằng `CHECK TABLE ... FOR UPGRADE`.

`--upgrade` điều khiển: `AUTO` (mặc định), `NONE` (không nâng; nếu cần nâng dictionary thì thoát lỗi), `MINIMAL` (chỉ bước 1, Group Replication không khởi động được), `FORCE` (ép làm lại bước 2). [S3]

Nếu nâng cấp **thất bại**, server hoàn lại thay đổi trong datadir; sửa lỗi rồi thử lại. [S4] Đó là khác với việc nâng **thành công** rồi muốn lùi.

---

## 4. Lùi phiên bản

| Đường lùi | Cách được hỗ trợ [S5] |
|---|---|
| trong series LTS (8.4.y → 8.4.x) | in-place, dump/load, clone, replication |
| 8.4 LTS → 8.0 | dump/load hoặc replication, **chỉ để rollback** khi chưa dùng tính năng mới |
| Innovation → bản trước | dump/load hoặc replication, chỉ để rollback |
| về 5.7 hay cũ hơn | không |

Nghĩa là không có lùi in-place từ 8.4 về 8.0.

---

## 5. Cái gì đổi từ 8.0 sang 8.4

| Nhóm | Thay đổi | Nguồn |
|---|---|---|
| Xác thực | `mysql_native_password` tắt mặc định | S6 |
| Replication | `CHANGE MASTER TO`, `SHOW SLAVE STATUS`, `START SLAVE`, `SHOW MASTER STATUS`, `RESET MASTER` bị bỏ; dùng `SOURCE`/`REPLICA` | S6 |
| Cấu hình | bỏ `default_authentication_plugin`, `expire_logs_days`, `have_ssl`, `--skip-host-cache`, `binlog_transaction_dependency_tracking` | S6 |
| Plugin | bỏ `keyring_file` (dùng component), `authentication_fido` | S6 |
| Ràng buộc | `restrict_fk_on_non_standard_key=ON`: foreign key trỏ vào key không unique bị từ chối | S6 |
| Default InnoDB | AHI tắt, change buffer tắt, `O_DIRECT`, `io_capacity` 10000 | S6 |
| Từ khoá | `QUALIFY`, `TABLESAMPLE` thành từ dành riêng | S7 |

Ảnh hưởng của default tới hiệu năng xem REL-MY-16.

---

## 6. Replication khi hai đầu khác bản

- Source cũ → replica mới: hỗ trợ, với cặp phiên bản có đường nâng cấp. [S8]
- Source mới → replica cũ: nói chung **không** hỗ trợ (định dạng binlog, tính năng mới). [S8]
- Topology nhiều nguồn hoặc vòng: cùng lúc không quá hai phiên bản. [S8]
- Binlog ghi `original_server_version` và `immediate_server_version` cho mỗi giao dịch. [S8]

![[Database-Mastery/assets/dbm-rel-my-17-rolling.svg]]

Hai trang tài liệu nhìn từ hai phía: trang replication nói mới → cũ nói chung không hỗ trợ [S8], trang downgrade cho phép dùng replication để rollback LTS [S5]. Đọc gộp lại: đường lui qua replication là ngoại lệ hẹp, phải diễn tập.

---

## 7. Những vấn đề hóc búa

### 7.1 Công cụ kiểm tra báo ổn nhưng nâng cấp vẫn vỡ

**Hiện tượng.** `mysqlcheck --check-upgrade` báo mọi bảng `OK`, lên 8.4 thì câu lệnh lỗi cú pháp.

**Nguyên nhân.** Công cụ cũ không biết luật của bản mới, và không đọc mã ứng dụng.

**Đo** (đã chạy 8.0.46): tạo bảng tên `qualify`; `mysqlcheck --check-upgrade` báo `OK` cho cả năm bảng, dù `QUALIFY` là từ dành riêng ở 8.4. MySQL Shell 8.0.36 trên máy **từ chối** kiểm server 8.0.46 vì server mới hơn Shell.

**Cách hệ thống xử lý và giới hạn.** Tài liệu khuyên dùng upgrade checker của MySQL Shell theo bản đích, và nó chỉ ra cả những mục phải kiểm tay. [S4]

**Phát hiện.** Cài Shell ít nhất bằng bản đích rồi chạy `util.check_for_server_upgrade()`; chạy toàn bộ test ứng dụng trên 8.4; lọc digest trong `performance_schema` để liệt kê câu lệnh thật đang chạy.

**Xử lý.** Đổi tên hoặc bọc backtick các định danh trùng từ khoá trước khi nâng.

> [!question]- Tự kiểm: vì sao checker schema không đủ?
> Câu SQL nằm trong ứng dụng, job và dashboard, không nằm trong database.

### 7.2 Client không đăng nhập được sau nâng cấp

**Hiện tượng.** Vài service cũ lỗi xác thực ngay sau khi lên 8.4.

**Nguyên nhân.** Account còn `mysql_native_password`, plugin đã tắt; hoặc driver cũ không hỗ trợ `caching_sha2_password` ◇.

**Đo** (đã chạy trên 8.0.46):

```sql
SELECT user, host, plugin FROM mysql.user
WHERE plugin IN ('mysql_native_password','sha256_password');
```

trả ra account `legacy` mà lab tạo.

**Giới hạn.** Bật lại bằng `--mysql-native-password=ON` chỉ mua thời gian: 9.0 đã bỏ hẳn. [S9]

**Xử lý.** Nâng driver, bật TLS, đổi từng account bằng `ALTER USER ... IDENTIFIED WITH caching_sha2_password BY ...`; dùng dual password để đổi không gián đoạn ◇. Chi tiết cơ chế ở REL-MY-12.

> [!question]- Tự kiểm: đổi plugin mà không biết mật khẩu cũ được không?
> Server không suy ra được hash mới từ hash cũ; phải đặt mật khẩu.

### 7.3 Foreign key kiểu cũ làm hỏng việc dựng lại schema

**Hiện tượng.** Nâng cấp xong chạy bình thường, nhưng dựng môi trường mới từ dump thì `CREATE TABLE` lỗi.

**Nguyên nhân.** 8.0 cho foreign key tham chiếu index không unique; 8.4 mặc định từ chối. [S6]

**Đo** (đã chạy): trên 8.0.46, `child.code` tham chiếu `parent.code` (chỉ `KEY`) tạo thành công; truy vấn sau liệt kê đúng ràng buộc đó:

```sql
SELECT c.table_name, c.constraint_name, s.index_name
FROM information_schema.key_column_usage c
JOIN information_schema.statistics s
  ON s.table_schema=c.referenced_table_schema AND s.table_name=c.referenced_table_name
 AND s.column_name=c.referenced_column_name AND s.seq_in_index=c.position_in_unique_constraint
WHERE c.referenced_table_name IS NOT NULL AND s.non_unique=1;
```

(Truy vấn này có thể báo thừa nếu cột còn có index unique khác.)

**Xử lý.** Thêm unique key cho cột cha (dò trùng trước) hoặc thiết kế lại quan hệ. Tắt biến chỉ để qua chặng tạm thời.

> [!question]- Tự kiểm: vì sao tham chiếu key không unique là đáng ngờ?
> "Hàng cha" không xác định duy nhất, ngữ nghĩa cascade mơ hồ ◇.

### 7.4 Không lùi được

**Hiện tượng.** Một ngày sau nâng cấp phát hiện hiệu năng tệ; cài lại 8.0 lên datadir cũ thì server không nhận.

**Nguyên nhân.** Data dictionary đã được nâng (mục 3); không có lùi in-place giữa hai series LTS. [S5]

**Phát hiện.** Câu hỏi phải trả lời trước: "nếu T+24 giờ cần lùi, mất bao nhiêu dữ liệu và bao lâu?"

**Xử lý.** Chọn một và diễn tập: (a) giữ replica 8.0 nhận từ 8.4 trong thời gian ân hạn, không dùng tính năng mới; (b) dump logic từ 8.4 nạp vào 8.0; (c) quay về bản chụp trước nâng cấp và chấp nhận mất phần ghi sau đó.

> [!question]- Hiểu lầm: "Có backup vật lý là lùi được"
> Lùi được **về thời điểm backup**. Ghi sau đó phải lấy lại từ nguồn khác.

### 7.5 Tắt không sạch trước khi nâng

**Hiện tượng.** Nâng cấp in-place thất bại ngay lúc khởi động.

**Nguyên nhân.** Instance bị crash, redo còn việc theo định dạng cũ. Tài liệu yêu cầu chỉ nâng instance tắt sạch; nếu đã crash thì khởi động lại, đặt `innodb_fast_shutdown=0` rồi tắt. [S4]

**Xử lý.** Đưa vào runbook:

```sql
XA RECOVER;                                  -- xử lý giao dịch XA treo ◇
SET GLOBAL innodb_fast_shutdown = 0;
SHUTDOWN;
```

Slow shutdown có thể lâu vì phải purge và merge ◇; tính vào cửa sổ bảo trì.

> [!question]- Tự kiểm: vì sao đo thời gian slow shutdown trên bản sao?
> Nó phụ thuộc history length và lượng dirty page, không đoán được từ kích thước dữ liệu.

### 7.6 Lần khởi động đầu lâu bất thường

**Hiện tượng.** Instance có hàng trăm nghìn bảng mất rất lâu mới nhận kết nối.

**Nguyên nhân.** Bước dictionary và `CHECK TABLE ... FOR UPGRADE` tỉ lệ với số object ◇.

**Xử lý.** Diễn tập trên bản sao có đủ số bảng; với replication thì nâng replica trước nên primary không chịu downtime này.

> [!question]- Tự kiểm: dùng `--upgrade=MINIMAL` để rút ngắn?
> Được cho tình huống đặc biệt, nhưng phải chạy phần còn lại sau và Group Replication không khởi động được ở chế độ đó. [S3]

---

## 8. Runbook tham khảo (8.0 → 8.4)

1. Đưa 8.0 lên bản mới nhất của series.
2. Chạy upgrade checker của Shell bản đích; rà tay danh sách của S4: từ khoá, tên bảng trùng dictionary, tên foreign key quá 64 ký tự, `sql_mode` lỗi thời, `lower_case_table_names`.
3. Đổi account sang `caching_sha2_password`; đổi script sang `SOURCE`/`REPLICA`; dọn biến đã bỏ khỏi file cấu hình.
4. Ghi tường minh các default muốn giữ.
5. Dựng replica 8.4, cho chạy tải đọc, so plan và latency theo digest.
6. Diễn tập đường lui.
7. Chuyển ghi; theo dõi qua ít nhất một chu kỳ tải đầy đủ.
8. Chỉ sau thời gian ân hạn mới dùng tính năng mới và gỡ replica cũ.

---

## 9. Lab tự chạy

> [!info] Đã chạy thật (chỉ phần kiểm tra trước nâng cấp)
> MySQL 8.0.46, 2026-12-24. **Không** nâng cấp, không lùi, không replication chéo phiên bản.

```sql
CREATE TABLE parent(id INT PRIMARY KEY, code INT, KEY(code));
CREATE TABLE child(id INT PRIMARY KEY, code INT, FOREIGN KEY(code) REFERENCES parent(code));
CREATE TABLE qualify(id INT);
CREATE USER legacy@'%' IDENTIFIED WITH mysql_native_password BY 'x-Lab-1';
SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE character_set_name='utf8mb3';
```

```bash
mysqlcheck -uroot --check-upgrade <schema>
mysqlsh --py --uri root@localhost -e "util.check_for_server_upgrade()"
```

---

## 10. Checklist

- [ ] Đường nâng cấp đi đúng chặng.
- [ ] Checker đúng phiên bản đích; test ứng dụng đầy đủ.
- [ ] Driver và account đã sẵn sàng.
- [ ] Đã diff danh sách biến.
- [ ] Đường lui viết ra, đã diễn tập, có hạn quyết định.
- [ ] Backup đã **khôi phục thử**.
- [ ] Đo thời gian shutdown và khởi động trên bản sao.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản hiện hành | S1 |
| Đường nâng cấp | S2 |
| Hai bước, `--upgrade` | S3 |
| Kiểm tra trước nâng cấp, checker, khi thất bại | S4 |
| Đường lùi | S5 |
| Thay đổi ở 8.4 | S6 |
| Từ khoá mới | S7 |
| Tương thích replication | S8 |
| `mysql_native_password` bị bỏ ở 9.0 | S9 |

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://dev.mysql.com/doc/refman/8.4/en/upgrade-paths.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/upgrading-what-is-upgraded.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/upgrade-prerequisites.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/downgrading.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/mysql-nutshell.html
- **S7** https://dev.mysql.com/doc/mysqld-version-reference/en/keywords-8-4.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/replication-compatibility.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/native-pluggable-authentication.html

> Lưu ý trung thực: (1) Không có nâng cấp thật nào được chạy. (2) ◇ chưa kiểm chứng: ý nghĩa số 26.10; hỗ trợ của driver cũ; dual password; XA treo; thời gian slow shutdown và khởi động đầu; ngữ nghĩa foreign key không unique. (3) Trang S6 được đọc 100 000 ký tự đầu, danh sách tính năng bị bỏ có thể chưa đủ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
