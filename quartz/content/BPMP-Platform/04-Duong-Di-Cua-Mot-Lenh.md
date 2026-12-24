---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, engine, partition-actor, speculative-execution, idempotency, rust]
aliases: [BPMP Command Path, Partition Actor]
series: BPMP-Platform
order: 4
---

# 04 — Đường đi của một lệnh

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/03-Compiler-Va-WIR|03]]. Bài kế: [[BPMP-Platform/05-Raft-Journal-Va-Do-Ben|05]].

## Câu hỏi mở đầu

Một vòng Raft trên ba node mất cỡ một mili-giây. Nếu lệnh thứ hai của một instance phải chờ lệnh thứ nhất commit rồi mới được tính, thì một quy trình 20 bước tự động không thể nhanh hơn 20 vòng Raft nối tiếp. Làm sao tính lệnh kế **trước** khi lệnh trước commit mà vẫn không bao giờ trả lời sai?

## TL;DR

- Mỗi partition có **một luồng ghi** (partition actor) trên leader. Không khoá, không CAS trên đường nóng.
- Actor giữ state **suy đoán** của instance trong RAM, quyết định lệnh kế trên đó, đề xuất vào Raft **không chờ**.
- Receipt và mọi tác dụng phụ chỉ nhận kiểu `Committed<T>`; kiểu này chỉ được tạo sau khi consensus trả lời. Trình biên dịch ép điều đó.
- Suy đoán sai (leader cũ, đường ghi khác chen vào) bị precondition ở apply chặn; actor bỏ cache và **quyết định lại** trên state đã commit.
- Phân quyền chạy **trước** tra idempotency: người đã bị thu hồi quyền không bao giờ nhận lại kết quả cũ.

## 1. Thứ tự xử lý chuẩn

```mermaid
flowchart LR
    A["Xác định tenant"] --> B["Validate DTO, hạn mức"]
    B --> C["Nạp state: rehydrate"]
    C --> D["Phân quyền"]
    D --> E["Tra idempotency<br/>phạm vi tenant + actor"]
    E --> F["decide"]
    F --> G["Raft append<br/>expected_version"]
    G --> H["Lưu kết quả idempotent"]
    H --> I["Phát tín hiệu"]
    I --> J["Kích tác dụng phụ"]
```

Thứ tự D trước E là quy phạm. Nếu tra idempotency trước, một actor vừa bị thu hồi quyền gửi lại lệnh cũ sẽ nhận receipt từ cache mà không qua kiểm tra.

## 2. Ba hàm thuần của lõi

```rust
pub fn decide(
    definition: &WorkflowDefinition,
    state: &InstanceState,
    command: &Command,
    context: DecisionContext<'_>,
) -> Result<Vec<DomainEvent>, DomainError>;

pub fn evolve(state: InstanceState, event: &DomainEvent) -> InstanceState;

pub fn rehydrate(snapshot: Option<InstanceState>, events: &[DomainEvent]) -> InstanceState;
```

| Hàm | Vai trò | Ràng buộc |
|---|---|---|
| `decide` | Lệnh + state → danh sách event | Không I/O; có trần số event mỗi quyết định; thời gian nằm trong lệnh |
| `evolve` | Áp một event lên state | Toàn phần: mọi event hợp lệ đều áp được |
| `rehydrate` | Fold `evolve` từ snapshot qua các event | Cùng hàm cho nạp từ đĩa và cho cập nhật cache suy đoán |

Bộ diễn giải có ngân sách bước, giới hạn vòng lặp và ngân sách biểu thức, nên một mô hình xấu không giữ luồng actor vô hạn.

**Hai chế độ phát lại:**

- `rehydrate_runtime`: giải mã payload vận hành. Gặp payload đã bị huỷ khoá thì trả lỗi `DataUnavailableForCompliance`; **không** đưa `null` hay giá trị mặc định vào `decide`.
- `replay_for_query`: chỉ đọc, thay trường đã huỷ khoá bằng dấu `ErasedPayload` không chứa dữ liệu cá nhân.

## 3. Đường đi thực tế

```mermaid
flowchart TB
    G["gRPC HandleCommand: async"]
    AD["Tenant admission<br/>lệnh đang bay mỗi tenant, byte đang bay, byte/giây"]
    MB["Partition mailbox<br/>trần số lệnh, byte, lệnh mỗi tenant"]
    subgraph ACT["Partition actor: 1 luồng OS"]
        LG["Cổng lease: leader và entry trống của term đã apply"]
        CA["Cache Spec&lt;InstanceView&gt;<br/>LRU theo số instance"]
        ST["stage: parse, định nghĩa, phân quyền, decide"]
        SC["stage_commit: dựng batch + precondition<br/>đọc RocksDB cục bộ, không chờ consensus"]
        UP["Cập nhật view suy đoán"]
        LG --> CA --> ST --> SC --> UP
    end
    PC["PendingCommit trên Tokio<br/>cửa sổ in-flight có trần"]
    RF["Raft: append, quorum, apply"]
    OK["Committed&lt;Outcome&gt;: receipt"]
    RT["PreconditionFailed: quyết định lại"]
    ER["Lỗi khác hoặc NotLeader: trả lỗi, bỏ cache"]

    G --> AD --> MB --> ACT
    UP --> PC --> RF
    RF --> OK
    RF --> RT --> ACT
    RF --> ER
    UP -.->|"đọc lệnh kế ngay"| MB
```

### 3.1 Hai lớp chặn trước actor

| Lớp | Trần mặc định | Vượt thì |
|---|---|---|
| Tenant admission | 1.024 lệnh đang bay mỗi tenant; 64 MiB byte envelope đang bay toàn node; token bucket byte/giây theo tenant (mặc định tắt) | `RESOURCE_EXHAUSTED`, mã `engine_admission_refused` |
| Mailbox | 4.096 lệnh chờ; 64 MiB; 1.024 lệnh chờ mỗi tenant | `RESOURCE_EXHAUSTED` ngay, không xếp hàng |

Admission đếm lệnh **đang bay**, mailbox đếm lệnh **đang chờ**. Trần theo tenant ở cả hai nơi ngăn một tenant chiếm hết partition.

### 3.2 Cổng lease

Actor chỉ nhận lệnh khi node là leader **và** entry trống của term hiện tại đã được apply. Điều kiện thứ hai bảo đảm mọi entry của term trước đã nằm trong state, nên state mà actor đọc không thiếu gì.

| Trạng thái | Hành vi |
|---|---|
| Leader, entry trống đã apply | Nhận; ghi lại term |
| Leader, chưa apply | Ngủ 1 ms rồi hỏi lại, tối đa `partition_gate_wait_ms`; quá hạn trả `Unavailable` |
| Không phải leader | Trả `NotLeader` kèm địa chỉ leader; handler chuyển tiếp tối đa một chặng |
| Term khác lúc dựng cache | Bỏ toàn bộ cache và sổ in-flight |

### 3.3 Cache suy đoán

`InstanceView { version, state, workflow_type, workflow_version, snapshot_overlay }`:

- Dựng **một lần** từ đĩa, với đủ kiểm tra khớp version quy trình.
- Mỗi lệnh thành công: `version = kết_quả.version`, `state = rehydrate(Some(state), events)`.
- Giữ `InstanceState` (kết quả fold), không giữ lịch sử: kích thước không lớn theo số event.
- Overlay là giá trị snapshot đã mã hoá mà lệnh trước sẽ ghi; cần để lệnh kế tính đúng digest precondition. Overlay được thả khi instance không còn proposal đang bay; mặc định tối đa 10.000 instance trong cache.

**Huỷ entry khi:** proposal không về `Committed`; `stage` lỗi; term đổi; vượt trần LRU.

### 3.4 Type-state: trình biên dịch giữ bất biến

```rust
pub struct Spec<T>(T);        // suy đoán: chỉ đọc, sống trong RAM
pub struct Committed<T>(T);   // chỉ tạo được trong module, từ kết quả consensus
```

Không có hàm nào biến `Spec<T>` thành `Committed<T>`. Phản hồi gRPC và cập nhật registry có chữ ký nhận `Committed`. Muốn gửi receipt trước khi commit thì code không biên dịch được.

## 4. Vòng đời của một lệnh trong actor

```mermaid
stateDiagram-v2
    [*] --> Queued: vào mailbox
    Queued --> Dropped: client đã ngắt
    Queued --> Expired: chờ quá command_timeout
    Queued --> Gated: tới lượt
    Gated --> Refused: không phải leader hoặc cổng quá hạn
    Gated --> Staged: decide trên view suy đoán
    Staged --> InFlight: propose, không chờ
    InFlight --> Committed: apply thành công
    InFlight --> Redecide: precondition hỏng
    Redecide --> Staged: bỏ view, nạp state đã commit
    Redecide --> Failed: quá max_prepare_attempts
    InFlight --> Failed: NotLeader hoặc lỗi khác
    Committed --> [*]: receipt
    Failed --> [*]: lỗi, cache bị xoá
    Dropped --> [*]
    Expired --> [*]
    Refused --> [*]
```

Ba chi tiết quan trọng:

1. **Bỏ lệnh không còn người nhận.** Trước khi quyết định, actor kiểm kênh trả lời đã đóng chưa và lệnh đã chờ quá `command_timeout` (30 s) chưa. Bỏ ở đây an toàn tuyệt đối vì chưa có gì vào Raft. Sau khi đã stage thì phải để commit đi tiếp; idempotency key bảo vệ lần thử lại.
2. **Thử lại là quyết định lại.** Một `Retry` không bao giờ dùng lại batch cũ; state đã đổi nên event phải được tính lại.
3. **Lỗi nghiệp vụ trên cache hit được kiểm lại một lần.** Đường ghi ngoài actor có thể đã đổi state; actor xoá view, quyết định lại trên state đã commit rồi mới trả lỗi cho client.

## 5. Khi suy đoán sai

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Partition actor
    participant T as Worker timer
    participant R as Raft + apply

    C->>A: Lệnh 1 trên instance X (view version 5)
    A->>R: Batch A, precondition version = 5
    T->>R: Timer của X nổ, precondition version = 5
    R-->>T: Applied: version 6
    R-->>A: PreconditionFailed
    A->>A: Bỏ view của X, nạp lại version 6, decide lại
    A->>R: Batch A', precondition version = 6
    R-->>A: Applied: version 7
    A-->>C: Receipt
```

Client không thấy `VersionConflict`: với view suy đoán, lệch version nghĩa là "có ai ghi trước", ngữ nghĩa đúng là tính lại. Chỉ sau `max_prepare_attempts` lần lỗi cuối mới tới client. Tỉ lệ `retry/committed` trên 5 % trong 10 phút có cảnh báo, vì nó nói có đường ghi khác đang tranh instance.

Các đường ghi chưa qua actor ở mốc nguồn: worker boundary (timer, message), tác vụ cục bộ, call activity, worker từ xa, batch, governance, lifecycle. Hệ quả chỉ là một lần quyết định lại, không sai dữ liệu.

## 6. Đổi leader giữa chừng

| Tình huống | Điều gì bảo vệ |
|---|---|
| Lệnh đang bay khi leader mất | `client_write` trả lỗi; client nhận `NotLeader`/`Unavailable`, **không bao giờ** nhận receipt; thử lại cùng idempotency key trên leader mới cho đúng một kết quả |
| Leader cũ còn đề xuất | Không đạt quorum; nếu batch đã vào log từ trước, precondition ở apply vẫn chặn ghi đè |
| Kết quả của term cũ về muộn | Mang term của lần nhận; sổ sách bỏ qua outcome khác term |
| Leader vừa được bầu, chưa có quorum ack trong lease | Raft core trả `LeaseExpired` → ánh xạ thành `Unavailable` (không phải `NotLeader`, vì không có leader nào khác để tìm) |

Không có bước "recover database" khi đổi leader: thứ gì đã vào RocksDB thì đã commit; thứ chưa commit chỉ từng ở RAM.

## 7. Idempotency

- Khóa là bộ `(tenant, actor, idempotency_key)`; actor là danh tính **đã kiểm**, không phải trường do bên gọi tự khai.
- Kết quả idempotent ghi cùng batch với event. Ở tầng Raft còn một lớp nữa: `idempotency_scope` của batch, bản ghi "lệnh đã apply" nằm trong state.
- Lần gọi lặp trả `Duplicate` kèm receipt cũ, **sau khi** đã phân quyền lại.
- Bản ghi idempotency có TTL; thử lại muộn hơn TTL bị coi là lệnh mới. Điều này thuộc hợp đồng API.
- Kết quả trùng mà thiếu bản ghi audit đi kèm bị coi là dữ liệu bền hỏng.

## 8. Phân loại lỗi

| Họ lỗi | Ví dụ | Ý nghĩa với bên gọi |
|---|---|---|
| `DomainError` | Lệnh không hợp lệ ở trạng thái hiện tại | Không thử lại |
| `AuthzError` | Thiếu quyền, proof hết hạn, epoch cũ | Không thử lại với cùng proof |
| `StoreError` | `NotLeader`, `Unavailable`, `VersionConflict`, `DiskProtection`, `PartitionReadOnly` | Thử lại cùng idempotency key (trừ xung đột thật) |
| `SandboxError` | `FuelExhausted`, `MemoryExceeded`, `Trap` | Tác vụ lỗi, theo chính sách retry của tác vụ |
| `GovernanceError` | `DualControlRequired`, `ApprovalExpired`, `RequestDigestMismatch` | Cần phê duyệt hợp lệ |
| `RuntimeError` | `DataUnavailableForCompliance` | Dữ liệu đã bị huỷ theo quy định |

## 9. Số đo liên quan

| Đại lượng | Giá trị | Điều kiện |
|---|---|---|
| Một lần `decide` | ≈ 77 µs | Microbenchmark 📐 |
| Một vòng Raft, 1 node, tuần tự | p50 ≈ 0,45 ms | Sau journal + OpenRaft 0.10 📐 |
| Cửa sổ group-commit 2 ms cũ | Chiếm ≈ 2,3 ms của 4,9 ms | Đã bỏ; mặc định 0 📐 |
| Một chặng `spawn_blocking` rỗng | 28–30 µs p50, 124–167 µs p99 | Đã bỏ khỏi đường thành công 📐 |

Vì `decide` nhỏ hơn vòng Raft hơn một bậc, `decide` vẫn chạy tuần tự trong partition; chạy song song giữa các instance chỉ làm khi số đo cho thấy nó là điểm nghẽn.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Một luồng thì chậm" | Luồng đó chỉ làm việc CPU ngắn và đọc cục bộ; phần chậm (đĩa, mạng) chạy song song phía sau |
| "Suy đoán nghĩa là có thể trả lời sai" | Không: trả lời chỉ từ `Committed` |
| "Đã có một writer thì bỏ CAS ở apply" | CAS chặn leader cũ và các đường ghi chưa qua actor |

## Tự kiểm tra

1. Vì sao phân quyền phải đứng trước tra idempotency?
2. Vì sao cache giữ `InstanceState` thay vì snapshot + danh sách event?
3. Lệnh đã stage mà client ngắt kết nối: vì sao không huỷ được nữa?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Thứ tự chuẩn, hai chế độ phát lại, phân loại lỗi | `docs/ARCHITECTURE.md` §5.1 |
| Chữ ký `decide`/`evolve`/`rehydrate` | `crates/bpmp-domain-core/src/workflow/decide.rs`, `evolve.rs` |
| Partition actor, cache, cổng lease, type-state, các deviation | `docs/adr/ADR-018`; `apps/rust/bpmp-engine/src/partition.rs` |
| Trần mailbox và admission mặc định | `apps/rust/bpmp-engine-server/src/config.rs` |
| `LeaseExpired` → `Unavailable` | `docs/adr/ADR-022` §2.6 |
| Số đo cửa sổ 2 ms, chặng `spawn_blocking` | `ADR-018` §1.2; `docs/perf/baseline.md` mục T8 |
