---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags:
  - go
  - depth-pass
---

# Bài 1: Go Mindset — Chuyển tư duy từ Java/Rust sang Go

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> **Go mới nhất: 1.27.5** (ra 19/08/2026; bản vá 08/12/2026); **1.26.12** vẫn được hỗ trợ; 1.25 và 1.24 **đã hết hỗ trợ** `[nguồn]` go.dev/doc/devel/release. Máy kiểm thử chỉ có **Go 1.24.7** (không tải được toolchain mới), nên mọi thứ gắn `[chạy]`/`[đo]` là kết quả trên 1.24.7, 2 vCPU. Nội dung gốc bên dưới được **giữ nguyên**; chỗ nào sai đã có trong bảng "Đính chính".

> [!tip] Nhãn
> `[chạy]` đã biên dịch/chạy thật (Go 1.24.7) · `[đo]` số đo 1 lần, 2 vCPU · `[nguồn]` tài liệu chính thức · `[chưa chạy]` chưa kiểm chứng.

## 0. Bài này giúp bạn đạt được gì (dành cho người mới)

Sau bài này bạn sẽ: (1) giải thích được vì sao Go chọn "ít tính năng", (2) hiểu goroutine thật sự tốn bao nhiêu bộ nhớ, (3) biết GC của Go tạm dừng chương trình bao lâu, (4) cài và kiểm tra môi trường đúng cách, (5) viết và chạy được chương trình có goroutine **đúng** (không dùng `Scanln` để "đợi").
**Cần biết trước:** biết lập trình cơ bản (biến, hàm, vòng lặp). Không cần biết Java/Rust — các so sánh chỉ để bạn đã biết Java tận dụng.

```mermaid
flowchart LR
  A[Mã nguồn .go] --> B[go build: compile + link<br/>một file binary tĩnh]
  B --> C[Runtime Go nhúng sẵn<br/>scheduler + GC + netpoller]
  C --> D[Goroutine: hàng chục nghìn<br/>luồng nhẹ do runtime lập lịch]
  C --> E[GC chạy song song<br/>pause cỡ chục µs]
```

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 + §9 + Quick ref | "10.000 goroutine ≈ 80 MB (8 KB stack mỗi cái)" | **Sai bậc 4×.** Stack khởi tạo của goroutine là **2 KB**. Đo 100.000 goroutine đang chờ trên channel: `StackInuse` tăng **195,3 MiB = 2.048 B/goroutine**; tổng `Sys` tăng ≈ **254,7 MiB** (≈ **2,7 KB/goroutine** gồm stack + `g` struct + heap), `HeapAlloc` tăng 56,2 MiB. Nên 10.000 goroutine ≈ **~27 MB**, không phải 80 MB. Stack có thể tự lớn lên khi cần (copy sang vùng lớn hơn). | `[đo]` |
| 2 | §3 "Pause time < 1ms (thường < 100µs)" | Độ trễ GC | Đúng bậc độ lớn. `GODEBUG=gctrace=1` trên chương trình có 100K goroutine: các pha **stop-the-world** (sweep termination + mark termination) chỉ **0,006–0,083 ms** mỗi lần; phần **mark song song** mới dài (8–59 ms) nhưng không dừng ứng dụng. Chú ý: pause nhỏ ≠ "GC miễn phí": GC dùng CPU (ở log trên GC chiếm 6–24 % CPU lúc này) và có thể làm chậm `mutator` qua *assist*. | `[đo]` |
| 3 | §3 so sánh "Java GC = Stop-the-World 10ms–vài giây" | Mô tả Java | Chỉ đúng với collector cũ (Parallel/CMS, heap lớn). JVM hiện đại có ZGC/Shenandoah với pause rất thấp (cỡ < 1 ms theo tài liệu). Đừng dùng lập luận "Go GC tốt hơn Java" một cách tuyệt đối; điểm khác nằm ở **footprint, startup và tính đơn giản vận hành**. | `[chưa chạy]` (Java chưa đo ở đây) |
| 4 | §3 mô hình GC | "Tricolor Incremental Mark & Sweep" | Đúng: *concurrent tri-color mark-sweep*, **không nén (non-moving)**, có write barrier. Từ **Go 1.26 "Green Tea GC" bật mặc định** (thử nghiệm ở 1.25): tài liệu chính thức nói giảm ~10–40 % chi phí GC ở chương trình thực; tắt bằng `GOEXPERIMENT=nogreenteagc` (opt-out dự kiến bị gỡ ở 1.27). | `[nguồn]` |
| 5 | §6.1 `go version # go1.22.x` và `go 1.22` trong `go.mod` | Phiên bản | Stale. Bản hiện hành 1.27.5. Với toolchain **1.24.7**, `go mod init` ghi `go 1.24.7` (đã chạy). Từ **Go 1.26**, `go mod init` ghi **`go 1.(N-1).0`** (ví dụ toolchain 1.26 ghi `go 1.25.0`) để module dễ dùng hơn với toolchain cũ. | `[chạy]` `[nguồn]` |
| 6 | §1 "25 keywords (Java 51, C++ ~90)" | Số từ khóa | Go **25** từ khóa: đã đếm bằng `go/token.IsKeyword` → **25**. Con số Java/C++ phụ thuộc cách đếm (từ khóa vs reserved word vs literal) nên chỉ mang tính minh họa. | `[chạy]` · `[chưa chạy]` |
| 7 | §6.4 Hello World dùng `fmt.Scanln()` để đợi goroutine | "Đợi goroutine" | Chạy được nhưng là **cách sai**: chương trình chỉ chờ bàn phím, không chờ goroutine. Dùng `sync.WaitGroup` (xem §3 dưới đây; từ **Go 1.25** có `wg.Go(func(){…})`). | `[chạy]` · `[nguồn]` |
| 8 | Bài tập 2 "100 goroutine print ID — vì sao không theo thứ tự?" | Thứ tự in | Thứ tự **không được đảm bảo**. Một lần chạy (GOMAXPROCS=2) ghi id vào slice cho `[15 0 1 2 3 …]`: goroutine *tạo sau cùng* có thể chạy *đầu tiên* (scheduler đặt goroutine mới vào slot `runnext`). Chạy lại sẽ khác. Đặc biệt: từ **Go 1.22**, biến vòng lặp `i` là **mới ở mỗi vòng**, nên `go func(){ use(i) }()` in đúng id (trước 1.22 cả 100 goroutine có thể in cùng một giá trị). | `[chạy]` |
| 9 | Bài tập 3 `go tool pprof` xem số goroutine | Cách quan sát | Cách đơn giản nhất: `runtime.NumGoroutine()` (đã dùng: 100.001 khi có 100.000 goroutine + main). pprof cần import `net/http/pprof` hoặc `runtime/pprof`; chưa chạy ở bài này. | `[chạy]` · `[chưa chạy]` |
| 10 | §7 layout `pkg/` | "Public shared packages" | `internal/` được **trình biên dịch** bảo vệ (code ngoài module không import được); `pkg/` chỉ là quy ước cộng đồng và còn gây tranh cãi. Trang chính thức về layout module khuyên bắt đầu đơn giản và dùng `internal/`. | `[nguồn]` (go.dev/doc/modules/layout) — chưa mở lại ở đợt này |
| 11 | Bảng quyết định "WebAssembly: Go ⚠ Large" | Binary lớn | Binary Go hello-world native: **2,2 MB** (1,4 MB khi `-ldflags="-s -w"`) `[đo]`. Không đo WASM. | `[đo]` (native) |
| 12 | Lộ-trình "Startup <10ms" | Khởi động | Hello-world native chạy xong trong **2–5 ms** (5 lần chạy, gồm cả tạo process) — đúng bậc độ lớn; ứng dụng thực khởi động chậm hơn tùy khởi tạo (kết nối DB…). | `[đo]` |

## 2. Trực giác: Go "ít mà đủ"

Hãy coi Go như một **bộ dụng cụ nhỏ nhưng đồng bộ**: một cách viết vòng lặp (`for`), một cách xử lý lỗi (giá trị trả về), một công cụ format (`gofmt`) cho cả cộng đồng. Lý do thực dụng: một đội 200 người đọc code của nhau phải **ít phải đoán**. Đổi lại bạn sẽ thấy code Go hơi "lặp" (`if err != nil`). Đó là cái giá được chấp nhận để mọi luồng điều khiển đều **nhìn thấy được**.

```mermaid
flowchart TD
  G[Triết lý Go] --> S[Đơn giản hơn thông minh]
  G --> C[Composition thay vì inheritance]
  G --> E[Tường minh: lỗi là giá trị]
  S --> S1[25 keyword, 1 vòng lặp for, gofmt]
  C --> C1[interface ngầm + embedding]
  E --> E1[if err != nil, defer, errors.Is/As]
```

## 3. Chương trình goroutine đúng (chạy được, Go 1.24)

```go
package main

import (
	"fmt"
	"sync"
)

func main() {
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() { // từ Go 1.22: mỗi vòng có biến i riêng
			defer wg.Done()
			fmt.Println("goroutine", i)
		}()
	}
	wg.Wait() // chờ cả 5 xong, KHÔNG dùng Scanln/Sleep để "đoán" thời gian
}
// Go 1.25+: có thể viết gọn  wg.Go(func(){ fmt.Println("goroutine", i) })  [nguồn]
```
Gotcha hay gặp: gọi `wg.Add(1)` **bên trong** goroutine → có thể `Wait()` trả về quá sớm. Luôn `Add` **trước** `go`. (Go 1.25 thêm vet analyzer `waitgroup` bắt lỗi này `[nguồn]`.)

## 4. Cơ chế: goroutine rẻ vì sao?

```mermaid
flowchart LR
  subgraph Runtime Go
    P1[P: processor logic] --- M1[M: OS thread]
    P2[P] --- M2[M]
    Q[(Global/Local run queue<br/>G1 G2 G3 ... G100000)]
  end
  Q --> P1
  Q --> P2
```
- **G** (goroutine) khởi đầu chỉ **2 KB stack** và tự lớn khi cần → 100.000 G ≈ 255 MiB tổng (chứ không phải 100.000 × 1–2 MB như thread OS) `[đo]`.
- **P** = số "bộ xử lý logic" = `GOMAXPROCS` (ở máy này 2). **M** = thread OS thật. Scheduler ghép G lên P/M, nên blocking I/O không chiếm thread vô ích.
- **Từ Go 1.25**, trên Linux `GOMAXPROCS` mặc định **theo giới hạn CPU của cgroup** (Kubernetes CPU *limit*) thay vì số core của máy, và được cập nhật định kỳ `[nguồn]` — rất quan trọng khi chạy trong container; trước đó phải tự đặt hoặc dùng `automaxprocs`.
Chi tiết GMP: xem [[Go-Zero-To-Hero/Bai-36-Scheduler-GMP-Internals|Bài 36]].

## 5. Bẫy người mới & cách tránh

1. `fmt.Scanln()`/`time.Sleep` để "đợi goroutine" → dùng `WaitGroup` hoặc channel.
2. Quên rằng `main` kết thúc là **cả chương trình dừng**, kể cả goroutine chưa chạy xong.
3. Nghĩ goroutine = "miễn phí vô hạn": mỗi cái vẫn tốn ~2,7 KB + CPU lập lịch; goroutine **bị rò rỉ** (không bao giờ kết thúc) là bug thật — Go 1.26 thêm profile `goroutineleak` (thử nghiệm, bật bằng `GOEXPERIMENT=goroutineleakprofile`; dự kiến phổ biến ở 1.27 — theo release notes 1.27 đã GA) `[nguồn]`.
4. So sánh "Go nhanh hơn Java" một cách chung chung: Bài 59 (Rust vs Go) cho thấy kết quả phụ thuộc kiến trúc chứ không chỉ ngôn ngữ.

## 6. Go vs Java vs Rust — điều cần nhớ (đã đối chiếu)

| Khía cạnh | Go | Java | Rust |
|---|---|---|---|
| Đơn vị đồng thời | goroutine (2 KB khởi đầu `[đo]`) | virtual thread (Java 21+) | task (`async`) |
| Lỗi | giá trị trả về | exception | `Result` |
| Bộ nhớ | GC đồng thời, non-moving | GC (nhiều loại) | không GC |
| Phân phối | 1 binary tĩnh (2,2 MB hello `[đo]`) | JVM + jar | binary tĩnh |

## 7. Lab (làm trong 10 phút)

1. `mkdir lab && cd lab && go mod init example.com/lab` → xem `go.mod` ghi phiên bản nào.
2. Viết chương trình tạo 100.000 goroutine chờ trên một channel, in `runtime.NumGoroutine()` và `MemStats.StackInuse` (trước/sau). Bạn nên thấy ≈ 2 KB/goroutine.
3. Chạy `GODEBUG=gctrace=1 ./app` và đọc dòng `gc N @…: a+b+c ms clock`: **a và c là stop-the-world**, b là mark song song.
**Đáp án gợi ý bài tập gốc 2:** in thứ tự không cố định vì scheduler quyết định; muốn thứ tự, gom kết quả theo chỉ số (`out[i] = …`) hoặc dùng channel.

## 8. Tự kiểm tra
- [ ] Giải thích được vì sao "2 KB" chứ không phải "8 KB".
- [ ] Phân biệt pause GC và CPU dành cho GC.
- [ ] Biết dùng `WaitGroup` thay vì `Sleep`.
- [ ] Biết `GOMAXPROCS` thay đổi từ Go 1.25 trong container.

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** interface ngầm `Dog`→`Animal`; struct literal; đếm 25 keyword; 100K goroutine (stack 2.048 B/g, Sys +254,7 MiB); thứ tự 100 goroutine; `gctrace` (STW 0,006–0,083 ms); hello binary 2,2 MB / 1,4 MB stripped; `go mod init`.
> **Chưa chạy:** mọi thứ của Go 1.25–1.27 (toolchain không tải được), so sánh số liệu với Java, pprof, WASM.


> **Mục tiêu:** Hiểu triết lý thiết kế của Go, so sánh với Java và Rust, setup workspace chuẩn.

---

## 1. Triết lý của Go — "Simplicity is the prerequisite for reliability"

Go ra đời năm 2009 tại Google bởi Rob Pike, Ken Thompson, và Robert Griesemer. Họ muốn giải quyết 3 vấn đề cụ thể của Google:

```
┌─────────────────────────────────────────────────────────┐
│               VẤN ĐỀ GOOGLE CẦN GIẢI QUYẾT             │
├─────────────────────────────────────────────────────────┤
│                                                         │
│  1. Build time quá chậm (C++/Java với codebase lớn)     │
│     → Go: build trong vài giây dù codebase triệu dòng  │
│                                                         │
│  2. Quản lý dependency phức tạp                         │
│     → Go modules: go.mod — đơn giản, rõ ràng           │
│                                                         │
│  3. Concurrency khó viết đúng (thread + lock)           │
│     → Go: Goroutines + Channels (CSP model)             │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

**3 đặc trưng cốt lõi của Go:**
- **Simplicity over cleverness** — 25 keywords (Java có 51, C++ có ~90)
- **Composition over inheritance** — Không có class hierarchy, chỉ có interfaces + embedding
- **Explicit over implicit** — Error phải được xử lý rõ ràng, không có exceptions

---

## 2. Hình minh họa: Goroutine vs Thread vs Rust async

### Java: Thread-per-request (truyền thống)
```
┌──────────────────────────────────────────────────────┐
│                    JVM Process                        │
│                                                      │
│  Request 1 ──► [OS Thread 1] (1–2 MB stack)          │
│  Request 2 ──► [OS Thread 2] (1–2 MB stack)          │
│  Request 3 ──► [OS Thread 3] (1–2 MB stack)          │
│  ...                                                 │
│  Request N ──► [OS Thread N] (1–2 MB stack)          │
│                                                      │
│  ⚠ 10,000 requests = 10,000 threads = 10–20 GB RAM   │
│  ⚠ Context switching overhead (OS kernel)            │
└──────────────────────────────────────────────────────┘
```

### Rust: async/await với Tokio
```
┌──────────────────────────────────────────────────────┐
│                  Rust Process                         │
│                                                      │
│  Tokio Runtime (N OS threads = CPU cores)            │
│  ├── Thread 1: [Future A] [Future B] [Future C]      │
│  ├── Thread 2: [Future D] [Future E] [Future F]      │
│  └── Thread N: [Future G] ...                        │
│                                                      │
│  ✅ Explicit async/await — you control scheduling     │
│  ✅ Zero-cost abstractions                            │
│  ⚠ Steep learning curve (Pin, Waker, async traits)   │
└──────────────────────────────────────────────────────┘
```

### Go: Goroutines với M:N Scheduler
```
┌──────────────────────────────────────────────────────┐
│                    Go Process                         │
│                                                      │
│  Go Runtime Scheduler (GMP Model)                    │
│  ├── OS Thread (M1): runs Goroutine P from queue     │
│  ├── OS Thread (M2): runs Goroutine Q from queue     │
│  └── OS Thread (M3): runs Goroutine R from queue     │
│                                                      │
│  Goroutine Queue: [G1][G2][G3]...[G1,000,000]        │
│                                                      │
│  ✅ 10,000 goroutines = ~80 MB RAM (8KB stack each)  │
│  ✅ Go scheduler handles everything                   │
│  ✅ Không cần async/await — viết code sequential     │
└──────────────────────────────────────────────────────┘
```

**Đây là lý do Go "feel" đơn giản hơn Rust trong concurrency:**
- Rust: `async fn`, `await`, `Pin`, `Send + Sync bounds` — explicit mọi thứ
- Go: `go func()` — xong. Scheduler lo phần còn lại.

---

## 3. GC Model của Go — Khác Java ở điểm nào?

### Java GC (Stop-the-World)
```
Timeline: ──────────────────────────────────────────►

App:    [RUN ████████████][STOP ██][RUN ████████████][STOP ██]
GC:                       [  GC  ]                   [  GC  ]

⚠ "Stop the World" pause: 10ms đến vài giây
⚠ Unpredictable latency spikes
```

### Go GC (Tricolor Incremental Mark & Sweep)
```
Timeline: ──────────────────────────────────────────►

App:    [RUN ████████████████████████████████████████]
GC:     [ concurrent marking ........ sweep ........ ]

✅ GC chạy SONG SONG với application
✅ Pause time < 1ms (thường < 100µs)
✅ Không có "Stop the World" đáng kể
```

**Tại sao Go GC tốt hơn Java GC về latency?**
```
┌─────────────────────────────────────────────────────┐
│  Go GC dùng thuật toán Tricolor Marking:            │
│                                                     │
│  WHITE  = chưa thăm   ●                             │
│  GREY   = đang thăm   ◉  (trong worklist)           │
│  BLACK  = đã thăm     ◎  (reachable, giữ lại)       │
│                                                     │
│  Objects cuối cùng còn WHITE → unreachable → xóa   │
│                                                     │
│  Write barrier đảm bảo correctness khi GC chạy     │
│  song song với Goroutine mutating heap              │
└─────────────────────────────────────────────────────┘
```

---

## 4. Cú pháp đầu tiên — Java Dev sẽ ngạc nhiên điều gì?

### 4.1 Khai báo biến (Go đảo ngược kiểu so với Java)
```go
// Java
String name = "Bach";
int age = 30;

// Go — kiểu đứng SAU tên biến
var name string = "Bach"
var age int = 30

// Go — short declaration (phổ biến hơn)
name := "Bach"
age := 30
```

### 4.2 Không có constructor — dùng struct literal
```go
// Java
public class User {
    private String name;
    private int age;
    public User(String name, int age) { ... }
}
User u = new User("Bach", 30);

// Go — struct + literal, không có new/constructor
type User struct {
    Name string
    Age  int
}

u := User{Name: "Bach", Age: 30}
u2 := &User{Name: "Linh", Age: 25} // pointer to User
```

### 4.3 Interface — Implicit, không cần "implements"
```go
// Java — explicit
class Dog implements Animal {
    @Override
    public String Sound() { return "Woof"; }
}

// Go — IMPLICIT: struct tự động thỏa interface nếu có đủ methods
type Animal interface {
    Sound() string
}

type Dog struct{}

func (d Dog) Sound() string { return "Woof" }

// Dog tự động implements Animal — không cần khai báo!
var a Animal = Dog{} // ✅ hoạt động
```

### 4.4 Error handling — Không có try/catch
```go
// Java
try {
    String content = Files.readString(Path.of("file.txt"));
} catch (IOException e) {
    log.error("Failed: {}", e.getMessage());
}

// Go — error là giá trị trả về
content, err := os.ReadFile("file.txt")
if err != nil {
    log.Printf("Failed: %v", err)
    return
}
// dùng content ở đây
```

**Tại sao Go chọn cách này?**
```
┌────────────────────────────────────────────────────────┐
│  Java Exceptions:                                      │
│  ├── Checked exception: phải declare hoặc catch        │
│  ├── Unchecked exception: có thể bỏ qua (nguy hiểm!)  │
│  └── Exception là control flow — khó trace             │
│                                                        │
│  Go Error Values:                                      │
│  ├── Error là giá trị bình thường — buộc xử lý        │
│  ├── Compiler không enforce, nhưng convention mạnh     │
│  └── Dễ trace, không có "hidden exception paths"       │
└────────────────────────────────────────────────────────┘
```

---

## 5. Go vs Rust — Khi nào dùng cái nào?

```
┌─────────────────────────────────────────────────────────────┐
│                   DECISION MATRIX                           │
├───────────────────────┬────────────┬────────────────────────┤
│ Use case              │    Go      │        Rust            │
├───────────────────────┼────────────┼────────────────────────┤
│ REST API / Microservice│  ✅ Best   │  ✅ Good               │
│ CLI tools             │  ✅ Great   │  ✅ Great              │
│ Systems programming   │  ❌ Limited │  ✅ Best               │
│ Game engine           │  ❌         │  ✅                    │
│ Embedded / no std     │  ❌         │  ✅ Best               │
│ WebAssembly           │  ⚠ Large   │  ✅ Small binary       │
│ Team productivity     │  ✅ High    │  ⚠ Lower              │
│ Hire-ability          │  ✅ Easy    │  ⚠ Harder             │
│ PDMS-like project     │  ✅ Great   │  ✅ Great              │
└───────────────────────┴────────────┴────────────────────────┘

Go = Productivity + Simplicity + Good performance
Rust = Control + Safety + Maximum performance
```

---

## 6. Setup Workspace

### 6.1 Cài đặt Go
```bash
# Trên EndeavourOS (Arch-based)
sudo pacman -S go

# Kiểm tra
go version  # go version go1.22.x linux/amd64

# Cấu hình GOPATH (thường không cần với Go modules)
export GOPATH=$HOME/go
export PATH=$PATH:$GOPATH/bin
```

### 6.2 Tạo project đầu tiên
```bash
mkdir go-zero-to-hero && cd go-zero-to-hero
go mod init github.com/bach/go-zero-to-hero
```

Cấu trúc `go.mod`:
```
module github.com/bach/go-zero-to-hero

go 1.22
```

### 6.3 Neovim setup cho Go
```bash
# Cài gopls (Go Language Server)
go install golang.org/x/tools/gopls@latest

# Trong NvChad, mason sẽ auto-detect gopls
# Thêm vào mason-lspconfig:
# "gopls", "golangci-lint"

# Formatter
go install mvdan.cc/gofumpt@latest
```

### 6.4 Hello World
```go
// main.go
package main

import "fmt"

func main() {
    fmt.Println("Chào từ Go!")
    
    // Goroutine đầu tiên
    go func() {
        fmt.Println("Tôi chạy trong goroutine!")
    }()
    
    // Đợi goroutine (sẽ học Channel ở Bài 3)
    fmt.Scanln()
}
```

```bash
go run main.go
go build -o app main.go  # build binary
./app
```

---

## 7. Cấu trúc thư mục chuẩn (Standard Layout)

```
my-service/
├── cmd/
│   └── server/
│       └── main.go          # Entry point
├── internal/
│   ├── domain/              # Business entities
│   ├── usecase/             # Business logic
│   ├── repository/          # Data access
│   └── delivery/
│       └── http/            # HTTP handlers (Gin/Echo/Fiber)
├── pkg/                     # Public shared packages
│   ├── logger/
│   └── config/
├── migrations/              # SQL migrations
├── docker/
│   └── Dockerfile
├── go.mod
├── go.sum
└── README.md
```

**So sánh với Java Spring Boot:**
```
Spring Boot                  Go (Clean Architecture)
─────────────────────────    ─────────────────────────
src/main/java/.../           cmd/server/main.go
  controller/                internal/delivery/http/
  service/                   internal/usecase/
  repository/                internal/repository/
  entity/                    internal/domain/
  config/                    pkg/config/
```

---

## 8. Quick Reference: Go vs Java vs Rust

```go
// ─── GOROUTINE vs Thread vs Tokio Task ───

// Java (Virtual Thread - Project Loom)
Thread.ofVirtual().start(() -> handleRequest(req));

// Rust (Tokio)
tokio::spawn(async move { handle_request(req).await });

// Go (Goroutine)  ← ĐƠN GIẢN NHẤT
go handleRequest(req)

// ─── CHANNEL vs BlockingQueue vs Channel ───

// Java
BlockingQueue<String> q = new LinkedBlockingQueue<>();
q.put("message");
String msg = q.take();

// Go
ch := make(chan string, 1)
ch <- "message"
msg := <-ch

// ─── DEFER vs try-finally vs Drop ───

// Java
try {
    conn = getConnection();
    // use conn
} finally {
    conn.close();
}

// Go — CLEAN HƠN NHIỀU
conn := getConnection()
defer conn.Close()  // tự động gọi khi function return
// use conn

// Rust — Drop trait tự động
{
    let conn = get_connection();
    // use conn
} // conn.drop() tự gọi khi out of scope
```

---

## 9. Tổng kết Bài 1

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Go = Simplicity first, performance second        │
│  ✅ Goroutines nhẹ hơn Thread 100-1000x             │
│  ✅ GC concurrent — latency < 1ms                   │
│  ✅ Interface implicit — composition over inherit.  │
│  ✅ Error là giá trị, không phải exception          │
│  ✅ defer thay thế try-finally                      │
│  ✅ 25 keywords — ít hơn Java (51) và C++ (~90)     │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-2-Syntax-Types-Structs|Bài 2: Syntax, Types, Structs & Methods]]

---

**Bài tập:**
1. Tạo `go-zero-to-hero` module, viết `main.go` khởi động HTTP server đơn giản bằng `net/http` thuần
2. Tạo 100 goroutine, mỗi goroutine print ID của nó. Quan sát thứ tự in — tại sao không theo thứ tự?
3. Dùng `go tool pprof` để xem goroutine count

---
*Tags: #go #golang #concurrency #goroutine #mindset #zero-to-hero*

---

## Addendum 2026 — Java Virtual Threads có "bắt kịp" Go chưa?

> Phần trên mô tả Java theo mô hình OS Thread truyền thống. Nhưng từ **Java 21 (LTS)**, Project Loom đã GA với **Virtual Threads** — cơ chế gần giống goroutine hơn nhiều. Dưới đây là update quan trọng.

```
┌──────────────────────────────────────────────────────┐
│       JVM — Virtual Threads (Java 21+ Loom)          │
│                                                      │
│  ForkJoinPool (carrier threads = CPU cores)          │
│  ├── Carrier 1: [VT-A running] [VT-B,C parked]      │
│  └── Carrier 2: [VT-D running] [VT-E parked]        │
│                                                      │
│  VT blocks on I/O → unmount từ carrier              │
│  → carrier chạy VT khác → I/O xong → remount VT     │
│                                                      │
│  ✅ 10,000 VTs ≈ 1–4 GB heap (vs 10–20 GB threads)  │
│  ✅ Blocking code = non-blocking behavior!           │
│  ✅ Zero code change khi migrate legacy Java!        │
│     spring.threads.virtual.enabled=true ← 1 dòng    │
│  ⚠ Pinning: synchronized block giữ carrier bị block │
│  ⚠ JVM baseline: ~200–500MB (Go binary: ~10MB)      │
└──────────────────────────────────────────────────────┘
```

### So sánh nhanh sau khi có VT

| Criterion | Go Goroutine | Java VT | Rust Async |
|---|---|---|---|
| Throughput | ★★★★ | ★★★☆ | ★★★★★ |
| Memory/task | ~4–8 KB | ~heap alloc | ~smallest |
| Container size | ~10 MB | ~200–500 MB | ~5 MB |
| Startup time | <100ms | 2–10s | <100ms |
| Pinning risk | ✅ None | ⚠ Real | ✅ None |
| Legacy migration | ❌ Rewrite | ✅ Zero-change | ❌ Rewrite |
| Code simplicity | `go func()` | familiar Java | `async/await` |

### Verdict thẳng thắn

```
Virtual Threads KHÔNG "better" hơn Goroutines — chúng giải quyết
bài toán KHÁC NHAU với trade-off khác nhau:

VT wins:  Legacy Java migration, JPA/JDBC ecosystem, Java-only team
Go wins:  Container-native, startup time, no pinning, simplicity
Rust wins: Maximum performance, no GC, embedded/real-time
```

📖 **Full analysis với benchmarks, code comparison, pinning deep-dive:**
[[Deep-Dive-VirtualThreads-vs-Goroutines-vs-RustAsync|🔗 Deep Dive: Virtual Threads vs Goroutines vs Rust Async]]
