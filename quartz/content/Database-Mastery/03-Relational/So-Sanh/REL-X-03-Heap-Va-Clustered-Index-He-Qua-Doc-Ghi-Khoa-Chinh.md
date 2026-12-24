---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, relational, comparison, heap, clustered-index, primary-key, uuid, hot-update, write-amplification, postgresql, mysql, oracle, sql-server, learning]
aliases: [Heap vs clustered index, So sánh tổ chức bảng, chọn khoá chính bốn engine, UUID primary key]
---

# REL-X-03 — Heap và clustered index: hệ quả tới đọc, ghi và khoá chính

> **Bài này dành cho ai?** Bạn muốn hiểu vì sao lời khuyên về khoá chính đúng ở MySQL lại chỉ đúng một nửa ở PostgreSQL, và ngược lại.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Nền: [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Secondary index trỏ tới hàng bằng gì ở mỗi engine?
> 2. Khoá chính rộng làm phình những gì?
> 3. UUID ngẫu nhiên đắt ở đâu trên heap, đắt ở đâu trên clustered?
> 4. Vì sao một `UPDATE` cột không index sinh WAL nhiều hay ít hơn cả chục lần tuỳ `fillfactor`?
> 5. Tra theo secondary index tốn bao nhiêu lần đọc?
> 6. Khi nào chủ động chọn heap, khi nào chọn clustered / IOT?

> [!summary] TL;DR
> 1. **Heap**: hàng ở đâu cũng được, index trỏ bằng địa chỉ vật lý. **Clustered**: bảng là B-tree theo khoá, index trỏ bằng khoá.
> 2. PostgreSQL chỉ có heap. InnoDB chỉ có clustered. Oracle mặc định heap, có IOT. SQL Server chọn được cả hai.
> 3. Clustered thắng ở quét khoảng theo khoá chính; trả giá ở secondary lookup và khi khoá rộng hoặc ngẫu nhiên.
> 4. Heap giữ secondary index gọn; trả giá khi hàng đổi chỗ (PostgreSQL: mọi index, trừ HOT; SQL Server heap: forwarded record).
> 5. Đo trước khi kết luận: thứ tự nạp và `fillfactor` thay đổi số liệu nhiều lần.

---

## 0. Ẩn dụ

Thư viện **heap** xếp sách vào ô trống bất kỳ, thẻ mục lục ghi "kệ 7, ô 3". Thư viện **clustered** xếp theo mã sách, thẻ mục lục tác giả chỉ ghi **mã sách**, bạn phải đi theo biển chỉ dẫn lần nữa. Đổi chỗ sách: bên đầu phải sửa mọi thẻ; bên sau không phải sửa thẻ, nhưng chèn vào giữa kệ đầy thì phải tách kệ.

> [!note] Phiên bản và nhãn (kiểm tra ngày 2026-12-24)
> **đo** = PostgreSQL 16.16 (`shared_buffers` 128MB) và MySQL 8.0.46 (buffer pool 128MB), một máy, một client. **tài liệu** = nguồn chính thức. Oracle 26ai và SQL Server 2025 **không chạy được**: mọi nhận định về hai engine này không phải số đo. Con số tuyệt đối phụ thuộc máy; hãy đọc tỷ lệ và hướng.

---

## 1. Bốn engine tổ chức bảng

| | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Mặc định | heap | clustered theo PK | heap | tuỳ DDL; `PRIMARY KEY` thường tạo clustered ◇ |
| Lựa chọn khác | không (`CLUSTER` chỉ sắp một lần ◇) | không | IOT | heap |
| Secondary trỏ bằng | TID (page, slot) ◇ | giá trị PK [M1] | rowid vật lý; IOT dùng logical rowid chứa PK [O1] | RID (heap) hoặc clustering key [S1] |
| Không khai PK | vẫn là heap | UNIQUE NOT NULL đầu tiên, không có thì row id ẩn 6 byte [M1] | heap | heap |
| Khoá không unique | không liên quan | không xảy ra | IOT buộc có PK [O1] | thêm uniqueifier 4 byte [S1] |

![[Database-Mastery/assets/dbm-rel-x-03-duong-tra-secondary.svg]]

---

## 2. Thiết kế lab

500 000 hàng, nạp 100 lô mỗi lô 5 000; cột `k` ngẫu nhiên trong 0..100 000 có index phụ; `pad CHAR(100)`. Ba kiểu khoá chính: `bigint` tăng dần; 16 byte ngẫu nhiên (PostgreSQL `uuid` v4, MySQL `BINARY(16)` từ `RANDOM_BYTES`); chuỗi 36 ký tự.

---

## 3. Khoá chính và kích thước

| MB (đo) | bigint | ngẫu nhiên 16B | chuỗi 36 |
|---|---|---|---|
| PostgreSQL heap | 71.0 | 75.1 | 86.8 |
| PostgreSQL index PK | 10.7 | 19.2 | 36.1 |
| PostgreSQL index `k` (sau nạp) | 8.2 | 7.9 | 8.2 |
| PostgreSQL index `k` (rebuild) | 5.6 | **5.6** | **5.6** |
| MySQL clustered (sau nạp) | 70.6 | 119.8 | 138.0 |
| MySQL clustered (rebuild) | 80.6 | 84.7 | 96.8 |
| MySQL index `k` (sau nạp) | 17.5 | 19.6 | 37.6 |
| MySQL index `k` (rebuild) | 10.5 | **15.5** | **26.6** |

Đọc bảng này:

- **Secondary index của PostgreSQL không quan tâm PK rộng bao nhiêu**: 5.6 MB ở cả ba. Của InnoDB tăng theo PK: 10.5 → 15.5 → 26.6 MB, vì mỗi entry chở theo PK. [M1]
- **UUID ngẫu nhiên trên InnoDB phạt cả bảng** (70.6 → 119.8 MB sau nạp): chèn vào giữa B-tree làm tách page, page còn trống. Trên PostgreSQL heap gần như không đổi, chỉ index PK phình (10.7 → 19.2 MB).
- Chi tiết dễ gây hiểu nhầm: clustered index "rebuild" của bigint (80.6) **lớn hơn** lúc vừa nạp (70.6). Nạp tăng dần lấp page gần đầy, còn build lại của InnoDB chừa chỗ trống. ◇ Đừng đo kích thước ngay sau nạp rồi coi là trạng thái ổn định.

---

## 4. Chèn: WAL, redo và thời gian

| Nạp 500 000 hàng (đo) | bigint | ngẫu nhiên 16B |
|---|---|---|
| PostgreSQL thời gian / WAL | 1.4 s / 159 MB | 2.6 s / 175 MB |
| MySQL thời gian / redo | 3.0 s / 102 MB | 5.5 s / 177 MB |

Cả hai chậm gần gấp đôi với khoá ngẫu nhiên. Phần đắt thật sự xuất hiện khi index **lớn hơn bộ nhớ đệm**: mỗi lần chèn đụng một leaf ngẫu nhiên, phải đọc đĩa rồi ghi lại cả page. Dữ liệu lab nằm gọn trong bộ đệm nên **chưa thể hiện** điểm này; đừng lấy tỷ lệ trên để ngoại suy cho bảng hàng trăm GB.

Không so WAL với redo như cùng một đại lượng: PostgreSQL ghi **full page image** vào WAL sau checkpoint; InnoDB chống torn page bằng doublewrite buffer, không nằm trong redo, và binlog là luồng riêng.

---

## 5. Update

`UPDATE` 50 000 hàng (10% số hàng, rải đều), đo WAL/redo (MB) và số HOT update:

| Kịch bản | PostgreSQL, fillfactor 100 | PostgreSQL, fillfactor 80 | MySQL redo |
|---|---|---|---|
| Sửa `v` (không index), ngay sau checkpoint | 109.0 (HOT 0) | 79.7 (HOT 50 000) | 4.6 |
| Sửa `v` lần hai, không checkpoint | 22.6 (HOT 5) | **4.5** (HOT 50 000) | 4.6 |
| Sửa `k` (có index), ngay sau checkpoint | 109.0 (HOT 0) | 102.1 (HOT 0) | 7.1 |

HOT cần hai điều: không sửa cột nào có index (trừ index tóm tắt như BRIN) và page còn chỗ. [P1] Bảng vừa nạp đầy 100% không còn chỗ, nên lần sửa đầu HOT bằng 0 và mọi index phải thêm entry mới. Với `fillfactor = 80`, cả 50 000 update là HOT.

InnoDB sửa **tại chỗ** trong clustered index, đẩy bản cũ sang undo, và chỉ đụng index `k` khi cột đó đổi. Binlog (bật mặc định, `ROW`/`FULL` trên bản lab) thêm khoảng 1.9 MB cho mỗi lệnh; con số nhỏ vì dữ liệu `pad` ngắn.

**Hệ quả thiết kế.** Trên PostgreSQL, bảng cập nhật nhiều: đừng index cột hay đổi nếu không cần, và chừa `fillfactor`. Trên InnoDB, điều cần tránh là **đổi khoá chính** (hàng phải chuyển chỗ và mọi secondary index phải sửa).

---

## 6. Đọc

### 6.1 Quét khoảng theo khoá chính (5 000 hàng, đo)

| | PostgreSQL | MySQL |
|---|---|---|
| Bảng mới nạp đúng thứ tự | 111 buffer | 67 logical read |
| Sau hai đợt update không HOT | 1 111 buffer | không đo cùng điều kiện |

Heap cũng cho locality tốt **khi thứ tự vật lý còn trùng thứ tự khoá**, nhưng không có gì giữ sự trùng đó: chỉ cần 20% số hàng trong dải bị dời chỗ, số buffer tăng gấp mười. Clustered index giữ locality theo định nghĩa.

### 6.2 Tra qua secondary index (`k BETWEEN 1000 AND 1999`, khoảng 5 000 hàng, đo)

| Truy vấn | PostgreSQL | MySQL |
|---|---|---|
| Cần cột ngoài index (`count(v)`) | 5 012 buffer | 24 035 logical read |
| Index đủ cột (`count(k)`) | 17 buffer, `Heap Fetches: 0` | 620 logical read, `Using index` |

InnoDB phải đi **một B-tree nữa cho mỗi hàng** (khoảng 4,7 lần đọc logic mỗi hàng ở lab); PostgreSQL nhảy thẳng tới heap page. Đổi lại, index-only scan của PostgreSQL phụ thuộc visibility map: bảng vừa update mà chưa vacuum sẽ phải ghé heap. ◇

Hai đại lượng "buffer hit" và "logical read request" do hai engine đếm khác nhau; so **hướng**, không so tuyệt đối. Lab này ép PostgreSQL bỏ bitmap scan và seq scan để so cùng một đường đi; planner thật có thể chọn bitmap heap scan và đọc ít hơn.

---

## 7. Những vấn đề hóc búa

### 7.1 UUID ngẫu nhiên làm khoá chính

**Hiện tượng.** Chèn chậm dần khi bảng vượt bộ nhớ; trên MySQL đĩa phình.

**Cơ chế.** Điểm chèn rải khắp B-tree: nhiều page nóng, tách page giữa cây, mật độ thấp. Trên clustered index, "page" đó chứa cả hàng. SQL Server cũng khuyến nghị khoá tăng dần để tránh tách giữa cây. [S1]

**Phát hiện.** MySQL: `mysql.innodb_index_stats` (`size`, `n_leaf_pages`) so với số hàng × độ rộng hàng. PostgreSQL: `pgstatindex` (mật độ leaf) ◇. SQL Server: `sys.dm_db_index_physical_stats` ◇.

**Xử lý.** ID có phần thời gian ở đầu (UUIDv7, ULID), hoặc khoá thay thế `bigint` làm PK và UUID ở unique index phụ. Lưu UUID dạng 16 byte, không phải chuỗi 36 (lab: index PK PostgreSQL 36.1 so với 19.2 MB; bảng InnoDB 138 so với 120 MB). PostgreSQL 18 có hàm `uuidv7()`. ◇

**Giới hạn.** Khoá tăng dần tạo **hot spot** ở leaf cuối khi nhiều phiên chèn đồng thời (SQL Server: tranh chấp latch trang cuối; Oracle: cân nhắc reverse key hoặc hash partition). ◇ Lab một client không đo được.

### 7.2 Khoá chính rộng hoặc ghép

**Hiện tượng.** Tổng kích thước index lớn hơn dữ liệu.

**Cơ chế.** InnoDB và SQL Server clustered nhét khoá vào **mọi** secondary index. [M1][S1] Tài liệu SQL Server liệt kê tiêu chí khoá clustered: hẹp, unique, tăng dần, không đổi, not null, độ dài cố định. [S1]

**Xử lý.** Đếm: (số hàng) × (độ rộng PK) × (số secondary index). Với InnoDB, nếu khoá tự nhiên rộng, dùng surrogate key. Ngoại lệ có lợi: bảng con `PRIMARY KEY (tenant_id, order_id, line_no)` gom hàng cùng đơn vào cùng page, tức mua locality bằng kích thước index.

### 7.3 Forwarded record và row migration

**Hiện tượng.** Heap SQL Server hoặc Oracle đọc nhiều I/O hơn dự kiến sau nhiều update làm hàng dài ra.

**Cơ chế.** SQL Server: hàng không còn vừa page bị chuyển đi, chỗ cũ giữ **forwarding pointer**; quét phải theo con trỏ, hạn chế read-ahead. [S2] Oracle có hiện tượng tương ứng là row migration ◇. PostgreSQL không để con trỏ kiểu này giữa các page: bản mới không HOT được index trỏ trực tiếp, đổi lại phải thêm entry ở mọi index.

**Phát hiện.** SQL Server: `forwarded_record_count` trong `sys.dm_db_index_physical_stats` ◇. Oracle: thống kê `table fetch continued row` ◇.

**Xử lý.** SQL Server: `ALTER TABLE … REBUILD`, hoặc tạo clustered index; tài liệu khuyên không dùng heap cho bảng cập nhật thường xuyên. [S2]

### 7.4 Locality trên heap tự mòn

**Hiện tượng.** Truy vấn "đơn hàng tuần này" trên PostgreSQL chậm dần dù index không đổi.

**Cơ chế.** Mục 6.1: hàng được update dời sang page khác.

**Phát hiện.** `SELECT attname, correlation FROM pg_stats WHERE tablename = 'u';` ◇

**Xử lý.** `fillfactor` thấp hơn để giữ hàng ở lại page; partition theo thời gian; BRIN chỉ hữu ích khi correlation cao; `pg_repack` hoặc `CLUSTER` để sắp lại (chỉ một lần). ◇

### 7.5 Lost in translation khi đổi engine

**Hiện tượng.** Schema MySQL dùng PK ghép `(tenant_id, id)` để gom dữ liệu; chuyển sang PostgreSQL thì quét theo tenant đọc khắp heap.

**Cơ chế.** Trên heap, PK chỉ là unique index, **không quyết định vị trí hàng**.

**Xử lý.** Chiều MySQL → PostgreSQL: thay locality bằng partition theo tenant hoặc index phủ truy vấn. Chiều ngược lại: rà lại mọi PK rộng hoặc ngẫu nhiên. Với Oracle, IOT hợp cho bảng tra cứu theo khoá hoặc tiền tố khoá [O1]; SQL Server: chọn khoá clustered theo truy vấn khoảng chính, không mặc nhiên là PK.

---

## 8. Khi nào chọn gì

| Tải | Nghiêng về |
|---|---|
| Quét khoảng theo khoá chính (dòng con của cha, chuỗi thời gian theo thiết bị) | clustered / IOT |
| Nhiều secondary index, truy vấn đa dạng | heap |
| Staging: nạp nhanh rồi truncate | heap [S2] |
| Bảng nhỏ tra theo khoá, ít cột ngoài khoá | clustered / IOT [O1] |
| Update dày cột không index | InnoDB, hoặc PostgreSQL với `fillfactor` |

Bảng này là điểm xuất phát, không phải kết luận: hãy đo bằng truy vấn của bạn.

---

## 9. Lab tự chạy

> [!info] Đã chạy trên PostgreSQL 16.16 và MySQL 8.0.46

```sql
-- PostgreSQL: HOT và fillfactor
CREATE TABLE u(id bigint PRIMARY KEY, k int, v int, pad char(100)) WITH (fillfactor = 100);
INSERT INTO u SELECT g, (random()*100000)::int, 0, 'x' FROM generate_series(1,500000) g;
CREATE INDEX u_k ON u(k); VACUUM ANALYZE u; CHECKPOINT;
SELECT pg_current_wal_lsn() AS l0 \gset
UPDATE u SET v = v + 1 WHERE id % 10 = 0;
SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'l0'));
SELECT n_tup_upd, n_tup_hot_upd FROM pg_stat_user_tables WHERE relname = 'u';
-- Lặp lại với fillfactor = 80.
```

```sql
-- MySQL: redo và đọc logic
SHOW GLOBAL STATUS LIKE 'Innodb_redo_log_current_lsn';
UPDATE u SET v = v + 1 WHERE id MOD 10 = 0;
SHOW GLOBAL STATUS LIKE 'Innodb_redo_log_current_lsn';
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read_requests';  -- lấy trước và sau truy vấn
```

Bộ đếm toàn server: chỉ đo khi không có tải khác.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Clustered index luôn đọc nhanh hơn?"
> Lab: tra qua secondary cần cột ngoài index, InnoDB đọc logic nhiều hơn hẳn.

> [!question]- "UUID làm chậm mọi database như nhau?"
> Trên heap chỉ index bị ảnh hưởng; trên clustered cả bảng bị.

> [!question]- "PostgreSQL update luôn phải sửa mọi index?"
> Không khi HOT áp dụng được.

> [!question]- Tự kiểm tra 1. Bảng InnoDB 100 triệu hàng, 4 secondary index, đổi PK từ `bigint` sang `CHAR(36)`. Phần PK trong secondary index tăng khoảng bao nhiêu byte?
> (36 − 8) × 100 triệu × 4 ≈ 11,2 tỷ byte, chưa kể overhead và mật độ page (với charset 1 byte/ký tự).

> [!question]- Tự kiểm tra 2. Vì sao lần update đầu sau nạp có HOT = 0?
> Page đầy, bản mới không còn chỗ trong cùng page.

> [!question]- Tự kiểm tra 3. SQL Server: bảng heap có nhiều nonclustered index, thêm clustered index thì chuyện gì xảy ra với các index đó?
> Chúng phải được dựng lại vì row locator đổi từ RID sang clustering key. [S2]

## 11. Checklist

- [ ] Biết bảng nào là clustered, khoá gì, rộng bao nhiêu byte.
- [ ] PK tăng dần hoặc có tiền tố thời gian, trừ khi có lý do phân tán.
- [ ] PostgreSQL: theo dõi `n_tup_hot_upd` trên bảng cập nhật nhiều.
- [ ] Không chuyển thiết kế locality dựa vào PK sang heap mà không thay thế.
- [ ] Mọi kết luận kích thước đo ở trạng thái ổn định, không chỉ sau nạp.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Chọn clustered index, row id ẩn 6 byte, secondary chứa PK, khuyên PK ngắn | M1 |
| Điều kiện HOT, fillfactor | P1 |
| IOT, logical rowid, rowid vật lý của heap | O1 |
| Row locator, uniqueifier, tiêu chí khoá clustered, khoá tăng dần | S1 |
| Forwarding pointer, khi nào dùng heap, rebuild | S2 |
| Mọi số liệu kích thước, WAL/redo, buffer | Lab của tác giả, 2026-12-24 |

- **M1** — https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
- **P1** — https://www.postgresql.org/docs/current/storage-hot.html
- **O1** — https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/indexes-and-index-organized-tables.html
- **S1** — https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-index-design-guide?view=sql-server-ver17
- **S2** — https://learn.microsoft.com/en-us/sql/relational-databases/indexes/heaps-tables-without-clustered-indexes?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle, SQL Server không được chạy. (2) Lab một client, dữ liệu nhỏ hơn hoặc ngang bộ đệm, nên chưa đo tác động I/O ngẫu nhiên và tranh chấp trang cuối. Mỗi số đo một lần chạy. (3) ◇: TID; `CLUSTER`; SQL Server tạo clustered khi khai PK; hành vi fill khi InnoDB build lại; visibility map; row migration Oracle; tên view/thống kê chẩn đoán; `uuidv7()`; hot spot và cách giảm; `correlation`, BRIN, `pg_repack`; doublewrite.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock|REL-X-02 Khoá trên bốn engine: hạt khoá, escalation, deadlock]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
