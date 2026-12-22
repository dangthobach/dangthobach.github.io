---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: []
---

# Bài 47: Rust Changelog 2026 Deep Dive — Symbol Mangling, Cargo Warnings & Một Case Study LLVM Miscompilation

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Bài này viết tại thời điểm **1.97.1 là bản mới nhất** (24/07/2026). Baseline hiện tại của series là **Rust 1.100.1**; các thay đổi từ 1.98 đến 1.100 nằm ở [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]. Kiểm chứng dưới đây chạy trên **rustc 1.97.0 / cargo 1.97.0** (đúng bản mà bài mô tả) và đối chiếu với `RELEASES.md` của rust-lang/rust. Nội dung gốc bên dưới được **giữ nguyên**.

> [!warning] Giới hạn kiểm chứng
> Toolchain cục bộ chỉ có 1.97.0 (không tải được 1.98–1.100 ở đây), nên mọi kết quả `[chạy]` là của 1.97.0. Không tái hiện được miscompilation LLVM (issue được `RELEASES.md` ghi là 159035) — phần đó chỉ đối chiếu nguồn. `RELEASES.md` được đọc qua bản lưu (stored copy) của WebFetch, truy cập 07/10/2026.

> [!tip] Nhãn
> `[chạy]` đã biên dịch / chạy thật · `[nguồn]` lấy từ tài liệu chính thức · `[mô hình]` suy luận, chưa chạy · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §1 v0 là mặc định từ 1.97 | "Symbol mangling scheme mặc định sang v0" | Đúng. `RELEASES.md` ghi 1.97.0 (2026-07-09) dùng v0 mặc định và có thể ảnh hưởng debugger/profiler cũ. Binary build mặc định trên 1.97.0 có symbol dạng `_RINvCsber90MM9OwL_5bai4710find_by_idINtNtCscI6d9CVNmLh_4core6option6OptionhEEB2_` (tiền tố `_R`). | `[nguồn]` `[chạy]` |
| 2 | §1.3 workaround `legacy` | `RUSTFLAGS="-C symbol-mangling-version=legacy" cargo build` | **Không chạy được trên stable 1.97.0.** `cargo build` dừng ngay với `error: -C symbol-mangling-version=legacy requires -Z unstable-options` (lỗi xảy ra ở bước cargo dò thông tin target nên không ra binary). Chỉ khi bật tính năng unstable (ví dụ nightly hoặc `RUSTC_BOOTSTRAP=1` cùng `-Zunstable-options`, **không** dùng cho production) mới ra symbol legacy dạng `_ZN5bai4710find_by_id17h63af653041ebfee7E`. `rustc -C help` vẫn liệt kê giá trị `legacy`, `v0 (mặc định)`, `hashed`. Vậy trên stable không có đường lùi về legacy: cần nâng công cụ demangle. Chưa kiểm tra lại ở 1.98–1.100. | `[chạy]` |
| 3 | §1.3 / Bài tập 1 — demangle v0 | "Kiểm tra công cụ có hỗ trợ v0" | Công cụ có sẵn hỗ trợ v0: `nm -C` (GNU Binutils 2.42) in `bai47::find_by_id::<core::option::Option<u8>>`; `c++filt -n` cũng giải mã được và hiện thêm hash crate: `bai47[82d60ed06b9584f1]::find_by_id::<core[940e698046960fd5]::option::Option<u8>>`. Công cụ đời cũ (không hỗ trợ v0) sẽ chỉ in lại chuỗi thô `_R…` — chưa thử với công cụ đời cũ. | `[chạy]` |
| 4 | §2.2 `[build] warnings = "deny"` trong `Cargo.toml` | Khai báo trong `Cargo.toml` | **Sai vị trí.** Đặt `[build] warnings = "deny"` vào `Cargo.toml` của package: cargo báo `warning: unused manifest key: build` và **bỏ qua** (`cargo check` vẫn `Finished`, exit 0). `build.warnings` là **cấu hình cargo**: đặt trong `.cargo/config.toml` (`[build]` / `warnings = "deny"`) hoặc biến môi trường `CARGO_BUILD_WARNINGS`. Với `.cargo/config.toml`, `cargo check` in `error: warnings are denied by build.warnings configuration` và exit **101**. Điểm "config nằm cạnh code, version-controlled" vẫn thực hiện được bằng cách commit `.cargo/config.toml` vào repo. `RELEASES.md` xác nhận `build.warnings` được stabilize ở 1.97.0 và chỉ áp dụng cho cảnh báo lint của package cục bộ; trang đó không nói rõ vị trí cấu hình. | `[chạy]` `[nguồn]` |
| 5 | §2.1–2.2 `-Dwarnings` vs `build.warnings` | Coi hai cách tương đương | Hành vi khác nhau (cùng một biến chưa dùng): `RUSTFLAGS="-Dwarnings"` biến cảnh báo thành **lỗi biên dịch** (`error: unused variable`, `could not compile`). `build.warnings=deny` giữ nguyên cảnh báo của rustc rồi **cargo** báo lỗi tổng ở cuối (`warning: unused variable` … `error: warnings are denied by build.warnings configuration`). Đổi `RUSTFLAGS` còn làm thay đổi fingerprint nên có thể ép build lại; `build.warnings` thì không dùng đường này. Chỉ phần quan sát log đã chạy; việc "không ép build lại" là `[mô hình]`. | `[chạy]` · `[mô hình]` |
| 6 | §2.2 `CARGO_BUILD_WARNINGS` | `CARGO_BUILD_WARNINGS=allow cargo check` và `=deny cargo check --keep-going` | Đúng. `=deny` → exit 101 và thông báo như trên; `=allow` → `Finished` không còn dòng warning; `deny` kết hợp `--keep-going` chạy bình thường và vẫn báo lỗi `build.warnings` ở cuối. | `[chạy]` |
| 7 | §2.3 linker stderr | "[lints.rust] linker_messages = "allow"" | Lint tồn tại: `rustc -W help` liệt kê `linker-messages` (mức mặc định **warn**) và `linker-info` (mặc định **allow**, dành cho thông báo linker mang tính thông tin). `linker_messages = "allow"` trong `[lints.rust]` được cargo chấp nhận không báo lỗi. Không dựng được ca có cảnh báo linker thật nên hiệu lực khi tắt chưa quan sát; ví dụ chuỗi "ignoring deprecated optimization setting" chưa kiểm chứng. `RELEASES.md` ghi mục "Warn on linker output by default" nhưng không nêu tên lint. | `[chạy]` (cú pháp) · `[chưa chạy]` (hiệu lực) |
| 8 | §4 `pin!()` | `pin!(x)` với `x: &mut T` luôn là `Pin<&mut &mut T>`, lỗi coercion từ 1.88 | Đúng theo `RELEASES.md` (1.97.0: ngăn deref coercion để tránh unsoundness; coercion sai được cho phép từ 1.88.0). Kiểm tra compile: `let p = pin!(x);` rồi gán `let _q: Pin<&mut &mut i32> = p;` biên dịch được trên 1.97.0. | `[nguồn]` `[chạy]` |
| 9 | §3.1 timeline miscompilation | "1.87.0 đã có bug tiềm ẩn" | Phần còn lại khớp nguồn: 1.97.1 (2026-07-16) là bản vá "rustc: Fix miscompilation in LLVM optimization" (issue 159035), thực hiện bằng cập nhật submodule LLVM kèm revert một thay đổi của rustc vốn là tác nhân kích hoạt. Mốc "1.87.0 mới là lúc bug tiềm ẩn xuất hiện" **không** được xác nhận bởi nguồn tôi đọc. | `[nguồn]` · `[chưa chạy]` (mốc 1.87.0) |
| 10 | §4 các thay đổi nhỏ khác, mở bài "Go ~6 tháng/major" | Bit-manipulation APIs, target feature (div32, lam-bh, LoongArch), bỏ kiến trúc NVIDIA GPU cũ | Chưa đối chiếu từng mục với `RELEASES.md`. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (1.97.0):** symbol mặc định v0; cờ `legacy` bị từ chối trên stable; demangle v0 bằng `nm -C` và `c++filt`; `[build] warnings` trong `Cargo.toml` bị bỏ qua; `.cargo/config.toml` và `CARGO_BUILD_WARNINGS` hoạt động (`deny`/`allow`/`--keep-going`); so sánh với `-Dwarnings`; lint `linker-messages`; `pin!` trả `Pin<&mut &mut i32>`.
> **Đối chiếu nguồn:** `RELEASES.md` (mangling, `build.warnings`, linker output, `pin!`, bản 1.97.1).
> **Không chạy:** tái hiện miscompilation; 1.98–1.100; hiệu lực của `linker_messages = "allow"`; công cụ demangle đời cũ.


> **Mục tiêu:** Hiểu bản chất 3 thay đổi quan trọng nhất của Rust 1.97.0/1.97.1 (bản mới nhất, 09-16/07/2026) — không chỉ để biết "có gì mới" mà để hiểu **compiler/toolchain hoạt động ở tầng nào** khi những thứ này thay đổi.
>
> **Level:** Advanced (đọc sau Bài 21 — Async Internals & Pin, và Bài 46 — Pointer Mental Model)
> **Bối cảnh:** Rust ra bản đều ~6 tuần/lần. Bài này chốt tại 1.97.1 (16/07/2026) — bản patch mới nhất tính đến 24/07/2026.

---

## 0. Vì sao Rust "ra bản nhanh" lại cần đọc kỹ hơn Go?

```
┌──────────────────────────────────────────────────────────┐
│  Go: ~6 tháng/major version → mỗi bản gói nhiều thay đổi, │
│      dễ dồn lại đọc 1 lần                                  │
│  Rust: ~6 tuần/minor version → mỗi bản ít thay đổi hơn,   │
│      NHƯNG dồn lại rất nhanh nếu bỏ qua vài bản liên tiếp  │
│      → dễ bị "surprise" khi build fail sau khi update xa   │
│      quá nhiều version cùng lúc                             │
└──────────────────────────────────────────────────────────┘
```

---

## 1. Đổi symbol mangling scheme mặc định sang v0

### 1.1 Symbol mangling là gì — nhắc lại bản chất

Compiler phải "mã hoá" tên hàm/type Rust (có thể chứa generic, module path, ký tự đặc biệt) thành một chuỗi hợp lệ ở tầng linker/object file — quá trình này gọi là **mangling**. Debugger, profiler, và crash reporter phải **demangle ngược lại** để hiển thị tên dễ đọc cho con người.

```
Tên gốc trong code:
  my_crate::repository::Repository<Order>::find_by_id

Sau khi mangle (rút gọn, minh hoạ ý tưởng — không phải chuỗi thật):
  legacy scheme:  _ZN9my_crate10repository10Repository...
  v0 scheme:      _RNvNtNtC8my_crate10repository10Repository...
```

### 1.2 Vì sao Rust đổi từ "legacy" sang "v0"

```
┌─────────────────────────────────────────────────────────┐
│  LEGACY MANGLING              │  V0 MANGLING              │
├─────────────────────────────────┼──────────────────────────┤
│ Không có spec chính thức,     │ Có spec chính thức, ổn    │
│ mỗi rustc version có thể       │ định giữa các version     │
│ khác nhau chút ít               │                            │
│ Không encode đủ thông tin      │ Encode đầy đủ generic type │
│ generic type phức tạp,          │ instantiation, const      │
│ decode dễ nhầm lẫn               │ generic — demangle chính  │
│                                  │ xác hơn nhiều              │
│ Công cụ demangle cũ (debugger, │ Cần công cụ demangle HỖ   │
│ profiler đời cũ) đọc được       │ TRỢ v0 — công cụ cũ FAIL  │
└─────────────────────────────────┴──────────────────────────┘
```

### 1.3 Tác động thực tế — điều cần kiểm tra ngay

```bash
# Kiểm tra công cụ debug/profiling đang dùng có hỗ trợ v0 chưa
# trước khi để CI/production build tự động dùng Rust 1.97+

# Nếu cần quay lại legacy mangling tạm thời (khi công cụ cũ chưa
# hỗ trợ v0), set trong Cargo config hoặc build flag:
# RUSTFLAGS="-C symbol-mangling-version=legacy" cargo build

# Đây là workaround TẠM THỜI — v0 sẽ là hướng đi lâu dài của
# toàn bộ ecosystem Rust, nên ưu tiên upgrade công cụ demangle
# thay vì pin ở legacy vĩnh viễn
```

**Liên hệ Bài 34 (OpenTelemetry) và Bài 39 (Security Production):** nếu PDMS dùng crash reporter hoặc APM tool để symbolicate stack trace từ binary Rust, đây là chỗ **bắt buộc kiểm tra** trước khi rollout Rust 1.97+ lên production — stack trace có thể hiện ra dạng mangled thô nếu tool chưa hỗ trợ.

---

## 2. `build.warnings` trong Cargo — kiểm soát warning khai báo được, không còn "ẩn" trong CI script

### 2.1 Cách cũ (trước 1.97)

```bash
# Cách cũ: muốn CI fail khi có warning, phải nhét vào script/env
# riêng biệt với Cargo.toml — dễ quên, dễ inconsistent giữa các
# CI job và local dev
RUSTFLAGS="-Dwarnings" cargo build
```

### 2.2 Cách mới — khai báo tường minh trong `Cargo.toml`

```toml
# Cargo.toml — Rust 1.97+
[build]
warnings = "deny"   # hoặc "warn" (mặc định) hoặc "allow"
```

```
┌─────────────────────────────────────────────────────────┐
│  allow   │  warn (mặc định)      │  deny                 │
├──────────┼─────────────────────────┼───────────────────────┤
│ Không    │ Hiện warning nhưng     │ Build FAIL nếu có bất  │
│ hiện gì  │ vẫn build thành công   │ kỳ warning nào          │
└──────────┴─────────────────────────┴───────────────────────┘
```

**Tình huống thực chiến:** đang sửa lỗi sau một refactor lớn, warning nhiều gây nhiễu khi đọc error thật:

```bash
# Tạm tắt warning để tập trung nhìn error trước, không cần sửa Cargo.toml
CARGO_BUILD_WARNINGS=allow cargo check

# Trong CI, ép fail khi có warning + gom hết lỗi/warning thay vì
# dừng ở lỗi đầu tiên:
CARGO_BUILD_WARNINGS=deny cargo check --keep-going
```

**Vì sao đáng để đưa vào series:** đây là ví dụ tốt cho phần Bài 15 (Config-Tracing-Testing) và pipeline CI của PDMS — config nằm cạnh code (`Cargo.toml`, version-controlled) thay vì nằm rải rác trong CI YAML, giảm khả năng team member quên set flag.

### 2.3 Linker stderr không còn bị ẩn mặc định

```
┌──────────────────────────────────────────────────────────┐
│  TRƯỚC 1.97: build thành công → linker im lặng hoàn toàn, │
│  kể cả khi linker có warning đáng chú ý (vd deprecated     │
│  optimization setting) — dev không biết trừ khi build FAIL │
│  TỪ 1.97: linker stderr hiển thị ngay cả khi build thành   │
│  công, ví dụ: "linker stderr: ignoring deprecated          │
│  optimization setting"                                       │
│  → muốn tắt noise này: [lints.rust] linker_messages =       │
│    "allow" trong Cargo.toml                                  │
└──────────────────────────────────────────────────────────┘
```

---

## 3. Case study: Miscompilation trong LLVM optimization (1.97.0 → fix ở 1.97.1)

Đây là phần **quan trọng nhất về mặt tư duy** trong bài này — không phải để nhớ chi tiết bug, mà để rút bài học về niềm tin vào compiler.

### 3.1 Chuyện gì đã xảy ra

```
┌──────────────────────────────────────────────────────────┐
│  Timeline                                                  │
│  1.87.0 (~2025) → bug tiềm ẩn đã tồn tại trong cách Rust   │
│                    sinh LLVM IR (chưa ai phát hiện)         │
│  1.97.0 (09/07/2026) → thay đổi khác trong compiler làm    │
│                    TĂNG khả năng LLVM optimization pass     │
│                    kích hoạt đúng vào bug tiềm ẩn đó →      │
│                    miscompilation (code sinh ra SAI so      │
│                    với logic nguồn, không phải crash rõ     │
│                    ràng — nguy hiểm hơn crash vì im lặng)    │
│  1.97.1 (16/07/2026, 1 tuần sau) → backport fix từ LLVM +   │
│                    disable phần IR gây tăng khả năng trigger │
└──────────────────────────────────────────────────────────┘
```

### 3.2 Vì sao "miscompilation" đáng sợ hơn "compiler crash"

```
┌─────────────────────────────────────────────────────────┐
│  COMPILER CRASH                │  MISCOMPILATION            │
├───────────────────────────────┼──────────────────────────────┤
│ Build FAIL ngay lập tức         │ Build THÀNH CÔNG, binary   │
│ → bạn biết ngay có vấn đề       │ chạy nhưng sai logic ở      │
│                                  │ một số edge case cụ thể     │
│ Dễ báo lỗi, dễ tìm bản fix       │ Có thể chạy đúng ở dev/     │
│                                  │ staging, sai ở production   │
│                                  │ với input/optimization      │
│                                  │ level khác — RẤT khó debug  │
└─────────────────────────────────┴──────────────────────────────┘
```

### 3.3 Bài học thực chiến cho PDMS

```
┌──────────────────────────────────────────────────────────┐
│  ✅ KHÔNG bao giờ tự động auto-upgrade Rust toolchain      │
│     production ngay khi bản mới ra — đợi ít nhất vài ngày  │
│     tới 1 tuần, theo dõi Rust blog/issue tracker            │
│  ✅ Pin Rust version tường minh trong `rust-toolchain.toml`│
│     thay vì để "stable" trôi tự do — kiểm soát được thời    │
│     điểm upgrade, không bị kéo theo bản có bug ẩn            │
│  ✅ Giữ CI chạy test suite đầy đủ (đặc biệt property-based  │
│     test, không chỉ unit test cụ thể) — miscompilation dạng │
│     này thường chỉ lộ ra qua test bao phủ nhiều input/edge   │
│     case, không phải qua đọc code review                     │
│  ✅ Nếu nghi ngờ 1 bug production "vô lý" (logic đúng trên   │
│     giấy nhưng runtime sai) sau khi upgrade Rust gần đây →   │
│     thử downgrade 1 version để loại trừ compiler bug trước   │
│     khi tốn thời gian soi business logic                      │
└──────────────────────────────────────────────────────────┘
```

**Liên hệ Bài 35 (Resilience):** đây chính là lý do bài đó nhấn mạnh test coverage và staged rollout — compiler bug tuy hiếm nhưng khi xảy ra thì bypass hoàn toàn mọi code review, vì bug không nằm trong code bạn viết.

---

## 4. Các thay đổi nhỏ khác đáng lưu ý ở 1.97.0

```rust
// Thắt chặt pin!() — chặn deref coercion sai đã tồn tại từ 1.88
// (liên quan trực tiếp Bài 21 — Async Internals & Pin)

// Trước đây (bug từ 1.88): pin!(x) với x: &mut T có thể bị
// coerce sai thành Pin<&mut T> thay vì Pin<&mut &mut T>
let mut x: &mut T = ...;
let p = pin!(x); // Từ 1.97: LUÔN đúng là Pin<&mut &mut T>
                  // (trước đây đôi khi sai thành Pin<&mut T>)

// Nếu series Dioxus/Axum của bạn có code dùng pin!() trực tiếp
// (hiếm khi cần thủ công, thường ẩn sau async/await), đây là
// điểm cần re-check type sau khi upgrade lên 1.97+
```

```
Các thay đổi khác (ít ảnh hưởng PDMS trực tiếp, nên biết để không
bất ngờ khi đọc build log):
- Stabilize bit-manipulation APIs mới cho integer & NonZero types
- Stabilize thêm vài target feature cho kiến trúc ít dùng (div32,
  lam-bh, LoongArch...) — bỏ qua nếu không target các nền tảng này
- Loại bỏ hỗ trợ một số kiến trúc NVIDIA GPU cũ trong target list
```

---

## 5. Tổng kết Bài 47

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────┤
│  ✅ v0 symbol mangling (mặc định từ 1.97) chuẩn hoá   │
│     và encode đầy đủ generic type hơn — nhưng công cụ │
│     debug/profiler cũ có thể FAIL demangle, kiểm tra   │
│     trước khi rollout                                   │
│  ✅ build.warnings trong Cargo.toml thay thế -Dwarnings│
│     rải rác trong CI script — config nằm cạnh code      │
│  ✅ Linker stderr hiện mặc định kể cả build thành công  │
│     — tắt bằng [lints.rust] linker_messages = "allow"   │
│  ✅ Miscompilation (1.97.0, fix ở 1.97.1) nguy hiểm hơn │
│     compiler crash vì im lặng — bài học: pin version rõ│
│     ràng, không auto-upgrade production ngay lập tức    │
│  ✅ pin!() thắt chặt (liên quan Bài 21) — re-check nếu   │
│     có code dùng Pin thủ công                            │
└─────────────────────────────────────────────────────┘
```

**Xem lại:** [[Bai-21-Async-Internals-Pin|Bài 21: Async Internals & Pin]], [[Bai-46-Pointer-Mental-Model|Bài 46: Pointer Mental Model]]
**Liên quan:** [[Performance-Pitfalls-Rust|Performance Pitfalls in Rust]], [[Bai-35-Resilience|Bài 35: Resilience]]
**Bài tiếp theo gợi ý:** Audit lại `rust-toolchain.toml` của các service PDMS dùng Rust — pin version tường minh nếu chưa làm, và kiểm tra APM/crash reporter có hỗ trợ v0 mangling chưa.

---

**Bài tập:**
1. Kiểm tra công cụ profiling/APM đang dùng cho service Rust của PDMS — thử demangle 1 symbol thật với cả hai scheme, xác nhận công cụ hỗ trợ v0
2. Thêm `[build] warnings = "deny"` vào một crate thử nghiệm, chạy `cargo check` và so sánh với cách dùng `-Dwarnings` cũ
3. Đọc lại code dùng `pin!()` thủ công (nếu có) trong phần Dioxus/Axum, xác nhận type sau upgrade lên 1.97+ đúng như kỳ vọng

---
*Tags: #rust #changelog #cargo #llvm #symbol-mangling #pin #zero-to-hero*
