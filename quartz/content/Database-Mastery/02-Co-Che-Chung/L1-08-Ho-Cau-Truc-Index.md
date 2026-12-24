---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, index, b-tree, hash-index, bitmap-index, inverted-index, gin, gist, r-tree, brin, bloom-filter, skiplist, learned-index, learning]
aliases: [Index structures, B+tree, Hash index, Bitmap index, Inverted index, GiST, BRIN, Zone map, Bloom filter, Ribbon filter, Learned index, Họ cấu trúc index]
---

# L1-08 — Họ cấu trúc index

> **Bài này dành cho ai?** Bạn tạo index B-tree hằng ngày, nhưng muốn có một bản đồ đầy đủ: mỗi cấu trúc index trả lời được loại câu hỏi nào, tốn gì khi ghi, và trong tình huống nào thêm index làm hệ thống **chậm đi**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Liên quan: optimizer quyết định có dùng index hay không ở [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer]]; cách engine dùng index trong join ở [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao B+tree là mặc định của gần như mọi database, và nó **không** làm được gì?
> 2. Hash index tra O(1), sao hiếm khi được chọn thay B-tree?
> 3. Một index 32 kB có thể thay một index 64 MB trong điều kiện nào, và khi nào nó vô dụng hoàn toàn?
> 4. Vì sao index trên cột có 5 giá trị gần như vô ích ở PostgreSQL nhưng lại là thế mạnh của bitmap index trong kho dữ liệu?
> 5. Bloom filter không tìm được dữ liệu; vậy nó tăng tốc cái gì?
> 6. Thêm một index làm chi phí ghi tăng bao nhiêu, và làm mất tối ưu nào của `UPDATE`?

> [!summary] TL;DR (8 dòng)
> 1. Index là cấu trúc **dư thừa** đổi chi phí ghi và dung lượng lấy tốc độ đọc. Mỗi cấu trúc tối ưu cho một **dạng vị từ**.
> 2. **B+tree**: bằng, range, tiền tố, thứ tự. Chiều cao logarit với cơ số vài trăm. Mặc định vì làm được nhiều việc nhất.
> 3. **Hash**: chỉ bằng. Không thứ tự, không range.
> 4. **Bitmap**: cột ít giá trị, kết hợp nhiều điều kiện; rất đắt khi ghi đồng thời.
> 5. **Inverted (GIN)**: "hàng nào chứa phần tử này": full-text, mảng, JSON. Một hàng sinh nhiều entry.
> 6. **GiST / R-tree**: giao, chứa, gần nhất trong không gian nhiều chiều.
> 7. **BRIN / zone map**: tóm tắt min/max cho từng dải trang; cực nhỏ, chỉ hiệu quả khi giá trị tương quan với vị trí vật lý.
> 8. **Bloom filter và họ hàng**: trả lời "chắc chắn không có" để **bỏ qua** việc đọc; không định vị dữ liệu.

---

## 0. Ẩn dụ: các loại mục lục của một thư viện

| Trong thư viện | Cấu trúc index |
|---|---|
| Tủ phiếu xếp theo tên sách, có ngăn chia theo chữ cái | B+tree |
| Bảng "mã sách → số kệ" tra thẳng, không theo thứ tự nào | Hash index |
| Tờ đánh dấu: mỗi thể loại một dãy ô, ô nào tô là sách đó thuộc thể loại | Bitmap index |
| Bảng tra từ khoá ở cuối sách: từ → các trang có từ đó | Inverted index |
| Sơ đồ toà nhà: tầng → phòng → kệ, mỗi mức là một vùng bao vùng con | R-tree |
| Nhãn dán đầu mỗi dãy kệ: "sách nhập từ tháng 1 đến tháng 3" | BRIN / zone map |
| Tờ ghi chú ở cửa kho: "kho này chắc chắn không có sách X" | Bloom filter |

Mỗi loại mục lục phải được cập nhật khi có sách mới. Thư viện có mười loại mục lục thì nhập một cuốn sách tốn mười lần ghi sổ.

---

## 1. Phạm vi và phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Mô tả các loại index của PostgreSQL lấy từ tài liệu "current" (PostgreSQL 19). [I1]–[I6]
> - Lab chạy trên **PostgreSQL 16.16**. Bảng thử có 3 triệu hàng, heap 404 MB.
> - Bitmap index mô tả theo Oracle Database 19c Concepts. [O2] Bloom và Ribbon filter theo wiki của RocksDB. [R1]
> - Learned index: chỉ trình bày ý tưởng theo bài báo gốc [KR]; tôi không khảo sát mức độ triển khai trong sản phẩm.

Hai khái niệm dùng suốt bài:

- **Index sơ cấp và thứ cấp.** Ở PostgreSQL, bảng là heap không có thứ tự; mọi index đều là thứ cấp và trỏ tới vị trí vật lý của hàng. Ở Oracle, *index-organized table* lưu cả hàng ngay trong một B-tree theo khoá chính [O2]; InnoDB của MySQL cũng theo hướng này (clustered index chứa dữ liệu hàng). [M1]
- **Index có mất mát (lossy).** Index trả về tập ứng viên **chứa** kết quả đúng nhưng có thể thừa; engine phải kiểm lại từng hàng (`Recheck Cond`). Hash index của PostgreSQL, BRIN và Bloom đều thuộc loại này. [I3][I5]

---

## 2. B+tree

![[Database-Mastery/assets/dbm-l1-08-bplus-tree.svg]]

### 2.1 Cấu trúc

Cây cân bằng, mỗi nút là một trang đĩa. Trang nội bộ chỉ chứa khoá phân cách và con trỏ xuống tầng dưới; trang lá chứa khoá kèm con trỏ tới hàng. Trong PostgreSQL, hơn 99% số trang của một B-tree thường là trang lá, mỗi tầng là một danh sách liên kết đôi, và có một *metapage* ở đầu file. [I2]

Vì mỗi trang chứa hàng trăm khoá, chiều cao tăng rất chậm: với hệ số phân nhánh f, cây cao h chứa khoảng f^h khoá. ◇ Trong lab, index trên cột `id` (3 triệu khoá `bigint`) nặng 64 MB.

### 2.2 Trả lời được gì

Toán tử `<  <=  =  >=  >`, kéo theo `BETWEEN`, `IN`, `IS NULL`, và `LIKE 'abc%'` (mẫu neo ở đầu; nếu database không dùng collation C thì cần index với `text_pattern_ops` hoặc `varchar_pattern_ops`). B-tree còn trả dữ liệu theo thứ tự, nên phục vụ `ORDER BY` và merge join mà không cần sort. [I1]

Không trả lời được: `LIKE '%abc'` [I1], "chứa phần tử", khoảng cách trong không gian; và với index nhiều cột, điều kiện không ràng buộc cột dẫn đầu chỉ dùng được index một cách kém hiệu quả (mục 9.5).

### 2.3 Ghi vào B+tree

Chèn một khoá: đi từ gốc xuống lá, đặt khoá vào đúng chỗ. Nếu lá đầy, **tách trang**: chuyển một phần sang trang mới và thêm một liên kết xuống ở trang cha; trang cha có thể tách tiếp, lan lên tới gốc, khi đó cây cao thêm một tầng. [I2] Một entry index không được lớn hơn khoảng một phần ba trang. [I2]

Hai cơ chế của PostgreSQL để trì hoãn việc tách trang [I2]:

- **Deduplication.** Các entry trùng khoá được gộp thành một *posting list*: khoá xuất hiện một lần, theo sau là mảng TID đã sắp. Chạy lười, khi một lần chèn không còn chỗ. Bật mặc định; không áp dụng cho một số kiểu (ví dụ `numeric`, `jsonb`, `float`, collation không tất định) và index có `INCLUDE`.
- **Bottom-up deletion.** Khi một trang lá sắp phải tách vì các phiên bản cũ của cùng một hàng logic (do `UPDATE` không đổi cột được index), PostgreSQL thử dọn các phiên bản chết trên trang đó trước.

Tác dụng của deduplication thấy rõ trong lab: index trên `device` (100 000 giá trị khác nhau, 3 triệu hàng) chỉ **21 MB**, trong khi index trên `id` (duy nhất) là **64 MB**.

### 2.4 Các biến thể đáng biết

| Biến thể | Ý tưởng | Nguồn |
|---|---|---|
| Index-organized table / clustered index | Lá của B-tree chứa cả hàng; đọc theo khoá chính không cần bước nhảy sang heap | [O2] |
| Covering index (`INCLUDE`) | Lá mang thêm cột không phải khoá để trả kết quả ngay từ index | [I7] |
| Partial index | Chỉ index các hàng thoả một điều kiện; nhỏ hơn và rẻ hơn khi ghi | [I8] |
| Reverse key index | Đảo byte của khoá để phân tán các chèn tuần tự ra nhiều lá; đổi lại mất khả năng quét range | [O2] |
| B-link tree (Lehman & Yao) | Thêm liên kết phải và khoá cao để đọc không bị chặn bởi tách trang đang diễn ra | [I9] |

---

## 3. Hash index

Áp một hàm băm lên khoá để ra số bucket, rồi tìm trong bucket đó. Hash index của PostgreSQL chỉ lưu **mã băm 4 byte**, không lưu giá trị cột; vì vậy mọi lần quét đều có mất mát và phải kiểm lại hàng. Trang gồm: meta page, trang bucket chính (các entry sắp theo mã băm để tìm nhị phân), trang tràn nối vào bucket khi đầy, và trang bitmap theo dõi trang tràn đã giải phóng. Index lớn lên bằng cách thêm bucket; mỗi bucket mới làm đúng một bucket cũ bị tách, và việc tách chạy ở tiền cảnh nên có thể làm chậm lệnh chèn. [I5]

Giới hạn: chỉ toán tử `=`, chỉ một cột, không kiểm tra duy nhất. [I1][I5] Tài liệu nêu trường hợp có lợi: tải nặng `SELECT`/`UPDATE` theo đẳng thức trên bảng lớn, và khoá dài (UUID, URL) vì chỉ lưu mã băm. [I5]

Lab cho thấy vì sao nó ít được chọn trên khoá ngắn:

| Index trên `device` (int) | Kích thước | Thời gian dựng | Trang index đọc cho `device = 4242` |
|---|---|---|---|
| B-tree | 21 MB | 3.6 s | 3 |
| Hash | 96 MB | 11.4 s | 1–2 |

Tiết kiệm một đến hai lần đọc trang, đổi lấy index lớn hơn 4.5 lần và mất hoàn toàn range và thứ tự. Với khoá số nguyên có nhiều giá trị trùng, B-tree có deduplication còn hash thì không.

---

## 4. Bitmap index

Với mỗi giá trị khác nhau của cột, lưu một dãy bit: bit thứ i bật nếu hàng thứ i có giá trị đó; một hàm ánh xạ chuyển vị trí bit thành địa chỉ hàng. Oracle lưu các bitmap trong một cấu trúc B-tree, mỗi bitmap chia thành nhiều mảnh. [O2]

Thế mạnh: điều kiện trên nhiều cột ít giá trị được kết hợp bằng phép bit AND/OR **trước khi** chạm vào bảng; đếm kết quả chỉ là đếm số bit bật. Phù hợp kho dữ liệu, truy vấn ad hoc, bảng ít bị sửa. [O2]

Điểm yếu mang tính cấu trúc: cập nhật cột được index khoá **entry của giá trị khoá**, không phải từng bit; một entry trỏ tới rất nhiều hàng, nên một lệnh DML khoá luôn tất cả các hàng đó. Vì lý do này tài liệu Oracle nói bitmap index không hợp với phần lớn ứng dụng OLTP. [O2]

PostgreSQL không có bitmap index lưu trên đĩa. Nó dựng **bitmap trong bộ nhớ lúc chạy** từ kết quả của index thường (node `Bitmap Index Scan` → `Bitmap Heap Scan`), và có thể AND/OR nhiều bitmap. [I8] Đây là lý do mọi lần quét BRIN, GIN và phần lớn ví dụ trong lab đều hiện dưới dạng bitmap scan.

---

## 5. Inverted index (GIN)

![[Database-Mastery/assets/dbm-l1-08-sau-cau-truc-index.svg]]

Dùng khi một giá trị cột là **tập hợp** các phần tử (từ trong văn bản, phần tử mảng, khoá trong JSON) và câu hỏi là "hàng nào chứa phần tử X". GIN của PostgreSQL là một B-tree trên các **khoá phần tử**; mỗi khoá lưu một lần, kèm *posting list* các hàng chứa nó. Khi danh sách quá dài để nằm chung với khoá, nó được tách thành một B-tree riêng gọi là *posting tree*. [I4]

Chi phí ghi là vấn đề chính: một hàng sinh nhiều lần chèn, mỗi phần tử một lần. Cơ chế *fast update* xếp các entry mới vào một **pending list** chưa sắp, rồi dồn vào cấu trúc chính khi bảng được vacuum hoặc autoanalyze, khi danh sách vượt `gin_pending_list_limit`, hoặc khi gọi `gin_clean_pending_list`. Trong lúc đó mọi truy vấn phải quét thêm pending list. [I4]

Lab: cột `tags int[]` ba phần tử mỗi hàng; index GIN 27 MB, dựng 2.2 giây; `tags @> ARRAY[7,500]` trả 471 hàng sau khi đọc 84 trang index và 471 trang heap, 3.3 ms.

---

## 6. GiST và R-tree: dữ liệu nhiều chiều

B-tree cần một thứ tự toàn phần; điểm trên mặt phẳng không có thứ tự như vậy mà vẫn giữ được tính "gần nhau". R-tree (Guttman, 1984) giải bằng cách cho mỗi nút lưu **hình chữ nhật bao** của toàn bộ cây con; tìm kiếm chỉ đi xuống các nút có hình bao giao với vùng truy vấn. Các hình bao có thể chồng lấn, nên một lần tìm có thể phải đi nhiều nhánh. ◇

GiST của PostgreSQL là một **khung** tổng quát hoá ý tưởng đó: operator class quyết định "hình bao" là gì và các phép giao, chứa được tính ra sao. Với kiểu hình học dựng sẵn nó hỗ trợ các toán tử như `<@`, `@>`, `&&`, và cả sắp theo khoảng cách (`ORDER BY pt <-> point '(…)' LIMIT k`). SP-GiST là khung tương tự cho cấu trúc không cân bằng như quadtree, k-d tree, radix trie. [I1]

Lab: index GiST trên 3 triệu điểm nặng **191 MB** (lớn nhất trong các index thử), dựng 7.0 giây. Truy vấn hộp trả 263 hàng đọc 8 trang index; 5 điểm gần nhất chỉ đọc 14 trang, 0.16 ms.

---

## 7. BRIN và zone map

Chia bảng thành các **dải trang liền kề** và lưu cho mỗi dải một tóm tắt, thường là giá trị nhỏ nhất và lớn nhất. Khi truy vấn, dải nào có tóm tắt không thể thoả điều kiện thì bị bỏ qua; mọi hàng trong các dải còn lại được trả về để kiểm lại. [I3] Ý tưởng này ở các engine cột thường gọi là *zone map* hay *min/max index*. ◇

Điều kiện sống còn: **giá trị phải tương quan với vị trí vật lý** (dữ liệu chèn theo thời gian, mã tăng dần). [I1][I3] Hai nửa của cùng một lab:

| Truy vấn | Index | Kích thước | Trang đọc | Kết quả |
|---|---|---|---|---|
| `ts` trong 1 giờ (3 601 hàng), cột tăng theo thứ tự chèn | B-tree | 64 MB | 76 | 1.0 ms |
| như trên | BRIN | **32 kB** | 265 (256 trang heap "lossy", 11 247 hàng bị loại khi kiểm lại) | 2.7 ms |
| `device = 4242` (36 hàng), cột ngẫu nhiên | B-tree | 21 MB | 39 | — |
| như trên | BRIN | 24 kB | **51 739** (toàn bộ bảng; 2 999 964 hàng bị loại) | 414 ms |

Index nhỏ hơn 2 000 lần cho thời gian cùng bậc khi dữ liệu có thứ tự; và hoàn toàn vô dụng khi không có.

Chi tiết vận hành: trang mới chưa được tóm tắt cho tới khi vacuum chạy (hoặc bật `autosummarize`, mặc định tắt); dải chưa tóm tắt luôn phải đọc. Ngoài min/max còn có operator class `minmax-multi` (lưu nhiều khoảng) và `bloom` (lưu một Bloom filter cho mỗi dải). [I3]

---

## 8. Skiplist, Bloom filter và learned index

### 8.1 Skiplist

Danh sách liên kết đã sắp, thêm các tầng "đường tắt": mỗi phần tử được nâng lên tầng trên với một xác suất cố định, nên tìm kiếm mất O(log n) kỳ vọng mà không cần tái cân bằng như cây. Vì chèn chỉ sửa vài con trỏ cục bộ, skiplist dễ cài cho truy cập đồng thời; nó là cấu trúc memtable phổ biến trong các engine LSM. ◇ RocksDB mặc định dùng memtable skiplist [R2]; Redis (nhánh phát hành 8.10) dùng skiplist cho sorted set cỡ lớn [D2], còn nhánh phát triển `unstable` đã chuyển sang B+tree đóng gói [D3]. (Pugh, 1990.) Skiplist là cấu trúc **trong bộ nhớ**: mỗi bước nhảy là một lần đuổi con trỏ, không hợp với trang đĩa.

### 8.2 Bloom filter và các filter kế nhiệm

Một mảng bit và k hàm băm. Thêm khoá: bật k bit. Tra khoá: nếu có bit nào chưa bật thì khoá **chắc chắn không có**; nếu cả k bit đều bật thì **có thể có**. Không có âm tính giả; có dương tính giả. Không xoá được phần tử vì các khoá dùng chung bit. ◇

Vai trò điển hình là **tránh I/O vô ích**. Trong RocksDB, khi cấu hình `filter_policy`, mỗi file SST mang một filter; khi đọc, file nào có filter trả lời "không có" thì bị bỏ qua. Con số của RocksDB: khoảng 10 bit mỗi khoá cho tỉ lệ dương tính giả khoảng 1%; 4.9 bit cho 10%; 15.5 bit cho 0.1%. Định dạng filter hiện hành giữ mọi lần dò của một khoá trong một cache line của CPU. [R1]

Các cấu trúc kế nhiệm đổi CPU lấy bộ nhớ hoặc thêm tính năng:

| Filter | Khác Bloom ở đâu | Nguồn |
|---|---|---|
| Ribbon filter | Cùng tỉ lệ dương tính giả với ít hơn khoảng 30% bộ nhớ (khoảng 7 bit/khoá cho 1%); dựng tốn CPU gấp 3–4 lần. Có từ RocksDB 6.15 | [R1] |
| Cuckoo filter | Lưu vân tay của khoá trong bảng băm cuckoo; **xoá được** | [F1] |
| Xor filter | Tĩnh (dựng một lần), nhỏ hơn Bloom ở cùng tỉ lệ sai | [F2] |

### 8.3 Learned index

Bài báo của Kraska và cộng sự đề xuất nhìn index như một **mô hình**: B-tree là hàm ánh xạ khoá tới vị trí trong mảng đã sắp, hash index ánh xạ khoá tới vị trí trong mảng không sắp, bitmap index cho biết bản ghi có tồn tại không. Nếu vậy, có thể thay bằng mô hình học từ phân bố dữ liệu. Họ báo cáo mô hình mạng nơ-ron nhanh hơn B-tree đã tối ưu cache tới 70% và tiết kiệm bộ nhớ một bậc độ lớn trên vài tập dữ liệu thật. [KR]

Điều cần giữ trong đầu: kết quả đó là cho dữ liệu **chỉ đọc**, trong bộ nhớ. Cập nhật, đồng thời, và bảo đảm trường hợp xấu nhất là các vấn đề mà những công trình sau (ALEX, PGM-index…) mới xử lý. ◇ Tôi không có nguồn đã kiểm chứng về việc database phổ biến nào dùng learned index làm index chính.

---

## 9. Những vấn đề hóc búa

### 9.1 Mỗi index là một lần ghi thêm, trên mọi lệnh ghi

**Hiện tượng (lab).** Chèn 300 000 hàng vào hai bảng cùng cấu trúc:

| Bảng | Thời gian | Dung lượng |
|---|---|---|
| Không index | 0.31 s | heap 43 MB |
| 8 index (4 B-tree, 1 hash, 1 GIN, 1 GiST, 1 B-tree trên chuỗi md5) | 12.6 s | heap 43 MB + index 77 MB |

Chậm hơn khoảng **40 lần**; index chiếm gần gấp đôi dữ liệu.

**Cơ chế.** Mỗi hàng mới phải được chèn vào từng index: một lần đi xuống cây, có thể tách trang, và ghi WAL cho mọi thay đổi. Index trên khoá ngẫu nhiên (chuỗi md5, điểm ngẫu nhiên) chạm vào các trang lá rải khắp index, nên khi index lớn hơn bộ nhớ đệm, mỗi lần chèn là một lần đọc đĩa ngẫu nhiên. ◇

**Phát hiện.** `pg_stat_user_indexes.idx_scan = 0` sau một chu kỳ nghiệp vụ đầy đủ là dấu hiệu index không ai đọc nhưng vẫn phải trả khi ghi.

**Xử lý.** Xoá index không dùng; gộp các index có chung tiền tố; nạp lô lớn thì xoá index rồi dựng lại (tài liệu GIN khuyên đúng như vậy [I4]); dùng partial index cho điều kiện hẹp.

### 9.2 Index và MVCC: mất HOT update

**Cơ chế.** Trong PostgreSQL, `UPDATE` tạo phiên bản hàng mới. Nếu **không cột nào được index bị đổi** và trang còn chỗ, phiên bản mới nằm cùng trang và không cần entry index mới (*heap-only tuple*). Chỉ cần một index trên cột bị sửa là mọi index của bảng đều phải nhận entry mới cho mỗi lần sửa. BRIN là ngoại lệ vì là index tóm tắt. [I6][I2]

**Lab.** Bảng 200 000 hàng, `fillfactor = 80`, chạy `UPDATE h SET v = v + 1` trên mọi hàng:

| Tình huống | `n_tup_upd` | `n_tup_hot_upd` |
|---|---|---|
| Chỉ có khoá chính | 200 000 | 50 024 |
| Thêm index trên `v` | 200 000 | **0** |

(Tỉ lệ HOT ở dòng đầu chỉ 25% vì một lệnh sửa toàn bộ bảng nhanh chóng dùng hết 20% chỗ trống của mỗi trang; với các lệnh sửa rải theo thời gian, tỉ lệ sẽ cao hơn.)

**Xử lý.** Tránh index trên cột bị sửa thường xuyên (bộ đếm, `updated_at`, trạng thái đổi liên tục) trừ khi truy vấn thật sự cần; hạ `fillfactor` của bảng bị sửa nhiều [I6]; theo dõi tỉ lệ `n_tup_hot_upd / n_tup_upd`.

### 9.3 Khoá tăng dần và khoá ngẫu nhiên: hai kiểu đau khác nhau

**Khoá tăng dần** (sequence, timestamp): mọi lần chèn rơi vào lá ngoài cùng bên phải. Tốt cho cache (chỉ một trang nóng), nhưng dưới tải ghi đồng thời cao, trang đó thành điểm tranh chấp. Reverse key index của Oracle sinh ra để phân tán các chèn này, và trả giá bằng việc không còn quét range được. [O2]

**Khoá ngẫu nhiên** (UUID v4, mã băm): chèn rải đều trên mọi lá. Không có điểm nóng, nhưng mỗi lần chèn chạm một trang khác nhau; khi index vượt bộ nhớ đệm, thông lượng ghi rơi theo tốc độ đọc ngẫu nhiên của đĩa, và các trang bị tách ở mức đầy khoảng một nửa. ◇

**Xử lý.** Dùng định danh có phần đầu theo thời gian (UUID v7, ULID) để giữ tính cục bộ mà vẫn sinh phân tán được ◇; với bảng phân vùng theo thời gian, index của mỗi phân vùng đủ nhỏ để nằm trong cache.

### 9.4 Index trên cột ít giá trị

**Hiện tượng (lab).** `status` có 5 giá trị, mỗi giá trị 20% bảng. `WHERE status = 3` dùng index B-tree 20 MB: đọc 508 trang index rồi **toàn bộ 51 725 trang heap**, 365 ms. Index không tiết kiệm được trang heap nào, vì 600 000 hàng khớp nằm rải trên mọi trang.

**Cơ chế.** Index B-tree hữu ích khi nó loại được phần lớn trang heap. Với độ chọn lọc 20% và dữ liệu rải đều, mọi trang đều chứa hàng khớp.

**Khi nào cột ít giá trị vẫn đáng index.** (1) Giá trị cần tìm **hiếm** (1% hàng `NEW` trong bảng 99% `DONE`): dùng partial index `WHERE status = 'NEW'`. (2) Kết hợp nhiều cột ít giá trị trong kho dữ liệu: đây là đất của bitmap index (mục 4). (3) Truy vấn chỉ cần đếm và index-only scan thay được việc đọc heap.

### 9.5 Thứ tự cột trong index nhiều cột

**Hiện tượng (lab).** Index B-tree trên `(a, b, c, device)`, truy vấn `WHERE b = 5 AND c = 7`. Plan là index-only scan nhưng đọc **5 881 trang**, tức gần như cả index 46 MB, để trả về 0 hàng.

**Cơ chế.** B-tree sắp theo cột đầu trước. Không ràng buộc `a` thì các entry có `b = 5` nằm rải trong mọi nhóm giá trị của `a`; engine phải quét toàn bộ lá và lọc. Quy tắc: điều kiện bằng trên các cột **dẫn đầu** thu hẹp được phạm vi quét; cột range đặt sau các cột bằng. [I10] Từ PostgreSQL 18 có *skip scan*: B-tree tự dò lặp theo từng giá trị của cột dẫn đầu, có lợi khi cột đó ít giá trị khác nhau [I10][I11]; lab này chạy trên 16.16 nên không có tối ưu đó.

**Phát hiện.** `EXPLAIN (ANALYZE, BUFFERS)`: số buffer của index scan gần bằng kích thước index dù số hàng trả về nhỏ.

### 9.6 Cấu trúc có mất mát và độ trễ không đều

Ba biểu hiện của cùng một đánh đổi "ghi rẻ, đọc phải bù":

- **GIN pending list.** Ghi nhanh vì chỉ nối vào danh sách; nhưng danh sách dài làm mọi truy vấn chậm dần, và lần chèn làm danh sách vượt ngưỡng phải gánh việc dồn toàn bộ. Tắt `fastupdate` cho độ trễ đều hơn, đổi lại mỗi lần chèn đắt hơn. [I4]
- **BRIN chưa tóm tắt.** Các trang mới nhất (thường là dữ liệu được hỏi nhiều nhất) chưa có tóm tắt cho tới lần vacuum kế, nên luôn bị đọc. [I3]
- **Dương tính giả của Bloom.** Với 1% dương tính giả và một khoá không tồn tại phải kiểm trên nhiều file, số lần đọc vô ích tỉ lệ với số file. Giảm bằng cách tăng bit mỗi khoá, tới điểm lợi ích giảm dần. [R1]

---

## 10. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-23, PostgreSQL 16.16, Ubuntu 24.04, 2 vCPU, cấu hình mặc định. Thời gian dựng index đo bằng `\timing`, một lần chạy; số trang đọc lấy từ `EXPLAIN (ANALYZE, BUFFERS)`.

```sql
CREATE TABLE ev(id bigint, ts timestamptz, device int, status smallint, tags int[], pt point, note text);
INSERT INTO ev SELECT g, timestamptz '2026-01-01' + g * interval '1 second', (random()*100000)::int,
       (g%5)::smallint, ARRAY[(g%1000),(g%977),(g%13)], point(random()*100, random()*100), md5(g::text)
FROM generate_series(1,3000000) g;
ANALYZE ev;

CREATE INDEX ev_id_bt    ON ev(id);                 -- 64 MB,  2.1 s
CREATE INDEX ev_ts_bt    ON ev(ts);                 -- 64 MB,  2.3 s
CREATE INDEX ev_ts_brin  ON ev USING brin(ts);      -- 32 kB,  0.4 s
CREATE INDEX ev_dev_bt   ON ev(device);             -- 21 MB,  3.6 s
CREATE INDEX ev_dev_hash ON ev USING hash(device);  -- 96 MB, 11.4 s
CREATE INDEX ev_dev_brin ON ev USING brin(device);  -- 24 kB,  1.2 s
CREATE INDEX ev_status_bt ON ev(status);            -- 20 MB,  2.0 s
CREATE INDEX ev_tags_gin ON ev USING gin(tags);     -- 27 MB,  2.2 s
CREATE INDEX ev_pt_gist  ON ev USING gist(pt);      -- 191 MB, 7.0 s

SELECT indexrelname, pg_size_pretty(pg_relation_size(indexrelid))
FROM pg_stat_user_indexes WHERE relname = 'ev' ORDER BY pg_relation_size(indexrelid);

-- Các truy vấn so sánh (thêm SET enable_seqscan = off để ép dùng index khi cần)
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM ev WHERE ts BETWEEN '2026-01-10' AND '2026-01-10 01:00';
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM ev WHERE device = 4242;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM ev WHERE tags @> ARRAY[7,500];
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM ev WHERE pt <@ box '((10,10),(11,11))';
EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM ev ORDER BY pt <-> point '(50,50)' LIMIT 5;

-- HOT (9.2)
CREATE TABLE h(id int PRIMARY KEY, v int, s int) WITH (fillfactor = 80);
INSERT INTO h SELECT g, 0, g%10 FROM generate_series(1,200000) g;  VACUUM ANALYZE h;
UPDATE h SET v = v + 1;
SELECT n_tup_upd, n_tup_hot_upd FROM pg_stat_user_tables WHERE relname = 'h';
```

Hai ghi chú trung thực về lab: (1) Khi có cả B-tree và hash trên `device`, planner của tôi chọn **hash** cho truy vấn đẳng thức. (2) Tôi có thử extension `bloom` (index Bloom nhiều cột): lần đầu lỗi vì kiểu `smallint` không có operator class mặc định; lần sau tạo được trên bốn cột `int` (46 MB, bằng B-tree bốn cột tương ứng) nhưng planner không chọn nó cho truy vấn thử, nên tôi không có số đo so sánh.

---

## 11. Hiểu lầm thường gặp

> [!question]- "Hash index nhanh hơn B-tree vì O(1)"
> Chênh lệch thực tế là một hai lần đọc trang trên một cây cao 3–4 tầng mà các tầng trên luôn nằm trong cache. Đổi lại mất range, thứ tự, index nhiều cột và tính duy nhất. [I5]

> [!question]- "Cột nào hay nằm trong WHERE thì index cột đó"
> Điều quan trọng là độ chọn lọc và phân bố vật lý, không phải tần suất xuất hiện. Mục 9.4: index trên cột 5 giá trị đọc đủ cả bảng.

> [!question]- "BRIN là B-tree thu nhỏ"
> BRIN không biết hàng nằm ở đâu; nó chỉ biết dải trang nào **không thể** chứa giá trị. Không có tương quan vật lý thì nó không loại được dải nào. [I3]

> [!question]- "Bloom filter là một loại index"
> Nó không định vị dữ liệu. Nó là bộ lọc trước một cấu trúc khác, để tránh lần tìm chắc chắn thất bại. [R1]

> [!question]- "Index chỉ tốn khi INSERT"
> Trong PostgreSQL, một `UPDATE` không dùng được HOT phải thêm entry mới vào **mọi** index của bảng, kể cả index trên cột không đổi. [I2][I6]

> [!question]- "Index (a, b) dùng được cho WHERE b = ?"
> Về lý thuyết quét được, nhưng phải đi qua phần lớn index (mục 9.5). Cần index riêng bắt đầu bằng `b`, hoặc đổi thứ tự cột. Ngoại lệ: từ PostgreSQL 18, skip scan có thể làm việc này rẻ khi `a` ít giá trị khác nhau. [I10]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Bảng log 2 tỉ hàng chỉ chèn theo thời gian, truy vấn luôn lọc theo khoảng thời gian vài giờ. Chọn index gì cho cột thời gian?
> BRIN: dữ liệu tương quan hoàn hảo với vị trí vật lý, index chỉ vài trăm kB, gần như không tốn khi ghi. Nhớ cơ chế tóm tắt dải mới (vacuum hoặc `autosummarize`). Nếu cần tra chính xác từng thời điểm với độ trễ thấp nhất thì B-tree.

> [!question]- Câu 2. Vì sao index trên `email` kiểu `text` nhỏ hơn khi dùng hash index, còn index trên `int` thì không?
> Hash index chỉ lưu mã băm 4 byte bất kể độ dài giá trị, nên lợi với khoá dài. Với `int`, B-tree đã gọn và còn có deduplication.

> [!question]- Câu 3. Cột `tags text[]` trung bình 20 phần tử. Chèn một hàng gây bao nhiêu thao tác trên GIN?
> Khoảng 20 lần chèn khoá (mỗi phần tử một lần). Với fast update, chúng được nối vào pending list và dồn về sau.

> [!question]- Câu 4. Bloom filter 10 bit/khoá, tra một khoá không tồn tại qua 8 file SST. Kỳ vọng bao nhiêu lần đọc vô ích?
> Mỗi file khoảng 1% dương tính giả, nên kỳ vọng khoảng 0.08 lần đọc vô ích cho mỗi lần tra, thay vì 8 lần nếu không có filter.

> [!question]- Câu 5. Thêm index trên `last_login_at` (cập nhật mỗi lần đăng nhập) vào bảng `users` có 6 index. Hệ quả?
> Mỗi lần đăng nhập không còn là HOT update: cả 7 index nhận entry mới, WAL tăng, index phình, autovacuum phải làm nhiều hơn.

> [!question]- Câu 6. Vì sao learned index khó thay B-tree trong OLTP?
> Mô hình khớp phân bố dữ liệu tại lúc huấn luyện; chèn làm phân bố đổi và phải sửa hoặc huấn luyện lại mô hình. B-tree có bảo đảm trường hợp xấu nhất và cơ chế đồng thời đã chín. Kết quả của bài báo gốc là cho dữ liệu chỉ đọc. [KR]

---

## 13. Checklist thực hành

- [ ] Với mỗi index: nêu được truy vấn cụ thể dùng nó, và `idx_scan` xác nhận điều đó.
- [ ] Không có hai index mà một cái là tiền tố của cái kia.
- [ ] Cột bị sửa thường xuyên không nằm trong index nào trừ khi bắt buộc; đã xem tỉ lệ HOT của các bảng nóng.
- [ ] Bảng chỉ chèn theo thời gian: đã cân nhắc BRIN thay B-tree.
- [ ] Cột ít giá trị: dùng partial index cho giá trị hiếm thay vì index toàn cột.
- [ ] Index nhiều cột: cột đẳng thức đi trước, cột range đi sau; đã kiểm `BUFFERS`.
- [ ] Khoá chính ngẫu nhiên trên bảng lớn: đã đo thông lượng chèn khi index vượt bộ nhớ đệm.
- [ ] Nạp lô lớn: quy trình có bước xoá và dựng lại index GIN/GiST.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Toán tử từng loại index; B-tree là mặc định; hash lưu mã băm 32 bit; GiST hỗ trợ láng giềng gần nhất; SP-GiST; BRIN cần tương quan vật lý | I1 |
| Cấu trúc B-tree (metapage, lá trên 99%, danh sách đôi), tách trang lan lên, giới hạn 1/3 trang, deduplication, bottom-up deletion, version churn | I2 |
| BRIN: tóm tắt theo dải trang, có mất mát, `autosummarize` mặc định tắt, vacuum tóm tắt dải mới, operator class minmax-multi và bloom | I3 |
| GIN: B-tree trên khoá, posting list/posting tree, pending list và các thời điểm dồn, vì sao chèn chậm, khuyên xoá index khi nạp lô | I4 |
| Hash index: các loại trang, tách bucket ở tiền cảnh, một cột, không unique, trường hợp có lợi | I5 |
| Hai điều kiện của HOT update, BRIN là index tóm tắt, vai trò `fillfactor` | I6 |
| Bitmap index: cấu trúc, tải phù hợp, khoá theo entry nên không hợp OLTP; reverse key index; index-organized table | O2 |
| Bloom trong RocksDB: theo từng SST, bit/khoá và tỉ lệ sai, cache-local; Ribbon tiết kiệm ~30%, CPU dựng gấp 3–4 lần, từ 6.15 | R1 |
| Learned index: index là mô hình; nhanh hơn tới 70%, bộ nhớ giảm một bậc độ lớn | KR |
| Mọi kích thước, thời gian, số trang | Tôi chạy trên PostgreSQL 16.16 ngày 2026-12-23 |

### Danh mục nguồn

- **I1** — PostgreSQL docs, *Index Types*: https://www.postgresql.org/docs/current/indexes-types.html
- **I2** — PostgreSQL docs, *B-Tree Indexes*: https://www.postgresql.org/docs/current/btree.html
- **I3** — PostgreSQL docs, *BRIN Indexes*: https://www.postgresql.org/docs/current/brin.html
- **I4** — PostgreSQL docs, *GIN Indexes*: https://www.postgresql.org/docs/current/gin.html
- **I5** — PostgreSQL docs, *Hash Indexes*: https://www.postgresql.org/docs/current/hash-index.html
- **I6** — PostgreSQL docs, *Heap-Only Tuples (HOT)*: https://www.postgresql.org/docs/current/storage-hot.html
- **O2** — Oracle Database 19c Concepts, *Indexes and Index-Organized Tables*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/indexes-and-index-organized-tables.html
- **R1** — RocksDB wiki, *RocksDB Bloom Filter*: https://github.com/facebook/rocksdb/wiki/RocksDB-Bloom-Filter
- **KR** — Kraska, Beutel, Chi, Dean, Polyzotis, *The Case for Learned Index Structures*, arXiv:1712.01208: https://arxiv.org/abs/1712.01208
- **I7** — PostgreSQL docs source, `CREATE INDEX`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_index.sgml
- **I8** — PostgreSQL docs source, *Indexes* (partial, bitmap scan): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/indices.sgml
- **I9** — PostgreSQL source, `nbtree/README`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/access/nbtree/README
- **I10** — cùng tệp `indices.sgml` (mục *Multicolumn Indexes*)
- **I11** — PostgreSQL 18 release notes (source): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/release-18.sgml
- **M1** — MySQL 8.4, *Clustered and Secondary Indexes*: https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
- **R2** — RocksDB source, `advanced_options.h`: https://raw.githubusercontent.com/facebook/rocksdb/main/include/rocksdb/advanced_options.h
- **D2** — Redis source 8.10, `t_zset.c`: https://raw.githubusercontent.com/redis/redis/8.10/src/t_zset.c
- **D3** — Redis source unstable, `t_zset.c`: https://raw.githubusercontent.com/redis/redis/unstable/src/t_zset.c
- **F1** — Wikipedia, *Cuckoo filter*: https://en.wikipedia.org/wiki/Cuckoo_filter
- **F2** — Graf & Lemire, *Xor Filters*: https://arxiv.org/pdf/1912.08258
- Trích theo tên, không mở: Guttman, *R-trees: A Dynamic Index Structure for Spatial Searching*, SIGMOD 1984; Pugh, *Skip Lists: A Probabilistic Alternative to Balanced Trees*, CACM 1990; Lehman & Yao, *Efficient Locking for Concurrent Operations on B-Trees*, TODS 1981; Fan et al., *Cuckoo Filter*, CoNEXT 2014.

> Lưu ý trung thực: (1) Các điểm còn đánh dấu ◇ là kiến thức nền chưa đối chiếu nguồn: công thức f^h; chi tiết R-tree; tên "zone map"; độ phức tạp của skiplist; tính chất Bloom (không xoá được); các công trình sau learned index; nhận định về I/O ngẫu nhiên của khoá ngẫu nhiên và mức đầy khi tách trang; UUID v7/ULID. (2) Tôi đọc abstract của bài learned index, không đọc toàn văn. (3) Trang tài liệu B-tree không nhắc Lehman & Yao, fillfactor hay phiên bản đưa deduplication vào, nên bài không nêu các chi tiết đó như sự thật đã kiểm. (4) Trang GIN không ghi giá trị mặc định của `fastupdate` và `gin_pending_list_limit`. (5) Lab ở 9.1 trộn nhiều loại index nên con số 40 lần không tách được đóng góp của từng loại; GIN và GiST gần như chắc chắn chiếm phần lớn nhưng tôi không đo riêng. (6) So sánh thời gian B-tree/BRIN ở mục 7 là một lần chạy, cỡ mili-giây, nên chỉ có ý nghĩa về bậc độ lớn; số trang đọc mới là số đáng tin.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07 Xử lý truy vấn và optimizer]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09 Replication]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|DOC-05 MongoDB: index và aggregation]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
