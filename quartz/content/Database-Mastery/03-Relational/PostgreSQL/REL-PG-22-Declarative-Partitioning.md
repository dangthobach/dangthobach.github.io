---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, partitioning, partition-pruning, partitionwise-join, attach-partition, detach-partition, default-partition, learning]
aliases: [PostgreSQL partitioning, declarative partitioning, partition pruning, ATTACH PARTITION, DETACH CONCURRENTLY, default partition, partitionwise join]
---

# REL-PG-22 — PostgreSQL: declarative partitioning

> **Bài này dành cho ai?** Bạn có một bảng đang lớn dần (sự kiện, log, đơn hàng theo thời gian) và đang cân nhắc partition, hoặc đã partition rồi và gặp những chuyện khó hiểu: truy vấn chậm đi, `out of shared memory`, migration thêm partition làm treo ứng dụng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational, track PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]] (lock table và catalog cache, hai thứ partition tiêu tốn nhiều nhất). Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao không thể có `UNIQUE (email)` trên bảng partition theo `created_at`?
> 2. Pruning xảy ra ở ba thời điểm. Thời điểm nào tiết kiệm được khoá, thời điểm nào không?
> 3. Viết `WHERE date_trunc('month', ts) = …` thì bao nhiêu partition bị quét?
> 4. Thêm partition bằng `CREATE TABLE … PARTITION OF` và bằng `ATTACH PARTITION` khác nhau ở khoá nào?
> 5. Default partition tiện ở đâu và làm hỏng những thao tác nào?
> 6. Hai nghìn partition tốn gì ở mỗi kết nối, kể cả khi truy vấn chỉ đọc một partition?

> [!summary] TL;DR (8 dòng)
> 1. Bảng partition là một **bảng ảo không có dữ liệu**; mỗi partition là một bảng thật với heap, index, thống kê và vacuum riêng. [D1]
> 2. Ba phương pháp: **range** (cận dưới bao gồm, cận trên loại trừ), **list**, **hash** (modulus/remainder). [D1]
> 3. Lợi ích chính không phải tốc độ tra theo khoá. Đó là **bỏ dữ liệu cũ bằng `DROP`/`DETACH`** thay cho `DELETE`, giữ index nhỏ vừa RAM, và vacuum theo từng phần. [D1]
> 4. **Không có index toàn cục.** Mọi unique constraint phải chứa đủ cột khoá partition. [D1]
> 5. **Pruning** dựa trên biên partition, không dựa trên index; nó chạy lúc plan, lúc khởi tạo executor, và trong khi thực thi. [D1]
> 6. Thêm partition bằng `ATTACH` chỉ cần `SHARE UPDATE EXCLUSIVE` trên bảng cha; `CREATE … PARTITION OF` cần `ACCESS EXCLUSIVE`. [D1][D2]
> 7. Số partition có giá: thời gian plan, số khoá, và bộ nhớ cache **ở từng kết nối**. Tài liệu coi "tới vài nghìn" là ổn nếu pruning loại gần hết. [D1]
> 8. Partition-wise join/aggregate **tắt theo mặc định** vì số node dùng `work_mem` tăng tuyến tính theo số partition. [D3]

---

## 0. Ẩn dụ: tủ hồ sơ chia ngăn theo tháng

| Ở phòng lưu trữ | Trong PostgreSQL |
|---|---|
| Nhãn "Hồ sơ 2026" trên cả dãy tủ, bản thân nhãn không chứa gì | Bảng partition (cha) |
| Mỗi ngăn một tháng, có mục lục riêng | Partition với index riêng |
| Người tìm hồ sơ biết tháng thì chỉ mở một ngăn | Partition pruning |
| Hỏi "hồ sơ của ông A" mà không nói tháng: mở mọi ngăn | Truy vấn thiếu điều kiện trên khoá partition |
| Không có mục lục chung cho cả dãy | Không có index toàn cục |
| Huỷ hồ sơ cũ: khiêng cả ngăn đi | `DROP TABLE` / `DETACH PARTITION` |
| Ngăn "linh tinh" cho hồ sơ không rõ tháng | Default partition |

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành: **PostgreSQL 19** (2026-11-19). [D6]
> - **18**: lập plan nhanh hơn cho truy vấn chạm nhiều partition; partition-wise join áp dụng trong nhiều trường hợp hơn và tốn ít bộ nhớ hơn; `VACUUM`/`ANALYZE` trên bảng cha mặc định xử lý cả partition con (dùng `ONLY` để giữ hành vi cũ); cho phép khoá ngoại `NOT VALID` trên bảng partition; **cấm** bảng partition `UNLOGGED`. [D4]
> - **19**: `COPY TO` đọc trực tiếp bảng partition; mặc định `max_locks_per_transaction` tăng từ 64 lên 128. [D5][D7]
> - Tôi không thấy `MERGE PARTITIONS` / `SPLIT PARTITION` trong trang `ALTER TABLE` và trang partitioning của bản 19 mà tôi đã mở, nên bài không bàn tới.
> - Lab chạy trên 16.16; các cải tiến planner của 18 có thể làm số đo ở lab 4 tốt hơn trên bản mới.

---

## 2. Mô hình

### 2.1 Bảng cha và partition

```sql
CREATE TABLE events (
  id        bigint GENERATED ALWAYS AS IDENTITY,
  device_id int         NOT NULL,
  ts        timestamptz NOT NULL,
  val       numeric,
  PRIMARY KEY (id, ts)                 -- phải chứa ts, xem vấn đề 1
) PARTITION BY RANGE (ts);

CREATE TABLE events_202603 PARTITION OF events
  FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
```

Bảng `events` có `relkind = 'p'` và kích thước 0 byte (lab 1). Khi chèn, PostgreSQL **định tuyến** hàng vào partition có biên chứa giá trị khoá; không partition nào nhận thì lỗi, trừ khi có default partition. [D1]

| Phương pháp | Biên | Dùng khi |
|---|---|---|
| `RANGE` | `FROM a TO b`: `a` thuộc partition, `b` không. Giá trị 10 với hai khoảng 1–10 và 10–20 rơi vào khoảng thứ hai [D1] | Thời gian, ID tăng dần; cần bỏ dữ liệu cũ |
| `LIST` | Liệt kê giá trị | Vùng, loại, tenant với số lượng nhỏ và ổn định |
| `HASH` | `MODULUS n, REMAINDER r` | Chia đều khi không có khoá tự nhiên; số tenant lớn hoặc tăng dần [D1] |

Một partition có thể tự nó là bảng partition (sub-partition). Partition có thể có index, constraint, tablespace riêng, nhưng **cột phải giống hệt cha**. [D1]

Không thể biến một bảng thường thành bảng partition tại chỗ; chỉ có thể tạo bảng partition mới rồi `ATTACH` bảng cũ vào làm một partition. [D1]

### 2.2 Index trên bảng partition

`CREATE INDEX ON events (device_id, ts)` tạo một index trên **từng** partition, kể cả partition tạo sau này; index ở cấp cha chỉ là một mục "ảo" trong catalog gom chúng lại. [D1]

Hệ quả:

- Một lần tra index trên bảng cha mà không prune được là **N lần** đi xuống N cây B-tree.
- `CREATE INDEX CONCURRENTLY` không chạy được trên bảng cha (lab 1 cho lỗi `cannot create index on partitioned table "events" concurrently`). Cách làm không chặn ghi [D1]:

```sql
CREATE INDEX events_val_idx ON ONLY events (val);            -- tạo ở cha, trạng thái invalid
CREATE INDEX CONCURRENTLY events_202603_val_idx ON events_202603 (val);
ALTER INDEX events_val_idx ATTACH PARTITION events_202603_val_idx;
-- lặp cho mọi partition; khi đủ, index cha tự thành valid
```

### 2.3 UPDATE đổi khoá partition

Nếu `UPDATE` làm giá trị khoá không còn thuộc biên của partition hiện tại, hàng được **chuyển** sang partition đúng. [D1] Về vật lý đó là một lần xoá ở partition cũ và một lần chèn ở partition mới [S1], với hệ quả cho các phiên đồng thời (vấn đề 5).

---

## 3. Partition pruning

![[Database-Mastery/assets/dbm-rel-pg-22-ba-thoi-diem-pruning.svg]]

Pruning là việc loại partition không thể chứa hàng thoả điều kiện, bằng cách so điều kiện `WHERE` với **biên** của partition. Nó không cần và không dùng index. [D1]

| Thời điểm | Dùng được khi | Thấy trong `EXPLAIN` |
|---|---|---|
| **Lập plan** | Giá trị so sánh là hằng số lúc plan | Partition bị loại không có mặt trong plan |
| **Khởi tạo executor** | Giá trị biết được khi bắt đầu chạy: tham số của prepared statement dùng generic plan, hàm `STABLE` như `now()` | `Subplans Removed: N` |
| **Trong khi thực thi** | Giá trị đổi trong lúc chạy: phía trong của nested loop có tham số, kết quả subquery | `(never executed)` trên các node con |

Nguồn: [D1]. Tham số `enable_partition_pruning` (mặc định `on`) điều khiển cả ba. [D3]

Điểm tinh tế về **khoá**: với pruning lúc khởi tạo executor, tài liệu ghi rằng khoá của các partition bị loại vẫn được lấy khi bắt đầu thực thi. [D1] Lab 4 xác nhận trên bản 16: một generic plan trên bảng 2.000 partition báo `Subplans Removed: 1999` nhưng phiên vẫn giữ 4.003 khoá relation.

**Constraint exclusion** là cơ chế cũ hơn, khác pruning: nó so điều kiện với `CHECK` constraint, chỉ chạy lúc plan, và xét mọi bảng con ở mọi truy vấn. Mặc định `constraint_exclusion = partition` chỉ áp cho cây kế thừa và `UNION ALL`. [D1][D3]

---

## 4. Thêm và gỡ partition

![[Database-Mastery/assets/dbm-rel-pg-22-khoa-khi-attach-detach.svg]]

### 4.1 Hai cách thêm

- `CREATE TABLE … PARTITION OF parent` lấy `ACCESS EXCLUSIVE` trên **bảng cha**: mọi truy vấn trên bảng cha phải chờ, và nó phải chờ mọi transaction đang dùng bảng cha. [D1]
- `ALTER TABLE parent ATTACH PARTITION` chỉ lấy `SHARE UPDATE EXCLUSIVE` trên cha, mức không xung đột với đọc ghi thông thường. Nó lấy `ACCESS EXCLUSIVE` trên bảng được gắn và trên default partition nếu có. [D2]

`ATTACH` phải bảo đảm mọi hàng có sẵn trong bảng được gắn nằm trong biên, nên nó **quét toàn bộ bảng đó**, trừ khi bảng đã có một `CHECK` constraint hợp lệ chứng minh điều đó. [D2] Nó cũng tạo các index còn thiếu so với cha; index tương đương đã có sẵn thì được gắn vào thay vì tạo mới. [D2]

Quy trình thêm partition lớn mà gần như không chặn ai [D1]:

```sql
CREATE TABLE events_202701 (LIKE events INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
ALTER TABLE events_202701 ADD CONSTRAINT ck
  CHECK (ts >= '2027-01-01' AND ts < '2027-02-01');
-- nạp dữ liệu, tạo sẵn các index giống bảng cha
ALTER TABLE events ATTACH PARTITION events_202701
  FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
ALTER TABLE events_202701 DROP CONSTRAINT ck;    -- thừa sau khi gắn
```

### 4.2 Gỡ partition

- `DETACH PARTITION` thường: `ACCESS EXCLUSIVE` trên cha. [D1]
- `DETACH PARTITION … CONCURRENTLY`: chạy thành **hai transaction**. Transaction đầu lấy `SHARE UPDATE EXCLUSIVE` trên cha và partition, đánh dấu partition đang được gỡ rồi commit, sau đó **chờ mọi transaction đang dùng bảng cha kết thúc**. Transaction thứ hai lấy `SHARE UPDATE EXCLUSIVE` trên cha và `ACCESS EXCLUSIVE` trên partition để hoàn tất. Nếu bị ngắt giữa chừng, hoàn tất bằng `DETACH PARTITION … FINALIZE`. [D2]
- Hai giới hạn của `CONCURRENTLY`: không chạy trong transaction block, và **không được phép khi bảng có default partition**. [D2]

Bỏ dữ liệu cũ bằng `DROP TABLE` một partition nhanh hơn nhiều so với `DELETE` hàng loạt và không để lại việc cho VACUUM. [D1] Nhưng `DROP TABLE` trên một partition đang gắn cũng cần `ACCESS EXCLUSIVE` trên cha [D1]; trình tự ít chặn nhất là `DETACH … CONCURRENTLY` rồi mới `DROP`.

### 4.3 Default partition

Default partition nhận mọi hàng không khớp partition nào. Nó cứu `INSERT` khỏi lỗi khi job tạo partition chạy trễ. Cái giá:

- Thêm partition mới làm **biên của default đổi**, nên PostgreSQL phải quét default để chắc nó không chứa hàng thuộc partition mới, trong lúc giữ `ACCESS EXCLUSIVE` trên default. [D1][D2] Có thể tránh quét bằng một `CHECK` trên default loại trừ khoảng mới. [D1]
- Nếu default **có** hàng thuộc khoảng mới, thêm partition thất bại (lab 3).
- Chặn `DETACH CONCURRENTLY`. [D2]

---

## 5. Partition-wise join và aggregate

Mặc định, join hai bảng partition được thực hiện như join hai tập `Append`. Với `enable_partitionwise_join = on`, planner có thể join **từng cặp partition tương ứng** rồi nối kết quả. Điều kiện: điều kiện join chứa đủ mọi khoá partition, khoá cùng kiểu dữ liệu, và các partition con khớp một-một. [D3]

`enable_partitionwise_aggregate = on` cho phép gom nhóm riêng trong từng partition. Nếu `GROUP BY` không chứa khoá partition thì chỉ làm được phần *partial* ở từng partition, bước tổng hợp cuối vẫn ở trên. [D3]

Cả hai **tắt theo mặc định**. Lý do tài liệu nêu: số node chịu hạn mức `work_mem` có thể tăng tuyến tính theo số partition, làm tổng bộ nhớ khi thực thi tăng mạnh; và lập plan tốn thêm đáng kể CPU lẫn bộ nhớ. [D3]

---

## 6. So với kế thừa bảng kiểu cũ

Trước khi có cú pháp khai báo (bản 10 [S2]), partition được dựng bằng `INHERITS` + `CHECK` + trigger. Cách đó vẫn tồn tại và khác ở các điểm [D1]:

| | Khai báo | Kế thừa |
|---|---|---|
| Định tuyến hàng | Tự động, trong executor | Trigger hoặc rule tự viết; trigger chậm hơn nhiều, rule bị `COPY` bỏ qua |
| Loại partition | Pruning theo biên, cả lúc chạy | Constraint exclusion, chỉ lúc plan |
| Bảo đảm biên không chồng nhau | Có | Không ai kiểm tra các `CHECK` |
| `UPDATE` đổi khoá | Chuyển hàng | Lỗi vi phạm `CHECK` |
| Cột riêng ở bảng con, đa kế thừa, sơ đồ chia tuỳ ý | Không | Có |
| Quy mô | Tới vài nghìn partition | Khoảng một trăm bảng con |

Chỉ nên chọn kế thừa khi cần đúng một trong những thứ mà cách khai báo không cho.

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — Không có tính duy nhất toàn cục

**Hiện tượng.** `ALTER TABLE events ADD CONSTRAINT uq UNIQUE (id)` thất bại: `unique constraint on partitioned table must include all partitioning columns` (lab 1). Khoá chính buộc phải là `(id, ts)`.

**Nguyên nhân.** Tính duy nhất được thực thi bởi B-tree, và mỗi partition có B-tree riêng. Một index chỉ biết các hàng trong partition của nó. PostgreSQL chỉ chấp nhận unique constraint mà **cấu trúc partition tự bảo đảm** hai hàng trùng khoá phải rơi vào cùng một partition; điều đó đúng khi và chỉ khi khoá unique chứa mọi cột khoá partition. [D1]

**Hệ quả thật.**
- `PRIMARY KEY (id, ts)` **không** ngăn hai hàng cùng `id` khác `ts`. Tính duy nhất của `id` giờ dựa vào sequence, không dựa vào constraint.
- Không thể đặt `UNIQUE (email)` trên bảng người dùng partition theo ngày tạo.
- Khoá ngoại trỏ tới bảng này phải mang cả khoá partition.
- `INSERT … ON CONFLICT (id)` không có index để dựa vào.
- Exclusion constraint chịu ràng buộc tương tự: phải chứa khoá partition và so nó bằng phép bằng. [D1]

**Cách xử lý.** Chọn khoá partition nằm sẵn trong khoá tự nhiên (hash theo `tenant_id` khi mọi khoá đều bắt đầu bằng `tenant_id`). Nếu cần duy nhất toàn cục trên cột khác: một bảng không partition làm "sổ đăng ký" chỉ chứa cột đó, ghi trong cùng transaction. Hoặc chấp nhận không partition bảng đó.

### Vấn đề 2 — Pruning thất bại trong im lặng

**Hiện tượng.** Sau khi partition, một truy vấn chậm hơn trước. `EXPLAIN` cho thấy nó quét mọi partition.

**Nguyên nhân.** Planner chỉ prune khi so được **trực tiếp** cột khoá với một giá trị, qua toán tử mà phương pháp partition hiểu. Các kiểu viết phá pruning:

| Viết | Vì sao hỏng | Viết lại |
|---|---|---|
| `date_trunc('month', ts) = '2026-03-01'` | Khoá bị bọc trong hàm | `ts >= '2026-03-01' AND ts < '2026-04-01'` |
| `ts::date = '2026-03-10'` | Ép kiểu trên cột khoá | Khoảng nửa mở trên `ts` |
| Không có điều kiện trên khoá partition | Không có gì để so | Thêm điều kiện, hoặc chấp nhận quét hết |
| Hash partition với điều kiện khoảng | Hash chỉ prune khi mọi cột khoá có điều kiện bằng (hoặc `IS NULL`) [S3] | Dùng range nếu truy vấn theo khoảng |

Lab 2: `WHERE ts >= '2026-03-10' AND ts < '2026-03-12'` cho plan chỉ có `events_202603`; `WHERE date_trunc('month', ts) = …` cho plan quét cả 13 partition.

Không có cảnh báo nào. Truy vấn vẫn đúng, chỉ chậm.

**Trường hợp nửa vời: generic plan.** Driver và pool dùng prepared statement; với `plan_cache_mode = auto`, năm lần chạy đầu dùng custom plan, sau đó PostgreSQL chuyển sang generic plan nếu chi phí ước lượng của nó không cao hơn trung bình các custom plan quá nhiều [S4][D3]. Khi đó pruning chuyển từ lúc plan sang lúc khởi tạo executor: không partition thừa nào bị quét, nhưng **mọi partition đều bị khoá** ở mỗi lần chạy. Lab 4 đo trên 2.000 partition: mỗi lần `EXECUTE` mất khoảng 3,8 ms cho bước chuẩn bị plan dù phần thực thi chỉ 0,14 ms; cùng truy vấn với plan riêng mất 0,05 ms để plan.

**Cách đo.** `EXPLAIN` và đếm node con của `Append`; tìm `Subplans Removed`. Đếm `pg_locks` trong một transaction.

**Cách xử lý.** Quy ước viết điều kiện trên khoá partition dạng khoảng nửa mở với hằng số hoặc tham số cùng kiểu; với bảng nhiều partition, cân nhắc `plan_cache_mode = force_custom_plan` cho role của ứng dụng; kiểm bằng `EXPLAIN` trong CI cho các truy vấn chính.

### Vấn đề 3 — Giá của số partition, trả ở từng kết nối

**Hiện tượng.** Bảng có vài nghìn partition (theo ngày, giữ nhiều năm, hoặc theo tenant). Thời gian plan tăng, bộ nhớ server tăng dần, thỉnh thoảng `out of shared memory`.

**Nguyên nhân.** Ba chi phí, đo ở lab 4 trên bảng 2.000 partition range, mỗi partition một index:

| | Prune còn 1 partition | Không prune được |
|---|---|---|
| Thời gian plan | 30 ms lần đầu trong phiên, sau đó 0,05 ms | 192 ms lần đầu, 115 ms lần sau |
| Khoá relation giữ trong transaction | 5 | **4.003** |
| Tổng memory context của backend | 1,8 MB → 5,0 MB | → **23 MB** |

- *Plan:* để prune, planner vẫn phải nạp mô tả biên của toàn bộ 2.000 partition (đó là 30 ms và 3 MB đầu tiên). Khi không prune được, nó mở từng partition và index của nó.
- *Khoá:* mỗi partition và mỗi index được chạm là một mục trong lock table dùng chung, kích thước cố định. Cluster lab phải nâng `max_locks_per_transaction` lên 256 để chạy được truy vấn này.
- *Bộ nhớ:* relcache của từng partition nằm trong bộ nhớ riêng của backend và không được trả cho tới khi kết nối đóng. Tài liệu cảnh báo đúng điều này: bộ nhớ server có thể tăng theo thời gian vì mỗi phiên nạp metadata của mọi partition nó chạm tới. [D1]

Nhân với kích thước pool: 100 kết nối, mỗi kết nối 23 MB cache, là 2,3 GB chỉ cho metadata.

**Hệ thống xử lý tới đâu.** Tài liệu: planner xử lý "tới vài nghìn" partition khá tốt **với điều kiện pruning để lại ít**. [D1] Bản 18 cải thiện thời gian plan với nhiều partition. [D4]

**Cách xử lý.** Chọn độ mịn theo lượng dữ liệu, không theo thói quen: partition theo tháng thay vì theo ngày nếu mỗi ngày chỉ vài trăm MB. Gỡ partition cũ thay vì giữ mãi. Với đa tenant, hash vào số partition cố định thay vì list mỗi tenant một partition. [D1] Đặt tuổi thọ tối đa cho kết nối trong pool.

### Vấn đề 4 — Thêm partition làm treo ứng dụng, và cái bẫy default

**Hiện tượng.** Job hằng tháng chạy `CREATE TABLE … PARTITION OF` lúc 00:00. Thỉnh thoảng mọi truy vấn trên bảng treo vài chục giây.

**Nguyên nhân.** Lệnh đó cần `ACCESS EXCLUSIVE` trên bảng cha. Nó phải xếp hàng sau mọi transaction đang giữ khoá trên bảng cha (một báo cáo dài, một transaction quên commit), và trong lúc nó chờ, **mọi truy vấn mới** (từ phiên chưa giữ khoá trên bảng đó) xếp hàng sau nó, vì một yêu cầu khoá chỉ được cấp ngay khi không xung đột với khoá đang giữ **hoặc đang chờ** [S5]. Thời gian treo bằng thời gian của transaction dài nhất đang chạy.

Lab 3 đo khoá bằng `pg_locks`:

| Lệnh | `events` (cha) | Partition mới | `events_default` |
|---|---|---|---|
| `CREATE … PARTITION OF` | AccessExclusiveLock | AccessExclusiveLock | AccessExclusiveLock |
| `ATTACH PARTITION` | **ShareUpdateExclusiveLock** | AccessExclusiveLock | AccessExclusiveLock |
| `DETACH PARTITION` | AccessExclusiveLock | AccessExclusiveLock | AccessExclusiveLock |

`ATTACH` không chặn bảng cha, nhưng nếu có default partition thì default bị khoá độc quyền trong suốt lúc quét kiểm tra.

**Thời gian quét.** Gắn một bảng 1 triệu hàng đã có sẵn index: 79,6 ms khi không có `CHECK`, 6,2 ms khi có `CHECK` khớp biên. Chênh lệch chính là lần quét kiểm tra, và nó tỷ lệ với kích thước bảng. (Lần đo trước đó với bảng chưa có index mất hơn 300 ms cho cả hai trường hợp: việc tạo index lấn át.)

**Bẫy default.** Chèn một hàng tháng 1/2027 khi chưa có partition đó: hàng vào `events_default`. Sau đó tạo partition 2027-01: `ERROR: updated partition constraint for default partition "events_default" would be violated by some row`. Phải chuyển hàng ra khỏi default trước, trong lúc ứng dụng vẫn đang chèn thêm vào đó.

**Cách xử lý.**
- Tạo partition **trước nhiều kỳ**, bằng `ATTACH` theo quy trình ở mục 4.1.
- Đặt `lock_timeout` ngắn cho DDL và thử lại, thay vì để nó đứng chặn hàng đợi.
- Nếu dùng default: giám sát số hàng trong nó (phải luôn bằng 0) và thêm `CHECK` trước mỗi lần `ATTACH`. Nếu cần `DETACH CONCURRENTLY`: không dùng default.

### Vấn đề 5 — `DETACH CONCURRENTLY` và những gì nó để lại

**Hiện tượng.** Job dọn dữ liệu dùng `DETACH PARTITION … CONCURRENTLY` thỉnh thoảng chạy rất lâu, hoặc bị huỷ và để bảng ở trạng thái lạ.

**Nguyên nhân.** Giữa hai transaction, lệnh chờ mọi transaction đang dùng bảng cha kết thúc. [D2] Lab 3: một phiên khác giữ transaction mở 4 giây sau khi `SELECT` trên bảng cha; `DETACH CONCURRENTLY` mất 3,0 giây, đúng bằng thời gian còn lại của transaction đó. Nó không chặn ai trong lúc chờ, nhưng nó **bị** mọi transaction dài chặn.

Nếu bị huỷ ở giai đoạn chờ, partition ở trạng thái "đang gỡ": tài liệu nói phải chạy `FINALIZE`, và mỗi lúc chỉ có tối đa một partition ở trạng thái này. [D2]

**Quan sát thêm.** Sau khi gỡ xong, bảng `events_202601` có một constraint mới `events_202601_ts_check` mang đúng biên cũ, kèm `ts IS NOT NULL`. Trang `ALTER TABLE` tôi mở không nhắc tới constraint này; đây là quan sát trên bản 16. Nó có ích nếu gắn lại (bỏ được lần quét), và nên xoá nếu bảng sẽ được dùng độc lập.

**Cách xử lý.** Job gỡ partition cần: kiểm tra không có default; có bước `FINALIZE` khi lần trước dở dang; chạy ngoài transaction block (nhiều công cụ migration bọc mọi thứ trong transaction).

### Vấn đề 6 — `UPDATE` đổi khoá partition dưới đồng thời

**Hiện tượng.** Lỗi hiếm gặp trong log ứng dụng: `tuple to be locked was already moved to another partition due to concurrent update`.

**Nguyên nhân.** Trong một bảng thường, khi phiên B chờ khoá trên một hàng mà phiên A vừa cập nhật, ở mức `READ COMMITTED` B chờ A commit, rồi áp thao tác lên phiên bản đã cập nhật của hàng nếu nó vẫn thoả `WHERE` [S6]. Khi A **chuyển** hàng sang partition khác, bản cũ bị xoá và bản mới là một hàng độc lập ở bảng khác; không có con trỏ nào để B lần theo. PostgreSQL chọn báo lỗi thay vì âm thầm bỏ qua hàng đó.

Lab 5: phiên A `UPDATE … SET ts = '2026-06-10'` trên hàng ở partition tháng 2 và giữ transaction; phiên B `UPDATE … SET val = 2` trên cùng hàng. Khi A commit, B nhận đúng lỗi trên; hàng nằm ở `events_202606` với `val` cũ.

**Hệ quả khác của việc chuyển hàng.** `BEFORE ROW INSERT` trigger không được đổi partition đích của hàng. [D1]

**Cách xử lý.** Chọn khoá partition **bất biến** (thời điểm tạo, không phải thời điểm cập nhật hay trạng thái). Nếu buộc phải đổi: ứng dụng thử lại khi gặp lỗi này.

### Vấn đề 7 — Partition-wise aggregate không phải lúc nào cũng thắng

**Hiện tượng.** Bật `enable_partitionwise_aggregate` với kỳ vọng báo cáo nhanh hơn. Kết quả không đổi hoặc chậm hơn, và bộ nhớ tăng.

**Nguyên nhân.** Mỗi partition có node aggregate riêng với hạn mức `work_mem` riêng. [D3] Lab 6, `GROUP BY device_id, ts` trên 13 partition với `work_mem = 4MB`: tắt, 450 ms với một node aggregate; bật, 566 ms với 13 node, có node dùng 8,2 MB (hash được nhân `hash_mem_multiplier`), có node 4,1 MB. Không có parallel worker nên chia nhỏ không đem lại gì ngoài chi phí.

**Khi nào có lợi.** Khi `GROUP BY` chứa đủ khoá partition, mỗi partition tổng hợp trọn vẹn được và tài liệu trong mã nguồn nói có thể nhanh hơn đáng kể [S7]. Việc xử lý song song từng partition, hoặc mỗi cặp join vừa `work_mem` trong khi cả hai bảng thì không, làm tăng thêm lợi ích là suy luận ◇, chưa đo trong lab.

**Cách xử lý.** Bật theo phiên cho truy vấn cụ thể và so `EXPLAIN (ANALYZE, BUFFERS)`, không bật toàn cục.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (Ubuntu 24.04), máy 2 vCPU / 8 GB, `max_locks_per_transaction = 256`, còn lại mặc định. Bản hiện hành là 19. Bảng `events` (mục 2.1) có 12 partition tháng của năm 2026, một default, 1 triệu hàng, index `(device_id, ts)`.

### Lab 1 — Các giới hạn

```sql
ALTER TABLE events ADD CONSTRAINT uq_id UNIQUE (id);
-- ERROR:  unique constraint on partitioned table must include all partitioning columns
-- DETAIL: UNIQUE constraint on table "events" lacks column "ts" which is part of the partition key.
CREATE UNIQUE INDEX CONCURRENTLY ON events (id, ts);
-- ERROR:  cannot create index on partitioned table "events" concurrently
SELECT relname, relkind, pg_relation_size(oid) FROM pg_class WHERE relname IN ('events','events_202603');
-- events | p | 0        events_202603 | r | 6094848
```

### Lab 2 — Ba kiểu pruning

```sql
EXPLAIN (COSTS OFF) SELECT count(*) FROM events WHERE ts >= '2026-03-10' AND ts < '2026-03-12';
--  Aggregate -> Seq Scan on events_202603
EXPLAIN (COSTS OFF) SELECT count(*) FROM events WHERE date_trunc('month', ts) = '2026-03-01';
--  13 node scan (mọi partition)
EXPLAIN (COSTS OFF) SELECT count(*) FROM events WHERE ts >= now() - interval '2 days';
--  Subplans Removed: 11   (còn events_202612 và events_default)

SET plan_cache_mode = force_generic_plan;
PREPARE q(timestamptz) AS SELECT count(*) FROM events WHERE ts >= $1 AND ts < $1 + interval '1 day';
EXPLAIN (ANALYZE, COSTS OFF) EXECUTE q('2026-05-05');
--  Subplans Removed: 12 ; chỉ events_202605 được quét

-- nested loop: bảng wanted có 2 hàng, đều thuộc tháng 2
EXPLAIN (ANALYZE, COSTS OFF) SELECT * FROM wanted w JOIN events e ON e.ts = w.ts AND e.device_id = 7;
--  Index Scan … on events_202602 (actual … loops=2)
--  12 node còn lại: (never executed)
```

### Lab 3 — Khoá khi thêm và gỡ

```sql
BEGIN;
ALTER TABLE events ATTACH PARTITION events_202701 FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE l.pid = pg_backend_pid() AND c.relname LIKE 'events%' AND l.mode <> 'AccessShareLock';
ROLLBACK;
```

Kết quả trong bảng ở vấn đề 4. Các lỗi quan sát được:

```
-- default đang chứa hàng của tháng 1/2027:
ERROR:  updated partition constraint for default partition "events_default" would be violated by some row
-- bảng có default:
ERROR:  cannot detach partitions concurrently when a default partition exists
-- trong BEGIN … :
ERROR:  ALTER TABLE ... DETACH CONCURRENTLY cannot run inside a transaction block
```

### Lab 4 — 2.000 partition

```sql
CREATE TABLE m (id bigint, k int NOT NULL, v text) PARTITION BY RANGE (k);
SELECT format('create table m_%s partition of m for values from (%s) to (%s);', i, i*1000, (i+1)*1000)
FROM generate_series(0,1999) i \gexec
CREATE INDEX ON m (k);

EXPLAIN (ANALYZE) SELECT * FROM m WHERE k = 123456;       -- Planning 30 ms (lần đầu), 0.05 ms (lần sau)
EXPLAIN (ANALYZE) SELECT count(*) FROM m WHERE id = 5;    -- Planning 192 ms / 115 ms ; Execution 54 ms
BEGIN; SELECT count(*) FROM m WHERE id = 5;
SELECT count(*) FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation';   -- 4003
COMMIT;
SELECT pg_size_pretty(sum(total_bytes)) FROM pg_backend_memory_contexts;                -- 23 MB
```

Generic plan (`PREPARE g(int) AS SELECT * FROM m WHERE k = $1`): lần đầu 486 ms để dựng plan; các lần sau `Subplans Removed: 1999`, 3,8 ms chuẩn bị, 0,14 ms thực thi, và 4.003 khoá.

### Lab 5 — Chuyển hàng giữa partition

```sql
-- phiên A:                                          -- phiên B (1 giây sau):
BEGIN;
UPDATE events SET ts = '2026-06-10 10:00'
 WHERE device_id = 9999;                             UPDATE events SET val = 2 WHERE device_id = 9999;
COMMIT;                                              -- ERROR: tuple to be locked was already moved to
                                                     --        another partition due to concurrent update
```

Trước: hàng ở `events_202602`. Sau: `events_202606`, `val = 1`.

### Lab 6 — Partition-wise aggregate

```sql
SET max_parallel_workers_per_gather = 0; SET work_mem = '4MB';
EXPLAIN (ANALYZE, COSTS OFF) SELECT device_id, ts, count(*) FROM events GROUP BY device_id, ts HAVING count(*) > 1;
-- GroupAggregate …                                       Execution Time: 449.9 ms
SET enable_partitionwise_aggregate = on;
-- Append -> 13 node HashAggregate/GroupAggregate          Execution Time: 565.6 ms
```

Mỗi phép đo chạy một lần; chênh lệch nhỏ nên chỉ nên đọc là "không nhanh hơn".

---

## 9. Hiểu lầm thường gặp

> [!question]- "Partition làm mọi truy vấn nhanh hơn?"
> Tra một hàng theo index trên bảng 500 triệu hàng đã là vài lần đọc page. Partition chỉ giúp khi truy vấn prune được và quét phần lớn một partition, hoặc khi index nhỏ lại đủ để vừa RAM. Truy vấn không prune được sẽ **chậm hơn**. [D1]

> [!question]- "Pruning cần index trên khoá partition?"
> Không. Pruning dùng biên của partition. Index trên khoá partition là tuỳ chọn. [D1]

> [!question]- "Khoá chính `(id, ts)` bảo đảm `id` duy nhất?"
> Chỉ bảo đảm cặp `(id, ts)` duy nhất.

> [!question]- "Default partition là lưới an toàn miễn phí?"
> Nó làm mỗi lần thêm partition phải quét và khoá default, có thể làm thêm partition thất bại, và chặn `DETACH CONCURRENTLY`. [D1][D2]

> [!question]- "`ATTACH` không khoá gì?"
> Không khoá mạnh bảng cha, nhưng khoá độc quyền bảng được gắn và default, và quét bảng được gắn nếu thiếu `CHECK`. [D2]

> [!question]- "`Subplans Removed` nghĩa là các partition đó không bị đụng tới?"
> Chúng không bị quét, nhưng vẫn bị khoá khi bắt đầu thực thi. [D1]

> [!question]- "Càng nhiều partition càng tốt?"
> Thời gian plan, số khoá và bộ nhớ mỗi kết nối tăng theo số partition. [D1]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Bảng `orders` partition range theo `created_at`. Cần `order_no` duy nhất toàn hệ thống. Phương án?
> Constraint trên bảng partition không làm được. Hoặc sinh `order_no` từ sequence và tin vào đó; hoặc một bảng không partition `order_numbers(order_no primary key)` ghi cùng transaction; hoặc mã hoá thời gian vào `order_no` và partition theo chính `order_no`.

> [!question]- Câu 2. `SELECT … WHERE created_at >= $1` chạy qua JDBC prepared statement, bảng 1.500 partition. Plan chỉ quét 2 partition nhưng độ trễ vẫn cao. Nghi gì?
> Generic plan: pruning lúc khởi tạo executor vẫn khoá cả 1.500 partition và index của chúng ở mỗi lần chạy. Kiểm bằng `pg_locks`; thử `plan_cache_mode = force_custom_plan`.

> [!question]- Câu 3. Vì sao `CREATE TABLE … PARTITION OF` lúc nửa đêm có thể làm treo cả ứng dụng dù bản thân nó chạy vài mili-giây?
> Nó cần `ACCESS EXCLUSIVE` trên bảng cha, phải chờ transaction dài đang giữ khoá, và mọi truy vấn mới xếp hàng sau yêu cầu khoá đang chờ đó.

> [!question]- Câu 4. Muốn gỡ partition tháng cũ mà không chặn đọc ghi. Bảng có default partition. Làm gì?
> `DETACH CONCURRENTLY` không cho phép khi có default. Hoặc bỏ default (sau khi chắc nó rỗng và partition được tạo trước đủ xa), hoặc chấp nhận `DETACH` thường với `lock_timeout` ngắn và thử lại.

> [!question]- Câu 5. Hai bảng cùng partition hash 16 theo `tenant_id`, join theo `tenant_id`. Bật partition-wise join thì bộ nhớ tối đa cho hash thay đổi thế nào?
> Từ một node hash thành tới 16 node, mỗi node có hạn mức `work_mem × hash_mem_multiplier` riêng. Nếu chạy tuần tự thì đỉnh thấp hơn tổng, nhưng với parallel append nhiều node chạy cùng lúc.

> [!question]- Câu 6. Vì sao khoá partition nên là cột bất biến?
> Đổi khoá là xoá ở partition cũ và chèn ở partition mới: tốn hơn, và phiên đồng thời đang chờ hàng đó nhận lỗi thay vì thấy bản mới.

---

## 11. Checklist thực hành

- [ ] Lý do partition được viết ra (retention, kích thước index, vacuum) và kiểm chứng được.
- [ ] Khoá partition bất biến và có mặt trong `WHERE` của các truy vấn chính.
- [ ] Mọi unique constraint cần thiết đều chứa khoá partition, hoặc có cơ chế thay thế.
- [ ] Số partition dự kiến sau 3 năm đã được tính; có job gỡ partition cũ.
- [ ] Partition được tạo trước nhiều kỳ bằng `ATTACH` + `CHECK`; DDL có `lock_timeout`.
- [ ] Nếu có default partition: giám sát nó luôn rỗng.
- [ ] `max_locks_per_transaction` đủ cho truy vấn tệ nhất (số partition × (1 + số index)).
- [ ] Đã xem `EXPLAIN` của truy vấn chính dưới dạng prepared statement, không chỉ dạng hằng số.
- [ ] Kết nối trong pool có tuổi thọ tối đa.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Ba phương pháp và ngữ nghĩa biên; bảng cha không có storage; sub-partition; không chuyển đổi tại chỗ; giới hạn (unique phải chứa khoá partition và lý do, exclusion constraint, trigger, cột); index ảo ở cha và cách `ON ONLY` + `ATTACH`; pruning ba thời điểm, `Subplans Removed`, khoá vẫn được lấy; constraint exclusion; khuyến nghị số partition và cảnh báo bộ nhớ theo phiên; so sánh với kế thừa; khoá của `CREATE … PARTITION OF`, `ATTACH`, `DETACH`, `DROP`; mẹo `CHECK`; quét default | D1 |
| Chi tiết `ATTACH` (khoá trên bảng được gắn và default, khớp index, quét kiểm tra); `DETACH CONCURRENTLY` hai transaction, `FINALIZE`, hai giới hạn | D2 |
| `enable_partition_pruning`, `enable_partitionwise_join/aggregate` (mặc định, điều kiện, chi phí), `constraint_exclusion`, `plan_cache_mode` | D3 |
| Thay đổi bản 18 | D4 |
| Thay đổi bản 19 | D5 |
| Phiên bản hiện hành | D6 |
| `max_locks_per_transaction` mặc định 128 ở bản 19 | D7 |
| Kết quả lab 1–6, bảng khoá ở vấn đề 4, constraint còn lại sau `DETACH CONCURRENTLY` | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Chuyển hàng là xoá + chèn | S1 |
| Partition khai báo có từ bản 10 | S2 |
| Điều kiện prune của hash | S3 |
| Khi nào chuyển sang generic plan | S4 |
| Yêu cầu khoá xếp hàng sau yêu cầu đang chờ | S5 |
| Phiên chờ áp lên phiên bản mới của hàng ở `READ COMMITTED` | S6 |
| `GROUP BY` chứa khoá partition thì partition-wise aggregate có thể nhanh hơn đáng kể | S7 |
| ◇ Lợi ích thêm từ song song và `work_mem` theo cặp partition | Suy luận, chưa đo |

### Danh mục nguồn

- **D1** — PostgreSQL docs, *Table Partitioning*: https://www.postgresql.org/docs/current/ddl-partitioning.html
- **D2** — PostgreSQL docs, `ALTER TABLE`: https://www.postgresql.org/docs/current/sql-altertable.html
- **D3** — PostgreSQL docs, *Query Planning* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-query.html
- **D4** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **D5** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/release/19.0/
- **D6** — PostgreSQL *Versioning Policy*: https://www.postgresql.org/support/versioning/
- **D7** — PostgreSQL docs, *Lock Management*: https://www.postgresql.org/docs/current/runtime-config-locks.html
- **S1** — `nodeModifyTable.c` (19.0), `ExecCrossPartitionUpdate`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/executor/nodeModifyTable.c
- **S2** — `release-10.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_10_0/doc/src/sgml/release-10.sgml
- **S3** — `partprune.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/partitioning/partprune.c
- **S4** — `prepare.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/prepare.sgml
- **S5** — `storage/lmgr/README` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/storage/lmgr/README
- **S6** — `mvcc.sgml` (19.0), *Read Committed*: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/mvcc.sgml
- **S7** — `optimizer/README` (19.0), *Partitionwise aggregates/grouping*: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/optimizer/README

> Lưu ý trung thực: (1) Lab chạy trên 16.16. Bản 18 có cải tiến về thời gian plan và về partition-wise join; tôi chưa đo lại, nên các con số ở lab 4 và 6 có thể tốt hơn trên bản mới. Riêng việc generic plan khoá mọi partition: tài liệu bản 19 vẫn mô tả như vậy, nhưng tôi chỉ đo trên 16. (2) Trang partitioning bản 19 không liệt kê loại node nào hỗ trợ pruning lúc chạy và không có ví dụ hash. (3) Trang `ALTER TABLE` không nói mức khoá chính của `DETACH` thường và không nhắc constraint còn lại sau khi gỡ; cả hai là quan sát từ lab. (4) Mỗi phép đo thời gian chạy một hoặc hai lần trên máy 2 vCPU. (5) Tôi không tìm thấy `MERGE`/`SPLIT PARTITION` ở hai trang tài liệu đã mở; điều đó không chứng minh tính năng không tồn tại ở nơi khác trong bản 19.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21 PostgreSQL: replication và high availability]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23 PostgreSQL: backup và point-in-time recovery]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding|L1-10 Partitioning và sharding]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
