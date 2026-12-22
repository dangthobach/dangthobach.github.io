---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-21
tags: [rust, traits, conversions, error-handling, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-3-Struct-Enum-Trait, Bai-3b-Pattern-Matching-Advanced]
---

# Bài 3c: Standard Trait Ecosystem & Conversion Traits — Cái mà Java giấu trong `Object`

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024**. Nội dung này ổn định từ rất lâu (không phụ thuộc edition) ngoại trừ ghi chú về kiểu `!` ở mục 15, gắn với [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]] (1.100).

> [!abstract] Mục tiêu học
> 1. Thuộc 7 trait derive nền tảng và biết **hợp đồng** (contract) giữa chúng: `PartialEq`↔`Eq`↔`Hash`, `PartialOrd`↔`Ord`, `Clone`↔`Copy`.
> 2. Hiểu `?` **thực sự làm gì**: gọi `From::from` trên lỗi — và tự viết được chuỗi lỗi `From` cho ứng dụng.
> 3. Phân biệt `From/Into`, `TryFrom/TryInto`, `FromStr`, `AsRef`, `Borrow`, và cast `as`.
> 4. Đọc được lỗi compiler `E0277`, `E0204`, `E0117`, `E0599` thường gặp khi làm việc với trait.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-3-Struct-Enum-Trait|Bài 3]] (struct, enum, trait cơ bản) và [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]] (`let-else`, pattern).

Chào Chuyên gia Java, bạn dùng `equals()`, `hashCode()`, `compareTo()`, `toString()` mỗi ngày mà không nghĩ nhiều — vì chúng nằm sẵn trong `Object` hoặc bạn override bằng IDE generate code. Rust không có class cha ẩn nào cả: **mọi hành vi "chuẩn" đều là một trait riêng biệt**, và bạn phải khai báo rõ struct của mình implement cái nào. Đây là lỗ hổng lớn nhất nếu bỏ qua — vì `?` operator ở Bài 4, hay code Axum/SQLx sau này, đều ngầm dựa vào các trait này.

---

## 1. Bức tranh lớn

```mermaid
flowchart TD
    subgraph So_sanh["So sánh & băm"]
        PE["PartialEq"] --> EQ["Eq"]
        PE --> PO["PartialOrd"]
        EQ --> OR["Ord"]
        PO --> OR
        EQ -.hợp đồng.-> H["Hash"]
    end
    subgraph Sao_chep["Sao chép"]
        CL["Clone"] --> CO["Copy"]
    end
    subgraph Hien_thi["Biểu diễn chuỗi"]
        DB["Debug {:?}"]
        DI["Display {}"] --> TS["ToString (tự có)"]
    end
    subgraph Doi_kieu["Chuyển đổi"]
        FR["From"] --> IN["Into (tự có)"]
        TF["TryFrom"] --> TI["TryInto (tự có)"]
        FS["FromStr"] --> PA["str::parse"]
        AR["AsRef / AsMut"]
        BO["Borrow"]
    end
```

Có **ba kiểu "tự có"** (blanket impl) cần nhớ — viết vế trái là bạn được vế phải miễn phí:

| Bạn viết | Bạn được tặng | Chiều ngược lại |
|---|---|---|
| `impl From<A> for B` | `impl Into<B> for A` | Không nên tự viết `Into` (trừ khi bị orphan rule chặn) |
| `impl TryFrom<A> for B` | `impl TryInto<B> for A` | — |
| `impl Display for T` | `impl ToString for T` (`.to_string()`) | Đừng `impl ToString` tay |
| `impl FromStr for T` | `"..".parse::<T>()` | — |

---

## 2. `#[derive(...)]` — các trait nền tảng cần thuộc lòng

```rust
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
struct UserId(u64);
```

| Trait | Tương đương Java | Ý nghĩa | Tự động derive được khi nào |
|---|---|---|---|
| `Debug` | `toString()` (dạng debug) | in ra `{:?}` để debug | Luôn được nếu mọi field đều `Debug` |
| `Clone` | copy constructor thủ công | tạo bản sao độc lập (deep, tường minh) | Nếu mọi field đều `Clone` |
| `Copy` | (Java primitive tự copy) | copy bit-for-bit thay vì move | Chỉ khi type nhỏ, không có heap alloc (không `String`, `Vec`...) |
| `PartialEq`/`Eq` | `equals()` | so sánh `==` | `PartialEq` nếu field đều `PartialEq`; `Eq` thêm nếu không có `f32/f64` (vì `NaN != NaN`) |
| `PartialOrd`/`Ord` | `compareTo()` | so sánh `<`, `>`, sort | Tương tự, `Ord` cần field không chứa float |
| `Hash` | `hashCode()` | dùng làm key `HashMap`/`HashSet` | Nếu mọi field đều `Hash` — **bắt buộc nếu bạn muốn dùng struct làm key** |
| `Default` | constructor không tham số | giá trị mặc định | Nếu mọi field đều `Default` |

**Điểm khác biệt cốt lõi với Java:** `equals()`/`hashCode()` trong Java bạn có thể override sai (quên đồng bộ hashCode khi override equals → bug âm thầm trong HashMap). Rust buộc bạn derive/impl cả `PartialEq` VÀ `Hash` một cách tường minh, và compiler không cho bạn dùng struct làm `HashMap` key nếu thiếu `Hash` — lỗi này bắt ở compile-time, không phải runtime.

### 2.1 `derive` thực chất là gì?

`#[derive(Trait)]` là **macro sinh code `impl`** cho bạn, theo quy tắc cố định trên từng field. Có thể xem code đã sinh bằng `cargo expand`. Hệ quả cần nhớ:

| Trait | Hành vi do derive sinh ra |
|---|---|
| `PartialEq` | So sánh **từng field** theo thứ tự khai báo; enum: so variant rồi so dữ liệu |
| `PartialOrd`/`Ord` | So sánh **từ điển (lexicographic)** theo thứ tự field; enum: theo **thứ tự khai báo variant** (`Low < Mid < High`) |
| `Hash` | Băm từng field theo thứ tự |
| `Default` | `Default::default()` của từng field (số → 0, `bool` → false, `String` → `""`, `Option` → `None`) |
| `Clone` | `.clone()` từng field |

> [!tip] Thứ tự field = thứ tự so sánh
> `#[derive(PartialOrd)] struct Version { major, minor }` so `major` trước, rồi mới tới `minor`. Đổi thứ tự khai báo field là **đổi nghĩa** của phép so sánh — kiểm tra khi refactor.

`Default` + **struct update syntax** rất hay dùng cho config:

```rust
#[derive(Debug, Default, Clone)]
struct Config { name: String, retries: u32, verbose: bool, timeout_ms: Option<u64> }

let c = Config { name: "x".into(), retries: 3, ..Default::default() };
// Config { name: "x", retries: 3, verbose: false, timeout_ms: None }
```

### 2.2 Các hợp đồng giữa trait (nguồn bug số một)

| Hợp đồng | Quy tắc | Hậu quả khi vi phạm |
|---|---|---|
| `Eq` ⇒ `PartialEq` | `Eq` chỉ là "đánh dấu": quan hệ bằng là phản xạ (`a == a`) | `f64` không `Eq` vì `NaN != NaN` |
| `Hash` ↔ `Eq` | `a == b` ⇒ `hash(a) == hash(b)` | `HashMap`/`HashSet` **tìm không ra** phần tử "bằng" (xem demo bên dưới) |
| `Ord` ↔ `PartialOrd` ↔ `Eq` | Phải nhất quán với nhau | `sort`, `BTreeMap`, `BinaryHeap` cho kết quả sai/không xác định |
| `Copy` ⇒ `Clone` | `clone()` của `Copy` type phải tương đương copy | — |
| `Copy` | Không có `Drop`, mọi field đều `Copy` | Lỗi `E0204` |

Demo vi phạm `Hash`/`Eq` (đã chạy thật): `PartialEq` so sánh **không phân biệt hoa/thường** nhưng `Hash` lại băm nguyên chuỗi:

```rust
impl PartialEq for CaseInsensitive { fn eq(&self, o: &Self) -> bool { self.0.eq_ignore_ascii_case(&o.0) } }
impl Hash for CaseInsensitive { fn hash<H: Hasher>(&self, h: &mut H) { self.0.hash(h) } } // SAI

// set.insert("Abc"); set.contains("ABC")  →  false  dù  "Abc" == "ABC" là true
```

Đây đúng là bug `equals`/`hashCode` của Java — Rust chỉ **giúp** bạn tránh nếu bạn dùng `derive` cho cả hai, **không** chặn được khi bạn tự viết tay. Sửa: băm chuỗi đã `to_ascii_lowercase()`.

---

## 3. `Display` vs `Debug` — hai cách "in ra chuỗi", hai mục đích khác nhau

`Debug` (`{:?}`) là để dev đọc khi debug — có thể derive tự động. `Display` (`{}`) là để **người dùng cuối** đọc — không bao giờ derive được, bạn phải tự viết:

```rust
use std::fmt;

struct Money(u64); // cents

impl fmt::Display for Money {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}.{:02} VND", self.0 / 100, self.0 % 100)
    }
}
// So sánh Java: đây chính là việc bạn override toString()
```

Kết quả thật: `Money(123456)` → `1234.56 VND`; `Money(5).to_string()` → `0.05 VND`.

> [!note] `ToString` là hệ quả, không phải thứ để tự cài
> Cài `Display` là tự động có `.to_string()`. Cài tay `ToString` là sai idiom (và mất `{}`).

> [!warning] Đừng dùng `f64` cho tiền
> `Money(u64)` ở trên dùng **số nguyên đơn vị nhỏ nhất** — đúng chuẩn cho hệ thống ngân hàng; không dùng `f64` (sai số nhị phân).

---

## 4. `From` / `Into` — cơ chế thật sự đứng sau toán tử `?`

Ở Bài 4, bạn đã dùng `?` để propagate lỗi. Nhưng **tại sao** `fetch_from_db()?` trong một hàm trả `Result<T, MyError>` lại hoạt động dù `fetch_from_db` trả về `Result<T, DbError>` khác kiểu lỗi? Câu trả lời: `?` tự động gọi `MyError::from(db_error)` — và đây chính là `From` trait:

```rust
#[derive(Debug)]
enum AppError {
    Database(String),
    Validation(String),
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        AppError::Database(e.to_string())
    }
}

fn get_user(id: i64) -> Result<String, AppError> {
    let row = fetch_from_db(id)?; // sqlx::Error tự convert sang AppError nhờ From
    Ok(row)
}
```

Implement `From<A> for B` thì bạn **được tặng miễn phí** `Into<B> for A` (do blanket impl trong std) — nên bạn chỉ cần viết `From`, hiếm khi cần viết `Into` tay.

### 4.1 `?` desugar thành gì?

```rust
// let n = expr?;   ≈
let n = match expr {
    Ok(v)  => v,
    Err(e) => return Err(From::from(e)),   // ← chỗ gọi From
};
```

Với `Option`, `?` trả `None` sớm (không có `From` vì không mang lỗi). Hệ quả thiết kế: **một kiểu lỗi ứng dụng + nhiều `impl From<LỗiNguồn>`** = hàm chỉ cần viết `?` mà không `map_err` thủ công.

### 4.2 Ví dụ chạy được (không phụ thuộc crate ngoài)

```rust
use std::{fmt, num::ParseIntError};

#[derive(Debug)]
enum AppError { Parse(ParseIntError), Io(std::io::Error), Validation(String) }

impl From<ParseIntError> for AppError { fn from(e: ParseIntError) -> Self { AppError::Parse(e) } }
impl From<std::io::Error> for AppError { fn from(e: std::io::Error) -> Self { AppError::Io(e) } }

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            AppError::Parse(e) => write!(f, "parse: {e}"),
            AppError::Io(e) => write!(f, "io: {e}"),
            AppError::Validation(s) => write!(f, "invalid: {s}"),
        }
    }
}
impl std::error::Error for AppError {
    // source() giữ chuỗi nguyên nhân — dùng để log/backtrace theo "cause chain"
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self { AppError::Parse(e) => Some(e), AppError::Io(e) => Some(e), _ => None }
    }
}

fn read_num(s: &str) -> Result<i64, AppError> { let n: i64 = s.trim().parse()?; Ok(n) } // ParseIntError → AppError
fn read_file_len(p: &str) -> Result<usize, AppError> { Ok(std::fs::read_to_string(p)?.len()) } // io::Error → AppError
```

Kết quả thật: `read_num("42")` → `Ok(42)`; `read_num("4x2")` → lỗi `parse: invalid digit found in string`; `read_file_len("/nonexistent")` → `io: No such file or directory (os error 2)`.

`Box<dyn Error>` cũng nhận mọi lỗi nhờ một `From` có sẵn trong std — tiện cho `main`/prototype, nhưng **mất kiểu lỗi cụ thể** (không `match` được theo variant):

```rust
fn boxed(s: &str) -> Result<i64, Box<dyn std::error::Error>> { Ok(s.parse::<i64>()?) }
```

> [!tip] Khi nào enum lỗi tự viết, khi nào `Box<dyn Error>`?
> Thư viện / tầng domain: **enum lỗi** (người gọi cần phân biệt). `main`, script, test: `Box<dyn Error>` hoặc crate như `anyhow`. Chi tiết thiết kế lỗi ở [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4]] và Bài 8.

### 4.3 Orphan rule — vì sao đôi khi **không** viết được `From`

Bạn chỉ được `impl Trait for Type` nếu **trait hoặc type là của crate bạn**. Vì thế `impl From<io::Error> for String` (cả hai đều của std) bị `E0117`. Cách giải: bọc **newtype** của riêng bạn (`struct MyString(String)`) hoặc dùng enum lỗi riêng như trên.

---

## 5. `TryFrom` / `TryInto` — khi conversion có thể thất bại

`From` giả định convert luôn thành công. Khi không (ví dụ `i64` → `u8` có thể tràn số), dùng `TryFrom`:

```rust
use std::convert::TryFrom;

struct Percentage(u8);

impl TryFrom<i32> for Percentage {
    type Error = String;
    fn try_from(value: i32) -> Result<Self, Self::Error> {
        if (0..=100).contains(&value) {
            Ok(Percentage(value as u8))
        } else {
            Err(format!("{} không nằm trong khoảng 0-100", value))
        }
    }
}

let p = Percentage::try_from(150); // Err(...)
```

(Từ Edition 2021, `TryFrom`/`TryInto` có sẵn trong prelude nên `use std::convert::TryFrom;` không còn bắt buộc.) Cài `TryFrom` thì có luôn `TryInto`: `let p: Result<Percentage, _> = 77i32.try_into();`.

### 5.1 `as` cast vs `TryFrom` — hai thế giới khác nhau

`as` **không bao giờ lỗi**; nó cắt/bão hòa **im lặng**. Kết quả thật:

| Biểu thức | Giá trị | Ý nghĩa |
|---|---|---|
| `300i32 as u8` | `44` | cắt bit (300 mod 256) |
| `-1i32 as u32` | `4294967295` | diễn giải lại bit |
| `3.9f64 as u8` | `3` | cắt phần thập phân |
| `f64::NAN as u8` | `0` | NaN → 0 |
| `1e10f64 as u8` | `255` | bão hòa (saturating) |
| `u8::try_from(300i32)` | `Err(TryFromIntError(PosOverflow))` | báo lỗi tường minh |
| `u8::try_from(200i32)` | `Ok(200)` | |

> [!bug] Trong code nghiệp vụ, ưu tiên `try_from`
> `as` che mất tràn số — nguy hiểm với số tiền, số trang, mã hồ sơ. Quy tắc nhanh: **mở rộng không mất dữ liệu → `From`/`into()`** (`i64::from(7i32)`), **thu hẹp / đổi dấu → `try_from`**, `as` chỉ khi bạn *muốn* ngữ nghĩa cắt/bão hòa và đã ghi chú lý do.

---

## 6. `FromStr` và `.parse()` — parse chuỗi thành kiểu của bạn

`str::parse::<T>()` dùng `T: FromStr`. Implement `FromStr` cho kiểu domain (mã hồ sơ, cấu hình…) để gọi `.parse()` ở mọi nơi:

```rust
use std::str::FromStr;

#[derive(Debug, PartialEq)]
struct DocCode { prefix: String, seq: u32 }

impl FromStr for DocCode {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        let Some((p, n)) = s.split_once('-') else { return Err(format!("thiếu '-' trong {s}")) };
        let seq = n.parse::<u32>().map_err(|e| format!("seq lỗi: {e}"))?;
        Ok(DocCode { prefix: p.to_string(), seq })
    }
}
// "PDMS-12".parse::<DocCode>()  → Ok(DocCode { prefix: "PDMS", seq: 12 })
// "PDMS12".parse::<DocCode>()   → Err("thiếu '-' trong PDMS12")
```

Lưu ý `let-else` từ [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]]. Chọn trait: **`From`** = luôn thành công, **`TryFrom`** = có thể lỗi, nhận kiểu có cấu trúc; **`FromStr`** = đi từ **chuỗi**.

---

## 7. `AsRef` / `AsMut` — tại sao API Rust hay nhận `impl AsRef<str>`

Bạn sẽ thấy signature như `fn read_file(path: impl AsRef<Path>)` khắp chuẩn thư viện. `AsRef<T>` nghĩa là "tôi có thể mượn ra một `&T` từ chính mình" — cho phép hàm nhận cả `String`, `&str`, `&String` mà không cần overload:

```rust
fn print_len(s: impl AsRef<str>) {
    println!("{}", s.as_ref().len());
}
print_len("hello");           // &str
print_len(String::from("hi")); // String
```

So với Java: gần giống việc một method nhận `CharSequence` thay vì buộc `String` cụ thể — nhưng ở Rust cơ chế này zero-cost, resolve tại compile-time (static dispatch), không qua interface runtime.

> [!warning] Đừng lạm dụng
> Mỗi `impl AsRef<…>` là một **bản sao hàm** (monomorphization) cho mỗi kiểu gọi. Với hàm lớn, hãy để vỏ mỏng `AsRef` gọi vào hàm lõi nhận `&str`/`&Path` để tránh phình binary.

---

## 8. `Borrow` / `BorrowMut` — anh em họ dễ nhầm với `AsRef`

`Borrow` gần giống `AsRef` nhưng có thêm ràng buộc: `Hash`/`Eq`/`Ord` của `T` và của `Borrowed` phải cho ra **kết quả giống nhau**. Đây là lý do `HashMap<String, V>` cho phép bạn `.get("key")` bằng `&str` thay vì phải tạo `String` mới — vì `String: Borrow<str>`.

```rust
use std::collections::HashMap;
let mut map: HashMap<String, i32> = HashMap::new();
map.insert(String::from("a"), 1);
map.get("a"); // &str, không cần String::from("a") — nhờ Borrow<str>
```

| | `AsRef<T>` | `Borrow<T>` |
|---|---|---|
| Hợp đồng về `Hash`/`Eq`/`Ord` | Không | **Có** (kết quả phải trùng) |
| Dùng cho | tham số linh hoạt (`impl AsRef<Path>`) | key lookup trong `HashMap`/`BTreeMap` |
| Ví dụ | `String: AsRef<str>`, `AsRef<[u8]>`, `AsRef<Path>` | `String: Borrow<str>`, `Vec<T>: Borrow<[T]>` |

---

## 9. Cheat Sheet

| Rust | Java tương đương | Khi dùng |
|---|---|---|
| `#[derive(Debug)]` | `toString()` debug | luôn nên có trên mọi struct/enum |
| `Display` | `toString()` | khi cần in cho end-user |
| `From<A> for B` | constructor nhận A, hoặc converter static | convert không lỗi, dùng với `?` |
| `TryFrom<A> for B` | factory method ném exception | convert có thể lỗi |
| `FromStr` | `Integer.parseInt`, `valueOf(String)` | parse từ chuỗi, dùng `.parse()` |
| `AsRef<T>` | nhận interface `CharSequence`-style | hàm nhận nhiều kiểu string/path |
| `Borrow<T>` | — (không có tương đương trực tiếp) | lookup trong map bằng kiểu mượn |
| `Default` | constructor không tham số / builder mặc định | config, struct update `..Default::default()` |

---

## 10. Thực chiến PDMS: kiểu domain "đúng ngay từ đầu"

Ví dụ tích hợp: định danh hồ sơ kiểu **newtype** có đủ trait để làm key, so sánh, in log, parse từ Kafka header, và chuyển lỗi bằng `?`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
struct UserId(u64);              // Copy: nhỏ, không heap → truyền giá trị thoải mái

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DocCode { prefix: String, seq: u32 }   // Clone (không Copy vì có String); làm key HashMap
// + impl FromStr (mục 6) + impl Display để in "PDMS-000012"
```

Nguyên tắc rút ra:
- **Key của `HashMap`/`HashSet`** ⇒ cần `Eq + Hash` (nên derive cả hai cùng lúc).
- **ID nhỏ** (số) ⇒ thêm `Copy` để tránh `.clone()` rải rác; **có `String`** ⇒ chỉ `Clone`.
- **Mọi kiểu lỗi** ⇒ `Debug + Display + std::error::Error` + `impl From<…>` cho từng lỗi nguồn (SQLx, Kafka, serde…) để `?` chạy suốt các tầng.
- **API nội bộ nhận chuỗi** ⇒ `impl AsRef<str>` hoặc đơn giản `&str`; **lookup map** ⇒ truyền `&str` nhờ `Borrow`.

---

## 11. Java / Go mapping

| Khái niệm | Java | Go | Rust |
|---|---|---|---|
| So sánh bằng | `equals()` (override tay) | `==` (so sánh struct tự động, nếu comparable) | `PartialEq` (derive) |
| Băm | `hashCode()` (phải đồng bộ `equals`) | map key phải comparable, không có hook | `Hash` (derive, phải khớp `Eq`) |
| Thứ tự | `Comparable.compareTo` | `sort.Slice` + hàm less / `cmp.Compare` | `Ord`/`PartialOrd` |
| Sao chép | `clone()` (hay bị lỗi thiết kế) / copy constructor | gán struct = copy bit | `Clone`, `Copy` |
| In chuỗi | `toString()` | `String() string` (`fmt.Stringer`) | `Display` / `Debug` |
| Chuyển lỗi | `catch` + `throw new …(cause)` | `fmt.Errorf("…: %w", err)` | `From` + `?` |
| Parse chuỗi | `Integer.parseInt` (ném exception) | `strconv.Atoi` (trả `(v, err)`) | `FromStr` / `.parse()` (trả `Result`) |
| Giá trị mặc định | field default / constructor | **zero value** | `Default` |

> [!info] Go: zero value vs `Default`
> Go cho mọi kiểu một *zero value* tự động. Rust **không** có — bạn chọn `Default` tường minh (và không phải kiểu nào cũng có giá trị mặc định hợp lý, ví dụ một `UserId` "rỗng").

---

## 12. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi compiler | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0277: the trait bound K: Hash is not satisfied` (khi `HashMap::insert`) | Key thiếu `Hash` | `#[derive(Hash)]` cùng với `PartialEq, Eq` |
| `E0204: the trait Copy cannot be implemented for this type` | Có field `String`/`Vec`… không `Copy` | Bỏ `Copy`, chỉ `Clone`; hoặc đổi field sang kiểu `Copy` |
| `E0277: the trait bound f64: Eq is not satisfied` (và `f64: Ord`) | Derive `Eq`/`Ord` với field `f64` | Chỉ `PartialEq`/`PartialOrd`; hoặc bọc kiểu có thứ tự toàn phần (vd. số nguyên đơn vị nhỏ nhất) |
| `E0277: ? couldn't convert the error to MyErr` | Thiếu `impl From<LỗiNguồn> for MyErr` | Thêm `impl From<…>` hoặc `.map_err(MyErr::from)` |
| `E0117: only traits defined in the current crate can be implemented for types defined outside` | Orphan rule (`From<io::Error> for String`) | Newtype của bạn, hoặc enum lỗi riêng |
| `E0277: P doesn't implement std::fmt::Display` | `println!("{}", p)` với kiểu không có `Display` | `impl Display`, hoặc dùng `{:?}` với `Debug` |
| `E0599: method clone exists for struct H<N>, but its trait bounds were not satisfied` | `#[derive(Clone)]` trên `struct H<T>(Arc<T>)` **tự thêm bound `T: Clone`** dù `Arc<T>` luôn clone được | `impl Clone for H<T> { fn clone(&self) -> Self { H(Arc::clone(&self.0)) } }` (gợi ý của compiler: *manually implementing the trait to avoid undesired bounds*) |
| `E0382: borrow of moved value` | Type không `Copy`, `let b = a;` move | `.clone()`, truyền `&a`, hoặc thêm `Copy` nếu hợp lý |
| `E0283: type annotations needed` (`let x = 5u8.into();`) | `Into<_>` có nhiều đích có thể | Ghi kiểu: `let x: u32 = 5u8.into();` |
| *Không có lỗi biên dịch* — `set.contains(&"ABC")` trả `false` dù `"Abc" == "ABC"` | `Hash` tự viết không khớp `Eq` | Băm đúng dạng chuẩn hóa (vd. lowercase), hoặc dùng `derive` cho cả hai |

> [!bug] Cạm bẫy "derive trên generic"
> `derive` sinh bound `T: Trait` cho **mọi** tham số kiểu, ngay cả khi chỉ giữ `Arc<T>`/`PhantomData<T>`. Dấu hiệu: lỗi `E0599` trên kiểu generic bọc `Arc`. Cài tay là cách chuẩn.

---

## 13. Performance

Không có benchmark ở bài này, nên không có con số; mô hình chi phí:

- **Derive** sinh code thông thường — không chi phí ẩn. `Copy` type được truyền bằng giá trị (memcpy); với kiểu lớn (hàng trăm byte) hãy truyền `&T` thay vì `Copy`.
- **`Clone`** của `String`/`Vec` là **cấp phát + copy** — thủ phạm thường gặp của chậm trong vòng nóng. Dùng `&`, `Rc`/`Arc`, hoặc `Cow<str>` khi chỉ *đôi khi* cần sở hữu.
- **`Into`/`From`** thường bị inline; `impl AsRef<T>` là **static dispatch** (nhanh hơn `dyn`, đổi lại kích thước binary).
- **`Hash`**: dùng `SipHash` mặc định (chống HashDoS, không nhanh nhất). Với key nội bộ tin cậy mới cân nhắc hasher nhanh hơn (đo trước); không đổi cho dữ liệu nhập từ ngoài.
- **`to_string()` qua `Display`** cấp phát một `String` mới; trong log nóng hãy `write!` thẳng vào buffer/`format_args!`.
- Kiểm chứng bằng `criterion`/`divan`, `cargo expand` để xem code derive.

---

## 14. Modern Rust note

| Cách cũ | Cách mới | Ghi chú |
|---|---|---|
| `use std::convert::{TryFrom, TryInto};` | không cần import | `TryFrom`/`TryInto` có trong prelude từ Edition 2021 |
| Viết `impl Into<B> for A` | Viết `impl From<A> for B` | Blanket impl tự cho `Into` |
| `x as u8` trong logic nghiệp vụ | `u8::try_from(x)?` | Tránh cắt/bão hòa im lặng |
| `match s.parse() { Ok(v) => v, Err(_) => return … }` | `let Ok(v) = s.parse() else { return … };` | `let-else` (1.65) — xem [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b]] |
| Tự viết `impl Error` + `Display` + `From` lặp lại | Crate dẫn xuất (vd. `thiserror`) | Chỉ là giảm boilerplate; hiểu cơ chế `From` ở bài này trước. Phiên bản crate **chưa tra lại** — kiểm tra trước khi ghim |

> [!info] Rust 1.100 và kiểu `!`
> Từ 1.100 `std::convert::Infallible` là alias của kiểu never `!` ([[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]). Liên quan trực tiếp tới `TryFrom` kiểu "luôn thành công" (lỗi không thể xảy ra). Phần này chưa được compile ở bài này.

---

## 15. Bài tập

### Tầng 1 — Nhớ
1. Kể tên 3 trait mà bạn viết tay thì nhận miễn phí một trait khác (cặp trait).
2. Vì sao `#[derive(Eq)]` không dùng được với field `f64`?
3. `From` và `TryFrom` khác nhau ở đâu? `FromStr` đứng ở vị trí nào?

### Tầng 2 — Hiểu
4. Viết lại (bằng `match`) đoạn mà `let n: i64 = s.parse()?;` desugar ra, trong hàm trả `Result<i64, AppError>`.
5. Giải thích vì sao `HashMap<String, V>::get("key")` không cần tạo `String`. Hợp đồng nào của `Borrow` làm điều này an toàn?
6. Tại sao `#[derive(Clone)] struct H<T>(Arc<T>)` không clone được khi `T` không `Clone`, và sửa thế nào?

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Định nghĩa struct `Temperature(f64)` (đơn vị Celsius), derive `Debug`, và tự viết `Display` in ra dạng `"25.0°C"`.
8. *(bài tập gốc)* Viết `impl From<io::Error> for AppError` (tự định nghĩa `AppError`) rồi dùng `?` trong một hàm đọc file để kiểm chứng conversion tự động hoạt động.
9. *(bài tập gốc)* Viết `TryFrom<u32> for Age` sao cho `Age` chỉ nhận giá trị 0-150, trả lỗi nếu vượt.
10. Cài `DocCode` (mã hồ sơ `"PDMS-000123"`): derive `Debug, Clone, PartialEq, Eq, Hash`, tự viết `Display` (đệm số 6 chữ số) và `FromStr`. Kiểm tra `parse` → `to_string` là phép nghịch đảo, và dùng nó làm key `HashMap`.
11. Tái hiện bug `Hash`/`Eq` ở mục 2.2 rồi sửa; viết test chứng minh `contains` đúng sau khi sửa.

<details>
<summary>Gợi ý đáp án</summary>

1. `From`→`Into`, `TryFrom`→`TryInto`, `Display`→`ToString` (cũng `FromStr`→`parse`).
2. `Eq` đòi quan hệ bằng phản xạ; `NaN != NaN` phá điều đó.
3. `From` luôn thành công; `TryFrom` trả `Result`; `FromStr` chuyển **từ `&str`** (dùng qua `.parse()`).
4. `let n = match s.parse::<i64>() { Ok(v) => v, Err(e) => return Err(From::from(e)) };`
5. `String: Borrow<str>` — hợp đồng: `Hash` và `Eq` của `String` và `str` cho cùng kết quả.
6. `derive` thêm bound `T: Clone`; sửa bằng `impl<T> Clone for H<T> { fn clone(&self) -> Self { H(Arc::clone(&self.0)) } }`.
7. `write!(f, "{:.1}°C", self.0)`.
8. Xem `read_file_len` ở mục 4.2.
9. `if v <= 150 { Ok(Age(v as u8)) } else { Err(…) }` — hoặc dùng `u8::try_from(v)` rồi kiểm tra tiếp.
10. `format!("{}-{:06}", prefix, seq)`; `parse` nên từ chối chuỗi thiếu `-`.
11. Sửa: `self.0.to_ascii_lowercase().hash(h)`; test: `set.insert(A("Abc")); assert!(set.contains(&A("ABC")));`.
</details>

### Tự kiểm tra
- [ ] Tôi giải thích được `?` gọi `From::from` ở đâu và vì sao có `Into` miễn phí.
- [ ] Tôi biết khi nào dùng `From`, `TryFrom`, `FromStr`, `as`.
- [ ] Tôi nêu được hợp đồng `Hash` ↔ `Eq` và hậu quả khi vi phạm.
- [ ] Tôi nhận ra lỗi `derive` trên generic (`E0599`) và cách cài tay.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-3b-Pattern-Matching-Advanced|Bài 3b: Pattern Matching nâng cao]] · → [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d: Operator Overloading]]
- [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4: Error Handling & Collections]] — `?`, `Box<dyn Error>`, thiết kế lỗi
- [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections]] — `HashMap`, `Borrow`, `Hash`
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
