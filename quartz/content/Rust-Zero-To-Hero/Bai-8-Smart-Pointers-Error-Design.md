---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
tags: [rust, smart-pointers, box, rc, arc, mutex, refcell, thiserror, anyhow, axum, error-handling, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-2-Borrowing-Multi-threading, Bai-3c-Standard-Traits-Conversions, Bai-6-Generics-Traits-Advanced]
---

# Bài 8: Smart Pointers & Error Design — Foundation của App State

> [!info] Version badge
> Ví dụ **chạy thật trên Rust 1.97.0, Edition 2024**; phần lỗi/Axum chạy trên crate thật: **thiserror 2.0.21, anyhow 1.0.105, axum 0.8.9, tokio 1.55.0** (đã `cargo add` và chạy, kể cả gọi router qua `tower::ServiceExt::oneshot`). Route Axum 0.8 dùng cú pháp **`/{id}`** (không còn `/:id`). `sqlx::Error` trong ví dụ gốc **không được biên dịch** ở bài này (thay bằng `std::io::Error` để chạy thật) — cơ chế `#[from]` hoàn toàn giống. `LazyLock` ổn định từ 1.80.

> [!abstract] Mục tiêu học
> 1. Chọn đúng con trỏ: `Box`, `Rc`, `Arc`, `Weak`, `Cell`, `RefCell`, `Mutex`, `RwLock` — theo **hai câu hỏi**: ai sở hữu? có cần sửa khi chia sẻ?
> 2. Hiểu chi phí mỗi loại (kích thước, đếm tham chiếu nguyên tử, kiểm tra runtime) và các bẫy: **poisoning**, **rò rỉ do vòng `Rc`**, **giữ guard qua `.await`**.
> 3. Thiết kế **`AppError` có kiểu** bằng `thiserror`, dùng `anyhow` ở tầng ứng dụng, và ánh xạ sang **HTTP response** trong Axum.
> 4. Đọc được `E0072`, `E0596`, `E0277` (`Send`/`Sync`), "future cannot be sent between threads safely", lỗi `Handler` của Axum.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading|Bài 2]], [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (`From`, `?`, `source()`), [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]] (`Box<dyn Error>`).

Chào Chuyên gia Java. Bài này có hai phần liên kết chặt: Smart Pointers (cách quản lý ownership phức tạp) và Error Design (cách xây dựng error system cho toàn app). Cả hai đều cần thiết trước khi bước vào Tokio và Axum.

---

## PHẦN 1 — SMART POINTERS

## 0. Bức tranh lớn

```mermaid
flowchart TD
    Q1{"Một chủ hay nhiều chủ?"}
    Q1 -- "Một chủ, cần heap/đệ quy/dyn" --> BOX["Box&lt;T&gt;"]
    Q1 -- "Nhiều chủ, 1 thread" --> RC["Rc&lt;T&gt;"]
    Q1 -- "Nhiều chủ, nhiều thread" --> ARC["Arc&lt;T&gt;"]
    RC --> Q2{"Cần sửa nội dung?"}
    ARC --> Q3{"Cần sửa nội dung?"}
    Q2 -- Có --> RCR["Rc&lt;RefCell&lt;T&gt;&gt;<br/>(kiểm tra mượn ở RUNTIME, panic)"]
    Q3 -- "Có, ghi ít–đọc nhiều" --> ARW["Arc&lt;RwLock&lt;T&gt;&gt;"]
    Q3 -- "Có, đơn giản" --> AMX["Arc&lt;Mutex&lt;T&gt;&gt;"]
    Q3 -- "Không" --> AIM["Arc&lt;T&gt; (bất biến — rẻ nhất)"]
```

Nguyên tắc nền: Rust cho phép **một `&mut` HOẶC nhiều `&`** (Bài 2). *Interior mutability* (`Cell`, `RefCell`, `Mutex`, `RwLock`, atomic) là cách **dời việc kiểm tra quy tắc đó từ compile time sang runtime** khi compiler không chứng minh được.

---

## 1. Bản đồ Smart Pointers

```
            ┌─────────────────────────────────────────┐
            │           Mục đích                      │
            ├──────────────┬──────────────────────────┤
Thread-safe │  Arc<T>      │  Arc<Mutex<T>>           │
            │              │  Arc<RwLock<T>>          │
            ├──────────────┼──────────────────────────┤
Single-thread│  Rc<T>      │  Rc<RefCell<T>>          │
            │  Box<T>      │  Cell<T>                 │
            └──────────────┴──────────────────────────┘
              Shared ref    Shared mutable ref
```

> [!bug] Đính chính sơ đồ
> `Box<T>` **không** "chỉ single-thread" — `Box<T>` là `Send`/`Sync` khi `T` là vậy; nó là **sở hữu duy nhất**, không phải "shared ref". Cột trái mô tả *chia sẻ chỉ-đọc*, cột phải *chia sẻ + sửa*. Bảng chính xác hơn:

| Kiểu | Số chủ | Thread | Sửa được? | Kiểm tra mượn | `Send` / `Sync` |
|---|---|---|---|---|---|
| `Box<T>` | 1 | tùy `T` | qua `&mut` | compile time | theo `T` |
| `Rc<T>` | nhiều | **1** | không | — | **không `Send`, không `Sync`** |
| `Arc<T>` | nhiều | nhiều | không | — | `Send+Sync` nếu `T: Send+Sync` |
| `Cell<T>` | 1 | 1 | **thay cả giá trị** (`set/get`, `T: Copy` cho `get`) | không cần (không đưa ra tham chiếu) | `Send`, **không `Sync`** |
| `RefCell<T>` | 1 | 1 | qua `borrow_mut()` | **runtime**, panic nếu vi phạm | `Send`, **không `Sync`** |
| `Mutex<T>` | 1 | nhiều | qua `lock()` | runtime, **chặn** thread | `Sync` nếu `T: Send` |
| `RwLock<T>` | 1 | nhiều | `write()`; nhiều `read()` | runtime, chặn | `Sync` nếu `T: Send+Sync` |

Hai lỗi biên dịch thật cho thấy ranh giới `Send`/`Sync`:
- `Arc<Rc<i32>>` đưa vào `thread::spawn` → `E0277: Rc<i32> cannot be shared between threads safely` (*the trait `Sync` is not implemented for `Rc<i32>`; required for `Arc<Rc<i32>>` to implement `Send`*).
- `Arc<RefCell<i32>>` → `E0277: RefCell<i32> cannot be shared between threads safely` — *if you want to do aliasing and mutation between multiple threads, use `std::sync::RwLock` instead*.

---

## 2. `Box<T>` — Heap Allocation Đơn Giản

```rust
// Use case 1: Recursive types — compiler cần biết size
enum List {
    Cons(i32, Box<List>), // Box breaks infinite size
    Nil,
}

// Use case 2: Trait objects
fn make_animal(is_dog: bool) -> Box<dyn Animal> {
    if is_dog { Box::new(Dog) } else { Box::new(Cat) }
}

// Use case 3: Large data — tránh copy lớn trên stack
let big_array = Box::new([0u8; 1_000_000]);
```

**Java analog:** Mọi object trong Java đều là Box ngầm định. Trong Rust bạn explicit.

Thiếu `Box`: `enum List { Cons(i32, List), Nil }` → **`E0072: recursive type List has infinite size`** — *insert some indirection (e.g., a `Box`, `Rc`, or `&`) to break the cycle*.

### 2.1 Bên trong `Box`

- `Box<T>` = **một con trỏ** (8 byte) trỏ vào `T` trên heap; **drop** `Box` thì drop `T` rồi giải phóng heap — **không có GC, không đếm tham chiếu**.
- `Box<dyn Trait>` = **fat pointer 16 byte** (data + vtable; Bài 6 §3.1).
- **Niche optimization**: `Option<Box<T>>` vẫn **8 byte** — con trỏ null biểu diễn `None`. Đã đo: `size_of::<Option<Box<i32>>>() = 8`, `Option<&i32> = 8`, `Option<Rc<i32>> = 8`. Nên danh sách liên kết `Option<Box<Node>>` không tốn thêm cờ tag.
- "Use case 3" cẩn thận: `Box::new([0u8; 1_000_000])` **tạo mảng trên stack trước** rồi mới chuyển lên heap — với mảng rất lớn có thể tràn stack ở debug; dùng `vec![0u8; N].into_boxed_slice()` để cấp phát thẳng heap. (Chạy thật với 1 triệu byte ổn.)

---

## 3. `Arc<T>` — Shared Ownership Across Threads

`Arc` = Atomic Reference Counted. Đây là cách duy nhất để share data giữa nhiều tasks/threads mà không dùng `static`.

```rust
use std::sync::Arc;

let config = Arc::new(AppConfig::load());

// Clone chỉ copy pointer + increment counter — không copy data
let config_for_worker = Arc::clone(&config);
let config_for_handler = Arc::clone(&config);

tokio::spawn(async move {
    println!("{}", config_for_worker.db_url); // read-only: fine
});
```

**Trong Axum — đây là pattern chính cho App State:**
```rust
#[derive(Clone)]
struct AppState {
    db: PgPool,                    // PgPool đã có Arc bên trong
    config: Arc<Config>,           // immutable config
    cache: Arc<RwLock<HashMap<..>>>, // mutable shared cache
}

// Axum tự Clone state cho mỗi request
let app = Router::new().with_state(AppState { ... });
```

> [!bug] Đính chính ("cách duy nhất")
> "Cách **duy nhất**" quá mạnh: ngoài `Arc` còn có `static` + `LazyLock/OnceLock`, **scoped threads** (`thread::scope` mượn thẳng, Bài 5 §6.2), **channel** (chuyển quyền sở hữu thay vì chia sẻ), và `Box::leak` cho `&'static`. `Arc` là cách **phổ biến nhất khi cần nhiều chủ sở hữu động**.

### 3.1 Bên trong `Arc` — đếm tham chiếu nguyên tử

```mermaid
flowchart LR
    A1["Arc #1"] --> H["ArcInner<br/>strong = 2<br/>weak = 1<br/>data: T"]
    A2["Arc #2 (clone)"] --> H
    W["Weak"] -.-> H
```

- `Arc::clone` = **tăng `strong` bằng phép nguyên tử** (rẻ hơn khóa nhưng **đắt hơn `Rc`** vì nguyên tử, và có thể tranh chấp cache line khi nhiều core clone liên tục). Nó **không copy `T`**.
- Khi `strong` về 0 → drop `T`; khi cả `weak` về 0 → giải phóng vùng nhớ.
- Đã chạy: `Arc::strong_count` = 2 sau clone, `Arc::ptr_eq(&a,&b) = true`, về 1 sau `drop(b)`.
- **`Arc::make_mut`** (copy-on-write): nếu còn chủ khác, **clone dữ liệu** rồi sửa bản riêng. Đã chạy: `m = Arc::new(vec![1]); m2 = clone; Arc::make_mut(&mut m).push(2)` → `m = [1,2]`, `m2 = [1]` — bản `m2` **không bị ảnh hưởng**. Hữu ích cho cấu hình "đọc nhiều, thay thế thỉnh thoảng" (nạp lại config không khóa người đọc).
- Sửa trực tiếp qua `Arc<T>` bị cấm: `let a = Arc::new(vec![1]); a.push(2);` → `E0596: cannot borrow data in an Arc as mutable` (*trait `DerefMut` is required … but it is not implemented for `Arc<Vec<i32>>`*). Cần `Mutex`/`RwLock` bên trong, hoặc `make_mut`/`get_mut`.

**Java analog:** `Arc<T>` ≈ reference Java nhưng **đếm tham chiếu tường minh** và **giải phóng xác định** (deterministic): dữ liệu bị drop ngay khi chủ cuối cùng rời đi, không chờ GC. Đổi lại: tự lo **vòng tham chiếu** (mục 6).

---

## 4. `Mutex<T>` và `RwLock<T>` — Mutable Shared State

```rust
use std::sync::{Arc, Mutex, RwLock};

// Mutex — exclusive access (read OR write, one at a time)
let counter = Arc::new(Mutex::new(0i64));

let c = Arc::clone(&counter);
tokio::spawn(async move {
    let mut guard = c.lock().unwrap(); // blocks until lock acquired
    *guard += 1;
    // guard dropped → lock released automatically
});

// RwLock — multiple readers OR one writer
let cache: Arc<RwLock<HashMap<String, String>>> = Arc::new(RwLock::new(HashMap::new()));

// Read — nhiều readers cùng lúc
let read_guard = cache.read().unwrap();
println!("{:?}", read_guard.get("key"));

// Write — exclusive
let mut write_guard = cache.write().unwrap();
write_guard.insert("key".to_string(), "value".to_string());
```

**⚠️ Deadlock Risk Pattern:**
```rust
// NGUY HIỂM: giữ lock qua .await
let guard = mutex.lock().unwrap();
some_async_fn().await; // lock vẫn held trong khi task yield!
// Dùng tokio::sync::Mutex thay vì std::sync::Mutex nếu cần .await trong lock
```

**Tokio Mutex vs Std Mutex:**
- `std::sync::Mutex` → dùng cho sync code, non-async sections
- `tokio::sync::Mutex` → dùng khi cần giữ lock qua `.await`

### 4.1 Bản chất: dữ liệu *nằm trong* khóa

Khác Java (`synchronized(obj)` + bạn tự nhớ biến nào được bảo vệ), `Mutex<T>` **bọc dữ liệu**: chỉ lấy được `&mut T` qua `MutexGuard`, và guard tự **unlock khi drop (RAII)**. Không thể "quên unlock" hay "đọc mà quên lock" — lỗi lập trình bị loại bởi hệ kiểu.

### 4.2 Pitfall A — giữ **std** guard qua `.await`: lỗi biên dịch trước khi thành deadlock

Trên runtime đa luồng, thử `tokio::spawn(async move { let g = m.lock().unwrap(); sleep(1ms).await; drop(g); })` cho:

> `error: future cannot be sent between threads safely` — *future created by async block is not `Send`* — *the trait `Send` is not implemented for `std::sync::MutexGuard<'_, i32>`*.

Tức compiler **chặn** trước khi chạy: `std::MutexGuard` không `Send` nên future giữ nó qua điểm `.await` không `spawn` được. Trong Axum, handler như vậy báo lỗi kém trực quan: `the trait bound fn(State<…>) -> impl Future<…> {h}: Handler<_, _> is not satisfied` — *Consider using `#[axum::debug_handler]` to improve the error message* (đã chạy thật). **Luôn dùng `#[axum::debug_handler]` khi gặp lỗi `Handler` khó hiểu** (cần feature macros — chưa kiểm chứng ở đây).

> [!bug] Đính chính mức chính xác
> Bản cũ gọi đây là "Deadlock risk". Chính xác hơn: ở **runtime đa luồng** nó là **lỗi biên dịch** (an toàn). Deadlock thật xảy ra khi: (a) runtime **một luồng** (`current_thread`/`spawn_local`/`block_on`) nơi future không cần `Send` nên *biên dịch được*; (b) khóa **hai mutex theo thứ tự ngược nhau** giữa hai task; (c) khóa lại **cùng một mutex** trên cùng thread (`std::Mutex` không reentrant — hành vi là deadlock/panic, nên đừng thử; ví dụ minh họa bị bỏ qua có chủ ý).

**Cách đúng, theo thứ tự ưu tiên:**
1. **Thu hẹp phạm vi guard**: lấy dữ liệu ra (clone/copy) rồi **thả khóa trước khi `.await`**:
```rust
let snapshot = { let g = state.cache.read().unwrap(); g.get(&id).cloned() };   // guard chết ở cuối khối
let user = fetch_remote(snapshot).await;                                       // không giữ khóa
```
2. Chia sẻ qua **channel/actor**: một task sở hữu dữ liệu, các task khác gửi message — không cần khóa.
3. Chỉ khi **thật sự phải giữ khóa qua await** (ví dụ tuần tự hóa truy cập một tài nguyên async như kết nối) → `tokio::sync::Mutex` (đã chạy: `lock().await`, giữ qua `sleep().await`, kết quả `1`). Chi phí cao hơn `std::Mutex`; **đừng dùng cho thao tác ngắn không có await** — `std::Mutex` rẻ hơn và đúng hơn.

### 4.3 Pitfall B — **Poisoning**

Nếu một thread **panic khi đang giữ guard**, `Mutex` bị "đầu độc" để cảnh báo dữ liệu có thể dở dang:

```rust
let _ = thread::spawn(move || { let _g = mx2.lock().unwrap(); panic!("boom"); }).join();
mx.is_poisoned()                               // true
mx.lock().map(|g| *g)                          // Err("poisoned lock: another task failed inside")
mx.lock().unwrap_or_else(|e| e.into_inner())   // lấy lại guard — "recovered 0"  (đã chạy thật)
```
Hệ quả: `.lock().unwrap()` ở mọi nơi biến **một panic thành chuỗi panic lan truyền**. Ba lựa chọn: (1) chấp nhận (panic lan = fail-fast), (2) `unwrap_or_else(|e| e.into_inner())` khi dữ liệu vẫn nhất quán (ví dụ chỉ là bộ đếm), (3) crate như `parking_lot` không poisoning (chưa kiểm chứng phiên bản). **`tokio::sync::Mutex` không có poisoning.**

Java so sánh: `synchronized` **không** có khái niệm này — thread chết giữa chừng thả monitor và dữ liệu có thể dở dang mà không ai biết.

### 4.4 `try_lock`, `RwLock` và chọn loại

- `try_lock()` không chặn: đã chạy, khi đang giữ guard thì `try_lock().is_err() = true`.
- `RwLock` chỉ **đáng** khi **đọc áp đảo**, phần đọc **đủ lâu** để bù chi phí; với thao tác cực ngắn `Mutex` thường nhanh hơn. Writer có thể bị "đói" tùy triển khai nền tảng. Đo trước khi chọn.
- Với bộ đếm/cờ: dùng **`AtomicU64`/`AtomicBool`** (không cần khóa) — xem [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading|Bài 2]].
- Cấu hình hiếm đổi: `Arc<T>` + thay cả con trỏ (`ArcSwap` — crate, chưa kiểm chứng) hoặc `Arc::make_mut` ở trên.

---

## 5. `RefCell<T>` — Interior Mutability (Single-thread)

```rust
use std::cell::RefCell;

// Khi bạn cần mutate qua immutable reference — checked at runtime
let data = RefCell::new(vec![1, 2, 3]);

// Nhiều immutable borrows
let r1 = data.borrow();
let r2 = data.borrow();

// Mutable borrow — sẽ panic nếu có borrow khác đang active
drop(r1); drop(r2);
data.borrow_mut().push(4);
```

**Trong web apps:** Ít dùng `RefCell` trực tiếp. Thường gặp trong testing và một số internal patterns. Prefer `Mutex`/`RwLock` cho shared state.

### 5.1 Chi tiết đã kiểm chứng

- `RefCell` giữ **bộ đếm mượn** ở runtime. Vi phạm = **panic** `RefCell already borrowed` (đã chạy thật: hai `borrow_mut()` cùng lúc) — đây chính là quy tắc `&`/`&mut` của compiler nhưng **bị dời sang runtime**. Dùng `try_borrow_mut()` (đã chạy: `is_err() = true` khi đang có `borrow()`) để tránh panic.
- `Cell<T>`: không đưa tham chiếu ra ngoài nên **không cần kiểm tra**: `c.set(c.get() + 1)` (đã chạy: `6`). Rẻ hơn `RefCell`, nhưng chỉ phù hợp giá trị nhỏ/`Copy` (hoặc `take/replace`).
- Cả hai **không `Sync`** (xem lỗi `E0277` ở mục 1) → không đi qua thread. Đây là lý do `Rc<RefCell<T>>` là combo **đơn luồng** (cây DOM, đồ thị, mô hình quan sát), còn đa luồng là `Arc<Mutex<T>>`.
- `OnceLock<T>` / `LazyLock<T>` (std, `LazyLock` từ 1.80): khởi tạo **một lần**, đọc không khóa — thay thế `once_cell`/`lazy_static` cho cấu hình toàn cục. Đã chạy: `static CFG: LazyLock<HashMap<..>>` in `init once` **đúng một lần** dù truy cập hai lần.

---

## 6. `Rc<T>` & `Weak<T>` — chia sẻ đơn luồng và **vòng tham chiếu**

```rust
struct Node { val: i32, parent: RefCell<Weak<Node>>, children: RefCell<Vec<Rc<Node>>> }
```
Cha **sở hữu** con (`Rc`), con **tham chiếu yếu** về cha (`Weak`) — để không tạo vòng. Đã chạy:

| Thời điểm | Quan sát |
|---|---|
| Trước khi gắn | `parent.upgrade() = None`, leaf `strong=1 weak=0` |
| Sau khi gắn vào `branch` | `upgrade() = Some(5)`, branch `strong=1 weak=1`, leaf `strong=2` |
| `branch` ra khỏi scope | `upgrade() = None` (cha đã drop), leaf `strong=1` |

`Weak::upgrade()` trả `Option<Rc<T>>` — **an toàn khi đối tượng đã chết** (khác con trỏ treo).

### 6.1 Rò rỉ bộ nhớ có thật trong Rust "an toàn"

Hai `Rc` trỏ nhau (A→B và B→A) → `strong` không bao giờ về 0:
```rust
struct Cy { other: RefCell<Option<Rc<Cy>>> }  impl Drop for Cy { fn drop(&mut self) { println!("DROP Cy"); } }
{ let x = Rc::new(Cy{..None}); let y = Rc::new(Cy{ other: RefCell::new(Some(Rc::clone(&x))) });
  *x.other.borrow_mut() = Some(Rc::clone(&y)); }       // strong x=2 y=2 trong scope
// ra khỏi scope: KHÔNG in "DROP Cy" → hai nút bị rò rỉ  (đã chạy thật)
```
Rust **đảm bảo an toàn bộ nhớ, không đảm bảo không rò rỉ** (`mem::forget` và vòng `Rc` đều là *safe*). Cách tránh: dùng **`Weak` cho cạnh ngược**, hoặc dùng **arena/chỉ số** (`Vec<Node>` + `usize`) thay con trỏ — thường là lựa chọn tốt nhất trong Rust. Java GC xử lý vòng tham chiếu cho bạn; Rust thì không.

---

## 7. Java / Go mapping (Phần 1)

| Nhu cầu | Java | Go | Rust |
|---|---|---|---|
| Object trên heap | Mọi object | Escape analysis quyết định | `Box<T>` tường minh |
| Chia sẻ nhiều chủ | Reference (GC) | Con trỏ (GC) | `Rc`/`Arc` (đếm tham chiếu, xác định) |
| Khóa | `synchronized`, `ReentrantLock` (tách khỏi dữ liệu) | `sync.Mutex` (tách khỏi dữ liệu) | `Mutex<T>` **bọc dữ liệu**, RAII guard |
| Biến cấu hình toàn cục | `static final` + holder idiom | `sync.Once` | `LazyLock`/`OnceLock` |
| Vòng tham chiếu | GC thu hồi | GC thu hồi | **Rò rỉ** nếu dùng `Rc` hai chiều → `Weak`/arena |
| Thread chết giữ khóa | Thả monitor, dữ liệu có thể dở dang | `defer` unlock nếu viết | **Poisoning** cảnh báo |
| Sửa collection khi lặp | `ConcurrentModificationException` | tùy | Lỗi biên dịch / `RefCell` panic |

---

## 8. Performance (Phần 1)

Mô hình chi phí (đã đo ở mức kích thước; không bịa thời gian):
- `Box<T>`: 1 cấp phát + 1 giải phóng; truy cập = 1 lần dereference (có thể **cache miss**). `Vec<Box<T>>` kém locality hơn `Vec<T>`.
- `Rc::clone`: tăng đếm thường (không nguyên tử) — rất rẻ. `Arc::clone`: tăng đếm **nguyên tử** — đắt hơn, và đắt hơn nữa dưới tranh chấp nhiều core. **Đừng clone `Arc` trong vòng lặp nóng**; truyền `&Arc<T>`/`&T` rồi chỉ `clone` khi cần chuyển sang task khác.
- `Mutex` không tranh chấp: nhanh (nguyên tử + có thể không vào kernel); tranh chấp cao → thread ngủ/đánh thức. Giữ **vùng găng ngắn**, không I/O trong khi giữ khóa.
- `RefCell`: 1 lần kiểm tra/ghi cờ mượn mỗi `borrow` — rất nhỏ; panic nếu sai.
- Cần **số liệu thật**: dùng `criterion`/`divan` trên workload của bạn.

---

## PHẦN 2 — ERROR DESIGN

## 9. Tại Sao Cần Error Design Riêng

```rust
// Naive: Box<dyn Error> — nhanh nhưng mất type information
async fn handler() -> Result<Json<User>, Box<dyn std::error::Error>> { ... }

// Problem: caller không biết loại lỗi là gì để handle
// Axum cũng không biết trả về HTTP status code nào
```

**Cần:** Typed errors với automatic conversion + HTTP response mapping.

Thêm một lý do thực tế đã chạy: `Box<dyn Error>` **không `Send`**, nên trả nó từ `tokio::spawn(async { f().await })` hoặc giữ qua `.await` trong task → `E0277: dyn std::error::Error cannot be sent between threads safely` / "future cannot be sent between threads safely". Dùng `Box<dyn Error + Send + Sync>` hoặc enum lỗi có kiểu (thường tự `Send + Sync`).

```mermaid
flowchart LR
    DB["sqlx::Error"] -->|"#[from]"| AE["AppError (enum, thiserror)"]
    IO["io::Error"] -->|"#[from]"| AE
    PI["ParseIntError"] -->|"#[from]"| AE
    V["Validation(String)"] --> AE
    AE -->|"impl IntoResponse"| HTTP["(StatusCode, Json{error})"]
    AE -->|"Display / source() / log"| LOG["log nội bộ chi tiết"]
```

---

## 10. `thiserror` — Custom Error Types

```rust
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("User not found: {id}")]
    UserNotFound { id: i64 },
    
    #[error("Database error: {0}")]
    Database(#[from] sqlx::Error),  // tự động From<sqlx::Error>
    
    #[error("Invalid input: {0}")]
    Validation(String),
    
    #[error("Unauthorized")]
    Unauthorized,
    
    #[error("External service error: {service} — {message}")]
    ExternalService { service: String, message: String },
}
```

**`#[from]`** tự generate `impl From<sqlx::Error> for AppError` — điều này cho phép dùng `?` operator tự động convert:

```rust
async fn get_user(pool: &PgPool, id: i64) -> Result<User, AppError> {
    let user = sqlx::query_as!(User, "SELECT * FROM users WHERE id = $1", id)
        .fetch_one(pool)
        .await?;  // sqlx::Error → AppError::Database tự động
    Ok(user)
}
```

### 10.1 Đã chạy thật: thiserror 2.0.21

Thay `sqlx::Error` bằng `std::io::Error` (cơ chế như nhau):
```rust
#[error("Database error: {0}")] Database(#[from] std::io::Error)
let ae = AppError::from(std::io::Error::other("boom"));
ae.to_string()                                // "Database error: boom"
std::error::Error::source(&ae)                // Some("boom") — #[from] cũng đánh dấu field là source
```
`#[from]` **vừa** sinh `From`, **vừa** làm field đó thành `source()` — nên chuỗi nguyên nhân (cause chain) được giữ để log. Nhiều variant `#[from]` **cùng kiểu nguồn** là lỗi (xung đột `From`); khi cần phân biệt, bọc newtype hoặc dùng `map_err`.

> [!bug] Pitfall: `?` thiếu `From`
> ```rust
> #[derive(Debug)] enum E { A }
> fn f() -> Result<i32, E> { let n: i32 = "1".parse()?; Ok(n) }
> ```
> `error[E0271]: type mismatch resolving <i32 as FromStr>::Err == E` — *expected `E`, found `ParseIntError`* (trong bản 1.97 hiển thị dưới dạng E0271 do suy luận từ `parse()`; với biểu thức không suy ngược sẽ là `E0277: ? couldn't convert the error`). Sửa: thêm `#[from] ParseIntError` hoặc `.map_err(|_| E::A)`.

### 10.2 Thiết kế biến thể lỗi — nguyên tắc

1. **Phân loại theo cách *caller phản ứng***, không theo nơi phát sinh: `NotFound`, `Conflict`, `Validation`, `Unauthorized`, `Upstream`, `Internal` → ánh xạ HTTP rõ ràng.
2. Giữ **nguyên nhân gốc** (`source`) để log; **không đưa chi tiết nội bộ** (SQL, đường dẫn, stack) ra response.
3. Đặt **`#[non_exhaustive]`** trên enum lỗi công khai của thư viện để thêm variant sau không phá API ([[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]]).
4. Mỗi **module/tầng** có enum riêng (`RepoError`, `ServiceError`) rồi chuyển đổi lên tầng trên; một `AppError` khổng lồ dễ thành "thùng rác".

---

## 11. `anyhow` — Cho Application-level Code

```rust
use anyhow::{Context, Result};

// anyhow::Result = Result<T, anyhow::Error>
async fn startup() -> anyhow::Result<()> {
    let config = Config::load()
        .context("Failed to load configuration")?;
    
    let pool = PgPool::connect(&config.db_url)
        .await
        .context("Failed to connect to database")?;
    
    Ok(())
}
```

**Khi nào dùng cái nào:**
- `thiserror` → Library code, service layer, bất kỳ code nào mà caller cần match error type
- `anyhow` → `main()`, startup code, scripts, tests — nơi chỉ cần log lỗi

### 11.1 Đã chạy thật: anyhow 1.0.105

```rust
let e = std::fs::read_to_string("/nonexistent/x").context("Failed to load configuration").unwrap_err();
format!("{e}")      // "Failed to load configuration"                         ← chỉ lớp ngoài cùng
format!("{e:#}")    // "Failed to load configuration: No such file or directory (os error 2)"  ← cả chuỗi
e.chain().count()   // 2
```
Mẹo: `{e}` chỉ in **lớp ngoài**, `{e:#}` in cả chuỗi trên một dòng, `{e:?}` in dạng nhiều dòng "Caused by:". Khi log lỗi startup, dùng `{e:#}` hoặc `{e:?}`, nếu không bạn mất nguyên nhân gốc.

`anyhow::Error` ≈ `Box<dyn Error + Send + Sync + 'static>` + backtrace/context; **không match theo kiểu** được dễ dàng (có `downcast_ref`). Vì thế **đừng dùng `anyhow` ở ranh giới thư viện/service** nơi caller cần phân loại.

---

## 12. Axum Error Response — Kết Hợp Tất Cả

```rust
use axum::{http::StatusCode, response::{IntoResponse, Response}, Json};
use serde_json::json;

// Implement IntoResponse cho AppError → HTTP response
impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, message) = match &self {
            AppError::UserNotFound { id } => (
                StatusCode::NOT_FOUND,
                format!("User {} not found", id),
            ),
            AppError::Database(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Database error".to_string(),
            ),
            AppError::Validation(msg) => (
                StatusCode::BAD_REQUEST,
                msg.clone(),
            ),
            AppError::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "Unauthorized".to_string(),
            ),
            AppError::ExternalService { service, .. } => (
                StatusCode::BAD_GATEWAY,
                format!("External service {} unavailable", service),
            ),
        };
        
        (status, Json(json!({ "error": message }))).into_response()
    }
}

// Kết quả: handler trở nên clean
async fn get_user_handler(
    State(pool): State<PgPool>,
    Path(id): Path<i64>,
) -> Result<Json<User>, AppError> {
    let user = get_user(&pool, id).await?; // AppError propagates → HTTP response
    Ok(Json(user))
}
```

**Java analog:** Toàn bộ pattern này tương đương `@ControllerAdvice` + `@ExceptionHandler` trong Spring, nhưng type-safe và không dùng reflection.

### 12.1 Kết quả chạy thật (axum 0.8.9, gọi router qua `oneshot`, route `/u/{id}`)

| Request | Kết quả |
|---|---|
| `GET /u/1` | `200 OK` `"bach"` |
| `GET /u/2` (io error giả lập "db down") | `500 Internal Server Error` `{"error":"Database error"}` — **không lộ** "db down" |
| `GET /u/9` | `404 Not Found` `{"error":"User 9 not found"}` |
| `GET /u/abc` (`parse()?` → `ParseIntError`) | `400 Bad Request` `{"error":"bad number"}` |

Điểm mấu chốt: `?` trong handler tự chuyển `ParseIntError` và `io::Error` thành `AppError` nhờ `#[from]`, rồi `IntoResponse` biến thành HTTP. Nếu quên `impl IntoResponse for AppError`, Axum báo lỗi **khó đọc**: `the trait bound fn() -> impl Future<Output = Result<Json<i32>, AppError>> {h}: Handler<_, _> is not satisfied` — *Consider using `#[axum::debug_handler]`*.

### 12.2 Thực hành tốt khi ánh xạ lỗi

- **Log trước, trả sau**: trong `into_response` (hoặc ngay lúc tạo lỗi) log **đầy đủ** `AppError` + chuỗi `source()` bằng `tracing::error!` (chưa kiểm chứng trong bài này), còn client chỉ nhận thông điệp an toàn + **mã lỗi ổn định** (`"code": "USER_NOT_FOUND"`) thay vì chuỗi tiếng Anh dễ đổi.
- Một **định dạng lỗi thống nhất** (ví dụ RFC 9457 `application/problem+json`) giúp front-end xử lý — chi tiết ở [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]].
- Đừng `unwrap()` trong handler: panic bị `tower-http` `CatchPanic` (chưa kiểm chứng) bắt thành 500, nhưng bạn đã mất kiểm soát thông điệp lỗi.

---

## 13. Error Handling Decision Tree

```
Bạn đang viết...
│
├─ Library / Service layer
│   → dùng thiserror, define AppError enum
│   → implement From<> cho external errors
│
├─ Handler / Controller
│   → Result<Json<T>, AppError>
│   → ? operator propagate
│   → AppError implements IntoResponse
│
├─ main() / startup
│   → anyhow::Result<()>
│   → .context("...") để add context
│
└─ Tests
    → unwrap() hoặc anyhow::Result, không cần fancy
```

---

## 14. Java / Go mapping (Phần 2)

| Chủ đề | Java | Go | Rust |
|---|---|---|---|
| Lỗi | Exception (unchecked/checked), ném qua stack | `error` trả về giá trị | `Result<T, E>` trả về giá trị |
| Map lỗi → HTTP | `@ControllerAdvice` | middleware tự viết | `impl IntoResponse for AppError` |
| Chuỗi nguyên nhân | `getCause()` | `errors.Unwrap`/`%w` | `Error::source()` / `anyhow` `.context()` |
| Kiểm tra loại lỗi | `catch (NotFoundException e)` | `errors.As/Is` | `match err { AppError::NotFound{..} => … }` — **kiểm tra đầy đủ lúc biên dịch** |
| Quên xử lý lỗi | Checked: bị buộc; unchecked: bị lọt | `_ = f()` dễ lọt | `Result` là `#[must_use]` → cảnh báo |

---

## 15. Modern Rust note

| Cũ | Mới | Ghi chú |
|---|---|---|
| `lazy_static!`, `once_cell::Lazy` | `std::sync::LazyLock` / `OnceLock` (1.80) | bỏ được dependency |
| `thiserror` 1.x | **thiserror 2.x** (đã chạy 2.0.21) | khi nâng cấp, kiểm tra changelog; API `#[derive(Error)]`/`#[from]` giữ nguyên ở các ví dụ trên |
| Route `/:id` | `/{id}` (Axum 0.8) | đã chạy |
| `Box::new([0; BIG])` | `vec![0; N].into_boxed_slice()` | tránh tràn stack lúc tạo |
| `Mutex::lock().unwrap()` rải khắp nơi | giữ guard ngắn; cân nhắc channel/`Atomic`/`ArcSwap` | giảm poisoning & tranh chấp |
| `async-trait` + `Box<dyn Error>` | enum lỗi có kiểu + `Send + Sync` | |

---

## 16. Bài tập

### Tầng 1 — Nhớ
1. `Rc` khác `Arc` ở đâu? Vì sao `Rc` không `Send`?
2. `Mutex<T>` khác `synchronized` Java ở điểm nào về dữ liệu được bảo vệ?
3. `thiserror` dùng ở đâu, `anyhow` dùng ở đâu?

### Tầng 2 — Hiểu
4. Vì sao `Option<Box<T>>` có cùng kích thước `Box<T>`? Vẽ bố cục bit.
5. Vì sao giữ `std::MutexGuard` qua `.await` trong `tokio::spawn` là **lỗi biên dịch**, còn trên `current_thread` + `spawn_local` có thể **biên dịch được**? Hệ quả?
6. Vì sao `Weak` giải quyết vòng tham chiếu? Điều gì xảy ra với `upgrade()` khi chủ đã drop?
7. `Mutex` bị poisoned nghĩa là gì và bạn xử lý thế nào nếu dữ liệu vẫn nhất quán?
8. Vì sao `AppError::Database(_)` trả `"Database error"` cho client thay vì `e.to_string()`?

### Tầng 3 — Áp dụng
9. *(bài tập gốc)* Tạo `AppError` enum với ít nhất 4 variants dùng `thiserror`. Implement `IntoResponse` map sang HTTP status codes phù hợp.
10. *(bài tập gốc)* Viết `Arc<RwLock<HashMap<String, User>>>` làm in-memory cache, implement `get(id)` và `set(id, user)` methods. Đảm bảo không giữ lock qua `.await`.
11. *(bài tập gốc)* Viết function chain dùng `?` operator qua ít nhất 3 error types khác nhau, tất cả convert vào cùng một `AppError`.
12. Viết cây `Node` với `parent: Weak<…>` và `children: Vec<Rc<…>>`; viết hàm `depth(&Rc<Node>)` đi ngược lên cha qua `upgrade()`.
13. Viết bản cache dùng `Arc<ArcInner>` với `Arc::make_mut` để **nạp lại cấu hình** mà không chặn người đọc đang giữ bản cũ.
14. Viết test gọi router bằng `tower::ServiceExt::oneshot` kiểm tra `404`, `400`, `500` như bảng ở mục 12.1.

<details>
<summary>Gợi ý đáp án</summary>

1. `Rc`: đếm tham chiếu thường, một thread. `Arc`: đếm nguyên tử, đa thread. `Rc` không `Send` vì hai thread cùng tăng/giảm đếm không nguyên tử sẽ gây data race.
2. `Mutex<T>` *chứa* `T` — chỉ truy cập được qua guard; Java `synchronized` tách khóa khỏi dữ liệu nên dễ quên.
3. `thiserror`: thư viện/service (cần match kiểu). `anyhow`: `main`/startup/test/script (chỉ cần báo lỗi + context).
4. `Box<T>` không bao giờ null → giá trị null dùng làm `None` (niche): `Option<Box<T>>` = 8 byte.
5. `std::MutexGuard` không `Send`; `tokio::spawn` đòi future `Send` ⇒ lỗi. `spawn_local` không đòi `Send` ⇒ biên dịch được, nhưng guard bị giữ khi task yield ⇒ task khác cùng thread muốn khóa sẽ **deadlock**.
6. `Weak` không tăng `strong`, nên không giữ đối tượng sống; vòng `strong` bị phá. Chủ drop ⇒ `upgrade()` trả `None`.
7. Một thread panic khi giữ guard. `lock()` trả `Err(PoisonError)`; `e.into_inner()` lấy lại guard nếu dữ liệu vẫn nhất quán.
8. Chi tiết DB là thông tin nội bộ (rò rỉ cấu trúc/ truy vấn); log chi tiết phía server, client nhận thông điệp chung.
9. Xem mục 10 + 12; đã chạy bảng 12.1.
10. Lấy guard trong khối `{ … }` ngắn rồi `clone` giá trị ra; `await` bên ngoài khối.
11. `parse::<i64>()?` (`ParseIntError`), `std::fs::read(..)?` (`io::Error`), `serde_json::from_slice(..)?` (`serde_json::Error`) — mỗi cái một `#[from]`.
12. `let mut cur = Rc::clone(node); let mut d = 0; while let Some(p) = cur.parent.borrow().upgrade() { d += 1; cur = p; }` (chú ý sao chép `p` ra trước khi gán để guard `borrow()` thả sớm — nếu báo lỗi mượn, tách ra biến tạm).
13. `struct Holder { cur: Arc<Config> }`; người đọc `let snap = Arc::clone(&holder.cur)`; ghi: `let mut next = (*holder.cur).clone(); …; holder.cur = Arc::new(next)` trong một `RwLock<Arc<Config>>` ngắn.
14. `app.oneshot(Request::get("/u/9").body(Body::empty())?).await?` rồi kiểm `status()` và body bằng `http_body_util::BodyExt::collect`.
</details>

### Tự kiểm tra
- [ ] Chọn đúng giữa `Box/Rc/Arc/Cell/RefCell/Mutex/RwLock` theo hai câu hỏi (số chủ, có sửa không).
- [ ] Giải thích được poisoning, vòng `Rc`, và vì sao giữ std guard qua await bị chặn.
- [ ] Viết được `AppError` + `#[from]` + `IntoResponse`, không lộ lỗi nội bộ.
- [ ] Biết `{e}` vs `{e:#}` của `anyhow`, và khi nào dùng `thiserror` hay `anyhow`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading|Bài 2: Arc & Mutex cơ bản]]
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async & Tokio]] — dùng tokio::sync::Mutex
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: Axum Error Response]]
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] — `From`, `?`, `source()` · [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]] — `Box<dyn Error>` · [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]] — `thread::scope`, `T: 'static`
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-Concurrency]]
