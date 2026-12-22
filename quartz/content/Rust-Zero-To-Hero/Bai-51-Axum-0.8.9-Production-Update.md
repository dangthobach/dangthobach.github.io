---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, axum, axum-0-8, tower, sse, websocket, production]
source_checked: 2026-07-24
---

# Bài 51 — Axum 0.8.9 Production Update

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Kiểm chứng trên **axum 0.8.9** (vẫn là bản mới nhất theo `cargo search` 22/12/2026), axum-core 0.5.6, tower-http 0.7.1, tokio 1.55.0, rustc 1.97.0 (Edition 2024). Lưu ý bài viết ghi "Tokio 1.52" ở phần liên kết — bản hiện tại là tokio 1.55.0 (xem Bài 50). Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `CHANGELOG.md` của crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | "Update đáng chú ý" — JSON trailing content | "JSON có trailing content bị reject" | Đúng. Mục này thuộc **0.8.5** (không phải 0.8.9). Chạy: body `{"a":1} xyz` → **400 Bad Request**; `{"a":1}` → 200. | `[chạy]` `[nguồn]` |
| 2 | Multipart optional / SSE binary / `FusedStream` / Redirect | Liệt kê như "update của 0.8.9" | Cả bốn mục đều **thuộc 0.8.5**: `OptionalFromRequest for Multipart`, SSE ghi dữ liệu nhị phân tùy ý, `impl FusedStream for WebSocket`, `Redirect` không panic khi location không hợp lệ. Các mục **riêng của 0.8.9**: `WebSocketUpgrade::{requested_protocols, set_selected_protocol}`, MSRV 1.80, sửa "connect endpoint" trong `MethodRouter`, thông báo lỗi cụ thể khi vượt body limit của multipart. 0.8.6 phát hành không thay đổi (sửa docs.rs), 0.8.7 nới `Send`/`Sync` cho `RouterAsService`/`RouterIntoService`, 0.8.8 chỉ sửa docs. | `[nguồn]` |
| 3 | Redirect không hợp lệ | "response thành lỗi" | Chạy `Redirect::to("/bad\nheader")` → server **không panic**, trả **500 Internal Server Error** (đúng như changelog 0.8.5 ghi "HTTP 500, giống `Json` khi serialize lỗi"). | `[chạy]` |
| 4 | MSRV | "Axum repository công bố MSRV 1.80" | Đúng với 0.8.9 (nâng từ 1.78 ở 0.8.5 lên 1.80 ở 0.8.9). Build thành công trên rustc 1.97.0. Lưu ý: tokio 1.54+ yêu cầu 1.85 và tonic 0.14.x yêu cầu 1.88, nên MSRV *thực tế của stack* là cao hơn MSRV của riêng axum. | `[nguồn]` `[chạy]` |
| 5 | §Middleware order — sơ đồ `Trace → Body limit → Timeout → Auth → Handler` | Sơ đồ nói layer đứng đầu chạy trước; "viết test cho thứ tự" | Đã viết test đúng như bài khuyên. Với `.layer(A).layer(B).layer(C)` log là `C.in, B.in, A.in, A.out, B.out, C.out`: **layer thêm sau cùng là lớp ngoài cùng** (chạy trước). Muốn sơ đồ của bài, phải gọi `.layer()` theo thứ tự ngược: Auth trước, rồi Timeout, Body limit, Trace sau cùng — hoặc gộp bằng `tower::ServiceBuilder` (liệt kê từ ngoài vào trong). | `[chạy]` |
| 6 | Timeout | (bài chỉ nêu sơ đồ) | `tower_http::timeout::TimeoutLayer::with_status_code(StatusCode::REQUEST_TIMEOUT, 200ms)`: handler ngủ 500 ms → **408** sau ≈202 ms. Với tower-http 0.7.1 cần dùng `with_status_code` (hàm cũ `TimeoutLayer::new` không còn là cách khuyến nghị). | `[chạy]` |
| 7 | Body limit | "Validate syntax và size" | `RequestBodyLimitLayer::new(1024)`: body 4096 B → **413 Payload Too Large**; 512 B → 200. Mặc định axum còn có `DefaultBodyLimit` 2 MB cho extractor đọc body; hai lớp giới hạn này độc lập. | `[chạy]` `[nguồn]` |
| 8 | SSE | "hỗ trợ arbitrary binary data" | Endpoint SSE trả `200` với `content-type: text/event-stream`. Phần ghi nhị phân (0.8.5) chưa chạy riêng. | `[chạy]` · `[chưa chạy]` |
| 9 | "SSE/WebSocket lab" và danh sách (heartbeat, slow-consumer, graceful shutdown) | Danh sách yêu cầu | Chưa chạy lab WebSocket đầy đủ (heartbeat, slow-consumer policy, shutdown) trong bản patch này; bounded channel và cancellation đã kiểm chứng ở Bài 50. | `[chưa chạy]` |
| 10 | Liên kết cuối — `Tokio 1.52` | Trỏ Bài 50 | Liên kết còn đúng (tồn tại `Bai-50-Tokio-1.52-Runtime-Update`), nhưng nội dung nay cần đọc kèm đính chính phiên bản tokio 1.55.0. | `[nguồn]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (axum 0.8.9 + tower-http 0.7.1 + tokio 1.55.0 + rustc 1.97.0):** thứ tự 3 middleware `from_fn`; JSON với ký tự thừa; `TimeoutLayer`; `RequestBodyLimitLayer`; `Redirect` location sai; SSE trả `text/event-stream`.
> **Đối chiếu nguồn:** `CHANGELOG.md` của axum 0.8.9 (các mục 0.8.5–0.8.9).
> **Không chạy:** WebSocket slow-consumer/heartbeat, SSE nhị phân, multipart optional extraction, graceful shutdown dưới tải.


## Stack thực sự

```mermaid
flowchart LR
    T["Tokio runtime"] --> H["Hyper HTTP"]
    H --> A["Axum routing + extractors"]
    TW["Tower Service/Layer"] --> A
    A --> APP["Application handlers"]
```

Axum không sở hữu middleware model riêng; `tower::Service` là abstraction cốt lõi. Vì vậy cần hiểu load, readiness, timeout và backpressure ở Tower.

## Update đáng chú ý

- JSON có trailing content bị reject.
- Multipart hỗ trợ optional extraction tốt hơn.
- SSE hỗ trợ arbitrary binary data.
- WebSocket implements `FusedStream`.
- Invalid redirect không panic khi tạo; response thành lỗi.
- Axum repository công bố MSRV 1.80.

## Extractor boundary

Extractor nên:

- Parse transport input.
- Validate syntax và size.
- Chuyển thành application command.

Không đặt business transaction trong custom extractor.

## Middleware order

```mermaid
flowchart LR
    R["Request"] --> L["Trace"]
    L --> B["Body limit"]
    B --> T["Timeout"]
    T --> A["Auth"]
    A --> H["Handler"]
```

Layer order trong Tower dễ gây nhầm vì cách wrap service. Viết test cho thứ tự thay vì chỉ nhìn code.

## SSE/WebSocket lab

- Bounded outbound channel.
- Heartbeat.
- Client disconnect cancellation.
- Slow-consumer policy.
- Graceful server shutdown.

> [!danger] Gap cần tránh
> Không gửi vào unbounded channel cho mỗi WebSocket client. Một client chậm có thể giữ memory vô hạn dù server vẫn “async”.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Axum Core]]
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Middleware và Error]]
- [[Rust-Zero-To-Hero/Bai-24-Axum-Advanced|Axum Advanced]]
- [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update|Tokio 1.52]]

## Nguồn

- [Axum repository](https://github.com/tokio-rs/axum)
- [Axum releases](https://github.com/tokio-rs/axum/releases)

