---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, buffer-pool, page-replacement, lru, clock-sweep, arc, lirs, 2q, cache, working-set, postgresql, innodb, oracle, learning]
aliases: [Page replacement, Thay trang, LRU, Clock sweep, ARC, LIRS, 2Q, Cache hit ratio, Working set]
---

# L1-17 — Quản lý bộ nhớ và thay trang

> **Bài này dành cho ai?** Bạn biết buffer pool là cache của database và "đầy thì đuổi page ít dùng nhất". Bài này mổ câu đó ra: "ít dùng nhất" đo bằng gì, vì sao LRU sách giáo khoa hỏng ngay với một câu `SELECT count(*)`, mỗi engine vá nó bằng cách nào, và vì sao tỷ lệ cache hit 99% chưa nói lên điều gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Nên đọc trước: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] (pin, bộ đếm sử dụng, vòng buffer). Liên quan: [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]] (page cache của kernel, double buffering).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. LRU thuần sai ở đâu khi gặp full scan, và sai ở đâu khi có 64 luồng cùng đọc?
> 2. Clock-sweep của PostgreSQL khác LRU thế nào, và vì sao trần bộ đếm chỉ là 5?
> 3. InnoDB chèn page mới vào **giữa** danh sách để làm gì, và `innodb_old_blocks_time` vá lỗ hổng nào?
> 4. 2Q, ARC và LIRS mỗi cái "nhớ" điều gì mà LRU không nhớ? Cái nào bị lừa bởi kiểu truy cập nào?
> 5. Vì sao hai hệ thống cùng hit ratio 99% có thể chênh nhau nhiều lần về độ trễ?
> 6. Working set là gì và nhìn vào đâu để biết buffer pool đang thừa hay thiếu?

> [!summary] TL;DR (8 dòng)
> 1. Thay trang là bài toán **đoán tương lai từ quá khứ**: giữ page nào để lần trượt kế tiếp xảy ra muộn nhất.
> 2. **LRU** chỉ nhìn *lần dùng cuối*. Một lượt scan chạm mỗi page đúng một lần sẽ đẩy toàn bộ dữ liệu nóng ra; và việc sắp lại danh sách ở mỗi lần đọc tạo một điểm nghẽn khoá.
> 3. **Clock-sweep** (PostgreSQL): mỗi khung một bộ đếm 0–5, tăng khi dùng, giảm khi kim quét qua. Rẻ và ít tranh chấp, nhưng **không** tự chống được scan; PostgreSQL chống scan bằng vòng buffer riêng.
> 4. **LRU chèn giữa** (InnoDB): page mới vào đầu nửa *old* (37% danh sách); chỉ lên nửa *new* khi được dùng lại sau một khoảng thời gian tối thiểu.
> 5. **2Q, ARC, LIRS** giữ thêm lịch sử (kể cả của page đã bị đuổi) để tách "vừa được chạm" khỏi "được dùng lại thật".
> 6. Mọi thuật toán đều có mẫu truy cập khắc tinh: chạm liên tiếp nhiều lần (correlated references) lừa ARC và LIRS; vòng lặp lớn hơn cache hạ gục LRU, clock và ARC.
> 7. **Hit ratio** là trung bình trên số lần truy cập page, bị các page nóng nhất thống trị; thứ quyết định độ trễ là **số lần trượt** và chi phí mỗi lần trượt.
> 8. Buffer pool đủ lớn khi chứa được **working set**: tập page mà tải thật sự dùng lại trong một cửa sổ thời gian.

---

## 0. Ẩn dụ: bàn làm việc và giá sách

Bàn làm việc chứa được 10 cuốn sách (buffer pool); giá sách ở phòng bên chứa cả nghìn cuốn (đĩa). Cần cuốn thứ 11 thì phải trả một cuốn về giá.

| Trên bàn | Trong buffer pool |
|---|---|
| Trả cuốn lâu nhất chưa mở | LRU |
| Hôm nay phải lật qua 200 cuốn để đếm trang: nếu theo luật trên, cả 10 cuốn đang dùng dở bị trả hết | Full scan làm ô nhiễm cache |
| Dán giấy nhớ "đã mở mấy lần" lên bìa, định kỳ gạch bớt một vạch | Clock-sweep với usage count |
| Cuốn mới mang vào để ở mép bàn; chỉ khi mở lại lần nữa sau một lúc mới chuyển vào giữa bàn | LRU chèn giữa |
| Giữ danh sách tên những cuốn vừa trả, để nếu lại cần ngay thì biết mình đã trả nhầm | Ghost list của 2Q và ARC |
| Tập sách mà công việc tuần này thật sự cần | Working set |

---

## 1. Bài toán và thước đo

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Tài liệu PostgreSQL "current" là bản **19**; mã nguồn đối chiếu ở nhánh `REL_16_STABLE` và `master`; lab chạy trên **16.16**. MySQL theo Reference Manual **8.4**, Oracle theo Database Concepts **19c**. 2Q, ARC, LIRS trích theo bài báo gốc (theo tên) và đối chiếu qua các trang tóm tắt đã mở.

Buffer pool có *c* khung; tải truy cập một dãy page. Mỗi lần trượt phải chọn một nạn nhân. Thuật toán tối ưu trên lý thuyết (Belady, 1966 [ARP]) đuổi page mà lần dùng kế tiếp ở xa nhất trong tương lai; không hiện thực được vì không biết tương lai, nhưng là mốc để so. Mọi thuật toán thực tế đoán tương lai từ hai tín hiệu quá khứ:

- **Recency:** page vừa được dùng thì sắp được dùng lại.
- **Frequency:** page được dùng nhiều lần thì sẽ còn được dùng.

Một thuật toán thay trang trong database còn bị chấm theo ba tiêu chí mà sách giáo khoa hay bỏ qua:

| Tiêu chí | Vì sao quan trọng |
|---|---|
| Chi phí trên đường **trúng** | Trúng xảy ra hàng triệu lần mỗi giây trên mọi luồng; một khoá toàn cục ở đây là thắt cổ chai |
| **Kháng scan** | Truy vấn phân tích, backup, vacuum đều chạm rất nhiều page đúng một lần |
| Ràng buộc của database | Page đang pin không được đuổi; page bẩn phải ghi ra (và WAL phải bền trước) mới đuổi được |

---

## 2. LRU thuần và ba cách nó thất bại

LRU giữ một danh sách liên kết; mỗi lần truy cập đưa page lên đầu, nạn nhân lấy ở đuôi.

1. **Ô nhiễm do scan.** Một lượt quét 5000 page lạ qua cache 1000 khung đẩy toàn bộ 1000 page cũ ra, vì cả 5000 page đều "mới dùng hơn". Sau scan, tải chính trượt liên tục cho tới khi nạp lại. Mô phỏng ở mục 6: trong 1000 lần truy cập ngay sau mỗi lượt scan, hit ratio của LRU là 45% so với 61% lúc bình thường.
2. **Tranh chấp khoá.** Mỗi lần **đọc trúng** cũng phải sửa danh sách toàn cục (rút nút ra, cắm lên đầu), tức cần khoá độc quyền trên một cấu trúc mà mọi luồng dùng chung.
3. **Mù tần suất.** Page được dùng 10 000 lần và page được dùng 1 lần, nếu cùng vừa được chạm, được coi như nhau.

Mỗi thuật toán bên dưới là một cách vá một hoặc nhiều điểm trên.

---

## 3. Clock-sweep: lựa chọn của PostgreSQL

![[Database-Mastery/assets/dbm-l1-17-clock-sweep-va-lru-chen-giua.svg]]

### 3.1 Cơ chế

Mỗi buffer có một **usage count**. Thay vì danh sách LRU, có một kim (`nextVictimBuffer`) quay vòng trên mảng buffer [P3][FL]:

- **Khi pin một buffer:** tăng usage count, tới một trần nhỏ.
- **Khi cần nạn nhân:** xét buffer dưới kim và tiến kim. Buffer đang pin: bỏ qua và **không** giảm count. Buffer không pin có count khác 0: giảm count và đi tiếp. Buffer không pin có count 0: chọn.

Trần là `BM_MAX_USAGE_COUNT = 5`. Chú thích trong mã nguồn giải thích đây là đánh đổi giữa độ chính xác và tốc độ: trần lớn thì xấp xỉ LRU tốt hơn, nhưng tìm một buffer trống có thể mất tới `BM_MAX_USAGE_COUNT + 1` vòng quét trọn mảng. [P11]

### 3.2 Vì sao rẻ

Trạng thái nóng của một buffer nằm trong **một biến nguyên tử**. Ở PostgreSQL 16 (bản lab) đó là 32-bit: 18 bit số pin, 4 bit usage count, 10 bit cờ [P11]; mã nhánh 19 dùng 64-bit và gộp thêm content lock [P19]. Đường trúng chỉ sửa biến của riêng buffer đó. Kim cũng tiến bằng một phép **cộng nguyên tử** (`pg_atomic_fetch_add`), không cần khoá; spinlock toàn cục `buffer_strategy_lock` chỉ dùng khi kim quay hết một vòng và cho vài việc quản lý khác (đến PostgreSQL 18 còn cho free list). [FL] (README của thư mục buffer vẫn mô tả thuật toán theo kiểu giữ khoá khi tiến kim; bài theo mã nguồn.)

### 3.3 Điều nó không làm được

Clock-sweep kết hợp recency (count bị giảm dần) và một chút frequency (count tăng theo số lần dùng, bão hoà ở 5). Nhưng một page lạ vừa nạp vẫn sống qua ít nhất một vòng quét, đủ để một lượt scan lớn đẩy các page có count thấp ra. Mô phỏng cho thấy clock-sweep **không khá hơn LRU** trước scan (cùng 45% sau scan). PostgreSQL vì thế chống scan ở tầng khác: **vòng buffer** (ring) cấp riêng cho sequential scan (256 kB ở bản 16; từ bản 18 lớn hơn, cộng thêm `io_combine_limit × effective_io_concurrency` [FL]), `VACUUM` và ghi hàng loạt, để các thao tác này tái dùng một nhúm khung cố định. [P3]

Background writer đi **trước kim**: nó ghi ra các buffer bẩn, không pin, có count 0, để khi kim tới nơi thì nạn nhân đã sạch. [P3]

---

## 4. LRU chèn giữa: lựa chọn của InnoDB

InnoDB giữ danh sách LRU nhưng chia hai nửa [M1][M11]:

- Nửa **new** (young) ở đầu, nửa **old** ở đuôi. Mặc định nửa old chiếm 3/8 danh sách; `innodb_old_blocks_pct` mặc định 37, miền 5–95.
- Page đọc từ đĩa (do truy vấn hay do read-ahead) được chèn vào **điểm giữa**, tức đầu nửa old.
- Truy cập một page trong nửa old làm nó "young": chuyển lên đầu nửa new.
- Nạn nhân lấy ở đuôi nửa old.

Một lượt scan đọc-một-lần vì thế chỉ trôi qua nửa old rồi rơi ra; nửa new không bị đụng.

**Lỗ hổng và cách vá.** Khi quét bảng hoặc index, một page thường được chạm **vài lần liên tiếp trong tích tắc** (đọc nhiều hàng trên cùng page) rồi không bao giờ nữa. Lần chạm thứ hai sẽ đưa nó lên nửa new, vô hiệu hoá cả cơ chế. `innodb_old_blocks_time` (mặc định 1000 ms) là cửa sổ tính từ lần truy cập đầu tiên, trong đó page có bị chạm lại cũng **không** được đưa lên. [M11] Mô phỏng: với scan chạm mỗi page 3 lần, chèn giữa không có cửa sổ thời gian rơi xuống 57,8% (tệ hơn cả LRU); có cửa sổ thì giữ 66,7%.

Tài liệu MySQL khuyên [M11]: tải hỗn hợp có báo cáo định kỳ quét lớn thì tăng `innodb_old_blocks_time` trong lúc chạy báo cáo; quét bảng lớn không vừa buffer pool thì đặt `innodb_old_blocks_pct` nhỏ (ví dụ 5) để dữ liệu đọc-một-lần chỉ chiếm tối đa 5% buffer pool.

**Oracle** dùng một biến thể khác [O3]: danh sách LRU có đầu nóng và đầu lạnh, mỗi buffer có *touch count*; count chỉ tăng nếu lần tăng trước cách hơn ba giây (cùng ý tưởng lọc chạm liên tiếp); buffer ở đầu lạnh có count cao được chuyển về đầu nóng, count thấp thì bị loại. Block của full table scan được chèn vào giữa danh sách; bảng cỡ vừa có thể được đặt ở cuối danh sách; bảng rất lớn được đọc bằng *direct path read* vào bộ nhớ riêng của phiên, không qua buffer cache chung.

| | PostgreSQL | InnoDB | Oracle |
|---|---|---|---|
| Cấu trúc | Mảng + kim, count 0–5 | Danh sách LRU hai nửa | Danh sách LRU nóng/lạnh + touch count |
| Chống scan | Vòng buffer riêng cho scan lớn | Chèn giữa | Chèn giữa/cuối, direct path read |
| Chống chạm liên tiếp | Không có (count cứ tăng) | `innodb_old_blocks_time` | Touch count chỉ tăng mỗi 3 giây |
| Chi phí đường trúng | Một phép cộng nguyên tử trên buffer | Có thể phải dời nút trong danh sách | Tăng count, không dời buffer |

---

## 5. 2Q, ARC, LIRS

![[Database-Mastery/assets/dbm-l1-17-2q-arc-lirs.svg]]

Ba thuật toán này cùng một nhận xét: **lần chạm đầu tiên là bằng chứng yếu**. Chúng khác nhau ở cách thu thập bằng chứng mạnh hơn.

**2Q** (Johnson và Shasha, VLDB 1994 [Q2]). Ba hàng: `A1in` là FIFO cho page mới; khi rời `A1in`, khoá của page (không còn dữ liệu) vào hàng ma `A1out`; page bị trượt mà khoá còn trong `A1out` thì được nạp vào `Am`, một LRU cho page đã chứng minh mình được dùng lại. Điểm tinh tế: trúng trong `A1in` **không** thăng cấp, nên chuỗi chạm liên tiếp của một lượt scan chỉ được tính là một lần dùng.

**ARC** (Megiddo và Modha, IBM Almaden). Bốn danh sách [W2]: `T1` chứa page mới dùng một lần, `T2` chứa page dùng ít nhất hai lần, `B1` và `B2` là hai danh sách ma chỉ giữ khoá của page vừa rời `T1` và `T2`. Một tham số mục tiêu cho kích thước `T1` tự điều chỉnh: trượt mà khoá nằm trong `B1` nghĩa là "lẽ ra nên giữ page mới lâu hơn", mục tiêu tăng; trượt mà khoá nằm trong `B2` thì mục tiêu giảm. ARC không có tham số chỉnh tay. IBM được cấp bằng sáng chế cho ARC năm 2006; PostgreSQL từng dùng ARC trong bản 8.0.0 rồi thay bằng thuật toán khác vì lo ngại bằng sáng chế đó. ZFS dùng một biến thể của ARC thay cho page cache truyền thống. [W2]

**LIRS** (Jiang và Zhang, 2002). Không xếp hạng theo lần dùng cuối mà theo **khoảng cách giữa hai lần dùng gần nhất** (số page khác nhau được chạm ở giữa); page mới thấy lần đầu có khoảng cách vô hạn. [W3] Cache chia hai phần: *LIR* (khoảng cách nhỏ) chiếm phần lớn, *HIR* chiếm phần nhỏ còn lại. Một stack `S` ghi các page mới chạm gần đây; một hàng `Q` chứa các page HIR còn trong cache. Chạm một page HIR khi nó còn trong `S` thì nó thành LIR và page LIR ở đáy `S` bị giáng xuống HIR, chuyển sang `Q`; trượt thì đuổi page ở đầu `Q`. [W3] Nguồn [W3] liệt kê nơi dùng LIRS gồm MySQL (từ 5.1), H2, Infinispan; riêng với MySQL, chỗ tôi kiểm được là page buffer cho dữ liệu trên đĩa của **NDB Cluster** [PGM], còn buffer pool của InnoDB là LRU chèn giữa ở mục 4; CLOCK-Pro là một xấp xỉ của LIRS.

Cả ba đều phải **trả thêm bộ nhớ cho lịch sử**: các danh sách ma giữ khoá của page không còn trong cache.

---

## 6. So sánh bằng mô phỏng

Tôi viết một trình mô phỏng (phụ lục cuối bài) cho bảy cấu hình, cache 1000 page, và chạy bốn mẫu tải:

- **zipf:** 300 000 truy cập theo phân phối Zipf (s = 1) trên 20 000 page.
- **+scan ×1:** như trên, cứ 10 000 truy cập chèn một lượt quét 5000 page lạ, mỗi page chạm 1 lần.
- **+scan ×3:** như trên nhưng mỗi page của lượt quét được chạm 3 lần liên tiếp.
- **loop 1200:** lặp vòng qua 1200 page (lớn hơn cache 20%).

Hit ratio chỉ tính trên các truy cập của tải chính (không tính các truy cập của scan):

| Thuật toán | zipf | +scan ×1 | 1000 truy cập ngay sau scan | +scan ×3 | loop 1200 |
|---|---|---|---|---|---|
| LRU | 61,38% | 59,47% | 45,08% | 59,47% | 0,00% |
| Clock-sweep (trần 5) | 62,18% | 59,89% | 45,08% | 59,70% | 0,00% |
| Chèn giữa 37%, không cửa sổ | 66,79% | 66,71% | 65,97% | 57,75% | 0,00% |
| Chèn giữa 37%, cửa sổ 50 | 66,82% | 66,73% | 65,97% | 66,73% | 0,00% |
| 2Q | 67,03% | 67,06% | 66,76% | 67,06% | 68,68% |
| ARC | 68,12% | 68,36% | 68,38% | 60,02% | 0,00% |
| LIRS (HIR 1%) | 67,33% | 67,88% | 67,96% | 57,74% | 80,85% |

Đọc bảng:

1. **Cột 4 là cột nói thật về scan.** Trung bình cả phiên (cột 3) LRU chỉ mất 2 điểm; nhưng ngay sau mỗi lượt scan nó mất 16 điểm. Trung bình dài che đi các đợt chậm ngắn.
2. **Clock-sweep không chống scan.** Nó gần như trùng LRU ở mọi cột. Đây là lý do PostgreSQL cần vòng buffer.
3. **Chạm liên tiếp lừa được mọi thuật toán "thăng cấp ở lần chạm thứ hai":** chèn giữa không cửa sổ, ARC và LIRS đều rơi về mức LRU hoặc thấp hơn. 2Q và chèn giữa có cửa sổ thời gian thì không.
4. **Vòng lặp lớn hơn cache** là trường hợp xấu nhất của recency: page vừa bị đuổi đúng là page sắp cần. LRU, clock, chèn giữa và ARC đều 0%. LIRS giữ 990 page LIR đứng yên và đạt 80,9%.
5. Không thuật toán nào thắng ở mọi cột.

Giới hạn của mô phỏng: một luồng, không có page bẩn, không có pin, "thời gian" tính bằng số lần truy cập; ARC và LIRS do tôi cài theo mô tả công khai của thuật toán, có thể khác các bản cài trong sản phẩm.

---

## 7. Những vấn đề hóc búa

### 7.1 Hit ratio 99% và vì sao nó không nói lên điều gì

**Hiện tượng.** Dashboard báo buffer hit ratio 99,2% nhưng người dùng than chậm.

**Nguyên nhân ở mức phép tính.** Hit ratio = trúng ÷ (trúng + trượt), đếm theo **lần truy cập page**.

- *Số trượt mới là thứ tốn thời gian.* Từ 99% lên 99,9% nghe như cải thiện 0,9 điểm, thực tế là **giảm 10 lần** số lần trượt.
- *Một truy vấn chạm nhiều page.* Truy vấn chạm 100 page, mỗi lần trúng với xác suất 99%: xác suất **không trượt lần nào** là 0,99^100 ≈ 36,6%. Ở 99,9% là 90,5%. Người dùng cảm nhận theo truy vấn, không theo page.
- *Page nóng nhất thống trị tử số.* Gốc và các tầng trên của một B-tree được chạm ở mọi lần tra cứu và luôn trúng. Một lần tra index 4 tầng có 3 lần trúng chắc chắn; nếu page lá và page heap luôn trượt thì hit ratio vẫn là 3/5 = 60% dù **mọi** truy vấn đều phải đọc đĩa hai lần.
- *Kế hoạch tồi làm đẹp con số.* Một nested loop quét đi quét lại bảng nhỏ trong RAM sinh hàng triệu lần trúng.
- *Trượt không đồng nghĩa với I/O.* Với PostgreSQL, trượt ở buffer pool có thể được page cache của kernel phục vụ. Hit ratio của database không thấy tầng đó.

**Đo đúng.** Số trượt mỗi giây và thời gian đọc (`track_io_timing`, `pg_stat_io`, `pg_stat_statements` với `shared_blks_read` và `shared_blk_read_time` (trước PostgreSQL 17 tên là `blk_read_time`) [PSS]) theo từng truy vấn; phân vị độ trễ. Hit ratio chỉ đáng xem khi nó **thay đổi**.

### 7.2 Scan cỡ vừa lọt lưới vòng buffer

**Hiện tượng (Lab 1, chạy thật).** `shared_buffers = 32MB` (4096 buffer). Sau khi chạy `pgbench -S`, bảng `pgbench_accounts` có 2627 buffer trong cache. Quét tuần tự ba bảng, mỗi bảng 824 page (6,4 MB), xong thì `pgbench_accounts` chỉ còn **320** buffer.

**Nguyên nhân.** Vòng buffer chỉ dùng cho bảng lớn; ba bảng này dưới ngưỡng nên đi qua clock-sweep bình thường (ngưỡng là một phần tư `shared_buffers` [HP]). Các page heap của tải chính có usage count trung bình 0,60, tức phần lớn ở mức 0 hoặc 1, nên bị chọn làm nạn nhân trước.

**Điều clock-sweep làm đúng.** Index `pgbench_accounts_pkey` (count trung bình 3,19) chỉ giảm từ 1340 xuống 1164 buffer: page thật sự nóng sống sót. Nhưng count trung bình của nó tụt còn 1,79 và không còn buffer nào ở mức 5: một lượt scan nữa là tới lượt chúng.

**Thực tế.** Nhiều truy vấn quét bảng cỡ vừa chạy liên tục có thể làm nguội buffer pool mà không scan nào đủ lớn để dùng vòng. Phát hiện bằng `pg_buffercache_usage_counts()` theo thời gian [P13]; xử lý bằng index phù hợp hoặc chuyển tải phân tích sang replica.

### 7.3 Chạm liên tiếp (correlated references)

**Hiện tượng.** Hệ thống dùng một thuật toán "kháng scan" vẫn bị scan làm nguội cache.

**Nguyên nhân.** Thuật toán coi lần chạm thứ hai là bằng chứng page nóng. Nhưng đọc 50 hàng trên một page là 50 lần chạm trong vài micro-giây, không phải 50 lần "dùng lại". Bài báo LRU-K (O'Neil và cộng sự, SIGMOD 1993 [LK]) gọi đây là *correlated references* và đề xuất bỏ qua các lần chạm trong một khoảng thời gian ngắn.

**Ai xử lý thế nào.** InnoDB: `innodb_old_blocks_time`. [M11] Oracle: touch count chỉ tăng mỗi ba giây. [O3] 2Q: trúng trong `A1in` không thăng cấp. PostgreSQL: trong một lần quét, backend giữ pin trên page đang đọc nên nhiều hàng cùng page chỉ là một lần pin [HP]; nhưng các lần pin riêng rẽ sát nhau vẫn đẩy count lên.

**Bài học thiết kế.** Khi tự viết cache ở tầng ứng dụng với ARC hay LRU-2, cùng một yêu cầu đọc một khoá nhiều lần sẽ lừa được thuật toán; cần khử trùng lặp trong phạm vi một yêu cầu.

### 7.4 Bộ đếm bão hoà và buffer pool rất lớn

**Hiện tượng.** Trên buffer pool hàng chục GB, đôi lúc một backend mất nhiều thời gian CPU chỉ để tìm nạn nhân.

**Nguyên nhân.** Nếu phần lớn buffer có count 5, kim phải đi qua mỗi buffer tới 5 lần giảm trước khi có cái về 0. Mã nguồn nêu đúng giới hạn: tới `BM_MAX_USAGE_COUNT + 1` vòng trọn mảng. [P11] Với 8 triệu buffer (64 GB), đó là hàng chục triệu lần chạm bộ nhớ. Mặt khác, trần 5 nghĩa là page được dùng 5 lần và page được dùng 5 triệu lần trông như nhau: độ phân giải tần suất rất thô.

**Giới hạn còn lại.** Đây là đánh đổi cố ý của thiết kế, không phải lỗi. PostgreSQL không có danh sách ma, nên một page vừa bị đuổi rồi được nạp lại bắt đầu từ count thấp, không có "trí nhớ" là nó vừa bị đuổi nhầm.

**Đo.** Phân phối của `pg_buffercache_usage_counts()` [P13]: dồn hết ở 5 là dấu hiệu bão hoà; dồn hết ở 0–1 nghĩa là buffer pool đang bị khuấy hoặc lớn hơn nhiều so với working set.

### 7.5 Khởi động lạnh

**Hiện tượng.** Sau restart hoặc failover, hệ thống chậm nhiều phút dù cấu hình y hệt.

**Nguyên nhân.** Buffer pool trống. Mỗi page của working set phải trượt một lần, và trượt trên đường tra cứu ngẫu nhiên là đọc ngẫu nhiên. Với engine buffered, restart riêng database vẫn còn page cache của kernel ấm; failover sang máy khác thì lạnh cả hai tầng.

**Cách xử lý.** PostgreSQL có `pg_prewarm`: nạp một quan hệ vào page cache của OS (`prefetch`, `read`) hoặc vào buffer pool (`buffer`, mặc định). Khi nạp qua `shared_preload_libraries`, worker *autoprewarm* định kỳ (mặc định 300 giây) ghi danh sách block đang ở trong shared buffers ra file `autoprewarm.blocks` và nạp lại sau restart. [P12]

**Giới hạn.** Dữ liệu được prewarm không được bảo vệ đặc biệt: hoạt động khác có thể đuổi nó ngay, và prewarm nhiều hơn sức chứa thì chính nó tự đuổi phần đã nạp. Tài liệu vì thế nói prewarm hữu ích nhất lúc khởi động, khi cache còn trống. [P12] Danh sách block là của **máy cũ**; replica vừa được đưa lên làm primary có thể có working set khác.

### 7.6 Vòng lặp lớn hơn cache một chút

**Hiện tượng.** Tăng buffer pool 10% làm một truy vấn nhanh gấp nhiều lần; hoặc ngược lại, dữ liệu tăng 10% làm nó chậm đi nhiều lần.

**Nguyên nhân.** Truy vấn lặp qua một tập page (nested loop quét lại bảng trong, job chạy theo lô quét cùng một khoảng) lớn hơn cache một chút. Với LRU và clock, page bị đuổi luôn là page sắp cần: hit ratio rơi từ gần 100% xuống gần 0% ngay khi tập vượt cache (cột cuối của bảng mô phỏng). Đây là "vách đá" của mọi thuật toán thuần recency.

**Xử lý.** Nhận diện bằng mẫu "số đọc nhảy vọt khi dữ liệu vượt một ngưỡng"; sửa ở tầng kế hoạch truy vấn (hash join thay nested loop, index phù hợp), không sửa được bằng tham số thay trang.

---

## 8. Working set và chọn kích thước buffer pool

**Working set** (Denning, 1968 [DN]) là tập page được tham chiếu trong một cửa sổ thời gian gần nhất. Buffer pool nhỏ hơn working set thì hệ thống **thrash**: liên tục đuổi page sắp cần. Lớn hơn working set thì phần dư không đem lại gì, và với engine buffered còn lấy RAM của page cache.

Cách ước lượng thực dụng trên PostgreSQL:

1. Chụp `pg_buffercache_usage_counts()` nhiều lần ở giờ cao điểm. [P13] Theo đánh giá của tôi, số buffer có count ≥ 2 là một chỉ dấu thô cho phần working set đang nóng (không phải một cận đúng đắn về toán).
2. Theo dõi tốc độ cấp phát buffer mới (`buffers_alloc`) so với kích thước pool: mỗi giây thay bao nhiêu phần trăm pool?
3. Thay đổi `shared_buffers` có kiểm soát và đo **số đọc mỗi giây và độ trễ**, không đo hit ratio.

Khung nhìn `pg_buffercache` không lấy khoá của buffer manager nên kết quả không nhất quán tuyệt đối giữa các buffer; hai hàm tóm tắt rẻ hơn nhiều so với khung nhìn đầy đủ. [P13]

---

## 9. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16**, `shared_buffers = 32MB`, và Python 3 cho trình mô phỏng (hạt giống cố định, kết quả lặp lại được).

### Lab 1 — Phân phối usage count trước và sau scan

```bash
pgbench -i -s 5; pgbench -S -c 2 -T 4          # tải tra cứu theo khoá chính
psql -c "CREATE TABLE m1 AS SELECT g id, repeat(md5(g::text),3) pad FROM generate_series(1,50000) g;
         CREATE TABLE m2 AS SELECT * FROM m1; CREATE TABLE m3 AS SELECT * FROM m1; VACUUM m1; VACUUM m2; VACUUM m3;"
```
```sql
SELECT c.relname, count(*) bufs, round(avg(usagecount),2) avg_usage,
       count(*) FILTER (WHERE usagecount = 5) u5
FROM pg_buffercache b JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
WHERE c.relname IN ('pgbench_accounts','pgbench_accounts_pkey','m1','m2','m3') GROUP BY 1;
SELECT * FROM pg_buffercache_usage_counts();
SET max_parallel_workers_per_gather = 0;
SELECT count(*) FROM m1; SELECT count(*) FROM m2; SELECT count(*) FROM m3;   -- mỗi bảng 824 page
```

| | Trước scan | Sau scan |
|---|---|---|
| `pgbench_accounts` (heap) | 2627 buffer, count TB 0,60 | **320** buffer, count TB 0,07 |
| `pgbench_accounts_pkey` | 1340 buffer, count TB 3,19, 238 buffer ở mức 5 | 1164 buffer, count TB 1,79, 0 buffer ở mức 5 |
| `m1`, `m2`, `m3` | — | 824 buffer mỗi bảng |
| Buffer theo count 0/1/2/3/4/5 | 1280 / 1449 / 345 / 315 / 444 / 263 | 1442 / 1799 / 437 / 343 / 24 / 51 |

Sau cả lab, `pg_stat_database` báo `blks_hit = 1 744 987`, `blks_read = 182 010`, tức hit ratio **90,55%**, một con số trung bình không cho thấy việc `pgbench_accounts` vừa mất 88% chỗ trong cache.

### Lab 2 — Trình mô phỏng

Lưu phụ lục thành `cachesim.py`, chạy `python3 cachesim.py` (khoảng 15 giây). Kết quả là bảng ở mục 6. Bài tập gợi ý: đổi trần `MAXU` của clock-sweep thành 1 (thành thuật toán clock "cơ hội thứ hai" cổ điển) và 50; đổi `hir_pct` của LIRS; đổi tham số Zipf thành 0,7 và 1,3.

---

## 10. Hiểu lầm thường gặp

> [!question]- "PostgreSQL dùng LRU?"
> Không. Nó dùng clock-sweep với usage count trần 5, không có danh sách LRU nào. [P3][P11]

> [!question]- "Clock-sweep chống được full scan?"
> Tự nó thì không; mô phỏng cho kết quả gần trùng LRU. Thứ chống scan là vòng buffer riêng của các thao tác quét lớn. [P3]

> [!question]- "ARC luôn tốt hơn LRU?"
> Trên tải Zipf và scan một lần chạm thì có. Với scan chạm mỗi page nhiều lần liên tiếp nó rơi về gần LRU, và với vòng lặp lớn hơn cache nó cũng 0% như LRU (bảng mục 6).

> [!question]- "Hit ratio cao nghĩa là buffer pool đủ lớn?"
> Hit ratio bị các page nóng nhất thống trị và không thấy tầng page cache. Xem số trượt mỗi giây và thời gian đọc.

> [!question]- "Buffer pool lớn hơn dữ liệu thì không cần quan tâm thay trang?"
> Đúng về mặt đuổi page, nhưng vẫn còn khởi động lạnh, và với clock-sweep trên pool rất lớn, chi phí quét vẫn tồn tại khi có khuấy.

> [!question]- "`pg_prewarm` giữ dữ liệu trong cache?"
> Nó chỉ nạp. Dữ liệu đã nạp bị đuổi như mọi page khác. [P12]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Cache 3 khung, dãy truy cập A B C A D A E A. LRU trượt mấy lần? Page nào còn lại?
> A, B, C trượt (3). A trúng. D trượt, đuổi B. A trúng. E trượt, đuổi C. A trúng. Tổng 5 lần trượt; còn lại D, E, A.

> [!question]- Câu 2. Vì sao tăng `BM_MAX_USAGE_COUNT` lên 100 không phải là cải tiến miễn phí?
> Độ phân giải tần suất tốt hơn, nhưng một page từng rất nóng rồi nguội sẽ chiếm chỗ qua 100 vòng quét, và tìm nạn nhân có thể mất tới 101 vòng trọn mảng. [P11]

> [!question]- Câu 3. InnoDB với `innodb_old_blocks_pct = 37`. Một lượt quét bảng lớn gấp 10 lần buffer pool chiếm tối đa bao nhiêu phần buffer pool, nếu không page nào được chạm lại sau cửa sổ thời gian?
> Tối đa 37%, tức nửa old. Nửa new (63%) không bị ảnh hưởng.

> [!question]- Câu 4. Truy vấn chạm 20 page. Hit ratio theo page là 95%. Xác suất truy vấn không phải đọc đĩa lần nào?
> 0,95^20 ≈ 35,8%. Gần hai phần ba số truy vấn có ít nhất một lần trượt.

> [!question]- Câu 5. Vì sao danh sách ma (ghost list) giúp được mà không cần giữ dữ liệu?
> Nó chỉ cần trả lời "page này có vừa bị đuổi không". Nếu có, lần đuổi đó là sai và thuật toán điều chỉnh (ARC đổi mục tiêu, 2Q thăng cấp thẳng vào `Am`). Chi phí là vài chục byte mỗi khoá thay vì cả page.

> [!question]- Câu 6. Trong Lab 1, vì sao page index sống sót còn page heap thì không?
> Mỗi lần tra cứu đi qua cùng vài page tầng trên của index, nên count của chúng lên cao; page heap trải trên 100 000 tài khoản mỗi scale, mỗi page hiếm khi được chạm hai lần, count ở mức 0–1 và bị kim chọn trước.

---

## 12. Checklist thực hành

- [ ] Biết engine mình dùng thuật toán thay trang nào và cơ chế chống scan của nó là gì.
- [ ] Dashboard có **số đọc mỗi giây** và **thời gian đọc**, không chỉ hit ratio.
- [ ] Đã xem phân phối usage count (hoặc tỷ lệ young/not-young của InnoDB) ở giờ cao điểm.
- [ ] Tải phân tích quét lớn chạy ở replica hoặc ngoài giờ, hoặc đã kiểm chứng cơ chế chống scan hoạt động.
- [ ] Có phương án khởi động lạnh: `pg_prewarm`/autoprewarm hoặc tương đương, và biết giới hạn của nó.
- [ ] Mọi thay đổi kích thước buffer pool được đánh giá bằng độ trễ và số đọc, có so trước sau.

---

## Phụ lục: `cachesim.py`

```python
#!/usr/bin/env python3
"""Mo phong thay trang: LRU, clock-sweep (kieu PostgreSQL), LRU midpoint (kieu InnoDB), 2Q, ARC, LIRS.
Moi policy co ham access(key)->bool (True = hit). Don vi thoi gian = so lan truy cap."""
import random, bisect, itertools
from collections import OrderedDict

class LRU:
    def __init__(s,c): s.c=c; s.d=OrderedDict()
    def access(s,k):
        if k in s.d: s.d.move_to_end(k); return True
        if len(s.d)>=s.c: s.d.popitem(last=False)
        s.d[k]=1; return False

class ClockSweep:
    """usage_count tang khi truy cap (tran MAXU), kim quet giam dan; chon khung co count 0. Trang moi vao voi count 1."""
    MAXU=5
    def __init__(s,c): s.c=c; s.slot=[None]*c; s.u=[0]*c; s.pos={}; s.hand=0; s.used=0
    def access(s,k):
        i=s.pos.get(k)
        if i is not None:
            if s.u[i]<s.MAXU: s.u[i]+=1
            return True
        if s.used<s.c: i=s.used; s.used+=1
        else:
            while True:
                i=s.hand; s.hand=(s.hand+1)%s.c
                if s.u[i]==0: break
                s.u[i]-=1
            del s.pos[s.slot[i]]
        s.slot[i]=k; s.u[i]=1; s.pos[k]=i; return False

class Midpoint:
    """Hai danh sach new/old. Trang moi vao dau 'old'. Truy cap trang trong 'old' -> chuyen len 'new'
    chi khi da o trong 'old' it nhat old_time don vi (innodb_old_blocks_time). old chiem old_pct."""
    def __init__(s,c,old_pct=0.37,old_time=0): s.c=c; s.oc=max(1,int(c*old_pct)); s.t=0; s.old_time=old_time; s.new=OrderedDict(); s.old=OrderedDict()
    def access(s,k):
        s.t+=1
        if k in s.new: s.new.move_to_end(k); return True
        if k in s.old:
            if s.t-s.old[k]>=s.old_time:
                del s.old[k]; s.new[k]=1; s._bal()
            return True
        if len(s.new)+len(s.old)>=s.c: s.old.popitem(last=False)
        s.old[k]=s.t; return False
    def _bal(s):
        while len(s.new)>s.c-s.oc:
            k,_=s.new.popitem(last=False); s.old[k]=s.t-10**9   # tut tu new xuong old, coi nhu da "du tuoi"

class TwoQ:
    """2Q day du: A1in FIFO (25%), A1out ghost (50%), Am LRU. Hit trong A1in KHONG thang cap."""
    def __init__(s,c): s.c=c; s.kin=max(1,c//4); s.kout=max(1,c//2); s.a1in=OrderedDict(); s.a1out=OrderedDict(); s.am=OrderedDict()
    def _reclaim(s):
        if len(s.a1in)+len(s.am)<s.c: return
        if len(s.a1in)>s.kin or not s.am:
            k,_=s.a1in.popitem(last=False); s.a1out[k]=1
            if len(s.a1out)>s.kout: s.a1out.popitem(last=False)
        else: s.am.popitem(last=False)
    def access(s,k):
        if k in s.am: s.am.move_to_end(k); return True
        if k in s.a1in: return True
        if k in s.a1out:
            del s.a1out[k]; s._reclaim(); s.am[k]=1; return False
        s._reclaim(); s.a1in[k]=1; return False

class ARC:
    def __init__(s,c): s.c=c; s.p=0; s.t1=OrderedDict(); s.t2=OrderedDict(); s.b1=OrderedDict(); s.b2=OrderedDict()
    def _replace(s,k):
        if s.t1 and (len(s.t1)>s.p or (k in s.b2 and len(s.t1)==s.p)):
            o,_=s.t1.popitem(last=False); s.b1[o]=1
        else:
            o,_=s.t2.popitem(last=False); s.b2[o]=1
    def access(s,k):
        c=s.c
        if k in s.t1: del s.t1[k]; s.t2[k]=1; return True
        if k in s.t2: s.t2.move_to_end(k); return True
        if k in s.b1:
            s.p=min(c,s.p+max(1,len(s.b2)//max(1,len(s.b1)))); s._replace(k); del s.b1[k]; s.t2[k]=1; return False
        if k in s.b2:
            s.p=max(0,s.p-max(1,len(s.b1)//max(1,len(s.b2)))); s._replace(k); del s.b2[k]; s.t2[k]=1; return False
        l1=len(s.t1)+len(s.b1)
        if l1==c:
            if len(s.t1)<c: s.b1.popitem(last=False); s._replace(k)
            else: s.t1.popitem(last=False)
        else:
            tot=l1+len(s.t2)+len(s.b2)
            if tot>=c:
                if tot==2*c: s.b2.popitem(last=False)
                s._replace(k)
        s.t1[k]=1; return False

class LIRS:
    """Stack S (LIR + HIR gan day, ca non-resident) va hang Q (HIR resident). HIR chiem hir_pct cache."""
    L,H,N=0,1,2
    def __init__(s,c,hir_pct=0.01): s.c=c; s.hc=max(1,int(c*hir_pct)); s.lc=c-s.hc; s.S=OrderedDict(); s.Q=OrderedDict(); s.st={}; s.nl=0
    def _prune(s):
        while s.S:
            k=next(iter(s.S))
            if s.st.get(k)==s.L: break
            del s.S[k]
            if s.st.get(k)==s.N: del s.st[k]
    def _demote(s):
        k=next(iter(s.S)); del s.S[k]; s.st[k]=s.H; s.Q[k]=1; s.nl-=1; s._prune()
    def access(s,k):
        t=s.st.get(k)
        if t==s.L:
            s.S.move_to_end(k); s._prune(); return True
        if t==s.H:
            if k in s.S:
                s.S.move_to_end(k); s.st[k]=s.L; s.nl+=1; del s.Q[k]; s._demote()
            else:
                s.S[k]=1; s.Q.move_to_end(k)
            return True
        if s.nl<s.lc and t is None:
            s.st[k]=s.L; s.nl+=1; s.S[k]=1; return False
        if len(s.Q)>=s.hc:
            o,_=s.Q.popitem(last=False)
            if o in s.S: s.st[o]=s.N
            else: del s.st[o]
        if t==s.N:
            s.S.move_to_end(k); s.st[k]=s.L; s.nl+=1; s._demote()
        else:
            s.st[k]=s.H; s.S[k]=1; s.Q[k]=1
        if len(s.S)>3*s.c:                      # chan kich thuoc stack: bo non-resident cu nhat
            for o in list(itertools.islice(s.S,0,len(s.S)-3*s.c+64)):
                if s.st.get(o)==s.N: del s.S[o]; del s.st[o]
        return False

def zipf_sampler(n,a,rng):
    w=[1/(i+1)**a for i in range(n)]; cum=list(itertools.accumulate(w)); tot=cum[-1]
    perm=list(range(n)); rng.shuffle(perm)
    return lambda: perm[bisect.bisect_left(cum,rng.random()*tot)]

def workload(kind,rng,N=20000,R=300000):
    z=zipf_sampler(N,1.0,rng); scan_base=10**6
    for i in range(R):
        yield ('oltp',z())
        if kind in('scan','scan3') and i and i%10000==0:
            for p in range(5000):
                for _ in range(3 if kind=='scan3' else 1): yield ('scan',scan_base+p)
            scan_base+=5000

def loop_workload(n_loop,R):
    for i in range(R): yield ('oltp',i%n_loop)

def run(mk,gen,window=False):
    pol=mk(); h={'oltp':[0,0],'scan':[0,0]}; w=[0,0]; left=0; prev='oltp'
    for kind,k in gen:
        r=pol.access(k); h[kind][1]+=1; h[kind][0]+=r
        if prev=='scan' and kind=='oltp': left=1000
        if kind=='oltp' and left>0: w[0]+=r; w[1]+=1; left-=1
        prev=kind
    o=h['oltp']; return 100*w[0]/w[1] if window else 100*o[0]/o[1]

C=1000
POL=[("LRU",lambda:LRU(C)),("Clock-sweep (max 5)",lambda:ClockSweep(C)),("Midpoint 37%, time=0",lambda:Midpoint(C)),
     ("Midpoint 37%, time=50",lambda:Midpoint(C,0.37,50)),("2Q",lambda:TwoQ(C)),("ARC",lambda:ARC(C)),("LIRS (HIR 1%)",lambda:LIRS(C))]
print(f"{'policy':24s}{'zipf':>9s}{'+scan x1':>10s}{'1000 sau scan':>15s}{'+scan x3':>10s}{'loop 1200':>11s}")
for name,mk in POL:
    r=[run(mk,workload(k,random.Random(7))) for k in('zipf','scan','scan3')]
    r.append(run(mk,loop_workload(1200,60000))); w=run(mk,workload('scan',random.Random(7)),True)
    print(f"{name:24s}{r[0]:8.2f}%{r[1]:9.2f}%{w:14.2f}%{r[2]:9.2f}%{r[3]:10.2f}%")
```

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng tầng L1: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]] · [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Thuật toán clock-sweep: tăng count khi pin, kim `nextVictimBuffer`, giảm count khi quét, `buffer_strategy_lock`; vòng buffer 256 kB; background writer đi trước kim | P3 |
| `BM_MAX_USAGE_COUNT = 5` và chú thích về đánh đổi; trạng thái 32-bit gồm 18 bit refcount, 4 bit usage count, 10 bit cờ | P11 |
| `pg_prewarm`: ba chế độ, autoprewarm, `autoprewarm.blocks`, chu kỳ 300 giây, không bảo vệ khỏi bị đuổi | P12 |
| `pg_buffercache`, `pg_buffercache_summary()`, `pg_buffercache_usage_counts()`; không lấy khoá nên không nhất quán tuyệt đối | P13 |
| InnoDB: danh sách new/old, 3/8, chèn điểm giữa, truy cập trong old làm page young | M1 |
| `innodb_old_blocks_pct` mặc định 37 (5–95); `innodb_old_blocks_time` mặc định 1000 ms và ý nghĩa; khuyến nghị chỉnh | M11 |
| Oracle: LRU nóng/lạnh, touch count và quy tắc ba giây; full scan chèn giữa/cuối; direct path read; các buffer pool | O3 |
| ARC: T1, T2, B1, B2, mục tiêu tự điều chỉnh; bằng sáng chế 2006; PostgreSQL 8.0.0; ZFS | W2 |
| LIRS: xếp hạng theo khoảng cách giữa hai lần dùng; LIR/HIR; stack S và hàng Q; nơi triển khai; CLOCK-Pro | W3 |
| Bảng mô phỏng ở mục 6 và mọi con số trích từ nó | Trình mô phỏng do tôi viết, chạy ngày 2026-12-23 (mã ở phụ lục) |
| Số liệu Lab 1 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Thuật toán tối ưu của Belady | ARP |
| 2Q; LRU-K và correlated references; working set | Q2, LK, DN |
| Kim tiến bằng phép cộng nguyên tử; kích thước vòng theo phiên bản; trạng thái 64-bit ở nhánh 19 | FL, P19 |
| Ngưỡng dùng vòng buffer; một lần pin cho mỗi page khi quét | HP |
| LIRS trong NDB | PGM |
| Tên cột thời gian đọc của `pg_stat_statements` | PSS |

### Danh mục nguồn

- **P3** — PostgreSQL source, `src/backend/storage/buffer/README` (nhánh master): https://raw.githubusercontent.com/postgres/postgres/master/src/backend/storage/buffer/README
- **P11** — PostgreSQL source, `src/include/storage/buf_internals.h` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/storage/buf_internals.h
- **P12** — PostgreSQL docs, *pg_prewarm*: https://www.postgresql.org/docs/current/pgprewarm.html
- **P13** — PostgreSQL docs, *pg_buffercache*: https://www.postgresql.org/docs/current/pgbuffercache.html
- **M1** — MySQL 8.4, *Buffer Pool*: https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool.html
- **M11** — MySQL 8.4, *Making the Buffer Pool Scan Resistant*: https://dev.mysql.com/doc/refman/8.4/en/innodb-performance-midpoint_insertion.html
- **O3** — Oracle Database Concepts 19c, *Memory Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/memory-architecture.html
- **W2** — Wikipedia, *Adaptive replacement cache*: https://en.wikipedia.org/wiki/Adaptive_replacement_cache
- **W3** — Wikipedia, *LIRS caching algorithm*: https://en.wikipedia.org/wiki/LIRS_caching_algorithm
- **FL** — PostgreSQL source `freelist.c` (REL_16_STABLE; đối chiếu thêm REL_18_STABLE, REL_19_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/buffer/freelist.c
- **P19** — `buf_internals.h` (REL_19_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/storage/buf_internals.h
- **HP** — `heapam.c` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/heap/heapam.c
- **PGM** — MySQL source `pgman.hpp` (NDB, nhánh 8.4): https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/ndb/src/kernel/blocks/pgman.hpp
- **PSS** — tài liệu `pg_stat_statements` (mã nguồn SGML): https://raw.githubusercontent.com/postgres/postgres/master/doc/src/sgml/pgstatstatements.sgml
- **ARP** — Megiddo & Modha, *ARC: A Self-Tuning, Low Overhead Replacement Cache*, FAST 2003: https://www.usenix.org/legacy/events/fast03/tech/full_papers/megiddo/megiddo.pdf
- **Q2** — Johnson & Shasha, *2Q*, VLDB 1994: https://www.vldb.org/conf/1994/P439.PDF
- **LK** — O'Neil, O'Neil & Weikum, *The LRU-K Page Replacement Algorithm*, SIGMOD 1993: https://pages.cs.wisc.edu/~yxy/cs764-f20/papers/LRU-k.pdf
- **DN** — P. Denning, *Thrashing: Its Causes and Prevention*, 1968: https://cs.uwaterloo.ca/~brecht/courses/epfl/Possible-Readings/vm-and-gc/thrashing-denning-afips-1968.pdf
- Bài báo trích theo tên, không mở trong đợt này: Jiang & Zhang, *LIRS: An Efficient Low Inter-reference Recency Set Replacement Policy*, SIGMETRICS 2002.

> Lưu ý trung thực: (1) Bảng mô phỏng là kết quả của **mã do tôi viết**, không phải số liệu từ bài báo hay từ sản phẩm; các bản cài ARC và LIRS của tôi dựa trên hiểu biết về thuật toán và mô tả ở [W2][W3], chưa được đối chiếu từng dòng với bài báo gốc. Kết luận định tính (ai bị lừa bởi mẫu nào) đáng tin hơn con số tuyệt đối. (2) Trong mô phỏng, "cửa sổ 50" của chèn giữa tính bằng số lần truy cập, không phải mili-giây; và clock-sweep cho page mới vào với count 1 là giả định của tôi về hành vi PostgreSQL. (3) Mô phỏng clock-sweep **không** gồm vòng buffer, nên nó cho thấy điểm yếu của riêng thuật toán, không phải hành vi của PostgreSQL trước scan lớn. (4) Trang [W3] không nêu tỷ lệ HIR 1%; con số đó là tham số tôi chọn theo khuyến nghị thường gặp. (5) Trang [W2] không nêu năm công bố ARC; năm 2003 lấy từ bài báo gốc [ARP]. (6) Lab 1 dùng buffer pool rất nhỏ (32 MB) để hiện tượng dễ thấy; tỷ lệ trên hệ thống thật sẽ khác.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16 Nén và mã hoá dữ liệu trong database]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18 Mô hình lỗi và kiểm chứng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16 Nén và mã hoá dữ liệu trong database]] · [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 Redis: kiến trúc và cơ chế bên trong]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
