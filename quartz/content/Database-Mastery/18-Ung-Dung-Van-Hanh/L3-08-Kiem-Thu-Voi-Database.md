---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, testing, testcontainers, spring, migration, concurrency, postgresql, mysql, learning]
aliases: [Kiểm thử với database, database testing, Testcontainers, test migration, test đồng thời]
---

# L3-08 — Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời

> **Bài này dành cho ai?** Bạn đã viết integration test chạy với database thật, nhưng vẫn gặp lỗi chỉ xuất hiện ở production: vi phạm ràng buộc lúc commit, migration chết trên bảng có dữ liệu, lost update khi hai request đến cùng lúc. Bài này giải thích vì sao test "xanh" không chứng minh được những điều đó, và cách thiết kế test để chứng minh được.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3 (ứng dụng và vận hành).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Test tự rollback **không** kiểm tra những phần nào của một giao dịch?
> 2. Vì sao test trên H2 xanh không nói gì về PostgreSQL hay MySQL?
> 3. Nhân bản database từ template hoạt động ra sao và bị giới hạn bởi điều gì?
> 4. Migration chạy tốt trên database rỗng có thể chết vì sao?
> 5. Làm sao ép hai giao dịch xen kẽ đúng một thứ tự mà không dùng `sleep`?
> 6. Tắt `fsync` trong CI đổi được gì và mất gì?

> [!summary] TL;DR (7 dòng)
> 1. Chạy test trên **đúng engine, đúng major version** với production; container là cách rẻ nhất để làm việc đó.
> 2. Rollback sau mỗi test nhanh nhưng **bỏ qua COMMIT**: constraint hoãn, hành vi sau commit, ranh giới transaction thật.
> 3. Cách ly có nhiều mức: rollback, dọn bảng, schema riêng, database nhân bản từ template, container riêng.
> 4. Dữ liệu mẫu phải tạo ra **tình huống** (NULL, trùng, lệch phân bố, bảng đã có hàng), không chỉ đủ số hàng.
> 5. Test migration = dựng schema **phiên bản trước**, nạp dữ liệu, rồi chạy migration, rồi chạy cả code cũ lẫn mới.
> 6. Test đồng thời phải **tất định**: điều khiển thứ tự bằng nhiều connection và quan sát trạng thái lock.
> 7. Một test đồng thời không bao giờ fail khi bỏ cơ chế bảo vệ đi thì chưa kiểm tra gì cả.

---

## 0. Ẩn dụ: diễn tập chữa cháy

Diễn tập mà không kéo chuông thật, không đóng cửa chống cháy và dừng trước cầu thang thoát hiểm thì vẫn "đạt", nhưng không nói gì về việc cửa có kẹt hay không. Test database cũng vậy: phần bị bỏ qua để chạy cho nhanh thường là đúng phần hay hỏng.

| Trong diễn tập | Trong test |
|---|---|
| Toà nhà thật hay mô hình | Đúng engine hay database giả lập trong bộ nhớ |
| Đi hết đường thoát | Commit thật hay rollback |
| Diễn tập lúc toà nhà đông người | Dữ liệu có sẵn, nhiều session đồng thời |
| Đóng một cửa để xem người ta xử lý | Cố tình tạo deadlock, serialization failure, timeout |

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - PostgreSQL 19 đã phát hành ngày 2026-11-19 [P19]; nhánh `REL_18_STABLE` đang ở 18.7 [PV]. Lab của bài chạy trên **PostgreSQL 16.16** (gói Ubuntu 24.04).
> - MySQL: nhánh 8.4 (LTS) đang ở 8.4.13, nhánh phát triển mang số 26.10 và ghi LTS trước đó là 9.7.0 [MV].
> - Testcontainers, Spring Boot, Spring Framework: trích từ tài liệu trên nhánh `main` của repo chính thức, có thể mô tả cả tính năng chưa phát hành trong bản bạn đang dùng.

---

## 2. Chọn database cho test: đúng engine trước, nhanh sau

Database nhúng trong bộ nhớ khởi động nhanh và không cần cài đặt; tài liệu Spring Boot nêu đúng ưu điểm này, đồng thời chỉ cách dùng database thật cho `@DataJpaTest` bằng `@AutoConfigureTestDatabase`. [SB2] Vấn đề là những thứ hay gây sự cố lại nằm ngay ở chỗ khác nhau giữa các engine: cách khoá, mức isolation, hành vi DDL trong giao dịch, collation, ép kiểu ngầm ([[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07]], [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01]]). Một database khác engine trả lời một câu hỏi khác.

### 2.1 Ba cách có database thật

| Cách | Cô lập | Khởi động | Điểm cần để ý |
|---|---|---|---|
| Server dùng chung cho cả đội | Thấp: test giẫm lên nhau | Không tốn | Schema trôi, dữ liệu rác, không chạy song song được |
| Container mỗi lần chạy test | Cao | Vài giây ◇ | Cần Docker; phải ghim tag image trùng major version production |
| Server cài sẵn trên máy CI + database nhân bản từ template | Trung bình đến cao | Rất nhanh | Tự quản vòng đời; chỉ dùng được cơ chế của engine đó |

### 2.2 Container với Testcontainers

Cách ngắn nhất là đổi JDBC URL: chèn `tc:` sau `jdbc:`, ví dụ `jdbc:tc:postgresql:16:///app`. Testcontainers tự dựng container, bỏ qua host và port trong URL, và mặc định dừng container khi connection cuối cùng đóng. [TC1] Tham số `TC_INITFUNCTION` cho phép gọi một hàm Java nhận `Connection` để chạy công cụ migration; `TC_TMPFS` đặt thư mục dữ liệu lên bộ nhớ. [TC1]

Khi cần một container cho nhiều lớp test, mẫu **singleton container** khởi động nó trong khối `static` của lớp cha, và container dọn dẹp Ryuk dừng nó khi bộ test kết thúc. [TC2]

Trong Spring Boot, `@ServiceConnection` tạo sẵn thông tin kết nối từ container, thay cho việc tự khai `@DynamicPropertySource`. [SB1] Có một bẫy vòng đời: với extension JUnit của Testcontainers, container trong field `static` bị dừng khi lớp test chạy xong, trong khi Spring có thể **cache `ApplicationContext`** và dùng lại cho lớp test khác; context cũ khi đó trỏ tới database đã tắt. Tài liệu Spring Boot khuyên khai container thành bean khi ứng dụng phụ thuộc vào nó. [SB1]

```java
@TestConfiguration(proxyBeanMethods = false)
class PgContainerConfig {
    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:18");   // ghim major version trùng production
    }
}
```

Đoạn trên minh hoạ cấu trúc, **chưa chạy** trong đợt viết này; tên package của lớp container khác nhau giữa Testcontainers 1.x và 2.x nên hãy theo bản bạn dùng.

**Reuse container** giữ container sống giữa các lần chạy để tiết kiệm thời gian khởi động. Tài liệu ghi đây là tính năng thử nghiệm, phải bật riêng trên từng máy và **không phù hợp cho CI**; container cũng không tự dừng. [TC3] Hệ quả: database còn lại dữ liệu của lần trước, test phải tự dọn.

---

## 3. Cách ly giữa các test: năm mức

| Mức | Cách làm | Chi phí mỗi test | Che mất gì |
|---|---|---|---|
| A. Rollback | Mỗi test một giao dịch, cuối test rollback | Thấp nhất | Mọi thứ xảy ra ở commit và sau commit |
| B. Dọn bảng | Commit thật, `TRUNCATE` sau test | Trung bình | Sequence không về đầu nếu không yêu cầu; không chạy song song trên cùng bảng |
| C. Schema riêng | Mỗi worker một schema | Trung bình | Code ghi cứng tên schema, object cấp database |
| D. Database từ template | Mỗi worker hoặc mỗi nhóm test một database | Trên dưới 100 ms trong lab | Object cấp cluster (role, tablespace) vẫn dùng chung |
| E. Container riêng | Một container cho một nhóm test | Cao nhất | Gần như không |

### 3.1 Nhân bản từ template trong PostgreSQL

`CREATE DATABASE` thực chất là **sao chép một database có sẵn**, mặc định là `template1`. [P1] Vậy có thể dựng một database mẫu (chạy đủ migration, nạp dữ liệu nền) rồi nhân bản:

```sql
CREATE DATABASE app_test_7 TEMPLATE app_template;
```

Ba ràng buộc cần nhớ:

- Không được có session nào khác đang nối vào database nguồn: lệnh fail nếu có, và kết nối mới bị chặn trong lúc sao chép. [P2] Lab nhận đúng lỗi `55006`.
- Chiến lược `WAL_LOG` (mặc định) chép từng block và ghi vào WAL, hiệu quả khi template nhỏ; `FILE_COPY` chỉ ghi ít WAL nhưng kéo theo checkpoint. [P2]
- Quyền `GRANT` cấp database của nguồn **không** được sao chép sang bản mới. [P1]

`CREATE DATABASE` của MySQL chỉ nhận tuỳ chọn character set, collation và encryption, không có template [M3]; cách thường làm là dựng schema bằng script rồi nhân theo worker.

### 3.2 Hạ độ bền cho database test

Database test vứt đi được, nên tài liệu PostgreSQL gợi ý các thiết lập không bền: đặt thư mục dữ liệu lên RAM, tắt `fsync`, tắt `synchronous_commit`, tắt `full_page_writes`, hoặc dùng bảng `UNLOGGED`. [P3] Lab đo trên cùng máy:

| Việc | Mặc định | `fsync=off`, `synchronous_commit=off` |
|---|---|---|
| Tạo 50 bảng, mỗi bảng 2.000 hàng | 1,26 s | 0,74 s |
| 2.000 lần commit một hàng | 1,34 s | 0,42 s |

Số tuyệt đối phụ thuộc ổ đĩa của máy đo, chỉ đọc được tỷ lệ. Điều mất đi: test không còn nói gì về độ bền và hiệu năng ghi. **Không bao giờ** mang cấu hình này sang môi trường đo hiệu năng.

---

## 4. Dữ liệu mẫu

Ba nguồn dữ liệu, ba mục đích:

| Loại | Dùng cho | Rủi ro |
|---|---|---|
| Fixture viết tay, tạo trong code test (builder) | Test hành vi: mỗi test tự nói dữ liệu nó cần | Quá sạch: không NULL, không trùng, không lệch |
| Dữ liệu sinh bằng `generate_series` hoặc script | Test migration, khoá, plan | Phân bố đều giả tạo, planner chọn plan khác production ([[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07]]) |
| Bản chụp production đã che dữ liệu nhạy cảm | Diễn tập migration lớn | Vẫn là dữ liệu nhạy cảm nếu che không đủ; dung lượng |

Nguyên tắc thiết kế fixture: liệt kê các **lớp tình huống** mà ràng buộc và truy vấn phải xử lý (hàng cũ thiếu cột mới, chuỗi có dấu và khác hoa thường, khoá nóng có rất nhiều hàng con, mốc thời gian qua ranh giới ngày theo timezone) rồi tạo mỗi lớp ít nhất một hàng. Không để test phụ thuộc vào giá trị id tự sinh: sequence không quay lại khi rollback.

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — Test rollback xanh nhưng commit thất bại

![[Database-Mastery/assets/dbm-l3-08-01-rollback-test.svg]]

**Hiện tượng.** Test ghi dữ liệu vi phạm khoá ngoại, đọc lại thấy đúng, kết thúc xanh. Production nhận lỗi ở `COMMIT`.

**Nguyên nhân.** Test `@Transactional` của Spring mặc định rollback sau mỗi method. [SF1] Ràng buộc `DEFERRABLE INITIALLY DEFERRED` không được kiểm tra cho tới lúc commit [P4], mà commit không bao giờ xảy ra. Tương tự: trigger hoãn, `@TransactionalEventListener` (mặc định gắn vào pha commit [SF2]), logical decoding.

Còn một biến thể phía ORM: Hibernate giữ thay đổi trong persistence context và chưa gửi SQL; nếu test không `flush`, ràng buộc thậm chí chưa chạm tới database. Tài liệu Spring gọi đây là *false positive*. [SF1]

**Xử lý và giới hạn.**
- Trước khi kết thúc test: `flush()` rồi chạy `SET CONSTRAINTS ALL IMMEDIATE`. Lệnh này kiểm tra hồi tố mọi thay đổi đang chờ và fail nếu có vi phạm. [P4] Nó chỉ bao phủ constraint, không bao phủ code chạy sau commit.
- Với luồng phụ thuộc commit: viết test **commit thật** và tự dọn dữ liệu (mức B hoặc D).

**Hai cái bẫy khác của rollback tự động.**
- `@SpringBootTest` với `RANDOM_PORT` hoặc `DEFINED_PORT`: client và server ở hai luồng, hai giao dịch; giao dịch phía server **không** được rollback. [SB2]
- Timeout kiểu cướp quyền (`assertTimeoutPreemptively`, `@Test(timeout=…)` của JUnit 4) chạy test trên luồng mới, nằm ngoài giao dịch của test, nên thay đổi bị commit thật. [SF1]

**Phát hiện.** Định kỳ chạy bộ test với một kiểm tra sau cùng: các bảng phải rỗng. Hàng còn sót chỉ ra test đang commit ngoài ý muốn.

### Vấn đề 2 — Những thứ rollback không hoàn tác

**Hiện tượng.** Test assert `id = 1`, chạy riêng thì xanh, chạy cả bộ thì đỏ.

**Nguyên nhân.** Thay đổi trạng thái sequence hiển thị ngay cho giao dịch khác và không được hoàn tác khi rollback; sequence không dùng để có dãy không lỗ. [P5] MySQL tương tự: giá trị `AUTO_INCREMENT` đã sinh ra thì mất luôn nếu rollback, ở mọi `innodb_autoinc_lock_mode`. [M2]

Với MySQL còn nặng hơn: `CREATE`, `ALTER`, `DROP`, `TRUNCATE TABLE` **ngầm commit** giao dịch đang mở (riêng `CREATE/DROP TEMPORARY TABLE` không commit nhưng cũng không rollback được). [M1] Một test tạo bảng giữa chừng sẽ làm toàn bộ dữ liệu trước đó trở thành vĩnh viễn. PostgreSQL thì cho phép phần lớn DDL nằm trong giao dịch và rollback ([[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04]]), nên code test viết cho PostgreSQL có thể sai lặng lẽ khi chuyển engine.

**Xử lý.** Không assert giá trị id cụ thể; lấy id từ `RETURNING` hoặc generated keys. Tách test có DDL sang mức D hoặc E. Cache ứng dụng, hàng đợi, file và lời gọi HTTP cũng không nằm trong giao dịch.

### Vấn đề 3 — Migration xanh trên database rỗng, chết trên bảng có dữ liệu

**Hiện tượng.** CI dựng database từ số 0, chạy mọi migration, xanh. Trên production, `ADD COLUMN owner text NOT NULL` báo lỗi.

**Nguyên nhân.** Trên bảng rỗng không có hàng nào để vi phạm. Lab: cùng câu lệnh, bảng 0 hàng chạy được, bảng 1 hàng nhận `23502`. Nhóm lỗi này gồm: thêm `UNIQUE` khi dữ liệu đã trùng, đổi kiểu với giá trị không ép được, thêm FK khi có hàng mồ côi, backfill chạm giá trị NULL ngoài dự tính.

**Ba tầng test migration.**

1. **Từ số 0:** mọi migration chạy tuần tự được. Bắt lỗi cú pháp và thứ tự.
2. **Nâng cấp từ phiên bản đang chạy:** dựng schema ở phiên bản production hiện tại, **nạp dữ liệu có đủ lớp tình huống**, rồi mới chạy migration mới.
3. **Tương thích hai phiên bản:** sau migration, chạy bộ test của **code phiên bản cũ** trên schema mới. Đây là điều kiện để rolling deploy và rollback code an toàn (mẫu expand/contract).

Ba điều test dữ liệu nhỏ **không** bắt được: thời gian chạy, lượng khoá bị giữ, và việc đứng xếp hàng sau giao dịch dài. Muốn kiểm khoá, viết test chủ động: mở một session giữ `SELECT` trong giao dịch, chạy migration ở session khác với `lock_timeout` ngắn, và assert rằng migration **thất bại nhanh** thay vì treo. `lock_timeout` huỷ câu lệnh chờ khoá quá lâu. [P6]

Công cụ quản lý migration: [[Database-Patterns/DBMigration/DBMigration-MOC]] · [[Database-Patterns/Liquibase/Liquibase-MOC]].

### Vấn đề 4 — Test đồng thời ngẫu nhiên: xanh 999 lần, đỏ 1 lần

**Hiện tượng.** Người ta bắn 50 luồng cùng rút tiền và hy vọng lỗi xuất hiện. Kết quả phụ thuộc lịch của OS.

**Nguyên nhân.** Cửa sổ giữa "đọc" và "ghi" chỉ dài vài trăm micro giây; xác suất hai luồng rơi đúng vào đó thấp và không kiểm soát được.

**Cách làm tất định.** Đừng để hai luồng tự đua. Mở hai connection và **đi từng bước**: X đọc, Y đọc, Y ghi và commit, X ghi. Khi một bước dự kiến bị chặn, chạy nó trên luồng phụ rồi **quan sát** từ connection thứ ba cho tới khi thấy nó thật sự đang chờ khoá; trong PostgreSQL dùng `pg_blocking_pids(pid)`, trả về các process đang chặn. [P7]

![[Database-Mastery/assets/dbm-l3-08-02-xen-ke-tat-dinh.svg]]

```python
th = threading.Thread(target=step_of_y); th.start()
while th.is_alive():
    if admin.execute("select cardinality(pg_blocking_pids(%s))", (y_pid,)).fetchone()[0] > 0:
        break                      # Y đã thật sự bị chặn
    time.sleep(0.005)              # chỉ là nhịp polling, không phải giả định về thời gian
step_of_x_write_and_commit()
th.join()
```

Đây cũng là ý tưởng của bộ **isolation test** trong mã nguồn PostgreSQL: file đặc tả khai các session, các bước, và các hoán vị thứ tự cần chạy; `isolationtester` mở nhiều connection để thực hiện, còn `pg_isolation_regress` so kết quả với file kỳ vọng. [P8]

Trong Java, hai `Connection` (hoặc hai `TransactionTemplate` trên hai executor) cộng `CountDownLatch` giữa các bước làm được điều tương tự; test đó **không được** gắn `@Transactional`, vì giao dịch của test gắn với một luồng. [SF1]

**Kết quả lab** (hai session cùng đọc 100, Y trừ 30, X trừ 50):

| Cấu hình | Y | X | Số dư cuối |
|---|---|---|---|
| READ COMMITTED, `SELECT` thường | commit | commit | **50**: mất khoản trừ của Y |
| REPEATABLE READ | commit | `40001` | 70 |
| SERIALIZABLE | commit | `40001` | 70 |
| READ COMMITTED + `FOR UPDATE` | bị chặn, sau đó commit | commit | 20: đúng |

**Giới hạn.** Test này kiểm đúng **một** lịch bạn nghĩ ra. Muốn khám phá lịch chưa nghĩ tới cần công cụ khác (isolation checker, fault injection, xem [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18]]). Thuật toán đứng sau các kết quả: [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12]].

### Vấn đề 5 — Code retry không bao giờ được chạy trong test

**Hiện tượng.** Ứng dụng có `@Retryable` cho lỗi serialization, nhưng production vẫn trả lỗi cho người dùng, hoặc ghi hai lần.

**Nguyên nhân.** Ở `REPEATABLE READ` và `SERIALIZABLE`, ứng dụng phải sẵn sàng **chạy lại cả giao dịch** khi gặp serialization failure (SQLSTATE `40001`). [P9] Nhánh đó chỉ chạy khi có xung đột thật, mà test tuần tự không tạo xung đột. Hai lỗi hay gặp: retry đặt **bên trong** ranh giới transaction (PostgreSQL từ chối mọi lệnh tiếp theo bằng `25P02`, xem [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04]] mục 7.1), và side effect không idempotent nằm trong vùng retry.

**Xử lý.** Dùng kỹ thuật ở vấn đề 4 để tạo xung đột ở lần thử đầu, rồi assert ba điều: lần thử thứ hai thành công; số lần thử đúng như dự kiến; side effect xảy ra đúng một lần. Với deadlock (`40P01` trong PostgreSQL [P9]), cho hai session khoá hai hàng theo thứ tự ngược nhau; database phát hiện sau khoảng `deadlock_timeout` và huỷ một bên. [P10]

### Vấn đề 6 — Bộ test chậm dần và không chạy song song được

**Hiện tượng.** 2 phút thành 25 phút; bật song song thì đỏ ngẫu nhiên.

**Nguyên nhân.** Trạng thái dùng chung (cùng database, cùng khoá nghiệp vụ), mỗi lớp test một `ApplicationContext` khác cấu hình nên không cache được, và migration chạy lại cho từng context.

**Xử lý.** Chạy migration **một lần** vào template, mỗi worker một database nhân bản. Lab với template 20 MB: nhân bản trung vị 108 ms (`wal_log`) và 121 ms (`file_copy`). Gom cấu hình Spring test về ít biến thể nhất có thể. Đặt `lock_timeout` và `statement_timeout` cho user test để một test treo tự chết kèm thông báo rõ. [P6]

**Phát hiện.** Ghi thời gian từng test; bật `log_min_duration_statement` trên database test ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29]]); chạy bộ test với thứ tự ngẫu nhiên để lộ phụ thuộc ngầm.

---

## 6. Lab tự chạy

> [!info] Đã chạy thật ngày 2026-12-24
> PostgreSQL 16.16 (Ubuntu), Python 3 + psycopg 3.3.11, cluster tạm cổng 55610. **Chưa chạy:** Testcontainers, Spring test, MySQL.

**Lab 1 — constraint hoãn biến mất khi rollback**

```sql
CREATE TABLE cust(id bigint generated always as identity primary key, name text);
CREATE TABLE ord(id bigint generated always as identity primary key,
                 cust_id bigint NOT NULL REFERENCES cust(id) DEFERRABLE INITIALLY DEFERRED);

BEGIN; INSERT INTO ord(cust_id) VALUES (999); ROLLBACK;   -- không lỗi
BEGIN; INSERT INTO ord(cust_id) VALUES (999); COMMIT;     -- 23503
BEGIN; INSERT INTO ord(cust_id) VALUES (999);
SET CONSTRAINTS ALL IMMEDIATE;                            -- 23503 ngay tại đây
ROLLBACK;
```

**Lab 2 — sequence không quay lại**

```sql
BEGIN; INSERT INTO cust(name) VALUES ('x'); ROLLBACK;     -- lặp 3 lần
INSERT INTO cust(name) VALUES ('y') RETURNING id;         -- lab: 4
```

**Lab 3 — migration trên bảng rỗng và bảng có dữ liệu**

```sql
CREATE TABLE doc(id int primary key);
ALTER TABLE doc ADD COLUMN owner text NOT NULL;           -- thành công
ALTER TABLE doc DROP COLUMN owner; INSERT INTO doc VALUES (1);
ALTER TABLE doc ADD COLUMN owner text NOT NULL;           -- 23502
```

**Lab 4 — lost update tất định:** mở hai `psql`, gõ tay theo đúng bốn bước ở hình trên với bảng `acct(id, bal)`; lặp lại sau `BEGIN ISOLATION LEVEL REPEATABLE READ`.

---

## 7. Hiểu lầm thường gặp

> [!question]- "H2 ở chế độ tương thích PostgreSQL là đủ"
> Tài liệu H2 nói chế độ tương thích chỉ cài một phần nhỏ khác biệt giữa các database [H2]. Đừng trông đợi khoá, MVCC, isolation hay DDL giống PostgreSQL.

> [!question]- "Test rollback sạch nên an toàn nhất"
> Sạch về dữ liệu bảng, nhưng bỏ qua commit, và không hoàn tác sequence. Với MySQL, DDL còn ngầm commit.

> [!question]- "Chạy 100 luồng là đã test concurrency"
> Đó là thử tải. Không điều khiển được lịch thì không chứng minh được cơ chế bảo vệ.

> [!question]- "Migration chạy được trong CI thì chạy được ở production"
> Chỉ đúng nếu CI nâng cấp từ phiên bản trước **trên dữ liệu**. Thời gian và khoá vẫn cần diễn tập riêng.

> [!question]- "Reuse container giúp CI nhanh hơn"
> Tài liệu nói reuse không phù hợp cho CI. [TC3]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Test dùng `@Transactional` gọi service có `REQUIRES_NEW` để ghi audit. Sau test còn gì trong database?
> Hàng audit, vì giao dịch mới commit độc lập. Test phải tự dọn.

> [!question]- Câu 2. `CREATE DATABASE ... TEMPLATE app_template` thỉnh thoảng fail trong CI. Nguyên nhân khả dĩ?
> Còn connection (thường là pool vừa chạy migration) đang nối vào template. Đóng pool trước khi nhân bản.

> [!question]- Câu 3. Làm sao biết test chống lost update thật sự có tác dụng?
> Bỏ `FOR UPDATE` (hoặc cột version) và chạy lại. Test phải đỏ.

> [!question]- Câu 4. Vì sao `sleep(200)` giữa hai bước là cách đồng bộ kém?
> Máy CI chậm thì bước trước chưa tới điểm cần, test đỏ giả hoặc xanh giả. Phải chờ một **trạng thái** quan sát được.

> [!question]- Câu 5. Test chạy với `fsync=off` phát hiện được lỗi mất dữ liệu sau crash không?
> Không. Cấu hình đó cố ý bỏ độ bền.

---

## 9. Checklist

- [ ] Major version của database test trùng production; image được ghim tag.
- [ ] Biết test nào rollback, test nào commit thật; luồng có ràng buộc hoãn hoặc logic sau commit nằm ở nhóm commit.
- [ ] Test ORM có `flush` trước khi assert.
- [ ] CI có đường nâng cấp từ phiên bản production, chạy trên dữ liệu mẫu.
- [ ] Code cũ được chạy thử trên schema mới.
- [ ] Mỗi cơ chế chống tranh chấp có một test tất định, và test đó đỏ khi bỏ cơ chế.
- [ ] Nhánh retry `40001`/deadlock được chạy trong test.
- [ ] User test có `lock_timeout`, `statement_timeout`.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| `jdbc:tc:` URL, dừng khi hết connection, `TC_INITFUNCTION`, `TC_TMPFS` | TC1 |
| Singleton container và Ryuk | TC2 |
| Reuse: thử nghiệm, không cho CI, không tự dừng | TC3 |
| `@ServiceConnection`; vòng đời container so với context cache | SB1 |
| `@AutoConfigureTestDatabase`; `RANDOM_PORT` và rollback | SB2 |
| Rollback mặc định; flush ORM; timeout cướp quyền; transaction gắn luồng | SF1 |
| Template database, `template1`, GRANT không sao chép | P1 |
| Không có session trên nguồn; `WAL_LOG` và `FILE_COPY` | P2 |
| Thiết lập không bền | P3 |
| `SET CONSTRAINTS`, deferred, hồi tố | P4 |
| Sequence không rollback | P5 |
| `lock_timeout`, `statement_timeout` | P6 |
| `pg_blocking_pids` | P7 |
| Isolation tester | P8 |
| Phải retry khi serialization failure, `40001` | P9 |
| `deadlock_timeout` | P10 |
| DDL ngầm commit trong MySQL | M1 |
| `AUTO_INCREMENT` mất khi rollback | M2 |
| MySQL `CREATE DATABASE` không có template | M3 |
| `@TransactionalEventListener` | SF2 |
| Phạm vi chế độ tương thích của H2 | H2 |
| Số đo và kết quả lab | Tôi chạy trên PostgreSQL 16.16 |

### Danh mục nguồn

- **TC1** — https://raw.githubusercontent.com/testcontainers/testcontainers-java/main/docs/modules/databases/jdbc.md
- **TC2** — https://raw.githubusercontent.com/testcontainers/testcontainers-java/main/docs/test_framework_integration/manual_lifecycle_control.md
- **TC3** — https://raw.githubusercontent.com/testcontainers/testcontainers-java/main/docs/features/reuse.md
- **SB1** — https://raw.githubusercontent.com/spring-projects/spring-boot/main/documentation/spring-boot-docs/src/docs/antora/modules/reference/pages/testing/testcontainers.adoc
- **SB2** — https://raw.githubusercontent.com/spring-projects/spring-boot/main/documentation/spring-boot-docs/src/docs/antora/modules/reference/pages/testing/spring-boot-applications.adoc
- **SF1** — https://raw.githubusercontent.com/spring-projects/spring-framework/main/framework-docs/modules/ROOT/pages/testing/testcontext-framework/tx.adoc
- **P1** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/manage-ag.sgml
- **P2** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_database.sgml
- **P3** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/perform.sgml
- **P4** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/set_constraints.sgml
- **P5, P7** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/func.sgml
- **P6, P10** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **P8** — https://raw.githubusercontent.com/postgres/postgres/master/src/test/isolation/README
- **P9** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/mvcc.sgml
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html
- **M2** — https://dev.mysql.com/doc/refman/8.4/en/innodb-auto-increment-handling.html
- **P19** — https://postgresql.org/about/news/postgresql-19-released-3449
- **M3** — https://dev.mysql.com/doc/refman/8.4/en/create-database.html
- **SF2** — https://raw.githubusercontent.com/spring-projects/spring-framework/main/framework-docs/modules/ROOT/pages/data-access/transaction/event.adoc
- **H2** — https://raw.githubusercontent.com/h2database/h2database/master/h2/src/docsrc/html/features.html
- **PV** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/configure.ac
- **MV** — https://raw.githubusercontent.com/mysql/mysql-server/8.4/MYSQL_VERSION · https://raw.githubusercontent.com/mysql/mysql-server/trunk/MYSQL_VERSION

> [!warning] Lưu ý trung thực
> Điểm còn đánh dấu ◇ chưa kiểm được: thời gian khởi động container (không có Docker trong môi trường kiểm tra). Phần Testcontainers và Spring **chưa chạy**. Tài liệu Spring và Testcontainers lấy từ nhánh `main`. Lab chạy trên PostgreSQL 16.16, nguồn PostgreSQL trích từ nhánh 18.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor|L3-07 Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
