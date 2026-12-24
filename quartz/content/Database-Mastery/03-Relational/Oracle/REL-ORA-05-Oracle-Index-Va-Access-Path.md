---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, oracle, relational, index, access-path, b-tree, bitmap-index, function-based-index, iot, clustering-factor, execution-plan, learning]
aliases: [Oracle index, Oracle access path, Oracle bitmap index, Oracle function-based index, Oracle index-organized table, Oracle IOT, clustering factor, index skip scan, invisible index]
---

# REL-ORA-05 — Oracle: index và access path

> **Bài này dành cho ai?** Bạn biết B-tree và đọc được execution plan cơ bản, giờ cần hiểu vì sao Oracle chọn (hoặc bỏ qua) một index, mỗi kiểu index trả giá ở đâu khi ghi, và những cấu trúc PostgreSQL không có tương đương trực tiếp: bitmap index, index-organized table, index skip scan.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bài trước liên quan: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] (block, rowid, row migration) và [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] (cardinality, cursor, đọc plan).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `WHERE cot IS NULL` thường không đi được index một cột, và làm sao để đi được?
> 2. Hai index cùng độ chọn lọc, vì sao một cái được dùng còn cái kia bị bỏ?
> 3. Khi nào index skip scan có lợi, và nó khác index full scan ở đâu?
> 4. Vì sao bitmap index nhanh ở kho dữ liệu nhưng làm nghẽn hệ OLTP?
> 5. Secondary index trên IOT tìm hàng bằng cách nào khi hàng không có địa chỉ vật lý cố định?
> 6. Muốn bỏ một index trên production mà còn đường lui thì làm thế nào?

> [!summary] TL;DR
> 1. B-tree của Oracle cân bằng: branch block để dẫn đường, leaf block giữ `(key, rowid)` và nối đôi với nhau. Hàng có **mọi** cột khoá là `NULL` không được index (trừ bitmap).
> 2. Access path quyết định bởi số block phải chạm, không chỉ số hàng. **Clustering factor** cho biết đi theo index sẽ nhảy qua bao nhiêu table block.
> 3. Full scan và fast full scan dùng multiblock I/O; index full scan đọc từng block theo thứ tự key.
> 4. Skip scan chia composite index thành nhiều "index con" theo giá trị cột đầu; chỉ đáng khi cột đầu ít giá trị.
> 5. Bitmap index: một entry cho một key và một dải rowid. DML khoá cả entry, tức khoá nhiều hàng.
> 6. Function-based index lưu **giá trị của biểu thức**; optimizer phải khớp được biểu thức trong truy vấn.
> 7. IOT để cả hàng trong leaf block của primary key; secondary index dùng **logical rowid** kèm physical guess có thể cũ.
> 8. `INVISIBLE` là công tắc thử nghiệm (index vẫn được duy trì); `UNUSABLE` là bỏ segment.

---

## 0. Ẩn dụ: thư viện có nhiều loại mục lục

- **Heap table** là kho sách xếp theo chỗ trống: sách mới nhét vào đâu còn chỗ.
- **B-tree index** là tủ phiếu xếp theo vần, mỗi phiếu ghi số kệ (rowid). Tìm một phiếu rất nhanh; lấy 500 cuốn nằm rải ở 500 kệ thì đi mỏi chân.
- **Bitmap index** là bảng đánh dấu: mỗi thể loại một dải ô, ô nào tô là cuốn đó thuộc loại. Giao hai thể loại chỉ cần chồng hai dải ô. Nhưng muốn sửa một ô, bạn phải cầm cả dải.
- **IOT** là tủ mà ngăn phiếu chứa luôn cuốn sách. Không phải ra kệ, nhưng sách có thể đổi ngăn khi tủ chật.

---

## 1. Cấu trúc B-tree của Oracle

### 1.1 Branch, leaf và chiều cao

Index B-tree có hai loại block: **branch block** dùng để tìm đường và **leaf block** chứa giá trị khoá. Cây cân bằng nên mọi leaf ở cùng độ sâu; *height* là số block từ root tới leaf, *branch level* (cột `BLEVEL` trong dictionary) bằng height trừ 1. Branch block chỉ giữ tiền tố khoá tối thiểu đủ để rẽ nhánh. [C]

Leaf block giữ từng giá trị được index cùng rowid của hàng, sắp theo `(key, rowid)`, và các leaf nối với nhau hai chiều. [C] Hệ quả:

- Tìm một giá trị tốn khoảng `height` lần đọc block [C], cộng thêm lần đọc table block.
- Range scan đi ngang theo chuỗi leaf, không phải quay lại root. Vì nối hai chiều nên quét giảm dần cũng được (`INDEX RANGE SCAN DESCENDING`). [AP]
- Index **unique** có một rowid cho mỗi key; index **nonunique** coi rowid là một phần của khoá sắp xếp. [C] Nhiều hàng trùng key vì thế nằm theo thứ tự rowid, tức theo thứ tự vật lý, tốt cho việc đọc table block liên tiếp.

Vì fan-out mỗi branch block lớn, cây hàng trăm triệu entry thường chỉ cao 3–5 tầng ◇. Đừng kỳ vọng rebuild để "giảm chiều cao" tạo ra khác biệt lớn.

### 1.2 NULL không có trong index (trừ vài trường hợp)

Oracle **không index hàng mà mọi cột khoá đều `NULL`**, ngoại trừ bitmap index và trường hợp cluster key là `NULL`. [C] Từ đó suy ra:

```sql
-- Index một cột: hàng shipped_at IS NULL không nằm trong index
CREATE INDEX ord_shipped_ix ON ord(shipped_at);

-- Composite với một hằng số: khoá không bao giờ toàn NULL, nên IS NULL đi được index
CREATE INDEX ord_shipped_ix2 ON ord(shipped_at, 0);
```

Cũng vì quy tắc này, index không thể thay bảng để trả lời `COUNT(*)` hay `ORDER BY` nếu cột được index còn cho phép `NULL`; index full scan được chọn cho `ORDER BY` khi các cột không nullable. [AP]

Quy tắc còn dùng ngược lại để tạo **index một phần**: biểu thức trả `NULL` cho các hàng không quan tâm thì chúng không chiếm chỗ. Tài liệu có ví dụ `CASE cust_valid WHEN 'A' THEN 'A' END`. [C]

PostgreSQL thì khác: B-tree có lưu `NULL` và có cú pháp `CREATE INDEX … WHERE` cho partial index ◇.

### 1.3 Nén khoá

- **Prefix compression**: tách mỗi entry thành phần tiền tố (lặp lại) và hậu tố, chỉ áp cho leaf block. Mặc định tiền tố là mọi cột trừ cột cuối với unique index, mọi cột với nonunique index; unique index một cột không nén kiểu này được. [C]
- **Advanced index compression**: chọn cách nén theo từng block, dùng được cho cả unique lẫn nonunique; `COMPRESS ADVANCED` mặc định mức HIGH. [C] Kiểm tra điều khoản license trước khi dùng ◇.

Nén làm index ít block hơn, đổi lại tốn CPU khi ghi ◇. Lợi nhiều nhất khi cột dẫn đầu lặp dày, ví dụ `(tenant_id, created_at)`.

---

## 2. Access path: optimizer có những đường nào

| Access path | Cách đọc | Khi nào hợp | Nguồn |
|---|---|---|---|
| `TABLE ACCESS FULL` | Đọc mọi block đã format dưới high water mark, multiblock I/O | Ít chọn lọc, không có index dùng được, bảng nhỏ, song song cao | [AP] |
| `TABLE ACCESS BY INDEX ROWID [BATCHED]` | Lấy hàng theo rowid; `BATCHED` gom vài rowid rồi đọc theo thứ tự block | Sau một index scan | [AP] |
| `INDEX UNIQUE SCAN` | Tối đa một rowid | Điều kiện bằng trên **mọi** cột của unique index | [AP] |
| `INDEX RANGE SCAN` | Đi theo thứ tự key trong một khoảng | Điều kiện trên cột dẫn đầu | [AP] |
| `INDEX FULL SCAN` | Đọc toàn index theo thứ tự key, single-block I/O | Cần thứ tự, hoặc index phủ đủ cột | [AP] |
| `INDEX FAST FULL SCAN` | Đọc segment index theo thứ tự trên đĩa, multiblock, bỏ qua branch | Truy vấn chỉ cần cột trong index; **không** cho thứ tự | [AP] |
| `INDEX SKIP SCAN` | Chia composite index thành index con theo giá trị cột đầu | Thiếu điều kiện cột đầu, cột đầu ít giá trị | [AP] |
| Index join (`index$_join$…`) | Hash join hai index trên rowid, không chạm bảng | Hợp các index đủ mọi cột cần | [AP] |
| `BITMAP …` | Gộp bitmap bằng phép Boolean rồi đổi ra rowid | Nhiều điều kiện trên cột ít giá trị | [AP] |

Ba điều hay bị hiểu nhầm:

1. **Index unique scan cần unique index, không chỉ cần constraint.** Nếu cột đã có sẵn nonunique index thì constraint có thể dùng index đó, và plan sẽ không phải unique scan. [AP]
2. **Full scan không phải "plan xấu".** Đọc 30% bảng bằng single-block read theo index thường tốn I/O hơn quét multiblock toàn bảng.
3. **Full scan đọc tới high water mark**, kể cả block đã trống sau `DELETE` (xem bài 01).

### 2.1 Chi phí của index range scan

Một mô hình nhẩm đủ dùng (đơn giản hoá, không phải công thức đầy đủ của CBO ◇):

```
cost ≈ blevel
     + leaf_blocks      × selectivity_của_điều_kiện_định_vị
     + clustering_factor × selectivity_của_điều_kiện_lọc_trên_index
```

Hạng cuối thường lớn nhất, và nó biến mất hoàn toàn khi index **phủ** truy vấn (không còn `TABLE ACCESS BY INDEX ROWID`).

Ví dụ: bảng 1 000 000 hàng trong 20 000 block, điều kiện chọn 1% hàng, `blevel = 2`, `leaf_blocks = 3000`.

| clustering_factor | Phần index | Phần table | Tổng ước lượng |
|---|---|---|---|
| 20 000 (xếp đúng thứ tự) | 2 + 30 | 200 | ~232 |
| 1 000 000 (rải hoàn toàn) | 2 + 30 | 10 000 | ~10 032 |

Cùng độ chọn lọc 1%, dòng thứ hai có thể thua full scan 20 000 block đọc theo lô lớn.

---

## 3. Clustering factor

![[Database-Mastery/assets/dbm-rel-ora-05-clustering-factor.svg]]

Clustering factor là tính chất của **một index**, không phải của bảng: nó đo các hàng có cùng giá trị khoá nằm gom hay rải về vật lý. Gần số **block** của bảng nghĩa là gom tốt; gần số **hàng** nghĩa là rải. Optimizer dùng nó để so index scan với full scan; tài liệu có ví dụ cùng dữ liệu, cùng câu lệnh, chỉ khác thứ tự hàng mà một bên chọn full scan, bên kia chọn range scan. [ST]

Cách tính quen thuộc là đi qua leaf entry theo thứ tự và tăng bộ đếm mỗi khi rowid trỏ sang table block khác ◇. Cách đếm này bi quan khi hàng rải trong **một nhóm nhỏ** block: hai block xen kẽ nhau bị đếm như nhảy liên tục, dù cả hai đã ở buffer cache. Oracle có preference `TABLE_CACHED_BLOCKS` của `DBMS_STATS`: số block trung bình được giả định đã nằm trong cache khi tính clustering factor. Nó chỉ có tác dụng khi thu thập bằng `DBMS_STATS`; statistics sinh ra lúc `CREATE INDEX` hay `REBUILD` dùng giá trị mặc định 1. [DS]

```sql
SELECT index_name, blevel, leaf_blocks, distinct_keys,
       clustering_factor, num_rows, last_analyzed
FROM   user_indexes
WHERE  table_name = 'ORD';

BEGIN
  DBMS_STATS.SET_TABLE_PREFS(USER, 'ORD', 'TABLE_CACHED_BLOCKS', '32');
  DBMS_STATS.GATHER_TABLE_STATS(USER, 'ORD', no_invalidate => FALSE);
END;
/
```

Giá trị 32 chỉ là ví dụ để thử, không phải khuyến nghị.

**Muốn đổi thực tế vật lý** thì phải xếp lại **bảng**, không phải index: nạp lại theo thứ tự, dùng IOT, partition theo cột truy vấn, hoặc attribute clustering ◇. Một bảng chỉ xếp vật lý theo một thứ tự, nên tối ưu clustering cho index này thường làm xấu index khác.

---

## 4. Bitmap index

![[Database-Mastery/assets/dbm-rel-ora-05-bitmap-entry.svg]]

Bitmap index vẫn được tổ chức trên một B-tree, nhưng leaf entry gồm: key, rowid thấp, rowid cao, và một bitmap cho dải rowid đó. [C] Bit bật nghĩa là hàng ở vị trí tương ứng mang giá trị key.

**Mạnh ở đâu.** Cột ít giá trị, bảng chỉ đọc hoặc sửa ít [C]; đặc biệt khi truy vấn có nhiều điều kiện mà mỗi điều kiện riêng lẻ không chọn lọc. Oracle gộp các bitmap bằng `BITMAP AND`, `BITMAP MERGE` (OR) rồi mới `BITMAP CONVERSION TO ROWIDS`. [AP] Bitmap index cũng index được hàng toàn `NULL` [C], nên `COUNT(*)` và `IS NULL` dùng được.

**Trả giá ở đâu.** DML khoá **entry**, không khoá từng bit, nên một thay đổi thường khoá mọi hàng mà entry đó phủ. [C] Đó là lý do tài liệu không coi nó phù hợp với phần lớn hệ OLTP. [C]

**Bitmap join index** index một cột của bảng chiều ngay trên rowid của bảng fact:

```sql
CREATE BITMAP INDEX sales_region_bjx
ON    sales (customers.region)
FROM  sales, customers
WHERE sales.cust_id = customers.id;
```

Phép join đã được tính sẵn lúc ghi; đổi lại việc nạp dữ liệu nặng thêm và có thêm ràng buộc khi tạo ◇.

PostgreSQL không lưu bitmap index trên đĩa; "Bitmap Heap Scan" của nó dựng bitmap trong bộ nhớ từ B-tree lúc chạy ◇. Hai khái niệm trùng tên nhưng khác nhau: của PostgreSQL không tạo phạm vi khoá nào khi ghi.

---

## 5. Function-based index

Index lưu **giá trị của biểu thức hoặc hàm**; database chỉ dùng nó khi biểu thức xuất hiện trong truy vấn, và `INSERT`/`UPDATE` phải tính biểu thức. [C]

```sql
CREATE INDEX cust_email_uix ON cust (LOWER(email));

SELECT * FROM cust WHERE LOWER(email) = :e;      -- dùng được
SELECT * FROM cust WHERE email = :e;             -- không dùng index này
```

Optimizer so khớp bằng cách so **cây biểu thức**, không phân biệt hoa thường và bỏ qua khoảng trắng. [C] Đừng kỳ vọng nó suy luận đại số: index trên `price * qty` chưa chắc khớp `qty * price * 1.0` ◇.

Ba điểm thực hành:

- Hàm do người dùng viết phải khai `DETERMINISTIC` mới index được ◇. Khai sai (hàm đọc bảng khác, phụ thuộc thời gian hay tham số session) thì index giữ giá trị cũ và truy vấn trả kết quả sai.
- Sửa thân hàm có thể làm index mất hiệu lực; có thể `ALTER INDEX … DISABLE` trong lúc sửa rồi `ENABLE`. [AD]
- Biểu thức có thêm một "cột ẩn" cần statistics. Sau khi tạo index, gather lại table statistics để optimizer biết phân bố của giá trị biểu thức ◇.

Ứng dụng đáng giá nhất là **unique có điều kiện**, thứ PostgreSQL làm bằng partial unique index:

```sql
-- Mỗi người dùng chỉ có tối đa một giỏ hàng đang mở
CREATE UNIQUE INDEX cart_one_open_uix
ON cart (CASE WHEN status = 'OPEN' THEN user_id END);
```

Hàng không `OPEN` cho giá trị `NULL` nên không vào index (mục 1.2).

---

## 6. Index-organized table (IOT)

IOT lưu cả hàng trong B-tree của primary key: cột không phải khoá nằm ngay trong leaf block, nên đọc theo primary key không cần thêm lần đọc data block và không cần index khoá chính riêng. Bắt buộc có primary key. [C]

```sql
CREATE TABLE sensor_reading (
  sensor_id  NUMBER,
  taken_at   TIMESTAMP,
  value      NUMBER,
  raw_json   VARCHAR2(4000),
  CONSTRAINT sensor_reading_pk PRIMARY KEY (sensor_id, taken_at)
) ORGANIZATION INDEX
  COMPRESS 1
  INCLUDING value
  OVERFLOW TABLESPACE users;
```

**Overflow area.** Entry trong index giữ khoá chính, một physical rowid trỏ sang phần tràn, và có thể thêm vài cột; phần còn lại nằm ở overflow segment. [C] Mục đích là giữ leaf block chứa được nhiều hàng. Truy vấn đụng cột nằm ở overflow phải trả thêm một lần đọc.

**Lợi.** Range scan theo `(sensor_id, khoảng thời gian)` đọc các hàng nằm liền nhau: clustering "miễn phí".

**Giá.** Hàng to làm ít hàng mỗi leaf, split nhiều hơn; chèn khoá ngẫu nhiên gây split khắp cây ◇. IOT không chứa được virtual column hay cột `LONG`, và không nằm trong table cluster được. [C]

### 6.1 Secondary index và logical rowid

![[Database-Mastery/assets/dbm-rel-ora-05-iot-logical-rowid.svg]]

Hàng trong IOT không có địa chỉ vật lý cố định, nên secondary index dùng **logical rowid** dựng từ primary key. Kèm theo là **physical guess**: vị trí của entry lúc nó được tạo, cho phép nhảy thẳng tới leaf block. Hàng đổi chỗ thì logical rowid vẫn đúng nhưng guess có thể cũ. [C]

| Tình trạng guess | Việc phải làm sau khi quét secondary index |
|---|---|
| Không có | Thêm một lần dò primary key từ root |
| Đúng | Một I/O lấy đúng block |
| Sai | Một I/O vào block sai, rồi dò theo primary key |

Nguồn: [C]. Guess cũ có thể được làm mới bằng `ALTER INDEX … UPDATE BLOCK REFERENCES` ◇.

**Bitmap index trên IOT** cần thêm một **mapping table** dạng heap, mỗi hàng chứa một logical rowid; bit đổi ra vị trí trong mapping table, rồi mới tra được IOT. [C]

So với InnoDB: bảng InnoDB luôn là clustered index, secondary index mang giá trị primary key và không có physical guess ◇. Vì vậy hai hệ cùng ghét primary key dài: nó bị chép vào mọi secondary index.

---

## 7. Vòng đời index trên production

### 7.1 Ba trạng thái dễ nhầm

| Trạng thái | DML còn duy trì? | Optimizer dùng? | Segment | Nguồn |
|---|---|---|---|---|
| `VISIBLE`, usable | Có | Có | Còn | [C] |
| `INVISIBLE` | Có | Không, trừ khi `OPTIMIZER_USE_INVISIBLE_INDEXES = TRUE` | Còn | [AD] |
| `UNUSABLE` | Không | Không | Bị bỏ | [C] |

Không thể đặt invisible cho riêng một index partition. [AD]

### 7.2 Tạo, rebuild, coalesce

`CREATE INDEX … ONLINE` và `ALTER INDEX … REBUILD ONLINE` cho phép DML trên bảng trong lúc dựng, nhưng không cho DDL; không hỗ trợ parallel DML; thời gian dựng tăng theo kích thước bảng và lượng DML đồng thời, nên chạy lúc tải thấp. [AD] Ở đầu và cuối thao tác vẫn cần chờ các transaction đang mở trên bảng, nên một transaction treo lâu làm lệnh "online" đứng theo ◇.

| | `COALESCE` | `REBUILD` |
|---|---|---|
| Làm gì | Gộp leaf block trong cùng nhánh, trả block để dùng lại | Dựng cây mới |
| Dung lượng thêm | Không cần | Cần |
| Đổi tablespace, storage | Không | Được |
| Giảm height | Không | Có thể |
| Online | Luôn | Khi thêm `ONLINE` |

Nguồn: [AD].

### 7.3 Đo index có được dùng không

Oracle tự theo dõi: `DBA_INDEX_USAGE` cho số lần truy cập, số lần thực thi và lần dùng cuối; dữ liệu trong bộ nhớ (`V$INDEX_USAGE_INFO`) được ghi xuống định kỳ mỗi 15 phút. [AD]

```sql
SELECT i.owner, i.index_name, u.total_access_count, u.total_exec_count, u.last_used
FROM   dba_indexes i
LEFT   JOIN dba_index_usage u ON u.owner = i.owner AND u.name = i.index_name
WHERE  i.owner = 'APP'
ORDER  BY u.total_exec_count NULLS FIRST;
```

Index không thấy trong view **chưa chắc** bỏ được: nó có thể cưỡng chế unique, che cho khoá ngoại (bài 03), hoặc chỉ phục vụ job cuối quý.

### 7.4 Automatic indexing

`DBMS_AUTO_INDEX` chạy nền mỗi 15 phút, tạo ứng viên ở dạng invisible, chỉ chuyển visible khi cải thiện hiệu năng, và xoá auto index không dùng sau 373 ngày theo mặc định; index nó tạo là B-tree local. Trang quản trị index ghi tính năng cần option **Real Application Testing** [AD]; điều kiện license thay đổi theo nền tảng và phiên bản, kiểm tài liệu *Licensing Information* của đúng bản bạn dùng trước khi bật.

```sql
EXEC DBMS_AUTO_INDEX.CONFIGURE('AUTO_INDEX_MODE', 'REPORT ONLY');
```

---

## 8. Những vấn đề hóc búa

### 8.1 Có index mà optimizer không dùng

**Hiện tượng.** Cột đã index, truy vấn vẫn `TABLE ACCESS FULL`.

**Cơ chế.** Bốn nhóm nguyên nhân khác hẳn nhau:

1. Index **không dùng được** cho điều kiện: cột bị bọc hàm [AP]; `VARCHAR2` so với số làm cột bị `TO_NUMBER` ngầm ◇; `IS NULL` trên index một cột [C]; thiếu cột dẫn đầu.
2. Index dùng được nhưng **đắt hơn**: ít chọn lọc hoặc clustering factor cao. [ST]
3. Optimizer **biết sai**: statistics cũ [AP], lệch dữ liệu không có histogram.
4. Index **bị tắt**: `INVISIBLE` hoặc `UNUSABLE`.

**Cách phát hiện.** Ép thử bằng hint rồi so cost và buffer thực tế:

```sql
SELECT /*+ GATHER_PLAN_STATISTICS INDEX(o ord_cust_ix) */ * FROM ord o WHERE cust_no = :c;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(format => 'ALLSTATS LAST +PREDICATE'));
```

Nếu hint không có tác dụng thì thuộc nhóm 1 hoặc 4. Nếu có tác dụng nhưng cost cao hơn và `Buffers` thực tế cũng cao hơn: optimizer đúng. Nếu cost cao hơn mà `Buffers` thấp hơn hẳn: nhóm 3 hoặc clustering factor bị đánh giá bi quan.

**Xử lý.** Sửa kiểu bind cho khớp cột; viết điều kiện thành khoảng thay vì bọc hàm (`created_at >= :d AND created_at < :d + 1`); tạo function-based index; sửa statistics. Hint là công cụ chẩn đoán, không phải lời giải lâu dài.

### 8.2 Clustering factor xấu, rebuild index không giúp

**Hiện tượng.** Truy vấn theo khoảng thời gian chậm dần; đội vận hành rebuild index, không đổi gì.

**Cơ chế.** Clustering factor phản ánh vị trí hàng trong **bảng** [ST]. Rebuild chỉ xếp lại index. Với nhiều session chèn đồng thời, ASSM cố ý rải hàng của các session sang các block khác nhau để giảm tranh chấp ◇, nên hàng chèn gần nhau về thời gian nằm xen kẽ trong một cụm block, và phép đếm "đổi block" phóng đại mức rải.

**Xử lý.** (a) Nếu hàng thực ra gom trong cụm nhỏ: đặt `TABLE_CACHED_BLOCKS` rồi gather lại [DS], và kiểm chứng plan trước/sau. (b) Nếu rải thật: phủ truy vấn bằng index rộng hơn, hoặc đổi tổ chức vật lý (IOT, partition).

**Giới hạn.** Sau `REBUILD`, statistics của index được sinh lại với giá trị mặc định 1 [DS], nên rebuild có thể **đẩy** clustering factor về con số bi quan và làm plan đổi cho tới lần gather kế tiếp.

### 8.3 Index "mép phải": nhiều phiên chèn vào cùng một leaf block

**Hiện tượng.** Khoá sinh từ sequence, tải chèn tăng thì thông lượng chững lại; wait nổi lên `buffer busy waits` trên index block và `enq: TX - index contention`.

**Cơ chế.** Khoá tăng dần khiến mọi phiên chèn vào leaf ngoài cùng bên phải. [TG] Khi leaf đầy phải split, phiên khác cần chỗ đó chờ split xong; đó là `enq: TX - index contention`. [TG] Trên RAC, block này còn bị chuyền qua lại giữa các instance (bài 04).

**Đo.** `V$SESSION.ROW_WAIT_OBJ#` của phiên đang chờ `buffer busy waits` rồi tra `DBA_OBJECTS.DATA_OBJECT_ID` [TG]; thống kê "leaf node splits" trong `V$SYSSTAT` ◇.

**Xử lý và đánh đổi.**

| Cách | Được | Mất |
|---|---|---|
| Global **hash partitioned** index [TG] | Chia mép phải thành N điểm chèn, vẫn range scan được | Range scan phải dò mọi index partition ◇ |
| `REVERSE` key index | Rải khoá liên tiếp ra khắp cây | Mất range scan theo giá trị khoá; cần cả index nằm trong cache ◇ |
| Sequence `CACHE` lớn, mỗi instance một dải | Giảm giao nhau giữa instance ◇ | Số không liên tục |
| Khoá ghép `(shard, seq)` | Kiểm soát được độ rải | Truy vấn theo `seq` đơn lẻ kém đi |

Đừng đổi sang UUID ngẫu nhiên chỉ để trị điểm nóng: nó rải điểm chèn ra **toàn** cây, tăng số block phải giữ trong cache.

### 8.4 Bitmap index trên bảng có ghi đồng thời

**Hiện tượng.** Hai request sửa hai đơn hàng **khác nhau** lại chờ nhau, đôi khi deadlock `ORA-00060`.

**Cơ chế.** Cột `status` có bitmap index. Đổi `'NEW'` thành `'PAID'` phải sửa hai entry, khoá mọi hàng trong hai dải đó [C]. Hai transaction khoá các dải theo thứ tự ngược nhau là đủ tạo deadlock.

**Đo.** `V$SESSION.EVENT` là `enq: TX - row lock contention` nhưng `ROW_WAIT_OBJ#` chỉ tới index, chế độ xin là 4 thay vì 6 ◇.

**Xử lý.** Đổi sang B-tree, hoặc bỏ hẳn index và dùng function-based index chỉ chứa trạng thái hiếm (`CASE WHEN status = 'NEW' THEN 1 END`). Với kho dữ liệu nạp theo lô: đặt bitmap index `UNUSABLE` trước khi nạp, rebuild sau.

### 8.5 Thứ tự cột và cái bẫy skip scan

**Hiện tượng.** Index `(tenant_id, created_at)` phục vụ tốt khi có vài tenant; sau khi lên vài chục nghìn tenant, truy vấn chỉ lọc `created_at` chậm hẳn.

**Cơ chế.** Skip scan tương đương chạy một lần dò cho **mỗi giá trị** của cột đầu, nên chỉ lợi khi cột đầu ít giá trị khác nhau còn cột sau nhiều. [AP] Số giá trị tăng thì chi phí tăng tuyến tính theo nó.

**Xử lý.** Coi skip scan là phao cứu, không phải thiết kế. Nếu truy vấn theo `created_at` quan trọng, tạo index riêng. Quy tắc chọn thứ tự: cột lọc bằng đứng trước cột lọc khoảng; trong các cột lọc bằng, ưu tiên cột mà nhiều truy vấn cùng dùng.

### 8.6 IOT chậm dần qua secondary index

**Hiện tượng.** Ngay sau khi nạp, truy vấn qua secondary index nhanh; vài tuần sau số buffer mỗi hàng tăng, dù plan không đổi.

**Cơ chế.** Leaf split chuyển hàng sang block khác, guess không được cập nhật theo; guess sai tốn thêm một I/O vô ích trước khi dò lại theo primary key. [C]

**Đo.** `PCT_DIRECT_ACCESS` trong `DBA_INDEXES` cho tỷ lệ guess còn đúng ◇.

**Xử lý.** Cập nhật block reference hoặc rebuild secondary index theo chu kỳ; nếu bảng chèn khoá ngẫu nhiên và chủ yếu đọc qua secondary index thì nó không nên là IOT.

### 8.7 Xoá index mà còn đường lui

**Hiện tượng.** Bảng có 14 index, chèn chậm; không ai dám xoá.

**Quy trình.**

1. Xem `DBA_INDEX_USAGE` qua đủ một chu kỳ nghiệp vụ. [AD]
2. Loại khỏi danh sách: unique/PK, index che khoá ngoại.
3. `ALTER INDEX … INVISIBLE`. Index vẫn được duy trì nên bật lại tức thì. [AD]
4. Theo dõi plan và thời gian đáp ứng; khi ổn mới `DROP`, giữ sẵn DDL tạo lại.

**Bẫy.** Invisible **không** giảm chi phí ghi [AD], nên đừng đo lợi ích ghi ở bước 3. Và invisible index vẫn tiếp tục che khoá ngoại về mặt khoá ◇, nên bước 4 (drop) mới là lúc lỗi khoá bảng con xuất hiện.

---

## 9. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Chưa chạy
> Các lab dưới đây **chưa được chạy**; mọi "kỳ vọng" suy ra từ tài liệu. Chỉ dùng database thử nghiệm.

**Lab 1 — Cùng dữ liệu, khác clustering factor.**

```sql
CREATE TABLE t_sorted AS
SELECT level AS id, TRUNC((level-1)/100) AS grp, RPAD('x',200,'x') AS pad
FROM dual CONNECT BY level <= 100000;

CREATE TABLE t_random AS SELECT * FROM t_sorted ORDER BY DBMS_RANDOM.VALUE;

CREATE INDEX t_sorted_ix ON t_sorted(grp);
CREATE INDEX t_random_ix ON t_random(grp);
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'T_SORTED')
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'T_RANDOM')

SELECT index_name, clustering_factor FROM user_indexes
WHERE index_name IN ('T_SORTED_IX','T_RANDOM_IX');
```

Kỳ vọng: một giá trị gần số block, một gần số hàng. So plan của `SELECT COUNT(pad) … WHERE grp BETWEEN 10 AND 30` trên hai bảng.

**Lab 2 — NULL.**

```sql
CREATE TABLE t_null (a NUMBER, b VARCHAR2(10));
INSERT INTO t_null SELECT CASE WHEN MOD(level,1000)=0 THEN NULL ELSE level END, 'x'
FROM dual CONNECT BY level <= 100000;
CREATE INDEX t_null_a ON t_null(a);
EXEC DBMS_STATS.GATHER_TABLE_STATS(USER,'T_NULL')
EXPLAIN PLAN FOR SELECT * FROM t_null WHERE a IS NULL;
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY);
DROP INDEX t_null_a;
CREATE INDEX t_null_a ON t_null(a, 0);
-- chạy lại EXPLAIN PLAN
```

Kỳ vọng: lần đầu full scan, lần sau index range scan.

**Lab 3 — Phạm vi khoá của bitmap.**

```sql
CREATE TABLE t_bm (id NUMBER PRIMARY KEY, st VARCHAR2(5));
INSERT INTO t_bm SELECT level, 'NEW' FROM dual CONNECT BY level <= 1000; COMMIT;
CREATE BITMAP INDEX t_bm_st ON t_bm(st);
-- Session A: UPDATE t_bm SET st='PAID' WHERE id = 1;
-- Session B: UPDATE t_bm SET st='PAID' WHERE id = 2;   -- kỳ vọng: treo
-- Session C: SELECT sid, event, blocking_session FROM v$session WHERE blocking_session IS NOT NULL;
```

Lặp lại với B-tree index: B không treo.

**Lab 4 — Invisible.** Đặt index của Lab 1 thành `INVISIBLE`, xem plan đổi; bật `ALTER SESSION SET optimizer_use_invisible_indexes = TRUE` và xem lại.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Index phân mảnh, rebuild định kỳ là tốt"
> Rebuild dựng cây mới và tốn chỗ; coalesce thường đủ để gom leaf thưa [AD]. Rebuild theo lịch mà không đo trước chỉ tạo I/O, redo và rủi ro đổi statistics (mục 8.2).

> [!question]- "Cột ít giá trị thì dùng bitmap index"
> Số giá trị chỉ là một nửa điều kiện. Nửa còn lại là bảng gần như không bị sửa đồng thời [C].

> [!question]- "Full scan nghĩa là thiếu index"
> Đọc tỷ lệ lớn của bảng bằng multiblock I/O thường rẻ hơn đi qua index [AP].

> [!question]- "Đặt index invisible là đã bỏ được chi phí của nó"
> Không. DML vẫn duy trì đầy đủ [AD].

> [!question]- "IOT luôn nhanh hơn heap"
> Chỉ khi truy cập chính là theo primary key hoặc tiền tố của nó, và hàng nhỏ.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Index `(a, b)`, hàng có `a = NULL, b = 5`. Hàng này có trong index không?
> Có. Chỉ hàng mà **mọi** cột khoá `NULL` mới bị bỏ [C].

> [!question]- Câu 2. `SELECT col FROM t ORDER BY col` không dùng index trên `col`. Vì sao?
> `col` nullable: index thiếu các hàng `NULL` nên không trả đủ kết quả [C][AP]. Khai `NOT NULL` nếu đúng nghiệp vụ.

> [!question]- Câu 3. Fast full scan có bỏ được bước sort cho `ORDER BY` không?
> Không. Nó đọc block theo thứ tự trên đĩa [AP].

> [!question]- Câu 4. Bảng 10 000 block, index A có clustering factor 11 000, index B có 900 000, bảng 1 000 000 hàng. Cùng lọc 2%, ước lượng số table block phải chạm qua mỗi index?
> Theo mô hình nhẩm: A ≈ 220, B ≈ 18 000 lượt đọc. B đắt hơn cả việc quét toàn bộ 10 000 block.

> [!question]- Câu 5. Vì sao khoá chính dài làm IOT đắt hai lần?
> Nó làm branch và leaf của IOT chứa ít entry hơn, và được chép vào mọi secondary index dưới dạng logical rowid [C].

---

## 12. Checklist thực hành

- [ ] Mỗi index gắn được với ít nhất một truy vấn, một constraint hoặc một khoá ngoại.
- [ ] Kiểu của bind variable khớp kiểu cột; không bọc hàm lên cột đã index nếu không có function-based index tương ứng.
- [ ] Đã xem `clustering_factor` so với số block và số hàng trước khi kết luận "index vô dụng".
- [ ] Không có bitmap index trên bảng có ghi đồng thời.
- [ ] Khoá tăng đơn điệu trên bảng chèn nhiều: đã đo `buffer busy waits` và `enq: TX - index contention`.
- [ ] Gather statistics sau khi tạo hoặc rebuild index nếu dùng `TABLE_CACHED_BLOCKS`.
- [ ] Xoá index qua bước `INVISIBLE`, có DDL tạo lại.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]]. Partition và index trên bảng partition được đào sâu ở REL-ORA-06.

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Tài liệu tham chiếu là bộ 26ai, đánh số `23.26.x` [RN]; bản on-premises cho Linux x86-64 phát hành tháng 1/2026 [GA]. Hệ đang chạy 19c vẫn dùng được phần lớn nội dung nhưng phải đối chiếu lại các view và tính năng mới ◇.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Cấu trúc branch/leaf, height và blevel, leaf nối đôi, unique và nonunique, quy tắc `NULL`, hai kiểu nén, unusable/invisible, bitmap entry và khoá entry, bitmap join index, function-based index và so khớp cây biểu thức, IOT, overflow, logical rowid, physical guess, mapping table | C |
| Đặc điểm từng access path, multiblock và single-block I/O, điều kiện unique scan, skip scan, gộp bitmap | AP |
| Định nghĩa clustering factor và ảnh hưởng tới lựa chọn plan | ST |
| `TABLE_CACHED_BLOCKS`; `CREATE INDEX`/`REBUILD` dùng giá trị 1 | DS |
| Coalesce và rebuild, ONLINE, invisible, `DBA_INDEX_USAGE`, automatic indexing, disable function-based index | AD |
| `buffer busy waits` trên right-hand index, hash partitioned index, `enq: TX - index contention` | TG |

### Danh mục nguồn

- [C] Database Concepts, Indexes and Index-Organized Tables: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/indexes-and-index-organized-tables.html
- [AP] SQL Tuning Guide, Optimizer Access Paths: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/optimizer-access-paths.html
- [ST] SQL Tuning Guide, Optimizer Statistics Concepts: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/optimizer-statistics-concepts.html
- [DS] PL/SQL Packages Reference, DBMS_STATS: https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_STATS.html
- [AD] Administrator's Guide, Managing Indexes: https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-indexes.html
- [TG] Database Performance Tuning Guide, Instance Tuning Using Performance Views: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/instance-tuning-using-performance-views.html
- [RN] Release numbers: https://docs.oracle.com/en/database/oracle/oracle-database/26/upgrd/oracle-database-release-numbers.html
- [GA] Oracle blog, GA on-premises: https://blogs.oracle.com/database/ga-of-oracle-ai-database-26ai-for-linux-x86-64-on-premises-platforms

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Mọi điểm có dấu ◇ là kiến thức nền **chưa đối chiếu** trong lần viết này, đáng chú ý: thuật toán đếm clustering factor, ảnh hưởng của ASSM, mô hình chi phí nhẩm ở mục 2.1 (đơn giản hoá), đánh đổi của reverse key, `PCT_DIRECT_ACCESS` và `UPDATE BLOCK REFERENCES`, mode khoá khi chờ bitmap, yêu cầu `DETERMINISTIC`, mọi so sánh với PostgreSQL và InnoDB. (3) Trang access path và trang tuning guide chỉ được đọc phần đầu (khoảng 100 000 ký tự).

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04 Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
