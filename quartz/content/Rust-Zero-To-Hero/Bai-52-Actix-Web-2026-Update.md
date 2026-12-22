---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, actix-web, http, streaming, runtime, production]
source_checked: 2026-07-24
---

# Bài 52 — Actix Web 2026 Update

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Kiểm chứng trên **actix-web 4.24.2** (bản mới nhất theo `cargo search`), actix-http **3.23.3**, actix-rt 2.16.1, actix-server 2.11.0, actix-router 0.5.9, actix-web-codegen 4.7.0, rustc 1.97.0 (Edition 2024). Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `Cargo.toml`/source của crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | "`actix-http` 3.12.x" | Ecosystem HTTP đã cập nhật `actix-http` 3.12.x | **Lỗi thời.** Lockfile thực tế (actix-web 4.24.2) kéo `actix-http` **3.23.3**. Dòng chữ "dòng 4.x" của actix-web vẫn đúng. | `[chạy]` |
| 2 | "yêu cầu stable Rust mới hơn" / MSRV | Chung chung | Cụ thể: `actix-web 4.24.2` khai báo `rust-version = "1.89"`; `actix-http` cùng dải cũng `1.89`. Nặng hơn MSRV axum 0.8.9 (1.80). Build thành công trên rustc 1.97.0. | `[nguồn]` `[chạy]` |
| 3 | "Extractor limits" | Liệt kê, không có số | `web::Json` có giới hạn mặc định **2 MiB** (`DEFAULT_LIMIT = 2_097_152`): body JSON ≈3 MB → **413 Payload Too Large**. `web::PayloadConfig::new(1024)` áp cho extractor `web::Bytes`: 4096 B → **413**, 512 B → 200 trả `512`. | `[chạy]` `[nguồn]` |
| 4 | JSON validation | (bài chỉ nêu "JSON validation") | `web::Json<P>` với body `{"a":1} xyz` → **400 Bad Request**; body hợp lệ → 200. Hành vi này cùng kết quả với axum 0.8.9 (Bài 51), nhưng chưa so sánh thông điệp lỗi. | `[chạy]` |
| 5 | §Shared state — `web::Data<T>` | State immutable share bằng `web::Data<T>`; state mutable cần primitive phù hợp | Đã chạy: `app_data(cnt.clone())` trong factory, `AtomicU64::fetch_add` — sau 3 request trước, request thứ 4 trả `cfg 3` (một bộ đếm dùng chung). Lưu ý: nếu tạo `web::Data::new(...)` **bên trong** closure factory thì mỗi worker có bản riêng — bản đã chạy tạo `Data` **ngoài** closure rồi `clone()`. Chỉ chạy với 1 worker, nên chưa quan sát được khác biệt giữa các worker. | `[chạy]` · `[chưa chạy]` |
| 6 | Gap "Block worker bằng synchronous I/O" | Cảnh báo | Tái hiện: 1 worker, handler `std::thread::sleep(300ms)`. Request `/fast` gửi sau 30 ms mất **≈271 ms** mới có phản hồi (chờ handler chặn xong), tổng ≈302 ms. Với nhiều worker, request khác vào worker rảnh nên ít thấy hơn; sửa bằng `web::block(...)` hoặc `tokio::task::spawn_blocking`. | `[chạy]` |
| 7 | "Streaming body và backpressure" | Chủ đề cần nắm | `HttpResponse::Ok().streaming(stream)` trả `transfer-encoding: chunked`, body `chunk0;chunk1;chunk2;`. Phần backpressure khi client chậm **chưa** đo. | `[chạy]` · `[chưa chạy]` |
| 8 | "Graceful shutdown" | Chủ đề cần nắm | `ServerHandle::stop(true).await` trên server rảnh hoàn tất trong ≈663 µs. Chưa thử dừng khi còn request đang chạy, nên chưa kiểm chứng `shutdown_timeout`. | `[chạy]` · `[chưa chạy]` |
| 9 | "Experimental route introspection không nên trở thành contract production" | Chỉ cảnh báo | Có thật: feature `experimental-introspection` (kéo `serde/derive`) trong `Cargo.toml` của actix-web 4.24.2, module `introspection.rs`. Mặc định **không** bật. | `[nguồn]` |
| 10 | "Rustls/OpenSSL selection" | Chủ đề | Feature `openssl` có trong `Cargo.toml`; không chạy TLS thật trong lần này. | `[nguồn]` · `[chưa chạy]` |
| 11 | Lab Axum vs Actix (p99, allocation, client chậm) | Bài tập | Không chạy benchmark so sánh, vì 2 core, chung máy với client — số liệu sẽ không đại diện. Chỉ so sánh hành vi chức năng (giới hạn, JSON lỗi). | `[chưa chạy]` |
| 12 | Liên kết `Bai-25-ActixWeb` | Trỏ bài khóa học | Đã xác nhận tệp `Bai-25-ActixWeb` tồn tại trong thư mục series (Wave 4 đã patch bài này). | `[nguồn]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (actix-web 4.24.2 + reqwest 0.13 + rustc 1.97.0):** JSON hợp lệ/ký tự thừa/3 MB; `PayloadConfig`; `web::Data` + atomic; worker bị chặn bởi `thread::sleep`; streaming chunked; `ServerHandle::stop(true)`.
> **Đối chiếu nguồn:** `Cargo.toml` và source `json.rs`/`payload.rs` của actix-web 4.24.2, `Cargo.lock` của dự án thử.
> **Không chạy:** benchmark p99/allocation, backpressure với client chậm, TLS, graceful stop khi còn request đang chạy, nhiều worker.


## Axum và Actix khác ở đâu?

```mermaid
flowchart TD
    A["Axum"] --> AS["Tower Service ecosystem"]
    A --> AT["Tokio-first composition"]
    W["Actix Web"] --> WF["Framework-integrated app/service model"]
    W --> WP["Mature HTTP features and workers"]
```

Actix Web vẫn ở dòng 4.x; ecosystem HTTP đã cập nhật `actix-http` 3.12.x và yêu cầu stable Rust mới hơn. Không cần migrate chỉ vì version, nhưng cần audit MSRV và dependency graph.

## Nội dung cần nắm

- Worker lifecycle và app factory.
- `web::Data` ownership.
- Extractor limits.
- Streaming body và backpressure.
- Rustls/OpenSSL selection.
- Graceful shutdown.
- Experimental route introspection không nên trở thành contract production.

## Shared state

State immutable/config nên share bằng `web::Data<T>`. State mutable phải có concurrency primitive phù hợp. Không mặc định bọc mọi thứ bằng `Mutex`.

## Lab

Triển khai cùng endpoint bằng Axum và Actix:

- JSON validation.
- PostgreSQL pool.
- Timeout.
- Streaming download.
- Graceful shutdown.

So sánh ergonomics, allocation, p99 và behavior khi client chậm.

## Gap cần tránh

- Đánh giá framework chỉ bằng raw throughput.
- Block worker bằng synchronous I/O.
- Shared mutable state quá rộng.
- Không đặt body/stream limit.
- Trộn runtime assumptions của tutorial cũ với Tokio hiện tại.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-25-ActixWeb|Actix Web course]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Axum 0.8.9]]
- [[Rust-Zero-To-Hero/Performance-Pitfalls-Rust|Performance Pitfalls]]

## Nguồn

- [Actix Web repository](https://github.com/actix/actix-web)



> [!check] Đính chính nhãn (22/12/2026, lượt rà soát cuối)
> Bảng "Đính chính" ở đầu bài, **hàng 5** (nếu `Data::new(...)` được tạo **bên trong** closure factory của `HttpServer::new` thì "mỗi worker có bản riêng") **chưa được chạy** — nhãn đúng là **`[mô hình]`**. Hành vi này theo thiết kế của `HttpServer` (factory được gọi một lần cho mỗi worker) nhưng bài chưa đếm số lần khởi tạo bằng code. Muốn chia sẻ một trạng thái duy nhất giữa các worker: tạo `Data::new(...)` **bên ngoài** factory rồi `.clone()` vào `app_data` (như Bài 25 §25.5).
