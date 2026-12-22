---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 11: Gin Framework Core

> [!info] Phiên bản kiểm chứng — 22/12/2026 (patch, chỉ đối chiếu tài liệu)
> pkg.go.dev: Gin **v1.12.0 (28/02/2026)** (trang đồng thời cảnh báo "không phải bản mới nhất"). README ghi 89,8k sao. **Yêu cầu phiên bản Go: hai nguồn mâu thuẫn** — pkg.go.dev (đoạn README) nói Go **1.25**, GitHub README nói Go **1.26** ⇒ kiểm `go.mod` của đúng bản bạn dùng. Môi trường của tôi chỉ có Go 1.24.7 và **không tải được Gin** ⇒ **không có `[chạy]` cho framework**; chỉ có 1 kiểm chứng ngôn ngữ chạy thật. Xem thêm [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update|Bài 27]]. Nhãn: `[chạy]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Dựng REST API bằng Gin: route, binding, middleware, xử lý lỗi. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|Bài 9]] (`net/http`), [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]] (`errors.As`), [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Bài 6]].

```mermaid
flowchart LR
  R[Request] --> M[Middleware: before] --> H[Handler] --> A[Middleware: after c.Next] --> W[Response]
  H -->|c.Error| E[ErrorHandler]
```

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 bảng sao | "Gin ★75K > Fiber ★35K > Echo ★30K" | README Gin hiện ghi **89,8k sao** (stored copy, ~12/12/2026) — số "75K" đã cũ. Số sao của Fiber/Echo: **không kiểm** trong lượt này. Sao GitHub không phải thước đo kỹ thuật. | `[nguồn]` `[chưa chạy]` |
| 2 | §1 "Throughput ~70K / 65K / 60K / 50K req/s" | Biểu đồ so sánh | **Không có nguồn, không đo lại** — các số này không tái hiện được (phụ thuộc máy, payload, tải). README Gin chỉ đưa benchmark **router** (`BenchmarkGin_GithubAll` 27364 ns/op, 0 B/op, 0 allocs/op), không phải req/s của framework. Đừng dùng để chọn framework; xem [[Go-Zero-To-Hero/Bai-16-Framework-Comparison|Bài 16]] và đo bằng workload của bạn. | `[nguồn]` |
| 3 | §1 "Zero-allocation router (httprouter)" | Ưu điểm | README: Gin dùng "a custom version of HttpRouter", liệt kê "Zero allocation router", bảng benchmark 0 B/op. Đúng cho **định tuyến**, không có nghĩa handler của bạn không cấp phát. | `[nguồn]` |
| 4 | §1 "Used by: Alibaba, IBM, Docker ecosystem" | Danh sách | **Chưa kiểm** (không có trong trang đã đọc). | `[chưa chạy]` |
| 5 | §3 | `go get …/gin/binding` và `go get validator/v10` | `binding` là **package con của module Gin**, không cần `go get` riêng; theo README chỉ cần `import "github.com/gin-gonic/gin"` và Go tự tải khi build (README không nhắc `go get -u`). Cần `go get validator` riêng chỉ khi bạn tự đăng ký validator tuỳ chỉnh (Bài tập 3) — **chưa kiểm** go.mod của Gin có kéo sẵn không. | `[nguồn]` `[chưa chạy]` |
| 6 | §5 `getUser` | Khối mã đầy đủ | **Không biên dịch được như viết.** Go cấm biến cục bộ không dùng: khi tôi biên dịch cấu trúc tương đương, `go build` báo `declared and not used: page`, `limit`, `userID2` (`id`, `userID` có dùng). Ví dụ đó là **danh sách cách lấy dữ liệu**, không phải một hàm chạy được: phải dùng hoặc `_ =` các biến. | `[chạy]` |
| 7 | §5 cuối `getUser` | `c.JSON(200…)` rồi `c.AbortWithStatus(401)` | Ba cách phản hồi trong **một** hàm chỉ minh hoạ; chạy tuần tự sẽ ghi header hai lần (Gin cảnh báo "Headers were already written"). Mỗi request chỉ chọn **một** đường phản hồi rồi `return`. Cảnh báo cụ thể của Gin chưa tái hiện. | `[mô hình]` |
| 8 | §6 `ShouldBindJSON` | "bind + validate" | Docs (pkg.go.dev) nêu `Bind`/`BindJSON` là họ **"Must bind"** — tự ghi **400** khi lỗi (`BindJSON` = shortcut cho `MustBindWith(obj, binding.JSON)`); họ `ShouldBind*` **không** tự ghi phản hồi, bạn tự xử lý — đúng cách bài dùng. Doc riêng của `ShouldBindJSON` bị cắt khỏi đoạn đã đọc. | `[nguồn]` |
| 9 | §6 `err.Error()` trả cho client | `"details": err.Error()` | Thông báo của validator chứa tên struct/field Go (`Key: 'CreateUserRequest.Name' Error:Field validation …`). Lộ cấu trúc nội bộ; nên map `validator.ValidationErrors` thành `{field, rule}`. Khuyến nghị thiết kế, chưa chạy. | `[mô hình]` |
| 10 | §6 `required` trên `int` | `Age int` + `required,min=18` | Với validator, `required` coi **giá trị zero** là thiếu; `Age=0` bị từ chối (hợp lý ở đây). Với bool/số mà `0`/`false` là giá trị hợp lệ phải dùng con trỏ (`*int`). Hành vi `required` theo hiểu biết chung, **không kiểm trong tài liệu ở lượt này**. | `[chưa chạy]` |
| 11 | §8 `ErrNotFound = &AppError{Code, Status}` | Biến toàn cục con trỏ | `Message` rỗng ⇒ JSON trả `"message": ""`. Biến lỗi toàn cục là con trỏ dùng chung — đừng sửa trường của nó trong handler (data race giữa request). Gợi ý: hàm tạo `NewNotFound(msg)`. | `[mô hình]` |
| 12 | §8 `ErrorHandler` | Đặt sau `c.Next()` | Hợp lý; nếu handler đã tự `c.JSON` thì `ErrorHandler` sẽ ghi thêm — chỉ dùng **một** đường (hoặc `c.Error` hoặc `c.JSON`). Logic chưa chạy với Gin. | `[mô hình]` |
| 13 | §9 `r.Run(":8080")` | Chạy server | `r.Run` bọc `http.ListenAndServe`; README chỉ có ví dụ `r.Run()` + `log.Fatalf`, **không** trình bày graceful shutdown hay timeout. Production nên tự dùng `http.Server{ReadHeaderTimeout…}` + `Shutdown` (xem [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|Bài 9]], [[Go-Zero-To-Hero/Bai-7-Context-Cancellation|Bài 7]]); đặt `GIN_MODE=release` (docs: `EnvGinMode`, `SetMode(gin.ReleaseMode)`). | `[nguồn]` |
| 14 | §9 `c.MustGet("userID").(string)` | Type assertion | Panic nếu middleware chưa `Set` hoặc kiểu khác — `gin.Recovery()` chặn panic nhưng trả 500. Dùng dạng `v, ok := c.Get(...)`. | `[mô hình]` |

## 2. Mẫu dùng ngay (chưa chạy với Gin)

```go
type apiErr struct{ Field, Rule string }

func bind[T any](c *gin.Context, dst *T) bool {
    if err := c.ShouldBindJSON(dst); err != nil {
        c.AbortWithStatusJSON(http.StatusBadRequest, gin.H{"code": "VALIDATION", "message": "invalid request"})
        return false
    }
    return true
}
```
Chỉ là khung; chưa biên dịch với Gin ⇒ `[chưa chạy]`.

## 3. Bẫy người mới

| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Biến cục bộ không dùng trong ví dụ copy | không biên dịch | dùng hoặc `_ =` |
| Hai đường phản hồi trong một handler | header ghi hai lần | `return` sau khi trả lời |
| `c.MustGet(...).(string)` | panic → 500 | `c.Get` + kiểm `ok` |
| Trả `err.Error()` của validator | lộ tên struct nội bộ | map lỗi thành field/rule |
| Chọn framework theo req/s trong bài | quyết định sai | đo workload của mình |
| Quên `GIN_MODE=release` | log debug ở production | đặt biến môi trường |

## 4. Lab & đáp án gợi ý
1. Tạo module, `go get github.com/gin-gonic/gin` (cần mạng), chạy `/ping`, thử `GIN_MODE=release`.
2. Viết middleware đo thời gian trước/sau `c.Next()`; kiểm `Abort` có dừng handler thật không.
3. Tạo `AppError` với `NewNotFound(msg)` và test `errors.As`.
4. Đo `ab`/`hey` với endpoint của bạn thay vì tin bảng req/s trong bài.

## 5. Tự kiểm tra
- [ ] `ShouldBindJSON` khác `BindJSON` thế nào về phản hồi?
- [ ] Vì sao đoạn mã `getUser` trong §5 không biên dịch?
- [ ] "Zero allocation router" có nghĩa handler không cấp phát không?

> [!example]- Tóm tắt kiểm chứng
> **`[chạy]`:** chỉ kiểm lỗi `declared and not used` (Go 1.24.7). **`[nguồn]`:** pkg.go.dev/github.com/gin-gonic/gin (v1.12.0, 28/02/2026; `SetMode`, `GIN_MODE`, `BindJSON` = `MustBindWith`), github.com/gin-gonic/gin (89,8k sao, "Zero allocation router", benchmark router, Go 1.26 vs 1.25 mâu thuẫn). **Chưa chạy:** mọi mã Gin, validator, throughput.


> **Mục tiêu:** Xây dựng REST API hoàn chỉnh với Gin — routing, middleware, binding, validation, error handling chuẩn production.

---

## 1. Tại sao Gin là #1?

```
┌──────────────────────────────────────────────────────────────┐
│              GIN vs ALTERNATIVES (2026)                      │
├──────────────────────────────────────────────────────────────┤
│                                                              │
│  GitHub Stars: Gin ★75K > Fiber ★35K > Echo ★30K           │
│                                                              │
│  Throughput (~req/s):                                        │
│  Gin  ████████████████████ ~70K req/s                        │
│  Echo █████████████████ ~65K req/s                           │
│  Chi  ████████████████ ~60K req/s                            │
│  http ██████████████ ~50K req/s                              │
│                                                              │
│  WHY GIN WINS:                                               │
│  ✅ Zero-allocation router (httprouter)                      │
│  ✅ Largest middleware ecosystem                              │
│  ✅ Baked-in validation (go-playground/validator)            │
│  ✅ Most tutorials, most Stack Overflow answers              │
│  ✅ Used by: Alibaba, IBM, Docker ecosystem                  │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Kiến trúc của Gin

```
┌──────────────────────────────────────────────────────────────┐
│                   GIN REQUEST LIFECYCLE                      │
│                                                              │
│  HTTP Request                                                │
│       │                                                      │
│       ▼                                                      │
│  ┌─────────────────────────────────────────┐                │
│  │          Middleware Chain               │                │
│  │  ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐  │                │
│  │  │Logger│►│Auth  │►│CORS  │►│Limit │  │                │
│  │  └──────┘ └──────┘ └──────┘ └──────┘  │                │
│  └─────────────────────────────────────────┘                │
│       │  c.Next()                                            │
│       ▼                                                      │
│  ┌─────────────────────────────────────────┐                │
│  │  Router (httprouter — radix tree)        │                │
│  │  GET  /users/:id  ──► UserHandler        │                │
│  │  POST /users      ──► CreateHandler      │                │
│  │  PUT  /users/:id  ──► UpdateHandler      │                │
│  └─────────────────────────────────────────┘                │
│       │                                                      │
│       ▼                                                      │
│  ┌─────────────────────────────────────────┐                │
│  │  Handler func(c *gin.Context)            │                │
│  │  - Parse request                         │                │
│  │  - Call business logic                   │                │
│  │  - Write response                        │                │
│  └─────────────────────────────────────────┘                │
└──────────────────────────────────────────────────────────────┘
```

---

## 3. Setup Project

```bash
mkdir gin-api && cd gin-api
go mod init github.com/bach/gin-api

go get github.com/gin-gonic/gin
go get github.com/gin-gonic/gin/binding
go get github.com/go-playground/validator/v10
```

---

## 4. Routing

```go
package main

import (
    "net/http"
    "github.com/gin-gonic/gin"
)

func main() {
    r := gin.Default() // Default = Logger + Recovery middleware

    // ─── Basic routes ───
    r.GET("/ping", func(c *gin.Context) {
        c.JSON(http.StatusOK, gin.H{"message": "pong"})
    })

    // ─── Path parameters ───
    r.GET("/users/:id", getUser)
    
    // ─── Query parameters ───
    r.GET("/users", listUsers) // /users?page=1&limit=20

    // ─── Route groups ───
    api := r.Group("/api/v1")
    {
        api.GET("/products", listProducts)
        api.POST("/products", createProduct)
        
        // Nested groups
        admin := api.Group("/admin")
        admin.Use(AuthMiddleware())  // middleware chỉ cho admin
        {
            admin.DELETE("/products/:id", deleteProduct)
        }
    }

    r.Run(":8080")
}
```

---

## 5. gin.Context — Trái tim của Gin

```go
func getUser(c *gin.Context) {
    // ─── Path params ───
    id := c.Param("id")               // /users/:id
    
    // ─── Query params ───
    page := c.Query("page")           // /users?page=1
    limit := c.DefaultQuery("limit", "20")
    
    // ─── Headers ───
    token := c.GetHeader("Authorization")
    
    // ─── Context values (set by middleware) ───
    userID, _ := c.Get("userID")     // type assertion needed
    userID2 := c.MustGet("userID")   // panic if not found
    
    // ─── Response ───
    c.JSON(http.StatusOK, gin.H{
        "id": id,
        "user": userID,
    })
    
    // Abort pipeline (middleware stopping request)
    c.AbortWithStatus(http.StatusUnauthorized)
    c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
        "error": "unauthorized",
    })
}
```

---

## 6. Request Binding & Validation

```go
// Struct với validation tags
type CreateUserRequest struct {
    Name     string `json:"name"     binding:"required,min=2,max=100"`
    Email    string `json:"email"    binding:"required,email"`
    Age      int    `json:"age"      binding:"required,min=18,max=120"`
    Role     string `json:"role"     binding:"required,oneof=admin user viewer"`
    Password string `json:"password" binding:"required,min=8"`
}

func createUser(c *gin.Context) {
    var req CreateUserRequest
    
    // ShouldBind = bind + validate, trả về error nếu thất bại
    if err := c.ShouldBindJSON(&req); err != nil {
        c.JSON(http.StatusBadRequest, gin.H{
            "error":   "validation failed",
            "details": err.Error(),
        })
        return
    }
    
    // req.Name, req.Email, req.Age đã được validate
    user, err := userService.Create(c.Request.Context(), req)
    if err != nil {
        c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
        return
    }
    
    c.JSON(http.StatusCreated, user)
}
```

### Validation Flow
```
┌──────────────────────────────────────────────────────────────┐
│              BINDING & VALIDATION FLOW                       │
│                                                              │
│  JSON Body                                                   │
│  {"name":"","email":"not-email","age":15}                   │
│       │                                                      │
│       ▼ ShouldBindJSON(&req)                                 │
│  ┌─────────────────────────┐                                 │
│  │  Binding (JSON decode)  │                                 │
│  └───────────┬─────────────┘                                 │
│              │                                               │
│              ▼                                               │
│  ┌─────────────────────────┐                                 │
│  │  Validator              │                                 │
│  │  name: required ❌      │                                 │
│  │  email: email ❌        │                                 │
│  │  age: min=18 ❌         │                                 │
│  └───────────┬─────────────┘                                 │
│              │                                               │
│              ▼                                               │
│  ValidationErrors (slice) → 400 Bad Request                  │
└──────────────────────────────────────────────────────────────┘
```

---

## 7. Middleware

```go
// ─── Custom Middleware Template ───
func AuthMiddleware() gin.HandlerFunc {
    return func(c *gin.Context) {
        token := c.GetHeader("Authorization")
        
        if token == "" {
            c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
                "error": "missing authorization header",
            })
            return // c.Abort() đã được gọi, không cần return thêm gì
        }
        
        // Validate token...
        userID, err := validateToken(token)
        if err != nil {
            c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
                "error": "invalid token",
            })
            return
        }
        
        // Set vào context để handlers sau dùng
        c.Set("userID", userID)
        
        c.Next() // Chuyển sang middleware/handler tiếp theo
        
        // Code sau c.Next() chạy SAU khi handler xong (như defer)
        // Dùng để log response status, v.v.
    }
}
```

### Middleware Execution Order
```
Request ─► M1.before ─► M2.before ─► M3.before ─► Handler
                                                      │
Response ◄─ M1.after ◄─ M2.after ◄─ M3.after ◄──────┘

Code trong gin.HandlerFunc:
  [code trước c.Next()]  → chạy khi request đến
  c.Next()               → gọi handler tiếp theo
  [code sau c.Next()]    → chạy khi response đi ra
```

---

## 8. Error Handling Pattern (Production)

```go
// Custom error types
type AppError struct {
    Code    string `json:"code"`
    Message string `json:"message"`
    Status  int    `json:"-"`
}

func (e *AppError) Error() string { return e.Message }

var (
    ErrNotFound   = &AppError{Code: "NOT_FOUND", Status: 404}
    ErrForbidden  = &AppError{Code: "FORBIDDEN", Status: 403}
)

// Global error handler middleware
func ErrorHandler() gin.HandlerFunc {
    return func(c *gin.Context) {
        c.Next()
        
        if len(c.Errors) == 0 {
            return
        }
        
        err := c.Errors.Last().Err
        
        var appErr *AppError
        if errors.As(err, &appErr) {
            c.JSON(appErr.Status, appErr)
            return
        }
        
        c.JSON(http.StatusInternalServerError, gin.H{
            "code":    "INTERNAL_ERROR",
            "message": "unexpected error occurred",
        })
    }
}

// Trong handler — dùng c.Error() thay vì c.JSON() trực tiếp
func getUser(c *gin.Context) {
    user, err := userRepo.FindByID(c.Param("id"))
    if err != nil {
        c.Error(ErrNotFound)  // error sẽ được xử lý bởi ErrorHandler
        return
    }
    c.JSON(http.StatusOK, user)
}
```

---

## 9. Complete Example — PDMS-like Document API

```go
package main

import (
    "net/http"
    "github.com/gin-gonic/gin"
)

// Domain
type Document struct {
    ID       string `json:"id"`
    Title    string `json:"title"`
    Content  string `json:"content"`
    OwnerID  string `json:"owner_id"`
}

type CreateDocRequest struct {
    Title   string `json:"title"   binding:"required,min=1,max=255"`
    Content string `json:"content" binding:"required"`
}

// Handler
type DocumentHandler struct {
    svc DocumentService
}

func (h *DocumentHandler) Register(r *gin.RouterGroup) {
    r.GET("", h.List)
    r.POST("", h.Create)
    r.GET("/:id", h.Get)
    r.PUT("/:id", h.Update)
    r.DELETE("/:id", h.Delete)
}

func (h *DocumentHandler) Create(c *gin.Context) {
    var req CreateDocRequest
    if err := c.ShouldBindJSON(&req); err != nil {
        c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
        return
    }
    
    ownerID := c.MustGet("userID").(string)
    doc, err := h.svc.Create(c.Request.Context(), ownerID, req)
    if err != nil {
        c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
        return
    }
    
    c.JSON(http.StatusCreated, doc)
}

// Main
func main() {
    r := gin.New()
    r.Use(gin.Logger(), gin.Recovery())
    r.Use(ErrorHandler())
    
    api := r.Group("/api/v1")
    api.Use(AuthMiddleware())
    
    docHandler := &DocumentHandler{svc: NewDocumentService()}
    docHandler.Register(api.Group("/documents"))
    
    r.Run(":8080")
}
```

---

## 10. Tổng kết Bài 11

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ gin.Default() = Logger + Recovery               │
│  ✅ Route groups giúp organize routes               │
│  ✅ ShouldBindJSON = decode + validate atomically   │
│  ✅ Middleware: code trước/sau c.Next()             │
│  ✅ c.AbortWith* để dừng middleware chain           │
│  ✅ c.Set/c.Get để truyền data giữa middlewares     │
│  ✅ Global ErrorHandler pattern cho clean code      │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-12-Gin-Advanced|Bài 12: Gin Advanced — JWT, CORS, Rate Limit, WebSocket]]

---

**Bài tập:**
1. Build CRUD API cho `Document` với Gin + in-memory store (map)
2. Thêm middleware log request time (time từ trước đến sau `c.Next()`)
3. Implement custom validator cho `phone_vn` (số điện thoại VN)

---
*Tags: #go #gin #rest-api #middleware #validation #zero-to-hero*


> [!warning] Đính chính block kiểm chứng ở đầu bài (22/12/2026)
> - **Hàng 8:** trang pkg.go.dev chỉ xác nhận `BindJSON` là shortcut của `MustBindWith(obj, binding.JSON)` và `Bind` "writes a 400 error"; **không** có câu nào trong đoạn đã đọc nói riêng rằng `BindJSON` ghi 400. Phần "họ Must bind tự ghi 400" là suy ra từ tên và từ mô tả của `Bind`/`BindUri`, không phải trích dẫn cho `BindJSON`.
> - **Hàng 5:** câu "`binding` là package con của module Gin" là hiểu biết chung về cấu trúc module, **không** đến từ README (README chỉ nói import `github.com/gin-gonic/gin`).
