---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 22: Microservices Patterns trong Go

> **Mục tiêu:** Nắm vững các pattern thiết yếu cho microservices production — Saga, Outbox, Circuit Breaker, Service Discovery. Đây là bài tổng kết toàn bộ series.

---

## 1. Microservices Landscape

```
┌──────────────────────────────────────────────────────────────┐
│              PDMS MICROSERVICES ARCHITECTURE                 │
│                                                              │
│  Client ──► API Gateway (Kong/Nginx)                         │
│               │                                              │
│     ┌─────────┼──────────────────────────┐                  │
│     │         │                          │                  │
│     ▼         ▼                          ▼                  │
│  pdms-iam  pdms-service           pdms-process-mgmt         │
│  (Keycloak) (Documents)           (Camunda/Workflows)        │
│     │         │                          │                  │
│     │    ┌────┴──────┐                   │                  │
│     │    │           │                   │                  │
│     │    ▼           ▼                   ▼                  │
│     │  PostgreSQL  MongoDB         pdms-notification         │
│     │              (audit)         (email/push)              │
│     │                                                        │
│     └────────────────► Kafka ◄─────────────────────────────  │
│                    (event backbone)                          │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Saga Pattern — Distributed Transactions

```
┌──────────────────────────────────────────────────────────────┐
│              SAGA PATTERN — CHOREOGRAPHY                     │
│                                                              │
│  Use case: Create Document + Notify Owner + Log Audit        │
│                                                              │
│  WITHOUT Saga (2PC) — coupling, blocking:                    │
│  ❌ Distributed transaction across 3 services = nightmare   │
│                                                              │
│  WITH Saga (Choreography) — event-driven:                   │
│                                                              │
│  pdms-service       Kafka           notification-svc         │
│     │                 │                    │                 │
│     │─ CREATE doc ──► │                    │                 │
│     │ publish         │                    │                 │
│     │ DOC_CREATED     │                    │                 │
│     │ ────────────►   │ DOC_CREATED ─────► │                 │
│     │                 │                    │─ send email     │
│     │                 │                    │  publish        │
│     │                 │          ◄──────── │  EMAIL_SENT     │
│     │                 │                    │                 │
│     │  ◄── EMAIL_SENT ─                    │                 │
│     │  update doc.notified = true          │                 │
│                                                              │
│  Compensating Transaction (Rollback):                        │
│  nếu email fails → publish DOC_CREATION_FAILED              │
│  → pdms-service lắng nghe → mark doc as error state        │
└──────────────────────────────────────────────────────────────┘
```

```go
// Saga Step definition
type SagaStep struct {
    Name        string
    Execute     func(ctx context.Context, data any) error
    Compensate  func(ctx context.Context, data any) error
}

type Saga struct {
    steps     []SagaStep
    completed []int // Track completed steps for compensation
}

func (s *Saga) Execute(ctx context.Context, data any) error {
    for i, step := range s.steps {
        if err := step.Execute(ctx, data); err != nil {
            // Compensate in reverse order
            for j := len(s.completed) - 1; j >= 0; j-- {
                completedStep := s.steps[s.completed[j]]
                if compErr := completedStep.Compensate(ctx, data); compErr != nil {
                    log.Printf("compensation failed for step %s: %v", completedStep.Name, compErr)
                }
            }
            return fmt.Errorf("saga failed at step %s: %w", step.Name, err)
        }
        s.completed = append(s.completed, i)
    }
    return nil
}

// PDMS Example: Create Document Saga
func NewCreateDocumentSaga(docSvc *DocumentService, notifSvc *NotificationService, auditSvc *AuditService) *Saga {
    return &Saga{
        steps: []SagaStep{
            {
                Name: "CreateDocument",
                Execute: func(ctx context.Context, data any) error {
                    req := data.(*CreateDocRequest)
                    doc, err := docSvc.Create(ctx, req)
                    if err != nil { return err }
                    req.DocID = doc.ID // Pass to next steps
                    return nil
                },
                Compensate: func(ctx context.Context, data any) error {
                    req := data.(*CreateDocRequest)
                    return docSvc.Delete(ctx, req.DocID) // Rollback: delete doc
                },
            },
            {
                Name: "NotifyOwner",
                Execute: func(ctx context.Context, data any) error {
                    req := data.(*CreateDocRequest)
                    return notifSvc.SendCreationNotification(ctx, req.OwnerID, req.DocID)
                },
                Compensate: func(ctx context.Context, data any) error {
                    // Can't unsend email — send cancellation email instead
                    req := data.(*CreateDocRequest)
                    return notifSvc.SendCancellationNotification(ctx, req.OwnerID, req.DocID)
                },
            },
            {
                Name: "WriteAuditLog",
                Execute: func(ctx context.Context, data any) error {
                    req := data.(*CreateDocRequest)
                    return auditSvc.Log(ctx, "DOC_CREATED", req.DocID, req.OwnerID)
                },
                Compensate: func(ctx context.Context, data any) error {
                    req := data.(*CreateDocRequest)
                    return auditSvc.Log(ctx, "DOC_CREATION_ROLLED_BACK", req.DocID, req.OwnerID)
                },
            },
        },
    }
}
```

---

## 3. Transactional Outbox Pattern

```
┌──────────────────────────────────────────────────────────────┐
│           TRANSACTIONAL OUTBOX PATTERN                       │
│                                                              │
│  Problem: DB write + Kafka publish — not atomic!             │
│  DB succeeds but Kafka fails → data inconsistency           │
│                                                              │
│  Solution: Outbox table in SAME database                     │
│                                                              │
│  Step 1: Trong cùng 1 DB transaction:                        │
│  ┌────────────────────────────────────────────────┐         │
│  │  INSERT INTO documents (...)         ← business│         │
│  │  INSERT INTO outbox (event, payload) ← outbox  │         │
│  │  COMMIT ← atomic!                             │         │
│  └────────────────────────────────────────────────┘         │
│                                                              │
│  Step 2: Outbox worker (polling / Debezium CDC):             │
│  ┌────────────────────────────────────────────────┐         │
│  │  SELECT * FROM outbox WHERE status='pending'   │         │
│  │  → Publish to Kafka                           │         │
│  │  → UPDATE outbox SET status='sent'            │         │
│  └────────────────────────────────────────────────┘         │
│                                                              │
│  → Guaranteed: nếu DB commit → event SẼ được publish        │
│  → At-least-once (idempotency at consumer)                  │
└──────────────────────────────────────────────────────────────┘
```

```go
// Outbox table model
type OutboxEvent struct {
    ID          string    `gorm:"primaryKey;type:uuid;default:gen_random_uuid()"`
    EventType   string    `gorm:"not null"`
    AggregateID string    `gorm:"not null;index"`
    Payload     []byte    `gorm:"type:jsonb"`
    Status      string    `gorm:"not null;default:'pending';index"`
    CreatedAt   time.Time
    ProcessedAt *time.Time
    RetryCount  int
}

// Service: write business entity + outbox in SAME transaction
func (s *DocumentService) Create(ctx context.Context, doc *Document) error {
    return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
        // 1. Save business entity
        if err := tx.Create(doc).Error; err != nil {
            return err
        }
        
        // 2. Write to outbox (same transaction!)
        payload, _ := json.Marshal(map[string]any{
            "doc_id":   doc.ID,
            "owner_id": doc.OwnerID,
            "title":    doc.Title,
        })
        
        outboxEvent := &OutboxEvent{
            EventType:   "DOCUMENT_CREATED",
            AggregateID: doc.ID,
            Payload:     payload,
            Status:      "pending",
        }
        
        return tx.Create(outboxEvent).Error
    })
}

// Outbox relay worker — publish pending events to Kafka
type OutboxWorker struct {
    db       *gorm.DB
    producer KafkaProducer
    interval time.Duration
}

func (w *OutboxWorker) Run(ctx context.Context) {
    ticker := time.NewTicker(w.interval)
    defer ticker.Stop()
    
    for {
        select {
        case <-ticker.C:
            w.processBatch(ctx)
        case <-ctx.Done():
            return
        }
    }
}

func (w *OutboxWorker) processBatch(ctx context.Context) {
    var events []OutboxEvent
    
    // Lock rows to prevent duplicate processing (concurrent workers)
    w.db.WithContext(ctx).
        Where("status = ? AND retry_count < ?", "pending", 3).
        Order("created_at ASC").
        Limit(100).
        Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
        Find(&events)
    
    for _, event := range events {
        if err := w.producer.Publish(ctx, event.EventType, event.Payload); err != nil {
            w.db.Model(&event).Updates(map[string]any{
                "retry_count": event.RetryCount + 1,
                "status":      gorm.Expr("CASE WHEN retry_count >= 2 THEN 'failed' ELSE 'pending' END"),
            })
            continue
        }
        
        now := time.Now()
        w.db.Model(&event).Updates(map[string]any{
            "status":       "sent",
            "processed_at": &now,
        })
    }
}
```

---

## 4. Circuit Breaker

```
┌──────────────────────────────────────────────────────────────┐
│                 CIRCUIT BREAKER STATES                       │
│                                                              │
│  CLOSED (normal):                                            │
│  Request → Service → Response                                │
│  Failure count tracked. If failures > threshold → OPEN       │
│                                                              │
│  OPEN (tripped):                                             │
│  Request → Circuit Breaker → FAIL IMMEDIATELY               │
│  No calls to unhealthy service                               │
│  After timeout → HALF-OPEN                                  │
│                                                              │
│  HALF-OPEN (testing):                                        │
│  1 probe request → Service                                   │
│  SUCCESS → CLOSED again                                      │
│  FAILURE → back to OPEN                                      │
│                                                              │
│  Benefits:                                                   │
│  → Fail fast (không waste time waiting for timeout)         │
│  → Allow service to recover                                  │
│  → Prevent cascade failure                                   │
└──────────────────────────────────────────────────────────────┘
```

```go
// go get github.com/sony/gobreaker
import "github.com/sony/gobreaker"

// Create circuit breaker per external service
func NewCircuitBreaker(name string) *gobreaker.CircuitBreaker {
    settings := gobreaker.Settings{
        Name:        name,
        MaxRequests: 3,                // HALF-OPEN: allow 3 probes
        Interval:    10 * time.Second, // CLOSED: reset failure count every 10s
        Timeout:     30 * time.Second, // OPEN: stay open for 30s before HALF-OPEN
        ReadyToTrip: func(counts gobreaker.Counts) bool {
            // Trip if: ≥5 failures AND >60% failure rate
            return counts.ConsecutiveFailures >= 5 ||
                (counts.Requests >= 10 && float64(counts.TotalFailures)/float64(counts.Requests) >= 0.6)
        },
        OnStateChange: func(name string, from, to gobreaker.State) {
            log.Printf("Circuit breaker %s: %s → %s", name, from, to)
            // Alert/metric here
        },
    }
    return gobreaker.NewCircuitBreaker(settings)
}

// Wrap service calls với circuit breaker
type IAMServiceClient struct {
    cb      *gobreaker.CircuitBreaker
    baseURL string
    http    *http.Client
}

func (c *IAMServiceClient) ValidateToken(ctx context.Context, token string) (*Claims, error) {
    result, err := c.cb.Execute(func() (interface{}, error) {
        // This is only called when circuit is CLOSED or HALF-OPEN
        req, _ := http.NewRequestWithContext(ctx, "POST", c.baseURL+"/validate", strings.NewReader(token))
        resp, err := c.http.Do(req)
        if err != nil {
            return nil, err
        }
        defer resp.Body.Close()
        
        if resp.StatusCode >= 500 {
            return nil, fmt.Errorf("IAM service error: %d", resp.StatusCode)
        }
        
        var claims Claims
        json.NewDecoder(resp.Body).Decode(&claims)
        return &claims, nil
    })
    
    if err != nil {
        if errors.Is(err, gobreaker.ErrOpenState) {
            // Circuit is OPEN — use cached/degraded response
            return c.getCachedClaims(token)
        }
        return nil, err
    }
    
    return result.(*Claims), nil
}

// Fallback khi circuit open
func (c *IAMServiceClient) getCachedClaims(token string) (*Claims, error) {
    // Try JWT local validation (doesn't need IAM service)
    return parseJWTLocally(token, c.jwtPublicKey)
}
```

---

## 5. Service Discovery

```go
// Option 1: DNS-based (Kubernetes native — recommended)
// Service name = DNS hostname trong K8s
// pdms-iam-service → resolves to ClusterIP automatically

// Không cần code đặc biệt — chỉ dùng service name:
conn, _ := grpc.NewClient("pdms-iam-service:50051", ...)

// Option 2: Consul (cho non-K8s environments)
// go get github.com/hashicorp/consul/api

func RegisterWithConsul(svcName, addr string, port int) error {
    client, _ := consul.NewClient(consul.DefaultConfig())
    
    return client.Agent().ServiceRegister(&consul.AgentServiceRegistration{
        ID:   fmt.Sprintf("%s-%s-%d", svcName, addr, port),
        Name: svcName,
        Address: addr,
        Port: port,
        Tags: []string{"pdms", "go", "v1"},
        Check: &consul.AgentServiceCheck{
            HTTP:     fmt.Sprintf("http://%s:%d/health/live", addr, port),
            Interval: "10s",
            Timeout:  "5s",
        },
    })
}
```

---

## 6. API Gateway Pattern với Go

```go
// Simple API Gateway với go-chi + reverse proxy
func NewGateway(services map[string]string) http.Handler {
    r := chi.NewRouter()
    r.Use(middleware.Logger, middleware.Recoverer)
    r.Use(RateLimitMiddleware)
    r.Use(JWTValidationMiddleware)
    
    // Route to services
    for prefix, target := range services {
        targetURL, _ := url.Parse(target)
        proxy := httputil.NewSingleHostReverseProxy(targetURL)
        
        r.Handle(prefix+"/*", http.StripPrefix(prefix, proxy))
    }
    
    return r
}

// Usage
gateway := NewGateway(map[string]string{
    "/api/v1/documents": "http://pdms-service:8080",
    "/api/v1/iam":       "http://pdms-iam-service:8080",
    "/api/v1/process":   "http://pdms-process-service:8080",
})
```

---

## 7. Pattern Summary Matrix

```
┌──────────────────────────────────────────────────────────────┐
│              WHEN TO USE WHICH PATTERN                       │
├──────────────────────┬───────────────────────────────────────┤
│  Pattern             │  Use when                            │
├──────────────────────┼───────────────────────────────────────┤
│  Saga (Choreography) │  Long-running business transactions  │
│                      │  across ≥2 services, event-driven   │
├──────────────────────┼───────────────────────────────────────┤
│  Saga (Orchestration)│  Complex workflows với branching,    │
│                      │  rollback logic phức tạp            │
├──────────────────────┼───────────────────────────────────────┤
│  Transactional Outbox│  DB write + Kafka publish atomically  │
│                      │  (LUÔN cần khi publish events!)     │
├──────────────────────┼───────────────────────────────────────┤
│  Circuit Breaker     │  Gọi external/downstream services    │
│                      │  Tránh cascade failure              │
├──────────────────────┼───────────────────────────────────────┤
│  Bulkhead            │  Isolate resource pools per caller   │
│                      │  (separate thread/goroutine pools)  │
├──────────────────────┼───────────────────────────────────────┤
│  Retry + Backoff     │  Transient failures (network blip)   │
│                      │  Kết hợp với circuit breaker         │
└──────────────────────┴───────────────────────────────────────┘
```

---

## 8. Tips & Tricks

```
💡 TIP 1: Idempotency key cho mọi state-changing operation
   POST /documents với X-Idempotency-Key: uuid
   → Store key + result → return same result nếu duplicate call
   → Safe với at-least-once delivery từ Kafka

💡 TIP 2: Outbox thay vì direct Kafka publish
   LUÔN dùng Outbox Pattern khi:
   - Publish event từ trong DB transaction
   - Cần guaranteed delivery
   Debezium CDC: đọc PostgreSQL WAL → không cần polling worker

💡 TIP 3: Circuit Breaker timeout < HTTP client timeout
   circuit breaker timeout: 30s (OPEN → HALF-OPEN)
   http.Client timeout: 5s (per request)
   → CB collect enough failures before tripping

💡 TIP 4: Saga compensating transaction phải idempotent
   Compensation có thể được gọi nhiều lần
   → Check state trước khi rollback

💡 TIP 5: Distributed tracing kết nối mọi patterns
   Mọi Saga step, Outbox relay, CB calls đều cần trace context
   → OpenTelemetry propagation qua Kafka headers, HTTP headers
```

---

## 9. Tổng kết Series — Go Zero to Hero

```
┌──────────────────────────────────────────────────────────────┐
│               GO ZERO-TO-HERO — FULL JOURNEY                 │
│                                                              │
│  Phase 1 — Foundation (Bài 1-5):                            │
│  ✅ GMP scheduler, goroutines, channels                      │
│  ✅ Error handling, defer, panic/recover                     │
│  ✅ Interfaces, generics, modules                            │
│                                                              │
│  Phase 2 — Intermediate (Bài 6-10):                         │
│  ✅ Context cancellation & propagation                       │
│  ✅ Table-driven tests, race detection                       │
│  ✅ net/http internals, GORM/PostgreSQL                      │
│                                                              │
│  Phase 3 — Frameworks (Bài 11-16):                          │
│  ✅ Gin (★75K), Fiber (fastest), Echo (balanced), Chi (clean)│
│  ✅ JWT, CORS, rate limiting, WebSocket                      │
│  ✅ Framework selection decision matrix                      │
│                                                              │
│  Phase 4 — Production (Bài 17-22):                          │
│  ✅ Kafka/Sarama consumer groups, DLQ                        │
│  ✅ gRPC với 4 streaming modes + interceptors               │
│  ✅ Viper config, Zap logging, OpenTelemetry tracing        │
│  ✅ Redis caching, distributed locks                         │
│  ✅ Docker multi-stage, K8s deployment                       │
│  ✅ Saga, Outbox, Circuit Breaker patterns                   │
│                                                              │
│  Next Steps:                                                 │
│  → Rust Zero-to-Hero series (đã có trong vault)             │
│  → Deep dive: Go profiling & performance tuning             │
│  → PDMS implementation với patterns learned here            │
└──────────────────────────────────────────────────────────────┘
```

---
*Tags: #go #microservices #saga #outbox #circuit-breaker #service-discovery #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. `[chạy]` = chạy thật trên Go 1.24.7 bằng **stdlib** (mô hình Saga y cấu trúc mã trong bài, và `net/http/httputil` thật); không tải được gobreaker/GORM/Consul nên không có `[chạy]` cho chúng. `[nguồn]` = đã đọc: pkg.go.dev `sony/gobreaker` (**v1.0.0, 30/04/2024**; trang nói bản cao nhất đã gắn tag là **v2**), PostgreSQL docs (`SELECT`), blog grpc.io về cân bằng tải. Liên quan: [[Go-Zero-To-Hero/Bai-17-Kafka-Sarama|Bài 17]], [[Go-Zero-To-Hero/Bai-18-gRPC|Bài 18]], [[Go-Zero-To-Hero/Bai-20-Redis-Caching|Bài 20]], [[Go-Zero-To-Hero/Bai-10-GORM-PostgreSQL|Bài 10]], [[Go-Zero-To-Hero/Bai-21-Docker-Deploy|Bài 21]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 `type Saga struct{ completed []int }` + `NewCreateDocumentSaga` trả **một** `*Saga` dùng lại | Theo dõi bước đã xong | **`completed` không bao giờ được reset** và nằm trong chính `Saga`. Mô hình stdlib đúng cấu trúc: chạy lần 1 thành công (`completed=[0 1]`), lần 2 hỏng ở bước `Notify` ⇒ log bù trừ in ra `Create → Notify → Create` cho dữ liệu `doc-2`: **bù trừ cả bước "Notify" chưa từng chạy cho `doc-2`** và bù trừ bước của lần chạy trước. Chạy đồng thời 8 lần trên cùng một `*Saga`: `len(completed) = 8` (mảng dùng chung, đồng thời còn là **data race** — chưa chạy `-race` riêng cho bài này). Sửa: tạo trạng thái **cục bộ** (`completed := make([]int,0,len(steps))`) trong mỗi lần `Execute`. | `[chạy]` |
| 2 | §2 đây có phải "Choreography"? | Sơ đồ: sự kiện qua Kafka | Mã `Saga.Execute` là **orchestrator trong cùng một tiến trình, gọi đồng bộ** từng dịch vụ — không phải choreography (không có sự kiện nào). Nếu tiến trình chết giữa chừng, **không có trạng thái bền** để tiếp tục/bù trừ (suy ra từ mã). Saga thật cần lưu trạng thái (bảng/Camunda — xem bài workflow trong PDMS) và bước idempotent (Tip 4). | `[mô hình]` |
| 3 | §2 vòng bù trừ | Lỗi bù trừ chỉ `log.Printf` | Bù trừ lỗi bị **nuốt**: không retry, không đưa vào hàng chờ thủ công ⇒ dữ liệu bất nhất âm thầm. Ngoài ra bước **bị lỗi** không được bù trừ dù có thể đã áp dụng một phần (cần ngữ nghĩa "hoàn tác nửa chừng" riêng). "Gửi email huỷ" (bù trừ của `NotifyOwner`) là một tác dụng phụ **mới**, không phải hoàn tác. | `[mô hình]` |
| 4 | §3 `processBatch`: `Clauses(clause.Locking{… "SKIP LOCKED"}).Find(&events)` | Khoá hàng để nhiều worker không xử lý trùng | `Find` được gọi **ngoài giao dịch** ⇒ mỗi câu lệnh tự commit, khoá hàng `FOR UPDATE` **được nhả ngay khi câu lệnh kết thúc** (mô hình auto-commit; thời gian giữ khoá row-level **không nêu trên trang `SELECT` đã đọc** — trang chỉ trích dẫn rằng `SKIP LOCKED` dùng cho "queue-like table" với nhiều consumer). Bọc cả **SELECT … FOR UPDATE SKIP LOCKED → publish → UPDATE** trong **một transaction**, nếu không hai worker vẫn lấy trùng một sự kiện. | `[nguồn]` `[mô hình]` |
| 5 | §3 `Publish` thành công rồi `UPDATE sent` lỗi | "Guaranteed" | Nếu publish xong mà cập nhật `sent` thất bại (hoặc tiến trình chết) ⇒ sự kiện **gửi lại** (**at-least-once** — bài đã nói) ⇒ consumer **phải idempotent** (Bài 17 Tip 4). Bảng `outbox` **không có dọn dẹp** (xoá/lưu trữ bản ghi `sent`) ⇒ phình mãi; chỉ số `status` trên bảng lớn cũng nặng. | `[mô hình]` |
| 6 | §3 `w.producer.Publish(ctx, event.EventType, event.Payload)` | Không truyền khoá | Không có `AggregateID` làm khoá phân vùng ⇒ **mất thứ tự theo tài liệu** (Bài 17 Tip 1: key = doc id). Nên truyền `event.AggregateID`. | `[mô hình]` |
| 7 | §3 `Payload []byte` với `type:jsonb` | Model | Việc GORM/pgx ghi `[]byte` vào cột `jsonb` có thành công hay không (có thể bị coi là `bytea`) **chưa chạy**; cách an toàn: kiểu `datatypes.JSON`/`json.RawMessage` hoặc `string`. | `[chưa chạy]` |
| 8 | §4 `ReadyToTrip` comment "≥5 failures AND >60% failure rate" | Comment | Mã dùng **`||`**, không phải `AND`: trip nếu `ConsecutiveFailures >= 5` **hoặc** (≥10 request và tỉ lệ lỗi ≥ 0,6). Comment sai ("AND", ">60%" vs mã `>=0.6`). Docs: `ReadyToTrip` được gọi **khi một request ở trạng thái CLOSED thất bại**; mặc định "nhiều hơn 5 lỗi liên tiếp". | `[nguồn]` |
| 9 | §4 `MaxRequests: 3` và sơ đồ "1 probe request" | Mâu thuẫn | Docs gobreaker: `MaxRequests` giới hạn số request qua được khi **half-open**; `0` ⇒ chỉ 1. Mã đặt 3, sơ đồ nói 1. Khi vượt giới hạn trả **`ErrTooManyRequests`**; mã bài chỉ xử lý `ErrOpenState` ⇒ nên xử lý cả hai. `Interval: 10s`: đếm lại ở trạng thái closed; `Timeout: 30s`: thời gian giữ open (docs: nếu ≤0 mặc định **60 s**). | `[nguồn]` |
| 10 | §4 `resp.StatusCode >= 500` mới tính lỗi | Chỉ lỗi 5xx | Theo docs: mặc định mọi `err != nil` là lỗi, nên **4xx được coi là thành công** (đúng ý), nhưng `http.Client` timeout trả `err` ⇒ vẫn tính lỗi (hợp lý). Khi circuit OPEN, bài **đổi sang xác thực JWT cục bộ** — đó là **hạ cấp bảo mật** (bỏ qua thu hồi token do IAM kiểm) nếu IAM là nguồn sự thật; cần chủ động chấp nhận rủi ro và ghi lại. Gói v1.0.0 (04/2024); có v2 (chưa đọc API). | `[nguồn]` `[mô hình]` |
| 11 | §8 Tip 3 "CB timeout < HTTP client timeout" | Tiêu đề vs số | Tiêu đề nói CB timeout **nhỏ hơn** HTTP timeout nhưng ví dụ ghi CB 30 s, HTTP 5 s (CB lớn hơn) — mâu thuẫn nội tại. Hai tham số khác bản chất: HTTP timeout = chờ **một** request; CB `Timeout` = **thời gian giữ mạch mở**. Không cần so sánh nhỏ/lớn. | `[mô hình]` |
| 12 | §5 `grpc.NewClient("pdms-iam-service:50051", …)` "Option 1 recommended" | Chỉ dùng tên dịch vụ | Blog grpc.io: cân bằng tải L3/L4 hoạt động ở **mức kết nối**; gRPC dồn nhiều request lên **một kết nối HTTP/2 lâu dài** ⇒ phân phối lệch về một backend (suy luận từ trang, trang không nhắc ClusterIP). Với Service `ClusterIP`, nên dùng **headless Service + resolver `dns:///` + round_robin** hoặc service mesh/LB L7 — **chưa chạy trong cụm**. `NewClient` dùng resolver `dns` mặc định (Bài 18). | `[nguồn]` `[chưa chạy]` |
| 13 | §5 Consul `RegisterWithConsul` | Đăng ký | Bỏ qua lỗi `consul.NewClient`, không **deregister khi tắt**, `ID` ghép từ addr — khi pod đổi IP vẫn tồn tại bản ghi cũ. Chưa chạy Consul. | `[mô hình]` `[chưa chạy]` |
| 14 | §6 `httputil.NewSingleHostReverseProxy` + `StripPrefix` | Cổng API đơn giản | Đã chạy với backend `httptest`: (a) **`Host` không bị đổi** — backend thấy `Host=127.0.0.1:40415` **trùng host của gateway**, không phải của backend (đúng hành vi docs: Director không đặt Host); (b) client gửi `X-Forwarded-For: 6.6.6.6` ⇒ backend nhận **`"6.6.6.6, 127.0.0.1"`** (giá trị giả của client **được giữ lại** và nối thêm). Dùng `ReverseProxy{Rewrite: func(pr){ pr.SetURL(u); pr.SetXForwarded() }}` (Go 1.20+): backend nhận `Host` của backend và `X-Forwarded-For: "127.0.0.1"` — **giá trị giả bị loại**. `StripPrefix` cho đường dẫn `/42` hoạt động. | `[chạy]` |
| 15 | §6 chi `r.Handle(prefix+"/*", …)` | Định tuyến | Cách `chi` khớp `/api/v1/documents` (không có dấu `/` cuối) với mẫu `…/*` **chưa kiểm** (không tải chi). Thứ tự `range map` ngẫu nhiên — vô hại ở đây. `url.Parse` bỏ qua lỗi. | `[chưa chạy]` |
| 16 | §7/§8 Tip 1 idempotency | `X-Idempotency-Key` | Nên lưu `(key, hash(request), kết quả)` và **từ chối cùng key với nội dung khác**; TTL cho bảng khoá. Nguyên tắc chung (không có nguồn đọc trong lượt này). | `[mô hình]` |
| 17 | §9 Tổng kết "Phase 1 — Bài 1-5…", "Gin ★75K" | Mô tả series | Đã **lỗi thời**: series hiện có 44 bài (xem [[Go-Zero-To-Hero/Curriculum-Full|Curriculum-Full]] sau khi đồng bộ), Gin ghi **89,8k** sao (Bài 11); ánh xạ "Bài 1-5 = GMP scheduler" không còn khớp (Bài 36 mới là GMP). | `[nguồn]` |

### Mẫu dùng ngay

```go
// Saga: trạng thái cục bộ cho mỗi lần chạy (mô hình stdlib đã kiểm)
func (s *Saga) Execute(ctx context.Context, data any) error {
    var done []int
    for i, st := range s.steps {
        if err := st.Execute(ctx, data); err != nil {
            for j := len(done) - 1; j >= 0; j-- {
                if cerr := s.steps[done[j]].Compensate(ctx, data); cerr != nil {
                    // KHÔNG nuốt: ghi vào hàng chờ xử lý tay/outbox
                }
            }
            return fmt.Errorf("saga %s: %w", st.Name, err)
        }
        done = append(done, i)
    }
    return nil
}

// Reverse proxy: Host và X-Forwarded-For an toàn (chạy được, stdlib)
p := &httputil.ReverseProxy{Rewrite: func(pr *httputil.ProxyRequest) {
    pr.SetURL(target); pr.SetXForwarded()
}}
```

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| `completed` nằm trong struct dùng chung | bù trừ nhầm, race | trạng thái cục bộ |
| `FOR UPDATE SKIP LOCKED` ngoài transaction | nhiều worker lấy trùng | bọc trong một transaction |
| Outbox không khoá phân vùng | mất thứ tự | key = aggregate id |
| Chỉ xử lý `ErrOpenState` | `ErrTooManyRequests` rơi vào lỗi chung | xử lý cả hai |
| `NewSingleHostReverseProxy` ở cổng vào | Host sai, XFF giả được giữ | `Rewrite` + `SetXForwarded` |
| Fallback JWT cục bộ khi IAM sập | bỏ qua thu hồi token | quyết định có chủ đích |
| `ClusterIP` + gRPC | tải lệch một pod | headless + `dns:///` |

### Lab & tự kiểm tra
1. Chạy lại mô hình Saga, sửa `completed` thành cục bộ, và chạy `go test -race` với 100 goroutine.
2. Tự viết bảng test cho gateway: có/không `X-Forwarded-For` giả, với `Director` và `Rewrite`.
3. [ ] Vì sao `SKIP LOCKED` ngoài transaction vô nghĩa? [ ] `ReadyToTrip` trong bài dùng `&&` hay `||`? [ ] Vì sao gRPC qua `ClusterIP` lệch tải?
