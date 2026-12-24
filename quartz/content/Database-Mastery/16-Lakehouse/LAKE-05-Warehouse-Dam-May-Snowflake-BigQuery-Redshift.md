---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, lakehouse, data-warehouse, snowflake, bigquery, redshift, cost, learning]
aliases: [Cloud data warehouse, Snowflake architecture, BigQuery architecture, Redshift architecture]
---

# LAKE-05 — Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc

> **Bài này dành cho ai?** Bạn cần chọn hoặc vận hành một warehouse và muốn hiểu vì sao hoá đơn và độ trễ của ba hệ phản ứng khác nhau trước cùng một truy vấn.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Data lake và lakehouse. Nền: [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01]] · [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02]] · [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03]] · [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Mỗi hệ tách compute khỏi storage ở đâu?
> 2. Không có B-tree, chúng tìm dữ liệu bằng gì?
> 3. Đơn vị tính tiền nào khiến `SELECT *` hay `LIMIT` gây bất ngờ?
> 4. Vì sao 1% dữ liệu đến muộn có thể phá pruning?
> 5. `UPDATE` trên lưu trữ bất biến trả giá thế nào?
> 6. Tăng cỡ cụm và thêm cụm giải hai bài toán khác nhau nào?

> [!summary] TL;DR
> 1. **Snowflake:** ba lớp: lưu trữ trên cloud object storage, **virtual warehouse** độc lập, lớp cloud services. [F1]
> 2. **BigQuery:** compute Dremel đa người thuê, lưu trữ Colossus, shuffle là tầng bộ nhớ phân tán; bạn mua **byte quét** hoặc **slot**. [B1][B2][B4]
> 3. **Redshift:** leader node + compute node chia **slice**, lưu trữ quản lý trên nền S3. [R1]
> 4. Cả ba dựa vào **lưu cột + min/max theo khối**, nên thứ tự vật lý của dữ liệu quyết định chi phí.
> 5. Hợp cho quét và tổng hợp lớn, không hợp làm OLTP.

---

## 0. Ẩn dụ: ba cách thuê bếp

Snowflake: bạn thuê **bếp riêng** theo phút, muốn mấy bếp cũng được, kho chung. BigQuery: bạn đặt món ở **bếp trung tâm khổng lồ**, trả theo lượng nguyên liệu bếp lấy ra (hoặc đặt trước số đầu bếp). Redshift: bạn có **nhà bếp của mình** với bếp trưởng và các bàn chế biến cố định, kho phía sau tự nới rộng.

## Ghi chú phiên bản (kiểm tra ngày 2026-12-24)

- Ba hệ là dịch vụ quản lý, hành vi đổi liên tục và không có số phiên bản người dùng chọn như PostgreSQL. Mọi giá và giới hạn dưới đây theo trang tại ngày kiểm tra (một số trang là bản lưu vài tháng trước đó); hãy mở lại trước khi ra quyết định.
- Tôi **không có tài khoản** trên cả ba hệ. **Không có lệnh nào được chạy trên chúng**; lab là mô phỏng.

---

## 1. Ba kiến trúc

![[Database-Mastery/assets/dbm-lake-05-ba-kien-truc.svg]]

### 1.1 Snowflake

- **Database storage:** dữ liệu được giữ ở dạng cột nén riêng trên cloud storage (ngoài ra hỗ trợ bảng Iceberg và hybrid). **Compute:** các virtual warehouse độc lập, cụm này không ảnh hưởng hiệu năng cụm kia. **Cloud services:** đăng nhập, quyền, metadata, parse và tối ưu truy vấn. Tài liệu mô tả đây là lai giữa shared-disk và shared-nothing. [F1]
- Paper SIGMOD 2016 cho nền tảng thiết kế [F6]: file bảng lớn và **bất biến**; mỗi phiên bản bảng là một **tập file** ghi trong metadata, cho MVCC mức file và snapshot isolation; giữ file cũ tạo ra time travel và clone. Optimizer gán file cho node bằng **consistent hashing** để tái sử dụng cache cục bộ; node xong sớm **"lấy trộm" file** của node bận để giảm straggler; join/sort tràn ra đĩa cục bộ rồi ra S3.

Paper mô tả bản đầu; đừng coi mọi chi tiết còn đúng hôm nay.

### 1.2 BigQuery

- Lưu trữ trên **Colossus**, định dạng cột **Capacitor**; compute là **Dremel**, một cụm đa người thuê; nối bằng mạng Jupiter; điều phối bằng Borg. [B1]
- **Slot** là đơn vị năng lực tính toán; thiếu slot thì truy vấn chậm đi chứ không bị từ chối. Truy vấn là đồ thị **stage**, mỗi stage là hàng đợi các đơn vị việc (ví dụ số khối file); thêm slot quá số đơn vị không giúp gì. [B2]
- **Shuffle** là tầng bộ nhớ phân tán giữa các stage: worker không nói chuyện trực tiếp; có thể tràn ra đĩa. Kế hoạch được điều chỉnh giữa chừng (ví dụ repartition), và worker hỏng thì chỉ **đơn vị việc** đó được xếp lại hàng. [B2]
- Paper VLDB 2020 "Dremel: A Decade of Interactive SQL Analysis at Web Scale" nêu tách lưu trữ và compute là một trong các nguyên tắc nền. [B5]

### 1.3 Redshift

- **Leader node** giao tiếp client, lập kế hoạch, biên dịch mã, phân việc; **compute node** chạy mã đã biên dịch. Mỗi compute node chia thành **slice**, mỗi slice một phần bộ nhớ và đĩa. [R1]
- **Redshift Managed Storage:** tầng lưu trữ tách rời trên nền S3 với SSD cục bộ làm cache, tính tiền riêng. [R1]
- Paper SIGMOD 2022 [R5]: commit đồng bộ xuống S3, theo log và tăng dần; **serializable** nhờ bộ chứng nhận Serial Safety Net trên snapshot isolation; sinh mã **C++** cho mỗi plan và cache đoạn đã biên dịch (cả cache ngoài); Automatic Table Optimization gợi ý và áp distribution/sort key.

Đây là hệ duy nhất trong ba nơi bạn còn nghĩ về **phân phối hàng giữa các node** [R2]:

| Distribution style | Ý nghĩa |
|---|---|
| `AUTO` (mặc định) | Bảng nhỏ bắt đầu bằng ALL, có thể chuyển KEY rồi EVEN |
| `EVEN` | Chia vòng tròn |
| `KEY` | Theo giá trị một cột; hai bảng cùng khoá join được tại chỗ |
| `ALL` | Mỗi node một bản đầy đủ; tốn dung lượng và chậm ghi |

---

## 2. Tìm dữ liệu không cần B-tree

Cả ba lưu cột theo khối và giữ tóm tắt cho mỗi khối.

| | Đơn vị | Tóm tắt | Công cụ điều khiển thứ tự |
|---|---|---|---|
| Snowflake | Micro-partition, 50–500 MB trước nén | Khoảng giá trị, số giá trị phân biệt theo cột [F2] | Clustering key; đo bằng clustering depth |
| BigQuery | Block, cỡ thích nghi | Metadata block [B3] | Partition + clustering (tối đa 4 cột) |
| Redshift | Block 1 MB | Min/max mỗi block [R3] | Sort key compound hoặc interleaved |

Paper Snowflake giải thích lý do bỏ B+-tree: nó cần truy cập ngẫu nhiên, thứ S3 và file nén phục vụ kém, lại thêm chi phí bảo trì; metadata để prune nhỏ hơn nhiều. [F6] Ví dụ trong paper: hai file có khoảng 3..5 và 4..6, vị từ `x >= 6` chỉ cần đọc file sau.

Vài giới hạn cụ thể:
- Snowflake: **vị từ chứa subquery không được dùng để prune**. Clustering depth là độ chồng lấn trung bình; thấp hơn là tốt hơn, nhưng tài liệu nói hiệu năng truy vấn mới là thước đo tốt nhất. [F2]
- BigQuery: chỉ 1 024 ký tự đầu của STRING tham gia clustering; đổi bảng sang clustered không tự sắp lại dữ liệu cũ; reclustering nền miễn phí. Vì không biết trước sẽ đọc block nào, **ước tính chi phí trước khi chạy kém chính xác** với bảng clustered. [B3]
- Redshift: compound sort key hiệu quả khi vị từ dùng **tiền tố** cột; interleaved cho các cột trọng số ngang nhau (tối đa 8) nhưng VACUUM REINDEX lâu hơn nhiều. Dữ liệu nạp vào bảng rỗng được sắp; phần sau cần sắp lại. [R3]

![[Database-Mastery/assets/dbm-lake-05-pruning-gom-cum.svg]]

---

## 3. Mô hình chi phí

### 3.1 Snowflake: thời gian chạy

Warehouse tính tiền khi chạy, **theo giây, tối thiểu 60 giây mỗi lần khởi động/resume**. Ví dụ trong tài liệu: Small 2 credit/giờ, Medium 4; mỗi cỡ lớn hơn khoảng gấp đôi. Cloud services chỉ bị tính phần vượt 10% compute trong ngày. [F3] Cache bảng **mất khi warehouse suspend**; tài liệu gợi ý auto-suspend thấp (ví dụ 5 hoặc 10 phút trở xuống) nhưng khớp với nhịp truy vấn. [F4]

**Ví dụ tính** (Small, 2 credit/giờ): 20 truy vấn mỗi giờ, mỗi truy vấn 5 giây, cách đều 3 phút.
- Auto-suspend 60 giây: mỗi lần resume chạy khoảng 5 + 60 = 65 giây, tổng ≈ 1 300 giây ≈ **0,72 credit/giờ**, đổi lại truy vấn nào cũng gặp cache lạnh.
- Auto-suspend 10 phút: không bao giờ tắt, **2 credit/giờ**.

Đây là phép tính từ quy tắc tính tiền, bỏ qua thời gian resume.

### 3.2 BigQuery: byte hoặc slot

Trang giá ghi on-demand **6,25 USD mỗi TiB xử lý** (1 TiB đầu mỗi tháng miễn phí), tính theo **cột được chọn**, tối thiểu 10 MB mỗi bảng và mỗi truy vấn; `LIMIT` **không** giảm tiền. Theo capacity: trả theo slot-giờ (ở us-central1, Standard 0,04 và Enterprise 0,06 USD), autoscaling tính theo giây với tối thiểu 1 phút. [B4] (Trang giá tôi đọc là bản lưu cuối tháng 10/2026.)

Ví dụ: quét 2 TiB một lần khoảng 12,5 USD; dashboard chạy truy vấn đó 100 lần mỗi ngày khoảng 1 250 USD mỗi ngày nếu không có cache kết quả hay bảng tổng hợp (phép tính, bỏ qua hạn mức miễn phí).

### 3.3 Redshift: node cộng lưu trữ

Cụm tính theo node đang có, lưu trữ quản lý tính riêng. [R1] **Concurrency scaling** đưa truy vấn đủ điều kiện đang phải xếp hàng sang cụm phụ và chỉ tính tiền khi cụm đó chạy; không áp cho bảng dùng interleaved sort key, bảng tạm, Python/Lambda UDF và một số trường hợp khác. [R4]

---

## 4. Ghi và giao dịch

Lưu trữ bất biến (LAKE-01, LAKE-02) làm `UPDATE` thành "thêm bản mới, đánh dấu bản cũ".

- **Snowflake:** thay đổi thay nguyên file, bảng chuyển sang phiên bản mới [F6]; DML dùng metadata micro-partition, xoá toàn bộ hàng là thao tác chỉ trên metadata [F2].
- **Redshift:** `UPDATE`/`DELETE` chỉ **đánh dấu** xoá; `VACUUM DELETE` thu hồi, `VACUUM` mặc định (FULL) còn sắp lại. Có vacuum tự động chạy nền. `VACUUM DELETE` tạm chặn update và delete. [R6] Khác PostgreSQL, nơi `VACUUM` thường không sắp lại hàng.
- **BigQuery:** bài này không nghiên cứu cơ chế DML nên không nêu chi tiết.

---

## 5. Những vấn đề hóc búa

### 5.1 Gom cụm suy giảm vì dữ liệu đến không theo thứ tự

**Hiện tượng.** Bảng từng prune tốt, vài tháng sau quét gần hết.
**Cơ chế.** Một khối chỉ cần một giá trị lạc là khoảng min/max giãn ra.
**Đo.** Lab: 1 triệu giá trị, 1 000 khối. Sắp hoàn hảo: quét **10** khối. Hoán đổi ngẫu nhiên khoảng 1% vị trí: quét **1 000/1 000**. Xáo trộn hoàn toàn: 1 000. Trên hệ thật: clustering depth (Snowflake) [F2], byte billed (BigQuery).
**Xử lý.** Clustering/sort key theo cột lọc; tách dữ liệu muộn vào partition riêng; để dịch vụ nền sắp lại.
**Giới hạn.** Sắp lại là viết lại, tốn compute; chỉ phục vụ tốt một thứ tự chính. Mô phỏng dùng hoán đổi rải đều, là trường hợp xấu; dữ liệu muộn thường chỉ lạc gần, nhẹ hơn.

### 5.2 Hoá đơn do quét thừa

**Cơ chế.** Cột không chọn thì không đọc, nhưng `SELECT *` đọc tất cả; `LIMIT` không cắt được lượng quét ở BigQuery on-demand [B4]; vị từ có subquery không prune ở Snowflake [F2].
**Đo.** Byte processed/scanned mỗi truy vấn, gộp theo người dùng và nhãn.
**Xử lý.** Chặn trần byte cho truy vấn, partition bắt buộc lọc, bảng tổng hợp/materialized view cho dashboard. ◇ (tên tính năng cụ thể từng hệ chưa kiểm trong bài).

### 5.3 Đồng thời: xếp hàng khác với chậm

**Cơ chế.** Cụm lớn hơn giúp truy vấn **phức tạp**; nhiều cụm giúp **hàng đợi**. Tài liệu Snowflake nói thẳng scale up không nhằm giải đồng thời; multi-cluster cần Enterprise trở lên. [F4] Redshift dùng concurrency scaling [R4]; BigQuery chia slot, thiếu slot thì chậm [B2].
**Đo.** Tách thời gian chờ khỏi thời gian chạy.
**Xử lý.** Tách warehouse/queue theo workload; đặt trần cụm tối đa để chặn chi phí.

### 5.4 Skew và phân phối dữ liệu

**Cơ chế.** Với `KEY` distribution, khoá lệch làm một slice gánh nhiều; `ALL` tránh redistribute nhưng nhân bản theo số node. [R2] Với engine shuffle (BigQuery, Snowflake) khoá nóng vẫn dồn về một worker khi join. ◇
**Đo.** Kiểm skew của bảng trong view hệ thống; so thời gian max và trung bình của stage.
**Xử lý.** Để `AUTO` trước; chọn khoá join cardinality cao; xem LAKE-04 về salting.

### 5.5 DML nhỏ, liên tục

**Cơ chế.** Sửa một hàng trong lưu trữ bất biến tốn viết lại khối/file lớn hoặc tạo dấu xoá phải dọn [F6][R6].
**Đo.** Byte ghi so với byte thay đổi; tỉ lệ hàng đánh dấu xoá.
**Xử lý.** Gộp thành lô, nạp vào staging rồi `MERGE` định kỳ. Đừng dùng warehouse làm kho OLTP.
**Giới hạn.** Snowflake có "hybrid tables" [F1] nhắm workload khác; tôi chưa tìm hiểu cơ chế của nó.

### 5.6 Time travel, clone và lưu trữ phình

**Cơ chế.** Giữ file cũ cho phép time travel và clone rẻ; paper nêu thời gian giữ cấu hình được tới 90 ngày [F6]. File cũ vẫn chiếm chỗ và bị tính tiền ◇. Bảng ghi đè nhiều lần mỗi ngày có thể giữ lịch sử lớn hơn dữ liệu hiện hành.
**Xử lý.** Đặt thời gian giữ theo loại bảng; bảng tạm/staging giữ ngắn. Time travel không thay backup ngoài hệ.

### 5.7 Khoá chặt vào nền tảng

**Cơ chế.** Định dạng lưu trữ riêng, SQL dialect, mô hình quyền và chi phí đều khác. Bảng Iceberg (Snowflake hỗ trợ [F1]) giảm khoá ở tầng dữ liệu, không giảm ở SQL và vận hành. ◇
**Xử lý.** Giữ bản ghi gốc và pipeline ở định dạng mở nếu yêu cầu di chuyển là thật; tính cả chi phí egress.

---

## 6. So sánh và chọn

| Câu hỏi | Snowflake | BigQuery | Redshift |
|---|---|---|---|
| Quản bao nhiêu hạ tầng | Chọn cỡ và số warehouse | Ít nhất | Chọn loại và số node |
| Tính tiền compute | Giây chạy | Byte quét hoặc slot | Node đang có |
| Điều khiển vật lý | Clustering key | Partition, clustering | Dist key, sort key |
| Rủi ro chi phí điển hình | Warehouse quên tắt, resume lặt vặt | Quét thừa | Trả cho cụm nhàn rỗi |
| Hợp khi | Nhiều nhóm cần cô lập compute | Tải bùng nổ, không muốn vận hành cụm | Đã ở AWS, tải đều |

Hai cột cuối là đánh giá của tôi suy từ cơ chế tính tiền, không phải kết quả benchmark. Cách chọn đáng tin nhất là chạy **chính workload của bạn** với dữ liệu thật trong vài ngày và so hoá đơn.

So với lakehouse tự dựng (LAKE-03, LAKE-04): warehouse đổi quyền kiểm soát định dạng và engine lấy việc không phải tự làm compaction, catalog và tối ưu.

---

## 7. Phòng thí nghiệm (mô phỏng)

> [!info] Đã chạy ngày 2026-12-24, Python thuần
> Đây **không** phải hành vi đo trên warehouse nào; chỉ mô phỏng pruning min/max.

```python
import random
random.seed(7)
def run(order, N=1_000_000, per=1000):
    v = list(range(N))
    if order == 'random': random.shuffle(v)
    elif order == 'nearly':
        for i in range(N):
            if random.random() < 0.01:
                j = random.randrange(N); v[i], v[j] = v[j], v[i]
    parts = [(min(v[i:i+per]), max(v[i:i+per])) for i in range(0, N, per)]
    lo, hi = 500000, 509999
    print(order, sum(1 for a, b in parts if a <= hi and b >= lo))
for o in ['sorted', 'nearly', 'random']: run(o)
```

Kết quả: `sorted 10`, `nearly 1000`, `random 1000`.

**Bài tập thêm (chưa chạy):** đổi phép hoán đổi thành "trễ tối đa vài khối" (`j` gần `i`) và xem số khối quét; thử khối lớn hơn.

**Trên hệ thật (chưa chạy, theo tài liệu):** Snowflake gọi `SYSTEM$CLUSTERING_INFORMATION` [F2]; BigQuery xem `INFORMATION_SCHEMA.JOBS_BY_PROJECT` với `job_stages` để lấy `slot_ms` và `shuffle_output_bytes_spilled` [B2]; Redshift xem `PG_CLASS_INFO` cho distribution style [R2].

---

## 8. Quy tắc thực hành

- Đo byte quét và thời gian chờ trước khi tăng cỡ.
- Lọc theo cột partition/clustering trong mọi truy vấn lặp lại.
- Tách compute cho ETL và BI.
- Đặt ngân sách, cảnh báo và trần tự động từ ngày đầu.
- Nạp theo lô; tránh DML từng dòng.

## 9. Hiểu lầm thường gặp

> [!question]- "Serverless nghĩa là không cần thiết kế vật lý."
> Partition và clustering vẫn quyết định số byte đọc.

> [!question]- "`LIMIT 10` thì rẻ."
> Không ở BigQuery on-demand: tiền theo cột đã xử lý. [B4]

> [!question]- "Warehouse to hơn thì hết xếp hàng."
> Đồng thời giải bằng thêm cụm, không chủ yếu bằng cỡ. [F4]

> [!question]- "Clustering key giống primary key index."
> Nó chỉ ảnh hưởng cách gom khối để prune, không tra một hàng và không bảo đảm duy nhất. ◇

> [!question]- "Tắt warehouse ngay luôn rẻ nhất."
> Tối thiểu 60 giây mỗi lần resume và mất cache. [F3][F4]

## 10. Tự kiểm tra

> [!question]- Câu 1. Truy vấn 3 giây chạy mỗi 2 phút, auto-suspend 60 giây, Small. Một giờ tốn khoảng bao nhiêu?
> 30 lần × khoảng 63 giây ≈ 1 890 giây ≈ 0,53 giờ × 2 ≈ 1,05 credit.

> [!question]- Câu 2. Vì sao thêm slot có lúc không nhanh hơn?
> Stage chỉ có số đơn vị việc hữu hạn; slot thừa không có gì để làm.

> [!question]- Câu 3. Hai bảng lớn thường join theo `customer_id` trên Redshift. Đặt gì?
> Cùng `DISTKEY(customer_id)`, sau khi kiểm skew của khoá.

> [!question]- Câu 4. Vì sao bảng Redshift nhiều UPDATE chiếm chỗ tăng?
> Hàng cũ chỉ bị đánh dấu cho tới khi VACUUM DELETE.

> [!question]- Câu 5. Cả ba không có B-tree. Tra một đơn hàng theo id phải làm gì?
> Dựa vào pruning theo id (nếu gom cụm theo id) và vẫn đọc nguyên khối; tải tra điểm dày nên để ở database OLTP.

## 11. Checklist

- [ ] Biết đơn vị tính tiền và người chịu trách nhiệm theo dõi.
- [ ] Bảng lớn có chiến lược partition/clustering/sort.
- [ ] Có đo độ suy giảm gom cụm.
- [ ] Workload tách theo cụm/queue.
- [ ] Đã quyết định thời gian giữ lịch sử.
- [ ] Có kế hoạch thoát (export định dạng mở) nếu cần.

---

## Đọc tiếp

- [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
- [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC]]

---

## Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Ba lớp Snowflake, hybrid/Iceberg tables | F1 |
| Micro-partition, metadata, depth, subquery không prune | F2 |
| Tính tiền warehouse | F3 |
| Cache, auto-suspend, scale up/out | F4 |
| File bất biến, MVCC, cache, file stealing, không B-tree, spill, 90 ngày | F6 |
| Colossus, Capacitor, Dremel, Jupiter, Borg | B1 |
| Slot, stage, shuffle, lập lại việc | B2 |
| Clustering BigQuery | B3 |
| Giá BigQuery | B4 |
| Nguyên tắc tách storage/compute | B5 |
| Leader, compute, slice, RMS | R1 |
| Distribution style | R2 |
| Block 1 MB, sort key | R3 |
| Concurrency scaling | R4 |
| Commit, serializable, biên dịch, ATO | R5 |
| VACUUM | R6 |

### Danh mục nguồn

- **F1** — Snowflake, Key concepts and architecture: https://docs.snowflake.com/en/user-guide/intro-key-concepts
- **F2** — Micro-partitions & Data Clustering: https://docs.snowflake.com/en/user-guide/tables-clustering-micropartitions
- **F3** — Understanding compute cost: https://docs.snowflake.com/en/user-guide/cost-understanding-compute
- **F4** — Warehouse considerations: https://docs.snowflake.com/en/user-guide/warehouses-considerations
- **F6** — Dageville et al., *The Snowflake Elastic Data Warehouse*, SIGMOD 2016: https://www.cs.cmu.edu/%7E15721-f24/papers/Snowflake.pdf
- **B1** — Google Cloud blog, Separation of storage and compute in BigQuery: https://cloud.google.com/blog/products/bigquery/separation-of-storage-and-compute-in-bigquery
- **B2** — BigQuery Admin reference guide, Query processing: https://cloud.google.com/blog/topics/developers-practitioners/bigquery-admin-reference-guide-query-processing
- **B3** — BigQuery, Clustered tables: https://docs.cloud.google.com/bigquery/docs/clustered-tables
- **B4** — BigQuery pricing: https://cloud.google.com/bigquery/pricing
- **B5** — Melnik et al., *Dremel: A Decade of Interactive SQL Analysis*, VLDB 2020 (đọc abstract): https://research.google/pubs/dremel-a-decade-of-interactive-sql-analysis-at-web-scale/
- **R1** — Redshift, system architecture: https://docs.aws.amazon.com/redshift/latest/dg/c_high_level_system_architecture.html
- **R2** — Distribution styles: https://docs.aws.amazon.com/redshift/latest/dg/c_choosing_dist_sort.html
- **R3** — Sort keys: https://docs.aws.amazon.com/redshift/latest/dg/t_Sorting_data.html
- **R4** — Concurrency scaling: https://docs.aws.amazon.com/redshift/latest/dg/concurrency-scaling.html
- **R5** — Armenatzoglou et al., *Amazon Redshift Re-invented*, SIGMOD 2022: https://www.cs.cmu.edu/~15721-f24/papers/Redshift_Revinvented.pdf
- **R6** — Redshift, VACUUM: https://docs.aws.amazon.com/redshift/latest/dg/r_VACUUM_command.html

> Lưu ý trung thực: (1) Không chạy trên Snowflake, BigQuery hay Redshift. (2) ◇ Skew trong engine shuffle của hai hệ serverless, tính tiền lịch sử, tính chất clustering key không duy nhất, mức giảm khoá nhờ Iceberg, công cụ chặn chi phí. (3) B1 và B2 là bài blog chính thức, có thể cũ hơn sản phẩm. (4) Trang giá và một số trang được đọc từ bản lưu, qua công cụ tóm lược. (5) Cơ chế DML của BigQuery không được trình bày.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-20-ETL-ELT-Va-Nap-Lo-Lon|L3-20 ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
