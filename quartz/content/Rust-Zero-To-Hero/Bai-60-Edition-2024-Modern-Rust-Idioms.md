---
type: course
domain: languages/rust
status: active
created: 2026-12-21
updated: 2026-12-21
tags: [rust, edition-2024, modern-rust, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-1-Ownership-Mindset, Bai-3-Struct-Enum-Trait, Bai-9-Async-Tokio]
next: Bai-61-Rust-1.98-to-1.100-Deep-Dive
---

# Bài 60: Edition 2024 & Modern Rust Idioms (Rust 1.85 → 1.100)

> [!info] Version badge
> **Rust ≥ 1.85** (Edition 2024) · let chains cần **≥ 1.88** · toàn bộ ví dụ trong bài đã được `cargo run` trên **toolchain 1.97.0** với `edition = "2024"`. Stable mới nhất lúc viết (21/12/2026) là 1.100.1; phần 1.98 → 1.100 nằm ở [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]].

> [!abstract] Mục tiêu học
> 1. Hiểu **edition là gì** và vì sao crate 2021 với crate 2024 vẫn link được với nhau.
> 2. Nắm 8 thay đổi của Edition 2024 theo kiểu *quy tắc cũ → quy tắc mới → hậu quả → cách migrate*.
> 3. Biết bộ idiom hiện đại thay thế code "kiểu 2021" (`async_trait`, `once_cell`, `if let` lồng nhau…).
> 4. Tự migrate một workspace Rust sang 2024 bằng `cargo fix --edition` mà không vỡ build.
>
> **Prerequisite:** Bài 1 (ownership), Bài 3 (trait), Bài 9 (async cơ bản). Nên đọc trước [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]] nếu muốn hiểu sâu phần async.

---

## 1. Bức tranh lớn

### 1.1 Edition là gì — và không phải là gì

Rust cam kết **tương thích ngược ở mức source**: code viết cho 1.0 vẫn compile trên 1.100. Nhưng đôi khi cải tiến ngôn ngữ *cần* thay đổi hành vi hoặc thêm keyword — những thay đổi sẽ làm vỡ một ít code cũ. Giải pháp của Rust là **edition**: một công tắc **theo từng crate** trong `Cargo.toml`.

```mermaid
flowchart LR
    subgraph T["Một toolchain (vd. 1.100.1)"]
        C15["crate A<br/>edition 2015"]
        C18["crate B<br/>edition 2018"]
        C21["crate C<br/>edition 2021"]
        C24["crate D<br/>edition 2024"]
    end
    C15 --- IR["Cùng MIR / cùng ABI nội bộ<br/>(edition chỉ ảnh hưởng front-end)"]
    C18 --- IR
    C21 --- IR
    C24 --- IR
```

Ba điều cần nhớ:

| Câu hỏi | Trả lời |
|---|---|
| Edition có thay đổi runtime / thư viện chuẩn không? | **Không.** `std` giống hệt nhau. Chỉ đổi cú pháp, keyword, một số quy tắc front-end (lifetime capture, drop scope, lint mặc định, prelude). |
| Dependency 2021 dùng được trong crate 2024? | **Có.** Mỗi crate được compile theo edition riêng của nó rồi link lại. Không có "dependency hell theo edition". |
| Bắt buộc nâng edition? | Không. Nhưng một số tính năng mới **chỉ có ở edition mới** (ví dụ let chains chỉ có ở 2024) và hệ sinh thái đang dịch dần sang 2024 (Leptos 0.9 rc dùng edition 2024, xem [[_moc/RUST-SERIES-AUDIT-2026-12|audit]]). |

Edition 2024 được ổn định cùng **Rust 1.85** (nguồn: [Edition Guide](https://doc.rust-lang.org/edition-guide/rust-2024/index.html)).

### 1.2 Edition vs Toolchain vs MSRV — đừng nhầm

```text
toolchain   = phiên bản compiler bạn cài        (rustc 1.100.1)
edition     = dialect của crate                 (edition = "2024")
rust-version= MSRV, phiên bản compiler TỐI THIỂU (rust-version = "1.88")
              mà crate cam kết build được
```

Edition 2024 *đòi* compiler ≥ 1.85. Nếu dùng let chains thì MSRV thực tế phải ≥ 1.88. Đây là lý do `rust-version` nên khai báo rõ — và là đầu vào của resolver 3 (mục 2.7).

---

## 2. Internals: 8 thay đổi của Edition 2024

> [!tip] Cơ chế chung của mọi thay đổi
> Mỗi thay đổi đi kèm một **lint** nằm trong nhóm `rust-2024-compatibility`. `cargo fix --edition` chạy các lint này và **tự viết lại code** để giữ nguyên hành vi cũ khi có thể. Bạn có thể bật thủ công từng lint (`#![warn(if_let_rescope)]`) để tự rà soát trước khi nâng edition.

### 2.1 RPIT lifetime capture — `impl Trait` ở vị trí trả về

**Quy tắc cũ (≤ 2021):** `impl Trait` trả về chỉ capture lifetime nếu bạn ghi rõ (`+ '_`). Quên là lỗi `E0700`.
**Quy tắc mới (2024):** nếu không có `use<..>`, `impl Trait` **tự động capture mọi generic lifetime đang trong scope**. Type/const parameter thì edition nào cũng capture.

```rust
// Edition 2024 — compile; 2021 báo E0700
fn evens(v: &[u32]) -> impl Iterator<Item = u32> {
    v.iter().copied().filter(|x| x % 2 == 0)
}

// Precise capturing `use<..>` (ổn định từ 1.82): khai báo "KHÔNG capture lifetime nào"
fn label<'a>(s: &'a str) -> impl std::fmt::Display + use<> {
    s.len() // kết quả không mượn s → trả về được dù s sống ngắn hơn
}
```

Hậu quả thực tế: không còn phải rải `+ '_` khắp nơi. Chiều ngược lại — capture *quá nhiều* — có thể làm borrow bị giữ lâu hơn bạn nghĩ; khi đó dùng `use<>` hoặc `use<'a, T>` để liệt kê chính xác. Lint: `impl_trait_overcaptures`; `cargo fix --edition` tự thêm `use<..>` để giữ hành vi cũ.

### 2.2 `if let` rescope — temporary của scrutinee drop sớm hơn

**Quy tắc cũ:** temporary tạo trong biểu thức của `if let` sống đến hết **toàn bộ** `if let … else …`.
**Quy tắc mới (2024):** temporary bị drop **trước khi vào nhánh `else`**.

```rust
use std::sync::RwLock;

fn read_or_init(value: &RwLock<Option<bool>>) -> bool {
    if let Some(x) = *value.read().unwrap() {
        x
    } else {
        // 2024: read lock ĐÃ được nhả → write() an toàn
        // 2021: read lock còn sống tới hết else → DEADLOCK
        let mut w = value.write().unwrap();
        *w = Some(true);
        true
    }
}
```

Đây là lỗi kinh điển khi làm cache "đọc trước, thiếu thì ghi" với `RwLock`/`RefCell`. Lint: `if_let_rescope`; công cụ migrate sẽ viết lại `if let` thành `match` ở những chỗ hành vi thực sự khác nhau.

### 2.3 Tail-expression temporary scope — drop order của biểu thức cuối block

**Quy tắc cũ:** temporary trong biểu thức đuôi (tail expression) của block bị drop **sau** các biến local của block đó.
**Quy tắc mới (2024):** temporary đuôi bị drop **trước** biến local.

```rust
use std::cell::RefCell;

fn tail_len() -> usize {
    let c = RefCell::new(String::from("hello"));
    c.borrow().len()
    // 2021: `Ref` (temporary) sống lâu hơn `c` → E0597 "`c` does not live long enough"
    // 2024: `Ref` drop trước `c` → compile bình thường
}
```

```text
Drop order ở cuối block (2024):
  1. temporary của tail expression   ← trước (đổi so với 2021)
  2. biến local, theo thứ tự ngược khai báo
```

> [!note] Nguồn
> Trang Edition Guide của mục này không tải được lúc viết; hành vi ở trên được xác nhận bằng cách compile cùng đoạn code ở edition 2021 (lỗi E0597) và 2024 (OK) trên toolchain 1.97.0. Lint liên quan là `tail_expr_drop_order` (theo kiến thức nền).

### 2.4 Cụm "unsafe tường minh" — 4 thay đổi nhỏ, một triết lý

Edition 2024 muốn **mọi điểm cần lời hứa về an toàn đều phải thấy được bằng chữ `unsafe`**:

| Thay đổi | Trước | 2024 |
|---|---|---|
| `extern` block | `extern "C" { … }` | `unsafe extern "C" { … }` bắt buộc; item bên trong có thể ghi `safe fn` / `unsafe fn` (mặc định `unsafe`) |
| Attribute nguy hiểm | `#[no_mangle]` | `#[unsafe(no_mangle)]` — áp dụng cho `no_mangle`, `export_name`, `link_section` |
| `unsafe fn` body | thao tác unsafe được phép "ngầm" | lint `unsafe_op_in_unsafe_fn` mức **warn**: phải bọc `unsafe { }` tường minh |
| `std::env::set_var` / `remove_var` (và `CommandExt::before_exec` trên Unix) | safe fn | **unsafe fn** — vì đổi biến môi trường khi thread khác đang đọc là UB |
| `static mut` | tham chiếu được (có warn) | lint `static_mut_refs` mức **deny**: không được `&COUNTER` / `&mut COUNTER` |

```rust
unsafe extern "C" {
    pub safe fn abs(x: i32) -> i32;                       // gọi không cần unsafe
    pub unsafe fn strlen(p: *const std::ffi::c_char) -> usize; // vẫn cần unsafe
}

#[unsafe(no_mangle)]
pub extern "C" fn exported_add(a: i32, b: i32) -> i32 { a + b }

/// # Safety
/// `i` phải nhỏ hơn `x.len()`
unsafe fn get_unchecked<T>(x: &[T], i: usize) -> &T {
    unsafe { x.get_unchecked(i) } // 2024: "lời hứa" của hàm và "lời hứa" của từng thao tác tách bạch
}
```

Thay thế `static mut` (theo thứ tự ưu tiên của Edition Guide): bỏ global mutable → `static` + interior mutability (`AtomicU64`, `Mutex`, `OnceLock`, `LazyLock`) → raw pointer `&raw const` / `&raw mut` → `UnsafeCell` bọc trong type `Sync` → (cuối cùng) tham chiếu ngắn hạn. **Không có auto-fix** cho `static_mut_refs`.

Ngoài ra, `cargo fix --edition` bọc các lời gọi `set_var` trong `unsafe { }` kèm TODO — **nó không kiểm tra tính đúng đắn**, bạn phải tự audit: chỉ gọi khi chắc chắn chưa có thread nào chạy (thường là đầu `main`).

### 2.5 Never type `!` fallback

Khi biểu thức kiểu `!` (never) bị ép sang kiểu chưa xác định, compiler từng *fallback* về `()`. Từ 2024 thì fallback về `!`. Theo Edition Guide hiện tại, **kể từ Rust 1.100 hành vi này áp dụng cho mọi edition** (xem chi tiết ở [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]). Hai mẫu code dễ vỡ:

```rust
fn f<T: Default>() -> Result<T, ()> { Ok(T::default()) }

fn outer<T>(x: T) -> Result<T, ()> {
    // f()?;          // T bị suy ra là `!` thay vì `()` → lỗi
    f::<()>()?;       // sửa: nêu rõ kiểu
    Ok(x)
}

// run(|| panic!());          // R = ! không impl trait Unit
// run(|| -> () { panic!() }); // sửa: khai báo kiểu trả về
```

### 2.6 Bốn thay đổi nhỏ nhưng hay gặp

1. **Prelude thêm `Future` và `IntoFuture`.** Nếu bạn có trait riêng với method trùng tên (`poll`) thì lời gọi `x.poll()` có thể trở nên mơ hồ (`E0034`). Sửa bằng fully-qualified syntax `<_ as MyPoller>::poll(&x)`. Lint: `rust_2024_prelude_collisions`.
2. **`gen` là keyword dành riêng** (cho `gen` blocks sau này). Biến/hàm/method tên `gen` phải viết `r#gen`. Lint: `keyword_idents_2024`. *Ví dụ hay gặp:* method `gen()` của crate `rand` ở bản cũ.
3. **`Box<[T]>::into_iter()` trả về `T`** (owned) thay vì `&T`. `for x in boxed_slice` (không gọi `.into_iter()` tường minh) đã yield owned từ 1.80 ở mọi edition; 2024 làm *method call* cũng nhất quán. Lint `boxed_slice_into_iter` đổi sang `.iter()` để giữ hành vi cũ.
4. **Macro fragment `expr` khớp thêm `const { }` và `_`.** Giữ hành vi cũ bằng `expr_2021`. Lint: `edition_2024_expr_fragment_specifier`.

### 2.7 Cargo: resolver 3 — chọn version dependency theo MSRV

`edition = "2024"` ngầm bật **`resolver = "3"`** (MSRV-aware): khi chọn version dependency, Cargo xem `package.rust-version` của từng dependency và **ưu tiên bản tương thích với toolchain/MSRV của bạn** (`incompatible-rust-versions = "fallback"`). Trước đây tính năng này là opt-in từ Cargo 1.84. Lưu ý từ Edition Guide:

- Resolver là cài đặt **cấp workspace**, chỉ `resolver` của package gốc được dùng.
- Với **virtual workspace** (không có package gốc) bạn phải ghi `resolver = "3"` tường minh trong `[workspace]`.
- Không có công cụ tự migrate — cách phòng thủ là chạy CI với dependency mới nhất để bắt sớm lỗi.

---

## 3. Bộ idiom hiện đại 1.65 → 1.100

| Idiom (thay thế cái gì) | Từ | Ví dụ ngắn |
|---|---|---|
| `let … else` (thay `match` + `return`) | 1.65 | `let Some(x) = opt else { return Err(E) };` |
| `[lints]` / `[workspace.lints]` trong `Cargo.toml` (thay `#![warn]` rải rác) | 1.74 | `[lints.clippy] unwrap_used = "warn"` |
| `async fn` trong trait (thay `#[async_trait]` khi dùng static dispatch) | 1.75 | `trait Repo { async fn find(&self) -> … }` |
| `std::sync::LazyLock` / `OnceLock` (thay `once_cell`, `lazy_static`) | 1.80 | `static CFG: LazyLock<Config> = LazyLock::new(load);` |
| `#[expect(lint)]` (thay `#[allow]` — cảnh báo nếu lint không còn xảy ra) | 1.81 | `#[expect(unused_variables)]` |
| Precise capturing `use<..>` | 1.82 | `-> impl Sized + use<>` |
| `&raw const` / `&raw mut` (con trỏ thô không qua reference) | 1.82 | `let p = &raw const x;` |
| `unsafe extern` + `safe fn` | 1.82 | mục 2.4 |
| `Option::is_none_or` | 1.82 | `opt.is_none_or(\|x\| x > 3)` |
| Async closures + `AsyncFn*` | 1.85 | `async \|id\| repo.find(id).await` |
| **Edition 2024** | 1.85 | `edition = "2024"` |
| Trait upcasting | 1.86 | `let a: Box<dyn Animal> = dog_box;` |
| `<[T]>::get_disjoint_mut`, `Vec::pop_if` | 1.86 | mượn mutable 2 phần tử cùng lúc |
| **Let chains** (chỉ edition 2024) | 1.88 | `if let Some(x) = a && x > 3 && let Ok(n) = s.parse() { … }` |

> [!note] Độ tin cậy của cột "Từ"
> Đã đối chiếu nguồn chính thức: Edition 2024 = 1.85, let chains = 1.88 (chỉ edition 2024), `use<..>` = 1.82, `unsafe extern` = 1.82, `Box<[T]>: IntoIterator` = 1.80. Các mốc còn lại lấy từ kiến thức nền; điều chắc chắn là **tất cả ví dụ đã compile và chạy trên 1.97.0**. Nếu cần ghi vào tài liệu chính thức, kiểm lại ở [Rust releases](https://blog.rust-lang.org/releases/).

Ví dụ đã chạy (trích từ crate thử):

```rust
use std::future::Future;
use std::task::{Context, Poll, Waker};

// Let chains: gom điều kiện + binding vào một `if`
fn parse_small(opt: Option<&str>) -> Option<i32> {
    if let Some(s) = opt
        && let Ok(n) = s.trim().parse::<i32>()
        && n < 100
    {
        Some(n)
    } else {
        None
    }
}

// Async closure: closure có thể .await và mượn môi trường
async fn with_retry(mut op: impl AsyncFnMut(u32) -> Option<String>) -> Option<String> {
    for id in 0..3 {
        if let Some(v) = op(id).await { return Some(v); }
    }
    None
}

// block_on tối giản (Waker::noop() ổn định từ 1.85) — chỉ để chạy demo, production dùng tokio
fn block_on<F: Future>(fut: F) -> F::Output {
    let mut fut = std::pin::pin!(fut);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = fut.as_mut().poll(&mut cx) { return v; }
    }
}
```

---

## 4. Mapping Java / Go

| Khái niệm Rust | Java 21 | Go |
|---|---|---|
| `edition` theo crate | `--release 21` / `sourceCompatibility` theo module | **`go 1.22` trong `go.mod`** — cùng cơ chế: ngôn ngữ đổi hành vi (vd. biến vòng lặp per-iteration từ Go 1.22) và được bật *theo module*, không theo toolchain |
| `cargo fix --edition` | OpenRewrite / IDE migration recipes | `go fix` / `gofmt -r` |
| Let chains `if let A = x && cond && let B = y` | `if (o instanceof Doc d && d.pages() > 3)` — pattern matching `instanceof` (Java 16+) | `if v, ok := m[k]; ok && v > 3 {…}` (chỉ một init-statement) |
| `async fn` trong trait (static dispatch, không allocate) | `interface` + `CompletableFuture` (luôn boxed trên heap) | goroutine — không có "async function" nên không có vấn đề tô màu hàm |
| `if let` rescope / tail-expr drop order | thứ tự đóng resource của `try-with-resources` (ngược thứ tự khai báo) | `defer` chạy LIFO cuối hàm |
| `unsafe extern` + `safe fn` | JNI/Panama `Linker` — người viết binding chịu trách nhiệm chữ ký | `cgo` — không có đánh dấu safe/unsafe theo hàm |
| `LazyLock` | `static final` + holder idiom / `Suppliers.memoize` | `sync.OnceValue` (Go 1.21) |

**Điểm tư duy quan trọng:** Java và Go đều có cơ chế "version của ngôn ngữ theo module", nhưng Rust đẩy xa hơn — **một binary có thể trộn crate ở nhiều edition** mà không cần bất kỳ shim nào, vì edition chỉ tồn tại ở front-end.

---

## 5. Ví dụ PDMS: validate metadata hồ sơ + repository async

Đã compile và chạy trên 1.97.0 (edition 2024, `rust-version = "1.88"`).

```rust
use std::collections::HashMap;
use std::sync::RwLock;

#[derive(Debug, Clone)]
struct DocMeta { code: String, pages: u32, owner: Option<String> }

#[derive(Debug, PartialEq)]
enum Invalid { Code, Pages, Owner }

// Let chains: tiền tố mã hồ sơ + độ dài + binding owner trong một chuỗi điều kiện phẳng
fn validate(meta: &DocMeta) -> Result<(), Invalid> {
    if let Some(prefix) = meta.code.split('-').next()
        && matches!(prefix, "CTR" | "INV" | "RPT")
        && meta.code.len() == 12
    {
        if meta.pages == 0 || meta.pages > 500 { return Err(Invalid::Pages); }
        if let Some(owner) = &meta.owner && !owner.is_empty() { Ok(()) } else { Err(Invalid::Owner) }
    } else {
        Err(Invalid::Code)
    }
}

// async fn trong trait: static dispatch → không Box::pin mỗi lần gọi (khác #[async_trait])
trait DocumentRepo {
    async fn find(&self, code: &str) -> Option<DocMeta>;
}

struct InMemory(HashMap<String, DocMeta>);
impl DocumentRepo for InMemory {
    async fn find(&self, code: &str) -> Option<DocMeta> { self.0.get(code).cloned() }
}

async fn load_all<R: DocumentRepo>(repo: &R, codes: &[&str]) -> Vec<DocMeta> {
    let mut out = Vec::new();
    for c in codes {
        if let Some(m) = repo.find(c).await && validate(&m).is_ok() { out.push(m); }
    }
    out
}

// Cache cấu hình "đọc trước, thiếu thì ghi": an toàn nhờ if-let rescope của 2024
struct ConfigCache(RwLock<Option<u32>>);
impl ConfigCache {
    fn max_pages(&self) -> u32 {
        if let Some(v) = *self.0.read().unwrap() { v } else {
            let mut w = self.0.write().unwrap();
            *w.get_or_insert(500)
        }
    }
}
```

Kết quả chạy: `validate(ok) = Ok(())`, `validate(bad) = Err(Code)`; `load_all` trả 1 hồ sơ hợp lệ trong 3 mã; `max_pages() = 500`.

`Cargo.toml` gốc cho workspace PDMS (chưa chạy thật trên repo của bạn — minh họa cấu trúc):

```toml
[workspace]
resolver = "3"          # virtual workspace: phải ghi tường minh
members = ["crates/*"]

[workspace.package]
edition = "2024"
rust-version = "1.88"   # let chains

[workspace.lints.rust]
unsafe_op_in_unsafe_fn = "warn"
[workspace.lints.clippy]
unwrap_used = "warn"

# mỗi crate con: edition.workspace = true ; rust-version.workspace = true ; [lints] workspace = true
```

> [!warning] Khi nào vẫn cần `#[async_trait]`?
> `async fn` trong trait **không dùng được qua `dyn Trait`** — compiler báo `error[E0038]: the trait `Repo` is not dyn compatible`. Nếu service của bạn cần `Arc<dyn DocumentRepo>` (plugin, mock hoán đổi lúc runtime) thì vẫn dùng `async_trait` (boxed future) hoặc trả `Pin<Box<dyn Future>>` thủ công. Với generic/static dispatch — mặc định nên chọn — dùng `async fn` gốc.

---

## 6. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

Các thông báo bên dưới lấy từ chạy thật trên 1.97.0.

| Lỗi | Nguyên nhân | Cách sửa |
|---|---|---|
| `error[E0700]: hidden type for impl Iterator<…> captures lifetime that does not appear in bounds` (edition 2021) | RPIT không tự capture lifetime của tham số | Nâng lên 2024, hoặc ghi `+ '_` |
| `error[E0597]: c does not live long enough` ở biểu thức đuôi `c.borrow().len()` (edition 2021) | Temporary đuôi sống lâu hơn biến local | Nâng lên 2024, hoặc tách `let n = c.borrow().len(); n` |
| `error: let chains are only allowed in Rust 2024 or later` | Dùng `if let … && …` trong crate edition 2021 | Đổi `edition = "2024"` (và `rust-version ≥ 1.88`) |
| `error: extern blocks must be unsafe` | Thiếu `unsafe` trước `extern` | `unsafe extern "C" { … }`; đánh dấu `safe fn` cho hàm thật sự an toàn |
| `error: unsafe attribute used without unsafe` | `#[no_mangle]` trần | `#[unsafe(no_mangle)]` |
| `error[E0133]: call to unsafe function set_var is unsafe and requires unsafe block` | `env::set_var` thành unsafe | Đặt biến môi trường **trước khi spawn thread** (thường đầu `main`) và bọc `unsafe`; tốt hơn: truyền config tường minh thay vì env toàn cục |
| `error: expected identifier, found reserved keyword gen` | Đặt tên `fn gen` / biến `gen` | Đổi tên hoặc `r#gen` |
| `error[E0038]: the trait Repo is not dyn compatible` | `async fn` trong trait + `Box<dyn Repo>` | Dùng generic, hoặc `#[async_trait]` / boxed future cho `dyn` |
| `static_mut_refs` (deny) | `&COUNTER` với `static mut COUNTER` | `static COUNTER: AtomicU64`, hoặc `LazyLock<Mutex<…>>` |
| `E0034 multiple applicable items in scope` cho `.poll()` | Trait riêng trùng tên với `Future::poll` trong prelude 2024 | `<_ as MyTrait>::poll(&x)` |
| Deadlock "âm thầm" ở code `RwLock` sau khi **hạ** edition xuống 2021 | `if let` temporary sống đến hết `else` | Tách `let guard = …; match` rõ ràng — viết code đúng ở *cả hai* edition |

> [!bug] Pitfall tinh vi nhất
> `cargo fix --edition` giữ nguyên hành vi cũ **một cách máy móc** (thêm `use<..>`, đổi `if let` thành `match`, bọc `unsafe`). Nó giúp build xanh, **không** làm code tốt hơn hay an toàn hơn. Sau khi migrate, hãy rà các chỗ bị thêm `unsafe { }` kèm `TODO` và các `use<..>` — đó là danh sách việc audit có chủ đích.

---

## 7. Performance

Edition **không** thay đổi codegen nói chung — đừng kỳ vọng "nâng 2024 → nhanh hơn". Những chỗ có tác động thật:

| Thay đổi | Tác động | Cách kiểm chứng |
|---|---|---|
| `async fn` trong trait thay `#[async_trait]` | Tránh `Box::pin` (một heap allocation) **mỗi lần gọi** và cho phép inline qua generic; chi phí còn lại là state machine của future | Benchmark `criterion`/`divan` hai bản repo (generic vs `dyn` + async_trait) trên cùng workload; đo allocation bằng `dhat` hoặc `heaptrack` |
| `LazyLock` thay `once_cell::Lazy` | Gần như tương đương; bớt một dependency, bớt thời gian build | `cargo build --timings` |
| Resolver 3 | Ảnh hưởng **thời gian build / kích thước dependency tree**, không ảnh hưởng runtime | `cargo tree -d`, so sánh `Cargo.lock` trước/sau |
| Let chains | Không đổi runtime; giảm lồng nhau → dễ đọc, ít bug | — |

> [!warning] Không có số liệu trong bài này
> Bài chưa chạy benchmark nào nên **không đưa con số tốc độ**. Khi cần số, tự đo trên workload PDMS thật — và đo cả allocation, không chỉ thời gian.

---

## 8. Modern Rust note — Playbook migrate một workspace sang 2024

```text
0. Đảm bảo toolchain ≥ 1.85 (khuyến nghị bản stable mới nhất), CI xanh trước khi bắt đầu
1. cargo fix --edition --workspace --allow-dirty   # chạy KHI edition vẫn là 2021
2. Sửa Cargo.toml:  edition = "2024"  (+ resolver = "3" nếu virtual workspace)
3. cargo build && cargo test                        # xử lý lỗi còn lại bằng tay (static mut, gen, never fallback…)
4. cargo fmt --all                                  # tách thành commit riêng: có thể có diff format
5. cargo clippy --workspace --all-targets
6. Grep audit:  rg "unsafe \{ std::env::set_var"  và  rg "use<>"
7. CI: thêm job build với MSRV (rust-version) và job "latest deps"
```

Làm **từng crate một** nếu workspace lớn: có thể để `crate-a` ở 2024 và `crate-b` còn 2021 cùng lúc. Nâng theo thứ tự từ **lá** (không phụ thuộc ai) lên gốc để giảm bất ngờ về prelude và lifetime capture ở API công khai.

> [!tip] Cách cũ → cách mới (tóm tắt)
> - `#[async_trait]` mặc định → `async fn` trong trait; chỉ giữ `async_trait` cho `dyn`.
> - `once_cell::Lazy` / `lazy_static!` → `LazyLock` / `OnceLock`.
> - `if let … { if cond { … } }` lồng nhau → let chains.
> - `#[allow(lint)]` → `#[expect(lint)]`.
> - `static mut` → atomic / `LazyLock<Mutex<…>>`.
> - `#![warn(…)]` rải rác → `[workspace.lints]`.

---

## 9. Bài tập

### Tầng 1 — Nhớ
1. Liệt kê 4 thay đổi "unsafe tường minh" của Edition 2024 và lint/lỗi tương ứng.
2. Edition 2024 bật resolver nào? Với virtual workspace cần làm gì?
3. Let chains cần edition nào và `rust-version` tối thiểu bao nhiêu?

### Tầng 2 — Hiểu
4. Tạo crate edition **2021**, chép hàm `tail_len()` và `evens()` ở mục 2. Đọc hiểu hai lỗi `E0597`, `E0700`; đổi sang 2024 và giải thích bằng sơ đồ drop order tại sao hết lỗi.
5. Giải thích vì sao `async fn` trong trait **không** dùng được với `Box<dyn Repo>` nhưng `#[async_trait]` thì được (gợi ý: kích thước của future không biết lúc compile).
6. Vì sao `cargo fix --edition` bọc `set_var` trong `unsafe` mà vẫn ghi `TODO`? Hành vi nào của chương trình đa luồng khiến `set_var` là UB?

### Tầng 3 — Áp dụng
7. Lấy một crate nhỏ của bạn ở 2021 (hoặc crate `Bai-57-DuAn-CLI-Log-Parser`), chạy đầy đủ playbook mục 8, ghi lại **mỗi** thay đổi mà `cargo fix` tạo ra và phân loại: (a) vô hại, (b) cần audit, (c) nên refactor.
8. Viết `ConfigCache` đọc-trước-ghi-sau với `RwLock` theo 2 cách: dựa vào if-let rescope (2024) và viết sao cho đúng ở **cả** 2021 lẫn 2024. Viết test chứng minh không deadlock (dùng thread + timeout).
9. Chuyển `trait DocumentRepo` ở mục 5 thành bản `dyn`-compatible bằng `async_trait`, rồi benchmark hai bản với `divan` (1 triệu lời gọi `find`). So sánh thời gian **và** số allocation.

<details>
<summary>Gợi ý đáp án</summary>

1. `unsafe extern` (`missing_unsafe_on_extern`), `#[unsafe(no_mangle)]` (`unsafe_attr_outside_unsafe`), `unsafe_op_in_unsafe_fn` (warn), `env::set_var` unsafe (`deprecated_safe_2024`); thêm `static_mut_refs` deny.
2. Resolver "3"; virtual workspace phải ghi `resolver = "3"` trong `[workspace]`.
3. Edition 2024; Rust ≥ 1.88.
5. Mỗi `async fn` trả về một `impl Future` có kiểu ẩn riêng, kích thước khác nhau → `dyn` cần boxed future để có kích thước cố định.
8. Cách đúng ở cả hai edition: `let cached = *self.0.read().unwrap(); match cached { Some(v) => v, None => { … write … } }` — guard bị drop ở cuối câu lệnh `let`.
</details>

### Tự kiểm tra
- [ ] Tôi giải thích được vì sao crate 2021 và 2024 link được với nhau.
- [ ] Tôi biết đúng 3 thứ `cargo fix --edition` **không** làm thay tôi (kiểm tra tính đúng của `unsafe`, `static mut`, resolver).
- [ ] Tôi chọn được khi nào dùng `async fn` gốc, khi nào vẫn cần `async_trait`.

---

## 🔗 Liên quan
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98 → 1.100 Deep Dive]] → tiếp theo
- [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive|Bài 47: Rust Changelog 2026]] · [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update|Bài 48: Rust 1.97]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: Unsafe & FFI]] — áp dụng `unsafe extern`, `#[unsafe(no_mangle)]`
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: Async Internals]] — state machine phía sau `async fn`
- [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture|Bài 23: Workspace]] · [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b: Cargo nâng cao]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51: Axum 0.8.9]] — Axum 0.8 cũng dùng `async fn` gốc cho extractor

## Nguồn
- [Rust 2024 Edition Guide — tổng quan](https://doc.rust-lang.org/edition-guide/rust-2024/index.html) · [RPIT lifetime capture](https://doc.rust-lang.org/edition-guide/rust-2024/rpit-lifetime-capture.html) · [if let rescope](https://doc.rust-lang.org/edition-guide/rust-2024/temporary-if-let-scope.html) · [unsafe extern](https://doc.rust-lang.org/edition-guide/rust-2024/unsafe-extern.html) · [unsafe attributes](https://doc.rust-lang.org/edition-guide/rust-2024/unsafe-attributes.html) · [unsafe_op_in_unsafe_fn](https://doc.rust-lang.org/edition-guide/rust-2024/unsafe-op-in-unsafe-fn.html) · [static mut references](https://doc.rust-lang.org/edition-guide/rust-2024/static-mut-references.html) · [newly unsafe functions](https://doc.rust-lang.org/edition-guide/rust-2024/newly-unsafe-functions.html) · [gen keyword](https://doc.rust-lang.org/edition-guide/rust-2024/gen-keyword.html) · [prelude](https://doc.rust-lang.org/edition-guide/rust-2024/prelude.html) · [Box<[T]> IntoIterator](https://doc.rust-lang.org/edition-guide/rust-2024/intoiterator-box-slice.html) · [macro fragment specifiers](https://doc.rust-lang.org/edition-guide/rust-2024/macro-fragment-specifiers.html) · [Cargo resolver](https://doc.rust-lang.org/edition-guide/rust-2024/cargo-resolver.html) · [never type fallback](https://doc.rust-lang.org/edition-guide/rust-2024/never-type-fallback.html)
- [Rust 1.88.0 — let chains](https://blog.rust-lang.org/2025/06/26/Rust-1.88.0/)
