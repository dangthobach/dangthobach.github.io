---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, tonic, grpc, http2, flow-control, production]
source_checked: 2026-07-24
---

# Bài 54 — Tonic 0.14 Production gRPC

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Kiểm chứng trên **tonic 0.14.11** (15/12/2026, `rust-version = 1.88`, vẫn là bản mới nhất), tonic-prost 0.14.11, tonic-health 0.14.11, prost 0.14, tokio 1.55.0, rustc 1.97.0 (Edition 2024). `tonic-reflection` và `tonic-web` cũng ở 0.14.11. Repository nay là `grpc/grpc-rust` (link changelog trong crate). Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `CHANGELOG.md`/`Cargo.toml` của crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §Deadline propagation — sơ đồ `ServiceB-->>Client: DeadlineExceeded` | Hết hạn → `DeadlineExceeded` | **Với tonic 0.14.11, deadline hết hạn trả `Code::Cancelled`, message `"Timeout expired"`**, không phải `DeadlineExceeded`. Đo bằng ba cách: `Request::set_timeout(200ms)`, tự đặt header `grpc-timeout: 200m`, và `Endpoint::timeout(200ms)` — cả ba đều ra `Cancelled`/`Timeout expired` sau ≈201–202 ms (handler ngủ 1000 ms). Code `DeadlineExceeded` có trong `status.rs` và được dùng cho `ErrorKind::TimedOut`, nhưng không phải đường hết hạn deadline này. Client/dashboard/retry policy nào đang chờ `DeadlineExceeded` sẽ **không khớp**; nếu cần ngữ nghĩa chuẩn, đặt deadline tự quản trong handler và trả `Status::deadline_exceeded(..)` tường minh. | `[chạy]` `[nguồn]` |
| 2 | "Deadline → cancellation" | Server dừng công việc không còn giá trị | Đúng và đo được: với deadline 200 ms, future của handler **bị drop** (bộ đếm Drop-guard +1, `finished = 0`); client `abort()` future đang chờ cũng khiến handler bị drop. Tức là code dưới `.await` được hủy tại điểm await — mọi side-effect đã chạy trước điểm đó **không** được hoàn tác (xem Bài 50, 53). | `[chạy]` |
| 3 | "Không giới hạn message size" (Gap) | Cảnh báo | Số cụ thể: `UpServer::new(svc).max_decoding_message_size(1 MiB)`; gửi `Echo` 2 MiB → lỗi **`OutOfRange`**, message "decoded message length too large: found 2097157 bytes, the limit is: 1048576 bytes"; 512 KiB → OK. Lab upload "1 MB message limit": message 2 MiB trong client-stream → `OutOfRange`, trong khi 3 message × 300 KiB (tổng 900 KiB, vượt giới hạn **tổng** nhưng không vượt giới hạn **theo message**) → `Ok(921600)`. Giới hạn là *theo từng message*, không phải tổng stream. 0.14.11 còn bổ sung tài liệu về max en/decoding size. | `[chạy]` `[nguồn]` |
| 4 | Lab upload stream | Checksum incremental, cancellation khi client ngắt | Server cộng dồn từng chunk khi nhận (không gom `Vec`): tổng đúng 921600. Khi client `abort` giữa chừng, server chỉ ghi nhận số chunk đã tới (1) và vòng `message().await` kết thúc. Chưa viết checksum thật (CRC/SHA) và chưa gắn tracing span. | `[chạy]` · `[chưa chạy]` |
| 5 | "Health và reflection" | Nội dung cần nắm | `tonic-health` 0.14.11: `health_reporter()` + `set_serving::<UpServer<_>>()` → `Check("up.Up")` trả `Serving`. Reflection (`tonic-reflection`) chưa chạy. | `[chạy]` · `[chưa chạy]` |
| 6 | Cách build proto | (bài không nêu) | Từ tonic 0.14 codegen nằm ở `tonic-prost-build` (+ `tonic-prost`) và `tonic::include_proto!`; cần `protoc`. Môi trường không có `protoc` → dùng crate `protoc-bin-vendored` đặt biến `PROTOC` trong `build.rs`. Build thành công. | `[chạy]` |
| 7 | §Governance (khối "Cập nhật 26/07/2026") | Repo chuyển sang `grpc/grpc-rust`; nhánh 0.14.x ổn định | Phù hợp: `CHANGELOG.md` của tonic 0.14.11 dẫn link `github.com/grpc/grpc-rust` và có release 0.14.10 (09/12/2026), 0.14.11 (15/12/2026) — nhánh 0.14 vẫn nhận bản vá. Có crate **`grpc` 0.9.0** (mô tả "The official Rust implementation of gRPC", `rust-version = 1.88`, feature mặc định `dns`, runtime tokio, `tls-rustls`) cùng repo `grpc/grpc-rust`; chưa chạy thử API của crate này nên chưa xác nhận nó là "crate `grpc` mới" mà khối cập nhật nhắc tới. | `[nguồn]` · `[chưa chạy]` |
| 8 | 0.14.10 | (bài không nêu) | Bản vá 0.14.10: "đừng kết thúc request bị hủy bằng END_STREAM"; kiểm tra unary request stream chỉ có một message và EOS; nâng hyper lên 1.13.1. Nếu hệ thống còn ghim 0.14.≤9 thì chưa có các sửa này. | `[nguồn]` |
| 9 | "Retry streaming call", "keepalive quá aggressive", HTTP/2 flow control, TLS rustls, gRPC-Web, xDS | Nội dung/Gap | Không chạy trong lần này (cần môi trường mạng/TLS và đo flow control). | `[chưa chạy]` |
| 10 | Liên kết `concepts/grpc-protobuf-deep-dive`, `Bai-28-Tonic-GRPC` | Trỏ ghi chú/bài | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (tonic 0.14.11 + tonic-health + rustc 1.97.0):** deadline (3 cách) và việc handler bị drop; client abort; giới hạn decode 1 MiB (unary và client-stream); upload stream 3 × 300 KiB; client ngắt giữa chừng; health check.
> **Đối chiếu nguồn:** `CHANGELOG.md` và `Cargo.toml` của tonic 0.14.11; `cargo info grpc`.
> **Không chạy:** TLS, reflection, gRPC-Web, keepalive, flow control, retry, tracing span, API của crate `grpc` 0.9.0.


## Stack

```mermaid
flowchart LR
    P["Protobuf contract"] --> T["Tonic service"]
    T --> H2["HTTP/2 via Hyper"]
    H2 --> TK["Tokio I/O"]
    TW["Tower middleware"] --> T
```

## Nội dung trọng tâm

- Unary, client/server/bidirectional streaming.
- Deadline → cancellation.
- HTTP/2 connection/stream flow control.
- TLS với rustls.
- Health và reflection.
- gRPC-Web.
- Load balancing/xDS chỉ dùng khi operational model đủ trưởng thành.

## Deadline propagation

Server phải đọc deadline từ request, tạo budget cho DB/downstream và dừng công việc không còn giá trị.

```mermaid
sequenceDiagram
    Client->>ServiceA: deadline 2s
    ServiceA->>ServiceB: remaining 1.5s
    ServiceB->>DB: remaining 900ms
    DB-->>ServiceB: timeout
    ServiceB-->>Client: DeadlineExceeded
```

## Streaming backpressure

Không đọc toàn bộ stream vào `Vec`. Xử lý incrementally, dùng bounded channel và xác định behavior khi peer chậm hoặc disconnect.

## Gap cần tránh

- Retry streaming call như unary idempotent call.
- Không giới hạn message size.
- Cho internal error đi thẳng vào `Status`.
- Bật keepalive quá aggressive.
- Coi Protobuf field number có thể tái sử dụng.

## Lab

Xây upload stream:

- 1 MB message limit.
- Checksum incremental.
- Cancellation khi client ngắt.
- Deadline.
- Trace span mỗi RPC, không span mỗi byte chunk.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-28-Tonic-GRPC|Tonic gRPC]]
- [[concepts/grpc-protobuf-deep-dive|gRPC và Protobuf]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Axum/Tower stack]]

## Nguồn

- [Tonic repository](https://github.com/hyperium/tonic)


## Cập nhật 26/07/2026 — thay đổi governance quan trọng

**Tonic đã gia nhập chính thức dự án gRPC thuộc CNCF.** Repository đang chuyển từ `hyperium/tonic` sang `grpc/grpc-rust`. Ý nghĩa thực tế cho PDMS:

- Nhánh `master` hiện **không nhận feature mới** — chỉ nhận bug fix — vì đội ngũ đang chuẩn bị một crate `grpc` hoàn toàn mới (thiết kế lại API để kiểm soát allocation tốt hơn, upstream chính thức bởi Google/gRPC team).
- **Bản ổn định để dùng ngay bây giờ vẫn là nhánh `0.14.x`** — đúng như bài đã ghi, không cần đổi gì trong code hiện tại.
- Các link cũ tới `github.com/hyperium/tonic` (issue, commit) vẫn hoạt động bình thường sau khi chuyển tổ chức.
- **Cần theo dõi dài hạn:** đây là tín hiệu roadmap, không phải thay đổi cần hành động ngay — nhưng nếu PDMS còn dùng Tonic 2-3 năm nữa, nên dành thời gian đọc thông báo migration sang crate `grpc` mới khi nó ổn định, thay vì tiếp tục đầu tư sâu vào API 0.14.x cũ.

*Nguồn: grpc.io/blog/grpc-welcomes-tonic, luciofranco.com/blog/tonic-joins-grpc — truy cập 26/07/2026.*
