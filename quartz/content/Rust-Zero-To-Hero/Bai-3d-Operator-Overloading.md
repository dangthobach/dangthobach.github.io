---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-22
tags: [rust, operators, deref, std-ops, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-3-Struct-Enum-Trait, Bai-3c-Standard-Traits-Conversions]
---

# Bài 3d: Operator Overloading (`std::ops`) — Thứ Java chỉ cho phép với `String +`

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024**. Toàn bộ nội dung về `std::ops` không phụ thuộc edition và ổn định từ Rust 1.0; không có thay đổi nào ở 1.98–1.100 liên quan trực tiếp (xem [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]).

> [!abstract] Mục tiêu học
> 1. Cài được `Add/Sub/Mul/Neg`, các toán tử gán `+=`, và `Index/IndexMut` cho kiểu của mình, và hiểu associated type `Output`.
> 2. Hiểu **Deref coercion** — cơ chế khiến `Box<T>`/`Rc<T>`/`Arc<T>` "tàng hình" — và biết nó **không** hoạt động ở đâu.
> 3. Quyết định khi nào nên/không nên overload; tránh anti-pattern "Deref polymorphism".
> 4. Đọc được lỗi `E0369`, `E0368`, `E0594`, `E0053`, `E0117`.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (`Copy`/`Clone`, orphan rule, `From`).

Chào Chuyên gia Java, Java gần như cấm operator overloading (ngoại lệ duy nhất: `+` cho `String`). Rust thì cho phép bạn định nghĩa lại `+`, `-`, `[]`, thậm chí cả "toán tử mượn" `*obj` — tất cả thông qua các trait trong `std::ops`. Đây là mảnh ghép còn thiếu để hiểu trọn vẹn Bài 8 (Smart Pointers) — vì `Box<T>`/`Rc<T>` "tự động" cư xử như `T` chính là nhờ implement `Deref`.

---

## 1. Bức tranh lớn: toán tử = cú pháp đường cho method của trait

```mermaid
flowchart LR
    S["a + b"] -->|desugar| T["Add::add(a, b)"]
    S2["a += b"] -->|desugar| T2["AddAssign::add_assign(&mut a, b)"]
    S3["a[i]"] -->|desugar| T3["*Index::index(&a, i)"]
    S4["*a"] -->|desugar| T4["*Deref::deref(&a)"]
```

Mỗi toán tử overload-được tương ứng **một trait** trong `std::ops` (hoặc `std::cmp`). Ba điều cần nhớ ngay từ đầu:

1. **Toán tử nhận ownership.** `a + b` gọi `Add::add(a, b)` — **move** cả `a` lẫn `b` nếu kiểu không `Copy`. (Lý do `Vector2D` ở dưới derive `Copy`.)
2. **`Output` là associated type** — kết quả không buộc cùng kiểu với đầu vào.
3. **Mỗi toán tử một trait riêng, không "tự có" từ nhau:** có `Add` **không** tự có `AddAssign` (`+=`); có `Index` **không** tự có `IndexMut`.

---

## 2. Arithmetic: `Add`, `Sub`, `Mul`, `Neg`...

```rust
use std::ops::Add;

#[derive(Debug, Clone, Copy, PartialEq)]
struct Vector2D { x: f64, y: f64 }

impl Add for Vector2D {
    type Output = Vector2D;
    fn add(self, other: Vector2D) -> Vector2D {
        Vector2D { x: self.x + other.x, y: self.y + other.y }
    }
}

let a = Vector2D { x: 1.0, y: 2.0 };
let b = Vector2D { x: 3.0, y: 4.0 };
let c = a + b; // gọi Add::add(a, b) — compiler tự desugar
```

`Output` là associated type — cho phép `a + b` trả về kiểu khác kiểu của `a`/`b` nếu cần (ví dụ `Meters + Meters -> Meters`, nhưng `Meters * Meters -> SquareMeters`).

### 2.1 Các phép còn lại và dạng gán

```rust
use std::ops::{AddAssign, Mul, Neg, Sub};

impl Sub for Vector2D { type Output = Vector2D;
    fn sub(self, o: Vector2D) -> Vector2D { Vector2D { x: self.x - o.x, y: self.y - o.y } } }

impl Mul<f64> for Vector2D { type Output = Vector2D;           // vector * số vô hướng
    fn mul(self, k: f64) -> Vector2D { Vector2D { x: self.x * k, y: self.y * k } } }

impl Mul<Vector2D> for f64 { type Output = Vector2D;           // số * vector (vế trái là f64!)
    fn mul(self, v: Vector2D) -> Vector2D { v * self } }

impl Neg for Vector2D { type Output = Vector2D;
    fn neg(self) -> Vector2D { Vector2D { x: -self.x, y: -self.y } } }

impl AddAssign for Vector2D {
    fn add_assign(&mut self, o: Vector2D) { self.x += o.x; self.y += o.y; } }
```

Kết quả thật: `a + b = (4,6)`, `b - a = (2,2)`, `a * 2.0 = (2,4)`, `2.0 * a = (2,4)`, `-a = (-1,-2)`; `c = a; c += b` ⇒ `(4,6)`.

> [!note] `impl Mul<Vector2D> for f64` có hợp lệ không?
> Có — orphan rule cho phép vì **tham số kiểu của trait (`Vector2D`) là kiểu của crate bạn**, dù `f64` và `Mul` đều của std. Cùng quy tắc làm `impl Add<i32> for Vec<i32>` bị `E0117` (không có kiểu local nào). Xem lại orphan rule ở [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] mục 4.3.

### 2.2 Toán tử trên reference (tránh move / clone thừa)

Với kiểu **không `Copy`** (ma trận lớn, `BigInt`…), `a + b` sẽ move cả hai. Thư viện chuẩn xử lý bằng cách impl thêm cho **`&T`**:

```rust
impl<'a> Add<&'a Vector2D> for &'a Vector2D {
    type Output = Vector2D;
    fn add(self, o: &Vector2D) -> Vector2D { *self + *o }   // ở đây dùng Copy; kiểu lớn thì tính trực tiếp
}
// &a + &b  — a và b vẫn dùng được sau đó
```

Nếu không impl, `&a + &b` lỗi `E0369: cannot add &V to &V` (đã chạy thật).

### 2.3 `Sum` / `Product` — để dùng `.sum()` trên iterator

```rust
use std::iter::Sum;
impl Sum for Vector2D {
    fn sum<I: Iterator<Item = Vector2D>>(it: I) -> Self {
        it.fold(Vector2D { x: 0.0, y: 0.0 }, |a, b| a + b)
    }
}
let total: Vector2D = vec![a, b, a].into_iter().sum(); // (5, 8)
```

### 2.4 Output khác kiểu (đơn vị đo)

```rust
#[derive(Debug, Clone, Copy, PartialEq)] struct Meters(f64);
#[derive(Debug, Clone, Copy, PartialEq)] struct SquareMeters(f64);
impl Add for Meters { type Output = Meters; fn add(self, o: Meters) -> Meters { Meters(self.0 + o.0) } }
impl Mul for Meters { type Output = SquareMeters; fn mul(self, o: Meters) -> SquareMeters { SquareMeters(self.0 * o.0) } }

// Meters(1.0) + Meters(2.0) == Meters(3.0)   → true
// Meters(2.0) * Meters(3.0)                  → SquareMeters(6.0)
```

Đây là nền tảng của **"newtype cho đơn vị"**: compiler chặn cộng nhầm `Meters` với `Seconds` — Java thường chỉ phát hiện lúc test.

---

## 3. `Index` / `IndexMut` — cho phép `obj[i]`

```rust
use std::ops::Index;

struct Matrix {
    data: Vec<f64>,
    cols: usize,
}

impl Index<(usize, usize)> for Matrix {
    type Output = f64;
    fn index(&self, (row, col): (usize, usize)) -> &f64 {
        &self.data[row * self.cols + col]
    }
}

let m = Matrix { data: vec![1.0, 2.0, 3.0, 4.0], cols: 2 };
let val = m[(1, 0)]; // gọi Index::index — không cần method .get()
```

Java không có cách nào để `myObject[i]` hoạt động trên custom class — bạn buộc phải viết `.get(i)`.

**Ghi vào phần tử cần `IndexMut`** (trait riêng). Thiếu nó, `m[(1, 0)] = 5.0` lỗi `E0594: cannot assign to data in an index of M` (đã chạy thật):

```rust
use std::ops::IndexMut;
impl IndexMut<(usize, usize)> for Matrix {
    fn index_mut(&mut self, (r, c): (usize, usize)) -> &mut f64 {
        &mut self.data[r * self.cols + c]
    }
}
// m[(1, 0)] = 9.5;  m[(0, 1)] += 1.0;   // chạy thật: 9.5 và 3
```

Điểm thiết kế quan trọng:
- `index` **trả tham chiếu** (`&Output`), không phải giá trị — nên `m[i]` thực chất là `*m.index(i)`; không thể "tạo" giá trị mới tại chỗ.
- **Bounds check do bạn quyết định.** Ở trên, ta ủy thác cho `Vec` (panic nếu vượt). Với API công khai cân nhắc cung cấp thêm `get(r, c) -> Option<&f64>`.
- `Index` nhận nhiều kiểu chỉ mục: `Index<usize>`, `Index<Range<usize>>`… (kiểu `Output` có thể là slice không-`Sized`):

```rust
struct Pages(Vec<u32>);
impl Index<std::ops::Range<usize>> for Pages {
    type Output = [u32];
    fn index(&self, r: std::ops::Range<usize>) -> &[u32] { &self.0[r] }
}
// &Pages(vec![10,20,30,40])[1..3]  → [20, 30]
```

---

## 4. `Deref` / `DerefMut` — cơ chế thật của Smart Pointer "tàng hình"

Đây là trait quan trọng nhất trong nhóm này, vì nó giải thích một câu hỏi ở Bài 8: **tại sao `Box<String>` gọi được thẳng `.len()` của `String` mà không cần `.deref()` tường minh?**

```rust
use std::ops::Deref;

struct MyBox<T>(T);

impl<T> Deref for MyBox<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

let b = MyBox(String::from("hello"));
println!("{}", b.len()); // compiler tự chèn (*b).len(), tức b.deref().len()
```

Cơ chế này gọi là **Deref coercion**: khi bạn gọi method không tồn tại trên `MyBox<T>`, compiler tự động "bóc" qua `deref()` để tìm method trên `T`, và làm liên tục nhiều tầng nếu cần (`&MyBox<String>` → `&String` → `&str`). Đây chính xác là lý do `Box<T>`, `Rc<T>`, `Arc<T>` "cảm giác như" chính `T` dù chúng là wrapper.

**Cảnh báo:** không tự implement `Deref` cho type không thực sự là "con trỏ thông minh" — lạm dụng nó để "giả kế thừa" là anti-pattern nổi tiếng trong Rust (được gọi là "Deref polymorphism", bị cộng đồng khuyến cáo tránh).

### 4.1 Hai cơ chế khác nhau cùng tên "auto-deref"

| Cơ chế | Khi nào kích hoạt | Ví dụ |
|---|---|---|
| **Auto-deref khi gọi method / truy cập field** (`x.method()`, `x.field`) | Compiler thử `x`, rồi `*x`, `**x`… cho tới khi tìm thấy method | `b.len()` với `b: MyBox<String>` |
| **Deref coercion ở vị trí tham số có kiểu đã biết** | `&T` được ép thành `&U` khi `T: Deref<Target = U>` (và `&mut` tương tự với `DerefMut`) | `takes_str(&b)` với `fn takes_str(&str)` |

Chạy thật: `mb.len() == 5`, `takes_str(&mb) == 5`; sau `mb.push_str("!!")` (qua `DerefMut`) thì `*mb == "hello!!"`; chuỗi nhiều tầng `MyBox<MyBox<String>>` truyền vào `&str` cũng được ép đúng (`takes_str(&bb) == 2`).

```mermaid
flowchart LR
    A["&MyBox&lt;MyBox&lt;String&gt;&gt;"] -->|Deref| B["&MyBox&lt;String&gt;"] -->|Deref| C["&String"] -->|Deref| D["&str"]
```

### 4.2 Deref coercion **không** chạy ở đâu?

Ở vị trí **generic bound**, compiler không biết ép sang kiểu nào nên **không** coercion. Lỗi thật:

```rust
fn needs_string<S: Into<String>>(s: S) -> String { s.into() }
let b = B(String::from("a"));            // B<T> có Deref
needs_string(b);                          // E0277: String: From<B<String>> is not satisfied
```

Cách sửa: truyền `&*b` / `(*b).clone()` tường minh, hoặc nhận `&str` thay vì generic.

### 4.3 Anti-pattern: "Deref polymorphism"

```rust
// ĐỪNG: giả "kế thừa" để dùng lại method của kiểu bên trong
struct AdminUser(User);
impl Deref for AdminUser { type Target = User; fn deref(&self) -> &User { &self.0 } }
```

Vấn đề: `Deref` khiến **mọi** method của `User` lọt vào API của `AdminUser` (kể cả cái bạn không muốn lộ), phá vỡ tính đóng gói, và hành vi trait/generic không "kế thừa" theo (như mục 4.2). Thay bằng: **composition + method ủy thác tường minh**, hoặc `impl AsRef<User>`, hoặc một trait chung. `Deref` chỉ dành cho kiểu **sở hữu/bọc một giá trị và có ý nghĩa là con trỏ tới nó** (`Box`, `Rc`, `Arc`, `String`→`str`, `Vec<T>`→`[T]`, guard của `Mutex`).

---

## 5. Khi nào NÊN và KHÔNG NÊN overload operator

**Nên:** khi type của bạn có ngữ nghĩa toán học/tập hợp tự nhiên — vector, matrix, tiền tệ, khoảng thời gian (`Duration + Duration`), smart pointer.

**Không nên:** overload `+` để làm việc gì đó không liên quan đến "cộng" theo trực giác (nguyên tắc *principle of least surprise* — người đọc code thấy `a + b` phải đoán đúng nó làm gì mà không cần xem implementation).

Checklist trước khi overload:
- [ ] Phép toán có **đúng nghĩa toán học** (kết hợp, giao hoán nếu người đọc kỳ vọng)?
- [ ] Có **hành vi lỗi rõ ràng** (tràn số, chia cho 0) — không panic bất ngờ?
- [ ] Có thể thay bằng **method có tên** (`a.merge(b)`, `path.join(x)`) rõ hơn?

---

## 6. Liên hệ với `PartialEq`/`PartialOrd` (đã học ở Bài 3c)

`==`, `<`, `>` cũng là operator overloading — nhưng qua `PartialEq`/`PartialOrd` chứ không phải `std::ops::Add`-style. Điểm chung: hầu hết operator trong Rust đều là **cú pháp đường (syntax sugar) cho một trait method cụ thể**.

> [!warning] Đính chính (21–22/12/2026)
> Bản cũ của bài viết "tất cả operator trong Rust, không ngoại lệ, đều là cú pháp đường cho trait method". **Phát biểu này chưa chính xác:**
> - Với **kiểu nguyên thủy** (`i32 + i32`, `f64 * f64`…) phép toán do **compiler xử lý trực tiếp**; các impl `Add for i32`… trong std tồn tại để dùng trong code generic (`T: Add`).
> - Một số toán tử **không overload được**: `&&`, `||` (đoản mạch, chỉ nhận `bool` — thử `F(true) && F(false)` cho `E0308` thật), gán `=`, `&`/`&mut` (lấy tham chiếu), `as`, và `?` trên kiểu của bạn (theo kiến thức nền, trait `Try` vẫn unstable — **chưa tra lại tới 1.100**).
> - `*x` trên **tham chiếu `&T`** là built-in; `Deref` chỉ ảnh hưởng kiểu bạn tự cài.

---

## 7. Cheat Sheet

| Operator | Trait | Method |
|---|---|---|
| `a + b` | `Add` | `add` |
| `a - b` | `Sub` | `sub` |
| `a * b`, `a / b`, `a % b` | `Mul`, `Div`, `Rem` | `mul`, `div`, `rem` |
| `-a` | `Neg` | `neg` |
| `!a` | `Not` | `not` |
| `a & b`, `a \| b`, `a ^ b` | `BitAnd`, `BitOr`, `BitXor` | `bitand`, `bitor`, `bitxor` |
| `a << b`, `a >> b` | `Shl`, `Shr` | `shl`, `shr` |
| `a += b`, `-=`, `*=`… | `AddAssign`, `SubAssign`, `MulAssign`… | `add_assign`, … (nhận `&mut self`) |
| `a[i]` | `Index` | `index` |
| `a[i] = x` | `IndexMut` | `index_mut` |
| `*a` | `Deref` | `deref` |
| `*a = x` | `DerefMut` | `deref_mut` |
| `a == b` | `PartialEq` | `eq` |
| `a < b` | `PartialOrd` | `partial_cmp` |

---

## 8. Thực chiến PDMS: số tiền & trang tài liệu

**Tiền tệ không tràn im lặng.** Số học số nguyên **panic khi tràn ở build debug nhưng quấn vòng (wrap) ở build release** (mặc định, trừ khi bật `overflow-checks`) — một bẫy lớn cho ứng dụng ngân hàng. Dùng newtype với phép cộng **kiểm tra tường minh**:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Cents(u64);

impl Add for Cents {
    type Output = Cents;
    fn add(self, o: Cents) -> Cents {
        Cents(self.0.checked_add(o.0).expect("tràn số tiền"))   // luôn kiểm tra, mọi profile
    }
}
// Cents(150) + Cents(275) → hiển thị 4.25 (qua Display ở Bài 3c);  Cents(u64::MAX) + Cents(1) → panic
```

Chạy thật: `Cents(150) + Cents(275)` in `4.25`, `Cents(5) < Cents(6)` là `true`, và `Cents(u64::MAX) + Cents(1)` panic đúng như mong muốn (bắt bằng `catch_unwind` trong test).

> [!tip] Panic hay `Result`?
> `a + b` không trả `Result`. Với hệ thống **không được phép sập** khi tràn, đừng overload `+`: cung cấp `Cents::checked_add(self, o) -> Option<Cents>` / `try_add -> Result` và dùng nó tường minh. Overload `+` chỉ khi panic là hành vi chấp nhận được.

**`Index<Range<usize>>` cho danh sách trang** (`Pages`) cho phép `&pages[1..3]` trả slice không copy — hữu ích khi cắt lô hồ sơ cần xử lý song song.

---

## 9. Java / Go mapping

| Khái niệm | Java | Go | Rust |
|---|---|---|---|
| Overload toán tử | Không (trừ `String +`); dùng `BigDecimal.add()` | Không | Có, qua `std::ops` |
| `a[i]` trên kiểu tự định nghĩa | Không (`.get(i)`) | Không (chỉ built-in array/slice/map) | `Index`/`IndexMut` |
| Số học tràn | `int` wrap im lặng; `Math.addExact` ném `ArithmeticException` | wrap im lặng | debug: panic, release: wrap; `checked_*`/`wrapping_*`/`saturating_*` tường minh |
| "Con trỏ thông minh" tự bóc | Reference tự động, không có khái niệm tương ứng | Con trỏ `*T` tự bóc khi gọi method (`p.Field`) | `Deref` + auto-deref / deref coercion |
| Kế thừa dùng lại method | `extends` | struct embedding | **Không** có kế thừa; dùng composition (đừng lạm dụng `Deref`) |
| Số + đơn vị | thường `double` thuần | `time.Duration` là kiểu riêng | newtype + `Add`/`Mul` với `Output` khác kiểu |

> [!info] Go: embedding vs Deref
> Struct embedding của Go "đẩy" method của kiểu nhúng lên kiểu ngoài — dễ khiến người ta nghĩ `Deref` là tương đương. Không phải: Rust coi đó là anti-pattern; hãy ủy thác tường minh.

---

## 10. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi compiler | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0369: cannot add V to V` | Chưa `impl Add` | Cài `Add` (hoặc dùng method có tên) |
| `E0369: cannot add &V to &V` | Chỉ cài `Add for V`, chưa cài cho `&V` | `impl Add for &V` hoặc `*a + *b` (nếu `Copy`) |
| `E0382: borrow of moved value: a` sau `a + b` | `add(self, …)` move `a` (non-`Copy`) | Derive `Copy`, hoặc cài `Add` cho `&V`, hoặc `a.clone() + b` |
| `E0308: mismatched types` khi `M(1.0) + 2.0` (gợi ý: *try wrapping the expression in M*) | `Add` chỉ nhận `M`, không nhận `f64` | `impl Add<f64> for M` hoặc bọc `M(2.0)` |
| `E0368: binary assignment operation += cannot be applied to type V` | Chỉ có `Add`, thiếu `AddAssign` | Cài `AddAssign` (hoặc viết `a = a + b`) |
| `E0594: cannot assign to data in an index of M` (+ gợi ý *`IndexMut` is required*) | Thiếu `IndexMut` | Cài `IndexMut` |
| `E0117: only traits defined in the current crate can be implemented…` (`impl Add<i32> for Vec<i32>`) | Orphan rule | Newtype của bạn |
| `E0053: method add has an incompatible type for trait` | Trả kiểu khác `Self::Output` | Khớp `type Output`/chữ ký (compiler gợi ý đúng) |
| `E0308` khi `F(true) && F(false)` | `&&`/`||` chỉ nhận `bool`, không overload được | Viết method `and()`; hoặc dùng `&` qua `BitAnd` (không đoản mạch) |
| `E0277: String: From<B<String>> is not satisfied` | Deref coercion **không** chạy ở generic bound | Truyền `&*b`/`(*b).clone()`; hoặc nhận `&str` |

> [!bug] Cạm bẫy "đoản mạch"
> `BitAnd`/`BitOr` (`&`, `|`) **không đoản mạch** như `&&`/`||`: cả hai vế luôn được tính. Đừng dùng chúng để thay logic có side-effect.

---

## 11. Performance

Không có benchmark ở bài này nên không có con số. Mô hình chi phí:

- Toán tử overload là **lời gọi hàm bình thường**, thường được **inline** ở build release — không có chi phí động (không dispatch ảo, không cấp phát) trừ khi bạn tự làm trong hàm.
- Truyền `self` theo giá trị: với kiểu nhỏ `Copy` (vector 2D, `Cents`) → rẻ. Với kiểu lớn (ma trận lớn), cài toán tử cho **`&T`** để tránh move/copy cả khối.
- `Deref`/coercion xảy ra **hoàn toàn ở compile-time**; không có chi phí runtime riêng. Chi phí đến từ chính con trỏ (`Rc` đếm tham chiếu, `Arc` atomic, `Mutex` guard).
- `checked_add` thêm một nhánh kiểm tra tràn — rất rẻ; chênh lệch cụ thể phải **đo bằng `criterion`/`divan`** trên tải thật. Trong release không bật `overflow-checks`, phép `+` trên số nguyên **không kiểm tra** tràn.
- Chuỗi `a + b + c` với kiểu non-`Copy` tạo các giá trị trung gian; dùng toán tử gán (`+=`) để cập nhật tại chỗ khi cần tránh cấp phát (ví dụ `String +=`).

---

## 12. Modern Rust note

- **Không có thay đổi cú pháp** của `std::ops` giữa các edition; bài này đúng cho 2021 và 2024.
- Khi tự cài `Add` cho nhiều tổ hợp (`V+V`, `V+&V`, `&V+V`, `&V+&V`), boilerplate lớn: dùng macro nội bộ hoặc crate sinh code (vd. `derive_more`, `num-traits`). **Chưa tra phiên bản** — chỉ dùng khi thật sự cần.
- Trong code đơn vị đo nghiêm túc, cân nhắc crate chuyên dụng (vd. `uom`) thay vì tự cài từng phép; chưa kiểm tra tình trạng bảo trì hiện tại.
- Ghi nhớ: `+`, `+=`… trên số nguyên chuẩn có thể **panic ở debug, wrap ở release** — dùng `checked_*`/`saturating_*`/`wrapping_*` có chủ đích; xem profile `overflow-checks` trong [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b]].

---

## 13. Bài tập

### Tầng 1 — Nhớ
1. Toán tử `a += b` ứng với trait nào? Có tự có nếu bạn đã `impl Add` không?
2. Phân biệt `Index` và `IndexMut`. Vì sao `index` trả `&Output` mà không phải `Output`?
3. Nêu 2 toán tử **không** overload được trong Rust.

### Tầng 2 — Hiểu
4. Giải thích vì sao `a + b` với `a: String`-like non-`Copy` làm `a` không dùng được sau đó. Có 2 cách sửa — nêu cả hai.
5. Vẽ chuỗi deref coercion từ `&Rc<String>` đến `&str` (mỗi bước dùng `Deref` của kiểu nào?).
6. Vì sao `impl Mul<Vector2D> for f64` hợp lệ còn `impl Add<i32> for Vec<i32>` thì không?

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Implement `Sub` và `Mul<f64>` (scalar multiplication) cho `Vector2D` ở trên.
8. *(bài tập gốc)* Viết một wrapper `struct Meters(f64)` và implement `Add` sao cho `Meters(1.0) + Meters(2.0) == Meters(3.0)`, rồi thử implement `Mul<Meters> for Meters` trả về một `struct SquareMeters(f64)` để thấy `Output` khác kiểu input.
9. Cài `AddAssign` và `Sum` cho `Cents`; viết test: tổng 1 triệu `Cents(1)` đúng, và `Cents(u64::MAX) + Cents(1)` panic (dùng `#[should_panic]`).
10. Viết `Matrix` có `Index<(usize, usize)>` + `IndexMut`, thêm `get(r, c) -> Option<&f64>` an toàn; so sánh khi truy cập vượt biên.
11. Chứng minh Deref polymorphism gây hại: cho `AdminUser(User)` impl `Deref<Target=User>`; thêm method `User::delete()`; quan sát `admin.delete()` biên dịch được. Viết lại bằng composition + ủy thác tường minh chỉ phơi ra method cần thiết.

<details>
<summary>Gợi ý đáp án</summary>

1. `AddAssign` (`add_assign(&mut self, rhs)`); **không** tự có — phải cài riêng.
2. `Index` cho đọc, `IndexMut` cho ghi. Trả tham chiếu vì phần tử đã tồn tại trong container; trả giá trị sẽ buộc copy/move.
3. `&&`, `||` (và `=`, `as`, `&`/`&mut`).
4. `add(self, …)` nhận ownership ⇒ move. Sửa: derive `Copy` (nếu hợp lý) hoặc cài `Add` cho `&T` / `.clone()`.
5. `&Rc<String>` →(`Deref` của `Rc`)→ `&String` →(`Deref` của `String`)→ `&str`.
6. Orphan rule: có ít nhất một kiểu **local** xuất hiện (`Vector2D` làm tham số trait) vs không có kiểu local nào.
7. Xem mục 2.1.
8. Xem mục 2.4.
9. `impl AddAssign for Cents { fn add_assign(&mut self, o: Cents) { *self = *self + o; } }`; `impl Sum for Cents { fn sum<I: Iterator<Item = Cents>>(it: I) -> Self { it.fold(Cents(0), |a, b| a + b) } }`.
10. `get` dùng `self.data.get(r * self.cols + c)`; **lưu ý**: chỉ số hàng/cột vượt biên có thể vẫn nằm trong `data` — kiểm tra `c < self.cols` tường minh.
11. Composition: `struct AdminUser { user: User }` + `fn name(&self) -> &str { self.user.name() }`.
</details>

### Tự kiểm tra
- [ ] Tôi giải thích được `a + b` desugar thành gì và vì sao nó move `a`, `b`.
- [ ] Tôi biết khi nào cần cài toán tử cho `&T` và vì sao `Add` không tự có `AddAssign`.
- [ ] Tôi phân biệt được auto-deref (method) và deref coercion (tham số), và biết nó không chạy ở generic bound.
- [ ] Tôi tránh được Deref polymorphism và biết khi nào **không** nên overload `+`.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c: Standard Traits & Conversions]] · → [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4: Error Handling & Collections]]
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: Smart Pointers]] — `Box`/`Rc`/`Arc` dựa vào `Deref`
- [[Rust-Zero-To-Hero/Bai-46-Pointer-Mental-Model|Bài 46: Pointer Mental Model]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
