---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, relational, comparison, locking, lock-escalation, deadlock, foreign-key, postgresql, mysql, oracle, sql-server, learning]
aliases: [So sánh khoá bốn engine, lock escalation comparison, deadlock bốn engine, SKIP LOCKED]
---

# REL-X-02 — Khoá trên bốn engine: hạt khoá, escalation, deadlock

> **Bài này dành cho ai?** Bạn cần dự đoán **ai sẽ chờ ai** khi cùng một workload chạy trên PostgreSQL, MySQL InnoDB, Oracle hoặc SQL Server.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đọc trước: [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine]] (mức cô lập và mã lỗi). Đào sâu: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]], [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Cập nhật 50 000 hàng tốn bao nhiêu "khoá" trong bộ nhớ của mỗi engine?
> 2. Engine nào có lock escalation, khi nào?
> 3. Ai bị chọn làm nạn nhân deadlock, sau bao lâu?
> 4. Vì sao xoá một hàng cha có thể chặn chèn con của **cha khác**?
> 5. Hàng đợi công việc bằng `SKIP LOCKED` khác nhau ra sao?
> 6. `SELECT … FOR UPDATE` trên một dải có chặn `INSERT` vào dải không?

> [!summary] TL;DR
> 1. Khác biệt gốc là **nơi cất khoá hàng**: trong trang dữ liệu (PostgreSQL, Oracle) hay trong bộ nhớ (InnoDB, SQL Server).
> 2. Trong bốn engine, **chỉ SQL Server** leo thang khoá hàng thành khoá bảng.
> 3. InnoDB và SQL Server (SERIALIZABLE) có khoá khoảng; PostgreSQL và Oracle không khoá khoảng của index.
> 4. PostgreSQL phát hiện deadlock sau `deadlock_timeout`; InnoDB phát hiện ngay khi tạo vòng chờ.
> 5. Khoá ngoại là nguồn chặn ngầm lớn nhất, và mỗi engine chặn ở một chỗ khác.

---

## 0. Ẩn dụ và cách đọc

Bốn bãi gửi xe đánh dấu "ô đã có chủ": dán phiếu **lên chính xe** (PostgreSQL, Oracle) thì sổ bảo vệ luôn mỏng nhưng phải đi tới xe để dán; ghi **vào sổ bảo vệ** (InnoDB, SQL Server) thì tra nhanh nhưng sổ dày lên theo số xe, và SQL Server khi sổ quá dày sẽ khoá **cả bãi**.

Nhãn: **đo** = tôi chạy trên PostgreSQL 16.16 / MySQL 8.0.46 ngày 2026-12-24. **tài liệu** = nguồn chính thức. **suy ra** = suy từ cơ chế, chưa chạy. Oracle và SQL Server không chạy được trong môi trường viết bài.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành 19; MySQL LTS 8.4/9.7; Oracle AI Database 26ai; SQL Server 2025. Số đo lấy trên bản cũ hơn của PostgreSQL và MySQL.

---

## 1. Khoá nằm ở đâu

![[Database-Mastery/assets/dbm-rel-x-02-khoa-nam-o-dau.svg]]

**PostgreSQL.** Khoá hàng được đánh dấu ngay trên tuple; tài liệu nói PostgreSQL không nhớ hàng đã sửa trong bộ nhớ nên không giới hạn số hàng khoá, đổi lại `SELECT FOR UPDATE` có thể gây ghi đĩa. [P1] Người chờ không "xếp hàng trên hàng": họ chờ **transaction** đang giữ kết thúc (khoá `transactionid`). ◇

**MySQL InnoDB.** Khoá là cấu trúc trong bộ nhớ gắn với record của index, gom theo page. ◇ Lab cho thấy việc gom này tiết kiệm thế nào.

**Oracle.** Thông tin khoá nằm trong data block chứa hàng, không phải trong lock manager; hàng trỏ tới mục transaction ID ở header block. [O1]

**SQL Server.** Lock manager trong bộ nhớ, hạt khoá gồm row (RID), key, page, object; có khoá ý định ở mức trên. ◇ Với optimized locking, khoá hàng và page được nhả ngay sau khi sửa, chỉ giữ một khoá TID. [S1]

### 1.1 Đo: cập nhật 50 000 trên 100 000 hàng

```sql
BEGIN; UPDATE big SET v = 1 WHERE id <= 50000;
```

| Đại lượng | PostgreSQL (đo) | MySQL (đo) |
|---|---|---|
| Mục khoá nhìn thấy | `pg_locks`: 2 khoá bảng `RowExclusiveLock` (bảng + index), 1 `transactionid`, 1 `virtualxid` | `data_locks`: 1 `TABLE IX`, **50 090** dòng `RECORD X` |
| Bộ nhớ khoá | không có mục nào theo hàng | **92** lock struct, **24 696** byte (`INNODB_TRX`) |
| Phiên khác sửa hàng 90 000 | chạy ngay | chạy ngay |

50 090 "khoá" của InnoDB chỉ tốn khoảng 0,5 byte mỗi khoá vì một struct phủ cả page bằng bitmap; phần dư 90 là các record supremum của page. ◇ (cách giải thích con số 90)

---

## 2. Lock escalation

| Engine | Có leo thang? | Nguồn |
|---|---|---|
| PostgreSQL | Không | suy ra từ [P1] |
| MySQL InnoDB | Không; nhưng quét không index thì khoá mọi hàng | tài liệu [M1] (không mô tả cơ chế leo thang nào), đo ở REL-MY-03 |
| Oracle | **Không bao giờ** | tài liệu [O1] |
| SQL Server | **Có** | tài liệu [S2] |

SQL Server leo thang khi một bảng hoặc index bị lấy **hơn 5 000** khoá (theo một câu lệnh), hoặc khi bộ nhớ khoá đạt khoảng 40% phần dành cho khoá. Đích là khoá **bảng**, không bao giờ là page. Nếu có phiên khác giữ khoá bảng không tương thích, câu lệnh không chờ mà tiếp tục khoá hạt nhỏ và thử lại sau. [S2]

Hệ quả: một job `DELETE` 1 triệu hàng chạy ngon trên PostgreSQL có thể **đứng cả bảng** trên SQL Server. Cách xử lý được tài liệu khuyên trước tiên là chia lô (ví dụ `DELETE TOP (1000)` trong vòng lặp) và tối ưu index; tắt bằng `ALTER TABLE … SET (LOCK_ESCALATION = DISABLE)` là biện pháp cuối. [S2]

---

## 3. Ma trận khoá hàng và khoá khoảng

| Nhu cầu | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Đọc và giữ để sửa | `FOR NO KEY UPDATE` / `FOR UPDATE` | `FOR UPDATE` | `FOR UPDATE` | `WITH (UPDLOCK)` |
| Đọc và chặn người sửa | `FOR SHARE` / `FOR KEY SHARE` | `FOR SHARE` | không có khoá S mức hàng ◇ | `WITH (REPEATABLEREAD)` / `HOLDLOCK` ◇ |
| Người đọc thường có bị chặn | không | không (trừ SERIALIZABLE) | không | có khi RC khoá |
| Khoá khoảng | không; SIReadLock chỉ để phát hiện | gap, next-key | không | key-range ở SERIALIZABLE |

PostgreSQL có bốn mức khoá hàng. Điểm tinh tế: `FOR NO KEY UPDATE` (mức `UPDATE` thường lấy khi không đổi cột khoá) **không** xung đột với `FOR KEY SHARE` (mức kiểm tra khoá ngoại lấy). [P1]

### 3.1 Đo: khoá dải rồi chèn vào dải

Bảng `r` có id 10, 20, 30. A: `SELECT * FROM r WHERE id BETWEEN 10 AND 30 FOR UPDATE`. B: `INSERT INTO r VALUES (15)`.

| Engine | B | Nguồn |
|---|---|---|
| PostgreSQL RC | chạy ngay | đo |
| MySQL RR | **chờ** tới khi A kết thúc | đo |
| Oracle RC | chạy ngay | suy ra |
| SQL Server RC | chạy ngay | suy ra |
| SQL Server SERIALIZABLE | chờ (key-range) | tài liệu [S1] |

Code "khoá dải để không ai chen vào" (đặt phòng, cấp số) chỉ đúng nhờ gap lock của MySQL RR. Chuyển sang engine khác phải thay bằng unique constraint, exclusion constraint (PostgreSQL) hoặc khoá một hàng đại diện.

---

## 4. Deadlock

| | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Khi nào tìm vòng chờ | sau khi một phiên chờ quá `deadlock_timeout` | ngay khi phát sinh chờ | tự động | lock monitor mỗi 5 s, rút xuống tới 100 ms khi vừa có deadlock |
| Nạn nhân | phiên chạy bộ dò và thấy vòng ◇ | transaction "nhỏ" (ít hàng sửa) | câu lệnh phát hiện | rẻ rollback nhất, có `DEADLOCK_PRIORITY` |
| Phạm vi rollback | cả transaction | cả transaction | **một câu lệnh** | cả transaction |
| Mã lỗi | `40P01` | `1213` | `ORA-00060` | `1205` |
| Nguồn | đo, [P1] | đo, [M2] | tài liệu [O1] | tài liệu [S3] |

**Đo** (3 lần mỗi engine). A giữ hàng 1, B giữ hàng 2, A xin hàng 2 (chờ), 0,2 s sau B xin hàng 1.

- PostgreSQL: **A** (phiên chờ trước) nhận `40P01`; B được cấp khoá khoảng **0,80 s** sau khi xin, tức khoảng 1 s kể từ lúc A bắt đầu chờ.
- MySQL: **B** (phiên đóng vòng) nhận `1213` sau **1–3 ms**; A đi tiếp.

Cùng kịch bản, **phiên bị huỷ là hai phiên khác nhau**. Test tích hợp không được giả định bên nào thua.

---

## 5. Những vấn đề hóc búa

### 5.1 Xoá hàng cha chặn chèn con của cha khác

**Hiện tượng.** Trên MySQL, một job dọn dữ liệu xoá vài hàng cha cũ làm các `INSERT` bảng con **mới nhất** bị treo.

**Cơ chế (đo).** A: `DELETE FROM parent WHERE id = 3` (không có con). InnoDB kiểm tra khoá ngoại bằng cách tìm `pid = 3` trong index của bảng con và đặt khoá trên những gì nó xem [M1]; không có entry nào, vị trí là sau entry cuối, nên `data_locks` hiện `S` (next-key) trên `supremum pseudo-record` của index `pid`. B chèn `(2, pid=1)`: entry `(1, 2)` cũng rơi vào khoảng sau `(1, 1)`, nên `X,INSERT_INTENTION … WAITING`.

![[Database-Mastery/assets/dbm-rel-x-02-fk-xoa-cha-chan-con.svg]]

Ở READ COMMITTED, cùng lịch, không có khoá nào trên bảng con và B chạy ngay (đo). PostgreSQL: B chèn con của cha 1 chạy ngay; chỉ con của đúng cha đang bị xoá (`pid = 3`) mới chờ (đo).

**Xử lý.** Xoá theo lô nhỏ, commit ngay; cân nhắc READ COMMITTED cho job dọn; đừng gộp xoá cha với công việc dài trong một transaction.

### 5.2 Cập nhật cột không khoá của cha khi đang chèn con

**Hiện tượng.** Cập nhật `last_activity` trên bản ghi khách hàng bị nghẽn bởi luồng chèn đơn hàng.

**Cơ chế (đo).** A: `INSERT INTO child VALUES (2, 2)` chưa commit. B: `UPDATE parent SET note = 'x' WHERE id = 2`. MySQL: kiểm tra khoá ngoại đặt khoá **shared** trên record cha [M1], nên B **chờ**. PostgreSQL: con giữ `FOR KEY SHARE`, `UPDATE` không đổi khoá lấy `FOR NO KEY UPDATE`, hai mức tương thích, B **chạy ngay**. [P1]

**Xử lý (MySQL).** Tách cột hay đổi (bộ đếm, thời điểm) sang bảng riêng không bị khoá ngoại trỏ tới; giữ transaction chèn con ngắn.

### 5.3 Khoá ngoại không index

**Hiện tượng.** Oracle hoặc PostgreSQL chậm bất thường khi xoá cha.

**Cơ chế.** MySQL **tự tạo** index trên cột khoá ngoại của bảng con (đo: index `pid` xuất hiện); PostgreSQL **không** (đo: chỉ có `child_pkey`). Oracle: thiếu index thì việc xoá hoặc đổi khoá cha có thể khoá **toàn bộ bảng con**, ngoài việc phải quét nó. [O2] Khoá bảng đó được giữ trong thời gian câu lệnh, không phải cả transaction. [O1] SQL Server cũng không tự tạo index. ◇

**Phát hiện (PostgreSQL).**

```sql
SELECT c.conrelid::regclass, c.conname
FROM pg_constraint c
WHERE c.contype = 'f' AND NOT EXISTS (
  SELECT 1 FROM pg_index i
  WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]);
```

Truy vấn này chỉ so cột đầu; khoá ngoại nhiều cột cần kiểm tra kỹ hơn.

**Xử lý.** Index mọi khoá ngoại trừ khi khoá cha không bao giờ bị xoá hay đổi. [O2]

### 5.4 Hàng đợi công việc với `SKIP LOCKED`

**Hiện tượng.** Nhiều worker lấy việc, throughput không tăng theo số worker, hoặc hai worker nhận cùng việc.

**Đo.** Hai phiên chạy `SELECT id FROM job WHERE state='NEW' ORDER BY id LIMIT 2 FOR UPDATE SKIP LOCKED`, index `(state, id)`.

| | PostgreSQL RC/RR | MySQL RC | MySQL RR |
|---|---|---|---|
| A nhận / B nhận | 1,2 / 3,4 | 1,2 / 3,4 | 1,2 / 3,4 |
| Khoá để lại | trên tuple | record ở `job_i` và PRIMARY | **next-key** ở `job_i`, record ở PRIMARY |
| Chèn job id 7 | được | được | được (vị trí nằm sau record 4, không trong khoảng bị khoá) |

Oracle cũng có `FOR UPDATE SKIP LOCKED`; SQL Server dùng hint `WITH (UPDLOCK, READPAST, ROWLOCK)`. ◇

**Giới hạn.** Kết quả `SKIP LOCKED` cố ý **không nhất quán**: chỉ dùng cho hàng đợi, không dùng để báo cáo. Ở MySQL RR, next-key trên `job_i` có thể chặn việc chèn hàng rơi **giữa** các entry đang khoá; chạy worker ở READ COMMITTED để tránh (suy ra từ bảng khoá trên).

### 5.5 Khoá không thấy được: chờ trên khoá đã ở trong page

**Hiện tượng.** Trên Oracle, phiên chờ `enq: TX - allocate ITL entry` dù không ai sửa cùng hàng. ◇

**Cơ chế.** Vì khoá nằm trong block, block cần chỗ cho mục transaction (ITL); hết chỗ thì phải chờ. Đây là cái giá của thiết kế "không có lock manager". Xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]]. PostgreSQL có chi phí tương ứng ở dạng khác: nhiều transaction cùng giữ khoá chia sẻ một hàng sinh **multixact**. ◇

**Xử lý.** Oracle: tăng `INITRANS`/`PCTFREE` cho bảng nóng ◇. PostgreSQL: theo dõi wait event liên quan multixact.

### 5.6 Chẩn đoán "ai chặn ai"

| Engine | Công cụ |
|---|---|
| PostgreSQL | `pg_blocking_pids(pid)`, `pg_stat_activity`, `log_lock_waits` |
| MySQL | `performance_schema.data_lock_waits`, `sys.innodb_lock_waits`, `SHOW ENGINE INNODB STATUS` |
| Oracle | `V$SESSION.BLOCKING_SESSION`, ASH |
| SQL Server | `sys.dm_tran_locks`, `sys.dm_exec_requests.blocking_session_id`, `system_health` (`xml_deadlock_report`) [S3] |

Các tên ngoài dòng SQL Server `system_health` là kiến thức nền ◇.

---

## 6. Lab tự chạy

> [!info] Đã chạy trên PostgreSQL 16.16 và MySQL 8.0.46; chưa chạy trên Oracle, SQL Server

```sql
-- Khoá ngoại: cửa sổ A
CREATE TABLE parent (id INT PRIMARY KEY, note VARCHAR(20));
CREATE TABLE child  (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES parent(id));
INSERT INTO parent VALUES (1,'a'),(2,'b'),(3,'c'); INSERT INTO child VALUES (1,1);
BEGIN; DELETE FROM parent WHERE id = 3;
-- cửa sổ B
BEGIN; INSERT INTO child VALUES (2,1);
-- MySQL RR: chờ. PostgreSQL: chạy ngay.
SELECT object_name, index_name, lock_mode, lock_status, lock_data
FROM performance_schema.data_locks WHERE lock_type = 'RECORD';   -- MySQL
```

```sql
-- Deadlock
CREATE TABLE d (id INT PRIMARY KEY, v INT); INSERT INTO d VALUES (1,0),(2,0);
-- A: BEGIN; UPDATE d SET v=1 WHERE id=1;
-- B: BEGIN; UPDATE d SET v=1 WHERE id=2;
-- A: UPDATE d SET v=1 WHERE id=2;
-- B: UPDATE d SET v=1 WHERE id=1;
```

---

## 7. Hiểu lầm thường gặp

> [!question]- "Khoá nhiều hàng quá thì database nâng thành khoá bảng?"
> Chỉ SQL Server trong bốn engine này.

> [!question]- "MySQL giữ 50 000 khoá thì tốn bộ nhớ khủng?"
> Lab: 24 696 byte. Vấn đề của InnoDB là **phạm vi** khoá (gap, quét thừa) hơn là bộ nhớ.

> [!question]- "Khoá ngoại chỉ ảnh hưởng hàng liên quan?"
> MySQL RR cho phản ví dụ ở 5.1.

> [!question]- Tự kiểm tra 1. Vì sao 5.2 không chặn trên PostgreSQL?
> `FOR KEY SHARE` và `FOR NO KEY UPDATE` tương thích.

> [!question]- Tự kiểm tra 2. Sau `ORA-00060`, bên còn lại có đi tiếp ngay không?
> Chưa chắc: chỉ một câu lệnh bị rollback; khoá lấy trước đó còn nguyên tới khi rollback.

> [!question]- Tự kiểm tra 3. Job xoá 200 000 hàng trên SQL Server làm cả bảng đứng. Hai cách sửa ưu tiên?
> Chia lô dưới ngưỡng và thu hẹp số khoá bằng index phù hợp.

## 8. Checklist

- [ ] Mọi khoá ngoại có index (trừ khi có lý do ghi lại).
- [ ] Thứ tự khoá hàng cố định trong code.
- [ ] Job ghi lớn chia lô; biết ngưỡng escalation nếu chạy SQL Server.
- [ ] Không dựa vào gap lock nếu code cần chạy trên nhiều engine.
- [ ] Đặt giới hạn chờ khoá có chủ ý (`lock_timeout`, `innodb_lock_wait_timeout`, `LOCK_TIMEOUT`).
- [ ] Retry mọi lỗi deadlock bằng cả transaction.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Bốn mức khoá hàng và ma trận; không nhớ hàng khoá trong bộ nhớ; deadlock tự phát hiện | P1 |
| Khoá khi kiểm tra khoá ngoại; quét không index khoá mọi hàng | M1 |
| Deadlock InnoDB và chọn nạn nhân | M2 |
| Oracle không escalate, khoá lưu trong block, deadlock rollback câu lệnh, khoá bảng con giữ theo câu lệnh | O1 |
| Index cho khoá ngoại tránh khoá toàn bảng con | O2 |
| Optimized locking, key-range | S1 |
| Ngưỡng escalation, đích khoá bảng, cách phòng | S2 |
| Deadlock monitor, nạn nhân, `system_health` | S3 |
| Số đo và lịch khoá | Lab của tác giả, 2026-12-24 |

- **P1** — https://www.postgresql.org/docs/current/explicit-locking.html
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/innodb-locks-set.html
- **M2** — https://dev.mysql.com/doc/refman/8.4/en/innodb-deadlock-detection.html
- **O1** — https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **O2** — https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-integrity.html
- **S1** — https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide
- **S2** — https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/resolve-blocking-problems-caused-lock-escalation
- **S3** — https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-deadlocks-guide?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy. (2) M2 được dẫn qua REL-MY-03, không mở lại. (3) Trang tài liệu lock của PostgreSQL tôi mở không nêu `deadlock_timeout`; thời điểm dò và phiên bị huỷ là quan sát lab cộng kiến thức nền. (4) ◇: cách chờ trên `transactionid`; tổ chức bitmap của InnoDB; hạt khoá SQL Server; khoá S mức hàng của Oracle và hint SQL Server; SQL Server không tự index khoá ngoại; cú pháp `SKIP LOCKED` Oracle và `READPAST`; chờ ITL, `INITRANS`, multixact; tên view chẩn đoán.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01 Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh|REL-X-03 Heap và clustered index: hệ quả tới đọc, ghi và khoá chính]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01 Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
