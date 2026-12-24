---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, data-modeling, data-warehouse, star-schema, scd, data-vault, postgresql, learning]
aliases: [Dimensional modeling, Star schema, Slowly changing dimension, SCD type 2, Data Vault, Chasm trap]
---

# F-08 — Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault

> **Bài này dành cho ai?** Bạn quen schema chuẩn hoá cho OLTP, và muốn hiểu vì sao kho dữ liệu mô hình khác, những chỗ nào cho ra **con số sai mà không báo lỗi**, và cách nạp dữ liệu lịch sử cho đúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track nền tảng quan hệ. Liên quan: [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit]].

> [!question] Đọc xong bạn trả lời được
> 1. "Grain" là gì và vì sao phải khai báo trước mọi thứ khác?
> 2. Vì sao join hai bảng fact cho ra tổng gấp ba?
> 3. SCD type 2 khác type 1 thế nào ở câu trả lời cho cùng một báo cáo?
> 4. Nạp SCD2 bằng một câu `MERGE` và chạy lại an toàn bằng cách nào?
> 5. Data vault giải bài toán gì mà star schema không giải?
> 6. Vì sao lọc theo bảng dimension ngày có thể làm mất tác dụng index trên fact?

> [!summary] TL;DR
> 1. **Fact** là phép đo ở một grain; **dimension** là ngữ cảnh để lọc và nhóm. Star schema cố ý phi chuẩn hoá dimension.
> 2. Fact **additive**, **semi-additive** (số dư) hay **non-additive** (tỷ lệ) quyết định được phép cộng gì.
> 3. **SCD2** thêm row mới, surrogate key mới; fact giữ key của phiên bản đúng lúc sự kiện xảy ra.
> 4. Không join trực tiếp fact với fact: gom từng bên rồi mới ghép (**drill-across**).
> 5. **Data vault** tách business key (hub), quan hệ (link), thuộc tính theo thời gian (satellite); là tầng tích hợp, không phải tầng truy vấn.
> 6. Trên row store, mô hình đúng chưa đủ: thứ tự vật lý, partition và pre-aggregate quyết định tốc độ.

---

## 0. Ẩn dụ: biên lai và danh bạ

Fact là chồng biên lai: rất nhiều, mỗi tờ vài con số, không ai sửa. Dimension là các cuốn danh bạ để đọc biên lai: khách này ở đâu, hạng gì. Câu hỏi khó nhất của kho dữ liệu là khi khách chuyển nhà: biên lai cũ nên đọc theo địa chỉ **lúc đó** hay địa chỉ **bây giờ**? Cả hai đều hợp lệ; thiết kế phải trả lời được cả hai và không để người viết báo cáo vô tình chọn nhầm.

## 1. Vì sao không dùng schema OLTP để phân tích

OLTP tối ưu cho ghi nhỏ và toàn vẹn: chuẩn hoá cao, mỗi sự thật một chỗ. Phân tích đọc rất nhiều row, ít cột, gom nhóm theo thuộc tính nằm cách fact nhiều bước join, và cần lịch sử mà OLTP đã ghi đè. Dimensional modeling đổi dư thừa có kiểm soát lấy truy vấn đơn giản, dễ đoán.

```
                 dim_date            dim_product (name, category, brand ...)
                      \              /
                       fact_sales (date_key, product_sk, customer_sk, store_sk,
                      /              \            order_no, qty, amount)
               dim_customer         dim_store (name, district, region)
```

**Snowflake** chuẩn hoá tiếp dimension (product → category → department): tiết kiệm không đáng kể vì dimension nhỏ, đổi lại thêm join và thêm chỗ cho planner ước lượng sai.

## 2. Thiết kế fact

### 2.1 Grain đứng trước

Grain là ý nghĩa chính xác của **một row** fact; phải tuyên bố trước khi chọn dimension và measure, và mọi cột phải nhất quán với nó [S1]. Bắt đầu ở grain nguyên tử (mức chi tiết nhất mà quy trình ghi nhận) [S1]: gom lên thì được, tách xuống thì không.

Kiểm tra grain bằng ràng buộc, không bằng niềm tin: unique trên (`order_no`, `line_no`). Một dimension "nhiều giá trị" (đơn có nhiều khuyến mãi) không nhét được vào grain dòng đơn mà không nhân row; cần bảng cầu (bridge) kèm trọng số.

### 2.2 Ba loại bảng fact [S1]

| Loại | Một row là | Đặc điểm |
|---|---|---|
| Transaction | Một sự kiện | Thưa, chỉ có row khi có sự kiện; chỉ thêm |
| Periodic snapshot | Một thực thể trong một kỳ | Dày, có row kể cả khi không phát sinh |
| Accumulating snapshot | Một thể hiện quy trình (dòng đơn) | Có nhiều cột ngày mốc; **bị cập nhật** khi tiến triển |

### 2.3 Tính cộng được

Additive cộng được theo mọi dimension; semi-additive chỉ theo một số, ví dụ số dư không cộng theo thời gian; non-additive như tỷ lệ thì phải lưu tử số và mẫu số rồi tính sau khi gom [S1].

Lab với snapshot số dư (tài khoản 1 có 100 ba ngày liền, tài khoản 2 có 50 chỉ ghi ngày đầu):

```
sum(bal) toàn bảng                               -> 350   sai
bản ghi mới nhất của từng tài khoản đến ngày 3   -> 150   đúng
sum(bal) WHERE day = ngày 3                      -> 100   sai vì snapshot không dày
```

Dòng cuối là bài học: periodic snapshot phải **dày**, nếu không "số dư cuối kỳ" phải viết thành "bản ghi mới nhất theo từng thực thể" (`DISTINCT ON ... ORDER BY acct, day DESC`).

## 3. Slowly changing dimension

| Type [S2] | Hành vi | Trả lời được |
|---|---|---|
| 0 Retain original | Không đổi | Giá trị gốc |
| 1 Overwrite | Ghi đè | Chỉ hiện tại; báo cáo cũ **đổi số** |
| 2 Add new row | Row mới, surrogate key mới | Lịch sử chính xác |
| 3 Add new attribute | Thêm cột "giá trị trước" | Một bước lịch sử |
| 4 Mini-dimension | Tách thuộc tính đổi nhanh | Tránh phình dimension |
| 6, 7 | Kết hợp 1 và 2 | Cả as-was lẫn as-is |

Type 2 cần ngày hiệu lực, ngày hết hiệu lực và cờ hiện hành [S3]. Surrogate key là bắt buộc: natural key giờ xuất hiện nhiều row.

![[Database-Mastery/assets/dbm-f-08-scd2-point-in-time.svg]]

### 3.1 Nạp SCD2 bằng một câu `MERGE`

Khó ở chỗ một thay đổi cần **hai** hành động trên hai row: đóng row cũ và chèn row mới. `MERGE` chỉ cho mỗi row nguồn một hành động, nên nhân đôi row nguồn của những khách đã tồn tại:

```sql
-- dim_customer cần: valid_from date NOT NULL,
--   valid_to date NOT NULL DEFAULT 'infinity', is_current boolean NOT NULL DEFAULT true,
--   CHECK (valid_from < valid_to). Thiếu DEFAULT thì valid_to là NULL và point-in-time join mất row.
CREATE UNIQUE INDEX one_current ON dim_customer(customer_nk) WHERE is_current;

CREATE VIEW changed AS
SELECT s.* FROM stg s
LEFT JOIN dim_customer d ON d.customer_nk = s.customer_nk AND d.is_current
WHERE d.customer_sk IS NULL
   OR (d.city, d.tier) IS DISTINCT FROM (s.city, s.tier);

MERGE INTO dim_customer d
USING (
  SELECT c.customer_nk AS merge_key, c.* FROM changed c    -- khớp: đóng row cũ
  UNION ALL
  SELECT NULL, c.* FROM changed c                          -- không khớp: chèn mới
  JOIN dim_customer d ON d.customer_nk = c.customer_nk AND d.is_current
) s
ON d.customer_nk = s.merge_key AND d.is_current
WHEN MATCHED THEN UPDATE SET valid_to = s.changed_on, is_current = false
WHEN NOT MATCHED THEN INSERT (customer_nk, city, tier, valid_from)
     VALUES (s.customer_nk, s.city, s.tier, s.changed_on);
```

Lab (PostgreSQL 16.16): nạp lô đầu, nạp lô đổi C1 sang Da Nang, rồi **chạy lại chính lô đó**. Kết quả đúng ba row (C1 cũ đã đóng, C1 mới, C2); lần chạy lại không thêm gì vì `changed` rỗng. `IS DISTINCT FROM` cần thiết để NULL so sánh đúng. Partial unique index là lưới an toàn khi hai tiến trình nạp song song.

### 3.2 Point-in-time join

Khi nạp fact, tra surrogate key theo **ngày sự kiện**, không theo "hiện hành":

```sql
ON d.customer_nk = f.customer_nk
AND f.order_date >= d.valid_from AND f.order_date < d.valid_to
```

Cùng hai đơn (100 ngày 10/02, 200 ngày 05/03), lab cho:

```
as-was (nối surrogate key)          Hue 100, Da Nang 200
as-is  (natural key + is_current)   Da Nang 300
nối natural key, quên lọc current   tổng 600 thay vì 300
```

---

## 4. Data vault

Star schema giả định bạn đã biết cách tích hợp nguồn. Khi có nhiều nguồn, nguồn đổi schema, và phải truy được mỗi giá trị đến từ đâu, data vault tách [S4]:

| Thành phần | Chứa | Đổi khi |
|---|---|---|
| **Hub** | Business key duy nhất, surrogate key, record source | Gần như không |
| **Link** | Khoá của các hub tham gia (quan hệ, thường nhiều-nhiều) | Chỉ thêm |
| **Satellite** | Thuộc tính mô tả của hub/link kèm thời điểm nạp và nguồn | Append-only, mỗi thay đổi một row |

```
 sat_customer_crm ── hub_customer ── link_order ── hub_order ── sat_order
 sat_customer_web ──┘
```

Thêm nguồn mới là thêm satellite, không sửa bảng cũ. Giá phải trả: một câu hỏi đơn giản cần nhiều join, "trạng thái tại ngày D" phải chọn row mới nhất ở **từng** satellite. Vì vậy thực hành thường dựng bảng phụ PIT (point-in-time) và bridge [S5], rồi phát sinh star schema cho người dùng cuối. Data Vault 2.0 thường dùng hash của business key làm khoá để nạp song song không cần tra bảng [S7]; đổi lại join trên khoá hash chậm hơn khoá số nguyên [S8].

| Tiêu chí | Star (Kimball) | Data vault |
|---|---|---|
| Người đọc | Analyst, BI | Pipeline tích hợp |
| Thay đổi nguồn | Có thể phải sửa dimension/ETL | Thêm bảng |
| Số join | Ít | Nhiều |
| Truy nguồn gốc | Phải tự thêm | Có sẵn trong cấu trúc |
| Đáng dùng khi | Ít nguồn, câu hỏi rõ | Nhiều nguồn, yêu cầu audit, nguồn biến động |

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — Fan trap và chasm trap

**Hiện tượng.** Tổng doanh thu trong dashboard gấp nhiều lần kế toán; thêm một join "vô hại" là số đổi.

**Nguyên nhân.** Join một-nhiều nhân bản row phía "một". Hai fact cùng nối vào một dimension tạo tích Descartes theo từng giá trị khoá.

Tên hai bẫy không thống nhất giữa các tài liệu: [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema]] §3.5 dùng định nghĩa phía mô hình ER, ở đó hai nhánh 1-N xoè ra được gọi là fan trap còn chasm trap là đường đi bị đứt. Hãy nhớ hình dạng join, đừng chỉ nhớ tên.

![[Database-Mastery/assets/dbm-f-08-chasm-trap.svg]]

**Lab (đã chạy).** 2 đơn (300) và 3 lần thu (180) của cùng khách: join trực tiếp cho `ordered = 900`, `paid = 360`. Không lỗi, không cảnh báo.

**Xử lý.** Gom mỗi fact về cùng grain rồi `FULL JOIN` trên chiều chung (drill-across [S1]):

```sql
SELECT * FROM (SELECT customer_nk, sum(amount) ordered FROM fact_order GROUP BY 1) o
FULL JOIN (SELECT customer_nk, sum(paid) paid FROM fact_pay GROUP BY 1) p USING (customer_nk);
```

**Phát hiện.** Test so tổng sau join với tổng trên fact gốc. `sum(DISTINCT amount)` **không** phải cách sửa: nó gộp cả hai đơn khác nhau có cùng số tiền.

**Điều kiện cần.** Hai fact phải dùng **conformed dimension** (cùng khoá, cùng nghĩa), nếu không việc ghép vô nghĩa.

### Vấn đề 2 — Dữ liệu đến muộn

**Hiện tượng.** Sự kiện tháng 2 về tới kho vào tháng 4; hoặc fact tới trước cả dimension của nó.

**Nguyên nhân.** Nguồn không đồng bộ. Fact muộn phải lấy khoá dimension có hiệu lực **lúc sự kiện xảy ra** [S1]; nếu pipeline lấy `is_current`, lịch sử bị gán sai.

**Xử lý.** Luôn tra theo khoảng hiệu lực. Dimension muộn: chèn row "tạm" (inferred member) với natural key và thuộc tính `unknown`, sau đó điền **tại chỗ** (type 1), giữ surrogate key [S1]. Thay đổi dimension muộn khó hơn: phải chèn phiên bản vào **giữa** lịch sử, tách khoảng, rồi cập nhật surrogate key của các fact rơi vào đoạn đó (đã lab: cắt `valid_to` của phiên bản cũ, chèn phiên bản giữa, rồi `UPDATE` fact, tất cả trong một transaction). Ghi số lượng row bị ảnh hưởng thành metric.

**Giới hạn.** Báo cáo đã phát hành sẽ đổi số. Cần tái lập số cũ thì phải bitemporal hoặc đóng băng snapshot.

### Vấn đề 3 — Dimension phình vì thuộc tính đổi nhanh

**Hiện tượng.** `dim_customer` 2 triệu khách thành hàng chục triệu row; join chậm, hash table tràn đĩa.

**Nguyên nhân.** Type 2 nhân row mỗi khi **bất kỳ** cột theo dõi nào đổi; một cột như "điểm tín dụng" đổi hằng ngày kéo theo cả bản sao thuộc tính.

**Phát hiện.** Đếm số phiên bản trên mỗi natural key, và cột nào gây ra thay đổi.

**Xử lý.** Phân loại từng cột: type 0, 1 hay 2. Tách thuộc tính đổi nhanh thành mini-dimension (type 4 [S2]), hoặc đưa thẳng thành measure trong snapshot fact. Đừng theo dõi lịch sử cho cột không ai phân tích theo.

### Vấn đề 4 — Mô hình đúng nhưng index vô dụng

**Hiện tượng.** Báo cáo một tháng quét toàn bộ fact dù đã có index trên `date_key`.

**Nguyên nhân.** Điều kiện nằm ở dimension (`d.year = 2026 AND d.month = 3`). Planner biết tập `date_key` chỉ sau khi đọc dimension; với hash join, việc đó không tạo ra range trên fact.

**Lab (đã chạy).** 3 triệu row (149 MB) chèn theo thứ tự ngày, index BRIN chỉ 24 kB:

| Cách viết | Plan | Buffer | Thời gian |
|---|---|---|---|
| Lọc qua `dim_date` | Parallel Seq Scan + hash join | ~19.000 | 271–283 ms |
| `f.date_key BETWEEN 20260301 AND 20260331` | Bitmap scan trên BRIN | 676 | 79 ms |

Cùng kết quả. BRIN lossy (15.548 row bị loại khi recheck) nhưng rẻ, và chỉ hiệu quả vì thứ tự vật lý tương quan với ngày.

**Xử lý.** Dùng date key có thứ tự (`YYYYMMDD`) hoặc cột `date` thật trên fact và lọc trực tiếp; partition fact theo thời gian (partition pruning cũng cần điều kiện trên **khoá partition**); với tổng hợp lặp lại, dựng bảng aggregate ở grain cao hơn.

**Giới hạn.** Row store vẫn đọc cả hàng dù cần một cột. Khi fact lên hàng tỷ row, engine columnar phù hợp hơn; mô hình star vẫn giữ nguyên.

### Vấn đề 5 — Nạp lại (backfill) không idempotent

**Hiện tượng.** Chạy lại job sau lỗi làm doanh thu gấp đôi, hoặc SCD2 sinh các phiên bản dài 0 ngày.

**Nguyên nhân.** Fact chỉ `INSERT` không có khoá tự nhiên; SCD2 so với row hiện hành nên nạp một lô **cũ** sau lô mới sẽ tạo phiên bản "lùi thời gian".

**Xử lý.** Fact: nạp theo đơn vị thay thế được (xoá rồi chèn cả ngày/partition trong một transaction) hoặc unique trên grain + `ON CONFLICT`. Dimension: từ chối `changed_on` cũ hơn `valid_from` hiện hành và đưa vào đường xử lý dữ liệu muộn; CHECK `valid_from < valid_to`. Một lô chứa hai thay đổi của cùng khoá phải được xử lý tuần tự theo thời gian: với khoá đã tồn tại, `MERGE` báo lỗi tác động một row hai lần [S6]; với khoá mới, hai row cùng được chèn và vỡ ở unique index `one_current` (lab 16.16).

---

## 6. Hiểu lầm thường gặp

> [!question]- "Star schema là thiết kế kém vì không chuẩn hoá"
> Nó tối ưu cho đọc trên dữ liệu được nạp có kiểm soát; anomaly cập nhật do pipeline đảm trách, không phải hàng nghìn giao dịch đồng thời.

> [!question]- "SCD2 cho tôi lịch sử đầy đủ"
> Chỉ các thay đổi mà lần nạp **quan sát được**. Đổi hai lần giữa hai lô là mất trạng thái giữa, trừ khi nạp từ CDC.

> [!question]- "Data vault thay thế star"
> Nó là tầng tích hợp; người dùng cuối vẫn đọc qua mart dạng star.

> [!question]- "Columnar rồi thì không cần mô hình hoá"
> Grain, tính cộng được, SCD và conformed dimension là chuyện **đúng sai của con số**, không phải tốc độ.

## 7. Tự kiểm tra

> [!question]- Câu 1. Tỷ lệ chuyển đổi theo vùng tính từ cột `conversion_rate` lưu sẵn mỗi ngày. Sai ở đâu?
> Tỷ lệ non-additive; trung bình của tỷ lệ không có trọng số. Lưu số chuyển đổi và số lượt, gom rồi mới chia.

> [!question]- Câu 2. "Doanh thu theo vùng **hiện tại** của khách, cho đơn năm ngoái". Nối thế nào?
> Từ fact qua surrogate key lấy natural key, rồi nối tới row `is_current` (hoặc giữ sẵn cột "current_region" kiểu type 6).

> [!question]- Câu 3. Số đơn hàng (order_no) có cần bảng dimension?
> Không; đó là degenerate dimension, nằm ngay trên fact [S1].

> [!question]- Câu 4. Vì sao đơn nhiều dòng mà lưu phí ship ở fact dòng đơn là nguy hiểm?
> Lệch grain: cộng lên sẽ nhân phí ship theo số dòng. Phân bổ xuống dòng, hoặc đặt ở fact grain đơn.

## 8. Checklist

- [ ] Grain của mỗi fact viết thành một câu và được ép bằng unique.
- [ ] Mỗi measure được gắn nhãn additive/semi/non-additive.
- [ ] Mỗi cột dimension được gắn SCD type.
- [ ] Nạp chạy lại được; có đường xử lý dữ liệu muộn.
- [ ] Không có truy vấn join trực tiếp fact với fact; có test đối chiếu tổng.
- [ ] Đã kiểm tra bằng `EXPLAIN` rằng điều kiện thời gian tới được fact.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Grain, additivity, ba loại fact, drill-across, fact muộn, degenerate dimension | S1 |
| Danh mục SCD type 0–7 | S2 |
| Type 2: row mới, surrogate key, ba cột bổ sung | S3 |
| Hub, link, satellite | S4 |
| Inferred member (dòng tạm rồi ghi đè type 1), đổi type 2 lùi thời gian và chỉnh lại key của fact, bridge cho dimension nhiều giá trị | S1 |
| Bảng PIT (nguồn của hãng, thứ cấp) | S5 |
| `MERGE` báo lỗi khi tác động một row hai lần | S6 |
| Hash key của Data Vault 2.0 để nạp song song (bài chuyên gia, thứ cấp) | S7 |
| Join khoá hash chậm hơn khoá số nguyên | S8 |
| Mọi con số và hành vi lab | Chạy trên PostgreSQL 16.16 |

- **S1** — https://www.kimballgroup.com/wp-content/uploads/2013/08/2013.09-Kimball-Dimensional-Modeling-Techniques11.pdf
- **S2** — https://www.kimballgroup.com/data-warehouse-business-intelligence-resources/kimball-techniques/dimensional-modeling/
- **S3** — https://www.kimballgroup.com/data-warehouse-business-intelligence-resources/kimball-techniques/dimensional-modeling-techniques/type-2/
- **S4** — https://en.wikipedia.org/wiki/Data_vault_modeling (nguồn thứ cấp)
- **S5** — https://www.snowflake.com/en/blog/point-in-time-constructs-and-join-trees/ (bài của hãng, nguồn thứ cấp)
- **S6** — https://www.postgresql.org/docs/current/sql-merge.html
- **S7** — https://roelantvos.com/blog/?p=1063 (nguồn thứ cấp)
- **S8** — https://www.snowflake.com/en/blog/tips-for-optimizing-the-data-vault-architecture-on-snowflake/?lang=ar (bài của hãng, đo trên Snowflake)
- Đọc thêm, không có link mở được và không dùng làm dẫn chứng cho khẳng định nào: Kimball & Ross, *The Data Warehouse Toolkit*; Linstedt & Olschimke, *Building a Scalable Data Warehouse with Data Vault 2.0*.

> Lưu ý trung thực: phần Data Vault dựa trên nguồn thứ cấp (S4, S5, S7, S8). Chênh lệch tốc độ join khoá hash (S8) chưa được lab ở đây. Số đo thời gian là một lần chạy trên một máy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]] · [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON|DOC-01 MongoDB: mô hình tài liệu và BSON]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
