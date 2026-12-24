---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, relational, comparison, transaction, isolation, mvcc, postgresql, mysql, oracle, sql-server, learning]
aliases: [So sánh isolation bốn engine, Cùng lịch giao dịch PostgreSQL MySQL Oracle SQL Server, isolation level comparison]
---

# REL-X-01 — Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server

> **Bài này dành cho ai?** Bạn biết tên bốn isolation level của chuẩn SQL và muốn biết vì sao cùng một đoạn code, cùng tên mức cô lập, lại cho **dữ liệu cuối khác nhau** hoặc **lỗi khác nhau** khi đổi database.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Nền từng engine: [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]], [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Đọc số dư, tính ở ứng dụng, ghi lại" mất update trên engine nào, ở mức nào?
> 2. Vì sao `REPEATABLE READ` của PostgreSQL chặn lost update còn của MySQL thì không?
> 3. Một `DELETE` bị chặn rồi chạy tiếp sẽ xét điều kiện `WHERE` trên dữ liệu nào?
> 4. Write skew bị chặn ở đâu, bằng cơ chế gì?
> 5. Sau một lỗi giữa transaction, `COMMIT` ghi lại những gì?
> 6. Code retry cần bắt những mã lỗi nào?

> [!summary] TL;DR
> 1. Tên mức cô lập không phải hợp đồng hành vi. Phải biết engine đọc bằng **version** hay bằng **khoá**, và DML đọc **bản nào**.
> 2. Mặc định: PostgreSQL, Oracle, SQL Server là `READ COMMITTED`; MySQL InnoDB là `REPEATABLE READ`.
> 3. Ở mặc định, read-then-write mất update trên cả bốn.
> 4. MySQL `REPEATABLE READ` vẫn mất update và DML nhìn thấy hàng mà `SELECT` thường không thấy.
> 5. `SERIALIZABLE` thật (chặn write skew): PostgreSQL (SSI), MySQL và SQL Server (khoá). Oracle `SERIALIZABLE` là snapshot isolation.
> 6. Sau lỗi: PostgreSQL huỷ cả transaction; MySQL, Oracle và SQL Server (mặc định) thường chỉ huỷ câu lệnh, trừ deadlock ở MySQL và SQL Server.

---

## 0. Ẩn dụ và quy ước đọc bảng

Bốn kho sách cùng treo biển "đọc ổn định". Kho thứ nhất đưa bạn **bản photo chụp lúc vào** (version). Kho thứ hai **giữ sách trên tay bạn** không cho ai sửa (khoá đọc). Kho thứ ba cho xem bản photo nhưng khi bạn **sửa** thì phải sửa trên sách thật đang đổi. Biển giống nhau, trải nghiệm khác nhau.

**Nguồn của mỗi ô trong bài này:**

| Nhãn | Nghĩa |
|---|---|
| **đo** | Tôi chạy thật: PostgreSQL **16.16** và MySQL **8.0.46**, hai kết nối, ngày 2026-12-24 |
| **tài liệu** | Tài liệu chính thức nói trực tiếp. Oracle và SQL Server **không chạy được** trong môi trường viết bài |
| **suy ra** | Suy từ cơ chế đã có nguồn, tài liệu không mô tả đúng lịch này. Cần tự kiểm chứng |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hành là 19 (lab trên 16.16); MySQL có các dòng LTS 8.4 và 9.7 (lab trên 8.0.46, không chạy lại trên bản mới); Oracle AI Database 26ai; SQL Server theo trang Microsoft Learn bản `sql-server-ver17` (SQL Server 2025).

---

## 1. Hai họ cơ chế, bốn cách pha

Mọi khác biệt ở phần sau sinh ra từ ba câu hỏi.

| Câu hỏi | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| `SELECT` thường ở mức mặc định đọc gì | Snapshot theo câu lệnh | Snapshot chốt ở lần đọc đầu của transaction | Snapshot theo câu lệnh (dựng từ undo) | Khoá S, nhả sau khi đọc; nếu bật RCSI thì đọc row version |
| DML tìm hàng trên bản nào | Snapshot, rồi xét lại **hàng vừa chờ** | Bản mới nhất đã commit, có khoá | Snapshot, sửa bản current, lệch thì **chạy lại câu** | Bản hiện tại dưới U lock (RC); snapshot kèm kiểm tra xung đột (SNAPSHOT) |
| Chống ghi đè đồng thời bằng | So phiên bản và lỗi 40001 (từ RR) | Khoá (record, gap, next-key) | So SCN, lỗi ORA-08177 (SERIALIZABLE) | Khoá, hoặc lỗi 3960 (SNAPSHOT) |
| Phiên bản cũ nằm ở | Heap | Undo log | Undo segment | Version store (khi bật row versioning) |

Nguồn: PostgreSQL [P1]; MySQL [M1][M2]; Oracle [O1][O2]; SQL Server [S1].

Điểm cấu hình hay bị quên: trên SQL Server on-premises và Managed Instance, `READ_COMMITTED_SNAPSHOT` **mặc định OFF**, còn trên Azure SQL Database mặc định **ON**; `ALLOW_SNAPSHOT_ISOLATION` cũng theo cùng khác biệt đó. [S1] Cùng một ứng dụng chạy on-prem và trên Azure SQL Database có thể chặn nhau theo cách hoàn toàn khác.

Các mức mỗi engine chấp nhận:

| Mức | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| READ UNCOMMITTED | nhận, chạy như RC | có dirty read | không có | có dirty read |
| READ COMMITTED | **mặc định** | có | **mặc định** | **mặc định** |
| REPEATABLE READ | snapshot isolation | **mặc định** | không có | giữ khoá S tới cuối |
| SNAPSHOT | (chính là RR) | không có | (chính là SERIALIZABLE) | có, phải bật |
| SERIALIZABLE | SSI | RR + `SELECT` thường thành `FOR SHARE` khi autocommit tắt | snapshot isolation | key-range lock |

Nguồn: tài liệu [P1][M1][O1][S1]. `READ ONLY` của Oracle không nằm trong bảng.

---

## 2. S1 — Đọc lặp lại và chuyện người đọc có phải chờ

Lịch: A đọc số dư (100). B sửa thành 150, chưa commit. A đọc. B commit. A đọc.

| Engine, mức | A đọc khi B chưa commit | A đọc sau khi B commit | Nguồn |
|---|---|---|---|
| PostgreSQL RC | 100, không chờ | 150 | đo |
| PostgreSQL RR / SER | 100 | 100 | đo |
| MySQL RC | 100, không chờ | 150 | đo |
| MySQL RR | 100 | 100 | đo |
| MySQL SER | **B bị chặn**, lỗi 1205 sau 50 s | 100 | đo |
| Oracle RC | 100 | 150 | tài liệu |
| Oracle SER | 100 | 100 | tài liệu |
| SQL Server RC khoá | **A chờ** B | 150 | tài liệu |
| SQL Server RCSI | 100 | 150 | tài liệu |
| SQL Server SNAPSHOT | 100 | 100 | tài liệu |
| SQL Server RR / SER | B bị chặn ngay khi UPDATE | 100 | suy ra |

Hàng MySQL SERIALIZABLE đáng chú ý: lượt đọc đầu của A đã đặt khoá S, nên `UPDATE` của B đứng chờ hết `innodb_lock_wait_timeout`. "Đọc không chặn ghi" không còn đúng ở mức này. SQL Server RC khoá thì ngược chiều: người **đọc** chờ người ghi, vì khoá S không tương thích với X. [S1]

---

## 3. S2 — Read-then-write: lost update

Lịch: A và B cùng đọc 100. A ghi 90. B ghi 80 (giá trị tính sẵn ở ứng dụng). A commit, B commit.

![[Database-Mastery/assets/dbm-rel-x-01-read-then-write.svg]]

| Engine, mức | Chuyện xảy ra | Số cuối | Nguồn |
|---|---|---|---|
| PostgreSQL RC | B chờ, rồi ghi đè | 80 | đo |
| PostgreSQL RR / SER | B chờ, rồi `40001 could not serialize access due to concurrent update` | 90 | đo |
| MySQL RC | B chờ, rồi ghi đè | 80 | đo |
| MySQL RR | B chờ, rồi ghi đè | **80** | đo |
| MySQL SER | A chờ khoá S của B; B `UPDATE` thì deadlock 1213, B bị rollback | 90 | đo |
| Oracle RC | Ghi đè (tài liệu có ví dụ lost update) | 80 | tài liệu |
| Oracle SER | B nhận ORA-08177 | 90 | tài liệu |
| SQL Server RC (khoá hoặc RCSI) | B chờ X lock rồi ghi đè | 80 | suy ra |
| SQL Server RR / SER | Cả hai giữ S, cả hai đòi X: conversion deadlock 1205 | 90 | suy ra (tài liệu mô tả kiểu deadlock này) |
| SQL Server SNAPSHOT | B nhận 3960 update conflict | 90 | tài liệu |

**Vì sao MySQL RR khác PostgreSQL RR?** PostgreSQL ở RR gặp một hàng đã bị transaction khác sửa và commit sau snapshot của mình thì huỷ. [P1] InnoDB không có phép kiểm tra đó: `UPDATE` luôn làm việc trên bản mới nhất đã commit, còn snapshot chỉ phục vụ `SELECT` không khoá. [M2] Giá trị 100 mà B đã đọc không được so với gì cả.

**Ba cách viết đúng trên cả bốn engine:**

```sql
-- (1) Để database tính: an toàn ở RC trên mọi engine
UPDATE acct SET bal = bal - 20 WHERE id = 1 AND bal >= 20;

-- (2) Optimistic: cột version, kiểm tra số hàng bị ảnh hưởng
UPDATE acct SET bal = :new, version = version + 1 WHERE id = 1 AND version = :seen;

-- (3) Pessimistic: khoá ngay từ lúc đọc
SELECT bal FROM acct WHERE id = 1 FOR UPDATE;              -- PostgreSQL, MySQL, Oracle
SELECT bal FROM acct WITH (UPDLOCK, ROWLOCK) WHERE id = 1; -- SQL Server
```

Kết quả đo cho (1): ở RC, PostgreSQL và MySQL ra 70 (cả hai phép trừ được giữ). Ở RR, PostgreSQL **vẫn** báo 40001 dù phép tính tương đối là an toàn, còn MySQL RR ra 70. Kết quả đo cho (3): ở RC, B chờ rồi đọc được 90 trên cả hai engine; ở RR, PostgreSQL báo 40001 ngay tại `SELECT … FOR UPDATE` của B, còn MySQL RR trả về 90, **không phải** 100 của snapshot.

---

## 4. S4 — Write skew

Lịch: ca trực có hai bác sĩ. A và B cùng đếm thấy 2 người trực; A tắt trực hàng 1, B tắt trực hàng 2; cùng commit. Bất biến "còn ít nhất một người" là thứ cần bảo vệ.

| Engine, mức | Kết quả | Còn người trực? | Nguồn |
|---|---|---|---|
| PostgreSQL RC / RR | cả hai commit | **không** | đo |
| PostgreSQL SER | B nhận `40001 … read/write dependencies` **lúc COMMIT** | có | đo |
| MySQL RC / RR | cả hai commit | **không** | đo |
| MySQL SER | A chờ; B deadlock 1213 | có | đo |
| Oracle RC | cả hai commit | **không** | suy ra |
| Oracle SER | cả hai commit | **không** | tài liệu (ví dụ tương đương của Tom Kyte [O4]) |
| SQL Server RC, RCSI, SNAPSHOT | cả hai commit | **không** | suy ra |
| SQL Server RR / SER | khoá S giữ tới cuối, hai `UPDATE` chờ chéo: deadlock | có | suy ra |

Ba cơ chế chặn khác nhau về chi phí và thời điểm báo lỗi:

- **PostgreSQL SSI** không chặn ai; theo dõi phụ thuộc đọc-ghi bằng `SIReadLock` và huỷ một bên, có thể tận lúc commit. [P1] Ứng dụng phải sẵn sàng nhận lỗi **ở `commit()`**, tức với Spring là ở ranh giới proxy `@Transactional`, không phải ở dòng repository.
- **MySQL SERIALIZABLE** biến lượt đọc thành khoá S trên dải đã quét, nên xung đột hiện ra thành chờ rồi deadlock. [M1]
- **SQL Server SERIALIZABLE** khoá cả dải khoá index (key-range); nếu truy vấn không có index phù hợp thì phạm vi khoá rộng hơn. [S1] Lưu ý: trong kịch bản hai hàng sẵn có ở trên, SQL Server `REPEATABLE READ` cũng chặn được vì giữ khoá `S` tới cuối nên deadlock khi hai bên cùng `UPDATE`; nhưng `RR` không đặt key-range lock nên vẫn cho phép *insert-based write skew* (phantom, xem mục 6), muốn chặn write skew tổng quát vẫn cần `SERIALIZABLE`. [S1]

Trong lab PostgreSQL, bảng chỉ có hai hàng nên SSI có thể dùng predicate lock ở mức page hay cả bảng; trên bảng lớn, độ mịn này ảnh hưởng tới số lần huỷ nhầm. ◇

---

## 5. S5 — `DELETE` chờ sau `UPDATE`: xét điều kiện trên bản nào

Lịch (ví dụ quen thuộc của tài liệu PostgreSQL): bảng `web` có `(id 1, hits 9)` và `(id 2, hits 10)`. A chạy `UPDATE web SET hits = hits + 1`. B chạy `DELETE FROM web WHERE hits = 10` và bị chặn. A commit.

![[Database-Mastery/assets/dbm-rel-x-01-vi-tu-sau-khi-cho.svg]]

Kết quả đo: PostgreSQL RC xoá **0 hàng**; MySQL RC, RR và cả SERIALIZABLE xoá **1 hàng** (id 1, hàng trước đó mang 9). PostgreSQL RR và SER báo 40001.

Trước và sau `UPDATE` của A, lúc nào bảng cũng có đúng một hàng `hits = 10`. PostgreSQL vẫn không xoá gì: snapshot của B chọn id 2 (10), B chờ nó, xét lại **chỉ hàng đó** trên bản mới (11), thấy không khớp; id 1 không bao giờ được xét lại vì theo snapshot nó là 9. [P1]

Với Oracle (suy ra từ cơ chế restart [O3]): cột trong `WHERE` của hàng phải sửa đã đổi, câu lệnh rollback phần đã làm và chạy lại với snapshot mới, khi đó id 1 là 10 nên bị xoá. Với SQL Server RC không bật optimized locking (suy ra): lượt quét đặt U lock từng hàng, chờ rồi đọc giá trị hiện tại [S1], nên gặp id 1 đã là 10 và xoá.

Bài học: **một câu DML ở READ COMMITTED không nhất thiết hành xử như thể chạy trên một snapshot duy nhất**. Job dạng "xoá hàng đúng bằng ngưỡng" hay "lấy các hàng đang `NEW`" cần được thiết kế để chạy lặp lại được.

---

## 6. S6 — Phantom rồi `UPDATE`

Lịch: A đếm đơn của khách 7 (2). B chèn đơn thứ ba và commit. A đếm lại, rồi `UPDATE … WHERE cust = 7`, rồi đọc.

| Engine, mức | Đếm lại | `UPDATE` sửa | `SELECT` sau đó | Nguồn |
|---|---|---|---|---|
| PostgreSQL RC | 3 | 3 | 3 hàng | đo |
| PostgreSQL RR / SER | 2 | 2 | 2 hàng | đo |
| MySQL RC | 3 | 3 | 3 hàng | đo |
| MySQL RR | 2 | **3** | **3 hàng** | đo |
| MySQL SER | B bị chặn (1205) | 2 | 2 hàng | đo |
| Oracle RC | 3 | 3 | 3 hàng | suy ra |
| Oracle SER | 2 | 2 | 2 hàng | suy ra |
| SQL Server RC, RCSI | 3 | 3 | 3 hàng | suy ra |
| SQL Server RR | 3 (khoá hàng cũ không chặn chèn) | 3 | 3 hàng | suy ra |
| SQL Server SNAPSHOT | 2 | 2 | 2 hàng | suy ra |
| SQL Server SER | B bị chặn bởi key-range lock | 2 | 2 hàng | suy ra |

MySQL RR là hàng duy nhất mà con số `UPDATE` không khớp với `SELECT` ngay trước đó: hàng mới do B chèn bị sửa, mang `DB_TRX_ID` của A, rồi trở nên nhìn thấy được. Chi tiết cơ chế và cách chặn bằng locking read ở [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]].

Lưu ý `REPEATABLE READ` của SQL Server vẫn cho phantom [S1], đúng như định nghĩa tối thiểu của chuẩn, trong khi PostgreSQL chặn luôn phantom ở mức cùng tên.

---

## 7. Những vấn đề hóc búa

### 7.1 Sau lỗi, transaction còn sống hay không

**Hiện tượng.** Code batch bắt lỗi trùng khoá rồi đi tiếp. Trên MySQL chạy tốt, chuyển sang PostgreSQL thì mọi câu sau đó đều lỗi.

**Cơ chế và đo.** Lịch: `UPDATE` hàng 1 thành 111; `INSERT` trùng khoá; `UPDATE` hàng 2 thành 222; `COMMIT`.

| Engine | Câu sau lỗi | `COMMIT` ghi gì | Nguồn |
|---|---|---|---|
| PostgreSQL | `25P02 current transaction is aborted` | trả tag `ROLLBACK`, **không ghi gì** | đo |
| MySQL | chạy bình thường (lỗi 1062) | cả 111 và 222 | đo |
| Oracle | chạy bình thường (rollback mức câu lệnh) | cả hai | tài liệu |
| SQL Server, `XACT_ABORT OFF` (mặc định ngoài trigger) | thường chạy tiếp, tuỳ độ nặng của lỗi | cả hai | tài liệu [S2] |
| SQL Server, `XACT_ABORT ON` | transaction bị huỷ | không gì | tài liệu [S2] |

Cái bẫy của PostgreSQL: `COMMIT` **không ném lỗi**; nó trả về `ROLLBACK`. Driver hay framework không kiểm tra command tag có thể tưởng đã ghi. ◇

**Xử lý.** Đừng dựa vào "bắt lỗi rồi đi tiếp". Dùng `SAVEPOINT` quanh thao tác có thể lỗi, hoặc dùng upsert (`ON CONFLICT`, `ON DUPLICATE KEY UPDATE`, `MERGE` kèm khoá phù hợp). Trên SQL Server, bật `SET XACT_ABORT ON` và kiểm tra `XACT_STATE()` trong `CATCH`. ◇

### 7.2 Timeout và deadlock huỷ những gì

**Hiện tượng.** Ứng dụng nhận lỗi chờ khoá, bắt lại, rồi commit; dữ liệu cuối chỉ có một nửa công việc.

| Tình huống | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Hết giờ chờ khoá | `55P03` (khi đặt `lock_timeout`); transaction aborted (đo) | `1205`; **chỉ câu lệnh** bị huỷ, hàng đã sửa trước đó vẫn commit được (đo, `innodb_rollback_on_timeout=0`) | `ORA-30006` hoặc `ORA-00054` tuỳ cú pháp `WAIT`/`NOWAIT`; mức câu lệnh ◇ | `1222`; mặc định chờ vô hạn [S1]; huỷ câu lệnh ◇ |
| Deadlock | `40P01`, transaction aborted [P2] | `1213`, rollback **cả transaction** [M3] | `ORA-00060`, rollback **một câu lệnh** [O1] | `1205`, batch dừng, rollback **cả transaction** [S3] |

Lab MySQL: B sửa hàng 2 thành 55, rồi câu sửa hàng 1 bị 1205; `COMMIT` thành công và **55 được ghi**. PostgreSQL với cùng lịch: không gì được ghi.

Oracle là trường hợp dễ bị bỏ sót nhất: sau `ORA-00060` transaction **vẫn đang giữ khoá** của các câu trước; bên kia vẫn chờ cho tới khi bạn rollback. Tài liệu khuyên thường nên rollback tường minh. [O1]

**Xử lý.** Quy tắc chung an toàn trên cả bốn: gặp bất kỳ lỗi đồng thời nào thì `ROLLBACK` rồi chạy lại **toàn bộ** transaction.

### 7.3 Optimized locking đổi câu trả lời ngay trong một engine

**Hiện tượng.** Cùng SQL Server 2025 hoặc Azure SQL, hai database cho hành vi khác nhau với cùng lịch S5.

**Cơ chế.** Khi bật optimized locking (yêu cầu accelerated database recovery), RC chỉ giữ một khoá TID tới cuối transaction; với *lock after qualification*, điều kiện được xét trên **bản commit mới nhất mà không lấy khoá**, và câu lệnh chỉ chờ nếu hàng đạt điều kiện. [S1] Ở S5, B có thể thấy id 1 còn là 9 (bản đã commit), không chờ ở đó, mà chờ ở id 2. Kết quả cuối phụ thuộc việc xử lý và thử lại xung đột bên trong engine; tài liệu tôi đọc không đủ để khẳng định, nên tôi **không ghi đáp án**.

**Phát hiện.** `SELECT name, is_read_committed_snapshot_on, snapshot_isolation_state_desc FROM sys.databases;` ◇ và kiểm tra thuộc tính optimized locking của database trước khi suy luận hành vi.

**Xử lý.** Ghi ba cờ đó vào tài liệu môi trường; test tích hợp phải chạy trên database có cùng cờ với production.

### 7.4 Chuyển engine: đừng ánh xạ tên sang tên

**Hiện tượng.** Migration giữ nguyên `@Transactional(isolation = REPEATABLE_READ)` và nhận bug mới.

| Ý định của code | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Snapshot ổn định để báo cáo | RR | RR (chỉ `SELECT` thường) | `READ ONLY` hoặc SER | SNAPSHOT |
| Chặn lost update tự động | RR | **không có**; dùng `FOR UPDATE` hoặc version | SER | SNAPSHOT (hoặc RR, qua deadlock) |
| Bất biến nhiều hàng | SER + retry | SER, hoặc khoá tường minh | **khoá tường minh hoặc constraint** | SER, hoặc khoá tường minh |

Khi JDBC xin một mức mà Oracle không có (`REPEATABLE_READ`, `READ_UNCOMMITTED`), driver không hạ cấp giúp bạn một cách an toàn; hãy coi đó là lỗi cấu hình. ◇

### 7.5 Retry đúng ở tầng ứng dụng

**Hiện tượng.** Retry đặt quanh một câu lệnh, hoặc đặt bên trong `@Transactional`, nên chạy lại trên transaction đã hỏng.

**Cơ chế.** Ở PostgreSQL transaction đã aborted; ở MySQL sau 1213 transaction đã bị rollback nên câu kế tiếp chạy trong transaction **mới** (với autocommit tắt), ghi một nửa công việc.

**Mã cần bắt:**

| Engine | Nên thử lại |
|---|---|
| PostgreSQL | SQLSTATE `40001`, `40P01` |
| MySQL | `1213`; `1205` sau khi tự rollback |
| Oracle | `ORA-08177`, `ORA-00060` (rollback trước) |
| SQL Server | `1205`, `3960` |

**Xử lý.** Retry bọc **ngoài** ranh giới transaction, có backoff ngẫu nhiên, giới hạn số lần, và thao tác phải idempotent. Microsoft gợi ý chờ ngẫu nhiên khoảng 1 đến 3 giây trước khi gửi lại sau 1205. [S3]

---

## 8. Lab tự chạy

> [!info] Đã chạy: PostgreSQL 16.16, MySQL 8.0.46. Chưa chạy: Oracle, SQL Server
> Script Python mở hai kết nối, mỗi phiên một thread; câu lệnh chưa trả về sau 0,8 s được ghi là "chờ".

```sql
-- Chuẩn bị (chạy được trên cả bốn engine; Oracle chèn từng hàng)
CREATE TABLE acct (id INT PRIMARY KEY, bal INT);
INSERT INTO acct VALUES (1,100); INSERT INTO acct VALUES (2,100);
CREATE TABLE web (id INT PRIMARY KEY, hits INT);
INSERT INTO web VALUES (1,9); INSERT INTO web VALUES (2,10);

-- S5, hai cửa sổ                          
-- A: UPDATE web SET hits = hits + 1;
-- B: DELETE FROM web WHERE hits = 10;     -- chờ
-- A: COMMIT;
-- B: SELECT * FROM web ORDER BY id; COMMIT;
```

Cách mở transaction theo engine:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;                                  -- PostgreSQL
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; BEGIN;         -- MySQL
ALTER SESSION SET ISOLATION_LEVEL = SERIALIZABLE;                       -- Oracle (câu DML đầu mở transaction)
SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRANSACTION;            -- SQL Server (cần ALLOW_SNAPSHOT_ISOLATION ON)
```

Nếu bạn chạy được Oracle Free hoặc SQL Server Developer, hãy điền lại mọi ô **suy ra** ở trên; đó là phần kém chắc nhất của bài.

---

## 9. Hiểu lầm thường gặp

> [!question]- "REPEATABLE READ ở đâu cũng chặn lost update?"
> MySQL không. Lab: hai phiên ghi 90 rồi 80, số cuối 80.

> [!question]- "Snapshot nghĩa là mọi câu lệnh trong transaction thấy cùng dữ liệu?"
> Ở MySQL RR chỉ `SELECT` không khoá dùng snapshot; DML và locking read đọc bản mới nhất. [M2]

> [!question]- "SERIALIZABLE ở đâu cũng là tuần tự hoá được?"
> Oracle SERIALIZABLE là snapshot isolation và để lọt write skew. [O4]

> [!question]- "Bị lỗi một câu thì transaction tự huỷ?"
> Chỉ PostgreSQL làm thế với mọi lỗi. Ba engine còn lại thường cho đi tiếp.

> [!question]- "SQL Server là database khoá nên người đọc luôn chờ?"
> Tuỳ `READ_COMMITTED_SNAPSHOT`. [S1]

> [!question]- Tự kiểm tra 1. A và B cùng `UPDATE acct SET bal = bal - 10 WHERE id = 1` ở RR. Số cuối trên PostgreSQL và MySQL?
> PostgreSQL: B nhận 40001, số cuối 90 nếu không retry. MySQL: cả hai thành công, 80.

> [!question]- Tự kiểm tra 2. Vì sao S5 trên PostgreSQL RC xoá 0 hàng dù luôn có một hàng `hits = 10`?
> Tập hàng được chọn theo snapshot; chỉ hàng phải chờ được xét lại trên bản mới.

> [!question]- Tự kiểm tra 3. Nhận `ORA-00060`, bạn làm gì trước khi retry?
> Rollback cả transaction, vì Oracle chỉ huỷ một câu lệnh và khoá cũ còn nguyên.

---

## 10. Checklist

- [ ] Ghi rõ engine, mức cô lập mặc định và (với SQL Server) ba cờ row versioning của từng môi trường.
- [ ] Mọi luồng read-then-write dùng update tương đối, version hoặc `FOR UPDATE`/`UPDLOCK`.
- [ ] Bất biến nhiều hàng có khoá tường minh, constraint, hoặc SERIALIZABLE thật kèm retry.
- [ ] Retry bọc ngoài transaction và bắt đúng mã lỗi của engine.
- [ ] Không "nuốt" exception rồi commit.
- [ ] Khi migrate, viết lại test đồng thời cho từng lịch quan trọng; đừng tin tên mức cô lập.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Hành vi RC, RR, SER của PostgreSQL; SSI; 40001 | P1 |
| Deadlock PostgreSQL | P2 |
| Mức cô lập InnoDB; snapshot không áp cho DML; rollback khi deadlock | M1, M2, M3 |
| Isolation, statement-level rollback khi deadlock, ORA-08177, ví dụ lost update của Oracle | O1, O2 |
| Statement restart | O3 |
| SERIALIZABLE Oracle không tương đương tuần tự | O4 |
| Mức cô lập, RCSI/SNAPSHOT và mặc định, 3960, key-range, U lock, optimized locking, lock timeout mặc định | S1 |
| `XACT_ABORT` | S2 |
| Deadlock monitor, nạn nhân, 1205, rollback | S3 |
| Mọi ô "đo" | Lab của tác giả, 2026-12-24 |

- **P1** — https://www.postgresql.org/docs/current/transaction-iso.html
- **P2** — https://www.postgresql.org/docs/current/explicit-locking.html
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html
- **M2** — https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html
- **M3** — https://dev.mysql.com/doc/refman/8.4/en/innodb-deadlock-detection.html
- **O1** — https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **O2** — https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/transactions.html
- **O3** — https://asktom.oracle.com/Misc/part-ii-seeing-restart.html
- **O4** — https://blogs.oracle.com/connect/on-transaction-isolation-levels
- **S1** — https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide
- **S2** — https://learn.microsoft.com/sql/t-sql/statements/set-xact-abort-transact-sql
- **S3** — https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-deadlocks-guide?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle và SQL Server **không được chạy**; các ô "suy ra" là suy luận của tôi. (2) M1–M3, O2, O3, O4, P1, P2 được dẫn theo các bài trước trong series và kết quả tìm kiếm; trong phiên viết bài này tôi chỉ mở lại O1 và S1–S3. (3) Lab chạy trên 16.16 và 8.0.46, không phải bản mới nhất. (4) ◇ (kiến thức nền chưa đối chiếu): độ mịn predicate lock của SSI; hành vi driver với tag `ROLLBACK`; `XACT_STATE`; mã lỗi hết giờ chờ khoá của Oracle và phạm vi rollback của Oracle/SQL Server khi hết giờ; hành vi JDBC khi xin mức Oracle không có; truy vấn `sys.databases`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock|REL-X-02 Khoá trên bốn engine: hạt khoá, escalation, deadlock]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock|REL-X-02 Khoá trên bốn engine: hạt khoá, escalation, deadlock]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
