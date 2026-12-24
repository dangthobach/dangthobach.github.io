---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, data-modeling, hierarchy, closure-table, ltree, inheritance, eav, jsonb, postgresql, learning]
aliases: [Mô hình hoá phân cấp, Closure table, Nested set, Materialized path, Polymorphic association, EAV]
---

# F-07 — Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV

> **Bài này dành cho ai?** Bạn viết được recursive CTE, nhưng muốn biết khi nào nó không đủ, mỗi cách lưu cây trả giá ở đâu, và làm sao giữ toàn vẹn khi một "quan hệ" trỏ tới nhiều loại đối tượng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track nền tảng quan hệ. Đọc trước: [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit]] (không bắt buộc).

> [!question] Đọc xong bạn trả lời được
> 1. Bốn cách lưu cây khác nhau ở chi phí đọc, chi phí chuyển nhánh và invariant nào?
> 2. Vì sao hai thao tác chuyển nhánh hợp lệ có thể cùng nhau tạo ra chu trình?
> 3. Closure table tốn bao nhiêu row?
> 4. Vì sao `commentable_type + commentable_id` là quan hệ database không bảo vệ được?
> 5. Single table, class table, concrete table: chọn theo tiêu chí gì?
> 6. EAV và `jsonb` hỏng ở chỗ nào?

> [!summary] TL;DR
> 1. **Adjacency list** là bản ghi gốc tốt nhất: một cột, FK thật, chuyển nhánh sửa một row. Đọc sâu tốn một vòng lặp mỗi tầng.
> 2. Path, nested set, closure là **dữ liệu dẫn xuất** đổi chi phí đọc lấy chi phí ghi.
> 3. Số row closure = tổng (độ sâu + 1) của mọi node: cân bằng thì O(n log n), chuỗi dài thì O(n²).
> 4. "Không có chu trình" là invariant liên row: trigger kiểm tra đơn thuần ở `READ COMMITTED` **không đủ**; còn ở `REPEATABLE READ` thì thêm advisory lock hay `FOR UPDATE` trên gốc cũng **vẫn không đủ**.
> 5. Với đa hình, ưu tiên thiết kế mà FK vẫn khai báo được.
> 6. EAV mất kiểu, mất ràng buộc và làm optimizer ước lượng sai; `jsonb` gọn hơn nhưng không tự sửa chuyện ước lượng.

---

## 0. Ẩn dụ: sơ đồ tổ chức

Adjacency list là mỗi người chỉ biết **sếp trực tiếp**. Materialized path là in lên thẻ tên cả chuỗi "Tổng/Khối/Phòng/Nhóm". Nested set là xếp mọi người thành một hàng và ghi số thứ tự đầu, cuối của từng đơn vị. Closure table là cuốn sổ ghi **mọi cặp** cấp trên và cấp dưới. Đổi một phòng sang khối khác: cách đầu sửa một dòng, ba cách sau phải in lại rất nhiều.

## 1. Bốn cách lưu cây

![[Database-Mastery/assets/dbm-f-07-bon-cach-luu-cay.svg]]

### 1.1 Adjacency list

```sql
CREATE TABLE node(id int PRIMARY KEY, parent_id int REFERENCES node(id), name text);
CREATE INDEX ON node(parent_id);   -- bắt buộc nếu muốn đi xuống
```

Recursive CTE được thực thi **lặp**, không phải đệ quy: phần neo vào *working table*; mỗi vòng chạy phần đệ quy trên working table, kết quả thành working table mới, tới khi rỗng [S1]. Hệ quả: một cây sâu d tầng cần d vòng, mỗi vòng join theo `parent_id`. PostgreSQL không tự tạo index cho cột FK [S4]; thiếu nó, mỗi vòng quét cả bảng.

### 1.2 Materialized path và `ltree`

Mỗi node giữ đường từ gốc: `1.2.4`. "Toàn bộ cây con của 2" là một điều kiện: `path <@ '1.2'`. Extension `ltree` giới hạn mỗi label 1000 ký tự, path tối đa 65535 label; toán tử `<@` được index bằng **GiST** (B-tree trên `ltree` chỉ phục vụ so sánh thứ tự) [S2].

Invariant phải tự giữ: `path = parent.path || self`. Database không biết hai cột `parent_id` và `path` liên quan, nên chuyển nhánh phải cập nhật mọi hậu duệ:

```sql
UPDATE node
SET path = :new_parent_path || subpath(path, nlevel(:old_path) - 1)
WHERE path <@ :old_path;
```

Label nên là **id bất biến**, không phải tên; nếu không, đổi tên thư mục cũng viết lại cả cây con.

### 1.3 Nested set

Duyệt cây theo DFS, ghi `lft` khi đi vào và `rgt` khi đi ra. Hậu duệ của X là `lft BETWEEN X.lft AND X.rgt`; số hậu duệ là `(rgt - lft - 1) / 2`, không cần đếm. Giá: chèn một lá phải cộng 2 vào mọi `lft`/`rgt` đứng bên phải, trung bình là một phần đáng kể của cả cây, và các writer chặn nhau. Chỉ hợp cây gần như tĩnh được nạp theo lô.

### 1.4 Closure table

```sql
CREATE TABLE closure(anc int, des int, depth int, PRIMARY KEY(anc, des));
CREATE INDEX ON closure(des);
```

Chứa mọi cặp tổ tiên, hậu duệ, **kể cả chính nó** (depth 0). Mỗi node đóng góp (độ sâu + 1) row. Cây cân bằng: O(n log n). Chuỗi n node: n(n+1)/2.

Chuyển cây con `S` sang cha mới `P` gồm hai bước trong một transaction:

```sql
-- 1. cắt: xoá cặp (tổ tiên cũ của S, mọi node trong cây con S)
DELETE FROM closure c USING closure s, closure a
WHERE s.anc = :s AND c.des = s.des
  AND a.des = :s AND a.anc <> :s AND c.anc = a.anc;
-- 2. ghép: tích Descartes (tổ tiên của P) x (cây con S)
INSERT INTO closure
SELECT p.anc, s.des, p.depth + s.depth + 1
FROM closure p CROSS JOIN closure s
WHERE p.des = :p AND s.anc = :s;
```

### 1.5 Số đo trên cùng một cây

Lab trên PostgreSQL 16.16: 111.111 node, fanout 10, 6 tầng.

| Đại lượng | Kết quả quan sát |
|---|---|
| Số row closure | 654.321 (gấp 5,9 lần số node) |
| Kích thước closure gồm index | 51 MB |
| Đếm cây con 11.111 node, recursive CTE | 23.460 buffer hit, 7,9 ms |
| Cùng câu, closure (index-only scan) | 34 buffer hit, 0,7 ms |
| Cùng câu, `ltree` + GiST | 366 buffer hit, 1,5 ms |
| Chuyển cây con 1.111 node | xoá 2.222 row, chèn 2.222 row |

Đọc đúng con số: recursive CTE chạm buffer nhiều hơn gần 700 lần so với closure vì mỗi node một lần descent index, nhưng **7,9 ms** vẫn chấp nhận được với đa số API. Mọi thứ nằm trong cache; dữ liệu lạnh sẽ làm khoảng cách lớn hơn. Đừng dựng closure table trước khi đo.

| | Đọc cây con | Đọc tổ tiên | Chèn lá | Chuyển nhánh k node, độ sâu d |
|---|---|---|---|---|
| Adjacency | d vòng lặp | d vòng lặp | 1 row | 1 row |
| Path | 1 index scan | tách từ path | 1 row | k row |
| Nested set | 1 range scan | 1 điều kiện | O(n) row | O(n) row |
| Closure | 1 index scan | 1 index scan | d+1 row | cỡ k·d row |

**Thiết kế thực dụng:** giữ adjacency list làm sự thật; thêm path hoặc closure làm cấu trúc dẫn xuất khi số đo đòi hỏi, cập nhật **cùng transaction** và có job đối soát dựng lại được từ `parent_id`.

---

## 2. Đa hình: một quan hệ, nhiều loại đích

Ví dụ: bình luận gắn vào hoá đơn **hoặc** hợp đồng.

| Cách | Schema | FK | Đánh đổi |
|---|---|---|---|
| Polymorphic pair | `target_type text, target_id int` | **Không** | Gọn; row mồ côi; join phải rẽ nhánh |
| Nhiều FK nullable | `invoice_id`, `contract_id` + CHECK | Có | Thêm loại = thêm cột và sửa CHECK |
| Bảng nối theo loại | `invoice_comment`, `contract_comment` | Có | Toàn vẹn tốt; đọc "mọi bình luận" phải UNION |
| Supertype | `commentable(id, kind)`; invoice và contract đều tham chiếu 1-1 | Có | Một FK duy nhất; thêm một insert và join |

```sql
CHECK (num_nonnulls(invoice_id, contract_id) = 1)
```

Supertype muốn chặt thì đưa `kind` vào khoá: `commentable` có `UNIQUE(id, kind)`, bảng `invoice` có cột `kind` cố định bằng CHECK và FK `(id, kind)`. Nhờ đó một id không thể vừa là invoice vừa là contract.

## 3. Kế thừa: ba ánh xạ và một tính năng

| Chiến lược (JPA) | Hình dạng | Mạnh | Yếu |
|---|---|---|---|
| Single table (`SINGLE_TABLE`) | Một bảng + cột phân loại | Không join; đọc đa hình rẻ | Cột subtype phải nullable; NOT NULL có điều kiện phải viết bằng CHECK |
| Class table (`JOINED`) | Bảng cha + bảng con cùng PK | Ràng buộc chuẩn, FK tới cha được | Join theo độ sâu; insert nhiều bảng |
| Concrete table (`TABLE_PER_CLASS`) | Mỗi lớp một bảng đầy đủ | Không join khi đọc một loại | Không có unique/FK chung; đọc đa hình là UNION |

PostgreSQL còn có **table inheritance** (`INHERITS`), khác hẳn: unique, primary key, foreign key và index **không được kế thừa**; CHECK và NOT NULL thì có [S3]. Lab: `base(id PRIMARY KEY)` và `child INHERITS (base)`, chèn `id = 1` vào cả hai; `SELECT ... FROM base` trả **hai row id 1** dù cha có primary key. Đừng dùng `INHERITS` để mô hình hoá domain; muốn chia bảng vật lý thì dùng declarative partitioning.

## 4. EAV và `jsonb`

EAV (`entity, attribute, value`) cho phép thêm thuộc tính không cần DDL. Cái giá:

- `value` là `text`: mất kiểu, so sánh số sai, không CHECK hay FK theo từng thuộc tính.
- "Thuộc tính bắt buộc" không diễn đạt được.
- Lọc k thuộc tính cần k self-join hoặc `GROUP BY ... HAVING`.
- Thống kê nằm trên cột `value` chung cho mọi thuộc tính.

Lab: 200.000 thực thể, 3 thuộc tính mỗi cái; lọc `color='c3' AND size='s3'`.

| | EAV | Cột thường + `jsonb` + GIN |
|---|---|---|
| Kích thước gồm index | 46 MB | 23 MB (đã gồm cả hai cột thường lặp lại) |
| Thời gian | 26,9 ms (hai bitmap scan + hash join) | 5,5 ms (một GIN scan) |
| Ước lượng row (thật: 2.858) | 346 | **20** ở lần chạy đầu; chạy lại ra 1.982–4.040 |

Dòng cuối là điều hay bị bỏ qua: planner không có thống kê theo từng khoá cho `jsonb @>`. Nó thử toán tử trên mẫu giá trị `jsonb` nguyên khối (MCV và histogram) rồi kẹp kết quả vào khoảng [0,0001; 0,9999] [S10]; con số 20 = 200.000 × 0,0001 chính là sàn kẹp. Chạy lại trên 16.16 với vài cách sinh dữ liệu khác, ước lượng nằm trong 1.982–4.040. Vì vậy đừng đọc thành "`jsonb` luôn lệch 100 lần": sai số phụ thuộc dữ liệu và mẫu `ANALYZE`, khó đoán trước, và khi lệch lớn trong một join thì planner có thể chọn nested loop thảm hoạ. Thuộc tính thường xuyên lọc hoặc join nên là **cột thật** (hoặc generated column), để có thống kê và ràng buộc; `jsonb` cho phần đuôi thưa. Với các cột tương quan, `CREATE STATISTICS (dependencies, mcv)` giúp planner; nó áp dụng cho cột và biểu thức [S6], không tự "nhìn vào" mọi khoá JSON. Lab: khai statistics trên `(data->>'color'), (data->>'size')` giúp câu `data->>'color'='c3' AND data->>'size'='s3'` được ước lượng 2.667 (thật 2.858), còn `data @> ...` vẫn đi theo cơ chế mẫu nguyên khối ở trên.

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — Chu trình sinh ra từ hai lệnh đều hợp lệ

**Hiện tượng.** Một nhánh biến mất khỏi cây; recursive query chạy không dừng.

**Nguyên nhân.** "Không chu trình" là tính chất của **cả tập row**. A chuyển node 2 vào dưới 3, B chuyển 3 vào dưới 2. Mỗi trigger chỉ thấy dữ liệu đã commit, cả hai đều kết luận an toàn; hai lệnh sửa hai row khác nhau nên không xung đột khoá. Đây là write skew.

![[Database-Mastery/assets/dbm-f-07-write-skew-chu-trinh.svg]]

**Lab (đã chạy).** Trigger `BEFORE UPDATE OF parent_id` đi ngược tổ tiên, báo lỗi nếu gặp chính mình. Đơn luồng: `UPDATE cat SET parent_id=2 WHERE id=1` bị chặn đúng. Hai phiên song song ở `READ COMMITTED`: cả hai commit, kết quả `(2,3)` và `(3,2)`, **chu trình thật**. Ở `SERIALIZABLE`: phiên B nhận `could not serialize access due to read/write dependencies`.

**Xử lý.** Chọn một: (a) `SERIALIZABLE` cho mọi đường ghi cây và retry; (b) `pg_advisory_xact_lock(tree_id)` trước khi kiểm tra, đơn giản và thường đủ vì chuyển nhánh hiếm; (c) `FOR UPDATE` trên gốc của cây. Khoá chỉ node đang chuyển là **không đủ**.

> [!warning] (b) và (c) chỉ đúng ở `READ COMMITTED`
> Lab trên 16.16: ở `REPEATABLE READ`, cả advisory lock lẫn `FOR UPDATE` trên gốc (đặt trong trigger) đều cho hai phiên cùng commit và sinh **chu trình thật**. Phiên chờ khoá xong vẫn kiểm tra bằng snapshot cũ, và vì không ai sửa row gốc nên không có lỗi serialization. Gọi `SELECT pg_advisory_xact_lock(...)` ngay đầu giao dịch cũng không cứu, vì chính câu `SELECT` đó đã chụp snapshot. Đường ghi cây phải chạy ở `READ COMMITTED` (ví dụ kiểm tra `current_setting('transaction_isolation')` trong function) hoặc dùng (a).

**Phát hiện.** Định kỳ tìm node không tới được từ gốc: `SELECT id FROM node EXCEPT SELECT id FROM (recursive từ gốc) t`.

### Vấn đề 2 — Truy vấn đệ quy gặp dữ liệu bẩn

**Hiện tượng.** CTE chạy mãi, ăn đầy temp.

**Nguyên nhân.** `UNION ALL` không nhớ gì. Đổi sang `UNION` vẫn lặp nếu có cột `depth`, vì mỗi vòng tạo row "mới" [S1].

**Xử lý.** Mệnh đề `CYCLE id SET is_cycle USING path` [S1]: giữ đường đã đi trên từng row và dừng nhánh khi gặp lại. Kèm `statement_timeout` và giới hạn độ sâu. Muốn thứ tự DFS/BFS dùng `SEARCH`; lưu ý nó chỉ tạo cột sắp xếp, không đổi thứ tự thực thi [S1].

**Giới hạn.** Trên đồ thị nhiều đường (DAG), `CYCLE` chỉ chống lặp trên **một đường**; số đường có thể tăng theo hàm mũ. Cần tập "đã thăm" toàn cục thì `UNION` chỉ trên cột id, hoặc viết hàm.

### Vấn đề 3 — Cấu trúc dẫn xuất trôi khỏi sự thật

**Hiện tượng.** Cây con đọc qua closure khác cây con đi theo `parent_id`; người dùng thấy (hoặc được phân quyền trên) node không còn thuộc nhánh.

**Nguyên nhân.** Một đường ghi không đi qua logic bảo trì (script sửa tay, bulk import), hoặc hai lần chuyển nhánh đồng thời mà bước 2 tính tích Descartes trên snapshot cũ.

**Xử lý.** Đặt bảo trì trong trigger hoặc một function duy nhất, thu hồi quyền ghi trực tiếp; serialize theo cây như vấn đề 1; đối soát bằng `EXCEPT` hai chiều giữa closure và CTE. Nếu closure dùng cho phân quyền, coi đối soát lệch là sự cố bảo mật.

### Vấn đề 4 — Row mồ côi và id trùng nghĩa trong đa hình

**Hiện tượng.** Bình luận của hợp đồng đã xoá "nhảy" sang đối tượng khác, hoặc biến mất âm thầm do inner join.

**Nguyên nhân.** `(target_type, target_id)` không có FK, nên xoá cha không chạm gì tới con; chuỗi `target_type` thường là tên class, đổi tên class là đứt dữ liệu.

**Phát hiện.** `LEFT JOIN` từng loại và đếm `IS NULL`.

**Xử lý.** Chuyển sang nhiều FK nullable hoặc supertype: thêm cột mới, backfill, thêm FK bằng `NOT VALID` rồi `VALIDATE CONSTRAINT` để tránh khoá lâu [S5]. Nếu buộc giữ (đích ở service khác) thì coi đó là tham chiếu **mềm**: dùng UUID, xử lý "không tìm thấy" là trường hợp bình thường.

### Vấn đề 5 — EAV lớn dần thành "database trong database"

**Hiện tượng.** Màn hình danh sách join 15 lần; plan đổi thất thường; không ai biết thuộc tính nào còn dùng.

**Nguyên nhân.** Mỗi thuộc tính là một lần join, và thống kê không tách theo thuộc tính nên sai số nhân lên qua từng join.

**Xử lý.** Đo tần suất dùng từng attribute; nâng những cái nóng thành cột; phần còn lại gom vào `jsonb` với schema được ứng dụng kiểm (và CHECK cho khoá bắt buộc). Di chuyển theo expand/contract: ghi song song, đối soát, đổi đường đọc.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Recursive CTE chậm, phải dùng closure table"
> Lab cho thấy 11.111 node trong khoảng 8 ms. Chậm thường do thiếu index trên `parent_id` hoặc trả về quá nhiều row.

> [!question]- "Materialized path không cần quan tâm đồng thời"
> Chuyển nhánh sửa nhiều row; một lệnh chèn con song song có thể ghép vào path cha **cũ**.

> [!question]- "Trigger chặn chu trình là đủ"
> Chỉ đúng khi các writer được tuần tự hoá **và** phép kiểm tra đọc được dữ liệu mới nhất sau khi chờ (`READ COMMITTED`), hoặc khi chạy `SERIALIZABLE`.

> [!question]- "`jsonb` thay EAV là xong chuyện hiệu năng"
> Tốc độ quét tốt hơn, ước lượng có thể còn tệ.

## 7. Tự kiểm tra

> [!question]- Câu 1. Chuỗi 10.000 node thì closure có bao nhiêu row?
> Khoảng 50 triệu: n(n+1)/2 = 50.005.000.

> [!question]- Câu 2. Cây danh mục đọc liên tục, đổi mỗi quý, chọn gì?
> Adjacency làm gốc cộng path hoặc nested set dựng lại theo lô; hoặc cache cả cây trong ứng dụng nếu nhỏ.

> [!question]- Câu 3. Vì sao khoá hai row đang sửa không chặn được chu trình?
> A và B sửa hai row khác nhau; xung đột nằm ở dữ liệu **đọc** trong lúc kiểm tra.

> [!question]- Câu 4. Cần FK từ `payment` tới "bất kỳ chứng từ nào". Thiết kế?
> Supertype `document(id, kind)`; mọi loại chứng từ tham chiếu 1-1; `payment.document_id` là FK thật.

## 8. Checklist

- [ ] Có đúng một nguồn sự thật cho quan hệ cha con.
- [ ] `parent_id` có index; truy vấn đệ quy có `CYCLE` hoặc giới hạn.
- [ ] Mọi đường ghi cây được tuần tự hoá, không chỉ có trigger; dùng khoá thì chạy ở `READ COMMITTED`, không phải `REPEATABLE READ`.
- [ ] Cấu trúc dẫn xuất có job đối soát.
- [ ] Không còn quan hệ đa hình nội bộ thiếu FK.
- [ ] Thuộc tính lọc thường xuyên là cột thật.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Thuật toán working table; `UNION`/`UNION ALL`; `CYCLE`, `SEARCH` | S1 |
| Giới hạn `ltree`, loại index cho `<@` | S2 |
| Table inheritance không kế thừa PK/unique/FK/index | S3 |
| Khai báo FK không tự tạo index trên cột tham chiếu | S4 |
| `NOT VALID` rồi `VALIDATE CONSTRAINT` | S5 |
| Extended statistics áp dụng cho cột và biểu thức | S6 |
| Ba ánh xạ kế thừa `SINGLE_TABLE`, `JOINED`, `TABLE_PER_CLASS` | S7 |
| `SERIALIZABLE` báo lỗi serialization và phải retry | S8 |
| Advisory lock mức transaction | S9 |
| Cách ước lượng của `@>` (`matchingsel`), mức kẹp | S10 |
| Mọi số đo, hành vi chu trình, ước lượng row | Lab chạy trên PostgreSQL 16.16 |

- **S1** — https://www.postgresql.org/docs/current/queries-with.html
- **S2** — https://www.postgresql.org/docs/current/ltree.html
- **S3** — https://www.postgresql.org/docs/current/ddl-inherit.html
- **S4** — https://www.postgresql.org/docs/current/ddl-constraints.html
- **S5** — https://www.postgresql.org/docs/current/sql-altertable.html
- **S6** — https://www.postgresql.org/docs/current/sql-createstatistics.html
- **S7** — https://jakarta.ee/specifications/persistence/3.1/jakarta-persistence-spec-3.1.html
- **S8** — https://www.postgresql.org/docs/current/transaction-iso.html
- **S9** — https://www.postgresql.org/docs/current/explicit-locking.html
- **S10** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/adt/selfuncs.c
- Đọc thêm, không có link mở được và không dùng làm dẫn chứng cho khẳng định nào: J. Celko, *Trees and Hierarchies in SQL for Smarties*; B. Karwin, *SQL Antipatterns*; M. Fowler, *Patterns of Enterprise Application Architecture*.

> Lưu ý trung thực: con số ước lượng 20 không tái hiện được khi chạy lại (xem mục 4). Nested set chưa được lab. Thời gian đo với cache nóng, một máy, một lần chạy; chỉ nên đọc theo bậc độ lớn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit|F-06 Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit|F-06 Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
