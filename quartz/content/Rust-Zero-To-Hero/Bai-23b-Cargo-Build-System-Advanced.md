---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-22
rust_checked: 1.97.0
prerequisites: ["Bai-23-Workspace-Architecture"]
tags: [depth-pass, rust, cargo, build, semver, features, profile, build-rs]
---

# Bài 23b: Cargo & Build System nâng cao — Vượt qua `Cargo.toml` cơ bản

> [!info] Phiên bản & phạm vi kiểm chứng
> Kiểm chứng 22/12/2026 với **cargo/rustc 1.97.0**, máy **2 core x86-64**. Nhãn: `[chạy]` đã chạy ra kết quả như mô tả, `[đo]` số đo thật (có nêu nhiễu), `[nguồn]` lấy từ tài liệu chính thức, `[chưa chạy]` chưa kiểm chứng. Phiên bản crate (crates.io 22/12/2026): `sqlx 0.9.1`, `prometheus 0.14.0`, `tonic 0.14.11`, `tonic-prost-build 0.14.11`, `cc 1.15.0`, `regex` (bản mới nhất khi `cargo add`).

Chào Chuyên gia Java, Bài 23 đã cho bạn workspace & crate design (tương đương multi-module Maven/Gradle). Phần này lấp nốt các cơ chế Cargo mà bạn sẽ chạm hàng ngày trong dự án production: semver resolution, feature flags, build profile tuning, `build.rs` — tương đương phần "dependency management" và "build optimization" mà Maven/Gradle xử lý khá khác.

**Mục tiêu:** đọc đúng ký hiệu version; hiểu *resolver* chọn phiên bản thế nào (kể cả MSRV-aware); biết feature được **hợp nhất** ra sao; chọn profile dựa trên **số đo** thay vì truyền thuyết; viết `build.rs` đúng cú pháp hiện đại.
**Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture|Bài 23]].

> [!warning] Đính chính so với bản 22/08/2026
> Nội dung cũ được giữ; các điểm sau đã sửa:
> 1. **"Major `0.x.y` coi `y` như breaking change" — SAI.** Với `0.x.y` thì **`x` (minor)** là phần breaking; `y` là bản vá tương thích. Chỉ `0.0.y` mới coi `y` là breaking. Đã chạy bằng crate `semver` (§1.2).
> 2. **"Commit `Cargo.lock` cho binary, thường KHÔNG commit cho library"** — là lời khuyên cũ. Cargo book (FAQ) hiện **không phân biệt**: `cargo new` theo dõi `Cargo.lock` mặc định và việc commit "tuỳ nhu cầu của package"; lock **không ảnh hưởng consumer** của library (chỉ `Cargo.toml` ảnh hưởng) `[nguồn]` (§1.3).
> 3. **"`lto = "fat"` + `codegen-units = 1` build chậm hơn x2-3 lần"** — không có nguồn. Đo thật: build sạch **13.8 s → 22.7 s (~1.65×)**; runtime **không cải thiện đáng kể** trong bài đo này; kích thước nhỏ hơn ~27% (§3.2).
> 4. **Ví dụ `sqlx = "0.8"`, `prometheus = "0.13"`** đã lỗi thời → `sqlx 0.9.1`, `prometheus 0.14.0`. `tonic_build::compile_protos` → từ Tonic 0.14, codegen prost ở crate **`tonic-prost-build`** (§4.4).
> 5. **`println!("cargo:rerun-if-changed=…")` (một dấu hai chấm)** là cú pháp cũ; cú pháp hiện đại là **`cargo::`** (hai dấu hai chấm, từ Rust 1.77) và có thêm `cargo::rustc-check-cfg`. Cả hai vẫn chạy `[chạy]` (§4).
> 6. Thiếu: **MSRV-aware resolver (`resolver = "3"`)**, `rust-version`, `cargo update --precise/--ignore-rust-version`, ràng buộc *edition 2024 ⇒ `rust-version ≥ 1.85`*, `panic = "abort"` bị bỏ qua khi `cargo test`.
> 7. Câu "feature unification: không có feature riêng cho từng consumer" **đúng cho cùng một build**, nhưng với `resolver = "2"/"3"` cargo **không** unify feature của *build-dependencies/proc-macro* và *dev-dependencies* vào build thường `[nguồn]` (§2.3).

---

## 1. Semver Resolution — dấu `^`, `~`, `=` nghĩa là gì

```mermaid
flowchart LR
    T["Cargo.toml<br/>yêu cầu (range)"] --> R{{Resolver}}
    I[(crates.io index)] --> R
    M["rust-version (MSRV)<br/>nếu resolver = 3"] --> R
    L["Cargo.lock cũ<br/>(ưu tiên giữ)"] --> R
    R --> NL["Cargo.lock<br/>phiên bản CHÍNH XÁC"]
    NL --> B[cargo build]
```

```toml
[dependencies]
serde = "1.0.200"      # ngầm hiểu = "^1.0.200" → cho phép >=1.0.200, <2.0.0
tokio = "~1.38"        # cho phép >=1.38.0, <1.39.0 — chặt hơn, chỉ patch update
axum = "=0.7.5"        # CHÍNH XÁC 0.7.5, không tự update — dùng khi cần pin tuyệt đối
```

Mặc định (không ký hiệu) là **caret requirement** (`^`) — khác Maven (mặc định version cố định tuyệt đối trừ khi bạn khai báo range). Rust theo semver nghiêm ngặt: ~~major version 0 (`0.x.y`) coi `y` như breaking change~~ → **với `0.x.y`, `x` là phần được coi là breaking** (xem bảng), còn từ `1.0.0` trở đi chỉ major version mới breaking.

### 1.1 Bảng ký hiệu (đã kiểm chứng bằng crate `semver`) `[chạy]`

| Yêu cầu | Khớp | Không khớp |
|---|---|---|
| `1.0.200` (= `^1.0.200`) | `1.9.0` | `2.0.0`, `1.0.199` |
| `~1.38` | `1.38.9` | `1.39.0` |
| `=0.7.5` | — | `0.7.6` |
| `0.7.5` (= `^0.7.5`) | `0.7.9` | **`0.8.0`** |
| `0.0.3` (= `^0.0.3`) | `0.0.3` | `0.0.4` |
| `0.3` | `0.3.9` | `0.4.0` |
| `1` | `1.99.0` | — |
| `*` | `9.0.0` | — |
| `>=1.2, <1.5` | `1.4.9` | — |

> [!bug] Pitfall (đã sửa lời sai): "0.x thì y là breaking"
> Hệ quả thực tế: `axum = "0.7"` **không bao giờ** tự lên `0.8` — nâng cấp luôn là thao tác chủ động (xem [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51]]). Nhưng `0.7.5 → 0.7.9` thì tự động.

### 1.2 `Cargo.lock` và cách nâng cấp có kiểm soát

```bash
cargo update                         # cập nhật tất cả theo range trong Cargo.toml
cargo update -p tokio                # chỉ một crate
cargo update -p tokio --precise 1.53.4   # hạ/pin về đúng phiên bản (dùng khi 1.55 gây lỗi)
cargo tree -i tokio                  # ai kéo tokio vào? (inverse)
cargo tree -d                        # crate bị trùng nhiều phiên bản
```

### 1.3 Có commit `Cargo.lock` không?

Quy tắc cũ ("app có, library không") đã **lỗi thời**: Cargo FAQ hiện nói quyết định *tuỳ package*; `cargo new` mặc định để lock trong version control; lock **chỉ ảnh hưởng build của chính bạn** (CI, test) chứ không ảnh hưởng người dùng library (họ có lock riêng) `[nguồn]`. Với **application/service như PDMS**: **luôn commit** (build tái lập) và build CI bằng `cargo build --locked` (lỗi nếu lock cần đổi). Với library: commit để CI ổn định, nhưng **test thêm với bản mới nhất** (`cargo update` trong một job riêng) để biết trước breakage cho consumer.

`Cargo.lock` ghi lại version **chính xác** đã resolve — commit file này vào git cho binary/application (đảm bảo build reproducible), nhưng ~~thường KHÔNG commit cho library crate (để downstream tự resolve theo constraint của họ)~~ (giữ câu gốc để đối chiếu; xem đính chính trên).

### 1.4 MSRV-aware resolver — đã chạy `[chạy]`

`rust-version` trong `[package]` khai báo toolchain tối thiểu. Với **`resolver = "3"`** cargo **ưu tiên phiên bản phụ thuộc tương thích với `rust-version`** của bạn; với `resolver = "2"` thì lấy bản mới nhất bất chấp MSRV.

Thử trên cùng manifest (`edition = "2021"`, `rust-version = "1.75"`, `tokio = "1"`, `clap = "4"`):

| Resolver | `tokio` | `clap` | Thông điệp |
|---|---|---|---|
| `2` | 1.55.0 | **4.6.10** | `Locking 17 packages to latest compatible versions` |
| `3` | **1.53.4** | **4.5.61** | `Locking 17 packages to latest Rust 1.75 compatible versions` · `Adding clap v4.5.61 (available: v4.6.10, requires Rust 1.85)` |

Muốn bỏ qua có chủ đích: `cargo update --ignore-rust-version` (→ `Updating clap v4.5.61 -> v4.6.10`).

> [!bug] Pitfall `[chạy]`: edition 2024 ⇒ `rust-version ≥ 1.85`
> `edition = "2024"` + `rust-version = "1.75"` → `error: rust-version 1.75 is incompatible with the version (1.85.0) required by the specified edition (2024)`. Muốn MSRV thấp hơn 1.85 thì phải ở edition ≤ 2021.

**Java mapping:** `<maven.compiler.release>` chỉ chặn *compile*; không có thứ gì tự **hạ phiên bản thư viện** theo JDK. Resolver MSRV-aware của Cargo làm điều đó.

---

## 2. Feature Flags — biên dịch có điều kiện, tối ưu binary size

Đây là cơ chế mạnh hơn Maven profile nhiều — features có thể bật/tắt từng phần code trong CHÍNH crate của bạn lẫn dependency:

```toml
[features]
default = ["postgres"]
postgres = ["dep:sqlx", "sqlx/postgres"]
mysql = ["dep:sqlx", "sqlx/mysql"]
full = ["postgres", "mysql", "metrics"]
metrics = ["dep:prometheus"]

[dependencies]
sqlx = { version = "0.8", optional = true, default-features = false }   # → 0.9.1 hiện tại
prometheus = { version = "0.13", optional = true }                        # → 0.14.0 hiện tại
```

```rust
#[cfg(feature = "metrics")]
fn record_latency(ms: u64) {
    // chỉ compile khi feature "metrics" được bật
}
```

```bash
cargo build --features postgres,metrics
cargo build --no-default-features --features mysql
```

### 2.1 Feature unification (hợp nhất)

**Feature unification** là điểm dễ gây bug nhất: nếu 2 crate trong cùng dependency tree bật 2 feature set khác nhau của cùng 1 dependency, Cargo **hợp nhất (union)** chúng cho toàn bộ build — không có "feature riêng cho từng consumer". Đây là lý do design nguyên tắc "features nên additive, không nên loại trừ lẫn nhau" (tránh feature A tắt hành vi mà feature B cần).

```mermaid
flowchart TD
    A["crate A: dep X features=[f1]"] --> X
    B["crate B: dep X features=[f2]"] --> X
    X["X được build MỘT lần với f1 ∪ f2"]
```

### 2.2 Đã kiểm chứng ở workspace mẫu (xem Bài 23 §4) `[chạy]`

- `dep:serde_json` ⇒ **không** còn feature ngầm tên `serde_json` (`--features serde_json` → `does not have feature serde_json … "dep:" syntax`).
- `#[cfg(feature = "tên-chưa-khai-báo")]` ⇒ `warning: unexpected cfg condition value` (lint `unexpected_cfgs` liệt kê các feature hợp lệ).
- Workspace: `serde = { workspace = true, default-features = false }` khi root không tắt default → **error** `default-features = false cannot override workspace's default-features`; phải tắt ở entry root.

### 2.3 Resolver 2/3 tách một số feature `[nguồn]`
Từ `resolver = "2"`: feature của **build-dependencies / proc-macros** và **dev-dependencies** (khi không build target dùng chúng) **không** bị unify vào build thường; feature theo target không dùng cũng không bật. Hệ quả: `cargo build` và `cargo test` có thể build cùng crate với **hai tập feature khác nhau** (→ build lại). Chỉ mô tả theo tài liệu; chưa dựng ví dụ tái hiện `[chưa chạy]`.

### 2.4 Công cụ
`cargo tree -e features` xem cây feature; `cargo hack --each-feature` kiểm tra từng feature biên dịch được `[chưa chạy]` (không cài). Quy tắc thực hành: **mọi feature phải additive**; không đặt `postgres` và `mysql` "loại trừ nhau" bằng `compile_error!` — hợp nhất có thể bật cả hai.

---

## 3. Build Profile Tuning — kiểm soát trade-off compile time vs runtime performance

```toml
[profile.release]
opt-level = 3        # 0-3, hoặc "s"/"z" (tối ưu size). Mặc định release = 3
lto = "fat"          # Link-Time Optimization: true/"fat"/"thin"/false — tối ưu xuyên crate boundary
codegen-units = 1    # mặc định 16; =1 chậm compile hơn nhưng optimize tốt hơn (ít song song hóa compile)
panic = "abort"      # bỏ unwinding, binary nhỏ hơn & nhanh hơn, nhưng mất khả năng catch_unwind
strip = true         # loại bỏ debug symbol khỏi binary cuối

[profile.dev]
opt-level = 1        # tăng nhẹ so với mặc định 0, giúp test nhanh hơn mà debug vẫn ổn
```

Đây là công cụ tương đương "JIT tuning flags" của JVM nhưng ở **compile-time** — vì Rust compile ra native code thẳng, không có runtime JIT để tối ưu về sau. Với service như PDMS chạy trên EKS, `lto = "fat"` + `codegen-units = 1` cho binary release chậm build hơn đáng kể (~~có thể x2-3 lần~~ → xem số đo) đổi lấy runtime nhanh hơn — nên thường chỉ áp dụng cho profile `release`, không áp cho `dev`.

### 3.1 Giải thích từng núm

| Núm | Làm gì | Cái giá |
|---|---|---|
| `opt-level` 0–3, `s`, `z` | Mức tối ưu LLVM; `s/z` ưu tiên kích thước | `z` chậm hơn ở hot loop (đo bên dưới) |
| `lto` | Tối ưu **xuyên crate** lúc link. `false` = chỉ "thin-local" trong crate; `"thin"` = song song, rẻ; `"fat"` = toàn chương trình, đắt | thời gian build, RAM |
| `codegen-units` | Số mảnh LLVM chạy song song; `1` cho phép inline/tối ưu xuyên mảnh | mất song song hoá |
| `panic = "abort"` | Không unwinding: binary nhỏ hơn | mất `catch_unwind`; panic = chết process |
| `strip` | Bỏ symbol/debuginfo | mất backtrace có tên |

### 3.2 Số đo thật `[đo]`

Ứng dụng đo: `regex` (200 000 dòng text, `captures_iter`) + `fib(38)` đệ quy + sort 5M `u32`. Mỗi cấu hình build **sạch**, 2 core; runtime lấy **min của 8 lần chạy cho từng phép đo** (máy dùng chung nên dao động ±15%).

| Cấu hình | Build | Kích thước | regex | fib(38) | sort 5M |
|---|---|---|---|---|---|
| mặc định release | 13.8 s | 2 789 048 B | 60.0 ms | 90.0 ms | 114.3 ms |
| `codegen-units=1` | 12.6 s | 2 138 936 B | 59.2 | 90.4 | 118.5 |
| `lto="thin"` | 14.5 s | 2 791 144 B | 59.3 | 75.5 | 112.5 |
| `lto="fat"` + cgu=1 | **22.7 s** | 2 027 336 B | 60.5 | 75.7 | 117.4 |
| fat + cgu=1 + `panic=abort` + `strip` | 23.5 s | **1 748 584 B** | 59.5 | 90.2 | 122.9 |
| `opt-level="z"` + `strip` | 10.5 s | 1 953 264 B | **109.5** | 113.1 | 129.2 |

**Đọc kết quả (thận trọng):**
- Fat LTO + cgu=1 tốn **~1.65×** thời gian build (không phải 2–3×), nhỏ hơn **~27%**, **runtime gần như không đổi** ở bài đo này. Hiệu ứng `fib` (75 vs 90 ms) xuất hiện cả ở `thin` lẫn `fat`, nhưng biến mất ở cấu hình `abort+strip` dù cùng LTO ⇒ nhiều khả năng là **căn chỉnh/inlining** của một hàm đệ quy, **không** phải bằng chứng LTO nhanh hơn — đừng đọc quá mức.
- `opt-level="z"`: `regex` **chậm ~1.8×** (109.5 vs 60.0 ms) — chỉ dùng khi kích thước quan trọng hơn tốc độ.
- `[chưa chạy]`: ứng dụng thật nhiều crate (axum + sqlx + tonic) mới là nơi LTO thường có ích; hãy **đo trên chính service của bạn** (`cargo build --release --timings` + benchmark tải) trước khi bật `fat` ở CI.

> [!tip] Công thức thực dụng cho service (PDMS trên EKS)
> `[profile.release] lto = "thin"`, `codegen-units = 16` (mặc định) cho CI nhanh; bật `fat`+`cgu=1`+`strip` ở profile riêng `[profile.dist]` (kế thừa release) chỉ cho bản phát hành cuối: 
> ```toml
> [profile.dist]
> inherits = "release"
> lto = "fat"
> codegen-units = 1
> strip = true
> ```
> `cargo build --profile dist` `[chưa chạy]` ở phiên này (cú pháp theo tài liệu).

### 3.3 `panic = "abort"` — bẫy `[chạy]`
- Với `CARGO_PROFILE_DEV_PANIC=abort`, `catch_unwind` **không còn bắt được** panic: chương trình in `LINES=…` rồi **chết** trước dòng "đã bắt".
- Nhưng **`cargo test` bỏ qua `panic = "abort"`** trong profile (test harness cần unwinding): với `[profile.dev] panic="abort"` thì `cargo test` vẫn chạy và `catch_unwind` trong test **vẫn bắt được** (test pass) — nghĩa là test **không phản ánh** hành vi `abort` ở production. Test hành vi abort bằng integration test chạy binary thật.
- Tokio tự bắt panic trong task (`JoinError`) *chỉ khi có unwinding*; với `abort`, một panic trong **bất kỳ** task nào giết cả process.

### 3.4 Java mapping
JVM tối ưu *lúc chạy* (JIT, PGO ngầm), nên "tuning" là cờ `-XX`. Rust tối ưu *lúc build*: cùng binary mọi nơi, không warm-up, nhưng muốn PGO phải làm tường minh (`-C profile-generate/use`, `cargo-pgo`) `[chưa chạy]`.

---

## 4. `build.rs` — Build Script

Chạy TRƯỚC khi crate của bạn compile — dùng để generate code, compile C library đi kèm (`cc` crate), hoặc set biến môi trường/cfg cho compiler:

```rust
// build.rs (đặt ở root, ngang hàng Cargo.toml)
fn main() {
    println!("cargo:rerun-if-changed=proto/service.proto");
    // ví dụ thực tế: tonic_build::compile_protos("proto/service.proto").unwrap();
    // -> sinh code Rust từ file .proto TRƯỚC khi crate chính compile
}
```

Đây chính là cơ chế đứng sau Bài 28 (Tonic gRPC) — `.proto` file được `build.rs` compile thành Rust struct/trait tự động mỗi lần bạn build, tương tự Maven protobuf-plugin nhưng tích hợp thẳng vào quy trình `cargo build` không cần plugin riêng.

### 4.1 Cú pháp hiện đại & kết quả đã chạy `[chạy]`

```rust
// build.rs — cú pháp `cargo::` (hai dấu hai chấm, Rust ≥ 1.77)
use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo::rerun-if-changed=data/in.txt");          // chỉ chạy lại khi file này đổi
    println!("cargo::rerun-if-env-changed=BS_MODE");          // hoặc khi biến môi trường đổi
    println!("cargo::rustc-check-cfg=cfg(has_data)");         // khai báo cfg tự đặt → tránh cảnh báo unexpected_cfgs
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());    // thư mục ghi file sinh ra
    println!("cargo::warning=OUT_DIR={}", out.display());
    let data = fs::read_to_string("data/in.txt").unwrap_or_default();
    fs::write(out.join("gen.rs"), format!("pub const LINES: usize = {};\n", data.lines().count())).unwrap();
    if !data.is_empty() { println!("cargo::rustc-cfg=has_data"); }
    println!("cargo::rustc-env=BS_GIT=abc123");               // truy cập bằng env!("BS_GIT")
}
```

```rust
// src/main.rs
include!(concat!(env!("OUT_DIR"), "/gen.rs"));
fn main() { println!("LINES={} git={} has_data={}", LINES, env!("BS_GIT"), cfg!(has_data)); }
```

Quan sát:
- Lần 1: `warning: bs@0.1.0: OUT_DIR=/…/target/debug/build/bs-<hash>/out` → `LINES=3 git=abc123 has_data=true`.
- Lần 2 (không đổi gì): `Finished … in 0.00s`; **build.rs không chạy lại** (cảnh báo được cargo phát lại từ cache).
- Sau khi sửa `data/in.txt` (thêm dòng): `LINES=4` — **chạy lại đúng nhờ `rerun-if-changed`**.
- Cú pháp cũ `cargo:rerun-if-changed` (một dấu hai chấm) **vẫn chạy** không cảnh báo; dùng `cargo::` cho code mới.

> [!bug] Pitfall: quên `rerun-if-changed`
> Nếu build script **không** in bất kỳ `rerun-if-*` nào, cargo chạy lại build.rs khi **bất kỳ file nào trong package** đổi → build chậm không rõ lý do. Luôn khai báo phạm vi.

### 4.2 Quy tắc
- Ghi file sinh ra **chỉ vào `OUT_DIR`**, không ghi vào `src/` (làm bẩn git, phá build trên FS read-only).
- `build.rs` chạy trên **máy build** (host), không phải target — khi cross-compile, đừng giả định hệ điều hành đích.
- `[build-dependencies]` (vd. `cc`, `tonic-prost-build`) tách khỏi `[dependencies]` (xem §2.3).

### 4.3 Biên dịch C kèm theo
`cc` crate (`cc 1.15.0`) gọi `cc::Build::new().file("mylib.c").compile("mylib")` trong build.rs — đã dùng thật ở [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19]] (build `mylib.c` rồi liên kết).

### 4.4 Protobuf/gRPC
Từ Tonic **0.14** (`tonic 0.14.11`), phần sinh code prost nằm ở crate **`tonic-prost-build`** (`0.14.11`) cùng `tonic-prost` (runtime); `tonic-build` vẫn tồn tại. API chính xác của `compile_protos` ở bản mới: xem [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC|Bài 54]] — `[chưa chạy]` ở bài này (bài này không build Tonic).

### 4.5 Java mapping
Maven `protobuf-maven-plugin`/annotation processor ≈ `build.rs`. Khác biệt: `build.rs` là **một chương trình Rust bình thường** (có thể dùng bất kỳ crate nào trong `[build-dependencies]`), không phải plugin cấu hình bằng XML.

---

## 5. PDMS example

Cho service PDMS trên EKS:
- `Cargo.lock` commit; CI dùng `cargo build --locked`.
- `rust-version` khai báo ở `[workspace.package]` (Bài 23) + `resolver = "3"` để phụ thuộc không đòi toolchain mới hơn image build.
- `[profile.release] lto = "thin"` cho pipeline; `[profile.dist]` fat+cgu=1+strip cho image production (đo trước).
- Feature `metrics`/`kafka` là *additive*, bật ở `apps/server` (Bài 23 §4).
- Nếu thêm gRPC nội bộ: `build.rs` + `tonic-prost-build`, `rerun-if-changed=proto/`.

---

## 6. Pitfall tổng hợp

| # | Thông báo / triệu chứng | Nguyên nhân | Cách sửa |
|---|---|---|---|
| 1 | `^0.7` không lên `0.8` | `0.x`: minor là breaking | Nâng thủ công; đọc changelog |
| 2 | `rust-version 1.75 is incompatible with the version (1.85.0) required by the specified edition (2024)` | Edition 2024 cần ≥1.85 | Nâng `rust-version` hoặc giữ edition 2021 |
| 3 | Lock chọn crate đòi toolchain mới hơn | `resolver = "2"` không MSRV-aware | `resolver = "3"`; hoặc `--precise` |
| 4 | `does not have feature X … "dep:" syntax` | `dep:` ẩn feature ngầm | Dùng tên feature bạn đặt |
| 5 | `unexpected cfg condition value` | Chưa khai báo feature/cfg | `[features]` hoặc `cargo::rustc-check-cfg` |
| 6 | Build chậm sau khi bật fat LTO | LTO tốn thời gian (đo ~1.65×) | `thin` cho CI, `fat` chỉ ở `[profile.dist]` |
| 7 | `catch_unwind` không bắt được ở production | `panic = "abort"` | Bỏ `abort` hoặc không dựa vào unwinding |
| 8 | Test pass nhưng prod chết khi panic | `cargo test` bỏ qua `panic="abort"` | Test integration chạy binary thật |
| 9 | `build.rs` chạy lại mỗi lần | Thiếu `rerun-if-changed` | Khai báo phạm vi |
| 10 | Cả `postgres` và `mysql` bị bật | Feature unification | Thiết kế additive, không loại trừ |

---

## 7. Cheat Sheet

| Khái niệm | Maven/Gradle tương đương | Rust/Cargo |
|---|---|---|
| Version range | `[1.0,2.0)` | `^1.0` (mặc định), `~1.0`, `=1.0.0` |
| Lock file | không chuẩn hóa (hoặc dùng plugin) | `Cargo.lock` (`--locked`) |
| Conditional compilation | Maven profile | `[features]` + `#[cfg(feature = "...")]` |
| Optimize build | JVM flags (runtime) | `[profile.release]` (compile-time) |
| Code generation trước build | annotation processor / plugin | `build.rs` |
| Toolchain tối thiểu | `maven.compiler.release` | `rust-version` + `resolver = "3"` |
| Profile phát hành riêng | Maven profile | `[profile.dist] inherits = "release"` |

---

## 8. Bài tập (3 mức)

**Mức 1 — Nhớ**
1. `^0.7.5`, `~1.38`, `=0.7.5` lần lượt cho phép những phiên bản nào?
2. Liệt kê 5 núm trong `[profile.release]` và tác dụng của mỗi núm.
3. `cargo::rerun-if-changed` dùng để làm gì?

**Mức 2 — Hiểu**
4. Giải thích vì sao `resolver = "3"` có thể hạ `clap` từ 4.6.10 xuống 4.5.61 và làm sao ép lên bản mới.
5. Vì sao `cargo test` pass nhưng service vẫn chết khi panic nếu `panic = "abort"`?
6. Vì sao fat LTO có thể không làm runtime nhanh hơn dù build chậm hơn? (gợi ý: chương trình ít cross-crate hot path; nhiễu đo.)

**Mức 3 — Áp dụng (3 bài gốc + mở rộng)**
7. Thêm feature `"debug-logs"` vào crate demo, dùng `#[cfg(feature = "debug-logs")]` để bật một `println!` chỉ khi bật feature; build với và không `--features debug-logs`; dùng `cargo tree -e features` chứng minh khác biệt.
8. So sánh thời gian `cargo build --release` giữa `codegen-units = 16` và `= 1` **trên service của bạn**; ghi thời gian build sạch, kích thước binary, và một benchmark runtime (min của ≥5 lần). Kết luận có bật `fat` hay không?
9. Viết `build.rs` tối giản in `OUT_DIR`; thêm `cargo::rerun-if-changed`; chứng minh build thứ hai không chạy lại script và build sau khi sửa file thì chạy lại.
10. (Thêm) Tạo manifest `rust-version = "1.75"` (edition 2021) với `clap = "4"`; so `Cargo.lock` giữa `resolver = "2"` và `"3"`.

> [!hint]- Gợi ý (mở khi bị kẹt)
> - (4) `cargo update --ignore-rust-version` hoặc `cargo update -p clap --precise 4.6.10` (sẽ báo MSRV không đủ nếu toolchain thấp).
> - (8) Dùng `CARGO_TARGET_DIR` riêng cho mỗi cấu hình và `CARGO_PROFILE_RELEASE_*` để đổi núm không sửa file.
> - (9) Quan sát dòng `Finished … 0.00s` và việc cảnh báo `cargo::warning` có/không in lại.

**Tự kiểm tra:**
- [ ] Tôi giải thích đúng `0.x.y` và đọc được bảng ký hiệu version.
- [ ] Tôi biết `resolver = "3"` làm gì và cách bỏ qua khi cần.
- [ ] Tôi chọn profile dựa trên số đo của chính ứng dụng, không dựa vào "x2-3 lần".
- [ ] Tôi biết `panic = "abort"` ảnh hưởng `catch_unwind`, tokio task và test thế nào.
- [ ] Tôi viết được `build.rs` với `cargo::rerun-if-changed`, `OUT_DIR`, `rustc-check-cfg`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture|Bài 23: Workspace]] ← trước
- [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c: CI, MSRV, fuzzing]] → tiếp theo
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: build.rs + cc]]
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: đo performance]]
- [[Rust-Zero-To-Hero/Bai-28-Tonic-GRPC|Bài 28: Tonic gRPC]]
- [[Rust-Zero-To-Hero/Bai-54-Tonic-0.14-Production-gRPC|Bài 54: Tonic 0.14]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51: Axum 0.8.9]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]

---
*Nhãn xác minh: `[chạy]` đã chạy; `[đo]` số đo (máy 2 core, nhiễu ±15%); `[nguồn]` tài liệu Cargo; `[chưa chạy]` chưa kiểm chứng (cargo-hack, PGO, `--profile dist`, Tonic build).*
