---
type: course
domain: languages/go
status: active
created: 2026-08-17
updated: 2026-08-17
tags: []
---

# Bài 41: Timers, Tickers, Atomic Counters & Stateful Goroutines — Nhóm 3 Bổ Sung

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5**. `[chạy]`/`[đo]` = Go **1.24.7**, stdlib, **2 vCPU**. "Chế độ timer cũ" = chạy cùng binary với `GODEBUG=asynctimerchan=1` (hành vi Go < 1.23). `golang.org/x/time/rate` không tải được ⇒ chỉ `[nguồn]`. Mỗi số đo là **một lần chạy** (không lấy trung vị), chỉ dùng để so sánh bậc độ lớn. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn dùng đúng `Timer`/`Ticker`, đếm bằng `atomic`, biết khi nào dùng goroutine sở hữu state, giới hạn tốc độ, và đoán đúng hành vi của channel (nil/đóng/rỗng). **Cần biết trước:** [[Go-Zero-To-Hero/Bai-3-Goroutines-Channels|Bài 3]], [[Go-Zero-To-Hero/Bai-36-Scheduler-GMP-Internals|Bài 36]].

```mermaid
flowchart TD
  A{Cần gì?} -->|chạy 1 lần sau N| T[Timer / AfterFunc]
  A -->|lặp định kỳ| K[Ticker + Stop]
  A -->|đếm / cờ| AT[atomic.Int64 / Bool]
  A -->|state phức tạp| S[1 goroutine sở hữu + channel + Close]
  A -->|giới hạn tốc độ| R[Ticker đơn giản / rate.Limiter]
```
**Mẹo nhớ:** *Hành vi timer phụ thuộc dòng `go` trong `go.mod` (≥1.23 hay không). Goroutine nào bạn `go` ra đều phải có cách dừng.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 "Stop() false ⇒ `C` có thể còn giá trị trong buffer (cap=1)" | Trap kinh điển | **Chỉ đúng ở chế độ cũ** (`go` < 1.23 trong `go.mod`, hoặc `asynctimerchan=1`). Chạy: timer 10 ms, ngủ 50 ms, `Stop()`: **chế độ mới** ⇒ `Stop()=true`, `cap(C)=0`, **không có giá trị cũ**; **chế độ cũ** ⇒ `Stop()=false`, `cap(C)=1`, `len(C)=1` và đọc được **giá trị cũ**. `Reset(200ms)` không drain: mới ⇒ nổ sau 200 ms (đúng), cũ ⇒ nổ **ngay lập tức (0 s)** vì giá trị cũ còn nằm đó. Doc `time/sleep.go`: từ Go 1.23 kênh là đồng bộ (unbuffered, capacity 0). Dự án đang `go 1.21/1.22` trong `go.mod` vẫn gặp bẫy cũ. | `[chạy]` |
| 2 | §1 "Go 1.23+ Timer/Ticker được GC dù không `Stop()`" | Mốc phiên bản | **Đúng, và đã đo:** 200.000 `time.NewTicker(time.Second)` không dừng, không tham chiếu, rồi `runtime.GC()`: chế độ mới ⇒ `HeapInuse` tăng **0 KB**; chế độ cũ ⇒ tăng **52.552 KB** (~270 B/ticker). Doc `time/tick.go` ghi đúng điều này ("The Stop method is no longer necessary to help the garbage collector"). | `[chạy]` · `[nguồn]` |
| 3 | §2 "`time.Tick` KHÔNG BAO GIỜ Stop… chắc chắn leak" | Trap kinh điển | **Đã lỗi thời từ Go 1.23.** 200.000 lần `time.Tick(time.Second)` bị bỏ: chế độ mới ⇒ **0 KB**, chế độ cũ ⇒ **53.136 KB**. Doc `time/tick.go` ghi: từ Go 1.23 GC thu hồi ticker không còn được tham chiếu. Vẫn nên dùng `NewTicker` + `Stop()` để dừng sớm và tương thích mã `go < 1.23`. | `[chạy]` · `[nguồn]` |
| 4 | §2 `defer ticker.Stop()` "bắt buộc… leak CPU" | Mô tả | Ý đúng khi ticker còn được tham chiếu bởi goroutine đang chạy: nó tiếp tục sinh tick. Ở Go ≥1.23 `Stop()` **không còn cần để GC**, nhưng cần để dừng việc sinh tick và cho code dễ hiểu. | `[nguồn]` |
| 5 | §2 (thiếu) | Ticker bỏ tick khi người nhận chậm | Doc: "adjust the time interval or drop ticks to make up for slow receivers". Đo: ticker 10 ms trong 300 ms, người nhận bận 55 ms/lần ⇒ nhận **6** (~30 tick lý thuyết). `NewTicker(0)` ⇒ panic `non-positive interval for NewTicker`; `NewTimer(-1)` nổ ngay, không panic. | `[chạy]` |
| 6 | §1.1 tiêu đề "`Timer.Reset()` cho debounce" | Code thực tế | Code gốc dùng `AfterFunc` + `Stop`, không có `Reset`. Đã chạy **cả hai**: 10 trigger cách 10 ms, delay 50 ms ⇒ `fn` chạy **1 lần** (bản gốc) và **1 lần** (bản `AfterFunc` + `Reset` tạo một lần, `Reset` mỗi trigger). `Stop()` khi `fn` đang chạy trả `false` và **không chờ/không dừng `fn`** — lần cũ vẫn có thể chạy song song với lần mới. | `[chạy]` |
| 7 | §1.1 `saveDraft(currentNote)` | Biến chia sẻ | `fn` chạy trên **goroutine riêng**; đọc `currentNote` từ đó là **data race** nếu UI goroutine ghi nó. Phải khóa hoặc chụp giá trị lúc `Trigger`. (Chưa chạy riêng ví dụ này; race detector hoạt động ở Go 1.24.7: xem hàng 10.) | `[mô hình]` |
| 8 | §1.1 Bài tập 1 "test chỉ lần cuối chạy" | Cách test | Test bằng `time.Sleep` thật chậm và dễ lỗi. Với `GOEXPERIMENT=synctest` trên Go 1.24.7 (API `synctest.Run`): debounce 10 lần cách 100 ms + chờ 800 ms ⇒ `calls=1`, **thời gian ảo 1,8 s**, test chạy **0,00 s** thật (không có experiment ⇒ `build constraints exclude all Go files`). Theo go.dev/doc/go1.25: `testing/synctest` **GA** với API **`synctest.Test`**, API cũ chỉ còn dưới GOEXPERIMENT và bị gỡ ở 1.26; Go 1.27 thêm `synctest.Sleep`. Với Go ≥1.25 viết `synctest.Test(t, func(t *testing.T){…})` (**chưa chạy**). | `[chạy]` (1.24 exp) · `[nguồn]` |
| 9 | §3 `atomic.Int64` "Go 1.19+" | Mốc | Đúng theo phạm vi bài; trên 1.24.7 chạy bình thường. Bonus đã chạy: `atomic.Uint32.Or/And` tồn tại (trả **giá trị cũ**: `Or(0b101)`→0, `And(0b100)`→5, còn lại 4). Mốc phiên bản của `And/Or` chưa kiểm chứng trong phiên này. | `[chạy]` |
| 10 | §3 "compiler KHÔNG báo lỗi — data race âm thầm" | Mô tả | Đúng: `flag++` hai goroutine biên dịch bình thường; **`go run -race`** in `WARNING: DATA RACE` (ghi cả vị trí đọc/ghi). Thêm: `go vet` bắt **sao chép giá trị atomic**: `c := s` với `s` chứa `atomic.Int64` ⇒ `assignment copies lock value to c: … contains sync/atomic.noCopy`. | `[chạy]` |
| 11 | §3 "atomic nhanh hơn mutex" | Mô tả | **Đo** 8 goroutine × 200.000 lần tăng (2 vCPU, một lần chạy): `sync.Mutex` **86 ns/op**, `atomic.Int64` **19 ns/op** (~4,5×), stateful goroutine **463 ns/op** (~5× mutex, ~24× atomic). Cả ba cho cùng kết quả **1.600.000** (đúng). Con số phụ thuộc máy; thứ tự là điểm chính. | `[đo]` |
| 12 | §3.1 CAS | "đọc rồi ghi có race window" | **Đã chứng minh:** 100 goroutine, `if !flag.Load() { Gosched(); flag.Store(true); … }` ⇒ **59, 58, 17, 71, 24** goroutine "thắng" trong 5 lần; `CompareAndSwap(false,true)` ⇒ **luôn đúng 1**. (`Gosched` được chèn để phóng đại cửa sổ race; không có nó, tỉ lệ thấp hơn nhưng khác 0.) | `[chạy]` |
| 13 | §3.1 chú thích "chỉ 1 goroutine **trong cluster**" | Phạm vi | **Sai phạm vi.** `atomic` chỉ có hiệu lực **trong một tiến trình**. Nhiều pod/instance cần khoá phân tán (DB, Redis, lease…) — xem Bài 20/22. | `[mô hình]` |
| 14 | §4 `StatefulCounter` | Không có cách dừng | **Rò goroutine, đã chạy:** tạo 100 `NewStatefulCounter()` ⇒ `NumGoroutine` **1 → 101**; không có `Close`. Bản sửa (`Counter2` có `quit`/`done` + `Close()`): 100 counter ⇒ 201, sau `Close()` về 101 (100 rò từ bản cũ + main). Go 1.27: `goroutineleak` profile GA (`runtime/pprof`, `/debug/pprof/goroutineleak`) phát hiện goroutine chặn mãi trên channel/Mutex/Cond (theo go.dev/doc/go1.27; có thể bỏ sót khi còn tham chiếu qua biến global). | `[chạy]` · `[nguồn]` |
| 15 | §4 `writeRequest.val` | Không dùng | `w.val` không bao giờ được dùng (luôn `++`); đừng bắt chước. | `[chạy]` |
| 16 | §4 "Mutex nhanh hơn cho workload đơn giản" | Kết luận | Xác nhận bằng số đo ở hàng 11: stateful ≈ **5×** chậm hơn mutex cho counter. Dùng khi logic state phức tạp (nhiều bước/validate), không phải cho counter. | `[đo]` |
| 17 | §5.1 ticker làm rate limit | "slot trống MẤT LUÔN" | **Gần đúng, trừ một tick.** 5 request, ticker 200 ms ⇒ lần lượt **200, 400, 600, 800, 1000 ms** (request đầu cũng phải chờ). Nghỉ 450 ms rồi nhận 4 lần ⇒ **0, 50, 150, 250 ms**: tick đã lỡ được **giữ lại 1 cái** (nhận ngay), các tick còn lại bị bỏ. Tức "burst tối đa 1". | `[chạy]` |
| 18 | §5.2 `rate.NewLimiter(rate.Limit(10), 20)` | Mô tả | Theo pkg.go.dev: bucket kích thước `b` **bắt đầu đầy**, nạp lại tốc độ `r`; `Wait` trả lỗi nếu ctx bị huỷ **hoặc thời gian chờ dự kiến vượt deadline của ctx**; `Allow` tiêu thụ token nếu có; `Limiter` an toàn cho nhiều goroutine; `rate.Every(d)` đổi khoảng thời gian thành `Limit`. Bản hiển thị **v0.16.0 (19/08/2026)** theo bản lưu. **Chưa chạy** (không tải được module). | `[nguồn]` · `[chưa chạy]` |
| 19 | §5.2 middleware dùng `limiter` toàn cục | Phạm vi | Một `Limiter` dùng chung giới hạn **tổng** cho cả process, không phải **mỗi client**. Muốn theo IP/tài khoản cần một limiter cho mỗi khoá (và dọn khoá cũ). | `[mô hình]` |
| 20 | §6 quy tắc đóng channel | Mô tả | **Tất cả đã chạy:** `close` hai lần ⇒ `close of closed channel`; gửi vào kênh đóng ⇒ `send on closed channel`; `close(nil)` ⇒ `close of nil channel`. **Channel đệm đã đóng vẫn trả giá trị còn lại trước** (`1 true`, `2 true`) rồi mới `0 false`; `for range` kênh đóng và rỗng ⇒ 0 vòng. nil channel: send **và** receive cùng bị chặn (sau 100 ms vẫn chặn); trong `select`, **case nil bị bỏ qua** (chọn case còn lại, nhận 7). Ở `main` thì `<-nilch` ⇒ `fatal error: all goroutines are asleep - deadlock!` / `goroutine 1 [chan receive (nil chan)]`, exit code 2. | `[chạy]` |
| 21 | §6 non-blocking | Mô tả | `select` + `default`: nhận trên kênh rỗng và gửi lên kênh không ai nhận đều rơi vào `default` ngay. | `[chạy]` |
| 22 | Go 1.27 | `asynctimerchan` | Theo go.dev/doc/go1.27, setting này bị **gỡ hẳn**; mã còn đặt giá trị cũ trong `go.mod`/`//go:debug` sẽ bị `go` từ chối. Hành vi bẫy ở hàng 1 chỉ còn lịch sử khi bạn nâng lên 1.27. | `[nguồn]` |
| 23 | Go 1.25 | GOMAXPROCS | Theo go.dev/doc/go1.25: runtime xét giới hạn CPU cgroup trên Linux và cập nhật định kỳ; ảnh hưởng số P (Bài 36) khi chạy trong Kubernetes. Chưa chạy. | `[nguồn]` |
| 24 | §7 liên kết | "Bài 36… sysmon dùng cơ chế timer tương tự" | Mệnh đề mơ hồ, **chưa kiểm chứng** — đừng dựa vào. Cơ chế timer của runtime nằm trong `runtime/time.go` (chưa đọc kỹ trong phiên này). | `[chưa chạy]` |

## 2. Mẫu dùng ngay

```go
// 1) Ticker an toàn, dừng theo ctx
func every(ctx context.Context, d time.Duration, fn func()) {
    t := time.NewTicker(d)
    defer t.Stop()
    for {
        select {
        case <-ctx.Done(): return
        case <-t.C:       fn()
        }
    }
}

// 2) Cờ "chỉ chạy 1 lần" trong 1 process
var started atomic.Bool
if started.CompareAndSwap(false, true) { go job() }

// 3) State-owner goroutine có Close
type Owner struct{ reqs chan func(map[string]int); quit, done chan struct{} }
func NewOwner() *Owner {
    o := &Owner{reqs: make(chan func(map[string]int)), quit: make(chan struct{}), done: make(chan struct{})}
    go func() {
        defer close(o.done)
        m := map[string]int{}
        for {
            select {
            case f := <-o.reqs: f(m)
            case <-o.quit:      return
            }
        }
    }()
    return o
}
func (o *Owner) Close() { close(o.quit); <-o.done }

// 4) Rate limit theo từng client (x/time/rate)
type perClient struct{ mu sync.Mutex; m map[string]*rate.Limiter }
```
Mẫu 1 và 2: biến thể của code đã chạy (`ratelimit`, `cas`). Mẫu 3 là dạng khái quát của `Counter2` (đã chạy `Counter2`, **chưa chạy** mẫu `func(map)`). Mẫu 4 chỉ là khung ⇒ `[mô hình]`.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Tin hành vi timer mà không xem `go.mod` | giá trị cũ / `Reset` nổ ngay (≤1.22) | nâng `go` ≥ 1.23, đọc doc `time` |
| `time.Tick` trong hàm gọi nhiều | leak bộ nhớ (≤1.22) | `NewTicker` + `Stop` |
| `AfterFunc` chạm biến chia sẻ | data race | khoá hoặc chụp giá trị |
| `flag.Load()` rồi `Store` | nhiều goroutine thắng | `CompareAndSwap` |
| Coi `atomic` là khoá phân tán | chạy 2 lần trên 2 pod | khoá DB/Redis |
| Goroutine sở hữu state không có `Close` | `NumGoroutine` tăng mãi | `quit`/`done` hoặc `ctx` |
| Dùng stateful goroutine cho counter | chậm ~5× mutex | `atomic` |
| Giả định ticker không bỏ tick | mất tick khi chậm | tính theo thời gian thật, không đếm tick |
| `<-nilChan` ở `main` | deadlock | khởi tạo `make` |
| Một limiter toàn cục cho mọi client | một client làm nghẽn tất cả | limiter theo khoá |

## 4. Lab & đáp án gợi ý
1. Viết `Debouncer` + test bằng `synctest` (Go 1.24 `GOEXPERIMENT=synctest` hoặc `synctest.Test` ở ≥1.25); kiểm tra không chạy sớm và chạy đúng 1 lần.
2. Benchmark `sync.Mutex` vs `atomic.Int64` vs stateful (8 goroutine) với `go test -bench`, chạy ≥5 lần bằng `-count=5` và so bằng `benchstat` (nếu cài được).
3. Chạy bản `GODEBUG=asynctimerchan=1` vs `0` cho đoạn `Stop()`/`Reset()` để thấy bẫy cũ.
4. Thêm `Close()` cho `StatefulCounter`, kiểm tra `runtime.NumGoroutine()` về mức ban đầu.
5. Tạo `perClient` limiter với dọn khoá cũ; test 50 request đồng thời.
**Gợi ý 1:** `synctest.Wait()` đợi mọi goroutine trong bubble bị chặn; thời gian trong bubble tiến "ngay lập tức" khi tất cả đang ngủ.

## 5. Tự kiểm tra
- [ ] Vì sao `Stop()` có thể trả `true` mà timer đã "nổ" ở Go ≥1.23?
- [ ] `time.Tick` có leak ở Go 1.24 không? Ở `go 1.22` thì sao?
- [ ] Vì sao `Load()`+`Store()` không thay được `CompareAndSwap`?
- [ ] Vì sao `StatefulCounter` gốc làm tăng `NumGoroutine`?
- [ ] Kênh đệm đã đóng còn trả giá trị cũ không? Bao nhiêu lần trước `0,false`?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7, 2 vCPU, một lần chạy mỗi số):** timer đồng bộ vs bất đồng bộ (`asynctimerchan` 0/1: `Stop`, `Reset`, `cap(C)`), GC ticker/`time.Tick` (0 KB vs 52–53 MB cho 200k), tick bị bỏ, `NewTicker(0)`, debounce (3 biến thể), `Stop` khi `fn` chạy, mutex/atomic/stateful (86/19/463 ns), CAS vs Load+Store (1 vs 17–71 người thắng), rò goroutine + `Close`, `go vet` copylocks, `-race`, `atomic.Or/And`, quy tắc channel (close hai lần, gửi vào kênh đóng, `close(nil)`, kênh đệm đóng, nil chan, `select` nil case, deadlock `main`), rate limit bằng ticker (200…1000 ms; burst 1), `synctest` (1.24 experiment).
> **`[nguồn]`:** doc `time/tick.go`, `time/sleep.go` (local); go.dev/doc/go1.25 (synctest GA, GOMAXPROCS), go1.27 (goroutineleak, `synctest.Sleep`, bỏ `asynctimerchan`); pkg.go.dev `x/time/rate`. **Chưa chạy:** `x/time/rate`, `synctest.Test`, Go ≥1.25.


> **Mục tiêu:** Rà soát Nhóm 3 (Concurrency) so với gobyexample.com cho thấy [[Bai-3-Goroutines-Channels|Bài 3]] đã cover đầy đủ: Goroutines, Channels, Buffering, Directions, Select, Worker Pool, WaitGroup, Mutex. Bài này lấp 5 mảnh còn thiếu: **Timers/Tickers** (chưa có lesson riêng), **Atomic Counters** (`sync/atomic` chưa nhắc tới), **Stateful Goroutines** (pattern "share memory by communicating" thay vì mutex), **Rate Limiting** đúng chuẩn (mới chỉ là bài tập gợi ý), và làm rõ thêm nuance của **Closing Channels**/**Non-Blocking Operations**.
>
> **Level:** Foundation → Intermediate (đọc sau Bài 3)

---

## 1. Timers — Chạy 1 Lần Sau N Thời Gian

```go
timer := time.NewTimer(2 * time.Second)
<-timer.C // block cho tới khi timer nổ, C là channel nhận 1 giá trị time.Time

// Timer.Stop() — HUỶ timer trước khi nổ (nếu chưa nổ)
timer2 := time.NewTimer(5 * time.Second)
stopped := timer2.Stop()
if stopped {
    fmt.Println("hủy thành công trước khi nổ")
}
```

⚠ **Trap khi dùng chung `select` với `context`:** nếu `Stop()` trả `false` (timer đã nổ hoặc đã bị stop trước đó), channel `timer.C` **có thể đã có giá trị nằm sẵn trong buffer** (channel cap=1) — code drain sai cách có thể đọc nhầm giá trị cũ ở lần dùng lại timer. Từ **Go 1.23+**, `Timer`/`Ticker` được garbage-collect đúng cách ngay cả khi không gọi `Stop()` (trước đó phải tự `Stop()` để tránh leak) — nhưng **vẫn nên `Stop()` tường minh** để giải phóng resource sớm và tránh nhận nhầm giá trị channel cũ.

### 1.1 Advanced — `Timer.Reset()` cho pattern "debounce" (rất hay dùng cho auto-save draft hồ sơ)

```go
type Debouncer struct {
    timer *time.Timer
    mu    sync.Mutex
}

func (d *Debouncer) Trigger(delay time.Duration, fn func()) {
    d.mu.Lock()
    defer d.mu.Unlock()
    if d.timer != nil {
        d.timer.Stop() // hủy lần trigger trước nếu chưa chạy
    }
    d.timer = time.AfterFunc(delay, fn) // chạy fn SAU delay, trên goroutine riêng
}

// PDMS: user gõ note trong ô comment, chỉ auto-save sau 800ms KHÔNG gõ tiếp
// thay vì gọi API mỗi keystroke
var debouncer Debouncer
onKeystroke := func() {
    debouncer.Trigger(800*time.Millisecond, func() {
        saveDraft(currentNote)
    })
}
```

---

## 2. Tickers — Chạy Lặp Lại Định Kỳ

```go
ticker := time.NewTicker(1 * time.Second)
defer ticker.Stop() // ⚠ BẮT BUỘC — Ticker KHÔNG tự dừng, khác Timer (chạy 1 lần)

done := make(chan bool)
go func() {
    for {
        select {
        case <-done:
            return
        case t := <-ticker.C:
            fmt.Println("tick tại", t)
        }
    }
}()
```

```
┌────────────────────────────────────────────────────────────┐
│  Timer   → nổ ĐÚNG 1 LẦN, channel C nhận đúng 1 giá trị      │
│  Ticker  → nổ LẶP LẠI mãi mãi cho tới khi Stop(), PHẢI luôn   │
│            defer ticker.Stop() — quên là goroutine leak +     │
│            ticker vẫn chạy nền tốn CPU dù không ai cần nữa     │
└────────────────────────────────────────────────────────────┘
```

⚠ **Trap kinh điển:** `time.Tick()` (hàm free function, không phải `NewTicker`) **KHÔNG BAO GIỜ có cách nào Stop()** — dùng nó trong function gọi lặp lại (không phải `main()` chạy vĩnh viễn) chắc chắn leak ticker. Golang doc khuyến cáo `time.Tick` chỉ nên dùng ở chương trình chạy vĩnh viễn (long-running daemon ở top-level), **production code nên luôn dùng `time.NewTicker` + `defer Stop()` tường minh**.

---

## 3. Atomic Counters — `sync/atomic`, Nhẹ Hơn Mutex Cho Counter Đơn Giản

```go
import "sync/atomic"

var counter atomic.Int64 // Go 1.19+ — type-safe wrapper, KHÔNG cần &counter thủ công

func handleRequest() {
    counter.Add(1)
}

fmt.Println(counter.Load())
```

```go
// Trước Go 1.19 — API cũ dùng con trỏ trực tiếp, dễ nhầm giữa
// atomic access và non-atomic access trên cùng biến (bug tinh vi)
var counterOld int64
atomic.AddInt64(&counterOld, 1)
v := atomic.LoadInt64(&counterOld)
// ⚠ Nếu 1 chỗ code lỡ đọc "counterOld" trực tiếp thay vì atomic.LoadInt64(&counterOld),
// compiler KHÔNG báo lỗi — data race âm thầm. Type atomic.Int64 (1.19+) hạn chế
// lỗi này vì method Load()/Add() là API DUY NHẤT để truy cập giá trị.
```

```
┌────────────────────────────────────────────────────────────┐
│  Mutex                          │  atomic (sync/atomic)       │
├───────────────────────────────────┼──────────────────────────┤
│  Bảo vệ ĐOẠN CODE (critical      │  Bảo vệ 1 THAO TÁC đơn lẻ  │
│  section) — nhiều dòng, nhiều    │  trên 1 giá trị (increment, │
│  biến, logic phức tạp             │  compare-and-swap, load)     │
│  Có overhead lock/unlock (dù     │  Dùng CPU instruction đặc    │
│  nhỏ), có thể contention nếu     │  biệt (CAS) — nhanh hơn      │
│  giữ lock lâu                     │  mutex cho counter đơn giản  │
│  Dùng khi: sửa nhiều field cùng  │  Dùng khi: CHỈ 1 con số/con  │
│  lúc, logic điều kiện phức tạp    │  trỏ cần tăng/giảm/so sánh    │
└───────────────────────────────────┴──────────────────────────┘
```

### 3.1 Advanced — `CompareAndSwap` cho lock-free state transition

```go
// Đảm bảo chỉ 1 goroutine trong N goroutine được "thắng" chạy 1 tác vụ
// (ví dụ: chỉ 1 goroutine trong cluster được trigger cleanup job)
var jobStarted atomic.Bool

func tryStartCleanupJob() bool {
    return jobStarted.CompareAndSwap(false, true) // atomic: đọc + so sánh + ghi trong 1 bước không thể chen ngang
}

if tryStartCleanupJob() {
    go runCleanup()
} else {
    fmt.Println("job đã được goroutine khác start rồi")
}
```

⚠ **Vì sao không thể làm điều này an toàn bằng if/else thường:** `if !jobStarted.Load() { jobStarted.Store(true); go runCleanup() }` có **race window** giữa `Load()` và `Store()` — 2 goroutine có thể cùng đọc `false` trước khi goroutine nào kịp ghi `true`, dẫn tới cleanup job chạy 2 lần. `CompareAndSwap` gộp đọc-so sánh-ghi thành 1 thao tác nguyên tử (atomic), loại bỏ hoàn toàn race window này.

---

## 4. Stateful Goroutines — "Share Memory By Communicating", Không Dùng Mutex

Đây là idiom đặc trưng nhất của Go, đối lập triết lý với Java (`synchronized`) — thay vì nhiều goroutine tranh nhau lock 1 vùng nhớ chung, **1 goroutine duy nhất SỞ HỮU state**, các goroutine khác gửi request qua channel để đọc/ghi.

```go
type readRequest struct {
    key  string
    resp chan int
}
type writeRequest struct {
    key string
    val int
}

type StatefulCounter struct {
    reads  chan readRequest
    writes chan writeRequest
}

func NewStatefulCounter() *StatefulCounter {
    c := &StatefulCounter{
        reads:  make(chan readRequest),
        writes: make(chan writeRequest),
    }
    go c.run() // GOROUTINE DUY NHẤT sở hữu map — không ai khác đụng vào trực tiếp
    return c
}

func (c *StatefulCounter) run() {
    state := make(map[string]int) // KHÔNG cần mutex — chỉ 1 goroutine truy cập state này
    for {
        select {
        case r := <-c.reads:
            r.resp <- state[r.key]
        case w := <-c.writes:
            state[w.key]++
        }
    }
}

func (c *StatefulCounter) Get(key string) int {
    resp := make(chan int)
    c.reads <- readRequest{key: key, resp: resp}
    return <-resp
}

func (c *StatefulCounter) Increment(key string) {
    c.writes <- writeRequest{key: key}
}
```

```
┌────────────────────────────────────────────────────────────┐
│         MUTEX APPROACH           │  STATEFUL GOROUTINE       │
│                                   │  APPROACH                 │
├─────────────────────────────────────┼──────────────────────────┤
│  N goroutine ──lock──► shared map │  N goroutine ──channel──► │
│  (nhiều goroutine CÙNG chạm vào    │  1 goroutine sở hữu map    │
│  vùng nhớ, mutex ngăn race)        │  (chỉ 1 nơi chạm vào map,  │
│                                     │  không cần đồng bộ hoá gì  │
│                                     │  vì không ai khác truy cập) │
│  Dễ deadlock nếu lock nhiều mutex │  Không thể deadlock kiểu    │
│  chồng chéo sai thứ tự             │  "lock order" (không có     │
│                                     │  nhiều lock để lồng nhau)   │
│  Nhanh hơn cho workload đơn giản, │  Rõ ràng hơn cho state phức │
│  đọc/ghi tần suất rất cao          │  tạp, dễ audit "ai được đọc/│
│                                     │  ghi state" qua API channel  │
└─────────────────────────────────────┴──────────────────────────┘
```

⚠ **Khi nào chọn cách nào:** Go proverb nổi tiếng "Do not communicate by sharing memory; instead, share memory by communicating" — nhưng **không phải lúc nào channel cũng thắng mutex**. Với counter đơn giản tần suất cực cao, `sync.Mutex` hoặc `atomic` (mục 3) thường **nhanh hơn** stateful-goroutine (mỗi request phải qua 2 lần channel send/receive, tốn context switch). Stateful goroutine hợp lý khi **logic quản lý state phức tạp** (nhiều bước, cần validate trước khi ghi, cần trả về kết quả khác nhau tuỳ điều kiện) — lúc đó code đọc rõ ràng hơn hẳn so với 1 đống mutex lock rải rác.

---

## 5. Rate Limiting — Ticker-based & Token Bucket

### 5.1 Rate limiting đơn giản — dùng ticker làm nhịp

```go
requests := make(chan int, 5)
for i := 1; i <= 5; i++ {
    requests <- i
}
close(requests)

limiter := time.NewTicker(200 * time.Millisecond) // tối đa 5 request/giây
defer limiter.Stop()

for req := range requests {
    <-limiter.C // block tới nhịp ticker tiếp theo — tự nhiên giới hạn tốc độ
    processRequest(req)
}
```

### 5.2 Advanced — Token Bucket cho phép "burst" (production-grade, dùng `golang.org/x/time/rate`)

```go
import "golang.org/x/time/rate"

// 10 request/giây trung bình, cho phép burst tối đa 20 request liền
limiter := rate.NewLimiter(rate.Limit(10), 20)

func handleAPIRequest(ctx context.Context) error {
    if err := limiter.Wait(ctx); err != nil { // block tới khi có token, hoặc trả lỗi nếu ctx cancel
        return fmt.Errorf("rate limit: %w", err)
    }
    return doActualWork()
}

// Non-blocking check — dùng cho middleware từ chối request ngay thay vì chờ
func middleware(w http.ResponseWriter, r *http.Request) {
    if !limiter.Allow() {
        http.Error(w, "too many requests", http.StatusTooManyRequests)
        return
    }
    // ... xử lý tiếp
}
```

```
┌────────────────────────────────────────────────────────────┐
│  Ticker-based (mục 5.1)   │  Token Bucket (rate.Limiter)     │
├──────────────────────────────┼──────────────────────────────┤
│  Tốc độ CỐ ĐỊNH tuyệt đối,   │  Cho phép BURST tới giới hạn    │
│  không cho phép burst — nếu  │  (vd: cho phép 20 request dồn   │
│  không có request nào tới    │  dập tức thời) trong khi vẫn giữ│
│  trong 1 khoảng, "slot"       │  trung bình dài hạn ổn định       │
│  trống đó MẤT LUÔN            │  (giống rate limiter thật của API │
│                                │  gateway production)               │
│  Đơn giản, tự viết dễ         │  Cần thư viện x/time/rate, nhưng   │
│                                │  đúng chuẩn dùng cho production API│
└──────────────────────────────┴──────────────────────────────┘
```

Ứng dụng PDMS: giới hạn số lần gọi API core banking (thường có SLA/quota tính phí) khi PDMS đồng bộ trạng thái hồ sơ hàng loạt — token bucket cho phép burst khi cần đồng bộ gấp mà không vượt trần quota trung bình.

---

## 6. Bổ sung: Closing Channels & Non-Blocking Operations — Nuance Chưa Nói Ở Bài 3

```go
// ⚠ RULE 1: chỉ SENDER được close channel, KHÔNG BAO GIỜ để receiver close
// ⚠ RULE 2: close 1 channel ĐÃ closed → panic ngay lập tức
// ⚠ RULE 3: gửi giá trị vào channel đã closed → panic ngay lập tức
// ⚠ RULE 4: nhận từ channel đã closed → trả về ZERO VALUE ngay, KHÔNG block
//    (khác với channel rỗng nhưng CHƯA closed — trường hợp đó block chờ)

ch := make(chan int)
close(ch)
v, ok := <-ch // v = 0, ok = false — báo hiệu channel đã đóng, không phải "có giá trị 0 thật"

// Non-blocking send/receive — dùng default trong select
select {
case v := <-ch:
    fmt.Println("nhận được:", v)
default:
    fmt.Println("không có gì sẵn sàng, không block") // chạy NGAY nếu ch rỗng
}

select {
case ch <- 42:
    fmt.Println("gửi thành công")
default:
    fmt.Println("channel đầy/không ai nhận, bỏ qua thay vì block")
}
```

⚠ **Trap "close nil channel":** gửi/nhận trên `nil` channel (channel chưa `make()`) **block MÃI MÃI** (không panic, chỉ deadlock) — thường xảy ra khi struct có field channel quên khởi tạo. `close(nilChan)` thì **panic ngay**, khác với send/receive (chỉ block). Ba hành vi (nil channel, closed channel, channel rỗng chưa đóng) rất dễ nhầm lẫn — bảng dưới tổng hợp lại cho rõ:

```
┌──────────────┬────────────────────┬────────────────────┬──────────────┐
│  Trạng thái   │  Send              │  Receive            │  close()      │
├──────────────┼────────────────────┼────────────────────┼──────────────┤
│  nil channel  │  block mãi mãi     │  block mãi mãi      │  panic        │
│  channel mở,  │  block tới khi có  │  block tới khi có   │  OK           │
│  rỗng          │  người nhận/buffer│  giá trị            │              │
│  channel đã   │  panic ngay        │  trả zero value NGAY│  panic (đóng  │
│  closed        │                    │  (ok=false)          │  2 lần)       │
└──────────────┴────────────────────┴────────────────────┴──────────────┘
```

---

## 7. Tổng kết Bài 41

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ Timer nổ 1 lần, Ticker nổ lặp lại — Ticker BẮT BUỘC    │
│     defer Stop(), tránh dùng time.Tick() trong function     │
│     ngắn hạn (leak, không thể Stop)                          │
│  ✅ time.AfterFunc + Timer.Reset() = pattern debounce chuẩn  │
│  ✅ atomic.Int64/Bool (Go 1.19+ API) nhẹ hơn mutex cho       │
│     counter/flag đơn giản; CompareAndSwap loại bỏ race       │
│     window mà if/else thường không tránh được                │
│  ✅ Stateful goroutine: 1 goroutine sở hữu state, giao tiếp   │
│     qua channel — thay thế mutex khi logic state phức tạp,    │
│     nhưng KHÔNG nhanh hơn mutex/atomic cho case đơn giản      │
│  ✅ Rate limiting production dùng token bucket                │
│     (golang.org/x/time/rate) để cho phép burst, không dùng    │
│     ticker cứng nhắc cho production API                        │
│  ✅ Chỉ sender được close channel; close channel đã đóng hoặc │
│     gửi vào channel đã đóng đều panic; nhận từ channel đã     │
│     đóng trả zero value ngay (không block); nil channel block  │
│     mãi mãi cả send lẫn receive                                 │
└─────────────────────────────────────────────────────────┘
```

**Hoàn thành rà soát Nhóm 2 (bổ sung nhỏ vào [[Bai-4-Error-Defer-Panic|Bài 4]]) và Nhóm 3 (bổ sung qua bài này).**

**Liên quan trong vault:** [[Bai-3-Goroutines-Channels|Bài 3]] · [[Bai-36-Scheduler-GMP-Internals|Bài 36]] (sysmon dùng chính cơ chế timer nội bộ tương tự) · [[Bai-4-Error-Defer-Panic|Bài 4 mục 8.5]] (errors.Join, re-panic)

---

**Bài tập:**
1. Viết `Debouncer` generic (mục 1.1) nhận `func()` bất kỳ, viết test verify chỉ lần gọi CUỐI CÙNG trong chuỗi trigger liên tiếp thực sự chạy
2. So sánh benchmark `sync.Mutex` counter vs `atomic.Int64` counter với 8 goroutine tăng 1 triệu lần — đo throughput bằng `go test -bench=. -benchmem`
3. Viết `StatefulCache[K,V]` (nối tiếp pattern mục 4) hỗ trợ `Get`, `Set`, `Delete`, `Len` — so sánh code với bản dùng `sync.RWMutex` map, đánh giá code nào dễ đọc hơn cho trường hợp cụ thể này
4. Dùng `golang.org/x/time/rate` giới hạn số lần gọi 1 API bên thứ 3 (core banking mock) xuống tối đa 5 req/giây, burst 10 — test bằng cách bắn 50 request đồng thời và đo thời gian hoàn thành

---
*Tags: #go #timers #tickers #atomic #concurrency #rate-limiting #stateful-goroutines #zero-to-hero*


> [!warning] Đính chính hàng 1 và 13 (bảng depth-pass)
> - **Hàng 1:** việc "dòng `go` trong `go.mod` quyết định chế độ timer" **chưa được đối chiếu với tài liệu trong phiên này**. Cái đã chạy là đổi chế độ bằng `GODEBUG=asynctimerchan=1/0` trên cùng binary Go 1.24.7. Hãy tự kiểm tra bằng cách đặt `go 1.22` vào `go.mod` rồi chạy lại ví dụ `Stop()`/`Reset()` trước khi dựa vào nhận định đó.
> - **Hàng 13:** câu "xem Bài 20/22" cho khoá phân tán **chưa được kiểm tra nội dung** hai bài đó có nói về khoá phân tán hay không; bỏ tham chiếu này cho đến khi duyệt hai bài ở bước rà framework. Phần đúng của hàng 13 là: `atomic` chỉ có hiệu lực trong **một tiến trình**.
