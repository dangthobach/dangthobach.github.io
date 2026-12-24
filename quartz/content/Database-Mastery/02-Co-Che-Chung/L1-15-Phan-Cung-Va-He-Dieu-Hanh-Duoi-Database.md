---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, storage, ssd, nvme, fsync, o-direct, page-cache, filesystem, io-uring, durability, linux, postgresql, innodb, learning]
aliases: [fsync, fsyncgate, O_DIRECT, Page cache, Double buffering, Write amplification, FTL, io_uring, Phần cứng dưới database]
---

# L1-15 — Phần cứng và hệ điều hành dưới database

> **Bài này dành cho ai?** Bạn hiểu WAL và buffer pool ở mức database, nhưng coi `write()` và `fsync()` là hộp đen "ghi xuống đĩa". Bài này mở hộp đó: sáu tầng giữa database và vật liệu bền, mỗi tầng có thể giữ lại, sắp lại hoặc làm mất dữ liệu của bạn theo cách riêng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Nên đọc trước: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] và [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `write()` trả về thành công thì dữ liệu đang ở đâu? Còn `fsync()`?
> 2. `fsync`, `fdatasync`, `O_DSYNC`, `O_DIRECT` khác nhau thế nào, và vì sao `O_DIRECT` một mình không cho độ bền?
> 3. "fsyncgate" là gì, và vì sao cách sửa của PostgreSQL là tự sập (PANIC) thay vì thử lại?
> 4. Vì sao một `fsync` mất 50 micro-giây là tin xấu chứ không phải tin tốt?
> 5. Double buffering là gì, ai trả giá, và vì sao PostgreSQL vẫn chọn đọc ghi qua page cache?
> 6. Vì sao SSD ghi ngẫu nhiên nhanh mà database vẫn nên ghi tuần tự?

> [!summary] TL;DR (8 dòng)
> 1. Giữa database và vật liệu bền có **sáu tầng**: buffer pool, page cache, filesystem, block layer, cache của thiết bị, NAND hoặc đĩa từ.
> 2. `write()` chỉ đưa dữ liệu tới **page cache**. `fsync()` yêu cầu đẩy tới vật liệu bền, **nếu** mọi tầng dưới thi hành thật.
> 3. `O_DIRECT` bỏ qua page cache nhưng **không** bảo đảm bền; muốn bền phải kèm `O_DSYNC`/`O_SYNC` hoặc `fsync`.
> 4. Sau một `fsync` lỗi, Linux có thể đánh dấu page là sạch và **quên lỗi**; gọi lại `fsync` có thể báo thành công dù dữ liệu đã mất. PostgreSQL từ đó PANIC và phục hồi từ WAL.
> 5. **Double buffering:** engine đọc ghi qua page cache giữ mỗi page ở hai nơi. Đổi lại được readahead và cache của kernel miễn phí.
> 6. **HDD** phạt đọc ghi ngẫu nhiên bằng cơ khí. **SSD** không ghi đè được: FTL ghi chỗ mới, garbage collection chép lại trang sống, sinh *write amplification*.
> 7. Filesystem journaling (ext4 `data=ordered`) bảo vệ **metadata của filesystem**, không bảo vệ tính nhất quán của nội dung file database.
> 8. `io_uring` và AIO không làm đĩa nhanh hơn; chúng giảm số system call và cho phép xếp hàng nhiều I/O cùng lúc.

---

## 0. Ẩn dụ: gửi một công văn

Bạn (database) viết xong công văn và đưa cho văn thư tầng mình (page cache). Văn thư nói "đã nhận". Công văn còn đi qua phòng hành chính (filesystem), xe chuyển thư (block layer), bàn tiếp nhận của kho lưu trữ (cache thiết bị), rồi mới vào két (vật liệu bền).

| Chuyện công văn | Hệ thống |
|---|---|
| Văn thư nói "đã nhận" | `write()` trả về |
| Bạn yêu cầu "mang ngay vào két và báo lại" | `fsync()` |
| Bàn tiếp nhận ký sổ khi công văn còn trên bàn | Cache ghi của ổ báo xong trước khi dữ liệu bền |
| Xe làm rơi công văn, lần sau hỏi lại thì được trả lời "không còn gì tồn đọng" | `fsync` lỗi, gọi lại thì thành công |
| Tự mang công văn thẳng tới kho, không qua văn thư | `O_DIRECT` |
| Kho không sửa hồ sơ cũ, chỉ nhận bản mới rồi định kỳ dọn | SSD: FTL và garbage collection |

---

## 1. Sáu tầng của một lần ghi

![[Database-Mastery/assets/dbm-l1-15-sau-tang-mot-lan-ghi.svg]]

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Tài liệu PostgreSQL "current" là bản **19**; lab chạy PostgreSQL **16.16** trên Linux kernel **6.18**, ext4, đĩa ảo virtio. Trang man của Linux đọc từ man7.org; tài liệu ext4 và sysctl từ docs.kernel.org; MySQL theo Reference Manual **8.4**.

Tài liệu PostgreSQL mô tả cùng chuỗi này: dữ liệu đi qua cache của hệ điều hành, cache của bộ điều khiển đĩa (thường gặp trên card RAID), rồi cache của chính ổ đĩa. Cache *write-through* đẩy ngay xuống ổ; cache *write-back* trì hoãn và mất nội dung khi mất điện. [P7]

| Tầng | Mất dữ liệu khi | Ai kiểm soát |
|---|---|---|
| 1. Buffer pool | Tiến trình database chết | Database (WAL bảo vệ) |
| 2. Page cache | Kernel sập, mất điện | Kernel; database thúc bằng `fsync` |
| 3. Filesystem | File mới chưa có mục thư mục bền; metadata chưa commit | Journal; `fsync` cả thư mục |
| 4. Block layer, RAID controller | Cache controller không có pin | Phần cứng |
| 5. Cache của thiết bị | Mất điện, nếu ổ không tự bảo vệ được | Lệnh flush; firmware |
| 6. Vật liệu bền | Hỏng vật lý | Checksum, replica, backup |

---

## 2. HDD, SSD và NVMe

### 2.1 HDD: chi phí là cơ khí

Một lần đọc ngẫu nhiên trên đĩa từ phải chờ đầu từ dịch tới rãnh (seek) rồi chờ đĩa quay tới đúng sector. Đĩa 7200 vòng/phút quay một vòng mất 60/7200 = 8,33 ms, tức chờ quay trung bình 4,17 ms, chưa tính seek. Hệ quả: nếu seek mất vài ms tới khoảng 10 ms, một luồng đơn chỉ được cỡ 70–150 thao tác ngẫu nhiên mỗi giây (ước lượng của tôi ◇), trong khi đọc tuần tự chạy theo tốc độ truyền của đĩa. Toàn bộ thiết kế cổ điển của database (WAL ghi nối đuôi, B-tree fan-out lớn để giảm số lần seek, readahead, sort-merge) sinh ra để né chi phí này.

### 2.2 SSD: không ghi đè được

![[Database-Mastery/assets/dbm-l1-15-ssd-ftl-write-amplification.svg]]

Flash có ba ràng buộc vật lý [F7]:

1. Ô nhớ phải được **xoá** trước khi ghi lại.
2. Ghi theo **trang** (thường 4–8 kB), nhưng xoá theo **khối** gồm nhiều trang.
3. Mỗi khối chỉ chịu được số lần xoá hữu hạn, nên phải rải đều (*wear leveling*).

Vì thế ổ không ghi đè tại chỗ. **Flash translation layer (FTL)** giữ một bản đồ từ địa chỉ logic (LBA) sang trang vật lý; ghi lại một LBA nghĩa là ghi vào trang trống khác rồi sửa bản đồ, trang cũ thành *stale*. **Garbage collection** chọn một khối có nhiều trang stale, chép các trang còn sống sang khối đã xoá sẵn, rồi xoá khối cũ. Những lần chép đó là ghi flash mà host không yêu cầu. [F7]

**Write amplification (WA)** = lượng ghi vào flash ÷ lượng ghi host yêu cầu; không nén thì không nhỏ hơn 1. [F7] Các yếu tố:

| Làm giảm WA | Làm tăng WA |
|---|---|
| Ghi tuần tự (cả khối stale cùng lúc) | Ghi ngẫu nhiên, nhất là ghi nhỏ rải rác |
| Over-provisioning: dung lượng vật lý dư ra so với dung lượng host thấy | Ổ gần đầy |
| TRIM/UNMAP: host báo LBA nào không còn dùng, GC khỏi chép | Không TRIM: GC chép cả dữ liệu host đã xoá |

Nguồn [F7] cho biết nhà sản xuất thường dành sẵn 0%, 7%, 14% hoặc 28% dung lượng làm over-provisioning tĩnh.

Database cũng có write amplification của riêng nó, **nhân** với WA của ổ: PostgreSQL ghi ảnh page vào WAL rồi ghi page; InnoDB ghi redo, doublewrite rồi page; LSM-tree ghi lại dữ liệu qua từng tầng compaction. Một `UPDATE` 100 byte có thể thành hàng chục kB ghi flash.

### 2.3 NVMe và kích thước khối

NVMe là giao thức nối thẳng SSD qua PCIe với nhiều hàng đợi song song (đặc tả cho phép tới 65 535 hàng đợi I/O [NV]); nó thay đổi độ trễ và độ song song, không thay đổi ba ràng buộc của flash.

Thiết bị công bố hai kích thước: khối **logic** (đơn vị địa chỉ) và khối **vật lý** (đơn vị ghi thật). Máy lab báo logic 512, vật lý 4096. Một page 8 kB của PostgreSQL là hai khối vật lý, một page 16 kB của InnoDB là bốn: nguồn gốc của torn page. Tài liệu MySQL khuyên chọn kích thước page gần với kích thước khối của thiết bị để giảm lượng dữ liệu không đổi bị ghi lại. [M10]

---

## 3. Bốn cách đưa dữ liệu xuống đĩa

| Lời gọi | Bảo đảm khi trả về | Nguồn |
|---|---|---|
| `write()` thường | Dữ liệu ở page cache. Chưa có gì bền. | |
| `fsync(fd)` | Mọi dữ liệu đã sửa **và** metadata của file được đẩy tới thiết bị, kể cả ghi xuyên hoặc flush cache đĩa nếu có; chặn tới khi thiết bị báo xong | [F2] |
| `fdatasync(fd)` | Như `fsync` nhưng bỏ metadata không cần cho việc đọc lại (thời điểm sửa đổi); **vẫn** đẩy metadata khi kích thước file đổi | [F2] |
| `open(O_DSYNC)` | Mỗi `write` tương đương `write` + `fdatasync` | [F3] |
| `open(O_SYNC)` | Mỗi `write` tương đương `write` + `fsync` | [F3] |
| `open(O_DIRECT)` | I/O đi thẳng giữa buffer người dùng và thiết bị, **cố gắng** đồng bộ nhưng không bảo đảm dữ liệu và metadata đã được ghi; muốn bảo đảm phải kèm `O_SYNC` | [F3] |

Ba chi tiết hay bị bỏ sót:

- **`fsync` một file không bảo đảm mục thư mục chứa nó đã bền.** File vừa tạo cần thêm `fsync` trên file descriptor của thư mục. [F2] Database tạo file mới (segment WAL, file quan hệ) phải làm đúng điều này.
- **`O_DIRECT` có ràng buộc căn lề.** Địa chỉ buffer, độ dài và offset phải là bội của kích thước khối logic (từ Linux 2.6; trước đó là khối filesystem); sai thì lỗi `EINVAL` hoặc lặng lẽ quay về buffered I/O. Không nên trộn `O_DIRECT` với I/O thường trên cùng file. [F3]
- **`fdatasync` chỉ rẻ hơn khi file không đổi kích thước.** Lab 2 đo: ghi đè + sync khoảng 50–60 µs, nối dài file + sync khoảng 210–230 µs. Đó là lý do PostgreSQL cấp phát sẵn và tái dùng segment WAL (`wal_init_zero`, `wal_recycle` mặc định bật). [P6]

**Ai dùng gì:**

| | File dữ liệu | Log |
|---|---|---|
| PostgreSQL | Buffered `write()`, `fsync` lúc checkpoint. `debug_io_direct` tồn tại nhưng tài liệu ghi rõ hiện làm giảm hiệu năng và chỉ dành cho nhà phát triển thử nghiệm. [P10] | `wal_sync_method`, mặc định trên Linux là `fdatasync`; các lựa chọn `open_datasync`/`open_sync` đồng bộ ngay trong `write`. [P6][P8] |
| InnoDB | `innodb_flush_method`; với `O_DIRECT`, file dữ liệu bỏ qua page cache. Ở 8.4, nếu không đặt và hệ điều hành hỗ trợ, mặc định là `O_DIRECT`; `innodb_use_fdatasync` (mặc định bật) dùng `fdatasync` thay `fsync`. [M10][HA] | File redo riêng |

---

## 4. Page cache và double buffering

Kernel giữ nội dung file trong RAM (page cache). Ghi làm page thành *dirty*; các luồng flusher ghi chúng ra sau. Bốn tham số điều khiển [F5]:

| Tham số | Ý nghĩa | Giá trị trên máy lab |
|---|---|---|
| `vm.dirty_background_ratio` | Tỷ lệ bộ nhớ khả dụng bị bẩn tới mức flusher nền **bắt đầu** ghi | 10 |
| `vm.dirty_ratio` | Trần lượng dữ liệu bẩn; tiến trình đang ghi bị **hãm** (cho ngủ) để không vượt, và việc hãm bắt đầu sớm hơn, từ khoảng trung bình của hai tỷ lệ [WB] | 20 |
| `vm.dirty_expire_centisecs` | Dữ liệu bẩn lâu hơn mức này đủ điều kiện bị ghi ra | 3000 (30 giây) |
| `vm.dirty_writeback_centisecs` | Chu kỳ thức dậy của flusher | 500 (5 giây) |

**Double buffering.** Engine đọc ghi qua page cache có hai bản của cùng một page: một trong buffer pool, một trong page cache. Lab 3 đo trực tiếp: bảng 512 page 8 kB sau một lần quét nằm đủ trong `shared_buffers` **và** đủ 1024 trang 4 kB trong page cache.

| | Buffered I/O (PostgreSQL) | Direct I/O (InnoDB với `O_DIRECT`, Oracle ◇) |
|---|---|---|
| Bộ nhớ | Một page có thể chiếm RAM hai lần | Một lần |
| Readahead | Kernel làm hộ | Engine tự làm |
| Sau khi restart database | Page cache còn ấm: đọc lại không tốn I/O đĩa (Lab 3) | Lạnh hoàn toàn |
| Kiểm soát thời điểm ghi | Kernel quyết định; có thể dồn thành bão ghi | Engine quyết định |
| Chi phí mỗi lần đọc trượt | System call + chép 8 kB | I/O thật |
| Cỡ buffer pool hợp lý | Một phần RAM, phần còn lại cho page cache | Phần lớn RAM |

Không có lựa chọn "đúng": đây là đánh đổi giữa việc tự làm mọi thứ (kiểm soát tốt, nhiều mã) và dựa vào kernel (ít mã, ít kiểm soát). PostgreSQL 18 thêm hệ thống asynchronous I/O và `io_method` [P5], là nền cho hướng direct I/O về sau, nhưng tới bản 19 direct I/O vẫn là tuỳ chọn thử nghiệm. [P10]

---

## 5. Filesystem journaling

Journal của filesystem bảo vệ **cấu trúc của filesystem** (inode, bảng cấp phát), không biết gì về page hay transaction của database. Ba chế độ của ext4 [F4]:

| `data=` | Cái gì vào journal | Sau crash |
|---|---|---|
| `journal` | Cả dữ liệu lẫn metadata, ghi hai lần. Tắt delayed allocation và `O_DIRECT`. Tài liệu ghi là đã lỗi thời, dự kiến gỡ. | Nhất quán cả nội dung |
| `ordered` (mặc định) | Chỉ metadata; nhưng khối dữ liệu được ép ra đĩa **trước** khi metadata liên quan commit | File không trỏ tới khối rác |
| `writeback` | Chỉ metadata, không giữ thứ tự | File ghi ngay trước crash có thể chứa dữ liệu cũ |

Các tuỳ chọn liên quan [F4]: `commit=` tuổi tối đa của một transaction journal, mặc định 5 giây; `barrier` mặc định bật, ép thứ tự ghi trên đĩa của các lần commit journal để cache ghi dễ bay hơi của ổ vẫn an toàn, đổi lấy một phần hiệu năng; `delalloc` mặc định bật, hoãn cấp phát khối tới ngay trước khi ghi.

Điểm cần nhớ: database **không** dựa vào journal của filesystem cho dữ liệu của mình. Nó có WAL riêng và tự gọi `fsync`. Chạy database trên `data=journal` là trả tiền ghi hai lần cho một bảo đảm đã có.

---

## 6. io_uring và asynchronous I/O

Với I/O đồng bộ, mỗi yêu cầu là một system call và luồng gọi bị chặn. Để có nhiều I/O đang bay cùng lúc phải có nhiều luồng hoặc tiến trình.

`io_uring` dùng **hai vòng đệm chia sẻ** giữa user space và kernel [F6]: ứng dụng đặt các *submission queue entry* (opcode, file descriptor, offset, buffer, độ dài, một nhãn `user_data`) vào đuôi hàng gửi; kernel đặt kết quả vào hàng hoàn tất, mỗi yêu cầu một bản ghi mang lại nhãn đó; thứ tự hoàn tất có thể khác thứ tự gửi. Một lần `io_uring_enter` gửi được nhiều yêu cầu; có chế độ một luồng kernel tự thăm dò hàng gửi, bỏ luôn system call.

Thứ được cải thiện là **chi phí mỗi yêu cầu** và **độ sâu hàng đợi**, không phải tốc độ thiết bị. Lợi rõ nhất ở thiết bị nhanh (nơi system call chiếm tỷ trọng đáng kể) và ở mẫu đọc nhiều khối độc lập (bitmap heap scan, vacuum, phục hồi).

| Hệ | Cách làm | Nguồn |
|---|---|---|
| PostgreSQL 18+ | `io_method = worker` (mặc định: các tiến trình I/O riêng), `io_uring` (cần bản dựng có liburing), hoặc `sync` | [P4][P5] |
| InnoDB | Native AIO của Linux cho readahead và ghi page, bật mặc định qua `innodb_use_native_aio`; nền tảng khác dùng luồng I/O mô phỏng | [M10] |

---

## 7. Những vấn đề hóc búa

### 7.1 fsyncgate: `fsync` lỗi, thử lại thì "thành công"

**Hiện tượng.** Năm 2018, cộng đồng PostgreSQL phát hiện một giả định của checkpointer là sai: nó coi một `fsync` thành công nghĩa là toàn bộ dữ liệu của file đã ở trên đĩa, và khi `fsync` lỗi thì thử lại ở checkpoint sau. [F1]

**Nguyên nhân ở mức cơ chế.** Khi kernel Linux ghi một page bẩn ra thiết bị và gặp lỗi (đứt đường truyền, thin-provisioning hết chỗ…), page bị **đánh dấu sạch** và lỗi được ghi nhận để báo cho lần `fsync` kế tiếp. Lần `fsync` thứ hai không còn gì bẩn để ghi và không còn lỗi để báo, nên trả về thành công. Dữ liệu chưa từng tới đĩa. Database tin rằng checkpoint đã xong và **cắt bỏ WAL** tương ứng: lúc này không còn bản sao nào. Diễn biến theo phiên bản kernel [F1]:

| Kernel | Hành vi |
|---|---|
| Trước 4.13 | Lỗi có thể mất theo nhiều cách; buffer bị đánh dấu sạch sau lỗi |
| 4.13, 4.15 | Cơ chế báo lỗi mới (`errseq_t`), nhưng `fsync` chỉ báo lỗi xảy ra **sau** khi file được mở: đóng rồi mở lại file (việc PostgreSQL làm thường xuyên) có thể che lỗi |
| 4.14, 4.16 trở đi | Lỗi đầu tiên tới được ít nhất một người gọi kể cả sau khi mở lại; nhưng mỗi lỗi chỉ báo **một lần**, buffer vẫn bị bỏ, nên thử lại không an toàn; lỗi có thể bị quên nếu inode bị đẩy khỏi cache |

Trang man hiện hành xác nhận phần đã sửa: từ Linux 4.13, lỗi write-back được báo cho mọi file descriptor có thể đã ghi dữ liệu gây lỗi. [F2] Các hệ khác cũng không đồng nhất: FreeBSD giữ buffer ở trạng thái bẩn nên thử lại vẫn lỗi; NetBSD và macOS huỷ buffer nên `fsync` sau có thể thành công dù mất dữ liệu. [F1]

**Cách xử lý và giới hạn còn lại.** PostgreSQL 12 đổi sang **PANIC** khi `fsync` lỗi, backpatch về tới 9.4. [F1] Tham số `data_sync_retry` mặc định `off`: lỗi flush file dữ liệu làm server sập, rồi phục hồi từ WAL, vì đó là bản duy nhất chắc chắn còn nguyên. [P9] MySQL/InnoDB và WiredTiger có thay đổi tương tự. [F1] Giới hạn: trang wiki ghi rõ việc đóng và mở lại file vẫn có thể che lỗi, và bảo đảm của PostgreSQL còn phụ thuộc hành vi của kernel. [F1]

**Cách phát hiện.** Lỗi I/O trong log kernel (`dmesg`) là tín hiệu sớm nhất; trong log PostgreSQL là dòng PANIC kèm `could not fsync file`. [SY]

**Thực tế.** Không bật `data_sync_retry` trên Linux. Theo dõi lỗi I/O ở tầng kernel và tầng thiết bị, không chỉ ở tầng database. Với thin-provisioned storage, cảnh báo dung lượng ở tầng storage, vì "hết chỗ" xuất hiện dưới dạng lỗi ghi trễ.

### 7.2 `fsync` nhanh bất thường: tầng dưới không thi hành

**Hiện tượng (Lab 1, chạy thật).** `pg_test_fsync` báo 15 000–26 000 lần đồng bộ mỗi giây, tức 40–65 µs mỗi lần, trên một thiết bị mà kernel coi là đĩa quay.

**Nguyên nhân.** Cấu hình máy lab đọc được: filesystem mount với `nobarrier`; thiết bị báo `write_cache = write back` và `fua = 0`. Tức là có cache ghi trễ, nhưng filesystem được dặn **không gửi lệnh flush**. `fsync` vì thế chỉ chờ dữ liệu tới cache của thiết bị (tầng 5 trong hình) rồi trả về.

**Giới hạn của mọi phần mềm.** Tài liệu PostgreSQL nói thẳng: hệ điều hành không thể tự bảo đảm dữ liệu đã tới nơi bền; nhiều ổ dân dụng có cache ghi trễ dễ bay hơi, nhiều SSD mặc định không tôn trọng lệnh flush; với bộ điều khiển có pin, việc flush lại xoá mất lợi ích của pin. [P7]

**Cách đo.** `pg_test_fsync` và so với loại thiết bị (các ngưỡng sau là ước lượng kinh nghiệm ◇): đĩa quay không có cache được bảo vệ không thể vượt số vòng quay mỗi giây (khoảng 120 với 7200 vòng/phút); SSD doanh nghiệp có tụ bảo vệ cho hàng chục nghìn; SSD dân dụng thi hành flush thật thường chỉ vài trăm tới vài nghìn. Con số cao hơn hẳn mức của loại thiết bị là dấu hiệu flush không được thi hành. Kiểm thêm `mount | grep barrier` và `/sys/block/<dev>/queue/write_cache`. Phép thử dứt khoát là rút điện thật với công cụ kiểu `diskchecker.pl` mà tài liệu PostgreSQL nhắc. [P7]

**Thực tế.** Môi trường ảo hoá và container thường thừa hưởng thiết lập của host; trên cloud, độ bền của volume là cam kết của nhà cung cấp chứ không quan sát được từ trong máy ảo. Đừng dùng số đo độ trễ commit ở môi trường như máy lab này để dự đoán production.

### 7.3 Bão writeback: checkpoint xong mà `fsync` treo nhiều giây

**Hiện tượng.** p99 tăng vọt theo chu kỳ; `iostat` cho thấy thiết bị bão hoà dù database chỉ đang gọi `fsync`.

**Nguyên nhân.** Checkpoint `write()` hàng GB vào page cache. Kernel chưa ghi vì chưa chạm `dirty_background_ratio` (tính theo phần trăm bộ nhớ khả dụng: máy 256 GB RAM thì 10% là hơn 25 GB dữ liệu bẩn). Tới lúc `fsync`, tất cả phải ra đĩa cùng lúc. Khi lượng bẩn vượt khoảng giữa `dirty_background_ratio` và `dirty_ratio`, mọi tiến trình đang tạo dữ liệu bẩn, kể cả backend ghi WAL, bị cho ngủ từng đợt ngắn, càng gần `dirty_ratio` càng chậm. [WB] (Tài liệu sysctl diễn đạt là tiến trình "tự ghi ra" [F5]; mã kernel hiện tại để luồng flusher ghi và hãm tiến trình tạo dữ liệu bẩn.)

**Cách hệ thống xử lý.** PostgreSQL thúc kernel ghi sớm theo từng phần: `checkpoint_flush_after` (256 kB trên Linux), `bgwriter_flush_after` (512 kB), `backend_flush_after` (0, tức tắt). [P6][P4] InnoDB có `innodb_fsync_threshold` với cùng ý tưởng. [M10]

**Thực tế.** Trên máy nhiều RAM, đặt `vm.dirty_background_bytes` và `vm.dirty_bytes` theo số byte tuyệt đối thay cho tỷ lệ (hai dạng loại trừ nhau [F5]) để lượng bẩn tối đa tương xứng với tốc độ thiết bị.

### 7.4 Double buffering và bài toán chia RAM

**Hiện tượng.** Tăng `shared_buffers` từ 25% lên 75% RAM, hiệu năng không tăng hoặc giảm.

**Nguyên nhân.** RAM thêm cho buffer pool lấy từ page cache. Page nóng vốn đã ở buffer pool; page ấm trước đây được page cache phục vụ bằng một lần chép bộ nhớ, giờ có thể phải đọc đĩa. Ngược lại, mỗi page có mặt ở cả hai nơi là lãng phí thuần.

**Đo (Lab 3).** Sau khi restart riêng PostgreSQL, quét lại bảng vẫn báo `shared read=512` nhưng thời gian I/O chỉ vài mili-giây: page đến từ page cache, không từ đĩa. `EXPLAIN (BUFFERS)` không phân biệt được hai trường hợp; phải bật `track_io_timing` và nhìn thời gian.

**Thực tế.** Với engine buffered, chọn kích thước buffer pool theo working set (bài về thay trang của series), và coi page cache là tầng cache thứ hai chứ không phải bộ nhớ lãng phí. Với engine direct I/O, buffer pool phải lớn vì không có tầng thứ hai.

### 7.5 File mới, `rename` và thứ tự bền

**Hiện tượng.** Sau mất điện, một file cấu hình hoặc file trạng thái có độ dài 0, hoặc file tồn tại nhưng thư mục không thấy nó.

**Nguyên nhân.** `fsync` file không bền hoá mục thư mục [F2]; và với delayed allocation, khối dữ liệu của file mới có thể chưa được cấp phát khi metadata đã commit. ext4 có `auto_da_alloc` (mặc định bật) nhận ra mẫu "thay file bằng rename" và "thay bằng truncate" để ép cấp phát, giảm trường hợp file độ dài 0. [F4]

**Quy trình đúng cho "thay file nguyên tử"** (hàm `durable_rename` của PostgreSQL làm đúng chuỗi này, và còn `fsync` file đích cũ nếu có [FD]): ghi file tạm → `fsync` file tạm → `rename` đè lên file đích → `fsync` thư mục. Bỏ bước nào thì mất bảo đảm tương ứng. PostgreSQL có bước đồng bộ lại toàn bộ thư mục dữ liệu trước khi phục hồi (`recovery_init_sync_method`, mặc định `fsync` từng file; `syncfs` nhanh hơn trên Linux nhưng trên kernel trước 5.8 có thể không báo lỗi I/O). [P9]

### 7.6 Ghi ngẫu nhiên trên SSD: nhanh lúc đầu, chậm dần

**Hiện tượng.** Benchmark trên SSD mới cho con số đẹp; vài tuần sau ở production độ trễ ghi cao hơn và dao động.

**Nguyên nhân.** Ổ mới còn nhiều khối trống nên GC chưa phải làm gì. Khi ổ đầy dần, GC phải chép nhiều trang sống cho mỗi khối giải phóng, WA tăng, và GC tranh băng thông với ghi của host. Không có TRIM, ổ còn chép cả dữ liệu mà filesystem đã xoá. [F7]

**Đo.** WA thật đọc được từ bộ đếm SMART (lượng ghi của host và lượng ghi vào flash) [F7]; phía database, tính tỷ lệ byte ghi xuống thiết bị trên byte dữ liệu logic thay đổi.

**Thực tế.** Bật TRIM (máy lab mount với `discard`; tài liệu MySQL khuyên bảo đảm TRIM được bật [M10]); không dùng ổ quá đầy; benchmark trên ổ đã được ghi đầy ít nhất một lượt ◇; tắt các tối ưu dành cho đĩa quay (ví dụ `innodb_flush_neighbors`, mặc định đã tắt [M10]).

---

## 8. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật, trên một môi trường **không** đại diện cho production
> Chạy ngày 2026-12-23: Linux 6.18, ext4 trên `/dev/vda` (virtio, máy ảo), PostgreSQL 16.16, Python 3. Môi trường này mount `nobarrier`, nên mọi con số độ trễ đồng bộ **thấp hơn** phần cứng thật. Lab về fsyncgate (cần thiết bị giả lỗi kiểu dm-error) **chưa chạy**.

### Lab 1 — Thiết bị của bạn nói gì về chính nó

```bash
for f in rotational logical_block_size physical_block_size write_cache fua scheduler read_ahead_kb; do
  printf '%-22s %s\n' $f "$(cat /sys/block/vda/queue/$f)"; done
mount | grep ' / '
pg_test_fsync -s 1
```

Kết quả: `rotational 1`, `logical_block_size 512`, `physical_block_size 4096`, `write_cache write back`, `fua 0`, scheduler `mq-deadline`, `read_ahead_kb 128`; mount `ext4 (rw,relatime,discard,nobarrier,…)`. `pg_test_fsync` với một lần ghi 8 kB: `open_datasync` 21 838 ops/s, `fdatasync` 15 264, `fsync` 19 465, `open_sync` 26 089.

Chú ý `rotational = 1` trên một đĩa ảo: thuộc tính thiết bị trong máy ảo không phản ánh phần cứng thật bên dưới.

### Lab 2 — Chi phí của từng cách ghi

Script Python ghi 8 kB nhiều lần bằng `os.pwrite`, đo trung bình mỗi lần:

| Cách ghi | µs mỗi lần |
|---|---|
| Ghi đè, buffered, không sync | 2,8 |
| Ghi đè + `fdatasync` | 62,6 |
| Ghi đè + `fsync` | 51,6 |
| Ghi đè, `O_DSYNC` | 43,3 |
| Ghi đè, `O_DIRECT` | 61,6 |
| Ghi đè, `O_DIRECT \| O_DSYNC` | 104,8 |
| Nối dài file + `fdatasync` | 208,4 |
| Nối dài file + `fsync` | 228,5 |

Ghi `O_DIRECT` với buffer 1000 byte không căn lề trả `[Errno 22] Invalid argument`. Hai điều đọc được: buffered không sync rẻ hơn mọi cách khác khoảng 20 lần vì chỉ là chép bộ nhớ; nối dài file đắt gấp khoảng 4 lần ghi đè vì kéo theo metadata. Chênh lệch nhỏ giữa `fsync` và `fdatasync` ở đây nằm trong nhiễu.

### Lab 3 — Double buffering nhìn thấy được

```bash
psql -c "CREATE TABLE small AS SELECT g id, md5(g::text) pad FROM generate_series(1,60000) g; VACUUM small; CHECKPOINT;"
pg_ctl stop; sync; echo 1 > /proc/sys/vm/drop_caches     # cần root
python3 mincore.py $PGDATA/<relfilepath>     # 0/1024 trang 4 kB trong page cache
pg_ctl start
psql -c "SET track_io_timing=on" -c "EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM small"
#   Buffers: shared read=512     I/O Timings: shared read=4.402
psql -c "SELECT count(*) FROM pg_buffercache WHERE relfilenode = pg_relation_filenode('small')"   # 512
python3 mincore.py $PGDATA/<relfilepath>     # 1024/1024
pg_ctl restart                               # chỉ restart database, page cache còn ấm
psql ... EXPLAIN ...                         #   Buffers: shared read=512   I/O Timings: 6.4 ms
```

`mincore.py` là script nhỏ gọi `mmap` + `mincore(2)` để đếm số trang của file đang nằm trong page cache. Bảng 4 MB chiếm 4 MB trong `shared_buffers` và 4 MB trong page cache.

### Lab 4 — Tuần tự và ngẫu nhiên, lạnh và ấm

File 200 MB, đọc 25 600 khối 8 kB bằng `pread`, xoá page cache trước mỗi lượt lạnh:

| Mẫu đọc | Thời gian |
|---|---|
| Tuần tự, lạnh | 0,212 s |
| Ngẫu nhiên, lạnh | 1,309 s |
| Ngẫu nhiên, ấm (đã trong page cache) | 0,096 s |

Trên đĩa ảo nhanh, ngẫu nhiên lạnh vẫn chậm hơn tuần tự khoảng 6 lần: readahead của kernel (`read_ahead_kb = 128`) gom các lần đọc tuần tự, còn mỗi lần đọc ngẫu nhiên là một yêu cầu riêng. Trên đĩa quay thật khoảng cách này lớn hơn nhiều ◇.

---

## 9. Hiểu lầm thường gặp

> [!question]- "`write()` trả về là dữ liệu đã trên đĩa?"
> Dữ liệu ở page cache. Với thiết lập trên máy lab, nó có thể nằm đó tới 30 giây (`dirty_expire_centisecs`) trước khi kernel tự ghi.

> [!question]- "`O_DIRECT` là ghi bền?"
> `O_DIRECT` bỏ qua page cache nhưng không bảo đảm dữ liệu và metadata đã được ghi; phải kèm `O_SYNC`/`O_DSYNC` hoặc gọi `fsync`. [F3]

> [!question]- "`fsync` lỗi thì gọi lại?"
> Trên Linux, page đã bị đánh dấu sạch và lỗi chỉ báo một lần; lần gọi lại có thể thành công dù dữ liệu đã mất. Cách an toàn là coi mọi thứ từ checkpoint trước là không đáng tin và phục hồi từ log. [F1][P9]

> [!question]- "Filesystem có journal thì database không sợ mất điện?"
> Journal giữ cho filesystem nhất quán. Nội dung file của database nhất quán nhờ WAL và `fsync` của chính database.

> [!question]- "SSD thì đọc ghi ngẫu nhiên hay tuần tự như nhau?"
> SSD bỏ chi phí seek, nhưng ghi ngẫu nhiên làm tăng write amplification và việc của garbage collection, còn đọc tuần tự vẫn hưởng readahead và gom yêu cầu.

> [!question]- "io_uring làm đĩa nhanh hơn?"
> Nó giảm chi phí system call và cho phép nhiều I/O đang bay từ một luồng. Thiết bị vẫn nhanh như cũ.

> [!question]- "Page cache là RAM lãng phí, nên cấp hết cho buffer pool?"
> Với engine buffered, page cache là tầng cache thứ hai và là thứ giữ dữ liệu ấm qua một lần restart database.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Database gọi `write()` 8 kB vào WAL rồi `fdatasync()`. Liệt kê các tầng dữ liệu đã đi qua khi `fdatasync` trả về, giả sử mọi tầng trung thực.
> Page cache → filesystem (cập nhật metadata nếu kích thước file đổi) → block layer → cache thiết bị → lệnh flush đẩy tới vật liệu bền.

> [!question]- Câu 2. Vì sao PostgreSQL không thể "ghi lại các page đó từ shared_buffers" sau khi `fsync` lỗi?
> Lúc `fsync` lỗi, các page đó có thể đã bị đuổi khỏi buffer pool vì chúng được coi là sạch sau `write()`. Bản duy nhất chắc chắn còn là WAL từ vị trí redo của checkpoint trước, nên phải phục hồi từ đó.

> [!question]- Câu 3. Máy 128 GB RAM, `dirty_ratio = 20`, `dirty_background_ratio = 10`. Tối đa bao nhiêu dữ liệu bẩn có thể tích trước khi tiến trình ghi bị chặn?
> Tính trên bộ nhớ khả dụng, trần là cỡ 20 GB; flusher nền bắt đầu ở cỡ 10 GB và tiến trình ghi bắt đầu bị hãm từ cỡ 15 GB [WB]. Nếu thiết bị ghi 500 MB/s, xả 10 GB mất 20 giây.

> [!question]- Câu 4. Một SSD có WA = 3. Database sinh 1,5 GB WAL và ghi 2 GB page cho mỗi 1 GB dữ liệu logic thay đổi. Flash chịu bao nhiêu?
> (1,5 + 2) × 3 = 10,5 GB ghi flash cho 1 GB thay đổi logic. Hai tầng khuếch đại nhân với nhau.

> [!question]- Câu 5. Vì sao `fdatasync` trên file WAL đã cấp phát sẵn rẻ hơn trên file đang nối dài?
> File không đổi kích thước thì không có metadata bắt buộc phải bền, chỉ cần đẩy khối dữ liệu. Nối dài file đổi kích thước và cấp phát khối, kéo theo commit journal.

> [!question]- Câu 6. `EXPLAIN (BUFFERS)` báo `shared read=10000` nhưng truy vấn chỉ mất 15 ms. Kết luận?
> Các page đến từ page cache của kernel, không từ thiết bị. Đọc ngẫu nhiên 10 000 lần từ thiết bị hầu như không thể xong trong 15 ms (1,5 µs mỗi page). Riêng đọc tuần tự 80 MB trên NVMe rất nhanh có thể đạt cỡ đó, nên xác nhận thêm bằng `iostat`.

---

## 11. Checklist thực hành

- [ ] Biết loại thiết bị thật bên dưới (không tin `rotational` trong máy ảo) và có ổ được bảo vệ khi mất điện hay không.
- [ ] `pg_test_fsync` (hoặc công cụ tương đương) cho con số hợp lý với loại thiết bị đó.
- [ ] Filesystem không mount `nobarrier` trừ khi cache ghi được bảo vệ bằng pin hoặc tụ.
- [ ] `data_sync_retry = off`; có cảnh báo lỗi I/O từ log kernel.
- [ ] `vm.dirty_*` được đặt có chủ đích trên máy nhiều RAM.
- [ ] TRIM hoạt động; ổ không đầy quá mức.
- [ ] `track_io_timing` bật để phân biệt đọc từ page cache và đọc từ thiết bị.
- [ ] Mọi mã tự viết kiểu "ghi file rồi rename" đều `fsync` cả file lẫn thư mục.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng tầng L1: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Giả định sai của checkpointer; hành vi theo phiên bản kernel; PANIC từ PostgreSQL 12 và backpatch; hành vi FreeBSD, NetBSD, macOS; thay đổi tương tự ở InnoDB và WiredTiger; giới hạn còn lại | F1 |
| Bảo đảm của `fsync`; `fdatasync` bỏ metadata nào; cần `fsync` thư mục; từ 4.13 lỗi write-back báo cho mọi descriptor | F2 |
| `O_DIRECT` không bảo đảm ghi, cần `O_SYNC`; ràng buộc căn lề và lịch sử; không trộn với I/O thường; định nghĩa `O_DSYNC` và `O_SYNC` | F3 |
| Ba chế độ `data=` của ext4; `barrier`; `commit` 5 giây; `delalloc`; `auto_da_alloc` | F4 |
| Ý nghĩa `dirty_background_ratio`, `dirty_ratio`, `dirty_expire_centisecs`, `dirty_writeback_centisecs`; dạng `*_bytes` loại trừ dạng tỷ lệ; `drop_caches` | F5 |
| Thiết kế io_uring: hai vòng đệm chia sẻ, SQE/CQE, `io_uring_enter`, thăm dò hàng gửi | F6 |
| Định nghĩa write amplification; xoá trước khi ghi, trang và khối; garbage collection; over-provisioning và các mức thường gặp; TRIM; wear leveling; FTL; đọc WA từ SMART | F7 |
| Chuỗi cache OS → controller → ổ; write-through và write-back; SSD không tôn trọng flush; OS không thể tự bảo đảm; `diskchecker.pl` | P7 |
| `wal_sync_method` và mặc định Linux; `wal_init_zero`, `wal_recycle`; `checkpoint_flush_after` | P6, P8 |
| `bgwriter_flush_after`, `backend_flush_after`, `io_method` | P4 |
| `data_sync_retry` và lý do PANIC; `recovery_init_sync_method` | P9 |
| `debug_io_direct`: giá trị, cảnh báo giảm hiệu năng, chỉ cho thử nghiệm | P10 |
| PostgreSQL 18 thêm asynchronous I/O | P5 |
| `innodb_use_fdatasync`; `innodb_fsync_threshold`; native AIO; `innodb_flush_neighbors` tắt mặc định; chọn page size gần khối thiết bị; bật TRIM; `O_DIRECT` cho file dữ liệu | M10 |
| Mọi số liệu ở mục 8, và cấu hình `nobarrier` / `write back` / `fua 0` ở 7.2 | Tôi chạy trực tiếp ngày 2026-12-23 |
| Giới hạn hàng đợi của NVMe | NV |
| Mặc định `O_DIRECT` và `innodb_use_fdatasync` ở MySQL 8.4 | HA |
| Cách kernel hãm tiến trình ghi | WB |
| `durable_rename`; thông báo `could not fsync file` | FD, SY |
| ◇ Số IOPS và seek của HDD; Oracle dùng direct I/O; ngưỡng `fsync` hợp lý theo loại thiết bị; khoảng cách tuần tự/ngẫu nhiên trên đĩa quay; khuyến nghị benchmark trên ổ đã ghi đầy | Ước lượng hoặc kiến thức nền, **chưa đối chiếu nguồn** |

### Danh mục nguồn

- **F1** — PostgreSQL wiki, *Fsync Errors*: https://wiki.postgresql.org/wiki/Fsync_Errors (trang này dẫn tới bài LWN *PostgreSQL's fsync() surprise*, https://lwn.net/Articles/752063/, và bài báo Rebello et al., *Can Applications Recover from fsync Failures?*, USENIX ATC 2020; tôi **không** mở hai tài liệu đó)
- **F2** — Linux man-pages, `fsync(2)`: https://man7.org/linux/man-pages/man2/fsync.2.html
- **F3** — Linux man-pages, `open(2)`: https://man7.org/linux/man-pages/man2/open.2.html
- **F4** — Linux kernel docs, *ext4 General Information*: https://docs.kernel.org/admin-guide/ext4.html
- **F5** — Linux kernel docs, *Documentation for /proc/sys/vm/*: https://docs.kernel.org/admin-guide/sysctl/vm.html
- **F6** — Linux man-pages, `io_uring(7)`: https://man7.org/linux/man-pages/man7/io_uring.7.html
- **F7** — Wikipedia, *Write amplification*: https://en.wikipedia.org/wiki/Write_amplification
- **P4** — PostgreSQL docs, *Resource Consumption*: https://www.postgresql.org/docs/current/runtime-config-resource.html
- **P5** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/18/release-18.html
- **P6** — PostgreSQL docs, *Write Ahead Log* (tham số): https://www.postgresql.org/docs/current/runtime-config-wal.html
- **P7** — PostgreSQL docs, *Reliability*: https://www.postgresql.org/docs/current/wal-reliability.html
- **P8** — PostgreSQL docs, *WAL Configuration*: https://www.postgresql.org/docs/current/wal-configuration.html
- **P9** — PostgreSQL docs, *Error Handling*: https://www.postgresql.org/docs/current/runtime-config-error-handling.html
- **P10** — PostgreSQL docs, *Developer Options*: https://www.postgresql.org/docs/current/runtime-config-developer.html
- **M10** — MySQL 8.4, *Optimizing InnoDB Disk I/O*: https://dev.mysql.com/doc/refman/8.4/en/optimizing-innodb-diskio.html
- **HA** — MySQL source `ha_innodb.cc` (nhánh 8.4): https://raw.githubusercontent.com/mysql/mysql-server/8.4/storage/innobase/handler/ha_innodb.cc
- **WB** — Linux source `mm/page-writeback.c`: https://raw.githubusercontent.com/torvalds/linux/master/mm/page-writeback.c
- **FD** — PostgreSQL source `fd.c` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/file/fd.c
- **SY** — PostgreSQL source `sync.c` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/sync/sync.c
- **NV** — NVM Express Base Specification 1.4, mục 1.4: https://nvmexpress.org/wp-content/uploads/NVM-Express-1_4-2019.06.10-Ratified.pdf

> Lưu ý trung thực: (1) Môi trường lab là máy ảo mount `nobarrier`; mọi con số đồng bộ ở mục 8 thấp hơn phần cứng thật và chỉ có giá trị so sánh tương đối trong cùng môi trường. (2) Tôi **không tái hiện** được fsyncgate; mục 7.1 dựa hoàn toàn vào [F1], [F2], [P9]. (3) Trang man `fsync(2)` hiện hành không mô tả số phận của page bẩn sau một `fsync` lỗi; chi tiết "đánh dấu sạch" lấy từ wiki PostgreSQL [F1]. (4) Trang sysctl của kernel không nêu giá trị mặc định cho các tham số `dirty_*`; các số 10/20/3000/500 là giá trị đọc trên máy lab, không phải "mặc định của Linux". (5) Mặc định của `innodb_flush_method` lấy từ mã nguồn nhánh 8.4 [HA], không phải từ trang tài liệu M10. (6) Phần SSD dựa trên một bài Wikipedia, không phải đặc tả của nhà sản xuất; kích thước khối xoá cụ thể không được nêu. (7) Chênh lệch `fsync`/`fdatasync` và thời gian I/O 4,4 ms so với 6,4 ms ở Lab 3 nằm trong nhiễu của máy ảo; đừng suy diễn từ chúng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan|L1-14 Giao dịch phân tán]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16 Nén và mã hoá dữ liệu trong database]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi|L1-01 Page, slotted page, buffer pool và đường đi của một lần đọc/ghi]] · [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16 Nén và mã hoá dữ liệu trong database]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
