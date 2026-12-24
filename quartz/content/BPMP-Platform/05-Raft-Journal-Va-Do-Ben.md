---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, raft, openraft, journal, durability, fsync, snapshot, crash-recovery]
aliases: [BPMP Raft, BPMP Durability, Raft Journal]
series: BPMP-Platform
order: 5
---

# 05 — Raft, journal và độ bền

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/04-Duong-Di-Cua-Mot-Lenh|04]]. Bài kế: [[BPMP-Platform/06-Vi-Sao-RocksDB|06]]. Nền tảng: [[concepts/consensus-raft-paxos]], [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]].

## Câu hỏi mở đầu

Khi engine trả receipt, chính xác thì byte nào đã nằm trên đĩa của bao nhiêu máy? Và nếu cả ba máy mất điện một giây sau đó, cái gì quay lại?

## TL;DR

- **Điểm bền duy nhất trên đường lệnh là Raft log**, ghi vào một journal phân đoạn và `fdatasync` trên quorum trước khi lệnh được coi là commit.
- **State (RocksDB) ghi không fsync từng entry.** Nó là hình chiếu tất định của log tới `last_applied`; sau crash, phần thiếu được replay từ log.
- Bất biến giữ cho điều trên an toàn: `last_purged ≤ last_applied đã bền`. Nó được ép bằng **durability barrier** (`flush_wal(true)`) trước mỗi lần purge log và sau mỗi lần tạo checkpoint.
- Journal + OpenRaft 0.10 + sync thread gộp: **một `fdatasync` phục vụ nhiều commit**.
- Snapshot là RocksDB checkpoint (hard link), truyền theo chunk có resume, cài bằng cách đổi con trỏ thế hệ state.

## 1. Cái gì được nhân bản

Đơn vị trong Raft log là `PreparedAtomicBatch`:

```rust
pub struct PreparedAtomicBatch {
    pub command_id: String,
    pub idempotency_scope: Vec<u8>,
    pub preconditions: Vec<Precondition>,   // Missing | Digest(giá trị hiện tại)
    pub mutations: Vec<Mutation>,           // Put { cf, key, value } | Delete { cf, key }
    pub outbox_appends: Vec<OutboxAppend>,
    pub response_payload: Vec<u8>,
    pub batch_digest: ValueDigest,
    pub retention: bool,                    // loại batch duy nhất được xoá bản ghi append-only
}
```

Leader chạy logic miền và sinh batch; mọi node (kể cả leader) áp batch bằng cùng một thủ tục không biết gì về quy trình: kiểm `idempotency_scope`, kiểm từng precondition, rồi put/delete. Kết quả là một trong bốn: `Applied`, `Duplicate`, `PreconditionFailed { condition_index }`, `Rejected { reason }`.

Entry được mã hoá nhị phân (một byte tag ở đầu); entry JSON do bản cũ ghi vẫn đọc được và được đếm cho tới khi log purge qua chúng.

## 2. Bố cục đĩa của một node

```text
<data_path>/
  CURRENT_STATE_DIR        tên thế hệ state đang sống, ví dụ "state-gen-000001"
  raft-journal/            Raft log: journal-<id>.seg + META
  state-gen-000001/        instance RocksDB state: 31 column family
  <snapshot_directory>/    ckpt-<id>/  (cùng filesystem với data_path)
```

Raft log và state là **hai kho tách biệt**. Lý do không chỉ là hiệu năng: khi chung một instance, `fsync` của log vô tình đẩy luôn WAL của state xuống đĩa, làm mọi bài test về độ bền của state luôn xanh dù thiếu barrier.

## 3. Journal phân đoạn

### 3.1 Vì sao không để log trong RocksDB

| Thao tác Raft | Trong một instance LSM | Trong journal |
|---|---|---|
| Append một lô | WAL + memtable, rồi flush ra L0, rồi compaction: mỗi byte ghi ít nhất 3 lần | Một `pwrite` ở cuối tệp |
| Ghi `committed` mỗi commit | Một write có sync riêng | Một frame không sync |
| Purge | Range tombstone; đĩa chỉ giảm khi compaction chạy | `unlink` nguyên tệp segment |
| Truncate (follower có log xung đột) | Range tombstone | `set_len` + xoá segment sau |

### 3.2 Định dạng

```mermaid
flowchart LR
    subgraph SEG["journal-000...002.seg"]
        H["Header 32 byte<br/>magic, version, id, first_index, crc32"]
        F1["Frame: Vote"]
        F2["Frame: Purged"]
        F3["Frame: Entry i"]
        F4["Frame: Entry i+1"]
        F5["Frame: Committed"]
        F6["phần preallocate còn trống"]
        H --> F1 --> F2 --> F3 --> F4 --> F5 --> F6
    end
    META["META: vote + purged<br/>ghi atomic: tmp, fsync, rename"]
```

- Frame: `kind u8 | len u32 | crc32 u32 | index u64 | payload`. CRC phủ cả kind, len, index và payload.
- Segment mặc định 128 MiB, cấp phát trước bằng `fallocate`.
- Mỗi segment mới mở đầu bằng meta hiện hành, nên xoá segment cũ không bao giờ xoá bản duy nhất của vote.
- Tệp `META` giữ vote và mốc purged, ghi atomic **trước** frame cùng giá trị. Nó tồn tại để đóng một cửa sổ: mất điện giữa lúc truncate xoá segment và lúc ghi lại meta có thể làm node đọc lại vote cũ, tức bỏ phiếu hai lần trong một term.

### 3.3 Quy tắc khi mở

| Tình trạng | Hành vi |
|---|---|
| Frame rách ở **segment cuối** | Cắt đuôi, log cảnh báo, tăng bộ đếm; bình thường sau mất điện hoặc `kill -9` |
| Frame hỏng ở segment khác, lỗ hổng chỉ mục, header sai, `META` hỏng | **Từ chối khởi động**; không đoán |
| Segment chưa cắt đuôi (chết giữa roll) | Cắt |
| Segment đã purge còn sót (chết giữa purge) | Xoá |

Để quy tắc "đuôi rách chỉ ở segment cuối" luôn đúng, khi roll journal phải `fsync` trọn segment N **trước** khi segment N+1 tồn tại.

### 3.4 Pipelined sync

```mermaid
sequenceDiagram
    participant RC as Raft core
    participant J as Journal writer
    participant S as Sync thread
    participant N as Follower

    RC->>J: append(lô 1)
    J->>J: pwrite, cập nhật chỉ mục
    J-->>RC: trả về ngay
    RC->>N: AppendEntries(lô 1)
    RC->>J: append(lô 2)
    J-->>RC: trả về ngay
    S->>S: một fdatasync phủ lô 1 và lô 2
    S-->>RC: IOFlushed(lô 1), IOFlushed(lô 2) theo thứ tự
    N-->>RC: ack
    RC->>RC: commit khi quorum đã bền
```

- Sync thread lấy **mọi** append xếp hàng từ lần sync trước và phủ chúng bằng một `fdatasync`. Số sync mỗi giây bị chặn bởi độ trễ của đĩa, không phải bởi tốc độ append.
- `fdatasync` của leader chạy **song song** với vòng mạng tới follower.
- Vote, truncate, purge đặt một **barrier** vào cùng hàng đợi và chờ, nên không có thông báo nào đến sau một truncate đã xoá entry của nó.
- Sync lỗi → báo lỗi cho mọi append nó phủ và **từ chối mọi ghi sau** (fail-stop). Raft core dừng, node rời phục vụ, hai node còn lại giữ quorum.
- Độ bền không đổi: entry chỉ được xác nhận sau sync của nó.

`committed` là ngoại lệ có chủ đích: ghi bằng frame không sync. Page cache giữ nó qua dừng sạch và `kill -9`; chỉ mất điện mới làm nó cũ vài entry, và leader mới sẽ commit lại. Raft core không bao giờ chờ đĩa cho thao tác này.

## 4. Apply: gộp lô, không fsync từng entry

```mermaid
flowchart TB
    L["Entry đã commit: e1 … eN"]
    OV["Overlay bộ nhớ của lô"]
    C1["e1: scope, precondition, put/delete"]
    C2["e2: thấy mutation của e1 qua overlay"]
    CN["eN"]
    WB["Một WriteBatch: mọi mutation + last_applied"]
    DB["RocksDB state: set_sync(false), WAL bật"]
    L --> C1 --> C2 --> CN --> WB --> DB
    OV -.-> C1
    OV -.-> C2
    OV -.-> CN
```

Overlay phải phủ đủ bốn thứ mà apply đọc, nếu không kết quả lô sẽ khác apply tuần tự:

| Nguồn đọc | Overlay phải thấy |
|---|---|
| Bản ghi lệnh đã apply theo `idempotency_scope` | Entry trước cùng scope trong lô → entry sau ra `Duplicate` |
| Precondition `Missing` / `Digest` | Cả `Put` lẫn `Delete` của entry trước |
| Bộ đếm đuôi outbox | Số thứ tự tiếp nối qua các entry |
| Nhánh thoát sớm | Entry bị từ chối chỉ nâng `last_applied`, không để lại bản ghi idempotency |

`last_applied` nằm **trong cùng WriteBatch** với mutation, nên state và vị trí apply luôn nguyên tử với nhau. Lô được cắt theo cả số entry lẫn byte.

**Vì sao bỏ fsync ở đây là an toàn:** entry đã được quorum ghi bền trong log. Fsync lần nữa ở state không thêm độ bền cho dữ liệu đã trả lời; nó chỉ đặt trần cỡ 1/(thời gian fsync) entry mỗi giây.

**Vì sao vẫn giữ WAL của state:** state có 31 column family; khi tạo checkpoint, chính WAL bảo đảm các family nhất quán với nhau. Chế độ khôi phục WAL đặt tường minh là *point-in-time*: đuôi WAL rách thì cắt ở bản ghi hỏng đầu tiên, cho một tiền tố nhất quán.

## 5. Durability barrier

```mermaid
flowchart LR
    A["apply ghi không sync"] --> B["state có phần chưa bền"]
    B --> C{"Sắp purge log?<br/>Vừa tạo checkpoint?"}
    C -->|"Có"| D["durability_barrier:<br/>flush_wal(true) trên thế hệ hiện hành"]
    D --> E["Purge hoặc công bố snapshot"]
    C -->|"Không"| F["Tiếp tục"]
```

Bất biến: **không purge log quá mốc mà state đã bền tới.** Nếu vi phạm, mất điện sẽ để lại một khoảng entry không còn trong log mà cũng chưa trong state.

Vị trí barrier so với checkpoint là chỗ dễ sai: `build_snapshot` chạy song song với `apply`, và checkpoint sao chép WAL đang sống, nên checkpoint có thể chứa write **chưa bền trong DB sống**. Barrier vì vậy bắt buộc đứng **sau** `create_checkpoint`; barrier trước đó là không đủ.

Barrier lỗi: thử lại ngắn bên trong; vẫn lỗi thì hạ readiness, trả lỗi storage để Raft core dừng. Thao tác gọi barrier không chạy tiếp.

## 6. Khôi phục sau crash

```mermaid
sequenceDiagram
    participant P as Tiến trình khởi động
    participant J as Journal
    participant S as RocksDB state
    participant R as Raft core
    participant K as Readiness

    P->>J: Mở, cắt đuôi rách nếu có
    P->>S: Mở, replay WAL tới bản ghi nguyên vẹn cuối
    P->>S: Kiểm version schema, nâng nếu cần
    P->>R: Khởi động
    R->>S: Đọc last_applied
    R->>J: Đọc committed
    R->>S: Apply lại last_applied+1 … committed
    K->>K: Pha 1: chờ last_applied ≥ committed lúc mở
    K->>K: Pha 2: sẵn sàng khi committed − last_applied ≤ ngưỡng
```

Readiness hai pha có lý do: so cứng `last_applied == committed` sẽ làm probe nhấp nháy trên follower đang chịu tải, vì `committed` nhích mỗi vài mili-giây.

**Hệ quả at-least-once.** Các checkpoint nằm trong state (vị trí phát outbox, timer đã nhận, tác vụ đã phát) lùi theo cửa sổ replay. Vì vậy: outbox có thể phát lại cùng `event_id`; consumer phải khử trùng. Các lần lặp này có bộ đếm riêng, không im lặng.

## 7. Snapshot bằng checkpoint

Thiết kế cũ xuất toàn bộ state ra tệp, có trần kích thước; vượt trần là Raft core dừng trên cả ba node cùng lúc. Thiết kế hiện hành:

```mermaid
flowchart TB
    SCH["Snapshot scheduler<br/>chu kỳ 300 s hoặc đủ 10.000 entry, và đĩa đủ chỗ"]
    B1["create_checkpoint: flush + hard link SST + copy WAL sống"]
    B2["durability_barrier"]
    B3["Mở chỉ đọc, đọc last_applied và membership"]
    B4["Ghi META + MANIFEST: tệp, cỡ, sha256"]
    B5["rename .tmp → ckpt-id, fsync thư mục"]
    TX["Truyền gRPC streaming: MANIFEST rồi chunk 1 MiB có crc32<br/>resume từ offset đã bền, có giới hạn băng thông"]
    I1["Follower: ghi vào state-gen-next.tmp, kiểm crc và sha256"]
    I2["rename, ghi CURRENT_STATE_DIR atomic"]
    I3["Mở DB mới, hoán đổi handle, tăng số thế hệ"]
    SCH --> B1 --> B2 --> B3 --> B4 --> B5 --> TX --> I1 --> I2 --> I3
```

- Thư viện Raft coi mọi lỗi từ builder là fatal, nên quyết định "có snapshot bây giờ không" nằm **ngoài** builder: thiếu đĩa thì scheduler chỉ hoãn và cảnh báo.
- Checkpoint là hard link: chi phí không tỉ lệ với kích thước state, nhưng `data_path` và thư mục snapshot phải cùng filesystem. Engine kiểm bằng một phép `hard_link` thử lúc khởi động.
- Handle DB được bọc để hoán đổi nguyên tử. Thao tác quét dài ghi số thế hệ lúc bắt đầu và **bỏ kết quả** nếu thế hệ đã đổi.
- `kill -9` trước khi đổi con trỏ: mở thế hệ cũ, xoá `.tmp`. Sau khi đổi: mở thế hệ mới, xoá cũ. Con trỏ trỏ tới thư mục không tồn tại: từ chối khởi động.
- Receiver bị bỏ dở được một worker quét dọn theo thời gian nhàn rỗi.

## 8. Group committer và thứ tự

Proposal của **cùng một instance** phải vào log đúng thứ tự stage, nếu không lệnh sau sẽ mất precondition. Group committer giữ điều đó bằng cách nộp từng proposal cho Raft core theo đúng thứ tự vét hàng đợi, lần nộp sau xích vào lần trước, còn việc **chờ trả lời** thì chạy song song. Cửa sổ chờ gộp mặc định là 0: chỉ gộp những gì đã có sẵn, không thêm độ trễ khi rỗi.

## 9. Đổi leader có chủ đích

Khi pod nhận tín hiệu dừng (hook `preStop` gọi `/drain`, hoặc `SIGTERM`):

1. Tắt readiness.
2. Chọn voter có log khớp xa nhất, gọi chuyển leader.
3. Chờ metric đổi leader, tối đa 5 s (đo trên 3 node: xong dưới 1 s 📐).
4. Thoát.

Đổi leader không chủ đích mất 1,2–1,3 s với election timeout 300–600 ms và heartbeat 100 ms 📐.

## 10. Số đo

| Thay đổi | Trước → sau | Kịch bản |
|---|---|---|
| Journal thay instance LSM cho log | 2,07 → 1,04 `fdatasync` mỗi commit | 1 node 📐 |
| | 1.415 → 2.987 lệnh/s | 1 node, 32 đang bay 📐 |
| OpenRaft 0.10 (gộp client write của một vòng) | 0,94 → 0,17 `fdatasync` mỗi entry | 1 node 📐 |
| | 3.952 → 15.044 lệnh/s; p99 15,5 → 2,7 ms | 1 node, 32 đang bay 📐 |
| | 3.045 → 7.145 lệnh/s | 3 node, 32 đang bay 📐 |
| Pipelined sync | 13.390 → 17.427 lệnh/s | 1 node, 32 đang bay 📐 |
| | p50 1,18 → 0,99 ms | 3 node, tuần tự 📐 |

Ba node trong phép đo chạy chung một tiến trình, loopback, chung đĩa: số 3 node là cận dưới thận trọng về đĩa và cận trên lạc quan về mạng.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Không fsync state là đánh đổi độ bền" | Không. Dữ liệu đã trả lời nằm trong log đã quorum-fsync. Cái đổi là thời gian replay khi khởi động |
| "Barrier trước checkpoint là đủ" | Sai. Apply chạy song song; barrier phải sau checkpoint |
| "Frame rách là hỏng dữ liệu" | Ở cuối segment cuối thì là dấu vết bình thường của crash; ở chỗ khác mới là hỏng |
| "Pipelined nghĩa là ack trước khi bền" | Không. Ack chỉ sau `fdatasync` phủ entry đó |

## Tự kiểm tra

1. Viết ra bất biến liên hệ `last_purged` và `last_applied`, và nêu hai nơi phải gọi barrier.
2. Vì sao `committed` được phép ghi không sync còn `vote` thì không?
3. Sau mất điện, outbox có thể phát lại sự kiện nào? Consumer phải làm gì?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Cấu trúc batch, bốn kết quả apply | `crates/bpmp-raft-state-machine/src/lib.rs` |
| Journal: định dạng, quy tắc mở, META, roll, pipelined | `docs/adr/ADR-020` §2.1, §7 D8–D11; `crates/bpmp-adapter-rocksdb/src/journal.rs` |
| Apply gộp, overlay, WAL point-in-time, barrier, readiness hai pha | `docs/adr/ADR-016` |
| Checkpoint, scheduler, truyền chunk, hoán đổi thế hệ | `docs/adr/ADR-015` |
| OpenRaft 0.10, apply theo stream, lỗi lease | `docs/adr/ADR-022` |
| Thứ tự nộp của group committer | `ADR-018` §7 D12, D16 |
| Dừng pod có chuyển leader | `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T5 |
| Số đo | `docs/perf/baseline.md` mục ADR-020, ADR-022, T25 |
