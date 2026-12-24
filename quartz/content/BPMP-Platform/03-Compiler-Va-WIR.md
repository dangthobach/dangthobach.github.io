---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, compiler, bpmn, dmn, cmmn, wir, deployment]
aliases: [BPMP Compiler, WIR]
series: BPMP-Platform
order: 3
---

# 03 — Compiler và WIR

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/02-Vi-Sao-Chon-Giai-Phap-Nay|02]]. Bài kế: [[BPMP-Platform/04-Duong-Di-Cua-Mot-Lenh|04]].

## Câu hỏi mở đầu

Một tệp BPMN là tài liệu XML cho người đọc. Engine cần một thứ khác: bảng chuyển trạng thái đã kiểm, tra được trong thời gian hằng, và chứng minh được nguồn gốc. Khoảng cách giữa hai thứ đó là việc của compiler.

## TL;DR

- Compiler chạy **6 pass**: parse theo luồng → phân giải ký hiệu hai lượt → kiểm đồ thị → chuẩn hoá → hạ xuống bảng chuyển phẳng → sắp chính tắc, băm, ký.
- Phần tử chưa hỗ trợ bị **từ chối lúc biên dịch** kèm vị trí nguồn; không có chế độ "bỏ qua".
- Engine chỉ nhận WIR sau khi kiểm SHA-256 và chữ ký Ed25519, rồi mới ánh xạ sang kiểu đã validate.
- Deploy đi qua Raft như mọi thay đổi khác; kích hoạt version mới tại **safe point**.

## 1. Vị trí trong hệ thống

```mermaid
flowchart LR
    M["studio-mfe"] --> GW["api-gateway"]
    GW --> AS["authoring-service<br/>bản nháp, version, hàng đợi deploy"]
    AS -->|"ValidateBpmn, CompileBpmn"| CP["bpmn-compiler<br/>không trạng thái"]
    CP -->|"WIR + hash + chữ ký"| AS
    AS -->|"CommitRuntimeDeployment"| EN["engine leader"]
    EN -->|"Raft"| EF["follower"]
```

Compiler là dịch vụ không trạng thái nên co giãn ngang tự do. `authoring-service` giữ lịch sử version bất biến và một outbox deploy; một worker **tuần tự** đẩy từng bản deploy sang engine và chỉ đánh dấu ACTIVE khi engine xác nhận.

## 2. Sáu pass

```mermaid
flowchart TB
    X["BPMN 2.0 / DMN 1.3 / CMMN 1.1"]
    P1["Pass 1: parse theo luồng<br/>pull-parser, chặn XXE và XML bomb, giữ SourceSpan"]
    P2["Pass 2: phân giải ký hiệu hai lượt<br/>tham chiếu tiến, trùng định danh"]
    P3["Pass 3: kiểm đồ thị theo lô"]
    P4["Pass 4: chuẩn hoá, khử đường cú pháp<br/>subprocess, boundary, multi-instance"]
    P5["Pass 5: hạ xuống WIR<br/>bảng chuyển phẳng tra O(1)"]
    P6["Pass 6: sắp chính tắc + SHA-256 + Ed25519"]
    W["WIR artifact"]
    X --> P1 --> P2 --> P3 --> P4 --> P5 --> P6 --> W
```

### Pass 3 kiểm những gì

| Kiểm tra | Bắt được lỗi gì | Kỹ thuật |
|---|---|---|
| Tính tới được | Node không bao giờ chạy; end event không tới được | Duyệt đồ thị từ start |
| Cân split/join | Fork song song mà join thiếu nhánh → treo vĩnh viễn | Ghép cặp gateway |
| Chu trình | Vòng lặp không có điều kiện thoát | Thành phần liên thông mạnh (Tarjan) |
| Tính đầy đủ của gateway | Exclusive gateway không có nhánh mặc định và điều kiện không phủ hết | Phân tích có giới hạn trên biểu thức |
| Phủ bù trừ | Tác vụ có tác dụng phụ mà không có handler bù | Đối chiếu khai báo compensation |
| Tổng SLA theo đường | SLA các bước cộng lại vượt SLA quy trình | Cộng theo đường đi |
| Hợp đồng dữ liệu | Bước đọc biến mà không bước nào trước đó ghi | Phân tích luồng dữ liệu |

Chạy theo lô nghĩa là compiler gom **mọi** lỗi của một pass rồi mới dừng, người mô hình hoá sửa một lượt.

### Vì sao pass 6 quan trọng

Hai mô hình cùng ngữ nghĩa nhưng khác thứ tự phần tử trong XML phải cho ra **cùng byte**. Chỉ khi đó hash mới dùng được để khử trùng deploy, so sánh version và ký. Vì vậy mọi tập hợp trong WIR được sắp theo khóa ổn định trước khi tuần tự hoá Protobuf.

## 3. Danh mục từ chối có chủ đích

Compiler là fail-closed. Các phần tử sau bị từ chối với lỗi `UnsupportedElement` kèm `SourceSpan`:

| Nhóm | Phần tử |
|---|---|
| Tác vụ không rõ ngữ nghĩa thực thi | `task` trần, `sendTask`, `receiveTask`, `manualTask`, `scriptTask` nội tuyến |
| Gateway | `complexGateway` |
| Cộng tác đa bên | `choreography*`, `conversation`, `collaboration`, `participant`, `messageFlow` |
| Giao dịch BPMN | `transaction` |
| Ràng buộc code ngoài | Thuộc tính `class`, `delegateExpression` (mã lỗi `BPMP-C201`) |

Lý do chung: mỗi phần tử trên hoặc không có ngữ nghĩa thực thi xác định, hoặc đòi engine nạp code tuỳ ý vào tiến trình. Tác vụ có logic chạy bằng **worker** (Wasm cục bộ hoặc từ xa), không bằng script nhúng trong mô hình.

Một số tổ hợp nâng cao (`callActivity` cùng vài kiểu compensation/multi-instance trên user task) đang được nối dây dần; trạng thái theo lộ trình compiler/runtime.

## 4. WIR chứa gì

WIR không phải bản sao XML. Nó là máy trạng thái đã phân giải:

| Thành phần | Nội dung |
|---|---|
| Định danh | `tenant_id`, loại quy trình, version, schema version |
| Node và chuyển tiếp | Bảng phẳng: từ `(node, sự kiện)` ra danh sách node kế |
| Guard | Biểu thức FEEL đã kiểm kiểu, có ngân sách đánh giá |
| Timer, tương quan message | Định nghĩa đã chuẩn hoá (chu kỳ, thời hạn, khóa tương quan) |
| Multi-instance | Chế độ tuần tự/song song, độ rộng, cách gộp biến |
| DMN | Bảng quyết định và chuỗi quyết định dạng hàm |
| CMMN | Plan item và sentry |
| Toàn vẹn | SHA-256 của nội dung chính tắc, định danh khoá ký, chữ ký Ed25519 |

Dịch vụ Go coi WIR là **mờ**: chuyển tiếp byte, không diễn giải.

## 5. Từ artifact tới version đang chạy

```mermaid
sequenceDiagram
    autonumber
    participant AS as authoring-service
    participant CP as bpmn-compiler
    participant L as engine leader
    participant F as follower
    participant SP as safe-point gate

    AS->>CP: CompileBpmn(XML)
    CP-->>AS: WIR + SHA-256 + chữ ký
    AS->>AS: Commit version bất biến + outbox deploy
    AS->>L: CommitRuntimeDeployment(WIR)
    L->>L: Kiểm hash, kiểm chữ ký, ánh xạ sang kiểu đã validate
    L->>F: Nhân bản bản ghi deploy qua Raft
    F-->>L: Quorum
    L->>SP: Yêu cầu kích hoạt version
    SP->>SP: Đóng cổng, chờ việc đang bay về 0
    SP-->>L: Đã rút cạn
    L->>L: Đổi version đang hiệu lực, mở cổng
    L-->>AS: ACK deploy
    AS->>AS: Đánh dấu ACTIVE
```

### Safe point làm gì

Kích hoạt version mới hoặc nạp lại cấu hình trong lúc một lệnh đang được quyết định sẽ cho ra event tính trên định nghĩa nửa cũ nửa mới. Cổng safe point giải quyết bằng:

1. Đóng cổng: việc mới chờ (không bị từ chối ngay).
2. Chờ số việc đang bay về 0, tối đa `safe_point_drain_timeout_ms` (mặc định 2 s).
3. Rút cạn được thì chạy cập nhật rồi mở cổng; hết hạn thì **không chạy**, trả lỗi để vòng sau thử lại.
4. Việc mới chỉ bị từ chối khi đã chờ quá hai lần thời hạn rút cạn.

Cổng mở lại cả khi hàm cập nhật panic. Version đã active thì bỏ qua, không rút cạn lại.

## 6. Instance đang chạy và version mới

| Tình huống | Hành vi |
|---|---|
| Instance tạo trước khi deploy version mới | Tiếp tục trên version đã ghim trong event đầu tiên |
| Instance tạo sau | Dùng version đang hiệu lực |
| Muốn chuyển instance sang version mới | `ValidateProcessMigration` rồi `MigrateProcessInstance`: kế hoạch ánh xạ node tính trên state đã commit |
| Quay lui deploy | Tạo bản deploy mới trỏ về nội dung cũ; lịch sử không bị sửa |

Lệnh di trú đi đường đồng bộ trên luồng partition actor (hiếm, có bộ đếm riêng); xem [[BPMP-Platform/04-Duong-Di-Cua-Mot-Lenh]].

## 7. Nhiều định nghĩa cùng lúc

Nền tảng phải giữ rất nhiều quy trình đã deploy. Các cơ chế chịu tải phía định nghĩa:

- Biên dịch ở dịch vụ không trạng thái, tách khỏi engine.
- Chữ ký chỉ kiểm một lần lúc nạp; sau đó dùng đối tượng đã validate.
- Định nghĩa trong engine được chia sẻ qua con trỏ đếm tham chiếu; instance đang chạy giữ tham chiếu tới version của mình.
- Trần cache định nghĩa theo byte với loại bỏ LRU là hướng đã nêu trong thiết kế ◇.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Compiler chỉ là bước chuyển định dạng" | Pass 3 là phân tích tĩnh; phần lớn lỗi mô hình bị chặn ở đây |
| "Ký WIR để chống người ngoài" | Còn để engine từ chối artifact bị sửa trên đường đi hoặc do dịch vụ nội bộ bị chiếm phát ra |
| "Từ chối phần tử là thiếu tính năng" | Là lựa chọn: không chạy thứ không có ngữ nghĩa xác định |

## Tự kiểm tra

1. Vì sao phải sắp chính tắc trước khi băm?
2. Điều gì xảy ra nếu cổng safe point không rút cạn kịp trong 2 s?
3. Một dịch vụ Go có được đọc cấu trúc bên trong WIR không? Vì sao?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Sáu pass và danh mục từ chối | `docs/ARCHITECTURE.md` §5.2 |
| Mã `BPMP-C201` cho `class`/`delegateExpression` | `docs/engine/ENGINE-RESCAN-AND-DIRECTION.md` §3 |
| Luồng authoring → compile → deploy tuần tự | `docs/WORKFLOWS.md` §2 |
| Kiểm chữ ký rồi mới ánh xạ kiểu | `apps/rust/bpmp-engine/src/wir_loader.rs` |
| Cổng safe point, thời hạn rút cạn, thử lại | `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T27; `runtime_registry.rs` |
| RPC di trú | `contracts/proto/bpmp/engine/v1/engine.proto` (`EngineManagementService`) |
