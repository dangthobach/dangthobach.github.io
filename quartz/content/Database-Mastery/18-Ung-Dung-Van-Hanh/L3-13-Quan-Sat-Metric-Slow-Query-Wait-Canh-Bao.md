---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, observability, monitoring, slow-query, wait-analysis, alerting, slo, learning]
aliases: [Quan sát database, database observability, golden signals, wait analysis, average active sessions, burn rate]
---

# L3-13 — Quan sát database: metric vàng, slow query, wait analysis, cảnh báo

> **Bài này dành cho ai?** Dashboard của bạn có 40 biểu đồ CPU và buffer hit, nhưng khi người dùng kêu chậm vẫn phải đoán. Bài này đưa ra một **phương pháp dùng chung cho mọi engine**: đo gì, đọc theo thứ tự nào, cảnh báo cái gì. Công cụ cụ thể: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29]], [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08]].
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Bốn golden signal áp vào database là gì?
> 2. "Average active sessions" nói được điều gì mà CPU% không nói?
> 3. Vì sao slow query log có ngưỡng 1 giây bỏ sót thủ phạm?
> 4. Vì sao không được lấy trung bình của các percentile?
> 5. Wait event lớn nhất có luôn là nguyên nhân gốc không?
> 6. Cảnh báo nào đáng đánh thức người lúc 3 giờ sáng?

> [!summary] TL;DR (7 dòng)
> 1. Cảnh báo theo **triệu chứng** người dùng cảm thấy; dùng nguyên nhân để chẩn đoán.
> 2. Thời gian database = CPU + chờ. Đo cả hai bằng **số session đang hoạt động** phân theo wait.
> 3. Xếp hạng SQL theo **tổng thời gian**, không chỉ theo độ trễ một lần.
> 4. Trung bình che đuôi; cần histogram, không gộp percentile bằng phép trung bình.
> 5. Counter cộng dồn chỉ có nghĩa qua **hiệu giữa hai thời điểm**, và phải biết khi nào nó bị reset.
> 6. Một số rủi ro không hiện ở latency cho tới khi quá muộn: đĩa đầy, XID, lag, backup.
> 7. Lab: một hàng nóng làm 86% thời gian là chờ khoá trong khi CPU gần như rảnh.

---

## 0. Ẩn dụ: phòng cấp cứu

Bác sĩ hỏi "đau ở đâu" trước, đo dấu hiệu sinh tồn, rồi mới chụp chiếu. Không ai bắt đầu bằng xét nghiệm toàn bộ. Dashboard 40 biểu đồ là toàn bộ xét nghiệm dán lên tường mà không có thứ tự đọc.

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> PostgreSQL 19 (2026-11-19) thêm `pg_stat_lock`, `pg_stat_recovery` và tuỳ chọn `IO` cho `EXPLAIN ANALYZE`. [P19] Lab chạy trên **16.16**, tài liệu PostgreSQL trích từ nhánh 18. MySQL trích manual 8.4.

---

## 2. Đo gì: bốn tín hiệu vàng cho database

Sách SRE nêu bốn tín hiệu: **latency, traffic, errors, saturation**; nên tách latency của request lỗi khỏi request thành công. [S1] Áp vào database:

| Tín hiệu | Database | Bẫy |
|---|---|---|
| Latency | p50/p99 của transaction và statement, **đo ở client** | Thời gian server không gồm chờ pool và mạng |
| Traffic | tps, qps, hàng đọc/ghi, byte log mỗi giây | Một câu có thể trả 1 hoặc 1 triệu hàng |
| Errors | serialization failure, deadlock, timeout, từ chối kết nối | Retry che lỗi: đếm cả số lần retry |
| Saturation | connection, CPU, I/O, hàng chờ khoá, đĩa, XID | Hệ xuống cấp trước khi chạm 100% [S1] |

**Tầng tài nguyên** theo phương pháp USE (Utilization, Saturation, Errors, của Brendan Gregg [USE]) cho CPU, đĩa, mạng. **Tầng dịch vụ** theo RED (Rate, Errors, Duration; do Tom Wilkie đề xuất cho microservice [RED]). Database cần cả hai.

Thời gian chờ **lấy connection từ pool** là tín hiệu bão hoà hay bị quên nhất: database báo mọi câu 2 ms trong khi request chờ 3 giây ở pool ([[concepts/connection-pooling-pgbouncer]]).

---

## 3. Đọc theo thứ tự nào

![[Database-Mastery/assets/dbm-l3-13-01-bon-tang.svg]]

### 3.1 Average active sessions

Lấy mẫu định kỳ các session đang **active**, ghi mỗi session đang chờ gì (không chờ thì coi là đang dùng hoặc chờ CPU). Số session active trung bình (AAS) chính là tốc độ tiêu "thời gian database". So với số core: AAS vì CPU cao hơn số core nghĩa là đang xếp hàng CPU. Phần còn lại phân theo loại chờ chỉ thẳng hướng điều tra. Oracle xây ASH/AWR quanh ý này ([[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07]]).

Trong PostgreSQL, `pg_stat_activity` cho `state`, `wait_event_type`, `wait_event`; `idle in transaction` là session đang ở trong `BEGIN` mà không chạy gì. [P1] Session loại này không hiện trong AAS nhưng vẫn giữ khoá và chặn VACUUM, nên phải theo dõi riêng.

Định luật Little nối ba con số: `số request đang bay = thông lượng × latency`. Lab: 170,98 tps × 0,0936 s = 16,0, đúng bằng 16 client. Khi latency tăng mà tải đến không đổi, số session đang bay tăng tỷ lệ, và pool cạn.

### 3.2 Xếp hạng SQL

`pg_stat_statements` gộp theo câu đã chuẩn hoá, cho `calls`, tổng, trung bình, max, độ lệch chuẩn. [P2] MySQL gộp theo digest trong `events_statements_summary_by_digest`, có cột phân vị 95, 99, 99,9 ước lượng cận trên từ histogram. [M1]

Lab, sau 20 giây chạy ba workload:

| Câu | calls | Tổng thời gian | mean |
|---|---|---|---|
| `UPDATE acct ...` (hàng nóng) | 3.431 | 299 s | 87 ms |
| `SELECT pg_sleep` (giả lập việc giữa giao dịch) | 3.431 | 17,6 s | 5,1 ms |
| `SELECT bal ... WHERE id` | 1.003.092 | 4,1 s | 0,004 ms |
| `count(*)` quét bảng | 38 | 0,7 s | 18,9 ms |

Đọc: câu quét 18,9 ms "chậm" theo mean nhưng gần như không tốn gì về tổng; câu 0,004 ms chạy một triệu lần tốn gấp sáu nó. Và `pg_stat_statements` **không có percentile**: chỉ mean, min, max, stddev. [P2] Muốn p99 phải đo ở ứng dụng hoặc từ log.

---

## 4. Slow query log

| Công cụ | Cho gì | Cái giá, giới hạn |
|---|---|---|
| `log_min_duration_statement` | Mọi câu vượt ngưỡng | Ngưỡng cao bỏ sót câu nhanh chạy dày; ngưỡng 0 làm ngập đĩa |
| `log_min_duration_sample` + `log_statement_sample_rate` | Lấy mẫu một phần câu vượt ngưỡng thấp [P3] | Thống kê, không đầy đủ |
| `auto_explain` | **Plan** đúng lúc chậm | `log_analyze` đo từng node có thể rất tốn; tắt `log_timing` giảm chi phí [P4] |
| `log_lock_waits` | Ghi khi chờ khoá quá `deadlock_timeout` [P3] | Chỉ khoá |
| Slow log MySQL | Câu vượt `long_query_time` | Xem [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10]] |

Bộ khởi điểm (đề xuất của tác giả, chỉnh theo hệ của bạn): ngưỡng quanh SLO của request (vài trăm ms), lấy mẫu một tỷ lệ nhỏ ở ngưỡng thấp, `auto_explain` với `sample_rate`. [P4] Log câu SQL có thể chứa dữ liệu nhạy cảm trong literal và tham số: kiểm soát quyền đọc và thời gian lưu.

Để nối database với request, đặt `application_name` và gắn trace ID dạng comment vào SQL, hoặc instrument ở driver. Lưu ý comment thay đổi theo request có thể phá cache câu lệnh phía client: với truy vấn có tham số thông thường, pgjdbc dùng nguyên văn chuỗi SQL làm khoá cache, nên mỗi trace ID tạo một mục mới và câu khó đạt `prepareThreshold` để thành server-side prepared [PGJC]. Driver khác cần kiểm riêng.

---

## 5. Cảnh báo

### 5.1 Triệu chứng trước, nguyên nhân sau

Theo SRE, mỗi page phải khẩn cấp, hành động được, người dùng thấy, và đòi hỏi suy nghĩ; nên đầu tư bắt triệu chứng hơn là nguyên nhân. [S1] "CPU 90%" không phải page: có thể đó là batch đang chạy đúng.

![[Database-Mastery/assets/dbm-l3-13-02-burn-rate.svg]]

**Burn rate** là tốc độ tiêu error budget so với SLO; bằng 1 thì vừa hết budget đúng cuối kỳ. Với SLO 99,9%, SRE Workbook gợi ý điểm khởi đầu: page khi 14,4 trên cả 1 giờ và 5 phút, hoặc 6 trên 6 giờ và 30 phút; ticket khi 1 trên 3 ngày và 6 giờ. [S2] "Request lỗi" nên gồm cả request quá ngưỡng latency.

### 5.2 Ngoại lệ: nguyên nhân phải cảnh báo sớm

Một số sự cố không có triệu chứng cho tới khi sập hẳn, và cần nhiều thời gian xử lý:

| Rủi ro | Cảnh báo theo | Liên quan |
|---|---|---|
| Đĩa dữ liệu hoặc log đầy | **Thời gian còn lại** ước lượng, không chỉ % | [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40]] |
| Slot replication giữ WAL | Byte giữ lại, slot không active | [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26]] |
| XID wraparound | Tuổi XID lớn nhất | [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34]] |
| Replica lag | Theo giây **và** byte | RPO của failover ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12]]) |
| Backup, archive | Tuổi bản thành công gần nhất | [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11]] |
| Số primary | Khác 1 | L3-12 |
| Sequence, khoá `int` sắp cạn | % đã dùng | [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10]] |

Thêm một cảnh báo cho **chính hệ giám sát**: mất dữ liệu metric phải kêu.

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — CPU rảnh mà hệ chậm

**Hiện tượng.** CPU 10%, I/O nhàn, latency gần 100 ms.

**Nguyên nhân.** Thời gian đang đi vào chờ. Lab: 16 client cập nhật **cùng một hàng**, mỗi giao dịch giữ khoá qua một `pg_sleep(0.005)` giả lập xử lý của ứng dụng. 150 mẫu:

| Loại | AAS | Tỷ lệ |
|---|---|---|
| `Lock:transactionid` | 14,35 | 86,4% |
| `Timeout:PgSleep` | 0,89 | 5,4% |
| Đang chạy (không chờ) | 0,58 | 3,5% |
| `LWLock:LockManager` | 0,51 | 3,1% |

Khoá hàng bị giữ ít nhất 5 ms, nên trần lý thuyết dưới 200 giao dịch mỗi giây **bất kể thêm bao nhiêu client hay core**; đo được 171.

**Xử lý.** Rút ngắn đoạn giữ khoá (làm việc chậm ngoài giao dịch, đưa `UPDATE` hàng nóng về cuối), hoặc chia hàng nóng ([[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05]]). Tăng pool chỉ làm hàng chờ dài hơn.

### Vấn đề 2 — Wait lớn nhất không phải nguyên nhân gốc

**Hiện tượng.** Trên dashboard toàn chờ khoá; kill vài session thì vài phút sau lại như cũ.

**Nguyên nhân.** Chuỗi chặn: nạn nhân chờ người giữ khoá, người giữ khoá lại chờ thứ khác (I/O, mạng, ứng dụng `idle in transaction`). Số đông trong biểu đồ là nạn nhân.

**Cách làm.** Dựng cây chặn (`pg_blocking_pids`, các view lock của engine), đi tới **gốc**, xem gốc đang ở trạng thái gì. Gốc `idle in transaction` thì lỗi ở ứng dụng; `idle_in_transaction_session_timeout` là lưới an toàn: kết thúc session đứng chờ trong transaction quá thời hạn; mặc định 0, tức tắt [P3].

### Vấn đề 3 — Trung bình và percentile nói dối

**Hiện tượng.** Mean đẹp, khách vẫn than.

**Nguyên nhân.** Sách SRE: trung bình 100 ms vẫn có thể đi cùng 1% request mất 5 giây; nên đếm theo bucket. [S1] Và p99 của 10 node **không** lấy trung bình được: phải gộp histogram rồi mới tính. p99 theo phút rồi lấy max hoặc mean theo ngày cũng ra số khác nghĩa.

Một bẫy nữa: công cụ tải chờ request trước xong mới gửi tiếp sẽ **bỏ sót** chính khoảng hệ đứng (coordinated omission [WRK2]; xem bài L3-14 về benchmark).

### Vấn đề 4 — Counter cộng dồn, reset và đầy bảng

**Hiện tượng.** Top query "biến mất" sau restart, hoặc tỷ lệ âm trên dashboard.

**Nguyên nhân.** Thống kê cộng dồn từ lần reset gần nhất. Phải lấy **delta** giữa hai lần chụp và nhận biết reset. Bảng digest có giới hạn: `pg_stat_statements` loại bớt mục khi vượt `pg_stat_statements.max` (đếm ở cột `dealloc`) [P2]; MySQL dồn digest mới vào hàng `DIGEST = NULL` khi đầy, hàng này chiếm tỷ lệ lớn nghĩa là bảng không còn đại diện. [M1]

**Xử lý.** Chụp định kỳ vào kho thời gian; theo dõi `dealloc` và hàng NULL; giảm số dạng câu (danh sách `IN` độ dài thay đổi, SQL sinh động). Trong một giao dịch PostgreSQL, số liệu thống kê có thể được cache; dùng `pg_stat_clear_snapshot()` khi lấy mẫu lặp trong cùng giao dịch. [P1]

### Vấn đề 5 — Quan sát làm nặng hệ được quan sát

**Hiện tượng.** Bật tracing đầy đủ thì p99 tăng; exporter gọi truy vấn đếm trên bảng lớn mỗi 15 giây.

**Nguyên nhân.** Đo thời gian từng node của plan, ghi log mọi câu, truy vấn giám sát nặng, metric có label cardinality cao (`user_id`, câu SQL thô).

**Xử lý.** Lấy mẫu; đặt `statement_timeout` cho user giám sát; dành connection riêng cho giám sát để vẫn vào được khi pool cạn; không dùng giá trị không giới hạn làm label ([[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|TS-01]]).

### Vấn đề 6 — Mù đúng lúc cần nhất

**Hiện tượng.** Sự cố kéo dài 4 phút ban đêm; sáng ra không còn gì để xem.

**Nguyên nhân.** `pg_stat_activity` chỉ là hiện tại; counter chỉ là tổng.

**Xử lý.** Lưu mẫu active session liên tục (chu kỳ 1–10 giây), snapshot digest định kỳ, giữ plan của câu chậm. Đó chính là "flight recorder": Oracle có sẵn ASH, nhưng ASH thuộc Diagnostics Pack phải mua giấy phép, kể cả khi truy vấn thẳng `V$ACTIVE_SESSION_HISTORY` [ORAL]. SQL Server có Query Store và Extended Events. PostgreSQL phải tự lấy mẫu hoặc dùng công cụ ngoài, ví dụ extension `pg_wait_sampling` giữ lịch sử wait trong ring buffer [PGWS].

### Vấn đề 7 — Cảnh báo quá nhiều hoá thành không có

**Nguyên nhân.** Ngưỡng theo nguyên nhân, không cửa sổ, không người chịu trách nhiệm.

**Xử lý.** Mỗi page có chủ, có runbook một trang (dấu hiệu, truy vấn chẩn đoán, hành động an toàn, khi nào leo thang). Hằng tuần xem lại: page nào không dẫn tới hành động thì hạ xuống ticket hoặc xoá.

---

## 7. Lab tự chạy

> [!info] Đã chạy ngày 2026-12-24
> PostgreSQL 16.16 với `shared_preload_libraries=pg_stat_statements`; `pgbench` 16 client cho hàng nóng, 4 client đọc theo khoá, 1 client quét ở 2 tps, trong 20 giây. Một lần chạy trên máy ảo dùng chung.

```bash
cat > hot.sql <<'EOF'
BEGIN;
UPDATE acct SET bal = bal + 1 WHERE id = 1;
SELECT pg_sleep(0.005);
COMMIT;
EOF
pgbench -n -c 16 -j 2 -T 20 -f hot.sql lab
```

Lấy mẫu wait (chạy song song):

```sql
CREATE TEMP TABLE s(cls text);
DO $$ BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    INSERT INTO s SELECT coalesce(wait_event_type||':'||wait_event, 'running')
      FROM pg_stat_activity
     WHERE state = 'active' AND pid <> pg_backend_pid() AND datname = current_database();
    PERFORM pg_sleep(0.1);
  END LOOP;
END $$;
SELECT cls, count(*)/150.0 AS aas FROM s GROUP BY 1 ORDER BY 2 DESC;
```

Thử tiếp: bỏ dòng `pg_sleep`, hoặc cho `id` ngẫu nhiên, và xem phân bố wait đổi thế nào (**chưa chạy** hai biến thể này).

---

## 8. Hiểu lầm thường gặp

> [!question]- "Buffer cache hit ratio 99% là khoẻ"
> Nó không nói gì về khoá, CPU hay số hàng quét thừa. Một câu đọc cả bảng trong cache vẫn "hit 100%".

> [!question]- "Slow log 1 giây là đủ"
> Bỏ sót câu nhanh chạy hàng triệu lần. Xếp theo tổng thời gian.

> [!question]- "CPU thấp thì database không phải vấn đề"
> Lab: 3,5% thời gian hoạt động là chạy, 86% chờ khoá.

> [!question]- "Càng nhiều cảnh báo càng an toàn"
> Người trực sẽ bỏ qua. Page phải hành động được. [S1]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Máy 8 core, AAS 30, trong đó 25 là chờ I/O. CPU có phải nút cổ chai?
> Không. 5 còn lại dưới 8 core; hướng điều tra là I/O và câu nào đọc nhiều.

> [!question]- Câu 2. Latency tăng gấp đôi, tps đến không đổi. Số connection đang bận thay đổi ra sao?
> Gấp đôi (Little). Pool gần trần sẽ cạn.

> [!question]- Câu 3. Vì sao không trung bình p99 của các instance?
> Percentile không cộng được; phải gộp phân bố.

> [!question]- Câu 4. SLO 99,9%, tỷ lệ lỗi 0,6%. Burn rate?
> 6. Nếu kéo dài trên cả cửa sổ 6 giờ và 30 phút thì page. [S2]

> [!question]- Câu 5. Vì sao `idle in transaction` cần cảnh báo dù không tiêu CPU?
> Nó giữ khoá và snapshot, chặn người khác và VACUUM.

---

## 10. Checklist

- [ ] Latency p99 và lỗi đo ở client, gồm thời gian chờ pool.
- [ ] Có lấy mẫu wait được lưu lại.
- [ ] Top SQL theo tổng thời gian, chụp định kỳ, theo dõi mất mục.
- [ ] Slow log có ngưỡng và lấy mẫu; quyền đọc log được kiểm soát.
- [ ] Page theo SLO burn rate; danh sách ngắn cảnh báo nguyên nhân (đĩa, XID, lag, backup, primary).
- [ ] Mỗi page có runbook và chủ.
- [ ] Cảnh báo cho chính hệ giám sát.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR]]
- [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Bốn tín hiệu, triệu chứng so với nguyên nhân, nguyên tắc page, đuôi phân bố | S1 |
| Burn rate và tham số nhiều cửa sổ | S2 |
| `pg_stat_activity`, `idle in transaction`, snapshot thống kê | P1 |
| Cột của `pg_stat_statements`, `max`, `dealloc` | P2 |
| Lấy mẫu log, `log_lock_waits` | P3 |
| `auto_explain` và chi phí | P4 |
| Digest MySQL, hàng NULL, cột phân vị | M1 |
| Tính năng quan sát của PostgreSQL 19 | P19 |
| USE / RED | USE, RED |
| Khoá cache câu lệnh của pgjdbc | PGJC |
| `idle_in_transaction_session_timeout` | P3 |
| Coordinated omission | WRK2 |
| Giấy phép ASH (tài liệu Oracle 19c) | ORAL |
| Lịch sử wait cho PostgreSQL | PGWS |
| Số đo | Lab của tôi trên PostgreSQL 16.16 |

### Danh mục nguồn

- **S1** — https://sre.google/sre-book/monitoring-distributed-systems/
- **S2** — https://sre.google/workbook/alerting-on-slos/
- **P1** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/monitoring.sgml
- **P2** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/pgstatstatements.sgml
- **P3** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **P4** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/auto-explain.sgml
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/performance-schema-statement-summary-tables.html
- **P19** — https://www.postgresql.org/about/news/postgresql-19-released-3449/
- **USE** — https://www.brendangregg.com/usemethod.html
- **RED** — https://grafana.com/blog/the-red-method-how-to-instrument-your-services/
- **PGJC** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/master/pgjdbc/src/main/java/org/postgresql/core/QueryExecutorBase.java
- **WRK2** — https://raw.githubusercontent.com/giltene/wrk2/master/README.md
- **ORAL** — Oracle Database 19c Licensing Information User Manual: https://docs.oracle.com/cd/F19136_01/dblic/database-licensing-information-user-manual.pdf
- **PGWS** — https://raw.githubusercontent.com/postgrespro/pg_wait_sampling/master/README.md

> [!warning] Lưu ý trung thực
> Các điểm trước đây đánh dấu chưa đối chiếu đã được đối chiếu với nguồn ngày 2026-12-24; riêng bộ ngưỡng khởi điểm ở mục 4 là đề xuất của tác giả, không có nguồn chuẩn. Ảnh hưởng của comment chỉ kiểm qua mã pgjdbc (nhánh master), chưa đo. Lab chỉ chạy trên PostgreSQL, một lần, máy ảo dùng chung nên số tuyệt đối chỉ minh hoạ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning|L3-14 Benchmark và capacity planning: workload model, percentile, coordinated omission]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/05-Key-Value/KV-06-Redis-Van-Hanh-Bo-Nho-Eviction-Do-Tre|KV-06 Redis: vận hành, bộ nhớ, eviction và độ trễ]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning|L3-14 Benchmark và capacity planning: workload model, percentile, coordinated omission]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
