---
type: course
domain: languages/go
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [go, chi, router, middleware, graceful-shutdown, security]
source_checked: 2026-07-24
---

# Bài 30 — Chi 5.3 Production Router

## Vì sao Chi quan trọng

Chi giữ nguyên `net/http` contract, nên giá trị lớn nhất là composability thay vì framework magic.

```mermaid
flowchart LR
    R["http.Request"] --> M1["Request ID"]
    M1 --> M2["Auth"]
    M2 --> M3["Timeout"]
    M3 --> H["http.Handler"]
    H --> E["Central error mapping"]
```

## Update 5.3

Dòng 5.3 tăng minimum Go, harden redirect middleware, sửa trường hợp handler có thể bị gọi hai lần và cải thiện ví dụ graceful shutdown.

## Middleware order

Thứ tự gợi ý:

1. Recover.
2. Request ID.
3. Access log.
4. Real IP sau khi xác thực proxy.
5. Timeout/deadline.
6. Authentication/authorization.
7. Handler.

Không đặt retry middleware quanh handler ghi dữ liệu nếu chưa có idempotency.

## Graceful shutdown

```go
srv := &http.Server{Addr: ":8080", Handler: router}

ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
defer cancel()

go srv.ListenAndServe()
<-ctx.Done()

shutdownCtx, stop := context.WithTimeout(context.Background(), 15*time.Second)
defer stop()
_ = srv.Shutdown(shutdownCtx)
```

## Gap cần tránh

- Tưởng router nhỏ đồng nghĩa service tự động đơn giản.
- Middleware ghi response rồi vẫn gọi `next`.
- Dùng URL redirect với input chưa kiểm tra.
- Timeout HTTP ngắn hơn thời gian drain hợp lệ.
- Domain layer phụ thuộc `chi.URLParam`.

## Lab

Viết integration test chứng minh:

- Handler chỉ chạy một lần.
- Request đang xử lý được drain.
- Request mới bị từ chối sau shutdown.
- Context cancellation tới repository.

## Liên kết

- [[Go-Zero-To-Hero/Bai-15-Chi-Clean-Architecture|Chi + Clean Architecture]]
- [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|net/http]]
- [[concepts/clean-architecture-hexagonal|Clean Architecture]]
- [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Framework Radar]]

## Nguồn

- [Chi releases](https://github.com/go-chi/chi/releases)


## Cập nhật 26/07/2026

Xác nhận **v5.3.0 vẫn là bản mới nhất** (phát hành 22/05/2026, nguồn github.com/go-chi/chi/releases). Điểm quan trọng nhất trong 5.3.0 mà bài này nên phản ánh vào mục "Middleware order":

- **`middleware.RealIP` cũ đã được thay bằng 4 hàm tường minh**, buộc bạn chọn đúng mô hình trust thay vì dùng một middleware "đoán":
  ```go
  middleware.ClientIPFromHeader(trustedHeader string)          // tin 1 header cụ thể (vd "CF-Connecting-IP")
  middleware.ClientIPFromXFF(trustedIPPrefixes ...string)       // tin X-Forwarded-For, giới hạn theo IP prefix của proxy
  middleware.ClientIPFromXFFTrustedProxies(numTrustedProxies int) // tin N hop cuối trong chain X-Forwarded-For
  middleware.ClientIPFromRemoteAddr(h http.Handler) http.Handler  // không tin header nào, chỉ dùng RemoteAddr
  ```
  Đây là thay đổi tốt cho production: version cũ (`middleware.RealIP`) tin `X-Forwarded-For`/`X-Real-IP` mặc định mà không giới hạn số hop hay proxy nào được tin — rủi ro spoofing IP nếu client có thể tự set header. Với PDMS chạy sau ALB/ingress trên EKS, `ClientIPFromXFFTrustedProxies(1)` (hoặc số hop đúng theo topology) là lựa chọn an toàn hơn `ClientIPFromRemoteAddr` (sẽ luôn thấy IP của ALB) và an toàn hơn nhiều so với tin mù `X-Forwarded-For`.

*Nguồn: github.com/go-chi/chi/releases/tag/v5.3.0 — truy cập 26/07/2026.*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc và ghi chú 26/07/2026 giữ nguyên bên trên. `[nguồn]` = pkg.go.dev `chi/v5/middleware` (trang hiện **v5.5.0, 14/10/2026**, có cảnh báo còn bản mới hơn). `[chạy]` = chạy trên Go 1.24.7 bằng **stdlib** (không tải được Chi). Liên quan: [[Go-Zero-To-Hero/Bai-15-Chi-Clean-Architecture|Bài 15]] (phụ lục), [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|Bài 9]], [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Bài 26]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | "Xác nhận v5.3.0 vẫn là bản mới nhất" (26/07) | Phiên bản | **Lỗi thời**: pkg.go.dev hiện **v5.5.0 (14/10/2026)**. Tiêu đề bài "Chi 5.3" vẫn đúng cho nhóm API `ClientIPFrom*` (thêm ở v5.3.0) nhưng đừng ghim 5.3. | `[nguồn]` |
| 2 | Mục "Middleware order" bước 4: "Real IP sau khi xác thực proxy" | Thứ tự | **`middleware.RealIP` đã `Deprecated`**: doc nói nó "vulnerable to IP spoofing" (ghi lại `RemoteAddr` từ header bất kể hạ tầng có đặt hay không) và dẫn 3 advisory (GHSA-3fxj-6jh8-hvhx, GHSA-rjr7-jggh-pgcp, GHSA-9g5q-2w5x-hmxf). Thay bằng nhóm `ClientIPFrom*` + `GetClientIP(ctx)`. | `[nguồn]` |
| 3 | Ghi chú 26/07: chữ ký 4 hàm | Chữ ký | **Một chữ ký sai**: `ClientIPFromHeader(trustedHeader string, trustedIPPrefixes ...string)` (có thêm tham số prefix, không chỉ một `string`). Đúng: `ClientIPFromXFF(trustedIPPrefixes ...string)`, `ClientIPFromXFFTrustedProxies(numTrustedProxies int)`, `ClientIPFromRemoteAddr(h http.Handler) http.Handler` (**không** phải constructor trả middleware — dùng trực tiếp `r.Use(middleware.ClientIPFromRemoteAddr)`). Đọc IP bằng **`middleware.GetClientIP(ctx)`** (trả `""` nếu chưa đặt) — **không còn** đọc `r.RemoteAddr` đã bị ghi đè như `RealIP`. | `[nguồn]` |
| 4 | Ngữ nghĩa từng hàm (mới) | — | `ClientIPFromXFF`: duyệt `X-Forwarded-For` **từ phải sang trái**, bỏ qua các CIDR tin cậy, IP **không tin cậy đầu tiên** là client; yêu cầu ≥1 prefix, **panic lúc khởi động** nếu thiếu/prefix sai. `ClientIPFromXFFTrustedProxies(n)`: n = số hop proxy chính xác (n<1 → panic); doc khuyên dùng `ClientIPFromXFF` khi biết CIDR. `ClientIPFromHeader`: chỉ an toàn với header mà proxy **ghi đè mỗi request** (ví dụ `CF-Connecting-IP`); nhiều giá trị thì lấy giá trị cuối. `ClientIPFromRemoteAddr`: chỉ khi **không có** reverse proxy. Số hop sai (ALB + ingress = 2 hop?) cho IP sai ⇒ đếm theo topology thật. | `[nguồn]` |
| 5 | Ghi chú gốc: khuyên `ClientIPFromXFFTrustedProxies(1)` cho ALB trên EKS | Khuyến nghị | Chưa chắc đúng: nếu có **ALB → ingress controller → pod** thì số hop có thể >1; doc **khuyên ưu tiên `ClientIPFromXFF` với CIDR** khi biết dải IP proxy. Số hop phải đếm theo topology thực tế, không giả định. | `[nguồn]` |
| 6 | Sơ đồ + thứ tự "Recover → Request ID → Access log" | Thứ tự | Doc `middleware.Logger`: nên đặt **trước `Recoverer`** trong chuỗi (để log được cả request bị panic). Thứ tự của bài đặt Recover ngoài cùng, ngược khuyến nghị đó — nếu dùng `Logger` chuẩn của Chi, hãy đảo (RequestID → Logger → Recoverer). Với access log tự viết bọc **ngoài** `Recoverer`, bài toán tương tự: panic phải bị bắt *trong* hoặc ghi nhận 500 ở logger. | `[nguồn]` |
| 7 | `Timeout` (bước 5) | Mô tả | Doc: huỷ context sau thời hạn và trả **504**; **handler phải theo dõi `ctx.Done()`** nếu không timeout bị bỏ qua (Bài 15 hàng 2). Timeout HTTP của bài nên **nhỏ hơn** thời gian drain nhưng lớn hơn p99 hợp lệ. | `[nguồn]` |
| 8 | Ví dụ Graceful shutdown: `go srv.ListenAndServe()` | Mẫu code | **Nuốt lỗi.** Đã chạy: khi cổng bận `ListenAndServe` trả ngay `listen tcp …: bind: address already in use`, nhưng mẫu bỏ lỗi này ⇒ process vẫn sống chờ tín hiệu mà không phục vụ gì. Cần bắt lỗi (và bỏ qua `http.ErrServerClosed`). | `[chạy]` |
| 9 | `signal.NotifyContext(..., os.Interrupt)` | Mẫu code | **Thiếu `SIGTERM`.** Kubernetes gửi **SIGTERM** khi dừng pod; mẫu chỉ bắt Ctrl-C. Đã chạy chương trình mô hình: đăng ký chỉ `os.Interrupt` rồi nhận SIGTERM ⇒ tiến trình bị **kết thúc ngay (exit 143, "Terminated")**, không drain gì cả; đăng ký thêm `syscall.SIGTERM` ⇒ `ctx` bị huỷ (`context canceled`) và shutdown chạy bình thường. | `[chạy]` |
| 10 | "Request đang xử lý được drain / request mới bị từ chối" (Lab) | Hành vi | Đã chạy mô hình stdlib: handler chạy 500 ms đang xử lý; `Shutdown` trả `nil` sau ~500 ms **và request đang chạy nhận 200**; request mới sau đó nhận `connection refused`. Cảnh báo: kết nối bị **hijack** (WebSocket/SSE tự quản) **không** được `Shutdown` đợi (Bài 12 hàng 16). | `[chạy]` |
| 11 | Timeout shutdown 15 s | Số liệu | Phải **nhỏ hơn** `terminationGracePeriodSeconds` (mặc định K8s 30 s — tài liệu K8s, suy ra từ Bài 21 hàng về preStop) trừ thời gian `preStop`; nếu không SIGKILL cắt ngang. | `[mô hình]` |
| 12 | "Dòng 5.3 tăng minimum Go, harden redirect, sửa handler gọi hai lần" | Mô tả | **Chưa xác nhận từ notes** đã đọc (chỉ thấy API `ClientIPFrom*` và deprecation `RealIP`); không biết con số Go tối thiểu. Đọc `go.mod` của tag bạn dùng. | `[chưa chạy]` |
| 13 | Lab "Handler chỉ chạy một lần" | Kiểm thử | Hợp lý; đếm số lần gọi bằng `atomic.Int32` trong handler và gọi qua `httptest` — **cần Chi** để chứng minh lỗi cũ (chưa chạy). | `[chưa chạy]` |

### Mẫu dùng ngay (stdlib, đã chạy phần shutdown)

```go
ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
defer stop()
errc := make(chan error, 1)
go func() { if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) { errc <- err } }()
select {
case err := <-errc: log.Fatal(err)       // cổng bận, v.v.
case <-ctx.Done():
}
sctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
defer cancel()
_ = srv.Shutdown(sctx)
```
Với Chi: `r.Use(middleware.ClientIPFromXFF("10.0.0.0/8"))` rồi `middleware.GetClientIP(r.Context())` (chữ ký theo pkg.go.dev, chưa biên dịch với Chi).

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Bỏ qua lỗi của `ListenAndServe` | service "sống" nhưng không nghe | bắt lỗi, trừ `ErrServerClosed` |
| Chỉ bắt `os.Interrupt` | K8s kill ngay, mất request | thêm `syscall.SIGTERM` |
| Dùng `RealIP` | giả IP | `ClientIPFrom*` + `GetClientIP` |
| Đếm sai số hop proxy | IP sai | đếm topology / dùng CIDR |
| Logger sau Recoverer | panic không có log | Logger trước Recoverer |

### Lab & tự kiểm tra
1. Chạy lại mô hình shutdown với handler 3 s và timeout 1 s: quan sát `Shutdown` trả `context deadline exceeded`.
2. Với Chi: dựng `ClientIPFromXFF` + request giả `X-Forwarded-For: 6.6.6.6, 10.0.0.1` và in `GetClientIP` (ghi `[chạy]` sau khi tự chạy).
3. [ ] Vì sao thiếu SIGTERM nguy hiểm? [ ] `ClientIPFromXFF` duyệt hướng nào? [ ] Hàm nào thay `RealIP`?
