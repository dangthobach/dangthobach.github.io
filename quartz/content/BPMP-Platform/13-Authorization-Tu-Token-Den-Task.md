---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, authorization, token, session, capability, rbac, abac, tbac, revocation, edge-cases]
aliases: [BPMP Authorization Workflow, BPMP Token Lifecycle, BPMP Capability Manifest, BPMP TBAC]
series: BPMP-Platform
order: 13
---

# 13 — Authorization chuyên sâu: từ token tới từng tác vụ

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài nền: [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong|10 Bảo mật từ ngoài vào trong]]. Bài này đi sâu vào **luồng**: token nào sinh ở đâu, sống bao lâu, mang gì, và điều gì xảy ra khi quyền thay đổi giữa chừng.

## Câu hỏi mở đầu

Một người đang mở danh sách công việc. Quản trị viên vừa gỡ vai trò "duyệt" của người đó. Nút "Hoàn tất" trên màn hình biến mất sau bao lâu? Nếu người đó bấm kịp trước khi nút biến mất thì sao? Và nếu yêu cầu đã rời trình duyệt, đang nằm giữa gateway và engine thì sao?

## TL;DR

- BPMP **không phát access token hay refresh token cho trình duyệt**, và cũng **không giữ** access/refresh token của IdP. Trình duyệt chỉ có một cookie phiên mờ và một CSRF token.
- Thứ đóng vai trò "access token" là **actor proof**: một bản ghi Protobuf ký Ed25519, sống **15 giây**, được cấp **cho từng yêu cầu**, gắn với tenant + dịch vụ đích + id lệnh. Quyền trong proof được đọc từ database **tại thời điểm cấp**.
- Vì proof sống ngắn và cấp theo yêu cầu, **không cần refresh**: "làm mới quyền" xảy ra tự nhiên ở yêu cầu kế tiếp.
- Frontend không cầm quyền; nó cầm một **capability manifest**: bảng `capability → granted` do gateway tính sẵn. Manifest chỉ để ẩn/hiện giao diện, mặc định từ chối khi chưa nạp xong.
- Backend là **RBAC cấp quyền ứng viên + ABAC thu hẹp theo thuộc tính và cây tổ chức + ràng buộc theo tác vụ (TBAC) + guardrail tách nhiệm vụ**, đánh giá ở ba điểm: gateway (thô), dịch vụ miền (tinh), engine (cuối cùng).
- Đổi vai trò hay quyền làm tăng một **epoch** ngay trong giao dịch đổi dữ liệu; proof cũ có epoch thấp hơn sàn thì bị từ chối ở mọi điểm kiểm.

## 1. Bản đồ tổng quát

### 1.1 Bốn câu hỏi, bốn cơ chế

| Câu hỏi | Trả lời bằng | Ai trả lời |
|---|---|---|
| Người này là ai? | Xác thực OIDC tại IdP | IdP |
| Phiên này còn hiệu lực không? | Phiên phía server + cookie | Gateway |
| Dịch vụ nào đang gọi, thay mặt ai, cho lệnh nào? | Workload proof + actor proof | Bên nhận tự kiểm chữ ký |
| Người này được làm việc này trên đối tượng này không? | Bộ đánh giá phân quyền | PDP, dịch vụ miền, engine |

### 1.2 Bảng các "token" trong hệ thống

| Vật mang | Ai phát | Ai giữ | Sống bao lâu | Mang gì | Tới trình duyệt? |
|---|---|---|---|---|---|
| ID token của IdP | IdP | Gateway, chỉ trong lúc xử lý callback | Một lần dùng | `iss`, `sub`, `sid`, `acr`, `auth_time`, nonce | Không |
| Access/refresh token của IdP | IdP | **Không ai**: gateway bỏ qua khi giải mã phản hồi | — | — | Không |
| Cookie phiên | Gateway | Trình duyệt (`HttpOnly`, `Secure`, `SameSite=Lax`) | Tuyệt đối 8 giờ + hết hạn nhàn rỗi trượt | 32 byte ngẫu nhiên, **không có nghĩa** | Có, nhưng JS không đọc được |
| CSRF token | Gateway | Trình duyệt (cookie `SameSite=Strict`, JS đọc được) | Bằng phiên | 32 byte ngẫu nhiên; server chỉ lưu SHA-256 | Có |
| Bản ghi phiên | Gateway | Redis | Bằng phiên | tenant, actor, `(issuer, subject)`, `sid` của IdP, `acr`, `auth_time`, IP, user agent | Không |
| **Actor proof** (`SignedActorContext`) | Dịch vụ phân quyền | Gateway, chuyển tiếp cho dịch vụ đích | **15 s** (trần cấu hình 60 s) | Vai trò, capability, thuộc tính, assignment, hai epoch, audience, id lệnh | Không |
| Workload proof | Dịch vụ gọi tự ký | Dịch vụ gọi | Ngắn | tenant, workload, id lệnh | Không |
| Proof uỷ quyền cho job | Dịch vụ phân quyền | `human-runtime` | Theo job, có trần | Bản sao proof gốc, id lệnh `bulk-job:<id>` | Không |
| Transaction Token (`txntoken+jwt`) | Dịch vụ phát token giao dịch | Client máy-máy | Tối đa 5 phút | Ngữ cảnh giao dịch, EdDSA | Không |
| JWT gốc của client API | IdP | Client không phải trình duyệt | Theo IdP | Danh tính; engine tự kiểm | Không |
| **Capability manifest** | Gateway | Trình duyệt, trong bộ nhớ | Gợi ý 300 s | `capability → granted`, danh sách MFE được nạp | Có; **không phải token**, không dùng để gọi API |

Ba hàng in đậm là trục của bài: cookie phiên trả lời "còn đăng nhập không", actor proof trả lời "được làm gì ngay lúc này", manifest trả lời "nên vẽ gì lên màn hình".

```mermaid
flowchart LR
    subgraph B["Trình duyệt"]
        CK["Cookie phiên + CSRF"]
        MF["Capability manifest trong RAM"]
    end
    subgraph G["api-gateway"]
        SS["Phiên trong Redis"]
        PEP1["PEP thô"]
    end
    subgraph A["Dịch vụ phân quyền"]
        ISS["Cấp actor proof từ DB"]
        PDP["PDP AuthZEN"]
    end
    subgraph D["Dịch vụ miền"]
        PEP2["PEP tinh: nạp thuộc tính tài nguyên"]
    end
    subgraph E["Engine"]
        PEP3["Bộ đánh giá nhúng: quyết định cuối"]
    end
    CK --> SS
    SS --> ISS
    ISS -->|"proof 15 s"| PEP1
    PEP1 --> PEP2
    PEP2 --> PDP
    PEP2 --> PEP3
    ISS -.->|"capability"| MF
```

## 2. Đăng nhập: cái gì được sinh ra, cái gì bị bỏ

```mermaid
sequenceDiagram
    autonumber
    actor U as Trình duyệt
    participant G as api-gateway
    participant R as Redis
    participant I as IdP
    participant A as Dịch vụ phân quyền

    U->>G: GET /auth/oidc/login (tenant_id, return_to tuỳ chọn)
    G->>G: Từ chối nếu đã có phiên sống, trừ khi step_up=true
    G->>R: Lưu giao dịch: state, nonce, PKCE verifier, tenant, return_to
    G-->>U: 302 tới IdP với code_challenge S256
    U->>I: Xác thực
    I-->>U: 302 callback (code, state)
    U->>G: GET callback
    G->>I: Đổi code + verifier
    I-->>G: token_type, id_token và các token khác
    G->>G: Chỉ giải mã id_token, kiểm chữ ký, iss, aud, nonce
    G->>A: resolve-subject(issuer, subject)
    A-->>G: Danh sách hồ sơ tenant đang hoạt động
    G->>G: Chọn tenant, hoặc trả 409 tenant_selection_required
    G->>R: Tạo phiên: token 32 byte, id công khai, SHA-256 của CSRF
    G-->>U: Set-Cookie phiên + CSRF, 303 về return_to
```

### 2.1 Vì sao không có refresh token

Cấu trúc giải mã phản hồi của token endpoint chỉ có hai trường: `token_type` và `id_token`. Access token và refresh token của IdP không được đọc, không được lưu. Đây là lựa chọn có chủ đích:

| Mô hình | Refresh token ở đâu | "Làm mới" là gì | Thu hồi |
|---|---|---|---|
| SPA giữ token | Trình duyệt | Gọi token endpoint | Khó: token đã phát vẫn sống tới hạn |
| BFF giữ token IdP | Server | Server tự refresh | Phụ thuộc IdP |
| **BPMP** | **Không tồn tại** | **Không cần**: mỗi yêu cầu cấp proof mới từ DB | Xoá phiên trong Redis + epoch |

Danh tính của IdP chỉ là **bằng chứng xác thực lúc đăng nhập**. Sau đó BPMP tự quản phiên và tự quản quyền. Hệ quả:

- Vai trò trong token của IdP **không** phải thẩm quyền của BPMP. Quyền nằm trong database của dịch vụ phân quyền.
- Không có cửa sổ "access token còn hạn nhưng quyền đã đổi" dài hơn tuổi thọ của một actor proof.
- Cái giá: mỗi yêu cầu cần một lời gọi cấp proof (hoặc dùng proof đã có trong phiên nếu còn khớp).
- Cái giá thứ hai: phiên BPMP **không tự biết** phiên IdP đã chết. Cầu nối là backchannel logout (mục 2.3).

### 2.2 Vòng đời phiên

```mermaid
stateDiagram-v2
    [*] --> Active: callback thành công
    Active --> Active: mỗi yêu cầu, dời hạn nhàn rỗi
    Active --> Expired: quá hạn tuyệt đối hoặc quá hạn nhàn rỗi
    Active --> Rotated: đổi tenant hoặc step-up
    Rotated --> Active: token phiên mới, CSRF mới
    Active --> Revoked: logout, backchannel logout, thu hồi thiết bị
    Expired --> [*]
    Revoked --> [*]
```

| Thuộc tính | Hành vi |
|---|---|
| Hạn tuyệt đối | `session_ttl_ms` (8 giờ trong cấu hình thử); hết thì phải đi lại luồng Authorization Code |
| Hạn nhàn rỗi | Trượt theo hoạt động, không vượt hạn tuyệt đối; lần "chạm" bị giãn cách tối thiểu để không ghi Redis mỗi yêu cầu |
| Đổi tenant | Kiểm CSRF, kiểm tư cách thành viên ở tenant đích, **phát token phiên mới và CSRF mới**; frontend xoá toàn bộ cache truy vấn |
| Step-up | `step_up=true` cho phép đăng nhập lại khi đang có phiên; phiên cũ bị xoá sau khi phiên mới tạo xong. Thao tác rủi ro cao đòi `auth_time` đủ mới hoặc `acr` đạt mức |
| Nhiều thiết bị | Liệt kê và thu hồi từng phiên theo id công khai; token thật không bao giờ lộ |
| Một phiên mỗi yêu cầu | Yêu cầu mang hai cookie phiên, hoặc vừa cookie vừa `Authorization`, bị từ chối |

Mọi yêu cầu không an toàn (không phải GET/HEAD) từ phiên trình duyệt phải qua **hai** kiểm tra: CSRF token khớp hash trong phiên, và `Origin` thuộc danh sách cho phép.

### 2.3 Backchannel logout

IdP gửi logout token tới gateway. Gateway kiểm chữ ký (tự nạp lại JWKS một lần nếu khoá lạ, có giãn cách tối thiểu 30 s), kiểm `iss`, `aud`, tuổi token, rồi xoá các phiên có `sid` tương ứng. Đây là đường duy nhất để một lần khoá tài khoản ở IdP tới được phiên BPMP trước hạn 8 giờ, ngoài việc tài khoản bị vô hiệu ở chính dịch vụ phân quyền.

## 3. Actor proof: "access token" thật sự của hệ thống

### 3.1 Cấp cho từng yêu cầu

```mermaid
sequenceDiagram
    autonumber
    actor U as Trình duyệt
    participant G as api-gateway
    participant R as Redis
    participant A as Dịch vụ phân quyền
    participant DB as DB phân quyền
    participant S as Dịch vụ đích

    U->>G: POST /v1/tasks/T:complete (cookie, CSRF, Idempotency-Key)
    G->>R: Nạp phiên, kiểm hạn, CSRF, Origin
    G->>G: Đường dẫn xác định audience: human-runtime
    G->>G: id lệnh gắn vào proof = hàm(tenant, Idempotency-Key)
    G->>A: POST actor-context (tenant, audience, id lệnh) + service token của gateway
    A->>A: Gateway có trong allowlist và có capability cấp proof?
    A->>DB: Một giao dịch gắn tenant: user còn hoạt động? vai trò, quyền, thuộc tính, assignment, 2 epoch
    A->>A: Dựng SignedActorContext, hết hạn sau 15 s, ký Ed25519
    A-->>G: proof + roles + capabilities + issued_at
    G->>G: Kiểm lại: đúng tenant, actor, audience, id lệnh, hạn hợp lệ
    G->>S: gRPC mTLS + workload proof + actor proof
```

Vài chi tiết đáng chú ý:

- **Gateway không được tự khai actor.** Nó ký một service token ủy quyền mang `(tenant, actor)` của phiên và capability `identity.actor-context.issue`; dịch vụ phân quyền chỉ cấp cho workload nằm trong allowlist.
- **Quyền được đọc trong một giao dịch gắn tenant**, nên RLS áp dụng cả cho chính dịch vụ cấp proof.
- **Thời điểm đánh giá được dời về `issued_at` của proof.** Proof được ký sau khi gateway đã ghi nhận "bây giờ"; nếu không dời, proof sẽ "chưa có hiệu lực" tại chính thời điểm đánh giá của nó.
- **Gateway kiểm lại phản hồi** như dữ liệu không tin cậy: trường lạ bị từ chối, tối đa 256 vai trò và 512 capability, mã chỉ gồm chữ, số và `-_.:`, không trùng lặp, tuổi thọ không quá 120 s, lệch đồng hồ không quá 30 s.

### 3.2 Bên trong một proof

```text
SignedActorContext
  tenant_id, actor_id
  roles[]                    vai trò gán trực tiếp (DIRECT)
  capabilities[]             hợp quyền của mọi vai trò đang hiệu lực
  attributes[]               thuộc tính cấp người dùng: khóa → danh sách giá trị, đã sắp chính tắc
  role_assignments[]         (assignment_id, vai trò, đơn vị tổ chức phạm vi, thuộc tính riêng, valid_from, valid_to)
  user_revoke_epoch          bộ đếm thu hồi của riêng người dùng
  tenant_policy_epoch        bộ đếm chính sách của tenant
  issued_at, expires_at      cách nhau 15 s
  audience_workload_id       dịch vụ duy nhất được trình proof này
  command_id                 lệnh duy nhất proof này phủ
  signing_key_id, content_hash (SHA-256), signature (Ed25519)
```

### 3.3 Ba ràng buộc làm proof vô dụng khi bị lấy cắp

| Ràng buộc | Cách tính | Chặn được |
|---|---|---|
| **Audience** | Suy ra từ đường dẫn: `/v1/tasks/...` → `human-runtime`; `/v1/process-instances/...` → `projection-service`; `/v1/workflows/...` → chính gateway (nó gọi engine); v.v. | Dịch vụ X dùng proof của mình để gọi dịch vụ Y |
| **Id lệnh** | Mặc định là id lệnh của yêu cầu. Với thao tác ghi trên tác vụ: dẫn xuất từ `(tenant, Idempotency-Key)`, vì đó là id mà `human-runtime` và engine dùng để đối chiếu | Dùng lại proof cho lệnh khác |
| **Hạn 15 s** | `issued_at + ttl` | Dùng lại sau đó |

Đường dẫn không có trong bảng audience thì **không cấp proof** và yêu cầu thất bại: thêm một route mới bắt buộc phải khai audience.

### 3.4 Ba loại bằng chứng actor mà engine chấp nhận

| Loại | Dùng khi | Engine kiểm |
|---|---|---|
| `SIGNED_INTERNAL_CONTEXT` | Yêu cầu đi qua gateway từ phiên trình duyệt | Chữ ký, hạn, audience = workload đang trình, id lệnh, epoch |
| `ORIGINAL_JWT` | Client API mang bearer token của IdP | Chữ ký theo JWKS, `iss`, `aud`, hạn, epoch |
| `TXN_TOKEN` | Giao dịch máy-máy theo chuẩn transaction token | Header `typ = txntoken+jwt`, `alg = EdDSA`, tuổi thọ ≤ 5 phút, lệch đồng hồ 5 s, giới hạn số vai trò/capability/thuộc tính |

Ở gateway, một yêu cầu mang **cả** cookie phiên **lẫn** header `Authorization` bị từ chối: không có chuyện "chọn cái nào có lợi hơn".

### 3.5 Job dài hơn 15 giây: proof uỷ quyền

Thao tác hàng loạt chạy nền lâu hơn tuổi thọ proof. Giải pháp không phải kéo dài proof, mà là **đổi** nó:

1. `human-runtime` trình proof gốc (còn hạn, đúng audience) cho endpoint uỷ quyền.
2. Dịch vụ phân quyền kiểm: workload nằm trong allowlist uỷ quyền; actor có capability thao tác hàng loạt; proof gốc là proof **thường** (không phải proof đã uỷ quyền); hai epoch của proof còn hiện hành.
3. Cấp bản sao có `command_id = bulk-job:<job_id>` và hạn theo job (có trần).

Engine coi proof này phủ các lệnh có id `bulk-job:<job_id>:<item>`, với `item` không chứa dấu `:`, nên proof của job `a` không bao giờ phủ lệnh của job `a:b`. Proof uỷ quyền vẫn mang epoch cũ: thu hồi quyền giữa chừng làm các mục còn lại của job bị từ chối với `ACTOR_PROOF_REVOKED`.

## 4. Capability phía frontend

### 4.1 Permission và capability là hai thứ khác nhau

| | Permission | Capability giao diện |
|---|---|---|
| Ví dụ | `bpmp:user_task:complete` | `cap:task-mfe:task:complete` |
| Nói về | Hành động trên loại tài nguyên | Một phần tử giao diện có nên hiện không |
| Ai định nghĩa | Danh mục quyền của nền tảng | Bảng luật trong gateway |
| Sống ở | Actor proof, bundle chính sách | Manifest trong RAM của trình duyệt |
| Dùng để | Quyết định | Vẽ |

Frontend **không bao giờ kiểm tên vai trò**. Nó chỉ hỏi `can("cap:...")`.

### 4.2 Gateway biên dịch manifest thế nào

```mermaid
flowchart TB
    S["Phiên hợp lệ"] --> P["Cấp một actor proof, lấy danh sách permission"]
    P --> R["Với mỗi luật capability"]
    R --> E{"Bị tắt bởi gói dịch vụ hoặc cờ tính năng?"}
    E -->|"Có"| N1["granted = false, reason = lý do tắt"]
    E -->|"Không"| M{"Đủ permission?<br/>MatchAll: cần tất cả<br/>MatchAny: cần một"}
    M -->|"Không"| N2["granted = false, reason = MISSING_PERMISSION"]
    M -->|"Có"| Y["granted = true, kèm ui_hints nếu có"]
    Y --> RM["Lọc danh sách MFE: chỉ giữ MFE có đủ capability bắt buộc"]
    N1 --> RM
    N2 --> RM
    RM --> OUT["Manifest: tenant, principal, remotes, capabilities, authz_epoch, ttl_seconds"]
```

```text
Capability hiệu lực = Quyền theo gói dịch vụ ∩ Cờ tính năng ∩ Capability suy từ permission
```

Ví dụ luật:

| Capability | Kiểu | Permission cần |
|---|---|---|
| `cap:task-mfe:inbox:view` | Tất cả | `bpmp:user_task:read` |
| `cap:task-mfe:task:complete` | Tất cả | `bpmp:user_task:complete` |
| `cap:studio-mfe:authoring:edit` | Tất cả | `bpmp:process_def:create`, `bpmp:process_def:update` |
| `cap:studio-mfe:access:manage` | Tất cả | `iam:policy_catalog:update`, `iam:role:manage` |
| Capability xem menu của shell | Một trong | Bất kỳ quyền đọc nào trong các miền |

Một MFE chỉ có mặt trong `remotes` khi capability bắt buộc của nó được cấp: MFE không được phép thì **không được tải mã** về trình duyệt.

### 4.3 Store phía trình duyệt

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> loading: refreshManifest
    loading --> ready: 200
    loading --> unauthenticated: 401
    loading --> error: lỗi khác
    ready --> loading: epoch cũ, đổi tenant, đăng nhập lại
    ready --> unauthenticated: 401 ở lần nạp sau
```

| Quy tắc | Hành vi |
|---|---|
| Mặc định từ chối | `can()` trả `false` ở mọi trạng thái khác `ready`, kể cả đang nạp |
| Không lưu bền | Manifest ở trong bộ nhớ; tải lại trang là nạp lại |
| Thành phần | `Can` (ẩn/hiện một phần tử), `RequireCapability` (chặn cả màn hình, kiểu ALL hoặc ANY), hook `useCan` |
| `ui_hints` | Dữ liệu trình bày đi kèm một capability (ví dụ trần số mục chọn hàng loạt); không phải quyền |
| Epoch cũ | Lớp gọi API thấy header `X-Authz-Epoch-Stale` trên **bất kỳ** phản hồi nào thì báo shell; shell tra lại phiên và nạp lại manifest |
| 401 | Lớp gọi API chuyển hướng về trang đăng nhập kèm `return_to` |
| Đổi tenant | Nạp manifest mới, phát sự kiện để mọi MFE xoá cache |

### 4.4 Manifest không phải biên giới bảo mật

Sửa manifest trong DevTools chỉ làm nút hiện ra. Bấm nút thì yêu cầu vẫn đi qua gateway, dịch vụ miền và engine, mỗi nơi kiểm lại trên proof vừa cấp. Manifest tồn tại để người dùng không nhìn thấy thứ họ không dùng được, và để mã của MFE không được phép thì không tới trình duyệt.

## 5. Mô hình phân quyền phía backend

### 5.1 Bốn lớp chồng lên nhau

```mermaid
flowchart TB
    R["RBAC: vai trò → permission<br/>trả lời: hành động này có trong trần quyền không"]
    A["ABAC: thuộc tính người dùng, thuộc tính theo assignment, cây tổ chức<br/>trả lời: trên đối tượng này thì sao"]
    T["TBAC: ràng buộc theo trạng thái tác vụ<br/>trả lời: với tác vụ này, lúc này thì sao"]
    G["Guardrail toàn cục: tách nhiệm vụ<br/>trả lời: có luật cấm nào khớp không"]
    R --> A --> T
    G -.->|"DENY thắng mọi ALLOW"| T
```

| Lớp | Dữ liệu | Ai sửa | Ví dụ |
|---|---|---|---|
| RBAC | `role`, `role_permission`, `user_role_assignments` | Quản trị tenant, trong danh mục quyền của nền tảng | Vai trò "thẩm định" có `bpmp:user_task:complete` |
| ABAC cấp người dùng | Thuộc tính khóa-giá trị, khai trong sổ đăng ký thuộc tính | Quản trị tenant | `clearance_level = 3` |
| ABAC cấp assignment | `(người, vai trò, đơn vị phạm vi, thuộc tính JSON, từ, đến)` | Quản trị tenant | Thẩm định tại đơn vị A với `approval_limit = 500`; tại đơn vị B với `200` |
| Phạm vi tổ chức | Cây đơn vị + bảng closure; chế độ đúng nút hoặc nút và con cháu | Quản trị tenant | Quyền trên cả cây con của một khu vực |
| Thu hẹp theo hàng đợi | Chính sách hàng đợi | Quản trị nghiệp vụ | Chỉ được **thu hẹp**, không bao giờ nới trần của vai trò |
| TBAC | Ràng buộc trong grant + luật miền của dịch vụ tác vụ | Nền tảng + mô hình quy trình | Phải là người được giao, tác vụ phải ở trạng thái đã nhận |
| Guardrail | Luật DENY toàn cục theo `(loại tài nguyên, hành động, quy trình, phần tử)` | Quản trị tuân thủ | Người tạo hồ sơ không tự duyệt |

Hai nguyên tắc từ thiết kế:

- **Tenant ghép quyền, không viết mã.** Tenant tạo vai trò từ danh mục quyền có sẵn và điều kiện kiểu chặt; không được đưa SQL hay biểu thức tuỳ ý. Biểu thức điều kiện là cây có trần (sâu 8, 64 nút).
- **Không kế thừa vai trò ngầm.** Vai trò được phân giải đúng như đã gán; không đi theo cha.

Thuộc tính trong assignment là lý do mô hình này tránh được "nổ vai trò": cùng một vai trò, hai phạm vi, hai hạn mức, mà không cần hai vai trò. Mỗi cặp (assignment, luật) được đánh giá **độc lập**, nên hạn mức của phạm vi này không lẫn sang phạm vi kia.

### 5.2 Ba điểm thực thi

| Điểm | Biết gì | Kiểm gì | Không kiểm được gì |
|---|---|---|---|
| Gateway | Phiên, proof, đường dẫn | Capability thô cho route; hỏi PDP với `(loại tài nguyên, id, hành động)` | Thuộc tính của đối tượng cụ thể |
| Dịch vụ miền | Trạng thái thật của đối tượng trong DB của nó | Nạp thuộc tính tài nguyên rồi hỏi PDP; với danh sách thì xin query plan | Trạng thái quy trình |
| Engine | State của instance, định nghĩa quy trình, phần tử đang hoạt động | Bước chuyển cụ thể trên bundle cục bộ; ghi bằng chứng cùng commit | — |

Lý do phải có cả ba: gateway không biết ai đang được giao tác vụ; dịch vụ tác vụ không biết instance đang ở node nào; engine là nơi duy nhất mà một lần từ chối đồng nghĩa với "không có gì thay đổi". Phía dưới cả ba, RLS của PostgreSQL giữ vai trò lưới cô lập tenant.

Dịch vụ miền hỏi PDP qua AuthZEN, và **tự nạp** thuộc tính tài nguyên từ database của mình, không tin giá trị từ client:

```text
subject:  { id: actor, properties: { actor proof đã ký } }
action:   { name: "complete" }
resource: { type: "user_task", id: T,
            properties: { status, assignee_id, org_unit_id, case_creator,
                          prior_approvers, disallowed_users, thuộc tính nghiệp vụ } }
context:  { tenant_id, correlation_id, authz_epoch, zookie }
```

## 6. Phân quyền theo tác vụ (task-based)

BPMP có phân quyền theo tác vụ, và nó nằm ở **bốn chỗ**, mỗi chỗ một vai trò.

### 6.1 Tám động từ của vòng đời tác vụ

`read`, `claim`, `unclaim`, `assign`, `delegate`, `resolve`, `complete`, `escalate`. Mỗi động từ là một permission riêng (`bpmp:user_task:<động từ>`) và một capability giao diện riêng.

### 6.2 Ràng buộc TBAC trong grant (lớp L3 của bộ đánh giá)

Một grant có thể mang ba cờ; mỗi cờ được đánh giá ba trị trên thuộc tính tài nguyên:

| Cờ | Điều kiện đúng | Sai | Không xác định |
|---|---|---|---|
| `require_assignee` | `assignee_id` của tác vụ = actor | Có `assignee_id` khác | Thiếu thuộc tính |
| `require_claimed_status` | `status` là `CLAIMED` hoặc `ACTIVE` | Trạng thái khác | Thiếu thuộc tính |
| `allow_override_lock = false` | `is_locked_by_other` là `false` hoặc vắng | Là `true` | Giá trị không đọc được |

Ba kết quả được nối bằng AND ba trị. Vì đây là luật ALLOW, "không xác định" chốt thành **từ chối**: dịch vụ miền quên gửi `assignee_id` thì người dùng bị chặn, không phải được qua.

Cùng ba cờ này cũng được biên dịch thành điều kiện SQL cho truy vấn danh sách, nên "danh sách việc tôi thấy" và "việc tôi bấm được" không lệch nhau.

### 6.3 Luật miền ở dịch vụ tác vụ: tách và ràng buộc nhiệm vụ

| Luật | Ý nghĩa | Áp cho |
|---|---|---|
| DSoD (tách nhiệm vụ động) | Actor nằm trong danh sách người hoặc nhóm bị cấm của tác vụ thì không được làm | `claim`, `complete`, `resolve` |
| DBoD (ràng buộc nhiệm vụ động) | Tác vụ chỉ định đúng một người phải làm | `claim`, `complete`, `resolve` |
| Chống lách qua giao việc | **Người nhận** của `assign` hoặc `delegate` cũng không được vi phạm DSoD/DBoD | `assign`, `delegate` |
| Phải nhận trước khi làm | Hoàn tất đòi tác vụ đã được chính actor nhận | `complete` |
| Nhóm ứng viên | Định danh theo mẫu `grp:<tenant>:<slug>`; không có nhóm xuyên tenant | Mọi thao tác theo nhóm |

Dòng thứ ba là chỗ dễ bị bỏ sót nhất: nếu chỉ kiểm người bấm, một người bị cấm duyệt có thể nhờ giám sát giao lại đúng tác vụ đó cho mình.

Mỗi thay đổi trạng thái tác vụ là một giao dịch cục bộ có khoá lạc quan theo version của tác vụ.

### 6.4 Guardrail toàn cục

| Loại | Chặn |
|---|---|
| `DSOD_CREATOR` | Người tạo đối tượng thao tác trên bước duyệt của nó |
| `DSOD_PRIOR_APPROVER` | Người đã duyệt bước trước duyệt bước sau |
| `DSOD_DELEGATION_BLOCK` | Uỷ quyền tới người hoặc nhóm bị cấm |
| `CUSTOM_DENY_EXPR` | Biểu thức cấm tuỳ biến trong giới hạn AST |

Guardrail được khoanh theo `(loại tài nguyên, mẫu hành động, mẫu id quy trình, mẫu id phần tử)` và khai **thuộc tính tài nguyên bắt buộc**. Thiếu thuộc tính bắt buộc thì từ chối ngay, vì đây là luật DENY: "không xác định" chốt thành **vẫn chặn**.

### 6.5 Đường đi của một lần "Hoàn tất"

```mermaid
sequenceDiagram
    autonumber
    actor U as task-mfe
    participant G as api-gateway
    participant H as human-runtime
    participant P as PDP
    participant E as Engine

    U->>U: can(cap:task-mfe:task:complete)? Không thì không có nút
    U->>G: POST complete (CSRF, Idempotency-Key)
    G->>G: Phiên, proof 15 s gắn audience human-runtime và id lệnh
    G->>H: Chuyển tiếp
    H->>H: Kiểm proof: chữ ký, audience, id lệnh, hạn
    H->>H: Nạp tác vụ, kiểm version
    H->>P: evaluation(complete, user_task, thuộc tính thật của tác vụ)
    P->>P: Epoch, guardrail, assignment × grant qua L1, L2, L3
    P-->>H: decision
    H->>H: Luật miền: DSoD, DBoD, phải đã nhận
    H->>E: CompleteHumanTask + workload proof của nó + proof của người dùng
    E->>E: Kiểm 2 proof độc lập, epoch, bước chuyển trên bundle cục bộ
    E->>E: Commit: event + bằng chứng ALLOW cùng batch
    E-->>H: Receipt
    H-->>U: Đã chấp nhận, chờ sự kiện để chốt COMPLETED
```

Sáu lần kiểm (bước 1, 3, 5, 7–8, 10, 12) trả lời sáu câu khác nhau. Lần duy nhất "có thẩm quyền" là bước 12; các lần trước tồn tại để từ chối sớm, rẻ và có thông báo rõ.

## 7. Khi vai trò, quyền hoặc thuộc tính thay đổi

### 7.1 Hai bộ đếm epoch

| Bộ đếm | Tăng khi | Phạm vi ảnh hưởng |
|---|---|---|
| `tenant_policy_epoch` | Sửa `role`, `role_permission`, `permission`, luật xung đột vai trò, ranh giới quyền của tenant, định nghĩa thuộc tính, sổ đăng ký thuộc tính, guardrail, chính sách truy cập dữ liệu, chính sách hàng đợi, hàng đợi, nhóm, policy; publish danh mục | Mọi proof của tenant |
| `user_revoke_epoch` | Thêm/sửa/xoá assignment của người đó; sửa thuộc tính, nhóm, vai trò theo tài nguyên của người đó; thu hồi khẩn | Proof của một người |

Điểm thiết kế quan trọng nhất: epoch tăng bằng **trigger của database, trong cùng giao dịch** với thay đổi. Trước đó chỉ những handler "nhớ gọi" mới tăng epoch, và mọi đường ghi khác (seed, sửa tay, handler mới) để lại ALLOW cũ sau khi thu hồi. Trigger chạy ở mức câu lệnh (một lần tăng cho cả câu lệnh, không phải mỗi dòng), với quyền của người định nghĩa, và chạm các dòng theo thứ tự tenant để hai câu lệnh đồng thời không deadlock.

Hai bộ đếm được so **riêng từng tầng**:

```text
proof cũ  ⟺  proof.user_epoch   < max(epoch của actor trong bundle, epoch actor quan sát được)
          ∨  proof.tenant_epoch < max(epoch của bundle,            epoch tenant quan sát được)
```

Gộp hai bộ đếm bằng `max` là một lỗi đã từng có: người dùng bị thu hồi ở epoch 8, proof mang (người dùng 3, tenant 10) vẫn qua vì `10 ≥ 8`.

Bảng dữ liệu ghi nhiều (ACL theo tài nguyên, bộ quan hệ, đối tượng tài nguyên) **cố ý không** tăng epoch: chúng được đọc theo từng yêu cầu, và tăng epoch mỗi lần ghi sẽ vô hiệu mọi proof của tenant liên tục.

### 7.2 Dòng thời gian của một lần gỡ vai trò

```mermaid
sequenceDiagram
    participant AD as Quản trị
    participant DB as DB phân quyền
    participant PDP as PDP
    participant G as api-gateway
    participant E as Engine
    actor U as Người dùng

    AD->>DB: Xoá assignment (một giao dịch)
    DB->>DB: Trigger: user_revoke_epoch + 1
    Note over DB,PDP: t = 0
    AD->>PDP: Handler vô hiệu cache trong tiến trình
    Note over PDP: Bản sao khác của PDP: muộn nhất sau TTL cache 2 s
    U->>G: Yêu cầu kế tiếp
    G->>DB: Cấp proof mới: không còn vai trò, epoch mới
    G-->>U: 403 ở PEP, kèm X-Authz-Epoch-Stale nếu PDP báo lệch
    U->>G: Shell nạp lại manifest
    G-->>U: Manifest mới: nút biến mất
    Note over G,E: Proof cũ đang bay: hết hạn sau tối đa 15 s
    DB-->>E: Bundle và cập nhật thu hồi đã ký qua Kafka
    E->>E: Nâng sàn epoch, từ chối proof có epoch thấp hơn
```

| Thời điểm | Trạng thái |
|---|---|
| t = 0 | Dữ liệu và epoch đổi nguyên tử |
| Ngay lập tức | Mọi proof **cấp mới** phản ánh quyền mới, vì cấp proof đọc thẳng DB |
| ≤ 2 s | Mọi bản sao PDP thấy epoch mới; proof cũ trình cho PDP bị từ chối `ACTOR_PROOF_REVOKED` |
| ≤ 15 s | Proof cũ đã phát hết hạn tự nhiên, kể cả ở nơi chưa nhận epoch mới |
| Mục tiêu < 5 s | Engine nhận cập nhật đã ký và nâng sàn |
| Yêu cầu kế tiếp có lệch epoch, hoặc ≤ 300 s | Manifest của frontend được nạp lại |

### 7.3 Trả lời câu hỏi mở đầu

- **Nút biến mất sau bao lâu?** Ở yêu cầu kế tiếp mà PDP báo lệch epoch; nếu người dùng không làm gì, khi manifest được nạp lại (gợi ý 300 s) hoặc khi tải lại trang.
- **Bấm kịp trước khi nút biến mất?** Yêu cầu được cấp proof **mới** từ DB, proof đó không còn quyền. Từ chối 403. Nút còn hiện chỉ là giao diện cũ.
- **Yêu cầu đang nằm giữa gateway và engine?** Proof cũ còn tối đa 15 s. Nếu engine đã nhận sàn epoch mới thì từ chối; nếu chưa, lệnh có thể được commit. Đây là cửa sổ tồn dư thật của thiết kế, bị chặn trên bởi tuổi thọ proof và thời gian lan truyền thu hồi. Lệnh đã commit thì hợp lệ tại thời điểm commit và có bằng chứng ALLOW ghi cùng, kèm epoch và sequence của bundle đã dùng.

## 8. Edge case

### 8.1 Token và phiên

| Tình huống | Hành vi |
|---|---|
| Hai cookie phiên trong một yêu cầu | 401 |
| Cookie phiên **và** `Authorization` cùng lúc | 401 |
| `Authorization: Bearer` thiếu header tenant | 401 |
| Header tenant khác tenant của phiên | 401 |
| POST thiếu hoặc sai CSRF, hoặc `Origin` lạ | 403 |
| Đăng nhập khi đang có phiên sống, không `step_up` | 409 `active_session_exists` |
| Người dùng thuộc nhiều tenant, không chọn | 409 `tenant_selection_required` kèm danh sách |
| `return_to` ngoài danh sách cho phép | 400 |
| Tham số lạ trên URL đăng nhập | 400 |
| Phản hồi token của IdP thiếu `id_token`, sai `token_type`, có dữ liệu thừa sau JSON, vượt cỡ | Từ chối đăng nhập |
| Khoá ký của IdP vừa xoay | Nạp lại JWKS một lần (giãn cách 30 s) rồi kiểm lại; lỗi nạp thì giữ bộ khoá đã kiểm gần nhất |
| Phiên hết hạn giữa lúc dùng | 401 → frontend chuyển về đăng nhập kèm `return_to` |
| Bản ghi phiên có tenant/actor lệch với proof lưu kèm | 401 |
| Redis lỗi khi đọc phiên | 502, **không** coi là chưa đăng nhập |

### 8.2 Actor proof

| Tình huống | Hành vi |
|---|---|
| Route không có trong bảng audience | Không cấp proof; yêu cầu thất bại |
| Dịch vụ phân quyền trả proof sai tenant/actor/audience/id lệnh | Gateway coi là lỗi upstream |
| Proof có `issued_at` sau "bây giờ" của gateway | Dời thời điểm đánh giá về `issued_at`; lệch quá 30 s thì từ chối |
| Tuổi thọ proof trong phản hồi quá 120 s | Từ chối |
| Người dùng bị vô hiệu hoặc tenant bị đình chỉ | Không tìm thấy khi cấp → 403 |
| Người dùng có cờ thu hồi truy vấn hoặc nằm trong danh sách thu hồi khẩn | Từ chối cấp |
| Vượt trần số vai trò hoặc capability | Từ chối; không cắt bớt âm thầm |
| Đọc epoch của tenant lỗi | Từ chối cấp. Chỉ "không có dòng" mới được coi là 0; lỗi đọc **không bao giờ** là 0 |
| Đọc assignment lỗi | Từ chối cấp, không bỏ qua assignment |
| Assignment hết `valid_to` giữa hai yêu cầu | Proof kế không còn nó; bộ đánh giá cũng lọc theo thời điểm đánh giá |
| Header id lệnh và `Idempotency-Key` khác nhau trên thao tác tác vụ | Proof gắn với id dẫn xuất từ `Idempotency-Key`; header id lệnh chỉ là id truy vết |
| Proof của dịch vụ X được dịch vụ Y trình | Từ chối: audience không khớp workload đang trình |
| Proof uỷ quyền bị đem đi uỷ quyền tiếp | Từ chối |
| Job hàng loạt đang chạy thì quyền bị thu hồi | Các mục còn lại bị từ chối; các mục đã commit giữ nguyên |

### 8.3 Phân quyền

| Tình huống | Hành vi |
|---|---|
| Thiếu thuộc tính tài nguyên trong luật ALLOW | Từ chối |
| Thiếu thuộc tính tài nguyên trong luật DENY/guardrail | Vẫn chặn |
| Thiếu thuộc tính được khai là bắt buộc | Từ chối ngay với mã riêng |
| Hai assignment, mỗi cái thoả một nửa điều kiện | Từ chối: không ghép chéo |
| Có vai trò thứ hai "tắt" tách nhiệm vụ | Không tác dụng: guardrail là DENY toàn cục |
| Chính sách hàng đợi cấp nhiều hơn vai trò | Không thể: chỉ giao (AND) với trần của vai trò |
| Đơn vị bị chuyển cha trong cây tổ chức | Version cây tăng; quyết định phụ thuộc cây cũ bị từ chối tới khi nơi đánh giá có cây mới |
| Đối tượng có version tổ chức bằng 0 | Coi là không xác định: ALLOW từ chối, DENY vẫn chặn |
| Sắp xếp danh sách theo trường bị che | Từ chối |
| Bundle sai chữ ký, sequence lùi, epoch lùi | Không cài; giữ bundle cũ |
| PDP không tới được | Dịch vụ miền từ chối. Engine vẫn quyết định được bằng bundle cục bộ |
| Bản ghi thu hồi hỏng ở dịch vụ đọc | Dựng rào chặn mọi truy vấn tới khi người vận hành xử lý |
| Lệnh lặp với cùng idempotency key sau khi bị thu hồi | Phân quyền chạy **trước** tra idempotency: từ chối, không trả lại kết quả cũ |

### 8.4 Tác vụ

| Tình huống | Hành vi |
|---|---|
| Hoàn tất tác vụ chưa nhận | `TBAC_CLAIM_REQUIRED` |
| Hai người cùng nhận | Khoá lạc quan: một người thắng, người kia xung đột version |
| Người tạo hồ sơ tự nhận bước duyệt | `DSOD_VIOLATION` |
| Giám sát giao tác vụ cho người bị cấm | `DSOD_DELEGATION_BLOCKED` |
| Tác vụ chỉ định đích danh, người khác nhận | `DBOD_VIOLATION` |
| Trả lại uỷ quyền khi không có uỷ quyền nào đang mở | `TBAC_RESOLVE_INVALID` |
| Nhóm ứng viên sai mẫu | Từ chối |
| Tác vụ đã bị huỷ vì instance kết thúc, người dùng vẫn bấm | Engine từ chối bước chuyển; không có gì thay đổi |
| Thao tác hàng loạt vượt 20 mục | Từ chối cả yêu cầu; trong giới hạn thì cho phép thành công một phần |

### 8.5 Frontend

| Tình huống | Hành vi |
|---|---|
| Manifest chưa nạp xong | Mọi `can()` trả `false`; màn hình chờ, không nháy nội dung bị cấm |
| Nạp manifest lỗi không phải 401 | Trạng thái `error`; vẫn từ chối |
| Nạp danh sách tenant lỗi | Giữ danh sách cũ; manifest vẫn dùng được |
| Sửa manifest bằng DevTools | Nút hiện; yêu cầu vẫn bị 403 |
| Hai tab, một tab đổi tenant | Tab kia gặp 401 hoặc lệch tenant ở yêu cầu kế; phải nạp lại |
| MFE không có trong `remotes` nhưng người dùng gõ URL | Shell không nạp; mã MFE không tới trình duyệt |

## 9. Khoảng trống ở mốc nguồn

Những điểm dưới đây là **hiện trạng**, ghi lại để không ai đọc bài này mà tin rằng mọi thứ đã khép kín:

| Điểm | Hiện trạng | Hệ quả |
|---|---|---|
| Thu hồi phiên theo cập nhật đã ký | Thành phần nhận cập nhật thu hồi, nâng sàn epoch và xoá phiên của actor **đã có mã và test**, nhưng **chưa được nối** vào tiến trình gateway | Phiên của người bị thu hồi không bị xoá chủ động; quyền vẫn mất ngay vì proof cấp mới không còn quyền |
| `authz_epoch` trong manifest | Nguồn cung cấp quyền theo gói dịch vụ chưa được nối; giá trị luôn là 1 | Frontend không tự so được epoch; phụ thuộc vào header báo lệch từ PDP và TTL |
| Frontend gửi epoch lên | Lớp gọi API chỉ **đọc** header báo lệch, chưa gửi epoch của manifest đi | Như trên |
| Hai tầng epoch ở engine | Đường nhúng trong engine truyền cùng một bộ đếm cũ cho cả hai tầng ◇ | Nên rà lại cho khớp quy tắc hai tầng của PDP |
| `org_unit_ids` trong manifest | Luôn rỗng | Giao diện chưa hiển thị phạm vi tổ chức của người dùng từ manifest |
| Vai trò database của dịch vụ phân quyền | Đang chuyển theo giai đoạn sang vai trò không vượt RLS | Xem bài 10 mục 5.3 |
| Vô hiệu tài khoản ở IdP | Dựa vào backchannel logout; chưa có bộ đối soát định kỳ với IdP ◇ | Nếu IdP không gửi logout, phiên sống tới hạn |

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "BPMP dùng access token + refresh token" | Không có cái nào tới trình duyệt, và refresh token không tồn tại trong hệ thống |
| "Quyền nằm trong phiên" | Phiên chỉ nói còn đăng nhập. Quyền được đọc lại ở mỗi lần cấp proof |
| "Capability manifest là token quyền" | Nó là dữ liệu trình bày; không ký, không gửi lại server |
| "Đổi vai trò phải đợi người dùng đăng nhập lại" | Có hiệu lực ở yêu cầu kế tiếp |
| "Có RBAC rồi thì ABAC là tuỳ chọn" | RBAC chỉ cho trần; mọi quyết định trên đối tượng đều qua thuộc tính và phạm vi |
| "Kiểm ở gateway là đủ" | Gateway không biết trạng thái tác vụ và không phải nơi commit |

## Tự kiểm tra

1. Vì sao hệ thống không cần refresh token? Cái giá của lựa chọn đó là gì?
2. Một proof bị lấy cắp ở giữa đường còn 10 giây hạn. Nêu ba ràng buộc khiến nó gần như vô dụng.
3. Vì sao epoch phải tăng bằng trigger trong cùng giao dịch thay vì trong code của handler?
4. Cho một ví dụ mà gộp hai epoch bằng `max` gây ra ALLOW sai.
5. Người bị cấm duyệt nhờ giám sát giao lại tác vụ cho mình: lớp nào chặn, với mã lỗi gì?
6. Trong ba cờ TBAC, vì sao thiếu `assignee_id` dẫn tới từ chối chứ không phải cho qua?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Chỉ giải mã `id_token`; tạo phiên, cookie, CSRF; đổi tenant; step-up; thiết bị; backchannel logout | `apps/go/api-gateway/internal/gateway/oidc.go`, `bff_manifest.go` |
| Kiểm phiên, CSRF, Origin, cấm trộn cookie và bearer, step-up | `apps/go/api-gateway/internal/gateway/auth.go` |
| Cấp proof theo yêu cầu, bảng audience, id lệnh của tác vụ, dời thời điểm đánh giá | `gateway/handler.go`, `gateway/authorization_proxy.go` |
| Kiểm phản hồi cấp proof: 256/512, 120 s, 30 s | `gateway/authorization_proxy.go` (`validActorContextClaims`) |
| Nội dung proof, TTL 15 s (trần 60 s), allowlist, giao dịch gắn tenant, fail-closed khi đọc lỗi | `apps/rust/authz-control-plane/crates/authz-server/src/handlers/actor_context.rs`, `config.rs` |
| Trường của `SignedActorContext`, loại proof, ràng buộc TBAC, loại guardrail | `contracts/proto/bpmp/authorization/v1/authorization.proto` |
| Proof uỷ quyền cho job, quy tắc phủ lệnh | `actor_context.rs` (`delegate`); `apps/rust/bpmp-engine/src/authorization.rs` (`proof_covers_command`) |
| Transaction token: `typ`, `alg`, trần 5 phút | `apps/rust/bpmp-engine/src/authorization.rs` |
| Luật capability, công thức, lọc MFE, TTL 300 s | `gateway/bff_manifest.go` |
| Store và thành phần frontend, mặc định từ chối | `packages/frontend/authz-sdk/src/store.ts`, `react.tsx` |
| Header báo lệch epoch, xử lý 401 | `packages/frontend/call-api/src/index.ts`; `go/platform/authz/consistency.go`; `gateway/authzen_pep.go` |
| Mô hình vai trò, phạm vi, không kế thừa ngầm, tenant ghép quyền | `docs/adr/ADR-012` §2, §8.2; `docs/adr/ADR-014` |
| Ba cờ TBAC đánh giá ba trị | `crates/bpmp-authz-engine/src/eval_point.rs`, `query_plan.rs` |
| Tám động từ, DSoD, DBoD, chống lách, nhóm ứng viên | `apps/go/human-runtime/internal/domain/tbac.go` |
| Thuộc tính tài nguyên dịch vụ tác vụ gửi cho PDP | `apps/go/human-runtime/internal/adapter/humangrpc/authzen_pep.go` |
| Trigger epoch, danh sách bảng, bảng cố ý không phủ | `authz-db/migrations/034_e2_unified_role_assignment.sql`, `038_h3_epoch_triggers.sql` |
| So hai tầng epoch riêng rẽ | `crates/bpmp-authz-engine/src/lib.rs` (`proof_is_stale`) |
| TTL cache PDP 2 s | `authz-server/src/pdp_cache.rs` |
| Khoảng trống: thành phần thu hồi phiên và nguồn entitlement chưa có nơi gọi | Tìm nơi gọi `WithIdentityRevokeGuard`, `WithTenantEntitlementProvider` trong `apps/go`: không có ngoài định nghĩa |
