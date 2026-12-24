---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, lmdb, copy-on-write, mmap, b-tree, mvcc, embedded, learning]
aliases: [LMDB internals, copy-on-write B-tree, shadow paging, mmap database, MDB_MAP_FULL]
---

# EMB-03 — LMDB: B-tree copy-on-write và mmap

> **Bài này dành cho ai?** Bạn đã quen WAL + buffer pool + VACUUM của PostgreSQL và muốn xem một thiết kế bỏ cả ba: không log, không buffer pool riêng, không tiến trình dọn rác. Và xem nó trả giá ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Engine nhúng.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao không có WAL mà vẫn an toàn khi crash?
> 2. Meta page nào được dùng khi mở database?
> 3. Reader không lấy khoá thì làm sao thấy snapshot nhất quán?
> 4. Vì sao một reader quên đóng làm database phình tới `MDB_MAP_FULL`?
> 5. mmap cho gì và lấy đi gì?
> 6. LMDB 0.9 và 1.0 khác nhau điều gì quan trọng khi nâng cấp?

> [!summary] TL;DR
> 1. LMDB là thư viện key-value nhúng, B+tree, **memory-mapped**.
> 2. Không ghi đè page đang sống: sửa là **chép** (copy-on-write) cả đường đi tới root.
> 3. Commit = ghi một trong **hai meta page** trỏ tới root mới.
> 4. **Một writer**, nhiều reader không chặn nhau.
> 5. Page cũ được ghi vào một B-tree freelist và chỉ tái dùng khi reader cũ nhất đã qua.
> 6. Map size mặc định chỉ **10 MiB**; phải đặt.
> 7. Dòng **1.0** đổi định dạng file, không mở được database 0.9.

---

## 0. Ẩn dụ: không tẩy xoá, chỉ viết trang mới rồi đổi bìa

Sửa một dòng trong sổ: bạn không tẩy. Bạn chép trang đó ra trang trắng có nội dung mới, chép cả trang mục lục trỏ tới nó, lên tới trang bìa trong. Khi mọi trang mới đã khô mực, bạn lật tấm bìa chỉ vào mục lục mới. Ai đang đọc theo mục lục cũ vẫn đọc được trọn vẹn. Trang cũ chỉ được tái chế khi người đọc cuối cùng của mục lục cũ đã rời đi.

| Sổ | LMDB |
|---|---|
| Trang giấy | page |
| Chép ra trang mới | copy-on-write |
| Lật bìa | ghi meta page |
| Sổ đăng ký người đang đọc | reader table trong lock file |
| Kho trang tái chế | freelist (`FREE_DBI`) |

---

## 1. Phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - Có **hai dòng**: 0.9.x (0.9.34, thông báo 29/01/2026 [L5]) và **1.0.x** (1.0.2, thông báo tháng 9/2026 [L4]).
> - 1.0 đổi định dạng và ABI, **không mở được database 0.9**. [L6]
> - Header 1.0.2 có thêm: chọn page size, callback checksum, mã hoá, incremental dump, two-phase commit (`mdb_txn_prepare`). [L2]
> - Phần nội tại (meta, commit, freelist) trong bài đọc từ mã nhánh `mdb.master` (dòng 0.9) [L3]; chưa đối chiếu chi tiết trên mã 1.0 ◇.

| Mặc định | Giá trị | Nguồn |
|---|---|---|
| Map size | 10 485 760 byte | [L1][L2] |
| Số reader slot | 126 | [L1][L2] |
| Độ dài key tối đa | 511 byte (0.9, hằng số biên dịch); 1.0 phụ thuộc page size | [L1][L2] |
| Số writer | 1 tại một thời điểm | [L7] |

---

## 2. Cấu trúc: mọi thứ là page trong một vùng mmap

Cả file database được ánh xạ vào không gian địa chỉ. Đọc một key là đi theo con trỏ trong bộ nhớ; page chưa có trong RAM thì phần cứng sinh page fault và kernel nạp. Không có buffer pool riêng, nên không có double buffering ([[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17]]).

Loại page được đánh cờ: branch, leaf, overflow, meta, và `P_LEAF2`, `P_SUBP` phục vụ key trùng (`DUPSORT`). [L3] Mỗi "database" con có tên là một B-tree riêng; danh sách root của chúng nằm trong B-tree chính (`MAIN_DBI`), còn `FREE_DBI` là B-tree chứa page rảnh. [L3]

Map size là **kích thước tối đa của database**, đặt trước khi mở. [L2] Nó là không gian địa chỉ đặt chỗ, không phải RAM hay đĩa thực dùng [L2], nên đặt rộng là bình thường trên 64-bit.

---

## 3. Đường ghi

![[Database-Mastery/assets/dbm-emb-03-cow-va-meta.svg]]

### 3.1 Copy-on-write

Writer không sửa page mà reader có thể đang thấy. Khi đi từ root xuống để sửa, mỗi page trên đường đi được "touch": chép sang page mới rồi mới sửa. [L3] Một thay đổi nhỏ do đó ghi ra **cả chiều cao cây**: với cây 4 tầng và page 4 KB, đổi một giá trị 100 byte ghi ít nhất 16 KB cộng meta page. Đó là write amplification của thiết kế này (suy ra từ cơ chế). Gom nhiều thay đổi vào một giao dịch làm các page branch được dùng chung.

### 3.2 Thứ tự commit

```
1. commit giao dịch con (nếu có)
2. ghi root của các database con vào MAIN_DBI
3. lưu freelist
4. flush dirty page xuống map
5. sync file dữ liệu                (bỏ nếu NOSYNC)
6. ghi meta page mới                ← ĐIỂM COMMIT
7. nhả writer mutex
```

[L3] Invariant: meta mới chỉ được ghi **sau khi** mọi page nó trỏ tới đã bền.

### 3.3 Hai meta page

Page 0 và 1 là hai meta page; giao dịch `N` ghi vào page `N % 2`. Mỗi meta chứa magic, version, map size, mô tả root, số page cuối và `txnid`. Khi mở, LMDB so `txnid` của hai meta và chọn cái lớn hơn. [L3] Nếu crash trong lúc ghi meta, meta kia vẫn trỏ tới cây cũ còn nguyên, vì page của cây đó chưa bị tái dùng. Không cần redo, không cần undo: **recovery là chọn meta**. (Cách phát hiện meta ghi dở ◇.)

So với các cách khác ([[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03]]):

| | WAL (PostgreSQL) | Rollback journal (SQLite) | Shadow paging (LMDB) |
|---|---|---|---|
| Ghi một thay đổi | record + page sau đó | page cũ + page mới | page mới cả đường đi |
| Recovery | redo từ checkpoint | undo từ journal | chọn meta |
| Nhiều writer | có | không | không |
| Nhân bản bằng log | tự nhiên | không | không có log |

---

## 4. Đường đọc và MVCC

Reader đăng ký một **slot** trong reader table, nằm ở lock file riêng; slot ghi `pid`, thread id và `txnid` snapshot, được đệm cho đủ một cache line (mặc định 64 byte) để tránh false sharing. [L3] Sau đó reader chỉ đi theo root của txnid đó. Không khoá hàng, không latch page, vì page nó thấy không bao giờ bị sửa. Reader không chặn writer và ngược lại. [L7]

Dữ liệu trả về là con trỏ thẳng vào map, chỉ hợp lệ trong vòng đời giao dịch; muốn giữ phải chép ◇.

So với MVCC của PostgreSQL ([[Database-Patterns/PostgreSQL/01-ACID-Internals]]): ở đây phiên bản theo **page và cả cây**, không theo tuple; không có visibility check từng hàng, đổi lại chỉ một writer.

---

## 5. Dọn rác: freelist thay cho VACUUM

![[Database-Mastery/assets/dbm-emb-03-freelist-reader.svg]]

Page bị thay thế bởi giao dịch `T` được ghi vào `FREE_DBI` dưới khoá `T`. Khi cần page, writer quét reader table lấy **txnid nhỏ nhất** còn sống, rồi chỉ lấy các record freelist cũ hơn mốc đó. [L3] Không có tiến trình nền; việc tái chế diễn ra ngay trong đường ghi.

Hai hệ quả:
- File thường **không co lại**; page rảnh chỉ được dùng lại. Muốn nhỏ, dùng `mdb_env_copy2` với `MDB_CP_COMPACT`: bỏ page rảnh và đánh số lại, tốn CPU hơn; thất bại nếu môi trường bị rò page. [L1]
- Một reader cũ ghim **mọi** page giải phóng sau nó.

---

## 6. Độ bền và các cờ

| Cờ | Hành vi | Rủi ro khi sập |
|---|---|---|
| (mặc định) | sync dữ liệu và meta mỗi commit | bền |
| `MDB_NOMETASYNC` | bỏ sync meta | mất giao dịch cuối; vẫn toàn vẹn [L1] |
| `MDB_NOSYNC` | không sync | có thể **hỏng** database; nếu filesystem giữ thứ tự ghi và không dùng `WRITEMAP` thì chỉ mất các giao dịch cuối [L2] |
| `MDB_WRITEMAP` | map ghi được | nhanh khi database vừa RAM, chậm hơn khi lớn hơn RAM; mất lớp bảo vệ trước con trỏ hoang [L1] |
| `MDB_MAPASYNC` | flush bất đồng bộ, đi cùng WRITEMAP | có thể mất giao dịch cuối [L1] |
| `MDB_NORDAHEAD` | tắt readahead | tối ưu đọc ngẫu nhiên khi lớn hơn RAM [L1] |

---

## 6.1 Đánh đổi so với hai thiết kế nhúng khác

| Tiêu chí | LMDB | SQLite (WAL) | RocksDB |
|---|---|---|---|
| Cấu trúc | B+tree copy-on-write | B-tree + WAL | LSM |
| Đọc một key | một lần đi cây, không merge | tra wal-index rồi B-tree | memtable, nhiều level, bloom |
| Ghi một key | chép cả đường đi | nối page vào WAL, checkpoint sau | nối WAL, compaction sau |
| Writer đồng thời | một | một | nhiều thread, group commit |
| Reader lâu làm gì | ghim page, file lớn lên | ghim WAL | ghim file và phiên bản |
| Việc nền | không | checkpoint | flush và compaction |
| Tham số phải chỉnh | rất ít | ít | rất nhiều |

Ba hệ cùng một triệu chứng ở dòng "reader lâu": mọi thiết kế giữ snapshot bằng cách **không ghi đè** đều phải trả bằng dung lượng khi snapshot không chịu đóng. Đọc thêm [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12]].

Vài quy tắc chọn rút ra từ bảng (nhận định của tôi): đọc áp đảo, khoá-giá trị đơn giản, cần độ trễ đọc ổn định khi dữ liệu vừa RAM thì LMDB; cần SQL, ràng buộc, index phụ thì SQLite; ghi ngẫu nhiên dày, dữ liệu lớn hơn RAM nhiều lần thì RocksDB.

Về mô hình hoá: LMDB chỉ cho key và value dạng byte, thứ tự theo byte hoặc comparator tự viết. Index phụ là việc của ứng dụng: tạo một database con `idx_email` có khoá `email`, giá trị là khoá chính, và cập nhật nó **trong cùng giao dịch ghi** với bản ghi gốc. Vì chỉ có một writer và commit là một lần đổi meta, hai cây luôn nhất quán với nhau mà không cần thêm cơ chế nào. Mã hoá khoá số phải dùng big-endian để thứ tự byte trùng thứ tự số; khoá ghép đặt phần lọc bằng nhau trước, phần quét khoảng sau, đúng như khi thiết kế composite index trong SQL. Ghi trùng khoá có giá trị khác nhau dùng `DUPSORT`, khi đó các giá trị được tổ chức trong page con ([L3] mô tả cờ `P_SUBP` và `P_LEAF2`; chi tiết hành vi ◇).

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — Reader sống lâu làm database phình

**Hiện tượng.** Dữ liệu logic ổn định nhưng file tăng đều, rồi `MDB_MAP_FULL`.

**Cơ chế.** Mốc oldest đứng yên, freelist đầy nhưng không được phép dùng, writer luôn cấp page mới. [L3] Tài liệu liệt kê đây là cảnh báo hàng đầu: tránh giao dịch dài. [L1][L2]

**Đo.** `mdb_stat` (xem bảng reader và freelist) [L2]; txnid của reader so với txnid hiện tại.

**Xử lý.** Đọc theo lô, đóng giao dịch giữa các lô; không giữ cursor trong lúc gọi mạng. Binding có iterator trả về ngoài phạm vi giao dịch là chỗ rò điển hình ◇.

**Giới hạn.** Đóng reader không làm file nhỏ lại; chỉ compact copy mới làm được.

### Vấn đề 2 — Stale reader sau crash

**Hiện tượng.** Tiến trình bị `kill -9` khi đang đọc; từ đó file phình dù không còn ai đọc.

**Cơ chế.** Slot trong lock file không tự xoá, vẫn mang txnid cũ. [L2]

**Xử lý.** Gọi `mdb_reader_check()` lúc khởi động và định kỳ; nó xoá slot của tiến trình đã chết và cho biết số slot đã dọn. [L1] Writer chết giữ mutex được tự dọn trên Windows và trên Linux với robust mutex. [L2] Đủ 126 reader thì reader mới bị từ chối (`MDB_READERS_FULL` ◇): tăng `maxreaders` hoặc dùng `MDB_NOTLS` có kỷ luật, nhất là với thread pool lớn hay virtual thread ◇.

### Vấn đề 3 — Map size và nhiều tiến trình

**Hiện tượng.** `MDB_MAP_FULL` trên production; hoặc `MDB_MAP_RESIZED` ở tiến trình khác.

**Cơ chế.** Map size là trần cứng, mặc định 10 MiB. [L1] Khi một tiến trình nâng trần và dữ liệu lớn quá trần của tiến trình kia, tiến trình kia nhận `MAP_RESIZED`. [L1]

**Xử lý.** Đặt trần rộng ngay từ đầu; khi gặp `MAP_RESIZED` gọi `mdb_env_set_mapsize(env, 0)` để nhận trần mới. [L1] Đổi map size chỉ khi tiến trình không còn giao dịch đang mở ◇.

### Vấn đề 4 — Cái giá của mmap

**Hiện tượng.** Khi working set vượt RAM, độ trễ đọc dao động mạnh; thread đứng mà không thấy lời gọi I/O nào trong code.

**Cơ chế.** Paper CIDR 2022 nêu bốn nhóm vấn đề khi DBMS dựa vào mmap [L8]:
1. **An toàn giao dịch**: OS có thể flush page bẩn bất kỳ lúc nào. LMDB né bằng shadow paging, đổi lại một writer.
2. **I/O stall**: không có đọc bất đồng bộ; page fault chặn thread.
3. **Xử lý lỗi**: lỗi I/O thành `SIGBUS`; kiểm checksum khó đặt.
4. **Hiệu năng**: tranh chấp page table, eviction một luồng, TLB shootdown; trong thí nghiệm của họ, khi cache đầy thì thông lượng sụp.

Kết luận của paper: không nên dùng mmap khi cần thông lượng cao trên lưu trữ nhanh hoặc kiểm soát lỗi chặt; có thể hợp lý cho tải chủ yếu đọc, vừa trong RAM. [L8] Đó cũng là vùng LMDB toả sáng.

**Liên quan JVM.** Page fault trong mã native giữ luôn carrier thread của virtual thread ◇.

**Đo.** `pidstat -r` (major fault/s), `vmstat` ◇.

### Vấn đề 5 — Chỉ một writer và write amplification

**Hiện tượng.** Ghi nhiều giao dịch nhỏ cho thông lượng thấp và đĩa bận bất thường.

**Cơ chế.** Writer được tuần tự hoá [L7]; mỗi commit chép đường đi và sync hai lần (dữ liệu, rồi meta) [L3].

**Xử lý.** Gom lô; khoá tăng dần với cờ append ◇; tách environment độc lập. Ghi nhiều và ngẫu nhiên thì LSM ([[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02]]) hợp hơn.

### Vấn đề 6 — Nâng cấp 0.9 lên 1.0

**Hiện tượng.** Nâng thư viện qua distro, ứng dụng không mở được dữ liệu cũ.

**Cơ chế.** Định dạng và ABI khác. [L6] Ngoài ra file LMDB phụ thuộc kiến trúc (32/64-bit, endianness). [L7]

**Xử lý.** Dump bằng `mdb_dump` của 0.9 rồi nạp bằng `mdb_load` của 1.0; dữ liệu dẫn xuất thì dựng lại; database có custom comparator cần đường di chuyển riêng; các gói dùng chung database phải chuyển cùng lúc. [L6]

### Vấn đề 7 — Những cách tự làm hỏng

Tài liệu cấm: mở cùng một environment **hai lần trong một tiến trình**, mang env qua `fork()`, đặt trên filesystem từ xa, tạm dừng tiến trình giữa giao dịch. [L1][L2] Lưu ý lock file là bắt buộc kể cả khi chỉ đọc, trừ filesystem read-only hoặc `MDB_NOLOCK`. [L2]

---

## 8. Lab

> [!warning] Chưa chạy
> Không có LMDB trong sandbox và lệnh cài gói bị chặn. Kết quả dưới là **kỳ vọng theo tài liệu**. Đoạn C theo API trong `lmdb.h`.

```c
MDB_env *env; MDB_txn *r, *w; MDB_dbi dbi;
mdb_env_create(&env);
mdb_env_set_mapsize(env, 8 * 1024 * 1024);   /* trần nhỏ để thấy MAP_FULL */
mdb_env_open(env, "./db", 0, 0644);          /* thư mục phải tồn tại */
/* 1. ghi 1000 khoá rồi commit */
/* 2. mdb_txn_begin(env, NULL, MDB_RDONLY, &r);  -- không abort */
/* 3. lặp: ghi đè 1000 khoá đó, commit; đếm số vòng tới khi gặp MDB_MAP_FULL */
/* 4. làm lại, lần này abort r trước bước 3 */
```

Kỳ vọng: ở bước 3, lỗi xuất hiện sau ít vòng; ở bước 4, vòng lặp chạy mãi trong cùng dung lượng vì page được tái dùng. Thử thêm: `mdb_stat -e -r -f ./db` để xem reader và freelist ◇ (ý nghĩa cờ).

---

## 9. Hiểu lầm thường gặp

> [!question]- "Không có WAL nên không bền"
> Bền nhờ thứ tự: sync page mới trước, ghi meta sau. [L3]

> [!question]- "mmap nghĩa là database nằm hết trong RAM"
> Chỉ page được chạm tới, và kernel có thể đuổi chúng.

> [!question]- "Map size 100 GB là tốn 100 GB"
> Là đặt chỗ địa chỉ và trần kích thước. [L2]

> [!question]- "Reader không khoá nên giữ bao lâu cũng được"
> Nó không chặn ai nhưng chặn tái chế page. [L3]

> [!question]- "Xoá dữ liệu làm file nhỏ"
> Không; cần compact copy. [L1]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Giao dịch 57 đang commit thì mất điện sau bước sync dữ liệu. Mở lại thấy gì?
> Meta của txn 56 (page 0) còn nguyên; thấy trạng thái 56. Page mới của 57 là rác được coi như chưa cấp.

> [!question]- Câu 2. Giao dịch 58 ghi meta nào?
> Page 58 % 2 = 0.

> [!question]- Câu 3. Reader ở txn 40, writer đang ở txn 100. Record freelist của txn 55 dùng lại được không?
> Không, chỉ record cũ hơn 40.

> [!question]- Câu 4. Backup một database đang chạy?
> Dùng `mdb_env_copy2` (giữ một read txn nhất quán; nhớ rằng nó cũng ghim page trong lúc chép), không `cp` file sống.

> [!question]- Câu 5. Chọn LMDB hay RocksDB cho cache cấu hình 2 GB, đọc 99%?
> LMDB: đọc không khoá, ít tham số, không compaction. Ghi dày thì ngược lại.

---

## 11. Checklist

- [ ] Biết đang dùng dòng 0.9 hay 1.0.
- [ ] Map size đặt tường minh, có cảnh báo khi dùng quá 70%.
- [ ] Giao dịch đọc ngắn; gọi `mdb_reader_check` khi khởi động.
- [ ] Mỗi tiến trình chỉ một `env` cho một thư mục.
- [ ] Cờ sync được chọn có ý thức.
- [ ] Đĩa cục bộ; backup bằng API copy và đã thử khôi phục.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Trong nhánh: [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite]] · [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB]] · [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd/ZooKeeper]]
- Nền: [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15]] · [[concepts/memory-hierarchy-cpu-cache]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Mặc định, cờ, MAP_FULL/RESIZED, compact copy, reader_check, key 511 | L1 |
| Tính năng 1.0, caveats, NOSYNC, NOTLS, key theo page size | L2 |
| Meta page, thứ tự commit, freelist, reader slot, cờ page | L3 |
| Phiên bản 1.0.2 và 0.9.34 | L4, L5 |
| Không tương thích định dạng 0.9/1.0, cách chuyển | L6 |
| MVCC, một writer, phụ thuộc kiến trúc | L7 |
| Vấn đề của mmap | L8 |

- **L1** https://raw.githubusercontent.com/LMDB/lmdb/mdb.master/libraries/liblmdb/lmdb.h
- **L2** https://raw.githubusercontent.com/LMDB/lmdb/mdb.RE/1.0/libraries/liblmdb/lmdb.h
- **L3** https://raw.githubusercontent.com/LMDB/lmdb/mdb.master/libraries/liblmdb/mdb.c
- **L4** https://lists.openldap.org/hyperkitty/list/openldap-announce@openldap.org/thread/NALMGAVWIBY7YR4RT4JQERKIX72JNTFH/
- **L5** https://lists.openldap.org/hyperkitty/list/openldap-announce@openldap.org/thread/S72RNUVRVZMXX46QOO6NCB75JNZCRNMA/
- **L6** https://fedoraproject.org/wiki/Changes/LMDB_1_transition
- **L7** https://en.wikipedia.org/wiki/Lightning_Memory-Mapped_Database (nguồn thứ cấp)
- **L8** Crotty, Leis, Pavlo, CIDR 2022: https://rcs.uwaterloo.ca/~ali/cs854-f23/papers/crotty.pdf

> Lưu ý trung thực: (1) Không chạy lab. (2) Trang tài liệu chính lmdb.tech không tải được; dùng header và mã nguồn. `mdb.c` chỉ đọc hai phần đầu, chưa đọc `mdb_page_touch`/split. (3) Các điểm ◇: nội tại dòng 1.0, phát hiện meta ghi dở, con trỏ zero-copy, READERS_FULL, virtual thread, append mode, cờ `mdb_stat`, công cụ đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite: định dạng file, B-tree, rollback journal, WAL và khoá]] · [[Database-Mastery/08-Wide-Column/WC-06-Bigtable-Va-HBase-Tablet-Region-Server-HDFS|WC-06 Bigtable và HBase: tablet, region server, tầng file phân tán]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
