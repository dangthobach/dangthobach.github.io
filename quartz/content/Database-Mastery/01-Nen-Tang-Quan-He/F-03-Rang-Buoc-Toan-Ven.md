---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, constraints, foreign-key, unique, check, deferrable, postgresql, foundations, learning]
aliases: [Ràng buộc toàn vẹn, Integrity constraints, Deferrable constraint, NOT VALID VALIDATE CONSTRAINT, Temporal constraint]
---

# F-03 — Ràng buộc toàn vẹn: database hay ứng dụng?

> **Bài này dành cho ai?** Bạn từng nghe "bỏ foreign key cho nhanh" hoặc "validate ở service là đủ", và muốn đánh giá bằng cơ chế chứ không bằng khẩu hiệu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Liên quan: [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia]] (NULL trong `CHECK`, `UNIQUE`).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao "kiểm tra rồi mới chèn" trong code vẫn tạo dữ liệu trùng?
> 2. Foreign key khoá gì, và khi nào nó làm `DELETE` chậm hàng nghìn lần?
> 3. Khi nào cần `DEFERRABLE`, và nó lấy đi thứ gì?
> 4. Thêm ràng buộc trên bảng trăm triệu hàng mà không dừng ghi thế nào?
> 5. Bất biến liên quan nhiều hàng ("luôn còn ít nhất một người trực") ép bằng gì?
> 6. Chống chồng lấn khoảng thời gian làm ở đâu?

> [!summary] TL;DR (7 dòng)
> 1. Ràng buộc là bất biến mà **mọi** đường ghi phải qua, kể cả script vá dữ liệu lúc 2 giờ sáng.
> 2. `UNIQUE` được ép ngay trong index, người đến sau **chờ** người đến trước; code ứng dụng không làm được điều đó nếu thiếu khoá.
> 3. `CHECK` chỉ nhìn **một hàng**. Bất biến liên hàng cần index (unique, exclusion), khoá, hoặc `SERIALIZABLE`.
> 4. Foreign key: chèn con giữ `FOR KEY SHARE` trên cha; xoá cha phải tìm con, và PostgreSQL không tự tạo index cho cột con.
> 5. `DEFERRABLE` dời thời điểm kiểm tra tới commit, đổi lại chi phí và mất khả năng làm `ON CONFLICT` arbiter.
> 6. `NOT VALID` rồi `VALIDATE` tách khoá mạnh khỏi phần quét dài.
> 7. PostgreSQL 18 thêm ràng buộc thời gian (`WITHOUT OVERLAPS`, `PERIOD`) và `NOT ENFORCED`.

---

## 0. Ẩn dụ: cửa soát vé

Nhân viên quầy (ứng dụng) nhắc khách mang vé: hữu ích, thân thiện. Nhưng nếu toà nhà có năm cửa và chỉ một cửa có người nhắc, khách không vé vẫn vào. **Cửa soát vé** (ràng buộc) nằm ở chỗ ai cũng phải đi qua. Cần cả hai: nhắc sớm để trải nghiệm tốt, soát ở cửa để đúng.

---

## 1. Bản đồ ràng buộc

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - PostgreSQL **18**: `WITHOUT OVERLAPS` cho PK/UNIQUE, `PERIOD` cho FK; `CHECK`/FK có thể `NOT ENFORCED`; `NOT NULL` nằm trong `pg_constraint`, đặt tên và khai `NOT VALID` được [S7].
> - PostgreSQL **19** (GA 2026-11-19): đổi `ENFORCED`/`NOT ENFORCED` bằng `ALTER CONSTRAINT` cho cả `CHECK` [S8].
> - Lab chạy trên **19.0**.

| Ràng buộc | Phạm vi nhìn | Cơ chế ép | Hoãn được? |
|---|---|---|---|
| `NOT NULL` | một cột của hàng | kiểm khi ghi | Không |
| `CHECK` | **một hàng** | đánh giá biểu thức khi ghi | Không |
| `UNIQUE` / `PRIMARY KEY` | cả bảng | B-tree unique index | Có |
| `EXCLUDE` | cả bảng | index (thường GiST) + toán tử | Có |
| `FOREIGN KEY` | hai bảng | trigger hệ thống + khoá hàng | Có |

`DEFERRABLE` chỉ nhận bởi `UNIQUE`, `PRIMARY KEY`, `EXCLUDE`, `REFERENCES` [S2].

### 1.1 `CHECK`: những điều nó không làm

- Đạt khi biểu thức TRUE **hoặc NULL** [S1].
- Chỉ được tham chiếu hàng đang ghi. Gọi hàm đọc hàng khác "chạy được" nhưng database có thể rơi vào trạng thái vi phạm mà không ai biết, và `pg_dump`/restore có thể hỏng [S1].
- Biểu thức được giả định **immutable**: sửa hàm dùng trong `CHECK` không kiểm lại hàng cũ; phải drop rồi add lại ràng buộc [S1].

### 1.2 `UNIQUE` được ép thế nào

Khi chèn, B-tree tìm khoá trùng rồi vào heap xem trạng thái commit của hàng đó. Nếu hàng trùng thuộc giao dịch **chưa kết thúc**, người chèn **chờ**; kia rollback thì đi tiếp, kia commit thì lỗi vi phạm [S6]. Đây là điểm tuần tự hoá nằm ngay trong cấu trúc dữ liệu, không phụ thuộc isolation level.

Lưu ý: bản **không** deferrable kiểm ngay trên từng hàng được ghi, khác chuẩn SQL (kiểm cuối câu lệnh) [S2].

### 1.3 Foreign key

- Đích phải là PK, unique constraint hoặc unique index không partial, nên phía cha luôn có index. Phía con **không** được tự tạo index [S1].
- Hành động: `NO ACTION` (mặc định, hoãn được), `RESTRICT` (không hoãn), `CASCADE`, `SET NULL`, `SET DEFAULT` [S1].
- `MATCH SIMPLE` (mặc định): chỉ cần **một** cột tham chiếu NULL là bỏ qua kiểm tra; `MATCH FULL` cấm trộn NULL và không NULL [S1].

```sql
create table pk2(a int,b int, primary key(a,b));
create table c2(a int,b int, foreign key(a,b) references pk2);
insert into c2 values (999,null);   -- THÀNH CÔNG dù 999 không tồn tại
```

---

## 2. Database hay ứng dụng

| Tiêu chí | Ở database | Ở ứng dụng |
|---|---|---|
| Mọi đường ghi đều qua | Có | Không (job, service khác, sửa tay) |
| Đúng khi đồng thời | Có (index, khoá) | Chỉ khi tự khoá đúng |
| Thông báo cho người dùng | Thô (mã lỗi, tên ràng buộc) | Giàu ngữ cảnh |
| Quy tắc phụ thuộc hệ ngoài, thời điểm, quyền | Khó | Phù hợp |
| Đổi quy tắc | Cần DDL, kiểm dữ liệu cũ | Deploy |
| Xuyên nhiều database/shard | Không | Saga, đối soát |

Nguyên tắc dùng được: **bất biến của dữ liệu** (đúng với mọi hàng, mọi lúc) đặt ở database; **chính sách** (hôm nay được làm gì, ai được làm) đặt ở ứng dụng. Kiểm trùng ở ứng dụng vẫn nên có để báo lỗi đẹp, nhưng phải coi `23505` từ database là đường xử lý chính thức.

---

## 3. Những vấn đề hóc búa

Lab **đã chạy thật** trên PostgreSQL 19.0 ngày 2026-12-24.

### 3.1 Check-then-insert

**Hiện tượng.** Hai request cùng đăng ký một email, cả hai thành công.

```sql
create table acct(email text);
-- chạy đồng thời ở hai phiên:
begin;
insert into acct select 'a@x.vn'
 where not exists (select 1 from acct where email='a@x.vn');
select pg_sleep(1);
commit;
```

Kết quả: **2 hàng**.

**Cơ chế.** Ở `READ COMMITTED` không phiên nào thấy hàng chưa commit của phiên kia; câu "chưa tồn tại" đúng với cả hai. Gộp vào một câu lệnh cũng không cứu.

![[Database-Mastery/assets/dbm-f-03-kiem-tra-roi-chen.svg]]

**Xử lý.** `UNIQUE` + `INSERT ... ON CONFLICT`, hoặc bắt lỗi `23505`. Với quy tắc "duy nhất trong số bản ghi còn hiệu lực" dùng partial unique index `(email) where deleted_at is null`.

**Giới hạn.** `UNIQUE` không so được "gần giống" (hoa thường, khoảng trắng) trừ khi index trên biểu thức chuẩn hoá. Trên bảng partition, unique phải chứa mọi cột partition key [S2]:

```
ERROR:  UNIQUE constraint on partitioned table must include all partitioning columns
```

Nghĩa là `unique(id)` trên bảng partition theo ngày **không** làm được; muốn duy nhất toàn cục phải có bảng khoá riêng không partition, hoặc đưa thông tin partition vào chính định danh.

**Phát hiện dữ liệu đã trùng:** `select email,count(*) from acct group by 1 having count(*)>1`.

### 3.2 Foreign key dưới tải: khoá và index

**Hiện tượng A.** `DELETE` 200 hàng cha mất hơn 12 giây. **Hiện tượng B.** Cập nhật bảng cha thỉnh thoảng bị chặn bởi giao dịch đang chèn con.

![[Database-Mastery/assets/dbm-f-03-khoa-foreign-key.svg]]

**Lab khoá.** Phiên 1 chèn `child(pid=1)` và giữ giao dịch mở; phiên 2 đặt `lock_timeout='300ms'`:

| Phiên 2 | Kết quả |
|---|---|
| `update parent set note='z' where id=1` | Chạy ngay |
| `delete from parent where id=1` | Timeout, chờ transaction của phiên 1 |
| `update parent set id=10 where id=1` | Timeout |

**Cơ chế.** Kiểm tra FK lấy khoá `FOR KEY SHARE` trên hàng cha ◇. Theo ma trận khoá hàng, `FOR KEY SHARE` chỉ xung đột với `FOR UPDATE`. `DELETE`, và `UPDATE` đổi cột thuộc unique index dùng được cho FK, lấy `FOR UPDATE`; các `UPDATE` khác lấy `FOR NO KEY UPDATE` [S4].

**Lab index.** `child` 1 000 000 hàng, xoá 200 hàng cha không có con:

```
-- không index trên child(pid)
Trigger for constraint big_fk: time=12233.806 calls=200     Execution Time: 12234 ms
-- create index on child(pid)
Trigger for constraint big_fk: time=4.269 calls=200         Execution Time: 4.6 ms
```

Mỗi hàng cha bị xoá, trigger phải tìm trong bảng con; không có index thì quét toàn bảng [S1].

**Phát hiện.** `EXPLAIN (ANALYZE)` in dòng `Trigger for constraint ...` riêng: nhìn dòng đó, không chỉ nhìn cây kế hoạch. Tìm FK thiếu index một cột:

```sql
select conrelid::regclass, conname from pg_constraint c
 where contype='f' and not exists (
   select 1 from pg_index i
    where i.indrelid=c.conrelid and i.indkey[0]=c.conkey[1]);
```

**Giới hạn còn lại.** Một hàng cha "nóng" (ví dụ tenant) nhận rất nhiều `FOR KEY SHARE` đồng thời; nhiều bên cùng giữ khoá chia sẻ trên một hàng buộc PostgreSQL dùng *multixact*, có chi phí riêng ◇. Bỏ FK giải được tranh chấp nhưng chuyển việc đảm bảo sang đối soát định kỳ: đó là đánh đổi, không phải tối ưu miễn phí.

### 3.3 Trạng thái trung gian vi phạm: `DEFERRABLE`

**Hiện tượng.** Dồn vị trí trong danh sách bị lỗi trùng dù kết quả cuối không trùng.

```sql
create table q(id int primary key, pos int unique);
insert into q values (1,1),(2,2),(3,3);
update q set pos=pos+1;
-- ERROR: duplicate key ... Key (pos)=(2) already exists.
create table q2(id int primary key, pos int unique deferrable initially immediate);
insert into q2 values (1,1),(2,2),(3,3);
update q2 set pos=pos+1;      -- thành công: 2,3,4
```

**Cơ chế.** Unique thường kiểm từng hàng ngay. Deferrable chèn entry trước, **không chờ**, chỉ đánh dấu "có thể trùng"; kiểm lại sau (cuối câu lệnh với `INITIALLY IMMEDIATE`, cuối giao dịch với `DEFERRED`) [S6][S2].

Chu trình FK (phòng ban có trưởng phòng, nhân viên thuộc phòng ban) cũng cần hoãn:

```sql
create table dept(id int primary key, head int not null);
create table emp(id int primary key, dept int not null
   references dept deferrable initially deferred);
alter table dept add foreign key (head) references emp deferrable initially deferred;
begin;
  insert into dept values (1,100);   -- chưa có emp 100
  insert into emp  values (100,1);
commit;                              -- kiểm ở đây, thành công
```

Chèn `emp(101, 999)` trong giao dịch thì câu lệnh báo thành công, còn **`COMMIT` ném lỗi**.

**Cái giá và giới hạn.** (1) Lỗi nổ ở commit, xa câu lệnh gây ra; code Spring phải xử lý exception từ ranh giới transaction. (2) Chậm hơn đáng kể so với kiểm ngay [S2]. (3) Không làm được arbiter cho `ON CONFLICT`:

```
ERROR:  ON CONFLICT does not support deferrable unique constraints/exclusion constraints as arbiters
```

(4) Referential action như `CASCADE` vẫn chạy ngay trong câu lệnh dù ràng buộc hoãn [S2].

### 3.4 Thêm ràng buộc trên bảng đang chạy

**Hiện tượng.** `ALTER TABLE ... ADD CONSTRAINT` làm ứng dụng treo.

**Cơ chế.** Mặc định `ALTER TABLE` lấy `ACCESS EXCLUSIVE`; `ADD FOREIGN KEY` lấy `SHARE ROW EXCLUSIVE` trên cả hai bảng [S3]. Khoá giữ suốt lúc quét. Thêm nữa, một yêu cầu khoá mạnh đang **chờ** cũng chặn các yêu cầu đến sau nó ◇.

![[Database-Mastery/assets/dbm-f-03-them-rang-buoc-online.svg]]

```sql
set lock_timeout = '2s';
alter table big add constraint v_pos check (v>0) not valid;   -- không quét
alter table big validate constraint v_pos;                    -- quét, khoá nhẹ
```

`NOT VALID` áp dụng cho FK, `CHECK` và `NOT NULL`; hàng ghi mới bị kiểm ngay [S3]. `VALIDATE` lấy `SHARE UPDATE EXCLUSIVE` [S3]. Đo trên 1 triệu hàng: `ADD CHECK` thường 53 ms, `NOT VALID` 0,5 ms.

**`NOT NULL` không dừng.** Từ PG18: `ADD CONSTRAINT id_nn NOT NULL id NOT VALID` rồi `VALIDATE`. Trước đó, mẹo quen thuộc vẫn đúng: thêm `CHECK (col IS NOT NULL) NOT VALID`, validate, rồi `SET NOT NULL` (bỏ được lần quét vì `CHECK` hợp lệ đã chứng minh) [S3].

**`UNIQUE`/`PRIMARY KEY` không dừng** (`NOT VALID` không áp dụng):

```sql
create unique index concurrently t_col_uq on t(col);
alter table t add constraint t_col_uq unique using index t_col_uq;
```

Index dùng ở đây phải là B-tree, không partial, không biểu thức; cách này không hỗ trợ trên bảng partition [S3]. `CONCURRENTLY` thất bại (do có trùng) để lại index `INVALID` phải drop ◇.

**Phát hiện ràng buộc bỏ dở:** `select conrelid::regclass, conname from pg_constraint where not convalidated;`

### 3.5 Bất biến liên nhiều hàng (write skew)

**Hiện tượng.** Quy tắc "mỗi ca còn ít nhất một người trực". Hai người cùng xin nghỉ, cả hai được duyệt.

```sql
create table oncall(shift int, doctor text, on_call bool, primary key(shift,doctor));
insert into oncall values (1,'an',true),(1,'binh',true);
-- phiên A (phiên B tương tự với 'binh'):
update oncall set on_call=false where shift=1 and doctor='an'
   and (select count(*) from oncall where shift=1 and on_call) >= 2;
select pg_sleep(1); commit;
```

| Isolation | Số người trực còn lại |
|---|---|
| `read committed` | **0** |
| `repeatable read` | **0** |
| `serializable` | 1 (một phiên nhận `could not serialize access`) |
| `read committed` + `select ... from shift where id=1 for update` trước | 1 |

**Cơ chế.** Hai phiên đọc cùng tập nhưng ghi **hàng khác nhau**, không có xung đột ghi-ghi để phát hiện. `SERIALIZABLE` theo dõi phụ thuộc đọc-ghi; khoá hàng cha biến xung đột thành tường minh.

**Giới hạn.** Với `SERIALIZABLE`, **mọi** giao dịch liên quan phải dùng nó và ứng dụng phải retry; bảo vệ này chưa mở rộng tới hot standby và logical replica [S5]. Với khoá tường minh, chỉ đúng khi mọi đường ghi đều khoá cùng một hàng, và ở `REPEATABLE READ` phải khoá **trước** khi snapshot bị đóng băng [S5]. Trigger đếm hàng cũng gặp đúng vấn đề này nếu không khoá.

**Cách thiết kế khác.** Biến bất biến thành một hàng: cột `on_call_count` trên `shift` với `CHECK (on_call_count >= 1)`, cập nhật cùng giao dịch. Ràng buộc một hàng cộng khoá hàng tự nhiên của `UPDATE` làm phần còn lại; đổi lại hàng đó thành điểm nóng.

### 3.6 Chống chồng lấn thời gian

**Hiện tượng.** Hai mức giá của một SKU cùng hiệu lực một ngày. `UNIQUE(sku, start_date)` không ngăn được.

```sql
create extension btree_gist;
create table price(sku int, valid daterange, amount int,
  primary key(sku, valid without overlaps));
insert into price values (1,'[2026-01-01,2026-07-01)',10),(1,'[2026-07-01,)',12);
insert into price values (1,'[2026-06-01,2026-08-01)',11);
-- ERROR: conflicting key value violates exclusion constraint "price_pkey"

create table line(sku int, during daterange,
  foreign key(sku, period during) references price(sku, period valid));
insert into line values (1,'[2026-06-15,2026-07-15)');   -- OK: hai dòng giá phủ kín
insert into line values (1,'[2025-12-15,2026-02-01)');   -- ERROR: không được phủ kín
```

**Cơ chế.** `WITHOUT OVERLAPS` là một exclusion constraint trên GiST (`sku WITH =, valid WITH &&`); FK `PERIOD` đạt khi **hợp** các khoảng của hàng cha phủ trọn khoảng của hàng con [S2].

**Giới hạn.** Cột khoảng phải là range/multirange, không rỗng; cần `btree_gist` cho cột `=` kiểu thường; FK thời gian không hỗ trợ `CASCADE`, `RESTRICT`, `SET NULL`, `SET DEFAULT` [S2]. Index GiST tốn hơn B-tree khi ghi ◇. Trước PG18, viết thẳng `EXCLUDE USING gist` cho phần không chồng lấn; phần "phủ kín" phải tự làm bằng trigger có khoá.

### 3.7 `NOT ENFORCED`: khai mà không kiểm

```sql
create table ne(x int check (x>0) not enforced);
insert into ne values (-5);                             -- thành công
alter table ne alter constraint ne_x_check enforced;    -- ERROR: violated by some row
```

**Dùng để làm gì.** Ghi lại quy tắc (cho người đọc, công cụ) khi việc kiểm do nơi khác đảm nhiệm. **Nguy hiểm:** database không kiểm, nhưng optimizer **vẫn có thể giả định** dữ liệu thoả [S2]. Khai một điều không đúng có thể dẫn tới kết quả sai, không chỉ dữ liệu bẩn. Chỉ dùng khi có đối soát chứng minh được.

---

## 4. Hiểu lầm thường gặp

> [!question]- "Validate bằng Bean Validation là đủ"
> Nó kiểm một object trong một JVM. Không thấy giao dịch khác, không chặn được job SQL.

> [!question]- "FK làm chậm nên bỏ"
> Phần lớn ca chậm nặng là thiếu index phía con (mục 3.2). Đo trước khi bỏ.

> [!question]- "`UNIQUE` cho phép một NULL"
> PostgreSQL mặc định cho **nhiều** NULL; muốn chỉ một dùng `NULLS NOT DISTINCT` [S1].

> [!question]- "`SERIALIZABLE` thay được mọi ràng buộc"
> Chỉ khi mọi giao dịch ghi và đọc liên quan đều chạy ở mức đó [S5].

> [!question]- "`DEFERRABLE` chỉ là dời thời điểm, không mất gì"
> Mất `ON CONFLICT`, chậm hơn, lỗi xuất hiện ở commit.

> [!question]- "Ràng buộc `NOT VALID` là chưa có tác dụng"
> Dữ liệu **mới** bị kiểm ngay; chỉ dữ liệu cũ chưa được xác nhận.

---

## 5. Tự kiểm tra

> [!question]- Câu 1. `check (end_date > start_date)` với `end_date` NULL?
> Đạt. NULL nghĩa là "chưa kết thúc" thì đúng ý; nếu không thì thêm `NOT NULL`.

> [!question]- Câu 2. Vì sao `update parent set note=...` không bị chặn bởi insert con đang mở?
> Nó lấy `FOR NO KEY UPDATE`, tương thích với `FOR KEY SHARE`.

> [!question]- Câu 3. Hai phiên chèn cùng khoá unique, phiên đầu rollback. Phiên sau?
> Đang chờ, rồi chèn thành công.

> [!question]- Câu 4. Cần thêm FK vào bảng 500 triệu hàng đang ghi. Trình tự?
> Index cột con bằng `CONCURRENTLY`; `ADD ... NOT VALID` với `lock_timeout` và retry; dọn hàng mồ côi; `VALIDATE`.

> [!question]- Câu 5. "Một đơn hàng chỉ có tối đa một thanh toán SUCCESS". Ràng buộc nào?
> `create unique index on payment(order_id) where status='SUCCESS';`

> [!question]- Câu 6. "Tổng tiền phân bổ không vượt hạn mức" đặt bằng `CHECK` gọi hàm `sum`?
> Không. `CHECK` chỉ an toàn với hàng hiện tại, và không tuần tự hoá ghi đồng thời. Giữ cột tổng trên hàng hạn mức với `CHECK`, hoặc khoá hàng hạn mức, hoặc `SERIALIZABLE`.

---

## 6. Checklist thực hành

- [ ] Mỗi bất biến nghiệp vụ được xếp loại: một hàng (`CHECK`), giữa các hàng (unique/exclude/khoá), giữa hai bảng (FK), giữa hai hệ (đối soát).
- [ ] Mọi cột FK phía con có index, trừ khi có lý do được ghi lại.
- [ ] Ứng dụng map lỗi `23505`, `23503`, `23514`, `23P01`, `40001` thành phản hồi có nghĩa.
- [ ] DDL ràng buộc có `lock_timeout`, dùng `NOT VALID` + `VALIDATE` hoặc `USING INDEX`.
- [ ] Không còn ràng buộc `not convalidated` hay index `INVALID` bị quên.
- [ ] `CHECK` không gọi hàm đọc bảng khác.
- [ ] Bất biến liên hàng có test chạy **đồng thời**, không chỉ test tuần tự.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]]
- [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| `CHECK` và NULL, chỉ một hàng, immutable; `NULLS NOT DISTINCT`; FK đích, không tự index phía con, referential action, MATCH | S1 |
| Ràng buộc hoãn được; kiểm ngay từng hàng; `ON CONFLICT`; `NOT ENFORCED`; `WITHOUT OVERLAPS`, `PERIOD`; unique trên partition | S2 |
| Mức khoá `ALTER TABLE`; `NOT VALID`; `SET NOT NULL` bỏ quét; `USING INDEX` | S3 |
| Ma trận khoá hàng, `UPDATE` nào lấy khoá nào | S4 |
| `SERIALIZABLE` so với khoá tường minh; giới hạn trên standby | S5 |
| Unique chờ giao dịch chưa commit; cơ chế kiểm hoãn | S6 |
| Tính năng ràng buộc PG18 | S7 |
| `ALTER CONSTRAINT ... ENFORCED` cho `CHECK` ở PG19 | S8 |
| Kết quả lab, mức khoá quan sát bằng `pg_locks`, thời gian | Tự chạy trên 19.0, 2026-12-24 |
| ◇ FK dùng `FOR KEY SHARE` (lab chỉ quan sát hành vi chặn, khớp với điều này); multixact; hàng đợi khoá; index `INVALID`; chi phí GiST | Kiến thức nền, chưa mở nguồn đối chiếu |

- **S1** — https://www.postgresql.org/docs/19/ddl-constraints.html
- **S2** — https://www.postgresql.org/docs/19/sql-createtable.html
- **S3** — https://www.postgresql.org/docs/19/sql-altertable.html
- **S4** — https://www.postgresql.org/docs/19/explicit-locking.html
- **S5** — https://www.postgresql.org/docs/19/applevel-consistency.html
- **S6** — https://www.postgresql.org/docs/19/index-unique-checks.html
- **S7** — https://www.postgresql.org/docs/release/18.0/
- **S8** — https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) Các lab đồng thời dùng `pg_sleep` để ép chồng thời gian; chạy một lần. (2) Số mili-giây phụ thuộc máy; tỷ lệ giữa có và không index là điều đáng nhớ. (3) Truy vấn tìm FK thiếu index chỉ xét cột đầu, FK nhiều cột cần kiểm kỹ hơn. (4) Binary PostgreSQL lấy từ gói npm `@embedded-postgres/linux-x64`.
