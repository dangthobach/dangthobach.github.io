---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, data-modeling, temporal, bitemporal, soft-delete, audit, postgresql, learning]
aliases: [Mô hình hoá thời gian, Bitemporal, Temporal tables, Soft delete, Audit log, SCD theo thời gian]
---

# F-06 — Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit

> **Bài này dành cho ai?** Bạn đã có `created_at`, `updated_at`, `deleted_at` ở mọi bảng, nhưng vẫn không trả lời chắc được câu "hôm 15/2 hệ thống tin giá trị này là bao nhiêu, và giá trị đúng của ngày đó là bao nhiêu". Bài này không nhắc lại chuyện chọn kiểu `timestamp` hay `timestamptz`, mà bàn về **mô hình**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track nền tảng quan hệ.

> [!question] Đọc xong bạn trả lời được
> 1. "Valid time" và "transaction time" khác nhau thế nào, và khi nào cần cả hai?
> 2. Làm sao để database, chứ không phải code, chặn hai khoảng hiệu lực chồng nhau?
> 3. Vì sao cột `recorded_at DEFAULT now()` không cho bạn một lịch sử ổn định?
> 4. Hai request cùng "đóng giá cũ, mở giá mới" thì chuyện gì xảy ra ở `READ COMMITTED`?
> 5. Soft delete làm hỏng những ràng buộc và kế hoạch truy vấn nào?
> 6. Audit bằng trigger bỏ sót những gì?

> [!summary] TL;DR
> 1. **Valid time** (application time): sự thật đúng trong thế giới thực từ khi nào tới khi nào. **Transaction time** (system time): database tin điều đó từ khi nào tới khi nào. Có cả hai là **bitemporal**.
> 2. Biểu diễn khoảng bằng **range nửa mở `[from, to)`**, và chặn chồng lấn bằng exclusion constraint hoặc `WITHOUT OVERLAPS` (PostgreSQL 18).
> 3. PostgreSQL **chưa có system-versioning** sẵn; `UPDATE/DELETE ... FOR PORTION OF` **không có** trong bản 19 đã phát hành.
> 4. `now()` là thời điểm **bắt đầu** transaction, không phải thứ tự commit. Lịch sử dựa trên nó có thể đổi hồi tố.
> 5. Soft delete là một trạng thái nghiệp vụ trá hình: phải sửa unique, foreign key, index và mọi truy vấn.
> 6. Audit log, lịch sử nghiệp vụ và CDC là ba nhu cầu khác nhau; đừng dùng một bảng cho cả ba.

---

## 0. Ẩn dụ: sổ kế toán viết bằng bút mực

Kế toán không tẩy sổ. Ghi sai thì viết thêm bút toán điều chỉnh, ghi rõ **ngày điều chỉnh** (hôm nay) và **ngày nghiệp vụ** (ngày lẽ ra phải ghi). Hai ngày đó chính là transaction time và valid time. `UPDATE` tại chỗ là tẩy sổ: nhanh, gọn, và mất khả năng giải thích vì sao báo cáo tháng trước in ra một con số khác.

## 1. Hai trục thời gian

| | Valid time (application time) | Transaction time (system time) |
|---|---|---|
| Câu hỏi | Điều này đúng ngoài đời **khi nào**? | Database **ghi nhận** nó khi nào? |
| Ai quyết định | Người dùng, nghiệp vụ; có thể là quá khứ hoặc tương lai | Database; không ai được sửa |
| Sửa sai | Sửa khoảng hiệu lực | Không sửa; đóng row cũ, thêm row mới |
| Ví dụ | Giá mới áp dụng từ 01/07 | Giá đó được nhập vào ngày 20/06 |

SQL:2011 chuẩn hoá cả hai (application-time period và system-versioned table). Tài liệu PostgreSQL mô tả hai khái niệm này, gọi bảng theo dõi cả hai là bitemporal, và nói rõ hệ thống **hiện không hỗ trợ system time**; có thể giả lập bằng trigger hoặc extension ngoài. [S1]

Chọn mức nào:

- **Không lịch sử:** `UPDATE` tại chỗ. Đủ cho dữ liệu không ai hỏi lại quá khứ.
- **Chỉ valid time:** bảng giá, hợp đồng, phân công, tỷ giá áp dụng.
- **Chỉ transaction time:** truy vết "ai đổi gì lúc nào".
- **Bitemporal:** khi có **sửa hồi tố** *và* phải tái lập được báo cáo đã phát hành (tính phí, bảo hiểm, lương, tuân thủ).

## 2. Khoảng thời gian là một kiểu dữ liệu, không phải hai cột

### 2.1 Vì sao nửa mở `[from, to)`

Với `[from, to)`, hai khoảng liên tiếp `[01/01, 01/07)` và `[01/07, ∞)` **kề nhau mà không chồng nhau**, không có khe hở, không phải tính "ngày cuối trừ 1" hay "23:59:59.999999". Kiểu rời rạc dựng sẵn như `daterange`, `int4range` được chuẩn hoá về dạng `[)`: nhập `[01/01, 31/01]` sẽ được lưu thành `[01/01, 01/02)`. [S2]

`BETWEEN` thì đóng cả hai đầu. Dùng `d BETWEEN from AND to` trên dữ liệu nửa mở sẽ đếm **hai** phiên bản đúng vào ngày chuyển tiếp. Luôn viết `valid_at @> d` hoặc `from <= d AND d < to`.

### 2.2 Chặn chồng lấn ở database

Unique index chỉ so bằng. Muốn cấm "cùng sản phẩm, khoảng **giao nhau**" phải dùng exclusion constraint trên GiST, kèm extension `btree_gist` để trộn toán tử `=` với `&&`. [S2]

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE TABLE price (
  product_id int NOT NULL,
  valid_at   daterange NOT NULL CHECK (NOT isempty(valid_at)),
  amount     int NOT NULL,
  EXCLUDE USING gist (product_id WITH =, valid_at WITH &&)
);
```

`CHECK (NOT isempty)` không thừa: range rỗng không giao với gì cả nên lọt qua exclusion constraint.

Từ PostgreSQL 18 có cú pháp khai báo [S1]:

```sql
CREATE TABLE product (
  id int, valid_at daterange, name text,
  PRIMARY KEY (id, valid_at WITHOUT OVERLAPS)
);
CREATE TABLE price_v2 (
  product_id int, valid_at daterange, amount int,
  PRIMARY KEY (product_id, valid_at WITHOUT OVERLAPS),
  FOREIGN KEY (product_id, PERIOD valid_at)
    REFERENCES product (id, PERIOD valid_at)
);
```

Temporal key được hiện thực bằng GiST (cần `btree_gist`), hành xử như exclusion constraint và thêm việc cấm range rỗng. Temporal foreign key yêu cầu đối tượng được tham chiếu tồn tại **suốt** khoảng của row tham chiếu (có thể do nhiều row nối lại phủ kín), và chỉ hỗ trợ `NO ACTION`: không có `CASCADE`, `SET NULL`. [S1]

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - PostgreSQL 19 phát hành ngày 2026-11-19. [S5]
> - `UPDATE/DELETE ... FOR PORTION OF` từng có trong tài liệu nhánh 19 đang phát triển [S7], nhưng bị **revert** trong giai đoạn beta [S8]; chương DML của tài liệu hiện hành (19) không có mục nào về nó [S6]. Đừng thiết kế dựa vào tính năng này.
> - Lab bài này chạy trên **16.16**, nên cú pháp `WITHOUT OVERLAPS`/`PERIOD` ở trên **chưa chạy**, lấy theo tài liệu.

### 2.3 Sửa một đoạn ở giữa: tách row

Không có `FOR PORTION OF`, "đổi giá riêng tháng 3" nghĩa là tự tách một row thành tối đa ba: phần trước, phần được sửa, phần sau. Công thức: phần còn lại = `valid_at::datemultirange - đoạn_sửa::datemultirange`, ra 0, 1 hoặc 2 range. Gói toàn bộ vào một function và khoá trước (mục 6, vấn đề 2).

## 3. Bitemporal

![[Database-Mastery/assets/dbm-f-06-mat-phang-bitemporal.svg]]

Mỗi row phủ một hình chữ nhật trên mặt phẳng (valid × transaction). Invariant: **các hình chữ nhật của cùng một thực thể không chồng nhau**, diễn đạt được đúng bằng một exclusion constraint hai chiều:

```sql
CREATE TABLE salary_h (
  emp      int       NOT NULL,
  valid_at daterange NOT NULL CHECK (NOT isempty(valid_at)),
  tx_at    tstzrange NOT NULL CHECK (NOT isempty(tx_at)),
  amount   int       NOT NULL,
  EXCLUDE USING gist (emp WITH =, valid_at WITH &&, tx_at WITH &&)
);
```

Các `NOT NULL` và `isempty` là bắt buộc: khoảng NULL hoặc rỗng không giao với gì nên lọt qua exclusion constraint.

Sự kiện: ngày 05/01 ghi "lương 1000 từ 01/01". Ngày 10/03 phát hiện lương đã tăng lên 1200 **từ 01/02**. Không sửa row cũ; ta **đóng** `tx_at` của nó tại 10/03 và thêm hai row mới:

| Row | valid_at | tx_at | amount |
|---|---|---|---|
| 1 | [01/01, ∞) | [05/01, 10/03) | 1000 |
| 2 | [01/01, 01/02) | [10/03, ∞) | 1000 |
| 3 | [01/02, ∞) | [10/03, ∞) | 1200 |

Một truy vấn bitemporal luôn lọc **hai** trục:

```sql
SELECT amount FROM salary_h
WHERE emp = 7
  AND valid_at @> date '2026-02-15'          -- hỏi về ngày nào
  AND tx_at    @> timestamptz '2026-02-15';  -- theo hiểu biết lúc nào
```

Trên lab, câu này trả `1000`; đổi mốc hiểu biết sang 15/03 trả `1200`. Chênh lệch 200 chính là số cần truy lĩnh, và bạn giải thích được vì sao phiếu lương tháng 2 đã in 1000.

Trạng thái "hiện tại" là trường hợp riêng: `upper_inf(tx_at) AND valid_at @> current_date`. Vì phần lớn truy vấn hỏi hiện tại, hai thiết kế phổ biến là:

| Thiết kế | Ưu | Nhược |
|---|---|---|
| Một bảng, mọi phiên bản | Đơn giản, một constraint | Bảng hiện hành lẫn lịch sử; index phình theo lịch sử |
| Bảng hiện hành + bảng history (trigger chép row cũ) | Đường nóng không đổi; history partition theo `tx_at` | FK/unique chỉ có ở bảng hiện hành; truy vấn as-of phải `UNION ALL` |

## 4. Soft delete

`deleted_at IS NULL` trông vô hại nhưng đổi ngữ nghĩa của cả bảng.

**Unique.** `UNIQUE(email)` sẽ cấm đăng ký lại email của tài khoản đã xoá. Dùng partial unique index:

```sql
CREATE UNIQUE INDEX account_email_live ON account(email) WHERE deleted_at IS NULL;
```

Kèm một bẫy mà lab cho thấy rõ: `ON CONFLICT (email) DO NOTHING` **lỗi** với *no unique or exclusion constraint matching*; phải lặp lại điều kiện, `ON CONFLICT (email) WHERE deleted_at IS NULL`. ORM sinh SQL thiếu mệnh đề này sẽ hỏng ở runtime.

**Foreign key.** FK chỉ kiểm tra row **tồn tại**, không biết nó đã "xoá". Lab: tạo `ticket` trỏ tới account đã soft delete, database chấp nhận. Muốn chặn phải dùng trigger, và khoá row cha bằng **`FOR SHARE`** để không đua với lệnh soft delete. `FOR KEY SHARE` **không đủ**: `UPDATE deleted_at` không đổi cột khoá nên chỉ lấy `FOR NO KEY UPDATE`, tương thích với `FOR KEY SHARE` [S9] (lab 16.16: giữ `FOR KEY SHARE` thì soft delete vẫn commit xen giữa; giữ `FOR SHARE` thì nó phải chờ). Ngoài ra, phía soft delete cũng phải kiểm row con nếu không cho phép xoá khi còn con. Cách khác là chuyển row sang bảng archive để FK thật làm việc.

**Unique trên cột nullable**: ý định "`UNIQUE(email, deleted_at)`" không hoạt động vì NULL mặc định không bằng NULL, nên hai row sống cùng email đều lọt (PostgreSQL 15+ có `NULLS NOT DISTINCT` [S10], nhưng partial index diễn đạt ý định rõ hơn).

**Truy vấn.** Mọi join, mọi báo cáo phải lọc. Quên một chỗ là rò dữ liệu đã xoá. Có thể ép bằng view hoặc row-level security; filter của ORM không bảo vệ native query.

**Hiệu năng.** Lab với 400.000 row, 95% đã xoá: index đầy đủ trên `k` nặng 2704 kB, partial index chỉ 152 kB. Nhưng `SELECT ... WHERE k=40 AND deleted_at IS NULL` vẫn đọc **400 heap block cho 400 row**: mỗi row sống nằm trên một page khác nhau giữa đống row chết về mặt nghiệp vụ. Partial index thu nhỏ index, **không** khôi phục tính cục bộ của heap. Nếu tỷ lệ đã xoá cao, hãy chuyển sang archive hoặc partition.

## 5. Audit

Ba nhu cầu hay bị gộp:

| Nhu cầu | Ai đọc | Đặc tính cần |
|---|---|---|
| Lịch sử nghiệp vụ | Ứng dụng | Cấu trúc đầy đủ, ràng buộc, truy vấn as-of |
| Audit trail | Kiểm toán, an ninh | Ai, khi nào, từ đâu; khó sửa; giữ lâu |
| Luồng thay đổi | Hệ thống hạ nguồn | Đúng thứ tự commit, không mất |

Audit bằng trigger tối thiểu:

```sql
CREATE TABLE audit (
  seq bigserial, at timestamptz DEFAULT clock_timestamp(),
  xid xid8 DEFAULT pg_current_xact_id(),
  actor text DEFAULT current_setting('app.actor', true),
  op text, id int, old jsonb, new jsonb);
-- trigger AFTER INSERT OR UPDATE OR DELETE ... FOR EACH ROW
```

- `actor` phải đặt bằng `SET LOCAL app.actor = 'lan'` **trong** transaction. `SET` thường sẽ dính lại trên connection và gán nhầm người khi dùng connection pool. Lưu ý đặt tên: `app.user` gây lỗi cú pháp vì `user` là từ khoá (lab đã vấp đúng lỗi này).
- `TRUNCATE` không kích hoạt trigger mức row; cần trigger `TRUNCATE` riêng hoặc thu hồi quyền. Lab: sau `TRUNCATE`, audit không có thêm dòng nào.
- Trigger nằm cùng transaction: rollback thì audit cũng biến mất, nên **không ghi được thao tác thất bại**. Chủ bảng hoặc superuser tắt được trigger. Audit chống nội gián phải đẩy ra ngoài tầm tay DBA (log tập trung, hash chain).

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — Lịch sử đổi hồi tố vì commit muộn

**Hiện tượng.** Báo cáo "trạng thái tại 10:00" chạy lúc 10:00:01 và chạy lại lúc 10:05 cho hai kết quả. Job đồng bộ kiểu `WHERE updated_at > :last_seen` thỉnh thoảng sót row.

**Nguyên nhân.** `now()` trả thời điểm **bắt đầu transaction** và đứng yên suốt transaction [S3]. Row mang nhãn t0 nhưng chỉ hiện ra khi commit ở t2. Người đọc ở t1 (t0 < t1 < t2) không thấy nó; về sau nó "chen" vào quá khứ.

![[Database-Mastery/assets/dbm-f-06-commit-muon.svg]]

**Lab (đã chạy, PostgreSQL 16.16).** Phiên A: `BEGIN; INSERT; SELECT pg_sleep(2); COMMIT`. Trong lúc đó phiên B ghi lại mốc `C = clock_timestamp()` và đếm `at <= C`: **0**. Sau khi A commit, đếm lại cùng mốc C: **1**.

**Cách hệ thống xử lý và giới hạn.** `clock_timestamp()` cho thời điểm thật lúc gọi [S3] nhưng vẫn là lúc **ghi**, không phải lúc commit, nên cửa sổ chỉ hẹp lại. `bigserial` cũng không giúp: số được cấp trước commit, row id 101 có thể hiện ra trước id 100. `track_commit_timestamp` (mặc định tắt) ghi lại thời điểm commit của transaction [S11], và logical decoding giải mã các transaction đồng thời theo thứ tự commit [S12].

**Phát hiện/đo.** Theo dõi transaction dài nhất (`now() - xact_start` trong `pg_stat_activity`): đó là độ rộng cửa sổ sai.

**Xử lý thực tế.**
- Báo cáo as-of: chỉ cho phép mốc `T < min(xact_start)` của **mọi** transaction đang mở, kể cả transaction chưa ghi gì (nó vẫn có thể ghi sau, với `now()` bằng lúc bắt đầu) và prepared transaction (xem `pg_prepared_xacts`), làm "watermark"; hoặc chốt sổ theo lô.
- Đồng bộ: dùng CDC từ WAL, hoặc quét lùi một khoảng an toàn lớn hơn transaction dài nhất và xử lý idempotent.

### Vấn đề 2 — Hai người cùng "đóng cũ, mở mới"

**Hiện tượng.** Hai request đổi giá song song. Kết quả có thể là hai khoảng chồng nhau, hoặc một request nhận lỗi khó hiểu.

**Nguyên nhân.** Ở `READ COMMITTED`, `UPDATE` thứ hai chờ lock, sau đó **đánh giá lại `WHERE` trên phiên bản mới** của row đó; row mà phiên kia mới `INSERT` không nằm trong snapshot của câu lệnh [S4].

**Lab (đã chạy).**

```sql
-- mỗi phiên, tham số :d và :amt
BEGIN;
UPDATE price SET valid_at = daterange(lower(valid_at), :'d'::date)
 WHERE product_id = 1 AND upper_inf(valid_at);
SELECT pg_sleep(1);
INSERT INTO price VALUES (1, daterange(:'d'::date, NULL), :amt);
COMMIT;
```

Phiên A (01/07, 200): `UPDATE 1`, `INSERT`, `COMMIT`. Phiên B (01/09, 300), bắt đầu sau 0,3 giây: **`UPDATE 0`** (row cũ không còn `upper_inf`, row mới của A không nhìn thấy), rồi `INSERT` bị exclusion constraint chặn và rollback. Không có constraint, bảng sẽ có hai khoảng mở chồng nhau mà **không lỗi nào**.

**Xử lý.** Khoá một "neo" tồn tại ổn định trước khi đụng tới lịch sử: `SELECT 1 FROM product WHERE id = 1 FOR UPDATE;` (hoặc advisory lock theo `product_id`), rồi mới đọc và tách khoảng. Cách này dựa vào `READ COMMITTED`, nơi câu lệnh sau khi có khoá lấy snapshot mới; ở `REPEATABLE READ`, chính câu khoá đã chốt snapshot nên không đủ. Khoá chính các row lịch sử là không đủ vì tập row thay đổi. Kiểm tra số row của `UPDATE`; `0` là tín hiệu phải dừng. `SERIALIZABLE` cũng được, đổi lại phải retry.

### Vấn đề 3 — "Một ngày" không phải 24 giờ

**Hiện tượng.** Kỳ hạn "sau 1 ngày" lệch một giờ; báo cáo ngày có 23 hoặc 25 giờ.

**Nguyên nhân.** `interval` giữ riêng phần tháng, ngày, microsecond. Cộng phần ngày giữ nguyên giờ địa phương; cộng giờ là cộng thời lượng tuyệt đối. [S3]

**Lab (đã chạy, `timezone='America/New_York'`).**

```
timestamptz '2026-03-07 12:00' + interval '1 day'    -> 2026-03-08 12:00:00-04
timestamptz '2026-03-07 12:00' + interval '24 hours' -> 2026-03-08 13:00:00-04
(timestamp '2026-11-01 01:30') AT TIME ZONE 'America/New_York'
   -> 2026-11-01 01:30:00-05   -- giờ 01:30 xảy ra hai lần, PostgreSQL hiểu theo giờ chuẩn (-05) [S13]
```

**Xử lý.** Lưu **ý định**: hiệu lực theo ngày dùng `daterange`; lịch hẹn tương lai lưu giờ địa phương + tên vùng, vì quy tắc múi giờ có thể thay đổi sau khi bạn lưu; sự kiện đã xảy ra dùng `timestamptz`.

### Vấn đề 4 — Toàn vẹn tham chiếu theo thời gian

**Hiện tượng.** Đơn giá tồn tại cho giai đoạn mà sản phẩm chưa hoặc không còn tồn tại. FK thường không diễn đạt được.

**Nguyên nhân.** Khi cha cũng có nhiều phiên bản, "tồn tại" nghĩa là hợp của các khoảng cha **phủ kín** khoảng con.

**Xử lý.** PostgreSQL 18+: temporal FK [S1] (nhớ giới hạn `NO ACTION`). Bản cũ: constraint trigger kiểm tra `range_agg(cha.valid_at) @> con.valid_at` ở **cả hai phía** (ghi con, và sửa/xoá cha), kèm khoá neo như vấn đề 2; thiếu khoá thì hai transaction mỗi bên kiểm tra trên snapshot cũ và cùng commit (write skew).

### Vấn đề 5 — Lịch sử phình và xoá theo quy định

**Hiện tượng.** Bảng history lớn gấp hàng chục lần bảng chính; yêu cầu xoá dữ liệu cá nhân xung đột với "không bao giờ xoá lịch sử".

**Nguyên nhân.** Mỗi thay đổi một cột sinh một bản sao toàn row; `to_jsonb(OLD)` và `to_jsonb(NEW)` còn lưu cả tên cột ở mỗi dòng.

**Xử lý.** Partition history theo transaction time và gỡ partition hết hạn lưu giữ (rẻ hơn `DELETE` hàng loạt). Chỉ lưu cột đổi nếu không cần tái dựng nhanh. Tách dữ liệu cá nhân sang bảng riêng được history tham chiếu bằng khoá, hoặc mã hoá theo từng chủ thể rồi huỷ khoá ◇. Quyết định chuyện này **trước** khi có dữ liệu.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Có `updated_at` là có lịch sử"
> Không. `updated_at` chỉ cho biết lần sửa cuối; giá trị trước đó đã mất.

> [!question]- "Bitemporal là có hai cột thời gian"
> Là hai **khoảng** trên hai trục độc lập, với invariant không chồng lấn trên cả hai.

> [!question]- "Exclusion constraint thay được khoá"
> Nó chặn kết quả sai, không làm hai request cùng thành công. Bạn vẫn cần khoá neo hoặc retry.

> [!question]- "Soft delete giúp khôi phục dễ"
> Chỉ khi không có quan hệ, unique hay cascade nào thay đổi sau đó. Khôi phục một account mà email đã được đăng ký lại sẽ vi phạm partial unique index.

## 8. Tự kiểm tra

> [!question]- Câu 1. Vì sao `valid_to = '2026-06-30'` là thiết kế dễ lỗi?
> Phải nhớ đó là biên đóng, tính kề nhau cần cộng trừ một đơn vị, và đổi sang timestamp thì "cuối ngày" không biểu diễn chính xác được. Dùng `[from, to)`.

> [!question]- Câu 2. Cần biết "báo cáo phát hành ngày 01/03 đã dùng giá nào" khi giá được sửa hồi tố. Cần trục nào?
> Cả hai: valid time để chọn giá cho kỳ báo cáo, transaction time để lọc theo hiểu biết ngày 01/03.

> [!question]- Câu 3. Job đọc `id > last_id` từ bảng outbox có an toàn?
> Không. Thứ tự cấp id không phải thứ tự commit; id nhỏ hơn có thể hiện ra sau. Cần đánh dấu đã xử lý theo row, đọc WAL, hoặc watermark.

> [!question]- Câu 4. Partial unique index có đủ cho `ON CONFLICT (email)`?
> Không, mệnh đề suy luận phải kèm `WHERE deleted_at IS NULL`.

## 9. Checklist

- [ ] Với mỗi bảng: cần valid time, transaction time, cả hai, hay không cần?
- [ ] Mọi khoảng đều nửa mở; không còn `BETWEEN` trên cột hiệu lực.
- [ ] Không chồng lấn được database ép, không chỉ code.
- [ ] Đường ghi lịch sử khoá một neo ổn định và kiểm tra số row bị ảnh hưởng.
- [ ] Không coi `created_at`/sequence là thứ tự commit.
- [ ] Soft delete: unique, FK, `ON CONFLICT`, view, tỷ lệ row đã xoá đều đã xét.
- [ ] Audit có `actor` đặt bằng `SET LOCAL`, chặn `TRUNCATE`, có chính sách lưu giữ.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Application/system/bitemporal; không hỗ trợ system time; `WITHOUT OVERLAPS`, `PERIOD`, GiST + `btree_gist`, chỉ `NO ACTION` | S1 |
| Chuẩn hoá `[)`, exclusion constraint với `btree_gist` | S2 |
| `now()` = đầu transaction; `clock_timestamp()`; `1 day` khác `24 hours` | S3 |
| `READ COMMITTED` đánh giá lại `WHERE` sau khi chờ | S4 |
| Ngày phát hành 19 | S5 |
| `FOR PORTION OF` bị revert và không có trong tài liệu hiện hành | S6, S7, S8 |
| Kết quả lab | Chạy trực tiếp trên PostgreSQL 16.16 |

- **S1** — https://www.postgresql.org/docs/current/ddl-temporal-tables.html
- **S2** — https://www.postgresql.org/docs/current/rangetypes.html
- **S3** — https://www.postgresql.org/docs/current/functions-datetime.html
- **S4** — https://www.postgresql.org/docs/current/transaction-iso.html
- **S5** — https://www.postgresql.org/docs/release/19.0/
- **S6** — https://www.postgresql.org/docs/current/dml.html
- **S7** — https://www.postgresql.org/docs/19/dml-application-time-update-delete.html
- **S8** — https://www.snowflake.com/en/blog/engineering/postgresql-19-release-delay-feature-reverts/
- **S9** — (ma trận khoá hàng) https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/mvcc.sgml
- **S10** — https://raw.githubusercontent.com/postgres/postgres/REL_15_STABLE/doc/src/sgml/release-15.sgml
- **S11** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/config.sgml
- **S12** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/logicaldecoding.sgml
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/datetime.sgml
- Sách/paper (trích theo tên, không mở trong đợt này): R. Snodgrass, *Developing Time-Oriented Database Applications in SQL*; Kulkarni & Michels, *Temporal features in SQL:2011*.

> Lưu ý trung thực: ◇ Kỹ thuật huỷ khoá (crypto-shredding) là kiến thức nền chưa đối chiếu. Cú pháp PostgreSQL 18 chưa chạy. Việc `FOR PORTION OF` bị revert dựa trên một bài blog của bên thứ ba cộng với việc tài liệu hiện hành không còn mục đó.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
