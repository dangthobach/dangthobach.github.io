---
type: course
domain: languages/rust
status: active
created: 2026-04-18
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, tokio, async, concurrency]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]"]
---

# Bài 9b: Tokio Advanced — Khóa, Giới Hạn, Hủy, Tắt Êm

> [!info] Phiên bản & phạm vi kiểm chứng
> - Code trong bài **đã biên dịch và chạy thật** với `rustc 1.97.0` (Edition 2024), `tokio 1.55.0`, `tokio-util 0.7.20`, `tokio-stream 0.1.19`, `futures 0.3.34`, `bytes 1.12.2` (ngày 22/12/2026).
> - Mọi con số đo là **một lần chạy trên máy 2 core**, chỉ để so *bậc độ lớn / hành vi*, không phải benchmark chuẩn.
> - Chỗ nào chỉ dựa vào tài liệu, chưa chạy thử, được ghi rõ **(chưa kiểm chứng)**.
> - Tiền đề: [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]] (Future, spawn, channel, select!). Cú pháp mới của Rust 1.85–1.100: xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] và [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]].

> [!abstract] Sau bài này bạn làm được
> 1. Chọn đúng khóa (`std` vs `tokio` Mutex, RwLock) và **giải thích bằng thí nghiệm** vì sao.
> 2. Viết pool giới hạn tài nguyên bằng `Semaphore` **không bị lỗi permit thả sớm**.
> 3. Phân biệt `notify_one` / `notify_waiters`, 3 chế độ `MissedTickBehavior`, `buffered` / `buffer_unordered`.
> 4. Thiết kế hủy (`CancellationToken`) và tắt êm (`TaskTracker`) mà **không cắt đôi đơn vị công việc**.
> 5. Đo chi phí tiểu-task, dùng `read_buf`/`Bytes`, actor, `tokio-console`.

> [!warning] Đính chính so với bản cũ (ngày 22/12/2026)
> Bản cũ của bài này có 6 chỗ sai hoặc gây hiểu nhầm. Kiến thức cũ vẫn được giữ, chỉ được sửa và đánh dấu "Đính chính":
> 1. "Giữ `std::Mutex` qua `.await` → UB / deadlock" — **không có UB**. Với `tokio::spawn` đó là *lỗi biên dịch* (guard không `Send`); deadlock chỉ xảy ra khi bạn cố tình/vô tình chạy trên `current_thread` hoặc `join!` trong cùng task (§2.1).
> 2. "Writer starvation của `RwLock`" — `tokio::sync::RwLock` là **write-preferring, công bằng (FIFO)**; vấn đề thật là **đọc đệ quy bị treo** (§2.3).
> 3. `DbPool::acquire` thả `_permit` ngay cuối hàm ⇒ **không giới hạn gì cả** (đo: 8 kết nối sống với permit = 2). Cách sửa ở §3.1.
> 4. `join_all(..).map(|r| r.unwrap())` làm **panic lây** khi một task panic (§3.2).
> 5. Mẫu graceful shutdown dùng `select!` bao cả đơn vị việc làm **cắt đôi việc đang chạy**, comment "finish current work" là sai (§9).
> 6. `buffer_unordered` **không có** trong `tokio_stream::StreamExt` (lỗi E0599) — nó nằm ở `futures::StreamExt`; `console-subscriber` đã lên 0.5 và cần `--cfg tokio_unstable` (§6, §12).

---

## 1. Bức tranh lớn

```mermaid
flowchart LR
    subgraph Runtime["Tokio multi-thread runtime"]
        W0["Worker 0<br/>local queue"] --- W1["Worker 1<br/>local queue"] --- W2["Worker 2<br/>local queue"]
        G["Global (inject) queue"]
        B["Blocking pool<br/>(spawn_blocking)"]
    end
    IO["Reactor (epoll/kqueue)<br/>+ timer wheel"] -- "Waker::wake" --> Runtime
    T["Task = Future + state"] --> W0
    W1 -. "steal" .-> W0
```

Các công cụ của bài này xếp theo **câu hỏi bạn đang giải**:

| Câu hỏi | Công cụ | Mục |
|---|---|---|
| Nhiều task đụng cùng dữ liệu? | `Mutex` / `RwLock` / **actor** | §2, §11 |
| Tối đa N việc cùng lúc? | `Semaphore` | §3 |
| "Có chuyện xảy ra" (không kèm dữ liệu)? | `Notify` | §4 |
| N task phải gặp nhau ở một mốc? | `Barrier` | §4 |
| Việc định kỳ? | `interval` | §5 |
| Dòng dữ liệu async? | `Stream` | §6 |
| Đọc/ghi mạng, file? | `AsyncRead`/`AsyncWrite` | §7 |
| Dừng việc đang chạy? | `CancellationToken`, drop | §8 |
| Tắt service mà không mất việc? | `TaskTracker` + token | §9 |

### 1.1 Scheduler: work-stealing và cooperative scheduling

```
Multi-thread runtime (mặc định):

Worker 0: [Task A] → [Task C] → [Task E] ← steal từ Worker 1
Worker 1: [Task B] → [Task D] → idle
Worker 2: [Task F] → idle

Worker rảnh "ăn cắp" task từ hàng đợi của worker bận → tự cân bằng tải.
```

- **Cooperative:** task chỉ bị tạm dừng tại `.await` trả `Poll::Pending`. Không có preemption: vòng lặp CPU không có `.await` chiếm trọn 1 worker.
- Mặc định `worker_threads` = số core (đã đọc `builder.rs` của tokio 1.55.0: giá trị `None` = số core); `max_blocking_threads` mặc định **512** (cũng đã xác nhận trong mã nguồn).
- Chi tiết bên trong như LIFO slot, kích thước local queue (256), "coop budget" (128 lần/poll) là theo tài liệu/blog Tokio **(chưa kiểm chứng trong bài này)**. Muốn xem hình minh họa: [[Rust-Zero-To-Hero/Bai-9c-Tokio-Internals-Visual|Bài 9c]].

**Vòng đời task:**

```mermaid
stateDiagram-v2
    [*] --> Scheduled: spawn
    Scheduled --> Running: worker poll
    Running --> Pending: await trả Pending (đăng ký Waker)
    Pending --> Scheduled: Waker.wake() khi IO sẵn sàng / timer
    Running --> Ready: trả Ready
    Ready --> [*]
```

```rust
// ❌ Chiếm worker: không bao giờ trả quyền (vòng lặp ngớ ngẩn nhưng minh họa đúng)
async fn compute_intensive() {
    let mut i = 0u64;
    loop {
        i = i.wrapping_add(1); // không có .await
        if i == u64::MAX { break; }
    }
}

// 🟡 Nhường định kỳ — đúng nhưng "thủ công"
async fn compute_friendly() {
    let mut i = 0u64;
    loop {
        i = i.wrapping_add(1);
        if i % 10_000 == 0 { tokio::task::yield_now().await; }
        if i == u64::MAX { break; }
    }
}

// ✅ CPU nặng → blocking pool
async fn compute_correct() {
    tokio::task::spawn_blocking(|| { /* tính toán nặng */ }).await.unwrap();
}
```

> [!note] Bổ sung hiện đại
> `tokio::task::consume_budget().await` (đã chạy thử: biên dịch và hoạt động) là cách "nhường theo ngân sách coop" nhẹ hơn `yield_now` khi bạn có vòng lặp dài chỉ gọi hàm sync. Dùng khi vòng lặp *không* đáng đưa sang `spawn_blocking` (công việc nhỏ nhưng lặp rất nhiều). Rayon / `spawn_blocking` vẫn là lựa chọn mặc định cho CPU-bound thật sự.

---

## 2. Khóa trong async

### 2.1 `std::sync::Mutex` qua `.await` — thí nghiệm

> [!bug] Đính chính
> Bản cũ viết "UB / deadlock". Thực tế có **ba** trạng thái khác nhau:

**(a) `tokio::spawn` (multi-thread): lỗi biên dịch.** `MutexGuard` không `Send`, future giữ nó qua `.await` không `Send`:

```text
error: future cannot be sent between threads safely
  = help: within `{async block}`, the trait `Send` is not implemented
          for `std::sync::MutexGuard<'_, i32>`
```

**(b) `current_thread` / `join!` trong cùng một task: không cần `Send` → biên dịch qua → deadlock thật.** Chạy thử, với watchdog thread 500 ms:

```rust
let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
rt.block_on(async {
    let m = Arc::new(std::sync::Mutex::new(0));
    let (m1, m2) = (m.clone(), m.clone());
    let a = async move { let _g = m1.lock().unwrap(); sleep(Duration::from_millis(20)).await; };
    let b = async move { sleep(Duration::from_millis(5)).await; let _g = m2.lock().unwrap(); };
    tokio::join!(a, b);
});
// Kết quả đo: DEADLOCK (quá 500ms)
```

Cơ chế: `a` giữ khóa rồi `.await`; `b` chạy trên **cùng thread**, gọi `lock()` *chặn thread* ⇒ `a` không bao giờ được poll lại để nhả khóa.

**(c) Cùng kịch bản với `tokio::sync::Mutex`:** chạy xong, kết quả `11`. `lock().await` chỉ tạm dừng *task*, thread vẫn chạy được `a`.

```mermaid
sequenceDiagram
    participant T as Thread (current_thread)
    participant A as Task a
    participant B as Task b
    A->>T: lock() OK, giữ guard
    A->>T: .await sleep (Pending)
    T->>B: poll b
    B->>T: std lock() → CHẶN THREAD
    Note over T: a không bao giờ được poll lại → deadlock
```

**Quy tắc chọn khóa (giữ từ bản cũ, bổ sung cột lý do):**

| Tình huống | Dùng | Lý do |
|---|---|---|
| Guard **không** qua `.await` | `std::sync::Mutex` | rẻ nhất; đúng nhất |
| Guard qua `.await` | `tokio::sync::Mutex` | khóa hỗ trợ tạm dừng task |
| Đọc nhiều, ghi ít | `RwLock` (std hoặc tokio, theo quy tắc trên) | nhiều reader song song |
| Trạng thái phức tạp, nhiều thao tác liên quan | **actor** (§11) | không khóa, tuần tự |

> [!tip] Lối tắt "dùng `tokio::Mutex` cho an toàn" thường là sai
> `tokio::Mutex` chậm hơn `std::Mutex` và chỉ cần khi *thật sự* giữ khóa qua `.await`. Cách tốt nhất vẫn là **không giữ khóa qua `.await`** (xem 2.4).

### 2.2 `tokio::sync::Mutex`: công bằng FIFO, `try_lock`

Thí nghiệm: giữ khóa, 4 task xếp hàng theo thứ tự 0..3, nhả khóa:

```text
try_lock khi đang giữ: true     (trả Err)
thứ tự cấp khóa (FIFO) = [0, 1, 2, 3]
```

Khóa cấp theo thứ tự xếp hàng. `try_lock()` không chờ, hữu ích khi "bận thì bỏ qua".

```rust
use tokio::sync::Mutex;
use std::sync::Arc;

struct AppState { cache: Mutex<HashMap<String, String>> }

async fn handler(state: Arc<AppState>) {
    let mut cache = state.cache.lock().await;
    let value = fetch_from_db("key").await; // OK — Mutex của tokio được giữ qua .await
    cache.insert("key".to_string(), value);
} // guard drop → nhả khóa
```

### 2.3 `RwLock`

```rust
use tokio::sync::RwLock;
let lock = Arc::new(RwLock::new(HashMap::<String, User>::new()));

async fn read_user(lock: Arc<RwLock<HashMap<String, User>>>, id: &str) -> Option<User> {
    lock.read().await.get(id).cloned()      // nhiều reader đồng thời
}
async fn update_user(lock: Arc<RwLock<HashMap<String, User>>>, user: User) {
    lock.write().await.insert(user.id.clone(), user); // độc quyền
}
```

> [!bug] Đính chính: "writer starvation"
> Thí nghiệm: 4 reader đọc liên tục (mỗi vòng `read().await` + `yield_now`), một writer xin khóa ghi.
> ```text
> writer chờ giữa 4 reader liên tục: 0ms
> ```
> Writer **không bị đói**: RwLock của Tokio cấp khóa theo hàng đợi công bằng; reader mới đến sau writer phải chờ sau writer.

**Hệ quả đáng sợ thật sự: đọc đệ quy.** Task giữ `read()` rồi `read()` lần nữa trong khi có writer đang chờ ⇒ lần 2 xếp sau writer, writer chờ lần 1 nhả ⇒ **treo**:

```rust
let r1 = l.read().await;                         // task X giữ read
let l2 = l.clone();
let w = tokio::spawn(async move { *l2.write().await += 1; }); // writer xếp hàng
sleep(20ms).await;
timeout(100ms, l.read()).await                   // → Err: TREO (timeout)
```

```text
read lần 2 khi đã có writer chờ (cùng task giữ read lần 1): TREO (timeout)
```

Quy tắc: **không bao giờ lấy khóa lần hai khi còn giữ khóa lần một**, kể cả "chỉ đọc". Java `ReentrantReadWriteLock` cho phép reentrant read; Tokio **không**.

### 2.4 Giảm phạm vi khóa

```rust
// ❌ Giữ khóa trong lúc await IO
async fn bad(state: Arc<Mutex<Cache>>) -> Result<String, Error> {
    let mut cache = state.lock().await;
    let result = expensive_io_call().await; // khóa bị giữ suốt lúc chờ IO
    cache.set("key", &result);
    Ok(result)
}

// ✅ Clone ra → nhả khóa → await → khóa lại để ghi
async fn good(state: Arc<Mutex<Cache>>) -> Result<String, Error> {
    let cached = { state.lock().await.get("key").cloned() }; // khóa nhả ở cuối block
    if let Some(v) = cached { return Ok(v); }
    let result = expensive_io_call().await?;
    state.lock().await.set("key", &result);
    Ok(result)
}
```

⚠️ Bản "good" có **cache stampede**: N task cùng miss ⇒ N lần gọi IO. Giải pháp "single-flight" (một loader duy nhất) đã được đo ở [[Rust-Zero-To-Hero/Bai-8b-Cache-Eviction-Policies|Bài 8b]] với `moka::get_with`.

### 2.5 So sánh Java

| Java | Rust/Tokio | Khác biệt cốt lõi |
|---|---|---|
| `synchronized` / `ReentrantLock` | `std::Mutex` / `tokio::Mutex` | Rust: khóa *sở hữu dữ liệu* (`Mutex<T>`), guard là RAII |
| `ReentrantReadWriteLock` | `RwLock` | Java reentrant read; Tokio **không** (treo) |
| Virtual thread bị pin khi giữ `synchronized` (trước JDK 24; JEP 491 đã bỏ pinning ở JDK 24) | giữ `std::Mutex` qua await bị compiler từ chối khi `spawn` | Rust bắt lỗi *lúc biên dịch* |

---

## 3. Semaphore — giới hạn tài nguyên

### 3.1 ❌ Bug trong bản cũ: permit thả quá sớm

Bản cũ:

```rust
async fn acquire(&self) -> DbConnection {
    let _permit = self.semaphore.acquire().await.unwrap();
    DbConnection::new()           // _permit drop NGAY ở đây, trước khi caller dùng connection
}
```

`_permit` là biến cục bộ, drop khi hàm trả về ⇒ semaphore chỉ giới hạn *tốc độ cấp phát*, không giới hạn *số kết nối đang sống*. Đo với permit = 2, 8 task, mỗi task giữ kết nối 10 ms:

```text
pool permits=2, BUGGY (permit drop cuối acquire): số kết nối sống tối đa = 8
pool permits=2, FIXED (permit nằm trong Conn):    số kết nối sống tối đa = 2
```

**Sửa: đưa permit vào bên trong kết nối (RAII)** để khi caller drop kết nối thì mới trả slot:

```rust
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub struct DbConnection {
    // ... kết nối thật
    _permit: OwnedSemaphorePermit, // drop DbConnection ⇒ drop permit ⇒ trả slot
}

pub struct DbPool { sem: Arc<Semaphore> }

impl DbPool {
    pub fn new(max: usize) -> Self { Self { sem: Arc::new(Semaphore::new(max)) } }

    pub async fn acquire(&self) -> DbConnection {
        let permit = self.sem.clone().acquire_owned().await.expect("semaphore chưa bị close");
        DbConnection { _permit: permit }
    }
}
```

> [!tip] Vì sao `acquire_owned`?
> `acquire()` trả `SemaphorePermit<'a>` mượn `&Semaphore` ⇒ không nhét vào struct trả ra ngoài và không `move` qua `tokio::spawn`. `acquire_owned()` trả `OwnedSemaphorePermit` (sở hữu `Arc<Semaphore>`), sống qua ranh giới task.

**Ví dụ PDMS:** import hàng nghìn hồ sơ scan → upload lên object storage / gọi service OCR. Semaphore(16) bảo vệ downstream khỏi bị đánh sập; permit nằm trong "upload ticket" nên giới hạn đúng số upload *đang chạy*.

### 3.2 Rate-limit khi gọi HTTP: bản đã sửa

Bản cũ: `join_all(tasks).map(|r| r.unwrap())` — **một task panic** ⇒ `JoinError` ⇒ `unwrap` panic ⇒ cả hàm sập. Dùng `JoinSet` (Bài 9) và trả lỗi:

```rust
async fn rate_limited_fetch(
    sem: Arc<Semaphore>,
    urls: Vec<String>,
) -> Vec<Result<String, FetchError>> {
    let mut set = tokio::task::JoinSet::new();
    for url in urls {
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.map_err(|_| FetchError::Closed)?;
            let body = reqwest::get(&url).await?.text().await?;
            Ok::<_, FetchError>(body)
        });
    }
    let mut out = Vec::new();
    while let Some(joined) = set.join_next().await {
        out.push(match joined {
            Ok(r) => r,                              // kết quả của chính tác vụ
            Err(e) => Err(FetchError::TaskFailed(e.to_string())), // panic/cancel
        });
    }
    out // thứ tự = thứ tự hoàn thành; nếu cần giữ thứ tự, xem buffered ở §6
}
```

(`FetchError` bạn tự định nghĩa bằng `thiserror` — xem [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]. `reqwest` không được biên dịch trong bài này.)

### 3.3 `acquire_owned` qua ranh giới spawn (giữ từ bản cũ)

```rust
let permit = semaphore.clone().acquire_owned().await.unwrap();
tokio::spawn(async move {
    do_work().await;
    drop(permit); // thả tường minh (hoặc để drop cuối task)
});
```

Java: `java.util.concurrent.Semaphore` — nhưng quên `release()` trong `finally` là lỗi kinh điển; Rust dùng RAII nên chỉ lỗi khi permit bị drop *sớm* như §3.1.

---

## 4. Notify & Barrier

### 4.1 `Notify`: "có chuyện xảy ra" (không có dữ liệu)

```rust
let notify = Arc::new(Notify::new());
let n = notify.clone();
tokio::spawn(async move { n.notified().await; println!("Event received!"); });

tokio::time::sleep(Duration::from_secs(1)).await;
notify.notify_one();        // đánh thức 1 waiter
// notify.notify_waiters(); // đánh thức TẤT CẢ waiter đang chờ ngay lúc này
```

**Điểm tinh tế (đã đo):** nếu *chưa có ai chờ*:

```text
notify_one TRƯỚC khi chờ      → notified() trả ngay: true    (lưu 1 permit)
notify_waiters TRƯỚC khi chờ  → notified() trả ngay: false   (tín hiệu MẤT)
```

| | Có waiter | Chưa có waiter |
|---|---|---|
| `notify_one` | đánh thức 1 | **lưu 1 permit** cho lần `notified()` kế tiếp |
| `notify_waiters` | đánh thức tất cả | **không lưu gì** |

Hệ quả: dùng `notify_waiters` cho "broadcast sự kiện" thì phải đảm bảo *đã đăng ký* `notified()` trước (có thể tạo future `notified()` rồi mới kiểm tra điều kiện). Nếu cần "trạng thái" thay vì "sự kiện", dùng `watch` (Bài 9).

**Notify vs mpsc:** `Notify` = tín hiệu, không dữ liệu, không hàng đợi; `mpsc` = truyền dữ liệu có thứ tự.

### 4.2 `Barrier`

```rust
let barrier = Arc::new(Barrier::new(3)); // đợi đủ 3 task
for i in 0..3 {
    let b = barrier.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(i as u64 * 100)).await; // chuẩn bị
        let r = b.wait().await;     // cả 3 phải đến đây
        if r.is_leader() { /* đúng 1 task là leader */ }
    });
}
```

Đo (3 task đến lúc 0/30/60 ms): thời gian chờ ≈ `[60, 30, 0]` ms, **đúng 1 leader**. Task đến sớm chờ lâu nhất. Tương đương Java `CyclicBarrier` (Tokio Barrier cũng tái sử dụng được theo thế hệ).

---

## 5. `interval` — việc định kỳ

```rust
use tokio::time::{interval, interval_at, Duration, Instant, MissedTickBehavior};

let mut ticker = interval(Duration::from_secs(5));
loop {
    ticker.tick().await;   // tick ĐẦU TIÊN trả ngay lập tức
    send_heartbeat().await;
}
```

**Thí nghiệm 3 chế độ miss tick:** chu kỳ 20 ms, ở tick thứ 2 làm việc 70 ms (chậm hơn 3 chu kỳ). Thời điểm các tick (ms, làm tròn):

```text
Burst (mặc định): [0, 20, 90, 90, 90]     ← bù liền 3 tick bị lỡ rồi mới theo nhịp
Skip:             [0, 20, 90, 100, 120]   ← bỏ tick lỡ, quay về lưới 0,20,40...
Delay:            [0, 20, 90, 110, 130]   ← tính lại lưới từ lúc trễ (mỗi tick cách 20ms từ 90)
```

```mermaid
gantt
    dateFormat X
    axisFormat %s
    section Lưới lý tưởng
    tick :0, 1
    tick :20, 1
    tick :40, 1
    tick :60, 1
    tick :80, 1
    tick :100, 1
    section Burst
    tick :0, 1
    tick :20, 1
    "đồng loạt 3 tick" :90, 1
    section Skip
    tick :0, 1
    tick :20, 1
    tick :90, 1
    tick :100, 1
    section Delay
    tick :0, 1
    tick :20, 1
    tick :90, 1
    tick :110, 1
```

| Chế độ | Dùng khi | Tương đương Java |
|---|---|---|
| `Burst` | cần "đủ số lần" (đếm sự kiện) | `scheduleAtFixedRate` (bù để đuổi kịp) |
| `Skip` | chỉ cần "mới nhất" (cập nhật cache, heartbeat) | — |
| `Delay` | khoảng cách tối thiểu giữa 2 lần chạy | `scheduleWithFixedDelay` (gần nhất) |

> [!warning] `interval(Duration::ZERO)` **panic** với thông báo ``period` must be non-zero.` (đã chạy thử).

```rust
// Bắt đầu sau 10s, rồi mỗi 60s
let mut ticker = interval_at(Instant::now() + Duration::from_secs(10), Duration::from_secs(60));
loop { ticker.tick().await; cleanup_old_records().await; }
```

> [!tip] Nếu job tốn nhiều hơn chu kỳ, `Burst` có thể chạy *nối đuôi* nhau liên tục. Với job nặng định kỳ trong PDMS (dọn hồ sơ hết hạn lưu trữ), dùng `Skip` hoặc `Delay` và đặt `timeout` cho mỗi lần chạy.

---

## 6. Stream — lặp bất đồng bộ

```rust
trait Stream {
    type Item;
    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>>;
}
```

### 6.1 Adapter cơ bản (`tokio_stream`)

```rust
use tokio_stream::StreamExt;
let v: Vec<i32> = tokio_stream::iter(0..100).filter(|x| x % 2 == 0).map(|x| x * 2).take(5).collect().await;
// → [0, 4, 8, 12, 16]   (đã chạy)
```

### 6.2 Từ channel

```rust
use tokio_stream::wrappers::ReceiverStream;
let (tx, rx) = mpsc::channel(4);
tokio::spawn(async move { for i in 0..6 { tx.send(i).await.unwrap(); } });
let got: Vec<i32> = ReceiverStream::new(rx).collect().await; // [0,1,2,3,4,5]
```

### 6.3 Chạy đồng thời có giới hạn: `buffer_unordered` / `buffered`

> [!bug] Đính chính — lỗi biên dịch của bản cũ
> `tokio_stream::StreamExt` **không có** `buffer_unordered`. Thử thật:
> ```text
> error[E0599]: no method named `buffer_unordered` found for struct
>               `tokio_stream::adapters::Map<St, F>` in the current scope
> ```
> Phải dùng `futures::StreamExt` (đã chạy):

```rust
use futures::StreamExt;

let t = Instant::now();
let out: Vec<u32> = futures::stream::iter(0..8u32)
    .map(|i| async move { sleep(Duration::from_millis(20)).await; i * 2 })
    .buffer_unordered(4)           // tối đa 4 future chạy đồng thời
    .collect().await;
// 8 việc × 20ms, đồng thời 4 → ≈ 40ms (không phải 160ms); thứ tự kết quả KHÔNG đảm bảo
```

`buffered(n)` khác `buffer_unordered(n)`: **giữ thứ tự đầu vào** (đo: việc 0 chậm nhất vẫn ra đầu tiên → `[0,1,2,3,4]`), đổi lại một việc chậm chặn các kết quả sau nó xuất ra.

| | Thứ tự kết quả | Thông lượng |
|---|---|---|
| `buffer_unordered(n)` | theo hoàn thành | cao nhất |
| `buffered(n)` | theo đầu vào | có thể bị "chặn đầu hàng" |

> [!warning] Hai trait `StreamExt` trùng tên
> Import **cả hai** vào cùng scope ⇒ lỗi mơ hồ khi gọi `.map`, `.next`… Chọn một (thường `futures::StreamExt`), hoặc import một trong hai dưới bí danh: `use tokio_stream::StreamExt as _;`.

**Backpressure tự nhiên:** Stream là *pull-based*; consumer chỉ kéo khi gọi `.next()`. Cộng với `mpsc::channel(N)` có giới hạn, producer bị tạm dừng khi consumer chậm.

---

## 7. Async IO

### 7.1 TCP echo (đã chạy thật qua loopback)

```rust
let listener = TcpListener::bind("127.0.0.1:0").await?;   // cổng 0 → hệ điều hành chọn cổng trống
loop {
    let (mut s, _) = listener.accept().await?;
    tokio::spawn(async move {
        let mut buf = vec![0u8; 1024];
        loop {
            let n = match s.read(&mut buf).await { Ok(0) | Err(_) => return, Ok(n) => n };
            if s.write_all(&buf[..n]).await.is_err() { return; }
        }
    });
}
```

Kết quả: gửi `hello tokio` → nhận lại đúng `hello tokio`. Lưu ý: `read` có thể trả **ít hơn** bạn mong đợi (TCP là luồng byte, không có ranh giới message); muốn đủ N byte dùng `read_exact`.

### 7.2 `AsyncRead` / `AsyncWrite`, `BufReader::lines`

```rust
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
async fn read_lines<R: AsyncRead + Unpin>(reader: R) {
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next_line().await.unwrap() { println!("{line}"); }
}
```

### 7.3 Proxy: dùng `copy_bidirectional`

Bản cũ ghép tay 2 `copy` bằng `split` + `join!`. **Vấn đề:** khi một chiều kết thúc (EOF), cần `shutdown()` chiều ghi tương ứng, bản cũ bỏ qua nên đầu kia có thể treo; và kết quả/lỗi bị bỏ rơi. Tokio có sẵn hàm đúng:

```rust
let (a_to_b, b_to_a) = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await?;
```

Đã chạy qua proxy loopback tới echo server: gửi `via proxy` nhận lại đúng `via proxy`, `copy_bidirectional` trả `Ok((9, 9))` (9 byte mỗi chiều) và tự xử lý half-close.

Bản cũ vẫn có ích để hiểu cơ chế: `split` tách `AsyncRead+AsyncWrite` thành 2 nửa độc lập (dùng `io::split`; riêng `TcpStream` có `into_split` rẻ hơn vì không cần khóa nội bộ).

---

## 8. Hủy (cancellation)

### 8.1 Hủy bằng `select!` + oneshot

```rust
async fn cancellable_work(cancel: oneshot::Receiver<()>) {
    tokio::select! {
        result = do_long_work() => println!("Work completed: {result:?}"),
        _ = cancel => println!("Cancelled!"),
    }
}
```

> [!bug] Bẫy: `_ = cancel` nổ **cả khi sender bị drop mà không gửi** (`RecvError`). Đã chạy: drop `tx` không `send` ⇒ nhánh cancel được chọn (`cancelled`). Nếu bạn cố ý chỉ muốn hủy khi có `send(())`, hãy kiểm tra `Ok(())`: `Ok(()) = &mut cancel => ...`.

### 8.2 `CancellationToken` (cần `tokio-util`)

```toml
tokio-util = { version = "0.7", features = ["rt"] }   # "rt" cần cho TaskTracker (§9)
```

```rust
async fn worker(id: usize, token: CancellationToken) {
    loop {
        tokio::select! {
            _ = token.cancelled() => { println!("Worker {id} shutting down"); return; }
            _ = do_unit_of_work() => {}
        }
    }
}
```

Kết quả đã đo:

```text
hủy child không hủy parent: parent=false child=true
run_until_cancelled -> None        (future bị hủy trước khi xong)
```

- `child_token()`: hủy **cha** ⇒ hủy mọi **con**; hủy con **không** ảnh hưởng cha ⇒ mô hình cây cho "request token ⊂ service token".
- `token.run_until_cancelled(fut)` trả `Some(kết quả)` hoặc `None` — gọn hơn viết `select!` thủ công.

### 8.3 Drop = Cancel (và hệ quả)

```rust
let task = async { tokio::time::sleep(Duration::from_secs(10)).await; "done" };
tokio::time::timeout(Duration::from_secs(1), task).await.ok(); // task bị drop → hủy
```

Future bị drop dừng ngay tại `.await` gần nhất; **các biến cục bộ được drop đúng thứ tự** (RAII chạy), nhưng *thao tác dở dang* (đã gửi nửa bản ghi, đã trừ tiền chưa cộng) không được hoàn tác. Đây là vấn đề **cancel-safety** — xem demo ở [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]] (`progress=[0,1,2]`). Quy tắc: trong `select!`, chỉ đặt vào đó các future *cancel-safe* (`recv`, `sleep`, `accept`, `cancelled`), còn thao tác ghi nhiều bước thì chạy bên ngoài và chỉ kiểm tra token *giữa* các bước (§9).

---

## 9. Graceful shutdown — đúng và sai

> [!bug] Đính chính: mẫu cũ cắt đôi đơn vị việc
> Mẫu cũ:
> ```rust
> loop {
>     tokio::select! {
>         _ = shutdown_rx.recv() => { /* "finish current work" */ return; }
>         _ = process_next_item() => {}
>     }
> }
> ```
> Nhánh `shutdown` thắng ⇒ `process_next_item()` bị **drop giữa chừng**. Comment "finish current work" là sai. Thí nghiệm: đơn vị việc gồm `bước1 → sleep 30ms → bước2`, gửi shutdown lúc 45 ms:
>
> ```text
> select! bao cả đơn vị việc:     ["bước1","bước2","bước1","shutdown"]            ← đơn vị thứ 2 bị cắt sau bước1!
> kiểm tra giữa các đơn vị:       ["bước1","bước2","bước1","bước2","shutdown (giữa 2 đơn vị)"]  ← hoàn tất đơn vị rồi mới dừng
> ```

**Mẫu đúng:** `select!` (có `biased;`) **chỉ ở đầu mỗi vòng** để kiểm tra tín hiệu, rồi chạy đơn vị việc *bên ngoài* `select!` cho đến hết:

```rust
loop {
    tokio::select! {
        biased;
        _ = token.cancelled() => return,    // kiểm tra giữa 2 đơn vị
        item = rx.recv() => match item {
            Some(item) => process(item).await,   // chạy trọn đơn vị, KHÔNG nằm trong select!
            None => return,
        },
    }
}
```

### 9.1 Pattern hoàn chỉnh: token + TaskTracker

```rust
use tokio_util::{sync::CancellationToken, task::TaskTracker};

let token = CancellationToken::new();
let tracker = TaskTracker::new();

for i in 0..3 {
    let t = token.child_token();
    tracker.spawn(async move { worker(i, t).await });   // như tokio::spawn nhưng được theo dõi
}

// ... chờ tín hiệu tắt ...
tracker.close();          // không nhận task mới
token.cancel();           // yêu cầu dừng
tracker.wait().await;     // đợi TẤT CẢ worker thoát (đã đo: 3 worker đã thoát)
```

So với bản cũ (broadcast + Vec<JoinHandle>): `TaskTracker` không cần giữ danh sách handle, cũng không bị rò khi task tự `spawn` thêm task con (qua `tracker.clone()`).

### 9.2 Tín hiệu trong Kubernetes — SIGTERM, không chỉ Ctrl+C

Bản cũ chỉ lắng nghe `signal::ctrl_c()`. Trên K8s (PDMS chạy EKS), pod nhận **SIGTERM** rồi sau `terminationGracePeriodSeconds` mới bị SIGKILL. Cần cả hai:

```rust
async fn shutdown_signal() {
    let ctrl_c = async { tokio::signal::ctrl_c().await.expect("ctrl_c") };
    #[cfg(unix)]
    let term = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM").recv().await;
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}
```

Dùng cho Axum (API đã xác nhận ở Bài 10 hotfix; đoạn này **chưa chạy trong bài này**):

```rust
axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()).await?;
```

Thứ tự tắt khuyến nghị cho PDMS: (1) ngừng nhận request mới (readiness probe fail / `with_graceful_shutdown`), (2) chờ request đang chạy, (3) dừng Kafka consumer **sau khi commit offset** của đơn vị đang xử lý, (4) đóng pool DB. Đặt `terminationGracePeriodSeconds` ≥ thời gian xử lý tối đa của một đơn vị.

---

## 10. Hiệu năng

> [!note] Tất cả số đo dưới đây: 1 lần chạy, `--release`, 2 core. Chỉ để thấy bậc độ lớn.

### 10.1 Tái dùng buffer: `BytesMut` + `read_buf` (đã chạy)

```rust
use bytes::{Bytes, BytesMut};
async fn good_read(socket: &mut TcpStream, buf: &mut BytesMut) -> Bytes {
    buf.clear();
    socket.read_buf(buf).await.unwrap();   // ghi thẳng vào phần dung lượng trống, tự grow nếu cần
    buf.split().freeze()                   // tách phần đã đọc, không copy
}
```

Đo: đọc 10 byte ⇒ `n=10`, `buf_len_after_split=0`, `Bytes::clone` **dùng chung** con trỏ (đếm tham chiếu, không copy dữ liệu). So với `vec![0u8; 4096]` mỗi lần gọi: không cấp phát mới ở đường nóng.

### 10.2 Channel có giới hạn

```rust
let (tx, rx) = mpsc::unbounded_channel::<LargePayload>(); // ❌ producer nhanh hơn consumer → bộ nhớ phình
let (tx, rx) = mpsc::channel::<LargePayload>(100);        // ✅ send().await tạm dừng producer khi đầy
```

### 10.3 Độ hạt của task — số đo

Cùng một lượng "việc" (500 000 phép cộng nhỏ):

```text
500 000 task tí hon (mỗi task 1 phép)  : 650 ms
500 task × 1 000 phép                   :   2.2 ms
```

Chênh ~300 lần: chi phí spawn + lập lịch + `JoinSet` per-task lấn át công việc nhỏ. **Ghi chú:** task tí hon ở đây không `.await` gì; với IO thật, chi phí spawn nhỏ so với IO, nên chỉ gộp khi công việc *mỗi task* ≲ vài micro giây.

```rust
// ✅ Gộp theo lô khi việc mỗi phần tử cực nhỏ
for chunk in items.chunks(1000) {
    let chunk = chunk.to_vec();
    tokio::spawn(async move { for item in chunk { tiny_work(item).await; } });
}
```

### 10.4 Runtime builder

```rust
let rt = tokio::runtime::Builder::new_multi_thread()
    .worker_threads(8)            // mặc định = số core; chỉ chỉnh khi đã profile
    .max_blocking_threads(512)    // mặc định 512 (đã xác nhận trong mã nguồn tokio 1.55.0)
    .enable_all()
    .build()
    .unwrap();
```

> [!note] Bản cũ dùng `num_cpus::get()`. Không cần nữa: mặc định đã là số core; nếu cần tự đọc, dùng `std::thread::available_parallelism()` (có sẵn trong std, và trong container nó tôn trọng giới hạn CPU của cgroup — **chưa kiểm chứng ở bài này**, hãy kiểm tra trên pod thật).

---

## 11. Actor pattern (đã chạy)

```rust
enum Msg { Inc, Get { respond_to: oneshot::Sender<u64> }, Reset }

struct CounterActor { count: u64 }
impl CounterActor {
    async fn run(mut self, mut rx: mpsc::Receiver<Msg>) {
        while let Some(m) = rx.recv().await {
            match m {
                Msg::Inc => self.count += 1,
                Msg::Get { respond_to } => { respond_to.send(self.count).ok(); }
                Msg::Reset => self.count = 0,
            }
        }   // vòng lặp thoát khi MỌI Sender bị drop → actor tự dừng
    }
}

#[derive(Clone)]
struct Handle { tx: mpsc::Sender<Msg> }
impl Handle {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel(100);
        tokio::spawn(CounterActor { count: 0 }.run(rx));
        Self { tx }
    }
    async fn inc(&self) { self.tx.send(Msg::Inc).await.ok(); }
    async fn get(&self) -> u64 {
        let (tx, rx) = oneshot::channel();
        self.tx.send(Msg::Get { respond_to: tx }).await.ok();
        rx.await.unwrap_or(0)
    }
}
```

Kết quả: `inc` ×2 ⇒ `get() = 2`.

> [!bug] Đính chính: `unwrap_or(0)` **giấu lỗi**
> Khi actor đã chết, đo được: `get() = 0` — caller tưởng bộ đếm bằng 0 trong khi thực ra actor không còn. Bản đúng trả `Result`:
> ```rust
> #[derive(Debug, thiserror::Error)]
> #[error("actor đã dừng")]
> struct ActorGone;
>
> async fn get(&self) -> Result<u64, ActorGone> {
>     let (tx, rx) = oneshot::channel();
>     self.tx.send(Msg::Get { respond_to: tx }).await.map_err(|_| ActorGone)?;
>     rx.await.map_err(|_| ActorGone)
> }
> ```
> (Ở đây `ok()` trong `inc` cũng nuốt lỗi — chấp nhận được cho "fire and forget", nhưng với nghiệp vụ PDMS hãy trả `Result`.)

**Actor vs Mutex:**

| | Actor | Mutex |
|---|---|---|
| Tranh chấp | không (tuần tự) | có |
| Giữ lock qua `.await` | không cần | cần cẩn thận |
| Độ trễ mỗi thao tác | + 1 lần gửi/nhận channel | rất thấp |
| Phù hợp | trạng thái phức tạp, nhiều thao tác liên quan (SessionManager) | cấu trúc nhỏ, thao tác ngắn |

Java: tương tự Akka / một `ExecutorService` single-thread sở hữu trạng thái.

---

## 12. `tokio-console`

> [!bug] Đính chính phiên bản
> Bản cũ ghi `console-subscriber = "0.4"` và thiếu flag bắt buộc. README của `console-subscriber 0.5.0` yêu cầu build với **`--cfg tokio_unstable`**.

```toml
[dependencies]
console-subscriber = "0.5"
tokio = { version = "1", features = ["full", "tracing"] }
```

```bash
RUSTFLAGS="--cfg tokio_unstable" cargo run     # Terminal 1: chạy app
cargo install tokio-console && tokio-console   # Terminal 2: mở console
```

```rust
#[tokio::main]
async fn main() {
    console_subscriber::init();   // thay tracing_subscriber::fmt::init(); chỉ dùng cho dev/staging
    // ...
}
```

Hiển thị: task đang chạy/idle, thời gian busy so với idle, số lần poll, waker. Dấu hiệu "task bị kẹt": idle rất lâu, hoặc thời gian poll dài (chặn executor — xem demo tick lệch `[100,11,11,11,11]` ở Bài 9). *Chưa chạy `tokio-console` thật trong bài này* (chỉ xác nhận crate và flag).

---

## 13. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → cách sửa)

| # | Triệu chứng / thông báo | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `error: future cannot be sent between threads safely … MutexGuard … not Send` | giữ `std::MutexGuard` qua `.await` trong `tokio::spawn` | thu hẹp phạm vi khóa (§2.4) hoặc `tokio::sync::Mutex` |
| 2 | treo, CPU 0 %, không lỗi | `std::Mutex` qua `.await` trên `current_thread`/`join!` (§2.1b) | như trên |
| 3 | treo khi gọi `read()` hai lần | RwLock của Tokio không reentrant, writer chờ chặn reader mới (§2.3) | lấy khóa **một lần**, truyền `&guard` xuống |
| 4 | kết nối vượt giới hạn dù có Semaphore | permit drop sớm (§3.1) | permit nằm trong đối tượng tài nguyên |
| 5 | `E0599 no method named buffer_unordered` | dùng `tokio_stream::StreamExt` | `use futures::StreamExt` |
| 6 | `E0034 multiple applicable items` khi gọi `.next()`/`.map` | import cả hai `StreamExt` | chỉ một, hoặc `as _` |
| 7 | tín hiệu `notify_waiters` "biến mất" | chưa có waiter lúc gọi (§4.1) | đăng ký `notified()` trước khi kiểm tra; hoặc `notify_one`; hoặc `watch` |
| 8 | job định kỳ chạy dồn nhiều lần liên tiếp | `MissedTickBehavior::Burst` mặc định (§5) | `Skip` hoặc `Delay` |
| 9 | `period must be non-zero` (panic) | `interval(Duration::ZERO)` | kiểm tra cấu hình |
| 10 | shutdown xong nhưng dữ liệu nửa vời | `select!` bao cả đơn vị việc (§9) | kiểm tra token giữa các đơn vị |
| 11 | `get()` trả 0 khi actor đã chết | `unwrap_or(0)` giấu lỗi (§11) | trả `Result` |
| 12 | `tokio-console` không thấy task | thiếu `--cfg tokio_unstable` (§12) | thêm `RUSTFLAGS` |
| 13 | `JoinError` làm cả hàm panic | `join_all(..).map(unwrap)` (§3.2) | `JoinSet` + xử lý `Err(JoinError)` |

*(E0034 ở dòng 6: thông báo "multiple applicable items in scope" là mô tả theo hiểu biết về trait mơ hồ; **chưa chạy lại riêng trường hợp này** — nếu bạn gặp mã khác, ghi lại và sửa bảng.)*

---

## 14. Bản đồ chọn công cụ (giữ từ bản cũ, bổ sung)

| Cần gì | Tool |
|---|---|
| Share state đơn giản, không await khi giữ khóa | `std::sync::Mutex` |
| Share state, có await khi giữ khóa | `tokio::sync::Mutex` |
| Read-heavy shared state | `tokio::sync::RwLock` (không đọc đệ quy!) |
| Giới hạn concurrency | `Semaphore` (permit nằm trong tài nguyên) |
| Notify event (không data) | `Notify` (`notify_one` lưu permit) |
| Sync N task tại checkpoint | `Barrier` |
| Task định kỳ | `interval` + `Skip`/`Delay` |
| Async iteration / pipeline | `Stream` (+ `futures::StreamExt::buffer_unordered`) |
| Hủy nhiều task, cây hủy | `CancellationToken` (`child_token`) |
| Tắt êm, chờ mọi task | `TaskTracker` + token |
| State không share, tuần tự | Actor (mpsc + oneshot), trả `Result` |
| Proxy hai chiều | `tokio::io::copy_bidirectional` |

---

## 15. Bài tập

### Mức 1 — Nhớ
1. Vì sao `std::Mutex` giữ qua `.await` trong `tokio::spawn` **không biên dịch**, còn trên `current_thread` + `join!` thì biên dịch được nhưng treo?
2. `notify_one` và `notify_waiters` khác nhau thế nào khi chưa có waiter?
3. Ba giá trị của `MissedTickBehavior` và hành vi mặc định?
4. `buffered` vs `buffer_unordered`?

### Mức 2 — Hiểu
5. Giải thích vì sao đọc đệ quy `RwLock::read()` có thể treo dù chỉ có "đọc".
6. Vì sao `_permit` trong `DbPool::acquire` bản cũ không giới hạn được gì? Nếu muốn dùng `acquire()` mượn (không `owned`) thì cấu trúc dữ liệu phải thay đổi ra sao?
7. Vì sao `select!` bao cả đơn vị việc không phải mẫu graceful shutdown đúng?

### Mức 3 — Áp dụng (PDMS)
8. Viết `DbPool` đầy đủ: `Semaphore` + `VecDeque<Connection>` trong `std::Mutex` (chỉ khóa ngắn, không qua `.await`), trả kết nối về pool qua `Drop`. Viết test chứng minh "không bao giờ quá N kết nối sống".
9. Viết Actor `SessionManager`: TTL, dọn định kỳ bằng `interval` + `Skip`, mọi API trả `Result<_, ActorGone>`.
10. Rate-limit 10 req/s toàn cục: `Semaphore` + một task `interval` refill permit; chọn `MissedTickBehavior` và giải thích.
11. Tắt êm cho một service Axum + Kafka consumer chạy trên EKS: bắt SIGTERM, ngừng nhận request, hoàn tất đơn vị đang xử lý, commit offset, đóng pool; kiểm thử bằng `TaskTracker`.

<details>
<summary>💡 Gợi ý</summary>

- (1) `spawn` yêu cầu `Future: Send`; guard `!Send`. `current_thread` + `block_on`/`join!` không yêu cầu `Send`, nhưng `lock()` chặn thread nên task giữ khóa không được poll lại.
- (4) cả hai chạy đồng thời tối đa n; `buffered` giữ thứ tự đầu vào.
- (6) permit cục bộ drop ở cuối hàm; tách ra thành `OwnedSemaphorePermit` trong struct (§3.1).
- (8) `Drop` của `PooledConn` đẩy lại vào `VecDeque` (khóa `std::Mutex`, không `.await`); permit nằm trong `PooledConn`. Test: đếm bằng `AtomicUsize` + `fetch_max`.
- (10) `Skip` — nếu hệ thống bị trễ, không cần refill bù dồn (tránh burst vượt hạn mức).
- (11) `with_graceful_shutdown` cho HTTP; `CancellationToken` cho consumer; kiểm tra token giữa các message.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi giải thích được 3 trạng thái của `std::Mutex` qua `.await` (lỗi biên dịch / deadlock / chạy được).
- [ ] Tôi không bao giờ lấy khóa lần hai khi còn giữ khóa lần một.
- [ ] Mọi `Semaphore` của tôi có permit **nằm trong** tài nguyên được bảo vệ.
- [ ] Tôi chọn `MissedTickBehavior` có chủ đích.
- [ ] Graceful shutdown của tôi kiểm tra token **giữa** các đơn vị việc, bắt cả SIGTERM.
- [ ] Actor của tôi không dùng `unwrap_or(default)` để giấu lỗi.

---

## 16. 🔗 Liên kết
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async/Await & Tokio — cơ bản]]
- [[Rust-Zero-To-Hero/Bai-9c-Tokio-Internals-Visual|Bài 9c: Tokio Internals (hình minh họa)]]
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: Axum]] — áp dụng tất cả vào web framework
- [[Rust-Zero-To-Hero/Bai-8b-Cache-Eviction-Policies|Bài 8b: Cache]] — single-flight, `moka`
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[_moc/MOC-Rust|MOC Rust]]


> [!bug] Đính chính §13 hàng 6 — `E0034` (22/12/2026, `rustc 1.97.0`)
> Hàng 6 của bảng "Lỗi thường gặp" nói cách sửa là "chỉ một, hoặc `as _`". **Phần `as _` sai.** Đã chạy mô hình tối thiểu (hai trait cùng tên `StreamExt`, cùng có `next`, đều impl cho `Vec<u32>`):
> - `use a::StreamExt; use b::StreamExt as _;` rồi gọi `v.next()` ⇒ **vẫn** `error[E0034]: multiple applicable items in scope` (`as _` chỉ bỏ *tên* trait khỏi namespace, **không** bỏ trait khỏi phạm vi giải quyết phương thức).
> - Chỉ `use a::StreamExt;` ⇒ biên dịch và chạy (`Some(1)`).
> - rustc gợi ý sửa bằng cú pháp đầy đủ: `a::StreamExt::next(&mut v)`.
>
> Sửa đúng cho trường hợp `futures::StreamExt` + `tokio_stream::StreamExt`: **chỉ import một** trait; hoặc gọi tường minh `futures::StreamExt::next(&mut s)`. Lưu ý đây là mô hình hai trait tự định nghĩa (không tải được `futures`/`tokio-stream` thật để thử lại đúng cặp này), nhưng quy tắc giải quyết phương thức là như nhau. Dòng chú thích "chưa chạy lại riêng trường hợp này" ngay dưới bảng nay đã được chạy ở dạng mô hình.


> [!bug] Đính chính §6.3 — cùng lỗi `as _` (23/12/2026)
> Ô cảnh báo "Hai trait `StreamExt` trùng tên" ở §6.3 cũng khuyên "import một trong hai dưới bí danh: `use tokio_stream::StreamExt as _;`". **Cách này không hết mơ hồ** (xem đính chính §13 hàng 6 ngay phía trên, đã chạy `E0034`). Đúng là: chỉ import **một** trait vào phạm vi (thường `futures::StreamExt`), hoặc gọi tường minh `futures::StreamExt::next(&mut s)` / `tokio_stream::StreamExt::next(&mut s)`.
