---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 75 min
tags: [database, database-mastery, relational, index, btree, postgresql, mysql, oracle, sqlserver, null, order-by, range-scan, composite-index, master-data, comparison]
aliases: [Index toàn tập, Thiết kế index, Index NULL, Index ORDER BY, Index range date, Index bảng 10 triệu hàng, Index nhiều cột]
---

# REL-X-10 — Index toàn tập: cơ chế, các loại index trên bốn engine và thiết kế theo bài toán

> **Bài này dành cho ai?** Bạn đã tạo index nhiều lần và muốn có một mô hình đủ chắc để **tự suy ra** index đúng cho một truy vấn bất kỳ, trên engine bất kỳ, thay vì nhớ quy tắc rời rạc. Bài đi từ cơ chế tới năm bài toán gặp hằng ngày: cột có `NULL`, truy vấn có `ORDER BY`, lọc theo khoảng ngày, bảng master data 10 triệu hàng, và truy vấn lọc nhiều field.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], nhóm so sánh chéo. Đây là bài **tổng hợp** của mạch Index: mỗi phần đều chỉ sang bài đào sâu riêng. Bài nền nên đọc trước: [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]].

> [!question] Đọc xong bạn trả lời được 10 câu này
> 1. Một lần tra index tốn những khoản gì, và khoản nào lớn nhất ở bảng 10 triệu hàng?
> 2. "B-tree index" trên PostgreSQL, MySQL, Oracle, SQL Server giống nhau ở đâu và khác nhau ở đâu?
> 3. `NULL` có nằm trong index không? Trên engine nào `IS NULL` không dùng được index?
> 4. Vì sao `ORDER BY x DESC NULLS LAST LIMIT 10` mất 2 giây trong khi `ORDER BY x DESC LIMIT 10` mất 0,03 ms trên cùng một index?
> 5. Truy vấn có cả lọc lẫn `ORDER BY ... LIMIT` thì cột nào đứng trước trong index?
> 6. Lọc 10% bảng theo khoảng ngày: vì sao cột `created_at` dùng index tốt còn `updated_at` thì không?
> 7. Bảng master data 10 triệu hàng nên có những index nào, tổng cỡ bao nhiêu so với bảng?
> 8. Hai index đơn có thay được một composite index không? Chênh nhau bao nhiêu lần?
> 9. Thêm một index làm chậm lệnh ghi bao nhiêu, đo được bằng gì?
> 10. Cùng một yêu cầu "chỉ index các hàng đang chờ xử lý" thì viết thế nào trên từng engine?

> [!summary] TL;DR (12 dòng)
> 1. Index B-tree là **danh sách đã sắp** kèm con trỏ tới hàng. Mọi thứ nó làm được đều suy từ một điều: các entry cần đọc có nằm **liền nhau** không.
> 2. Một lần tra trả ba khoản: đi xuống cây (gần như hằng số: 3 trang với 10 triệu khoá), quét lá trong biên, và **nhảy sang bảng** cho từng entry khớp. Khoản thứ ba thường lớn nhất.
> 3. Bốn engine cùng dùng B+tree nhưng khác ở chỗ **hàng nằm đâu** (heap hay clustered) và **entry nào được lưu** (`NULL`, index một phần), nên cùng một thiết kế cho kết quả khác nhau.
> 4. `NULL`: PostgreSQL xếp cuối (đổi được), MySQL và SQL Server xếp đầu, Oracle **không lưu** khoá toàn `NULL` trong B-tree. `UNIQUE` với `NULL` cũng khác: SQL Server chỉ cho một `NULL`.
> 5. Cột thưa (phần lớn `NULL`) hoặc giá trị hiếm: dùng index một phần. Trong lab: 6,6 MB so với 71 MB, và 240 kB so với 66 MB.
> 6. Thứ tự cột: **bằng → sort → khoảng**. Cột lọc đứng sau cột sort thì phải đi hết đoạn: 19 072 buffer so với 24.
> 7. `ORDER BY` chỉ được index trả sẵn khi chiều sắp **và vị trí `NULL`** khớp với index.
> 8. Khoảng ngày: viết nửa mở `>= a AND < b`, không bọc hàm quanh cột. Giá của range scan phụ thuộc **tương quan vật lý**: cùng 1 triệu hàng, 22 850 buffer so với 1 006 504.
> 9. Index không giúp khi phải lấy phần lớn bảng. Trên MySQL, đọc 94% bảng qua secondary index mất 19,3 s so với 3,8 s quét bảng.
> 10. Bảng 10 triệu hàng trong lab: heap 1 542 MB, 16 index cộng lại 2 214 MB. Index là dữ liệu, chiếm bộ nhớ thật.
> 11. Chèn 200 000 hàng: 1,5 s với 2 index, 13,6 s với 16 index. Mỗi index là một lần ghi ngẫu nhiên trên mỗi hàng.
> 12. Không mang quy tắc ngón tay cái qua engine khác. Đo số entry đọc và số trang mở, không dừng ở việc thấy tên index trong plan.

---

## 0. Ẩn dụ: tủ phiếu của thư viện

Thư viện có 10 triệu cuốn sách xếp trên kệ theo **thứ tự nhập kho**. Muốn tìm sách, bạn dùng tủ phiếu: mỗi phiếu ghi một thuộc tính (tên tác giả, năm xuất bản) và **vị trí kệ**. Phiếu được xếp theo thuộc tính đó.

- Tìm một tác giả: mở đúng ngăn, lấy vài phiếu, đi tới vài kệ. Nhanh.
- Tìm "mọi sách xuất bản từ 1990 tới 2020": phiếu thì nằm liền nhau, nhưng sách nằm rải khắp kho. Bạn đi bộ nhiều hơn là cứ dạo hết từng kệ.
- Tìm "20 cuốn mới nhập gần nhất của nhà xuất bản X": nếu tủ phiếu xếp theo (nhà xuất bản, ngày nhập), bạn rút 20 phiếu cuối của ngăn X và xong. Nếu tủ chỉ xếp theo nhà xuất bản, bạn phải rút hết phiếu của X rồi tự sắp.
- Sách chưa có năm xuất bản: có thư viện xếp phiếu đó ở cuối ngăn, có thư viện xếp ở đầu, có thư viện **không làm phiếu** cho nó.

Bốn tình huống này là bốn phần chính của bài: chi phí nhảy sang bảng, khoảng giá trị, thứ tự sắp, và `NULL`.

## 1. Phạm vi, phiên bản và dữ liệu lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên **PostgreSQL 16.16** và **MySQL 8.0.46** (gói Ubuntu 24.04; MySQL 8.0 đã hết hỗ trợ). Bản hiện hành mới hơn: PostgreSQL 19, MySQL 8.4 LTS trở lên. **Oracle và SQL Server không chạy được** trong môi trường này: mọi nội dung về hai engine là từ tài liệu hoặc từ các bài riêng của series.

**Ký hiệu:** `[Đ]` đo trong lab của bài · `[TL]` theo tài liệu chính thức hoặc bài trong series đã đối chiếu tài liệu · `◇` kiến thức nền chưa đối chiếu trong đợt này.

Bảng `kh` mô phỏng master data khách hàng, **10 000 000 hàng**, sinh trên PostgreSQL rồi nạp y nguyên vào MySQL qua CSV:

| Cột | Phân bố |
|---|---|
| `id` | khoá chính, tăng dần |
| `cif` | mã duy nhất 8 ký tự, **không** cùng thứ tự với `id` |
| `full_name` | họ (10 giá trị) + 10 ký tự ngẫu nhiên |
| `branch_id` | 500 chi nhánh, đều, khoảng 20 000 hàng mỗi chi nhánh |
| `segment` | 5 giá trị lệch: 60% · 25% · 10% · 3% · 2% |
| `status` | `ACTIVE` 94% · `DORMANT` 5% · `CLOSED` 0,9% · `PENDING` 0,1% (9 968 hàng) |
| `created_at` | tăng đều theo `id`, từ 2017 tới 2026 (cùng thứ tự vật lý với bảng) |
| `updated_at` | ngẫu nhiên trong cùng khoảng (không liên quan thứ tự vật lý) |
| `birth_date` | ngẫu nhiên, khoảng 20 000 ngày khác nhau |
| `closed_at` | `NULL` ở 99,1% hàng; chỉ hàng `CLOSED` có giá trị |
| `referrer_id` | `NULL` ở 97% hàng |
| `tax_code` | `NULL` ở 60% hàng, duy nhất khi có |
| `pad` | 40 ký tự độn |

Cấu hình: PostgreSQL `shared_buffers = 2GB`, `work_mem = 64MB`, `jit = off`, không parallel, **`random_page_cost = 1.1`** (giá trị thường đặt cho SSD; mặc định là 4, và mục 7.3 cho thấy nó đổi plan thế nào). MySQL `innodb_buffer_pool_size = 4GB`. Máy 2 vCPU. Mọi truy vấn chạy hai lần, lấy lần sau (cache ấm). Vì cấu hình hai engine khác nhau, **thời gian chỉ so trong cùng một engine**; số buffer, số entry và số hàng thì so được.

---

## 2. Mô hình tư duy: danh sách đã sắp và ba khoản phí

### 2.1 Cấu trúc, với con số thật ở 10 triệu hàng

![[Database-Mastery/assets/dbm-l1-08-bplus-tree.svg]]

B+tree là cây cân bằng mà mỗi nút là một trang đĩa. Trang nội bộ chỉ giữ khoá phân cách và con trỏ xuống dưới; trang lá giữ khoá kèm con trỏ tới hàng, và các lá nối với nhau thành danh sách hai chiều. Chi tiết cấu trúc, tách trang, deduplication nằm ở [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]]. Ở đây chỉ cần ba con số đo được trên index khoá chính của `kh` (kiểu `bigint`, PostgreSQL) `[Đ]`:

| Đại lượng | Giá trị đo |
|---|---|
| Số tầng | **3** (`bt_metap`: `level = 2`, tức gốc, một tầng nội bộ, tầng lá) |
| Trang nội bộ / trang lá | 103 / 28 962 (đo bằng `pgstatindex` khi bảng có 10,6 triệu hàng): dưới 0,4% số trang là trang nội bộ |
| Entry mỗi trang lá | khoảng 366, mật độ lá 90% |

Hệ số phân nhánh cỡ vài trăm là lý do chiều cao gần như không đổi: 3 tầng chứa được vài chục triệu khoá, thêm một tầng là lên hàng tỉ. Vì vậy **"bảng lớn thì index chậm" là sai** đối với phép tra một khoá: tra một `cif` trong 10 triệu hàng đọc **4 buffer** (3 trang index, 1 trang bảng), 0,03 ms `[Đ]`. Thứ tăng theo cỡ bảng là hai khoản còn lại.

### 2.2 Ba khoản phí, và khoản thứ tư

![[Database-Mastery/assets/dbm-rel-x-10-01-ba-khoan-phi.svg]]

1. **Đi xuống cây.** Từ gốc tới lá chứa điểm bắt đầu. Bằng chiều cao, coi như hằng số.
2. **Quét lá trong biên.** Đi dọc danh sách lá từ điểm bắt đầu tới điểm dừng. Tỷ lệ với số entry **nằm giữa hai biên**, không phải số hàng trả về. Đây là chỗ thứ tự cột quyết định: cùng trả 1 949 hàng, index `(branch_id, created_at)` đọc 11 buffer, index `(created_at, branch_id)` đọc 3 850 buffer `[Đ]` (mục 7.5).
3. **Nhảy sang bảng.** Mỗi entry khớp là một lần mở trang bảng để lấy các cột index không có. Các trang này thường nằm rải rác. 19 986 hàng của một chi nhánh nằm trên 19 052 trang heap khác nhau `[Đ]`: gần như mỗi hàng một trang.
4. **Sort**, nếu thứ tự index trả ra không phải thứ tự truy vấn cần. Khi đó `LIMIT` không cứu được: phải gom đủ rồi mới sắp.

Mọi kỹ thuật trong bài đều là cách cắt một trong bốn khoản này:

| Kỹ thuật | Cắt khoản nào |
|---|---|
| Thứ tự cột đúng (bằng trước, khoảng sau) | 2 |
| Covering index, index-only scan | 3 |
| Index trả sẵn thứ tự + `LIMIT` | 3 và 4 |
| Index một phần | 2, và chi phí ghi |
| Clustered index, bảng có tương quan vật lý | 3 (các trang cần mở nằm liền nhau) |
| Bitmap scan, MRR | 3 (sắp lại thứ tự mở trang để bớt ngẫu nhiên) |

### 2.3 Điều kiện làm biên và điều kiện chỉ để lọc

Một điều kiện trong `WHERE` có thể rơi vào một trong ba vai, từ rẻ tới đắt:

| Vai | Ý nghĩa | Tốn khoản nào |
|---|---|---|
| **Biên quét** (access predicate) | xác định điểm bắt đầu và điểm dừng trên danh sách lá | không tốn thêm |
| **Lọc trong index** | cột có trong index nhưng không thu hẹp được biên; kiểm trên từng entry | khoản 2 |
| **Lọc trên bảng** | cột không có trong index; phải mở hàng mới kiểm được | khoản 2 và 3 |

Plan in tên index không nói điều kiện của bạn đang ở vai nào. PostgreSQL in cả biên lẫn lọc-trong-index chung một dòng `Index Cond`; MySQL in `Using index condition` cho cả hai. Cách duy nhất chắc chắn là so **số entry đọc** với **số hàng trả**. Chi tiết về điều kiện nào làm biên được (SARGable), ép kiểu ngầm, `LIKE`, `OR`: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]].

### 2.4 Khi nào index thua quét cả bảng

Quét bảng đọc tuần tự mọi trang, mỗi trang chứa nhiều hàng. Tra qua index đọc ngẫu nhiên, tệ nhất là mỗi hàng một trang. Vì thế tồn tại một ngưỡng chọn lọc mà trên đó index chậm hơn. Ngưỡng này **không phải một con số cố định**; nó phụ thuộc số hàng mỗi trang và tương quan vật lý. Bảng `kh` có khoảng 51 hàng mỗi trang, và lab cho thấy `[Đ]`:

| Truy vấn | Tỷ lệ bảng | Qua index | Quét bảng |
|---|---|---|---|
| `status = 'PENDING'` (PostgreSQL) | 0,1% | 9 767 buffer, 11,8 ms | (không chọn) |
| `updated_at` một năm, ép Index Scan (PostgreSQL) | 10% | 1 006 504 buffer, 1 186 ms | 197 346 buffer, 912 ms |
| `updated_at` năm năm (PostgreSQL) | 50% | 5 024 449 buffer, 5,9 s | 197 346 buffer, 1,8 s |
| `status = 'ACTIVE'` lấy cột ngoài index (MySQL) | 94% | **19,3 s** | 3,8 s |

Với dữ liệu rải đều, index bắt đầu thua ở cỡ vài phần trăm tới mười phần trăm bảng. Với dữ liệu cùng thứ tự vật lý (mục 7.2), index vẫn thắng ở 10% và ngang ngửa ở 50%. Đừng nhớ con số; nhớ rằng phải đếm **số trang bảng phải mở**.

---

## 3. Khác biệt gốc: hàng nằm ở đâu

Cùng gọi là "B-tree index", nhưng con trỏ trong entry trỏ tới thứ khác nhau:

![[Database-Mastery/assets/dbm-rel-x-03-duong-tra-secondary.svg]]

| | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Bảng mặc định | heap `[TL]` | **clustered** theo khoá chính, không có lựa chọn khác `[TL]` | heap; IOT là tuỳ chọn `[TL]` | clustered index nếu có khoá chính; heap nếu không `[TL]` |
| Entry của secondary index trỏ tới | TID (trang, vị trí) `[TL]` | **giá trị khoá chính** `[TL]` | rowid `[TL]` | khoá clustered, hoặc RID nếu bảng là heap `[TL]` |
| Tra qua secondary index | index → 1 trang heap | index → **đi xuống cây clustered** | index → 1 block | index → đi xuống cây clustered (Key Lookup) |
| Quét khoảng theo khoá chính | index rồi nhảy heap | đọc thẳng lá của bảng, liền nhau | như PostgreSQL (trừ IOT) | như InnoDB |

Bảng này được đào sâu và đo ở [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh]]. Ba hệ quả cần mang theo trong suốt bài:

**(a) Cỡ index khác nhau vì thứ đi kèm mỗi entry khác nhau.** Cùng dữ liệu, cùng cột `[Đ]`:

| Index | PostgreSQL | MySQL | Vì sao lệch |
|---|---|---|---|
| Bảng (heap / clustered) | 1 542 MB | 1 345 MB | InnoDB lưu hàng ngay trong lá của khoá chính |
| Khoá chính `(id)` | 214 MB | 0 (chính là bảng) | |
| `(cif)` unique | 301 MB | 248 MB | |
| `(branch_id)` 500 giá trị | **66 MB** | **193 MB** | PostgreSQL gộp entry trùng khoá (deduplication); InnoDB mang 8 byte khoá chính trên từng entry |
| `(segment)` 5 giá trị | 66 MB | 171 MB | như trên |
| `(referrer_id)` 97% `NULL` | 71 MB | 163 MB | như trên; `NULL` vẫn chiếm entry |
| `(branch_id, created_at)` | 301 MB | 259 MB | gần như mọi khoá khác nhau, dedup không giúp |
| `(segment, birth_date)` | 68 MB | 204 MB | chỉ 100 000 tổ hợp khác nhau: dedup giúp |
| `(branch_id, birth_date)` | 188 MB | (không tạo) | 10 triệu tổ hợp gần như khác nhau hết |

Hai dòng cuối cho thấy deduplication của PostgreSQL ăn theo số **khoá đầy đủ** trùng nhau, không theo từng cột: cùng hai cột kiểu như nhau mà 68 MB so với 188 MB.

**(b) Trong InnoDB và bảng clustered của SQL Server, mọi secondary index đã ngầm chứa khoá chính.** Index `(branch_id)` thực chất là `(branch_id, id)`. Lab `[Đ]`:

```sql
SELECT * FROM kh WHERE branch_id = 42 ORDER BY id DESC LIMIT 20;
-- MySQL: Index lookup on kh using kh_br (branch_id=42) (reverse), 20 hàng, 0,56 ms, không filesort
```

PostgreSQL với cùng index `(branch_id)` không có thứ tự `id` nào để dựa vào ◇. Mặt trái: khoá chính dài (UUID dạng chuỗi, khoá ghép) làm **mọi** secondary index phình theo.

**(c) Đọc nhiều hàng qua secondary index đắt hơn trên bảng clustered.** Mỗi hàng là một lần đi xuống cây thay vì mở thẳng một trang. Vì vậy covering index (mục 9.4) có giá trị lớn hơn trên InnoDB, và MySQL có Multi-Range Read để sắp lại khoá chính trước khi tra ([[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]).

---

## 4. Các loại index: bốn engine có giống nhau không

Câu trả lời ngắn: **lõi giống, viền khác**. Cả bốn dùng B+tree làm index mặc định và cùng tuân theo thứ tự từ điển trên khoá nhiều cột. Khác nhau nằm ở (1) có những cấu trúc nào ngoài B-tree, (2) B-tree được phép "biến thể" tới đâu, (3) optimizer biết dùng index theo những cách nào.

### 4.1 Theo cấu trúc dữ liệu

| Cấu trúc | Trả lời tốt | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|---|
| **B+tree** | bằng, khoảng, tiền tố, thứ tự | mặc định `[Đ]` | mặc định `[Đ]` | mặc định `[TL]` | mặc định `[TL]` |
| **Hash** | chỉ phép bằng | `USING hash` `[TL]` | không có cho InnoDB; adaptive hash index là cơ chế nội bộ ◇ | hash cluster ◇ | chỉ trên bảng memory-optimized ◇ |
| **Bitmap lưu sẵn** | cột ít giá trị, kết hợp nhiều điều kiện, kho dữ liệu | không; chỉ dựng bitmap **lúc chạy** `[Đ]` | không | `CREATE BITMAP INDEX` `[TL]` | không ◇ |
| **Inverted** (từ → danh sách hàng) | "chứa phần tử", full-text, JSON | GIN `[TL]` | `FULLTEXT`, multi-valued index cho JSON ◇ | Oracle Text ◇ | full-text index ◇ |
| **Không gian** (R-tree và họ hàng) | chồng lấn, lân cận | GiST, SP-GiST `[TL]` | `SPATIAL` ◇ | Spatial index ◇ | spatial index ◇ |
| **Tóm tắt theo khối** (min/max từng dải trang) | bảng rất lớn, dữ liệu đến theo thứ tự | BRIN `[Đ]` | không | zone map trên một số nền tảng ◇ | loại bỏ rowgroup của columnstore ◇ |
| **Columnstore** | quét và tổng hợp trên ít cột | không trong lõi ◇ | không trong InnoDB ◇ | In-Memory column store `[TL]` | columnstore index `[TL]` |

Bài riêng cho từng engine: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore]].

Một điểm hay nhầm: **bitmap index của Oracle** và **bitmap scan của PostgreSQL** là hai thứ khác nhau. Oracle lưu bitmap trên đĩa, mỗi giá trị một bitmap, rất gọn cho cột ít giá trị nhưng một lệnh ghi khoá cả dải hàng, nên không hợp OLTP ghi đồng thời `[TL]`. PostgreSQL không lưu gì thêm: nó quét B-tree thường, dựng bitmap các trang cần đọc trong bộ nhớ, rồi mở trang theo thứ tự vật lý `[Đ]` (mục 9.2).

### 4.2 Các biến thể của B-tree

| Khả năng | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| **Index một phần** (chỉ hàng thoả điều kiện) | partial index `WHERE …` `[Đ]` | **không có** `[TL]` | không có cú pháp; giả lập bằng biểu thức trả `NULL` `[TL]` | filtered index `WHERE …` `[TL]` |
| **Index trên biểu thức** | `(lower(name))` `[Đ]` | functional key part `((expr))` `[Đ]`; hoặc generated column | function-based index `[TL]` | computed column rồi index ◇ |
| **Cột mang theo không thuộc khoá** | `INCLUDE (…)` `[Đ]` | không; thêm cột vào cuối khoá `[Đ]` | không; thêm cột vào khoá `[TL]` | `INCLUDE (…)` `[TL]` |
| **Cột giảm dần trong khoá** | `DESC`, kèm `NULLS FIRST/LAST` `[Đ]` | `DESC` từ 8.0 `[Đ]` | `DESC` ◇ | `DESC` ◇ |
| **`NULL` có trong index** | có `[Đ]` | có `[Đ]` | khoá toàn `NULL` **không** `[TL]` | có `[TL]` |
| **Thiếu cột dẫn đầu** | skip scan từ 18 `[TL]` | skip scan từ 8.0.13, điều kiện hẹp `[TL]` | index skip scan `[TL]` | không seek theo cột sau ◇ |
| **Gộp nhiều index đơn** | BitmapAnd / BitmapOr `[Đ]` | index merge: intersect, union, sort-union `[Đ]` | bitmap conversion ◇ | index intersection ◇ |
| **Ẩn index để thử xoá** | không có lệnh chính thức ◇ | `INVISIBLE` `[Đ]` | `INVISIBLE` `[TL]` | `DISABLE` (bỏ luôn dữ liệu index) ◇ |
| **Tạo index không chặn ghi** | `CREATE INDEX CONCURRENTLY` `[TL]` | online DDL `[TL]` | `ONLINE` `[TL]` | `ONLINE = ON` ◇ |

So sánh có đo cho skip scan, index một phần, covering, thống kê đa cột: [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine]]. Tạo index online trên từng engine: [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine]].

### 4.3 Rút ra điều gì

- **Mang theo được qua mọi engine:** thứ tự từ điển, quy tắc bằng → sort → khoảng, không bọc hàm quanh cột, đếm số trang bảng phải mở, chi phí ghi của mỗi index.
- **Phải nghĩ lại khi đổi engine:** chỗ đứng của `NULL` và nghĩa của `UNIQUE` với `NULL` (mục 5); index một phần (MySQL không có); `INCLUDE` (MySQL và Oracle không có); khoá chính có nằm sẵn trong secondary index không; engine có tự gộp index đơn không.

---

## 5. Bài toán 1: cột có NULL

![[Database-Mastery/assets/dbm-rel-x-10-02-null-trong-btree.svg]]

`NULL` chạm vào index ở bốn chỗ: có được lưu không, đứng ở đâu khi sắp, `UNIQUE` coi nó thế nào, và nó chiếm bao nhiêu chỗ.

### 5.1 NULL có nằm trong index không

| Engine | Lưu `NULL` trong B-tree | `x IS NULL` dùng index | Nguồn |
|---|---|---|---|
| PostgreSQL | có | có: `Index Cond: (x IS NULL)` | `[Đ]` |
| MySQL InnoDB | có | có: tra như một giá trị, `ref` với khoá `NULL` | `[Đ]` [S8] |
| SQL Server | có | có | `[TL]` [S14] |
| Oracle | **không**, nếu mọi cột khoá của hàng đều `NULL` | **không** với index một cột | `[TL]` [S12][S16] |

Câu "NULL không được index" lưu truyền khá rộng là phát biểu cẩu thả của một sự thật chỉ đúng với Oracle, và chỉ với khoá **toàn** `NULL` [S16]. Trên Oracle điều đó kéo theo:

- `WHERE x IS NULL` không dùng được index `(x)`.
- Optimizer không dùng index trên cột nullable để đếm số hàng của bảng, vì index có thể thiếu hàng [S13].
- Cách sửa quen thuộc: thêm một hằng vào cuối khoá, `CREATE INDEX … ON t (x, 0)`. Khi đó không hàng nào có khoá toàn `NULL`, mọi hàng đều có entry `[TL]`. Hoặc dùng bitmap index, loại này có lưu `NULL` [S12].
- Mặt lợi: muốn index chỉ một số ít hàng, viết biểu thức trả `NULL` cho các hàng không cần. Đó chính là cách Oracle giả lập index một phần (mục 5.4).

`IS NULL` và `IS NOT NULL` trong lab `[Đ]`:

| Truy vấn | PostgreSQL | MySQL |
|---|---|---|
| `count(*) … WHERE referrer_id IS NULL` (97%) | Index Only Scan, 8 175 buffer, 1 255 ms | Covering index lookup `referrer_id=NULL`, 2,4 s |
| `count(*) … WHERE referrer_id IS NOT NULL` (3%) | Index Only Scan, 62 ms | Covering range scan `NULL < referrer_id`, 70 ms |
| `referrer_id = 1234567` | 3 buffer, 0,007 ms | (không đo) |
| `SELECT * … WHERE closed_at IS NOT NULL AND branch_id = 42` | Bitmap trên `closed_at`: 89 874 entry, lọc còn 215, 98,6 ms | tra `branch_id`: 19 986 hàng, lọc còn 215, khoảng 58 ms |

Dòng cuối là chỗ đáng nhìn: hai engine chọn hai index khác nhau cho cùng câu, và **cả hai đều kém**, vì không index nào chứa cả hai điều kiện. `IS NOT NULL` trên cột 0,9% có giá trị là một điều kiện chọn lọc tốt, nhưng index đơn trên nó vẫn buộc mở 72 637 trang heap. Index đúng là `(branch_id) WHERE closed_at IS NOT NULL` trên PostgreSQL, hoặc `(branch_id, closed_at)` trên MySQL.

### 5.2 NULL đứng ở đâu khi sắp, và cái bẫy `NULLS LAST`

| Engine | Vị trí mặc định | Đổi được không |
|---|---|---|
| PostgreSQL | `ASC`: `NULL` cuối. `DESC`: `NULL` đầu. Tức `NULL` được coi là **lớn nhất** | có: `NULLS FIRST / LAST` cả trong `ORDER BY` lẫn khi tạo index [S1] |
| Oracle | như PostgreSQL ◇ | có `NULLS FIRST / LAST` trong `ORDER BY` ◇ |
| MySQL | `ASC`: `NULL` đầu. `DESC`: `NULL` cuối. Tức `NULL` **nhỏ nhất** [S9] | không có cú pháp `NULLS FIRST / LAST` |
| SQL Server | `NULL` nhỏ nhất ◇ | không có cú pháp `NULLS FIRST / LAST` ◇ |

Hệ quả trên PostgreSQL rất dễ dính. Index `(closed_at)` mặc định là `ASC NULLS LAST`. Quét ngược cho ra `DESC NULLS FIRST` [S1]. Câu hỏi nghiệp vụ "10 khách đóng tài khoản gần nhất" viết theo ba cách `[Đ]`:

```sql
-- (1) Nhanh, nhưng SAI nghiệp vụ: trả 10 hàng closed_at = NULL
SELECT id, closed_at FROM kh ORDER BY closed_at DESC LIMIT 10;
--   Index Scan Backward using kh_closed, 5 buffer, 0,03 ms

-- (2) Đúng nghiệp vụ, nhưng không khớp index: sort 10 triệu hàng
SELECT id, closed_at FROM kh ORDER BY closed_at DESC NULLS LAST LIMIT 10;
--   Seq Scan + top-N heapsort, 197 346 buffer, 2 014 ms

-- (3) Đúng và nhanh: loại NULL bằng điều kiện, để mặc định lo phần còn lại
SELECT id, closed_at FROM kh WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 10;
--   Index Scan Backward, Index Cond: (closed_at IS NOT NULL), 13 buffer, 0,02 ms

-- (4) Hoặc tạo index khớp đúng câu (2)
CREATE INDEX kh_closed_dnl ON kh (closed_at DESC NULLS LAST);
--   câu (2) thành Index Scan, 13 buffer, 0,03 ms
```

Câu (2) chậm hơn câu (3) khoảng **một trăm nghìn lần** trên cùng bảng, cùng index, cùng kết quả. Nhiều ORM và thư viện phân trang tự thêm `NULLS LAST` để "kết quả giống nhau trên mọi database"; đó là cách một thay đổi vô hại ở tầng ứng dụng biến mọi `ORDER BY` thành sort toàn bảng. Khai cột là `NOT NULL` cũng không tránh được (đo ở mục 12.3).

Cách (3) nên là mặc định: không cần index riêng, và nói thẳng ý định. Cách (4) dành cho khi thật sự muốn `NULL` có mặt trong kết quả nhưng nằm cuối.

Trên MySQL tình huống đảo lại. `ORDER BY closed_at DESC LIMIT 10` trả đúng 10 hàng có giá trị, 0,007 ms, vì `NULL` nằm ở đầu index `[Đ]`. Cái bẫy nằm ở chiều tăng:

```sql
SELECT id, closed_at FROM kh ORDER BY closed_at LIMIT 10;                 -- 10 hàng NULL, 0,01 ms
SELECT id, closed_at FROM kh WHERE closed_at IS NOT NULL
 ORDER BY closed_at LIMIT 10;                                            -- đúng, 0,07 ms, range (NULL < closed_at)
SELECT id, closed_at FROM kh ORDER BY closed_at IS NULL, closed_at LIMIT 10;
--   mẹo giả lập NULLS LAST: quét cả index 10 triệu entry + filesort, 2,1 s
```

Mẹo `ORDER BY x IS NULL, x` đúng về kết quả nhưng biểu thức `x IS NULL` không phải thứ tự của index nào. Trên MySQL, muốn giữ được index thì lọc `IS NOT NULL`, hoặc tạo functional index trên đúng biểu thức đó ◇.

### 5.3 UNIQUE và NULL: bốn engine, ba ngữ nghĩa

| Engine | Một cột `UNIQUE`, nhiều hàng `NULL` | Khoá ghép có `NULL` | Nguồn |
|---|---|---|---|
| PostgreSQL | được (mặc định `NULLS DISTINCT`) | `(1, NULL)` lặp lại được; từ bản 15 có `NULLS NOT DISTINCT` để cấm | `[Đ]` |
| MySQL | được | `(1, NULL)` lặp lại được | `[Đ]` |
| Oracle | được (hàng toàn `NULL` không vào index) | `(1, NULL)` lặp lại **bị cấm**: phần không `NULL` trùng nhau thì coi là trùng ◇ | [S12] |
| SQL Server | **chỉ một hàng `NULL`**: các `NULL` bị coi là trùng nhau | tổ hợp có `NULL` lặp lại cũng bị cấm | `[TL]` [S14] |

Lab PostgreSQL `[Đ]`: bảng `u(a, b)` với unique index thường nhận cả `(1,NULL),(1,NULL),(NULL,NULL),(NULL,NULL)`; thêm `NULLS NOT DISTINCT` thì báo `Key (a, b)=(1, null) is duplicated`. MySQL với `UNIQUE KEY (a, b)` cũng nhận `(1,NULL)` hai lần `[Đ]`.

Đây là một trong những lỗi âm thầm nhất khi chuyển engine: ràng buộc "mã số thuế duy nhất nếu có" chạy đúng trên PostgreSQL và MySQL, sang SQL Server thì hàng thứ hai không có mã số thuế bị từ chối. Cách viết có chủ ý trên từng engine:

```sql
-- PostgreSQL: mặc định đã đúng ý; có thể viết rõ hơn bằng partial unique index
CREATE UNIQUE INDEX kh_tax ON kh (tax_code) WHERE tax_code IS NOT NULL;
-- SQL Server: bắt buộc dùng filtered unique index [S15]
CREATE UNIQUE INDEX kh_tax ON kh (tax_code) WHERE tax_code IS NOT NULL;
-- MySQL: UNIQUE thường đã cho nhiều NULL
-- Oracle: UNIQUE thường đã cho nhiều NULL trên một cột
```

Chiều ngược lại cũng có bẫy: "mỗi khách chỉ một địa chỉ mặc định" hay viết thành `UNIQUE (customer_id, is_default)` với `is_default` là `NULL` cho các hàng không mặc định. Trên Oracle và SQL Server ràng buộc này có nghĩa khác hẳn. Ngữ nghĩa `NULL` rộng hơn (so sánh, chuỗi rỗng của Oracle): [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation]].

### 5.4 Cột thưa: đừng index phần không ai hỏi

Cột `referrer_id` có giá trị ở 3% hàng, `closed_at` ở 0,9%. Truy vấn thật gần như luôn hỏi về phần **có** giá trị. Index đầy đủ vẫn lưu một entry cho từng hàng `NULL` `[Đ]`:

| Index | Đầy đủ (PostgreSQL) | Một phần `WHERE … IS NOT NULL` | MySQL (đầy đủ) |
|---|---|---|---|
| `(referrer_id)` | 71 MB | **6,6 MB** | 163 MB |
| `(closed_at)` | 67 MB | **2,0 MB** | (không đo cỡ) |

PostgreSQL đã nén phần `NULL` khá tốt nhờ deduplication (9,7 triệu entry `NULL` trong khoảng 64 MB), nhưng index một phần vẫn nhỏ hơn mười lần, và quan trọng hơn: **lệnh chèn một hàng có `referrer_id` là `NULL` không chạm vào index đó**. Trên MySQL không có lựa chọn này, nên cột thưa trả đủ 163 MB và đủ chi phí ghi.

| Engine | Cách chỉ index phần có giá trị |
|---|---|
| PostgreSQL | `CREATE INDEX … ON kh (referrer_id) WHERE referrer_id IS NOT NULL` `[Đ]` |
| SQL Server | filtered index, cú pháp tương tự; tài liệu nêu đúng tình huống "cột phần lớn `NULL`" [S15] |
| Oracle | index thường đã tự bỏ hàng `NULL` (một cột) `[TL]`; với điều kiện khác thì dùng `CASE WHEN … THEN x END` |
| MySQL | không có. Lựa chọn: chấp nhận index đầy đủ, hoặc tách cột thưa sang bảng phụ chỉ chứa hàng có giá trị ◇ |

Điều kiện để index một phần được dùng: optimizer phải **chứng minh được** truy vấn chỉ cần các hàng trong index. `WHERE referrer_id = 5` hiển nhiên kéo theo `IS NOT NULL`. Nhưng câu có tham số `status = $1` thì không chắc dùng được partial index `WHERE status = 'PENDING'` khi plan phải đúng cho mọi giá trị; REL-X-06 mục 3.4 đo được PostgreSQL bỏ partial index dưới `force_generic_plan`.

### 5.5 NULL và điều kiện viết sai

- `x = NULL` không bao giờ đúng; phải viết `IS NULL` [S9].
- `COALESCE(x, '') = 'A'` hay `IFNULL(x, 0) = 5` là bọc hàm quanh cột: mất biên quét. Viết `x = 'A'`.
- `x <> 'A'` không trả hàng `NULL`. Nếu muốn cả `NULL`, phải thêm `OR x IS NULL`, và `OR` lại là chuyện của index ([[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] mục 5).
- `NOT IN (subquery)` mà subquery có một `NULL` thì trả rỗng: [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia]].

---

## 6. Bài toán 2: truy vấn có ORDER BY

Index B-tree trả entry theo thứ tự khoá. Nếu thứ tự đó trùng với `ORDER BY`, hai việc tốt xảy ra cùng lúc: **không cần sort**, và với `LIMIT n` thì **dừng sau n hàng**. Trong bốn cấu trúc ở mục 4.1, chỉ B-tree trả được dữ liệu đã sắp [S1].

### 6.1 Lọc bằng rồi sắp: cột sort đứng ngay sau cột bằng

```sql
SELECT * FROM kh WHERE branch_id = 42 ORDER BY created_at DESC LIMIT 20;
```

| Index | PostgreSQL `[Đ]` | MySQL `[Đ]` |
|---|---|---|
| `(branch_id)` | Bitmap Heap Scan 19 986 hàng → top-N sort; **19 072 buffer, 28,8 ms** | lookup 19 986 hàng → filesort; khoảng 68–87 ms |
| `(branch_id, created_at)` | Index Scan Backward; **22 buffer, 0,024 ms** | lookup (reverse), 20 hàng; 1–4 ms |

Cùng trả 20 hàng. Index thứ nhất tìm đúng chi nhánh nhưng phải lấy **toàn bộ** 19 986 hàng của nó ra rồi mới biết 20 hàng nào mới nhất. Index thứ hai cố định `branch_id` bằng một giá trị, nên bên trong đoạn đó các entry đã sắp theo `created_at`: đọc 20 entry cuối là xong. Chênh nhau gần ba bậc về số trang mở.

Điểm tinh tế: một phép **bằng** trên cột dẫn đầu làm cột đó "biến mất" khỏi bài toán sắp. `IN` với nhiều giá trị và phép khoảng thì không (mục 6.3).

### 6.2 Cột lọc đứng sau cột sort: cái bẫy của giá trị hiếm

![[Database-Mastery/assets/dbm-rel-x-10-04-bang-truoc-sort-sau.svg]]

Thêm một điều kiện vào câu trên, giữ nguyên index `(branch_id, created_at)`:

| Điều kiện thêm | Hàng khớp trong chi nhánh | PostgreSQL `[Đ]` | MySQL `[Đ]` |
|---|---|---|---|
| `status = 'ACTIVE'` (94%) | khoảng 18 800 | 23 buffer, 0,018 ms: loại 1 hàng là đủ 20 | (không đo) |
| `status = 'PENDING'` (0,1%) | 19 | **19 072 buffer, 23,8 ms** | đọc ngược 19 986 entry, lọc còn 19; khoảng 60 ms |

Cùng một index, cùng dạng câu, chênh nhau nghìn lần chỉ vì **giá trị tham số**. Với `ACTIVE`, gần như entry nào cũng khớp, nên đi 21 bước là đủ 20 hàng. Với `PENDING`, phải đi hết chi nhánh mới gom được 19 hàng, và mỗi bước là một lần mở trang bảng để xem `status`.

Đây là loại lỗi qua được mọi vòng test: dữ liệu test thường toàn giá trị phổ biến. Index đúng đưa cả hai cột bằng lên trước:

```sql
CREATE INDEX kh_br_st_cre ON kh (branch_id, status, created_at);
-- PENDING: PostgreSQL 24 buffer, 0,026 ms · MySQL lookup (branch_id=42, status='PENDING') (reverse), 19 hàng
```

Quy tắc: **mọi cột có phép bằng đứng trước, rồi cột sort, rồi cột khoảng.** Chi tiết về lý do, và về việc "cột chọn lọc nhất đứng đầu" không phải quy tắc: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]].

### 6.3 IN, khoảng, và trộn chiều

**`IN` nhiều giá trị trên cột đứng trước cột sort.** Mỗi giá trị là một đoạn đã sắp riêng; gộp lại thì không còn sắp:

```sql
SELECT * FROM kh WHERE branch_id = 42 AND status IN ('PENDING','CLOSED')
 ORDER BY created_at DESC LIMIT 20;
-- trên (branch_id, status, created_at):
-- PostgreSQL: Index Scan 234 hàng → Sort, 242 buffer, 0,22 ms
-- MySQL: range scan 234 hàng → filesort, khoảng 1,5–5 ms
```

Ở đây vô hại vì chỉ 234 hàng. Khi mỗi giá trị trong `IN` khớp hàng trăm nghìn hàng thì thành vấn đề, và cách sửa là `UNION ALL` từng nhánh có `LIMIT` riêng (đo ở QO-02 mục 3.1).

**Trộn chiều sắp.** `ORDER BY branch_id ASC, created_at DESC` không phải chiều thuận cũng không phải chiều ngược của `(branch_id, created_at)` `[Đ]`:

| | PostgreSQL 16.16 | MySQL 8.0.46 |
|---|---|---|
| Không có index khớp chiều | `Incremental Sort` (đã sắp sẵn theo `branch_id`, chỉ sắp trong nhóm): 18 973 buffer, 22 ms | quét cả index + filesort **10 triệu** entry: 2,9–4,1 s |
| Có `(branch_id ASC, created_at DESC)` | (không đo; xem QO-02) | Covering index scan, 20 entry, 0,01 ms |

Trên MySQL, lab dùng `ALTER TABLE … ALTER INDEX … INVISIBLE` để tắt index giảm dần rồi chạy lại: đó cũng là cách thử trước khi xoá một index.

**Sắp theo cột khác với cột khoảng.** `WHERE created_at >= X ORDER BY full_name`: sau một điều kiện khoảng, thứ tự của cột kế tiếp chỉ đúng **bên trong từng giá trị** của cột khoảng, nên không index nào vừa thu hẹp theo ngày vừa trả sẵn thứ tự tên. Phải chọn một: index theo ngày rồi sort (tốt khi khoảng hẹp), hoặc index theo tên rồi lọc ngày (tốt khi khoảng rộng và `LIMIT` nhỏ).

### 6.4 Sắp toàn cục với bộ lọc hiếm, không có cột bằng dẫn đầu

```sql
SELECT * FROM kh WHERE status = 'PENDING' ORDER BY created_at DESC LIMIT 20;
```

Không có `branch_id`. Kết quả `[Đ]`:

| Engine và index có sẵn | Plan | Kết quả |
|---|---|---|
| PostgreSQL, có `(branch_id, status, created_at)` | Index Scan trên index đó với `Index Cond: status = 'PENDING'` (cột thứ hai, không có biên) rồi sort | 59 233 buffer, 194 ms |
| PostgreSQL, partial `(created_at) WHERE status = 'PENDING'` | Index Scan Backward | **22 buffer, 0,07 ms**; index 240 kB |
| MySQL, có `(status)` và `(created_at)` | quét ngược `(created_at)`, lọc `status`: đọc 24 727 entry để ra 20 hàng | khoảng 56–65 ms |

MySQL ở đây đánh cược rằng hàng `PENDING` rải đều theo thời gian, nên đi ngược index thời gian sẽ sớm gặp đủ 20 hàng. Lần này cược đúng (24 727 bước cho 20 hàng, khớp với tỷ lệ 0,1%). Khi hàng khớp dồn về một đầu thời gian, cùng plan đó quét gần hết index: đây là "bẫy `ORDER BY` + `LIMIT`", đo kỹ ở QO-02 mục 6.4. Trên MySQL, index chắc chắn cho câu này là `(status, created_at)`.

### 6.5 Phân trang

`OFFSET` là trường hợp riêng của "đi qua nhiều entry để trả ít hàng" `[Đ]`:

| | PostgreSQL | MySQL |
|---|---|---|
| `ORDER BY id LIMIT 20 OFFSET 5000000` | 113 738 buffer, 752 ms | 2,6–3,4 s |
| `WHERE id > 5000000 ORDER BY id LIMIT 20` (keyset) | 5 buffer, 0,017 ms | 0,18 ms |

Keyset biến "bỏ qua 5 triệu hàng" thành một điều kiện làm biên quét. Con trỏ ghép nhiều cột, trang trước, tổng số trang: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination]].

### 6.6 Khác nhau giữa các engine về sắp xếp

| | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Quét ngược index cho `DESC` | có `[Đ]` | có `[Đ]` | có ◇ | có ◇ |
| Sắp một phần khi index chỉ khớp tiền tố | `Incremental Sort` `[Đ]` | không thấy trong lab `[Đ]` | tài liệu không mô tả sắp một phần; plan dùng `SORT ORDER BY` (`STOPKEY` cho top-N) ◇ | tài liệu không mô tả sắp một phần; plan dùng toán tử `Sort` `[TL]` [S17] (`Top N Sort` ◇) |
| Phải khớp vị trí `NULL` | có (mục 5.2) `[Đ]` | không có khái niệm | có, và không chỉnh được trong index: B-tree mặc định `ASC NULLS LAST` / ngược `DESC NULLS FIRST` (hàng toàn `NULL` không nằm trong B-tree); `CREATE INDEX` không hỗ trợ `NULLS FIRST/LAST` `[TL]` [S12][S18] | không có khái niệm |
| Secondary index tự sắp theo khoá chính ở cuối | không ◇ | có `[Đ]` | không ◇ | có, trên bảng clustered ◇ |

---

## 7. Bài toán 3: lọc theo khoảng ngày

### 7.1 Viết điều kiện: nửa mở, không bọc hàm

Ba cách viết "trong ngày 15/3/2024", cùng kết quả 2 743 hàng `[Đ]`:

| Cách viết | PostgreSQL | MySQL |
|---|---|---|
| `created_at >= '2024-03-15' AND created_at < '2024-03-16'` | Index Scan, 67 buffer, **0,8 ms** | range scan, khoảng 5 ms |
| `created_at::date = '2024-03-15'` / `DATE(created_at) = '2024-03-15'` | Seq Scan, 197 346 buffer, **787 ms** | Table scan, **2,7–3,0 s** |
| `date_trunc('month', created_at) = '2024-03-01'` (cả tháng) | Seq Scan, 1 159 ms | (không đo) |

Hàm bọc quanh cột biến giá trị đã sắp trong index thành một giá trị khác mà index không biết thứ tự. Cách viết nửa mở `[a, b)` có ba ưu điểm: dùng được index, không phụ thuộc độ chính xác của kiểu thời gian (không cần `23:59:59.999`), và hai khoảng liền nhau không trùng cũng không hở.

`BETWEEN a AND b` lấy cả hai đầu. Với cột có giờ, `BETWEEN '2024-03-15' AND '2024-03-16'` lấy thêm đúng thời điểm 00:00:00 ngày 16; với cột kiểu `DATE` thuần thì lấy cả ngày 16. Thói quen an toàn là luôn viết nửa mở.

Khi **không sửa được câu truy vấn** (do ORM hoặc phần mềm đóng gói sinh ra), tạo index trên đúng biểu thức `[Đ]`:

```sql
-- MySQL 8.0: functional key part
ALTER TABLE kh ADD INDEX kh_cre_date ((CAST(created_at AS DATE)));
-- WHERE DATE(created_at) = '2024-03-15' → Index lookup using kh_cre_date, 2 743 hàng, khoảng 2,5 ms (từ 2,7 s)
```

Trong lab, cả `CAST(created_at AS DATE)` lẫn `DATE(created_at)` đều khớp index này. PostgreSQL có expression index `((created_at::date))` cho `timestamp` không múi giờ; với `timestamptz` phép ép sang ngày phụ thuộc múi giờ phiên nên không tạo index trực tiếp được ◇. Oracle dùng function-based index trên `TRUNC(created_at)` `[TL]`. Nhưng index biểu thức là **thêm một index**, với đủ chi phí ghi; sửa câu truy vấn vẫn là cách rẻ nhất.

### 7.2 Cùng số hàng, giá khác nhau hàng chục lần: tương quan vật lý

![[Database-Mastery/assets/dbm-rel-x-10-03-tuong-quan-vat-ly.svg]]

`created_at` và `updated_at` có cùng kiểu, cùng khoảng giá trị, index cùng cấu trúc. Khác biệt duy nhất: hàng được chèn theo thứ tự `created_at`, nên hai entry kề nhau trong index `(created_at)` trỏ tới hai hàng kề nhau trên đĩa. `pg_stats.correlation` ghi lại điều này: 1 cho `created_at`, −0,005 cho `updated_at` `[Đ]`.

PostgreSQL, `SELECT sum(length(pad)) … WHERE <cột> >= a AND <cột> < b` `[Đ]`:

| Khoảng | Số hàng | `created_at` (correlation 1) | `updated_at` (correlation ≈ 0) |
|---|---|---|---|
| 1 ngày | 2 743 | Index Scan · 67 buffer · 0,8 ms | Index Scan · 2 758 buffer · 2,8 ms |
| 1 tháng | 85 000 | Index Scan · 1 931 buffer · 24 ms | Bitmap Heap Scan · 69 519 buffer · 107 ms |
| 3 tháng | 250 000 | (không đo) | Bitmap Heap Scan · 143 348 buffer · 247 ms |
| 1 năm (10%) | 1 004 000 | Index Scan · 22 850 buffer · 289 ms | Bitmap Heap Scan · 198 853 buffer · 592 ms |
| 5 năm (50%) | 5 011 000 | Index Scan · 113 999 buffer · 1 398 ms | Index Scan · **5 024 449 buffer · 5 905 ms** |

Đọc bảng này theo ba ý:

1. **Số buffer của `updated_at` xấp xỉ số hàng** (2 758 cho 2 743 hàng): mỗi hàng một trang. Của `created_at` thì xấp xỉ số hàng chia 44.
2. **Planner đổi chiến lược theo số hàng.** Ít hàng: Index Scan. Nhiều hơn: Bitmap Heap Scan, tức gom hết TID, sắp theo số trang, rồi mở mỗi trang một lần. Một năm của `updated_at` chạm 196 444 trên 197 346 trang heap: bitmap scan lúc này thực chất là quét cả bảng kèm thêm chi phí đọc index.
3. **Ép Index Scan cho một năm `updated_at`**: 1 006 504 buffer, 1 186 ms, so với 912 ms nếu quét thẳng bảng. Index có đó, dùng được, và làm chậm đi.

MySQL cho cùng bức tranh, qua một cơ chế khác `[Đ]`:

| Khoảng | `created_at` | `updated_at` |
|---|---|---|
| 1 ngày | khoảng 5 ms | 16–23 ms |
| 1 tháng | khoảng 92–101 ms | 414–474 ms |
| 3 tháng | (không đo) | 1,5–2,0 s |
| 1 năm | khoảng 1,2 s | 2,5–5,5 s qua index (optimizer chọn); table scan 2,7–2,8 s |
| 5 năm | (không đo) | optimizer chuyển sang table scan, 3,5 s |

Trong InnoDB bảng sắp theo `id`, và `created_at` tăng theo `id`, nên các lần tra khoá chính sau khi đọc index `(created_at)` rơi vào các trang liền nhau. Với `updated_at`, mỗi entry là một lần đi xuống cây clustered ở một chỗ khác. Ở mức một năm, đi qua index không còn nhanh hơn quét bảng, mà optimizer vẫn chọn index.

Oracle gọi đại lượng này là **clustering factor** và đưa thẳng vào công thức cost của index range scan: [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]].

Bài học thiết kế: **cột ngày nào là cột chèn** (ngày tạo, ngày giao dịch trên bảng chỉ chèn) thì range scan rất rẻ. Cột ngày bị cập nhật ngẫu nhiên (`updated_at`, `last_login_at`) thì chỉ đáng index cho khoảng **hẹp**, và báo cáo theo khoảng rộng trên cột đó nên chấp nhận quét bảng, hoặc đưa sang hệ phân tích.

### 7.3 Khi cost model nói khác thực tế

Dòng "5 năm `updated_at`" ở trên là một plan **sai**: Index Scan 5,9 s trong khi Seq Scan cho cùng câu chỉ mất 1,8 s `[Đ]`. Planner chọn nó vì lab đặt `random_page_cost = 1.1`: với giá đọc ngẫu nhiên gần bằng đọc tuần tự, cost ước tính của Index Scan (331 464) thấp hơn Seq Scan (347 346). Đặt lại `random_page_cost = 4` thì planner chọn Seq Scan, 1,8 s `[Đ]`.

`random_page_cost = 1.1` là khuyến nghị phổ biến cho SSD, và với đa số truy vấn OLTP nó đúng hướng. Nhưng cost model chỉ tính **I/O**, trong khi ở đây toàn bộ dữ liệu đã nằm trong bộ đệm và thứ tốn là **CPU cho 5 triệu lần tìm trang trong buffer pool**. Không có giá trị nào của tham số này đúng cho mọi truy vấn. Điều cần nhớ là khi một range scan rộng chậm bất thường, nhìn `Buffers`: nếu nó lớn gấp nhiều lần số trang của bảng thì plan đang đọc lại cùng các trang hết lần này tới lần khác.

### 7.4 BRIN: index 72 kB cho cột ngày chèn

Khi cột cùng thứ tự với bảng, không cần lưu từng khoá. BRIN chỉ lưu min và max của cột cho từng dải 128 trang `[TL]`:

| Index trên `created_at` | Cỡ | 1 ngày | 1 tháng |
|---|---|---|---|
| B-tree | 214 MB | 67 buffer, 0,8 ms | 1 931 buffer, 24 ms |
| BRIN | **72 kB** | 138 buffer, 1,3 ms | 1 802 buffer, 24 ms |

Nhỏ hơn ba nghìn lần, tốc độ range scan tương đương `[Đ]`. Đổi lại BRIN không tra điểm nhanh được, không trả thứ tự, không làm unique. Và nó **vô dụng trên cột không tương quan**: BRIN trên `updated_at` cũng 72 kB, nhưng mọi dải trang đều có min và max trải gần hết khoảng thời gian, nên truy vấn một ngày phải đọc cả 197 346 trang heap, 1,1 s `[Đ]`. Chi tiết: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]].

Các engine khác không có BRIN. Thứ thay thế là **partition theo thời gian**: loại bỏ cả partition trước khi đụng tới index, và xoá dữ liệu cũ bằng cách bỏ partition. Xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]], [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window]].

### 7.5 Khoảng ngày cộng với điều kiện bằng

```sql
SELECT count(*) FROM kh
WHERE branch_id = 42 AND created_at >= '2024-01-01' AND created_at < '2025-01-01';   -- 1 949 hàng
```

| Index | PostgreSQL `[Đ]` | MySQL `[Đ]` |
|---|---|---|
| `(branch_id, created_at)` | Index Only Scan, **11 buffer**, 0,47 ms | covering range scan, 1 949 entry, 0,8 ms |
| `(created_at, branch_id)` | Index Only Scan, **3 850 buffer**, 20,7 ms | (không đo) |

Với `(created_at, branch_id)`, biên quét là cả năm 2024 của **mọi** chi nhánh: một triệu entry, kiểm `branch_id` trên từng entry. Plan in cả hai điều kiện trong `Index Cond` ở cả hai index, nên nhìn plan không phân biệt được; chỉ số buffer tố cáo. Khoảng càng rộng, khoảng cách càng lớn.

Chỉ **một** cột khoảng thu hẹp được biên. `WHERE created_at >= … AND birth_date >= …` trên `(created_at, birth_date)`: `birth_date` chỉ là bộ lọc trong index. Hai khoảng độc lập là bài toán hai chiều; B-tree một chiều không giải gọn được (PostgreSQL có GiST cho kiểu range, hoặc gộp hai index đơn bằng bitmap).

---

## 8. Bài toán 4: bảng master data 10 triệu hàng

Master data (khách hàng, sản phẩm, tài khoản, danh mục) có tính chất riêng: **đọc nhiều hơn ghi rất nhiều**, được tra theo mã từ mọi nơi, được lọc theo vài thuộc tính ít giá trị, được tìm theo tên, và được liệt kê có phân trang. 10 triệu hàng là cỡ mà mọi lựa chọn sai bắt đầu hiện thành giây.

### 8.1 Tra theo mã: unique index, chi phí không đổi

`cif` duy nhất, không cùng thứ tự với khoá chính. Tra một mã: **4 buffer, 0,03 ms** trên PostgreSQL; `const` trên MySQL (optimizer đọc hàng ngay trong lúc lập plan) `[Đ]`. Con số này gần như không đổi nếu bảng lên 100 triệu hàng (mục 2.1).

Ba lưu ý:

- **Khai `UNIQUE` khi dữ liệu là duy nhất.** Ngoài toàn vẹn, optimizer biết phép bằng trên nó trả tối đa một hàng, nên ước lượng join chính xác hơn ◇.
- **Kiểu của tham số phải khớp kiểu cột.** `cif` là chuỗi; truyền số vào thì MySQL so như số và bỏ index. Đo ở QO-01 mục 3.
- **Trên InnoDB**, tra qua `cif` là hai lần đi xuống cây: index `cif` rồi clustered index. Nếu `cif` mới là khoá được tra nhiều nhất và không đổi, cân nhắc dùng chính nó làm khoá chính, đổi lại mọi secondary index mang theo `cif` thay vì `id` ([[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh]]).

### 8.2 Cột ít giá trị: index thường gần như vô ích, index một phần thì không

`status` có 4 giá trị, lệch mạnh `[Đ]`:

| Truy vấn | PostgreSQL | MySQL |
|---|---|---|
| `count(*) WHERE status = 'ACTIVE'` (94%) | Index Only Scan `(status)`, 7 922 buffer, 1,1 s | Covering index lookup, 2,2 s |
| `sum(length(pad)) WHERE status = 'ACTIVE'` | **Seq Scan**, 2,6 s (planner bỏ index) | **Index lookup, 19,3 s**; ép bỏ index: table scan 3,8–4,1 s |
| `sum(length(pad)) WHERE status = 'PENDING'` (0,1%) | Index Scan, 9 767 buffer, 11,8 ms (planner dùng partial index ở bảng dưới) | Index lookup trên `(status)`, 27–33 ms |

Index `(status)` chỉ có ích cho giá trị **hiếm**. Với giá trị chiếm 94%, PostgreSQL bỏ qua nó; MySQL thì dùng và chậm đi năm lần. `EXPLAIN` của MySQL cho thấy nguyên do: ước lượng `rows = 4 961 132`, tức đúng một nửa bảng, trong khi thực tế là 9,4 triệu `[Đ]`. Hiện tượng này được phân tích ở REL-X-06 mục 4.1; histogram trên cột (`ANALYZE TABLE … UPDATE HISTOGRAM`) là cách sửa ước lượng ◇.

Giải pháp đúng là chỉ index phần hiếm:

| | Cỡ | Phục vụ |
|---|---|---|
| `(status)` đầy đủ, PostgreSQL | 66 MB | giá trị hiếm; giá trị phổ biến bị bỏ qua |
| `(status)` đầy đủ, MySQL | 227 MB | như trên, kèm rủi ro chọn nhầm |
| `(created_at) WHERE status = 'PENDING'`, PostgreSQL | **240 kB** | "hàng chờ xử lý, mới nhất trước": 22 buffer, 0,07 ms |

Index một phần còn có một lợi ích ít người tính: 99,9% lệnh chèn và cập nhật **không đụng** tới nó.

### 8.3 Tìm theo tên: collation quyết định index có dùng được không

`full_name LIKE 'Nguyen a1b%'` trả 224 hàng `[Đ]`:

| Cách | PostgreSQL (database collation `C.UTF-8`) | MySQL (`utf8mb4_0900_ai_ci`) |
|---|---|---|
| Index thường trên `(full_name)` | **Seq Scan, 673 ms**: index không được dùng | range scan, 224 hàng, **0,7 ms**, kể cả khi gõ chữ thường `'nguyen a1b%'` |
| Index với `text_pattern_ops` | Index Scan, 229 buffer, 0,15 ms | (không cần) |
| `lower(full_name) LIKE 'nguyen a1b%'`, không có index biểu thức | Seq Scan, 2 651 ms | (không cần) |
| Index `(lower(full_name) text_pattern_ops)` | Index Scan, 229 buffer, 0,36 ms | (không cần) |
| `ILIKE 'nguyen a1b%'` | Seq Scan, 4 136 ms | (không có `ILIKE`) |
| `LIKE '%a1b2%'` | Seq Scan, 1 047 ms | Table scan, 6,3–7,8 s |

Hai engine đi hai đường khác hẳn:

- **PostgreSQL**: `LIKE 'abc%'` chỉ biến thành khoảng `[abc, abd)` trên index thường khi collation của cột là `C` [S7]. Lab chạy với `C.UTF-8` và index thường **không** được dùng; phải khai `text_pattern_ops`. Tìm không phân biệt hoa thường cần index trên `lower(...)`, và câu truy vấn phải viết **đúng biểu thức đó**. `ILIKE` không dùng được B-tree.
- **MySQL**: collation mặc định `utf8mb4_0900_ai_ci` không phân biệt hoa thường lẫn dấu, và index thường phục vụ luôn `LIKE` tiền tố. Tiện, nhưng cũng có nghĩa `'Nguyen'` và `'Nguyễn'` được coi là bằng nhau trong mọi phép so, kể cả `UNIQUE` ([[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index]]).

`LIKE '%abc%'` (chứa ở giữa) không có biên quét trên B-tree ở engine nào. Cần cấu trúc khác: trigram với GIN trên PostgreSQL ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram]]), full-text index, hoặc một search engine.

### 8.4 Đếm và liệt kê

- `count(*)` cả bảng: PostgreSQL chọn Index Only Scan trên index nhỏ nhất (`(status)`, 8 448 buffer), 1,14 s; MySQL quét index nhỏ nhất (`(segment)`), khoảng 0,9–1,3 s `[Đ]`. **Không có cách đếm chính xác 10 triệu hàng trong vài mili giây** trên hai engine MVCC này; nếu màn hình cần tổng số, dùng số ước lượng hoặc bảng đếm riêng ◇.
- `count(*) WHERE branch_id = 42`: Index Only Scan, 86 buffer, 2,8 ms `[Đ]`. Trên PostgreSQL điều này cần bảng đã `VACUUM` (visibility map); trên bảng ghi nhiều, "index only" vẫn phải mở heap: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]].
- Liệt kê có phân trang: keyset thay `OFFSET` (mục 6.5).

### 8.5 Ngân sách: index là dữ liệu

Tổng cỡ trong lab khi bảng mang đủ 16 index của các thí nghiệm `[Đ]`:

| | PostgreSQL |
|---|---|
| Heap | 1 542 MB |
| 16 index | **2 214 MB** |

Index cộng lại lớn hơn bảng 1,4 lần. Chúng cạnh tranh cùng bộ đệm với dữ liệu, cùng được backup, cùng được replicate. Một bộ index gọn cho bảng này, suy ra từ các truy vấn trong bài:

```sql
-- PostgreSQL
PRIMARY KEY (id)
UNIQUE (cif)
UNIQUE (tax_code) WHERE tax_code IS NOT NULL
(branch_id, status, created_at)                 -- danh sách theo chi nhánh, có/không lọc status
(created_at) WHERE status = 'PENDING'           -- hàng đợi xử lý
(lower(full_name) text_pattern_ops)             -- tìm theo tên
(referrer_id) WHERE referrer_id IS NOT NULL     -- cột thưa
-- created_at dải rộng: BRIN (created_at), hoặc partition theo năm
```

```sql
-- MySQL: không có index một phần, không có INCLUDE
PRIMARY KEY (id)
UNIQUE (cif)
UNIQUE (tax_code)                               -- đã cho nhiều NULL
(branch_id, status, created_at)
(status, created_at)                            -- thay cho partial index; trả đủ chi phí cho 99,9% hàng
(full_name)                                     -- collation _ci phục vụ luôn tìm không phân biệt hoa thường
(referrer_id)                                   -- 163 MB cho 3% hàng có giá trị
```

Chú ý `(branch_id, status, created_at)` **không** thay được `(branch_id, created_at)` cho câu "20 hàng mới nhất của chi nhánh, mọi status": thiếu phép bằng trên `status` thì `created_at` không còn sắp toàn cục trong chi nhánh. Nếu cả hai câu đều nóng thì cần cả hai index; nếu chỉ một câu nóng thì để câu kia chịu sort 20 000 hàng (khoảng 25 ms trong lab). Thiết kế index luôn là chọn truy vấn nào được ưu tiên.

### 8.6 Tạo index trên bảng 10 triệu hàng đang chạy

Thời gian tạo trong lab, một luồng, không tải khác `[Đ]`:

| Index | PostgreSQL | MySQL |
|---|---|---|
| `(branch_id)` | 6,6 s | 12,7 s |
| `(created_at)` | 3,1 s | 10,2 s |
| `(branch_id, created_at)` | 9,1 s | 14,0 s |
| `(branch_id, status, created_at)` | 16,9 s | 20,8 s |
| `(full_name)` | 19,6 s | 27,8 s |
| BRIN `(created_at)` | 1,3 s | không có |

`created_at` nhanh nhất vì dữ liệu vào đã gần như sắp sẵn. Chuỗi chậm hơn số vì so sánh đắt hơn.

Vấn đề thật không phải vài chục giây này mà là **khoá**. `CREATE INDEX` thường của PostgreSQL chặn ghi trên bảng suốt thời gian tạo; `CREATE INDEX CONCURRENTLY` không chặn nhưng chậm hơn, phải đợi các transaction cũ, và nếu thất bại để lại index `INVALID` phải xoá ◇. MySQL tạo secondary index theo kiểu online (cho ghi trong lúc tạo) nhưng vẫn cần metadata lock ngắn ở đầu và cuối, và một transaction dài đang mở sẽ làm lệnh DDL xếp hàng, kéo theo mọi truy vấn đến sau ◇. Chi tiết và số đo: [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung]], [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc]].

---

## 9. Bài toán 5: truy vấn lọc nhiều field

![[Database-Mastery/assets/dbm-rel-x-10-05-ban-do-chon-index.svg]]

### 9.1 Một composite index so với nhiều index đơn

```sql
SELECT sum(length(pad)) FROM kh
WHERE branch_id = 42 AND segment = 5 AND status = 'ACTIVE';     -- 381 hàng
```

| Index có sẵn | PostgreSQL `[Đ]` | MySQL `[Đ]` |
|---|---|---|
| Ba index đơn `(branch_id)`, `(segment)`, `(status)` | `BitmapAnd` của `branch_id` (19 986 entry) và `segment` (200 441 entry); 596 buffer, **22,8 ms** | `index_merge` intersect `(kh_br, kh_seg)`: 19 986 và 200 431 entry; **119 ms** |
| Composite `(branch_id, segment, status)` | Index Scan; 383 buffer, **0,40 ms** | Index lookup, 381 hàng; **0,8 ms** |

Cả hai engine **tự gộp** được index đơn, và cả hai đều bỏ qua `(status)` vì `ACTIVE` không chọn lọc. Nhưng gộp có nghĩa là đọc **toàn bộ** entry khớp của từng index (220 000 entry) để giữ lại 406. Composite index đi thẳng tới 381 entry. Chênh nhau 57 lần trên PostgreSQL, khoảng 150 lần trên MySQL.

Cùng mẫu với một phép bằng và một khoảng `[Đ]`:

```sql
WHERE segment = 5 AND birth_date >= '1990-03-01' AND birth_date < '1990-04-01'   -- 298 hàng
```

| | PostgreSQL | MySQL |
|---|---|---|
| Hai index đơn | `BitmapAnd` (15 590 và 200 441 entry); 485 buffer, 21,7 ms | chỉ dùng `(birth_date)`: 15 590 hàng, lọc `segment` còn 298; 53–57 ms |
| `(segment, birth_date)` | 301 buffer, 0,49 ms | range scan 298 entry; 0,8 ms |

Ở đây MySQL không gộp: thuật toán intersect của index merge đòi mỗi index được quét theo thứ tự khoá chính, điều mà một điều kiện khoảng trên secondary index không bảo đảm [S10]. PostgreSQL dùng bitmap nên gộp được cả khoảng.

Kết luận thực dụng: **index đơn gộp lại là lưới đỡ, composite index là đường nóng.** Chỉ dựa vào gộp khi tổ hợp cột không đoán trước được.

### 9.2 OR giữa hai cột

```sql
WHERE branch_id = 42 OR birth_date = '1990-03-01'      -- 20 512 hàng
```

PostgreSQL: `BitmapOr` hai index đơn, 19 544 buffer, 30 ms. MySQL: `index_merge` union, 64–68 ms `[Đ]`. Một composite index **không** giúp `OR` giữa hai cột khác nhau (điều kiện trên cột thứ hai không có biên); đây là chỗ index đơn đúng là công cụ phù hợp. `OR` xuyên bảng thì không engine nào gộp được, phải viết lại thành `UNION`: QO-01 mục 5.2.

### 9.3 Quy trình thiết kế cho một bộ truy vấn

1. **Liệt kê truy vấn kèm tần suất và yêu cầu độ trễ.** Với mỗi câu ghi ra: cột bằng, cột khoảng, cột sort, `LIMIT`, cột trong `SELECT`.
2. **Viết khoá lý tưởng cho từng câu**: `(cột bằng…, cột sort, cột khoảng)`.
3. **Gộp.** Khoá này là tiền tố của khoá kia thì bỏ khoá ngắn. Trong nhóm cột bằng, thứ tự tự do: sắp sao cho nhiều câu dùng chung một index nhất. `(branch_id, segment, status)` phục vụ cả `branch_id = ?`, cả `branch_id = ? AND segment = ?` (lab: 408 buffer, 0,40 ms `[Đ]`), nhưng không phục vụ `segment = ? AND status = ?`.
4. **Giá trị hiếm và cột thưa**: chuyển sang index một phần nếu engine có.
5. **Tính chi phí ghi** (mục 10) và tổng cỡ (mục 8.5). Bỏ index phục vụ câu hiếm chạy.
6. **Đo bằng dữ liệu có phân bố thật**, với cả giá trị phổ biến lẫn giá trị hiếm (mục 6.2).

### 9.4 Mang thêm cột để khỏi nhảy sang bảng

```sql
SELECT cif, full_name FROM kh WHERE branch_id = 42 AND segment = 1;     -- 12 001 hàng
```

| | PostgreSQL `[Đ]` | MySQL `[Đ]` |
|---|---|---|
| `(branch_id, segment, status)` | Bitmap Heap Scan; 11 671 buffer, 15,2 ms | Index lookup; 22–35 ms |
| Covering | `(branch_id, segment) INCLUDE (full_name, cif)`: Index Only Scan; **84 buffer**, 2,0 ms | `(branch_id, segment, full_name, cif)`: Covering index lookup; 2,5 ms |

Khoản 3 (nhảy sang bảng) biến mất: 84 buffer thay cho 11 671. Giá phải trả: index covering trên MySQL nặng 487 MB, lớn nhất trong mọi secondary index của lab `[Đ]`. Covering đáng cho một hai câu rất nóng trả nhiều hàng; không đáng làm mặc định. Cơ chế visibility map, MVCC của InnoDB, và mất HOT update: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]].

### 9.5 Form tìm kiếm với bộ lọc tuỳ ý

Màn hình "tìm khách hàng" cho phép lọc theo bất kỳ tổ hợp nào của chi nhánh, phân khúc, trạng thái, ngày sinh, ngày tạo, tên. Với 6 cột tuỳ chọn có 63 tổ hợp; không bộ composite index nào phủ hết. Cách làm:

1. **Tìm 2–3 tổ hợp chiếm phần lớn lượt dùng** (thường có: chi nhánh của người dùng luôn được cố định) và tạo composite cho chúng.
2. **Buộc có ít nhất một điều kiện chọn lọc** ở tầng ứng dụng (chi nhánh, hoặc khoảng ngày tối đa 3 tháng). Một form cho phép tìm không điều kiện trên 10 triệu hàng là một lệnh quét bảng có giao diện.
3. **Phần còn lại**: index đơn trên các cột chọn lọc để engine gộp (mục 9.1). Cột ít giá trị như `segment`, `status` không đáng index đơn cho mục đích này.
4. **Câu SQL động, không dùng `(@p IS NULL OR col = @p)`.** Mẫu "một câu cho mọi tổ hợp" buộc optimizer lập một plan đúng cho mọi trường hợp, tức plan tệ nhất ◇. Sinh câu chỉ chứa điều kiện thật sự có.
5. Khi yêu cầu vượt quá B-tree (tìm mờ, chứa ở giữa, xếp hạng liên quan, đếm theo facet): đưa đường tìm kiếm sang search engine, giữ RDBMS làm bản ghi gốc ([[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat]]).

---

## 10. Cái giá khi ghi

Mỗi index là một cấu trúc phải cập nhật trong **mọi** lệnh chèn, mọi lệnh xoá, và mọi lệnh cập nhật đụng tới cột của nó. Chèn vào bảng thường là ghi nối đuôi; chèn vào index là ghi vào **đúng vị trí theo khoá**, tức ngẫu nhiên trừ khi khoá tăng dần.

Chèn 200 000 hàng vào `kh` đang có 10 triệu hàng `[Đ]`:

| Số index | PostgreSQL: thời gian | PostgreSQL: WAL | MySQL: thời gian |
|---|---|---|---|
| 2 (khoá chính, `cif`) | 1,5 s | 66 MB | 14,1 s |
| 4 | 2,6 s | 116 MB | (không đo) |
| 14 | (không đo) | | 29,0 s |
| 16 | **13,6 s** | **1 013 MB** | (không đo) |

(Thời gian MySQL gồm cả khoảng 3,4 s quét bảng nguồn của `INSERT … SELECT`; PostgreSQL khoảng 1,3 s.)

Từ 2 lên 16 index: thời gian gấp 9 lần, WAL gấp 15 lần. WAL tăng nhanh hơn thời gian vì sau mỗi checkpoint, lần đầu chạm một trang phải ghi nguyên trang vào WAL (full-page image), và index có khoá ngẫu nhiên chạm rất nhiều trang khác nhau ([[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]). Lượng WAL này còn phải đi qua replication và backup.

**Cập nhật và HOT (PostgreSQL).** Một `UPDATE` trong PostgreSQL tạo phiên bản hàng mới. Nếu không cột nào có index bị đổi và trang còn chỗ, phiên bản mới nằm cùng trang và **không index nào phải cập nhật** (heap-only tuple). Đổi một cột có index thì **mọi** index của bảng nhận entry mới. Bảng 1 triệu hàng, 5 index, `fillfactor = 80`, cập nhật 100 000 hàng `[Đ]`:

| Cập nhật cột | HOT | Thời gian | WAL |
|---|---|---|---|
| `updated_at` (có index) | 0 / 100 000 | 2,84 s | 258 MB |
| `pad` (không có index) | 100 000 / 100 000 | 0,56 s | 167 MB |

Đây là lý do index trên `updated_at`, `last_login_at` hay bất kỳ cột nào đổi theo mỗi thao tác là index đắt nhất của một bảng trên PostgreSQL: nó biến mọi cập nhật thành cập nhật toàn bộ index. InnoDB không có vấn đề này theo cùng cách: secondary index chỉ bị đụng khi cột của chính nó đổi ◇ ([[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh]] mục 5).

**Khoá chính ngẫu nhiên.** UUID v4 làm khoá chính trên bảng clustered khiến chính **bảng** bị chèn ngẫu nhiên. Đo ở REL-X-03 mục 7.1.

---

## 11. Tối ưu theo từng engine

Cùng một yêu cầu, cách viết tốt nhất trên mỗi engine.

### 11.1 Bảng đối chiếu theo bài toán

| Bài toán | PostgreSQL | MySQL InnoDB | Oracle | SQL Server |
|---|---|---|---|---|
| Tra mã duy nhất | `UNIQUE (cif)` | `UNIQUE (cif)`; cân nhắc làm khoá chính nếu là đường tra chính | `UNIQUE (cif)` | `UNIQUE (cif)`; chọn clustered key có chủ ý |
| Cột thưa `NULL` | partial `WHERE x IS NOT NULL` | index đầy đủ, hoặc tách bảng phụ | index thường (tự bỏ `NULL`) | filtered `WHERE x IS NOT NULL` |
| `IS NULL` cần index | index thường | index thường | `(x, 0)` hoặc bitmap | index thường |
| "Duy nhất nếu có giá trị" | `UNIQUE` thường | `UNIQUE` thường | `UNIQUE` thường (một cột) | **unique filtered index** |
| Giá trị hiếm | partial `WHERE status = '…'` | `(status, …)` đầy đủ | function-based: `CASE WHEN status='…' THEN … END` | filtered `WHERE status = '…'` |
| Bằng + sort + `LIMIT` | `(bằng…, sort)` | `(bằng…, sort)`; sort theo khoá chính thì có sẵn | `(bằng…, sort)` | `(bằng…, sort)` |
| `DESC` với `NULL` cuối | `WHERE x IS NOT NULL`, hoặc index `(x DESC NULLS LAST)` | tự nhiên đã vậy | `NULLS LAST` trong `ORDER BY` ◇ | tự nhiên đã vậy ◇ |
| Khoảng ngày trên bảng chỉ chèn | B-tree, hoặc **BRIN**, hoặc partition | B-tree + partition | B-tree + partition | B-tree hoặc columnstore + partition |
| Hàm trên cột ngày | expression index `((col::date))` | functional key part `((CAST(col AS DATE)))` | function-based `(TRUNC(col))` | computed column ◇ |
| Tìm tên không phân biệt hoa thường | `(lower(name) text_pattern_ops)` | index thường, collation `_ci` | function-based `(UPPER(name))` hoặc collation ◇ | index thường, collation `_CI` ◇ |
| Chứa ở giữa `'%abc%'` | `pg_trgm` + GIN | `FULLTEXT` (ngram) ◇ | Oracle Text ◇ | full-text ◇ |
| Covering | `INCLUDE (…)` | thêm cột vào cuối khoá | thêm cột vào khoá | `INCLUDE (…)` |
| Nhiều index đơn | `BitmapAnd/Or`, kể cả với khoảng | index merge; intersect chỉ với phép bằng | bitmap conversion ◇ | index intersection (`Hash Match`/`Merge Join`) và index union (`Concatenation` + khử trùng) ◇; tài liệu chỉ nói optimizer chọn một index hoặc tổ hợp index [S17] |
| Thử trước khi xoá index | theo dõi `pg_stat_user_indexes` ◇ | `INVISIBLE` | `INVISIBLE` | `DISABLE` ◇ |

### 11.2 PostgreSQL

- Tận dụng ba thứ engine khác không có đủ: **partial index**, **`INCLUDE`**, **BRIN**.
- Mỗi index mới là một cơ hội mất HOT update. Trước khi index một cột, hỏi cột đó có bị cập nhật thường xuyên không (mục 10).
- Index-only scan cần visibility map: bảng ghi nhiều phải được autovacuum chạy kịp ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]]).
- `LIKE` tiền tố: kiểm collation trước; không phải `C` thì cần `text_pattern_ops`.
- `ORDER BY`: khớp cả `NULLS FIRST/LAST`.
- Hai cột tương quan làm ước lượng sai: `CREATE STATISTICS` ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]]).
- Index phình sau nhiều cập nhật: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]].

### 11.3 MySQL InnoDB

- **Khoá chính là quyết định index quan trọng nhất**: nó là thứ tự vật lý của bảng và nằm trong mọi secondary index. Ngắn, tăng dần.
- Không có partial index và `INCLUDE`: index nào cũng chứa mọi hàng, covering nghĩa là khoá dài hơn.
- Secondary index tự có khoá chính ở cuối: `WHERE a = ? ORDER BY id` không cần index riêng (mục 3).
- Optimizer có thể đọc gần hết bảng qua secondary index (mục 8.2). Kiểm `rows` trong `EXPLAIN` với giá trị phổ biến; cân nhắc histogram.
- Index Condition Pushdown lọc các cột sau ngay trong index, giảm số lần tra clustered index, nhưng **không** rút ngắn biên quét ([[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]).
- Collation của cột là một phần của index: join hai cột khác collation là mất index ([[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index]]).
- Dùng `INVISIBLE` để thử trước khi xoá, và `sys.schema_unused_indexes` để tìm ứng viên ◇.

### 11.4 Oracle

- Nhớ quy tắc `NULL`: khoá toàn `NULL` không có entry. Vừa là bẫy (`IS NULL`), vừa là công cụ (index một phần bằng biểu thức).
- Clustering factor quyết định index range scan có được chọn không; bảng heap bị xáo trộn theo thời gian thì cùng index đó ngày càng đắt.
- Bitmap index cho kho dữ liệu đọc nhiều, không cho bảng OLTP ghi đồng thời.
- Index skip scan cho phép dùng `(a, b)` với điều kiện chỉ trên `b` khi `a` ít giá trị.
- Index-organized table khi bảng gần như chỉ được tra theo khoá chính.
- Mọi điểm trên: [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path]] `[TL]`.

### 11.5 SQL Server

- Chọn **clustered index** có chủ ý; khoá của nó nằm trong mọi nonclustered index [S15].
- `INCLUDE` và **filtered index** là hai công cụ chính để giữ index nhỏ mà vẫn covering.
- `UNIQUE` chỉ cho một `NULL`: dùng unique filtered index.
- Key Lookup là tên của khoản 3; plan có Key Lookup với số hàng lớn là dấu hiệu cần covering.
- Columnstore index cho truy vấn tổng hợp trên bảng lớn, kể cả đặt cạnh rowstore.
- Chi tiết: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore]] `[TL]`.

---

## 12. Những vấn đề hóc búa

### 12.1 Cùng câu, cùng index, giá trị tham số khác: nhanh nghìn lần hoặc chậm nghìn lần

**Hiện tượng.** API "danh sách khách theo trạng thái" trả trong 1 ms với `ACTIVE`, 25–60 ms với `PENDING`, và chậm dần khi chi nhánh lớn lên.

**Nguyên nhân.** Index `(branch_id, created_at)`: `status` chỉ được kiểm sau khi mở hàng. Giá trị phổ biến thì vài bước là đủ `LIMIT`; giá trị hiếm phải đi hết đoạn (mục 6.2).

**Vì sao khó thấy.** Plan giống hệt nhau cho cả hai giá trị. Test với dữ liệu mẫu thường chỉ có giá trị phổ biến. Độ trễ trung bình vẫn đẹp vì 94% lượt gọi là `ACTIVE`.

**Phát hiện.** PostgreSQL: `Rows Removed by Filter` lớn dưới một node có `LIMIT` nhỏ. MySQL `EXPLAIN ANALYZE`: `actual rows` của node index lớn hơn nhiều so với node `Filter` phía trên. Theo dõi theo **percentile cao** và theo từng giá trị tham số, không theo trung bình.

**Xử lý.** Đưa cột lọc lên trước cột sort: `(branch_id, status, created_at)`. Nếu chỉ một giá trị hiếm cần nhanh: partial index.

> [!question]- Tự kiểm: vì sao PostgreSQL trong lab không đi ngược `(branch_id, created_at)` cho `PENDING` mà chuyển sang bitmap + sort?
> Planner ước lượng chỉ khoảng 20 hàng khớp trong chi nhánh, tức gần như chắc chắn phải đi hết đoạn. Khi đã phải đọc cả 19 986 hàng thì mở trang theo thứ tự vật lý (bitmap) rẻ hơn mở theo thứ tự index, rồi sort 19 hàng là không đáng kể.

### 12.2 Index được dùng và làm truy vấn chậm đi

**Hiện tượng.** Báo cáo theo khoảng ngày chậm hơn sau khi "đã thêm index".

**Nguyên nhân.** Khoảng rộng trên cột không tương quan vật lý: mỗi hàng một lần đọc ngẫu nhiên. Lab: 5,9 s qua index so với 1,8 s quét bảng trên PostgreSQL (mục 7.3); 19,3 s so với 3,8 s trên MySQL (mục 8.2).

**Vì sao optimizer chọn sai.** PostgreSQL: cost model tính I/O, không tính CPU cho hàng triệu lần tìm trang đã nằm trong bộ đệm; `random_page_cost` thấp làm lệch thêm. MySQL: ước lượng số hàng cho giá trị phổ biến bị chặn ở khoảng nửa bảng khi không có histogram.

**Phát hiện.** `Buffers` lớn gấp nhiều lần số trang của bảng (PostgreSQL). `rows` ước lượng lệch xa `actual rows` (MySQL). So thời gian với bản ép quét bảng (`SET enable_indexscan = off` trong phiên thử; `IGNORE INDEX`).

**Xử lý.** Không có một nút vặn chung. Theo thứ tự ưu tiên: (1) hỏi lại truy vấn có cần khoảng rộng vậy không; (2) covering index nếu chỉ cần vài cột; (3) partition theo thời gian; (4) histogram trên MySQL; (5) đưa báo cáo sang replica hoặc hệ phân tích. Hint là lựa chọn cuối, vì nó đóng băng một plan trong khi dữ liệu tiếp tục đổi.

> [!question]- Hiểu lầm: "Có index thì tệ nhất cũng bằng không có"
> Sai theo hai nghĩa. Đọc: lab cho thấy plan qua index chậm hơn 3–5 lần. Ghi: mọi lệnh chèn trả tiền cho index đó dù không truy vấn nào dùng.

### 12.3 `NULLS LAST` do thư viện tự thêm

**Hiện tượng.** Sau khi nâng cấp ORM hoặc thư viện phân trang, mọi màn hình danh sách trên PostgreSQL chậm đi hàng trăm lần.

**Nguyên nhân.** Thư viện thêm `NULLS LAST` vào `ORDER BY … DESC` (hoặc `NULLS FIRST` vào `ASC`) để thống nhất hành vi giữa các database. Thứ tự đó không khớp chiều nào của index mặc định (mục 5.2): 2 014 ms so với 0,02 ms.

**Phát hiện.** Node `Sort` với `Sort Key: … DESC NULLS LAST` phía trên một `Seq Scan`, trong khi cột có index.

**Khai `NOT NULL` không cứu được.** Trực giác nói: cột không thể `NULL` thì vị trí `NULL` vô nghĩa, planner sẽ bỏ qua. PostgreSQL 16.16 không làm vậy. Trên chính khoá chính `id` `[Đ]`:

```sql
SELECT id FROM kh ORDER BY id DESC LIMIT 10;             -- Index Only Scan Backward, 5 buffer, 0,05 ms
SELECT id FROM kh ORDER BY id DESC NULLS LAST LIMIT 10;  -- đọc cả index rồi top-N sort, 40 592 buffer, 1 922 ms
```

**Xử lý.** Gốc rễ là bỏ `NULLS LAST` khỏi câu sinh ra cho các cột `NOT NULL` (cấu hình thư viện, hoặc sửa ở tầng sinh SQL). Cột nullable: thêm `WHERE col IS NOT NULL` nếu nghiệp vụ cho phép, hoặc tạo index khai báo đúng `(col DESC NULLS LAST)`.

> [!question]- Tự kiểm: index `(x NULLS FIRST)` phục vụ được những `ORDER BY` nào?
> `ORDER BY x ASC NULLS FIRST` (quét thuận) và `ORDER BY x DESC NULLS LAST` (quét ngược) [S1].

### 12.4 Ràng buộc UNIQUE đổi nghĩa khi đổi engine

**Hiện tượng.** Sau khi chuyển sang SQL Server, không thêm được khách hàng thứ hai không có mã số thuế. Hoặc ngược lại: chuyển từ SQL Server sang PostgreSQL, dữ liệu bắt đầu có nhiều hàng `NULL` ở cột mà ứng dụng vẫn giả định "tối đa một".

**Nguyên nhân.** Ba ngữ nghĩa khác nhau của `UNIQUE` với `NULL` (mục 5.3).

**Phát hiện.** Chỉ bằng test có chủ ý: chèn hai hàng `NULL`, và hai hàng `(giá trị, NULL)` cho khoá ghép, trên engine đích.

**Xử lý.** Viết ràng buộc **tường minh**: unique filtered/partial index `WHERE col IS NOT NULL` khi muốn nhiều `NULL`; `NULLS NOT DISTINCT` (PostgreSQL 15+) khi muốn tối đa một. Danh sách bẫy khi chuyển engine: [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine]].

### 12.5 Cột xoá mềm và cột tenant nằm trong mọi truy vấn

**Hiện tượng.** Mọi truy vấn có `WHERE deleted_at IS NULL` (hoặc `is_deleted = false`, `tenant_id = ?`), và không index nào chứa cột đó. Truy vấn nhanh khi ít hàng bị xoá, chậm dần theo năm.

**Nguyên nhân.** Điều kiện xoá mềm trở thành bộ lọc trên bảng (khoản 3) cho mọi index. Khi phần lớn hàng đã xoá mềm, mỗi truy vấn phải mở nhiều hàng chết về nghiệp vụ để tìm vài hàng sống.

**Xử lý theo engine.**

- PostgreSQL, SQL Server: đưa điều kiện vào **mọi** index quan trọng dưới dạng partial/filtered: `… WHERE deleted_at IS NULL`. Index nhỏ đi theo đúng tỷ lệ hàng đã xoá, và hàng đã xoá không còn tốn chi phí ghi index.
- MySQL: không có partial index. Thêm cột cờ `NOT NULL` (ví dụ `is_active`) làm cột **dẫn đầu** của các composite index quan trọng, hoặc chuyển hàng đã xoá sang bảng lưu trữ.
- Oracle: function-based index trả `NULL` cho hàng đã xoá.
- `tenant_id`: luôn là cột bằng dẫn đầu của index trên bảng đa tenant ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor]]).

> [!question]- Tự kiểm: với partial index `WHERE deleted_at IS NULL`, câu `WHERE deleted_at IS NULL AND cif = $1` qua prepared statement có dùng được index không?
> Có: điều kiện của index xuất hiện nguyên văn trong câu truy vấn, không phụ thuộc tham số. Trường hợp không chắc là khi chính điều kiện của index là tham số (`status = $1`).

### 12.6 Mỗi sự cố thêm một index

**Hiện tượng.** Bảng có 15–20 index, nhiều cái trùng tiền tố. Chèn chậm, replica trễ, bộ đệm không đủ.

**Nguyên nhân.** Index được thêm để chữa từng truy vấn chậm, không ai gộp hay xoá. Lab: 16 index nặng gấp 1,4 lần bảng và làm chèn chậm 9 lần (mục 8.5, 10).

**Phát hiện.** PostgreSQL: `pg_stat_user_indexes.idx_scan` (kiểm trên cả primary lẫn replica, mỗi node đếm riêng) ◇. MySQL: `sys.schema_unused_indexes`, `sys.schema_redundant_indexes` ◇. Lưu ý bộ đếm tính từ lần khởi động hoặc lần reset gần nhất: một index chỉ dùng cho báo cáo cuối quý trông như không dùng suốt ba tháng.

**Xử lý.** Gộp theo quy trình mục 9.3. Xoá `(a)` khi đã có `(a, b)`, trừ khi `(a)` là unique, hoặc trên InnoDB khi có truy vấn dựa vào thứ tự `(a, id)` ngầm. Thử trước bằng `INVISIBLE` trên MySQL và Oracle. Giữ một quy ước: **mỗi index ghi rõ truy vấn nào cần nó**, trong migration hoặc comment.

---

## 13. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16 và MySQL 8.0.46 trên Ubuntu 24.04, 2 vCPU, ngày 2026-12-24. Mỗi truy vấn chạy hai lần, ghi lần sau.

### Sinh dữ liệu (PostgreSQL)

```sql
CREATE TABLE kh (
  id bigint NOT NULL, cif text NOT NULL, full_name text NOT NULL,
  branch_id int NOT NULL, segment smallint NOT NULL, status text NOT NULL,
  created_at timestamp NOT NULL, updated_at timestamp NOT NULL, birth_date date NOT NULL,
  closed_at timestamp, referrer_id bigint, tax_code text, pad text NOT NULL
);
SELECT setseed(0.42);
INSERT INTO kh
SELECT g,
  lpad(((g * 48271) % 10000019)::text, 8, '0'),
  (ARRAY['Nguyen','Tran','Le','Pham','Hoang','Phan','Vu','Dang','Bui','Do'])[1 + floor(random()*10)::int]
     || ' ' || substr(md5(g::text),1,10),
  1 + floor(random()*500)::int,
  (CASE WHEN h < 60 THEN 1 WHEN h < 85 THEN 2 WHEN h < 95 THEN 3 WHEN h < 98 THEN 4 ELSE 5 END)::smallint,
  CASE WHEN r < 10 THEN 'PENDING' WHEN r < 100 THEN 'CLOSED' WHEN r < 600 THEN 'DORMANT' ELSE 'ACTIVE' END,
  timestamp '2017-01-01' + g * interval '31.5 seconds',
  timestamp '2017-01-01' + floor(random()*10000000) * interval '31.5 seconds',
  date '1950-01-01' + floor(random()*20000)::int,
  CASE WHEN r >= 10 AND r < 100
       THEN timestamp '2017-01-01' + floor(random()*10000000) * interval '31.5 seconds' END,
  CASE WHEN random() < 0.03 THEN 1 + floor(random()*10000000)::bigint END,
  CASE WHEN random() < 0.4 THEN 'MST' || lpad(g::text, 10, '0') END,
  repeat('x', 40)
FROM (SELECT g, floor(random()*100) AS h, floor(random()*10000) AS r
      FROM generate_series(1::bigint, 10000000) g) s;
ALTER TABLE kh ADD PRIMARY KEY (id);
CREATE UNIQUE INDEX kh_cif ON kh(cif);
VACUUM (ANALYZE) kh;
```

MySQL dùng cùng dữ liệu: `\copy kh TO 'kh.csv' WITH (FORMAT csv, NULL '\N')` rồi `LOAD DATA INFILE`. Cột chuỗi khai `VARCHAR`, thời gian khai `DATETIME(1)`.

> [!warning] Một lỗi sinh dữ liệu đáng kể lại
> Bản đầu của lab sinh mọi cột bằng công thức `(g * hằng số) % n`. Kết quả: `branch_id` **quyết định** luôn `segment` và `status` (vì cùng phụ thuộc `g` theo các modulo chia hết cho nhau), nên `branch_id = 42 AND segment = 5` trả 0 hàng, và mọi phép đo nhiều cột đều vô nghĩa. Dữ liệu thử phải có các cột **độc lập** (hoặc tương quan có chủ ý), nếu không bạn đang đo tính chất của bộ sinh số.

### Các lệnh đo chính

```sql
-- Chiều cao và cấu trúc cây
CREATE EXTENSION pageinspect;  SELECT level FROM bt_metap('kh_pkey');
CREATE EXTENSION pgstattuple;  SELECT internal_pages, leaf_pages, avg_leaf_density FROM pgstatindex('kh_pkey');

-- NULL và thứ tự (mục 5.2)
CREATE INDEX kh_closed ON kh(closed_at);
EXPLAIN (ANALYZE, BUFFERS) SELECT id, closed_at FROM kh ORDER BY closed_at DESC LIMIT 10;
EXPLAIN (ANALYZE, BUFFERS) SELECT id, closed_at FROM kh ORDER BY closed_at DESC NULLS LAST LIMIT 10;
EXPLAIN (ANALYZE, BUFFERS) SELECT id, closed_at FROM kh WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 10;

-- Cột lọc sau cột sort (mục 6.2)
CREATE INDEX kh_br_cre ON kh(branch_id, created_at);
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM kh WHERE branch_id = 42 AND status = 'ACTIVE'  ORDER BY created_at DESC LIMIT 20;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM kh WHERE branch_id = 42 AND status = 'PENDING' ORDER BY created_at DESC LIMIT 20;

-- Tương quan vật lý (mục 7.2)
CREATE INDEX kh_cre ON kh(created_at);  CREATE INDEX kh_upd ON kh(updated_at);
SELECT attname, correlation FROM pg_stats WHERE tablename = 'kh' AND attname IN ('created_at','updated_at');
EXPLAIN (ANALYZE, BUFFERS) SELECT sum(length(pad)) FROM kh WHERE created_at >= '2024-01-01' AND created_at < '2025-01-01';
EXPLAIN (ANALYZE, BUFFERS) SELECT sum(length(pad)) FROM kh WHERE updated_at >= '2024-01-01' AND updated_at < '2025-01-01';

-- Chi phí ghi (mục 10)
SELECT pg_current_wal_lsn() AS l0 \gset
INSERT INTO kh SELECT id + 10000000, 'N' || id, … FROM kh WHERE id % 50 = 0 AND id <= 10000000;
SELECT pg_size_pretty(pg_current_wal_lsn() - :'l0'::pg_lsn);
```

```sql
-- MySQL
EXPLAIN ANALYZE SELECT sum(length(pad)) FROM kh WHERE status = 'ACTIVE';
EXPLAIN ANALYZE SELECT sum(length(pad)) FROM kh IGNORE INDEX (kh_st) WHERE status = 'ACTIVE';
SELECT index_name, ROUND(stat_value * @@innodb_page_size / 1024 / 1024) AS mb
FROM mysql.innodb_index_stats WHERE table_name = 'kh' AND stat_name = 'size';
ALTER TABLE kh ALTER INDEX kh_br_cre_d INVISIBLE;
```

---

## 14. Hiểu lầm thường gặp

> [!question]- "NULL không được index"
> Chỉ đúng với Oracle, và chỉ với hàng có **mọi** cột khoá là `NULL`. PostgreSQL, MySQL, SQL Server lưu `NULL` như một giá trị và dùng index cho `IS NULL`.

> [!question]- "Bảng càng lớn thì tra index càng chậm"
> Tra một khoá: 3 tầng ở 10 triệu hàng, 4 buffer. Thứ lớn lên theo bảng là số entry trong biên và số trang bảng phải mở.

> [!question]- "Cột nào hay nằm trong WHERE thì index cột đó"
> Index theo **truy vấn**, không theo cột. Ba index đơn cho một câu ba điều kiện chậm hơn một composite 57 lần trong lab, và tốn gấp ba chi phí ghi.

> [!question]- "Index trên cột ít giá trị là vô ích"
> Vô ích cho giá trị phổ biến, rất có ích cho giá trị hiếm. Và cột ít giá trị là cột **dẫn đầu** tốt trong composite index khi nó luôn có phép bằng.

> [!question]- "Plan có tên index nghĩa là truy vấn đã tối ưu"
> `(created_at, branch_id)` và `(branch_id, created_at)` in plan gần như giống nhau, đọc 3 850 so với 11 buffer.

> [!question]- "`BETWEEN` hai ngày là lấy trọn hai ngày"
> Với cột có giờ, `BETWEEN '2024-03-15' AND '2024-03-16'` dừng ở 00:00:00 ngày 16. Viết nửa mở.

> [!question]- "Thêm `LIMIT` thì truy vấn nhanh"
> Chỉ khi index trả sẵn đúng thứ tự `ORDER BY`. Nếu phải sort, `LIMIT` chỉ giảm bộ nhớ sort; toàn bộ hàng khớp vẫn phải được đọc.

> [!question]- "B-tree index giống nhau trên mọi database nên thiết kế mang đi được"
> Cấu trúc giống. Chỗ đứng của `NULL`, nghĩa của `UNIQUE`, index một phần, `INCLUDE`, khoá chính ngầm trong secondary index thì không.

---

## 15. Tự kiểm tra

> [!question]- Câu 1. Bảng `giao_dich` 200 triệu hàng, chỉ chèn. Truy vấn nóng: `WHERE account_id = ? AND txn_date >= ? AND txn_date < ? ORDER BY txn_date DESC LIMIT 50`. Index nào?
> `(account_id, txn_date)`. `account_id` là phép bằng; `txn_date` vừa là cột khoảng vừa là cột sort, nên một cột làm cả hai việc. Quét ngược trong đoạn của tài khoản, dừng sau 50 entry.

> [!question]- Câu 2. Thêm điều kiện `AND txn_type = 'FEE'` (2% giao dịch) vào câu trên. Có cần đổi index không?
> Tuỳ số giao dịch mỗi tài khoản. Với `(account_id, txn_date)`, phải đi qua trung bình 2 500 entry và mở 2 500 hàng để gom 50 hàng `FEE`. Nếu câu này nóng: `(account_id, txn_type, txn_date)`. Nếu hiếm: để nguyên.

> [!question]- Câu 3. Cột `email` nullable, yêu cầu "duy nhất nếu có". Viết cho SQL Server.
> `CREATE UNIQUE INDEX ux_email ON t(email) WHERE email IS NOT NULL;`. `UNIQUE` thường chỉ cho một hàng `NULL`.

> [!question]- Câu 4. `SELECT * FROM kh WHERE updated_at >= now() - interval '7 days'` trên bảng lab trả khoảng 19 000 hàng. Index `(updated_at)` có đáng không?
> Có cho câu này: 0,2% bảng, khoảng 19 000 lần đọc trang, vài chục mili giây. Nhưng trên PostgreSQL nó làm mọi `UPDATE` đổi `updated_at` mất HOT. Phải cân với tần suất cập nhật của bảng.

> [!question]- Câu 5. Trên Oracle, `SELECT count(*) FROM t WHERE x IS NULL` chậm dù có index `(x)`. Hai cách sửa?
> Index `(x, 0)` để mọi hàng đều có entry, hoặc bitmap index nếu bảng ít ghi (bitmap index có lưu `NULL`).

> [!question]- Câu 6. Vì sao index `(segment, birth_date)` chỉ 68 MB mà `(branch_id, birth_date)` tới 188 MB trên PostgreSQL?
> Deduplication gộp các entry có **khoá đầy đủ** trùng nhau. Cặp thứ nhất có 100 000 tổ hợp cho 10 triệu hàng; cặp thứ hai có 10 triệu tổ hợp, gần như không trùng.

> [!question]- Câu 7. Trên MySQL, `WHERE branch_id = 42 ORDER BY id DESC LIMIT 20` có cần index `(branch_id, id)` không?
> Không. `(branch_id)` đã là `(branch_id, id)` vì InnoDB nối khoá chính vào cuối mọi secondary index.

> [!question]- Câu 8. BRIN trên `created_at` của lab tốt ngang B-tree cho range. Khi nào nó hỏng?
> Khi thứ tự vật lý không còn theo `created_at`: nạp lại dữ liệu cũ, `UPDATE` làm hàng chuyển trang, hoặc `CLUSTER` theo cột khác. Lúc đó mỗi dải trang có min và max rộng, và BRIN không loại được dải nào.

---

## 16. Checklist

**Khi thiết kế**

- [ ] Đã liệt kê truy vấn thật kèm tần suất; mỗi index gắn với ít nhất một truy vấn.
- [ ] Thứ tự cột: bằng → sort → khoảng. Chỉ một cột khoảng làm biên.
- [ ] Cột lọc có giá trị hiếm không đứng sau cột sort.
- [ ] Cột thưa hoặc giá trị hiếm: đã xét index một phần (hoặc biết engine không có).
- [ ] `UNIQUE` trên cột nullable: đã viết tường minh ý định với `NULL`.
- [ ] Đã tính tổng cỡ index so với bộ nhớ, và chi phí ghi.

**Khi viết truy vấn**

- [ ] Không bọc hàm quanh cột có index; khoảng ngày viết nửa mở.
- [ ] `ORDER BY` khớp chiều index, và trên PostgreSQL khớp cả vị trí `NULL`.
- [ ] Kiểu và collation của tham số khớp cột.
- [ ] Phân trang sâu dùng keyset.

**Khi kiểm tra**

- [ ] Đã đọc **số entry / số buffer**, không dừng ở tên index.
- [ ] Đã thử cả giá trị phổ biến lẫn giá trị hiếm, cả khoảng hẹp lẫn khoảng rộng.
- [ ] Đã so với bản ép quét bảng khi truy vấn lấy nhiều hơn vài phần trăm bảng.
- [ ] Đã test `NULL`, `UNIQUE`, `ORDER BY` trên **engine đích**, không suy từ engine khác.

**Khi vận hành**

- [ ] Tạo index theo đường không chặn ghi; có kế hoạch nếu lệnh thất bại giữa chừng.
- [ ] Định kỳ rà index không dùng và index trùng tiền tố.

---

## 🔗 Đọc liên quan

- Cấu trúc: [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index]] · [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]]
- Optimizer: [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan]]
- Từng kỹ thuật: [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination]]
- So sánh chéo: [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Chỉ B-tree trả dữ liệu đã sắp; mặc định `ASC NULLS LAST`; quét ngược là `DESC NULLS FIRST`; index `NULLS FIRST` phục vụ `ASC NULLS FIRST` và `DESC NULLS LAST` | S1 |
| Quy tắc biên quét của index nhiều cột | S2 |
| Partial index; `NULLS NOT DISTINCT` | S3, S4 |
| Bitmap scan gộp nhiều index | S5 |
| BRIN lưu tóm tắt theo dải trang | S6 |
| `LIKE` tiền tố cần collation `C` hoặc `text_pattern_ops` | S7 |
| MySQL dùng index cho `IS NULL` | S8 |
| MySQL: `NULL` đứng đầu khi `ORDER BY` tăng dần; `= NULL` không bao giờ đúng | S9 |
| Điều kiện của index merge intersect | S10 |
| Functional key part của MySQL | S11 |
| Oracle không index hàng có mọi cột khoá `NULL`, trừ bitmap index | S12, S16 |
| Oracle không dùng index trên cột nullable để đếm hàng | S13 |
| SQL Server: `UNIQUE` coi các `NULL` là trùng nhau | S14 |
| SQL Server: filtered index cho cột phần lớn `NULL`; khoá clustered nằm trong mọi nonclustered index; filter áp dụng được cho index `UNIQUE` | S15 |
| Mọi số đo, plan, cỡ index của PostgreSQL và MySQL | Lab của bài |
| Nội dung `[TL]` về Oracle và SQL Server không có số nguồn riêng | các bài REL-ORA-05, REL-MS-04, REL-X-03, REL-X-06 của series |
| SQL Server: toán tử `Sort` cho `ORDER BY`; optimizer chọn một index hoặc tổ hợp index (trang không nêu intersection/union hay `Top N Sort`) | S17 |
| Oracle: `CREATE INDEX` chỉ nhận `ASC`/`DESC`, không có `NULLS FIRST/LAST` | S18 |

### Danh mục

- **S1** https://www.postgresql.org/docs/current/indexes-ordering.html
- **S2** https://www.postgresql.org/docs/current/indexes-multicolumn.html
- **S3** https://www.postgresql.org/docs/current/indexes-partial.html
- **S4** https://www.postgresql.org/docs/current/indexes-unique.html
- **S5** https://www.postgresql.org/docs/current/indexes-bitmap-scans.html
- **S6** https://www.postgresql.org/docs/current/brin.html
- **S7** https://www.postgresql.org/docs/current/indexes-opclass.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/is-null-optimization.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/problems-with-null.html
- **S10** https://dev.mysql.com/doc/refman/8.4/en/index-merge-optimization.html
- **S11** https://dev.mysql.com/doc/refman/8.4/en/create-index.html
- **S12** https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/indexes-and-index-organized-tables.html
- **S13** https://docs.oracle.com/database/122/TGSQL/optimizer-access-paths.htm
- **S14** https://learn.microsoft.com/sql/relational-databases/indexes/create-unique-indexes
- **S15** https://learn.microsoft.com/sql/relational-databases/indexes/create-filtered-indexes
- **S16** https://use-the-index-luke.com/sql/myth-directory/null-cannot-be-indexed
- **S17** https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-index-design-guide?view=sql-server-ver17
- **S18** https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/CREATE-INDEX.html

> Lưu ý trung thực: (1) **Oracle và SQL Server không được chạy.** Mọi nội dung về hai engine là từ tài liệu hoặc bài khác của series; ô ◇ là kiến thức nền chưa đối chiếu. (2) Trong đợt này chỉ đối chiếu lại nội dung của S1, S8, S9, S12 (qua bản tài liệu 11g và 12.2 cùng chương), S13, S14, S15, S16. Các nguồn S2–S7, S10, S11 là địa chỉ tài liệu chính thức của chủ đề nhưng **không được mở lại**; các khẳng định gắn với chúng phần lớn đã có số đo của lab đi kèm. (3) Lab chạy PostgreSQL 16.16 và MySQL 8.0.46, không phải bản hiện hành; lựa chọn plan có thể khác ở bản mới (skip scan của PostgreSQL 18 chẳng hạn). (4) PostgreSQL chạy với `random_page_cost = 1.1` và không parallel; ngưỡng chuyển giữa Index Scan, Bitmap Scan và Seq Scan phụ thuộc trực tiếp vào hai thiết lập này. (5) Mọi phép đo ở trạng thái **cache ấm**, một máy 2 vCPU, mỗi truy vấn hai lần lấy lần sau; thời gian MySQL dao động rõ giữa hai lần chạy nên được ghi thành khoảng. Trên đĩa thật với cache nguội, khoảng cách giữa đọc ngẫu nhiên và tuần tự **lớn hơn** các con số ở đây. (6) Thời gian giữa hai engine không so được với nhau vì cấu hình khác nhau. (7) Phép đo chi phí ghi dùng `INSERT … SELECT` một lệnh, không phải tải đồng thời; WAL gồm cả full-page image sau checkpoint. (8) Quy tắc Oracle cho khoá ghép `UNIQUE` có `NULL` ở mục 5.3 lấy từ một bản sao của tài liệu Concepts, chưa kiểm trên bản gốc.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
