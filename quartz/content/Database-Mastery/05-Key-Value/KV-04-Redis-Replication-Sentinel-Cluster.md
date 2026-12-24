---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, redis, valkey, key-value, replication, psync, sentinel, cluster, failover, split-brain, consistency, learning]
aliases: [Redis replication internals, Redis PSYNC backlog, Redis Sentinel failover, Redis Cluster epoch, Redis split-brain, Redis WAIT WAITAOF, Redis mất ghi khi failover]
---

# KV-04 — Redis: replication, Sentinel và Cluster

> **Bài này dành cho ai?** Bạn đã chạy Redis có replica, có thể cả Sentinel hoặc Cluster, và muốn biết chính xác: replica bắt kịp bằng cách nào, ai quyết định failover, và trong những khoảng thời gian nào một lệnh ghi đã trả `OK` vẫn biến mất. Mọi kịch bản trong bài tôi đều chạy lại trên máy thật.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài trước: [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau]]. Tổng quan: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Replica mất kết nối 30 giây rồi nối lại: điều kiện chính xác để nó chỉ nhận phần thiếu là gì?
> 2. Vì sao sau failover một instance có **hai** replication ID?
> 3. Sentinel: `quorum` quyết định việc gì, còn **đa số** quyết định việc gì?
> 4. Trong Redis Cluster, `currentEpoch` và `configEpoch` khác nhau thế nào, và "failover cuối cùng thắng" nghĩa là gì?
> 5. `-ASK` khác `-MOVED` ra sao, và vì sao `MGET` có thể trả `TRYAGAIN` giữa lúc di chuyển slot?
> 6. `WAIT 1 500` trả về `1`. Lệnh ghi đó đã an toàn chưa?

> [!summary] TL;DR (8 dòng)
> 1. Luồng nhân bản là một **dòng byte** các lệnh ghi; mỗi vị trí trong dòng được định danh bằng cặp (replication ID, offset).
> 2. Nối lại: replica gửi `PSYNC <replid> <offset>`. ID khớp **và** offset còn trong backlog thì nhận phần thiếu; không thì **full resync** (fork + RDB).
> 3. Replica được thăng cấp sinh ID mới và giữ ID cũ làm ID phụ, để các replica khác chuyển sang nó mà không phải full resync.
> 4. Nhân bản **bất đồng bộ**: master trả `OK` trước khi replica nhận. `WAIT`/`WAITAOF` thu hẹp chứ không đóng được cửa sổ mất ghi.
> 5. **Sentinel**: `quorum` Sentinel đồng ý thì master bị coi là chết (`ODOWN`); nhưng phải có **đa số** Sentinel bỏ phiếu mới được failover.
> 6. **Cluster**: các node tự gossip; master bị đa số master khác báo lỗi thì thành `FAIL`; replica xin phiếu của các master; cấu hình có `configEpoch` cao hơn thắng.
> 7. Di chuyển slot kiểu cổ điển là từng key một (8.4+ có thêm `CLUSTER MIGRATION` nguyên tử): trong lúc đó client gặp `-ASK`, lệnh nhiều key có thể gặp `-TRYAGAIN`.
> 8. Cả Sentinel lẫn Cluster đều là hệ **nhất quán cuối cùng, failover cuối cùng thắng**: ghi ở phía thua bị xoá.

---

## 0. Ẩn dụ: sổ gốc và các bản chép

Một phòng công chứng có một **sổ gốc** và vài thư ký ngồi chép lại từng dòng vào sổ của mình.

| Ở phòng công chứng | Trong Redis |
|---|---|
| Người giữ sổ gốc đóng dấu "xong" ngay khi viết, không chờ thư ký chép | Nhân bản bất đồng bộ |
| Mỗi dòng có số thứ tự; thư ký vắng mặt quay lại nói "tôi chép tới dòng 3008" | `PSYNC <replid> <offset>` |
| Người giữ sổ chỉ nhớ 50 dòng gần nhất để đọc lại | Replication backlog |
| Vắng quá lâu thì phải photo lại cả cuốn | Full resync |
| Người giữ sổ nghỉ; ba giám sát viên biểu quyết chọn thư ký lên thay | Sentinel |
| Người cũ quay lại, những dòng ông ta viết riêng trong lúc bị nhốt ngoài cửa bị xé bỏ | Dữ liệu phân nhánh bị xoá: "failover cuối cùng thắng" |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Lab chạy trên **Redis 7.0.15**. Mặc định lấy từ `redis.conf` nhánh 7.0: `repl-diskless-sync yes`, `repl-backlog-size 1mb`, `cluster-node-timeout 15000`. [N4]
> - `WAITAOF` có từ **7.2**; trên 7.0.15 lệnh này báo `unknown command`. [N5]
> - Bản GA mới nhất của Redis Open Source trong bảng phiên bản là 8.12; Valkey đã có 9.2. [N6][N7] Các cơ chế trong bài (PSYNC, Sentinel, cluster bus, epoch) là phần chung ở mức khái niệm.
> - **Redis 8.x đổi hai điểm:** full resync dùng kênh RDB riêng (`repl-rdb-channel`, mặc định bật; mục 1.3) và từ 8.4 có di chuyển slot nguyên tử (`CLUSTER MIGRATION`; mục 4.5). [M1]
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 1. Replication: một dòng byte có định danh

### 1.1 Replication ID và offset

- Mỗi master có một **replication ID**: chuỗi giả ngẫu nhiên đại diện cho **một dòng lịch sử** của dataset. [N1]
- **Offset** tăng theo từng byte của luồng nhân bản được sinh ra, kể cả khi không có replica nào đang nối. [N1]
- Cặp (ID, offset) xác định chính xác một phiên bản dataset: hai instance cùng ID, cùng offset thì có cùng dữ liệu. [N1]

Lab, `INFO replication` trên master ngay sau khi replica nối vào:

```
role:master  connected_slaves:1
slave0:ip=127.0.0.1,port=6413,state=online,offset=0,lag=0
master_replid:eca072365ff2e5a544a896cf896b472e061d03a4
master_replid2:0000000000000000000000000000000000000000
master_repl_offset:0   second_repl_offset:-1
repl_backlog_active:1  repl_backlog_size:1048576  repl_backlog_first_byte_offset:1
```

Thứ được truyền đi là **lệnh ghi ở dạng giao thức Redis**, giống nội dung AOF. Hệ quả: nhân bản của Redis là **logic** (phát lại lệnh), không phải vật lý như streaming replication của PostgreSQL (chép WAL ở mức trang). Lệnh không tất định phải được viết lại thành dạng tất định trước khi lan truyền; ví dụ key hết hạn hoặc bị evict trên master sinh ra một lệnh `DEL` gửi cho replica, và replica không tự làm hết hạn key. [N1]

### 1.2 PSYNC: phần thiếu hay toàn bộ

![[Database-Mastery/assets/dbm-kv-04-psync-partial-full.svg]]

Replica nối lại và gửi `PSYNC` kèm ID và offset nó đang có. Master trả lời theo hai điều kiện [N1]:

1. **ID có được master biết không?** (ID chính, hoặc ID phụ trong phạm vi offset hợp lệ.)
2. **Phần từ offset đó trở đi còn trong backlog không?**

Cả hai đúng: **partial resync**, master gửi đúng phần thiếu. Một trong hai sai: **full resync**.

**Backlog** là một vòng đệm kích thước cố định trên master (`repl-backlog-size`, mặc định 1 MB), chứa những byte cuối cùng của luồng nhân bản. Nó được giải phóng sau `repl-backlog-ttl` (3600 giây) kể từ khi replica cuối cùng rời đi. [N4] Thời gian mất kết nối tối đa mà replica còn partial resync được xấp xỉ bằng `kích thước backlog / tốc độ ghi tính bằng byte mỗi giây`.

Lab cho cả hai nhánh:

```
# Ngắt kết nối replica trong chốc lát (CLIENT KILL TYPE replica):
master : Partial resynchronization request from 127.0.0.1:6413 accepted. Sending 0 bytes of backlog starting from offset 3008.
replica: Trying a partial resynchronization (request eca0…03a4:3008).  →  Successful partial resynchronization with master.

# Đóng băng replica, ghi 8 MB vào master (backlog 1 MB), ngắt kết nối rồi cho replica chạy lại:
master : Unable to partial resync with replica 127.0.0.1:6413 for lack of backlog (Replica request was: 3008).
master : Starting BGSAVE for SYNC with target: replicas sockets
INFO stats: sync_full:2  sync_partial_ok:1  sync_partial_err:1
```

### 1.3 Full resync, từng bước

1. Master `fork()` và tạo RDB (một lần cho mọi replica đang chờ). [N1]
2. Trong lúc đó mọi lệnh ghi mới được **đệm** cho từng replica.
3. RDB được chuyển sang replica.
4. Replica **xoá dataset cũ** rồi nạp RDB (log lab: `MASTER <-> REPLICA sync: Flushing old data`).
5. Master gửi phần đệm, sau đó là luồng lệnh bình thường. [N1]

**Từ 8.0 (kênh RDB riêng).** Replica mở hai kết nối: một nhận RDB, một nhận luồng lệnh mới, và phần đệm ở bước 2 nằm **ở replica** (`replica-full-sync-buffer-limit`, mặc định theo `client-output-buffer-limit replica`) thay vì dồn trên master. Lab 8.8.6 và 8.12.2 ghi log `Full sync will continue with dedicated rdb channel`. Các bước đánh số ở trên mô tả 7.0. [M1]

**Diskless.** Thay vì ghi RDB ra đĩa rồi đọc lại, tiến trình con gửi RDB **thẳng vào socket** của replica. Mặc định 7.0 là `repl-diskless-sync yes`; master chờ `repl-diskless-sync-delay` (5 giây) để gom các replica tới cùng lúc vào chung một lần truyền. [N1][N4] Log lab: `Streamed RDB transfer with replica … succeeded (socket)`. Phía replica mặc định vẫn ghi RDB xuống đĩa rồi mới nạp (`repl-diskless-load disabled`). [N4]

Full resync đắt ở cả hai đầu: master trả chi phí `fork` và copy-on-write (bài KV-03), replica ngừng phục vụ dữ liệu mới trong lúc nạp.

### 1.4 Hai replication ID sau failover

Khi một replica được thăng cấp, nó [N1]:

- sinh **ID chính mới**, vì từ đây là một dòng lịch sử mới. Nếu giữ ID cũ, master cũ còn sống ở bên kia phân vùng mạng sẽ có **cùng ID và offset nhưng khác dữ liệu**, phá vỡ ý nghĩa của cặp định danh;
- giữ ID của master cũ làm **ID phụ**, kèm offset tại thời điểm chuyển. Replica khác nối sang với ID cũ và offset không vượt quá mốc đó vẫn được partial resync.

Lab, sau `REPLICAOF NO ONE` trên replica:

```
role:master
master_replid :74bf6870fbae3dd7ef749a016a99f4dfe1663ae8      ← mới
master_replid2:eca072365ff2e5a544a896cf896b472e061d03a4      ← ID của master cũ
master_repl_offset:8003159   second_repl_offset:8003160
```

Một chi tiết vận hành: replica tắt bằng `SHUTDOWN` lưu thông tin nhân bản vào RDB nên khởi động lại vẫn partial resync được; replica khởi động lại từ **AOF** thì không. [N1]

---

## 2. Bất đồng bộ nghĩa là gì, chính xác

Master thực thi lệnh, trả lời client, **rồi** mới đưa lệnh vào luồng nhân bản. Replica báo lại offset đã xử lý mỗi giây. [N1] Ba công cụ để siết lại:

| Công cụ | Cơ chế | Bảo đảm thật sự |
|---|---|---|
| `WAIT numreplicas timeout` | Chặn client tới khi đủ N replica xác nhận đã nhận các lệnh ghi **của chính kết nối này**, hoặc hết thời gian | Trả về số replica đã xác nhận. Không làm Redis thành hệ CP: ghi đã xác nhận vẫn có thể mất khi failover [N1] |
| `WAITAOF numlocal numreplicas timeout` (≥ 7.2) | Như trên nhưng chờ **`fsync` vào AOF**, cục bộ và/hoặc trên replica | Trả về hai con số; client phải tự kiểm. Cũng không làm Redis nhất quán mạnh [N5] |
| `min-replicas-to-write N` + `min-replicas-max-lag M` | Master từ chối ghi nếu không có đủ N replica với độ trễ ≤ M giây | Best-effort: giới hạn **cửa sổ** mất ghi, không bảo đảm một lệnh cụ thể đã tới replica [N1] |

Ba quan sát từ lab:

- `WAIT` gắn với **kết nối**. Gọi `SET` từ một kết nối rồi `WAIT 1 500` từ kết nối khác trả `1` ngay cả khi replica đang đứng hình, vì kết nối thứ hai chưa ghi gì. Gọi trên cùng kết nối với replica đã bị ngắt: trả `0` sau 500 ms.
- `min-replicas-max-lag 3`: sau khi replica đứng hình, master vẫn nhận ghi ở giây 1, 2, 3 (cột `lag` trong `INFO` tăng dần), tới giây thứ 4 mới trả `NOREPLICAS Not enough good replicas to write.` Ba giây ghi đó là cửa sổ không được bảo vệ.
- `SET lost yes` → `WAIT` trả `0` → master chết → replica lên thay: `GET lost` rỗng. Lệnh đã trả `OK`.

So với PostgreSQL: `WAIT 1` gần với `synchronous_commit = remote_write` ở chỗ chờ replica nhận, nhưng khác ở điểm cốt lõi: PostgreSQL chờ standby đồng bộ **trước khi** báo commit và trước khi phiên khác thấy commit đó; Redis đã áp dụng lệnh và các client khác đã thấy kết quả trước khi `WAIT` trả về. Ở cả hai, việc chọn **đúng** standby/replica để thăng cấp là của công cụ HA hoặc người vận hành: PostgreSQL không tự ngăn bạn promote một standby đang tụt lại.

---

## 3. Sentinel: ai quyết định failover

Sentinel là các tiến trình riêng, giám sát master và replica, tự phát hiện nhau qua kênh Pub/Sub `__sentinel__:hello` trên chính các instance Redis (gửi mỗi 2 giây). [N2]

### 3.1 Hai mức "chết"

- **SDOWN** (chủ quan): **một** Sentinel không nhận được trả lời hợp lệ cho `PING` trong `down-after-milliseconds`. [N2]
- **ODOWN** (khách quan): ít nhất `quorum` Sentinel cùng báo SDOWN. Chỉ áp dụng cho master. Đây là gossip, không phải đồng thuận. [N2]

### 3.2 Quorum không phải là đa số

Hai con số, hai việc khác nhau [N2]:

- **`quorum`**: số Sentinel cần đồng ý để **đánh dấu ODOWN và khởi động** một lần thử failover.
- **Đa số** (trên tổng số Sentinel đã biết): số phiếu cần để một Sentinel được **uỷ quyền thực hiện** failover.

Ví dụ trong tài liệu: 5 Sentinel, `quorum 2`. Hai Sentinel đủ để khởi động, nhưng người thực hiện cần 3 phiếu. Hệ quả: Sentinel **không bao giờ failover ở phía thiểu số** của một phân vùng. [N2]

Đó cũng là lý do cần ít nhất **ba** Sentinel trên ba máy hỏng độc lập. Với hai Sentinel, mất một máy là còn 1/2, không đủ đa số, không failover được. [N2]

### 3.3 Trình tự một lần failover

Lab: 1 master, 2 replica, 3 Sentinel, `quorum 2`, `down-after-milliseconds 2000`. `kill -9` master lúc `20:35:04.331`:

```
06.495–06.567  +sdown master mymaster 127.0.0.1 6412          (cả ba Sentinel, sau ~2,2 s)
06.620         +odown master mymaster 127.0.0.1 6412 #quorum 3/2
06.620         +new-epoch 1  →  +try-failover
06.630–06.647  +vote-for-leader 750bf530… 1                    (hai Sentinel bầu cho 750bf…, một tự bầu mình)
06.721         +elected-leader
06.783         +selected-slave slave 127.0.0.1:6414
07.479         +promoted-slave
07.559         +switch-master mymaster 127.0.0.1 6412 127.0.0.1 6414
```

Từ lúc master chết tới `+switch-master`: **3,2 giây**, trong đó 2,2 giây là chờ `down-after-milliseconds`.

Các quy tắc đằng sau [N2]:

- Sentinel thắng phiếu nhận một **configuration epoch** duy nhất cho lần failover này. Cấu hình mới được phát đi trên kênh hello; **epoch cao hơn luôn thắng**.
- Sentinel đã bầu cho người khác phải chờ `2 × failover-timeout` mới được thử lại cho cùng master.
- Chọn replica theo thứ tự: loại replica mất kết nối với master quá `down-after-milliseconds × 10` (cộng thời gian master đã ở SDOWN); ưu tiên `replica-priority` thấp hơn (0 = không bao giờ chọn); rồi offset nhân bản lớn hơn; cuối cùng run ID nhỏ hơn theo thứ tự từ điển.
- Sentinel tự **viết lại file cấu hình của nó**. Sau lab, file có `sentinel monitor mymaster 127.0.0.1 6414 2`, `sentinel config-epoch mymaster 1`, và các dòng `known-replica`, `known-sentinel`.

### 3.4 Master cũ quay lại

Tôi khởi động lại master cũ ngay sau failover. Nó lên với vai trò **master**, nhận `SET splitbrain 1` và trả `OK`. Khoảng 10 giây sau Sentinel gửi `REPLICAOF` (`+convert-to-slave`), nó full resync từ master mới, log `Flushing old data`, và key `splitbrain` biến mất. Một key khác tôi ghi vào master cũ **ngay trước** khi giết nó cũng không có trên master mới.

Tài liệu Sentinel gọi thẳng tên mô hình này: hệ **nhất quán cuối cùng** với hàm hợp nhất là "failover cuối cùng thắng"; dữ liệu của master cũ bị bỏ để khớp với master hiện tại. [N2]

![[Database-Mastery/assets/dbm-kv-04-split-brain-mat-ghi.svg]]

---

## 4. Redis Cluster: gossip, epoch và slot

### 4.1 Cluster bus và phát hiện lỗi

Mỗi node mở thêm một cổng **cluster bus** (mặc định cổng dữ liệu + 10000, hoặc `cluster-port`). Trên đó các node trao đổi ping/pong nhị phân kèm phần gossip về vài node khác. Mỗi giây một node ping vài node ngẫu nhiên, và ping thêm mọi node chưa liên lạc quá `NODE_TIMEOUT / 2`. [N3]

- **PFAIL**: một node không trả lời quá `NODE_TIMEOUT`. Chỉ là nhận định cục bộ. [N3]
- **FAIL**: một node đang coi đối tượng là PFAIL, khi thu được báo cáo PFAIL/FAIL về đối tượng đó từ **đa số master** trong khoảng `NODE_TIMEOUT × 2`, sẽ đánh dấu đối tượng là FAIL và phát tin FAIL cho mọi node. [N3]

### 4.2 Hai loại epoch

| | `currentEpoch` | `configEpoch` |
|---|---|---|
| Là gì | Đồng hồ logic 64 bit của cả cluster | Phiên bản cấu hình của **một master** |
| Tăng khi | Node thấy epoch cao hơn thì nhận theo; replica tăng nó khi mở bầu cử | Replica thắng bầu cử nhận một `configEpoch` mới, cao hơn mọi master |
| Dùng để | Đánh số các cuộc bầu cử; mỗi master chỉ bầu một lần mỗi epoch | Phân xử ai sở hữu slot: **`configEpoch` cao hơn thắng** |

Cả hai được ghi vào `nodes.conf` và `fsync` trước khi node tiếp tục. [N3]

### 4.3 Bầu cử replica

Khi master của nó ở trạng thái FAIL, replica [N3]:

1. Chờ `500 ms + ngẫu nhiên(0–500 ms) + REPLICA_RANK × 1000 ms`. Rank 0 là replica có offset mới nhất, nên replica có nhiều dữ liệu nhất thường xin phiếu trước.
2. Tăng `currentEpoch`, gửi `FAILOVER_AUTH_REQUEST` tới mọi master.
3. Master bỏ phiếu nếu: chưa bầu trong epoch này; master của replica đang FAIL; chưa bầu cho replica khác của cùng master trong `NODE_TIMEOUT × 2`. Từ chối thì im lặng.
4. Đủ phiếu của **đa số master**: replica tự thăng cấp, lấy `configEpoch` mới, phát pong để mọi node cập nhật bản đồ slot.

Lab (3 master, 1 replica, `cluster-node-timeout 3000`), `kill -9` master lúc `20:36:08.847`:

```
13.191  FAIL message received … about 984d879e…           (4,3 s sau khi chết)
13.266  Start of election delayed for 866 milliseconds (rank #0, offset 259).
14.172  Starting a failover election for epoch 5.
14.174  (master khác) Failover auth granted to 614e0f1b… for epoch 5
14.175  Failover election won: I'm the new master.  →  configEpoch set to 5 after successful failover
```

Tổng cộng **5,3 giây**. Ở giây thứ 5, lệnh gửi tới một master **khác** nhận `CLUSTERDOWN The cluster is down`: mặc định `cluster-require-full-coverage yes` khiến cả cluster ngừng phục vụ khi có slot không ai giữ. [N4]

### 4.4 Sở hữu slot: failover cuối cùng thắng

Mỗi node quảng bá các slot nó giữ kèm `configEpoch`. Node nhận áp dụng hai quy tắc [N3]:

1. Slot chưa có chủ mà có node nhận: gán cho node đó.
2. Slot đã có chủ, nhưng node khác quảng bá nó với `configEpoch` **cao hơn**: chuyển slot sang node đó.

Master cũ quay lại sau khi đã bị thay sẽ thấy mọi slot của mình bị giành bởi epoch cao hơn; mất slot cuối cùng thì nó tự thành replica của node đã lấy slot. [N3]

### 4.5 Di chuyển slot và `-ASK`

Slot được chuyển **từng key một** [N3]:

1. Đích: `CLUSTER SETSLOT <slot> IMPORTING <nguồn>`. Nguồn: `CLUSTER SETSLOT <slot> MIGRATING <đích>`.
2. Lặp: `CLUSTER GETKEYSINSLOT` rồi `MIGRATE` từng lô key.
3. `CLUSTER SETSLOT <slot> NODE <đích>` trên các node.

Đây là cách di chuyển cổ điển (7.0; từ 8.4 có thêm `CLUSTER MIGRATION`, xem 5.6). Trong khoảng giữa, slot ở trạng thái lai. Lab trên slot 1649, sau khi chuyển một trong hai key:

| Truy vấn | Trả lời |
|---|---|
| Key **chưa chuyển**, hỏi nguồn | Giá trị bình thường |
| Key **đã chuyển**, hỏi nguồn | `ASK 1649 127.0.0.1:6413` |
| Key đã chuyển, hỏi đích **không** có `ASKING` | `MOVED 1649 127.0.0.1:6412` (đích chưa chính thức giữ slot) |
| Key đã chuyển, hỏi đích sau `ASKING` | Giá trị |
| `MGET` hai key, một đã chuyển một chưa | `TRYAGAIN Multiple keys request during rehashing of slot` |
| Sau `SETSLOT … NODE`, hỏi nguồn | `MOVED 1649 127.0.0.1:6413` |

`-MOVED` nghĩa là "bản đồ của bạn cũ rồi, cập nhật đi"; `-ASK` nghĩa là "chỉ lần này, hỏi bên kia, **đừng** cập nhật bản đồ". [N3] Sau khi gán slot xong, `cluster_current_epoch` trong lab tăng từ 3 lên 4: node nhận slot lấy một `configEpoch` mới để quyền sở hữu của nó thắng.

Các lỗi còn lại mà client phải hiểu, cũng lấy từ lab: `MOVED 6368 127.0.0.1:6413` khi hỏi sai node, và `CROSSSLOT Keys in request don't hash to the same slot` khi `MSET user:1 a user:2 b`. Với hash tag, `{user:1000}:following` và `{user:1000}:followers` cùng rơi vào slot 1649.

---

## 5. Những vấn đề hóc búa

### 5.1 Ghi đã `OK` rồi biến mất: cửa sổ không bao giờ đóng

**Hiện tượng.** Lab Sentinel: `SET before 1` trả `OK`, vài mili-giây sau master bị giết; master mới không có key `before`.

**Nguyên nhân.** Trả lời client và lan truyền sang replica là hai bước tách rời (mục 2). Replica được bầu là replica "tốt nhất còn sống", không phải replica "có mọi lệnh đã xác nhận".

**Hệ thống xử lý tới đâu.** `WAIT N` cho client biết lệnh đã tới N replica. Nhưng: lệnh đã được áp dụng và nhìn thấy trước đó; hết thời gian không huỷ được lệnh; và không có gì bảo đảm replica được bầu nằm trong N replica đó. Tài liệu nói rõ `WAIT` không biến Redis thành hệ CP. [N1] Đặc tả Cluster liệt kê mất ghi đã xác nhận như một hành vi thuộc thiết kế. [N3]

**Phát hiện.** So `master_repl_offset` của master với `offset` từng replica trong `INFO replication`; theo dõi `lag`.

**Xử lý thực tế.** Coi Redis là nơi dữ liệu **dựng lại được**. Thao tác cần chắc chắn thì thiết kế idempotent và có bản ghi gốc ở hệ thống có đồng thuận hoặc commit đồng bộ.

### 5.2 Split-brain: master bị cô lập vẫn nhận ghi

**Hiện tượng.** Trong phân vùng mạng, client ở cùng phía với master cũ tiếp tục ghi thành công. Khi mạng nối lại, toàn bộ phần ghi đó bị xoá.

**Nguyên nhân.** Master không tham gia bầu cử nào và không tự biết mình đã bị thay. Lab cho thấy master cũ khởi động lại đã nhận ghi khoảng 10 giây trước khi bị hạ cấp, rồi `Flushing old data`.

**Hệ thống xử lý tới đâu.**
- Sentinel: tài liệu khuyên `min-replicas-to-write 1` + `min-replicas-max-lag 10` để master cô lập tự ngừng nhận ghi sau khoảng 10 giây. Đánh đổi: mất hết replica thì master cũng ngừng nhận ghi. [N2]
- Cluster: master ở phía thiểu số tự ngừng nhận ghi sau `NODE_TIMEOUT` không liên lạc được với đa số. [N3] Cửa sổ ghi mồ côi vì thế tối đa cỡ `NODE_TIMEOUT` (mặc định 15 giây).

**Giới hạn.** Cả hai chỉ **thu hẹp** cửa sổ. Lab `min-replicas-max-lag 3` cho thấy ba giây ghi vẫn được nhận.

**Xử lý thực tế.** Chọn `down-after-milliseconds`/`NODE_TIMEOUT` và `min-replicas-max-lag` như một cặp: thời gian master cô lập còn nhận ghi nên ngắn hơn thời gian phía bên kia cần để bầu master mới. Client cần làm mới địa chỉ master sau khi mất kết nối.

### 5.3 Vòng lặp full resync

**Hiện tượng.** Replica không bao giờ bắt kịp: full resync, sắp xong thì bị ngắt, full resync lại; master liên tục `fork`.

**Nguyên nhân.** Hai giới hạn nối nhau:
1. Backlog quá nhỏ so với tốc độ ghi, nên mọi lần đứt kết nối đều thành full resync (Lab: 8 MB ghi so với backlog 1 MB).
2. Trong lúc truyền RDB, lệnh mới dồn vào **output buffer** của replica trên master. Mặc định `client-output-buffer-limit replica 256mb 64mb 60`: vượt 256 MB, hoặc trên 64 MB liên tục 60 giây, master **cắt kết nối**. [N4] Dataset càng lớn, truyền càng lâu, buffer càng dễ vượt, và mỗi lần thử lại bắt đầu từ đầu.

**Phát hiện.** `sync_full` tăng đều, `sync_partial_err` tăng; log master lặp `Starting BGSAVE for SYNC`; `client_recent_max_output_buffer` lớn.

Trên 8.x, giới hạn (2) dịch sang phía replica nhờ kênh RDB riêng (mục 1.3) nên ít gặp hơn. [M1]

**Xử lý.** Tính `repl-backlog-size` theo công thức ở mục 1.2 với thời gian đứt kết nối muốn chịu được (hàng chục tới hàng trăm MB là bình thường với tải ghi cao). Nâng giới hạn output buffer cho lớp `replica` tương xứng với lượng ghi trong thời gian một lần full sync. Thêm replica mới vào lúc tải thấp.

### 5.4 Master không persistence tự khởi động lại xoá sạch replica

**Hiện tượng.** Master tắt persistence "cho nhanh", được trình quản lý tiến trình tự khởi động lại sau khi sập. Vài giây sau mọi replica rỗng.

**Nguyên nhân.** Master lên với dataset rỗng và **replication ID mới**. Replica nối lại, ID không khớp, full resync từ master rỗng, và bước 4 của full resync là xoá dữ liệu cũ. Với Sentinel, master có thể khởi động lại nhanh tới mức Sentinel không kịp nhận ra nó đã chết. [N1]

**Xử lý.** Tài liệu khuyên bật persistence trên cả master và replica; nếu không thể thì **tắt tự khởi động lại** của master. [N1]

### 5.5 Sentinel: `quorum` nhỏ không làm failover dễ hơn

**Hiện tượng.** 4 Sentinel chia đôi 2–2 qua hai trung tâm dữ liệu, `quorum 2`. Đứt liên kết: cả hai phía đều thấy `+odown`, không phía nào failover.

**Nguyên nhân.** `quorum` chỉ mở cửa cho việc *thử*; thực hiện cần đa số (3/4), mà không phía nào có. [N2] Đây là hành vi đúng: nếu được phép, cả hai phía sẽ có master riêng.

**Xử lý.** Số Sentinel lẻ, đặt ở ít nhất ba miền lỗi độc lập. Nhớ rằng Sentinel đếm đa số trên mọi Sentinel **từng biết**; Sentinel đã gỡ bỏ phải được xoá khỏi cấu hình các Sentinel còn lại.

Sentinel còn một cơ chế tự bảo vệ ít người biết: **TILT**. Nếu vòng timer của nó (khoảng 10 lần mỗi giây) thấy thời gian nhảy lùi hoặc trễ từ 2 giây trở lên (máy quá tải, đồng hồ bị chỉnh), Sentinel vẫn giám sát nhưng **ngừng hành động** cho tới khi có 30 giây bình thường. [N2] Sentinel chạy trên máy nghẽn tài nguyên vì thế có thể im lặng đúng lúc cần.

### 5.6 Di chuyển slot không nguyên tử

**Hiện tượng.** Trong lúc rebalance: lỗi `TRYAGAIN` rải rác trên lệnh nhiều key, độ trễ tăng, và một `MIGRATE` trên key rất lớn làm cả node nguồn khựng.

**Nguyên nhân.** Slot chuyển từng key (mục 4.5), nên có khoảng thời gian các key của cùng slot nằm ở hai node. `MIGRATE` là thao tác nguyên tử và **chặn cả hai instance** trong thời gian chuyển key [N8].

**Từ 8.4.** `CLUSTER MIGRATION IMPORT` chuyển cả dải slot: nguồn gửi snapshot rồi luồng thay đổi, tạm dừng ghi khi đích gần đuổi kịp, rồi đổi quyền sở hữu; client không đi qua giai đoạn `ASK` từng key như mục 4.5 (`cluster_asm.c`) [M1]. Tôi chưa chạy lab cho cơ chế này.

**Hệ thống xử lý tới đâu.** Lệnh một key luôn có câu trả lời đúng nhờ `-ASK`. Lệnh nhiều key mà các key đều còn ở một phía vẫn chạy; bị chia đôi thì `-TRYAGAIN`. [N3]

**Xử lý.** Client phải xử lý `ASK` (gửi `ASKING` rồi lệnh) và thử lại khi `TRYAGAIN`; hầu hết client cluster chính thống làm sẵn việc này. Tách big key trước khi rebalance (bài vận hành sẽ bàn cách tìm big key).

### 5.7 Thời gian phát hiện là sàn của thời gian ngừng

**Hiện tượng.** Master chết, ứng dụng lỗi 15–20 giây dù "có HA".

**Nguyên nhân.** Không failover nào bắt đầu trước khi hết thời gian chờ phát hiện: `down-after-milliseconds` (Sentinel) hoặc `NODE_TIMEOUT` (Cluster, mặc định 15 giây). Lab: 2 giây chờ → tổng 3,2 giây (Sentinel); 3 giây chờ → tổng 5,3 giây (Cluster). Tài liệu ước lượng phía đa số của Cluster hồi phục sau `NODE_TIMEOUT` cộng 1–2 giây. [N3]

**Đánh đổi.** Giảm thời gian chờ thì failover nhanh hơn nhưng dễ **failover nhầm** khi master chỉ khựng (một lần `fork` lớn, một lệnh chậm, một đợt swap), và mỗi lần failover nhầm lại là một cơ hội mất ghi.

**Xử lý.** Đo khoảng khựng xấu nhất của master (`latest_fork_usec`, slowlog) rồi đặt thời gian chờ lớn hơn vài lần. Trong Cluster, cân nhắc `cluster-require-full-coverage no` nếu chấp nhận phục vụ một phần keyspace khi một shard chết. [N4]

---

## 6. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **Redis 7.0.15**, mọi tiến trình trên cùng một máy (127.0.0.1), không có độ trễ mạng. "Đứng hình" một node được mô phỏng bằng `kill -STOP`, "chết" bằng `kill -9`. Tôi **không** tạo được phân vùng mạng thật (không có quyền chỉnh tường lửa), nên kịch bản master bị cô lập ở mục 5.2 được dựng gián tiếp bằng cách khởi động lại master cũ.

### Lab 1 — Partial và full resync

```bash
redis-server --port 6412 --save "" --repl-diskless-sync-delay 0 --daemonize yes
redis-server --port 6413 --save "" --replicaof "127.0.0.1 6412" --daemonize yes
redis-cli -p 6412 CLIENT KILL TYPE replica            # đứt chốc lát → partial
redis-cli -p 6412 INFO stats | grep sync_             # sync_full:1 sync_partial_ok:1

kill -STOP $(pgrep -f "redis-server.*:6413")          # replica đứng hình
head -c 3000000 /dev/urandom | base64 -w0 > big.txt
redis-cli -p 6412 -x SET big1 < big.txt; redis-cli -p 6412 -x SET big2 < big.txt   # 8 MB > backlog 1 MB
redis-cli -p 6412 CLIENT KILL TYPE replica; kill -CONT $(pgrep -f "redis-server.*:6413")
redis-cli -p 6412 INFO stats | grep sync_             # sync_full:2 sync_partial_ok:1 sync_partial_err:1
```

### Lab 2 — `WAIT`, `min-replicas`, và một lệnh ghi bị mất

```bash
printf 'SET w 1\nWAIT 1 500\n' | redis-cli -p 6412          # OK 1
redis-cli -p 6412 CONFIG SET min-replicas-to-write 1
redis-cli -p 6412 CONFIG SET min-replicas-max-lag 3
kill -STOP <pid replica>
# mỗi giây SET một lần: OK, OK, OK, rồi NOREPLICAS Not enough good replicas to write.
redis-cli -p 6412 CONFIG SET min-replicas-to-write 0
redis-cli -p 6412 CLIENT KILL TYPE replica
printf 'SET lost yes\nWAIT 1 500\n' | redis-cli -p 6412     # OK 0
kill -9 <pid master>; kill -CONT <pid replica>
redis-cli -p 6413 REPLICAOF NO ONE; redis-cli -p 6413 GET lost     # (nil)
```

### Lab 3 — Sentinel

Ba file cấu hình, mỗi file:

```
port 6415
sentinel monitor mymaster 127.0.0.1 6412 2
sentinel down-after-milliseconds mymaster 2000
sentinel failover-timeout mymaster 10000
sentinel parallel-syncs mymaster 1
```

Khởi động bằng `redis-server <file> --sentinel`, giết master, đọc log Sentinel (kết quả ở mục 3.3 và 3.4). `SENTINEL get-master-addr-by-name mymaster` đổi từ `6412` sang `6414`.

### Lab 4 — Cluster 3 master + 1 replica

Trên **8.12.2**, node không khởi động nếu cluster bus không có TLS; trong máy thử phải thêm `--cluster-bus-port-protected-mode no`, còn production thì bật `tls-cluster` hoặc chặn cổng bằng tường lửa trước khi tắt bảo vệ này. [M1]

```bash
for i in 0 1 2 3; do p=$((6412+i)); redis-server --port $p --cluster-enabled yes \
  --cluster-port $((6416+i)) --cluster-node-timeout 3000 --dir n$p --save "" --daemonize yes; done
redis-cli -p 6412 CLUSTER ADDSLOTSRANGE 0 5460
redis-cli -p 6413 CLUSTER ADDSLOTSRANGE 5461 10922
redis-cli -p 6414 CLUSTER ADDSLOTSRANGE 10923 16383
for i in 1 2 3; do redis-cli -p 6412 CLUSTER MEET 127.0.0.1 $((6412+i)) $((6416+i)); done
redis-cli -p 6415 CLUSTER REPLICATE $(redis-cli -p 6412 CLUSTER MYID)
redis-cli -p 6412 CLUSTER KEYSLOT "{user:1000}:following"      # 1649
# Di chuyển slot 1649 từ 6412 sang 6413:
redis-cli -p 6413 CLUSTER SETSLOT 1649 IMPORTING <id 6412>
redis-cli -p 6412 CLUSTER SETSLOT 1649 MIGRATING <id 6413>
redis-cli -p 6412 MIGRATE 127.0.0.1 6413 "{user:1000}:following" 0 1000
redis-cli -p 6412 GET "{user:1000}:following"                  # ASK 1649 127.0.0.1:6413
printf 'ASKING\nGET {user:1000}:following\n' | redis-cli -p 6413      # OK a
```

Giết master 6412: kết quả ở mục 4.3. Sau failover `CLUSTER NODES` cho thấy 6415 là `master` với `configEpoch` 5, node cũ mang cờ `master,fail`.

---

## 7. Hiểu lầm thường gặp

> [!question]- "`WAIT 1` trả 1 nghĩa là lệnh ghi an toàn"
> Nó nghĩa là một replica đã nhận. Replica khác có thể được bầu, và chưa có gì được `fsync`. [N1]

> [!question]- "`WAIT` hết thời gian thì lệnh ghi bị huỷ"
> Không. Lệnh đã được áp dụng trên master từ trước; `WAIT` chỉ báo số replica đã xác nhận.

> [!question]- "`quorum 2` nghĩa là 2 Sentinel đủ để failover"
> Đủ để **khởi động**; thực hiện cần đa số. [N2]

> [!question]- "Sentinel/Cluster dùng thuật toán đồng thuận nên dữ liệu nhất quán"
> Chúng bỏ phiếu để chọn **cấu hình** (ai là master), không đồng thuận trên **dữ liệu**. Dữ liệu vẫn nhân bản bất đồng bộ. [N2][N3]

> [!question]- "Replica luôn partial resync sau khi mất mạng ngắn"
> Chỉ khi phần thiếu còn trong backlog; mặc định 1 MB là rất nhỏ với tải ghi thật. [N4]

> [!question]- "`-ASK` và `-MOVED` xử lý giống nhau"
> `MOVED`: cập nhật bản đồ slot. `ASK`: gửi `ASKING` + lệnh tới node kia một lần, **không** cập nhật. [N3]

> [!question]- "Đọc từ replica là đọc dữ liệu cũ hơn vài mili-giây"
> Thường là vậy, nhưng không có cận trên: replica đang full resync, hoặc đang mất kết nối với `replica-serve-stale-data yes` (mặc định), có thể trả dữ liệu cũ tuỳ ý. [N4]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Master ghi 2 MB/giây, backlog 64 MB. Replica mất mạng 45 giây. Partial hay full?
> 45 × 2 = 90 MB > 64 MB: phần thiếu đã bị ghi đè, full resync. Muốn chịu được 45 giây cần backlog trên 90 MB.

> [!question]- Câu 2. Vì sao replica được thăng cấp không giữ nguyên replication ID cũ?
> Master cũ có thể còn sống ở phía bên kia và tiếp tục sinh offset trên ID đó. Hai dòng lịch sử khác nhau sẽ mang cùng (ID, offset), và partial resync giữa chúng sẽ lặng lẽ ghép dữ liệu sai.

> [!question]- Câu 3. 5 Sentinel, `quorum 3`. Phân vùng 2–3, master ở phía 2 Sentinel. Chuyện gì xảy ra ở mỗi phía?
> Phía 3: đủ quorum (3) và đủ đa số (3/5) → failover. Phía 2: không đủ quorum, không làm gì; master cũ vẫn nhận ghi của client cùng phía cho tới khi `min-replicas` chặn (nếu có cấu hình).

> [!question]- Câu 4. Trong Cluster, hai replica của cùng master cùng mở bầu cử. Điều gì ngăn cả hai thắng?
> Mỗi master chỉ bầu một lần mỗi epoch và không bầu cho replica thứ hai của cùng master trong `NODE_TIMEOUT × 2`. Thêm vào đó độ trễ theo rank khiến replica có offset mới nhất xin phiếu trước.

> [!question]- Câu 5. Client nhận `-ASK` rồi cập nhật luôn bản đồ slot. Hậu quả?
> Các key chưa chuyển của slot đó vẫn ở nguồn; client gửi sang đích sẽ nhận `-MOVED` về nguồn, rồi lại `-ASK` cho key đã chuyển: nhảy qua lại, tăng độ trễ.

> [!question]- Câu 6. `cluster-node-timeout 15000`. Ước lượng thời gian ngừng ghi của một shard khi master chết, và cửa sổ ghi mồ côi nếu master bị cô lập thay vì chết.
> Ngừng ghi khoảng 15 giây + 1–2 giây bầu cử. Master cô lập tự ngừng nhận ghi sau khoảng 15 giây, nên tối đa cỡ đó giây ghi sẽ bị xoá khi nó quay lại làm replica.

---

## 9. Checklist thực hành

- [ ] `repl-backlog-size` được tính từ tốc độ ghi thực (byte/giây) × thời gian đứt kết nối muốn chịu.
- [ ] `client-output-buffer-limit replica` đủ cho lượng ghi trong một lần full sync ở tải cao.
- [ ] Theo dõi `sync_full`, `sync_partial_err`, `lag` và hiệu offset master–replica.
- [ ] Master có persistence, hoặc không tự khởi động lại.
- [ ] Sentinel: số lẻ, ít nhất ba miền lỗi; `quorum` và đa số đã được tính cho từng kịch bản phân vùng.
- [ ] Đã quyết định có dùng `min-replicas-to-write`/`min-replicas-max-lag`, và hiểu master sẽ từ chối ghi khi mất hết replica.
- [ ] `down-after-milliseconds` / `cluster-node-timeout` lớn hơn khoảng khựng xấu nhất của master.
- [ ] Client xử lý đúng `MOVED`, `ASK`, `TRYAGAIN`, `CLUSTERDOWN`, `NOREPLICAS`, `LOADING`, `READONLY`.
- [ ] Mỗi dữ liệu trong Redis đều có câu trả lời cho "nếu 15 giây ghi cuối biến mất thì sao?".
- [ ] Đã diễn tập failover thật (giết master) và đo thời gian ngừng từ phía ứng dụng.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Replication ID và offset; hai ID sau thăng cấp và lý do; PSYNC partial/full; các bước full resync; diskless; replica không tự hết hạn key; replica báo offset mỗi giây; `min-replicas-*` là best-effort; `WAIT` không làm Redis thành CP; kịch bản master không persistence; replica tắt bằng `SHUTDOWN` và khởi động từ AOF | N1 |
| SDOWN/ODOWN; quorum so với đa số và ví dụ 5 Sentinel; ít nhất 3 Sentinel; configuration epoch, kênh hello 2 giây, epoch cao thắng; `2 × failover-timeout`; thứ tự chọn replica; master cũ thành replica; khuyến nghị `min-replicas`; TILT; "eventually consistent, last failover wins" | N2 |
| Cluster bus và nhịp ping; PFAIL/FAIL; `currentEpoch`/`configEpoch`; công thức trễ bầu cử, điều kiện bỏ phiếu, đa số master; hai quy tắc sở hữu slot; các bước di chuyển slot; `MOVED`/`ASK`/`TRYAGAIN`; mất ghi là một phần thiết kế; master thiểu số ngừng ghi sau `NODE_TIMEOUT`; hồi phục sau `NODE_TIMEOUT` + 1–2 giây | N3 |
| Mặc định `repl-diskless-sync yes`, delay 5, `repl-diskless-load disabled`, `repl-backlog-size 1mb`, `repl-backlog-ttl 3600`, `client-output-buffer-limit replica 256mb 64mb 60`, `replica-serve-stale-data yes`, `cluster-node-timeout 15000`, `cluster-require-full-coverage yes` | N4 |
| `WAITAOF`: từ 7.2, cú pháp, phạm vi theo kết nối, không làm Redis nhất quán mạnh | N5 |
| Phiên bản hiện hành | N6, N7 |
| Mọi đoạn log, mốc thời gian, giá trị `INFO`, thông báo lỗi và bảng hành vi ở mục 4.5 | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |
| `MIGRATE` nguyên tử và chặn hai instance | N8 |
| Sentinel chờ `4 × 2 giây = 8 giây` trước khi gửi `REPLICAOF` cho instance tự nhận lại vai master (nên quan sát khoảng 10 giây); ID phụ chỉ nhận offset tới `second_replid_offset`; kênh RDB, `CLUSTER MIGRATION`, bảo vệ cổng cluster bus | M1 (`sentinel.c`, `replication.c`, `cluster_asm.c`, `redis.conf`) |

### Danh mục nguồn

- **N1** — Redis docs, *Replication*: https://redis.io/docs/latest/operate/oss_and_stack/management/replication/
- **N2** — Redis docs, *High availability with Redis Sentinel*: https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/
- **N3** — Redis docs, *Redis cluster specification*: https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- **N4** — `redis.conf` nhánh 7.0: https://raw.githubusercontent.com/redis/redis/7.0/redis.conf
- **N5** — Redis docs, `WAITAOF`: https://redis.io/docs/latest/commands/waitaof/
- **N6** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **N7** — Valkey releases: https://github.com/valkey-io/valkey/releases
- **N8** — Redis docs, `MIGRATE`: https://redis.io/docs/latest/commands/migrate/
- **M1** — Mã nguồn Redis theo tag: https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2

> Lưu ý trung thực: (1) Mọi lab chạy trên một máy, không có độ trễ hay phân vùng mạng thật; các mốc thời gian failover là cận dưới so với môi trường thật. (2) Kịch bản split-brain được dựng bằng cách khởi động lại master cũ chứ không phải cắt mạng, nên tôi **không** tự kiểm chứng được câu "master thiểu số của Cluster ngừng nhận ghi sau `NODE_TIMEOUT`"; câu đó theo đặc tả [N3]. (3) Trang đặc tả Cluster dài hơn giới hạn công cụ đọc (thiếu khoảng 4 000 ký tự cuối). (4) Tôi không mở trang lệnh `WAIT`, `MIGRATE`, `PSYNC` riêng; phần `WAIT` dựa trên trang Replication và lab. (5) Không có mâu thuẫn nào giữa tài liệu và lab trong bài này; điểm dễ gây nhầm duy nhất là `WAIT` tính theo kết nối, lab cho thấy gọi từ kết nối khác trả kết quả "đẹp" một cách vô nghĩa. (6) So sánh với `synchronous_commit` của PostgreSQL là diễn giải của tôi, không trích từ tài liệu Redis.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau|KV-03 Redis: persistence chuyên sâu]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|KV-05 Redis: pattern và ngữ nghĩa]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL|DSQL-05 Những bẫy chung và khi nào không cần distributed SQL]] · [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|DOC-03 MongoDB: replica set]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
