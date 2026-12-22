---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, leptos, leptos-0-8, migration, ssr, hydration]
source_checked: 2026-07-24
---

# Bài 55 — Leptos 0.8 Migration

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Kiểm chứng native (không có target wasm32 trong môi trường) trên **leptos 0.8.23** stable (`rust-version = 1.88`), leptos_axum **0.8.10** (kéo axum 0.8.9 và server_fn 0.8.13), reactive_graph 0.2.16, tachys 0.2.19, tokio 1.55.0, rustc 1.97.0. `cargo search` hiện liệt kê **leptos 0.9.0-rc2** (pre-release) đứng đầu — đó **không** phải bản ổn định; bản ổn định vẫn là 0.8.23. Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `Cargo.toml`/source crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | "Leptos đang ở dòng 0.8.x" | Đúng | Đúng, nhưng cụ thể: bản ổn định mới nhất 22/12/2026 là **0.8.23**. Khối "Cập nhật 26/07/2026" ghi "0.8.19 (16/04/2026)" và "0.9.0-alpha từ 19/05/2026" — **đã lỗi thời**: nay có **0.9.0-rc2** (leptos, leptos_router, leptos_axum, leptos_meta, server_fn đều ở 0.9.0-rc2). Chưa build thử 0.9.0-rc2, nên chưa liệt kê breaking change của 0.9. | `[chạy]` `[nguồn]` |
| 2 | "Axum integration" | Vùng audit | `leptos_axum 0.8.10` phụ thuộc **axum 0.8.9** (cùng bản với Bài 51) và `server_fn 0.8.13`; `cargo tree` xác nhận chỉ có một bản axum. | `[chạy]` |
| 3 | §Hydration mental model — "server render HTML" | Mô hình | Chạy SSR đồng bộ: `view!{ <div id="app"><Counter initial=3/></div> }.to_html()` → `<div id="app"><p class="c">n = <!>3</p></div>`. Có **comment marker rỗng `<!>`** giữa chuỗi tĩnh và giá trị reactive — đây là chỗ client dùng để nối lại node khi hydrate. Hydration thật trong trình duyệt **chưa chạy** (không có target wasm32, không có trình duyệt). | `[chạy]` · `[chưa chạy]` |
| 4 | Gap "Side effect chạy cả server và client" | Cảnh báo | Quan sát: `Effect::new` trong component **không chạy trên server** khi SSR (bộ đếm = 0 sau khi render và nhường executor một lượt). Nghĩa là logic đặt trong `Effect` chỉ chạy ở client sau hydrate; side effect cần ở server phải nằm trong resource/server function, không phải `Effect`. | `[chạy]` |
| 5 | "Signal ownership và disposal" | Vùng audit | Đo: `RwSignal` tạo trong một `Owner` đã bị drop → `try_get()` trả `None`, còn `get()` **panic** với thông báo "you tried to access a reactive value which was defined at … but it has already been disposed". `ArcRwSignal` (reference-counted) vẫn đọc được (`7`) sau khi owner bị drop. Quy tắc: signal `Copy` gắn với owner/arena; để sống lâu hơn component dùng `Arc*` hoặc `try_get`. | `[chạy]` |
| 6 | "Resource/server-function API", "Loading/error state" | Vùng audit / Lab | `Resource::new(|| (), async …)` bọc trong `<Suspense fallback=…>` và render bằng `to_html_stream_in_order()` cho ra `<b>42</b>` sau khi future hoàn tất (không còn fallback). Lưu ý API: không có phương thức `to_html_async` trên `View` ở leptos 0.8.23 (lỗi E0599); dùng `to_html_stream_in_order()` (hoặc `…_out_of_order()`). `server_fn` thật (RPC qua HTTP) và Router/search param **chưa chạy**. | `[chạy]` · `[chưa chạy]` |
| 7 | "Feature flags giữa CSR/SSR/hydrate" | Vùng audit | Chạy được với `features = ["ssr"]` native. Không thử `csr`/`hydrate` vì cần target `wasm32-unknown-unknown` (không có trong môi trường). `cargo-leptos` hiện **0.3.13** (xem Bài 44). | `[chạy]` · `[chưa chạy]` |
| 8 | Khối "Cập nhật 26/07/2026" — "bảo trì nhẹ" (issue #4707), "feature-complete" | Trích dẫn tín hiệu bảo trì | **Không** kiểm chứng lại trong lần này (cần đọc GitHub; môi trường chặn `github.com`). Việc xuất hiện chuỗi 0.8.19 → 0.8.23 và 0.9.0-rc2 cho thấy dự án vẫn phát hành, nhưng đó chưa chứng minh mức độ chủ động của maintainer. | `[chưa chạy]` |
| 9 | Khối "Cập nhật 26/07/2026" — đối chiếu Dioxus ("vẫn đang phát triển tích cực, xem Bài 56") | Tham chiếu chéo | Dioxus hiện: **0.7.10 stable**, 0.8.0-alpha.4 (pre-release) — xem đính chính ở Bài 56 để biết chi tiết đã kiểm chứng. | `[nguồn]` |
| 10 | Liên kết `Bai-29-Leptos`, `Bai-41-Auth-SSR`, `concepts/ssr-vs-csr-deep-dive`, `concepts/frontend-concept-map` | Trỏ bài/ghi chú | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (leptos 0.8.23, native, `ssr`):** SSR render sang chuỗi (marker `<!>`); `Effect` không chạy trên server; disposal (`try_get`/`get`/`ArcRwSignal`); `Resource` + `Suspense` stream-in-order; `cargo tree` leptos_axum 0.8.10 ↔ axum 0.8.9.
> **Đối chiếu nguồn:** `Cargo.toml` leptos 0.8.23; `cargo search` các crate leptos.
> **Không chạy:** hydration trong trình duyệt, `csr`/`hydrate` (không có wasm32), `server_fn` qua HTTP, Router/search param, build 0.9.0-rc2, issue #4707.


## Migration strategy

Leptos đang ở dòng 0.8.x. Vì ecosystem Rust full-stack thay đổi nhanh, hãy tách migration thành compiler fixes và behavior verification.

```mermaid
flowchart LR
    P["Pin lockfile"] --> C["Compile errors"]
    C --> R["Reactivity/API migration"]
    R --> S["SSR/server functions"]
    S --> H["Hydration test"]
    H --> B["Bundle + performance"]
```

## Các vùng phải audit

- Signal ownership và disposal.
- Resource/server-function API.
- Router integration.
- SSR/hydration boundary.
- Feature flags giữa CSR/SSR/hydrate.
- Axum integration và shared state.
- WASM bundle size.

## Hydration mental model

Server render HTML; client phải dựng lại reactive graph khớp với output đó. Nếu server/client phụ thuộc thời gian, random hoặc environment khác nhau, hydration có thể mismatch.

## Lab

Migrate một trang:

- Server-rendered document list.
- Search param.
- Server function.
- Loading/error state.
- Hydration test trong browser.
- So sánh HTML trước/sau.

## Gap cần tránh

- Dùng `cargo update` không pin rồi sửa hàng loạt thay đổi transitively.
- Đọc browser-only API trong SSR.
- Side effect chạy cả server và client.
- N+1 server function.
- Dùng signal global thay cho request/user-scoped state.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-29-Leptos|Leptos foundation]]
- [[Rust-Zero-To-Hero/Bai-41-Auth-SSR|Auth SSR]]
- [[concepts/ssr-vs-csr-deep-dive|SSR vs CSR]]
- [[concepts/frontend-concept-map|Frontend Concept Map]]

## Nguồn

- [Leptos repository](https://github.com/leptos-rs/leptos)
- [Leptos releases](https://github.com/leptos-rs/leptos/releases)


## Cập nhật 26/07/2026 — tín hiệu bảo trì quan trọng, nên đọc trước khi cam kết dài hạn

Tác giả chính của Leptos đăng "Status Update" (05/2026, github.com/leptos-rs/leptos/issues/4707) với nội dung cốt lõi:

> Leptos **không bị bỏ rơi nhưng từ nay sẽ chỉ được bảo trì nhẹ** ("lightly maintained"). Tác giả coi framework đã **feature-complete** và **không kỳ vọng phát triển tính năng lớn** trong tương lai. Đang tìm thêm maintainer sẵn sàng đóng vai trò chủ động hơn.

**Ý nghĩa cho quyết định kiến trúc PDMS:**
- Nếu chọn Leptos cho một dashboard/tool nội bộ nhỏ, feature-complete + bảo trì nhẹ có thể chấp nhận được (ít breaking change hơn, ổn định).
- Nếu cân nhắc Leptos cho hệ thống chiến lược dài hạn cần roadmap tích cực (ví dụ tính năng mới, tối ưu performance liên tục), nên đối chiếu thêm với Dioxus (vẫn đang phát triển tích cực, xem cập nhật ở [[Rust-Zero-To-Hero/Bai-56-Dioxus-0.7-to-0.8-Watchlist]]) trước khi cam kết.
- Có nhánh `leptos_0.9` đang phát triển chậm (cleanup + vài breaking change nhỏ), nhưng không có timeline chính thức.

**Version xác nhận:** bản ổn định mới nhất vẫn là dòng 0.8.x, cụ thể **0.8.19** (16/04/2026) — đúng phạm vi bài này. `0.9.0-alpha` tồn tại từ 19/05/2026 nhưng chưa nên dùng production.

*Nguồn: github.com/leptos-rs/leptos/issues/4707, docs.rs/crate/leptos/latest — truy cập 26/07/2026.*
