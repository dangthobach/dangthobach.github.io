---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, performance, zero-cost, simd, benchmark, allocation, criterion]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-7-Closures-Iterators|Bài 7]]", "[[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c]]", "[[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16]]"]
---

# Bài 17: Zero-cost Abstractions & Performance Optimization

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024, CPU Intel Xeon 2,3 GHz có AVX2/AVX-512, `criterion 0.8.2`, `valgrind` callgrind): kích thước/offset struct, đếm cấp phát bằng allocator tự viết, thời gian cấp phát, phân tích **assembly** (`--emit asm`), benchmark `criterion` baseline vs `target-cpu=native`, đếm lệnh bằng callgrind, `Vec::contains` vs `HashSet`, kích thước future.
> - **Chưa chạy được:** `cargo flamegraph` (sandbox không có `perf`), PGO/BOLT, `divan`, đo trên máy khác kiến trúc (ARM).
> - Mọi con số thời gian chỉ đúng với **máy đo này**; dùng chúng để so **tỉ lệ**, không phải giá trị tuyệt đối.

> [!abstract] Sau bài này bạn làm được
> 1. Giải thích zero-cost bằng **bằng chứng** (assembly, số lệnh), không bằng niềm tin.
> 2. Biết khi nào thứ bạn tin là "đã được tối ưu" thực ra **không** (f32 `.sum()`, padding, chi phí cấp phát).
> 3. Đếm cấp phát và quyết định `clone/borrow/Cow/with_capacity` dựa trên số đo.
> 4. Viết benchmark đúng (`std::hint::black_box`, `criterion`) và chọn `target-cpu` có ý thức.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau **sai hoặc phóng đại** và đã sửa theo số đo:
> 1. **Struct padding (§2.3): `BadLayout { u8, u64, u8 }` KHÔNG phải 24 byte** với `repr(Rust)` mặc định — cả hai cách sắp field đều là **16 byte** vì compiler tự sắp lại field. Chỉ `#[repr(C)]` mới cho 24 byte (đo).
> 2. **"Heap chậm hơn stack 500–1000×, malloc = system call + TLB miss" (§2) sai về cơ chế lẫn độ lớn:** `malloc` thông thường chạy ở user space; đo: heap `Box` alloc+free ≈10,5 ns so với ≈2,0 ns khi dùng mảng trên stack (≈5×, và vẫn gồm overhead `black_box`).
> 3. **`f32 .iter().sum()` KHÔNG được vector hoá** (§7): đo bằng assembly — chỉ có lệnh scalar `addss`, kể cả với `target-cpu=native`. Bản cũ nói "AVX2 xử lý 8 f32 cùng lúc → 8× throughput". Với số nguyên thì đúng; với float phải **tự chia lane** (nhanh hơn ≈8× trong đo này).
> 4. **"Cùng assembly" (§1) quá tuyệt đối:** iterator và vòng lặp tay cho cấu trúc vector hoá tương đương, nhưng không giống từng byte (64 vs 68 lệnh); số lệnh *thực thi* gần như bằng nhau (callgrind: 3.377.500 vs 3.377.900).
> 5. **`with_capacity(28 + …)` (§4): hằng số 28 sai** (tiền tố chỉ 24 byte) — và với `format!` thì chênh lệch số cấp phát là **0** (cả hai chỉ 1 cấp phát).
> 6. **"Tokio task ~8 KB" (§10) sai:** kích thước task = kích thước **future** (đo: 3 byte tới 4.099 byte tùy trạng thái giữ qua `.await`).
> 7. **`criterion::black_box`** đã bị thay bởi `std::hint::black_box` (ổn định từ Rust 1.66); API `criterion 0.5` trong bản cũ nay là **0.8.2**.
> 8. **`panic = "abort"` trong checklist release** là bẫy (Bài 16 §2.3: một panic giết cả process). `lto`, `strip` giữ nguyên nhưng con số "~50 %" thay bằng số đo của Bài 16 (≈32 %).
> 9. Bổ sung: `target-cpu=native` ảnh hưởng **lớn tới int nhưng không tới float scalar** (4,4× cho `even_squares`), rủi ro `SIGILL` khi build ≠ chạy; đo lệnh bằng callgrind; bảng Java/Rust bị gỡ các số chưa kiểm chứng.

> [!tip] Tư duy chuyển đổi (giữ từ bản cũ)
> Java: bạn viết code đẹp rồi JIT tối ưu lúc chạy. Rust: tối ưu **lúc biên dịch** — bạn phải biết compiler làm gì để tận dụng. Không có GC pause, không có JIT warm-up — nhưng bạn phải tường minh hơn về cấp phát. **Nhưng cũng đừng tin mù quáng: hãy đo.**

---

## 1. Zero-cost Abstraction là gì

**Định nghĩa:** "What you don't use, you don't pay for. What you do use, you couldn't hand-code any better." — Stroustrup

```
Java Stream<Integer>:
  → boxing Integer (đối tượng trên heap), gọi lambda qua giao diện,
    đối tượng trung gian; JIT có thể tối ưu nhưng không đảm bảo

Rust Iterator<Item = i32>:
  → monomorphized lúc biên dịch — không virtual dispatch
  → i32 là 4 byte (không boxing)
  → compiler thường inline cả pipeline thành MỘT vòng lặp
```

```rust
fn sum_even_squares(v: &[i32]) -> i32 {
    v.iter().filter(|&&x| x % 2 == 0).map(|&x| x * x).sum()
}
fn sum_even_squares_manual(v: &[i32]) -> i32 {
    let mut sum = 0;
    for &x in v { if x % 2 == 0 { sum += x * x; } }
    sum
}
```

### 1.1 Bằng chứng, không phải niềm tin [chạy]

(Dùng `wrapping_*` để cả hai hàm cùng ngữ nghĩa; xem bẫy tràn số ở §5.)

| Phép đo | `iterator` | vòng lặp tay |
|---|---|---|
| **Số lệnh assembly** của hàm (`--emit asm`, baseline x86-64) | 64 | 68 |
| Lệnh thực thi (callgrind, 100 lần × 10.000 phần tử) | **3.377.500** | **3.377.900** |
| Thời gian criterion (10.000 phần tử, baseline) | 2,233 µs | 2,257 µs |
| `v.iter().sum::<i32>()` vs `for` | 419 ns | 431 ns |

⇒ Iterator và vòng lặp tay **tương đương** về hiệu năng (chênh <1 % lệnh, trong nhiễu thời gian). Đó là *zero-cost*: không phải "byte-identical asm" mà là **không trả thêm chi phí chạy**. Cả hai đều được **vector hoá** (có `paddd` trên xmm).

**Cách tự kiểm chứng:**
```bash
cargo rustc --release --lib -- --emit asm          # file .s trong target/release/deps/
valgrind --tool=callgrind ./target/release/myapp   # đếm lệnh xác định (không nhiễu thời gian)
callgrind_annotate callgrind.out.<pid>
```
Đếm lệnh bằng callgrind **ổn định giữa các lần chạy** (không phụ thuộc tải máy) nên hợp với CI; thời gian thì không.

---

## 2. Stack vs Heap — Quyết Định Quan Trọng

### 2.1 Chi phí thực [chạy]

Vòng lặp 5 triệu lần, release, với `black_box` để chống tối ưu bỏ:

| Thao tác | ns/lần |
|---|---|
| mảng `[u64; 4]` trên stack | **1,98** |
| `Box::new([u64; 4])` rồi drop (malloc+free) | **10,48** |
| `String::from("hello world 123456")` rồi drop (18 byte) | **10,72** |

⇒ Heap chậm hơn stack **cỡ 5×** ở đường nhanh của allocator (bộ đệm theo thread của glibc malloc), **không phải 500–1000×**. (Khoảng 2 ns của stack chủ yếu là overhead `black_box`; chi phí thật của stack gần 0.) Chi phí heap **tăng mạnh** khi: tranh chấp đa luồng, phân mảnh, khối lớn (mmap), cache miss do dữ liệu rải rác. Đừng đoán — đo trên workload của bạn.

> [!bug] Đính chính cơ chế
> Bản cũ ghi malloc là "system call + TLB miss". `malloc` thông thường phục vụ từ vùng đã xin sẵn ở user space; syscall (`brk`/`mmap`) chỉ xảy ra khi allocator cần xin thêm bộ nhớ từ kernel.

```rust
// ✅ Stack — kích thước biết lúc biên dịch
struct Point { x: f64, y: f64 }   // 16 bytes
let buffer = [0u8; 1024];          // 1 KiB

// ❌ Heap — kích thước động
let name = String::from("Bach");   // header 24 byte trên stack, dữ liệu trên heap
let v: Vec<i32> = Vec::new();
```

### 2.2 Kích thước các kiểu thường gặp [chạy]

`String`=24, `Vec<i32>`=24, `&str`=16, `Box<dyn Fn()>`=16, `Box<i32>`=8, **`Option<Box<i32>>`=8** (niche: con trỏ không bao giờ null), `Option<&u8>`=8, `Option<u32>`=8.

### 2.3 Struct padding — sửa lỗi quan trọng [chạy]

```rust
struct BadLayout  { a: u8, b: u64, c: u8 }   // repr(Rust) mặc định
struct GoodLayout { b: u64, a: u8, c: u8 }

#[repr(C)] struct BadC  { a: u8, b: u64, c: u8 }
#[repr(C)] struct GoodC { b: u64, a: u8, c: u8 }
```

```text
repr(Rust): Bad=16  Good=16        ← compiler TỰ SẮP LẠI field, hai cách viết bằng nhau
repr(C)   : Bad=24  Good=16        ← giữ nguyên thứ tự khai báo → padding
offset repr(Rust) Bad: a=8 b=0 c=9    ← b được đưa lên đầu, a và c ở cuối
offset repr(C)    Bad: a=0 b=8 c=16
```

⇒ Với Rust thuần **bạn không phải tự sắp field** để tránh padding — khác với C/C++ và `repr(C)`. Thứ tự field **chỉ quan trọng** khi: dùng `#[repr(C)]` (FFI, Bài 19), hoặc muốn **dữ liệu nóng nằm gần nhau** trong một cache line (compiler không tối ưu theo mẫu truy cập của bạn). Đo bằng `std::mem::size_of::<T>()` và `std::mem::offset_of!(T, field)` (ổn định).

---

## 3. Clone vs Copy vs Move — Cost Analysis

```rust
let s = String::from("hello");
let s2 = s;                    // Move: copy 24-byte header, KHÔNG copy heap; s không dùng được nữa

let x: i32 = 42;
let y = x;                     // Copy: bitwise 4 byte, x vẫn dùng được

let s3 = String::from("hello world");
let s4 = s3.clone();           // Clone: cấp phát heap MỚI + copy dữ liệu

for item in &big_vec { expensive_fn(&item.name.clone()); }   // ❌ N cấp phát
for item in &big_vec { expensive_fn(&item.name); }            // ✅ borrow
```

**Đo cấp phát** [chạy] (allocator đếm lệnh `alloc`; 1.000 phần tử `String`):

| Vòng lặp | Số cấp phát |
|---|---|
| `it.clone()` mỗi phần tử | **1.000** |
| `&it` (borrow) | **0** |

Cách làm: đặt `#[global_allocator]` bọc `System` và đếm trong `alloc`/`realloc` (xem mã ở phụ lục §13) — công cụ rẻ nhất để *chứng minh* một hàm có cấp phát hay không.

---

## 4. String Optimization

```rust
fn query(table: String, id: String) -> String { format!("SELECT * FROM {} WHERE id={}", table, id) }  // args là String
fn query(table: &str, id: &str) -> String      { format!("SELECT * FROM {} WHERE id={}", table, id) }

fn query_fast(table: &str, id: &str) -> String {
    let mut s = String::with_capacity(24 + table.len() + id.len());    // ★ 24 chứ không phải 28
    s.push_str("SELECT * FROM "); s.push_str(table);
    s.push_str(" WHERE id=");     s.push_str(id);
    s
}
```

**Số cấp phát đo được** [chạy], gọi `query("users", "42")`:

| Phiên bản | Cấp phát | Ghi chú |
|---|---|---|
| `String` args (kể cả `"users".to_string()` + `42.to_string()` ở caller) | **3** | 2 `to_string` + 1 `format!` |
| `&str` + `format!` | **1** | |
| `with_capacity` + `push_str` | **1** | `cap`=35 vì tôi cố ý ước lượng dư; `len`=31 |

- Lợi ích thật là **không bắt caller tạo `String` chỉ để truyền** (3 → 1). `with_capacity` so với `format!` **không đổi số cấp phát** (`format!` đã ước lượng dung lượng); chỉ đáng dùng khi *xây chuỗi lớn bằng nhiều bước* hoặc cần tránh overhead của cơ chế format.
- **`Cow`** [chạy]: `normalize("hello")` (đã chữ thường) → **0 cấp phát**, trả `Borrowed`; `normalize("Hello")` → **1** cấp phát, trả `Owned`.

```rust
use std::borrow::Cow;
fn normalize(input: &str) -> Cow<'_, str> {
    if input.chars().all(|c| c.is_lowercase()) { Cow::Borrowed(input) }
    else { Cow::Owned(input.to_lowercase()) }
}
```

**Vec tăng trưởng** [chạy] — 1.000 lần `push` vào `Vec<i32>`:

| | Cấp phát | Realloc | `capacity` cuối |
|---|---|---|---|
| `Vec::new()` | 1 | **8** | 1.024 |
| `Vec::with_capacity(1000)` | 1 | **0** | 1.000 |

(Dung lượng tăng 4 → 8 → … → 1.024: 1 cấp phát đầu + 8 realloc = 9 lần tăng. Bản cũ nói "~10" — đúng cỡ.)

---

## 5. Iterator Fusion — Compiler Merge Adapters

```rust
v.iter().map(|x| x * 2).filter(|x| *x > 10).map(|x| x + 1).sum()
// → một vòng lặp: không Vec trung gian, một lần duyệt

let v = vec![1, 2, 3];
v.iter()       // &i32      — mượn
v.iter_mut()   // &mut i32  — mượn mutable
v.into_iter()  // i32       — tiêu thụ v
```

> [!bug] Bẫy tràn số
> `sum()` và `x * x` **panic khi tràn ở debug**, **wrap im lặng ở release** (trừ khi bật `overflow-checks`). Trong code nghiệp vụ (tiền, số lượng) dùng `checked_*`/`i64`/`u128` hoặc `saturating_*` có chủ đích; mã ví dụ của bài dùng `wrapping_*` để so sánh công bằng.

---

## 6. Profiling & Benchmark

### 6.1 `cargo flamegraph` — *[chưa chạy]*

```bash
cargo install flamegraph        # cần `perf` (Linux). Sandbox này KHÔNG có perf nên không chạy được
# Cargo.toml
# [profile.profiling]
# inherits = "release"
# debug = 1
# strip = false
cargo flamegraph --profile profiling --bin myapp
```
Cách đọc (giữ từ bản cũ): bề rộng khối = % thời gian CPU; đáy = gốc (`main`), đỉnh = chỗ tốn thực sự; khối `malloc`/`memcpy` lớn ⇒ quá nhiều cấp phát. **Thay thế chạy được ở môi trường không có `perf`:** `valgrind --tool=callgrind` (đo lệnh, §1.1) — đã chạy ở bài này.

### 6.2 Benchmark với `criterion` (0.8.2) [chạy]

```toml
[dev-dependencies]
criterion = { version = "0.8", default-features = false, features = ["cargo_bench_support"] }   # tối giản: không html_reports/plotters
[[bench]]
name = "perf_bench"
harness = false
```

```rust
// benches/perf_bench.rs
use criterion::{criterion_group, criterion_main, Criterion};
use std::hint::black_box;                         // ★ std, không phải criterion::black_box

fn bench_sum(c: &mut Criterion) {
    let v: Vec<i32> = (0..10_000).collect();
    c.bench_function("iter sum", |b| b.iter(|| black_box(&v).iter().sum::<i32>()));
    c.bench_function("loop sum", |b| b.iter(|| { let mut s = 0i32; for &x in black_box(&v) { s += x; } s }));
}
criterion_group!(benches, bench_sum);
criterion_main!(benches);
```

```text
i32 iter sum   time: [418.96 ns 419.21 ns 419.51 ns]
i32 loop sum   time: [427.72 ns 430.63 ns 434.04 ns]     ← tương đương
```

Nguyên tắc benchmark:
- **`black_box` đầu vào** (chống compiler tính sẵn hằng) **và** dùng kết quả (chống loại bỏ code chết).
- Tắt tính năng nặng không dùng (`html_reports`) để biên dịch nhanh.
- So sánh **tỉ lệ trong cùng một lần chạy**, lặp lại nhiều lần; đừng so số tuyệt đối giữa hai máy.
- Với CI nhiễu: dùng đếm lệnh (callgrind) thay vì thời gian.
- Thay thế: `divan` 0.1.21 (cú pháp gọn) — *chưa thử*.

---

## 7. SIMD — Vectorization

### 7.1 Số nguyên: vector hoá tự động [chạy]

Phân tích assembly (baseline x86-64, tức SSE2): `sum_i32` dùng `paddd` trên `xmm`; `sum_even_squares` cũng vector hoá nhưng **phép nhân 32-bit `pmulld` cần SSE4.1** nên baseline phải làm scalar phần nhân.

Với `RUSTFLAGS="-C target-cpu=native"` (CPU đo có AVX2): `sum_i32` dùng `ymm`; `sum_even_squares` có `pmulld`/`vpmulld`:

| Benchmark (10.000 phần tử) | baseline x86-64 | `target-cpu=native` | Tăng tốc |
|---|---|---|---|
| `i32 iter().sum()` | 419 ns | **258 ns** | 1,6× |
| `even_squares` (iterator) | 2,233 µs | **502 ns** | **4,4×** |
| `f32 iter().sum()` | 5,37 µs | 5,23 µs | **≈1×** |
| `f32` 8 lane thủ công | 670 ns | 643 ns | ≈1× |

### 7.2 Float: `.sum()` KHÔNG tự vector hoá — sửa lỗi bản cũ [chạy]

```rust
fn sum_f32(arr: &[f32]) -> f32 { arr.iter().sum() }
```
Assembly (cả baseline lẫn `native`): **chỉ lệnh scalar `addss` (9 lần), không `addps`/`vaddps`**. Lý do: phép cộng dấu phẩy động **không có tính kết hợp** — đổi thứ tự cộng làm đổi kết quả làm tròn, nên LLVM **không được phép** gom thành tổng từng lane nếu không có cờ fast-math (Rust không bật). Kết quả đo: `f32 iter().sum()` 5,37 µs so với 8 lane thủ công **670 ns (≈8×)**.

```rust
pub fn sum_f32_lanes(a: &[f32]) -> f32 {
    let mut acc = [0f32; 8];
    let ch = a.chunks_exact(8);
    let rem = ch.remainder();
    for c in ch { for i in 0..8 { acc[i] += c[i]; } }       // 8 tổng riêng biệt → LLVM vector hoá thành addps/vaddps
    acc.iter().sum::<f32>() + rem.iter().sum::<f32>()
}
```

> [!warning] Đánh đổi: kết quả khác bit so với tổng tuần tự
> Chia lane **đổi thứ tự cộng** ⇒ kết quả float có thể khác ở chữ số cuối. Chấp nhận được cho thống kê/ML; **không** dùng cho tiền (dùng số nguyên/decimal) hoặc khi cần tái lập bit-chính-xác. Bài tập 2 dùng `chunks_exact(8)` chính vì lý do này.

### 7.3 `target-cpu=native` — hai mặt

```bash
RUSTFLAGS="-C target-cpu=native" cargo build --release
# hoặc .cargo/config.toml:
# [target.x86_64-unknown-linux-gnu]
# rustflags = ["-C", "target-cpu=native"]
```
- Lợi: 4,4× cho `even_squares` (§7.1).
- **Rủi ro vận hành:** binary build trên máy có AVX-512 **crash `SIGILL` (illegal instruction)** khi chạy trên node không có. Trong Docker/CI build ≠ máy chạy. Dùng mức trung gian (`-C target-cpu=x86-64-v3` ≈ AVX2) hoặc phát hiện tại runtime (`is_x86_feature_detected!("avx2")` + `#[target_feature(enable = "avx2")]`, cần `unsafe`) — *chưa thử trong bài này*.
- Kiểm tra vector hoá: `cargo rustc --release --lib -- --emit asm` rồi đếm `ymm`/`addps`/`paddd` (script ở phụ lục §13).

---

## 8. Release Profile Checklist

```toml
[profile.release]
opt-level = 3
lto = "thin"         # "thin" nhanh hơn khi build; `true` (fat) có thể nhỏ/nhanh hơn một chút — đo trên dự án của bạn
codegen-units = 1    # compiler thấy toàn bộ crate → inline tốt hơn; build chậm hơn
strip = true         # Bài 16 §2.2: ≈32 % nhỏ hơn trên app thử (không phải ~50 %)
# panic = "abort"    # ★ KHÔNG bật bừa — Bài 16 §2.3: một panic giết cả process
```

(Đo kích thước/khởi động theo từng profile: [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16 §2.2]]. PGO — `cargo-pgo 0.3.0` — *chưa thử*.)

---

## 9. Common Anti-patterns

```rust
// ❌ Clone thay vì borrow          → ✅ nhận &str
fn print(name: String) { println!("{}", name); }
fn print(name: &str)   { println!("{}", name); }

// ❌ collect trung gian rồi duyệt lại → ✅ không collect trung gian
let v: Vec<_> = items.iter().map(f).collect();   for x in &v { use_it(x); }
items.iter().map(f).for_each(|x| use_it(&x));

// ❌ Vec::contains trong vòng lặp — O(n²) → ✅ HashSet (xem ngưỡng bên dưới)
// ❌ Vec không capacity hint → ✅ with_capacity (0 realloc, đo ở §4)
```

### 9.1 `Vec::contains` vs `HashSet` — ngưỡng thật [chạy]

`n` phần tử `known`, `n` truy vấn; HashSet **tính cả thời gian dựng**:

| n | `Vec::contains` | `HashSet` (gồm dựng) | Tỉ lệ |
|---|---|---|---|
| 10 | 22 ns | 256 ns | **0,1×** (Vec nhanh hơn 10×) |
| 100 | 1.633 ns | 2.705 ns | 0,6× (Vec vẫn nhanh hơn) |
| 1.000 | 144.747 ns | 22.692 ns | **6,4×** |
| 10.000 | 16.312.700 ns | 270.292 ns | **60,4×** |

⇒ "HashSet luôn tốt hơn" **không đúng ở n nhỏ**: ngưỡng hoà vốn ≈ vài trăm phần tử (khi phải dựng tập mỗi lần). Nếu tập `known` **dựng một lần dùng nhiều lần**, ngưỡng thấp hơn. Cũng cân nhắc `BTreeSet`/`Vec` đã sắp + `binary_search` (Bài 4b).

---

## 10. Java ↔ Rust — Performance (khái niệm)

| Tình huống | Java | Rust |
|---|---|---|
| Tạo đối tượng | thường heap + GC | stack khi biết kích thước (đo: ≈5× rẻ hơn heap ở đường nhanh) |
| Truyền chuỗi | tạo `String` mới nếu cần | `&str` mượn (0 cấp phát, đo ở §4) |
| Generic | type erasure + boxing | monomorphization |
| Gọi interface | vtable | tĩnh với `impl Trait`; vtable với `dyn Trait` |
| Iterator/Stream | lambda/đối tượng trung gian | inline + fusion (đo: ≈ vòng lặp tay) |
| Lỗi | Exception (stack unwinding) | `Result` là enum thường |
| Concurrency đơn vị | thread OS (stack mặc định JVM ≈1 MiB trên Linux x64) | OS thread (stack mặc định std ≈2 MiB *theo tài liệu*); **task Tokio = kích thước future** |

**Kích thước task Tokio** [chạy] (future bình thường): future chỉ có một điểm `.await` không giữ gì = **3 byte**; future giữ `[u8; 4096]` qua `.await` = **4.099 byte**. Bản cũ ghi "~8 KB" là không đúng — task **không** có kích thước cố định; nó bằng trạng thái lớn nhất giữ qua `.await` cộng header nhỏ. Hệ quả: đừng giữ buffer lớn qua `.await` (Bài 21).

> [!note] Bảng "Java vs Rust" cũ đã được rút gọn: các tuyên bố định lượng như "Thread ~1MB vs task ~8KB" không có đo kiểm nên được thay bằng số đo/nguồn ở trên.

---

## 11. ⚠️ Lỗi thường gặp (triệu chứng → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | Benchmark nhanh bất thường (≈0 ns) | compiler tính sẵn hằng / loại code chết | `black_box` đầu vào, dùng kết quả |
| 2 | Tổng `f32` chậm hơn mong đợi | `.sum()` float không vector hoá | chia lane / chấp nhận thứ tự khác |
| 3 | `SIGILL` trên production | build `target-cpu=native` ở máy khác | `x86-64-v3` hoặc phát hiện runtime |
| 4 | Tốn thời gian "tối ưu padding" vô ích | `repr(Rust)` đã tự sắp field | chỉ quan tâm khi `repr(C)` hoặc cache line |
| 5 | Debug panic `attempt to add with overflow`, release im lặng | tràn số nguyên | `checked_*`/kiểu lớn hơn (Bài 4c) |
| 6 | `HashSet` chậm hơn `Vec::contains` | n quá nhỏ + dựng lại mỗi lần | đo; dựng một lần |
| 7 | Task async phình bộ nhớ | buffer lớn giữ qua `.await` | giải phóng trước `.await` |
| 8 | Hiệu năng giảm sau `opt-level="z"` | tối ưu kích thước, không tốc độ | giữ 3 cho đường nóng (Bài 16) |

---

## 12. Bài tập

### Mức 1 — Nhớ
1. Zero-cost abstraction nghĩa là gì? Nêu 1 phép đo chứng minh iterator ≈ vòng lặp tay.
2. `size_of::<(u8, u64, u8)>()` là bao nhiêu với `repr(Rust)` và với `repr(C)`?
3. Vì sao `f32` `.sum()` không được vector hoá nhưng `i32` thì có?
4. `std::hint::black_box` dùng để làm gì?

### Mức 2 — Hiểu
5. Vì sao bản cũ nói "heap chậm 500–1000× stack" là sai? Khi nào heap thực sự đắt?
6. Vì sao `with_capacity` không giảm số cấp phát so với `format!` ở §4 nhưng vẫn có lúc đáng dùng?
7. Vì sao `target-cpu=native` tăng tốc `even_squares` tới 4,4× mà không tăng tốc `f32 sum`?
8. Vì sao `HashSet` thua `Vec::contains` ở n = 10?

### Mức 3 — Áp dụng (PDMS)
9. Dùng allocator đếm (phụ lục §13) đo số cấp phát của hàm dựng câu lệnh SQL/khóa cache trong PDMS; giảm xuống mức thấp nhất mà không làm code khó đọc; ghi trước/sau.
10. Viết `sum_even_squares(&[i64]) -> i64` 3 cách (vòng lặp / iterator / `chunks_exact(8)`), benchmark bằng criterion ở **baseline** và **`target-cpu=native`**, lập bảng như §7.1, giải thích kết quả bằng assembly (đếm `pmul*`/`ymm`).
11. Với danh sách mã hồ sơ đã biết (≈2.000) và luồng 50.000 hồ sơ cần kiểm tra thuộc tập: so `Vec::contains`, `HashSet` (dựng một lần), `sort + binary_search`; vẽ bảng thời gian.
12. Dùng `callgrind` (hoặc `cargo flamegraph` nếu máy có `perf`) để tìm hàm nóng nhất trong một handler của PDMS; đề xuất một thay đổi và **chứng minh** bằng số lệnh trước/sau.
13. (Thử thách) Viết kernel tổng bình phương `f32` có dùng `is_x86_feature_detected!("avx2")` và `#[target_feature(enable = "avx2")]`; kiểm tra không `SIGILL` khi chạy với `-C target-cpu=x86-64` trên máy có/không AVX2.

<details>
<summary>💡 Gợi ý</summary>

- (2) `repr(Rust)` = 16 (compiler sắp lại), `repr(C)` = 24.
- (3) float không có tính kết hợp ⇒ đổi thứ tự cộng đổi kết quả ⇒ LLVM không được làm khi không có fast-math.
- (5) `malloc` nhanh ở user space; đắt khi tranh chấp, khối lớn, cache miss; số đo ≈10 ns vs ≈2 ns.
- (7) `pmulld` (nhân 32-bit vector) cần SSE4.1/AVX2; baseline x86-64 chỉ có SSE2; còn `addss` float vẫn scalar dù có AVX.
- (9) `#[global_allocator]` bọc `System`, `AtomicUsize` đếm trong `alloc`; đọc trước/sau quanh lời gọi.
- (10) lệnh lấy asm: `cargo rustc --release --lib -- --emit asm`.
- (13) `unsafe` bắt buộc khi gọi hàm `#[target_feature]`; luôn có nhánh dự phòng.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi có thể chứng minh (asm/callgrind) một abstraction không trả thêm chi phí.
- [ ] Tôi không "sắp field để tránh padding" trong `repr(Rust)` mà không có lý do.
- [ ] Tôi biết float `.sum()` là scalar và biết đánh đổi khi chia lane.
- [ ] Tôi benchmark với `std::hint::black_box`, so tỉ lệ, không tin số tuyệt đối.
- [ ] Tôi hiểu rủi ro `SIGILL` của `target-cpu=native` trước khi đưa vào Docker/CI.
- [ ] Tôi quyết định `HashSet` vs `Vec` bằng số đo theo kích thước dữ liệu.

---

## 13. Phụ lục — mã đo (đã chạy)

**Allocator đếm** (đếm cấp phát/realloc, dùng ở §2.1, §3, §4):
```rust
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
pub struct Counting;
pub static ALLOCS: AtomicUsize = AtomicUsize::new(0);
pub static REALLOCS: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 { ALLOCS.fetch_add(1, Relaxed); unsafe { System.alloc(l) } }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) { unsafe { System.dealloc(p, l) } }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 { REALLOCS.fetch_add(1, Relaxed); unsafe { System.realloc(p, l, n) } }
}
#[global_allocator] static A: Counting = Counting;      // trong binary cần đo
```
(Edition 2024: các lời gọi `System.*` bên trong hàm `unsafe fn` cần khối `unsafe { … }` rõ ràng — lint `unsafe_op_in_unsafe_fn`; xem Bài 60.)

**Đếm lệnh vector trong assembly:** xuất `cargo rustc --release --lib -- --emit asm`, đặt `#[inline(never)]` cho hàm cần xem, đếm các mẫu `xmm|ymm|zmm`, `addss`, `addps`, `paddd`, `pmulld` trong thân hàm.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-7-Closures-Iterators|Bài 7: Iterator internals]]
- [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections (HashSet, BTreeSet, Vec)]]
- [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c: String & số học]]
- [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16: profile release, panic=abort, đo kích thước]]
- [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18: Type System nâng cao → tiếp theo]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: repr(C), unsafe]]
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: kích thước future, Pin]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]
- [[MOC-Memory-Model]]
