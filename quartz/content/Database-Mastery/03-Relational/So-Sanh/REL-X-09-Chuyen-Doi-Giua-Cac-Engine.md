---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, relational, postgresql, mysql, oracle, sqlserver, migration, cdc, cutover, comparison]
aliases: [Database migration, MySQL sang PostgreSQL, Oracle sang PostgreSQL, Cutover, Đối soát dữ liệu]
---

# REL-X-09 — Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover

> **Bài này dành cho ai?** Bạn được giao chuyển một hệ đang chạy sang engine khác và cần biết nơi nào dữ liệu **sai mà không báo lỗi**, cùng cách chứng minh là đã đúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Đọc trước: [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation]]. Riêng Oracle sang PostgreSQL: [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao nạp dữ liệu thành công mà insert đầu tiên của ứng dụng lại lỗi trùng khoá?
> 2. Cách xuất nào làm mất phân biệt giữa `NULL` và chuỗi `'NULL'`?
> 3. Đối soát thế nào giữa hai engine có cách định dạng khác nhau?
> 4. Snapshot và CDC nối với nhau ở điểm nào?
> 5. Mã trong database (procedure, trigger) chuyển được tới đâu bằng công cụ?
> 6. Sau cutover, đường lui là gì?

> [!summary] TL;DR
> 1. Chuyển đổi gồm bốn thứ tách biệt: **schema, mã, dữ liệu, cutover**; cộng thứ năm hay bị quên: **truy vấn trong ứng dụng**.
> 2. Công cụ dịch cú pháp; không dịch ngữ nghĩa.
> 3. Đường dữ liệu an toàn: snapshot có ghi vị trí log, rồi CDC từ đúng vị trí đó.
> 4. Sequence/identity phải được đặt lại trước khi mở ghi.
> 5. Đối soát bằng đếm, tổng nghiệp vụ và checksum chuẩn hoá ở cả hai phía.
> 6. Không có replicate ngược thì "rollback" nghĩa là mất dữ liệu.

---

## 0. Ẩn dụ: chuyển nhà sang nước khác

Đồ đạc đóng thùng chở đi được. Nhưng ổ cắm khác chuẩn, đơn vị đo khác, biển báo khác ngôn ngữ. Đồ "đến nơi đủ số thùng" chưa có nghĩa là dùng được, và thư vẫn còn gửi về địa chỉ cũ trong lúc bạn đang chuyển.

## 1. Phạm vi

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chuyển **MySQL 8.0.46 sang PostgreSQL 16.16** (gói Ubuntu). Đường đi có Oracle hoặc SQL Server **không chạy được**; các phần đó theo tài liệu. Ký hiệu: `[Đ]` đo, `[TL]` tài liệu, `◇` chưa đối chiếu.

---

## 2. Bức tranh chung

![[Database-Mastery/assets/dbm-rel-x-09-01-duong-chuyen-doi.svg]]

| Việc | MySQL → PostgreSQL | Oracle → PostgreSQL | Oracle/MySQL → SQL Server |
|---|---|---|---|
| Đánh giá, dịch schema và mã | ora2pg có hỗ trợ MySQL `[TL]` [C1]; pgloader ◇ | ora2pg `[TL]` [C1] | SSMA (nguồn: Access, Db2, MySQL, Oracle, SAP ASE) `[TL]` [M1] |
| Đọc thay đổi để bám theo | binlog ROW ◇ | redo qua LogMiner ◇ | theo nguồn |
| Đã chạy trong bài | đường dữ liệu và đối soát `[Đ]` | không | không |

Chiều rời PostgreSQL cũng tương tự: logical decoding cấp luồng thay đổi nhưng **không mang DDL** `[TL]` [D1].

---

## 3. Schema: bảng ánh xạ phải dựa trên dữ liệu thật

| Khái niệm | MySQL | PostgreSQL | Oracle | SQL Server |
|---|---|---|---|---|
| Khoá tự tăng | `AUTO_INCREMENT` `[Đ]` | identity / sequence `[Đ]` | identity / sequence ◇ | `IDENTITY` / sequence ◇ |
| Cờ đúng sai | `TINYINT(1)` (nhận cả 2) `[Đ]` | `boolean` `[Đ]` | `BOOLEAN` từ 23, trước đó `NUMBER(1)` `[TL]` (ORA-04) | `bit` ◇ |
| Ngày giờ không múi | `DATETIME` `[Đ]` | `timestamp` `[Đ]` | `DATE`/`TIMESTAMP` `[TL]` | `datetime2` ◇ |
| Chuỗi dài | `TEXT` `[Đ]` | `text` (không chứa được byte NUL) `[Đ]` | `CLOB` ◇ | `nvarchar(max)` ◇ |
| Không âm | `UNSIGNED` ◇ | `CHECK` hoặc kiểu rộng hơn ◇ | `CHECK` ◇ | `CHECK` ◇ |
| Liệt kê | `ENUM` ◇ | `enum` hoặc `CHECK` ◇ | `CHECK` ◇ | `CHECK` ◇ |

Trước khi chốt kiểu, hỏi dữ liệu:

```sql
SELECT active, count(*) FROM users GROUP BY active;          -- có giá trị 2 không?
SELECT max(id), count(*) FILTER (WHERE nickname = '') FROM users;  -- cú pháp PostgreSQL
SELECT count(*) FROM users WHERE INSTR(note, CHAR(0)) > 0;   -- MySQL: byte NUL
SELECT lower(email), count(*) FROM users GROUP BY 1 HAVING count(*) > 1;
```

Index không dịch từng dòng: xem [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine]].

---

## 4. Dữ liệu: đường đã chạy

Bảng `users` 100.004 hàng, bốn hàng đầu cố ý chứa bẫy: chuỗi rỗng, `NULL`, chuỗi `'NULL'`, xuống dòng, tab, backslash, emoji, khoảng trắng đuôi, `active=2`, byte NUL.

![[Database-Mastery/assets/dbm-rel-x-09-02-bay-du-lieu.svg]]

```sql
-- MySQL
SELECT id,email,nickname,active,balance,created,REPLACE(note,CHAR(0),'')
FROM users INTO OUTFILE '/path/u2.tsv' CHARACTER SET utf8mb4;
-- PostgreSQL
\copy users from '/path/u2.tsv'
```

Kết quả `[Đ]`:

- `INTO OUTFILE` ghi `NULL` thành `\N`, đúng định dạng text của `COPY`; tab, backslash, xuống dòng đi qua nguyên vẹn; emoji và khoảng trắng đuôi còn đủ.
- Bản chưa lọc NUL dừng ở `invalid byte sequence for encoding "UTF8": 0x00`, và **không hàng nào** được nạp: `COPY` là một transaction.
- `mysql -B` in cả `NULL` thật lẫn chuỗi `'NULL'` thành `NULL`. Mọi pipeline kiểu `mysql -e ... > file.csv` mang lỗi này.

Phải chỉ rõ `--default-character-set=utf8mb4` cho client và `CHARACTER SET` khi xuất; mặc định phụ thuộc môi trường (xem REL-X-07 mục 6).

### 4.1 Đối soát

Đếm hàng là chưa đủ. Chuẩn hoá mỗi hàng thành cùng một chuỗi ở hai phía, băm, rồi cộng:

```sql
-- MySQL
SELECT COUNT(*), SUM(CONV(SUBSTRING(MD5(CONCAT_WS('|', id, email, IFNULL(nickname,'~'),
  active, balance, DATE_FORMAT(created,'%Y-%m-%d %H:%i:%s'),
  IFNULL(REPLACE(note,CHAR(0),''),'~'))),1,8),16,10)), SUM(balance) FROM users;

-- PostgreSQL
SELECT COUNT(*), SUM(('x'||substr(md5(concat_ws('|', id, email, coalesce(nickname,'~'),
  active, balance, to_char(created,'YYYY-MM-DD HH24:MI:SS'),
  coalesce(note,'~'))),1,8))::bit(32)::bigint), SUM(balance) FROM users;
```

Lab `[Đ]`: khi nguồn **chưa** áp `REPLACE` cho NUL, hai tổng băm lệch (214490734410528 và 214492219122205) dù số hàng và `SUM(balance)` bằng nhau. Sau khi áp cùng phép biến đổi, khớp tuyệt đối. Bài học: mỗi biến đổi có chủ ý phải được ghi lại và áp vào phép đối soát; đếm và tổng tiền không phát hiện được sai một ký tự.

Với bảng lớn, chia theo dải khoá để khoanh vùng lệch. `CONCAT_WS` bỏ qua `NULL`, nên luôn bọc cột nullable bằng giá trị thế; ký tự phân cách phải không gây nhập nhằng ◇.

---

## 5. Mã trong database và trong ứng dụng

| Thành phần | Điểm khó |
|---|---|
| Procedure, function | ngôn ngữ khác hẳn (PL/SQL, T-SQL, SQL/PSM, PL/pgSQL); xử lý lỗi và ranh giới transaction đổi nghĩa (ORA-04 mục 5.3) `[TL]` |
| Trigger | MySQL viết thân trong trigger; PostgreSQL cần function riêng trả `trigger` ◇ |
| Package, biến phiên | PostgreSQL không có package `[TL]` (ORA-04) |
| Job định kỳ | event scheduler, DBMS_SCHEDULER, SQL Agent → cron, pg_cron ◇ |
| SQL trong ứng dụng | hàm, phân trang, upsert, hint, isolation mặc định |

Cách kiểm thực tế: thu tập truy vấn thật (`performance_schema`, `pg_stat_statements`, AWR, Query Store), chạy lại trên đích với cùng tham số, so **kết quả** rồi mới so thời gian. Test mã bằng đầu vào chứa `NULL`, chuỗi rỗng, biên số.

---

## 6. Cutover

Snapshot phải đi kèm một **vị trí log**: vị trí binlog hay GTID (MySQL), LSN của replication slot (PostgreSQL), SCN (Oracle), LSN (SQL Server). CDC bắt đầu đúng từ đó thì không mất, không sót. Debezium cho PostgreSQL làm đúng mẫu này: snapshot nhất quán, rồi đọc tiếp từ điểm chụp, và nhớ vị trí WAL để tiếp tục sau khi khởi động lại `[TL]` [D1]. Consumer nên idempotent (upsert theo khoá) vì sự kiện có thể lặp ◇.

Trình tự trong cửa sổ cutover: chặn ghi ở nguồn **ở mức database** (không chỉ tắt ứng dụng chính, còn job và công cụ quản trị), chờ CDC đuổi hết, đặt sequence, đối soát, chuyển kết nối, mở ghi.

**Chiến lược so sánh:**

| | Dừng hẳn rồi nạp | Snapshot + CDC | Dual write từ ứng dụng |
|---|---|---|---|
| Thời gian dừng | bằng thời gian nạp | ngắn | ngắn |
| Độ phức tạp | thấp | trung bình | cao |
| Rủi ro lệch | thấp nhất | DDL, khoá thiếu | hai lần ghi không nguyên tử, thứ tự đua |

Dual write không có giao dịch chung, nên lỗi một phía để lại lệch vĩnh viễn; nếu cần, dùng outbox và đối soát.

---

## 7. Những vấn đề hóc búa

### 7.1 Sequence đứng ở 1

**Hiện tượng.** Nạp xong, đối soát khớp, insert đầu tiên lỗi `duplicate key value violates unique constraint "users_pkey"`, `Key (id)=(1)` `[Đ]`.

**Nguyên nhân.** Nạp với id tường minh không đẩy sequence; `generated by default as identity` cho phép điều đó một cách im lặng.

**Xử lý** `[Đ]`:

```sql
SELECT setval(pg_get_serial_sequence('users','id'), (SELECT max(id) FROM users));
```

Chạy **sau** khi CDC dừng, cho mọi bảng. `max(id)` cũng chưa đủ nếu nguồn đã cấp số rồi xoá hàng: số đó có thể còn sống ở hệ ngoài, nên nhảy thêm một khoảng an toàn.

> [!question]- Tự kiểm: vì sao lab đối soát không bắt được lỗi này?
> Sequence không nằm trong dữ liệu bảng. Phải kiểm riêng.

### 7.2 Unique đổi nghĩa

**Hiện tượng.** Sau cutover, đích nhận cả `An@x.io` lẫn `an@x.io`; đăng nhập bằng chữ thường không thấy tài khoản cũ.

**Nguyên nhân.** Collation nguồn `_ci`. Lab `[Đ]`: MySQL từ chối bản thứ hai (`Duplicate entry`), PostgreSQL chấp nhận, và `email='an@x.io' AND id=1` trả 0 hàng.

**Giới hạn.** Thêm `CREATE UNIQUE INDEX ON users(lower(email))` sau khi đã có trùng thì **thất bại** `[Đ]`: phải dọn dữ liệu trước.

**Xử lý.** Tạo ràng buộc đúng nghĩa **trước** khi mở ghi; đổi truy vấn sang `lower(email) = lower(?)` hoặc dùng collation không tất định (xem X-07).

> [!question]- Hiểu lầm: "`lower()` tương đương `_ai_ci`"
> Không: còn khác dấu và quy tắc theo ngôn ngữ.

### 7.3 Thu hẹp kiểu làm mất thông tin

**Hiện tượng.** `ALTER ... TYPE boolean USING (active<>0)` chạy êm; hàng có `active=2` thành `true` `[Đ]`.

**Nguyên nhân.** `TINYINT(1)` không phải boolean; `(1)` chỉ là độ rộng hiển thị ◇.

**Xử lý.** Phân bố giá trị trước khi đổi; giữ `smallint` nếu có hơn hai giá trị. Câu tương tự cho `DATE` Oracle (có giờ) và số không khai precision.

> [!question]- Tự kiểm: nạp vào `boolean` trực tiếp bằng `COPY` thì `2` ra sao?
> Bị từ chối vì không phải biểu diễn boolean hợp lệ [P1]. Lỗi ồn ào tốt hơn ép im lặng.

### 7.4 Kết quả đúng, plan sai

**Hiện tượng.** Mọi test chức năng đạt; lên tải thật thì vài truy vấn chậm hàng trăm lần.

**Nguyên nhân.** Đích thiếu partial/covering/composite tương ứng, thống kê chưa có sau khi nạp, hoặc thói quen dựa vào đặc tính nguồn (clustered PK, skip scan, hint).

**Phát hiện.** Chạy tải đại diện trên dữ liệu đủ cỡ.

**Xử lý.** `ANALYZE` sau nạp; thiết kế index theo workload; tạo index **sau** khi nạp để nạp nhanh hơn ◇, nhưng khoá unique cần cho CDC phải có trước.

> [!question]- Tự kiểm: CDC apply `UPDATE` vào bảng không có khoá thì sao?
> Phải tìm hàng bằng toàn bộ cột hoặc không áp được; xác định khoá cho mọi bảng trước khi bắt đầu ◇.

### 7.5 DDL ở nguồn trong lúc đang đồng bộ

**Hiện tượng.** CDC vẫn chạy, đích thiếu cột mới hoặc dừng với lỗi.

**Nguyên nhân.** Logical decoding của PostgreSQL không phát DDL `[TL]` [D1]; các nguồn khác có hành vi riêng ◇.

**Xử lý.** Đóng băng schema trong cửa sổ chuyển, hoặc quy trình hai bước: thêm ở đích trước, nguồn sau.

> [!question]- Hiểu lầm: "CDC sao chép database"
> CDC sao chép **thay đổi dữ liệu**; schema, sequence, quyền, job là việc khác.

### 7.6 Không có đường lui

**Hiện tượng.** Hai giờ sau cutover phát hiện lỗi nghiêm trọng; quay lại nguồn thì mất hai giờ giao dịch.

**Xử lý.** Dựng CDC **ngược** (đích về nguồn) trước khi mở ghi và diễn tập nó; đặt mốc quyết định ("sau T+x không quay lại"). Nhớ rằng chiều ngược cũng phải ánh xạ kiểu, và dữ liệu mới có thể không biểu diễn được ở nguồn (ví dụ `''` về Oracle thành `NULL` [O1]).

---

## 8. Lab tự chạy

Theo thứ tự ở mục 4: tạo bảng nguồn có bẫy, xuất bằng `INTO OUTFILE`, `\copy`, đối soát bằng hai câu ở 4.1, rồi thử insert không chỉ định id và hai email khác hoa thường.

## 9. Checklist

- [ ] Kiểm kê: bảng, kiểu, collation, index, ràng buộc, sequence, trigger, procedure, job, quyền, truy vấn ứng dụng.
- [ ] Bảng ánh xạ kiểu kèm kiểm tra dữ liệu thật.
- [ ] Mọi bảng có khoá cho CDC.
- [ ] Đối soát chuẩn hoá, chạy nhiều lần trong lúc CDC bám.
- [ ] Sequence đặt lại và kiểm riêng.
- [ ] Đã chạy lại tải thật, so kết quả và plan.
- [ ] Đường lui đã diễn tập; mốc quyết định có người chịu trách nhiệm.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phạm vi ora2pg | C1 |
| Nguồn SSMA hỗ trợ | M1 |
| Snapshot rồi stream, vị trí WAL, không có DDL | D1 |
| `boolean` chỉ nhận các biểu diễn đúng/sai hợp lệ | P1 |
| `COPY`: `\N` là `NULL` ở định dạng text, mặc định dừng khi gặp lỗi | P2 |
| Oracle coi chuỗi rỗng là `NULL` | O1 |
| Khác biệt Oracle sang PostgreSQL | bài ORA-04 và nguồn trong đó |
| Mọi số `[Đ]` và thông báo lỗi | lab của bài, 2026-12-24 |

- **C1** https://ora2pg.darold.net/documentation.html
- **M1** https://learn.microsoft.com/en-us/sql/ssma/sql-server-migration-assistant?view=sql-server-ver17
- **D1** https://debezium.io/documentation/reference/stable/connectors/postgresql.html
- **P1** https://www.postgresql.org/docs/current/datatype-boolean.html
- **P2** https://www.postgresql.org/docs/current/sql-copy.html
- **O1** https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/Nulls.html

> Lưu ý trung thực: (1) Chỉ chiều MySQL sang PostgreSQL được chạy, với một bảng nhỏ; CDC và cutover **không** được chạy. (2) Công cụ ora2pg, SSMA, Debezium, pgloader không được chạy. (3) Mọi ô ◇ là kiến thức nền chưa đối chiếu. (4) Trang tài liệu ora2pg và Debezium chỉ được đọc một phần.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-10-Index-Toan-Tap-Co-Che-Cac-Loai-Index-Va-Thiet-Ke-Theo-Bai-Toan|REL-X-10 Index toàn tập: cơ chế, các loại index trên bốn engine và thiết kế theo bài toán]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
