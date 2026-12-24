---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, duckdb, olap, columnar, vectorized, embedded, learning]
aliases: [DuckDB internals, DuckDB row group, DuckDB concurrency, embedded OLAP]
---

# EMB-04 — DuckDB: engine phân tích nhúng

> **Bài này dành cho ai?** Bạn vững PostgreSQL, thấy DuckDB được gọi là "SQLite cho phân tích", và muốn biết điều đó đúng tới đâu: nó lưu gì, thực thi thế nào, chịu được dữ liệu lớn hơn RAM ra sao, và đâu là chỗ nó không thay được database server.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Engine nhúng.

> [!question] Đọc xong bạn trả lời được 5 câu này
> 1. Row group, column segment, zonemap và vector liên hệ thế nào?
> 2. Vì sao vectorized execution nhanh hơn mô hình từng hàng?
> 3. Truy vấn lớn hơn RAM chạy được bằng cách nào, và khi nào vẫn OOM?
> 4. Hai tiến trình có cùng ghi một file được không?
> 5. Vì sao `UPDATE` khoá chính có thể báo trùng khoá oan?

> [!summary] TL;DR
> 1. DuckDB là **thư viện** chạy trong tiến trình, tối ưu cho scan và aggregate.
> 2. Lưu theo **cột**, chia **row group** (mặc định 122 880 hàng), có zonemap.
> 3. Thực thi theo **vector** 2048 giá trị.
> 4. Toán tử chặn có thể **tràn ra đĩa**, nhưng không phải mọi thứ.
> 5. Đồng thời: MVCC lạc quan **trong một tiến trình**; nhiều tiến trình ghi cần server (Quack) hoặc DuckLake.
> 6. Bản hiện hành là dòng **2.0 LTS**; file tạo theo định dạng 2.0 không mở được bằng bản cũ hơn.

---

## 0. Ẩn dụ: bảng kê theo cột

Tính tổng tiền trong một triệu hoá đơn. Cách row store: lật từng hoá đơn, đọc cả tờ, lấy một con số. Cách của DuckDB: đã có sẵn một cuộn giấy chỉ gồm cột tiền, chia thành từng đoạn, mỗi đoạn ghi sẵn nhỏ nhất và lớn nhất; đoạn nào không liên quan thì khỏi mở, đoạn cần mở thì cộng theo từng xấp 2048 số.

| Bảng kê | DuckDB |
|---|---|
| Cuộn giấy một cột | column segment |
| Một đoạn hàng | row group |
| Nhãn min/max | zonemap |
| Xấp 2048 số | vector |
| Nháp ra bàn phụ khi bàn đầy | spill ra `temp_directory` |

---

## 1. Phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - Mới nhất: **2.0.1 LTS** (2026-11-20); 2.0.0 ra ngày 2026-10-21; dòng 1.5.6 (2026-09-28). 2.0.2 dự kiến tháng 1/2027. [D1]
> - 2.0 thêm lớp I/O bất đồng bộ (chủ yếu có lợi khi đọc từ xa như S3), bộ parser PEG mặc định, yêu cầu C++17. [D2]
> - Bản trước 2.0 **không đọc được** file do 2.0 tạo theo định dạng mới. [D2][D3]

---

## 2. Lưu trữ

![[Database-Mastery/assets/dbm-emb-04-row-group-va-vector.svg]]

### 2.1 Một file, row group, cột

Database là một file (kèm WAL khi có ghi). Dữ liệu chia theo chiều ngang thành **row group**, tương đương row group của Parquet; kích thước đổi được bằng tuỳ chọn `ROW_GROUP_SIZE` khi `ATTACH` [D3], mặc định 122 880 hàng [D5]. Trong mỗi row group, từng cột lưu riêng và nén; chọn codec theo dữ liệu ◇. Cơ chế các codec: [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16]].

### 2.2 Header và tương thích

File mở đầu bằng checksum 8 byte của header chính, rồi 4 byte magic `DUCK` và số phiên bản. File định dạng 2.0.0 lưu giá trị 999 tại đó; muốn biết storage version thật thì attach read-only và hỏi `duckdb_databases()`. [D3]

| Chiều tương thích | Cam kết |
|---|---|
| Bản mới đọc file cũ | Có, từ 0.10 [D3] |
| Bản cũ đọc file mới | Chỉ nỗ lực tối đa [D3] |

File mới tạo từ 2.0 mặc định dùng storage version của 2.0 (69); đặt `STORAGE_VERSION` hoặc `storage_compatibility_version` nếu bản cũ còn phải đọc. [D3] Đây là bẫy thực tế khi một job Python đã nâng cấp ghi file cho một service JVM chưa nâng cấp.

### 2.3 Zonemap và ART

- **Zonemap** (min-max) được tạo tự động cho các kiểu thông dụng. [D4] Hiệu quả phụ thuộc **thứ tự vật lý**: cột thời gian nạp theo thứ tự thì loại được nhiều row group; cột ngẫu nhiên như UUID thì hầu như không loại được gì (suy từ cách min/max hoạt động).
- **ART index** tạo tự động cho `PRIMARY KEY`/`UNIQUE` hoặc bằng `CREATE INDEX`; chủ yếu để ép ràng buộc và tra cực chọn lọc (dưới 0,1% số hàng). Nó phải vừa bộ nhớ khi tạo, giữ thêm một bản dữ liệu khoá, làm nạp và cập nhật chậm hơn. [D4]

Khác PostgreSQL: thói quen "thêm B-tree cho mọi cột hay lọc" không áp dụng; hãy sắp dữ liệu khi nạp.

---

## 3. Thực thi

### 3.1 Vector

Toán tử làm việc trên **vector** tối đa 2048 giá trị (`STANDARD_VECTOR_SIZE`). Có bốn dạng [D6]:

| Dạng | Biểu diễn | Gặp khi |
|---|---|---|
| Flat | mảng liền | mặc định |
| Constant | một giá trị lặp | literal |
| Dictionary | vector con + selection vector | giải nén dictionary |
| Sequence | offset + bước | row id |

Lợi ích so với Volcano từng hàng: chi phí gọi hàm và phân nhánh được chia cho cả lô, vòng lặp chặt trên mảng cùng kiểu tận dụng cache và SIMD, và dạng constant/dictionary cho phép xử lý mà không phải bung dữ liệu. Nền tảng: [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13]].

### 3.2 Song song

Đơn vị chia việc là row group: truy vấn muốn dùng *k* thread phải quét ít nhất *k* × 122 880 hàng. [D5] Bảng nhỏ chạy một thread là bình thường. HyperThreading có thể khiến quá nhiều thread làm chậm; giới hạn bằng `SET threads`. [D5]

### 3.3 Bộ nhớ và tràn đĩa

`memory_limit` mặc định 80% RAM và **chỉ áp cho buffer manager**; thư mục tạm mặc định tối đa 90% đĩa còn trống. [D7] Thư mục tạm mặc định là `<tên file>.tmp`, hoặc `.tmp` với database trong bộ nhớ. [D5]

`GROUP BY`, `JOIN`, `ORDER BY`, window phải gom đầu vào, và cả bốn đều hỗ trợ xử lý ngoài bộ nhớ. [D5]

---

### 3.4 Từ câu SQL tới kết quả

Ghép các mảnh trên, một truy vấn `SELECT khach, sum(tien) ... WHERE ngay BETWEEN ... GROUP BY khach` đi như sau:

1. **Parse.** Từ 2.0 parser PEG là mặc định; parser cũ bật lại được qua extension `legacy_parser`. [D2]
2. **Lập kế hoạch và tối ưu** ◇, xem cơ chế chung ở [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07]].
3. **Scan** chỉ mở ba cột `khach`, `ngay`, `tien`; zonemap loại row group nằm ngoài khoảng ngày. [D4] Ở 2.0, lớp I/O phát nhiều yêu cầu đọc chạy nền song song với xử lý, có lợi nhất khi file nằm trên object storage như S3. [D2]
4. **Filter** đánh dấu hàng đạt trong vector. ◇
5. **Hash aggregate** là toán tử chặn: gom theo `khach`, tràn ra thư mục tạm nếu quá `memory_limit`. [D5]
6. Kết quả trả về trong **cùng tiến trình**, không qua wire protocol. Đây là lợi thế lớn khi lấy hàng triệu dòng vào DataFrame, nơi database client/server tốn thời gian tuần tự hoá ◇ (so sánh với [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|wire protocol của PostgreSQL]]).

Vì engine chung tiến trình với ứng dụng, một truy vấn nặng cũng tranh CPU và RAM với chính service đó. Trong service phục vụ request, hãy giới hạn `threads` và `memory_limit`, hoặc tách phân tích sang tiến trình riêng.

Một số thay đổi ở 2.0 có thể làm hỏng truy vấn cũ: cú pháp lambda một mũi tên `x -> x + 1` bị tắt mặc định, và hỗ trợ ICU được cài lại nội tại (múi giờ, lịch, collation). [D2] Nên chạy bộ truy vấn hồi quy trước khi nâng cấp.

---

## 4. Giao dịch và WAL

MVCC lạc quan, không lấy khoá; người đọc và người ghi không chặn nhau; hai giao dịch sửa cùng hàng thì một bên bị huỷ. [D8] Cách lưu phiên bản:

- Sửa **tại chỗ**, bản cũ của hàng vào **undo buffer**; reader chọn phiên bản theo thời điểm bắt đầu. [D8]
- Thay đổi hàng loạt ghi một mục phiên bản cho mỗi lô 2048 hàng theo từng cột, thay vì mỗi hàng. [D8]

Commit ghi vào **WAL**, `fsync`; WAL được áp vào file chính khi **checkpoint**: tự động khi WAL đạt giới hạn (16 MB mặc định theo bài viết 2024), khi đóng, hoặc theo lệnh. Nạp lớn (bulk `COPY`) ghi thẳng block mới vào file và WAL chỉ tham chiếu; rollback thì đánh dấu block là rảnh. [D8]

---

## 5. Đồng thời giữa các tiến trình

![[Database-Mastery/assets/dbm-emb-04-dong-thoi.svg]]

| Chế độ | Ai đọc | Ai ghi |
|---|---|---|
| Read-write (mặc định khi mở file) | một tiến trình | nhiều thread của tiến trình đó |
| `READ_ONLY` | nhiều tiến trình | không ai |
| Quack (client-server, từ 1.5.3, hoàn thiện ở 2.0) | nhiều client | nhiều client qua server |
| DuckLake với catalog PostgreSQL | nhiều instance | nhiều instance |

[D9] Append không bao giờ xung đột, kể cả cùng bảng; xung đột chỉ khi hai bên update/delete **cùng hàng**. [D9]

---

## 5.1 So sánh nhanh

| Tiêu chí | SQLite | DuckDB | PostgreSQL |
|---|---|---|---|
| Bố cục | B-tree theo hàng | cột theo row group | heap theo hàng |
| Đơn vị thực thi | từng hàng ◇ | vector 2048 [D6] | từng hàng (Volcano) ◇ |
| Ghi đồng thời | một writer | nhiều thread, một tiến trình [D9] | nhiều tiến trình client |
| Loại hàng khi đọc | index B-tree | zonemap, ART [D4] | index, BRIN, pruning ◇ |
| Hợp với | OLTP cục bộ | phân tích cục bộ, ETL | OLTP nhiều client |

Một mẫu dùng phổ biến: dữ liệu giao dịch ở PostgreSQL, xuất theo lô ra Parquet, DuckDB đọc Parquet để làm báo cáo. Engine phân tích không chạm vào database chính trong giờ cao điểm, đổi lại dữ liệu trễ một chu kỳ xuất.

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — "Database is locked" khi triển khai nhiều replica

**Hiện tượng.** Service chạy một pod thì ổn, scale lên hai pod dùng chung volume thì pod sau không mở được file.

**Cơ chế.** Chế độ read-write chỉ cho một tiến trình; DuckDB dùng file lock, và tài liệu cảnh báo với thư mục chia sẻ, ổ mạng. [D9]

**Xử lý.** Chọn một: (a) một writer tạo file mới rồi xuất bản (đổi tên, upload object storage), reader mở `READ_ONLY`; (b) chạy Quack server; (c) DuckLake; (d) nếu thực chất là OLTP thì dùng PostgreSQL. **Giới hạn:** Quack biến DuckDB thành server, mang theo mọi mối lo vận hành của server.

### Vấn đề 2 — Vẫn OOM dù có spill

**Hiện tượng.** Truy vấn lớn báo out of memory hoặc container bị giết.

**Cơ chế.** Nhiều toán tử chặn trong cùng truy vấn cạnh tranh bộ nhớ; `string_agg` không tràn đĩa được; aggregate dựa trên sort cần toàn bộ đầu vào. [D5] Và `memory_limit` không bao phủ mọi cấp phát [D7], nên đặt bằng đúng giới hạn container là thiếu biên.

**Đo.** `PRAGMA enable_profiling` rồi xem cây toán tử [D10]; theo dõi kích thước thư mục tạm.

**Xử lý.** Đặt `memory_limit` thấp hơn trần container; `SET preserve_insertion_order = false` khi nạp/xuất lớn [D5]; giảm `threads` (mỗi thread cần bộ đệm riêng ◇); tách truy vấn thành bảng tạm; đặt `temp_directory` trên đĩa nhanh và đủ chỗ.

### Vấn đề 3 — Nhiều ghi nhỏ

**Hiện tượng.** Insert từng hàng chậm hơn PostgreSQL rất nhiều.

**Cơ chế.** Mỗi commit đều `fsync` WAL [D8]; cột nén theo row group không thiết kế cho sửa lắt nhắt. Chi phí parse/plan mỗi lệnh lại không được chia cho nhiều hàng ◇.

**Xử lý.** Nạp theo lô: `COPY`, `INSERT ... SELECT` từ Parquet/CSV, appender API ◇; gom trong một giao dịch. Dòng sự kiện liên tục nên đi qua hàng đợi rồi nạp theo lô.

### Vấn đề 4 — Lỗi trùng khoá oan và ràng buộc "quá sốt sắng"

**Hiện tượng.** `UPDATE t SET id = id + 1` báo duplicate key dù kết quả cuối hợp lệ.

**Cơ chế.** Update trên cột có index được viết thành delete rồi insert, từng chunk 2048 hàng, nên kiểm tra ràng buộc thấy trạng thái trung gian. Tương tự, với foreign key, sửa cột `LIST`/`STRUCT` ở bảng cha có thể báo vi phạm giả. [D4]

**Xử lý.** Trong một giao dịch: chép hàng sang bảng tạm, delete, insert lại. [D4] Với bảng phân tích, cân nhắc không khai `PRIMARY KEY` và kiểm tra tính duy nhất ở bước nạp.

So với PostgreSQL: ở đó ràng buộc `DEFERRABLE` giải quyết đúng ca này.

### Vấn đề 5 — Xung đột lạc quan

**Hiện tượng.** Hai thread cùng cập nhật bảng trạng thái, một bên nhận lỗi transaction conflict.

**Cơ chế.** Không chờ khoá: bên đến sau lỗi ngay. [D9] Vì chỉ phát hiện xung đột trên cùng hàng, các bất biến trải nhiều hàng (kiểu write skew) không được bảo vệ ◇; xem [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12]].

**Xử lý.** Retry cả giao dịch [D9]; tuần tự hoá ghi qua một thread.

### Vấn đề 6 — Nâng cấp và định dạng file

**Hiện tượng.** Một thành phần nâng lên 2.0, thành phần khác báo không mở được file.

**Cơ chế.** Xem 2.2. [D3]

**Xử lý.** Ghim phiên bản đồng bộ; đặt storage version cũ tường minh hoặc export/import; dữ liệu trao đổi giữa nhiều hệ nên để ở Parquet. Lưu ý thêm: 2.0.1 đã hoàn lại một thay đổi ngữ nghĩa của `MERGE`/`UPDATE ... FROM` khi nhiều hàng nguồn khớp một hàng đích [D2], nên đừng dựa vào hành vi ca đó.

---

### Vấn đề 7 — Truy vấn chậm dù "đã là columnar"

**Hiện tượng.** Lọc một khách hàng trên bảng hàng tỷ dòng vẫn quét gần hết.

**Cơ chế.** Columnar chỉ bỏ được **cột** không dùng; bỏ **hàng** cần zonemap, mà zonemap chỉ có ích khi giá trị gom cục bộ theo vật lý. [D4] ART chỉ đáng khi điều kiện chọn dưới khoảng 0,1% số hàng, và phải trả bằng bộ nhớ lúc tạo cùng tốc độ nạp. [D4]

**Đo.** Bật profiling, xem số hàng ra khỏi toán tử scan và thời gian của nó. [D10]

**Xử lý.** Nạp theo thứ tự cột hay lọc (`CREATE TABLE t2 AS SELECT * FROM t ORDER BY khach, ngay`); chỉ `SELECT` cột cần dùng; với tra điểm thường xuyên, cân nhắc ART hoặc đưa loại truy vấn đó về database OLTP.

**Giới hạn.** Một bảng chỉ có một thứ tự vật lý; hai kiểu lọc trái ngược thì phải chọn, hoặc giữ hai bản.

---

## 7. Lab

> [!warning] Chưa chạy
> Không có DuckDB trong sandbox và lệnh cài gói bị chặn; kết quả dưới là **kỳ vọng theo tài liệu**.

```sql
CREATE TABLE ev AS
SELECT i AS id, (i / 100000)::INT AS ngay, (random()*1000)::INT AS khach, random() AS tien
FROM range(5000000) t(i);

PRAGMA enable_profiling;
SELECT sum(tien) FROM ev WHERE ngay = 15;        -- zonemap có tác dụng
SELECT sum(tien) FROM ev WHERE khach = 15;       -- dữ liệu rải đều, khó loại row group

SET memory_limit = '200MB';
SET temp_directory = '/tmp/duck_spill';
SELECT id, count(*) FROM ev GROUP BY id ORDER BY 2 DESC LIMIT 5;   -- quan sát file tạm
```

Kỳ vọng: truy vấn đầu nhanh hơn rõ; truy vấn cuối sinh file trong thư mục tạm. Với `UPDATE` khoá chính: tạo bảng có `PRIMARY KEY`, nạp vài nghìn hàng, chạy `SET id = id + 1` và quan sát lỗi mô tả ở Vấn đề 4.

---

## 8. Hiểu lầm thường gặp

> [!question]- "DuckDB thay được PostgreSQL"
> Nó thiết kế cho phân tích; ghi đồng thời nhiều tiến trình cần lớp bổ sung. [D9]

> [!question]- "Giống SQLite nên nhiều tiến trình ghi được"
> Không. SQLite điều phối nhiều tiến trình bằng khoá file ([[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01]]); DuckDB read-write chỉ cho một tiến trình. [D9]

> [!question]- "In-memory engine nên dữ liệu phải vừa RAM"
> Không; có out-of-core. [D5]

> [!question]- "Thêm index là nhanh"
> ART chỉ giúp truy vấn rất chọn lọc và làm chậm ghi. [D4]

> [!question]- "memory_limit là trần tuyệt đối"
> Chỉ cho buffer manager. [D7]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng 100 000 hàng, 16 core, truy vấn chỉ dùng một thread. Vì sao?
> Chưa đủ một row group 122 880 hàng để chia.

> [!question]- Câu 2. Lọc theo `ngay` nhanh, lọc theo `khach` chậm dù cùng tỷ lệ chọn. Vì sao?
> Min/max của `ngay` hẹp theo row group vì nạp theo thứ tự; `khach` trải khắp.

> [!question]- Câu 3. Cần 5 pod cùng đọc báo cáo được làm mới mỗi giờ. Thiết kế?
> Một job ghi file mới, phát hành bất biến; pod mở `READ_ONLY` và chuyển file khi có bản mới.

> [!question]- Câu 4. Hai thread cùng append một bảng có lỗi không?
> Không, append không xung đột (ràng buộc duy nhất vẫn có thể bị vi phạm ◇).

---

## 10. Checklist

- [ ] Xác nhận tải là phân tích, không phải OLTP nhiều writer.
- [ ] Ghim phiên bản và storage version giữa mọi thành phần.
- [ ] `memory_limit`, `threads`, `temp_directory` đặt theo container.
- [ ] Nạp theo lô, sắp theo cột hay lọc.
- [ ] Chỉ tạo index khi đo thấy cần.
- [ ] Có retry cho transaction conflict.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Trong nhánh: [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite]] · [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB]]
- Columnar: [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree]] · [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản và lịch | D1 |
| Thay đổi ở 2.0 / 2.0.1 | D2 |
| Row group, header, tương thích | D3 |
| Zonemap, ART, giới hạn update/FK | D4 |
| Song song, spill, giới hạn, preserve_insertion_order | D5 |
| Vector | D6 |
| memory_limit 80%, temp 90% | D7 |
| MVCC, undo, WAL, checkpoint, bulk load | D8 |
| Đồng thời, Quack, DuckLake | D9 |
| Profiling | D10 |

- **D1** https://duckdb.org/release_calendar
- **D2** https://duckdb.org/2026/10/21/announcing-duckdb-200
- **D3** https://duckdb.org/docs/2.0/internals/storage.html
- **D4** https://duckdb.org/docs/2.0/sql/indexes.html
- **D5** https://duckdb.org/docs/2.0/guides/performance/how_to_tune_workloads.html
- **D6** https://duckdb.org/docs/2.0/internals/vector.html
- **D7** https://duckdb.org/docs/2.0/operations_manual/limits.html
- **D8** https://duckdb.org/2024/10/30/analytics-optimized-concurrent-transactions
- **D9** https://duckdb.org/docs/2.0/connect/concurrency.html
- **D10** https://duckdb.org/docs/2.0/configuration/pragmas.html

> Lưu ý trung thực: (1) Không chạy lab. (2) D8 là bài blog năm 2024; con số 16 MB và chi tiết undo có thể đã đổi ở 2.0. (3) Chưa mở nguồn về block size, codec từng kiểu, mức isolation chính thức, appender API, bộ nhớ theo thread: các chỗ này đánh ◇ hoặc không nêu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd và ZooKeeper: kho cấu hình có đồng thuận]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]] · [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
