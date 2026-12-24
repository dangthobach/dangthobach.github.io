---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, system-catalog, ddl, relcache, invalidation, view, rule-system, learning]
aliases: [PostgreSQL system catalog, Catalog bloat, Cache invalidation, PostgreSQL views, Rule system, security_barrier]
---

# REL-PG-44 — System catalog, DDL bên trong, view và rule system

> **Bài này dành cho ai?** Bạn chạy `ALTER TABLE` và `CREATE VIEW` hằng ngày. Bài này cho thấy chúng chỉ là thao tác trên **bảng dữ liệu của chính PostgreSQL**, và từ đó suy ra được nhiều hành vi lạ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation]] (rewrite khi đổi kiểu).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `oid` và `relfilenode` khác nhau thế nào?
> 2. Vì sao DDL rollback được?
> 3. Backend khác biết cấu trúc bảng đã đổi bằng cách nào?
> 4. Vì sao dùng nhiều bảng tạm làm chậm cả database?
> 5. Đổi tên bảng rồi tạo bảng mới cùng tên, view đọc bảng nào?
> 6. View lọc theo chủ sở hữu có rò dữ liệu được không?

> [!summary] TL;DR
> 1. Metadata là các bảng `pg_class`, `pg_attribute`, `pg_type`, `pg_depend`...; DDL là `INSERT/UPDATE/DELETE` trên chúng, theo MVCC.
> 2. Mỗi backend cache catalog; thay đổi được lan bằng message vô hiệu qua hàng đợi trong shared memory.
> 3. `DROP COLUMN` và `ADD COLUMN ... DEFAULT` chỉ sửa catalog.
> 4. Một số DDL **không** MVCC-safe: giao dịch khác có thể thấy bảng rỗng.
> 5. View là rule `_RETURN` lưu cây truy vấn đã phân giải theo OID.
> 6. View dùng để phân quyền cần `security_barrier`, nếu không hàm của người dùng có thể thấy hàng bị lọc.

---

## 0. Ẩn dụ

Một công ty mà sơ đồ tổ chức cũng là một bộ hồ sơ trong chính kho hồ sơ. Đổi phòng ban là sửa vài tờ khai. Mỗi nhân viên giữ bản photo trong ngăn bàn cho nhanh, và khi sơ đồ đổi phải có người phát thông báo "tờ số 12 hết hiệu lực".

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16**; cấu trúc catalog thay đổi giữa các bản major, đừng viết công cụ phụ thuộc vào nó mà không kiểm tra.
> - Trang MVCC caveats hiện hành (19) liệt kê thêm `REPACK ... CONCURRENTLY` là không MVCC-safe. [S2]

---

## 2. Catalog cốt lõi

| Catalog | Một hàng mô tả | Cột đáng nhớ |
|---|---|---|
| `pg_class` | bảng, index, view, sequence, TOAST... | `relkind`, `relfilenode`, `reltuples` |
| `pg_attribute` | một cột | `attnum`, `atttypid`, `attisdropped`, `attmissingval` |
| `pg_type` | một kiểu | (REL-PG-41) |
| `pg_depend` | một quan hệ phụ thuộc | `classid/objid` phụ thuộc `refclassid/refobjid` |
| `pg_rewrite` | một rule | `ev_class`, `ev_action` |
| `pg_proc`, `pg_operator`, `pg_opclass` | hàm, toán tử, operator class | (REL-PG-46) |

`information_schema` là view chuẩn SQL đặt trên các catalog này.

**`oid` và `relfilenode`.** `oid` là danh tính logic, ổn định; `relfilenode` là tên file trên đĩa, đổi khi rewrite (`VACUUM FULL`, `TRUNCATE`, nhiều dạng `ALTER TABLE`). Lab:

```text
 relname   | relkind | oid   | relfilenode
 item      | r       | 16471 | 16471
 item_pkey | i       | 16476 | 16476
 v         | v       | 16478 | 0        -- view không có file
```

---

## 3. DDL là giao dịch trên catalog

![[Database-Mastery/assets/dbm-rel-pg-44-ddl-catalog.svg]]

Hàng catalog cũng có `xmin`, `ctid` như mọi tuple. Lab, trước và sau `ALTER TABLE item ADD COLUMN qty int DEFAULT 7`:

```text
ctid (0,5)  xmin 793   →   ctid (0,9)  xmin 796      -- hàng pg_class của bảng có phiên bản mới
```

Vì vậy DDL rollback được: `BEGIN; DROP TABLE c1; ROLLBACK;` thì `to_regclass('s.c1')` lại trả `c1` (trong giao dịch trả `NULL`).

### 3.1 `ADD COLUMN` không rewrite

Với default **không volatile**, giá trị được tính một lần và lưu ở `pg_attribute`; hàng cũ không bị đụng [S3][S4]:

```text
 attname | atthasmissing | attmissingval
 qty     | t             | {7}
```

Khi đọc một tuple cũ ngắn hơn số cột, executor điền `attmissingval`. Default volatile (ví dụ `clock_timestamp()`), identity, cột generated dạng stored, hoặc domain có ràng buộc thì rewrite. [S3]

### 3.2 `DROP COLUMN` không xoá dữ liệu

```text
 attnum | attname                       | atttypid | attisdropped
 4      | ........pg.dropped.4........  | 0        | t
```

Cột chỉ bị ẩn; dữ liệu cũ vẫn nằm trong tuple cho tới khi hàng được cập nhật hoặc bảng bị rewrite. [S3] `attnum` không được tái sử dụng và cột đã drop vẫn tính vào giới hạn 1600 cột [S12]: lab thêm rồi bỏ 1 599 cột trên bảng một cột, lần `ADD COLUMN` kế tiếp báo `tables can have at most 1600 columns`. Hệ quả bảo mật: "đã drop cột chứa dữ liệu nhạy cảm" chưa phải là đã xoá khỏi đĩa.

---

## 4. Cache catalog và vô hiệu hoá

Mỗi backend giữ **syscache** (hàng catalog) và **relcache** (mô tả bảng đã dựng sẵn) trong bộ nhớ riêng. Khi một giao dịch đổi catalog commit, nó gửi message vô hiệu vào hàng đợi chung; backend khác đọc hàng đợi ở các điểm an toàn: đầu mỗi giao dịch [S13] và ngay sau khi lấy khoá trên relation [S14].

Hàng đợi là vòng đệm **4096 message**. Backend tụt lại khoảng 2048 bị gửi tín hiệu đuổi theo; nếu vẫn để tràn, nó bị đánh dấu **reset** và phải bỏ toàn bộ cache. [S5]

Cache sống theo kết nối. Lab, một session mới:

| Thời điểm | Bộ nhớ dưới `CacheMemoryContext` |
|---|---|
| vừa kết nối | 666 kB |
| sau khi truy vấn lần lượt 2 000 bảng | **18 MB**, 2 090 context |

Nhân với vài trăm kết nối sống lâu trong pool, đây là hàng GB bộ nhớ không nằm trong tham số nào (REL-PG-42).

---

## 5. View và rule system

View là một quan hệ không có dữ liệu cùng một rule `ON SELECT DO INSTEAD` tên `_RETURN`. Rewriter thay tham chiếu view bằng một subquery lấy từ cây truy vấn của rule; view lồng nhau được mở tiếp, rồi planner kéo subquery lên. [S6]

![[Database-Mastery/assets/dbm-rel-pg-44-view-rewrite.svg]]

Lab: `pg_rewrite` của view `v` có đúng một hàng `_RETURN`, `ev_type = 1`, `is_instead = t`, `ev_action` là cây nút dài 2 030 ký tự.

**Gắn theo OID, không theo tên:**

```sql
ALTER TABLE item RENAME COLUMN name TO title;
SELECT pg_get_viewdef('v');          -- SELECT id, title AS name FROM item ...
ALTER TABLE item RENAME TO item_old;
CREATE TABLE item(id int, title text, price int);   -- bảng mới, rỗng
SELECT count(*) FROM v;              -- 99990: vẫn đọc item_old
```

`SELECT *` trong view được triển khai thành danh sách cột **lúc tạo**; cột thêm sau không xuất hiện. `CREATE OR REPLACE VIEW` chỉ cho giữ nguyên tên, thứ tự, kiểu các cột cũ và thêm cột ở cuối. [S7]

**Updatable view.** View chỉ có một bảng hoặc view updatable trong `FROM`, không `DISTINCT`, `GROUP BY`, `LIMIT`, aggregate, window... thì `INSERT/UPDATE/DELETE` được tự chuyển xuống bảng. `WITH CHECK OPTION` chặn ghi ra những hàng mà view sẽ không nhìn thấy. [S7]

**Materialized view** thì có dữ liệu. `REFRESH ... CONCURRENTLY` không chặn đọc, nhưng cần unique index trên cột thường, không có `WHERE`, view đã được nạp; mỗi lúc chỉ một refresh. [S8]

---

## 6. Những vấn đề hóc búa

### 6.1 Catalog bloat do bảng tạm

**Hiện tượng.** Truy vấn nào cũng chậm dần ở giai đoạn parse/plan; `pg_attribute` phình to hơn bảng nghiệp vụ.

**Cơ chế.** Mỗi `CREATE TEMP TABLE` chèn hàng vào `pg_class`, `pg_attribute` (cả cột hệ thống), `pg_type`, `pg_depend`; drop thì để lại dead tuple. Đó là bảng heap bình thường, cần vacuum bình thường.

**Lab.** 8 000 giao dịch, mỗi giao dịch tạo một bảng tạm 5 cột kèm một index rồi `ON COMMIT DROP`:

| | trước | sau |
|---|---|---|
| `pg_total_relation_size('pg_attribute')` | 800 kB | **23 MB** |
| `pg_total_relation_size('pg_class')` | 232 kB | 2,4 MB |
| `n_dead_tup` của `pg_attribute` | | 184 003 |

(Đo ngay sau lượt chạy, autovacuum chưa kịp chạy lần nào. Sau đó DDL tạo thêm 2 000 bảng và một lần `VACUUM pg_attribute` thủ công, kích thước ở 31 MB: vacuum không trả chỗ trống giữa file cho OS.)

**Phát hiện.** `SELECT relname, n_dead_tup, last_autovacuum FROM pg_stat_sys_tables ORDER BY n_dead_tup DESC;`

**Xử lý.** Dùng lại bảng tạm trong session (`ON COMMIT DELETE ROWS`), thay bằng CTE, mảng hoặc `unnest` khi dữ liệu nhỏ; chỉnh autovacuum cho catalog; giao dịch dài giữ xmin sẽ làm catalog không dọn được. Co lại cần `VACUUM FULL pg_attribute`, khoá mạnh và gần như treo database trong lúc chạy.

### 6.2 `cached plan must not change result type`

**Hiện tượng.** Ngay sau migration thêm cột, ứng dụng lỗi loạt cho tới khi restart.

**Cơ chế.** Prepared statement nhớ kiểu kết quả đã công bố cho client. Invalidation buộc lập kế hoạch lại; nếu `SELECT *` giờ trả thêm cột, server không thể đổi "hợp đồng" nên báo lỗi.

**Lab.** Session 1 `PREPARE q(int) AS SELECT * FROM c2 WHERE id=$1; EXECUTE q(1);`. Session 2 `ALTER TABLE c2 ADD COLUMN z int`. Session 1 `EXECUTE q(1)`:

```text
ERROR:  cached plan must not change result type
```

**Xử lý.** Liệt kê cột tường minh thay vì `SELECT *`; driver hoặc pool phải bỏ statement cũ khi gặp lỗi này (pgjdbc có tuỳ chọn `autosave=conservative` để thử lại [S9]); chi tiết ở tầng giao thức thuộc REL-PG-45.

**Giới hạn.** Migration "tương thích ngược" về SQL vẫn có thể không tương thích với statement đã prepare.

### 6.3 DDL không MVCC-safe

**Hiện tượng.** Job đối soát `REPEATABLE READ` thỉnh thoảng thấy một bảng **rỗng**.

**Cơ chế.** `TRUNCATE` và `ALTER TABLE` dạng rewrite thay file dữ liệu. Giao dịch có snapshot lấy trước khi DDL commit, nhưng **chưa từng chạm** bảng đó (nên không giữ `ACCESS SHARE`), sẽ thấy bảng mới như rỗng. [S2] Ngoài ra, truy cập catalog nội bộ không theo isolation của giao dịch: bảng mới tạo vẫn "thấy được" dù hàng trong đó thì không. [S2]

**Xử lý.** Giao dịch cần nhất quán nên chạm mọi bảng cần dùng ngay đầu (ví dụ `LOCK TABLE ... IN ACCESS SHARE MODE`); không chạy rewrite song song với job đọc dài.

### 6.4 Phụ thuộc view chặn schema migration

**Hiện tượng.**

```text
ERROR:  cannot alter type of a column used by a view or rule
DETAIL:  rule _RETURN on view v depends on column "name"
ERROR:  cannot drop column name of table item because other objects depend on it
```

**Cơ chế.** `pg_depend` ghi rule của view phụ thuộc từng cột (lab: ba hàng `rule _RETURN on view v`, cho ba cột view dùng). Kế hoạch đã lưu trong rule mang kiểu cũ, server không tự viết lại.

**Phát hiện.** `pg_describe_object` trên `pg_depend`, hoặc thử migration trên bản sao schema.

**Xử lý.** Trong **một** giao dịch: drop view (theo đúng thứ tự phụ thuộc), đổi cột, tạo lại view và cấp lại quyền. `CASCADE` xoá cả những thứ bạn không biết là tồn tại, đừng dùng mù. Giới hạn: drop view làm mất grant và cần `ACCESS EXCLUSIVE` trên view đang được đọc.

### 6.5 View phân quyền làm rò dữ liệu

**Hiện tượng.** `mine` là `SELECT * FROM doc WHERE owner='alice'`; user `eve` chỉ có `SELECT` trên view nhưng đọc được `secret` của người khác.

**Cơ chế.** Sau khi view được trộn vào truy vấn, planner sắp thứ tự các điều kiện theo chi phí. Hàm do người dùng viết, khai `cost` cực nhỏ, được chạy **trước** điều kiện của view và nhìn thấy mọi hàng.

**Lab.**

```sql
CREATE FUNCTION public.leak(text) RETURNS boolean LANGUAGE plpgsql COST 0.0000001
AS $$begin raise notice 'thay: %', $1; return true; end$$;
SELECT id FROM s.mine WHERE public.leak(secret);
```

```text
NOTICE:  thay: A-secret
NOTICE:  thay: B-secret        -- hàng của bob, không nằm trong kết quả
```

Sau `ALTER VIEW s.mine SET (security_barrier = true)` chỉ còn `thay: A-secret`.

**Cách hệ thống xử lý và giới hạn.** `security_barrier` buộc điều kiện của view (và điều kiện dùng toán tử `LEAKPROOF`) chạy trước điều kiện của người dùng [S7]; cái giá là một số tối ưu (đẩy điều kiện xuống để dùng index) không còn. Nó không chặn kênh phụ: kẻ tấn công vẫn có thể suy đoán về hàng bị ẩn qua thời gian chạy hay plan trong `EXPLAIN` [S15]. Với RLS, kiểm tra unique và khoá ngoại luôn bỏ qua policy, cũng là một kênh rò. [S16]

### 6.6 Quyền của view là quyền của chủ view

**Cơ chế.** Mặc định, quyền trên bảng nền được kiểm theo **chủ view**; người dùng view không cần quyền trên bảng. Với `security_invoker = true` (15+ [S17]), kiểm theo người gọi, và RLS áp chính sách của người gọi. [S7]

**Lab.** Cùng `eve`: mặc định `SELECT id FROM s.mine` trả `1`; bật `security_invoker` thì `ERROR: permission denied for table doc`.

**Bẫy.** Trên bảng có row-level security, view (không `security_invoker`) áp policy theo **chủ view** [S7]. Chủ view là superuser, role có `BYPASSRLS` hoặc chủ bảng (khi bảng không `FORCE ROW LEVEL SECURITY`) thì policy bị **bỏ qua** [S16]. Lab: `eve` đọc trực tiếp chỉ thấy hàng của mình, đọc qua view của chủ bảng thấy tất cả; sau `FORCE ROW LEVEL SECURITY` thì không còn. Kiểm tra `reloptions` của mọi view đặt trên bảng có RLS (REL-PG-25).

### 6.7 Rule trên DML không phải trigger

**Cơ chế.** Rule `ON INSERT` không chạy "sau mỗi hàng"; nó **viết lại câu lệnh**. Biểu thức trong `NEW.x` được chép sang câu lệnh phụ và đánh giá lại.

**Lab.**

```sql
CREATE TABLE src(i serial, x int);  CREATE TABLE audit(i int);
CREATE RULE src_ins AS ON INSERT TO src DO ALSO INSERT INTO audit VALUES (new.i);
INSERT INTO src(x) VALUES (1),(2),(3);
-- src.i  : 1,2,3
-- audit.i: 4,5,6        nextval() chạy hai lần
```

Ngoài ra, bảng có rule `INSERT` hoặc `UPDATE` không dùng được `INSERT ... ON CONFLICT` [S10]. Tài liệu cũng nhận xét trigger đơn giản hơn về khái niệm và dễ làm đúng hơn [S11].

**Xử lý.** Dùng trigger (REL-PG-28) cho audit; chỉ để rule system làm việc của view.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16, instance riêng

```sql
CREATE SCHEMA s; SET search_path=s;
CREATE TABLE item(id int PRIMARY KEY, name text, price int);
INSERT INTO item SELECT g,'i'||g,g FROM generate_series(1,100000) g;
CREATE VIEW v AS SELECT id,name FROM item WHERE price>10;

SELECT ctid, xmin FROM pg_class WHERE oid='item'::regclass;
ALTER TABLE item ADD COLUMN qty int DEFAULT 7;
SELECT ctid, xmin FROM pg_class WHERE oid='item'::regclass;
SELECT attname, atthasmissing, attmissingval FROM pg_attribute
WHERE attrelid='item'::regclass AND attname='qty';
ALTER TABLE item DROP COLUMN qty;

SELECT pg_describe_object(classid,objid,objsubid) FROM pg_depend
WHERE refobjid='item'::regclass AND deptype='n';
```

Lab catalog bloat (chạy bằng `pgbench -n -f tmp.sql -c 4 -j 2 -t 2000`):

```sql
BEGIN;
CREATE TEMP TABLE t_work(a int, b text, c int, d int, e int) ON COMMIT DROP;
CREATE INDEX ON t_work(a);
COMMIT;
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "DDL không đi qua MVCC"
> Catalog là bảng MVCC; vì thế DDL rollback được. Riêng file dữ liệu bị thay thì snapshot cũ không thấy bản cũ. [S2]

> [!question]- "`DROP COLUMN` giải phóng dung lượng ngay"
> Không. [S3]

> [!question]- "View là câu SQL được lưu"
> Là cây truy vấn đã phân giải theo OID.

> [!question]- "View làm chậm truy vấn"
> View thường được trộn vào truy vấn ngoài. Chậm thường do view làm nhiều việc hơn cần (join thừa, `DISTINCT`, barrier).

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Vì sao `TRUNCATE` rollback được dù "xoá file"?
> Nó tạo relfilenode mới và cập nhật `pg_class` trong giao dịch; rollback thì hàng cũ, trỏ file cũ, vẫn hiệu lực.

> [!question]- Câu 2. 300 kết nối, mỗi kết nối đã chạm 2 000 bảng như lab. Cache catalog cỡ bao nhiêu?
> Ngoại suy tuyến tính từ 18 MB: hơn 5 GB. Đây là ước lượng.

> [!question]- Câu 3. Đổi tên hai bảng để "swap" dữ liệu. View thấy gì?
> View theo OID nên đi theo bảng cũ; phải tạo lại view.

> [!question]- Câu 4. Vì sao thêm cột `DEFAULT now()` nhanh còn `DEFAULT clock_timestamp()` chậm?
> `now()` ổn định trong câu lệnh nên tính một lần; `clock_timestamp()` volatile nên phải rewrite. [S3]

## 10. Checklist

- [ ] Theo dõi dead tuple của `pg_attribute`, `pg_class`.
- [ ] Không tạo bảng tạm cho mỗi request.
- [ ] Không `SELECT *` trong prepared statement và view lâu dài.
- [ ] Migration được thử trên schema có đủ view phụ thuộc.
- [ ] View dùng để phân quyền có `security_barrier`, đã cân nhắc `security_invoker`.
- [ ] Không dùng rule cho audit.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| DDL không MVCC-safe, truy cập catalog | S2 |
| Rewrite, `DROP COLUMN` | S3 |
| `attisdropped`, `attmissingval` | S4 |
| Hàng đợi invalidation | S5 |
| View là rule | S6 |
| `security_barrier`, `security_invoker`, updatable view | S7 |
| Refresh materialized view | S8 |
| `autosave` của pgjdbc | S9 |
| Rule và `ON CONFLICT`; rule so với trigger | S10, S11 |
| Giới hạn cột; thời điểm đọc invalidation; kênh phụ; RLS qua view; phiên bản `security_invoker` | S12–S17 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/current/mvcc-caveats.html
- **S3** — https://www.postgresql.org/docs/current/sql-altertable.html
- **S4** — https://www.postgresql.org/docs/current/catalog-pg-attribute.html
- **S5** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/ipc/sinvaladt.c
- **S6** — https://www.postgresql.org/docs/current/rules-views.html
- **S7** — https://www.postgresql.org/docs/current/sql-createview.html
- **S8** — https://www.postgresql.org/docs/current/sql-refreshmaterializedview.html
- **S9** — https://jdbc.postgresql.org/documentation/use/
- **S10** — https://www.postgresql.org/docs/current/sql-createrule.html
- **S11** — https://www.postgresql.org/docs/current/rules-triggers.html
- **S12** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/limits.sgml
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/access/transam/xact.c (`AtStart_Cache`)
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/storage/lmgr/lmgr.c (`LockRelationOid`)
- **S15** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/rules.sgml
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/ddl.sgml (Row Security Policies)
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_15_19/doc/src/sgml/release-15.sgml

> [!warning] Lưu ý trung thực
> Đã đối chiếu lại (2026-12-24); không còn đánh dấu chưa kiểm. Kênh phụ không được tái hiện trong lab. Con số bloat và cache phụ thuộc schema của lab; không nên dùng làm định mức.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-28-PLpgSQL-Function-Trigger-Procedure|REL-PG-28 PostgreSQL: PL/pgSQL, function, trigger, procedure]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-46-Mo-Rong-PostgreSQL-Type-Operator-Index-AM-Worker-JIT|REL-PG-46 Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
