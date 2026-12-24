---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, lakehouse, trino, spark-sql, mpp, shuffle, join, learning]
aliases: [Query engine tách rời, Trino internals, Spark SQL internals, shuffle và skew]
---

# LAKE-04 — Query engine tách rời: Trino và Spark SQL

> **Bài này dành cho ai?** Bạn đọc được `EXPLAIN` của PostgreSQL và muốn hiểu khi engine không sở hữu dữ liệu, chạy trên hàng chục máy, thì truy vấn chậm ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Data lake và lakehouse. Nền: [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01]] · [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02]] · [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Stage, task, split khác nhau thế nào?
> 2. Vì sao shuffle là thao tác đắt nhất?
> 3. Một worker chết giữa truy vấn: Trino và Spark xử lý khác nhau ra sao?
> 4. Broadcast join hay partitioned join, ai quyết định, dựa vào gì?
> 5. Vì sao một task chạy 40 phút trong khi 199 task kia chạy 1 phút?
> 6. Lọc ở bảng dimension làm sao cắt được việc đọc bảng fact?

> [!summary] TL;DR
> 1. Engine **không sở hữu lưu trữ**: nó đọc qua connector/data source, nên thống kê và pushdown phụ thuộc nguồn.
> 2. Kế hoạch bị cắt thành **stage** tại chỗ cần phân phối lại dữ liệu (exchange/shuffle).
> 3. Trino mặc định chạy nối ống trong bộ nhớ: nhanh cho truy vấn tương tác, mất node là hỏng truy vấn. [T2]
> 4. Spark ghi shuffle file ra đĩa và tính lại được từ lineage. [S3]
> 5. Join chọn giữa **broadcast** và **partitioned/shuffle**; thiếu thống kê là chọn sai.
> 6. **Skew, file nhỏ, và không prune** là ba nguyên nhân chậm cần kiểm đầu tiên.

---

## 0. Ẩn dụ: bếp tiệc thuê kho ngoài

Đầu bếp (engine) không có kho; nguyên liệu nằm ở kho thuê (object storage). Bếp trưởng (coordinator/driver) chia việc: mỗi phụ bếp lấy một phần. Khi cần gom mọi nguyên liệu cùng loại về một bàn, tất cả phải dừng lại chuyền cho nhau: đó là shuffle. Nếu một loại chiếm nửa thực đơn, một bàn ngập còn các bàn khác ngồi chờ.

## Ghi chú phiên bản (kiểm tra ngày 2026-12-24)

- Trino: tài liệu hiện hành là bản **484** (release notes đề ngày 15/10/2026). [T7]
- Spark: tài liệu "latest" là **4.3.0**. [S1]
- Lab: chỉ có **DuckDB 2.0.1** trên một máy để minh hoạ pruning, dynamic filter và phân bố khoá. **Không chạy Trino hay Spark**; mọi hành vi của hai engine này lấy từ tài liệu.

---

## 1. Tách compute khỏi storage nghĩa là gì

PostgreSQL sở hữu page, buffer pool, thống kê và WAL. Engine lakehouse thì không:

| Thành phần | PostgreSQL | Engine tách rời |
|---|---|---|
| Lưu trữ | Heap/index riêng | File trên object storage |
| Danh mục | `pg_catalog` | Catalog ngoài + metadata table format |
| Thống kê | `ANALYZE` tự làm | Do connector cung cấp, có thể thiếu |
| Index | B-tree, GIN… | Tóm tắt min/max, bloom, partition |
| Mở rộng | Lên máy to hơn | Thêm worker; dữ liệu không phải di chuyển |

Đổi lại, đường đọc đi qua mạng và chịu chi phí theo request (LAKE-02).

---

## 2. Trino: MPP chạy nối ống

Các khái niệm [T1]:

- **Coordinator** phân tích, lập kế hoạch, quản worker. **Worker** chạy task và trao đổi dữ liệu.
- **Connector** nối Trino với một nguồn (Iceberg, Delta, Hive, PostgreSQL…); một câu SQL join được nhiều catalog.
- **Stage** là một tầng của cây kế hoạch; nó chỉ tồn tại ở coordinator. **Task** là phần việc của stage trên một worker.
- **Split** là một lát dữ liệu, coordinator lấy từ connector. **Driver** là chuỗi **operator** trong bộ nhớ, đơn vị song song thấp nhất.
- **Exchange** chuyển dữ liệu giữa các stage: task ghi vào output buffer, task sau kéo về.

![[Database-Mastery/assets/dbm-lake-04-exchange-shuffle.svg]]

### 2.1 Bộ nhớ, spill và chịu lỗi

Mặc định, chịu lỗi **tắt**: truy vấn gặp lỗi node hoặc thiếu tài nguyên thì hỏng và phải chạy lại. Truy vấn càng dài càng dễ dính. [T2] Có hai chế độ [T2]:

| `retry-policy` | Làm lại cái gì | Hợp với |
|---|---|---|
| `QUERY` | Cả truy vấn | Nhiều truy vấn nhỏ; kết quả trên 32 MB mặc định không được bảo vệ |
| `TASK` | Từng task | Truy vấn batch lớn; **bắt buộc exchange manager** (spool dữ liệu trung gian ra S3, Azure, GCS, HDFS…) |

`TASK` có thể thêm độ trễ cho truy vấn ngắn, tài liệu gợi ý tách cụm. Hỗ trợ tuỳ connector. [T2]

**Spill to disk** (join, aggregation, order by, window) được trang tài liệu gọi là chức năng **legacy**, khuyên dùng fault-tolerant execution kiểu `task` thay thế; một window quá lớn vẫn không spill được. [T3]

---

## 3. Spark SQL: stage ngăn bằng shuffle file

- Phép biến đổi là **lazy**: chỉ ghi nhớ kế hoạch, action mới chạy. [S3]
- Một action chạy thành các **stage** ngăn cách bởi **shuffle**. Shuffle tốn disk I/O, serialization và network I/O. [S3]
- Kết quả map được giữ trong bộ nhớ tới khi không đủ, rồi sắp theo partition đích và ghi ra file; reduce đọc đúng block của mình. File trung gian được giữ để không phải tạo lại, nên job dài có thể chiếm nhiều đĩa (`spark.local.dir`). [S3]
- Mất một partition cache thì được **tính lại từ lineage**. [S3]
- Bộ nhớ hợp nhất: `spark.memory.fraction` mặc định **0,6** của (heap − 300 MB) dùng chung cho execution và storage; `spark.memory.storageFraction` **0,5** là phần storage được miễn bị đẩy ra. [S2]

### 3.1 Adaptive Query Execution (AQE)

Vì thống kê trước khi chạy thường sai, AQE **lập lại kế hoạch giữa các stage** dựa trên kích thước shuffle thực đo. Bật mặc định từ 3.2.0. [S1]

| Cấu hình | Mặc định [S1] |
|---|---|
| `spark.sql.shuffle.partitions` | 200 |
| `spark.sql.autoBroadcastJoinThreshold` | 10 MB (`-1` để tắt) |
| `spark.sql.adaptive.advisoryPartitionSizeInBytes` | 64 MB |
| `spark.sql.adaptive.coalescePartitions.enabled` | true |
| `spark.sql.adaptive.skewJoin.enabled` | true |
| `skewedPartitionFactor` / `skewedPartitionThresholdInBytes` | 5.0 / 256 MB |
| `spark.sql.files.maxPartitionBytes` | 128 MB |
| `spark.sql.files.openCostInBytes` | 4 MB |

AQE làm ba việc hay gặp: **gộp** partition shuffle quá nhỏ, **đổi** sort-merge join sang broadcast/hash khi phía thực tế nhỏ, và **tách** partition bị skew.

---

## 4. Tối ưu quan trọng nhất: đọc ít đi

Thứ tự từ rẻ tới đắt:

1. **Prune partition và file** bằng metadata của table format.
2. **Prune row group/page** bằng statistics Parquet (LAKE-01).
3. **Chiếu cột** (chỉ đọc cột cần).
4. **Pushdown** xuống nguồn: Trino liệt kê predicate, projection, dereference, aggregation, join, limit, top-N; xác nhận bằng `EXPLAIN` (ví dụ aggregation đẩy được thì plan không còn toán tử `Aggregate`). Mỗi loại **tuỳ connector**. [T5]
5. **Dynamic filtering:** khi chạy join, phía build thu thập giá trị khoá và đẩy thành bộ lọc cho phía probe, kể cả lọc split. [T4]

### 4.1 Giới hạn của dynamic filtering trong Trino [T4]

Chỉ cho inner và right join với `=`, `<`, `<=`, `>`, `>=`, `IS NOT DISTINCT FROM`, và semi-join `IN`; connector phải hỗ trợ; khi vượt ngưỡng kích thước, danh sách giá trị bị thay bằng **khoảng min/max** nên lọc kém đi; không thu min/max cho `DOUBLE`, `REAL`.

Lưu ý quan trọng: bộ lọc chỉ **bỏ được file/row group** nếu khoá gom cụm. Khoá rải đều thì vẫn đọc hết, chỉ đỡ việc ở join (Lab 2).

---

## 5. Join phân tán

| | Broadcast | Partitioned / shuffle |
|---|---|---|
| Cách làm | Chép toàn bộ phía build tới mọi node | Chia cả hai phía theo hash khoá |
| Bộ nhớ | Phía build (sau lọc) phải vừa **mỗi** node | Chỉ cần vừa **tổng** các node |
| Mạng | Nhỏ × số node | Cả hai phía đi qua mạng một lần |
| Skew | Không bị ảnh hưởng bởi phân bố khoá | Bị |

Trino mặc định `AUTOMATIC` cho cả thứ tự join và kiểu phân phối; bảng broadcast bị chặn trên ở **100 MB** (cấu hình được). Cơ chế dựa vào **thống kê do connector cung cấp**; không có thống kê thì thứ tự join rơi về `ELIMINATE_CROSS_JOINS`, tức gần như thứ tự bạn viết. [T6] Spark dùng ngưỡng 10 MB và sửa lại lúc chạy nhờ AQE. [S1]

**Storage Partition Join** của Spark: nếu hai bảng đã được partition tương thích ở tầng lưu trữ, join có thể bỏ shuffle; trang tài liệu có ví dụ cấu hình cho Iceberg. [S1] Đây là "colocated join" của thế giới lakehouse.

---

## 6. Những vấn đề hóc búa

### 6.1 Key skew

**Hiện tượng.** 199/200 task xong sớm, một task chạy rất lâu, hết bộ nhớ.
**Cơ chế.** Hash partition gửi **mọi** hàng cùng khoá tới một partition. Thêm partition không chia nhỏ được một khoá.

![[Database-Mastery/assets/dbm-lake-04-skew-salting.svg]]

**Đo.** Lab 3: một khoá chiếm ~50% của 3 triệu hàng: partition lớn nhất 1 507 842, trung vị 7 501, chênh khoảng 200 lần.
**Xử lý.** AQE của Spark coi partition là skew khi lớn hơn 5 lần trung vị **và** trên 256 MB, rồi tách ra [S1]. Partition 200 MB lệch 100 lần vẫn không được xử lý ở mặc định. Cách tay: **salting** (đỉnh còn 195 713), đổi lại phía kia phải nhân bản cho khoá nóng; hoặc broadcast phía nhỏ; hoặc tách khoá nóng xử lý riêng.
**Giới hạn.** Với aggregation, partial aggregate phía map giảm skew; với join thì không. ◇ Skew do `NULL` hay giá trị mặc định là nguyên nhân hay bị bỏ sót. ◇

### 6.2 Thống kê thiếu hoặc sai làm join nổ

**Cơ chế.** Ước lượng phía build nhỏ → broadcast → phía build thật không vừa bộ nhớ. Hoặc ngược lại, shuffle cả bảng tỷ hàng chỉ để join với 100 dòng.
**Đo.** So ước lượng với số hàng thực trong `EXPLAIN ANALYZE` (Trino) hoặc Spark UI.
**Xử lý.** Thu thập thống kê cho bảng; dựa vào AQE; ép kiểu phân phối khi biết chắc (`join_distribution_type` [T6]).
**Giới hạn.** Thống kê file (min/max) không cho biết số giá trị phân biệt đủ chính xác để ước lượng join. ◇

### 6.3 File nhỏ và planning chậm

**Cơ chế.** Mỗi file là ít nhất hai request (footer, dữ liệu) và một entry metadata. Spark tính mỗi lần mở file như 4 MB khi đóng gói partition (`openCostInBytes`) [S1], nhưng điều đó chỉ cân tải, không xoá được chi phí request.
**Đo.** Số file và kích thước trung bình mỗi scan; thời gian planning so với thực thi.
**Xử lý.** Compaction ở table format (LAKE-03).

### 6.4 Mất node giữa chừng

**Cơ chế.** Pipeline trong bộ nhớ không có bản trung gian bền, mất một task là mất dòng chảy. [T2] Spark trả giá bằng ghi đĩa để có điểm làm lại. [S3]
**Đánh đổi.** Độ trễ tương tác đối lại khả năng sống sót. Dùng spot instance cho truy vấn dài mà không bật `TASK` retry là tự rước lỗi.
**Giới hạn.** Mất executor cùng đĩa shuffle thì Spark phải tính lại cả stage trước. ◇

### 6.5 Ghi ra bảng phải đúng một lần

**Cơ chế.** Task có thể chạy lại hoặc chạy trùng; output phải chỉ được tính khi commit (LAKE-03). Ghi vào thư mục trần trên S3 gặp vấn đề rename (LAKE-02).
**Xử lý.** Ghi qua table format; với streaming, dùng định danh transaction idempotent.
**Giới hạn.** Tác dụng phụ ra ngoài (gọi API, ghi JDBC) trong task **không** được commit đó bảo vệ. ◇

### 6.6 Đẩy xuống nguồn: tưởng có mà không

**Hiện tượng.** Truy vấn federated kéo cả bảng từ PostgreSQL về rồi mới lọc.
**Cơ chế.** Pushdown tuỳ connector, kiểu dữ liệu, collation; hàm bọc quanh cột thường chặn pushdown. ◇
**Đo.** `EXPLAIN`: còn `ScanFilterProject`/`Aggregate` nghĩa là engine tự làm. [T5]
**Xử lý.** Viết vị từ trực tiếp trên cột; ETL bảng nóng về lakehouse; bảo vệ database nguồn khỏi scan song song.

### 6.7 Đồng thời và tài nguyên

**Cơ chế.** Hàng trăm truy vấn tương tác và một job ETL lớn tranh bộ nhớ; engine MPP không được thiết kế cho hàng nghìn point query mỗi giây. ◇
**Xử lý.** Tách cụm theo workload (tính toán tách rời làm việc này rẻ), giới hạn đồng thời, cache kết quả.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy ngày 2026-12-24 trên DuckDB 2.0.1, một máy, file cục bộ
> DuckDB **không** phải Trino hay Spark; lab chỉ minh hoạ cơ chế.

```python
import duckdb
c = duckdb.connect(); c.execute("SET threads=4")
c.execute("""COPY (SELECT i AS order_id,
   (CASE WHEN random()<0.5 THEN 1 ELSE (random()*100000)::INT END) AS customer_id,
   random()*1000 AS amount FROM range(3000000) t(i))
 TO 'orders.parquet' (ROW_GROUP_SIZE 100000)""")
c.execute("""COPY (SELECT i AS customer_id, CASE WHEN i%100=7 THEN 'VN' ELSE 'XX' END AS country
 FROM range(100001) t(i)) TO 'cust.parquet'""")
```

### Lab 1 — Pruning theo statistics

```sql
EXPLAIN ANALYZE SELECT sum(amount) FROM 'orders.parquet'
WHERE order_id BETWEEN 1000000 AND 1000100;
```

Quan sát: `Row Groups Scanned: 1 / 30`, đọc khoảng 1,2 MB. `EXPLAIN` thường (không `ANALYZE`) chỉ cho thấy filter nằm ở scan, ước lượng ~600 000 hàng, trong khi thực tế 101.

### Lab 2 — Dynamic filter không prune được khoá rải đều

```sql
EXPLAIN ANALYZE SELECT count(*), sum(amount)
FROM 'orders.parquet' o JOIN 'cust.parquet' c USING(customer_id)
WHERE c.country='VN';
```

Quan sát: plan có `Dynamic Filters: customer_id IN PRF(customer_id)`, scan `orders` chỉ trả 14 911 hàng, nhưng vẫn `Row Groups Scanned: 30 / 30`. Lọc hàng được, lọc I/O không.

### Lab 3 — Mô phỏng phân bố partition

```sql
SELECT max(n), median(n), min(n) FROM
 (SELECT hash(customer_id)%200 p, count(*) n FROM 'orders.parquet' GROUP BY p);
-- salt riêng khoá nóng
SELECT max(n), median(n), min(n) FROM
 (SELECT CASE WHEN customer_id=1 THEN hash(customer_id, order_id%16)%200
              ELSE hash(customer_id)%200 END p, count(*) n
  FROM 'orders.parquet' GROUP BY p);
```

Một lần chạy: `(1507842, 7501, 6751)` và `(195713, 7527.5, 6751)`. Dữ liệu sinh ngẫu nhiên không cố định seed, số sẽ lệch nhẹ giữa các lần.

---

## 8. Trình tự chẩn đoán một truy vấn chậm

| Bước | Hỏi gì | Nếu đúng thì làm gì |
|---|---|---|
| 1 | Planning có chiếm phần lớn thời gian? | Đếm file, manifest; compaction (mục 6.3) |
| 2 | Byte scan lớn hơn nhiều so với kết quả cần? | Kiểm partition, row group pruning, cột được chiếu (mục 4) |
| 3 | Có shuffle lớn ngoài dự kiến? | Kiểm kiểu join và thống kê (mục 5, 6.2) |
| 4 | Một task lâu gấp nhiều lần trung vị? | Phân bố khoá (mục 6.1) |
| 5 | Spill hoặc OOM? | Giảm dữ liệu đi vào toán tử trước khi tăng bộ nhớ |
| 6 | Thời gian chờ nguồn federated? | Xác nhận pushdown (mục 6.6) |

Đi theo thứ tự này vì mỗi bước sau tốn công hơn, và một truy vấn đọc thừa hàng trăm lần thì không tham số bộ nhớ nào cứu được.

---

## 9. Quy tắc thực hành

- Đọc plan để tìm **số byte scan** trước khi chỉnh bộ nhớ.
- Partition thưa và gom cụm theo cột lọc; tránh partition cardinality cao.
- Giữ thống kê cho bảng join.
- Truy vấn tương tác và batch dùng cụm khác nhau.
- Đừng tăng memory để chữa skew; sửa phân bố khoá.

## 10. Hiểu lầm thường gặp

> [!question]- "Thêm worker thì truy vấn nhanh tuyến tính."
> Skew, stage một task, và giới hạn request của storage chặn lại.

> [!question]- "Spark ghi đĩa vì thiếu RAM."
> Shuffle file được ghi như một phần của thiết kế, không chỉ khi thiếu RAM. [S3]

> [!question]- "Trino không spill nên không chạy được truy vấn lớn."
> Có spill (legacy) và có fault-tolerant execution với spool. [T2][T3]

> [!question]- "AQE xử lý mọi skew."
> Chỉ partition vượt cả hai ngưỡng, và chủ yếu ở join. [S1]

> [!question]- "Federated query là miễn phí ETL."
> Nó chuyển chi phí sang database nguồn và mạng.

## 11. Tự kiểm tra

> [!question]- Câu 1. Ranh giới stage nằm ở đâu?
> Nơi dữ liệu phải phân phối lại giữa các worker (exchange/shuffle).

> [!question]- Câu 2. Phía build 2 GB, 20 worker, broadcast tốn gì?
> Mỗi node giữ 2 GB, tổng khoảng 40 GB bộ nhớ và truyền.

> [!question]- Câu 3. Partition 180 MB, trung vị 2 MB, AQE mặc định có tách không?
> Không: vượt hệ số 5 nhưng dưới ngưỡng 256 MB.

> [!question]- Câu 4. Vì sao bảng không có thống kê làm thứ tự join phụ thuộc câu SQL?
> Trino rơi về `ELIMINATE_CROSS_JOINS`, giữ gần như thứ tự viết.

> [!question]- Câu 5. Dynamic filter có mà thời gian scan không giảm, vì sao?
> Khoá không gom cụm nên không bỏ được file/row group.

## 12. Checklist

- [ ] Biết số file, byte scan, số partition của truy vấn chậm.
- [ ] Đã xem phân bố khoá join.
- [ ] Đã xác nhận pushdown bằng `EXPLAIN`.
- [ ] Chính sách retry khớp độ dài truy vấn.
- [ ] Thống kê được cập nhật.

---

## Đọc tiếp

- [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây]]
- [[Database-Mastery/00-Hub-Database-Mastery|Hub]]

---

## Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Khái niệm Trino | T1 |
| Retry policy, exchange manager, hành vi mặc định | T2 |
| Spill legacy | T3 |
| Dynamic filtering và giới hạn | T4 |
| Pushdown | T5 |
| Join enumeration và phân phối | T6 |
| Phiên bản 484 | T7 |
| Cấu hình SQL, AQE, SPJ | S1 |
| `spark.memory.*` | S2 |
| Lazy, shuffle, lineage | S3 |
| Số đo | Lab DuckDB của tôi |

### Danh mục nguồn

- **T1** — Trino concepts: https://trino.io/docs/current/overview/concepts.html
- **T2** — Fault-tolerant execution: https://trino.io/docs/current/admin/fault-tolerant-execution.html
- **T3** — Spill to disk: https://trino.io/docs/current/admin/spill.html
- **T4** — Dynamic filtering: https://trino.io/docs/current/admin/dynamic-filtering.html
- **T5** — Pushdown: https://trino.io/docs/current/optimizer/pushdown.html
- **T6** — Cost-based optimizations: https://trino.io/docs/current/optimizer/cost-based-optimizations.html
- **T7** — Release 484: https://trino.io/docs/current/release/release-484.html
- **S1** — Spark SQL Performance Tuning: https://spark.apache.org/docs/latest/sql-performance-tuning.html
- **S2** — Spark Configuration: https://spark.apache.org/docs/latest/configuration.html
- **S3** — RDD Programming Guide: https://spark.apache.org/docs/latest/rdd-programming-guide.html

> Lưu ý trung thực: (1) Không chạy Trino/Spark. (2) ◇ Partial aggregate và skew, skew do NULL, thống kê join, tính lại stage khi mất shuffle, tác dụng phụ ngoài commit, pushdown bị hàm chặn, giới hạn đồng thời. (3) Mô tả ba việc của AQE là tóm lược theo tên cấu hình và trang tuning. (4) Trang Trino concepts và trang tuning được đọc qua công cụ tóm lược.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]] · [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
