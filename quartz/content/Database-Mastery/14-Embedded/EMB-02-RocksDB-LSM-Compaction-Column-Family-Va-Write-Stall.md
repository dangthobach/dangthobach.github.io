---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, rocksdb, lsm-tree, compaction, column-family, write-stall, embedded, learning]
aliases: [RocksDB internals, LSM compaction, RocksDB write stall, column family]
---

# EMB-02 — RocksDB: LSM chi tiết, compaction, column family và write stall

> **Bài này dành cho ai?** Bạn biết B-tree của PostgreSQL và nghe rằng LSM "ghi nhanh". Bạn muốn biết cái giá nằm ở đâu, vì sao một hệ dùng RocksDB (kho state của stream processor, engine của distributed SQL) đột nhiên ngừng nhận ghi, và chỉnh gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Engine nhúng.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một `Put` đi qua những cấu trúc nào trước khi nằm yên ở level cuối?
> 2. Leveled, universal và FIFO đánh đổi ba loại amplification ra sao?
> 3. Column family chia sẻ gì, tách gì, và vì sao một CF ít ghi giữ được WAL cũ?
> 4. Ba điều kiện nào gây write stall?
> 5. Vì sao xoá nhiều làm đọc chậm đi?
> 6. `sync=false` mất gì khi tiến trình chết, và khi mất điện?

> [!summary] TL;DR
> 1. RocksDB là **thư viện key-value có thứ tự**: không SQL, không server.
> 2. Ghi: WAL + memtable; memtable đầy thì flush thành **SST bất biến** ở L0; compaction trộn dần xuống.
> 3. Mặc định là **leveled compaction** (thực chất lai tiered ở L0), 7 level, hệ số 10, `dynamic_level_bytes` bật.
> 4. Không compaction nào tối ưu cả ba: write, read, space amplification.
> 5. Column family dùng chung WAL, có memtable và SST riêng.
> 6. Việc nền không theo kịp thì RocksDB **chậm lại rồi dừng ghi**.
> 7. `WriteOptions.sync` mặc định `false`.

---

## 0. Ẩn dụ: hộp thư đến và kho hồ sơ đã sắp

Ghi vào B-tree giống cất từng hồ sơ vào đúng ngăn ngay lúc nhận. LSM giống nhận hồ sơ vào khay trên bàn, đầy khay thì sắp thứ tự rồi niêm phong thành tập, ban đêm nhân viên trộn các tập nhỏ thành tập lớn và bỏ bản cũ. Nhận rất nhanh; cái giá là chép đi chép lại, phải lục nhiều tập khi tìm, và nếu khâu trộn chậm thì bàn đầy, quầy phải ngừng nhận.

| Kho hồ sơ | RocksDB |
|---|---|
| Sổ ghi nhận ở cửa | WAL |
| Khay đang nhận | memtable |
| Tập niêm phong | SST file |
| Trộn tập | compaction |
| Phiếu "đã huỷ" | tombstone |
| Mục lục kho | MANIFEST |
| Quầy tạm ngừng | write stall |

---

## 1. Phiên bản và mặc định

> [!note] Kiểm tra ngày 2026-12-24
> Trang releases đánh dấu **11.8.1** là bản mới nhất (changelog đề ngày 2026-07-28). [R14] Mặc định dưới đây đọc từ header ở nhánh `main` [R9][R10]; bản bạn dùng, hoặc hệ nhúng RocksDB, có thể ghi đè.

| Tuỳ chọn | Mặc định |
|---|---|
| `write_buffer_size` | 64 MB |
| `max_write_buffer_number` | 2 |
| `level0_file_num_compaction_trigger` | 4 |
| `level0_slowdown_writes_trigger` / `stop` | 20 / 36 |
| `max_bytes_for_level_base` / `multiplier` | 256 MB / 10 |
| `target_file_size_base` | 64 MB |
| `num_levels` | 7 |
| `compaction_style` | level |
| `level_compaction_dynamic_level_bytes` | true |
| `soft` / `hard_pending_compaction_bytes_limit` | 64 GB / 256 GB |
| `max_background_jobs` | 2 |
| `wal_recovery_mode` | `kPointInTimeRecovery` |
| `atomic_flush` | false |

---

## 2. Đường ghi

![[Database-Mastery/assets/dbm-emb-02-duong-ghi-lsm.svg]]

### 2.1 WAL và memtable

Một lần ghi được nối vào **log file** rồi đưa vào **memtable** trong RAM (mặc định là skiplist; có lựa chọn vector và prefix-hash). Khi khởi động lại, WAL được phát lại để dựng memtable. [R6] Skiplist tự dựng: [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]].

Nhiều writer đồng thời được **group commit**: gộp thành một lần ghi WAL và một lần fsync, nhóm tối đa 1 MB, và RocksDB không cố trì hoãn để nhóm to hơn. [R5]

### 2.2 Flush và SST

Memtable đầy trở thành **immutable**, một luồng nền flush nó thành SST ở L0. Một file block-based gồm: các data block, rồi meta block (filter, index, dictionary nén, range deletion, properties), rồi metaindex block, và footer cỡ cố định ở cuối. [R11] Đọc bắt đầu từ footer để tìm index.

SST **bất biến**. Sửa một key nghĩa là ghi bản mới ở tầng cao hơn; xoá là ghi **tombstone**. Bản cũ chỉ biến mất khi compaction gặp nó và không snapshot nào còn cần. [R6]

### 2.3 MANIFEST: metadata cũng là một log

Tập file nào đang "sống" được ghi trong **MANIFEST**, một log các *version edit* (thêm file, xoá file, comparator…); file `CURRENT` trỏ tới MANIFEST hiện hành. Khi log quá lớn, RocksDB viết MANIFEST mới chứa snapshot trạng thái rồi đổi `CURRENT`. [R12] Nhờ đó một compaction thay N file bằng M file một cách nguyên tử đối với recovery.

---

## 3. Đường đọc

`Get` tìm theo thứ tự mới đến cũ: memtable, immutable memtable, các file L0 (chồng khoảng key nhau nên có thể phải xem nhiều file), rồi mỗi level từ L1 trở xuống tối đa một file, vì mỗi level đó là một **sorted run** phân mảnh theo khoảng key. [R2] ◇ cho thứ tự dò chính xác trong L0.

- **Bloom filter** loại file chắc chắn không chứa key; 10 bit mỗi key cho tỷ lệ dương giả khoảng 1%. Không giúp range scan thông thường. [R8] Với `prefix_extractor`, hash của prefix vào bloom để iterator bỏ qua file. [R6] Xem thêm [[concepts/probabilistic-data-structures]].
- **Block cache** giữ block đã giải nén (LRU mặc định theo trang tổng quan), còn page cache của OS giữ block nén; dùng cả hai có lý. [R6][R8]
- **Iterator** nhìn một view nhất quán và **giữ tham chiếu** tới file, nên file đã bị compaction thay thế chưa được xoá cho tới khi iterator đóng. [R6]

---

## 4. Compaction và ba loại amplification

Định nghĩa [R8]: **write amplification** = byte ghi xuống thiết bị / byte ứng dụng ghi; **read amplification** = số lần đọc đĩa mỗi truy vấn; **space amplification** = dung lượng trên đĩa / dữ liệu logic. Nền chung: [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]].

### 4.1 Leveled

L0 nhận file flush; từ L1 trở đi mỗi level là một sorted run, kích thước đích tăng theo cấp số. Khi số file L0 đạt trigger, thường **toàn bộ L0** được trộn vào level kế vì chúng chồng nhau. [R2]

Chọn level: mỗi level có **score** = kích thước / đích (L0: số file / trigger, hoặc tổng kích thước / base, lấy lớn hơn); score cao nhất làm trước. Chọn ít nhất một file ở Ln, trộn với phần chồng ở Ln+1. [R2] Mặc định chọn file theo `kMinOverlappingRatio`, nhằm giảm write amplification. [R9]

**Dynamic level bytes** (mặc định từ 8.4): tính đích **ngược từ level cuối** theo kích thước thật, level trên bằng level dưới chia 10; các level quá nhỏ để trống. Kết quả là khoảng 90% dữ liệu nằm ở level cuối [R2], tức phần "rác" tối đa chỉ cỡ một phần mười. Cách tính cũ với đích cố định có thể để level cuối đầy dở dang và space amplification cao.

Song song: `max_subcompactions > 1` chia nhỏ compaction L0→L1; **intra-L0** gộp các file L0 với nhau để giảm read amplification, đổi thêm khoảng một đơn vị write amplification. [R2]

**Ước lượng WA:** ví dụ trong tuning guide với hệ số 10, L1 cỡ L0: 1 (WAL hoặc flush) + 2 + 10 + 10 + 10 ≈ **33**. [R8] Đây là ví dụ tính, không phải hằng số; dữ liệu và kiểu ghi của bạn quyết định con số thật.

### 4.2 Universal (tiered) và FIFO

| Kiểu | Write amp | Read amp | Space amp | Hợp với |
|---|---|---|---|---|
| Leveled (mặc định, lai tiered) | cao | thấp | thấp | đa dụng |
| Universal / tiered | thấp | cao hơn | cao hơn | ghi rất nhiều |
| FIFO | rất thấp | cao | theo giới hạn | dữ liệu kiểu cache |

[R3] (cột FIFO về read/space là suy luận ◇). Universal trộn các run cỡ gần nhau; mặc định `size_ratio=1`, `min_merge_width=2`, `max_size_amplification_percent=200`. [R3] Trong lúc trộn toàn bộ, cần thêm đĩa trống cỡ dữ liệu đầu vào ◇. FIFO **xoá file cũ nhất**: đây là mất dữ liệu có chủ đích.

### 4.3 TTL, compaction filter, merge operator

- `ttl` đưa file quá cũ vào compaction để dữ liệu rác xuống tới đáy và bị loại, tốn thêm ghi. [R2]
- **Compaction filter** cho ứng dụng sửa hoặc bỏ key trong lúc compaction, ví dụ hết hạn. Nó chỉ chạy khi file được compaction, nên không phải đồng hồ chính xác. [R6]
- **Merge operator** ghi "ý định cộng dồn" và áp lười khi đọc hoặc compaction, tránh read-modify-write. [R6] Đổi lại, chuỗi merge dài làm đọc đắt ◇.

---

## 5. Column family

Mỗi cặp key-value thuộc đúng một CF; không chỉ định thì vào `default`. [R4]

| Chung | Riêng |
|---|---|
| WAL, MANIFEST | memtable, SST, `ColumnFamilyOptions` |
| `WriteBatch` nguyên tử xuyên CF | compaction style, compression, bloom |
| Iterator nhất quán xuyên CF (`NewIterators`) | tạo/xoá lúc đang chạy |

[R4]

Ba hệ quả hay bị bỏ qua:

1. **WAL chỉ xoá được khi mọi CF đã flush** phần dữ liệu nằm trong nó. Một CF ghi thưa giữ WAL cũ lại mãi; `max_total_wal_size` buộc flush CF cũ. [R4] Mặc định 0 nghĩa là giới hạn tính động: 4 × tổng (`write_buffer_size × max_write_buffer_number`). [R10]
2. Mở read-write phải liệt kê **đủ** mọi CF, nếu không trả `InvalidArgument`. [R4]
3. Nếu tắt WAL (`disableWAL`), tính nguyên tử xuyên CF sau crash cần `atomic_flush` ◇.

---

## 6. Độ bền

`WriteOptions.sync = false` (mặc định): WAL được ghi nhưng không fsync, người gọi không chờ đĩa; tài liệu nói thẳng là không crash safe. [R5]

| Cấu hình | Tiến trình chết | Máy mất điện |
|---|---|---|
| `sync=true` | giữ | giữ |
| `sync=false` | giữ (dữ liệu đã ở page cache) ◇ | mất phần chưa được OS ghi |
| `manual_wal_flush=true` | có thể mất phần còn trong buffer của RocksDB | mất |
| tắt WAL | mất phần chưa flush | mất phần chưa flush |

Hàng `manual_wal_flush`: tài liệu nói dữ liệu nằm trong bộ đệm RocksDB tới khi gọi `FlushWAL()` [R5]; hệ quả mất khi crash là suy luận. Khi phục hồi, `kPointInTimeRecovery` (mặc định) phát lại tới điểm nhất quán cuối trước lỗi trong WAL. [R7] ◇ cho diễn giải chi tiết từng chế độ.

Nhiều hệ dùng RocksDB bên dưới một Raft log: độ bền do log đồng thuận quyết định, và họ có thể tắt WAL của RocksDB ◇.

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — Write stall

![[Database-Mastery/assets/dbm-emb-02-write-stall.svg]]

**Hiện tượng.** p99 ghi nhảy từ micro giây lên hàng giây, theo chu kỳ.

**Cơ chế.** Ba điều kiện [R1]: (a) số memtable chờ flush đạt `max_write_buffer_number`; (b) số file L0 đạt ngưỡng slowdown/stop; (c) lượng compaction tồn đọng ước tính vượt soft/hard. Ngoài ra `WriteBufferManager` với `allow_stall` chặn khi vượt bộ nhớ. Điều kiện xét theo CF nhưng **chặn cả DB**. Khi làm chậm, tốc độ giảm về `delayed_write_rate`. [R1] Giá trị 0 nghĩa là lấy theo rate limiter, không có thì 16 MB/s. [R10]

**Đo.** File `LOG` có thông báo stall/stop và bảng thống kê compaction. [R1] `GetProperty("rocksdb.stats")`. [R8]

**Xử lý.** Nghẽn flush: tăng `max_background_jobs`, `max_write_buffer_number`. Nghẽn L0 hoặc nợ compaction: tăng job nền, `write_buffer_size`, `min_write_buffer_number_to_merge`. Ghi không gấp dùng low priority write. Đường nhạy độ trễ có thể đặt `no_slowdown` để nhận `Status::Incomplete` thay vì treo. [R1]

**Giới hạn.** Nâng ngưỡng stall lên rất cao chỉ hoãn: nợ compaction chuyển thành read và space amplification. Nếu tốc độ ghi vào nhân WA vượt băng thông đĩa thì không tham số nào cứu được.

### Vấn đề 2 — Tombstone làm đọc chậm

**Hiện tượng.** Dùng RocksDB làm hàng đợi: ghi đuôi, xoá đầu. `Seek` về đầu hàng đợi ngày càng chậm dù còn rất ít phần tử.

**Cơ chế.** Xoá chỉ thêm tombstone; iterator phải bước qua tất cả cho tới key sống đầu tiên. [R13]

**Xử lý** [R13]: ghi nhớ sequence đầu/cuối để không seek vào vùng đã xoá; luôn đặt `ReadOptions::iterate_upper_bound`; dùng `CompactOnDeletionCollector` để ưu tiên compaction vùng nhiều xoá. Xoá cả khoảng thì dùng `DeleteRange`, ghi một range tombstone thay vì N tombstone và thay cho vòng scan-rồi-xoá vốn không nguyên tử. [R15]

**Đo.** Perf context có bộ đếm số key xoá bị bỏ qua ◇.

So với PostgreSQL: cùng triệu chứng với bảng hàng đợi đầy dead tuple chờ VACUUM; khác là dọn rác ở đây gắn với compaction.

### Vấn đề 3 — Snapshot và iterator sống lâu giữ rác

**Hiện tượng.** Đĩa tăng dù dữ liệu logic không đổi.

**Cơ chế.** Compaction không xoá phiên bản mà snapshot còn thấy [R6]; iterator giữ cả file cũ [R6]. Snapshot không tồn tại qua restart [R6], nên "restart thì hết" là dấu hiệu nhận biết.

**Xử lý.** Đóng iterator/snapshot theo phạm vi (RocksJava: `try-with-resources` ◇, object native không do GC quản lý đáng tin cậy). Đo tuổi snapshot cũ nhất bằng property tương ứng ◇.

### Vấn đề 4 — Write amplification và tuổi thọ đĩa

**Hiện tượng.** Ứng dụng ghi 20 MB/s, `iostat` báo hàng trăm MB/s.

**Cơ chế.** Mỗi byte bị viết lại ở mỗi lần đi xuống một level. [R8]

**Đo.** Cột W-Amp trong compaction stats, hoặc tốc độ ghi đĩa chia tốc độ ghi ứng dụng. [R8]

**Xử lý.** Theo thứ tự: nén mạnh hơn ở level sâu; key/value gọn; universal compaction nếu chấp nhận space amplification [R3]; value lớn thì tách ra khỏi LSM (BlobDB) ◇. Lưu ý `bottommost_compression` mặc định tắt, `compression` mặc định LZ4 nếu được biên dịch kèm. [R10]

### Vấn đề 5 — Bộ nhớ vượt dự toán

**Hiện tượng.** Pod bị OOMKilled dù heap JVM ổn.

**Cơ chế.** RocksDB cấp phát native: memtable (mỗi CF tới `write_buffer_size × max_write_buffer_number`, tức 128 MB theo mặc định [R9][R10]), block cache, index và filter block, và file được iterator giữ. Số CF và số instance (ví dụ mỗi partition một instance) nhân lên tuyến tính.

**Xử lý.** Dùng chung một block cache và một `WriteBufferManager` giữa các instance; tính index/filter vào block cache ◇. Đặt trần container với biên rộng.

### Vấn đề 6 — CF ngủ giữ WAL, recovery lâu

**Hiện tượng.** Thư mục đầy file `.log`, khởi động lại mất nhiều phút.

**Cơ chế.** Xem mục 5: một CF metadata ghi vài byte mỗi giờ ghim WAL. [R4] Recovery phải phát lại toàn bộ.

**Xử lý.** Đặt `max_total_wal_size`, hoặc flush định kỳ mọi CF. [R4][R10]

---

## 8. Lab

> [!warning] Chưa chạy
> Sandbox của đợt viết này không có RocksDB và lệnh cài gói bị chặn, nên **toàn bộ lab dưới đây chưa chạy**; kết quả là kỳ vọng theo tài liệu. Tên API Java theo trí nhớ ◇.

```java
try (var opts = new Options().setCreateIfMissing(true)
         .setWriteBufferSize(4 << 20)
         .setLevel0FileNumCompactionTrigger(4)
         .setStatistics(new Statistics());
     var db = RocksDB.open(opts, "/tmp/lab-rocks");
     var wo = new WriteOptions().setSync(false)) {
    var rnd = new java.util.Random(1);
    byte[] val = new byte[512];
    for (int i = 0; i < 2_000_000; i++) {
        rnd.nextBytes(val);
        db.put(wo, String.format("k%09d", rnd.nextInt(1_000_000)).getBytes(), val);
    }
    System.out.println(db.getProperty("rocksdb.stats"));
}
```

Việc cần làm và kỳ vọng:
1. Đọc bảng compaction trong output: W-Amp > 1, phần lớn dữ liệu ở level cuối.
2. Đổi `sync=true`: thông lượng một luồng giảm mạnh; tăng số luồng thì hồi lại một phần nhờ group commit.
3. Đặt `level0_stop_writes_trigger` thấp và `max_background_jobs=1`, mở file `LOG` tìm dòng stall.
4. Xoá 90% key ở đầu khoảng rồi đo thời gian `seekToFirst()` trước và sau `compactRange()`.

Nếu dùng công cụ `db_bench` của dự án, chạy `fillrandom` rồi `stats` ◇.

---

## 9. Hiểu lầm thường gặp

> [!question]- "LSM ghi nhanh hơn B-tree ở mọi mặt"
> Ghi nhận nhanh và tuần tự, nhưng tổng byte ghi vẫn có thể lớn (ví dụ tính toán khoảng 33 lần). [R8]

> [!question]- "Delete giải phóng chỗ ngay"
> Không; thêm tombstone, chờ compaction. [R13]

> [!question]- "Bloom filter tăng tốc mọi truy vấn"
> Không giúp range scan thường. [R8]

> [!question]- "Column family như bảng, độc lập hoàn toàn"
> Chung WAL, stall chặn cả DB. [R4][R1]

> [!question]- "RocksDB mặc định bền"
> `sync=false`. [R5]

> [!question]- "Snapshot giống backup"
> Snapshot là view trong tiến trình, mất khi restart. [R6] Backup dùng checkpoint hoặc BackupEngine ◇.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. L0 có 36 file. Chuyện gì xảy ra với mặc định?
> Ghi dừng hẳn (stop trigger 36); từ 20 đã bị làm chậm.

> [!question]- Câu 2. Vì sao L0 đắt khi đọc hơn L1?
> File L0 chồng khoảng key nên có thể phải tra nhiều file; L1 là một sorted run, tối đa một file.

> [!question]- Câu 3. Thư mục có 40 GB WAL, ghi chính vào CF `events`, có CF `meta` hiếm ghi. Vì sao?
> Memtable của `meta` chưa flush nên mọi WAL chứa dữ liệu của nó chưa xoá được. Đặt `max_total_wal_size`.

> [!question]- Câu 4. Hàng đợi trên RocksDB: cách rẻ nhất để `Seek` nhanh lại?
> Seek từ offset đã xử lý, đặt upper bound, rồi mới tính đến deletion collector.

> [!question]- Câu 5. Ghi 50 MB/s, WA 20, đĩa ghi bền 600 MB/s. Ổn không?
> Cần khoảng 1000 MB/s: không. Sẽ stall; phải giảm WA hoặc tải.

---

## 11. Checklist

- [ ] Biết `sync`, `disableWAL` đang đặt gì và nguồn khôi phục khi mất dữ liệu cuối.
- [ ] Theo dõi số file L0, pending compaction bytes, số lần stall.
- [ ] Đo W-Amp thật; đĩa trống đủ cho compaction.
- [ ] Iterator và snapshot đều được đóng.
- [ ] Tính bộ nhớ native theo số CF × số instance.
- [ ] Đặt `max_total_wal_size` khi nhiều CF.
- [ ] Mẫu hàng đợi có upper bound.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Trong nhánh: [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite]] · [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB]]
- Nền: [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]] · [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format]] · [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|L1-08]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Điều kiện stall, `no_slowdown`, xử lý | R1 |
| Leveled, score, dynamic level bytes, subcompaction, intra-L0, TTL | R2 |
| Các kiểu compaction và mặc định universal | R3 |
| Column family | R4 |
| sync, group commit, manual WAL flush | R5 |
| Memtable, snapshot, iterator, merge, compaction filter, block cache | R6 |
| Chế độ WAL recovery | R7 |
| Amplification, bloom, ví dụ WA ≈ 33 | R8 |
| Mặc định | R9, R10 |
| Bố cục SST | R11 |
| MANIFEST | R12 |
| Tombstone và hàng đợi | R13 |
| Phiên bản | R14 |
| DeleteRange | R15 |

- **R1** https://github.com/facebook/rocksdb/wiki/Write-Stalls
- **R2** https://github.com/facebook/rocksdb/wiki/Leveled-Compaction
- **R3** https://github.com/facebook/rocksdb/wiki/Compaction
- **R4** https://github.com/facebook/rocksdb/wiki/Column-Families
- **R5** https://github.com/facebook/rocksdb/wiki/WAL-Performance
- **R6** https://github.com/facebook/rocksdb/wiki/RocksDB-Overview
- **R7** https://github.com/facebook/rocksdb/wiki/WAL-Recovery-Modes
- **R8** https://github.com/facebook/rocksdb/wiki/RocksDB-Tuning-Guide
- **R9** https://raw.githubusercontent.com/facebook/rocksdb/main/include/rocksdb/advanced_options.h
- **R10** https://raw.githubusercontent.com/facebook/rocksdb/main/include/rocksdb/options.h
- **R11** https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format
- **R12** https://github.com/facebook/rocksdb/wiki/MANIFEST
- **R13** https://github.com/facebook/rocksdb/wiki/Implement-Queue-Service-Using-RocksDB
- **R14** https://github.com/facebook/rocksdb/releases
- **R15** https://github.com/facebook/rocksdb/wiki/DeleteRange

> Lưu ý trung thực: (1) Không chạy lab nào. (2) `options.h` chỉ đọc được phần đầu; mặc định `sync` lấy từ wiki. (3) Wiki có thể trễ so với mã nguồn. (4) Các điểm ◇: thứ tự dò L0, cột FIFO, chi phí đĩa của universal, chuỗi merge, atomic_flush khi tắt WAL, bảng độ bền dòng process crash, perf context, BlobDB, WriteBufferManager dùng chung, API RocksJava, db_bench, checkpoint/BackupEngine.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite: định dạng file, B-tree, rollback journal, WAL và khoá]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau|KV-03 Redis: persistence chuyên sâu]] · [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
