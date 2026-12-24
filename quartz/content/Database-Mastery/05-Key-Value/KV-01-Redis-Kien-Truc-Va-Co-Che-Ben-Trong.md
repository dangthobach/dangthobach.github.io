---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, redis, valkey, key-value, in-memory, event-loop, persistence, replication, cluster, learning]
aliases: [Redis internals, Redis kiến trúc, Redis single thread, Redis encoding, Redis RDB AOF, Valkey]
---

# KV-01 — Redis: kiến trúc và cơ chế bên trong

> **Bài này dành cho ai?** Bạn đã dùng Redis làm cache hoặc lock qua Spring Data Redis, nhưng chưa nhìn thấy bên trong: vì sao một luồng mà vẫn nhanh, một key thật sự tốn bao nhiêu RAM, và khi nào dữ liệu đã `OK` vẫn có thể mất.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value. Bài này là bản đồ toàn cảnh của Redis; các bài KV-02 đến KV-06 (dự kiến) đào sâu từng phần.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Redis "single-threaded" nghĩa chính xác là gì, và `io-threads` thay đổi phần nào?
> 2. Vì sao một lệnh `KEYS *` có thể làm mọi client khác đứng hình?
> 3. Cùng là hash, vì sao hash 500 field tốn ít RAM hơn hẳn so với 600 field?
> 4. `fork()` để chụp RDB có nhân đôi RAM không?
> 5. Master trả `OK` rồi chết. Lệnh ghi đó còn không?
> 6. Vì sao trong Redis Cluster lệnh `MSET` với hai key bất kỳ có thể bị từ chối?

> [!summary] TL;DR (7 dòng)
> 1. Redis là một **hash table khổng lồ trong RAM**: key → object có kiểu (string, list, hash, set, sorted set, stream…).
> 2. **Mọi lệnh được thực thi tuần tự trên một luồng chính.** Không có lock giữa các lệnh, nên mỗi lệnh là nguyên tử, nhưng một lệnh chậm chặn tất cả.
> 3. `io-threads` chỉ song song hoá **đọc socket, parse và ghi trả lời**; việc thực thi lệnh vẫn ở luồng chính.
> 4. Mỗi kiểu dữ liệu có **hai encoding**: dạng gọn (listpack, intset) khi nhỏ và dạng đầy đủ (hashtable, skiplist, quicklist) khi vượt ngưỡng. Chuyển đổi là tự động và thường một chiều (list từ 7.2 co về được).
> 5. Độ bền là **tuỳ chọn**: RDB (ảnh chụp bằng `fork` + copy-on-write) và AOF (nhật ký lệnh, `fsync` mặc định mỗi giây).
> 6. Nhân bản mặc định **bất đồng bộ**: ghi đã xác nhận vẫn có thể mất khi failover.
> 7. Cluster chia keyspace thành **16384 hash slot**; lệnh nhiều key chỉ chạy khi các key cùng slot.

---

## 0. Ẩn dụ: quầy giao dịch một nhân viên

Hình dung một quầy giao dịch chỉ có **một giao dịch viên** rất nhanh tay, mọi sổ sách đều nằm sẵn trên bàn (RAM), không phải đi xuống kho (đĩa).

| Ở quầy | Trong Redis |
|---|---|
| Một giao dịch viên xử lý từng phiếu một | Main thread thực thi từng lệnh |
| Không bao giờ có hai người cùng sửa một sổ | Không cần lock, mỗi lệnh nguyên tử |
| Một phiếu "kiểm kê toàn bộ sổ" làm cả hàng chờ | Lệnh O(N) lớn (`KEYS`, `SMEMBERS` trên set khổng lồ) chặn mọi client |
| Thêm lễ tân nhận phiếu và trả kết quả | I/O threads đọc/ghi socket |
| Cuối giờ nhờ người khác photo toàn bộ sổ | `fork()` tiến trình con ghi RDB |
| Ghi nhật ký từng giao dịch vào sổ riêng | AOF |
| Gửi bản sao nhật ký cho chi nhánh phụ, không chờ họ ký nhận | Replication bất đồng bộ |

---

## 1. Redis hôm nay: phiên bản và giấy phép

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Redis 8.0** GA tháng 5/2025: thêm lựa chọn giấy phép **AGPLv3** bên cạnh RSALv2 và SSPLv1; gộp các module JSON, time series, probabilistic và query engine vào bản Redis Open Source; thêm kiểu dữ liệu *vector set*. [R10]
> - Bảng phiên bản của Redis Open Source ghi trạng thái GA từ 7.4 tới 8.12, nhưng phải đọc cùng cột EOL: 8.4 (2026-08-10), 8.6 (2026-11-25) và 8.0 (2026-12-01) đã qua hạn hỗ trợ; 8.2 là bản Extended tới 2030-09-01. [R11] Release notes ghi 8.10 GA tháng 7/2026 và 8.12.0 GA tháng 11/2026. [R12]
> - **Valkey** là nhánh do Linux Foundation bảo trợ. Valkey 8.0 làm lại I/O threading theo hướng bất đồng bộ; 8.1 thay hash table chính bằng một cài đặt mới tiết kiệm bộ nhớ hơn; đã có 9.1. [V1][V2][V3]
> - Các cơ chế trong bài (event loop, encoding, RDB/AOF, replication, cluster) là phần **chung** của cả hai ở mức khái niệm. Chỗ nào khác nhau theo phiên bản sẽ ghi rõ.
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 2. Đường đi của một lệnh

![[Database-Mastery/assets/dbm-kv-01-redis-duong-di-mot-lenh.svg]]

### 2.1 Một luồng thực thi, và vì sao vẫn nhanh

Luồng chính chạy một **vòng lặp sự kiện**: chờ socket nào có dữ liệu, đọc lệnh, thực thi, ghi trả lời, lặp lại. Nếu bạn quen Netty hoặc Node.js thì đây cùng một mô hình ([[concepts/event-loop-model]] · [[concepts/io-models-deep-dive]]).

Ba lý do mô hình này nhanh với Redis:

1. **Không có I/O đĩa trên đường đọc.** Mọi dữ liệu ở RAM, một lệnh `GET` chỉ là vài lần truy cập bộ nhớ.
2. **Không có lock.** Chỉ một luồng chạm vào dữ liệu nên không tốn chi phí tranh chấp, không deadlock.
3. **Thao tác cơ bản là O(1) hoặc O(log N).** Tra hash table, thêm vào đầu list, chèn vào skiplist.

Cái giá: **thời gian của một lệnh là thời gian chờ của mọi client khác.** Đó là lý do tài liệu luôn cảnh báo các lệnh O(N) trên tập lớn.

### 2.2 `io-threads` thay đổi phần nào

Redis có I/O threads từ bản 6.0. Redis 8.0 thay bằng một cài đặt mới: luồng chính **gán mỗi client cho một I/O thread**; I/O thread đọc và parse lệnh rồi báo cho luồng chính; luồng chính thực thi và tạo trả lời; I/O thread ghi trả lời ra socket. [R9] Tham số `io-threads` mặc định là `1`, nghĩa là chỉ có luồng chính. [R8][R10]

Điều **không** đổi: lệnh vẫn được thực thi tuần tự trên một luồng. I/O threads giúp khi nút cổ chai là mạng (nhiều kết nối, payload lớn), không giúp khi nút cổ chai là một lệnh nặng.

### 2.3 Việc gì được đẩy ra ngoài luồng chính

| Việc | Ai làm | Ghi chú |
|---|---|---|
| Ghi RDB, viết lại AOF | **Tiến trình con** tạo bằng `fork()` | Dùng copy-on-write, xem mục 5 [R3] |
| `fsync` file AOF, đóng file, giải phóng object lớn (`UNLINK`) | Luồng nền | `bio.c`, `bio.h` [M1] |
| Đọc/ghi socket, parse | I/O threads (nếu bật) | [R9] |
| Thực thi lệnh, hết hạn key, eviction | **Luồng chính** | Vì vậy các việc này phải chia nhỏ |

---

## 3. Keyspace và encoding: một key tốn bao nhiêu RAM

### 3.1 Hai tầng: bảng key và object

Toàn bộ database là một hash table `key → object`. Mỗi object có **kiểu** (thứ bạn thấy qua API) và **encoding** (cách nó thật sự nằm trong RAM). Cùng một kiểu có thể có nhiều encoding, và Redis tự chọn.

![[Database-Mastery/assets/dbm-kv-01-redis-encoding.svg]]

### 3.2 Vì sao có dạng gọn

Dạng đầy đủ (hash table, skiplist) nhanh khi dữ liệu lớn nhưng tốn nhiều con trỏ: mỗi phần tử một node riêng, mỗi node vài con trỏ 8 byte. Với tập nhỏ, Redis xếp tất cả phần tử **liền nhau trong một mảng byte** gọi là *listpack*: không con trỏ, thân thiện CPU cache ([[concepts/memory-hierarchy-cpu-cache]]), tìm kiếm tuyến tính nhưng vì nhỏ nên vẫn nhanh.

| Kiểu | Dạng gọn | Chuyển sang dạng đầy đủ khi (mặc định) | Dạng đầy đủ | Nguồn |
|---|---|---|---|---|
| String | `int` (số nguyên 64-bit), `embstr` (chuỗi ngắn, cấp phát chung một khối với object) | Dài hơn 44 byte; từ 8.2 ngưỡng của value trong keyspace thấp hơn và phụ thuộc độ dài tên key (bên dưới) | `raw` | [R1][M1] |
| List | `listpack` | Vượt `list-max-listpack-size` | `quicklist` (danh sách liên kết của các listpack) | [R1] |
| Hash | `listpack` | Hơn `hash-max-listpack-entries` = 512 field, hoặc có giá trị dài hơn `hash-max-listpack-value` = 64 byte | `hashtable` | [R1][R2] |
| Set | `intset` (toàn số nguyên, tới `set-max-intset-entries` = 512); `listpack` (tới 128 phần tử, từ 7.2) | Vượt ngưỡng, hoặc thêm phần tử không phải số vào intset | `hashtable` | [R1][R2] |
| Sorted set | `listpack` | Hơn `zset-max-listpack-entries` = 128 phần tử, hoặc giá trị dài hơn 64 byte | `skiplist` (tới 8.10); `btree` (8.12) | [R1][R2][M1] |
| Stream | (một dạng) | — | Radix tree, mỗi nút lá là một listpack | [R1] |

Hai chi tiết cần nhớ:

- **Xoá bớt phần tử thường không đưa object về dạng gọn, trừ list.** Khi một thao tác làm dạng gọn không còn giữ được, object được chuyển sang dạng đầy đủ [R1]. Hash, set, sorted set ở lại dạng đầy đủ khi bạn xoá phần tử bằng `HDEL`/`ZREM`; riêng list từ 7.2 tự chuyển `quicklist` về `listpack` khi co đủ nhỏ (lab: `LTRIM` trên 8.8.6 và 8.12.2 cho `listpack`, 7.0.15 vẫn `quicklist`). Nạp lại từ RDB thì encoding được chọn lại theo ngưỡng hiện tại. [M1]
- **Từ 8.2, tên key được nhúng chung khối với object**, nên ranh giới `embstr`/`raw` của một value trong keyspace không còn cố định 44 byte: lab trên 8.8.6 và 8.12.2 đo được tối đa 38, 31 và 21 byte cho tên key dài 3, 10 và 20 ký tự. [M1]
- Sorted set ở dạng đầy đủ gồm **hai chỉ mục**: một cấu trúc có thứ tự theo score (skiplist tới 8.10, B+ tree ở 8.12) và một bảng băm để tra `member → score`. [M1] `OBJECT ENCODING` in `skiplist` hoặc `btree`. Skiplist tự dựng từ đầu: [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]].

> [!tip] Hệ quả thiết kế
> Một triệu hash nhỏ (mỗi hash dưới 512 field ngắn) tốn ít RAM hơn nhiều so với cùng dữ liệu để thành hàng trăm triệu key string riêng lẻ, vì mỗi key cấp cao nhất phải trả chi phí một entry trong bảng key cộng một object header. Tài liệu tối ưu bộ nhớ của Redis khuyên chính kỹ thuật gom nhóm này. [R2]

---

## 4. Hết hạn và eviction: hai cơ chế khác nhau

Hai cơ chế này hay bị nhầm là một.

| | Hết hạn (expire) | Eviction |
|---|---|---|
| Kích hoạt bởi | TTL của key đã qua | Bộ nhớ vượt `maxmemory` |
| Chọn key nào | Key đã hết hạn | Theo `maxmemory-policy` |
| Mặc định | Luôn hoạt động | `noeviction`: không xoá gì, lệnh ghi thêm dữ liệu trả lỗi [R5][R8] |

**Hết hạn** chạy theo hai đường [R6]:

- *Thụ động:* khi một lệnh chạm vào key đã hết hạn, Redis xoá nó và coi như không tồn tại.
- *Chủ động:* định kỳ Redis lấy mẫu ngẫu nhiên các key có TTL và xoá những key đã hết hạn, để key không ai đọc vẫn biến mất.

Vì thế một key hết hạn **có thể còn nằm trong RAM một lúc**, nhưng bạn không bao giờ đọc được nó. Khi key hết hạn, master sinh một lệnh `DEL` ghi vào AOF và gửi cho replica; replica **không tự** xoá key hết hạn mà chờ `DEL` từ master. [R7]

**Eviction** dùng LRU/LFU **xấp xỉ**: Redis không giữ thứ tự LRU chính xác cho mọi key mà lấy mẫu vài key (`maxmemory-samples`, mặc định 5) và loại key "tệ nhất" trong mẫu. LFU dùng một bộ đếm xác suất kiểu Morris vài bit cho mỗi key, có suy giảm theo thời gian. [R5][R8] Các policy `volatile-*` chỉ xét key có TTL, và hành xử như `noeviction` nếu không key nào có TTL. [R5]

> [!warning] Cache mà để `noeviction`
> Mặc định `noeviction` hợp với Redis làm kho dữ liệu, không hợp làm cache: khi đầy, lệnh ghi bắt đầu lỗi. Cache nên đặt `maxmemory` và một policy `allkeys-*`. Bộ đệm replication và AOF **không** được tính vào `maxmemory`, nên phải chừa RAM cho chúng. [R5]

---

## 5. Persistence: RDB và AOF

![[Database-Mastery/assets/dbm-kv-01-redis-persistence.svg]]

### 5.1 RDB: ảnh chụp bằng `fork()` và copy-on-write

Redis gọi `fork()`. Tiến trình con nhìn thấy **đúng trạng thái bộ nhớ tại thời điểm fork** và ghi nó ra file tạm, xong thì thay file `dump.rdb` cũ. Tiến trình cha tiếp tục phục vụ client và không làm I/O đĩa cho việc này. [R3]

`fork()` **không** sao chép RAM: hệ điều hành cho hai tiến trình dùng chung các trang nhớ, và chỉ khi tiến trình cha **ghi** vào một trang thì trang đó mới được chép riêng (copy-on-write). Do đó:

- RAM phụ trội tỷ lệ với **lượng ghi trong lúc chụp**, không phải với kích thước dữ liệu.
- Bản thân lời gọi `fork()` có thể làm Redis khựng vài mili-giây, tới cỡ một giây với dataset lớn trên CPU yếu. [R3]
- Giữa hai lần chụp, dữ liệu mới chưa nằm trên đĩa: chết giữa chừng là mất **vài phút** ghi. [R3]

### 5.2 AOF: nhật ký lệnh

Mỗi lệnh ghi được nối vào file AOF; khởi động lại thì phát lại. Độ bền do `appendfsync` quyết định [R3]:

| Giá trị | Khi nào `fsync` | Mất tối đa khi máy sập |
|---|---|---|
| `always` | Sau mỗi lô lệnh, trước khi trả lời | Gần như không; chậm nhất |
| `everysec` (mặc định) | Mỗi giây | Khoảng 1 giây khi đĩa theo kịp; `fsync` bị treo lâu thì cửa sổ dài theo (KV-03, mục 6.3) |
| `no` | Hệ điều hành tự quyết | Tới hàng chục giây |

Từ **Redis 7.0**, AOF gồm nhiều file trong một thư mục: một file **base** (ảnh chụp từ lần rewrite gần nhất, mặc định ở định dạng RDB vì `aof-use-rdb-preamble yes`), các file **incr** (lệnh từ sau base), và một **manifest** liệt kê chúng. Khi rewrite, tiến trình con viết base mới, tiến trình cha mở incr mới, rồi manifest được đổi một cách nguyên tử. [R3][R8]

### 5.3 Dùng cái nào

Tài liệu Redis khuyên bật **cả hai** nếu cần độ an toàn dữ liệu cao; khi cả hai cùng bật, lúc khởi động Redis nạp AOF vì nó đầy đủ hơn. Chỉ RDB nếu chấp nhận mất vài phút. [R3] Lưu ý mặc định `appendonly no`: một Redis cài mặc định **chỉ có RDB**. [R8]

So với WAL của PostgreSQL ([[Database-Patterns/PostgreSQL/01-ACID-Internals]]): AOF `always` gần với `synchronous_commit = on`, còn `everysec` gần với việc chấp nhận mất một cửa sổ nhỏ để đổi lấy thông lượng.

---

## 6. Replication: bất đồng bộ theo mặc định

- Master **không chờ** replica khi xử lý lệnh ghi. (Từ 8.0, khi full resync, lệnh ghi mới được đệm ở phía replica qua một kênh riêng, xem KV-04.) Replica định kỳ báo lại nó đã nhận tới đâu. [R4]
- Mỗi master có một **replication ID** và một **offset** tăng theo từng byte của luồng nhân bản; cặp (ID, offset) xác định chính xác một phiên bản dataset. [R4]
- Replica mất kết nối rồi nối lại sẽ thử **partial resync** (`PSYNC`): master gửi phần còn thiếu từ **backlog**. Nếu backlog không còn đủ (mặc định `repl-backlog-size` chỉ 1 MB), phải **full resync**: master tạo RDB, đệm lệnh mới trong lúc đó, gửi RDB rồi gửi phần đệm. [R4][R8]
- `WAIT` cho phép client chờ N replica xác nhận, nhưng tài liệu nói rõ nó **không biến Redis thành hệ CP**: ghi đã được xác nhận vẫn có thể mất khi failover, chỉ là xác suất thấp hơn nhiều. [R4]
- `min-replicas-to-write` + `min-replicas-max-lag` khiến master từ chối ghi khi không đủ replica theo kịp; đây là cơ chế *best-effort*. [R4]

Đặt vào bản đồ nhất quán ở [[concepts/consistency-models-spectrum]]: Redis nhân bản mặc định cho *eventual consistency* giữa master và replica, đọc từ replica có thể thấy dữ liệu cũ.

---

## 7. Redis Cluster: 16384 slot

```
 slot = CRC16(key) mod 16384

 key "{user1000}.following" ──┐  chỉ băm phần trong {...}
 key "{user1000}.followers" ──┴─► cùng slot ⇒ cùng node ⇒ dùng được MSET, transaction, Lua

   node A: slot 0–5460      node B: slot 5461–10922      node C: slot 10923–16383
   (mỗi master có thể kèm replica)
```

- Keyspace chia thành **16384 hash slot**, `slot = CRC16(key) mod 16384`. Nếu key có `{...}` thì chỉ phần trong ngoặc được băm (*hash tag*), dùng để ép các key liên quan về cùng slot. [R13]
- Client hỏi sai node sẽ nhận `-MOVED <slot> <host:port>` và nên cập nhật bản đồ slot. Trong lúc đang di chuyển slot, client nhận `-ASK`: chỉ gửi **một** truy vấn đó sang node đích (kèm `ASKING`), không cập nhật bản đồ. [R13]
- Các node nói chuyện qua **cluster bus** ở cổng dữ liệu + 10000. Node không trả lời quá `NODE_TIMEOUT` bị đánh dấu `PFAIL`; khi đa số master cùng báo thì thành `FAIL`, và replica của nó xin phiếu từ các master để lên thay. [R13] Mặc định `cluster-node-timeout` là 15000 ms. [R8]
- **Lệnh nhiều key chỉ chạy khi mọi key cùng slot.** Cluster chỉ có database 0. [R13]

Đặc tả cluster liệt kê thẳng các tình huống **mất ghi đã xác nhận** [R13]:

1. Master xác nhận ghi rồi chết trước khi kịp gửi cho replica; replica được bầu lên.
2. Master cũ bị cô lập, sau đó nối lại và nhận ghi từ client còn giữ bản đồ cũ trước khi nó bị hạ xuống làm replica.
3. Ở phía thiểu số của một phân vùng mạng, ghi vẫn được nhận trong tối đa `NODE_TIMEOUT` rồi mới bị từ chối.

Kết luận thực dụng: Redis Cluster ưu tiên **sẵn sàng và tốc độ**, không cho bảo đảm kiểu Raft. Dữ liệu không được phép mất phải có bản ghi gốc ở nơi khác.

---

## 8. Phòng thí nghiệm 15 phút

> [!info] Kết quả dưới đây đã chạy thật
> Tôi đã chạy các lệnh này ngày 2026-12-23 trên **Redis 7.0.15** (bản đóng gói của Ubuntu 24.04), server khởi động mặc định với `--save ""`. Trên bản 7.2 trở lên, hai chỗ sẽ khác và được ghi chú riêng.

### Lab 1 — Nhìn encoding đổi trước mắt

```bash
redis-cli SET n 12345                 && redis-cli OBJECT ENCODING n      # int
redis-cli SET s44 $(printf 'a%.0s' $(seq 44)) && redis-cli OBJECT ENCODING s44   # embstr
redis-cli SET s45 $(printf 'a%.0s' $(seq 45)) && redis-cli OBJECT ENCODING s45   # raw

redis-cli HSET h f1 v1                && redis-cli OBJECT ENCODING h      # listpack
redis-cli HSET h big $(printf 'x%.0s' $(seq 65)) && redis-cli OBJECT ENCODING h  # hashtable (giá trị 65 byte > 64)

for i in $(seq 1 512); do echo "HSET h2 f$i v"; done | redis-cli > /dev/null
redis-cli OBJECT ENCODING h2          # listpack  (đúng 512 field)
redis-cli HSET h2 f513 v              && redis-cli OBJECT ENCODING h2     # hashtable (field thứ 513)

redis-cli SADD si 1 2 3               && redis-cli OBJECT ENCODING si     # intset
redis-cli SADD si abc                 && redis-cli OBJECT ENCODING si     # hashtable trên 7.0.15

redis-cli ZADD z 1 a                  && redis-cli OBJECT ENCODING z      # listpack
for i in $(seq 1 129); do echo "ZADD z2 $i m$i"; done | redis-cli > /dev/null
redis-cli OBJECT ENCODING z2          # skiplist  (129 > 128)

redis-cli RPUSH l a b c               && redis-cli OBJECT ENCODING l      # quicklist trên 7.0.15
redis-cli XADD st '*' k v             && redis-cli OBJECT ENCODING st     # stream
```

Kết quả tôi quan sát được, theo thứ tự: `int`, `embstr`, `raw`, `listpack`, `hashtable`, `listpack`, `hashtable`, `intset`, `hashtable`, `listpack`, `skiplist`, `quicklist`, `stream`.

> [!note] Khác biệt theo phiên bản
> - **Set:** từ 7.2 có thêm encoding `listpack` cho set nhỏ [R1]; lab trên 8.8.6 và 8.12.2: `SADD si abc` ra `listpack` thay vì `hashtable`.
> - **String và sorted set:** trên 8.8.6 và 8.12.2, `s44` ra `raw` (vì tên key được nhúng chung, mục 3.2); trên 8.12.2, `z2` ra `btree`. [M1]
> - **List:** trên 7.0.15 list 3 phần tử vẫn báo `quicklist`, không khớp dòng "Redis >= 7.0" của trang `OBJECT ENCODING` [R1]; trên 8.8.6 và 8.12.2 báo `listpack`. [M1]

### Lab 2 — Kiểm tra mặc định của chính server bạn

```bash
for k in maxmemory-policy maxmemory-samples appendonly appendfsync io-threads \
         hash-max-listpack-entries hash-max-listpack-value zset-max-listpack-entries \
         set-max-intset-entries list-max-listpack-size repl-backlog-size aof-use-rdb-preamble; do
  printf '%-28s %s\n' "$k" "$(redis-cli CONFIG GET $k | tail -1)"
done
```

Trên 7.0.15 tôi nhận được: `noeviction`, `5`, `no`, `everysec`, `1`, `512`, `64`, `128`, `512`, `-2`, `1048576`, `yes`.

### Lab 3 — AOF nhiều phần

```bash
redis-cli CONFIG SET appendonly yes
sleep 2 && redis-cli SET k v
ls "$(redis-cli CONFIG GET dir | tail -1)/appendonlydir"
# appendonly.aof.1.base.rdb   appendonly.aof.1.incr.aof   appendonly.aof.manifest
```

Ba file đúng như hình ở mục 5: base (định dạng RDB), incr, manifest.

### Lab 4 — Cảm nhận "một lệnh chậm chặn tất cả" (chỉ chạy ở máy thử)

```bash
# cửa sổ 1: đo độ trễ liên tục
redis-cli --latency
# cửa sổ 2: nạp 2 triệu key rồi gọi KEYS
redis-cli DEBUG POPULATE 2000000
redis-cli KEYS '*' > /dev/null
```

Tôi **chưa chạy** lab 4 trong đợt này. Kỳ vọng: độ trễ ở cửa sổ 1 nhảy vọt đúng lúc `KEYS` chạy. Thay `KEYS` bằng vòng lặp `SCAN` để thấy độ trễ phẳng lại. (`DEBUG POPULATE` có thể bị tắt trên một số bản dựng; khi đó nạp dữ liệu bằng pipeline.)

---

## 9. Quy tắc thực hành

- **Cache phải có trần bộ nhớ và policy.** Đặt `maxmemory` + `allkeys-lru` hoặc `allkeys-lfu`; không để mặc định `noeviction`. Thiết kế sẵn cho trường hợp cache lệch so với database gốc (TTL, vô hiệu hoá khi dữ liệu gốc đổi).
- **Gom thuộc tính của một thực thể vào một hash.** Dùng **một hash** (`HSET order:1001 status ... owner ...`) thay vì nhiều key string rời: giữ được dạng listpack, tiết kiệm RAM, và hết hạn cả cụm bằng một TTL.
- **Lock và lease cần fencing token.** Redis nhân bản bất đồng bộ nên lock có thể "bị mất" sau failover, khi đó hai bên cùng tin mình đang giữ lock. Bắt buộc có fencing token (số tăng dần cấp kèm lock) và kiểm tra nó ở phía tài nguyên được bảo vệ. Nếu lock bảo vệ tính đúng của dữ liệu, cân nhắc đặt lock ngay trong database giữ bản ghi gốc.
- **Không dùng `KEYS` trong code chạy production**, kể cả cho việc xoá cache theo tiền tố. Dùng `SCAN`, hoặc thiết kế key để xoá bằng một hash/tag.
- **Trên Cluster:** đặt hash tag theo đơn vị nghiệp vụ (`{order:1001}:meta`, `{order:1001}:items`) để các thao tác nhiều key của cùng một thực thể chạy được.
- **Xoá key lớn bằng `UNLINK`** thay vì `DEL` để việc giải phóng bộ nhớ không chặn luồng chính.
- **Redis không phải bản ghi gốc.** Mọi thứ trong Redis phải dựng lại được từ database giữ bản ghi gốc.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Redis single-threaded nên chỉ dùng một core?"
> Thực thi lệnh dùng một luồng, nhưng tiến trình còn có I/O threads (nếu bật), luồng nền, và tiến trình con khi chụp RDB hoặc viết lại AOF. Để dùng nhiều core cho **thực thi lệnh**, phải chạy nhiều instance (Cluster).

> [!question]- "Bật `io-threads` là lệnh chạy song song?"
> Không. Chỉ đọc socket, parse và ghi trả lời là song song; lệnh vẫn thực thi tuần tự trên luồng chính. [R9]

> [!question]- "`fork()` nhân đôi RAM?"
> Không. Trang nhớ được dùng chung, chỉ trang bị ghi trong lúc chụp mới được chép. RAM phụ trội phụ thuộc tốc độ ghi. [R3]

> [!question]- "Bật AOF là không mất dữ liệu?"
> Với `everysec` (mặc định) có thể mất khoảng một giây. Chỉ `always` mới `fsync` trước khi trả lời, và chậm hơn rõ rệt. [R3]

> [!question]- "Có replica là an toàn?"
> Replica bảo vệ khỏi mất máy, nhưng nhân bản bất đồng bộ nên ghi mới nhất có thể chưa tới replica lúc master chết. `WAIT` giảm xác suất chứ không loại trừ. [R4]

> [!question]- "Key hết hạn là RAM được trả ngay?"
> Key không còn đọc được ngay khi hết hạn, nhưng có thể còn nằm trong RAM cho tới khi bị chạm tới hoặc bị vòng lấy mẫu chủ động quét trúng. [R6]

> [!question]- "MULTI/EXEC giống transaction của PostgreSQL?"
> Nó bảo đảm các lệnh trong khối chạy liền nhau không bị lệnh khác chen vào, nhưng **không có rollback** khi một lệnh lỗi lúc chạy (KV-05, mục 2.1: tài liệu transaction và lab).

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Hash có 300 field, mỗi giá trị 20 byte. Thêm một field có giá trị 100 byte. Chuyện gì xảy ra với encoding?
> Chuyển từ `listpack` sang `hashtable` vì có giá trị vượt `hash-max-listpack-value` (64). Sau đó dù xoá field đó, hash không tự quay lại `listpack`.

> [!question]- Câu 2. Redis 32 GB dữ liệu, đang nhận 50 nghìn lệnh ghi mỗi giây. Chụp RDB mất 2 phút. Vì sao RAM đo được tăng mạnh trong 2 phút đó?
> Mỗi trang bị ghi trong lúc tiến trình con còn sống đều bị chép riêng (copy-on-write). Ghi dày và rải khắp keyspace thì số trang bị chép tiến gần tổng số trang.

> [!question]- Câu 3. Replica mất mạng 30 giây rồi nối lại. Điều gì quyết định nó partial resync hay full resync?
> Offset của nó còn nằm trong **backlog** của master hay không (và replication ID còn khớp). Backlog mặc định 1 MB rất dễ bị ghi đè khi ghi nhiều; tăng `repl-backlog-size` để tránh full resync.

> [!question]- Câu 4. `MSET user:1:name A user:2:name B` trên Cluster bị lỗi. Sửa thế nào?
> Hai key rơi vào hai slot khác nhau. Hoặc tách thành hai lệnh, hoặc dùng hash tag nếu chúng thật sự thuộc cùng một đơn vị (`{user:1}:name`, `{user:1}:email`).

> [!question]- Câu 5. Cache Redis đầy và ứng dụng bắt đầu nhận lỗi khi `SET`. Nguyên nhân khả dĩ nhất?
> `maxmemory-policy` đang là `noeviction` (mặc định), hoặc là một policy `volatile-*` trong khi các key không có TTL.

> [!question]- Câu 6. Vì sao replica không tự xoá key hết hạn?
> Để master và replica luôn áp cùng một chuỗi thay đổi: master sinh `DEL` khi key hết hạn và gửi cho replica. Replica chỉ ẩn key đã hết hạn logic khỏi lệnh đọc.

---

## 12. Checklist thực hành

- [ ] Biết Redis của mình đang là cache hay kho dữ liệu, và `maxmemory` + `maxmemory-policy` khớp vai đó.
- [ ] Biết đang bật RDB, AOF hay cả hai (`CONFIG GET appendonly`, `CONFIG GET save`), và `appendfsync` là gì.
- [ ] Không có `KEYS`, `SMEMBERS`/`HGETALL` trên tập lớn, hay Lua script dài trong đường nóng; theo dõi bằng `SLOWLOG GET`.
- [ ] Đã đo RAM phụ trội lúc `BGSAVE` ở tải cao và chừa đủ RAM.
- [ ] `repl-backlog-size` đủ lớn cho thời gian mất kết nối dự kiến.
- [ ] Mọi lock trên Redis đều có fencing token hoặc chấp nhận được việc hai bên cùng giữ lock.
- [ ] Trên Cluster: quy ước hash tag được viết thành tài liệu.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Mô hình I/O: [[concepts/event-loop-model]] · [[concepts/io-models-deep-dive]] · [[concepts/memory-hierarchy-cpu-cache]]
- Cấu trúc dữ liệu: [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]] · [[concepts/probabilistic-data-structures]]
- Dùng cùng PostgreSQL: [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]] · [[concepts/caching-strategies-comprehensive]]
- Lock và lease: [[Deep-Research-Articles/04-Chon-co-che-khoa-bi-quan-dung-bai-toan]] · [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]]
- Nhất quán: [[concepts/consistency-models-spectrum]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Danh sách encoding theo kiểu; `embstr` tới 44 byte; listpack thay ziplist từ 7.0; set listpack từ 7.2; chuyển đổi tự động khi dạng gọn không giữ được | R1 |
| Ngưỡng mặc định 512 / 64 / 128 / 512 / 128; kỹ thuật gom key vào hash để tiết kiệm RAM | R2 (và đã kiểm bằng `CONFIG GET` trên 7.0.15) |
| RDB dùng fork + copy-on-write; `fork` có thể làm khựng; `appendfsync` ba mức, mặc định `everysec`; AOF nhiều phần từ 7.0; quy trình rewrite; khuyến nghị dùng cả hai | R3 |
| Nhân bản bất đồng bộ; replication ID + offset; PSYNC và backlog; full sync; `WAIT` không làm Redis thành CP; `min-replicas-to-write` best-effort; replica không tự expire | R4 |
| Danh sách policy; LRU xấp xỉ bằng lấy mẫu; LFU bộ đếm Morris; eviction kích hoạt khi lệnh thêm dữ liệu; bộ đệm replication/AOF không tính vào `maxmemory` | R5 |
| Hết hạn thụ động và chủ động; key hết hạn có thể còn trong RAM | R6 |
| Khi key hết hạn, `DEL` được ghi vào AOF và gửi cho replica | R7 |
| Mặc định trong `redis.conf` (nhánh 8.8): `noeviction`, `maxmemory-samples 5`, `appendonly no`, `appendfsync everysec`, `aof-use-rdb-preamble yes`, `repl-backlog-size 1mb`, `cluster-node-timeout 15000`, `io-threads` tắt | R8 |
| I/O threads có từ 6.0; cài đặt mới ở Redis 8: gán client cho I/O thread, luồng chính vẫn thực thi lệnh | R9, R10 |
| Redis 8.0 GA tháng 5/2025, thêm AGPLv3, gộp module, vector set | R10 |
| Bảng phiên bản hỗ trợ và ngày EOL | R11 |
| 8.10 GA tháng 7/2026; 8.12.0 GA tháng 11/2026 | R12 |
| 16384 slot, CRC16, hash tag, MOVED/ASK, cluster bus +10000, PFAIL/FAIL, bầu replica, ba tình huống mất ghi, lệnh nhiều key cùng slot, chỉ database 0 | R13 |
| Valkey 8.0 I/O threading bất đồng bộ; 8.1 hash table mới; 9.1 | V1, V2, V3 |
| Hai chỉ mục của sorted set và B+ tree ở 8.12; luồng nền `bio`; nhúng tên key từ 8.2; list co về `listpack`; chọn lại encoding khi nạp RDB | M1 và lab 2026-12-24 |
| `MULTI/EXEC` không rollback | Tài liệu transaction và lab (xem KV-05) |
| Kết quả lab 1–3 | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |

### Danh mục nguồn

- **R1** — Redis docs, `OBJECT ENCODING`: https://redis.io/docs/latest/commands/object-encoding/
- **R2** — Redis docs, *Memory optimization*: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/
- **R3** — Redis docs, *Persistence*: https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/
- **R4** — Redis docs, *Replication*: https://redis.io/docs/latest/operate/oss_and_stack/management/replication/
- **R5** — Redis docs, *Key eviction*: https://redis.io/docs/latest/develop/reference/eviction/
- **R6** — Redis docs, *Keys and values* (mục How Redis expires keys): https://redis.io/docs/latest/develop/using-commands/keyspace/
- **R7** — Redis docs, `EXPIRE` (phụ lục Redis expires): https://redis.io/docs/latest/commands/expire/
- **R8** — `redis.conf` nhánh 8.8: https://raw.githubusercontent.com/redis/redis/8.8/redis.conf
- **R9** — Redis blog, *Redis 8.0-M03 is out*: https://redis.io/blog/redis-8-0-m03-is-out-even-more-performance-new-features/
- **R10** — Redis blog, *Redis 8 GA*: https://redis.io/blog/redis-8-ga/ · trang giấy phép: https://redis.io/de/legal/licenses/
- **R11** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **R12** — Redis Open Source release notes: https://redis.io/docs/latest/operate/oss_and_stack/stack-with-enterprise/release-notes/redisce/redisos-8.8-release-notes/
- **R13** — Redis docs, *Cluster specification*: https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- **M1** — Mã nguồn Redis theo tag (`object.c`, `bio.c`, `t_zset.c`, `zset_btree.c`, `t_list.c`, `rdb.c`): https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.2.0 (chỉ `object.c`: https://raw.githubusercontent.com/redis/redis/8.2.0/src/object.c) · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2
- **V1** — Valkey blog, *Valkey 8.0*: https://valkey.io/blog/valkey-8-0-0-rc1/
- **V2** — Valkey blog, *Valkey 8.1*: https://valkey.io/blog/valkey-8-1-0-ga/
- **V3** — Valkey blog, *Valkey 9.1*: https://valkey.io/blog/valkey-9-1-delivers-improvements-in-security-performance-and-more/

> Lưu ý trung thực: (1) Trang `redis.conf` và trang `EXPIRE` rất dài, công cụ đọc của tôi chỉ lấy được một phần, nên các mặc định `hz`, `lfu-log-factor`, `lfu-decay-time` **không** được nêu trong bài. (2) Tài liệu hiện hành không còn ghi con số cụ thể của vòng hết hạn chủ động (bao nhiêu lần mỗi giây, lấy mẫu bao nhiêu key), nên bài chỉ mô tả định tính. (3) Lab chạy trên 7.0.15, không phải 8.x; hai điểm khác biệt đã ghi ở mục 8. (4) Trang eviction hiện liệt kê thêm policy `allkeys-lrm`/`volatile-lrm` và một cơ chế bảo vệ key từ 8.12 mà bài này chưa bàn tới.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|KV-02 Redis: cấu trúc dữ liệu bên trong]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17 Quản lý bộ nhớ và thay trang]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|KV-02 Redis: cấu trúc dữ liệu bên trong]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
