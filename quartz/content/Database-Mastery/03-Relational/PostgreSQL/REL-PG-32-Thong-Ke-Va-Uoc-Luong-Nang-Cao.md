---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, statistics, analyze, extended-statistics, data-skew, plan-cache, pg-plan-advice, learning]
aliases: [Extended statistics, CREATE STATISTICS, Generic plan custom plan, n_distinct Duj1, Data skew PostgreSQL, pg_plan_advice]
---

# REL-PG-32 — Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan

> **Bài này dành cho ai?** Bạn đã đọc [[Database-Mastery/00-Hub-Database-Mastery]] và nắm công thức selectivity cơ bản. Bài này đi xuống một tầng: `ANALYZE` suy ra các con số ấy **như thế nào** (theo mã nguồn), thống kê mở rộng áp công thức gì, chỗ nào không thống kê nào cứu được, và plan cache quyết định bằng phép so sánh chính xác nào.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `ANALYZE` đọc bao nhiêu hàng, và `n_distinct` được tính bằng công thức gì?
> 2. Vì sao một giá trị xuất hiện nhiều trong mẫu vẫn có thể không vào MCV?
> 3. Thống kê `dependencies` và `mcv` khác nhau thế nào khi hai điều kiện mâu thuẫn?
> 4. Vì sao lệch dữ liệu giữa **hai bảng** nằm ngoài tầm của mọi thống kê?
> 5. Vì sao một câu trên bảng partition có thể không bao giờ chuyển sang generic plan?
> 6. Bảng cha của partition được `ANALYZE` khi nào?

> [!summary] TL;DR
> 1. Mẫu là `300 × statistics_target` hàng (mặc định 30.000), lấy theo hai tầng. Mọi con số là suy diễn từ mẫu.
> 2. `n_distinct` dùng ước lượng Duj1 và thường thấp khi có nhiều giá trị hiếm.
> 3. `dependencies` giả định các điều kiện **tương thích**; `mcv` nhìn đúng tổ hợp giá trị.
> 4. Thống kê trên biểu thức cứu được điều kiện mà planner vốn chỉ đoán.
> 5. Tương quan xuyên bảng không có thống kê nào mô tả.
> 6. Generic plan thắng khi cost của nó **nhỏ hơn** trung bình custom cộng một phụ phí lập plan.
> 7. Autovacuum **không** `ANALYZE` bảng cha partition.

---

## 0. Ẩn dụ: thăm dò dư luận

`ANALYZE` là một cuộc thăm dò: hỏi 30.000 người rồi nói về cả nước. Tỉ lệ của nhóm đông được đoán khá tốt. Câu "có bao nhiêu họ khác nhau trong cả nước" thì khó, vì phần lớn họ hiếm chỉ gặp đúng một lần hoặc không gặp. Còn câu "người ở quận A có hay đi xe máy không" chỉ trả lời được nếu phiếu hỏi **ghi hai thông tin cùng nhau**.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên PostgreSQL **19.0** (phát hành 2026-11-19 [REL19]). Trích mã nguồn từ nhánh `REL_19_STABLE`. Phần cơ bản (MCV, histogram, `correlation`, công thức equi-join) đã trình bày ở bài L1-07 của series và không lặp lại.

---

## 1. Cơ chế: ANALYZE suy diễn thống kê

![[Database-Mastery/assets/dbm-rel-pg-32-analyze-lay-mau.svg]]

### 1.1 Cỡ mẫu

Mỗi cột yêu cầu tối thiểu `300 × attstattarget` hàng; bảng dùng giá trị lớn nhất trong các cột và thống kê mở rộng [ANZ]. Lấy mẫu hai tầng: chọn ngẫu nhiên tối đa chừng ấy block, rồi dùng reservoir sampling giữ lại chừng ấy hàng [ANZ]. Chú thích trong mã nguồn lập luận rằng con số `300 × k` đủ cho histogram k bucket gần như không phụ thuộc kích thước bảng [ANZ].

Hệ quả: tăng target cho **một** cột làm `ANALYZE` đọc nhiều hơn cho cả bảng, nên mọi cột khác cũng được lợi về độ chính xác.

### 1.2 `n_distinct`: ước lượng Duj1

```text
n_distinct = n·d / (n − f1 + f1·n/N)
   n = số hàng mẫu khác NULL      N = số hàng khác NULL ước lượng của bảng
   d = số giá trị khác nhau trong mẫu
   f1 = số giá trị xuất hiện đúng một lần trong mẫu
```

Ba trường hợp đặc biệt trong mã [ANZ]:
- Không giá trị nào lặp: coi là cột duy nhất (`-1`).
- Mọi giá trị trong mẫu đều lặp: coi như đó là toàn bộ tập giá trị (hợp với boolean, enum).
- Kết quả lớn hơn **10%** số hàng: lưu dạng số âm (tỉ lệ), để nó co giãn khi bảng lớn lên.

Chính chú thích mã nguồn thừa nhận giả định đằng sau không đáng tin lắm khi mẫu nhỏ so với bảng [ANZ].

### 1.3 Ai được vào MCV

Không phải cứ "nhiều nhất trong mẫu" là vào. Khi không thể liệt kê trọn tập giá trị, `analyze_mcv_list` bỏ dần giá trị ít phổ biến nhất cho tới khi giá trị đứng cuối **phổ biến hơn đáng kể** so với mức mà nó sẽ được gán nếu nằm ngoài danh sách: số đếm trong mẫu phải vượt kỳ vọng cộng khoảng 2 độ lệch chuẩn (phân bố siêu bội) cộng 0,5 [ANZ].

Vì vậy với dữ liệu gần đều, MCV có thể rỗng và đó là đúng. Với dữ liệu lệch vừa phải, một giá trị "hơi nóng" có thể rơi ra ngoài rồi được ước lượng như trung bình.

### 1.4 Khi giá trị nằm ngoài histogram

Với điều kiện ở mép histogram (thường là cột thời gian), planner dò index để lấy giá trị min/max **thực tế** (`get_actual_variable_range`), và bỏ cuộc sau khi đã thăm 100 heap page không cho hàng dùng được [SEL]. Hàng đã xoá nhưng còn có snapshot cũ nhìn thấy vẫn được tính là tồn tại, nên sau một đợt xoá lớn kèm transaction dài, planner có thể vẫn tin vùng đó có dữ liệu: trong lab của tôi, sau khi xoá 1 triệu id cuối, `id > 2999000` vẫn ước lượng 959 hàng, thực tế 0.

---

## 2. Extended statistics

`CREATE STATISTICS` khai báo; `ANALYZE` mới thu thập.

### 2.1 `dependencies`: một hệ số và một công thức

Mỗi phụ thuộc `a ⇒ b` có **degree** f là tỉ lệ hàng mẫu nhất quán với phụ thuộc đó. Khi có điều kiện trên cả hai cột, planner tính [DEP]:

```text
P(a,b) = f · min(P(a), P(b)) + (1 − f) · P(a) · P(b)
```

f = 1 thì điều kiện thứ hai coi như thừa. Điều này đúng khi giá trị truy vấn **khớp nhau**, và sai hoàn toàn khi chúng mâu thuẫn. Docs ghi rõ giới hạn: chỉ áp cho `=` với hằng số và `IN`, không áp cho range, `LIKE`, so sánh cột với cột [STAT].

### 2.2 `mcv`: nhớ đúng tổ hợp

`mcv` lưu các tổ hợp giá trị phổ biến cùng tần suất, xem bằng `pg_mcv_list_items()` [STAT]. Số mục bị giới hạn bởi statistics target.

**Lab (19.0)**: 100.000 khách, mỗi `zip` thuộc đúng một `city`.

| Thống kê | `city='c7' AND zip='z7_7'` (thật 1000) | `city='c8' AND zip='z7_7'` (thật 0) |
|---|---|---|
| `dependencies` (degree 1.0) | 1070 | **1027** |
| `mcv` (100 tổ hợp) | 1003 | **1** |

Cả hai giải tốt trường hợp hợp lệ. Chỉ `mcv` biết tổ hợp mâu thuẫn không tồn tại. Ở lab này cả 100 tổ hợp đều nằm gọn trong danh sách; khi số tổ hợp lớn hơn nhiều so với target, phần ngoài danh sách lại phải ước lượng gián tiếp. ◇

### 2.3 `ndistinct` và thống kê trên biểu thức

- `ndistinct` sửa số nhóm cho `GROUP BY a, b` [STAT].
- Thống kê trên **biểu thức** (`CREATE STATISTICS s ON (amt % 10) FROM t`) cho planner một phân bố thật thay vì hằng số đoán. Hằng số đoán cho phép bằng là `DEFAULT_EQ_SEL = 0.005` [SELH].

Lab: `WHERE amt % 10 = 3` trên 2 triệu hàng ước lượng **10.000** (đúng bằng 0,5%), thực tế 200.000. Sau thống kê biểu thức: **199.400**.

Các hằng số đoán khác nên nhớ [SELH]: `DEFAULT_INEQ_SEL = 1/3`, `DEFAULT_RANGE_INEQ_SEL = 0.005`, `DEFAULT_NUM_DISTINCT = 200`. Thấy `rows=200` hoặc đúng 0,5% / 33% bảng trong `EXPLAIN` là dấu hiệu planner **không có dữ liệu**.

---

## 3. Generic và custom plan: phép so sánh thật

![[Database-Mastery/assets/dbm-rel-pg-32-custom-hay-generic.svg]]

`choose_custom_plan()` [PC]:

1. Không tham số: generic.
2. `plan_cache_mode` ép thì theo ép.
3. Dưới 5 custom plan: custom.
4. Sau đó: `generic_cost < avg_custom_cost` thì generic, ngược lại custom.

Điểm ít người biết là **phụ phí lập plan** chỉ cộng cho custom [PC]:

```text
custom_cost = total_cost của plan + 1000 × cpu_operator_cost × (số mục range table + 1)
```

Với mặc định `cpu_operator_cost = 0.0025`, mỗi bảng trong câu thêm 2,5 đơn vị. Đây là ước lượng "rất thô" theo chính chú thích mã nguồn.

Khi tham số chưa biết:
- Điều kiện `=`: `(1 − null_frac) / n_distinct`, chặn trên bởi tần suất của giá trị phổ biến nhất [SEL].
- Điều kiện `>` / `<`: 1/3 [SELH].

Lab range: `created > $1` trên 2 triệu hàng cho custom `rows=88.727` (thật 88.400), generic `rows=666.667` (đúng 1/3).

---

## 4. Những vấn đề hóc búa

### 4.1 `n_distinct` thấp và chọn giữa hai cách sửa

**Hiện tượng.** Cột `cust_id` có 50.050 giá trị thật; `ANALYZE` mặc định báo **20.617**.

**Nguyên nhân.** Phân bố hai đỉnh: 100 khách rất nặng chiếm nửa bảng, phần còn lại mỗi khách khoảng 20 đơn trên 2 triệu hàng. Trong mẫu 30.000 hàng, phần đuôi hiếm gặp nên `f1` và `d` không đủ để Duj1 đoán ra độ dài đuôi.

**Cách hệ thống xử lý, và giới hạn.** `SET STATISTICS 1000` (mẫu 300.000) đưa về **49.059**. Trả giá: `ANALYZE` lâu hơn, `pg_statistic` lớn hơn, lập plan tốn hơn một chút.

**Phát hiện.**

```sql
SELECT n_distinct, (SELECT count(DISTINCT cust_id) FROM ord)
FROM pg_stats WHERE tablename='ord' AND attname='cust_id';
```

**Thực tế.** Tăng target theo cột; hoặc ghi đè `ALTER TABLE … ALTER COLUMN … SET (n_distinct = -0.025)` khi bạn biết tỉ lệ ổn định (rồi `ANALYZE`).

### 4.2 Điều kiện mâu thuẫn dưới `dependencies`

**Hiện tượng.** Bộ lọc người dùng tự ghép (tỉnh A, mã bưu chính của tỉnh B) được ước lượng như có nhiều kết quả.

**Nguyên nhân.** Công thức ở 2.1 không nhìn **giá trị**, chỉ nhìn hệ số phụ thuộc giữa hai cột.

**Giới hạn.** Đây là thiết kế, docs nêu thẳng [STAT]. Ước lượng cao thì hại ít hơn ước lượng thấp (planner tránh nested loop), nhưng có thể kéo theo seq scan và hash lớn không cần thiết.

**Thực tế.** Dùng `mcv` khi số tổ hợp vừa phải; giữ `dependencies` cho cặp cột lực lượng rất lớn mà ứng dụng luôn truy vấn khớp nhau. Có thể khai báo cả hai.

### 4.3 Lệch xuyên bảng

**Hiện tượng.** Truy vấn "đơn của khách VIP" ước lượng 2.200 hàng, thực tế 1.000.000.

![[Database-Mastery/assets/dbm-rel-pg-32-lech-xuyen-bang.svg]]

**Nguyên nhân.** `tier` nằm ở `cust`, còn độ lệch nằm ở phân bố `cust_id` trong `ord`. MCV hai phía giúp khi điều kiện nằm **trên chính khoá join**; ở đây điều kiện nằm trên cột khác, planner không biết *khách nào* sẽ lọt qua bộ lọc nên gán cho họ số đơn trung bình.

**Cách hệ thống xử lý.** Không có. Thống kê mở rộng chỉ trong một bảng ([STAT] không đề cập join).

**Lab** (19.0, `ord` 2 triệu hàng, 100 VIP giữ một nửa):

| Plan | Ước lượng join | Thời gian (cache nóng, 2 lần) |
|---|---|---|
| Mặc định: Nested Loop + Index Only Scan | 2.200 | 102 ms; 81 ms |
| Ép Hash Join bằng `pg_plan_advice` | 2.200 | 236 ms; 184 ms |

Đáng chú ý: ở đây plan do ước lượng sai **không** phải plan tệ, vì dữ liệu nằm trong RAM và chỉ có 100 lần dò. Sai số ước lượng là rủi ro, không tự động là sự cố. Rủi ro hiện ra khi node này là đầu vào của các join tiếp theo.

**Thực tế.** Đo trước khi ép. Nếu thật sự cần: (a) vật chất hoá tập id vào bảng tạm rồi `ANALYZE` (planner vẫn không biết tương quan nhưng tầng trên nhận số hàng thật nếu bạn vật chất hoá cả kết quả join); (b) phi chuẩn hoá `tier` sang `ord` để điều kiện và phân bố nằm cùng bảng, khi đó `dependencies`/`mcv` giữa `tier` và `cust_id` có tác dụng; (c) ép hình dạng plan.

### 4.4 Ép plan trên 19: pg_plan_advice

**Hiện tượng.** Cần giữ ổn định một plan mà trước đây phải dùng `enable_*` cho cả phiên hoặc extension ngoài.

**Cơ chế.** Nạp module (`LOAD 'pg_plan_advice'` hoặc preload), sinh advice bằng `EXPLAIN (PLAN_ADVICE)`, áp qua GUC `pg_plan_advice.advice` [ADV]:

```sql
LOAD 'pg_plan_advice';
EXPLAIN (COSTS OFF, PLAN_ADVICE) SELECT count(*) FROM ord o JOIN cust c ON c.id=o.cust_id WHERE c.tier='vip';
--  JOIN_ORDER(c o)  NESTED_LOOP_PLAIN(o)  SEQ_SCAN(c)  INDEX_ONLY_SCAN(o public.ord_cust_id_idx)
SET pg_plan_advice.advice = 'HASH_JOIN(c) JOIN_ORDER(o c)';   -- EXPLAIN báo /* matched */
```

**Giới hạn** [ADV]: chỉ **thu hẹp** lựa chọn của planner, không tạo được plan nó không cân nhắc; không điều khiển chiến lược aggregation hay set operation; với GEQO chỉ có tác dụng theo xác suất; prepared statement có thể dùng lại plan cũ (cần `DISCARD PLANS`). Dữ liệu đổi phân bố thì plan bị ghim có thể thành tệ hơn nhiều. Contrib `pg_stash_advice` áp advice theo query id [REL19]; tôi chưa thử.

**Phát hiện.** Đọc dòng phản hồi (`matched`, `not matched`, `failed`…) và để ý `Disabled: true` trong plan [ADV].

### 4.5 Partition làm generic plan "đắt giả"

**Hiện tượng.** Bảng 300 partition, `WHERE k = $1`. Sau 8 lần `EXECUTE`: `generic_plans = 0, custom_plans = 8`.

**Nguyên nhân.** Custom plan biết `$1` nên prune lúc lập plan: cost 9,5 (cộng phụ phí 7,5). Generic plan phải giữ cả 300 partition và prune lúc chạy (`Subplans Removed: 299`), còn cost của nó là **2.851** vì tính trên toàn bộ các nhánh. `2.851 < 17` sai, nên custom mãi mãi.

**Đánh đổi.** Trong lab, ép generic cho execution 0,027–0,038 ms và planning lần sau 0,039 ms; custom planning 0,056 ms. Chênh lệch ở mức microsecond: chỉ đáng quan tâm khi QPS rất cao hoặc câu join nhiều bảng partition, lúc đó chi phí lập plan lặp lại mới đáng kể. Docs/mã không tính đúng lợi ích của runtime pruning trong phép so sánh này.

**Phát hiện.** `pg_prepared_statements`; `pg_stat_statements` trên 19 có đếm generic/custom plan [REL19].

**Thực tế.** Đo cả hai rồi mới đặt `plan_cache_mode = force_generic_plan` cho riêng role/transaction; đừng đặt toàn cục vì cột lệch sẽ bị hại.

### 4.6 Bảng cha partition không tự được ANALYZE

**Hiện tượng.** `GROUP BY` trên bảng partition ước lượng số nhóm sai.

**Nguyên nhân.** Autovacuum chỉ xử lý các partition; bảng cha không được xử lý và không được `ANALYZE` tự động. Docs yêu cầu chạy tay khi nạp lần đầu và khi phân bố đổi đáng kể [VAC].

**Lab** (19.0): hai partition, 1 triệu hàng, 50 giá trị `user_id`. Chờ 75 giây: `ev1`, `ev2` có autoanalyze, `ev` không. `GROUP BY user_id` ước lượng **200** nhóm (đúng bằng `DEFAULT_NUM_DISTINCT`); sau `ANALYZE ev` thành **50**.

**Thực tế.** Đặt job `ANALYZE` bảng cha (pg_cron: xem bài REL-PG-31). Cùng quy tắc cho foreign table và cha kế thừa [VAC].

### 4.7 Sau nâng cấp major

`pg_upgrade` (bản 19) chuyển "hầu hết" thống kê optimizer sang cluster mới trừ khi dùng `--no-statistics`; thống kê do extension thêm vào và thống kê tích luỹ thì không [UPG]. Sau đó chạy `vacuumdb --all --analyze-in-stages --missing-stats-only` rồi `--analyze-only` [UPG]. 19 còn thêm `pg_restore_extended_stats()` và cho `pg_dump` mang extended statistics [REL19]. Đừng giả định phiên bản nguồn cũ nào cũng mang đủ: kiểm `pg_stats` và `pg_stats_ext` sau nâng cấp.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Tăng `default_statistics_target` toàn cục là an toàn"
> Nó nhân cỡ mẫu và độ dài danh sách cho mọi cột, làm `ANALYZE` và lập plan đắt hơn. Tăng theo cột đúng chỗ.

> [!question]- "`CREATE STATISTICS` xong là có tác dụng"
> Chưa, tới khi `ANALYZE` chạy.

> [!question]- "Extended statistics sửa được join"
> Không: chỉ các cột hoặc biểu thức của **một** bảng.

> [!question]- "Sau lần thứ 5 nhất định là generic"
> Không. Nó chỉ được so sánh từ đó; lab 4.5 không bao giờ chuyển.

> [!question]- "Ước lượng đúng thì plan tốt, sai thì plan tệ"
> Lab 4.3 cho thấy plan từ ước lượng sai 455 lần vẫn nhanh hơn plan bị ép.

---

## 6. Phòng thí nghiệm (đã chạy trên 19.0, 2 vCPU)

```sql
CREATE TABLE cust(id int PRIMARY KEY, tier text, city text, zip text);
INSERT INTO cust SELECT g, CASE WHEN g<=100 THEN 'vip' ELSE 'std' END,
  'c'||(g%100), 'z'||(g%100)||'_'||(g%10) FROM generate_series(1,100000) g;
CREATE TABLE ord(id int PRIMARY KEY, cust_id int, amt int, created timestamptz, email text);
INSERT INTO ord SELECT g, CASE WHEN g%2=0 THEN 1+(g/2)%100 ELSE 101+g%99900 END, g%1000,
  timestamptz '2026-01-01'+(g||' s')::interval, 'U'||g||'@x.io' FROM generate_series(1,2000000) g;
CREATE INDEX ON ord(cust_id); CREATE INDEX ON ord(created); ANALYZE cust, ord;

CREATE STATISTICS s1 (dependencies) ON city, zip FROM cust; ANALYZE cust;
EXPLAIN ANALYZE SELECT * FROM cust WHERE city='c8' AND zip='z7_7';
DROP STATISTICS s1; CREATE STATISTICS s2 (mcv) ON city, zip FROM cust; ANALYZE cust;
EXPLAIN ANALYZE SELECT * FROM cust WHERE city='c8' AND zip='z7_7';

SET max_parallel_workers_per_gather = 0;
EXPLAIN ANALYZE SELECT * FROM ord WHERE amt % 10 = 3;
CREATE STATISTICS s3 ON (amt % 10) FROM ord; ANALYZE ord;
EXPLAIN ANALYZE SELECT * FROM ord WHERE amt % 10 = 3;
```

Tự làm thêm: xem `pg_statistic_ext_data.stxddependencies` để đọc degree; đổi target cột `cust_id` rồi đo lại `n_distinct`.

---

## 7. Tự kiểm tra

> [!question]- Câu 1. `default_statistics_target = 100`, một cột đặt 1000. `ANALYZE` lấy bao nhiêu hàng?
> Tối thiểu 300.000, áp cho cả bảng.

> [!question]- Câu 2. `dependencies` degree 1.0, `P(city)=0.01`, `P(zip)=0.01`. Selectivity của AND?
> `1·min(0.01,0.01) + 0 = 0.01`, kể cả khi hai giá trị mâu thuẫn.

> [!question]- Câu 3. `EXPLAIN` luôn cho `rows` đúng 0,5% bảng trên `WHERE f(x) = 1`. Vì sao?
> Không có thống kê cho biểu thức, planner dùng `DEFAULT_EQ_SEL`. Tạo thống kê biểu thức hoặc index biểu thức rồi `ANALYZE`.

> [!question]- Câu 4. Câu join 3 bảng, custom cost trung bình 100, generic cost 108. Plan nào?
> Phụ phí đã nằm trong con số 100 (trung bình custom gồm 2,5 × (rel+1)). `108 < 100` sai, chọn custom.

> [!question]- Câu 5. Vì sao bảng partition lớn vẫn ước lượng sai dù autovacuum chạy đều?
> Bảng cha không được tự `ANALYZE`.

---

## 8. Checklist

- [ ] Tìm trong `EXPLAIN` các dấu hiệu đoán mò: `rows=200`, đúng 0,5%, đúng 1/3.
- [ ] Cột khoá join lệch: so `n_distinct` với `count(distinct)` thật.
- [ ] Cặp cột tương quan: chọn `mcv` hay `dependencies` theo số tổ hợp và khả năng mâu thuẫn.
- [ ] Có job `ANALYZE` cho bảng cha partition.
- [ ] Prepared statement nóng: đã xem `generic_plans`/`custom_plans`.
- [ ] Mọi advice/hint đều có ngày xét lại và số đo trước sau.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| `300 × target`, lấy mẫu hai tầng, Duj1, ngưỡng 10%, quy tắc MCV | ANZ |
| Công thức dependencies | DEP |
| Selectivity khi không biết giá trị; giới hạn 100 heap page | SEL |
| Hằng số mặc định | SELH |
| choose_custom_plan, phụ phí lập plan | PC |
| Phạm vi của ba loại thống kê | STAT |
| Bảng cha partition không được autoanalyze | VAC |
| pg_plan_advice | ADV |
| pg_upgrade và thống kê | UPG |
| Phiên bản 19, pg_stash_advice, đếm plan trong pg_stat_statements | REL19 |
| Mọi số đo | Lab của tôi, 19.0, 2026-12-24 |

- **ANZ** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/commands/analyze.c
- **DEP** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/statistics/dependencies.c
- **SEL** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/utils/adt/selfuncs.c
- **SELH** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/utils/selfuncs.h
- **PC** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/utils/cache/plancache.c
- **STAT** — https://www.postgresql.org/docs/19/planner-stats.html
- **VAC** — https://www.postgresql.org/docs/19/routine-vacuuming.html
- **ADV** — https://www.postgresql.org/docs/19/pgplanadvice.html
- **UPG** — https://www.postgresql.org/docs/19/pgupgrade.html
- **REL19** — https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) ◇ Cách ước lượng phần nằm ngoài danh sách `mcv` đa cột không được tôi đối chiếu mã. (2) Ý "vật chất hoá / phi chuẩn hoá" ở 4.3 là khuyến nghị thiết kế, tôi chưa đo. (3) Ví dụ 959 hàng ở 1.4 khớp với giải thích từ mã nhưng tôi không theo dõi bằng debugger để xác nhận đúng nhánh đó chạy. (4) Thời gian đo trên máy ảo nhỏ, cache nóng, ít lần lặp.
