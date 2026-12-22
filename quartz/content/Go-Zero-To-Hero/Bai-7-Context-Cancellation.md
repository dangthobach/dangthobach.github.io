---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 7: Context Package & Cancellation

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, 2 vCPU. Gin/GORM/`x/sync` không tải được nên phần đó chỉ `[nguồn]`/`[chưa chạy]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn hiểu **context là gì (một cây hủy + deadline + vài giá trị nhỏ)**, viết đúng timeout nhiều tầng, truyền lỗi đầu tiên ra ngoài khi hủy hàng loạt, tắt server êm (graceful shutdown) và tránh 6 sai lầm kinh điển. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-3-Goroutines-Channels|Bài 3]], [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]].

```mermaid
flowchart TD
  BG[context.Background] --> WC[WithCancel]
  BG --> WT[WithTimeout 5s]
  WT --> WT2[WithTimeout 1s]
  WT --> WV[WithValue requestID]
  WC -.hủy.-> G1[goroutine A dừng]
  WT -.hết hạn.-> G2[DB query dừng]
  note1[Hủy cha ⇒ hủy MỌI con. Con KHÔNG hủy được cha.]
```
**Hình dung:** context như **công tắc tổng của một cây điện**; ngắt công tắc cha thì mọi nhánh con tắt.

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §3 `processDocuments` | `cancel()` khi một worker lỗi, cuối hàm `return ctx.Err()` | **Mất lỗi gốc.** Chạy với `ids=[1,2,3,4]` (id 3 lỗi): bản gốc trả `context canceled` — **không biết tài liệu nào lỗi**. Bản dùng `WithCancelCause` + `cancel(err)` + `context.Cause(ctx)` trả **`doc 3 failed`**. Hoặc dùng `errgroup` (§3). | `[chạy]` |
| 2 | §4 "Inner timeout < Outer timeout → Inner fails first" | Layering | Quy tắc chính xác: **deadline của con = min(cha, con)**. `WithTimeout(parent 50ms, 1s)` cho `child.Deadline() == parent.Deadline()` (đã chạy) — timeout con "lớn hơn" cha vô tác dụng. Khi hết hạn: `ctx.Err()` = `context deadline exceeded`, `errors.Is(err, context.DeadlineExceeded)` = true, và nó thỏa `net.Error` với `Timeout()==true`. | `[chạy]` |
| 3 | §2 4 loại context | Liệt kê | Thiếu các API từ Go 1.20–1.21: `WithCancelCause`/`Cause` (1.20), `WithTimeoutCause`/`WithDeadlineCause`, `WithoutCancel`, `AfterFunc` (1.21). Đã chạy: `WithTimeoutCause(…,errors.New("db too slow"))` → `Err()`=`context deadline exceeded`, `Cause()`=`db too slow`; `WithoutCancel(parent)` sau khi parent hủy → `Err()`=`nil` (dùng cho việc phải chạy tiếp như ghi audit); `AfterFunc` chạy hàm khi ctx bị hủy. | `[chạy]` |
| 4 | §5 `WithValue` | `type contextKey string` | Đúng hướng (đã chạy: tra bằng khóa `ctxKey("requestID")` → `r1`; tra bằng **string thô** `"requestID"` → `nil`). Thực hành tốt hơn: **kiểu rỗng không export** `type reqIDKey struct{}` (không thể va chạm kể cả giữa package, đã chạy: `r2`). Chi phí: tra giá trị **tuyến tính theo độ sâu chuỗi**: khóa nằm ở đầu chuỗi: **5,0 ns**; ở độ sâu 50: **222 ns** `[đo]` ⇒ đừng gắn hàng chục giá trị. | `[chạy]` · `[đo]` |
| 5 | §1 "Client disconnect → Handler cancel()" | Mô tả | Cụ thể hơn: `net/http` hủy `r.Context()` khi client ngắt/timeout. Đã chạy: client có `WithTimeout 50ms` → lỗi `context deadline exceeded`; handler thấy `r.Context().Err()` = **`context canceled`**. Nghĩa là: handler **phải** truyền `r.Context()` xuống DB/HTTP và `select` trên `ctx.Done()` ở việc dài thì mới tiết kiệm tài nguyên. | `[chạy]` |
| 6 | §7 Graceful shutdown | `if err := srv.ListenAndServe(); err != http.ErrServerClosed` | Đã chạy với `Serve`: `Shutdown` **đợi request đang chạy** xong (body `finished`, mất ~250 ms = thời gian còn lại của request 200 ms) rồi mới trả `nil`; `Serve` trả `http: Server closed`. Nếu `Shutdown` có timeout quá ngắn (30 ms) → trả `context deadline exceeded` và request **vẫn đang chạy** — bạn phải quyết định `Close()` cưỡng bức. Nên dùng `errors.Is(err, http.ErrServerClosed)`, **không** `log.Fatal` trong goroutine (bỏ qua mọi `defer`). | `[chạy]` |
| 7 | §7 `signal.NotifyContext` | Dùng như mô tả | Đúng. Đã chạy gửi `SIGTERM` cho chính tiến trình: `ctx.Err()`=`context canceled`. Trên Go 1.24 `context.Cause` cũng chỉ ra `context canceled`; **Go 1.26** cho `Cause` **nêu rõ tên tín hiệu** nhận được. Gọi `stop()` để khôi phục hành vi mặc định (lần Ctrl-C thứ hai giết tiến trình). | `[chạy]` · `[nguồn]` go.dev/doc/go1.26 |
| 8 | §3 `longRunning` | `select { case <-ctx.Done(): … default: doSomething() }` | Vòng này **chạy nóng 100 % CPU** nếu `doSomething` trả ngay; chấp nhận được khi `doSomething` là công việc thật. Với chờ sự kiện hãy chặn trên channel/timer thay vì `default`. | `[mô hình]` |
| 9 | §4 handler Gin | `c.JSON(500, gin.H{"error": err.Error()})` | Lộ chi tiết nội bộ; ánh xạ lỗi sang mã ổn định (Bài 4 #16). Thêm: `context.Canceled` (client bỏ đi) **không phải lỗi server** — thường log mức thấp, không trả 5xx. | `[mô hình]` · `[chưa chạy]` (Gin) |
| 10 | §4 GORM `WithContext` | "GORM respects context" | Cơ chế nền là `database/sql` (`QueryContext`) — driver phải hỗ trợ hủy; chưa chạy được vì không có DB/driver ở máy kiểm thử. | `[chưa chạy]` |
| 11 | §6 "Store context trong struct" | Cấm | Tinh chỉnh: cấm cho **struct sống lâu** (service/repo). Trường hợp chấp nhận: struct **đại diện cho một lần gọi/request** (`http.Request` chứa ctx). | `[nguồn]` pkg context doc · `[mô hình]` |
| 12 | Chưa nêu | `errgroup` | `golang.org/x/sync/errgroup`: `g, ctx := errgroup.WithContext(parent)`; `g.Go(func() error {…})`; **`g.SetLimit(n)`** giới hạn số goroutine đồng thời (`Go` chặn khi vượt); `g.TryGo` không chặn; `g.Wait()` trả **lỗi non-nil đầu tiên**; ctx dẫn xuất bị hủy ở lỗi đầu tiên **hoặc khi `Wait` trả về**. Thay thế gọn cho §3 (mẫu `WaitGroup + cancel`). Phiên bản hiện có trên pkg.go.dev: v0.25.0 (15/10/2026). | `[nguồn]` pkg.go.dev · `[chưa chạy]` (không tải được module) |
| 13 | Mới (Go 1.25) | `WaitGroup.Go` | Cho trường hợp **không cần** lỗi/hủy: `wg.Go(f)`; kết hợp với `ctx` ở §3 mẫu "WithCancelCause" của bài này. | `[nguồn]` |
| 14 | §2 `WithTimeout` + `defer cancel()` | Bắt buộc | Đúng: không gọi `cancel` thì tài nguyên timer giữ đến khi hết hạn. Trình biên dịch báo `declared and not used: cancel` nếu bạn bỏ hẳn biến; `go vet` (`lostcancel`) bắt thêm trường hợp có đường thoát không gọi cancel. | `[chạy]` (compiler) · `[mô hình]` (lostcancel) |

## 2. Mẫu chuẩn: nhiều việc song song, lỗi đầu tiên hủy tất cả

```go
// KHÔNG cần module ngoài (stdlib, Go ≥ 1.21)
func processAll(parent context.Context, ids []int) error {
    ctx, cancel := context.WithCancelCause(parent)
    defer cancel(nil)
    var wg sync.WaitGroup
    for _, id := range ids {
        wg.Add(1)
        go func() {                       // biến id riêng mỗi vòng (Go ≥ 1.22)
            defer wg.Done()
            if err := processOne(ctx, id); err != nil {
                cancel(err)               // lần gọi đầu thắng
            }
        }()
    }
    wg.Wait()
    return context.Cause(ctx)             // nil nếu không ai cancel(err)
}
```
Đã chạy: trả `doc 3 failed`. Với `errgroup` (§1 #12) bạn viết ngắn hơn và có `SetLimit`.

## 3. Quy tắc 7 dòng

1. `ctx` luôn là tham số **đầu tiên**, đặt tên `ctx`.
2. Mọi lệnh I/O nhận ctx: `http.NewRequestWithContext`, `db.QueryContext`, `srv.Shutdown(ctx)`.
3. `defer cancel()` ngay dòng sau `WithCancel/WithTimeout`.
4. Hết hạn con ≤ hết hạn cha — đặt timeout **ở biên** (HTTP handler), tầng dưới chỉ thu hẹp.
5. `WithValue` chỉ cho dữ liệu **xuyên suốt request** (request-id, trace-id, user-id), không cho tham số hàm/DI.
6. Khóa là kiểu không export (`struct{}` hoặc `type key int`), cung cấp hàm `GetXxx(ctx)`.
7. Goroutine nào bạn `go` ra phải **có đường thoát** theo `ctx.Done()`.

## 4. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Quên truyền `ctx` xuống DB/HTTP | Client bỏ đi nhưng truy vấn vẫn chạy | truyền `r.Context()` |
| `WithValue` bằng `string` thô | `go vet`/staticcheck cảnh báo, va chạm khóa | kiểu khóa riêng |
| Lỗi gốc mất khi `cancel()` | `context canceled` mơ hồ | `WithCancelCause` / errgroup |
| Shutdown timeout quá ngắn | `context deadline exceeded` nhưng request còn chạy | đặt > thời gian request tối đa; sau đó `srv.Close()` |
| Lưu ctx trong struct dịch vụ | ctx cũ/hủy dùng cho request khác | truyền theo từng lời gọi |
| `log.Fatal` trong goroutine server | bỏ qua defer, không dọn | gửi lỗi qua channel về `main` |
| Giá trị "ẩn" trong ctx thay cho tham số | khó đọc, khó test | tham số tường minh |

## 5. Lab & đáp án gợi ý
1. Viết handler `net/http` chờ 5 s hoặc `r.Context().Done()`; dùng `curl --max-time 1` và quan sát log "client gone".
2. Cài `processAll` ở §2; thêm `time.Sleep` khác nhau và xác nhận chỉ lỗi **đầu tiên** được trả.
3. Viết server với graceful shutdown (`signal.NotifyContext` + `srv.Shutdown`); gửi `kill -TERM <pid>` khi có request đang chạy 3 s và chứng minh request hoàn tất.
4. Đo chi phí `ctx.Value` ở độ sâu 1/10/50 trên máy bạn.
**Gợi ý 3:** chạy `Serve` trong goroutine, chờ `<-ctx.Done()`, rồi `Shutdown` với `WithTimeout`; đợi `Serve` trả `http.ErrServerClosed`.

## 6. Tự kiểm tra
- [ ] Hủy context cha thì con có bị hủy không? Ngược lại?
- [ ] `WithTimeout(parent 50ms, 1s)` hết hạn lúc nào?
- [ ] `context.Cause` khác `ctx.Err()` thế nào?
- [ ] `WithoutCancel` dùng trong tình huống nào?
- [ ] Vì sao nên dùng `struct{}` làm khóa `WithValue`?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** hủy hàng loạt (mất lỗi vs `WithCancelCause`), deadline = min(cha,con), `DeadlineExceeded` là `net.Error` timeout, `WithTimeoutCause`/`Cause`, `WithoutCancel`, `AfterFunc`, hủy lan xuống con, khóa `WithValue` (string-typed/raw/struct), benchmark độ sâu `Value`, client-cancel → handler thấy `context canceled`, `Shutdown` đợi request, `Shutdown` timeout ngắn, `signal.NotifyContext` với SIGTERM.
> **Chỉ theo tài liệu:** `errgroup` (pkg.go.dev, v0.25.0), `Cause` nêu tên tín hiệu ở Go 1.26. **Không chạy:** Gin, GORM, `x/sync`.


> **Mục tiêu:** Hiểu và dùng thành thạo context.Context — công cụ số 1 để quản lý lifecycle, cancellation, và truyền metadata trong Go.

---

## 1. Tại sao cần Context?

```
┌──────────────────────────────────────────────────────────────┐
│               THE PROBLEM WITHOUT CONTEXT                    │
│                                                              │
│  HTTP Request → Handler → Service → DB Query                 │
│                                                              │
│  Scenario: Client disconnect sau 2 giây                      │
│                                                              │
│  WITHOUT Context:                                            │
│  Handler: "Client disconnect!" → returns                     │
│  Service: Still running...                                   │
│  DB Query: Still running...   (WASTED RESOURCES!)            │
│                                                              │
│  WITH Context:                                               │
│  Handler: cancel() → cancels context                         │
│  Service: ctx.Done() → detects cancel → stops               │
│  DB Query: ctx.Done() → detects cancel → stops              │
│  → Resources freed immediately!                              │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Context Tree

```
context.Background()          ← Root (never cancelled)
│
├── WithCancel(ctx)            ← Manual cancel
│   └── Goroutine A
│
├── WithTimeout(ctx, 5s)       ← Auto cancel after 5s
│   ├── DB Query
│   └── HTTP Call
│
└── WithValue(ctx, "userID", "123")  ← Carry metadata
    └── Handler chain
```

```go
// 4 loại context
ctx1 := context.Background()          // Root, dùng ở main/test
ctx2 := context.TODO()                // Placeholder, chưa biết dùng gì

ctx3, cancel := context.WithCancel(ctx1)     // Manual cancel
defer cancel()

ctx4, cancel := context.WithTimeout(ctx1, 5*time.Second) // Auto cancel
defer cancel()

ctx5, cancel := context.WithDeadline(ctx1, time.Now().Add(5*time.Second))
defer cancel()

ctx6 := context.WithValue(ctx1, "requestID", "req-123") // Carry values
```

---

## 3. WithCancel — Manual Cancellation

```go
func processDocuments(ctx context.Context, ids []string) error {
    ctx, cancel := context.WithCancel(ctx)
    defer cancel() // Cleanup khi function return

    results := make(chan Result, len(ids))
    var wg sync.WaitGroup

    for _, id := range ids {
        wg.Add(1)
        go func(id string) {
            defer wg.Done()
            result, err := processOne(ctx, id) // Pass context!
            if err != nil {
                cancel() // Cancel tất cả workers nếu 1 cái fail
                return
            }
            results <- result
        }(id)
    }

    go func() {
        wg.Wait()
        close(results)
    }()

    for result := range results {
        // collect results
        _ = result
    }
    return ctx.Err() // nil nếu success, context.Canceled nếu cancelled
}

// Kiểm tra cancellation trong long-running loop
func longRunning(ctx context.Context) error {
    for {
        select {
        case <-ctx.Done():
            return ctx.Err() // context.Canceled hoặc DeadlineExceeded
        default:
            // Do work
            doSomething()
        }
    }
}
```

---

## 4. WithTimeout — HTTP & DB Calls

```
┌──────────────────────────────────────────────────────────────┐
│              TIMEOUT LAYERING STRATEGY                       │
│                                                              │
│  Request timeout: 30s                                        │
│  │                                                           │
│  ├── Service call timeout: 10s                               │
│  │   ├── DB query timeout: 3s                               │
│  │   └── Cache lookup: 1s                                   │
│  │                                                           │
│  └── External API timeout: 5s                               │
│                                                              │
│  Inner timeout < Outer timeout → Inner fails first           │
│  → Propagate error up with context                          │
└──────────────────────────────────────────────────────────────┘
```

```go
// HTTP Handler — set request-level timeout
func (h *Handler) GetDocument(c *gin.Context) {
    // Inherit context từ HTTP request (đã có deadline từ server config)
    ctx := c.Request.Context()

    // Thêm operation-level timeout
    ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
    defer cancel()

    doc, err := h.svc.GetDocument(ctx, c.Param("id"))
    if err != nil {
        if errors.Is(err, context.DeadlineExceeded) {
            c.JSON(504, gin.H{"error": "request timeout"})
            return
        }
        c.JSON(500, gin.H{"error": err.Error()})
        return
    }
    c.JSON(200, doc)
}

// DB Repository — context passed to all queries
func (r *DocRepo) FindByID(ctx context.Context, id string) (*Document, error) {
    var doc Document
    // GORM respects context cancellation
    result := r.db.WithContext(ctx).Where("id = ?", id).First(&doc)
    if result.Error != nil {
        return nil, fmt.Errorf("FindByID: %w", result.Error)
    }
    return &doc, nil
}

// HTTP Client — always pass context
func callExternalAPI(ctx context.Context, url string) ([]byte, error) {
    req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
    if err != nil {
        return nil, err
    }
    resp, err := http.DefaultClient.Do(req)
    if err != nil {
        return nil, fmt.Errorf("callExternalAPI: %w", err)
    }
    defer resp.Body.Close()
    return io.ReadAll(resp.Body)
}
```

---

## 5. WithValue — Metadata Propagation

```go
// Define typed key để tránh collision
type contextKey string

const (
    keyRequestID contextKey = "requestID"
    keyUserID    contextKey = "userID"
    keyTenant    contextKey = "tenantID"
)

// Middleware inject values vào context
func RequestIDMiddleware() gin.HandlerFunc {
    return func(c *gin.Context) {
        requestID := c.GetHeader("X-Request-ID")
        if requestID == "" {
            requestID = uuid.New().String()
        }
        ctx := context.WithValue(c.Request.Context(), keyRequestID, requestID)
        c.Request = c.Request.WithContext(ctx)
        c.Header("X-Request-ID", requestID)
        c.Next()
    }
}

// Helper functions để get/set (clean API)
func GetRequestID(ctx context.Context) string {
    v, _ := ctx.Value(keyRequestID).(string)
    return v
}

func GetUserID(ctx context.Context) string {
    v, _ := ctx.Value(keyUserID).(string)
    return v
}

// Service — extract from context (không cần pass riêng)
func (s *DocumentService) Create(ctx context.Context, doc *Document) error {
    doc.CreatedBy = GetUserID(ctx)    // Từ context
    doc.RequestID = GetRequestID(ctx) // Từ context
    return s.repo.Create(ctx, doc)
}
```

---

## 6. Context Best Practices

```
┌──────────────────────────────────────────────────────────────┐
│               CONTEXT DO's & DON'Ts                          │
├──────────────────────────────────────────────────────────────┤
│  DO:                                                         │
│  ✅ Luôn truyền ctx là argument đầu tiên                    │
│     func Do(ctx context.Context, ...) error                  │
│  ✅ defer cancel() ngay sau WithCancel/WithTimeout           │
│  ✅ Kiểm tra ctx.Done() trong goroutine loops               │
│  ✅ Dùng typed key (type contextKey string)                  │
│  ✅ ctx từ http.Request.Context() là chuẩn                  │
│                                                              │
│  DON'T:                                                      │
│  ❌ Store context trong struct field                          │
│     type Server struct { ctx context.Context } // WRONG     │
│  ❌ Truyền nil context                                       │
│     doSomething(nil) // WRONG — dùng context.Background()   │
│  ❌ Dùng string key cho WithValue                            │
│     ctx = context.WithValue(ctx, "key", val) // WRONG       │
│  ❌ Store business data lớn trong context                   │
│     Context chỉ cho metadata nhỏ (requestID, userID)        │
└──────────────────────────────────────────────────────────────┘
```

---

## 7. Case Study: Graceful Shutdown với Context

```go
func main() {
    ctx, stop := signal.NotifyContext(context.Background(),
        os.Interrupt, syscall.SIGTERM)
    defer stop()

    srv := &http.Server{Addr: ":8080", Handler: router}

    // Start server trong goroutine
    go func() {
        if err := srv.ListenAndServe(); err != http.ErrServerClosed {
            log.Fatal(err)
        }
    }()

    // Block cho đến khi nhận signal
    <-ctx.Done()

    log.Println("Shutting down gracefully...")
    shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
    defer cancel()

    if err := srv.Shutdown(shutdownCtx); err != nil {
        log.Printf("Shutdown error: %v", err)
    }
    log.Println("Server stopped")
}
```

---

## 8. Tổng kết Bài 7

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Context = cancellation + deadline + metadata    │
│  ✅ ctx luôn là argument đầu tiên của function      │
│  ✅ defer cancel() ngay sau WithCancel/WithTimeout  │
│  ✅ ctx.Done() channel để detect cancellation       │
│  ✅ Typed context keys tránh collision              │
│  ✅ Gin: c.Request.Context() là context chuẩn       │
│  ✅ GORM, http.Client đều respect context           │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-8-Testing-Benchmarking|Bài 8: Testing, Table-driven Tests & Benchmarking]]

---
*Tags: #go #context #cancellation #timeout #zero-to-hero*
