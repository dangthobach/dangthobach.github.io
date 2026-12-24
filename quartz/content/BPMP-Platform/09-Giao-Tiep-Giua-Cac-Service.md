---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, microservices, grpc, kafka, outbox, saga, contracts, sse]
aliases: [BPMP Service Communication, BPMP Kafka Topology]
series: BPMP-Platform
order: 9
---

# 09 — Giao tiếp giữa các service

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/08-Workflow-Runtime|08]]. Bài kế: [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong|10]]. Nền tảng: [[Microservices-Patterns/Transactional-Outbox]], [[Microservices-Patterns/Database-per-Service]].

## Câu hỏi mở đầu

Mười bảy dịch vụ backend, mỗi dịch vụ một database, không có giao dịch phân tán. Một thao tác nghiệp vụ như "tạo hồ sơ rồi khởi động quy trình" chạm ba dịch vụ. Luật nào quyết định khi nào gọi đồng bộ, khi nào phát sự kiện, và làm sao một lần gọi lặp không tạo hai quy trình?

## TL;DR

- **Bốn kiểu giao tiếp, mỗi kiểu một mục đích:** gRPC mTLS cho lệnh và truy vấn nội bộ; REST/OpenAPI ở biên; Kafka cho sự kiện **đã commit**; SSE cho gợi ý làm mới không payload.
- **Luật vàng:** lệnh thay đổi quy trình chỉ đi tới engine; không dịch vụ nào đọc database của dịch vụ khác; Kafka không bao giờ là nơi quyết định một việc đã xảy ra hay chưa.
- Mọi cặp "ghi cục bộ + phát sự kiện" dùng **outbox**; mọi consumer dùng **inbox** khử trùng.
- Thao tác xuyên dịch vụ là **saga có job bền** với id lệnh ổn định.
- Hợp đồng có cổng kiểm tra breaking change; lỗi HTTP theo `application/problem+json`.

## 1. Bốn kiểu giao tiếp

| Kiểu | Dùng cho | Bảo đảm | Không dùng cho |
|---|---|---|---|
| gRPC trên mTLS | Lệnh và truy vấn giữa dịch vụ; stream worker; RPC Raft giữa các node engine | Deadline, huỷ lan truyền, kiểu chặt | Phát tán cho nhiều bên |
| REST + OpenAPI 3.1 | Trình duyệt và client bên thứ ba qua `api-gateway`; PDP theo AuthZEN | Hợp đồng công khai có phiên bản | Gọi nội bộ giữa dịch vụ miền |
| Kafka | Sự kiện đã commit, tín hiệu nạp lại cấu hình, policy bundle, thu hồi | Bền, có thứ tự theo khóa, at-least-once | Quyết định một bước chuyển |
| SSE | Báo UI "dữ liệu đã đổi, hãy nạp lại" | Con trỏ phát lại có giới hạn | Mang dữ liệu nghiệp vụ |

## 2. Bản đồ lời gọi đồng bộ

```mermaid
flowchart LR
    FE["portal + MFE"] -->|"HTTPS: cookie, CSRF"| GW["api-gateway"]
    FE -->|"SSE"| RT["cockpit-gateway"]
    GW -->|"gRPC"| HUM["human-runtime"]
    GW -->|"gRPC"| AUT["authoring-service"]
    GW -->|"gRPC"| PRJ["projection-service"]
    GW -->|"gRPC"| ENG["engine"]
    GW -->|"HTTPS"| CAS["case-service"]
    GW -->|"HTTPS"| NTF["notification-service"]
    GW -->|"HTTPS"| DOC["document-adapter"]
    GW -->|"HTTPS"| INT["integration-hub"]
    GW -->|"HTTPS"| MDM["master-data-service"]
    GW -->|"HTTPS"| AUD["audit-projection"]
    GW -->|"lấy actor proof, AuthZEN"| AZ["authz PDP"]

    AUT -->|"CompileBpmn"| CMP["bpmn-compiler"]
    AUT -->|"CommitRuntimeDeployment"| ENG
    HUM -->|"HandleCommand"| ENG
    CAS -->|"HandleCommand: StartWorkflow"| ENG
    GOV["governance-service"] -->|"Prepare/Commit AbortAndReconcile, RevokeDataKeyCache"| ENG
    PRJ -->|"AuthZEN query-plan"| AZ
    HUM -->|"AuthZEN evaluation"| AZ

    ENG <-->|"Raft RPC, FullSnapshot, ForwardCommand, TransferLeader"| ENG2["engine peer"]
    WK["worker từ xa"] <-->|"OpenDispatchStream: stream hai chiều"| ENG

    CFGU["mọi runtime"] -->|"ResolveConfiguration"| CFG["configuration-service"]
```

Mọi mũi tên nội bộ đều là mTLS và mang hai bằng chứng danh tính (xem [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong]]).

### Các dịch vụ gRPC của engine

| Service | RPC chính | Ai gọi |
|---|---|---|
| `EngineCommandService` | `HandleCommand` | gateway, human-runtime, case-start, worker nội bộ |
| `EngineHistoryService` | `ReadHistoryPage` | gateway (lịch sử tác vụ, dòng thời gian) |
| `EngineDeploymentService` | `CommitRuntimeDeployment`, `GetRuntimeDeployment` | authoring-service |
| `EngineManagementService` | `PublishMessage`, `EnqueueBoundarySignal`, `BroadcastSignal`, `RescheduleTimer`, `ListActiveTimers`, `ReplayDeadLetter`, `RunCompensation`, `ValidateProcessMigration`, `MigrateProcessInstance`, `RunLifecycleMaintenance`, nhóm batch | gateway (màn hình vận hành) |
| `RuntimeOperationsService` | `ListIncidents`, `ResolveIncident`, `CorrelateMessage`, `SetProcessDefinitionSuspension` | gateway |
| `RemoteWorkerDispatchService` | `OpenDispatchStream` | worker |
| `EngineGovernanceService` | `PrepareAbortAndReconcile`, `CommitAbortAndReconcile`, `RevokeDataKeyCache` | governance-service (chứng chỉ được ghim) |

Lệnh tới một follower được **chuyển tiếp tối đa một chặng** tới leader; bên gọi không cần biết ai là leader.

## 3. Topology sự kiện

Quy ước tên: `bpmp.<bounded-context>.<mục đích>.v<schema>.<môi trường>`.

```mermaid
flowchart LR
    ENG["engine: outbox của leader"] -->|"engine.committed-events"| K1(("Sự kiện quy trình"))
    K1 --> HUM["human-runtime"]
    K1 --> PRJ["projection-service"]
    K1 --> RT["cockpit-gateway"]
    K1 --> CSE["case: đồng bộ event"]
    K1 --> NIN["notification: intake"]

    AZ["authz"] -->|"authz.policy-bundles"| K2(("Policy bundle"))
    K2 --> ENG
    K2 --> PRJ
    K2 --> AUT["authoring-service"]
    ENG -->|"policy-bundle-acknowledgements"| AZ
    PRJ -->|"policy-bundle-acknowledgements"| AZ
    AZ -->|"authz.query-revocations + DLQ"| PRJ
    AZ <-->|"tenant.lifecycle / configuration-readiness"| CFG["configuration-service"]

    CFG -->|"configuration.publications"| K3(("Nạp lại cấu hình"))
    K3 --> ENG
    K3 --> GW["api-gateway"]
    K3 --> HUM
    K3 --> PRJ
    K3 --> GOV["governance-service"]

    HUM -->|"human.work-item-changes"| RT
    HUM -->|"human.escalations"| NIN

    CAS["case"] -->|"case.events"| AUD["audit-projection"]
    DOC["document"] -->|"document.events"| AUD
    INT["integration"] -->|"integration.events"| AUD
    MDM["mdm"] -->|"mdm.events"| AUD
```

| Topic | Producer | Consumer | Mục đích |
|---|---|---|---|
| `bpmp.engine.committed-events.v1` | Engine (leader) | human-runtime, projection, cockpit-gateway, case, notification | Sự kiện quy trình, tác vụ, timer đã commit |
| `bpmp.configuration.publications.v1` | configuration-service | engine, gateway, human-runtime, projection, governance | Tín hiệu "có version mới", kéo nội dung qua gRPC |
| `bpmp.authz.policy-bundles.v1` | authz | engine, projection, authoring | Bundle chính sách đã ký |
| `bpmp.authz.policy-bundle-acknowledgements.v1` | engine, projection | authz | Xác nhận từng node đã kích hoạt |
| `bpmp.authz.query-revocations.v1` (+ DLQ) | authz | projection | Epoch thu hồi đơn điệu |
| `bpmp.human.work-item-changes.v1` | human-runtime | cockpit-gateway | Gợi ý làm mới danh sách việc |
| `bpmp.human.escalations.v1` | human-runtime | notification | Leo thang SLA |
| `bpmp.tenant.lifecycle.v1` / `configuration-readiness.v1` | authz / configuration | configuration / authz | Vòng đời tenant |
| `bpmp.{case,document,integration,mdm}.events.v1` | Dịch vụ tương ứng | audit-projection | Tìm kiếm audit liên miền |

Hai mẫu đáng chú ý:

1. **Tín hiệu rồi kéo.** Topic cấu hình không mang nội dung cấu hình; nó báo có version mới, runtime gọi `ResolveConfiguration` qua mTLS để lấy snapshot có hash, rồi hoán đổi tại safe point. Kafka không phải kênh tin cậy cho nội dung nhạy cảm.
2. **Xác nhận ngược.** Phát policy bundle có topic acknowledgement riêng, nên control plane biết từng node đã áp bundle nào và đo được độ hội tụ.

## 4. Outbox, inbox và vì sao cả hai đều cần

```mermaid
sequenceDiagram
    participant S as Dịch vụ phát
    participant DB as DB của nó
    participant R as Relay
    participant K as Kafka
    participant C as Dịch vụ nhận
    participant DC as DB của bên nhận

    S->>DB: BEGIN: đổi trạng thái + chèn outbox, COMMIT
    R->>DB: Đọc outbox chưa phát
    R->>K: Publish, chờ ack
    R->>DB: Đánh dấu đã phát
    K->>C: Giao bản ghi
    C->>DC: BEGIN: chèn inbox(event_id), áp hiệu ứng, checkpoint, COMMIT
    C->>K: Commit offset
```

| Điểm hỏng | Hậu quả | Cái gì cứu |
|---|---|---|
| Chết sau commit DB, trước publish | Sự kiện chưa ra | Relay đọc lại outbox |
| Chết sau ack của broker, trước khi đánh dấu | Phát hai lần | Inbox của consumer |
| Consumer chết sau COMMIT, trước commit offset | Nhận lại | Inbox |
| Bản ghi hỏng hoặc không tin cậy | Không được bỏ qua | Dừng, DLQ chỉ chứa metadata, người vận hành xử lý |

Engine cũng theo đúng mẫu này, chỉ khác là "DB" của nó là state qua Raft và outbox nằm trong batch nguyên tử.

**Luật dựng lại:** mất read model thì phát lại từ sự kiện đã commit; **không** sửa bằng cách truy vấn database của dịch vụ khác.

## 5. Saga xuyên dịch vụ: tạo hồ sơ và khởi động quy trình

```mermaid
sequenceDiagram
    actor U as case-mfe
    participant CA as case-service API
    participant SW as case-start worker
    participant EN as engine
    participant K as Kafka
    participant SY as case: đồng bộ event

    U->>CA: Tạo hồ sơ (Idempotency-Key)
    CA->>CA: TX: hồ sơ START_PENDING + job khởi động + outbox
    CA-->>U: 201, START_PENDING
    SW->>CA: Nhận job đang chờ
    SW->>EN: StartWorkflow với command_id ổn định
    EN-->>SW: Receipt(instance_id)
    SW->>CA: Job STARTED, gắn instance_id
    EN->>K: Sự kiện đã commit
    K->>SY: Tiêu thụ
    SY->>CA: Đồng bộ trạng thái và dòng thời gian
```

Điểm mấu chốt là `command_id` **ổn định** của job: worker chết sau khi engine commit và trước khi ghi `STARTED` sẽ gọi lại với cùng id, engine trả `Duplicate` kèm receipt cũ. Không có quy trình thứ hai.

Khi gateway hết thời gian chờ sau một lệnh có thể đã commit, nó trả kết quả "không xác định, thử lại được"; lần thử lại **phải** dùng cùng idempotency key.

## 6. Realtime: gợi ý, không phải dữ liệu

`cockpit-gateway` tiêu thụ sự kiện từ Kafka và phát SSE chỉ gồm tên tín hiệu (`workflow.changed`, `work-item.changed`) và con trỏ. UI nhận xong thì **nạp lại** qua `api-gateway`, nơi phân quyền được áp như mọi truy vấn khác.

Lý do: kênh đẩy không phải nơi kiểm quyền từng dòng. Nếu SSE mang payload, mỗi kết nối cần một bộ lọc phân quyền riêng và sẽ lệch khỏi đường truy vấn. Mất con trỏ hoặc tràn bộ đệm → client đồng bộ lại toàn bộ.

## 7. Hợp đồng và phiên bản

| Loại | Nơi định nghĩa | Cổng kiểm tra |
|---|---|---|
| Protobuf v1 (18 tệp theo miền) | `contracts/proto/bpmp/` | Lint + kiểm tra breaking so với baseline nhị phân |
| REST | OpenAPI 3.1 | Kiểm tra breaking của OpenAPI |
| AuthZEN 1.0 | `/access/v1/evaluation`, `/evaluations`, `/query-plan` | Test hợp đồng |
| Sự kiện | Envelope Protobuf có `schema_version` và `upcast` | Consumer từ chối schema không hỗ trợ |

Quy tắc Protobuf: chỉ thêm trường và giá trị enum mới; không tái dùng số trường. Hằng giao thức (số trường, tag enum) **không** phải cấu hình runtime.

### Header và định danh

| Header | Vai trò |
|---|---|
| `X-Request-ID`, `X-Correlation-ID` | Nối log và trace xuyên dịch vụ |
| `X-BPMP-Tenant-ID` | Tenant đang hoạt động |
| `X-Command-ID`, `Idempotency-Key` | Khử trùng lệnh |
| `traceparent`, `tracestate` | W3C Trace Context |
| `X-Trace-ID` | Chỉ ở response |

Định danh theo mẫu `[A-Za-z0-9_.:-]{1,128}`.

### Mô hình lỗi HTTP

| Mã | `type` | Ý nghĩa |
|---|---|---|
| 400 | `invalid_request`, `query_validation_failed` | Sai đầu vào |
| 401 / 403 | `unauthorized` / `forbidden` | Chưa xác thực / không đủ quyền |
| 404 | `not_found` | |
| 409 | `version_conflict` | Khoá lạc quan thua |
| 429 | `rate_limit_exceeded` | Vượt hạn mức |
| 502 / 504 | `upstream_unavailable` / `query_timeout` | Phụ thuộc lỗi hoặc quá hạn |

Log có cấu trúc **không bao giờ** chứa token, proof, secret, giá trị idempotency hay dữ liệu cá nhân thô.

## 8. Cấu hình động

```mermaid
flowchart LR
    AD["Quản trị"] --> PUB["Publish version bất biến"]
    PUB --> OBX["Outbox của configuration-service"]
    OBX --> KF["Kafka: tín hiệu"]
    KF --> RTM["Runtime"]
    RTM -->|"gRPC mTLS"| RES["ResolveConfiguration"]
    RES --> SNAP["Snapshot đã phân giải, có hash"]
    SNAP --> SWP["Hoán đổi tại safe point"]
```

Thứ tự phân giải: nền tảng < môi trường < tenant < project < loại quy trình < version quy trình < ghi đè theo instance đã được duyệt. Publication không hợp lệ không thay version tốt gần nhất. Rollback là publish một version mới trỏ về nội dung cũ. Event ghi lại `config_version` và `policy_version` nên điều tra về sau biết quyết định dùng chính sách nào.

Engine chỉ commit offset của tín hiệu **sau khi** đã áp cấu hình; không áp được thì thử lại.

## 9. Tích hợp với hệ thống ngoài

| Hướng | Cơ chế | Bảo vệ |
|---|---|---|
| Ngoài → trong (callback) | Webhook có chữ ký HMAC vào inbox của `integration-hub` hoặc `document-adapter` | Kiểm chữ ký, khử trùng theo id |
| Trong → ngoài | `integration-hub` gọi endpoint đã đăng ký | Chặn SSRF và kiểm soát egress, circuit breaker, bulkhead, sổ giao hàng và sổ bù |
| Tác vụ do bên ngoài thực thi | Worker từ xa mở stream tới engine | Workload proof, credit, lease |
| Tệp | Upload theo luồng (tối đa 50 MiB), cách ly tới khi quét xong | Link tải có chữ ký |

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Event-driven nghĩa là mọi thứ qua Kafka" | Lệnh đi gRPC tới engine; Kafka mang hệ quả |
| "Đã có outbox thì không cần inbox" | Outbox bảo đảm không mất; inbox bảo đảm không áp hai lần |
| "SSE mang dữ liệu cho nhanh" | SSE chỉ mang gợi ý; dữ liệu đi qua đường có phân quyền |
| "Read model lệch thì JOIN sang DB nguồn" | Cấm. Phát lại sự kiện |

## Tự kiểm tra

1. Vì sao topic cấu hình chỉ mang tín hiệu?
2. Trong saga tạo hồ sơ, điều gì ngăn hai quy trình được tạo khi worker chết đúng lúc?
3. Một consumer gặp bản ghi sai chữ ký thì được phép làm gì và không được làm gì?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Danh mục dịch vụ, cổng, giao thức | `docs/ARCHITECTURE.md` §2 |
| Bảng topic và quy ước tên | `docs/ARCHITECTURE.md` §3.2; `docs/DIAGRAMS.md` §3 |
| Danh sách RPC | `contracts/proto/bpmp/**` |
| Luật database theo context, dựng lại projection | `docs/adr/ADR-002`, `ADR-004` |
| Saga khởi động quy trình | `docs/WORKFLOWS.md` §5 |
| Ranh giới BFF, kết quả không xác định sau timeout | `docs/adr/ADR-010` |
| Header, mô hình lỗi, quy tắc log | `docs/ARCHITECTURE.md` §5.3 |
| Cấu hình động | `docs/adr/ADR-007`; `docs/WORKFLOWS.md` §7 |
| DLQ thu hồi chỉ chứa metadata | `docs/WORKFLOWS.md` §10.1 |
