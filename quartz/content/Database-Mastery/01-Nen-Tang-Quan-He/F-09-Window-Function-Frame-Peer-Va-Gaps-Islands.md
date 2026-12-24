---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, sql, window-function, frame, gaps-and-islands, performance, postgresql, learning]
aliases: [Window function, Window frame, Gaps and islands, Sessionization, Top-N per group, WindowAgg]
---

# F-09 — Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands

> **Bài này dành cho ai?** Bạn đã dùng `row_number()` và running total, nhưng chưa chắc frame mặc định tính cái gì, vì sao một `WHERE` bên ngoài không làm truy vấn nhanh hơn, và khi nào window function là cách **tệ** để lấy top-N.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track nền tảng quan hệ.

> [!question] Đọc xong bạn trả lời được
> 1. Peer là gì, và vì sao running total nhảy cóc khi có giá trị trùng?
> 2. `ROWS`, `RANGE`, `GROUPS` đếm theo đơn vị nào?
> 3. Window function chạy ở bước nào so với `WHERE`, `GROUP BY`, `HAVING`, `LIMIT`?
> 4. Plan của một window function tốn ở đâu, index nào loại được sort?
> 5. Vì sao moving sum trên `float8` chậm hơn `numeric` hàng chục lần?
> 6. Giải bài toán "chuỗi liên tiếp" và "phiên làm việc" thế nào?

> [!summary] TL;DR
> 1. Window function tính trên một tập row liên quan mà **không gộp** row. `PARTITION BY` chia tập, `ORDER BY` xếp thứ tự, frame chọn đoạn.
> 2. Có `ORDER BY` mà không ghi frame thì frame là `RANGE UNBOUNDED PRECEDING`: tới **peer cuối cùng** của current row.
> 3. Window chạy **sau** `WHERE`/`GROUP BY`/`HAVING`, trước `DISTINCT`/`ORDER BY`/`LIMIT` ngoài cùng.
> 4. Chi phí chính là **sort** theo (`PARTITION BY`, `ORDER BY`).
> 5. Frame trượt cần hàm nghịch đảo; thiếu nó thì tính lại cả frame: O(n × độ dài frame).
> 6. `row_number() <= N` vẫn đọc cả partition; với ít nhóm lớn, `LATERAL ... LIMIT N` rẻ hơn nhiều.

---

## 0. Ẩn dụ: người đi dọc hàng với một khung ngắm

Xếp hàng theo nhóm (`PARTITION BY`), trong nhóm theo thứ tự (`ORDER BY`). Một người đi từ đầu hàng, tại mỗi vị trí giơ một **khung** nhìn một đoạn hàng và ghi kết quả lên áo người đứng đó. Không ai rời hàng. Khung đo bằng "số người" (`ROWS`), "số nhóm người cao bằng nhau" (`GROUPS`) hay "chênh lệch chiều cao" (`RANGE`).

## 1. Giải phẫu

```sql
func(...) FILTER (WHERE ...) OVER (
  PARTITION BY ...
  ORDER BY ...
  { RANGE | ROWS | GROUPS } BETWEEN start AND end [ EXCLUDE ... ]
)
```

| Nhóm hàm | Ví dụ | Có nhìn frame? |
|---|---|---|
| Xếp hạng | `row_number`, `rank`, `dense_rank`, `ntile` | Không, nhìn cả partition và peer |
| Dịch vị trí | `lag`, `lead` | Không |
| Giá trị trong frame | `first_value`, `last_value`, `nth_value` | **Có** |
| Aggregate làm window | `sum`, `avg`, `count`, `max` | **Có** |

PostgreSQL 19 thêm `IGNORE NULLS`/`RESPECT NULLS` cho `lead`, `lag`, `first_value`, `last_value`, `nth_value` [S4]. Bản cũ hơn phải giả lập (mục 5.3).

## 2. Frame và peer

**Peer** là các row mà `ORDER BY` của window coi là ngang nhau. Mặc định frame là `RANGE UNBOUNDED PRECEDING`, tức từ đầu partition tới peer cuối cùng của current row; không có `ORDER BY` thì mọi row là peer và frame là cả partition [S1].

| Mode | Offset `n PRECEDING` nghĩa là | `CURRENT ROW` là | Yêu cầu |
|---|---|---|---|
| `ROWS` | n row | Đúng một row | — |
| `GROUPS` | n nhóm peer | Cả nhóm peer | Có `ORDER BY` |
| `RANGE` | Chênh lệch **giá trị** tối đa n | Cả nhóm peer | Đúng một cột `ORDER BY` khi dùng offset |

`EXCLUDE CURRENT ROW | GROUP | TIES` cắt bớt khỏi frame [S1].

![[Database-Mastery/assets/dbm-f-09-frame-peer.svg]]

Lab (PostgreSQL 16.16), năm row, id 2 và 3 cùng ngày:

```
 id |     d      | amt | mặc định | ROWS | last_value | RANGE 2 days | rn rk dr
  1 | 2026-01-01 |  10 |       10 |   10 |         10 |           10 |  1  1  1
  2 | 2026-01-02 |  20 |       60 |   30 |         30 |           60 |  2  2  2
  3 | 2026-01-02 |  30 |       60 |   60 |         30 |           60 |  3  2  2
  4 | 2026-01-05 |  40 |      100 |  100 |         40 |           40 |  4  4  3
  5 | 2026-01-06 |  50 |      150 |  150 |         50 |           90 |  5  5  4
```

Ba điều đọc ra được:

- "Số dư luỹ kế" theo mặc định cho id 2 **60**, đã gồm cả giao dịch id 3 "chưa xảy ra".
- `last_value` mặc định trả giá trị của peer cuối, không phải của cuối partition.
- `RANGE ... interval '2 days'` ở id 4 chỉ có chính nó (40): khoảng trống ngày được tính đúng. `ROWS 2 PRECEDING` sẽ lấy 2 row bất kể cách nhau bao xa.

**Quy tắc:** luỹ kế theo dòng phải viết `ROWS` **và** `ORDER BY` có khoá phá hoà (`ORDER BY d, id`). Thiếu tie-breaker, `ROWS` cho kết quả phụ thuộc thứ tự vật lý, đổi theo plan.

## 3. Thứ tự đánh giá

```
FROM/JOIN -> WHERE -> GROUP BY -> aggregate -> HAVING
          -> WINDOW -> SELECT -> DISTINCT -> ORDER BY -> LIMIT
```

Window chạy sau grouping và `HAVING`; nếu truy vấn có aggregate, window thấy các **row nhóm** [S2]. Hệ quả:

- `sum(sum(amt)) OVER (ORDER BY day)` hợp lệ: `sum` trong là aggregate, `sum` ngoài là window.
- Không dùng được window trong `WHERE`/`HAVING`; phải bọc subquery.
- `LIMIT 20` kèm `count(*) OVER ()` vẫn phải sinh **toàn bộ** row để đếm.
- `DISTINCT` chạy sau, nên `row_number()` làm mọi row khác nhau và `DISTINCT` vô tác dụng.

## 4. Thực thi và chi phí

Plan điển hình là `Sort -> WindowAgg`. `WindowAgg` đọc row đã xếp, giữ partition hiện tại trong một tuplestore (tràn đĩa khi vượt `work_mem`; lab 16.16: `work_mem = 64kB` thì node `WindowAgg` có `temp read`/`written`) và cập nhật trạng thái aggregate.

Nhiều window có cùng `PARTITION BY`/`ORDER BY` thấy cùng thứ tự; khác đặc tả thường cần thêm bước sort, và không có bảo đảm thứ tự giữa chúng [S2]. Gộp các định nghĩa bằng `WINDOW w AS (...)`.

Lab, 1.000.000 row, `sum(amt) OVER (PARTITION BY cust ORDER BY at)`, tắt parallel và JIT:

| `work_mem` | Sort | Thời gian |
|---|---|---|
| 4 MB (mặc định) | external merge, 93 MB trên đĩa | 1.194 ms |
| 256 MB | quicksort, 134 MB RAM | 1.389 ms |

Trên máy này, sort trong RAM **không** nhanh hơn: file tạm nằm gọn trong page cache. Bài học là đo, đừng tăng `work_mem` theo phản xạ; trên đĩa chậm hoặc nhiều phiên đồng thời kết quả có thể khác hẳn.

**Index loại được sort** khi khớp (`cột PARTITION BY`, `cột ORDER BY`). **Lọc ngoài** chỉ đẩy được xuống dưới `WindowAgg` khi điều kiện nằm trên cột partition:

```
WHERE cust = 5        ->  WindowAgg -> Index Only Scan (Index Cond: cust = 5)
WHERE at > '2026-03-01' ->  Subquery Scan (Filter: at > ...) -> WindowAgg -> toàn bảng
```

Cả hai plan đã quan sát trên lab. Điều kiện thứ hai không đẩy xuống được vì làm thế sẽ **đổi kết quả** luỹ kế.

---

## 5. Các mẫu quan trọng

### 5.1 Gaps-and-islands

Tìm các chuỗi ngày liên tiếp. Trong một đảo, ngày tăng 1 đồng thời số thứ tự tăng 1, nên **hiệu** không đổi.

![[Database-Mastery/assets/dbm-f-09-gaps-islands.svg]]

```sql
SELECT u, min(d), max(d), count(*)
FROM (SELECT u, d,
             d - (dense_rank() OVER (PARTITION BY u ORDER BY d))::int AS g
      FROM login) x
GROUP BY u, g;
```

Lab với một ngày bị ghi hai lần: `row_number()` trả **ba** đảo chồng nhau (01–02, 02–03, 06–07); `dense_rank()` trả đúng **hai** đảo (01–03 với 4 row, 06–07).

### 5.2 Sessionization

Phiên mới bắt đầu khi khoảng cách tới sự kiện trước vượt ngưỡng: đánh dấu bằng `lag`, rồi cộng dồn cờ.

```sql
SELECT u, s, min(ts), max(ts), count(*) FROM (
  SELECT u, ts,
         count(*) FILTER (WHERE is_new) OVER (PARTITION BY u ORDER BY ts) AS s
  FROM (SELECT u, ts,
               lag(ts) OVER w IS NULL OR ts - lag(ts) OVER w > interval '30 min' AS is_new
        FROM ev WINDOW w AS (PARTITION BY u ORDER BY ts)) a
) b GROUP BY u, s;
```

Lab: 10:00, 10:20, 10:45, 12:00 cho phiên 1 (3 sự kiện) và phiên 2 (1 sự kiện). Chú ý phiên 1 dài 45 phút: ngưỡng là khoảng **giữa hai sự kiện**, không phải độ dài phiên. Muốn "phiên tối đa 30 phút kể từ lúc bắt đầu" thì không diễn đạt được bằng một lượt window, vì điểm bắt đầu phụ thuộc kết quả trước đó; cần recursive CTE hoặc hàm.

### 5.3 Forward-fill (trước PostgreSQL 19)

```sql
SELECT ts, max(v) OVER (PARTITION BY grp) AS filled
FROM (SELECT ts, v, count(v) OVER (ORDER BY ts) AS grp FROM sensor) t;
```

`count(v)` chỉ tăng ở giá trị khác NULL nên mỗi nhóm gồm một giá trị thật và các NULL theo sau.

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — Luỹ kế sai khi trùng khoá sắp xếp

**Hiện tượng.** Sao kê có hai dòng cùng thời điểm hiện cùng một số dư; hoặc số dư từng dòng đổi giữa hai lần chạy.

**Nguyên nhân.** Cái đầu là frame `RANGE` mặc định gộp peer [S1]. Cái sau là `ROWS` với `ORDER BY` không duy nhất: thứ tự trong nhóm trùng không xác định.

**Phát hiện.** `GROUP BY partition, order_key HAVING count(*) > 1`.

**Xử lý.** `ORDER BY at, id ROWS UNBOUNDED PRECEDING`. Lưu ý `id` chỉ là thứ tự **quy ước**, không chắc là thứ tự nghiệp vụ; sổ cái cần số thứ tự cấp dưới khoá theo tài khoản.

### Vấn đề 2 — Top-N mỗi nhóm đọc cả bảng

**Hiện tượng.** "3 đơn mới nhất của mỗi khách" mất gần một giây dù có index hoàn hảo và chỉ trả 3.000 row.

**Nguyên nhân.** `WindowAgg` vẫn phải đi qua mọi row của mọi partition. PostgreSQL có **Run Condition** (từ bản 15 [S8][S5]) giúp ngừng tính `row_number` khi đã vượt ngưỡng, nhưng index scan bên dưới vẫn đọc tiếp để tìm partition kế.

**Lab (đã chạy), 1.000.000 row, 1.000 khách, index `(cust, at DESC)`:**

| Cách | Plan | Buffer | Thời gian |
|---|---|---|---|
| `row_number() <= 3` | WindowAgg (Run Condition) + Index Scan 1.000.000 row | ~971.000 | 755 ms |
| `LATERAL (... ORDER BY at DESC LIMIT 3)` | 1.000 lần descent, mỗi lần 3 row | ~5.950 | 7 ms |

**Xử lý.** Ít nhóm, mỗi nhóm lớn, và có bảng liệt kê nhóm: `LATERAL`. Rất nhiều nhóm nhỏ: window (hoặc `DISTINCT ON` khi N = 1) tốt hơn vì quét tuần tự rẻ hơn hàng triệu descent. Không có bảng nhóm thì sinh danh sách bằng recursive CTE kiểu "loose index scan".

### Vấn đề 3 — Moving frame và hàm nghịch đảo

**Hiện tượng.** Moving sum 1.000 dòng trên cột đo cảm biến chậm bất thường.

**Nguyên nhân.** Khi đầu frame dịch, aggregate cần "trừ" row ra. Không có inverse transition function, PostgreSQL tính lại cả frame: thời gian tỷ lệ với số row × độ dài frame [S3]. `sum(float8)` cố ý không có nghịch đảo vì sai số: `(1e20 + 1) - 1e20` ra 0 thay vì 1 [S3].

**Lab (đã chạy), 50.000 row, `ROWS BETWEEN 1000 PRECEDING AND CURRENT ROW`:** `numeric` 78 ms; `float8` **2.988 ms**, chậm khoảng 38 lần.

**Xử lý.** Ép sang `numeric` hoặc số nguyên đơn vị nhỏ nếu chấp nhận được; rút ngắn frame; hoặc tính hiệu hai tổng luỹ kế (chấp nhận sai số dấu phẩy động một cách có ý thức). `max`/`min` trên frame trượt cũng thuộc nhóm phải tính lại, vì không có hàm nghịch đảo (`pg_aggregate.aggminvtransfn` trống trên 16.16).

**Phát hiện.** `EXPLAIN ANALYZE`: toàn bộ thời gian nằm ở `WindowAgg`, không phải `Sort`.

### Vấn đề 4 — Phân trang và đếm tổng bằng window

**Hiện tượng.** `SELECT *, count(*) OVER () ... ORDER BY at DESC LIMIT 20` chậm tuyến tính theo số row khớp.

**Nguyên nhân.** Window chạy trước `LIMIT` [S2], nên toàn bộ tập khớp phải được sinh và giữ lại.

**Xử lý.** Tách câu đếm (cache hoặc xấp xỉ), dùng keyset pagination, hoặc chỉ cần "còn trang sau không" thì lấy 21 row.

### Vấn đề 5 — Kết quả window trên dữ liệu bị lọc nhầm chỗ

**Hiện tượng.** Báo cáo "tăng trưởng so với tháng trước" của quý 2 hiện NULL ở tháng 4; hoặc `lag` so với một tháng cách đó nửa năm.

**Nguyên nhân.** `WHERE` cắt dữ liệu trước window nên tháng 3 không còn. `lag` là "row trước", không phải "tháng trước": tháng không phát sinh thì nhảy cóc.

**Xử lý.** Lọc **sau** window (subquery, chấp nhận đọc rộng hơn một kỳ), và làm dày chuỗi thời gian bằng `generate_series` + `LEFT JOIN`, hoặc dùng `RANGE BETWEEN interval '1 month' PRECEDING AND interval '1 month' PRECEDING`.

---

## 7. Hiểu lầm thường gặp

> [!question]- "`OVER (ORDER BY x)` và `OVER ()` chỉ khác thứ tự"
> Khác kết quả: cái đầu là luỹ kế, cái sau là tổng toàn partition.

> [!question]- "`rank() <= 3` trả đúng 3 row"
> Không; row đồng hạng đều được giữ. Cần đúng 3 thì dùng `row_number()` kèm tie-breaker.

> [!question]- "`PARTITION BY` của window giống table partition"
> Không liên quan; chỉ là cách nhóm row khi tính.

> [!question]- "Window luôn nhanh hơn self-join"
> Thường đúng cho luỹ kế (self-join là O(n²)), nhưng sai cho top-N trên nhóm lớn.

## 8. Tự kiểm tra

> [!question]- Câu 1. Giá trị sắp xếp 1, 2, 2, 3. `count(*) OVER (ORDER BY v)` trả gì?
> 1, 3, 3, 4.

> [!question]- Câu 2. Muốn trung bình của 3 row trước, không tính row hiện tại?
> `avg(x) OVER (ORDER BY t, id ROWS BETWEEN 3 PRECEDING AND 1 PRECEDING)`.

> [!question]- Câu 3. Vì sao `WHERE rn = 1` không đặt được cùng cấp với `row_number()`?
> `WHERE` chạy trước window.

> [!question]- Câu 4. Đảo theo số nguyên liên tiếp có trùng lặp, dùng hàm gì?
> `v - dense_rank() OVER (ORDER BY v)`.

## 9. Checklist

- [ ] Mọi luỹ kế ghi frame tường minh và có tie-breaker.
- [ ] `last_value`/`nth_value` có frame đúng ý.
- [ ] Index khớp (`PARTITION BY`, `ORDER BY`); đã xem `Sort Method` trong `EXPLAIN ANALYZE`.
- [ ] Điều kiện lọc đặt đúng phía của window.
- [ ] Top-N đã so với `LATERAL`.
- [ ] Frame trượt dài không chạy trên `float8`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Cú pháp frame, mặc định, peer, ba mode, `EXCLUDE` | S1 |
| Thứ tự sau grouping/`HAVING`, chia sẻ thứ tự giữa window | S2 |
| Inverse transition, `float8`, độ phức tạp | S3 |
| `IGNORE NULLS` ở PostgreSQL 19 | S4 |
| Tối ưu window function từ PostgreSQL 15 | S8 |
| Bảng frame, plan, thời gian, buffer | Lab PostgreSQL 16.16 |

- **S1** — https://www.postgresql.org/docs/current/sql-expressions.html
- **S2** — https://www.postgresql.org/docs/current/queries-table-expressions.html
- **S3** — https://www.postgresql.org/docs/current/xaggr.html
- **S4** — https://www.postgresql.org/docs/release/19.0/
- **S8** — https://www.postgresql.org/docs/release/15.0/

> Lưu ý trung thực: mẫu forward-fill đã chạy trên 16.16; `IGNORE NULLS` chưa chạy (cần bản 19). Số đo là một lần chạy trên một máy, cache nóng phần lớn.

---

## Đọc thêm: hai điểm đối chiếu từ nguồn chuyên về hiệu năng

**Pipelined top-N.** Use The Index, Luke ghi nhận PostgreSQL từ bản 15 biết dừng index scan sớm cho top-N viết bằng window function, nhưng tối ưu này **không** áp dụng khi truy vấn có `PARTITION BY` [S5]. Điều đó khớp với lab ở vấn đề 2: plan có `Run Condition` mà index scan vẫn đọc đủ 1.000.000 row. Top-N toàn cục (không partition) là trường hợp khác.

**`OVER` tương đương về thứ tự.** Modern SQL nêu rằng chuẩn SQL yêu cầu các mệnh đề `OVER` có cùng `PARTITION BY`, `ORDER BY` và modifier (frame không tính) phải cho cùng một thứ tự, kể cả giữa các peer [S6]. Đây là cơ sở để một lần sort phục vụ nhiều window. Đừng suy ra điều tương tự cho hai **câu lệnh** khác nhau: phân trang vẫn cần khoá sắp xếp duy nhất [S7].

- **S5** — https://use-the-index-luke.com/sql/partial-results/window-functions
- **S6** — https://modern-sql.com/blog/2026-03/order-equivalence-over-clause
- **S7** — https://use-the-index-luke.com/sql/partial-results/fetch-next-page

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert|F-10 SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#SQL, kiểu dữ liệu và ngữ nghĩa|SQL, kiểu dữ liệu và ngữ nghĩa]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia|F-02 Thứ tự xử lý logic của SQL, NULL và các bẫy ngữ nghĩa]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert|F-10 SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
