---
type: course
domain: languages/go
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [go, echo, echo-v5, migration, slog, observability]
source_checked: 2026-07-24
---

# Bài 29 — Echo v5 Migration

## Điều thay đổi về tư duy

Echo v5 là major mới. Migrate tốt nhất bằng vertical slice, không đổi toàn bộ project trong một commit.

```mermaid
flowchart LR
    V4["Echo v4 app"] --> A["Compile inventory"]
    A --> M["Middleware & context"]
    M --> E["Error handling"]
    E --> O["slog + OpenTelemetry"]
    O --> V5["Echo v5 verified"]
```

## Điểm cần kiểm tra

- Import path chuyển sang `github.com/labstack/echo/v5`.
- Public context và middleware API có breaking changes.
- Logging đi theo `log/slog`.
- Centralized error handler cần giữ contract response cũ.
- Echo v4 chỉ còn security/bug-fix support đến cuối 2026.

## Error contract

Đừng trả lỗi framework trực tiếp ra ngoài. Chuẩn hóa:

```go
type APIError struct {
    Code      string `json:"code"`
    Message   string `json:"message"`
    RequestID string `json:"requestId"`
}
```

Error handler nên ánh xạ domain error → HTTP status, log internal cause và không lộ stack/SQL.

## Migration lab

Chọn một feature gồm:

- Router group.
- Validation.
- Authentication middleware.
- Repository call.
- Error response.

Migrate feature đó, chạy contract tests trước khi chuyển feature tiếp theo.

## Gap cần tránh

- Thay logger nhưng làm mất trace/request ID.
- Dùng `Recover` như cách xử lý business error.
- Cho handler biết chi tiết database error.
- Nâng major mà không snapshot API contract.
- Không test middleware order.

## Liên kết

- [[Go-Zero-To-Hero/Bai-14-Echo|Echo nền tảng]]
- [[Go-Zero-To-Hero/Bai-19-Config-Log-Trace|Logging và Tracing]]
- [[concepts/opentelemetry-deep-dive|OpenTelemetry]]
- [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Framework Radar]]

## Nguồn

- [Echo repository và v5 policy](https://github.com/labstack/echo)
- [Echo 5.3.1 release](https://github.com/labstack/echo/releases/tag/v5.3.1)


## Cập nhật 26/07/2026

Xác nhận **v5.3.1 vẫn là bản mới nhất** (echo.labstack.com). Hai điểm bảo mật/hành vi quan trọng nên bổ sung vào checklist migration:

- **`c.RealIP()` đổi hành vi mặc định trong v5**: giờ trả về `request.RemoteAddr` trừ khi bạn cấu hình `e.IPExtractor` tường minh — không còn tự đọc header có thể giả mạo (`X-Forwarded-For`, `X-Real-IP`) như v4. Nếu PDMS đứng sau load balancer/reverse proxy và dựa vào `RealIP()` cho rate-limit hay audit log theo IP, **bắt buộc phải cấu hình `IPExtractor`** khi migrate, nếu không toàn bộ request sẽ ghi nhận IP của proxy nội bộ thay vì client thật.
  ```go
  e.IPExtractor = echo.ExtractIPFromXFFHeader() // hoặc ExtractIPFromRealIPHeader, tuỳ hạ tầng
  ```
- **Security advisory GHSA-vfp3-v2gw-7wfq** (đã backport về v5.2.0): một path có ký tự phân tách đã encode (`/` hoặc `\`) trong URL static file có thể bypass middleware ở route-level (kể cả authentication trên route lân cận) và lộ static file. Ảnh hưởng cả `StaticDirectoryHandler` và middleware `Static`. Nếu có service PDMS serve static file qua Echo, kiểm tra đã lên ≥ v5.2.0.

*Nguồn: github.com/labstack/echo/releases, echo.labstack.com — truy cập 26/07/2026.*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc và ghi chú 26/07/2026 giữ nguyên bên trên. `[nguồn]` = pkg.go.dev `labstack/echo/v5` (**v5.5.0, 12/12/2026**), echo.labstack.com (`/guide/ip-address/`, `/middleware/cors/`, `/middleware/rate-limiter/`), GitHub Advisory **GHSA-vfp3-v2gw-7wfq** (bản lưu 30/11/2026). Không chạy Echo (không tải được module). Liên quan: [[Go-Zero-To-Hero/Bai-14-Echo|Bài 14]] (phụ lục), [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Bài 26]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | "Xác nhận v5.3.1 vẫn là bản mới nhất" | Phiên bản | **Lỗi thời.** pkg.go.dev (bản lưu 22/12/2026) ghi **v5.5.0, 12/12/2026** (trang cũng có cảnh báo "not in the latest version of its module"). Hai dòng dẫn nguồn `v5.3.1` trong mục "Nguồn" không còn là bản mới nhất. | `[nguồn]` |
| 2 | "Echo v4 chỉ còn security/bug-fix support đến cuối 2026" | Chính sách | **Cụ thể hơn và khác một chút**: pkg.go.dev v5: "v4 receives **bug fixes until 2026-12-31** and **security fixes until 2027-12-31**" — tức vá lỗi thường dừng **9 ngày nữa** (tính từ 22/12/2026), vá bảo mật còn thêm một năm. | `[nguồn]` |
| 3 | "Public context và middleware API có breaking changes" | Mô tả mơ hồ | Điểm thấy được trong tài liệu: handler dùng **`*echo.Context`** (con trỏ) — ví dụ `func hello(c *echo.Context) error`; `NewContext` trả `*Context`. **v4 dùng `echo.Context` (interface)**. Trang đã đọc xác nhận `middleware.RequestLogger()` và `middleware.Recover()` tồn tại; **CORS/RateLimiter/KeyAuth không thấy** trên đoạn đã đọc (không có nghĩa là không có — `/middleware/cors/` và `/middleware/rate-limiter/` có trên echo.labstack.com, xem hàng 6). | `[nguồn]` |
| 4 | "Logging đi theo `log/slog`" | Điểm kiểm tra | **Chưa xác nhận** từ các trang đã đọc (chỉ thấy `middleware.RequestLogger()`). Coi là giả định tới khi đọc `Logger` của v5. | `[chưa chạy]` |
| 5 | Ghi chú 26/07: "`c.RealIP()` đổi hành vi mặc định trong v5" | Cảnh báo bảo mật | **Xác nhận và chính xác hoá**: guide IP address của Echo: "**v5 (default since v5.1.0)**: without `Echo#IPExtractor`, v5 uses the **direct peer address** from the network layer and ignores client-supplied IP headers"; v4 (legacy): mặc định "still trusts X-Forwarded-For and X-Real-IP from any client". Vậy: **trước 5.1.0 hành vi có thể giống v4** (chưa xác nhận từ nguồn đọc) — ghi chú gốc nói "trong v5" chung chung. Hàm `ExtractIPFromXFFHeader(...TrustOption)` lấy **IP đầu tiên từ phải mà bạn không tin** (không phải ngoài cùng bên trái); mặc định tin loopback, link-local, private, unique-local; tuỳ chọn `TrustLoopback`, `TrustLinkLocal`, `TrustPrivateNet`, `TrustIPRange`. `ExtractIPFromRealIPHeader(...)` cho proxy dùng `X-Real-IP`; `ExtractIPDirect()` khi không có proxy. Với header extractor, proxy ngoài cùng phải **không chuyển tiếp header** do client gửi, nếu không client **vẫn giả được**. | `[nguồn]` |
| 6 | §Gap "Dùng `Recover` như cách xử lý business error" | Cảnh báo | Hợp lý. Thêm: CORS `AllowOrigins` **bắt buộc đặt**, `"*"` + `AllowCredentials: true` bị **từ chối** (panic ở `CORS`/`CORSWithConfig`; `ToMiddleware()` trả lỗi); rate limiter `NewRateLimiterMemoryStore` tham số `float64` req/giây, mặc định khoá theo `c.RealIP()`, docs cảnh báo ~16k định danh trở lên và không dùng chung giữa bản sao (Bài 14 hàng 4–6). | `[nguồn]` |
| 7 | Ghi chú: "Security advisory GHSA-vfp3-v2gw-7wfq (đã backport về v5.2.0)" | Tóm tắt | **Xác nhận**: advisory **CVE-2026-55677 / GHSA-vfp3-v2gw-7wfq**, "Encoded slash (%2F) bypasses route-level protection and exposes static files", **High, CVSS 7.5** (CWE-22). Phiên bản bị ảnh hưởng: **`echo/v4 < 4.15.3`** (vá ở 4.15.3), **`echo/v5 < 5.2.0`** (vá ở 5.2.0), `echo` v3 **≤ 3.3.10 không có bản vá**. Cơ chế: router khớp theo đường dẫn **chưa giải mã**, static handler lại giải mã `%2F` ⇒ `/admin%2Fsecret.txt` **không khớp** route `/admin/*` có middleware nhưng static handler mở `admin/secret.txt`. Mẫu dễ bị: nhóm `/admin` có xác thực **cùng với** file server tĩnh gốc `/`. Công bố 14/06/2026 (maintainer), NVD 26/06/2026. **Ghi chú gốc bỏ sót v4**: nếu bạn còn ở v4 thì cần **≥ 4.15.3**. | `[nguồn]` |
| 8 | Quy trình "vertical slice" + contract test | Khuyến nghị | Hợp lý. Gợi ý bổ sung từ phụ lục Bài 14–15: kiểm `IPExtractor`, `HostPolicy` của autocert (`nil` cho phép mọi host), và `Content-Type`/trả lỗi (đừng `Sprintf("%v")` message dạng map). | `[nguồn]` |
| 9 | Mẫu `APIError` | Ví dụ | Compile được (struct thuần). `RequestID` lấy từ header `X-Request-ID` — nhớ rằng nếu **client tự gửi** header đó, đừng tin nó làm khoá bảo mật. | `[mô hình]` |

### Mẫu dùng ngay (chưa biên dịch với Echo v5)

```go
// Sau reverse proxy tin cậy
e.IPExtractor = echo.ExtractIPFromXFFHeader() // v4 & v5; v4: BẮT BUỘC đặt
// Sửa lỗ hổng GHSA-vfp3-v2gw-7wfq: go get github.com/labstack/echo/v4@>=4.15.3 hoặc echo/v5@>=5.2.0
```
Tên hàm lấy từ guide IP address đã đọc; **chưa chạy** (không tải được module).

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Static file server ở `/` cùng nhóm xác thực | lộ file qua `%2F` | cập nhật ≥ 4.15.3 / 5.2.0 |
| Không đặt `IPExtractor` sau proxy | IP = IP proxy (v5) hoặc giả được (v4) | đặt extractor theo hạ tầng |
| Echo v4 sau 31/12/2026 | chỉ còn vá bảo mật | lên kế hoạch v5 |
| `AllowOrigins:"*"` + credentials | panic khi khởi động | liệt kê origin |

### Lab & tự kiểm tra
1. Khi tải được Echo: dựng nhóm `/admin` có middleware và file server `/`, gửi `GET /admin%2Fsecret.txt` trên phiên bản cũ và đã vá (ghi `[chạy]` chỉ khi bạn tự chạy).
2. Kiểm tra `go list -m github.com/labstack/echo/v4` của dự án.
3. [ ] Hạn vá lỗi thường của v4? [ ] Phiên bản vá GHSA-vfp3 cho v5? [ ] Vì sao `ExtractIPFromXFFHeader` không lấy IP ngoài cùng bên trái?
