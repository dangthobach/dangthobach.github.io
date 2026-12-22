---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, dioxus, dioxus-0-7, dioxus-0-8, migration, fullstack, wasm]
source_checked: 2026-07-24
---

# Bài 56 — Dioxus 0.7 và 0.8 Watchlist

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Kiểm chứng native trên **dioxus 0.7.10** (stable mới nhất; `rust-version = 1.83.0`), dioxus-ssr 0.7.10, dioxus-stores 0.7.10, rustc 1.97.0. `cargo search` hiện liệt kê **0.8.0-alpha.4** đứng đầu cho `dioxus`, `dioxus-cli`, `dioxus-ssr`, `dioxus-stores`, `dioxus-native`, `dioxus-fullstack`, `subsecond` — đó là **pre-release**, không dùng cho production. Bài viết ghi "0.7.9" → bản stable hiện tại là **0.7.10**. Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `Cargo.toml`/`cargo search` · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §Trạng thái — "Dioxus stable đang ở 0.7.9" | Bản stable 0.7.9 | **Lỗi thời một patch:** stable là **0.7.10**. Nhánh 0.8 đã ở **alpha.4** trên crates.io (khối "Cập nhật 26/07/2026" chỉ biết `alpha.0`). Khuyến nghị "pin 0.7.x cho production" vẫn đúng. | `[nguồn]` |
| 2 | "Stores cho nested reactive state" | Điểm nổi bật 0.7 | Đã chạy: `#[derive(Store)] struct Doc { title, tags: Vec<String> }`, `use_store(|| …)`, đọc `store.title()` và duyệt `store.tags().iter()` trong `rsx!` → render ra `<h1>PDMS</h1><ul><li>a</li><li>b</li></ul>`. `Store`/`use_store` có sẵn trong `dioxus::prelude::*` với 0.7.10 — **không có** feature Cargo tên `stores` của crate `dioxus` (thử bật → lỗi "does not have that feature"). Chưa thử thay đổi lồng nhau (ghi vào phần tử `Vec`). | `[chạy]` `[nguồn]` |
| 3 | Mô hình render | (bài chưa có mẫu) | `VirtualDom::new(App)` + `rebuild_in_place()` + `dioxus_ssr::render(&vdom)` ra HTML đúng; `count += 1` trong lúc render (Signal) hoạt động: in `count=2`. Đây là cách test component không cần trình duyệt/WASM. | `[chạy]` |
| 4 | "UI primitives" | Điểm nổi bật 0.7 | Crate `dioxus-primitives` trên crates.io hiện chỉ là **0.0.0** (giữ chỗ). Bộ primitives (nếu dùng) lấy qua repo/nguồn khác, **không** phải qua crate đó — chưa xác minh cách phân phối chính thức. | `[nguồn]` · `[chưa chạy]` |
| 5 | "Subsecond hot-patching" | Điểm nổi bật 0.7 | Crate `subsecond` tồn tại (0.8.0-alpha.4 trên crates.io). Chưa dùng, vì cần `dx` CLI. `dx` **không** được cài trong môi trường; `dioxus-cli` hiện chỉ đang lộ ra bản `0.8.0-alpha.4` qua `cargo search`. | `[nguồn]` · `[chưa chạy]` |
| 6 | Features của `dioxus` 0.7.10 | (bài không liệt kê) | `Cargo.toml` có: `asset, cli-config, default, desktop, devtools, document, fullstack, hooks, html, launch, lib, liveview, logger, macro, minimal, mobile, mounted, native, router, server, signals, ssr, third-party-renderer, warnings, wasm-split, web`. Khớp các mục "native renderer", "full-stack", "WASM code splitting" (`wasm-split`) trong bài. | `[nguồn]` |
| 7 | "Full-stack server functions tích hợp Axum", "Full-stack WebSocket", mobile plugin, `dx bundle` | Điểm nổi bật / Production rule | Không chạy trong lần này (cần `dx`, wasm32, nền tảng mobile/desktop). | `[chưa chạy]` |
| 8 | Khối "Cập nhật 26/07/2026" — roadmap 0.8 (Discussion #5024), CLI tách repo, Blitz | Trích nguồn GitHub | Không kiểm chứng lại (GitHub bị chặn). Điều chắc chắn từ crates.io: có `0.8.0-alpha.4` cho nhiều crate; mọi chi tiết roadmap giữ nguyên là **tuyên bố từ nguồn cũ**. | `[chưa chạy]` |
| 9 | Liên kết `Bai-36…38`, `Bai-42-JS-Interop`, `concepts/frontend-concept-map` | Trỏ bài/ghi chú | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (dioxus 0.7.10 + dioxus-ssr 0.7.10, native):** `#[derive(Store)]`/`use_store`; `VirtualDom` + `dioxus_ssr::render`; Signal trong render.
> **Đối chiếu nguồn:** `Cargo.toml` dioxus 0.7.10; `cargo search` các crate dioxus/subsecond/dioxus-primitives.
> **Không chạy:** `dx serve/bundle`, hot-patching, full-stack server functions, desktop/mobile, 0.8.0-alpha.4, các tuyên bố roadmap trên GitHub.


## Trạng thái

Dioxus stable đang ở 0.7.9; maintainers cho biết dòng 0.7 đi vào giai đoạn cuối và nhánh phát triển chuẩn bị breaking changes cho 0.8. Production nên pin 0.7.x, không theo git main.

## Kiến trúc mới cần hiểu

```mermaid
flowchart TD
    UI["Dioxus component"] --> ST["Stores/reactive state"]
    UI --> SF["Server functions"]
    SF --> AX["Axum integration"]
    UI --> W["Web/WASM"]
    UI --> D["Desktop"]
    UI --> M["Mobile"]
    D --> N["Blitz/Dioxus Native renderer"]
    M --> P["Kotlin/Java/Swift plugins"]
```

## Điểm nổi bật dòng 0.7

- Subsecond hot-patching.
- Native renderer dựa trên WGPU/Blitz.
- Full-stack server functions tích hợp Axum.
- WASM code splitting.
- Stores cho nested reactive state.
- UI primitives.
- Full-stack WebSocket.
- Mobile build/plugin customization.

## Production rule

- Pin CLI và crate cùng version.
- Commit `Cargo.lock` cho application.
- Test `dx bundle`, không chỉ `dx serve`.
- Tách server secret khỏi WASM client.
- Kiểm tra platform-specific code bằng CI matrix.
- Không coi hot patch là production update mechanism.

## 0.8 watchlist

Khi 0.8 stable:

1. Đọc migration guide chính thức.
2. Tạo branch upgrade riêng.
3. Nâng CLI trước trong môi trường cô lập.
4. Compile từng target.
5. Snapshot routes, server-function contracts và asset output.
6. Benchmark bundle/startup.

## Gap cần tránh

- Dùng API từ `main` trong bài stable.
- Trộn Dioxus state với backend global state.
- Đưa secret/config server vào client bundle.
- Giả định Web, Desktop và Mobile có lifecycle giống nhau.
- Dùng một abstraction chung đến mức không xử lý được platform failure.

## Lab

Xây document viewer chạy Web + Desktop:

- Shared domain crate.
- Platform adapter riêng.
- Server function có auth.
- Offline/error state.
- Bundle verification.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-36-Dioxus-Core|Dioxus Core]]
- [[Rust-Zero-To-Hero/Bai-37-Dioxus-Advanced|Dioxus Advanced]]
- [[Rust-Zero-To-Hero/Bai-38-Dioxus-Desktop-Mobile|Desktop và Mobile]]
- [[Rust-Zero-To-Hero/Bai-42-JS-Interop|JS Interop]]
- [[concepts/frontend-concept-map|Frontend Concept Map]]

## Nguồn

- [Dioxus 0.7.9 release](https://github.com/DioxusLabs/dioxus/releases/tag/v0.7.9)
- [Dioxus releases](https://github.com/DioxusLabs/dioxus/releases)


## Cập nhật 26/07/2026

**Dioxus 0.8 đã bắt đầu chu kỳ alpha** (`v0.8.0-alpha.0`, nguồn github.com/DioxusLabs/dioxus/releases) — sớm hơn mức "chuẩn bị breaking changes" mà bài gốc mô tả. Theo roadmap chính thức (Discussion #5024):

- Trọng tâm 0.8 là **Native APIs và cross-platform** (camera, location, storage, OAuth...) và **không có kế hoạch thay đổi lớn về state management hay fullstack** — tin tốt cho phần đã học ở Bài 36-45, kiến thức đó dự kiến vẫn áp dụng được sau khi 0.8 stable.
- `dioxus-native`/Blitz renderer được nâng cấp đáng kể (incremental rendering, custom elements) — liên quan tới phần Desktop ở Bài 38.
- CLI (`dx`) đang được tách ra thành dự án độc lập khỏi repo chính — nếu pin version CLI + crate như bài đã khuyến nghị, chú ý theo dõi repo CLI riêng khi việc tách hoàn tất.
- **Chưa có timeline chính thức cho bản 0.8 stable** — giữ nguyên khuyến nghị "pin 0.7.x cho production" của bài này là đúng.

*Nguồn: github.com/DioxusLabs/dioxus/releases, github.com/DioxusLabs/dioxus/discussions/5024 — truy cập 26/07/2026.*
