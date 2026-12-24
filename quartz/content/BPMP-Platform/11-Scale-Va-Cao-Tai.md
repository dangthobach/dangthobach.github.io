---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, scalability, backpressure, admission-control, multi-raft, kubernetes, capacity-planning, performance]
aliases: [BPMP Scale, BPMP High Load, BPMP Backpressure]
series: BPMP-Platform
order: 11
---

# 11 — Scale và cao tải

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong|10]]. Bài kế: [[BPMP-Platform/12-Van-Hanh-Quan-Sat-Khoi-Phuc|12]].

## Câu hỏi mở đầu

Khi tải vượt sức chứa, một hệ thống có hai cách phản ứng: chậm dần cho tới khi mọi thứ timeout cùng lúc, hoặc từ chối sớm một phần để phần còn lại vẫn đúng hạn. Và khi cần nhiều sức chứa hơn: thêm pod có giúp không, giúp tầng nào?

## TL;DR

- Tải đi qua **bảy tầng chặn**, mỗi tầng có trần, có mã từ chối riêng, có metric. Không có hàng đợi nào không trần.
- Thông lượng dưới tải đến từ **gộp tự nhiên** ở ba chỗ: lõi Raft gộp client write, sync thread gộp `fdatasync`, apply gộp lô. Không có cửa sổ chờ nhân tạo.
- Hai tầng scale khác nhau về bản chất: **stateless** co giãn như pod thường; **engine** không co giãn bằng số replica mà bằng **số partition**.
- Một partition hiện đạt cỡ **15–19 nghìn lệnh/giây trên 1 node** và **7–8 nghìn trên 3 node** ở 32–128 lệnh đang bay, trên máy thử 4 vCPU 📐.
- Nhiều nhóm Raft là thiết kế đích 🎯; router băm và tiền tố khóa đã có, số nhóm hiện là 1.

## 1. Bảy tầng chặn tải

```mermaid
flowchart TB
    C["Client"] --> L1["1 Biên: hạn mức theo phiên và tenant"]
    L1 --> L2["2 Tenant admission: lệnh đang bay, byte đang bay, byte/giây"]
    L2 --> L3["3 Mailbox của partition: lệnh chờ, byte, lệnh mỗi tenant"]
    L3 --> L4["4 Cửa sổ in-flight của actor"]
    L4 --> L5["5 Bảo vệ đĩa theo mức"]
    L5 --> L6["6 Raft: gộp client write, gộp fdatasync"]
    L6 --> L7["7 Apply: gộp lô theo entry và byte"]
    L7 --> OK["Receipt"]

    L1 -.->|"429"| X1["rate_limit_exceeded"]
    L2 -.->|"RESOURCE_EXHAUSTED"| X2["engine_admission_refused"]
    L3 -.->|"RESOURCE_EXHAUSTED"| X3["mailbox đầy"]
    L5 -.->|"RESOURCE_EXHAUSTED"| X5["engine_disk_protection"]
```

| # | Tầng | Trần mặc định | Bảo vệ cái gì |
|---|---|---|---|
| 1 | Biên | Theo cấu hình tenant | Mọi thứ phía sau khỏi lạm dụng |
| 2 | Tenant admission | 1.024 lệnh đang bay mỗi tenant; 64 MiB đang bay toàn node; token bucket byte/giây (mặc định tắt) | Một tenant không chiếm cả node; bộ nhớ |
| 3 | Mailbox | 4.096 lệnh; 64 MiB; 1.024 lệnh mỗi tenant | Độ trễ xếp hàng có chặn trên |
| 4 | In-flight | `max_inflight_proposals` (≤ 4.096); hết chỗ thì xếp hàng cục bộ trong actor | Độ sâu suy đoán; bộ nhớ overlay |
| 5 | Bảo vệ đĩa | 70 / 85 / 95 % | Không rơi vào fail-stop vì đầy đĩa |
| 6 | Raft | Số byte và số entry mỗi lô | Kích thước RPC và thời gian giữ khoá |
| 7 | Apply | Số entry và byte mỗi lô | Thời gian một lần ghi state |

Nguyên tắc chung: **từ chối trước khi propose**. Một lệnh bị từ chối ở tầng 2–5 chưa tiêu tốn gì trong log; client lùi rồi thử lại với cùng idempotency key. Lệnh đã vào log thì chỉ còn cách chạy hết.

Tầng 3 còn bỏ các lệnh mà client đã ngắt hoặc đã chờ quá hạn **trước khi** quyết định: dưới quá tải, lệnh "chết" không được ăn vòng consensus của lệnh sống.

## 2. Vì sao gộp tự nhiên tốt hơn cửa sổ chờ

```mermaid
sequenceDiagram
    participant A as Actor
    participant G as Group committer
    participant R as Raft core
    participant S as Sync thread

    Note over A,G: Tải thấp
    A->>G: p1
    G->>R: p1
    R->>S: append(p1)
    S-->>R: flushed(p1)

    Note over A,G: Tải cao
    A->>G: p2, p3, p4
    G->>R: p2, p3, p4 theo thứ tự
    R->>S: append(p2, p3, p4) trong một vòng
    A->>G: p5, p6
    R->>S: append(p5, p6)
    S-->>R: một fdatasync phủ cả hai append
```

Một cửa sổ chờ cố định (trước đây 2 ms) thêm độ trễ cho **mọi** lệnh kể cả khi rỗi, và không tăng thông lượng vì lõi Raft vốn đã gộp. Gộp tự nhiên chỉ gộp thứ đã xếp hàng trong lúc lô trước đang trên đường: rỗi thì độ trễ tối thiểu, bận thì lô tự lớn dần.

Hệ quả đo được 📐: số `fdatasync` mỗi entry giảm từ 0,94 xuống 0,17 dưới tải đồng thời; ở tải tuần tự (không có gì để gộp) thì không đổi.

## 3. Số đo

Điều kiện: máy thử 4 vCPU, 15 GiB RAM, đĩa dùng chung có `fdatasync` rẻ; ba node chạy chung một tiến trình qua loopback và chung đĩa; đơn vị công việc là **commit một batch đã chuẩn bị** (chưa gồm chặng gRPC và diễn giải BPMN). Mỗi ô là khoảng của hai lượt chạy.

### 3.1 Thông lượng và độ trễ theo độ sâu in-flight

| Kịch bản | 1 node: lệnh/s | 1 node: p50 / p99 | 3 node: lệnh/s | 3 node: p50 / p99 |
|---|---|---|---|---|
| Tuần tự (1 đang bay) | ≈ 1.400–1.900 | 0,48–0,67 / 1,4–1,5 ms | ≈ 980–1.020 | 0,94–0,99 / 1,7 ms |
| 32 đang bay | ≈ 15.300–17.400 | 1,8–2,0 / 3,1–3,7 ms | ≈ 8.000–8.400 | 3,8–3,9 / 5,5 ms |
| 128 đang bay | ≈ 17.500–19.500 | 5,6–6,4 / 17–19 ms | ≈ 7.600–8.400 | 12,6–14,2 / 38–52 ms |
| Một instance, 8 lệnh chồng | ≈ 6.300–7.800 | 1,0–1,2 / 2,7–2,8 ms | — | — |

Cách đọc bảng:

- **1 → 32 đang bay** tăng thông lượng cỡ 9–11 lần với p50 tăng khoảng 3–4 lần: vùng hiệu quả.
- **32 → 128** tăng thông lượng dưới 15 % nhưng p99 tăng khoảng 5 lần: đã qua điểm gập. Trên máy này, cửa sổ admission hữu ích cho mục tiêu p99 dưới 50 ms là khoảng 32 mỗi node. Con số này là **đầu vào để đặt trần admission**, không phải hằng số.
- Lượt chạy tuần tự dao động mạnh giữa hai lượt (máy dùng chung); đọc nó như bậc độ lớn.
- Dòng cuối là hiệu ứng của xử lý suy đoán: một instance đơn lẻ đạt hàng nghìn bước mỗi giây thay vì bị chặn ở một bước mỗi vòng Raft.

### 3.2 Lịch sử cải thiện của cùng một kịch bản (1 node, 32 đang bay)

| Mốc | Lệnh/giây |
|---|---|
| Nền ban đầu: log và state chung instance, fsync ở cả hai | ≈ 1.200 |
| Raft log trên journal | ≈ 3.000 |
| Lõi Raft gộp client write | ≈ 15.000 |
| Pipelined sync | ≈ 17.400 |

Mỗi bước có ADR, số đo trước/sau trên cùng binary, và công tắc rút lui.

### 3.3 Những gì chưa đo

- Qua gRPC với quy trình thật (cùng đơn vị với các engine khác).
- Ba node trên ba máy, ba đĩa thật.
- Chạy dài nhiều giờ với compaction ở trạng thái ổn định.
- Hai mục tiêu trong đặc tả: 100.000 worker từ xa đồng thời và 1.000.000 instance ngủ trong 2–4 GB RAM là **mục tiêu** 🎯, chưa có số đo.

## 4. Bảo vệ đĩa theo mức

| Mức | Đĩa đã dùng | Lệnh quy trình | Ghi ngoài đường quy trình |
|---|---|---|---|
| 0 | < 70 % | Tất cả | Tất cả |
| 1 | 70–84 % | Tất cả; chỉ xuất metric | Tất cả |
| 2 | 85–94 % | **Từ chối tạo instance mới**; instance đang chạy tiếp tục | Từ chối loại *allocation*: deploy, tạo batch, replay, phát signal |
| 3 | ≥ 95 % | **Chỉ nhận lệnh kết thúc instance** | Chỉ nhận loại *maintenance* |

- Hạ mức có độ trễ 2 điểm phần trăm để không nhấp nháy ở biên.
- **Maintenance** (lifecycle, hoàn tất timer, checkpoint outbox, tiến độ batch đang chạy) được nhận ở mọi mức, vì chính chúng làm đĩa vơi đi.
- Ghi mới mặc định bị xếp là *allocation*: quên khai báo thì bị gác chứ không lọt.
- Mức được đo một lần **trước khi phục vụ**; đọc lỗi thì giữ mức cũ, không hạ về 0.

Lớp này đứng **trước** kịch bản xấu nhất: đĩa đầy → lỗi nền của RocksDB → Raft core dừng → pod khởi động lại vòng lặp trên đĩa vẫn đầy.

## 5. Partition chỉ đọc có kiểm soát

```mermaid
stateDiagram-v2
    [*] --> Normal
    Normal --> ReadOnly: lỗi nền RocksDB, apply lỗi, barrier lỗi
    ReadOnly --> ReadOnly: ghi thăm dò thất bại
    ReadOnly --> Normal: ghi thăm dò thành công
    ReadOnly --> Restart: Raft core đã dừng và đĩa đã ghi lại được
    Restart --> [*]
```

Khi storage từ chối ghi, node **nhường leader** (tắt heartbeat và bầu cử của chính nó), từ chối mọi proposal trước khi tới consensus, vẫn phục vụ đọc. Follower khác được bầu trong vài trăm mili-giây. Node quay lại khi một lần ghi thăm dò thành công; nếu lõi Raft đã dừng thì nó khởi động lại **một lần, đúng lúc đĩa ghi được**.

Giới hạn đã biết: trên leader bận, lần apply kế thường lỗi trước khi worker giám sát kịp thấy, khi đó lối ra là khởi động lại có kiểm soát; follower có storage hỏng vẫn fail-stop ở lần apply kế.

## 6. Hai tầng scale

```mermaid
flowchart TB
    subgraph SL["Tầng stateless: co giãn ngang theo tải"]
        s1["api-gateway, cockpit-gateway"]
        s2["bpmn-compiler, PDP phân quyền"]
        s3["dịch vụ miền Go, consumer Kafka"]
        s4["worker từ xa"]
    end
    subgraph SF["Tầng stateful: engine"]
        e1["Replica: tăng chịu lỗi, không tăng thông lượng ghi"]
        e2["Partition: tăng thông lượng ghi"]
    end
    HPA["Autoscaler theo CPU, lệnh chờ, lag"] --> SL
    PLAN["Quy hoạch: số partition cố định, di chuyển replica"] --> SF
```

| Tầng | Thành phần | Tín hiệu scale | Giới hạn |
|---|---|---|---|
| Stateless | Gateway, compiler, PDP, dịch vụ miền, publisher, read model | CPU, số lệnh chờ, lag consumer, backlog tác vụ | Ngân sách connection tới PostgreSQL; số partition Kafka |
| Worker | Worker từ xa | Backlog tác vụ sẵn sàng | Credit do worker tự khai |
| Stateful | Engine | Không tự động | Một leader mỗi partition |

### 6.1 Vì sao thêm replica không tăng thông lượng ghi

Mọi lệnh của một partition qua một leader; follower chỉ nhận và áp. Từ 3 lên 5 replica: chịu được 2 node hỏng thay vì 1, nhưng leader phải chờ ack của 3 thay vì 2. Thông lượng không tăng, thường giảm nhẹ.

### 6.2 Thiết kế đích: nhiều nhóm Raft 🎯

```mermaid
flowchart LR
    CMD["Lệnh (tenant, instance)"] --> H["FNV-1a 64 bit trên tenant ‖ 0x1F ‖ instance<br/>mod số nhóm"]
    H --> G1["Nhóm 1: 3 replica"]
    H --> G2["Nhóm 2: 3 replica"]
    H --> G3["Nhóm N: 3 replica"]
    G0["Nhóm 0: metadata điều khiển<br/>định nghĩa quy trình, policy bundle, manifest"]
```

| Phần | Trạng thái |
|---|---|
| Hàm băm định tuyến tất định | ✅ có |
| Tiền tố khóa 4 byte theo nhóm, khoảng khóa rời nhau | ✅ có |
| Chế độ đọc tuyến tính và đọc cục bộ | ✅ có |
| Id lệnh idempotent tất định cho thao tác liên nhóm | ✅ có |
| Chạy nhiều nhóm thật, mỗi nhóm một actor | 🎯 |
| Phân phối lệnh liên nhóm có ack và retry (call activity, signal) | 🎯 |
| Chuyển replica: learner → bắt kịp → thăng cấp → gỡ cũ | 🎯 |
| Cân bằng leader giữa các pod | 🎯 |

Nguyên tắc đã chốt cho giai đoạn này:

1. Chọn trước một **số partition logic đủ lớn và không đổi công thức băm**. Thêm pod là thêm chỗ đặt replica, không băm lại dữ liệu.
2. Mọi lệnh của một instance luôn tới cùng một partition; thứ tự trong partition là toàn phần.
3. Thao tác liên partition đi qua outbox + lệnh dẫn xuất idempotent: không có giao dịch xuyên nhóm.
4. Mỗi nhóm có chi phí nền (heartbeat, journal, memtable); số nhóm chọn bằng đo đạc.
5. **Không bật khi một nhóm chưa ổn**, và không chọn số partition khi chưa có mục tiêu tải.

Mục tiêu tải còn bỏ ngỏ gồm: lệnh/giây ở đỉnh, số instance chạy đồng thời, số tenant, kích thước biến, số event mỗi instance, p99 chấp nhận được, RTO khi đổi leader.

## 7. Yêu cầu với Kubernetes

| Yêu cầu | Lý do |
|---|---|
| StatefulSet + volume riêng mỗi replica, `fsync` thật | Raft dựa vào bền của từng node |
| Thư mục snapshot cùng volume với dữ liệu | Checkpoint dùng hard link |
| Anti-affinity theo zone | Mất một zone không mất quorum |
| PodDisruptionBudget: không mất quá một replica mỗi partition | Rolling không làm mất quorum |
| `preStop` gọi `/drain`, thời gian ân hạn 60 s | Chuyển leader trước khi dừng |
| Startup probe đủ dài; readiness hai pha | Replay log có thể mất thời gian |
| `requests = limits` | Không bị hãm CPU bất ngờ giữa vòng apply |
| Ngân sách bộ nhớ: block cache + memtable + cache instance + overlay < giới hạn container | Tránh OOM kill, vốn tương đương `kill -9` |
| Node mới vào bằng checkpoint có giới hạn băng thông | Không bão hoà mạng của leader |

## 8. Chịu tải ở các dịch vụ miền

| Điểm nóng | Kỹ thuật |
|---|---|
| Danh sách công việc hàng triệu dòng | Phân quyền đẩy xuống SQL; `EXISTS` trên bảng closure; phân trang theo khóa; đã đo ở 5 triệu tác vụ mở 📐 |
| Thao tác hàng loạt trên tác vụ | Tối đa 20 mục mỗi lần, cho phép thành công một phần |
| Consumer tụt lại | Lag có cảnh báo; read model dựng lại được |
| Gọi ra ngoài chậm | Circuit breaker theo nhà cung cấp, bulkhead, hoãn có backoff |
| Kết nối database | Pooler ở chế độ transaction; ngân sách connection theo dịch vụ |
| Kết nối realtime | Bộ đệm gửi có trần mỗi kết nối; chậm thì ngắt và cho đồng bộ lại |
| Phát sự kiện ra Kafka | Phát theo lô, một checkpoint mỗi tiền tố đã ack |

## 9. Điều gì xảy ra khi quá tải thật

```mermaid
flowchart TD
    A["Tải tăng"] --> B{"Một tenant vượt trần?"}
    B -->|"Có"| C["Chỉ tenant đó bị từ chối"]
    B -->|"Không"| D{"Mailbox trên 80 %?"}
    D -->|"Có"| E["Cảnh báo, lệnh mới bị từ chối khi đầy"]
    D -->|"Không"| F{"Đĩa trên 85 %?"}
    F -->|"Có"| G["Không tạo instance mới, việc đang chạy tiếp tục"]
    F -->|"Không"| H{"Kafka chậm?"}
    H -->|"Có"| I["Backlog outbox tăng, lệnh vẫn commit, UI trễ"]
    H -->|"Không"| J["Phục vụ bình thường"]
```

Thứ tự ưu tiên ngầm định: **hoàn tất việc đang chạy trước, nhận việc mới sau**. Một hệ thống quá tải mà vẫn nhận instance mới sẽ có ngày càng nhiều việc dở dang và không việc nào xong.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Engine scale như pod stateless" | Engine scale bằng partition; số replica chỉ là độ chịu lỗi |
| "Hàng đợi lớn hơn là chịu tải tốt hơn" | Hàng đợi lớn chỉ biến từ chối nhanh thành timeout chậm |
| "Thêm cửa sổ gộp để tăng thông lượng" | Gộp tự nhiên đã cho thông lượng; cửa sổ chỉ thêm độ trễ sàn |
| "Thông lượng 3 node bằng 1/3 của 1 node" | Tuần tự giảm vì thêm vòng mạng; dưới tải, gộp bù lại một phần |

## Tự kiểm tra

1. Lệnh bị từ chối ở tầng 2 khác gì lệnh bị timeout sau khi vào log, xét từ phía client?
2. Vì sao ở mức đĩa 3, engine vẫn nhận lệnh kết thúc instance và ghi maintenance?
3. Từ bảng 3.1, vì sao 128 đang bay là lựa chọn tồi cho mục tiêu p99 50 ms trên 3 node?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Trần admission, mailbox, in-flight | `apps/rust/bpmp-engine-server/src/config.rs`; `docs/adr/ADR-018` §2.5 |
| Bảo vệ đĩa theo mức, phân loại allocation/maintenance | `docs/OPERATIONS.md` §3 mục disk-protection |
| Partition chỉ đọc và giới hạn | `docs/OPERATIONS.md` §3 mục read-only-mode |
| Bảng 3.1 (chế độ pipelined, hai lượt chạy) | `docs/perf/baseline.md` mục T25 step 2 |
| Lịch sử cải thiện | `docs/perf/baseline.md` mục Phase 0, ADR-020, ADR-022, T25 |
| Điểm gập ở 32 đang bay | `docs/perf/baseline.md` mục Findings |
| Hai tầng scale, yêu cầu Kubernetes, nguyên tắc partition | `docs/engine/ENGINE-RESCAN-AND-DIRECTION.md` §7, §8 |
| Router băm, tiền tố nhóm, nhóm điều khiển | `crates/bpmp-raft-state-machine/src/multi_raft.rs` |
| Mục tiêu tải còn mở | `ENGINE-RESCAN-AND-DIRECTION.md` §13 |
| Mục tiêu trong đặc tả | `docs/SRS.md` §3.2 |
| Danh sách công việc ở 5 triệu dòng | `docs/perf/baseline.md` mục Tasklist read model |
