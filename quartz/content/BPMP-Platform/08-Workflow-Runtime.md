---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, workflow, timer, message-correlation, worker, wasm, human-task, compensation, outbox]
aliases: [BPMP Workflow Runtime, BPMP Timer, BPMP Worker]
series: BPMP-Platform
order: 8
---

# 08 — Workflow runtime: timer, message, worker, human task, bù trừ

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/07-RocksDB-Mo-Hinh-Luu-Tru|07]]. Bài kế: [[BPMP-Platform/09-Giao-Tiep-Giua-Cac-Service|09]].

## Câu hỏi mở đầu

Lõi `decide` là hàm thuần: nó không ngủ, không gọi mạng, không biết giờ. Vậy ai làm cho timer nổ đúng hạn, ai gọi hệ thống ngoài, ai chờ con người bấm nút, và làm sao những việc "bẩn" đó không phá tính tất định của lõi?

## TL;DR

- Mọi thứ có tác dụng phụ là **worker nền chỉ chạy trên leader**, đọc việc từ state đã commit và trả kết quả về bằng một **lệnh** đi qua đúng đường có phân quyền.
- Timer: hàng đợi trong RAM phản chiếu chỉ mục đã commit; **một lần nổ = một entry Raft** mang cả bước chuyển lẫn việc hoàn tất timer.
- Worker từ xa: gRPC hai chiều, **credit** là trần tuyệt đối số việc đang bay, mỗi việc có lease và token ký gắn với lease.
- Tác vụ cục bộ chạy trong sandbox Wasm có fuel và trần bộ nhớ.
- Human task là hình chiếu ở dịch vụ riêng; **hoàn tất luôn quay về engine**.
- Outbox là cầu nối duy nhất ra Kafka: phát theo lô, checkpoint theo tiền tố đã được broker xác nhận.

## 1. Vòng đời instance

```mermaid
stateDiagram-v2
    [*] --> Created: StartWorkflow, WIR đã kiểm
    Created --> Running
    Running --> WaitingHuman: user task kích hoạt
    WaitingHuman --> Running: hoàn tất có phân quyền
    Running --> WaitingWorker: service task được phát
    WaitingWorker --> Running: worker xác nhận kết quả
    Running --> Suspended: SuspendInstance
    Suspended --> Running: ResumeInstance
    Running --> Compensating: rollback saga
    Compensating --> Failed: bù trừ xong
    Running --> CompensatingErasurePending: yêu cầu xoá, sổ bù còn việc
    WaitingHuman --> CompensatingErasurePending
    WaitingWorker --> CompensatingErasurePending
    CompensatingErasurePending --> Failed: mọi hiệu ứng đã bù
    CompensatingErasurePending --> TerminatedForCompliance: AbortAndReconcile có phê duyệt kép
    Running --> TerminatedForCompliance: xoá khẩn, sổ bù sạch
    Running --> Completed: tới end event
    Running --> Cancelled: CancelInstance
    Suspended --> Cancelled
    Completed --> [*]
    Failed --> [*]
    Cancelled --> [*]
    TerminatedForCompliance --> [*]
```

## 2. Danh mục worker nền của engine

Tất cả chạy dưới một supervisor: mỗi worker có heartbeat; worker chết thì readiness đổi trong vài giây và tiến trình thoát có kiểm soát.

| Worker | Kích hoạt bởi | Bảo đảm |
|---|---|---|
| Outbox publisher | Có commit mới hoặc theo chu kỳ | At-least-once, có thứ tự; chỉ leader |
| Boundary (timer, signal, message) | Hạn kế tiếp hoặc commit mới | Một proposal mỗi lần nổ timer |
| Tác vụ cục bộ (Wasm) | Tác vụ được kích hoạt | Sandbox có fuel; retry có trần |
| Điều phối worker từ xa | Tác vụ sẵn sàng, lease hết hạn | Credit, lease, fencing |
| Call activity, phát signal | Outbox | Lệnh dẫn xuất có id idempotent tất định |
| Batch runner | Batch mở | Mỗi vòng một chunk mỗi batch, lưu bằng CAS |
| Lifecycle maintenance | Lịch hoặc RPC | Lưu trữ trước, prune sau |
| Snapshot scheduler, quét receiver | Chu kỳ | Hoãn khi thiếu đĩa |
| Bảo vệ đĩa, giám sát chỉ-đọc | Chu kỳ 5 s | Hạ mức có độ trễ |

## 3. Hợp đồng năm bước của boundary runtime

```mermaid
flowchart LR
    A["1 project_once<br/>đọc outbox, dựng đăng ký + checkpoint"] --> B["2 nổ timer đến hạn"]
    B --> C["3 enqueue_signal<br/>lưu bền trước khi ACK transport"]
    C --> D["4 khớp tương quan<br/>đúng một đăng ký, mơ hồ thì từ chối"]
    D --> E["5 hoàn tất hoặc retry có trần, rồi dead-letter"]
```

Bước 1 giải thích vì sao đăng ký timer/signal của một bước không nằm trong batch của lệnh: chúng là **hình chiếu nội bộ** của các event đã commit, dựng bởi worker đọc outbox, có checkpoint riêng trong state. Bước 3 nghĩa là một signal từ ngoài chỉ được xác nhận sau khi đã nằm trong state. Bước 4 từ chối khi một message khớp nhiều hơn một đăng ký: engine không đoán.

## 4. Timer

### 4.1 Trước và sau

| | Đường lease (cũ, còn giữ làm rút lui) | Đường hàng đợi (mặc định) |
|---|---|---|
| Số entry Raft mỗi lần nổ | 3: nhận lease, chuyển bước, hoàn tất | **1** |
| Thời điểm nổ | Ranh giới poll (100 ms) | ≈ 1 ms sau hạn: worker ngủ tới hạn kế |
| Chống nổ hai lần | `lease_version` | `generation` + `due` + digest bản ghi |
| Chết giữa chừng | Lease hết hạn, nhận lại | Không có "giữa chừng": một batch |

### 4.2 Cơ chế

```mermaid
sequenceDiagram
    participant Q as Hàng đợi due (RAM)
    participant W as Worker boundary
    participant S as State đã commit
    participant R as Raft

    W->>Q: pop mục có due ≤ now
    W->>S: load_timer(key)
    alt Bản ghi đã đổi: disarm, reschedule, đã nổ
        W->>W: stale, không ghi gì
    else Còn khớp generation và due
        W->>R: 1 proposal: events + xoá chỉ mục + hoàn tất hoặc re-arm
        alt Applied
            R-->>W: fired
        else Precondition digest của timer sai
            R-->>W: stale, không ghi gì
        else Lỗi khác
            W->>R: ghi attempts+1, retry_at hoặc dead-letter
        end
    end
    W->>W: ngủ min(poll, hạn kế − now), dậy sớm khi có commit
```

- Hàng đợi là **bộ nhớ đệm**: giữ `(due, key)` trong cửa sổ `[0, now + horizon]`, trần 100.000 mục; dựng lại từ chỉ mục khi rỗng, theo chu kỳ, và khi đổi leader. Chạm trần thì timer ngoài cửa sổ nổ **muộn** chứ không mất, và có gauge báo.
- Disarm và reschedule không cập nhật hàng đợi; mục cũ bị phát hiện stale lúc nổ. Giá là một lần đọc điểm, không có ghi.
- **Cửa sổ nổ đang bay:** mỗi vòng chuẩn bị một đợt timer đến hạn, mỗi instance chỉ một timer trong đợt (để hai commit không tranh version), rồi gửi qua cửa sổ trượt mặc định 8 lần nổ đồng thời. Store báo không sẵn sàng thì dừng cửa sổ, phần chưa gửi về hàng đợi và không tính là một lần thử.

Số đo 📐: 1,00 entry mỗi lần nổ trên cả 1 và 3 node. Burst 1.000 timer cùng hạn trong lúc 32 client lệnh đang tranh, 1 node: cửa sổ 1 cho khoảng 300 timer/s, cửa sổ 8 khoảng 2.100, cửa sổ 32 khoảng 4.600.

## 5. Message và signal

| Loại | Đường vào | Định tuyến |
|---|---|---|
| Message có tương quan | `PublishMessage` / `CorrelateMessage` | Khớp đúng **một** đăng ký theo khóa tương quan; không có ai chờ thì đệm có TTL |
| Signal tới một instance | `EnqueueBoundarySignal` | Theo đăng ký của instance |
| Signal phát rộng | `BroadcastSignal` | Worker phát lần lượt, phạm vi theo project |

Mỗi lần giao là một lệnh có id idempotent dẫn xuất tất định, nên giao lặp là `Duplicate`.

## 6. Worker từ xa

```mermaid
sequenceDiagram
    participant W as Worker
    participant E as Engine leader
    participant S as State

    W->>E: Registration(worker_id, capabilities, initial_credit, workload proof)
    E-->>W: Registered(lease của phiên)
    loop Có tác vụ sẵn sàng và inflight < credit
        E->>S: Ghi lease tác vụ + digest của token
        E-->>W: Assignment(assignment_id, token ký, lease_expires, input)
    end
    W->>E: Ack(ACCEPTED)
    W->>E: Credit(available = N)
    W->>E: Ack(COMPLETED, outputs, đúng token)
    E->>E: Lệnh hoàn tất tác vụ đi qua đường lệnh thường
    W->>E: Heartbeat
```

| Cơ chế | Chi tiết | Chống lại |
|---|---|---|
| Credit | `available_credit` là **trần tuyệt đối** số việc đang bay, không phải số gia; 0 = hãm mà không ngắt phiên | Engine nhồi worker chậm |
| Lease | Mỗi assignment có hạn; hết hạn thì thu hồi và phát lại | Worker chết im lặng |
| Token | Ký, gắn với lệnh và lease; engine lưu SHA-256 của token cùng lease và đòi đúng token khi ack | Ack giả, ack của lease cũ |
| Fencing | `lease_version` tăng mỗi lần phát lại | Hai worker cùng tin mình giữ việc |
| Số thứ tự frame | Mỗi frame có `frame_sequence` trong phiên | Frame lặp, mất thứ tự |
| Lỗi BPMN | Ack có cờ `is_bpmn_error` và mã lỗi | Phân biệt lỗi nghiệp vụ (đi nhánh boundary error) với lỗi kỹ thuật (retry) |

Bất biến: `0 ≤ inflight(worker) ≤ credit(worker)`. Giá trị trong cấu hình thử: lease 30 s, heartbeat timeout 10 s, tối đa 5 lần thử, credit tối đa 64 mỗi worker.

## 7. Tác vụ cục bộ trong sandbox Wasm

Logic nhỏ cần độ trễ thấp chạy ngay trong tiến trình engine, nhưng không phải code native:

| Giới hạn | Giá trị trong cấu hình thử |
|---|---|
| Fuel (đơn vị lệnh máy ảo) | 1.000.000 |
| Bộ nhớ tuyến tính | 16 MiB |
| Kích thước module | 1 MiB |
| Input / output | 64 KiB mỗi chiều |
| Stack | 1 MiB |

Vượt fuel, vượt bộ nhớ hay trap đều thành lỗi có kiểu (`FuelExhausted`, `MemoryExceeded`, `Trap`) và đi vào chính sách retry của tác vụ. Module không có quyền gì ngoài những gì được cấp tường minh.

## 8. Human task

```mermaid
stateDiagram-v2
    [*] --> Open: sự kiện HumanTaskActivated
    Open --> Claimed: Claim, khoá lạc quan
    Claimed --> Open: Unclaim
    Claimed --> Claimed: Delegate, kiểm ràng buộc phân công
    Claimed --> Completing: Complete, chuyển lệnh sang engine
    Completing --> Completed: sự kiện HumanTaskCompleted
    Open --> Cancelled: instance huỷ hoặc boundary ngắt
    Claimed --> Cancelled
    Completed --> [*]
    Cancelled --> [*]
```

- `human-runtime` dựng work item từ sự kiện đã commit, qua một inbox khử trùng.
- Nhận việc, uỷ quyền, thao tác hàng loạt (tối đa 20 mục, cho phép thành công một phần) là giao dịch cục bộ trên PostgreSQL với khoá lạc quan.
- **Hoàn tất** không tự chốt: nó gửi `CompleteHumanTask` kèm actor proof gốc sang engine, và chỉ chuyển `Completed` khi nhận sự kiện từ Kafka.
- Leo thang SLA là worker riêng, phát sự kiện leo thang cho dịch vụ thông báo.

## 9. Bù trừ và tuân thủ

Engine giữ **sổ bù trừ** (compensation ledger): mỗi hiệu ứng ra ngoài có một mục, không chứa dữ liệu cá nhân, chỉ có tham chiếu mờ tới thao tác.

| Chính sách | Hành vi |
|---|---|
| `CompensationBeforeErasure` (mặc định) | Việc bù tiếp tục; huỷ khoá chờ tới khi mọi mục cần thiết ở trạng thái `Compensated` |
| `AbortAndReconcile` (ngoại lệ pháp lý) | Engine kiểm lại maker/checker khác nhau, capability, hạn, digest của sổ đang chờ; rồi commit **nguyên tử**: `TerminatedForCompliance` + mục sổ `ReconciliationRequired` + một work item đối soát cho mỗi hiệu ứng còn treo + audit + outbox |

Dịch vụ governance không bao giờ ghi vào state của engine; nó gửi lệnh có bằng chứng gắn với trạng thái. Chỉ **sau** commit đó nó mới được yêu cầu engine dựng rào thu hồi cache khoá rồi gọi KMS huỷ khoá.

## 10. Sự cố, dead-letter, thao tác hàng loạt

- **Incident:** lỗi khi chạy một bước được ghi thành event incident trên instance; có RPC liệt kê và giải quyết.
- **Dead-letter:** việc hết lượt retry lưu đủ ngữ cảnh kèm idempotency key. Replay chạy **cục bộ đúng một node** trên state hiện hành (không chạy lại các bước đã xong), kiểm quyền người replay, ghi audit, và bị từ chối nếu instance đã kết thúc vì tuân thủ.
- **Batch operation:** worker chỉ chạy trên leader, lấy batch mở cũ nhất trước, mỗi vòng một chunk (mặc định 16 mục) cho tối đa 8 batch. Mỗi mục đi qua đúng đường lệnh có phân quyền với id idempotent `batch:<id>:<instance>`, nên chạy lại sau crash là `Duplicate`.

## 11. Outbox publisher

```mermaid
flowchart LR
    S["outbox trong state<br/>be64(seq) đơn điệu"] --> R["Đọc một lô từ checkpoint"]
    R --> F["Lọc theo mức lịch sử"]
    F --> P["Đưa cả lô cho producer, chờ mọi ack"]
    P --> A{"Tiền tố đã ack"}
    A --> C["Một checkpoint tới cuối tiền tố"]
    A --> X["Phần chưa ack: gửi lại có backoff"]
```

- Checkpoint ghi **một lần mỗi tiền tố đã ack**, không phải mỗi bản ghi.
- Crash sau khi broker ack và trước checkpoint → phát lại cùng `event_id`. Consumer phải khử trùng và áp hiệu ứng cùng checkpoint của mình trong một giao dịch.
- Kafka ngừng → backlog outbox tăng, có metric và cảnh báo; lệnh đã commit vẫn đúng.
- Lỗ hổng số thứ tự, envelope hỏng, schema không hỗ trợ → dừng và vào đường xử lý có người vận hành; consumer không được bỏ qua.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Timer cần một scheduler ngoài" | Chỉ mục theo hạn nằm trong state đã commit; hàng đợi RAM chỉ là cache |
| "Worker báo xong là bước đã qua" | Bước chỉ qua khi lệnh hoàn tất được commit; ack sai token bị từ chối |
| "Exactly-once tới Kafka" | Là at-least-once + khử trùng ở consumer |
| "Human task hoàn tất ở dịch vụ human" | Hoàn tất là một lệnh của engine |

## Tự kiểm tra

1. Vì sao một lần nổ timer cần đúng một entry Raft, và cái gì làm lần nổ thứ hai thành stale?
2. Credit là trần tuyệt đối thay vì số gia: điều đó tránh được lỗi nào khi frame bị lặp?
3. Vì sao huỷ khoá phải đứng sau commit `TerminatedForCompliance`?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Vòng đời instance và work item | `docs/DIAGRAMS.md` §6 |
| Hợp đồng năm bước của boundary | `docs/ARCHITECTURE.md` §5.3 |
| Timer hàng đợi, cửa sổ đang bay, số đo | `docs/adr/ADR-019`; `docs/perf/baseline.md` mục T7, T18, ADR-022 |
| Giao thức worker từ xa | `contracts/proto/bpmp/engine/v1/worker.proto` |
| Giới hạn Wasm, lease, credit trong cấu hình thử | `platform/e2e/runtime/configuration-service.sql` |
| Sổ bù trừ, `AbortAndReconcile` | `docs/adr/ADR-005` |
| Dead-letter replay | `docs/WORKFLOWS.md` §10.2 |
| Batch runner | `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T22 |
| Outbox theo lô | `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T11; `ADR-002` |
