---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
tags: [rust, lifetimes, borrow-checker, zero-copy, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-1-Ownership-Mindset, Bai-2-Borrowing-Multi-threading, Bai-3-Struct-Enum-Trait]
---

# Bài 5: Lifetimes — Khi Compiler Hỏi "Mượn Bao Lâu?"

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024** (kể cả các thông báo lỗi). Hai điểm phụ thuộc edition: **`impl Trait` ở vị trí trả về tự bắt lifetime** (Edition 2024, xem mục 10 và [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]]) và `thread::scope` (std, ổn định từ 1.63). Borrow checker dạng NLL đã là mặc định từ lâu; **Polonius** (bản kế nhiệm) chưa là mặc định — hạn chế ở mục 12.4 đã **kiểm chứng còn tồn tại trên 1.97**.

> [!abstract] Mục tiêu học
> 1. Hiểu lifetime là **tên gọi cho một vùng mã nguồn mà tham chiếu còn hợp lệ**, chỉ tồn tại lúc biên dịch, và đọc/viết được chú thích `'a`.
> 2. Biết **3 luật elision** — khi nào *không* phải viết lifetime, khi nào bắt buộc.
> 3. Phân biệt `&'static T` với `T: 'static`; hiểu vì sao `thread::spawn`/Tokio đòi `'static` và `thread::scope` nới lỏng điều đó.
> 4. Thiết kế **parser zero-copy** (tham chiếu vào buffer gốc) và biết khi nào nên chuyển sang kiểu **owned**.
> 5. Đọc được các lỗi `E0106`, `E0597`, `E0515`, `E0373`, `E0310`, `E0716` và lỗi "lifetime may not live long enough".
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-1-Ownership-Mindset|Bài 1: Ownership]], [[Rust-Zero-To-Hero/Bai-2-Borrowing-Multi-threading|Bài 2: Borrowing]].

Chào Chuyên gia Java. Đây là topic khiến nhiều người bỏ cuộc với Rust. Nhưng với background của bạn, có một cách nhìn rất thực tế: **Lifetime là cách compiler hỏi một câu hỏi mà Java runtime thường chỉ phát hiện lúc crash.**

---

## 1. Bức tranh lớn

```mermaid
flowchart LR
    subgraph Scope_owner["Vùng sống của chủ sở hữu (String)"]
        direction LR
        O1["let s = String::from(..)"] --> O2["... s còn sống ..."] --> O3["s bị drop"]
    end
    subgraph Scope_ref["Vùng sống của tham chiếu"]
        direction LR
        R1["let r = &s"] --> R2["... r được dùng ..."] --> R3["lần dùng cuối của r"]
    end
    Scope_ref -. "phải nằm TRỌN trong" .-> Scope_owner
```

Quy tắc duy nhất mà borrow checker kiểm: **vùng sống của tham chiếu phải nằm trọn trong vùng sống của dữ liệu mà nó trỏ tới.** Lifetime annotation (`'a`) chỉ là cách bạn **đặt tên** cho các vùng ấy để nói với compiler mối quan hệ giữa chúng — khi chữ ký hàm có nhiều tham chiếu và compiler không tự suy ra được.

Ba sự thật nền tảng:
1. **Lifetime chỉ tồn tại lúc biên dịch** — bị xóa hoàn toàn khi sinh mã; **không có chi phí runtime** và không thay đổi hành vi chương trình, chỉ quyết định chương trình có **được phép** biên dịch hay không.
2. **Annotation không kéo dài thời gian sống** của dữ liệu; nó chỉ *mô tả* mối quan hệ đã có (và để compiler kiểm chứng).
3. **Compiler không đọc thân hàm của hàm khác** để suy lifetime — nó chỉ tin **chữ ký**. Vì vậy chữ ký là "hợp đồng".

---

## 2. Vấn đề Lifetime Giải Quyết

### Java: Vấn đề ẩn
```java
public String getDangerousRef() {
    StringBuilder sb = new StringBuilder("hello");
    return sb.toString(); // OK vì GC giữ object sống
}
// Trong Java, GC đảm bảo object không bị xóa khi còn reference.
// Nhưng cost: GC phải chạy liên tục để track.
```

### Rust: Tường minh hóa vấn đề
```rust
fn dangerous() -> &str {        // LỖI: trả về reference vào gì?
    let s = String::from("hello");
    &s                          // s bị drop ở đây → dangling reference
}
// Rust từ chối compile. Java runtime sẽ để nó qua, rồi GC xử lý.
```

> [!note] Thông báo lỗi thật (chạy trên 1.97.0)
> Với đoạn trên, compiler dừng **sớm hơn** ở `E0106: missing lifetime specifier` — *"this function's return type contains a borrowed value, but there is no value for it to be borrowed from"*, gợi ý: *"instead, you are more likely to want to return an owned value"*. Nếu "thử cho qua" bằng `-> &'static str` hoặc nhận tham số, lỗi mới chuyển thành **`E0515: cannot return reference to local variable s`** (*returns a reference to data owned by the current function*). Cả hai chặn cùng một bug: tham chiếu treo.

**Lifetime annotation là cách bạn nói với compiler:** "Tôi đảm bảo reference này sống ít nhất bằng thời gian của X."

> [!info] Khác biệt với `String.substring` của Java
> Từ Java 7u6, `substring` **sao chép** dữ liệu — an toàn nhưng tốn cấp phát. `&s[a..b]` của Rust là **view không sao chép** vào buffer gốc; lifetime chính là thứ làm cho view đó an toàn. Đây là gốc của parser *zero-copy* ở mục 9.

---

## 3. Syntax Cơ Bản

```rust
// 'a là lifetime parameter — đọc là "tick a"
fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() > y.len() { x } else { y }
}
```

**Đọc như thế nào:** "Hàm `longest` nhận hai string slice có cùng lifetime `'a`, và trả về một string slice sống ít nhất bằng `'a`."

Compiler không quan tâm `'a` là bao lâu — nó chỉ cần biết **mối quan hệ** giữa các lifetimes.

```rust
fn main() {
    let string1 = String::from("long string");
    let result;
    {
        let string2 = String::from("xy");
        result = longest(string1.as_str(), string2.as_str());
        println!("{}", result); // OK: result dùng trong scope string2 còn sống
    }
    // println!("{}", result); // LỖI: string2 đã chết, result có thể trỏ vào rác
}
```

Thực tế: `'a` được compiler chọn là **phần giao** (ngắn hơn) của hai tham số — nên kết quả chỉ hợp lệ trong vùng `string2` còn sống. Bỏ comment dòng cuối sẽ cho **`E0597: s2 does not live long enough`** (đã chạy thật).

Nếu quên annotation: `fn longest(x: &str, y: &str) -> &str` ⇒ `E0106` với gợi ý rõ ràng *"the signature does not say whether it is borrowed from `x` or `y`"* — compiler **không đoán** vì thân hàm có thể trả `x` hoặc `y`.

### 3.1 Annotation là một lời cam kết hai chiều

```rust
// Kết quả CHỈ phụ thuộc x — y có lifetime riêng, không ràng buộc kết quả
fn pick_first<'a, 'b>(x: &'a str, _y: &'b str) -> &'a str { x }

// Nếu thân hàm trả y mà chữ ký hứa 'a:
fn pick<'a, 'b>(x: &'a str, y: &'b str) -> &'a str { y }
// error: lifetime may not live long enough
//   function was supposed to return data with lifetime 'a but it is returning data with lifetime 'b
//   help: consider adding the following bound: 'b: 'a
```

`'b: 'a` đọc là "**`'b` sống ít nhất bằng `'a`**" (outlives). Đây là **ràng buộc lifetime**, tương tự `T: Trait`.

---

## 4. Lifetime Trong Struct

Khi struct giữ một reference, bạn phải khai báo lifetime:

```rust
// Struct này không sở hữu string — nó mượn từ đâu đó
struct Excerpt<'a> {
    content: &'a str,
}

impl<'a> Excerpt<'a> {
    fn level(&self) -> i32 { 3 }
    
    fn announce(&self, announcement: &str) -> &str {
        println!("Attention: {}", announcement);
        self.content // lifetime của output = lifetime của &self
    }
}

fn main() {
    let novel = String::from("Call me Ishmael. Some years ago...");
    let first_sentence = novel.split('.').next().unwrap();
    
    let excerpt = Excerpt { content: first_sentence };
    // excerpt không thể outlive novel
}
```

**Java analog:** Không có trực tiếp. Gần nhất là khi một inner class giữ reference đến outer object — nhưng Java không enforce điều này tại compile time.

Thiếu `<'a>` ở struct: `struct S { r: &str }` ⇒ `E0106: missing lifetime specifier` (đã chạy thật).

### 4.1 Hai cách trả tham chiếu từ method — khác nhau rất lớn

```rust
impl<'a> Excerpt<'a> {
    fn announce(&self, _: &str) -> &str   { self.content }   // (A) kết quả gắn với &self  (elision rule 3)
    fn content_a(&self) -> &'a str        { self.content }   // (B) kết quả gắn với 'a — sống BẰNG dữ liệu gốc
}
```

(A) khóa `self` chừng nào kết quả còn dùng; (B) **không khóa** `self`, kết quả sống đến hết vùng của chuỗi gốc. Hệ quả thực tế với parser: nếu `next_token(&mut self) -> &str` (kiểu A) thì **không thể giữ hai token cùng lúc** — lỗi **`E0499: cannot borrow p as mutable more than once`** (đã chạy thật) vì token đầu vẫn đang mượn `p`. Đổi thành `-> Option<&'a str>` (kiểu B) thì giữ bao nhiêu token tùy ý (mục 9).

> [!tip] Quy tắc thiết kế
> Method của struct giữ `&'a T` mà trả dữ liệu **xuất phát từ `'a`** → trả `&'a …` (đừng để elision gắn nó vào `&self` một cách vô tình).

### 4.2 Nhiều lifetime trong một struct

```rust
struct StrSplit<'a, 'd> { rest: Option<&'a str>, delim: &'d str }   // phần tử trả ra sống 'a; delim chỉ cần sống đến lúc dùng
```

Tách `'a` và `'d` để `Item = &'a str` **không bị kéo ngắn** theo delimiter (ví dụ delimiter là chuỗi tạm). Lời giải đầy đủ bài tập `StrSplit` ở mục 17.

---

## 5. Lifetime Elision — Khi Compiler Tự Suy

Trong nhiều trường hợp, bạn **không cần viết lifetime annotation** vì compiler áp dụng 3 rules tự động:

**Rule 1:** Mỗi input reference nhận một lifetime riêng.
```rust
fn foo(x: &str, y: &str) → foo<'a>(x: &'a str, y: &'b str)
```

**Rule 2:** Nếu chỉ có 1 input lifetime, output dùng lifetime đó.
```rust
fn first_word(s: &str) -> &str  // compiler hiểu: -> &'same str
```

**Rule 3:** Nếu có `&self` hoặc `&mut self`, output dùng lifetime của self.
```rust
impl Excerpt<'_> {
    fn content(&self) -> &str { self.content } // OK, rule 3 applies
}
```

**Khi nào phải viết explicit:** Khi compiler báo lỗi, hoặc khi function có nhiều input references và output có thể đến từ bất kỳ input nào.

Bảng quyết định nhanh:

| Chữ ký | Cần viết lifetime? | Lý do |
|---|---|---|
| `fn f(s: &str) -> &str` | Không | Rule 2 |
| `fn f(&self, k: &str) -> &str` | Không | Rule 3 — kết quả gắn `&self` (đúng ý, hoặc không?) |
| `fn f(x: &str, y: &str) -> &str` | **Có** | Hai input, không `self` → `E0106` |
| `fn f() -> &str` | **Có** (thường là sai thiết kế) | Không có input để mượn |
| `struct S { r: &str }` | **Có** (`S<'a>`) | Struct không có elision |
| `impl S<'_> { … }` | Không | `'_` = "lifetime ẩn danh" |

`'_` là **lifetime ẩn danh**: "có một lifetime ở đây nhưng tôi không cần đặt tên". Dùng được ở `impl Excerpt<'_>`, `-> Cow<'_, str>`, `-> Option<LogLine<'_>>` (xem mục 9).

> [!bug] Rule 3 đôi khi gắn sai
> `fn f(&self, k: &str) -> &str` mặc định gắn kết quả với `&self`, kể cả khi thân hàm thực ra trả dữ liệu từ `k`. Khi gặp lỗi lạ ("borrowed value does not live long enough" ở người gọi), hãy kiểm tra elision có gắn sai nguồn không và viết `-> &'k str` tường minh.

---

## 6. `'static` Lifetime

```rust
let s: &'static str = "I live forever";
```

`'static` nghĩa là reference sống suốt thời gian chạy của chương trình. Hai nguồn chính:
- String literals (nằm trong binary)
- Data được `leak()` ra khỏi Heap

**Trong Axum web apps:** Bạn sẽ thấy `'static` trong trait bounds:
```rust
// Handler phải 'static vì Tokio có thể chạy nó trên bất kỳ thread nào
async fn handler() -> impl IntoResponse { ... }
// Axum yêu cầu Handler: 'static — đây là lý do không thể pass &local_var vào handler
```

### 6.1 Hai nghĩa của `'static` — nguồn nhầm lẫn lớn nhất

| Cách viết | Nghĩa | Ví dụ |
|---|---|---|
| `&'static T` | **Tham chiếu** hợp lệ suốt chương trình | `"literal"`, `Box::leak(…)` (đã chạy thật: `let leaked: &'static str = Box::leak(String::from("leaked").into_boxed_str());`) |
| `T: 'static` | **Kiểu `T` không chứa tham chiếu ngắn hơn `'static`** — tức *tự sở hữu dữ liệu* (hoặc chỉ chứa tham chiếu `'static`) | `String`, `Vec<u8>`, `i32` đều thỏa; `&'a str` với `'a` hữu hạn thì **không** |

`T: 'static` **không** có nghĩa "sống mãi"; giá trị `String` vẫn bị drop bình thường. Nó chỉ bảo đảm "**không có gì trong `T` trỏ vào dữ liệu có thể chết trước**" — đúng điều cần khi bạn **chuyển giá trị sang thread/task khác** mà không biết nó chạy bao lâu.

Chạy thật: `needs_static(String::from("owned"))` và `needs_static(5)` đều hợp lệ với `T: 'static`.

### 6.2 Vì sao `thread::spawn` / Tokio spawn đòi `'static`?

Vì thread/task mới có thể **sống lâu hơn** hàm đang chạy. Nếu closure mượn biến cục bộ, compiler từ chối:

```rust
let v = vec![1];
std::thread::spawn(|| println!("{:?}", v));   // E0373: closure may outlive the current function, but it borrows `v`
// help: to force the closure to take ownership of `v`, use the `move` keyword
```

Hai lối ra:
1. **`move` + sở hữu** (hoặc `Arc`): chuyển ownership vào closure → thỏa `'static`.
2. **`std::thread::scope`** (std, 1.63): các thread con được **bảo đảm kết thúc trước khi scope kết thúc**, nên được phép **mượn** biến cục bộ — không cần `'static`, không cần `Arc`:

```rust
let data = vec![1, 2, 3]; let mut sum = 0;
std::thread::scope(|s| {
    s.spawn(|| println!("len {}", data.len()));                // mượn &data
    s.spawn(|| { sum = data.iter().sum::<i32>(); });           // mượn &mut sum
});
println!("{sum}");   // 6 — đã chạy thật
```

Với async/Tokio, `tokio::spawn` đòi `Future: 'static + Send` (cùng lý do) — chi tiết ở [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]] và [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]].

### 6.3 `Box<dyn Trait>` và `'static` ngầm

`Box<dyn Debug>` mặc định hiểu là `Box<dyn Debug + 'static>`. Vì vậy hàm `fn keep<T: Debug>(t: T) -> Box<dyn Debug> { Box::new(t) }` bị **`E0310: the parameter type T may not live long enough`** (*this dyn Trait has an implicit 'static lifetime bound*). Sửa: `T: Debug + 'static`, hoặc trả `Box<dyn Debug + 'a>` với `'a` thích hợp.

---

## 7. NLL — vùng sống kết thúc ở **lần dùng cuối**, không phải cuối khối `{}`

Từ Rust 2018, borrow checker (**NLL — Non-Lexical Lifetimes**) tính vùng sống theo **luồng điều khiển**: một tham chiếu "chết" ngay sau lần dùng cuối. Vì vậy:

```rust
let mut v = vec![1, 2, 3];
let first = &v[0];
println!("{first}");     // lần dùng cuối của first
v.push(4);               // OK — first không còn được dùng
println!("{:?}", v);     // [1, 2, 3, 4]
```

(Đã chạy thật.) Nếu thêm `println!("{first}")` **sau** `v.push(4)` thì lỗi `E0502` — vì khi đó `first` còn sống qua `push` (có thể tái cấp phát). Điều này nghĩa là: **đừng gắn lifetime theo "khối", hãy theo "lần dùng cuối"**.

---

## 8. Subtyping, outlives, và HRTB (đủ dùng)

| Khái niệm | Ý nghĩa | Ví dụ |
|---|---|---|
| `'long: 'short` | `'long` sống ít nhất bằng `'short` | `fn f<'a, 'b: 'a>(…)` |
| `T: 'a` | mọi tham chiếu bên trong `T` sống ≥ `'a` | `struct Ref<'a, T: 'a>` (ngày nay thường tự suy) |
| **Subtyping** | `&'long T` dùng được ở chỗ cần `&'short T` (tham chiếu **co biến** theo lifetime) | truyền `&'static str` vào hàm nhận `&'a str` |
| **HRTB** `for<'x>` | "đúng với **mọi** lifetime `'x`" | closure nhận tham chiếu rồi trả tham chiếu từ chính nó |

Ví dụ HRTB đã chạy thật: `fn apply<F>(f: F) -> usize where F: for<'x> Fn(&'x str) -> &'x str { f("hello world").len() }` với closure `|s| s.split(' ').next().unwrap()`. Bình thường bạn **không phải viết `for<'x>`** — nó xuất hiện khi dùng bound `Fn(&str) -> &str` (elision tự mở rộng thành HRTB). Nhưng closure **không tự suy** lifetime dạng này: `let f = |s: &str| s;` dùng hai lần với hai tham chiếu khác nhau sẽ bị *lifetime may not live long enough* (đã chạy thật) — hãy truyền closure thẳng vào hàm có bound `Fn(&str) -> &str`, hoặc khai báo bằng hàm.

---

## 9. Parser/Tokenizer zero-copy — ứng dụng lifetime mạnh nhất

Mục tiêu: tách token từ một buffer lớn **không cấp phát** — mọi token là `&str` trỏ vào buffer gốc.

```rust
struct Parser<'a> { src: &'a str, pos: usize }

impl<'a> Parser<'a> {
    fn new(src: &'a str) -> Self { Parser { src, pos: 0 } }

    // Trả &'a str: token sống bằng input, KHÔNG bị khóa bởi &mut self
    fn next_token(&mut self) -> Option<&'a str> {
        let rest = &self.src[self.pos..];
        let rest_trim = rest.trim_start();
        if rest_trim.is_empty() { return None; }
        let start = self.pos + (rest.len() - rest_trim.len());
        let end = rest_trim.find(' ').map_or(self.src.len(), |i| start + i);
        self.pos = end;
        Some(&self.src[start..end])
    }
}

let text = String::from("GET /docs 200");
let mut p = Parser::new(&text);
let a = p.next_token().unwrap(); let b = p.next_token().unwrap(); let c = p.next_token().unwrap();
// a="GET", b="/docs", c="200", rồi p.next_token() == None   — giữ cả 3 token cùng lúc OK
```

### 9.1 Ví dụ PDMS: dòng log/audit zero-copy rồi chuyển thành owned

```rust
#[derive(Debug)]
struct LogLine<'a> { ts: &'a str, level: &'a str, msg: &'a str }

fn parse_log(line: &str) -> Option<LogLine<'_>> {
    let (ts, rest) = line.split_once(' ')?;
    let (level, msg) = rest.split_once(' ')?;
    Some(LogLine { ts, level, msg })          // 0 lần cấp phát: ba &str trỏ vào `line`
}

#[derive(Debug)]
struct OwnedLog { ts: String, level: String, msg: String }
impl From<LogLine<'_>> for OwnedLog {
    fn from(l: LogLine<'_>) -> Self { OwnedLog { ts: l.ts.into(), level: l.level.into(), msg: l.msg.into() } }
}

let raw = String::from("2026-12-22T10:00:00Z ERROR disk full");
let l = parse_log(&raw).unwrap();       // LogLine { ts: "2026-12-22T10:00:00Z", level: "ERROR", msg: "disk full" }
let owned: OwnedLog = l.into();         // sao chép MỘT lần khi thật sự cần giữ lâu
drop(raw);                              // buffer gốc giải phóng; `owned` vẫn dùng được
```

**Khi nào zero-copy, khi nào owned?** Xử lý **trong phạm vi một request/batch** (parse → kiểm → ghi DB) → zero-copy (rẻ). Cần **đưa qua channel/task khác, lưu cache, trả về từ hàm sống lâu** → chuyển sang owned (`String`) hoặc `Arc<str>`. Đây chính là điểm **ranh giới** mà `'static`/`Send` của mục 6 áp đặt.

---

## 10. `impl Trait` trả về và lifetime (Edition 2024)

```rust
struct Doc { words: Vec<String> }
impl Doc {
    fn words_iter(&self) -> impl Iterator<Item = &str> {      // Edition 2024: tự "bắt" lifetime của &self
        self.words.iter().map(|s| s.as_str())
    }
}
```

Chạy thật (Edition 2024) → `["x", "yy"]`. **Edition 2021** cần viết `impl Iterator<Item = &str> + '_` (hoặc `use<'_>`), nếu không gặp `E0700: hidden type captures lifetime that does not appear in bounds` (đã tái hiện ở Bài 60). Edition 2024 đổi mặc định để *bắt mọi lifetime trong phạm vi*; khi **không** muốn bắt, dùng `use<..>` (ổn định từ 1.82). Chi tiết: [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

---

## 11. Pattern Thực Tế Trong Web App

### Pattern 1: Luôn dùng owned types trong struct
```rust
// ❌ Tránh: phải mang lifetime annotation khắp nơi
struct Config<'a> {
    db_url: &'a str,
}

// ✅ Tốt hơn: owned String, không cần lifetime
struct Config {
    db_url: String,
}
```

### Pattern 2: Dùng `&str` trong function parameters, `String` khi return/store
```rust
fn greet(name: &str) -> String {         // input mượn, output sở hữu
    format!("Hello, {}!", name)
}
```

### Pattern 3: Trong Axum extractors, lifetime được handle bởi framework
```rust
async fn create_user(
    State(pool): State<PgPool>,          // Arc clone internally
    Json(payload): Json<CreateUserDto>,  // owned, deserialized
) -> impl IntoResponse { ... }
```

### Pattern 4 (mới): Cache trả tham chiếu — coi chừng giới hạn của NLL

```rust
impl Cache {
    fn get_or_load(&mut self, k: &str) -> &String {
        self.m.entry(k.to_string()).or_insert_with(|| format!("loaded:{k}"))   // ✅ dùng entry: 1 lần mượn
    }
}
```

---

## 12. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0106: missing lifetime specifier` (hàm trả `&str`, không có input / hai input) | Không có/không rõ nguồn mượn | Trả owned `String`; hoặc thêm `<'a>` đúng nguồn |
| `E0106` ở `struct S { r: &str }` | Struct giữ tham chiếu không khai báo lifetime | `struct S<'a> { r: &'a str }` hoặc dùng `String` |
| `E0515: cannot return reference to local variable s` | Trả tham chiếu vào biến cục bộ | Trả owned; hoặc nhận buffer từ ngoài |
| `E0597: s2 does not live long enough` | Tham chiếu sống lâu hơn dữ liệu | Kéo dài scope dữ liệu, hoặc copy/owned |
| `E0716: temporary value dropped while borrowed` (`String::from("abc").as_str()`) | Mượn từ giá trị tạm bị drop cuối câu lệnh | `let s = String::from("abc"); let r = s.as_str();` |
| `E0373: closure may outlive the current function` | `thread::spawn` mượn biến cục bộ | `move` + sở hữu/`Arc`, hoặc `thread::scope` |
| `E0310: the parameter type T may not live long enough` | `dyn Trait` ngầm `'static` | `T: 'static` hoặc `Box<dyn Trait + 'a>` |
| `lifetime may not live long enough` (+ *consider adding `'b: 'a`*) | Thân hàm trả dữ liệu có lifetime ngắn hơn chữ ký hứa | Sửa chữ ký cho đúng nguồn, hoặc thêm bound outlives |
| `E0499: cannot borrow p as mutable more than once` (giữ 2 token từ `next(&mut self) -> &str`) | Kết quả bị gắn với `&mut self` (elision rule 3) | Trả `&'a str` (mục 4.1) |
| `E0502` (`let f = c.first(); c.add(); use(f)`) | Kết quả method mượn cả `c` | Copy giá trị ra / kết thúc dùng `f` trước |
| `E0505: cannot move out of d because it is borrowed` (struct tự-tham-chiếu `S { r: &d, data: d }`) | **Struct tự tham chiếu** không biểu diễn được bằng lifetime | Tách dữ liệu & view; dùng chỉ số/`Range`; hoặc `Pin` + crate chuyên dụng (xem Bài 21) |
| `E0502` ở `if let Some(v) = m.get(k) { return v; } m.insert(...); &m[k]` | **Giới hạn của NLL:** borrow có điều kiện được *trả ra* bị coi là sống đến cuối hàm (bài toán mà Polonius sẽ giải; vẫn còn trên 1.97) | Dùng `entry()` / `contains_key` rồi tra lại / cấu trúc lại để mượn không điều kiện |

> [!bug] Đừng "lách" bằng `.clone()` quá sớm
> Khi lỗi lifetime làm bạn bực, `.clone()` luôn "chạy được" — nhưng có thể che giấu một thiết kế có thể zero-copy. Hãy tự hỏi: dữ liệu này cần sống **lâu hơn** buffer gốc không? Nếu không → mượn; nếu có → owned (đúng chỗ).

---

## 13. Java / Go mapping

| Câu hỏi | Java | Go | Rust |
|---|---|---|---|
| Reference sống bao lâu? | GC giữ đến khi hết tham chiếu | GC + *escape analysis* quyết định stack/heap | **Compiler chứng minh lúc biên dịch** |
| Trả tham chiếu vào biến cục bộ | Luôn hợp lệ (đối tượng lên heap) | Hợp lệ (biến "thoát" lên heap) | **Lỗi `E0515`** — phải trả owned hoặc mượn từ input |
| View không sao chép vào buffer | `ByteBuffer.slice()`, `subSequence` (tự quản lý) | slice `s[a:b]` dùng chung mảng nền (**có thể giữ cả mảng lớn sống**) | `&s[a..b]` + lifetime bảo đảm hợp lệ |
| Chia sẻ giữa thread | Mọi object chia sẻ được (race tự lo) | goroutine mượn biến (race tự lo) | `Send`/`Sync` + `'static` hoặc `thread::scope` |
| Dữ liệu tự tham chiếu | Dễ (object ↔ object) | Dễ | **Khó** — cần `Pin`/thiết kế lại |

> [!info] Go: slice giữ mảng lớn sống
> Một slice nhỏ của Go giữ **toàn bộ mảng nền** khỏi GC — rò rỉ bộ nhớ kinh điển. Rust không rò theo kiểu đó (tham chiếu không "kéo dài" dữ liệu), mà **báo lỗi biên dịch** nếu bạn cố giữ nó quá lâu.

---

## 14. Mental Model Cuối Cùng

| Câu hỏi | Java trả lời | Rust trả lời |
|---|---|---|
| Reference này sống bao lâu? | GC tự quản lý runtime | Compiler verify tại compile time |
| Ai chịu trách nhiệm? | GC | Owner (qua lifetime) |
| Khi nào phát hiện lỗi? | Runtime (NullPtr, etc.) | Compile time |
| Cost? | GC overhead | Zero runtime cost |

Ba câu hỏi tự hỏi khi gặp lỗi lifetime: (1) **Dữ liệu thật sự do ai sở hữu**, và nó sống đến khi nào? (2) **Tham chiếu của tôi cần sống đến khi nào?** (3) Nếu (2) dài hơn (1): **sở hữu dữ liệu** (owned/`Arc`) hay **rút ngắn tham chiếu**?

---

## 15. Performance

Không có benchmark ở bài này; mô hình chi phí:

- **Lifetime miễn phí lúc chạy** (bị xóa khi biên dịch); chi phí duy nhất là *độ phức tạp chữ ký* khi đọc/duy trì code.
- **Zero-copy** (mục 9) tránh một cấp phát + sao chép mỗi token/trường — lợi nhất ở đường nóng (parse log/CSV/JSON khối lượng lớn). Đánh đổi: dữ liệu bị **buộc** vào buffer gốc; chuyển qua task/lưu cache phải `into_owned`.
- `thread::scope` tránh `Arc` + atomic refcount khi chỉ cần chia sẻ tạm thời.
- Trả `Cow<str>` ([[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c]]) cho trường hợp "thường không sửa, đôi khi sửa".
- Đo bằng `criterion`/`divan` + `dhat` (đếm cấp phát) trước khi tối ưu; đừng đổi sang zero-copy nếu parse không phải nút thắt.

---

## 16. Modern Rust note

| Cách cũ | Cách mới | Từ |
|---|---|---|
| `-> impl Iterator<Item = &str> + '_` | `-> impl Iterator<Item = &str>` (tự bắt) | Edition 2024 |
| `Arc` + `move` để thread con mượn tạm | `std::thread::scope` | 1.63 |
| `struct Ref<'a, T: 'a>` | `struct Ref<'a, T>` (bound `T: 'a` được suy ngầm) | 2018 |
| Lifetime lexical (khối `{}`) | NLL (theo luồng điều khiển) | 2018 |
| Ràng buộc đặt tên thừa `fn f<'a>(x: &'a str) -> &'a str` | `fn f(x: &str) -> &str` (elision) | lâu đời |
| Giới hạn "problem case #3" của NLL | Polonius (chưa mặc định) | **chưa ổn định trên 1.97** — kiểm tra trước khi giả định |

---

## 17. Bài tập

### Tầng 1 — Nhớ
1. Kể tên 3 luật elision. Khi nào hàm có hai tham chiếu đầu vào **bắt buộc** phải chú thích?
2. `'static` ở `&'static str` và ở `T: 'static` khác nhau thế nào?
3. `'b: 'a` đọc như thế nào?

### Tầng 2 — Hiểu
4. Vì sao `fn dangerous() -> &str` báo `E0106` chứ không phải "dangling"? Sau khi thêm `'static`, lỗi đổi thành gì và vì sao?
5. Giải thích bằng sơ đồ vùng sống vì sao `println!("{result}")` ngoài khối trong `longest` gây `E0597`.
6. Vì sao `next_token(&mut self) -> &str` không cho giữ hai token cùng lúc còn `-> Option<&'a str>` thì được?

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Viết hàm `first_word(s: &str) -> &str` trả về từ đầu tiên trong chuỗi (split by space). Không cần annotation — tại sao?
8. *(bài tập gốc)* Viết struct `StrSplit<'a>` giữ `&'a str` và implement iterator để split theo delimiter. Viết lifetime annotation đầy đủ.
9. Viết `fn parse_kv(line: &str) -> Option<(&str, &str)>` (tách `"key=value"`) zero-copy; sau đó viết `OwnedKv` và `From` như mục 9.1.
10. Viết hàm chạy hai thread con cùng đọc một `Vec<String>` cục bộ (đếm tổng độ dài, và tìm chuỗi dài nhất) bằng `thread::scope` — **không** dùng `Arc`/`clone`.
11. Cho `fn get(m: &mut HashMap<String,String>, k: &str) -> &String` viết theo kiểu "nếu có thì trả, không thì chèn": viết bản bị `E0502`, rồi sửa bằng `entry`.
12. Biến `Parser` thành `Iterator<Item = &'a str>`; đảm bảo `collect::<Vec<_>>()` giữ được toàn bộ token.

<details>
<summary>Gợi ý đáp án</summary>

1. (1) mỗi tham chiếu đầu vào một lifetime riêng; (2) một input ⇒ output dùng nó; (3) có `&self`/`&mut self` ⇒ output dùng lifetime của self. Hai input trở lên không có `self` ⇒ bắt buộc.
2. `&'static T`: tham chiếu hợp lệ suốt chương trình. `T: 'static`: `T` không chứa tham chiếu ngắn hơn `'static` (kiểu tự sở hữu dữ liệu vẫn thỏa).
3. "`'b` sống ít nhất bằng `'a`."
4. `E0106` vì không có input để mượn — compiler chưa tới bước kiểm dangling. Với `'static`: `E0515` vì `&s` trỏ vào biến cục bộ sẽ bị drop.
5. Kết quả mang lifetime `'a` = giao của hai input; `s2` chết cuối khối nên `'a` kết thúc ở đó; dùng `result` sau đó vượt vùng sống.
6. Elision rule 3 gắn kết quả với `&mut self`, nên token đầu giữ `p` bị mượn khi gọi lần hai (`E0499`); `'a` gắn với buffer gốc, không với `p`.
7. Rule 2: chỉ một input ⇒ output tự dùng lifetime đó. `s.split(' ').next().unwrap_or("")`.
8. Xem `StrSplit<'a, 'd>` ở mục 4.2 (đã chạy thật: `"a,b,,c"` → `["a","b","","c"]`; `"a::b::c"` với `"::"` → `["a","b","c"]`).
9. `let (k, v) = line.split_once('=')?; Some((k.trim(), v.trim()))`.
10. `thread::scope(|s| { let h1 = s.spawn(|| v.iter().map(|x| x.len()).sum::<usize>()); let h2 = s.spawn(|| v.iter().max_by_key(|x| x.len())); … h1.join().unwrap() … })`.
11. Bản lỗi: `if let Some(v) = m.get(k) { return v; } m.insert(…); &m[k]`; sửa: `m.entry(k.to_string()).or_insert_with(…)`.
12. `impl<'a> Iterator for Parser<'a> { type Item = &'a str; fn next(&mut self) -> Option<&'a str> { self.next_token() } }`.
</details>

### Tự kiểm tra
- [ ] Tôi giải thích được lifetime là "vùng mà tham chiếu còn hợp lệ" và chỉ tồn tại lúc biên dịch.
- [ ] Tôi phân biệt `&'static T` với `T: 'static`, và biết lúc nào dùng `move`/`Arc` hay `thread::scope`.
- [ ] Tôi chọn đúng giữa trả `&'a T` và để elision gắn `&self`.
- [ ] Tôi quyết định được khi nào zero-copy, khi nào chuyển sang owned.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-1-Ownership-Mindset|Bài 1: Ownership]] — prerequisite
- [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6: Generics nâng cao]] — dùng lifetime + generics cùng nhau
- [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c]] — `Cow<str>`, UTF-8 slice · [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]] — binding mode
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: Async & Pin]] — struct tự tham chiếu · [[Rust-Zero-To-Hero/Bai-46-Pointer-Mental-Model|Bài 46]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] — `impl Trait` capture · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-Memory-Model]] — big picture
