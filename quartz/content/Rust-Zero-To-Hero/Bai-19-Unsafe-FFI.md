---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, unsafe, ffi, repr, raw-pointer, edition-2024, send-sync, unsafecell]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]", "[[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17]]", "[[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18]]"]
---

# Bài 19: Unsafe Rust & FFI — Khi Safe Không Đủ

> [!info] Phiên bản & kiểm chứng
> - **Biên dịch và chạy thật** (22/12/2026, `rustc 1.97.0`, **Edition 2024**): `extern`, `#[unsafe(no_mangle)]`, `static mut`, `repr(C/packed/transparent/u8)`, panic xuyên FFI, `from_raw_parts(null)`, `get_unchecked` ngoài biên; **dự án thật** `cc` + C (`build.rs`) gọi hai chiều: Rust → C (struct, chuỗi, callback/closure) và C → Rust (`cdylib` + `clang`); `MyVec` kiểm bằng **valgrind**.
> - **Chưa chạy:** `bindgen`/`cbindgen`, `cargo geiger` (chưa cài), **Miri** (component `miri` không có sẵn cho toolchain stable trong sandbox, không tải được) — các mục dùng chúng đánh dấu `[chưa chạy]`.

> [!abstract] Sau bài này bạn làm được
> 1. Giải thích 5 "siêu năng lực" của `unsafe` và **hợp đồng** (invariants) bạn phải giữ.
> 2. Viết FFI hai chiều đúng Edition 2024: `unsafe extern`, `#[unsafe(no_mangle)]`, `repr(C)`, `CString/CStr`, callback, sở hữu bộ nhớ qua biên giới.
> 3. Biết các cái bẫy "compile OK nhưng sai" (layout, panic xuyên FFI, `static mut`, packed, free sai allocator).
> 4. Viết safe wrapper có `SAFETY:` comment và biết dùng valgrind/Miri để bắt UB.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau **sai, lỗi thời hoặc không biên dịch** trên Rust 1.97 / Edition 2024:
> 1. **`extern "C" { … }` → `unsafe extern "C" { … }`** — Edition 2024: `error: extern blocks must be unsafe`. Thêm `safe fn` cho hàm C thật sự an toàn (§6.1).
> 2. **`#[no_mangle]` → `#[unsafe(no_mangle)]`** — Edition 2024: `error: unsafe attribute used without unsafe` (§6.2).
> 3. **"5 điều trong `unsafe`" thiếu bối cảnh hiện đại:** truy cập `static mut` bằng **tham chiếu** (`&COUNTER`) nay là **lỗi cứng** (`creating a shared reference to mutable static`) — dùng `&raw const` / `Atomic*` (§2.3). Trong `unsafe fn`, thao tác unsafe **vẫn cần khối `unsafe {}`** (lint `unsafe_op_in_unsafe_fn`, cảnh báo ở 2024) — ví dụ `dangerous_operation` ở bản cũ bị cảnh báo (§3).
> 4. **`get_first_unchecked` ở bản cũ là UNSOUND:** hàm **safe** gọi `get_unchecked(0)` mà chỉ "comment" rằng caller đảm bảo non-empty → với slice rỗng là **UB** (đo: debug panic, release `Illegal instruction`). Hàm safe phải tự kiểm tra, hoặc phải là `unsafe fn` (§8).
> 5. **`impl<T> Vec<T> { pub fn push … }` trong ví dụ SAFETY là minh hoạ trích từ std**, không viết được trong crate của bạn (`E0116`); thêm vào đó đoạn đó dùng `self.ptr/len/capacity` của `Vec` nội bộ (§8).
> 6. **Java analog "Safe Rust ≈ Java với SecurityManager" gây hiểu nhầm** (SecurityManager là sandbox quyền truy cập, đã bị loại bỏ dần trong JDK mới; không liên quan tới an toàn bộ nhớ). Tương đồng đúng hơn: safe Rust ≈ Java thông thường; `unsafe` ≈ `sun.misc.Unsafe`/Foreign Function & Memory API/JNI (§10).
> 7. **Ví dụ `build.rs` cũ thừa dòng `cargo:rustc-link-lib=static=mylib`** (`cc::Build::compile` đã tự phát chỉ thị link) và `libc` không cần cho ví dụ đó (§6.1).
> 8. **`MyVec` (bài tập 1) thiếu `Drop` sẽ rò rỉ bộ nhớ** — đo bằng valgrind: 384 + 20 byte *definitely lost* (§9.2).
> 9. Bổ sung: panic xuyên `extern "C"` ⇒ **abort** (`"C-unwind"` để cho phép), `from_raw_parts(null)` bị chặn ở compile time (const-detectable) hoặc panic ở debug, `repr(packed)` + tham chiếu = `E0793`, `UnsafeCell` ⇒ `!Sync` tự động.

> [!tip] Tại sao học Unsafe? (giữ từ bản cũ)
> Không phải để dùng nhiều — mà để hiểu **tại sao** safe Rust có những restrictions như vậy. Khi bạn biết điều gì xảy ra trong unsafe, toàn bộ borrow checker trở nên có lý. 95% code Rust production không cần unsafe. *(Con số 95%/90% trong bài là ước lượng kinh nghiệm, không phải số đo.)*

---

## 1. Bức tranh lớn: safe vs unsafe là một **hợp đồng**

```mermaid
flowchart LR
    S["Safe Rust<br/>compiler chứng minh:<br/>không UB, không data race"] -->|"gọi"| W["Safe wrapper<br/>(API công khai)"]
    W -->|"kiểm tra tiền điều kiện<br/>+ SAFETY comment"| U["unsafe { … }<br/>BẠN chứng minh"]
    U --> R["Raw pointer · FFI · static mut<br/>union · unsafe trait"]
    style U fill:#fdd,stroke:#c33
    style W fill:#ffd,stroke:#cc3
    style S fill:#dfd,stroke:#3a3
```

- **`unsafe` không tắt borrow checker.** Nó chỉ mở 5 khả năng mà compiler **không thể kiểm tra**; mọi quy tắc khác (ownership, borrowing, type) vẫn áp dụng.
- **Hợp đồng:** `unsafe fn` = "caller phải giữ điều kiện X"; `unsafe {}` = "tôi đã giữ điều kiện X"; `unsafe trait/impl` = "tôi bảo đảm invariant Y của trait".
- **Soundness:** một API **safe** KHÔNG ĐƯỢC cho phép gây UB dù dùng sai thế nào. Nếu có đường dùng safe gây UB ⇒ API đó **unsound** (lỗi của người viết `unsafe`, không phải người gọi).

Java: safe Rust ≈ Java thường (không lỗi bộ nhớ); `unsafe` ≈ `sun.misc.Unsafe`/Panama (FFM API)/JNI.

---

## 2. Safe vs Unsafe — Ranh Giới Rõ Ràng

```rust
// unsafe block: "Tôi biết tôi đang làm gì, compiler hãy tin tôi"
unsafe {
    // Ở đây bạn có thể:
    // 1. Dereference raw pointers
    // 2. Call unsafe functions/methods
    // 3. Access/modify mutable static variables
    // 4. Implement unsafe traits
    // 5. Access fields của union
}
// 5 điều này KHÔNG có trong safe Rust vì compiler không thể verify
```

### 2.1 Raw Pointers — `*const T` và `*mut T`

```rust
let x = 42i32;
let safe_ref: &i32 = &x;                      // safe reference — always valid
let raw_ptr: *const i32 = &x as *const i32;   // raw pointer — có thể null, dangling

let mut y = 100i32;
let ptr: *mut i32 = &mut y as *mut i32;       // TẠO raw pointer là safe

unsafe {
    println!("{}", *raw_ptr);    // đọc qua raw pointer
    *ptr = 200;                  // ghi qua raw pointer
    println!("{}", y);           // 200
}
```

Tính chất (giữ từ bản cũ): có thể null; có thể dangling; không borrow checking; không auto-drop. So với Java: reference Java = reference safe Rust; `void*` C = raw pointer; `jobject` JNI = raw pointer nhưng JVM quản lý.

**Cú pháp hiện đại (từ 1.82):** `&raw const x` / `&raw mut x` tạo raw pointer **không** qua tham chiếu trung gian (quan trọng với field của `packed` struct và `static mut`, §2.3, §6.4): `let p = &raw const y;`.

### 2.2 Precondition thật sự khi tạo slice từ raw pointer [chạy]

```rust
let p: *const u8 = std::ptr::null();
let s = unsafe { std::slice::from_raw_parts(p, 0) };
```
```text
error: calling this function with a null pointer is undefined behavior, even if the result of the function is unused
```
Compiler bắt được khi giá trị **là hằng đã biết**. Khi giá trị chỉ biết lúc chạy (đo với `black_box`):

| Chế độ | Kết quả |
|---|---|
| debug | `panicked: unsafe precondition(s) violated: slice::from_raw_parts requires the pointer to be aligned and non-null…` (exit 134) |
| `-O` release | **im lặng, `len=0`, exit 0** — vẫn là UB, chỉ là chưa "nổ" |

> [!warning] Quan trọng
> Thông báo đi kèm nói rõ: *"This Undefined Behavior check is optional, and cannot be relied on for safety."* Debug assertions giúp **bắt** lỗi, không **bảo đảm** an toàn. UB không có nghĩa là "crash" — nó có nghĩa là chương trình **không còn có nghĩa** (xem §8 để thấy nó "nổ" khác nhau theo cấp tối ưu).

### 2.3 `static mut` — bẫy tham chiếu (Edition 2024) [chạy]

```rust
static mut COUNTER: u32 = 0;
fn main() { unsafe { COUNTER += 1; let r = &COUNTER; println!("{}", r); } }
```
```text
error: creating a shared reference to mutable static
  = note: shared references to mutable statics are dangerous; it's undefined behavior if any mutable reference is created...
```
Sửa (ưu tiên từ trên xuống):
1. **Không dùng `static mut`:** `static COUNTER: AtomicU32` (Bài 22), hoặc `Mutex`/`OnceLock`/`LazyLock` (Bài 60).
2. Nếu bắt buộc: `unsafe { let p = &raw const COUNTER; println!("{}", *p); }` — không tạo tham chiếu.

---

## 3. Unsafe Functions

```rust
// Hàm unsafe: caller phải đảm bảo preconditions
unsafe fn dangerous_operation(ptr: *mut i32, len: usize) {
    for i in 0..len {
        *ptr.add(i) = i as i32;
    }
}
```

> [!bug] Đính chính (Edition 2024) [chạy]
> `rustc --edition 2024` cảnh báo **2 lần** `warning[E0133]: dereference of raw pointer is unsafe and requires unsafe block` và `call to unsafe function … add is unsafe and requires unsafe block` (lint `unsafe_op_in_unsafe_fn`, warn mặc định ở 2024). Lý do: `unsafe fn` đánh dấu **hợp đồng của caller**; còn **từng thao tác unsafe** bên trong nên có khối `unsafe {}` + `SAFETY:` riêng.
> ```rust
> unsafe fn dangerous_operation(ptr: *mut i32, len: usize) {
>     for i in 0..len {
>         // SAFETY: caller bảo đảm ptr..ptr+len là vùng ghi hợp lệ, căn chỉnh đúng (hợp đồng của hàm).
>         unsafe { *ptr.add(i) = i as i32; }
>     }
> }
> ```
> (Chạy: `[0,1,2,3]`.)

```rust
// Safe wrapper — pattern chuẩn:
fn safe_wrapper(slice: &mut [i32]) {
    if slice.is_empty() { return; }                // validate tiền điều kiện trong safe code
    unsafe { dangerous_operation(slice.as_mut_ptr(), slice.len()); }
}

// Ví dụ từ std: slice::from_raw_parts
pub unsafe fn from_raw_parts<'a, T>(ptr: *const T, len: usize) -> &'a [T] {
    // Caller phải đảm bảo:
    // 1. ptr valid và non-null          2. ptr aligned cho T
    // 3. ptr..ptr+len là valid memory   4. Memory không bị mutate trong lifetime 'a
    // (và len * size_of::<T>() <= isize::MAX)
}

// Safe pattern — dùng std safe APIs
let v = vec![1, 2, 3, 4, 5];
let slice: &[i32] = &v[1..4];                                       // safe — bounds checked
let slice = unsafe { std::slice::from_raw_parts(v.as_ptr().add(1), 3) };   // unsafe — tự verify bounds
```

---

## 4. Unsafe Traits

```rust
// unsafe trait: implementation phải maintain invariants mà compiler không thể verify
// Send: safe to transfer ownership across threads
// Sync: safe to share reference across threads
// Compiler auto-derives Send/Sync cho most types; raw pointer *mut T không auto-derive → conservative

struct MyBuffer { ptr: *mut u8, len: usize }

unsafe impl Send for MyBuffer {}   // bạn đảm bảo thread safety
unsafe impl Sync for MyBuffer {}
```

Java analog: `@ThreadSafe` = tài liệu; `unsafe impl Send` = **tài liệu compiler theo dõi** — implement sai ⇒ data race/UB, nhưng Rust ghi nhận bạn đã opt-in tường minh.

> [!warning] Đừng `unsafe impl Sync` chỉ để làm lỗi biến mất
> `Send/Sync` là lời khẳng định về **toàn bộ** cách kiểu được dùng. Chỉ viết khi bạn chứng minh được (ví dụ: `ptr` sở hữu duy nhất vùng nhớ và mọi truy cập đồng bộ qua khoá). Ngược lại, đừng viết ⇒ compiler chặn đúng chỗ (Bài 8, Bài 22).

---

## 5. Interior Mutability — Unsafe Underneath

```rust
// Cell<T>, RefCell<T>, Mutex<T> đều dùng unsafe bên trong, nhưng expose safe API
use std::cell::UnsafeCell;

struct MyCell<T> { value: UnsafeCell<T> }

impl<T: Copy> MyCell<T> {
    pub fn new(val: T) -> Self { MyCell { value: UnsafeCell::new(val) } }
    pub fn get(&self) -> T {
        // SAFETY: MyCell<T> is not Sync, so only one thread accesses this
        unsafe { *self.value.get() }
    }
    pub fn set(&self, val: T) {
        // SAFETY: same as above + T: Copy, no drop needed
        unsafe { *self.value.get() = val; }
    }
}
```

**Vì sao câu "MyCell is not Sync" trong SAFETY comment là đúng — do compiler bảo đảm** [chạy]:

```rust
fn is_sync<T: Sync>() {}
is_sync::<MyCell<i32>>();
```
```text
error[E0277]: `UnsafeCell<i32>` cannot be shared between threads safely
```
`UnsafeCell<T>` luôn `!Sync` ⇒ `MyCell<T>` tự động `!Sync` ⇒ lời khẳng định trong SAFETY comment **được compiler cưỡng chế**. Đây là mẫu mực: *SAFETY comment viện dẫn một bất biến mà hệ kiểu bảo đảm*. `UnsafeCell` cũng là thứ duy nhất cho phép mutation qua `&T` hợp lệ — tránh nó thì compiler có quyền giả định `&T` bất biến (tối ưu `noalias`).

---

## 6. FFI — Gọi C từ Rust và Ngược Lại

### 6.1 Gọi C từ Rust (Edition 2024)

```rust
// ❌ Edition 2021 viết được; Edition 2024: "error: extern blocks must be unsafe"
extern "C" { fn strlen(s: *const std::os::raw::c_char) -> usize; }

// ✅ Edition 2024
unsafe extern "C" {
    fn strlen(s: *const std::ffi::c_char) -> usize;   // mặc định: gọi phải trong unsafe
    pub safe fn abs(x: std::ffi::c_int) -> c_int;     // tự khẳng định "an toàn": gọi KHÔNG cần unsafe
}
```

`safe fn` là **lời bảo đảm của bạn** rằng hàm C đó không có tiền điều kiện nào ngoài hệ kiểu (như `abs(int)`); dùng bừa cho hàm nhận con trỏ là tự gây unsound.

```rust
fn main() {
    // Edition 2021+ có C-string literal: c"..." (không cần CString::new().unwrap())
    let len = unsafe { strlen(c"hello world".as_ptr()) };
    println!("Length: {}", len); // 11 (đã chạy)
}
```
(Bản cũ dùng `CString::new("hello world").unwrap()` — vẫn đúng khi chuỗi là **động**; xem §6.3.)

**Dự án thật** [chạy: cc + C + Rust, edition 2024]:

```toml
# Cargo.toml
[dependencies]
libc = "0.2"                # chỉ cần nếu bạn dùng kiểu/hàm libc
[build-dependencies]
cc = "1"
```
```rust
// build.rs — compile và link C code
fn main() {
    cc::Build::new().file("src/mylib.c").compile("mylib");   // ★ tự phát cargo:rustc-link-lib=static=mylib
    println!("cargo:rerun-if-changed=src/mylib.c");           // chỉ build lại khi file C đổi
}
```
> [!bug] Đính chính: bản cũ có thêm `println!("cargo:rustc-link-lib=static=mylib")` — **thừa**; `compile()` đã phát chỉ thị link. `libc` cũng không cần cho đoạn `build.rs`. Chạy được không cần cả hai.

### 6.2 Export Rust cho C

```rust
// Edition 2024: #[unsafe(no_mangle)] (lỗi nếu viết #[no_mangle]: "unsafe attribute used without unsafe")
#[unsafe(no_mangle)]
pub extern "C" fn add_numbers(a: i32, b: i32) -> i32 { a + b }

// Header file cho C:  extern int32_t add_numbers(int32_t a, int32_t b);
// Cargo.toml:  [lib] crate-type = ["cdylib"]   # tạo .so/.dll
```
**Đã chạy hai chiều:** `crate-type = ["rlib","cdylib"]` → `libffi_demo.so`; `nm -D` thấy `T add_numbers`; chương trình C `clang t.c -Ltarget/debug -lffi_demo` in `C gọi Rust: 42`.
Lưu ý: dùng `staticlib` để nhúng vào binary C tĩnh; `cdylib` để làm thư viện động.

### 6.3 Chuỗi qua biên giới FFI & quyền sở hữu bộ nhớ [chạy]

C dùng chuỗi kết thúc bằng `\0`; Rust `str` thì không. Dùng `CString` (Rust → C) và `CStr` (C → Rust):

```rust
use std::ffi::{CString, CStr, c_char};
pub fn greet(name: &str) -> Result<String, std::ffi::NulError> {
    let c = CString::new(name)?;                         // Err nếu name chứa '\0'
    unsafe {
        let p = make_greeting(c.as_ptr());               // C malloc cấp phát
        let s = CStr::from_ptr(p).to_string_lossy().into_owned();   // sao chép sang String của Rust
        free_greeting(p);                                // ★ trả lại cho C free — KHÔNG dùng Rust drop/free
        Ok(s)
    }
}
```
Kết quả: `greet("Bach")` = `Ok("xin chao Bach")`; `greet("a\0b")` = `Err("nul byte found in provided data at position: 1")`.

> [!bug] Quy tắc vàng về sở hữu
> **Ai cấp phát thì bên đó giải phóng.** Con trỏ do C `malloc` ⇒ gọi hàm `free` của C (hoặc hàm `free_xxx` do lib cung cấp); con trỏ do Rust cấp (`CString::into_raw`) ⇒ phải trả về Rust bằng `CString::from_raw`. Trộn allocator ⇒ UB (heap corruption). `c.as_ptr()` chỉ hợp lệ **trong lúc `c` còn sống** — `CString::new(..).unwrap().as_ptr()` rồi bỏ `CString` đi là *dangling pointer* kinh điển.

### 6.4 Callback & closure qua FFI [chạy]

C chỉ nhận con trỏ hàm + `void* user_data`. Mẫu **trampoline**:

```rust
unsafe extern "C" { fn for_each(n: c_int, cb: extern "C" fn(c_int, *mut c_void) -> c_int, ud: *mut c_void) -> c_int; }

extern "C" fn trampoline<F: FnMut(i32) -> i32>(i: c_int, ud: *mut c_void) -> c_int {
    // SAFETY: ud là &mut F do for_each_closure truyền, sống suốt lời gọi C.
    let f = unsafe { &mut *(ud as *mut F) };
    f(i)
}
pub fn for_each_closure<F: FnMut(i32) -> i32>(n: i32, mut f: F) -> i32 {
    unsafe { for_each(n, trampoline::<F>, &mut f as *mut F as *mut c_void) }
}
// for_each_closure(5, |i| { seen.push(i); i*10 })  → total=100, seen=[0,1,2,3,4]
```
Điều kiện: C **không giữ** `ud` sau khi `for_each` trả về (nếu giữ ⇒ phải `Box::into_raw` và có hàm huỷ).

### 6.5 Panic xuyên biên giới FFI [chạy]

```rust
extern "C" fn boom() { panic!("panic xuyên FFI"); }
fn main() { boom(); }
```
```text
thread 'main' panicked at a9.rs:1:24: panic xuyên FFI
thread 'main' panicked at …/core/src/panicking.rs: panic in a function that cannot unwind
→ Aborted, exit 134
```
`extern "C"` **không cho unwind** ra ngoài ⇒ Rust **abort** (an toàn hơn UB). Nếu thật sự cần unwind qua FFI (C++ ↔ Rust), dùng `extern "C-unwind"` (đã chạy: `catch_unwind` bắt được). Quy tắc: **bắt panic ở biên** (`std::panic::catch_unwind`) và trả mã lỗi cho C.

### 6.6 bindgen / cbindgen [chưa chạy]

```bash
cargo install bindgen-cli
bindgen mylib.h -o src/bindings.rs        # từ C header → Rust bindings
# Hoặc trong build.rs:
#   bindgen::Builder::default().header("mylib.h").generate().unwrap().write_to_file("src/bindings.rs").unwrap();
```
`cbindgen` làm chiều ngược lại (Rust → C header). *Chưa cài/chạy ở bài này; tôi chỉ chạy FFI viết tay.* Khuyến nghị: bindings **sinh tự động** + một lớp **safe wrapper viết tay** (§6.3), đừng để phần còn lại của code gọi trực tiếp `bindings::*`.

### 6.7 `#[repr(C)]` — Struct Layout Ổn Định Qua Biên Giới FFI

`extern "C"` lo phần **hàm**. Khi truyền **struct**, Rust mặc định KHÔNG cam kết thứ tự field — compiler tự do reorder để tối ưu padding (Bài 17 §2). C thì thứ tự field = thứ tự bộ nhớ.

```rust
#[repr(C)]
struct Point { x: f64, y: f64 }   // tương ứng C: struct Point { double x; double y; };
```

**Đo thật** — cùng 3 field, `repr(C)` vs mặc định [chạy]:

```rust
#[repr(C)] struct SensorC { id: u32, value: f64, valid: bool }
struct SensorR { id: u32, value: f64, valid: bool }
```
| | size | align | offset `id` | `value` | `valid` |
|---|---|---|---|---|---|
| `repr(C)` | **24** | 8 | 0 | 8 | 16 |
| `repr(Rust)` | **16** | 8 | 8 | 0 | 12 |

Rust đã **đảo thứ tự** (`value` lên đầu) để tiết kiệm 8 byte; phía C đọc theo thứ tự khai báo ⇒ lệch hoàn toàn. Xác nhận với C thật: `size_of::<SensorReading>() == sensor_size()` (C trả `sizeof` = **24**) và `sensor_scaled(&r)` = 42 (value 21.0 × 2) — chỉ đúng nhờ `repr(C)`.

Bỏ `repr(C)` mà vẫn truyền qua `extern "C"`: *compiler cảnh báo* [chạy]:
```text
warning: `extern` fn uses type `Point`, which is not FFI-safe
  = help: consider adding a `#[repr(C)]` or `#[repr(transparent)]` attribute to this struct
```
(đừng bỏ qua cảnh báo `improper_ctypes*`).

**Các biến thể `repr` khác** [chạy]:

```rust
#[repr(transparent)] struct UserId(u64);                  // size 8 == u64 ; layout GIỐNG HỆT field (cam kết)
#[repr(u8)] enum E { A = 1, B = 2 }                       // size 1 ; Option<E> cũng 1 byte (niche)
#[repr(C, packed)] struct Pk { a: u8, b: u32 }            // size 5, align 1
```
> [!bug] `packed` + tham chiếu = lỗi
> `let r = &p.b;` ⇒ `error[E0793]: reference to field of packed struct is unaligned`. Đọc field: **copy** (`let b = p.b;`) hoặc `(&raw const p.b).read_unaligned()` (đã chạy: `aabbccdd`). Dùng `packed` **chỉ** để khớp định dạng nhị phân ngoài (giao thức mạng, file format).

**Quy tắc:** mọi struct/enum đi qua `extern "C"` — theo giá trị hay con trỏ — cần `#[repr(C)]` (hoặc `repr(transparent)` cho newtype, `repr(u8/i32…)` cho enum không có dữ liệu). Thiếu nó là lỗi FFI ngầm phổ biến nhất: compile và chạy được, nhưng đọc sai field. **Enum có dữ liệu** (`enum E { A(i32), B }`) cần `repr(C, u8)` hoặc tương đương — *chưa thử ở bài này*; còn `bool` Rust phải là 0/1 (giá trị khác ⇒ UB) nên đừng nhận `bool` từ C không tin cậy.

---

## 7. Khi Nào Dùng Unsafe — Decision Tree

```
Bạn cần unsafe khi:
│
├─ FFI với C library?
│   → unsafe extern "C" block, CString/CStr cho strings, repr(C) cho struct
│
├─ Performance critical: tránh bounds check trong hot loop?
│   → get_unchecked() với proof bounds đã verified
│   → Nhưng: profile trước; bounds check thường rẻ và đôi khi bị tối ưu bỏ (Bài 17)
│
├─ Implement data structure yêu cầu aliasing?
│   → LinkedList, intrusive collections, arena allocators
│
├─ Implement interior mutability primitive?
│   → UnsafeCell<T> — building block
│
└─ Gần như mọi trường hợp khác?
    → Dùng safe Rust. Bạn đang overthink.
```
Rust philosophy: unsafe là escape hatch, không phải shortcut. Trước khi viết unsafe: có crate đã audit chưa (`bytemuck`, `zerocopy`, `memchr`…)? *(chỉ nêu tên, chưa thử trong bài.)*

---

## 8. SAFETY Comments — Convention Bắt Buộc (và khi comment KHÔNG đủ)

```rust
// Mọi unsafe block/function cần SAFETY comment: giải thích invariants bạn đang uphold
```

> [!bug] Đính chính: ví dụ cũ UNSOUND [chạy]
> ```rust
> fn get_first_unchecked(slice: &[i32]) -> i32 {
>     // SAFETY: caller guarantees slice is non-empty.   ← "caller guarantees" nhưng hàm này là SAFE!
>     unsafe { *slice.get_unchecked(0) }
> }
> ```
> Hàm **safe** thì không có "caller guarantees": ai cũng gọi được với `&[]`. Đo với slice rỗng:
> - debug: `panicked: unsafe precondition(s) violated: slice::get_unchecked requires that the index is within the slice`
> - **release (`-O`): `Illegal instruction` (exit 132)** — compiler tận dụng UB để sinh `ud2`.
>
> **Hai cách sửa đúng:**
> ```rust
> fn first(slice: &[i32]) -> Option<i32> { slice.first().copied() }     // ✅ không cần unsafe
> /// # Safety: `slice` phải khác rỗng.
> unsafe fn get_first_unchecked(slice: &[i32]) -> i32 {                 // ✅ chuyển hợp đồng cho caller
>     // SAFETY: caller đảm bảo slice.len() > 0 (hợp đồng của hàm).
>     unsafe { *slice.get_unchecked(0) }
> }
> ```
> Quy tắc: *comment SAFETY phải chứng minh được bằng thứ **có trong phạm vi hàm** (kiểm tra ngay trên, kiểu, hoặc hợp đồng `unsafe fn`)*, không phải hy vọng.

**Mẫu đúng** (trích từ cách `Vec::push` hoạt động — minh hoạ nội bộ std, **không viết được trong crate của bạn**: `impl<T> Vec<T> { … }` ⇒ `error[E0116]: cannot define inherent impl for a type outside of the crate` [chạy]):

```rust
// SAFETY: vừa đảm bảo len < capacity nên ghi này nằm trong vùng đã cấp phát.
unsafe { std::ptr::write(self.ptr.add(self.len), val); }
self.len += 1;
```
Bạn tự làm phiên bản này ở bài tập 1 (`MyVec`). Dùng lint để cưỡng chế thói quen: `#![warn(clippy::undocumented_unsafe_blocks)]` và `#![deny(unsafe_op_in_unsafe_fn)]` *(clippy lint — chưa chạy ở bài này)*.

---

## 9. Tools: Audit & Phát hiện Unsafe/UB

### 9.1 cargo-geiger, Miri [chưa chạy]

```bash
cargo install cargo-geiger && cargo geiger     # đếm unsafe trong project + dependencies
rustup component add miri && cargo miri test    # interpreter bắt UB: use-after-free, alignment, data race, OOB…
```
Sandbox của bài này **không** có Miri (component không có cho toolchain stable) nên tôi **không** đo output của chúng. Miri chạy chậm (hàng chục lần) và không chạy được FFI thật (không gọi được C) — hợp để test phần Rust thuần của `unsafe`.

### 9.2 valgrind — đo được ngay [chạy]

`MyVec<String>` tự cài (alloc/realloc/write, **không có `Drop`**), push 10 phần tử:

| Phiên bản | valgrind `--leak-check=full` |
|---|---|
| Thiếu `Drop` | `definitely lost: 384 bytes in 1 blocks`, `indirectly lost: 20 bytes in 10 blocks` (rò: buffer + 10 `String`) |
| Có `Drop` (`drop_in_place` từng phần tử + `dealloc`) | `definitely lost: 0 bytes`, `ERROR SUMMARY: 0 errors` |

```rust
impl<T> Drop for MyVec<T> {
    fn drop(&mut self) {
        // SAFETY: các phần tử [0,len) đã khởi tạo; ptr cấp bởi alloc với layout cap.
        unsafe {
            for i in 0..self.len { std::ptr::drop_in_place(self.ptr.add(i)); }
            if self.cap != 0 { dealloc(self.ptr as *mut u8, Layout::array::<T>(self.cap).unwrap()); }
        }
    }
}
```
Bài học: *rò rỉ không phải UB* (safe Rust vẫn cho phép `mem::forget`), nhưng thiếu `Drop` là bug hiển nhiên; valgrind bắt được cả double free, use-after-free, đọc chưa khởi tạo của phần mã chạy qua. (Ví dụ `MyVec` này chưa xử lý ZST, `Layout` tràn, panic khi `realloc` lỗi — xem §12 bài tập.)

---

## 10. Unsafe vs Java JNI / Panama

| | Java JNI | Java FFM API (Panama) | Rust Unsafe |
|---|---|---|---|
| Trigger | Qua biên giới JVM | Qua `Linker`/`MemorySegment` | khối/hàm `unsafe` |
| Memory model | JVM + native | segment có vòng đời/arena | ownership + raw |
| Phát hiện lỗi | runtime (segfault, OOME) | kiểm tra biên segment ở runtime | **Miri**, valgrind, ASAN `[chưa chạy ASAN]` |
| Tài liệu hợp đồng | `@Native`, comment | `Arena` (API) | comment `SAFETY:` + `unsafe fn` |
| Tần suất | mỗi lời gọi JNI | mỗi lời gọi native | có thể ở bất kỳ đâu |
| Rủi ro | cao — JVM crash | thấp hơn JNI | cao nhưng **khoanh vùng trong khối** |
| Tooling | `javac -h`, jextract | `jextract` | bindgen, cbindgen |

*(Cột Panama là so sánh khái niệm; không đo ở bài này.)*

---

## 11. ⚠️ Lỗi thường gặp (compiler error / hành vi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `error: extern blocks must be unsafe` | Edition 2024 | `unsafe extern "C" { … }` |
| 2 | `error: unsafe attribute used without unsafe` | `#[no_mangle]` ở 2024 | `#[unsafe(no_mangle)]` |
| 3 | `warning E0133` trong `unsafe fn` | `unsafe_op_in_unsafe_fn` | khối `unsafe {}` + SAFETY bên trong |
| 4 | `creating a shared reference to mutable static` | `&STATIC_MUT` | `Atomic*`/`Mutex`, hoặc `&raw const` |
| 5 | `warning: extern fn uses type X, which is not FFI-safe` | thiếu `repr(C)` | `#[repr(C)]` / `repr(transparent)` |
| 6 | `E0793 reference to field of packed struct is unaligned` | `&p.field` trên `packed` | copy field / `&raw const` + `read_unaligned` |
| 7 | `E0277 UnsafeCell<_> cannot be shared…` | `UnsafeCell` ⇒ `!Sync` | dùng `Mutex`/`Atomic*`, hoặc `unsafe impl Sync` có chứng minh |
| 8 | `E0116 cannot define inherent impl for … outside crate` | `impl<T> Vec<T>` | newtype / trait mở rộng |
| 9 | abort `panic in a function that cannot unwind` | panic ra `extern "C"` | `catch_unwind` ở biên / `extern "C-unwind"` |
| 10 | `NulError` | chuỗi có `\0` | xử lý `Result` từ `CString::new` |
| 11 | crash ngẫu nhiên sau khi gọi C | `CString` đã drop, hoặc free sai allocator | giữ `CString` sống; ai cấp phát thì bên đó free |
| 12 | đọc sai field ở phía C | thiếu/khác `repr(C)` | `repr(C)` + test `size_of`/`offset_of!` so với `sizeof` của C |
| 13 | release `Illegal instruction` / kết quả lạ, debug "ổn" | UB (vd. `get_unchecked` ngoài biên) | bỏ unchecked / kiểm tra / `unsafe fn` |
| 14 | `from_raw_parts` null: debug panic, release im lặng | precondition bị vi phạm | không bao giờ truyền null/misaligned |

---

## 12. Hiệu năng

- `unsafe` **không tự nhanh hơn**. `get_unchecked` chỉ bỏ bounds check; chi phí check thường nhỏ và nhiều vòng lặp (`for x in &v`, iterator — Bài 17 §6) đã không cần check. *Không có số đo trong bài này; hãy `criterion`/`divan` (Bài 17) trước khi đánh đổi an toàn.*
- Chi phí FFI: gọi C qua `extern "C"` là một lời gọi hàm thường, không có marshaling như JNI; nhưng **chuyển đổi chuỗi** (`CString` cấp phát + sao chép) và rào cản tối ưu inlining qua biên giới là chi phí thật *(chưa đo)*.
- `repr(C)`/`packed` có thể làm struct **lớn hơn** (24 vs 16 byte ở ví dụ) hoặc truy cập **chậm hơn/misaligned** ⇒ dùng đúng chỗ.

## 13. Modern Rust note

- Edition 2024: `unsafe extern`, `#[unsafe(no_mangle/export_name/link_section)]`, `unsafe_op_in_unsafe_fn` (warn), `static mut` refs bị deny — xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].
- `&raw const/mut` (1.82), `c"…"` literal (1.77), `offset_of!` (1.77), `safe fn` trong `unsafe extern` (1.82) — tất cả đã dùng ở trên trên 1.97.
- Ưu tiên `NonNull<T>`, `MaybeUninit<T>`, `ptr::addr_of!`→`&raw` thay con trỏ trần/`mem::uninitialized` (đã loại). *`NonNull`, `MaybeUninit` chưa chạy trong bài.*

---

## 14. Bài tập

### Mức 1 — Nhớ
1. Kể 5 khả năng mở khoá bởi `unsafe`. `unsafe` có tắt borrow checker không?
2. Edition 2024 đổi cú pháp `extern` và `no_mangle` thế nào?
3. `repr(C)`, `repr(transparent)`, `repr(packed)` dùng khi nào?
4. "Ai cấp phát thì bên đó giải phóng" nghĩa là gì với `CString::into_raw` và `malloc`?

### Mức 2 — Hiểu
5. Vì sao `get_first_unchecked(&[i32]) -> i32` (safe) là **unsound** dù có comment SAFETY? Hai cách sửa?
6. Vì sao struct 3 field có `repr(Rust)` = 16 byte nhưng `repr(C)` = 24 byte? Phía C đọc `repr(Rust)` sẽ sai thế nào?
7. Vì sao `MyCell<T>` an toàn dù dùng `UnsafeCell`? Điều gì buộc "not Sync" đúng?
8. Vì sao panic xuyên `extern "C"` abort thay vì unwind, và khi nào dùng `"C-unwind"`?

### Mức 3 — Áp dụng (PDMS)
9. Implement `MyVec<T>` đơn giản bằng raw pointer: `new()`, `push()`, `get()`, `len()`, `Drop`; SAFETY comment cho **mỗi** khối unsafe. Chạy valgrind chứng minh 0 leak; thêm `realloc` đúng; xử lý `T` là ZST (gợi ý: `cap = usize::MAX`, không cấp phát).
10. Viết C lib nhỏ (`math_ext.c`: `double hypot3(double,double,double)`), build bằng `cc` trong `build.rs`, bọc bằng safe wrapper; có test `size_of`/`offset_of!` đối chiếu `sizeof/offsetof` từ C cho một struct `repr(C)`.
11. (PDMS) Thiết kế **FFI biên** cho một thư viện C đọc file `.tif` quét hồ sơ: hàm C trả buffer `malloc`; bạn bọc bằng `struct ScanImage { ptr: NonNull<u8>, len: usize }` có `Drop` gọi `free_image`; chứng minh không leak/double-free (valgrind) và `ScanImage: !Sync` hoặc `Send` có lý do (viết SAFETY).
12. Xuất hàm Rust `validate_doc_code(const char*) -> int` qua `cdylib`, bắt panic bằng `catch_unwind`, gọi từ chương trình C (`clang`); chứng minh panic trong hàm trả `-1` thay vì abort.
13. `[cần Miri]` Chạy `cargo miri test` trên `MyVec`; cố tình sửa sai (`ptr.add(len+1).write`) rồi xem Miri báo gì. *(Cần máy có Miri; sandbox bài này không có.)*

<details>
<summary>💡 Gợi ý</summary>

- (1) deref raw pointer, gọi unsafe fn, truy cập/sửa `static mut`, `unsafe impl` trait, truy cập field `union`. **Không** tắt borrow checker.
- (5) hàm safe không được dựa vào "caller đảm bảo"; sửa: `first()` trả `Option` hoặc `unsafe fn` + `# Safety`.
- (6) Rust reorder: `value` (8B) lên đầu rồi `id`(4)+`valid`(1) ⇒ 16B; C: `id`(0..4) pad(4..8) `value`(8..16) `valid`(16) pad ⇒ 24B.
- (7) `UnsafeCell` ⇒ `!Sync` tự động ⇒ không có truy cập đồng thời; comment dựa vào bất biến này.
- (9) ZST: `Layout::array::<T>(n)` có size 0 ⇒ **không được** gọi `alloc`; `NonNull::dangling()`.
- (11) `NonNull<u8>` + `Drop` gọi hàm free của **C**, không `Box::from_raw`.
- (12) `std::panic::catch_unwind(|| …).unwrap_or(-1)`; bọc closure bằng `AssertUnwindSafe` nếu cần.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi dùng `unsafe extern`, `#[unsafe(no_mangle)]` và có `unsafe {}` + `SAFETY:` cho từng thao tác trong `unsafe fn`.
- [ ] Mọi struct qua FFI có `repr(C)`/`transparent` và có test `size_of`/`offset_of!` đối chiếu phía C.
- [ ] Không hàm **safe** nào dựa vào "caller phải đảm bảo".
- [ ] Mỗi buffer qua FFI có chủ sở hữu rõ ràng và được free bởi đúng allocator.
- [ ] Panic không thoát ra ngoài `extern "C"` (đã `catch_unwind`).
- [ ] Không có `&STATIC_MUT`; đã cân nhắc `Atomic*`/`Mutex`/`LazyLock` thay thế.
- [ ] Tôi chạy valgrind (hoặc Miri nếu có) trên code unsafe của mình.

---

## Nguồn
- The Rustonomicon (unsafe, FFI, `repr`): https://doc.rust-lang.org/nomicon/
- Rust Reference — `unsafe`, type layout: https://doc.rust-lang.org/reference/
- Edition Guide 2024 — unsafe extern, unsafe attributes, `static mut` refs: https://doc.rust-lang.org/edition-guide/rust-2024/

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: Arc/Mutex — safe wrappers của unsafe]]
- [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18: Send/Sync, PhantomData, typestate]]
- [[Rust-Zero-To-Hero/Bai-17-Zero-Cost-Performance|Bài 17: layout/padding, đo hiệu năng]]
- [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency|Bài 22: Atomic thay `static mut`]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]
- [[Rust-Zero-To-Hero/Bai-20-Macro-System|Bài 20: Macro System]] → tiếp theo
