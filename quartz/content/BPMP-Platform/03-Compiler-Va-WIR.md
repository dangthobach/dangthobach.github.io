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
- So với Zeebe (lưu XML, transform lại trong broker), WIR đổi thêm một dịch vụ và một khoá ký lấy artifact có chữ ký, ngữ nghĩa đóng băng và engine không có parser XML (mục 8).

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

## 8. Vì sao WIR: so với cách Zeebe xử lý mô hình

Zeebe là điểm tham chiếu gần nhất, nên so sánh cụ thể ở đây. Phần mô tả Zeebe dưới đây đọc từ mã nguồn nhánh `main` của nó.

### 8.1 Hai đường đi của một mô hình

```mermaid
flowchart TB
    subgraph ZB["Zeebe: mô hình là dữ liệu của broker"]
        z1["Client gửi BPMN XML trong lệnh deploy"]
        z2["Broker parse XML thành model instance"]
        z3["Validate: schema, luật runtime, vòng lặp straight-through"]
        z4["BpmnTransformer: model thành ExecutableProcess trong RAM"]
        z5["Lưu XML gốc + checksum + version các transformer vào state"]
        z6["Cache ExecutableProcess: có trần, hết hạn theo lần truy cập"]
        z7["Cache miss hoặc restart: đọc XML từ state, parse lại, transform lại"]
        z1 --> z2 --> z3 --> z4 --> z5 --> z6 --> z7 --> z6
    end
    subgraph BP["BPMP: mô hình được biên dịch ngoài engine"]
        b1["authoring-service gửi XML cho compiler"]
        b2["Compiler không trạng thái: 6 pass"]
        b3["WIR: bảng chuyển đã phân giải + hash + chữ ký"]
        b4["Engine kiểm hash và chữ ký, ánh xạ sang kiểu đã validate"]
        b5["Nhân bản bản ghi deploy mang WIR qua Raft"]
        b6["Mọi node dùng đúng một artifact, không parse XML"]
        b1 --> b2 --> b3 --> b4 --> b5 --> b6
    end
```

| Khía cạnh | Zeebe | BPMP |
|---|---|---|
| Thứ được lưu bền | **XML gốc** của mô hình | **WIR** đã biên dịch (XML ở lại authoring-service) |
| Nơi parse và validate | Trong broker, trên luồng xử lý của partition, lúc deploy | Trong dịch vụ compiler riêng, ngoài engine |
| Dạng thực thi | `ExecutableProcess`: đồ thị đối tượng trong RAM, **dẫn xuất lại** từ XML mỗi lần nạp | Bảng chuyển phẳng nằm sẵn trong artifact |
| Khi cache hết hoặc broker khởi động lại | Đọc XML, parse lại, transform lại | Giải mã Protobuf, không parse XML |
| Giữ ngữ nghĩa qua các bản nâng cấp | Lưu **version của từng transformer** kèm mỗi process; bản mới phải giữ handler cũ để transform lại ra đúng kết quả cũ | Artifact đã đóng băng; chỉ cần đọc được schema WIR cũ |
| Toàn vẹn | Checksum của resource, dùng để phát hiện deploy trùng | SHA-256 trên dạng chính tắc + chữ ký Ed25519 |
| Phần tử chưa hỗ trợ | Bị từ chối lúc deploy bởi validator | Bị từ chối lúc biên dịch kèm vị trí nguồn |
| Xem lại mô hình gốc từ engine | Có sẵn: XML nằm trong state, công cụ vận hành vẽ lại được sơ đồ | Không có trong engine; phải hỏi authoring-service |

### 8.2 Ưu điểm của WIR

| Ưu điểm | Vì sao có được |
|---|---|
| Đường lệnh và đường khởi động không có parser XML | Việc nặng và khó lường nhất (parse, phân giải tham chiếu, kiểm đồ thị) xảy ra một lần, ngoài engine. Một mô hình lớn không làm chậm luồng ghi của partition lúc deploy hay lúc cache miss |
| Bề mặt tấn công của engine nhỏ hơn | Engine không nhận XML từ bên ngoài, nên các lớp lỗi của parser XML (XXE, bùng nổ thực thể) nằm ở một dịch vụ không trạng thái, không giữ dữ liệu quy trình |
| Ngữ nghĩa đóng băng theo artifact | Thứ được ký và nhân bản là kết quả biên dịch. Nâng cấp engine không làm một quy trình đã deploy được "hiểu lại" theo logic transform mới. Zeebe giải cùng vấn đề này bằng cách ghi version transformer theo từng process và giữ handler cũ trong mã |
| Chứng minh được nguồn gốc | Chữ ký trả lời "artifact này do compiler của nền tảng phát ra". Checksum chỉ trả lời "byte này giống byte kia" |
| Phân tích tĩnh sâu hơn mà không trả giá lúc chạy | Vì chạy ngoài engine và chỉ một lần, compiler có ngân sách cho phân tích đắt: phủ gateway, luồng dữ liệu, tổng SLA theo đường, phủ bù trừ |
| Một IR cho nhiều chuẩn | BPMN, DMN và CMMN cùng hạ xuống một dạng; lõi chỉ có một bộ diễn giải |
| Băm chính tắc | Hai tệp XML khác thứ tự phần tử nhưng cùng ngữ nghĩa cho cùng hash; so sánh và khử trùng deploy theo **ngữ nghĩa**, không theo byte của tệp |
| Compiler co giãn độc lập | Deploy hàng loạt không cạnh tranh CPU với việc chạy quy trình |

### 8.3 Nhược điểm của WIR

| Nhược điểm | Hệ quả thực tế |
|---|---|
| Thêm một dịch vụ và một chặng trong chuỗi deploy | Compiler ngừng thì không deploy được (instance đang chạy không bị ảnh hưởng). Zeebe chỉ cần broker |
| Thêm một khoá ký phải quản | Xoay khoá, thu hồi khoá, phân phối khoá công khai tới mọi node. Lộ khoá ký là lộ quyền phát hành quy trình |
| Engine không tự vẽ lại được sơ đồ | Công cụ vận hành phải ghép WIR (từ engine) với XML và toạ độ sơ đồ (từ authoring-service). Hai nguồn có thể lệch nếu authoring mất dữ liệu |
| Schema WIR trở thành hợp đồng bền | Mỗi thay đổi ngữ nghĩa cần version schema và đường đọc bản cũ. Zeebe không có hợp đồng này: XML theo chuẩn là định dạng lưu trữ |
| Sửa lỗi compiler không tự áp cho quy trình đã deploy | Lỗi biên dịch đã "nướng" vào artifact; muốn sửa phải biên dịch lại và deploy version mới. Với Zeebe, sửa transformer có thể áp khi transform lại (và đó cũng chính là rủi ro mà version transformer sinh ra để kiểm soát) |
| Tự bảo trì compiler | Parser, phân tích, hạ cấp, bộ test tương đương. Zeebe dùng lại thư viện mô hình BPMN đã trưởng thành |
| Khó gỡ lỗi hơn | Lỗi runtime tham chiếu node của WIR; cần bảng ánh xạ ngược về phần tử XML để người mô hình hoá hiểu |
| Độ phủ chuẩn hẹp hơn | Mỗi phần tử mới phải đi qua đủ các pass và có ngữ nghĩa trong lõi |
| Artifact lớn hơn trong log | Bản ghi deploy mang WIR đã khai triển; với mô hình có nhiều bảng quyết định, có thể lớn hơn XML gốc ◇ |

### 8.4 Khi nào lựa chọn của Zeebe hợp lý hơn

Thiết kế của Zeebe tối ưu cho một sản phẩm đóng gói: một tiến trình tự nhận XML chuẩn, tự kiểm, tự chạy, và các công cụ đi kèm đọc lại được mô hình gốc từ chính broker. Nếu không cần chữ ký artifact, không cần tách bề mặt parse khỏi engine, và chấp nhận giữ version transformer trong mã, thì cách đó ít thành phần hơn và ít thứ phải vận hành hơn.

Lựa chọn WIR chỉ đáng giá khi ba yêu cầu sau là thật: artifact phải **chứng minh được nguồn gốc**, ngữ nghĩa của quy trình đã deploy phải **bất biến qua nâng cấp engine**, và engine **không được** xử lý đầu vào giàu cấu trúc từ ngoài trên luồng ghi.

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
| Zeebe: parse và validate lúc deploy, checksum, transform thành `ExecutableProcess` | Zeebe `main`: `engine/.../deployment/transform/BpmnResourceTransformer.java` |
| Zeebe: lưu XML, cache có trần, parse và transform lại khi nạp, version transformer theo process | Zeebe `main`: `engine/.../state/deployment/DbProcessState.java`, `.../model/transformation/BpmnTransformer.java` |
