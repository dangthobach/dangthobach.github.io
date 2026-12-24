---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, rocksdb, column-family, key-design, event-store, storage, lifecycle]
aliases: [BPMP RocksDB Storage Model, BPMP Column Families]
series: BPMP-Platform
order: 7
---

# 07 — RocksDB: mô hình lưu trữ và vận hành kỹ thuật

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/06-Vi-Sao-RocksDB|06]]. Bài kế: [[BPMP-Platform/08-Workflow-Runtime|08]]. Nền tảng: [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection]].

## Câu hỏi mở đầu

Một lệnh "hoàn tất tác vụ" phải đồng thời: thêm event, tăng version của stream, ghi kết quả idempotent, ghi bằng chứng phân quyền và xếp một bản ghi outbox. Những thứ đó nằm ở đâu trong RocksDB, khóa trông thế nào, và điều gì bảo đảm chúng cùng xuất hiện hoặc cùng không?

## TL;DR

- State instance có **31 column family**: 29 family nghiệp vụ, 1 family metadata Raft (`last_applied`, membership, version schema), 1 family policy bundle cục bộ theo node.
- Khóa là chuỗi thành phần **có tiền tố độ dài**, luôn bắt đầu bằng tenant; thứ tự byte của khóa chính là thứ tự quét mong muốn.
- Mỗi lệnh là **một batch có precondition**. Apply là phép so-rồi-ghi (CAS) trên nhiều khóa, giống nhau trên mọi node.
- Mọi lần ghi vào state đi qua một `StateWriter` với kiểu độ bền tường minh; có test quét mã nguồn chặn ghi thẳng.
- Giá trị event, snapshot, audit được **mã hoá trước khi vào RocksDB**; đĩa chỉ thấy ciphertext.
- Đĩa nóng phải tỉ lệ với số instance **đang chạy**: instance đã kết thúc được lưu trữ ra object store rồi mới prune.

## 1. Bản đồ column family

```mermaid
flowchart TB
    subgraph ES["Event store của instance"]
        events
        snapshots
        stream_meta
    end
    subgraph ID["Khử trùng và bằng chứng"]
        dedup
        idempotency
        raft_applied_commands
        authorization_audit
    end
    subgraph OB["Tích hợp sau commit"]
        outbox
        outbox_meta
    end
    subgraph BD["Timer, signal, message"]
        boundary_subscriptions
        boundary_timer_index
        boundary_timer_tenant_index
        boundary_signals
        boundary_signal_index
        boundary_signal_subscription_index
        boundary_meta
    end
    subgraph WK["Worker"]
        local_task_meta
        remote_tasks
        remote_task_ready_index
        remote_task_lease_index
    end
    subgraph GV["Tuân thủ và vận hành"]
        compensation_ledger
        reconciliation_work_items
        governance_audit
        dead_letter_replays
        batch_operations
        runtime_deployment_events
    end
    subgraph LC["Vòng đời"]
        completed_instance_index
        lifecycle_ttl_index
        archived_instance_meta
    end
    subgraph MT["Metadata"]
        raft_state_meta
        authorization_policy_bundles
    end
```

### 1.1 Hai lớp truy cập

| Lớp | Family | Tuỳ chọn bảng |
|---|---|---|
| **Quét** (chỉ đọc bằng iterator từ một khóa seek) | `outbox`, `boundary_timer_index`, `boundary_timer_tenant_index`, `boundary_signal_index`, `boundary_signal_subscription_index`, `remote_task_ready_index`, `remote_task_lease_index`, `completed_instance_index`, `lifecycle_ttl_index` | Không bloom filter |
| **Tra điểm** (đọc theo khóa chính xác, thường là khóa vắng) | Mọi family còn lại | Bloom whole-key 10 bit mỗi khóa |

Phân lớp dựa trên các điểm gọi trong code, không suy từ dữ liệu. Family không được nêu tên mặc định là tra điểm: lựa chọn không bao giờ sai, chỉ tốn vài bit mỗi khóa.

## 2. Thiết kế khóa

Mỗi thành phần chuỗi được ghi dạng `be32(độ dài) ‖ byte`. Tiền tố độ dài làm hai việc: không cần ký tự phân cách (định danh chứa byte bất kỳ vẫn an toàn), và hai tiền tố khác nhau không bao giờ là tiền tố của nhau một cách tình cờ.

| Family | Khóa | Giá trị |
|---|---|---|
| `events` | `tenant ‖ instance ‖ be64(sequence)` | Event đã mã hoá + `key_scope`, `key_epoch`, version schema |
| `snapshots` | `tenant ‖ instance` | Snapshot state đã mã hoá |
| `stream_meta` | `tenant ‖ instance` | `be64(version hiện tại)` |
| `dedup` | `tenant ‖ event_id` | Dấu đã thấy |
| `idempotency` | `tenant ‖ actor ‖ idempotency_key` | Kết quả lệnh |
| `authorization_audit` | `tenant ‖ command_id` | Bản ghi ALLOW đã mã hoá |
| `outbox` | `be64(outbox_seq)` toàn cục, đơn điệu | Tham chiếu `(stream, sequence)` |
| `outbox_meta` | `"tail"`, `"publisher-checkpoint"` | Bộ đếm đuôi, vị trí đã phát |
| `boundary_subscriptions` | `tenant ‖ instance ‖ boundary_event_id` | Đăng ký timer/signal/message |
| `boundary_timer_index` | `be64(due_ms) ‖ khóa đăng ký` | Mục chỉ mục |
| `remote_tasks` | `tenant ‖ task_id`; và chỉ mục `0xFF ‖ tenant ‖ instance ‖ task_id` | Bản ghi tác vụ; id tác vụ |
| `remote_task_ready_index` | `be64(due_ms) ‖ khóa tác vụ` | Mục chỉ mục |
| `compensation_ledger` | `tenant ‖ saga_ref ‖ effect_seq ‖ ledger_seq` | Mục sổ bù trừ không chứa dữ liệu cá nhân |
| `completed_instance_index` | `be64(completed_at) ‖ tiền tố stream` | Mục chỉ mục |
| `raft_state_meta` | `"metadata"`, `"schema"` | `last_applied` + membership; marker version schema |

Ba mẫu thiết kế lặp lại:

1. **Số nguyên big-endian ở cuối khóa** → quét tiền tố trả về theo thứ tự số. Event của một instance đọc bằng một phép seek + next.
2. **Thời gian big-endian ở đầu khóa chỉ mục** → "việc đến hạn" là quét từ đầu family tới `now`. Không cần sắp xếp trong bộ nhớ.
3. **Hai không gian khóa trong một family, tách bằng byte đầu.** Khóa tác vụ bắt đầu bằng độ dài tenant big-endian nên byte đầu luôn là `0x00` với tenant thật; chỉ mục theo instance bắt đầu bằng `0xFF`. Hai không gian không thể chồng nhau trong một lần quét tiền tố.

Khi có nhiều nhóm Raft 🎯, mỗi khóa được thêm tiền tố 4 byte `group_id` big-endian, để mỗi nhóm chiếm một khoảng khóa rời nhau `[group_id, group_id + 1)`. Hàm tiền tố và hàm băm định tuyến đã có; số nhóm hiện là 1.

## 3. Giải phẫu batch của một lệnh

Ví dụ: một **timer nổ** trên instance X đang ở version 41, bước chuyển sinh 2 event. Toàn bộ nằm trong một batch:

```mermaid
flowchart LR
    subgraph PRE["Preconditions"]
        p1["stream_meta[X] có digest của 41"]
        p2["events[X‖42], events[X‖43] Missing"]
        p3["dedup[ev42], dedup[ev43] Missing"]
        p4["idempotency[actor‖key] Missing"]
        p5["authorization_audit[cmd] Missing"]
        p6["snapshots[X] có digest hiện tại"]
        p7["boundary_subscriptions[timer] có digest đã đọc lúc chuẩn bị"]
    end
    subgraph MUT["Mutations"]
        m1["Put events[X‖42], events[X‖43]"]
        m2["Put stream_meta[X] = 43"]
        m3["Put dedup, idempotency, authorization_audit"]
        m4["Put snapshots[X]"]
        m5["Delete boundary_timer_index[due‖timer]"]
        m6["Delete hoặc ghi lại boundary_subscriptions[timer]"]
    end
    subgraph OUT["Outbox appends"]
        o1["2 tham chiếu event, số thứ tự cấp lúc apply"]
    end
    PRE --> MUT --> OUT
```

- Precondition trên `stream_meta` là **khóa lạc quan** của instance.
- Precondition `Missing` trên khóa event là lớp chặn thứ hai: hai batch không thể cùng ghi sequence 42.
- Precondition digest trên bản ghi timer làm lần nổ thứ hai của cùng timer bị từ chối: không có "nửa lệnh" kiểu bước đã chuyển mà timer còn nguyên.
- Số thứ tự outbox **không** nằm trong batch; nó được cấp trong apply từ bộ đếm đuôi, nên thứ tự outbox bằng đúng thứ tự log.
- Batch có `batch_digest` phủ toàn bộ nội dung; cờ `retention` chọn một miền digest riêng nên không thể thêm hay gỡ cờ khỏi một batch đã có digest.

Một lệnh thường (không phải timer) có cùng hình dạng, bỏ ba dòng về timer. Đăng ký timer/signal **mới** của một bước không nằm trong batch lệnh: worker boundary dựng chúng bằng cách chiếu outbox (xem [[BPMP-Platform/08-Workflow-Runtime]]).

Số precondition tỉ lệ với số event của lệnh (cỡ `2k + 3` với `k` event), đó là lý do bloom filter cho khóa vắng có ý nghĩa.

## 4. Thuật toán apply

```mermaid
flowchart TD
    S["Entry kế trong lô"] --> V{"Batch hợp lệ?<br/>giới hạn, digest, quy tắc retention"}
    V -->|"Không"| RJ["Rejected: chỉ nâng last_applied"]
    V -->|"Có"| SC{"idempotency_scope đã có?"}
    SC -->|"Cùng digest"| DU["Duplicate: trả payload cũ"]
    SC -->|"Khác digest"| RJ
    SC -->|"Chưa"| PC{"Mọi precondition đúng?<br/>đọc overlay trước, DB sau"}
    PC -->|"Sai ở i"| PF["PreconditionFailed(i): chỉ nâng last_applied"]
    PC -->|"Đúng"| AP["Thêm mutation vào WriteBatch,<br/>cấp số outbox, ghi bản ghi đã apply"]
    AP --> NX["Cập nhật overlay"]
    RJ --> NX
    DU --> NX
    PF --> NX
    NX --> S
    NX --> W["Hết lô: một write không sync,<br/>kèm last_applied"]
```

Thủ tục này không biết gì về quy trình. Vì đầu vào (log) và trạng thái trước (state) giống nhau trên mọi node, kết quả giống nhau trên mọi node.

Quy tắc retention là một hàng rào ở tầng state machine: chỉ batch có cờ `retention` mới được **xoá** bản ghi append-only, và chỉ từ danh sách family được phép. Một lỗi ở tầng trên không thể xoá event bằng một batch thường.

## 5. Ba kiểu ghi vào state

| Kiểu | Ai dùng | fsync | Vì sao |
|---|---|---|---|
| `Unsynced` | Đường apply của Raft | Không | Log đã bền; mất thì replay |
| `Synced` | Vật liệu khoá của tenant | Có | Không có log nào replay |
| `LocalSynced` | Bản ghi cục bộ không qua Raft: checkpoint của worker, marker schema, bước nâng cấp | Có | Như trên |

Không có đường nào khác: một test quét mã nguồn từ chối mọi lần ghi thẳng lên handle RocksDB ngoài module độ bền. Một test khác bảo đảm mọi hằng tên family đều được một instance mở (từng có lỗi một family bị bỏ sót khi tách instance, binary không khởi động được; test này là cái chặn).

## 6. Cấu hình instance

| Tham số | Giá trị | Ghi chú |
|---|---|---|
| `write_buffer_size` | 64 MiB trong cấu hình đo chuẩn; 8 MiB trong stack thử end-to-end | Mỗi family |
| `db_write_buffer_size` | Trần tổng memtable toàn instance | Chặn 31 × write buffer |
| Block cache | LRU **dùng chung** mọi family | Index và filter nằm trong cache; ghim L0 và tầng trên cùng |
| Bloom | 10 bit mỗi khóa, whole-key, chỉ family tra điểm | 0 = tắt (rút lui); tối đa 32 |
| Compaction | Leveled, `level_compaction_dynamic_level_bytes = true` | 7 tầng |
| `max_background_jobs` | 2 trong stack thử | Tăng theo số lõi |
| WAL | Bật; `wal_recovery_mode = PointInTime`; `max_total_wal_size` theo ngân sách | Không `AbsoluteConsistency` (DB không mở được sau crash), không `SkipAnyCorruptedRecords` (nuốt lỗi) |
| Thống kê | `ExceptDetailedTimers` | Mức `All` đo cả thời gian giữ mutex, đắt hơn |

Tuỳ chọn bloom chỉ áp dụng cho SST viết **sau** lần mở; tệp cũ vẫn được đọc như cũ.

## 7. Thế hệ state và version schema

```mermaid
flowchart LR
    P["CURRENT_STATE_DIR"] --> G1["state-gen-000001"]
    G2["state-gen-000002.tmp<br/>đang nhận snapshot"] -.->|"kiểm xong: rename + đổi con trỏ atomic"| P
```

- Cài snapshot = dựng thế hệ mới cạnh thế hệ cũ rồi đổi con trỏ. Không ghi đè tại chỗ.
- Marker version schema nằm **trong** `raft_state_meta` của thế hệ, nên đi theo state qua checkpoint, backup và restore.
- Lúc mở, trước khi Raft hay worker chạm DB: marker cao hơn binary → **từ chối mở**; thấp hơn → chạy tuần tự các bước nâng cấp idempotent, mỗi bước ghi marker sau khi xong hẳn; thiếu bước → từ chối mở.
- Từng record vẫn mang version riêng và bị từ chối khi lệch: lớp bảo vệ thứ hai nếu một bước bỏ sót.

Ở mốc nguồn version là 1 và chưa có bước nâng nào; cái đã có là **đường nâng**.

## 8. Mã hoá tại chỗ

```mermaid
flowchart LR
    EV["Event plaintext"] --> ENC["AES-256-GCM<br/>DEK theo phạm vi khoá của tenant"]
    ENC --> CT["Ciphertext + key_scope + key_epoch"]
    CT --> B["Batch, rồi Raft log, rồi RocksDB"]
    KMS["KMS: bọc và mở DEK"] --> CACHE["Cache DEK trong RAM<br/>có TTL, tự xoá trắng"]
    CACHE --> ENC
```

Mã hoá xảy ra **trước** khi batch được dựng, nên Raft log, state, checkpoint và snapshot truyền đi đều chỉ chứa ciphertext. Huỷ DEK ở KMS làm mọi bản sao trở nên không đọc được mà không phải sửa log; chi tiết ở [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong]].

## 9. Vòng đời dữ liệu

Nguyên tắc: **đĩa tỉ lệ với số instance đang chạy, không tỉ lệ với tổng lịch sử.**

| Nguồn tăng trưởng | Cơ chế kiểm soát | Khi chạm trần |
|---|---|---|
| Raft log chưa purge | Snapshot theo chu kỳ và theo số entry; purge = xoá segment | Cảnh báo khi journal lớn |
| Event trước snapshot của instance | Prune event tiền-snapshot | — |
| Instance đã kết thúc | Lưu trữ ra object store (hệ tệp hoặc S3) rồi mới prune | Lỗi lưu trữ dừng lượt; **không prune khi chưa có bản sao** |
| `idempotency`, `dedup`, `raft_applied_commands` | TTL qua `lifecycle_ttl_index` | Thử lại muộn hơn TTL là lệnh mới |
| Outbox đã phát | Prune phần đuôi đã checkpoint | Kafka chậm → backlog tăng → cảnh báo |
| Overlay suy đoán trong RAM | Thả khi instance hết proposal đang bay | Cảnh báo trên 256 MiB |

Bản lưu trữ của một instance gom mọi bản ghi thô của nó, kèm SHA-256, theo khóa `tenant/instance/completed_at`. Có lệnh khôi phục offline (từ chối instance còn sống, family lạ, bản ghi không thuộc instance) và kịch bản diễn tập đo thời gian từng bước.

Mô hình dung lượng:

```text
byte_nhân_bản/giây = lệnh/giây × event/lệnh × byte/event × hệ_số_phụ(dedup, TTL, outbox, audit)
đĩa_nóng          = instance_đang_chạy × (byte_event_tb × event/instance + byte_snapshot)
                    + log_Raft_chưa_purge + backlog_outbox
băng_thông_leader = byte_nhân_bản/giây × (số_replica − 1)
```

## 10. Đọc từ state

| Kiểu đọc | Cơ chế | Tính nhất quán |
|---|---|---|
| Nạp instance cho lệnh | `snapshots[X]` + quét `events[X‖seq>snapshot]` | Trên leader, sau cổng lease |
| Lịch sử cho API | Phân trang theo sequence | Tuyến tính qua read index, hoặc đọc cục bộ có thể trễ |
| Quét việc đến hạn | Iterator trên chỉ mục thời gian | Kết quả bị bỏ nếu thế hệ state đổi giữa chừng |
| Truy vấn danh sách cho UI | **Không** đọc từ engine | Từ read model PostgreSQL |

Số event nạp cho một instance có trần (`max_replay_events`); khoảng cách snapshot quyết định độ dài quét.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Column family giống bảng SQL" | Chúng chung một WAL và một `WriteBatch`; khác nhau ở memtable, SST và tuỳ chọn |
| "Precondition làm chậm apply" | Phần lớn là đọc khóa vắng, bloom filter trả lời trong bộ nhớ |
| "Xoá event là một `Delete` thường" | Chỉ batch retention mới xoá được, và chỉ từ family được phép |
| "Snapshot Raft và snapshot instance là một" | Khác nhau: một cái là checkpoint cả DB, một cái là state đã fold của một instance |

## Tự kiểm tra

1. Vì sao sequence phải mã hoá big-endian ở cuối khóa event?
2. Nêu hai lớp chặn độc lập khiến hai batch không thể cùng ghi một sequence.
3. Điều gì xảy ra nếu sink lưu trữ lỗi giữa một lượt lifecycle?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Danh sách family, phân lớp truy cập, tham số bloom | `crates/bpmp-adapter-rocksdb/src/rocks/mod.rs` |
| Mã hoá khóa, không gian `0xFF`, chỉ mục theo hạn | `rocks/keys.rs` |
| Bố cục khóa theo family | `docs/ERD.md` §2 |
| Batch timer mang precondition digest trên bản ghi timer | `docs/adr/ADR-019` §2.1 |
| Ba kiểu ghi, test quét nguồn | `rocks/durability.rs` |
| Quy tắc retention ở tầng state machine | `crates/bpmp-raft-state-machine/src/lib.rs` |
| Thế hệ state, marker schema, bước nâng cấp | `docs/adr/ADR-015` §2.4, `ADR-021` |
| Tiền tố nhóm, hàm băm định tuyến | `crates/bpmp-raft-state-machine/src/multi_raft.rs` |
| Lưu trữ instance, khôi phục, diễn tập | `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T12; `rocks/archive.rs` |
| Mô hình dung lượng | `ENGINE-RESCAN-AND-DIRECTION.md` §6 |
