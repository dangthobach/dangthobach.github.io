---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, async, pin, unpin, waker, future, tokio, joinset, async-trait]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]]", "[[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17]]", "[[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19]]"]
---

# Bài 21: Async Internals — Pin, Waker & Custom Futures

> [!info] Phiên bản & kiểm chứng
> - **Biên dịch và chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024, `tokio 1.55.0`, `tokio-util 0.7.20`, `async-trait 0.1.92`, `futures 0.3.34`): state machine viết tay, `Pin`/`Unpin`/`PhantomPinned`, mini-executor (`block_on` + `Wake` + `park`), `TimerFuture`, `std::thread::sleep` vs `tokio::time::sleep`, đo RSS cho 100 000 task, `JoinSet` (6 kịch bản), `async fn` trong trait vs `async_trait` (đếm cấp phát bằng global allocator), `select!` + `pin!`, các lỗi biên dịch cố ý.
> - **Đọc mã nguồn tokio 1.55.0** (cục bộ): hằng số hàng đợi, mutex của hàng đợi inject, `event_interval`.
> - **Chưa chạy:** `tokio-console`/`console-subscriber 0.5.0` (cần `--cfg tokio_unstable`), tính năng `io-uring` của tokio, Java virtual threads (không có JVM trong sandbox).

> [!abstract] Sau bài này bạn làm được
> 1. Mô tả chính xác `async fn` → state machine → `poll`, và vì sao **mỗi `await` là một trạng thái**.
> 2. Giải thích `Pin`, `Unpin`, `PhantomPinned` bằng lỗi biên dịch cụ thể, không bằng thuộc lòng.
> 3. Viết future + executor tối giản đúng hợp đồng `Waker` (và biết cái gì làm future **treo vĩnh viễn**).
> 4. Dùng `JoinSet`, `spawn_blocking`, `select!`+`pin!`, async-in-trait mà biết rõ ràng cái giá.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau **sai hoặc gây hiểu nhầm**:
> 1. **"Async task chỉ ~8KB thay vì ~1MB stack của thread" — không có cơ sở.** Kích thước future = **các biến sống qua `await`** (đo: future chỉ `sleep` = **120 B**; giữ `[u8;4096]` qua await = **4216 B**; ở Bài 17: 3 B và 4099 B). Một task tokio đang chờ `sleep` đo được **≈388 B/task** (RSS, release). Còn "~1MB stack" là con số không đo; stack thread là bộ nhớ ảo cấp theo yêu cầu (§1.2, §4.3).
> 2. **State machine mẫu chỉ biên dịch vì các future con là `Unpin`.** Compiler thật sinh ra `!Unpin` và dùng `unsafe` pin-projection; `Pin::new(&mut async_fut)` ⇒ `E0277: cannot be unpinned`; `*self = …` trên `Pin<&mut Self>` với `Self: !Unpin` ⇒ `E0594` (§1.1).
> 3. **Ví dụ `SelfReferential::get_ref(self: Pin<&Self>)` bị `E0034: multiple applicable items in scope`** khi gọi `p.as_ref().get_ref()` — trùng tên với `Pin::<&T>::get_ref`. Đổi tên (`view`) (§2.2).
> 4. **Waker mô tả thiếu `wake_by_ref`;** `CountdownFuture` cũ **busy-poll** (tự `wake_by_ref` ngay) và lưu waker mà không dùng; thêm bẫy "trả `Pending` mà không đăng ký waker ⇒ treo vĩnh viễn" (đã chạy) (§3).
> 5. **Sơ đồ tokio sai 3 chỗ:** (a) "không có central mutex" — hàng đợi *inject* (toàn cục) có **`Mutex<Synced>`** (đọc mã nguồn); (b) không có "luồng epoll riêng" — worker **park trên I/O driver**; (c) "epoll/io_uring" — mặc định mạng dùng epoll (mio); `io-uring` chỉ là feature riêng của tokio, chưa dùng ở đây (§4).
> 6. **`async_trait` + native async fn:** "boxing 1 cấp phát/lời gọi" **đúng** (đo: 1000 lời gọi ⇒ **1000** cấp phát vs **0** native); nhưng bản cũ thiếu: lint `async_fn_in_trait`, **bound `Send`**, và native async fn **không dyn-compatible** (`E0038`) (§7).
> 7. **Pitfall 2 cũ không biên dịch:** `spawn_blocking(move || generate_pdf(&users))` rồi `Json(users)` ⇒ `E0382 use of moved value: users`. **Pitfall 3 cũ mô tả sai:** với `tokio::sync::Mutex`, giữ guard qua `.await` là **được phép** (mục đích của nó); lỗi thật là `std::sync::MutexGuard` qua await ⇒ future `!Send` (`spawn` báo lỗi) (§8).
> 8. **`cargo add tokio-console` là sai:** đó là chương trình CLI (cài bằng `cargo install --locked tokio-console`); app cần `console-subscriber` + `--cfg tokio_unstable` (§8.4).
> 9. **`JoinSet` cũ trả kết quả theo thứ tự hoàn thành**, mất liên kết với `id` (đã chạy) — dùng `join_next_with_id`/trả `(id, kết quả)` (§5). Và "Java: khó cleanup" cần chính xác: `CompletableFuture.cancel` **không** ngắt tác vụ đang chạy (§5).
> 10. Bổ sung: `Waker::noop()` (ổn định từ 1.85), `std::pin::pin!` (1.68), `async` closure/`AsyncFn` (1.85), `will_wake` chỉ là gợi ý.

> [!tip] Giữ từ bản cũ
> **Bài 9 dạy cách dùng async/await. Bài này giải thích tại sao nó hoạt động.** Hiểu cơ chế bên trong giúp debug async, viết executor tùy biến, và hiểu vì sao `Pin<P>` tồn tại.

---

## 1. Future State Machine — Compiler Làm Gì Với `async fn`

```mermaid
stateDiagram-v2
    [*] --> Start
    Start --> WaitingForA : poll lần 1<br/>tạo fetch_a()
    WaitingForA --> WaitingForA : poll → Pending<br/>(đã đăng ký waker)
    WaitingForA --> WaitingForB : fetch_a Ready(a)<br/>GIỮ a qua await
    WaitingForB --> Done : fetch_b Ready(b)<br/>trả (a, b)
    Done --> [*]
    Done --> Panic : poll lại → "`async fn` resumed after completion"
```

### 1.1 State machine viết tay [chạy]

```rust
// Bạn viết:
async fn fetch_two_things() -> (String, String) {
    let a = fetch_a().await;  // yield point 1
    let b = fetch_b().await;  // yield point 2
    (a, b)
}

// Compiler THỰC SỰ tạo ra (simplified):
enum FetchTwoThings {
    Start,                                                    // State 0: chưa bắt đầu
    WaitingForA { future_a: FetchAFuture },                   // State 1: đang đợi fetch_a
    WaitingForB { a: String, future_b: FetchBFuture },        // State 2: PHẢI giữ a vì b chưa xong
    Done,                                                     // State 3: done
}
impl Future for FetchTwoThings {
    type Output = (String, String);
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        loop {
            match *self {
                Self::Start => { *self = Self::WaitingForA { future_a: fetch_a() }; }
                Self::WaitingForA { ref mut future_a } => match Pin::new(future_a).poll(cx) {
                    Poll::Ready(a) => { *self = Self::WaitingForB { a, future_b: fetch_b() }; }
                    Poll::Pending => return Poll::Pending,
                },
                Self::WaitingForB { ref a, ref mut future_b } => match Pin::new(future_b).poll(cx) {
                    Poll::Ready(b) => { let result = (a.clone(), b); *self = Self::Done; return Poll::Ready(result); }
                    Poll::Pending => return Poll::Pending,
                },
                Self::Done => panic!("polled after completion"),
            }
        }
    }
}
```

> [!bug] Đính chính: đoạn trên "đúng ý tưởng" nhưng chỉ biên dịch trong điều kiện hẹp [chạy]
> Tôi chạy nó với `fetch_a/fetch_b` là `std::future::Ready<String>` (kiểu **`Unpin`**) ⇒ `Ready(("A","B"))` ✅. Nhưng bản thật khác ở hai điểm:
> - `Pin::new(&mut fut)` chỉ có với `Fut: Unpin`. Future của `async fn` là **`!Unpin`**:
>   ```text
>   error[E0277]: `{async fn body of fetch_a()}` cannot be unpinned
>     = note: consider using the `pin!` macro
>             consider using `Box::pin` if you need to access the pinned value outside of the current scope
>   ```
>   Compiler dùng **pin-projection `unsafe`** (`Pin::new_unchecked`) vì nó *biết* mình không di chuyển state.
> - `*self = …` trên `Pin<&mut Self>` cần `DerefMut` ⇒ chỉ khi `Self: Unpin`. Với `PhantomPinned` trong `Self`:
>   ```text
>   error[E0594]: cannot assign to data in dereference of `Pin<&mut HoldsAsync>`
>     = help: trait `DerefMut` is required to modify through a dereference, but it is not implemented for `Pin<&mut HoldsAsync>`
>   ```
> - Poll sau khi hoàn thành: bản thật panic với thông báo **`` `async fn` resumed after completion ``** (đã chạy) — dùng `Fuse`/`FusedFuture` nếu cần an toàn.

**Key insight (giữ từ bản cũ, tinh chỉnh):** mỗi `await` = một state; state machine giữ **mọi thứ cần thiết để resume tại đúng điểm** — và *chỉ* những biến sống qua await.

### 1.2 Kích thước future — đo, đừng đoán [chạy]

| Future (release) | `size_of_val` |
|---|---|
| `async fn two()` với hai `Ready<String>` (hai `await`) | **56 B** |
| `async { sleep(1s).await }` | **120 B** (chủ yếu `tokio::time::Sleep` = 112 B) |
| `async { let buf=[0u8;4096]; sleep(1s).await; use(buf) }` | **4216 B** (buf **sống qua** await) |
| (Bài 17) không giữ gì qua await / giữ `[u8;4096]` | 3 B / 4099 B |

⇒ kích thước future = **state lớn nhất** có thể có tại một `await` + tag. Hệ quả thực tế: *đừng giữ buffer lớn qua `await`* (cấp phát trên heap hoặc thu hẹp scope); future lồng nhau nhân đôi kích thước (khi `await` trong `await`).

> [!bug] Đính chính: "task ~8KB vs thread ~1MB"
> Đo cụ thể (§4.3): 100 000 task tokio đang chờ `sleep(30s)` ⇒ RSS tăng 3408 → 41336 KiB ⇒ **≈388 byte/task** (đã gồm header task, future 120 B, timer entry, `Vec` handle 8 B; release; có overhead allocator). Con số "~1MB" của thread là *kích thước stack ảo tối đa* chứ không phải RSS thực — Java 21 virtual threads mới là so sánh công bằng (bảng §9). **Đừng trích con số 8KB/1MB.**

---

## 2. `Pin<P>` — Tại Sao Cần Thiết

### 2.1 Vấn đề: self-referential structs

```rust
// Vấn đề lý thuyết — state machine có thể self-reference:
struct MyFuture { data: String, ptr_into_data: *const u8 /* trỏ vào data! */ }
let f1 = MyFuture { … };
let f2 = f1;   // move! f1's memory bị copy sang f2's address
// f2.ptr_into_data vẫn trỏ vào f1's OLD address → dangling pointer!

// Với async state machine:
async fn example() {
    let data = String::from("hello");
    let reference = &data;    // reference vào local variable
    some_io().await;           // yield point — state machine giữ cả data và reference
    println!("{}", reference); // resume — reference phải vẫn valid
}
// State machine = String + &String trỏ vào chính String đó = self-referential
```

**Bằng chứng self-reference thật** [chạy]: `async { let data = String::from("hello"); let r = &data; io().await; r.len() }` có `size_of_val = 40 B` (String 24 + `&String` 8 + trạng thái/future con) và chạy ra `Ready(5)` khi được pin bằng `pin!`. Nếu **di chuyển** future đã được poll một phần thì `r` dangling — đó là thứ `Pin` ngăn bằng hệ kiểu (xem E0277 ở §1.1: `Pin::new` bị từ chối với `!Unpin`).

### 2.2 `Pin<P>` là giải pháp [chạy]

```rust
use std::pin::Pin;
use std::marker::PhantomPinned;

struct SelfReferential {
    data: String,
    self_ref: *const String,   // trỏ vào data
    _pin: PhantomPinned,       // opt-out Unpin — không thể move
}
impl SelfReferential {
    fn new(data: String) -> Pin<Box<Self>> {
        let mut s = Box::pin(SelfReferential { data, self_ref: std::ptr::null(), _pin: PhantomPinned });
        let ptr: *const String = &s.data;
        // SAFETY: ta đang khởi tạo, chưa ai thấy s; Box đã pin nên địa chỉ không đổi nữa.
        unsafe { s.as_mut().get_unchecked_mut().self_ref = ptr; }
        s
    }
    fn view(self: Pin<&Self>) -> &str {                     // ★ đổi tên: `get_ref` trùng Pin::<&T>::get_ref (E0034)
        // SAFETY: self_ref đã trỏ vào self.data, mà data bị pin nên không di chuyển.
        unsafe { &*self.self_ref }
    }
}
```
> [!bug] Đính chính: bản cũ đặt tên `get_ref` ⇒ `p.as_ref().get_ref()` báo
> ```text
> error[E0034]: multiple applicable items in scope
>   = note: candidate #1 is defined in an impl for the type `Pin<&'a T>`
>   note: candidate #2 is defined in an impl for the type `SelfReferential`
> ```
> (vì `Pin<&T>` có sẵn method `get_ref`). Đổi tên `view`. **Bài học:** đừng đặt tên method trùng với method của `Pin`/smart pointer.

Kết quả đo:

```text
get_ref/view = xin chao
Pin<Box> sau move: địa chỉ data giữ nguyên? true       ← di chuyển Pin<Box<_>> chỉ chuyển con trỏ Box, heap không đổi
Naive (không pin, struct chứa self_ref):  &data lúc tạo = 0x7fff…8960 (stack), sau khi bọc vào Box: &data = 0x55dc…fa10
                                          self_ref vẫn = 0x7fff…8960 → khớp? false   ← con trỏ DANGLING (chỉ so sánh địa chỉ, không deref)
size_of::<Pin<Box<SelfReferential>>>() = 8
```

### 2.3 Unpin — Hầu hết types đều Unpin [chạy]

```rust
// Unpin: "an toàn để move kể cả khi đang pinned" — là AUTO trait
// i32, String, Vec, struct bình thường → Unpin;  PhantomPinned và state machine của async → !Unpin
fn move_out_of_pin<T: Unpin>(p: Pin<&mut T>) -> &mut T { Pin::into_inner(p) }   // chạy: x=5 → 6
```
`struct P { _p: PhantomPinned }` ⇒ `Pin::new(&mut p)` và `is_unpin::<P>()` đều lỗi `E0277: PhantomPinned cannot be unpinned`. **Lưu ý:** `Unpin` là auto trait nên *chứa con trỏ thô* vẫn là `Unpin` (đo: `Naive` pass `is_unpin`) — `Unpin` không nói gì về con trỏ nội bộ; chỉ `PhantomPinned` (hoặc field `!Unpin`) mới tắt nó.

### 2.4 Ba cách ghim future [chạy]

| Cách | Nơi lưu | Cấp phát | Khi nào |
|---|---|---|---|
| `Box::pin(f)` | heap | 1 | cần sở hữu/di chuyển `Pin<Box<_>>` ra khỏi scope |
| `std::pin::pin!(f)` (1.68) | stack | 0 | dùng trong cùng scope — **không cần tokio** |
| `tokio::pin!(f)` | stack | 0 | như trên, macro của tokio |

Cả ba chạy đúng trong `select!` (đo: `None Some(7) Some(7)` cho timeout 50ms/500ms/500ms). Không ghim ⇒ lỗi:
```text
error[E0277]: `&mut F` is not a future    ← select! cần &mut Fut: Future ⇒ Fut: Unpin ⇒ phải pin
```

---

## 3. Waker — Cơ Chế Thức Dậy

```rust
// Khi poll() trả Pending, ai poll lại? → Waker (trong Context). I/O/timer sẵn sàng → Waker::wake() → runtime
// đưa Future về run queue → poll() lại.
pub trait Future {
    type Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output>;   // Context chứa Waker
}
```
Waker thật (đơn giản hoá): `{ data: *const (), vtable: &'static RawWakerVTable }` — **16 byte** (đo `size_of::<Waker>() = 16`). `RawWakerVTable` có **4 hàm**: `clone`, `wake`, `wake_by_ref`, `drop` (bản cũ chỉ nêu 3). Cách an toàn để tạo waker: trait `std::task::Wake` (với `Arc<Self>`), không cần `unsafe`.

**Hợp đồng quan trọng nhất:** *nếu `poll` trả `Pending`, future phải đảm bảo waker (của lần poll gần nhất) sẽ được gọi trong tương lai*. Vi phạm ⇒ task **treo vĩnh viễn**.

### 3.1 Mini-executor + custom futures [chạy]

```rust
struct ThreadWaker { t: thread::Thread }
impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) { self.wake_by_ref(); }
    fn wake_by_ref(self: &Arc<Self>) { self.t.unpark(); }
}
fn block_on<F: Future>(fut: F) -> F::Output {
    let mut fut = std::pin::pin!(fut);
    let waker = Waker::from(Arc::new(ThreadWaker { t: thread::current() }));
    let mut cx = Context::from_waker(&waker);
    loop { if let Poll::Ready(v) = fut.as_mut().poll(&mut cx) { return v; } thread::park(); }
}
```

**`CountdownFuture` cũ** (giữ nguyên để so sánh):
```rust
struct CountdownFuture { remaining: u32, waker: Option<Waker> }
impl Future for CountdownFuture { type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.remaining == 0 { return Poll::Ready(()); }
        self.waker = Some(cx.waker().clone());   // lưu nhưng KHÔNG dùng
        self.remaining -= 1;
        cx.waker().wake_by_ref();                // ⚠ tự đánh thức ngay → busy-poll
        Poll::Pending } }
```
Đo: `remaining: 5` ⇒ **6 lần poll, 5 lần wake** — đúng với demo, nhưng bản chất là **vòng lặp bận** (CPU 100%) chứ không phải "chờ sự kiện". Trong thực tế wake do **sự kiện bên ngoài** gây ra.

**`TimerFuture` (bài tập 1) — bản đúng** [chạy]:
```rust
struct Shared { done: bool, waker: Option<Waker> }
struct TimerFuture { shared: Arc<Mutex<Shared>> }
impl TimerFuture { fn new(ms: u64) -> Self {
    let shared = Arc::new(Mutex::new(Shared { done: false, waker: None })); let s2 = shared.clone();
    thread::spawn(move || {                          // "phần cứng": thread phụ ngủ rồi báo
        thread::sleep(Duration::from_millis(ms));
        let mut g = s2.lock().unwrap(); g.done = true;
        if let Some(w) = g.waker.take() { w.wake(); } });
    TimerFuture { shared } } }
impl Future for TimerFuture { type Output = ();
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let mut g = self.shared.lock().unwrap();
        if g.done { Poll::Ready(()) } else {
            match &g.waker { Some(w) if w.will_wake(cx.waker()) => {}, _ => g.waker = Some(cx.waker().clone()) }   // cập nhật MỖI lần poll
            Poll::Pending } } }
```
Đo: `TimerFuture::new(100)` ⇒ **100.40 ms, 2 lần poll, 1 lần wake** (không busy-poll); hai timer nối tiếp 50+50 ⇒ 100.71 ms, 3 poll. Điểm then chốt: **cập nhật waker mỗi lần poll** (task có thể đã chuyển sang waker khác, ví dụ sau khi bị `select!` hay chuyển thread).

> [!bug] Bẫy kinh điển: `Pending` mà không đăng ký waker [chạy]
> ```rust
> impl Future for Forgotten { type Output = (); fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> { Poll::Pending } }
> ```
> `block_on(Forgotten)` trong thread phụ: sau 300 ms `is_finished() == false` — **treo vĩnh viễn**, không panic, không log. Đây là lý do nên dùng primitive có sẵn (`tokio::sync`, `Notify`, `oneshot`) thay vì tự viết future.

> [!note] `will_wake` chỉ là gợi ý [chạy]
> `Waker::noop().clone().will_wake(Waker::noop())` = **`false`** — tài liệu cho phép *âm tính giả* (vtable không đảm bảo duy nhất). Dùng nó để **tiết kiệm clone**, không dùng để suy ra "cùng task". `Waker::noop()` ổn định từ **1.85** — rất tiện để test `poll` thủ công (như ở §1.1).

---

## 4. Tokio Internals — Work-Stealing Scheduler

```mermaid
flowchart TB
    subgraph W1["Worker 1"]
      L1["local queue<br/>(256 chỗ, vòng)"]
      S1["LIFO slot"]
    end
    subgraph W2["Worker 2"]
      L2["local queue"]
    end
    subgraph W3["Worker 3 (rảnh)"]
      L3["local queue (rỗng)"]
    end
    G["Inject queue (toàn cục)<br/>Mutex&lt;Synced&gt;"]
    D["I/O + timer driver<br/>(worker park trên driver)"]
    G -->|"mỗi N tick: kiểm tra"| W1
    L1 -. "steal" .-> L3
    D -->|"wake → đẩy task"| G
    style G fill:#ffd,stroke:#cc3
```

Sơ đồ ASCII của bản cũ được giữ về ý tưởng; **đính chính theo mã nguồn tokio 1.55.0:**

| Tuyên bố (cũ) | Thực tế (đã kiểm) |
|---|---|
| "không có central mutex" | hàng đợi **inject** toàn cục có `synced: Mutex<Synced>` (`scheduler/inject.rs`); hàng đợi **local** (mỗi worker) mới lock-free/vòng |
| "epoll/io_uring thread" riêng | worker **park trên driver** (`had_driver: park::HadDriver`); không có thread epoll riêng. Mặc định mạng dùng epoll (qua mio). Cargo.toml có feature `io-uring` *(chưa thử)* |
| (không nêu) | `LOCAL_QUEUE_CAPACITY = 256`; có **LIFO slot** (task vừa được đánh thức chạy tiếp ngay, tăng locality); `event_interval = 61` (chú thích trong mã: "fairly arbitrary… copied from golang") — cứ ~61 tick kiểm tra driver/queue toàn cục để công bằng |

### 4.1 Vì sao không `std::thread::sleep` trong async [chạy, release]

```rust
async fn bad()  { std::thread::sleep(Duration::from_millis(200)); }          // chặn THREAD của worker
async fn good() { tokio::time::sleep(Duration::from_millis(200)).await; }    // trả Pending, thread rảnh
```
| Runtime | `std::thread::sleep` ×4 task | `tokio::time::sleep` ×4 task |
|---|---|---|
| `current_thread` (1 thread) | **800.7 ms** (tuần tự) | 200.5 ms |
| `multi_thread` 2 worker | **400.6 ms** (2 đợt) | 200.3 ms |
| `multi_thread` 2 worker, **1000** task × 200 ms | — | **201.4 ms** |

(Dòng cuối: 1000 task đồng thời chỉ dùng 2 thread.) **Quy tắc:** không thao tác chặn (I/O đồng bộ, `sleep`, CPU nặng, khoá `std` giữ lâu) trên worker — dùng `spawn_blocking` / `rayon` (Bài 22).

### 4.2 `std::thread::sleep` làm chết một worker — hệ quả
Với 2 worker, 2 task `std::thread::sleep` dài ⇒ **mọi task khác** (kể cả handler HTTP) bị đói cho đến khi chúng xong; không có cảnh báo biên dịch. `tokio-console` (§8.4) hiển thị loại này ("busy time cao, poll dài").

### 4.3 Chi phí mỗi task [chạy]
100 000 `tokio::spawn(async { sleep(30s).await })`, 2 worker, release: RSS **3408 → 41336 KiB**, ≈ **388 byte/task**. Kỳ vọng thô: ~100 000 task ≈ 38 MiB; so với 100 000 OS thread (mỗi thread cần stack + cấu trúc kernel) là khác bậc độ lớn *(không chạy 100k thread; không có số đo ở đây)*.

---

## 5. Structured Concurrency với `JoinSet`

```rust
use tokio::task::JoinSet;
// JoinSet: quản lý nhóm task. Khi JoinSet bị drop → tất cả task bị abort.
async fn process_batch(ids: Vec<i64>, pool: &PgPool) -> Vec<Result<User, AppError>> {
    let mut set = JoinSet::new();
    for id in ids { let pool = pool.clone(); set.spawn(async move { fetch_user(&pool, id).await }); }
    let mut results = Vec::new();
    while let Some(result) = set.join_next().await {
        results.push(result.unwrap_or_else(|e| Err(AppError::Internal(e.into()))));
    }
    results
}
```
**6 kịch bản đã chạy** (2 worker):

| # | Thí nghiệm | Kết quả |
|---|---|---|
| 1 | `join_next` với 6 task, độ trễ khác nhau | thứ tự **hoàn thành**: `["user5","NotFound(3)","user1","user6","user4","user2"]` — **mất liên kết với `id` đầu vào** (bản cũ trả `Vec` theo thứ tự này) |
| 2 | `join_next_with_id()` + `HashMap<task::Id, id>` | `ok=6`, `err=[(3,NotFound(3)),(7,NotFound(7))]` — **thành công và lỗi từng phần thu thập đủ, có id** (bài tập 2) |
| 3 | drop `JoinSet` khi task đang ngủ | `[drop] task trong JoinSet` — **task bị abort, Drop chạy** |
| 4 | drop `JoinHandle` của `tokio::spawn` | task **vẫn chạy đến cuối** ("detached") — KHÁC `JoinSet` |
| 5 | task panic | `JoinError { is_panic: true, is_cancelled: false }`; task còn lại vẫn `ok 2` |
| 6 | `spawn_blocking` + `abort_all()` | closure chặn **vẫn chạy xong** (`join_next` trả về sau **280 ms**) — **không thể huỷ tác vụ chặn** |

**Pattern an toàn** (giữ id, không phụ thuộc thứ tự):
```rust
set.spawn(async move { (id, fetch_user(&pool, id).await) });          // trả cặp (id, kết quả)
while let Some(joined) = set.join_next().await {
    match joined { Ok((id, Ok(u))) => ok.push(u), Ok((id, Err(e))) => errs.push((id, e)), Err(join_err) => /* panic/cancel */ … }
}
```
Giới hạn song song: `JoinSet` không tự giới hạn — bao bằng `Semaphore` hoặc `buffer_unordered(n)` (futures) để không bắn 10 000 truy vấn DB cùng lúc (Bài 22).

**So sánh Java (đính chính):** `CompletableFuture.cancel(boolean)` **không ngắt** tác vụ đang chạy (tham số `mayInterruptIfRunning` không có hiệu lực — theo Javadoc), nên "cleanup nhóm" khó; Java 21 có `StructuredTaskScope` (preview) cho mô hình tương tự `JoinSet` *(không chạy ở bài này)*. Ở Rust, **huỷ = drop future** và chỉ xảy ra tại điểm `await` (cooperative).

---

## 6. `pin!` — ghim giá trị trên stack

```rust
async fn race_with_timeout<F: Future>(future: F, timeout: Duration) -> Option<F::Output> {
    tokio::pin!(future);                                        // hoặc: let mut future = std::pin::pin!(future);
    tokio::select! {
        result = &mut future => Some(result),                   // &mut future : Pin<&mut F>
        _ = tokio::time::sleep(timeout) => None,
    }
}
```
Chạy đúng (§2.4). **Tại sao cần pin:** `select!` poll `future` nhiều lần và còn có thể dùng lại sau khi nhánh khác thắng — future không được di chuyển giữa các lần poll. `Box::pin` = heap + sở hữu; `pin!` = stack, không cấp phát, **bị khoá trong scope hiện tại** (không trả ra ngoài hàm).

> [!warning] Cancellation safety của `select!`
> Nhánh thua bị **drop** ngay. Future nào *đã tiêu thụ dữ liệu* (đọc dở từ stream) rồi bị drop có thể làm mất dữ liệu; kiểm tra tài liệu "Cancel safety" của từng hàm (Bài 9b).

---

## 7. Async Trait — Vấn Đề và Giải Pháp

```rust
// Vấn đề (giữ): trước Rust 1.75 `async fn` trong trait không có (kiểu trả về của async fn là `impl Future` ẩn danh)

// Giải pháp 1: async_trait crate (0.1.92)
#[async_trait::async_trait]
trait Repository { async fn find_by_id(&self, id: i64) -> Result<User, Error>; }
// → boxing: Pin<Box<dyn Future + Send + '_>>

// Giải pháp 2: native async fn in trait (≥ 1.75)
trait Repository { async fn find_by_id(&self, id: i64) -> Result<User, Error>; }
```

### 7.1 Đo chi phí [chạy, release, đếm cấp phát bằng global allocator]

1000 lời gọi `find` trong vòng lặp:

| Cách | Cấp phát heap |
|---|---|
| native `async fn` trong trait (generic `R: Repo`) | **0** |
| `async_trait` (generic `R`) | **1000** (1/lời gọi) |
| `async_trait` qua `&dyn RepoBoxed` | **1000** |

⇒ "1 heap alloc per call" của bản cũ **đúng**; native thì 0 (future nằm trong stack của caller). Nhưng cấp phát nhỏ thường không phải nút cổ chai so với I/O (so sánh thời gian không đo ở đây).

### 7.2 Ba bẫy của native `async fn` trong trait [chạy]

> [!bug] Bẫy 1 — lint `async_fn_in_trait` cho trait `pub` của thư viện
> ```text
> warning: use of `async fn` in public traits is discouraged as auto trait bounds cannot be specified
>   help: you can alternatively desugar to `fn find(&self, id: i64) -> impl Future<Output = i64> + Send;`
> ```
> Lý do bẫy 2.

> [!bug] Bẫy 2 — không biết future có `Send` ⇒ không `tokio::spawn` được
> ```rust
> async fn run<T: Repo + Send + Sync + 'static>(t: T) -> i64 { tokio::spawn(async move { t.find(1).await }).await.unwrap() }
> ```
> ```text
> error: future cannot be sent between threads safely
>   note: future is not `Send` as it awaits another future which is not `Send`
>   = help: the trait `Send` is not implemented for `impl Future<Output = i64>`
> ```
> **Sửa:** viết trait theo dạng desugar có bound — impl vẫn dùng `async fn` được (đã chạy):
> ```rust
> pub trait Repo { fn find(&self, id: i64) -> impl Future<Output = i64> + Send; }
> impl Repo for R { async fn find(&self, id: i64) -> i64 { id } }
> ```
> (Hoặc crate `trait-variant` — *chưa thử*.)

> [!bug] Bẫy 3 — không dyn-compatible
> `let _b: Box<dyn Repo> = Box::new(R);` ⇒ `error[E0038]: the trait Repo is not dyn compatible`. Cần `dyn` ⇒ vẫn dùng `async_trait` (đã chạy `&dyn RepoBoxed` ở §7.1), hoặc enum/generic.

**Quy tắc chọn:** generic/static dispatch + chỉ dùng trong crate: native; thư viện công khai cần `Send`: desugar `-> impl Future + Send`; cần `dyn` (plugin, mock động): `async_trait`.

**Async closure (1.85)** [chạy]: `async fn apply<F: AsyncFn(i32) -> i32>(f: F)`; `apply(async |x| x + k).await` ⇒ `23` (closure mượn `k`) — không cần `|x| async move {…}` + `Box`.

---

## 8. Debugging Async — Common Pitfalls

### 8.1 Pitfall 1 — Future không được poll [chạy]
```rust
let f = some_async_fn();    // f là Future, CHƯA chạy gì!  (lazy)
some_async_fn();            // statement cụt:
```
```text
warning: unused implementer of `Future` that must be used
  = note: futures do nothing unless you `.await` or poll them
```
(Khác `CompletableFuture`: Java bắt đầu chạy ngay khi tạo.) Đưa `#![deny(unused_must_use)]` ở CI.

### 8.2 Pitfall 2 — Blocking trong async (và lỗi trong ví dụ cũ) [chạy]
```rust
// Fix cũ — KHÔNG biên dịch:
async fn good_handler(pool: &PgPool) -> Json<Vec<User>> {
    let users = pool.fetch_all().await.unwrap();
    let report = tokio::task::spawn_blocking(move || generate_pdf(&users)).await.unwrap();   // users bị MOVE vào closure
    Json(users)                                                                                // ❌ E0382
}
```
```text
error[E0382]: use of moved value: `users`
  value moved into closure here  /  value used here after move
```
**Sửa:** clone dữ liệu cần cho PDF (`let u2 = users.clone();`) hoặc trả `users` cùng `report` từ closure: `spawn_blocking(move || { let r = generate_pdf(&users); (users, r) })`. Nhớ: **không thể abort** `spawn_blocking` (đo §5#6) và nó dùng pool riêng (mặc định tối đa 512 thread — *mặc định theo tài liệu tokio, chưa thử*).

### 8.3 Pitfall 3 — Giữ khoá qua `await` (đính chính) [chạy]
```rust
// std::sync::Mutex — LỖI BIÊN DỊCH trong tokio::spawn:
let g = m.lock().unwrap(); http_call().await; drop(g);
```
```text
error: future cannot be sent between threads safely
  note: future is not `Send` as this value is used across an await
  has type `std::sync::MutexGuard<'_, i32>` which is not `Send`
```
- Với **`tokio::sync::Mutex`** giữ guard qua `.await` là **hợp lệ** (đã chạy: in ra `0`) — đó là lý do nó tồn tại; nhưng nó **không** chống deadlock tự thân: đo `lock()` lần 2 khi đang giữ guard ⇒ **treo** (timeout 300 ms) ✔ deadlock thật. Mô tả cũ ("lock held during await → potential deadlock") chỉ đúng nếu tác vụ được `await` cần chính khoá đó (hoặc khoá khác theo thứ tự ngược).
- **Quy tắc thực dụng:** đọc/ghi nhanh, không `await` ⇒ `std::sync::Mutex` (rẻ hơn) và thả guard trước `await`; cần giữ qua `await` ⇒ `tokio::sync::Mutex`; **hoặc** thiết kế actor/kênh (Bài 22) để khỏi giữ khoá.
```rust
// Fix cũ (giữ nguyên ý): sao chép dữ liệu ra khỏi khoá rồi mới await
let data = { let guard = mutex.lock().await; guard.clone() };      // guard drop ở cuối khối
http_call_with(data).await;
```

### 8.4 Công cụ: tokio-console (đính chính) [chưa chạy]
```bash
cargo install --locked tokio-console          # chương trình CLI (0.1.14)
# trong app:  console-subscriber = "0.5.0";  console_subscriber::init();
RUSTFLAGS="--cfg tokio_unstable" cargo run     # bật instrumentation (README console-subscriber có nhắc tokio_unstable)
tokio-console                                  # kết nối vào app, xem task/poll/wake/stall
```
`cargo add tokio-console` (bản cũ) **thêm được** vào `Cargo.toml` nhưng vô dụng: đó là binary, không phải thư viện để `use`. Console hiển thị task, busy/idle time, số lần poll, wake — dùng để bắt các lỗi §4.1 và §8.

---

## 9. Mental Model: Java vs Rust Async

| Concept | Java `CompletableFuture` | Java 21 virtual threads | Rust Future + Tokio |
|---|---|---|---|
| Execution model | callback chain trên pool | code tuần tự trên **virtual thread** (JVM giữ continuation) | **state machine**, poll bởi executor |
| Bắt đầu | **chạy ngay** khi tạo | khi `start()` | **lazy** — chỉ chạy khi `.await`/spawn |
| Chi phí mỗi tác vụ | object + callback | stack chunk trên heap (thay đổi theo độ sâu) | **≈ kích thước future** (đo ≈388 B/task đang chờ sleep) |
| Scheduling | `ForkJoinPool` | `ForkJoinPool` carrier threads | work-stealing multi-thread |
| Cancellation | `cancel()` **không ngắt** việc đang chạy | `interrupt()` | **drop future** (tại điểm `await`) |
| Composition | `thenCompose`, `allOf` | code tuần tự + `StructuredTaskScope` (preview) | `.await`, `join!`, `select!`, `JoinSet` |
| Error handling | `exceptionally()` | `try/catch` | `?` + `Result` |
| Self-referential | không cần (GC) | không cần (GC) | **`Pin<P>`** |
| Phát hiện chặn | khó | pinning của `synchronized` (JDK 21–23) | `tokio-console`, lint, `spawn_blocking` |

*(Các ô Java 21 là so sánh khái niệm theo tài liệu; không đo ở bài này. Với Bach đang dùng Java 21 virtual threads trong PDMS: Rust `async` rẻ hơn về bộ nhớ mỗi tác vụ nhưng bạn **phải** tự tránh chặn worker; virtual threads cho phép code chặn "trông như" đồng bộ.)*

---

## 10. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Lỗi/triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `E0277 … cannot be unpinned` | `Pin::new(&mut async_fut)` | `pin!`/`Box::pin` |
| 2 | `E0594 cannot assign … Pin<&mut _>` | `*self = …` với `Self: !Unpin` | pin-projection (`unsafe`/`pin-project`) |
| 3 | `E0034 multiple applicable items` | method trùng `Pin::get_ref` | đổi tên |
| 4 | `async fn resumed after completion` | poll sau Ready | `Fuse`/không poll lại |
| 5 | task **treo vĩnh viễn** | `Pending` mà không đăng ký waker | lưu `cx.waker()` mỗi lần poll |
| 6 | CPU 100% khi "chờ" | tự `wake_by_ref` ngay | wake do sự kiện thật |
| 7 | 4 task `thread::sleep` mất 800 ms | chặn worker | `tokio::time::sleep` / `spawn_blocking` |
| 8 | kết quả JoinSet lệch thứ tự | trả theo hoàn thành | `(id, kết quả)` / `join_next_with_id` |
| 9 | task vẫn chạy sau khi drop handle | `JoinHandle` drop = detach | `abort()`/`JoinSet`/`CancellationToken` |
| 10 | `spawn_blocking` không dừng khi abort | không huỷ được | cờ `AtomicBool`/token trong vòng lặp |
| 11 | `future cannot be sent … MutexGuard` | `std` guard qua await | thả guard trước await / `tokio::sync::Mutex` |
| 12 | `E0382` sau `spawn_blocking(move …)` | move vào closure | clone hoặc trả lại |
| 13 | `future cannot be sent … impl Future` (async-in-trait) | không có bound `Send` | `-> impl Future + Send` |
| 14 | `E0038 not dyn compatible` | `dyn` với native async fn | `async_trait` hoặc generic |
| 15 | `E0277 &mut F is not a future` trong `select!` | chưa pin | `pin!` / `Box::pin` |
| 16 | `unused implementer of Future` | thiếu `.await` | thêm `.await`; `deny(unused_must_use)` |

---

## 11. Hiệu năng

- **Future = state machine tĩnh:** kích thước = state lớn nhất qua `await` (56/120/4216 B ở §1.2); `async_trait` thêm 1 cấp phát/lời gọi (1000/1000), native 0.
- **Task rất rẻ nhưng không miễn phí:** ≈388 B/task chờ; 1000 task đồng thời trên 2 thread vẫn xong ở 201 ms.
- **Chặn worker là chi phí lớn nhất** (§4.1: 800 ms vs 200 ms).
- **Chưa đo:** độ trễ context-switch, thông lượng scheduler, so với virtual threads; dùng `criterion`/`divan` (Bài 17) và `tokio-metrics`/`tokio-console` trên hệ thống thật.

## 12. Modern Rust note

- `std::pin::pin!` (1.68), `Waker::noop` (1.85), `async` closures & `AsyncFn*` (1.85), `async fn` trong trait (1.75), `impl Trait` trong vị trí trả về của trait (RPITIT) — tất cả đã chạy trên 1.97.
- Khi cần **pin-projection an toàn** cho future tự viết: crate `pin-project`/`pin-project-lite` (chưa chạy) thay cho `unsafe` thủ công.
- Edition 2024: `impl Trait` capture lifetime theo mặc định (RPIT lifetime capture) — liên quan chữ ký future trả về (xem Bài 60).

---

## 13. Bài tập

### Mức 1 — Nhớ
1. Mỗi `await` tương ứng gì trong state machine? Vì sao state machine phải giữ `a` khi chờ `b`?
2. `Unpin` nghĩa là gì? Kiểu nào `!Unpin`?
3. Hợp đồng bắt buộc của `Waker` khi `poll` trả `Pending` là gì?
4. `JoinSet` bị drop thì điều gì xảy ra? `JoinHandle` bị drop thì sao?

### Mức 2 — Hiểu
5. Vì sao `Pin::new(&mut async_fut)` không biên dịch nhưng `Pin::new(&mut ready_fut)` được?
6. Vì sao `Pin<Box<T>>` di chuyển không làm hỏng con trỏ nội bộ còn `Naive` thì hỏng?
7. `TimerFuture` cập nhật waker ở **mỗi** poll — vì sao? Điều gì sai nếu chỉ lưu lần đầu?
8. Giải thích vì sao 4 task `std::thread::sleep(200ms)` mất 800 ms trên `current_thread` và 400 ms trên 2 worker.

### Mức 3 — Áp dụng (PDMS)
9. Viết `TimerFuture` (đã có ở §3.1) và `block_on` riêng; thêm `Fuse`-like để poll sau Ready không panic; test `TimerFuture::new(100)` ra ~100 ms bằng `Instant`.
10. Dùng `JoinSet` tải 10 hồ sơ song song (một số id không tồn tại): thu **cả thành công và lỗi kèm id**, giới hạn song song bằng `Semaphore(4)`; chứng minh bằng đồng hồ rằng đúng 4 cái chạy cùng lúc.
11. Viết hàm async huỷ được (`select!` + `CancellationToken` từ `tokio-util 0.7.20`); chứng minh `Drop` chạy khi bị huỷ và **không** chạy lại sau đó; với `spawn_blocking` hãy thêm cờ huỷ hợp tác.
12. (PDMS) Biến `trait HoSoRepo` (find/save) thành bản **native + `Send`**, một impl Postgres và một mock; viết bản `dyn` bằng `async_trait` để so sánh số cấp phát (dùng allocator đếm ở Bài 17 §13).
13. Đo `size_of_val` của handler async thật (Axum) với/không giữ buffer 64 KiB qua `await`; rút ra quy tắc về buffer trong handler.
14. `[cần môi trường]` Bật `console-subscriber`, chạy `tokio-console`, cố tình thêm một `std::thread::sleep(2s)` trong handler và quan sát "busy time".

<details>
<summary>💡 Gợi ý</summary>

- (1) mỗi `await` = một biến thể (state); `a` sống qua await ⇒ nằm trong state `WaitingForB`.
- (5) future của `async fn` là `!Unpin` (self-reference tiềm tàng); `Ready<T>` là `Unpin`.
- (6) `Pin<Box>` chỉ chuyển con trỏ Box (heap đứng yên); `Naive` copy cả struct sang địa chỉ mới.
- (7) task có thể được poll với waker khác (ví dụ chuyển worker/nhánh `select!`); waker cũ sẽ đánh thức nhầm/không ai.
- (8) `current_thread`: 4×200 tuần tự = 800; 2 worker: 2 đợt × 200 = 400.
- (10) `semaphore.acquire_owned().await` trước khi `spawn`, giữ permit trong task.
- (11) `select! { _ = token.cancelled() => …, r = work => … }`; guard in ra khi drop.
- (13) `std::mem::size_of_val(&handler_future)` trên bản copy tương đương; buffer lớn → `Box<[u8]>`/`Vec`.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi giải thích được `async fn` ⇒ enum state + `poll`, và kích thước nó phụ thuộc vào biến sống qua `await`.
- [ ] Tôi biết `Unpin`/`!Unpin` và chọn đúng giữa `Box::pin`, `pin!`, `tokio::pin!`.
- [ ] Mọi `Poll::Pending` của tôi đều đã đăng ký waker (cập nhật mỗi lần poll).
- [ ] Không có thao tác chặn trên worker (không `std::thread::sleep`, không CPU nặng).
- [ ] `JoinSet` của tôi giữ được id, giới hạn song song, và xử lý `JoinError`.
- [ ] Trait async công khai của tôi có bound `Send` hoặc dùng `async_trait` có chủ đích.
- [ ] Tôi không giữ `std::sync::MutexGuard` qua `await`.

---

## Nguồn
- Rust std docs: `std::pin`, `std::task::{Wake, Waker}`, `std::future`.
- The Async Book / Tokio tutorial ("Async in depth").
- Mã nguồn tokio 1.55.0 (`runtime/scheduler/inject.rs`, `multi_thread/queue.rs`, `builder.rs`).
- Java: `CompletableFuture.cancel` Javadoc; JEP 444 (virtual threads), JEP 453 (StructuredTaskScope).

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Tokio usage]] — prerequisite
- [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Tokio nâng cao (select!, cancel safety)]]
- [[Rust-Zero-To-Hero/Bai-9c-Tokio-Internals-Visual|Bài 9c: Tokio internals — hình dung trực quan]] (bổ sung cho §4)
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: kích thước future, allocator đếm]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: unsafe cho pin-projection]]
- [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency|Bài 22: Advanced Concurrency]] → tiếp theo
- [[MOC-Concurrency]]
