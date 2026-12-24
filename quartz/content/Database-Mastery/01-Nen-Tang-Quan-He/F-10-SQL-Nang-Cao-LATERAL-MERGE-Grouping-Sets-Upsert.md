---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, sql, lateral, merge, grouping-sets, upsert, on-conflict, concurrency, postgresql, learning]
aliases: [LATERAL join, MERGE, GROUPING SETS, Upsert, ON CONFLICT, Get or create, Speculative insertion]
---

# F-10 — SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời

> **Bài này dành cho ai?** Bạn viết được cú pháp của cả bốn, và muốn biết chúng hành xử ra sao khi **hai transaction chạy cùng lúc**: cái nào hứa nguyên tử, cái nào không.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track nền tảng quan hệ. Nên đọc trước: [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands]].

> [!question] Đọc xong bạn trả lời được
> 1. `LATERAL` thực thi như thế nào, khi nào nó là lựa chọn đúng?
> 2. Vì sao `MERGE` có thể lỗi unique violation trong khi `ON CONFLICT` thì không?
> 3. `ON CONFLICT DO NOTHING RETURNING` trả gì khi có xung đột?
> 4. "Get-or-create" trong một câu lệnh sai ở đâu?
> 5. Upsert nhiều row gây deadlock thế nào?
> 6. Phân biệt NULL dữ liệu và NULL do subtotal bằng gì?

> [!summary] TL;DR
> 1. `LATERAL` cho subquery trong `FROM` nhìn thấy row bên trái; thường thực thi như vòng lặp theo từng row ngoài.
> 2. `GROUPING SETS`/`ROLLUP`/`CUBE` tính nhiều mức gom trong một truy vấn; dùng `GROUPING()` để đọc đúng NULL.
> 3. `INSERT ... ON CONFLICT DO UPDATE` bảo đảm **insert hoặc update** nguyên tử dưới đồng thời, dựa trên một unique index.
> 4. `MERGE` là một **join rồi mới hành động**; không có bảo đảm đó, có thể ném unique violation.
> 5. `DO NOTHING` không trả row xung đột, và row vừa commit có thể vô hình với snapshot của câu lệnh.
> 6. Upsert theo lô: khử trùng lặp, **sắp theo khoá**, sẵn sàng retry.

---

## 0. Ẩn dụ: đặt chỗ ngồi

"Ghế 12A còn không? Còn thì đặt" là hai bước; giữa hai bước người khác có thể ngồi vào. `MERGE` giống nhìn sơ đồ chỗ rồi đi tới ghế. `ON CONFLICT` giống cứ ngồi xuống, nếu soát vé báo đã có người thì đứng dậy và làm phương án hai. Cách sau chịu được tranh chấp vì việc kiểm tra và việc ghi là một.

## 1. `LATERAL`

Bình thường mỗi mục trong `FROM` được đánh giá độc lập. `LATERAL` cho phép mục sau tham chiếu cột của mục trước; với hàm trả tập hợp, từ khoá này là tuỳ chọn [S1].

```sql
SELECT c.id, o.*
FROM customer c
LEFT JOIN LATERAL (
  SELECT * FROM orders o
  WHERE o.customer_id = c.id
  ORDER BY o.created_at DESC
  LIMIT 2
) o ON true;
```

Plan điển hình là `Nested Loop` với phía trong chạy lại cho từng row ngoài. Chi phí ≈ số row ngoài × chi phí một lần tra, nên cần index khớp (`customer_id, created_at DESC`) và tập ngoài không quá lớn.

Ba chi tiết:

- `CROSS JOIN LATERAL` **bỏ** khách không có đơn; muốn giữ phải `LEFT JOIN LATERAL ... ON true` (đã kiểm trên lab).
- Nếu subquery là aggregate không `GROUP BY` (`SELECT count(*) ...`), nó luôn trả một row, nên khách không có đơn vẫn xuất hiện với `n = 0` kể cả khi `CROSS JOIN` (đã kiểm).
- Trong lab của F-09 (1.000 nhóm trên 1 triệu row), top-3 bằng `LATERAL` mất 7 ms so với 755 ms của `row_number()`.

Công dụng khác: đặt tên cho biểu thức trung gian (`CROSS JOIN LATERAL (SELECT price * qty AS gross) g`), mở mảng/JSON thành row, gọi hàm theo từng row.

## 2. `GROUPING SETS`, `ROLLUP`, `CUBE`

| Viết | Tương đương [S1] |
|---|---|
| `ROLLUP (a, b, c)` | `(a,b,c), (a,b), (a), ()` |
| `CUBE (a, b)` | `(a,b), (a), (b), ()` |
| `ROLLUP (a, (b, c))` | `(a,b,c), (a), ()` |

Nhiều grouping item trong một `GROUP BY` nhân chéo nhau và có thể sinh set trùng; `GROUP BY DISTINCT` loại chúng [S1].

Lab với dữ liệu có `product` là NULL thật:

```
 region | product | sum | grouping
 N      |         |   2 | 0     <- NULL trong DỮ LIỆU
 N      | x       |   1 | 0
 N      |         |   3 | 1     <- subtotal của N
        |         |   7 | 3     <- tổng cộng
```

Hai dòng `N | NULL` trông y hệt. `GROUPING(region, product)` trả bitmask: bit bật nghĩa là cột đó **bị gộp**. Đừng dùng `COALESCE(product, 'Tổng')`.

Về thực thi, planner có thể phục vụ các set lồng nhau bằng một lần sort, dùng nhiều bảng hash, hoặc kết hợp (`MixedAggregate`) [S9]. `CUBE` trên n cột sinh 2ⁿ set.

## 3. `ON CONFLICT`: bên trong

```sql
INSERT INTO kv(k, v) VALUES ('n', 1)
ON CONFLICT (k) DO UPDATE SET v = kv.v + excluded.v;
```

`(k)` là **arbiter**: PostgreSQL suy ra unique index có đúng các cột/biểu thức đó; partial index thì phải lặp lại predicate; không suy ra được là lỗi. `DO UPDATE` bảo đảm kết quả insert-hoặc-update nguyên tử kể cả khi đồng thời cao, trừ khi có lỗi độc lập khác. Exclusion constraint không làm arbiter cho `DO UPDATE` được [S2].

![[Database-Mastery/assets/dbm-f-10-speculative-insert.svg]]

Cơ chế (**speculative insertion**) [S3]: dò index trước; không thấy thì chèn tuple ở trạng thái "thử", rồi chèn index entry với kiểm tra trùng nguyên tử. Nếu lúc đó phát hiện kẻ khác đã chen vào, tuple thử được **rút lại mà không abort transaction**, rồi quay lại xử lý xung đột. Hai bên cùng chèn thử có thể chờ nhau; để tránh deadlock lẫn livelock, quy tắc là bên có XID lớn hơn lùi trước, bên kia đứng chờ [S3].

Hệ quả quan sát được trên lab:

- **Đốt sequence.** `tag(id serial, name UNIQUE)`: chèn `a` (id 1), ba lần chèn trùng `a` với `DO NOTHING`, rồi chèn `b` nhận **id 5**. Giá trị mặc định được lấy trước khi biết có xung đột.
- **`DO UPDATE` "vô hại" vẫn ghi.** `SET name = excluded.name` để ép `RETURNING id`: `ctid` đổi từ `(0,1)` sang `(0,3)`, tức thêm một phiên bản tuple, WAL, và việc cho vacuum.
- **Điều kiện `DO UPDATE ... WHERE`** false thì không ghi và **không trả row** [S2], nhưng row **vẫn bị khoá**: phiên khác `UPDATE` row đó đã hết `lock_timeout` trong khi phiên upsert còn mở.

## 4. `MERGE`

```sql
MERGE INTO stock t
USING delta s ON t.sku = s.sku
WHEN MATCHED AND t.qty + s.d > 0 THEN UPDATE SET qty = t.qty + s.d
WHEN MATCHED THEN DELETE
WHEN NOT MATCHED THEN INSERT VALUES (s.sku, s.d);
```

`MERGE` join nguồn với đích, gán mỗi cặp trạng thái MATCHED / NOT MATCHED, rồi chạy **mệnh đề đầu tiên** đúng. Một row đích bị cập nhật hai lần là lỗi cardinality; hai row nguồn cùng khoá chưa tồn tại sẽ cùng chèn và vi phạm unique [S4].

| | `ON CONFLICT` | `MERGE` |
|---|---|---|
| Quyết định dựa trên | Xung đột ở unique index | Kết quả join theo snapshot |
| Cần unique index | Bắt buộc | Không |
| Insert đồng thời cùng khoá | Chuyển sang update | Có thể lỗi unique |
| Nhiều hành động, `DELETE` | Không | Có |
| Điều kiện nối | Đẳng thức trên arbiter | Biểu thức bất kỳ |
| Row chỉ có ở đích | Không xử lý | `WHEN NOT MATCHED BY SOURCE` |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - PostgreSQL hỗ trợ `MERGE` từ bản 15; mức hỗ trợ ở các engine khác không đồng đều, còn MySQL/MariaDB dùng `ON DUPLICATE KEY` [S7].
> - `WHEN NOT MATCHED BY SOURCE` là phần mở rộng ngoài chuẩn [S4][S7]. Nó cùng `RETURNING`/`merge_action()` xuất hiện từ bản 17 [S8].
> - PostgreSQL 19 thêm `INSERT ... ON CONFLICT DO SELECT ... RETURNING`, có thể kèm `FOR UPDATE/SHARE` [S5][S2].
> - Lab bài này chạy trên **16.16**; phần của 17 và 19 **chưa chạy**.

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — `MERGE` không phải upsert an toàn đồng thời

**Hiện tượng.** Code "upsert" bằng `MERGE` thỉnh thoảng ném `duplicate key value violates unique constraint` dưới tải.

**Nguyên nhân.** Quyết định NOT MATCHED dựa trên những gì join nhìn thấy. Row do transaction khác chèn mà chưa commit là vô hình; khi `INSERT` đụng unique, `MERGE` không quay lại nhánh MATCHED [S6].

**Lab (đã chạy).** Hai phiên cùng `MERGE` khoá `'n'` chưa tồn tại ở `READ COMMITTED`: A `MERGE 1`; B chờ rồi lỗi `kv_pkey`. Cùng kịch bản với `ON CONFLICT DO UPDATE`: cả hai thành công, `n = 2`.

**Giới hạn.** Với row **đã tồn tại**, `MERGE` ở `READ COMMITTED` đánh giá lại trên phiên bản mới và có thể chuyển sang mệnh đề khác, kể cả NOT MATCHED; không bảo đảm nhánh nào sẽ chạy [S6]. Không có unique index thì insert đồng thời sinh **row trùng âm thầm**.

**Xử lý.** Upsert một khoá: `ON CONFLICT`. Đồng bộ theo lô nhiều hành động: `MERGE` với một writer duy nhất (advisory lock), hoặc retry khi gặp `23505`.

### Vấn đề 2 — Get-or-create trả về không có gì

**Hiện tượng.** Hàm "lấy id của tag, chưa có thì tạo" thỉnh thoảng trả rỗng và ném `NoResultException`.

**Nguyên nhân.** `RETURNING` chỉ trả row thật sự được chèn hoặc cập nhật [S2]; `DO NOTHING` gặp xung đột trả 0 row. Mẫu CTE "chèn, union với select" chạy trong **một snapshot** lấy trước khi bên kia commit.

```sql
WITH ins AS (
  INSERT INTO kv VALUES ('n',1) ON CONFLICT (k) DO NOTHING RETURNING v)
SELECT v FROM ins
UNION ALL
SELECT v FROM kv WHERE k = 'n';
```

![[Database-Mastery/assets/dbm-f-10-get-or-create-race.svg]]

**Lab (đã chạy).** A chèn và giữ transaction 1 giây; B chạy câu trên: **0 row**, không lỗi. Đơn luồng thì luôn đúng, nên test thường không bắt được.

**Xử lý.** (a) Hai câu lệnh riêng ở `READ COMMITTED`: câu `SELECT` thứ hai lấy snapshot mới và thấy row (lab xác nhận), thêm vòng lặp phòng khi row bị xoá giữa chừng. (b) `DO UPDATE SET k = kv.k RETURNING v`: luôn trả row nhưng ghi thêm phiên bản tuple. (c) PostgreSQL 19: `DO SELECT` bảo đảm insert-hoặc-select nguyên tử [S2].

**Lưu ý `REPEATABLE READ`:** cách (a) không dùng được; lab cho `could not serialize access due to concurrent update` ngay tại lệnh `INSERT` vì row xung đột nằm ngoài snapshot.

### Vấn đề 3 — Mức isolation đổi ngữ nghĩa upsert

**Hiện tượng.** Cùng code chạy tốt ở một service, lỗi `40001` ở service khác có `@Transactional(isolation = REPEATABLE_READ)`.

**Nguyên nhân.** Ở `READ COMMITTED`, `DO UPDATE` được phép cập nhật cả row mà snapshot chưa thấy; `DO NOTHING` cũng có thể bỏ qua vì một row vô hình [S6]. Ở mức cao hơn, PostgreSQL từ chối hành động trên thứ transaction không nhìn thấy.

**Lab.** `ON CONFLICT DO UPDATE` ở `REPEATABLE READ` sau khi transaction đã lấy snapshot: B lỗi serialization.

**Xử lý.** Retry **cả transaction**, không chỉ câu lệnh [S6]; hoặc giữ đường upsert ở `READ COMMITTED`.

### Vấn đề 4 — Deadlock và lỗi cardinality khi upsert theo lô

**Hiện tượng.** `deadlock detected` giữa hai worker cùng nạp; hoặc `ON CONFLICT DO UPDATE command cannot affect row a second time`.

**Nguyên nhân.** Upsert giữ khoá row tới cuối transaction, khoá theo **thứ tự xử lý**. Worker 1 xử lý x rồi y, worker 2 y rồi x. Lỗi thứ hai là do một lô chứa trùng khoá arbiter [S2].

**Lab (đã chạy).** Đúng kịch bản đảo thứ tự: một phiên bị huỷ vì deadlock, phiên kia commit. `INSERT ... VALUES ('c'),('c') ON CONFLICT ... DO UPDATE` lỗi cardinality.

**Xử lý.**

```sql
INSERT INTO kv(k, v)
SELECT k, sum(v) FROM staging GROUP BY k   -- khử trùng, quy tắc gộp tường minh
ORDER BY k                                 -- thứ tự khoá thống nhất
ON CONFLICT (k) DO UPDATE SET v = kv.v + excluded.v;
```

Mọi writer phải dùng **cùng** thứ tự. Transaction ngắn và retry `40P01` vẫn cần, vì khoá từ lệnh khác trong transaction không được `ORDER BY` này che.

**Phát hiện.** Log deadlock của server liệt kê các câu lệnh liên quan; theo dõi `pg_stat_database.deadlocks`.

### Vấn đề 5 — Upsert không idempotent theo nghĩa nghiệp vụ

**Hiện tượng.** Message giao lại làm tồn kho cộng hai lần; hoặc sự kiện cũ tới sau ghi đè giá trị mới.

**Nguyên nhân.** Nguyên tử không đồng nghĩa idempotent. `v = kv.v + excluded.v` cộng mỗi lần chạy; `SET v = excluded.v` là "ghi sau thắng" theo thứ tự **đến**.

**Xử lý.**

```sql
ON CONFLICT (k) DO UPDATE
SET v = excluded.v, version = excluded.version
WHERE kv.version < excluded.version;
```

Với phép cộng dồn, ghi id sự kiện vào bảng `processed(event_id PRIMARY KEY)` bằng `ON CONFLICT DO NOTHING` và chỉ cộng khi row đó thật sự được chèn, trong **cùng transaction**. 0 row trả về ở đây là tín hiệu "đã xử lý hoặc cũ hơn", đừng coi là lỗi.

---

## 6. Hiểu lầm thường gặp

> [!question]- "`MERGE` là cú pháp chuẩn SQL nên an toàn hơn"
> Chuẩn hơn về cú pháp, yếu hơn về đồng thời cho upsert.

> [!question]- "`ON CONFLICT DO NOTHING` thì không tốn gì"
> Vẫn đốt sequence, vẫn chạy trigger `BEFORE INSERT` (lab 16.16), và có thể phải chờ transaction kia.

> [!question]- "`SELECT ... FOR UPDATE` rồi `INSERT` là đủ"
> Không khoá được row chưa tồn tại.

> [!question]- "Một câu lệnh thì luôn thấy dữ liệu mới nhất"
> Ở `READ COMMITTED`, một câu lệnh dùng một snapshot; chỉ riêng các đường cập nhật/xung đột mới nhìn vượt ra ngoài.

## 7. Tự kiểm tra

> [!question]- Câu 1. `ON CONFLICT (email)` khi index là `UNIQUE (lower(email))`?
> Lỗi suy luận; phải viết `ON CONFLICT (lower(email))`.

> [!question]- Câu 2. `ROLLUP(a,b)` sinh mức `(b)` không?
> Không. Dùng `CUBE` hoặc liệt kê `GROUPING SETS`.

> [!question]- Câu 3. Vì sao sắp xếp lô làm hết deadlock giữa hai lệnh upsert?
> Cả hai lấy khoá theo cùng một thứ tự toàn cục nên không tạo được chu trình chờ.

> [!question]- Câu 4. Xác định row được chèn hay cập nhật?
> Với `MERGE` (17+) dùng `merge_action()`. Với `ON CONFLICT DO UPDATE` từ PostgreSQL 18, `RETURNING` đọc được `old.*`, và giá trị cũ chỉ khác NULL khi có xung đột [S2], nên `old.<khoá chính> IS NULL` nghĩa là row vừa được chèn (chưa chạy, lab là 16.16). Mẹo `xmax <> 0` không được trang `INSERT` nhắc tới, đừng dựa vào nó.

## 8. Checklist

- [ ] Upsert đồng thời dùng `ON CONFLICT`, có unique index đúng.
- [ ] `MERGE` chỉ chạy đơn writer hoặc có retry.
- [ ] Get-or-create xử lý được trường hợp 0 row.
- [ ] Lô được khử trùng và sắp theo khoá.
- [ ] Có retry cho `40001`, `40P01` ở mức transaction.
- [ ] Ngữ nghĩa idempotent được thiết kế riêng, không dựa vào "upsert".
- [ ] Báo cáo subtotal dùng `GROUPING()`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| `LATERAL`, `ROLLUP`, `CUBE`, `GROUP BY DISTINCT` | S1 |
| Arbiter, nguyên tử, cardinality, `RETURNING`, `DO SELECT`, exclusion constraint | S2 |
| Speculative insertion, quy tắc XID | S3 |
| Ngữ nghĩa `MERGE`, `merge_action()`, `NOT MATCHED BY SOURCE` | S4 |
| `DO SELECT` mới ở 19 | S5 |
| Hành vi `MERGE`/`ON CONFLICT` theo mức isolation | S6 |
| `MERGE` từ PostgreSQL 15, khác biệt giữa engine | S7 |
| `merge_action()`, `NOT MATCHED BY SOURCE` từ bản 17 | S8 |
| Chiến lược thực thi grouping sets | S9 |
| Đốt sequence, ghi phiên bản, khoá row, race, deadlock | Lab PostgreSQL 16.16 |

- **S1** — https://www.postgresql.org/docs/current/queries-table-expressions.html
- **S2** — https://www.postgresql.org/docs/current/sql-insert.html
- **S3** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/execIndexing.c
- **S4** — https://www.postgresql.org/docs/current/sql-merge.html
- **S5** — https://www.postgresql.org/docs/release/19.0/
- **S6** — https://www.postgresql.org/docs/current/transaction-iso.html
- **S7** — https://modern-sql.com/caniuse/merge
- **S8** — https://www.postgresql.org/docs/release/17.0/
- **S9** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/executor/nodeAgg.c

> Lưu ý trung thực: khuyên không dựa vào `xmax` là đánh giá của tác giả. Tính năng 17, 18 và 19 chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
