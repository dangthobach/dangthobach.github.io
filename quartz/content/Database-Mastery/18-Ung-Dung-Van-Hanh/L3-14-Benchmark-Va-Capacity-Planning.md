---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, l3, benchmark, capacity-planning, latency, percentile, coordinated-omission, pgbench]
aliases: [Benchmark database, Capacity planning, Coordinated omission, Percentile latency]
---

# L3-14 — Benchmark và capacity planning: workload model, percentile, coordinated omission

> **Bài này dành cho ai?** Bạn đã từng chạy `pgbench`, `sysbench` hay JMeter rồi báo cáo "hệ chịu được X TPS, latency trung bình Y ms", nhưng chưa chắc con số đó nói được gì về production.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3 (ứng dụng và vận hành). Bài áp dụng cho mọi database; lab dùng PostgreSQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Closed model và open model khác nhau ở đâu, và vì sao cùng một hệ cho hai con số latency cách nhau hàng nghìn lần?
> 2. Coordinated omission là gì, phát hiện và sửa thế nào?
> 3. Vì sao không được lấy trung bình của các p99?
> 4. Một request của người dùng gọi 100 truy vấn thì p99 của từng truy vấn còn ý nghĩa gì?
> 5. Little's law và Universal Scalability Law cho ta dự đoán được gì, và sai khi nào?
> 6. Từ số đo benchmark suy ra cấu hình phần cứng cần mua như thế nào cho an toàn?

> [!summary] TL;DR (7 dòng)
> 1. Benchmark chỉ trả lời cho **đúng workload đã mô hình hoá**: tỷ lệ thao tác, phân phối key, kích thước dữ liệu, mô hình đến của request.
> 2. **Closed loop** (mỗi client chờ trả lời rồi mới gửi tiếp) tự giảm tải khi server chậm; **open loop** (gửi theo lịch) thì không.
> 3. Máy phát tải chờ server nên **bỏ sót đúng những mẫu chậm nhất**: coordinated omission. Đo từ thời điểm *đáng lẽ* gửi để sửa.
> 4. Báo cáo **phân vị** (p50, p99, p99.9, max) cùng tốc độ đến, không báo cáo một mình TPS hay latency trung bình.
> 5. Latency theo tải có dạng "khuỷu tay": phẳng rồi dựng đứng khi tốc độ đến vượt năng lực.
> 6. Fan-out khuếch đại đuôi: 100 lời gọi song song biến 1% chậm thành đa số request chậm.
> 7. Capacity planning = đo điểm khuỷu trên dữ liệu cỡ tương lai, chừa headroom cho sự cố, rồi đo lại định kỳ.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Mã nguồn tài liệu nhánh `REL_19_STABLE` ghi PostgreSQL 19 phát hành ngày 2026-11-19 [P19]. Phần `pgbench` trích ở đây đối chiếu với nhánh `REL_18_STABLE` [PGB]. Lab chạy trên **PostgreSQL 16.16** (gói Ubuntu 24.04), client và server cùng một máy 2 vCPU, 7 GB RAM.

---

## 0. Ẩn dụ: đo hàng đợi ở siêu thị

Bạn muốn biết khách phải chờ bao lâu. Cách thứ nhất: thuê 8 người đóng vai khách, mỗi người chỉ quay lại xếp hàng **sau khi đã thanh toán xong**. Khi máy tính tiền đơ 3 giây, 8 người đó đứng chờ, và bạn ghi được 8 lượt chờ lâu. Cách thứ hai: khách thật đến theo nhịp riêng của họ, không quan tâm máy có đơ không. Trong 3 giây đó hàng trăm người vẫn đến và đều phải chờ.

Cách thứ nhất không nói dối về 8 người kia. Nó chỉ **không hề tạo ra** những người đáng lẽ đã phải chờ.

---

## 1. Workload model: bạn đang đo cái gì

Một phép đo gồm bốn thành phần. Thiếu một thành phần, con số không so sánh được.

| Thành phần | Câu hỏi phải trả lời | Sai lầm điển hình |
|---|---|---|
| **Hỗn hợp thao tác** | Bao nhiêu % đọc điểm, đọc dải, chèn, cập nhật, giao dịch nhiều câu lệnh? | Đo `SELECT` theo khoá chính rồi suy ra cho cả hệ |
| **Phân phối key** | Đều (uniform) hay lệch (Zipfian, hot key)? | Uniform làm cache kém hiệu quả hơn thực tế, nhưng che mất tranh chấp hàng nóng |
| **Dữ liệu** | Bao nhiêu hàng, độ rộng, index, mức bloat? Working set so với bộ nhớ đệm? | Đo trên 1 GB khi production là 500 GB |
| **Mô hình đến** | Closed, open hay lai? Tốc độ đến bao nhiêu? | Mặc nhiên dùng closed vì đó là mặc định của công cụ |

`pgbench` cho phép viết script riêng, có `\sleep` để mô phỏng think time và `random_zipfian` để tạo phân phối lệch [PGB]. YCSB định nghĩa workload bằng file thuộc tính; ví dụ workload A là 50% đọc, 50% cập nhật với `requestdistribution=zipfian` [YA].

### 1.1 Closed, open, partly-open

Schroeder, Wierman và Harchol-Balter (NSDI 2006) phân ba mô hình [NSDI]:

- **Closed:** số người dùng cố định N; mỗi người gửi, chờ trả lời, "suy nghĩ", gửi tiếp. Request mới chỉ sinh ra khi có request cũ hoàn tất.
- **Open:** người dùng đến độc lập với tốc độ trung bình λ; việc hoàn tất không kích hoạt gì.
- **Partly-open:** người dùng đến như open, sau mỗi request tiếp tục với xác suất p.

Kết luận của bài báo, diễn đạt lại: ở cùng mức tải cao, closed cho thời gian đáp ứng trung bình thấp hơn open rất nhiều, có khi hàng bậc độ lớn; độ biến thiên của thời gian phục vụ ảnh hưởng mạnh tới hệ open nhưng ít tới hệ closed; hệ partly-open cư xử giống open khi mỗi phiên có ít request và giống closed khi mỗi phiên có nhiều [NSDI].

Với database: một API công khai gần với **open** (người dùng không biết server đang chậm). Một batch job 16 worker là **closed**. Một ứng dụng có connection pool là lai: phía trước pool là open, phía sau pool tới database là closed, và **hàng đợi nằm ở pool**. Vì thế đo trực tiếp vào database bằng closed loop sẽ không thấy hàng đợi mà người dùng thật đang đứng trong đó (xem [[concepts/connection-pooling-pgbouncer]]).

---

## 2. Coordinated omission

![[Database-Mastery/assets/dbm-l3-14-01-coordinated-omission.svg]]

README của wrk2 mô tả vấn đề: khi mỗi kết nối chỉ gửi request sau khi nhận được trả lời, những lần server chậm khiến máy phát tải "phối hợp" với server và **không đo đúng trong chính giai đoạn chậm** [WRK2]. Cách sửa của wrk2: phát tải với thông lượng cố định và tính latency từ thời điểm request **đáng lẽ** được gửi theo lịch, không phải lúc nó thật sự được gửi [WRK2].

Cùng ý tưởng xuất hiện ở nhiều công cụ:

| Công cụ | Cơ chế | Lưu ý |
|---|---|---|
| `pgbench` | `-R/--rate`: lịch bắt đầu giao dịch theo phân phối Poisson; latency tính từ thời điểm **đã lên lịch**, nên gồm cả *schedule lag* [PGB] | Không có `-R` thì là closed loop |
| `wrk2` | `-R`: thông lượng cố định, latency từ thời điểm lẽ ra phải gửi, ghi bằng HdrHistogram [WRK2] | README nói rõ chạy dưới 10–20 giây có thể không có ý nghĩa vì giai đoạn hiệu chỉnh 10 giây [WRK2] |
| YCSB | `-target` đặt tốc độ; thread ghi lại "intended start time" khi bị điều tiết [YCT]; `measurement.interval` nhận `op` (mặc định), `intended`, `both` [YM] | **Mặc định `op`**, tức vẫn là latency phục vụ; phải đổi sang `intended` hoặc `both` |
| HdrHistogram | `recordValueWithExpectedInterval()` bù mẫu thiếu khi giá trị vượt khoảng cách dự kiến giữa hai mẫu [HDR] | Là **bù sau**, chỉ đúng khi nhịp gửi thật sự cố định |
| `sysbench` | `--rate` và `--percentile` [SYS]; ở chế độ `--rate`, latency gồm cả thời gian event chờ trong hàng đợi, tính từ lúc luồng sinh đưa event vào hàng theo khoảng cách ngẫu nhiên phân phối mũ [SYSC] | Mốc là lúc event thật sự vào hàng, không phải giờ lên lịch lý thuyết như `pgbench`; hàng đợi đầy thì dừng với lỗi [SYSC] |

### 2.1 Đo thật: cùng một lần khựng, hai kết quả

Kịch bản: `pgbench -S` (chỉ đọc), scale 20 (2 triệu hàng), 8 client, chạy 30 giây. Ở giây thứ 10, một session khác giữ `ACCESS EXCLUSIVE` lock trên `pgbench_accounts` trong 3 giây. Lần 1 closed loop, lần 2 thêm `-R 5000`. Phân vị tính từ log từng giao dịch (`-l`).

| Chỉ số (ms) | Closed loop | `-R 5000`, latency theo lịch | `-R 5000`, chỉ phần phục vụ (trừ schedule lag) |
|---|---|---|---|
| Số mẫu | 869 086 | 149 728 | 149 728 |
| p50 | 0,18 | 0,20 | 0,11 |
| p95 | 0,53 | 1635 | 0,28 |
| p99 | 1,27 | 2741 | 0,43 |
| p99.9 | 4,78 | 2982 | 1,36 |
| max | 3005 | 3005 | 3005 |
| trung bình | 0,27 | 164,7 | 0,30 |

Ba điều đáng nhớ:

1. Ở closed loop, lần khựng 3 giây chỉ xuất hiện ở **max**. 8 client chỉ tạo được 8 mẫu khoảng 3 giây trong gần 870 nghìn mẫu, quá ít để chạm tới p99.9.
2. Cột thứ ba cho thấy một công cụ đo "từ lúc thật sự gửi" sẽ cho kết quả đẹp ngay cả khi phát tải theo tốc độ cố định. **Điều tiết tốc độ chưa đủ; phải đo từ lịch.**
3. 5000 giao dịch/s chỉ bằng khoảng một phần chín năng lực của máy, nhưng 3 giây khựng vẫn đẩy p95 lên hơn 1,6 giây, vì 3 giây trong 30 giây là 10% số request đến.

---

## 3. Percentile: đọc và gộp cho đúng

**Phân vị p99 = x** nghĩa là 99% mẫu nhỏ hơn hoặc bằng x. Vài hệ quả cơ chế:

- **Không cộng, không lấy trung bình phân vị.** p99 của 10 máy không phải trung bình 10 con số p99. Phải gộp **phân phối** (histogram có bucket tương thích) rồi mới tính phân vị. HdrHistogram được thiết kế để ghi phân phối với dải động lớn và độ chính xác cấu hình được [HDR].
- **Số mẫu quyết định phân vị nào đáng tin.** p99.9 của 2000 mẫu dựa trên đúng 2 mẫu.
- **Max là một số liệu thật.** Đừng loại nó như "outlier": nó thường là dấu vết của checkpoint, lock, failover.
- **Thống kê trong database không cho phân vị.** `pg_stat_statements` ghi `mean_exec_time` và `stddev_exec_time`, không có p99 [PGSS]; hơn nữa đó là thời gian thực thi trên server, chưa gồm chờ pool và mạng. Phân vị phải đo ở phía client hoặc từ log từng câu lệnh.

### 3.1 Fan-out khuếch đại đuôi

Ví dụ trong *The Tail at Scale* (Dean và Barroso): mỗi server thường trả lời trong 10 ms nhưng p99 là 1 giây; nếu một request của người dùng phải gom kết quả từ 100 server song song thì 63% request người dùng mất hơn 1 giây [TAIL]. Phép tính là `1 − 0,99^100 ≈ 0,63`, với giả thiết các lời gọi chậm độc lập.

Cùng phép tính cho một trang web gọi 40 truy vấn **nối tiếp**: xác suất gặp ít nhất một truy vấn thuộc nhóm 1% chậm là `1 − 0,99^40 ≈ 33%`. Vậy p99 của truy vấn chi phối trải nghiệm ở khoảng phân vị 67 của trang.

Bài báo cũng mô tả **hedged request** (gửi bản sao khi bản đầu chưa trả lời): trong một benchmark đọc 1000 key trên 100 server BigTable, gửi bản dự phòng sau 10 ms giảm p99.9 từ 1800 ms xuống 74 ms với khoảng 2% request thêm [TAIL]. Với database, chỉ hedge thao tác **đọc idempotent** sang replica, và có giới hạn tỷ lệ, nếu không sự cố chậm sẽ tự nhân đôi tải.

---

## 4. Mô hình định lượng

### 4.1 Little's law

`L = λ × W`: số request đồng thời trung bình bằng tốc độ đến nhân thời gian ở trong hệ [LIT].

- 4000 request/s, mỗi request giữ connection 5 ms → trung bình 20 connection đang bận.
- Database chậm lên 50 ms → cần 200. Pool 30 connection sẽ thành hàng đợi.

Bài của Marc Brooker lưu ý: định luật dùng giá trị trung bình dài hạn và giả định λ và W độc lập; hệ phân tán thật vi phạm cả hai (W tăng theo L, retry làm λ phụ thuộc W) [LIT]. Dùng nó để **kiểm tra chéo số đo**, không để dự đoán điểm sập.

Cho kích thước pool, wiki HikariCP nêu công thức khởi điểm từ dự án PostgreSQL: `(số core × 2) + số spindle hiệu dụng`, core không tính hyper-thread, spindle bằng 0 khi working set nằm hết trong cache, và nhắc phải thử quanh giá trị đó [HIK].

### 4.2 Universal Scalability Law

`C(p) = p / (1 + σ(p−1) + κ·p(p−1))`, với p là số bộ xử lý, σ là phần tranh chấp (tuần tự hoá, xếp hàng), κ là chi phí giữ nhất quán giữa các bên; đỉnh ở `p* = √((1−σ)/κ)`, quá đỉnh thông lượng **giảm** [USL].

Cách dùng thực tế: đo thông lượng ở 4–6 mức concurrency hoặc số core, khớp đường cong để ước lượng σ và κ. σ lớn gợi ý một điểm tuần tự (hàng nóng, một lock, ghi WAL); κ lớn gợi ý chi phí đồng bộ cache giữa core hoặc giữa node. USL là mô hình khớp dữ liệu: nó không biết về điểm gãy đột ngột như working set vượt RAM.

### 4.3 Đường cong khuỷu tay

![[Database-Mastery/assets/dbm-l3-14-02-latency-theo-tai.svg]]

Đo trên cùng máy lab, `pgbench -S -c 16 -R <r>`, mỗi điểm 15 giây:

| Tốc độ yêu cầu (/s) | Đạt được (/s) | Schedule lag trung bình (ms) | p50 (ms) | p99 (ms) |
|---|---|---|---|---|
| 10 000 | 9 959 | 0,08 | 0,19 | 0,81 |
| 20 000 | 19 980 | 0,19 | 0,22 | 4,20 |
| 30 000 | 29 996 | 0,11 | 0,25 | 1,09 |
| 36 000 | 35 914 | 0,26 | 0,32 | 3,79 |
| 40 000 | 38 974 | 379 | 125,5 | 1415 |
| 44 000 | 43 740 | 142 | 70,3 | 605 |

Giữa 36k và 40k có điểm gãy: schedule lag nhảy ba bậc độ lớn. Nhưng hàng 44k lại "tốt hơn" 40k, và p99 ở 20k xấu hơn 30k: **một lần chạy ngắn trên máy chia sẻ CPU là không đủ**. Tài liệu `pgbench` khuyên chạy ít nhất vài phút, lặp lại để xem số có tái lập được không [PGB]. Ở đây kết luận trung thực chỉ là: điểm khuỷu nằm quanh 36–44k, và nên vận hành thấp hơn hẳn.

---

## 5. Từ benchmark tới capacity plan

```
 nhu cầu đỉnh hôm nay ─┐
 tốc độ tăng trưởng  ──┼─► nhu cầu đỉnh tại T ─► đo trên dữ liệu cỡ tại T ─► điểm khuỷu (SLO)
 sự kiện mùa vụ     ───┘                                                       │
                                  công suất dùng được = điểm khuỷu × (1 − headroom)
                                  kiểm tra: còn đạt SLO khi mất 1 node / đang backup / vacuum
```

Bốn tài nguyên phải lập kế hoạch riêng, vì chúng cạn ở thời điểm khác nhau:

| Tài nguyên | Đo gì | Điểm gãy đặc trưng |
|---|---|---|
| CPU | core bận, run queue | tranh chấp và context switch khi concurrency vượt số core |
| Bộ nhớ | tỷ lệ trúng cache, kích thước working set | working set vượt RAM: IOPS đọc tăng đột ngột |
| I/O | IOPS, thông lượng, latency `fsync` | hết IOPS hoặc hết burst credit; checkpoint đè lên đọc |
| Dung lượng | dữ liệu + index + WAL/binlog + bản sao tạm khi rebuild | đầy đĩa dừng cả hệ (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production]]) |

Headroom không có con số chuẩn. Cách suy ra: nếu cụm có N node chia tải đọc và phải chịu mất 1 node, mức dùng tối đa mỗi node không quá `(N−1)/N` của điểm khuỷu, rồi trừ tiếp cho việc nền (backup, vacuum, rebuild index) và sai số dự báo.

---

## 6. Những vấn đề hóc búa

### 6.1 Cache ấm, cache lạnh và trạng thái không dừng

**Hiện tượng.** Lần chạy đầu 3000 TPS, lần sau 9000 TPS, không đổi gì.
**Nguyên nhân.** Buffer pool và page cache chưa có working set; hoặc ngược lại, bảng và index mới nạp nên chưa bloat, chưa có hàng chết. `pgbench` cảnh báo kết quả nhạy với thời gian kể từ lúc khởi tạo do hàng chết tích lại, và autovacuum gây dao động khó đoán [PGB].
**Giới hạn còn lại.** Không tồn tại "trạng thái chuẩn"; database ghi nhiều dao động theo chu kỳ checkpoint và vacuum.
**Phát hiện.** Vẽ TPS và p99 theo từng giây (`-P 1` hoặc `--aggregate-interval`), tìm xu hướng và chu kỳ.
**Xử lý.** Có giai đoạn làm ấm, không tính vào kết quả; chạy đủ dài để bao vài checkpoint và ít nhất một lần autovacuum trên bảng nóng; chạy lặp và báo cáo khoảng dao động.

### 6.2 Máy phát tải là nút cổ chai

**Hiện tượng.** TPS không tăng khi thêm CPU cho database; database còn rảnh.
**Nguyên nhân.** Client bão hoà CPU, GC pause, hoặc NIC. `pgbench` ghi rõ chính nó có thể là nút cổ chai khi số client lớn và khuyên chạy trên máy khác, hoặc nhiều instance [PGB].
**Phát hiện.** Theo dõi CPU của máy phát tải. Ở chế độ `-R`, schedule lag cao trong khi phần phục vụ thấp là dấu hiệu nghẽn phía client hoặc quá ít connection.
**Xử lý.** Tách máy, tăng thread (`-j`), và luôn chạy một phép đo "rỗng" (`SELECT 1`) để biết trần của chính công cụ.

### 6.3 Đo tranh chấp bằng đúng dữ liệu sai

**Hiện tượng.** TPS ghi rất thấp và không tăng theo concurrency; production lại không như vậy, hoặc ngược lại.
**Nguyên nhân.** Kịch bản TPC-B mặc định của `pgbench` cập nhật một hàng trong `pgbench_branches`; số hàng bằng scale factor, nên khi `-c` lớn hơn `-s` bạn đang đo chủ yếu **tranh chấp cập nhật** [PGB].
**Giới hạn.** Phân phối lệch của production khó tái tạo chính xác.
**Phát hiện.** Xem wait event khi đang chạy ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]]): nhiều chờ `transactionid`/`tuple` là tranh chấp hàng.
**Xử lý.** Đặt `-s` không nhỏ hơn `-c`; lấy phân phối key thật từ log (đếm tần suất theo key) rồi mô phỏng.

### 6.4 Đúng trung bình, sai đuôi vì chu kỳ nền

**Hiện tượng.** p50 ổn định, p99.9 có gai đều đặn.
**Nguyên nhân.** Checkpoint ghi dồn và full-page write sau checkpoint ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning]]); compaction trong LSM ([[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]]); merge trong search engine.
**Phát hiện.** Đối chiếu timestamp gai latency với log checkpoint và metric compaction.
**Xử lý.** Benchmark phải dài hơn chu kỳ nền nhiều lần. Một bài đo 60 giây với `checkpoint_timeout` tính bằng phút có thể không chứa checkpoint nào.

### 6.5 Retry biến quá tải thành sập

**Hiện tượng.** Sau một lần chậm ngắn, hệ không tự hồi phục dù tải người dùng đã về bình thường.
**Nguyên nhân.** Client timeout rồi gửi lại trong khi server vẫn đang làm việc cũ; λ thực tế tăng theo W, đúng giả định bị vi phạm của Little's law [LIT].
**Phát hiện.** Tách metric "request gốc" và "lần thử lại".
**Xử lý.** Backoff có jitter, ngân sách retry, timeout phía server (`statement_timeout`) ngắn hơn timeout phía client, và **đưa chính hành vi retry vào benchmark**. `pgbench` có `--max-tries` để mô phỏng retry khi gặp lỗi serialization/deadlock [PGB].

### 6.6 Ngoại suy từ bản sao thu nhỏ

**Hiện tượng.** Test trên 10% dữ liệu đạt, production không đạt.
**Nguyên nhân.** Chiều cao B-tree, tỷ lệ trúng cache, plan do optimizer chọn và chi phí bảo trì đều không tuyến tính theo kích thước. Plan có thể đổi khi thống kê đổi.
**Phát hiện.** So `EXPLAIN (ANALYZE, BUFFERS)` của các truy vấn chính giữa hai môi trường.
**Xử lý.** Sinh dữ liệu đúng **kích thước và phân phối** tại thời điểm T; nếu không thể, nói rõ kết quả không ngoại suy được.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> Chạy ngày 2026-12-24 trên PostgreSQL 16.16, cổng riêng, máy 2 vCPU. Kết quả ở mục 2.1 và 4.3. Số tuyệt đối phụ thuộc máy; hình dạng mới là điều cần quan sát.

```bash
createdb bench && pgbench -i -s 20 bench

# Giả lập một lần khựng 3 giây ở giây thứ 10
stall() { sleep 10; psql -qAt bench -c \
  "BEGIN; LOCK TABLE pgbench_accounts IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(3); COMMIT;"; }

stall & pgbench -S -c 8 -j 2 -T 30 -n -l --log-prefix=closed bench ; wait
stall & pgbench -S -c 8 -j 2 -T 30 -n -l --log-prefix=rate -R 5000 bench ; wait
```

Tính phân vị từ log (cột 3 là latency tính bằng micro giây, cột 7 là schedule lag khi có `-R` [PGB]):

```python
import glob, sys
lat, svc = [], []
for f in glob.glob(sys.argv[1] + '*'):
    for line in open(f):
        p = line.split()
        if p[2] in ('skipped', 'failed'): continue
        t = int(p[2]) / 1000
        lat.append(t)
        if len(p) > 6: svc.append(t - int(p[6]) / 1000)
for name, a in (('latency', lat), ('service', svc)):
    if not a: continue
    a.sort(); q = lambda x: a[min(len(a) - 1, int(x * len(a)))]
    print(name, len(a), q(.5), q(.95), q(.99), q(.999), a[-1])
```

Bài tập thêm (chưa chạy): thêm `-L 50` để thấy số giao dịch *skipped* và *late* (khi dùng cùng `-R`, giao dịch đã trễ quá giới hạn sẽ không được gửi mà được đếm riêng [PGB]). Nhớ rằng giao dịch bị bỏ qua cũng phải được tính là vi phạm SLO, nếu không bạn lại tự tạo ra coordinated omission.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Latency trung bình 2 ms nên người dùng ổn"
> Trung bình che đuôi. Trong lab, lần chạy closed có trung bình 0,27 ms dù hệ đã đứng 3 giây.

> [!question]- "TPS tối đa là năng lực hệ thống"
> Closed loop chạy hết tốc lực cho thông lượng tại điểm bão hoà, nơi latency không còn chấp nhận được. Năng lực dùng được là tốc độ đến cao nhất **còn đạt SLO phân vị**.

> [!question]- "Đã đặt tốc độ cố định là tránh được coordinated omission"
> Chưa đủ. Latency phải tính từ thời điểm theo lịch. YCSB mặc định `measurement.interval=op` [YM].

> [!question]- "p99 toàn hệ = trung bình p99 các instance"
> Sai về toán. Gộp histogram rồi tính lại.

> [!question]- "Benchmark của hãng cho thấy database A nhanh hơn B"
> Chỉ đúng cho workload, cấu hình, mức bền vững (`fsync`, commit mode) của bài đo đó. So sánh mà hai bên khác mức bền vững là vô nghĩa.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. 2000 request/s, mỗi request giữ connection trung bình 8 ms. Cần trung bình bao nhiêu connection bận? Pool 20 có đủ không?
> `L = 2000 × 0,008 = 16`. Trung bình đủ nhưng không còn biên: chỉ cần W tăng lên 10 ms là hết pool. Phải xem phân vị, không chỉ trung bình.

> [!question]- Câu 2. Một trang gọi 20 truy vấn, mỗi truy vấn có p99 = 200 ms, độc lập. Bao nhiêu % lượt tải trang gặp ít nhất một truy vấn chậm hơn 200 ms?
> `1 − 0,99^20 ≈ 18%`.

> [!question]- Câu 3. Chạy `pgbench` mặc định với `-s 1 -c 50`. Bạn đang đo gì?
> Tranh chấp trên một hàng `pgbench_branches`, không phải năng lực database [PGB].

> [!question]- Câu 4. `-R` cho schedule lag tăng đều theo thời gian chạy. Kết luận?
> Tốc độ yêu cầu vượt năng lực (của server, hoặc của client/số connection); tài liệu khuyên giảm tốc độ [PGB]. Phân vị của lần chạy đó phụ thuộc độ dài bài đo nên không dùng làm số liệu latency.

> [!question]- Câu 5. Vì sao hedged request có thể làm sự cố nặng hơn?
> Khi cả cụm chậm, gần như mọi request vượt ngưỡng hedge, tải tăng gần gấp đôi đúng lúc yếu nhất. Cần giới hạn tỷ lệ hedge.

---

## 10. Checklist

- [ ] Viết được workload model: hỗn hợp, phân phối key, kích thước dữ liệu, mô hình đến, think time.
- [ ] SLO phát biểu dạng phân vị tại một tốc độ đến.
- [ ] Công cụ đo latency từ thời điểm theo lịch (hoặc đã hiểu rõ vì sao closed là đúng mô hình).
- [ ] Có làm ấm, chạy dài hơn chu kỳ checkpoint/compaction, lặp ít nhất ba lần.
- [ ] Đã kiểm tra máy phát tải không nghẽn.
- [ ] Cấu hình bền vững giống production.
- [ ] Đã đo khi có việc nền và khi mất một node.
- [ ] Ghi lại phiên bản, cấu hình, script, seed để tái lập.

---

## Chuỗi tri thức liên quan

- [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]] — vì sao `fsync` và page cache quyết định latency ghi.
- [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang]] — working set và tỷ lệ trúng cache.
- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]] — chẩn đoán trong lúc chạy tải.
- [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait]]

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| `-R` lịch Poisson, latency tính từ thời điểm lên lịch, schedule lag, `-L` skipped, định dạng log, `--max-tries`, các "good practices" | PGB |
| Coordinated omission và cách wrk2 đo | WRK2 |
| `recordValueWithExpectedInterval` | HDR |
| Latency của `sysbench --rate` | SYSC |
| YCSB intended start time, `measurement.interval` mặc định `op` | YCT, YM |
| Workload A của YCSB | YA |
| Closed/open/partly-open và các nguyên lý | NSDI |
| 63% và hedged request 1800 → 74 ms | TAIL |
| Little's law và giả định | LIT |
| Công thức USL, p* | USL |
| Công thức pool khởi điểm | HIK |
| `pg_stat_statements` chỉ có mean/stddev | PGSS |
| Ngày phát hành PostgreSQL 19 | P19 |
| Số liệu lab | Tôi đo trên PG 16.16, 2026-12-24 |

## Danh mục nguồn

- **PGB** — PostgreSQL, mã nguồn tài liệu `pgbench` (REL_18_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/pgbench.sgml
- **PGSS** — `pg_stat_statements`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/pgstatstatements.sgml
- **P19** — release notes 19: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/release-19.sgml
- **WRK2** — https://raw.githubusercontent.com/giltene/wrk2/master/README.md
- **HDR** — https://raw.githubusercontent.com/HdrHistogram/HdrHistogram/master/README.md
- **YCT** — https://raw.githubusercontent.com/brianfrankcooper/YCSB/master/core/src/main/java/site/ycsb/ClientThread.java
- **YM** — https://raw.githubusercontent.com/brianfrankcooper/YCSB/master/core/src/main/java/site/ycsb/measurements/Measurements.java
- **YA** — https://raw.githubusercontent.com/brianfrankcooper/YCSB/master/workloads/workloada
- **SYS** — https://raw.githubusercontent.com/akopytov/sysbench/master/README.md
- **SYSC** — https://raw.githubusercontent.com/akopytov/sysbench/master/src/sysbench.c (đọc cùng `src/sb_timer.h`, nhánh master, 2026-12-24)
- **NSDI** — Schroeder, Wierman, Harchol-Balter, *Open Versus Closed: A Cautionary Tale*, NSDI 2006: https://www.usenix.org/legacy/event/nsdi06/tech/full_papers/schroeder/schroeder_html/index.html
- **TAIL** — Dean, Barroso, *The Tail at Scale*, CACM 2013: https://pdos.csail.mit.edu/6.824/papers/tail-dean.pdf
- **LIT** — Marc Brooker, *Little's Law*: https://brooker.co.za/blog/2018/06/20/littles-law.html
- **USL** — N. Gunther, *A General Theory of Computational Scalability Based on Rational Functions*: https://arxiv.org/pdf/0808.1431
- **HIK** — HikariCP wiki, *About Pool Sizing*: https://raw.githubusercontent.com/wiki/brettwooldridge/HikariCP/About-Pool-Sizing.md

> [!note] Lưu ý trung thực
> (1) Cách `sysbench --rate` tính latency được xác nhận bằng đọc mã nhánh master, không chạy thử. (2) Lab chạy client và server chung 2 vCPU, mỗi điểm một lần, 15–30 giây: ngắn hơn chính khuyến cáo của tài liệu `pgbench`; chỉ dùng để minh hoạ cơ chế. (3) Các gợi ý headroom, hedging trên database, và nội dung mục 6.6 là suy luận kỹ thuật của tác giả, không trích từ một nguồn. (4) Ngày 2026-12-24 đã đối chiếu lại các con số, công thức và giả định trích từ NSDI, TAIL, LIT, USL qua công cụ đọc trang (trích đoạn), không đọc toàn văn từng bài.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
