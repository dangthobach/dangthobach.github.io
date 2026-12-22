---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
prerequisites: ["Bai-9-Async-Tokio", "Bai-9b-Tokio-Advanced", "Bai-21-Async-Internals-Pin", "Bai-17-Zero-Cost-Performance"]
tags: [depth-pass, rust, concurrency, atomics, rayon, actor]
---

# Bài 22: Advanced Concurrency — Atomics, Lock-free, Rayon & Actor

> [!info] Phiên bản & phạm vi kiểm chứng
> Kiểm chứng ngày 22/12/2026 với **rustc/cargo 1.97.0 (Edition 2024)**, `rayon 1.12.0`, `crossbeam 0.8.5`, `parking_lot 0.13.0`, `tokio 1.55.0`. Máy đo: **x86-64, 2 core, không GPU**. Mọi con số trong bài là **đo thật trên máy này** (nhãn `[đo]`); con số nào không đo được sẽ ghi `[chưa chạy]` hoặc `[mô hình]`. **Miri và loom chưa chạy** — xem §8.

> **Java dev context:** `AtomicLong`, `ConcurrentHashMap`, `ForkJoinPool`/`parallelStream()` có tương đương trong Rust, nhưng Rust bắt bạn **nói rõ** memory ordering và dùng type system (`Send`/`Sync`) để chặn data race lúc compile. Bài này: memory ordering, lock-free, rayon (CPU-bound), actor, thread-local.

**Mục tiêu sau bài:**
- Chọn đúng `Ordering` và **giải thích được** vì sao, thay vì "cứ SeqCst cho chắc".
- Đọc assembly để biết `Ordering` tốn gì thật trên x86-64.
- Viết (và biết giới hạn của) một lock-free stack đúng `Send/Sync`, có `Drop`.
- Dùng rayon đúng chỗ, không chặn tokio worker.
- Dùng actor và `thread_local!` mà không dẫm bẫy `.await`.

**Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]], [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]], [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]] (Waker, scheduler), [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17]] (cách đo performance).

> [!warning] Đính chính so với bản 12/04/2026
> Bản cũ có các điểm sai/thiếu — bản này giữ nội dung gốc nhưng sửa:
> 1. **"Java `volatile`/`synchronized` = Sequential Consistency"** — chỉ gần đúng cho `volatile`. `synchronized` đảm bảo *mutual exclusion + happens-before*, không phải "SC của từng biến". Java 9+ còn có `VarHandle` với chế độ acquire/release/opaque giống Rust (§1.4).
> 2. **"Acquire: thấy mọi write xảy ra trước Release ở thread khác"** — thiếu điều kiện: chỉ khi Acquire **đọc đúng giá trị mà Release đó đã ghi** (hoặc một giá trị trong *release sequence* của nó).
> 3. **"SeqCst chậm hơn Relaxed ~3–5×"** — **sai là quy luật chung**. Đo trên x86-64: `fetch_add` Relaxed/AcqRel/SeqCst biên dịch ra **cùng một lệnh** `lock xadd`; load Acquire = load SeqCst = `mov`. Chỉ **store SeqCst** đắt (`xchg`): đo được **14×** so với Release (§2).
> 4. **"MPSC queue đơn giản"** — thực ra là một *push-only Treiber stack*: không phải queue, không MPSC, **không có `pop`, không có `Drop` (rò rỉ), và chấp nhận `Send`/`Sync` cho `Rc<i32>` (UNSOUND)** (§3).
> 5. **Rayon `1.10` và "~50ms vs ~8ms, 6–7× trên 8-core"** — không có nguồn. Rayon hiện là **1.12.0**; trên máy 2 core này speedup thật là **~2.1×** (§4).
> 6. Thiếu: `std::thread::scope`, mutex poisoning, false sharing, `loom`/Miri, giới hạn của x86 (TSO che giấu lỗi ordering).
> 7. Thiếu cảnh báo: spinlock **tệ đi** khi số thread > số core (§3.3); `thread_local!` + `.await` có thể **mất giá trị** (§6).

---

## 1. Bức tranh lớn: Memory Ordering

### 1.1 Vì sao cần ordering?

CPU và compiler **sắp xếp lại** lệnh để chạy nhanh hơn; mỗi core có store buffer/cache riêng nên thread khác có thể thấy các write **theo thứ tự khác** thứ tự bạn viết. `Ordering` là hợp đồng: "ở điểm này, đừng reorder và hãy làm write của tôi visible".

```mermaid
flowchart LR
    subgraph T1[Thread 1 - producer]
      A["data = 42  (non-atomic)"] --> B["READY.store(true, Release)"]
    end
    subgraph T2[Thread 2 - consumer]
      C["while !READY.load(Acquire)"] --> D["đọc data == 42 ✅"]
    end
    B -- "synchronizes-with<br/>(Acquire đọc đúng giá trị Release ghi)" --> C
```

Quy tắc vàng: **Release store + Acquire load trên cùng một atomic, đọc đúng giá trị đó ⇒ mọi write trước Release đều visible sau Acquire** (quan hệ *happens-before*).

### 1.2 Các Ordering (giữ nguyên bảng cũ, đã chỉnh)

| Ordering | Áp dụng cho | Ý nghĩa |
|---|---|---|
| `Relaxed` | load/store/RMW | Chỉ atomicity; **không** ràng buộc với dữ liệu khác |
| `Acquire` | **load** (và phần load của RMW) | Sau nó thấy mọi write trước **Release mà nó đọc từ** |
| `Release` | **store** (và phần store của RMW) | Mọi write trước nó visible cho Acquire tương ứng |
| `AcqRel` | **RMW** (`fetch_*`, `compare_exchange`, `swap`) | Acquire + Release |
| `SeqCst` | mọi loại | Acquire/Release **+** một thứ tự toàn cục duy nhất cho mọi thao tác SeqCst |

> [!bug] Pitfall: ordering sai chỗ → lỗi biên dịch/panic (đã chạy)
> - `x.load(Ordering::Release)` → lint lỗi `atomic loads cannot have Release or AcqRel ordering`.
> - `x.store(v, Ordering::Acquire)` → `atomic stores cannot have Acquire or AcqRel ordering`.
> - `compare_exchange(.., SeqCst, AcqRel)` → `failure ordering may not be Release or AcqRel, since a failed compare_exchange does not result in a write`.
> - Nếu ordering **không phải hằng** (đi qua `black_box`) thì lint không bắt được, lúc chạy **panic**: `there is no such thing as a release load`. Đây là lý do nên truyền `Ordering` bằng hằng.

### 1.3 Counter & spinlock (code cũ, giữ nguyên)

```rust
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};

// Counter thread-safe KHÔNG dùng Mutex
static COUNTER: AtomicI64 = AtomicI64::new(0);

fn increment() {
    COUNTER.fetch_add(1, Ordering::Relaxed);
    // Relaxed OK cho counter vì:
    // - Chỉ cần atomicity (không thể lost update)
    // - Không cần ordering với other data
}

fn get_count() -> i64 {
    COUNTER.load(Ordering::Relaxed)
}

// Spinlock đơn giản với Acquire/Release
struct SpinLock {
    locked: AtomicBool,
}

impl SpinLock {
    fn lock(&self) {
        while self.locked.compare_exchange(
            false, true,
            Ordering::Acquire,   // success: acquire — thấy writes của unlocker
            Ordering::Relaxed    // failure: không cần ordering
        ).is_err() {
            std::hint::spin_loop(); // CPU hint: đang spinning, có thể relax
        }
    }
    
    fn unlock(&self) {
        self.locked.store(false, Ordering::Release); // release — visible to next acquirer
    }
}
```

> [!tip] Bổ sung: `SpinLock` ở trên chưa bọc dữ liệu
> Đây là *lock thô* (không giữ `T`, không RAII guard) — chỉ để minh hoạ Acquire/Release. Production: dùng `std::sync::Mutex` hoặc `parking_lot::Mutex` (§3.3 đo lý do).

### 1.4 So sánh với Java

| Khái niệm | Java | Rust |
|---|---|---|
| Biến atomic | `AtomicLong`, `AtomicReference` | `AtomicI64`, `AtomicPtr<T>` |
| Truy cập "SC" | `volatile`, `Atomic*.get/set` (SC) | `Ordering::SeqCst` |
| Acquire/Release | `VarHandle.getAcquire / setRelease` (Java 9+) | `Ordering::Acquire / Release` |
| Relaxed | `VarHandle.getOpaque / setOpaque` (gần đúng) | `Ordering::Relaxed` |
| Khoá | `synchronized`, `ReentrantLock` (mutex + happens-before) | `Mutex<T>` (**khoá gắn với dữ liệu**) |
| Chống data race | Quy ước + code review | **Compiler** (`Send`/`Sync`, borrow checker) |

> [!note] Điểm khác lớn
> Java **cho phép** data race nhưng định nghĩa hành vi (JMM). Rust: data race trên non-atomic là **UB**, nên compiler chặn từ trước. Đổi lại Rust bắt bạn nghĩ về ordering ở atomic.

---

## 2. Hướng dẫn chọn Ordering (giữ + sửa, có số đo)

```
INCREMENT COUNTER (không cần sync với dữ liệu khác):
  fetch_add(1, Relaxed) ✅

FLAG báo "data đã sẵn sàng":
  Sender:   ready.store(true, Release)       // "data is ready"
  Receiver: while !ready.load(Acquire) {}    // "wait for data"

COMPARE-AND-SWAP (CAS loop):
  compare_exchange(old, new, AcqRel, Acquire)   // hoặc (Acquire, Relaxed) cho lock

SEQUENTIAL CONSISTENCY:
  SeqCst — khi nhiều atomic cần một thứ tự toàn cục chung
  (xem đo dưới đây: KHÔNG phải lúc nào cũng "3-5x chậm hơn")

Rule of thumb:
  Relaxed → counter/flag đơn lẻ, không phụ thuộc dữ liệu khác
  Acquire/Release → producer-consumer, flag → data
  SeqCst → khi chưa chắc (default an toàn), rồi tối ưu sau khi đo
```

### 2.1 Đọc assembly: `Ordering` thực sự tốn gì trên x86-64 `[đo]`

Biên dịch `--release`, xem asm:

| Thao tác | Relaxed | Acquire/Release/AcqRel | SeqCst |
|---|---|---|---|
| `fetch_add` | `lock xadd` | `lock xadd` | `lock xadd` |
| `load` | `mov` | `mov` (Acquire) | `mov` |
| `store` | `mov` | `mov` (Release) | **`xchg`** (có rào bộ nhớ đầy đủ) |

x86 có mô hình **TSO** rất mạnh: RMW luôn có `lock` (đã là full barrier), load/store thường đã có ngữ nghĩa acquire/release "miễn phí". Chỉ **SeqCst store** cần `xchg`.

```mermaid
flowchart TD
    Q{Thao tác nào?} -->|fetch_add / CAS| R1["x86: lock xadd / lock cmpxchg<br/>mọi Ordering cùng chi phí"]
    Q -->|load| R2["x86: mov<br/>Acquire = SeqCst"]
    Q -->|store| R3{Ordering?}
    R3 -->|Relaxed / Release| R4["mov (rẻ)"]
    R3 -->|SeqCst| R5["xchg (đắt)"]
```

### 2.2 Đo thật `[đo]` (release, 2 core, best-of-5)

**100 triệu thao tác (dùng `black_box` để loop không bị gập):**

| Thao tác | Thời gian |
|---|---|
| store `Release` | 52.74 ms |
| store `SeqCst` | 745.07 ms (**14.1×** chậm hơn) |
| load `Acquire` | 28.04 ms |
| load `SeqCst` | 27.99 ms (như nhau) |

**Counter 1M tăng/thread:**

| Số thread | `Relaxed` | `SeqCst` | `Mutex<u64>` |
|---|---|---|---|
| 1 | 4.87 ms | 4.86 ms | 11.52 ms |
| 2 | 47.5 ms | 37.7 ms | 111 ms |
| 8 (oversubscribed trên 2 core) | 152 ms | 191 ms | 774 ms |

> [!important] Rút ra
> - Relaxed vs SeqCst cho `fetch_add` **chênh nhau trong sai số đo** — chi phí nằm ở bus-lock/cache-line bounce, không ở "ordering".
> - Atomic nhanh hơn Mutex ~2–5× **trên máy này**, nhưng 2 thread đã chậm hơn 1 thread ~10× (cache line tranh chấp) → xem false sharing §3.2.
> - **Đừng dùng SeqCst "cho chắc" ở hot store**; cũng đừng hạ ordering xuống khi chưa hiểu: x86 sẽ **che** lỗi (§2.3).

### 2.3 Cảnh báo: x86 không chứng minh được code đúng

Lỗi do Relaxed/Acquire/Release sai thường **không hiện** trên x86 nhưng hiện trên ARM (Apple Silicon, Graviton, Android). Test trên x86 chạy xanh **không** là bằng chứng. Công cụ kiểm tra đúng: **Miri** (`-Zmiri-many-seeds`) và **`loom`** (`loom 0.7.3`) — cả hai `[chưa chạy]` ở môi trường này (không có component Miri cho stable; chưa dựng test loom). Hãy chạy chúng trên CI của bạn (xem [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c]]).

---

## 3. Internals: Lock-free & false sharing

### 3.1 Treiber stack — bản cũ (giữ làm tài liệu) và vì sao nó sai

```rust
use std::sync::atomic::{AtomicPtr, Ordering};
use std::ptr;

struct Node<T> {
    data: T,
    next: AtomicPtr<Node<T>>,
}

struct LockFreeStack<T> {
    head: AtomicPtr<Node<T>>,
}

impl<T> LockFreeStack<T> {
    fn push(&self, data: T) {
        let node = Box::into_raw(Box::new(Node {
            data,
            next: AtomicPtr::new(ptr::null_mut()),
        }));
        
        loop {
            let current_head = self.head.load(Ordering::Relaxed);
            unsafe { (*node).next.store(current_head, Ordering::Relaxed); }
            
            // CAS: nếu head vẫn là current_head → set to node
            // Nếu CAS thất bại (racing thread thay đổi head) → retry
            if self.head.compare_exchange(
                current_head, node,
                Ordering::Release,
                Ordering::Relaxed
            ).is_ok() {
                break;
            }
        }
    }
}
// Lock-free: không có Mutex, không có blocking
// Wait-free khó hơn: không có retry loop (mọi operation hoàn thành trong bounded steps)
```

> [!bug] 4 vấn đề của bản cũ (đã kiểm chứng)
> 1. **UNSOUND `Send`/`Sync`:** `AtomicPtr<T>` luôn `Send + Sync`, nên `LockFreeStack<Rc<i32>>` được chấp nhận là `Send` **và** `Sync` — thread khác có thể đụng `Rc` (đếm tham chiếu không atomic) → data race. Đã chạy `is_send::<OldStack<Rc<i32>>>()` biên dịch **thành công** (đáng lẽ phải lỗi).
> 2. **Không có `Drop`** → rò rỉ mọi node.
> 3. **Không có `pop`**; gọi là "MPSC queue" là sai — đây là *stack* (LIFO).
> 4. Nếu thêm `pop` kiểu `compare_exchange(head, head.next)` thì dính **ABA** + use-after-free (node bị free rồi cấp phát lại cùng địa chỉ).

### 3.2 Bản đúng: `push` + `take_all` (ABA-free), `Send/Sync` có điều kiện, `Drop`

`take_all` dùng `swap(null)` — chiếm **toàn bộ** danh sách một lần nên **không thể ABA**, và các node sau đó thuộc riêng thread gọi.

```rust
use std::ptr;
use std::sync::atomic::{AtomicPtr, Ordering};

struct Node<T> { data: T, next: AtomicPtr<Node<T>> }

pub struct Stack<T> { head: AtomicPtr<Node<T>> }

// Chỉ Send/Sync khi T: Send — sửa lỗi UNSOUND của bản cũ.
unsafe impl<T: Send> Send for Stack<T> {}
unsafe impl<T: Send> Sync for Stack<T> {}

impl<T> Stack<T> {
    pub fn new() -> Self { Stack { head: AtomicPtr::new(ptr::null_mut()) } }

    pub fn push(&self, data: T) {
        let node = Box::into_raw(Box::new(Node { data, next: AtomicPtr::new(ptr::null_mut()) }));
        let mut cur = self.head.load(Ordering::Relaxed);
        loop {
            // SAFETY: node vừa tạo, chưa ai thấy ⇒ ghi next an toàn.
            unsafe { (*node).next.store(cur, Ordering::Relaxed); }
            match self.head.compare_exchange_weak(cur, node, Ordering::Release, Ordering::Relaxed) {
                Ok(_) => break,
                Err(h) => cur = h,          // CAS thất bại → dùng head mới, KHÔNG load lại
            }
        }
    }

    /// Lấy toàn bộ danh sách một lần, trả về theo thứ tự push.
    pub fn take_all(&self) -> Vec<T> {
        let mut p = self.head.swap(ptr::null_mut(), Ordering::Acquire);
        let mut out = Vec::new();
        while !p.is_null() {
            // SAFETY: sau swap, các node thuộc về ta; mỗi node tạo bởi Box::into_raw.
            let b = unsafe { Box::from_raw(p) };
            p = b.next.load(Ordering::Relaxed);
            out.push(b.data);
        }
        out.reverse();
        out
    }
}

impl<T> Drop for Stack<T> {
    fn drop(&mut self) {
        let mut p = *self.head.get_mut();
        while !p.is_null() {
            let mut b = unsafe { Box::from_raw(p) };
            p = *b.next.get_mut();
        }
    }
}
```

**Kết quả kiểm chứng `[đo]`:**
- 4 thread × 100 000 `push` → `take_all` trả đúng **400 000** phần tử, **không trùng, không mất**.
- `valgrind --leak-check=full`: **definitely lost: 0 bytes**, 0 errors.
- Với `Rc`: `PhantomData<T>` + `AtomicPtr<Node<T>>` vẫn dính E0277 khi `Send` vì `Rc: !Send` — đúng mong muốn nhờ `T: Send` ở `unsafe impl`.
- Chi tiết thực hành tốt: thêm `PhantomData<T>` vào `Stack<T>` để *drop check* hiểu `Stack` sở hữu `T`. `[mô hình]` — chưa viết test riêng cho dropck.

**Có `pop` thì sao?** Treiber stack có `pop` an toàn cần *hazard pointers* hoặc *epoch reclamation* (đó chính là `crossbeam-epoch`). Đừng tự viết trong production.

> [!tip] Java mapping
> `ConcurrentLinkedDeque`/`ConcurrentLinkedQueue` dùng CAS + GC để né ABA/use-after-free. Rust **không có GC** ⇒ phải tự giải bài toán *memory reclamation* — đây là lý do lock-free trong Rust khó hơn.

### 3.3 False sharing và Spinlock vs Mutex

**False sharing `[đo]`** — 2 thread × 20M tăng, hai counter liền kề trong cùng cache line (64B) vs `#[repr(align(128))]`:

| Bố trí | Thời gian |
|---|---|
| Liền kề (cùng cache line) | 892 ms |
| `repr(align(128))` tách line | 100 ms (**~8.9× nhanh hơn**) |

```rust
#[repr(align(128))] // đệm để mỗi counter nằm cache line riêng (128 an toàn cho cả x86 prefetch cặp line và ARM)
struct Padded(std::sync::atomic::AtomicU64);
```

> [!bug] Pitfall: hai biến "độc lập" vẫn chậm vì chung cache line.
> Không có lỗi biên dịch — chỉ chậm. Phát hiện bằng đo, không bằng đọc code.

**Spinlock tự viết vs `std::sync::Mutex` `[đo]`** (200k lần lock/thread, cùng một biến đếm bảo vệ, đếm đúng ở cả hai):

| Số thread | Spinlock | `std::Mutex` |
|---|---|---|
| 2 (= số core) | **7.0 ms** | 48.9 ms |
| 8 (oversubscribed) | 243 ms | **146 ms** |

> [!warning] Spinlock chỉ thắng khi mỗi thread có core riêng và đoạn găng cực ngắn.
> Khi thread bị OS preempt *lúc đang giữ lock*, các thread khác quay vòng phí CPU. Mutex của std (futex) ngủ đúng lúc. Production: `std::sync::Mutex` hoặc `parking_lot::Mutex` (0.13.0).

### 3.4 Crossbeam trong production (giữ + kiểm chứng)

```toml
[dependencies]
crossbeam = "0.8"   # đã kiểm chứng 0.8.5
```

```rust
use crossbeam::channel;
use crossbeam::queue::SegQueue;

// SegQueue: lock-free, multi-producer multi-consumer
let queue: SegQueue<i32> = SegQueue::new();
queue.push(1);
queue.push(2);
let item = queue.pop(); // Some(1)

// crossbeam::channel: mpmc, more ergonomic than std mpsc
let (tx, rx) = channel::bounded(100);
// vs tokio channel cho async code
// crossbeam = sync (blocking), tokio = async (non-blocking)
```

Kiểm chứng `[chạy]`: 4 thread × 1000 `push` vào `SegQueue` → `pop` đủ **4000**; `bounded(2)` đầy thì `try_send` trả `Err("sending on a full channel")`; sau `drop(tx)` thì `recv()` vẫn trả `Ok(1)`, `Ok(2)` rồi `Err("receiving on an empty and disconnected channel")` — tức **dữ liệu đã gửi không mất khi sender đóng**.

### 3.5 Mutex poisoning & `std::thread::scope` (BỔ SUNG)

```rust
use std::{sync::{Arc, Mutex}, thread};

// Poisoning
let m = Arc::new(Mutex::new(0)); let m2 = m.clone();
let _ = thread::spawn(move || { let _g = m2.lock().unwrap(); panic!("boom"); }).join();
assert!(m.is_poisoned() && m.lock().is_err());      // [chạy] true
let v = match m.lock() { Ok(g) => *g, Err(p) => *p.into_inner() }; // khôi phục dữ liệu
m.clear_poison();                                   // [chạy] is_poisoned() → false

// thread::scope: mượn &mut vào thread, KHÔNG cần Arc/'static
let mut data = vec![1, 2, 3, 4, 5, 6];
let (a, b) = data.split_at_mut(3);
thread::scope(|s| {
    s.spawn(|| a.iter_mut().for_each(|x| *x *= 10));
    s.spawn(|| b.iter_mut().for_each(|x| *x += 1));
});
// data == [10, 20, 30, 5, 6, 7]   [chạy]
```

> [!tip] Java mapping
> Java **không có poisoning**: `synchronized` nhả khoá khi exception, trạng thái hỏng cứ thế tiếp tục. Rust đánh dấu poison để bạn *chọn* bỏ qua (`into_inner`) hay lan truyền lỗi. `parking_lot::Mutex` **không** có poisoning.
> `thread::scope` tương tự structured concurrency (`StructuredTaskScope`, Java 21 preview) — thread con **chắc chắn kết thúc** trước khi scope trả về nên mượn được biến cục bộ.

---

## 4. Rayon — Data Parallelism cho CPU-bound

**Java analog: `ForkJoinPool` + `parallelStream()`**

```toml
[dependencies]
rayon = "1.12"      # bản cũ ghi 1.10; kiểm chứng 1.12.0
```

```rust
use rayon::prelude::*;

// Parallel iterator — chỉ thêm .par_iter()!
let sum: i64 = large_vec.par_iter()
    .filter(|&&x| x % 2 == 0)
    .map(|&x| x as i64 * x as i64)
    .sum();

// Rayon tự phân chia data thành chunks → spawn ForkJoin tasks
// Work-stealing: idle threads steal từ busy threads
// Tự động tune số threads = số CPU cores
```

> [!warning] Đính chính: bảng "10M: ~50ms vs ~8ms, 6–7×" trong bản cũ
> Không có nguồn đo. Bản cũ cũng kết luận "Tokio KHÔNG DÙNG CHO CPU-BOUND" — phần này đúng ý nghĩa nhưng nên nói chính xác: *đừng chạy CPU nặng ngay trong `async` task* (§4.3).

### 4.1 Đo thật `[đo]` (2 core, `rayon::current_num_threads() == 2`, best-of-7)

| Bài toán | Tuần tự | `par_iter` | Speedup |
|---|---|---|---|
| 10M phần tử, filter+map+sum (rất nhẹ) | 19.74 ms | 9.37 ms | **2.11×** |
| 200k phần tử, 200 vòng hash/phần tử (nặng) | 59.92 ms | 30.54 ms | **1.96×** |

Speedup ≈ số core (2). Con số "6–7×" của bản cũ chỉ có nghĩa với máy ~8 core, **và** `[mô hình]` — không phải đo ở đây.

### 4.2 Điểm hoà vốn theo kích thước, sort, float

**`par_iter` tỉ lệ thời gian par/seq theo n** (công việc "nặng vừa"):

| n | par/seq | Kết luận |
|---|---|---|
| 10 | 7.32 | **par chậm hơn 7×** (overhead chia việc) |
| 100 | 0.97 | hoà |
| 1 000 | 0.61 | par nhanh hơn |
| 10 000 | 0.55 | par nhanh hơn |
| 100 000 | 0.54 | par nhanh hơn |

**Sort 5M `u32`:**

| Hàm | Thời gian |
|---|---|
| `sort()` | 107.51 ms |
| `par_sort()` | 154.40 ms (**chậm hơn** sort trên 2 core) |
| `par_sort_unstable()` | **64.34 ms** |

> [!bug] Pitfall: `par_sort` (stable) có thể **chậm hơn** `sort` khi ít core
> Merge sort song song cần buffer phụ và nhiều lần copy. Chỉ chọn `par_sort`/`par_sort_unstable` sau khi đo trên phần cứng đích; nếu không cần stable thì `par_sort_unstable` thắng rõ.

**Float không kết hợp (non-associative) `[chạy]`:** `Vec<f32>` 1M phần tử: tuần tự `sum` = `49991612`, `par_iter().sum()` = `49950050` — **khác nhau** (thứ tự cộng đổi). Hai lần chạy par ra cùng số *ở lần thử này*, nhưng kết quả par phụ thuộc cách rayon chia việc (phụ thuộc số thread), không phải đảm bảo cố định. Cần kết quả tái lập → dùng số nguyên, `f64` với tolerance, hoặc cộng có cấu trúc cố định (Kahan/pairwise tự chia chunk).

### 4.3 Khi nào Rayon vs Tokio — và đừng chặn tokio worker

```
CPU-bound (compute): rayon
  - Matrix multiplication / Image processing / ETL transform
  - Sorting large datasets / Crypto operations

I/O-bound (waiting): tokio
  - HTTP / Database queries / File I/O / Network
```

Kết hợp (code cũ giữ nguyên):

```rust
async fn handler(data: Vec<i32>) -> Json<i64> {
    // Offload CPU work từ tokio thread sang rayon pool
    let result = tokio::task::spawn_blocking(|| {
        data.par_iter().map(|&x| x as i64 * x as i64).sum::<i64>()
    }).await.unwrap();
    
    Json(result)
}
```

**Đo ảnh hưởng lên "tim đập"** `[đo]` — runtime tokio 2 worker; một task "heartbeat" ngủ 10 ms ×20 và ghi độ trễ lớn nhất; song song đó chạy `par_iter` 40M phần tử:

| Cách gọi rayon | Trễ heartbeat lớn nhất |
|---|---|
| `par_iter` **trực tiếp** trong `async` task (2 task) | **12 ms** (worker bị chiếm) |
| `spawn_blocking(par_iter)` | 1 ms |
| `rayon::spawn` + `oneshot` | 2 ms |

Hai cách sau đều tốt; `rayon::spawn` + `oneshot` không chiếm thread pool blocking của tokio. Với mẫu `spawn_blocking`: một lưu ý — `spawn_blocking` task **không hủy được** (đã thấy ở [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]]).

```rust
// Mẫu rayon::spawn + oneshot
let (tx, rx) = tokio::sync::oneshot::channel();
rayon::spawn(move || { let _ = tx.send(heavy_par_work()); });
let result = rx.await?;
```

### 4.4 Parallel sort, collect, partition, pool (code cũ giữ nguyên)

```rust
use rayon::prelude::*;

let mut data: Vec<i32> = (0..1_000_000).collect();

// Parallel sort — tự động dùng merge sort variants
data.par_sort();
data.par_sort_unstable(); // nhanh hơn, không stable

// Parallel map + collect
let squared: Vec<i64> = data.par_iter()
    .map(|&x| x as i64 * x as i64)
    .collect();

// Parallel partition
let (evens, odds): (Vec<i32>, Vec<i32>) = data.par_iter()
    .partition(|&&x| x % 2 == 0);

// Custom thread count
let pool = rayon::ThreadPoolBuilder::new()
    .num_threads(4)
    .build()
    .unwrap();

pool.install(|| {
    data.par_sort(); // chạy trên pool 4 threads
});
```

`[chạy]` `partition` ra `Vec<i32>` đúng (`[0,2,4,6,8]` / `[1,3,5,7,9]`).

### 4.5 Java mapping

| Java | Rust |
|---|---|
| `list.parallelStream()` | `vec.par_iter()` |
| `ForkJoinPool.commonPool()` | pool toàn cục của rayon |
| `new ForkJoinPool(4).submit(...)` | `ThreadPoolBuilder::new().num_threads(4).build()` + `pool.install` |
| `Collectors.partitioningBy` | `par_iter().partition(..)` |

---

## 5. Actor Model — Message-passing Concurrency

**Java analog: Akka actors**

```toml
[dependencies]
tokio = { version = "1", features = ["full"] }   # kiểm chứng 1.55.0
```

```rust
// Implement actor pattern với tokio channels — không cần external crate
enum CounterMessage {
    Increment,
    Decrement,
    Get { reply: tokio::sync::oneshot::Sender<i64> },
    Shutdown,
}

struct CounterActor {
    receiver: tokio::sync::mpsc::Receiver<CounterMessage>,
    count: i64,
}

impl CounterActor {
    async fn run(mut self) {
        while let Some(msg) = self.receiver.recv().await {
            match msg {
                CounterMessage::Increment => self.count += 1,
                CounterMessage::Decrement => self.count -= 1,
                CounterMessage::Get { reply } => {
                    let _ = reply.send(self.count);
                }
                CounterMessage::Shutdown => break,
            }
        }
    }
}

// Handle — interface cho actor
#[derive(Clone)]
struct CounterHandle {
    sender: tokio::sync::mpsc::Sender<CounterMessage>,
}

impl CounterHandle {
    fn new() -> Self {
        let (tx, rx) = tokio::sync::mpsc::channel(100);
        let actor = CounterActor { receiver: rx, count: 0 };
        tokio::spawn(actor.run());
        CounterHandle { sender: tx }
    }
    
    async fn increment(&self) {
        self.sender.send(CounterMessage::Increment).await.unwrap();
    }
    
    async fn get(&self) -> i64 {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.sender.send(CounterMessage::Get { reply: tx }).await.unwrap();
        rx.await.unwrap()
    }
}

// Ưu điểm actor pattern:
// - Không có shared mutable state → không cần Mutex
// - Actor process messages sequentially → safe
// - Clone Handle → có thể dùng từ nhiều tasks
```

```mermaid
sequenceDiagram
    participant H1 as Handle (task 1)
    participant H2 as Handle (task 2)
    participant A as Actor task (sở hữu state)
    H1->>A: Inc(1)  (mpsc)
    H2->>A: Inc(1)
    H1->>A: Get{reply: oneshot}
    A-->>H1: count (oneshot)
    Note over A: xử lý TUẦN TỰ từng message<br/>không cần Mutex
```

### 5.1 Hành vi đã kiểm chứng `[chạy]`

- 10 task × 1000 `Inc` → `Get` trả đúng **10000**.
- Sau `Shutdown` rồi `send` tiếp → `Err("channel closed")` (không panic; `.unwrap()` sẽ panic — **đừng `unwrap` trong handle production**, hãy trả `Result`).
- **Drop hết handle ⇒ actor tự thoát** (`rx.recv()` trả `None`) — không cần `Shutdown` bắt buộc; tránh task rò rỉ.
- Channel `bounded` ⇒ **backpressure**: nếu actor chậm, `send().await` chờ (với `unbounded` thì bộ nhớ phình).

### 5.2 Chi phí: actor KHÔNG rẻ — đo thật `[đo]`

1M lần tăng, 1 task gửi tuần tự, tokio 2 worker:

| Cách | Thời gian |
|---|---|
| Actor (mpsc + await `send`) | **224.7 ms** |
| `Mutex<u64>` | 11.5 ms |
| `AtomicU64::fetch_add(Relaxed)` | 4.7 ms |

> [!important] Actor đắt hơn Mutex ~20× cho counter đơn giản
> Mỗi message = một lần cấp phát/đẩy vào queue + context switch giữa task. Actor đáng giá khi **state phức tạp, thao tác nhiều bước, cần thứ tự rõ ràng, hoặc thao tác chạm I/O**; không đáng cho counter. Quy tắc: *bảo vệ dữ liệu nhỏ → Mutex/atomic; mô hình hoá dịch vụ có vòng đời → actor.*

### 5.3 PDMS example (§ ví dụ domain)

Trong PDMS, một actor phù hợp cho "bộ đếm số hồ sơ đang xử lý theo từng lô nhập kho" **kèm** lịch sử, cache LRU, hoặc giữ kết nối: handler HTTP chỉ gửi message `Get{doc_id}` / `Invalidate{doc_id}`; state cache nằm trong 1 task nên không cần khoá. Với bộ đếm trần (`/metrics`) thì dùng `AtomicU64` (4.7 ms/1M ở trên).

### 5.4 Java mapping

| Akka | Rust (tokio) |
|---|---|
| `ActorRef.tell(msg)` | `sender.send(msg).await` |
| `ask` pattern | message có `oneshot::Sender` làm reply |
| Mailbox | `mpsc::channel(N)` (bounded) |
| Supervision | **tự viết**: theo dõi `JoinHandle`, restart (không có sẵn) |

---

## 6. Thread-local Storage

```rust
use std::cell::RefCell;

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(4096));
}

fn process_request(data: &[u8]) {
    BUFFER.with(|buf| {
        let mut buf = buf.borrow_mut();
        buf.clear();
        buf.extend_from_slice(data);
        // process buf...
    });
}
// Mỗi thread có BUFFER riêng → không cần sync
// Java analog: ThreadLocal<ArrayList<Byte>>
// Rust: không cần unsafe vì RefCell enforce borrow rules
```

### 6.1 Cách viết hiện đại

```rust
use std::cell::{Cell, RefCell};
thread_local! {
    static COUNT: Cell<u64> = const { Cell::new(0) };          // const {}: không lazy-init, nhanh hơn
    static BUF: RefCell<Vec<u8>> = RefCell::new(Vec::new());
}
BUF.with_borrow_mut(|b| b.push(9));     // ổn định từ Rust 1.73: gọn hơn with(|c| c.borrow_mut())
let snapshot = BUF.with_borrow(|b| b.clone());
```

### 6.2 Bẫy: `thread_local!` + `.await` — đã chạy `[đo]`

Runtime tokio nhiều worker có thể **chuyển task sang thread khác** sau mỗi `.await`. Thử 8 task: mỗi task ghi `TL = i+100`, `yield_now().await` 50 lần, rồi đọc lại:

- **6/8 task đã đổi thread** giữa hai điểm.
- **8/8 task đọc lại sai giá trị** — vì TLS là *của thread*, mà nhiều task dùng chung 2 thread nên ghi đè nhau (thậm chí task không đổi thread vẫn bị task khác ghi đè).

> [!bug] Pitfall: TLS không phải "task-local"
> Không có lỗi biên dịch. Kết luận: **đừng giữ trạng thái thuộc về một request trong `thread_local!` nếu có `.await` giữa lúc ghi và lúc đọc**. Dùng `tokio::task_local!` (giá trị gắn với task) hoặc truyền tham số rõ ràng. Cũng đừng giữ `RefMut` từ `.with()` qua `.await`.

### 6.3 Bẫy: `with` lồng nhau `[chạy]`

```rust
BUF.with(|b| { let _g = b.borrow_mut();            // giữ guard
               BUF.with(|b2| b2.borrow_mut().push(2)); });  // → panic "RefCell already borrowed"
```

Nếu **không giữ guard** (`b.borrow_mut().push(1)` — temporary hết ở cuối câu lệnh) thì lồng `with` vẫn chạy được; panic chỉ khi hai `borrow_mut` **cùng sống** — đúng quy tắc borrow lúc chạy của `RefCell`.

---

## 7. Mẫu tổng hợp (bảng cũ, đã bổ sung)

| Pattern | Khi nào dùng | Rust implementation |
|---|---|---|
| Shared immutable | Read-heavy, static data | `Arc<T>` |
| Shared mutable (sync) | Rare writes | `Arc<RwLock<T>>` / `Arc<Mutex<T>>` |
| Shared mutable (async) | Hold lock across .await | `Arc<tokio::sync::Mutex<T>>` |
| Message passing | Decouple producers/consumers | `tokio::sync::mpsc` |
| Actor pattern | Encapsulate state + behavior | mpsc + task |
| CPU parallelism | CPU-bound data transforms | `rayon::par_iter()` |
| Lock-free counter | High-freq increment | `AtomicI64` + Relaxed |
| Lock-free flag | Signal between threads | `AtomicBool` + Acq/Rel |
| **Borrowed parallelism** (mới) | Chia `&mut` slice cho thread | `std::thread::scope` |
| **Sync MPMC** (mới) | Queue giữa thread (không async) | `crossbeam::channel`, `SegQueue` |
| **Per-thread scratch** (mới) | Buffer tái dùng, không có `.await` | `thread_local!` + `with_borrow_mut` |

---

## 8. Pitfall tổng hợp (lỗi compiler/runtime → nguyên nhân → cách sửa)

| # | Triệu chứng (thật) | Nguyên nhân | Cách sửa |
|---|---|---|---|
| 1 | `atomic loads cannot have Release or AcqRel ordering` | Release/AcqRel chỉ cho store/RMW | Load dùng Acquire/Relaxed/SeqCst |
| 2 | `atomic stores cannot have Acquire or AcqRel ordering` | Ngược lại | Store dùng Release/Relaxed/SeqCst |
| 3 | `failure ordering may not be Release or AcqRel` | CAS thất bại không ghi | Failure = Relaxed/Acquire/SeqCst |
| 4 | panic `there is no such thing as a release load` (runtime) | Ordering không hằng, lint không thấy | Truyền ordering hằng |
| 5 | `E0596 cannot borrow b.next as mutable` ở `Drop` của stack | `Box::from_raw` trả binding bất biến mà `get_mut` cần `&mut` | `let mut b = ...` |
| 6 | `E0277 Rc<..> cannot be sent between threads` khi bọc trong stack có `unsafe impl<T: Send>` | Đúng ý đồ — bảo vệ `Rc` | Dùng `Arc` |
| 7 | Chạy trên x86 xanh, lỗi trên ARM | TSO che giấu ordering yếu | Miri / loom / test trên ARM `[chưa chạy]` |
| 8 | Chậm bất ngờ với 2 counter "độc lập" | False sharing | `#[repr(align(128))]` |
| 9 | Spinlock chậm khi thread > core | Preempt khi đang giữ lock | Dùng `Mutex` |
| 10 | `par_sort` chậm hơn `sort` | Overhead merge song song, ít core | Đo; dùng `par_sort_unstable` |
| 11 | Tổng `f32` song song khác tuần tự | Phép cộng float không kết hợp | Tolerance / số nguyên |
| 12 | Heartbeat tokio trễ 12 ms | `par_iter` chặn worker | `spawn_blocking` / `rayon::spawn`+`oneshot` |
| 13 | TLS mất giá trị | Task chuyển thread / dùng chung thread | `task_local!` |
| 14 | `RefCell already borrowed` | `with` lồng nhau giữ guard | Thu hẹp phạm vi guard |
| 15 | `PoisonError` ở `lock().unwrap()` | Thread khác panic khi giữ lock | `into_inner()` hoặc `parking_lot` |

---

## 9. Bản đồ chọn công cụ (tổng hợp)

```mermaid
flowchart TD
    S[Cần chia sẻ / song song hoá?] --> K{Loại việc}
    K -->|CPU-bound dữ liệu lớn| R[rayon par_iter<br/>đo trước: n nhỏ thì chậm hơn]
    K -->|Một con số / cờ| AT[Atomic<br/>Relaxed cho counter, Acq/Rel cho flag]
    K -->|Cấu trúc dữ liệu nhỏ| MX[Mutex / RwLock<br/>parking_lot nếu cần]
    K -->|Dịch vụ có state + vòng đời| AC[Actor mpsc+oneshot]
    K -->|Mượn biến cục bộ vào thread| SC[std::thread::scope]
    K -->|Queue giữa thread đồng bộ| CB[crossbeam channel / SegQueue]
    R --> ASY{Đang trong async?}
    ASY -->|có| SB[spawn_blocking hoặc rayon::spawn+oneshot]
```

---

## 10. Bài tập (3 mức)

### Mức 1 — Nhớ
1. Liệt kê 5 `Ordering` và cho biết cái nào hợp lệ cho `load`, `store`, `fetch_add`.
2. Vì sao `x.store(1, Ordering::Acquire)` bị từ chối?
3. Nêu 3 khác biệt giữa `volatile` của Java và `SeqCst` của Rust (gợi ý: phạm vi, RMW, VarHandle).

### Mức 2 — Hiểu
4. Giải thích vì sao trên x86-64 `fetch_add(Relaxed)` và `fetch_add(SeqCst)` ra cùng lệnh nhưng vẫn **không** nên coi hai thứ là tương đương về ngữ nghĩa.
5. Giải thích vì sao `LockFreeStack<Rc<i32>>` bản cũ biên dịch được với `Send` và vì sao đó là lỗi nghiêm trọng.
6. Vì sao `take_all` (swap null) né được ABA còn `pop` thì không?

### Mức 3 — Áp dụng (giữ 3 bài tập cũ, làm rõ hơn)
7. Implement `AtomicCounter` với `fetch_add(Relaxed)`. Benchmark vs `Mutex<i64>` với 8 threads × 1M increments. **Ghi kèm số core của máy** và so với bảng §2.2.
8. Dùng `rayon::par_iter()` để process 10M records (filter + map + sum). So với sequential, đo speedup; **vẽ đường tỉ lệ par/seq theo n** (10…100 000) và tìm điểm hoà vốn.
9. Implement `CacheActor` — actor giữ `HashMap<String, String>` với `Get`, `Set`, `Delete`; verify truy cập đồng thời từ 10 task không cần Mutex; trả `Result` thay vì `unwrap`; đo throughput so với `Arc<Mutex<HashMap>>`.

> [!hint]- Gợi ý (mở khi bị kẹt)
> - (4) Ngữ nghĩa ≠ chi phí: SeqCst thêm *thứ tự toàn cục* — thể hiện ở ARM/POWER (`ldar/stlr`/`dmb`), x86 che nó.
> - (6) `pop` đọc `head` rồi CAS `head → head.next`; giữa hai bước, node có thể được pop, free, rồi cấp lại cùng địa chỉ với `next` khác.
> - (9) Dùng `oneshot` cho reply; dọn khi `rx.recv()` trả `None`; đo `1M` thao tác như §5.2.

**Tự kiểm tra:**
- [ ] Tôi biết điều kiện để Acquire "thấy" write trước Release.
- [ ] Tôi giải thích được vì sao SeqCst store đắt mà SeqCst fetch_add thì không (trên x86).
- [ ] Tôi sửa được `Send/Sync` của một cấu trúc dùng `AtomicPtr`.
- [ ] Tôi không chạy `par_iter` trực tiếp trong async task.
- [ ] Tôi biết TLS không an toàn qua `.await` và chọn `task_local!`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Tokio channels]]
- [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Tokio nâng cao]]
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: Waker & scheduling]]
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: Performance & cách đo]]
- [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture|Bài 23: Workspace]] → tiếp theo
- [[MOC-Concurrency]]

---
*Nhãn xác minh: `[đo]` đo trên máy 2-core x86-64 (rustc 1.97.0); `[chạy]` chạy ra kết quả như mô tả; `[mô hình]` suy luận, chưa đo; `[chưa chạy]` Miri, loom, ARM, bindgen.*
