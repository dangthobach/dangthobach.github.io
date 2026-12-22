---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 3: Goroutines & Channels — Go Concurrency Model

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). Mọi `[chạy]`/`[đo]` dưới đây là Go **1.24.7**, 2 vCPU, chạy 1 lần. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn sẽ: viết được worker pool và fan-out/fan-in **không rò goroutine**, biết khi nào dùng channel và khi nào dùng mutex/atomic, đọc được báo cáo `-race`, và nhận ra deadlock. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-1-Go-Mindset|Bài 1]], [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Bài 2]].

**Trực giác một câu:** *"Đừng giao tiếp bằng cách chia sẻ bộ nhớ; hãy chia sẻ bộ nhớ bằng cách giao tiếp"* — channel chuyển **quyền sở hữu** dữ liệu từ goroutine này sang goroutine khác; mutex/atomic bảo vệ dữ liệu **mà nhiều goroutine cùng chạm**.

```mermaid
flowchart TD
  Q{Bạn đang làm gì?}
  Q -- chuyển dữ liệu / tín hiệu giữa goroutine --> CH[channel]
  Q -- bảo vệ 1 biến/struct dùng chung --> M{Chỉ là 1 số đếm / cờ?}
  M -- đúng --> AT[atomic.Int64 / atomic.Bool]
  M -- không --> MU[sync.Mutex / RWMutex]
  Q -- chờ N goroutine xong --> WG[sync.WaitGroup]
  Q -- hủy / timeout --> CTX[context.Context]
```

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §5.2 "Classic bug — thường in ra 5,5,5,5,5" | Closure bắt biến vòng lặp | **Đã lỗi thời từ Go 1.22** (module khai báo `go ≥ 1.22`): mỗi vòng `for` có biến `i` riêng. Chạy `for i:=0;i<5;i++{ go func(){ use(i) }() }` ghi được `[4 0 1 2 3]` — đủ 5 giá trị khác nhau, thứ tự không cố định. Hành vi cũ (`5,5,5…`) chỉ còn khi `go.mod` ghi `go < 1.22`. Truyền `i` làm tham số vẫn đúng, chỉ không còn bắt buộc. | `[chạy]` |
| 2 | §1 "preempted (every 10ms)" | Trích dẫn thời gian | Đúng bậc độ lớn: từ Go 1.14 runtime có **preemption bất đồng bộ** (tín hiệu) — vòng lặp `for !stop.Load(){}` với `GOMAXPROCS(1)` vẫn kết thúc (≈40 ms khi goroutine khác hẹn dừng sau 20 ms). Thời lượng slice cụ thể là chi tiết cài đặt, đừng dựa vào. | `[chạy]` (kết quả) · `[mô hình]` (10 ms) |
| 3 | §1 `GOMAXPROCS = số CPU cores (default)` | Mặc định | Từ **Go 1.25**, trên Linux mặc định theo **giới hạn CPU cgroup** (container) nếu có, và được cập nhật định kỳ; `runtime.GOMAXPROCS(n)` hoặc biến môi trường vẫn ghi đè. | `[nguồn]` go.dev/doc/go1.25 |
| 4 | §4.3 `case result := <-doWork():` | Ví dụ context | `doWork()` được **gọi ngay khi vào `select`** (biểu thức channel được tính trước) — nếu `doWork()` chạy đồng bộ thì `select` bị chặn trước khi kịp nhìn `ctx.Done()`. Mẫu đúng: `resCh := make(chan R,1); go func(){ resCh <- doWork() }()` rồi `select` trên `resCh` và `ctx.Done()`. Dùng channel có buffer 1 để goroutine không rò khi ctx hết hạn. | `[mô hình]` (lỗi thiết kế, suy ra từ spec) |
| 5 | §4.2 Worker pool | `Pool` không có cách dừng | Thiếu `Close()` + đợi worker. Đã chạy bản có `close(jobs)` + `WaitGroup`: 100 job chạy xong đủ (`cnt=100`). Thiếu bước này, worker rò goroutine. Nên có thêm `Submit` chống panic gửi vào channel đã đóng. | `[chạy]` |
| 6 | §5.1 Goroutine leak | "block vĩnh viễn" | Đo: gọi `leak()` 1000 lần → **+1000 goroutine** còn sống sau 50 ms. Bản `noLeak(ctx)`: 1000 goroutine còn sống **trước** `cancel()`, **0** sau `cancel()`. Lưu ý: bản `noLeak` chỉ thoát khi ctx bị hủy — tự nó không "chữa" rò nếu không ai gọi `cancel`. | `[chạy]` |
| 7 | §5.3 Deadlock `ch <- 1` trong main | "block! không ai nhận" | Đúng; runtime in `fatal error: all goroutines are asleep - deadlock!` kèm `goroutine 1 [chan send]`. **Chỉ phát hiện khi *tất cả* goroutine đều ngủ**; nếu còn một goroutine nền nào chạy (HTTP server, ticker) thì deadlock cục bộ **không bị báo**, chương trình treo âm thầm. | `[chạy]` |
| 8 | §6 Race detector | Mô tả output | Đã chạy `go test -race` trên 4 goroutine cùng ghi map: báo `WARNING: DATA RACE` với `Read at … by goroutine 8` / `Previous write at … by goroutine 10` và stack. Lưu ý: map có thể còn **`fatal error: concurrent map writes`** ngay cả khi không bật `-race`. `-race` làm chậm khoảng 2–20× và tốn bộ nhớ hơn (theo tài liệu), nên chỉ dùng ở test/CI. | `[chạy]` · `[nguồn]` |
| 9 | §4.4 Mutex vs channel | Khuyên dùng | Đã đo đếm 8 goroutine × 5.000.000 lần `+1` (2 vCPU): **không đồng bộ → mất cập nhật** (ra 20,2–24,4 triệu thay vì 40 triệu, 5 lần chạy); `atomic.Int64`: 40.000.000 đúng, **892 ms**; `sync.Mutex`: đúng, **5,29 s** (≈6×). Với bộ đếm đơn giản dùng atomic. Cẩn thận: một lần thử với 8×100.000 lặp **trùng hợp ra đúng 800.000** dù không đồng bộ — "chạy ra đúng" **không chứng minh** không có race (`-race` báo 2 cảnh báo ở chương trình thử). | `[đo]` `[chạy]` |
| 10 | §2 Channel cost | Không nêu chi phí | 1.000.000 lần chuyển giá trị: **unbuffered ≈ 161 ns/op**, **buffered(1024) ≈ 59 ns/op** (2 vCPU, 1 lần). Channel không "miễn phí": đừng gửi từng phần tử nhỏ qua channel trong vòng nóng; gom theo lô. | `[đo]` |
| 11 | §4.1 `fanOut` | Hoạt động | Đã chạy: tổng bình phương 1..10 = **385**, đúng, đóng `results` sau `wg.Wait()` trong goroutine riêng. Thứ tự kết quả **không** theo thứ tự đầu vào. | `[chạy]` |
| 12 | §7 so sánh Java | `newFixedThreadPool` | Java 21+ có virtual thread / `Executors.newVirtualThreadPerTaskExecutor()` nên "ThreadPool bắt buộc" không còn đúng; xem bài deep-dive. Rayon ở Rust là song song **dữ liệu** (CPU-bound), không phải tương đương trực tiếp của goroutine (I/O-bound). | `[chưa chạy]` · `[mô hình]` |
| 13 | Mới (≥1.25) | `WaitGroup` | **Go 1.25** thêm `wg.Go(func(){…})` (Add+go+Done gọn), vet analyzer `waitgroup` bắt `Add` sai chỗ; `testing/synctest` GA để test code đồng thời với đồng hồ giả. **Go 1.26:** profile `goroutineleak` (thử nghiệm) tìm goroutine rò; **Go 1.27:** GA (theo release notes); `synctest.Sleep` thêm ở 1.27. | `[nguồn]` (chưa chạy: toolchain 1.24.7) |

## 2. Hiểu channel qua 4 trạng thái (đã chạy)

| Thao tác | Channel **nil** | Channel **đang mở** | Channel **đã đóng** |
|---|---|---|---|
| `ch <- v` | chặn mãi | chặn nếu đầy/không ai nhận | **panic** `send on closed channel` |
| `<-ch` | chặn mãi | chặn nếu rỗng | trả phần tử còn lại, rồi `(zero, false)` |
| `close(ch)` | **panic** | ok | **panic** `close of closed channel` |
| trong `select` | **không bao giờ sẵn sàng** (tắt nhánh) | tùy | luôn sẵn sàng |

Đã chạy: `ch := make(chan int,2); ch<-1; ch<-2; close(ch)` → `<-ch` cho `1 true`, `len=1`; rút hết rồi đọc tiếp → `0 false`; gửi vào kênh đã đóng và đóng hai lần đều **panic** đúng như bảng. Nhánh `case <-nilch:` trong `select` có `default` → rơi vào `default`.
**Quy tắc vàng:** *chỉ bên **gửi** đóng channel*, và chỉ khi không còn ai gửi (nếu nhiều bên gửi, dùng `WaitGroup` rồi một goroutine đóng — đúng mẫu trong §4.1).

`select` chọn **ngẫu nhiên** giữa các case sẵn sàng (đã chạy: 1000 lượt giữa 2 channel đều đầy → 496 / 504).

## 3. Mẫu chuẩn "đợi xong" (copy dùng được, Go ≥ 1.22)

```go
var wg sync.WaitGroup
results := make(chan int, len(items))     // buffer = số kết quả → worker không bao giờ bị chặn
for _, it := range items {
    wg.Add(1)
    go func() { defer wg.Done(); results <- process(it) }()
}
go func() { wg.Wait(); close(results) }() // ĐÚNG người đóng: goroutine đợi
for r := range results { use(r) }
```
Go 1.25+: thay 3 dòng `Add/go/Done` bằng `wg.Go(func(){ results <- process(it) })` `[nguồn]`. Muốn **giới hạn** số goroutine chạy đồng thời: dùng channel semaphore `sem := make(chan struct{}, 8)` hoặc `golang.org/x/sync/errgroup` (`SetLimit`) — hai thứ này kiểm chứng ở Bài 7 với context.

## 4. Bẫy người mới

| Bẫy | Triệu chứng | Cách tránh |
|---|---|---|
| Quên đóng channel khi dùng `range` | `range ch` treo vĩnh viễn → rò goroutine | người gửi `close(ch)` sau khi xong |
| Đóng channel từ phía nhận | `panic: send on closed channel` ở nơi khác | chỉ bên gửi đóng |
| `go` rồi `main` return | goroutine bị giết, không in gì | `WaitGroup` / channel đợi |
| Gửi vào channel không buffer khi không ai nhận | goroutine rò (kẹt ở `chan send`) | buffer 1 cho kết quả "một lần", hoặc `select` với `ctx.Done()` |
| Đọc/ghi map từ nhiều goroutine | `fatal error: concurrent map writes` hoặc `DATA RACE` | `sync.Mutex`, hoặc `sync.Map` cho trường hợp đặc thù, hoặc chuyển sở hữu qua channel |
| "Chạy thử vài lần thấy đúng" | race ẩn, hỏng khi tải cao | luôn `go test -race` trong CI |
| Copy struct chứa `sync.Mutex` | `go vet` báo copylocks | pointer receiver (Bài 2) |

## 5. Lab
1. **Pipeline** `generate → square → print` bằng 3 goroutine + 2 channel; mỗi stage `close` kênh ra khi hết dữ liệu. Thêm `ctx` để dừng giữa chừng không rò goroutine; kiểm tra bằng `runtime.NumGoroutine()` trước/sau (xem Lab Bài 1).
2. **Rate limiter:** `tick := time.NewTicker(100*time.Millisecond); defer tick.Stop(); for req := range reqs { <-tick.C; handle(req) }`. (Từ Go 1.23, ticker/timer không dùng nữa sẽ được GC thu hồi dù chưa `Stop`, nhưng vẫn nên `Stop` `[nguồn]`.)
3. Viết test hai goroutine cùng ghi `map`; chạy `go test -race` → bạn phải thấy `DATA RACE`. Sửa bằng `sync.Mutex`, chạy lại đến khi sạch.
4. Đo: thay `atomic` bằng `Mutex` trong bộ đếm của §1 (#9) và ghi lại tỷ lệ chậm trên máy bạn.
**Đáp án gợi ý bài 1 gốc:** dùng 3 hàm `gen(ctx) <-chan int`, `sq(ctx, in) <-chan int`; mỗi hàm `defer close(out)` và `select { case out <- v: case <-ctx.Done(): return }`.

## 6. Tự kiểm tra
- [ ] Nêu 3 trường hợp `panic` với channel.
- [ ] Vì sao `for !flag {}` với biến thường là race, còn `atomic.Bool` thì không?
- [ ] Khi nào nên dùng atomic thay vì mutex? (đo: ≈6× nhanh hơn trong bộ đếm thử)
- [ ] Vì sao deadlock có thể **không** bị Go báo?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7, 2 vCPU):** fan-out, worker pool, leak/noLeak, 4 trạng thái channel, select ngẫu nhiên, loop var 1.22, race detector, deadlock, preemption `GOMAXPROCS(1)`, đếm atomic/mutex/không đồng bộ, chi phí channel.
> **Chỉ theo tài liệu:** mặc định `GOMAXPROCS` theo cgroup (1.25), `wg.Go`, `synctest`, `goroutineleak` (1.26/1.27). Số đo là một lần chạy, chỉ dùng để so bậc độ lớn.


> **Mục tiêu:** Hiểu sâu GMP scheduler, channel patterns, common concurrency patterns — so sánh với Java và Rust.

---

## 1. GMP Model — Trái tim của Go Scheduler

```
┌──────────────────────────────────────────────────────────────┐
│                    GMP SCHEDULER                             │
│                                                              │
│  G = Goroutine    M = Machine (OS Thread)    P = Processor  │
│                                                              │
│  ┌────────────────────────────────────────────────────┐     │
│  │  P1 (Local Queue)     P2 (Local Queue)             │     │
│  │  ┌──┬──┬──┐          ┌──┬──┬──┐                   │     │
│  │  │G3│G4│G5│          │G6│G7│G8│                   │     │
│  │  └──┴──┴──┘          └──┴──┴──┘                   │     │
│  │       ▼                   ▼                        │     │
│  │  ┌────────┐          ┌────────┐                   │     │
│  │  │  M1    │          │  M2    │                   │     │
│  │  │running │          │running │                   │     │
│  │  │  G1    │          │  G2    │                   │     │
│  │  └────────┘          └────────┘                   │     │
│  └────────────────────────────────────────────────────┘     │
│                                                              │
│  Global Queue: [G9][G10][G11] ← khi local queue đầy        │
│                                                              │
│  Work Stealing: P2 rảnh → steal từ P1's local queue ✅     │
└──────────────────────────────────────────────────────────────┘

GOMAXPROCS = số P = số CPU cores (default)
```

### Goroutine Life Cycle
```
             go func()
                │
                ▼
          ┌──────────┐
          │ Runnable │◄──────────────────────┐
          └──────────┘                       │
                │ P picks up                 │
                ▼                            │
          ┌──────────┐   I/O or syscall      │
          │ Running  │──────────────────► ┌──┴─────┐
          └──────────┘                    │Waiting │
                │ preempted               └────────┘
                │ (every 10ms)                │
                ▼                            │ I/O done
          ┌──────────┐                       │
          │ Runnable │◄──────────────────────┘
          └──────────┘
                │ goroutine done
                ▼
          ┌──────────┐
          │   Dead   │
          └──────────┘
```

---

## 2. Channel — Giao tiếp giữa Goroutines

### Anatomy của Channel
```
┌──────────────────────────────────────────────────────────────┐
│                   BUFFERED CHANNEL (cap=3)                   │
│                                                              │
│  Producer ──► [  10  |  20  |  30  ] ──► Consumer           │
│                ← ─ ─ ─ ─ ─ ─ ─ ─ ─►                        │
│                  circular buffer                             │
│                                                              │
│  send: ch <- val   (blocks if full)                          │
│  recv: val := <-ch (blocks if empty)                         │
│  close: close(ch)  (signals no more values)                  │
└──────────────────────────────────────────────────────────────┘

UNBUFFERED CHANNEL (cap=0):
  Sender blocks until Receiver is ready — SYNCHRONIZATION point
  ┌──────────┐  handshake  ┌──────────┐
  │ Sender   │◄───────────►│ Receiver │
  └──────────┘             └──────────┘
```

```go
// Unbuffered — synchronous
ch := make(chan int)

// Buffered — async up to capacity
ch2 := make(chan int, 100)

// Direction-typed channels
func producer(ch chan<- int) { ch <- 42 }  // send-only
func consumer(ch <-chan int) { v := <-ch } // receive-only

// Range over channel (until closed)
for val := range ch {
    fmt.Println(val)
}

// Check if channel closed
val, ok := <-ch
if !ok {
    fmt.Println("channel closed")
}
```

---

## 3. Select — Multiplex giữa nhiều Channels

```go
// select giống switch nhưng cho channels
select {
case msg := <-ch1:
    fmt.Println("from ch1:", msg)
case msg := <-ch2:
    fmt.Println("from ch2:", msg)
case ch3 <- "hello":
    fmt.Println("sent to ch3")
case <-time.After(5 * time.Second):
    fmt.Println("timeout!")
default:
    fmt.Println("non-blocking: nothing ready")
}
```

```
SELECT Flow Diagram:
                ┌─────────────────────┐
                │       select        │
                │   ┌──┬──┬──┬──┐    │
                │   │c1│c2│c3│c4│    │
                │   └──┴──┴──┴──┘    │
                └──────────┬──────────┘
                           │
              ┌────────────┴────────────┐
              │  Which channel ready?   │
              └────────────────────────┘
         ┌────────┴────┬─────┴────┐
     c1 ready      c3 ready    none ready
         │             │             │
     execute c1    execute c3    execute default
     case           case          (or block if no default)
```

---

## 4. Common Concurrency Patterns

### 4.1 Fan-Out / Fan-In
```
Fan-Out: 1 producer → N workers
Fan-In: N producers → 1 consumer

┌──────────────────────────────────────────────────────┐
│                    FAN-OUT / FAN-IN                  │
│                                                      │
│    jobs                   results                    │
│  ┌──────┐  ┌──────────┐  ┌──────┐                   │
│  │      │─►│ Worker 1 │─►│      │                   │
│  │ Job  │  ├──────────┤  │Result│                   │
│  │Channel├►│ Worker 2 │─►│Channel│                   │
│  │      │  ├──────────┤  │      │                   │
│  └──────┘─►│ Worker 3 │─►└──────┘                   │
│            └──────────┘                              │
└──────────────────────────────────────────────────────┘
```

```go
func fanOut(jobs <-chan int, numWorkers int) <-chan int {
    results := make(chan int, numWorkers)
    var wg sync.WaitGroup
    
    for i := 0; i < numWorkers; i++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            for job := range jobs {
                results <- process(job)
            }
        }()
    }
    
    // Close results khi tất cả workers xong
    go func() {
        wg.Wait()
        close(results)
    }()
    
    return results
}
```

### 4.2 Worker Pool (Giống ThreadPoolExecutor của Java)
```go
type Pool struct {
    jobs    chan func()
    workers int
}

func NewPool(workers, bufferSize int) *Pool {
    p := &Pool{
        jobs:    make(chan func(), bufferSize),
        workers: workers,
    }
    for i := 0; i < workers; i++ {
        go func() {
            for job := range p.jobs {
                job()
            }
        }()
    }
    return p
}

func (p *Pool) Submit(job func()) {
    p.jobs <- job
}
```

### 4.3 Context Cancellation (Preview Bài 7)
```go
ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
defer cancel()

go func() {
    select {
    case <-ctx.Done():
        fmt.Println("cancelled:", ctx.Err())
    case result := <-doWork():
        fmt.Println("result:", result)
    }
}()
```

### 4.4 Mutex — Khi Channel không phù hợp
```go
// Channel: tốt cho "passing data between goroutines"
// Mutex: tốt cho "protecting shared state"

type SafeCounter struct {
    mu    sync.RWMutex
    count map[string]int
}

func (c *SafeCounter) Inc(key string) {
    c.mu.Lock()
    defer c.mu.Unlock()
    c.count[key]++
}

func (c *SafeCounter) Get(key string) int {
    c.mu.RLock()          // Read lock — nhiều readers OK
    defer c.mu.RUnlock()
    return c.count[key]
}
```

---

## 5. Pitfalls — Những lỗi phổ biến

### 5.1 Goroutine Leak
```go
// ❌ Goroutine leak — goroutine block mãi mãi
func leak() {
    ch := make(chan int)
    go func() {
        val := <-ch // block vĩnh viễn nếu không ai send
        fmt.Println(val)
    }()
    // function return, goroutine vẫn chạy ngầm!
}

// ✅ Dùng context để cancel
func noLeak(ctx context.Context) {
    ch := make(chan int)
    go func() {
        select {
        case val := <-ch:
            fmt.Println(val)
        case <-ctx.Done():
            return // goroutine thoát clean
        }
    }()
}
```

### 5.2 Closure capture trong loop
```go
// ❌ Classic bug — tất cả goroutine dùng cùng i
for i := 0; i < 5; i++ {
    go func() {
        fmt.Println(i) // thường in ra 5,5,5,5,5
    }()
}

// ✅ Pass i như argument
for i := 0; i < 5; i++ {
    go func(i int) {
        fmt.Println(i) // in ra 0,1,2,3,4 (không theo thứ tự)
    }(i)
}
```

### 5.3 Deadlock
```go
// ❌ Deadlock — goroutine đợi nhau
ch := make(chan int)
ch <- 1  // block! không ai nhận
v := <-ch

// ✅ Goroutine để send/receive
go func() { ch <- 1 }()
v := <-ch
```

---

## 6. Race Detector — Công cụ không thể thiếu

```bash
go test -race ./...
go run -race main.go

# Nếu có data race, output:
# WARNING: DATA RACE
# Write at 0x... by goroutine N:
# ...
# Read at 0x... by goroutine M:
# ...
```

---

## 7. So sánh: Go Channels vs Java vs Rust

```
┌──────────────────────────────────────────────────────────────┐
│  USE CASE: Process 1000 items concurrently                   │
├──────────────────────────────────────────────────────────────┤
│  Java (ExecutorService)                                      │
│    ExecutorService pool = Executors.newFixedThreadPool(10);  │
│    List<Future<Result>> futures = items.stream()             │
│        .map(item -> pool.submit(() -> process(item)))        │
│        .collect(toList());                                   │
│    // collect results...                                     │
│    pool.shutdown();                                          │
├──────────────────────────────────────────────────────────────┤
│  Rust (Rayon parallel iterator)                              │
│    let results: Vec<_> = items.par_iter()                   │
│        .map(|item| process(item))                            │
│        .collect();                                           │
├──────────────────────────────────────────────────────────────┤
│  Go (Goroutines + WaitGroup)                                 │
│    var wg sync.WaitGroup                                     │
│    results := make(chan Result, len(items))                  │
│    for _, item := range items {                              │
│        wg.Add(1)                                             │
│        go func(item Item) {                                  │
│            defer wg.Done()                                   │
│            results <- process(item)                          │
│        }(item)                                               │
│    }                                                         │
│    go func() { wg.Wait(); close(results) }()                │
└──────────────────────────────────────────────────────────────┘
```

---

## 8. Tổng kết Bài 3

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ GMP: G=goroutine, M=OS thread, P=processor      │
│  ✅ GOMAXPROCS = số P = số CPU cores (default)      │
│  ✅ Unbuffered channel = synchronization point      │
│  ✅ select = multiplex multiple channels            │
│  ✅ sync.WaitGroup cho "wait for all goroutines"    │
│  ✅ sync.RWMutex cho "protect shared state"         │
│  ✅ -race flag để detect data races                 │
│  ✅ Luôn nghĩ đến goroutine leak khi dùng channel  │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-4-Error-Defer-Panic|Bài 4: Error Handling, defer, panic & recover]]

---

**Bài tập:**
1. Implement pipeline: `generate → square → print` dùng 3 goroutines + 2 channels
2. Implement rate-limiter dùng ticker channel
3. Chạy `go test -race` trên code có shared map không dùng mutex — quan sát output

---
*Tags: #go #goroutines #channels #concurrency #gmp #zero-to-hero*
