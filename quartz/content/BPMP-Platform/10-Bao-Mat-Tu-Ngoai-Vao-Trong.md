---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, security, zero-trust, mtls, oidc, authorization, abac, authzen, encryption, crypto-shredding]
aliases: [BPMP Security, BPMP AuthZ, BPMP Zero Trust]
series: BPMP-Platform
order: 10
---

# 10 — Bảo mật từ ngoài vào trong

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/09-Giao-Tiep-Giua-Cac-Service|09]]. Bài kế: [[BPMP-Platform/11-Scale-Va-Cao-Tai|11]]. Đi sâu vào luồng token, capability và phân quyền theo tác vụ: [[BPMP-Platform/13-Authorization-Tu-Token-Den-Task|13]].

## Câu hỏi mở đầu

Giả sử một dịch vụ nội bộ bị chiếm quyền. Nó có chứng chỉ hợp lệ, nằm trong mạng tin cậy. Nó có thể hoàn tất một tác vụ thay người dùng không? Có đọc được dữ liệu của tenant khác không? Có giả được một quy trình đã deploy không? Câu trả lời cho ba câu đó là thước đo của mô hình bảo mật.

## TL;DR

- **Hai danh tính độc lập ở mọi chặng nội bộ:** dịch vụ gọi (mTLS + workload proof) và người dùng cuối (actor proof ký Ed25519, sống ngắn). Danh tính dịch vụ không bao giờ thay được danh tính người dùng.
- **Một bộ đánh giá phân quyền** thuần Rust, không I/O, dùng ở ba nơi: nhúng trong engine, PDP theo AuthZEN, và biên dịch điều kiện xuống SQL.
- **Logic ba trị:** thiếu dữ liệu thì ALLOW thành *từ chối* và DENY thành *vẫn chặn*. Dữ liệu thiếu không bao giờ lách được một luật cấm.
- **Dữ liệu ở trạng thái nghỉ là ciphertext**; khoá dữ liệu được bọc bởi KMS; huỷ khoá là cách xoá dữ liệu khỏi một log bất biến.
- **Mọi artifact điều khiển hành vi đều có chữ ký:** WIR, policy bundle, danh mục microfrontend, token giao việc.
- Mặc định của mọi nhánh lỗi là **fail-closed**; không có tuỳ chọn fail-open theo tenant.

## 1. Bốn vùng tin cậy

```mermaid
flowchart TB
    subgraph Z1["Vùng 1: không tin cậy"]
        BR["Trình duyệt"]
        EX["Webhook, worker ngoài"]
    end
    subgraph Z2["Vùng 2: biên xác minh"]
        GW["api-gateway<br/>OIDC PKCE, phiên, CSRF, hạn mức"]
        IDP["Identity Provider"]
    end
    subgraph Z3["Vùng 3: lưới mTLS zero-trust"]
        AZ["authz: cấp actor proof, PDP"]
        SV["Dịch vụ miền: kiểm mTLS + 2 proof"]
        EN["Engine: bộ phân quyền nhúng"]
    end
    subgraph Z4["Vùng 4: dữ liệu mã hoá, cô lập theo tenant"]
        PG["PostgreSQL: FORCE RLS"]
        RK["RocksDB + journal: chỉ ciphertext"]
        KM["KMS: khoá gốc, DEK đã bọc"]
    end
    BR -->|"HTTPS, cookie HttpOnly, CSRF"| GW
    GW <--> IDP
    GW -->|"phân giải danh tính, xin actor proof"| AZ
    GW -->|"mTLS + workload proof + actor proof"| SV
    SV -->|"mTLS + workload proof + actor proof"| EN
    EX -->|"chữ ký HMAC hoặc chứng chỉ ghim"| SV
    SV --> PG
    EN --> RK
    EN -->|"mở DEK, cache tự xoá trắng"| KM
```

## 2. Bên ngoài: trình duyệt và biên

### 2.1 Đăng nhập

```mermaid
sequenceDiagram
    actor U as Trình duyệt
    participant G as api-gateway
    participant R as Kho phiên
    participant I as Identity Provider
    participant A as authz

    U->>G: GET /auth/login
    G->>R: Lưu PKCE verifier, state, nonce
    G-->>U: 302 tới IdP (code_challenge S256)
    U->>I: Xác thực
    I-->>U: 302 callback có code và state
    U->>G: GET /auth/callback
    G->>I: Đổi code + verifier lấy token
    G->>A: (issuer, subject) thành tenant và quyền
    G->>R: Tạo phiên + CSRF token
    G-->>U: Set-Cookie HttpOnly, redirect
    U->>G: GET /bff/session/manifest
    G->>A: Xin actor proof sống ngắn
    G-->>U: MFE được phép, capability, tenant, CSRF token
```

| Biện pháp | Chi tiết | Chống lại |
|---|---|---|
| Authorization Code + PKCE `S256` | Verifier không rời gateway | Đánh cắp code |
| Token không tới trình duyệt | Mẫu BFF: trình duyệt chỉ giữ cookie phiên tiền tố `__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax` | XSS lấy token |
| CSRF | Header `X-CSRF-Token`; phía server chỉ lưu SHA-256 của token; cookie CSRF `SameSite=Strict` | Giả mạo yêu cầu liên trang |
| Phiên ở kho tạm | Redis, có TTL; không phải dữ liệu nghiệp vụ | Phiên vĩnh viễn |
| Backchannel logout | IdP báo, gateway huỷ phiên | Phiên sống sau khi tài khoản bị khoá |
| Hạn mức ở biên | Theo phiên và tenant | Lạm dụng, quét |
| Ánh xạ `(issuer, subject)` | Người dùng nội bộ gắn với cặp này, không gắn với email | Trùng định danh giữa các IdP |

### 2.2 Microfrontend

- Shell chỉ nạp remote có trong **danh mục đã ký**; chữ ký được kiểm trước khi nạp.
- Mỗi MFE khai capability tối thiểu; thiếu thì không được nạp. Đây là ẩn giao diện, **không** phải kiểm soát truy cập: API phía sau kiểm lại.
- MFE chỉ gọi `api-gateway`; không có đường tắt tới dịch vụ miền.
- Nút và thao tác được bật/tắt bằng đánh giá hàng loạt qua AuthZEN (`/access/v1/evaluations`).

### 2.3 Đầu vào không qua trình duyệt

| Kênh | Xác thực | Biện pháp thêm |
|---|---|---|
| Webhook callback | Chữ ký HMAC | Inbox khử trùng |
| Worker từ xa | mTLS + workload proof khi đăng ký | Token giao việc gắn với lease |
| Upload tệp | Phiên + phân quyền | Cách ly tới khi quét xong; link tải có chữ ký; trần 50 MiB |
| Gọi ra ngoài | Chỉ endpoint đã đăng ký | Chặn SSRF, kiểm soát egress |

## 3. Bên trong: hai danh tính độc lập

```mermaid
flowchart LR
    subgraph W["Danh tính dịch vụ"]
        w1["mTLS: chuỗi chứng chỉ"]
        w2["Allowlist SHA-256 của chứng chỉ lá"]
        w3["Allowlist phương thức gRPC theo dịch vụ gọi"]
        w4["Workload proof ký, sống ngắn"]
    end
    subgraph A["Danh tính người dùng"]
        a1["Actor proof Ed25519, sống ngắn"]
        a2["tenant, actor, vai trò, capability, thuộc tính, assignment, revoke_epoch"]
        a3["Gắn với tenant + id lệnh, audience là dịch vụ đã kiểm"]
    end
    W --> CHK["Bên nhận kiểm CẢ HAI, độc lập"]
    A --> CHK
    CHK --> DEC["Phân quyền trên actor đã kiểm"]
```

| Thuộc tính | Ý nghĩa thực tế |
|---|---|
| Kiểm độc lập | Dịch vụ bị chiếm có workload proof hợp lệ nhưng **không tự tạo** được actor proof: nó không có khoá ký |
| Actor proof gắn với id lệnh | Proof chặn được cho lệnh A không dùng lại được cho lệnh B |
| Audience gắn với workload | Proof cấp cho dịch vụ X không dùng được qua dịch vụ Y |
| Sống ngắn | Cửa sổ lạm dụng nhỏ; thu hồi không phụ thuộc vào danh sách đen |
| Thời điểm đánh giá được tiêm vào | Kiểm hạn không đọc đồng hồ trong bộ đánh giá: tất định, test được |
| Allowlist phương thức | Dịch vụ thông báo không gọi được RPC quản trị engine dù có chứng chỉ |
| Chứng chỉ ghim cho governance | RPC huỷ khoá chỉ nhận từ đúng một chứng chỉ lá |

Trả lời câu hỏi mở đầu: dịch vụ bị chiếm **không** hoàn tất được tác vụ thay người dùng, vì engine đòi actor proof gốc gắn với lệnh đó và phân quyền trên actor, không trên dịch vụ. Phạm vi idempotency và metadata của event cũng lấy từ actor đã kiểm, không từ trường do bên gọi khai.

## 4. Phân quyền: một bộ đánh giá, ba nơi dùng

```mermaid
flowchart TB
    CP["Control plane: vai trò, assignment, thuộc tính, guardrail"] -->|"biên dịch, ký Ed25519"| B["Policy bundle chính tắc"]
    B -->|"Kafka"| E["Engine: nhúng trong tiến trình"]
    B --> P["PDP AuthZEN"]
    B --> Q["Trình biên dịch QueryPlan"]
    E --> D1["Quyết định bước chuyển<br/>audit cùng commit"]
    P --> D2["Kiểm điểm cho dịch vụ miền và UI"]
    Q --> D3["Điều kiện SQL có tham số + mặt nạ trường nhạy cảm"]
```

Trước khi hợp nhất, có bốn bộ đánh giá song song với ngữ nghĩa lệch nhau và có khe fail-open. Quyết định là gom về **một crate** không I/O; không dùng engine chính sách bên thứ ba trên đường tới hạn.

### 4.1 Ba lớp của một luật

| Lớp | Hỏi gì | Ví dụ |
|---|---|---|
| L1 Capability | Vai trò có cho hành động này trên loại tài nguyên này không? Chính sách hàng đợi chỉ được **thu hẹp** | `task.complete` trên user task |
| L2 Phạm vi + điều kiện | Tài nguyên có nằm trong cây tổ chức được giao không? Điều kiện thuộc tính có đúng không? | Đơn vị của hồ sơ thuộc cây con được giao; hạn mức phê duyệt ≥ giá trị hồ sơ |
| L3 Ràng buộc theo tác vụ | Ràng buộc gắn với bước cụ thể | Chỉ người được phân công; không tự duyệt |

Thuộc tính người dùng là cặp khóa-giá trị cấu hình được, và gắn theo **assignment** (người × vai trò × phạm vi tổ chức × thời hạn). Ba lớp được đánh giá **trên cùng một cặp (assignment, luật)**. Điều này quan trọng: một người có hạn mức cao ở đơn vị A và hạn mức thấp ở đơn vị B không được ghép "hạn mức của A" với "phạm vi của B".

### 4.2 Công thức quyết định

```text
Cho phép  ⟺  ( ∃ assignment a đang hiệu lực, ∃ luật ALLOW r của vai trò a : Eval(r, a, tài nguyên) )
             ∧ ¬( ∃ luật DENY hoặc guardrail toàn cục d : Eval(d, tài nguyên) )
```

Guardrail tách nhiệm vụ (người tạo không tự duyệt, người đã duyệt bước trước không duyệt bước sau, chặn lách qua uỷ quyền) là **DENY toàn cục**, không phải công tắc trong từng vai trò. Giữ thêm một vai trò khác không tắt được nó.

### 4.3 Logic ba trị

| Phép | Kết quả |
|---|---|
| `False ∧ Unknown` | `False` |
| `True ∧ Unknown` | `Unknown` |
| `True ∨ Unknown` | `True` |
| `¬Unknown` | `Unknown` |

`Unknown` xuất hiện khi thiếu thuộc tính, giá trị `NULL`, lỗi kiểu. Chốt cuối **bất đối xứng**:

- Trong luật ALLOW: `Unknown → false`. Trong SQL: `COALESCE(<expr>, FALSE)`.
- Trong luật DENY/guardrail: `Unknown → true`. Trong SQL: `NOT COALESCE(<expr>, TRUE)`.

Nếu coi `Unknown` là `false` ở cả hai phía (lỗi thiết kế cũ), một luật cấm có điều kiện sẽ bị lách chỉ bằng cách làm thiếu một thuộc tính.

### 4.4 Sáu bước đánh giá

```mermaid
flowchart LR
    S1["1 Header + chặn revoke_epoch lùi"] --> S2["2 Catalog + thuộc tính bắt buộc"]
    S2 --> S3["3 Guardrail toàn cục"]
    S3 --> S4["4 Lọc assignment theo hiệu lực"]
    S4 --> S5["5 Từng cặp assignment × grant qua L1, L2, L3"]
    S5 --> S6["6 Hợp trường đọc/ghi, trừ trường bị che"]
```

Biểu thức điều kiện là AST có trần: sâu tối đa 8, tối đa 64 nút; số thập phân cố định 6 chữ số. Không có vòng lặp, không có truy vấn ngoài. Luật cần số tổng hợp (ví dụ tổng đã duyệt trong ngày) thì dịch vụ gọi tính trước và truyền vào ngữ cảnh.

### 4.5 Phân quyền cho truy vấn danh sách

Lọc một triệu dòng bằng cách kiểm từng dòng là không khả thi. Cùng AST điều kiện được biên dịch thành mệnh đề `WHERE` có tham số:

| Bất biến an toàn | Vì sao |
|---|---|
| Chỉ cột trong danh sách trắng ánh xạ; khóa lạ → từ chối | Không cho chính sách tham chiếu cột tuỳ ý |
| ALLOW bọc `COALESCE(…, FALSE)`; DENY bọc `NOT COALESCE(…, TRUE)` | Giữ ngữ nghĩa ba trị trong SQL |
| "Thuộc cây con" thành `EXISTS` trên bảng closure của cây tổ chức | Không có danh sách tham số khổng lồ, không có trần số đơn vị |
| Trường bị che không được dùng để sắp xếp | Chặn rò dữ liệu qua thứ tự |
| Kiểm tương đương bằng property test | Với mọi (actor, bundle, dòng) sinh ngẫu nhiên: kiểm điểm cho phép ⟺ SQL khớp dòng |

Dòng cuối là điều làm cho hai đường (kiểm điểm và SQL) không lệch nhau theo thời gian.

### 4.6 Thu hồi

- Hai bộ đếm: epoch chính sách của tenant và epoch của từng người dùng. Sửa một vai trò chỉ nâng một dòng của tenant, không phải N dòng người dùng. Proof mang **cả hai** và mỗi cái được so với sàn của riêng tầng đó; gộp bằng `max` để một epoch tenant cao che mất epoch người dùng đã cũ. Chi tiết và dòng thời gian ở [[BPMP-Platform/13-Authorization-Tu-Token-Den-Task]].
- Proof mang `revoke_epoch`; nơi đánh giá từ chối proof có epoch thấp hơn sàn hiện tại. Mục tiêu: hiệu lực dưới 5 giây; cache bundle ở PDP có TTL 2 giây và bị vô hiệu ngay sau commit.
- Engine và projection chỉ nhận bundle có chữ ký đúng, sequence không lùi, epoch không lùi.
- **Bản ghi thu hồi hỏng** ở projection → dựng một rào bền chặn **mọi** truy vấn, ghi sự cố bất biến, đưa metadata vào DLQ; người vận hành gỡ rào sau khi đối chiếu hash.
- Gateway, human-runtime, projection **từ chối khởi động** ở production nếu chưa cấu hình PDP hoặc đang ở chế độ chỉ-quan-sát.

### 4.7 Bằng chứng nguyên tử

Bản ghi ALLOW (vai trò đã kiểm, dịch vụ gọi, bước chuyển cụ thể, grant khớp, sequence của bundle, epoch, version cấu hình) được mã hoá và ghi **trong cùng batch** với event. Hệ quả: không tồn tại bước chuyển thiếu bằng chứng quyền, và một kết quả idempotent thiếu bản ghi audit đi kèm bị coi là dữ liệu hỏng.

## 5. Dữ liệu

### 5.1 Mã hoá phong bì

```mermaid
flowchart LR
    MK["Khoá gốc trong KMS<br/>không rời KMS"] -->|"bọc"| WD["DEK đã bọc<br/>lưu trong kho khoá có version"]
    WD -->|"engine xin mở"| DEK["DEK trong RAM<br/>cache có TTL, tự xoá trắng"]
    DEK -->|"AES-256-GCM"| CT["Ciphertext trong log, state, snapshot"]
```

| Vai trò | Được làm | Không được làm |
|---|---|---|
| Danh tính của engine | Đọc DEK đã bọc, gọi mở khoá | Tạo, xoá khoá |
| Danh tính của governance | Tạo DEK, ghi có CAS, xoá metadata khoá | Đọc dữ liệu nghiệp vụ |

Engine không bao giờ ghi DEK dạng rõ ra đĩa. Mọi lỗi KMS, timeout hay mở khoá thất bại đều **huỷ giao dịch ghi**; không có đường lùi về plaintext. Phạm vi khoá tách riêng cho payload vận hành và cho audit tuân thủ.

### 5.2 Xoá dữ liệu khỏi một log bất biến

```mermaid
sequenceDiagram
    participant M as Maker
    participant C as Checker
    participant G as governance-service
    participant E as Engine (mọi node)
    participant K as KMS

    M->>G: Tạo yêu cầu xoá
    C->>G: Phê duyệt (người khác maker)
    G->>E: Prepare rồi Commit
    E->>E: Commit nguyên tử: trạng thái tuân thủ + sổ bù + audit
    E-->>G: Đã commit
    G->>E: RevokeDataKeyCache(scope, epoch)
    E-->>G: Mọi node đã xoá cache và dựng rào
    G->>K: Xoá metadata của khoá
    K-->>G: Đã huỷ
```

Thứ tự là bất biến: **trạng thái bền trước, rào cache sau, huỷ khoá cuối cùng**. Nếu huỷ khoá trước, quy trình có thể còn hiệu ứng ngoài chưa bù mà dữ liệu để bù đã mất. Mỗi bước có lease, thử lại được, có audit; governance chết giữa chừng thì tiếp tục từ job bền của nó.

Sau khi huỷ: phát lại để chạy tiếp trả lỗi `DataUnavailableForCompliance`; phát lại để truy vấn thay trường đã xoá bằng dấu không chứa dữ liệu cá nhân.

### 5.3 Cô lập tenant

| Tầng | Cơ chế |
|---|---|
| Engine | Mọi khóa RocksDB bắt đầu bằng tenant; hạn mức, hàng đợi và admission theo tenant |
| PostgreSQL | `FORCE ROW LEVEL SECURITY` theo biến phiên tenant trên mọi bảng của tenant |
| Vai trò database | Thiết kế đích: tách vai trò chạy migration và vai trò runtime, vai trò runtime không superuser và không `BYPASSRLS`; đang chuyển theo giai đoạn 🎯 |
| Kafka | Topic theo context và môi trường; ACL theo dịch vụ |
| Khoá | Phạm vi khoá theo tenant: huỷ của tenant này không chạm tenant khác |

RLS là **lưới sau cùng**, không phải lớp phân quyền chính: nếu một truy vấn quên điều kiện tenant, database vẫn không trả dòng của tenant khác. Lưới này chỉ có tác dụng khi vai trò kết nối không vượt được RLS, nên dòng "vai trò database" ở trên là điều kiện đi kèm.

## 6. Toàn vẹn artifact

| Artifact | Ký bởi | Kiểm ở | Từ chối khi |
|---|---|---|---|
| WIR | Compiler | Engine lúc nhận deploy | Sai hash, sai chữ ký, khoá lạ, không chính tắc |
| Policy bundle | Control plane phân quyền | Engine, PDP, projection | Sai chữ ký, sequence lùi, epoch lùi |
| Actor proof / workload proof | Dịch vụ cấp | Mọi bên nhận | Hết hạn, sai audience, sai id lệnh |
| Token giao việc | Engine | Engine khi nhận ack (và worker nếu muốn) | Không khớp digest lưu cùng lease |
| Danh mục MFE | Pipeline phát hành | Shell | Sai chữ ký |
| Batch Raft | Leader | State machine mọi node | Sai digest, vi phạm quy tắc retention |

Trả lời câu hỏi mở đầu thứ ba: dịch vụ bị chiếm **không** giả được quy trình đã deploy vì nó không có khoá ký của compiler.

## 7. Cứng hoá mã nguồn và chuỗi cung ứng

- `unsafe` bị cấm trên toàn workspace Rust; lint ở mức nghiêm nhất là lỗi biên dịch.
- Phụ thuộc được ghim phiên bản; nâng cấp cần bằng chứng tương thích và replay.
- Sandbox Wasm cho code tác vụ: fuel, trần bộ nhớ, không có quyền mặc định.
- Parser mô hình chặn XXE và XML bomb.
- Log có cấu trúc che token, proof, secret, giá trị idempotency và dữ liệu cá nhân.
- Thư viện Raft in ra **hình dạng** của entry (số precondition, số mutation), không bao giờ byte của nó.

## 8. Bảng mối đe doạ

| Mối đe doạ | Biện pháp chính | Lớp dự phòng |
|---|---|---|
| XSS lấy token | Token không tới trình duyệt | Cookie `HttpOnly`, tiền tố `__Host-` |
| CSRF | Token CSRF theo phiên | `SameSite` của cookie |
| Dịch vụ nội bộ bị chiếm | Actor proof độc lập | Allowlist phương thức; RLS |
| Phát lại lệnh | Proof gắn id lệnh; idempotency | Hạn ngắn |
| Leo thang qua thiếu thuộc tính | Logic ba trị bất đối xứng | Thuộc tính bắt buộc → từ chối ngay |
| Quyền đã thu hồi còn hiệu lực | Epoch đơn điệu trong proof | Phân quyền trước idempotency |
| Đọc đĩa hoặc backup | Ciphertext mọi nơi | Tách vai trò KMS |
| Sửa WIR hoặc bundle trên đường | Chữ ký Ed25519 | Chính tắc hoá + hash |
| Tenant ồn chiếm tài nguyên | Admission và mailbox theo tenant | Hạn mức ở biên |
| Rò qua sắp xếp trên trường bị che | Cấm sắp xếp trên trường bị che | Mặt nạ trường ở tầng truy vấn |
| SSRF qua endpoint tích hợp | Danh bạ endpoint + kiểm soát egress | Circuit breaker |

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "mTLS là đủ cho nội bộ" | mTLS chỉ nói dịch vụ nào đang gọi, không nói **thay mặt ai** |
| "Ẩn nút là phân quyền" | Ẩn nút là trải nghiệm; kiểm quyền ở API và ở engine |
| "Thiếu dữ liệu thì từ chối là đủ an toàn" | Với luật DENY, coi thiếu dữ liệu là "không khớp" chính là fail-open |
| "Mã hoá đĩa của hạ tầng là đủ" | Mã hoá ở tầng ứng dụng mới cho phép huỷ theo phạm vi khoá |

## Tự kiểm tra

1. Vì sao actor proof phải gắn với id lệnh và audience?
2. Viết bảng chốt `Unknown` cho ALLOW và DENY, kèm dạng SQL tương ứng.
3. Trình tự xoá dữ liệu có ba bước; đổi chỗ bước nào thì gây mất khả năng bù trừ?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Vùng tin cậy, đăng nhập PKCE, phiên, CSRF | `docs/DIAGRAMS.md` §4; `docs/WORKFLOWS.md` §1; `docs/ARCHITECTURE.md` §4 |
| Thuộc tính cookie | `apps/go/api-gateway/internal/gateway/bff_manifest.go`, `oidc.go` |
| Hai proof độc lập, gắn lệnh và audience, thời gian tiêm vào | `docs/adr/ADR-008` |
| Hợp nhất bộ đánh giá, ba lớp, công thức, ba trị, QueryPlan, epoch hai tầng | `docs/adr/ADR-014` §2 |
| Sáu bước đánh giá, giới hạn AST, TTL cache PDP, fail-closed khi khởi động | `docs/ARCHITECTURE.md` §4 |
| Rào thu hồi hỏng | `docs/WORKFLOWS.md` §10.1 |
| Audit nguyên tử | `ADR-008`; `crates/bpmp-adapter-rocksdb/src/rocks/workflow_store.rs` |
| Phân tách vai trò KMS, giao thức huỷ | `docs/OPERATIONS.md` §4; `docs/adr/ADR-005` |
| Vai trò database và trạng thái chuyển đổi | `docs/adr/ADR-017` |
| Token giao việc | `contracts/proto/bpmp/engine/v1/worker.proto` |
| Cấm `unsafe`, lint | `Cargo.toml` (workspace lints) |
