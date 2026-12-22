---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 14: Echo Framework — Clean & Balanced

> **Mục tiêu:** Nắm vững Echo — framework cân bằng giữa simplicity, performance và features. Standard context, group routing, auto-TLS.

---

## 1. Echo vs Gin — Key Differences

```
┌──────────────────────────────────────────────────────────────┐
│                   ECHO vs GIN                                │
├───────────────────────────┬──────────────────────────────────┤
│  GIN                      │  ECHO                            │
├───────────────────────────┼──────────────────────────────────┤
│  gin.Context              │  echo.Context (wraps std ctx)    │
│  c.ShouldBindJSON(&v)     │  c.Bind(&v) — auto detect type  │
│  c.JSON(200, obj)         │  c.JSON(200, obj) — same        │
│  router.Use(mw)           │  e.Use(mw) — same               │
│  gin.H{"key": val}        │  map[string]any{"key": val}      │
│  Uses gin.Context         │  Uses standard context.Context   │
│  Abort() to stop chain    │  return err to stop chain        │
│  No built-in validator    │  Built-in validator binder       │
└───────────────────────────┴──────────────────────────────────┘

KEY DIFFERENCE: Echo returns error from handlers — cleaner error flow
```

---

## 2. Setup & Hello World

```go
// go get github.com/labstack/echo/v4
// go get github.com/labstack/echo/v4/middleware

import (
    "github.com/labstack/echo/v4"
    "github.com/labstack/echo/v4/middleware"
)

func main() {
    e := echo.New()
    e.HideBanner = true // Ẩn ASCII banner khi start
    
    // Built-in middleware
    e.Use(middleware.Logger())
    e.Use(middleware.Recover())
    e.Use(middleware.RequestID())
    e.Use(middleware.Secure())
    e.Use(middleware.Compress())
    e.Use(middleware.CORS())
    
    // Routes
    e.GET("/health", func(c echo.Context) error {
        return c.JSON(200, map[string]string{"status": "ok"})
    })
    
    // Server config
    e.Server.ReadTimeout  = 15 * time.Second
    e.Server.WriteTimeout = 15 * time.Second
    
    e.Logger.Fatal(e.Start(":8080"))
}
```

---

## 3. echo.Context — Standard Context Integration

```go
// Echo's Context wraps standard library properly
func getDocument(c echo.Context) error {
    // Path param
    id := c.Param("id")
    
    // Query param
    page, _ := strconv.Atoi(c.QueryParam("page"))
    
    // Header
    token := c.Request().Header.Get("Authorization")
    
    // Request context (standard context.Context)
    ctx := c.Request().Context() // ← Direct access to std context!
    
    // Stored values (set by middleware)
    userID := c.Get("userID").(string)
    
    // Do work with standard ctx — compatible với tất cả thư viện!
    doc, err := docService.GetDocument(ctx, id)
    if err != nil {
        if errors.Is(err, ErrNotFound) {
            return echo.NewHTTPError(404, "document not found")
        }
        return err // → Global error handler sẽ xử lý
    }
    
    return c.JSON(200, doc)
}
```

---

## 4. Binding & Validation

```go
// Echo bind từ JSON, Form, Query params — auto detect
type CreateDocRequest struct {
    Title   string `json:"title"   form:"title"   query:"title"   validate:"required,min=1,max=255"`
    Content string `json:"content" form:"content"                  validate:"required"`
    Status  string `json:"status"                                  validate:"omitempty,oneof=draft active"`
}

// Custom validator (dùng go-playground/validator)
type CustomValidator struct {
    validator *validator.Validate
}

func (cv *CustomValidator) Validate(i interface{}) error {
    if err := cv.validator.Struct(i); err != nil {
        return echo.NewHTTPError(400, err.Error())
    }
    return nil
}

// Register validator
e.Validator = &CustomValidator{validator: validator.New()}

// Handler sử dụng
func createDocument(c echo.Context) error {
    var req CreateDocRequest
    
    // Bind tự động detect Content-Type
    if err := c.Bind(&req); err != nil {
        return echo.NewHTTPError(400, "invalid request body")
    }
    
    // Validate
    if err := c.Validate(&req); err != nil {
        return err // Already an HTTP error from validator
    }
    
    doc, err := docService.Create(c.Request().Context(), req)
    if err != nil {
        return err
    }
    
    return c.JSON(201, doc)
}
```

---

## 5. Error Handling — Echo's Approach

```go
// Echo propagates errors — handler returns error, NOT writes response directly

// Custom HTTP error
return echo.NewHTTPError(404, "document not found")
return echo.NewHTTPError(403, map[string]string{"error": "forbidden", "code": "AUTH_003"})

// Global error handler
e.HTTPErrorHandler = func(err error, c echo.Context) {
    code := 500
    message := "internal server error"
    
    var he *echo.HTTPError
    if errors.As(err, &he) {
        code = he.Code
        message = fmt.Sprintf("%v", he.Message)
    }
    
    // Log unexpected errors
    if code >= 500 {
        c.Logger().Error(err)
    }
    
    c.JSON(code, map[string]any{
        "error":      message,
        "request_id": c.Response().Header().Get(echo.HeaderXRequestID),
    })
}
```

---

## 6. Groups & Middleware

```go
// API versioning với groups
v1 := e.Group("/api/v1")
v1.Use(JWTMiddleware(cfg.JWTSecret))
v1.Use(middleware.RateLimiter(middleware.NewRateLimiterMemoryStore(20)))

// Documents group
docs := v1.Group("/documents")
docs.GET("", listDocuments)
docs.POST("", createDocument)
docs.GET("/:id", getDocument)
docs.PUT("/:id", updateDocument)
docs.DELETE("/:id", deleteDocument)

// Admin group — additional middleware
admin := v1.Group("/admin")
admin.Use(RequireRole("admin"))
admin.GET("/users", listUsers)
admin.PUT("/users/:id/role", updateUserRole)

// Public group — no auth
public := e.Group("")
public.GET("/health", healthCheck)
public.POST("/auth/login", login)
public.POST("/auth/register", register)
```

---

## 7. Middleware Example

```go
func JWTMiddleware(secret []byte) echo.MiddlewareFunc {
    return func(next echo.HandlerFunc) echo.HandlerFunc {
        return func(c echo.Context) error {
            auth := c.Request().Header.Get("Authorization")
            if !strings.HasPrefix(auth, "Bearer ") {
                return echo.NewHTTPError(401, "missing token")
            }
            
            claims, err := parseJWT(strings.TrimPrefix(auth, "Bearer "), secret)
            if err != nil {
                return echo.NewHTTPError(401, "invalid token")
            }
            
            c.Set("userID", claims.UserID)
            c.Set("userRole", claims.Role)
            
            return next(c) // return next(c) — đây là cách Echo stop/continue
        }
    }
}

// RequireRole
func RequireRole(roles ...string) echo.MiddlewareFunc {
    return func(next echo.HandlerFunc) echo.HandlerFunc {
        return func(c echo.Context) error {
            role := c.Get("userRole").(string)
            for _, r := range roles {
                if r == role { return next(c) }
            }
            return echo.NewHTTPError(403, "forbidden")
        }
    }
}
```

---

## 8. Auto-TLS với Let's Encrypt

```go
// Echo có built-in ACME/Let's Encrypt support
e := echo.New()
e.AutoTLSManager.Cache = autocert.DirCache("/var/www/.cache")

// Tự động request certificate
e.Logger.Fatal(e.StartAutoTLS(":443"))

// Với custom domain
e.AutoTLSManager.HostPolicy = autocert.HostWhitelist("api.pdms.vn")
```

---

## 9. Tips & Tricks

```
💡 TIP 1: Echo error handling clean hơn Gin
   return echo.NewHTTPError(404, "not found")
   vs Gin: c.AbortWithStatusJSON(404, ...) — side effect based

💡 TIP 2: c.Request().Context() cho standard ctx
   → Compatible với tất cả stdlib và third-party libraries
   Gin: c.Request.Context() (cú pháp khác một chút)

💡 TIP 3: Echo's middleware.KeyAuth cho API key auth
   e.Use(middleware.KeyAuthWithConfig(middleware.KeyAuthConfig{
       Validator: func(key string, c echo.Context) (bool, error) {
           return key == "valid-key", nil
       },
   }))

💡 TIP 4: Echo supports HTTP/2 out of the box
   e.StartTLS(":443", "cert.pem", "key.pem")
   → Tự động enable HTTP/2

💡 TIP 5: Bind và Validate có thể combine
   e.Use(middleware.BodyDump(...)) để log request/response pairs
```

---

## 10. Tổng kết Bài 14

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Echo dùng standard context — tốt nhất cho libs  │
│  ✅ return err từ handler — cleaner error flow      │
│  ✅ c.Bind() auto-detect Content-Type               │
│  ✅ Custom validator tích hợp với go-playground     │
│  ✅ Global HTTPErrorHandler cho centralized errors  │
│  ✅ Built-in Auto-TLS với Let's Encrypt            │
│  ✅ MiddlewareFunc pattern nhất quán               │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-15-Chi-Clean-Architecture|Bài 15: Chi + Clean Architecture]]

---
*Tags: #go #echo #rest-api #standard-context #auto-tls #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên (Echo **v4**, `echo.Context` là interface) giữ nguyên. Không tải được Echo nên **không có `[chạy]` cho Echo**; `[chạy]` chỉ dùng cho hai thí nghiệm stdlib trên Go 1.24.7. `[nguồn]` = đã đọc: pkg.go.dev `labstack/echo/v5` (**v5.5.0, 12/12/2026**), echo.labstack.com (middleware/cors, middleware/rate-limiter, guide/ip-address — các URL `/docs/...` chỉ là trang chuyển hướng), pkg.go.dev `x/crypto/acme/autocert`. Nâng cấp: [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration|Bài 29]]. So sánh: [[Go-Zero-To-Hero/Bai-16-Framework-Comparison|Bài 16]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | Toàn bài | Echo v4 | Theo pkg.go.dev v5: **v4 chỉ nhận sửa lỗi đến 31/12/2026 và vá bảo mật đến 31/12/2027**, không có tính năng mới. v5 dùng **`*echo.Context`** (con trỏ; handler `func(c *echo.Context) error`), trong khi bài dùng `echo.Context` (v4). Mã bài **không biên dịch được trên v5** nguyên xi. Dự án mới nên xem Bài 29. | `[nguồn]` |
| 2 | §1 bảng "Uses standard context.Context" | Echo "dùng context chuẩn" | Cách nói gây hiểu nhầm: `echo.Context` **không** phải `context.Context`; bài tự dùng `c.Request().Context()` ở §3 (đúng, giống Gin dùng `c.Request.Context()`). Tip 2 "Gin cú pháp khác một chút" chỉ là `Request` thuộc tính vs hàm. Điểm khác thật sự là **handler trả `error`**. | `[mô hình]` |
| 3 | §1 "Built-in validator binder" | Echo có validator | Chính §4 cho thấy phải **tự cài `e.Validator`** (go-playground/validator); Echo chỉ định nghĩa interface. Hai chỗ trong bài mâu thuẫn nhau. | `[mô hình]` |
| 4 | §2 `middleware.CORS()` | Không cấu hình | Docs: `AllowOrigins` **bắt buộc đặt** (không có `*` mặc định); `AllowMethods` mặc định GET, HEAD, PUT, PATCH, POST, DELETE; tổ hợp `AllowOrigins: ["*"]` + `AllowCredentials: true` bị **từ chối** (`CORS`/`CORSWithConfig` panic). Gọi `CORS()` trống như bài là cách dùng **chưa kiểm** trên v5; hãy dùng `CORSWithConfig` với origin cụ thể. | `[nguồn]` |
| 5 | §6 `NewRateLimiterMemoryStore(20)` | Không giải thích | Tham số là **`float64`, đơn vị req/giây** (ví dụ `20.0`); burst mặc định = số làm tròn xuống của rate. Mặc định khoá theo **`c.RealIP()`**. Docs cảnh báo store trong bộ nhớ không hợp với **~16k định danh khác nhau** trở lên / đồng thời cao và **không chia sẻ giữa các bản sao** (muốn chia sẻ cần Redis/store tự viết). | `[nguồn]` |
| 6 | §6 rate limit + `RealIP()` | Dùng IP | **v4: `RealIP()` mặc định tin `X-Forwarded-For` và `X-Real-IP` từ bất kỳ client nào** ⇒ giả IP để né rate limit; docs: luôn đặt `e.IPExtractor` trên v4. **v5 (từ 5.1.0)**: mặc định dùng địa chỉ peer, bỏ qua header do client gửi. Sau proxy: `ExtractIPFromXFFHeader(...)` (lấy IP đầu tiên từ phải mà bạn không tin, không lấy ngoài cùng bên trái). | `[nguồn]` |
| 7 | §5 `fmt.Sprintf("%v", he.Message)` | `he.Message` là `map` | Đã chạy: `map[string]string{"error":"forbidden","code":"AUTH_003"}` in ra **`map[code:AUTH_003 error:forbidden]`** (khoá sắp xếp, không phải JSON). Ví dụ `NewHTTPError(403, map…)` ở trên rồi bị làm phẳng thành chuỗi này trong handler lỗi mẫu. Muốn giữ cấu trúc, đừng `Sprintf`. | `[chạy]` |
| 8 | §5 `c.JSON(code, …)` | Bỏ qua lỗi trả về, không kiểm `c.Response().Committed` | Nếu response đã được ghi (committed), gọi `c.JSON` lần nữa sẽ không đổi status. Việc Echo có tự kiểm trước khi gọi `HTTPErrorHandler` **chưa đọc** ⇒ thêm kiểm tra thủ công là an toàn hơn. | `[chưa chạy]` |
| 9 | §8 `StartAutoTLS(":443")` | Có cache + whitelist | Docs `autocert`: `HostPolicy == nil` ⇒ **cho phép mọi host ("not recommended")**; thứ tự trong bài đặt `Cache` trước rồi `HostPolicy` — **phải đặt `HostPolicy` trước khi `Start`** (bài đặt sau là một lệnh riêng, dễ bị quên). `Cache == nil` ⇒ chứng chỉ chỉ giữ trong vòng đời Manager ⇒ **xin lại sau mỗi lần restart**; `DirCache` tạo thư mục 0700, file 0600. HTTP-01 cần cổng **80**; nếu không gọi `HTTPHandler` thì chỉ dùng **tls-alpn-01**. | `[nguồn]` |
| 10 | §9 Tip 4 "HTTP/2 out of the box" | `e.StartTLS(...)` tự bật HTTP/2 | Với stdlib: `http.Server` + `ServeTLS` **không cấu hình h2 gì thêm** ⇒ client HTTP/2 thương lượng được **`HTTP/2.0`** (đã chạy, Go 1.24.7). Cơ chế đến từ `net/http`, **không phải đặc thù Echo**; Echo cụ thể chưa chạy. | `[chạy]` `[mô hình]` |
| 11 | §3 `c.Get("userID").(string)`, `RequireRole` `c.Get("userRole").(string)` | Ép kiểu trực tiếp | Panic nếu middleware chưa chạy hoặc khác kiểu; dùng `v, ok := ...`. | `[mô hình]` |
| 12 | §3 `page, _ := strconv.Atoi(...)` | Bỏ lỗi | `page=0` / rỗng ⇒ offset không hợp lệ; cần mặc định + kiểm biên (xem Bài 10 `Page<=0`). | `[mô hình]` |
| 13 | §9 Tip 5 `BodyDump` | "Bind và Validate có thể combine" | Tip và nội dung không liên quan nhau; `BodyDump` ghi cả body (gồm token/mật khẩu) vào log — **rủi ro rò rỉ**. | `[mô hình]` |
| 14 | §2 `e.Logger.Fatal` | Dừng tiến trình | `Fatal` thoát tiến trình; `defer` không chạy (tương tự `log.Fatal`, Bài 44). Graceful shutdown cho Echo: dùng `e.Shutdown(ctx)` — không có trong bài. | `[mô hình]` |

### Mẫu dùng ngay (v5, chưa biên dịch)

```go
// Chọn IP client theo hạ tầng thật của bạn
e.IPExtractor = echo.ExtractIPFromXFFHeader()   // sau reverse proxy tin cậy (v4: bắt buộc đặt)
// Khi chạy trực tiếp ra Internet:
// e.IPExtractor = echo.ExtractIPDirect()

// CORS có origin cụ thể
e.Use(middleware.CORSWithConfig(middleware.CORSConfig{
    AllowOrigins: []string{"https://app.pdms.vn"},
}))

// autocert: luôn đặt HostPolicy + Cache bền vững
e.AutoTLSManager.HostPolicy = autocert.HostWhitelist("api.pdms.vn")
e.AutoTLSManager.Cache = autocert.DirCache("/var/lib/pdms/certs")
```
Tên hàm/tùy chọn lấy từ trang guide IP của Echo; **chữ ký chính xác trên v5 chưa biên dịch**.

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Dùng `RealIP()` trên v4 không đặt `IPExtractor` | giả IP, né limiter | đặt `IPExtractor` |
| `AutoTLS` không `HostPolicy` | ai cũng xin được cert cho host tuỳ ý | `HostWhitelist` |
| `Cache` nil | xin lại cert mỗi lần restart | `DirCache` |
| Copy mã v4 sang v5 | lỗi biên dịch (`*echo.Context`) | đọc Bài 29 |
| `%v` với message dạng map | JSON thành chuỗi Go | trả struct/map nguyên |
| Limiter in-memory nhiều bản sao | giới hạn ×N | store chung (Redis) |

### Lab & tự kiểm tra
1. Viết server stdlib `ServeTLS` và in `resp.Proto` bằng client có `ForceAttemptHTTP2` (đã làm — thử lại với `GODEBUG=http2server=0`, nhãn `[chạy]` chỉ cho kết quả bạn tự thấy).
2. Đặt `e.IPExtractor` và gửi `X-Forwarded-For` giả, kiểm tra `RealIP()` (cần Echo).
3. [ ] v4 hết hỗ trợ lỗi/bảo mật khi nào? [ ] Vì sao `AllowOrigins:"*"` + `AllowCredentials` bị cấm? [ ] `HostPolicy` nil nguy hiểm thế nào?
