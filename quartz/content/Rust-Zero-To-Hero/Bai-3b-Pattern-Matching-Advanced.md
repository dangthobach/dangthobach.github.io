---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-21
tags: [rust, pattern-matching, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-3-Struct-Enum-Trait]
---

# Bài 3b: Pattern Matching nâng cao — Khi `switch-case` của Java chỉ là trò trẻ con

> [!info] Version badge
> Ví dụ trong bài đã chạy thật trên **Rust 1.97.0, Edition 2024**. Mốc version ghi cạnh từng tính năng: let-else (1.65), exclusive range pattern `a..b` (1.80), let chains (1.88, chỉ Edition 2024). Các thay đổi về binding mode ở Edition 2024 nằm ở mục 8 và trong [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

> [!abstract] Mục tiêu học
> 1. Đọc và viết thành thạo guard, `@`, or-pattern, range, slice pattern, `let-else`, `matches!`.
> 2. Hiểu **compiler kiểm tra exhaustiveness thế nào** và vì sao nó chặn được cả một lớp bug mà Java `switch` bỏ lọt.
> 3. Hiểu **binding mode** (move / ref / ref mut) để đọc được lỗi `E0382` và các lỗi "implicitly-borrowing pattern" của Edition 2024.
> 4. Áp dụng vào mô hình sự kiện của PDMS (routing event Kafka theo trạng thái hồ sơ).
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait|Bài 3]] (enum, struct, `match` cơ bản).

Chào Chuyên gia Java, ở Bài 3 bạn đã thấy `match` cơ bản với các variant của enum. Nhưng đó chỉ là bề nổi. `match` trong Rust là một **hệ thống suy luận đầy đủ** (exhaustive pattern matching), không chỉ là switch-case với `case` nhãn. Bài này lấp đầy phần "cơ bản nhưng sống còn" mà Bài 3 đã bỏ qua — và bạn sẽ chạm vào chúng ở mọi dòng code Rust idiomatic sau này.

---

## 1. Bức tranh lớn: pattern là gì, nằm ở đâu?

**Pattern** là một "khuôn" mô tả hình dạng của giá trị. Việc *khớp* khuôn làm hai việc cùng lúc: **(1) kiểm tra** giá trị có đúng hình dạng không, **(2) bóc** (destructure) các phần của nó ra thành biến.

Điểm hay bị bỏ sót: pattern **không chỉ nằm trong `match`**. Cùng một ngôn ngữ pattern dùng ở mọi nơi bên dưới:

```mermaid
flowchart TD
    P["Ngôn ngữ pattern<br/>(literal, range, struct, tuple, slice, @, |, _ ...)"]
    P --> M["match — refutable, phải exhaustive"]
    P --> IL["if let / while let — refutable, chỉ 1 nhánh"]
    P --> LE["let ... else — refutable, else phải diverge"]
    P --> L["let / tham số hàm / for — irrefutable, phải luôn khớp"]
    P --> MM["matches! — trả bool"]
```

| Loại | Khái niệm | Ví dụ |
|---|---|---|
| **Irrefutable** | Luôn khớp, compiler chứng minh được | `let (a, b) = pair;`  `for (i, x) in v.iter().enumerate()` |
| **Refutable** | Có thể không khớp | `Some(x)`, `1..=9`, `Ok(n)` |

`let Some(x) = opt;` (refutable trong chỗ đòi irrefutable) là lỗi biên dịch — đó là lý do `let-else` ra đời (mục 5).

---

## 2. Match Guards — thêm điều kiện `if` vào từng nhánh

Java's `switch` (kể cả pattern matching switch từ Java 21) không cho bạn thêm điều kiện tùy ý vào một `case`. Rust thì có:

```rust
fn classify(n: i32) -> &'static str {
    match n {
        x if x < 0 => "âm",
        0 => "không",
        x if x % 2 == 0 => "dương chẵn",
        _ => "dương lẻ",
    }
}
```

**Lưu ý quan trọng:** guard không tính vào exhaustiveness check — compiler vẫn bắt bạn phải có nhánh `_` dự phòng vì nó không biết guard có che phủ hết case hay không.

Từ Rust 1.80, **exclusive range pattern** `a..b` cho phép viết gọn hơn và để compiler kiểm tra được, không cần guard:

```rust
fn classify(n: i32) -> &'static str {
    match n {
        i32::MIN..0 => "âm",   // không cần guard → compiler biết đã phủ hết số âm
        0 => "không",
        x if x % 2 == 0 => "dương chẵn",
        _ => "dương lẻ",
    }
}
```

> [!tip] Quy tắc chọn
> Điều kiện biểu diễn được bằng **range/literal** → đặt vào pattern (compiler kiểm tra được). Điều kiện cần **tính toán** (`x % 2 == 0`, so sánh với biến khác) → mới dùng guard.

**Guard với or-pattern:** guard áp dụng cho *cả* nhóm `|`, không phải riêng nhánh cuối:

```rust
match n {
    1 | 2 | 3 if flag => { /* chạy khi n ∈ {1,2,3} VÀ flag */ }
    _ => {}
}
```

---

## 3. `@` Bindings — vừa match pattern vừa lấy giá trị

Đây là thứ Java hoàn toàn không có. Bạn vừa kiểm tra điều kiện vừa bind biến:

```rust
enum Message {
    Hello { id: i32 },
}

fn check(msg: Message) {
    match msg {
        Message::Hello { id: id_variable @ 3..=7 } => {
            println!("id nằm trong khoảng 3-7: {}", id_variable)
        }
        Message::Hello { id: 10..=12 } => {
            println!("id trong khoảng đặc biệt, nhưng không cần lấy giá trị ra")
        }
        Message::Hello { id } => println!("id khác: {}", id),
    }
}
```

`id_variable @ 3..=7` nghĩa là: "match nếu `id` nằm trong 3..=7, VÀ đồng thời gán giá trị đó vào `id_variable`".

`@` còn dùng được với **pattern con** (không chỉ range) — rất tiện để vừa giữ lại cả cụm, vừa soi bên trong:

```rust
let msg = Some(Some(42));
if let Some(inner @ Some(n)) = msg {
    println!("{inner:?} và {n}"); // Some(42) và 42
}
```

> [!warning] `@` + binding khác chỉ hợp lệ khi không "move hai lần"
> `whole @ Some(s)` với `s: String` bị lỗi `E0382` vì vừa move `whole` vừa move `s` ra khỏi cùng một chỗ. Với kiểu `Copy` (số) thì ổn; với `String` hãy match trên reference (mục 8).

---

## 4. Or-patterns (`|`) và Range Patterns

```rust
fn describe(c: char) -> &'static str {
    match c {
        'a' | 'e' | 'i' | 'o' | 'u' => "nguyên âm",
        'a'..='z' => "chữ thường",
        'A'..='Z' => "chữ hoa",
        '0'..='9' => "chữ số",
        _ => "ký tự khác",
    }
}
```

Or-pattern (`|`) tương đương `case 'a': case 'e':` fall-through liên tiếp trong Java — nhưng ở Rust bạn viết trên một dòng, không cần `break`.

**Or-pattern lồng nhau** (từ 1.53) dùng được ở mọi cấp, kể cả trong `let`. Điều kiện: **mọi nhánh phải bind cùng tên biến, cùng kiểu**:

```rust
let r: Result<u8, u8> = Err(7);
let (Ok(v) | Err(v)) = r; // irrefutable vì hai nhánh phủ hết Result<u8,u8>
```

Range pattern chỉ dùng được với **số nguyên và `char`** (không dùng với `f64`/`&str`):

| Cú pháp | Nghĩa | Từ |
|---|---|---|
| `a..=b` | đóng hai đầu | lâu đời |
| `a..b` | nửa mở, loại `b` | 1.80 |
| `a..` | từ `a` đến hết | 1.55 |
| `..=b` | từ đầu đến `b` | 1.55 |

---

## 5. `if let`, `while let`, và `let-else` — khi bạn chỉ quan tâm 1 nhánh

Có những lúc bạn chỉ muốn xử lý MỘT variant và bỏ qua phần còn lại. Viết cả `match` cho việc này là thừa:

```rust
// Thay vì match đầy đủ chỉ để xử lý Some(x)
let config: Option<i32> = Some(3);
if let Some(max) = config {
    println!("Max là {}", max);
}

// while let: lặp cho tới khi pattern không còn match
let mut stack = vec![1, 2, 3];
while let Some(top) = stack.pop() {
    println!("Pop: {}", top);
}
```

**`let-else` (Rust 1.65+)** — cực kỳ hữu ích để "early return" khi pattern không match, tránh nested `if let`:

```rust
fn get_count(s: &str) -> u32 {
    let Ok(count) = s.parse::<u32>() else {
        eprintln!("'{s}' không phải số hợp lệ, dùng 0");
        return 0;
    };
    count // ở đây count đã chắc chắn là u32, không còn nằm trong Result
}
```

So với Java: `let-else` giống việc bạn viết `if (!(obj instanceof Foo f)) { return default; }` rồi dùng thẳng `f` — nhưng built-in vào ngôn ngữ và bắt buộc nhánh else phải diverge (return/break/continue/panic).

**`let-else` kết hợp slice pattern** — gọn khi parse chuỗi có số phần tử cố định:

```rust
fn parse3(s: &str) -> (i32, i32, i32) {
    let [Ok(a), Ok(b), Ok(c)] = s.split(',').map(|p| p.trim().parse::<i32>())
        .collect::<Vec<_>>()[..] else {
        eprintln!("parse lỗi: {s}");
        return (0, 0, 0);
    };
    (a, b, c)
}
// parse3("1, 2, 3") == (1, 2, 3);  parse3("1,x,3") == (0, 0, 0)
```

> [!tip] Let chains (Rust 1.88, chỉ Edition 2024)
> Khi cần nối nhiều điều kiện + pattern, thay vì lồng `if let` trong `if let`:
> ```rust
> if let Some(n) = opt && n > 5 && let 0..=20 = n {
>     println!("ok {n}");
> }
> ```
> Chi tiết và cách migrate ở [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]]. Ở Edition 2021 sẽ báo: *let chains are only allowed in Rust 2024 or later*.

---

## 6. `matches!` macro — khi bạn chỉ cần true/false

```rust
let x = 5;
if matches!(x, 1 | 2 | 3) {
    println!("x nhỏ");
}
```

Không cần viết cả block `match` chỉ để trả về `bool`. `matches!` nhận cả guard: `matches!(x, 1..=9 if x % 2 == 1)`. Rất hợp với `Iterator::filter`:

```rust
let n_active = docs.iter().filter(|d| matches!(d.status, DocStatus::Submitted { .. })).count();
```

---

## 7. Exhaustiveness & `#[non_exhaustive]`

Compiler Rust **bắt buộc** bạn xử lý hết mọi variant của enum — đây là lý do "tường minh" hơn Java rất nhiều (Java cho phép `switch` thiếu case, gây bug runtime). Nhưng khi thiết kế thư viện public, đôi khi bạn muốn cấm người dùng dựa vào exhaustiveness (để sau này thêm variant mới không phá vỡ code của họ):

```rust
#[non_exhaustive]
pub enum ApiError {
    NotFound,
    Timeout,
}
// Bên ngoài crate, match bắt buộc phải có nhánh `_`, dù đã liệt kê hết variant hiện tại
```

### 7.1 Compiler kiểm tra exhaustiveness như thế nào?

Compiler coi các nhánh như một **ma trận pattern** và kiểm tra xem tập giá trị có thể có của kiểu đã bị phủ kín chưa; đồng thời phát hiện nhánh **không bao giờ tới được** (unreachable). Hệ quả thực tế:

- Thêm một variant vào enum ⇒ **mọi `match` không có `_` đều lỗi biên dịch** tại đúng chỗ cần sửa. Đây là "refactoring an toàn" mà Java chỉ có được với `sealed` + `switch` từ Java 21.
- Dùng `_` ở mọi nơi là **tự tắt** lưới an toàn này. Với enum nội bộ hay thay đổi (trạng thái hồ sơ), ưu tiên liệt kê tường minh các variant.
- Range số nguyên cũng được kiểm: `match n_u8 { 0..=127 => .., 128..=255 => .. }` là exhaustive, không cần `_`.

### 7.2 Lỗi thường gặp (lỗi → nguyên nhân → sửa)

Xem bảng pitfalls ở mục 12; các thông báo lỗi dưới đây lấy từ lần chạy thật trên 1.97.0.

---

## 8. Binding modes: `ref`, `ref mut` và match ergonomics

Khi match trên một reference, đôi khi bạn cần bind theo reference thay vì move giá trị ra:

```rust
let maybe_name = Some(String::from("Alice"));
match &maybe_name {
    Some(name) => println!("Có tên: {}", name), // name: &String, không move
    None => println!("Không có tên"),
}
// maybe_name vẫn dùng được ở đây vì ta chỉ borrow, không move
```

Rust 2018+ có "match ergonomics" tự động suy ra `ref`/`ref mut` khi match trên `&T`/`&mut T`, nên bạn hiếm khi phải viết `ref` tường minh — nhưng hiểu cơ chế này giúp bạn đọc được lỗi compiler khi "move ra khỏi borrowed content".

### 8.1 Mô hình tư duy: default binding mode

Compiler giữ một "chế độ bind mặc định": bắt đầu là **move**. Mỗi khi pattern không-phải-reference đi qua một **reference**, chế độ chuyển thành **ref** (hoặc **ref mut** nếu là `&mut`) và các biến bên trong tự thành reference.

```mermaid
flowchart LR
    A["match &opt<br/>(giá trị là &Option&lt;String&gt;)"] --> B["pattern Some(s)<br/>(không có &)"]
    B --> C["chế độ: move → ref"]
    C --> D["s : &String"]
```

| Cách viết | Giá trị match | `s` có kiểu |
|---|---|---|
| `match opt { Some(s) => .. }` | `Option<String>` | `String` (**move** ra khỏi `opt`) |
| `match &opt { Some(s) => .. }` | `&Option<String>` | `&String` |
| `match &mut opt { Some(s) => .. }` | `&mut Option<String>` | `&mut String` |
| `match opt { Some(ref s) => .. }` | `Option<String>` | `&String` (không move) |

### 8.2 ⚠️ Edition 2024 thắt chặt binding mode

Trong Edition 2024, khi chế độ mặc định **không phải move** (tức là pattern đã đi qua reference mà không viết `&`), các thứ sau thành **lỗi**:

| Viết trong pattern | Lỗi (đã chạy thật) | Cách sửa |
|---|---|---|
| `mut x` | *cannot mutably bind by value within an implicitly-borrowing pattern* | Match tường minh: `&Some(mut x)` hoặc clone ra trước |
| `ref s` thừa | *cannot explicitly borrow within an implicitly-borrowing pattern* | Bỏ `ref` (chế độ ref đã tự có) |
| `&x` / `&mut x` | tương tự, trừ khi toàn bộ đường dẫn tường minh | Viết pattern tường minh từ ngoài vào trong |

Lint migrate: `rust_2024_incompatible_pat` (có `cargo fix --edition` tự sửa). Lý do: tránh các trường hợp pattern "trông như copy nhưng thực ra borrow", và chừa chỗ cho thiết kế binding mode tương lai.

---

## 9. Destructuring nâng cao: struct, tuple, slice patterns

```rust
struct Point { x: i32, y: i32 }
let p = Point { x: 0, y: 7 };
let Point { x, y } = p; // destructure toàn bộ
let Point { x: 0, y } = p else { panic!() }; // kết hợp với let-else

// Slice pattern — rất hữu ích khi parse args, protocol, log lines
let arr = [1, 2, 3, 4, 5];
match arr {
    [first, .., last] => println!("Đầu {}, cuối {}", first, last),
}
if let [a, b, rest @ ..] = arr {
    println!("a={a}, b={b}, còn lại {:?}", rest);
}
```

- **`..` trong struct pattern** bỏ qua các field còn lại: `Cmd::Set { key, .. }`.
- **Slice pattern chỉ khớp được `[T; N]` và `&[T]`**, **không** khớp trực tiếp `Vec<T>`. Phải đổi qua slice: `match v.as_slice() { [] => .., [one] => .., [first, .., last] => .. }` (hoặc `&v[..]`).
- **Pattern trên `String`/`&str`:** chỉ khớp được **literal** (`"GET" => ..`); không khớp tiền tố bằng pattern — dùng `split_once`, `strip_prefix` rồi `let-else`.

---

## 10. Thực chiến PDMS: định tuyến sự kiện tài liệu

Hệ thống nhận sự kiện từ Kafka về vòng đời hồ sơ; cần quyết định gửi sang **kiểm toán** (audit), **thông báo**, hay **bỏ qua**. Với `match` lồng + guard + `@` + or-pattern, mỗi luật nghiệp vụ là **một nhánh đọc được**, và compiler đảm bảo không sót variant.

```rust
#[derive(Debug, Clone, PartialEq)]
enum DocStatus {
    Draft,
    Submitted { level: u8 },
    Approved { by: String },
    Rejected { reason: String },
    Archived,
}

#[derive(Debug)]
enum DocEvent {
    Created { doc_id: String },
    StatusChanged { doc_id: String, from: DocStatus, to: DocStatus },
    Scanned { doc_id: String, pages: u32 },
}

#[derive(Debug, PartialEq)]
enum Route { Audit(String), Notify(String), Ignore }

fn route(ev: &DocEvent) -> Route {
    match ev {
        DocEvent::Created { doc_id } => Route::Notify(doc_id.clone()),

        // Phê duyệt tự động bởi hệ thống → audit, gắn nhãn
        DocEvent::StatusChanged { doc_id, to: DocStatus::Approved { by }, .. }
            if by.starts_with("sys-") => Route::Audit(format!("{doc_id}:auto")),

        // Phê duyệt / từ chối do người → audit
        DocEvent::StatusChanged { doc_id, to: DocStatus::Approved { .. } | DocStatus::Rejected { .. }, .. }
            => Route::Audit(doc_id.clone()),

        // Chuyển ra từ Archived → bỏ qua
        DocEvent::StatusChanged { from: DocStatus::Archived, .. } => Route::Ignore,

        // Trình duyệt cấp ≥ 2: bind level bằng @ trên range mở `2..`
        DocEvent::StatusChanged { doc_id, to: DocStatus::Submitted { level: lv @ 2.. }, .. }
            => Route::Notify(format!("{doc_id}@L{lv}")),

        DocEvent::StatusChanged { .. } => Route::Ignore,

        // Scan nhỏ → bỏ qua; scan > 500 trang → audit
        DocEvent::Scanned { pages: 1..=500, .. } => Route::Ignore,
        DocEvent::Scanned { doc_id, pages } => Route::Audit(format!("{doc_id}:{pages}p")),
    }
}

// Parse khóa kiểu "PDMS-000123" bằng let-else
fn parse_key(k: &str) -> Option<(&str, u32)> {
    let Some(("PDMS", num)) = k.split_once('-') else { return None };
    let Ok(n) = num.parse::<u32>() else { return None };
    Some(("PDMS", n))
}
```

Kết quả chạy thật: `route` trả `Audit("D1:auto")` cho phê duyệt của `sys-bot`, `Notify("D2@L3")` cho trình duyệt cấp 3, `Audit("D3:900p")` cho scan 900 trang; `parse_key("PDMS-000123") == Some(("PDMS", 123))`, `parse_key("X-1") == None`.

> [!note] Thứ tự nhánh là một phần của luật nghiệp vụ
> Nhánh **trên** thắng nhánh dưới. Nhánh `Approved` do `sys-` đặt trước nhánh `Approved` chung, nếu đảo thứ tự thì nhánh hẹp thành *unreachable* và compiler cảnh báo. Đây là cách "kiểm thử bằng compiler" cho bảng luật.

---

## 11. Java / Go mapping

| Tính năng | Java (switch pattern, 21+) | Go | Rust |
|---|---|---|---|
| Điều kiện thêm vào case | `case Foo f when f.x() > 0` | `case x > 0:` trong `switch {}` không tag | match guard `x if cond` |
| Bind + check cùng lúc | tương tự trên (pattern var) | không có | `@` binding |
| Fall-through nhiều case | `case A, B, C ->` | `case A, B, C:` | or-pattern `A \| B \| C` |
| Chỉ xử lý 1 nhánh | `if (obj instanceof Foo f)` | `if v, ok := x.(Foo); ok` | `if let` / `let-else` |
| Bắt buộc xử lý hết case | Không (trước 21), có (sealed + 21) | Không | Luôn luôn, mặc định |
| Destructure | record pattern (Java 21) | không có (gán thủ công từng field) | struct/tuple/slice pattern |
| Pattern trên mảng/slice | không có | không có | `[first, .., last]`, `[a, rest @ ..]` |
| Thêm variant → nhắc sửa chỗ dùng | chỉ với `sealed` + `switch` expression | không | mọi `match` không có `_` |

> [!info] Go
> Go không có sum type; "enum" thường là `const` + `iota` và `switch` không kiểm tra đủ case. Linter (`exhaustive`) bù một phần. Vì vậy dịch code Go sang Rust, hãy chuyển `iota` thành `enum` thật để nhận lại kiểm tra exhaustive.

---

## 12. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi compiler | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0004: non-exhaustive patterns: E::C not covered` | Thiếu variant | Thêm nhánh hoặc `_` (cân nhắc: `_` tắt lưới an toàn) |
| `E0004: 0_u8..=u8::MAX not covered` + *match arms with guards don't count towards exhaustivity* | Chỉ có nhánh `x if ..` | Dùng range pattern hoặc thêm `_` / nhánh cuối không guard |
| `E0382: borrow of partially moved value: o` | `if let Some(s) = o` **move** `String` ra khỏi `o` | `if let Some(s) = &o` (hoặc `o.as_ref()`) |
| `E0382: use of partially moved value` khi `whole @ Some(s)` | `@` move hai lần | Match trên `&o`, hoặc `Some(ref s)` ở edition cũ |
| `E0308: else clause of let...else does not diverge` | Nhánh `else` không `return/break/continue/panic` | Thêm `return …;` hoặc dùng `match` |
| `E0308` + *a binding must have the same type in all alternatives* | Or-pattern bind cùng tên nhưng khác kiểu | Đồng nhất kiểu (vd. `Result<u8, u8>`) hoặc tách nhánh |
| `E0529: expected an array or slice, found Vec<…>` | Slice pattern không áp dụng cho `Vec` | `match v.as_slice() { … }` |
| *cannot mutably bind by value within an implicitly-borrowing pattern* (Edition 2024) | `Some(mut x)` trên `&Option<_>` | Pattern tường minh `&Some(mut x)` hoặc copy/clone ra trước |
| *cannot explicitly borrow within an implicitly-borrowing pattern* (Edition 2024) | `ref` thừa khi đang ở ref mode | Bỏ `ref` |
| `unreachable_patterns` (warning) | Nhánh hẹp đặt sau nhánh rộng (`0..=9` rồi `5`) | Đảo thứ tự: hẹp trước, rộng sau |
| `unused variable: max` + gợi ý *similarly named constant `MAX`* | Viết `max =>` (chữ thường) → đây là **biến bind mọi giá trị**, không phải so sánh với hằng | Hằng dùng IN HOA (`MAX`) hoặc đường dẫn `Self::MAX`; coi warning này là lỗi logic |

> [!bug] Cạm bẫy "bắt hết" im lặng
> `match n { max => … }` **luôn khớp** và che mất mọi nhánh bên dưới. Chỉ có hằng (đúng tên, thường IN HOA) hoặc literal mới được so sánh giá trị. Đây là lý do nên đặt `#![warn(unused)]` không bao giờ tắt trong CI.

---

## 13. Performance

Không có benchmark ở bài này, nên **không có con số**; chỉ nêu mô hình chi phí:

- Pattern matching là **kiểm tra compile-time + sinh mã**: compiler biên dịch `match` thành chuỗi so sánh hoặc jump table tùy hình dạng; không có reflection hay cấp phát. Với enum không dữ liệu (C-like), thường chỉ là so sánh tag.
- Destructure bằng reference (`&opt`, `ref`) **không copy/clone**; chỉ move khi bạn bind theo giá trị. Lỗi hiệu năng phổ biến nhất không phải `match` mà là `.clone()` thêm vào chỉ để "né" borrow checker — hãy match trên `&`.
- Guard chạy **tuần tự theo thứ tự nhánh**; đặt nhánh phổ biến và rẻ lên trên khi guard đắt (gọi hàm, so sánh chuỗi).
- Cách kiểm chứng: xem assembly bằng `cargo asm` / Godbolt và đo bằng `divan` hoặc `criterion` trên tải thật.

---

## 14. Modern Rust note — cách cũ vs cách mới

| Cách cũ | Cách mới | Từ |
|---|---|---|
| `match x { Some(v) => v, None => return … }` | `let Some(v) = x else { return … };` | 1.65 |
| `x if x < 0` + `x if x >= 0` | `i32::MIN..0` / `0..` | 1.80 / 1.55 |
| `if let A = a { if let B = b { if cond { … } } }` | `if let A = a && let B = b && cond { … }` | 1.88 (Edition 2024) |
| `match x { A \| B => true, _ => false }` | `matches!(x, A \| B)` | 1.42 |
| `Some(ref s)` trên giá trị đã là reference | `Some(s)` (match ergonomics); Edition 2024: `ref` thừa là lỗi | 1.26 / 2024 |

> [!tip] Độ tin cậy của mốc version
> Let chains (1.88, Edition 2024), range `a..b` (1.80) và hành vi binding mode Edition 2024 đã được **chạy thật trên 1.97.0 / đối chiếu Edition Guide**. Các mốc còn lại (1.26, 1.42, 1.53, 1.55, 1.65) là từ kiến thức nền, **chưa tra lại release notes** — nếu ghim MSRV thấp, hãy kiểm tra trước khi dựa vào. Xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] và [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]].

## 15. Bài tập

### Tầng 1 — Nhớ
1. Hai loại pattern *refutable* và *irrefutable* khác nhau thế nào? Cho ví dụ ở `let` và ở `match`.
2. Vì sao guard không giúp compiler chứng minh `match` đã exhaustive?
3. `#[non_exhaustive]` ảnh hưởng ai: crate định nghĩa enum hay crate dùng enum?

### Tầng 2 — Hiểu
4. Viết bảng dự đoán kiểu của `s` trong 4 cách viết ở mục 8.1; sau đó kiểm tra bằng compiler.
5. Giải thích vì sao đoạn sau lỗi `E0382` và sửa bằng 2 cách khác nhau:
   ```rust
   let o = Some(String::from("a"));
   if let Some(s) = o { drop(s); }
   println!("{:?}", o);
   ```
6. Vì sao `match n { max => … }` không so sánh với biến `max` đã có? Nó bind cái gì?

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Viết hàm `fn grade(score: u32) -> char` dùng match với range pattern: 90..=100 → 'A', 80..=89 → 'B', v.v., dùng guard để xử lý số > 100 là lỗi.
8. *(bài tập gốc)* Viết một hàm dùng `let-else` để parse 3 số từ một `&str` dạng `"1,2,3"` (split rồi parse), trả về `(i32, i32, i32)`, in lỗi và trả về `(0,0,0)` nếu parse thất bại.
9. Mở rộng `route` ở mục 10: thêm variant `DocStatus::OnHold { until_days: u32 }`. Quan sát compiler chỉ ra những `match` nào cần sửa. Thêm luật: `OnHold` hơn 30 ngày → `Route::Audit`.
10. Đọc dòng lệnh `"SET key 60 hello"` thành `enum Cmd` bằng `split_whitespace().collect::<Vec<_>>()` + slice pattern (`["SET", key, ttl, val]`), xử lý lỗi bằng `let-else`.

<details>
<summary>Gợi ý đáp án</summary>

1. Refutable có thể không khớp (`Some(x)`, `1..=9`) → dùng ở `match`/`if let`/`let-else`. Irrefutable luôn khớp (`(a, b)`, `x`) → dùng ở `let`/tham số/`for`.
2. Compiler không đánh giá biểu thức guard lúc kiểm tra exhaustive (nó có thể là code tuỳ ý), nên coi nhánh có guard như "có thể không khớp".
3. Ảnh hưởng crate **dùng**: bắt buộc có nhánh `_`; crate định nghĩa vẫn match đầy đủ bình thường.
4. `String` (move), `&String`, `&mut String`, `&String`.
5. `if let Some(s) = &o { … }`, hoặc `if let Some(ref s) = o`, hoặc `o.clone()` / `o.take()` nếu thực sự cần ownership.
6. Nó là **biến mới** tên `max` bind bất kỳ giá trị nào; compiler cảnh báo vì thường bạn muốn dùng hằng `MAX`.
7. `match score { 90..=100 => 'A', 80..=89 => 'B', 70..=79 => 'C', 60..=69 => 'D', 0..=59 => 'F', _ => panic!("điểm không hợp lệ") }` — hoặc trả `Result`/`Option` thay vì panic.
8. Xem `parse3` ở mục 5.
9. Compiler báo `E0004` ở mọi `match` thiếu `OnHold`; luật mới: `DocStatus::OnHold { until_days: 31.. }`.
10. `match parts.as_slice() { ["SET", key, ttl, val] => …, ["GET", key] => …, _ => … }`.
</details>

### Tự kiểm tra
- [ ] Tôi giải thích được vì sao `Some(s)` trên `&Option<String>` cho `s: &String`.
- [ ] Tôi biết 3 trường hợp nên dùng `let-else` thay cho `match`.
- [ ] Tôi nhận ra và tránh được lỗi "biến bắt hết" (`max =>`).
- [ ] Tôi biết Edition 2024 cấm `mut`/`ref`/`&` thừa trong pattern ở chế độ ref.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait|Bài 3: Struct, Enum, Trait]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024 & Modern Rust Idioms]] — let chains, binding mode mới
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98 → 1.100]] — kiểu `!` stable làm `Result<T, !>` match được bằng `let Ok(v) = …`
