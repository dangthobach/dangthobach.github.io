---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, redis, valkey, key-value, operations, memory, fragmentation, jemalloc, eviction, lru, lfu, big-key, hot-key, slowlog, latency, expire, learning]
aliases: [Redis vận hành, Redis memory fragmentation, Redis active defrag, Redis eviction LRU LFU, Redis big key hot key, Redis slowlog latency monitor, Redis client output buffer, Redis expire storm]
---

# KV-06 — Redis: vận hành, bộ nhớ, eviction và độ trễ

> **Bài này dành cho ai?** Bạn chịu trách nhiệm cho một Redis đang chạy thật: RAM cứ tăng dù đã xoá key, p99 thỉnh thoảng nhảy vọt, có lúc client bị ngắt không rõ lý do. Bài này đi qua từng hiện tượng theo cùng một trình tự: nó trông thế nào, cơ chế nào sinh ra nó, đo bằng gì, và làm gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài trước: [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia]]. Tổng quan: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Xoá 90% key mà RSS gần như không giảm: bộ nhớ đó đang ở đâu, và con số nào trong `INFO memory` nói lên điều đó?
> 2. Vì sao `mem_fragmentation_ratio` bằng 8 trên một instance rỗng lại không có nghĩa gì?
> 3. Redis chọn key để loại như thế nào khi chỉ có 24 bit thông tin cho mỗi key?
> 4. `DEL` một sorted set 2 triệu phần tử mất bao lâu, và `UNLINK` khác ở đâu?
> 5. Một subscriber chậm làm RAM của server tăng thế nào, và ai ngắt nó?
> 6. Hai triệu key cùng hết hạn một lúc: chúng biến mất khỏi RAM trong bao lâu, và luồng chính trả giá gì?

> [!summary] TL;DR (8 dòng)
> 1. Có **bốn con số bộ nhớ**: `used_memory` (Redis xin), `allocator_active` (trang jemalloc đang dùng dở), `allocator_resident`, `used_memory_rss` (kernel thấy). Fragmentation là khoảng cách giữa chúng.
> 2. Xoá rải rác để lại các trang gần rỗng mà allocator không trả được. Chỉ **active defrag** (cần jemalloc bản đi kèm Redis) hoặc khởi động lại mới gom được.
> 3. Eviction **lấy mẫu** vài key rồi loại key tệ nhất; LRU/LFU chỉ là xấp xỉ, và chạy **từng đợt ngắn** nên bộ nhớ có thể vượt `maxmemory` một lúc.
> 4. Bộ đệm của client **được tính** vào `used_memory`; bộ đệm nhân bản và AOF thì không được tính khi so với `maxmemory`.
> 5. **Big key** làm chậm mọi thao tác O(N) trên nó, kể cả xoá: `DEL` giải phóng trên luồng chính, `UNLINK` đẩy sang luồng nền.
> 6. **Slowlog** đo thời gian thực thi lệnh; **latency monitor** đo cả những khoảng khựng không thuộc lệnh nào (`fork`, vòng hết hạn, eviction, `fsync`).
> 7. Client không đọc kịp sẽ bị ngắt khi output buffer vượt giới hạn; client thường mặc định **không có giới hạn**.
> 8. Hết hạn chủ động bị giới hạn thời gian mỗi chu kỳ (lặp tiếp khi hơn khoảng 10% mẫu đã quá hạn): một đợt hết hạn đồng loạt vừa làm khựng luồng chính theo nhịp, vừa để key chết nằm lại trong RAM nhiều giây.

---

## 0. Ẩn dụ: bãi đỗ xe có nhiều khu

Một bãi xe chia khu theo cỡ xe: khu xe máy, khu ô tô con, khu xe tải. Mỗi hàng chỉ đỗ một cỡ.

| Ở bãi xe | Trong Redis |
|---|---|
| Số xe đang đỗ | `used_memory` |
| Số hàng đang có ít nhất một xe | `allocator_active` |
| Diện tích bãi đã thuê của chủ đất | `used_memory_rss` |
| 90% xe rời đi nhưng mỗi hàng còn một chiếc: không trả được hàng nào | Fragmentation sau khi xoá rải rác |
| Nhân viên dồn xe về ít hàng hơn để trả mặt bằng | Active defrag |
| Bãi đầy: bảo vệ nhìn ngẫu nhiên 5 xe, mời chiếc đỗ lâu nhất ra | Eviction lấy mẫu |
| Một xe container chắn lối, mọi xe khác chờ | Big key |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Lab chạy trên **Redis 7.0.15 đóng gói của Ubuntu**, liên kết với jemalloc 5.3.0 của hệ thống. Chi tiết này quan trọng: bản đó **không bật được active defrag** (mục 1.4).
> - Mặc định lấy từ `redis.conf` nhánh 7.0. [V3]
> - Tài liệu eviction hiện hành có thêm policy `allkeys-lrm`/`volatile-lrm` (từ **8.6**, tính theo lần **ghi** cuối) và lệnh `BLESS` (từ **8.12**) để bảo vệ key khỏi eviction; tôi chưa chạy hai tính năng này. [V1]
> - Bản GA mới nhất của Redis Open Source là 8.12; Valkey đã có 9.2. [V8][V9] Valkey 8.1 trở đi dùng bảng băm khác (bài KV-02), nên con số byte mỗi key sẽ khác lab này.
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 1. Mô hình bộ nhớ và fragmentation

![[Database-Mastery/assets/dbm-kv-06-bo-nho-va-fragmentation.svg]]

### 1.1 Bốn con số

| Trường `INFO memory` | Ai đo | Ý nghĩa |
|---|---|---|
| `used_memory` | Redis | Tổng số byte Redis đã xin từ allocator: dữ liệu, bảng băm, bộ đệm client, backlog… |
| `allocator_allocated` | jemalloc | Gần bằng `used_memory`, nhìn từ phía allocator |
| `allocator_active` | jemalloc | Số byte trong các **trang đang được dùng** (dù chỉ dùng một phần) |
| `allocator_resident` | jemalloc | Cộng thêm các trang jemalloc đang giữ, chưa trả cho kernel |
| `used_memory_rss` | Kernel | Bộ nhớ vật lý tiến trình đang chiếm |

Hai tỷ lệ suy ra: `allocator_frag_ratio = active / allocated` (fragmentation **thật** bên trong allocator) và `mem_fragmentation_ratio = rss / used_memory` (gộp mọi thứ, kể cả phần không phải fragmentation).

### 1.2 Lab: xoá 90% mà RSS đứng yên

| Thời điểm | `used_memory` | `allocator_active` | `used_memory_rss` | `allocator_frag_ratio` |
|---|---|---|---|---|
| Instance rỗng | 0,9 MB | 1,9 MB | 7,1 MB | 1,09 (`mem_fragmentation_ratio` **8,10**) |
| Nạp 1,5 triệu key, value 20–500 byte | 543,8 MB | 544,7 MB | 564,6 MB | 1,00 |
| Xoá rải rác 9 trong mỗi 10 key | **72,5 MB** | **497,4 MB** | **557,7 MB** | **7,00** |
| Sau `MEMORY PURGE` | 72,6 MB | 499,6 MB | 513,9 MB | 6,82 |

Ba bài học:

1. **Tỷ lệ trên instance nhỏ là vô nghĩa.** Instance rỗng có tỷ lệ 8,1 chỉ vì RSS gồm cả mã chương trình và các cấu trúc khởi tạo. Luôn đọc tỷ lệ cùng với số byte tuyệt đối (`allocator_frag_bytes`, lab: 426 MB).
2. **Bộ nhớ đã giải phóng không về kernel.** 471 MB được `free`, RSS giảm 7 MB. Tài liệu Redis mô tả đúng hiện tượng này (nạp 5 GB, xoá 2 GB, RSS vẫn quanh 5 GB) và kết luận: **quy hoạch RAM theo đỉnh**, không theo trung bình. [V7]
3. **Không gian trống vẫn tái dùng được, nhưng chỉ cho cùng cỡ.** Allocator sẽ dùng lại các ô trống khi có yêu cầu cấp phát phù hợp [V7]; workload đổi phân phối kích thước value thì các lỗ cũ nằm vô dụng.

### 1.3 Vì sao allocator không trả được

jemalloc phục vụ các yêu cầu nhỏ bằng **size class**: mỗi trang (hay nhóm trang) chỉ chứa các ô cùng một cỡ. Một trang chỉ trả về kernel được khi **mọi** ô trong nó trống (jemalloc gom các ô nhỏ cùng cỡ vào một *slab*) [M1]. Xoá ngẫu nhiên 90% key để lại trung bình một phần mười số ô ở **hầu hết** các trang, nên gần như không trang nào trống hẳn. Đó là con số `allocator_active` 497 MB cho 72 MB dữ liệu.

`MEMORY PURGE` yêu cầu allocator trả các trang đã trống hẳn: lab thu về 44 MB, `allocator_active` không đổi. `MEMORY DOCTOR` trên instance này chẩn đoán đúng cả ba vấn đề: đỉnh bộ nhớ cao hơn 150% mức hiện tại, RSS cao, và fragmentation của allocator trên 1,1.

### 1.4 Active defrag

Cách gom lỗ duy nhất khi đang chạy: Redis quét keyspace, với mỗi cấp phát nằm trong trang thưa thì **cấp ô mới ở trang đặc hơn, chép dữ liệu sang, giải phóng ô cũ**. Dần dần các trang thưa trống hẳn và trả được.

Mặc định `activedefrag no`. Khi bật, nó chỉ chạy nếu lãng phí vượt `active-defrag-ignore-bytes` (100 MB) **và** tỷ lệ vượt `active-defrag-threshold-lower` (10%); CPU dành cho nó từ `active-defrag-cycle-min` (1%) tới `active-defrag-cycle-max` (25%), đạt mức tối đa ở `active-defrag-threshold-upper` (100%). [V3]

Điều kiện tiên quyết ít người để ý. Lab:

```
> CONFIG SET activedefrag yes
ERR … Active defragmentation cannot be enabled: it requires a Redis server compiled
with a modified Jemalloc like the one shipped by default with the Redis source distribution
```

Trên bản dựng từ mã nguồn (jemalloc đi kèm), cùng thí nghiệm thu nhỏ (600 000 key, xoá 90%, `active-defrag-cycle-min 25`) chạy được: sau 12 giây `allocator_frag_ratio` giảm từ 6,8 xuống 1,2 (7.0.15), 6,3 xuống 1,5 (8.8.6) và 6,3 xuống 1,1 (8.12.2). [M1]

Bản Redis do bản phân phối Linux đóng gói thường liên kết với jemalloc của hệ thống và **không có** tính năng này. Kiểm tra trước khi cần: chạy đúng lệnh trên trên môi trường của bạn.

Vì active defrag chạy trên luồng chính và phải chép dữ liệu, nó là một nguồn độ trễ (sự kiện `active-defrag-cycle` trong latency monitor [V5]); một key rất lớn được xử lý theo từng phần, tối đa `active-defrag-max-scan-fields` (1000) phần tử mỗi bước. [V3]

### 1.5 Những thứ khác nằm trong `used_memory`

- **Bộ đệm client** (truy vấn và trả lời): `mem_clients_normal`, `mem_clients_slaves`. Lab mục 5 cho thấy một subscriber chậm đẩy `used_memory` từ gần 0 lên 17,8 MB.
- **Replication backlog**, bộ đệm AOF.
- **Bảng băm** của keyspace và bảng TTL; bước nhảy khi rehash (bài KV-02).

`MEMORY STATS` và `MEMORY USAGE <key>` tách các phần này ra.

---

## 2. Eviction: LRU và LFU xấp xỉ

![[Database-Mastery/assets/dbm-kv-06-eviction-lay-mau-lfu.svg]]

### 2.1 Quy trình

1. Mỗi khi một lệnh tới và `maxmemory` được đặt, Redis so bộ nhớ đang dùng với giới hạn. [V1]
2. Phần **không** tính: bộ đệm nhân bản vượt quá backlog, và bộ đệm AOF. Lý do: chính việc loại key sinh ra lệnh xoá đi vào các bộ đệm này; tính chúng sẽ tạo vòng lặp loại key vô tận. `INFO memory` báo phần này ở `mem_not_counted_for_evict`. [V1][V2]
3. Vượt giới hạn: lấy mẫu `maxmemory-samples` key (mặc định 5), đưa vào một **pool 16 ứng viên** giữ các key tệ nhất đã thấy, loại key tệ nhất trong pool, lặp lại. [V1][V2][V3]
4. Mỗi key bị loại được lan truyền như một lệnh xoá sang replica và AOF. [V2]

Vòng lặp ở bước 3 có **ngân sách thời gian**. Hàm `evictionTimeLimitUs` đổi `maxmemory-eviction-tenacity` (mặc định 10) thành micro-giây: 50 µs cho mỗi điểm, tức **500 µs**. Hết ngân sách mà chưa xuống dưới giới hạn, Redis đăng ký một timer để loại tiếp ở các vòng event loop sau. [V2][V3]

Hệ quả, thấy trong lab: hạ `maxmemory` xuống 60% mức đang dùng (200 001 key) rồi gửi một lệnh ghi. Ngay sau đó chỉ có 7 616 key bị loại; `evicted_keys` tiếp tục tăng lên 25 104 qua vài lệnh kế tiếp. **Bộ nhớ có thể ở trên `maxmemory` một lúc**, và trong lúc đó lệnh ghi **vẫn được nhận**: server chỉ trả lỗi OOM khi `performEvictions()` trả `EVICT_FAIL`, tức không còn gì để loại, không phải khi eviction đang chạy dở (`server.c`) [M1]. Lab 7.0.15, 8.8.6, 8.12.2 với `tenacity 0`: hạ `maxmemory` còn một nửa rồi `SET` ngay vẫn `OK`.

### 2.2 LRU xấp xỉ

Redis không giữ danh sách LRU. Mỗi object chỉ ghi thời điểm truy cập cuối vào 24 bit trong header; "tệ nhất" là key nhàn rỗi lâu nhất **trong mẫu**. Pool ứng viên (từ 3.0) giữ lại các key tệ từ những lần lấy mẫu trước, giúp kết quả sát LRU thật hơn; tăng `maxmemory-samples` lên 10 thì sát hơn nữa, tốn thêm CPU. LRU thật không được dùng vì tốn bộ nhớ. [V1]

Lab: 200 000 key, 20 000 key đầu được đọc lại 2 giây sau khi tạo. Trong hai lượt loại (17 664 và 7 104 key), **không key nào trong 20 000 key "nóng" bị loại**.

### 2.3 LFU

24 bit đó được dùng theo cách khác: 16 bit lưu thời điểm giảm bộ đếm gần nhất (tính bằng phút), 8 bit là **bộ đếm logarit** từ 0 tới 255. [V2]

- **Tăng theo xác suất**: mỗi lần truy cập, bộ đếm tăng với xác suất `1 / ((bộ đếm − 5) × lfu-log-factor + 1)`; bộ đếm càng cao càng khó tăng. [V2]
- **Giảm theo thời gian**: cứ `lfu-decay-time` phút (mặc định 1) không được truy cập thì giảm 1. [V2][V3]
- Key mới bắt đầu ở **5**, để không bị loại ngay khi vừa tạo. [V3]

Lab với `lfu-log-factor 10` (`OBJECT FREQ`): key mới 5; 1 lần đọc 6; 100 lần 10; 1 000 lần 18; 100 000 lần 145. Khớp bảng trong tài liệu (10, 18, 142 cho 100, 1 000, 100 000 lần). [V1]

### 2.4 Chọn policy

| Policy | Hợp khi | Lưu ý |
|---|---|---|
| `noeviction` (mặc định) | Redis là kho dữ liệu, thà lỗi còn hơn mất | Lệnh ghi cần thêm bộ nhớ trả lỗi; đọc vẫn chạy [V1] |
| `allkeys-lru` | Cache, một phần nhỏ key nhận phần lớn truy cập | Lựa chọn mặc định hợp lý cho cache [V1] |
| `allkeys-lfu` | Cache có key nóng ổn định theo thời gian | Một đợt quét toàn bộ không làm key nguội trông nóng |
| `volatile-*` | Trộn key cache (có TTL) và key bền (không TTL) trên một instance | Không key nào có TTL thì hành xử như `noeviction`; tài liệu khuyên tách hai instance nếu được [V1] |
| `volatile-ttl` | Ứng dụng tự gợi ý thứ tự loại bằng TTL | — |

Theo dõi bằng `INFO stats`: tỷ lệ trúng `keyspace_hits / (keyspace_hits + keyspace_misses)`, và `evicted_keys`. [V1] Trên replica, mặc định `replica-ignore-maxmemory yes`: replica không tự loại key mà nhận lệnh xoá từ master. [V3]

---

## 3. Big key và hot key

### 3.1 Big key

Một key lớn không sai tự thân; nó sai ở mọi lệnh O(N) chạm vào nó, vì N lần công việc đó chạy liền trên luồng chính:

| Thao tác trên key lớn | Hệ quả |
|---|---|
| `DEL`, hết hạn, bị loại, bị ghi đè | Giải phóng từng phần tử trên luồng chính |
| `HGETALL`, `SMEMBERS`, `LRANGE 0 -1`, `ZRANGE 0 -1` | Dựng và gửi cả câu trả lời; phình output buffer |
| Chụp RDB, rewrite AOF, full resync | Tuần tự hoá cả khối |
| `MIGRATE` khi rebalance cluster | Chuyển nguyên khối |

Lab: sorted set 2 triệu phần tử, `MEMORY USAGE` 212 MB. Slowlog ghi:

```
DEL bigz      1 513 585 µs     ← 1,5 giây, mọi client đứng chờ
UNLINK bigz2     12 921 µs     ← gỡ key khỏi keyspace; giải phóng ở luồng nền (lazyfree_pending_objects: 1)
```

`UNLINK` chỉ sửa được việc **xoá chủ động**. Key hết hạn, bị loại, hay bị ghi đè vẫn giải phóng đồng bộ theo mặc định: `lazyfree-lazy-expire`, `lazyfree-lazy-eviction`, `lazyfree-lazy-server-del`, `lazyfree-lazy-user-del` đều là `no` trong 7.0. [V3] Nếu có big key, bật cả bốn.

**Tìm big key.** `redis-cli --bigkeys` quét bằng `SCAN` và báo key lớn nhất mỗi kiểu theo **số phần tử** (với string là số byte); `--memkeys` báo theo **byte** qua `MEMORY USAGE`. Hai công cụ có thể cho hai "thủ phạm" khác nhau. Lab:

```
--bigkeys:  Biggest hash found "bigh" has 300000 fields;  Biggest string found "bigs" has 5000000 bytes
--memkeys:  Biggest hash found "bigh" has 20691560 bytes; Biggest string found "bigs" has 5242928 bytes
```

Hash 300 000 field chiếm 20,7 MB, gấp bốn lần chuỗi 5 MB mà nếu chỉ nhìn "kích thước" theo kiểu string thì tưởng là lớn nhất.

**Xử lý.** Chia theo bucket (`user:{id}:events:{yyyymmdd}`), đặt giới hạn kích thước (`LTRIM`, `XADD … MAXLEN`), đọc bằng `HSCAN`/`SSCAN`/`ZSCAN` thay vì lấy cả khối.

### 3.2 Hot key

Một key nhận phần lớn lưu lượng. Trên một instance nó chỉ là tải; trên Cluster nó dồn tải về **một shard** vì một key chỉ nằm ở một slot, và thêm node không giúp gì.

**Tìm.** `redis-cli --hotkeys` đọc bộ đếm LFU nên **chỉ chạy được khi `maxmemory-policy` là một policy LFU**. Lab: `hot key found with counter: 145  keyname: "f100000"`. Cách khác: `OBJECT FREQ <key>`; hoặc `MONITOR` trong thời gian rất ngắn (nó nhân mọi lệnh ra một client nữa, tự thân là gánh nặng).

**Xử lý.** Cache cục bộ phía ứng dụng với TTL ngắn; tách key nóng thành nhiều bản (`hot:{0..N}`, đọc ngẫu nhiên một bản) để trải ra nhiều slot; đọc từ replica nếu chấp nhận dữ liệu cũ. Bộ đếm toàn cục bị ghi dày thì gom ở ứng dụng rồi `INCRBY` theo lô.

---

## 4. Slowlog và latency monitor

Hai công cụ trả lời hai câu hỏi khác nhau.

| | Slowlog | Latency monitor |
|---|---|---|
| Đo | Thời gian **thực thi** của từng lệnh (không gồm mạng, không gồm thời gian xếp hàng) | Các **sự kiện** gây khựng luồng chính, kể cả những thứ không phải lệnh |
| Bật | Luôn bật: `slowlog-log-slower-than 10000` µs, giữ `slowlog-max-len 128` mục [V3] | Tắt mặc định: `CONFIG SET latency-monitor-threshold <ms>` [V3][V5] |
| Đọc | `SLOWLOG GET [n]` | `LATENCY LATEST`, `LATENCY HISTORY <event>`, `LATENCY DOCTOR` |
| Thấy | `KEYS`, script dài, `DEL` key lớn | `fork`, `expire-cycle`, `eviction-cycle`, `eviction-del`, `aof-write`, `aof-fsync-always`, `active-defrag-cycle`, `command`, `fast-command` [V5] |

Mỗi sự kiện của latency monitor giữ chuỗi 160 mẫu (thời điểm, số mili-giây), và giá trị lớn nhất từng thấy. [V5]

Lab với ngưỡng 1–5 ms: `KEYS nomatch*` trên 50 000 key vào slowlog với 18 119 µs; `LATENCY LATEST` cho `eviction-cycle` (mới nhất 5 ms, lớn nhất 11 ms), `expire-cycle` (28 ms, 31 ms), `expire-del`, `command`. Một lệnh chậm 18 ms nghĩa là mọi client khác chờ ít nhất 18 ms: client thấy **độ trễ**, còn slowlog chỉ thấy thủ phạm.

Ba điều slowlog không cho biết: thời gian lệnh chờ trong hàng vì lệnh khác đang chạy; thời gian mạng; và các khoảng khựng ngoài lệnh. Khi p99 phía client xấu mà slowlog sạch, hãy nhìn latency monitor, rồi nhìn hệ điều hành (swap, THP, đĩa; xem bài KV-03).

---

## 5. Bộ đệm client

Mỗi kết nối có **query buffer** (lệnh đang tới, trần cứng 1 GB mỗi client [V6]) và **output buffer** (trả lời chưa gửi được). Output buffer phình khi server sinh dữ liệu nhanh hơn client đọc: subscriber chậm, `MONITOR`, câu trả lời khổng lồ, replica đang full sync.

Giới hạn theo lớp client, dạng `cứng mềm số-giây` [V3][V6]:

| Lớp | Mặc định | Ý nghĩa |
|---|---|---|
| `normal` | `0 0 0` | **Không giới hạn**: client hỏi-đáp thông thường tự điều tiết vì nó chờ trả lời rồi mới hỏi tiếp |
| `pubsub` | `32mb 8mb 60` | Ngắt khi vượt 32 MB, hoặc trên 8 MB liên tục 60 giây |
| `replica` | `256mb 64mb 60` | Như trên với 256 MB / 64 MB |

Lab: một `redis-cli SUBSCRIBE` bị đóng băng, publisher gửi các message 1 MB.

```
sau 20 MB:  CLIENT LIST → omem=17039768 tot-mem=17063120;  used_memory 17,77 MB;  mem_clients_normal 17063120
sau 40 MB:  subscriber biến mất. Log: # Client id=88 … flags=P … omem=34079536 … (đóng vì vượt giới hạn output buffer)
```

Hai điều cần nhớ:

- Bộ đệm client **nằm trong `used_memory`**. Trên instance có `maxmemory`, vài client chậm có thể **đẩy dữ liệu ra khỏi cache** dù không ghi key nào.
- Lớp `normal` không có giới hạn. Một client gọi `LRANGE 0 -1` trên list khổng lồ rồi treo có thể giữ hàng GB.

Từ 7.0 có `maxmemory-clients`: trần cho **tổng** bộ nhớ của mọi kết nối (số byte hoặc phần trăm của `maxmemory`); vượt thì ngắt client tốn nhất trước. Mặc định tắt; tài liệu gợi ý bắt đầu ở 5% cho hệ thống lớn. Kết nối nhân bản không bao giờ bị ngắt theo cơ chế này, và `CLIENT NO-EVICT on` miễn cho một client cụ thể. [V6]

`maxclients` mặc định 10 000; nếu giới hạn file descriptor của hệ điều hành thấp hơn `maxclients + 32`, Redis tự hạ con số này và ghi log lúc khởi động. [V6]

---

## 6. Hết hạn và "expire storm"

### 6.1 Hai đường hết hạn

- **Thụ động**: lệnh chạm vào key đã quá hạn thì key bị xoá ngay lúc đó.
- **Chủ động**: 10 lần mỗi giây (`hz 10`), Redis lấy mẫu 20 key có TTL, xoá những key đã quá hạn; nếu tỷ lệ quá hạn trong mẫu còn cao hơn **10%** thì lặp lại ngay (`ACTIVE_EXPIRE_CYCLE_ACCEPTABLE_STALE` trong `expire.c` của 7.0.15, 8.8.6, 8.12.2; tài liệu latency vẫn ghi 25% [V4]). [M1] `active-expire-effort` (1–10, mặc định 1) tăng mức quyết liệt, đổi bằng CPU và độ trễ. [V3]

Vòng lặp theo ngưỡng này là điều biến một đợt hết hạn đồng loạt thành sự cố: tài liệu cảnh báo nếu rất nhiều key hết hạn trong cùng một giây, Redis có thể **chặn** để kéo tỷ lệ key quá hạn xuống (tài liệu nêu mốc 25% [V4], mã hiện tại dùng 10% [M1]).

### 6.2 Lab

2 triệu key cùng TTL 4 giây, `hz 10`. Sau khi tất cả đã quá hạn:

```
t=0,5 s  DBSIZE 1 936 277
t=4,5 s  DBSIZE 1 519 512
t=8,5 s  DBSIZE   923 379          ← 8 giây sau vẫn còn gần một nửa
INFO stats:  expired_time_cap_reached_count 570    expire_cycle_cpu_milliseconds 2700
LATENCY LATEST:  expire-cycle  mới nhất 28 ms, lớn nhất 31 ms
```

Đọc kết quả:

- Mỗi chu kỳ hết hạn chủ động **giữ luồng chính khoảng 30 ms**, lặp lại mỗi 100 ms: gần một phần ba thời gian của server, suốt nhiều giây. Bộ đếm `expired_time_cap_reached_count` tăng mỗi lần chu kỳ phải dừng vì hết ngân sách thời gian.
- Tốc độ dọn khoảng 100–150 nghìn key mỗi giây. Key đã quá hạn **vẫn chiếm RAM** cho tới khi được dọn; với `maxmemory` sát, eviction có thể nổ ra trong lúc đó và loại key còn sống.
- Ngân sách mỗi chu kỳ chậm là 25% của khoảng `1000/hz` ms, tức 25 ms ở `hz 10` với `active-expire-effort 1` (`expire.c`) [M1]; số đo 28–31 ms gần con số đó.

**Xử lý.** Cộng nhiễu ngẫu nhiên vào TTL khi nạp hàng loạt; tránh TTL "tròn giờ" cho cả một tập key; bật `lazyfree-lazy-expire` nếu value lớn; theo dõi `expired_time_cap_reached_count` và `expired_stale_perc`.

---

## 7. Những vấn đề hóc búa

### 7.1 RSS gấp nhiều lần dữ liệu sau một đợt xoá

**Hiện tượng.** Dọn 90% key để "giải phóng RAM"; `used_memory` tụt, RSS và hoá đơn bộ nhớ không đổi; hệ thống giám sát báo `mem_fragmentation_ratio` 7.

**Nguyên nhân.** Mục 1.3: trang còn một ô sống thì không trả được.

**Hệ thống xử lý tới đâu.** Lỗ trống được tái dùng cho cấp phát cùng cỡ; `MEMORY PURGE` trả trang trống hẳn (lab: chỉ khoảng 10% của phần lãng phí); active defrag gom phần còn lại nếu bản dựng hỗ trợ.

**Phát hiện.** `allocator_frag_ratio` và `allocator_frag_bytes` (đúng hơn `mem_fragmentation_ratio`); `MEMORY DOCTOR`.

**Xử lý.** Nếu dữ liệu sẽ nạp lại cùng cỡ: không làm gì, RSS sẽ được tái dùng. Nếu cần RAM về ngay: active defrag, hoặc failover sang một replica mới đồng bộ (replica dựng dataset từ đầu nên không có lỗ). Đừng cảnh báo theo tỷ lệ; cảnh báo theo `allocator_frag_bytes`.

### 7.2 `mem_fragmentation_ratio` nhỏ hơn 1

**Hiện tượng.** Tỷ lệ 0,6; độ trễ tăng mạnh và thất thường.

**Nguyên nhân.** RSS nhỏ hơn bộ nhớ Redis đã xin nghĩa là một phần đã bị kernel **đẩy ra swap**. Truy cập trang bị swap dừng cả tiến trình cho tới khi đọc lại từ đĩa. [V4]

**Phát hiện.** Dòng `Swap:` trong `/proc/<pid>/smaps`; cột `si`/`so` của `vmstat 1`. [V4]

**Xử lý.** Thêm RAM hoặc giảm dataset; không chạy tiến trình ngốn bộ nhớ khác trên cùng máy. [V4]

### 7.3 Eviction không theo kịp tốc độ ghi

**Hiện tượng.** `used_memory` cao hơn `maxmemory` kéo dài; độ trễ tăng. Lỗi OOM chỉ xuất hiện khi không còn key nào loại được (ví dụ `volatile-*` mà không có TTL, hoặc bộ nhớ chủ yếu là bộ đệm) [M1].

**Nguyên nhân.** Mỗi lượt eviction chỉ có khoảng 500 µs ở mức `tenacity` mặc định (mục 2.1). Ghi vào nhanh hơn loại ra, hoặc mỗi key bị loại là một big key cần giải phóng lâu, thì bộ nhớ ở trên ngưỡng kéo dài (ghi vẫn được nhận). Thêm nữa, phần bộ nhớ không phải key (bộ đệm client, bảng băm đang rehash) không loại được.

**Phát hiện.** `current_eviction_exceeded_time` trong `INFO` [V1]; sự kiện `eviction-cycle`, `eviction-del` trong latency monitor.

**Xử lý.** `lazyfree-lazy-eviction yes` để việc giải phóng rời luồng chính; tăng `maxmemory-eviction-tenacity` có chủ đích (đổi độ trễ lấy khả năng giữ ngưỡng); đặt `maxmemory-clients`; và chừa khoảng cách giữa `maxmemory` với RAM thật.

### 7.4 Một lệnh `DEL` làm failover

**Hiện tượng.** Job dọn dẹp xoá một key cũ; vài giây sau Sentinel thăng cấp replica.

**Nguyên nhân.** `DEL` trên key hàng chục triệu phần tử chặn luồng chính lâu hơn `down-after-milliseconds`; lab cho 1,5 giây với 2 triệu phần tử. Master không trả lời `PING` nên bị coi là chết (bài KV-04).

**Xử lý.** `UNLINK` trong mọi mã xoá; `lazyfree-lazy-user-del yes` để `DEL` cũ cũng hành xử như `UNLINK` [V3]; với key cực lớn, xoá dần bằng `HSCAN` + `HDEL` theo lô.

### 7.5 Client chậm ăn bộ nhớ của dữ liệu

**Hiện tượng.** Tỷ lệ trúng cache giảm đột ngột; `evicted_keys` tăng; số key giảm dù không có đợt ghi nào.

**Nguyên nhân.** Output buffer của vài client phình ra, tính vào `used_memory`, đẩy tổng vượt `maxmemory`, và eviction loại **key** để nhường chỗ cho **bộ đệm** (mục 5).

**Phát hiện.** `CLIENT LIST` sắp theo `omem`/`tot-mem`; `mem_clients_normal`; `client_recent_max_output_buffer` trong `INFO clients`.

**Xử lý.** Đặt giới hạn cho lớp `normal` (ví dụ vài chục MB); `maxmemory-clients`; không trả về tập lớn trong một lệnh.

### 7.6 Hết hạn đồng loạt

**Hiện tượng.** Đúng đầu giờ, độ trễ có dạng răng cưa chu kỳ 100 ms trong vài giây tới vài chục giây.

**Nguyên nhân và xử lý.** Mục 6.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **Redis 7.0.15** (gói Ubuntu, jemalloc 5.3.0 của hệ thống), máy ảo 2 vCPU, 8 GB RAM. Dữ liệu được sinh bằng `EVAL` với vòng lặp Lua cho nhanh; **đừng làm vậy trên production**, mỗi vòng lặp đó chặn server nhiều giây (trong lab là 18 giây cho 2 triệu key).

### Lab 1 — Tạo và đo fragmentation

```bash
R="redis-cli -p 6412"
$R EVAL "for i=1,1500000 do redis.call('SET','k:'..i, string.rep('x', 20 + (i % 13) * 40)) end" 0
$R EVAL "for i=1,1500000 do if i % 10 ~= 0 then redis.call('DEL','k:'..i) end end" 0
$R INFO memory | grep -E "^(used_memory|used_memory_rss|allocator_active|allocator_frag_ratio|allocator_frag_bytes|mem_fragmentation_ratio):"
$R MEMORY PURGE;  $R MEMORY DOCTOR
$R CONFIG SET activedefrag yes        # trên gói Ubuntu: lỗi như ở mục 1.4
```

### Lab 2 — Eviction và LFU

```bash
$R CONFIG SET maxmemory-policy allkeys-lru
$R EVAL "for i=1,200000 do redis.call('SET','c:'..i, string.rep('v',100)) end" 0
sleep 2; $R EVAL "for i=1,20000 do redis.call('GET','c:'..i) end" 0          # 10% key được chạm lại
U=$($R INFO memory | grep ^used_memory: | cut -d: -f2 | tr -d '\r'); $R CONFIG SET maxmemory $((U*6/10))
$R SET trigger 1; $R DBSIZE; $R INFO stats | grep evicted_keys                # số key bị loại tăng dần theo từng lệnh

$R CONFIG SET maxmemory 0; $R CONFIG SET maxmemory-policy allkeys-lfu
for n in 1 100 1000 100000; do $R SET f$n x; $R EVAL "for i=1,$n do redis.call('GET',KEYS[1]) end" 1 f$n; $R OBJECT FREQ f$n; done
redis-cli -p 6412 --hotkeys
```

### Lab 3 — Big key, slowlog, latency monitor

```bash
$R EVAL "for i=1,2000000 do redis.call('ZADD','bigz', i, 'member:'..i) end" 0      # lặp lại cho bigz2
$R CONFIG SET slowlog-log-slower-than 1000; $R CONFIG SET latency-monitor-threshold 5
$R DEL bigz; $R UNLINK bigz2; $R SLOWLOG GET 5
redis-cli -p 6412 --bigkeys;  redis-cli -p 6412 --memkeys
$R KEYS 'nomatch*'; $R SLOWLOG GET 1; $R LATENCY LATEST
```

### Lab 4 — Output buffer

```bash
redis-cli -p 6412 SUBSCRIBE ch > /dev/null &   kill -STOP $!        # subscriber không đọc nữa
$R EVAL "local m=string.rep('m',1000000) for i=1,20 do redis.call('PUBLISH','ch',m) end" 0
$R CLIENT LIST | grep sub=1 | grep -oE "(omem|tot-mem)=[0-9]+";  $R INFO memory | grep mem_clients_normal
# chạy lại lệnh EVAL lần nữa → vượt 32 MB → server ngắt client, ghi log
```

### Lab 5 — Hết hạn đồng loạt

```bash
$R CONFIG SET latency-monitor-threshold 1
$R EVAL "for i=1,2000000 do redis.call('SET','e:'..i,'v','PX',4000) end" 0
# mỗi giây: $R DBSIZE
$R INFO stats | grep -E "expired_keys|expired_time_cap_reached_count|expire_cycle_cpu_milliseconds"
$R LATENCY LATEST
```

Hạn chế của lần chạy này: vòng lặp nạp mất khoảng 18 giây, dài hơn TTL 4 giây, nên một phần key đã quá hạn ngay trong lúc nạp. Tôi có chạy thêm một lượt với TTL ngẫu nhiên 4–12 giây để so sánh nhưng vì cùng lý do đó, kết quả **không đủ sạch để kết luận** và không được đưa vào bài. Muốn làm lại cho đúng: nạp bằng pipeline từ client với `PEXPIREAT` cùng một mốc tuyệt đối trong tương lai.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Xoá key là trả RAM cho hệ điều hành"
> `used_memory` giảm ngay; RSS thường không. Lab: giải phóng 471 MB, RSS giảm 7 MB. [V7]

> [!question]- "`mem_fragmentation_ratio` cao là phải xử lý"
> Trên instance nhỏ hoặc sau một đỉnh bộ nhớ, tỷ lệ cao là bình thường và vô hại. Nhìn `allocator_frag_bytes`. [V7]

> [!question]- "`allkeys-lru` loại đúng key lâu không dùng nhất"
> Nó loại key nhàn rỗi lâu nhất trong một mẫu nhỏ cộng pool ứng viên. [V1]

> [!question]- "Đặt `maxmemory` thì bộ nhớ không bao giờ vượt"
> Eviction chạy theo đợt có giới hạn thời gian và không từ chối ghi khi còn đang chạy; bộ đệm nhân bản và AOF không được tính; một lệnh ghi lớn có thể vượt xa giới hạn. [V1][V2]

> [!question]- "`UNLINK` làm mọi việc xoá không còn chặn"
> Chỉ với lệnh xoá chủ động. Hết hạn, eviction, ghi đè vẫn đồng bộ trừ khi bật các tham số `lazyfree-*`. [V3]

> [!question]- "Slowlog sạch nghĩa là server không có vấn đề độ trễ"
> Slowlog không thấy `fork`, vòng hết hạn, eviction, `fsync`, swap. [V5]

> [!question]- "Key hết hạn là biến mất khỏi RAM"
> Không đọc được nữa, nhưng lab cho thấy 8 giây sau gần một nửa trong 2 triệu key quá hạn vẫn nằm trong bộ nhớ.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. `used_memory` 10 GB, `allocator_active` 10,3 GB, `used_memory_rss` 14 GB. Fragmentation hay thứ khác?
> `active / allocated` ≈ 1,03: allocator gần như không phân mảnh. 3,7 GB chênh là các trang allocator giữ lại sau một đỉnh (resident) hoặc bộ nhớ ngoài allocator. Active defrag không giúp; `MEMORY PURGE` có thể.

> [!question]- Câu 2. Cache 8 GB, `maxmemory` 8 GB trên máy 8 GB RAM. Ba lý do cấu hình này sẽ hỏng?
> (1) Bộ đệm nhân bản/AOF không tính vào `maxmemory`. (2) Fragmentation làm RSS lớn hơn `used_memory`. (3) `fork` cần RAM cho copy-on-write. Hệ điều hành sẽ swap hoặc OOM killer ra tay.

> [!question]- Câu 3. Vì sao bộ đếm LFU dùng thang logarit thay vì đếm thẳng?
> Chỉ có 8 bit. Đếm thẳng bão hoà sau 255 lần truy cập và không phân biệt được key 300 lần với key 3 triệu lần. Tăng theo xác suất giảm dần trải dải 0–255 ra tới cỡ một triệu lần truy cập.

> [!question]- Câu 4. `redis-cli --hotkeys` báo lỗi. Nguyên nhân khả dĩ nhất?
> `maxmemory-policy` không phải policy LFU, nên 24 bit trong header đang là đồng hồ LRU chứ không phải bộ đếm tần suất.

> [!question]- Câu 5. Instance dùng cho Pub/Sub, RAM tăng dần rồi một số subscriber bị ngắt mỗi giờ cao điểm. Giải thích và sửa.
> Subscriber xử lý chậm hơn tốc độ publish; output buffer vượt 32 MB (hoặc trên 8 MB quá 60 giây) thì bị ngắt. Sửa phía tiêu thụ (xử lý bất đồng bộ, tăng số consumer), hoặc chuyển sang Streams để consumer tự đọc theo nhịp của mình; nâng giới hạn chỉ là dời vấn đề.

> [!question]- Câu 6. 5 triệu session cùng được tạo trong một đợt nạp với TTL 30 phút. Dự đoán điều gì xảy ra ở phút thứ 30, và cách tránh.
> Chu kỳ hết hạn chủ động chạm trần thời gian liên tục, luồng chính bị giữ khoảng một phần tư tới một phần ba thời gian trong hàng chục giây; RAM chưa giảm ngay. Tránh bằng TTL = 30 phút ± ngẫu nhiên vài phút.

---

## 11. Checklist thực hành

- [ ] Giám sát cả bốn con số bộ nhớ và `allocator_frag_bytes`; cảnh báo theo byte, không theo tỷ lệ.
- [ ] Đã thử `CONFIG SET activedefrag yes` trên đúng bản dựng đang chạy để biết có dùng được không.
- [ ] `maxmemory` thấp hơn RAM máy một khoảng đủ cho fragmentation, bộ đệm nhân bản, bộ đệm client và copy-on-write.
- [ ] Policy eviction khớp vai trò của instance; không trộn cache với dữ liệu bền nếu tránh được.
- [ ] Bốn tham số `lazyfree-lazy-*` đã được xem xét; mã ứng dụng dùng `UNLINK`.
- [ ] Chạy `--bigkeys` và `--memkeys` định kỳ (trên replica); có ngưỡng kích thước cho từng loại key.
- [ ] `latency-monitor-threshold` được bật ở mức hợp lý; `SLOWLOG` và `LATENCY LATEST` nằm trong quy trình điều tra.
- [ ] Lớp client `normal` có giới hạn output buffer hoặc có `maxmemory-clients`.
- [ ] TTL nạp hàng loạt có nhiễu ngẫu nhiên; theo dõi `expired_time_cap_reached_count`.
- [ ] Không có `KEYS`, `MONITOR`, hay script lặp theo kích thước dữ liệu trong đường chạy thường xuyên.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau]] · [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster]] · [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Danh sách policy, `lrm` từ 8.6, `BLESS` từ 8.12; khi nào eviction chạy; bộ đệm nhân bản/AOF không tính và lý do, `mem_not_counted_for_evict`; LRU lấy mẫu, pool từ 3.0, 5 so với 10 mẫu; LFU Morris, bảng số lần truy cập theo `lfu-log-factor`; gợi ý chọn policy; `volatile-*` như `noeviction` khi không có TTL; công thức tỷ lệ trúng; `current_eviction_exceeded_time` | V1 |
| `EVPOOL_SIZE 16`; 16 bit + 8 bit của LFU; công thức xác suất tăng và giảm theo `lfu_decay_time`; `evictionTimeLimitUs` (50 µs mỗi điểm tới 10); tiếp tục bằng timer; `dbAsyncDelete` khi `lazyfree-lazy-eviction`; lan truyền lệnh xoá; phần bộ nhớ bị loại khỏi phép tính | V2 |
| Mặc định `maxmemory-samples 5`, `maxmemory-eviction-tenacity 10`, `lfu-log-factor 10`, `lfu-decay-time 1`, bộ đếm khởi đầu 5, các tham số `active-defrag-*`, `activedefrag no`, bốn tham số `lazyfree-lazy-*` = `no`, `replica-ignore-maxmemory yes`, `slowlog-log-slower-than 10000`, `slowlog-max-len 128`, `latency-monitor-threshold 0`, `client-output-buffer-limit`, `active-expire-effort 1`, `hz 10` | V3 |
| Hết hạn chủ động 10 lần/giây, 20 key, mốc 25% theo tài liệu (mã dùng 10%, xem M1), cảnh báo khi nhiều key hết hạn cùng lúc; swap và cách kiểm tra | V4 |
| Cách bật latency monitor, danh sách sự kiện, chuỗi 160 mẫu, các lệnh `LATENCY` | V5 |
| Giới hạn output buffer theo lớp và lý do lớp `normal` không giới hạn; trần query buffer 1 GB; `maxmemory-clients` và `CLIENT NO-EVICT`; `maxclients` 10 000 và file descriptor | V6 |
| RSS không giảm sau khi xoá (ví dụ 5 GB/2 GB); allocator tái dùng; quy hoạch theo đỉnh; tỷ lệ fragmentation không đáng tin sau đỉnh | V7 |
| Phiên bản hiện hành | V8, V9 |
| Mọi số đo ở mục 1.2, 2, 3, 4, 5, 6.2 và thông báo lỗi `activedefrag` | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |
| Slab của jemalloc; ngưỡng 10% và ngân sách 25% của hết hạn chủ động; điều kiện từ chối ghi khi eviction; active defrag cấp ô mới rồi chép (`defrag.c`); `--bigkeys` dùng lệnh đếm theo kiểu, `--memkeys` dùng `MEMORY USAGE` (`redis-cli.c`) | M1 và lab 2026-12-24 |
| Các cách xử lý hot key | Đánh giá của tác giả bài, không trích nguồn |

### Danh mục nguồn

- **V1** — Redis docs, *Key eviction*: https://redis.io/docs/latest/develop/reference/eviction/
- **V2** — Redis 7.0 `src/evict.c`: https://raw.githubusercontent.com/redis/redis/7.0/src/evict.c
- **V3** — `redis.conf` nhánh 7.0: https://raw.githubusercontent.com/redis/redis/7.0/redis.conf
- **V4** — Redis docs, *Diagnosing latency issues*: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/
- **V5** — Redis docs, *Latency monitoring*: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency-monitor/
- **V6** — Redis docs, *Redis client handling*: https://redis.io/docs/latest/develop/reference/clients/
- **V7** — Redis docs, *Memory optimization*: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/
- **M1** — Mã nguồn Redis theo tag (`server.c`, `expire.c`, `evict.c`, `defrag.c`, `redis-cli.c`, `deps/jemalloc/doc/jemalloc.xml.in`): https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2
- **V8** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **V9** — Valkey releases: https://github.com/valkey-io/valkey/releases

> Lưu ý trung thực: (1) Lab gốc trên gói Ubuntu không bật được active defrag; đợt rà 2026-12-24 chạy được nó trên bản dựng từ mã nguồn (mục 1.4), chưa đo ảnh hưởng tới độ trễ. (2) Thí nghiệm so sánh `maxmemory-samples` 5 với 10 của tôi **không kết luận được** (hai lượt loại số key khác nhau vì eviction chạy theo đợt), nên bài chỉ nêu điều chắc chắn quan sát được: không key vừa được chạm nào bị loại. (3) Thí nghiệm hết hạn đồng loạt có lỗi thiết kế đã nêu ở Lab 5; các con số ở mục 6.2 vẫn là số đo thật nhưng nên coi là minh hoạ định tính. (4) Trang eviction hiện hành không nêu giá trị khởi đầu 5 của bộ đếm LFU hay công thức tăng; hai chi tiết đó lấy từ `redis.conf` và `evict.c` nhánh 7.0. (5) Tài liệu latency nói hết hạn chủ động xoá "khoảng 200 key mỗi giây" trong điều kiện thường; lab cho thấy khi có rất nhiều key quá hạn, tốc độ thực tế cao hơn nhiều bậc (hơn 100 nghìn key mỗi giây) vì vòng lặp theo ngưỡng quá hạn chạy liên tục. Đây không phải mâu thuẫn mà là hai chế độ khác nhau của cùng thuật toán. (6) Số đo lấy trên máy ảo 2 vCPU; trên phần cứng thật các con số tuyệt đối sẽ khác.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|KV-05 Redis: pattern và ngữ nghĩa]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
