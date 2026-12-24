---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, mysql, innodb, relational, locking, gap-lock, next-key-lock, deadlock, phantom, metadata-lock, online-ddl, learning]
aliases: [InnoDB locking, gap lock, next-key lock, insert intention lock, InnoDB deadlock, data_locks, metadata lock, MDL, online DDL MySQL]
---

# REL-MY-03 — Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock

> **Bài này dành cho ai?** Bạn quen mô hình khoá của PostgreSQL (khoá hàng nằm trong tuple, không có khoá khoảng, REPEATABLE READ là snapshot isolation) và cần hiểu vì sao cùng một câu `UPDATE` ở MySQL lại khoá nhiều hơn bạn nghĩ, vì sao hai lệnh `INSERT` không đụng nhau vẫn deadlock, và vì sao một lệnh `ALTER TABLE` "tức thời" làm đứng cả bảng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational (xem [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Dựa trên [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] (clustered index, secondary index, supremum) và [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] (read view, snapshot).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. InnoDB khoá "hàng" hay khoá cái gì? Câu `UPDATE` không dùng được index thì khoá bao nhiêu?
> 2. Gap lock chặn điều gì, và vì sao hai transaction cùng giữ được gap lock trên một khoảng?
> 3. REPEATABLE READ của InnoDB chặn phantom bằng hai cơ chế nào, và trong tình huống nào phantom vẫn lọt?
> 4. Hai phiên mỗi phiên chạy "`SELECT … FOR UPDATE` không thấy hàng rồi `INSERT`" trên hai khoá khác nhau. Vì sao deadlock?
> 5. Đọc phần `LATEST DETECTED DEADLOCK` và bảng `performance_schema.data_locks` thế nào?
> 6. Vì sao `ALTER TABLE … ALGORITHM=INSTANT` vẫn có thể làm mọi truy vấn lên bảng xếp hàng chờ?

> [!summary] TL;DR (8 dòng)
> 1. InnoDB khoá **record của index**, không khoá "hàng" trừu tượng. Câu lệnh khoá **mọi record nó quét qua**, không chỉ những hàng khớp `WHERE`.
> 2. Ba dạng khoá record: **record lock** (chỉ record), **gap lock** (khoảng trước record, chỉ chặn `INSERT`), **next-key lock** (cả hai). `INSERT` xin **insert intention lock** trên khoảng.
> 3. Gap lock **không xung đột với nhau**: S hay X đều như nhau, nhiều transaction cùng giữ được. Chúng chỉ xung đột với insert intention.
> 4. Truy vấn qua secondary index khoá ở **hai nơi**: entry trong secondary index (kèm khoảng) và record trong clustered index.
> 5. REPEATABLE READ chặn phantom cho `SELECT` thường bằng **snapshot**, cho locking read/DML bằng **next-key lock**. Trộn hai kiểu đọc trong một transaction thì phantom lọt.
> 6. READ COMMITTED bỏ gap lock (trừ kiểm tra khoá ngoại và trùng khoá) và nhả khoá của hàng không khớp: ít chờ, ít deadlock hơn, đổi lại có phantom.
> 7. Deadlock được phát hiện tức thời bằng đồ thị chờ; nạn nhân là transaction sửa ít hàng hơn. Lock wait timeout mặc định 50 giây là cơ chế khác.
> 8. **Metadata lock** giữ tới hết transaction. Một yêu cầu MDL exclusive đang chờ chặn mọi yêu cầu đến sau: transaction mở lâu + DDL = bảng đứng.

---

## 0. Ẩn dụ: giá sách có đánh số

Một giá sách xếp theo mã số. Muốn giữ chỗ, bạn không khoá "nội dung" mà khoá **vị trí trên giá**.

| Ở giá sách | Trong InnoDB |
|---|---|
| Kẹp thẻ đỏ vào một cuốn: không ai được lấy hay sửa cuốn đó | Record lock |
| Chăng dây giữa cuốn 20 và cuốn 30: không ai được nhét sách mới vào khe đó | Gap lock |
| Vừa kẹp thẻ vào cuốn 30 vừa chăng dây phía trước nó | Next-key lock |
| Nhiều người cùng chăng dây ở một khe, không ai phiền ai | Gap lock tương thích với nhau |
| Người cầm sách mới đứng chờ trước khe đang bị chăng dây | Insert intention lock ở trạng thái chờ |
| Mỗi giá có thêm bảng tra theo tác giả, cũng xếp có thứ tự; giữ chỗ theo tác giả là chăng dây trên bảng tra **và** kẹp thẻ trên giá chính | Khoá ở secondary index + clustered index |
| Biển "đang kê lại giá, tạm ngưng" treo ở đầu giá | Metadata lock exclusive |

---

## 1. Phiên bản và môi trường lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Dòng LTS hiện hành: 9.7 (9.7.4) và 8.4 (8.4.13); Innovation mới nhất: 26.10. [M1][M3] Bài viết theo tài liệu **8.4**. Toàn bộ kết quả khoá trong bài lấy từ lab trên **8.0.46** (Ubuntu 24.04), isolation mặc định REPEATABLE READ, đọc qua `performance_schema.data_locks` (bảng này có từ 8.0). Tôi không chạy lại trên 8.4/9.7.

Bảng dùng xuyên suốt:

```sql
CREATE TABLE orders (
  id INT PRIMARY KEY, customer_id INT NOT NULL, status VARCHAR(10) NOT NULL, amount INT NOT NULL,
  KEY ix_cust(customer_id), KEY ix_status(status)) ENGINE=InnoDB;
INSERT INTO orders VALUES (10,100,'NEW',5),(20,100,'PAID',7),(30,200,'NEW',9),(40,300,'NEW',1),(50,300,'DONE',2);
```

---

## 2. Hệ thống khoá: từ bảng xuống record

### 2.1 Khoá ý định ở mức bảng

Trước khi khoá S một hàng, transaction phải có khoá **IS** trên bảng; trước khi khoá X một hàng, phải có **IX**. [L1] Khoá ý định không chặn ai ở mức hàng; chúng tồn tại để một yêu cầu khoá **cả bảng** biết ngay có ai đang giữ hàng bên trong hay không mà không phải dò từng hàng. Ma trận [L1]:

| Đang giữ ↓ / Xin → | X | IX | S | IS |
|---|---|---|---|---|
| **X** | ✗ | ✗ | ✗ | ✗ |
| **IX** | ✗ | ✓ | ✗ | ✓ |
| **S** | ✗ | ✗ | ✓ | ✓ |
| **IS** | ✗ | ✓ | ✓ | ✓ |

Trong mọi kết quả lab bên dưới, dòng đầu tiên luôn là `TABLE IX GRANTED`.

### 2.2 Bốn dạng khoá record

![[Database-Mastery/assets/dbm-rel-my-03-record-gap-next-key.svg]]

- **Record lock**: khoá trên một record của index. Luôn là record của index, kể cả khi bảng không khai báo index nào: khi đó InnoDB khoá trên clustered index ẩn. [L1]
- **Gap lock**: khoá trên khoảng giữa hai record, hoặc trước record đầu, hoặc sau record cuối. Tài liệu gọi nó là "purely inhibitive": mục đích duy nhất là ngăn chèn vào khoảng. [L1]
- **Next-key lock**: record lock cộng gap lock trên khoảng **ngay trước** record đó. Với index có giá trị 10, 11, 13, 20, các khoảng next-key là (−∞, 10], (10, 11], (11, 13], (13, 20], (20, +∞); khoảng cuối cùng được gắn vào record giả **supremum**. [L1]
- **Insert intention lock**: một dạng gap lock do `INSERT` đặt trước khi chèn. Hai transaction chèn vào cùng một khoảng ở hai vị trí khác nhau không chặn nhau. [L1]

Tính chất quan trọng nhất và ít trực giác nhất: **gap lock không xung đột với gap lock**. Gap lock shared và exclusive làm cùng một việc; nhiều transaction có thể cùng giữ gap lock "xung đột" trên một khoảng. [L1] Gap lock chỉ xung đột với insert intention đến **sau**.

Cách `data_locks` gọi tên (đối chiếu với lab):

| `LOCK_MODE` | Nghĩa |
|---|---|
| `X,REC_NOT_GAP` | Chỉ record |
| `X,GAP` | Chỉ khoảng trước record ghi ở `LOCK_DATA` |
| `X` (không hậu tố) | Next-key: khoảng trước + record |
| `X,GAP,INSERT_INTENTION` | `INSERT` đang xin vào khoảng |
| `S…` | Các dạng tương ứng ở chế độ shared |

### 2.3 Khoá nằm ở đâu

Khoá không được ghi vào record trên đĩa (khác PostgreSQL, nơi `xmax` của tuple mang thông tin khoá hàng ◇). Chúng nằm trong bộ nhớ, tổ chức theo cặp (transaction, page) với một bitmap mỗi bit ứng với một `heap_no` trong page. ◇ Dòng `RECORD LOCKS space id 13 page no 4 n bits 80` trong output của InnoDB phản ánh đúng cấu trúc đó: một khối khoá cho page 4, bitmap 80 bit.

Một hệ quả tôi quan sát được: `INSERT` chưa commit **không tạo** bản ghi khoá nào trên record mới. `data_locks` chỉ có `TABLE IX`. Chỉ khi phiên khác cố khoá đúng hàng đó, InnoDB mới chuyển **khoá ngầm** (suy ra từ `DB_TRX_ID` của record thuộc một transaction còn sống) thành khoá tường minh `X,REC_NOT_GAP` đứng tên transaction đã chèn, rồi cho phiên kia chờ. Tài liệu mô tả `INSERT` đặt khoá exclusive trên record được chèn, không phải next-key. [L2]

---

## 3. Câu lệnh nào đặt khoá gì

Quy tắc nền [L2]:

1. Locking read, `UPDATE`, `DELETE` đặt khoá trên **mọi record của index mà nó quét qua**, bất kể hàng có bị `WHERE` loại hay không. InnoDB không nhớ điều kiện `WHERE`, chỉ biết dải index đã quét.
2. Ở REPEATABLE READ các khoá này thường là **next-key**.
3. Ngoại lệ: tra **một** hàng bằng điều kiện đầy đủ trên index **unique** chỉ cần record lock.
4. Nếu câu lệnh dùng secondary index và khoá là exclusive, InnoDB lấy cả record tương ứng trong clustered index và khoá nó.
5. Không có index phù hợp → quét toàn bảng → **mọi hàng bị khoá**.

Kết quả lab (REPEATABLE READ), mỗi dòng là một câu lệnh trong transaction riêng:

| Câu lệnh | Khoá trên PRIMARY (ngoài `TABLE IX`) |
|---|---|
| `SELECT … WHERE id = 20 FOR UPDATE` | `X,REC_NOT_GAP` trên 20 |
| `SELECT … WHERE id = 25 FOR UPDATE` (không có hàng) | `X,GAP` trên 30, tức khoảng (20, 30) |
| `SELECT … WHERE id BETWEEN 20 AND 30 FOR UPDATE` | `X,REC_NOT_GAP` trên 20; `X` trên 30 |
| `SELECT … WHERE id > 40 FOR UPDATE` | `X` trên 50; `X` trên `supremum pseudo-record` |
| `UPDATE … WHERE amount = 9` (không có index trên `amount`) | `X` trên 10, 20, 30, 40, 50 **và** supremum |

Dòng 2 đáng chú ý: hỏi một khoá **không tồn tại** vẫn để lại khoá, và nó chặn mọi lệnh chèn vào khoảng (20, 30), không riêng id 25.

Các lệnh khác [L2]:

- `INSERT`: insert intention trên khoảng, rồi record lock exclusive trên hàng mới. Nếu gặp **trùng khoá**, nó xin khoá **shared** trên record trùng (nguồn của một kiểu deadlock, mục 7.4).
- `INSERT … ON DUPLICATE KEY UPDATE`: khi trùng thì xin khoá **exclusive** thay vì shared; record lock nếu trùng khoá chính, next-key nếu trùng index unique phụ.
- `INSERT INTO t SELECT … FROM s`: ở REPEATABLE READ đặt next-key **shared** trên các hàng đọc từ `s`; ở READ COMMITTED đọc `s` bằng consistent read không khoá.
- Kiểm tra khoá ngoại: khoá shared mức record trên các hàng được kiểm tra, kể cả khi ràng buộc thất bại.

---

## 4. Khoá qua secondary index

![[Database-Mastery/assets/dbm-rel-my-03-secondary-index-locks.svg]]

`SELECT * FROM orders WHERE customer_id = 200 FOR UPDATE` cho kết quả lab:

```
orders  ix_cust   RECORD  X               GRANTED  200, 30     -- next-key trên entry (200,30)
orders  ix_cust   RECORD  X,GAP           GRANTED  300, 40     -- khoảng trước entry kế tiếp
orders  PRIMARY   RECORD  X,REC_NOT_GAP   GRANTED  30          -- hàng thật
```

Vì index không unique, InnoDB phải chặn mọi khả năng xuất hiện thêm entry `customer_id = 200`: nó khoá khoảng **trước** `(200, 30)` (phần gap của next-key) và khoảng **sau** nó (gap lock trên entry kế tiếp `(300, 40)`).

Biên của các khoảng tính theo **cả cặp** (cột index, khoá chính), vì đó là thứ tự thật của entry trong secondary index. Phiên B thử chèn trong lúc A giữ khoá:

| Hàng B chèn | Vị trí trong `ix_cust` | Kết quả |
|---|---|---|
| `(25, customer 150)` | giữa (100,20) và (200,30) | chờ |
| `(35, customer 250)` | giữa (200,30) và (300,40) | chờ |
| `(36, customer 300)` | (300,36) đứng **trước** (300,40) | **chờ** |
| `(45, customer 300)` | (300,45) đứng sau (300,40) | được |
| `(26, customer 100)` | (100,26) đứng **sau** (100,20) | **chờ** |
| `(15, customer 100)` | (100,15) đứng trước (100,20) | được |
| `UPDATE … WHERE id = 30` | record lock ở PRIMARY | chờ |

Hai dòng in đậm là chỗ gây ngạc nhiên trong thực tế: khoá "khách hàng 200" làm kẹt một phần lệnh chèn của khách hàng 100 và 300, tuỳ id của chúng.

---

## 5. REPEATABLE READ và phantom

### 5.1 Hai cơ chế, không phải một

*Phantom* là khi cùng một truy vấn theo điều kiện, chạy hai lần trong một transaction, trả về tập hàng khác nhau vì transaction khác đã chèn hàng mới khớp điều kiện.

InnoDB chặn phantom bằng hai cơ chế độc lập, tuỳ kiểu đọc:

| Kiểu đọc | Cơ chế | Nguồn |
|---|---|---|
| `SELECT` thường (consistent read) | Snapshot: hàng chèn sau khi chụp không nhìn thấy | [R9] |
| `SELECT … FOR UPDATE/SHARE`, `UPDATE`, `DELETE` | Next-key lock: hàng mới **không chèn được** vào dải đã quét | [L1][L3] |

Tài liệu khẳng định next-key locking ở REPEATABLE READ ngăn phantom cho các lượt tìm kiếm và quét index. [L1]

### 5.2 Khi nào phantom vẫn lọt

Snapshot chỉ áp dụng cho `SELECT` thường. DML đọc bản mới nhất đã commit; và sau khi transaction của bạn sửa một hàng, chính nó nhìn thấy hàng đó. [R9] Tài liệu cảnh báo không nên trộn câu lệnh khoá với `SELECT` thường trong một transaction REPEATABLE READ, vì hai kiểu đọc nhìn hai trạng thái khác nhau của database. [L3]

Lab (đã chạy), phiên A ở REPEATABLE READ:

| Bước | Lệnh | Kết quả |
|---|---|---|
| 1 | A: `SELECT COUNT(*) … WHERE customer_id = 300` | 2 |
| 2 | B: `INSERT (60, 300, …)` rồi commit | thành công (A chưa giữ khoá nào) |
| 3 | A: `SELECT COUNT(*) …` | 2 (snapshot) |
| 4 | A: `SELECT COUNT(*) … FOR SHARE` | **3** (locking read đọc bản mới nhất) |
| 5 | A: `SELECT COUNT(*) …` | 2 |
| 6 | A: `UPDATE … WHERE customer_id = 300` | **3 hàng** bị sửa |
| 7 | A: `SELECT id, amount …` | **3 hàng**: 40, 50 và **60** |

Bước 7 là phantom theo đúng nghĩa: cùng một `SELECT` thường, cùng transaction, lần này thấy thêm hàng 60, vì hàng đó giờ mang `DB_TRX_ID` của chính A.

Ngược lại, nếu A mở đầu bằng `SELECT … WHERE customer_id = 300 FOR UPDATE`, lệnh chèn của B ở bước 2 **bị chặn** (lab: lock wait timeout). Đó mới là cách dùng đúng khi logic nghiệp vụ dựa trên "không có hàng nào khác khớp điều kiện".

### 5.3 So với PostgreSQL và READ COMMITTED

- PostgreSQL REPEATABLE READ là snapshot isolation cho **cả** DML: `UPDATE` gặp hàng đã bị transaction khác sửa sau snapshot thì báo lỗi serialization và phải thử lại; không có gap lock. ◇ InnoDB chọn hướng khác: DML luôn làm việc trên bản mới nhất và dùng khoá để tuần tự hoá.
- **READ COMMITTED** của InnoDB [L3]: chỉ khoá record, **không khoá khoảng** (trừ kiểm tra khoá ngoại và trùng khoá); khoá trên các hàng không khớp `WHERE` được nhả ngay sau khi đánh giá điều kiện; `UPDATE` gặp hàng đang bị khoá thì dùng *semi-consistent read*: đọc bản đã commit mới nhất để xem hàng có khớp `WHERE` không, khớp mới chờ khoá. Chỉ hỗ trợ binlog dạng ROW.

Lab cùng hai câu lệnh ở READ COMMITTED:

| Câu lệnh | REPEATABLE READ | READ COMMITTED |
|---|---|---|
| `UPDATE … WHERE amount = 9` (không index) | `X` trên cả 5 hàng + supremum | chỉ `X,REC_NOT_GAP` trên 30 |
| `SELECT … WHERE customer_id = 200 FOR UPDATE` | next-key (200,30) + gap (300,40) + record 30 | `X,REC_NOT_GAP` trên (200,30) và trên 30 |

---

## 6. Deadlock: phát hiện và đọc báo cáo

### 6.1 Cơ chế

- Mặc định bật (`innodb_deadlock_detect = ON`). Khi một transaction sắp phải chờ, InnoDB kiểm tra đồ thị chờ; có chu trình thì rollback **toàn bộ** một transaction để phá vòng. Nạn nhân được chọn theo hướng "transaction nhỏ", kích thước tính bằng số hàng đã chèn, sửa, xoá. [L4]
- Nếu danh sách chờ phải duyệt vượt **200 transaction**, hoặc phải xem hơn 1 000 000 khoá, InnoDB coi như deadlock và rollback transaction đang kiểm tra; báo cáo khi đó ghi `TOO DEEP OR LONG SEARCH IN THE LOCK TABLE WAITS-FOR GRAPH`. [L4]
- InnoDB không thấy được deadlock dính tới khoá bảng của `LOCK TABLES` (trừ khi `innodb_table_locks=1` và `autocommit=0`) hay khoá của engine khác; các ca đó chỉ được giải bằng `innodb_lock_wait_timeout` (mặc định 50 giây). [L4]
- Trên hệ thống đồng thời rất cao, khi rất nhiều luồng chờ cùng một khoá, chính việc dò deadlock gây chậm; tài liệu nêu lựa chọn tắt dò và dựa vào timeout. [L4]

Hai mã lỗi cần phân biệt: **1213** (deadlock: transaction đã bị rollback hết) và **1205** (lock wait timeout). Cả hai đều kèm lời nhắn khởi động lại transaction.

### 6.2 Đọc `LATEST DETECTED DEADLOCK`

Báo cáo thật từ lab (deadlock hai transaction cập nhật hai hàng theo thứ tự ngược nhau), đã lược bớt:

```
*** (1) TRANSACTION:
TRANSACTION 34660, ACTIVE 0 sec starting index read
update orders set amount=amount+1 where id=20
*** (1) HOLDS THE LOCK(S):
RECORD LOCKS space id 13 page no 4 n bits 80 index PRIMARY of table `lab`.`orders`
  trx id 34660 lock_mode X locks rec but not gap
*** (1) WAITING FOR THIS LOCK TO BE GRANTED:
RECORD LOCKS space id 13 page no 4 n bits 80 index PRIMARY of table `lab`.`orders`
  trx id 34660 lock_mode X locks rec but not gap waiting
*** (2) TRANSACTION:
TRANSACTION 34661, ACTIVE 0 sec starting index read
update orders set amount=amount+1 where id=10
*** (2) HOLDS THE LOCK(S): …
*** (2) WAITING FOR THIS LOCK TO BE GRANTED: …
*** WE ROLL BACK TRANSACTION (2)
```

Cách đọc:

1. Mỗi transaction có **câu lệnh đang chạy lúc deadlock**. Câu lệnh đã lấy khoá đang giữ thì **không** được in; phải suy từ code.
2. `index … of table …` cho biết khoá ở index nào. Deadlock trên secondary index thường là dấu hiệu hai đường truy cập khác nhau tới cùng dữ liệu.
3. Cụm mô tả: `locks rec but not gap` = record lock; `locks gap before rec` = gap lock; không có cụm nào = next-key; thêm `insert intention` = lệnh chèn; `waiting` = đang chờ. [L1]
4. Sau mỗi khối là dump của record bị khoá (đã lược ở trên), cho biết chính xác hàng nào.
5. Chỉ có deadlock **gần nhất**. Bật `innodb_print_all_deadlocks` để ghi mọi deadlock vào error log.

---

## 7. Những vấn đề hóc búa

![[Database-Mastery/assets/dbm-rel-my-03-deadlock-mdl.svg]]

### 7.1 `UPDATE` thiếu index khoá cả bảng

**Hiện tượng.** Một lệnh `UPDATE … WHERE cột_không_index = ?` chỉ sửa một hàng nhưng mọi lệnh ghi khác lên bảng đều chờ.

**Cơ chế.** Quy tắc 1 và 5 ở mục 3: InnoDB khoá mọi record nó quét, và không có index thì quét hết. Ở REPEATABLE READ các khoá đó là next-key và được giữ tới hết transaction, kể cả khoảng sau hàng cuối (supremum), nên cả `INSERT` cũng bị chặn. [L2]

**Giới hạn của engine.** InnoDB không có khoá theo vị từ cho B-tree (chỉ có cho index không gian [L1]); nó chỉ biết khoá dải index.

**Đo** (đã chạy): trên bảng 5 hàng, `UPDATE orders SET amount = amount + 1 WHERE amount = 9` để lại 6 khoá record: `X` trên 10, 20, 30, 40, 50 và supremum. Cùng lệnh ở READ COMMITTED: một khoá `X,REC_NOT_GAP` trên hàng 30. Nếu chạy ngay sau khi vừa xoá hàng, bạn có thể thấy thêm khoá: record đã delete-mark mà purge chưa dọn vẫn nằm trong index và vẫn bị quét.

**Xử lý.** Mọi `UPDATE`/`DELETE` trong đường nóng phải có index cho điều kiện lọc; kiểm tra bằng `EXPLAIN` (cột `rows` là số record sẽ bị khoá, xấp xỉ). Nếu không thể thêm index, cân nhắc READ COMMITTED cho transaction đó.

### 7.2 Gap lock chặn những lệnh chèn "không liên quan"

**Hiện tượng.** Khoá các đơn của khách hàng 200 làm một số lệnh chèn đơn của khách hàng 100 và 300 bị treo, lúc được lúc không.

**Cơ chế.** Mục 4: khoảng bị khoá là khoảng giữa hai entry kề nhau trong secondary index, tính theo cặp (giá trị, khoá chính). Bảng càng thưa quanh giá trị được khoá, khoảng càng rộng; khoá giá trị lớn nhất còn kéo theo cả khoảng tới supremum.

**Đo.** Bảng ở mục 4 là kết quả lab. Xem khoá hiện có và ai chờ ai:

```sql
SELECT engine_transaction_id, index_name, lock_type, lock_mode, lock_status, lock_data
  FROM performance_schema.data_locks WHERE object_name = 'orders';
SELECT * FROM performance_schema.data_lock_waits;
```

**Xử lý.** Thu hẹp dải quét bằng index sát với điều kiện; khoá theo khoá chính khi có thể (tra một hàng qua index unique không sinh gap lock); với hàng đợi công việc, dùng `SKIP LOCKED` ◇; chấp nhận READ COMMITTED nếu nghiệp vụ không dựa vào việc chặn phantom.

### 7.3 Deadlock "kiểm tra rồi chèn"

**Hiện tượng.** Mẫu code "khoá hàng theo khoá; nếu chưa có thì chèn" deadlock dưới tải, dù hai phiên xử lý hai khoá **khác nhau**.

**Cơ chế.** `SELECT … WHERE id = 25 FOR UPDATE` trên hàng không tồn tại đặt `X,GAP` trên khoảng (20, 30). Phiên kia làm tương tự với id 26 và **cũng được cấp** gap lock trên cùng khoảng, vì gap lock không chặn nhau. Tới bước `INSERT`, mỗi phiên xin insert intention và bị gap lock của phiên kia chặn: vòng chờ.

**Đo** (đã chạy). `data_locks` trước khi chèn: hai transaction, mỗi cái một dòng `X,GAP GRANTED` trên `LOCK_DATA = 30`. Phiên A chèn thì chờ; phiên B chèn thì nhận ngay lỗi 1213. Báo cáo deadlock ghi cả hai cùng `HOLDS … lock_mode X locks gap before rec` và cùng `WAITING … lock_mode X locks gap before rec insert intention waiting`.

**Xử lý.** Bỏ bước kiểm tra: `INSERT` thẳng và xử lý lỗi trùng khoá, hoặc `INSERT … ON DUPLICATE KEY UPDATE`. Nếu phải kiểm tra trước, chạy ở READ COMMITTED (không có gap lock cho lượt tìm kiếm). Và luôn có vòng thử lại cho lỗi 1213.

### 7.4 Deadlock do khoá shared khi trùng khoá

**Hiện tượng.** Ba phiên cùng chèn một khoá; phiên đầu rollback; một trong hai phiên còn lại nhận deadlock thay vì thành công bình thường.

**Cơ chế.** Phiên 1 giữ khoá X trên hàng mới. Phiên 2 và 3 gặp trùng khoá nên xin khoá **shared** trên record đó và chờ. Khi phiên 1 rollback, cả hai được cấp khoá shared; mỗi phiên sau đó cần khoá exclusive để chèn, nhưng bị khoá shared của phiên kia chặn. [L2]

**Đo** (đã chạy): trong lúc chờ, `data_locks` có một dòng `X,REC_NOT_GAP GRANTED` (phiên 1) và hai dòng `S,REC_NOT_GAP WAITING` trên cùng `LOCK_DATA = 70`. Sau khi phiên 1 rollback: phiên 3 thành công, phiên 2 nhận lỗi 1213; báo cáo ghi cả hai `HOLDS … lock mode S` và `WAITING … lock_mode X insert intention waiting`.

**Xử lý.** Coi 1213 là lỗi **bình thường** của đường chèn có khả năng trùng khoá; thử lại. `ON DUPLICATE KEY UPDATE` xin khoá exclusive ngay từ đầu nên tránh được bước nâng cấp S → X. [L2]

### 7.5 Thứ tự khoá ngược nhau

**Hiện tượng.** Hai transaction cập nhật cùng tập hàng theo thứ tự khác nhau.

**Cơ chế.** Kinh điển: A giữ hàng 10 chờ hàng 20, B giữ hàng 20 chờ hàng 10. Biến thể khó thấy hơn ở InnoDB: một câu lệnh đi qua **secondary index rồi mới tới clustered index**, câu lệnh kia sửa theo khoá chính và phải cập nhật secondary index; hai câu lệnh lấy cùng hai khoá theo thứ tự ngược nhau dù mỗi câu chỉ đụng một hàng. ◇ (Tôi không tái hiện biến thể này trong lab.)

**Đo** (đã chạy, biến thể kinh điển): lỗi 1213 đến sau 0,00 giây kể từ lúc lệnh thứ hai tạo ra vòng chờ; transaction kia tiếp tục ngay. Báo cáo ở mục 6.2.

**Xử lý.** Sắp xếp theo khoá chính trước khi khoá nhiều hàng; giữ transaction ngắn; thống nhất đường truy cập (cùng index) cho các câu lệnh sửa cùng dữ liệu.

### 7.6 Metadata lock: bảng đứng vì một phiên quên commit

**Hiện tượng.** Chạy một lệnh `ALTER TABLE` lẽ ra tức thời; lệnh treo, và mọi truy vấn lên bảng, kể cả `SELECT`, treo theo.

**Cơ chế.** Metadata lock (MDL) bảo vệ định nghĩa bảng. Mọi câu lệnh lấy MDL shared trên bảng nó dùng và **giữ tới hết transaction**, không phải hết câu lệnh, để không ai đổi được cấu trúc bảng giữa chừng một transaction. [L5] DDL cần MDL exclusive ở đầu hoặc cuối, dù rất ngắn. [L6] Hai điều kết hợp:

1. `ALTER` phải chờ mọi transaction đang giữ MDL shared kết thúc, kể cả một phiên chỉ `SELECT` rồi để đó. [L6]
2. Yêu cầu ghi đang chờ có **ưu tiên cao hơn** yêu cầu đọc [L5], và tài liệu online DDL nói thẳng: yêu cầu MDL exclusive đang chờ chặn các transaction đến sau trên bảng đó. [L6]

**Đo** (đã chạy). Phiên 1: `BEGIN; SELECT COUNT(*) FROM orders;` rồi để yên. Phiên 2: `ALTER TABLE orders ADD COLUMN note VARCHAR(20), ALGORITHM=INSTANT`. Phiên 3: `SELECT COUNT(*) FROM orders`.

```
processlist:  ALTER …                 State: Waiting for table metadata lock
              select count(*) …       State: Waiting for table metadata lock
metadata_locks (object_name = 'orders'):
  phiên 1   SHARED_READ         TRANSACTION   GRANTED
  phiên 2   SHARED_UPGRADABLE   TRANSACTION   GRANTED
  phiên 2   EXCLUSIVE           TRANSACTION   PENDING
  phiên 3   SHARED_READ         TRANSACTION   PENDING
```

`ALTER` chờ 2,43 giây và `SELECT` của phiên 3 chờ 1,73 giây; cả hai xong ngay khi phiên 1 commit.

**Xử lý.** Trước khi chạy DDL: tìm transaction mở lâu trong `information_schema.INNODB_TRX`. Trong phiên chạy DDL: đặt `lock_wait_timeout` nhỏ (vài giây) và thử lại, để nếu không lấy được MDL thì DDL **rút lui** thay vì đứng chắn cả hàng. Về phía ứng dụng: không giữ transaction mở khi không làm gì.

### 7.7 Online DDL: "online" tới mức nào

**Hiện tượng.** Cùng là `ALTER TABLE`, có lệnh xong trong vài mili-giây, có lệnh chạy hàng giờ, có lệnh chặn ghi.

**Cơ chế.** Ba thuật toán [L6][L7]:

- **INSTANT**: chỉ sửa metadata trong data dictionary; dữ liệu bảng không đổi; cho phép DML đồng thời; MDL exclusive chỉ có thể bị lấy rất ngắn.
- **INPLACE**: làm việc bên trong engine, tránh sao chép bảng theo kiểu cũ; có thể vẫn **dựng lại bảng**; thường cho phép DML đồng thời.
- **COPY**: tạo bảng mới, chép từng hàng, chặn ghi.

| Thao tác | Instant | In place | Dựng lại bảng | DML đồng thời |
|---|---|---|---|---|
| Thêm cột | có* | có | không* | có* |
| Xoá cột | có* | có | có | có |
| Đổi tên cột | có* | có | không | có* |
| Đổi kiểu dữ liệu cột | không | **không** | có | **không** |
| Nới rộng `VARCHAR` | không | có | không | có |
| Thêm secondary index | không | có | không | có |
| Thêm khoá chính | không | có* | có* | có |
| Xoá index | không | có | không | có |

(Theo bảng trong tài liệu 8.4; dấu * là "có điều kiện", tài liệu có chú thích riêng cho từng ô. [L7])

Giới hạn của INSTANT thêm/xoá cột [L7]: mỗi lần làm tăng `TOTAL_ROW_VERSIONS` của bảng; trần là **64** ở 8.4 (tài liệu ghi 255 từ 9.1.0); chạm trần thì phải dựng lại bảng. Không dùng được với `ROW_FORMAT=COMPRESSED`, bảng có index `FULLTEXT`, bảng tạm.

**Đo** (đã chạy, bảng 200 000 hàng): thêm cột `ALGORITHM=INSTANT` mất 0,028 giây; thêm secondary index `ALGORITHM=INPLACE, LOCK=NONE` mất 0,57 giây; đổi kiểu cột với `ALGORITHM=INPLACE` bị từ chối với lỗi 1846 và gợi ý dùng `COPY`. Sau một lần thêm cột instant, `TOTAL_ROW_VERSIONS` của bảng là 1.

**Xử lý.** Luôn ghi tường minh `ALGORITHM=` và `LOCK=` trong lệnh DDL: nếu thao tác không làm được theo cách bạn mong, lệnh **báo lỗi** thay vì lặng lẽ chuyển sang cách đắt hơn. [L6] Và dù thuật toán nào, bài toán MDL ở 7.6 vẫn nguyên.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật
> Mọi kết quả ở mục 2–7 lấy từ MySQL **8.0.46**, isolation mặc định REPEATABLE READ, ngày 2026-12-23, bằng một script Python (PyMySQL) mở ba kết nối và đọc `performance_schema.data_locks` sau mỗi bước. Biến thể secondary-index của deadlock thứ tự ngược (7.5) và ảnh hưởng của dò deadlock ở đồng thời rất cao **chưa** được chạy.

Quan sát khoá của một câu lệnh:

```sql
BEGIN;
SELECT * FROM orders WHERE customer_id = 200 FOR UPDATE;
SELECT index_name, lock_type, lock_mode, lock_status, lock_data
  FROM performance_schema.data_locks WHERE object_name = 'orders';
ROLLBACK;
```

Phantom do trộn kiểu đọc (hai cửa sổ): làm đúng bảy bước ở mục 5.2.

Deadlock "kiểm tra rồi chèn":

```sql
-- A                                         -- B
BEGIN;                                       BEGIN;
SELECT * FROM orders WHERE id=25 FOR UPDATE;
                                             SELECT * FROM orders WHERE id=26 FOR UPDATE;
INSERT INTO orders VALUES (25,150,'NEW',1);  -- A chờ
                                             INSERT INTO orders VALUES (26,150,'NEW',1);  -- ERROR 1213
SHOW ENGINE INNODB STATUS\G                  -- phần LATEST DETECTED DEADLOCK
```

Hàng đợi MDL (ba cửa sổ):

```sql
-- 1: BEGIN; SELECT COUNT(*) FROM orders;
-- 2: ALTER TABLE orders ADD COLUMN note VARCHAR(20), ALGORITHM=INSTANT;
-- 3: SELECT COUNT(*) FROM orders;
SELECT object_name, lock_type, lock_duration, lock_status
  FROM performance_schema.metadata_locks WHERE object_name = 'orders';
-- 1: COMMIT;
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "InnoDB khoá theo hàng nên chỉ hàng khớp `WHERE` bị khoá?"
> Nó khoá mọi record của index mà câu lệnh **quét qua**. Không có index phù hợp thì đó là cả bảng. [L2]

> [!question]- "Gap lock X chặn gap lock X khác?"
> Không. Gap lock không xung đột với nhau, bất kể S hay X; chúng chỉ chặn lệnh chèn vào khoảng. [L1]

> [!question]- "`SELECT … FOR UPDATE` không trả về hàng nào thì không khoá gì?"
> Ở REPEATABLE READ nó để lại gap lock trên khoảng chứa giá trị được tìm. (Lab: `X,GAP` trên 30 khi tìm id 25.)

> [!question]- "REPEATABLE READ của InnoDB loại bỏ hoàn toàn phantom?"
> Chỉ khi transaction dùng nhất quán một kiểu đọc. Sau khi DML của chính transaction chạm vào hàng mới do transaction khác commit, `SELECT` thường sẽ thấy hàng đó. [R9][L3]

> [!question]- "Deadlock nghĩa là code sai?"
> Không hẳn. Một số deadlock (7.3, 7.4) xuất hiện từ các câu lệnh hợp lệ. Ứng dụng phải thử lại khi gặp 1213; tài liệu cũng nói READ COMMITTED chỉ giảm chứ không loại trừ deadlock. [L3]

> [!question]- "`ALGORITHM=INSTANT` thì không bao giờ chặn ai?"
> Bản thân thao tác rất ngắn, nhưng nó vẫn phải lấy MDL; nếu có transaction mở lâu trên bảng, nó chờ và chặn mọi truy vấn đến sau. [L6]

> [!question]- "Khoá hàng được ghi vào hàng như ở PostgreSQL?"
> Khoá của InnoDB nằm trong bộ nhớ, theo page và `heap_no`. Hàng vừa chèn chưa commit còn không có bản ghi khoá nào cho tới khi có phiên khác tranh chấp. ◇ (Quan sát trong lab; cấu trúc bộ nhớ là kiến thức nền.)

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Index có các giá trị 10, 20, 30. Transaction A chạy `SELECT … WHERE id BETWEEN 15 AND 25 FOR UPDATE` ở REPEATABLE READ. B chèn id 12, 22, 28, 35 thì lệnh nào chờ?
> Dải quét chạm record 20 và dừng ở 30. A giữ next-key trên 20, tức khoảng (10, 20], và gap lock trên 30, tức khoảng (20, 30). Ba lệnh chèn 12, 22, 28 chờ; lệnh chèn 35 đi qua. (Đã chạy trên 8.0.46: `data_locks` có `X` trên 20 và `X,GAP` trên 30.) Dải thật sự bị khoá rộng hơn điều kiện `WHERE`.

> [!question]- Câu 2. Vì sao tra một hàng qua index unique không cần gap lock, còn qua index không unique thì cần?
> Index unique bảo đảm không thể có thêm entry cùng giá trị, nên khoá record là đủ. Index không unique có thể nhận thêm entry cùng giá trị ở hai phía của entry hiện có, nên phải khoá cả hai khoảng kề. [L1][L2]

> [!question]- Câu 3. Hai phiên cùng chạy `SELECT … WHERE id = 25 FOR UPDATE` (hàng không tồn tại). Phiên thứ hai có chờ không?
> Không. Cả hai nhận `X,GAP` trên cùng khoảng. Vấn đề chỉ xuất hiện khi cả hai chèn.

> [!question]- Câu 4. Báo cáo deadlock ghi transaction (1) `HOLDS … lock mode S` và `WAITING … lock_mode X insert intention waiting` trên cùng một record. Kịch bản nào?
> Trùng khoá khi chèn (7.4): transaction đã nhận khoá shared sau khi phiên giữ hàng rollback hoặc xoá, giờ cần exclusive để chèn và bị khoá shared của phiên khác chặn.

> [!question]- Câu 5. Chuyển một service từ REPEATABLE READ sang READ COMMITTED. Được gì, mất gì?
> Được: không còn gap lock cho tìm kiếm, khoá hàng không khớp được nhả sớm, ít chờ và ít deadlock. Mất: snapshot ổn định trong transaction (mỗi câu lệnh một snapshot), và phantom có thể xảy ra với locking read. Mọi logic dựa vào "đã `FOR UPDATE` dải này thì không ai chèn được" phải viết lại. [L3]

> [!question]- Câu 6. Đêm qua lệnh `ALTER TABLE … ADD COLUMN` làm treo hệ thống 3 phút. Bạn tìm gì trong số liệu?
> Transaction có `trx_started` cũ trong `INNODB_TRX` tại thời điểm đó; hàng `EXCLUSIVE PENDING` trong `metadata_locks`; nhiều phiên ở trạng thái `Waiting for table metadata lock`. Nguyên nhân gần như chắc chắn là một transaction mở lâu giữ MDL shared, không phải bản thân thao tác DDL.

---

## 11. Checklist thực hành

- [ ] Mọi `UPDATE`/`DELETE`/locking read trong đường nóng có index sát điều kiện; đã xem `EXPLAIN`.
- [ ] Mẫu "kiểm tra rồi chèn" được thay bằng `INSERT` + xử lý trùng khoá, hoặc `ON DUPLICATE KEY UPDATE`.
- [ ] Ứng dụng thử lại transaction khi gặp 1213 và 1205, với thao tác idempotent.
- [ ] Không trộn `SELECT` thường với DML để ra quyết định trên cùng dữ liệu trong một transaction REPEATABLE READ; dùng locking read cho phần cần chắc chắn.
- [ ] Khoá nhiều hàng theo thứ tự khoá chính cố định.
- [ ] Bật `innodb_print_all_deadlocks` ở môi trường cần điều tra; có dashboard cho `data_lock_waits`.
- [ ] Lệnh DDL luôn ghi `ALGORITHM=` và `LOCK=`; phiên chạy DDL đặt `lock_wait_timeout` nhỏ và có vòng thử lại.
- [ ] Trước DDL, kiểm tra transaction mở lâu; connection pool giới hạn thời gian giữ transaction.
- [ ] Đã quyết định có chủ ý giữa REPEATABLE READ và READ COMMITTED cho từng service.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Phiên bản hiện hành | M1, M3 |
| Khoá S/X; khoá ý định và ma trận; record lock luôn trên index; gap lock chỉ để ngăn chèn và không xung đột nhau; các khoảng next-key và supremum; insert intention; khoá vị từ cho index không gian; các cụm từ trong output | L1 |
| Khoá mọi record quét qua; ngoại lệ index unique; khoá thêm clustered index khi dùng secondary index; thiếu index khoá mọi hàng; khoá của `INSERT`, trùng khoá và ví dụ ba phiên; `ON DUPLICATE KEY UPDATE`; `INSERT … SELECT`; khoá ngoại | L2 |
| Hành vi REPEATABLE READ và READ COMMITTED; nhả khoá hàng không khớp; semi-consistent read; chỉ binlog ROW ở RC; cảnh báo trộn kiểu đọc; RC giảm nhưng không loại deadlock | L3 |
| Dò deadlock, chọn nạn nhân, giới hạn 200 transaction và 1 000 000 khoá, khoá bảng không dò được, lựa chọn tắt dò | L4 |
| MDL giữ tới hết transaction và lý do; thứ tự lấy khoá; ưu tiên yêu cầu ghi; bảng `metadata_locks` | L5 |
| Ba pha của online DDL và MDL trong từng pha; DDL chờ transaction giữ MDL; yêu cầu exclusive đang chờ chặn transaction đến sau; ý nghĩa `LOCK=`; INSTANT chỉ sửa metadata | L6 |
| Bảng thuật toán theo thao tác; giới hạn 64 phiên bản hàng (255 từ 9.1.0); hạn chế của INSTANT | L7 |
| Snapshot không áp cho DML; transaction thấy hàng do chính nó sửa | R9 |
| Mọi bảng khoá, kết quả chèn, báo cáo deadlock, số liệu MDL và thời gian DDL | Tôi chạy trực tiếp trên MySQL 8.0.46 ngày 2026-12-23 |

### Danh mục nguồn

- **M1** — *MySQL Releases: Innovation and LTS*: https://dev.mysql.com/doc/refman/26.10/en/mysql-releases.html
- **M3** — Oracle MySQL blog, *The October 2026 MySQL releases are now available*: https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **L1** — *InnoDB Locking*: https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html
- **L2** — *Locks Set by Different SQL Statements in InnoDB*: https://dev.mysql.com/doc/refman/8.4/en/innodb-locks-set.html
- **L3** — *Transaction Isolation Levels*: https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html
- **L4** — *Deadlock Detection*: https://dev.mysql.com/doc/refman/8.4/en/innodb-deadlock-detection.html
- **L5** — *Metadata Locking*: https://dev.mysql.com/doc/refman/8.4/en/metadata-locking.html
- **L6** — *Online DDL Performance and Concurrency*: https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html
- **L7** — *Online DDL Operations*: https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html
- **R9** — *Consistent Nonlocking Reads*: https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html

> Lưu ý trung thực: (1) Lab chạy trên **8.0.46**; tôi không kiểm lại trên 8.4/9.7/26.10, và tên chế độ khoá trong `data_locks` có thể khác ở bản khác. (2) Các điểm ◇ là kiến thức nền **chưa mở nguồn đối chiếu** trong đợt này: cấu trúc bộ nhớ của khoá (bitmap theo page và `heap_no`) và khái niệm khoá ngầm; cách PostgreSQL lưu khoá hàng và hành vi REPEATABLE READ của PostgreSQL; `SKIP LOCKED`; biến thể deadlock secondary index ngược clustered index. (3) Ca `BETWEEN 15 AND 25` ở câu 1 phần Tự kiểm tra chạy trên bảng chỉ có ba hàng 10, 20, 30. (4) Mặc định của `lock_wait_timeout` (timeout chờ MDL) không có trong các trang tôi mở nên bài không nêu con số; `innodb_lock_wait_timeout = 50` là giá trị quan sát trên 8.0.46. (5) Tôi không lấy được mô tả `innodb_rollback_on_timeout`, nên bài không khẳng định lỗi 1205 rollback câu lệnh hay cả transaction. (6) Bảng online DDL chép các ô từ tài liệu 8.4 nhưng không chép các chú thích điều kiện của từng dấu *; phải đọc L7 trước khi dựa vào một ô cụ thể. (7) Trang L5 nói về ưu tiên của yêu cầu ghi so với đọc; câu "yêu cầu exclusive đang chờ chặn transaction đến sau" lấy từ L6 và khớp với lab.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02 Redo, undo, binlog: MVCC, commit hai pha và crash recovery]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|REL-MY-04 Replication và HA: binlog, GTID, semi-sync, Group Replication]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02 Oracle: read consistency và undo]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
