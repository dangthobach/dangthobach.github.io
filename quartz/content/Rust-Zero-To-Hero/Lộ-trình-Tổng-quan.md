---
type: moc
domain: languages/rust
status: active
created: 2026-04-10
updated: 2026-04-12
tags: []
---

# Lộ trình Rust Zero to Hero cho Chuyên gia Java/Spring Boot

> [!info] Đồng bộ 22/12/2026
> Lộ trình gốc (10–12/04/2026) dừng ở Bài 23 và phần "Technology Update 2026". Thư mục hiện có **Bài 1 → 61** cùng bài mở rộng (b/c/d). Baseline: **Rust 1.100.1 / Edition 2024** ([[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]], [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]); kiểm chứng chạy thật dùng rustc 1.97.0. Báo cáo rà soát: [[_moc/RUST-SERIES-AUDIT-2026-12]]. Nội dung gốc bên dưới được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ crate/doc · `[đo]` số đo 1 lần trên máy 2 vCPU · `[chưa chạy]` chưa kiểm chứng.

## Bài chưa có link trong lộ trình gốc

**Giai đoạn 9 — Framework & hệ sinh thái production (Bài 24–35, 39)**
- [[Rust-Zero-To-Hero/Bai-24-Axum-Advanced|Bài 24: Axum Advanced]]
- [[Rust-Zero-To-Hero/Bai-25-ActixWeb|Bài 25: Actix Web]]
- [[Rust-Zero-To-Hero/Bai-26-SQLx-Advanced|Bài 26: SQLx Advanced]]
- [[Rust-Zero-To-Hero/Bai-27-Diesel|Bài 27: Diesel]]
- [[Rust-Zero-To-Hero/Bai-28-Tonic-GRPC|Bài 28: Tonic gRPC]]
- [[Rust-Zero-To-Hero/Bai-30-Validation|Bài 30: Validation]]
- [[Rust-Zero-To-Hero/Bai-31-Redis-Caching|Bài 31: Redis Caching]]
- [[Rust-Zero-To-Hero/Bai-32-Security|Bài 32: Security]]
- [[Rust-Zero-To-Hero/Bai-33-Background-Jobs|Bài 33: Background Jobs]]
- [[Rust-Zero-To-Hero/Bai-34-OpenTelemetry|Bài 34: OpenTelemetry]]
- [[Rust-Zero-To-Hero/Bai-35-Resilience|Bài 35: Resilience]]
- [[Rust-Zero-To-Hero/Bai-39-Security-Production|Bài 39: Security Production]]

**Giai đoạn 10 — Full-stack Rust (frontend/WASM, Bài 29, 36–46)**
- [[Rust-Zero-To-Hero/Bai-29-Leptos|Bài 29: Leptos]]
- [[Rust-Zero-To-Hero/Bai-36-Dioxus-Core|Bài 36: Dioxus Core]]
- [[Rust-Zero-To-Hero/Bai-37-Dioxus-Advanced|Bài 37: Dioxus Advanced]]
- [[Rust-Zero-To-Hero/Bai-38-Dioxus-Desktop-Mobile|Bài 38: Dioxus Desktop & Mobile]]
- [[Rust-Zero-To-Hero/Bai-40-Global-State|Bài 40: Global State]]
- [[Rust-Zero-To-Hero/Bai-41-Auth-SSR|Bài 41: Auth SSR]]
- [[Rust-Zero-To-Hero/Bai-42-JS-Interop|Bài 42: JS Interop]]
- [[Rust-Zero-To-Hero/Bai-43-Form-Validation|Bài 43: Form Validation]]
- [[Rust-Zero-To-Hero/Bai-44-Styling-Pipeline|Bài 44: Styling Pipeline]]
- [[Rust-Zero-To-Hero/Bai-45-Background-Caching|Bài 45: Background & Caching]]
- [[Rust-Zero-To-Hero/Bai-46-Pointer-Mental-Model|Bài 46: Pointer Mental Model]]

**Cập nhật hiện đại hóa**
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024 & Modern Rust Idioms]]
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98 → 1.100 Deep Dive]]

> [!note] Cách đọc
> Các bài đã được patch theo Wave 3–5: mỗi bài có callout "Phiên bản kiểm chứng" và bảng "Đính chính" đặt ngay dưới tiêu đề (nội dung gốc giữ nguyên bên dưới). Tên bài trong "Technology Update 2026" bên dưới giữ số phiên bản cũ (ví dụ "Tokio 1.52", "SQLx & Diesel"); phiên bản hiện hành: tokio **1.55.0**, axum **0.8.9**, actix-web **4.24.2**, sqlx **0.9.1**, diesel **2.4.1**, tonic **0.14.11**, leptos **0.8.23** (0.9.0-rc2 là pre-release), dioxus **0.7.10** (0.8.0-alpha.4 là pre-release) — xem từng bài.

## Ghi chú về bảng "Java vs Rust — Tổng kết" (cuối file)

| Mục trong bảng | Tình trạng kiểm chứng |
|---|---|
| "HTTP throughput ~50K vs ~150–250K req/s", "Serde ~0.3–0.8 µs vs Jackson ~2–5 µs", "Kafka consumer ~1 MB vs ~8 KB", "Docker image", "Startup", "Memory idle" | **Không có nguồn đo trong file**; không được chạy lại ở đợt này. Coi là **ước lượng minh họa**, không trích như số benchmark. | `[chưa chạy]` |
| "Metaprogramming: proc-macro + zero overhead", "CPU parallelism: Rayon `par_iter()`" | Đúng về cơ chế. Với Rayon: Bài 59 đo gom batch + `par_iter` đạt ≈93 % giới hạn lý thuyết của 2 core (transform ≈21 µs, 200 K record), trong khi `spawn_blocking` theo từng record chỉ đạt ≈1/10 throughput của Go khi việc nhẹ. | `[đo]` |
| Hàm ý chung "Rust nhanh hơn Java/Go" | Bài 59 (Rust vs **Go**, không phải Java) cho thấy kết quả phụ thuộc kiến trúc: thiết kế sai (spawn per record, giữ `JoinHandle`) tốn 388 MB RSS ở 1 M record và chậm hơn Go ≈10× khi việc nhẹ. Cần đọc kèm các điều kiện đo của Bài 59 trước khi dùng số liệu. | `[đo]` |


Lộ trình này tập trung vào việc chuyển đổi tư duy từ **Managed Memory (GC)** sang **Ownership/Borrowing** và xây dựng Web Backend hiệu năng cao.

---

## ✅ Giai đoạn 1–2: Nền tảng
- [[Bai-1-Ownership-Mindset|Bài 1: Ownership Mindset]]
- [[Bai-2-Borrowing-Multi-threading|Bài 2: Borrowing & Multi-threading]]
- [[Bai-3-Struct-Enum-Trait|Bài 3: Struct, Enum & Trait]]
- [[Bai-4-Error-Handling-Collections|Bài 4: Error Handling & Collections]]

## ✅ Giai đoạn 3: Language Deep Dive
- [[Bai-5-Lifetimes|Bài 5: Lifetimes]]
- [[Bai-6-Generics-Traits-Advanced|Bài 6: Generics & Trait Objects]]
- [[Bai-7-Closures-Iterators|Bài 7: Closures & Iterators]]
- [[Bai-8-Smart-Pointers-Error-Design|Bài 8: Smart Pointers & Error Design]]

## ✅ Giai đoạn 4–5: Async & Web
- [[Bai-9-Async-Tokio|Bài 9: Async/Await & Tokio]]
- [[Bai-10-Axum-Core|Bài 10: Axum Core]]
- [[Bai-11-Axum-Middleware-Error|Bài 11: Axum Middleware]]

## ✅ Giai đoạn 6–7: Integration & Production
- [[Bai-12-SQLx-Database|Bài 12: SQLx]]
- [[Bai-13-Serde-Reqwest-JWT|Bài 13: Serde + reqwest + JWT]]
- [[Bai-14-Kafka-rdkafka|Bài 14: Kafka]]
- [[Bai-15-Config-Tracing-Testing|Bài 15: Config + Tracing + Testing]]
- [[Bai-16-Deployment|Bài 16: Deployment]]

## ✅ Giai đoạn 8: Advanced — Kỹ thuật & Tối ưu
- [[Bai-17-Zero-Cost-Performance|Bài 17: Zero-cost Abstractions & Performance Optimization]]
- [[Bai-18-Type-System-Advanced|Bài 18: Type System nâng cao — Phantom Types, Typestate, GAT]]
- [[Bai-19-Unsafe-FFI|Bài 19: Unsafe Rust & FFI]]
- [[Bai-20-Macro-System|Bài 20: Macro System — macro_rules! & proc-macro]]
- [[Bai-21-Async-Internals-Pin|Bài 21: Async Internals — Pin, Waker & Custom Futures]]
- [[Bai-22-Advanced-Concurrency|Bài 22: Advanced Concurrency — Atomics, Lock-free & Rayon]]
- [[Bai-23-Workspace-Architecture|Bài 23: Workspace Architecture & Crate Design]]

---

## 🗺️ Curriculum đầy đủ

### Technology Update 2026

- [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update|Rust 1.97]]
- [[Rust-Zero-To-Hero/Bai-49-Rust-Framework-Radar-2026|Framework Radar]]
- [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update|Tokio 1.52]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Axum 0.8.9]]
- [[Rust-Zero-To-Hero/Bai-52-Actix-Web-2026-Update|Actix Web]]
- [[Rust-Zero-To-Hero/Bai-53-SQLx-0.8-Diesel-2.3-Update|SQLx & Diesel]]
- [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC|Tonic]]
- [[Rust-Zero-To-Hero/Bai-55-Leptos-0.8-Migration|Leptos]]
- [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist|Dioxus]]
Xem [[Curriculum-Full]] để biết tất cả topics theo layer.

---

## 📊 Java vs Rust — Tổng kết

| Khía cạnh | Java Spring Boot | Rust Axum |
|---|---|---|
| Memory model | GC (runtime) | Ownership (compile-time) |
| State validation | Runtime exception | Typestate (compile-time) |
| Serialization | Jackson reflection ~2-5µs | Serde codegen ~0.3-0.8µs |
| HTTP throughput | ~50K req/s | ~150-250K req/s |
| Kafka consumer | Thread/partition (~1MB) | Task/message (~8KB) |
| Docker image | 250-600MB | 15-50MB |
| Startup time | 15-60 giây | <100ms |
| Memory idle | 256-512MB | 20-64MB |
| CPU parallelism | ForkJoinPool + Stream | Rayon par_iter() |
| Metaprogramming | APT + reflection | proc-macro + zero overhead |
| Concurrency model | Thread + lock | Ownership + async + atomics |

---
*Lưu ý: Dùng `cargo check` thường xuyên, `cargo clippy -- -D warnings` trước commit.*


## Bổ sung (P1.5 · 2026-10-25) — bài chưa có link vào lộ trình

> Thêm để nối note mồ côi; sẽ sắp xếp lại theo thứ tự học ở P2 (xem [[_moc/VAULT-REFACTOR-2026-10]]).

**Bài mở rộng (b/c/d)**
- [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b: Pattern Matching Advanced]]
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c: Standard Traits & Conversions]]
- [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d: Operator Overloading]]
- [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections Deep Dive]]
- [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c: String & Numeric Internals]]
- [[Rust-Zero-To-Hero/Bai-8b-Cache-Eviction-Policies|Bài 8b: Cache Eviction Policies]]
- [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b: Testing & Documentation Deep Dive]]
- [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c: Logging Ecosystem & Request Logging]]
- [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b: Cargo Build System Advanced]]
- [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c: CI, MSRV, Fuzzing]]

**Changelog**
- [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive|Bài 47: Rust Changelog 2026 Deep Dive]]

**Dự án**
- [[Rust-Zero-To-Hero/Bai-57-DuAn-CLI-Log-Parser|Bài 57: Dự án CLI Log Parser]]
- [[Rust-Zero-To-Hero/Bai-58-DuAn-Axum-Postgres-FullStack|Bài 58: Dự án Axum + Postgres FullStack]]
- [[Rust-Zero-To-Hero/Bai-59-DuAn-Concurrent-Pipeline-Vs-Go|Bài 59: Dự án Concurrent Pipeline vs Go]]
