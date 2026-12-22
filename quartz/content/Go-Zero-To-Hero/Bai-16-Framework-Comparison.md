---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 16: Framework So Sánh & Decision Matrix

> **Mục tiêu:** Hiểu rõ trade-offs của từng framework, biết chọn đúng framework cho đúng use case.

---

## 1. Tổng quan Performance

```
┌──────────────────────────────────────────────────────────────┐
│           PERFORMANCE BENCHMARK (TechEmpower 2024)           │
│                   plaintext, req/s (higher=better)           │
│                                                              │
│  Fiber   ████████████████████████████ ~202,000              │
│  Echo    ██████████████████████ ~170,000                     │
│  Gin     ████████████████████ ~153,000                       │
│  Chi     ███████████████████ ~148,000                        │
│  net/http ████████████████ ~98,000                           │
│  Spring  ████ ~28,000                                        │
│                                                              │
│  JSON serialization, req/s:                                  │
│  Fiber   ██████████████████ ~142,000                         │
│  Gin     ████████████████ ~128,000                           │
│  Echo    ███████████████ ~120,000                            │
│                                                              │
│  NOTE: Chênh lệch trong real-world app << benchmark          │
│  DB query (3ms) >> framework overhead (<0.05ms)              │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Feature Matrix

```
┌──────────────────────────────────────────────────────────────┐
│              FEATURE COMPARISON MATRIX                       │
├─────────────────────┬────────┬────────┬────────┬────────────┤
│ Feature             │  Gin   │ Fiber  │  Echo  │  Chi       │
├─────────────────────┼────────┼────────┼────────┼────────────┤
│ HTTP Base           │net/http│fasthttp│net/http│ net/http   │
│ GitHub Stars ★      │ 75K    │ 35K    │ 30K    │ 18K        │
│ Request binding     │ ✅ Gin │ ✅ body│ ✅ auto│ ❌ manual  │
│ Validation built-in │ ✅     │ ❌     │ ✅     │ ❌         │
│ Middleware chain    │ ✅     │ ✅     │ ✅     │ ✅         │
│ Route groups        │ ✅     │ ✅     │ ✅     │ ✅ Mount() │
│ Path params         │ :id    │ :id    │ :id    │ {id}       │
│ Regex routes        │ ❌     │ ✅     │ ✅     │ ✅         │
│ Auto-TLS            │ ❌     │ ❌     │ ✅     │ ❌         │
│ WebSocket           │ ✅gorilla│ ✅    │ ✅     │ ✅gorilla  │
│ Server-sent events  │ ✅     │ ✅     │ ✅     │ ✅         │
│ HTTP/2              │ net/http│ ❌     │ ✅     │ net/http   │
│ net/http compat     │ ✅     │ ❌     │ ✅     │ ✅         │
│ Prefork (multi-proc)│ ❌     │ ✅     │ ❌     │ ❌         │
│ Swagger/OpenAPI     │ swaggo │ fiber-swagger│swaggo│ swaggo│
│ Learning curve      │ Easy   │ Easy   │ Medium │ Medium     │
│ Community           │ ★★★★★ │ ★★★★  │ ★★★★  │ ★★★       │
└─────────────────────┴────────┴────────┴────────┴────────────┘
```

---

## 3. Decision Tree

```
START: Chọn Go Framework cho project mới
│
├── Cần tương thích với net/http ecosystem?
│   (OAuth libs, WebAuthn, specific middleware)
│   │
│   └── YES → Loại Fiber → Chọn Gin/Echo/Chi
│
├── Muốn maximum performance, chạy Linux + prefork?
│   │
│   └── YES → FIBER ✅
│
├── Muốn Clean Architecture rõ ràng, tự chọn components?
│   │
│   └── YES → CHI ✅
│
├── Team nhỏ, cần productivity cao, ecosystem lớn?
│   │
│   └── YES → GIN ✅
│
├── Cần Auto-TLS, standard context, balanced features?
│   │
│   └── YES → ECHO ✅
│
└── Building microservice at Google/Uber scale?
    │
    └── Consider Encore / Kratos (opinionated microservice frameworks)
```

---

## 4. Use Case Mapping

| Use Case | Recommendation | Lý do |
|---|---|---|
| General REST API | **Gin** | Ecosystem lớn, community, dễ hire |
| High-traffic gateway | **Fiber** | Prefork, max throughput |
| API với Auto-TLS | **Echo** | Built-in Let's Encrypt |
| Clean Architecture | **Chi** | Minimal, composable |
| Enterprise app | **Echo** hoặc **Gin** | Battle-tested, tài liệu nhiều |
| Rapid prototype | **Gin** | Ít boilerplate nhất |
| IoT/telemetry | **Fiber** | High message rate, low overhead |
| gRPC + REST | **Go-kit** hoặc **Kratos** | Transport agnostic |
| PDMS-like (Banking) | **Gin** hoặc **Chi+Clean** | Compliance + testability |

---

## 5. Code Style Comparison

```go
// ── SAME ENDPOINT: GET /documents/:id ──

// GIN
r.GET("/documents/:id", func(c *gin.Context) {
    id := c.Param("id")
    doc, err := svc.Get(c.Request.Context(), id)
    if err != nil {
        c.JSON(404, gin.H{"error": err.Error()})
        return
    }
    c.JSON(200, doc)
})

// FIBER
app.Get("/documents/:id", func(c *fiber.Ctx) error {
    id := c.Params("id")
    doc, err := svc.Get(c.Context(), id)
    if err != nil {
        return fiber.NewError(404, err.Error())
    }
    return c.JSON(doc)
})

// ECHO
e.GET("/documents/:id", func(c echo.Context) error {
    id := c.Param("id")
    doc, err := svc.Get(c.Request().Context(), id)
    if err != nil {
        return echo.NewHTTPError(404, err.Error())
    }
    return c.JSON(200, doc)
})

// CHI + standard net/http
r.Get("/documents/{id}", func(w http.ResponseWriter, r *http.Request) {
    id := chi.URLParam(r, "id")
    doc, err := svc.Get(r.Context(), id)
    if err != nil {
        http.Error(w, err.Error(), 404)
        return
    }
    json.NewEncoder(w).Encode(doc)
})
```

---

## 6. Ecosystem Extras

```
┌──────────────────────────────────────────────────────────────┐
│                 ECOSYSTEM COMPARISON                         │
├──────────────────────────────────────────────────────────────┤
│  Gin Ecosystem:                                              │
│  ├── gin-contrib/cors          — CORS                        │
│  ├── gin-contrib/sessions      — Session management          │
│  ├── gin-contrib/cache         — Response caching            │
│  ├── appleboy/gin-jwt          — JWT helper                  │
│  └── swaggo/gin-swagger        — Swagger UI                  │
│                                                              │
│  Fiber Ecosystem:                                            │
│  ├── gofiber/contrib/...       — Official contrib packages   │
│  ├── fiber/middleware/*        — 20+ built-in middlewares    │
│  └── fiber/storage/*           — Redis, MongoDB adapters     │
│                                                              │
│  Echo Ecosystem:                                             │
│  ├── echo/middleware           — 20+ official middlewares    │
│  └── labstack/echo-contrib     — Community packages          │
│                                                              │
│  Chi Ecosystem:                                              │
│  ├── go-chi/cors               — CORS                        │
│  ├── go-chi/jwtauth            — JWT auth                    │
│  ├── go-chi/render             — Response rendering          │
│  └── ANY net/http middleware   — Full compatibility          │
└──────────────────────────────────────────────────────────────┘
```

---

## 7. My Recommendation cho PDMS Project

```
┌──────────────────────────────────────────────────────────────┐
│              PDMS RECOMMENDATION                             │
│                                                              │
│  Primary: GIN                                                │
│  ├── Lý do: Ecosystem lớn nhất, Keycloak integration        │
│  │         dễ dàng với net/http libs                        │
│  ├── + gin-gonic/gin + GORM + go-redis                      │
│  └── + swaggo cho API docs                                  │
│                                                              │
│  Alternative: CHI + Clean Architecture                       │
│  ├── Nếu team muốn DDD/Clean Architecture thuần túy         │
│  ├── + chi/jwtauth cho Keycloak JWT validation              │
│  └── + chi/render cho consistent JSON responses             │
│                                                              │
│  Avoid Fiber cho PDMS vì:                                   │
│  ├── Keycloak OAuth2 libs thường dùng net/http              │
│  └── Banking system cần compliance — ít thư viện exotic hơn│
└──────────────────────────────────────────────────────────────┘
```

---

## 8. Tổng kết Bài 16

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Fiber fastest nhưng không net/http compatible   │
│  ✅ Gin: biggest community, easiest start           │
│  ✅ Echo: auto-TLS, standard context, balanced      │
│  ✅ Chi: minimal, composable, clean architecture    │
│  ✅ Framework overhead < 0.05ms — không quyết định  │
│     performance, DB query mới là bottleneck         │
│  ✅ Chọn framework theo team size, use case, compat │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-17-Kafka-Sarama|Bài 17: Kafka với Go — Sarama & confluent-kafka-go]]

---
*Tags: #go #gin #fiber #echo #chi #framework-comparison #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. `[đo]` = benchmark stdlib thật trên Go 1.24.7 (2 vCPU, `httptest`, **không qua mạng**). `[nguồn]` = GitHub/pkg.go.dev đã đọc ngày 22/12/2026 hoặc gần đó (ngày lưu bản sao ghi trong từng ghi chú). `[chưa chạy]` = không kiểm được. Chi tiết từng framework: [[Go-Zero-To-Hero/Bai-11-Gin-Core|Bài 11]], [[Go-Zero-To-Hero/Bai-13-Fiber|13]], [[Go-Zero-To-Hero/Bai-14-Echo|14]], [[Go-Zero-To-Hero/Bai-15-Chi-Clean-Architecture|15]]; radar mới: [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Bài 26]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 "TechEmpower 2024" + toàn bộ số req/s | Fiber 202k, Echo 170k, Gin 153k, Chi 148k, net/http 98k, Spring 28k | **Không kiểm được.** Trang techempower.com/benchmarks đã đọc không liệt kê vòng, ngày hay số req/s cho các framework này. Các số không có nguồn, thứ tự Echo > Gin > Chi chưa có bằng chứng, và Spring **28k** càng đáng ngờ vì phụ thuộc cấu hình. **Đừng trích dẫn** (kể cả Bài 13 đã bị đính chính: "Gin chậm hơn 32%" sai phép tính). | `[chưa chạy]` |
| 2 | §1 "framework overhead < 0.05 ms" | Trích như sự thật | Phép đo stdlib: `ServeMux` + handler mẫu (Go 1.24.7, 3 lần): **~152–207 ns/op, 16 B, 1 alloc** khi chỉ định tuyến (handler rỗng), và **~1049–1223 ns/op, 1032 B, 11 allocs** khi cộng `httptest.NewRecorder` + `Write` + `PathValue`. Tức **≈0,0002 ms** (định tuyến) tới **≈0,0012 ms** — thấp hơn mốc 0,05 ms trong bài hàng chục lần. Đây **chỉ là stdlib trong bộ nhớ**; không bao gồm TCP, TLS, parse header. Số của Gin/Fiber/Echo/Chi **không đo** (không tải được). Ý chính "DB query ≫ overhead" vẫn đúng về bậc độ lớn. | `[đo]` |
| 3 | §2 "GitHub Stars 75K / 35K / 30K / 18K" | Số sao | Đối chiếu: Gin **89,8k** (Bài 11, GitHub); Fiber **40,4k** (GitHub, bản lưu 16/12/2026); Chi **23,3k** (GitHub, bản lưu 03/12/2026); Echo: trang không hiện số sao ⇒ **chưa kiểm**. Số trong bảng đều đã cũ; số sao còn đổi theo ngày. | `[nguồn]` |
| 4 | §2 "Regex routes: Gin ❌" | Bảng tính năng | Chi **có** regexp trong tham số URL (README: ví dụ `{articleSlug:[a-z-]+}`) — hàng "Chi ✅" đúng. Gin/Echo/Fiber: **không kiểm**. | `[nguồn]` `[chưa chạy]` |
| 5 | §2 "HTTP/2: Gin net/http, Fiber ❌, Echo ✅, Chi net/http" | Echo là "✅", Gin/Chi chỉ ghi "net/http" | Mâu thuẫn trình bày: tất cả framework dựa `net/http` đều **thừa hưởng** HTTP/2 của stdlib nếu chạy qua TLS. Đã chạy: `http.Server` + `ServeTLS` không cấu hình h2 ⇒ client thương lượng được **`HTTP/2.0`** (Bài 14). Echo không có "ưu thế" ở đây. Fiber ❌: fasthttp — **chưa kiểm**. | `[chạy]` `[chưa chạy]` |
| 6 | §2 "Auto-TLS: chỉ Echo" | ❌ cho Gin/Chi | Auto-TLS đến từ `golang.org/x/crypto/acme/autocert` (gắn vào bất kỳ `http.Server`/`net.Listener`, kể cả Gin/Chi) — đã đọc docs `autocert` (Bài 14). Echo chỉ bọc sẵn. | `[nguồn]` `[mô hình]` |
| 7 | §2 "Validation built-in: Echo ✅" | Bảng | Mâu thuẫn Bài 14: Echo chỉ có interface, bạn tự cài validator (Bài 14 hàng 3). | `[mô hình]` |
| 8 | §2 "WebSocket ✅" | Tất cả ✅ | Gin/Chi/Echo dùng gorilla ở bài; Fiber/Echo "✅" không nêu thư viện. gorilla/websocket có **bản v1.5.3 (14/06/2024)** và cảnh báo có bản module mới hơn (Bài 12); không kiểm trạng thái bảo trì. | `[nguồn]` |
| 9 | §5 Code style (Gin) | `c.JSON(404, err.Error())` | Trả thẳng `err.Error()` ra client có thể lộ chi tiết nội bộ (xem Bài 11 hàng `err.Error()`); và trả **404 cho mọi lỗi** (kể cả lỗi DB 500) là sai ngữ nghĩa. Cùng lỗi ở bản Fiber/Echo/Chi (`http.Error(w, err.Error(), 404)`). | `[mô hình]` |
| 10 | §5 Chi: `json.NewEncoder(w).Encode(doc)` | Không đặt Content-Type | `Encode` **không** đặt `Content-Type: application/json`; stdlib sẽ **đoán** (`text/plain; charset=utf-8` cho nội dung JSON dạng văn bản). Bản Gin/Fiber/Echo thì `c.JSON` tự đặt. Mẫu so sánh không "cùng hành vi". Chưa chạy trong lượt này. | `[mô hình]` `[chưa chạy]` |
| 11 | §3 Decision tree "Loại Fiber nếu cần net/http" | Dẫn tới Fiber không dùng được | Hợp lý theo kiến trúc fasthttp (Bài 13 xác nhận "built on top of Fasthttp"); nhưng cây quyết định **bỏ sót**: Go 1.22+ `ServeMux` (có method + `{id}`) đủ cho nhiều API nhỏ (đã chạy `GET /documents/{id}` ở Bài 15) — không cần framework. | `[chạy]` `[mô hình]` |
| 12 | §7 PDMS recommendation | "Gin ecosystem lớn nhất, Keycloak dễ" | Là **đánh giá chủ quan**, không có số liệu. Điều nên kiểm: thư viện Keycloak/OIDC bạn thực sự dùng chạy được trên framework nào; Chi cũng 100% net/http (Bài 15 hàng 13). Rủi ro bảo mật mặc định: Gin tin mọi proxy (Bài 12), Echo v4 tin XFF (Bài 14), `chi.RealIP` deprecated (Bài 15) — ghi vào checklist chọn framework. | `[nguồn]` `[mô hình]` |
| 13 | §1 "Spring ~28k" | So Go với Spring | So sánh **hai ngôn ngữ/runtime khác cấu hình** bằng một số không nguồn — bỏ ra khỏi quyết định. Với PDMS (Java 21 + virtual threads) hãy đo bằng workload thật. | `[chưa chạy]` |

### Bảng so sánh bổ sung (từ phụ lục Bài 12–15, đã có nguồn)

| Hạng mục | Gin | Fiber | Echo | Chi |
|---|---|---|---|---|
| Phiên bản đã đọc | v1.12.0 (28/02/2026) | v3.7.0 (09/11/2026), cần Go 1.26+ | v5.5.0 (12/12/2026); v4 hết sửa lỗi 31/12/2026 | v5.5.0 (14/10/2026) |
| IP client mặc định | tin mọi proxy ("NOT safe") | chưa kiểm | v5 an toàn (peer); v4 tin XFF | `RealIP` deprecated |
| Context | `*gin.Context` | `fiber.Ctx` (v3) | `*echo.Context` (v5) | stdlib |
| Rủi ro riêng | — | giá trị Ctx bị tái sử dụng | AutoTLS không HostPolicy | Timeout không tự hủy việc |

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Chọn framework theo req/s của một bài blog | sai ưu tiên | đo workload thật |
| Tin "overhead nhỏ" mà không đo DB/serialization | tối ưu nhầm chỗ | pprof trước |
| Bỏ qua mặc định bảo mật IP/proxy | né rate limit | cấu hình theo từng framework |
| Quên Content-Type khi dùng stdlib | client nhận text/plain | đặt header |

### Lab & tự kiểm tra
1. Chạy lại benchmark `ServeMux` (thêm `-cpu 1,2`) và so với số của mình; ghi `[đo]` cùng phần cứng.
2. Lập ma trận chọn framework cho dự án của bạn gồm: phụ thuộc net/http, cấu hình IP/proxy, nhu cầu WebSocket, phiên bản Go yêu cầu.
3. [ ] Vì sao các số TechEmpower trong bài không dùng được? [ ] Overhead định tuyến stdlib đo được cỡ nào? [ ] Auto-TLS có độc quyền của Echo không?
