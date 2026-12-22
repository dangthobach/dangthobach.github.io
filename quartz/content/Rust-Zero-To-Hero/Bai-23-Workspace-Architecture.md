---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
prerequisites: ["Bai-15-Config-Tracing-Testing", "Bai-16-Deployment", "Bai-18-Type-System-Advanced"]
tags: [depth-pass, rust, cargo, workspace, architecture]
---

# Bài 23: Workspace Architecture & Crate Design

> [!info] Phiên bản & phạm vi kiểm chứng
> Kiểm chứng 22/12/2026 với **cargo/rustc 1.97.0, Edition 2024**, trên một workspace thật dựng trong `/tmp` (5 crate theo đúng sơ đồ bài). Nhãn: `[chạy]` = đã chạy ra kết quả như mô tả; `[đo]` = số đo thật; `[chưa chạy]` = chưa kiểm chứng ở môi trường này (Postgres/Kafka/mold/sccache/cargo-udeps không có sẵn). Phiên bản crate lấy từ crates.io ngày 22/12/2026: `axum 0.8.9`, `sqlx 0.9.1`, `rdkafka 0.40.0`, `thiserror 2.0.21`, `async-trait 0.1.92`, `uuid 1.29.3`.

> **Java analog:** Maven multi-module. Nhưng ranh giới crate của Rust được **compiler** thực thi — không thể vô tình import chi tiết nội bộ như `package-private` của Java.

**Mục tiêu:** dựng workspace nhiều crate với ranh giới phụ thuộc kiểm chứng được; kế thừa version/lints từ root; thiết kế `pub` API; dùng feature flag đúng; cấu hình build nhanh mà **không tin lời đồn**.
**Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]], [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16]], [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18]] (PhantomData, derive bounds).

> [!warning] Đính chính so với bản 12/04/2026
> Giữ nguyên toàn bộ nội dung cũ; các điểm sau đã **sai/lỗi thời** và được sửa ngay trong bài:
> 1. **`Page::map` không biên dịch** — `Page { content: .., ..self }` khi đổi `T → U` cho **E0308** (`expected Page<U>, found Page<T>`). Sửa: liệt kê từng field (§5).
> 2. **`TypedId<T>` dùng `#[derive(Clone, Copy, PartialEq, ...)]`** sinh bound `T: Clone/Copy/PartialEq…` → `TypedId<Marker>` **mất `Copy`** (E0382) và mất `==` (E0369) nếu marker là struct trống. Sửa: `impl` thủ công + `PhantomData<fn() -> T>` (§5).
> 3. **`(total + size - 1) / size`** panic *attempt to divide by zero* khi `size == 0`, và `offset()` tràn số khi `page × size` lớn (panic ở debug, wrap ở release). Dùng `div_ceil` + validate/`checked_mul` (§5).
> 4. **Trait `UserRepository` dùng `async fn` gốc rồi `Arc<dyn …>`** → **E0038** (không dyn-compatible). Bài dùng `#[async_trait]` đúng, nhưng chưa giải thích vì sao (§6).
> 5. **`.cargo/config.toml`: `[env] RUSTC_WRAPPER = "sccache"` KHÔNG có tác dụng.** Đã đo: wrapper chạy **0 lần**; đúng là `[build] rustc-wrapper = "sccache"` (chạy 35 lần) (§8).
> 6. **"mold nhanh hơn lld 5–10×"** — không có nguồn; và từ lâu Rust đã mặc định `-fuse-ld=lld` trên `x86_64-unknown-linux-gnu` (đã thấy trong link-args của rustc 1.97). Ép `-fuse-ld=mold` khi **chưa cài mold** → lỗi link `cannot find 'ld'` (§8).
> 7. **Phiên bản cũ:** `sqlx 0.7`, `axum 0.7`, `thiserror 1`, `edition = "2021"`, `rdkafka 0.36` → `sqlx 0.9`, `axum 0.8`, `thiserror 2`, `edition = "2024"`, `rdkafka 0.40` (§1).
> 8. **`cargo udeps` cần nightly** (`[chưa chạy]`); thay thế chạy được trên stable: `cargo-machete`, `cargo-shear` (§8).
> 9. **Bản cũ nói "domain KHÔNG depend vào bất cứ thứ gì"** nhưng ví dụ domain dùng `serde`, `thiserror`, `chrono`, `uuid` — mâu thuẫn. Chính xác: domain **không phụ thuộc crate nội bộ nào** và **không phụ thuộc I/O (sqlx, axum, rdkafka…)**; thư viện giá trị thuần (serde, uuid, thiserror) chấp nhận được (§2).
> 10. Bảng Java↔Rust: "chỉ rebuild crate đã đổi" — **chưa đủ**; đo thật: sửa `domain` rebuild cả `api`, `infrastructure`, `server` (§9).
> 11. Thiếu: `[workspace.package]`, `[workspace.lints]`, `resolver = "3"`, `rust-version` (MSRV), `members = ["crates/*"]`, test quy tắc phụ thuộc bằng `cargo metadata`.

---

## 1. Bức tranh lớn: Cargo Workspace

```mermaid
flowchart TD
    ROOT["Cargo.toml (virtual workspace)<br/>[workspace.package] [workspace.dependencies] [workspace.lints]"] --> M1[crates/domain]
    ROOT --> M2[crates/shared-kernel]
    ROOT --> M3[crates/infrastructure]
    ROOT --> M4[crates/api]
    ROOT --> M5[apps/server]
    ROOT --> M6[apps/worker]
    ROOT -. "một Cargo.lock + một target/ chung" .- T[(target/)]
```

Workspace = nhiều crate **chung một `Cargo.lock`, một thư mục `target/`, một bộ phiên bản dependency**. Root *không có* `[package]` (virtual workspace).

### 1.1 Root manifest (bản cũ, giữ nguyên)

```toml
# workspace/Cargo.toml (root — không có [package])
[workspace]
members = [
    "crates/domain",
    "crates/infrastructure",
    "crates/api",
    "crates/kafka-consumer",
    "crates/migrations",
    "apps/server",
    "apps/worker",
]

# Shared dependencies — version lock tất cả crates
[workspace.dependencies]
tokio       = { version = "1", features = ["full"] }
sqlx        = { version = "0.7", features = ["postgres", "runtime-tokio"] }
serde       = { version = "1", features = ["derive"] }
axum        = "0.7"
tracing     = "0.1"
thiserror   = "1"
anyhow      = "1"

# Shared profile settings
[profile.release]
opt-level = 3
lto = "thin"
```

```toml
# crates/domain/Cargo.toml
[package]
name = "pdms-domain"
version = "0.1.0"
edition = "2021"

[dependencies]
serde    = { workspace = true }
thiserror = { workspace = true }
# domain không depend vào infrastructure hoặc API!
```

### 1.2 Bản hiện đại (đã build thật) `[chạy]`

```toml
# Cargo.toml (root)
[workspace]
resolver = "3"                        # BẮT BUỘC khai báo ở virtual workspace (xem cảnh báo dưới)
members = ["crates/*", "apps/*"]      # glob: thêm crate không cần sửa root

[workspace.package]                   # kế thừa metadata
version = "0.1.0"
edition = "2024"
rust-version = "1.85"                 # MSRV — cargo từ chối build nếu toolchain cũ hơn
license = "MIT"
publish = false

[workspace.dependencies]
serde      = { version = "1", features = ["derive"], default-features = false }  # xem §4.3
thiserror  = "2"
uuid       = { version = "1", features = ["v4", "serde"] }
async-trait = "0.1"
tokio      = { version = "1", features = ["full"] }
sqlx       = { version = "0.9", features = ["postgres", "runtime-tokio"] }
axum       = "0.8"
tracing    = "0.1"
anyhow     = "1"
# crate nội bộ cũng khai báo một lần → member chỉ cần `pdms-domain.workspace = true`
pdms-domain         = { path = "crates/domain" }
pdms-shared-kernel  = { path = "crates/shared-kernel" }
pdms-infrastructure = { path = "crates/infrastructure" }
pdms-api            = { path = "crates/api" }

[workspace.lints.rust]
unsafe_code = "forbid"
[workspace.lints.clippy]
unwrap_used = "warn"

[profile.release]
lto = "thin"
```

```toml
# crates/domain/Cargo.toml
[package]
name = "pdms-domain"
version.workspace = true
edition.workspace = true
rust-version.workspace = true
license.workspace = true
publish.workspace = true

[lints]
workspace = true          # kế thừa [workspace.lints]

[dependencies]
thiserror.workspace = true
pdms-shared-kernel.workspace = true
```

**Kết quả kiểm chứng `[chạy]`:**
- `cargo build` toàn workspace 5 crate: OK (5.49 s lần đầu).
- Thiếu `resolver` → cảnh báo: *`virtual workspace defaulting to resolver = "1" despite one or more workspace members being on edition 2024 which implies resolver = "3"`*. **Virtual workspace không tự suy ra resolver từ edition** → khai báo `resolver = "3"` ở root.
- `rust-version = "1.99"` trên toolchain 1.97.0 → `error: rustc 1.97.0 is not supported by the following packages` — đây là cách MSRV được **thi hành**.
- `rand.workspace = true` khi root không có `rand` → `error inheriting rand from workspace root manifest's workspace.dependencies.rand`.
- `[workspace.lints] unsafe_code = "forbid"` → `error: usage of an unsafe block` ở crate domain; `clippy::unwrap_used = "warn"` → `warning: used unwrap() on an Option value` (cần `[lints] workspace = true` ở **từng** member).

> [!tip] Java mapping
> `[workspace.package]` ≈ `<parent>` POM (version/license kế thừa); `[workspace.dependencies]` ≈ `<dependencyManagement>`; `[workspace.lints]` ≈ cấu hình Checkstyle/Error Prone chung. Khác: Maven cho phép module tự ghi đè version; Cargo `workspace = true` **không cho** ghi đè version (chỉ thêm `features`/`optional`).

---

## 2. Internals: Chia crate theo domain & luật phụ thuộc

```
pdms-workspace/
├── Cargo.toml                    ← workspace root
├── crates/
│   ├── domain/                   ← business logic, no external deps
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── entities/         ← User, Document, Contract
│   │       ├── value_objects/    ← EmailAddress, VND, DocumentId
│   │       ├── repositories/     ← Repository traits (interfaces)
│   │       └── services/         ← Domain services
│   │
│   ├── infrastructure/           ← DB, Kafka implementations
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── postgres/         ← SqlxUserRepository impl
│   │       └── kafka/            ← rdkafka Producer/Consumer
│   │
│   ├── api/                      ← HTTP layer only
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── handlers/         ← Axum handlers
│   │       ├── extractors/       ← Custom extractors
│   │       └── dto/              ← Request/Response types
│   │
│   └── shared-kernel/            ← Shared types (error, pagination)
│       └── src/lib.rs
│
└── apps/
    ├── server/                   ← Main binary: wire everything
    │   └── src/main.rs
    └── worker/                   ← Kafka consumer binary
        └── src/main.rs
```

```mermaid
flowchart BT
    SK[shared-kernel]
    D[domain] --> SK
    I[infrastructure] --> D
    A[api] --> D
    A --> SK
    S[apps/server] --> A
    S --> I
    S --> D
    W[apps/worker] --> I
    W --> D
    I -. "❌ cấm" .-> A
    D -. "❌ cấm" .-> I
```

**Dependency rules (thi hành bởi compiler):**

```
domain          → KHÔNG depend vào crate nội bộ nào (chỉ lib giá trị thuần: serde/uuid/thiserror…)
infrastructure  → depends on: domain
api             → depends on: domain, shared-kernel
apps/server     → depends on: api, infrastructure, domain
apps/worker     → depends on: infrastructure, domain
```

> [!note] Ghi chú: `domain → shared-kernel` hay ngược lại?
> Bản cũ cho `domain` phụ thuộc *không gì cả* nhưng `Page<User>`/`PageRequest` ở `shared-kernel` lại được repository trait của domain dùng (§6). Nên thực tế `domain → shared-kernel` (như workspace kiểm chứng). Giữ `shared-kernel` **cực nhỏ, không I/O**.

```toml
# crates/infrastructure/Cargo.toml
[dependencies]
pdms-domain   = { path = "../domain" }      # implements domain traits
sqlx          = { workspace = true }
rdkafka       = "0.36"                       # → 0.40.0 hiện tại (chưa build: [chưa chạy])
# KHÔNG có axum — infrastructure không biết về HTTP

# crates/api/Cargo.toml
[dependencies]
pdms-domain        = { path = "../domain" }
pdms-shared-kernel = { path = "../shared-kernel" }
axum               = { workspace = true }
serde              = { workspace = true }
# KHÔNG có sqlx — api không biết về database
```

### 2.1 Chứng minh luật "enforce lúc compile" `[chạy]`

| Vi phạm | Thông báo thật |
|---|---|
| `api` gọi `pdms_infrastructure::foo()` mà không khai báo dependency | `error[E0433]: cannot find module or crate pdms_infrastructure in this scope` |
| `domain` thêm `pdms-infrastructure` (vòng) | `error: cyclic package dependency: package pdms-domain depends on itself` + in cả chuỗi vòng |
| Truy cập field private từ crate khác | `error[E0616]: field state of struct User is private` |

> [!important] Luật chỉ được thi hành **nếu bạn không khai báo dependency thừa**. Nếu ai đó thêm `pdms-infrastructure` vào `api/Cargo.toml` thì compiler vui vẻ. Thêm một test kiểm tra đồ thị từ `cargo metadata`:

```rust
// tests/architecture.rs (đặt ở apps/server hoặc crate riêng "arch-tests")
use std::process::Command;
use serde_json::Value;

#[test]
fn dependency_rules() {
    let out = Command::new(env!("CARGO"))
        .args(["metadata", "--format-version", "1", "--no-deps"]).output().unwrap();
    let m: Value = serde_json::from_slice(&out.stdout).unwrap();
    for p in m["packages"].as_array().unwrap() {
        let name = p["name"].as_str().unwrap();
        let deps: Vec<&str> = p["dependencies"].as_array().unwrap().iter()
            .filter_map(|d| d["name"].as_str()).filter(|n| n.starts_with("pdms-")).collect();
        match name {
            "pdms-domain" => assert!(!deps.contains(&"pdms-infrastructure") && !deps.contains(&"pdms-api"), "{name}: {deps:?}"),
            "pdms-api"    => assert!(!deps.contains(&"pdms-infrastructure"), "{name}: {deps:?}"),
            _ => {}
        }
    }
}
```

`cargo metadata --no-deps` trong workspace mẫu in đúng: `pdms-api -> [pdms-domain, pdms-shared-kernel]`, `pdms-domain -> [pdms-shared-kernel]`, `pdms-infrastructure -> [pdms-domain]`, `pdms-server -> [pdms-api, pdms-domain, pdms-infrastructure]` `[chạy]`; test `serde_json` bên trên là mã minh hoạ `[chưa chạy]` ở dạng test hoàn chỉnh.

### 2.2 Java mapping

| Java | Rust |
|---|---|
| Module Maven + `maven-enforcer` / ArchUnit | Crate + compiler + (tuỳ chọn) test `cargo metadata` |
| JPMS `module-info.java` `exports` | `pub` + `pub mod` trong `lib.rs` |
| `package-private` | `pub(crate)` / `pub(super)` / private |

---

## 3. Public API Design — `pub` vs `pub(crate)` vs Private

```rust
// crates/domain/src/entities/user.rs

// pub: visible everywhere
pub struct User {
    pub id: UserId,
    pub email: EmailAddress,
    // private — implementation detail
    created_at: chrono::DateTime<chrono::Utc>,
    // pub(crate) — visible trong crate này, không ra ngoài
    pub(crate) internal_state: UserState,
}

impl User {
    // Constructor — validate invariants
    pub fn new(email: EmailAddress) -> Result<Self, DomainError> {
        if email.is_blacklisted() {
            return Err(DomainError::BlacklistedEmail(email));
        }
        Ok(Self {
            id: UserId::new(),
            email,
            created_at: chrono::Utc::now(),
            internal_state: UserState::Active,
        })
    }
    
    // Getter — no setter! Domain state changes through domain methods
    pub fn created_at(&self) -> chrono::DateTime<chrono::Utc> {
        self.created_at
    }
    
    pub fn deactivate(&mut self) -> Result<(), DomainError> {
        if self.internal_state == UserState::Inactive {
            return Err(DomainError::AlreadyInactive);
        }
        self.internal_state = UserState::Inactive;
        Ok(())
    }
}

// crates/domain/src/lib.rs — explicit public API
pub mod entities;
pub mod repositories;
pub mod services;
mod internal;  // không public — implementation detail
```

> [!bug] Pitfall `[chạy]`: dùng field `pub(crate)`/private từ crate khác
> `error[E0616]: field state of struct User is private` (cả `created_at` private lẫn `pub(crate) state`). Đồng thời, struct có field private **không thể dựng bằng struct literal** từ crate khác (`User { email, .. }` → E0451) — buộc đi qua `User::new` giữ invariant.
> Lưu ý: `pub struct User { pub id, pub email }` cho phép crate khác **sửa trực tiếp `email`** và bỏ qua kiểm tra blacklist. Muốn bất biến mạnh hơn → để field private + getter, hoặc `#[non_exhaustive]`.

> [!tip] Java mapping
> `pub(crate)` ≈ `package-private` nhưng "package" ở đây là **cả crate**; Java không có mức "visible trong module nhưng không ra ngoài JAR" ngoài JPMS.

---

## 4. Feature Flags — Conditional Compilation

```toml
# Cargo.toml
[features]
default = ["postgres"]

postgres  = ["sqlx/postgres", "dep:sqlx"]
mysql     = ["sqlx/mysql", "dep:sqlx"]
redis     = ["dep:redis"]
metrics   = ["dep:prometheus"]
```

```rust
// Conditional compilation với cfg
#[cfg(feature = "postgres")]
pub mod postgres;

#[cfg(feature = "redis")]
pub mod redis_cache;

// Trong code:
#[cfg(feature = "metrics")]
fn record_metric(name: &str, value: f64) {
    prometheus::gauge!(name, value);
}

#[cfg(not(feature = "metrics"))]
fn record_metric(_name: &str, _value: f64) {}  // no-op

// Build với specific features:
// cargo build --features "redis,metrics"
// cargo test --no-default-features --features "postgres"
```

### 4.1 Hành vi đã kiểm chứng `[chạy]`

Crate mẫu: `[features] cache-json = ["dep:serde_json"]`, `serde_json` là `optional = true`.

- `#[cfg(feature = "redis-cache")]` **không khai báo trong `[features]`** → `warning: unexpected cfg condition value: redis-cache` + `expected values for feature are: cache-json and default`. Đây là lưới an toàn chống gõ nhầm tên feature (lint `unexpected_cfgs`).
- Với `dep:serde_json`, **không còn feature ngầm** tên `serde_json`: `cargo build --features serde_json` → `error: package … does not have feature serde_json … an optional dependency with that name exists, but the features table includes it with the "dep:" syntax so it does not have an implicit feature`. Đây là lý do nên dùng `dep:`.
- `--features cache-json` build OK; `cargo tree -e features` cho thấy cây feature.

> [!warning] Feature phải **additive**
> Cargo **hợp nhất (unify)** feature của mọi crate cùng build trong workspace: nếu `apps/server` bật `cache-json` của `infrastructure` thì mọi crate dùng `infrastructure` trong lần build đó đều thấy nó. Vì vậy **không dùng feature để chọn loại trừ nhau** (`postgres` *hoặc* `mysql`) — nếu cả hai bị bật cùng lúc build sẽ lỗi/hành vi khó đoán. `[mô hình]` (cơ chế đã nêu trong tài liệu Cargo; chưa dựng ví dụ lỗi).

### 4.2 Bài tập gốc "redis-cache": mẫu đúng

```toml
[features]
default = []                       # mặc định: in-memory cache, không kéo Redis vào build
redis-cache = ["dep:redis"]
[dependencies]
redis = { version = "0.27", optional = true }   # [chưa chạy] — kiểm tra phiên bản mới nhất khi dùng
```
```rust
pub trait Cache: Send + Sync { /* ... */ }
pub struct InMemoryCache { /* ... */ }
impl Cache for InMemoryCache { /* ... */ }
#[cfg(feature = "redis-cache")] pub mod redis_cache;       // impl Cache for RedisCache
```

### 4.3 `default-features = false` trong workspace `[chạy]`

Nếu `[workspace.dependencies]` khai báo `serde = "1"` (default bật) mà member ghi `serde = { workspace = true, default-features = false }` → `error: failed to load manifest … error inheriting serde from workspace root … default-features = false cannot override workspace's default-features`. Quy tắc: **tắt default-features phải làm ở entry của root**; member chỉ *thêm* feature.

---

## 5. Shared Kernel — Cross-crate Types

Bản cũ (giữ làm tài liệu, **có 3 lỗi**):

```rust
// crates/shared-kernel/src/lib.rs

/// Pagination request
#[derive(Debug, Deserialize)]
pub struct PageRequest {
    pub page: u32,
    pub size: u32,
}

impl PageRequest {
    pub fn offset(&self) -> u32 {
        (self.page.saturating_sub(1)) * self.size
    }
    pub fn limit(&self) -> u32 { self.size }
}

/// Typed page response
#[derive(Debug, Serialize)]
pub struct Page<T> {
    pub content: Vec<T>,
    pub total_elements: u64,
    pub total_pages: u64,
    pub page: u32,
    pub size: u32,
}

impl<T> Page<T> {
    pub fn new(content: Vec<T>, total: u64, req: &PageRequest) -> Self {
        let size = req.size as u64;
        Self {
            total_elements: total,
            total_pages: (total + size - 1) / size,
            page: req.page,
            size: req.size,
            content,
        }
    }
    
    pub fn map<U>(self, f: impl Fn(T) -> U) -> Page<U> {
        Page { content: self.content.into_iter().map(f).collect(), ..self }
    }
}

/// Typed ID — prevents mixing different entity IDs
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TypedId<T> {
    value: uuid::Uuid,
    _marker: std::marker::PhantomData<T>,
}

impl<T> TypedId<T> {
    pub fn new() -> Self {
        Self { value: uuid::Uuid::new_v4(), _marker: Default::default() }
    }
    pub fn from_uuid(id: uuid::Uuid) -> Self {
        Self { value: id, _marker: Default::default() }
    }
}
```

> [!bug] 3 lỗi đã tái hiện `[chạy]`
> 1. `..self` trong `map`:
>    ```
>    error[E0308]: mismatched types
>      |  Page { content: …collect(), ..self }
>      |                               ^^^^ expected `Page<U>`, found `Page<T>`
>    ```
>    *Nguyên nhân:* cú pháp struct-update lấy các field còn lại từ `self: Page<T>`, nhưng kết quả là `Page<U>` — kiểu cả struct phải trùng. *Sửa:* liệt kê tường minh từng field.
> 2. `#[derive(Clone, Copy, PartialEq, …)]` trên `TypedId<T>` sinh `impl<T: Copy> Copy …`. Với `struct NotClone;` (marker không Copy):
>    `let b = a; let _c = a;` → **`E0382: use of moved value a`**; `b == a` → **`E0369: binary operation == cannot be applied to type TypedId<NotClone>`**. *Sửa:* impl thủ công không ràng buộc `T`.
> 3. `size == 0` → panic `attempt to divide by zero`; `page = u32::MAX, size = u32::MAX` → panic `attempt to multiply with overflow` (debug; release âm thầm wrap).

Bản đã sửa & chạy test `[chạy]`:

```rust
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct PageRequest { pub page: u32, pub size: u32 }

impl PageRequest {
    /// OFFSET an toàn: None nếu tràn số.
    pub fn offset(&self) -> Option<u64> {
        (self.page.saturating_sub(1) as u64).checked_mul(self.size as u64)
    }
    pub fn limit(&self) -> u32 { self.size }
}

#[derive(Debug, Serialize)]
pub struct Page<T> {
    pub content: Vec<T>, pub total_elements: u64, pub total_pages: u64, pub page: u32, pub size: u32,
}

impl<T> Page<T> {
    pub fn new(content: Vec<T>, total: u64, req: &PageRequest) -> Self {
        let size = req.size.max(1) as u64;                 // tránh chia 0 (hoặc validate ở extractor)
        Self { total_elements: total, total_pages: total.div_ceil(size),
               page: req.page, size: req.size, content }
    }
    pub fn map<U>(self, f: impl Fn(T) -> U) -> Page<U> {
        Page {
            content: self.content.into_iter().map(f).collect(),
            total_elements: self.total_elements, total_pages: self.total_pages,
            page: self.page, size: self.size,
        }
    }
}

// TypedId: impl thủ công — không ép T: Copy/Eq/Hash
#[derive(Serialize, Deserialize)]
#[serde(transparent)]
pub struct TypedId<T> { value: uuid::Uuid, #[serde(skip)] _marker: std::marker::PhantomData<fn() -> T> }
impl<T> TypedId<T> {
    pub fn new() -> Self { Self { value: uuid::Uuid::new_v4(), _marker: Default::default() } }
    pub fn from_uuid(id: uuid::Uuid) -> Self { Self { value: id, _marker: Default::default() } }
    pub fn as_uuid(&self) -> uuid::Uuid { self.value }
}
impl<T> Clone for TypedId<T> { fn clone(&self) -> Self { *self } }
impl<T> Copy for TypedId<T> {}
impl<T> PartialEq for TypedId<T> { fn eq(&self, o: &Self) -> bool { self.value == o.value } }
impl<T> Eq for TypedId<T> {}
impl<T> std::hash::Hash for TypedId<T> { fn hash<H: std::hash::Hasher>(&self, h: &mut H) { self.value.hash(h) } }
impl<T> std::fmt::Debug for TypedId<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "TypedId({})", self.value) }
}
```

Kết quả test: `total_pages` = 0/1/1/2/10 cho `total` = 0/1/10/11/100 (size 10) — khớp `div_ceil`; `TypedId<NotClone>` giờ `Copy + Eq` và `Debug = TypedId(<uuid>)`. `#[serde(transparent)]` + `#[serde(skip)]` làm JSON chỉ còn chuỗi UUID. `PhantomData<fn() -> T>` giữ `TypedId<T>` luôn `Send + Sync` bất kể `T` (xem [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18]]).

> [!tip] Java mapping
> `Page<T>` ≈ Spring Data `Page<T>`/`Page.map(Function)`. `TypedId<T>` ≈ value-class kiểu `UserId`, nhưng không cần một class riêng cho mỗi entity; zero-cost (cùng kích thước `Uuid`).

---

## 6. Repository Pattern — Trait trong Domain, Impl trong Infrastructure

```rust
// crates/domain/src/repositories/user_repository.rs
use async_trait::async_trait;

#[async_trait]
pub trait UserRepository: Send + Sync {
    async fn find_by_id(&self, id: UserId) -> Result<Option<User>, DomainError>;
    async fn find_by_email(&self, email: &EmailAddress) -> Result<Option<User>, DomainError>;
    async fn save(&self, user: &User) -> Result<(), DomainError>;
    async fn delete(&self, id: UserId) -> Result<(), DomainError>;
    async fn find_all(&self, req: &PageRequest) -> Result<Page<User>, DomainError>;
}

// crates/infrastructure/src/postgres/user_repository.rs
pub struct PostgresUserRepository {
    pool: sqlx::PgPool,
}

#[async_trait]
impl UserRepository for PostgresUserRepository {
    async fn find_by_id(&self, id: UserId) -> Result<Option<User>, DomainError> {
        sqlx::query_as!(UserRow,
            "SELECT * FROM users WHERE id = $1",
            id.as_uuid()
        )
        .fetch_optional(&self.pool)
        .await
        .map_err(DomainError::from)?
        .map(User::try_from)
        .transpose()
    }
    // ...
}

// apps/server/src/main.rs — wire everything
async fn main() {
    let pool = create_pool(&config).await;
    
    // Inject concrete implementation
    let user_repo: Arc<dyn UserRepository> = Arc::new(
        PostgresUserRepository::new(pool)
    );
    
    let app_state = AppState { user_repo };
    // ...
}
```

### 6.1 Vì sao `#[async_trait]` ở đây? — đã thử `[chạy]`

```rust
// Native async fn in trait + Arc<dyn …>:
pub trait Repo: Send + Sync { async fn find(&self, id: u32) -> Option<String>; }
pub fn wire() -> std::sync::Arc<dyn Repo> { /* … */ }
// error[E0038]: the trait `Repo` is not dyn compatible
```

`async fn` gốc trả về `impl Future` ẩn (kiểu khác nhau cho mỗi impl) nên **không dyn-compatible**. Hai lựa chọn:

| Cách | Dùng khi | Chi phí |
|---|---|---|
| `#[async_trait]` + `Arc<dyn Repo>` | cần **runtime polymorphism / DI qua `dyn`** (bài này) | 1 `Box<dyn Future>` mỗi lần gọi (đã đo ở [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]]: 1000 call → 1000 allocation) |
| `fn find(&self, ..) -> impl Future<Output=..> + Send` + generic `Svc<R: Repo>` | **static dispatch**, wire ở `main` bằng generic | 0 allocation; `Svc<R>` lan truyền generic |

Cả hai biên dịch thành công trong workspace mẫu (`async-trait 0.1.92`). Với repository gọi DB (mili-giây) chi phí 1 allocation **không đáng kể** → `dyn` + `async_trait` hợp lý cho DI; chỉ cân nhắc generic ở hot path.

### 6.2 `query_as!` cần gì?
`sqlx::query_as!` kiểm tra SQL lúc compile ⇒ cần `DATABASE_URL` trỏ tới DB thật **hoặc** thư mục `.sqlx/` (`cargo sqlx prepare`) + `SQLX_OFFLINE=true` khi build CI. `[chưa chạy]` ở workspace mẫu (Postgres không bật). Chi tiết: [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx]].

### 6.3 Java mapping
`UserRepository` (trait trong domain) ≈ interface `UserRepository` của Spring Data / hexagonal *port*; `PostgresUserRepository` ≈ *adapter* JPA. `Arc<dyn …>` ≈ bean được inject qua interface.

---

## 7. Testing Across Workspace

```rust
// Unit tests trong domain (không cần DB)
// crates/domain/src/entities/user.rs
#[cfg(test)]
mod tests {
    use super::*;
    
    #[test]
    fn cannot_create_user_with_blacklisted_email() {
        let email = EmailAddress::parse("spam@blacklist.com").unwrap();
        assert!(User::new(email).is_err());
    }
}

// Integration tests với real DB
// crates/infrastructure/tests/user_repository_test.rs
#[sqlx::test(migrations = "../../migrations")]
async fn test_save_and_find_user(pool: PgPool) {
    let repo = PostgresUserRepository::new(pool);
    
    let user = User::new(EmailAddress::parse("test@example.com").unwrap()).unwrap();
    repo.save(&user).await.unwrap();
    
    let found = repo.find_by_id(user.id).await.unwrap();
    assert_eq!(found.unwrap().email, user.email);
}

// cargo test để chạy tất cả tests trong workspace
// cargo test -p pdms-domain  để chỉ test một crate
```

Đã chạy `[chạy]`: `cargo test -p pdms-shared-kernel -- --nocapture` (4 test, kể cả bắt panic bằng `catch_unwind`). `#[sqlx::test]` cần Postgres + `DATABASE_URL` → `[chưa chạy]` ở phiên này. Mẹo: `-- --nocapture` để thấy `println!`; `cargo test --workspace`; `cargo test -p <crate> <tên_test>`.

---

## 8. Build Time — Cải thiện build/compile

```toml
# .cargo/config.toml
[build]
# Dùng mold linker — 5-10x nhanh hơn lld trên Linux
linker = "clang"
rustflags = ["-C", "link-arg=-fuse-ld=mold"]

# Hoặc dùng sccache — cache compilation artifacts
[env]
RUSTC_WRAPPER = "sccache"
```

> [!bug] Đính chính (đã đo) — hai cấu hình trên có vấn đề
> | Cấu hình | Kết quả thật `[chạy]` | Sửa |
> |---|---|---|
> | `[env] RUSTC_WRAPPER = "…"` | **Wrapper chạy 0 lần** (`[env]` chỉ đặt biến môi trường cho *build script/rustc con*, cargo không đọc nó để chọn wrapper) | `[build] rustc-wrapper = "sccache"` → wrapper chạy **35 lần** cho 1 lần build sạch |
> | `-C link-arg=-fuse-ld=mold` khi **chưa cài mold** | `error: linking with cc failed … collect2: fatal error: cannot find 'ld'` | Cài mold trước, hoặc bỏ cờ |
> | "mold 5–10× nhanh hơn lld" | **Không có nguồn**; rustc 1.97.0 đã dùng `-B…/gcc-ld -fuse-ld=lld` mặc định trên x86_64-linux-gnu; mold chưa cài nên chưa đo | Tự đo: `cargo build --timings`, so link time `[chưa chạy]` |
> Cũng lưu ý `linker = "clang"` + `-fuse-ld=mold` là *thêm* một cờ cuối; cờ cuối thắng.

```bash
# Workspace build strategies:

# Build chỉ crate bạn đang làm việc (fast):
cargo build -p pdms-api

# Build tất cả (CI):
cargo build --workspace

# Check mà không compile binary (fastest):
cargo check --workspace

# Clean chỉ một crate:
cargo clean -p pdms-infrastructure

# Dependency graph:
cargo tree -p pdms-api  # xem tất cả dependencies

# Detect unused dependencies:
cargo install cargo-udeps
cargo udeps --workspace
```

- `cargo tree -p pdms-api --depth 2` `[chạy]` in cây phụ thuộc đúng như luật §2.
- `cargo tree -d` liệt kê crate bị **trùng phiên bản** (dấu hiệu build phình); workspace mẫu không có.
- `cargo udeps` **yêu cầu nightly** `[chưa chạy]`; chạy được trên stable: `cargo install cargo-machete` / `cargo-shear` `[chưa chạy]`.
- `cargo build --timings` sinh báo cáo HTML thời gian từng crate (đã có trong cargo).

### 8.1 Đo phạm vi rebuild khi sửa từng crate `[đo]`

Workspace mẫu: `server → {api, infrastructure} → domain`.

| Sửa | Crate được biên dịch lại |
|---|---|
| `api` (thêm comment) | `pdms-api`, `pdms-server` |
| `domain` (thêm comment, **không đổi API**) | `pdms-domain`, `pdms-api`, `pdms-infrastructure`, `pdms-server` |
| `domain` (đổi chữ ký) | cùng 4 crate |

⇒ Crate **lá/trên cao** rẻ khi sửa; crate **nền** (`domain`, `shared-kernel`) sửa là kéo cả cây. Hệ quả thiết kế: giữ `domain`/`shared-kernel` **nhỏ và ổn định**, đưa code hay đổi (handlers, DTO) lên crate trên.

```mermaid
flowchart LR
    subgraph "sửa domain"
      D2[domain] --> A2[api] --> S2[server]
      D2 --> I2[infrastructure] --> S2
    end
    subgraph "sửa api"
      A3[api] --> S3[server]
    end
```

---

## 9. Java Multi-module vs Rust Workspace

| | Java Maven Multi-module | Rust Workspace |
|---|---|---|
| Dependency boundary | `package-private` (runtime) / JPMS | `pub`/`pub(crate)` (compile time) |
| Circular deps | Detected at build | **Cấm bởi cargo** (`cyclic package dependency`) `[chạy]` |
| Shared versions | `<dependencyManagement>` | `[workspace.dependencies]` |
| Shared metadata | `<parent>` | `[workspace.package]` (`field.workspace = true`) |
| Shared lint rules | Checkstyle config | `[workspace.lints]` + `[lints] workspace = true` |
| Build unit | Module JAR | Crate `.rlib` |
| Incremental build | Rebuild if parent changes | Rebuild crate đổi **và mọi crate phụ thuộc** (không có "early cutoff" ở mức crate) `[đo]` |
| Cross-crate tests | Test in parent module | `tests/` directory per crate |
| Feature flags | Maven profiles | Cargo features (additive, unify) |
| Binary separation | Executable JAR | `[[bin]]` or `apps/` crates |
| MSRV | `<maven.compiler.release>` | `rust-version` — cargo từ chối toolchain cũ `[chạy]` |

---

## 10. PDMS example — gắn vào miền thật
PDMS (quản lý hồ sơ vật lý) có thể tách:
- `pdms-domain`: `Document`, `Folder`, `Custodian` (người giữ), `DocumentStatus`, trait `DocumentRepository`, `CustodyRepository` — **không** I/O.
- `pdms-infrastructure`: `PostgresDocumentRepository` (sqlx), `KafkaEventPublisher` (rdkafka) — thực thi trait của domain ([[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]], [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka|Bài 14]]).
- `pdms-api`: Axum handlers/DTO/extractor ([[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]], [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]), **không** biết sqlx.
- `apps/server`, `apps/worker` (Kafka consumer): nơi duy nhất "biết hết" và ráp DI.

Luật phụ thuộc kiểm bằng test `cargo metadata` (§2.1) trong CI để không ai vô tình để `api → infrastructure`. Liên hệ [[MOC-PDMS]] (Applied) và [[MOC-System-Design]] (Clean Architecture).

---

## 11. Pitfall tổng hợp (lỗi/thông báo thật → nguyên nhân → sửa)

| # | Thông báo | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `E0433: cannot find module or crate pdms_infrastructure` | Chưa khai báo dependency (luật hoạt động) | Đừng thêm; đưa trait vào domain |
| 2 | `cyclic package dependency` | A→B→A | Rút trait/kiểu chung về `domain`/`shared-kernel` |
| 3 | `error inheriting X from workspace root … workspace.dependencies.X` | Quên khai báo ở root | Thêm vào `[workspace.dependencies]` |
| 4 | `default-features = false cannot override workspace's default-features` | Tắt default ở member | Tắt ở entry root |
| 5 | `virtual workspace defaulting to resolver = "1"` | Thiếu `resolver` ở virtual workspace | `resolver = "3"` |
| 6 | `rustc X is not supported by the following packages` | `rust-version` > toolchain | Nâng toolchain hoặc hạ MSRV có kiểm chứng |
| 7 | `E0616 field … is private` | Dùng field private/`pub(crate)` từ crate khác | Dùng getter/constructor |
| 8 | `E0308 expected Page<U>, found Page<T>` | `..self` đổi tham số kiểu | Liệt kê field |
| 9 | `E0382`/`E0369` trên `TypedId<Marker>` | `derive` ép bound lên `T` | `impl` thủ công, `PhantomData<fn() -> T>` |
| 10 | panic `attempt to divide by zero` / `multiply with overflow` | `size = 0`, `page×size` tràn | `div_ceil`, `max(1)`, `checked_mul` |
| 11 | `E0038 the trait … is not dyn compatible` | `async fn` gốc + `dyn` | `#[async_trait]` hoặc generic |
| 12 | `unexpected cfg condition value: …` | Gõ sai/chưa khai báo feature | Khai báo trong `[features]` |
| 13 | `package … does not have feature serde_json` | `dep:` ẩn feature ngầm | Dùng tên feature do bạn đặt |
| 14 | wrapper không chạy | Đặt trong `[env]` | `[build] rustc-wrapper` |
| 15 | `cannot find 'ld'` | Ép `-fuse-ld=mold` khi chưa cài | Cài mold hoặc bỏ cờ |

---

## 12. Bài tập (3 mức)

**Mức 1 — Nhớ**
1. Kể tên 4 mục kế thừa được từ root (`[workspace.package]`, `.dependencies`, `.lints`, `[profile]` ở root).
2. `pub`, `pub(crate)`, private khác nhau thế nào? Mức nào tương đương `package-private` của Java?
3. Vì sao dùng `dep:serde_json` thay vì để feature ngầm?

**Mức 2 — Hiểu**
4. Giải thích vì sao sửa `domain` rebuild cả `api` dù không đổi API (gợi ý: cargo dựa trên fingerprint của rlib/file).
5. Vì sao `TypedId<T>` dùng `PhantomData<fn() -> T>` thay `PhantomData<T>`? Điều gì xảy ra với `Send` nếu `T = Rc<_>`?
6. Khi nào chọn `#[async_trait]` + `dyn`, khi nào chọn generic + `impl Future + Send`?

**Mức 3 — Áp dụng (3 bài gốc, làm rõ hơn)**
7. Convert PDMS project sang workspace 4 crate: `pdms-domain`, `pdms-infrastructure`, `pdms-api`, `pdms-app`. Verify domain không import infrastructure **bằng test `cargo metadata`** (§2.1), và chứng minh test fail khi bạn cố tình thêm dependency sai.
8. Thêm feature flag `redis-cache` — chỉ compile Redis khi bật; mặc định in-memory. Chứng minh bằng `cargo tree -e features` rằng `redis` không có trong cây mặc định.
9. Viết `Page<T>` ở shared-kernel với `map()` (đúng, không `..self`), dùng cho cả `Page<UserDto>` (API) và `Page<User>` (domain); thêm test cho `size = 0` và tràn `offset`.

> [!hint]- Gợi ý (mở khi bị kẹt)
> - (4) Cargo biên dịch lại crate phụ thuộc khi artifact (rlib/metadata) của dependency đổi; thêm comment làm mtime/hash đổi → rebuild.
> - (5) `*mut`/`fn() -> T` trick: `fn() -> T` luôn `Send + Sync + Copy` bất kể `T`; `PhantomData<Rc<_>>` làm struct `!Send`.
> - (7) Dùng `cargo metadata --no-deps` (không `--no-deps` sẽ kèm cả crates.io).

**Tự kiểm tra:**
- [ ] Tôi dựng được workspace dùng `members = ["crates/*", "apps/*"]`, `resolver = "3"`, `[workspace.package]`.
- [ ] Tôi chứng minh được luật phụ thuộc bằng test, không chỉ bằng quy ước.
- [ ] Tôi biết `..self` đổi kiểu không dùng được và `derive` đặt bound lên `T`.
- [ ] Tôi đặt `rustc-wrapper` đúng chỗ và không tin con số mold/lld không có nguồn.
- [ ] Tôi biết feature là *additive* và bị unify trong workspace.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15: Testing]]
- [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16: Docker deployment]]
- [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18: PhantomData & derive bounds]]
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: async_trait vs native]]
- [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency|Bài 22: Concurrency]]
- [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b: Cargo build system]] → tiếp theo
- [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c: CI, MSRV, fuzzing]]
- [[MOC-PDMS]] — Applied: PDMS workspace structure
- [[MOC-System-Design]] — Clean Architecture mapping

---
*Nhãn xác minh: `[chạy]` đã chạy trên workspace thật (cargo 1.97.0); `[đo]` số đo thật; `[mô hình]` lập luận theo tài liệu Cargo, chưa dựng ví dụ; `[chưa chạy]` Postgres/Kafka/mold/sccache/udeps.*
