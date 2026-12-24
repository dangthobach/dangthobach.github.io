---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, architecture, workflow-engine, microservices, microfrontend]
aliases: [BPMP Kiến trúc tổng thể]
series: BPMP-Platform
order: 1
---

# 01 — Kiến trúc tổng thể

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài kế: [[BPMP-Platform/02-Vi-Sao-Chon-Giai-Phap-Nay|02 Vì sao chọn giải pháp này]].

## Câu hỏi mở đầu

Một nền tảng quy trình phải trả lời được ba câu khi có sự cố: *bước này đã xảy ra chưa*, *ai được phép làm bước đó*, và *nếu chạy lại thì có ra đúng kết quả cũ không*. Kiến trúc BPMP được tổ chức để ba câu đó có **đúng một nơi** trả lời.

## TL;DR

- Hệ thống chia năm tầng: portal microfrontend → cổng vào (BFF + realtime) → **lõi Rust có thẩm quyền** → dịch vụ miền Go → hạ tầng (Kafka, PostgreSQL, Redis, KMS).
- **Chỉ engine** diễn giải WIR và quyết định chuyển trạng thái quy trình. Mọi dịch vụ khác là điều khiển (control plane), chiếu (projection) hoặc thực thi (worker).
- Sự thật về quy trình nằm ở **Raft log đã được quorum ghi bền**; RocksDB state là hình chiếu tất định của log; Kafka chỉ mang sự kiện đã commit ra ngoài.
- Mỗi bounded context có database riêng; không có JOIN xuyên dịch vụ.
- Hai danh tính được kiểm độc lập ở mọi chặng nội bộ: dịch vụ gọi (workload) và người dùng cuối (actor).

## 1. Sáu nguyên tắc kiến trúc

| # | Nguyên tắc | Hệ quả thấy được trong code |
|---|---|---|
| 1 | Lõi tất định, không I/O | Crate lõi không có clock, random, mạng, DB; mọi giá trị không tất định đi vào qua lệnh hoặc ngữ cảnh quyết định |
| 2 | Raft log + RocksDB là nguồn sự thật; Kafka chỉ tích hợp | Event, idempotency, audit phân quyền, outbox của một lệnh nằm trong **một** batch nguyên tử |
| 3 | Database theo bounded context | Mỗi dịch vụ Go có schema PostgreSQL riêng, bật `FORCE ROW LEVEL SECURITY` theo tenant |
| 4 | Zero-trust hai danh tính, một bộ đánh giá phân quyền | mTLS + workload proof + actor proof; cùng một crate đánh giá ở engine, PDP và query plan |
| 5 | Hợp đồng có phiên bản | Protobuf v1 qua cổng kiểm tra breaking change; REST theo OpenAPI 3.1; cấu hình là version bất biến |
| 6 | Giao diện module hoá | Một shell nạp các microfrontend qua Module Federation theo danh mục có chữ ký |

## 2. Bối cảnh hệ thống

```mermaid
flowchart TB
    U["Người dùng nghiệp vụ, người mô hình hoá, quản trị, vận hành"]
    IDP["OIDC Identity Provider"]
    EXT["Hệ thống ngoài: lõi nghiệp vụ, ESB, RPA, OCR"]
    NOTI["Kênh thông báo: email, SMS, push"]
    KMS["KMS: bọc và huỷ khoá dữ liệu"]
    OBJ["Object storage và máy quét mã độc"]
    BPMP["BPMP Platform"]

    U -->|"HTTPS: OIDC PKCE, SSE"| BPMP
    BPMP <-->|"Authorization Code, JWKS, backchannel logout"| IDP
    BPMP <-->|"mTLS, webhook HMAC, worker từ xa"| EXT
    BPMP -->|"gửi thông báo"| NOTI
    BPMP <-->|"wrap, unwrap, crypto-shred"| KMS
    BPMP <-->|"upload theo luồng, quét trước khi phát hành"| OBJ
```

## 3. Sơ đồ container

```mermaid
flowchart LR
    subgraph FE["Portal microfrontend"]
        SH["portal-shell: host, layout, nạp danh mục có chữ ký"]
        MF["8 MFE: task, studio, case, notification, document, integration, admin, monitoring"]
        SH --> MF
    end

    subgraph EDGE["Cổng vào"]
        GW["api-gateway: BFF, REST, phiên, CSRF, rate limit"]
        RT["cockpit-gateway: SSE, tín hiệu làm mới"]
        RDS[("Redis: phiên và hạn mức")]
        GW --- RDS
    end

    subgraph CORE["Lõi Rust có thẩm quyền"]
        ENG["bpmp-engine-server x3: Raft + journal + RocksDB"]
        CMP["bpmn-compiler: BPMN/DMN/CMMN thành WIR"]
        GOV["governance-service: phê duyệt kép, vòng đời khoá"]
        AZ["authz control plane + PDP AuthZEN"]
    end

    subgraph DOM["Dịch vụ miền Go"]
        AUT["authoring-service"]
        HUM["human-runtime"]
        CFG["configuration-service"]
        PRJ["projection-service"]
        CAS["case-service"]
        NTF["notification-service"]
        DOC["document-adapter"]
        INT["integration-hub"]
        MDM["master-data-service"]
        AUD["audit-projection"]
    end

    subgraph INF["Hạ tầng"]
        KAF[("Kafka")]
        PG[("PostgreSQL + pooler: mỗi context một schema")]
        OT["OpenTelemetry Collector"]
    end

    FE -->|"HTTPS, cookie, CSRF, SSE"| GW
    FE -->|"SSE"| RT
    GW -->|"gRPC mTLS + 2 proof"| CORE
    GW -->|"gRPC/HTTPS mTLS + 2 proof"| DOM
    AUT --> CMP
    AUT --> ENG
    HUM --> ENG
    CAS --> ENG
    GOV --> ENG
    PRJ --> AZ
    ENG -->|"outbox của leader"| KAF
    AZ -->|"policy bundle, thu hồi"| KAF
    CFG -->|"tín hiệu nạp lại"| KAF
    DOM <--> KAF
    RT <--> KAF
    DOM --- PG
    AZ --- PG
    GOV --- PG
```

## 4. Danh mục thành phần

### 4.1 Lõi Rust

| Thành phần | Lưu trữ | Trách nhiệm | Không bao giờ làm |
|---|---|---|---|
| `bpmp-engine-server` (3 node) | Journal + RocksDB nhúng | Diễn giải WIR, state machine Raft, phân quyền chuyển trạng thái, timer, điều phối worker, sổ bù trừ, phát outbox | Phục vụ truy vấn danh sách cho UI |
| `bpmn-compiler` | Không trạng thái | Kiểm tra và biên dịch AOT, ký WIR | Giữ trạng thái runtime |
| `governance-service` | PostgreSQL | Phê duyệt maker/checker, rào thu hồi cache khoá, huỷ khoá | Ghi thẳng vào state của engine |
| Authz control plane + PDP | PostgreSQL | Quản trị vai trò/thuộc tính/guardrail, ký và phát policy bundle, PDP theo AuthZEN 1.0 | Quyết định chuyển trạng thái thay engine |

Các crate dùng chung quan trọng: lõi miền (`decide`/`evolve`/`rehydrate`), bộ đánh giá phân quyền không I/O, state machine Raft, adapter RocksDB + journal, mã hoá payload, adapter KMS, adapter Wasmtime.

### 4.2 Dịch vụ miền Go

| Dịch vụ | Sở hữu | Ghi chú |
|---|---|---|
| `api-gateway` | Phiên trình duyệt (Redis, tạm thời) | BFF theo miền; không sở hữu aggregate nào |
| `human-runtime` | Work item, phân công, SLA, lịch sử tác vụ | Hoàn tất tác vụ luôn quay về engine |
| `authoring-service` | Mô hình quy trình/quyết định/form, version, hàng đợi deploy | Gọi compiler rồi deploy tuần tự |
| `configuration-service` | Hồ sơ cấu hình bất biến theo version | Phát tín hiệu nạp lại qua Kafka |
| `projection-service` | Read model dựng lại được | Truy vấn có phân quyền đẩy xuống SQL |
| `cockpit-gateway` | Không trạng thái | Chỉ phát "gợi ý làm mới", không mang payload |
| `case-service` | Hồ sơ vụ việc, saga khởi động quy trình | Bốn binary: API, outbox, start worker, đồng bộ event |
| `notification-service` | Template, bản phát hành, lần gửi | Circuit breaker theo nhà cung cấp |
| `document-adapter` | Siêu dữ liệu tài liệu | Cách ly tệp tới khi quét xong |
| `integration-hub` | Danh bạ endpoint, sổ giao hàng | Chặn SSRF, bulkhead |
| `master-data-service` | Dataset danh mục có version | Maker/checker cho thay đổi |
| `audit-projection` | Chỉ mục audit liên miền đã che dữ liệu nhạy cảm | Dựng lại được từ sự kiện |

### 4.3 Giao diện

Vite + Module Federation 2, React 19, TypeScript, một thư viện UI dùng chung. `portal-shell` là host; 8 MFE mỗi cái một route gốc và một capability tối thiểu để được nạp (ví dụ `task.read`, `workflow.query.all`). MFE chỉ nói chuyện với `api-gateway`.

## 5. Ai giữ sự thật

```mermaid
flowchart LR
    CMD["Lệnh"] --> LOG["Raft log trên journal<br/>quorum fdatasync"]
    LOG --> ST["RocksDB state<br/>hình chiếu tất định tới last_applied"]
    ST --> OB["Outbox trong state"]
    OB -->|"ack rồi mới checkpoint"| K["Kafka: sự kiện đã commit"]
    K --> H["human-runtime DB"]
    K --> P["projection DB"]
    K --> C["case DB"]
    K --> S["SSE: gợi ý làm mới"]
```

| Kho | Vai trò | Mất thì sao |
|---|---|---|
| Journal (Raft log) | Bản ghi bền có thẩm quyền | Mất quorum = dừng ghi; không được coi là dựng lại được |
| RocksDB state | Hình chiếu của log, bền tối thiểu tại mỗi durability barrier | Một node mất: nhận snapshot từ leader |
| Outbox | Cầu nối sau commit | Kafka chậm thì outbox dày lên, lệnh đã commit vẫn đúng |
| Kafka | Luồng tích hợp | Phát lại từ outbox; consumer phải khử trùng |
| PostgreSQL của dịch vụ miền | Dữ liệu của context đó + read model | Read model dựng lại từ sự kiện |
| Redis | Phiên, hạn mức | Người dùng đăng nhập lại |

Chi tiết: [[BPMP-Platform/05-Raft-Journal-Va-Do-Ben]] và [[BPMP-Platform/07-RocksDB-Mo-Hinh-Luu-Tru]].

## 6. Một yêu cầu đi qua hệ thống

```mermaid
sequenceDiagram
    autonumber
    actor UI as task-mfe
    participant GW as api-gateway
    participant HR as human-runtime
    participant EN as engine leader
    participant KF as Kafka
    participant RT as cockpit-gateway

    UI->>GW: POST hoàn tất tác vụ (cookie + CSRF + Idempotency-Key)
    GW->>GW: Kiểm phiên, hạn mức, lấy actor proof
    GW->>HR: gRPC mTLS + workload proof + actor proof
    HR->>HR: Kiểm version lạc quan, ràng buộc phân công
    HR->>EN: HandleCommand(CompleteHumanTask)
    EN->>EN: Kiểm 2 proof, phân quyền, decide, mã hoá
    EN->>EN: Raft commit 1 batch nguyên tử
    EN-->>HR: Receipt (version, event id)
    HR-->>GW: Đã chấp nhận
    GW-->>UI: 200
    EN->>KF: Phát sự kiện đã commit
    KF->>HR: HumanTaskCompleted
    HR->>HR: Chốt trạng thái COMPLETED
    HR->>KF: work-item-changes
    KF->>RT: Gợi ý không payload
    RT-->>UI: SSE work-item.changed
    UI->>GW: Nạp lại danh sách
```

Điểm cần nhớ: `human-runtime` **không** tự chốt tác vụ hoàn tất khi engine trả receipt; nó chốt khi nhận sự kiện đã commit từ Kafka. Nhờ vậy read model của nó luôn là hệ quả của log, không phải của một lời gọi RPC có thể bị lặp.

## 7. Triển khai

```mermaid
flowchart TB
    subgraph ING["Biên"]
        WEB["portal-shell + MFE: tệp tĩnh"]
        E1["api-gateway, cockpit-gateway"]
    end
    subgraph SS["StatefulSet: engine"]
        N1["engine 1 + volume riêng"]
        N2["engine 2 + volume riêng"]
        N3["engine 3 + volume riêng"]
        N1 <-->|"peer mTLS"| N2
        N2 <-->|"peer mTLS"| N3
        N3 <-->|"peer mTLS"| N1
    end
    subgraph DEP["Deployment: không trạng thái, co giãn ngang"]
        D1["authz, compiler, governance"]
        D2["dịch vụ miền Go"]
    end
    subgraph BK["Hạ tầng"]
        B1["PostgreSQL + pooler"]
        B2["Kafka"]
        B3["Redis"]
        B4["KMS"]
        B5["OTel, Prometheus, Grafana"]
    end
    WEB --> E1
    E1 --> SS
    E1 --> DEP
    DEP --> B1
    DEP --> B2
    SS --> B2
    SS --> B4
    E1 --> B3
    SS --> B5
    DEP --> B5
```

Engine là tầng **có trạng thái**: mỗi node một volume, không bao giờ hai tiến trình chung thư mục ghi. Mọi thứ khác co giãn như pod thường. Hệ quả cho việc scale ở [[BPMP-Platform/11-Scale-Va-Cao-Tai]].

## 8. Điểm mạnh của kiến trúc

| Nhóm | Điểm mạnh | Cơ chế tạo ra nó | Bài chi tiết |
|---|---|---|---|
| Tính đúng | Không có "nửa lệnh" | Event + idempotency + audit + outbox + timer trong một batch nguyên tử, áp dụng có precondition | 05, 07 |
| Tính đúng | Phát lại ra đúng state cũ | Lõi thuần; cấu hình và thời gian là tham số tường minh | 04 |
| Tính đúng | Follower không thể diễn giải khác leader | Nhân bản **state-delta**, follower chỉ so precondition rồi ghi byte | 02, 05 |
| Bảo mật | Không có chuyển trạng thái nào thiếu bằng chứng quyền | Phân quyền nhúng trong engine, bản ghi ALLOW commit cùng event | 10 |
| Bảo mật | Dữ liệu nhạy cảm xoá được dù log bất biến | Mã hoá theo phạm vi khoá, huỷ khoá sau khi trạng thái tuân thủ đã bền | 10 |
| Vận hành | Suy đoán không làm bẩn đĩa | State suy đoán chỉ ở RAM; đổi leader là bỏ cache, không recover DB | 04 |
| Vận hành | Mỗi cơ chế có công tắc rút lui | `command_path`, `log_backend`, `journal_sync`, `timer_path`... đổi bằng cấu hình + khởi động lại | 12 |
| Vận hành | Không có cơ chế nào "chạy mù" | Metric và alert được thêm cùng thay đổi tạo ra cơ chế | 12 |
| Hiệu năng | Một `fdatasync` phục vụ nhiều commit | Lõi Raft gộp client write, sync thread gộp append | 05, 11 |
| Hiệu năng | Timer nổ = 1 entry Raft | Chuyển bước và hoàn tất timer cùng một proposal | 08 |
| Mở rộng | Dịch vụ miền độc lập phát hành | Hợp đồng có phiên bản, sự kiện đã commit, không chung schema | 09 |

## 9. Giới hạn cần biết trước

- Tầng engine hiện là **một nhóm Raft**: một leader là điểm tuần tự hoá ghi. Nhiều nhóm là thiết kế đích 🎯.
- Một số phần tử BPMN bị từ chối lúc biên dịch có chủ đích (xem [[BPMP-Platform/03-Compiler-Va-WIR]]).
- Số đo so sánh với engine khác chưa cùng đơn vị công việc; series không tuyên bố "nhanh hơn N lần".
- Chaos mất điện thật trên block device chưa chạy tự động.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Kafka là event store của quy trình" | Không. Kafka nhận bản sao sau commit; Kafka sập không làm lệnh đã trả lời mất hiệu lực |
| "Gateway đã kiểm quyền thì engine tin" | Không. Engine kiểm lại cả hai proof và phân quyền trước khi tra idempotency |
| "RocksDB là nơi bền nhất" | Nơi bền là Raft log; state được ghi không fsync từng entry và được bù bằng replay |
| "Thêm node engine là thêm thông lượng ghi" | Không. Thêm replica tăng chịu lỗi; thông lượng ghi tăng bằng thêm partition |

## Tự kiểm tra

1. Vì sao `human-runtime` chờ sự kiện Kafka mới chốt COMPLETED thay vì dùng receipt của engine?
2. Thành phần nào được phép giữ trạng thái quy trình có thẩm quyền? Thành phần nào chỉ giữ hình chiếu?
3. Nếu Kafka ngừng 10 phút, những gì vẫn đúng và những gì trễ?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Sáu nguyên tắc, danh mục dịch vụ và cổng | `docs/ARCHITECTURE.md` §1–§2 |
| Engine là nơi duy nhất diễn giải WIR | `docs/adr/ADR-001` |
| Raft log là bản ghi bền, state là hình chiếu | `docs/adr/ADR-002`, `ADR-016` §2.4 |
| Database theo context, cấm SQL chéo | `docs/adr/ADR-004`, `ADR-011` |
| BFF không sở hữu aggregate | `docs/adr/ADR-010` |
| Human task chốt theo sự kiện đã commit | `docs/WORKFLOWS.md` §4 |
| Sơ đồ container, topology triển khai | `docs/DIAGRAMS.md` §2, §5 |
