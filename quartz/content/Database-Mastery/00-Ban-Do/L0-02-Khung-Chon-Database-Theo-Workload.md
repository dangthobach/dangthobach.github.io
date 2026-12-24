---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, database-selection, workload, capacity, benchmark, pgbench, learning]
aliases: [Chọn database theo workload, Database selection framework, Khung chọn database]
---

# L0-02 — Khung chọn database theo workload: đo gì, hỏi gì, loại gì

> **Bài này dành cho ai?** Bạn đã thạo PostgreSQL và phải trả lời câu "bài toán này dùng database nào" bằng lập luận kiểm tra được, không bằng thói quen hay bảng so sánh tính năng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Bản đồ các họ database nằm ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]; bài này không lặp lại cơ chế của từng họ, chỉ nói cách **quyết định**.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao nên loại ứng viên trước khi chấm điểm?
> 2. Từ một PostgreSQL đang chạy, lấy hồ sơ workload bằng cách nào?
> 3. Vì sao "90% là đọc theo khoá" có thể là thông tin vô dụng?
> 4. Latency đo ở server và latency client thấy khác nhau ở đâu?
> 5. Một benchmark cần có những gì để không tự lừa mình?
> 6. Khi nào nên thêm một database thứ hai, và khi nào không?

> [!summary] TL;DR
> 1. Thứ tự: **ràng buộc cứng → hồ sơ workload → access pattern → đo thử → ghi quyết định kèm điều kiện xét lại**.
> 2. Ràng buộc cứng (invariant, RPO, giới hạn kích thước) **loại** ứng viên; không đem cộng điểm với tiện ích.
> 3. Đo theo **thời gian và tài nguyên**, không theo số lệnh: trong lab của bài, 0,1% số lệnh chiếm khoảng 96% thời gian thực thi.
> 4. Nhìn **percentile ở tải mục tiêu**, có cả tải trộn; trung bình che mất đuôi.
> 5. Mặc định hợp lý là một relational database làm bản ghi gốc; họ khác phải tự chứng minh bằng số đo.

---

## 0. Ẩn dụ: chọn xe cho một đội giao hàng

Trước khi so mã lực, người ta hỏi: hàng dài nhất bao nhiêu mét (không lọt thùng thì loại), đi bao xa mỗi ngày, giờ cao điểm mấy chuyến. Database cũng vậy. "Item tối đa 400 KB" là chiều dài thùng xe: không có cách tối ưu nào làm một món 2 MB lọt vào, chỉ có cách đổi mô hình.

---

## 1. Phễu quyết định

![[Database-Mastery/assets/dbm-l0-02-01-pheu-chon-database.svg]]

Hai lý do cho thứ tự này:

- **Ràng buộc cứng rẻ để kiểm, đắt để phát hiện muộn.** Đọc trang giới hạn mất một giờ; đổi database sau khi đã có dữ liệu mất nhiều tháng.
- **Chấm điểm có trọng số che được vi phạm.** Một ứng viên thiếu giao dịch đa hàng vẫn có thể "thắng tổng điểm" nhờ dễ vận hành, trong khi nghiệp vụ không thể thiếu giao dịch đó.

---

## 2. Hỏi gì: tám câu trước khi nói tên sản phẩm

| # | Câu hỏi | Trả lời đổi quyết định thế nào |
|---|---|---|
| 1 | Có invariant nào trải trên **nhiều bản ghi** không (tổng tồn kho, không trùng lịch)? | Có → cần giao dịch và ràng buộc ở đúng nơi giữ dữ liệu ([[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]]) |
| 2 | Được mất bao nhiêu giây dữ liệu đã xác nhận khi hỏng một máy, một vùng (RPO)? | RPO = 0 → phải có nhân bản đồng bộ hoặc đồng thuận, chấp nhận latency |
| 3 | Đọc ngay sau ghi có bắt buộc thấy giá trị mới không? | Có → không đọc từ bản dẫn xuất bất đồng bộ trên đường đó |
| 4 | Liệt kê được **mọi** access pattern chưa, hay câu hỏi mới còn xuất hiện? | Còn → tránh mô hình "thiết kế bảng theo truy vấn" |
| 5 | Một thực thể lớn nhất và một "nhóm khoá" lớn nhất to bao nhiêu? | Quyết định giới hạn item, partition, chunk có chịu nổi không |
| 6 | Khoá nóng nhất nhận bao nhiêu phần trăm tải? | Sharding không giúp khi một khoá là điểm nghẽn ([[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding]]) |
| 7 | Dữ liệu sống bao lâu, xoá thế nào? | Xoá theo lô thời gian khác hẳn xoá lẻ theo yêu cầu |
| 8 | Ai trực đêm khi nó hỏng, đã khôi phục thử chưa? | Hệ không ai vận hành được là một rủi ro, không phải tính năng |

---

## 3. Đo gì: hồ sơ workload

### 3.1 Sáu nhóm số

| Nhóm | Số cần có | Lấy ở đâu (hệ PostgreSQL đang chạy) |
|---|---|---|
| Tần suất | lệnh/giây đỉnh theo từng **hình dạng** truy vấn | `pg_stat_statements.calls`, chia cho khoảng thời gian giữa hai lần chụp |
| Chi phí | tổng và trung bình thời gian, block đọc/bẩn, WAL | `total_exec_time`, `shared_blks_*`, `wal_bytes` |
| Đọc/ghi | insert/update/delete, tỷ lệ HOT | `pg_stat_user_tables` |
| Dữ liệu | kích thước bảng, index, tốc độ tăng | `pg_table_size`, `pg_indexes_size` chụp định kỳ |
| Độ lệch | khoá, tenant, ngày nóng nhất | truy vấn `GROUP BY` trên mẫu, log ứng dụng |
| Latency | p50, p99, p99.9 **ở phía client** | histogram của ứng dụng, không phải của database |

`pg_stat_statements` gộp các câu có cùng cấu trúc, thay hằng số bằng `$1`, `$2`; nó phải được nạp qua `shared_preload_libraries` và mặc định giữ tối đa 5000 câu, loại câu ít chạy nhất khi tràn. [N1] Vì vậy ứng dụng sinh SQL động đa dạng có thể làm mất dữ liệu thống kê; xem `pg_stat_statements_info.dealloc`. [N1]

Đừng lấy trung bình làm mục tiêu: phân bố latency thường lệch, trung bình che phần đuôi, còn percentile cho thấy hình dạng phân bố. [N2]

### 3.2 Vài phép tính nên làm trước khi đo

- **Little's law** (L = λ × W, theo tên định luật): 2000 request/giây, mỗi request giữ connection 5 ms thì trung bình có 2000 × 0,005 = 10 connection bận. Nếu W thành 50 ms vì một truy vấn nặng chen vào, cùng tải đó cần 100. ◇
- **Tăng trưởng:** hàng/ngày × byte/hàng × (1 + hệ số index) × thời gian giữ. Số của lab bên dưới: 1 triệu đơn hàng có cột ghi chú 150 byte chiếm 212 MB bảng và 52 MB index.
- **Working set:** phần dữ liệu thật sự được chạm trong giờ cao điểm. Nằm trọn trong RAM hay không làm đổi hẳn hành vi ([[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang]]).

---

## 4. Loại gì: giới hạn và ngữ nghĩa không thương lượng được

Bảng này chỉ ghi điều đã đối chiếu trang chính thức trong đợt viết. Đây là giới hạn để **kiểm tra**, không phải lời chê.

| Hệ | Sự thật cần kiểm với bài toán của bạn | Loại khi |
|---|---|---|
| DynamoDB | Item tối đa 400 KB tính cả tên thuộc tính; một giao dịch tối đa 100 item và 4 MB; một lần `Query` trả tối đa 1 MB rồi phải phân trang [N3] | Bản ghi lớn, hoặc giao dịch nghiệp vụ chạm hàng trăm mục |
| MongoDB | Tài liệu BSON tối đa 16 MiB, lồng tối đa 100 tầng; giao dịch mặc định sống tối đa 60 giây [N4] | Tài liệu phình vô hạn (mảng lịch sử), giao dịch lô dài |
| Cassandra | Giới hạn cứng 2 tỷ cell mỗi partition, và tài liệu nói hiệu năng có vấn đề từ lâu trước đó [N5] | Không tìm được partition key giữ partition có chặn trên |
| ClickHouse | `UPDATE`/`DELETE` dạng mutation viết lại cả part, chạy nền, không nguyên tử, không rollback [N6] | Cần sửa từng hàng có tính giao dịch |
| Elasticsearch | Mặc định refresh mỗi giây (với index có được tìm trong 30 giây gần nhất), tài liệu mới tìm được ở lần refresh kế tiếp [N7] | Cần tìm thấy ngay sau khi ghi |
| PostgreSQL | Một relation tối đa 32 TB, một field tối đa 1 GB, 1600 cột [N8] | Một bảng đơn vượt mức đó mà không partition |
| Streaming replication (PostgreSQL) | Mặc định bất đồng bộ; bật đồng bộ thì commit chờ WAL xuống đĩa ở cả hai máy [N9] | RPO = 0 mà không chấp nhận chờ thêm một round-trip |

### 4.1 Tín hiệu chọn và tín hiệu loại theo họ

| Họ | Tín hiệu nên xét | Tín hiệu nên loại |
|---|---|---|
| Relational | invariant nhiều hàng, truy vấn chưa biết trước | ghi vượt một node sau khi đã tối ưu và partition |
| Distributed SQL | cần invariant **và** ghi vượt một node | giao dịch nóng trên ít khoá, ngân sách latency rất chặt ([[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL]]) |
| Wide-column | ghi rất lớn, truy vấn cố định theo khoá | cần join, lọc tự do, invariant chéo partition |
| Document | đọc/ghi trọn một aggregate | quan hệ nhiều-nhiều dày, cần báo cáo tuỳ ý |
| Key-value RAM | dữ liệu dựng lại được, cần dưới mili-giây | là bản ghi gốc duy nhất |
| Search | tìm toàn văn, facet | cần giao dịch hoặc đọc ngay sau ghi |
| Columnar OLAP | tổng hợp ít cột, rất nhiều hàng | tra điểm và sửa lẻ liên tục |

Các dòng này là **kinh nghiệm thiết kế tổng hợp** từ cơ chế đã trình bày ở L0-01 và các bài từng họ, không phải định luật. ◇

---

## 5. Đo thử ứng viên: benchmark không tự lừa

YCSB là bộ workload chuẩn hay được dẫn cho kho key-value: A đọc/cập nhật 50/50, B 95/5, C chỉ đọc, D đọc bản ghi mới chèn, E quét khoảng ngắn, F đọc rồi sửa rồi ghi. [N10] Nó hữu ích để so hình dạng, nhưng không phải workload của bạn: không có invariant, không có join, không có báo cáo chen ngang.

Cho PostgreSQL, `pgbench` cho phép tự viết script, trộn theo trọng số bằng `@`, và sinh khoá lệch bằng `random_zipfian` (tham số càng lớn, giá trị đầu dãy càng được chọn nhiều; `permute` để rải khoá nóng ra khỏi thứ tự ID). [N11] Tài liệu cũng cảnh báo đừng tin phép đo chỉ vài giây, nên chạy ít nhất vài phút, và để ý pgbench có thể tự là nút cổ chai. [N11]

Một spike đạt yêu cầu khi có đủ:

- Dữ liệu **đúng cỡ sau 2–3 năm**, không phải cỡ ngày đầu.
- Phân bố khoá lệch giống thật.
- **Tải trộn** (OLTP cùng lô, báo cáo, vacuum/compaction).
- Tải đến theo **nhịp cố định** (`--rate`): latency khi đó tính từ thời điểm lẽ ra phải bắt đầu, gồm cả thời gian xếp hàng. [N11]
- Ít nhất một lần **giết node và khôi phục từ backup**.

---

## 6. Những vấn đề hóc búa

### 6.1 Số lệnh đánh lừa: cái hiếm mới là cái đắt

**Hiện tượng.** Đội báo "90% là đọc theo khoá, chọn key-value store". Database vẫn quá tải.

**Cơ chế.** Chi phí một lệnh chênh nhau nhiều bậc: tra index chạm vài block, tổng hợp toàn bảng chạm mọi block. Tỷ lệ theo số lần gọi bỏ mất trọng số đó.

**Lab (đã chạy).** PostgreSQL 16.16 (gói Ubuntu), container 2 CPU, `shared_buffers` 128 MB. Bảng 1 triệu đơn hàng; `pgbench` 4 client, 20 giây, trọng số 900 đọc theo khoá : 99 update : 1 báo cáo, khoá lệch `random_zipfian(..., 1.1)`.

```sql
CREATE TABLE orders(id bigint PRIMARY KEY, customer_id int NOT NULL, status smallint NOT NULL,
  amount numeric(12,2) NOT NULL, created_at timestamptz NOT NULL, note text NOT NULL);
INSERT INTO orders SELECT g,(random()*50000)::int, g%5, round((random()*1000)::numeric,2),
  now()-(random()*365)*interval '1 day', repeat('x',150) FROM generate_series(1,1000000) g;
CREATE INDEX ON orders(customer_id, created_at);
VACUUM ANALYZE orders;
```

```bash
# point.pgbench:  \set id random_zipfian(1, 1000000, 1.1)  +  SELECT * FROM orders WHERE id = :id;
# upd.pgbench:    UPDATE orders SET status = (status+1)%5 WHERE id = :id;
# rep.pgbench:    SELECT status, count(*), sum(amount) FROM orders GROUP BY status;
pgbench -n -c 4 -j 2 -T 20 -f point.pgbench@900 -f upd.pgbench@99 -f rep.pgbench@1
```

```sql
SELECT left(query,45), calls, round(total_exec_time) total_ms,
       (shared_blks_hit+shared_blks_read)/calls blks, round(wal_bytes/calls) wal
FROM pg_stat_statements ORDER BY total_exec_time DESC;
```

| Lệnh | Số lần | Tổng thời gian | Block/lần | WAL/lần (byte) |
|---|---|---|---|---|
| Báo cáo `GROUP BY` | 174 | 46 738 ms | 27 109 | 1 287 |
| Đọc theo khoá | 156 406 | 1 286 ms | 4 | 1 |
| Update `status` | 17 020 | 741 ms | 7 | 2 850 |

![[Database-Mastery/assets/dbm-l0-02-02-so-lenh-va-thoi-gian.svg]]

**Cách xử lý.** Xếp hạng theo `total_exec_time`, rồi theo block đọc và WAL. Câu hỏi đúng là "cái gì tốn tài nguyên", và báo cáo có thể được chuyển sang replica, bảng tổng hợp ([[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat]]) hoặc kho cột trước khi đổi database gốc.

**Giới hạn còn lại.** `pg_stat_statements` cộng dồn từ lần reset, không cho biết giờ cao điểm; phải chụp định kỳ rồi lấy hiệu.

### 6.2 Đuôi latency sinh ra từ tương tác, không từ từng truy vấn

**Hiện tượng.** Đo riêng truy vấn nào cũng nhanh; chạy chung thì p99 xấu.

**Cơ chế.** Các truy vấn chia nhau CPU, buffer pool, băng thông đĩa. Một lần quét lớn chiếm CPU và đẩy trang nóng ra ◇ (PostgreSQL dùng ring buffer để giảm việc đẩy trang khi quét lớn, xem [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang]]).

**Lab (đã chạy).** Cùng bảng, đọc theo khoá ở nhịp cố định 2000 tx/giây trong 15 giây, ghi log từng giao dịch (`-l -R 2000`), rồi tính percentile; lần hai chạy song song 2 connection lặp báo cáo.

| Kịch bản | p50 | p99 | p99.9 | trung bình |
|---|---|---|---|---|
| Chỉ đọc theo khoá | 0,31 ms | 2,6 ms | 4,9 ms | 0,43 ms |
| Kèm 2 kết nối báo cáo | 0,39 ms | 10,3 ms | 15,3 ms | 1,3 ms |

p50 gần như không đổi trong khi p99 tăng khoảng 4 lần. Đây là một lần chạy ngắn trên máy ảo: tin **chiều** thay đổi, đừng tin con số.

**Cách phát hiện.** Đặt SLO theo p99 của từng loại request; đối chiếu đỉnh p99 với lịch job lô. **Cách xử lý.** Tách tải (replica, kho phân tích), giới hạn đồng thời cho job lô, `statement_timeout` theo role.

### 6.3 Server nói 0,04 ms, client thấy hơn 0,5 ms

**Hiện tượng.** `mean_exec_time` của `UPDATE` là 0,044 ms nhưng latency client trung bình của script đó khoảng 1 ms dưới tải trộn.

**Cơ chế.** Thời gian thực thi không phải toàn bộ đường đi: còn mạng, parse/plan, xếp hàng, và lúc commit phải chờ WAL xuống đĩa trước khi báo thành công. [N12] Phần chờ commit của câu autocommit không nằm gọn trong `total_exec_time`. ◇

**Lab (đã chạy).** 4 client chỉ chạy update trong 10 giây:

| `synchronous_commit` | latency trung bình | tps |
|---|---|---|
| `on` (mặc định) | 0,61 ms | ~6 500 |
| `off` (`PGOPTIONS="-c synchronous_commit=off"`) | 0,20 ms | ~20 200 |

Chênh lệch này là giá của độ bền trên đĩa của máy đo. Tắt nó không làm hỏng dữ liệu nhưng có thể **mất** giao dịch vừa xác nhận khi crash, trong cửa sổ tối đa ba lần `wal_writer_delay`. [N12]

**Hệ quả khi chọn database.** So hai hệ mà không so cùng mức độ bền là so sai. Ghi vào bảng kết quả: fsync khi nào, bao nhiêu bản sao phải xác nhận.

### 6.4 Benchmark đẹp vì mọi thứ nằm trong RAM và khoá rải đều

**Hiện tượng.** PoC đạt 50 nghìn tx/giây, production đạt một phần nhỏ.

**Cơ chế.** Dữ liệu PoC nhỏ hơn RAM nên không có I/O đọc; khoá uniform nên không có tranh chấp hàng; vừa nạp xong nên chưa có dead tuple, chưa compaction. Vòng tải đóng (mỗi client chờ trả lời mới gửi tiếp) còn tự giảm tải khi server chậm, nên đuôi bị giấu (hiện tượng thường được gọi là *coordinated omission*). ◇

**Xử lý.** Dữ liệu đúng cỡ, khoá lệch, chạy đủ lâu để autovacuum hoặc compaction xảy ra, dùng nhịp cố định. [N11] **Phát hiện.** Xem tỷ lệ `shared_blks_read`, số dead tuple, và lag lịch của pgbench khi dùng `--rate`.

### 6.5 Workload đổi sau khi đã chọn

**Hiện tượng.** Chọn mô hình theo ba truy vấn; sáu tháng sau có yêu cầu lọc theo trường thứ tư.

**Cơ chế.** Mô hình thiết kế theo truy vấn (partition key, single-table) trả giá trước để đọc rẻ; truy vấn ngoài thiết kế phải quét hoặc nhân thêm một bản dữ liệu. Relational trả giá ngược lại: linh hoạt trước, mở rộng ghi khó hơn.

**Cách xử lý.** Ghi trong quyết định **giả định nào** và **ngưỡng nào** khiến phải xét lại (ví dụ: ghi đỉnh vượt 60% khả năng primary đo được; bảng lớn nhất vượt kích thước còn khôi phục kịp RTO). Giữ bản ghi gốc ở nơi dựng lại được mô hình khác ([[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat]]).

### 6.6 "Thêm một database" được tính giá thiếu

**Hiện tượng.** Thêm search engine để tìm theo tên; sau đó đội bận sửa dữ liệu lệch.

**Cơ chế.** Mỗi kho thêm vào là một đường đồng bộ có độ trễ, mất thứ tự, trùng lặp; một quy trình backup; một lịch nâng cấp; một mô hình phân quyền.

**Cách quyết.** Chỉ thêm khi (a) đã đo được hệ hiện tại không đạt SLO, (b) đã thử cách rẻ hơn (index, partition, replica), (c) có người chịu trách nhiệm đối soát. Chi tiết đường đồng bộ ở L0-03.

---

## 7. Mẫu ghi quyết định

```markdown
Quyết định: <chọn gì làm bản ghi gốc / bản dẫn xuất>
Ràng buộc cứng: <invariant, RPO/RTO, kích thước lớn nhất>
Hồ sơ workload (đo | ước lượng): <QPS đỉnh, p99, dữ liệu 3 năm, độ lệch>
Đã loại: <ứng viên — ràng buộc nào>
Đã đo: <kịch bản, cỡ dữ liệu, mức độ bền, p50/p99>
Rủi ro chấp nhận: <...>
Xét lại khi: <ngưỡng số>
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "Database X nhanh hơn database Y"
> Thiếu ba thông tin: workload nào, mức độ bền nào, dữ liệu to hơn RAM bao nhiêu.

> [!question]- "Dữ liệu lớn thì phải NoSQL"
> Kích thước không phải tiêu chí đơn lẻ. Bảng nhiều TB có partition và access pattern theo thời gian vẫn hợp relational; một bảng nhỏ nhưng khoá nóng vẫn nghẽn ở mọi hệ.

> [!question]- "Sharding sẽ giải quyết khoá nóng"
> Một khoá luôn nằm trên một shard. Phải đổi mô hình (tách bộ đếm, gom lô) hoặc đổi cách ghi.

> [!question]- "p99 tốt nghĩa là người dùng ổn"
> Một trang gọi 50 truy vấn thì xác suất ít nhất một truy vấn rơi vào 1% chậm là 1 − 0,99⁵⁰ ≈ 40% (giả sử độc lập).

---

## 9. Tự kiểm tra

> [!question]- Câu 1. 2000 request/giây, mỗi request giữ connection 20 ms. Trung bình bao nhiêu connection bận?
> 2000 × 0,02 = 40. Đỉnh cao hơn trung bình nên pool cần dư, nhưng không phải vài trăm.

> [!question]- Câu 2. Trong lab, vì sao không chọn kho key-value dù 90% lệnh là đọc theo khoá?
> Vì tổng thời gian nằm ở báo cáo tổng hợp; đưa đọc theo khoá sang kho khác chỉ bớt khoảng 3% thời gian thực thi.

> [!question]- Câu 3. Nhà cung cấp công bố 1 ms p99. Cần hỏi gì?
> Ở tải nào, dữ liệu cỡ nào, đo ở client hay server, ghi được xác nhận khi nào, tải đến theo nhịp hay vòng đóng.

> [!question]- Câu 4. Tài liệu đơn hàng kèm lịch sử trạng thái dạng mảng trong MongoDB. Rủi ro cứng là gì?
> Mảng không chặn trên tiến tới giới hạn 16 MiB; tách lịch sử thành collection riêng.

---

## 10. Checklist

- [ ] Đã viết ra invariant, RPO, RTO trước khi nêu tên sản phẩm.
- [ ] Đã đối chiếu giới hạn cứng của từng ứng viên với bản ghi và partition lớn nhất.
- [ ] Đã xếp hạng truy vấn theo thời gian, block và WAL, không chỉ số lần gọi.
- [ ] Spike có dữ liệu đúng cỡ, khoá lệch, tải trộn, nhịp cố định, giết node.
- [ ] Kết quả ghi rõ phiên bản, cấu hình độ bền, phần cứng.
- [ ] Quyết định có điều kiện xét lại bằng số.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]] · [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat]]
- Đo trong PostgreSQL: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]]
- Bài cũ liên quan: [[concepts/four-golden-signals]] · [[concepts/slo-sla-error-budget]] · [[concepts/consistency-models-spectrum]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| `pg_stat_statements`: cột, chuẩn hoá, nạp thư viện, max 5000, dealloc | N1 |
| Percentile so với trung bình | N2 |
| Giới hạn DynamoDB | N3 |
| Giới hạn MongoDB | N4 |
| 2 tỷ cell mỗi partition Cassandra | N5 |
| Mutation ClickHouse | N6 |
| Refresh Elasticsearch | N7 |
| Giới hạn PostgreSQL | N8 |
| Replication mặc định bất đồng bộ, ngữ nghĩa đồng bộ | N9 |
| Workload YCSB A–F | N10 |
| pgbench: trọng số, zipfian, `--rate`, cảnh báo phép đo ngắn | N11 |
| Commit chờ flush WAL; cửa sổ rủi ro khi tắt | N12 |
| Số đo ở mục 3.2 (kích thước) và mục 6.1–6.3 | Lab tự chạy ngày 2026-12-24 |

### Nguồn (đã mở ngày 2026-12-24)

- **N1** — https://www.postgresql.org/docs/current/pgstatstatements.html
- **N2** — Google SRE Book, *Service Level Objectives*: https://sre.google/sre-book/service-level-objectives/
- **N3** — https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html
- **N4** — https://www.mongodb.com/docs/manual/reference/limits/ (trang dài, chỉ đọc phần đầu)
- **N5** — https://cassandra.apache.org/doc/latest/cassandra/developing/data-modeling/data-modeling_refining.html
- **N6** — https://clickhouse.com/docs/sql-reference/statements/alter
- **N7** — https://www.elastic.co/docs/manage-data/data-store/near-real-time-search
- **N8** — https://www.postgresql.org/docs/current/limits.html
- **N9** — https://www.postgresql.org/docs/current/warm-standby.html
- **N10** — https://github.com/brianfrankcooper/YCSB/wiki/Core-Workloads
- **N11** — https://www.postgresql.org/docs/current/pgbench.html
- **N12** — https://www.postgresql.org/docs/current/wal-async-commit.html

> [!note] Ghi chú phiên bản và lưu ý trung thực (kiểm tra ngày 2026-12-24)
> - Trang `current` của PostgreSQL mô tả bản mới hơn 16; lab chạy trên 16.16.
> - Giới hạn của dịch vụ và sản phẩm đổi theo phiên bản; kiểm lại trước khi quyết định.
> - ◇ Chưa đối chiếu nguồn: ví dụ Little's law, bảng tín hiệu chọn/loại ở mục 4.1, giải thích cơ chế ở 6.2, phạm vi của `total_exec_time` với phần commit (suy luận từ lab), khái niệm coordinated omission, và phần lập luận thiết kế ở mục 1, 2, 6.5, 6.6.
> - Lab chạy ngắn (10–20 giây), một lần, trên container 2 CPU. Chúng minh hoạ hình dạng, không phải số benchmark.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 Bản đồ các họ database: mô hình dữ liệu, cách lưu, cách nhân bản]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat|L0-03 Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 Bản đồ các họ database: mô hình dữ liệu, cách lưu, cách nhân bản]] · [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat|L0-03 Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
