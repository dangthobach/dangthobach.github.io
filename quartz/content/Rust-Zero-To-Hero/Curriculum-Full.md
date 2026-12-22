---
type: moc
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-04-12
tags: []
---

# Rust Web Application — Full Curriculum

> [!info] Đồng bộ 22/12/2026 — đọc trước khi dùng file này
> Curriculum này được viết 12/04/2026 khi series mới có Bài 1–4. Nay series đã mở rộng tới **Bài 61** (chi tiết thật nằm ở bảng ánh xạ bên dưới), thứ tự học "[5]…[16]" ở cuối file là **bản cũ**, không còn khớp số bài. Baseline toolchain hiện hành: **Rust 1.100.1 / Edition 2024** → [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] và [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]; phần kiểm chứng chạy thật dùng rustc 1.97.0. Nội dung gốc bên dưới được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ crate/`cargo search` · `[chưa chạy]` chưa kiểm chứng.

## Ánh xạ Layer → Bài thực tế (theo tên file trong thư mục)

| Layer / chủ đề của file này | Bài hiện có |
|---|---|
| Layer 0 — ngôn ngữ nền | [[Rust-Zero-To-Hero/Bai-1-Ownership-Mindset\|Bài 1]], [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading\|2]], [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait\|3]], [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced\|3b]], [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions\|3c]], [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading\|3d]], [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections\|4]], [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive\|4b]], [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals\|4c]] |
| Layer 1 — Language deep dive (1.1–1.7) | [[Rust-Zero-To-Hero/Bai-5-Lifetimes\|Bài 5]], [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced\|6]], [[Rust-Zero-To-Hero/Bai-7-Closures-Iterators\|7]], [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design\|8]], [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced\|18]], [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI\|19]], [[Rust-Zero-To-Hero/Bai-20-Macro-System\|20]], [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture\|23]], [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced\|23b]], [[Rust-Zero-To-Hero/Bai-46-Pointer-Mental-Model\|46]] |
| Layer 2 — Tokio / async | [[Rust-Zero-To-Hero/Bai-9-Async-Tokio\|Bài 9]], [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced\|9b]], [[Rust-Zero-To-Hero/Bai-9c-Tokio-Internals-Visual\|9c]], [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin\|21]], [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency\|22]], [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update\|50]] |
| Layer 3 — Axum / Tower | [[Rust-Zero-To-Hero/Bai-10-Axum-Core\|Bài 10]], [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error\|11]], [[Rust-Zero-To-Hero/Bai-24-Axum-Advanced\|24]], [[Rust-Zero-To-Hero/Bai-25-ActixWeb\|25]], [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update\|51]], [[Rust-Zero-To-Hero/Bai-52-Actix-Web-2026-Update\|52]] |
| Layer 4 — Integration (DB, Serde, JWT, Kafka, gRPC, cache, validation) | [[Rust-Zero-To-Hero/Bai-12-SQLx-Database\|Bài 12]], [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT\|13]], [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka\|14]], [[Rust-Zero-To-Hero/Bai-26-SQLx-Advanced\|26]], [[Rust-Zero-To-Hero/Bai-27-Diesel\|27]], [[Rust-Zero-To-Hero/Bai-28-Tonic-GRPC\|28]], [[Rust-Zero-To-Hero/Bai-30-Validation\|30]], [[Rust-Zero-To-Hero/Bai-31-Redis-Caching\|31]], [[Rust-Zero-To-Hero/Bai-33-Background-Jobs\|33]], [[Rust-Zero-To-Hero/Bai-53-SQLx-0.8-Diesel-2.3-Update\|53]], [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC\|54]] |
| Layer 5 — Production (config, tracing, test, deploy, security, resilience) | [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing\|Bài 15]], [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive\|15b]], [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging\|15c]], [[Rust-Zero-To-Hero/Bai-16-Deployment\|16]], [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing\|23c]], [[Rust-Zero-To-Hero/Bai-32-Security\|32]], [[Rust-Zero-To-Hero/Bai-34-OpenTelemetry\|34]], [[Rust-Zero-To-Hero/Bai-35-Resilience\|35]], [[Rust-Zero-To-Hero/Bai-39-Security-Production\|39]] |
| Hiệu năng | [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance\|Bài 17]], [[Rust-Zero-To-Hero/Bai-8b-Cache-Eviction-Policies\|8b]], [[Rust-Zero-To-Hero/Performance-Pitfalls-Rust\|Performance Pitfalls]] |
| Full-stack Rust (frontend/WASM) — **không có trong file gốc** | [[Rust-Zero-To-Hero/Bai-29-Leptos\|Bài 29]], [[Rust-Zero-To-Hero/Bai-36-Dioxus-Core\|36]], [[Rust-Zero-To-Hero/Bai-37-Dioxus-Advanced\|37]], [[Rust-Zero-To-Hero/Bai-38-Dioxus-Desktop-Mobile\|38]], [[Rust-Zero-To-Hero/Bai-40-Global-State\|40]], [[Rust-Zero-To-Hero/Bai-41-Auth-SSR\|41]], [[Rust-Zero-To-Hero/Bai-42-JS-Interop\|42]], [[Rust-Zero-To-Hero/Bai-43-Form-Validation\|43]], [[Rust-Zero-To-Hero/Bai-44-Styling-Pipeline\|44]], [[Rust-Zero-To-Hero/Bai-45-Background-Caching\|45]], [[Rust-Zero-To-Hero/Bai-55-Leptos-0.8-Migration\|55]], [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist\|56]] |
| Cập nhật công nghệ 2026 | [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive\|Bài 47]], [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update\|48]], [[Rust-Zero-To-Hero/Bai-49-Rust-Framework-Radar-2026\|49]], [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms\|60]], [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive\|61]] |
| Capstone | [[Rust-Zero-To-Hero/Bai-57-DuAn-CLI-Log-Parser\|Bài 57]], [[Rust-Zero-To-Hero/Bai-58-DuAn-Axum-Postgres-FullStack\|58]], [[Rust-Zero-To-Hero/Bai-59-DuAn-Concurrent-Pipeline-Vs-Go\|59]] |

> [!note] Giới hạn
> Bảng ánh xạ dựa trên **tên file** (đã đối chiếu với danh sách file thật trong thư mục), không phải đọc lại toàn bộ từng bài ở bước này; chủ đề "2.3 channel" và "5.3 graceful shutdown" trải ở nhiều bài (9, 9b, 22, 35, 58…).

## Đính chính cho nội dung gốc (22/12/2026)

| # | Mục | Nội dung gốc | Đính chính | Nhãn |
|---|-----|--------------|------------|------|
| 1 | §5.4 Testing — "Integration test với `axum::test` — `TestClient`" | Gợi ý API | **Không có `axum::test`/`TestClient` public.** Trong axum 0.8.9, `test_helpers` được khai báo `#[cfg(any(test, feature = "__private"))]` — chỉ dùng nội bộ cho test của chính axum. Cách đúng cho ứng dụng: `tower::ServiceExt::oneshot` trên `Router` (đã dùng ở Bài 58) hoặc crate `axum-test` (hiện `cargo search` trả về **22.0.0-rc.1**, pre-release). | `[nguồn]` `[chạy]` |
| 2 | §3.1 Path params / `Router` | Không nêu cú pháp | Từ axum 0.8 route dùng **`/{id}`**, không dùng `/:id` (đã chạy: `/:id` panic lúc khởi động — Bài 58). | `[chạy]` |
| 3 | Stack target "Axum + SQLx + Tokio + Tower + Serde" | Không ghi phiên bản | Phiên bản đã kiểm chứng 22/12/2026: axum **0.8.9**, tokio **1.55.0**, sqlx **0.9.1**, tower 0.5.3, tower-http 0.7.1. Các crate nhắc trong file: `config` 0.15.27, `dotenvy` 0.15.7, `jsonwebtoken` 12.0.0, `mockall` 0.15.0, `metrics` 0.25.1, `anyhow` 1.0.105, `tokio-util` 0.7.20 (nơi có `CancellationToken`). Chưa chạy API của `config`, `jsonwebtoken`, `mockall`, `metrics`. | `[nguồn]` · `[chưa chạy]` |
| 4 | §4.1 SQLx — `query!` compile-time | Mô tả chung | Từ sqlx 0.9, mọi hàm `query*()` nhận `impl SqlSafeStr` (chỉ `&'static str` hoặc `AssertSqlSafe(..)`) — xem Bài 53. | `[chạy]` |
| 5 | §5.3 Graceful shutdown — "`tokio::signal` — SIGTERM handling" | Mục tiêu đúng | Lưu ý bẫy ở Bài 58: chỉ gọi `tokio::signal::ctrl_c()` **không** bắt SIGTERM (process thoát ngay, exit 143); phải dùng `signal(SignalKind::terminate())`. | `[chạy]` |
| 6 | §3.4 `TimeoutLayer` | Liệt kê | `TimeoutLayer::new` trong tower-http 0.7.1 bị `#[deprecated]` (từ 0.6.7): dùng `TimeoutLayer::with_status_code`. | `[chạy]` `[nguồn]` |
| 7 | "Thứ tự học đề xuất" [5]…[16] | Lộ trình cũ | Đã được thay bằng lộ trình theo wave ở [[Rust-Zero-To-Hero/Lộ-trình-Tổng-quan\|Lộ-trình-Tổng-quan]] và kế hoạch ở [[Rust-Zero-To-Hero/Plan-Framework-Mastery\|Plan-Framework-Mastery]]; số bài trong sơ đồ không còn khớp. | — |
| 8 | Liên kết cuối file `[[MOC-Rust]]`, `[[MOC-Concurrency]]`, `[[MOC-Java]]` | Link không có tiền tố thư mục | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |


> Technology Update 2026: [[Rust-Zero-To-Hero/Bai-49-Rust-Framework-Radar-2026|Framework Radar]] → [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update|Tokio]] → [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Axum]] → [[Rust-Zero-To-Hero/Bai-52-Actix-Web-2026-Update|Actix]] → [[Rust-Zero-To-Hero/Bai-53-SQLx-0.8-Diesel-2.3-Update|Database]] → [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC|gRPC]] → [[Rust-Zero-To-Hero/Bai-55-Leptos-0.8-Migration|Leptos]] → [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist|Dioxus]]

Mục tiêu: Đủ năng lực triển khai production-grade web application bằng Rust.
Stack target: **Axum + SQLx + Tokio + Tower + Serde**

---

## ✅ Đã có (Bài 1–4)
- Ownership, Move semantics
- Borrowing (`&T`, `&mut T`)
- Structs, Enums (ADT), Traits
- `Option<T>`, `Result<T,E>`, toán tử `?`
- `Vec`, `HashMap`, `String` vs `&str`
- `Arc<Mutex<T>>`, thread-based concurrency cơ bản

---

## 🗺️ Toàn bộ Topics Cần Nắm — Chia theo Layer

```
┌─────────────────────────────────────────────────────┐
│  LAYER 5 — PRODUCTION                               │
│  Observability, Error Design, Config, Deployment    │
├─────────────────────────────────────────────────────┤
│  LAYER 4 — INTEGRATION                              │
│  Kafka (rdkafka), HTTP client (reqwest), Auth (JWT) │
├─────────────────────────────────────────────────────┤
│  LAYER 3 — WEB FRAMEWORK                            │
│  Axum routing, Extractors, Middleware (Tower)       │
├─────────────────────────────────────────────────────┤
│  LAYER 2 — ASYNC RUNTIME                            │
│  Tokio tasks, channels, select!, timeout            │
├─────────────────────────────────────────────────────┤
│  LAYER 1 — LANGUAGE DEEP DIVE                       │
│  Lifetimes, Generics, Trait Objects, Closures,      │
│  Iterators, Smart Pointers, async/await internals   │
├─────────────────────────────────────────────────────┤
│  LAYER 0 — ĐÃ CÓ ✅                                │
│  Ownership, Borrowing, Structs/Enums/Traits,        │
│  Error Handling, Collections                        │
└─────────────────────────────────────────────────────┘
```

---

## 📋 Curriculum Chi Tiết

### LAYER 1 — Language Deep Dive

#### 1.1 Lifetimes
- Tại sao cần lifetime annotation (`'a`)
- Lifetime trong struct fields
- `'static` lifetime — khi nào dùng, khi nào tránh
- Lifetime elision rules (khi nào compiler tự suy)
- → Java analog: không có tương đương, đây là Rust-unique

#### 1.2 Generics & Trait Bounds
- Generic functions, structs, enums
- Trait bounds: `fn foo<T: Display + Clone>(x: T)`
- `where` clause khi bounds phức tạp
- Monomorphization — zero-cost generics hoạt động như thế nào
- → Java analog: `<T extends Comparable<T>>`

#### 1.3 Trait Objects & Dynamic Dispatch
- `dyn Trait` vs `impl Trait` — khi nào dùng cái nào
- Object safety rules
- `Box<dyn Error>` — pattern phổ biến nhất trong web apps
- → Java analog: `interface` + runtime polymorphism

#### 1.4 Closures & Iterators
- `Fn`, `FnMut`, `FnOnce` — ba loại closure
- Iterator trait, lazy evaluation
- `.map()`, `.filter()`, `.flat_map()`, `.collect()`
- Closure capture: move vs borrow
- → Java analog: `Function<T,R>`, `Stream<T>`

#### 1.5 Smart Pointers (đầy đủ)
- `Box<T>` — heap alloc, recursive types
- `Rc<T>` / `Arc<T>` — ref counting
- `Cell<T>` / `RefCell<T>` — interior mutability (single-thread)
- `Mutex<T>` / `RwLock<T>` — interior mutability (multi-thread)
- Deref coercions — tại sao `&Box<T>` hoạt động như `&T`

#### 1.6 Error Design
- Custom error types với `thiserror`
- Error wrapping và `anyhow` cho application code
- `From` trait để convert errors tự động
- → Spring analog: `@ControllerAdvice` + `GlobalExceptionHandler`

#### 1.7 Modules & Workspace
- `mod`, `pub`, `use`, `super`, `crate`
- Cargo workspace — monorepo multi-crate
- Feature flags trong `Cargo.toml`

---

### LAYER 2 — Tokio Async Runtime

#### 2.1 async/await Internals
- `Future` trait — polling model vs callback/coroutine
- `async fn` desugaring
- `.await` — yield point, không block OS thread
- → Java analog: `CompletableFuture` chain, nhưng baked into language

#### 2.2 Tokio Tasks
- `tokio::spawn` — spawn task lên runtime
- `JoinHandle` — await kết quả
- `tokio::task::spawn_blocking` — CPU-bound code
- Task vs Thread — khi nào dùng cái nào
- → Java analog: `CompletableFuture.supplyAsync()`, Virtual Threads

#### 2.3 Tokio Channels
- `mpsc` — multi producer single consumer
- `oneshot` — single-use response channel
- `broadcast` — fan-out
- `watch` — state sharing (config, feature flags)
- → Java analog: `BlockingQueue`, `CompletableFuture`

#### 2.4 Tokio Utilities
- `tokio::select!` — race multiple futures
- `tokio::time::timeout` — deadline enforcement
- `tokio::time::interval` — periodic tasks
- `tokio::sync::Semaphore` — concurrency limiting

---

### LAYER 3 — Axum Web Framework

#### 3.1 Routing
- `Router::new().route(path, method_handler)`
- Path params, query params
- Nested routers — tương tự `@RequestMapping` group
- Method routing: `get()`, `post()`, `put()`, `delete()`

#### 3.2 Extractors
- `Path<T>` — path params
- `Query<T>` — query string deserialized vào struct
- `Json<T>` — request body
- `State<T>` — shared app state (thay `@Autowired`)
- `Extension<T>` — middleware-injected data
- Custom extractors — implement `FromRequestParts`
- → Spring analog: `@PathVariable`, `@RequestParam`, `@RequestBody`

#### 3.3 Responses
- `impl IntoResponse` — bất kỳ type nào có thể là response
- `(StatusCode, Json<T>)` tuple response
- Custom error response type
- Response headers

#### 3.4 Tower Middleware
- `ServiceBuilder` — compose middleware layers
- Built-in: `TraceLayer`, `CorsLayer`, `CompressionLayer`, `TimeoutLayer`
- Custom middleware với `from_fn`
- → Spring analog: `OncePerRequestFilter`, `HandlerInterceptor`

#### 3.5 App State & Dependency Injection
- `Arc<AppState>` pattern — toàn bộ app share một state
- Nested state — database pool, config, clients
- → Spring analog: `@Bean` + `ApplicationContext`

#### 3.6 Request Lifecycle
- Extractor → Handler → Response flow
- Middleware execution order
- Error propagation qua layers

---

### LAYER 4 — Integration

#### 4.1 SQLx (Database)
- `PgPool` — connection pool setup
- `sqlx::query!` / `sqlx::query_as!` — compile-time SQL check
- Transactions — `pool.begin()`, commit/rollback
- Migrations — `sqlx migrate`
- `FromRow` derive — map row → struct
- → JPA analog: typed queries nhưng explicit, không magic

#### 4.2 Serde (Serialization)
- `Serialize`, `Deserialize` derive
- Field renaming: `#[serde(rename_all = "camelCase")]`
- Skip fields, default values, flatten
- Custom serializer/deserializer
- `serde_json::Value` — dynamic JSON

#### 4.3 HTTP Client (reqwest)
- Async client setup
- Request builder pattern
- Response deserialization
- Retry / timeout patterns
- → Java analog: `WebClient` (Spring WebFlux)

#### 4.4 Auth — JWT
- `jsonwebtoken` crate
- Claims struct, encode/decode
- Axum middleware cho auth guard
- → Spring analog: `JwtAuthenticationFilter`

#### 4.5 Kafka (rdkafka)
- Producer — fire-and-forget vs delivery callback
- Consumer — consumer group, offset management
- Async consumer với tokio
- → Spring analog: `@KafkaListener`, `KafkaTemplate`

#### 4.6 Config Management
- `config` crate — layered config (file + env)
- `dotenvy` — `.env` loading
- → Spring analog: `application.yml` + `@ConfigurationProperties`

---

### LAYER 5 — Production

#### 5.1 Structured Logging & Tracing
- `tracing` crate — spans, events
- `tracing-subscriber` — format, filter
- Correlation ID qua middleware
- → Spring analog: `Slf4j` + MDC

#### 5.2 Metrics
- `metrics` crate — counter, gauge, histogram
- Prometheus exporter

#### 5.3 Graceful Shutdown
- `tokio::signal` — SIGTERM handling
- `CancellationToken` — propagate shutdown
- Drain in-flight requests

#### 5.4 Testing
- Unit test trong Rust (`#[cfg(test)]`)
- Integration test với `axum::test` — `TestClient`
- Database test — `sqlx::test` với transaction rollback
- Mocking với `mockall`

#### 5.5 Deployment
- Multi-stage Dockerfile — builder + distroless
- Static linking — `MUSL` target
- Binary size optimization — `strip`, `opt-level`
- Health check endpoint pattern

---

## 📅 Thứ tự học đề xuất

```
Bài 1-4 (done) 
    ↓
[5] Lifetimes + Generics + Trait Objects  ← unlock mọi thứ phía sau
    ↓
[6] Closures + Iterators                  ← dùng liên tục trong web code
    ↓
[7] Smart Pointers đầy đủ + Error Design  ← foundation cho app state
    ↓
[8] async/await internals + Tokio tasks   ← core của web runtime
    ↓
[9] Tokio channels + select! + timeout    ← concurrency patterns
    ↓
[10] Axum: Routing + Extractors + State   ← hands-on web
    ↓
[11] Axum: Middleware + Error Response    ← production patterns
    ↓
[12] SQLx — database integration          ← persistence layer
    ↓
[13] Serde + reqwest + JWT                ← typical web integrations
    ↓
[14] Kafka (rdkafka)                      ← messaging (PDMS-relevant)
    ↓
[15] Tracing + Graceful Shutdown + Testing
    ↓
[16] Deployment
```

---

## 🔗 Links
- [[MOC-Rust]]
- [[MOC-Concurrency]]
- [[MOC-Java]] — cross-reference khi so sánh
