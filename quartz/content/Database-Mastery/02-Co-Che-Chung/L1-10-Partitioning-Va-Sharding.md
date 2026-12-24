---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, partitioning, sharding, consistent-hashing, rendezvous-hashing, rebalancing, hotspot, secondary-index, scatter-gather, learning]
aliases: [Partitioning, Sharding, Consistent hashing, Virtual node, Rendezvous hashing, Jump hash, Hotspot, Global secondary index, Local secondary index, Chia mảnh dữ liệu]
---

# L1-10 — Partitioning và sharding

> **Bài này dành cho ai?** Bạn có một bảng hoặc một cụm sắp vượt sức một máy, hoặc đã partition theo tháng và thấy có truy vấn nhanh hẳn, có truy vấn chậm đi. Bạn muốn biết chọn khoá chia thế nào, thêm nút thì dữ liệu nào phải dời, và những gì **mất đi** khi dữ liệu không còn ở một chỗ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Sao chép mỗi mảnh ra nhiều máy xem [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Chia theo range, hash và list khác nhau ở loại truy vấn nào được lợi?
> 2. Vì sao `hash(key) mod N` là lựa chọn tệ khi số nút thay đổi, và ba thuật toán thay thế đánh đổi gì?
> 3. Vì sao khoá tăng dần biến một cụm 10 nút thành một nút?
> 4. Secondary index cục bộ và toàn cục khác nhau ở bên nào phải trả giá?
> 5. Vì sao bảng partition của PostgreSQL không thể có khoá chính chỉ trên `id`?
> 6. Vì sao chia càng nhiều shard thì độ trễ đuôi của truy vấn toàn cụm càng xấu?

> [!summary] TL;DR (8 dòng)
> 1. **Partitioning** chia một tập dữ liệu thành các mảnh rời nhau; **sharding** thường chỉ việc đặt các mảnh trên nhiều máy.
> 2. **Range** giữ thứ tự (quét dải tốt, dễ nóng ở đầu mút); **hash** rải đều (mất quét dải); **list** gán tường minh theo giá trị.
> 3. Đừng gắn khoá thẳng vào số nút. Dùng tầng trung gian: số partition cố định, vòng băm với virtual node, rendezvous, hoặc tách range động.
> 4. Khoá chia quyết định truy vấn nào đi **một** shard và truy vấn nào phải hỏi **mọi** shard.
> 5. Hotspot có hai loại: do **khoá đơn điệu** (sửa được bằng cách chia khác) và do **một khoá quá nóng** (không thuật toán chia nào sửa được).
> 6. Secondary index cục bộ: ghi rẻ, đọc đắt. Toàn cục: đọc rẻ, ghi chạm nhiều shard.
> 7. Rebalancing là di chuyển dữ liệu **trong lúc** đang phục vụ: chép, đuổi kịp, chuyển định tuyến, và chặn người còn giữ bản đồ cũ.
> 8. Ràng buộc duy nhất, khoá ngoại, join và giao dịch chỉ rẻ khi nằm trọn trong một mảnh.

---

## 0. Ẩn dụ: chia kho hàng

| Ở chuỗi kho | Trong database |
|---|---|
| Kho A giữ mã A–H, kho B giữ I–P | Range partitioning |
| Lấy mã hàng tính ra số kho | Hash partitioning |
| Kho miền Bắc giữ đơn các tỉnh miền Bắc | List partitioning |
| Mọi hàng mới nhập đều dồn vào kho cuối dãy | Hotspot do khoá đơn điệu |
| Một món đang sốt, cả nước hỏi cùng một kệ | Hot key |
| Mỗi kho tự ghi sổ tra theo nhà cung cấp | Local secondary index |
| Một văn phòng trung tâm giữ sổ tra theo nhà cung cấp | Global secondary index |
| Chuyển kệ sang kho mới trong lúc vẫn bán | Rebalancing |

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - PostgreSQL: tài liệu "current" (PostgreSQL 19) [PT]; lab chạy trên **16.16**.
> - MongoDB: trang chọn shard key của bản 9.0 [MG]. CockroachDB: trang distribution layer của tài liệu v26.4 [CR]. Redis Cluster: đặc tả cluster [RC]. DynamoDB: tài liệu secondary index [DY].
> - Các thuật toán băm: Karger et al. [KG], rendezvous hashing [HR], jump consistent hash [JH]; chiến lược partition của Dynamo [D1].

Phân biệt hai mức hay bị trộn: **declarative partitioning** trong một database (một máy, nhiều bảng con) giúp quản trị và cắt bớt phạm vi quét; **sharding** (nhiều máy) mới tăng được năng lực ghi và dung lượng vượt một máy. Cơ chế chia giống nhau, cái giá khác nhau.

---

## 2. Ba cách gán khoá vào mảnh

| Cách | Quy tắc | Được gì | Mất gì |
|---|---|---|---|
| Range | Mảnh giữ một khoảng liên tục của khoá | Quét dải và đọc theo thứ tự chỉ chạm ít mảnh; bỏ cả mảnh cũ rất rẻ | Phân bố theo dữ liệu, dễ lệch; khoá đơn điệu dồn vào mảnh cuối |
| Hash | Mảnh theo giá trị băm của khoá | Rải đều nhiều khoá khác nhau | Quét dải phải hỏi mọi mảnh |
| List | Liệt kê giá trị thuộc mảnh nào | Kiểm soát vị trí (theo vùng, theo khách thuê lớn) | Phải bảo trì danh sách; lệch nếu các giá trị không đều |

PostgreSQL định nghĩa đúng ba kiểu này: range với cận dưới đóng, cận trên mở; list liệt kê giá trị; hash theo cặp modulus và remainder. [PT]

Có thể **ghép**: băm phần đầu khoá để chọn mảnh, sắp theo phần sau trong mảnh (ví dụ `customer_id` rồi `created`). Truy vấn "đơn của một khách trong tháng 3" đi một mảnh và vẫn quét dải được. Đây là mô hình partition key + clustering column, ví dụ trong CQL của Cassandra. [C1]

---

## 3. Từ khoá tới nút: đừng dùng `mod N`

![[Database-Mastery/assets/dbm-l1-10-mod-n-va-vong-bam.svg]]

Với `nút = hash(k) mod N`, đổi N làm đổi số dư của gần như mọi khoá. Mục tiêu của các thuật toán dưới đây là tính **đơn điệu**: khi thêm bucket, khoá chỉ được chuyển **vào bucket mới**, không chạy qua lại giữa các bucket cũ. Karger và cộng sự định nghĩa tính chất này cùng với cân bằng, spread và load trong bài báo consistent hashing. [KG]

**Consistent hashing.** Không gian băm là một vòng; mỗi nút giữ một hay nhiều vị trí (*token*); khoá thuộc token đầu tiên gặp khi đi theo chiều kim đồng hồ. Với mỗi nút chỉ một token, tải rất lệch và không phản ánh được máy mạnh yếu. **Virtual node** cho mỗi máy nhiều token: tải đều hơn, khi một nút chết phần việc của nó tản ra nhiều nút, và máy mạnh nhận nhiều token hơn. [D1]

**Rendezvous (highest random weight).** Với mỗi khoá, tính điểm `hash(khoá, nút)` cho mọi nút và chọn nút điểm cao nhất. Không cần lưu vòng; bỏ một nút chỉ làm các khoá của nút đó đổi chỗ. Cái giá: tra cứu tuyến tính theo số nút. Lấy k nút điểm cao nhất cho ngay danh sách replica. [HR]

**Jump consistent hash.** Một vòng lặp ngắn, gần như không tốn bộ nhớ, cân bằng rất đều. Giới hạn: bucket phải đánh số liên tiếp, chỉ thêm hoặc bớt ở cuối, không gỡ được một bucket bất kỳ. Hợp cho lưu trữ có số shard tăng dần. [JH]

**Số đo mô phỏng** (200 000 khoá, 10 nút, thêm nút thứ 11; tôi tự viết và chạy bằng Python, băm MD5):

| Phương pháp | Khoá phải dời | Nút nặng nhất / trung bình | Nút nhẹ nhất / trung bình |
|---|---|---|---|
| mod N | 90.8% | 1.01 | 0.99 |
| Vòng băm, 1 token/nút | 12.1% | 2.26 | 0.06 |
| Vòng băm, 16 token | 7.1% | 1.34 | 0.65 |
| Vòng băm, 128 token | 8.0% | 1.14 | 0.86 |
| Vòng băm, 1024 token | 9.3% | 1.04 | 0.97 |
| Rendezvous | 9.1% | 1.01 | 0.99 |
| Jump hash | 9.1% | 1.01 | 0.99 |

Gỡ một nút khỏi vòng 128 token: 9.0% khoá dời, **tất cả** là khoá của nút bị gỡ, và được 9 nút còn lại chia nhau. Với 1 token/nút: 21.8% khoá dời và **một** nút hàng xóm gánh hết. (Con số "khoá dời" thấp hơn 9.1% ở cấu hình 16 và 128 token không phải là ưu điểm: nút mới đơn giản nhận ít hơn phần công bằng.)

---

## 4. Các chiến lược rebalancing

| Chiến lược | Cách làm | Đánh đổi | Ví dụ |
|---|---|---|---|
| Số mảnh cố định, nhiều hơn số nút | Khoá → mảnh (cố định mãi) → nút (đổi được). Thêm nút thì chuyển nguyên mảnh | Đơn giản; phải chọn số mảnh từ đầu | Redis Cluster: 16 384 slot, `CRC16(key) mod 16384` [RC]; Dynamo chiến lược 3 [D1] |
| Tách và gộp động | Mảnh lớn quá ngưỡng thì tách đôi; hai mảnh nhỏ kề nhau thì gộp | Tự thích nghi với phân bố; lúc đầu chỉ có một mảnh | CockroachDB: một không gian khoá đã sắp, chia thành *range* [CR] |
| Token theo nút | Mỗi nút giữ một số token; thêm nút thì tách các cung | Không cần điều phối số mảnh; di chuyển dữ liệu khó đóng gói | Cassandra vnode [C2] |

Bài báo Dynamo so ba chiến lược của chính họ. Cách ban đầu (token ngẫu nhiên, mảnh theo giá trị token) làm việc thêm nút chậm (gần một ngày vào mùa cao điểm), phải tính lại Merkle tree khi thành viên đổi, và khó lưu trữ toàn bộ dữ liệu. Cách tốt nhất là chia không gian băm thành Q mảnh bằng nhau, mỗi nút giữ Q/S token: cân bằng tốt nhất, siêu dữ liệu thành viên giảm khoảng ba bậc độ lớn, mảnh di chuyển được nguyên file; đổi lại việc đổi thành viên cần phối hợp. [D1] Bài học: **tách "cách chia" khỏi "cách đặt"**.

### Định tuyến: ai biết khoá ở đâu

- **Client thông minh**: giữ bản đồ, gửi thẳng. Redis Cluster trả `MOVED` khi client hỏi sai nút (cập nhật bản đồ) và `ASK` khi slot đang di chuyển (chỉ chuyển hướng cho một lệnh, không cập nhật bản đồ). [RC]
- **Tầng proxy/router**: client không biết gì. Ví dụ `mongos`. [MG]
- **Nút nào cũng nhận rồi chuyển tiếp**: CockroachDB tra chỉ mục hai tầng `meta1` → `meta2` → dữ liệu, cache kết quả, đọc lại khi cache sai; yêu cầu tới replica không giữ lease thì được báo địa chỉ leaseholder và thử lại trong suốt. [CR]

Mọi kiểu đều dùng **cache của bản đồ**, nên đều phải trả lời câu hỏi: chuyện gì xảy ra khi cache cũ.

---

## 5. Secondary index trên dữ liệu đã chia

![[Database-Mastery/assets/dbm-l1-10-index-cuc-bo-va-toan-cuc.svg]]

| | Cục bộ (mỗi mảnh tự index dữ liệu của mình) | Toàn cục (index được chia theo giá trị index) |
|---|---|---|
| Ghi một hàng | Một mảnh | Mảnh dữ liệu + mảnh của mỗi index bị ảnh hưởng |
| Đọc theo cột index | Mọi mảnh (trừ khi điều kiện có cả khoá chia) | Một mảnh index, rồi lấy hàng |
| Nhất quán index–dữ liệu | Dễ: cùng giao dịch cục bộ | Cần giao dịch phân tán, hoặc chấp nhận trễ |
| Duy nhất toàn cục | Không tự bảo đảm | Làm được nếu cập nhật đồng bộ |

DynamoDB cho thấy cả hai dưới tên riêng, nhưng lưu ý chữ "local" ở đó mang nghĩa hẹp hơn: *local secondary index* **dùng chung partition key** với bảng, chỉ đổi sort key, đọc được nhất quán mạnh, chỉ tạo được lúc tạo bảng, và mỗi giá trị partition key bị giới hạn 10 GB. *Global secondary index* có khoá riêng, truy vấn toàn bảng, chỉ đọc **eventual**, thêm bớt được sau, và có capacity riêng. Hạn mức mặc định mỗi bảng: 20 GSI và 5 LSI. [DY]

PostgreSQL với declarative partitioning chỉ có index **cục bộ** trên từng partition: ràng buộc duy nhất hay khoá chính phải chứa **mọi cột của khoá partition**, vì mỗi index chỉ bảo đảm duy nhất trong partition của nó. [PT]

---

## 6. Truy vấn và giao dịch xuyên mảnh

- **Có khoá chia trong điều kiện** → đi đúng một mảnh. Đây là đường cần tối ưu cho truy vấn nóng.
- **Không có** → *scatter-gather*: gửi mọi mảnh, gom kết quả. MongoDB mô tả đúng như vậy và nói cách này không mở rộng tuyến tính khi thêm shard, dù với tổng hợp lớn thì chạy song song lại có lợi. [MG]
- **Join giữa hai bảng lớn** rẻ khi cả hai chia theo cùng khoá và đặt cùng chỗ (*co-location*); nếu không phải xáo trộn dữ liệu qua mạng hoặc phát tán bảng nhỏ. ◇
- **Giao dịch chạm nhiều mảnh** cần giao thức commit phân tán; độ trễ tăng và xuất hiện trạng thái "không biết đã commit chưa". Đó là chủ đề của L1-14.

Quy tắc thiết kế: chọn khoá chia theo **đơn vị giao dịch** của nghiệp vụ (khách thuê, khách hàng, giỏ hàng) để phần lớn thao tác ghi và join nằm trọn trong một mảnh.

---

## 7. Những vấn đề hóc búa

### 7.1 Khoá đơn điệu: mười nút, một nút làm việc

**Hiện tượng.** Chia range theo `created_at` hoặc id tự tăng; thêm nút nhưng thông lượng ghi không tăng.

**Cơ chế.** Mọi khoá mới lớn hơn mọi khoá cũ nên rơi vào mảnh cuối. Tài liệu MongoDB nêu đúng hiện tượng: khoá đơn điệu dồn mọi lần chèn vào chunk chạm `MaxKey` (hoặc `MinKey`); balancer giảm nhẹ bằng cách chuyển chunk mới sang shard khác nhưng vẫn khuyên tránh. [MG]

**Đánh đổi của cách sửa.** Băm khoá rải đều ghi nhưng mất quét dải theo thời gian. Ghép `(hash-bucket, created_at)` hoặc `(tenant_id, created_at)` giữ được dải trong phạm vi nhỏ, đổi lại truy vấn "mọi thứ trong 1 giờ qua" phải hỏi mọi bucket.

**Phát hiện.** So tỉ lệ ghi giữa các mảnh, không chỉ so dung lượng: dữ liệu có thể đều trong khi tải ghi dồn một chỗ.

### 7.2 Hot key: không thuật toán chia nào cứu được

**Cơ chế.** Partitioning chia **giữa** các khoá. Một khoá là đơn vị nhỏ nhất, nằm trên một mảnh. Trong mô phỏng với phân bố Zipf (s = 1, 300 000 yêu cầu trên 200 000 khoá, vòng băm 256 token), riêng khoá nóng nhất chiếm **7.8%** yêu cầu, và tải các nút trải từ 0.69 đến **1.57** lần trung bình dù số khoá mỗi nút khá đều.

Cardinality cao cũng không đủ: MongoDB tách riêng *frequency* (một giá trị xuất hiện nhiều) làm chunk phình thành *jumbo* không tách được, và cardinality thấp đặt trần cho số shard dùng được. [MG]

**Xử lý theo loại tải.**
- Đọc nóng: cache phía trước, đọc từ nhiều replica.
- Ghi nóng dạng cộng dồn: tách khoá thành `k#0 … k#15`, ghi ngẫu nhiên một phần, đọc thì cộng lại. Đổi ghi rẻ lấy đọc đắt, và chỉ hợp với phép gộp giao hoán.
- Khách thuê quá lớn: cho nó mảnh riêng (list partitioning hoặc bảng ánh xạ tenant → shard).

### 7.3 Rebalancing trong lúc đang ghi

Trình tự chung của việc chuyển một mảnh từ A sang B ◇:

1. Chép ảnh chụp mảnh sang B trong khi A vẫn nhận ghi.
2. Áp các thay đổi phát sinh trong lúc chép cho tới khi B gần đuổi kịp.
3. Chặn ghi rất ngắn, áp nốt phần cuối.
4. Đổi bản đồ định tuyến, kèm một số phiên bản (epoch) tăng dần.
5. A từ chối yêu cầu mang epoch cũ; xoá dữ liệu sau khi chắc không còn ai đọc.

Hai lỗi nguy hiểm: router giữ bản đồ cũ vẫn ghi vào A (mất ghi), và hai nút cùng tin mình sở hữu mảnh. Bước 4–5 chính là fencing (xem L1-18). Redis Cluster thể hiện trạng thái trung gian ra tận giao thức: đích đặt `IMPORTING`, nguồn đặt `MIGRATING`, khoá được chuyển dần, client nhận `ASK`. [RC]

**Đừng tự động hoá mù.** Di chuyển dữ liệu tốn I/O và mạng đúng lúc hệ thống đang quá tải. Nếu bộ phát hiện lỗi coi một nút chậm là chết và bắt đầu tái phân bố, tải lên các nút còn lại tăng, thêm nút bị coi là chết. ◇

### 7.4 Scatter-gather và độ trễ đuôi

Một truy vấn hỏi 100 mảnh phải chờ mảnh chậm nhất. Nếu mỗi mảnh chậm bất thường với xác suất 1% và độc lập, xác suất truy vấn gặp ít nhất một mảnh chậm là `1 − 0.99^100 ≈ 63%`. Sự kiện hiếm ở một máy thành chuyện thường ở mức cụm. (Phép tính số học; vấn đề này được Dean và Barroso bàn trong *The Tail at Scale*, 2013.)

**Xử lý.** Đưa khoá chia vào truy vấn; duy trì bảng hoặc index phi chuẩn hoá theo chiều truy vấn thứ hai; gửi yêu cầu dự phòng tới replica khác sau một ngưỡng; chấp nhận kết quả một phần nếu nghiệp vụ cho phép.

### 7.5 Ràng buộc duy nhất bị vỡ ngoài tầm nhìn

**Lab.** Bảng `orders` chia theo tháng trên `created`:

```
ALTER TABLE orders ADD PRIMARY KEY (id);
ERROR:  unique constraint on partitioned table must include all partitioning columns

ALTER TABLE orders ADD PRIMARY KEY (id, created);      -- được
INSERT INTO orders VALUES (1, 1, '2026-06-15', 1);     -- được, dù id = 1 đã có ở tháng 1
 id |  created   |   tableoid
  1 | 2026-01-02 | orders_202601
  1 | 2026-06-15 | orders_202606
```

Khoá chính `(id, created)` **không** bảo đảm `id` duy nhất. Ứng dụng giả định `findById` trả một hàng sẽ sai.

**Xử lý.** Sinh id từ một nguồn bảo đảm duy nhất (sequence, UUID) và chấp nhận database không kiểm tra hộ; hoặc giữ một bảng không partition làm sổ đăng ký id (ghi thêm một lần mỗi hàng); hoặc đưa thời gian vào định danh để suy ra partition từ id.

### 7.6 Quá nhiều partition

**Lab.** Bảng chia 1 000 partition, mỗi phiên mới; `Planning Time` (lặp 3 lần, ổn định):

| Truy vấn | Partition còn lại | Planning |
|---|---|---|
| `WHERE k = 5` (có khoá chia) | 1 | 0.13–0.16 ms |
| `WHERE v = 5` lần đầu trong phiên | 1 000 | 30–37 ms |
| `WHERE v = 5` lần hai | 1 000 | ~10 ms |

Truy vấn không cắt được partition ở lần đầu trong phiên trả hơn 200 lần thời gian lập plan, các lần sau vẫn khoảng 70 lần; lần đầu đắt hơn vì phải nạp siêu dữ liệu từng partition vào bộ nhớ của phiên. Tài liệu cảnh báo đúng hai chi phí này: thời gian và bộ nhớ lập plan tăng khi còn nhiều partition, và siêu dữ liệu tích lại theo phiên; không nên mặc định nhiều partition hơn là tốt hơn. [PT]

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-24: PostgreSQL 16.16 (Ubuntu 24.04), một instance riêng; mô phỏng băm bằng Python 3. Không có lab nhiều máy, nên phần rebalancing và định tuyến là mô tả theo tài liệu.

```sql
CREATE TABLE orders(id bigint, customer_id int, created date, amount int) PARTITION BY RANGE (created);
-- tạo 12 partition theo tháng của 2026, nạp 600 000 hàng, ANALYZE

EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders WHERE created BETWEEN '2026-03-01' AND '2026-03-31';
--  chỉ Seq Scan on orders_202603; 325 buffer

CREATE INDEX ON orders(customer_id);
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders WHERE customer_id = 42;
--  Append trên cả 12 partition: "index cục bộ" đúng nghĩa

SET plan_cache_mode = force_generic_plan;
PREPARE q(date) AS SELECT count(*) FROM orders WHERE created = $1;
EXPLAIN (ANALYZE) EXECUTE q('2026-05-05');        -- "Subplans Removed: 11": cắt partition lúc thực thi

EXPLAIN SELECT count(*) FROM orders WHERE date_trunc('month', created) = '2026-03-01';
--  quét cả 12 partition: hàm bọc khoá partition làm mất pruning

UPDATE orders SET created = '2026-09-09' WHERE id = 2;   -- hàng chuyển sang orders_202609

-- hash 8 partition, 40% hàng cùng một tenant
--  ev_0…ev_6: 26 800 – 33 600 hàng;  ev_7: 189 600 hàng
```

Bốn điều rút ra: pruning cần điều kiện **trực tiếp** trên khoá partition; pruning xảy ra cả lúc lập plan lẫn lúc chạy [PT]; sửa khoá partition là **di chuyển hàng** [PT]; và băm không chữa được một giá trị chiếm 40%.

Khi bỏ dữ liệu cũ, `DETACH PARTITION` rẻ hơn nhiều so với `DELETE`; bản thường cần khoá `ACCESS EXCLUSIVE` trên bảng cha, bản `CONCURRENTLY` chỉ cần `SHARE UPDATE EXCLUSIVE`. [PT]

---

## 9. Hiểu lầm thường gặp

> [!question]- "Partition là truy vấn nhanh hơn"
> Chỉ truy vấn cắt được partition mới lợi. Truy vấn không có khoá partition phải dò mọi partition và trả thêm chi phí lập plan.

> [!question]- "Consistent hashing làm tải đều"
> Nó giảm lượng dữ liệu phải dời. Độ đều đến từ số token đủ lớn, và không xử lý được hot key.

> [!question]- "Băm khoá là hết hotspot"
> Hết hotspot do **thứ tự**, không hết hotspot do **một giá trị** được dùng quá nhiều.

> [!question]- "Sharding thay được replication"
> Sharding chia dữ liệu; mỗi mảnh vẫn chỉ có một bản. Chịu lỗi cần replication cho từng mảnh, và số máy nhân lên.

> [!question]- "Khoá chia chọn sau cũng đổi được"
> Đổi được ở một số hệ (MongoDB từ 5.0 có `reshardCollection` [MG]) nhưng đó là chép lại dữ liệu, và mọi truy vấn viết theo khoá cũ phải xem lại.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Cụm 4 nút dùng `hash mod N`, thêm 1 nút. Khoảng bao nhiêu phần trăm khoá phải dời? Con số lý tưởng là bao nhiêu?
> mod N dời khoảng N/(N+1) = 80%. Lý tưởng là 1/(N+1) = 20%: đúng phần nút mới cần nhận.

> [!question]- Câu 2. Hệ thống chat chia theo `room_id` bằng hash, một phòng có 2 triệu người. Thêm shard có giúp không?
> Không, phòng đó vẫn ở một shard. Phải chia nhỏ khoá (ví dụ `room_id + bucket thời gian` hoặc nhiều bucket ghi) hoặc đặt riêng.

> [!question]- Câu 3. Vì sao rendezvous hashing hợp khi có vài chục nút nhưng không hợp khi có hàng chục nghìn?
> Mỗi lần tra phải tính điểm cho mọi nút. [HR]

> [!question]- Câu 4. Cần tra đơn hàng cả theo `customer_id` lẫn `merchant_id`, dữ liệu chia theo `customer_id`. Các lựa chọn?
> Scatter-gather (ghi rẻ, đọc theo merchant đắt); index toàn cục theo merchant (đọc rẻ, ghi chạm nhiều mảnh); hoặc bản sao thứ hai chia theo merchant cập nhật bất đồng bộ từ log (đọc rẻ, có trễ).

> [!question]- Câu 5. Vì sao khoá chính `(id, created)` trên bảng partition không tương đương khoá chính `(id)`?
> Index duy nhất là cục bộ theo partition; hai partition khác nhau chứa cùng `id` với `created` khác nhau vẫn hợp lệ.

> [!question]- Câu 6. Router vừa được khởi động lại từ cache cũ sau khi một mảnh đã chuyển. Điều gì phải ngăn nó ghi sai chỗ?
> Nút cũ phải tự biết mình không còn sở hữu mảnh (theo epoch) và từ chối, buộc router làm mới bản đồ. Không thể dựa vào việc mọi router luôn cập nhật kịp.

---

## 11. Checklist thực hành

- [ ] Liệt kê 10 truy vấn nóng và xác nhận phần lớn có khoá chia trong điều kiện.
- [ ] Đo phân bố **tần suất** của khoá chia, không chỉ số giá trị khác nhau.
- [ ] Khoá chia không tăng đơn điệu, hoặc đã có phương án rải.
- [ ] Số mảnh logic lớn hơn đáng kể số nút dự kiến trong vài năm.
- [ ] Đã biết ràng buộc duy nhất và khoá ngoại nào **không còn** được database bảo đảm.
- [ ] Quy trình rebalancing có giới hạn tốc độ, khả năng dừng, và fencing cho chủ cũ.
- [ ] Giám sát tải theo từng mảnh (QPS, độ trễ p99), không chỉ trung bình cụm.
- [ ] Với PostgreSQL: truy vấn chính cắt được partition (kiểm bằng `EXPLAIN`), và số partition có lý do.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Ba kiểu partition và cận; unique phải chứa khoá partition; pruning lúc plan và lúc chạy; đổi khoá partition làm chuyển hàng; khoá của DETACH; chi phí khi nhiều partition | PT |
| Cardinality, frequency, khoá đơn điệu, jumbo chunk, scatter-gather, reshard từ 5.0, `mongos` | MG |
| Range trong không gian khoá đã sắp, meta1/meta2, cache, leaseholder | CR |
| 16 384 slot, CRC16, MOVED/ASK, IMPORTING/MIGRATING | RC |
| LSI/GSI: khoá, nhất quán, 10 GB, thời điểm tạo, hạn mức 20 và 5 | DY |
| Vòng băm, virtual node, ba chiến lược partition và kết quả đánh giá | D1 |
| Định nghĩa consistent hashing, monotonicity, nhiều điểm cho mỗi bucket | KG |
| Rendezvous: thuật toán, ít xáo trộn, chi phí tuyến tính | HR |
| Jump hash: bộ nhớ, cân bằng, giới hạn đánh số | JH |
| Số liệu mô phỏng băm; kết quả PostgreSQL | Tôi chạy ngày 2026-12-24 |

### Danh mục nguồn

- **PT** — PostgreSQL docs, *Table Partitioning*: https://www.postgresql.org/docs/current/ddl-partitioning.html
- **MG** — MongoDB Manual, *Choose a Shard Key*: https://www.mongodb.com/docs/manual/core/sharding-choose-a-shard-key/
- **CR** — CockroachDB docs, *Distribution Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/distribution-layer
- **RC** — Redis, *Cluster specification*: https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- **DY** — Amazon DynamoDB, *Secondary indexes*: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html
- **D1** — DeCandia et al., *Dynamo*, SOSP 2007: https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- **KG** — Karger et al., *Consistent Hashing and Random Trees*, STOC 1997: https://people.csail.mit.edu/karger/Papers/web.pdf
- **HR** — Wikipedia, *Rendezvous hashing* (dẫn lại công trình Thaler & Ravishankar): https://en.wikipedia.org/wiki/Rendezvous_hashing
- **JH** — Lamping & Veach, *A Fast, Minimal Memory, Consistent Hash Algorithm*: https://arxiv.org/pdf/1406.2294
- **C1** — Apache Cassandra source docs, *CQL DDL*: https://raw.githubusercontent.com/apache/cassandra/trunk/doc/modules/cassandra/pages/developing/cql/ddl.adoc
- **C2** — Apache Cassandra source docs, *Dynamo*: https://raw.githubusercontent.com/apache/cassandra/trunk/doc/modules/cassandra/pages/architecture/dynamo.adoc
- Trích theo tên, không mở: Dean & Barroso, *The Tail at Scale*, CACM 2013.

> Lưu ý trung thực: (1) Điểm ◇ chưa đối chiếu nguồn trong đợt này: co-location join; trình tự 5 bước di chuyển mảnh; vòng xoáy tái phân bố khi nhầm nút chậm là chết. (2) Nguồn về rendezvous hashing là Wikipedia, không phải bài báo gốc. (3) Mô phỏng băm dùng một bộ khoá và một hàm băm; các tỉ lệ sẽ dao động theo lần chạy và cách đặt token. (4) Không có lab nhiều máy. (5) Công thức 63% giả định các mảnh chậm độc lập nhau, điều thực tế thường không đúng hẳn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09 Replication]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12 Thuật toán điều khiển đồng thời: 2PL, T/O, OCC, MVCC và SSI]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|REL-PG-22 PostgreSQL: declarative partitioning]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
