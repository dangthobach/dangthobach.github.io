---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, storage-engine, page, slotted-page, buffer-pool, toast, postgresql, innodb, oracle, rocksdb, learning]
aliases: [Slotted page, Buffer pool, Buffer manager, Page layout, TOAST, Đường đi đọc ghi của database]
---

# L1-01 — Page, slotted page, buffer pool và đường đi của một lần đọc/ghi

> **Bài này dành cho ai?** Bạn viết SQL thành thạo, đọc được `EXPLAIN (ANALYZE, BUFFERS)`, nhưng chưa hình dung được một hàng thật sự nằm ở byte nào trên đĩa, vì sao `COMMIT` không ghi page dữ liệu, và `shared hit` khác `shared read` ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1 (cơ chế chung của mọi database). Bản đồ các họ database: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Bài này không gắn với một sản phẩm: nêu nguyên lý trước, rồi đối chiếu cách PostgreSQL, InnoDB, Oracle và RocksDB hiện thực.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao hầu hết database chia file thành các page kích thước cố định, và vì sao địa chỉ một hàng là (page, số ô) chứ không phải (page, byte offset)?
> 2. Một hàng dài 3 kB đi đâu khi page chỉ có 8 kB và engine muốn nhiều hàng mỗi page?
> 3. *Pin*, *content lock (latch)* và *row lock* khác nhau thế nào, cái nào giữ bao lâu?
> 4. Khi `COMMIT` trả về, page dữ liệu đã nằm trên đĩa chưa? Nếu chưa thì ai ghi, lúc nào?
> 5. Vì sao một câu `SELECT` thuần có thể làm bẩn hàng trăm page?
> 6. Vì sao quét tuần tự một bảng lớn không đẩy hết dữ liệu nóng ra khỏi buffer pool?

> [!summary] TL;DR (8 dòng)
> 1. File dữ liệu là một mảng **page kích thước cố định** (PostgreSQL 8 kB, InnoDB 16 kB mặc định). Page là đơn vị của I/O, của cache, của latch và của recovery.
> 2. **Slotted page**: đầu page là mảng con trỏ nhỏ mọc xuôi, cuối page là dữ liệu mọc ngược, giữa là vùng trống. Bên ngoài chỉ biết (page, số ô), nên engine được tự do dồn dữ liệu trong page.
> 3. Giá trị quá lớn được thay bằng **một con trỏ nhỏ** trong hàng; phần thân nằm chỗ khác (TOAST, overflow page, row chaining).
> 4. **Buffer pool** là cache page do database tự quản. Tra bằng bảng băm (file, số page) → khung nhớ.
> 5. Ba lớp bảo vệ khác nhau: **pin** (đừng đuổi page này), **latch/content lock** (đừng sửa trong lúc tôi đọc, giữ vài micro-giây), **row lock** (thuộc về transaction, không thuộc buffer manager).
> 6. Ghi là **sửa trong RAM + ghi WAL**. Page bẩn ra đĩa sau, do checkpointer, background writer, hoặc chính backend khi phải đuổi một page bẩn.
> 7. Bất biến duy nhất nối buffer pool với WAL: **page chỉ được ghi ra sau khi WAL mô tả thay đổi trên nó đã bền**.
> 8. Đọc tuần tự được gom và đọc trước (readahead); đọc ngẫu nhiên thì mỗi page một lần chờ. Khoảng cách chi phí này là lý do tồn tại của gần như mọi tối ưu ở tầng lưu trữ.

---

## 0. Ẩn dụ: kho hồ sơ có bàn làm việc

Hình dung một kho lưu trữ gồm hàng nghìn **hộp cùng cỡ** (page) đánh số. Nhân viên không bao giờ làm việc trong kho: họ mang hộp lên một dãy **bàn có hạn** (buffer pool), sửa trên bàn, rồi lúc nào đó mới cất lại.

| Trong kho | Trong database |
|---|---|
| Hộp cùng cỡ, đánh số | Page kích thước cố định |
| Tờ mục lục dán ở nắp hộp: "tài liệu số 3 nằm ở ngăn nào" | Mảng line pointer (slot) |
| Sắp lại tài liệu trong hộp nhưng giữ nguyên số trên mục lục | Dồn tuple trong page, số ô không đổi |
| Tài liệu quá dày: để tờ giấy "xem hộp phụ X" | TOAST, overflow page |
| Tay đang đặt trên hộp: không ai được dọn hộp đi | Pin |
| "Chờ tôi viết xong dòng này" | Latch (content lock) |
| Sổ nhật ký ghi mọi sửa đổi, ký trước khi cất hộp | WAL |
| Người dọn bàn định kỳ cất các hộp đã sửa | Checkpointer, background writer |

---

## 1. Vì sao là page kích thước cố định

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Tài liệu PostgreSQL "current" là **PostgreSQL 19**. [P1][P4] Lab trong bài chạy trên **PostgreSQL 16.16**; chỗ nào hành vi đổi theo phiên bản sẽ ghi rõ.
> - PostgreSQL 18 (phát hành 2025-09-25) thêm hệ thống **asynchronous I/O** (`io_method`) và bật **data checksums** mặc định khi `initdb`. [P5]
> - MySQL: đối chiếu theo Reference Manual **8.4**. Oracle: Database Concepts **19c**.

Thiết bị lưu trữ đọc ghi theo khối, không theo byte. Database chọn một đơn vị lớn hơn hoặc bằng khối đó và giữ cố định vì bốn lý do, đều là hệ quả của cùng một phép tính địa chỉ:

1. **Địa chỉ là số học.** Page thứ *n* nằm ở byte `n × page_size` của file. Không cần bảng tra để tìm một page.
2. **Cache theo khung đồng cỡ.** Buffer pool là một mảng khung nhớ bằng nhau; bất kỳ page nào cũng vừa bất kỳ khung nào, nên thay trang không gây phân mảnh.
3. **Đơn vị của đồng thời.** Một latch bảo vệ một page. Hai thao tác trên hai page khác nhau không chạm nhau.
4. **Đơn vị của recovery.** Mỗi page mang một con số LSN cho biết nó đã phản ánh WAL tới đâu, nhờ đó redo biết bỏ qua hay áp dụng.

| Hệ | Kích thước page mặc định | Đổi được không | Nguồn |
|---|---|---|---|
| PostgreSQL | 8 kB | Chỉ lúc biên dịch; một cụm chỉ có một cỡ | [P1] |
| InnoDB | 16 kB | 4, 8, 16, 32, 64 kB, chọn lúc tạo instance | [M3] |
| Oracle | 4 hoặc 8 kB tuỳ hệ điều hành (`DB_BLOCK_SIZE`) | Chỉ khi tạo lại database | [O1] |
| RocksDB | Không có page cố định: file SST bất biến gồm các *data block* đã sắp, có thể nén | Cấu hình theo block | [K1] |

Đánh đổi của kích thước page: page lớn thì cây B-tree thấp hơn và đọc tuần tự hiệu quả hơn, nhưng mỗi lần đọc một hàng phải kéo nhiều byte không liên quan vào cache, và một lần ghi page dễ bị xé dở hơn khi mất điện (page 8 kB trải trên hai khối 4 kB của thiết bị).

RocksDB nằm trong bảng để thấy điều ngược lại: khi file **bất biến** (LSM-tree), không cần chừa chỗ trống hay mảng slot để sửa tại chỗ, nên block có thể xếp khít và nén. Phần còn lại của bài nói về các engine **sửa tại chỗ**.

---

## 2. Slotted page: giải phẫu một page

### 2.1 Bài toán

Hàng có độ dài thay đổi. Hàng bị xoá để lại lỗ. Index và các hàng khác cần một **địa chỉ ổn định** tới từng hàng. Nếu địa chỉ là byte offset thì mỗi lần dồn page để lấp lỗ, mọi index trỏ tới page đó phải được sửa. Slotted page giải quyết bằng một lớp gián tiếp.

![[Database-Mastery/assets/dbm-l1-01-slotted-page.svg]]

### 2.2 Bố cục page của PostgreSQL

Một page gồm năm phần theo thứ tự [P1]:

| Phần | Kích thước | Nội dung |
|---|---|---|
| Page header | 24 byte | `pd_lsn` (8), `pd_checksum` (2), `pd_flags` (2), `pd_lower` (2), `pd_upper` (2), `pd_special` (2), `pd_pagesize_version` (2), `pd_prune_xid` (4) |
| Mảng item identifier (line pointer) | 4 byte mỗi ô | Mỗi ô là cặp (offset, length) kèm vài bit trạng thái |
| Vùng trống | từ `pd_lower` tới `pd_upper` | Chỗ cho ô mới (mọc xuôi) và tuple mới (mọc ngược) |
| Items | thay đổi | Tuple, ghi từ cuối page ngược lên |
| Special space | thay đổi | Dành cho access method; bảng thường thì trống, B-tree để con trỏ anh em trái/phải ở đây |

Ba con số trong header là toàn bộ trạng thái cấp phát: `pd_lower` là cuối mảng ô, `pd_upper` là đầu vùng tuple, hiệu của chúng là chỗ trống liền khối. Chèn một tuple = lùi `pd_upper`, thêm một ô, tăng `pd_lower`. Page đầy khi hai con số gặp nhau.

**Bất biến quan trọng nhất:** địa chỉ của một tuple (CTID) là *(số page, chỉ số ô)*. Một ô không bao giờ đổi chỗ cho tới khi được giải phóng, kể cả khi tuple mà nó trỏ tới bị dời đi để gom chỗ trống. [P1]

### 2.3 Bên trong một tuple

Mỗi heap tuple có header cố định 23 byte trên hầu hết máy [P1]: `t_xmin`, `t_xmax` (ID transaction tạo và xoá phiên bản này), một trường dùng chung cho `t_cid`/`t_xvac`, `t_ctid` (6 byte, trỏ tới chính nó hoặc tới phiên bản mới hơn), hai trường `t_infomask` và `t_hoff` (offset tới dữ liệu). Sau header là null bitmap nếu có, rồi dữ liệu cột.

Phép tính cho một hàng `(id int, status text, note text)` với `status = 'NEW'`, `note = 'ghi chu 1'`:

```
header        23 byte, đệm lên t_hoff = 24
id int4        4
status         1 (header ngắn) + 3  = 4
note           1 + 9               = 10
                          tổng lp_len = 42 byte
đệm tới bội của 8           → 48 byte trên page
+ line pointer                  4 byte
                     chi phí một hàng = 52 byte
```

Tức phần "quản trị" (header + đệm + ô) là 34 trên 52 byte. Đây là giá của MVCC lưu phiên bản ngay trong heap: mỗi phiên bản hàng tự mang thông tin hiển thị của nó. Các con số 42 và bước nhảy 48 dưới đây là số đo thật ở Lab 1.

### 2.4 Vòng đời một ô: UPDATE, DELETE, dọn dẹp

Trong PostgreSQL, `UPDATE` không sửa tại chỗ mà viết một tuple mới; `DELETE` chỉ đặt `t_xmax`. Tuple cũ nằm đó cho tới khi không snapshot nào còn cần. Hình ở trên là kết quả thật:

- Sau `UPDATE id=2`: tuple cũ ở ô 2 có `t_xmax` khác 0 và `t_ctid = (0,6)`; tuple mới ở ô 6 được đánh dấu *heap-only* (HOT) vì cột có index không đổi và page còn chỗ.
- Sau `VACUUM`: ô 2 thành **redirect** sang ô 6, ô 4 thành **unused**, các tuple sống được dồn sát cuối page (`pd_upper` từ 7904 lên 8000). Index vẫn trỏ `(0,2)` và vẫn tìm đúng hàng mà không bị sửa một byte nào.

### 2.5 Cùng ý tưởng ở các engine khác

| | PostgreSQL heap | InnoDB | Oracle |
|---|---|---|---|
| Tổ chức bảng | Heap: tuple nằm ở page nào còn chỗ; mọi index trỏ tới CTID | Bảng **là** clustered index theo primary key; lá B-tree chứa cả hàng [M2] | Heap; index trỏ tới rowid |
| Lớp gián tiếp trong page | Mảng line pointer | Page directory thưa (mỗi slot quản một nhóm khoảng 4–8 record) + danh sách liên kết các record theo thứ tự khoá [M6] | Row directory: ba ký tự cuối của rowid là chỉ số vào đó [O1] |
| Hàng dời trong page | CTID không đổi [P1] | Index phụ trỏ tới giá trị primary key, không trỏ tới vị trí vật lý | Chỉ con trỏ trong row directory đổi, rowid giữ nguyên [O1] |
| Phiên bản cũ | Trong chính heap | Trong undo log | Trong undo segment |
| Chỗ trống dự trữ | `fillfactor` (mặc định 100, tức xếp kín) [P6] | Chèn tuần tự để lại một phần page (xem [M3] về `innodb_segment_reserve_factor`) | `PCTFREE` [O1] |

Ghi chú: Oracle cho biết phần quản trị của một block trung bình 84 tới 107 byte, và chỗ trong row directory **không** được thu hồi khi hàng bị xoá mà chỉ được dùng lại khi có hàng mới chèn vào block. [O1] Hiện tượng tương đương ở PostgreSQL là vấn đề hóc búa số 2 bên dưới.

---

## 3. Khi hàng không vừa page

![[Database-Mastery/assets/dbm-l1-01-overflow-ba-chien-luoc.svg]]

**PostgreSQL: TOAST.** Tuple không được trải qua nhiều page. Khi một hàng rộng hơn ngưỡng (thường 2 kB), engine lần lượt nén rồi đẩy các giá trị lớn ra ngoài cho tới khi hàng ngắn hơn mục tiêu (cũng thường 2 kB, chỉnh được theo bảng bằng `toast_tuple_target`). Giá trị bị đẩy ra được cắt thành các chunk khoảng 2000 byte (chọn sao cho bốn chunk vừa một page), lưu trong một bảng TOAST riêng có cột `chunk_id`, `chunk_seq`, `chunk_data` và một index duy nhất trên hai cột đầu. Trong hàng gốc chỉ còn con trỏ 18 byte. Giới hạn một giá trị là 1 GB. Bốn chiến lược theo cột: `PLAIN` (không nén, không đẩy), `EXTENDED` (nén rồi đẩy, mặc định cho đa số kiểu), `EXTERNAL` (đẩy, không nén), `MAIN` (nén, chỉ đẩy khi hết cách). [P2]

**InnoDB: off-page.** Vì lá của clustered index chứa cả hàng, một hàng phải nhỏ hơn khoảng nửa page (dưới 8 kB với page 16 kB) để mỗi page lá có ít nhất hai hàng. Khi vượt, cột dài nhất được đưa ra overflow page: định dạng `DYNAMIC` (mặc định) chỉ để lại con trỏ 20 byte; `COMPACT` và `REDUNDANT` giữ thêm 768 byte đầu tại chỗ. Mỗi cột như vậy có danh sách overflow page riêng. [M2][M3]

**Oracle: chaining và migration.** *Chaining*: hàng quá lớn ngay lúc chèn, được chia thành nhiều mảnh ở nhiều block. *Migration*: `UPDATE` làm hàng lớn hơn chỗ trống còn lại, cả hàng được dời sang block khác và block cũ giữ con trỏ chuyển tiếp. Rowid không đổi trong cả hai trường hợp, và cả hai đều làm tăng I/O. `PCTFREE` dành sẵn phần trăm chỗ trống cho việc cập nhật để hạn chế migration. [O1]

---

## 4. Buffer pool: cache do database tự quản

![[Database-Mastery/assets/dbm-l1-01-buffer-pool-doc-ghi.svg]]

### 4.1 Cấu trúc dữ liệu

Buffer pool gồm ba thứ:

1. **Mảng khung** (frame), mỗi khung chứa đúng một page.
2. **Mảng descriptor** song song: tag (file, fork, số page), cờ dirty, số pin, bộ đếm sử dụng, và hai khoá.
3. **Bảng băm** tag → chỉ số khung. Ở PostgreSQL bảng này được chia thành nhiều partition, mỗi partition một khoá riêng, chọn theo các bit thấp của hash; thao tác cần nhiều partition phải khoá theo thứ tự số partition để tránh deadlock. [P3]

`shared_buffers` mặc định 128 MB. [P4]

### 4.2 Ba lớp bảo vệ, ba thời gian sống

| | Bảo vệ điều gì | Ai giữ | Giữ bao lâu |
|---|---|---|---|
| **Pin** (reference count) | Khung không bị thu hồi cho page khác | Mọi backend đang dùng page | Có thể lâu, nhưng không qua ranh giới transaction [P3] |
| **Content lock** (latch) | Byte trong page nhất quán | Người đọc: shared; người sửa: exclusive | Ngắn, chỉ quanh một thao tác trên page [P3] |
| **Row lock / lock logic** | Ý nghĩa nghiệp vụ (hàng này đang bị ai sửa) | Transaction | Tới cuối transaction; nằm ngoài buffer manager |

Quy tắc truy cập của PostgreSQL [P3]: quét tuple cần pin và ít nhất shared lock; thêm tuple hoặc đổi `xmin`/`xmax` cần pin và exclusive lock; **xoá hẳn tuple hoặc dồn page** cần exclusive lock *và* chỉ mình ta đang pin (gọi là *cleanup lock*). Lý do: một backend khác có thể đang giữ con trỏ thẳng vào tuple trong page mà không giữ content lock; chừng nào còn pin lạ, không ai được dời tuple.

> [!note] Thay đổi trên nhánh phát triển
> README của buffer manager trên nhánh `master` hiện mô tả **ba** chế độ content lock: share, share-exclusive (một backend, cùng tồn tại với các share lock, dùng khi đặt hint bit hoặc ghi page ra) và exclusive. [P3] Các bản 16 trở về trước chỉ có shared và exclusive. Tôi chưa đối chiếu bản phát hành nào bắt đầu có chế độ thứ ba.

### 4.3 Đường đọc

1. Băm tag, tra bảng băm.
2. **Trúng:** tăng pin, tăng bộ đếm sử dụng (có trần), nhả khoá partition, lấy shared content lock. Không có system call nào. Trong `EXPLAIN (BUFFERS)` đây là `shared hit`.
3. **Trượt:** chọn một khung nạn nhân. PostgreSQL dùng *clock-sweep*: một kim quay vòng trên mảng khung; khung đang pin thì bỏ qua và **không** bị giảm bộ đếm; khung không pin có bộ đếm khác 0 thì giảm 1 rồi đi tiếp; khung không pin có bộ đếm 0 được chọn. [P3][P7]
4. Nếu nạn nhân **bẩn**, phải ghi nó ra trước, và trước đó phải bảo đảm WAL đã bền tới `pd_lsn` của nó.
5. Đọc page mới vào khung (`shared read`), kiểm checksum nếu bật, gắn tag mới vào bảng băm.

Một `shared read` **không** có nghĩa là có I/O đĩa: PostgreSQL đọc qua page cache của hệ điều hành, nên page có thể đã nằm sẵn trong RAM của kernel. Chi phí khi đó là một system call và một lần chép 8 kB, nhỏ hơn nhiều so với một lần đọc thiết bị.

### 4.4 Đường ghi

Sửa một hàng gồm đúng bốn việc, theo thứ tự, trong khi giữ exclusive content lock:

1. Sửa byte trong khung.
2. Chèn một WAL record mô tả thay đổi vào WAL buffer; nhận về LSN của record.
3. Ghi LSN đó vào `pd_lsn` của page.
4. Đánh dấu khung là dirty.

Không có I/O dữ liệu nào ở đây. Khi `COMMIT`, chỉ **WAL** được đẩy xuống đĩa và `fsync`. Page bẩn ở lại trong RAM. Đó là lý do một transaction nhỏ có thể commit với một lần ghi tuần tự vài trăm byte thay vì nhiều lần ghi ngẫu nhiên 8 kB.

Ba tác nhân đưa page bẩn ra đĩa:

| Tác nhân | Ghi cái gì | Mục đích |
|---|---|---|
| **Checkpointer** | Mọi page bẩn tại thời điểm checkpoint, rồi `fsync` các file | Giới hạn lượng WAL phải phát lại khi crash |
| **Background writer** | Page bẩn, không pin, bộ đếm sử dụng 0, nằm ngay trước kim clock [P3] | Để backend tìm được khung sạch mà không phải tự ghi |
| **Backend** | Chính nạn nhân nó vừa chọn, nếu bẩn | Bất đắc dĩ; làm chậm truy vấn đang chạy |

Background writer của PostgreSQL thức dậy mỗi `bgwriter_delay` = 200 ms, mỗi vòng ghi tối đa `bgwriter_lru_maxpages` = 100 page, với lượng ghi ước theo nhu cầu gần đây nhân `bgwriter_lru_multiplier` = 2.0. [P4] Tức trần lý thuyết là 500 page mỗi giây, khoảng 4 MB/s với page 8 kB. Hệ ghi nặng vượt con số này thì backend phải tự ghi.

InnoDB có cùng hai dòng ghi dưới tên khác: ghi từ **đáy danh sách LRU** (lấy khung trống) và ghi từ **flush list** (phục vụ checkpoint). [M1]

### 4.5 Bất biến nối với WAL

> Page mang `pd_lsn = X` chỉ được ghi ra đĩa khi WAL đã bền tới X.

Nếu vi phạm, sau crash đĩa có thể chứa một thay đổi mà nhật ký không biết, tức không undo được và không biết nó thuộc transaction đã commit hay chưa. Toàn bộ cơ chế phục hồi (bài L1-03 của series) dựa trên bất biến này; buffer manager là nơi thực thi nó.

---

## 5. Đọc tuần tự, đọc ngẫu nhiên và readahead

Hai cách đọc cùng 1000 page có chi phí khác nhau vì ba tầng đều thưởng cho tính tuần tự: thiết bị (một lệnh lớn thay vì nhiều lệnh nhỏ), kernel (tự phát hiện mẫu tuần tự và đọc trước), và database (gom nhiều page vào một lần đọc).

**PostgreSQL.** Trước bản 18, quét tuần tự dựa vào readahead của kernel, còn bitmap heap scan gợi ý trước bằng `posix_fadvise`. Từ bản 18 có hệ thống asynchronous I/O: backend xếp hàng nhiều yêu cầu đọc, áp dụng cho sequential scan, bitmap heap scan, vacuum. [P5] Các tham số hiện hành: `io_method` mặc định `worker` (lựa chọn khác: `io_uring`, `sync`), `io_combine_limit` mặc định 128 kB (gom tối đa 16 page 8 kB vào một lần đọc), `effective_io_concurrency` mặc định 16. [P4]

**InnoDB** tự làm readahead với hai heuristic [M4][M5]:

- *Linear:* nếu số page đọc tuần tự trong một extent đạt `innodb_read_ahead_threshold` (mặc định 56, miền 0–64), đọc bất đồng bộ cả extent kế tiếp. Extent là 1 MB, tức 64 page 16 kB. [M3]
- *Random:* nếu đủ 13 page của cùng extent đang ở trong buffer pool thì đọc nốt phần còn lại của extent (tài liệu viết là 13 page liên tiếp, còn mã nguồn 8.4 đếm số page đã được truy cập và còn ở phần trẻ của LRU, không đòi liền kề [M7]); phải bật `innodb_random_read_ahead`.

Readahead là một canh bạc: đoán đúng thì biến nhiều lần chờ thành một; đoán sai thì kéo page vô dụng vào cache và đuổi page có ích ra. Vì thế InnoDB chèn page đọc trước vào **giữa** danh sách LRU chứ không vào đầu. [M1]

---

## 6. Những vấn đề hóc búa

### 6.1 `SELECT` làm bẩn page: hint bit

**Hiện tượng.** Nạp 200 nghìn hàng, `CHECKPOINT`, rồi chạy `SELECT count(*)`. Câu đọc thuần này báo `dirtied=885` (Lab 3). Lần chạy thứ hai nhanh gần gấp đôi và không làm bẩn page nào.

**Nguyên nhân.** Tuple chỉ lưu `xmin`/`xmax`. Để biết tuple có hiển thị không, người đọc phải biết transaction đó đã commit hay abort, tức phải tra nhật ký commit. Để khỏi tra lại mãi, người đọc đầu tiên ghi kết quả vào các bit gợi ý trong `t_infomask` của tuple. Ghi bit đó là sửa page, nên page thành bẩn. README của buffer manager nêu riêng trường hợp này: hint bit được phép đặt mà không cần exclusive lock vì mất chúng không gây sai. [P3]

**Giới hạn còn lại.** Lượt đọc đầu sau một lần nạp lớn phải trả chi phí ghi. Khi bật data checksums (mặc định từ bản 18 [P5]) hoặc `wal_log_hints`, nếu lần sửa đầu tiên của một page sau checkpoint chỉ là đặt hint bit thì cả ảnh page vẫn được ghi vào WAL (khi `full_page_writes` bật) [P8], nên một câu `SELECT` có thể sinh WAL.

**Phát hiện.** `EXPLAIN (ANALYZE, BUFFERS)` in `dirtied=`; `pg_stat_io` cho thấy `writes` tăng ở backend chỉ đọc.

**Xử lý.** Sau nạp hàng loạt, chạy `VACUUM` (hoặc `VACUUM FREEZE`) một lần có chủ đích để trả chi phí này ngoài giờ cao điểm, thay vì để truy vấn đầu tiên của người dùng gánh.

### 6.2 Mảng line pointer phình và không co lại

**Hiện tượng.** Một page từng chứa 226 hàng nhỏ, nay chỉ còn 1 hàng, nhưng vẫn mất 900 byte cho các ô trống (Lab 2).

**Nguyên nhân.** Ô không được dời vì chỉ số ô là địa chỉ. `VACUUM` chỉ cắt được các ô unused **ở cuối mảng**. Trong Lab 2: giữ lại hàng ở ô 226 thì `pd_lower` vẫn là 928 (225 ô trống kẹt phía trước); giữ lại hàng ở ô 1 thì `pd_lower` về 28.

**Giới hạn.** Ô trống được dùng lại cho tuple mới, nên đây là lãng phí có trần chứ không tăng vô hạn; nhưng bảng có mẫu "chèn nhiều hàng nhỏ, xoá gần hết, chèn hàng lớn" sẽ có ít chỗ hữu dụng hơn con số chỗ trống báo cáo.

**Phát hiện.** `pageinspect`: so `count(*)` của `heap_page_items` với số ô có `lp_flags = 1`.

**Xử lý.** Chỉ viết lại bảng (`VACUUM FULL`, `CLUSTER`, hoặc công cụ viết lại trực tuyến) mới thu hồi triệt để. Thường không đáng, trừ khi mẫu tải nói trên là thường xuyên.

### 6.3 Quét tuần tự lớn và ô nhiễm cache

**Hiện tượng mong đợi.** Một báo cáo quét cả bảng 26 MB trên buffer pool 32 MB lẽ ra đuổi phần lớn page nóng. **Thực tế đo được (Lab 4):** bảng 3344 page, sau `count(*)` chỉ có 681 page của nó trong buffer pool, tăng 69 so với trước.

**Nguyên nhân.** PostgreSQL cấp cho các thao tác quét lớn một **vòng buffer riêng** (buffer ring): sequential scan quay vòng trong một vòng nhỏ, nên chỉ chiếm một lượng khung giới hạn. Vòng này là 256 kB tới bản 17; từ bản 18 nó được cộng thêm `io_combine_limit × effective_io_concurrency` và bị chặn bởi số page một backend được phép pin, nên thường lớn hơn 256 kB. [P7] `VACUUM` có vòng riêng theo `vacuum_buffer_usage_limit`; ghi hàng loạt (`COPY`, `CREATE TABLE AS`) dùng vòng 16 MB, không quá 1/8 `shared_buffers`. [P3] Vòng chỉ áp dụng khi bảng lớn hơn một phần tư `shared_buffers`. [P9]

**Giới hạn.** Vòng không bảo vệ **page cache của hệ điều hành**: kernel vẫn nạp cả bảng vào cache của nó và có thể đuổi dữ liệu nóng ở tầng đó. Bảng nhỏ hơn ngưỡng thì không có vòng. InnoDB giải cùng bài toán bằng chèn giữa danh sách LRU. [M1]

**Phát hiện.** `pg_stat_io`: dòng `context = bulkread` có `reuses` lớn nghĩa là vòng đang quay.

### 6.4 Backend tự ghi page bẩn

**Hiện tượng.** p99 của các truy vấn đọc tăng vọt trong lúc hệ thống ghi nặng, dù không có lock nào bị chờ.

**Nguyên nhân.** Kim clock chạy nhanh hơn background writer dọn. Backend chọn phải nạn nhân bẩn và phải tự ghi nó (có thể kèm việc ép WAL xuống đĩa) trước khi đọc được page mình cần. Trần 100 page mỗi 200 ms của background writer [P4] thấp so với phần cứng hiện nay.

**Phát hiện.** `pg_stat_io`: `writes` ở dòng `client backend` / `normal` lớn so với `background writer` và `checkpointer`. Bản 16 trở về trước còn có `buffers_backend` trong `pg_stat_bgwriter`; cột `maxwritten_clean` tăng nghĩa là background writer chạm trần mỗi vòng.

**Xử lý.** Tăng `bgwriter_lru_maxpages` và giảm `bgwriter_delay`; tăng `shared_buffers` nếu tỷ lệ trượt cao; kiểm tra `checkpoint_completion_target` để checkpoint rải đều. Lưu ý ghi ở đây mới là `write()` vào page cache, nên thường nhanh; nó chậm khi kernel đang phải đẩy page cache xuống đĩa.

### 6.5 Một pin quên nhả chặn cả việc dọn dẹp

**Hiện tượng.** `VACUUM` bỏ qua một số page hoặc đứng chờ; trên standby, phát lại WAL bị dừng.

**Nguyên nhân.** Dồn page cần cleanup lock: exclusive lock **và** số pin bằng 1. Một cursor mở dở, hoặc một truy vấn đang dừng giữa chừng trên client, vẫn giữ pin trên page nó đang đứng. Bản chờ của `LockBufferForCleanup` nhả exclusive lock rồi đợi tới khi chỉ còn một pin; chỉ hỗ trợ một người chờ mỗi buffer. Ngoài recovery và `VACUUM`, mã gọi phải dùng bản *conditional* (không được thì bỏ qua). [P3]

**Xử lý.** Không giữ cursor mở qua thời gian chờ người dùng; đặt `idle_in_transaction_session_timeout`; theo dõi `pg_stat_activity` với `wait_event = 'BufferPin'` [P10].

### 6.6 Hàng "gần 2 kB": vùng tệ nhất của TOAST

**Hiện tượng (Lab 5).** Hàng có cột 1900 byte không nén được vẫn nằm nguyên trong heap (1932 byte mỗi tuple), tức bốn hàng một page. Hàng có cột 12 800 byte chỉ chiếm 46 byte trong heap. Hàng 100 000 ký tự `'a'` nén xuống 1156 byte và **vẫn nằm trong heap**.

**Nguyên nhân.** TOAST chỉ chạy khi hàng vượt ngưỡng 2 kB [P2]. Dưới ngưỡng, giá trị rộng nằm cùng các cột nhỏ, và mọi truy vấn chỉ cần cột nhỏ vẫn phải đọc qua nó. Trên ngưỡng nhiều, heap lại rất gọn. Nén được thử trước khi đẩy ra ngoài, nên giá trị dễ nén có thể ở lại trong hàng.

**Xử lý.** Với bảng có một cột văn bản cỡ 1–2 kB ít khi đọc: hạ `toast_tuple_target` cho bảng đó [P2], hoặc tách cột sang bảng riêng. Đo bằng `pg_column_size` và `pageinspect` trước khi đổi.

---

## 7. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (Ubuntu 24.04), cụm riêng khởi tạo bằng `initdb -k` (bật checksum), `shared_buffers = 32MB`, `block_size = 8192`. Cần quyền superuser cho `pageinspect` và `pg_buffercache`. Số LSN và transaction ID sẽ khác trên máy bạn.

### Lab 1 — Nhìn một page

```sql
CREATE EXTENSION pageinspect;
CREATE TABLE orders(id int PRIMARY KEY, status text, note text);
INSERT INTO orders SELECT g, 'NEW', 'ghi chu '||g FROM generate_series(1,5) g;

SELECT lower, upper, special, pagesize FROM page_header(get_raw_page('orders',0));
--  44 | 7952 | 8192 | 8192          (24 + 5 ô × 4 = 44)
SELECT lp, lp_off, lp_len, t_ctid FROM heap_page_items(get_raw_page('orders',0));
--  lp 1..5, lp_off 8144, 8096, 8048, 8000, 7952; lp_len 42

UPDATE orders SET status='PAID' WHERE id=2;
DELETE FROM orders WHERE id=4;
-- ô 2: t_xmax khác 0, t_ctid=(0,6), cờ HOT_UPDATED; ô 6: tuple mới, cờ HEAP_ONLY, lp_off 7904
-- SELECT ctid ... cho id=2 trả (0,6)

VACUUM orders;
SELECT lp, lp_off, lp_flags, lp_len FROM heap_page_items(get_raw_page('orders',0));
--  1 | 8144 | 1 | 42
--  2 |    6 | 2 |  0      ← REDIRECT sang ô 6
--  3 | 8096 | 1 | 42
--  4 |    0 | 0 |  0      ← UNUSED
--  5 | 8048 | 1 | 42
--  6 | 8000 | 1 | 43
```

Chi tiết đáng chú ý: `page_header` báo `checksum = 0` dù cụm bật checksum, vì checksum chỉ được tính lúc page được ghi ra khỏi buffer pool.

### Lab 2 — Mảng line pointer

```sql
CREATE TABLE lpb(id int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO lpb SELECT g, '' FROM generate_series(1,226) g;
-- 226 ô, lower=928, upper=960: page đầy (226 × 36 byte + 24)
DELETE FROM lpb WHERE id < 226; VACUUM lpb;
-- lp_flags: 225 ô = 0 (unused), 1 ô = 1; lower vẫn 928, upper = 8160
```

Chạy lại nhưng `DELETE ... WHERE id > 1`: sau `VACUUM` còn đúng 1 ô, `lower = 28`.

### Lab 3 — Hint bit

```sql
CREATE TABLE hb AS SELECT g id FROM generate_series(1,200000) g; CHECKPOINT;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) SELECT count(*) FROM hb;
--  Buffers: shared hit=513 read=383 dirtied=885     Execution Time: 29.866 ms
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) SELECT count(*) FROM hb;
--  Buffers: shared hit=896                          Execution Time: 16.607 ms
```

Giữa hai lần, bit `0x0100` của `t_infomask` trên tuple đầu tiên chuyển từ tắt sang bật, và `pg_buffercache` báo 885 trên 896 buffer của bảng đang bẩn.

### Lab 4 — Trúng, trượt và vòng buffer

```sql
CREATE EXTENSION pg_buffercache;
CREATE TABLE big AS SELECT g id, md5(g::text) pad FROM generate_series(1,400000) g;
CREATE INDEX ON big(id); VACUUM ANALYZE big; CHECKPOINT;       -- 26 MB, 3344 page

SELECT count(*) FROM pg_buffercache WHERE relfilenode = pg_relation_filenode('big');  -- 612
SELECT count(*) FROM big;
SELECT count(*) FROM pg_buffercache WHERE relfilenode = pg_relation_filenode('big');  -- 681

EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) SELECT * FROM big WHERE id=123456;
--  lần 1: Buffers: shared read=4      lần 2: Buffers: shared hit=4
UPDATE big SET pad='x' WHERE id=123456;
-- pg_buffercache: page chứa phiên bản mới có isdirty = t; toàn pool có 9 buffer bẩn
CHECKPOINT;   -- toàn pool: 0 buffer bẩn
```

`pg_stat_io` sau lab có dòng `client backend | bulkread` với `reuses = 1510` và dòng `checkpointer` với `writes = 713`, `fsyncs = 79`. Trong toàn bộ lab, bộ đếm sử dụng lớn nhất quan sát được là 5.

### Lab 5 — TOAST

```sql
CREATE TABLE docs(id int PRIMARY KEY, body text);
INSERT INTO docs VALUES (1, repeat('a',1900)), (2, repeat('a',100000)),
  (3, (SELECT string_agg(md5(g::text),'') FROM generate_series(1,400) g));
SELECT id, length(body), pg_column_size(body) FROM docs;
--  1 |   1900 |  1904     trong heap, tuple 1932 byte
--  2 | 100000 |  1156     nén, vẫn trong heap
--  3 |  12800 | 12800     ra TOAST: 7 chunk, chunk lớn nhất 1996 byte; tuple heap 46 byte
```

Mặc định `default_toast_compression` trên bản 16 là `pglz`.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`COMMIT` xong là dữ liệu đã nằm trong file của bảng?"
> Không. Thứ được bảo đảm bền là WAL. Page của bảng có thể còn trong RAM nhiều phút, tới checkpoint kế tiếp hoặc khi bị đuổi.

> [!question]- "`shared read` nghĩa là đã đọc đĩa?"
> Nghĩa là page không có trong buffer pool của database và đã gọi hệ điều hành để lấy. Page có thể nằm sẵn trong page cache của kernel. Muốn biết I/O thật, bật `track_io_timing` và xem thời gian.

> [!question]- "Latch và lock là một?"
> Latch (content lock) bảo vệ cấu trúc vật lý của một page trong vài micro-giây, không có phát hiện deadlock, không liên quan tới transaction. Lock bảo vệ đối tượng logic (hàng, bảng) tới cuối transaction.

> [!question]- "CTID là địa chỉ vĩnh viễn của hàng?"
> CTID ổn định cho **một phiên bản** hàng chừng nào nó còn sống. `UPDATE` tạo phiên bản mới với CTID mới; `VACUUM FULL` đổi tất cả. Không dùng CTID làm khoá nghiệp vụ.

> [!question]- "Buffer pool càng lớn càng tốt?"
> Với engine đọc ghi qua page cache của kernel như PostgreSQL, RAM cấp cho buffer pool là RAM lấy khỏi page cache, và một page có thể nằm ở cả hai nơi. Điểm tối ưu phụ thuộc working set, không phải "càng lớn càng tốt".

> [!question]- "Xoá hàng là file nhỏ lại?"
> Xoá chỉ đánh dấu. Dọn dẹp trả chỗ trống **trong page** để dùng lại; file chỉ co khi các page trống nằm ở cuối file (trong Lab 2, xoá hết hàng rồi `VACUUM` đưa bảng về 0 byte) hoặc khi bảng được viết lại.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Page 8 kB, hàng có `lp_len` = 42. Tối đa bao nhiêu hàng một page?
> Mỗi hàng tốn 48 byte (đệm lên bội của 8) cộng 4 byte ô = 52. (8192 − 24) / 52 = 157 hàng.

> [!question]- Câu 2. Vì sao dồn page (compaction) cần điều kiện "chỉ mình tôi pin" mà thêm tuple thì không?
> Thêm tuple không dời byte nào đang có, nên con trỏ mà backend khác đang giữ vào tuple cũ vẫn đúng. Dồn page dời tuple; backend khác có thể đang đọc tuple qua con trỏ thẳng mà không giữ content lock, chỉ giữ pin.

> [!question]- Câu 3. Background writer ghi page có bộ đếm sử dụng 0. Vì sao không ghi page bẩn nào cũng được?
> Page nóng sẽ bị sửa lại ngay, ghi nó là lãng phí; checkpoint đã lo phần đó. Mục tiêu của background writer là bảo đảm khung mà kim clock sắp chọn đã sạch.

> [!question]- Câu 4. Backend chọn nạn nhân là page bẩn có `pd_lsn` lớn hơn vị trí WAL đã flush. Nó phải làm gì trước?
> Ép WAL xuống đĩa tới ít nhất `pd_lsn` đó, rồi mới ghi page. Đó là quy tắc write-ahead.

> [!question]- Câu 5. Vì sao InnoDB giới hạn hàng dưới nửa page còn PostgreSQL nhắm tới bốn tuple mỗi page?
> Cả hai muốn page chứa nhiều hơn một hàng. Với InnoDB, lá B-tree chứa hàng, và một page B-tree chỉ có một record thì cây suy biến thành danh sách liên kết. PostgreSQL chọn ngưỡng 2 kB cho TOAST, tương ứng khoảng bốn tuple một page.

> [!question]- Câu 6. Bảng 20 GB, buffer pool 8 GB, một báo cáo quét toàn bộ bảng mỗi giờ. Buffer pool bị ảnh hưởng thế nào ở PostgreSQL?
> Gần như không: sequential scan chỉ quay trong một vòng buffer nhỏ (mục 6.3). Ảnh hưởng nằm ở page cache của kernel và ở băng thông I/O.

---

## 10. Checklist thực hành

- [ ] Biết kích thước page của hệ mình dùng và kích thước hàng trung bình của các bảng lớn nhất (`pg_column_size`, `pgstattuple`).
- [ ] Đã xem ít nhất một page thật bằng `pageinspect`.
- [ ] Phân biệt được `hit`, `read`, `dirtied`, `written` trong `EXPLAIN (ANALYZE, BUFFERS)`.
- [ ] Theo dõi tỷ lệ ghi do backend so với checkpointer và background writer (`pg_stat_io`).
- [ ] Sau mỗi lần nạp dữ liệu hàng loạt có bước `VACUUM` chủ động.
- [ ] Không có cursor hoặc transaction treo giữ pin kéo dài.
- [ ] Với bảng có cột văn bản 1–2 kB: đã đo xem nó có nên ra TOAST hoặc ra bảng riêng.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài cùng tầng L1 (WAL và recovery, phần cứng và hệ điều hành, thay trang, nén, điều khiển đồng thời) sẽ được nối từ hub khi hoàn tất.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Bố cục page năm phần; header 24 byte và các trường; ô 4 byte; `pd_lower`/`pd_upper`/`pd_special`; tuple header 23 byte; CTID và tính cố định của ô; page 8 kB chỉ đổi lúc biên dịch | P1 |
| Ngưỡng và mục tiêu TOAST 2 kB; bốn chiến lược; chunk khoảng 2000 byte, bốn chunk một page; cột của bảng TOAST; con trỏ 18 byte; giới hạn 1 GB; tuple không trải nhiều page | P2 |
| Quy tắc pin và content lock; cleanup lock và giới hạn một người chờ; partition của bảng băm; clock-sweep; vòng buffer 256 kB / 16 MB / theo `vacuum_buffer_usage_limit`; background writer ghi buffer không pin có bộ đếm 0; hint bit; ba chế độ lock trên nhánh master | P3 |
| `shared_buffers` 128 MB; `bgwriter_delay` 200 ms; `bgwriter_lru_maxpages` 100; `bgwriter_lru_multiplier` 2.0; `io_method` = worker; `io_combine_limit` 128 kB; `effective_io_concurrency` 16 | P4 |
| PostgreSQL 18 phát hành 2025-09-25; hệ thống AIO và các thao tác hưởng lợi; checksum bật mặc định khi `initdb` | P5 |
| LRU của InnoDB chia new/old, chèn ở giữa; hai dòng ghi (đáy LRU, flush list) | M1 |
| Clustered index chứa cả hàng; `DYNAMIC` là mặc định, con trỏ 20 byte; `COMPACT`/`REDUNDANT` giữ 768 byte | M2 |
| Page 16 kB mặc định và các cỡ khác; extent 1 MB; hàng dưới nửa page; overflow page theo cột | M3 |
| Linear readahead, ngưỡng 56 (0–64); random readahead 13 page | M4 |
| Hai heuristic readahead; InnoDB dùng I/O bất đồng bộ | M5 |
| Cấu trúc block Oracle; phần quản trị 84–107 byte; row directory không thu hồi; chaining, migration, rowid không đổi; `PCTFREE`; `DB_BLOCK_SIZE` | O1 |
| Bố cục file SST: data block, meta block, metaindex, index, footer; block có thể nén | K1 |
| Mọi số liệu ở mục 7 và các con số 42/48/52, 885, 612/681, 928/28, 1932/1156/46 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Page directory của InnoDB; `fillfactor`; clock-sweep bỏ qua khung đang pin; cỡ vòng buffer theo phiên bản; ảnh page khi đặt hint bit; ngưỡng 1/4 `shared_buffers`; điều kiện random readahead; wait event `BufferPin` | M6, M7, P6–P10 (đối chiếu ngày 2026-12-24) |

### Danh mục nguồn

- **P1** — PostgreSQL docs, *Database Page Layout*: https://www.postgresql.org/docs/current/storage-page-layout.html
- **P2** — PostgreSQL docs, *TOAST*: https://www.postgresql.org/docs/current/storage-toast.html
- **P3** — PostgreSQL source, `src/backend/storage/buffer/README` (nhánh master): https://raw.githubusercontent.com/postgres/postgres/master/src/backend/storage/buffer/README
- **P4** — PostgreSQL docs, *Resource Consumption*: https://www.postgresql.org/docs/current/runtime-config-resource.html
- **P5** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/18/release-18.html
- **M1** — MySQL 8.4 Reference Manual, *Buffer Pool*: https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool.html
- **M2** — MySQL 8.4, *InnoDB Row Formats*: https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html
- **M3** — MySQL 8.4, *File Space Management*: https://dev.mysql.com/doc/refman/8.4/en/innodb-file-space.html
- **M4** — MySQL 8.4, *Configuring InnoDB Buffer Pool Prefetching (Read-Ahead)*: https://dev.mysql.com/doc/refman/8.4/en/innodb-performance-read_ahead.html
- **M5** — MySQL 8.4, *InnoDB Disk I/O*: https://dev.mysql.com/doc/refman/8.4/en/innodb-disk-io.html
- **O1** — Oracle Database Concepts 19c, *Logical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/logical-storage-structures.html
- **K1** — RocksDB wiki, *BlockBasedTable Format*: https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format
- **P6** — PostgreSQL docs source, `CREATE TABLE`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_table.sgml
- **P7** — PostgreSQL source, `freelist.c`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/buffer/freelist.c
- **P8** — PostgreSQL source, `bufmgr.c` (`MarkBufferDirtyHint`): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/buffer/bufmgr.c
- **P9** — PostgreSQL source, `heapam.c` (`initscan`): https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/access/heap/heapam.c
- **P10** — PostgreSQL source, `wait_event_names.txt`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/utils/activity/wait_event_names.txt
- **M6** — MySQL source 8.4, `page0page.h`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/include/page0page.h
- **M7** — MySQL source 8.4, `buf0rea.cc`: https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/buf/buf0rea.cc
- Sách nền (trích theo tên): Hellerstein, Stonebraker, Hamilton, *Architecture of a Database System* (2007); Petrov, *Database Internals* (2019), chương về file format và buffer management.

> Lưu ý trung thực: (1) Lab chạy trên PostgreSQL **16.16**, không phải 19; README [P3] là nhánh master nên có chi tiết (chế độ share-exclusive) chưa có ở bản tôi chạy. (2) Trang tham số InnoDB quá dài, công cụ đọc không lấy được, nên bài **không** nêu mặc định của `innodb_buffer_pool_size`, `innodb_old_blocks_pct`, `innodb_random_read_ahead`. (3) Trang wiki RocksDB không nêu kích thước block mặc định hay mã hoá khoá trong block; bài không khẳng định các điểm đó. (4) Tài liệu Oracle nói kích thước block mặc định phụ thuộc hệ điều hành, không phải cố định 8 kB. (5) Mức tăng 612 → 681 buffer ở Lab 4 đo khi truy vấn chạy song song (có worker), mỗi tiến trình có vòng riêng; tôi không tách riêng đóng góp của từng tiến trình. (6) Đợt rà soát 2026-12-24 đã đối chiếu các mục trước đây đánh dấu chưa kiểm chứng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03 WAL, checkpoint và crash recovery]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15 Phần cứng và hệ điều hành dưới database]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
