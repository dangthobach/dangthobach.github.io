---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, normalization, functional-dependency, bcnf, schema-design, foundations, learning]
aliases: [Chuẩn hoá, Normalization, Phụ thuộc hàm, Functional dependency, BCNF, 3NF synthesis]
---

# F-04 — Chuẩn hoá: từ phụ thuộc hàm tới BCNF

> **Bài này dành cho ai?** Bạn "chuẩn hoá theo cảm tính" và thường đúng, nhưng muốn có thuật toán để kiểm một thiết kế, biết khi nào chuẩn hoá tiếp sẽ làm **mất** một ràng buộc, và nói được vì sao.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Nền: [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]] (key, projection, join) và [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Phụ thuộc hàm là gì, và suy ra mọi phụ thuộc kéo theo bằng cách nào?
> 2. Tìm candidate key bằng thuật toán ra sao, vì sao có thể bùng nổ?
> 3. 2NF, 3NF, BCNF khác nhau đúng ở điều kiện nào?
> 4. Khi nào tách bảng làm **sinh ra hàng giả**?
> 5. Vì sao BCNF đôi khi không giữ được một ràng buộc, và cứu bằng gì?
> 6. 4NF, 5NF bắt lỗi gì mà phụ thuộc hàm không thấy?

> [!summary] TL;DR (7 dòng)
> 1. Chuẩn hoá = **mỗi sự kiện ghi đúng một chỗ**. Công cụ chính xác hoá "sự kiện" là phụ thuộc hàm.
> 2. Bao đóng thuộc tính `X⁺` trả lời được: X có phải superkey không, phụ thuộc này có suy ra được không.
> 3. BCNF: mọi phụ thuộc không tầm thường có vế trái là superkey. 3NF nới cho thuộc tính thuộc candidate key.
> 4. Phân rã phải **lossless**; nên **bảo toàn phụ thuộc**.
> 5. 3NF luôn đạt được cả hai; BCNF luôn lossless được nhưng có thể mất bảo toàn phụ thuộc.
> 6. 4NF/5NF xử lý phụ thuộc đa trị và phụ thuộc join.
> 7. Chuẩn hoá tối ưu cho **đúng khi ghi**, không hứa nhanh khi đọc.

---

## 0. Ẩn dụ: sổ địa chỉ chép tay

Nếu địa chỉ của một người được chép vào mọi thiệp mời đã lưu, khi người đó chuyển nhà bạn phải sửa hết; sót một cái là có hai "sự thật". Bỏ hết thiệp của họ thì mất luôn địa chỉ. Muốn ghi địa chỉ người chưa được mời lần nào thì không có chỗ. Đó là ba **anomaly**: update, delete, insert. Lời giải: một cuốn sổ địa chỉ riêng.

---

## 1. Phụ thuộc hàm

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lý thuyết chuẩn hoá ổn định từ thập niên 1970. Phần PostgreSQL (extended statistics, ràng buộc) chạy trên **16.16**, gói chính thức của bản phân phối (`postgresql-16` 16.16-0ubuntu0.24.04.1, kho Ubuntu).

`X → Y` trên relation R: trong **mọi** instance hợp lệ, hai tuple bằng nhau trên X thì bằng nhau trên Y [S3]. Giống key, đây là tuyên bố nghiệp vụ: dữ liệu hiện tại chỉ **bác bỏ** được, không chứng minh được.

```sql
-- bác bỏ giả thuyết customer_id → customer_city
select customer_id from order_line_flat
 group by 1 having count(distinct customer_city) > 1;
```

(`count(distinct)` bỏ qua NULL [S6]; cột nullable cần xử lý riêng.)

### 1.1 Tiên đề Armstrong

Theo [S3].

| Tiên đề | Nội dung |
|---|---|
| Phản xạ | Y ⊆ X thì X → Y (tầm thường) |
| Tăng trưởng | X → Y thì XZ → YZ |
| Bắc cầu | X → Y, Y → Z thì X → Z |

Ba luật này **đúng đắn và đầy đủ**: suy ra được đúng những gì kéo theo logic [S3].

### 1.2 Bao đóng thuộc tính: thuật toán làm việc

Thay vì liệt kê `F⁺` (có thể lớn theo cấp mũ), tính `X⁺`: bắt đầu với X, lặp "vế trái nằm trong tập thì thêm vế phải" đến khi không đổi. Đơn giản là O(n·m) (n thuộc tính, m phụ thuộc), có bản tuyến tính [S3].

```python
from itertools import combinations

def closure(x, fds):
    res, changed = set(x), True
    while changed:
        changed = False
        for lhs, rhs in fds:
            if lhs <= res and not rhs <= res:
                res |= rhs
                changed = True
    return res

def candidate_keys(R, fds):          # vét cạn, chỉ cho lược đồ nhỏ
    keys = []
    for k in range(1, len(R) + 1):
        for c in combinations(sorted(R), k):
            s = set(c)
            if not any(key <= s for key in keys) and closure(s, fds) == R:
                keys.append(s)
    return keys
```

Chạy với `R = {order_id, sku, qty, sku_name, customer_id, customer_city}` và `{order_id,sku}→qty, sku→sku_name, order_id→customer_id, customer_id→customer_city` cho đúng một key `{order_id, sku}`; ba phụ thuộc sau vi phạm BCNF.

### 1.3 Canonical cover

Trước khi thiết kế, rút tập phụ thuộc về dạng tối giản: bỏ thuộc tính thừa ở hai vế, gộp các phụ thuộc cùng vế trái, bỏ phụ thuộc suy ra được [S3]. Đây là đầu vào của thuật toán tổng hợp 3NF.

---

## 2. Các dạng chuẩn

| Dạng | Điều kiện (diễn đạt ngắn) | Lỗi bị loại |
|---|---|---|
| 1NF | Mỗi bản ghi cùng số field, không nhóm lặp [S2]; theo Codd: mọi domain đơn [S1] | Danh sách nhét trong một ô |
| 2NF | 1NF và thuộc tính non-key không phụ thuộc **một phần** key ghép [S2] | Tên sản phẩm lặp ở mỗi dòng đơn |
| 3NF | Với mọi `X → A`: tầm thường, **hoặc** X superkey, **hoặc** A thuộc một candidate key [S3] | Phụ thuộc bắc cầu |
| BCNF | Với mọi `X → Y` không tầm thường: X superkey [S3] | Mọi dư thừa do phụ thuộc hàm |
| 4NF | Không gộp hai sự kiện đa trị độc lập [S2] | Tích chéo kỹ năng × ngôn ngữ |
| 5NF | Không tái dựng được từ các bảng nhỏ hơn (trừ khi chung key) [S2] | Quy tắc vòng ba chiều |

Câu vè của Kent cho 2NF và 3NF: thuộc tính non-key phụ thuộc vào "cả key" và không gì khác [S2].

**1NF và kiểu phức hợp.** ◇ "Atomic" là tương đối: một `jsonb` hay mảng là một giá trị nếu database không cần nhìn vào trong để giữ ràng buộc. Khi bạn bắt đầu join, lọc, khai duy nhất hay tham chiếu vào phần tử bên trong, nó đã là nhóm lặp trá hình.

![[Database-Mastery/assets/dbm-f-04-phan-ra-theo-fd.svg]]

### 2.1 Ba anomaly, tái hiện

```sql
create table order_line_flat(order_id int, sku text, qty int, sku_name text,
  customer_id int, customer_city text, primary key(order_id,sku));
insert into order_line_flat values
 (1,'A',2,'Bút',10,'HN'),(1,'B',1,'Vở',10,'HN'),
 (2,'A',5,'Bút',11,'HCM'),(3,'C',1,'Thước',10,'HN');

update order_line_flat set sku_name='Bút bi' where order_id=1 and sku='A';
select sku from order_line_flat group by sku
 having count(distinct sku_name)>1;            -- A: hai tên cho một SKU
delete from order_line_flat where order_id=3;  -- mất luôn thông tin về SKU C
```

Database không báo lỗi nào: ràng buộc duy nhất nó biết là primary key.

---

## 3. Phân rã: hai tính chất phải kiểm

**Lossless join.** Join các mảnh phải cho lại đúng relation gốc. Với hai mảnh, điều kiện đủ: `R1 ∩ R2 → R1` hoặc `R1 ∩ R2 → R2` [S3].

**Bảo toàn phụ thuộc.** Mỗi phụ thuộc gốc kiểm được (trực tiếp hoặc suy ra) chỉ từ các phụ thuộc nằm trong từng mảnh, tức không cần join lúc ghi [S3].

| | Lossless | Bảo toàn phụ thuộc | Chi phí |
|---|---|---|---|
| Tổng hợp 3NF | Luôn | Luôn | Đa thức [S3] |
| Phân rã BCNF | Luôn | Không bảo đảm | Tệ nhất cấp mũ; có biến thể đa thức nhưng dễ tách quá tay [S3] |

### 3.1 Thuật toán tổng hợp 3NF (dạng giáo trình [S3], gốc từ Bernstein [S5])

1. Lấy canonical cover.
2. Mỗi phụ thuộc `X → Y` tạo mảnh `X ∪ Y`, trừ khi đã có mảnh chứa nó.
3. Nếu chưa mảnh nào chứa candidate key, thêm một mảnh gồm một key.
4. Bỏ mảnh bị mảnh khác chứa [S3].

Bài báo năm 1976 của Bernstein [S5] không có bước 3 và không bàn về lossless join; bước này là phần bổ sung ở dạng giáo trình để bảo đảm lossless.

◇ Bước 3 là chỗ người thiết kế tay hay quên: đó chính là bảng "nối", như `order_line`.

---

## 4. Những vấn đề hóc búa

Lab **đã chạy thật** trên PostgreSQL 16.16 và Python 3 ngày 2026-12-24.

### 4.1 Phân rã mất thông tin: nhiều hàng hơn mà biết ít hơn

**Hiện tượng.**

```sql
create table emp(name text, dept text, city text);
insert into emp values ('An','IT','HN'),('Binh','HR','HN');
select n.name,d.dept,n.city
  from (select name,city from emp) n
  join (select dept,city from emp) d using(city);   -- 4 hàng
```

![[Database-Mastery/assets/dbm-f-04-phan-ra-mat-thong-tin.svg]]

**Cơ chế.** `city` không xác định `name` cũng không xác định `dept`, nên join ghép mọi người với mọi phòng cùng thành phố. Liên kết "ai thuộc phòng nào" đã mất vĩnh viễn.

**Trong thực tế.** ◇ Lỗi này hiếm khi nằm ở DDL mà ở **truy vấn**: join hai bảng qua một cột không phải key (join theo `customer_id` giữa hai bảng đều một-nhiều) sinh đúng kiểu hàng giả này.

**Phát hiện.** Sau migration tách bảng, đối soát hai chiều: `(select * from gốc except all select * from join_lại)` và chiều ngược lại phải cùng rỗng. Chỉ so một chiều hoặc chỉ so `count(*)` là không đủ.

### 4.2 Candidate key bùng nổ

**Hiện tượng.** Công cụ "tìm mọi key" treo trên lược đồ vài chục cột.

**Cơ chế.** Cho n cặp thuộc tính thay thế nhau (`a_i → b_i`, `b_i → a_i`): mỗi key chọn một trong hai ở mỗi cặp, có 2ⁿ candidate key. Chạy đoạn Python mục 1.2: n=3 cho **8** key, n=10 cho **1024**. Vì tìm key khó, ngay việc **kiểm 3NF** là NP-hard, trong khi kiểm BCNF trên lược đồ gốc là đa thức (chỉ cần xét các phụ thuộc đã khai; lối tắt này không còn đúng trên các mảnh sau khi tách) [S3].

**Thực tế.** ◇ Lược đồ nghiệp vụ thường ít key. Gặp nhiều mã thay thế nhau (id nội bộ, mã đối tác, mã hiển thị), hãy chọn một surrogate và khai `UNIQUE` cho **từng** key còn lại; quên một cái là mở đường cho trùng.

### 4.3 BCNF đánh mất một ràng buộc

**Hiện tượng.** Quy tắc: mỗi giáo viên dạy một môn (`teacher → course`); mỗi sinh viên học mỗi môn với một giáo viên (`(student, course) → teacher`). Bảng `(student, course, teacher)` ở 3NF nhưng không BCNF vì `teacher` không phải superkey.

Tách theo BCNF:

```sql
create table teaches(teacher text primary key, course text not null);
create table studies(student text, teacher text references teaches,
                     primary key(student,teacher));
insert into teaches values ('Lan','DB'),('Minh','DB');
insert into studies values ('An','Lan'),('An','Minh');   -- cả hai hợp lệ
select s.student,t.course,count(*) from studies s
  join teaches t using(teacher) group by 1,2;            -- An | DB | 2
```

![[Database-Mastery/assets/dbm-f-04-bcnf-va-3nf.svg]]

**Cơ chế.** `(student, course) → teacher` có thuộc tính nằm ở hai bảng; không index nào trên một bảng kiểm được nó.

**Cách cứu: giữ dư thừa nhưng khoá nó lại.**

```sql
create table teaches2(teacher text primary key, course text not null,
                      unique(teacher,course));
create table studies2(student text, course text, teacher text not null,
  primary key(student,course),
  foreign key(teacher,course) references teaches2(teacher,course));
insert into studies2 values ('An','DB','Lan');
insert into studies2 values ('An','DB','Minh'); -- ERROR: PK (student, course)
insert into studies2 values ('An','OS','Minh'); -- ERROR: FK (teacher, course)
```

`course` lặp lại trong `studies2`, nhưng FK ghép buộc nó luôn khớp với `teaches2`. Cả hai phụ thuộc được ép **khai báo**, không trigger.

**Giới hạn.** Thêm một unique index "thừa" trên `teaches2`; đổi môn của giáo viên phải xử lý các hàng con (`ON UPDATE CASCADE` hoặc cấm). Mẫu này chỉ cứu được khi phần dư thừa biểu diễn được thành FK.

### 4.4 Phụ thuộc đa trị: 4NF

**Hiện tượng.** Bảng `(emp, skill, lang)` với kỹ năng và ngôn ngữ **độc lập**. An có 3 kỹ năng, 2 ngôn ngữ: cần **6** hàng, trong khi hai bảng riêng cần 3 + 2 = **5**, và khoảng cách tăng theo tích so với tổng [S2].

Mọi cột đều thuộc key nên bảng **đã ở BCNF**, vẫn lỗi:

```sql
create table esl(emp text, skill text, lang text);
insert into esl select 'An', s, l
  from unnest(array['java','go','sql']) s, unnest(array['en','vi']) l;
delete from esl where skill='go' and lang='en';
select count(*) from (                        -- 1: một tổ hợp bị thiếu
  select a.emp,a.skill,b.lang from esl a join esl b using(emp)
  except select emp,skill,lang from esl) x;
```

Bây giờ bảng ngụ ý An dùng Go bằng tiếng Việt mà không bằng tiếng Anh, một điều vô nghĩa. **Cơ chế:** phụ thuộc đa trị `emp ↠ skill` đòi mọi tổ hợp [S3]; ◇ không ràng buộc khai báo thông thường nào ép được. **Xử lý:** tách `(emp, skill)` và `(emp, lang)`.

**5NF** xử lý trường hợp có quy tắc vòng: đại lý bán sản phẩm và đại diện hãng làm ra nó thì bán sản phẩm đó cho hãng ấy. Khi quy tắc **đúng**, cần đủ ba bảng hai cột; hai bảng là không đủ vì suy ra sự kiện sai [S2]. Khi quy tắc **không** đúng, tách ba là mất thông tin. Quyết định nằm ở nghiệp vụ.

### 4.5 Phụ thuộc hàm làm optimizer ước lượng sai

**Hiện tượng.** Lọc trên hai cột tương quan chặt (quận xác định tỉnh), planner ước lượng ít hơn thực tế khoảng một trăm lần.

```sql
create table addr(id int, district int, province int);
insert into addr select g, g%1000, (g%1000)/10 from generate_series(1,1000000) g;
analyze addr;
explain analyze select * from addr where district=123 and province=12;
```

| Trạng thái | rows ước lượng | rows thực |
|---|---|---|
| Thống kê mặc định | 10 | 1000 |
| Sau `create statistics addr_fd (dependencies) on district, province from addr; analyze addr;` | 995 | 1000 |
| `district=123 and province=55` (mâu thuẫn) | 995 | **0** |

**Cơ chế.** Mặc định planner coi điều kiện độc lập và nhân selectivity. Extended statistics đo mức độ phụ thuộc (ở đây `degree = 1.000000`) và hiệu chỉnh [S4]. Schema phi chuẩn hoá (lưu cả quận lẫn tỉnh trên cùng hàng) chính là nơi tương quan này xuất hiện.

**Giới hạn.** Chỉ áp dụng cho điều kiện bằng với hằng và `IN` hằng; không cho range, `LIKE`, cột so cột. Planner giả định các điều kiện **tương thích**, nên trường hợp mâu thuẫn bị ước lượng cao [S4].

**Phát hiện.** So `rows=` ước lượng với `actual rows` trên node quét có từ hai điều kiện trở lên.

### 4.6 Chuẩn hoá không bắt được thời gian

**Hiện tượng.** `product(sku, price)` chuẩn hoá hoàn hảo, `order_line(order_id, sku, qty)` join lên để lấy giá. Đổi giá là **lịch sử đơn hàng đổi theo**.

**Nguyên nhân.** Giá niêm yết hiện tại và giá đã chốt của một dòng đơn là **hai sự kiện khác nhau**: `sku → current_price` và `(order_id, sku) → agreed_price`. Lưu `unit_price` trên `order_line` **không** phải phi chuẩn hoá. Sai lầm là đồng nhất hai thuộc tính vì chúng trùng giá trị tại thời điểm chèn.

**Kiểm nhanh.** Với mỗi cột "chép lại", hỏi: nếu nguồn đổi, bản sao **có nên** đổi theo không? Có: đó là dư thừa, phải có cơ chế đồng bộ. Không: đó là sự kiện riêng, đặt tên cho đúng (`price_at_order`).

---

## 5. Quy trình thiết kế dùng được

1. Liệt kê sự kiện nghiệp vụ bằng câu: "mỗi X có đúng một Y".
2. Viết thành phụ thuộc hàm; hỏi ngược "có ngoại lệ không? theo thời gian thì sao?".
3. Tính candidate key; khai tất cả.
4. Đưa về BCNF.
5. Nếu mất phụ thuộc, giữ 3NF hoặc dùng FK ghép như mục 4.3.
6. Tìm các sự kiện đa trị độc lập bị gộp.
7. Chỉ sau đó mới cân nhắc phi chuẩn hoá, dựa trên số đo.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Chuẩn hoá làm chậm"
> Nó làm **một số truy vấn đọc** cần nhiều join hơn [S2]; bù lại ◇ ghi ít hơn, hàng hẹp hơn, cache hiệu quả hơn. Phải đo trên workload.

> [!question]- "Có surrogate id thì bảng tự động ở 3NF"
> Surrogate key không xoá phụ thuộc `sku → sku_name`. Dạng chuẩn xét trên **mọi** candidate key và mọi phụ thuộc.

> [!question]- "BCNF luôn tốt hơn 3NF"
> Không khi nó làm mất khả năng ép ràng buộc.

> [!question]- "Không có NULL, không trùng hàng là đã chuẩn"
> Dư thừa nằm ở phụ thuộc, không nhìn thấy bằng hai dấu hiệu đó.

> [!question]- "JSON cột là vi phạm 1NF, cấm dùng"
> Tuỳ bạn có cần database hiểu và ràng buộc phần bên trong không.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. `R(A,B,C,D)`, `A→B, B→C`. Key? Dạng chuẩn?
> `A⁺ = ABC`, thiếu D, key là `AD`. `A→B` phụ thuộc một phần key: chỉ đạt 1NF.

> [!question]- Câu 2. Tách câu 1 về BCNF.
> `R1(B,C)`, `R2(A,B)`, `R3(A,D)`. Lossless và giữ được cả hai phụ thuộc.

> [!question]- Câu 3. `(course, time) → room`, `(room, time) → course`. Có key nào?
> `{course,time}` và `{room,time}`. Cả hai phụ thuộc có vế trái là superkey: BCNF.

> [!question]- Câu 4. Vì sao đối soát bằng `count(*)` không phát hiện được phân rã mất thông tin ở mọi trường hợp?
> Số hàng có thể trùng trong khi nội dung khác; phải dùng `except all` hai chiều.

> [!question]- Câu 5. Bảng `(student, hobby, phone)`, hobby và phone độc lập. Sửa?
> Vi phạm 4NF. Tách `(student, hobby)` và `(student, phone)`.

> [!question]- Câu 6. Planner ước lượng thấp trên `country='VN' and currency='VND'`. Làm gì?
> `CREATE STATISTICS ... (dependencies)` rồi `ANALYZE`; cân nhắc `mcv` cho các tổ hợp phổ biến [S4].

---

## 8. Checklist thực hành

- [ ] Mỗi bảng viết được một câu "một hàng nghĩa là ...".
- [ ] Mọi candidate key được khai `UNIQUE`.
- [ ] Không có cột non-key xác định cột non-key khác mà không có lý do ghi lại.
- [ ] Hai quan hệ nhiều-nhiều độc lập không chung bảng.
- [ ] Migration tách bảng có đối soát `except all` hai chiều.
- [ ] Cột chép lại được phân loại: sự kiện lịch sử hay dư thừa cần đồng bộ.
- [ ] Cột tương quan được lọc cùng nhau có extended statistics.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]]
- [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

Mọi URL dưới đây đã được mở để đối chiếu ngày 2026-12-24.

| Mã | Khẳng định trong bài | Nguồn (URL) |
|---|---|---|
| S1 | Normal form của Codd: chỉ domain đơn | https://www.engineering.upenn.edu/~zives/03f/cis550/codd.pdf |
| S2 | 1NF–3NF, 4NF, 5NF và ví dụ; đánh đổi ghi/đọc (W. Kent) | https://www.bkent.net/Doc/simple5.htm |
| S3 | Tiên đề Armstrong; bao đóng; canonical cover; 3NF/BCNF; lossless; bảo toàn phụ thuộc; độ phức tạp; tổng hợp 3NF (slide CS480, UIC) | https://www.cs.uic.edu/~bglavic/cs480/2025-spring/pdfs/slides/ch06-db-design-handout.pdf |
| S4 | Extended statistics `dependencies`, giới hạn; `mcv` | https://www.postgresql.org/docs/19/planner-stats.html |
| S5 | Thuật toán tổng hợp 3NF gốc của Bernstein (1976), chưa gồm bước thêm key | https://www.comp.nus.edu.sg/~lingtw/papers/bernstein.pdf |
| S6 | `count(distinct)` và aggregate bỏ qua NULL | https://www.postgresql.org/docs/19/functions-aggregate.html |
| Lab | Kết quả lab SQL và Python | Tự chạy: PostgreSQL 16.16 (gói Ubuntu) và Python 3, 2026-12-24 |
| ◇ | Các chỗ đánh dấu ◇ trong bài | Kiến thức nền hoặc khuyến nghị, chưa đối chiếu nguồn |

> Quy ước nguồn: đoạn không gắn mã [S#] là kết quả quan sát trong lab (dòng Lab), ví dụ minh hoạ, ẩn dụ, hoặc suy luận trực tiếp từ các mục đã dẫn; khẳng định nền chưa đối chiếu được đánh dấu ◇.

> Lưu ý trung thực: (1) Nguồn S3 là slide môn học, không phải paper gốc. (2) Ví dụ giáo viên–môn–sinh viên là ví dụ kinh điển trong giáo trình ◇; SQL và cách cứu bằng FK ghép đã được chạy kiểm. (3) Số ước lượng `rows` phụ thuộc mẫu `ANALYZE`, chạy lại có thể lệch nhẹ. (4) Quy trình thiết kế, checklist và tự kiểm tra là khuyến nghị và suy luận từ định nghĩa.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven|F-03 Ràng buộc toàn vẹn: database hay ứng dụng?]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
