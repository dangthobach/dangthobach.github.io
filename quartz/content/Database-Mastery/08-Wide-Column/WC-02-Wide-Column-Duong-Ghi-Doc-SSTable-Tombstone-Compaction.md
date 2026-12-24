---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, cassandra, scylladb, wide-column, lsm-tree, commit-log, memtable, sstable, bloom-filter, tombstone, compaction, learning]
aliases: [Cassandra write path, Cassandra read path, SSTable, tombstone gc_grace_seconds, Cassandra compaction, STCS LCS TWCS UCS, zombie data Cassandra]
---

# WC-02 — Đường ghi, đường đọc, tombstone và compaction

> **Bài này dành cho ai?** Bạn đã hiểu partition key và clustering key ([[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]]) và muốn nhìn xuống tầng storage engine: một lệnh ghi đi qua những gì trước khi được xác nhận, một lần đọc phải mở bao nhiêu file, vì sao dữ liệu đã xoá có thể **sống lại**, và chọn compaction strategy bằng lập luận nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Replica trả lời "đã ghi" khi nào, và lúc đó dữ liệu đã chắc chắn nằm trên đĩa chưa?
> 2. Một SSTable gồm những file gì và mỗi file phục vụ bước nào của đường đọc?
> 3. Vì sao xoá lại là **ghi thêm**, và điều kiện chính xác để một tombstone được dọn là gì?
> 4. Kịch bản từng bước nào khiến dữ liệu đã xoá xuất hiện lại sau nhiều ngày?
> 5. STCS, LCS, TWCS, UCS khác nhau ở đại lượng nào: số lần ghi lại, số file mỗi lần đọc, hay đĩa dư?
> 6. Vì sao một bảng "hàng đợi" (ghi rồi xoá liên tục) là anti-pattern trên LSM?

> [!summary] TL;DR (7 dòng)
> 1. Ghi = **nối vào commit log + chèn vào memtable**, rồi trả lời. Không đọc trước, không sửa tại chỗ.
> 2. Mặc định `commitlog_sync: periodic` với chu kỳ 10 giây: replica trả lời **trước khi** fsync. Độ bền đến từ nhiều replica, không từ một đĩa.
> 3. Memtable đầy thì flush thành **SSTable bất biến** gồm nhiều file thành phần (dữ liệu, chỉ mục, bloom filter, thống kê…).
> 4. Đọc = gộp memtable với mọi SSTable có thể chứa partition; với từng cell lấy timestamp lớn nhất. Số SSTable phải mở là chi phí chính.
> 5. Xoá ghi một **tombstone**. Tombstone phải sống ít nhất `gc_grace_seconds` (10 ngày) để kịp lan tới mọi replica.
> 6. Tombstone chỉ bị dọn **trong compaction**, khi mọi SSTable chứa dữ liệu cũ hơn nó của partition đó cùng tham gia.
> 7. Compaction strategy là lựa chọn giữa ba loại khuếch đại: ghi lại (write), số file mỗi lần đọc (read), đĩa dư (space). Không có chiến lược thắng cả ba.

---

## 0. Ẩn dụ: sổ nhật ký và các tập hồ sơ đóng gáy

Một phòng lưu trữ nhận giấy tờ liên tục. Nhân viên **không bao giờ** mở tập cũ ra sửa. Mỗi tờ mới được (1) chép một dòng vào sổ nhật ký ở cửa, (2) đặt vào khay "đang xử lý" đã xếp theo thứ tự. Khay đầy thì đóng gáy thành một tập, cất lên kệ, không sửa nữa. Muốn huỷ một tờ, nhân viên đặt vào khay một tờ giấy đỏ ghi "tờ X đã huỷ". Người tra cứu phải xem khay và mọi tập có thể chứa tờ X, lấy bản mới nhất, và nếu gặp giấy đỏ mới hơn thì coi như không có. Định kỳ, vài tập được **gộp lại** thành một tập mới gọn hơn: bản cũ và giấy đỏ đã đủ lâu bị bỏ.

| Phòng lưu trữ | Storage engine |
|---|---|
| Sổ nhật ký ở cửa | Commit log |
| Khay đang xử lý | Memtable |
| Tập đã đóng gáy | SSTable |
| Giấy đỏ | Tombstone |
| Gộp tập | Compaction |
| Thời gian giữ giấy đỏ | `gc_grace_seconds` |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Cassandra **5.0.9** là GA mới nhất; 6.0 đang ở giai đoạn alpha. [C1][C2] Bài mô tả 5.0.
> - 5.0 thêm trie memtable, định dạng SSTable **BTI** (chỉ mục trie) bên cạnh định dạng `big` mặc định, và **Unified Compaction Strategy** (UCS). [C3][C12]
> - Trang tổng quan compaction khuyên dùng UCS cho phần lớn workload mới, nhưng chiến lược **mặc định của bảng vẫn là STCS**. [K1][C2]
> - ScyllaDB dùng cùng mô hình LSM và đọc được định dạng SSTable tương thích; khác biệt về cách chạy compaction và I/O thuộc bài WC-05.

---

## 2. Đường ghi trên một replica

![[Database-Mastery/assets/dbm-wc-02-duong-ghi-commitlog-memtable-flush.svg]]

### 2.1 Commit log

Commit log là nhật ký **chỉ nối đuôi** trên đĩa; khi khởi động, các mutation trong đó được phát lại vào memtable. Nó chia thành các segment kích thước `commitlog_segment_size`, mặc định **32 MiB**; một mutation tối đa bằng nửa segment (`max_mutation_size`). Tổng dung lượng bị chặn bởi `commitlog_total_space` (8192 MiB): vượt ngưỡng thì các bảng còn dữ liệu "bẩn" trong segment cũ nhất bị ép flush để giải phóng segment đó. [C3]

Thời điểm `fsync` do `commitlog_sync` quyết định [C3][C4]:

| Chế độ | Replica trả lời khi nào | Cửa sổ mất dữ liệu nếu máy sập |
|---|---|---|
| `periodic` (**mặc định**) | Ngay, không chờ fsync; fsync mỗi `commitlog_sync_period` = 10000 ms | Tới khoảng 10 giây ghi của **node đó** |
| `batch` | Sau khi fsync | Không |
| `group` | Sau fsync, gom theo cửa sổ `commitlog_sync_group_window` (dòng chú thích: 1000 ms) | Không |

So với PostgreSQL: `periodic` giống tinh thần `synchronous_commit = off`, nhưng cửa sổ mặc định dài hơn nhiều. Lý do thiết kế: Cassandra coi **nhiều replica** là nguồn độ bền chính. Một node mất 10 giây ghi sẽ được bù bằng hint, read repair hoặc repair từ các replica khác (WC-03). Cửa sổ này chỉ thành mất dữ liệu thật khi **đủ số replica cùng sập** trước khi fsync, ví dụ mất điện cả một datacenter.

Keyspace tạo với `durable_writes = false` bỏ qua commit log hoàn toàn; tài liệu cảnh báo tự chịu rủi ro. [C2]

### 2.2 Memtable

Memtable là cấu trúc đã sắp trong RAM, thường mỗi bảng có một memtable đang mở; nó nằm trên heap hoặc một phần ngoài heap tuỳ `memtable_allocation_type` (mặc định `heap_buffers`). [C3][C4] Vì ghi chỉ là một lần nối file và một lần chèn vào cấu trúc trong RAM, **chi phí ghi không phụ thuộc kích thước bảng**: đây là lợi thế cốt lõi của LSM so với B-tree phải tìm và sửa trang lá.

Flush xảy ra khi bộ nhớ memtable vượt ngưỡng dọn dẹp, khi commit log gần chạm giới hạn, hoặc khi gọi `nodetool flush` / `nodetool drain`. Nếu dữ liệu chờ flush vượt hạn mức (`memtable_heap_space`, `memtable_offheap_space`), **lệnh ghi bị chặn** cho tới khi một lần flush xong. [C3] Đây là cơ chế backpressure duy nhất ở tầng này: đĩa không theo kịp thì độ trễ ghi nhảy vọt chứ không tăng dần.

### 2.3 SSTable và các file thành phần

Mỗi lần flush sinh một SSTable, thực chất là một nhóm file cùng tiền tố [C3]:

| File | Chứa gì | Dùng ở bước đọc nào |
|---|---|---|
| `Data.db` | Dữ liệu: partition theo thứ tự token, hàng theo clustering | Bước cuối |
| `Index.db` | Partition key → vị trí trong `Data.db`; kèm row index cho partition rộng | Định vị partition |
| `Summary.db` | Mẫu của `Index.db`, mặc định mỗi 128 mục lấy một | Thu hẹp phạm vi tìm trong index |
| `Filter.db` | Bloom filter của các partition key | Loại SSTable không chứa key |
| `CompressionInfo.db` | Offset và độ dài các chunk nén | Tìm chunk cần giải nén |
| `Statistics.db` | Timestamp, tombstone, clustering min/max, TTL, trạng thái repair | Chọn/bỏ SSTable, quyết định compaction |
| `Digest.crc32`, `TOC.txt` | Checksum của `Data.db`; danh sách thành phần | Kiểm tra toàn vẹn |
| `Partitions.db`, `Rows.db` | (định dạng BTI) chỉ mục partition dạng trie và row index, **thay** `Index.db` | Định vị partition/hàng |

Nén mặc định là LZ4 với chunk 64 KB [C2], nên đọc một hàng nhỏ vẫn phải giải nén cả chunk chứa nó. Giảm kích thước chunk làm đọc điểm rẻ hơn nhưng tỷ lệ nén kém đi và offset map lớn lên.

---

## 3. Đường đọc: gộp nhiều nguồn

![[Database-Mastery/assets/dbm-wc-02-duong-doc-gop-sstable.svg]]

### 3.1 Các bước trên một SSTable

Với định dạng `big`, thứ tự cổ điển là [D1][K4]:

1. **Bloom filter** (RAM, ngoài heap): trả lời "chắc chắn không có" hoặc "có thể có". Không có âm tính giả, có dương tính giả.
2. **Key cache** (tuỳ chọn): nếu trúng, biết ngay offset của partition, nhảy tới bước 5.
3. **Partition summary** (RAM): thu hẹp về một đoạn của index.
4. **Partition index** (đĩa): offset chính xác của partition trong `Data.db`.
5. **Compression offset map** (RAM): chunk nén nào chứa offset đó.
6. **Data.db** (đĩa): đọc và giải nén chunk, dùng row index để tới lát cần đọc.

Row cache (tuỳ chọn, `row_cache_size` mặc định 0 tức tắt [C4]) đứng trước tất cả các bước này nếu bật. [D1]

### 3.2 Gộp

Kết quả từ memtable và từng SSTable được gộp bằng một phép **merge theo khoá đã sắp**: với mỗi cell lấy phiên bản có timestamp lớn nhất; một tombstone che mọi dữ liệu cũ hơn nó trong phạm vi của nó (cell, hàng, dải, hoặc cả partition). [K1] Trong hình, row tombstone ở `t=40` che cả `note` và `amount` cũ, nhưng `status = SHIPPED` ghi ở `t=50` vẫn sống.

Hai hệ quả:

- **Chi phí đọc ≈ số SSTable phải mở × chi phí một lần tra.** Đại lượng cần theo dõi là "SSTables per read", không phải kích thước bảng.
- **Tombstone làm đọc đắt hơn chứ không rẻ đi.** Để trả về "không có gì", replica vẫn phải đọc tombstone và mọi dữ liệu bị nó che để gộp.

### 3.3 Bloom filter: đổi RAM lấy I/O

`bloom_filter_fp_chance` là xác suất dương tính giả mục tiêu. Trang bloom filter ghi mặc định **0.1 cho bảng dùng LCS, 0.01 cho các bảng khác**; filter nằm ngoài heap; thay đổi chỉ có hiệu lực với SSTable **viết mới** (hoặc sau `nodetool upgradesstables -a`). [K4]

Lý thuyết cho filter tối ưu: số bit mỗi key = −ln(p) / (ln 2)². Tôi tính lại bằng Python trong sandbox:

| p | bit/key | số hàm băm tối ưu | RAM cho 1 tỷ partition key |
|---|---|---|---|
| 0.1 | 4,79 | 3,3 | 0,56 GiB |
| 0.01 | 9,59 | 6,6 | 1,12 GiB |
| 0.00075 | 14,98 | 10,4 | 1,74 GiB |

Bloom filter chỉ trả lời câu hỏi "partition này có trong SSTable không". Nó **không** giúp range scan, và không giúp khi một partition thật sự có mặt trong nhiều SSTable.

---

## 4. Tombstone và `gc_grace_seconds`

### 4.1 Vì sao xoá là ghi thêm

SSTable bất biến nên không thể xoá tại chỗ. Xoá được xử lý như **chèn một tombstone** có timestamp, đi qua đường ghi bình thường. [K2] Có nhiều cỡ tombstone ứng với định dạng ở WC-01: cell, hàng, dải clustering (range tombstone), cả partition. Dữ liệu có TTL khi hết hạn cũng trở thành tombstone và được xử lý như mọi tombstone khác. [K1][K2]

### 4.2 Điều kiện dọn tombstone

Một tombstone bị bỏ khi **đồng thời** [K1][K2]:

1. Nó già hơn `gc_grace_seconds` của bảng (mặc định 864000 giây = 10 ngày).
2. Đang có một **compaction** chạm tới nó. Hết hạn thôi chưa đủ: không compaction thì tombstone nằm nguyên.
3. Mọi SSTable chứa dữ liệu **cũ hơn** tombstone của cùng partition cũng nằm trong lần compaction đó. SSTable nào chỉ chứa dữ liệu mới hơn tombstone thì có thể bỏ qua.
4. Nếu bật `only_purge_repaired_tombstones`: dữ liệu đó đã được repair.

Điều kiện 3 là chỗ gây bất ngờ nhiều nhất: tombstone không thể bị bỏ chừng nào còn có khả năng một bản dữ liệu cũ hơn nó nằm ở SSTable **khác**, vì bỏ đi thì bản cũ đó lộ ra.

### 4.3 Vì sao phải chờ 10 ngày

`gc_grace_seconds` là thời gian cho các replica đang không trả lời kịp hồi phục và nhận được lệnh xoá. [K2] Nó phải lớn hơn chu kỳ repair của bạn (xem 7.1).

---

## 5. Compaction: bốn chiến lược

![[Database-Mastery/assets/dbm-wc-02-bon-chien-luoc-compaction.svg]]

Compaction gộp nhiều SSTable thành SSTable mới: với mỗi hàng gom mọi phiên bản, giữ giá trị mới nhất của từng cột theo timestamp, bỏ dữ liệu bị che và tombstone đủ điều kiện. Vì mỗi SSTable đã sắp theo partition key, phép gộp là đọc tuần tự, không I/O ngẫu nhiên. File cũ bị xoá sau khi các lần đọc đang dùng chúng kết thúc. [K1]

Ba đại lượng để so sánh:

- **Write amplification:** một byte dữ liệu bị viết lại bao nhiêu lần trong đời.
- **Read amplification:** một lần đọc phải mở bao nhiêu SSTable.
- **Space amplification:** đĩa dùng so với dữ liệu sống (bản cũ chưa gộp + chỗ tạm lúc compaction).

### 5.1 STCS — SizeTieredCompactionStrategy (mặc định)

SSTable được xếp vào các "xô" theo kích thước: một file vào xô nếu kích thước nằm trong khoảng `bucket_low` (0.5) đến `bucket_high` (1.5) lần trung bình của xô; file nhỏ hơn `min_sstable_size` (50 MB) chung một xô. Khi một xô có `min_threshold` = 4 file thì gộp, tối đa `max_threshold` = 32 file một lần. [K5]

- Write amp thấp: mỗi byte được viết lại khoảng một lần cho mỗi bậc kích thước, tức O(log₄ N).
- Read amp cao: các phiên bản của một hàng rải trên nhiều file không liên quan nhau. [K5]
- Space amp cao: gộp các file lớn nhất cần chỗ cho cả file cũ lẫn file mới cùng lúc; major compaction có thể vượt dung lượng đĩa, và tài liệu khuyên không chạy major compaction với STCS. [K5]
- Tombstone bị dọn **không dự đoán được**: file lớn có thể rất lâu mới gặp đủ bạn cùng cỡ. [K5]

### 5.2 LCS — LeveledCompactionStrategy

Flush vào L0 (các file có thể chồng lấn). Từ L1 trở lên, các SSTable trong cùng tầng **không chồng lấn**, nên một lần đọc chạm tối đa **một SSTable mỗi tầng**. Kích thước mục tiêu mỗi file `sstable_size_in_mb` = 160; mỗi tầng lớn gấp `fanout_size` = 10 lần tầng trước. [K6] Với mặc định đó, sức chứa các tầng là L1 ≈ 1,6 GiB, L2 ≈ 15,6 GiB, L3 ≈ 156 GiB, L4 ≈ 1,5 TiB (tôi tính: 160 MB × 10ᴸ).

- Read amp thấp và có chặn trên: số tầng + số file L0.
- Space amp thấp: chỉ cần khoảng 10% đĩa trống để chạy. [K6]
- Write amp cao: đẩy một file từ Lₙ xuống Lₙ₊₁ phải viết lại các file chồng lấn ở tầng dưới; gộp L0 → L1 gần như luôn kéo theo **toàn bộ L1**. [K6]
- Khi L0 dồn hơn 32 file, LCS chuyển sang chạy STCS ngay trong L0 để giảm số file. [K6]
- Một partition không bao giờ bị cắt đôi qua hai SSTable, nên partition khổng lồ tạo file vượt kích thước mục tiêu. [K6]

### 5.3 TWCS — TimeWindowCompactionStrategy

SSTable được gom theo **cửa sổ thời gian** dựa trên timestamp lớn nhất. Trong cửa sổ đang mở chạy STCS; khi cửa sổ đóng, các file của nó được gộp thành một file và **không bao giờ gộp lại nữa**. Mặc định cửa sổ 1 ngày (`compaction_window_unit: DAYS`, `compaction_window_size: 1`). Lợi ích chính: SSTable hết hạn toàn bộ (mọi dữ liệu quá TTL) bị **xoá nguyên file**, không cần viết lại. Khuyến nghị nhắm khoảng 20–30 cửa sổ tổng cộng, ví dụ TTL 90 ngày với cửa sổ 3 ngày. [K7]

TWCS chỉ đúng khi dữ liệu **gần như bất biến và đến theo thứ tự thời gian** (xem 7.5).

### 5.4 UCS — UnifiedCompactionStrategy (5.0)

UCS tổng quát hoá tiered và leveled bằng một tham số [K3]:

- SSTable được xếp tầng theo kích thước (tổng quát hơn: theo **mật độ** = kích thước chia cho phần dải token nó phủ). Tầng của file kích thước s: L = ⌊log_f(s / s_f)⌋ với s_f là kích thước flush điển hình, f là fanout.
- Một tầng kích hoạt compaction khi có **t** SSTable *chồng lấn nhau*.
- Tham số **W** (`scaling_parameters`) sinh ra f và t:

| W | f | t | Hành vi | Ký hiệu |
|---|---|---|---|---|
| < 0 | 2 − W | 2 | Leveled: write amp cao, read amp thấp | `L10` nghĩa là W = −8 |
| 0 | 2 | 2 | Trung gian | `N` |
| > 0 | 2 + W | f | Tiered: write amp thấp, read amp cao | `T4` nghĩa là W = 2 (**mặc định**) |

- **Sharding:** đầu ra được cắt tại các ranh giới token định trước (`base_shard_count` = 4, `target_sstable_size` = 1 GiB), nên các shard không chồng lấn có thể compaction **song song** và không sinh ra một file khổng lồ như STCS. [K3]
- W đổi được bất cứ lúc nào bằng `ALTER TABLE`; UCS chỉ compaction phần cần thiết để khớp cấu hình mới, không viết lại toàn bộ. Tương đương khi chuyển: từ STCS dùng `T4`, từ LCS dùng `L10`. [K3]

Ví dụ với `T4` và s_f = 0,5 GiB (tôi tính bằng công thức trên): file 1,9 GiB ở L0, 2 GiB ở L1, 8 GiB ở L2, 32 GiB ở L3.

### 5.5 Bảng so sánh

| | STCS | LCS | TWCS | UCS |
|---|---|---|---|---|
| Write amp | Thấp | Cao | Thấp | Theo W |
| Read amp | Cao | Thấp, có chặn | Thấp nếu truy vấn theo cửa sổ | Theo W |
| Space amp | Cao | Thấp (~10%) | Thấp | Thấp hơn STCS nhờ shard |
| Dọn tombstone | Khó đoán | Đều hơn | Xoá nguyên file hết hạn | Theo W |
| Hợp với | Ghi nặng, đọc ít | Đọc nặng, nhiều update | Chuỗi thời gian + TTL, bất biến | Phần lớn workload mới [K1] |

Tuỳ chọn chung đáng nhớ: `tombstone_threshold` = 0.2 và `tombstone_compaction_interval` = 86400 giây điều khiển việc **compaction một SSTable đơn lẻ** khi tỷ lệ tombstone ước tính của nó vượt ngưỡng; throughput compaction mặc định 64 MiB/s. [K1][C4]

---

## 6. Compaction và repair: hai tập SSTable

Incremental repair dùng **anticompaction** để tách dữ liệu thành SSTable *đã repair* và *chưa repair*; mỗi tập có một phiên bản strategy riêng và **không được gộp chéo**. Hệ quả ghi rõ trong tài liệu: nếu chạy repair một lần rồi thôi, các SSTable đã repair cũ có thể **chặn** việc dọn tombstone trong các SSTable chưa repair mới hơn. [K1] Đã dùng incremental repair thì phải dùng đều.

---

## 7. Những vấn đề hóc búa

### 7.1 Dữ liệu đã xoá sống lại

**Hiện tượng.** Một bản ghi bị xoá hai tuần trước xuất hiện lại, không ai ghi nó.

**Cơ chế, từng bước** [K2]:

```
RF = 3, replica A, B, C.  gc_grace_seconds = 10 ngày.

Ngày 0   DELETE k  (CL = QUORUM).  A, B ghi tombstone.  C đang chết → vẫn giữ bản cũ của k.
Ngày 0+  Hint cho C chỉ được giữ tối đa max_hint_window = 3 giờ. C chết lâu hơn → không còn hint.
Ngày 1…10  Không ai chạy repair. Không ai đọc k ở mức đủ để read repair chạm tới C.
Ngày 11  Compaction trên A và B: tombstone đã quá gc_grace → bị bỏ cùng dữ liệu nó che.
         Lúc này:  A = ∅,  B = ∅,  C = {k = bản cũ}
Ngày 12  Một lần đọc chạm C, hoặc repair chạy: bản cũ trên C trông như dữ liệu mà A, B "thiếu"
         → được chép sang A và B.  k sống lại trên cả ba.
```

**Vì sao hệ thống không tự chặn.** Sau khi tombstone bị bỏ, không còn bằng chứng nào cho thấy `k` từng bị xoá. "Không có" và "đã xoá" là không phân biệt được.

**Bất biến cần giữ.** Mọi tombstone phải tới **mọi** replica trước khi nó bị dọn ở bất kỳ replica nào. Cách duy nhất bảo đảm: chạy repair thành công cho mọi dải token **trong mỗi khoảng gc_grace_seconds**. `max_hint_window` mặc định 3 giờ [C4], nên hint không thay được repair.

**Phát hiện.** Theo dõi thời điểm repair thành công gần nhất của từng bảng/dải; cảnh báo khi vượt một nửa `gc_grace_seconds`.

**Xử lý.** (a) Lịch repair chặt hơn gc_grace. (b) Bật `only_purge_repaired_tombstones` để tombstone chỉ bị dọn sau khi dữ liệu đã repair, đổi lại tombstone tồn đọng nếu repair trễ. [K1] (c) Node chết lâu hơn gc_grace **không được** cho vào lại cụm như cũ: phải xoá dữ liệu và dựng lại như node mới ◇ (đây là khuyến nghị vận hành phổ biến; trang tài liệu tôi mở chỉ nói dữ liệu có thể xuất hiện lại [K1]).

### 7.2 Tombstone quá hạn mà vẫn không được dọn

**Hiện tượng.** `gc_grace_seconds` đã qua lâu, đĩa không giảm, số tombstone mỗi lần đọc vẫn cao.

**Nguyên nhân.** Điều kiện 3 ở mục 4.2. Với STCS, partition có thể nằm trong một file 200 GB chỉ được gộp khi có đủ 4 file cùng cỡ; tombstone nằm ở file nhỏ không thể bị bỏ vì dữ liệu cũ hơn vẫn ở file lớn kia. Trộn dữ liệu có TTL với không TTL, hoặc nhiều TTL khác nhau, cũng làm việc này khó vì partition trải trên nhiều SSTable không được gộp cùng nhau. [K1] Tập đã repair/chưa repair không gộp chéo là nguyên nhân thứ ba (mục 6).

**Hệ thống có gì.** Compaction một SSTable đơn lẻ theo `tombstone_threshold`: mỗi SSTable giữ histogram thời điểm hết hạn của tombstone; nếu tỷ lệ ước tính vượt 0.2, Cassandra kiểm tra xem có thật sự dọn được không (mức chồng lấn với SSTable khác) rồi mới chạy. `unchecked_tombstone_compaction` bỏ bước kiểm tra. [K1] Giới hạn: nếu SSTable chồng lấn với file chứa dữ liệu cũ hơn thì compaction đơn lẻ chạy xong vẫn không bỏ được gì.

**Phát hiện.** `sstableexpiredblockers` liệt kê SSTable lẽ ra xoá được và SSTable nào đang chặn [K1][K2]; `sstablemetadata` cho tỷ lệ tombstone ước tính ◇.

**Xử lý.** Chọn strategy khớp workload (LCS/UCS-leveled cho bảng nhiều xoá; TWCS cho TTL đồng nhất); không trộn TTL trong một bảng; với UCS hạ W.

### 7.3 Bảng "hàng đợi": đọc chậm dần dù dữ liệu sống rất ít

**Hiện tượng.** Bảng job: chèn job, xử lý xong thì xoá. Chỉ còn vài trăm hàng sống nhưng `SELECT … LIMIT 10` mất hàng giây rồi bắt đầu lỗi.

**Nguyên nhân.** Truy vấn đọc từ đầu partition theo thứ tự clustering. Các hàng đầu đều đã bị xoá, nhưng tombstone của chúng còn đó ít nhất 10 ngày. Để tìm 10 hàng sống, replica phải đi qua **toàn bộ** tombstone đứng trước và dữ liệu chúng che. Quá `tombstone_warn_threshold` = 1000 thì có cảnh báo; quá `tombstone_failure_threshold` = 100000 truy vấn bị huỷ. [C4]

**Vì sao PostgreSQL không bị y hệt.** PostgreSQL cũng có dead tuple, nhưng VACUUM dọn được ngay khi không transaction nào còn cần thấy chúng, tính bằng giây hay phút. Ở đây tombstone bị buộc sống 10 ngày vì lý do **phân tán** (7.1), không phải vì MVCC cục bộ.

**Xử lý.** Đổi mô hình: partition theo xô thời gian và đọc xô hiện tại (truy vấn không đi qua vùng đã xoá); hoặc dùng TTL + TWCS để cả file biến mất; hoặc truy vấn kèm cận dưới clustering (`ts > lần_đọc_trước`) để nhảy qua vùng tombstone bằng row index. Giảm `gc_grace_seconds` chỉ an toàn khi chu kỳ repair ngắn hơn giá trị mới. Hàng đợi thật nên ở một hệ thống hàng đợi.

### 7.4 LCS không theo kịp tốc độ ghi

**Hiện tượng.** Sau một đợt nạp dữ liệu lớn, độ trễ đọc tăng gấp nhiều lần và ở đó hàng giờ.

**Nguyên nhân.** L0 → L1 phải viết lại gần như toàn bộ L1 [K6], nên thông lượng compaction của LCS bị chặn bởi bước này. Khi flush nhanh hơn, L0 phình; quá 32 file LCS chạy STCS trong L0 [K6], tức tạm thời mất luôn bảo đảm "một SSTable mỗi tầng". Bootstrap node mới cũng dồn SSTable vào L0 theo cách tương tự. [K6]

**Phát hiện.** Số compaction đang chờ (`nodetool compactionstats`), số SSTable ở từng tầng (`nodetool tablestats`) ◇.

**Xử lý.** Tăng `compaction_throughput` (mặc định 64 MiB/s [C4]) và `concurrent_compactors` nếu đĩa còn dư; với workload ghi nặng thì LCS là lựa chọn sai [K6]; UCS cho phép đặt các tầng thấp kiểu tiered và tầng cao kiểu leveled vì `scaling_parameters` là một danh sách theo tầng [K3].

### 7.5 TWCS và dữ liệu đến sai thứ tự

**Hiện tượng.** Bảng chuỗi thời gian TTL 30 ngày, đĩa vẫn tăng; nhiều SSTable của tháng trước không bị xoá.

**Nguyên nhân.** TWCS xoá nguyên file chỉ khi **mọi** thứ trong file hết hạn và file không che dữ liệu ở file khác. Ghi dữ liệu cũ qua đường ghi thường (nạp bù, `USING TIMESTAMP`) khiến dữ liệu cũ và mới nằm chung memtable, chung SSTable, và chúng ở chung mãi. Read repair dữ liệu cũ cũng kéo nó vào memtable hiện tại với hậu quả tương tự. [K7] Một `DELETE` thủ công tạo tombstone ở cửa sổ hôm nay che dữ liệu ở cửa sổ cũ, làm hai file ràng buộc nhau.

**Xử lý.** Không dùng `USING TIMESTAMP` với TWCS; ưu tiên repair thường xuyên (streaming không trộn cửa sổ) hơn là dựa vào read repair [K7]; không `DELETE`/`UPDATE` trên bảng TWCS; `unsafe_aggressive_sstable_expiration` bỏ bước kiểm tra che lấp nhưng đúng như tên, có thể làm dữ liệu đã xoá sống lại. [K7]

### 7.6 Đĩa đầy vì chính compaction

**Hiện tượng.** Node 70% đĩa, compaction khởi động, đĩa chạm 100%.

**Nguyên nhân.** Compaction viết file mới **trước** khi xoá file cũ; file cũ chỉ bị xoá khi các lần đọc đang dùng nó kết thúc. [K1] Với STCS, lần gộp bậc cao nhất tạm cần chỗ bằng tổng các file tham gia. [K5]

**Xử lý.** Giữ dư đĩa theo strategy (STCS cần nhiều nhất; LCS khoảng 10% [K6]); UCS với shard làm mỗi lần compaction nhỏ đi [K3]; không chạy major compaction trên STCS. [K5]

---

## 8. Lab

> [!info] Trạng thái chạy
> **Đã chạy thật** (Python 3 trong sandbox, ngày 2026-12-23): các phép tính bit/key của bloom filter ở mục 3.3, sức chứa tầng LCS ở 5.2 và tầng UCS ở 5.4. Đây là tính toán từ công thức, không phải đo trên Cassandra.
> **Chưa chạy**: mọi lệnh Cassandra bên dưới. Sandbox không tải được Cassandra/ScyllaDB (máy chủ tải về và kho Maven bị chặn, không có Docker daemon). Kết quả ghi kèm là **kỳ vọng theo tài liệu**.

```bash
# Lab 1 — nhìn các file thành phần của một SSTable
cqlsh -e "CREATE KEYSPACE lab WITH replication={'class':'SimpleStrategy','replication_factor':1};
          CREATE TABLE lab.t (k int, c int, v text, PRIMARY KEY (k, c));
          INSERT INTO lab.t (k,c,v) VALUES (1,1,'a');"
nodetool flush lab t
ls /var/lib/cassandra/data/lab/t-*/        # kỳ vọng: *-Data.db *-Index.db *-Summary.db *-Filter.db
                                           #          *-CompressionInfo.db *-Statistics.db *-Digest.crc32 *-TOC.txt

# Lab 2 — xoá là ghi thêm
cqlsh -e "DELETE FROM lab.t WHERE k=1 AND c=1;"
nodetool flush lab t
ls /var/lib/cassandra/data/lab/t-*/*Data.db      # kỳ vọng: HAI file Data.db (dữ liệu + tombstone)
sstabledump <file thứ hai>                        # kỳ vọng: một hàng chỉ có deletion_info

# Lab 3 — tombstone không biến mất trước gc_grace
nodetool compact lab t ; sstabledump <file sau compaction>   # kỳ vọng: tombstone vẫn còn
cqlsh -e "ALTER TABLE lab.t WITH gc_grace_seconds = 0;"      # CHỈ ở máy thử một node
nodetool compact lab t ; sstabledump <file mới>              # kỳ vọng: không còn gì

# Lab 4 — cảnh báo tombstone khi đọc
for i in $(seq 1 2000); do echo "INSERT INTO lab.t (k,c,v) VALUES (2,$i,'x'); DELETE FROM lab.t WHERE k=2 AND c=$i;"; done | cqlsh
cqlsh -e "TRACING ON; SELECT * FROM lab.t WHERE k=2 LIMIT 1;"   # kỳ vọng: trace báo quét ~2000 tombstone,
                                                                 # log có cảnh báo vượt tombstone_warn_threshold
```

```python
# Phép tính đã chạy: bit mỗi key của bloom filter tối ưu
import math
for p in (0.1, 0.01, 0.00075):
    print(p, round(-math.log(p)/math.log(2)**2, 2))   # 4.79, 9.59, 14.98
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "Replica trả lời OK nghĩa là dữ liệu đã fsync?"
> Không với mặc định `periodic`: trả lời trước, fsync mỗi 10 giây. [C3][C4] Độ bền dựa vào việc nhiều replica cùng nhận lệnh ghi.

> [!question]- "DELETE giải phóng đĩa?"
> Ngược lại: nó ghi thêm một tombstone. Đĩa chỉ giảm sau khi compaction bỏ được cả tombstone lẫn dữ liệu bị che, sớm nhất sau `gc_grace_seconds`.

> [!question]- "Hết gc_grace là tombstone tự mất?"
> Không. Cần một compaction chạm tới nó **và** bao gồm mọi SSTable chứa dữ liệu cũ hơn của partition đó. [K2]

> [!question]- "Đặt gc_grace_seconds = 0 cho gọn?"
> Chỉ an toàn trên cụm một node hoặc bảng không bao giờ xoá/TTL. Trên cụm nhiều replica, đó là công thức cho dữ liệu sống lại (7.1).

> [!question]- "Major compaction định kỳ là bảo trì tốt?"
> Với STCS nó tạo một file khổng lồ khó gộp tiếp và cần rất nhiều đĩa tạm; tài liệu khuyên không làm. [K5]

> [!question]- "Bloom filter làm mọi lần đọc nhanh?"
> Nó chỉ loại SSTable **không chứa partition**. Partition có mặt ở 20 SSTable thì vẫn phải mở cả 20.

> [!question]- "UCS là mặc định từ 5.0?"
> Được khuyên dùng cho workload mới, nhưng mặc định của `CREATE TABLE` vẫn là STCS. [K1][C2]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. RF = 3, `commitlog_sync: periodic`. Ghi ở `QUORUM` thành công, 2 giây sau một replica mất điện. Lệnh ghi còn không?
> Còn. Replica mất điện có thể mất tới 10 giây ghi chưa fsync, nhưng ít nhất một replica khác trong quorum vẫn giữ. Dữ liệu sẽ được bù cho node kia qua hint/read repair/repair. Chỉ mất thật khi mọi replica đã nhận đều sập trước khi fsync.

> [!question]- Câu 2. Tombstone của partition P nằm ở SSTable S3 (đã 15 ngày). Dữ liệu cũ của P nằm ở S1 (file 300 GB, STCS). Compaction gộp S3 với S4, S5, S6. Tombstone có bị bỏ không?
> Không. S1 chứa dữ liệu cũ hơn tombstone của cùng partition và không tham gia compaction; bỏ tombstone sẽ làm dữ liệu ở S1 lộ ra.

> [!question]- Câu 3. LCS mặc định, dữ liệu 100 GiB. Trường hợp xấu nhất một lần đọc điểm mở bao nhiêu SSTable (L0 trống)?
> L1 1,6 GiB, L2 15,6 GiB, L3 156 GiB: dữ liệu nằm tới L3, nên tối đa 3 SSTable (một mỗi tầng), trước khi tính bloom filter loại bớt.

> [!question]- Câu 4. Vì sao `only_purge_repaired_tombstones` chặn được dữ liệu sống lại nhưng có thể làm đầy đĩa?
> Tombstone chỉ bị dọn khi dữ liệu đã repair, tức đã chắc chắn có mặt ở mọi replica. Nếu repair ngừng chạy, không tombstone nào được dọn nữa.

> [!question]- Câu 5. Bảng cảm biến TTL 7 ngày dùng TWCS cửa sổ 1 ngày. Một job nạp bù dữ liệu của 5 ngày trước bằng `INSERT … USING TIMESTAMP`. Hậu quả?
> Dữ liệu cũ nằm chung SSTable của cửa sổ hôm nay. SSTable đó chỉ hết hạn toàn bộ khi phần mới nhất của nó hết hạn; nếu job chạy đều, mọi cửa sổ đều bị trộn và lợi ích xoá nguyên file giảm mạnh.

> [!question]- Câu 6. UCS `T4` so với `L10`: nói về f và t?
> `T4`: W = 2, f = 4, t = 4 (gộp khi có 4 file chồng lấn, kiểu tiered). `L10`: W = −8, f = 10, t = 2 (gộp ngay khi có 2 file chồng lấn, mỗi tầng lớn gấp 10, kiểu leveled). [K3]

---

## 11. Checklist thực hành

- [ ] Biết `commitlog_sync` đang là gì và chấp nhận được cửa sổ mất dữ liệu khi nhiều replica cùng sập.
- [ ] Mỗi bảng có compaction strategy được chọn bằng lập luận write/read/space, không để mặc định vô thức.
- [ ] Repair hoàn tất cho mọi bảng trong mỗi khoảng `gc_grace_seconds`; có cảnh báo khi trễ.
- [ ] Không có bảng dùng như hàng đợi; không trộn TTL khác nhau trong một bảng TWCS.
- [ ] Theo dõi: SSTables per read, tombstone mỗi lần đọc, compaction đang chờ, đĩa trống so với nhu cầu của strategy.
- [ ] Node chết lâu hơn `gc_grace_seconds` có quy trình dựng lại, không tự động cho vào lại.
- [ ] Đã dùng incremental repair thì dùng đều.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] (định dạng hàng, cell, tombstone trong một partition)
- Hint, read repair, anti-entropy repair được trình bày ở bài WC-03 của track.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| 5.0.9 GA; 6.0 alpha | C1, C2 |
| Mặc định bảng: STCS, LZ4 chunk 64 KB, `gc_grace_seconds` 864000; `durable_writes` | C2 |
| Commit log: segment 32 MiB, `max_mutation_size`, `commitlog_total_space`, `periodic`/`batch`; memtable và điều kiện flush, chặn ghi khi vượt hạn mức; danh sách file thành phần SSTable; `big` và BTI | C3 |
| `commitlog_sync_period` 10000 ms, `commitlog_sync_group_window`, `memtable_allocation_type`, `row_cache_size` 0, `compaction_throughput` 64 MiB/s, ngưỡng tombstone 1000/100000, `max_hint_window` 3h | C4 |
| Tính năng mới 5.0 (trie memtable, trie SSTable, UCS) | C12 |
| Thứ tự các bước đường đọc trên một SSTable; vai trò row cache, key cache, summary, offset map | D1 (tài liệu Cassandra 3.x của DataStax) |
| Bloom filter: không xác nhận được "có"; mặc định 0.1 (LCS) / 0.01 (khác); ngoài heap; hiệu lực với SSTable mới | K4 |
| Cách compaction gộp; các loại compaction; khuyến nghị UCS; `tombstone_threshold`, `tombstone_compaction_interval`; TTL thành tombstone; SSTable hết hạn toàn bộ; tách repaired/unrepaired; compaction SSTable đơn lẻ | K1 |
| Tombstone là gì; điều kiện dọn; kịch bản zombie; `sstableexpiredblockers` | K2 |
| UCS: công thức tầng, W → f và t, ký hiệu T/L/N, mặc định T4, sharding và mặc định, đổi W, tương đương STCS/LCS | K3 |
| STCS: xô, `bucket_low`/`bucket_high`, `min_sstable_size`, ngưỡng 4/32, nhược điểm | K5 |
| LCS: 160 MB, fanout 10, không chồng lấn từ L1, L0 → L1 kéo cả L1, STCS trong L0 khi quá 32 file, ~10% đĩa, không cắt partition | K6 |
| TWCS: cửa sổ, mặc định 1 ngày, 20–30 cửa sổ, dữ liệu sai thứ tự và read repair, `unsafe_aggressive_sstable_expiration` | K7 |
| Bảng bit/key, sức chứa tầng LCS, ví dụ tầng UCS | Tôi tính bằng Python từ công thức, ngày 2026-12-23 |
| ◇ Node chết quá gc_grace phải dựng lại; tên lệnh/đầu ra `nodetool compactionstats`, `tablestats`, `sstablemetadata`; write amp của STCS là O(log N) | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — *Downloading Cassandra*: https://cassandra.apache.org/_/download.html
- **C2** — Cassandra 5.0 docs, *Data Definition (DDL)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/ddl.html
- **C3** — Cassandra 5.0 docs, *Storage Engine*: https://cassandra.apache.org/doc/latest/cassandra/architecture/storage-engine.html
- **C4** — `cassandra.yaml` nhánh `cassandra-5.0`: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/conf/cassandra.yaml
- **C12** — Cassandra 5.0 docs, *New features*: https://cassandra.apache.org/doc/latest/cassandra/new/index.html
- **K1** — *Compaction overview*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/overview.html
- **K2** — *Tombstones*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/tombstones.html
- **K3** — *Unified Compaction Strategy*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/ucs.html
- **K4** — *Bloom filters*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/bloom_filters.html
- **K5** — *STCS*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/stcs.html
- **K6** — *LCS*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/lcs.html
- **K7** — *TWCS*: https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/twcs.html
- **D1** — DataStax docs (Cassandra 3.x), *How is data read?*: https://docs.datastax.com/en/cassandra-oss/3.x/cassandra/dml/dmlAboutReads.html

> Lưu ý trung thực: (1) Mọi lệnh Cassandra trong lab **chưa chạy**; chỉ các phép tính Python là đã chạy. (2) **Mâu thuẫn giữa hai trang tài liệu chính thức:** trang DDL ghi mặc định `bloom_filter_fp_chance` là 0.00075, trang bloom filter ghi 0.01 (0.1 với LCS). Tôi chưa đối chiếu mã nguồn; hãy `DESCRIBE TABLE` trên cụm của bạn. (3) **Mâu thuẫn giữa tài liệu và phép tính:** trang bloom filter nói filter 0.01 tốn khoảng ba lần bộ nhớ của filter 0.1; công thức filter tối ưu cho tỷ lệ 9,59 / 4,79 = 2,0 lần. Có thể cài đặt của Cassandra làm tròn số bit/số hàm băm theo bảng riêng; tôi chưa kiểm. (4) Đường đọc 6 bước lấy từ tài liệu 3.x của DataStax và mô tả định dạng `big`; với BTI (5.0) các bước summary/index được thay bằng tra trie trong `Partitions.db`/`Rows.db` và tôi không mô tả chi tiết. (5) Trang storage engine 5.0 không nhắc chế độ `group` của commit log; tôi lấy nó từ `cassandra.yaml`. (6) Trang tombstones có một câu về hint và grace period mà tôi không diễn giải được chắc chắn nên không đưa vào bài. (7) Ngưỡng cụ thể của `memtable_heap_space` khi không đặt (dòng chú thích ghi 2048 MiB) và công thức `memtable_cleanup_threshold` không được nêu vì tôi chưa xác minh giá trị hiệu lực.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01 Wide-column: mô hình dữ liệu, partition key và clustering key]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03 Phân tán: token ring, tunable consistency và ba cơ chế sửa replica]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ]] · [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05 ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
