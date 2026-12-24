---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mysql, innodb, relational, storage-engine, b-tree, clustered-index, buffer-pool, doublewrite, change-buffer, learning]
aliases: [InnoDB internals, InnoDB kiến trúc, InnoDB page, clustered index, InnoDB buffer pool, doublewrite buffer, torn page]
---

# REL-MY-01 — InnoDB: kiến trúc page, index và buffer pool

> **Bài này dành cho ai?** Bạn vững PostgreSQL (heap, TID, shared buffers, WAL) và cần hiểu MySQL/InnoDB ở cùng độ sâu: một hàng thật sự nằm ở đâu trong file, vì sao khoá chính quyết định gần như mọi thứ, và bộ nhớ đệm của InnoDB khác `shared_buffers` ở điểm nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational (xem [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài đầu của track MySQL/InnoDB; các bài sau (REL-MY-02 redo/undo/binlog, REL-MY-03 khoá, REL-MY-04 replication) dựa trên các khái niệm ở đây.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Trong một page 16 KB, InnoDB tìm một khoá bằng cách nào khi các record không nằm theo thứ tự khoá?
> 2. Vì sao một truy vấn qua secondary index phải dò B-tree **hai lần**, và khi nào chỉ cần một lần?
> 3. Khoá chính ngẫu nhiên (UUID v4, hash) làm bảng to thêm bao nhiêu so với khoá tăng dần, và vì sao?
> 4. Một lần quét toàn bảng 200 GB có đẩy hết dữ liệu nóng ra khỏi buffer pool không?
> 5. InnoDB đã có redo log, vì sao vẫn phải ghi mỗi page hai lần (doublewrite)?
> 6. Vì sao MySQL 8.4 tắt mặc định cả change buffer lẫn adaptive hash index?

> [!summary] TL;DR (8 dòng)
> 1. InnoDB lưu **mọi bảng dưới dạng một B+tree theo khoá chính** (clustered index). Hàng nằm ngay trong lá của cây, không có heap riêng.
> 2. Đơn vị lưu trữ là **page 16 KB**; 64 page liền nhau thành một **extent 1 MB**; mỗi index có hai **segment** (lá và không-lá).
> 3. Trong page, record được ghi nối tiếp theo thứ tự chèn nhưng **móc xích theo thứ tự khoá**; **page directory** ở cuối page cho phép tìm nhị phân rồi duyệt tối đa 8 record.
> 4. **Secondary index** lưu (cột index, khoá chính). Đọc cột ngoài index nghĩa là dò thêm clustered index một lần cho mỗi hàng.
> 5. **Buffer pool** quản lý page bằng LRU hai vùng: page mới đọc vào ở *midpoint* (3/8 tính từ đuôi), chỉ lên đầu khi được dùng lại sau `innodb_old_blocks_time`.
> 6. Page bẩn được ghi **vào doublewrite file trước, rồi mới vào vị trí thật**, vì page 16 KB có thể bị ghi dở và redo không sửa được page rách.
> 7. **Change buffer** hoãn việc sửa lá secondary index chưa nằm trong RAM; **adaptive hash index** dựng hash cho page nóng. Cả hai bật mặc định ở 8.0 và **tắt mặc định từ 8.4**.
> 8. `DELETE` chỉ đánh dấu xoá; chỗ trống được dùng lại **trong page**, file không tự nhỏ lại.

---

## 0. Ẩn dụ: cuốn từ điển và các bảng tra phụ

PostgreSQL giống một **kho hồ sơ xếp theo thứ tự nhập kho** (heap), kèm các sổ mục lục ghi "hồ sơ X ở kệ 12, ô 7". InnoDB giống một **cuốn từ điển**: nội dung được xếp sẵn theo mục từ, và bản thân mục từ chính là địa chỉ.

| Từ điển | InnoDB |
|---|---|
| Các mục từ xếp theo bảng chữ cái, nội dung nằm ngay tại mục từ | Clustered index: hàng nằm trong lá B+tree theo khoá chính |
| Một trang giấy cỡ cố định | Page 16 KB |
| Chữ đầu trang in ở mép giấy để lật nhanh | Page directory |
| Bảng tra theo chủ đề ở cuối sách, ghi "xem mục từ X" chứ không ghi số trang | Secondary index lưu khoá chính, không lưu địa chỉ vật lý |
| Bàn làm việc chỉ để được vài chục trang đang đọc | Buffer pool |
| Photo trang sắp sửa ra giấy nháp trước khi dán đè vào sách | Doublewrite buffer |

Bảng tra phụ ghi mục từ thay vì số trang có một lợi ích lớn: khi sách dàn lại trang (page split), bảng tra không phải sửa. Cái giá là mỗi lần tra phụ phải tra chính thêm một lần.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MySQL có hai nhánh phát hành: **LTS** (5 năm premier + 3 năm extended) và **Innovation** (chỉ được hỗ trợ tới bản Innovation kế tiếp). [M1]
> - **9.7 là dòng LTS cuối cùng đánh số tuần tự**; 9.7.0 được công bố tháng 4/2026. Từ tháng 7/2026 MySQL chuyển sang **đánh số theo lịch** dạng `YY.M.P.U`: 26.7.0 là bản đầu tiên. [M1][M2]
> - Đợt phát hành tháng 10/2026 gồm **26.10 (Innovation)**, **9.7.4 (LTS)** và **8.4.13 (LTS)**. [M3]
> - Bài này mô tả theo tài liệu **8.4** (các trang tôi đã mở). Lab chạy trên **8.0.46** (bản đóng gói của Ubuntu 24.04), nên một số mặc định trong lab là mặc định của 8.0; chỗ nào 8.4 đổi sẽ ghi rõ. Tôi chưa đối chiếu lại từng mặc định trên 9.7/26.10.

---

## 2. Không gian lưu trữ: tablespace → segment → extent → page

![[Database-Mastery/assets/dbm-rel-my-01-page-16kb.svg]]

- **Page** mặc định 16 KB; có thể chọn 4, 8, 32 hoặc 64 KB nhưng chỉ lúc khởi tạo instance. [I2]
- **Extent** là 1 MB với page tới 16 KB (tức 64 page 16 KB), 2 MB với page 32 KB, 4 MB với page 64 KB. [I2]
- **Segment** là "file bên trong tablespace". Mỗi index có hai segment: một cho các page không-lá, một cho các page lá, để các lá (nơi chứa dữ liệu) nằm liền nhau trên đĩa. [I2]
- Segment lớn dần theo quy tắc: **32 page đầu cấp lẻ từng page**, sau đó cấp nguyên extent, tối đa 4 extent một lần. [I2] Vì thế bảng nhỏ không lãng phí cả megabyte, còn bảng lớn vẫn giữ được tính tuần tự.

Trong lab, file `.ibd` của một bảng 12 hàng có 6 page đầu: `FSP_HDR` (quản lý extent), `IBUF_BITMAP`, `INODE` (mô tả segment), `SDI` (metadata bảng dạng JSON), rồi page 4 là gốc clustered index và page 5 là gốc secondary index.

So với PostgreSQL: mỗi bảng và mỗi index của PostgreSQL là một file riêng gồm các block 8 KB; InnoDB gom bảng và **mọi** index của nó vào một file `.ibd`, phân biệt bằng segment.

---

## 3. Bên trong một page INDEX

### 3.1 Bố cục

| Vùng | Kích thước | Nội dung chính | Nguồn |
|---|---|---|---|
| FIL header | 38 byte | checksum (offset 0), số page (4), page trước/sau (8, 12), LSN của thay đổi mới nhất (16), kiểu page (24), space id (34) | [S2] |
| Page header | 36 byte, cộng hai FSEG header (chỉ dùng ở page gốc) | số slot directory, đỉnh heap, số record, con trỏ danh sách record đã xoá, số byte rác, hướng chèn gần nhất, `PAGE_MAX_TRX_ID`, level (lá = 0), index id | [S1][J1] |
| infimum, supremum | cố định, ở offset 99 và 112 | hai record giả đánh dấu cận dưới và cận trên của page | [J1] |
| User records | lớn dần xuống | record ghi theo thứ tự chèn | [J1] |
| Vùng trống | | | |
| Page directory | 2 byte mỗi slot, lớn dần lên từ cuối page | mảng offset tới record | [S3][J1] |
| FIL trailer | 8 byte | checksum kiểu cũ và 4 byte thấp của LSN | [S2] |

Hai trường `prev`/`next` trong FIL header nối các page **cùng một tầng** thành danh sách liên kết đôi theo thứ tự khoá [J1]; quét dải (range scan) đi ngang qua các lá mà không cần quay lên tầng trên.

LSN xuất hiện ở cả đầu và cuối page là có chủ ý: nếu page bị ghi dở, hai nửa sẽ mang LSN khác nhau và checksum sai. Đây là cách InnoDB **phát hiện** torn page (mục 7).

### 3.2 Record: móc xích theo khoá, không theo vị trí

Mỗi record ở định dạng COMPACT/DYNAMIC gồm, theo thứ tự trên đĩa [I3]:

1. Danh sách độ dài các cột có độ dài thay đổi (1 hoặc 2 byte mỗi cột, **xếp ngược**).
2. Bitmap NULL: `CEILING(N/8)` byte với N là số cột cho phép NULL. Cột NULL không tốn byte dữ liệu.
3. Header cố định **5 byte**: cờ (trong đó có bit *delete-mark*), `n_owned`, `heap_no`, kiểu record, và **offset tương đối tới record kế tiếp theo thứ tự khoá**.
4. Dữ liệu: các cột khoá, rồi (ở clustered index) `DB_TRX_ID` 6 byte và `DB_ROLL_PTR` 7 byte, rồi các cột còn lại. Bảng không có khoá chính có thêm `DB_ROW_ID` 6 byte.

Con trỏ tới record chỉ vào **ranh giới giữa header và dữ liệu**: đọc lùi để lấy header, đọc tiến để lấy dữ liệu. [J1]

Bytes thật từ lab (bảng `t_small(id INT PK, status VARCHAR(10), note VARCHAR(20) NULL)`, hàng `(10, 'NEW', 'a')`):

```
01 03 | 00 | 00 00 10 00 1c | 80 00 00 0a | 00 00 00 00 05 14 | 81 00 00 01 18 01 10 | 4e 45 57 | 61
 độ dài  NULL   header 5 byte    id = 10       trx_id = 1300       roll_ptr 7 byte        'NEW'    'a'
 (note=1, status=3)  next = +0x1c = 28 byte
```

`80 00 00 0a` là số 10 với bit dấu bị đảo, để so sánh byte cho ra đúng thứ tự số có dấu. Với hàng `(20, 'PAID', NULL)`, bitmap NULL là `01` và danh sách độ dài chỉ còn một byte `04`.

### 3.3 Page directory: tìm nhị phân trên danh sách liên kết

Record được nối bằng con trỏ một chiều nên tự nó chỉ duyệt tuyến tính được. Page directory giải quyết việc này [S3][J1]:

- Directory là mảng các offset 2 byte, nằm sát FIL trailer và **sắp theo thứ tự khoá**.
- Mỗi slot trỏ tới record **cuối** của một nhóm record liền kề; record đó ghi `n_owned` là kích thước nhóm.
- Bất biến: mỗi slot sở hữu **tối thiểu 4, tối đa 8** record (`PAGE_DIR_SLOT_MIN_N_OWNED = 4`, `PAGE_DIR_SLOT_MAX_N_OWNED = 8`); riêng slot đầu và slot cuối được phép ít hơn. [S3]

Tìm một khoá = tìm nhị phân trên các slot (O(log số slot)) rồi duyệt tối đa 8 record trong nhóm. Chèn làm một nhóm vượt 8 thì nhóm bị tách và directory thêm một slot.

Kết quả tôi đọc được từ page gốc của `t_small` sau khi chèn 12 hàng khoá 10…120:

```
n_recs=12  n_dir_slots=4  heap_top=472
directory = [99, 216, 332, 112]         # infimum, record id=40, record id=80, supremum
n_owned   :  1    4    4    5           # supremum sở hữu 90,100,110,120 và chính nó
```

Ở page gốc của secondary index `ix_status`, thứ tự `heap_no` theo chuỗi khoá là `5, 9, 13, 2, 4, 6, …`: record nằm theo thứ tự chèn, còn chuỗi `next` đi theo thứ tự `(status, id)`, bắt đầu từ các entry `DONE`.

---

## 4. Clustered index và secondary index

![[Database-Mastery/assets/dbm-rel-my-01-clustered-secondary.svg]]

### 4.1 InnoDB chọn clustered index thế nào

Theo thứ tự ưu tiên [I7]:

1. `PRIMARY KEY` nếu có.
2. Nếu không, index `UNIQUE` **đầu tiên** mà mọi cột đều `NOT NULL`.
3. Nếu không có cả hai, InnoDB tự sinh index ẩn `GEN_CLUST_INDEX` trên một cột row ID 6 byte tăng dần.

Bảng nào cũng có clustered index; bạn chỉ chọn được nó là gì.

### 4.2 Secondary index lưu khoá chính

Mỗi entry của secondary index chứa các cột được đánh index **cộng các cột khoá chính** của hàng; InnoDB dùng giá trị khoá chính đó để tìm hàng trong clustered index. [I7] Bytes thật của entry đầu tiên trong `ix_status`: `44 4f 4e 45 | 80 00 00 28` = `'DONE'` + id 40. Không có `trx_id` hay `roll_ptr` cho từng entry; page secondary index chỉ có một trường `PAGE_MAX_TRX_ID` ở header (trong lab: 1300 ở page secondary, 0 ở page clustered). [S1]

Hệ quả:

- **Hai lần dò cây** cho mỗi hàng khi truy vấn cần cột nằm ngoài index. Nếu mọi cột cần thiết đã có trong index (kể cả khoá chính, vốn được gắn kèm), truy vấn dừng ở secondary index: *covering index*.
- **Khoá chính dài làm mọi secondary index to theo.** Tài liệu nói thẳng nên dùng khoá chính ngắn. [I7]
- **Page split ở clustered index không buộc sửa secondary index**, vì secondary index không giữ địa chỉ vật lý.
- Vì entry không mang thông tin phiên bản, khi `PAGE_MAX_TRX_ID` của page cho thấy có thể có thay đổi mà transaction đang đọc chưa được phép thấy, InnoDB phải sang clustered index để kiểm tra, kể cả với truy vấn "covering". ◇ (Chi tiết MVCC ở REL-MY-02.)

So với PostgreSQL: index của PostgreSQL trỏ tới TID trong heap. `UPDATE` tạo tuple mới ở vị trí mới nên mọi index phải thêm entry, trừ khi là HOT update. InnoDB cập nhật tại chỗ trong clustered index và chỉ đụng tới những secondary index có cột bị đổi. Đổi lại, đọc qua index phụ ở PostgreSQL là một bước nhảy thẳng tới heap, còn ở InnoDB là một lần dò B-tree nữa.

### 4.3 Độ đầy của page

Khi chèn vào clustered index, InnoDB cố để trống 1/16 page cho các lần sửa sau. Chèn **tuần tự** cho page đầy khoảng 15/16; chèn **ngẫu nhiên** cho page đầy từ 1/2 tới 15/16. Khi độ đầy tụt dưới `MERGE_THRESHOLD` (mặc định 50%), InnoDB thử gộp page với hàng xóm. [I8]

---

## 5. Định dạng hàng và cột off-page

| Row format | Header record | Cột dài | Tiền tố index tối đa | Nguồn |
|---|---|---|---|---|
| REDUNDANT | 6 byte | Giữ 768 byte đầu trong page, phần còn lại ra overflow page | 767 byte | [I3] |
| COMPACT | 5 byte | Như trên: 768 byte + con trỏ 20 byte | 767 byte | [I3] |
| **DYNAMIC** (mặc định) | 5 byte | Khi hàng quá dài, cột dài nhất được đưa **toàn bộ** ra ngoài, trong page chỉ còn con trỏ 20 byte | 3072 byte | [I3] |
| COMPRESSED | 5 byte | Như DYNAMIC, kèm nén page | 3072 byte | [I3] |

Quy tắc nền: một hàng phải nhỏ hơn **khoảng nửa page** (xấp xỉ 8 KB với page 16 KB); vượt quá thì InnoDB chọn dần các cột độ dài thay đổi dài nhất để đưa ra overflow page cho tới khi record vừa. [I2][I3] Lý do của "nửa page": một page B-tree phải chứa được ít nhất hai record, nếu không cây suy biến thành danh sách liên kết. ◇

Với DYNAMIC, cột `TEXT`/`BLOB` từ 40 byte trở xuống luôn nằm trong page. [I3]

---

## 6. Buffer pool

![[Database-Mastery/assets/dbm-rel-my-01-buffer-pool-doublewrite.svg]]

### 6.1 LRU hai vùng

Buffer pool giữ page trong một danh sách LRU có điểm chèn ở giữa [I1][I9]:

- **3/8 danh sách phía đuôi là vùng old**, phần còn lại là vùng new (young). Tỷ lệ này là `innodb_old_blocks_pct`, mặc định 37, phạm vi 5–95.
- Page đọc từ đĩa (do truy vấn hay read-ahead) được chèn vào **midpoint**, tức đầu vùng old.
- Một page ở vùng old được truy cập thì thành "young" và chuyển lên đầu vùng new, **nhưng** chỉ khi lần truy cập đó cách lần truy cập đầu tiên ít nhất `innodb_old_blocks_time` (mặc định 1000 ms). Các lần chạm trong cửa sổ này không được tính.
- Page ở vùng new chỉ được đưa lại lên đầu khi nó đã trôi cách đầu một khoảng nhất định, để tránh sửa danh sách ở mỗi lần đọc.
- Cần chỗ thì loại page ở đuôi.

Ý nghĩa của cửa sổ 1000 ms: một lượt quét bảng chạm mỗi page vài lần liên tiếp trong vài mili-giây rồi không bao giờ quay lại. Những page đó không kịp thành young, trôi dần về đuôi vùng old và bị loại, trong khi tập page nóng ở vùng new không bị đụng tới. [I9]

So với PostgreSQL: `shared_buffers` dùng clock-sweep với bộ đếm sử dụng cho mỗi buffer, và PostgreSQL còn dựa vào page cache của hệ điều hành (double buffering). InnoDB với `innodb_flush_method = O_DIRECT` (mặc định trên Linux từ 8.4 [M4]) bỏ qua page cache, nên buffer pool thường được cấp phần lớn RAM của máy.

### 6.2 Ba danh sách

Ngoài LRU list còn có **free list** (page chưa dùng) và **flush list** (page bẩn). Ở `INFORMATION_SCHEMA.INNODB_BUFFER_POOL_STATS` chúng hiện thành `FREE_BUFFERS`, `DATABASE_PAGES`, `OLD_DATABASE_PAGES`, `MODIFIED_DATABASE_PAGES`. [I1] Flush list được sắp theo LSN của lần sửa **cũ nhất** chưa ghi ra đĩa của mỗi page, nên ghi từ đuôi flush list chính là đẩy checkpoint tiến lên. ◇

### 6.3 Ai ghi page bẩn ra đĩa

Các **page cleaner thread** làm việc này [I10]:

- Bắt đầu ghi sớm khi tỷ lệ page bẩn chạm `innodb_max_dirty_pages_pct_lwm` (mặc định 10%), ghi mạnh khi chạm `innodb_max_dirty_pages_pct` (mặc định 90%).
- **Adaptive flushing** điều chỉnh tốc độ ghi theo tốc độ sinh redo, để tránh tình huống redo log đầy.
- Nếu redo vẫn đầy, xảy ra **sharp checkpoint**: mọi page bẩn có redo nằm trong phần log sắp bị tái sử dụng phải được ghi ra trước, thông lượng tụt tạm thời. Điều này có thể xảy ra dù tỷ lệ page bẩn còn xa ngưỡng 90%.
- `innodb_io_capacity` là ngân sách IOPS cho việc ghi nền: mặc định 200 ở 8.0, **10000 từ 8.4**. [M4]
- `innodb_flush_neighbors` mặc định 0: không ghi kèm page bẩn lân cận trong cùng extent, phù hợp SSD.

---

## 7. Doublewrite buffer và torn page

Một page 16 KB được hệ điều hành và thiết bị ghi thành nhiều khối nhỏ hơn. Mất điện giữa chừng để lại page **nửa mới nửa cũ**: torn page.

Redo log không cứu được trường hợp này. Bản ghi redo của InnoDB phần lớn có dạng "tại page P, offset X, làm thao tác Y": nó giả định page P đang ở một trạng thái hợp lệ nào đó. ◇ Áp nó lên một page rách cho ra rác.

Cách InnoDB xử lý [I5]:

1. Page bẩn được ghi vào **doublewrite file** trước (theo lô, một lần `fsync`).
2. Sau đó mới ghi vào đúng vị trí trong file dữ liệu.
3. Khi crash recovery gặp page hỏng, InnoDB lấy bản lành trong doublewrite file rồi mới áp redo.

Chi phí: dữ liệu được ghi hai lần, nhưng tài liệu nhấn mạnh **không** phải gấp đôi số thao tác I/O, vì bản doublewrite là một lần ghi tuần tự lớn với một `fsync`. [I5]

Chi tiết cấu hình [I5][M4]:

- File có tên `#ib_<page_size>_<n>.dblwr` trong thư mục `innodb_doublewrite_dir` (mặc định là thư mục dữ liệu). Mỗi buffer pool instance có hai file: một cho page ghi từ flush list, một cho page ghi từ LRU list.
- `innodb_doublewrite` nhận `ON` (= `DETECT_AND_RECOVER`), `DETECT_ONLY` (chỉ ghi metadata, phát hiện được nhưng không sửa được) và `OFF`.
- `innodb_doublewrite_pages`: 4 ở 8.0 (bằng `innodb_write_io_threads`), **128 từ 8.4**.

PostgreSQL giải cùng bài toán theo hướng khác: lần sửa đầu tiên lên một page sau mỗi checkpoint ghi **toàn bộ page** vào WAL (`full_page_writes`). InnoDB trả giá ở đường ghi dữ liệu; PostgreSQL trả giá ở kích thước WAL, và giá đó dồn vào ngay sau checkpoint.

---

## 8. Change buffer và adaptive hash index

### 8.1 Change buffer

Chèn vào clustered index theo khoá tăng dần là tuần tự; chèn vào secondary index thì rơi vào vị trí gần như ngẫu nhiên. Nếu page lá cần sửa **không** nằm trong buffer pool, InnoDB ghi thay đổi vào change buffer thay vì đọc page đó lên; thay đổi được trộn vào page khi page được đọc vì lý do khác, hoặc bởi luồng nền lúc rảnh. [I4]

- Áp dụng cho chèn, đánh dấu xoá và purge trên secondary index.
- Trên đĩa, change buffer nằm trong **system tablespace**, nên nó sống qua restart.
- Chiếm tối đa `innodb_change_buffer_max_size` = 25% buffer pool.
- Không áp dụng nếu secondary index có cột giảm dần hoặc khoá chính có cột giảm dần.
- Không dùng được cho thao tác chèn vào index `UNIQUE`, vì kiểm tra trùng buộc phải đọc page. ◇ (Trang tài liệu tôi mở chỉ nói secondary index "thường không unique"; khẳng định này là kiến thức nền.)

`innodb_change_buffering` mặc định là `all` ở 8.0 và **`none` từ 8.4**. [I4][M4]

### 8.2 Adaptive hash index (AHI)

InnoDB theo dõi các lần tìm kiếm trên index; với những page được truy cập thường xuyên, nó tự dựng một hash index trên **tiền tố của khoá**, trỏ thẳng tới record, bỏ qua việc dò từ gốc. [I6]

- Hiệu quả nhất khi bảng gần như nằm trọn trong RAM và truy vấn là tra theo khoá.
- AHI được chia thành `innodb_adaptive_hash_index_parts` = 8 phần, mỗi phần một latch. Dưới tải nặng (nhiều join đồng thời) latch này thành điểm tranh chấp; truy vấn `LIKE '%...'` cũng không được lợi. [I6]
- Mặc định `ON` ở 8.0, **`OFF` từ 8.4**. [M4]

---

## 9. Những vấn đề hóc búa

### 9.1 Khoá chính ngẫu nhiên: bảng phình và buffer pool bị xới

**Hiện tượng.** Hai bảng cùng schema, cùng 200 000 hàng; một bảng khoá chính tăng dần, một bảng khoá chính là chuỗi hash. Bảng thứ hai to hơn rõ rệt và chèn chậm hơn; ở quy mô lớn hơn RAM, tốc độ chèn sụp hẳn.

**Cơ chế.** Clustered index buộc hàng phải nằm đúng vị trí theo khoá. Khoá tăng dần luôn chèn vào lá cuối cùng: InnoDB nhận ra hướng chèn (trường `PAGE_DIRECTION` trong page header [S1]) và lấp page tới 15/16. Khoá ngẫu nhiên rơi vào một lá bất kỳ; lá đầy thì tách đôi thành hai lá nửa đầy, và độ đầy trung bình nằm trong khoảng 1/2–15/16. [I8] Tệ hơn, **mọi lá đều là lá "nóng"**: tập page cần có trong buffer pool là cả bảng chứ không chỉ phần đuôi.

**Giới hạn còn lại.** InnoDB không có cơ chế nào bù được lựa chọn khoá. Gộp page (`MERGE_THRESHOLD`) chỉ xảy ra khi page tụt dưới 50%.

**Đo** (đã chạy, 8.0.46, khoá `CHAR(32)` ascii, 200 000 hàng, mỗi hàng khoảng 160 byte):

| | Khoá `LPAD(n, 32, '0')` (tuần tự) | Khoá `MD5(n)` (ngẫu nhiên) |
|---|---|---|
| Số page lá của PRIMARY | 2129 | 2979 (+40%) |
| `DATA_LENGTH` | 35,2 MB | 56,3 MB |
| Thời gian một lệnh `INSERT … SELECT` | 3,4 s | 4,4 s |
| Hàng trên mỗi lá | khoảng 94 | khoảng 67 |

Ở đây cả bảng nằm gọn trong buffer pool 128 MB nên thời gian chỉ chênh khoảng 30%; khi bảng lớn hơn RAM, mỗi lần chèn ngẫu nhiên thành một lần đọc đĩa ngẫu nhiên.

**Xử lý.** Dùng khoá chính tăng đơn điệu (auto-increment, hoặc UUID có thứ tự thời gian như UUID v7 ◇) và giữ định danh ngẫu nhiên, nếu cần, ở một secondary index `UNIQUE`. Lưu ý hàm `UUID()` của MySQL sinh UUID v1: trong một vòng chèn liên tục, phần đầu của chuỗi tăng dần nên nó gần như tuần tự. Tôi đã vô tình đo bằng `UUID()` trước và thấy bảng **không** phình như kỳ vọng, phải đổi sang `MD5(n)` mới tái hiện được.

### 9.2 Chi phí ẩn của secondary index

**Hiện tượng.** Truy vấn `WHERE status = 'NEW'` trả về 5% bảng nhưng optimizer chọn quét toàn bảng; hoặc dùng index mà chậm hơn bạn nghĩ.

**Cơ chế.** Mỗi entry khớp trong secondary index kéo theo một lần dò clustered index từ gốc xuống lá: với N entry là N lần dò, mỗi lần có thể là một lần đọc đĩa ngẫu nhiên. Quét toàn bảng thì đọc tuần tự các lá clustered. Điểm hoà vốn thường ở mức vài phần trăm tới vài chục phần trăm số hàng, tuỳ dữ liệu có trong RAM không. ◇

**Đo** (đã chạy): trên `t_small`, `EXPLAIN SELECT id FROM t_small WHERE status='NEW'` cho `type=ref, key=ix_status, Extra=Using index`; đổi thành `SELECT note …` thì optimizer bỏ index và chọn `type=ALL` (bảng chỉ có 12 hàng, 6 hàng khớp). `Using index` xuất hiện dù `id` không được khai báo trong `ix_status`: khoá chính được gắn kèm sẵn.

**Xử lý.** Thiết kế index bao phủ cho truy vấn nóng; nhớ rằng khoá chính đã nằm sẵn ở cuối mọi secondary index nên không cần khai báo lại. Giữ khoá chính ngắn: với khoá `CHAR(32)` trong lab, secondary index trên một cột `INT` có 816 page lá cho 200 000 entry, tức khoảng 245 entry mỗi page. Nếu khoá chính là `BIGINT`, mỗi entry chỉ còn khoảng 17 byte thay vì 41 byte (header 5 + `INT` 4 + khoá chính), nên một page chứa được nhiều entry hơn khoảng 2,4 lần ở cùng độ đầy. ◇ (Ước tính theo kích thước record, tôi không đo.)

### 9.3 Hàng dài và cột off-page

**Hiện tượng.** Bảng có vài cột `VARCHAR` lớn hoặc `TEXT`; `SELECT *` chậm bất thường, hoặc gặp lỗi kích thước hàng khi tạo bảng nhiều cột.

**Cơ chế.** Hàng phải vừa khoảng nửa page. DYNAMIC đẩy **toàn bộ** cột dài nhất ra overflow page và để lại con trỏ 20 byte; COMPACT giữ lại 768 byte đầu của mỗi cột off-page. [I3] Đọc một cột off-page là thêm ít nhất một lần đọc page khác.

**Đo** (đã chạy): ba hàng, hàng 2 có hai cột `VARCHAR` 5000 byte, hàng 3 có hai cột 9000 byte và một `TEXT` 50 000 byte.

| | DYNAMIC | COMPACT |
|---|---|---|
| Byte đã dùng trong page lá (heap_top) | 5613 | 8685 |
| Page `LOB_FIRST` / `LOB_DATA` | 4 / 3 | 4 / 3 |

Cùng dữ liệu, COMPACT giữ nhiều byte hơn trong page lá vì các tiền tố 768 byte; số overflow page như nhau.

**Xử lý.** Tách cột lớn ít đọc ra bảng riêng nếu truy vấn nóng không cần nó; tránh `SELECT *`. Với DYNAMIC, một cột off-page chỉ để lại 20 byte trong page lá, nên mật độ hàng trên mỗi lá cao hơn COMPACT.

### 9.4 Torn page: vì sao không tắt doublewrite cho nhanh

**Hiện tượng.** Benchmark cho thấy tắt `innodb_doublewrite` tăng thông lượng ghi.

**Cơ chế.** Như mục 7: không có doublewrite, một lần mất điện đúng lúc ghi page để lại page mà redo không sửa được. InnoDB vẫn **phát hiện** được nhờ checksum, nhưng lúc đó chỉ còn cách khôi phục từ backup hoặc từ replica.

**Giới hạn.** Doublewrite bảo vệ khỏi ghi dở, không bảo vệ khỏi thiết bị nói dối về `fsync` hay hỏng dữ liệu âm thầm sau khi ghi xong.

**Đo** (đã chạy): sau các lab trên, `Innodb_dblwr_pages_written = 14881`, `Innodb_dblwr_writes = 3733`, `Innodb_pages_written = 15046`. Gần như mọi page ghi ra đều đi qua doublewrite, trung bình khoảng 4 page mỗi lô, khớp với `innodb_doublewrite_pages = 4` của 8.0.

**Xử lý.** Giữ `ON`. Chỉ cân nhắc tắt khi tầng lưu trữ bảo đảm ghi nguyên tử cho cả page: tài liệu nêu trường hợp thiết bị Fusion-io hỗ trợ atomic write, khi đó InnoDB tự tắt doublewrite. [I5] Hệ thống file copy-on-write cũng thường được nêu làm lý do, nhưng tôi không có nguồn chính thức cho việc đó. ◇ `DETECT_ONLY` là mức trung gian: rẻ hơn, biết được page hỏng, nhưng không tự sửa.

### 9.5 Buffer pool bị "ô nhiễm" bởi truy vấn quét lớn

**Hiện tượng.** Sau một lần `mysqldump` hoặc một báo cáo quét bảng lớn, độ trễ của truy vấn OLTP tăng trong vài phút.

**Cơ chế.** Midpoint insertion và `innodb_old_blocks_time` (mục 6.1) sinh ra để chặn chính điều này, nhưng có hai lỗ hổng: (a) truy vấn quét chạy lâu và chạm lại cùng page sau hơn 1 giây (ví dụ nested-loop join quay lại bảng trong); (b) vùng old vẫn chiếm 3/8 pool, nên 3/8 dữ liệu "ấm" bị thay bằng page của lượt quét.

**Đo.** `SHOW ENGINE INNODB STATUS` phần BUFFER POOL AND MEMORY, hoặc `INNODB_BUFFER_POOL_STATS`: `youngs/s` cao trong lúc không có lượt quét lớn nghĩa là page bị đẩy lên vùng new quá dễ; `non-youngs/s` cho biết bao nhiêu lần chạm không được tính. [I1] Trong lab: `POOL_SIZE = 8192`, `DATABASE_PAGES = 7207`, `OLD_DATABASE_PAGES = 2668` (đúng 37%), `PAGES_MADE_YOUNG = 1570`, `PAGES_NOT_MADE_YOUNG = 6232`.

**Xử lý.** Với bảng lớn hơn hẳn buffer pool và có lượt quét định kỳ, tài liệu gợi ý hạ `innodb_old_blocks_pct` (ví dụ 5) hoặc tăng `innodb_old_blocks_time` trong lúc chạy batch; đồng thời nhấn mạnh hiệu quả phụ thuộc tải và phải đo trước khi đổi ở production. [I9] Giải pháp cấu trúc hơn là chạy truy vấn quét trên replica.

### 9.6 Change buffer và AHI: tối ưu thành gánh nặng

**Hiện tượng.** (a) Sau một đợt nạp dữ liệu lớn, server khởi động lại hoặc truy vấn đầu tiên lên bảng chậm bất thường, I/O nền cao trong hàng giờ. (b) Trên máy nhiều core, thông lượng giảm khi tăng số luồng và `SHOW ENGINE INNODB STATUS` có nhiều luồng chờ latch của `btr0sea`.

**Cơ chế.** (a) Change buffer là **nợ I/O**: thay đổi đã commit nhưng chưa được áp vào page lá. Trộn có thể kéo dài hàng giờ khi có nhiều hàng và nhiều secondary index, và tiếp tục cả sau restart. [I4] (b) AHI là một cấu trúc dùng chung; mỗi lần dựng, sửa hay xoá entry cần latch ghi trên phần tương ứng. [I6]

**Vì sao 8.4 tắt mặc định.** Cả hai tối ưu được thiết kế cho đĩa quay và máy ít core: đọc ngẫu nhiên đắt, tranh chấp latch hiếm. Trên SSD/NVMe với hàng chục core, cán cân đảo chiều. ◇ (Lý giải này là của tôi; tài liệu "what's new" chỉ liệt kê thay đổi mặc định. [M4])

**Đo.** Change buffer: phần INSERT BUFFER AND ADAPTIVE HASH INDEX của `SHOW ENGINE INNODB STATUS`, và các metric `ibuf%` trong `INFORMATION_SCHEMA.INNODB_METRICS`. [I4] AHI: phần SEMAPHORES. [I6]

**Xử lý.** Giữ mặc định của phiên bản bạn chạy; chỉ bật lại sau khi benchmark với tải thật. Nâng cấp từ 8.0 lên 8.4 mà không đặt tường minh hai biến này nghĩa là hành vi **đổi ngầm**; nên ghi rõ giá trị trong file cấu hình trước khi nâng cấp.

### 9.7 `DELETE` xong mà file không nhỏ lại

**Hiện tượng.** Xoá 80% số hàng, file `.ibd` giữ nguyên kích thước.

**Cơ chế.** Ba tầng: (1) `DELETE` chỉ bật bit delete-mark trên record; (2) **purge** chạy sau, khi không còn transaction nào cần phiên bản cũ, mới gỡ record khỏi chuỗi và đưa nó vào danh sách record rỗng của page; (3) chỗ đó được dùng lại cho lần chèn sau **vào cùng page**. Page chỉ được trả lại cho segment khi nó rỗng hoặc được gộp; segment trả extent cho tablespace khi cả extent trống; còn file thì không tự co. [I2]

**Đo** (đã chạy): xoá hai hàng id 30 và 40 của `t_small`, đọc lại page: `n_recs` 12 → 10, `PAGE_GARBAGE = 61` byte, con trỏ danh sách rỗng trỏ tới offset 216, số slot directory 4 → 3 (hai nhóm được gộp), `heap_top` vẫn 472. Chèn id 35: record mới nằm đúng ở offset 216 (dùng lại `heap_no` 5), `PAGE_GARBAGE` còn 31, `heap_top` không đổi.

**Xử lý.** Dựng lại bảng (`OPTIMIZE TABLE` hoặc `ALTER TABLE … ENGINE=InnoDB`) nếu thật sự cần lấy lại dung lượng; với file-per-table, `TRUNCATE` trả chỗ về hệ điều hành. [I2] So với PostgreSQL: vai trò của purge tương đương `VACUUM` thường, và dựng lại bảng tương đương `VACUUM FULL`.

---

## 10. Lab tự chạy

> [!info] Đã chạy thật
> Mọi số liệu trong bài đến từ một instance **MySQL 8.0.46** (`mysql-server-core-8.0` của Ubuntu 24.04) tôi khởi tạo ngày 2026-12-23 với cấu hình mặc định, `innodb_buffer_pool_size` 128 MB. Trên 8.4 trở lên, các mặc định ở mục 6–8 khác như đã ghi.

```sql
CREATE TABLE t_small (id INT PRIMARY KEY, status VARCHAR(10) NOT NULL,
                      note VARCHAR(20) NULL, KEY ix_status(status));
INSERT INTO t_small VALUES (10,'NEW','a'),(20,'PAID',NULL),(30,'NEW','ccc'),(40,'DONE','d'),
  (50,'NEW',NULL),(60,'PAID','f'),(70,'NEW','g'),(80,'DONE','h'),(90,'NEW','i'),
  (100,'PAID','j'),(110,'NEW','k'),(120,'DONE','l');
FLUSH TABLES t_small FOR EXPORT;   -- ép ghi page ra file; nhớ UNLOCK TABLES sau khi đọc
```

Đọc page bằng Python (rút gọn; offset theo [S1][S2]):

```python
import struct
P = 16384
b = open('/duong/dan/datadir/lab/t_small.ibd', 'rb').read()
page = b[4*P:5*P]                                   # page 4 = gốc clustered index
print('type', struct.unpack('>H', page[24:26])[0])  # 17855 = INDEX
h = page[38:74]
n_slots, heap_top = struct.unpack('>HH', h[0:4])
n_recs = struct.unpack('>H', h[16:18])[0]
slots = [struct.unpack('>H', page[P-8-2*(i+1):P-8-2*i])[0] for i in range(n_slots)]
print(n_recs, n_slots, heap_top, slots)
pos = 99                                            # infimum
while True:                                         # đi theo chuỗi next
    rel = struct.unpack('>h', page[pos-2:pos])[0]
    print(pos, 'n_owned', page[pos-5] & 0x0f)
    if rel == 0: break
    pos += rel
```

So sánh khoá tuần tự và ngẫu nhiên:

```sql
CREATE TABLE orders_seq (id CHAR(32) CHARACTER SET ascii PRIMARY KEY, customer_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL, pad CHAR(100) CHARACTER SET ascii NOT NULL, KEY ix_c(customer_id));
CREATE TABLE orders_rnd LIKE orders_seq;
SET SESSION cte_max_recursion_depth = 300000;
INSERT INTO orders_seq WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<200000)
  SELECT LPAD(n,32,'0'), n%5000, n, REPEAT('x',100) FROM s;
INSERT INTO orders_rnd WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<200000)
  SELECT MD5(n), n%5000, n, REPEAT('x',100) FROM s;
ANALYZE TABLE orders_seq, orders_rnd;
SELECT table_name, index_name, stat_name, stat_value FROM mysql.innodb_index_stats
 WHERE database_name = DATABASE() AND stat_name IN ('size','n_leaf_pages');
```

Buffer pool và doublewrite:

```sql
SELECT POOL_SIZE, FREE_BUFFERS, DATABASE_PAGES, OLD_DATABASE_PAGES,
       PAGES_MADE_YOUNG, PAGES_NOT_MADE_YOUNG FROM INFORMATION_SCHEMA.INNODB_BUFFER_POOL_STATS;
SHOW GLOBAL STATUS LIKE 'Innodb_dblwr%';
```

---

## 11. Hiểu lầm thường gặp

> [!question]- "Bảng InnoDB có heap, primary key chỉ là một index như mọi index khác?"
> Không. Bảng **là** B+tree của khoá chính; hàng nằm trong lá. Không có khoá chính thì InnoDB dùng index unique not-null đầu tiên, hoặc tự sinh row ID 6 byte. [I7]

> [!question]- "Secondary index trỏ tới địa chỉ vật lý của hàng?"
> Nó lưu giá trị khoá chính. Đọc hàng là một lần dò clustered index nữa. [I7]

> [!question]- "Record trong page được sắp theo khoá?"
> Về vật lý, record nằm theo thứ tự chèn (và theo chỗ trống được dùng lại). Thứ tự khoá được giữ bằng con trỏ `next` và page directory. [J1]

> [!question]- "Doublewrite làm chậm gấp đôi?"
> Dữ liệu được ghi hai lần nhưng bản doublewrite là ghi tuần tự theo lô với một `fsync`; tài liệu nói rõ không phải gấp đôi số I/O. [I5]

> [!question]- "Có redo log rồi thì không cần doublewrite?"
> Redo cần một page hợp lệ để áp lên. Page rách không hợp lệ. PostgreSQL bỏ được doublewrite vì nó ghi nguyên page vào WAL; InnoDB thì không.

> [!question]- "Buffer pool là LRU thuần?"
> Là LRU có midpoint: page mới vào ở 3/8 tính từ đuôi và phải được dùng lại sau `innodb_old_blocks_time` mới lên vùng new. [I1][I9]

> [!question]- "Change buffer và AHI luôn bật, cứ để mặc định là tốt?"
> Từ 8.4 cả hai **tắt** mặc định. Nâng cấp từ 8.0 mà không đặt tường minh là đổi hành vi. [M4]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Một page lá có 300 record. Tìm một khoá trong page tốn tối đa khoảng bao nhiêu phép so sánh?
> Directory có khoảng 300/8 đến 300/4, tức 38–75 slot; tìm nhị phân tốn 6–7 phép so sánh, sau đó duyệt tối đa 8 record trong nhóm. Khoảng 15 phép so sánh thay vì 300.

> [!question]- Câu 2. Bảng có `PRIMARY KEY (tenant_id, id)` với `tenant_id CHAR(36)`. Thêm 5 secondary index. Điều gì xảy ra với dung lượng?
> Mỗi entry của cả 5 index mang thêm 36 byte `tenant_id` cộng `id`. Khoá chính dài nhân chi phí lên theo số secondary index. [I7]

> [!question]- Câu 3. Vì sao page split ở clustered index không làm secondary index phải sửa, còn ở PostgreSQL thì `UPDATE` không-HOT phải thêm entry vào mọi index?
> Secondary index của InnoDB giữ khoá chính (logic), không giữ vị trí vật lý; hàng di chuyển sang page khác thì khoá chính vẫn thế. Index của PostgreSQL giữ TID (vật lý), tuple mới có TID mới.

> [!question]- Câu 4. Máy mất điện khi đang ghi page 4711. Mô tả hai kịch bản: mất điện lúc ghi vào doublewrite file, và lúc ghi vào file dữ liệu.
> Lúc ghi doublewrite: bản trong doublewrite hỏng nhưng page trong file dữ liệu còn nguyên (bản cũ hợp lệ) → áp redo lên bản cũ. Lúc ghi file dữ liệu: page trong file rách, bản doublewrite đã `fsync` nguyên vẹn → chép bản doublewrite vào rồi áp redo. Thứ tự "doublewrite trước, dữ liệu sau" bảo đảm luôn có ít nhất một bản lành.

> [!question]- Câu 5. Job báo cáo nửa đêm quét bảng 500 GB trên máy có buffer pool 64 GB. Sáng ra truy vấn OLTP chậm. Bạn kiểm tra gì trước?
> `youngs/s` và `non-youngs/s` trong lúc job chạy, số đọc đĩa (`Innodb_buffer_pool_reads`) sau job. Nếu page của job bị đẩy lên vùng new (truy cập lại sau hơn 1 giây), tăng `innodb_old_blocks_time` hoặc hạ `innodb_old_blocks_pct` trong lúc chạy job, hoặc chuyển job sang replica.

> [!question]- Câu 6. Xoá 90% hàng rải đều trong bảng. Vì sao gần như không page nào được trả lại?
> Mỗi page còn khoảng 10% record; gộp chỉ xảy ra khi tụt dưới `MERGE_THRESHOLD` 50% **và** gộp được với hàng xóm, nên cây co lại một phần nhưng file không nhỏ đi. Chỗ trống trong page chỉ dùng lại được cho khoá rơi vào đúng dải của page đó.

---

## 13. Checklist thực hành

- [ ] Mọi bảng có `PRIMARY KEY` tường minh, ngắn và tăng đơn điệu; định danh ngẫu nhiên nằm ở index unique phụ.
- [ ] Truy vấn nóng dùng covering index (`Using index` trong `EXPLAIN`).
- [ ] Biết phiên bản đang chạy và giá trị thật của `innodb_change_buffering`, `innodb_adaptive_hash_index`, `innodb_flush_method`, `innodb_io_capacity`; đã ghi tường minh trước khi nâng cấp 8.0 → 8.4.
- [ ] `innodb_doublewrite = ON`, trừ khi có bằng chứng tầng lưu trữ ghi nguyên tử theo page.
- [ ] Theo dõi tỷ lệ page bẩn, `youngs/s`, và số lần đọc đĩa của buffer pool.
- [ ] Cột lớn ít dùng được tách khỏi bảng nóng; không `SELECT *` trên bảng có cột off-page.
- [ ] Có quy trình dựng lại bảng sau các đợt xoá lớn nếu cần lấy lại dung lượng.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Hai nhánh LTS/Innovation và thời hạn hỗ trợ; 9.7 là LTS tuần tự cuối; đánh số theo lịch từ 26.7 | M1 |
| 9.7.0 LTS công bố tháng 4/2026 | M2 |
| Tháng 10/2026: 26.10 Innovation, 9.7.4, 8.4.13 | M3 |
| Thay đổi mặc định ở 8.4: `innodb_change_buffering` none, `innodb_adaptive_hash_index` OFF, `innodb_flush_method` O_DIRECT, `innodb_io_capacity` 10000, `innodb_doublewrite_pages` 128 | M4 |
| LRU hai vùng, midpoint 3/8, cách page thành young, ý nghĩa các cột thống kê | I1 |
| Kích thước page và extent; hai segment mỗi index; 32 page lẻ rồi tới extent; hàng nhỏ hơn nửa page; không gian sau khi xoá | I2 |
| Bốn row format; header 5/6 byte; bitmap NULL; trx_id 6 byte, roll_ptr 7 byte, row_id 6 byte; 768 byte so với con trỏ 20 byte; tiền tố 767/3072 | I3 |
| Change buffer: đối tượng, thời điểm merge, vị trí trên đĩa, giới hạn 25%, hạn chế với index giảm dần, mặc định `none` ở 8.4 | I4 |
| Doublewrite: thứ tự ghi, vai trò khi recovery, chi phí, tên file, các giá trị của `innodb_doublewrite`, trường hợp Fusion-io | I5 |
| AHI: dựng theo mẫu tìm kiếm trên tiền tố khoá, chia 8 phần, tranh chấp latch, `LIKE '%'` | I6 |
| Thứ tự chọn clustered index; secondary index chứa khoá chính; khoá chính nên ngắn | I7 |
| Độ đầy 15/16 và 1/2–15/16; `MERGE_THRESHOLD` 50% | I8 |
| `innodb_old_blocks_pct` 37 (5–95), `innodb_old_blocks_time` 1000 ms và ý nghĩa; khuyến nghị cho quét lớn | I9 |
| Page cleaner, ngưỡng 10%/90%, adaptive flushing, sharp checkpoint, `innodb_flush_neighbors` 0 | I10 |
| Offset các trường trong page header | S1 |
| Offset FIL header, `FIL_PAGE_DATA` = 38, trailer 8 byte | S2 |
| Slot directory 2 byte; mỗi slot sở hữu 4–8 record | S3 |
| Thứ tự các vùng trong page; infimum/supremum ở 99 và 112; chuỗi `next`; danh sách record đã xoá; con trỏ record | J1 |
| Mọi số liệu page, byte record, số page lá, thời gian chèn, thống kê buffer pool và doublewrite | Tôi đo trực tiếp trên MySQL 8.0.46 ngày 2026-12-23 |

### Danh mục nguồn

- **M1** — MySQL Reference Manual, *MySQL Releases: Innovation and LTS*: https://dev.mysql.com/doc/refman/26.10/en/mysql-releases.html
- **M2** — Oracle MySQL blog, *MySQL 9.7 LTS is here*: https://blogs.oracle.com/mysql/mysql-9-7-lts-is-here-upgrade-and-modernize-on-a-stronger-community-edition
- **M3** — Oracle MySQL blog, *The October 2026 MySQL releases are now available*: https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **M4** — MySQL 8.4 Reference Manual, *What Is New in MySQL 8.4*: https://dev.mysql.com/doc/refman/8.4/en/mysql-nutshell.html
- **I1** — *Buffer Pool*: https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool.html
- **I2** — *File Space Management*: https://dev.mysql.com/doc/refman/8.4/en/innodb-file-space.html
- **I3** — *InnoDB Row Formats*: https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html
- **I4** — *Change Buffer*: https://dev.mysql.com/doc/refman/8.4/en/innodb-change-buffer.html
- **I5** — *Doublewrite Buffer*: https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html
- **I6** — *Adaptive Hash Index*: https://dev.mysql.com/doc/refman/8.4/en/innodb-adaptive-hash.html
- **I7** — *Clustered and Secondary Indexes*: https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
- **I8** — *The Physical Structure of an InnoDB Index*: https://dev.mysql.com/doc/refman/8.4/en/innodb-physical-structure.html
- **I9** — *Making the Buffer Pool Scan Resistant*: https://dev.mysql.com/doc/refman/8.4/en/innodb-performance-midpoint_insertion.html
- **I10** — *Configuring Buffer Pool Flushing*: https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool-flushing.html
- **S1** — Mã nguồn MySQL 8.4, `page0types.h`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/include/page0types.h
- **S2** — Mã nguồn MySQL 8.4, `fil0types.h`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/include/fil0types.h
- **S3** — Mã nguồn MySQL 8.4, `page0page.h`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/include/page0page.h
- **J1** — Jeremy Cole, *The physical structure of InnoDB index pages* (2013): https://blog.jcole.us/2013/01/07/the-physical-structure-of-innodb-index-pages/

> Lưu ý trung thực: (1) Lab chạy trên **8.0.46**, không phải 8.4/9.7/26.10; cấu trúc page không đổi giữa các bản này theo mã nguồn 8.4 tôi đã mở, nhưng tôi không chạy lại trên bản mới. (2) Các điểm đánh dấu ◇ là kiến thức nền **chưa mở nguồn đối chiếu** trong đợt này: flush list sắp theo LSN sửa đổi cũ nhất; bản chất "physiological" của redo; lý do giới hạn nửa page; change buffer không dùng cho chèn vào index unique; việc covering read có thể phải sang clustered index để kiểm tra phiên bản; điểm hoà vốn giữa dùng index và quét bảng; UUID v7; lý do 8.4 đổi mặc định; hệ thống file copy-on-write và doublewrite. (3) Tôi không kiểm chứng được trạng thái hỗ trợ hiện tại của dòng 8.0 từ các trang đã mở. (4) Mục 9.2: con số entry mỗi page với khoá `BIGINT` là ước tính. (5) Lab buffer pool nhỏ (128 MB) và dữ liệu nằm trọn trong RAM, nên chênh lệch thời gian chèn không phản ánh trường hợp dữ liệu lớn hơn RAM. (6) Tài liệu trang doublewrite không nêu phiên bản bắt đầu dùng file `.dblwr` riêng; bài không khẳng định mốc đó.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02 Redo, undo, binlog: MVCC, commit hai pha và crash recovery]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|REL-PG-24 PostgreSQL: TOAST và giá trị lớn]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
