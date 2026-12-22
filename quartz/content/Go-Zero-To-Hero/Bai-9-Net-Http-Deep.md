---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 9: net/http Deep Dive — Standard Library

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7** (stdlib, `httptest` + socket loopback). Gin/Echo/Fiber không chạy được ở đây. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn tự dựng được API chỉ bằng thư viện chuẩn: **router có method + path param**, middleware đúng thứ tự, đọc body an toàn, **timeout đúng chỗ**, và hiểu vì sao Gin/Echo/Fiber chỉ là lớp tiện ích bọc quanh `http.Handler`. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Bài 6]] (interface), [[Go-Zero-To-Hero/Bai-7-Context-Cancellation|Bài 7]] (context).

```mermaid
flowchart LR
  C[Client] --> L[net.Listener.Accept]
  L --> G[goroutine / kết nối HTTP/1.1]
  G --> P[parse request]
  P --> M[ServeMux: khớp pattern cụ thể nhất]
  M --> MW[middleware: Logger → Auth → CORS]
  MW --> H[Handler.ServeHTTP w, r]
  H --> W[ResponseWriter]
```
**Mẹo nhớ:** *Mọi thứ trong net/http là `Handler`; middleware = hàm nhận Handler trả Handler.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 sơ đồ "ServeMux (longest prefix match)" và `/api/v1/documents/:id` | Router | Từ Go 1.22 mux chọn **pattern cụ thể nhất** (không chỉ "tiền tố dài nhất"), cú pháp tham số là `{id}` chứ **không phải** `:id`. Đã chạy: `GET /users/me` (literal) thắng `GET /users/{id}`; `GET /files/{path...}` bắt phần còn lại (`a/b/c.txt`); `GET /{$}` chỉ khớp đúng `/`. | `[chạy]` |
| 2 | §1 "1 connection = 1 goroutine (Go 1.22: HTTP/2 multiplexes streams)" | Kiến trúc | HTTP/1.1: 1 goroutine/kết nối ✔. HTTP/2 multiplex nhiều stream trên 1 kết nối **đã có từ trước 1.22**; cụ thể, mỗi stream được phục vụ bằng goroutine riêng. Gắn nhãn "Go 1.22" là **nhầm**. Đã chạy keep-alive: 20 request tuần tự dùng **1 kết nối TCP**; 5 request **không đọc/đóng body** → **4 kết nối mới** (kết nối không được trả lại pool) — nhớ `defer resp.Body.Close()` và đọc hết body. | `[chạy]` · `[nguồn]` |
| 3 | §2 `helloHandler` | `w.Write(...)` rồi `json.NewEncoder(w).Encode(...)` | Hai lần ghi ⇒ **hai JSON dính nhau** trong một body: `{"message": "hello"}{"message":"hello"}` (đã chạy) — JSON không hợp lệ. Chỉ chọn **một** cách ghi. | `[chạy]` |
| 4 | §2 `w.Header().Set(...)` trước `WriteHeader` | Thứ tự | Đúng — và ngược lại: **set header sau `WriteHeader`/`Write` bị bỏ qua**. Đã chạy: `WriteHeader(201)` rồi `Header().Set("X-Late")` → client **không** thấy `X-Late`; gọi `WriteHeader(500)` lần hai → server log `http: superfluous response.WriteHeader call` và status vẫn **201**. | `[chạy]` |
| 5 | §3 wrapper `responseWriter` | Bắt status code | Có 2 lỗi người mới hay gặp: (a) wrapper **làm mất** `http.Flusher`/`Hijacker`/`Pusher`: type assert `w.(http.Flusher)` thật là `true`, qua wrapper là **`false`** (đã chạy) ⇒ SSE/WebSocket hỏng; (b) mặc định `status: 200` đúng vì `Write` không gọi `WriteHeader` sẽ là 200 — nhưng wrapper bỏ lỡ **`Write` đầu tiên** nếu bạn muốn đếm byte. **Sửa:** thêm `func (r *rw) Unwrap() http.ResponseWriter` — `http.NewResponseController(w).Flush()` (Go 1.20) sẽ dùng Unwrap. Đã chạy: không có `Unwrap` → `feature not supported`; có `Unwrap` → `<nil>`. | `[chạy]` |
| 6 | §3 `Chain(Logger, Auth, CORS)` | Thứ tự | Đã chạy: `Logger> Auth> CORS> H <CORS <Auth <Logger` — **middleware đầu danh sách chạy ngoài cùng**, đúng với sơ đồ gốc. | `[chạy]` |
| 7 | §4 "Path parameters (Go 1.22 …)" + `r.Method` kiểm tra thủ công | Request parsing | Với mux 1.22 không cần `if r.Method != POST`: đăng ký `"POST /users"`. Đã chạy: gọi `DELETE /users/42` (chỉ có GET/POST) → **405** + `Allow: GET, HEAD` tự động; `HEAD` tự khớp pattern `GET`. Đường không có pattern → **404**. | `[chạy]` |
| 8 | §4 `MaxBytesReader` + `DisallowUnknownFields` | Đọc JSON | Đã chạy: body quá lớn → `http: request body too large`, nhận diện bằng **`errors.As(err, *http.MaxBytesError)`** (Go 1.19), nên trả **413** thay vì 400. Field lạ → `json: unknown field "x"`. **`Decode` chỉ đọc 1 giá trị JSON**: `{"name":"a"} garbage` vẫn `ok` — muốn từ chối rác phía sau, gọi tiếp `dec.Decode(&struct{}{})` và kiểm tra `io.EOF`. | `[chạy]` |
| 9 | §4 `err.Error()` trả cho client | `"Invalid JSON: "+err.Error()` | Lộ chi tiết nội bộ (tên field Go). Trả thông báo cố định + log chi tiết. | `[mô hình]` |
| 10 | §6 timeouts | Mô tả một dòng | Chính xác hơn: `ReadHeaderTimeout` = thời gian nhận **header**; `ReadTimeout` = nhận **cả request (header + body)**; `WriteTimeout` = từ lúc header được đọc xong đến lúc ghi xong; `IdleTimeout` = chờ request kế trên keep-alive. Đã chạy: client Slowloris (gửi dở header) bị ngắt sau **≈200 ms** theo `ReadHeaderTimeout`; handler ngủ 300 ms với `WriteTimeout 100ms` → client nhận **`EOF`** (kết nối bị đóng, không có status). `WriteTimeout` **không hủy handler** — chỉ làm ghi thất bại; muốn hủy việc, dùng `http.TimeoutHandler` hoặc context (Bài 7). Từng request có thể đổi hạn bằng `http.NewResponseController(w).SetWriteDeadline(...)` (Go 1.20). | `[chạy]` · `[nguồn]` |
| 11 | §6 `TLSConfig.CipherSuites` | Liệt kê tay | Với TLS 1.3 danh sách này **không có tác dụng** (Go tự chọn); với 1.2 thường để mặc định (Go chọn bộ tốt). Chỉ liệt kê khi có yêu cầu tuân thủ. | `[nguồn]` pkg crypto/tls · `[mô hình]` |
| 12 | §7 TIP 3 `http.Client{Timeout}` | Cần timeout | Đã chạy: `http.DefaultClient.Timeout` = **0 (không giới hạn)** — đây là cái bẫy. `Client.Timeout` tính **cả đọc body**; kết hợp `context` theo từng request (Bài 7) để linh hoạt. | `[chạy]` |
| 13 | §7 TIP 5 `http.DefaultServeMux` | Tránh | Đúng; gói bên thứ ba có thể import `net/http/pprof` v.v. và **tự đăng ký** route vào mux mặc định ⇒ lộ endpoint nếu bạn dùng `http.ListenAndServe(addr, nil)`. | `[nguồn]` · `[mô hình]` |
| 14 | §5 "Trước Go 1.22 cần gorilla/mux, chi" | Lịch sử | Đúng. Thêm: Go 1.23 thêm `r.Pattern` (đã chạy: `pat=GET /users/{id}`); xung đột pattern bị phát hiện **khi đăng ký** (đã chạy: panic `pattern "/{y}/b" … conflicts with pattern "/a/{x}"`; đăng ký trùng `GET /a` cũng panic). Hành vi 1.21 có thể bật lại bằng `GODEBUG=httpmuxgo121=1`. | `[chạy]` · `[nguồn]` |
| 15 | Mới (Go 1.25–1.27) | `net/http` | **1.26:** `http.ResponseController`/`Server.Protocols` ổn định hơn, `httptest` cập nhật; **1.27:** `httptest.NewTestServer`. Chưa kiểm chứng chi tiết từng API trên máy này. | `[nguồn]` go.dev/doc/go1.26–1.27 · `[chưa chạy]` |

## 2. Mẫu server tối thiểu nhưng đúng (stdlib, Go ≥ 1.22)

```go
func main() {
    mux := http.NewServeMux()
    mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
    mux.HandleFunc("GET /users/{id}", getUser)
    mux.HandleFunc("POST /users", createUser)

    srv := &http.Server{
        Addr:              ":8080",
        Handler:           Chain(Recover, Logger)(mux),
        ReadHeaderTimeout: 2 * time.Second,
        ReadTimeout:       5 * time.Second,
        WriteTimeout:      10 * time.Second,
        IdleTimeout:       120 * time.Second,
        MaxHeaderBytes:    1 << 20,
    }
    // graceful shutdown: xem Bài 7 §7
    log.Fatal(srv.ListenAndServe())
}

func createUser(w http.ResponseWriter, r *http.Request) {
    r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
    dec := json.NewDecoder(r.Body)
    dec.DisallowUnknownFields()
    var in struct{ Name string `json:"name"` }
    if err := dec.Decode(&in); err != nil {
        var mbe *http.MaxBytesError
        if errors.As(err, &mbe) { http.Error(w, "payload too large", 413); return }
        http.Error(w, "invalid json", 400); return
    }
    w.Header().Set("Content-Type", "application/json")
    w.WriteHeader(http.StatusCreated)
    _ = json.NewEncoder(w).Encode(map[string]string{"name": in.Name})   // chỉ MỘT lần ghi
}
```

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Ghi body hai lần | JSON dính nhau | một lần ghi |
| `Header().Set` sau `Write` | header không đến client | set trước `WriteHeader` |
| `resp.Body` không đóng/đọc | rò kết nối, nhiều TCP mới | `defer resp.Body.Close()` + `io.Copy(io.Discard, …)` |
| `http.Client{}` mặc định | treo vô hạn | đặt `Timeout` + context |
| Wrapper mất Flusher | SSE im lặng | `Unwrap()` + `ResponseController` |
| `ListenAndServe(addr, nil)` | route lạ từ gói khác | dùng mux riêng |
| `WriteTimeout` ngắn cho upload lớn | `EOF` ở client | đặt hạn từng request bằng `ResponseController` |
| Panic trong handler | log xấu, kết nối đóng | middleware `Recover` (Bài 4) |

## 4. Lab & đáp án gợi ý
1. Dựng CRUD `/notes` với `GET/POST/PUT/DELETE` + path param, lưu map có `sync.RWMutex`.
2. Viết `Logger` (status + duration) có `Unwrap`, và `Recover` trả 500 JSON.
3. Test bằng `httptest.NewRecorder`: 404, 405 (kiểm tra `Allow`), 413.
4. Viết client với `Timeout=2s`, gọi server ngủ 3 s, phân biệt `context deadline exceeded`.
5. Thêm `signal.NotifyContext` + `srv.Shutdown`.
**Gợi ý 2:** `defer func(){ if rec := recover(); rec != nil { w.WriteHeader(500) } }()` — nhớ kiểm tra header đã gửi chưa.

## 5. Tự kiểm tra
- [ ] Vì sao `GET /users/me` thắng `GET /users/{id}`?
- [ ] 405 khác 404 thế nào, header nào đi kèm?
- [ ] `WriteTimeout` có hủy handler không?
- [ ] Làm sao để wrapper vẫn Flush được?
- [ ] Vì sao nên đọc hết body response dù không cần dùng?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** mux 1.22 (method, `{id}`, `{path...}`, `{$}`, 404/405/Allow/HEAD, `r.Pattern`, panic xung đột/trùng), ghi body hai lần, header sau `WriteHeader` + `superfluous`, mất Flusher qua wrapper vs `Unwrap` + `ResponseController`, `MaxBytesReader`/`MaxBytesError`/`DisallowUnknownFields`/rác phía sau, `ReadHeaderTimeout` (Slowloris), `WriteTimeout` → `EOF`, `DefaultClient.Timeout=0`, thứ tự middleware, keep-alive (1 vs 4 kết nối).
> **Chỉ theo tài liệu:** HTTP/2 stream, TLS cipher suites, Go 1.25–1.27. **Không chạy:** Gin/Echo/Fiber.


> **Mục tiêu:** Hiểu HTTP server của Go từ bên trong — Handler, ServeMux, middleware chaining, connection lifecycle. Nền tảng để hiểu Gin/Echo/Fiber.

---

## 1. Go HTTP Server Architecture

```
┌──────────────────────────────────────────────────────────────┐
│              GO HTTP SERVER INTERNALS                        │
│                                                              │
│  Client Request                                              │
│       │                                                      │
│       ▼                                                      │
│  ┌─────────────────────────────────────────────┐            │
│  │  net.Listener (TCP accept loop)             │            │
│  │  for { conn, _ := l.Accept(); go serve(conn)}│            │
│  └─────────────────────────────────────────────┘            │
│       │ New goroutine per connection                         │
│       ▼                                                      │
│  ┌─────────────────────────────────────────────┐            │
│  │  HTTP Parser (reads request headers/body)   │            │
│  └─────────────────────────────────────────────┘            │
│       │                                                      │
│       ▼                                                      │
│  ┌─────────────────────────────────────────────┐            │
│  │  ServeMux (router — longest prefix match)   │            │
│  │  /api/v1/documents/:id → handler            │            │
│  └─────────────────────────────────────────────┘            │
│       │                                                      │
│       ▼                                                      │
│  ┌─────────────────────────────────────────────┐            │
│  │  Handler.ServeHTTP(w ResponseWriter, r *Req)│            │
│  └─────────────────────────────────────────────┘            │
└──────────────────────────────────────────────────────────────┘

1 connection = 1 goroutine (Go 1.22: HTTP/2 multiplexes streams)
→ Tự nhiên handle concurrent requests mà không cần thread pool!
```

---

## 2. Handler Interface — Foundation

```go
// Handler interface — cốt lõi của net/http
type Handler interface {
    ServeHTTP(ResponseWriter, *Request)
}

// HandlerFunc — adapter để dùng function như Handler
type HandlerFunc func(ResponseWriter, *Request)

func (f HandlerFunc) ServeHTTP(w ResponseWriter, r *Request) {
    f(w, r)
}

// Cách viết handler
func helloHandler(w http.ResponseWriter, r *http.Request) {
    // ResponseWriter — interface để write response
    w.Header().Set("Content-Type", "application/json")
    w.WriteHeader(http.StatusOK) // Set status code
    w.Write([]byte(`{"message": "hello"}`))
    
    // Hoặc dùng encoder (better)
    json.NewEncoder(w).Encode(map[string]string{"message": "hello"})
}

// Minimal HTTP server
func main() {
    mux := http.NewServeMux()
    mux.HandleFunc("/hello", helloHandler)
    mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
        w.WriteHeader(http.StatusOK)
    })
    
    server := &http.Server{
        Addr:         ":8080",
        Handler:      mux,
        ReadTimeout:  15 * time.Second,
        WriteTimeout: 15 * time.Second,
        IdleTimeout:  60 * time.Second,
    }
    
    log.Fatal(server.ListenAndServe())
}
```

---

## 3. Middleware Chaining Pattern

```
┌──────────────────────────────────────────────────────────────┐
│              MIDDLEWARE CHAIN (Onion Pattern)                 │
│                                                              │
│  Request ──► Logger ──► Auth ──► CORS ──► Handler           │
│                                              │               │
│  Response ◄─ Logger ◄─ Auth ◄─ CORS ◄───────┘               │
│                                                              │
│  Each middleware wraps the next:                             │
│  loggerMiddleware(                                           │
│    authMiddleware(                                           │
│      corsMiddleware(                                         │
│        handler                                               │
│      )                                                       │
│    )                                                         │
│  )                                                           │
└──────────────────────────────────────────────────────────────┘
```

```go
// Middleware type
type Middleware func(http.Handler) http.Handler

// Logger middleware
func Logger(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        start := time.Now()
        
        // Wrap ResponseWriter để capture status code
        wrapped := &responseWriter{ResponseWriter: w, status: 200}
        
        next.ServeHTTP(wrapped, r) // Call next handler
        
        // Log AFTER handler completes
        log.Printf("%s %s %d %v", r.Method, r.URL.Path, wrapped.status, time.Since(start))
    })
}

// ResponseWriter wrapper để capture status
type responseWriter struct {
    http.ResponseWriter
    status int
}

func (rw *responseWriter) WriteHeader(status int) {
    rw.status = status
    rw.ResponseWriter.WriteHeader(status)
}

// Chain utility
func Chain(middlewares ...Middleware) Middleware {
    return func(final http.Handler) http.Handler {
        for i := len(middlewares) - 1; i >= 0; i-- {
            final = middlewares[i](final)
        }
        return final
    }
}

// Usage
chain := Chain(Logger, Auth, CORS)
http.Handle("/api/", chain(apiHandler))
```

---

## 4. Request Parsing

```go
func parseRequest(w http.ResponseWriter, r *http.Request) {
    // ── Method check ──
    if r.Method != http.MethodPost {
        http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
        return
    }
    
    // ── Path parameters (Go 1.22 mux supports patterns) ──
    // GET /users/{id}
    id := r.PathValue("id")
    
    // ── Query parameters ──
    page := r.URL.Query().Get("page")
    limit := r.URL.Query().Get("limit")
    
    // ── Headers ──
    contentType := r.Header.Get("Content-Type")
    bearer := r.Header.Get("Authorization") // "Bearer <token>"
    
    // ── JSON body ──
    var body struct {
        Name  string `json:"name"`
        Email string `json:"email"`
    }
    
    r.Body = http.MaxBytesReader(w, r.Body, 1<<20) // 1MB limit
    decoder := json.NewDecoder(r.Body)
    decoder.DisallowUnknownFields() // Strict parsing
    
    if err := decoder.Decode(&body); err != nil {
        http.Error(w, "Invalid JSON: "+err.Error(), http.StatusBadRequest)
        return
    }
    
    // ── Form data ──
    r.ParseForm()
    username := r.FormValue("username")
    
    _ = id; _ = page; _ = limit; _ = contentType; _ = bearer; _ = username
}
```

---

## 5. Go 1.22 Enhanced ServeMux

```go
// Go 1.22 added method + path params to stdlib mux!
mux := http.NewServeMux()

// Method-specific routing (mới từ Go 1.22)
mux.HandleFunc("GET /users/{id}", getUser)
mux.HandleFunc("POST /users", createUser)
mux.HandleFunc("PUT /users/{id}", updateUser)
mux.HandleFunc("DELETE /users/{id}", deleteUser)

// Path parameters
func getUser(w http.ResponseWriter, r *http.Request) {
    id := r.PathValue("id") // New Go 1.22 API
    // ...
}

// NOTE: Trước Go 1.22 cần dùng thư viện routing riêng (gorilla/mux, chi)
// Từ Go 1.22: stdlib đủ dùng cho nhiều use case đơn giản
```

---

## 6. Server Configuration Best Practices

```go
func newServer(handler http.Handler) *http.Server {
    return &http.Server{
        Addr:    ":8080",
        Handler: handler,
        
        // Timeouts — QUAN TRỌNG để tránh resource leaks
        ReadTimeout:       5 * time.Second,  // Time to read request body
        ReadHeaderTimeout: 2 * time.Second,  // Time to read request headers
        WriteTimeout:      10 * time.Second, // Time to write response
        IdleTimeout:       120 * time.Second, // Keep-alive timeout
        
        // Limits
        MaxHeaderBytes: 1 << 20, // 1 MB
        
        // TLS (production)
        TLSConfig: &tls.Config{
            MinVersion: tls.VersionTLS12,
            CipherSuites: []uint16{
                tls.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
                tls.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
            },
        },
    }
}
```

---

## 7. Tips & Tricks

```
💡 TIP 1: Luôn set timeouts trên http.Server
   Không có timeout → goroutine leak khi client chậm

💡 TIP 2: http.MaxBytesReader giới hạn body size
   Tránh OOM attacks với body quá lớn

💡 TIP 3: http.Client cần timeout
   client := &http.Client{Timeout: 10 * time.Second}
   Không set → request block vĩnh viễn

💡 TIP 4: Go 1.22+ stdlib mux đủ cho microservices nhỏ
   Chỉ cần Gin/Echo khi cần: middleware chain mạnh,
   request binding, validation built-in

💡 TIP 5: http.DefaultServeMux là shared global — tránh dùng
   Dùng http.NewServeMux() để tạo instance riêng
```

---

## 8. Tổng kết Bài 9

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ 1 connection = 1 goroutine (lightweight!)        │
│  ✅ Handler interface: ServeHTTP(w, r)              │
│  ✅ Middleware = func(Handler) Handler               │
│  ✅ Go 1.22 mux hỗ trợ method + path params        │
│  ✅ Luôn set ReadTimeout, WriteTimeout, IdleTimeout │
│  ✅ MaxBytesReader để giới hạn body size            │
│  ✅ http.Client cần Timeout để tránh goroutine leak │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-10-GORM-PostgreSQL|Bài 10: GORM & PostgreSQL Integration]]

---
*Tags: #go #net-http #middleware #handler #server #zero-to-hero*


> [!warning] Đính chính hàng 15 của bảng ở đầu bài (22/12/2026)
> Câu "1.26: `http.ResponseController`/`Server.Protocols` ổn định hơn" **không có trong release notes** — hãy bỏ qua. Theo go.dev/doc/go1.26 và go1.27 (`[nguồn]`, chưa chạy): **1.26** — `ServeMux` redirect dấu `/` cuối dùng **307** thay vì 301; `Client` dùng cookie theo `Request.Host`; `Transport.NewClientConn`; `HTTP2Config.StrictMaxConcurrentRequests`; `httptest.Server.Client` chuyển hướng `example.com` về server test. **1.27** — `Response.Body` HTTP/1 **tự đọc bỏ phần chưa đọc khi `Close`** (có giới hạn) — làm nhẹ bẫy "không đọc hết body" ở hàng 2 (nhưng vẫn nên đọc/đóng body trên Go ≤1.26); thêm `Server.MaxHeaderValueCount`, `httptest.NewTestServer` (mạng giả trong bộ nhớ, dùng với `testing/synctest`).
