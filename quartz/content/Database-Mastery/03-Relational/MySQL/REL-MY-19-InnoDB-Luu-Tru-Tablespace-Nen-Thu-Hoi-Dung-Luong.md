---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 28 min
tags: [database, database-mastery, mysql, innodb, storage, tablespace, extent, compression, fragmentation, undo, capacity]
aliases: [InnoDB tablespace, ibdata1 không thu nhỏ, OPTIMIZE TABLE, data_free, page compression, ibtmp1 đầy đĩa]
---

# REL-MY-19 — Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng

> **Bài này dành cho ai?** Bạn đã xoá nửa bảng mà đĩa không trống thêm byte nào, hoặc `ibdata1`, `ibtmp1`, `undo_002` phình to và không biết cái nào thu lại được.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL. Cấu trúc bên trong một page xem [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Page, extent, segment và tablespace lồng nhau ra sao?
> 2. Vì sao `DELETE` không làm file nhỏ đi?
> 3. `data_free` đo cái gì và **không** đo cái gì?
> 4. File nào trong datadir thu nhỏ được, bằng cách nào?
> 5. Page compression và `ROW_FORMAT=COMPRESSED` khác nhau ở đâu?
> 6. Muốn thu hồi dung lượng của bảng lớn thì cần sẵn bao nhiêu đĩa trống?

> [!summary] TL;DR
> 1. Mỗi index có hai segment (leaf, non-leaf); segment lấy 32 page lẻ đầu tiên rồi mới lấy cả extent.
> 2. `DELETE` chỉ đánh dấu; purge xoá thật; chỗ trống ở lại trong tablespace để InnoDB dùng lại.
> 3. File `.ibd` riêng của bảng trả chỗ cho OS khi `DROP`, `TRUNCATE` hoặc dựng lại bảng.
> 4. Tablespace dùng chung (system, general) không thu nhỏ khi xoá bảng.
> 5. Page compression nén lúc ghi rồi hole punch; table compression giữ page nén cả trong buffer pool.
> 6. Dựng lại bảng cần thêm đĩa cỡ bằng bảng, cộng file sắp xếp và log DML.

---

## 0. Ẩn dụ: nhà kho thuê theo gian

Tablespace là toà kho. Extent là gian, page là kệ. Mỗi mặt hàng (segment) lúc ít thì gửi nhờ vài kệ ở gian chung, lúc nhiều thì thuê trọn gian. Bỏ hàng khỏi kệ không làm toà kho nhỏ lại; kệ trống chỉ chờ hàng mới.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> LTS hiện hành: 8.4.13 và 9.7.4. [S1] Bài đối chiếu tài liệu 8.4. Lab: **MySQL 8.0.46** (gói Ubuntu `mysql-server-core-8.0`), instance riêng, page 16 KB, filesystem block 4 KB. **Chưa chạy trên 8.4/9.7.** Mã nguồn được trích là `fsp0fsp.h` của 8.0.46.

---

## 2. Phân cấp không gian

![[Database-Mastery/assets/dbm-rel-my-19-01-phan-cap.svg]]

### 2.1 Page và extent

Mọi tablespace trong một instance dùng cùng cỡ page (mặc định 16 KB, chọn lúc khởi tạo). Page gom thành extent: 1 MB với page tới 16 KB (64 page), 2 MB với page 32 KB, 4 MB với page 64 KB. [S2]

### 2.2 Segment

Mỗi index có **hai** segment, một cho node non-leaf và một cho leaf. Segment đang lớn được cấp 32 page đầu từng page một, sau đó cấp cả extent, mỗi lần tối đa 4 extent để giữ tính tuần tự. [S2]

Con số 32 có trong mã nguồn: `FSEG_FRAG_ARR_N_SLOTS = FSP_EXTENT_SIZE / 2`, tức inode của segment có một mảng 32 ô trỏ tới các page lẻ. [S3] Nhờ vậy một bảng tí hon không chiếm ngay vài MB.

### 2.3 Sổ cái của tablespace

Theo `fsp0fsp.h` [S3]:

| Cấu trúc | Nội dung chính |
|---|---|
| Space header (page 0) | `FSP_SIZE`, `FSP_FREE_LIMIT`, danh sách `FSP_FREE`, `FSP_FREE_FRAG`, `FSP_FULL_FRAG`, danh sách page inode |
| Extent descriptor (XDES) | ID segment sở hữu, node danh sách, trạng thái, bitmap 2 bit mỗi page |
| Segment inode | danh sách `FSEG_FREE`, `FSEG_NOT_FULL`, `FSEG_FULL`, mảng 32 page lẻ |

Trạng thái extent: `FREE`, `FREE_FRAG` (dùng chung, còn chỗ), `FULL_FRAG`, `FSEG` (thuộc trọn một segment). [S3]

Hai hằng đáng nhớ: `FSP_FREE_ADD = 4` và `FSEG_RESERVE_PCT_DFLT = 12.50`. [S3] Biến `innodb_segment_reserve_factor` (mặc định 12,5 %) giữ sẵn page trống trong segment để B-tree lớn lên mà page vẫn liền nhau; áp dụng cho file-per-table và general tablespace. [S2]

**Hệ quả:** "trống" có ba tầng khác nhau: trống trong một page, page trống trong segment, và extent trống của tablespace. Chúng được tái sử dụng bởi những đối tượng khác nhau.

| Tầng trống | Ai dùng lại được |
|---|---|
| chỗ trong page | hàng mới rơi đúng khoảng khoá của page đó |
| page trống trong segment | cùng index |
| extent trống của tablespace | mọi segment trong file đó |
| file được trả cho OS | mọi thứ trên đĩa |

---

## 3. Bản đồ các file

| File | Chứa gì | Có thu nhỏ được không |
|---|---|---|
| `<db>/<t>.ibd` | dữ liệu và index của một bảng | có: drop, truncate, dựng lại |
| `ibdata1` | system tablespace: change buffer, và bảng nào được tạo vào đó | **không** |
| general tablespace `*.ibd` | nhiều bảng | chỉ khi drop cả tablespace |
| `undo_001`, `undo_002` | undo log | có: truncate undo |
| `ibtmp1` | rollback segment cho bảng tạm của người dùng | chỉ khi khởi động lại |
| `#innodb_temp/*.ibt` | bảng tạm theo session | truncate khi session ngắt |
| `#innodb_redo/` | redo, 32 file | theo `innodb_redo_log_capacity` |
| `#ib_*.dblwr` | doublewrite | theo cấu hình |
| binlog | thay đổi để replicate, PITR | hết hạn theo `binlog_expire_logs_seconds` |

- System tablespace: giảm kích thước **không được hỗ trợ**; muốn nhỏ phải dump, tạo instance mới và nạp lại. [S4]
- File-per-table là mặc định; `DROP`/`TRUNCATE` trả chỗ cho OS, còn tablespace dùng chung thì không. Cái giá: nhiều `fsync`, nhiều file handle, mỗi file có chỗ thừa riêng, và `DROP TABLE` phải quét buffer pool. [S5]
- Redo: InnoDB giữ 32 file trong `#innodb_redo`, mỗi file 1/32 capacity. [S6] Doublewrite mặc định hai file cho mỗi buffer pool instance. [S7]
- Binlog mặc định hết hạn sau 2592000 giây (30 ngày). [S8] Trên máy ghi nhiều, đây thường là thứ ăn đĩa trước cả dữ liệu ◇.

Trên lab, `ibdata1` lớn lên 76 MiB trong lúc nạp; soi page type thấy có các page thuộc change buffer (`IBUF_FREE`) và một cây index, phần lớn còn lại là page chưa dùng.

---

## 4. Vì sao `DELETE` không trả đĩa

Đường đi của một hàng bị xoá:

1. `DELETE` đặt delete-mark; hàng vẫn nằm đó cho các snapshot cũ (xem [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02]]).
2. Purge xoá vật lý khi không còn giao dịch nào cần. [S2]
3. Nếu page tụt dưới `MERGE_THRESHOLD` (mặc định 50, hợp lệ 1–50), InnoDB thử gộp với page kế bên. [S9]
4. Page hoặc extent được giải phóng chỉ khi mẫu xoá làm trống **nguyên** page hoặc extent. [S2]
5. Extent trống ở lại trong file. File không co lại.

Tài liệu chỉ bảo đảm drop bảng hoặc xoá mọi hàng mới chắc chắn trả chỗ cho người dùng khác trong tablespace. [S2]

---

## 5. Đo trên lab: xoá kiểu nào, được gì

![[Database-Mastery/assets/dbm-rel-my-19-02-kich-thuoc.svg]]

Bảng `o(id BIGINT AUTO_INCREMENT PK, cust INT, note VARCHAR(200), KEY(cust))`, 300 000 hàng, `note` 180 byte.

| Bước | `.ibd` | `data_free` | `data_length` | merge thành công / thử |
|---|---|---|---|---|
| Nạp | 84 MiB | 5 MiB | 69,8 MB | 0 / 1 |
| `DELETE WHERE id%2=0` | 84 MiB | 5 MiB | 69,5 MB | 2 901 / 48 873 |
| `DELETE WHERE id>150000` | 84 MiB | 39 MiB | 34,9 MB | 4 514 / 81 682 |
| `OPTIMIZE TABLE` | 27 MiB | 1 MiB | 20,5 MB | |
| `TRUNCATE TABLE` | 128 KiB | 0 | 16 KB | |

(Số đếm merge là cộng dồn.) Ba điều rút ra:

- **Xoá rải đều** nửa số hàng gần như không giải phóng gì: page nào cũng còn khoảng một nửa, hàng xóm cũng vậy nên gộp hiếm khi vừa (chưa tới 6 % lần thử thành công).
- **Xoá một dải liên tiếp** trả được nhiều extent về danh sách trống của tablespace (`FSP_FREE` từ 2 lên 36 theo script đọc header), nhưng file vẫn 84 MiB.
- **Chỉ dựng lại** mới làm file nhỏ.

Script đọc page type (offset 24, 2 byte, của mỗi page) cho thấy số page mang nhãn `INDEX` không đổi (4 663) sau hai lần xoá. Page đã giải phóng vẫn giữ nhãn cũ trên đĩa, nên **đếm page type không cho biết page nào còn được dùng**; phải đọc bitmap trong XDES.

---

## 6. Thu hồi dung lượng

`OPTIMIZE TABLE` trên InnoDB được ánh xạ thành `ALTER TABLE ... FORCE`: dựng lại clustered index, dùng online DDL, chỉ giữ exclusive lock ngắn ở pha chuẩn bị và commit. Thông báo "does not support optimize, doing recreate + analyze instead" là bình thường. Bảng có `FULLTEXT` index rơi về table copy. [S10]

Đĩa cần trong lúc dựng lại [S11]:

| Thành phần | Nằm ở đâu | Cỡ |
|---|---|---|
| file bảng trung gian `#sql-ib…` | cùng thư mục bảng | tới bằng bảng gốc |
| file sắp xếp tạm | `tmpdir` hoặc `innodb_tmpdir` | tới bằng dữ liệu cộng index |
| log DML đồng thời | file tạm | lớn dần, trần `innodb_online_alter_log_max_size`, vượt thì lỗi |

Quy tắc thực hành: chuẩn bị trống ít nhất gấp đôi kích thước bảng và tính riêng cho `tmpdir` ◇. Trên replica, lệnh chạy lại và có thể gây lag; bảng rất lớn thường dùng gh-ost hoặc pt-osc ([[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07]]).

Dữ liệu theo thời gian thì đừng xoá rồi thu hồi: `DROP PARTITION` bỏ cả file ([[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08]]). `TRUNCATE` chỉ trả đĩa khi bảng nằm trong file riêng và không bị foreign key của bảng khác ràng buộc. [S12]

---

## 7. Nén

![[Database-Mastery/assets/dbm-rel-my-19-03-nen.svg]]

### 7.1 Page compression (`COMPRESSION='zlib'|'lz4'`)

Page được nén lúc ghi, phần thừa ở cuối được trả cho filesystem bằng hole punching; nén không đạt thì ghi nguyên. Chỉ dùng cho file-per-table. Trên Linux, muốn có lợi thì page nén phải nhỏ hơn hoặc bằng page size trừ block size (16 KB, block 4 KB thì phải xuống tới 12 KB). Trên NTFS mặc định, đơn vị là 64 KB nên không được lợi gì. `ALTER TABLE ... COMPRESSION` chỉ đổi thuộc tính; page cũ giữ nguyên tới khi dựng lại. [S13]

### 7.2 Table compression (`ROW_FORMAT=COMPRESSED`)

Page được giữ ở cỡ `KEY_BLOCK_SIZE`. Mỗi page B-tree có một modification log không nén; log đầy thì giải nén, áp dụng và nén lại. Nén lại không vừa thì tách page rồi thử tiếp (compression failure). Buffer pool có lúc giữ cả bản nén lẫn bản giải nén của cùng một page. [S14]

### 7.3 Đo

Cùng dữ liệu (bản sao của `o` sau các bước trên, cộng thêm khoảng 100 000 hàng), ba bảng:

| Bảng | Kích thước biểu kiến | Cấp phát thật |
|---|---|---|
| không nén | 36 MiB | 36 MiB |
| `COMPRESSION='zlib'` | 36 MiB | 22 MiB |
| `ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8` | 16 MiB | 16 MiB |

Dữ liệu lab là chuỗi lặp một ký tự nên nén **rất dễ**; đừng suy tỷ lệ này ra dữ liệu thật. Ngay cả vậy, page compression chỉ tiết kiệm khoảng 39 % vì tiết kiệm được làm tròn theo block 4 KB.

Page compression cần công cụ sao chép hiểu sparse file, nếu không file phình lại. [S13] Kiểm bằng cột `FILE_SIZE` và `ALLOCATED_SIZE` của `information_schema.innodb_tablespaces`, hoặc `du` so với `du --apparent-size`.

---

## 8. Row format và off-page

Mặc định là `DYNAMIC`: khi hàng quá dài, cột dài nhất được đẩy ra overflow page, clustered index chỉ giữ con trỏ 20 byte; `TEXT`/`BLOB` không quá 40 byte nằm tại chỗ. `COMPACT` và `REDUNDANT` giữ thêm tiền tố 768 byte trong record. [S15]

Hệ quả dung lượng: một cột `TEXT` lớn cập nhật thường xuyên tạo overflow page và undo tương ứng; `SELECT *` kéo theo đọc các page đó. Tách cột lớn, ít đọc sang bảng phụ vẫn là thiết kế hợp lý ◇.

---

## 9. Những vấn đề hóc búa

### 9.1 Xoá 100 GB mà đĩa vẫn đầy

**Hiện tượng.** Job dọn dữ liệu chạy xong, cảnh báo đĩa không tắt, thậm chí đĩa tăng.

**Nguyên nhân.** Mục 4; ngoài ra `DELETE` sinh undo, redo và binlog, tất cả đều là file trên cùng đĩa.

**Cách hệ thống xử lý và giới hạn.** Chỗ trống được dùng lại cho insert sau; không trả cho OS.

**Đo.**

```sql
SELECT table_schema, table_name,
       ROUND(data_length/1048576) data_mb,
       ROUND(index_length/1048576) idx_mb,
       ROUND(data_free/1048576)    free_mb
FROM information_schema.tables ORDER BY data_free DESC LIMIT 20;
```

Đặt `information_schema_stats_expiry=0` trước để không đọc số cache. `SHOW TABLE STATUS` chỉ báo extent **chắc chắn** trống, đã trừ phần dự trữ [S2]; vì vậy `data_free` không thấy chỗ trống nằm trong page (bước xoá xen kẽ ở lab: vẫn 5 MiB).

**Xử lý.** Xoá theo lô nhỏ; đợi purge; rồi dựng lại nếu thật sự cần trả đĩa và có đủ chỗ. Đĩa đã sát trần thì dựng lại bảng nhỏ trước, hoặc dọn binlog hết hạn trước.

> [!question]- Hiểu lầm: "`data_free` bằng 0 nghĩa là bảng không phân mảnh"
> Không. Lab: nửa số hàng đã xoá rải đều, `data_free` không đổi.

> [!question]- Tự kiểm: bảng sẽ tiếp tục insert cùng tốc độ, có nên `OPTIMIZE` hàng tuần?
> Thường không. Chỗ trống sẽ được dùng lại; dựng lại chỉ để rồi phải split page lần nữa ◇.

### 9.2 `ibdata1` phình và không co lại

**Hiện tượng.** `ibdata1` hàng trăm GB dù bảng nghiệp vụ nhỏ.

**Nguyên nhân.** Từng có thời `innodb_file_per_table=OFF` hoặc bảng được tạo vào `innodb_system`; hoặc change buffer, hoặc di sản phiên bản cũ để undo trong system tablespace ◇.

**Giới hạn.** Không thu nhỏ được. [S4]

**Phát hiện.**

```sql
SELECT name, space_type, file_size FROM information_schema.innodb_tablespaces
WHERE space_type IN ('System','General');
SELECT name FROM information_schema.innodb_tables WHERE space = 0;
```

**Xử lý.** Chuyển bảng ra bằng `ALTER TABLE t TABLESPACE = innodb_file_per_table` để chặn tăng thêm; file chỉ nhỏ lại khi dựng instance mới (dump/load hoặc replica rồi switchover).

**Đo với general tablespace** (đã chạy): tạo `ts1`, nạp bảng vào đó, `DROP TABLE`; `ts1.ibd` giữ nguyên 37 748 736 byte, `information_schema.files` báo 33 554 432 byte trống. Chỉ `DROP TABLESPACE` mới xoá file. [S16]

> [!question]- Tự kiểm: chuyển bảng ra khỏi `ibdata1` có giải phóng đĩa ngay không?
> Không, còn tốn thêm: file mới được tạo, chỗ cũ chỉ InnoDB dùng lại.

### 9.3 Undo tablespace phình vì một snapshot bị bỏ quên

**Hiện tượng.** `undo_002` tăng hàng GB trong một đêm.

**Nguyên nhân.** Giao dịch `REPEATABLE READ` mở lâu giữ read view; purge không được xoá undo mới hơn.

**Đo** (đã chạy): mở `START TRANSACTION WITH CONSISTENT SNAPSHOT`, session khác `UPDATE` toàn bảng ba lần. `undo_001`/`undo_002` từ 32/16 MiB lên 48/64 MiB. Sau khi snapshot commit, `trx_rseg_history_len` giảm từ 36 xuống 5 nhưng **file giữ nguyên kích thước**.

**Cách hệ thống xử lý và giới hạn.** `innodb_undo_log_truncate` (trên 8.0.46 lab: đang `ON`) cắt tablespace vượt `innodb_max_undo_log_size` (mặc định 1 GiB) về 16 MB, cần ít nhất hai undo tablespace active; purge kiểm tra mỗi 128 lần gọi. [S17] Dưới ngưỡng thì không cắt.

**Phát hiện.** History list length, và tìm giao dịch cũ nhất:

```sql
SELECT trx_mysql_thread_id, trx_started
FROM information_schema.innodb_trx ORDER BY trx_started LIMIT 5;
```

**Xử lý.** Đóng giao dịch trước; rồi đợi auto truncate, hoặc thủ công `ALTER UNDO TABLESPACE ... SET INACTIVE` (cần ít nhất ba undo tablespace active, tức tạo thêm một cái trước). [S17]

> [!question]- Tự kiểm: kill giao dịch xong file có nhỏ ngay không?
> Không. Purge phải dọn xong và tablespace phải vượt ngưỡng hoặc được đặt inactive.

### 9.4 `ibtmp1` ăn hết đĩa

**Hiện tượng.** Đĩa giảm đột ngột khi chạy batch dùng bảng tạm, không trở lại.

**Nguyên nhân.** `ibtmp1` chứa rollback segment cho thay đổi trên bảng tạm của người dùng; file tự lớn, được tạo lại khi server khởi động. [S18]

**Đo** (đã chạy): tạo temporary table từ `o`, `UPDATE` rồi drop. `ibtmp1` từ 12 MiB lên 76 MiB; sau drop vẫn 76 MiB, trong đó khoảng 49 MiB được báo trống.

**Giới hạn.** Muốn nhỏ lại phải restart. [S18]

**Phát hiện.**

```sql
SELECT file_name, total_extents*extent_size AS bytes, data_free
FROM information_schema.files WHERE tablespace_name='innodb_temporary';
```

**Xử lý.** Đặt trần `innodb_temp_data_file_path=ibtmp1:12M:autoextend:max:...` [S18]; câu lệnh chạm trần sẽ lỗi thay vì làm đầy đĩa ◇. Bảng tạm **theo session** (`.ibt`) là chuyện khác: được truncate khi session ngắt, nên pool connection sống lâu giữ chúng lâu. [S18]

> [!question]- Tự kiểm: internal temporary table của `GROUP BY` nằm ở đâu?
> Trước tiên trong bộ nhớ (engine `TempTable` trên lab); tràn ra đĩa thì có thể dùng session temporary tablespace hoặc file mmap ◇.

### 9.5 Bật page compression mà đĩa không giảm

**Nguyên nhân.** Page cũ chưa được ghi lại; filesystem không hỗ trợ hole punching; page nén chưa xuống dưới bội số block; NTFS cluster mặc định; hoặc bảng ở tablespace dùng chung. [S13]

**Đo.** So `FILE_SIZE` với `ALLOCATED_SIZE`; `FS_BLOCK_SIZE` cho biết đơn vị làm tròn.

**Xử lý.** `OPTIMIZE TABLE` sau khi đổi thuộc tính; kiểm công cụ backup và sao chép có giữ sparse; thử trên đúng filesystem production.

> [!question]- Tự kiểm: page nén còn 13 KB, page 16 KB, block 4 KB. Tiết kiệm bao nhiêu?
> Không tiết kiệm: vẫn chiếm 4 block.

### 9.6 Dựng lại bảng làm đầy đĩa giữa chừng

**Hiện tượng.** `OPTIMIZE` để thu hồi đĩa lại là thứ làm đĩa đầy.

**Nguyên nhân.** Bảng cũ và bản mới tồn tại cùng lúc, cộng file sort và log DML. [S11]

**Phát hiện trước.** Ước lượng bằng `data_length + index_length`, kiểm cả phân vùng chứa `tmpdir`.

**Xử lý.** Trỏ `innodb_tmpdir` sang đĩa khác; làm vào giờ ghi thấp để log DML nhỏ; bảng phân vùng thì dựng từng partition ◇.

> [!question]- Tự kiểm: `innodb_tmpdir` có dời được file `#sql-ib` không?
> Không. File trung gian nằm cùng thư mục bảng gốc. [S11]

---

## 10. `MERGE_THRESHOLD` và thói quen xoá, chèn

Hai page cùng gần 50 % gộp lại rất dễ phải tách ngay sau đó. Hạ ngưỡng cho index chịu xoá và chèn đan xen giảm vòng gộp rồi tách, đổi lấy page thưa hơn:

```sql
ALTER TABLE o COMMENT='MERGE_THRESHOLD=40';
SELECT name, count FROM information_schema.innodb_metrics
WHERE name LIKE 'index_page_merge%';   -- cần bật innodb_monitor_enable
```

Đặt theo index được thì ghi đè mức bảng; theo dõi `index_page_merge_attempts` và `successful`. [S9][S19]

---

## 11. So với PostgreSQL

Kiến thức nền, chưa đối chiếu trong phiên này ◇: PostgreSQL giữ phiên bản cũ ngay trong heap và dựa vào `VACUUM`; `VACUUM` thường chỉ trả đĩa phần page rỗng ở cuối file, `VACUUM FULL` viết lại bảng dưới lock mạnh. InnoDB giữ phiên bản cũ ở undo, nên bloat do MVCC chủ yếu nằm ở undo tablespace, còn bảng thưa là do split và xoá. Phần MVCC phía MySQL xem REL-MY-02.

---

## 12. Lab tự chạy

> [!info] Đã chạy thật trên MySQL 8.0.46, ngày 2026-12-24

```sql
CREATE DATABASE d19; USE d19;
SET cte_max_recursion_depth=1000000;
SET GLOBAL innodb_monitor_enable='index_page_merge%';
CREATE TABLE o(id BIGINT AUTO_INCREMENT PRIMARY KEY, cust INT,
               note VARCHAR(200), KEY(cust));
INSERT INTO o(cust,note)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300000)
SELECT i%5000, REPEAT('x',180) FROM n;
DELETE FROM o WHERE id%2=0;
DELETE FROM o WHERE id>150000;
OPTIMIZE TABLE o;
SET information_schema_stats_expiry=0;
SELECT data_length, index_length, data_free FROM information_schema.tables
WHERE table_schema='d19' AND table_name='o';
```

Script đọc header file:

```python
import sys, struct, collections
d = open(sys.argv[1], "rb").read()
u = lambda off: struct.unpack(">I", d[38+off:42+off])[0]   # trên page 0
print("FSP_SIZE", u(8), "FREE_LIMIT", u(12), "extent trong FSP_FREE", u(24))
print(collections.Counter(struct.unpack(">H", d[i+24:i+26])[0]
      for i in range(0, len(d), 16384)))
```

Chỉ đọc trên bản sao hoặc instance lab; dùng `FLUSH TABLES o FOR EXPORT` để page được ghi xuống trước khi đọc.

---

## 13. Checklist

- [ ] `innodb_file_per_table=ON`; không có bảng nghiệp vụ trong `ibdata1`.
- [ ] Theo dõi riêng từng loại: `.ibd`, undo, `ibtmp1`, redo, binlog.
- [ ] `ibtmp1` có trần; binlog có thời hạn khớp nhu cầu PITR.
- [ ] Có cảnh báo history list length và giao dịch mở lâu.
- [ ] Dữ liệu hết hạn theo thời gian dùng partition thay vì `DELETE` hàng loạt.
- [ ] Trước khi dựng lại bảng đã tính đĩa trống và `tmpdir`.
- [ ] Nén được đo bằng dữ liệu thật trên đúng filesystem.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait]]
- [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| Page, extent, segment, dự trữ, xoá, free space | S2, S3 |
| System, file-per-table, general | S4, S5, S16 |
| Redo, doublewrite, binlog | S6–S8 |
| Merge threshold, metrics | S9, S19 |
| `OPTIMIZE`, đĩa cho DDL, `TRUNCATE` | S10–S12 |
| Nén, row format | S13–S15 |
| Undo, temporary | S17, S18 |

- **S1** https://blogs.oracle.com/mysql/mysql-october-2026-ga-releases-now-available
- **S2** https://dev.mysql.com/doc/refman/8.4/en/innodb-file-space.html
- **S3** https://dev.mysql.com/doc/dev/mysql-server/8.0.46/fsp0fsp_8h_source.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/innodb-system-tablespace.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/innodb-file-per-table-tablespaces.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/innodb-redo-log.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html
- **S9** https://dev.mysql.com/doc/refman/8.4/en/index-page-merge-threshold.html
- **S10** https://dev.mysql.com/doc/refman/8.4/en/optimize-table.html
- **S11** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-space-requirements.html
- **S12** https://dev.mysql.com/doc/refman/8.4/en/innodb-truncate-table-reclaim-space.html
- **S13** https://dev.mysql.com/doc/refman/8.4/en/innodb-page-compression.html
- **S14** https://dev.mysql.com/doc/refman/8.4/en/innodb-compression-internals.html
- **S15** https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html
- **S16** https://dev.mysql.com/doc/refman/8.4/en/general-tablespaces.html
- **S17** https://dev.mysql.com/doc/refman/8.4/en/innodb-undo-tablespaces.html
- **S18** https://dev.mysql.com/doc/refman/8.4/en/innodb-temporary-tablespace.html
- **S19** https://dev.mysql.com/doc/refman/8.4/en/innodb-information-schema-metrics-table.html

> Lưu ý trung thực: (1) Lab chỉ 8.0.46, một lần chạy, dữ liệu tổng hợp dễ nén. (2) Cấu trúc trên đĩa dựa theo header 8.0.46; không đối chiếu lại bản 8.4. (3) ◇ chưa kiểm chứng: binlog thường ăn đĩa trước; quy tắc trống gấp đôi; lợi ích tách cột lớn; dựng lại định kỳ gây split lại; các nguyên nhân lịch sử làm `ibdata1` phình ngoài bảng nằm trong đó; hành vi khi chạm trần `ibtmp1`; nơi tràn của internal temporary table; dựng lại theo partition; toàn bộ mục 11. (4) Tài liệu 8.4 về undo dùng câu lệnh bật truncate, còn lab 8.0.46 đã thấy `ON` sẵn; hãy đọc biến trên server của bạn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-20-MySQL-Phia-Ung-Dung-Connector-J|REL-MY-20 MySQL phía ứng dụng: Connector/J]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01 InnoDB: kiến trúc page, index và buffer pool]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01 Oracle: kiến trúc instance và database]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
