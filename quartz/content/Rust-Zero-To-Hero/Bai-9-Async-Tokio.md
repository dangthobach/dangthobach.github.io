---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
tags: [rust, async, tokio, future, select, channels, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-5-Lifetimes, Bai-6-Generics-Traits-Advanced, Bai-7-Closures-Iterators, Bai-8-Smart-Pointers-Error-Design]
---

# Bài 9: Async/Await & Tokio — Engine Của Web App

> [!info] Version badge
> Mọi ví dụ **chạy thật trên Rust 1.97.0, Edition 2024 với Tokio 1.55.0** (`features = ["full", "test-util"]`; `cargo add` ngày 22/12/2026) kèm thông báo lỗi/panic thật. Mốc std liên quan: `Waker::noop` (1.85), `async` closures (1.85), `async fn` trong trait (1.75). Số đo hiệu năng là **sandbox 2 core, một lần chạy** — chỉ để thấy bậc độ lớn.

> [!abstract] Mục tiêu học
> 1. Hiểu `async fn` = **state machine lười** (`Future`), được **poll** bởi runtime; biết vì sao "không `.await` thì không chạy".
> 2. Phân biệt **concurrency vs parallelism** trong Tokio; dùng đúng `join!`, `try_join!`, `spawn`, `JoinSet`.
> 3. Nắm **cancellation** (drop = hủy), **cancel safety** của `select!`, và `abort`.
> 4. Chọn đúng kênh `mpsc/oneshot/broadcast/watch`; biết hành vi khi đầy/đóng/tụt hậu.
> 5. **Không bao giờ chặn executor**; biết `spawn_blocking`, `Semaphore`, `timeout`.
> 6. Đọc được `E0728`, `E0373` (async block), "future cannot be sent between threads safely", `E0733`, `E0752`.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]] (`'static`, `move`), [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]] (`Send`/`Sync`, `Arc`, `Mutex`).

Chào Chuyên gia Java. Đây là bài quan trọng nhất trước khi bước vào Axum. Tokio là Spring WebFlux Reactor của Rust — nhưng được bake vào language thay vì là library add-on.

> [!bug] Đính chính (quan trọng cho mô hình tư duy)
> Câu trên dễ gây hiểu nhầm. Chính xác: **cú pháp `async/await` và trait `Future` nằm trong ngôn ngữ/std**, nhưng **runtime thì KHÔNG** — Rust std **không có executor/reactor**. **Tokio là một thư viện** (crate) cung cấp runtime, timer, I/O bất đồng bộ, kênh…; nó là lựa chọn mặc định de-facto (còn `async-std`/`smol`/`glommio` …). Vì vậy `async fn main` **không biên dịch được** nếu không có runtime: `E0752: main function is not allowed to be async` (đã chạy) — `#[tokio::main]` là macro bọc nó. Và nó cũng *không giống Reactor*: bạn viết code **tuần tự trông như đồng bộ** (`.await`), không phải chuỗi toán tử `flatMap`.

---

## 0. Bức tranh lớn

```mermaid
flowchart LR
    subgraph Lang["Ngôn ngữ / std"]
        AF["async fn / async {}<br/>→ state machine"] --> FT["trait Future::poll"]
    end
    subgraph Tokio["Thư viện Tokio"]
        EX["Executor<br/>(work-stealing, N worker)"] --> RE["Reactor (epoll/kqueue)<br/>+ Timer wheel"]
        EX --> BP["Blocking pool<br/>(spawn_blocking)"]
    end
    FT -- "task = Future + trạng thái" --> EX
    RE -- "Waker.wake()" --> EX
```

Vòng đời một task: **spawn → poll → (Pending: đăng ký Waker) → I/O/timer sẵn sàng → Waker đánh thức → poll lại → … → Ready**.

---

## 1. Tại Sao Async? — Vấn Đề Của Thread-Per-Request

```
Java truyền thống (Tomcat):
Request → Thread → [block chờ DB 50ms] → Response
                   ↑ Thread nằm ngủ, không làm gì
1000 concurrent requests = 1000 threads = ~1GB RAM

Java Virtual Threads (Loom):
Request → VThread → [mount, unmount khi block] → Response
Tốt hơn, nhưng vẫn là preemptive scheduling

Rust Tokio:
Request → Task → [yield khi .await] → Response
Task siêu nhẹ (~KB), cooperative scheduling, M:N model
```

> [!bug] Đính chính hai chỗ trong sơ đồ trên
> 1. **"1000 thread = ~1GB RAM"** chỉ là ước lượng thô: stack mặc định của thread Java ≈ 1 MiB trên Linux 64-bit nhưng phần lớn là bộ nhớ ảo *được đặt trước (reserved)*, RSS thực tế thấp hơn; chi phí lớn thật là **context switch + scheduler của OS**. Đã đo trên sandbox này: tạo 2.000 thread OS ngủ 50 ms mất ≈ 230 ms tổng.
> 2. **Virtual thread "vẫn là preemptive scheduling"** — không chính xác. Virtual thread của Loom được **JVM lập lịch** trên một pool carrier thread và **unmount khi gặp thao tác chặn** (I/O, `Lock`, `sleep`…) chứ không bị chia lát thời gian (theo tài liệu JEP 444 — chưa mở lại trong phiên này). Về "pinning" khi `synchronized`: **JEP 491 (JDK 24) đã loại bỏ** nguyên nhân chính (đã tra cứu: JEP 491 "Synchronize Virtual Threads without Pinning", Release 24). Tức Loom và Tokio **giống nhau về triết lý** (nhiều tác vụ nhẹ trên ít thread); khác ở chỗ **Tokio yêu cầu bạn đánh dấu điểm nhường (`.await`) tường minh**, còn Loom làm trong suốt (code blocking cũ vẫn dùng được).

Đã đo (Tokio 1.55, release): **100.000 task** mỗi task `sleep(50ms)` hoàn tất trong ≈ **150 ms** wall (mục 14).

---

## 2. `Future` Trait — Polling Model

```rust
pub trait Future {
    type Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output>;
}

pub enum Poll<T> {
    Ready(T),   // computation complete
    Pending,    // not ready yet, will notify via Waker
}
```

**Tại sao Polling?** Không cần thread per task. Runtime poll Future → Pending → suspend → khi I/O ready, Waker thức dậy task → poll lại → Ready.

**Bạn không cần implement `Future` manually.** `async fn` tự biên dịch thành state machine implement `Future`.

```rust
// Bạn viết:
async fn fetch_user(id: i64) -> User { ... }

// Compiler tạo ra (tương đương):
fn fetch_user(id: i64) -> impl Future<Output = User> {
    FetchUserFuture { id, state: State::Init }
}
```

### 2.1 Tự cài một Future để thấy cơ chế (đã chạy thật)

```rust
struct Countdown { n: u32, polls: u32 }
impl Future for Countdown {
    type Output = u32;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<u32> {
        self.polls += 1;
        if self.n == 0 { Poll::Ready(self.polls) }
        else { self.n -= 1; cx.waker().wake_by_ref(); Poll::Pending }   // "gọi lại tôi nhé"
    }
}
// Driver tối giản dùng Waker::noop() (1.85): lặp poll đến khi Ready
// Countdown{n:3} → Ready(4) sau đúng 4 lần poll  (3 lần Pending + 1 lần Ready)
```
`wake_by_ref()` là cách future nói "hãy poll tôi lần nữa". Nếu future trả `Pending` mà **không** đăng ký waker nào, task sẽ **treo mãi** — lỗi kinh điển khi tự viết future.

### 2.2 Future là **lười** (lazy) — khác `CompletableFuture`

```rust
let fut = fetch(50, 1);          // KHÔNG chạy gì. Đã đo: tạo xong < 5 ms
let v = fut.await;               // giờ mới chạy; đã trôi ≥ 50 ms
```
Quên `.await` ở câu lệnh: `async fn g() { f(); }` → `warning: unused implementer of Future that must be used` — *futures do nothing unless you `.await` or poll them* (đã chạy). Gán vào biến kiểu giá trị: `let x: i32 = f();` → `E0308 mismatched types` — *consider `await`ing on the `Future`*.

Java `CompletableFuture.supplyAsync(...)` thì **đã chạy ngay** khi tạo (eager). Rust: **chưa chạy cho đến khi được poll**. Đây là lý do `tokio::spawn` tồn tại — nó đưa future vào executor để nó *tự* được poll.

### 2.3 Kích thước future = các biến sống qua `.await`

```
size_of_val(async fn trả 1, không await)                    = 1 byte
size_of_val(giữ [u8; 4096] sống qua .await)                 = 4120 byte
size_of_val(tính len trong khối { } rồi mới .await)         = 32 byte
size_of_val(hai lần .await liên tiếp)                       = 24 byte
```
(Đã đo.) State machine phải **lưu mọi biến còn sống tại điểm `.await`**. Mảng lớn trên "stack" của async fn thành **bộ nhớ của future**, bị **sao chép/di chuyển** mỗi lần chuyển giao future. Mẹo: thu hẹp phạm vi trong khối `{ … }` để biến chết **trước** `.await`, hoặc `Box` dữ liệu lớn. Cảnh báo tương tự `Vec` lớn trong async: dữ liệu ở heap nên chỉ tốn 24 byte.

---

## 3. `async/await` — Syntax Chính

```rust
// async fn → trả về Future, KHÔNG chạy ngay
async fn fetch_data() -> Result<String, AppError> {
    let response = reqwest::get("https://api.example.com/data")
        .await?;  // yield point — task suspended cho đến khi response ready
    let text = response.text().await?;
    Ok(text)
}

// .await "unwrap" Future → chờ completion, nhưng không block thread
async fn process() {
    let data = fetch_data().await; // cooperative yield, không block OS thread
}
```

**`.await` chỉ hoạt động trong `async` context.** Đây là lý do async "lây lan" — async fn chỉ có thể gọi từ async fn khác hoặc từ runtime.

Lỗi thật: `fn main() { let _x = f().await; }` → `E0728: await is only allowed inside async functions and blocks`.

### 3.1 Async đệ quy cần `Box::pin`

```rust
async fn fib(n: u32) -> u32 { if n < 2 { n } else { fib(n - 1).await + fib(n - 2).await } }
```
> `E0733: recursion in an async fn requires boxing` — *a recursive `async fn` call must introduce indirection such as `Box::pin` to avoid an infinitely sized future*. Vì kích thước future gồm future con → vô hạn. Sửa: `fn fib(n: u32) -> Pin<Box<dyn Future<Output = u32> + Send>> { Box::pin(async move { … }) }`.

### 3.2 Async block/closure

`async move { … }` tạo một future ẩn danh; `tokio::spawn(async { println!("{:?}", v) })` (không `move`) → **`E0373: async block may outlive the current function, but it borrows v`** (*async blocks are not executed immediately and must either take a reference or ownership*) — cùng họ lỗi với closure ở [[Rust-Zero-To-Hero/Bai-7-Closures-Iterators|Bài 7]]. Sửa: `async move`.

---

## 4. Tokio Runtime

```rust
// Cách 1: macro — dùng cho main và tests
#[tokio::main]
async fn main() {
    // async context bắt đầu từ đây
    let result = do_something().await;
}

// Cách 2: explicit runtime — cho advanced control
let rt = tokio::runtime::Builder::new_multi_thread()
    .worker_threads(4)
    .enable_all()
    .build()
    .unwrap();

rt.block_on(async { do_something().await });
```

**Multi-thread vs Current-thread:**
- `#[tokio::main]` → multi-thread runtime (default, dùng N CPU cores)
- `#[tokio::test]` → current-thread runtime (single-thread cho tests)

### 4.1 Hệ quả của hai kiểu runtime (đã chạy)

| | multi-thread | current-thread |
|---|---|---|
| Số worker | N core (mặc định) | 1 |
| `tokio::spawn` đòi | future `Send + 'static` | `Send + 'static` (vẫn), nhưng `spawn_local` trong `LocalSet` **không** đòi `Send` |
| Chặn 1 task | chỉ ảnh hưởng 1 worker | **toàn bộ** runtime đứng |
| Dùng cho | server | test, tool CLI, nhúng |

**Test thời gian không cần chờ thật** (cần feature `test-util`):
```rust
#[tokio::test(start_paused = true)]
async fn paused_time() {
    let t = tokio::time::Instant::now();
    sleep(Duration::from_secs(3600)).await;          // "ngủ" 1 giờ trong 0 giây thật
    assert!(t.elapsed() >= Duration::from_secs(3600));
}   // đã chạy: ok, finished in 0.00s
```
Rất hữu ích để test timeout/retry/backoff mà không làm test chậm hay flaky.

> [!tip] Chỉ một runtime cho cả chương trình
> `Runtime::new().unwrap().block_on(..)` **bên trong** runtime đang chạy → panic: *"Cannot start a runtime from within a runtime. This happens because a function (like `block_on`) attempted to block the current thread while the thread is being used to drive asynchronous tasks."* (đã chạy). Tạo runtime phụ chỉ ở thread **khác** (ví dụ trong `spawn_blocking`), hoặc tốt hơn: không cần runtime thứ hai — dùng `.await`.

---

## 5. `tokio::spawn` — Concurrent Tasks

```rust
// spawn tạo independent task — chạy concurrent với current task
async fn handle_request() {
    // Parallel execution:
    let task1 = tokio::spawn(fetch_user(1));
    let task2 = tokio::spawn(fetch_orders(1));
    
    // Await cả hai — chạy song song không phải tuần tự
    let (user, orders) = tokio::join!(task1, task2);
    // Tổng thời gian = max(t_user, t_orders), không phải t_user + t_orders
}

// JoinHandle — await kết quả
let handle: JoinHandle<String> = tokio::spawn(async {
    "result".to_string()
});
let result = handle.await.unwrap(); // JoinError nếu task panicked
```

**`tokio::join!` vs sequential await:**
```rust
// Sequential — 200ms total (100 + 100)
let a = fetch_a().await; // 100ms
let b = fetch_b().await; // 100ms

// Concurrent — 100ms total
let (a, b) = tokio::join!(fetch_a(), fetch_b());

// Đây là pattern cực kỳ phổ biến trong web handlers
```

Đã đo thật: tuần tự ≈ **200 ms**, `join!` ≈ **100 ms**.

### 5.1 Phân biệt `join!` và `spawn` (hay bị trộn)

| | `join!(a, b)` | `spawn(a)` rồi await handle |
|---|---|---|
| Chạy trên | **cùng một task** (poll xen kẽ) | **task riêng**, có thể ở worker khác (song song thật) |
| Ràng buộc | không cần `'static`/`Send` | `Send + 'static` |
| Hủy | drop `join!` ⇒ hủy cả hai | drop **JoinHandle không hủy** task (xem 5.2) |
| Panic | lan ra task cha | bị bắt thành `Err(JoinError)` |
| Chi phí | rất nhỏ | cấp phát task |

> [!bug] Đính chính nhỏ
> Trong ví dụ gốc, `tokio::join!(task1, task2)` được dùng sau `spawn`: **các task đã chạy song song ngay từ lúc `spawn`**; `join!` ở đây chỉ để *đợi* cả hai. Kết quả là `(Result<User, JoinError>, Result<Orders, JoinError>)` — phải xử lý `JoinError` (đã chạy: `join handles: Ok(1) Ok(2)`). Cũng nên nhớ `join!` **không** giúp song song CPU (cùng task, cùng thread): để chia tải CPU phải `spawn`.

`try_join!` dừng sớm khi có lỗi: `try_join!(Ok(1), Err("fail"))` → `Err("fail")` (đã chạy) — hợp để gọi nhiều service song song và hủy phần còn lại khi một cái lỗi.

### 5.2 Hủy bỏ (cancellation): **drop = hủy**, nhưng `JoinHandle` thì không

- Drop một **future** (chưa xong) ⇒ nó bị hủy tại điểm `.await` gần nhất; các biến cục bộ được `Drop` bình thường. Đã chạy: `timeout(20ms, async { let _g = G("guard…"); sleep(5s).await })` → in `drop guard in timed-out future`, trả `Err`.
- Drop **`JoinHandle`** ⇒ task **tách ra (detach)**, tiếp tục chạy. Đã chạy: sau `drop(spawn(…))` cờ vẫn được đặt sau 20 ms (`task still ran: true`).
- Muốn hủy task đã spawn: `handle.abort()` (đã chạy: `is_cancelled = true`), hoặc dùng `JoinSet`/`CancellationToken` (Bài 9b).

### 5.3 `JoinSet` — nhóm task, bắt panic riêng từng task (đã chạy)

```rust
let mut set = JoinSet::new();
for i in 0..4u64 { set.spawn(async move { if i == 2 { panic!("task {i} boom"); } sleep(10 * (4 - i) ms).await; i }); }
while let Some(r) = set.join_next().await { match r { Ok(v) => ok.push(v), Err(e) => println!("is_panic={}", e.is_panic()) } }
// ok = [0, 1, 3], failed = 1  — một task panic KHÔNG làm sập các task khác
```
Đây là lời giải thực dụng cho bài tập 1 (`fetch_parallel`): `JoinSet` + `join_next` trả kết quả **theo thứ tự hoàn thành**; drop `JoinSet` ⇒ **hủy** toàn bộ task còn lại (khác `Vec<JoinHandle>`).

---

## 6. `tokio::spawn_blocking` — CPU-bound Work

```rust
// Đừng bao giờ block trong async context:
async fn bad_handler() {
    let result = heavy_cpu_computation(); // BLOCKS executor thread!
    // Các requests khác bị queue trong lúc này
}

// Đúng: offload sang blocking thread pool
async fn good_handler() {
    let result = tokio::task::spawn_blocking(|| {
        heavy_cpu_computation() // chạy trên separate blocking thread
    }).await.unwrap();
}
```

**Quy tắc:** Bất kỳ operation nào > vài microseconds mà không dùng `.await` → `spawn_blocking`.

### 6.1 Chặn executor trông như thế nào (đã đo, `current_thread`)

Một task "ticker" ngủ 10 ms × 5 lần; task khác gọi `std::thread::sleep(100ms)`:

| Cách ngủ | Khoảng cách giữa các tick (ms) |
|---|---|
| `std::thread::sleep` trong async | `[100, 11, 11, 11, 11]` ← **tick đầu bị trễ cả 100 ms** |
| `tokio::time::sleep` | `[11, 11, 11, 11, 11]` |

Đây là **latency spike** mà bạn sẽ thấy ở production khi lỡ gọi code chặn. Trên multi-thread runtime nó chỉ chặn 1 worker nhưng khi vài request cùng gặp, **mọi worker bị kẹt** → p99 tăng vọt.

### 6.2 Tinh chỉnh quy tắc

- **I/O chặn không có phiên bản async** (đọc file bằng `std::fs`, thư viện DB đồng bộ, `Mutex::lock` chờ lâu) → `spawn_blocking`.
- **CPU nặng kéo dài** (nén, băm mật khẩu, parse Excel lớn — PDMS!) → `spawn_blocking` **hoặc tốt hơn** một pool riêng như `rayon` để không làm cạn blocking pool (mặc định tối đa 512 thread; chưa kiểm chứng giá trị trong 1.55). Task `spawn_blocking` **không hủy được** khi đã chạy (`abort` chỉ hiệu lực nếu chưa bắt đầu).
- "> vài microseconds" là heuristic; tài liệu Tokio khuyến nghị đừng giữ executor quá ~10–100 µs giữa hai điểm `.await` (chưa kiểm chứng số) — nếu vòng lặp dài mà không có điểm await, chèn `tokio::task::yield_now().await` định kỳ.
- Đã chạy: `spawn_blocking(|| (0..1_000_000u64).sum())` → `499999500000`.

---

## 7. Tokio Channels

### `mpsc` — Multi-Producer Single-Consumer
```rust
use tokio::sync::mpsc;

let (tx, mut rx) = mpsc::channel::<String>(100); // buffer size 100

// Producer (có thể clone tx cho nhiều task)
let tx2 = tx.clone();
tokio::spawn(async move {
    tx.send("message 1".to_string()).await.unwrap();
});
tokio::spawn(async move {
    tx2.send("message 2".to_string()).await.unwrap();
});

// Consumer
while let Some(msg) = rx.recv().await {
    println!("Received: {}", msg);
}
```

### `oneshot` — Single Response
```rust
use tokio::sync::oneshot;

// Dùng cho request-response pattern trong nội bộ
let (tx, rx) = oneshot::channel::<Result<User, AppError>>();

tokio::spawn(async move {
    let user = db_fetch_user(id).await;
    tx.send(user).ok();
});

let result = rx.await.unwrap();
```

### `broadcast` — Fan-out
```rust
use tokio::sync::broadcast;

let (tx, _) = broadcast::channel::<Event>(100);

// Mỗi subscriber tự clone receiver
let mut rx1 = tx.subscribe();
let mut rx2 = tx.subscribe();

tx.send(Event::UserCreated(user_id)).unwrap();

// rx1 và rx2 đều nhận được message
```

### `watch` — State Sharing (Config, Feature Flags)
```rust
use tokio::sync::watch;

let (tx, rx) = watch::channel(Config::default());

// Chỉ giá trị mới nhất được giữ — perfect cho config
tokio::spawn(async move {
    loop {
        let new_config = reload_config().await;
        tx.send(new_config).unwrap();
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
});

// Consumers
let config = rx.borrow().clone();
```

### 7.1 Bảng chọn kênh + hành vi biên (đã chạy thật)

| Kênh | Số gửi → nhận | Khi đầy | Khi đóng | Lưu ý |
|---|---|---|---|---|
| `mpsc::channel(n)` | N → 1 | `send().await` **chờ** (backpressure); `try_send` → `Err("no available capacity")` | Hết sender → `recv()` trả **`None`** (vòng `while let` kết thúc); mất receiver → `send` trả `Err("channel closed")` | **luôn dùng kênh có giới hạn**; `unbounded_channel` dễ OOM |
| `oneshot` | 1 → 1, một giá trị | — | sender bị drop trước khi gửi → `rx.await` = `Err("channel closed")` | request/response nội bộ |
| `broadcast(n)` | N → N, **mọi** receiver nhận | Receiver chậm bị **tụt hậu**: `recv()` trả `Err("channel lagged by 2")` rồi tiếp tục từ tin còn lại | không receiver: `send` → `Err("channel closed")` | phải xử lý `Lagged` |
| `watch` | N → N, **chỉ giá trị mới nhất** | ghi đè | không receiver: `send` → `Err`, dùng **`send_replace`** để luôn ghi | config, cờ tắt máy |

Thí nghiệm `broadcast` (capacity 2, gửi 4 tin `1..4` trước khi nhận): `r1.recv()` → `Err(lagged by 2)` rồi `Ok(3)`; `r2` cũng `Err(lagged by 2)` — tức **mất tin 1, 2**. Với `watch`: gửi 2 rồi 3 → người nhận thấy **3** (đã chạy: `latest = 3`, sau `borrow_and_update` thì `has_changed = false`).

> [!bug] Pitfall bản gốc: `watch::send(...).unwrap()` trong vòng lặp
> Nếu **tất cả receiver đã bị drop**, `tx.send(..)` trả `Err` và `unwrap()` **panic** task nền. Dùng `tx.send_replace(new)` (không bao giờ lỗi, trả giá trị cũ) hoặc xử lý `Err` để thoát vòng lặp.
> Và `rx.borrow()` giữ **khóa đọc** — **không giữ qua `.await`**; `borrow().clone()` như bản gốc là đúng. Bẫy borrow khi in: `println!("{} {:?}", *rx.borrow_and_update(), rx.has_changed())` → `E0502` (Ref tạm còn sống trong biểu thức) — tách ra biến cục bộ.

---

## 8. `tokio::select!` — Race Multiple Futures

```rust
use tokio::time::{sleep, Duration};

// Chạy và lấy kết quả của future nào complete trước
tokio::select! {
    result = fetch_from_primary() => {
        println!("Primary responded: {:?}", result);
    }
    result = fetch_from_secondary() => {
        println!("Fallback responded: {:?}", result);
    }
    _ = sleep(Duration::from_millis(500)) => {
        println!("Timeout!");
    }
}
```

**Pattern phổ biến: Graceful shutdown**
```rust
loop {
    tokio::select! {
        Some(request) = incoming.recv() => {
            handle(request).await;
        }
        _ = shutdown_signal() => {
            println!("Shutting down...");
            break;
        }
    }
}
```

### 8.1 Cái bẫy lớn nhất: **cancel safety**

Khi một nhánh `select!` thắng, **các future ở nhánh còn lại bị drop (hủy)** ngay tại điểm await của chúng. Nếu future đó đã làm dở việc có tác dụng phụ, **tiến độ mất**.

Thí nghiệm (đã chạy): `work` đẩy `0,1,2,3,4` vào `progress` mỗi 30 ms; `select!` với `sleep(70ms)` → thắng ở nhánh timeout; `progress = [0, 1, 2]` → **công việc bị cắt giữa chừng**, các bước 3–4 **không bao giờ chạy**, không có rollback. Với I/O thực (ghi nửa gói, đọc nửa frame) hậu quả nặng hơn nhiều.

| Hoạt động | Cancel-safe trong `select!`? |
|---|---|
| `mpsc::Receiver::recv()`, `broadcast::recv()`, `watch::changed()` | ✅ (tài liệu Tokio ghi rõ; đã chạy `recv` trong `select!`, nhận đủ `[1, 2]`) |
| `sleep`, `timeout` | ✅ |
| `read_exact`, `read_line`, `write_all` trên stream | ❌ có thể mất dữ liệu đã đọc/ghi dở (xem tài liệu từng hàm — có phần "Cancel safety") |
| Future bạn tự viết có trạng thái trong biến cục bộ | ❌ trừ khi bạn thiết kế |

**Cách an toàn:** đặt future cần bảo toàn tiến độ **ngoài** `select!` rồi poll bằng tham chiếu: `let mut work = std::pin::pin!(work); loop { select! { _ = &mut work => break, _ = tick.tick() => … } }` — future không bị drop khi nhánh khác thắng.

### 8.2 Công bằng nhánh

`select!` chọn **ngẫu nhiên** giữa các nhánh sẵn sàng (đã chạy: 1000 lần với hai nhánh luôn sẵn sàng → `a=511, b=489`) để tránh đói. Cần ưu tiên theo thứ tự (ví dụ kiểm tra tín hiệu tắt máy **trước**): `select! { biased; … }` — đã chạy: nhánh đầu thắng 100/100. Đổi lại phải tự đảm bảo nhánh sau không bị đói.

---

## 9. Timeout Pattern

```rust
use tokio::time::{timeout, Duration};

// Wrap bất kỳ future nào với timeout
match timeout(Duration::from_secs(5), fetch_user(id)).await {
    Ok(Ok(user)) => Ok(Json(user)),
    Ok(Err(e)) => Err(AppError::Database(e)),
    Err(_elapsed) => Err(AppError::Timeout("fetch_user".to_string())),
}
```

Nhớ: `timeout` **hủy** future bên trong khi hết hạn (drop) — đã chạy ở mục 5.2. Nếu future đó ghi DB nửa chừng, hãy chắc chắn thao tác nằm trong **transaction** (rollback khi drop) hoặc idempotent. `timeout` chỉ hủy được tại điểm `.await`: code đồng bộ chặn bên trong **không** bị ngắt.

---

## 10. Common Mistakes (Từ Java Background)

```rust
// ❌ Sai: std::thread::sleep trong async
async fn bad() {
    std::thread::sleep(Duration::from_secs(1)); // blocks executor thread!
}

// ✅ Đúng: tokio::time::sleep
async fn good() {
    tokio::time::sleep(Duration::from_secs(1)).await; // yield, không block
}

// ❌ Sai: Blocking IO trong async
async fn bad_io() {
    let content = std::fs::read_to_string("file.txt").unwrap(); // blocks!
}

// ✅ Đúng: Tokio async IO
async fn good_io() {
    let content = tokio::fs::read_to_string("file.txt").await.unwrap();
}

// ❌ Sai: Tạo runtime trong async context
async fn bad_nested() {
    let rt = tokio::runtime::Runtime::new().unwrap(); // panic!
    rt.block_on(some_future());
}
```

### 10.1 Pitfalls bổ sung — lỗi thật

| Lỗi/triệu chứng | Nguyên nhân | Sửa |
|---|---|---|
| `future cannot be sent between threads safely` — *`Rc<i32>` not `Send`* (giữ `Rc` qua `.await` trong `tokio::spawn`) | Future chứa biến không `Send` sống qua điểm await | Dùng `Arc`; hoặc thu hẹp phạm vi cho biến chết **trước** `.await`; tương tự `std::MutexGuard` ([[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8 §4.2]]) |
| `E0499` khi `join!(push(&mut v, 1), push(&mut v, 2))` | Hai future cùng mượn `&mut v` | Tuần tự `.await`, hoặc chia dữ liệu, hoặc `Mutex`/kênh |
| Task "treo" sau khi tự viết `Future` | Trả `Pending` mà không đăng ký waker | Gọi `cx.waker().wake_by_ref()` hoặc lưu waker để đánh thức sau |
| Tail latency tăng vọt, CPU thấp | Code chặn trong async | Dùng bản async, hoặc `spawn_blocking` (mục 6.1) |
| Mất dữ liệu trong `select!` | Nhánh thua bị drop, không cancel-safe | Mục 8.1 |
| Task bị bỏ rơi chạy mãi | Drop `JoinHandle` chỉ tách task | `abort()`/`JoinSet`/`CancellationToken` |
| `E0752: main function is not allowed to be async` | Không có runtime | `#[tokio::main]` |

---

## 11. Mental Model: Tokio ↔ Java

| Concept | Java | Tokio/Rust |
|---|---|---|
| Task scheduling | JVM thread scheduler | Tokio work-stealing scheduler |
| Lightweight task | Virtual Thread (~1KB) | Tokio Task (~KB) |
| Async primitive | `CompletableFuture` | `Future` + `async/await` |
| Parallel tasks | `CompletableFuture.allOf()` | `tokio::join!()` |
| Race tasks | — | `tokio::select!()` |
| Thread pool (blocking) | `Executors.newFixedThreadPool()` | `spawn_blocking` thread pool |
| Channel | `BlockingQueue` | `mpsc::channel` |
| Pub/sub | — | `broadcast::channel` |
| Config sharing | `@Value` / `Environment` | `watch::channel` |

Đính chính/bổ sung bảng:

| Concept | Java | Tokio/Rust |
|---|---|---|
| Race tasks | `CompletableFuture.anyOf()` (không hủy các việc còn lại) | `tokio::select!` (**hủy** các nhánh thua) |
| Khởi chạy | `CompletableFuture` **eager** | `Future` **lazy** |
| Hủy | `cancel(true)` chỉ là gợi ý | Drop future = hủy tại điểm await |
| Chặn trong task | Virtual thread: `sleep/lock` OK (unmount) | **Cấm** `std::thread::sleep`/lock chặn trong async |
| Bắt panic task | Uncaught exception handler | `JoinHandle`/`JoinSet` trả `Err(JoinError)` |
| Giới hạn đồng thời | `Semaphore` | `tokio::sync::Semaphore` |

---

## 12. `Semaphore` — giới hạn đồng thời (bài tập 2)

```rust
let sem = Arc::new(Semaphore::new(3));
for _ in 0..12 { let s = sem.clone(); set.spawn(async move {
    let _permit = s.acquire_owned().await.unwrap();       // giữ permit trong scope
    do_work().await;                                       // ≤ 3 việc cùng lúc
}); }
// đã chạy: quan sát tối đa đồng thời = 3
```
Permit được **giải phóng khi drop** (RAII). Dùng `acquire_owned` khi permit phải di chuyển vào task; `try_acquire` để từ chối thay vì chờ (load shedding: trả 429/503).

---

## 13. Java / Go mapping

| Chủ đề | Java | Go | Rust/Tokio |
|---|---|---|---|
| Đơn vị đồng thời nhẹ | Virtual thread | goroutine | task (`spawn`) |
| Lập lịch | JVM (unmount khi chặn) | runtime Go, **preemptive từ 1.14** (tín hiệu) | **cooperative** — chỉ tại `.await` |
| Code chặn trong tác vụ nhẹ | Được (unmount) | Được | **Không** (chặn worker) |
| Hủy | `Thread.interrupt`, `StructuredTaskScope` | `context.Context` | drop future / `abort` / `CancellationToken` |
| Kênh | `BlockingQueue` | `chan` (không giới hạn vòng đời) | `mpsc/oneshot/broadcast/watch` — có giới hạn rõ ràng |
| Tắt máy êm | shutdown hook | `context` + `WaitGroup` | `select!` + token (Bài 9b) |
| Lỗi/panic trong tác vụ | exception | panic có thể sập process nếu không `recover` | **bị cô lập** thành `JoinError` |

---

## 14. Performance

Số đo trong sandbox (2 core, release, một lần chạy — chỉ xem bậc độ lớn):

| Thí nghiệm | Kết quả |
|---|---|
| 100.000 task `sleep(50ms)` trong `JoinSet` | wall ≈ **150 ms** |
| 2.000 thread OS `sleep(50ms)` | wall ≈ **230 ms** |
| `join!` 2×100 ms vs tuần tự | **≈100 ms vs ≈200 ms** |
| future rỗng | 1 byte; giữ `[u8;4096]` qua await: 4120 byte |

Ghi chú: 100k task nhanh hơn 2k thread vì **tạo task chỉ là cấp phát nhỏ + đẩy vào hàng đợi**; thread cần syscall + stack. Nhưng *đừng* suy ra "task miễn phí": mỗi task giữ `Future` (kích thước theo biến sống qua await — mục 2.3) và 1 header; hàng triệu task vẫn tốn bộ nhớ thật. Với I/O thật, giới hạn thường là **kết nối/DB pool**, không phải task.

Nguyên tắc: (1) **không chặn executor**; (2) **bound mọi hàng đợi** (`mpsc::channel(n)`, `Semaphore`); (3) thu hẹp biến sống qua await; (4) đo bằng `tokio-console`/`tokio-metrics` (chưa kiểm chứng phiên bản) thay vì đoán.

---

## 15. Modern Rust note

| Cũ | Mới | Từ |
|---|---|---|
| `|x| async move { … }` + bound `F: Fn(X) -> Fut` | `async |x| { … }` + `AsyncFn(X) -> R` | 1.85 |
| Tự viết `RawWaker` để test | `Waker::noop()` | 1.85 |
| `async-trait` cho trait async | `async fn` trong trait (generic); `dyn` vẫn cần `Pin<Box<dyn Future>>` | 1.75 |
| `Vec<JoinHandle>` + `join_all` | `JoinSet` (bắt panic từng task, hủy khi drop) | Tokio 1.x |
| `lazy_static!`/`once_cell` cho runtime handle | `OnceLock`/`LazyLock` | 1.70 / 1.80 |
| `Pin::new_unchecked` thủ công | `std::pin::pin!` | 1.68 |
| Tokio 1.52 (các bài 50 trong vault) | **Tokio 1.55.0** (đã `cargo add` 22/12/2026) | — |

---

## 16. Bài tập

### Tầng 1 — Nhớ
1. `async fn` trả về gì? Vì sao gọi nó mà không `.await` thì không có gì chạy?
2. `mpsc`, `oneshot`, `broadcast`, `watch` khác nhau thế nào về số gửi/nhận và hành vi khi đầy?
3. Kể tên 3 hoạt động **không** được chặn trong async.

### Tầng 2 — Hiểu
4. Vì sao `join!(a, b)` không tăng tốc CPU còn `spawn` thì có thể?
5. Giải thích **cancel safety**: vì sao `select!` với `read_exact` có thể mất dữ liệu còn `rx.recv()` thì không?
6. Vì sao future giữ `[u8; 4096]` qua await lớn 4120 byte còn bản đặt trong khối `{}` chỉ 32 byte?
7. Drop `JoinHandle` và drop `JoinSet` khác nhau thế nào?
8. Vì sao `watch::send(..).unwrap()` có thể làm task nền panic?

### Tầng 3 — Áp dụng
9. *(bài tập gốc)* Viết hàm `fetch_parallel(ids: Vec<i64>) -> Vec<User>` spawn một task per ID, collect tất cả kết quả. Handle task failures gracefully.
10. *(bài tập gốc)* Implement simple rate limiter dùng `tokio::sync::Semaphore` — chỉ cho phép 10 concurrent requests.
11. *(bài tập gốc)* Viết producer-consumer pipeline: producer gửi 100 items qua `mpsc` channel, consumer xử lý với `timeout` per item, track failed items.
12. Viết `async fn retry<F, Fut>(n: u32, f: F) -> Result<T, E>` với backoff; test bằng `#[tokio::test(start_paused = true)]` để không chờ thật.
13. Viết graceful shutdown: một `watch<bool>` báo tắt; 3 worker dùng `select! { biased; … }` thoát vòng lặp; `JoinSet` chờ tất cả.
14. Viết future `Delay` tự cài (đăng ký waker, spawn một thread đánh thức sau N ms) rồi so sánh với `tokio::time::sleep`.

<details>
<summary>Gợi ý đáp án</summary>

1. Một `impl Future` (state machine). Future lười: chỉ chạy khi được poll (`.await`/spawn/join).
2. `mpsc`: N→1, có giới hạn, `send().await` chờ khi đầy. `oneshot`: một giá trị. `broadcast`: mọi receiver nhận, receiver chậm bị `Lagged`. `watch`: chỉ giữ giá trị mới nhất.
3. `std::thread::sleep`, `std::fs`/socket đồng bộ, khóa chặn lâu / tính toán CPU dài.
4. `join!` poll các future xen kẽ **trên cùng một task** (một thread tại một thời điểm); `spawn` tạo task riêng có thể chạy trên worker khác.
5. `select!` drop các nhánh thua. `recv` không lấy tin cho đến khi trả `Ready` nên hủy không mất tin; `read_exact` có thể đã đọc một phần vào buffer nội bộ rồi bị hủy.
6. Biến còn sống tại điểm `.await` thuộc state machine; nếu chết trước `.await` thì không cần lưu.
7. Drop `JoinHandle`: task tiếp tục (detach). Drop `JoinSet`: **hủy** mọi task còn lại.
8. Không còn receiver ⇒ `Err`; dùng `send_replace` hoặc xử lý lỗi/thoát vòng lặp.
9. `let mut set = JoinSet::new(); for id in ids { set.spawn(fetch_user(id)); } while let Some(r) = set.join_next().await { match r { Ok(Ok(u)) => out.push(u), Ok(Err(e)) => log(e), Err(je) => log(je) } }`
10. `let sem = Arc::new(Semaphore::new(10)); let _p = sem.acquire().await?;` bọc mỗi handler (hoặc `tower::limit::ConcurrencyLimit`, chưa kiểm chứng).
11. Consumer: `while let Some(it) = rx.recv().await { if timeout(d, process(it.clone())).await.is_err() { failed.push(it) } }`. (Mẫu này ghép từ các khối đã chạy ở bài; chưa chạy nguyên bản.)
12. `for attempt in 0..n { match f().await { Ok(v) => return Ok(v), Err(e) if attempt + 1 == n => return Err(e), Err(_) => sleep(base * 2u32.pow(attempt)).await } }`
13. `let (tx, rx) = watch::channel(false);` worker: `select! { biased; _ = rx.changed() => break, job = q.recv() => … }`; tắt máy: `tx.send_replace(true)`.
14. `poll`: nếu `Instant::now() >= deadline` → `Ready`; nếu không lưu `cx.waker().clone()` vào `Arc<Mutex<Option<Waker>>>` và thread phụ gọi `wake()` sau khi ngủ.
</details>

### Tự kiểm tra
- [ ] Giải thích được "Future lười + poll + Waker" và vì sao Rust cần runtime ngoài std.
- [ ] Phân biệt `join!`, `try_join!`, `spawn`, `JoinSet`; biết drop `JoinHandle` ≠ hủy.
- [ ] Nêu được cancel safety và 2 cách giữ tiến độ khi dùng `select!`.
- [ ] Chọn đúng kênh; biết `Lagged`, backpressure, `send_replace`.
- [ ] Không chặn executor; biết khi nào `spawn_blocking`/`rayon`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: Smart Pointers]] — `Arc` trong async context, `Mutex` qua `.await`
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: Axum Core]] — build trên tokio
- [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]] — `'static`, `thread::scope` · [[Rust-Zero-To-Hero/Bai-7-Closures-Iterators|Bài 7]] — async closure, `move`
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]] — `Pin`, state machine sâu · [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-Concurrency]]

> 📖 **Tiếp theo:** [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Tokio Advanced]] — Mutex, Semaphore, Streams, Cancellation, Actor pattern, Graceful Shutdown
