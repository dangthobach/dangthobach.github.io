---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, denormalization, materialized-view, generated-column, trigger, performance, postgresql, learning]
aliases: [Phi chuẩn hoá, Denormalization, Bảng tổng hợp, Materialized view, Hot row, Sharded counter]
---

# F-05 — Phi chuẩn hoá có kiểm soát

> **Bài này dành cho ai?** Bạn có một truy vấn tổng hợp quá chậm, định "lưu sẵn con số", và muốn biết trước mọi cách con số đó sẽ sai hoặc làm nghẽn hệ thống.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đọc [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF]] trước.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Generated column, materialized view, trigger, delta table khác nhau ở độ tươi và ai chịu trách nhiệm đúng?
> 2. `REFRESH MATERIALIZED VIEW` chặn ai?
> 3. Vì sao một hàng tổng làm thông lượng ghi giảm hàng chục lần?
> 4. Vì sao "tính lại tổng từ bảng gốc" vẫn có thể ghi số sai?
> 5. Trigger theo hàng có thể chậm theo bình phương trong trường hợp nào?
> 6. Phát hiện và sửa lệch (drift) thế nào?

> [!summary] TL;DR (7 dòng)
> 1. Phi chuẩn hoá = lưu **dữ liệu dẫn xuất**. Mỗi bản dẫn xuất phải có: nguồn, cơ chế cập nhật, độ cũ chấp nhận được, cách đối soát, cách dựng lại.
> 2. Trong phạm vi một hàng: generated column hoặc expression index.
> 3. Materialized view của PostgreSQL tính lại **toàn bộ** mỗi lần refresh.
> 4. Bảng tổng cập nhật đồng bộ biến mọi giao dịch ghi cùng nhóm thành **hàng đợi**.
> 5. Chia slot hoặc ghi delta đổi chi phí đọc lấy thông lượng ghi.
> 6. Ở `READ COMMITTED`, cộng dồn `total = total + x` an toàn; tính lại bằng subquery thì không, nếu chưa khoá trước.
> 7. Không có đối soát thì bảng tổng là tin đồn.

---

## 0. Ẩn dụ: tổng trên bảng trắng

Cửa hàng ghi doanh thu trong ngày lên bảng trắng cho khỏi cộng lại hoá đơn. Nhanh khi xem. Nhưng: trả hàng mà quên sửa bảng là sai; hai thu ngân cùng đọc "100", một người ghi "110", người kia ghi "105" là mất một khoản; và nếu cả mười người phải xếp hàng chờ cây bút duy nhất thì quầy tắc. Ba chuyện đó là drift, lost update và hot row.

---

## 1. Phổ các lựa chọn

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - PostgreSQL **18**: generated column **virtual** (tính khi đọc) và là mặc định [S3][S8].
> - PostgreSQL **19** (GA 2026-11-19): materialized view vẫn refresh toàn bộ, tài liệu không mô tả incremental refresh [S2].
> - **pg_ivm** (extension ngoài core) hỗ trợ PostgreSQL 13–19 [S6].
> - Lab chạy trên **19.0**.

![[Database-Mastery/assets/dbm-f-05-phan-loai.svg]]

Trước khi phi chuẩn hoá, loại trừ các cách rẻ hơn: index phù hợp (kể cả covering), viết lại truy vấn (aggregate trước khi join), thống kê đúng. Phi chuẩn hoá tạo ra **nghĩa vụ vĩnh viễn**.

---

## 2. Trong một hàng: generated column

```sql
create table g(a int);  insert into g select generate_series(1,2000000);
alter table g add column v int generated always as (a*2) virtual;  -- 3 ms
alter table g add column s int generated always as (a*3) stored;   -- 1 174 ms
```

`STORED` phải tính và ghi giá trị cho hàng đã có; `VIRTUAL` chỉ đổi catalog, tính lúc đọc [S3].

Giới hạn biểu thức: chỉ hàm immutable, chỉ cột của chính hàng, không subquery, không tham chiếu generated column khác [S3]. Với virtual còn không được dùng hàm hay kiểu do người dùng định nghĩa [S3]:

```
ERROR:  generation expression uses user-defined function
```

Trên 19.0 **không tạo được index trên cột virtual**:

```sql
create index on g(v);        -- ERROR: indexes on virtual generated columns are not supported
create index g_expr on g((a*2));    -- được
explain (costs off) select * from g where v=10;
--   Bitmap Index Scan on g_expr  Index Cond: ((a * 2) = 10)
```

Lab cho thấy planner khai triển `v` thành `a*2` rồi khớp expression index. Nếu cần lưu giá trị tốn CPU để khỏi tính lại, dùng `STORED`.

---

## 3. Materialized view

```sql
create materialized view sales_summary as
  select seller_no, invoice_date, sum(invoice_amt) sales_amt
    from invoice where invoice_date < current_date group by 1,2;
create unique index on sales_summary(seller_no, invoice_date);
refresh materialized view concurrently sales_summary;
```

Đọc nhanh, index được, nhưng dữ liệu chỉ mới bằng lần refresh cuối [S5].

| | `REFRESH` | `REFRESH ... CONCURRENTLY` |
|---|---|---|
| Đọc trong lúc refresh | Bị chặn | Được |
| Yêu cầu | — | Unique index chỉ gồm cột thường, không `WHERE`; view đã có dữ liệu |
| Ít hàng đổi | Vẫn thay cả nội dung | Có thể nhanh hơn |
| Nhiều hàng đổi | Thường rẻ và nhanh hơn | Tốn hơn |
| Song song hai refresh cùng view | Không | Không |

Nguồn: [S1].

**Đo (19.0).** Bảng gốc 2 triệu hàng, view 1 000 hàng, thêm một dòng bán rồi refresh:

| | Thời gian | WAL sinh ra |
|---|---|---|
| Thường | 195 ms | 100 kB |
| Concurrently | 204 ms | 28 kB |

Thời gian gần bằng nhau vì phần đắt là **chạy lại truy vấn trên 2 triệu hàng**; `CONCURRENTLY` chỉ giảm phần ghi. Khoá: khi refresh thường còn mở giao dịch, `select` trên view với `lock_timeout='500ms'` báo lỗi `waiting for AccessShareLock`; với `CONCURRENTLY` đọc được ngay.

Lưu ý thêm: truy vấn tạo materialized view chạy trong ngữ cảnh hạn chế bảo mật với `search_path` tạm là `pg_catalog, pg_temp` [S2]: tham chiếu schema tường minh trong hàm được gọi.

---

## 4. Những vấn đề hóc búa

Lab **đã chạy thật** trên PostgreSQL 19.0 ngày 2026-12-24 (2 vCPU).

### 4.1 Hot row: hàng tổng thành hàng đợi

**Hiện tượng.** Thêm trigger cập nhật tổng, thông lượng ghi sụp và độ trễ tăng theo số client.

**Cơ chế.** `UPDATE` khoá hàng tổng tới **hết giao dịch**, gồm cả lúc flush WAL của commit. Mọi giao dịch cùng nhóm phải lần lượt đi qua: thông lượng tối đa cỡ 1 / (thời gian giữ khoá), thêm CPU không giúp ◇.

![[Database-Mastery/assets/dbm-f-05-hang-tong-nong.svg]]

pgbench, 32 client, 8 giây, hai vòng:

| Phương án | tps | Độ trễ TB |
|---|---|---|
| Chỉ insert, không giữ tổng | 20 781 – 23 077 | 1,4 – 1,5 ms |
| Một hàng tổng | **1 388 – 2 079** | 15 – 23 ms |
| 64 slot | 7 333 – 8 380 | 3,8 – 4,4 ms |
| Ghi delta | 9 913 – 9 934 | 3,2 ms |

```sql
-- chia slot: chọn slot TRƯỚC (ở ứng dụng, hoặc \set trong pgbench) rồi bind
update total_slot set total = total + 1 where slot = $1;
select sum(total) from total_slot;

-- delta: ghi chỉ insert; job định kỳ gộp trong một câu lệnh
with moved as (delete from delta returning amount)
update total_one set total = total + coalesce((select sum(amount) from moved),0) where k=1;
```

Câu gộp đã chạy thử: tổng (hàng tổng + delta) trước và sau đều bằng 186 206, bảng delta còn 0 hàng. Vì là một câu lệnh, xoá và cộng cùng thành công hoặc cùng huỷ.

**Bẫy khi chọn slot.** Đừng viết `where slot = floor(random()*64)`: hàm volatile được đánh giá lại cho **mỗi hàng**. Chạy thử 2 000 lần câu `update` kiểu đó trên 64 slot:

| Số hàng bị cập nhật trong một câu | Số lần |
|---|---|
| 0 | 703 |
| 1 | 761 |
| 2 đến 6 | 536 |

Hơn một phần ba số lần mất hẳn phép cộng, hơn một phần tư cộng nhiều lần.

**Giới hạn.** Slot: đọc đắt hơn và vẫn đụng nhau khi số writer lớn. Delta: bảng delta phình nếu job gộp dừng, tạo dead tuple cần vacuum, và người đọc muốn số tươi phải cộng cả hai.

**Phát hiện.** `pg_stat_activity` với `wait_event_type='Lock'`, `wait_event` là `transactionid` hoặc `tuple` trên câu `UPDATE` hàng tổng.

**Mẹo giảm thời gian giữ khoá:** đặt `UPDATE` hàng tổng là câu **cuối cùng** trước commit; không gọi dịch vụ ngoài khi đang giữ nó.

### 4.2 Tính lại từ gốc vẫn ghi số sai

**Hiện tượng.** Để tránh drift, mỗi giao dịch tính lại tổng thay vì cộng dồn:

```sql
begin;
insert into orders(customer_id,amount) values (999, 10);
update cust_total set total =
  (select coalesce(sum(amount),0) from orders where customer_id=999)
 where customer_id=999;
commit;
```

Hai giao dịch chồng nhau (10 và 5): kết quả `summary=5 actual=15`.

![[Database-Mastery/assets/dbm-f-05-dua-tinh-lai.svg]]

**Cơ chế.** Ở `READ COMMITTED`, snapshot lấy theo câu lệnh. T2 tính subquery khi T1 chưa commit, rồi chờ khoá; được khoá thì ghi **kết quả đã tính** lên phiên bản mới nhất.

**Sửa.** Khoá hàng tổng bằng một câu riêng trước:

```sql
select 1 from cust_total where customer_id=999 for update;
update cust_total set total = (select ...) where customer_id=999;
```

Đo lại: `15 = 15`. Câu `UPDATE` sau khi có khoá mang snapshot mới, thấy dữ liệu T1. Cách khác: `total = total + :amount`, vì biểu thức tham chiếu cột của chính hàng được đánh giá lại trên phiên bản mới nhất ◇; hoặc `SERIALIZABLE` kèm retry.

**Giới hạn.** Ở `REPEATABLE READ`, snapshot cố định cả giao dịch: T2 sẽ nhận lỗi serialization thay vì ghi sai, và phải retry ◇.

### 4.3 Trigger theo hàng: chậm theo bình phương

**Hiện tượng.** Trigger chạy ổn khi ghi lẻ, nhưng job nạp lô treo.

```sql
create function f_row() returns trigger language plpgsql as $$
begin update cust_total set total=total+new.amount, n=n+1
      where customer_id=new.customer_id; return null; end$$;
create trigger t_row after insert on orders for each row execute function f_row();
insert into orders(customer_id,amount)
select 1+g%100, 1 from generate_series(1,:n) g;     -- 100 khách
```

| n | Trigger theo hàng |
|---|---|
| 25 000 | 4,5 s |
| 50 000 | 18 s |
| 100 000 | 81 s |
| 200 000 | 305 s |

Gấp đôi n, thời gian gấp khoảng bốn. Với 200 000 hàng: không trigger 0,40 s, trigger **theo câu lệnh** 0,40 s.

**Cơ chế.** Mỗi `UPDATE` tạo một phiên bản mới của một trong 100 hàng tổng; 200 000 hàng nghĩa là 2 000 phiên bản mỗi hàng trong **một** giao dịch chưa commit, không prune được, và mỗi lần cập nhật phải đi qua phần đã tích tụ ◇ (quan hệ bình phương là số đo; lời giải thích là suy luận từ cơ chế MVCC, chưa profile).

**Xử lý:** aggregate một lần cho cả câu lệnh bằng transition table [S4] (bỏ trigger theo hàng trước):

```sql
drop trigger t_row on orders;
create function f_stmt() returns trigger language plpgsql as $$
begin
  update cust_total c set total=c.total+d.t, n=c.n+d.n
    from (select customer_id,sum(amount) t,count(*) n from new_rows group by 1) d
   where c.customer_id=d.customer_id;
  return null;
end$$;
create trigger t_stmt after insert on orders
  referencing new table as new_rows
  for each statement execute function f_stmt();
```

**Giới hạn.** Transition table chỉ dùng cho `AFTER` trigger, và một trigger dùng nó không được khai nhiều sự kiện bằng `OR` [S4]: cần ba trigger. Cập nhật nhiều hàng tổng trong một câu vẫn có thể deadlock giữa hai lô đụng cùng khách theo thứ tự khác nhau ◇; `select ... for update order by customer_id` trước khi cộng.

### 4.4 Drift: đường ghi bị quên

**Hiện tượng.** Chỉ có trigger `AFTER INSERT`; xoá đơn của khách 1:

```
 summary | actual
    2000 |      0
```

**Danh sách đường ghi hay quên:** `DELETE`, `UPDATE` đổi số tiền, **đổi khoá nhóm** (đơn chuyển khách: phải trừ nhóm cũ, cộng nhóm mới), `TRUNCATE` (chỉ có trigger theo câu lệnh, không có transition table) [S4], cascade từ FK, script sửa tay, restore một phần.

**Phát hiện: đối soát.**

```sql
select c.customer_id, c.total, coalesce(a.t,0) actual
  from cust_total c
  left join (select customer_id,sum(amount) t from orders group by 1) a using(customer_id)
 where c.total is distinct from coalesce(a.t,0);
```

Chạy một câu lệnh duy nhất nên hai phía dùng cùng snapshot; với cập nhật đồng bộ, mọi dòng trả về là lỗi thật. Cần thêm chiều ngược (nhóm có đơn nhưng thiếu dòng tổng) bằng `full join`.

**Sửa:** có sẵn thủ tục dựng lại, và cơ chế chặn ghi trong lúc dựng (`lock table orders in share mode`) hoặc dựng ra bảng mới rồi đổi tên. Bảng dẫn xuất không dựng lại được là bảng gốc trá hình.

### 4.5 Materialized view không tăng dần

**Hiện tượng.** Refresh ngày càng lâu, chu kỳ refresh ngắn hơn thời gian chạy.

**Cơ chế.** Mỗi lần refresh chạy lại toàn bộ truy vấn [S2]; chi phí theo kích thước **bảng gốc**, không theo lượng thay đổi.

**Các lối ra.**

1. **Tách nóng/lạnh:** bảng tổng cho các kỳ đã đóng (tính một lần), cộng `UNION ALL` truy vấn trực tiếp cho kỳ đang mở.
2. **pg_ivm**: duy trì view ngay trong giao dịch ghi bằng `AFTER` trigger [S6]. Đổi lại: ghi vào bảng gốc chậm hơn; view thường bị `ExclusiveLock` (tức tuần tự hoá writer), trừ trường hợp một bảng gốc, không `DISTINCT`/`GROUP BY`, chỉ `INSERT`; không hỗ trợ window function, `HAVING`, `ORDER BY`, `LIMIT`, `UNION`, đệ quy, bảng partition làm nguồn, logical replication [S6]. *Tôi chưa chạy pg_ivm trong lab.*
3. **CDC sang consumer:** áp delta bất đồng bộ; phải idempotent theo vị trí log và có đối soát.

### 4.6 Cập nhật bản sao làm mất HOT và phình bảng

**Hiện tượng.** Đổi tên khách hàng kéo theo cập nhật hàng triệu dòng đơn đã chép tên, sinh bloat và WAL.

**Cơ chế.** Một sự kiện đổi ở nguồn thành N lần ghi ở bản sao (*write fan-out*). Nếu cột chép có index, hoặc trang không còn chỗ, `UPDATE` không phải HOT nên phải ghi thêm mọi index [S7].

**Xử lý.** Chỉ chép thứ **hiếm đổi** hoặc thứ là sự kiện lịch sử (giá lúc đặt: không bao giờ cập nhật, xem F-04 mục 4.6). Cập nhật fan-out lớn thì chia lô. Cân nhắc `fillfactor` thấp hơn cho bảng bị cập nhật nhiều [S7].

---

## 5. Hợp đồng cho mỗi bản dẫn xuất

Ghi ra trước khi viết code:

| Câu hỏi | Ví dụ |
|---|---|
| Nguồn sự thật | `orders` |
| Ai cập nhật | trigger theo câu lệnh, 3 sự kiện |
| Độ cũ cho phép | 0 (trong giao dịch) |
| Ai đọc | màn hình tổng quan; **không** dùng để quyết định hạn mức |
| Đối soát | hằng đêm, cảnh báo khi lệch |
| Dựng lại | script, thời gian dự kiến |
| Cách gỡ bỏ | đổi truy vấn về bảng gốc bằng feature flag |

---

## 6. Hiểu lầm thường gặp

> [!question]- "Materialized view tự cập nhật"
> Không trong PostgreSQL core. Phải `REFRESH` [S5].

> [!question]- "`CONCURRENTLY` làm refresh nhanh"
> Nó cho phép đọc đồng thời. Truy vấn nguồn vẫn chạy đầy đủ.

> [!question]- "Trigger trong cùng giao dịch nên không thể lệch"
> Atomic cho từng lần ghi nó **nhìn thấy**. Đường ghi không có trigger, hoặc logic đọc-rồi-ghi thiếu khoá, vẫn lệch.

> [!question]- "Cứ phi chuẩn hoá là đọc nhanh hơn"
> Hàng rộng hơn, cache ít hàng hơn, ghi nhiều hơn. Đo.

> [!question]- "Virtual generated column giống index"
> Nó không lưu gì và trên 19.0 không index trực tiếp được.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. Dashboard chấp nhận cũ 5 phút, truy vấn 8 join chạy 40 giây. Chọn gì?
> Materialized view, refresh `CONCURRENTLY` theo lịch 5 phút, có khoá ngăn chồng lịch; theo dõi thời gian refresh so với chu kỳ.

> [!question]- Câu 2. Số dư tài khoản phải đúng tuyệt đối, 500 ghi/giây trên một tài khoản?
> Sổ cái append-only là nguồn; số dư là tổng có checkpoint cộng delta. Nếu cần chặn âm thì buộc phải tuần tự hoá trên một điểm (khoá hàng), và phải thiết kế giao dịch thật ngắn: slot không tự giữ được ràng buộc "tổng không âm".

> [!question]- Câu 3. Vì sao 64 slot không cho tps gấp 64?
> Còn chi phí insert và commit, 2 vCPU, và xác suất trùng slot với 32 client.

> [!question]- Câu 4. Đối soát báo lệch lẻ tẻ dù cập nhật đồng bộ. Nghi gì đầu tiên?
> Đường ghi bỏ qua trigger, hoặc lost update kiểu mục 4.2, hoặc câu đối soát chạy thành hai câu lệnh khác snapshot.

> [!question]- Câu 5. Vì sao đổi `UPDATE` hàng tổng xuống cuối giao dịch lại giúp?
> Khoá giữ từ lúc `UPDATE` tới commit; càng muộn khoá, càng ngắn đoạn tuần tự.

---

## 8. Checklist thực hành

- [ ] Đã thử index và viết lại truy vấn trước.
- [ ] Mỗi bản dẫn xuất có hợp đồng ở mục 5.
- [ ] Trigger phủ `INSERT`, `UPDATE` (kể cả đổi khoá nhóm), `DELETE`, `TRUNCATE`.
- [ ] Trigger xử lý theo tập (transition table) nếu có nạp lô.
- [ ] Không tính lại bằng subquery ở `READ COMMITTED` mà chưa khoá.
- [ ] Đã load test với dữ liệu lệch: mọi ghi vào một nhóm.
- [ ] Có job đối soát và thủ tục dựng lại đã chạy thử.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia]]
- [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| `REFRESH` chặn đọc; yêu cầu và đánh đổi của `CONCURRENTLY`; một refresh một lúc | S1 |
| Ngữ cảnh bảo mật của truy vấn materialized view; không có incremental | S2 |
| Virtual/stored, mặc định, giới hạn biểu thức | S3 |
| Trigger theo hàng/câu lệnh, transition table, `TRUNCATE` | S4 |
| Materialized view: dữ liệu chỉ mới tới lần refresh | S5 |
| pg_ivm: phiên bản, cơ chế, khoá, giới hạn | S6 |
| Điều kiện HOT, `fillfactor` | S7 |
| PostgreSQL 18: virtual generated column mặc định | S8 |
| Số đo, lỗi, kế hoạch, pgbench | Tự chạy trên 19.0, 2026-12-24 |
| ◇ Trần thông lượng theo thời gian giữ khoá; lời giải thích bậc hai; đánh giá lại `total+x`; hành vi ở `REPEATABLE READ`; deadlock giữa hai lô | Kiến thức nền, chưa kiểm trong bài này |

- **S1** — https://www.postgresql.org/docs/19/sql-refreshmaterializedview.html
- **S2** — https://www.postgresql.org/docs/19/sql-creatematerializedview.html
- **S3** — https://www.postgresql.org/docs/19/ddl-generated-columns.html
- **S4** — https://www.postgresql.org/docs/19/sql-createtrigger.html
- **S5** — https://www.postgresql.org/docs/19/rules-materializedviews.html
- **S6** — https://github.com/sraoss/pg_ivm
- **S7** — https://www.postgresql.org/docs/19/storage-hot.html
- **S8** — https://www.postgresql.org/docs/release/18.0/

> Lưu ý trung thực: (1) Benchmark ngắn (8 giây, 2 vòng) trên máy 2 vCPU đang chạy việc khác; vòng một và hai của "một hàng tổng" lệch nhau đáng kể. (2) Một lần chạy sớm của ca trigger theo hàng với 200 000 hàng cho 80 giây, khác 305 giây ở loạt đo sạch; tôi chưa giải thích được khác biệt, dù loạt 25k–200k cho quy luật bậc hai nhất quán. (3) pg_ivm chưa chạy. (4) Binary PostgreSQL lấy từ gói npm `@embedded-postgres/linux-x64`.
