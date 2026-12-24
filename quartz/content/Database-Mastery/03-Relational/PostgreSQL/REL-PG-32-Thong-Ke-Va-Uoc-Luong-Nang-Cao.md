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
> PostgreSQL 19 phát hành 2026-11-19 [REL19]. Mã nguồn đối chiếu lấy từ nhánh `REL_16_STABLE`, khớp với server lab. Phần cơ bản (MCV, histogram, `correlation`, công thức equi-join) đã trình bày ở bài L1-07 của series và không lặp lại.
>
> **Server và gói của lab.** PostgreSQL **16.16**, gói `16.16-0ubuntu0.24.04.1` từ kho Ubuntu 24.04 (noble-updates/security), máy ảo 2 vCPU, chạy lại ngày 2026-12-24. Kho PGDG `apt.postgresql.org` bị chính sách mạng của môi trường lab từ chối (HTTP 403), nên **không có lab nào chạy trên PostgreSQL 19**; hành vi chỉ có ở 19 được ghi rõ "chưa chạy" và dẫn tài liệu chính thức. `jit` được tắt trong lab (mặc định của 16 là bật [QRY]).
>
> **Quy ước nguồn.** `[MÃ]` trỏ tới danh mục nguồn cuối bài (URL đã mở khi soạn lại); `[LAB]` là số đo, plan, log của lab trong bài; đoạn **Hiện tượng** là kịch bản minh hoạ; ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn. Các phần tóm tắt, hỏi đáp và checklist nhắc lại nội dung đã dẫn nguồn ở thân bài.

---

## 1. Cơ chế: ANALYZE suy diễn thống kê

![[Database-Mastery/assets/dbm-rel-pg-32-analyze-lay-mau.svg]]

### 1.1 Cỡ mẫu

Mỗi cột yêu cầu tối thiểu `300 × attstattarget` hàng; bảng dùng giá trị lớn nhất trong các cột và thống kê mở rộng [ANZ]. Lấy mẫu hai tầng: chọn ngẫu nhiên tối đa chừng ấy block, rồi dùng reservoir sampling giữ lại chừng ấy hàng [ANZ]. Chú thích trong mã nguồn lập luận rằng con số `300 × k` đủ cho histogram k bucket gần như không phụ thuộc kích thước bảng [ANZ].

Hệ quả: tăng target cho **một** cột làm `ANALYZE` đọc nhiều hơn cho cả bảng, nên mọi cột khác cũng được lợi về độ chính xác. [ANZ]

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

Vì vậy với dữ liệu gần đều, MCV có thể rỗng và đó là đúng. Với dữ liệu lệch vừa phải, một giá trị "hơi nóng" có thể rơi ra ngoài rồi được ước lượng như trung bình. [ANZ]

### 1.4 Khi giá trị nằm ngoài histogram

Với điều kiện ở mép histogram (thường là cột thời gian), planner dò index để lấy giá trị min/max **thực tế** (`get_actual_variable_range`), và bỏ cuộc sau khi đã thăm 100 heap page không cho hàng dùng được [SEL]. Hàng đã xoá nhưng còn có snapshot cũ nhìn thấy vẫn được tính là tồn tại, nên sau một đợt xoá lớn kèm transaction dài, planner có thể vẫn tin vùng đó có dữ liệu: trong lab của tôi (16.16), sau khi xoá 1 triệu id cuối trong lúc một transaction khác còn giữ snapshot, `id > 2999000` vẫn ước lượng 970 hàng, thực tế 0 [LAB].

---

## 2. Extended statistics

`CREATE STATISTICS` khai báo; `ANALYZE` mới thu thập. [STAT]

### 2.1 `dependencies`: một hệ số và một công thức

Mỗi phụ thuộc `a ⇒ b` có **degree** f là tỉ lệ hàng mẫu nhất quán với phụ thuộc đó. Khi có điều kiện trên cả hai cột, planner tính [DEP]:

```text
P(a,b) = f · min(P(a), P(b)) + (1 − f) · P(a) · P(b)
```

f = 1 thì điều kiện thứ hai coi như thừa. Điều này đúng khi giá trị truy vấn **khớp nhau**, và sai hoàn toàn khi chúng mâu thuẫn. Docs ghi rõ giới hạn: chỉ áp cho `=` với hằng số và `IN`, không áp cho range, `LIKE`, so sánh cột với cột [STAT].

### 2.2 `mcv`: nhớ đúng tổ hợp

`mcv` lưu các tổ hợp giá trị phổ biến cùng tần suất, xem bằng `pg_mcv_list_items()` [STAT]. Số mục tối đa bằng statistics target (và không quá số tổ hợp có trong mẫu) [MCVS].

**Lab (16.16)**: 100.000 khách, mỗi `zip` thuộc đúng một `city`. [LAB]

| Thống kê | `city='c7' AND zip='z7_7'` (thật 1000) | `city='c8' AND zip='z7_7'` (thật 0) |
|---|---|---|
| `dependencies` (degree 1.0) | 1007 | **1007** |
| `mcv` (100 tổ hợp) | 1040 | **1** |

Cả hai giải tốt trường hợp hợp lệ. Chỉ `mcv` biết tổ hợp mâu thuẫn không tồn tại. Ở lab này cả 100 tổ hợp đều nằm gọn trong danh sách; khi số tổ hợp lớn hơn nhiều so với target, phần ngoài danh sách được ước lượng gián tiếp: lấy ước lượng nhân theo từng cột trừ đi phần "cơ sở" đã có trong danh sách, chặn trên bởi `1 - tổng tần suất danh sách` [MCVS].

### 2.3 `ndistinct` và thống kê trên biểu thức

- `ndistinct` sửa số nhóm cho `GROUP BY a, b` [STAT].
- Thống kê trên **biểu thức** (`CREATE STATISTICS s ON (amt % 10) FROM t`) cho planner một phân bố thật thay vì hằng số đoán. Hằng số đoán cho phép bằng là `DEFAULT_EQ_SEL = 0.005` [SELH].

Lab: `WHERE amt % 10 = 3` trên 2 triệu hàng ước lượng **10.000** (đúng bằng 0,5%), thực tế 200.000. Sau thống kê biểu thức: **197.267** [LAB]. Ước lượng dựa trên mẫu ngẫu nhiên nên mỗi lần `ANALYZE` lệch nhau một chút.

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

Với mặc định `cpu_operator_cost = 0.0025` [CFG], mỗi bảng trong câu thêm 2,5 đơn vị. Đây là ước lượng "rất thô" theo chính chú thích mã nguồn.

Khi tham số chưa biết:
- Điều kiện `=`: `(1 − null_frac) / n_distinct`, chặn trên bởi tần suất của giá trị phổ biến nhất [SEL].
- Điều kiện `>` / `<`: 1/3 [SELH].

Lab range: `created > $1` trên 2 triệu hàng cho custom `rows=92.406` (thật 88.400), generic `rows=666.667` (đúng 1/3) [LAB].

---

## 4. Những vấn đề hóc búa

### 4.1 `n_distinct` thấp và chọn giữa hai cách sửa

**Hiện tượng** (kịch bản). Cột `cust_id` có 50.050 giá trị thật; `ANALYZE` mặc định báo **20.899** [LAB].

**Nguyên nhân.** Phân bố hai đỉnh: 100 khách rất nặng chiếm nửa bảng, phần còn lại mỗi khách khoảng 20 đơn trên 2 triệu hàng. Trong mẫu 30.000 hàng, phần đuôi hiếm gặp nên `f1` và `d` không đủ để Duj1 đoán ra độ dài đuôi. [LAB] (◇ phần diễn giải)

**Cách hệ thống xử lý, và giới hạn.** `SET STATISTICS 1000` (mẫu 300.000) đưa về **49.066** [LAB]. Trả giá: `pg_statistic` tốn thêm chỗ và việc tính ước lượng tốn thêm một chút [PERF]; `ANALYZE` cũng đọc mẫu lớn hơn [ANZ].

**Phát hiện.**

```sql
SELECT n_distinct, (SELECT count(DISTINCT cust_id) FROM ord)
FROM pg_stats WHERE tablename='ord' AND attname='cust_id';
```

**Thực tế** (◇ khuyến nghị). Tăng target theo cột; hoặc ghi đè `ALTER TABLE … ALTER COLUMN … SET (n_distinct = -0.025)` khi bạn biết tỉ lệ ổn định (rồi `ANALYZE`).

### 4.2 Điều kiện mâu thuẫn dưới `dependencies`

**Hiện tượng** (kịch bản). Bộ lọc người dùng tự ghép (tỉnh A, mã bưu chính của tỉnh B) được ước lượng như có nhiều kết quả.

**Nguyên nhân.** Công thức ở 2.1 không nhìn **giá trị**, chỉ nhìn hệ số phụ thuộc giữa hai cột. [DEP]

**Giới hạn.** Đây là thiết kế, docs nêu thẳng [STAT]. ◇ Ước lượng cao thì hại ít hơn ước lượng thấp (planner tránh nested loop), nhưng có thể kéo theo seq scan và hash lớn không cần thiết.

**Thực tế** (◇ khuyến nghị). Dùng `mcv` khi số tổ hợp vừa phải; giữ `dependencies` cho cặp cột lực lượng rất lớn mà ứng dụng luôn truy vấn khớp nhau. Có thể khai báo cả hai.

### 4.3 Lệch xuyên bảng

**Hiện tượng** (kịch bản). Truy vấn "đơn của khách VIP" ước lượng 1.540 hàng, thực tế 1.000.000 [LAB].

![[Database-Mastery/assets/dbm-rel-pg-32-lech-xuyen-bang.svg]]

**Nguyên nhân.** `tier` nằm ở `cust`, còn độ lệch nằm ở phân bố `cust_id` trong `ord`. ◇ MCV hai phía giúp khi điều kiện nằm **trên chính khoá join**; ở đây điều kiện nằm trên cột khác, planner không biết *khách nào* sẽ lọt qua bộ lọc nên gán cho họ số đơn trung bình.

**Cách hệ thống xử lý.** Không có. Thống kê mở rộng chỉ trong một bảng ([STAT] không đề cập join).

**Lab** (16.16, `ord` 2 triệu hàng, 100 VIP giữ một nửa, đã `VACUUM ANALYZE`): [LAB]

| Plan | Ước lượng join | Thời gian (cache nóng, 2 lần) |
|---|---|---|
| Mặc định: Nested Loop + Index Only Scan | 1.540 | 114 ms; 122 ms |
| Ép Hash Join bằng `enable_nestloop = off`, `enable_mergejoin = off` | 1.540 | 409 ms; 253 ms |

Trước khi `VACUUM` (chỉ `ANALYZE`), phía trong là Bitmap Heap Scan và ước lượng join là 2.060 [LAB]. Đáng chú ý: ở đây plan do ước lượng sai **không** phải plan tệ, vì dữ liệu nằm trong RAM và chỉ có 100 lần dò. Sai số ước lượng là rủi ro, không tự động là sự cố. Rủi ro hiện ra khi node này là đầu vào của các join tiếp theo.

**Thực tế** (◇ khuyến nghị). Đo trước khi ép. Nếu thật sự cần: (a) vật chất hoá tập id vào bảng tạm rồi `ANALYZE` (planner vẫn không biết tương quan nhưng tầng trên nhận số hàng thật nếu bạn vật chất hoá cả kết quả join); (b) phi chuẩn hoá `tier` sang `ord` để điều kiện và phân bố nằm cùng bảng, khi đó `dependencies`/`mcv` giữa `tier` và `cust_id` có tác dụng; (c) ép hình dạng plan.

### 4.4 Ép plan trên 19: pg_plan_advice (chưa chạy)

> [!warning] Chỉ có ở PostgreSQL 19, **chưa chạy** trong bài này
> Server lab là 16.16. Nội dung mục này dựa hoàn toàn trên tài liệu chính thức [ADV][REL19]; không có output nào là kết quả đo.

**Hiện tượng** (kịch bản). Cần giữ ổn định một plan mà ở các bản trước phải dùng `enable_*` cho cả phiên (hoặc extension ngoài như `pg_hint_plan` [HINT]).

**Cơ chế.** Nạp module (`LOAD 'pg_plan_advice'` hoặc preload), sinh advice bằng `EXPLAIN (PLAN_ADVICE)`, áp qua GUC `pg_plan_advice.advice` [ADV]:

```sql
LOAD 'pg_plan_advice';
EXPLAIN (COSTS OFF, PLAN_ADVICE) SELECT ...;
SET pg_plan_advice.advice = 'JOIN_ORDER(f d)';   -- ví dụ trong tài liệu
```

**Giới hạn** [ADV]: chỉ **thu hẹp** lựa chọn của planner, không tạo được plan nó không cân nhắc; không điều khiển chiến lược aggregation hay set operation; với GEQO chỉ có tác dụng theo xác suất; prepared statement có thể dùng lại plan cũ (cần `DISCARD PLANS`). Tài liệu cũng cảnh báo: khi phân bố dữ liệu đổi, planner bình thường sẽ đổi plan theo, còn plan bị ghim thì không [ADV]. Contrib `pg_stash_advice` áp advice theo query id [REL19].

**Phát hiện.** Đọc dòng phản hồi (`matched`, `not matched`, `failed`…) [ADV].

### 4.5 Partition làm generic plan "đắt giả"

**Hiện tượng** (kịch bản). Bảng 300 partition, `WHERE k = $1`. Sau 8 lần `EXECUTE`: `generic_plans = 0, custom_plans = 8`.

**Nguyên nhân.** Custom plan biết `$1` nên prune lúc lập plan: cost 9,49 (cộng phụ phí 7,5) [LAB][PC]. Generic plan phải giữ cả 300 partition và prune lúc chạy (`Subplans Removed: 299`), còn cost của nó là **2.851** vì tính trên toàn bộ các nhánh [LAB]. `2.851 < 17` sai, nên custom mãi mãi.

**Đánh đổi.** Trong lab (16.16), ép generic: lần đầu dựng plan mất 28 ms, các lần sau planning 0,03–0,05 ms, execution 0,015–0,065 ms; ép custom sau khi cache catalog đã ấm: planning 0,05–0,1 ms [LAB]. Chênh lệch ở mức microsecond; ◇ chỉ đáng quan tâm khi QPS rất cao hoặc câu join nhiều bảng partition. Trong lab này, phép so sánh cost không phản ánh lợi ích của runtime pruning: generic bị tính đủ 300 nhánh dù chỉ chạy một [LAB].

**Phát hiện.** `pg_prepared_statements` (có `generic_plans`, `custom_plans`) [LAB]; `pg_stat_statements` trên 19 có đếm generic/custom plan [REL19] (chưa chạy).

**Thực tế** (◇ khuyến nghị). Đo cả hai rồi mới đặt `plan_cache_mode = force_generic_plan` cho riêng role/transaction; đừng đặt toàn cục vì cột lệch sẽ bị hại.

### 4.6 Bảng cha partition không tự được ANALYZE

**Hiện tượng** (kịch bản). `GROUP BY` trên bảng partition ước lượng số nhóm sai.

**Nguyên nhân.** Autovacuum chỉ xử lý các partition; bảng cha không được xử lý và không được `ANALYZE` tự động. Docs yêu cầu chạy tay khi nạp lần đầu và khi phân bố đổi đáng kể [VAC].

**Lab** (16.16): hai partition, 1 triệu hàng, 50 giá trị `user_id`. Chờ 90 giây: `ev1`, `ev2` có autoanalyze, `ev` không. `GROUP BY user_id` ước lượng **200** nhóm (đúng bằng `DEFAULT_NUM_DISTINCT`); sau `ANALYZE ev` thành **50**. [LAB][VAC]

**Thực tế** (◇ khuyến nghị). Đặt job `ANALYZE` bảng cha (pg_cron: xem bài REL-PG-31). Tài liệu cũng nêu lưu ý tương tự cho cha kế thừa [VAC]; autovacuum cũng không `ANALYZE` foreign table, cần chạy tay theo lịch [VAC].

### 4.7 Sau nâng cấp major

`pg_upgrade` (bản 19) chuyển "hầu hết" thống kê optimizer sang cluster mới trừ khi dùng `--no-statistics`; thống kê do extension thêm vào và thống kê tích luỹ thì không [UPG]. Sau đó chạy `vacuumdb --all --analyze-in-stages --missing-stats-only` rồi `--analyze-only` [UPG]. 19 còn thêm `pg_restore_extended_stats()` [REL19]. Cả mục này là hành vi của 19, **chưa chạy**. ◇ Đừng giả định phiên bản nguồn cũ nào cũng mang đủ: kiểm `pg_stats` và `pg_stats_ext` sau nâng cấp.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Tăng `default_statistics_target` toàn cục là an toàn"
> Nó nhân cỡ mẫu [ANZ] và số mục tối đa của MCV, histogram cho mọi cột [PERF], làm `ANALYZE` và lập plan đắt hơn. Tăng theo cột đúng chỗ.

> [!question]- "`CREATE STATISTICS` xong là có tác dụng"
> Chưa, tới khi `ANALYZE` chạy.

> [!question]- "Extended statistics sửa được join"
> Không: chỉ các cột hoặc biểu thức của **một** bảng.

> [!question]- "Sau lần thứ 5 nhất định là generic"
> Không. Nó chỉ được so sánh từ đó; lab 4.5 không bao giờ chuyển.

> [!question]- "Ước lượng đúng thì plan tốt, sai thì plan tệ"
> Lab 4.3 cho thấy plan từ ước lượng sai khoảng 650 lần vẫn nhanh hơn plan bị ép.

---

## 6. Phòng thí nghiệm (đã chạy trên 16.16, 2 vCPU)

```sql
CREATE TABLE cust(id int PRIMARY KEY, tier text, city text, zip text);
INSERT INTO cust SELECT g, CASE WHEN g<=100 THEN 'vip' ELSE 'std' END,
  'c'||(g%100), 'z'||(g%100)||'_'||(g%10) FROM generate_series(1,100000) g;
CREATE TABLE ord(id int PRIMARY KEY, cust_id int, amt int, created timestamptz, email text);
INSERT INTO ord SELECT g, CASE WHEN g%2=0 THEN 1+(g/2)%100 ELSE 101+g%99900 END, g%1000,
  timestamptz '2026-01-01'+(g||' s')::interval, 'U'||g||'@x.io' FROM generate_series(1,2000000) g;
CREATE INDEX ON ord(cust_id); CREATE INDEX ON ord(created); VACUUM ANALYZE cust, ord;

CREATE STATISTICS s1 (dependencies) ON city, zip FROM cust; ANALYZE cust;
EXPLAIN ANALYZE SELECT * FROM cust WHERE city='c8' AND zip='z7_7';
DROP STATISTICS s1; CREATE STATISTICS s2 (mcv) ON city, zip FROM cust; ANALYZE cust;
EXPLAIN ANALYZE SELECT * FROM cust WHERE city='c8' AND zip='z7_7';

SET max_parallel_workers_per_gather = 0;
EXPLAIN ANALYZE SELECT * FROM ord WHERE amt % 10 = 3;
CREATE STATISTICS s3 ON (amt % 10) FROM ord; ANALYZE ord;
EXPLAIN ANALYZE SELECT * FROM ord WHERE amt % 10 = 3;
```

Tự làm thêm: xem `pg_statistic_ext_data.stxddependencies` để đọc degree (cần superuser; trên bảng `cust` ở trên, 16.16 cho `{"2 => 3": 1.000000, "3 => 2": 1.000000}`, số là số thứ tự cột); đổi target cột `cust_id` rồi đo lại `n_distinct`.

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
| Danh sách `mcv` đa cột và phần ngoài danh sách | MCVS |
| Giá của statistics target lớn | PERF |
| `pg_hint_plan` | HINT |
| Selectivity khi không biết giá trị; giới hạn 100 heap page | SEL |
| Hằng số mặc định | SELH |
| choose_custom_plan, phụ phí lập plan | PC |
| Phạm vi của ba loại thống kê | STAT |
| Bảng cha partition không được autoanalyze | VAC |
| pg_plan_advice | ADV |
| pg_upgrade và thống kê | UPG |
| Phiên bản 19, pg_stash_advice, đếm plan trong pg_stat_statements, `pg_restore_extended_stats` | REL19 |
| Mặc định `cpu_operator_cost` | CFG |
| Mặc định `jit`, `plan_cache_mode`, `default_statistics_target` | QRY |
| Mọi số đo | LAB: lab của tôi, PostgreSQL 16.16 (gói Ubuntu), 2026-12-24, không có URL |

- **ANZ** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/commands/analyze.c
- **MCVS** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/statistics/mcv.c (`statext_mcv_build`, `mcv_combine_selectivities`)
- **PERF** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/perform.sgml (mục thống kê của planner)
- **HINT** — https://raw.githubusercontent.com/ossc-db/pg_hint_plan/master/README.md
- **DEP** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/statistics/dependencies.c
- **SEL** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/adt/selfuncs.c
- **SELH** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/utils/selfuncs.h
- **PC** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/utils/cache/plancache.c
- **STAT** — https://www.postgresql.org/docs/16/planner-stats.html
- **VAC** — https://www.postgresql.org/docs/16/routine-vacuuming.html
- **ADV** — https://www.postgresql.org/docs/19/pgplanadvice.html
- **UPG** — https://www.postgresql.org/docs/19/pgupgrade.html
- **REL19** — https://www.postgresql.org/docs/19/release-19.html
- **CFG** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/config.sgml
- **QRY** — https://www.postgresql.org/docs/16/runtime-config-query.html

> Lưu ý trung thực: (1) Mọi điểm ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn, chủ yếu là nhận xét và khuyến nghị. (2) Ý "vật chất hoá / phi chuẩn hoá" ở 4.3 là khuyến nghị thiết kế, chưa đo. (3) Ví dụ 970 hàng ở 1.4 khớp với giải thích từ mã nhưng tôi không dùng debugger để xác nhận đúng nhánh đó chạy. (4) Mục 4.4, 4.7 và các tính năng của 19 chưa chạy. (5) Thời gian đo trên máy ảo nhỏ, cache nóng, ít lần lặp.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan|QO-05 Tối ưu join và đọc execution plan từ đầu đến cuối]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
