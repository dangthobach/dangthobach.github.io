---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, cloud-native, serverless, autoscaling, cold-start, connection-pooling, rds-proxy]
aliases: [Serverless database, scale to zero, cold start database, connection pinning, Aurora Serverless v2]
---

# CLOUD-03 — Serverless và autoscaling: cold start, connection, giới hạn

> **Bài này dành cho ai?** Bạn định đặt một ứng dụng Java trên database "serverless" hoặc gọi database từ FaaS, và cần biết phần nào thật sự co giãn, phần nào không.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Cloud-native. Bài trước: [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]] · [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Serverless" trong database gồm những cơ chế co giãn nào, khác nhau ở đâu?
> 2. Autoscaling dựa trên tín hiệu gì, và vì sao luôn đi sau tải?
> 3. Cold start gồm những khoản chi phí nào?
> 4. Điều gì âm thầm ngăn compute tắt, làm bạn vẫn trả tiền?
> 5. Vì sao có pooler mà connection vẫn cạn?
> 6. Giới hạn nào không co giãn theo?

> [!summary] TL;DR
> 1. Có hai kiểu: **co giãn compute của một engine** (Aurora Serverless v2, Neon) và **dịch vụ tính theo request** (DynamoDB on-demand).
> 2. Aurora Serverless v2 đo bằng **ACU** (khoảng 2 GiB RAM kèm CPU và mạng), tăng bước từ 0,5 ACU; có thể xuống 0. [R1]
> 3. Scale-to-zero đổi tiền lấy độ trễ: Neon công bố vài trăm ms [R3]; Aurora khoảng 15 giây, từ 30 giây nếu ngủ quá 24 giờ. [R2]
> 4. Connection là tài nguyên **hữu hạn gắn trạng thái**. Pooler chỉ ghép kênh được khi session không mang trạng thái; nếu không thì **pinning**. [R5]
> 5. Một writer vẫn là một writer. Autoscaling không sửa query xấu, lock, hay hot key.

---

## 0. Ẩn dụ: taxi và xe nhà

Xe nhà (provisioned) luôn đậu sẵn, trả tiền cả khi không đi. Taxi (serverless) chỉ trả khi đi, nhưng phải chờ xe tới, xe đến thì cốp trống (cache lạnh), và giờ cao điểm cả thành phố cùng gọi.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Aurora Serverless v2: dải capacity cho phép tuỳ engine và platform version (0,5–128, 0,5–256, 0–256 hoặc 0–384 ACU). [R1] Auto-pause cần Aurora PostgreSQL 16.3, 15.7, 14.12, 13.15 trở lên hoặc Aurora MySQL 3.08.0 trở lên. [R2]
> - Neon: mặc định suspend sau 5 phút không hoạt động; chỉ compute tới 16 CU được scale-to-zero. [R3][R4]
> - Không lab nào được chạy: tôi không có tài khoản cloud.

---

## 1. Hai họ "serverless"

| | Co giãn compute của engine | Tính theo request |
|---|---|---|
| Ví dụ | Aurora Serverless v2, Neon | DynamoDB on-demand |
| Đơn vị co giãn | Kích thước **một** instance (scale dọc) | Partition và throughput (scale ngang) |
| Kết nối | TCP session có trạng thái | HTTP API, không có session |
| Cold start | Có khi scale-to-zero | Không có khái niệm tắt bảng ◇ |
| Trần điển hình | Một writer, max capacity, max_connections | Trần partition, quota tài khoản ([[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02]]) |

Điểm cốt lõi: với engine quan hệ, "autoscaling" là **đổi kích thước máy đang chạy**, không phải thêm máy ghi.

---

## 2. Aurora Serverless v2: co giãn tại chỗ

- Capacity đo mỗi giây, mỗi writer/reader co giãn độc lập; bước tối thiểu 0,5 ACU, capacity hiện tại càng lớn thì bước càng lớn. [R1]
- Tín hiệu: CPU, bộ nhớ, mạng, cùng các vấn đề hiệu năng mà tăng máy giải quyết được. Không cần chờ lúc rảnh, không làm gián đoạn thao tác đang chạy. [R1]
- **Buffer cache** lớn lên khi scale lên và co lại khi scale xuống. [R1]
- **Promotion tier 0 và 1:** reader bám theo kích thước writer để sẵn sàng tiếp quản; tier 2–15 co giãn độc lập. [R1]
- `max_connections` được đặt theo **max capacity**, để scale xuống không làm rớt kết nối đang dùng. [R1]

Hệ quả của điểm buffer cache: scale xuống là **vứt một phần cache**. Đặt min ACU quá thấp thì đợt tải đầu tiên vừa phải tăng máy vừa phải hâm cache.

Metric cần theo dõi: `ServerlessDatabaseCapacity` và `ACUUtilization`. [R1]

---

## 3. Scale-to-zero

Làm được vì compute không giữ trạng thái bền ([[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]]): Neon nêu đúng lý do đó, compute mới gắn lại vào lịch sử sẵn có. [R9]

![[Database-Mastery/assets/dbm-cloud-03-cold-start.svg]]

### 3.1 Aurora auto-pause [R2]

- Bật bằng min capacity 0 ACU; thời gian idle `SecondsUntilAutoPause` từ 300 giây (mặc định) tới 86.400 giây.
- Khi pause không tính tiền instance, **vẫn tính tiền storage**.
- Resume thường khoảng 15 giây; ngủ quá 24 giờ thì có thể 30 giây trở lên. Timeout kết nối phía client phải dài hơn.
- **Ngăn pause:** bất kỳ kết nối người dùng nào đang mở (kể cả idle); RDS Proxy gắn vào cluster; logical/binlog replication (writer và reader tier 0–1); cluster primary của global database; zero-ETL; Babelfish khi có hoạt động trên cổng T-SQL; patching/upgrade.

### 3.2 Neon [R3][R4]

- Suspend sau 5 phút (chỉnh được tuỳ gói), đánh thức ở truy vấn kế tiếp, thường **vài trăm ms**; chưa gồm độ trễ mạng và các dịch vụ khác trên đường đi.
- Logical replication **từ** Neon giữ compute thức khi còn subscriber.
- Khuyến nghị: tăng connection timeout và retry với exponential backoff.

### 3.3 Chi phí ẩn: sau khi "bật xong"

Ba thứ không quay lại cùng compute: **buffer cache** (mọi page phải lấy lại từ storage), **trạng thái session** (prepared statement, temp table, `SET`) và **plan/catalog cache** ◇. Con số "resume 15 giây" hay "vài trăm ms" chỉ tính tới lúc nhận được kết nối, không tính tới lúc p99 về bình thường.

---

## 4. Connection: thứ không tự co giãn

PostgreSQL dùng một process mỗi connection; mỗi connection tốn RAM và tranh chấp nội bộ. Trong khi đó FaaS hoặc một đợt scale-out pod tạo ra hàng nghìn client. Bảng của Neon cho thấy `max_connections` phụ thuộc kích thước compute: 112 ở 0,25 CU, 450 ở 1 CU, chặn trên 4.000 từ 9 CU. [R6] Nếu compute nhỏ lúc tải thấp, ngân sách connection cũng nhỏ.

### 4.1 Pooler ghép kênh theo transaction

![[Database-Mastery/assets/dbm-cloud-03-pooling-pinning.svg]]

- **RDS Proxy** mặc định tái dùng backend sau mỗi transaction (*multiplexing*); khi failover, giữ kết nối idle của ứng dụng, chỉ huỷ kết nối đang giữa transaction/câu lệnh, và xếp hàng request khi chưa có writer. [R7]
- **Neon** chạy PgBouncer `pool_mode=transaction`, `max_client_conn=10000`, `default_pool_size` bằng 90% `max_connections`, `max_prepared_statements=1000`, `query_wait_timeout=120`. [R6]

`max_client_conn=10000` **không** có nghĩa là chạy được 10.000 transaction cùng lúc: số transaction đồng thời vẫn bị chặn bởi pool size; phần dư nằm chờ, quá 120 giây thì lỗi. [R6]

### 4.2 Trạng thái session và pinning

Ghép kênh theo transaction nghĩa là hai transaction liên tiếp của bạn có thể chạy trên hai backend khác nhau.

| Tính năng | PgBouncer transaction mode của Neon [R6] | RDS Proxy với Aurora PostgreSQL [R5] |
|---|---|---|
| `SET` mức session | Không hỗ trợ | Ghim session |
| `SET LOCAL` trong transaction | Dùng được ◇ | Không ghim; nhưng `set_config(..., true)` thì ghim |
| `PREPARE`/`EXECUTE` bằng SQL | Không hỗ trợ | Ghim |
| Prepared statement mức protocol | Hỗ trợ (PgBouncer 1.22+) | Trang tài liệu không nói rõ |
| Temp table | `PRESERVE/DELETE ROWS` không hỗ trợ | Ghim |
| Advisory lock mức session | Không hỗ trợ | Ghim; bản `_xact_` không ghim |
| `LISTEN` | Không hỗ trợ | Ghim |
| `nextval`/`setval` | Không nêu | Trang tài liệu liệt kê là gây ghim |
| Câu lệnh > 16 KB | Không nêu | Ghim |

Với Aurora MySQL, prepared statement (cả text lẫn binary protocol), biến user/system, temp table, `GET_LOCK`, `LOCK TABLES` đều ghim. [R5]

**Pinned** nghĩa là backend bị gắn chặt với client đến hết session: pooler vẫn đứng đó nhưng không ghép kênh được nữa.

---

### 4.3 Tính ngân sách connection trước khi triển khai

Ví dụ giả định: dịch vụ đơn hàng chạy tối đa 40 pod, mỗi pod HikariCP `maximumPoolSize=10`, database Neon ở 1 CU.

| Đại lượng | Giá trị | Nhận xét |
|---|---|---|
| Client tối đa | 40 x 10 = 400 | |
| `max_connections` của compute | 450 [R6] | Kết nối trực tiếp: gần kịch trần |
| `default_pool_size` sau pooler | 90% của 450 = 405 [R6] | Là số backend cho mỗi cặp user/database theo cách PgBouncer tính pool ◇ |
| Nếu compute tối thiểu là 0,25 CU | 112 [R6] | 400 client trực tiếp không vào được |

Cách tính số backend **cần thiết** đi từ tải chứ không từ số pod (định luật Little): số transaction đồng thời ≈ thông lượng x thời gian giữ connection. 800 transaction mỗi giây, mỗi cái giữ 15 ms, cần trung bình 12 backend. Nếu một đoạn mã giữ transaction mở trong lúc gọi một API ngoài 500 ms, con số thành 400. Với pooler theo transaction, **độ dài transaction** là biến quyết định, không phải số client.

Hai quy tắc kéo theo:

- Không gọi HTTP, không chờ message, không chờ người dùng bên trong `@Transactional`.
- Đặt `idle_in_transaction_session_timeout` để một transaction bị bỏ quên không chiếm backend vô hạn ◇.

---

## 5. Những vấn đề hóc búa

### 5.1 Autoscaling đi sau tải

**Hiện tượng.** Đợt tăng đột ngột gây vài chục giây đến vài phút độ trễ cao dù max còn xa.

**Cơ chế.** Vòng điều khiển phản ứng theo tín hiệu đã xảy ra; bước scale lớn dần theo kích thước hiện tại, nên từ rất nhỏ leo lên chậm hơn [R1]; cache phải hâm. Đồng thời hàng đợi connection dài ra, client timeout rồi retry, làm tải thật tăng thêm.

**Giới hạn.** Không có bộ điều khiển phản ứng nào đoán được cú nhảy.

**Đo.** Vẽ chồng capacity, p99, số connection chờ, tỷ lệ retry theo giây.

**Xử lý.** Đặt min capacity theo **working set** chứ không theo tải rảnh; nâng min trước sự kiện đã biết; giới hạn đồng thời ở ứng dụng; retry có jitter và ngân sách.

### 5.2 Cold start xếp tầng

**Hiện tượng.** Request đầu buổi sáng mất hàng chục giây hoặc lỗi timeout.

**Cơ chế.** JVM/FaaS khởi động, tạo pool, TLS và xác thực, database resume, cache lạnh: các khoản **cộng nối tiếp**. HikariCP với `minimumIdle` lớn còn mở nhiều kết nối cùng lúc vào một compute vừa dậy ◇.

**Xử lý.** Timeout kết nối dài hơn thời gian resume công bố [R2][R3]; pool nhỏ trong FaaS; thao tác nền cho đường không nhạy độ trễ. Với Java trên Lambda, **SnapStart** chụp snapshot môi trường đã khởi tạo để giảm cold start, nhưng tài liệu cảnh báo trạng thái kết nối lập lúc init **không được bảo đảm** sau restore, phải kiểm và nối lại; dữ liệu cần duy nhất (ID, seed ngẫu nhiên) phải sinh sau init. [R8]

**Đo.** Ghi riêng thời gian lấy connection và thời gian chạy câu lệnh.

### 5.3 Compute không bao giờ ngủ

**Hiện tượng.** Hoá đơn môi trường dev không giảm dù "không ai dùng".

**Cơ chế.** Health check của pool, cron, công cụ giám sát, IDE mở kết nối, RDS Proxy hoặc replication giữ compute thức. [R2][R4]

**Phát hiện.** Metric capacity phẳng khác 0; liệt kê `pg_stat_activity` lúc nửa đêm theo `application_name`.

**Xử lý.** Pool trong môi trường thưa tải đặt `minimumIdle=0` và idle timeout ngắn ◇; readiness probe không chạm database; bỏ proxy ở dev. Lưu ý: đặt proxy để cứu connection và muốn auto-pause là hai mục tiêu **xung đột** trên Aurora. [R2]

### 5.4 Pool cạn vì pinning

**Hiện tượng.** Đặt proxy rồi, connection database vẫn tăng tuyến tính theo số instance.

**Cơ chế.** Driver, ORM hoặc thư viện đa tenant phát `SET` khi mở session hoặc mỗi request; RLS dựa trên `set_config` cũng vậy. [R5]

**Phát hiện.** Metric `DatabaseConnectionsCurrentlySessionPinned`; bật log của proxy để thấy lý do ghim ◇.

**Xử lý.** Chuyển cấu hình session vào role/database default; trong transaction dùng `SET LOCAL` (không phải `set_config`) với RDS Proxy [R5]; thay advisory lock session bằng `pg_advisory_xact_lock`; không chạy `DISCARD ALL` làm reset query.

### 5.5 Retry storm khi writer biến mất

**Hiện tượng.** Một lần failover hay scale gây sự cố dài hơn nhiều lần bản thân nó.

**Cơ chế.** Mọi client timeout cùng lúc rồi nối lại cùng lúc; backend mới dùng CPU cho TLS và xác thực thay vì truy vấn.

**Xử lý.** Exponential backoff có jitter, circuit breaker, giới hạn tốc độ mở connection. Một số dịch vụ có trần rõ ràng: Aurora DSQL giới hạn 100 kết nối mới mỗi giây, burst 1.000, tối đa 10.000 kết nối mỗi cluster, mỗi kết nối sống tối đa 60 phút. [R10] Với hệ như vậy `maxLifetime` của pool phải thấp hơn giới hạn đó.

**Lỗi mơ hồ.** Mất kết nối đúng lúc `COMMIT` không cho biết transaction đã commit hay chưa; retry cần khoá idempotency.

### 5.6 Chi phí không tuyến tính theo tải

**Hiện tượng.** Tải tăng 2 lần, hoá đơn tăng 5 lần; hoặc serverless đắt hơn provisioned.

**Cơ chế.** Capacity theo đỉnh RAM/CPU, không theo số request; một query quét bảng đẩy ACU lên cao; tải đều 24/7 không hưởng lợi từ việc co xuống.

**Đo.** Tích phân ACU-giờ theo ngày, đối chiếu với top query.

**Xử lý.** Sửa query trước, đặt **max capacity** như van chi phí (đổi lấy việc chậm thay vì đắt), so sánh định kỳ với provisioned.

---

## 6. Khi nào nên, khi nào không

| Tình huống | Nhận định (khuyến nghị của tác giả) |
|---|---|
| Môi trường dev/test, demo, tải theo giờ hành chính | Scale-to-zero rất hợp |
| Nhiều database nhỏ theo tenant, phần lớn rảnh | Hợp, nếu chấp nhận request đầu chậm |
| API có SLO p99 chặt, tải không đều | Autoscaling với min đủ lớn, **không** pause |
| Tải phẳng, cao | Provisioned thường rẻ và dễ đoán hơn |
| Job cần session dài, `LISTEN`, temp table | Kết nối trực tiếp, không qua transaction pooler |

---

## 7. Lab tự chạy (tại máy)

> [!warning] Chưa chạy
> Tôi **chưa chạy** lab này; kết quả dưới là kỳ vọng.

```bash
docker run -d --name pg -e POSTGRES_PASSWORD=<mat-khau-thu> -p 5432:5432 postgres:18
# dat PgBouncer pool_mode=transaction, default_pool_size=2 phia truoc, roi:
psql "host=localhost port=6432 dbname=postgres" -c "SET statement_timeout='1s'"
psql "host=localhost port=6432 dbname=postgres" -c "SHOW statement_timeout"
```

Kỳ vọng: giá trị của `SHOW` phụ thuộc backend nào được cấp, có thể là `1s` dù là client khác: trạng thái rò sang người sau. Thử thêm: 20 client cùng `SELECT pg_sleep(5)` với pool size 2, đo thời gian chờ.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Serverless nghĩa là không có giới hạn"
> Có max capacity, max_connections, trần một writer và quota. [R1][R6][R10]

> [!question]- "Có proxy thì không cần pool ở ứng dụng"
> Pool nhỏ ở ứng dụng vẫn tránh chi phí TCP/TLS tới proxy; nhưng tổng pool của mọi instance phải được tính.

> [!question]- "Pause thì không tốn gì"
> Storage vẫn tính tiền. [R2]

> [!question]- "Scale xuống không ảnh hưởng hiệu năng"
> Buffer cache co theo capacity. [R1]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Aurora Serverless v2 min 0 ACU có RDS Proxy. Có pause không?
> Không: proxy giữ kết nối tới từng instance. [R2]

> [!question]- Câu 2. Vì sao reader tier 1 của cluster Serverless không xuống nhỏ khi writer lớn?
> Tier 0–1 lấy min bằng capacity writer để failover được ngay. [R1]

> [!question]- Câu 3. Ứng dụng dùng `pg_advisory_lock` để chạy job đơn lẻ sau RDS Proxy. Vấn đề?
> Ghim session; chuyển sang `pg_advisory_xact_lock` hoặc kết nối trực tiếp. [R5]

> [!question]- Câu 4. Client timeout 5 giây, database có auto-pause. Điều gì xảy ra ở request đầu?
> Timeout, vì resume khoảng 15 giây. [R2]

---

## 10. Checklist

- [ ] Biết thời gian resume và đã đặt timeout, retry phù hợp.
- [ ] Liệt kê mọi thứ giữ kết nối mở, nếu kỳ vọng pause.
- [ ] Theo dõi pinning và thời gian chờ connection.
- [ ] Tổng `maxPoolSize` x số instance tối đa nằm trong ngân sách connection.
- [ ] Min capacity đủ chứa working set; max capacity có chủ đích.

---

## Chuỗi tri thức

[[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]] · [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02]]

---

## Tài liệu dẫn chứng

- **R1** — How Aurora Serverless v2 works: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.how-it-works.html>
- **R2** — Scaling to zero with automatic pause and resume: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html>
- **R3** — Neon, Connection latency and timeouts: <https://neon.com/docs/connect/connection-latency>
- **R4** — Neon, Scale to Zero: <https://neon.com/docs/introduction/scale-to-zero>
- **R5** — Avoiding pinning an RDS Proxy: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-proxy-pinning.html>
- **R6** — Neon, Connection pooling: <https://neon.com/docs/connect/connection-pooling>
- **R7** — RDS Proxy concepts: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-proxy.howitworks.html>
- **R8** — AWS Lambda SnapStart: <https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html>
- **R9** — Neon architecture overview: <https://neon.com/docs/introduction/architecture-overview>
- **R10** — Aurora DSQL quotas: <https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html>

> [!note] Lưu ý trung thực
> (1) ◇ chưa đối chiếu: DynamoDB không có cold start cấp bảng, plan/catalog cache sau resume, `SET LOCAL` qua PgBouncer, hành vi HikariCP, log lý do ghim của proxy, cấu hình pool gợi ý, cách PgBouncer chia pool theo cặp user/database, `idle_in_transaction_session_timeout`. Ví dụ ở mục 4.3 là số giả định. (2) Các con số độ trễ là vendor công bố, không phải đo đạc của tôi. (3) Mục "cách xử lý", "đo" và bảng mục 6 là khuyến nghị của tác giả. (4) Trang web được đọc qua công cụ trả bản tóm lược. (5) Lab chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** ← [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]] · [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
