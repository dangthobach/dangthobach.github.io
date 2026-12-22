---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, type-system, phantom-types, typestate, newtype, hrtb, gat, const-generics]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]]", "[[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]]", "[[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]]"]
---

# Bài 18: Type System Nâng Cao — Phantom Types, Typestate, HRTB, GAT

> [!info] Phiên bản & kiểm chứng
> - **Biên dịch và chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): mọi ví dụ "đúng" bên dưới; **13+ đoạn mã cố ý sai** để lấy thông báo lỗi thật (E0308, E0277, E0599, E0207, E0509, E0499, E0597, E0038…). Các thông báo trích đã rút gọn, giữ mã lỗi và dòng `note/help` chính.
> - **Chưa chạy:** `typed-builder 0.24.0`, `bon 3.11.0`, `uom 0.38.0`, `typenum 1.20.1` (chỉ tra phiên bản); `generic_const_exprs`, `adt_const_params` (không ổn định — xem §6).
> - Hiệu năng ở bài này đo bằng `size_of` (chi phí bộ nhớ), không benchmark thời gian.

> [!abstract] Sau bài này bạn làm được
> 1. Mã hoá bất biến (ID, đơn vị, trạng thái, trường bắt buộc) vào **kiểu** để lỗi logic thành **lỗi biên dịch**, với chi phí chạy bằng 0.
> 2. Tránh các bẫy khi dùng `PhantomData`, `derive`, `Drop` và typestate.
> 3. Hiểu **khi nào** cần `for<'a>` thật sự (và khi nào nó thừa), và vì sao GAT cho phép *lending iterator*.
> 4. Dùng const generics đúng (và biết giới hạn: stack, biểu thức hằng, kiểu tham số).

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau **sai hoặc không biên dịch** và đã sửa theo kết quả chạy:
> 1. **`impl<const N, const M, const K> Matrix<N, M> { fn multiply … }` KHÔNG biên dịch** — `error[E0207]: the const parameter K is not constrained by the impl trait, self type, or predicates`. `K` phải là tham số của **method** (§6.2).
> 2. **"Mars Climate Orbiter = Meters vs Feet" là sai.** Nguyên nhân gốc theo hội đồng điều tra NASA: dữ liệu xung lượng đẩy theo **pound-force·giây (lbf·s)** thay vì **newton·giây (N·s)** — sai lệch hệ số 4,45. Bài học về đơn vị vẫn đúng, ví dụ đã sửa (§1.3). Hằng số `3.281` cũng thô (1 m ≈ 3,28084 ft).
> 3. **`for<'a>` trong `apply_any` là thừa:** sugar `F: Fn(&str) -> &str` **đã là** HRTB. `for<'a>` chỉ *cần viết ra* ở một số vị trí (§4).
> 4. **Ví dụ `LendingIterator for Windows` không thực sự "lending"**: nó trả về các lát cắt mượn từ `data`, không từ chính `self` — `slice::windows` làm được không cần GAT. GAT cần khi item mượn **từ iterator** (vd. `WindowsMut` chồng lấn) (§5).
> 5. **Typestate với `Option<TcpStream>` + `unwrap()`** là mùi mã: để dữ liệu **nằm trong chính state** thì không cần `Option/unwrap` (§2). Bản cũ cũng thiếu `use`/kiểu `Error`.
> 6. **`#[derive(Clone, Copy, PartialEq, Debug)]` trên `Id<T>` đòi `T: Clone/Copy/…`** — marker phải derive theo hoặc tự `impl`; `PhantomData<T>` còn làm `Id<Rc<_>>` thành `!Send` (§1.2).
> 7. **Typestate + `Drop` đụng E0509** khi chuyển state (§2.3) — bản cũ không nói.
> 8. Bổ sung: `repr(transparent)` cho newtype, `TryFrom/FromStr` cho validate, `async fn` trong trait, trait upcasting (ổn định), `const { }`, giới hạn của const generics, giới hạn của GAT (`dyn`, `for`).

> [!tip] Tư duy (giữ từ bản cũ)
> Java: type system giải quyết OOP. Rust: giải quyết **tính đúng đắn** — mã hoá bất biến vào type để compiler bắt lỗi logic, không để lọt vào runtime.

---

## 1. Phantom Types — type parameter không có trong dữ liệu

**Vấn đề:** hai loại ID cùng kiểu nền (`i64`) nhưng không được nhầm.

```java
Long userId = getUserId();  Long orderId = getOrderId();
deleteOrder(userId);        // BUG: cùng kiểu Long, compiler im lặng
```

### 1.1 Bản cơ bản [chạy]

```rust
use std::marker::PhantomData;

struct Id<T> {
    value: i64,
    _marker: PhantomData<T>,   // 0 byte, chỉ mang thông tin kiểu
}
struct UserMarker;
struct OrderMarker;
type UserId  = Id<UserMarker>;
type OrderId = Id<OrderMarker>;

fn delete_order(id: OrderId) { /* ... */ }
delete_order(user_id);   // ❌ lỗi
```

```text
error[E0308]: mismatched types
  = note: expected struct `Id<OrderMarker>`
             found struct `Id<UserMarker>`
```

`size_of::<Id<UserMarker>>() == 8 == size_of::<i64>()` [chạy] — marker **không tốn byte nào**.

### 1.2 Ba bẫy của bản cơ bản [chạy]

> [!bug] Bẫy 1 — `derive` đòi bound lên marker
> ```rust
> #[derive(Clone, Copy, Debug, PartialEq)]
> struct Id<T> { value: i64, _m: PhantomData<T> }
> ```
> ```text
> error[E0277]: `UserMarker` doesn't implement `Debug`
>   = note: add `#[derive(Debug)]` to `UserMarker` or manually `impl Debug for UserMarker`
> ```
> `derive` sinh `impl<T: Debug> Debug for Id<T>`. Hai cách: derive luôn trên marker, hoặc **tự `impl`** không đặt bound lên `T` (xem bản đề xuất bên dưới).

> [!bug] Bẫy 2 — `PhantomData<T>` truyền `Send/Sync` của `T`
> `Id<Rc<()>>` với `PhantomData<T>` ⇒ `error[E0277]: Rc<()> cannot be sent between threads safely`. Nếu marker chỉ là nhãn, dùng **`PhantomData<fn() -> T>`**: `Id<T>` luôn `Send + Sync + Copy` bất kể `T` (đo: `Id<Rc<()>>` là `Send`).

> [!bug] Bẫy 3 — trường công khai cho phép tạo ID tuỳ ý
> `Id { value: 1, _marker: PhantomData }` ở mọi nơi ⇒ ai cũng "đúc" ID. Giữ trường **private** và cung cấp `Id::new(v)` (hoặc chỉ cho repository tạo).

**Bản đề xuất** (đã biên dịch và chạy):

```rust
pub struct Id<T> { value: i64, _m: PhantomData<fn() -> T> }
impl<T> Id<T> { pub const fn new(v: i64) -> Self { Id { value: v, _m: PhantomData } } pub fn get(&self) -> i64 { self.value } }
impl<T> Clone for Id<T> { fn clone(&self) -> Self { *self } }
impl<T> Copy for Id<T> {}
impl<T> PartialEq for Id<T> { fn eq(&self, o: &Self) -> bool { self.value == o.value } }
impl<T> Eq for Id<T> {}
impl<T> std::hash::Hash for Id<T> { fn hash<H: std::hash::Hasher>(&self, h: &mut H) { self.value.hash(h) } }
impl<T> std::fmt::Debug for Id<T> { fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "Id({})", self.value) } }
```
(Có thể thay bằng macro hoặc crate; *không thử ở đây*.) Với sqlx, ID mới còn cần `Type/Encode/Decode` (Bài 12) — newtype `#[sqlx(transparent)]`.

### 1.3 Ứng dụng: đơn vị đo — và bài học Mars Climate Orbiter

```rust
struct Meters; struct Feet;
struct Distance<Unit> { value: f64, _unit: PhantomData<Unit> }
impl Distance<Meters> {
    fn to_feet(self) -> Distance<Feet> { Distance { value: self.value / 0.3048, _unit: PhantomData } }   // ★ hệ số chính xác: 1 ft = 0,3048 m
}
```

> [!bug] Đính chính lịch sử
> Bản cũ viết "Mars Climate Orbiter (1999) = Meters vs Feet bug". Báo cáo của hội đồng điều tra NASA (Mishap Investigation Board, 10/11/1999) cho thấy: phần mềm mặt đất xuất dữ liệu xung lượng thruster bằng **pound-force·giây** trong khi giao diện đặc tả yêu cầu **newton·giây**, nên ảnh hưởng của thruster bị ước lượng thấp **4,45 lần** (1 lbf = 4,45 N). Bản chất bài học (đơn vị lẫn lộn → hỏng quỹ đạo) giữ nguyên; **không** phải mét/foot.

Áp dụng đúng loại lỗi đó:

```rust
struct NewtonSeconds; struct PoundForceSeconds;
struct Impulse<U> { v: f64, _u: PhantomData<U> }
impl Impulse<PoundForceSeconds> { fn to_si(self) -> Impulse<NewtonSeconds> { Impulse { v: self.v * 4.448_221_615, _u: PhantomData } } }
fn apply_thrust(i: Impulse<NewtonSeconds>) { /* chỉ nhận SI */ }
```
Với nhu cầu đầy đủ (nhiều đại lượng, phép nhân đơn vị), dùng crate `uom 0.38.0` — *chưa thử*.

---

## 2. Typestate — state machine tại compile time

### 2.1 Bản đúng: dữ liệu nằm trong state [chạy]

```rust
use std::io::Write; use std::net::TcpStream;

struct Disconnected;
struct Connected     { stream: TcpStream }
struct Authenticated { stream: TcpStream }
struct Conn<S> { state: S }                         // S vừa là "nhãn" vừa chứa dữ liệu của state đó

impl Conn<Disconnected> {
    fn new() -> Self { Conn { state: Disconnected } }
    fn connect(self, addr: &str) -> std::io::Result<Conn<Connected>> {
        Ok(Conn { state: Connected { stream: TcpStream::connect(addr)? } })
    }
}
impl Conn<Connected> {
    fn authenticate(mut self, token: &str) -> std::io::Result<Conn<Authenticated>> {
        self.state.stream.write_all(token.as_bytes())?;
        Ok(Conn { state: Authenticated { stream: self.state.stream } })
    }
    // không có send() ở đây
}
impl Conn<Authenticated> {
    fn send(&mut self, d: &[u8]) -> std::io::Result<()> { self.state.stream.write_all(d) }
    fn disconnect(self) -> Conn<Disconnected> { Conn { state: Disconnected } }   // drop stream → đóng kết nối
}
```

Kiểm chứng với server cục bộ: gửi `tok` (3 byte) + `hello` (5) ⇒ server nhận **8 byte**. Gọi `send` trên `Conn<Connected>`:

```text
error[E0599]: no method named `send` found for struct `Conn<Connected>` in the current scope
  = note: the method was found for `Conn<Authenticated>`
```

`size_of::<Conn<Disconnected>>() == 0` (state không dữ liệu thì không tốn byte), `Conn<Authenticated>` = 4 (một `TcpStream` = một fd). **Không có `Option`/`unwrap`** — "không có stream" là trạng thái *không thể biểu diễn* (making illegal states unrepresentable).

> [!bug] Đính chính so với bản cũ
> Bản cũ giữ `stream: Option<TcpStream>` ở mọi state rồi `unwrap()` trong `send` — typestate chỉ chặn lời gọi sai, nhưng vẫn để lại `unwrap` có thể panic. Đặt dữ liệu vào state để compiler bảo đảm luôn có stream ở `Connected/Authenticated`.

### 2.2 Java — phải kiểm tra lúc chạy

```java
class TcpConnection {
    enum State { DISCONNECTED, CONNECTED, AUTHENTICATED }
    private State state = State.DISCONNECTED;
    public void send(byte[] data) {
        if (state != State.AUTHENTICATED) throw new IllegalStateException();   // lỗi lọt tới production
    }
}
```

### 2.3 Typestate + `Drop`: bẫy E0509 [chạy]

Muốn "quên commit ⇒ tự rollback" bằng `Drop`, rồi chuyển state bằng cách di chuyển trường:

```rust
impl<S> Drop for Tx<S> { fn drop(&mut self) { /* rollback nếu còn mở */ } }
impl Tx<Active> { fn commit(self) -> Tx<Committed> { Tx { log: self.log, _s: PhantomData } } }
```
```text
error[E0509]: cannot move out of type `Tx<Active>`, which implements the `Drop` trait
```
**Sửa:** giữ dữ liệu trong `Option` và `take()` khi chuyển state (hoặc tách "guard" khỏi dữ liệu); trong `Drop`, chỉ rollback nếu `Option` còn `Some`. Đã chạy:

```text
Tx::begin → query → commit()      → COMMIT 1 câu lệnh            (drop sau commit: im lặng)
Tx::begin → query → drop(b)       → Drop: tx còn mở → ROLLBACK ngầm
Tx::begin → query → rollback()    → ROLLBACK
```
(Đây chính là cách `sqlx::Transaction` hoạt động: bỏ đi mà không `commit` ⇒ rollback — Bài 12.)

### 2.4 Hạn chế cần nhớ
- **Mất đối tượng khi chuyển state thất bại:** `connect(self) -> Result<Conn<Connected>, _>` tiêu thụ `self`; lỗi ⇒ bạn mất `Conn<Disconnected>`. Nếu cần thử lại, trả `Err((self, e))` hoặc tạo mới (rẻ vì state rỗng).
- **State chỉ biết lúc compile** — nếu trạng thái phụ thuộc dữ liệu runtime (kết nối rớt giữa chừng), vẫn cần `Result` ở thao tác I/O. Typestate bảo vệ **thứ tự gọi API**, không thay thế xử lý lỗi.
- Có thể gom state vào `enum` để lưu trong cấu trúc dữ liệu chung (vì `Conn<A>` và `Conn<B>` là kiểu khác nhau).

---

## 3. Newtype — type safety cho primitive

```rust
#[derive(Debug, Clone, Copy)] struct Milliseconds(u64);
#[derive(Debug, Clone, Copy)] struct Celsius(f64);
#[derive(Debug, Clone, Copy)] struct Fahrenheit(f64);
impl Celsius { fn to_fahrenheit(self) -> Fahrenheit { Fahrenheit(self.0 * 9.0/5.0 + 32.0) } }
fn set_timeout(d: Milliseconds) {}
fn set_temperature(t: Celsius) {}

set_temperature(Fahrenheit(98.6).into());   // ❌
```
```text
error[E0277]: the trait bound `Celsius: From<Fahrenheit>` is not satisfied
  = note: required for `Fahrenheit` to implement `Into<Celsius>`
```
(Lỗi chỉ vì **không có** `From<Fahrenheit> for Celsius` — `.into()` không "cứu" bạn; nếu bạn cài `From` thì mới chuyển được.)

**Orphan rule** [chạy]:
```rust
impl Display for Vec<String> { /* ... */ }
```
```text
error[E0117]: only traits defined in the current crate can be implemented for types defined outside of the crate
  = note: define and implement a trait or new type instead
```
Giải pháp newtype `struct Wrapper(Vec<String>); impl Display for Wrapper { … }`.

- **Chi phí bằng 0:** `Milliseconds(u64)` cùng kích thước `u64`. Nếu cần bảo đảm bố cục (FFI/transmute an toàn) dùng `#[repr(transparent)]` (Bài 19).
- **Validate trong constructor:** newtype + `TryFrom`/`FromStr` ⇒ "parse, don't validate": kiểu `EmailAddress` chỉ tồn tại nếu hợp lệ (bài tập 1).
- **Đừng `impl Deref` bừa** cho newtype để "đỡ viết lại": nó làm rò rỉ mọi method của kiểu nền, phá mục đích đóng gói.

---

## 4. HRTB — Higher-Ranked Trait Bounds (`for<'a>`)

**Ý tưởng:** bound áp cho **mọi** lifetime, không phải một lifetime cố định do người gọi chọn.

### 4.1 Khi `for<'a>` thật sự cần [chạy]

```rust
// ❌ 'a do NGƯỜI GỌI chọn; trong thân hàm ta lại muốn gọi f trên dữ liệu cục bộ (sống ngắn)
fn apply_local<'a, F>(f: F) -> usize where F: Fn(&'a str) -> &'a str {
    let owned = String::from("x");
    f(&owned).len()
}
```
```text
error[E0597]: `owned` does not live long enough
```
```rust
// ✅ f phải đúng với MỌI lifetime, kể cả lifetime ngắn của biến cục bộ
fn apply_local<F>(f: F) -> usize where F: for<'a> Fn(&'a str) -> &'a str {
    let owned = String::from("xin chao");
    f(&owned).len()                                  // chạy: 8
}
```

### 4.2 Sugar `Fn(&str) -> &str` **đã là** HRTB [chạy]

```rust
fn apply_local_sugar<F>(f: F) -> usize where F: Fn(&str) -> &str { /* giống hệt bản for<'a> */ }
```
Quy tắc lược bỏ lifetime áp cho `Fn(...)`/`FnMut`/`FnOnce` tự sinh `for<'a>`. ⇒ Ví dụ `apply_any` và `parse_all` ở bản cũ chạy được **không cần** `for<'a>`; chúng không minh hoạ HRTB. Viết `for<'a>` tường minh khi **không** dùng cú pháp `Fn(...)`:

```rust
// bound trên THAM CHIẾU tới T — không thể diễn đạt bằng sugar
fn sum_refs<T>(a: &T, b: &T) -> T where for<'x> &'x T: std::ops::Add<&'x T, Output = T> { a + b }   // sum_refs(&2,&3) = 5
```

### 4.3 Bẫy: closure suy luận lifetime [chạy]

```rust
let f = |s| s;                  // closure khai báo riêng, chưa biết ngữ cảnh
apply_closure(f, "x");          // F: for<'a> Fn(&'a str) -> &'a str
```
```text
error: implementation of `Fn` is not general enough
  = note: closure with signature `fn(&'2 str) -> &str` must implement `Fn<(&'1 str,)>`, for any lifetime `'1`...
  = note: ...but it actually implements `Fn<(&'2 str,)>`, for some specific lifetime `'2`
```
Closure được **suy luận độc lập** thì gắn với *một* lifetime. Sửa: truyền closure **trực tiếp** vào hàm (compiler suy luận theo bound), hoặc chú thích kiểu `|s: &str| -> &str { s }`.

> [!note] Gặp HRTB ở đâu thực tế
> Bound `for<'de> Deserialize<'de>` (serde — `DeserializeOwned`, Bài 13), bound trên `&'a T: IntoIterator`, callback nhận tham chiếu rồi trả tham chiếu. Phần lớn thời gian bạn **đọc** chúng hơn là viết.

---

## 5. GAT — Generic Associated Types (ổn định từ 1.65)

```rust
trait LendingIterator {
    type Item<'a> where Self: 'a;                      // Item mượn từ CHÍNH iterator
    fn next<'a>(&'a mut self) -> Option<Self::Item<'a>>;
}
```

### 5.1 Ví dụ cũ không cần GAT

`Windows` ở bản cũ trả `&[T]` mượn từ `self.data` (có đời `'data`, **không** phải mượn `self`) — `slice::windows` đã làm được mà không GAT. GAT cần khi **item mượn từ iterator** và vì vậy bạn **không được giữ item trước khi gọi `next` lần sau**.

### 5.2 Lending iterator thật sự: `WindowsMut` chồng lấn [chạy]

```rust
struct WindowsMut<'d, T> { data: &'d mut [T], size: usize, pos: usize }
impl<'d, T> LendingIterator for WindowsMut<'d, T> {
    type Item<'a> = &'a mut [T] where Self: 'a;
    fn next<'a>(&'a mut self) -> Option<&'a mut [T]> {
        if self.pos + self.size > self.data.len() { return None; }
        let w = &mut self.data[self.pos..self.pos + self.size];
        self.pos += 1;
        Some(w)
    }
}
let mut arr = [1, 2, 3, 4, 5];
let mut w = WindowsMut { data: &mut arr, size: 3, pos: 0 };
while let Some(win) = w.next() { win[0] += win[2]; }   // cửa sổ chồng lấn, sửa tại chỗ
// arr = [4, 6, 8, 4, 5]
```
`std::iter::Iterator` **không thể** làm vậy (các item sống đồng thời sẽ là nhiều `&mut` chồng nhau). Thử giữ hai item:

```text
error[E0499]: cannot borrow `c` as mutable more than once at a time
```
— đó chính là bảo đảm an toàn của lending.

### 5.3 Giới hạn cần biết [chạy]
- **Không dùng `for`:** `for x in c` ⇒ `error[E0277]: C is not an iterator` — dùng `while let Some(x) = it.next()`; không có `collect`/adapter chuẩn.
- **Không `dyn`:** `Box<dyn Lending<Item<'_> = …>>` ⇒ `error[E0038]: the trait Lending is not dyn compatible` (và `'_` không được phép ở đó).
- Yêu cầu `where Self: 'a` trong khai báo (compiler đòi để chặn bất biến sai).

### 5.4 Ứng dụng khác của GAT [chạy]: họ kiểu con trỏ

```rust
trait PointerFamily { type Ptr<T>: std::ops::Deref<Target = T>; fn new<T>(v: T) -> Self::Ptr<T>; }
struct RcF; struct ArcF;
impl PointerFamily for RcF  { type Ptr<T> = std::rc::Rc<T>;   fn new<T>(v: T) -> std::rc::Rc<T>   { std::rc::Rc::new(v) } }
impl PointerFamily for ArcF { type Ptr<T> = std::sync::Arc<T>; fn new<T>(v: T) -> std::sync::Arc<T> { std::sync::Arc::new(v) } }
fn make<P: PointerFamily>() -> usize { P::new(vec![1, 2, 3]).len() }    // make::<RcF>() = 3, make::<ArcF>() = 3
```

### 5.5 Các tính năng liên quan đã ổn định (đã biên dịch ở 1.97)
- **`async fn` trong trait** (từ 1.75): `trait Svc { async fn call(&self, n: u32) -> u32; }` biên dịch được (không cần `async-trait` cho trait tĩnh; xem bẫy `Send`/`dyn` ở Bài 15 §3.5).
- **Trait upcasting** (từ 1.86): `Box<dyn Derived>` → `Box<dyn Base>` biên dịch và chạy.
- **`const { … }` block**: `const { 3 * 7 }` = 21.

---

## 6. Const Generics

### 6.1 Cơ bản [chạy]

```rust
struct Matrix<const R: usize, const C: usize> { data: [[f64; C]; R] }
impl<const R: usize, const C: usize> Matrix<R, C> {
    fn new() -> Self { Matrix { data: [[0.0; C]; R] } }
    fn transpose(&self) -> Matrix<C, R> { /* ... */ }
}
```
`size_of::<Matrix<3, 4>>() == 96` (= 3·4·8) — dữ liệu trên stack, không heap.

### 6.2 Lỗi lớn của bản cũ: `K` không được ràng buộc [chạy]

```rust
impl<const N: usize, const M: usize, const K: usize> Matrix<N, M> {       // ❌ K không xuất hiện trong Matrix<N, M>
    fn multiply(&self, rhs: &Matrix<M, K>) -> Matrix<N, K> { … }
}
```
```text
error[E0207]: the const parameter `K` is not constrained by the impl trait, self type, or predicates
  = note: expressions using a const parameter must map each value to a distinct output value
```
**Sửa:** đặt `K` trên **method**:

```rust
impl<const R: usize, const C: usize> Matrix<R, C> {
    fn multiply<const K: usize>(&self, rhs: &Matrix<C, K>) -> Matrix<R, K> {
        let mut o = Matrix::<R, K>::new();
        for i in 0..R { for j in 0..K { for k in 0..C { o.data[i][j] += self.data[i][k] * rhs.data[k][j]; } } }
        o
    }
}
```
`Matrix<3,4>.multiply(&Matrix<4,5>)` ⇒ `Matrix<3,5>` (chạy: `p[0][2] = 6`). Sai chiều:

```text
Matrix::<3,4>.multiply(&Matrix::<5,4>)
error[E0308]: mismatched types
  = note: expected reference `&Matrix<4, _>`      ← "inner dimensions phải khớp" bị compiler bắt
```

### 6.3 Giới hạn (đã thử) [chạy]
| Muốn làm | Kết quả trên 1.97 |
|---|---|
| `fn doubled(&self) -> [u8; N * 2]` | ❌ `error: generic parameters may not be used in const operations` (cần `generic_const_exprs`, **chưa ổn định**) |
| `struct S<const NAME: &'static str>` | ❌ `error: &'static str is forbidden as the type of a const generic parameter` — chỉ **số nguyên, `bool`, `char`** |
| `Matrix<3,4>` | ✅ đo `size_of` = 96 |

- **Mảng trên stack lớn tràn stack:** `Matrix<512, 512>` = 2 MiB; thread mặc định (và `main` ≈ 8 MiB trên Linux) dễ tràn ⇒ dùng `Box<Matrix<…>>` hoặc `Vec` (Bài 17 §2). *(Giới hạn stack tham khảo theo tài liệu `std`; không đo tràn ở bài này.)*
- **Mỗi cặp (R, C) là một bản sao mã** (monomorphization) ⇒ code bloat nếu dùng nhiều kích thước.

---

## 7. Type-level Builder (typestate cho trường bắt buộc)

```rust
struct Missing;
struct Present<T>(T);
struct RequestBuilder<Url, Body> { url: Url, body: Body, timeout_ms: u64 }

impl RequestBuilder<Missing, Missing> { pub fn new() -> Self { RequestBuilder { url: Missing, body: Missing, timeout_ms: 5000 } } }
impl<B> RequestBuilder<Missing, B> { pub fn url(self, url: &str) -> RequestBuilder<Present<String>, B> { /* … */ } }
impl<U> RequestBuilder<U, Missing> { pub fn body(self, body: Vec<u8>) -> RequestBuilder<U, Present<Vec<u8>>> { /* … */ } }
impl RequestBuilder<Present<String>, Present<Vec<u8>>> { pub fn send(self) -> Result<Response, Error> { /* url, body chắc chắn có */ } }

RequestBuilder::new().send();       // ❌
```
```text
error[E0599]: no method named `send` found for struct `RB<Missing, Missing>` in the current scope
  = note: the method was found for `RB<Present<String>, Present<Vec<u8>>>`
```
- Hệ quả đáng biết: vì `url()` chỉ có ở `Missing`, **gọi `.url()` hai lần là lỗi biên dịch** (thường là điều bạn muốn; nếu muốn ghi đè, thêm `impl<B> RequestBuilder<Present<String>, B> { fn url(...) }`).
- **Chi phí:** số impl tăng theo cấp số nhân khi có nhiều trường bắt buộc. Với struct nhiều trường dùng crate derive: `typed-builder 0.24.0`, `bon 3.11.0` — cùng ý tưởng, *chưa thử ở bài này*.
- Thông báo lỗi `E0599` chỉ nói "có ở `RB<Present…>`" — hãy bọc bằng `#[diagnostic::on_unimplemented]`/tài liệu rõ ràng khi xây API công khai.

---

## 8. Java ↔ Rust (khái niệm)

| Tính năng | Java | Rust |
|---|---|---|
| Generics | type erasure | monomorphization |
| Kiểm tra trạng thái | runtime exception | compile-time (typestate) |
| An toàn đơn vị | không có (thư viện runtime) | phantom/newtype (zero-cost) |
| Null | `Optional<T>` (có thể null) | `Option<T>` (không null) |
| Kiểm tra chiều | runtime | const generics |
| Trường bắt buộc của builder | runtime/annotation | typestate builder |
| Associated types | — | associated types + **GAT** |
| Bound với mọi lifetime | — | `for<'a>` (HRTB) |
| Lending/streaming iterator | — | GAT (`while let`) |

---

## 9. ⚠️ Lỗi thường gặp (compiler error → nguyên nhân → sửa)

| # | Lỗi | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `E0308 expected Id<OrderMarker>` | đang làm đúng việc của nó | dùng đúng ID; `From`/phương thức chuyển có chủ đích |
| 2 | `E0277 UserMarker doesn't implement Debug` khi derive | derive đòi bound lên marker | `impl` thủ công không bound hoặc derive marker |
| 3 | `E0277 Rc<()> cannot be sent…` | `PhantomData<T>` truyền auto-trait | `PhantomData<fn() -> T>` |
| 4 | `E0599 no method named send` trên state sai | gọi sai thứ tự | chuyển state bằng method đúng |
| 5 | `E0509 cannot move out of … Drop` | di chuyển trường khi type có `Drop` | `Option::take()` / tách guard |
| 6 | `E0207 const parameter K is not constrained` | const param chỉ dùng trong method | đặt `K` trên method |
| 7 | `generic parameters may not be used in const operations` | `[T; N*2]` | chưa ổn định; dùng hằng khác/`Vec` |
| 8 | `Fn is not general enough` | closure khai báo riêng, lifetime cố định | truyền closure trực tiếp / chú thích kiểu |
| 9 | `E0597 owned does not live long enough` với `Fn(&'a …)` | `'a` do caller chọn | `for<'a>` hoặc sugar `Fn(&str)` |
| 10 | `E0038 not dyn compatible` với GAT | GAT không dùng được `dyn` | generic/`impl Trait`, hoặc enum |
| 11 | `E0499` khi giữ 2 item của lending iterator | bảo đảm an toàn | dùng xong item rồi mới `next()` |

---

## 10. Hiệu năng & chi phí

- **Phantom/newtype/typestate rỗng = 0 byte** (đo: `Id<_>` = 8 = `i64`; `Conn<Disconnected>` = 0; `Matrix<3,4>` = 96).
- Chi phí chuyển sang **thời gian biên dịch/kích thước mã** (monomorphization, nhiều impl) — *chưa đo trong bài này*.
- Typestate **không** thêm kiểm tra lúc chạy nên cũng **không** thay thế xác thực dữ liệu từ ngoài (đầu vào mạng vẫn cần validate).

---

## 11. Bài tập

### Mức 1 — Nhớ
1. `PhantomData<T>` chiếm bao nhiêu byte? Dùng để làm gì?
2. Viết một `Fn` bound cần `for<'a>` tường minh (không thể dùng sugar).
3. GAT ổn định từ phiên bản Rust nào? Trait `Iterator` chuẩn có dùng GAT không?
4. Hằng số nào được phép làm const generic parameter?

### Mức 2 — Hiểu
5. Vì sao `#[derive(Clone)]` trên `Id<T>` làm hỏng `Id<NonCloneMarker>`? Cách sửa?
6. Vì sao bản cũ của `Matrix::multiply` không biên dịch và sửa thế nào?
7. Vì sao `Windows` trả lát cắt từ `data` không cần GAT còn `WindowsMut` thì cần?
8. Vì sao typestate + `Drop` gây E0509 và `Option::take` giải quyết thế nào?

### Mức 3 — Áp dụng (PDMS)
9. Thiết kế `EmailAddress(String)` với `TryFrom<&str>`/`FromStr`, `Display`; chứng minh compiler ngăn truyền `String` thô vào API cần `EmailAddress`. Thêm test với địa chỉ sai.
10. Cài `DatabaseTransaction<State>` (`Active`, `Committed`, `RolledBack`): `query()` chỉ ở `Active`; `commit/rollback` tiêu thụ `self`; quên commit ⇒ rollback trong `Drop`. Viết test đếm số lần rollback.
11. Mã hoá vòng đời **hồ sơ PDMS** (`Draft → Submitted → Approved/Rejected`) bằng typestate; chuyển `Approved` thành chỉ khả dụng cho vai trò duyệt (gợi ý: token quyền là một type). Liệt kê chỗ typestate **không** đủ (trạng thái lưu DB, đọc lại từ DB → cần `enum`).
12. Viết `Matrix<R, C>::multiply` đúng, thêm test chứng minh sai chiều là lỗi biên dịch bằng `trybuild` hoặc snippet `compile_fail` trong doctest (Bài 15b).
13. (Thử thách) Viết `LendingIterator` cho "đọc từng dòng file vào buffer dùng lại" (item mượn buffer của iterator); so sánh với `BufRead::lines()` (cấp phát `String` mỗi dòng): đếm số cấp phát bằng allocator đếm (Bài 17 §13).

<details>
<summary>💡 Gợi ý</summary>

- (2) `for<'x> &'x T: Add<&'x T, Output = T>` — bound trên tham chiếu không viết được bằng sugar `Fn`.
- (5) `derive(Clone)` sinh `impl<T: Clone> Clone for Id<T>`; tự `impl<T> Clone for Id<T> { *self }` + `impl Copy`.
- (6) `K` phải xuất hiện trong self type của impl hoặc nằm trên method; đặt trên method.
- (7) `WindowsMut` trả `&mut` mượn **từ `self`** nên item không được sống lâu hơn lần gọi `next` kế tiếp ⇒ cần lifetime phụ thuộc `&'a mut self` ⇒ GAT.
- (8) di chuyển trường ra khỏi type có `Drop` bị cấm; bọc trường trong `Option` và `take()`, `Drop` kiểm `Some`.
- (12) `/// ```compile_fail` — nhớ: chỉ chạy được trong crate thư viện (Bài 15b §1.2).
</details>

### ✅ Tự kiểm tra
- [ ] Marker/state của tôi không tốn byte và không để lộ constructor làm "đúc" giá trị sai.
- [ ] Tôi không dùng `derive` trên `Id<T>` khi `T` là marker mà không kiểm bound.
- [ ] State chứa dữ liệu của nó (không `Option` + `unwrap`).
- [ ] Tôi biết `Fn(&str)->&str` đã là HRTB và khi nào cần viết `for<'a>`.
- [ ] Tôi biết GAT cần khi item mượn từ iterator, và giới hạn `for`/`dyn`.
- [ ] Tôi đặt const generic ràng buộc đúng chỗ và biết giới hạn (`generic_const_exprs`, kiểu tham số).

---

## Nguồn
- NASA Mars Climate Orbiter Mishap Investigation Board, Phase I Report (10/11/1999): https://discovery.larc.nasa.gov/PDF_FILES/MCO_report_2.pdf
- NASA SMA safety message "Lost in Translation" (2009): https://sma.nasa.gov/docs/default-source/safety-messages/safetymessage-2009-08-01-themarsclimateorbitermishap.pdf

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6: Generics & Traits cơ bản]]
- [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5: Lifetimes]] — prerequisite cho HRTB
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c: From/TryFrom/FromStr]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: transaction, rollback khi drop]]
- [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b: compile_fail doctest]]
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: kích thước/stack/zero-cost]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: Unsafe & FFI]] → tiếp theo
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]
