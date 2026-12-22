---
type: course
domain: languages/rust
status: active
created: 2026-04-18
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, tokio, async, internals]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]]", "[[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]]"]
---

# Bài 9c: Tokio — Cơ Chế Nội Tại (Mental Models & Diagrams)

> [!info] Phiên bản & cách kiểm chứng
> - `rustc 1.97.0`, **`tokio 1.55.0`** (đọc trực tiếp mã nguồn trong `~/.cargo/registry`), ngày 22/12/2026.
> - Mỗi sơ đồ trong bài được gắn một trong ba nhãn: **[chạy]** = có thí nghiệm chạy thật; **[nguồn]** = đối chiếu với mã nguồn tokio 1.55.0; **[mô hình]** = mô hình tư duy đơn giản hóa, *không phải* mô tả chính xác từng dòng mã.
> - Tiền đề: [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]], [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]]. Bài 21 ([[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Async Internals & Pin]]) đi sâu hơn về `Pin`.

> [!abstract] Sau bài này bạn làm được
> 1. Vẽ lại từ trí nhớ vòng đời *poll → Pending → wake → poll* và chỉ ra ai làm gì (Executor, Future, Waker, Reactor).
> 2. Tính kích thước một `async fn` và giải thích *vì sao* nó to/nhỏ.
> 3. Tự viết một **mini-executor ~40 dòng** để thấy "task" thực chất là gì.
> 4. Mô tả đúng cấu trúc nội tại của `mpsc`, `oneshot`, `broadcast`, `watch` và chọn đúng theo access pattern.
> 5. Chỉ ra những mô hình hay gặp nhưng **sai** (bản cũ của bài này có vài cái).

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ, các chỗ sau được sửa:
> 1. "Future là enum **trên heap**" — Future là một **giá trị**; nó nằm trên stack cho đến khi bạn `Box`/`spawn` nó (đã đo: §3).
> 2. "Size = variant lớn nhất" — chỉ đúng với biến **không sống đồng thời**; biến sống qua nhiều `.await` **cộng dồn** (đo: 4032 vs 8032 byte, §3).
> 3. Sơ đồ work-stealing "spawn đẩy vào queue Worker 0, LIFO" — không chính xác: spawn từ *trong* worker vào **LIFO slot**, spawn từ *ngoài* runtime vào **inject queue**; local queue cỡ **256** và steal lấy **một nửa** (§4).
> 4. `mpsc` "ring buffer" — thực tế là **danh sách liên kết các block 32 slot**; giới hạn dung lượng do một semaphore đảm nhiệm (§6.1).
> 5. "`LaggingError`" — tên thật là `RecvError::Lagged(n)` (§6.3).
> 6. "Overhead `std::Mutex` 7–10 ns" — con số **không có căn cứ**, đã bỏ (§5).
> 7. "`spawn_blocking` pool mặc định 512 thread" — 512 là **trần**; thread được tạo theo nhu cầu (§4.3).
> 8. "IO driver là thành phần riêng" — trong multi-thread runtime, driver do **một worker đang park** nắm giữ (`try_lock`), không có "reactor thread" riêng (§8).

---

## 1. Polling model — Future không tự chạy

Future trong Rust là **lazy**: không `poll` thì không có gì xảy ra. `poll` **không chặn thread**; nó chỉ hỏi "xong chưa?" và trả `Ready(v)` hoặc `Pending`.

```mermaid
sequenceDiagram
    participant E as Executor (worker)
    participant F as Future
    participant R as Reactor (epoll/mio)
    E->>F: poll(cx)
    F->>R: đăng ký fd + cx.waker().clone()
    F-->>E: Poll::Pending
    Note over E: Worker chạy task KHÁC, không chờ
    R-->>R: [OS: gói TCP đến]
    R->>E: waker.wake()  (đưa task vào hàng đợi)
    E->>F: poll(cx)
    F-->>E: Poll::Ready(v)
```

> [!note] **[mô hình]** đúng về luồng, đơn giản về chi tiết. "Registry" thực tế là cấu trúc `ScheduledIo` gắn với từng fd chứa danh sách Waker.

**Vì sao polling mà không callback?**
- Callback: khó ghép (composability), xử lý lỗi rối ("callback hell").
- Polling: Executor toàn quyền lập lịch; Future là *dữ liệu thuần* (state machine), `?` và `Result` hoạt động bình thường; không cấp phát thêm cho mỗi lần đánh thức.
- Waker nhẹ: một `(data ptr, vtable)` — **không** phải "một function pointer" như bản cũ viết (nó là *fat pointer* gồm con trỏ dữ liệu + bảng hàm `clone/wake/wake_by_ref/drop`).

**Timeline một thread:**

```
Thread 0: [poll A → Pending] [poll B → Pending] [poll C → Ready] [poll A → Ready]
           A await IO         B await IO          C xong           A được đánh thức
```

### 1.1 Thí nghiệm [chạy]: mini-executor ~40 dòng

Để hết "ma thuật", đây là executor tối thiểu: **hàng đợi chạy + Waker = Arc<Task> tự đẩy mình lại hàng đợi**; "reactor" là một thread ngủ rồi gọi `wake`.

```rust
use std::{collections::VecDeque, future::Future, pin::Pin, task::{Context, Poll, Wake, Waker}};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Task {
    fut: Mutex<Option<Pin<Box<dyn Future<Output = ()> + Send>>>>,
    q: Arc<Mutex<VecDeque<Arc<Task>>>>,
}
impl Wake for Task {
    fn wake(self: Arc<Self>) {                 // wake = tự đưa mình vào hàng đợi
        let q = self.q.clone();
        q.lock().unwrap().push_back(self);
    }
}

struct Timer { at: Instant, started: bool }
impl Future for Timer {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if Instant::now() >= self.at { return Poll::Ready(()); }
        if !self.started {
            self.started = true;
            let w = cx.waker().clone();         // lưu Waker
            let at = self.at;
            std::thread::spawn(move || {        // "reactor" = thread ngủ rồi wake
                std::thread::sleep(at - Instant::now());
                w.wake();
            });
        }
        Poll::Pending
    }
}

fn run(q: Arc<Mutex<VecDeque<Arc<Task>>>>, n_tasks: usize) {
    let mut finished = 0;
    while finished < n_tasks {
        let t = q.lock().unwrap().pop_front();
        match t {
            Some(t) => {
                let w = Waker::from(t.clone());
                let mut cx = Context::from_waker(&w);
                let mut slot = t.fut.lock().unwrap();
                if let Some(mut f) = slot.take() {
                    if f.as_mut().poll(&mut cx).is_pending() { *slot = Some(f); } else { finished += 1; }
                }
            }
            None => std::thread::sleep(Duration::from_millis(1)), // rảnh: ngủ
        }
    }
}
```

Chạy 3 task A/B/C với timer 30/10/20 ms:

```text
log = ["A:start","B:start","C:start","B:done","C:done","A:done"]
tổng poll = 6, poll mỗi task = {"A": 2, "B": 2, "C": 2}
```

Đọc kết quả: mỗi task bị poll **đúng 2 lần** (lần 1 → `Pending` + đăng ký Waker, lần 2 sau `wake` → `Ready`). Thứ tự hoàn thành theo thời gian thức dậy, **không** theo thứ tự spawn. Tokio làm đúng khuôn này, chỉ thêm: nhiều worker, work-stealing, reactor thật (epoll) và hàng nghìn tối ưu.

> [!tip] Tương ứng Java
> `Task` ≈ `Runnable` được submit lại vào `ExecutorService` mỗi khi sự kiện đến; `Waker::wake` ≈ `executor.execute(task)`. Khác biệt lớn: Future Rust *không có stack riêng* (khác virtual thread), nên tạm dừng gần như miễn phí về bộ nhớ.

---

## 2. Bốn vai trò — bản đồ khái niệm

```mermaid
flowchart LR
    F["Future<br/>(state machine, dữ liệu thuần)"] -- "poll(cx)" --> X
    X["Executor<br/>(hàng đợi task + worker)"] -- "cx chứa" --> W["Waker"]
    F -- "clone Waker<br/>trước khi Pending" --> R["Reactor<br/>(epoll / timer)"]
    R -- "wake()" --> X
```

| Vai | Làm gì | Trong Tokio |
|---|---|---|
| Future | mô tả công việc, `poll` | `async fn`/`async {}` do compiler sinh |
| Executor | giữ hàng đợi, gọi `poll` | scheduler multi-thread / current_thread |
| Waker | "gọi tôi lại" | gắn với task; `wake` đưa task về hàng đợi |
| Reactor | chờ sự kiện OS/timer | driver (mio + timer wheel) |

---

## 3. `async fn` là state machine — và nó **không** mặc định ở heap

```rust
async fn load(id: u32) -> Result<User> {
    let url = build(id);            // state 0
    let res = http::get(url).await; // state 1: AwaitHttp { id, url }
    let body = res.text().await;    // state 2: AwaitText { id, res }
    parse(body)                     // state 3: Done
}
```

Về khái niệm, compiler sinh ra enum như sau (giữ từ bản cũ):

```rust
enum LoadFuture {
    Init { id: u32 },
    AwaitHttp { id: u32, url: String },
    AwaitText { id: u32, res: Response },
    Done,
}
```

> [!bug] Đính chính: "thứ thực sự sống trên heap"
> Future chỉ là **một giá trị** có kích thước cố định. Đã đo [chạy]: một future giữ mảng cục bộ được tạo ra, địa chỉ nằm gần con trỏ stack (`stack = true`); sau `Box::pin(f)` địa chỉ chuyển sang **heap**. `tokio::spawn` làm đúng việc đó (đặt future vào ô nhớ của task trên heap); còn `.await` trực tiếp hoặc `join!` thì future vẫn nằm *trong future cha* (stack hoặc trong state machine cha) — không cấp phát heap.

### 3.1 Kích thước — thí nghiệm [chạy]

```rust
async fn step(n: u32) -> u32 { tokio::task::yield_now().await; n + 1 }
async fn load_small(id: u32) -> u32 { let a = step(id).await; step(a).await }
async fn load(id: u32) -> u32 {
    let buf = [0u8; 1000];   let a = step(id).await;
    let tmp = [1u8; 4000];   let b = step(a).await;
    std::hint::black_box((&buf, &tmp)); b
}
```

```text
size_of_val(step future)       = 32  bytes
size_of_val(load_small future) = 40  bytes
size_of_val(load future)       = 5040 bytes   (≈ 1000 + 4000 + overhead)
```

> [!bug] Đính chính: "Size = variant lớn nhất"
> Đúng *một phần*. Compiler **chồng** (overlap) các biến chỉ sống ở trạng thái khác nhau, nhưng biến nào **sống qua `.await`** phải được lưu trong state machine, và các biến sống cùng lúc **cộng dồn**:
> ```text
> disjoint     (2 mảng 4000, mỗi mảng trong block riêng, hết trước await kế) = 4032 bytes
> overlapping  (2 mảng 4000 cùng sống qua await)                              = 8032 bytes
> ```
> Chính vì thế **mảng lớn trên stack của `async fn`** làm future phình to và việc `Box::pin`/spawn sao chép nó. Mẹo: để dữ liệu lớn vào `Box`/`Vec`, hoặc thu hẹp scope để nó kết thúc trước `.await` kế tiếp.

(Mẹo "dropped_early" `drop(a)` với kiểu `Copy` **không** kết thúc đời của biến — đã thử, không giảm kích thước; dùng block `{ }` để giới hạn scope.)

### 3.2 Vì sao cần `Pin`

`AwaitHttp` có thể giữ **tham chiếu tới một biến cục bộ khác nằm trong chính state machine** ⇒ struct tự tham chiếu. Nếu Future bị `move` sang địa chỉ khác, con trỏ nội bộ trỏ vào chỗ cũ ⇒ treo. `Pin<&mut Self>` cam kết "không bị move nữa". Compiler ép buộc điều này: gọi `.poll()` trực tiếp trên future chưa ghim cho lỗi thật [chạy]:

```text
error[E0599]: no method named `poll` found for opaque type `impl Future<Output = ()>`
  = help: method `poll` found on `Pin<&mut impl Future<Output = ()>>`
  = help: self type must be pinned to call `Future::poll`
```

Đi sâu: [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]].

### 3.3 Cấu trúc một task trong Tokio [nguồn]

Mỗi task là một ô nhớ trên heap gồm 3 phần (`runtime/task/core.rs`): `Header` (trạng thái "nóng": refcount, cờ), `Core` (scheduler + **future hoặc kết quả**, tùy giai đoạn) và `Trailer` (dữ liệu "lạnh", chứa waker của `JoinHandle`). `JoinHandle` chỉ là con trỏ tới ô nhớ này.

---

## 4. Work-stealing scheduler — cái nào đúng, cái nào là mô hình

### 4.1 Bản cũ vs mã nguồn

Bản cũ vẽ: "spawn A..F → đẩy vào queue Worker 0 (LIFO), Worker khác steal từ đuôi". Đối chiếu mã nguồn 1.55.0 [nguồn]:

| Ý | Thực tế |
|---|---|
| Hàng đợi cục bộ mỗi worker | mảng vòng cỡ **256** (`LOCAL_QUEUE_CAPACITY`) |
| Spawn/wake **từ trong worker** | vào **`lifo_slot`** (1 ô); task cũ trong slot bị đẩy xuống cuối local queue. Với `yield_now` thì đi thẳng cuối queue (`is_yield`) |
| Spawn **từ ngoài runtime** (thread khác, `block_on`) | vào **inject queue** (hàng đợi toàn cục) |
| Local queue đầy | đẩy **một nửa** local queue + task mới sang inject queue |
| Steal | lấy **một nửa** hàng đợi nạn nhân (`n - n/2`) |
| Task trong `lifo_slot` | **không** bị steal (chỉ chuyển xuống queue khi worker khác cần) |

```mermaid
flowchart TD
    OUT["spawn từ ngoài runtime"] --> INJ["Inject queue (toàn cục)"]
    IN["spawn/wake trong worker"] --> LIFO["lifo_slot (1 task)"]
    LIFO -- "đẩy task cũ" --> LQ["Local run queue (≤256)"]
    LQ -- "đầy: chuyển 1/2" --> INJ
    LQ -- "steal 1/2" --> OTHER["Worker khác (rảnh)"]
    INJ -- "worker rảnh / định kỳ kiểm tra" --> LQ
```

**Vì sao LIFO slot?** Task vừa được wake/spawn thường *dùng lại dữ liệu nóng* trong cache CPU của chính worker này (ví dụ: A gửi message cho B, B được wake ngay). LIFO slot cho B chạy kế tiếp, ưu tiên cache locality. Đổi lại có thể gây bất công — Tokio có cơ chế giới hạn (xem mã `lifo_enabled`/ngân sách); chi tiết ngoài phạm vi bài.

Mô hình đơn giản vẫn đúng cho việc *tự cân bằng tải*: worker rảnh sẽ lấy việc từ nơi khác, nên bạn không cần cấu hình.

> [!note] Kiểm chứng thực nghiệm [chạy]: task spawn trong `block_on` chạy trên **worker thread**, không phải thread gọi `block_on` — khớp với nhánh "spawn từ ngoài → inject queue → worker nhận".

### 4.2 Cooperative = bạn phải nhường

Task chỉ nhường tại `.await` trả `Pending`. Vòng lặp CPU không `.await` sẽ chiếm worker (xem 9b §1.1). Tokio có **ngân sách cooperative**: mỗi task được phép tối đa **128** thao tác tài nguyên Tokio (nhận channel, đọc socket…) mỗi lần được poll rồi các thao tác đó tự trả `Pending` để nhường [nguồn: `Budget(Some(128))`]. Nhưng ngân sách chỉ áp dụng cho **API của Tokio**; vòng `for` thuần tính toán thì không bị ảnh hưởng — vẫn cần `spawn_blocking` hoặc `consume_budget().await` / `yield_now().await` (xem 9b).

```rust
// ❌ chiếm worker
async fn bad() { loop { i += 1; } }
// ✅ nhường thủ công nếu bắt buộc
async fn ok()  { loop { i += 1; if i % 10_000 == 0 { tokio::task::yield_now().await; } } }
// ✅ tốt nhất: CPU-bound → spawn_blocking
async fn best(){ tokio::task::spawn_blocking(|| { /* nặng */ }).await.unwrap(); }
```

### 4.3 `spawn_blocking`

Pool **riêng**, không ảnh hưởng worker. **512 là trần** (`max_blocking_threads`), thread được tạo theo nhu cầu và hết việc thì tự thoát sau một thời gian rảnh — bản cũ viết như thể luôn có 512 thread là không đúng.

---

## 5. `std::Mutex` vs `tokio::Mutex` — bản chất

Thí nghiệm đầy đủ ở [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b §2.1]] [chạy]. Tóm tắt cơ chế:

```mermaid
sequenceDiagram
    participant T as Thread 0 (current_thread)
    participant A as Task A
    participant B as Task B
    Note over A,B: ❌ std::Mutex
    A->>T: lock() OK (futex, kernel)
    A->>T: .await (Pending) → thread rảnh
    T->>B: poll B
    B->>T: std lock() → CHẶN THREAD (futex wait)
    Note over T: A không được poll lại → DEADLOCK
    Note over A,B: ✅ tokio::Mutex
    A->>T: lock().await OK
    A->>T: .await (Pending)
    T->>B: poll B → lock().await → Pending (đăng ký Waker vào hàng chờ)
    T->>A: poll A tiếp → xong → drop guard → wake B
```

- Trên **multi-thread** runtime với `tokio::spawn`, trường hợp này bị compiler từ chối (guard không `Send`); deadlock thật xảy ra khi future không phải `Send` được chạy trên `current_thread`/`join!`.
- `tokio::Mutex` cấp khóa **theo thứ tự xếp hàng (FIFO)** [chạy: `[0,1,2,3]`], tạm dừng *task* chứ không chặn thread.
- Quy tắc thực tế (giữ từ bản cũ): guard không qua `.await` → `std::sync::Mutex`; qua `.await` → `tokio::sync::Mutex`; không cần chia sẻ → message passing.
- Bản cũ có "7–10 ns overhead" cho `std::Mutex`: **bỏ**, không đo được ở đây. Nếu cần so sánh, hãy đo bằng `criterion` trên máy bạn.

---

## 6. Channel — cấu trúc nội tại

### 6.1 `mpsc` — danh sách liên kết các block (không phải ring buffer)

> [!bug] Đính chính
> Bản cũ vẽ ring buffer có `head/tail`. Mã nguồn [nguồn: `sync/mpsc/block.rs`, `BLOCK_CAP = 32` trên 64-bit (16 trên 32-bit)]: dữ liệu nằm trong **danh sách liên kết các block, mỗi block chứa 32 slot**; khi block đầy, producer cấp block mới và nối vào; receiver đọc xong block thì tái chế. **Giới hạn dung lượng** của `channel(N)` không đến từ kích thước mảng mà từ **semaphore** (permit) — nên `channel(1_000_000)` không cấp sẵn 1 triệu slot.

```mermaid
flowchart LR
    S1["Sender (clone)"] --> B1
    S2["Sender (clone)"] --> B1
    subgraph LIST["Danh sách block (mỗi block 32 slot)"]
        B1["Block 0<br/>[m0 … m31]"] --> B2["Block 1<br/>[m32 …]"] --> B3["Block 2 (mới cấp)"]
    end
    SEM["Semaphore: số permit = capacity"] -. "send().await xin permit" .- S1
    R["Receiver (duy nhất)"] --> B1
```

Đo [chạy] với `channel(4)`:

```text
lúc đầu: capacity() = 4
sau 4 send: capacity() = 0, try_send → Err("no available capacity")
sau 1 recv: capacity() = 1
```

→ Permit trả lại khi receiver lấy phần tử; `send().await` khi hết permit **tạm dừng task** (đăng ký Waker) = backpressure. Chi tiết "hàng đợi người gửi chờ" là hàng đợi của semaphore.

### 6.2 `oneshot` — một ô + trạng thái nguyên tử [nguồn]

```
Arc<Inner>:
┌────────────────────────────────────────┐
│ state:   AtomicUsize  (các bit cờ)      │
│ value:   UnsafeCell<Option<T>>          │
│ tx_task: Waker  (báo khi receiver drop) │
│ rx_task: Waker  (báo khi có giá trị)    │
└────────────────────────────────────────┘
```

Khác bản cũ: có **hai** waker (một cho mỗi phía), và `state` là các bit cờ (`RX_TASK_SET`, `TX_TASK_SET`, `VALUE_SENT`, `CLOSED`…), không phải một `AtomicBool`. Sender drop mà không gửi ⇒ receiver nhận `Err(RecvError)` [chạy: `Err(RecvError(()))`] — đây là lý do nhánh "cancel" của `select!` nổ cả khi sender bị drop (9b §8.1).

### 6.3 `broadcast` — ring buffer + con trỏ riêng mỗi receiver

```
ring (dung lượng cố định) : [ m3 | m4 ]      ← ghi đè bản cũ khi đầy
tail                      : 5
Receiver A.next = 0 → muốn đọc m0 nhưng đã bị ghi đè → Err(Lagged(3)) rồi nhảy tới m3
```

Đo [chạy]: `broadcast::channel(2)`, gửi 5 tin (0..4), receiver chưa đọc:

```text
recv() = Err(Lagged(3))  rồi  Ok(3)  Ok(4)
```

→ receiver chậm **mất** 3 tin và nhận tên lỗi **`RecvError::Lagged(3)`** (bản cũ viết "LaggingError" — sai tên). Lagged **không** đóng channel; lần `recv` kế tiếp tiếp tục từ tin cũ nhất còn trong ring.

### 6.4 `watch` — một giá trị + số phiên bản

```
Shared<T>:
  value:  RwLock<T>      ← (std RwLock bên trong)
  state:  AtomicState    ← mang version
  notify_rx: BigNotify   ← danh sách người chờ (chia mảnh để giảm tranh chấp)
```

Đo [chạy]: gửi 1, 2, 3 liên tiếp ⇒ receiver `changed().await` rồi `borrow_and_update()` chỉ thấy **3**; ngay sau đó `has_changed() = false`. → `watch` là **trạng thái mới nhất**, không phải hàng đợi sự kiện; các giá trị trung gian bị "gộp". Khác bản cũ: nó dùng `RwLock<T>` + `AtomicState` (version nằm trong state nguyên tử), và phải giữ `Ref` từ `borrow()` **ngắn** (đừng giữ qua `.await` — nó giữ read lock; xem lỗi E0502 ở Bài 9).

### 6.5 Chọn channel theo access pattern

| Pattern | Channel |
|---|---|
| Hàng đợi, có backpressure | `mpsc` (bounded) |
| Request → Response một lần | `oneshot` |
| Sự kiện → N subscriber, **tất cả** nhận | `broadcast` (chấp nhận `Lagged`) |
| Trạng thái → N subscriber, chỉ cần **mới nhất** | `watch` |

Java: `BlockingQueue` ≈ `mpsc`; `CompletableFuture` ≈ `oneshot`; Reactor `Sinks.many().multicast()` ≈ `broadcast`; `AtomicReference` + listener ≈ `watch`.

---

## 7. `select!` — đua trong bộ nhớ

```rust
tokio::select! {
    r = future_a => { /* … */ }
    r = future_b => { /* … */ }
    _ = sleep(timeout) => { /* … */ }
}
```

Mô hình (đúng với implementation hiện tại, chi tiết macro thì khác):

1. Các future được **ghim trên stack** của future cha (không cấp phát heap).
2. Mỗi lượt poll, **thứ tự nhánh được xáo ngẫu nhiên** (công bằng) trừ khi có `biased;` [Bài 9: đã đo].
3. Khi có nhánh `Ready` đầu tiên → chạy handler, **drop** các future còn lại (drop = hủy).
4. Điều kiện nhánh không khớp mẫu (`Some(x) = rx.recv()` nhận `None`) → nhánh bị vô hiệu hóa, `select!` tiếp tục chờ nhánh khác.

**Cancel-safety:** future bị drop giữa chừng *không* chạy tiếp phần còn lại ⇒ thao tác nhiều bước (đã gửi nửa bản ghi) có thể dở dang. Chỉ đặt future cancel-safe vào `select!` (`recv`, `sleep`, `accept`, `cancelled`), việc nhiều bước chạy ngoài và kiểm tra `CancellationToken` *giữa* các bước (9b §9).

---

## 8. Toàn cảnh runtime — sửa lại cho đúng

```mermaid
flowchart TB
    subgraph RT["Tokio multi-thread runtime"]
        INJ["Inject queue"]
        subgraph W["N worker thread (N = số core)"]
            W0["W0: lifo_slot + local queue(256)"]
            W1["W1: lifo_slot + local queue(256)"]
            W2["W2 ..."]
        end
        DRV["Driver (mio epoll + timer wheel + signal)<br/>do worker đang PARK nắm giữ (try_lock)"]
        BLK["Blocking pool (spawn_blocking)<br/>tối đa 512 thread, tạo theo nhu cầu"]
    end
    SP["tokio::spawn từ ngoài"] --> INJ
    INJ --> W
    W <--> DRV
```

> [!bug] Đính chính: không có "reactor thread" riêng
> Mã nguồn [`scheduler/multi_thread/park.rs`] cho thấy khi một worker hết việc và `park`, nó thử `try_lock` driver dùng chung: ai giành được thì **chính worker đó** gọi `epoll_wait`/xử lý timer; các worker còn lại ngủ trên condvar. Khi sự kiện đến, worker đó gọi `wake` cho các task liên quan rồi tiếp tục lập lịch. Không có thread chuyên chờ IO cho multi-thread runtime.

**So sánh với Spring WebFlux (giữ từ bản cũ):**

| Java | Rust |
|---|---|
| Reactor Netty (netty event loop) | Tokio + mio |
| EventLoop thread | Worker thread |
| `Mono`/`Flux` | `Future`/`Stream` |
| `Schedulers.boundedElastic()` | `spawn_blocking` pool |
| `Schedulers.parallel()` | worker pool |

Khác biệt cốt lõi: Netty gắn *một kênh* vào *một event loop*; Tokio **work-stealing** nên một task có thể được các worker khác nhau poll ở các lần khác nhau (vì thế future phải `Send`).

---

## 9. `spawn` vs `await` vs `join!` — dùng gì khi nào

```
Tình huống                                    Giải pháp
────────────────────────────────────────────────────────────────
2 việc async, cần CẢ HAI kết quả              tokio::join!(a, b)
2 việc async, lấy cái xong trước              tokio::select!{ .. }
Fire-and-forget                               tokio::spawn(task)
Cần kết quả nhưng chạy độc lập                let h = spawn(..); h.await
CPU-bound (> ~vài chục µs, tùy bạn đo)        spawn_blocking(|| work)
Tuần tự đơn giản nhất                         let a = f1().await; let b = f2().await;
```

| | Bộ nhớ | Song song thật? |
|---|---|---|
| `join!` | poll các future trong **cùng task** (stack, không cấp phát) | **Không** — cùng một task, cùng một lúc chỉ một future được poll |
| `spawn` | cấp ô nhớ task trên **heap**; `JoinHandle` trỏ tới | **Có** — nhiều worker |
| `select!` | ghim trên stack, drop kẻ thua | không |

> [!bug] Đính chính ngầm của bản cũ
> "join! → song song" dễ gây hiểu nhầm: `join!` cho **đồng thời (concurrency)** trong một task, không cho **song song (parallelism)**. Muốn dùng nhiều core: `spawn` từng việc.

---

## 10. Waker — cầu nối Reactor ↔ Executor

```
Waker = { data: *const (), vtable: &RawWakerVTable }
vtable = { clone, wake, wake_by_ref, drop }
```

**Luồng đăng ký:**
1. `poll(cx)` → Future cần chờ → `cx.waker().clone()` (tăng refcount của task).
2. Lưu Waker vào chỗ chờ sự kiện (mục `ScheduledIo` của fd, timer entry, hàng chờ của `Mutex`/channel…).
3. Trả `Poll::Pending`.

**Luồng đánh thức:**
1. Sự kiện xảy ra (driver nhận epoll event; hoặc `tx.send`; hoặc guard bị drop).
2. `waker.wake()` → `schedule_task` của runtime: nếu đang ở worker thread của runtime → `lifo_slot`/local queue; ngược lại → inject queue [nguồn: `worker.rs: schedule_task / push_remote_task`].
3. Worker poll task → `Ready`. Waker drop → refcount giảm.

**Quy tắc vàng khi tự viết Future:** mỗi lần trả `Pending`, **phải** đã đăng ký Waker *của lần poll hiện tại* (hoặc đảm bảo waker cũ vẫn đánh thức đúng task). Quên → task treo vĩnh viễn, không lỗi. Ở mini-executor §1.1, `Timer` đăng ký waker ở lần poll đầu — đủ vì timer chỉ một lần.

Sau khi đã đăng ký, **không có syscall** mỗi lần chờ: thread bận `epoll_wait` ở nền (trên worker đang park), không đốt CPU.

---

## 11. Ví dụ PDMS: vết của một yêu cầu "tải lên hồ sơ"

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Axum handler (task)
    participant DB as Pool DB (Semaphore)
    participant K as Kafka producer
    C->>A: POST /documents
    A->>DB: acquire().await  (hết permit → Pending, đăng ký Waker vào semaphore)
    Note over A: Worker chạy task khác
    DB-->>A: wake (permit trả về)
    A->>DB: INSERT … .await (Pending → IO)
    DB-->>A: wake (socket có dữ liệu)
    A->>K: send().await (backpressure nếu producer đầy)
    A-->>C: 201
```

Mỗi `.await` ở trên là một điểm "poll → Pending → wake → poll". Chỉ **một** thứ có thể làm sập mô hình: một lời gọi **chặn** (JDBC kiểu sync, `std::fs` lớn, mã tính toán nặng, hoặc khóa std giữ qua await) trong handler ⇒ worker bị giữ ⇒ mọi task trên worker đó chậm. Khi nhận thấy độ trễ "răng cưa" mà CPU thấp: tìm lời gọi chặn bằng `tokio-console` (9b §12) hoặc thử `spawn_blocking`. *(Phân tích dựa trên mô hình; chưa đo trên PDMS thật.)*

---

## 12. ⚠️ Bẫy & sai lầm thường gặp

| # | Niềm tin sai | Sự thật | Cách kiểm |
|---|---|---|---|
| 1 | "Future chạy ngay khi tạo" | lazy, phải `.await`/spawn | tạo `async {}` không `.await`: không in gì |
| 2 | "async fn nằm trên heap" | giá trị, stack cho tới khi Box/spawn | §3 |
| 3 | "Size = biến lớn nhất" | biến sống đồng thời cộng dồn | §3.1: 4032 vs 8032 |
| 4 | "`join!` là song song" | đồng thời trong 1 task | dùng `spawn` |
| 5 | "mpsc là ring buffer" | block list 32 slot + semaphore | §6.1 |
| 6 | "broadcast không bao giờ mất tin" | `Lagged(n)` | §6.3 |
| 7 | "watch là hàng đợi" | chỉ giá trị mới nhất | §6.4 |
| 8 | "Có thread riêng chờ IO" | worker đang park giữ driver | §8 |
| 9 | "`spawn_blocking` luôn có 512 thread" | 512 là trần | §4.3 |
| 10 | "Quên `wake` cũng chạy" | task treo, không báo lỗi | §10 |
| 11 | Gọi `.poll()` trực tiếp | E0599, cần `Pin<&mut>` | §3.2 |

---

## 13. Hiệu năng — lưu ý (không có con số bịa)

- Chi phí của một task: một lần cấp phát heap (kích thước = future + header/trailer). Future phình to (mảng lớn qua `.await`) ⇒ **mỗi spawn tốn bộ nhớ lớn**; kiểm bằng `size_of_val(&fut)` như §3.1.
- Task "tí hon" thì chi phí lập lịch lấn át: đã đo ở 9b §10.3 (500 000 task ≈ 650 ms vs 500 task chia lô ≈ 2.2 ms — một lần chạy, 2 core).
- LIFO slot tối ưu cache nhưng có thể làm trễ task khác — nếu bạn nghi ngờ, `Builder::disable_lifo_slot()` có trong mã nguồn (cờ `disable_lifo_slot`); **chưa thử ảnh hưởng thực tế ở đây**.
- Không đặt `std::Mutex` quanh cấu trúc lớn rồi giữ qua `.await`; xem 9b.

---

## 14. Bài tập

### Mức 1 — Nhớ
1. Kể 4 vai trò (Future, Executor, Waker, Reactor) và mỗi vai làm gì.
2. `Poll::Pending` nghĩa là gì? Điều gì **bắt buộc** phải xảy ra trước khi trả `Pending`?
3. Bốn loại channel Tokio và pattern của mỗi loại?

### Mức 2 — Hiểu
4. Vì sao future của `async fn` có thể không `Unpin` và vì sao cần `Pin`?
5. Hai mảng 4000 byte, một async fn có kích thước 4032 và một có 8032 — điều gì khác nhau giữa chúng?
6. Giải thích vì sao `join!(a, b)` không dùng được nhiều core nhưng `spawn(a); spawn(b)` thì có.
7. Vì sao receiver `broadcast` chậm nhận `Lagged` thay vì làm sender bị chặn?

### Mức 3 — Áp dụng
8. Mở rộng mini-executor §1.1: thêm `spawn` từ trong task (task con), và đếm số lần poll của từng task. Cho nhiều `Timer` song song và quan sát thứ tự.
9. Viết `Future` đếm ngược: `Countdown(n)` trả `Pending` n lần (tự `wake_by_ref` ngay) rồi `Ready`. Dùng mini-executor để xác nhận số lần poll = n + 1.
10. Đo `size_of_val` của một handler Axum thực tế trong PDMS (dùng `std::mem::size_of_val(&handler_future)`); tìm biến lớn sống qua `.await` và thu nhỏ bằng `Box`.

<details>
<summary>💡 Gợi ý</summary>

- (2) Phải đã đăng ký Waker (hoặc đã sắp xếp để ai đó sẽ `wake`), nếu không task treo.
- (5) Mảng thứ hai sống qua `.await` cùng lúc với mảng đầu (8032) so với hai mảng trong block riêng, không đồng thời (4032).
- (7) Broadcast ưu tiên không để receiver chậm kéo sender chậm; đổi lại receiver chấp nhận mất tin (`Lagged`). Nếu không muốn mất: dùng `mpsc` riêng cho từng subscriber.
- (8) `Task` giữ `Arc<Mutex<VecDeque>>`; `spawn` = tạo `Arc<Task>` mới và đẩy vào queue.
- (9) `cx.waker().wake_by_ref(); Poll::Pending` — chạy lại ngay ở vòng sau.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi vẽ được sơ đồ poll → Pending → wake → poll và chỉ ra ai gọi `wake`.
- [ ] Tôi biết future không ở heap cho đến khi `Box`/`spawn`.
- [ ] Tôi phân biệt được `join!` (đồng thời) với `spawn` (song song).
- [ ] Tôi mô tả đúng mpsc (block list + semaphore), broadcast (`Lagged`), watch (mới nhất).
- [ ] Tôi biết local queue 256, LIFO slot, steal một nửa, ngân sách coop 128 là **chi tiết triển khai** có thể đổi giữa các phiên bản.

> [!caution] Chi tiết triển khai có thể thay đổi
> Các hằng số (256, 128, 32) và cấu trúc nội bộ đọc từ **tokio 1.55.0**. Chúng không phải API ổn định; đừng viết code phụ thuộc vào chúng.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async cơ bản]]
- [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Tokio Advanced — API & Patterns]]
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: Async Internals & Pin]]
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: Axum — áp dụng thực tế]]
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98→1.100]]
- [[_moc/MOC-Rust|MOC Rust]]
