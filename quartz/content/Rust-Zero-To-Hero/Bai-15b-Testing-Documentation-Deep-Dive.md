---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, testing, doctest, proptest, insta, mockall, rustdoc]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]]"]
---

# Bài 15b: Testing & Documentation chuyên sâu — Vượt qua `#[test]` cơ bản

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): `proptest 1.12.0`, `insta 1.49.0` (features `json`, `redactions`), `mockall 0.15.0`, `cargo test`/`cargo doc` của toolchain 1.97.0.
> - Mọi con số/đầu ra trong bài là **đã chạy** ở máy 2 core. **Chưa thử:** `cargo-insta` (CLI review), `cargo nextest`, `cargo llvm-cov`, mutation testing (`cargo-mutants`), `proptest` ở chế độ state-machine, clippy lint về doc.
> - Bản cũ ghi `mockall = "0.13"` → hiện 0.15.0.

> [!abstract] Sau bài này bạn làm được
> 1. Viết doctest đủ loại (`should_panic`, `compile_fail`, `no_run`, dòng ẩn, dùng `?`) và biết doctest **không chạy** cho crate binary.
> 2. Viết property test **có khả năng bắt lỗi thật** — biết vì sao generator mặc định có thể bỏ sót giá trị biên.
> 3. Dùng snapshot (`insta`) với redaction cho dữ liệu thay đổi; hiểu vòng đời `.snap`/`.snap.new`.
> 4. Dùng mockall đúng (thứ tự, tham số, số lần gọi) và nhớ các bẫy async ở Bài 15.
> 5. Viết rustdoc có link nội bộ được kiểm tra lúc build.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên; các chỗ sau được sửa hoặc bổ sung:
> 1. **Doctest chỉ chạy cho thư viện (lib)** — crate binary: `cargo test --doc` ⇒ `error: no library targets found in package` (đo). Bản cũ nói chung chung "mọi code block".
> 2. **Edition 2024 gộp (merge) các doctest** thành một binary biên dịch chung (đo: *"merged doctests compilation took 0.16s"*), `compile_fail` vẫn chạy riêng.
> 3. **`insta` lần đầu *làm test thất bại***, chứ không "tự duyệt" — nó ghi `.snap.new` rồi fail cho tới khi bạn duyệt (`cargo insta review`) hoặc đặt `INSTA_UPDATE=always` (đo, §3).
> 4. **Property test không tự nhiên bắt được lỗi giá trị biên**: `abs(i32::MIN)` lỗi **không bị phát hiện** với 2000 case sinh `any::<i32>()` (đo); phải thêm giá trị biên vào generator (§2).
> 5. `mockall`: không đặt expectation hoặc sai tham số ⇒ **panic** (đo); bản cũ chỉ cho thấy đường vui vẻ. Với `async fn` trong trait xem Bài 15 §3.5.
> 6. Bổ sung hoàn toàn mới: kiểu doctest (`ignore/no_run/text`), test trả `Result`, cờ `cargo test`, `should_panic(expected)`, deny lint link hỏng.

---

## 1. Doctest — code trong doc comment TỰ ĐỘNG là test

Java: JavaDoc là văn bản tĩnh. Rust: các khối code trong `///`/`//!` được **biên dịch và chạy** khi `cargo test`.

```rust
/// Cộng hai số nguyên.
///
/// # Examples
/// ```
/// let result = bai15b::add(2, 3);
/// assert_eq!(result, 5);
/// ```
pub fn add(a: i32, b: i32) -> i32 { a + b }
```

### 1.1 Các kiểu khối code [chạy]

Một hàm với đủ loại (rút từ crate thử nghiệm); đầu ra thật của `cargo test --doc`:

````rust
/// ```
/// assert_eq!(bai15b::divide(10, 2), Ok(5));          // chạy và phải pass
/// ```
/// ```should_panic
/// let _ = bai15b::divide(1, 0);                       // PHẢI panic mới pass
/// ```
/// ```compile_fail
/// let x: i32 = "không phải số";                        // PHẢI lỗi biên dịch mới pass
/// ```
/// ```no_run
/// loop {}                                              // chỉ biên dịch, không chạy
/// ```
/// ```ignore
/// chuyen_nay_khong_bien_dich();                        // bỏ qua hoàn toàn (hiện "ignored")
/// ```
/// ```text
/// đây chỉ là văn bản, không phải code
/// ```
/// ```
/// # let hidden = 41;                // dòng bắt đầu bằng `# ` bị ẨN trong tài liệu nhưng VẪN chạy
/// assert_eq!(hidden + 1, 42);
/// ```
/// ```
/// let x = bai15b::divide(9, 3)?;                       // dùng `?` cần dòng ẩn cuối kiểu trả về:
/// assert_eq!(x, 3);
/// # Ok::<(), String>(())
/// ```
````

```text
test src/lib.rs - divide (line 27) ... ok
test src/lib.rs - divide (line 31) - should panic ... ok
test src/lib.rs - is_palindrome (line 57) ... ignored
test src/lib.rs - is_palindrome (line 60) - compile ... ok          ← no_run: chỉ biên dịch
test src/lib.rs - is_palindrome (line 66) ... ok
running 1 test
test src/lib.rs - is_palindrome (line 54) - compile fail ... ok     ← compile_fail chạy riêng
all doctests ran in 0.25s; merged doctests compilation took 0.20s
```

**Khi doctest sai** (cố ý `assert_eq!(add(1,1), 3)`): doctest **FAILED** với `assertion left == right failed, left: 2, right: 3` và lệnh kết thúc `error: doctest failed, to rerun pass --doc`. ⇒ tài liệu không thể "nói dối" so với code.

### 1.2 Điều cần nhớ

- Doctest **chỉ cho crate thư viện** [chạy]: ví dụ trong `main.rs` của crate binary ⇒ `error: no library targets found in package bai15bin`. Với ứng dụng PDMS (binary), đặt logic có ví dụ vào crate `lib` (cấu trúc `lib.rs` + `main.rs` mỏng).
- Doctest dùng crate của bạn như người ngoài (`bai15b::add`) ⇒ chỉ thấy **API công khai** — tốt để kiểm hợp đồng công khai.
- `cargo test --doc` chỉ chạy doctest; `cargo test --lib` chỉ unit test; `cargo test` chạy tất cả (và **dừng** ở nhóm đầu tiên lỗi trừ khi `--no-fail-fast`).

---

## 2. Property-based Testing — `proptest`

```toml
[dev-dependencies]
proptest = "1"
```

```rust
use proptest::prelude::*;

proptest! {
    #[test]
    fn reverse_twice_is_identity(v: Vec<i32>) {
        let mut v2 = v.clone(); v2.reverse(); v2.reverse();
        prop_assert_eq!(v, v2);
    }
    #[test] fn sort_idempotent(v: Vec<i32>) { let mut a = v.clone(); a.sort(); let mut b = a.clone(); b.sort(); prop_assert_eq!(a, b); }   // Bài tập 2 của bản cũ
    #[test] fn add_commutative(a in -1000i32..1000, b in -1000i32..1000) { prop_assert_eq!(add(a, b), add(b, a)); }
    #[test] fn palindrome_of_mirror(s in "[a-z]{0,20}") {                       // chuỗi sinh theo regex
        let m: String = s.chars().chain(s.chars().rev()).collect(); prop_assert!(is_palindrome(&m));
    }
}
```

Cả 7 property pass (mặc định **256 case/property**). Cấu hình: `#![proptest_config(ProptestConfig::with_cases(5000))]`.

### 2.1 Shrinking — đã quan sát [chạy]

Hàm lỗi: `cap_buggy(x) = if x > 100 { 99 } else { x }` (phải trả 100). Property `cap_buggy(x) == x.min(100)` với `x in 0..1_000_000`:

```text
Test failed: assertion failed: left == right   left: 99, right: 100
minimal failing input: x = 101          ← proptest co ví dụ ngẫu nhiên lớn về phản ví dụ NHỎ NHẤT
```

### 2.2 Generator mặc định có thể bỏ sót giá trị biên [chạy]

Hàm lỗi: `abs_buggy(x) = if x < 0 { x.wrapping_neg() } else { x }` — sai với `i32::MIN` (kết quả vẫn âm):

```text
abs_default_gen:  x: i32  (sinh any::<i32>(), 2000 case)                 → PASS   ✗ bỏ sót lỗi
abs_with_edges:   x in prop_oneof![Just(i32::MIN), Just(i32::MAX), Just(0), any::<i32>()]
                                                                         → FAIL   minimal failing input: x = -2147483648
```

→ Xác suất sinh đúng `i32::MIN` trong 2000 lần lấy mẫu từ 2³² giá trị gần như bằng 0. **Hãy thêm giá trị biên vào generator** (`Just(MIN)`, `Just(MAX)`, `0`, `-1`, chuỗi rỗng, `Vec` rỗng, Unicode lạ…). Property test bổ sung chứ không thay thế test ví dụ cụ thể cho các biên bạn biết.

### 2.3 Tính chất nên nghĩ tới (PDMS)

| Mẫu tính chất | Ví dụ |
|---|---|
| Round-trip | `parse(serialize(x)) == x` (JSON Bài 13, mã hồ sơ) |
| Idempotent | `normalize(normalize(s)) == normalize(s)` |
| Bất biến | tổng tiền không đổi sau chuyển khoản (Bài 12 §6) |
| So với bản tham chiếu đơn giản | thuật toán nhanh == thuật toán chậm đúng |
| Không panic | mọi input đều trả `Ok/Err`, không panic |

Khi property thất bại, `proptest` **lưu seed** vào thư mục `proptest-regressions/` để chạy lại ở lần sau *(theo tài liệu; tôi tắt lưu trong thí nghiệm nên chưa quan sát ở đây)* — nên commit file đó.

> [!bug] `proptest` chạy hàng trăm lần mỗi property ⇒ không đặt I/O chậm (DB, mạng) bên trong; dùng nó cho logic thuần.

Java: **jqwik**/QuickTheories.

---

## 3. Snapshot Testing — `insta`

```toml
[dev-dependencies]
insta = { version = "1", features = ["json", "redactions"] }   # `json` cho assert_json_snapshot!, `redactions` cho { ".field" => … }
```

```rust
#[test]
fn user_json() {
    let u = User { id: 1, name: "Alice".into(), created_at: "2026-12-22T10:00:00Z".into() };
    insta::assert_json_snapshot!(u);
}
```

### 3.1 Vòng đời snapshot [chạy]

```text
Lần 1 (chưa có snapshot): test FAIL, ghi tests/snapshots/snap__user_json.snap.new
    "To update snapshots run `cargo insta review` or set INSTA_UPDATE=always"
Duyệt (INSTA_UPDATE=always hoặc `cargo insta review`): sinh snap__user_json.snap   → test pass
Lần 3 (không đổi): PASS
Đổi Alice → Alicia: FAIL, hiển thị diff:
      2   2 │   "id": 1,
      3     │-  "name": "Alice",
            3 │+  "name": "Alicia",
CI với INSTA_UPDATE=no: snapshot thiếu ⇒ FAIL và KHÔNG ghi file mới
```

⇒ Bản cũ viết "lần đầu insta tạo file .snap… lần sau tự so sánh" — thiếu chi tiết quan trọng: **lần đầu test thất bại cho tới khi bạn duyệt**; file `.snap` (đã duyệt) **phải commit** vào git; `.snap.new` là tạm (đo: sau `INSTA_UPDATE=always` tệp `.snap.new` cũ vẫn còn trên đĩa — nên dọn/`.gitignore`).

### 3.2 Dữ liệu thay đổi mỗi lần: redaction [chạy]

```rust
insta::assert_json_snapshot!(u, { ".created_at" => "[timestamp]", ".id" => "[id]" });
```

```text
---
source: tests/snap.rs
expression: u
---
{ "id": "[id]", "name": "Bob", "created_at": "[timestamp]" }
```

Cần feature `redactions`. Đây là cách xử lý id/ngày giờ ngẫu nhiên trong response API PDMS mà vẫn so sánh phần ổn định.

### 3.3 Inline snapshot

```rust
insta::assert_json_snapshot!(serde_json::json!({"a": 1, "b": [1,2]}), @r###"
{ "a": 1, "b": [ 1, 2 ] }
"###);
```

(đã chạy; snapshot nằm ngay trong mã nguồn, không có file `.snap`).

> [!tip] Khi nào snapshot **không** phù hợp: logic cần khẳng định ý nghĩa (số dư, trạng thái) — dùng `assert_eq!` rõ ràng. Snapshot dễ bị "duyệt bừa" (`always`) khiến lỗi trôi qua; review diff nghiêm túc trong PR.

Java: ApprovalTests, `JsonAssert`/golden files.

---

## 4. Tổ chức Test — Unit vs Integration

```text
src/
  lib.rs
  parser.rs         ← #[cfg(test)] mod tests { … }  (unit test, thấy cả item private)
tests/              ← mỗi file là một crate test riêng, chỉ thấy API CÔNG KHAI
  api_tests.rs
```

```rust
fn secret_sum(a: i32, b: i32) -> i32 { a + b }          // private
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn private_visible() { assert_eq!(secret_sum(1, 2), 3); }          // pass [chạy]
}
```

`#[cfg(test)]` ⇒ module chỉ biên dịch khi test, không vào binary production.

### 4.1 Hình thức test khác [chạy]

```rust
#[test] fn returns_result() -> Result<(), String> { let x = divide(8, 2)?; assert_eq!(x, 4); Ok(()) }   // `?` dùng được
#[test] fn returns_err() -> Result<(), String> { divide(-1, 2)?; Ok(()) }
//   → test FAIL với:  Error: "âm"

#[test] #[should_panic(expected = "chia cho 0")] fn panics() { divide(1, 0).unwrap(); }                  // pass
#[test] #[should_panic(expected = "sai thông điệp")] fn panics_wrong() { divide(1, 0).unwrap(); }
//   → FAIL:  note: panic did not contain expected string
//            panic message: "chia cho 0"   expected substring: "sai thông điệp"

#[test] #[ignore = "chậm"] fn slow() { … }
```

- Test trả `Result<(), E>`: `Err` ⇒ fail và in `Error: …` (Debug của E).
- `should_panic(expected = "…")` kiểm **thông điệp** (chuỗi con), tránh test pass vì một panic khác.

### 4.2 Cờ `cargo test` hay dùng [chạy]

```text
cargo test -- --list                     liệt kê test
cargo test -- --ignored                  chỉ chạy test #[ignore]        (đo: 1 passed, 5 filtered out)
cargo test -- --include-ignored          chạy cả test ignore
cargo test -- --skip tên                 bỏ qua theo tên (dùng nhiều lần)
cargo test -- --exact tests::private_visible    khớp CHÍNH XÁC tên      (đo: 1 passed)
cargo test --lib | --doc | --test api    chọn nhóm
cargo test -- --test-threads=1           chạy tuần tự (chẩn đoán đua)
cargo test -- --nocapture                hiện println!/log
```

---

## 5. Mocking — `mockall`

```toml
mockall = "0.15"       # bản cũ ghi 0.13
```

```rust
use mockall::{automock, predicate::*, Sequence};

#[automock]
trait UserRepository {
    fn find_by_id(&self, id: i64) -> Option<String>;
    fn save(&self, name: &str) -> u32;
}

#[test] fn basic() {
    let mut m = MockUserRepository::new();
    m.expect_find_by_id().with(eq(1)).returning(|_| Some("Alice".to_string()));
    assert_eq!(m.find_by_id(1), Some("Alice".to_string()));
}
```

Các hành vi đã **chạy** (6/6 pass):

| Tình huống | Kết quả |
|---|---|
| gọi hàm **không có expectation** | **panic** |
| gọi với **tham số không khớp** `with(eq(1))` nhưng gọi 2 | **panic** |
| `.times(2)` + `.withf(\|n\| n.starts_with("A"))` rồi gọi 2 lần đúng | pass |
| `Sequence` + `.in_sequence(&mut seq)`: `save` rồi `find_by_id` | pass (đảo thứ tự sẽ panic) |
| `m.checkpoint()` | kiểm các `times` đã thỏa **ngay tại đó** |
| `times(1)` mà gọi 2 lần (Bài 15) | panic |

**Triết lý** (giữ từ bản cũ): vì Rust không có reflection, mock sinh bằng macro từ **trait**; thiết kế theo trait/generic từ đầu. Bài 15 §3.5 đã **đo** các bẫy khi trait có `async fn`: không dùng được `Arc<dyn Trait>` (E0038), future không `Send` (E0277) ⇒ `-> impl Future + Send`; `returning` cần `Box::pin(async {…})`; `#[automock]` đặt **trước** `#[async_trait]`; `cfg_attr(test, automock)` làm mock biến mất ở `tests/`.

> [!tip] Đừng mock thứ bạn sở hữu và test được bằng thật: repository ⇒ `#[sqlx::test]` (Bài 12); mock cho **biên bên ngoài** (HTTP, Kafka, email).

---

## 6. Rustdoc Conventions

```rust
//! # My Crate
//! Doc cho CẢ crate/module (`//!`).

/// Doc cho item ngay bên dưới (`///`).
///
/// # Panics
/// Panic nếu `divisor == 0`.
///
/// # Errors
/// `Err` nếu `a` âm.
///
/// Xem thêm [`add`].
pub fn divide(a: i32, divisor: i32) -> Result<i32, String> { … }

#[doc(hidden)]                // ẩn khỏi rustdoc — API nội bộ không muốn công bố
pub fn internal_helper() {}
```

- Các mục chuẩn: `# Examples`, `# Panics`, `# Errors`, `# Safety` (cho `unsafe fn`). (Lint clippy `missing_panics_doc`/`missing_errors_doc` thuộc nhóm pedantic — *chưa chạy ở đây*.)
- **Link nội bộ** `[`add`]` / `[text]: path` rustdoc tự phân giải. **Link hỏng làm build tài liệu thất bại khi bật lint** [chạy]:

  ```rust
  #![deny(rustdoc::broken_intra_doc_links)]
  /// Xem thêm [`add`] và [`khong_ton_tai`].
  ```
  ```text
  error: unresolved link to `khong_ton_tai`
    --> src/lib.rs:42:27
     = help: to escape `[` and `]` characters, add '\' before them like `\[` or `\]`
  error: could not document `bai15b`
  ```
- `#![warn(missing_docs)]` buộc mọi item công khai có tài liệu (khuyến nghị cho crate thư viện dùng chung).
- `cargo doc --no-deps --open` sinh và mở tài liệu.

---

## 7. Hiệu năng & chi phí thực tế (đã đo)

- Doctest: tổng ≈0,16–0,25 s cho 8 ví dụ nhờ **merged doctests** (Edition 2024). Mỗi doctest *không* gộp (ví dụ `compile_fail`) tốn thêm một lần biên dịch.
- `proptest`: 7 property × 256 case ≈ 0,09 s (logic thuần). Tăng `cases` tuyến tính theo thời gian.
- `insta`: so sánh chuỗi — chi phí không đáng kể; chi phí thật là **review diff**.
- Đừng tin con số "nhanh hơn Java" nào ở đây — bài không đo JUnit/Mockito.

---

## 8. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `no library targets found` khi `cargo test --doc` | crate binary | tách `lib.rs` |
| 2 | doctest dùng `?` báo lỗi kiểu | thiếu dòng ẩn trả về | `# Ok::<(), E>(())` |
| 3 | doctest `ignore` hiện "ignored", ví dụ dần lỗi thời | `ignore` bỏ qua hoàn toàn | ưu tiên `no_run`/sửa cho chạy |
| 4 | property pass nhưng lỗi biên vẫn tồn tại | generator không chạm giá trị biên | `prop_oneof![Just(MIN), …]` |
| 5 | test `insta` fail lần đầu | chưa duyệt snapshot | `cargo insta review` / `INSTA_UPDATE=always` rồi commit `.snap` |
| 6 | CI xanh dù snapshot đổi | ai đó `INSTA_UPDATE=always` trong CI | CI đặt `INSTA_UPDATE=no` |
| 7 | snapshot fail mỗi lần vì ngày giờ/UUID | dữ liệu ngẫu nhiên | redaction `{ ".field" => "[x]" }` |
| 8 | mock panic "No matching expectation found" | thiếu/sai `expect_*().with(...)` | kiểm tham số, `times` |
| 9 | `should_panic` pass nhầm | panic do nguyên nhân khác | `expected = "…"` |
| 10 | `cargo doc` lỗi unresolved link | link hỏng + `deny` | sửa đường dẫn hoặc escape `\[ \]` |

---

## 9. Java ↔ Rust

| Java | Rust |
|---|---|
| JUnit `@Test` | `#[test]` |
| `@Disabled` | `#[ignore]` |
| `assertThrows` | `#[should_panic]` / `std::panic::catch_unwind` |
| JavaDoc `{@link}` | `[`item`]` (kiểm lúc build) |
| (không có) | doctest |
| jqwik | `proptest` |
| ApprovalTests | `insta` |
| Mockito | `mockall` (cần trait) |
| `package-info.java` | `//!` |

---

## 10. Bài tập

### Mức 1 — Nhớ
1. Doctest chạy cho loại crate nào? Chú thích `no_run` khác `ignore` thế nào?
2. `proptest` làm gì khi property thất bại (shrinking)?
3. Lần đầu chạy `insta::assert_json_snapshot!` thì test pass hay fail?
4. `//!` khác `///` thế nào?

### Mức 2 — Hiểu
5. Vì sao `abs_buggy` lọt qua `x: i32` với 2000 case? Sửa generator thế nào?
6. Vì sao nên commit `.snap` nhưng đặt `INSTA_UPDATE=no` ở CI?
7. Vì sao mock dùng macro từ trait thay vì reflection như Mockito?
8. Vì sao `should_panic` nên có `expected`?

### Mức 3 — Áp dụng (PDMS)
9. Viết `fn normalize_doc_code(s: &str) -> String` (cắt khoảng trắng, in hoa, bỏ ký tự lạ) với: 3 doctest (gồm một `should_panic` nếu có), property **idempotent** và **không panic** với `any::<String>()`, và test biên (chuỗi rỗng, Unicode).
10. Viết bộ snapshot cho response JSON `GET /documents/{id}` của PDMS với redaction cho `id`/`created_at`, chạy ở CI với `INSTA_UPDATE=no`.
11. Viết property "tổng tiền không đổi" cho hàm chuyển khoản **thuần** (không DB), tìm lỗi bằng cách cố ý để quên kiểm số dư (so với Bài 12 §6).
12. Đặt `#![deny(rustdoc::broken_intra_doc_links)]`, `#![warn(missing_docs)]` cho crate `domain` của bạn và sửa mọi cảnh báo; chạy `cargo doc --no-deps` trong CI.

<details>
<summary>💡 Gợi ý</summary>

- (1) chỉ lib; `no_run` vẫn biên dịch (bắt lỗi cú pháp/kiểu), `ignore` bỏ qua hoàn toàn.
- (5) xác suất chạm `i32::MIN` rất nhỏ; thêm `Just(i32::MIN)`, `Just(i32::MAX)`, `Just(0)` bằng `prop_oneof!`.
- (6) `.snap` là kết quả đã duyệt (nguồn sự thật); CI không được tự duyệt snapshot mới.
- (11) tổng trước = tổng sau với mọi `(balances, from, to, amount)`; nếu mọi chuyển khoản hợp lệ, lỗi "tiền tự sinh ra" sẽ bị bắt và co về ví dụ nhỏ.
</details>

### ✅ Tự kiểm tra
- [ ] Ví dụ trong tài liệu công khai của tôi đều chạy qua `cargo test --doc`.
- [ ] Property test của tôi có giá trị biên trong generator.
- [ ] Snapshot đã duyệt được commit; CI đặt `INSTA_UPDATE=no`.
- [ ] `should_panic` luôn có `expected`.
- [ ] `cargo doc` trong CI fail khi có link hỏng.
- [ ] Repository test bằng DB thật; mock chỉ dùng cho biên ngoài.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15: handler test, sqlx::test, mock async trait]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: sqlx::test, transaction]]
- [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13: round-trip serde]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024 (merged doctests)]]
