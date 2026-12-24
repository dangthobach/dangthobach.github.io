---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, transaction, retry, idempotency, timeout, optimistic-lock, spring, learning]
aliases: [Ranh giới transaction ở ứng dụng, Retry và idempotency, Optimistic locking, Transaction boundary]
---

# L3-04 — Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock

> **Bài này dành cho ai?** Bạn dùng `@Transactional` hằng ngày và hiểu isolation, nhưng muốn trả lời chắc chắn: thử lại có ghi hai lần không, giao dịch thật sự bắt đầu và kết thúc ở đâu, và khi mất kết nối lúc commit thì làm gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Anomaly và thuật toán đồng thời ở [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi]]; upsert ở [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert]]; timeout phía driver ở [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Lỗi nào nên thử lại, và phải thử lại **cái gì**?
> 2. Vì sao "đọc rồi ghi" mất cập nhật dù đã nằm trong transaction?
> 3. Optimistic lock hay `FOR UPDATE` khi một hàng nóng?
> 4. Idempotency key phải lưu ở đâu để không có kẽ hở?
> 5. Mất kết nối đúng lúc `COMMIT`: biết kết quả bằng cách nào?
> 6. `@Transactional` có thể "không làm gì" trong những trường hợp nào?

> [!summary] TL;DR
> 1. Giao dịch bao **một quyết định nghiệp vụ**: đọc, quyết định, ghi; không bao lời gọi mạng ra ngoài.
> 2. Retry phải chạy lại **cả giao dịch**, ngoài ranh giới của nó, ở đúng một tầng, có giới hạn và jitter.
> 3. Retry chỉ an toàn khi thao tác **idempotent**; dùng `UNIQUE` trong cùng giao dịch với tác động.
> 4. Kết quả `COMMIT` có thể **không xác định**; phải có cách tra lại.
> 5. Các timeout ở mục 6 của PostgreSQL mặc định đều tắt; phải đặt.

---

## 0. Ẩn dụ: phiếu chuyển khoản có số

Giao dịch viên đọc số dư, quyết định, ghi sổ. Nếu chuông reo giữa chừng và họ làm lại, phải đọc lại số dư chứ không dùng con số đã nhớ. Khách nộp lại phiếu vì tưởng chưa nhận: số phiếu cho biết đã làm rồi, và trả lại đúng biên lai cũ.

---

## 1. Đặt ranh giới ở đâu

Một giao dịch nên bao trọn thứ cần **nguyên tử và nhất quán với nhau**, không hơn:

- **Quá hẹp:** đọc ở giao dịch này, ghi ở giao dịch kia; quyết định dựa trên dữ liệu đã cũ.
- **Quá rộng:** giữ kết nối, row lock và snapshot trong lúc gọi HTTP, chờ người dùng, xử lý file.

![[Database-Mastery/assets/dbm-l3-04-01-retry-va-ranh-gioi.svg]]

Quy tắc: tác động ra ngoài database (mail, gọi API, publish) không rollback được. Ghi **ý định** vào outbox trong giao dịch rồi gửi sau commit ([[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat]], [[Microservices-Patterns/Transactional-Outbox]]).

### 1.1 Cạm bẫy của `@Transactional`

| Hiện tượng | Cơ chế |
|---|---|
| Method có annotation nhưng không có giao dịch | Proxy mode mặc định chỉ chặn lời gọi từ ngoài qua proxy; tự gọi trong cùng object không mở giao dịch [T1] |
| Ném checked exception mà dữ liệu vẫn commit | Mặc định chỉ rollback với `RuntimeException` và `Error`; đổi bằng `rollbackFor` [T2] |
| Bắt exception rồi vẫn nhận `UnexpectedRollbackException` | Scope trong (`REQUIRED`) đã đánh dấu rollback-only; scope ngoài commit thì bị báo lỗi [T3] |
| Pool cạn khi tải cao | `REQUIRES_NEW` lấy thêm một kết nối trong khi vẫn giữ kết nối ngoài; tài liệu cảnh báo có thể dẫn tới cạn pool và deadlock [T3] |

---

## 2. Lỗi nào thử lại, thử lại cái gì

Theo tài liệu PostgreSQL: `40001` (serialization failure) phải thử lại; `40P01` (deadlock) nên thử lại; `23505`, `23P01` chỉ đôi khi, vì có thể là lỗi bền. Phải chạy lại **toàn bộ giao dịch**, gồm cả logic chọn câu lệnh và giá trị; không có bảo đảm lần thử nào sẽ thành công. [T4]

| Loại lỗi | Ví dụ | Xử lý |
|---|---|---|
| Xung đột đồng thời | 40001, 40P01 | rollback, backoff, chạy lại cả giao dịch |
| Hết hạn chờ khoá | 55P03 | thử lại có giới hạn, hoặc báo "đang bận" |
| Câu lệnh bị huỷ | 57014 | thường không thử lại ngay; tải đang cao |
| Vi phạm ràng buộc, lỗi nghiệp vụ | 23503, 23514 | không thử lại |
| Mất kết nối | nhóm 08 | **kết quả chưa biết** (mục 5) |

Retry nhân tải: một chuỗi gọi năm tầng, mỗi tầng thử ba lần có thể đẩy tải database lên 243 lần khi có sự cố. Vì vậy chỉ retry ở **một** tầng, giới hạn số lần, dùng backoff có trần và **jitter**, và chỉ retry thao tác idempotent. [T5]

```java
// Mẫu Java (chưa chạy): retry bao NGOÀI giao dịch
<T> T withRetry(Supplier<T> attempt) {
  for (int k = 1; ; k++) {
    try {
      return txTemplate.execute(s -> attempt.get());   // mỗi lần một giao dịch mới
    } catch (PessimisticLockingFailureException | OptimisticLockingFailureException e) {
      if (k == 5) throw e;
      sleep(ThreadLocalRandom.current().nextLong(Math.min(100, 2L << k)));
    }
  }
}
```

Nếu dùng annotation retry, advice retry phải nằm **ngoài** advice transaction. Với cấu hình mặc định điều này đúng: `@EnableTransactionManagement` có `order` là `LOWEST_PRECEDENCE` [S1], còn `@EnableRetry` (spring-retry) và `@EnableResilientMethods` (Spring Framework) là `LOWEST_PRECEDENCE - 1`, tức ưu tiên cao hơn [S2]. Đổi `order` thì phải kiểm lại bằng test.

---

## 3. Lost update và ba cách chống

Ở `READ COMMITTED`, hai giao dịch cùng đọc `bal=10`, cùng ghi `11`. Transaction không tự ngăn việc đó.

**Lab (đã chạy).** PostgreSQL 16.16, `psycopg` 3.3.11, 16 thread × 25 lần cộng 1 vào **một** hàng (kỳ vọng 400), mỗi lần "nghĩ" 1 ms giữa đọc và ghi (bản atomic không cần):

| Cách | Số dư cuối | Số lần phải làm lại | Thời gian |
|---|---|---|---|
| đọc rồi ghi (naive) | **33** | 0 | 0,21 s |
| `UPDATE ... SET bal = bal + 1` | 400 | 0 | 0,17 s |
| `SELECT ... FOR UPDATE` | 400 | 0 | 0,71 s |
| optimistic (`version`), retry ngay | 400 | **4 043** | 1,12 s |
| optimistic, backoff + jitter | 400 | 279 | 0,80 s |
| `SERIALIZABLE` + retry có jitter | 400 | 248 | 0,79 s |

(Một lần chạy, 2 CPU; so tỷ lệ, đừng so tuyệt đối.)

```sql
-- optimistic
SELECT bal, version FROM acc WHERE id = 1;
UPDATE acc SET bal = :bal + 1, version = :v + 1 WHERE id = 1 AND version = :v;  -- 0 hàng = xung đột
```

Đọc bảng:

1. **Nếu phép tính viết được thành một câu `UPDATE`**, đó là lựa chọn rẻ nhất; thêm điều kiện (`WHERE bal >= :amt`) để giữ invariant.
2. **Hàng nóng + optimistic** lãng phí công: 4 043 lần làm lại cho 400 thay đổi khi không backoff.
3. **Optimistic hợp** khi xung đột hiếm, hoặc khoảng giữa đọc và ghi kéo qua nhiều request (người dùng sửa form): giữ `version` thay vì giữ khoá.
4. **Invariant trên nhiều hàng** (write skew) không được `version` của từng hàng bảo vệ; cần ràng buộc, khoá hàng cha, hoặc `SERIALIZABLE`.

JPA `@Version` cài cùng ý tưởng: Hibernate thêm `version` vào `WHERE` [H1] và ném `StaleObjectStateException` khi số hàng sửa không khớp [H2]. Bulk update mặc định không đụng cột `@Version`; muốn tăng thì tự viết trong `SET`, hoặc dùng `update versioned` của HQL (không có trong JPQL) [H3]. SQL native cũng phải tự lo.

### 3.1 Version xuyên qua nhiều request

Người dùng mở form lúc 9:00 và bấm lưu lúc 9:05. Không giao dịch nào nên sống năm phút, nên `version` phải đi theo dữ liệu ra tới client:

1. Đường đọc trả về dữ liệu kèm `version` (trong body, hoặc dưới dạng `ETag`).
2. Đường ghi nhận lại `version` đó (hoặc header `If-Match`) và đưa vào mệnh đề `WHERE`.
3. Sửa 0 hàng thì trả lỗi xung đột để người dùng tải lại và hợp nhất: `412 Precondition Failed` khi điều kiện `If-Match` không thoả [R1]; nếu version nằm trong body thì `409 Conflict` là lựa chọn thiết kế thường gặp.

Ở trường hợp này **không** được tự động retry: chạy lại với `version` mới nghĩa là ghi đè thay đổi của người khác, đúng điều ta muốn ngăn. Retry tự động chỉ hợp lệ khi chương trình có thể tính lại quyết định từ dữ liệu mới.

---

## 4. Idempotency key

Retry của client, của gateway, hay người dùng bấm hai lần đều tạo cùng một ý định nhiều lần. Cách Stripe mô tả: client sinh khoá; server lưu status và body của lần đầu (kể cả lỗi 500 ở API v1) và trả lại cho các lần sau; so tham số với lần đầu và báo lỗi nếu khác; khoá bị dọn sau tối thiểu 24 giờ, sau đó được coi là request mới. [T6]

Lược đồ tối thiểu và thứ tự đúng:

```sql
CREATE TABLE idem(key text PRIMARY KEY, req_hash text, response text,
                  created_at timestamptz DEFAULT now());
BEGIN;
INSERT INTO idem(key, req_hash) VALUES (:k, :h) ON CONFLICT DO NOTHING RETURNING key;
-- có hàng: ta là người đầu tiên
INSERT INTO payments(key, amount) VALUES (:k, 100) RETURNING id;
UPDATE idem SET response = :resp WHERE key = :k;
COMMIT;
-- không có hàng: SELECT req_hash, response; khác hash -> lỗi; giống -> trả response cũ
```

**Lab (đã chạy).** 5 thread gửi cùng một khoá, người đầu giữ giao dịch thêm 200 ms: kết quả `new 1` và bốn `replay payment 1`, bảng `payments` có đúng **1** hàng.

![[Database-Mastery/assets/dbm-l3-04-02-idempotency-key.svg]]

Ba điểm dễ sai:

- Khoá và tác động phải **cùng một giao dịch**. Lưu khoá ở Redis rồi ghi database là ghi kép: crash giữa chừng để lại "đã làm" mà chưa làm, hoặc ngược lại.
- Khoá phải có **phạm vi** (tenant, endpoint) để hai khách không đụng nhau.
- Ở isolation cao hơn `READ COMMITTED`, người đến sau có thể nhận lỗi serialization thay vì thấy hàng; vòng retry phải xử lý. Lab (PostgreSQL 16.16): `ON CONFLICT DO NOTHING` chờ người đầu commit, sau đó trả 0 hàng ở `READ COMMITTED`, nhưng ném `40001` ở `REPEATABLE READ` và `SERIALIZABLE`.

---

## 5. Commit không xác định

Gửi `COMMIT`, đứt mạng: server có thể đã commit hoặc chưa.

Hai cách giải:

1. **Tra bằng khoá nghiệp vụ / idempotency key.** Đơn giản và đúng trên mọi database.
2. **`pg_xact_status(xid8)`** của PostgreSQL trả `in progress`, `committed`, `aborted`, hoặc `NULL` khi đã quá cũ; tài liệu nêu đúng tình huống mất kết nối lúc commit. Phải lấy `pg_current_xact_id()` **trước** khi commit. [T7]

**Lab (đã chạy).**

```text
C truoc commit  -> pg_xact_status = in progress
C sau commit    -> pg_xact_status = committed
```

`in progress` sau khi mất kết nối nghĩa là chờ rồi hỏi lại, không được thử lại ngay. Sau failover sang standby bất đồng bộ, giao dịch đã báo thành công vẫn có thể mất; đó là bài toán RPO, không giải được ở tầng ứng dụng ([[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]]).

---

## 6. Thời hạn

| Tham số PostgreSQL | Cắt cái gì | Mặc định [T8] |
|---|---|---|
| `lock_timeout` | mỗi lần chờ lấy khoá | 0 (tắt) |
| `statement_timeout` | mỗi câu lệnh | 0 |
| `idle_in_transaction_session_timeout` | session ngồi không trong giao dịch mở | 0 |
| `transaction_timeout` | tổng tuổi giao dịch | 0 |

Tài liệu khuyên không đặt `statement_timeout`, `lock_timeout`, `transaction_timeout` chung trong `postgresql.conf` vì ảnh hưởng mọi session; đặt theo role hoặc theo giao dịch. `lock_timeout` bằng hoặc lớn hơn `statement_timeout` thì vô nghĩa. [T8]

```sql
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '2s';
-- nghiệp vụ
COMMIT;
```

**Lab (đã chạy).** Một session giữ `FOR UPDATE`, session kia `lock_timeout='500ms'`: nhận `55P03` sau 0,5 s.

`@Transactional(timeout = 3)` của Spring là thời hạn ở phía ứng dụng: thời gian còn lại được đặt làm query timeout cho statement đi qua `JdbcTemplate`/`DataSourceUtils` [S3], còn với JPA/Hibernate thì đặt lên transaction của session [S4]. Statement tạo thẳng từ `Connection` thô không được áp; nó không thay cho chốt chặn phía server.

---

## 7. Những vấn đề hóc búa

Các vấn đề dưới dùng lại lab ở mục 3–6.

### 7.1 Retry trong giao dịch đã hỏng

**Hiện tượng.** Vòng retry đặt bên trong `@Transactional`; lần thử hai nhận `current transaction is aborted` (25P02) hoặc đọc lại đúng dữ liệu cũ. **Cơ chế.** PostgreSQL đánh dấu giao dịch lỗi; ở `REPEATABLE READ`/`SERIALIZABLE`, snapshot không đổi trong cùng giao dịch. **Xử lý.** Retry ở ngoài; nếu chỉ muốn thử lại một đoạn nhỏ thì dùng savepoint, nhưng savepoint không cấp snapshot mới. Lab (16.16): lệnh sau lỗi nhận `25P02`; ở `REPEATABLE READ` và `SERIALIZABLE`, `ROLLBACK TO SAVEPOINT` rồi đọc lại vẫn thấy giá trị cũ dù session khác đã commit. **Phát hiện.** Đếm `25P02` trong log.

### 7.2 Persistence context giữ dữ liệu cũ

**Hiện tượng.** Retry "thành công" nhưng ghi đè thay đổi của người khác. **Cơ chế.** Entity được giữ lại giữa các lần thử (biến ngoài closure, hoặc open session in view), không đọc lại từ database. **Xử lý.** Truyền **id và lệnh** vào vòng retry, không truyền entity; mỗi lần thử `find` lại. Xem [[concepts/hibernate-entity-state-and-merge]].

### 7.3 Retry storm

**Hiện tượng.** Database chậm một nhịp rồi sập hẳn. **Cơ chế.** Timeout sinh retry, retry sinh thêm tải, nhiều tầng nhân lên [T5]; lab cho thấy chỉ riêng việc thiếu backoff đã tăng số lần làm lại từ 279 lên 4 043. **Xử lý.** Ngân sách retry (ví dụ retry không quá 10% số request), circuit breaker ([[Microservices-Patterns/Circuit-Breaker]]), từ chối sớm khi pool đầy. **Đo.** Tỷ lệ attempt/request, theo dõi riêng 40001 và 40P01.

### 7.4 Idempotent ở database, không idempotent ở thế giới ngoài

**Hiện tượng.** Một đơn hàng, hai email. **Cơ chế.** Outbox gửi at-least-once; bên nhận xử lý lại. **Xử lý.** Truyền cùng khoá xuống hệ ngoài nếu nó hỗ trợ idempotency; nếu không, chấp nhận trùng hoặc đối soát. **Giới hạn.** Không có exactly-once nếu hệ cuối không hợp tác.

### 7.5 Hàng nóng

**Hiện tượng.** Một bộ đếm hay tài khoản tổng làm mọi request xếp hàng. **Cơ chế.** Ghi cùng một hàng phải tuần tự; khoá giữ tới commit nên thông lượng xấp xỉ 1 / thời gian giữ khoá. **Xử lý.** Đặt câu ghi hàng nóng **cuối** giao dịch; tách thành nhiều hàng rồi cộng lại; gom lô. ([[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat]]) **Phát hiện.** `pg_stat_activity.wait_event_type = 'Lock'`, cây khoá ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]]).

### 7.6 Deadlock do thứ tự khoá không ổn định

**Cơ chế.** A khoá hàng 1 rồi 2, B khoá 2 rồi 1; database phát hiện và huỷ một bên. ORM có thể đổi thứ tự `UPDATE` khi flush. **Xử lý.** Khoá theo thứ tự khoá chính (`SELECT ... WHERE id = ANY(:ids) ORDER BY id FOR UPDATE`), giữ giao dịch ngắn, và vẫn giữ retry cho `40P01`. Hibernate có `hibernate.order_updates` (mặc định `false`), sắp các `UPDATE` theo khoá chính để batch tốt hơn [H4].

### 7.7 Đọc ở replica giữa một quyết định ghi

**Hiện tượng.** Định tuyến `readOnly=true` sang replica; bước kiểm tra đọc dữ liệu trễ rồi ghi ở primary. **Cơ chế.** Replica mặc định trễ so với primary. **Xử lý.** Mọi đọc phục vụ quyết định ghi đi cùng kết nối, cùng giao dịch với lệnh ghi.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Đã trong transaction thì không mất cập nhật"
> Lab mục 3: 33 thay vì 400 ở `READ COMMITTED`.

> [!question]- "`SERIALIZABLE` thì khỏi phải nghĩ"
> Nó đúng **chỉ khi** có retry cả giao dịch [T4], và mọi giao dịch liên quan cùng tham gia.

> [!question]- "GET idempotent nên retry thoải mái"
> Không đổi dữ liệu, nhưng vẫn nhân tải.

> [!question]- "`UNIQUE` chỉ để giữ dữ liệu sạch"
> Nó còn là cơ chế điều phối: người đến sau phải chờ người đến trước kết thúc.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Service trừ kho: đọc tồn, kiểm `>= qty`, rồi `UPDATE stock = :old - :qty`. Sửa thế nào?
> `UPDATE ... SET stock = stock - :qty WHERE id = :id AND stock >= :qty`; 0 hàng nghĩa là không đủ.

> [!question]- Câu 2. Người đầu chèn idempotency key rồi rollback. Người thứ hai đang chờ thì sao?
> Khoá không tồn tại nữa, `INSERT` của người thứ hai thành công và họ thực hiện nghiệp vụ.

> [!question]- Câu 3. Gọi cổng thanh toán 3 giây bên trong giao dịch, pool 20. Trần thông lượng?
> Khoảng 20 / 3 ≈ 6,7 request/giây, chưa kể khoá giữ suốt 3 giây.

> [!question]- Câu 4. `pg_xact_status` trả `NULL`. Làm gì?
> Trạng thái đã bị dọn; phải tra bằng khoá nghiệp vụ.

---

## 10. Checklist

- [ ] Không có lời gọi mạng ngoài trong giao dịch.
- [ ] Retry nằm ngoài ranh giới, một tầng, giới hạn, jitter, đọc lại dữ liệu.
- [ ] Mọi endpoint ghi có thể retry đều có idempotency key lưu cùng giao dịch.
- [ ] Mỗi đường đọc-rồi-ghi có biện pháp chống lost update được nêu tên.
- [ ] `lock_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout` đã đặt theo role.
- [ ] Có quy trình cho kết quả commit không xác định.
- [ ] Test đồng thời thật trên database thật ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database]]).

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine]]
- Bài cũ: [[concepts/hibernate-transaction-flush-clear]] · [[Deep-Research-Articles/04-Chon-co-che-khoa-bi-quan-dung-bai-toan]] · [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]] · [[Microservices-Patterns/Saga-Pattern]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Self-invocation trong proxy mode | T1 |
| Quy tắc rollback mặc định | T2 |
| `UnexpectedRollbackException`, cảnh báo `REQUIRES_NEW` | T3 |
| SQLSTATE nên thử lại, thử lại cả giao dịch | T4 |
| Khuếch đại retry, một tầng, jitter, idempotent | T5 |
| Hành vi idempotency key của Stripe | T6 |
| `pg_xact_status`, `pg_current_xact_id` | T7 |
| Các timeout của PostgreSQL | T8 |
| Thứ tự advice retry và transaction | S1, S2 |
| `@Transactional(timeout)` | S3, S4 |
| `@Version`, bulk update, `order_updates` | H1–H4 |
| `412 Precondition Failed` | R1 |
| `transaction_timeout` không có ở bản 16 | P16 và lab |
| Kết quả lab | Tự chạy ngày 2026-12-24 |

### Nguồn (đã mở ngày 2026-12-24)

- **T1** — https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/annotations.html
- **T2** — https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/rolling-back.html
- **T3** — https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-propagation.html
- **T4** — https://www.postgresql.org/docs/current/mvcc-serialization-failure-handling.html
- **T5** — https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter
- **T6** — https://docs.stripe.com/api/idempotent_requests
- **T7** — https://www.postgresql.org/docs/current/functions-info.html
- **T8** — https://www.postgresql.org/docs/current/runtime-config-client.html
- **S1** — https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-tx/src/main/java/org/springframework/transaction/annotation/EnableTransactionManagement.java
- **S2** — https://raw.githubusercontent.com/spring-projects/spring-retry/main/src/main/java/org/springframework/retry/annotation/EnableRetry.java · https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-context/src/main/java/org/springframework/resilience/annotation/EnableResilientMethods.java
- **S3** — https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-jdbc/src/main/java/org/springframework/jdbc/datasource/DataSourceUtils.java
- **S4** — https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-orm/src/main/java/org/springframework/orm/jpa/vendor/HibernateJpaDialect.java
- **H1** — https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/hibernate-core/src/main/java/org/hibernate/persister/entity/mutation/UpdateCoordinatorStandard.java
- **H2** — https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/hibernate-core/src/main/java/org/hibernate/engine/jdbc/mutation/internal/ModelMutationHelper.java
- **H3** — https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/documentation/src/main/asciidoc/userguide/chapters/query/hql/QueryLanguage.adoc
- **H4** — https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/hibernate-core/src/main/java/org/hibernate/cfg/BatchSettings.java
- **R1** — nguồn của RFC 9110: https://raw.githubusercontent.com/httpwg/http-core/master/draft-ietf-httpbis-semantics-latest.xml
- **P16** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/config.sgml

> [!note] Ghi chú phiên bản và lưu ý trung thực (kiểm tra ngày 2026-12-24)
> - Lab chạy PostgreSQL 16.16 bằng Python; `transaction_timeout` **không có** trong bản 16 (tài liệu bản 16 không nhắc [P16]; lab nhận `unrecognized configuration parameter`), nên không được chạy.
> - **Không chạy lab Spring/JPA**: mã Java là mẫu minh hoạ, hành vi Spring lấy từ tài liệu.
> - Ngân sách retry 10% ở mục 7.3 chỉ là con số ví dụ, không lấy từ nguồn. Hành vi Spring/Hibernate được đối chiếu bằng mã nguồn, chưa chạy.
> - Khuyến nghị thiết kế (ranh giới, phạm vi khoá, xử lý hàng nóng) là tổng hợp kinh nghiệm.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline|L3-01 Driver, wire protocol, prepared statement, pipeline]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor|L3-07 Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd và ZooKeeper: kho cấu hình có đồng thuận]] · [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|KV-05 Redis: pattern và ngữ nghĩa]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08 Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
