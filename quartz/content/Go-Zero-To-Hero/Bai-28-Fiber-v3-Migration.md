---
type: course
domain: languages/go
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [go, fiber, fiber-v3, migration, fasthttp, performance]
source_checked: 2026-07-24
---

# Bài 28 — Fiber v3 Migration

## Mental model trước khi migrate

Fiber v3 chạy trên `fasthttp`, nên lifecycle không giống hoàn toàn `net/http`.

```mermaid
flowchart TD
    R["Request buffer được tái sử dụng"] --> C["fiber.Ctx"]
    C --> H["Handler"]
    H --> X{"Có giữ slice/string/reference?"}
    X -- Không --> S["An toàn trong request"]
    X -- Có --> K["Phải copy trước khi giữ"]
```

## Thay đổi chính

- Import path: `github.com/gofiber/fiber/v3`.
- Yêu cầu Go 1.25+.
- Context/handler API của v3 thay đổi.
- Interop với `net/http` tốt hơn nhưng có adapter overhead.
- Middleware production mở rộng: idempotency, host authorization, health check và rate limit.

## Quy trình migration

1. Nâng toolchain Go.
2. Đổi import path, để compiler chỉ ra API bị vỡ.
3. Migrate router và middleware trước.
4. Audit mọi nơi giữ dữ liệu lấy từ context.
5. Test file upload, streaming, WebSocket và proxy.
6. Benchmark bằng payload/workload thật.

## Ví dụ v3

```go
app := fiber.New()

app.Get("/documents/:id", func(c fiber.Ctx) error {
    id := c.Params("id")
    return c.JSON(fiber.Map{"id": id})
})
```

Nếu đưa `id` vào background job, hãy tạo bản copy độc lập thay vì giả định backing buffer tồn tại mãi.

## Gap cần tránh

- Dùng benchmark Fiber để suy ra toàn bộ service sẽ nhanh hơn.
- Gắn middleware `net/http` qua adapter ở mọi route rồi vẫn kỳ vọng zero-allocation.
- Tin proxy header không giới hạn.
- Dùng goroutine trong handler nhưng quên cancellation và ownership dữ liệu.
- Migrate đồng thời framework, database và architecture.

## Lab

Tạo benchmark ba endpoint:

- JSON nhỏ.
- Upload 5 MB.
- SSE giữ kết nối 30 giây.

Đo allocations/op, p99, memory giữ lại và behavior khi client ngắt kết nối.

## Liên kết

- [[Go-Zero-To-Hero/Bai-13-Fiber|Fiber nền tảng]]
- [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|net/http]]
- [[Go-Zero-To-Hero/Performance-Pitfalls-Go|Performance Pitfalls]]
- [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Framework Radar]]

## Nguồn

- [Fiber v3 repository](https://github.com/gofiber/fiber)
- [Fiber 3.4.0 release](https://github.com/gofiber/fiber/releases/tag/v3.4.0)


## Cập nhật 26/07/2026

Xác nhận **v3.4.0 vẫn là bản mới nhất** (nguồn: github.com/gofiber/fiber/releases). Ba điểm mới trong v3.4.0 chưa có ở bài này, đáng đưa vào lab tiếp theo:

- **HTTP method `QUERY` (RFC 10008)** — `app.Query("/search", handler)`, dùng khi cần gửi query phức tạp trong body thay vì URL (idempotent như GET, nhưng payload không giới hạn độ dài URL). Middleware CSRF/idempotency/cache đã hỗ trợ sẵn.
- **`SaveWithContext`/`DestroyWithContext`/... cho session** — cho phép truyền deadline/cancellation xuống tận storage backend khi ghi session, quan trọng nếu PDMS dùng Fiber session backed bởi Redis và cần timeout budget nhất quán.
- **`SharedState` (prefork-safe)** — key/value store dùng chung giữa các process khi bật `prefork`, khác với `app.State()` (chỉ local từng process). Cân nhắc nếu scale Fiber bằng prefork trên EKS node nhiều core thay vì nhiều pod.

*Nguồn: github.com/gofiber/fiber/releases/tag/v3.4.0 — truy cập 26/07/2026.*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc và ghi chú 26/07/2026 giữ nguyên bên trên. `[nguồn]` = trang Releases của Fiber (bản lưu 30/10/2026; trang không ghi năm), pkg.go.dev `gofiber/fiber/v3` (**v3.7.0, 09/11/2026**, trang cảnh báo còn bản mới hơn; README: "built on top of Fasthttp", cần **Go 1.26+**), docs.gofiber.io (mục Zero Allocation). Không chạy Fiber (không tải được module). Liên quan: [[Go-Zero-To-Hero/Bai-13-Fiber|Bài 13]] (phụ lục), [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Bài 26]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | Cập nhật 26/07: "v3.4.0 vẫn là bản mới nhất" | Phiên bản | **Lỗi thời.** Trang Releases (bản lưu 30/10/2026): **v3.6.1 (14/10, "Latest")**, v3.6.0 (12/10), v3.5.0 (13/08); song song nhánh v2: v2.52.16 (23/10). pkg.go.dev ghi **v3.7.0 (09/11/2026)**. Bản nên theo dõi hiện là dòng **3.7+**. | `[nguồn]` |
| 2 | "Yêu cầu Go 1.25+" | Thay đổi chính | Notes **v3.6.0**: "Require Go **1.26**"; README trên pkg.go.dev: "requires Go version `1.26` or higher". Với Go 1.25 hoặc thấp hơn không biên dịch được từ v3.6.0. Hãy ghim toolchain **trước** (đúng bước 1 của quy trình). | `[nguồn]` |
| 3 | Ghi chú 26/07: "`SharedState` mới trong v3.4.0" | Điểm mới | **Sai nguồn gốc phiên bản**: trang Releases gán `SharedState` cho **v3.3.0**, **không** có trong notes v3.4.0. Hai điểm còn lại xác nhận trong v3.4.0: **HTTP method `QUERY` (RFC 10008)** và `SaveWithContext`/`DestroyWithContext`/`RegenerateWithContext`/`ResetWithContext` cho session. Chi tiết cách `SharedState` hoạt động với prefork — **chưa đọc**. | `[nguồn]` |
| 4 | "Context/handler API của v3 thay đổi" + ví dụ `func(c fiber.Ctx) error` | Ví dụ | Khớp: pkg.go.dev liệt kê `type Ctx` (kiểu riêng, có `DefaultCtx`/`NewDefaultCtx`) và handler dùng `c fiber.Ctx` (không con trỏ). **`fiber.Map` và `c.JSON`** trong ví dụ **không đối chiếu** được từ các trang đã đọc ⇒ chưa biên dịch. | `[nguồn]` `[chưa chạy]` |
| 5 | Sơ đồ "Có giữ slice/string/reference? → copy" | Mô hình bộ nhớ | **Đúng và có nguồn**: docs Fiber (Zero Allocation): giá trị từ `fiber.Ctx` "not immutable by default and will be reused across requests"; muốn giữ phải sao chép hoặc bật `Immutable: true` ("at the cost of some performance"); docs còn nói `Immutable` **không bao phủ** giá trị `c.Bind()` ghi vào struct/map. Với `id := c.Params("id")` đưa vào job nền, dùng `strings.Clone(id)` (stdlib). | `[nguồn]` |
| 6 | "Middleware production mở rộng: idempotency, host authorization, health check và rate limit" | Danh sách | **Chưa xác nhận** các tên này từ trang đã đọc. Được xác nhận trong notes: v3.5.0 thêm `proxy.SecurityPolicy` (mặc định **từ chối upstream private/loopback và scheme không phải http(s)**), tag `binding_source` (thứ tự ưu tiên binding), `SkipUnmatchedRoutes` (đường nhanh 404/405); v3.6.0 thêm `csrf.NewCrossOriginProtection`, mặc định **8 KB** cho `ReadBufferSize`/`WriteBufferSize`, `c.Endpoint()`, `app.Render`, `DisableFlashMessages`, `RuleList` có thứ tự cho redirect/rewrite. | `[nguồn]` |
| 7 | "Interop `net/http` tốt hơn nhưng có adapter overhead" | Mô tả | Notes đã đọc **không nêu** chi phí adapter (không có số). Đừng đưa vào quyết định khi chưa tự đo (Bài 16 hàng 2: overhead định tuyến stdlib ~0,2–1,2 µs, chỉ stdlib). | `[chưa chạy]` |
| 8 | v3.6.0 "back on par with v2" | Hiệu năng | Notes v3.6.0 nói nâng `fasthttp v1.75.0` giúp v3 "back on par" với v2 — tức v3 **từng chậm hơn v2** trước đó; trích dẫn nội bộ của dự án, **không phải benchmark độc lập**. | `[nguồn]` |
| 9 | "Gap: Tin proxy header không giới hạn" | Cảnh báo | Đúng hướng; cơ chế proxy/IP của Fiber v3 (`ProxyHeader`, trusted proxy) **chưa đọc** ⇒ không khẳng định mặc định (Bài 13 hàng 10). `proxy.SecurityPolicy` ở trên là **middleware proxy ngược**, khác với tin cậy header IP. | `[nguồn]` `[chưa chạy]` |
| 10 | Lab SSE 30s + upload 5MB | Đo | Hợp lý; lưu ý Fiber v2 từng đặt `ReadTimeout`/`WriteTimeout`; SSE giữ kết nối lâu bị `WriteTimeout` cắt nếu cấu hình ngắn (suy ra, chưa đo). Nên đo trên chính workload đó và ghi nhãn `[đo]` sau khi tự chạy. | `[mô hình]` `[chưa chạy]` |

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Tin "v3.4.0 mới nhất" | thiếu vá lỗi | xem trang Releases/`go list -m -versions` |
| Dùng Go 1.25 với Fiber ≥ 3.6 | lỗi `go.mod` | Go 1.26+ |
| Giữ `c.Params()` trong goroutine | dữ liệu bị đổi | `strings.Clone` / `Immutable` |
| Gán nhầm tính năng vào phiên bản | hiểu sai tương thích | đọc notes từng bản |

### Lab & tự kiểm tra
1. Viết handler giữ `c.Params("id")` trong goroutine rồi gọi hai request song song (cần Fiber; ghi `[chạy]` sau khi tự chạy).
2. Lập bảng (phiên bản → Go tối thiểu → thay đổi phá vỡ) cho 3.3→3.7 bằng cách tự đọc notes.
3. [ ] Go tối thiểu của Fiber 3.6 là bao nhiêu? [ ] `Immutable` có bao phủ `Bind` không? [ ] `SharedState` thuộc bản nào?
