---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
tags: [rust, closures, iterators, fn-traits, async-closures, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-2-Borrowing-Multi-threading, Bai-5-Lifetimes, Bai-6-Generics-Traits-Advanced]
---

# Bài 7: Closures & Iterators — Functional Core của Rust

> [!info] Version badge
> Mọi ví dụ **chạy thật trên Rust 1.97.0, Edition 2024**, kèm thông báo lỗi thật. Mốc ổn định các API/tính năng dùng trong bài: *disjoint capture* của closure (Edition 2021), `Iterator::map_while` (1.57), `slice::chunk_by` (1.77), `is_sorted` (1.82), `iter::repeat_n` (1.82), **async closures `async || {}` + `AsyncFn*` (1.85)**, `Waker::noop` (1.85).

> [!abstract] Mục tiêu học
> 1. Hiểu closure là **struct vô danh + impl `Fn*`**, chọn đúng `Fn`/`FnMut`/`FnOnce` và đọc được lỗi capture.
> 2. Nắm iterator là **máy trạng thái lazy** với `next()`; biết adapter nào **không** tốn cấp phát.
> 3. Dùng thành thạo ~25 adapter/consumer hay gặp, `collect` vào `Result/Option/HashMap`, `try_fold`, `peekable`, `scan`, `windows/chunks/chunk_by`.
> 4. Tự cài `Iterator`, `IntoIterator` (3 dạng `T`, `&T`, `&mut T`).
> 5. Biết khi nào iterator **bằng** vòng `for` về tốc độ và khi nào nên `collect`.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading|Bài 2]] (borrow), [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]], [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]] (bound, `impl Trait`, `dyn`).

Chào Chuyên gia Java. Nếu bạn đã quen với Java `Stream<T>` và `Function<T,R>`, bài này sẽ rất familiar — nhưng Rust version không bị boxing overhead và lazy hơn thật sự.

> [!bug] Đính chính (mức chính xác)
> "lazy hơn thật sự" dễ gây hiểu nhầm: **Java `Stream` cũng lazy** (thao tác trung gian không chạy đến khi có terminal operation). Khác biệt thực sự nằm ở: (1) iterator Rust là **struct kiểu tĩnh** được **monomorphize và inline** thành vòng lặp phẳng — không object trung gian, không boxing, không `Optional`; (2) iterator Rust **dùng một lần** và có ownership (`iter`/`into_iter`/`iter_mut`); (3) `Stream` Java có thể song song hóa bằng `parallelStream()`, Rust std **không** (dùng `rayon`, chưa kiểm chứng phiên bản).

---

## 0. Bức tranh lớn

```mermaid
flowchart LR
    subgraph Closure["Closure = struct + impl Fn*"]
        C1["Biến bắt (captured)<br/>là FIELD của struct"] --> C2["call(&self) / call_mut(&mut self) / call_once(self)"]
    end
    subgraph Iter["Iterator = máy trạng thái"]
        I1["next(&mut self) → Option&lt;Item&gt;"] --> I2["Adapter bọc adapter<br/>Map&lt;Filter&lt;Iter&gt;&gt;"] --> I3["Consumer (collect/sum/for)<br/>kéo từng phần tử qua pipeline"]
    end
    Closure -. "là tham số của map/filter/fold" .-> Iter
```

---

## 1. Closures — Ba Loại, Một Quyết Định

Trong Java có `Function<T,R>`, `Consumer<T>`, `Supplier<T>`. Rust đơn giản hơn: mọi closure đều là một trong 3 trait.

### Ba Fn Traits

```rust
// FnOnce — có thể gọi đúng 1 lần (vì nó consume captured value)
let s = String::from("hello");
let consume = move || { drop(s); }; // s moved vào closure
consume(); // OK
// consume(); // LỖI: s đã bị consume

// FnMut — có thể gọi nhiều lần, mutate captured value
let mut count = 0;
let mut increment = || { count += 1; count };
println!("{}", increment()); // 1
println!("{}", increment()); // 2

// Fn — có thể gọi nhiều lần, chỉ read captured value
let name = String::from("Bach");
let greet = || format!("Hello, {}!", name);
println!("{}", greet()); // Hello, Bach!
println!("{}", greet()); // Hello, Bach! — name vẫn còn
```

**Hierarchy:** `Fn` ⊂ `FnMut` ⊂ `FnOnce`
- Mọi `Fn` cũng implement `FnMut` và `FnOnce`
- Khi viết bounds, prefer `FnOnce` nếu chỉ gọi một lần, `Fn` nếu cần gọi nhiều lần

> [!tip] Quy tắc chọn bound — ngược với trực giác
> Là **người nhận** closure, hãy đòi bound **lỏng nhất** đủ dùng: gọi đúng một lần → `FnOnce`; gọi nhiều lần cần mutate → `FnMut`; gọi nhiều lần, có thể song song → `Fn`. Bound lỏng hơn = chấp nhận **nhiều** closure hơn. Còn kiểu mà closure *tự động* nhận được do compiler suy ra từ **cách thân closure dùng biến bắt** (không phải do bạn chọn).

### 1.1 Bên trong: closure là struct vô danh

```mermaid
flowchart TD
    A["let c = || b.len()"] --> B["compiler sinh<br/>struct Closure#1 { b: &String }<br/>impl Fn() for Closure#1"]
    D["let c = move || b.len()"] --> E["struct Closure#2 { b: String }<br/>impl Fn() for Closure#2"]
```

Đã đo (`size_of_val`) trên 64-bit:

| Closure | Kích thước | Giải thích |
|---|---|---|
| `|| 1` (không bắt gì) | **0 byte** | struct rỗng (ZST) — không tốn gì |
| `|| a + 1` (bắt `a: i32` bằng tham chiếu) | 8 | field `&i32` |
| `move || a + 1` | 4 | field `i32` (copy) |
| `|| b.len()` (bắt `&String`) | 8 | field `&String` |
| `move || b.len()` (chuyển `String`) | 24 | field `String` (ptr+cap+len) |
| `fn(i32)->i32` (con trỏ hàm) | 8 | con trỏ |

Hệ quả:
- **Mỗi closure có một kiểu riêng, không trùng kiểu nào** ("no two closures, even if identical, have the same type"). Vì vậy generics `F: Fn(...)` được **monomorphize và inline** — gọi closure thường **nhanh bằng viết trực tiếp**.
- Closure **không bắt gì** tự coerce được thành **con trỏ hàm** `fn(...)`; closure có bắt thì không.
- Closure chỉ chứa dữ liệu `Copy` (hoặc `&`) thì **tự `Copy`**: đã chạy `let cl2 = cl;` rồi dùng cả hai, kết quả `4 4`.

### 1.2 Cách closure bắt biến — theo thân closure, không theo từ khóa

Compiler chọn kiểu bắt **yếu nhất đủ dùng** cho từng biến: `&` (chỉ đọc) → `&mut` (sửa) → move (consume). `move` **ép** mọi biến bắt vào bằng cách chuyển quyền sở hữu (hoặc copy với kiểu `Copy`), **không** quyết định closure là `Fn`/`FnMut`/`FnOnce` (cái đó do thân closure).

**Disjoint capture (Edition 2021+):** closure chỉ bắt **trường** nó dùng, không bắt cả struct:
```rust
struct P { n: String, v: Vec<i32> }
let mut p = P { n: "a".into(), v: vec![] };
let r = &p.n;                          // mượn p.n
let mut push = || p.v.push(1);         // chỉ bắt p.v — KHÔNG xung đột với r
push();
println!("{} {:?}", r, p.v);           // a [1]   (đã chạy thật)
```
Trước Edition 2021, closure bắt cả `p` và đoạn này lỗi. Đây là quirk cần nhớ khi đọc code cũ.

### `move` Keyword — Force Ownership Capture

```rust
// Quan trọng khi spawn threads / async tasks
let data = vec![1, 2, 3];
let handle = std::thread::spawn(move || {
    // data moved vào closure — thread sở hữu nó
    println!("{:?}", data);
});
// data không còn dùng được ở đây
```

**Java analog:** `() -> System.out.println(data)` — Java capture by reference, nhưng yêu cầu effectively final. Rust capture by move (với `move`) hoặc by reference (mặc định).

> [!bug] Đính chính
> Java lambda **bắt theo giá trị** (copy giá trị biến — vì vậy đòi *effectively final*; nếu biến là object thì copy *reference*), không phải "capture by reference". Điểm khác thật sự: Java không có khái niệm borrow, nên không bao giờ hỏi "closure sống bao lâu so với biến"; Rust bắt buộc trả lời câu hỏi đó lúc biên dịch.

### 1.3 Pitfalls closure — lỗi thật → nguyên nhân → sửa

| Lỗi (chạy thật) | Nguyên nhân | Sửa |
|---|---|---|
| `E0382: use of moved value: c` (gọi `move || drop(s)` hai lần) | Closure là `FnOnce`: gọi lần một đã **tiêu thụ chính nó** | Chỉ gọi một lần; hoặc đừng `drop`/move biến bắt ra khỏi thân |
| `E0507: cannot move out of s, a captured variable in an Fn closure` (đưa `move || drop(s)` vào `F: Fn()`) | Thân closure di chuyển `s` ra ⇒ chỉ là `FnOnce`, bound đòi `Fn` | Đổi bound thành `FnOnce`, hoặc clone/không move trong thân |
| `E0594: cannot assign to n, as it is a captured variable in a Fn closure` | Closure sửa `n` ⇒ `FnMut`, bound đòi `Fn` | Đổi bound thành `FnMut` (và truyền `mut f`) |
| `E0596: cannot borrow inc as mutable, as it is not declared as mutable` | Gọi closure `FnMut` cần `&mut` chính closure | `let mut inc = || …` |
| `E0502: cannot borrow n as immutable because it is also borrowed as mutable` | Closure `FnMut` đang giữ `&mut n` đến lần gọi cuối | Gọi xong closure trước khi đọc `n`, hoặc dùng `Cell`/chia nhỏ |
| `E0373: closure may outlive the current function, but it borrows s` (trả `|| s.len()` từ hàm; hoặc `thread::spawn(|| …v…)`) | Closure mượn biến cục bộ nhưng sống lâu hơn hàm | `move` (xem Bài 5 §6.2), hoặc `thread::scope` |
| `E0308: if and else have incompatible types` (hai closure **có bắt biến** ở hai nhánh) — *"no two closures, even if identical, have the same type"* | Mỗi closure một kiểu | `Box<dyn Fn>` (mục 2.1) |
| `E0308: mismatched types` (`let id = |x| x; id(1); id("s");`) | Closure **không generic** — tham số suy luận **một** kiểu cố định | Dùng `fn` generic, hoặc hai closure |
| `lifetime may not live long enough` (`let f = |s: &str| -> &str { s };` rồi dùng với hai tham chiếu) | Suy luận lifetime của closure cố định một vùng | Truyền thẳng vào hàm có bound `Fn(&str) -> &str` (HRTB, xem Bài 5 §8) |

> [!note] Điều thú vị đã kiểm chứng
> Nếu **cả hai nhánh `if/else` đều là closure không bắt biến**, `fn mk(c: bool) -> impl Fn(i32) -> i32 { if c { |x| x + 1 } else { |x| x - 1 } }` **biên dịch được** (kết quả `2 0`, `size_of_val = 8`): compiler *coerce cả hai thành con trỏ hàm `fn`*. Chỉ khi có bắt biến mới lỗi `E0308`.

---

## 2. Closures Trong Function Signatures

```rust
// Nhận closure là argument
fn apply<F: Fn(i32) -> i32>(f: F, x: i32) -> i32 {
    f(x)
}

// Trả về closure — phải dùng Box<dyn Fn> hoặc impl Fn
fn make_adder(n: i32) -> impl Fn(i32) -> i32 {
    move |x| x + n  // n được capture bởi move
}

let add5 = make_adder(5);
println!("{}", add5(3)); // 8
```

**Trong Axum** — closure xuất hiện liên tục:
```rust
Router::new()
    .route("/users", get(list_users))
    .layer(from_fn(|req, next| async move {  // ← closure làm middleware
        // auth logic
        next.run(req).await
    }));
```

### 2.1 Bốn cách mang closure — chọn thế nào?

| Cách | Cú pháp | Khi dùng | Chi phí |
|---|---|---|---|
| Generic | `fn f<F: Fn(i32) -> i32>(f: F)` / `f: impl Fn(i32) -> i32` | Mặc định cho tham số | Monomorphize, **inline** — 0 overhead |
| `&dyn` | `f: &dyn Fn(i32) -> i32` | Không muốn generic lan, không sở hữu | 1 lần gọi gián tiếp, không cấp phát |
| `Box<dyn Fn>` | `Box<dyn Fn(i32) -> i32>` | **Lưu** trong struct/Vec, trả nhiều closure khác kiểu | 1 cấp phát + gọi gián tiếp |
| Con trỏ hàm | `fn(i32) -> i32` | Closure không bắt biến, FFI, bảng dispatch tĩnh | gọi gián tiếp, không cấp phát |

```rust
fn compose<A, B, C>(f: impl Fn(A) -> B, g: impl Fn(B) -> C) -> impl Fn(A) -> C { move |x| g(f(x)) }
compose(|x: i32| x + 5, |y| y * 2)(3)       // 16   (đã chạy thật)

fn boxed_adder(n: i32, neg: bool) -> Box<dyn Fn(i32) -> i32> {
    if neg { Box::new(move |x| x - n) } else { Box::new(move |x| x + n) }
}
```
PDMS: bảng **validator theo loại hồ sơ** — `HashMap<DocType, Box<dyn Fn(&Doc) -> Result<(), String> + Send + Sync>>`; `+ Send + Sync` để dùng trong state chia sẻ (xem [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6 §3.3]]).

### 2.2 Async closures (`async || {}`) — mới (1.85)

```rust
async fn run_cb<F: AsyncFn(i32) -> i32>(f: F) -> i32 { f(1).await + f(2).await }
let k = 10;
run_cb(async |x| x * k).await            // 10 + 20 = 30  (đã chạy thật trên 1.97)
```
Trước đây phải viết `|x| async move { … }` và bound `F: Fn(i32) -> Fut, Fut: Future` — rất khó khi future **mượn từ closure** (không biểu diễn được lifetime). `AsyncFn/AsyncFnMut/AsyncFnOnce` giải quyết đúng vấn đề đó. Với `from_fn` của Axum, dạng `|req, next| async move {…}` vẫn là cách thông dụng. Xem [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]].

---

## 3. Iterator Trait

```rust
pub trait Iterator {
    type Item;
    fn next(&mut self) -> Option<Self::Item>;
    // + ~70 default methods được build trên next()
}
```

**Lazy evaluation:** Iterator không làm gì cho đến khi được consumed. Đây là điểm khác biệt lớn với Java Stream.

```rust
let v = vec![1, 2, 3, 4, 5];

// KHÔNG có gì chạy ở đây — chỉ build pipeline
let pipeline = v.iter()
    .filter(|&&x| x % 2 == 0)
    .map(|&x| x * 10);

// CHỈ chạy khi collect/for/sum/etc
let result: Vec<i32> = pipeline.collect(); // [20, 40]
```

> [!bug] Đính chính ngắn
> "Điểm khác biệt lớn với Java Stream" — như đã nói ở đầu bài, Stream cũng lazy; điều khác là **kiểu tĩnh + inline** và **ownership**. Số "~70 default methods" là xấp xỉ, đừng học thuộc: `Iterator` có hàng chục method và tăng theo phiên bản.

### 3.1 Bằng chứng lazy + pull-based + short-circuit

```rust
let log = RefCell::new(Vec::new());
let it = (1..=5)
    .map(|x| { log.borrow_mut().push(format!("map{x}")); x * 2 })
    .filter(|x| { log.borrow_mut().push(format!("flt{x}")); x % 4 == 0 });
// trước khi consume: log.len() == 0                         ← chưa chạy gì
let first = it.take(1).collect::<Vec<_>>();                  // [4]
// log = ["map1","flt2","map2","flt4"]                       ← dừng ngay khi đủ 1 phần tử
```
(Đã chạy thật.) Hai điều rút ra: (1) **phần tử đi qua toàn bộ pipeline từng cái một** (map1→filter→map2→filter), không có "map hết cả mảng rồi mới filter"; (2) `take(1)` **dừng sớm**, `map3..5` không bao giờ chạy.

```mermaid
sequenceDiagram
    participant C as collect/take
    participant F as filter
    participant M as map
    participant S as 1..=5
    C->>F: next()
    F->>M: next()
    M->>S: next() → 1
    M-->>F: 2
    Note over F: 2 % 4 ≠ 0 → bỏ, hỏi tiếp
    F->>M: next()
    M->>S: next() → 2
    M-->>F: 4
    F-->>C: Some(4) ✔ (đủ take(1) → dừng)
```

### 3.2 Ba cách lặp: `iter`, `iter_mut`, `into_iter`

| Gọi | Item | Sở hữu | Dùng sau đó? |
|---|---|---|---|
| `v.iter()` / `for x in &v` | `&T` | mượn | ✅ `v` còn |
| `v.iter_mut()` / `for x in &mut v` | `&mut T` | mượn có thể sửa | ✅ (sau khi xong) |
| `v.into_iter()` / `for x in v` | `T` | **chuyển** quyền sở hữu | ❌ `v` bị move |

Lỗi thật: `for s in v { … } println!("{}", v.len());` → `E0382: borrow of moved value: v` — *consider iterating over a slice of the Vec<String>'s content to avoid moving into the for loop*. Và `for x in &v { v.push(3); }` → `E0502: cannot borrow v as mutable because it is also borrowed as immutable` — Java sẽ ném `ConcurrentModificationException` **lúc chạy**, Rust chặn **lúc biên dịch**.

---

## 4. Các Adapter Quan Trọng Nhất

```rust
let nums = vec![1, 2, 3, 4, 5, 6];

// map — transform từng element
let doubled: Vec<i32> = nums.iter().map(|&x| x * 2).collect();

// filter — giữ lại element thỏa điều kiện
let evens: Vec<&i32> = nums.iter().filter(|&&x| x % 2 == 0).collect();

// filter_map — filter + transform cùng lúc (rất phổ biến)
let parsed: Vec<i32> = vec!["1", "two", "3", "four"]
    .iter()
    .filter_map(|s| s.parse().ok()) // None cho "two", "four" → bị loại
    .collect(); // [1, 3]

// flat_map — map rồi flatten
let words = vec!["hello world", "foo bar"];
let letters: Vec<&str> = words.iter()
    .flat_map(|s| s.split_whitespace())
    .collect(); // ["hello", "world", "foo", "bar"]

// fold — reduce / accumulate
let sum = nums.iter().fold(0, |acc, &x| acc + x); // 21

// enumerate — (index, value)
for (i, val) in nums.iter().enumerate() {
    println!("{}: {}", i, val);
}

// zip — merge hai iterators
let names = vec!["Alice", "Bob"];
let scores = vec![100, 95];
let pairs: Vec<_> = names.iter().zip(scores.iter()).collect();
// [("Alice", 100), ("Bob", 95)]

// chain — nối hai iterators
let a = vec![1, 2];
let b = vec![3, 4];
let chained: Vec<_> = a.iter().chain(b.iter()).collect(); // [1,2,3,4]

// take / skip — pagination
let page: Vec<_> = nums.iter().skip(2).take(3).collect(); // [3,4,5]

// any / all — short-circuit boolean
let has_even = nums.iter().any(|&x| x % 2 == 0);   // true
let all_pos  = nums.iter().all(|&x| x > 0);         // true
```

### 4.1 Adapter nâng cao (đã chạy thật, kết quả kèm theo)

| Adapter | Ví dụ | Kết quả |
|---|---|---|
| `scan` (fold giữ trạng thái, trả từng bước) | `nums.iter().scan(0, \|acc,&x\| {*acc+=x; Some(*acc)})` | `[1,3,6,10,15,21]` |
| `take_while` / `skip_while` | `< 3` / `< 5` | `[1,2]` / `[5,6]` |
| `map_while` (dừng ở `None` đầu tiên) | `["1","x","3"]` parse | `[1]` |
| `step_by` | `(0..10).step_by(3)` | `[0,3,6,9]` |
| `rev` (cần `DoubleEndedIterator`) | `nums.iter().rev().take(2)` | `[6,5]` |
| `windows(n)` (slice, không phải iterator trait) | `windows(2).map(\|w\| w[1]-w[0])` | `[1,1,1,1,1]` |
| `chunks(n)` | `chunks(4)` tổng từng khối | `[10, 11]` |
| `chunk_by` (1.77) | `[1,1,2,2,2,3].chunk_by(\|a,b\| a==b)` → `(giá trị, độ dài)` | `[(1,2),(2,3),(3,1)]` |
| `partition` | chẵn/lẻ | `([2,4,6],[1,3,5])` |
| `unzip` | `[(1,'a'),(2,'b')]` | `([1,2],['a','b'])` |
| `flatten` | `vec![vec![1],vec![2,3]]` | `[1,2,3]` |
| `cycle` + `take` | `[1,2,3].cycle().take(7)` | `[1,2,3,1,2,3,1]` |
| `successors` | `Some(1), \|x\| x*3 (dừng ≥100)` | `[1,3,9,27,81,243]` |
| `from_fn` | bộ đếm tới 3 | `[1,2,3]` |
| `repeat_n` (1.82) | `repeat_n("ab",3).collect::<String>()` | `"ababab"` |
| `by_ref` | lấy 2 phần tử đầu rồi dùng tiếp phần còn lại | `[1,2]` rồi `[3,4,5,6]` |
| `peekable` | nhìn trước phần tử kế mà không tiêu thụ | cặp liên tiếp `(1,2),(2,3)` |
| `is_sorted` (1.82) | `[1,2,3]` / `[3,1]` | `true` / `false` |

> [!bug] Bẫy `max_by_key` / `min_by_key`
> Khi có nhiều phần tử bằng nhau: `max_by_key` trả **phần tử cuối**, `min_by_key` trả **phần tử đầu**. Đã chạy: `["a","bb","cc"].max_by_key(len) = "cc"`, `min_by_key = "a"`. Java `Collectors.maxBy` trả phần tử đầu — đừng chuyển code mà không kiểm tra thứ tự khi tie.

---

## 5. Consuming Adapters (Terminal Operations)

```rust
// collect — thành Vec, HashMap, String, etc.
let set: std::collections::HashSet<i32> = nums.iter().copied().collect();

// sum / product
let total: i32 = nums.iter().sum();

// count
let n = nums.iter().filter(|&&x| x > 3).count();

// min / max — trả về Option
let biggest = nums.iter().max(); // Some(6)

// find — trả về Option<&T>
let first_even = nums.iter().find(|&&x| x % 2 == 0); // Some(2)

// position — trả về Option<usize>
let idx = nums.iter().position(|&x| x == 3); // Some(2)
```

### 5.1 `collect` vào `Result` / `Option` — "dừng ở lỗi đầu tiên"

```rust
let r: Result<Vec<i32>, _> = "1,2,x".split(',').map(str::parse::<i32>).collect();
// Err(ParseIntError "invalid digit found in string")  — dừng tại "x"
let r: Result<Vec<i32>, ParseIntError> = "1,2,3".split(',').map(str::parse).collect();   // Ok([1,2,3])
let o: Option<Vec<i32>> = [Some(1), None].into_iter().collect();                         // None
```
Đây là cách **gom lỗi theo kiểu fail-fast** rất hợp cho validate payload (PDMS: parse cột Excel → `Result<Vec<Row>, RowError>`). Khác `partition` (giữ cả hai nhóm) ở [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4]].

`try_fold` — fold có thể dừng sớm:
```rust
(1..=4).try_fold(0i32, |a, x| a.checked_add(x))            // Some(10)
[i32::MAX, 1].iter().try_fold(0i32, |a, &x| a.checked_add(x))   // None (tràn số)
```

### 5.2 Pitfalls consumer — lỗi thật

| Lỗi | Nguyên nhân | Sửa |
|---|---|---|
| `E0382: use of moved value: it` (`it.collect()` hai lần) | Consumer **tiêu thụ** iterator (`self`) | `.clone()` iterator (nếu `Clone`), tạo lại, hoặc `by_ref()` |
| `E0283: type annotations needed` (`let s = [1,2].iter().sum();`) | `sum` trả kiểu generic `S: Sum` | `let s: i32 = …` hoặc `sum::<i32>()` |
| `E0277: a value of type Vec<i32> cannot be built from an iterator over elements of type &{integer}` | `iter()` cho `&i32` | `.copied()` / `.cloned()` / `.into_iter()` |
| `E0369: cannot calculate the remainder of &&{integer} divided by {integer}` (trong `.filter(\|x\| x % 2 == 0)` trên `iter()`) | `filter` nhận `&Item` = `&&i32` | `\|&&x\|` hoặc `\|x\| **x % 2 == 0` hoặc `copied()` trước |
| `E0277: the trait bound f64: Ord is not satisfied` (`iter().max()`, `sort()` trên `f64`) | `f64` chỉ `PartialOrd` (do NaN) | `max_by(\|a,b\| a.total_cmp(b))` → `Some(3.5)`; `sort_by(f64::total_cmp)`; `fold(f64::MIN, f64::max)` → `3.5` |
| `E0308: if and else have incompatible types` (`impl Iterator` trả `0..3` hoặc `(10..13).rev()`) | Hai kiểu iterator khác nhau | `Box<dyn Iterator<Item=u32>>` (đã chạy: `[0,1,2]`, `[12,11,10]`) |

---

## 6. Implementing Iterator cho Custom Type

```rust
struct Counter {
    count: u32,
    max: u32,
}

impl Counter {
    fn new(max: u32) -> Counter { Counter { count: 0, max } }
}

impl Iterator for Counter {
    type Item = u32;
    fn next(&mut self) -> Option<Self::Item> {
        if self.count < self.max {
            self.count += 1;
            Some(self.count)
        } else {
            None
        }
    }
}

// Miễn phí: tất cả 70+ adapter methods
let sum: u32 = Counter::new(5).zip(Counter::new(5).skip(1))
    .map(|(a, b)| a * b)
    .filter(|x| x % 3 == 0)
    .sum(); // 18
```

> [!bug] Đính chính: kết quả là **18**, không phải 6
> Bản cũ ghi `// 6`. Tính lại: `zip` ghép `(1,2),(2,3),(3,4),(4,5)` → tích `2,6,12,20` → giữ bội của 3: `6, 12` → tổng **18**. Đã chạy thật: `counter 18`. (Đây cũng là kết quả trong "The Rust Book".)

### 6.1 Ví dụ Fibonacci và `IntoIterator` cho kiểu của bạn

```rust
struct Fib { a: u64, b: u64 }
impl Iterator for Fib {
    type Item = u64;
    fn next(&mut self) -> Option<u64> { let r = self.a; self.a = self.b; self.b += r; Some(r) }
}
Fib { a: 0, b: 1 }.take(10).sum::<u64>()     // 88   (0+1+1+2+3+5+8+13+21+34)
```
Iterator **vô hạn** an toàn vì lazy — luôn cần `take`/`take_while`. Lưu ý: `self.b += r` tràn `u64` sau ~93 số → **panic ở debug**, wrap ở release (xem [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c]]); dùng `checked_add` nếu cần dãy dài.

Để `for x in &bag` / `for x in bag` hoạt động, implement **`IntoIterator` cho ba dạng** (`Bag`, `&Bag`, `&mut Bag`):
```rust
struct Bag { items: Vec<String> }
impl IntoIterator for Bag {
    type Item = String; type IntoIter = std::vec::IntoIter<String>;
    fn into_iter(self) -> Self::IntoIter { self.items.into_iter() }
}
impl<'a> IntoIterator for &'a Bag {
    type Item = &'a String; type IntoIter = std::slice::Iter<'a, String>;
    fn into_iter(self) -> Self::IntoIter { self.items.iter() }
}
// for i in &bag → "x y" (bag còn); for i in bag → "x! y!" (bag bị move)   (đã chạy thật)
```
Đây là chỗ lifetime `'a` (Bài 5) xuất hiện tự nhiên: `Item = &'a String` gắn với borrow của `Bag`.

### 6.2 Trả iterator từ hàm

```rust
fn evens(v: &[i32]) -> impl Iterator<Item = &i32> { v.iter().filter(|x| **x % 2 == 0) }  // Edition 2024: tự bắt lifetime
```
Edition 2021 cần `+ '_`. Chi tiết ở [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5 §10]] và [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

---

## 7. Pattern Thực Tế Trong Web App

```rust
// Validate và transform request payload
async fn create_users(Json(payloads): Json<Vec<CreateUserDto>>) {
    let (valid, invalid): (Vec<_>, Vec<_>) = payloads
        .into_iter()
        .partition(|dto| dto.email.contains('@'));
    
    // valid → insert to DB
    // invalid → collect errors
}

// Map DB rows → response DTOs
let users: Vec<UserResponse> = rows
    .into_iter()
    .map(UserResponse::from)
    .collect();

// Group by field
use std::collections::HashMap;
let by_role: HashMap<String, Vec<User>> = users
    .into_iter()
    .fold(HashMap::new(), |mut map, user| {
        map.entry(user.role.clone()).or_default().push(user);
        map
    });
```

### 7.1 Hai ví dụ có kết quả đã chạy

```rust
// word_count thuần iterator (bài tập gốc)
fn word_count(t: &str) -> HashMap<&str, usize> {
    t.split_whitespace().fold(HashMap::new(), |mut m, w| { *m.entry(w).or_insert(0) += 1; m })
}
// "a b a c b a" → [("a",3),("b",2),("c",1)]

fn paginate<T>(items: Vec<T>, page: usize, size: usize) -> Vec<T> {
    items.into_iter().skip(page * size).take(size).collect()
}
// paginate(1..=10, page=1, size=4) → [5,6,7,8]
```
> [!tip] `skip(n).take(m)` là O(n) với iterator tổng quát
> `skip` phải bước qua `n` phần tử; với `Vec`/slice dùng `&v[a..b]` hoặc `v.chunks(size).nth(page)` để O(1). Với DB, phân trang bằng **`LIMIT/OFFSET` hoặc keyset**, đừng kéo cả bảng rồi `skip`.

Group-by theo `BTreeMap` (giữ thứ tự khóa, kết quả ổn định để test): `{"admin": ["a","c"], "user": ["b"]}`.

---

## 8. Cheat Sheet: Java Stream → Rust Iterator

| Java Stream | Rust Iterator | Note |
|---|---|---|
| `.map(f)` | `.map(f)` | Tương đương |
| `.filter(p)` | `.filter(p)` | Tương đương |
| `.flatMap(f)` | `.flat_map(f)` | Tương đương |
| `.collect(toList())` | `.collect::<Vec<_>>()` | Type inference thường tự suy |
| `.reduce(id, f)` | `.fold(init, f)` | Tương đương |
| `.findFirst()` | `.next()` hoặc `.find(p)` | |
| `.anyMatch(p)` | `.any(p)` | |
| `.allMatch(p)` | `.all(p)` | |
| `Stream.of(a,b)` | `[a,b].into_iter()` | |
| `.sorted()` | `.sorted()` (cần Itertools) | std: `.collect` rồi `.sort()` |
| `.distinct()` | Collect vào HashSet | |
| `.limit(n)` | `.take(n)` | |
| `.skip(n)` | `.skip(n)` | |

Bổ sung:

| Java Stream | Rust | Ghi chú |
|---|---|---|
| `.peek(f)` | `.inspect(f)` | debug pipeline |
| `.mapToInt(…).sum()` | `.map(…).sum::<i32>()` | không có `IntStream` riêng — không boxing |
| `Collectors.groupingBy(f)` | `fold` + `entry().or_default().push()` (hoặc `itertools::into_group_map`, chưa kiểm chứng) | std không có `groupingBy` |
| `Collectors.partitioningBy(p)` | `.partition(p)` | |
| `.takeWhile/.dropWhile` | `.take_while/.skip_while` | |
| `.iterate(seed, f)` | `iter::successors(Some(seed), f)` | |
| `.parallel()` | *(không có trong std)* | dùng `rayon` |
| `.toList()` bất biến | `collect::<Vec<_>>()` (sở hữu, sửa được) | quyền sửa do `mut` quyết định |
| `Optional<T>` từ `findFirst` | `Option<&T>` | không NPE |

> [!bug] Đính chính hàng `.sorted()` cũ
> Trong bảng gốc `.sorted()` ghi "cần Itertools" — **`Itertools::sorted()` có** (crate `itertools`, chưa kiểm chứng phiên bản), nhưng với std: `let mut v: Vec<_> = it.collect(); v.sort();` (hoặc `sort_unstable`, nhanh hơn, không ổn định thứ tự phần tử bằng nhau).

---

## 9. Java / Go mapping

| Chủ đề | Java | Go | Rust |
|---|---|---|---|
| Lambda/closure | Bắt theo giá trị (effectively final) | Bắt biến **theo tham chiếu** (closure sửa được biến ngoài; GC giữ sống) | Bắt `&`/`&mut`/move; compiler kiểm vòng đời |
| Kiểu của closure | Interface chức năng (`Function`), có thể boxing | `func(...)` — một kiểu hàm | **Kiểu riêng mỗi closure**, generic hóa → inline |
| Pipeline | `Stream` (lazy, đối tượng trung gian) | `for range` + hàm tự viết; iterator func (1.23, `iter.Seq`) | `Iterator` lazy, **zero-cost**, gập thành vòng lặp |
| Song song | `parallelStream()` | goroutine + channel | `rayon` / `thread::scope` |
| Sửa collection khi lặp | `ConcurrentModificationException` (runtime) | Cho phép (hành vi tùy) | **Lỗi biên dịch** `E0502` |

---

## 10. Performance

Mô hình chi phí (không bịa số liệu):

- **Iterator adapter = struct lồng struct** (`Filter<Map<…>>`), `next()` được **inline** — LLVM gập cả pipeline thành một vòng lặp, thường bỏ được kiểm tra biên của chỉ số. Vì vậy `for i in 0..n { v[i] … }` thường **không nhanh hơn** pipeline iterator và còn tốn bounds-check.
- Đo thật (release, 10 triệu `u64`, đếm bội của 3 rồi nhân đôi và cộng; sandbox 2 core, **3 lần chạy, nhiễu**): vòng `for` chỉ số ≈ 12–13 ms; pipeline `filter().map().sum()` ≈ 12–24 ms (một lần chạy bị nhiễu); `collect::<Vec<_>>()` rồi `sum` ≈ 14–25 ms — tức **cùng bậc độ lớn**, còn `collect` trung gian **chậm hơn rõ** vì cấp phát và ghi bộ nhớ thừa. *Kết luận có thể dựa vào:* pipeline iterator **không** chậm hơn vòng tay; **đừng `collect` trung gian** khi chỉ cần tiêu thụ tiếp. Đừng suy ra tỷ lệ chính xác từ các con số nhiễu này — hãy đo bằng `criterion`/`divan` trên máy của bạn.
- `size_hint` giúp `collect` **reserve** đúng chỗ: `slice.iter()` cho `(6, Some(6))`; sau `filter` chỉ còn `(0, Some(6))` (cận dưới 0) nên `Vec` có thể tái cấp phát. `ExactSizeIterator::len()` có với `slice::Iter`.
- `Box<dyn Iterator>` chặn inline và thêm 1 lần gọi gián tiếp **mỗi phần tử** — chỉ dùng khi cần trộn nhiều kiểu.
- Closure có bắt `String`/`Vec` (move) làm kích thước closure lớn; truyền theo `&` hoặc bắt tham chiếu nếu chỉ đọc.

---

## 11. Modern Rust note

| Cũ | Mới | Từ |
|---|---|---|
| Closure bắt cả struct | Bắt riêng từng trường (disjoint capture) | Edition 2021 |
| `\|x\| async move {…}` + `F: Fn(X) -> Fut` | `async \|x\| {…}` + `AsyncFn(X) -> R` | 1.85 |
| `iter().cloned().rev()...` thủ công, `.step_by` | giữ nguyên | — |
| `crate itertools` cho `chunk_by`/`is_sorted` | std `chunk_by` (1.77), `is_sorted` (1.82) | 1.77 / 1.82 |
| `std::iter::repeat("ab").take(3)` | `std::iter::repeat_n("ab", 3)` | 1.82 |
| Thủ công `Waker` rỗng để test future | `Waker::noop()` | 1.85 |
| `impl Iterator<…> + '_` | tự bắt lifetime | Edition 2024 |

---

## 12. Bài tập

### Tầng 1 — Nhớ
1. Phân biệt `Fn`, `FnMut`, `FnOnce`; quan hệ bao hàm giữa chúng?
2. `iter()`, `iter_mut()`, `into_iter()` trả `Item` gì?
3. Kể tên 3 adapter **không** cấp phát và 2 consumer có thể **dừng sớm**.

### Tầng 2 — Hiểu
4. Vì sao `move || drop(s)` đưa vào `F: Fn()` báo `E0507` chứ không phải lỗi "không phải Fn"? Sửa bằng cách nào?
5. Giải thích vì sao `|| 1` có kích thước 0 còn `move || b.len()` (b: String) có 24.
6. Vì sao `for x in &v { v.push(3) }` bị từ chối ở Rust còn Java chỉ lỗi lúc chạy? Hai bên giải quyết ra sao?
7. Vì sao bản cũ của ví dụ `Counter` ghi kết quả 6 là sai? Tính lại bằng tay.

### Tầng 3 — Áp dụng
8. *(bài tập gốc)* Viết `fn word_count(text: &str) -> HashMap<&str, usize>` dùng thuần iterator pipeline (không dùng vòng lặp).
9. *(bài tập gốc)* Implement `Iterator` cho struct `Fibonacci` trả về dãy Fibonacci. Dùng `.take(10).sum::<u64>()` để test.
10. *(bài tập gốc)* Viết `fn paginate<T>(items: Vec<T>, page: usize, size: usize) -> Vec<T>` dùng `.skip().take()`. Sau đó viết bản O(1) cho `&[T]`.
11. Parse `"1,2,x"` thành `Result<Vec<i32>, _>`; sau đó viết bản **gom tất cả lỗi** (không dừng ở lỗi đầu) bằng `partition`.
12. Viết `fn compose_all(fs: Vec<Box<dyn Fn(i32) -> i32>>) -> impl Fn(i32) -> i32` bằng `fold`.
13. Viết `struct Matrix` và `impl IntoIterator for &Matrix` duyệt từng hàng (`Item = &[f64]`) bằng `chunks`.

<details>
<summary>Gợi ý đáp án</summary>

1. `Fn` (đọc, gọi nhiều lần) ⊂ `FnMut` (sửa) ⊂ `FnOnce` (gọi một lần). Mọi `Fn` cũng là `FnMut` và `FnOnce`.
2. `&T`, `&mut T`, `T`.
3. Không cấp phát: `map`, `filter`, `take`, `zip`, `chain`, `enumerate`…; dừng sớm: `any`, `all`, `find`, `position`, `take`+`collect`, `try_fold`.
4. Thân closure *di chuyển* `s` ra nên closure chỉ là `FnOnce`; bound đòi `Fn` nên compiler báo "cannot move out of captured variable in an Fn closure". Sửa: bound `FnOnce`, hoặc không move trong thân (`s.clone()`).
5. Không bắt gì ⇒ struct rỗng (ZST). `move` bắt `String` ⇒ có field `String` (ptr, cap, len = 24).
6. Rust: borrow checker — `&v` còn sống trong cả vòng `for` ⇒ không được `&mut v`. Java: kiểm tra `modCount` lúc chạy.
7. Cặp `(1,2),(2,3),(3,4),(4,5)` → `2,6,12,20` → bội của 3: `6+12 = 18`.
8. `t.split_whitespace().fold(HashMap::new(), |mut m, w| { *m.entry(w).or_insert(0) += 1; m })`.
9. Xem mục 6.1 — `take(10).sum::<u64>() = 88`.
10. `&items[page*size..min((page+1)*size, items.len())]` — chú ý chặn tràn chỉ số.
11. `let (oks, errs): (Vec<_>, Vec<_>) = s.split(',').map(str::parse::<i32>).partition(Result::is_ok);` rồi `unwrap`/`unwrap_err` từng nhóm.
12. `fs.into_iter().fold(Box::new(|x| x) as Box<dyn Fn(i32)->i32>, |acc, f| Box::new(move |x| f(acc(x))))`.
13. `impl<'a> IntoIterator for &'a Matrix { type Item = &'a [f64]; type IntoIter = std::slice::Chunks<'a, f64>; fn into_iter(self) -> Self::IntoIter { self.data.chunks(self.cols) } }`.
</details>

### Tự kiểm tra
- [ ] Giải thích closure là struct + `Fn*` và vì sao mỗi closure một kiểu.
- [ ] Phân biệt được `E0382`, `E0507`, `E0594`, `E0596`, `E0373` khi làm việc với closure.
- [ ] Mô tả được vì sao iterator lazy, pull-based và dừng sớm; chọn đúng `iter/iter_mut/into_iter`.
- [ ] Biết `collect` vào `Result/Option` và `try_fold`; xử lý `f64` bằng `total_cmp`.
- [ ] Biết vì sao không `collect` trung gian và khi nào dùng `Box<dyn Iterator>`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6: Generics]] — Fn traits là generic bounds
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: Smart Pointers & Error Design]]
- [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5: Lifetimes]] — `move`, `'static`, `thread::scope`, HRTB · [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b]] — collection bên dưới iterator
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async]] — async closure, `Stream` · [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
