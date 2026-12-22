---
type: course
domain: languages/rust
status: active
created: 2026-12-21
updated: 2026-12-21
tags: [rust, changelog, rust-1.98, rust-1.99, rust-1.100, depth-pass]
rust_checked: "doc-only — đối chiếu release notes chính thức, chưa compile trên 1.100.1"
prerequisites: [Bai-47-Rust-Changelog-2026-Deep-Dive, Bai-60-Edition-2024-Modern-Rust-Idioms]
---

# Bài 61: Rust 1.98 → 1.100 Deep Dive

> [!info] Version badge
> Phạm vi: **1.98.0 (20/08/2026) · 1.99.0 (01/10/2026) · 1.100.0 (12/11/2026)** — stable hiện tại lúc viết (21/12/2026) là **1.100.1**. Nối tiếp [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive|Bài 47]] và [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update|Bài 48]] (baseline 1.97). Edition 2024 và các idiom 1.85 → 1.97 ở [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

> [!warning] Bài này **chưa compile ví dụ**
> Workspace chỉ có toolchain 1.97.0 và không tải được toolchain mới hơn, nên mọi đoạn code dùng API của 1.98–1.100 dưới đây **chưa được compile**. Tên API và hành vi lấy từ release notes chính thức; chữ ký chính xác phải kiểm tra trên docs.rs/doc.rust-lang.org trước khi dùng. Mỗi mục ghi rõ mức xác minh:
> **✓** = có trong blog release chính thức · **◐** = chỉ có ở nguồn thứ cấp · **✗** = tôi suy luận, chưa kiểm chứng.

> [!abstract] Mục tiêu học
> 1. Biết 3 bản release này **thật sự đổi gì** — và đổi gì **không** ảnh hưởng đến bạn.
> 2. Hiểu *tại sao* `!` stable, `Allocator` stable, `DropGuard`, algebraic float, `min-publish-age` được thêm vào và dùng đúng chỗ.
> 3. Biết cách nâng toolchain 1.97 → 1.100 an toàn, kể cả điểm có thể vỡ (never type fallback).

---

## 1. Bức tranh lớn

```mermaid
timeline
    title Rust 1.97 → 1.100 (2026)
    1.98.0 · 20/08 : Algebraic float ops : NumBuffer + format_into : API slice/str mới
    1.99.0 · 01/10 : C-variadic định nghĩa được : Layout từ raw pointer : không đổi ngữ nghĩa ngôn ngữ
    1.100.0 · 12/11 : Never type ! stable : Allocator trait (lõi) : DropGuard : Cargo unused_dependencies : min-publish-age
    1.100.1 · 27/11 : bản vá
```

**Đọc nhanh theo mức ảnh hưởng đến dev backend (PDMS):**

| Mức | Thay đổi | Lý do |
|---|---|---|
| 🔴 Phải để ý khi nâng cấp | Never type fallback `()` → `!` (1.100) | Có thể làm vỡ build ở một số pattern generic |
| 🟠 Nên dùng | `DropGuard`, `unused_dependencies`, `min-publish-age` | Tăng độ an toàn và vệ sinh dependency ngay |
| 🟡 Biết để dùng khi cần | `Allocator` (Vec/Box), algebraic float, `NumBuffer`, C-variadic | Chủ đề chuyên sâu (hiệu năng, FFI) |
| ⚪ Gần như không ảnh hưởng | Layout raw pointer, một số API nhỏ | Tra khi gặp |

> [!note] Về 1.99
> Blog chính thức nói rõ **1.99 không có thay đổi về ngữ nghĩa ngôn ngữ**. Nó chủ yếu là FFI/unsafe và API thư viện.

---

## 2. Rust 1.98.0 (20/08/2026)

### 2.1 Algebraic float methods — "fast-math có kiểm soát" ✓

Các phương thức mới trên `f32`/`f64`: `algebraic_add`, `algebraic_sub`, `algebraic_mul`, `algebraic_div`, `algebraic_rem`.

**Vấn đề:** số thực IEEE-754 **không có tính kết hợp**: `(a + b) + c ≠ a + (b + c)` về mặt bit. Vì thế compiler *không được phép* sắp xếp lại một chuỗi cộng — nghĩa là không thể vector hóa (SIMD) một vòng lặp `sum += x[i]` tuần tự, vì mỗi phép cộng phụ thuộc kết quả phép trước.

**Giải pháp:** các phương thức này cho compiler **quyền coi số thực như số thực toán học** — được sắp xếp lại, gom nhóm (ví dụ tính `(a+b)` và `(c+d)` song song) — giống tinh thần `-ffast-math` của C/C++. Khác ở chỗ: (a) opt-in **từng phép toán** trong code, không phải cờ toàn cục; (b) **không bao giờ gây UB** — chỉ kết quả không xác định (non-deterministic) giữa các lần compile.

```rust
// CHƯA COMPILE — minh họa ý tưởng; kiểm tra chữ ký trên docs.rs
fn sum_fast(xs: &[f32]) -> f32 {
    xs.iter().fold(0.0_f32, |acc, &x| acc.algebraic_add(x)) // cho phép vector hóa
}
```

> [!danger] Không dùng cho tiền
> Vì kết quả có thể thay đổi theo bản compiler/target, **tuyệt đối không dùng cho số tiền, số dư, tỷ giá** trong PDMS/ngân hàng — bản thân `f64` cho tiền đã sai; algebraic làm tệ hơn. Dùng số nguyên đơn vị nhỏ nhất (đồng) hoặc decimal. Algebraic phù hợp cho: thống kê, ML inference, xử lý ảnh/tín hiệu — nơi sai số nhỏ chấp nhận được.

| So sánh | Java | Go |
|---|---|---|
| Ngữ nghĩa số thực | Java 17 làm `strictfp` thành **mặc định** (JEP 306) — chiều ngược lại: luôn chặt | Spec cho phép compiler **gộp** `x*y + z` thành FMA — nới lỏng ngầm, không opt-in |

### 2.2 `NumBuffer` + `format_into` — format số nguyên không allocate ✓

`core::fmt::NumBuffer` là buffer (opaque) đủ lớn cho dạng thập phân của mọi giá trị của một kiểu số nguyên; `<integer>::format_into(&mut NumBuffer<Self>) -> &str` ghi số vào buffer rồi trả về `&str` mượn từ buffer đó.

Lợi ích: không `String`, không `write!` qua `dyn Write` (blog nói nó tránh một số dynamic dispatch của `write!` có buffer). Hợp với hot path ghi log/CSV/Kafka key hàng triệu số. *Tên constructor của `NumBuffer` không được nêu trong blog — tra docs.rs.*

### 2.3 Các API nhỏ ✓ (blog chỉ liệt kê tên)

`str::substr_range`, `[T]::subslice_range` (tìm vị trí một slice con trong slice cha), `str::strip_circumfix` / `[T]::strip_circumfix` (cắt cả tiền tố và hậu tố), `String::from_utf16le/be` (+ `_lossy`), `NonZero::from_str_radix`, `Atomic<T>::from_mut` / `get_mut_slice` / `from_mut_slice`, `Send`/`Sync` cho `CommandArgs`.

### 2.4 Nguồn thứ cấp — **chưa xác minh** ◐

Audit trước đó ghi "LLVM 22" và "1.98.1 (03/09) vá miscompilation vtable gây segfault". **Blog 1.98.0 không nhắc cả hai** (tôi đã đối chiếu lại). Nếu bạn dùng 1.98.0 trong production, hãy đọc [release notes 1.98.1](https://blog.rust-lang.org/releases/) trực tiếp; còn 1.100.1 đã bao gồm mọi bản vá.

---

## 3. Rust 1.99.0 (01/10/2026)

### 3.1 Định nghĩa hàm C-variadic ✓

Trước 1.99 bạn gọi được hàm variadic của C (`printf`) từ Rust, nhưng **không viết được** hàm nhận `...` bằng Rust. Từ 1.99, hàm `extern "C"` / `extern "C-unwind"` có thể khai báo tham số `...`; kiểu của nó là `VaList` (ABI-compatible với `va_list` của C) và việc đọc đối số được bảo vệ bằng trait `VaArgSafe` (đọc qua `next_arg`). Hàm variadic "naked" với ABI không phải `"C"` cũng được ổn định (viết bằng inline assembly).

Dùng khi: viết thư viện Rust được gọi từ C/C++ với API kiểu `log(fmt, ...)`. Hầu hết backend service **không cần**. Thao tác này là `unsafe` theo bản chất (đọc sai kiểu = UB) — đọc kỹ ví dụ trong blog trước khi dùng. Kết hợp với `unsafe extern`/`#[unsafe(no_mangle)]` của [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

### 3.2 Layout từ raw pointer ✓

`Layout::for_value_raw`, `mem::size_of_val_raw`, `mem::align_of_val_raw` — lấy size/align của một giá trị **qua raw pointer, kể cả kiểu không-`Sized`** (slice, `dyn Trait`) mà không phải tạo reference (tạo reference sai có thể là UB). Hữu ích cho người viết allocator/collection tùy biến; kết hợp tốt với Allocator API (mục 4.2).

### 3.3 API khác ✓

`IntoIterator` cho `Box<[T; N]>` (và `&`, `&mut`), `VecDeque::retain_back`, `Box::into_non_null` / `Box::from_non_null`, `Vec::into_parts` / `Vec::from_parts`, `String::from_utf8_lossy_owned`, `FromUtf8Error::into_utf8_lossy`, `FusedIterator` cho `StepBy`, `fs::set_times` / `set_times_nofollow`. Tài liệu `Box::leak` được cập nhật: **không nên** leak rồi sau đó deallocate; dùng `Box::into_non_null` / `Box::into_raw`.

### 3.4 Nguồn thứ cấp — **chưa xác minh** ◐

Audit ghi "profile Cargo `debug` dựng sẵn" và "ngữ nghĩa `default-features = false` trong workspace (RFC 3945)" cho 1.99. **Blog 1.99.0 không đề cập** cả hai (chỉ trỏ tới changelog của Cargo). Hãy đọc [Cargo changelog](https://doc.rust-lang.org/cargo/CHANGELOG.html) trước khi dựa vào chúng — đặc biệt thay đổi liên quan `default-features` vì có thể ảnh hưởng `[workspace.dependencies]`.

---

## 4. Rust 1.100.0 (12/11/2026)

### 4.1 Never type `!` — stable ✓

`!` giờ **gọi tên được ở mọi nơi**, ví dụ `Result<T, !>`. `std::convert::Infallible` trở thành **alias của `!`**. Pattern không thể thất bại hoạt động trực tiếp:

```rust
// CHƯA COMPILE — theo mô tả blog: `let Ok(v) = res;` hợp lệ khi Err = !
fn unwrap_infallible(res: Result<u32, !>) -> u32 {
    let Ok(v) = res; // refutable pattern không còn cần thiết: nhánh Err là không thể
    v
}
```

**Mô hình tư duy:** `!` là kiểu **không có giá trị nào** (kiểu rỗng). Một `Result<T, !>` luôn là `Ok`; compiler biết nhánh `Err` unreachable nên cho phép pattern "không thể thất bại". Ứng dụng: trait có `type Error` khi một impl cụ thể không bao giờ lỗi (parser từ `String`, `FromStr` cho kiểu luôn thành công).

Cũng có impl `AsRef<T>`/`AsMut<T>` cho `!`. (Blog không nói về `From<!>`.)

> [!danger] 🔴 Điểm có thể vỡ khi nâng cấp: fallback `()` → `!`
> Blog 1.100 nêu: ở edition **2015, 2018, 2021** *never-type fallback* đổi từ `()` sang `!` — "breaking trong một số trường hợp hiếm". Edition Guide (trang never-type-fallback) mô tả hai mẫu code dễ vỡ, **áp dụng cho mọi edition kể từ 1.100**:
>
> ```rust
> fn f<T: Default>() -> Result<T, ()> { Ok(T::default()) }
>
> fn outer<T>(x: T) -> Result<T, ()> {
>     // f()?;      // trước: T = ()  → bây giờ T bị suy ra là `!` → lỗi
>     f::<()>()?;   // sửa: nêu kiểu tường minh (hoặc `() = f()?;`)
>     Ok(x)
> }
>
> // run(|| panic!());            // R = ! không thỏa bound `R: Unit`
> // run(|| -> () { panic!() });  // sửa: khai báo kiểu trả về
> ```
>
> Hành động: nâng 1.97 → 1.100 trên **nhánh riêng**, chạy `cargo check --workspace --all-targets`, sửa bằng cách nêu kiểu tường minh. Edition Guide nói lint migrate cũ (`dependency_on_unit_never_type_fallback`) đã bị gỡ — không còn auto-fix, phải sửa tay.

### 4.2 `Allocator` trait — lõi stable ✓

`std::alloc::Allocator` ổn định cùng `Global` và `System`; impl cho `&A`, `&mut A`, `Box<T, A>`, `Rc<T, A>`, `Arc<T, A>`. **Hiện chỉ `Vec` và `Box` nhận allocator tùy biến** (blog nói thêm collection khác sẽ đến sau): `Vec::new_in`, `with_capacity_in`, `from_raw_parts_in`, `allocator`, …; `Box::new_in`, `from_raw_in`, `into_raw_with_allocator`, …

```mermaid
flowchart LR
    V["Vec&lt;T, A&gt;"] -->|cấp phát qua| A["trait Allocator"]
    B["Box&lt;T, A&gt;"] -->|cấp phát qua| A
    A --> G["Global (mặc định)"]
    A --> S["System"]
    A --> C["Allocator của bạn<br/>(arena / bump / pool)"]
```

| Khái niệm | Java | Go |
|---|---|---|
| Cấp phát tùy biến theo từng đối tượng | Không có cho object thường; có `Arena` + `MemorySegment` (Panama) cho bộ nhớ off-heap | Package `arena` thử nghiệm (không phải API ổn định) |
| Đảo ngược quyền kiểm soát | GC quyết định | GC quyết định |

**Khi nào dùng:** arena/bump allocator cho request-scoped data (cấp phát nhiều object nhỏ rồi giải phóng một lần), cho batch xử lý file lớn. **Khi nào KHÔNG:** đa số service HTTP/Kafka — allocator mặc định (hoặc `jemalloc`/`mimalloc` qua `#[global_allocator]`) là đủ và đơn giản hơn. Đừng tối ưu khi chưa có profile.

### 4.3 `DropGuard` ✓

`core::mem::DropGuard` bọc một giá trị cùng closure; khi guard bị drop, closure chạy với giá trị đó. Guard `Deref`/`DerefMut` về giá trị. `DropGuard::dismiss(guard)` (associated function, không phải method — để không đụng method của giá trị bên trong) trả lại giá trị **mà không chạy closure**.

Đây là mẫu **rollback-on-failure / cleanup-unless-committed**: thay vì tự viết struct `Guard` + `impl Drop`.

```rust
// CHƯA COMPILE — theo mô tả blog: DropGuard::new(value, closure) và DropGuard::dismiss(guard)
use core::mem::DropGuard;

fn import_batch(staged: Vec<String>) -> Result<Vec<String>, String> {
    // Nếu hàm thoát sớm (? hoặc panic) → closure chạy → dọn staging
    let mut guard = DropGuard::new(staged, |s| {
        eprintln!("rollback {} bản ghi staging", s.len());
    });

    guard.push("DOC-1".into());          // dùng như Vec thường nhờ DerefMut
    validate(&guard)?;                   // lỗi → guard drop → rollback chạy

    Ok(DropGuard::dismiss(guard))        // thành công → lấy dữ liệu ra, KHÔNG rollback
}

// Giả định: hàm validate đã có sẵn
fn validate(_: &[String]) -> Result<(), String> { Ok(()) }
```

| So sánh | Java | Go |
|---|---|---|
| Tương đương | `try { … commit } finally { if (!committed) rollback }` | `defer func(){ if !done { rollback() } }()` |
| Khác biệt | Dễ quên cờ `committed` | Dễ quên cờ `done` |
| Rust `DropGuard` | `dismiss` **nhận ownership** — không thể "quên" gọi sai thứ tự | — |

> [!bug] Pitfall
> Closure của `DropGuard` chạy cả khi **panic** (unwind). Đừng đặt logic có thể panic hoặc block lâu (I/O mạng đồng bộ) trong closure; nếu cleanup cần `await`, `Drop` không dùng được — dùng cleanup tường minh hoặc `tokio::spawn` từ trước (xem [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21]]).

### 4.4 Cargo: `unused_dependencies` ✓

Cargo giờ **cảnh báo dependency không dùng** qua hệ thống lint mới `[lints.cargo]`, lint tên `unused_dependencies` (hiện ra dạng `cargo::unused_dependencies`), mặc định mức `warn`. Giới hạn (blog nêu rõ):

- Chỉ báo chính xác khi **mọi target** có thể dùng dependency đều được build — `cargo check --bin foo` sẽ không báo `[dependencies]` mà bin khác có thể dùng.
- **Không bao giờ** báo `dev-dependencies`.

Cú pháp cấu hình mức lint trong `[lints.cargo]` blog không ghi — tra [Cargo lints reference](https://doc.rust-lang.org/cargo/reference/lints.html).

Với workspace PDMS nhiều crate: chạy `cargo check --workspace --all-targets` rồi dọn dependency thừa → giảm thời gian build, giảm bề mặt tấn công supply-chain. (Giúp bạn ít phải dùng `cargo-udeps`/`cargo-machete`, nhưng chưa thay thế hoàn toàn nếu cần báo cáo cho dev-dependencies.)

### 4.5 Cargo: `min-publish-age` — cooldown cho dependency ✓

Đặt `global-min-publish-age` trong `.cargo/config.toml` (ví dụ `"3 days"`) → Cargo **bỏ qua các version vừa mới publish** khi resolve. Các điểm blog nêu:

- Biến môi trường `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow` để bỏ qua cooldown cho một lần update.
- `cargo install` **không** áp dụng cooldown.
- Version không có trường `pubtime` thì không bị chặn.

**Vì sao quan trọng (ý nghĩa, suy luận của tôi ✗):** nhiều vụ tấn công supply-chain là version độc hại được publish rồi bị phát hiện/gỡ trong vài giờ-vài ngày; cooldown cho cộng đồng thời gian phát hiện trước khi bạn kéo bản mới về. Với hệ thống ngân hàng, đây là kiểm soát rẻ nên bật cùng `cargo-audit`/`cargo-deny` ([[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c]]). Đánh đổi: bản vá bảo mật khẩn cũng bị trễ — dùng biến môi trường ở trên cho trường hợp đó.

### 4.6 Các thay đổi khác của 1.100 ✓

- **Build directory layout:** hash cấu hình build áp dụng nhất quán → ít va chạm cache; **có thể vỡ** script build/CI đang hard-code đường dẫn trong `target/`. Kiểm tra pipeline CI của bạn.
- **`core::mem::conjure_zst`** (unsafe): tạo giá trị kiểu zero-sized, thay cho các thủ thuật như transmute `()`.
- **API nhỏ (chỉ tên):** `Box::take`, `Box::map`, `Rc::map`, `Arc::map`, `Vec::from_fn`, `bool::toggle`, `str::trim_prefix`/`trim_suffix` (và cho `[T]`, `Path::trim_prefix`), `UnsafeCell::replace`/`as_ref_unchecked`/`as_mut_unchecked`, `impl Default for Once`, một số API Windows. Chữ ký và ngữ nghĩa chính xác → docs.rs.
- **`wasm32-wasip3` Tier 2** ◐: có ở nguồn thứ cấp, **blog 1.100 không nhắc** — chưa xác minh.

---

## 5. Ví dụ PDMS: nâng cấp pipeline import hồ sơ lên 1.100

| Việc | Công cụ/Tính năng | Ghi chú |
|---|---|---|
| Rollback bản ghi staging khi import lỗi giữa chừng | `DropGuard` (4.3) | Thay cho struct `StagingGuard` tự viết; chỉ cho cleanup đồng bộ |
| Dọn dependency crate `pdms-import`, `pdms-api` | `unused_dependencies` (4.4) | Chạy `--workspace --all-targets` |
| Chặn version dependency quá mới | `global-min-publish-age` (4.5) | Bật ở `.cargo/config.toml` của repo + CI |
| Parser trả `Result<T, !>` cho định dạng không thể lỗi | `!` stable (4.1) | Dùng `let Ok(v) = res;` |
| Ghi hàng triệu mã hồ sơ số ra CSV | `format_into` (2.2) | Đo bằng `divan` trước khi đổi |
| Xử lý batch lớn theo request | `Vec<T, A>` + arena (4.2) | Chỉ khi profile cho thấy allocator là nút thắt |

---

## 6. Pitfalls — lỗi → nguyên nhân → cách sửa

| Hiện tượng | Nguyên nhân | Cách sửa |
|---|---|---|
| Sau khi nâng 1.100, `f()?;` hoặc `run(\|\| panic!())` không compile ở crate **2021** | Never-type fallback đổi sang `!` ở mọi edition | `f::<()>()?;` / `\|\| -> () { panic!() }` |
| `cargo fix` không sửa được lỗi trên | Lint migrate `dependency_on_unit_never_type_fallback` đã gỡ | Sửa tay |
| CI hỏng sau nâng 1.100: không tìm thấy artifact trong `target/` | Build directory layout thay đổi | Dùng `cargo metadata`/`--message-format=json`/`--artifact-dir`-kiểu API thay vì đường dẫn cứng |
| Kết quả tổng float khác nhau giữa 2 máy | Dùng `algebraic_*` — non-deterministic | Chỉ dùng khi chấp nhận sai số; **không** dùng cho tiền/đối soát |
| `cargo::unused_dependencies` báo thiếu khi `cargo check -p x --bin y` | Chưa build mọi target | `cargo check --workspace --all-targets` |
| Cập nhật bản vá bảo mật bị Cargo từ chối "quá mới" | `global-min-publish-age` đang bật | Tạm `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow` cho đúng lần update đó |
| Cleanup trong `DropGuard` panic lúc đang unwind | Closure chứa logic có thể panic | Giữ closure tối giản, không `unwrap`, không I/O chậm |

---

## 7. Performance

Chưa chạy benchmark nào ở bài này → **không có con số**. Hướng đo cho từng mục:

| Mục | Cái cần đo | Công cụ |
|---|---|---|
| `algebraic_*` | Throughput của vòng lặp reduce float trước/sau; xem assembly có vector hóa (`cargo asm`/Godbolt) | `divan`, `criterion` |
| `format_into` | Số allocation và ns/op khi format 10⁶ số vs `to_string()` | `divan` + `dhat` |
| `Vec<T, A>` arena | Thời gian cấp phát + giải phóng một batch; peak RSS | `divan`, `heaptrack`/`dhat` |
| `unused_dependencies` | Thời gian build sau khi gỡ dependency | `cargo build --timings` |

---

## 8. Modern Rust note — Playbook nâng 1.97 → 1.100

```text
1. rustup update stable  (hoặc ghim bản trong rust-toolchain.toml: channel = "1.100.1")
2. cargo check --workspace --all-targets      # bắt lỗi never-type fallback
3. cargo clippy --workspace --all-targets
4. cargo test --workspace
5. Cập nhật CI: đường dẫn target/, cache key
6. Bật lint unused_dependencies, dọn dependency
7. Thêm global-min-publish-age vào .cargo/config.toml (+ CI)
8. Cập nhật rust-version (MSRV) chỉ khi bạn thực sự dùng API mới
```

> [!tip] Đừng nâng MSRV chỉ vì toolchain nâng
> Dùng toolchain 1.100.1 để build **không** buộc `rust-version` = 1.100. Chỉ tăng MSRV khi code dùng API/tính năng mới (vd. `DropGuard` ⇒ ≥ 1.100). Resolver 3 của edition 2024 (xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]]) dựa vào `rust-version` để chọn version dependency.

---

## 9. Bài tập

### Tầng 1 — Nhớ
1. Kể tên 3 thay đổi lớn nhất của 1.100.0 và 1 thay đổi có thể làm vỡ build.
2. `DropGuard::dismiss` là method hay associated function? Vì sao?
3. 1.99 có thay đổi ngữ nghĩa ngôn ngữ không?

### Tầng 2 — Hiểu
4. Giải thích vì sao `a + b + c + d` với `f32` không thể được compiler tự vector hóa, và `algebraic_add` giải quyết thế nào. Tại sao nó **không** UB?
5. `Result<u32, !>` khác `Result<u32, Infallible>` thế nào **trước** và **sau** 1.100?
6. Vì sao `Allocator` chỉ có ý nghĩa thực tế với `Vec`/`Box` hiện tại, và điều đó giới hạn ứng dụng arena ra sao?

### Tầng 3 — Áp dụng
7. Nâng một crate của bạn lên 1.100.1 theo playbook mục 8. Ghi lại: lỗi compile nào xuất hiện (nếu có), cảnh báo `unused_dependencies` nào, đường dẫn CI nào phải sửa.
8. Viết lại một `StagingGuard` tự cài `Drop` thành `DropGuard` (khi đã có toolchain 1.100.1), giữ nguyên test. So sánh số dòng và độ rõ ràng.
9. Bật `global-min-publish-age = "3 days"`, chạy `cargo update`, so sánh `Cargo.lock` trước/sau. Giải thích khác biệt, và cách bạn vẫn lấy được một bản vá khẩn.

<details>
<summary>Gợi ý đáp án</summary>

1. `!` stable, `Allocator` (lõi), `DropGuard`, `unused_dependencies`, `min-publish-age`; fallback `()` → `!` có thể làm vỡ build.
2. Associated function — để không đụng độ với method cùng tên của giá trị bên trong (guard `Deref` về nó); gọi `DropGuard::dismiss(guard)`.
3. Không — blog 1.99 nói rõ.
4. Phép cộng IEEE-754 không kết hợp → thứ tự là một phần của ngữ nghĩa; `algebraic_*` bỏ ràng buộc này nên compiler gom nhóm tự do; không UB vì chỉ làm kết quả số học khác đi, không vi phạm quy tắc bộ nhớ.
5. Sau 1.100 `Infallible` là alias của `!` nên hai kiểu **là một**; trước đó là hai kiểu khác nhau (`Infallible` là enum rỗng).
6. Vì các collection khác (HashMap, String…) chưa nhận allocator → arena chỉ phủ phần dữ liệu nằm trong `Vec`/`Box`.
</details>

### Tự kiểm tra
- [ ] Tôi phân biệt được thông tin **✓ chính thức** với **◐ thứ cấp** của bài này và biết phải tra ở đâu.
- [ ] Tôi biết nâng 1.100 có thể làm vỡ build ở đâu và cách sửa.
- [ ] Tôi quyết định được khi nào KHÔNG cần `Allocator`/algebraic float.

---

## 🔗 Liên quan
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024 & Modern Rust Idioms]] ← trước
- [[Rust-Zero-To-Hero/Bai-47-Rust-Changelog-2026-Deep-Dive|Bài 47]] · [[Rust-Zero-To-Hero/Bai-48-Rust-1.97-Technology-Update|Bài 48]] · [[Rust-Zero-To-Hero/Bai-50-Tokio-1.52-Runtime-Update|Bài 50: Tokio]]
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: Zero-Cost & Performance]] — đo trước khi tối ưu
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: Unsafe & FFI]] — C-variadic, layout raw pointer
- [[Rust-Zero-To-Hero/Bai-23c-CI-MSRV-Fuzzing|Bài 23c: CI, MSRV, Fuzzing]] — cooldown + `cargo-deny`

## Nguồn
- [Rust 1.98.0](https://blog.rust-lang.org/2026/08/20/Rust-1.98.0/) · [Rust 1.99.0](https://blog.rust-lang.org/2026/10/01/Rust-1.99.0/) · [Rust 1.100.0](https://blog.rust-lang.org/2026/11/12/Rust-1.100.0/)
- [Edition Guide — never type fallback](https://doc.rust-lang.org/edition-guide/rust-2024/never-type-fallback.html)
- [Cargo changelog](https://doc.rust-lang.org/cargo/CHANGELOG.html) · [Cargo lints](https://doc.rust-lang.org/cargo/reference/lints.html)
- Nguồn thứ cấp (chưa xác minh): [Linuxiac — Rust 1.99](https://linuxiac.com/rust-1-99-released-with-c-variadic-functions-and-new-stable-apis/) · [Phoronix — Rust 1.100](https://phoronix.com/news/Rust-1.100-Released)
