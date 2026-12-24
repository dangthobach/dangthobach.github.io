---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, cloud-native, multi-region, global-database, replication, disaster-recovery, conflict-resolution]
aliases: [Multi-region database, Aurora Global Database, DynamoDB global tables, MREC MRSC, Aurora DSQL, active-active]
---

# CLOUD-04 — Multi-region và global database

> **Bài này dành cho ai?** Bạn được yêu cầu "chạy active-active hai region, không mất dữ liệu, độ trễ thấp" và cần biết vì sao ba vế đó không đi cùng nhau, cùng từng dịch vụ chọn hy sinh vế nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Cloud-native. Bài trước: [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]] · [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02]] · [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao RPO 0 liên region luôn có giá độ trễ?
> 2. Switchover khác failover của Aurora Global Database ở đâu?
> 3. Last writer wins làm mất dữ liệu thế nào dù đã dùng conditional write?
> 4. MRSC đổi gì lấy strong consistency?
> 5. Aurora DSQL phát hiện xung đột khi nào và ứng dụng phải làm gì?
> 6. Cái gì **không** được nhân bản sang region phụ?

> [!summary] TL;DR
> 1. Muốn region khác có dữ liệu **trước** khi trả `OK` thì commit phải chờ ít nhất một vòng mạng liên region. Không chờ thì có RPO > 0.
> 2. **Aurora Global Database:** một primary ghi, tối đa 10 secondary chỉ đọc, nhân bản ở tầng storage, thường dưới 1 giây. [R1]
> 3. **DynamoDB MREC:** nhiều region cùng ghi, bất đồng bộ, **last writer wins**. [R3][R4]
> 4. **DynamoDB MRSC:** đúng ba region, ghi đồng bộ tới ít nhất một region khác, RPO 0, mất transaction/TTL/LSI. [R4]
> 5. **Aurora DSQL:** hai region cùng ghi và một witness, snapshot isolation, kiểm xung đột lúc commit. [R5][R6]
> 6. Công nghệ không quyết định thay bạn **quyền ghi thuộc về ai** khi mạng đứt.

---

## 0. Ẩn dụ: hai chi nhánh, một sổ

Hai chi nhánh cách xa nhau cùng giữ sổ tồn. Hoặc chỉ trụ sở được ghi, chi nhánh kia xem bản chép. Hoặc cả hai cùng ghi rồi chiều gửi cho nhau, dòng nào ghi sau thì thắng. Hoặc mỗi lần ghi phải gọi điện được chi nhánh kia xác nhận, điện thoại đứt thì ngừng ghi. Không có lựa chọn thứ tư miễn phí.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Aurora switchover dưới 30 giây chỉ áp dụng cho engine đủ mới (Aurora MySQL 3.09, Aurora PostgreSQL 16.8, 15.12, 14.17, 13.20 trở lên). [R2]
> - Danh sách region của MRSC và giới hạn của DSQL có thể mở rộng; kiểm lại trước khi thiết kế.
> - Tôi không có tài khoản cloud; không lab nào được chạy trên dịch vụ thật.

---

## 1. Vật lý trước, sản phẩm sau

Ánh sáng trong cáp quang đi khoảng 200 km mỗi mili-giây ◇. Hai region cách 10.000 km thì một vòng đi về tối thiểu khoảng 100 ms ◇, chưa tính định tuyến. Từ đó:

| Muốn | Phải trả |
|---|---|
| RPO = 0 khi mất cả region | Mỗi commit chờ region khác |
| Ghi ở mọi region, không chờ | Xung đột phải được giải quyết **sau** khi đã báo thành công |
| Ghi ở mọi region, không xung đột âm thầm | Phối hợp lúc commit, có thể bị từ chối |
| Đọc mới nhất ở mọi nơi | Phối hợp lúc đọc hoặc lúc ghi |

Đây là PACELC ở dạng cụ thể: khi phân vùng mạng thì chọn giữa sẵn sàng và nhất quán, lúc bình thường thì chọn giữa độ trễ và nhất quán ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]).

![[Database-Mastery/assets/dbm-cloud-04-bon-mo-hinh.svg]]

---

## 2. Aurora Global Database: một nguồn ghi, sao chép ở storage

### 2.1 Mô hình

Một region primary và tối đa **10** region secondary chỉ đọc; nhân bản do tầng storage làm trên hạ tầng riêng, không tốn engine, độ trễ thường dưới một giây. [R1] Đây là hệ quả trực tiếp của "log là database": thứ cần chuyển đi là log.

Secondary có thể bật **write forwarding**: ứng dụng gửi lệnh ghi tại chỗ, nó được chuyển về primary. [R1] Đó không phải multi-master: lệnh vẫn trả giá vòng mạng tới primary và chỉ có một nơi quyết định.

Đọc ở secondary là đọc dữ liệu **cũ** một khoảng. Sau khi ghi ở primary rồi đọc ở secondary, người dùng có thể không thấy chính thay đổi của mình.

### 2.2 Ba đường chuyển primary [R2]

| | Switchover | Managed failover | Thủ công |
|---|---|---|---|
| Dùng khi | Có kế hoạch, mọi cluster khoẻ | Sự cố region | Không dùng được hai cách trên |
| Mất dữ liệu | Không (chờ secondary bắt kịp) | Có thể, cỡ giây | Tuỳ lag lúc tách |
| Thời gian | Ghi/đọc lại thường dưới 30 giây (engine đủ mới) | Primary mới thường vài phút; dựng lại các secondary khác vài phút tới vài giờ | Phụ thuộc runbook |
| Ghi chú | Cần cùng phiên bản engine | Cần `--allow-data-loss` | Tách cluster, trỏ ứng dụng, dựng lại topology |

Hai chi tiết quan trọng của managed failover [R2]:

- Việc chặn ghi ở primary cũ (**write fencing**) chỉ là *best-effort*. Nếu thất bại, region cũ có thể còn nhận ghi một lúc: **split-brain**.
- Aurora cố chụp snapshot volume primary cũ (tên bắt đầu `rds:unplanned-global-failover-`) để bạn có cái đối soát những ghi không kịp sang.

**Global writer endpoint** giúp ứng dụng khỏi đổi chuỗi kết nối. [R2]

### 2.3 RPO có trần: `rds.global_db_rpo`

Aurora PostgreSQL cho đặt trần RPO từ 20 giây trở lên (mặc định −1, không đặt): khi **mọi** secondary đều tụt quá trần thì commit ở primary **bị chặn** tới khi ít nhất một cái bắt kịp. [R2] Đây là đánh đổi nói thẳng: chọn ngừng ghi thay vì để khoảng mất mát phình ra. Với topology hai region, tài liệu khuyên để mặc định ở parameter group của secondary, nếu không sau failover transaction có thể bị treo. [R2]

---

## 3. DynamoDB global tables

Hai chế độ, chọn lúc tạo, **không đổi tại chỗ**; mặc định là MREC. [R3]

### 3.1 MREC: multi-active, last writer wins

- Ghi nhận ở region gần, nhân bản bất đồng bộ, thường trong khoảng một giây; không có SLA cho độ trễ nhân bản. [R4]
- Xung đột giải bằng **timestamp ghi nội bộ của item**: bản đến chỉ được áp nếu timestamp lớn hơn bản đang có. Xung đột **không** được ghi vào CloudWatch hay CloudTrail. [R4]
- Item được nhân bản từng cái; ghi từ các partition khác nhau có thể đến **sai thứ tự**. [R4]
- Transaction chỉ ACID trong region gọi; region khác có thể thấy một phần transaction. [R7]
- Metric `ReplicationLatency` theo từng cặp region. [R4]

Lưu ý: LWW áp trên **cả item**: hai region sửa hai thuộc tính khác nhau của cùng item thì một thay đổi vẫn có thể mất ◇.

### 3.2 MRSC: strong consistency

- Đúng **ba region**: ba replica, hoặc hai replica cộng một **witness**. [R3][R4]
- Ghi được sao chép đồng bộ tới ít nhất một region khác trước khi trả thành công; strongly consistent read luôn thấy bản mới nhất. [R3][R4]
- Item đang bị sửa ở region khác thì lệnh ghi thất bại với `ReplicatedWriteConflictException`, retry được. [R4]
- **Không hỗ trợ** transaction API, TTL, LSI; GSI dùng được nhưng đọc GSI vẫn eventually consistent. [R4]
- Region phải cùng một **region set** (nhóm Mỹ, nhóm châu Âu, nhóm châu Á Thái Bình Dương); không trải qua nhiều nhóm; không thêm replica vào bảng MRSC sẵn có. [R4]
- Không liên lạc được region thứ hai thì region cục bộ chỉ còn phục vụ eventually consistent read. [R4]

Tức là MRSC bảo vệ tính đúng trong phạm vi **một châu lục**, không phải "toàn cầu".

---

## 4. Aurora DSQL: OCC phân tán

- Multi-region gồm **hai peer region** cùng đọc ghi và một **witness** region: witness giữ transaction log mã hoá, không có endpoint, tham gia quorum khi một region mất. [R5]
- Isolation là **snapshot isolation**; không dùng khoá, xung đột được **phân xử lúc commit** (*adjudication*), không có deadlock. [R6]
- Thua xung đột thì nhận SQLSTATE `40001`: `OC000` cho xung đột dữ liệu, `OC001` cho xung đột schema (catalog đã đổi, do `CREATE`, `ALTER`, `GRANT`...). Ứng dụng **bắt buộc** retry toàn transaction. [R6]
- `SELECT ... FOR UPDATE` được tính như một lần ghi khi phân xử. [R6]
- Giới hạn: tối đa 3.000 dòng bị thay đổi và 10 MiB mỗi transaction ghi, transaction tối đa 5 phút. [R8]

**Write skew.** Snapshot isolation cho phép hai transaction đọc cùng điều kiện rồi ghi **hai dòng khác nhau**. Vì xung đột dựa trên dòng bị ghi, cách chặn là `SELECT ... FOR UPDATE` trên các dòng làm căn cứ, hoặc vật chất hoá bất biến thành một dòng chung ([[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02]] mục 6.5 dùng ý tương tự). `FOR UPDATE` trên tập rỗng không khoá được gì ◇.

Khác với PostgreSQL `SERIALIZABLE` (SSI), nơi engine theo dõi cả phụ thuộc đọc-ghi, ở đây trách nhiệm khai báo dòng cần bảo vệ thuộc về bạn.

Cách tiếp cận đối xứng là **đồng bộ bằng consensus và đồng hồ** như Spanner hay CockroachDB; chúng thuộc họ Distributed SQL, không nhắc lại ở đây.

---

## 5. So sánh

| | Aurora Global | DynamoDB MREC | DynamoDB MRSC | Aurora DSQL |
|---|---|---|---|---|
| Nơi ghi | Một region | Mọi replica | Mọi replica (không phải witness) | Hai peer |
| Commit chờ liên region | Không | Không | Có | Có ◇ |
| Mất region: RPO | > 0 (giây) [R2] | > 0 [R3] | 0 [R3] | 0 cho giao dịch đã commit ◇ |
| Xung đột | Không có (một writer) | LWW âm thầm | Exception, retry | 40001, retry |
| Transaction xuyên region | Theo primary | Không | Không hỗ trợ transaction API | Có |
| Cần chuyển primary | Có | Không | Không | Không |

---

## 6. Những vấn đề hóc búa

### 6.1 Lost update xuyên region

**Hiện tượng.** Tồn kho, hạn mức, bộ đếm sai dần dù mọi lệnh ghi đều có điều kiện và không có lỗi.

**Cơ chế.** Ở MREC, điều kiện được đánh giá trên **bản cục bộ**. Hai region cùng thoả điều kiện, cả hai thành công, rồi LWW giữ một bản.

![[Database-Mastery/assets/dbm-cloud-04-lww-mat-cap-nhat.svg]]

**Giới hạn.** Không có log xung đột. [R4]

**Phát hiện.** Ghi mỗi thay đổi như một **event** bất biến có ID riêng (không bị đè), đối soát tổng event với số dư.

**Xử lý.** Chọn một trong: (a) **home region** theo khoá, mọi ghi của một thực thể đi về một region; (b) chia hạn mức theo region (mỗi region có ngân sách riêng, khoá riêng); (c) cấu trúc giao hoán: tổng = tổng các bộ đếm mỗi region, mỗi bộ đếm chỉ một region ghi; (d) MRSC hoặc hệ có phối hợp lúc commit.

### 6.2 RPO danh nghĩa và RPO thực

**Hiện tượng.** Thiết kế ghi "RPO 1 giây", sự cố thật mất nhiều phút.

**Cơ chế.** Sự cố region thường bắt đầu bằng suy giảm: lag đã tăng **trước** khi bạn quyết định failover. Bulk load hay DDL lớn cũng đẩy lag.

**Đo.** Metric lag nhân bản ở mọi cặp region; cảnh báo theo ngưỡng RPO chứ không theo trung bình. Ghi heartbeat có timestamp ở primary và đọc ở secondary để đo đầu-cuối.

**Xử lý.** Quyết định trước: ai bấm failover, ở lag nào thì chấp nhận mất dữ liệu; cân nhắc `rds.global_db_rpo` [R2].

### 6.3 Split-brain và đối soát sau failover

**Hiện tượng.** Sau khi region cũ hồi phục, có đơn hàng tồn tại ở bản cũ mà không có ở bản mới.

**Cơ chế.** Fencing best-effort [R2]; ứng dụng, batch job hoặc consumer ở region cũ còn chạy và còn ghi.

**Xử lý.** Fencing ở **tầng ứng dụng** song song (tắt job, chặn route, đổi secret/quyền ghi); dùng ID sinh độc lập theo region hoặc UUID để hai bên không trùng khoá; viết sẵn script đối soát snapshot cũ với primary mới.

**Phát hiện.** Sau failover, đếm ghi vào endpoint region cũ; bất kỳ số nào khác 0 là báo động.

### 6.4 Quyết định failover: phát hiện mới là phần khó

**Hiện tượng.** Hệ thống dao động: failover rồi lại failback, hoặc không ai dám bấm.

**Cơ chế.** Từ một điểm quan sát không phân biệt được "region chết" với "đường mạng tới region chết". Failover tự động dựa trên một health check nông dễ kích hoạt nhầm, mà failover bất đồng bộ có mất dữ liệu.

**Xử lý.** Health check từ nhiều vị trí, kiểm đường ghi thật; tự động phát hiện, **người** quyết định với loại có mất dữ liệu; diễn tập bằng switchover định kỳ (không mất dữ liệu). [R2]

### 6.5 Ghi trả giá mạng nhiều lần

**Hiện tượng.** Ứng dụng ở region B, primary ở A; một use case 20 câu lệnh mất hàng giây.

**Cơ chế.** Mỗi statement là một vòng liên region, kể cả qua write forwarding. Lock bị giữ suốt các vòng đó, throughput trên hàng nóng ≈ 1 / thời gian giữ lock.

**Xử lý.** Gom thành một câu lệnh hoặc một lời gọi hàm/API chạy **tại** region primary; batch; tránh ORM phát N+1. Với OCC (DSQL), transaction dài làm cửa sổ xung đột rộng: giữ ngắn, khoá chính ngẫu nhiên, tránh key nóng [R6].

### 6.6 Những thứ không đi theo dữ liệu

**Hiện tượng.** Failover xong, database ổn nhưng hệ thống vẫn hỏng.

**Cơ chế.** Chỉ dữ liệu được nhân bản. Với DynamoDB global tables, deletion protection, PITR, tag, resource policy, cấu hình Kinesis không đồng bộ; ghi vào replica đi vòng qua DAX nên cache có thể cũ. [R3] Ngoài database còn secret, key mã hoá, hàng đợi, cache, job scheduler, DNS.

**Xử lý.** Hạ tầng dạng code cho cả hai region; checklist failover có mọi phụ thuộc; kiểm thử từ góc người dùng.

### 6.7 Xoá nhầm lan khắp nơi

**Hiện tượng.** Một lệnh `DELETE` sai biến mất ở mọi region trong vài giây.

**Cơ chế.** Replication trung thành với lỗi logic.

**Xử lý.** PITR/backup độc lập với replication, có region và tài khoản tách biệt, diễn tập khôi phục một phần bảng.

---

## 7. Khung quyết định (khuyến nghị của tác giả)

1. **Cần gì thật?** Đọc gần người dùng, hay sống sót khi mất region, hay ghi ở nhiều nơi? Ba mục tiêu có giá rất khác.
2. **Dữ liệu nào cho phép hội tụ muộn?** Giỏ hàng, hồ sơ hiển thị: thường được. Số dư, tồn kho, tính duy nhất: cần một nơi quyết định.
3. **Có chia được theo home region không?** Nếu có, hầu hết xung đột biến mất mà không cần phối hợp toàn cầu.
4. **Tuân thủ:** dữ liệu có được rời quốc gia/khu vực không? Câu hỏi này có thể loại phương án trước mọi câu hỏi kỹ thuật.
5. **Đo độ trễ commit** bạn chịu được, rồi mới chọn đồng bộ hay không.

---

## 8. Lab tự chạy (tại máy)

> [!warning] Chưa chạy
> Tôi **chưa chạy** lab này; kết quả là kỳ vọng.

1. Hai PostgreSQL trong Docker, streaming replication; thêm 100 ms bằng `tc qdisc add dev eth0 root netem delay 100ms` ở standby.
2. `pgbench` với `synchronous_commit=local` rồi `remote_apply` (đã đặt `synchronous_standby_names`). Kỳ vọng: latency mỗi transaction tăng khoảng một vòng mạng ở chế độ đồng bộ.
3. Ở chế độ bất đồng bộ, đang tải thì `docker kill` primary, promote standby, đếm transaction client đã nhận `OK` mà không còn. Đó là RPO thực của bạn.
4. Mô phỏng LWW bằng hai bảng độc lập và một job hợp nhất theo `updated_at`; chạy song song hai lệnh trừ tồn.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Global database là active-active"
> Aurora Global chỉ có một primary; write forwarding chỉ chuyển tiếp. [R1]

> [!question]- "Conditional write ngăn được xung đột ở MREC"
> Điều kiện chỉ xét bản cục bộ; LWW quyết định sau. [R4]

> [!question]- "MRSC là strong consistency toàn cầu"
> Ba region trong một region set. [R4]

> [!question]- "Multi-region thay cho backup"
> Lỗi logic được nhân bản đi mọi nơi.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Switchover và managed failover khác nhau ở RPO thế nào?
> Switchover chờ đồng bộ, RPO 0; managed failover không chờ, RPO cỡ giây. [R2]

> [!question]- Câu 2. MREC, hai region cùng `ADD counter 1` trên một item gần như đồng thời. Kết quả chắc chắn là +2?
> Không. Đó là xung đột, giải bằng LWW; có thể chỉ còn +1. [R4] Dùng bộ đếm riêng mỗi region.

> [!question]- Câu 3. Ứng dụng DSQL nhận `40001 (OC001)` sau khi có migration. Vì sao?
> Catalog cache của session đã cũ; retry transaction. [R6]

> [!question]- Câu 4. Bảng cần TTL và strong consistency liên region. MRSC được không?
> Không, MRSC không hỗ trợ TTL. [R4]

---

## 11. Checklist

- [ ] RPO/RTO ghi bằng số, đã đo bằng diễn tập.
- [ ] Mỗi nhóm dữ liệu có chủ sở hữu ghi (home region) hoặc luật hợp nhất.
- [ ] Runbook có fencing ở tầng ứng dụng và đối soát.
- [ ] Cảnh báo theo lag nhân bản.
- [ ] Đã liệt kê cấu hình và phụ thuộc không được nhân bản.
- [ ] Code retry idempotent cho xung đột.

---

## Chuỗi tri thức

[[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]] · [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01]]

---

## Tài liệu dẫn chứng

- **R1** — Using Amazon Aurora Global Database: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database.html>
- **R2** — Switchover or failover in Aurora Global Database: <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database-disaster-recovery.html>
- **R3** — How DynamoDB global tables work: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html>
- **R4** — Best practices for global tables: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-global-table-design.html>
- **R5** — Aurora DSQL User Guide (PDF, phần multi-Region): <https://docs.aws.amazon.com/pdfs/aurora-dsql/latest/userguide/aurora-dsql-ug.pdf>
- **R6** — Concurrency control in Aurora DSQL: <https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-concurrency-control.html>
- **R7** — DynamoDB transactions: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html>
- **R8** — Aurora DSQL quotas: <https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html>

> [!note] Lưu ý trung thực
> (1) ◇ chưa đối chiếu: tốc độ truyền trong cáp và ước lượng RTT; LWW áp cả item; `FOR UPDATE` trên tập rỗng; DSQL commit chờ liên region và RPO 0 (suy ra từ quorum với witness, không thấy câu phát biểu trên phần trang đã đọc). (2) R5 rất dài, chỉ đọc 100.000 ký tự đầu. (3) Hình lost update là kịch bản minh hoạ, không phải log thật. (4) Mục xử lý, đo, khung quyết định là khuyến nghị của tác giả. (5) Lab chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** ← [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
