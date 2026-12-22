---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, rust-1-97, cargo, technology-update, axum, tokio, ci]
source_checked: 2026-07-24
---

# Rust 1.97 — Technology Update

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Bài này chốt tại **Rust 1.97.1** (24–26/07/2026). Baseline hiện tại của series là **Rust 1.100.1** — xem [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]. Theo `RELEASES.md` (bản lưu, truy cập 07/10/2026) 1.98.0 phát hành 2026-08-20, nên câu "stable vẫn là 1.97.1" ở cuối bài **không còn đúng**. Kiểm chứng chạy trên rustc/cargo **1.97.0** và registry crates.io ngày 22/12/2026. Nội dung gốc bên dưới được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ tài liệu chính thức · `[mô hình]` suy luận, chưa chạy · `[chưa chạy]` chưa kiểm chứng. Phần symbol v0, `build.warnings`, linker, `pin!` đã được kiểm chứng chi tiết ở [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive|Bài 47]] (đặc biệt: `build.warnings` đặt ở `.cargo/config.toml`/biến môi trường, không phải `Cargo.toml`; cờ `symbol-mangling-version=legacy` bị từ chối trên stable).

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §2 "không còn cần phá build cache" | `RUSTFLAGS="-Dwarnings"` làm đổi cache key, rebuild tốn thời gian | Đúng, đã quan sát: sau một lần `cargo check` đã cache, chạy lại với `RUSTFLAGS="-Dwarnings"` → cargo **`Checking` lại** crate. Ngược lại `CARGO_BUILD_WARNINGS=deny` **không** biên dịch lại (không có dòng `Checking`), cargo phát lại warning từ cache rồi báo `error: warnings are denied by build.warnings configuration`. Chạy lại không đặt `RUSTFLAGS` thì `Finished` ngay (artifact cũ vẫn còn). Thí nghiệm chỉ với một crate nhỏ; lợi ích với workspace lớn là suy ra từ cơ chế (`[mô hình]`). | `[chạy]` |
| 2 | §2 cách dùng | `CARGO_BUILD_WARNINGS=deny cargo check --keep-going`, `=allow` | Chạy đúng như mô tả (exit 101 khi có warning với `deny`; `allow` không in warning). Lưu ý: nếu muốn **cấu hình cố định trong repo** thì dùng `.cargo/config.toml` (`[build]` / `warnings = "deny"`); `Cargo.toml` không nhận khóa này. | `[chạy]` |
| 3 | Sơ đồ "API bit operations ổn định" | Mô tả chung, không nêu API | Theo `RELEASES.md` 1.97.0 các API ổn định: `isolate_highest_one`, `isolate_lowest_one`, `highest_one`, `lowest_one`, `bit_width` cho số nguyên và `NonZero`; ngoài ra `Default` cho `RepeatN`, `char::is_control` dùng được trong `const`. Chạy thật với `0b0101_1000u32`: `isolate_highest_one=0b1000000`, `isolate_lowest_one=0b1000`, `highest_one=Some(6)`, `lowest_one=Some(3)`, `bit_width=7`; với `0u32`: `highest_one=None`, `bit_width=0`; `NonZero<u32>`: `isolate_highest_one=64`, `highest_one=6`, `lowest_one=3`, `bit_width=7` (trên `NonZero` trả thẳng số, không bọc `Option`). `i32::highest_one`/`isolate_lowest_one` có chạy (`12` → `Some(3)`, `4`), nhưng `bit_width` **chỉ có ở số nguyên không dấu** (`(-1i8).bit_width()` → `E0599`). | `[nguồn]` `[chạy]` |
| 4 | §1 symbol v0 | Mô tả tác động lên tooling | Khớp `RELEASES.md` (mục Compatibility Notes "v0 symbol mangling becomes the default"). `nm -C` (Binutils 2.42) và `c++filt -n` giải mã được symbol v0 — chi tiết ở Bài 47. | `[nguồn]` `[chạy]` |
| 5 | §3 linker message | "Không bật -D warnings cho linker_messages một cách máy móc" | `RELEASES.md` ghi "Linker output warned on by default". `rustc -W help` liệt kê lint `linker-messages` (mặc định `warn`) và `linker-info` (mặc định `allow`). Ý khuyến cáo về khác biệt giữa các nền tảng là `[mô hình]` (chỉ chạy trên Linux). | `[nguồn]` `[chạy]` · `[mô hình]` |
| 6 | §4 Axum | "0.8.9, tháng 4/2026, MSRV 1.80" | `axum 0.8.9` trong registry có `rust-version = "1.80"` — đúng. Tháng phát hành chưa kiểm chứng. Phụ thuộc đồng bộ thực tế khi `cargo add axum@0.8.9 tokio tower-http hyper`: tower-http **0.7.1**, hyper **1.13.1**, tower **0.5.3**. | `[chạy]` |
| 7 | §4 Tokio | "1.52.3 vào tháng 5/2026" | **Đã lỗi thời.** Ngày 22/12/2026 bản mới nhất trong registry là **tokio 1.55.0** (`rust-version = "1.85"`). Mốc "1.52.3 tháng 5/2026" chưa kiểm chứng. Lời khuyên "không nâng chỉ vì có bản mới, xem feature flag/MSRV/scheduler" vẫn hợp lý; lưu ý MSRV của tokio hiện cao hơn MSRV của axum 0.8.9 (1.85 so với 1.80), nên MSRV của dự án thực tế là giá trị cao hơn. | `[chạy]` |
| 8 | Checklist nâng Rust service | `rustup update stable`, `cargo update`, `cargo check --all-targets --all-features`, … | Là quy trình, không có số liệu. Bước 4 nên ghi rõ cấu hình ở `.cargo/config.toml` hoặc biến môi trường CI. | `[chưa chạy]` |
| 9 | "Article nên bổ sung tiếp" và mục "Cập nhật 26/07/2026" | Danh sách đề xuất Bài 49–55 và ánh xạ sang các bài thực tế | Các bài thực tế tồn tại với tên như bảng ánh xạ (49 Framework Radar, 50 Tokio 1.52, 51 Axum 0.8.9, 55 Leptos 0.8, 56 Dioxus 0.7→0.8). Tên cũ trong danh sách "nên bổ sung" (vd `Bai-49-Rust-Symbol-Mangling-and-Profiling`) **không phải file có thật** — đó chỉ là đề xuất, đừng nhầm với liên kết. Hai "gap còn thật" (Tower middleware architecture, native linking/FFI diagnostics) vẫn chưa có bài riêng. | `[chạy]` (đã liệt kê vault) |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (1.97.0):** invalidate cache khi đổi `RUSTFLAGS` vs không đổi với `CARGO_BUILD_WARNINGS`; các API bit mới (số nguyên không dấu, có dấu, `NonZero`); MSRV axum 0.8.9 và tokio 1.55.0 từ registry; phiên bản tower/tower-http/hyper.
> **Đối chiếu nguồn:** `RELEASES.md` cho 1.97.0 và ngày 1.98.0.
> **Không chạy:** tháng phát hành axum/tokio, 1.98–1.100, nền tảng ngoài Linux.


Rust stable mới nhất tại thời điểm kiểm tra là **1.97.1**; 1.97.0 phát hành ngày 09/07/2026 và 1.97.1 ngày 16/07/2026.

## Bức tranh tổng thể

```mermaid
flowchart TD
    R["Rust 1.97"] --> S["Symbol mangling v0 mặc định"]
    R --> C["Cargo quản lý warning policy"]
    R --> L["Linker message hiển thị"]
    R --> A["API bit operations ổn định"]
```

## 1. Symbol mangling v0 bật mặc định

Compiler phải biến tên function/type thành symbol duy nhất trong binary. Scheme v0 giữ thông tin generic rõ hơn và thống nhất cách demangle.

Tác động chính không nằm ở source code mà ở hệ sinh thái tooling:

- Profiler và flame graph cần demangler hỗ trợ v0.
- Symbol-based allowlist/monitoring có thể đổi output.
- Native integration và crash-report pipeline nên được test.
- Không dựa vào mangled symbol như một public contract.

## 2. Deny warnings không còn cần phá build cache

Trước đây CI thường dùng:

```bash
RUSTFLAGS="-Dwarnings" cargo check
```

Thay đổi `RUSTFLAGS` có thể làm cache key khác và rebuild tốn thời gian. Rust 1.97 cho phép:

```bash
CARGO_BUILD_WARNINGS=deny cargo check --keep-going
```

Local có thể tạm giảm noise:

```bash
CARGO_BUILD_WARNINGS=allow cargo check
```

Đây là cải tiến nhỏ nhưng có giá trị rõ với monorepo/workspace lớn.

## 3. Linker output được nhìn thấy

`rustc` không còn mặc định giấu linker message khi link thành công. Điều này giúp phát hiện deprecated linker flags hoặc cấu hình native bất thường.

Không nên bật `-D warnings` cho `linker_messages` một cách máy móc trên mọi platform: linker output có thể khác giữa Linux, macOS và Windows.

## 4. Framework radar

### Axum

Dòng Axum 0.8 tiếp tục ổn định; repository chính thức ghi nhận 0.8.9 vào tháng 4/2026 và MSRV 1.80. Kiến trúc vẫn dựa trên Tower middleware, vì vậy migration cần kiểm tra đồng bộ bộ version `axum`, `tower`, `tower-http`, `hyper`.

### Tokio

Tokio vẫn ở dòng 1.x; repository chính thức ghi nhận 1.52.3 vào tháng 5/2026. Không nâng Tokio chỉ vì version mới: xem feature flags, MSRV, scheduler behavior và dependency graph.

```mermaid
flowchart LR
    H["hyper: HTTP engine"] --> A["axum: routing/extractors"]
    T["tower: Service middleware"] --> A
    K["tokio: async runtime"] --> H
    K --> A
```

## Checklist nâng Rust service

1. `rustup update stable`
2. Chạy `cargo update` trong branch riêng.
3. `cargo check --all-targets --all-features`.
4. CI dùng `CARGO_BUILD_WARNINGS=deny`.
5. Test profiler, symbolization và native linker.
6. Chạy `cargo clippy` và test integration.
7. Với Axum/Tokio, test graceful shutdown, timeout, WebSocket/SSE và load.

## Article nên bổ sung tiếp

- `Bai-49-Rust-Symbol-Mangling-and-Profiling.md`
- `Bai-50-Cargo-CI-Cache-and-Warning-Policy.md`
- `Bai-51-Axum-0.8-Production-Migration.md`
- `Bai-52-Tokio-1.52-Scheduler-and-Cancellation.md`
- `Bai-53-Tower-Middleware-Architecture.md`
- `Bai-54-Rust-Native-Linking-and-FFI-Diagnostics.md`
- `Bai-55-Leptos-Dioxus-2026-Framework-Radar.md`

## Liên kết trong Vault

- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Async Tokio]]
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Axum Core]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Unsafe và FFI]]
- [[Rust-Zero-To-Hero/Performance-Pitfalls-Rust|Rust Performance Pitfalls]]

## Nguồn chính thức

- [Rust 1.97.0 announcement](https://blog.rust-lang.org/2026/07/09/Rust-1.97.0/)
- [Rust release announcements](https://blog.rust-lang.org/releases/)
- [Axum repository and releases](https://github.com/tokio-rs/axum)
- [Tokio repository and releases](https://github.com/tokio-rs/tokio)


## Cập nhật 26/07/2026 — đối chiếu danh sách dự kiến với thực tế

Danh sách "Article nên bổ sung tiếp" ở trên đã lỗi thời — phần lớn đã được viết dưới tên khác trong series:

- Symbol mangling & profiling → gộp vào [[Rust-Zero-To-Hero/Bai-49-Rust-Framework-Radar-2026]]
- Cargo CI cache/warning policy → đã nằm trong mục 2 của chính bài này
- Axum 0.8 production migration → [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update]]
- Tokio scheduler/cancellation → [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update]]
- Leptos/Dioxus radar → [[Rust-Zero-To-Hero/Bai-55-Leptos-0.8-Migration]], [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist]]

Gap còn thật, chưa có bài riêng (nên viết tiếp): **Tower middleware architecture** và **native linking/FFI diagnostics**.

Xác nhận version tại 26/07/2026 (nguồn: blog.rust-lang.org): Rust stable vẫn là **1.97.1** (16/07/2026), chưa có point release mới hơn kể từ khi bài này được viết (24/07/2026).
