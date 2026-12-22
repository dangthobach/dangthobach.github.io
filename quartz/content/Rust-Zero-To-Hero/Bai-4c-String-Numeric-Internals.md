---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-22
tags: [rust, string, utf-8, integer-overflow, cast, cow, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-4-Error-Handling-Collections, Bai-3c-Standard-Traits-Conversions]
---

# Bài 4c: String & Numeric Internals — Vì sao `s[0]` không compile và `i32 + 1` có thể panic

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024**, ở cả build **debug** và **release** khi bàn về tràn số. Nội dung ổn định, không phụ thuộc edition. Mốc version của từng hàm nhỏ (`abs_diff`, `rem_euclid`, `is_none_or`…) chưa tra release notes.

> [!abstract] Mục tiêu học
> 1. Hiểu `String`/`&str` là **UTF-8 byte** và phân biệt ba đơn vị: **byte**, **`char` (Unicode scalar)**, **grapheme** (ký tự người nhìn thấy).
> 2. Dùng `Cow<str>` để tránh cấp phát ở "happy path"; biết khi nào cần `OsStr`/`CString` thay cho `String`.
> 3. Nắm **tràn số**: debug panic, release wrap; chọn đúng `checked_/wrapping_/saturating_/overflowing_`.
> 4. Dùng `as` có ý thức, ưu tiên `TryFrom`; hiểu cạm bẫy của `f64` (đặc biệt với tiền).
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4]] (String vs &str, panic) và [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (`TryFrom`, `as`).

Chào Chuyên gia Java, `String` trong Java là UTF-16, index bằng `charAt(i)` luôn O(1) và không bao giờ panic. Số nguyên Java overflow âm thầm (`Integer.MAX_VALUE + 1` = số âm, không lỗi, không cảnh báo). Rust ngược lại hoàn toàn ở cả hai điểm — và hiểu tại sao sẽ cứu bạn khỏi rất nhiều giờ debug sau này.

---

## 1. Bức tranh lớn

```mermaid
flowchart TD
    subgraph Chuoi["Chuỗi: 3 'đơn vị' khác nhau"]
        B["byte (u8)<br/>len() đếm cái này"] --> C["char<br/>(Unicode scalar, 4 byte trong bộ nhớ)<br/>chars().count()"] --> G["grapheme cluster<br/>(ký tự người nhìn thấy)<br/>cần crate unicode-segmentation"]
    end
    subgraph So["Số nguyên: hành vi tràn"]
        D["debug: panic"] 
        R["release: wrap (mặc định)"]
        T["tường minh: checked / wrapping / saturating / overflowing"]
    end
```

| | Java | Rust |
|---|---|---|
| Chuỗi | UTF-16, `length()` = số code unit | UTF-8, `len()` = **số byte**; `chars().count()` = số `char` |
| Index theo vị trí | `charAt(i)` O(1) | **không có** `s[i]`; `chars().nth(i)` O(n) |
| Tràn số `int` | luôn wrap | debug panic / release wrap |
| Cast số | ép kiểu, mất dữ liệu âm thầm | `as` (âm thầm) / `TryFrom` (có `Result`) |

---

## 2. UTF-8 Internals — tại sao `s[0]` không compile

`String`/`&str` trong Rust là UTF-8 **byte sequence**, không phải mảng ký tự cố định độ rộng. Một ký tự Unicode có thể chiếm 1-4 byte, nên "ký tự thứ i" không map 1-1 với "byte thứ i":

```rust
let s = String::from("chào");
// s[0] // LỖI COMPILE: `String` không implement `Index<usize>` — cố tình cấm!

let bytes = s.as_bytes();      // &[u8] — byte thô
let chars: Vec<char> = s.chars().collect(); // ['c','h','à','o'] — 4 char, nhưng 'à' chiếm 2 byte

println!("byte len: {}", s.len());        // 5 (byte), không phải 4
println!("char count: {}", s.chars().count()); // 4
```

Kết quả thật: `bytes = [99, 104, 195, 160, 111]` — chú ý `à` là hai byte `195, 160`. `char_indices()` cho `[(0,'c'), (1,'h'), (2,'à'), (4,'o')]`: vị trí byte nhảy từ 2 sang **4** vì `à` chiếm byte 2 và 3.

```mermaid
flowchart LR
    subgraph "chào (5 byte)"
    b0["c<br/>byte 0"] --- b1["h<br/>byte 1"] --- b2["à<br/>byte 2..3"] --- b4["o<br/>byte 4"]
    end
```

Rust **cố tình không cho** `s[i]` compile vì phép đó dễ ngộ nhận là O(1) trong khi thực chất phải duyệt byte để tìm char boundary. Muốn substring theo byte range, dùng slice — nhưng **phải cắt đúng char boundary**:

```rust
let s = "chào bạn";
let slice = &s[0..4]; // OK: "chào" kết thúc đúng byte 4? cẩn thận, "chào" có 'à' 2 byte
// nếu cắt giữa byte của 'à' -> panic runtime: "byte index is not a char boundary"
```

> [!warning] Đính chính (22/12/2026)
> Hai chỗ ở bản gốc **chưa đúng**, đã kiểm bằng chạy thật:
> 1. **Cắt giữa ký tự là *panic*, không phải UB.** Rust an toàn không bao giờ có UB ở đây; phép cắt luôn được kiểm tra biên ký tự.
> 2. **`&"chào bạn"[0..4]` không phải `"chào"`** mà là **`"chà"`**: `c`(1) + `h`(1) + `à`(2) = 4 byte; `"chào"` dài **5** byte nên phải là `[0..5]`. Còn `[0..3]` rơi **giữa** `à` ⇒ panic (`t.get(0..3)` trả `None`; `t.is_char_boundary(3) == false`).

Công cụ an toàn:

| Mục đích | Cách làm | Ghi chú |
|---|---|---|
| Cắt theo byte, không panic | `s.get(a..b)` → `Option<&str>` | `None` nếu không ở ranh giới ký tự hoặc vượt biên |
| Kiểm ranh giới | `s.is_char_boundary(i)` | |
| Lấy ký tự thứ n | `s.chars().nth(n)` | **O(n)** |
| Vị trí byte + ký tự | `s.char_indices()` | dùng để cắt đúng chỗ |
| Duyệt byte | `s.bytes()` / `as_bytes()` | khi xử lý giao thức ASCII |

### 2.1 Ba đơn vị: byte ≠ `char` ≠ grapheme

Chạy thật:

| Chuỗi | `len()` (byte) | `chars().count()` | Ghi chú |
|---|---|---|---|
| `"\u{e0}"` (`à` dựng sẵn, **NFC**) | 2 | 1 | một code point |
| `"a\u{0300}"` (`a` + dấu huyền ghép, **NFD**) | 3 | 2 | **hiển thị giống hệt** `à` |
| `"👨‍👩‍👧"` (emoji gia đình = 3 emoji nối bằng ZWJ) | 18 | 5 | 1 grapheme nhìn thấy, 5 `char` |

Và `"\u{e0}" == "a\u{0300}"` là **`false`** — hai chuỗi trông giống nhau nhưng **khác nhau theo byte**. Với tiếng Việt: chữ có dấu có thể được lưu **dựng sẵn (NFC)** hoặc **tách dấu (NFD)** tùy nguồn nhập (bàn phím, hệ điều hành, file import). So sánh/tìm kiếm/băm chuỗi người dùng phải **chuẩn hóa về một dạng** (thường NFC) trước — dùng crate như `unicode-normalization` (phiên bản chưa tra), và `unicode-segmentation` cho grapheme.

> [!tip] Khi nào đủ dùng `chars()`?
> `chars()` đúng cho phần lớn xử lý "theo ký tự" **sau khi chuẩn hóa NFC** với tiếng Việt. Chỉ khi cần "ký tự nhìn thấy" (đếm để cắt hiển thị, emoji, chữ tổ hợp) mới cần grapheme.

### 2.2 Đổi hoa/thường theo Unicode, không phải theo byte

`"ß".to_uppercase()` ra **`"SS"`** (độ dài đổi!), `"ǅ".to_lowercase()` ra `"ǆ"`. Vì vậy `to_uppercase`/`to_lowercase` **trả `String` mới** (cấp phát) chứ không đổi tại chỗ; chỉ ASCII mới có `to_ascii_uppercase` rẻ hơn (và `make_ascii_uppercase` đổi tại chỗ). So sánh không phân biệt hoa/thường cho ASCII: `eq_ignore_ascii_case`; cho Unicode đầy đủ cần xử lý case-folding (crate chuyên dụng).

### 2.3 Tạo `String` từ byte: có thể thất bại

```rust
String::from_utf8(vec![0xff, 0xfe])          // Err(FromUtf8Error)  — byte không hợp lệ
String::from_utf8_lossy(&[b'a', 0xff])       // "a�"  — thay byte hỏng bằng U+FFFD
```

`from_utf8_lossy` trả **`Cow<str>`**: nếu input **đã hợp lệ** thì `Borrowed` (không cấp phát — chạy thật: `from_utf8_lossy(b"abc")` là `Borrowed`), nếu có byte hỏng thì `Owned` (`"a\xff"` là `Owned`). Đó là ví dụ thực tế đầu tiên của `Cow` ngay trong std → mục tiếp theo.

---

## 3. `Cow<str>` — Clone-on-Write, tránh alloc thừa

`Cow<'a, str>` (Clone on Write) là enum `Borrowed(&'a str)` hoặc `Owned(String)` — cho phép một hàm trả về **hoặc** borrow (không alloc) **hoặc** owned string (khi thực sự cần sửa), tùy runtime:

```rust
use std::borrow::Cow;

fn normalize(input: &str) -> Cow<str> {
    if input.contains(' ') {
        Cow::Owned(input.replace(' ', "_")) // cần alloc mới vì phải sửa
    } else {
        Cow::Borrowed(input) // không cần alloc, trả thẳng borrow
    }
}
```

Dùng khi viết hàm xử lý string mà **đa số trường hợp không cần sửa gì** — tránh alloc `String` mới một cách lãng phí ở "happy path".

Kết quả thật: `normalize("a b")` → `Owned("a_b")`; `normalize("ab")` → `Borrowed`. Các thao tác thường dùng:

| Thao tác | Ý nghĩa |
|---|---|
| `cow.to_mut()` | Lấy `&mut String`; **nếu đang `Borrowed` thì clone ra `Owned` lúc đó** (clone-on-write). Ví dụ: `c.to_mut().push('!')` → `"ab!"`, kiểu thành `Owned` |
| `cow.into_owned()` | Biến thành `String` (clone nếu đang `Borrowed`) |
| `&*cow` / `cow.as_ref()` | Dùng như `&str` (Deref) — hầu hết code **không cần quan tâm** biến thể nào |

> [!warning] `Cow` không phải phép màu
> `Cow::Borrowed(&s)` với `s` là biến cục bộ bị `E0515: cannot return value referencing local variable` (đã chạy thật) — `Borrowed` vẫn tuân thủ lifetime. `Cow` mua được **không cấp phát khi không cần sửa**, đổi lại là chữ ký có lifetime và một nhánh `match` ngầm.

---

## 4. `OsString` / `CString` — khi chạm biên giới OS/FFI (liên hệ Bài 19)

`String` của Rust luôn valid UTF-8 — nhưng đường dẫn file trên Linux, hay tham số dòng lệnh, không đảm bảo là UTF-8 hợp lệ. Đó là lý do có `OsString`/`OsStr` (path, env var, args) và `CString`/`CStr` (chuỗi C, kết thúc bằng byte `\0`, dùng khi gọi FFI). Bài 19 (Unsafe/FFI) sẽ dùng `CString` khi truyền string qua `extern "C"` — ở đây chỉ cần nhớ: **không phải mọi "chuỗi" trong hệ thống đều là `String` Rust chuẩn**, có 3-4 kiểu string khác nhau cho 3-4 ngữ cảnh khác nhau.

| Kiểu | Dùng cho | Chuyển sang `String` |
|---|---|---|
| `String` / `&str` | Văn bản UTF-8 | — |
| `OsString` / `&OsStr` | Path, env, args | `to_str() -> Option<&str>` hoặc `to_string_lossy() -> Cow<str>` |
| `PathBuf` / `&Path` | Đường dẫn | `path.to_str()` (`Some("/tmp/x")` thật) |
| `CString` / `&CStr` | Chuỗi kết thúc `\0` cho C | `CString::new(s)` **thất bại** nếu `s` chứa `\0` (`NulError` — kiểm thật: `CString::new("a\0b")` là `Err`) |
| `Vec<u8>` / `&[u8]` | Dữ liệu nhị phân | `String::from_utf8(..)` |

Quy tắc: **đừng ép mọi path thành `String`** (`to_str().unwrap()` panic với tên file không UTF-8). Nhận `impl AsRef<Path>` cho hàm API (xem Bài 3c).

---

## 5. Integer Overflow — khác biệt sống còn với Java

Java: `Integer.MAX_VALUE + 1` luôn = `Integer.MIN_VALUE`, im lặng, mọi lúc. Rust: hành vi **khác nhau giữa debug và release build** — đây là điểm gây bất ngờ lớn nhất cho người mới:

```rust
let x: u8 = 255;
let y = x + 1;
// debug build: PANIC "attempt to add with overflow"
// release build (--release): wrap về 0, KHÔNG panic, KHÔNG cảnh báo
```

> [!warning] Đính chính (22/12/2026): ví dụ trên **không biên dịch được**
> Khi giá trị **biết lúc biên dịch**, compiler từ chối bằng lint **deny-by-default** `arithmetic_overflow`: *error: this arithmetic operation will overflow*. (Tương tự, `let n: u8 = 256;` bị `overflowing_literals`: *literal out of range for u8*; `let n: u32 = -1;` bị `E0600: cannot apply unary operator - to type u32`.) Để thấy hành vi **lúc chạy**, giá trị phải đến từ nơi compiler không biết trước — đầu vào, hoặc `std::hint::black_box` khi thử nghiệm.

Chạy thật với `black_box(255u8) + black_box(1u8)` trong `catch_unwind`:

| Build | Kết quả |
|---|---|
| debug (`cargo run`) | panic: `attempt to add with overflow` |
| release (`cargo run --release`) | `Ok(0)` — **wrap im lặng** |

Cũng chạy thật: `Vec::<i32>::new().len() - 1` (kiểu `usize`) ⇒ debug panic `attempt to subtract with overflow`, **release trả `18446744073709551615`**. Đây là bug kinh điển: `len() - 1` khi rỗng. Dùng `v.len().checked_sub(1)` hoặc `saturating_sub`, hoặc `v.last()`.

Vì hành vi implicit này nguy hiểm (đúng ở debug, sai âm thầm ở release), Rust cung cấp 4 họ method tường minh — **nên dùng chúng thay vì `+` trần trong code liên quan tới tiền, index, hay input từ bên ngoài:**

```rust
let x: u8 = 250;

x.wrapping_add(10);    // Some kiểu Java: wrap vòng, luôn trả giá trị, = 4
x.checked_add(10);     // None nếu overflow, Some(x) nếu không — dùng với `?` hoặc match
x.saturating_add(10);  // ghim ở biên: = 255 (u8::MAX), không wrap, không panic
x.overflowing_add(10); // (4, true) — trả cả giá trị wrap VÀ cờ báo có overflow không
```

Kết quả thật: `4`, `None`, `255`, `(4, true)`.

**Quy tắc thực dụng:** dùng `checked_*` khi bạn cần biết và xử lý lỗi (ví dụ cộng tiền), `saturating_*` khi muốn "ghim ở giới hạn hợp lý" (ví dụ tuổi, phần trăm), `wrapping_*` chỉ khi bạn CHỦ ĐỘNG muốn hành vi vòng (hash function, checksum).

### 5.1 Các góc khuất khác

| Biểu thức (đã chạy thật) | Kết quả | Bài học |
|---|---|---|
| `i32::MIN.checked_abs()` | `None` | `abs(MIN)` tràn (không có `+2147483648`); `wrapping_abs()` = `-2147483648` |
| `i32::MIN.checked_div(-1)` | `None` | `MIN / -1` tràn; **luôn panic** nếu viết trần |
| `-7 % 3` | `-1` | `%` là **phần dư theo dấu số bị chia** (giống Java); khác `rem_euclid` |
| `(-7i32).rem_euclid(3)` / `div_euclid(3)` | `2` / `-3` | dùng khi cần modulo không âm (chỉ số vòng, băm bucket) |
| `7u32.abs_diff(10)` | `3` | hiệu tuyệt đối **không tràn** cho số không dấu |
| `10i32.checked_pow(10)` | `None` | `pow` cũng tràn |
| chia số nguyên cho `0` | luôn panic (mọi build) | `checked_div` |

### 5.2 Bật kiểm tra tràn ở release

`overflow-checks` có thể bật trong profile `Cargo.toml` (ví dụ cho dịch vụ tài chính chấp nhận chi phí nhỏ để **không bao giờ wrap im lặng**):

```toml
[profile.release]
overflow-checks = true
```

Đánh đổi: thêm nhánh kiểm tra ở mỗi phép số học (chi phí **phải tự đo**). Chi tiết profile: [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b]]. Với kiểu tiền, hãy dùng newtype với phép cộng `checked` (Bài 3d).

---

## 6. Cast `as` — con dao hai lưỡi

```rust
let big: i64 = 300;
let small = big as u8; // = 44 (300 % 256), KHÔNG panic, KHÔNG cảnh báo — truncation âm thầm!

let negative: i32 = -1;
let unsigned = negative as u32; // = 4294967295 — bit pattern giữ nguyên, ý nghĩa đổi hoàn toàn

let f = 3.99_f64;
let i = f as i32; // = 3, truncate về 0 (không round)
```

`as` **không bao giờ panic** — nó luôn "cố cast bằng được" theo quy tắc bit-level, kể cả khi kết quả vô nghĩa. Muốn cast an toàn có kiểm tra, dùng `TryFrom`/`TryInto` (đã học ở Bài 3c):

```rust
use std::convert::TryFrom;
let big: i64 = 300;
let small: Result<u8, _> = u8::try_from(big); // Err — báo lỗi thay vì âm thầm sai
```

Thêm kết quả thật:

| Biểu thức | Giá trị | Ghi chú |
|---|---|---|
| `300i64 as u8` | `44` | cắt bit |
| `u8::try_from(300i64)` / `u8::try_from(200i64)` | `Err(TryFromIntError(PosOverflow))` / `Ok(200)` | |
| `-1i32 as u32` | `4294967295` | |
| `3.99f64 as i32` / `-3.99f64 as i32` | `3` / `-3` | cắt về **0**, không làm tròn |
| `200u8 as i8` | `-56` | diễn giải lại bit |
| `65u8 as char` | `'A'` | chỉ `u8 → char` được dùng `as` |
| `char::from_u32(0x1F600)` | `Some('😀')` | `u32 → char` phải qua hàm kiểm tra |
| `char::from_digit(7, 10)` | `Some('7')` | |

Float → int bằng `as` **bão hòa** (và `NaN → 0`) — xem Bài 3c mục 5.1.

---

## 7. Số thực: `f64` không phải để tính tiền

Chạy thật:

```rust
0.1 + 0.2                               // 0.30000000000000004
0.1 + 0.2 == 0.3                        // false
(0.1f64 + 0.2 - 0.3).abs() < f64::EPSILON   // true  (so sánh theo ngưỡng)
f64::NAN == f64::NAN                    // false   (NaN không bằng chính nó)
```

> [!bug] Compiler cảnh báo `NaN == NaN`
> Viết trần `f64::NAN == f64::NAN` bị lint `invalid_nan_comparisons` cảnh báo (nên dùng `.is_nan()`). Đây là lý do `f64` **không** `Eq`/`Ord`/`Hash` (Bài 3c, Bài 4b): `sort` cần `sort_by(f64::total_cmp)` — chạy thật: `[2.5, -1.0, 9.0]` → `[-1.0, 2.5, 9.0]`.

**Với tiền/số lượng nghiệp vụ:** dùng **số nguyên đơn vị nhỏ nhất** (`i64` đồng/xu) hoặc kiểu decimal chuyên dụng; so sánh float chỉ theo ngưỡng. Chia/làm tròn tiền cần quy tắc làm tròn nghiệp vụ tường minh (không `as`).

---

## 8. Parse & format số: những điều bất ngờ

Chạy thật:

| Biểu thức | Kết quả | Nhận xét |
|---|---|---|
| `"  42 ".parse::<i32>()` | `Err` | **không tự trim** — `.trim().parse()` |
| `"+5".parse::<i32>()` | `Ok(5)` | dấu `+` được chấp nhận |
| `"1_000".parse::<i32>()` | `Err` | dấu gạch dưới chỉ hợp lệ trong **literal** source code |
| `i64::from_str_radix("ff", 16)` | `Ok(255)` | cơ số khác |
| `format!("{:>8.2}", 3.14159)` | `"    3.14"` | căn phải, 2 chữ số thập phân |
| `format!("{:08b}", 5u8)` / `{:#x}` / `{:+}` | `00000101` / `0xff` / `+7` | nhị phân đệm 0 / hex có tiền tố / luôn kèm dấu |

---

## 9. Thực chiến PDMS: tên hồ sơ, độ dài cột, số trang, số tiền

```rust
// 1) Giới hạn độ dài tên hồ sơ theo KÝ TỰ (cột VARCHAR(255) của PostgreSQL đếm ký tự, không phải byte)
fn title_ok(t: &str) -> bool { t.chars().count() <= 255 }     // KHÔNG dùng t.len()

// 2) Chuẩn hóa số tiền nhập "1,234,567" → "1234567" mà không cấp phát khi không cần
fn normalize_currency(s: &str) -> Cow<'_, str> {
    if s.contains(',') { Cow::Owned(s.replace(',', "")) } else { Cow::Borrowed(s) }
}
// normalize_currency("1,234,567") == "1234567";  normalize_currency("1234") là Borrowed  (đã chạy thật)

// 3) Cộng số trang tổng của lô hồ sơ, không để wrap im lặng ở release
fn safe_add(a: u32, b: u32) -> Option<u32> { a.checked_add(b) }
fn clamp_add(a: u32, b: u32) -> u32 { a.saturating_add(b) }
// safe_add(u32::MAX, 1) == None ;  clamp_add(u32::MAX, 1) == 4294967295   (đã chạy thật)

// 4) So khớp tên file tiếng Việt từ nhiều nguồn: chuẩn hóa NFC trước khi so sánh/băm
//    (crate `unicode-normalization` — chưa tra phiên bản; mục 2.1 giải thích vì sao)
```

Ba nguyên tắc rút ra: **đếm theo ký tự (hoặc grapheme) khi liên quan giới hạn hiển thị/cột DB**; **chuẩn hóa Unicode trước khi so sánh khóa văn bản**; **không bao giờ để `+` trần quyết định tính đúng của số liệu tài chính/đối soát**.

---

## 10. Java / Go mapping

| Khái niệm | Java | Go | Rust |
|---|---|---|---|
| Biểu diễn chuỗi | UTF-16 (`char` 16-bit) | UTF-8 `string` (byte), `rune` = code point | UTF-8 `String`, `char` = code point (4 byte) |
| "Độ dài" | `length()` = code unit | `len(s)` = byte; `utf8.RuneCountInString` | `len()` = byte; `chars().count()` |
| Index | `charAt(i)` O(1) (có thể cắt đôi surrogate) | `s[i]` = **byte** (không panic, có thể cắt đôi rune) | cấm `s[i]`; slice kiểm ranh giới → panic |
| Chuỗi tùy biến sửa | `StringBuilder` | `strings.Builder` | `String` (đã là buffer có thể sửa) |
| Tránh alloc khi không sửa | khó | slice string dùng chung | `Cow<str>` |
| Tràn `int` | wrap im lặng | wrap im lặng | debug panic / release wrap; `checked_*` tường minh |
| Cast số | tự động/ép kiểu | chuyển kiểu tường minh (wrap) | `as` (wrap/bão hòa) hoặc `TryFrom` |
| Chuẩn hóa Unicode | `java.text.Normalizer` (có sẵn) | `golang.org/x/text/unicode/norm` | crate ngoài (`unicode-normalization`) |

> [!info] Go: `s[i]` không panic như Rust
> Go cho `s[i]` ra **byte**; nên `s[0:2]` trên chuỗi tiếng Việt có thể cắt đôi ký tự mà không báo gì. Rust chọn panic/`Option` để bắt lỗi sớm.

---

## 11. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi / hiện tượng | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0277: the type str cannot be indexed by {integer}` (gợi ý *use .chars().nth()*) | `s[0]` | `s.chars().nth(0)`, `s.get(0..1)`, `s.as_bytes()[0]` (nếu chắc ASCII) |
| `E0308` + gợi ý *use single quotes* (`s.chars().next() == Some("a")`) | So `char` với `&str` | `Some('a')` |
| `error: this arithmetic operation will overflow` (`arithmetic_overflow`) | Tràn số **biết lúc biên dịch** | Sửa logic/kiểu; để test runtime dùng `black_box`/đầu vào thật |
| `error: literal out of range for u8` (`overflowing_literals`) | `let n: u8 = 256;` | Dùng kiểu rộng hơn |
| `E0600: cannot apply unary operator - to type u32` | `let n: u32 = -1;` | Kiểu có dấu, hoặc `u32::MAX` nếu muốn "tất cả bit 1" |
| `E0277: cannot add u32 to u8` (và `E0308`) | Không tự ép kiểu số | `u32::from(a) + b` (mở rộng không mất dữ liệu) |
| `E0308: mismatched types` + *consider borrowing here* (`String + String`) | `+` cần `String + &str` | `a + &b` hoặc `format!("{a}{b}")` |
| `E0369: cannot add &str to &str` (*string concatenation requires an owned String on the left*) | Cộng hai `&str` | `a.to_string() + b` / `format!` |
| `E0308` (`a == 1` với `a: f64`) | Không so `f64` với số nguyên | `a == 1.0` (hoặc so theo ngưỡng) |
| `E0515: cannot return value referencing local variable` (`Cow::Borrowed(&s)`) | Mượn biến cục bộ rồi trả ra | `Cow::Owned(s)` hoặc nhận `&str` từ ngoài |
| panic: `byte index N is not a char boundary` / `end byte index 2 is not a char boundary; it is inside 'é'` | Cắt giữa ký tự | `get(a..b)`, `char_indices()` |
| **Không lỗi, sai âm thầm ở release:** `v.len() - 1` khi rỗng = `18446744073709551615` | Tràn `usize` wrap ở release | `checked_sub`/`saturating_sub`/`last()`; hoặc bật `overflow-checks` |
| **Không lỗi:** `"à" != "à"` (NFC vs NFD) | Hai dạng Unicode khác byte | Chuẩn hóa NFC trước khi so/băm |

> [!bug] Cạm bẫy "chỉ kiểm tra ở debug"
> CI thường chạy test ở **debug** (panic khi tràn) và triển khai **release** (wrap). Hành vi khác nhau hai môi trường = bug chỉ lộ ở production. Hoặc bật `overflow-checks` cho release, hoặc dùng `checked_*` ở mọi nơi dữ liệu có thể vượt biên.

---

## 12. Performance

Không có benchmark ở bài này; mô hình chi phí:

- `s.len()` **O(1)**; `s.chars().count()` **O(n)**; `s.chars().nth(i)` **O(i)**; `s.get(a..b)` O(1) (chỉ kiểm hai ranh giới).
- UTF-8 ít tốn bộ nhớ cho ASCII (1 byte/ký tự), nhưng tiếng Việt có dấu thường 2–3 byte/ký tự.
- `String::from_utf8` phải **kiểm tra hợp lệ O(n)**; `from_utf8_unchecked` bỏ kiểm tra nhưng là `unsafe` — chỉ dùng khi chứng minh được.
- `to_uppercase`/`to_lowercase`/`replace` **cấp phát** `String` mới; `Cow` giúp tránh khi không đổi gì (xem mục 3). `push_str` amortized O(1); `String::with_capacity` giảm tái cấp phát; `format!` cấp phát mỗi lần — trong vòng nóng dùng `write!` vào buffer dùng lại.
- Số học số nguyên: ở release, `+` trần là một lệnh CPU; `checked_add` thêm một nhánh/cờ — chi phí nhỏ, **phải đo** cho từng vòng nóng; `overflow-checks = true` thêm kiểm tra cho **mọi** phép toán.
- `as` giữa các số nguyên thường gần như miễn phí; `try_from` thêm một phép so sánh.

Đo bằng `criterion`/`divan` ở build release trên dữ liệu thật.

---

## 13. Modern Rust note

| Cách cũ | Cách mới | Ghi chú |
|---|---|---|
| `s.chars().nth(i).unwrap()` rải rác | `s.get(a..b)` / `char_indices` / chuẩn hóa dữ liệu trước | Tránh O(n) lặp và `unwrap` |
| `x as u8` trong logic nghiệp vụ | `u8::try_from(x)?` | Xem Bài 3c |
| Tự viết kiểm tra tràn thủ công | `checked_*` / `overflowing_*` | Lâu đời |
| `match a.checked_sub(b) { Some(v) => v, None => return … }` | `let Some(v) = a.checked_sub(b) else { return … };` | `let-else` (1.65) — Bài 3b |
| Giữ `x.map_or(true, …)` cho Option số | `is_none_or` | 1.82 (kiến thức nền) |

> [!info] Rust 1.98 và `NumBuffer`
> Từ 1.98, `core::fmt::NumBuffer` + `format_into` cho phép định dạng số nguyên **không cấp phát** — liên quan trực tiếp đến mục 8 ([[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]). Chưa compile ở bài này. Cũng ở 1.98: các phương thức `algebraic_*` cho float — **không** dùng cho tiền (Bài 61 mục 2.1).

---

## 14. Cheat Sheet

| Vấn đề | Java | Rust |
|---|---|---|
| Index string theo "ký tự" | `charAt(i)`, luôn O(1) | Không cho phép trực tiếp; dùng `.chars()` |
| Overflow số nguyên | luôn wrap âm thầm | panic (debug) / wrap (release) — dùng `checked_*` để an toàn |
| Cast kiểu số | tự động hoặc ép kiểu, có thể mất dữ liệu âm thầm | `as` (âm thầm) hoặc `TryFrom` (an toàn, có Result) |
| Tránh alloc thừa khi return string | khó, thường alloc bừa | `Cow<str>` |
| Độ dài theo ký tự | `codePointCount` | `s.chars().count()` |
| So sánh chuỗi Unicode | `Normalizer` rồi `equals` | chuẩn hóa NFC (crate) rồi `==` |

---

## 15. Bài tập

### Tầng 1 — Nhớ
1. `"héllo".len()` và `"héllo".chars().count()` bằng bao nhiêu? Vì sao khác?
2. Kể tên 4 họ method xử lý tràn số và hành vi mỗi họ.
3. `as` có bao giờ panic không?

### Tầng 2 — Hiểu
4. Giải thích vì sao `let x: u8 = 255; let y = x + 1;` **không biên dịch** (khác với kỳ vọng "panic lúc chạy"). Làm thế nào để quan sát panic thật?
5. `"\u{e0}" == "a\u{0300}"` là `true` hay `false`? Hệ quả khi dùng chuỗi này làm key `HashMap`?
6. Vì sao `v.len() - 1` trên Vec rỗng nguy hiểm hơn ở release? Nêu 2 cách sửa.

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Viết hàm `fn safe_add(a: u32, b: u32) -> Option<u32>` dùng `checked_add`, rồi viết bản `fn clamp_add(a: u32, b: u32) -> u32` dùng `saturating_add`.
8. *(bài tập gốc)* Thử cắt slice một chuỗi tiếng Việt có dấu ở vị trí byte lẻ (giữa 1 ký tự) và quan sát panic "not a char boundary" để hiểu rõ UTF-8 boundary.
9. *(bài tập gốc)* Viết hàm `normalize_currency` trả về `Cow<str>` — chỉ alloc `Owned` khi input chứa dấu phẩy ngăn cách hàng nghìn cần loại bỏ.
10. Viết `fn truncate_chars(s: &str, n: usize) -> &str` cắt tối đa `n` **ký tự** (không panic, không cắt giữa ký tự) bằng `char_indices().nth(n)`.
11. Viết test chứng minh `"à"` NFC ≠ NFD, rồi (nếu dùng crate chuẩn hóa) chứng minh bằng nhau sau chuẩn hóa. Ghi chú phiên bản crate bạn dùng.
12. Chạy cùng một hàm tính tổng `u8` trên mảng lớn ở `cargo test` (debug) và `cargo test --release`; ghi lại sự khác biệt; sau đó bật `overflow-checks = true` ở release và chạy lại.

<details>
<summary>Gợi ý đáp án</summary>

1. `6` và `5` — `é` chiếm 2 byte.
2. `wrapping_` (vòng), `checked_` (`None` khi tràn), `saturating_` (ghim ở biên), `overflowing_` (giá trị wrap + cờ).
3. Không — `as` luôn "thành công" theo quy tắc bit/bão hòa.
4. Compiler biết trước giá trị ⇒ lint `arithmetic_overflow` (deny). Dùng giá trị chạy lúc runtime (đầu vào) hoặc `black_box`.
5. `false`; hai khóa trông giống nhau nhưng khác nhau trong map ⇒ tra không ra; chuẩn hóa NFC trước.
6. `usize` wrap thành `usize::MAX` ở release. Sửa: `checked_sub(1)`, `saturating_sub(1)`, `last()`, hoặc bật `overflow-checks`.
7. `a.checked_add(b)`; `a.saturating_add(b)`.
8. `let s = "chào bạn"; &s[0..3]` → panic; `s.get(0..3)` → `None`.
9. Xem mục 9 (đã chạy thật).
10. `match s.char_indices().nth(n) { Some((i, _)) => &s[..i], None => s }`.
11. Xem mục 2.1; crate chưa tra phiên bản.
12. Debug: panic; release mặc định: không panic (wrap); `overflow-checks = true`: panic trở lại.
</details>

### Tự kiểm tra
- [ ] Tôi phân biệt được byte / `char` / grapheme và biết `len()` đếm cái nào.
- [ ] Tôi giải thích được vì sao `s[i]` bị cấm và chọn đúng `get`/`chars()`/`char_indices()`.
- [ ] Tôi biết debug panic, release wrap, và chọn đúng `checked_/saturating_/wrapping_`.
- [ ] Tôi dùng `TryFrom` thay `as` trong logic nghiệp vụ và không dùng `f64` cho tiền.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b]] · → [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5: Lifetimes]]
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] — `TryFrom`, `as` · [[Rust-Zero-To-Hero/Bai-3d-Operator-Overloading|Bài 3d]] — newtype tiền, `checked_add`
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: Unsafe & FFI]] — `CString`, `from_utf8_unchecked`
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
