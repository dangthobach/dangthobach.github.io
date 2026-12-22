---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 12: Gin Advanced — JWT, CORS, Rate Limit, WebSocket

> **Mục tiêu:** Xây dựng production-ready API với Gin — authentication, authorization, rate limiting, graceful shutdown, và WebSocket.

---

## 1. JWT Authentication Middleware

```
┌──────────────────────────────────────────────────────────────┐
│                   JWT FLOW WITH GIN                          │
│                                                              │
│  POST /auth/login                                            │
│  ├── Validate credentials                                    │
│  └── Return JWT (access + refresh tokens)                    │
│                                                              │
│  GET /api/v1/documents (with Authorization: Bearer <token>)  │
│  ├── AuthMiddleware:                                         │
│  │   ├── Extract token from header                          │
│  │   ├── Verify signature (HMAC/RSA)                        │
│  │   ├── Check expiration                                    │
│  │   └── Set userID in context                              │
│  └── Handler: use c.Get("userID")                           │
└──────────────────────────────────────────────────────────────┘
```

```go
// go get github.com/golang-jwt/jwt/v5

type Claims struct {
    UserID string `json:"user_id"`
    Email  string `json:"email"`
    Role   string `json:"role"`
    jwt.RegisteredClaims
}

// Generate token pair
func GenerateTokenPair(userID, email, role string, secret []byte) (access, refresh string, err error) {
    // Access token — short lived
    accessClaims := Claims{
        UserID: userID, Email: email, Role: role,
        RegisteredClaims: jwt.RegisteredClaims{
            ExpiresAt: jwt.NewNumericDate(time.Now().Add(15 * time.Minute)),
            IssuedAt:  jwt.NewNumericDate(time.Now()),
            Subject:   userID,
        },
    }
    access, err = jwt.NewWithClaims(jwt.SigningMethodHS256, accessClaims).SignedString(secret)
    if err != nil {
        return
    }
    
    // Refresh token — long lived
    refreshClaims := jwt.RegisteredClaims{
        ExpiresAt: jwt.NewNumericDate(time.Now().Add(7 * 24 * time.Hour)),
        Subject:   userID,
    }
    refresh, err = jwt.NewWithClaims(jwt.SigningMethodHS256, refreshClaims).SignedString(secret)
    return
}

// JWT Middleware
func JWTMiddleware(secret []byte) gin.HandlerFunc {
    return func(c *gin.Context) {
        authHeader := c.GetHeader("Authorization")
        if !strings.HasPrefix(authHeader, "Bearer ") {
            c.AbortWithStatusJSON(401, gin.H{"error": "missing bearer token"})
            return
        }
        
        tokenStr := strings.TrimPrefix(authHeader, "Bearer ")
        
        token, err := jwt.ParseWithClaims(tokenStr, &Claims{}, func(t *jwt.Token) (any, error) {
            if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
                return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
            }
            return secret, nil
        })
        
        if err != nil || !token.Valid {
            c.AbortWithStatusJSON(401, gin.H{"error": "invalid or expired token"})
            return
        }
        
        claims := token.Claims.(*Claims)
        c.Set("userID", claims.UserID)
        c.Set("userRole", claims.Role)
        c.Set("userEmail", claims.Email)
        
        c.Next()
    }
}

// Role-based authorization
func RequireRole(roles ...string) gin.HandlerFunc {
    return func(c *gin.Context) {
        userRole := c.GetString("userRole")
        for _, role := range roles {
            if role == userRole {
                c.Next()
                return
            }
        }
        c.AbortWithStatusJSON(403, gin.H{"error": "insufficient permissions"})
    }
}
```

---

## 2. CORS Middleware

```go
// go get github.com/gin-contrib/cors

import "github.com/gin-contrib/cors"

func setupCORS() gin.HandlerFunc {
    config := cors.Config{
        AllowOrigins:     []string{"https://app.pdms.vn", "http://localhost:3000"},
        AllowMethods:     []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
        AllowHeaders:     []string{"Origin", "Content-Type", "Authorization", "X-Request-ID"},
        ExposeHeaders:    []string{"X-Request-ID", "X-Rate-Limit-Remaining"},
        AllowCredentials: true,
        MaxAge:           12 * time.Hour,
    }
    return cors.New(config)
}

// Hoặc custom CORS nếu cần dynamic origin
func DynamicCORS(allowedOrigins []string) gin.HandlerFunc {
    origins := make(map[string]bool)
    for _, o := range allowedOrigins {
        origins[o] = true
    }
    
    return func(c *gin.Context) {
        origin := c.Request.Header.Get("Origin")
        if origins[origin] {
            c.Header("Access-Control-Allow-Origin", origin)
            c.Header("Access-Control-Allow-Credentials", "true")
            c.Header("Vary", "Origin")
        }
        
        if c.Request.Method == "OPTIONS" {
            c.Header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,PATCH")
            c.Header("Access-Control-Allow-Headers", "Content-Type,Authorization")
            c.Header("Access-Control-Max-Age", "43200")
            c.AbortWithStatus(204)
            return
        }
        c.Next()
    }
}
```

---

## 3. Rate Limiting

```go
// go get golang.org/x/time/rate
// go get github.com/gin-contrib/ratelimit  (hoặc custom)

import "golang.org/x/time/rate"

// Per-IP rate limiter
type IPRateLimiter struct {
    limiters sync.Map
    rate     rate.Limit
    burst    int
}

func NewIPRateLimiter(r rate.Limit, burst int) *IPRateLimiter {
    return &IPRateLimiter{rate: r, burst: burst}
}

func (l *IPRateLimiter) GetLimiter(ip string) *rate.Limiter {
    v, _ := l.limiters.LoadOrStore(ip, rate.NewLimiter(l.rate, l.burst))
    return v.(*rate.Limiter)
}

func RateLimitMiddleware(limiter *IPRateLimiter) gin.HandlerFunc {
    return func(c *gin.Context) {
        ip := c.ClientIP()
        l := limiter.GetLimiter(ip)
        
        if !l.Allow() {
            c.Header("X-RateLimit-Limit", "100")
            c.Header("X-RateLimit-Remaining", "0")
            c.Header("Retry-After", "1")
            c.AbortWithStatusJSON(429, gin.H{
                "error": "too many requests",
                "retry_after_seconds": 1,
            })
            return
        }
        
        c.Header("X-RateLimit-Remaining", fmt.Sprintf("%.0f", l.Tokens()))
        c.Next()
    }
}

// Usage: 100 requests/second, burst up to 20
limiter := NewIPRateLimiter(rate.Limit(100), 20)
r.Use(RateLimitMiddleware(limiter))
```

---

## 4. WebSocket với Gin

```go
// go get github.com/gorilla/websocket

var upgrader = websocket.Upgrader{
    ReadBufferSize:  1024,
    WriteBufferSize: 1024,
    CheckOrigin: func(r *http.Request) bool {
        // Validate origin in production!
        return true
    },
}

// Document collaboration websocket
type DocumentHub struct {
    rooms      map[string]map[*websocket.Conn]bool
    mu         sync.RWMutex
    broadcast  chan Message
}

type Message struct {
    DocID   string `json:"doc_id"`
    UserID  string `json:"user_id"`
    Type    string `json:"type"` // "edit", "cursor", "presence"
    Content any    `json:"content"`
}

func (h *DocumentHub) HandleWebSocket(c *gin.Context) {
    docID := c.Param("docId")
    userID := c.GetString("userID")
    
    conn, err := upgrader.Upgrade(c.Writer, c.Request, nil)
    if err != nil {
        return
    }
    defer conn.Close()
    
    // Register connection
    h.mu.Lock()
    if h.rooms[docID] == nil {
        h.rooms[docID] = make(map[*websocket.Conn]bool)
    }
    h.rooms[docID][conn] = true
    h.mu.Unlock()
    
    defer func() {
        h.mu.Lock()
        delete(h.rooms[docID], conn)
        h.mu.Unlock()
    }()
    
    // Notify others of new user
    h.broadcast <- Message{DocID: docID, UserID: userID, Type: "presence", Content: "joined"}
    
    // Read loop
    for {
        var msg Message
        if err := conn.ReadJSON(&msg); err != nil {
            break
        }
        msg.DocID = docID
        msg.UserID = userID
        h.broadcast <- msg
    }
}

func (h *DocumentHub) Run() {
    for msg := range h.broadcast {
        h.mu.RLock()
        conns := h.rooms[msg.DocID]
        h.mu.RUnlock()
        
        for conn := range conns {
            conn.WriteJSON(msg)
        }
    }
}
```

---

## 5. Graceful Shutdown

```go
func main() {
    r := gin.New()
    r.Use(gin.Recovery(), gin.Logger())
    setupRoutes(r)
    
    srv := &http.Server{
        Addr:    ":8080",
        Handler: r,
    }
    
    // Start server
    go func() {
        if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
            log.Fatalf("listen: %v", err)
        }
    }()
    
    // Wait for interrupt signal
    quit := make(chan os.Signal, 1)
    signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
    <-quit
    
    log.Println("Shutting down server...")
    
    // Give existing requests 30s to complete
    ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
    defer cancel()
    
    if err := srv.Shutdown(ctx); err != nil {
        log.Fatal("Server forced to shutdown:", err)
    }
    
    log.Println("Server exiting")
}
```

---

## 6. Complete Router Setup

```go
func SetupRouter(
    docHandler *DocumentHandler,
    authHandler *AuthHandler,
    wsHub *DocumentHub,
    cfg Config,
) *gin.Engine {
    r := gin.New()
    r.Use(
        gin.Recovery(),
        RequestIDMiddleware(),
        Logger(),
        setupCORS(),
        RateLimitMiddleware(NewIPRateLimiter(100, 20)),
    )
    
    // Public routes
    auth := r.Group("/auth")
    {
        auth.POST("/login", authHandler.Login)
        auth.POST("/refresh", authHandler.Refresh)
        auth.POST("/register", authHandler.Register)
    }
    
    // Protected routes
    api := r.Group("/api/v1")
    api.Use(JWTMiddleware(cfg.JWTSecret))
    {
        docs := api.Group("/documents")
        {
            docs.GET("", docHandler.List)
            docs.POST("", docHandler.Create)
            docs.GET("/:id", docHandler.Get)
            docs.PUT("/:id", docHandler.Update)
            docs.DELETE("/:id", RequireRole("admin", "manager"), docHandler.Delete)
        }
        
        // WebSocket — requires auth
        api.GET("/ws/documents/:docId", wsHub.HandleWebSocket)
        
        // Admin only
        admin := api.Group("/admin")
        admin.Use(RequireRole("admin"))
        {
            admin.GET("/users", adminHandler.ListUsers)
            admin.DELETE("/users/:id", adminHandler.DeleteUser)
        }
    }
    
    return r
}
```

---

## 7. Tips & Tricks

```
💡 TIP 1: Refresh token rotation
   Mỗi lần dùng refresh token → issue new refresh token
   → Old refresh token bị invalidate → phát hiện token theft

💡 TIP 2: JWT secret rotation
   Dùng kid (key ID) trong JWT header
   → Support nhiều secret keys cùng lúc cho zero-downtime rotation

💡 TIP 3: Rate limit per endpoint, không chỉ per IP
   API login nên limit strict hơn (5 req/min)
   API read có thể liberal hơn (1000 req/min)

💡 TIP 4: WebSocket pingInterval để detect dead connections
   conn.SetPongHandler(...)
   go func() { ticker.Tick → conn.WriteMessage(Ping) }()

💡 TIP 5: Gin gin.SetMode(gin.ReleaseMode) trong production
   Loại bỏ debug output, giảm latency một chút
```

---

## 8. Tổng kết Bài 12

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ JWT: short access token + long refresh token    │
│  ✅ Claims typed struct với jwt.RegisteredClaims    │
│  ✅ Per-IP rate limiting với token bucket           │
│  ✅ CORS config phải whitelist origins cụ thể       │
│  ✅ WebSocket: hub pattern cho broadcast            │
│  ✅ Graceful shutdown: 30s để requests hoàn thành  │
│  ✅ RequireRole middleware cho RBAC                 │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-13-Fiber|Bài 13: Fiber Framework]]

---
*Tags: #go #gin #jwt #cors #rate-limit #websocket #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Bài này **không có đính chính ở đầu bài**; toàn bộ đối chiếu nằm ở phụ lục này (nội dung gốc phía trên giữ nguyên). `[chạy]` = chạy thật trên Go 1.24.7 bằng **stdlib** mô phỏng đúng cấu trúc mã (không có Gin/jwt/gorilla vì không tải được module). `[nguồn]` = đã đọc: pkg.go.dev `golang-jwt/jwt/v5` (**v5.4.0, 30/11/2026**), `golang.org/x/time/rate` (**v0.16.0, 19/08/2026**), `gorilla/websocket` (**v1.5.3, 14/06/2024**; trang cảnh báo có bản module mới hơn), gin-gonic.com trusted-proxies, MDN `WebSocket()`, `net/http/server.go` GOROOT. `[mô hình]` = suy ra từ mã. `[chưa chạy]` = chưa kiểm. Liên quan: [[Go-Zero-To-Hero/Bai-44-TCP-HTTPClient-Exec-Signals|Bài 44]] (signal), [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|Bài 9]], [[Go-Zero-To-Hero/Bai-20-Redis-Caching|Bài 20]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `GenerateTokenPair` + `JWTMiddleware` | Refresh token ký cùng secret/thuật toán | **Refresh token dùng được như access token.** Refresh token chỉ có `RegisteredClaims`, cùng khoá HS256 ⇒ `ParseWithClaims(..., &Claims{})` vẫn `token.Valid = true`, và middleware đặt `userID = ""`, `role = ""` (suy ra từ mã; thư viện **không chạy**). Phải phân biệt loại token (claim `typ`/`aud`, hoặc khoá riêng) và từ chối refresh token ở `JWTMiddleware`. | `[mô hình]` |
| 2 | §1 kiểm phương thức | `t.Method.(*jwt.SigningMethodHMAC)` | Chấp nhận **cả HS256/HS384/HS512**. Tài liệu jwt/v5 "khuyến khích mạnh" dùng **`jwt.WithValidMethods([]string{"HS256"})`** và nhắc tự kiểm `alg`. | `[nguồn]` |
| 3 | §1 `exp` | Token có `ExpiresAt` | Theo pkg.go.dev: `exp` **mặc định là tuỳ chọn**; muốn bắt buộc phải `jwt.WithExpirationRequired()` (từ v5.1.0). Thêm cả `WithIssuer`/`WithAudience` nếu có nhiều dịch vụ. Tài liệu cũng minh hoạ `errors.Is(err, jwt.ErrTokenExpired)` để phân biệt hết hạn. | `[nguồn]` |
| 4 | §1 `Claims.Email` | Email trong token | Payload JWT chỉ được mã hoá base64url (không bí mật) — đưa PII vào token nên tránh (hiểu biết chung, chưa kiểm lại trong lượt này). | `[mô hình]` |
| 5 | §7 Tip 1 | "Rotation ⇒ token cũ bị invalidate" | Cần **lưu trạng thái phía server** (id/hash refresh token đã dùng); mã trong bài hoàn toàn stateless nên **không làm được** việc này. Xem Redis ở [[Go-Zero-To-Hero/Bai-20-Redis-Caching|Bài 20]]. | `[mô hình]` |
| 6 | §2 `DynamicCORS` | Tự viết | Preflight trả **204 cho cả origin không hợp lệ** (không kèm header CORS ⇒ trình duyệt vẫn chặn, nên không nguy hiểm); `Vary: Origin` chỉ đặt **bên trong nhánh hợp lệ** (cache dùng chung có thể phục vụ nhầm); `Allow-Headers` thiếu `X-Request-ID` mà cấu hình tĩnh có. Danh sách có `http://localhost:3000` — bỏ ở production. `gin-contrib/cors`: chưa tải/kiểm. | `[mô hình]` `[chưa chạy]` |
| 7 | §3 `IPRateLimiter` | `sync.Map` không dọn | **Rò bộ nhớ**: mỗi IP khác nhau tạo một `Limiter` và không bao giờ bị xoá. Cần TTL/LRU (hoặc giới hạn qua reverse proxy). | `[mô hình]` |
| 8 | §3 `c.ClientIP()` | Khoá theo IP | Docs Gin: nếu **không** gọi `SetTrustedProxies`, Gin **tin mọi proxy** ("NOT safe") ⇒ client tự đặt `X-Forwarded-For` để **né rate limit** và giả IP trong log. Sửa: `r.SetTrustedProxies([]string{"<CIDR của LB>"})` hoặc `nil` nếu không có proxy. | `[nguồn]` |
| 9 | §3 `x/time/rate` | API | `Limiter.Tokens() float64` **có tồn tại**; `Allow()` trả `false` khi hết token; limiter **an toàn khi dùng đồng thời** (docs). `NewLimiter(r, b)`: bucket đầy lúc đầu (đọc ở lượt trước). `X-RateLimit-Limit: 100` viết cứng trong khi `burst = 20` và `Retry-After: 1` cố định — chỉ là xấp xỉ. Mỗi tiến trình có bộ đếm riêng ⇒ N bản sao = giới hạn ×N. | `[nguồn]` `[mô hình]` |
| 10 | §4 `DocumentHub.Run` | Lấy map rồi `RUnlock`, sau đó `range conns` | **Data race thật.** Mô phỏng đúng cấu trúc (RLock → lấy map → RUnlock → duyệt) trong khi goroutine khác `delete`/ghi dưới `Lock`: `go build -race` báo **`WARNING: DATA RACE`** (ghi `mapassign` vs đọc `mapIterNext`). Bản không `-race` có thể `fatal error: concurrent map iteration and map write` — **không tái hiện được lần này**. Sửa: sao chép danh sách `conn` dưới `RLock` rồi mới ghi. | `[chạy]` |
| 11 | §4 `conn.WriteJSON` trong `Run` | Ghi lần lượt | Một client không đọc sẽ **chặn cả hub** (mọi room). Mô phỏng bằng `net.Pipe`: `Write` tới đầu không đọc **vẫn bị chặn sau 1 s**; đặt `SetWriteDeadline(200ms)` ⇒ lỗi `i/o timeout`. Với TCP thật nó chỉ chặn khi buffer đầy (suy ra). Dùng write deadline + hàng đợi gửi riêng cho từng kết nối. | `[chạy]` `[mô hình]` |
| 12 | §4 gorilla "1 writer" | Tip 4 ping từ goroutine khác | Docs gorilla: **"một reader và một writer đồng thời"**, ngoại lệ `Close` và `WriteControl`. Goroutine ping ghi bằng `WriteMessage(Ping)` song song với `Run` là **vi phạm**; dùng `WriteControl`. | `[nguồn]` |
| 13 | §4 khởi tạo hub | Không có constructor | Struct dùng `rooms` và `broadcast` nhưng mã không `make` chúng: giá trị zero ⇒ **ghi vào map nil gây panic**, gửi vào channel nil **chặn mãi**. Gửi `h.broadcast <- …` khi `Run` chưa chạy cũng treo. Cần `NewHub()` và `go hub.Run()` trước khi nhận kết nối. Ngôn ngữ Go, suy ra từ mã. | `[mô hình]` |
| 14 | §4 `CheckOrigin: return true` | Có comment "validate origin" | Docs gorilla: mặc định (`nil`) là kiểm tra **cùng origin** (Origin host phải bằng Host). Gán `return true` **tắt** bảo vệ đó ⇒ dễ bị Cross-Site WebSocket Hijacking nếu xác thực bằng cookie. Đặt danh sách origin cho phép. | `[nguồn]` |
| 15 | §6 "WebSocket — requires auth" | `JWTMiddleware` đọc `Authorization` | Constructor trình duyệt `new WebSocket(url, protocols)` chỉ nhận `url` và `protocols` (MDN); trang **không** nêu rõ việc đặt header tuỳ ý, nhưng không có tham số nào cho `Authorization` ⇒ mô hình `Authorization: Bearer` ở bước handshake **không dùng thẳng được từ trình duyệt**. Cách thường dùng: vé ngắn hạn (ticket) trong query/subprotocol. | `[nguồn]` `[mô hình]` |
| 16 | §5 Graceful shutdown | "30s để request hoàn thành" | **Không áp dụng cho WebSocket.** `net/http` doc: "Shutdown does not attempt to close nor wait for hijacked connections such as WebSockets". Đã chạy: server có 1 kết nối hijack đang mở ⇒ **`Shutdown` trả về sau 0.000 s**, kết nối vẫn sống (handler ngủ 3 s). Dùng `srv.RegisterOnShutdown(f)` (doc: dành cho kết nối đã hijack, `f` không được chờ) để gửi close frame / đóng hub. | `[chạy]` `[nguồn]` |
| 17 | §5 `err != http.ErrServerClosed`, `log.Fatal` | So sánh trực tiếp | Nên `errors.Is`. `log.Fatalf` gọi `os.Exit(1)` và **không chạy `defer`** (đã chạy ở Bài 44). `signal.Notify` thô: xem `NotifyContext` + `stop()` ở [[Go-Zero-To-Hero/Bai-44-TCP-HTTPClient-Exec-Signals|Bài 44]]. `http.Server` không có `ReadHeaderTimeout` — xem Bài 9. | `[chạy]` `[mô hình]` |
| 18 | §7 Tip 5 | "ReleaseMode giảm latency một chút" | **Chưa đo.** Tài liệu Gin chỉ nói `SetMode(gin.ReleaseMode)` tắt chế độ debug (đọc ở Bài 11). | `[chưa chạy]` |

### Mẫu dùng ngay (chưa chạy với Gin/jwt/gorilla)

```go
// 1) Phân biệt access/refresh + ràng buộc parser
tok, err := jwt.ParseWithClaims(s, &Claims{}, keyFunc,
    jwt.WithValidMethods([]string{"HS256"}),
    jwt.WithExpirationRequired(),
    jwt.WithAudience("pdms-api"))        // refresh token dùng aud khác

// 2) Hub: sao chép danh sách dưới khoá rồi mới ghi, mỗi conn có deadline
h.mu.RLock()
conns := make([]*websocket.Conn, 0, len(h.rooms[msg.DocID]))
for c := range h.rooms[msg.DocID] { conns = append(conns, c) }
h.mu.RUnlock()
for _, c := range conns {
    c.SetWriteDeadline(time.Now().Add(2 * time.Second))
    _ = c.WriteJSON(msg)
}

// 3) Shutdown có WebSocket
srv.RegisterOnShutdown(func() { hub.CloseAll() })
```
Đây là khung theo tài liệu đã đọc; **chưa biên dịch với thư viện**.

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Refresh token cùng khoá/aud với access | dùng refresh như access | `aud`/`typ`, `WithAudience` |
| Không giới hạn trusted proxy | né rate limit | `SetTrustedProxies` |
| `range` map sau `RUnlock` | data race | sao chép danh sách |
| Ghi vào client chậm không deadline | treo cả hub | `SetWriteDeadline` + queue |
| `Shutdown` tin sẽ đợi WebSocket | ngắt giữa chừng | `RegisterOnShutdown` |
| `CheckOrigin: return true` | CSWSH | allowlist origin |
| `sync.Map` limiter không dọn | rò RAM | TTL/LRU |

### Lab & tự kiểm tra
1. Chạy lại mô phỏng race của hub bằng `go build -race` rồi sửa bằng bản sao danh sách.
2. Tự tạo refresh/access token với `aud` khác nhau và thử đưa nhầm loại (cần mạng để `go get` jwt).
3. [ ] Vì sao `Shutdown(ctx 30s)` không chờ WebSocket? [ ] Vì sao `ClientIP()` có thể bị giả? [ ] `exp` có bắt buộc theo mặc định không?
