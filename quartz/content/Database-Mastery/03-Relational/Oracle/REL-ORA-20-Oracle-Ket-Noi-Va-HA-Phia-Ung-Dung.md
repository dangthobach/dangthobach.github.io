---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, listener, service, drcp, fan, application-continuity, transaction-guard, jdbc, ucp, java, learning]
aliases: [Oracle connection, Oracle DRCP, Oracle FAN, Application Continuity, Transaction Guard, Oracle JDBC HA]
---

# REL-ORA-20 — Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC

> **Bài này dành cho ai?** Bạn viết service Java nối vào Oracle, đã có cluster hoặc standby, nhưng khi failover ứng dụng vẫn treo, lỗi hàng loạt, hoặc không biết giao dịch cuối đã vào hay chưa.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. RAC và Data Guard phía server ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]]; process và bộ nhớ ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một kết nối đi từ client tới server process qua những ai?
> 2. Dedicated, shared server và DRCP khác nhau ở đâu?
> 3. Vì sao phải nối vào service chứ không phải SID?
> 4. FAN cứu ứng dụng khỏi điều gì mà timeout không cứu được?
> 5. Transaction Guard và Application Continuity giải quyết hai bài toán nào?
> 6. Cấu hình JDBC nào ảnh hưởng trực tiếp tới round trip và parse?

> [!summary] TL;DR
> 1. LREG đăng ký instance và service với listener; listener chỉ làm việc lúc thiết lập kết nối. [S1][S2]
> 2. Dedicated: mỗi kết nối một server process. DRCP: pool server ở database, do connection broker quản, dùng chung giữa nhiều middle tier. [S1][S3][S4]
> 3. FAN báo sự kiện lên/xuống để pool phá kết nối chết và rút kết nối khi bảo trì. [S6]
> 4. Transaction Guard trả lời "commit đã xảy ra chưa"; Application Continuity replay request. [S7][S8]
> 5. AC trên Enterprise Edition cần option Active Data Guard, RAC One Node hoặc RAC. [S10]
> 6. JDBC mặc định fetch 10 hàng; dùng batching chuẩn. [S9]

---

## 0. Ẩn dụ: tổng đài, số nội bộ và giấy biên nhận

Listener là lễ tân: nhận cuộc gọi, chuyển máy rồi buông. Service là số nội bộ của phòng ban: người gọi không cần biết hôm nay ai trực. FAN là loa thông báo "tầng 3 đóng cửa", để không ai đứng gõ cửa vô ích. Transaction Guard là giấy biên nhận: mất liên lạc giữa chừng vẫn tra được hồ sơ đã nộp chưa.

> [!note] Ghi chú phiên bản và giấy phép (kiểm tra ngày 2026-12-24)
> Nguồn chủ yếu là tài liệu 26ai; trang listener [S2] và Licensing [S10] là bản 19c. Với driver 26ai, AC được bật sẵn trên mọi data source của driver; driver 19c trở xuống phải dùng `oracle.jdbc.replay.OracleDataSourceImpl`. [S7] Theo bảng giấy phép 19c: Application Continuity không có ở SE2, và trên EE cần thêm option; Transaction Guard không cần option trên EE và không có ở SE2. [S10]

---

## 1. Thiết lập kết nối

![[Database-Mastery/assets/dbm-rel-ora-20-mo-hinh-ket-noi.svg]]

### 1.1 Listener và đăng ký service

Listener là process riêng trên máy database, nhận yêu cầu kết nối và chuyển tới dịch vụ được hỗ trợ; mặc định nghe TCP 1521. **LREG** đăng ký service động; `LOCAL_LISTENER` dùng khi không phải địa chỉ mặc định, `REMOTE_LISTENER` đăng ký với listener máy khác, thường trong RAC (SCAN). [S2] Listener chưa chạy thì LREG định kỳ thử lại. [S1]

Hệ quả vận hành: sau khi listener khởi động lại có thể có một khoảng ngắn service chưa được đăng ký, client nhận `ORA-12514` ◇.

**Connection khác session.** Connection là đường truyền vật lý; session là trạng thái đăng nhập trong instance, và một connection có thể có 0, 1 hoặc nhiều session. [S1]

### 1.2 Ba mô hình server

| Mô hình | Cơ chế | Hợp khi |
|---|---|---|
| Dedicated | Mỗi kết nối một server process, UGA ở PGA [S1] | Ít kết nối, batch [S4] |
| Shared server | Client nối dispatcher; request vào queue, shared server rảnh thì xử lý; UGA ở vùng dùng chung [S1] | Số kết nối trung bình [S4] |
| DRCP | Broker cho client mượn pooled server rồi nhận lại [S4] | Rất nhiều kết nối, phần lớn nhàn rỗi [S3][S4] |

Ví dụ trong tài liệu: 30 pool ở middle tier, mỗi pool tối thiểu 200 kết nối là 6000 server process, trong khi chỉ khoảng 300 đang hoạt động. [S3] So với PostgreSQL ◇: DRCP đóng vai gần với PgBouncer nhưng nằm trong database.

### 1.3 Bật DRCP và những chỗ hay sai

```sql
EXEC DBMS_CONNECTION_POOL.START_POOL();
```

```
jdbc:oracle:thin:@//dbhost:1521/orders_svc:POOLED
```

Phía JDBC cần đặt `oracle.jdbc.DRCPConnectionClass` và `(SERVER=POOLED)` hoặc hậu tố `:POOLED`; vẫn cần pool phía client (ví dụ UCP). Cùng connection class thì pooled server được chia sẻ giữa nhiều pool. [S3]

- **Connection class** là tên logic chặn việc chia sẻ session ra ngoài nhóm. **Purity** `SELF` tái dùng session, `NEW` đòi session mới; tài liệu mô tả bằng OCI, và cho phép ép bằng `POOL_CONNECTION_CLASS`, `POOL_PURITY` trong connect data. [S4]
- **Implicit connection pooling**: `POOL_BOUNDARY=STATEMENT` hoặc `TRANSACTION` cho phép trả server ở ranh giới đó; bị bỏ qua nếu không có `SERVER=POOLED`. Chọn `TRANSACTION` khi ứng dụng giữ state như cursor đang fetch dở, temporary table. [S4]
- `MAX_TXN_THINK_TIME` giới hạn client nhàn rỗi khi đang giữ giao dịch. [S4]
- Theo dõi qua `V$CPOOL_STATS`, `V$CPOOL_CC_STATS` (trong CDB là `GV$` từ root). [S4]

---

## 2. Service

Service là tên logic cho một khối lượng công việc. Ứng dụng nối bằng **service name**, không bằng SID hay instance name: đó là điều kiện của FCF và AC, và URL chứa SID khi bật FCF sẽ ném exception. [S6][S7] Đừng dùng service mặc định trùng `DB_NAME` cho ứng dụng cần AC. [S7]

Thuộc tính HA đặt trên service [S7]:

| Thuộc tính | Ý nghĩa |
|---|---|
| `FAILOVER_TYPE` | `TRANSACTION` (AC) hoặc `AUTO` (TAC) |
| `COMMIT_OUTCOME=TRUE` | Bật Transaction Guard |
| `REPLAY_INITIATION_TIMEOUT` | Giới hạn thời gian được bắt đầu replay |
| `FAILOVER_RETRIES`, `FAILOVER_DELAY` | Tổng chờ tối đa bằng tích hai số |
| `FAILOVER_RESTORE` | Khôi phục trạng thái đầu trước replay |
| `aq_ha_notifications=TRUE` | Phát FAN |

RAC tạo service bằng `srvctl add service`; single instance dùng `DBMS_SERVICE`. [S7] Tách service theo loại tải (OLTP, batch, report) cho phép di chuyển và đo từng loại riêng ◇.

---

## 3. Connect descriptor: giới hạn thời gian chờ

```
(DESCRIPTION=
  (CONNECT_TIMEOUT=10)(TRANSPORT_CONNECT_TIMEOUT=1000ms)
  (RETRY_COUNT=20)(RETRY_DELAY=3)
  (ADDRESS_LIST=(LOAD_BALANCE=ON)(ADDRESS=(PROTOCOL=TCP)(HOST=scan-a)(PORT=1521)))
  (ADDRESS_LIST=(LOAD_BALANCE=ON)(ADDRESS=(PROTOCOL=TCP)(HOST=scan-b)(PORT=1521)))
  (CONNECT_DATA=(SERVICE_NAME=orders_svc)))
```

Con số là minh hoạ, không phải khuyến nghị. [S5]:

- `TRANSPORT_CONNECT_TIMEOUT`: thời gian chạm tới listener ở mỗi `ADDRESS`, quá thì thử địa chỉ kế.
- `CONNECT_TIMEOUT`: trần cho cả một lần thử tới một `ADDRESS`, gồm redirect SCAN và server process; phải lớn hơn giá trị trên.
- `RETRY_COUNT`/`RETRY_DELAY`: lặp lại cả danh sách, giúp qua quãng switchover.
- `LOAD_BALANCE=ON`: xáo thứ tự địa chỉ SCAN.
- `EXPIRE_TIME` (client 19c+): giữ kết nối nhàn rỗi không bị firewall cắt.

Các timeout này chỉ lo lúc **thiết lập** kết nối. Kết nối đang chờ phản hồi từ node đã chết cần FAN hoặc read timeout ở tầng driver (`oracle.jdbc.ReadTimeout`) ◇.

---

## 4. FAN và Fast Connection Failover

FAN đẩy sự kiện từ cluster/Data Guard tới client qua ONS. UCP phản ứng [S6]:

- **Down ngoài kế hoạch:** cắt kết nối mạng của kết nối cũ (đang mượn lẫn rảnh) và loại khỏi pool; giao dịch đang chạy nhận exception.
- **Down có kế hoạch:** bỏ kết nối rảnh ngay, kết nối đang mượn bị đánh dấu và bỏ khi trả lại, để giao dịch đang dở hoàn tất.
- **Up:** tạo kết nối tới instance mới khi cần.

```java
PoolDataSource pds = PoolDataSourceFactory.getPoolDataSource();
pds.setConnectionFactoryClassName("oracle.jdbc.pool.OracleDataSource");
pds.setURL(url);                                  // dùng service name
pds.setFastConnectionFailoverEnabled(true);       // mặc định tắt
pds.setONSConfiguration("nodes=n1:6200,n2:6200"); // tuỳ môi trường
```

Yêu cầu: UCP, service name, RAC hoặc Data Guard 12.1+, ONS truy cập được. [S6] Pool khác (HikariCP chẳng hạn) không tự hưởng phần xử lý FAN của UCP ◇: nó chỉ phát hiện kết nối chết khi kiểm tra hoặc khi lỗi.

---

## 5. Transaction Guard và Application Continuity

![[Database-Mastery/assets/dbm-rel-ora-20-failover.svg]]

### 5.1 Vấn đề "commit mất phản hồi"

Phản hồi commit không bền: client mất kết nối thì không biết giao dịch đã vào chưa, gửi lại có thể áp dụng hai lần. [S8]

Transaction Guard gắn cho mỗi session một **LTXID**, được lưu cùng commit. Trên session **mới**, `DBMS_APP_CONT.GET_LTXID_OUTCOME` trả hai cờ `COMMITTED` và `USER_CALL_COMPLETED`, đồng thời **chặn** LTXID đó để bản đang bay không commit muộn được. [S8]

| `COMMITTED` | `USER_CALL_COMPLETED` | Nên làm [S8] |
|---|---|---|
| true | true | Trả kết quả |
| true | false | Trả kèm cảnh báo: out bind, row count có thể thiếu |
| false | | Dọn dẹp rồi gửi lại, hoặc trả "chưa commit" |

Luật dùng: chỉ tra khi lỗi là **recoverable**; không gọi trên session còn sống; không cất LTXID để dùng sau. Outcome được giữ theo `RETENTION_TIMEOUT` (mặc định 86400 giây, tối đa 30 ngày). [S8]

### 5.2 Application Continuity

AC ghi lại lời gọi trong một **request** và replay trên kết nối mới, dựa trên Transaction Guard. Request bắt đầu khi mượn kết nối từ UCP và kết thúc khi trả; hoặc gọi tường minh `beginRequest()`/`endRequest()`. [S7]

- **TAC** (`FAILOVER_TYPE=AUTO`): tự theo dõi state và suy ra ranh giới request khi không còn giao dịch mở, không cần sửa mã. [S7]
- **AC** (`TRANSACTION`): ứng dụng chịu trách nhiệm ranh giới. [S7]
- Callback khởi tạo kết nối phải idempotent, không commit/rollback; callback lỗi thì replay bị tắt trên kết nối đó. [S7]
- Giá trị thay đổi mỗi lần gọi (`SYSDATE`, `SYS_GUID`, `sequence.NEXTVAL`) cần grant `KEEP` thì replay mới giữ giá trị cũ. [S7]
- `ALTER SESSION SET CONTAINER` không được hỗ trợ; kết nối tham gia XA bị tắt replay tới request kế. [S7]

---

## 6. JDBC: những điểm ảnh hưởng trực tiếp tới hiệu năng

| Việc | Cơ chế | Ghi chú |
|---|---|---|
| Fetch size | Mặc định 10 hàng mỗi lần lấy [S9] | 10.000 hàng tốn cỡ 1.000 round trip ◇ |
| Batching | `addBatch`/`executeBatch`, tắt auto-commit [S9] | Update batching riêng của Oracle đã thành no-op từ 12.2 [S9] |
| Statement cache | Khoá theo chuỗi SQL giống hệt; bật bằng `setImplicitCachingEnabled`, chỉnh `setStatementCacheSize` [S11] | Giảm tạo cursor và parse lặp [S11] |
| Bind | Dùng `PreparedStatement` | [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08]] |

```java
con.setAutoCommit(false);
try (PreparedStatement ps = con.prepareStatement(
        "insert into reading(sensor_id, val) values (?, ?)")) {
  for (Reading r : batch) { ps.setLong(1, r.id()); ps.setDouble(2, r.val()); ps.addBatch(); }
  ps.executeBatch();
}
con.commit();
```

---

## 7. Những vấn đề hóc búa

### 7.1 Bão kết nối sau restart

**Hiện tượng.** Instance vừa lên lại thì CPU bão hoà, đăng nhập mất hàng chục giây, `ORA-00020` ◇.

**Cơ chế.** Mỗi kết nối dedicated là một process [S1]; hàng chục pool cùng nạp lại tạo hàng nghìn process và phiên xác thực cùng lúc ◇.

**Đo.** `V$PROCESS`, `V$SESSION` theo `machine`/`program`; log listener ◇.

**Xử lý và giới hạn.** Pool cỡ cố định, nhỏ (theo số core database, không theo số thread); tăng dần khi khởi động; DRCP khi phần lớn kết nối nhàn rỗi [S3]. DRCP không giúp nếu hầu hết kết nối đều đang chạy SQL.

### 7.2 Failover xong mà thread vẫn treo nhiều phút

**Hiện tượng.** Database đã chuyển sau 30 giây, ứng dụng đứng 15 phút.

**Cơ chế.** Node chết không gửi gói đóng TCP; thread chờ đọc theo timeout của hệ điều hành ◇. FAN báo down để pool cắt socket chủ động. [S6]

**Đo.** Thread dump thấy stack đứng ở đọc socket; log UCP/ONS không có sự kiện ◇.

**Xử lý.** Bật FCF, mở cổng ONS; đặt read timeout như lưới đỡ ◇ (đặt quá ngắn sẽ giết truy vấn dài hợp lệ); diễn tập bằng cách rút node, không chỉ `shutdown immediate`.

### 7.3 Không biết đơn hàng đã tạo chưa

**Hiện tượng.** Client nhận lỗi ở `commit()`; retry tạo đơn trùng.

**Cơ chế.** Phản hồi commit không bền. [S8]

**Đo.** Truy vấn trùng theo khoá nghiệp vụ.

**Xử lý.** Transaction Guard hoặc AC trên Oracle; độc lập với database thì idempotency key với unique constraint. Giới hạn: TG chỉ nói về commit của một session, không bảo đảm chuỗi nhiều giao dịch hay hệ thống khác ◇.

### 7.4 Replay làm tác dụng phụ chạy hai lần, hoặc replay không xảy ra

**Hiện tượng.** Khách nhận hai email; hoặc failover vẫn lỗi dù đã bật AC.

**Cơ chế.** `UTL_SMTP`, `UTL_HTTP` là tác dụng ngoài database, tài liệu khuyên cân nhắc tắt replay; tương tự với mã phụ thuộc đồng hồ middle tier, cache ROWID, khoá `DBMS_LOCK`. [S7] Replay cũng không xảy ra khi request không có ranh giới (kết nối giữ mãi, không trả pool) ◇.

**Đo.** `getReplayStatistics()` trên data source hoặc connection. [S7]

**Xử lý.** `disableReplay()` cho đoạn có tác dụng phụ [S7]; trả kết nối về pool sau mỗi đơn vị công việc; đẩy tác dụng phụ ra outbox.

### 7.5 State rò giữa người dùng khi dùng pool và DRCP

**Hiện tượng.** Request này thấy `NLS`, application context hoặc package state của request trước; hoặc temporary table trống bất ngờ.

**Cơ chế.** Session được tái dùng (`SELF`) [S4]; package state sống theo session ([[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]]). Ngược lại, với implicit pooling `STATEMENT`, state có thể mất giữa hai câu lệnh ◇.

**Đo.** Ghi `SID`, `sys_context` ở đầu request để so ◇.

**Xử lý.** Đặt context ở đầu mỗi request và xoá ở cuối; connection class riêng cho từng ứng dụng [S3][S4]; chọn `POOL_BOUNDARY` theo lượng state [S4].

### 7.6 Bảo trì "rolling" mà vẫn lỗi

**Hiện tượng.** Vá từng node, ứng dụng vẫn nhận lỗi hàng loạt.

**Cơ chế.** Tắt instance mà không chuyển service trước thì là down ngoài kế hoạch; chỉ down có kế hoạch mới cho kết nối đang mượn hoàn tất. [S6] Request dài hơn thời gian drain vẫn bị cắt ◇.

**Đo.** Đếm session theo service trên instance sắp dừng (`GV$SESSION`).

**Xử lý.** Dừng/di chuyển service trước với `drain_timeout`, rồi mới tắt instance; `oracle.ucp.PlannedDrainingPeriod` điều chỉnh việc đóng kết nối phía UCP [S6]. Ứng dụng phải trả kết nối, nếu không không có gì để drain.

### 7.7 Sau switchover nối vào standby

**Hiện tượng.** Lỗi ghi vào database read-only ◇ dù connect string có cả hai site.

**Cơ chế.** Service không gắn vai trò nên mở trên cả nơi không nên ◇; client chỉ chọn theo địa chỉ nào trả lời.

**Đo.** `SELECT sys_context('USERENV','DATABASE_ROLE') FROM dual;` ◇

**Xử lý.** Service theo vai trò (chỉ khởi động ở primary) và `RETRY_COUNT` đủ phủ thời gian chuyển [S5]; đo thời gian switchover thật để đặt tham số.

---

## 8. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng. Lab FAN/AC cần RAC hoặc Data Guard và license tương ứng.

1. **Đăng ký service.** `lsnrctl services` trước và sau khi tạo service bằng `DBMS_SERVICE`; kỳ vọng tên mới xuất hiện sau khi start.
2. **Dedicated và DRCP.** Mở 200 kết nối nhàn rỗi, đếm `V$PROCESS`; lặp lại với `:POOLED`. Kỳ vọng số server process thấp hơn hẳn ở DRCP.
3. **Fetch size.** Đọc 100.000 hàng với fetch size 10 rồi 500, so `SQL*Net roundtrips` trong `V$MYSTAT`. Kỳ vọng giảm mạnh.
4. **Commit mơ hồ.** Lấy LTXID, `ALTER SYSTEM KILL SESSION` sau commit, gọi `GET_LTXID_OUTCOME` từ session khác; kỳ vọng `COMMITTED` true.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Listener chết là mọi kết nối đang mở chết theo."
> Listener phục vụ lúc thiết lập; kết nối đã chuyển cho server process không đi qua nó ◇.

> [!question]- "Có `RETRY_COUNT` là đủ HA."
> Chỉ giúp kết nối mới. Kết nối đang treo cần FAN hoặc timeout.

> [!question]- "AC tự động an toàn cho mọi mã."
> Có giới hạn và tác dụng phụ cần tắt replay. [S7]

> [!question]- "DRCP thay được pool phía client."
> Tài liệu JDBC yêu cầu đi cùng pool client. [S3]

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao `GET_LTXID_OUTCOME` phải gọi từ session mới?
> Nó chặn LTXID; gọi trên session sống sẽ chặn chính session đó commit. [S8]

> [!question]- Câu 2. Down có kế hoạch khác ngoài kế hoạch thế nào ở UCP?
> Kết nối đang mượn được dùng xong rồi mới bỏ. [S6]

> [!question]- Câu 3. Vì sao replay cần `KEEP SEQUENCE`?
> Để `NEXTVAL` lúc replay giữ giá trị ban đầu. [S7]

## 11. Checklist

- [ ] Nối bằng service riêng cho ứng dụng, không SID.
- [ ] Connect string có timeout và retry đã đo.
- [ ] Biết pool nào xử lý FAN; ONS thông.
- [ ] Thao tác ghi quan trọng có cách trả lời "đã commit chưa".
- [ ] Đã kiểm license trước khi bật AC.
- [ ] Fetch size, batch, statement cache được đặt có chủ đích.
- [ ] Diễn tập cả bảo trì có kế hoạch lẫn mất node đột ngột.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17]] — sequence `KEEP`

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Dedicated, shared server, connection và session, LREG | [S1](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/process-architecture.html) |
| Listener, cổng 1521, `LOCAL_LISTENER`, `REMOTE_LISTENER`, SCAN | [S2](https://docs.oracle.com/en/database/oracle/oracle-database/19/netag/configuring-and-administering-oracle-net-listener.html) |
| DRCP với JDBC, connection class, ví dụ số process | [S3](https://docs.oracle.com/en/database/oracle/oracle-database/26/jjdbc/database-resident-connection-pooling.html) |
| Broker, purity, implicit pooling, view thống kê | [S4](https://docs.oracle.com/en/database/oracle/oracle-database/26/adfns/performance-and-scalability.html) |
| Tham số connect descriptor | [S5](https://docs.oracle.com/en/database/oracle/oracle-database/26/haovw/oracle-net-tns-string-parameters.html) |
| Fast Connection Failover | [S6](https://docs.oracle.com/en/database/oracle/oracle-database/26/jjucp/fast-connection-failover.html) |
| Application Continuity, TAC, thuộc tính service, giới hạn | [S7](https://docs.oracle.com/en/database/oracle/oracle-database/26/jjdbc/application-continuity.html) |
| Transaction Guard | [S8](https://docs.oracle.com/en/database/oracle/oracle-database/26/adfns/transaction-guard.html) |
| Fetch size, batching | [S9](https://docs.oracle.com/en/database/oracle/oracle-database/26/jjdbc/performance-extensions.html) |
| Giấy phép AC và Transaction Guard | [S10](https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html) |
| Statement cache | [S11](https://docs.oracle.com/en/database/oracle/oracle-database/26/jjdbc/statement-and-resultset-caching.html) |

> Lưu ý trung thực: không lab nào được chạy; tài liệu đọc qua công cụ tóm tắt, S4 và S10 chỉ đọc một phần. Giấy phép DRCP và FAN chưa tra được. Mã Java và connect descriptor là minh hoạ, chưa biên dịch hay chạy. Mục ◇ chưa đối chiếu: `ORA-12514`, `ORA-00020`, `ReadTimeout`, hành vi TCP, HikariCP, so sánh PgBouncer, vai trò service sau switchover, các cách đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-20-MySQL-Phia-Ung-Dung-Connector-J|REL-MY-20 MySQL phía ứng dụng: Connector/J]] · [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|KV-05 Redis: pattern và ngữ nghĩa]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
