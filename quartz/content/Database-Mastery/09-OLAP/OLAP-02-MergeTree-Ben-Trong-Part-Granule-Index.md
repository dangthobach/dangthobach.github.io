---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, olap, clickhouse, mergetree, sparse-index, granule, partition, projection, skipping-index, merge, learning]
aliases: [MergeTree internals, ClickHouse part, granule, mark file, sparse primary index, too many parts, data skipping index, projection]
---

# OLAP-02 — MergeTree bên trong: part, granule, mark, sparse index và merge

> **Bài này dành cho ai?** Bạn đã tạo bảng `ENGINE = MergeTree ORDER BY (...)` và thấy nó nhanh, nhưng chưa trả lời được: index của nó nằm ở đâu, vì sao truy vấn này đọc 1 granule còn truy vấn kia đọc cả bảng, và vì sao insert nhỏ liên tục làm sập hệ thống.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Columnar OLAP. Nền tảng columnar (lưu theo cột, codec, vector hoá) ở [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một *part* gồm những file gì, và Wide khác Compact ở đâu?
> 2. Primary index của MergeTree khác B-tree của PostgreSQL thế nào, và vì sao nó nằm gọn trong RAM dù bảng có hàng tỷ hàng?
> 3. Mark file chứa gì, và làm sao engine nhảy được vào giữa một file nén?
> 4. `ORDER BY`, `PRIMARY KEY` và `PARTITION BY` mỗi cái quyết định điều gì?
> 5. Vì sao lọc theo cột thứ hai của khoá gần như không dùng được index?
> 6. Lỗi `Too many parts` thật sự nói gì, và vì sao nâng ngưỡng không chữa được?

> [!summary] TL;DR (8 dòng)
> 1. Bảng MergeTree là **tập các part bất biến**. Mỗi `INSERT` tạo ít nhất một part mới; không có gì được sửa tại chỗ.
> 2. Trong part, hàng **được sắp theo `ORDER BY`**, cắt thành **granule** (mặc định tới 8192 hàng).
> 3. **Primary index thưa**: một dòng cho mỗi granule, chứa khoá của hàng đầu granule. Nó trả lời "granule nào *có thể* chứa", không phải "hàng nào".
> 4. **Mark file** của từng cột đổi số granule thành hai offset: vị trí block nén trong file `.bin` và vị trí bên trong block sau giải nén.
> 5. `PRIMARY KEY` là **tiền tố** của `ORDER BY`, không ép duy nhất. `PARTITION BY` là công cụ **quản lý vòng đời dữ liệu**, không phải index.
> 6. Lọc theo tiền tố khoá: tìm nhị phân. Lọc theo cột phía sau: *generic exclusion search*, hiệu quả phụ thuộc lực lượng của cột đứng trước.
> 7. Cột ngoài khoá cần **skipping index** (loại bỏ granule theo xác suất) hoặc **projection** (một bản sao sắp theo thứ tự khác).
> 8. **Merge nền** gộp part nhỏ thành part lớn. Insert tạo part nhanh hơn merge gộp thì insert bị làm chậm rồi bị từ chối.

---

## 0. Ẩn dụ: kho thùng hồ sơ có nhãn

Một kho lưu trữ nhận hồ sơ theo từng **chuyến xe**. Mỗi chuyến, nhân viên sắp hồ sơ theo mã khách rồi đóng vào **một thùng niêm phong**; thùng đã niêm phong không bao giờ mở ra sửa. Trong thùng, cứ 8192 tờ có **một tấm bìa ngăn**, và trên nắp thùng dán **một tờ mục lục** chỉ ghi mã của tờ đầu tiên sau mỗi tấm bìa.

| Ở kho | Trong MergeTree |
|---|---|
| Thùng niêm phong | Part (bất biến) |
| Hồ sơ trong thùng đã sắp theo mã | Hàng sắp theo `ORDER BY` |
| Tấm bìa ngăn mỗi 8192 tờ | Ranh giới granule |
| Tờ mục lục trên nắp: mã của tờ đầu mỗi ngăn | Sparse primary index |
| Bảng "ngăn 57 nằm cách mép thùng bao nhiêu" | Mark file |
| Ban đêm dồn nhiều thùng nhỏ thành một thùng lớn, sắp lại | Merge nền |
| Mỗi tháng một dãy kệ riêng, bỏ cả dãy khi hết hạn | Partition |
| Quá nhiều thùng nhỏ chưa dồn kịp, kho từ chối nhận xe | `Too many parts` |

Điểm mấu chốt của ẩn dụ: mục lục **không** nói hồ sơ của khách 42 nằm ở tờ nào. Nó chỉ nói "nếu có thì nằm trong ngăn 57". Tìm trong ngăn là việc lật giấy.

---

## 1. Part: đơn vị vật lý của bảng

### 1.1 Mỗi insert là một part

Khi một tập hàng được chèn, ClickHouse **sắp** chúng theo khoá sắp xếp và sinh primary index, **tách** thành từng cột, **nén** từng cột, rồi **ghi** các file cột cùng index vào một thư mục mới. Thư mục đó là một part. [C2] Part tự chứa mọi metadata cần để đọc nó (primary index, skipping index, thống kê, checksum, min-max của partition), nên không cần một catalog trung tâm. [C2]

So với PostgreSQL: không có buffer pool chứa page bẩn, không có WAL cho từng hàng. Tính bền của một insert đến từ việc cả part được ghi ra đĩa rồi mới được "công bố". Đổi lại, **chi phí cố định của một insert là chi phí tạo một thư mục với nhiều file**, bất kể insert đó có 1 hàng hay 1 triệu hàng.

### 1.2 Wide và Compact

| | Wide | Compact |
|---|---|---|
| Bố cục | Mỗi cột một file dữ liệu và một file mark | Mọi cột trong một file |
| Khi nào | Part đạt `min_bytes_for_wide_part` hoặc `min_rows_for_wide_part` | Part nhỏ hơn ngưỡng |
| Hợp với | Đọc chọn lọc vài cột trên part lớn | Insert nhỏ, thường xuyên: ít file hơn |

Nguồn: [C1]. Trên bản lab, `min_bytes_for_wide_part` là 10 485 760 (10 MiB) và `min_rows_for_wide_part` là 0, khớp với con số 10 MB trong bài báo VLDB. [C4] Lab cho thấy đúng điều đó: part 1000 hàng là `Compact`, các part hơn 1 triệu hàng là `Wide`.

### 1.3 Bên trong một thư mục part Wide

Liệt kê thật từ lab (bảng có partition theo tháng, một bloom filter index và một projection):

```
tenant.bin  tenant.cmrk2      ts.bin  ts.cmrk2      url.bin  url.cmrk2  ...   -- dữ liệu + mark từng cột
primary.cidx                  -- sparse primary index (đã nén)
partition.dat  minmax_ts.idx  -- giá trị partition và min/max của cột partition
skp_idx_ix_user.idx  skp_idx_ix_user.cmrk2   -- skipping index
p_user.proj/                  -- projection: một part con nằm trong part
columns.txt  count.txt  checksums.txt  default_compression_codec.txt  metadata_version.txt
```

### 1.4 Tên part mang thông tin

`202601_1_4_1` đọc là: partition `202601`, gộp các block từ số 1 tới số 4, mức merge 1. Trong lab, bốn part mức 0 (`202601_1_1_0` … `202601_4_4_0`) sau `OPTIMIZE` thành đúng `202601_1_4_1`. Khi có mutation, tên có thêm hậu tố phiên bản (`202601_1_4_1_8`). Mức (level) tăng một sau mỗi lần merge; mức 0 nghĩa là chưa từng được gộp. [C2][C3] Trang tài liệu về part không giải thích từng thành phần của tên mà trỏ về mã nguồn [C2]; cách đọc trên khớp với mã nguồn (`partition_minblock_maxblock_level[_mutation]`) [M1] và quan sát từ lab.

---

## 2. Granule, primary index và mark

![[Database-Mastery/assets/dbm-olap-02-duong-doc-index-mark-block.svg]]

### 2.1 Granule

Granule là nhóm hàng liên tiếp, đơn vị nhỏ nhất mà engine chọn đọc hay bỏ. Mặc định `index_granularity = 8192` hàng. Granule là **thích nghi**: nó chứa từ 1 tới `index_granularity` hàng tuỳ kích thước hàng, và còn bị chặn bởi `index_granularity_bytes`; một hàng to hơn ngưỡng byte thì tự thành một granule. [C1] Bản lab có `index_granularity_bytes` = 10 MiB.

Granule là khái niệm **logic**: nó là một khoảng số thứ tự hàng dùng chung cho mọi cột. Nó không trùng với block nén. Trong lab, cột `ts` (4 byte mỗi giá trị) có block nén 65 536 byte gốc, tức đúng **hai granule mỗi block**.

### 2.2 Sparse primary index

Primary index lưu **một mục cho mỗi granule**: giá trị các cột khoá của hàng đầu tiên trong granule. [C1] Đọc thật bằng hàm bảng `mergeTreeIndex` trên bảng `ORDER BY (tenant, ts)`:

```
mark_number  rows_in_granule  tenant  ts
0            8192             0       2026-01-01 00:00:00
1            8192             0       2026-01-05 17:46:40
2            8192             1       2026-01-04 01:06:40
3            8192             2       2026-01-02 08:26:41
```

Part 1 111 953 hàng có 137 mark: 136 granule cộng một mark cuối có 0 hàng đánh dấu điểm kết thúc.

**Vì sao thưa mà vẫn đủ.** Một B-tree của PostgreSQL có một mục cho **mỗi hàng**: bảng 1 tỷ hàng là hàng chục GB index, phải đọc từ đĩa theo page. Index thưa trên cùng bảng có khoảng 122 nghìn mục và nằm trọn trong RAM. Bài báo VLDB đưa ví dụ 1000 mục index cho 8,1 triệu hàng. [C4] Trong lab, index của part 1,1 triệu hàng chiếm 1096 byte trong bộ nhớ.

**Cái giá.** Index chỉ định vị tới granule. Sau đó engine phải đọc và lọc cả granule. Tài liệu nói thẳng: đọc một khoảng khoá có thể kéo theo tới `index_granularity * 2` hàng thừa cho mỗi khối. [C1] Với truy vấn phân tích quét hàng triệu hàng, 8192 hàng thừa là nhiễu. Với tra cứu một hàng, đó là toàn bộ chi phí.

**Không ép duy nhất.** Chèn nhiều hàng trùng primary key là hợp lệ. [C1] "Primary key" ở đây là khoá *định vị*, không phải ràng buộc.

### 2.3 Mark: cầu nối từ số granule tới byte

Biết cần granule 57, engine còn phải biết nó nằm ở byte nào của `ts.bin`. File nén không định địa chỉ trực tiếp được, nên mỗi cột có một **mark file** với một mục cho mỗi granule gồm hai offset [C4]:

1. Vị trí bắt đầu của **block nén** chứa granule, tính trong file `.bin`.
2. Vị trí bắt đầu của granule **bên trong block sau khi giải nén**.

Đọc thật bằng `mergeTreeIndex(..., with_marks = true)` cho cột `ts`:

```
mark 0: (0, 0)        mark 1: (0, 32768)
mark 2: (8029, 0)     mark 3: (8029, 32768)
```

Hai granule đầu cùng nằm trong block nén ở offset 0 (granule thứ hai bắt đầu sau 32 768 byte giải nén, tức 8192 giá trị 4 byte); block nén kế tiếp bắt đầu ở byte 8029 của file.

Trên bản lab, primary index và mark đều được nén trên đĩa (`compress_primary_key = 1`, `compress_marks = 1`, đuôi file `.cidx` và `.cmrk2`), và mark được giữ trong một cache riêng trong RAM (`mark_cache_size`).

### 2.4 Đường đọc một truy vấn, theo thứ tự thao tác

Với `WHERE tenant = 42 AND ts >= '2026-01-10' AND ts < '2026-01-11'`, kế hoạch `EXPLAIN indexes = 1` của lab liệt kê đúng trình tự:

1. **Min-Max** trên cột partition `ts`: 1/5 part còn lại.
2. **Partition** theo `toYYYYMM(ts)`: giữ nguyên 1 part.
3. **PrimaryKey**: điều kiện trên `(tenant, ts)`, *binary search*, còn **1/136 granule**.
4. **Skip index** (nếu có).
5. Với mỗi cột cần đọc: tra mark của các granule còn lại → đọc block nén → giải nén → lấy đúng các granule.
6. **PREWHERE** lọc hàng trong granule, rồi mới đọc cột còn lại (xem OLAP-01).

Bất biến đáng nhớ: mọi bước từ 1 tới 4 chỉ **loại trừ**. Không index nào của MergeTree khẳng định "hàng này thoả"; chúng chỉ khẳng định "vùng này chắc chắn không có".

Về đồng thời: một truy vấn đọc trên **tập part đang active tại lúc nó bắt đầu**; không có khoá dài, insert không chặn đọc. [C1] Đây là một dạng snapshot ở mức part, rẻ hơn nhiều so với MVCC ở mức tuple của PostgreSQL, vì part bất biến.

---

## 3. `ORDER BY`, `PRIMARY KEY`, `PARTITION BY`

| Mệnh đề | Quyết định | Không quyết định |
|---|---|---|
| `ORDER BY` (sorting key) | Thứ tự vật lý của hàng trong mỗi part; do đó quyết định nén và độ tụ | Thứ tự giữa các part; thứ tự kết quả truy vấn |
| `PRIMARY KEY` | Cột nào được ghi vào sparse index | Tính duy nhất |
| `PARTITION BY` | Part nào được gộp với part nào; đơn vị để `DROP`/`MOVE`/TTL | Tốc độ truy vấn nói chung |

### 3.1 `PRIMARY KEY` là tiền tố của `ORDER BY`

Không khai báo `PRIMARY KEY` thì sorting key kiêm luôn primary key. Khai báo riêng thì các cột của nó phải là **tiền tố** của sorting key. [C1] Lý do tách: sorting key có thể cần dài để các engine gộp hàng theo khoá (Summing, Aggregating, Replacing ở OLAP-03) nhận diện "cùng khoá", trong khi index chỉ cần vài cột đầu để định vị.

Một chi tiết ít người biết, thấy được trong lab: bảng `ORDER BY (a, b, c)` và bảng `PRIMARY KEY (a) ORDER BY (a, b, c)` có **cùng kích thước index trong RAM** (1472 byte cho 368 mark). Nguyên nhân là setting `primary_key_ratio_of_unique_prefix_values_to_skip_suffix_columns` (0,9 trên bản lab): nếu giá trị của một cột khoá đổi ở ít nhất tỉ lệ đó số mark, các cột khoá phía sau không được nạp vào bộ nhớ, vì chúng không còn giúp loại trừ gì. [S]

### 3.2 `PARTITION BY` không phải index

Tài liệu nói rõ: partition thường không cần thiết, mục đích chính là **quản lý dữ liệu** chứ không phải tốc độ truy vấn; hiệu năng truy vấn nên dựa vào `ORDER BY`. Đừng partition quá mịn, đừng partition theo mã khách hàng; theo tháng thì dùng `toYYYYMM(cột_ngày)`. [C1]

Cơ chế: mỗi part thuộc đúng một partition, và **merge chỉ diễn ra trong cùng partition**. [C3] Hệ quả hai chiều:

- Tốt: `ALTER TABLE ... DROP PARTITION` xoá cả một tháng bằng cách bỏ thư mục, không viết lại gì.
- Xấu: một `INSERT` chứa hàng của 50 partition tạo **50 part**. Số part tối thiểu của bảng bằng số partition.

Engine có rào chắn: một block insert chạm quá `max_partitions_per_insert_block` (mặc định 100) partition thì bị từ chối. Lab: chèn 150 ngày vào bảng `PARTITION BY d` nhận lỗi `Too many partitions for single INSERT block (more than 100)`.

So với PostgreSQL: declarative partitioning ở đó cũng nhằm quản lý và partition pruning, nhưng mỗi partition là một bảng với B-tree riêng nên số partition lớn chủ yếu làm chậm lập kế hoạch. Ở MergeTree, partition quá mịn tấn công thẳng vào cơ chế merge.

---

## 4. Khi điều kiện không phải tiền tố khoá

### 4.1 Tìm nhị phân và generic exclusion search

Kết quả thật trên cùng một part 136 granule, khoá `(tenant, ts)`:

| Điều kiện | Thuật toán (theo EXPLAIN) | Granule đọc |
|---|---|---|
| `tenant = 42 AND ts` trong 1 ngày | binary search | 1 / 136 |
| chỉ `ts` trong 1 giờ | generic exclusion search | 135 / 136 |
| `user_id = 123456` (ngoài khoá) | không dùng được | toàn bộ |

Vì sao cột thứ hai gần như vô dụng ở đây: index chỉ biết khoá của **hàng đầu** mỗi granule. Với granule có mark `(42, 09/01)` và mark kế `(42, 14/01)`, engine suy ra được mọi hàng trong granule có `tenant = 42` và `ts` trong khoảng đó, nên loại trừ được theo `ts`. Nhưng nếu hai mark liên tiếp là `(41, …)` và `(42, …)`, granule trải qua ranh giới tenant, `ts` bên trong có thể là bất kỳ giá trị nào, và không loại được. Bảng lab có 100 tenant trên 136 granule: gần như mọi granule đều vắt qua ranh giới.

Quy luật rút ra: generic exclusion search hiệu quả khi **cột đứng trước có lực lượng thấp** (nhiều granule liên tiếp cùng giá trị cột đầu). Tài liệu MergeTree minh hoạ cùng hiện tượng: với khoá `(CounterID, Date)`, điều kiện chỉ trên `Date` phải đọc gần hết các khoảng mark. [C1] (Tên "generic exclusion search" xuất hiện trong đầu ra `EXPLAIN` của lab; trang tài liệu tôi đọc không mô tả thuật toán này bằng tên.)

Điều kiện dùng được index: so sánh bằng/khác/khoảng trên cột khoá, `IN`, `LIKE` với tiền tố cố định, tổ hợp logic của chúng, và một số hàm đơn điệu trên cột khoá. Không thoả thì quét toàn bộ. [C1]

### 4.2 Data skipping index

Skipping index lưu một **tóm tắt** cho mỗi nhóm granule; khi tóm tắt chứng minh điều kiện không thể đúng, cả nhóm bị bỏ. `GRANULARITY n` nghĩa là gộp *n* granule thành một khối được tóm tắt; mặc định 1. [C1]

| Loại | Tóm tắt lưu gì | Hợp với |
|---|---|---|
| `minmax` | Giá trị nhỏ nhất, lớn nhất | Cột tương quan với thứ tự sắp xếp |
| `set(N)` | Tập giá trị khác nhau (tới N) | Cột ít giá trị trong mỗi khối |
| `bloom_filter(p)` | Bloom filter, tỉ lệ dương tính giả mặc định 0,025 | So sánh bằng, `IN` trên cột lực lượng cao |
| `text` | Inverted index toàn văn | Tìm từ trong văn bản |
| `vector_similarity` | Chỉ mục láng giềng gần đúng | Tìm kiếm vector |

Nguồn: [C1]; `ngrambf_v1` và `tokenbf_v1` được trang này ghi là đã lỗi thời.

Kết quả lab:

- `bloom_filter(0.01) GRANULARITY 4` trên `user_id`: `user_id = 123456` đọc **20/491** granule thay vì 491. Chi phí: index chiếm 4,9 MB cho 4 triệu hàng.
- `set(8)` trên `status`: `status = 301` (giá trị không tồn tại) đọc **0 granule**; `status = 500` (20% số hàng, rải đều) vẫn đọc 175/491.

Skipping index là **cược xác suất vào độ tụ của dữ liệu**. Giá trị hiếm và tụ thì thắng lớn; giá trị phổ biến rải đều thì trả chi phí lưu và chi phí kiểm tra mà không bỏ được gì.

### 4.3 Projection

Projection là một **part con ẩn nằm trong part cha**, chứa cùng dữ liệu (hoặc dữ liệu đã gom nhóm) sắp theo khoá khác. `ORDER BY` của projection trở thành primary key của nó; projection có `GROUP BY` được lưu như một AggregatingMergeTree. [C1]

Trình tối ưu chỉ dùng projection khi nó cho **cùng kết quả** với bảng gốc, và trong các ứng viên hợp lệ chọn cái đọc ít granule nhất. [C1] Lab: sau `ADD PROJECTION p_user (SELECT * ORDER BY user_id)` và `MATERIALIZE PROJECTION`, truy vấn `WHERE user_id = 123456` chuyển sang `ReadFromMergeTree (p_user)`, binary search, **1/489 granule**.

Cái giá, đo được: part cha tăng lên 85,7 MB trong đó projection chiếm 44,6 MB. Mỗi insert và mỗi merge phải dựng lại projection. Và projection **không được dùng với `SELECT ... FINAL`**. [C1]

Bản hiện hành còn có *projection index* (`PROJECTION name INDEX expr TYPE basic`): thay vì nhân bản các cột, nó chỉ lưu một cột hoán vị số hàng. [C1] Tôi chưa chạy thử dạng này.

---

## 5. Merge

![[Database-Mastery/assets/dbm-olap-02-vong-doi-part-va-merge.svg]]

### 5.1 Một lần merge làm gì

Luồng nền chọn vài part trong **cùng một partition**, rồi: nạp và giải nén các file cột, trộn các dòng đã sắp thành dòng lớn hơn (về bản chất là k-way merge của các dãy đã sắp), sinh primary index mới, nén và ghi thành part mới. Skipping index, thống kê, checksum và min-max đều được dựng lại. [C3] Part nguồn chuyển sang **inactive** và bị xoá sau `old_parts_lifetime`. [C3]

Ba đặc điểm cấu trúc:

- **Không phân tầng.** Khác LSM-tree của RocksDB hay Cassandra (các level có kích thước tăng theo cấp số), MergeTree coi mọi part ngang hàng; không có ràng buộc "level i không chồng khoá". [C4] Hệ quả: một truy vấn theo khoá phải xét **mọi part** của partition, vì khoá có thể nằm ở bất kỳ part nào.
- **Có trần kích thước.** Merge tự động dừng khi tổng kích thước nguồn vượt `max_bytes_to_merge_at_max_space_in_pool` (161 061 273 600 byte, tức 150 GiB trên bản lab; tài liệu ghi khoảng 150 GB). `OPTIMIZE ... FINAL` bỏ qua trần này. [S][C3]
- **Vertical merge.** Thay vì trộn mọi cột cùng lúc, engine trộn các cột khoá trước để xác định thứ tự hàng, rồi xử lý các cột còn lại từng nhóm; ít bộ nhớ hơn nhưng chậm hơn. [C3] Trên bản lab, nó kích hoạt từ 11 cột và 131 072 hàng (◇ cách mô tả thuật toán là kiến thức nền; hai ngưỡng là giá trị đọc từ `system.merge_tree_settings`).

### 5.2 Merge là nơi mọi "phép màu" xảy ra

Tài liệu tóm lại bằng một ý: mọi xử lý dữ liệu được dồn về merge nền. [C3] Khử trùng lặp của ReplacingMergeTree, cộng dồn của SummingMergeTree, TTL xoá hàng hết hạn, nén lại bằng codec khác: tất cả chỉ diễn ra **khi các part liên quan được gộp với nhau**, vào một thời điểm bạn không điều khiển. TTL chẳng hạn được đánh giá trong merge chứ không phải lúc insert, nên hàng hết hạn vẫn có thể xuất hiện trong `SELECT` cho tới khi merge chạy. [C1] OLAP-03 dành riêng cho hệ quả của điều này.

### 5.3 `old_parts_lifetime` và độ bền

Part nguồn không bị xoá ngay vì part mới chưa được `fsync`: trong một khoảng thời gian nó có thể chỉ tồn tại trong page cache. Nếu máy sập và part mới hỏng, ClickHouse đưa các part nguồn trở lại danh sách active rồi merge lại. Con số 480 giây được chọn theo thực nghiệm làm khoảng thời gian đủ để part mới chắc chắn xuống đĩa. [S] Tài liệu ghi mặc định 8 phút [C3]; bản nhúng tôi chạy lại báo mặc định 0, một khác biệt của chdb mà tôi không giải thích được.

Điểm đối chiếu với PostgreSQL: Postgres `fsync` WAL lúc commit; MergeTree mặc định **không `fsync` part mới**, dựa vào việc part nguồn còn đó và (với bảng replicated) vào bản sao ở node khác.

---

## 6. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 bằng **chdb 4.6.0** (engine `v26.12.1.1-stable`), 2 vCPU. Bản nhúng: `background_pool_size` chỉ là 2 và một số mặc định khác bản server. Số granule và tên part là quan sát trực tiếp.

### Lab 1 — Part, granule, index

```sql
CREATE TABLE lab.ev (tenant UInt32, ts DateTime, user_id UInt64, url String, status UInt16, bytes UInt32)
ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (tenant, ts);
SYSTEM STOP MERGES lab.ev;

INSERT INTO lab.ev
SELECT number % 100, toDateTime('2026-01-01 00:00:00') + intDiv(number, 2),
       cityHash64(number) % 1000000, concat('/p/', toString(cityHash64(number, 1) % 5000)),
       [200,200,200,404,500][number % 5 + 1], rand() % 100000
FROM numbers(4000000);
INSERT INTO lab.ev SELECT 7, toDateTime('2026-02-10 00:00:00') + number, number, '/x', 200, 1 FROM numbers(1000);

SELECT name, part_type, rows, marks, level FROM system.parts WHERE table = 'ev' AND active ORDER BY name;
```

Quan sát: một `INSERT ... SELECT` 4 triệu hàng tạo **bốn** part (`202601_1_1_0` … `202601_4_4_0`, ba part 1 111 953 hàng và một part 664 141 hàng), vì dữ liệu được đẩy xuống theo từng khối khoảng 1 triệu hàng (`min_insert_block_size_rows` = 1 048 449 trên bản lab). Part tháng 2 là `Compact`, 2 mark.

```sql
SELECT mark_number, rows_in_granule, tenant, ts
FROM mergeTreeIndex('lab', 'ev') WHERE part_name = '202601_1_1_0' LIMIT 4;
SELECT mark_number, `ts.mark` FROM mergeTreeIndex('lab', 'ev', with_marks = true) LIMIT 4;
```

### Lab 2 — Ba điều kiện, ba số phận

```sql
EXPLAIN indexes = 1 SELECT count() FROM lab.ev
WHERE tenant = 42 AND ts >= '2026-01-10 00:00:00' AND ts < '2026-01-11 00:00:00';   -- PrimaryKey 1/136, binary search
EXPLAIN indexes = 1 SELECT count() FROM lab.ev
WHERE ts >= '2026-01-10 00:00:00' AND ts < '2026-01-10 01:00:00';                   -- 135/136, generic exclusion search
EXPLAIN indexes = 1 SELECT count() FROM lab.ev WHERE user_id = 123456;              -- 491/491
```

### Lab 3 — Skipping index và projection

```sql
ALTER TABLE lab.ev ADD INDEX ix_user user_id TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE lab.ev ADD INDEX ix_status status TYPE set(8) GRANULARITY 1;
ALTER TABLE lab.ev MATERIALIZE INDEX ix_user;
ALTER TABLE lab.ev MATERIALIZE INDEX ix_status;
-- user_id = 123456: Skip ix_user 20/491 · status = 500: 175/491 · status = 301: 0/491

SYSTEM START MERGES lab.ev;
OPTIMIZE TABLE lab.ev PARTITION 202601 FINAL;           -- bốn part mức 0 → 202601_1_4_1

ALTER TABLE lab.ev ADD PROJECTION p_user (SELECT * ORDER BY user_id);
ALTER TABLE lab.ev MATERIALIZE PROJECTION p_user;
EXPLAIN indexes = 1 SELECT count(), sum(bytes) FROM lab.ev WHERE user_id = 123456;
-- ReadFromMergeTree (p_user), PrimaryKey 1/489, binary search
```

Lưu ý: `ADD INDEX` chỉ áp dụng cho part **mới**; part cũ cần `MATERIALIZE INDEX` (một mutation viết lại, xem OLAP-03).

### Lab 4 — Tái hiện `Too many parts`

```sql
CREATE TABLE lab.tiny (k UInt32, d Date, v UInt32) ENGINE = MergeTree PARTITION BY d ORDER BY k
SETTINGS parts_to_delay_insert = 5, parts_to_throw_insert = 10;
SYSTEM STOP MERGES lab.tiny;
-- lặp: INSERT INTO lab.tiny VALUES (i, '2026-01-01', i);
```

Quan sát: 10 insert đầu thành công, mỗi cái một part (trung bình 589 byte). Insert thứ 11 lỗi:
`Too many parts (10 with average size of 589.00 B) ... Merges are processing significantly slower than inserts. (TOO_MANY_PARTS)`. Bộ đếm `system.events`: `DelayedInserts` = 5, `DelayedInsertsMilliseconds` = 3000, `RejectedInserts` = 2. Sau `SYSTEM START MERGES` và `OPTIMIZE`, còn 1 part và insert chạy lại bình thường.

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — `Too many parts`: insert thắng merge

**Hiện tượng.** Hệ thống chạy ổn nhiều tuần, rồi insert chậm dần và bắt đầu lỗi `TOO_MANY_PARTS`. Truy vấn đọc cũng chậm theo.

**Nguyên nhân ở mức cơ chế.** Mỗi insert sinh ít nhất một part mỗi partition nó chạm tới. Merge giảm số part nhưng có thông lượng hữu hạn: số luồng nền (`background_pool_size`), tốc độ đĩa, và việc mỗi byte bị viết lại nhiều lần khi leo qua các mức (write amplification). Nếu tốc độ sinh part vượt tốc độ gộp, số part active tăng không giới hạn. Mỗi part thêm vào là một index phải xét và một bộ file phải mở cho mọi truy vấn, vì không có phân tầng để loại trừ part theo khoá.

**Hệ thống xử lý thế nào.** Áp lực ngược hai bậc, tính trên số part active **trong một partition**: vượt `parts_to_delay_insert` (1000) thì insert bị chèn thêm thời gian ngủ để merge đuổi kịp; vượt `parts_to_throw_insert` (3000) thì insert bị từ chối. Còn một trần tổng `max_parts_in_total` (100 000) cho cả bảng. [S] Mô tả tích hợp ghi rõ trước bản 23.6 ngưỡng từ chối là 300, và cảnh báo rằng đặt cao hơn làm `SELECT` chậm đi và làm bạn phát hiện sự cố merge muộn hơn. [S]

**Giới hạn còn lại.** Ngưỡng là cầu chì, không phải bộ điều tốc. Nó không biết vì sao merge chậm (đĩa đầy, mutation chiếm pool, part đã chạm trần 150 GiB nên không gộp tiếp được).

**Phát hiện.** Đếm part active theo partition trong `system.parts`; theo dõi `DelayedInserts`, `RejectedInserts` trong `system.events`; xem merge đang chạy trong `system.merges` [C5]. Từ 24.10 có bảng điều khiển merge qua HTTP handler `/merges`. [C3]

**Xử lý thực tế.** Chữa ở phía ghi: gom lô lớn (tài liệu gợi ý cỡ hàng chục nghìn hàng mỗi lần) hoặc dùng async insert [C2]; partition thô hơn; không để một insert rải ra nhiều partition. Nâng `parts_to_throw_insert` chỉ nên là biện pháp tạm khi đã hiểu nguyên nhân.

### Vấn đề 2 — Partition quá mịn: sập vì chính công cụ quản lý

**Hiện tượng.** Bảng `PARTITION BY (toDate(ts), tenant_id)` có hàng chục nghìn partition; khởi động server chậm, insert chậm, truy vấn không lọc theo partition rất chậm.

**Nguyên nhân.** Merge không vượt ranh giới partition [C3], nên số part tối thiểu bằng số partition. Mỗi partition nhỏ giữ vài part nhỏ mãi mãi. Một insert chạm *p* partition trả chi phí tạo *p* part. Truy vấn không cắt được partition phải mở mọi part.

**Rào chắn có sẵn.** `max_partitions_per_insert_block` = 100; thông báo lỗi trong lab viết thẳng rằng số partition lớn là một hiểu lầm phổ biến dẫn tới server khởi động chậm, insert chậm và select chậm. Rào chắn này chỉ chặn *một block*; nó không chặn bạn tích luỹ partition qua nhiều insert.

**Xử lý thực tế.** Partition theo đơn vị bạn thật sự **xoá hoặc di chuyển** (thường là tháng). Nhu cầu lọc theo tenant hay ngày thuộc về `ORDER BY`. Kiểm tra: `SELECT uniqExact(partition), count() FROM system.parts WHERE active`.

### Vấn đề 3 — Thứ tự cột trong `ORDER BY` và cái bẫy "thời gian đứng đầu"

**Hiện tượng.** Bảng `ORDER BY (ts, tenant)` cho truy vấn theo khoảng thời gian rất nhanh, nhưng truy vấn "một tenant, cả tháng" quét toàn bộ tháng. Đảo lại `ORDER BY (tenant, ts)` thì truy vấn theo giờ trên mọi tenant lại quét gần hết (lab: 135/136).

**Nguyên nhân.** Chỉ có **một** thứ tự vật lý. Cột đứng đầu có lực lượng cao (timestamp tới từng giây) làm mỗi granule chứa một dải thời gian hẹp nhưng mọi tenant trộn lẫn; index không còn loại trừ được theo tenant, và generic exclusion search vô dụng vì hầu như không có hai mark liên tiếp cùng giá trị cột đầu.

**Cách hệ thống hỗ trợ.** Khoá có thể là biểu thức: `ORDER BY (toStartOfHour(ts), tenant, ts)` hạ lực lượng cột đầu để cột thứ hai có ý nghĩa. Điều kiện trên `ts` vẫn dùng được cột đầu vì hàm đơn điệu. [C1] Ngoài ra còn projection cho thứ tự thứ hai.

**Giới hạn.** Mọi phương án đều đánh đổi: khoá biểu thức làm nén timestamp kém đi một chút; projection nhân đôi dung lượng và chi phí merge.

**Phát hiện.** `EXPLAIN indexes = 1` cho từng truy vấn chính, đọc dòng `Granules: x/y` và `Search Algorithm`. Bật `force_primary_key = 1` trong môi trường thử để truy vấn không dùng được index thì lỗi thay vì âm thầm quét.

### Vấn đề 4 — Skipping index không giúp, hoặc làm chậm thêm

**Hiện tượng.** Thêm bloom filter index lên một cột, truy vấn không nhanh hơn; đôi khi chậm hơn.

**Nguyên nhân.** Ba cách thất bại, đều thấy trong lab hoặc suy ra trực tiếp từ cơ chế: (a) giá trị cần tìm có mặt ở hầu hết khối (`status = 500`: vẫn 175/491) nên không khối nào bị loại; (b) `GRANULARITY` lớn làm mỗi tóm tắt phủ nhiều granule, một hàng khớp giữ lại cả nhóm; (c) chi phí đọc và kiểm tra index (4,9 MB bloom filter cho 4 triệu hàng) lớn hơn phần I/O tiết kiệm được. Thêm một cái bẫy vận hành: `ADD INDEX` không tự dựng index cho part cũ.

**Giới hạn cấu trúc.** Skipping index là cấu trúc **theo khối**, không phải theo hàng. Nó không bao giờ thay được một index điểm kiểu B-tree; nó chỉ khai thác sự không đồng đều sẵn có của dữ liệu.

**Phát hiện.** Dòng `Skip` trong `EXPLAIN indexes = 1`; kích thước trong `system.data_skipping_indices`. Nếu tỉ lệ granule còn lại trên 30–50% thì index đang không trả được chi phí của nó (ngưỡng này là kinh nghiệm, ◇).

**Xử lý thực tế.** Ưu tiên theo thứ tự: sửa `ORDER BY` → projection → skipping index. Dùng `minmax` cho cột tương quan với khoá sắp xếp, `set` cho cột ít giá trị trong mỗi khối, bloom filter cho so sánh bằng trên cột lực lượng cao mà giá trị tìm kiếm hiếm.

### Vấn đề 5 — Index thưa và tra cứu điểm: 8192 hàng cho một hàng

**Hiện tượng.** `SELECT * FROM t WHERE id = ?` trên bảng `ORDER BY id` luôn đọc ít nhất một granule; ở độ đồng thời cao, CPU dành hết cho giải nén.

**Nguyên nhân.** Index dừng ở granule; từ đó là giải nén và quét. Với khoá ở ranh giới, engine có thể phải đọc hai granule. Mỗi cột trong `SELECT *` là một lần tra mark và một block nén riêng. Và vì các part không phân tầng theo khoá, tra cứu phải lặp lại trên **mọi part** của partition.

**Cách giảm.** Giảm `index_granularity` cho bảng phục vụ tra cứu (granule nhỏ hơn, đổi lại index và mark to hơn); chỉ lấy cột cần; giữ ít part bằng partition thô và insert theo lô. Bản lab có các setting `use_primary_key_cache` và `prewarm_primary_key_cache` (đều 0) liên quan tới cache primary index; tôi chưa thử chúng.

**Giới hạn.** Không cấu hình nào biến MergeTree thành kho key-value. Nếu tra cứu điểm là tải chính, đó là dấu hiệu sai engine.

### Vấn đề 6 — Part mới chưa `fsync`: độ bền của insert

**Hiện tượng.** Máy mất điện ngay sau một insert thành công; khi lên lại, part đó hỏng và bị chuyển vào `detached`.

**Nguyên nhân.** Như mục 5.3: part mới mặc định không được `fsync`, một thời gian chỉ nằm trong page cache. [S] Với part sinh từ merge thì có part nguồn làm lưới đỡ (`old_parts_lifetime`). Với part sinh trực tiếp từ insert thì không có nguồn nào để phục hồi tại chỗ.

**Cách hệ thống bù.** Bảng replicated lấy lại part từ replica khác (OLAP-04). Có các setting bật `fsync` cho part: `fsync_after_insert`, `fsync_part_directory` (mặc định `false`), `min_rows_to_fsync_after_merge`, `min_compressed_bytes_to_fsync_after_merge` (mặc định 0) [M2]. Cả hai đều có giá: replication cần hạ tầng, `fsync` làm insert chậm đi rõ.

**Xử lý thực tế.** Coi ClickHouse một node là kho **dựng lại được**: nguồn dữ liệu (Kafka, OLTP) phải cho phép nạp lại khoảng thời gian gần nhất. Cần độ bền thật thì dùng replication với quorum, không trông vào một đĩa.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Primary key của ClickHouse bảo đảm duy nhất?"
> Không. Chèn nhiều hàng trùng primary key là hợp lệ; nó chỉ là khoá định vị trong index thưa. [C1]

> [!question]- "Index của MergeTree là B-tree?"
> Không. Đó là một mảng đã sắp chứa khoá của hàng đầu mỗi granule, tìm bằng tìm nhị phân, nằm trong RAM. Không có cấu trúc cây, không có mục cho từng hàng.

> [!question]- "Partition càng nhiều truy vấn càng nhanh?"
> Ngược lại. Partition là đơn vị quản lý; quá nhiều partition nghĩa là quá nhiều part không bao giờ gộp được với nhau. Tốc độ truy vấn đến từ `ORDER BY`. [C1]

> [!question]- "Cột nào trong `ORDER BY` cũng được index như nhau?"
> Chỉ tiền tố mới cho tìm nhị phân. Cột phía sau chỉ giúp khi cột phía trước có lực lượng thấp (lab: 1/136 so với 135/136).

> [!question]- "Skipping index giống secondary index của PostgreSQL?"
> Secondary index trỏ tới từng hàng. Skipping index chỉ nói "khối này chắc chắn không có"; nó vô dụng khi giá trị tìm kiếm rải ở mọi khối.

> [!question]- "`OPTIMIZE TABLE ... FINAL` nên chạy định kỳ cho gọn?"
> Nó viết lại toàn bộ partition, bỏ qua trần kích thước merge, và tạo part khổng lồ. Trên bảng lớn đó là hàng giờ I/O. Chỉ dùng có chủ đích, tốt nhất theo từng partition.

> [!question]- "Insert thành công nghĩa là dữ liệu đã `fsync`?"
> Mặc định không. Part mới có thể còn trong page cache; độ bền thật đến từ replication. [S]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng 2 tỷ hàng, `index_granularity = 8192`. Primary index có khoảng bao nhiêu mục, và so với B-tree thì sao?
> Khoảng 2 000 000 000 / 8192 ≈ 244 000 mục (cộng một mark cuối mỗi part). B-tree có một mục mỗi hàng, tức gấp 8192 lần.

> [!question]- Câu 2. `ORDER BY (country, user_id)`, 200 quốc gia, 50 triệu người dùng. Truy vấn `WHERE user_id = X` có dùng được index không?
> Có, khá tốt: `country` lực lượng thấp nên phần lớn granule liên tiếp cùng một quốc gia, generic exclusion search loại được các granule có khoảng `user_id` không chứa X. Kết quả là khoảng một vài granule cho mỗi quốc gia.

> [!question]- Câu 3. Vì sao một `INSERT` 1000 hàng vào bảng `PARTITION BY toDate(ts)` có thể tạo 30 part?
> Vì 1000 hàng đó trải trên 30 ngày khác nhau; mỗi partition nhận một part riêng. Nếu trải trên hơn 100 ngày, insert bị từ chối bởi `max_partitions_per_insert_block`.

> [!question]- Câu 4. Mark `(8029, 32768)` của cột `ts DateTime` nghĩa là gì?
> Granule bắt đầu trong block nén nằm ở byte 8029 của `ts.bin`; sau khi giải nén block đó, bỏ qua 32 768 byte đầu (8192 giá trị 4 byte) thì tới giá trị đầu tiên của granule.

> [!question]- Câu 5. Thêm `INDEX ix (status) TYPE set(8)` mà truy vấn `status = 200` không nhanh hơn. Vì sao?
> `200` có mặt trong mọi khối, nên không khối nào bị loại. Index chỉ giúp với giá trị vắng mặt ở phần lớn khối.

> [!question]- Câu 6. Số part active của một partition đứng yên ở 40 dù không có insert mới. Lý do khả dĩ?
> Các part đã chạm trần kích thước merge (khoảng 150 GiB tổng nguồn) nên không được chọn gộp tiếp; hoặc merge đang bị chặn (đĩa thiếu chỗ, `SYSTEM STOP MERGES`, pool bận mutation).

---

## 10. Checklist thực hành

- [ ] `ORDER BY` được chọn theo các bộ lọc chính, cột lực lượng thấp đứng trước; đã xác nhận bằng `EXPLAIN indexes = 1`.
- [ ] `PARTITION BY` theo đơn vị xoá/di chuyển dữ liệu (thường là tháng); tổng số partition ở mức hàng trăm, không phải hàng chục nghìn.
- [ ] Insert theo lô lớn hoặc async insert; không có client nào insert từng hàng.
- [ ] Theo dõi số part active mỗi partition và các bộ đếm `DelayedInserts`, `RejectedInserts`.
- [ ] Mỗi skipping index đều có bằng chứng `Granules: x/y` cho thấy nó loại được phần lớn granule.
- [ ] Projection chỉ dùng cho truy vấn quan trọng; đã tính dung lượng và chi phí merge tăng thêm; không trông vào nó khi truy vấn có `FINAL`.
- [ ] Không có `OPTIMIZE ... FINAL` chạy định kỳ trên bảng lớn.
- [ ] Biết dữ liệu được nạp lại từ đâu nếu mất part mới nhất.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Bài trước trong track: [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| `ORDER BY` và `PRIMARY KEY` (tiền tố); partition để quản lý dữ liệu, không partition quá mịn; granule thích nghi, mặc định 8192; index thưa, một mark mỗi granule; điều kiện dùng được index; tới `index_granularity * 2` hàng thừa; Wide và Compact; các loại skipping index, `GRANULARITY`, bloom filter mặc định 0,025; projection lưu thế nào, chọn thế nào, không dùng với `FINAL`; đọc trên tập part lúc bắt đầu truy vấn; không ép duy nhất; TTL chạy trong merge | C1 |
| Các bước khi insert tạo part; part tự chứa metadata; mức part; gợi ý gom lô và async insert | C2 |
| Các bước merge; merge trong từng partition; trần khoảng 150 GB; part nguồn inactive và `old_parts_lifetime` 8 phút; vertical merge; "mọi xử lý dồn về merge"; bảng điều khiển `/merges` từ 24.10 | C3 |
| Part nhỏ dưới 10 MB gộp cột vào một file; ánh xạ granule → hai offset; 1000 mục index cho 8,1 triệu hàng; các part ngang hàng, không phân tầng | C4 |
| Ngữ nghĩa `parts_to_delay_insert`, `parts_to_throw_insert` (tính theo một partition, trước 23.6 là 300), `max_parts_in_total`, `old_parts_lifetime` (không `fsync` part mới, 480 giây), `max_bytes_to_merge_at_max_space_in_pool` (và `OPTIMIZE FINAL` bỏ qua), `primary_key_ratio_of_unique_prefix_values_to_skip_suffix_columns`, `max_partitions_per_insert_block` | S |
| Mọi tên part, số granule, nội dung index và mark, kích thước index, thông báo lỗi, bộ đếm sự kiện | Tôi chạy trực tiếp trên chdb 4.6.0 / engine 26.12.1.1 ngày 2026-12-23 |
| Định dạng tên part | M1 |
| Tên và mặc định các setting `fsync` (mã nguồn nhánh `master`) | M2 |
| Bảng `system.merges` | C5 |
| ◇ Mô tả thuật toán vertical merge; ngưỡng kinh nghiệm 30–50% cho skipping index; giải thích vì sao generic exclusion phụ thuộc lực lượng cột đầu | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — ClickHouse docs, *MergeTree table engine*: https://clickhouse.com/docs/engines/table-engines/mergetree-family/mergetree
- **C2** — ClickHouse docs, *Table parts*: https://clickhouse.com/docs/parts
- **C3** — ClickHouse docs, *Part merges*: https://clickhouse.com/docs/merges
- **C4** — ClickHouse docs, *Architecture overview* (bản web của bài báo VLDB 2024): https://clickhouse.com/docs/academic_overview
- **C5** — ClickHouse docs, *system.merges*: https://clickhouse.com/docs/operations/system-tables/merges
- **M1** — Mã nguồn `MergeTreePartInfo.cpp`: https://github.com/ClickHouse/ClickHouse/blob/master/src/Storages/MergeTree/MergeTreePartInfo.cpp
- **M2** — Mã nguồn `MergeTreeSettings.cpp`: https://github.com/ClickHouse/ClickHouse/blob/master/src/Storages/MergeTree/MergeTreeSettings.cpp
- **S** — Mô tả tích hợp của setting trong `system.settings` và `system.merge_tree_settings`, đọc từ engine 26.12.1.1 của lab.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Lab chạy trên engine `v26.12.1.1-stable` nhúng trong chdb 4.6.0; bản phát hành gần nhất tôi đối chiếu được ghi chú là 26.11 (2026-11-24). Điểm khác theo phiên bản gặp trong bài: `parts_to_throw_insert` là 300 trước 23.6 và 3000 hiện nay; `ngrambf_v1`/`tokenbf_v1` nay được ghi là lỗi thời, thay bằng index `text`; projection index là tính năng mới mà tôi chưa chạy.

> Lưu ý trung thực: (1) Lab chạy trên bản nhúng chdb với 2 luồng nền; hành vi merge tự động (khi nào chọn part nào) **không** được quan sát, tôi chỉ ép merge bằng `OPTIMIZE`. (2) `old_parts_lifetime` trên bản nhúng báo mặc định 0, khác con số 8 phút/480 giây của tài liệu; tôi lấy tài liệu làm chuẩn cho bản server và ghi nhận khác biệt. (3) Thuật toán chọn part để merge (merge selector) không được mô tả vì tôi không có nguồn đã mở cho nó. (4) Tên "generic exclusion search" lấy từ đầu ra `EXPLAIN`, không từ trang tài liệu đã đọc. (5) Các mục ◇ là kiến thức nền chưa kiểm chứng trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|OLAP-03 Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]] · [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|OLAP-03 Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
