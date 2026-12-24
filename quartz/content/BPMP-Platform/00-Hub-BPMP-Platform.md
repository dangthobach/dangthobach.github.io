---
type: moc
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [moc, bpmp, workflow-engine, raft, rocksdb, architecture]
aliases: [BPMP Platform, Hub BPMP, BPMP Series]
source-baseline: "main 1d6442b2 (2026-12-24)"
---

# BPMP Platform — Hub

> **Điểm vào duy nhất** của series BPMP Platform. Series mô tả hệ thống **như đang được triển khai** ở mốc `main 1d6442b2` (2026-12-24): lõi workflow tất định viết bằng Rust, đồng thuận Raft, state trên RocksDB, Raft log trên journal phân đoạn, các dịch vụ miền viết bằng Go, cổng vào dạng BFF và portal microfrontend.

BPMP (Business Process Management Platform) là nền tảng quản lý quy trình nghiệp vụ đa tenant, hướng sự kiện. Người mô hình hoá vẽ quy trình bằng BPMN/DMN/CMMN; một compiler biến mô hình thành WIR (Workflow Intermediate Representation) có chữ ký; chỉ một engine diễn giải WIR và giữ trạng thái quy trình.

## Bản đồ series

```mermaid
flowchart TB
    HUB["00 Hub"]
    subgraph G1["Nhóm 1: Bức tranh lớn"]
        A01["01 Kiến trúc tổng thể"]
        A02["02 Vì sao chọn giải pháp này"]
    end
    subgraph G2["Nhóm 2: Lõi engine"]
        A03["03 Compiler và WIR"]
        A04["04 Đường đi của một lệnh"]
        A05["05 Raft, journal và độ bền"]
    end
    subgraph G3["Nhóm 3: Lưu trữ"]
        A06["06 Vì sao RocksDB"]
        A07["07 RocksDB: mô hình lưu trữ"]
    end
    subgraph G4["Nhóm 4: Runtime và tích hợp"]
        A08["08 Workflow runtime"]
        A09["09 Giao tiếp giữa các service"]
        A10["10 Bảo mật từ ngoài vào trong"]
        A13["13 Authorization chuyên sâu"]
    end
    subgraph G5["Nhóm 5: Chịu tải và vận hành"]
        A11["11 Scale và cao tải"]
        A12["12 Vận hành, quan sát, khôi phục"]
    end
    HUB --> G1 --> G2 --> G3 --> G4 --> G5
    A04 --> A05 --> A07
    A06 --> A07
    A05 --> A11
    A10 --> A09
    A10 --> A13
```

## Danh sách bài

| # | Bài | Trả lời câu hỏi |
|---|---|---|
| 01 | [[BPMP-Platform/01-Kien-Truc-Tong-The\|Kiến trúc tổng thể]] | Hệ thống gồm những khối nào, khối nào giữ sự thật, điểm mạnh nằm ở đâu? |
| 02 | [[BPMP-Platform/02-Vi-Sao-Chon-Giai-Phap-Nay\|Vì sao chọn giải pháp này]] | Vì sao tự xây engine, vì sao nhân bản state-delta, vì sao Rust/Raft/RocksDB/Kafka/PostgreSQL? Đánh đổi là gì? |
| 03 | [[BPMP-Platform/03-Compiler-Va-WIR\|Compiler và WIR]] | Mô hình BPMN đi qua những pass nào để thành artifact có chữ ký, và được đưa vào engine ra sao? |
| 04 | [[BPMP-Platform/04-Duong-Di-Cua-Mot-Lenh\|Đường đi của một lệnh]] | Từ gRPC tới receipt: admission, partition actor, xử lý suy đoán, idempotency. |
| 05 | [[BPMP-Platform/05-Raft-Journal-Va-Do-Ben\|Raft, journal và độ bền]] | Cái gì được nhân bản, bền ở đâu, mất điện thì khôi phục thế nào, snapshot làm sao? |
| 06 | [[BPMP-Platform/06-Vi-Sao-RocksDB\|Vì sao RocksDB]] | Yêu cầu lưu trữ của engine là gì, LSM đáp ứng thế nào, các phương án khác thua ở đâu? |
| 07 | [[BPMP-Platform/07-RocksDB-Mo-Hinh-Luu-Tru\|RocksDB: mô hình lưu trữ]] | 31 column family, bố cục khóa, batch nguyên tử có precondition, WAL, bloom, vòng đời dữ liệu. |
| 08 | [[BPMP-Platform/08-Workflow-Runtime\|Workflow runtime]] | Timer, message, signal, worker từ xa, Wasm, human task, compensation, batch chạy thế nào? |
| 09 | [[BPMP-Platform/09-Giao-Tiep-Giua-Cac-Service\|Giao tiếp giữa các service]] | Ai gọi ai bằng gì, sự kiện nào đi qua Kafka, hợp đồng và lỗi được quản thế nào? |
| 10 | [[BPMP-Platform/10-Bao-Mat-Tu-Ngoai-Vao-Trong\|Bảo mật từ ngoài vào trong]] | Trình duyệt, cổng vào, mTLS nội bộ, phân quyền ba lớp, mã hoá dữ liệu, crypto-shredding. |
| 11 | [[BPMP-Platform/11-Scale-Va-Cao-Tai\|Scale và cao tải]] | Các tầng chặn tải, số đo thật, cách mở rộng tầng stateless và tầng engine. |
| 12 | [[BPMP-Platform/12-Van-Hanh-Quan-Sat-Khoi-Phuc\|Vận hành, quan sát, khôi phục]] | Đo gì, cảnh báo gì, hỏng gì thì hệ thống phản ứng ra sao, backup và nâng cấp. |
| 13 | [[BPMP-Platform/13-Authorization-Tu-Token-Den-Task\|Authorization chuyên sâu: từ token tới từng tác vụ]] | Phiên và actor proof sinh ra thế nào, vì sao không có refresh token, capability ở frontend, RBAC/ABAC/TBAC, đổi quyền lan truyền ra sao, edge case. |

## Lộ trình đọc

- **Người mới:** 01 → 02 → 04 → 09.
- **Người làm engine/lưu trữ:** 04 → 05 → 06 → 07 → 11.
- **Người làm bảo mật/tích hợp:** 01 → 10 → 13 → 09 → 08.
- **Người vận hành:** 05 → 07 → 11 → 12.

## Quy ước dùng trong series

| Ký hiệu | Nghĩa |
|---|---|
| ✅ | Đã có trong code và có test đi kèm ở mốc nguồn |
| 📐 | Con số đã đo; kèm điều kiện đo |
| 🎯 | Thiết kế đích, **chưa** triển khai |
| ◇ | Khẳng định chưa đối chiếu lại trên nguồn |

- Mọi con số hiệu năng đều đo trên máy thử 4 vCPU, 15 GiB RAM, đĩa dùng chung có `fdatasync` rẻ hơn đĩa production (khoảng 113–136 µs mỗi lần). Số tuyệt đối sẽ khác trên phần cứng thật; **tỉ lệ và số đếm** (số fsync mỗi commit, số entry mỗi lần nổ timer) thì không phụ thuộc đĩa.
- Tên thành phần giao diện trong series là tên theo vai trò (`portal-shell`, `shared-ui`), không phải tên gói.
- Mã định danh dạng `ADR-018`, `T25`, `E26` là mã quyết định kiến trúc, hạng mục việc và edge case trong kho tài liệu của dự án; cuối mỗi bài có bảng "khẳng định → nguồn".

## Thuật ngữ

| Thuật ngữ | Nghĩa trong BPMP |
|---|---|
| WIR | Biểu diễn trung gian của quy trình sau khi biên dịch; Protobuf, có hash SHA-256 và chữ ký Ed25519 |
| Instance | Một lần chạy của một quy trình; được định danh bởi `(tenant_id, instance_id)` |
| Stream | Chuỗi event có thứ tự của một instance |
| `decide` / `evolve` / `rehydrate` | Ba hàm thuần của lõi: lệnh → event; event → state; snapshot + event → state |
| Batch nguyên tử | `PreparedAtomicBatch`: tập precondition + mutation + outbox của **một** lệnh, là đơn vị nhân bản qua Raft |
| Partition | Một nhóm Raft cùng một luồng ghi; hiện mỗi cụm có một partition |
| Partition actor | Luồng duy nhất xử lý lệnh của một partition trên leader |
| Journal | Tệp nối đuôi phân đoạn chứa Raft log |
| State | Instance RocksDB chứa kết quả apply của log |
| Durability barrier | `flush_wal(true)` trên state, bắt buộc trước khi purge log và sau khi tạo checkpoint |
| Outbox | Bản ghi tham chiếu event đã commit, nguồn duy nhất để phát ra Kafka |
| Actor proof / workload proof | Hai bằng chứng danh tính độc lập, ký Ed25519, sống ngắn: người dùng cuối và dịch vụ gọi |
| Policy bundle | Gói chính sách phân quyền đã ký, phát tới các nơi đánh giá |
| Safe point | Thời điểm không có lệnh nào đang bay, dùng để đổi cấu hình hoặc kích hoạt version quy trình |

## Trạng thái tổng quát ở mốc nguồn

| Mảng | Trạng thái |
|---|---|
| Lõi tất định, compiler, WIR ký số | ✅ |
| Partition actor, xử lý suy đoán, phản hồi sau commit | ✅ 📐 |
| Raft log trên journal, pipelined sync, OpenRaft 0.10 | ✅ 📐 |
| Apply gộp lô không fsync từng entry, durability barrier | ✅ 📐 |
| Snapshot bằng checkpoint truyền theo chunk có resume | ✅ |
| Timer một proposal mỗi lần nổ | ✅ 📐 |
| Admission theo tenant, bảo vệ đĩa ba mức, partition chỉ đọc | ✅ |
| Dừng pod có chuyển leader | ✅ |
| Lưu trữ instance đã kết thúc, diễn tập khôi phục | ✅ 📐 |
| Nhiều nhóm Raft (multi-raft), chuyển replica | 🎯 (mới có router và tiền tố khóa; `group_count = 1`) |
| Chaos mất điện thật theo lịch hằng đêm | 🎯 |

## Liên kết nền tảng trong vault

- LSM và RocksDB: [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall]]
- Event sourcing: [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection]]
- Đồng thuận: [[concepts/consensus-raft-paxos]] · [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan]]
- WAL và recovery: [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]
- Outbox: [[Microservices-Patterns/Transactional-Outbox]]

## Nhật ký

- 2026-12-24 — Viết lại toàn bộ series (13 bài + hub) theo hiện trạng `main 1d6442b2`. Xoá ba bài cũ đã lỗi thời.
