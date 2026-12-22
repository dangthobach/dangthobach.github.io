---
type: moc
domain: languages/rust
status: active
created: 2026-12-21
updated: 2026-12-21
tags: [rust, audit, roadmap]
rust_checked: 1.100.1
---

# Audit Rust-Zero-To-Hero — 21/12/2026

> [!summary] Kết luận ngắn
> - Series có **75 file** (71 bài + 4 file meta). Mới **3 bài** (1, 2, 3) có tag `depth-pass`.
> - Baseline toolchain của series là **Rust 1.97.1** (07/2026). Stable hiện tại là **1.100.1** (27/11/2026) → lệch 3 phiên bản (1.98, 1.99, 1.100).
> - **Edition 2024 chưa được dạy ở bất kỳ bài nào**; có code Axum 0.7 sẽ không chạy trên Axum 0.8.
> - Ưu tiên: (1) hotfix code hỏng, (2) 2 bài mới về Rust hiện đại, (3) depth-pass tiếp từ Bài 3b, (4) refresh version cho nhóm framework.

Liên quan: [[Rust-Zero-To-Hero/Curriculum-Full|Curriculum-Full]] · [[Rust-Zero-To-Hero/Lộ-trình-Tổng-quan|Lộ trình]] · [[Rust-Zero-To-Hero/Plan-Framework-Mastery|Plan Framework]] · [[_moc/VAULT-P3-VERSION-BASELINE|Version baseline vault]]

---

## 1. Hiện trạng

Độ dài ước lượng theo vị trí heading cuối cùng của mỗi file (≈ số ký tự, cận dưới). Chuẩn tham chiếu: các bài đã `depth-pass` (Bài 1, 2, 3) dài khoảng **7–8K ký tự**.

| Nhóm | Bài | Độ dài | Đánh giá sơ bộ |
|---|---|---|---|
| Đã depth-pass | 1, 2, 3 | 6.9–8.1K | Đạt chuẩn 6 phần |
| Nền tảng còn mỏng | 3b, 3c, 3d, 4, 4b, 4c, 5, 6, 8b | 2.6–5.7K | Chưa có internals, ví dụ PDMS, performance. **Bài 4 chỉ ~3K** cho cả Error Handling và Collections |
| Nền tảng/Async/Web/Integration | 7, 8, 9, 9b, 9c, 10–16, 15b, 15c | 4.8–20K | Cần đọc từng bài để chấm; có code lỗi thời (mục 2) |
| Advanced | 17–23, 23b, 23c | 4.3–12K | `23b`, `23c` mỏng; Bài 19 dùng cú pháp pre-2024 |
| Framework | 24–46 | 16–36K | Dài, nhưng pin version cũ → cần refresh, không cần viết lại |
| Bản tin công nghệ | 47–56 | 1.6–10K | Bài 49–56 chỉ ~2K mỗi bài, kiểu "radar" |
| Dự án | 57, 58, 59 | 5.5–6.2K | Mỏng so với vai trò capstone |
| Meta | Curriculum-Full, Lộ-trình, Plan-Framework-Mastery, Performance-Pitfalls | — | Trạng thái lỗi thời (mục 2) |

---

## 2. Kiến thức / code đã lỗi thời (có bằng chứng)

| # | Vấn đề | Xuất hiện ở | Chuẩn hiện tại | Mức |
|---|---|---|---|---|
| 1 | Baseline "Rust mới nhất = 1.97.1" | [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive\|Bài 47]], [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update\|Bài 48]] | Stable 1.100.1 | Cao |
| 2 | Không có bài nào giải thích **Edition 2024**; `edition = "2021"` | [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture\|Bài 23]], [[Rust-Zero-To-Hero/Bai-36-Dioxus-Core\|Bài 36]] | Edition 2024 (từ Rust 1.85) | Cao |
| 3 | `use axum::{async_trait, ...}` + `#[async_trait]` cho extractor | Bài 10, 30, 39 | Axum 0.8 đã bỏ `async_trait` → code **không compile** | Cao |
| 4 | Route `"/users/:id"` (cú pháp Axum 0.7) | Bài 10, 27, 35 | Axum 0.8: `"/users/{id}"` → code cũ panic lúc khởi động | Cao |
| 5 | `#[async_trait]` làm idiom mặc định cho repository/service | Bài 23, 26, 28, 30, 31, 38 (Bài 21 đã ghi "cũ") | `async fn` trong trait (từ 1.75); `async_trait` chỉ còn cần cho `dyn Trait` | Trung bình |
| 6 | `extern "C" { }`, `#[no_mangle]` | Bài 19, 42 | Edition 2024: `unsafe extern "C" { }`, `#[unsafe(no_mangle)]` | Trung bình |
| 7 | `once_cell::sync::Lazy`, trong khi Bài 30 đã dùng `LazyLock` → mâu thuẫn | Performance-Pitfalls-Rust | `std::sync::LazyLock` (từ 1.80) | Thấp |
| 8 | Pin version cũ: axum 0.7, tonic 0.12, leptos 0.7, diesel-async 0.5, dioxus 0.6 | Plan-Framework-Mastery, Bài 36 | xem bảng 2.1 | Trung bình |
| 9 | Trạng thái sai: "Đã có (Bài 1–4)", "Bài 24–29 ← next" dù đã viết; mục P1.5 trong Lộ trình chưa sắp xếp | Curriculum-Full, Plan-Framework-Mastery, Lộ-trình | Cập nhật theo thực tế 59 bài | Trung bình |

### 2.1 Phiên bản crate (tra 21/12/2026)

| Crate | Trong vault | Hiện tại |
|---|---|---|
| Rust | 1.97.1 | **1.100.1** (27/11/2026) |
| Tokio | 1.52 (Bài 50) | 1.54.0 (19/10/2026, MSRV 1.85) |
| Axum | 0.8.9 (Bài 51) | 0.8.9 — vẫn mới nhất, bài này đúng |
| SQLx | 0.8 (Bài 53) | **0.9.0** (06/05/2026), repo chuyển sang org `transact-rs`, offline mode luôn bật |
| Leptos | 0.8 (Bài 55) | 0.8.x ổn định; **0.9.0-rc2** (dùng edition 2024) |
| Dioxus | 0.7→0.8 watchlist (Bài 56) | 0.7.x; 0.8.0-alpha.1 — bài đúng |
| Tonic, Diesel, Actix | 0.14 / 2.3 / 2026 | **chưa tra lại** |

### 2.2 Nội dung Rust 1.98 → 1.100 chưa có trong series

> [!warning] Đính chính 21/12/2026 (sau khi đọc blog chính thức của từng bản)
> Chi tiết đầy đủ và mức xác minh ở [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]. Các ý dưới đây từ nguồn thứ cấp **không có trong blog chính thức**: *LLVM 22* và *1.98.1 vá miscompilation vtable* (1.98), *profile Cargo `debug`* và *RFC 3945 `default-features`* (1.99), *`wasm32-wasip3` Tier 2* (1.100) → coi là **chưa xác minh**. Blog 1.99 nói rõ không có thay đổi ngữ nghĩa ngôn ngữ. Chi tiết **never type fallback**: blog 1.100 ghi đổi `()` → `!` ở edition 2015/2018/2021; Edition Guide nói áp dụng cho mọi edition từ 1.100.

- **1.98.0 (20/08):** các phương thức algebraic cho `f32`/`f64`, `NumBuffer` + `format_into`, một số API slice/str.
- **1.99.0 (01/10):** định nghĩa hàm C-variadic (`VaList`), `Layout::for_value_raw` / `size_of_val_raw` / `align_of_val_raw`, một số API `Box`/`Vec`.
- **1.100.0 (12/11):** kiểu **never `!` stable** (`Infallible` là alias của `!`), **`Allocator` trait** (lõi; `Vec`/`Box`), **`DropGuard`**, `conjure_zst`, Cargo lint `unused_dependencies`, `min-publish-age`, đổi build directory layout. **1.100.1 (27/11)**.

## 3. Khoảng trống nội dung

**Ngôn ngữ hiện đại (chưa thấy trong outline bài nào):**
- Edition 2024: RPIT lifetime capture, `if let` / tail-expression temporaries, `unsafe extern`, `gen` là keyword dành riêng, resolver 3 (MSRV-aware), cách migrate bằng `cargo fix --edition`.
- Let chains, async closures + `AsyncFn*`, trait upcasting, `#[expect]`, `[lints]` trong `Cargo.toml`.
- Never type `!`, Allocator API, C-variadic (cho Bài 17–19).

**Chất lượng & công cụ:** `cargo-nextest`, `cargo-llvm-cov`, Miri, loom/shuttle (test concurrency), divan/criterion, `cargo-semver-checks`, `cargo-audit` + `cargo-deny` (Bài 23c có deny).

**Tokio nâng cao:** `tokio_util` (codec, `TaskTracker`), cancel-safety của `select!` — Plan-Framework-Mastery còn ghi ❌.

**Chủ đề bị nén:** Serde + reqwest + JWT chung một bài (Bài 13); Config + Tracing + Testing chung một bài (Bài 15); Error handling modern (`thiserror` 2, `anyhow`, `source()`, backtrace) rải rác ở Bài 4 và Bài 8.

---

## 4. Chuẩn bài mới (mở rộng template 6 phần đã chốt)

Giữ nguyên 6 phần (internals, mapping Java/Go, ví dụ PDMS, pitfalls, performance, bài tập) và thêm 3 khối để dễ tiếp thu:

0. **Mục tiêu học + prerequisite + badge `Rust ≥ x.y / Edition`** ở đầu bài.
1. **Bức tranh lớn:** mental model + sơ đồ (mermaid hoặc ASCII) trước khi vào chi tiết.
2–6. Các phần cũ: internals · mapping Java/Go · ví dụ PDMS · pitfalls (dạng *lỗi compiler → nguyên nhân → cách sửa*) · performance (đo bằng criterion/divan, không bịa số).
7. **Modern Rust note:** cách cũ vs cách mới theo edition/version.
8. **Bài tập 3 tầng** (nhớ → hiểu → áp dụng) kèm gợi ý đáp án và 3 câu tự kiểm tra.

Quy tắc chỉnh sửa: **không làm mất knowledge** (ràng buộc từ đợt rà vault 10/2026) → ưu tiên `patch` theo heading thay vì ghi đè cả file; frontmatter có `updated`, `rust_checked`, thêm tag `depth-pass`; wikilink dạng `[[Rust-Zero-To-Hero/...|...]]`. Ví dụ code được `cargo check` bằng toolchain 1.100.1 khi môi trường cho phép; nếu không thì ghi rõ "chưa compile".

---

## 5. Lộ trình cập nhật

```mermaid
flowchart LR
    W05["Wave 0.5<br/>Hotfix code hỏng<br/>5 file"] --> W0["Wave 0<br/>2 bài mới<br/>Bài 60, 61"]
    W0 --> W1["Wave 1<br/>Nền tảng<br/>3b → 8b (11 bài)"]
    W1 --> W2["Wave 2<br/>Async, Web, Integration<br/>12 bài"]
    W2 --> W3["Wave 3<br/>Advanced 17–23c<br/>9 bài"]
    W3 --> W4["Wave 4<br/>Framework 24–46<br/>refresh version, 23 bài"]
    W4 --> W5["Wave 5<br/>47–59<br/>13 bài"]
    W5 --> W6["Wave 6<br/>4 file meta"]
```

| Wave | Phạm vi | Cách làm |
|---|---|---|
| 0.5 | Bài 10, 27, 30, 35, 39 | Sửa `/:id` → `/{id}`, bỏ `async_trait` ở extractor Axum 0.8. Patch nhỏ, rủi ro thấp |
| 0 | **Bài 60** Edition 2024 & Modern Rust Idioms (1.85→1.100); **Bài 61** Rust 1.98→1.100 Deep Dive (nối tiếp Bài 47) | Viết mới. Các wave sau link về hai bài này |
| 1 | 3b, 3c, 3d, 4, 4b, 4c, 5, 6, 7, 8, 8b | Depth-pass đầy đủ, tiếp tục từ Bài 3b; **ưu tiên Bài 4, 5, 6** (mỏng nhất) |
| 2 | 9, 9b, 9c, 10–14, 15, 15b, 15c, 16 | Depth-pass + sửa code Axum 0.8; cân nhắc tách Bài 13 và Bài 15 |
| 3 | 17–23, 23b, 23c | Depth-pass + Edition 2024 unsafe, never type, Allocator, loom/Miri |
| 4 | 24–46 | Refresh version bằng patch theo mục, thêm badge version; không viết lại |
| 5 | 47–59 | Chuyển baseline lên 1.100.1; mở rộng Bài 49–56 và dự án 57–59 |
| 6 | Curriculum-Full, Lộ-trình, Plan-Framework-Mastery, Performance-Pitfalls | Đồng bộ trạng thái, sắp xếp lại mục P1.5, thêm Bài 60–61 |

---

## 6. Giới hạn của bản audit này

- Đã **đọc toàn văn:** Bài 1, 3b, 5, 47, 48 và 3 file meta (Curriculum-Full, Lộ-trình, Plan-Framework-Mastery). Với các bài còn lại chỉ dùng **outline heading, độ dài và quét từ khóa**; quét từ khóa bằng search mờ của Obsidian có thể bỏ sót. Mỗi bài sẽ được đọc kỹ trước khi sửa.
- **Cập nhật 21/12:** nhận định về Edition 2024 và let chains đã đối chiếu [Edition Guide](https://doc.rust-lang.org/edition-guide/rust-2024/index.html) và blog 1.88; ví dụ của [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] đã `cargo run` trên toolchain **1.97.0** (workspace không tải được toolchain mới hơn, nên code 1.98–1.100 ở Bài 61 **chưa compile**).
- Còn lại chưa tra: mốc version của một số idiom 1.65–1.86 trong Bài 60 (ví dụ vẫn compile được), Tonic, Diesel, Actix-web.
- Wave 0.5 (hotfix Axum 0.8 ở Bài 10, 27, 30, 35, 39) **đã xong** 21/12/2026; Wave 0 (Bài 60, 61) **đã viết**, còn thiếu link ngược từ các file meta (Wave 6).

## Nguồn

- [Rust release announcements](https://blog.rust-lang.org/releases/)
- [Rust 1.98.0](https://blog.rust-lang.org/2026/08/20/Rust-1.98.0?=0)
- [Rust 1.99 — Linuxiac](https://linuxiac.com/rust-1-99-released-with-c-variadic-functions-and-new-stable-apis/)
- [Rust 1.100 — Phoronix](https://phoronix.com/news/Rust-1.100-Released)
- [SQLx 0.9.0 announcement](https://github.com/launchbadge/sqlx/discussions/4271)
- [Tokio 1.54.0 — newreleases.io](https://newreleases.io/project/github/tokio-rs/tokio/release/tokio-1.54.0)
- [axum 0.8.9 — docs.rs](https://docs.rs/crate/axum/latest)
- [Leptos 0.9.0-rc2](https://newreleases.io/project/github/leptos-rs/leptos/release/v0.9.0-rc2)
- [Dioxus releases](https://github.com/DioxusLabs/dioxus/releases)
