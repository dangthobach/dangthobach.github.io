---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, java, jdbc, connector-j, hikaricp, prepared-statement, batch, timeout, hibernate]
aliases: [MySQL Connector/J, rewriteBatchedStatements, useServerPrepStmts, socketTimeout MySQL, fetchSize Integer.MIN_VALUE]
---

# REL-MY-20 — MySQL phía ứng dụng: Connector/J

> **Bài này dành cho ai?** Backend Java đã dùng JDBC và pool hằng ngày, nhưng từng gặp: batch insert chậm bất thường, `OutOfMemoryError` khi xuất báo cáo, thread treo mãi trên một socket, giờ lệch sau khi đổi múi giờ máy, hoặc transaction "một nửa" được commit.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `PreparedStatement` mặc định của Connector/J có thật sự được prepare ở server không?
> 2. `rewriteBatchedStatements` đổi cái gì trên dây, và đổi giá trị trả về ra sao?
> 3. Vì sao `setFetchSize(1000)` không giảm bộ nhớ?
> 4. Sau lock wait timeout, transaction còn sống không? Sau deadlock?
> 5. Timeout nào cứu được thread khi mạng "chết im"?
> 6. Ba thiết lập thời gian của driver tương tác với `time_zone` thế nào?

> [!summary] TL;DR
> 1. Mặc định `useServerPrepStmts=false`, `cachePrepStmts=false`, `rewriteBatchedStatements=false`.
> 2. Mặc định driver nạp **toàn bộ** result set vào bộ nhớ; muốn khác phải streaming hoặc cursor.
> 3. `connectTimeout` và `socketTimeout` mặc định 0, tức không giới hạn.
> 4. Deadlock rollback cả transaction; lock wait timeout mặc định chỉ rollback câu lệnh.
> 5. `preserveInstants=true` và `connectionTimeZone=LOCAL` mặc định: đúng khi JVM và session server cùng múi giờ.
> 6. Hibernate tắt insert batching khi id sinh kiểu `IDENTITY`, tức đúng kiểu `AUTO_INCREMENT`.

---

## 0. Ẩn dụ: người phiên dịch

Connector/J là người phiên dịch đứng giữa đối tượng Java và giao thức MySQL. Người phiên dịch có thể chuyển từng câu một, gom nhiều câu, đổi giờ giúp bạn, hoặc ôm hết câu trả lời rồi mới đọc lại. Không dặn thì họ làm theo thói quen, và thói quen đó ít khi tối ưu cho tải của bạn.

## 1. Phiên bản và phạm vi kiểm chứng

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Connector/J mới nhất là **26.10.0** (2026-10-21); trước đó là 26.7.0 và 9.7.0 (2026-04-22). [S1] Tài liệu nói 26.10 hỗ trợ MySQL 8.4 trở lên và JRE 8 trở lên. [S2]

> [!warning] Phần nào đã chạy, phần nào chưa
> **Không chạy Connector/J trong phiên này**: môi trường không tải được driver từ Maven Central và kho gói Ubuntu không có nó. Mọi hành vi **của driver** trong bài lấy từ tài liệu. Các hành vi **của server** mà client nhìn thấy (timeout, deadlock, MDL, giới hạn gói, hình dạng batch) được đo bằng CLI `mysql` trên **MySQL 8.0.46** (gói Ubuntu), một phiên bản cũ hơn mức driver 26.10 công bố hỗ trợ.

---

## 2. Đường đi của một câu lệnh

![[Database-Mastery/assets/dbm-rel-my-20-01-prepared.svg]]

### 2.1 Prepared statement phía client và phía server

`useServerPrepStmts` mặc định `false` [S3]: driver giữ `PreparedStatement` ở phía client, ghép tham số vào chuỗi và gửi câu SQL text. API chống injection vẫn là tham số hoá, nhưng server parse lại mỗi lần.

Khi bật, server giữ statement theo session và driver gửi tham số ở lần thực thi. Statement chỉ sống trong session tạo ra nó và được giải phóng khi session kết thúc; tổng số bị chặn bởi `max_prepared_stmt_count` trên toàn server; metadata của bảng đổi thì statement được prepare lại tự động. [S4] Nếu không prepare được, `emulateUnsupportedPstmts=true` (mặc định) cho phép rơi về client-side. [S3]

### 2.2 Cache của driver

| Thuộc tính | Mặc định | Ý nghĩa [S5] |
|---|---|---|
| `cachePrepStmts` | `false` | cache bước parse phía client và statement phía server |
| `prepStmtCacheSize` | 25 | số statement cache |
| `prepStmtCacheSqlLimit` | 256 | SQL dài hơn thì không cache |

Cache này nằm **trên từng connection**, nên số statement phía server có thể tới:

```
số instance ứng dụng × maximumPoolSize × prepStmtCacheSize
```

Ví dụ 40 pod × 20 connection × 250 = 200 000, vượt xa `max_prepared_stmt_count` (giá trị trên lab 8.0.46: 16382). Đây là phép tính minh hoạ; mức thật tuỳ số câu SQL khác nhau.

HikariCP không tự cache `PreparedStatement` và khuyên dùng cache của driver; ví dụ MySQL của họ đặt size 250 và SQL limit 2048, kèm lời dặn không chép nguyên. [S6]

---

## 3. Batch

`rewriteBatchedStatements` mặc định `false`. [S5] Khi đó `executeBatch()` không tự gộp: mỗi phần tử là một câu lệnh gửi đi. Khi bật, driver viết lại `INSERT`/`REPLACE` chuẩn bị sẵn thành một câu nhiều `VALUES`, và dùng multi-query bất kể `allowMultiQueries`. [S5]

Cái giá ghi trong tài liệu [S5]:

- Với statement thường và input không được làm sạch, multi-query mở đường cho SQL injection.
- `getGeneratedKeys()` chỉ hoạt động khi cả batch là `INSERT`/`REPLACE`.
- `INSERT ... ON DUPLICATE KEY UPDATE` sau khi viết lại không còn số dòng theo từng phần tử: driver trả `0` hoặc `SUCCESS_NO_INFO`. Code kiểm `result[i] == 1` sẽ sai.

**Đo hình dạng trên server** (đã chạy bằng CLI, 5 000 dòng, 3 lần, localhost, `log_bin=ON`, `sync_binlog=1`, `innodb_flush_log_at_trx_commit=1`):

| Cách gửi | Thời gian (giây) |
|---|---|
| autocommit, một dòng một câu | 1,88 – 1,93 |
| một transaction, một dòng một câu | 0,25 – 0,41 |
| một câu nhiều dòng | 0,03 – 0,05 |

Hai đòn bẩy tách biệt: **bỏ fsync mỗi dòng** (gom transaction) và **bỏ chi phí mỗi câu lệnh** (gom `VALUES`). CLI gửi theo kiểu riêng của nó, nên đây **không phải** số đo của Connector/J; nó chỉ cho thấy độ lớn của hai đòn bẩy. Qua mạng thật, round trip làm khoảng cách giữa dòng 2 và 3 rộng hơn ◇.

Hibernate: tài liệu nói rõ Hibernate **tắt insert batching ở mức JDBC** khi dùng identity generator. [S7] Với MySQL, `@GeneratedValue(strategy = IDENTITY)` trên cột `AUTO_INCREMENT` rơi đúng trường hợp này, nên `hibernate.jdbc.batch_size` không giúp gì cho insert của entity đó.

---

## 4. Đọc result set

Mặc định, result set được lấy **toàn bộ** và giữ trong bộ nhớ. [S8] Hai cách thay đổi:

| Cách | Cấu hình | Đặc điểm |
|---|---|---|
| Streaming | forward-only, read-only, `setFetchSize(Integer.MIN_VALUE)` | đọc dần từ socket |
| Cursor | `useCursorFetch=true`, `setFetchSize(n)` | lấy theo lô `n` dòng; tự bật server prepared statement |

Theo tài liệu, khi streaming phải đọc hết hoặc đóng `ResultSet` trước khi chạy câu khác trên **cùng connection**; lock được giữ tới khi câu lệnh hoàn tất, trong transaction thì tới hết transaction. [S8] `useCursorFetch` và `defaultFetchSize` mặc định `false` và 0. [S5]

```java
try (var ps = con.prepareStatement(sql,
        ResultSet.TYPE_FORWARD_ONLY, ResultSet.CONCUR_READ_ONLY)) {
    ps.setFetchSize(Integer.MIN_VALUE);   // streaming; 1000 sẽ KHÔNG stream
    try (var rs = ps.executeQuery()) {
        while (rs.next()) sink.write(rs);
    }
}
```

Đây khác với thói quen từ PostgreSQL JDBC, nơi một `fetchSize` dương (cùng `autocommit=false`) là đủ để dùng cursor ◇.

---

## 5. Thời gian và múi giờ trong driver

| Thuộc tính | Mặc định [S9] |
|---|---|
| `preserveInstants` | `true` |
| `connectionTimeZone` | `LOCAL` |
| `forceConnectionTimeZoneToSession` | `false` |
| `sendFractionalSeconds` | `true` |
| `zeroDateTimeBehavior` | `EXCEPTION` |

Với `preserveInstants=true`, chiều ghi chỉ đổi múi giờ khi kiểu đích là `TIMESTAMP`; `connectionTimeZone=LOCAL` nghĩa là driver **giả định** session server cùng múi giờ JVM. [S10]

| Cấu hình | Hành vi [S10] |
|---|---|
| mặc định | không đọc múi giờ server; chỉ đúng khi JVM và server cùng zone |
| `connectionTimeZone=SERVER` | hỏi `time_zone` của session và chuyển đổi khi khác JVM |
| `LOCAL` + `forceConnectionTimeZoneToSession=true` | đổi session sang zone của JVM; `NOW()`, `CURDATE()` đổi theo |
| zone tự khai + force | đổi session sang zone chỉ định, ví dụ UTC |
| `preserveInstants=false` | giữ "mặt chữ" ngày giờ, không giữ thời điểm |

Quy tắc bền: cột `TIMESTAMP` đi với kiểu có thời điểm (`Instant`, `OffsetDateTime`, `Timestamp`); cột `DATETIME` "giờ tường" đi với `LocalDateTime`; không trộn hai họ. [S10] Phía server xem [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18]].

Hai cạm bẫy kiểu khác: `tinyInt1isBit=true` mặc định, nên `TINYINT(1)` được coi như `BIT` [S11]; và từ 9.0.0 `defaultAuthenticationPlugin` là `caching_sha2_password`. [S12]

---

## 6. Kết nối, TLS, pool, virtual thread

### 6.1 Bảo mật kết nối

`sslMode` mặc định `PREFERRED`: mã hoá nếu server bật, ngược lại **lặng lẽ** đi plaintext, và không xác minh danh tính server. `VERIFY_IDENTITY` kiểm cả CA lẫn hostname. `allowPublicKeyRetrieval`, `allowLoadLocalInfile`, `allowMultiQueries` mặc định `false`; hãy giữ vậy trừ khi hiểu rõ lý do. [S13]

### 6.2 Vòng đời

![[Database-Mastery/assets/dbm-rel-my-20-03-vong-doi.svg]]

HikariCP: `maxLifetime` mặc định 30 phút và nên ngắn hơn vài giây so với mọi giới hạn kết nối của database hay hạ tầng; `keepaliveTime` mặc định 2 phút cho connection rỗi; `connectionTimeout` 30 giây; `maximumPoolSize` 10. [S6] `wait_timeout` trên lab là 28800 giây.

`autoReconnect` mặc định `false` và tài liệu khuyên **không** dùng, vì trạng thái session và tính nhất quán bị ảnh hưởng khi ứng dụng không xử lý `SQLException`. [S14]

### 6.3 Virtual thread

Từ Connector/J 9.0.0, các khối `synchronized` được thay bằng `ReentrantLock` để carrier thread nhả được virtual thread khi chờ I/O. [S12] Virtual thread không làm database chạy nhanh hơn: trần đồng thời vẫn là kích thước pool và `max_connections`. Semaphore hoặc pool là chỗ đặt back-pressure.

### 6.4 Tách đọc ghi

`jdbc:mysql:replication://source,replica1,...` định tuyến theo `Connection.getReadOnly()`; replica được chọn round-robin và connection ở yên trên replica tới khi commit hoặc rollback. Replication bất đồng bộ nên đọc nhạy thời gian phải về source. [S15] Với Spring, `@Transactional(readOnly = true)` có thể kích hoạt đường này ◇, nghĩa là một annotation đổi luôn đảm bảo đọc-sau-ghi. So với proxy ở giữa: [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11]].

---

## 7. Timeout

![[Database-Mastery/assets/dbm-rel-my-20-02-timeout.svg]]

| Lớp | Mặc định | Tác dụng |
|---|---|---|
| `connectTimeout` | 0 [S16] | mở socket |
| `socketTimeout` | 0 [S16] | một thao tác đọc/ghi mạng |
| `tcpKeepAlive` | `true` [S16] | phát hiện theo chu kỳ của OS, thường rất chậm ◇ |
| `setQueryTimeout()` | không đặt | driver mở **kết nối khác** gửi `KILL QUERY`, có thêm thread [S8] |
| `max_execution_time` | 0 trên lab | server tự dừng `SELECT` chỉ đọc ◇ |
| `innodb_lock_wait_timeout` | 50 trên lab | chờ row lock |
| `lock_wait_timeout` | rất dài ◇ | chờ metadata lock |

`setQueryTimeout` cần server còn nghe được. Khi mạng đứt im lặng, chỉ `socketTimeout` (hoặc OS) giải phóng thread. `socketTimeout` phải **lớn hơn** query timeout hợp lệ dài nhất, nếu không nó cắt connection giữa một câu lệnh đang chạy bình thường.

---

## 8. Những vấn đề hóc búa

### 8.1 Transaction commit một nửa sau lock wait timeout

**Hiện tượng.** Đơn hàng có dòng log "đã nhận" và "hoàn tất" nhưng số dư không đổi.

**Nguyên nhân.** Lock wait timeout (1205) mặc định **chỉ rollback câu lệnh** đang chờ; transaction và các lock đã lấy vẫn còn. Deadlock (1213, SQLState 40001) rollback **cả** transaction. [S17]

**Đo** (đã chạy): B chèn `'truoc'`, `UPDATE` bị 1205, chèn `'sau'`, `COMMIT`. Kết quả bảng log có **cả** `truoc` và `sau`. Trong thử nghiệm deadlock, chỉ dòng log của bên thắng (`A`) còn lại; dòng của nạn nhân biến mất.

**Cách hệ thống xử lý và giới hạn.** Đổi hành vi bằng `--innodb-rollback-on-timeout` khi khởi động server. [S17]

**Phát hiện.** Đếm lỗi 1205/1213 theo mã vendor; soát code bắt `SQLException` rồi đi tiếp.

**Xử lý.** Coi 1205 như lỗi phải rollback **toàn bộ** ở phía ứng dụng, retry cả đơn vị công việc với backoff và khoá idempotency.

```java
catch (SQLException e) {
    con.rollback();                               // cả 1205 lẫn 1213
    int code = e.getErrorCode();
    if ((code == 1205 || code == 1213) && attempt < MAX) return retry();
    throw e;
}
```

Spring mặc định rollback khi `RuntimeException` thoát khỏi method; nếu bạn nuốt exception bên trong thì transaction vẫn commit ◇.

> [!question]- Hiểu lầm: "Thấy exception là database đã rollback"
> Chỉ đúng với một số lỗi. Duplicate key và lock wait timeout mặc định chỉ huỷ câu lệnh. [S17]

> [!question]- Tự kiểm: vì sao retry chỉ riêng câu `UPDATE` sau 1213 là sai?
> Cả transaction đã mất; chạy lại một câu sẽ commit một phần công việc.

### 8.2 Một connection "Sleep" làm cả bảng đứng

**Hiện tượng.** `ALTER TABLE` treo, rồi mọi `SELECT` mới trên bảng đó cũng treo.

**Nguyên nhân.** Transaction mở (dù chỉ đọc) giữ metadata lock; `ALTER` chờ lock exclusive; người đến sau xếp sau `ALTER`.

**Đo** (đã chạy): A `BEGIN; SELECT`, để yên. `ALTER TABLE` ở trạng thái `Waiting for table metadata lock`; một `SELECT` mới với `lock_wait_timeout=2` lỗi 1205. `performance_schema.metadata_locks` hiện `SHARED_READ GRANTED`, `SHARED_UPGRADABLE GRANTED`, `EXCLUSIVE PENDING`. Session A hiện `Sleep`, không có gì trong cột câu lệnh.

**Phát hiện.** Join `metadata_locks` với `threads`, tìm transaction cũ nhất ([[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03]]).

**Xử lý phía ứng dụng.** Không gọi HTTP hay chờ người dùng trong transaction; bật `leakDetectionThreshold` của pool ◇; tắt Open-Session-in-View nếu nó kéo dài connection ◇; DDL chạy với `lock_wait_timeout` ngắn rồi retry.

> [!question]- Tự kiểm: `socketTimeout` có giúp gì cho session A không?
> Không. A không đang đọc mạng; nó đang rỗi trong transaction.

### 8.3 Kết nối đã chết mà pool không biết

**Hiện tượng.** Request đầu tiên sau giờ thấp điểm lỗi "communications link failure".

**Nguyên nhân.** Server, proxy hoặc thiết bị mạng đóng kết nối rỗi.

**Đo** (đã chạy): `SET wait_timeout=2`, chờ 5 giây, `SELECT 1` nhận `ERROR 4031 ... disconnected by the server because of inactivity`.

**Giới hạn.** Client chỉ biết khi chạm vào socket. Nếu gói `COMMIT` đã đi mà phản hồi mất, ứng dụng **không biết** transaction đã commit hay chưa.

**Xử lý.** `maxLifetime` và `keepaliveTime` ngắn hơn mọi ngưỡng idle trên đường đi [S6]; không dựa vào `autoReconnect` [S14]; thao tác ghi quan trọng mang khoá idempotency để retry an toàn.

> [!question]- Tự kiểm: retry mù một `INSERT` sau lỗi lúc commit gây gì?
> Có thể tạo bản ghi trùng.

### 8.4 Gói quá lớn

**Hiện tượng.** Batch chạy tốt ở test, lỗi 1153 ở production.

**Nguyên nhân.** Một câu lệnh (hay một gói) vượt `max_allowed_packet` của server.

**Đo** (đã chạy): đặt giới hạn 1 MiB, gửi câu chứa chuỗi 2 triệu ký tự: `ERROR 1153 (08S01) Got a packet bigger than 'max_allowed_packet' bytes`. SQLState `08` là lớp lỗi kết nối.

**Giới hạn và xử lý.** Driver khởi tạo `maxAllowedPacket` từ server nếu không đặt. [S16] Chia batch theo **số byte** chứ không chỉ số dòng; tài liệu cũng cảnh báo stream không khai độ dài làm driver không ước lượng được cỡ batch. [S5]

> [!question]- Tự kiểm: tăng `max_allowed_packet` lên 1 GiB có phải lời giải?
> Không; nó cho phép một câu lệnh chiếm rất nhiều bộ nhớ, replication cũng phải mang theo ◇.

### 8.5 `OutOfMemoryError` khi xuất dữ liệu

**Nguyên nhân.** Mặc định nạp hết result set; `setFetchSize` dương không có tác dụng khi chưa bật `useCursorFetch`. [S8]

**Phát hiện.** Heap dump đầy mảng byte của row; thời gian tới dòng đầu tiên gần bằng tổng thời gian ◇.

**Xử lý.** Chọn một trong ba:

| Cách | Lợi | Giá |
|---|---|---|
| Keyset pagination | transaction ngắn, retry được | cần khoá sắp xếp; không có snapshot chung |
| Streaming | ít bộ nhớ nhất | chiếm connection, giữ lock/snapshot tới khi đọc xong [S8] |
| Cursor fetch | lô có kiểm soát | server có thể phải vật chất hoá kết quả ◇ |

Consumer chậm trong lúc streaming còn có thể chạm `net_write_timeout` (60 giây trên lab) ◇.

> [!question]- Tự kiểm: vì sao xuất 10 triệu dòng bằng streaming có thể làm undo phình?
> Snapshot mở suốt thời gian đọc nên purge bị chặn; xem [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19]].

### 8.6 Cạn `max_prepared_stmt_count`

**Hiện tượng.** Lỗi 1461 xuất hiện rải rác sau khi scale thêm pod.

**Nguyên nhân.** Công thức ở mục 2.2; giới hạn tính trên toàn server. [S4]

**Đo** (đã chạy): đặt giới hạn 2, `PREPARE` câu thứ ba nhận `ERROR 1461 ... Can't create more than max_prepared_stmt_count statements`.

**Phát hiện.** `SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'`.

**Xử lý.** Tính ngân sách trước khi bật cache; SQL sinh động (danh sách `IN` dài ngắn khác nhau) tạo nhiều câu khác nhau, nên đệm số tham số, ví dụ `hibernate.query.in_clause_parameter_padding` ◇.

> [!question]- Tự kiểm: `emulateUnsupportedPstmts=true` có che được lỗi này không?
> Theo tài liệu, khi không prepare được thì hành vi tuỳ thuộc tính đó: rơi về client-side hoặc báo lỗi. [S3] Đừng dựa vào nó mà không thử.

---

## 9. Cấu hình khởi điểm

Đây là gợi ý để đo, không phải mặc định tối ưu cho mọi tải:

```properties
spring.datasource.url=jdbc:mysql://db:3306/app?sslMode=VERIFY_IDENTITY\
  &connectTimeout=3000&socketTimeout=60000\
  &connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true\
  &cachePrepStmts=true&prepStmtCacheSize=250&prepStmtCacheSqlLimit=2048\
  &useServerPrepStmts=true&rewriteBatchedStatements=true
spring.datasource.hikari.maximum-pool-size=20
spring.datasource.hikari.max-lifetime=1500000
spring.datasource.hikari.keepalive-time=120000
spring.datasource.hikari.connection-timeout=2000
```

Kiểm trước khi áp: ngân sách prepared statement; code nào dựa vào update count của batch upsert; chứng chỉ có đúng hostname; ứng dụng nào đang dựa vào `NOW()` theo giờ địa phương.

---

## 10. Lab tự chạy (phía server)

> [!info] Đã chạy thật bằng CLI `mysql` trên MySQL 8.0.46. Phần driver chưa chạy.

Hai terminal cho vấn đề 8.1:

```sql
-- chuẩn bị
CREATE TABLE acc(id INT PRIMARY KEY, bal INT); INSERT INTO acc VALUES(1,0),(2,0);
CREATE TABLE log(id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(20));
-- terminal A
BEGIN; UPDATE acc SET bal=bal+1 WHERE id=1;
-- terminal B
SET innodb_lock_wait_timeout=2; BEGIN;
INSERT INTO log(v) VALUES('truoc');
UPDATE acc SET bal=bal+1 WHERE id=1;   -- 1205
INSERT INTO log(v) VALUES('sau'); COMMIT;
SELECT v FROM log;                     -- truoc, sau
```

Để kiểm phần driver khi có Connector/J: bật `general_log` trên instance thử, chạy cùng một batch với và không có `rewriteBatchedStatements`, và xem log có một hay nhiều câu; làm tương tự với `useServerPrepStmts` để thấy `Prepare`/`Execute` thay cho `Query`. Đây là **kỳ vọng theo tài liệu, chưa chạy**.

---

## 11. Checklist

- [ ] `socketTimeout` và `connectTimeout` khác 0.
- [ ] `maxLifetime` ngắn hơn mọi ngưỡng cắt idle.
- [ ] Retry cả transaction cho 1205 và 1213; ghi có khoá idempotency.
- [ ] Batch insert: biết Hibernate có đang dùng `IDENTITY` hay không.
- [ ] Truy vấn lớn dùng keyset, streaming hoặc cursor một cách có chủ đích.
- [ ] Múi giờ: một quy ước chung cho JVM, session và kiểu cột.
- [ ] `sslMode` từ `VERIFY_CA` trở lên khi đi qua mạng không tin cậy.
- [ ] Ngân sách `max_prepared_stmt_count` đã tính theo số pod tối đa.
- [ ] Không có I/O bên ngoài trong transaction.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]]
- [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO]]
- [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản, yêu cầu server/JRE | S1, S2 |
| Prepared statement, cache, batch | S3–S7 |
| Result set, query timeout | S8 |
| Thời gian và múi giờ, kiểu | S9–S11 |
| 9.0.0: `ReentrantLock`, auth plugin | S12 |
| TLS, `autoReconnect`, replica routing, networking | S13–S16 |
| Phạm vi rollback | S17 |

- **S1** https://dev.mysql.com/doc/relnotes/connector-j/en/news-26-x.html
- **S2** https://dev.mysql.com/doc/connector-j/en/connector-j-versions.html
- **S3** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-prepared-statements.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/sql-prepared-statements.html
- **S5** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-performance-extensions.html
- **S6** https://github.com/brettwooldridge/HikariCP/blob/dev/README.md
- **S7** https://docs.hibernate.org/orm/5.1/userguide/html_single/chapters/batch/Batching.html
- **S8** https://dev.mysql.com/doc/connector-j/en/connector-j-reference-implementation-notes.html
- **S9** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-datetime-types-processing.html
- **S10** https://dev.mysql.com/doc/connector-j/en/connector-j-time-instants.html
- **S11** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-result-sets.html
- **S12** https://dev.mysql.com/doc/relnotes/connector-j/en/news-9-0-0.html
- **S13** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-security.html
- **S14** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-high-availability-and-clustering.html
- **S15** https://dev.mysql.com/doc/connector-j/en/connector-j-source-replica-replication-connection.html
- **S16** https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-networking.html
- **S17** https://dev.mysql.com/doc/refman/8.4/en/innodb-error-handling.html

> Lưu ý trung thực: (1) **Không có lab nào chạy Connector/J**; số đo batch là của CLI. (2) Lab server là 8.0.46, không phải 8.4. (3) Nguồn S7 là tài liệu Hibernate 5.1; chưa mở được mục tương ứng của bản hiện hành. Trang S16 tự ghi số phiên bản driver khác với bản hiện hành, hãy đối chiếu trên bản bạn dùng. (4) ◇ chưa kiểm chứng: khoảng cách batch qua mạng; hành vi `fetchSize` của PostgreSQL JDBC; Spring với `readOnly` và exception bị nuốt; `tcpKeepAlive` chậm; phạm vi `max_execution_time`; mặc định `lock_wait_timeout`; `leakDetectionThreshold`, Open-Session-in-View, `in_clause_parameter_padding`; vật chất hoá cursor; `net_write_timeout` khi streaming; dấu hiệu OOM; tác động của gói lớn lên replication. (5) Mục 9 là gợi ý thiết kế, chưa đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
