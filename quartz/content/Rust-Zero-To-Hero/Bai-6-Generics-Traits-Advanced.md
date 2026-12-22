---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
tags: [rust, generics, traits, trait-objects, dyn-compat, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-3-Struct-Enum-Trait, Bai-3c-Standard-Traits-Conversions, Bai-5-Lifetimes]
---

# Bài 6: Generics, Trait Bounds & Trait Objects — Polymorphism Kiểu Rust

> [!info] Version badge
> Mọi ví dụ trong bài **chạy thật trên Rust 1.97.0, Edition 2024**, kèm thông báo lỗi thật. Các tính năng liên quan và mốc ổn định: `impl Trait` ở vị trí tham số/trả về (1.26), const generics cơ bản (1.51), `async fn` trong trait (1.75), **trait upcasting** `&dyn Sub → &dyn Super` (1.86 — đã chạy thật, mục 6.3), `impl Trait` tự bắt lifetime (Edition 2024, xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]]). Thuật ngữ **"object safety" nay được compiler gọi là "dyn compatible"** (thông báo `E0038: the trait is not dyn compatible`).

> [!abstract] Mục tiêu học
> 1. Viết hàm/struct generic với bound đúng; biết **monomorphization** làm gì với binary và tốc độ.
> 2. Chọn đúng giữa **generics (static dispatch)** và **`dyn Trait` (dynamic dispatch)** dựa trên tiêu chí cụ thể, không theo cảm tính.
> 3. Biết một trait **dyn compatible** khi nào, và cách "mở cửa" bằng `where Self: Sized`.
> 4. Dùng **associated type vs generic parameter**, **blanket impl**, **supertrait**, **const generics**, **`PhantomData`** (typed ID).
> 5. Đọc được `E0369`, `E0277`, `E0308`, `E0038`, `E0782`, `E0191`, `E0599`, `E0119`, `E0117`, `E0283/E0284`.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait|Bài 3]], [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (orphan rule, `From`), [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]] (lifetime trong bound).

Chào Chuyên gia Java. Bài này giải quyết câu hỏi: "Nếu Rust không có inheritance, làm sao tôi viết code tổng quát và polymorphic?" Câu trả lời là **Generics + Traits** — và thực ra mạnh hơn Java Generics nhiều.

---

## 0. Bức tranh lớn

```mermaid
flowchart TD
    Q["Cần code đa hình (polymorphic)?"] --> K{"Kiểu cụ thể biết<br/>lúc biên dịch?"}
    K -- "Có (một kiểu/lần gọi)" --> G["Generics / impl Trait<br/>static dispatch<br/>→ monomorphization"]
    K -- "Không (trộn nhiều kiểu,<br/>chọn lúc runtime)" --> D["dyn Trait<br/>dynamic dispatch<br/>→ vtable"]
    G --> G1["+ inline được, nhanh nhất<br/>− binary phình, compile lâu"]
    D --> D1["+ Vec&lt;Box&lt;dyn T&gt;&gt;, plugin, binary nhỏ<br/>− gọi gián tiếp, trait phải dyn-compatible"]
```

Hai điều cần nhớ ngay: (1) Java **chỉ có** dynamic dispatch (interface) và type erasure; Rust cho **bạn chọn** từng chỗ. (2) Trait là **hợp đồng hành vi**, không phải cây kế thừa: không có "is-a", chỉ có "can-do".

---

## 1. Generics Cơ Bản

### Java
```java
public <T extends Comparable<T>> T max(T a, T b) {
    return a.compareTo(b) >= 0 ? a : b;
}
```

### Rust
```rust
fn max<T: PartialOrd>(a: T, b: T) -> T {
    if a >= b { a } else { b }
}
```

**Điểm khác biệt quan trọng: Monomorphization**

Java Generics dùng **type erasure** — runtime chỉ thấy `Object`. Rust dùng **monomorphization** — compiler tạo ra một phiên bản riêng cho mỗi type cụ thể:

```rust
max(1i32, 2i32)    // → compiler tạo max_i32()
max(1.0f64, 2.0f64) // → compiler tạo max_f64()
```

**Kết quả:** Zero runtime overhead cho generics (zero-cost abstraction). Nhưng binary size lớn hơn nếu dùng nhiều type.

(Đã chạy thật: `max(1,2)=2`, `max(1.5,0.5)=1.5`, `max("a","b")="b"` — ba bản sao khác nhau được sinh ra.)

### 1.1 Mô hình bên trong monomorphization

```mermaid
flowchart LR
    S["fn max&lt;T: PartialOrd&gt;"] --> M1["max::&lt;i32&gt;"]
    S --> M2["max::&lt;f64&gt;"]
    S --> M3["max::&lt;&amp;str&gt;"]
    M1 --> O["Mỗi bản được tối ưu riêng:<br/>inline, vector hóa, bỏ nhánh"]
    M2 --> O
    M3 --> O
```

| Khía cạnh | Java (erasure) | Rust (monomorphization) |
|---|---|---|
| Kiểu primitive trong generic | Phải **boxing** (`Integer`) | Dùng thẳng `i32`, không boxing |
| Kiểm tra bound | Lúc biên dịch, runtime chỉ `Object` | Lúc biên dịch, **mỗi bản** là code thật |
| Chi phí | Cast + boxing + GC | Binary lớn hơn, compile lâu hơn |
| Lỗi do thiếu bound | Lỗi lúc dùng/`ClassCast` | Lỗi **ngay chỗ định nghĩa** (xem 1.2) |

> [!tip] Điểm khác lớn với C++ templates
> Rust kiểm tra thân hàm generic **dựa trên bound đã khai báo**, không phải sau khi thay kiểu. Nghĩa là nếu thân hàm dùng phép toán mà bound không hứa, lỗi báo **ngay tại định nghĩa**, không phải một đống lỗi sâu bên trong template khi ai đó gọi.

### 1.2 Pitfall đầu tiên: quên bound

```rust
fn max<T>(a: T, b: T) -> T { if a >= b { a } else { b } }
```
> `error[E0369]: binary operation >= cannot be applied to type T` — *help: consider restricting type parameter `T` with trait `PartialOrd`*.

```rust
fn show<T>(t: T) -> String { format!("{}", t) }
```
> `error[E0277]: T doesn't implement std::fmt::Display` — *help: consider restricting type parameter `T` with trait `Display`*.

Cách sửa: thêm bound `T: PartialOrd` / `T: Display`. Compiler gợi ý đúng.

---

## 2. Trait Bounds — Bộ lọc Type

```rust
use std::fmt::Display;

// Cách 1: inline bounds
fn print_largest<T: PartialOrd + Display>(list: &[T]) {
    let mut largest = &list[0];
    for item in list {
        if item > largest { largest = item; }
    }
    println!("Largest: {}", largest);
}

// Cách 2: where clause — khi bounds phức tạp
fn complex_function<T, U>(t: &T, u: &U)
where
    T: Display + Clone,
    U: Clone + Debug,
{ ... }
```

**`impl Trait` syntax — shorthand phổ biến trong web code:**
```rust
// Thay vì generic parameter, dùng impl Trait trực tiếp
fn make_greeting(name: impl Display) -> String {
    format!("Hello, {}!", name)
}

// Trong return position — "trả về một type nào đó implement Iterator"
fn evens_under_100() -> impl Iterator<Item = u32> {
    (0..100).filter(|x| x % 2 == 0)
}
```

### 2.1 Ba cách viết bound — tương đương hay không?

| Cú pháp | Khi dùng | Ghi chú |
|---|---|---|
| `fn f<T: A + B>(x: T)` | Bound ngắn | Cho phép **tái dùng `T`** ở nhiều chỗ |
| `fn f<T>(x: T) where T: A + B` | Bound dài/phức tạp, bound trên kiểu liên kết (`C::Item: Debug`) | Mạnh hơn: viết được bound mà inline không viết được |
| `fn f(x: impl A + B)` | Tham số dùng một lần | Không đặt tên kiểu → **không dùng turbofish** `f::<T>` được |

`impl Trait` ở **tham số** chỉ là đường tắt cho generic. Ở **trả về** nó có nghĩa khác: "tôi trả về *một* kiểu cụ thể nhất định (người gọi không biết tên)" — **vẫn là static dispatch**, không phải `dyn`.

```rust
fn adder(n: i32) -> impl Fn(i32) -> i32 { move |x| x + n }            // 1 kiểu closure — static
fn boxed_adder(n: i32, neg: bool) -> Box<dyn Fn(i32) -> i32> {         // nhiều kiểu closure — phải dyn
    if neg { Box::new(move |x| x - n) } else { Box::new(move |x| x + n) }
}
```
(Đã chạy: `adder(2)(3)=5`, `boxed_adder(2,true)(10)=8`, `boxed_adder(2,false)(10)=12`.)

> [!bug] Pitfall: `impl Trait` trả về chỉ được **một** kiểu cụ thể
> ```rust
> fn f(c: bool) -> impl S { if c { A } else { B } }   // A và B là hai struct khác nhau cùng impl S
> ```
> `error[E0308]: if and else have incompatible types` — *help: you could change the return type to be a boxed trait object*; *if you change the return type to expect trait objects, box the returned expressions*.
> Sửa: `-> Box<dyn S>` và `Box::new(A)` / `Box::new(B)` (mục 3), hoặc dùng `enum` hai biến thể (không cấp phát heap).

### 2.2 Blanket impl — implement trait cho *mọi* kiểu thỏa bound

```rust
trait Describe { fn describe(&self) -> String; }
impl<T: std::fmt::Debug> Describe for T {
    fn describe(&self) -> String { format!("<<{:?}>>", self) }
}
// 5.describe() → "<<5>>", "x".describe() → "<<\"x\">>"   (đã chạy thật)
```

Đây là cơ chế đằng sau `impl<T: Display> ToString for T` và `impl<T, U: From<T>> Into<U> for T` trong std. Cái giá: **coherence** — bạn không được viết thêm impl chồng lên:

```rust
impl<T: Debug> D for T { … }
impl D for i32 { … }          // i32: Debug nên đụng blanket
```
> `error[E0119]: conflicting implementations of trait D for type i32`. Rust chưa có "specialization" ổn định để chồng impl; hãy thiết kế để các impl **không giao nhau**.

---

## 3. Trait Objects — Dynamic Dispatch (`dyn Trait`)

Đây là điểm khác biệt quan trọng nhất so với Java.

### Generics = Static Dispatch (compile time)
```rust
fn notify(item: &impl Summary) {      // compiler biết type tại compile time
    println!("{}", item.summarize()); // gọi hàm trực tiếp, no overhead
}
```

### `dyn Trait` = Dynamic Dispatch (runtime, như Java Interface)
```rust
fn notify(item: &dyn Summary) {       // type unknown at compile time
    println!("{}", item.summarize()); // vtable lookup — slight overhead
}

// Thường gặp với Box để store trên heap
fn make_formatter() -> Box<dyn Formatter> {
    if some_condition { Box::new(JsonFormatter) }
    else { Box::new(XmlFormatter) }
}
```

### Khi nào dùng cái nào?

| | `impl Trait` / Generics | `dyn Trait` |
|---|---|---|
| Type biết lúc | Compile time | Runtime |
| Performance | Tốt hơn (direct call) | Chậm hơn chút (vtable) |
| Binary size | Lớn hơn (monomorphized) | Nhỏ hơn |
| Heterogeneous collection | ❌ Không thể | ✅ `Vec<Box<dyn Trait>>` |
| Return từ if/else | ❌ | ✅ |

**Java analog:** Java Interface luôn là dynamic dispatch. Rust cho bạn chọn.

### 3.1 Bên trong: con trỏ béo (fat pointer) và vtable

```mermaid
flowchart LR
    subgraph "&dyn Summary  (16 byte)"
        P["data ptr →"] 
        V["vtable ptr →"]
    end
    P --> OBJ["Tweet { … }<br/>(dữ liệu thật)"]
    V --> VT["vtable của (Tweet, Summary):<br/>drop_in_place<br/>size, align<br/>summarize()"]
```

Đã đo thật trên 64-bit: `size_of::<&i32>() = 8`, **`size_of::<&dyn Display>() = 16`**, `size_of::<Box<dyn Display>>() = 16`, `size_of::<Box<i32>>() = 8`. Tức `&dyn`/`Box<dyn>` là **hai con trỏ**: con trỏ dữ liệu + con trỏ vtable. Gọi method = đọc vtable rồi **gọi gián tiếp** (không inline được qua ranh giới `dyn`).

Khác Java: object Java mang **header chứa con trỏ class** *trong từng object*; Rust để vtable pointer **ở con trỏ**, nên bản thân dữ liệu (`Tweet`) **không tốn byte header nào** — đổi lại con trỏ to gấp đôi.

### 3.2 Ví dụ gom nhiều kiểu: `Vec<Box<dyn Trait>>`
```rust
let items: Vec<Box<dyn Summary>> = vec![Box::new(Tweet("a".into())), Box::new(Article("b".into()))];
// ["tweet:a", "article:b"]
```
Đây là thứ generics **không** làm được: một `Vec<T>` chỉ chứa một `T`.

### 3.3 Pitfalls với `dyn`

| Lỗi (thật) | Nguyên nhân | Sửa |
|---|---|---|
| `E0782: expected a type, found a trait` (`fn f(_: &S)`) | Edition 2021+ **bắt buộc** viết `dyn` | `&dyn S`, hoặc `impl S`/generic |
| `E0277: the size for values of type (dyn S + 'static) cannot be known` (`Vec<dyn S>`) | `dyn Trait` là **unsized** | `Vec<Box<dyn S>>` / `Vec<Arc<dyn S>>` |
| `E0191: the value of the associated type Item in Iterator must be specified` (`Box<dyn Iterator>`) | `dyn` cần chỉ rõ associated type | `Box<dyn Iterator<Item = u32>>` |
| `E0277: dyn S cannot be sent between threads safely` (đưa `Box<dyn S>` vào `thread::spawn`) | `dyn S` **không tự `Send`** | `Box<dyn S + Send>` hoặc khai báo supertrait `trait S: Send + Sync` |

> [!note] `+ Send + Sync` cho trait object trong web app
> Trong Axum/Tokio, state chia sẻ thường là `Arc<dyn Repo>` với `trait Repo: Send + Sync`. Đã chạy thật: `Arc<dyn SyncRepo>` clone sang thread khác và gọi `count()`.

---

## 4. Object Safety (nay: *dyn compatibility*) — Tại Sao Không Phải Trait Nào Cũng Làm `dyn` Được

```rust
// Object-SAFE — có thể dùng dyn
trait Summary {
    fn summarize(&self) -> String;
}

// NOT object-safe — không thể dùng dyn
trait Clone {
    fn clone(&self) -> Self; // Self trong return type → size unknown at runtime
}
```

**Rule của thumb:** Nếu method có `Self` trong signature (không phải `&self`), trait đó không object-safe.

> [!bug] Đính chính (mức chính xác)
> "Có `Self` trong signature thì không object-safe" là **quy tắc ngón tay cái đúng một nửa**. Quy tắc đầy đủ — trait **dyn compatible** khi **mọi method** (không bị loại trừ) thỏa:
> 1. Có receiver (`&self`, `&mut self`, `self: Box<Self>`, `Rc<Self>`, `Arc<Self>`, `Pin<…>`…) — không phải "hàm liên kết" không receiver;
> 2. **Không có tham số kiểu generic** (`fn g<U>(&self, u: U)`) — vì không thể có vtable cho vô hạn bản;
> 3. **Không trả/nhận `Self` theo giá trị** (`fn dup(&self) -> Self`);
> 4. Không phải `async fn` / không trả `impl Trait` (RPITIT) — vì kiểu trả về không biết kích cỡ;
> 5. Trait **không** có supertrait `Sized` và không có hằng số liên kết (associated const).
>
> Ngoại lệ then chốt: method vi phạm có thể **bị loại khỏi vtable** bằng `where Self: Sized`, khiến trait *vẫn* dyn compatible.

Thông báo lỗi thật (đã chạy):

| Trait | Lỗi |
|---|---|
| `trait T { fn dup(&self) -> Self; }` + `&dyn T` | `E0038: the trait T is not dyn compatible` — *consider moving dup to another trait* |
| `trait T { fn g<U>(&self, u: U); }` | `E0038` (method generic) |
| `trait R { async fn get(&self) -> i32; }` + `Box<dyn R>` | `E0038` (**async fn trong trait không dyn-compatible**) |

### 4.1 Mở cửa bằng `where Self: Sized`

```rust
trait Shape {
    fn area(&self) -> f64;
    fn scaled(&self, k: f64) -> Self where Self: Sized;   // bị loại khỏi vtable
    fn name(&self) -> String { "shape".into() }            // default method vẫn dùng được qua dyn
}
struct Sq(f64);
impl Shape for Sq { fn area(&self) -> f64 { self.0 * self.0 } fn scaled(&self, k: f64) -> Sq { Sq(self.0 * k) } }

let shapes: Vec<Box<dyn Shape>> = vec![Box::new(Sq(2.0))];
// shapes[0].area() = 4, .name() = "shape"; Sq(2.0).scaled(2.0).area() = 16   (đã chạy thật)
```
`scaled` chỉ gọi được trên kiểu **cụ thể** (`Sq`), không gọi được qua `dyn Shape` — đánh đổi hợp lý. Đây là lý do `Iterator` dùng được dưới dạng `dyn Iterator` dù có hàng chục method generic (`map`, `filter`…): chúng đều có `where Self: Sized`.

### 4.2 Hệ quả cho code web bất đồng bộ

`async fn` trong trait (1.75) rất tiện cho generics (`R: Repo`) nhưng **không** dùng được làm `dyn Repo`. Hai hướng thực tế: (a) giữ **generic** (`Service<R: Repo>`), hoặc (b) trả `Pin<Box<dyn Future + Send>>` thủ công/ dùng crate như `async-trait` (chưa kiểm chứng phiên bản — xem [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]]).

---

## 5. Pattern Thực Tế: `Box<dyn Error>`

Đây là pattern bạn sẽ thấy **mọi nơi** trong web app code:

```rust
use std::error::Error;

// Thay vì khai báo cụ thể error type, dùng Box<dyn Error>
async fn run() -> Result<(), Box<dyn Error>> {
    let config = load_config()?;   // có thể fail với IoError
    let pool = connect_db(&config).await?; // có thể fail với DbError
    start_server(pool).await?;     // có thể fail với ServerError
    Ok(())
}
```

**Tại sao `Box`?** Vì `dyn Error` là unsized (compiler không biết size), phải wrap trong `Box` để để trên heap với known pointer size.

### 5.1 Thêm `Send + Sync` khi đi qua task/thread

```rust
fn run(s: &str) -> Result<i32, Box<dyn std::error::Error + Send + Sync>> {
    let n: i32 = s.parse()?;                // ParseIntError → Box nhờ `From`
    if n < 0 { return Err("âm".into()); }  // &str → Box<dyn Error + Send + Sync>
    Ok(n)
}
// run("5")=Ok(5); run("-1")=Err("âm"); run("x")=Err("invalid digit found in string")   (đã chạy thật)
```

`Box<dyn Error>` (không `Send + Sync`) **không** đi qua `tokio::spawn` được vì future không `Send`. Với lỗi miền (domain) có cấu trúc, ưu tiên `enum` + `thiserror`-style (xem [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]], [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]); `Box<dyn Error>` hợp cho `main`/script/lớp trên cùng.

---

## 6. Newtype Pattern — Wrapper Type

Pattern quan trọng trong Rust web apps để add behavior cho external types:

```rust
// Không thể implement trait cho type ngoài crate của mình
// impl Display for Vec<String> { ... } // LỖI: orphan rule

// Solution: Newtype
struct Wrapper(Vec<String>);

impl std::fmt::Display for Wrapper {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "[{}]", self.0.join(", "))
    }
}
```

**Trong Axum:** Newtype pattern dùng để create custom extractors:
```rust
struct UserId(i64); // wrap primitive để add semantic meaning + validation
```

Lỗi thật khi vi phạm orphan rule: `E0117: only traits defined in the current crate can be implemented for types defined outside of the crate` — *define and implement a trait or new type instead*. (Đã chạy: `Wrapper(vec!["a","b"])` in ra `[a, b]`.)

### 6.1 Nâng cấp: typed ID với `PhantomData` — chặn nhầm ID lúc biên dịch

```rust
use std::marker::PhantomData;

struct Id<T> { raw: i64, _m: PhantomData<fn() -> T> }
impl<T> Id<T> { fn new(raw: i64) -> Self { Id { raw, _m: PhantomData } } }
impl<T> Clone for Id<T> { fn clone(&self) -> Self { Id::new(self.raw) } }
impl<T> Copy for Id<T> {}          // viết tay: derive sẽ đòi T: Copy (xem 8.3)

struct Doc; struct User;
fn load_doc(id: Id<Doc>) -> i64 { id.raw }
// load_doc(Id::<Doc>::new(7)) OK; load_doc(Id::<User>::new(7)) → lỗi biên dịch (E0308)
```
`PhantomData<fn() -> T>` là dạng "marker" **không** ép `T: Send/Sync` và không sở hữu `T`. PDMS: `Id<Document>`, `Id<Folder>`, `Id<Branch>` khác kiểu → không thể truyền nhầm `folder_id` vào `find_document`, **chi phí runtime bằng 0** (cùng kích thước `i64`). Java phải dùng class wrapper (có chi phí cấp phát) hoặc tin vào kỷ luật.

> [!bug] Vì sao viết tay `Clone`/`Copy`
> `#[derive(Clone)]` trên `Id<T>` sinh `impl<T: Clone> Clone for Id<T>` → `Id<Doc>` chỉ `Clone` nếu `Doc: Clone` — thường **không mong muốn**. Viết tay impl không ràng buộc `T`. Chi tiết: mục 8.3.

---

## 7. Associated Types vs Generic Parameters

```rust
// Associated type — một implementation chỉ có một Output
trait Iterator {
    type Item;  // associated type
    fn next(&mut self) -> Option<Self::Item>;
}

// Dùng: không cần specify type mỗi lần
fn sum_iter(iter: impl Iterator<Item = i32>) -> i32 { ... }

// Generic parameter — có thể implement nhiều lần với các types khác nhau
trait From<T> {
    fn from(value: T) -> Self;
}
// i32 có thể From<u8>, From<i8>, From<u16>, ...
```

### 7.1 Quy tắc chọn

| Câu hỏi | Chọn |
|---|---|
| Với **một** `Self`, kiểu liên quan là **duy nhất** (do `Self` quyết định)? | **Associated type** (`Iterator::Item`, `Deref::Target`) |
| Một `Self` có thể implement trait cho **nhiều** kiểu khác nhau? | **Generic parameter** (`From<T>`, `Add<Rhs>`) |

Ví dụ chạy thật:
```rust
trait Container { type Item; fn first(&self) -> Option<&Self::Item>; }
impl<T> Container for Vec<T> { type Item = T; fn first(&self) -> Option<&T> { self.get(0) } }
fn show_first<C: Container>(c: &C) -> String where C::Item: Debug { format!("{:?}", c.first()) }
// show_first(&vec![1,2]) = "Some(1)"; show_first(&Vec::<String>::new()) = "None"

struct Meters(f64);
impl From<f64> for Meters { … } impl From<i32> for Meters { … }      // cùng Self, hai T khác nhau
let a: Meters = 3.5.into(); let b: Meters = 2.into();               // a.0=3.5, b.0=2
```
Associated type giúp **suy luận kiểu** và giữ chữ ký ngắn (`C: Container` thay vì `C: Container<Item = X>` ở mọi nơi). Java mô phỏng bằng generic của interface — nhưng không có ràng buộc "mỗi `Self` đúng một `Item`".

### 7.2 Pitfall: không suy luận được kiểu

```rust
let v = "1 2".split(' ').map(|x| x.len()).collect();      // thiếu kiểu đích
```
> `error[E0283]: type annotations needed` — *the type must implement FromIterator<usize>*; *help: consider giving v an explicit type*. Sửa: `let v: Vec<_> = …` hoặc `.collect::<Vec<_>>()`.

```rust
let x = "5".parse().unwrap();
```
> `error[E0284]: type annotations needed` — *cannot satisfy <_ as FromStr>::Err == _*. Sửa: `let x: i32 = …` hoặc `.parse::<i32>()`.

---

## 8. Mở rộng: supertrait, const generics, trait bound trên `impl`

### 8.1 Supertrait và upcasting

```rust
trait Named { fn name(&self) -> String; }
trait Animal: Named { fn legs(&self) -> u32; }     // Animal yêu cầu Named

fn as_named(a: &dyn Animal) -> &dyn Named { a }    // trait upcasting — ổn định từ 1.86 (đã chạy thật)
// as_named(&Dog).name() = "rex"
```
Trước 1.86 phải thêm method `as_named(&self) -> &dyn Named` thủ công. Supertrait mô hình **"kế thừa hành vi"** (không phải kế thừa dữ liệu) — gần với `interface A extends B` trong Java.

### 8.2 Const generics — "kích thước" là một tham số kiểu

```rust
fn sum_arr<const N: usize>(a: [i32; N]) -> i32 { a.iter().sum() }
struct Buf<const N: usize> { data: [u8; N] }
impl<const N: usize> Buf<N> { fn cap(&self) -> usize { N } }
// sum_arr([1,2,3]) = 6; sum_arr([1;5]) = 5; Buf::<8>.cap() = 8   (đã chạy thật)
```
Lỗi khi sai kích thước: `f([1, 2])` cho `fn f(_: [i32; 3])` → `E0308: mismatched types` (expected an array with a size of 3, found one with a size of 2). Ứng dụng: buffer cố định không cấp phát heap, ma trận, header giao thức.

### 8.3 Pitfall: `derive` trên generic thêm bound không mong muốn

```rust
struct W<T>(T);
impl<T: Clone> W<T> { fn dup(&self) -> T { self.0.clone() } }
struct N;                         // N KHÔNG Clone
W(N).dup();
```
> `error[E0599]: the method dup exists for struct W<N>, but its trait bounds were not satisfied` — *consider annotating N with #[derive(Clone)]*.

Method trong `impl<T: Bound>` **chỉ tồn tại** khi `T` thỏa bound — rất hữu ích để cung cấp API có điều kiện (như `Vec<T>::sort` chỉ khi `T: Ord`), nhưng thông báo lỗi có thể gây bối rối.

### 8.4 Pitfall: sai số tham số generic

`fn f(_: S<i32, i32>)` với `struct S<T>(T)` → `E0107: struct takes 1 generic argument but 2 generic arguments were supplied`.

### 8.5 `dyn Any` — downcast có kiểm tra (đối trọng của dyn)

```rust
use std::any::Any;
let v: Vec<Box<dyn Any>> = vec![Box::new(5i32), Box::new("s")];
v[0].downcast_ref::<i32>()   // Some(5)
v[1].downcast_ref::<i32>()   // None
```
Dùng khi **thật sự** phải thu hồi kiểu cụ thể (event bus, plugin). Phần lớn nhu cầu nên giải bằng trait + generics trước. `std::any::type_name::<Vec<i32>>()` = `"alloc::vec::Vec<i32>"` — tiện debug, **không** dùng làm định danh ổn định (định dạng không bảo đảm).

---

## 9. PDMS: Service generic hay `dyn`?

Hai cách dựng tầng service/repository — cùng một trait:

```rust
trait DocRepo { fn find(&self, id: u32) -> Option<String>; fn save(&mut self, id: u32, v: String); }

// (A) GENERIC — repo là tham số kiểu
struct Service<R: DocRepo> { repo: R }
impl<R: DocRepo> Service<R> {
    fn rename(&mut self, id: u32, n: &str) -> Result<(), String> {
        let _ = self.repo.find(id).ok_or("not found")?;
        self.repo.save(id, n.into()); Ok(())
    }
}
// (B) DYN — repo chọn lúc chạy, chia sẻ qua Arc
trait SyncRepo: Send + Sync { fn count(&self) -> usize; }
let r: Arc<dyn SyncRepo> = Arc::new(Fixed(3));
```
Chạy thật: `rename(1,"x")` trên repo rỗng → `Err("not found")`; sau `save(1,"old")` → `Ok(())`, `find(1) = Some("new")`.

| Tiêu chí | (A) Generic `Service<R>` | (B) `Arc<dyn Repo>` |
|---|---|---|
| Mock khi test | Truyền `MemRepo` — không cần heap/vtable | Truyền `Arc::new(MemRepo)` |
| Chọn impl lúc runtime (config: Postgres/Oracle) | ❌ cần enum hoặc `dyn` | ✅ |
| `async fn` trong trait | ✅ | ❌ (không dyn-compatible) |
| Chữ ký "lan" ra mọi nơi (`Handler<R>`, `AppState<R>`) | Có — **generic lan truyền** | Không |
| Chi phí gọi | Inline được | 1 lần gọi gián tiếp ≈ nhỏ so với I/O DB |

> [!tip] Khuyến nghị thực dụng cho PDMS
> Ranh giới **I/O** (repo → DB) vốn tốn micro-/mili-giây, nên chi phí vtable (một lần gọi gián tiếp) **không đáng kể**; lợi ích `Arc<dyn Repo>` (State không phải generic, chọn backend lúc chạy) thường thắng — **miễn là dùng API đồng bộ hoặc đã có cách bọc future** (mục 4.2). Đường tính toán nóng (so sánh, hash, parse) ưu tiên generics.

---

## 10. Trong Web App — Các Trait Quan Trọng Nhất

```rust
// Axum: Handler trait — bất kỳ async function nào đúng signature
// Axum: IntoResponse — bất kỳ type nào có thể là HTTP response
// Axum: FromRequest / FromRequestParts — custom extractors
// Serde: Serialize / Deserialize — JSON in/out
// SQLx: FromRow — DB row → struct
// Tower: Service / Layer — middleware
```

Tất cả những cái này đều là Trait — hiểu Generics + Trait Objects = unlock toàn bộ framework ecosystem.

---

## 11. Java / Go mapping

| Khái niệm | Java | Go | Rust |
|---|---|---|---|
| Generics | Type erasure; boxing primitive | Generics (1.18+, GC-shape stenciling) | Monomorphization, không boxing |
| Interface | `interface` — luôn dynamic dispatch | `interface` — **structural** (tự khớp, không cần khai báo `implements`) | `trait` — **nominal** (`impl Trait for Type` tường minh), chọn static/dynamic |
| Header đối tượng | Mỗi object mang con trỏ class | Interface value = (type, data) 2 từ | `dyn` = (data, vtable) 2 từ; dữ liệu không header |
| Default method | `default` method | Không có (dùng embedding) | Default method trong trait |
| Thêm hành vi cho kiểu có sẵn | Không (trừ extension helper/Kotlin) | Hàm tự do | `impl MyTrait for Vec<T>` (trong giới hạn orphan rule) |
| Kế thừa dữ liệu | `extends` | Embedding | **Không có** — dùng composition + trait |
| Đồng nhất kiểu liên kết | `Comparable<T>` | — | Associated type vs generic param |

---

## 12. Performance

Không bịa số liệu; mô hình chi phí đã kiểm chứng ở mức cấu trúc:

- **Generics**: gọi trực tiếp, **inline được** → trình tối ưu thấy xuyên qua (vector hóa, loại nhánh). Giá: nhiều bản sao → **binary lớn hơn, compile chậm hơn**. Kỹ thuật giảm phình: tách phần không phụ thuộc `T` ra hàm không generic (kiểu `fn inner(x: &str)` bên trong hàm `fn f<S: AsRef<str>>(s: S)`).
- **`dyn`**: một lần gọi gián tiếp qua vtable, **chặn inline**; con trỏ to gấp đôi (16 byte, đã đo). Ảnh hưởng thật chỉ khi gọi **trong vòng lặp cực nóng** với thân hàm rất nhỏ.
- **`Box<dyn Trait>`** thêm một lần cấp phát heap mỗi object; `Vec<Box<dyn T>>` mất locality của cache so với `Vec<ConcreteEnum>`. Với tập kiểu **đóng, biết trước**, một `enum` thường nhanh hơn và không cấp phát.
- Đo bằng `criterion`/`divan` và `cargo bloat` (chưa kiểm chứng phiên bản) trước khi kết luận.

---

## 13. Modern Rust note

| Cũ | Mới | Từ |
|---|---|---|
| `Box<Error>` không `dyn` | Bắt buộc `dyn` (`E0782`) | Edition 2021 |
| `async-trait` cho mọi trait async | `async fn` trong trait native (chỉ cho generics) | 1.75 |
| Hàm `as_named(&self) -> &dyn Named` thủ công | Upcasting `&dyn Sub → &dyn Super` | 1.86 |
| "object safety" | "dyn compatibility" (tên trong lỗi `E0038`) | gần đây |
| `impl Iterator<Item=&T> + '_` | `impl Iterator<Item=&T>` tự bắt lifetime | Edition 2024 |
| Mảng cố định cho từng N (macro) | `const N: usize` | 1.51 |

---

## 14. Bài tập

### Tầng 1 — Nhớ
1. Phân biệt static dispatch và dynamic dispatch; mỗi loại dùng cú pháp nào?
2. `Box<dyn Error>` vì sao cần `Box`? Khi nào thêm `+ Send + Sync`?
3. Associated type khác generic parameter ở điểm nào?

### Tầng 2 — Hiểu
4. Vì sao `trait T { fn g<U>(&self, u: U); }` không dyn compatible, mà `Iterator` (có hàng chục method generic) thì vẫn dùng làm `dyn Iterator`?
5. Vẽ bố cục bộ nhớ của `&dyn Summary` và giải thích vì sao nó 16 byte.
6. Vì sao `fn f(c: bool) -> impl S { if c {A} else {B} }` lỗi? Đưa hai cách sửa.
7. Tại sao `#[derive(Clone)]` trên `Id<T>` không phải điều ta muốn?

### Tầng 3 — Áp dụng
8. *(bài tập gốc)* Viết struct `Cache<K, V>` generic wrap `HashMap<K, V>` với method `get_or_insert(key: K, f: impl FnOnce() -> V) -> &V`.
9. *(bài tập gốc)* Tạo `trait Validator { fn validate(&self) -> Result<(), String>; }`. Implement cho `Email(String)` và `PhoneNumber(String)`. Viết `fn validate_all(items: &[&dyn Validator])` nhận heterogeneous list.
10. Thêm `trait Animal: Named` và viết hàm nhận `&dyn Animal` rồi gọi method của `Named`; sau đó dùng upcasting.
11. Viết `Stack<T, const N: usize>` không dùng heap (`[Option<T>; N]` hoặc `MaybeUninit` — bản đầu dùng `Option`), có `push -> Result<(), T>` khi đầy.
12. Thiết kế `AppState` cho PDMS với `Arc<dyn DocRepo>`; nêu 2 điều kiện để `async fn` hoạt động (hint: mục 4.2).

<details>
<summary>Gợi ý đáp án</summary>

1. Static: generics/`impl Trait` — compiler biết kiểu, sinh bản riêng. Dynamic: `&dyn`/`Box<dyn>` — gọi qua vtable lúc chạy.
2. `dyn Error` unsized nên phải đứng sau con trỏ; `Send + Sync` khi lỗi đi qua thread/`tokio::spawn`.
3. Associated: `Self` quyết định duy nhất một kiểu; generic param: một `Self` có thể impl nhiều lần với `T` khác.
4. Method generic không thể có vtable (vô hạn bản). `Iterator` đánh dấu chúng `where Self: Sized` nên bị loại khỏi vtable.
5. `[data ptr | vtable ptr]` = 2 × 8 byte; vtable chứa `drop`, `size`, `align`, các method.
6. `impl S` trả về **một** kiểu cụ thể. Sửa: `Box<dyn S>` + `Box::new(...)`, hoặc `enum Either { A(A), B(B) }`.
7. derive sinh `impl<T: Clone> Clone for Id<T>`, bắt `Doc: Clone` dù `Id` chỉ chứa `i64`; viết tay không ràng buộc.
8. `self.m.entry(key).or_insert_with(f)` (đã chạy: gọi 2 lần chỉ chạy `f` một lần, `calls=1`).
9. `items.iter().filter_map(|v| v.validate().err()).collect()` — đã chạy: `["email sai: bad", "phone sai: 12x"]`.
10. `fn f(a: &dyn Animal) { a.name(); a.legs(); let n: &dyn Named = a; }`.
11. `struct Stack<T, const N: usize> { items: [Option<T>; N], len: usize }`; khởi tạo bằng `std::array::from_fn(|_| None)`.
12. Trait phải dyn compatible: dùng method đồng bộ, hoặc trả `Pin<Box<dyn Future<Output=…> + Send>>`; và `trait DocRepo: Send + Sync`.
</details>

### Tự kiểm tra
- [ ] Giải thích được monomorphization và cái giá của nó (binary, compile).
- [ ] Biết liệt kê điều kiện dyn compatible và cách loại method bằng `where Self: Sized`.
- [ ] Chọn đúng generic vs `dyn` cho tầng service và nêu được lý do.
- [ ] Đọc được các mã lỗi `E0369/E0277/E0038/E0782/E0119/E0117` ở trên.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5: Lifetimes]] — thường dùng cùng generics (`T: 'static`, `dyn Trait + 'a`)
- [[Rust-Zero-To-Hero/Bai-7-Closures-Iterators|Bài 7: Closures & Iterators]] — dùng trait bounds liên tục
- [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait|Bài 3: Traits cơ bản]] · [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] · [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d]]
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]] — `Box`, `Arc`, thiết kế lỗi · [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]] — async & `dyn Future`
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] — `impl Trait` capture · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]


> [!bug] Đính chính §5.1 — vì sao `Box<dyn Error>` không qua `tokio::spawn` (22/12/2026, `rustc 1.97.0`, `tokio 1.55.0`)
> Câu "không đi qua `tokio::spawn` được vì future không `Send`" **đúng một nửa**. Đã chạy thật, có **hai** nguyên nhân tách biệt:
> 1. **Kiểu trả về (Output) không `Send`.** `tokio::spawn(run())` với `async fn run() -> Result<i32, Box<dyn Error>>` ⇒ `error[E0277]: (dyn std::error::Error + 'static) cannot be sent between threads safely` — dù thân hàm không có `.await` nào giữ lỗi.
> 2. **Giá trị `Box<dyn Error>` sống qua một `.await`** ⇒ `error: future cannot be sent between threads safely … the trait Send is not implemented for dyn std::error::Error … future is not Send as this value is used across an await`.
>
> Ngược lại, nếu `Box<dyn Error>` được **drop trước** `.await` và **không** nằm trong kiểu trả về thì `spawn` vẫn biên dịch và chạy (`Ok(5)`). Với `Result<i32, Box<dyn Error + Send + Sync>>` thì `spawn` chạy bình thường (lỗi `"invalid digit found in string"` được trả ra đúng). Quy tắc dùng nhanh: **lỗi nào có thể đi qua ranh giới task thì phải `Send` (thường `Send + Sync`)**.
