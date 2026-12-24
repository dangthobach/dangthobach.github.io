---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, data-modeling, er-model, conceptual-modeling, schema-design, cardinality, postgresql, foundations, learning]
aliases: [Mô hình hoá khái niệm, Entity Relationship model, ER tới schema, Cardinality và participation, Fan trap và chasm trap trong ER]
---

# F-11 — Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema

> **Bài này dành cho ai?** Bạn thiết kế bảng thành thạo nhưng thường đi thẳng từ màn hình hay API xuống DDL. Bài này bàn về bước ở giữa: nói đúng nghiệp vụ trước, rồi theo dõi xem **quy tắc nào sống sót** khi chuyển thành bảng, và quy tắc nào âm thầm rơi mất.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Liên quan: [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He]], [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]], [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một thứ là thực thể, thuộc tính hay quan hệ: phân biệt bằng câu hỏi nào?
> 2. Cardinality và participation khác nhau ra sao, và vì sao hai người đọc cùng một sơ đồ lại hiểu ngược?
> 3. Ánh xạ ER sang bảng làm mất những ràng buộc nào?
> 4. "Mỗi lớp phải có ít nhất một giảng viên" ép bằng gì, và vì sao trigger ngây thơ sai khi có đồng thời?
> 5. Vì sao thay khoá ghép bằng `id` có thể làm mất một quy tắc nghiệp vụ?
> 6. Khi nào một quan hệ ba ngôi không tách được thành ba quan hệ hai ngôi?

> [!summary] TL;DR
> 1. Mô hình khái niệm ghi **sự vật, liên hệ và luật đếm**, độc lập với bảng và index.
> 2. Cận trên bằng 1 thường thành PK/UNIQUE/FK; cận dưới bằng 1 ở phía "một" **không** có cú pháp khai báo trực tiếp trong PostgreSQL (trừ mẹo FK ngược khi có con "đại diện", mục 3.1).
> 3. Định danh là quyết định mô hình: thực thể yếu mang khoá của chủ, nhờ đó ràng buộc dọc theo chu trình được giữ miễn phí.
> 4. Trigger hoãn kiểm được cận dưới, nhưng phải **ghi vào hàng cha** (hoặc dùng `SERIALIZABLE`) mới đúng khi đồng thời.
> 5. Quan hệ ba ngôi là một sự kiện; ba bảng hai cột có thể sinh ra sự kiện chưa từng xảy ra.
> 6. Đường đi trên sơ đồ không tự là một quan hệ (fan trap, chasm trap).
> 7. Chữ "hiện tại" trong yêu cầu thường biến N-N theo lịch sử thành 1-N tại một thời điểm.

---

## 0. Ẩn dụ: bản vẽ kiến trúc và bản vẽ thi công

Bản vẽ kiến trúc nói có mấy phòng, cửa nào thông phòng nào. Bản vẽ thi công nói gạch gì, ống đi đâu. Nhảy thẳng vào thi công thì tới lúc xây xong mới biết phòng ngủ không có cửa. ER là bản vẽ kiến trúc; DDL là bản vẽ thi công. Khác biệt đáng chú ý: khi chuyển bản vẽ, một số ghi chú ("phòng này **phải** có cửa sổ") không có ô nào trong biểu mẫu thi công để điền.

---

## 1. Từ vựng của mô hình khái niệm

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL hiện hỗ trợ 15 tới 19, bản mới nhất 19.0 [S8]. Mọi lab trong bài chạy trên **16.16** (gói của Ubuntu), nên chỉ dùng tính năng có từ 16. Ràng buộc thời gian của PostgreSQL 18 đã bàn ở [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]].

Chen đề xuất mô hình entity-relationship năm 1976 và phân nhiều tầng nhìn: sự vật trong đầu con người, cấu trúc thông tin, rồi mới tới cấu trúc dữ liệu không phụ thuộc và phụ thuộc đường truy cập [S1].

| Khái niệm | Nghĩa | Ví dụ (trung tâm đào tạo) |
|---|---|---|
| Entity type | Loại sự vật phân biệt được từng cá thể | Course, Student |
| Relationship type | Liên hệ giữa các thực thể; mỗi thực thể giữ một **role** [S1] | Student *ghi danh* Offering |
| Attribute | Giá trị mô tả thực thể hoặc quan hệ | ngày khai giảng, điểm |
| Weak entity | Được nhận diện một phần nhờ quan hệ với thực thể khác [S1] | Offering số 2 **của** course DB |
| Degree | Số thực thể tham gia một quan hệ | hai ngôi, ba ngôi |

Thuộc tính còn chia: **composite** (địa chỉ gồm phố, quận), **multivalued** (nhiều số điện thoại), **derived** (tuổi suy từ ngày sinh).

### 1.1 Thực thể, thuộc tính hay quan hệ?

Cách làm dùng được: viết nghiệp vụ thành **câu sự kiện**, rồi hỏi ba câu cho mỗi danh từ.

| Câu hỏi | Nếu "có" |
|---|---|
| Nó có định danh riêng, người ta hỏi "cái nào"? | Thực thể |
| Nó có thuộc tính hoặc quan hệ của riêng nó? | Thực thể, không phải cột |
| Bỏ hết các bên liên quan thì nó còn nghĩa không? | Không: nó là quan hệ hoặc thực thể yếu |

"Phòng học" là một cột `room text` cho tới khi cần sức chứa hoặc lịch bảo trì. "Ghi danh" là quan hệ cho tới khi nó có điểm, học phí, lịch sử trạng thái, và có thứ khác trỏ tới nó (hoá đơn): lúc đó nó là **associative entity**.

### 1.2 Cardinality và participation

Hai con số trả lời hai câu khác nhau. **Cardinality** là số tối đa (1 hay N). **Participation** là số tối thiểu: 0 (tuỳ chọn) hay 1 (bắt buộc). Cặp `0..1` nghĩa là tối thiểu 0, tối đa 1 [S7].

Cái bẫy là **đặt con số ở đầu nào** [S13]:

| Kiểu | Con số cạnh thực thể E nói gì |
|---|---|
| Look-across (UML multiplicity, nhiều sách) | Với một thực thể **bên kia**, có bao nhiêu E |
| Look-here (cặp `(min,max)`) | Một thực thể **E** tham gia bao nhiêu lần |

Với quan hệ ba ngôi, số đặt cạnh C được đọc là số C khả dĩ khi đã cố định A và B [S7]. Quy tắc thực hành: mỗi đường nối ghi kèm **hai câu tiếng Việt** ("một lớp có từ 1 tới 3 giảng viên"; "một giảng viên dạy 0 tới nhiều lớp"). Câu chữ không đọc ngược được.

---

## 2. Ánh xạ ER sang lược đồ quan hệ

![[Database-Mastery/assets/dbm-f-11-01-er-toi-bang.svg]]

| Cấu trúc ER | Ánh xạ chuẩn | Giữ được | Rơi mất |
|---|---|---|---|
| Thực thể mạnh | Một bảng, PK | Định danh | Định danh tự nhiên nếu chỉ khai surrogate |
| Thực thể yếu | PK = (PK chủ, khoá bộ phận), FK tới chủ | Phụ thuộc tồn tại | Không |
| 1-N | FK ở phía N; `NOT NULL` nếu bắt buộc | Tối đa 1; tối thiểu 1 của phía N | Tối thiểu 1 của phía "một" |
| 1-1 | FK + `UNIQUE`; hoặc PK chung | Tối đa 1 hai phía | Bắt buộc **cả hai** phía (trừ khi thêm FK hai chiều hoãn được) |
| N-N | Bảng nối, PK ghép | Không trùng cặp | Mọi cận dưới, cận trên khác N |
| Multivalued | Bảng con (chủ, giá trị) | Không trùng giá trị | "Ít nhất một", "nhiều nhất k" |
| n-ary | Bảng có n FK; khoá theo phụ thuộc hàm thật | Bộ n là một sự kiện | Cận trên theo từng tổ hợp nếu quên `UNIQUE` |
| Phân cấp ISA | Ba chiến lược, xem [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh]] | Tuỳ chiến lược | Disjoint/total thường phải tự ép |

Thực thể yếu phụ thuộc tồn tại vào chủ: xoá chủ kéo theo xoá nó [S1], tương ứng `ON DELETE CASCADE`. Nhưng "yếu" (định danh mượn) và "bắt buộc có cha" (`NOT NULL` FK) là hai chuyện: một đơn hàng phải có khách nhưng vẫn có mã riêng.

```sql
create table course(course_code text primary key, title text not null);
create table offering(course_code text references course, seq int check (seq>0),
  starts_on date not null, primary key(course_code,seq));          -- thực thể yếu
create table instructor(instructor_id int generated always as identity primary key,
  full_name text not null);
create table instructor_phone(instructor_id int references instructor on delete cascade,
  phone text, primary key(instructor_id,phone));                   -- multivalued
create table teaching(course_code text, seq int, instructor_id int references instructor,
  primary key(course_code,seq,instructor_id),                      -- N-N
  foreign key(course_code,seq) references offering on delete cascade);
create table student(student_id int primary key, full_name text not null);
```

**Vì sao cận dưới rơi mất?** Foreign key đi từ con lên cha: nó kiểm "hàng con có cha không". Câu "hàng cha có con không" đi chiều ngược, và đích của FK phải là PK, unique constraint hoặc unique index không partial [S9]; không thể trỏ từ `offering` vào "bất kỳ hàng nào" của `teaching`. `CHECK` cũng không cứu được vì PostgreSQL không hỗ trợ `CHECK` tham chiếu dữ liệu ngoài hàng đang ghi [S9]. Công cụ đúng theo chuẩn SQL là **assertion**, mà PostgreSQL liệt kê là tính năng chưa hỗ trợ (F521) [S3].

Đây không còn là giới hạn của mọi RDBMS: Oracle AI Database có `CREATE ASSERTION`, hoãn được tới commit [S4], từ bản 23.26.1 [S5]:

```sql
-- Oracle, CHƯA chạy trong lab này
create assertion offering_has_teacher check (
  all (select course_code, seq from offering) o
  satisfy (exists (select 1 from teaching t
                    where t.course_code=o.course_code and t.seq=o.seq))
) deferrable initially deferred;
```

Tài liệu tham chiếu liệt kê nhiều hạn chế (không aggregate, không outer join, chỉ hỗ trợ isolation `READ COMMITTED`) [S4], nên nó diễn đạt được "ít nhất một" nhưng không trực tiếp diễn đạt "tổng không vượt hạn mức".

---

## 3. Những vấn đề hóc búa

Lab SQL **đã chạy thật** trên PostgreSQL 16.16 ngày 2026-12-24.

### 3.1 Cận dưới: "lớp nào cũng phải có giảng viên"

**Hiện tượng.** Lớp không có giảng viên xuất hiện trong báo cáo dù "UI đã bắt buộc chọn".

**Bước 1: trigger hoãn.** Lúc chèn `offering`, `teaching` chưa thể tồn tại (FK), nên phải kiểm ở commit. PostgreSQL có **constraint trigger**: chỉ `AFTER ... FOR EACH ROW`, khai `DEFERRABLE INITIALLY DEFERRED` để chạy cuối giao dịch [S2].

```sql
create table offering(offering_id int primary key, ver int not null default 0);
create table teaching(offering_id int references offering on delete cascade,
  instructor_id int, primary key(offering_id,instructor_id));

create function require_teacher(p int) returns void language plpgsql as $$
begin
  if exists(select 1 from offering where offering_id=p)
     and not exists(select 1 from teaching where offering_id=p) then
    raise exception 'offering % has no instructor', p using errcode='23514';
  end if;
end $$;
create function trg_offering() returns trigger language plpgsql as $$
begin perform require_teacher(new.offering_id); return null; end $$;
create function trg_teaching() returns trigger language plpgsql as $$
begin perform require_teacher(old.offering_id); return null; end $$;

create constraint trigger offering_min1 after insert on offering
  deferrable initially deferred for each row execute function trg_offering();
create constraint trigger teaching_min1 after delete or update on teaching
  deferrable initially deferred for each row execute function trg_teaching();
```

Chèn `offering` không có giảng viên: câu lệnh báo thành công, `COMMIT` ném lỗi. Cần **cả hai** trigger: thiếu cái ở phía cha thì lớp mới tạo lọt; thiếu cái ở phía con thì xoá giảng viên cuối lọt.

**Bước 2: đồng thời phá nó.** Lớp có đúng hai giảng viên; hai phiên, mỗi phiên xoá một người, giữ giao dịch 1 giây rồi commit.

![[Database-Mastery/assets/dbm-f-11-02-can-duoi-dong-thoi.svg]]

**Cơ chế.** Mỗi trigger đếm trên dữ liệu chưa gồm lệnh xoá chưa commit của phiên kia. Hai lệnh `DELETE` đụng hai hàng khác nhau nên không chờ nhau. Đó là write skew.

**Bước 3: hai cách vá, chỉ một đủ.** Đổi thân hàm `require_teacher`:

```sql
-- (a) khoá hàng cha rồi mới đếm
perform 1 from offering where offering_id=p for no key update;
-- (b) ghi vào hàng cha rồi mới đếm
update offering set ver=ver+1 where offering_id=p;
-- cả hai: if found and not exists(select 1 from teaching where offering_id=p) then raise ...
```

| Cách | `READ COMMITTED` | `REPEATABLE READ` | `SERIALIZABLE` |
|---|---|---|---|
| Chỉ đếm | còn **0** | còn **0** | còn 1 (lỗi serialize) |
| `FOR NO KEY UPDATE` | còn 1 | còn **0** | còn 1 |
| `UPDATE ver` | còn 1 | còn 1 | còn 1 |

Ô đáng chú ý là **khoá cha ở `REPEATABLE READ` vẫn sai**. Phiên B chờ được khoá, nhưng vì A chỉ **khoá** chứ không sửa hàng cha nên không có lỗi serialization (tài liệu nói lỗi xảy ra khi bên trước thật sự update hoặc delete hàng, không phải chỉ khoá [S10]), rồi B đếm bằng snapshot của cả giao dịch, vẫn thấy giảng viên A đã xoá. Ở `READ COMMITTED`, mỗi lệnh lấy snapshot mới [S10] và hàm `VOLATILE` lấy snapshot mới cho từng query [S11], nên B đếm đúng. Cách (b) tạo một phiên bản hàng mới, nên B ở `REPEATABLE READ` nhận `could not serialize access due to concurrent update`.

**Giới hạn còn lại.**
- `TRUNCATE` không kích hoạt trigger `ON DELETE` [S12]. Lab: `truncate teaching` để lại 1 lớp và 0 giảng viên, không lỗi.
- Trigger chạy theo từng hàng: nạp 10.000 lớp, hoặc xoá/sửa 10.000 dòng `teaching`, là 10.000 lần kiểm (chèn vào `teaching` không kích hoạt trigger nào ở trên). Cách (b) còn sinh một phiên bản hàng cha mỗi lần kiểm: lab xoá 10.000 dòng của cùng một lớp làm `ver` tăng thêm 10.000.
- Thêm trigger vào bảng đã có dữ liệu không kiểm dữ liệu cũ (lab: hàng vi phạm có sẵn vẫn nằm yên).
- Ứng dụng phải xử lý lỗi nổ ở commit và retry `40001`.

**Phát hiện.** Truy vấn đối soát, nên chạy định kỳ dù đã có trigger:

```sql
select o.offering_id from offering o
 where not exists (select 1 from teaching t where t.offering_id=o.offering_id);
```

**Trong thực tế.** Trước hết hỏi lại nghiệp vụ: lớp "nháp" chưa phân công có hợp lệ không? Thường là có, và luật thật là "lớp **đã công bố** phải có giảng viên", tức một điều kiện kiểm ở bước chuyển trạng thái (vẫn phải khoá hàng lớp ở cả đường công bố lẫn đường gỡ giảng viên).

**Cận trên khác N thì khai báo được.** "Nhiều nhất 3 giảng viên":

```sql
create table teaching_slot(course_code text, seq int, slot int check (slot between 1 and 3),
  instructor_id int not null references instructor,
  primary key(course_code,seq,slot), unique(course_code,seq,instructor_id),
  foreign key(course_code,seq) references offering);
```

Chèn slot 4 bị `CHECK` chặn, chèn trùng slot 3 bị PK chặn, không cần trigger. Đổi lại ứng dụng phải chọn slot trống và thử lại khi đụng.

**Khi có con "đại diện": khai báo được, không cần trigger.** Nếu nghiệp vụ có vai trò như "giảng viên chính", cho hàng cha trỏ ngược xuống đúng một hàng con:

```sql
create table offering(id int primary key, lead int not null);
create table teaching(offering_id int references offering on delete cascade,
  instructor_id int, primary key(offering_id,instructor_id));
alter table offering add foreign key(id,lead)
  references teaching(offering_id,instructor_id) deferrable initially deferred;
```

`lead NOT NULL` cộng FK ghép nghĩa là mỗi lớp có **ít nhất** hàng `teaching` của người dẫn đầu, và người đó chắc chắn dạy chính lớp này. Lab: tạo lớp thiếu hàng `teaching` lỗi ở commit; xoá người dẫn đầu bị từ chối; `TRUNCATE teaching` cũng bị từ chối vì bảng đang được FK tham chiếu; xoá cả lớp vẫn cascade sạch. Cho một phiên đổi người dẫn đầu sang 11 rồi xoá 10, phiên kia cùng lúc xoá 11: ở cả `READ COMMITTED` và `REPEATABLE READ`, phiên đổi người dẫn đầu nhận lỗi (FK ở mức đầu, serialization ở mức sau) và lớp vẫn còn một giảng viên.

**Giới hạn:** chỉ ép được "ít nhất một" khi vai trò đại diện có nghĩa thật; muốn gỡ người dẫn đầu phải chỉ định người khác trong cùng giao dịch; không diễn đạt được "ít nhất hai" một cách gọn.

### 3.2 Định danh của thực thể yếu: cấp số ở đâu

**Hiện tượng.** Hai request cùng thêm dòng vào một đơn, một cái nhận `duplicate key ... (id, line_no)=(1, 1)`.

**Cơ chế.** `max(line_no)+1` đọc một snapshot không chứa dòng chưa commit của phiên kia. PK ghép cứu được tính đúng (không có hai dòng số 1), nhưng một giao dịch hỏng.

```sql
with n as (update ord set last_line=last_line+1 where id=1 returning id,last_line)
insert into line select id, last_line, 'c' from n;
```

`UPDATE` khoá hàng cha nên hai phiên xếp hàng; lab cho `line_no` 1 và 2, không lỗi.

**Đánh đổi.**

| Phương án | Được | Mất |
|---|---|---|
| Bộ đếm trên cha | Số liền trong từng chủ (nếu không xoá) | Ghi vào một chủ bị tuần tự hoá |
| `max()+1` + retry | Không thêm cột | Lỗi tăng theo tranh chấp; số có thể tái dùng sau khi xoá dòng cuối |
| Sequence toàn cục | Không tranh chấp | Số không bắt đầu từ 1 theo chủ, có lỗ |

Câu hỏi mô hình đi trước câu hỏi kỹ thuật: con số ấy có **ý nghĩa với người dùng** không (dòng 3 của hợp đồng in trên giấy)? Nếu không, đừng tạo ra nghĩa vụ giữ nó liền mạch.

### 3.3 Surrogate key làm đứt ràng buộc chu trình

**Hiện tượng.** Học viên học lớp DB-1 nhưng được xếp vào nhóm thực hành của lớp OS-1.

**Cơ chế.** Sơ đồ có hai đường từ `enrollment` tới `offering`: trực tiếp, và qua `lab_group`. Nghiệp vụ ngầm đòi hai đường ra cùng một đích. ER thường không vẽ được luật này, và hai FK độc lập không kiểm nó.

```sql
create table g2(group_id int primary key, course_code text, seq int,
  foreign key(course_code,seq) references offering);
create table e2(student_id int, course_code text, seq int, group_id int references g2,
  foreign key(course_code,seq) references offering);
insert into g2 values (20,'OS',1);
insert into e2 values (1,'DB',1,20);        -- THÀNH CÔNG, dữ liệu sai
```

Mô hình `lab_group` là thực thể yếu, khoá mang theo chủ:

```sql
create table lab_group(course_code text, seq int, group_no int,
  primary key(course_code,seq,group_no), foreign key(course_code,seq) references offering);
create table enrollment(student_id int references student, course_code text, seq int,
  group_no int, primary key(student_id,course_code,seq),
  foreign key(course_code,seq) references offering,
  foreign key(course_code,seq,group_no) references lab_group);
-- nhóm 2 thuộc OS-1:
insert into enrollment values (1,'DB',1,2);
-- ERROR: violates foreign key constraint "enrollment_course_code_seq_group_no_fkey"
```

![[Database-Mastery/assets/dbm-f-11-03-dong-chu-trinh.svg]]

**Không phải bỏ surrogate.** Giữ `group_id` làm PK, thêm `UNIQUE(course_code, seq, group_id)` rồi để `enrollment` tham chiếu cả ba cột. Giá: một unique index thêm.

**Giới hạn.** `group_no` để NULL (chưa xếp nhóm) thì FK ghép được **bỏ qua** hoàn toàn: mặc định một hàng tham chiếu có cột NULL không cần thoả FK [S9]. Ở đây đúng ý, vì FK thứ hai `(course_code, seq)` vẫn kiểm lớp; bỏ FK đó đi là hổng. `MATCH FULL` không dùng được vì nó cấm trộn NULL và không NULL [S9].

**Phát hiện.** Trên mỗi chu trình của sơ đồ FK, viết một truy vấn so hai đường:

```sql
select * from e2 e join g2 g using(group_id)
 where (e.course_code,e.seq) <> (g.course_code,g.seq);
```

Biến thể đa tenant của cùng lỗi: `order.tenant_id` và `customer.tenant_id` lệch nhau vì FK chỉ theo `customer_id`.

### 3.4 Quan hệ ba ngôi không phải ba quan hệ hai ngôi

**Hiện tượng.** Cần biết "ai dạy môn gì ở cơ sở nào". Ai đó "chuẩn hoá" thành `(instructor, course)`, `(course, campus)`, `(instructor, campus)`. Báo cáo xuất hiện lớp chưa từng mở.

**Lab.** Sự thật có ba hàng: (Lan, DB, HN), (Lan, OS, HCM), (Minh, DB, HCM). Join ba phép chiếu cho **bốn** hàng; hàng thừa là `(Lan, DB, HCM)`.

```sql
select instructor,course,campus from ic natural join cc natural join ix
except
select instructor,course,campus from ict;
```

**Cơ chế.** Lan dạy DB (ở HN), DB có ở HCM (do Minh), Lan có mặt ở HCM (dạy OS). Ba sự kiện thật ghép thành một sự kiện giả. Đây là phụ thuộc join; [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF]] bàn chiều ngược lại (5NF): **chỉ khi** nghiệp vụ bảo đảm quy tắc vòng thì tách ba mới đúng.

**Cách xử lý.** Hỏi nghiệp vụ bằng phản ví dụ cụ thể: "Lan dạy DB, DB mở ở HCM, Lan có dạy ở HCM. Vậy chắc chắn Lan dạy DB ở HCM chứ?". "Không" nghĩa là giữ bảng ba cột. Sau đó tìm phụ thuộc hàm để đặt khoá: nếu "mỗi giảng viên, mỗi môn chỉ ở một cơ sở" thì `UNIQUE(instructor, course)`.

**Chú ý khi quan hệ cần tham gia quan hệ khác** (đề tài được *một phân công* cụ thể hướng dẫn): biến quan hệ thành associative entity có khoá riêng hoặc khoá ghép, rồi trỏ FK vào đó. Đừng trỏ ba FK rời tới ba thực thể, vì sẽ lại cho phép tổ hợp chưa được phân công.

**Đo.** Trên dữ liệu thật, so số hàng bảng gốc với số hàng join các phép chiếu. Bằng nhau **không** chứng minh quy tắc vòng đúng, chỉ là chưa bị bác bỏ.

### 3.5 Đường đi không phải quan hệ: fan trap và chasm trap

[[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault]] nhìn hai bẫy này ở mặt **cộng sai số tổng**. Ở mức mô hình khái niệm chúng là chuyện **thiếu thông tin** [S7].

**Fan trap.** Chi nhánh 1-N giảng viên, chi nhánh 1-N phòng. Câu "giảng viên nào dùng phòng nào" không có đáp án: join qua `branch` cho 3 × 2 = **6** cặp, không cặp nào là sự kiện. Sửa bằng cách thêm đúng quan hệ cần (giảng viên-phòng), hoặc xếp lại đường đi nếu thật ra là chuỗi (chi nhánh, phòng, giảng viên).

**Chasm trap.** Sơ đồ gợi ý "tài sản thuộc chi nhánh" qua đường asset-team-branch. Nhưng tài sản **được phép** chưa gán cho team:

```sql
select count(*) all_assets,
       (select count(*) from asset join team using(team)) via_team
  from asset;          -- 2 | 1
```

Một máy chiếu biến mất khỏi mọi báo cáo theo chi nhánh. **Nguyên nhân:** participation tối thiểu bằng 0 trên một mắt xích. **Sửa:** quan hệ trực tiếp asset-branch `NOT NULL`, rồi khép chu trình như mục 3.3 (`UNIQUE(team, b)` ở `team`, FK `(team, b)` từ `asset`) để hai đường không lệch.

**Phát hiện khi review.** Với mỗi báo cáo đi qua hai quan hệ trở lên, hỏi: có đoạn nào min = 0 (mất hàng) hay có hai nhánh N xoè ra (cặp giả) không?

### 3.6 Thời gian đổi cardinality

**Hiện tượng.** "Một thiết bị được một giảng viên mượn" thiết kế thành `asset.borrower_id`. Sáu tháng sau cần biết ai mượn hồi tháng ba: dữ liệu đã bị ghi đè.

**Cơ chế.** Câu đúng là "một thiết bị **tại một thời điểm** có nhiều nhất một người mượn". Theo lịch sử đó là N-N, và lượt mượn là một thực thể.

```sql
create table loan(asset text, instructor text, lent_on date not null, returned_on date,
  primary key(asset,lent_on));
create unique index one_open_loan on loan(asset) where returned_on is null;
```

Lab: lượt mở thứ hai cho cùng thiết bị bị chặn bởi `one_open_loan`. Nhưng một lượt **đã đóng** chèn lùi ngày `('PROJ-1','Phong','2026-01-03','2026-01-04')`, nằm chồng trong lượt 01-01 tới 01-05, **được chấp nhận**. Partial unique index chỉ bảo vệ "hiện tại"; muốn cấm chồng lấn trong cả lịch sử cần exclusion constraint hoặc `WITHOUT OVERLAPS`, xem [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]] và [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit]].

Cùng loại lỗi: `UNIQUE(student, offering)` ngầm tuyên bố "không bao giờ ghi danh lại sau khi huỷ". Đó có thể đúng, nhưng phải là quyết định, không phải tai nạn của khoá chính.

---

## 4. Quy trình dùng được

1. Viết 10 tới 30 câu sự kiện bằng ngôn ngữ nghiệp vụ, kèm từ điển thuật ngữ.
2. Với mỗi danh từ, chạy ba câu hỏi ở mục 1.1.
3. Với mỗi quan hệ, ghi **hai câu** min/max cho hai chiều.
4. Hỏi "luôn luôn, hay chỉ tại một thời điểm?" và "bắt buộc ngay khi tạo, hay ở một trạng thái nào đó?".
5. Với mỗi thực thể: người dùng nhận ra hai cá thể là một bằng gì? Đó là candidate key, khai `UNIQUE` dù PK là surrogate.
6. Với mỗi chu trình: hai đường có phải ra cùng đích không?
7. Ánh xạ theo bảng ở mục 2; lập **danh sách ràng buộc rơi mất**, mỗi dòng ghi nơi ép (trigger, transaction của ứng dụng, đối soát).
8. Rồi mới chuẩn hoá để kiểm chéo (F-04) và tối ưu vật lý.

Về ORM: `@ManyToMany` che mất bảng nối. Ngay khi quan hệ có thuộc tính, trạng thái hoặc luật riêng, hãy map nó thành entity của chính nó; hướng dẫn Hibernate còn khuyên làm vậy ngay từ đầu cho gần như mọi quan hệ N-N [S14].

---

## 5. Hiểu lầm thường gặp

> [!question]- "ER là bước vẽ cho tài liệu, DDL mới là thật"
> DDL chỉ chứa phần luật diễn đạt được. Phần còn lại, nếu không ghi ở đâu, sẽ tồn tại trong đầu vài người.

> [!question]- "Có FK là quan hệ đã được bảo đảm"
> FK bảo đảm con trỏ tới cha có thật. Nó không nói gì về số con tối thiểu hay sự nhất quán giữa hai đường.

> [!question]- "Trigger hoãn đã kiểm ở commit nên an toàn đồng thời"
> Hoãn chỉ đổi **thời điểm** đếm, không làm giao dịch khác hiện ra (mục 3.1).

> [!question]- "Thêm `id` cho mọi bảng thì mô hình gọn và không mất gì"
> Mất FK ghép khép chu trình (mục 3.3), và dễ quên khai khoá tự nhiên.

> [!question]- "Bảng ba cột thì nên tách cho chuẩn"
> Chỉ tách khi chứng minh được phụ thuộc join bằng quy tắc nghiệp vụ.

---

## 6. Tự kiểm tra

> [!question]- Câu 1. "Mỗi nhân viên thuộc đúng một phòng; mỗi phòng có ít nhất một nhân viên." Phần nào khai báo được?
> Vế đầu: `emp.dept_id NOT NULL REFERENCES dept`. Vế sau cần constraint trigger (kèm ghi hàng cha) hoặc `SERIALIZABLE`, hoặc đối soát.

> [!question]- Câu 2. Vì sao chuyển nhân viên sang phòng khác cũng phải được kiểm?
> `UPDATE emp.dept_id` làm phòng **cũ** mất một con; trigger phải xét `OLD.dept_id`.

> [!question]- Câu 3. User và Profile 1-1, profile tuỳ chọn. Đặt FK đâu?
> Ở `profile`, làm luôn PK: `profile.user_id primary key references users`. Đặt ở `users` thì phải NULL được và thêm `UNIQUE`.

> [!question]- Câu 4. `teaching(course, seq, instructor)` có PK cả ba. Luật "mỗi giảng viên chỉ dạy một lớp của mỗi course" thêm thế nào?
> `UNIQUE(course_code, instructor_id)`.

> [!question]- Câu 5. Khoá cha bằng `FOR NO KEY UPDATE` đúng ở mức isolation nào trong lab?
> `READ COMMITTED` (và `SERIALIZABLE` vì SSI), sai ở `REPEATABLE READ`.

> [!question]- Câu 6. Vì sao không dùng `FOR UPDATE` thay `FOR NO KEY UPDATE`?
> `FOR UPDATE` còn xung đột với `FOR KEY SHARE` [S6], tức chặn cả những giao dịch đang chèn hàng con có FK tới lớp đó (lab 16.16: `INSERT` con hết `lock_timeout`, còn với `FOR NO KEY UPDATE` thì chạy được). `FOR NO KEY UPDATE` tự xung đột với chính nó, đủ để tuần tự hoá các phép kiểm.

---

## 7. Checklist review mô hình

- [ ] Mỗi bảng viết được câu "một hàng nghĩa là ...".
- [ ] Mỗi quan hệ có hai câu min/max, không chỉ ký hiệu.
- [ ] Mọi định danh tự nhiên được khai `UNIQUE`.
- [ ] Có danh sách ràng buộc không khai báo được và nơi ép từng cái.
- [ ] Đã xét phương án FK ngược tới con đại diện trước khi viết trigger.
- [ ] Trigger cận dưới xét cả `INSERT` cha, `DELETE` và `UPDATE` con; đã test **đồng thời** ở đúng isolation của production.
- [ ] Mỗi chu trình FK hoặc được khép bằng khoá ghép, hoặc có đối soát.
- [ ] Quan hệ ba ngôi đã được thử bằng phản ví dụ.
- [ ] Mọi chữ "hiện tại" đã được hỏi có cần lịch sử không.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF]]
- [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh]]
- [[Database-Mastery/00-Hub-Database-Mastery]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| Entity, relationship, role, thực thể yếu, phụ thuộc tồn tại, các tầng nhìn | S1 |
| Constraint trigger: `AFTER`, `FOR EACH ROW`, hoãn được | S2 |
| PostgreSQL 16 chưa hỗ trợ assertion (F521) | S3 |
| Oracle `CREATE ASSERTION`, hoãn được, hạn chế | S4 |
| Assertion cần 23.26.1; ví dụ "ít nhất một" | S5 |
| Xung đột khoá hàng | S6 |
| Multiplicity, quan hệ n-ary, fan trap, chasm trap | S7 |
| Phiên bản PostgreSQL đang được hỗ trợ | S8 |
| Đích của FK, `CHECK` chỉ một hàng, NULL trong FK, `MATCH FULL` | S9 |
| Snapshot theo isolation; lỗi serialize khi hàng bị sửa, không phải chỉ khoá | S10 |
| Hàm `VOLATILE` lấy snapshot mới cho mỗi query | S11 |
| `TRUNCATE` không kích hoạt `ON DELETE` | S12 |
| Look-across và look-here (`(min,max)`) | S13 |
| Entity trung gian thay cho `@ManyToMany` | S14 |
| Kết quả mọi lab SQL | Tự chạy trên 16.16, 2026-12-24 |

- **S1** — P. Chen, *The Entity-Relationship Model: Toward a Unified View of Data*, TODS 1976: https://www.comp.nus.edu.sg/~lingtw/papers/tods76.chen.pdf
- **S2** — https://www.postgresql.org/docs/16/sql-createtrigger.html
- **S3** — https://www.postgresql.org/docs/16/unsupported-features-sql-standard.html
- **S4** — https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/create-assertion.html
- **S5** — https://blogs.oracle.com/sql/guarantee-at-least-one-in-one-to-many-relationships-in-oracle-ai-database
- **S6** — https://www.postgresql.org/docs/16/explicit-locking.html
- **S7** — Ghi chú môn CS465, University of Tennessee (theo Connolly & Begg): https://web.eecs.utk.edu/~bvanderz/teaching/cs465Fa15/notes/ch12.pdf
- **S8** — https://www.postgresql.org/support/versioning/
- **S9** — https://www.postgresql.org/docs/16/ddl-constraints.html
- **S10** — https://www.postgresql.org/docs/16/transaction-iso.html
- **S11** — https://www.postgresql.org/docs/16/xfunc-volatility.html
- **S12** — https://www.postgresql.org/docs/16/sql-truncate.html
- **S13** — Tổng hợp ký pháp, môn CS3200, Northeastern University: https://northeastern-datalab.github.io/cs3200/fa22s3/download/cs3200-Notation-Overview.pdf
- **S14** — https://docs.hibernate.org/stable/orm/introduction/html_single/

> Lưu ý trung thực: (1) Phân loại look-across/look-here dựa trên tài liệu môn học (S13). (2) S7 là ghi chú môn học, không phải sách gốc. (3) SQL Oracle chưa được chạy. (4) Lab đồng thời dùng `pg_sleep` để ép chồng thời gian, mỗi ô trong bảng chạy một lần. (5) Lab chưa chạy trên PostgreSQL 18 hay 19.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat|L0-03 Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
