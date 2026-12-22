---
type: course
domain: languages/rust
status: active
created: 2026-04-10
updated: 2026-12-22
tags: [rust, error-handling, option, result, collections, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-3-Struct-Enum-Trait, Bai-3b-Pattern-Matching-Advanced, Bai-3c-Standard-Traits-Conversions]
---

# Bài 4: Error Handling & Collections - Tạm biệt Null và Try-Catch

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024** (không phụ thuộc edition, trừ `let-else` cần ≥ 1.65). Các crate lỗi bên thứ ba (`thiserror`, `anyhow`) chỉ được nhắc tên; **phiên bản chưa tra lại** nên bài không ghim version.

> [!abstract] Mục tiêu học
> 1. Dùng thành thạo `Option`/`Result` và bộ **combinator** (`map`, `and_then`, `ok_or`, `map_err`, `collect::<Result<…>>`…) thay cho `if`/`try-catch`.
> 2. Hiểu `?` **làm gì** (return sớm + `From`) và vì sao hàm chứa `?` bắt buộc trả `Result`/`Option`.
> 3. Phân biệt **lỗi phục hồi được (`Result`)** và **lỗi lập trình (panic)**; biết 4 chỗ panic phổ biến: `unwrap`, index, slice chuỗi, `map[key]`.
> 4. Nắm 3 collection nền tảng (`Vec`, `HashMap`, `String`/`&str`) ở mức đủ dùng, kèm `entry` API; đi sâu ở 4b/4c.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]] (`let-else`, `match`) và [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (`From`, `?`).

Chào Chuyên gia Java, trong thế giới Spring Boot, chúng ta đã quá quen với việc ném `RuntimeException` hoặc kiểm tra `if (obj != null)`. Trong Rust, chúng ta xử lý lỗi và dữ liệu tập hợp (Collections) theo một cách "tường minh" hơn nhiều, giúp loại bỏ hoàn toàn lỗi runtime kinh điển.

> [!warning] Đính chính (22/12/2026)
> Câu "loại bỏ hoàn toàn lỗi runtime" ở bản gốc **quá mạnh**. Rust loại bỏ **`NullPointerException`** (không có null trong safe Rust) và buộc xử lý lỗi *khai báo trong kiểu* — nhưng **vẫn có panic** (`unwrap` trên `None`, index vượt biên, `map["k"]` thiếu key, chia cho 0, tràn số ở debug, `RefCell` mượn đôi…). Mục 7 liệt kê và cách tránh.

---

## 1. Bức tranh lớn: lỗi nằm trong **kiểu**, không nằm trong luồng điều khiển

```mermaid
flowchart LR
    subgraph Java
        J1["method()"] -->|"throw Exception<br/>(ẩn khỏi chữ ký nếu unchecked)"| J2["catch ở đâu đó"]
        J1 -->|"return null"| J3["NPE ở nơi dùng"]
    end
    subgraph Rust
        R1["fn() -> Result&lt;T, E&gt;"] -->|"Ok(T) / Err(E) là giá trị thường"| R2["match / ? / combinator"]
        R3["fn() -> Option&lt;T&gt;"] -->|"Some(T) / None"| R2
    end
```

| | Java | Rust |
|---|---|---|
| "Vắng giá trị" | `null` (bất kỳ tham chiếu nào) | `Option<T>` — **chỉ** chỗ nào khai báo `Option` mới có thể vắng |
| Lỗi có thể phục hồi | `Exception` (checked/unchecked) | `Result<T, E>` — lỗi nằm **trong chữ ký** |
| Lỗi lập trình (bug) | `RuntimeException`, `Error` | `panic!` (unwind hoặc abort) |
| Lan truyền lỗi | tự động qua stack (`throws`) | **tường minh** qua `?` (chỉ lan 1 tầng mỗi chỗ `?`) |
| Compiler ép xử lý | chỉ với checked exception | **luôn**: bỏ qua `Result` → warning `unused_must_use` |

Hai nguyên tắc hay dùng:
1. **Có thể xảy ra trong vận hành bình thường** (file không tồn tại, input sai, DB lỗi) → `Result`.
2. **Chứng tỏ code sai** (vi phạm bất biến, "không bao giờ xảy ra") → `panic!`/`expect("lý do bất biến")`.

---

## 2. Error Handling: Không có Exception, chỉ có Enum

Rust không có `try-catch`. Thay vào đó, nó sử dụng hai Enum cực kỳ mạnh mẽ: `Option<T>` và `Result<T, E>`.

```rust
enum Option<T> { None, Some(T) }          // định nghĩa thật trong std (rút gọn)
enum Result<T, E> { Ok(T), Err(E) }
```

Chúng chỉ là **enum thường** (bạn đã học ở Bài 3) + `match` ở Bài 3b — không có cú pháp đặc biệt.

### Option<T>: Thay thế cho Null
Trong Java, một phương thức trả về `String` có thể là "Hello" hoặc `null`. Trong Rust, bạn phải khai báo rõ:

```rust
fn find_user_name(id: u32) -> Option<String> {
    if id == 1 {
        Some(String::from("Alice"))
    } else {
        None // Thay cho null
    }
}
```
**Tại sao Java Dev sẽ thích?** Bạn không thể quên kiểm tra `null`. Compiler sẽ bắt bạn phải "mở hộp" (unwrap/match) cái `Option` đó mới lấy được dữ liệu bên trong.

Thử cộng thẳng `Option<i32> + 1` hay gán `let x: i32 = find();` — compiler từ chối (xem pitfalls mục 8): giá trị "có thể vắng" **không thể dùng như giá trị thường**.

### Result<T, E>: Thay thế cho Exceptions
Thay vì ném lỗi lên tầng trên và hy vọng có ai đó catch, Rust trả về một kết quả:

```rust
fn divide(a: f64, b: f64) -> Result<f64, String> {
    if b == 0.0 {
        Err(String::from("Không thể chia cho 0"))
    } else {
        Ok(a / b)
    }
}
```

> [!note] `f64` chia cho 0 không panic
> Với **số thực**, `1.0 / 0.0` là `inf`, không phải lỗi; ở trên ta tự chặn `b == 0.0` vì ý nghĩa nghiệp vụ. Với **số nguyên**, `a / 0` **panic**. Trong ví dụ thật, `divide(1.0, 0.0)` → `Err("Không thể chia cho 0")`, `divide(6.0, 3.0)` → `Ok(2.0)`.

---

## 3. Bộ combinator — thay `if`/`try-catch` bằng pipeline

Thay vì `match` ở mọi nơi, dùng các method trên `Option`/`Result`. Mọi kết quả dưới đây đã chạy thật.

### 3.1 Option

| Method | Ý nghĩa | Ví dụ → kết quả |
|---|---|---|
| `map(f)` | biến đổi giá trị bên trong | `Some(4).map(\|x\| x*2)` → `Some(8)` |
| `and_then(f)` | nối tiếp phép cũng trả `Option` (flatMap) | `Some(4).and_then(\|x\| (x>5).then_some(x))` → `None` |
| `filter(p)` | giữ nếu thỏa | `Some(4).filter(\|x\| x%2==0)` → `Some(4)` |
| `unwrap_or(d)` / `unwrap_or_else(f)` / `unwrap_or_default()` | giá trị mặc định (`_else`: tính lười) | `None::<i32>.unwrap_or(7)` → `7` |
| `ok_or(e)` / `ok_or_else(f)` | **đổi `Option` → `Result`** | `None.ok_or("none")` → `Err("none")` |
| `zip(o)` | ghép hai Option | `Some(1).zip(Some("a"))` → `Some((1,"a"))` |
| `take()` | lấy ra, để lại `None` | `slot.take()` → `Some("x")`, `slot` thành `None` |
| `as_ref()` / `as_deref()` | mượn (không move) / `Option<String>`→`Option<&str>` | `name.as_deref()` → `Some("bob")` |

```rust
// ? trên Option: trả None sớm
fn first_char_upper(id: u32) -> Option<char> {
    let name = find_user_name(id)?;
    let c = name.chars().next()?;
    Some(c.to_ascii_uppercase())
}
// first_char_upper(1) == Some('A');  first_char_upper(9) == None
```

### 3.2 Result

| Method | Ý nghĩa |
|---|---|
| `map(f)` / `map_err(f)` | biến đổi `Ok` / biến đổi **lỗi** (đổi kiểu lỗi) |
| `and_then(f)` | nối tiếp phép cũng trả `Result` |
| `ok()` | bỏ thông tin lỗi: `Result<T,E>` → `Option<T>` (`"7".parse::<i32>().ok()` → `Some(7)`) |
| `unwrap_or_else(f)` | giá trị thay thế tính từ lỗi |
| `is_ok()`, `is_err()` | kiểm tra |

### 3.3 Gom nhiều `Result` — rất hay dùng

```rust
// Tất cả thành công → Ok(Vec); gặp lỗi đầu tiên → Err (dừng sớm)
let all: Result<Vec<i32>, _> = "1,2,3".split(',').map(str::parse::<i32>).collect(); // Ok([1,2,3])
let bad: Result<Vec<i32>, _> = "1,x,3".split(',').map(str::parse::<i32>).collect(); // Err(invalid digit…)

// Tổng, dừng ở lỗi đầu
let s: Result<i32, ParseIntError> = ["1","2","3"].iter().map(|x| x.parse::<i32>()).sum(); // Ok(6)

// Muốn giữ CẢ ok và err (vd. báo cáo import): partition
let (oks, errs): (Vec<_>, Vec<_>) =
    ["1","x","3"].iter().map(|x| x.parse::<i32>()).partition(|r| r.is_ok());   // 2 ok, 1 err

// Option<Result<T,E>> ⇄ Result<Option<T>,E>
let t: Option<Result<i32, ParseIntError>> = Some("5".parse());
t.transpose(); // Ok(Some(5))
```

> [!tip] Chọn combinator hay `match`?
> Chuỗi ≤ 2–3 bước biến đổi thẳng → combinator. Có nhiều nhánh nghiệp vụ, hoặc cần early-return phức tạp → `match` / `let-else` ([[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]]). Đừng xích 8 combinator đọc không nổi.

---

## 4. Toán tử `?` - "Cái bẫy" ngọt ngào của Rust

Trong Java, code của bạn thường bị "phình" to bởi các khối `try-catch`. Trong Rust, chúng ta dùng toán tử `?` để truyền lỗi (error propagation) cực kỳ gọn nhẹ.

```rust
fn process_data() -> Result<(), MyError> {
    let data = fetch_from_db()?; // Nếu lỗi, trả về Err ngay lập tức
    let parsed = parse_json(data)?; // Nếu lỗi, trả về Err
    Ok(())
}
```
Nó tương đương với việc bạn khai báo `throws Exception` trong Java nhưng an toàn và tường minh hơn.

### 4.1 `?` thực chất làm gì (nhắc lại Bài 3c)

```rust
let n = expr?;
// ≈
let n = match expr { Ok(v) => v, Err(e) => return Err(From::from(e)) };   // Result
//      match expr { Some(v) => v, None => return None }                   // Option
```

Hệ quả:
- **`?` chỉ dùng được trong hàm trả `Result`/`Option`** (hoặc kiểu tương thích). Trong `fn main()` trả `()` bạn sẽ gặp `E0277: the ? operator can only be used in a function that returns Result or Option`.
- **Không trộn:** `?` trên `Result` trong hàm trả `Option` bị từ chối (`E0277: … can only be used on Options, not Results`) — đổi tường minh bằng `.ok()` hoặc `.ok_or(...)`.
- **Chuyển kiểu lỗi** nhờ `From`: một `enum` lỗi + các `impl From<…>` ⇒ chỉ viết `?` (đầy đủ ví dụ ở Bài 3c mục 4.2).

### 4.2 Ví dụ hoàn chỉnh (đã chạy)

```rust
#[derive(Debug)]
enum E { Parse(ParseIntError), Neg(i64), Missing(&'static str) }
impl From<ParseIntError> for E { fn from(e: ParseIntError) -> Self { E::Parse(e) } }

fn parse_pos(s: &str) -> Result<i64, E> {
    let n: i64 = s.trim().parse()?;                 // ParseIntError → E::Parse
    if n < 0 { return Err(E::Neg(n)); }
    Ok(n)
}
// parse_pos("42") → Ok(42);  parse_pos("-3") → Err(Neg(-3));  parse_pos("x") → Err(Parse(..))

// Option → Result ở ranh giới "thiếu dữ liệu"
fn lookup<'a>(m: &'a HashMap<&str, &str>, k: &'static str) -> Result<&'a str, E> {
    m.get(k).copied().ok_or(E::Missing(k))
}
```

### 4.3 `main` trả `Result`

```rust
fn main() -> Result<(), String> { Err("hỏng".into()) }
// stderr:  Error: "hỏng"      (in bằng Debug — chú ý dấu nháy)
// exit code của process: 1
```

Với `E: Debug`, `main -> Result<(), E>` in `Error: {E:?}` và thoát mã 1. Dùng `Box<dyn std::error::Error>` cho tiện (prototype/CLI); lỗi hiển thị bằng `Debug`, **không** bằng `Display` — nên với CLI thật hãy tự `eprintln!("{e}")` rồi `std::process::ExitCode`.

---

## 5. Thiết kế kiểu lỗi (tóm tắt — chi tiết ở Bài 8)

| Tình huống | Chọn |
|---|---|
| Thư viện / tầng domain, người gọi cần **phân biệt** lỗi | `enum` lỗi riêng + `impl Error` + `From` (Bài 3c) |
| `main`, script, test, prototype | `Box<dyn Error>` hoặc crate dạng `anyhow` |
| Muốn bớt boilerplate `Display`/`From` cho enum | crate dẫn xuất (vd. `thiserror`) — **chưa tra version**, tra docs.rs trước khi ghim |
| Cần chuỗi nguyên nhân (cause chain) | cài `Error::source()` (có ví dụ ở Bài 3c) |

Quy tắc: lỗi trả cho client (HTTP) **không** được rò chi tiết nội bộ (SQL, đường dẫn) — ánh xạ sang mã/thông điệp riêng ở tầng ngoài (Axum: [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]).

---

## 6. Common Collections: Bộ ba nguyên tử

### Vector (`Vec<T>`)
Tương đương với `ArrayList<T>` trong Java. Dữ liệu nằm trên Heap và có thể co giãn.
```rust
let mut v = vec![1, 2, 3];
v.push(4);
```

Các thao tác hay dùng (chạy thật):

```rust
let mut v = vec![3, 1, 2]; v.push(4); v.sort();      // [1, 2, 3, 4]
v.get(1);  // Some(2)    v.get(10); // None  ← an toàn;  v[10] ← PANIC
v.retain(|x| x % 2 == 0);                             // [2, 4]
let mut w = vec![1, 1, 2, 2, 3]; w.dedup();          // [1, 2, 3]  (chỉ bỏ trùng LIỀN KỀ)
let drained: Vec<i32> = w.drain(..2).collect();      // drained=[1,2], w=[3]
let mut x: Vec<i32> = Vec::with_capacity(10); x.extend([1, 2, 3]); // len 3, capacity ≥ 10
```

> [!bug] Mượn rồi `push`
> `let first = &v[0]; v.push(2); println!("{first}");` lỗi `E0502: cannot borrow v as mutable because it is also borrowed as immutable`: `push` có thể **tái cấp phát** làm `first` treo. Java không thấy lỗi này vì `ArrayList.get` trả bản sao tham chiếu; Rust chặn **lúc biên dịch**. Giải: `let first = v[0];` (copy số) hoặc kết thúc dùng `first` trước khi `push`.

### HashMap (`HashMap<K, V>`)
Tương đương với `HashMap<K, V>` trong Java. 
```rust
use std::collections::HashMap;
let mut scores = HashMap::new();
scores.insert(String::from("Blue"), 10);
```

**`entry` API** — idiom số một để đếm/gom nhóm, thay cho "get → nếu null thì put":

```rust
let mut counts: HashMap<String, u32> = HashMap::new();
for word in "a b a c b a".split_whitespace() {
    *counts.entry(word.to_string()).or_insert(0) += 1;           // a:3 b:2 c:1
}
let mut groups: HashMap<bool, Vec<i32>> = HashMap::new();
for n in 1..=6 { groups.entry(n % 2 == 0).or_default().push(n); } // true:[2,4,6] false:[1,3,5]
counts.entry("a".into()).and_modify(|c| *c += 10).or_insert(1);   // a: 13
```

Điểm khác Java cần nhớ:
- **Thứ tự duyệt không xác định và thay đổi giữa các lần chạy** (hasher có seed ngẫu nhiên chống HashDoS). Cần thứ tự → `BTreeMap` (sắp theo key) hoặc sort trước khi in: `{"a": 13, "b": 2, "c": 1}` ở ví dụ là từ `BTreeMap`.
- `map.get(k)` trả `Option<&V>`; `map[k]` **panic** nếu thiếu (`no entry found for key`).
- Key phải `Eq + Hash`: `f64` không dùng làm key được (`E0277: f64: Eq / Hash`, xem Bài 3c).

### String vs &str (Nỗi đau của người mới)
Trong Java chỉ có `String`. Trong Rust có 2 loại chính:
*   `String`: Kiểu sở hữu (Owned), có thể thay đổi kích thước (giống `StringBuilder` nhưng dùng như `String`).
*   `&str`: Kiểu mượn (String slice), là một con trỏ trỏ vào một vùng nhớ chuỗi có sẵn.

Ba sự thật cần nhớ ngay (chạy thật với `"héllo"`):
- `s.len()` là **số byte** (UTF-8) = `6`, còn `s.chars().count()` = `5`.
- **Không index theo vị trí:** `s[0]` lỗi `E0277: the type str cannot be indexed by {integer}`.
- **Cắt theo byte sai ranh giới ký tự → panic:** `&s[0..2]` trên `"héllo"` panic `end byte index 2 is not a char boundary; it is inside 'é'`. Dùng `s.get(0..2)` (trả `None` — đã kiểm chứng), `char_indices()`, hoặc crate xử lý grapheme khi cần.

Chi tiết sâu: [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections]] và [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c: String & Numeric Internals]].

---

## 7. Panic — khi nào, ở đâu, và cách tránh

`panic!` = bug chứ không phải luồng điều khiển bình thường. 4 ca phổ biến (thông báo lấy thật từ 1.97.0):

| Ca | Thông báo | Thay bằng |
|---|---|---|
| `None.expect("cần giá trị")` / `unwrap()` | `cần giá trị` (với `unwrap`: `called Option::unwrap() on a None value`) | `match`/`?`/`unwrap_or…`; `expect` **chỉ** khi bất biến đảm bảo |
| `v[10]` | `index out of bounds: the len is 1 but the index is 10` | `v.get(10)` |
| `&s[0..2]` ở giữa ký tự | `end byte index 2 is not a char boundary…` | `s.get(0..2)` |
| `map["k"]` | `no entry found for key` | `map.get("k")` / `entry` |

Khác: chia số nguyên cho 0, tràn số ở build **debug** (release mặc định wrap — xem [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d]]), `RefCell` borrow đôi (Bài 8).

> [!tip] `unwrap` trong code thật
> `unwrap()` rải rác là mùi code. Dùng `expect("vì sao bất biến này đúng")` để lỗi có ngữ cảnh khi *thật sự* không thể xảy ra; còn lại propagate bằng `?`. Clippy có lint cấm (`clippy::unwrap_used`) để áp quy tắc cho cả dự án.

Panic mặc định **unwind** (chạy `Drop`, có thể bắt bằng `catch_unwind`); không dùng `catch_unwind` làm cơ chế lỗi thông thường. Profile có thể đặt `panic = "abort"` (nhị phân nhỏ hơn, không unwind) — hậu quả với `Drop`/tài nguyên cần cân nhắc.

---

## 8. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi / cảnh báo | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0369: cannot add {integer} to Option<i32>` | Dùng `Option` như số | `opt.map(\|x\| x + 1)` hoặc `unwrap_or` |
| `E0308: mismatched types` (`let x: i32 = f()` với `f() -> Option<i32>`); gợi ý *`Option::expect`* | Quên "mở hộp" | `match`/`?`/`unwrap_or`/`expect` |
| `E0308` + gợi ý *try wrapping the expression in Ok* | Hàm trả `Result` nhưng thân trả giá trị trần | `Ok(5)` |
| `E0277: ? … only be used in a function that returns Result or Option` | `?` trong `main()`/hàm trả `()` | Đổi chữ ký trả `Result<(), E>` |
| `E0277: ? can only be used on Options, not Results, in a function that returns Option` | Trộn `Option`/`Result` | `.ok()` hoặc `.ok_or(…)` |
| `warning: unused Result that must be used` (`unused_must_use`) | Bỏ qua kết quả `Result` | Xử lý, `?`, hoặc `let _ = …` có chủ đích |
| `E0382: borrow of moved value: o` sau `o.unwrap()` | `unwrap` **move** `o` | `o.as_ref().unwrap()`, `if let Some(s) = &o`, hoặc `clone` |
| `E0502: cannot borrow v as mutable because also borrowed as immutable` | Giữ tham chiếu phần tử rồi `push` | Copy giá trị ra, hoặc thu hẹp phạm vi tham chiếu |
| `E0004: non-exhaustive patterns: None not covered` | `match` thiếu nhánh | Thêm `None =>` (đúng lưới an toàn!) |
| `E0277: f64: Eq / f64: Hash` khi `HashMap<f64, _>` | `f64` không có thứ tự/băm toàn phần | Dùng số nguyên (đơn vị nhỏ nhất), `ordered-float`-kiểu newtype, hoặc `u64` bit pattern |
| `E0277: the type str cannot be indexed by {integer}` | Index chuỗi theo vị trí | `.chars().nth(i)` / `.bytes().nth(i)` / `.get(range)` |

> [!bug] Cạm bẫy "nuốt lỗi"
> `let _ = f();` và `.ok()` **vứt** lỗi. Với ghi DB/gửi Kafka, hãy log lỗi hoặc propagate; im lặng nuốt lỗi tương đương `catch (Exception e) {}` trong Java.

---

## 9. Thực chiến PDMS: nhập lô hồ sơ, báo cáo từng dòng lỗi

Bài toán: nhận danh sách `"mã,số_trang"` từ file CSV; trả về hồ sơ hợp lệ **và** danh sách dòng lỗi (không dừng ở lỗi đầu).

```rust
#[derive(Debug)]
struct Doc { code: String, pages: u32 }

#[derive(Debug)]
enum RowError { Missing(&'static str), BadPages(ParseIntError), Empty }

fn parse_row(line: &str) -> Result<Doc, RowError> {
    let mut it = line.split(',').map(str::trim);
    let code = it.next().filter(|s| !s.is_empty()).ok_or(RowError::Empty)?;
    let pages = it.next().ok_or(RowError::Missing("pages"))?
        .parse::<u32>().map_err(RowError::BadPages)?;
    Ok(Doc { code: code.to_string(), pages })
}

fn import(lines: &[&str]) -> (Vec<Doc>, Vec<(usize, RowError)>) {
    let (oks, errs): (Vec<_>, Vec<_>) = lines.iter().enumerate()
        .map(|(i, l)| parse_row(l).map_err(|e| (i + 1, e)))   // gắn số dòng
        .partition(|r| r.is_ok());
    (oks.into_iter().map(Result::unwrap).collect(),            // an toàn: đã partition là Ok
     errs.into_iter().map(Result::unwrap_err).collect())
}
```

Mẫu `partition` ở trên đã được kiểm chứng ở dạng rút gọn (`2 ok, 1 err`). Hai điểm thiết kế:
- Phân biệt **"dừng ở lỗi đầu"** (`collect::<Result<Vec<_>,_>>()`) với **"thu thập hết lỗi"** (`partition`): batch import thường cần cái sau.
- `unwrap()`/`unwrap_err()` ở đây **an toàn vì bất biến** (đã partition) — chỗ hiếm hoi hợp lý, nên kèm comment hoặc dùng `expect`.

*(Đoạn mã trong mục này là ví dụ minh họa dựa trên các combinator đã chạy thật; chưa compile nguyên khối — thử và chỉnh theo kiểu `Doc` của bạn.)*

---

## 10. So sánh Tư duy (Cheat Sheet)

| Tính năng | Java / Spring Boot | Go | Rust |
| :--- | :--- | :--- | :--- |
| Lỗi không mong muốn | `NullPointerException` | nil pointer panic | `Option<T> (None)` |
| Xử lý lỗi | `try { ... } catch` | `if err != nil { return err }` | `match` hoặc toán tử `?` |
| Bọc lỗi nguyên nhân | `new X(cause)` | `fmt.Errorf("…: %w", err)` | `From` + `source()` |
| Danh sách | `ArrayList<T>` | slice `[]T` | `Vec<T>` |
| Bản đồ | `HashMap<K, V>` | `map[K]V` (duyệt ngẫu nhiên) | `HashMap<K, V>` (duyệt ngẫu nhiên) |
| Đếm/gom nhóm | `merge`, `computeIfAbsent` | `m[k]++` (zero value) | `entry().or_insert/or_default` |
| Chuỗi ký tự | `String` | `string` (byte, UTF-8) | `String` (Heap) & `&str` (Slice) |
| Truy cập ngoài biên | `IndexOutOfBoundsException` | panic | panic (`v[i]`) / `None` (`v.get(i)`) |

> [!info] Go quen thuộc với bạn hơn bạn nghĩ
> `if err != nil { return err }` ≈ `?` — nhưng Rust gói lỗi **trong kiểu** và compiler nhắc bạn xử lý (`unused_must_use`), còn Go cho phép bỏ qua `err` âm thầm.

---

## 11. Performance

Không có benchmark ở bài này nên không có con số; mô hình chi phí:

- `Option<T>`/`Result<T,E>` **không cấp phát**; kích thước thường tối ưu theo "niche" (vd. `Option<Box<T>>`, `Option<&T>` cùng kích thước con trỏ). `Result<T, E>` lớn nếu `E` lớn → enum lỗi to làm *mọi* `Ok` cũng to: cân nhắc `Box` lỗi nặng.
- `?` không tốn "stack unwinding" như exception: là nhánh điều kiện bình thường — chi phí dự đoán được, thường nhỏ.
- `Vec::push` amortized O(1) nhưng có thể **tái cấp phát**; biết trước kích thước → `with_capacity`. `dedup`/`retain` O(n); `remove(0)` O(n) (dùng `VecDeque` nếu cần pop đầu).
- `HashMap` dùng SipHash (an toàn, không nhanh nhất); `entry` tránh băm hai lần so với `contains_key` + `insert`.
- `.clone()` rải rác để "né" borrow checker là nguồn chậm phổ biến nhất; dùng `&`/`as_ref`/`as_deref`.
- Đo bằng `criterion`/`divan` trên dữ liệu thật trước khi tối ưu.

---

## 12. Modern Rust note

| Cách cũ | Cách mới | Từ |
|---|---|---|
| `match r { Ok(v) => v, Err(e) => return Err(e.into()) }` | `r?` | 1.13 |
| `match opt { Some(v) => v, None => return … }` | `let Some(v) = opt else { return … };` | 1.65 |
| `opt.map_or(false, \|x\| p(x))` | `opt.is_some_and(\|x\| p(x))` | 1.70 (kiến thức nền, chưa tra lại) |
| Gói lỗi tay `Box::new(e)` | `Box<dyn Error>` + `?` (có sẵn `From`) | lâu đời |
| `main` dùng `unwrap()` | `fn main() -> Result<(), Box<dyn Error>>` hoặc `ExitCode` | lâu đời |

> [!info] Rust 1.100 và kiểu `!`
> Từ 1.100, `Result<T, !>` (lỗi "không thể xảy ra") có thể destructure bằng `let Ok(v) = res;` ([[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]). Chưa compile ở bài này.

Mốc version ngoài `let-else` (1.65, đã kiểm trên 1.97) chủ yếu lấy từ kiến thức nền, chưa tra lại release notes.

---

## 13. Bài tập

### Tầng 1 — Nhớ
1. Khác biệt giữa `unwrap_or` và `unwrap_or_else`? Khi nào chọn cái sau?
2. Nêu 3 nơi `panic` hay xảy ra mà Java dev dễ tưởng là "an toàn".
3. `?` cần hàm bao ngoài có kiểu trả về thế nào?

### Tầng 2 — Hiểu
4. Vì sao `"héllo"[0..2]` panic còn `"héllo".get(0..2)` trả `None`? `len()` của chuỗi bằng bao nhiêu và vì sao khác số ký tự?
5. Giải thích khác nhau giữa `collect::<Result<Vec<_>, _>>()` và `partition(Result::is_ok)`; chọn cái nào cho báo cáo import có "danh sách lỗi theo dòng"?
6. Vì sao đoạn `let first = &v[0]; v.push(2);` bị từ chối? Gợi ý: nghĩ về tái cấp phát.

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Viết một hàm nhận vào một `Vec<i32>` và trả về giá trị lớn nhất dưới dạng `Option<i32>`. (Gợi ý: Nếu Vector rỗng thì trả về `None`).
8. *(bài tập gốc)* Thử dùng toán tử `?` trong một hàm đọc file (sử dụng `std::fs::read_to_string`).
9. Viết `fn word_freq(text: &str) -> BTreeMap<String, usize>` dùng `entry`, in theo thứ tự alphabet. Vì sao không dùng `HashMap` để in?
10. Hoàn thiện `import` ở mục 9: thêm kiểm tra `pages` ≤ 10_000 (biến thể `RowError::TooLong(u32)`), và test 4 dòng (hợp lệ, rỗng, thiếu cột, `pages=abc`).
11. Viết hàm `fn safe_slice(s: &str, a: usize, b: usize) -> Option<&str>` không bao giờ panic, kể cả ở giữa ký tự UTF-8.

<details>
<summary>Gợi ý đáp án</summary>

1. `unwrap_or(d)` tính `d` **ngay** (kể cả không dùng); `unwrap_or_else(f)` chỉ gọi `f` khi cần — chọn khi mặc định tốn kém (cấp phát, gọi hàm).
2. `v[i]`, `map["k"]`, `s[a..b]` giữa ký tự, `unwrap`/`expect`, chia nguyên cho 0.
3. `Result<…, E>` hoặc `Option<…>` (và `E: From<LỗiNguồn>` với `Result`).
4. `é` chiếm 2 byte (UTF-8) → `len()` = 6, `chars().count()` = 5; `[0..2]` cắt giữa `é`, nên `get` trả `None`.
5. `collect::<Result>` dừng ở lỗi đầu tiên; `partition` giữ tất cả lỗi → dùng `partition` (hoặc vòng `for` thu lỗi).
6. `push` có thể tái cấp phát → `first` thành con trỏ treo; borrow checker chặn lúc biên dịch.
7. `v.iter().copied().max()`.
8. `fn read(p: &str) -> Result<String, std::io::Error> { std::fs::read_to_string(p) }` hoặc `let s = std::fs::read_to_string(p)?;` trong hàm trả `Result`.
9. `*m.entry(w.to_lowercase()).or_insert(0) += 1;` với `BTreeMap`; `HashMap` duyệt không ổn định.
10. Thêm `if pages > 10_000 { return Err(RowError::TooLong(pages)); }` sau parse.
11. `s.get(a..b)` — trả `None` nếu không nằm trên ranh giới ký tự hoặc vượt biên.
</details>

### Tự kiểm tra
- [ ] Tôi chuyển được `Option` ⇄ `Result` bằng `ok_or`/`ok` và biết khi nào cần.
- [ ] Tôi giải thích được `?` desugar thế nào và vì sao không trộn `Option`/`Result`.
- [ ] Tôi liệt kê được các chỗ panic ngầm và cách thay bằng `get`/`?`.
- [ ] Tôi dùng được `entry` API và nhớ rằng `HashMap` không có thứ tự ổn định.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d]] · → [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections Deep Dive]] · [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c: String & Numeric Internals]]
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] — `From`, `?`, `Error` trait · [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]] — thiết kế lỗi
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]] — ánh xạ lỗi sang HTTP
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]

---
*Bản gốc: Gemini Scribe, 10/04/2026. Depth-pass: 22/12/2026.*
