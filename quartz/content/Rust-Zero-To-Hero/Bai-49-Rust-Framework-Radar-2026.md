---
type: moc
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, frameworks, technology-update, roadmap, production, moc]
source_checked: 2026-07-24
---

# Bài 49 — Rust Framework Radar 2026

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Bài này là MOC chốt ngày **24/07/2026** (Rust 1.97, Tokio 1.52, Hyper 1.9). Baseline series hiện là **Rust 1.100.1** — xem [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]. Bảng dưới đối chiếu các phiên bản trong sơ đồ với registry crates.io ngày 22/12/2026 (qua `cargo search`/`cargo fetch`). Nội dung gốc bên dưới được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật (đọc registry bằng cargo) · `[nguồn]` lấy từ tài liệu chính thức · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | Sơ đồ — Hyper | "Hyper 1.9" | **Lỗi thời.** Bản mới nhất: **hyper 1.13.1**. | `[chạy]` |
| 2 | Sơ đồ — Tokio | "Tokio 1.52" | **Lỗi thời.** Bản mới nhất: **tokio 1.55.0** (`rust-version = 1.85`). | `[chạy]` |
| 3 | Sơ đồ — Axum | "Axum 0.8" | Đúng dòng 0.8; bản mới nhất **0.8.9** (`rust-version = 1.80`). | `[chạy]` |
| 4 | Sơ đồ — Actix Web | "Actix Web 4" | Đúng dòng 4; bản mới nhất **actix-web 4.24.2** (chạy trên **actix-rt 2.16.1**, runtime một-thread dựa trên Tokio). | `[chạy]` |
| 5 | Sơ đồ — Tonic và mũi tên `Axum → Tonic` | "Tonic 0.14", Tonic đặt trên Axum | Đúng dòng 0.14; bản mới nhất **tonic 0.14.11** (`rust-version = 1.88`). Về phụ thuộc thật: tonic phụ thuộc **trực tiếp** vào `hyper` (1.13.1), `tokio` (tùy chọn), `tower` (tùy chọn), `h2` (tùy chọn); `axum 0.8` chỉ là phụ thuộc **tùy chọn** (dùng cho router) chứ không phải nền bắt buộc. Nên đọc mũi tên là "có thể ghép cùng Axum", không phải "Tonic xây trên Axum". | `[chạy]` |
| 6 | Sơ đồ — "SQLx / Diesel" (và tên Bài 53 "SQLx 0.8, Diesel 2.3") | Phiên bản trong tên bài | **Lỗi thời.** Bản mới nhất: **sqlx 0.9.1**, **diesel 2.4.1**. | `[chạy]` |
| 7 | Sơ đồ — "Leptos / Dioxus fullstack" (và tên Bài 55/56) | Leptos 0.8, Dioxus 0.7 → 0.8 | Bản ổn định: **leptos 0.8.23**, **dioxus 0.7.10**. Registry hiện có thêm bản tiền phát hành: leptos **0.9.0-rc2**, dioxus **0.8.0-alpha.4** — chưa nên coi là baseline production. | `[chạy]` |
| 8 | Sơ đồ — Rust | "Rust 1.97" | Baseline hiện là **1.100.1** (Bài 61); nhiều crate trong stack có MSRV (tokio 1.85, tonic 1.88) cao hơn MSRV axum 0.8.9 (1.80), nên MSRV dự án thực tế do crate cao nhất quyết định. | `[chạy]` |
| 9 | Capstone: "Miri/Loom" | Dùng Miri/Loom cho concurrency quan trọng | Hai công cụ có nguồn gốc khác nhau: **Loom** là crate (`loom 0.7.3`, kiểm thử hoán vị lịch thread) còn **Miri** là component của rustup chạy trên nightly (`rustup +nightly component add miri`). Crate tên `miri` trên crates.io chỉ là gói giữ chỗ (`0.0.0`), không phải công cụ. | `[chạy]` `[nguồn]` |
| 10 | Capstone: "Kafka" | Axum + SQLx + Tonic + Kafka | `rdkafka` mới nhất: **0.40.0** (đóng gói `librdkafka`; build cần toolchain C). Chưa dựng capstone. | `[chạy]` (phiên bản) · `[chưa chạy]` (capstone) |
| 11 | Mục "Cách học", "Gap cần tránh" | Câu hỏi 5 điểm; cảnh báo deadlock/unbounded channel/retry storm | Nội dung phương pháp, không có số liệu. Riêng cảnh báo `unbounded channel` được minh họa ở Bài 45 (hàng đợi mpsc không giới hạn, `[mô hình]`). | `[chưa chạy]` |
| 12 | Liên kết Bài 50–56 | Bảng "Learning track" | Cả 7 file tồn tại trong vault với đúng stem trong bảng (đã đối chiếu danh sách thư mục). Tên bài vẫn mang phiên bản cũ (Tokio 1.52, SQLx 0.8, Diesel 2.3…) — xem các dòng 2, 6, 7. | `[chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy:** `cargo search`/`cargo fetch` ngày 22/12/2026 cho hyper, tokio, axum, actix-web/actix-rt, tonic (đọc `Cargo.toml` để xem phụ thuộc và MSRV), sqlx, diesel, leptos, dioxus, rdkafka, loom; đối chiếu danh sách file vault.
> **Không chạy:** capstone (Axum + SQLx + Tonic + Kafka), Miri/Loom trên mã thật.


## Bản đồ stack

```mermaid
flowchart TD
    R["Rust 1.97"] --> T["Tokio 1.52"]
    T --> H["Hyper 1.9"]
    H --> A["Axum 0.8"]
    T --> AW["Actix Web 4"]
    A --> G["Tonic 0.14"]
    A --> F["Leptos / Dioxus fullstack"]
    T --> D["SQLx / Diesel"]
```

## Learning track

| Layer | Bài |
|---|---|
| Runtime | [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update]] |
| HTTP | [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update]] |
| Alternative server | [[Rust-Zero-To-Hero/Bai-52-Actix-Web-2026-Update]] |
| Database | [[Rust-Zero-To-Hero/Bai-53-SQLx-0.8-Diesel-2.3-Update]] |
| gRPC | [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC]] |
| Fullstack | [[Rust-Zero-To-Hero/Bai-55-Leptos-0.8-Migration]], [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist]] |

## Cách học

Mỗi framework được nhìn qua:

1. Abstraction nằm trên crate nào.
2. Resource nào được sở hữu bởi runtime.
3. Future có cancellation-safe không.
4. Backpressure nằm ở đâu.
5. MSRV và feature flags ảnh hưởng build thế nào.

> [!warning] Gap cần tránh
> `async` và memory safety không tự động tạo ra service đúng. Deadlock logic, unbounded channel, retry storm và cancellation làm mất protocol state vẫn có thể xảy ra.

## Capstone

Service Rust gồm Axum + SQLx + Tonic + Kafka, có:

- Bounded concurrency.
- Graceful shutdown.
- Trace propagation.
- Timeout budget.
- Load/fault test.
- Miri/Loom cho phần concurrency quan trọng.

## Nguồn

- [Tokio](https://github.com/tokio-rs/tokio/releases)
- [Axum](https://github.com/tokio-rs/axum/releases)
- [Actix Web](https://github.com/actix/actix-web)
- [SQLx](https://github.com/launchbadge/sqlx)

