---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, innodb, partitioning, pruning, data-lifecycle, operations]
aliases: [MySQL partitioning, partition pruning MySQL, DROP PARTITION, EXCHANGE PARTITION]
---

# REL-MY-08 — Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời

> **Bài này dành cho ai?** Bạn định phân vùng một bảng lớn trong MySQL và muốn biết cái gì thật sự nhanh lên, cái gì chậm đi, và ràng buộc nào sẽ mất.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một bảng phân vùng thật ra là gì trên đĩa?
> 2. Điều kiện nào được pruning, điều kiện nào quét hết?
> 3. Vì sao mọi unique key phải chứa cột phân vùng?
> 4. Tra theo khoá chính trên bảng phân vùng tốn bao nhiêu lần dò?
> 5. `DROP PARTITION` khác `DELETE` thế nào?
> 6. `EXCHANGE PARTITION ... WITHOUT VALIDATION` hỏng theo cách nào?

> [!summary] TL;DR (7 dòng)
> 1. Mỗi partition là một bộ B-tree riêng; **không có index toàn cục**.
> 2. Lợi ích chắc chắn nhất là **quản lý vòng đời**: bỏ cả tháng dữ liệu bằng thao tác metadata.
> 3. Truy vấn chỉ nhanh khi điều kiện chứa cột phân vùng ở dạng pruning được.
> 4. Truy vấn thiếu cột đó phải dò **mọi** partition.
> 5. Mọi unique key (kể cả khoá chính) phải chứa mọi cột trong biểu thức phân vùng.
> 6. Không có foreign key, không `FULLTEXT`, không cột spatial.
> 7. Tự động tạo partition mới là việc của bạn.

---

## 0. Ẩn dụ: tủ hồ sơ theo tháng

Mỗi tháng một tủ, mỗi tủ có mục lục riêng. Huỷ hồ sơ tháng 1 là khiêng đi một tủ. Nhưng tìm hồ sơ theo mã số mà không biết tháng thì phải mở mục lục của mọi tủ, và không ai bảo đảm được một mã số chỉ xuất hiện ở một tủ.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu theo 8.4 LTS; còn hỗ trợ 9.7 LTS và 26.10. [S1] Lab: **MySQL 8.0.46**. Hai thay đổi ở 26.10: `EXPLAIN` dạng iterator báo partition được chọn, và `EXCHANGE PARTITION` kiểm thêm `CHECK` constraint. [S2]

```sql
CREATE TABLE pe(
  id BIGINT NOT NULL AUTO_INCREMENT, device_id INT NOT NULL, created_at DATETIME NOT NULL,
  val INT NOT NULL, pad CHAR(100) NOT NULL DEFAULT 'x',
  PRIMARY KEY(id, created_at), KEY kd(device_id))
PARTITION BY RANGE COLUMNS(created_at)(
  PARTITION p01 VALUES LESS THAN ('2025-02-01'),
  -- p02 ... p11 tương tự
  PARTITION p12 VALUES LESS THAN ('2026-01-01'),
  PARTITION pmax VALUES LESS THAN (MAXVALUE));
```

1 000 000 hàng trải đều trong năm 2025; `ne` là bản sao không phân vùng.

---

## 2. Cơ chế: nhiều cây, một tên

![[Database-Mastery/assets/dbm-rel-my-08-nhieu-cay.svg]]

Mỗi partition có clustered index và secondary index riêng (với file-per-table là file `.ibd` riêng, tên chứa `#p#`; tài liệu dặn đừng dựa vào chữ hoa thường của dấu phân cách [S3]). Server định tuyến hàng theo biểu thức phân vùng.

| Kiểu | Định tuyến | Dùng khi |
|---|---|---|
| `RANGE`, `RANGE COLUMNS` | theo khoảng | dữ liệu theo thời gian |
| `LIST`, `LIST COLUMNS` | theo tập giá trị | vùng, nhóm cố định |
| `HASH`, `KEY` | chia đều | giảm tranh chấp, không phục vụ vòng đời |

Giới hạn: tối đa 8 192 partition kể cả subpartition; nhiều partition kéo theo nhiều file mở (`open_files_limit`), và "được phép" hàng trăm không có nghĩa là nên. [S3] Biểu thức phải cho số nguyên (trừ `COLUMNS` và `KEY`), chỉ dùng danh sách hàm được phép, không dùng stored function, biến, hay phép chia `/`. [S3][S4]

So với PostgreSQL: cả hai đều không có index toàn cục; PostgreSQL coi mỗi partition là một bảng thật, gắn/tháo được và tạo index riêng từng cái (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]]).

---

## 3. Pruning

Pruning loại partition **trước khi** đọc, dựa trên điều kiện ở dạng `cột = hằng`, `IN`, và nhiều trường hợp khoảng; khoảng ngắn được đổi thành `IN`. [S5] Khi phân vùng bằng hàm trên `DATE`/`DATETIME`, chỉ `TO_DAYS()`, `TO_SECONDS()`, `YEAR()`, `UNIX_TIMESTAMP()` hỗ trợ pruning. [S4]

**Đo** (đã chạy, cột `partitions` của `EXPLAIN`):

| Điều kiện | Partition được đọc |
|---|---|
| `created_at >= '2025-03-01' AND created_at < '2025-04-01'` | `p03` |
| `DATE_FORMAT(created_at,'%Y-%m') = '2025-03'` | tất cả 13 |
| `id = 500000` | tất cả 13 |
| `id = 500000 AND created_at = <đúng giá trị>` | 1, plan `const` |
| `device_id = 7` | tất cả 13 |
| `ORDER BY created_at DESC LIMIT 5` | tất cả 13, `Using filesort` |

Quy tắc SARGable ở [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] áp nguyên: bọc hàm quanh cột là mất pruning.

Phân vùng bằng hàm không đơn điệu còn tệ hơn. Đã chạy với `PARTITION BY RANGE(MONTH(d))`: `d = '2025-05-01'` chỉ đọc `p2`, nhưng `d BETWEEN '2025-01-01' AND '2025-01-31'` đọc **cả ba** partition. `HASH`/`KEY` chỉ prune theo khoảng khi khoảng nguyên nhỏ hơn số partition. [S5]

`NULL` được coi là nhỏ nhất: `RANGE` đặt vào partition thấp nhất, `HASH` coi là 0, `LIST` chỉ nhận nếu có liệt kê `NULL`. [S6]

---

## 4. Ràng buộc khoá duy nhất

Luật: **mọi cột trong biểu thức phân vùng phải có mặt trong mọi unique key**, kể cả khoá chính. [S7] Lý do: unique được kiểm trong từng partition vì không có index toàn cục; chỉ khi cột phân vùng nằm trong khoá thì hai hàng trùng khoá mới chắc chắn rơi cùng partition.

Đã chạy: `PRIMARY KEY(id)` hay `UNIQUE(order_no)` trên bảng phân vùng theo `created_at` đều lỗi 1503.

"Cách sửa" thông dụng là thêm cột ngày vào khoá, và nó **đổi nghĩa ràng buộc**:

```sql
UNIQUE(order_no, created_at)
INSERT INTO u3 VALUES (1,'A-1','2025-01-05'), (2,'A-1','2025-03-05');   -- cả hai thành công
```

Đã chạy đúng như vậy: hai đơn cùng `order_no`. Database không còn bảo vệ `order_no` duy nhất.

---

## 5. Vòng đời

![[Database-Mastery/assets/dbm-rel-my-08-vong-doi.svg]]

### 5.1 Chi phí từng thao tác

**Đo** (đã chạy, mỗi dòng một lần):

| Thao tác | Thời gian | Redo |
|---|---|---|
| `DELETE` một tháng trên `ne` (khoảng 85 000 hàng) | 0,90 s | 15,9 MB |
| `DROP PARTITION p01` | 0,15 s | 49 KB |
| `TRUNCATE PARTITION p02` | 0,02 s | 30 KB |
| `REORGANIZE pmax` thành một tháng mới + `pmax`, khi `pmax` rỗng | 0,02 s | 103 KB |
| `REORGANIZE` tách một partition đang có 500 000 hàng | 1,38 s | 98 MB |
| `EXCHANGE PARTITION` | 0,01 s | khoảng 45 KB |

`DELETE` còn để lại việc cho purge và page rỗng rải rác (REL-MY-01); `DROP PARTITION` trả cả file.

Lưu ý khi đọc bảng: `DROP` và `TRUNCATE` không phải `DELETE` nhanh hơn. Chúng là DDL, commit ngầm, không rollback được và không chạy trigger `DELETE` ◇. Luồng CDC cũng chỉ thấy một câu DDL chứ không thấy từng hàng bị xoá ◇, nên hệ thống đích phải được dọn riêng.

Một lỗi gặp trong lab: `ADD PARTITION` khi đã có `pmax` báo lỗi 1493. Có `pmax` thì phải tạo mốc mới bằng `REORGANIZE pmax`.

### 5.2 Khoá khi thao tác

Theo tài liệu [S8]:

| Thao tác | DML đồng thời | Ghi chú |
|---|---|---|
| `ADD PARTITION` (RANGE/LIST) | được, `LOCK=NONE` | không chép dữ liệu cũ |
| `DROP PARTITION` `INPLACE` | được, `LOCK=NONE` | xoá dữ liệu của partition |
| `DROP PARTITION` `COPY` | | rebuild cả bảng và **chuyển** hàng sang partition tương thích nếu có |
| `TRUNCATE PARTITION` | được | chỉ xoá hàng |
| `REORGANIZE PARTITION` | **không** | `LOCK=SHARED` trở lên |
| `EXCHANGE PARTITION` | được | |

Đã chạy: `REORGANIZE` với `LOCK=NONE` báo lỗi 1845, gợi ý `LOCK=SHARED`; `DROP PARTITION` không có `ALGORITHM=INSTANT`. Cú pháp đặt `ALGORITHM`/`LOCK` **trước** mệnh đề partition: `ALTER TABLE pe ALGORITHM=INPLACE, LOCK=NONE, DROP PARTITION p07;`.

"Được DML đồng thời" không có nghĩa không cần MDL. Đã chạy: một transaction chỉ `SELECT` từ `p12` rồi để mở làm `DROP PARTITION p04` (partition khác) chờ tới timeout. MDL ở mức **bảng**.

### 5.3 EXCHANGE: lưu trữ và nạp lô

`EXCHANGE PARTITION` đổi chỗ dữ liệu của một partition với một bảng thường. Bảng kia phải cùng cấu trúc, index, engine, row format, charset, không phân vùng, không foreign key; mặc định `WITH VALIDATION` kiểm từng hàng thuộc đúng khoảng. [S9] Bảng đã từng thêm cột bằng `INSTANT` thì không exchange được (lỗi 1731, đã chạy) cho tới khi rebuild. [S3]

---

### 5.4 Khung job luân chuyển hằng tháng

Thứ tự an toàn là tạo tương lai trước, bỏ quá khứ sau, và mọi bước chạy lại được.

```sql
-- 1. Hiện trạng: tên, mốc trên, số hàng ước lượng
SELECT partition_name, partition_description, table_rows, data_length
FROM information_schema.partitions
WHERE table_schema = DATABASE() AND table_name = 'pe'
ORDER BY partition_ordinal_position;

SET SESSION lock_wait_timeout = 3;
-- 2. Tạo trước kỳ tương lai khi pmax còn rỗng
ALTER TABLE pe REORGANIZE PARTITION pmax INTO
  (PARTITION p2602 VALUES LESS THAN ('2026-03-01'),
   PARTITION pmax VALUES LESS THAN (MAXVALUE));
-- 3. Lưu trữ kỳ hết hạn: bảng rỗng cùng cấu trúc, rồi đổi chỗ
CREATE TABLE pe_2025_01 LIKE pe;
ALTER TABLE pe_2025_01 REMOVE PARTITIONING;
ALTER TABLE pe EXCHANGE PARTITION p01 WITH TABLE pe_2025_01;
-- 4. Sau khi đối soát bảng lưu trữ
ALTER TABLE pe DROP PARTITION p01;
```

Ba điểm dễ hỏng khi tự động hoá:

- Bước 3 **không** tự chạy lại được: exchange lần thứ hai sẽ đổi dữ liệu **ngược trở lại** bảng phân vùng. Job phải kiểm bảng lưu trữ đang rỗng trước khi exchange.
- `table_rows` chỉ là ước lượng; đối soát bằng `COUNT(*)` trên bảng lưu trữ.
- Trước bước 4, đếm lại `pe PARTITION(p01)`: nếu có ghi muộn vào kỳ cũ sau khi exchange, `DROP` sẽ xoá luôn các hàng đó.

---

## 6. Những vấn đề hóc búa

### 6.1 Tra theo khoá chính chậm hơn sau khi phân vùng

**Hiện tượng.** Phân vùng để "tăng tốc", API đọc theo `id` lại chậm đi.

**Nguyên nhân.** Không biết partition thì phải dò từng cây.

**Đo** (đã chạy): `SELECT * WHERE id=500000` cho `Handler_read_key` = 1 trên `ne`, **13** trên `pe`. 20 000 lần tra theo `id` trong stored procedure: 0,28 s trên `ne`, 0,91–0,92 s trên `pe` (lúc đó 14 partition), đo 2 lần. Dữ liệu nằm sẵn trong RAM; khi các cây không nằm trong cache, mỗi lần dò có thể là một lần đọc đĩa.

**Cách hệ thống xử lý và giới hạn.** Pruning chỉ giúp khi có cột phân vùng. Không có global index.

**Phát hiện.** Cột `partitions` trong `EXPLAIN` liệt kê nhiều partition cho truy vấn nóng.

**Xử lý.** Truyền thêm khoảng thời gian (ví dụ suy từ ID có thứ tự thời gian); hoặc đừng phân vùng bảng mà đường nóng không có khoá thời gian.

> [!question]- Hiểu lầm: "Bảng nhỏ hơn nên tra index nhanh hơn"
> B-tree giảm chiều cao theo log: chia 13 phần hiếm khi bớt được hơn một tầng, trong khi số cây phải dò là 13.

> [!question]- Tự kiểm: `KEY kd(device_id)` trên bảng 120 partition, `WHERE device_id=7` tốn mấy lần dò?
> 120 lần dò index phụ, cộng các lần dò clustered index cho hàng tìm được.

### 6.2 Mất tính duy nhất toàn bảng

**Hiện tượng.** Đơn hàng trùng mã xuất hiện ở hai tháng.

**Nguyên nhân.** Mục 4.

**Cách hệ thống xử lý và giới hạn.** Không có. MySQL từ chối khoá thiếu cột phân vùng thay vì giả vờ bảo đảm.

**Phát hiện.** `GROUP BY order_no HAVING COUNT(*) > 1` định kỳ.

**Xử lý.** Một bảng phụ không phân vùng `order_keys(order_no PRIMARY KEY)` chèn cùng transaction (nhớ dọn nó khi `DROP PARTITION`); hoặc sinh mã có nhúng thời gian để mã trùng bắt buộc cùng ngày ◇; hoặc không phân vùng.

> [!question]- Tự kiểm: cái giá của bảng khoá phụ?
> Thêm một lần ghi mỗi đơn, và việc xoá dữ liệu cũ của nó lại là `DELETE`, đúng thứ ta muốn tránh.

### 6.3 `pmax` phình và đêm chuyển tháng

**Hiện tượng.** Job tạo partition hỏng từ ba tháng trước; dữ liệu dồn vào `pmax`. Tách ra thì chặn ghi rất lâu.

**Nguyên nhân.** `REORGANIZE` chép hàng và không cho DML. [S8] Trong lab, có 500 000 hàng thì redo đã là 98 MB so với 103 KB khi rỗng.

**Giới hạn.** Không có `LOCK=NONE`. Không có `pmax` thì ngược lại: `INSERT` vượt mốc bị lỗi.

**Phát hiện.** Cảnh báo khi `table_rows` của `pmax` khác 0 hoặc số partition tương lai rỗng dưới ngưỡng (`information_schema.partitions`; số hàng chỉ là ước lượng).

**Xử lý.** Tạo trước vài kỳ. Đã lỡ: chọn giờ thấp điểm, hoặc dùng công cụ đổi schema online (REL-MY-07) sau khi đã thử trên bản sao ◇.

> [!question]- Tự kiểm: vì sao `ADD PARTITION` không dùng được ở đây?
> Mốc mới phải lớn hơn `MAXVALUE`, không thể.

### 6.4 `WITHOUT VALIDATION`: hàng tồn tại mà không tìm thấy

**Hiện tượng.** Sau đợt nạp lô, một hàng lúc thấy lúc không, tuỳ câu truy vấn.

**Đo** (đã chạy): bảng `x` chứa một hàng ngày `2025-03-15`, exchange vào `p12` (tháng 12). Mặc định bị từ chối (lỗi 1737). Với `WITHOUT VALIDATION`:

| Truy vấn | Kết quả |
|---|---|
| `WHERE id = 99999999` | 1 |
| `WHERE id = 99999999 AND created_at = '2025-03-15'` | **0** |
| `PARTITION(p12) WHERE id = 99999999` | 1 |

**Nguyên nhân.** Điều kiện ngày khiến pruning đi tìm ở `p03`, còn hàng nằm ở `p12`.

**Phát hiện.** `CHECK TABLE pe` báo `Found a misplaced row`.

**Xử lý.** Dùng `REPAIR` theo hướng dẫn [S9], hoặc exchange ngược ra và nạp lại. Chỉ bỏ validation khi quy trình đã bảo đảm khoảng (ví dụ `CHECK` constraint trên bảng nguồn) và có đối soát sau.

> [!question]- Hiểu lầm: "`WITHOUT VALIDATION` chỉ bỏ qua một bước kiểm cho nhanh"
> Nó chuyển trách nhiệm về tính đúng đắn của pruning sang bạn.

### 6.5 Mất foreign key

**Hiện tượng.** `ALTER ... PARTITION BY` hoặc `ADD FOREIGN KEY` lỗi 1506.

**Nguyên nhân.** InnoDB không hỗ trợ foreign key cho bảng phân vùng, cả hai chiều. [S3]

**Xử lý.** Kiểm toàn vẹn ở tầng ứng dụng kèm job đối soát, hoặc không phân vùng bảng cha/con.

> [!question]- Tự kiểm: bảng phân vùng có thể được bảng khác tham chiếu không?
> Không.

### 6.6 Phân vùng `TIMESTAMP` và múi giờ

**Hiện tượng.** `PARTITION BY RANGE(YEAR(t))` với `t TIMESTAMP` bị từ chối (lỗi 1486, đã chạy).

**Nguyên nhân.** `TIMESTAMP` hiển thị theo múi giờ phiên nên `YEAR(t)` không tất định. Chỉ `UNIX_TIMESTAMP()` được phép cho `TIMESTAMP`. [S4]

**Xử lý.** `RANGE(UNIX_TIMESTAMP(t))`, hoặc dùng `DATETIME` lưu UTC.

---

## 7. Khi nào nên phân vùng

Nên khi: cần bỏ dữ liệu cũ theo lô đều đặn; hầu hết truy vấn nóng mang điều kiện trên cột phân vùng; chấp nhận khoá chính ghép. Không nên khi: mục đích chỉ là "bảng lớn nên chậm" (xem index trước); đường nóng tra theo ID; cần foreign key hay unique toàn cục.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24.

```sql
-- sau khi tạo pe (mục 1, đủ p01..p12, pmax) và nạp 1 000 000 hàng
CREATE TABLE ne LIKE pe; ALTER TABLE ne REMOVE PARTITIONING; INSERT INTO ne SELECT * FROM pe;
EXPLAIN SELECT * FROM pe WHERE id = 500000;
FLUSH STATUS; SELECT * FROM pe WHERE id = 500000; SHOW SESSION STATUS LIKE 'Handler_read_key';
DELETE FROM ne WHERE created_at < '2025-02-01';
ALTER TABLE pe DROP PARTITION p01;
ALTER TABLE pe REORGANIZE PARTITION pmax INTO
  (PARTITION p2601 VALUES LESS THAN ('2026-02-01'), PARTITION pmax VALUES LESS THAN (MAXVALUE));
CREATE TABLE x LIKE pe; ALTER TABLE x REMOVE PARTITIONING;
INSERT INTO x(id,device_id,created_at,val) VALUES (99999999,1,'2025-03-15',1);
ALTER TABLE pe EXCHANGE PARTITION p12 WITH TABLE x;                      -- 1737
ALTER TABLE pe EXCHANGE PARTITION p12 WITH TABLE x WITHOUT VALIDATION;
CHECK TABLE pe;
```

---

## 9. Checklist

- [ ] Truy vấn nóng nào cũng prune được, đã xác nhận bằng `EXPLAIN`.
- [ ] Đã rà mọi unique key và chấp nhận phần ràng buộc bị đổi.
- [ ] Không cần foreign key, `FULLTEXT`, spatial.
- [ ] Job tạo partition tương lai có cảnh báo khi hỏng.
- [ ] `pmax` được giám sát là rỗng.
- [ ] Thao tác partition có `lock_wait_timeout` ngắn.
- [ ] Exchange dùng validation; nếu bỏ thì có `CHECK TABLE` hoặc đối soát.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Thay đổi ở 26.10 | S2 |
| Giới hạn: 8 192, foreign key, fulltext, spatial, biểu thức, exchange sau `INSTANT` | S3 |
| Hàm được phép và hàm hỗ trợ pruning | S4 |
| Điều kiện pruning | S5 |
| `NULL` | S6 |
| Luật unique key | S7 (lý do "không có index toàn cục" là giải thích của bài) |
| `ALGORITHM`/`LOCK` từng thao tác | S8 |
| Exchange | S9 |

### Danh mục

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://dev.mysql.com/doc/relnotes/mysql/26.10/en/news-26-10-0.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/partitioning-limitations.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/partitioning-limitations-functions.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/partitioning-pruning.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/partitioning-handling-nulls.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/partitioning-limitations-partitioning-keys-unique-keys.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/partitioning-management-exchange.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46; số đo một đến hai lần trên máy ảo 2 vCPU. (2) ◇ chưa kiểm chứng: mã nhúng thời gian để giữ unique; dùng công cụ online schema change để tách `pmax`; tính chất DDL của `DROP`/`TRUNCATE` (commit ngầm, trigger, CDC). Khung job ở 5.4 ghép từ các lệnh đã chạy riêng lẻ, chưa chạy nguyên khối. (3) Trang tài liệu về khoá theo partition (partition lock pruning) không đọc được trong đợt này nên bài không bàn. (4) So sánh PostgreSQL dựa trên bài REL-PG-22 của series, không mở lại nguồn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|REL-PG-22 PostgreSQL: declarative partitioning]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
