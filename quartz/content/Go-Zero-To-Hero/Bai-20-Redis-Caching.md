---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 20: Redis Caching & Distributed Locks

> **Mục tiêu:** Implement caching patterns, pub/sub, và distributed locks với go-redis trong Go.

---

## 1. Setup go-redis

```go
// go get github.com/redis/go-redis/v9

import "github.com/redis/go-redis/v9"

func NewRedisClient(cfg RedisConfig) (*redis.Client, error) {
    rdb := redis.NewClient(&redis.Options{
        Addr:         fmt.Sprintf("%s:%d", cfg.Host, cfg.Port),
        Password:     cfg.Password,
        DB:           cfg.DB,
        
        // Connection pool
        PoolSize:     10,
        MinIdleConns: 5,
        PoolTimeout:  30 * time.Second,
        
        // Timeouts
        DialTimeout:  5 * time.Second,
        ReadTimeout:  3 * time.Second,
        WriteTimeout: 3 * time.Second,
    })
    
    // Test connection
    ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
    defer cancel()
    
    if err := rdb.Ping(ctx).Err(); err != nil {
        return nil, fmt.Errorf("redis ping: %w", err)
    }
    
    return rdb, nil
}
```

---

## 2. Cache-Aside Pattern

```
┌──────────────────────────────────────────────────────────────┐
│                  CACHE-ASIDE PATTERN                         │
│                                                              │
│  GET /documents/:id                                          │
│  │                                                           │
│  ├── Check Redis cache                                       │
│  │   ├── HIT  → Return cached value (fast path ~0.1ms)      │
│  │   └── MISS → Continue                                    │
│  │               │                                           │
│  │               ├── Query PostgreSQL (~5-20ms)              │
│  │               ├── Store in Redis with TTL                 │
│  │               └── Return result                           │
│                                                              │
│  Cache Invalidation:                                         │
│  PUT /documents/:id                                          │
│  ├── Update PostgreSQL                                       │
│  └── Delete Redis key → Next GET will re-populate           │
└──────────────────────────────────────────────────────────────┘
```

```go
type DocumentCache struct {
    rdb    *redis.Client
    repo   DocumentRepository
    ttl    time.Duration
}

const docKeyPrefix = "doc:v1:"

func docKey(id string) string {
    return docKeyPrefix + id
}

func (c *DocumentCache) GetDocument(ctx context.Context, id string) (*Document, error) {
    key := docKey(id)
    
    // Try cache first
    data, err := c.rdb.Get(ctx, key).Bytes()
    if err == nil {
        // Cache HIT
        var doc Document
        if err := json.Unmarshal(data, &doc); err == nil {
            return &doc, nil
        }
    }
    
    if !errors.Is(err, redis.Nil) {
        // Redis error (không phải cache miss) — log but continue
        log.Printf("redis get error: %v", err)
    }
    
    // Cache MISS — query database
    doc, err := c.repo.FindByID(ctx, id)
    if err != nil {
        return nil, err
    }
    
    // Populate cache
    data, _ = json.Marshal(doc)
    c.rdb.Set(ctx, key, data, c.ttl) // Fire-and-forget, ignore error
    
    return doc, nil
}

func (c *DocumentCache) InvalidateDocument(ctx context.Context, id string) {
    c.rdb.Del(ctx, docKey(id))
}

// Cache stampede prevention — setnx pattern
func (c *DocumentCache) GetDocumentSafe(ctx context.Context, id string) (*Document, error) {
    key := docKey(id)
    lockKey := "lock:" + key
    
    // Try cache
    if data, err := c.rdb.Get(ctx, key).Bytes(); err == nil {
        var doc Document
        json.Unmarshal(data, &doc)
        return &doc, nil
    }
    
    // Acquire lock — only one goroutine fetches from DB
    locked, err := c.rdb.SetNX(ctx, lockKey, "1", 10*time.Second).Result()
    if err != nil || !locked {
        // Another goroutine is fetching — wait and retry
        time.Sleep(100 * time.Millisecond)
        return c.GetDocumentSafe(ctx, id)
    }
    defer c.rdb.Del(ctx, lockKey)
    
    // Fetch and cache
    doc, err := c.repo.FindByID(ctx, id)
    if err != nil {
        return nil, err
    }
    data, _ := json.Marshal(doc)
    c.rdb.Set(ctx, key, data, c.ttl)
    return doc, nil
}
```

---

## 3. Distributed Lock (Redlock)

```
┌──────────────────────────────────────────────────────────────┐
│              DISTRIBUTED LOCK USE CASE                       │
│                                                              │
│  Problem: 2 PDMS instances muốn cùng generate warehouse code │
│                                                              │
│  Instance A                    Instance B                    │
│  │ acquire lock "wh:code"      │                            │
│  │ ← OK (got lock)             │ acquire lock "wh:code"     │
│  │                             │ ← FAIL (lock held by A)    │
│  │ generate code = "WH-0001"   │ → wait or fail             │
│  │ save to DB                  │                            │
│  │ release lock ──────────────►│ acquire lock               │
│  │                             │ ← OK (got lock)            │
│  │                             │ generate code = "WH-0002"  │
└──────────────────────────────────────────────────────────────┘
```

```go
// go get github.com/bsm/redislock

import "github.com/bsm/redislock"

type DistributedLocker struct {
    locker *redislock.Client
}

func NewDistributedLocker(rdb *redis.Client) *DistributedLocker {
    return &DistributedLocker{locker: redislock.New(rdb)}
}

func (l *DistributedLocker) WithLock(ctx context.Context, key string, ttl time.Duration, fn func() error) error {
    lock, err := l.locker.Obtain(ctx, key, ttl, &redislock.Options{
        RetryStrategy: redislock.LimitRetry(redislock.LinearBackoff(100*time.Millisecond), 5),
    })
    if err != nil {
        if errors.Is(err, redislock.ErrNotObtained) {
            return fmt.Errorf("lock contention on %s: %w", key, err)
        }
        return fmt.Errorf("obtain lock: %w", err)
    }
    defer lock.Release(ctx)
    
    return fn()
}

// Usage — generate warehouse code
func (s *WarehouseService) GenerateCode(ctx context.Context, warehouseID string) (string, error) {
    var code string
    
    err := s.locker.WithLock(ctx, "lock:wh:code:"+warehouseID, 30*time.Second, func() error {
        // Critical section — only one goroutine executes
        next, err := s.repo.IncrementCounter(ctx, warehouseID)
        if err != nil {
            return err
        }
        code = fmt.Sprintf("WH-%05d", next)
        return s.repo.SaveCode(ctx, warehouseID, code)
    })
    
    return code, err
}
```

---

## 4. Pub/Sub

```go
// Publisher
func (p *EventPublisher) PublishDocumentEvent(ctx context.Context, event DocumentEvent) error {
    data, _ := json.Marshal(event)
    return p.rdb.Publish(ctx, "pdms:document:events", data).Err()
}

// Subscriber — real-time notifications
func (s *NotificationService) Subscribe(ctx context.Context) {
    pubsub := s.rdb.Subscribe(ctx, "pdms:document:events")
    defer pubsub.Close()
    
    ch := pubsub.Channel()
    
    for {
        select {
        case msg := <-ch:
            var event DocumentEvent
            if err := json.Unmarshal([]byte(msg.Payload), &event); err != nil {
                continue
            }
            s.processEvent(ctx, event)
            
        case <-ctx.Done():
            return
        }
    }
}
```

---

## 5. Caching Patterns Summary

```
┌──────────────────────────────────────────────────────────────┐
│                  REDIS KEY NAMING CONVENTION                  │
│                                                              │
│  {service}:{entity}:{id}:{version}                          │
│  pdms:doc:abc123:v1           → Document by ID              │
│  pdms:user:usr123:docs:v1     → User's document list        │
│  pdms:search:hash(query):v1   → Search results              │
│                                                              │
│  Lock keys:                                                  │
│  lock:pdms:wh-code:wh001      → Warehouse code lock         │
│  lock:pdms:doc:abc123         → Document mutation lock       │
│                                                              │
│  TTL strategy:                                               │
│  Hot data (user profile)    → 5 minutes                     │
│  Warm data (document)       → 15 minutes                    │
│  Cold data (search results) → 1 minute                      │
│  Session                    → 24 hours                      │
└──────────────────────────────────────────────────────────────┘
```

---

## 6. Tips & Tricks

```
💡 TIP 1: Versioned cache keys
   "doc:v1:abc123" → khi schema thay đổi, bump lên v2
   → Không cần flush all cache khi deploy

💡 TIP 2: Cache null values
   Nếu query DB trả về nil → cache "null" với short TTL (1min)
   → Tránh DB hits cho non-existent keys (cache penetration)

💡 TIP 3: Local in-process cache + Redis (two-tier)
   ristretto/freecache cho L1 (nanosecond)
   Redis cho L2 (microsecond)
   → Best for read-heavy, rarely-changing data

💡 TIP 4: Pipeline multiple Redis commands
   pipe := rdb.Pipeline()
   pipe.Get(ctx, key1)
   pipe.Get(ctx, key2)
   pipe.Exec(ctx)  // 1 round trip thay vì 2

💡 TIP 5: Monitor cache hit rate
   Thêm metrics: cache_hit_total, cache_miss_total
   Nếu hit rate < 80% → TTL quá ngắn hoặc key space quá lớn
```

---

## 7. Tổng kết Bài 20

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Cache-aside: read from cache, write-through DB  │
│  ✅ redis.Nil distinguish "miss" vs "error"         │
│  ✅ SetNX + lock để tránh cache stampede            │
│  ✅ redislock cho distributed lock với retry         │
│  ✅ Versioned keys → zero-downtime schema migration │
│  ✅ Cache null để tránh cache penetration           │
│  ✅ Pipeline để batch multiple commands              │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-21-Docker-Deploy|Bài 21: Docker & Deployment]]

---
*Tags: #go #redis #caching #distributed-lock #pub-sub #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. **Không có Redis và không tải được go-redis/redislock** ⇒ các `[chạy]` dưới đây chạy trên **mô hình stdlib** (một kho key-value giả có `SetNX`+TTL và `Del` không điều kiện, đúng cấu trúc mã trong bài), chỉ chứng minh *logic của mã bài*, không chứng minh hành vi Redis. `[nguồn]` = đã đọc: redis.io (Distributed Locks), README `bsm/redislock`, `options.go` của go-redis (nhánh `master`). Liên quan: [[Go-Zero-To-Hero/Bai-41-Timers-Tickers-Atomic-Stateful-Goroutines|Bài 41]], [[Go-Zero-To-Hero/Bai-22-Microservices-Patterns|Bài 22]], [[Go-Zero-To-Hero/Bai-12-Gin-Advanced|Bài 12]] (rate limit N bản sao), [[Go-Zero-To-Hero/Bai-17-Kafka-Sarama|Bài 17]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 `GetDocument`: nhánh `err == nil` mà `Unmarshal` lỗi | Rơi xuống kiểm `!errors.Is(err, redis.Nil)` | Khi `Get` thành công (`err == nil`) nhưng `Unmarshal` lỗi (cache hỏng), `errors.Is(nil, redis.Nil)` là **`false`** ⇒ chương trình in `redis get error: <nil>` (đã chạy mô hình: `errors.Is(nil, Nil) = false`, log ra `<nil>`). Cache hỏng **không bị xoá**, mỗi request lại miss + ghi đè. Tách rõ ba nhánh: hit hợp lệ / miss (`redis.Nil`) / lỗi Redis hoặc dữ liệu hỏng (xoá key + log). | `[chạy]` (mô hình) |
| 2 | §2 `GetDocumentSafe`: `defer c.rdb.Del(ctx, lockKey)` | Giải phóng khoá | **Del không kiểm chủ sở hữu.** redis.io: "Using just DEL is not safe as a client may remove another client's lock"; cần giá trị ngẫu nhiên duy nhất và script Lua (hoặc `DELEX … IFEQ` từ Redis 8.4+). Mô hình: A giữ khoá TTL 50 ms nhưng làm 150 ms; B lấy khoá sau khi hết hạn; `defer Del` của A xoá khoá của B, C lấy tiếp ⇒ **3 goroutine cùng ở vùng găng** (`max = 3`). Mã bài cũng dùng giá trị khoá cố định `"1"`, không có token. | `[chạy]` (mô hình) `[nguồn]` |
| 3 | §2 `GetDocumentSafe`: `time.Sleep(100ms)` + gọi đệ quy | Chờ rồi thử lại | Đệ quy **không giới hạn**, không tôn trọng `ctx` (client huỷ vẫn ngủ), và nếu Redis lỗi (`err != nil`) nó cũng vào nhánh "chờ" ⇒ khi Redis sập, mọi request **quay vô hạn** thay vì rơi về DB. Dùng vòng lặp có `select` trên `ctx.Done()`, giới hạn số lần, rồi rơi về DB. Phương án khác: `singleflight` trong tiến trình (stdlib mở rộng `x/sync`, chưa kiểm trong lượt này). | `[mô hình]` |
| 4 | §3 tiêu đề "Distributed Lock (Redlock)" | `bsm/redislock` | README `redislock` chỉ cho thấy ví dụ với **một** Redis (`127.0.0.1:6379`), không nhắc Redlock. redis.io mô tả Redlock là thuật toán **N=5 master độc lập, đa số ≥ 3**. Một Redis đơn (hoặc primary-replica) **không phải Redlock**: khi failover có thể mất khoá. Chưa xác nhận `Release` của `redislock` có kiểm token (README không nêu). | `[nguồn]` |
| 5 | §3 `WithLock`: TTL 30 s, fn có thể lâu hơn | Vùng găng | redis.io: sau thời gian hiệu lực, client khác có thể lấy khoá; "nên dùng **fencing token**", và Redis "**không dùng đồng hồ đơn điệu** cho TTL" ⇒ dịch giờ có thể khiến hai tiến trình cùng giữ khoá. Mã bài không có `Refresh`, không có fencing, và `defer lock.Release(ctx)` dùng `ctx` có thể đã bị huỷ (nên dùng context mới có timeout cho bước release). Ngoài ra `fmt.Errorf("lock contention… %w")` ổn. | `[nguồn]` `[mô hình]` |
| 6 | §3 ví dụ sinh mã kho `WH-%05d` | Dùng khoá phân tán để tăng bộ đếm | Nếu bộ đếm nằm trong **PostgreSQL**, cách đúng/đơn giản hơn là một câu `UPDATE … SET n = n + 1 … RETURNING` trong giao dịch (hoặc sequence) — không cần khoá Redis và không mất mutual exclusion khi khoá hết hạn (suy ra từ cách DB serialise ghi; chưa chạy PostgreSQL ở đây). | `[mô hình]` |
| 7 | §4 Pub/Sub `case msg := <-ch:` | Vòng nhận | Khi `pubsub.Close()` hoặc kênh bị đóng, `<-ch` trả **`nil`** (giá trị 0 của con trỏ) vô hạn ⇒ `msg.Payload` **panic nil dereference**. Đã chạy mô hình: `recovered: runtime error: invalid memory address or nil pointer dereference`. Dùng `msg, ok := <-ch; if !ok { return }`. Hơn nữa Redis Pub/Sub **không lưu** — người nghe offline mất tin (at-most-once, hiểu biết chung về Pub/Sub, chưa đọc tài liệu Redis trong lượt này); với sự kiện quan trọng dùng Kafka (Bài 17) hoặc Streams. | `[chạy]` (mô hình) `[chưa chạy]` |
| 8 | §1 `redis.Options` | `PoolSize: 10`, `ReadTimeout 3s`… | Mã `options.go` hiện tại: **`PoolSize` mặc định = `10 × GOMAXPROCS`**; **`ReadTimeout`/`WriteTimeout` mặc định 5 s** (bài đặt 3 s ⇒ chủ ý chặt hơn); `DialTimeout` 5 s; `PoolTimeout` mặc định = ReadTimeout + 1 s (hoặc 30 s nếu không dương) — bài đặt 30 s; `MinIdleConns` mặc định 0; **Protocol mặc định 3 (RESP3)**. Đặt `PoolSize: 10` cho dịch vụ nhiều goroutine có thể nghẽn; hãy đo thay vì đoán. | `[nguồn]` |
| 9 | §2 `Set(...)` bỏ qua lỗi, `InvalidateDocument` bỏ qua `Del` | "Fire-and-forget" | Bỏ qua lỗi `Del` khiến **cache cũ tồn tại tới hết TTL**. Cache-aside còn có đua kinh điển: A đọc DB (giá trị cũ) → B cập nhật DB và `Del` → A `Set` giá trị cũ vào cache ⇒ stale tới TTL (suy ra từ trình tự, chưa tái hiện với Redis). Cách giảm: TTL ngắn, `Del` hai lần (delayed double delete), hoặc version/etag. | `[mô hình]` |
| 10 | §2 `GetDocument` trả `doc` kể cả lỗi Redis | Bỏ qua sự cố cache | Hợp lý (cache là tối ưu). Nhưng khi Redis chết, **mọi request đổ vào DB** — rủi ro "cache avalanche"; cần timeout ngắn (đã có `ReadTimeout`) và giới hạn truy vấn DB. | `[mô hình]` |
| 11 | §5 quy ước khoá | `doc:v1:` (§2) vs `pdms:doc:abc:v1` (§5) | Hai quy ước **mâu thuẫn trong cùng bài**. Chọn một (ví dụ `{service}:{entity}:v{n}:{id}`) và ghi vào một hàm duy nhất. | `[mô hình]` |
| 12 | Tip 2 "cache null 1 phút" | Chống cache penetration | Hợp lý; lưu ý phải phân biệt "null đã cache" và "cache miss" khi `json.Unmarshal("null")` ⇒ `doc` rỗng. Cần giá trị đánh dấu riêng (sentinel). | `[mô hình]` |
| 13 | §1 "hit ~0,1 ms, DB 5–20 ms", Tip 5 "<80% là xấu" | Con số | **Không nguồn, không đo.** Độ trễ phụ thuộc mạng/cấu hình; ngưỡng hit rate phải đặt theo chi phí miss của bạn. | `[chưa chạy]` |
| 14 | §6 Tip 4 `pipe.Exec` | "1 round trip" | Đúng về nguyên tắc pipeline; nhớ **kiểm lỗi từng lệnh** (một lệnh lỗi không làm `Exec` thất bại toàn bộ cách nào — hành vi chính xác của go-redis chưa kiểm). | `[chưa chạy]` |

### Mẫu dùng ngay (chưa chạy với Redis)

```go
// Khoá có chủ sở hữu: SET key token NX PX ttl; giải phóng bằng Lua kiểm token
const release = `if redis.call("get",KEYS[1])==ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end`
token := uuid.NewString()
ok, _ := rdb.SetNX(ctx, key, token, ttl).Result()
// ...
rdb.Eval(ctx, release, []string{key}, token) // dùng ctx riêng có timeout

// Vòng nhận Pub/Sub an toàn
for {
    select {
    case msg, ok := <-ch:
        if !ok { return }
        handle(msg.Payload)
    case <-ctx.Done():
        return
    }
}
```
Script Lua lấy nguyên văn từ trang redis.io đã đọc; **chưa chạy với go-redis**.

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| `DEL` khoá không kiểm token | xoá khoá người khác | Lua/`DELEX IFEQ` |
| Vùng găng dài hơn TTL | hai bên cùng chạy | `Refresh`/fencing/đổi thiết kế |
| `<-ch` không kiểm `ok` | panic nil | `msg, ok :=` |
| Đệ quy chờ khoá không ctx | quay vô hạn khi Redis sập | vòng lặp có ctx + giới hạn |
| Khoá phân tán cho bộ đếm DB | thừa và kém an toàn | `UPDATE … RETURNING` |
| Hai quy ước tên khoá | khó vận hành | một hàm tạo khoá |

### Lab & tự kiểm tra
1. Chạy lại mô hình (kho giả + TTL) và sửa bằng token: chứng minh `max` về 1 nhưng vẫn **mất mutual exclusion** nếu fn lâu hơn TTL (cần fencing).
2. Dựng Redis bằng Docker (ngoài phạm vi môi trường này) và tái hiện stale-cache race.
3. [ ] Vì sao `DEL` trần nguy hiểm? [ ] Redlock khác khoá một Redis ở điểm nào? [ ] Vì sao `<-ch` có thể panic?
