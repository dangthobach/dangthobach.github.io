---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, architecture, decision, trade-off, raft, rust]
aliases: [BPMP Lý do lựa chọn giải pháp]
series: BPMP-Platform
order: 2
---

# 02 — Vì sao chọn giải pháp này

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/01-Kien-Truc-Tong-The|01]]. Bài kế: [[BPMP-Platform/03-Compiler-Va-WIR|03]].

## Câu hỏi mở đầu

Đã có những engine quy trình trưởng thành. Tự xây một engine chỉ hợp lý khi có một tập yêu cầu mà **tổ hợp** của chúng không engine nào đáp ứng mà không phải bọc thêm nhiều lớp. Bài này nêu tập yêu cầu đó, các phương án đã cân nhắc, và cái giá phải trả.

## TL;DR

- Lựa chọn cốt lõi không phải "Rust" hay "Raft" mà là ba quyết định cấu trúc: **(1)** biên dịch mô hình trước khi chạy, **(2)** lõi thuần tất định, **(3)** nhân bản *state-delta có precondition* thay vì nhân bản lệnh.
- Từ engine dạng log-stream, BPMP **lấy** ba ý: một writer mỗi partition, xử lý trước rồi mới chờ commit, độ bền nằm ở log. BPMP **không lấy**: follower chạy lại logic, đóng DB khi đổi leader.
- Cái giá: tự bảo trì engine, hệ sinh thái nhỏ, độ phủ BPMN hẹp hơn, chưa có nhiều partition.
- "Tốt hơn" chỉ được nói ở những chỉ số hẹp và đo được.

## 1. Các lực thiết kế

| Lực | Vì sao nó khó | Quyết định kiến trúc |
|---|---|---|
| Quy trình do người nghiệp vụ vẽ, nhưng runtime phải an toàn kiểu | XML giàu ngữ nghĩa, dễ sai tham chiếu, dễ có nhánh chết | Biên dịch AOT sang WIR; lỗi mô hình bị chặn lúc deploy |
| Quy trình sống nhiều tháng | Code và chính sách đổi trong lúc instance còn chạy | Event sourcing, ghim version WIR, ghi `config_version`/`policy_version` vào event |
| Không được nhân đôi hiệu ứng khi retry hay đổi leader | Mạng và tiến trình có thể hỏng giữa mọi hai bước | Idempotency thuộc phía ghi của engine, commit cùng event |
| Quyền theo từng bước chuyển | PDP từ xa thêm độ trễ và cửa sổ cache cũ | Bộ đánh giá thuần nhúng trong engine, bundle có chữ ký, epoch thu hồi đơn điệu |
| Microservice nhưng cần tính nguyên tử của quy trình | Không có giao dịch phân tán xuyên dịch vụ | Một ranh giới nguyên tử duy nhất (batch qua Raft); phần còn lại là outbox, inbox, saga |
| Dữ liệu cá nhân phải xoá được | Log bất biến mâu thuẫn với quyền được xoá | Mã hoá theo phạm vi khoá, huỷ khoá (crypto-shredding) sau khi trạng thái tuân thủ đã bền |
| Tải lớn, downstream chậm | Hàng đợi vô hạn biến chậm thành sập | Mọi hàng đợi có trần; từ chối sớm có mã lỗi |

## 2. Bốn phương án đã cân nhắc

```mermaid
flowchart TD
    Q0["Cần engine quy trình"] --> Q1{"Mô hình BPMN do nghiệp vụ sở hữu?"}
    Q1 -->|"Không, quy trình là code"| T["Durable execution dạng code-first"]
    Q1 -->|"Có"| Q2{"Cần phân quyền nhúng, audit nguyên tử, artifact có chữ ký, xoá dữ liệu tuân thủ?"}
    Q2 -->|"Không"| Z["Engine BPMN có sẵn"]
    Q2 -->|"Có"| Q3{"Chấp nhận chi phí tự bảo trì engine?"}
    Q3 -->|"Không"| Z2["Engine có sẵn + lớp bọc"]
    Q3 -->|"Có"| B["BPMP"]
```

| Tiêu chí | A. Engine BPMN trên RDBMS | B. Engine log-stream (kiểu broker phân vùng) | C. Durable execution code-first | D. BPMP |
|---|---|---|---|---|
| Ai viết quy trình | Nghiệp vụ + kỹ sư | Nghiệp vụ + kỹ sư | Kỹ sư | Nghiệp vụ + kỹ sư |
| Định nghĩa lúc chạy | Mô hình parse khi deploy, engine diễn giải | Mô hình deploy vào broker | Code trong worker | WIR đã biên dịch, có chữ ký |
| Nguồn sự thật | Bảng quan hệ | Log theo partition + state nhúng | Lịch sử event của service | Raft log + state nhúng |
| Đơn vị nhân bản | Giao dịch SQL | Bản ghi lệnh/sự kiện, follower áp lại ◇ | Lịch sử event | **State-delta có precondition** |
| Phân quyền theo bước | Ngoài engine | Ngoài lõi xử lý | Ứng dụng tự làm | Nhúng, audit cùng commit |
| Điểm nghẽn điển hình | Khoá hàng, job executor | Một luồng mỗi partition | Lịch sử dài, replay code | Một leader mỗi nhóm |
| Độ trưởng thành | Rất cao | Cao | Cao | Đang xây |

Phương án A bị loại vì trạng thái quy trình và tác vụ nền tranh nhau khoá hàng trên cùng database, và vì phân quyền/audit không nằm trong cùng giao dịch với bước chuyển nếu không sửa lõi. Phương án C bị loại vì yêu cầu số một là mô hình do nghiệp vụ sở hữu. Phương án B là điểm tham chiếu gần nhất; phần dưới nói rõ lấy gì và không lấy gì.

## 3. Quyết định cấu trúc 1: biên dịch trước khi chạy

Thay vì đưa XML vào engine, một compiler biến mô hình thành bảng chuyển trạng thái phẳng tra O(1), sắp xếp chính tắc, băm SHA-256 và ký Ed25519.

| Được gì | Mất gì |
|---|---|
| Lỗi tham chiếu, nhánh không tới được, gateway không cân, thiếu bù trừ bị bắt lúc deploy | Phải tự bảo trì compiler; phần tử chưa hỗ trợ bị từ chối thay vì "chạy tạm" |
| Đường lệnh không có parser XML: ít biến thiên độ trễ, ít bề mặt tấn công | Thêm một bước trong chuỗi deploy |
| Cùng ngữ nghĩa cho ra cùng byte: băm, ký, so sánh, cache được | |

Chi tiết ở [[BPMP-Platform/03-Compiler-Va-WIR]].

## 4. Quyết định cấu trúc 2: lõi thuần tất định

`decide(definition, state, command, context) -> events` không đọc đồng hồ, không gọi mạng, không sinh số ngẫu nhiên. Thời gian và cấu hình là tham số.

- Phát lại cho đúng state: `rehydrate(snapshot, events)` dùng cùng hàm fold mà đường ghi dùng.
- Kiểm thử được bằng property test và mô hình hình thức vì không có I/O để giả lập.
- Cho phép **xử lý suy đoán**: tính lệnh kế trên state chưa commit mà không sợ tác dụng phụ, vì hàm không có tác dụng phụ.

## 5. Quyết định cấu trúc 3: nhân bản state-delta có precondition

Đây là khác biệt lớn nhất so với phương án B.

```mermaid
flowchart LR
    subgraph L["Leader"]
        C["Lệnh"] --> D["decide: logic miền"]
        D --> PB["Batch: preconditions + put/delete + outbox"]
    end
    PB -->|"Raft log"| F1
    PB -->|"Raft log"| F2
    subgraph F1["Follower 1"]
        A1["So precondition, ghi byte"]
    end
    subgraph F2["Follower 2"]
        A2["So precondition, ghi byte"]
    end
```

| Nhân bản lệnh hoặc event (follower chạy lại logic) | Nhân bản state-delta (BPMP) |
|---|---|
| Entry nhỏ | Entry lớn hơn: mang giá trị đã mã hoá |
| Follower phải có đúng version logic để áp cho ra cùng state | Follower **không chạy logic miền**: chỉ kiểm precondition rồi put/delete |
| Nâng cấp cuốn chiếu phải giữ nhiều version applier | Hai version binary chung cụm không thể diễn giải lệch nhau |
| Bug logic làm các replica phân kỳ âm thầm | Bug logic cho ra cùng một kết quả sai trên mọi replica: phát hiện được, sửa bằng event bù |

Precondition (kỳ vọng "khóa chưa tồn tại" hoặc "giá trị có digest X") biến mỗi batch thành một phép CAS: leader cũ còn ghi, hay một đường ghi khác đã đổi version của instance, thì apply từ chối **trên mọi node như nhau**.

Cái giá là byte nhân bản mỗi bước lớn hơn. Số đo ban đầu cho thấy 15,6 KiB trên dây cho 3,4 KiB state khi entry còn là JSON 📐; đã chuyển sang codec nhị phân, và còn hai mục giảm tiếp (bỏ nhân bản snapshot instance, dedup và chỉ mục TTL) chưa làm 🎯.

## 6. Lấy gì và không lấy gì từ engine log-stream

| Cơ chế | Quyết định | Lý do |
|---|---|---|
| Một luồng xử lý mỗi partition | **Lấy** | Bỏ khoá và CAS trên đường nóng; CAS ở apply giữ làm lưới an toàn |
| Xử lý xong đọc lệnh kế ngay, phản hồi chỉ khi đã commit, độ sâu có trần | **Lấy** | Hai lệnh liên tiếp của một instance chồng được trong một vòng Raft |
| State store không fsync, độ bền ở log | **Lấy một phần** | BPMP có 31 column family nên **giữ WAL** để checkpoint nhất quán giữa các family; chỉ bỏ fsync từng entry |
| Xử lý theo lô có trần | **Lấy** | Trần theo số lệnh và byte |
| Follower chạy lại logic qua applier theo version | **Không lấy** | State-delta tránh được |
| Đổi leader phải đóng DB và recover từ snapshot ◇ | **Không lấy** | Suy đoán của BPMP chỉ ở RAM |

## 7. Vì sao từng công nghệ

| Công nghệ | Lý do chọn | Đánh đổi phải quản |
|---|---|---|
| Rust cho lõi | Không GC trong vòng apply và vòng actor; type-state ép bất biến "không tác dụng phụ trước commit" ở compile time; `unsafe` bị cấm toàn workspace | Thời gian build, đường học |
| OpenRaft | Thư viện Raft thuần Rust, tách storage/network thành trait; 0.10 cho I/O log không chặn và gộp client write | Mọi lỗi storage là fail-stop; nâng 0.9 → 0.10 phải cold restart |
| RocksDB cho state | LSM hợp tải ghi nhiều; batch nguyên tử xuyên column family; checkpoint bằng hard link | Compaction, write stall, ngân sách bộ nhớ ([[BPMP-Platform/06-Vi-Sao-RocksDB]]) |
| Journal riêng cho Raft log | Log là tệp nối đuôi; LSM ghi mỗi byte ít nhất 3 lần và purge để lại tombstone | Tự bảo trì định dạng tệp và khôi phục đuôi rách |
| Go cho dịch vụ miền | Dịch vụ mạng + SQL, triển khai đơn giản | Không dùng cho phần cần tất định |
| PostgreSQL | Giao dịch, RLS, index giàu cho read model | Ngân sách connection, kế hoạch truy vấn theo tenant |
| Kafka | Luồng bền cho projection và tích hợp | Không được làm nguồn sự thật; phải quản lag và ACL |
| Wasmtime | Chạy tác vụ cục bộ trong sandbox có fuel và trần bộ nhớ | Theo dõi CVE, ghim bản LTS |
| Protobuf + kiểm tra breaking | Hợp đồng bền giữa Rust và Go | Kỷ luật không tái dùng số trường |

## 8. Vì sao **không** làm một số việc

- **Không viết lại engine hay đổi sang nhân bản event:** phần khó (lõi, compiler, state machine so precondition) đã đúng; vấn đề từng nằm ở lớp runtime và đã được sửa tại chỗ.
- **Không đổi RocksDB sang engine lưu trữ khác:** vấn đề hiệu năng từng gặp đến từ cấu hình và từ việc để Raft log chung instance, không từ LSM.
- **Không thread-per-core, không io_uring:** thư viện Raft chạy trên Tokio; lợi ích chưa được đo.
- **Không bật nhiều nhóm Raft trước khi một nhóm ổn:** nhiều nhóm nhân mọi lỗi lên.
- **Không đặt mục tiêu "nhanh hơn N lần" trước khi có số nền.**

## 9. "Tốt hơn" nghĩa là gì

| Chỉ số | Vì sao có thể hơn | Trạng thái |
|---|---|---|
| An toàn khi nâng cấp cuốn chiếu | Follower không chạy logic | Lợi thế cấu trúc ✅ |
| Bảo mật theo bước | WIR ký, phân quyền nhúng, audit nguyên tử, sandbox Wasm | Lợi thế cấu trúc ✅ |
| Thời gian phục vụ lại sau đổi leader | Suy đoán ở RAM, không recover DB | 1,2–1,3 s với election timeout 300–600 ms 📐 |
| p99 độ trễ lệnh | Không GC pause | Chưa so cùng đơn vị ◇ |
| RSS mỗi partition | Không JVM | 308 MiB đỉnh cho tiến trình thử chạy 3 node 📐 |
| Byte nhân bản mỗi bước | Sau codec nhị phân | Còn hai mục giảm chưa làm 🎯 |

Engine log-stream trưởng thành vẫn hơn ở: hệ sinh thái, công cụ vận hành, connector, số năm chạy production, và phân phối lệnh liên partition hoàn chỉnh.

## 10. Chi phí thật của lựa chọn này

1. Một đội phải hiểu đồng thời compiler, đồng thuận, LSM và mật mã.
2. Mỗi thay đổi độ bền cần một ADR, số đo trước/sau và test crash.
3. Độ phủ chuẩn BPMN/DMN/CMMN hẹp hơn sản phẩm thương mại, và fail-closed.
4. Thông lượng ghi bị chặn bởi một leader cho tới khi có nhiều partition.

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Có Raft và RocksDB là lợi thế" | Engine log-stream cũng dùng cả hai. Lợi thế nằm ở *cái gì* được nhân bản và *ai* chạy logic |
| "Rust làm nó nhanh" | Phần lớn thời gian một lệnh là vòng Raft và đĩa. Rust giúp ở p99, RSS và ép bất biến lúc biên dịch |
| "State-delta thì follower vô dụng" | Follower vẫn kiểm precondition; đó là lớp chặn leader cũ |

## Tự kiểm tra

1. Nêu một lỗi mà nhân bản lệnh có thể gây phân kỳ replica còn nhân bản state-delta thì không.
2. Vì sao BPMP giữ WAL của state trong khi engine tham chiếu tắt WAL?
3. Chỉ số nào trong mục 9 là lợi thế cấu trúc, chỉ số nào còn phải đo?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Giữ repo, giữ state-delta có CAS, ba ý lấy từ engine tham chiếu | `docs/engine/ENGINE-RESCAN-AND-DIRECTION.md` §1, §4 |
| Điều kiện an toàn để tắt WAL (một column family) | `docs/adr/ADR-016` §1 |
| Danh sách "không nên làm" | `ENGINE-RESCAN-AND-DIRECTION.md` §12 |
| Bảng "tốt hơn nghĩa là gì" | `ENGINE-RESCAN-AND-DIRECTION.md` §9 |
| Hệ số phình 4,6 lần khi còn JSON, thời gian đổi leader | `docs/perf/baseline.md` mục Findings |
| Lý do không dùng engine chính sách bên thứ ba | `docs/adr/ADR-014` §2.1 |
