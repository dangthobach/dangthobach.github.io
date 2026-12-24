---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, relational, comparison, ddl, online-schema-change, lock-timeout, expand-contract, postgresql, mysql, oracle, sql-server, learning]
aliases: [So sánh online DDL bốn engine, zero downtime schema change, đổi schema không dừng]
---

# REL-X-04 — Đổi schema không dừng trên bốn engine

> **Bài này dành cho ai?** Bạn cần chạy `ALTER TABLE` trên bảng lớn đang phục vụ và muốn biết **thao tác nào chỉ sửa metadata, thao tác nào viết lại bảng, thao tác nào chặn ghi**, trên từng engine.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đào sâu từng engine: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung]], [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Online" nghĩa là gì, và nó **không** hứa điều gì?
> 2. Thêm cột có default: khi nào tức thời, khi nào viết lại cả bảng?
> 3. Vì sao một DDL 3 ms làm hệ thống đứng nhiều phút?
> 4. Đổi `int` sang `bigint` không dừng bằng cách nào?
> 5. Thêm ràng buộc mà không quét bảng dưới khoá độc quyền ra sao?
> 6. Viết script migration thế nào để chạy lại an toàn?

> [!summary] TL;DR
> 1. Mọi engine đều cần một khoá độc quyền ngắn; "online" là về **phần giữa**.
> 2. Rủi ro số một là **hàng đợi khoá**, không phải thời gian thao tác. Luôn đặt giới hạn chờ.
> 3. Thêm cột với default hằng: metadata trên PostgreSQL, MySQL (INSTANT), SQL Server (Enterprise) theo tài liệu.
> 4. Default không xác định (hàm sinh giá trị mới mỗi hàng) phá đường tắt đó.
> 5. Đổi kiểu cột thường phải viết lại: dùng expand/contract.
> 6. Ghi rõ ý định (`ALGORITHM`, `LOCK`, `ONLINE`, `CONCURRENTLY`) để engine **báo lỗi** thay vì âm thầm làm cách đắt.

---

## 0. Ẩn dụ

Sửa một toà nhà đang có người làm việc: đổi **biển tên phòng** (metadata) mất một phút; **xây thêm kệ** (index) làm được khi người ta vẫn ra vào; **đổi kích thước mọi ngăn tủ** (kiểu dữ liệu) phải chép đồ sang tủ mới. Cả ba đều cần một khoảnh khắc đóng cửa để treo biển, và nếu có người đứng giữa cửa không chịu đi, hàng người phía sau dồn lại.

> [!note] Phiên bản và nhãn (kiểm tra ngày 2026-12-24)
> **đo** = PostgreSQL 16.16, MySQL 8.0.46. **tài liệu** = docs chính thức (PostgreSQL bản `current`, MySQL 8.4, Oracle 26ai trừ khi ghi khác, SQL Server 2025). Oracle và SQL Server **không chạy được**.

---

## 1. Ba loại công việc bên dưới một câu DDL

| Loại | Chi phí | Ví dụ |
|---|---|---|
| Chỉ metadata | không phụ thuộc số hàng | thêm cột nullable |
| Đọc toàn bảng | O(n) đọc | dựng index, kiểm ràng buộc |
| Viết lại bảng | O(n) đọc + ghi, cần chỗ đĩa gấp đôi | đổi kiểu cột |

Câu hỏi "có chặn không" tách thành ba: khoá gì ở **đầu**, ở **giữa** và ở **cuối**.

---

## 2. Vấn đề chung: hàng đợi khoá

![[Database-Mastery/assets/dbm-rel-x-04-hang-doi-ddl.svg]]

Lịch đo trên cả PostgreSQL và MySQL: phiên L mở transaction, `SELECT` rồi để yên; phiên D chạy `ALTER TABLE … ADD COLUMN`; phiên R chạy `SELECT` mới. Kết quả giống nhau: **D chờ L, R chờ D**. L commit thì cả hai đi tiếp.

PostgreSQL: dạng mặc định của `ALTER TABLE` lấy `ACCESS EXCLUSIVE`, xung đột cả với `SELECT`. [P1] MySQL: metadata lock giữ tới hết transaction, yêu cầu độc quyền đang chờ chặn người đến sau. [M1] SQL Server: `ALTER TABLE` giữ `Sch-M` suốt thời gian chạy (trừ thao tác index online chỉ cần ở cuối). [S1]

Thuốc giải (đo): đặt giới hạn chờ 1 s cho phiên DDL.

```sql
SET lock_timeout = '1s';          -- PostgreSQL: lỗi 55P03, SELECT mới chạy ngay
SET SESSION lock_wait_timeout = 1;  -- MySQL: lỗi 1205, SELECT mới chạy ngay
ALTER SESSION SET ddl_lock_timeout = 5;  -- Oracle: mặc định 0 = không chờ [O3]
SET LOCK_TIMEOUT 1000;            -- SQL Server ◇
```

Oracle ngược với ba engine kia ở mặc định: DDL **thất bại ngay** nếu không lấy được khoá. [O3] SQL Server có thêm `WAIT_AT_LOW_PRIORITY (MAX_DURATION, ABORT_AFTER_WAIT = NONE | SELF | BLOCKERS)` cho một số thao tác; `BLOCKERS` sẽ giết transaction đang chặn. [S1]

---

## 3. Ma trận thao tác

![[Database-Mastery/assets/dbm-rel-x-04-thoi-gian-chan-ghi.svg]]

| Thao tác | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Thêm cột, default hằng | metadata (đo: 3 ms) | `INSTANT` (đo: 40 ms) | có tối ưu metadata, có điều kiện [O1] | online metadata, Enterprise [S1] |
| Thêm cột, default biến thiên | **viết lại**, chặn đọc và ghi (đo: 1,4 s) | không làm được online cho hàm không xác định (đo: lỗi 1674) | cập nhật từng hàng ◇ | **offline**, giữ Sch-M (`NEWID()`) [S1] |
| Tạo index, lệnh thường | chặn **ghi**, không chặn đọc (đo: 0,6 s) | `INPLACE, LOCK=NONE`: ghi vẫn chạy (đo) | chặn DML ◇ | chặn ◇ |
| Tạo index, không chặn | `CONCURRENTLY` (đo: ghi chờ tối đa 22 ms) | (như trên) | `ONLINE`: DML tiếp tục [O2] | `ONLINE = ON`, có `RESUMABLE`; tuỳ edition [S2] |
| Nới `VARCHAR` | metadata (đo: 1 ms) | `INPLACE` nếu không qua mốc 255 byte; qua mốc thì lỗi 1846 (đo) | metadata ◇ | thường metadata ◇ |
| `int` → `bigint` | **viết lại** + dựng index (đo: chặn 2,4 s) | chỉ `COPY`, chặn ghi (đo: 3,8 s; đọc vẫn chạy) | `NUMBER` không có cặp này; đổi kiểu cần redefinition ◇ | `ALTER COLUMN … WITH (ONLINE = ON)`, nhiều hạn chế [S1] |
| Đặt `NOT NULL` | quét dưới khoá độc quyền (đo: 0,11 s), bỏ qua được nếu có `CHECK` đã validate | `INPLACE` dựng lại bảng, DML vẫn chạy (đo: 2,6 s) | `ENABLE NOVALIDATE` rồi `VALIDATE` ◇ | online có điều kiện [S1] |
| Thêm foreign key | `NOT VALID` + `VALIDATE` (đo) | `INPLACE` chỉ khi `foreign_key_checks=0` (đo) | `NOVALIDATE` ◇ | `WITH NOCHECK` [S1] |

### 3.1 Số đo chi tiết

Tải nền: một luồng `UPDATE` và một luồng `SELECT` theo khoá chính, mỗi 10 ms; ghi lại độ trễ lớn nhất trong lúc DDL chạy.

- PostgreSQL `ADD COLUMN … DEFAULT clock_timestamp()` và `ALTER COLUMN a TYPE bigint`: **cả đọc lẫn ghi** bị chặn gần đúng bằng thời gian lệnh.
- PostgreSQL `CREATE INDEX`: ghi chờ 0,60 s, đọc 7 ms. `CONCURRENTLY`: lâu hơn (1,09 s) nhưng ghi chờ tối đa 22 ms.
- MySQL `modify a bigint, algorithm=copy`: ghi chờ 3,81 s, đọc tối đa 136 ms.
- MySQL `name` từ `VARCHAR(20)` lên 60 (utf8mb4: 240 byte): tức thời. Lên 100 (400 byte): bị từ chối với `INPLACE`, vì độ dài lưu kèm phải đổi từ 1 sang 2 byte. [M2]

---

## 4. Những vấn đề hóc búa

### 4.1 `ADD COLUMN` với default "tưởng là hằng"

**Hiện tượng.** Cùng một mẫu migration, bảng này xong trong mili-giây, bảng khác đứng hàng phút.

**Cơ chế.** Đường tắt metadata chỉ dùng được khi một giá trị duy nhất đúng cho mọi hàng cũ. PostgreSQL đánh giá default không volatile một lần và cất vào metadata; default volatile, cột generated `STORED`, identity thì viết lại bảng. [P1] SQL Server: hằng runtime (kể cả `GETUTCDATE()`) là online; `NEWID()` thì offline. [S1] MySQL với statement binlog từ chối hàm kiểu `UUID()` (đo, lỗi 1674).

**Giới hạn.** `now()` trong PostgreSQL là stable, nên mọi hàng cũ nhận **cùng một** thời điểm, có thể không phải điều nghiệp vụ muốn.

**Xử lý.** Ba bước: thêm cột nullable; đặt default cho hàng mới; backfill theo lô, mỗi lô một transaction.

### 4.2 `CREATE INDEX CONCURRENTLY` hỏng để lại rác

**Hiện tượng.** Migration lỗi; chạy lại báo index đã tồn tại, nhưng truy vấn không dùng nó.

**Cơ chế.** `CONCURRENTLY` dựng index qua nhiều transaction và chờ các transaction cũ; nếu thất bại, index ở trạng thái `INVALID` nhưng vẫn được cập nhật khi ghi. Nó cũng không chạy được trong khối transaction. ◇ Xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]].

**Phát hiện.** `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`

**Xử lý.** `DROP INDEX CONCURRENTLY` rồi tạo lại; công cụ migration phải tắt bao transaction cho bước này (Liquibase `runInTransaction="false"`, Flyway cấu hình tương ứng ◇).

### 4.3 Online không đồng nghĩa rẻ

**Hiện tượng.** DDL "online" làm replica trễ hàng giờ hoặc đầy đĩa.

**Cơ chế.** MySQL: trong lúc dựng, thay đổi đồng thời ghi vào online log có giới hạn kích thước; tràn thì DDL thất bại ◇. Replica áp DDL sau khi nguồn xong, nên trễ xấp xỉ thời gian lệnh ◇. PostgreSQL viết lại bảng sinh WAL cỡ toàn bảng cộng index. SQL Server: log không cắt được tới khi thao tác index xong, trừ khi dùng `RESUMABLE` hoặc có accelerated database recovery. [S2]

**Phát hiện.** Theo dõi lag, dung lượng log, tiến độ (`pg_stat_progress_create_index`, `pg_stat_progress_cluster` ◇; `performance_schema` stage ◇; `sys.index_resumable_operations` ◇).

**Xử lý.** Chạy giờ thấp; chừa đĩa ít nhất bằng bảng cộng index; MySQL bảng rất lớn dùng gh-ost hoặc pt-online-schema-change (xem REL-MY-07), đổi lại quy trình dài hơn và cutover riêng.

### 4.4 Viết lại bảng không an toàn với snapshot cũ

**Hiện tượng.** Sau `ALTER … TYPE` trên PostgreSQL, một báo cáo đang chạy `REPEATABLE READ` thấy bảng **rỗng**.

**Cơ chế.** Tài liệu PostgreSQL cảnh báo các dạng viết lại không MVCC-safe: transaction dùng snapshot chụp trước đó thấy bảng trống. [P1] Oracle cho lỗi thay vì trả rỗng với flashback qua DDL (`ORA-01466`, xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]]).

**Xử lý.** Không chạy thao tác viết lại khi có job dài đọc bảng; ưu tiên expand/contract.

### 4.5 Đổi kiểu khoá `int` sang `bigint` khi sắp tràn

**Hiện tượng.** Sequence gần 2 147 483 647, bảng hàng trăm triệu hàng.

**Cơ chế.** Ma trận mục 3: không engine nào trong hai engine đã đo làm được mà không chặn ghi suốt quá trình.

**Xử lý bằng expand/contract** (chạy được trên cả bốn):

1. **Expand:** thêm `id_new BIGINT` nullable.
2. **Đồng bộ ghi:** trigger hoặc ứng dụng ghi cả hai cột.
3. **Backfill** theo dải khoá, commit từng lô, nghỉ giữa lô, đo lag.
4. **Ràng buộc và index** bằng đường không chặn (`CONCURRENTLY`, `ONLINE`, `INPLACE`).
5. **Chuyển đọc**, kiểm đối chiếu.
6. **Cutover** ngắn: đổi tên cột, chuyển khoá chính và sequence, dưới `lock_timeout`, thử lại nếu trượt.
7. **Contract:** bỏ cột cũ ở lần phát hành sau.

Bảng con có khoá ngoại phải đi cùng quy trình. Trên InnoDB, đổi khoá chính là dựng lại cả bảng và mọi secondary index, nên công cụ copy bảng thường thực tế hơn.

### 4.6 `foreign_key_checks = 0` và `NOCHECK` để lại ràng buộc không được kiểm

**Hiện tượng.** Ràng buộc tồn tại nhưng dữ liệu vẫn có hàng mồ côi; hoặc optimizer không dùng nó.

**Cơ chế.** MySQL thêm khoá ngoại với `foreign_key_checks=0` **không kiểm dữ liệu cũ** và không có lệnh validate sau đó ◇. SQL Server `WITH NOCHECK` bỏ qua dữ liệu cũ; optimizer không tin ràng buộc cho tới khi chạy `WITH CHECK CHECK CONSTRAINT`. [S1] PostgreSQL khác hẳn: `NOT VALID` áp cho hàng mới và `VALIDATE CONSTRAINT` kiểm hàng cũ chỉ với `SHARE UPDATE EXCLUSIVE`. [P1]

**Phát hiện.** MySQL: `LEFT JOIN` tìm mồ côi. SQL Server: cột `is_not_trusted` trong `sys.foreign_keys` ◇. PostgreSQL: `pg_constraint.convalidated`.

---

## 5. Công cụ riêng của Oracle và SQL Server

**Oracle `DBMS_REDEFINITION`**: tạo bảng trung gian theo cấu trúc mới, `START_REDEF_TABLE`, `SYNC_INTERIM_TABLE` lặp lại, `FINISH_REDEF_TABLE` chỉ khoá bảng gốc ngắn; thay đổi được theo dõi bằng materialized view log. [O4] Đây là expand/contract được engine làm hộ. Trang quản trị cũng cho biết `ALTER TABLE … MOVE PARTITION … ONLINE` cho DML chạy tiếp, còn `MOVE` bảng không partition thì không (ở đoạn tôi đọc). [O1] Oracle còn có edition-based redefinition cho đổi mã PL/SQL không dừng ◇.

**SQL Server**: thao tác index online và resumable [S2]; `ALTER COLUMN` online cần gấp đôi chỗ cho cột, chỉ đổi một cột mỗi lần, không dùng được với một số tính năng (change tracking, temporal). [S1]

Mọi mục "online" của hai engine này phải kiểm tra **edition** đang dùng.

---

## 6. Mẫu script migration an toàn

```sql
-- PostgreSQL
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN channel text;                 -- metadata
ALTER TABLE orders ADD CONSTRAINT ck_ch CHECK (channel IS NOT NULL) NOT VALID;
-- backfill theo lô
ALTER TABLE orders VALIDATE CONSTRAINT ck_ch;               -- không chặn DML
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;       -- bỏ qua quét nhờ CHECK
ALTER TABLE orders DROP CONSTRAINT ck_ch;
```

Lưu ý: ngay sau khi thêm `CHECK … NOT VALID`, hàng **mới** đã phải thoả, nên ứng dụng phải ghi `channel` từ trước bước đó.

```sql
-- MySQL
SET SESSION lock_wait_timeout = 2;
ALTER TABLE orders ADD COLUMN channel VARCHAR(20), ALGORITHM=INSTANT;
ALTER TABLE orders ADD INDEX ix_ch (channel), ALGORITHM=INPLACE, LOCK=NONE;
```

Vòng thử lại (mã giả): thử tối đa N lần; gặp `55P03`/`1205` thì chờ ngẫu nhiên rồi thử lại; trước đó kiểm tra transaction dài (`pg_stat_activity.xact_start`, `information_schema.innodb_trx`).

---

## 7. Lab tự chạy

> [!info] Đã chạy trên PostgreSQL 16.16 và MySQL 8.0.46, bảng 2 triệu hàng `s(id, a, name varchar(20), pid)`

```sql
-- PostgreSQL
CREATE TABLE s AS SELECT g AS id, g%1000 AS a, 'n'::varchar(20) AS name, 1 AS pid
FROM generate_series(1,2000000) g;
ALTER TABLE s ADD PRIMARY KEY (id);
\timing on
ALTER TABLE s ADD COLUMN c1 int DEFAULT 7;
ALTER TABLE s ADD COLUMN c2 timestamptz DEFAULT clock_timestamp();
CREATE INDEX CONCURRENTLY s_a ON s(a);
ALTER TABLE s ALTER COLUMN a TYPE bigint;
```

Trong lúc chạy, mở cửa sổ khác lặp `UPDATE s SET pid = pid WHERE id = 1000;` với `\watch 0.1` và quan sát lần bị khựng.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Online nghĩa là không khoá gì?"
> Vẫn có khoá ngắn ở đầu hoặc cuối, và khoá ngắn đó vẫn xếp hàng.

> [!question]- "DDL transactional của PostgreSQL nên gộp nhiều lệnh cho an toàn?"
> Gộp làm khoá độc quyền giữ tới `COMMIT`, lâu bằng lệnh dài nhất cộng phần sau.

> [!question]- "Nới `VARCHAR` luôn tức thời?"
> Không trên MySQL khi vượt mốc 255 byte.

> [!question]- Tự kiểm tra 1. Vì sao `SET NOT NULL` sau `VALIDATE` của `CHECK` lại tức thời?
> Ràng buộc đã validate chứng minh không có NULL nên bỏ qua quét. [P1]

> [!question]- Tự kiểm tra 2. DDL Oracle báo lỗi ngay khi bảng đang có DML. Chỉnh gì?
> `DDL_LOCK_TIMEOUT` lớn hơn 0. [O3]

> [!question]- Tự kiểm tra 3. Vì sao đặt giới hạn chờ quan trọng hơn chọn giờ vắng?
> Một transaction bỏ quên duy nhất cũng đủ tạo hàng đợi, kể cả lúc vắng.

## 9. Checklist

- [ ] Biết thao tác thuộc loại metadata, quét hay viết lại trên đúng phiên bản và edition.
- [ ] Đã thử trên bản sao có kích thước thật, đo thời gian và đĩa.
- [ ] Phiên DDL có giới hạn chờ và retry.
- [ ] Ghi `ALGORITHM`/`LOCK`/`ONLINE`/`CONCURRENTLY` tường minh.
- [ ] Ứng dụng tương thích cả schema cũ và mới (expand trước, contract sau).
- [ ] Sau migration kiểm index invalid và ràng buộc chưa validate.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Mức khoá của `ALTER TABLE`; rewrite; `NOT VALID`; `SET NOT NULL`; không MVCC-safe | P1 |
| Metadata lock và online DDL | M1 |
| Bảng thao tác online DDL, giới hạn `VARCHAR` | M2 |
| Bảng partition move online, `MOVE` thường không cho DML | O1 |
| `CREATE INDEX … ONLINE` | O2 |
| `DDL_LOCK_TIMEOUT` mặc định 0 (trang 19c) | O3 |
| `DBMS_REDEFINITION` (trang 19c) | O4 |
| `Sch-M`, thêm cột NOT NULL online, `ALTER COLUMN` online, `NOCHECK`, `WAIT_AT_LOW_PRIORITY` | S1 |
| Index online, resumable, log, edition | S2 |
| Số đo | Lab của tác giả, 2026-12-24 |

- **P1** — https://www.postgresql.org/docs/current/sql-altertable.html
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html
- **M2** — https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html
- **O1** — https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-tables.html
- **O2** — https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/CREATE-INDEX.html
- **O3** — https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/DDL_LOCK_TIMEOUT.html
- **O4** — https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_REDEFINITION.html
- **S1** — https://learn.microsoft.com/fr-fr/sql/t-sql/statements/alter-table-transact-sql?view=sql-server-ver17
- **S2** — https://learn.microsoft.com/en-us/sql/relational-databases/indexes/guidelines-for-online-index-operations?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy; tối ưu thêm cột của Oracle tôi chỉ thấy được nhắc tới ở O1, điều kiện cụ thể nằm ở phần SQL Reference tôi chưa đọc được. (2) M1, M2 dẫn qua REL-MY-03/07, không mở lại. (3) Mỗi thao tác đo một lần. (4) ◇: `SET LOCK_TIMEOUT` cho DDL; hành vi index thường của Oracle/SQL Server; chi phí default biến thiên trên Oracle; các ô Oracle/SQL Server đánh ◇ trong ma trận; chi tiết `CONCURRENTLY`; cấu hình công cụ migration; online log và replica lag của MySQL; view tiến độ; edition-based redefinition; `foreign_key_checks` không validate; `is_not_trusted`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh|REL-X-03 Heap và clustered index: hệ quả tới đọc, ghi và khoá chính]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
