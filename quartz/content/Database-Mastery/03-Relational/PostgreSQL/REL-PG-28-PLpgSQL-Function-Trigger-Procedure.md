---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, plpgsql, function, trigger, procedure, volatility, subtransaction, learning]
aliases: [PL/pgSQL, PostgreSQL function, trigger PostgreSQL, stored procedure, function volatility, inlining SQL function]
---

# REL-PG-28 — PostgreSQL: PL/pgSQL, function, trigger, procedure

> **Bài này dành cho ai?** Bạn viết logic trong database (hoặc kế thừa nó) và cần biết khi nào một hàm thấy dữ liệu nào, khi nào nó chạy, nó tốn gì, và vì sao một trigger "kiểm tra hợp lệ" vẫn để lọt dữ liệu sai.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. `SECURITY DEFINER` và `search_path` đã có ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat]], không lặp lại.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `VOLATILE` và `STABLE` khác gì ngoài tối ưu?
> 2. Vì sao một hàm `IMMUTABLE` khai sai làm index trả kết quả sai?
> 3. Hàm SQL và PL/pgSQL khác nhau thế nào về chi phí?
> 4. `COMMIT` trong procedure bị cấm khi nào?
> 5. Khối `EXCEPTION` tốn gì?
> 6. Trigger có bảo đảm được ràng buộc liên hàng không?

> [!summary] TL;DR
> 1. Volatility quyết định **số lần gọi, khả năng dùng index, và snapshot** hàm nhìn thấy.
> 2. PostgreSQL **không kiểm chứng** nhãn `IMMUTABLE`; khai sai là hỏng dữ liệu kiểu âm thầm.
> 3. Hàm `LANGUAGE sql` đủ điều kiện được **inline** vào câu truy vấn; PL/pgSQL là hộp đen với `ROWS 1000`, `COST 100`.
> 4. Procedure được `COMMIT`, function thì không; và procedure mất quyền đó nếu bị bọc trong transaction, khối `EXCEPTION`, `SECURITY DEFINER` hay mệnh đề `SET`.
> 5. Mỗi khối `EXCEPTION` chạy là một **subtransaction**.
> 6. Trigger chạy trong transaction của câu lệnh, nhìn theo MVCC: "kiểm rồi ghi" bị đua.

---

## 0. Ẩn dụ: nhân viên trong kho

Gọi từ ứng dụng là gửi phiếu từng lần; viết hàm là cử một nhân viên vào kho làm nhiều việc rồi mới ra. Đỡ đi lại, nhưng người đó làm việc theo **bản kiểm kê** nào (snapshot), được **chốt sổ giữa chừng** không (transaction), và người ngoài **không nhìn thấy** bên trong để lập kế hoạch (planner).

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Hiện hành **PostgreSQL 19**; còn hỗ trợ 19 tới 15. [V1]
> - 19 tối ưu `SELECT biểu_thức_đơn INTO var` trong PL/pgSQL. [V2]
> - Lab chạy trên **16.16**, `jit = off`.

---

## 2. Cơ chế

### 2.1 Ba loại routine

| | Function | Procedure | Trigger function |
|---|---|---|---|
| Gọi | Trong biểu thức, `SELECT` | `CALL` | Engine gọi |
| Trả giá trị | Có | Chỉ tham số `OUT` | `trigger` |
| `COMMIT`/`ROLLBACK` | Không | Có, có điều kiện | Không |

### 2.2 PL/pgSQL thực thi ra sao

Lần gọi đầu trong mỗi phiên, hàm được parse thành cây lệnh. Mỗi câu SQL bên trong chỉ được prepare **khi chạy tới lần đầu**, rồi giữ lại trong phiên. [P1] Ba hệ quả:

- Sai tên bảng/cột trong một nhánh hiếm chạy **không bị phát hiện lúc `CREATE FUNCTION`**. [P1]
- Cache theo phiên: pool nhiều kết nối thì mỗi kết nối tự trả chi phí đó; trigger function có cache riêng cho từng bảng gắn vào. [P1]
- Câu SQL có biến trở thành câu prepared có tham số, chịu cơ chế custom/generic plan (vấn đề 3). `plan_cache_mode` mặc định `auto`. [P2]

### 2.3 Volatility

![[Database-Mastery/assets/dbm-rel-pg-28-snapshot-volatility.svg]]

| Nhãn | Lời hứa [F1] | Planner được làm | Snapshot bên trong |
|---|---|---|---|
| `VOLATILE` (mặc định) | Không hứa gì | Gọi lại cho từng hàng | Mới cho mỗi query |
| `STABLE` | Không sửa dữ liệu; cùng đối số cùng kết quả trong một câu lệnh | Gộp lời gọi, dùng làm điều kiện index | Của câu lệnh gọi |
| `IMMUTABLE` | Như trên nhưng **mãi mãi** | Tính trước lúc lập kế hoạch khi đối số là hằng | Của câu lệnh gọi |

Lab (chuyển số dư 100 → 50 trong CTE cùng câu lệnh): `f_vol()` trả **50**, `f_stb()` trả **100**. Cùng thân hàm, chỉ khác nhãn.

Và tác động tới kế hoạch:

```
where id = slow_v(5)   -- VOLATILE →  Seq Scan, Filter: (id = slow_v(5))
where id = slow_s(5)   -- STABLE   →  Index Scan, Index Cond: (id = slow_s(5))
```

### 2.4 Inlining hàm SQL

Planner có thể **thay lời gọi bằng thân hàm**. Với hàm vô hướng: `LANGUAGE sql`, không `SECURITY DEFINER`, không `SET`, thân là một biểu thức `SELECT` đơn không `FROM`, volatility của thân không "mạnh" hơn nhãn, cùng vài điều kiện về `STRICT` và đối số. Với hàm trả bảng: khai `RETURNS SETOF`/`TABLE`, `STABLE` hoặc `IMMUTABLE`, **không** `STRICT`, không `SECURITY DEFINER`/`SET`, đối số không chứa hàm volatile hay sub-select, thân là một `SELECT`. [W1] (Đối chiếu trên mã nguồn 16.16; lab dưới đây xác nhận phần cốt lõi.)

`EXPLAIN VERBOSE` của `select sql_add(v), pl_add(v), sql_add_sd(v)`:

```
Output: (v + 1), pl_add(v), sql_add_sd(v)
```

Chỉ hàm SQL thường biến mất. Tổng trên 200.000 hàng:

| Hàm `a+1` | Thời gian |
|---|---|
| SQL, inline được | 10 ms |
| PL/pgSQL | 56 ms |
| SQL + `SECURITY DEFINER` (không inline) | 154 ms |

Hàm SQL **không** inline được có thể còn chậm hơn PL/pgSQL.

### 2.5 Trigger

- Thứ tự: statement `BEFORE` → (mỗi hàng: row `BEFORE`) → row `AFTER` (cuối câu lệnh) → statement `AFTER`. Nhiều trigger cùng loại chạy theo **thứ tự tên**; với `BEFORE`, hàng trả về của trigger trước là đầu vào trigger sau, trả `NULL` thì bỏ hàng đó và các trigger sau không chạy. [T1]
- Lab: tạo `b_tag` trước `a_tag`, `c_skip` trả `NULL` cho id 2: kết quả còn một hàng `1 | a_tag;b_tag;`.
- Sự kiện row `AFTER` được **xếp hàng** tới cuối câu lệnh (constraint trigger có thể hoãn tới cuối transaction); điều kiện `WHEN` được xét ngay khi hàng đổi, sai thì không xếp hàng. [T1]
- Transition table (`REFERENCING NEW TABLE`) cho trigger thấy cả tập hàng. [T1]
- `ON CONFLICT DO UPDATE`: `BEFORE INSERT` chạy trước, rồi `BEFORE UPDATE` cho cùng hàng; trigger statement `UPDATE` chạy dù không hàng nào bị sửa. [T1]
- `UPDATE` làm hàng **đổi partition** thành `DELETE` + `INSERT`: `AFTER UPDATE` row không chạy. [T1] (Xem thêm [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]].)
- Không có giới hạn trực tiếp cho độ sâu trigger dây chuyền; tự đệ quy là trách nhiệm người viết. [T1]

---

## 3. Những vấn đề hóc búa

### Vấn đề 1 — Trigger "kiểm rồi ghi" bị đua

**Hiện tượng.** Trigger chặn đặt trùng phòng, test đơn luồng qua hết, production vẫn có hai booking.

![[Database-Mastery/assets/dbm-rel-pg-28-trigger-race.svg]]

**Cơ chế.** Trigger chỉ thấy dữ liệu **đã commit** (và của chính nó). Đây là write skew, xem lại MVCC.

**Đo (ba biến thể).**

| Biến thể | Kết quả với hai phiên đồng thời |
|---|---|
| `if exists(...) then raise` | **Cả hai lọt**: `1\|A`, `1\|B` |
| Thêm `pg_advisory_xact_lock(1, new.room)` trước khi kiểm, `READ COMMITTED` | B chờ, rồi nhận `room taken` |
| Cùng trigger có khoá, cả hai `REPEATABLE READ` (B đã lấy snapshot trước khi chờ) | **Cả hai lại lọt** |

Biến thể hai đúng nhờ trigger `VOLATILE`: sau khi lấy được khoá, `SELECT` kế tiếp lấy snapshot **mới** và thấy hàng A vừa commit. Ở `REPEATABLE READ` snapshot cố định từ đầu transaction, nên khoá chỉ làm B chờ mà không làm B thấy.

**Xử lý, theo thứ tự ưu tiên.**
1. Ràng buộc khai báo: `UNIQUE`, partial unique index, `EXCLUDE USING gist` cho khoảng thời gian, `FOREIGN KEY`.
2. Gom trạng thái cần bảo vệ vào một hàng cha và `UPDATE` hàng đó (xung đột ghi thật, `REPEATABLE READ` sẽ báo lỗi serialization).
3. `SERIALIZABLE` cho mọi transaction đụng bất biến, kèm retry.
4. Advisory lock: chỉ đúng khi **mọi** đường ghi dùng `READ COMMITTED`; hãy kiểm tra isolation trong trigger nếu chọn cách này.

### Vấn đề 2 — Nhãn `IMMUTABLE` nói dối

**Hiện tượng.** Đổi bảng tỷ giá, một số truy vấn vẫn trả giá trị cũ; truy vấn theo index cho kết quả khác sequential scan.

**Cơ chế.** PostgreSQL tin nhãn. Với đối số hằng, hàm bị tính một lần lúc lập kế hoạch và **đóng băng trong plan đã cache**; với expression index, giá trị được tính lúc ghi và nằm yên trong index. [F1]

**Đo.**

```sql
create function get_rate() returns int language plpgsql immutable as
  $$begin return (select r from rate); end$$;       -- đọc bảng!
prepare q as select get_rate();
execute q;            -- 10
update rate set r=20;
execute q;            -- 10   (cũ)
select get_rate();    -- 20
```

Index trên `total(v) = v * rate` tạo khi rate = 20, rồi đổi rate = 30: truy vấn `total(v)=2000` qua index trả **1 hàng**, qua seq scan trả **0 hàng**. Không lỗi, không cảnh báo.

**Cũng sai khi** kết quả phụ thuộc GUC (`TimeZone`, `search_path`, cấu hình full-text). [F1]

**Xử lý.** Đọc bảng ⇒ `STABLE`. Buộc phải index một hàm có phụ thuộc ngoài: coi thay đổi phụ thuộc là migration và `REINDEX`. Kiểm tra index nghi ngờ bằng cách so kết quả khi tắt `enable_indexscan`, `enable_bitmapscan`.

### Vấn đề 3 — Kế hoạch bên trong hàm không nhìn thấy được

**Hiện tượng.** Câu SQL chạy tay nhanh, gọi qua hàm thì chậm (hoặc nhanh chậm theo phiên).

**Cơ chế.** `EXPLAIN` chỉ thấy `Function Scan`. Câu bên trong là prepared statement; sau giai đoạn đầu, `auto` có thể chuyển sang generic plan bỏ qua giá trị tham số. [P1]

**Đo.** Bảng 500.000 hàng, giá trị `rare` chiếm 0,1%. Bật `auto_explain.log_nested_statements`:

| `plan_cache_mode` | Điều kiện trong plan | Ước lượng hàng | Thực tế |
|---|---|---|---|
| `force_generic_plan` | `st = $1` | 250.000 | 500 |
| `auto` (lần gọi đầu) | `st = 'rare'` | 583 | 500 |

Trong lab cả hai vẫn chọn index nên không chậm; sai số 500 lần là thứ sẽ làm đổi join order khi câu lệnh phức tạp hơn.

**Xử lý.** `auto_explain` với `log_nested_statements` (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]]); khi dữ liệu lệch: `set plan_cache_mode = force_custom_plan` cho routine đó, hoặc `EXECUTE ... USING` (plan lại mỗi lần [P1]). Không nối chuỗi giá trị vào SQL; tên đối tượng động dùng `format('%I', ...)`.

**Họ hàng:** hàm trả tập bằng PL/pgSQL được ước lượng theo `ROWS` mặc định 1000 [F2] và chặn đẩy điều kiện. Lab: `q_pl(5) where id<100` tạo 2.000 hàng rồi lọc còn 1; `q_sql(5)` (inline) dùng `Index Scan` và chỉ đụng khoảng 99 hàng. `RETURN QUERY` còn dựng **toàn bộ** kết quả trước khi trả về, tràn đĩa khi vượt `work_mem`. [P3]

### Vấn đề 4 — Khi nào được `COMMIT`

Điều khiển transaction chỉ chạy trong `CALL`/`DO` gọi từ mức trên cùng, hoặc lồng nhau mà không có lệnh khác xen giữa (`CALL` → `SELECT f()` → `CALL` thì cái cuối không được). [P4] Đo trên 16:

| Tình huống | Kết quả |
|---|---|
| `insert 1; commit; insert 2; rollback` | còn đúng hàng 1 |
| `BEGIN; CALL p1();` | `invalid transaction termination` |
| `COMMIT` trong khối có `EXCEPTION` | `2D000 cannot commit while a subtransaction is active` |
| Procedure `SECURITY DEFINER` | `invalid transaction termination` |
| Procedure có `SET work_mem = '8MB'` | `invalid transaction termination` |

Giới hạn với `SECURITY DEFINER` và mệnh đề `SET` được ghi ở `CREATE PROCEDURE` [P5], với transaction tường minh ở `CALL` [P6]. Dòng đầu trong bảng lỗi hay gặp nhất từ ứng dụng: framework mở transaction trước (`autocommit = false`, `@Transactional`), rồi gọi procedure batch có `COMMIT`. Phải gọi ở chế độ autocommit.

Vòng lặp `FOR r IN SELECT ... LOOP ... COMMIT` hợp lệ: `COMMIT` đầu tiên biến cursor thành holdable, **materialize toàn bộ** kết quả còn lại và nhả khoá của truy vấn đó. [P4] Vòng lặp theo lệnh ghi (`UPDATE ... RETURNING`) thì không được. [P4]

### Vấn đề 5 — Giá của `EXCEPTION`

**Cơ chế.** Khối có `EXCEPTION` là subtransaction: lỗi thì mọi thay đổi dữ liệu trong khối bị rollback, nhưng **biến cục bộ giữ nguyên**. Tài liệu nói rõ nó đắt hơn đáng kể. [P3]

**Đo.** 10.000 lần lặp `begin insert ... exception` để lại **10.000 giá trị `xmin` khác nhau** (1433 → 11432): mỗi vòng tiêu một XID. 200.000 insert: 478 ms không `EXCEPTION`, 656 ms có (khoảng +37%).

**Hệ quả lớn hơn chi phí CPU.** XID tiêu nhanh làm tiến nhanh tới freeze. Mỗi backend chỉ cache được 64 subxid của transaction hiện tại (`PGPROC_MAX_CACHED_SUBXIDS`); vượt ngưỡng thì phải tra thêm `pg_subtrans`, chi phí I/O tăng đáng kể [S1][S2]. Subtransaction đã kết thúc thành công vẫn chiếm chỗ tới khi transaction ngoài cùng kết thúc: trên 16.16, sau 50 vòng `EXCEPTION` có insert, `pg_stat_get_backend_subxact` báo `50 | f`; thêm 50 vòng nữa trong cùng transaction thì `64 | t` (tràn) (lab).

**Cũng lưu ý.** `WHEN OTHERS` không bắt `QUERY_CANCELED` và `ASSERT_FAILURE` [P3]; lab: `statement_timeout` 500 ms vẫn ném ra ngoài khối `others`. Nhưng `OTHERS` nuốt được `serialization_failure` và `deadlock_detected`, làm tầng retry của ứng dụng mù.

**Xử lý.** Trùng khoá dùng `ON CONFLICT`; chỉ bắt lỗi cụ thể; đặt khối `EXCEPTION` quanh cả lô thay vì từng hàng.

### Vấn đề 6 — Chi phí trigger bị giấu

**Đo** (chèn 200.000 hàng, trigger ghi audit):

| Cấu hình | Thời gian |
|---|---|
| Không trigger | 125 ms |
| Row-level `AFTER` | 653 ms |
| Statement-level + transition table | 237 ms |

`EXPLAIN ANALYZE` in dòng riêng cho trigger: `Trigger r: time=95.150 calls=50000` trong tổng 120 ms của lệnh chèn 50.000 hàng, trong khi cây plan chỉ cho thấy 22 ms. Đọc kế hoạch mà bỏ qua dòng `Trigger` sẽ tối ưu nhầm chỗ. Trigger của FK cũng hiện ở đó: `DELETE` chậm trên bảng cha thường là do bảng con thiếu index trên cột tham chiếu.

**Xử lý.** Ghi hàng loạt dùng statement trigger + transition table; chú ý trigger cập nhật **một hàng đếm chung** sẽ xếp hàng mọi writer trên khoá hàng đó tới khi commit.

---

## 4. Nên đặt logic ở database không

| Hợp | Không hợp |
|---|---|
| Ràng buộc mọi đường ghi phải tuân (audit, cột suy ra) | Luật nghiệp vụ đổi hàng tuần, cần test và rollout theo tính năng |
| Batch xử lý dữ liệu tại chỗ, tránh chuyển triệu hàng qua mạng | Gọi dịch vụ ngoài từ trigger |
| Đóng gói quyền (`SECURITY DEFINER`, xem REL-PG-25) | Thay thế ràng buộc khai báo bằng trigger |

---

## 5. Phòng thí nghiệm

> [!info] Đã chạy thật trên PostgreSQL 16.16 ngày 2026-12-24

```sql
-- snapshot
create table acc(id int primary key, bal int); insert into acc values(1,100);
create function f_vol() returns int language plpgsql volatile as
  $$begin return (select bal from acc where id=1); end$$;
create function f_stb() returns int language plpgsql stable as
  $$begin return (select bal from acc where id=1); end$$;
with u as (update acc set bal=50 where id=1 returning 1) select f_vol(), f_stb() from u;  -- 50 | 100

-- trigger race (chạy phiên A có pg_sleep(2) trước COMMIT, rồi phiên B)
create table booking(room int, who text);
create function guard() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(1, new.room);   -- bỏ dòng này để thấy lỗi
  if exists(select 1 from booking where room=new.room) then raise exception 'room taken'; end if;
  return new;
end$$;
create trigger g before insert on booking for each row execute function guard();

-- subtransaction
do $$ begin for i in 1..10000 loop
  begin insert into e values(i); exception when unique_violation then null; end;
end loop; end $$;
select count(distinct xmin::text) from e;   -- 10000
```

Số thời gian đo một lần trên máy ảo 2 vCPU, chỉ so tương đối.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Đánh `IMMUTABLE` cho nhanh, sai cũng chỉ là chậm?"
> Sai nhãn là sai **kết quả**.

> [!question]- "Function là một transaction riêng?"
> Nó chạy trong transaction của câu lệnh gọi; lỗi không bắt sẽ làm hỏng cả transaction.

> [!question]- "Stored procedure luôn nhanh hơn?"
> Bớt round-trip, nhưng mất inline và dễ gặp generic plan.

> [!question]- "Trigger bảo đảm toàn vẹn vì chạy trong database?"
> Chạy trong database không có nghĩa là tuần tự.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. Hàm đọc bảng cấu hình, dùng trong `WHERE col = f()`. Nhãn nào?
> `STABLE`: gọi một lần cho index condition, và đúng ngữ nghĩa.

> [!question]- Câu 2. Procedure xoá dữ liệu cũ theo lô có `COMMIT` chạy ở psql được, từ service thì lỗi. Vì sao?
> Service đang mở transaction bao ngoài.

> [!question]- Câu 3. Thêm `SET search_path` vào hàm SQL nhỏ dùng trong `WHERE` làm query chậm hẳn. Vì sao?
> Mệnh đề `SET` chặn inline; hàm thành hộp đen và index bên trong biểu thức không còn khớp. Cách khác: ghi tên schema đầy đủ (với hàm không phải `SECURITY DEFINER`).

> [!question]- Câu 4. `WHEN OTHERS THEN RAISE NOTICE` quanh lệnh `UPDATE`. Nguy cơ?
> Deadlock hay serialization failure bị nuốt, ứng dụng tưởng thành công.

---

## 8. Checklist

- [ ] Mọi hàm có nhãn volatility đúng; không hàm `IMMUTABLE` nào đọc bảng.
- [ ] Hàm tiện ích trong `WHERE`/`SELECT` là SQL inline được (kiểm bằng `EXPLAIN VERBOSE`).
- [ ] Bất biến liên hàng dựa trên constraint, không dựa trên `SELECT` trong trigger.
- [ ] `EXCEPTION` chỉ bắt lỗi cụ thể, không nằm trong vòng lặp nóng.
- [ ] Đường ghi hàng loạt dùng statement trigger.
- [ ] Procedure có `COMMIT` được gọi ở autocommit.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Volatility, snapshot, constant folding, cảnh báo nhãn sai | F1 |
| `COST`, `ROWS`, `PARALLEL` mặc định; `SET` | F2 |
| Prepare trễ, cache theo phiên, generic/custom | P1 |
| `plan_cache_mode` | P2 |
| `EXCEPTION`, `OTHERS`, materialize của `RETURN QUERY` | P3 |
| Điều khiển transaction | P4 |
| Thứ tự và ngữ nghĩa trigger | T1 |
| Điều kiện inline | W1 |
| Ngưỡng cache subxid, chi phí `pg_subtrans` | S1, S2 |
| Procedure `SECURITY DEFINER`/`SET` không được điều khiển transaction | P5 |
| `CALL` trong transaction tường minh | P6 |

- **F1** https://www.postgresql.org/docs/current/xfunc-volatility.html
- **F2** https://www.postgresql.org/docs/current/sql-createfunction.html
- **P1** https://www.postgresql.org/docs/current/plpgsql-implementation.html
- **P2** https://www.postgresql.org/docs/current/runtime-config-query.html
- **P3** https://www.postgresql.org/docs/current/plpgsql-control-structures.html
- **P4** https://www.postgresql.org/docs/current/plpgsql-transactions.html
- **T1** https://www.postgresql.org/docs/current/trigger-definition.html
- **W1** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/optimizer/util/clauses.c (`inline_function`, `inline_set_returning_function`)
- **S1** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/include/storage/proc.h
- **S2** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/xact.sgml
- **P5** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/ref/create_procedure.sgml
- **P6** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/ref/call.sgml
- **V1** https://www.postgresql.org/support/versioning/
- **V2** https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) Trang `plpgsql-transactions` không nhắc `SECURITY DEFINER`, mệnh đề `SET` hay transaction tường minh; ba hàng đó được xác nhận bằng trang `CREATE PROCEDURE`, `CALL` [P5][P6] và lab 16.16. (2) Điều kiện inline đọc từ mã 16.16; bản khác có thể đổi. (3) Lab trên 16.16, chưa thử tối ưu mới của 19.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29 PostgreSQL: quan sát và chẩn đoán]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven|F-03 Ràng buộc toàn vẹn: database hay ứng dụng?]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
