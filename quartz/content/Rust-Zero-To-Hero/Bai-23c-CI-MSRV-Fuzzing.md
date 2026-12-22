---
type: course
domain: languages/rust
status: active
created: 2026-08-25
updated: 2026-12-22
rust_checked: 1.97.0
prerequisites: ["Bai-23b-Cargo-Build-System-Advanced", "Bai-15b-Testing-Documentation-Deep-Dive", "Bai-19-Unsafe-FFI"]
tags: [depth-pass, rust, ci, msrv, clippy, fuzzing, cargo-deny, cargo-fuzz]
---

# Bài 23c: CI, MSRV & Fuzzing — Kỷ luật Crate Engineering Cấp Production

> [!info] Phiên bản & phạm vi kiểm chứng
> Kiểm chứng 22/12/2026 với **cargo/rustc/clippy 1.97.0**, máy 2 core x86-64. Nhãn: `[chạy]` đã chạy ra kết quả như mô tả; `[đo]` số đo; `[nguồn]` đọc từ tài liệu chính thức (WebFetch, bản lưu có ghi ngày); `[chưa chạy]` chưa kiểm chứng ở môi trường này (không có GitHub Actions runner, không cài được toolchain 1.75 vì `static.rust-lang.org` bị chặn, chưa cài `cargo-deny`/`cargo-msrv`).

Chào Chuyên gia Java, Bài 23b đã cho bạn semver/feature/build profile — phần "viết Cargo.toml đúng". Bài này là phần "đảm bảo crate không âm thầm hỏng theo thời gian": CI pipeline, chính sách MSRV, và fuzzing — 3 thứ Maven/Gradle + JUnit không có tương đương trực tiếp vì Java không có UB (undefined behavior) và ABI theo compiler version như Rust.

**Mục tiêu:** hiểu MSRV được **thi hành bằng công cụ nào** (không phải cargo như bản cũ nói); viết pipeline CI không "xanh giả"; dùng `cargo-deny` với cấu hình **hiện hành**; chạy fuzzing thật và đọc được crash.
**Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b]], [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b]] (proptest, doctest), [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19]] (UB).

> [!warning] Đính chính so với bản 25/08/2026
> Nội dung cũ được giữ; các điểm sau đã sai/lỗi thời/gây "xanh giả":
> 1. **"`rust-version`… cargo sẽ CẢNH BÁO nếu code dùng feature mới hơn 1.75" — SAI.** Cargo **không** phân tích code. Đã chạy: `rust-version = "1.60"` + code dùng `Option::is_some_and` (1.70) và `LazyLock` (1.80) → `cargo build` **thành công, không cảnh báo**. Cargo chỉ **từ chối** khi *toolchain đang chạy* cũ hơn `rust-version`. Phát hiện API quá mới là việc của **`clippy::incompatible_msrv`** (bật mặc định, đọc `rust-version`) hoặc của một job CI build bằng đúng toolchain MSRV (§1).
> 2. **`cargo clippy -- -D warnings` "xanh giả":** mặc định chỉ lint **lib/bin, không lint test/example và không bật feature**. Đã chạy: lệnh mặc định trả `exit=0` dù code test và code sau `#[cfg(feature)]` đầy lỗi lint; thêm `--workspace --all-targets --all-features` thì bắt được (§2).
> 3. **`cargo doc --no-deps` "doctest + doc phải build được" — không chính xác:** `cargo doc` **không chạy doctest** (đó là `cargo test --doc`), và link rustdoc hỏng chỉ là *warning* trừ khi `RUSTDOCFLAGS="-D warnings"` (§2).
> 4. **`deny.toml` cũ đã lỗi thời:** `[advisories] vulnerability = "deny"` **đã bị xoá** (mọi advisory lỗ hổng luôn là error); `[licenses] deny = [...]` **đã bị xoá** (license không nằm trong `allow` mặc định bị từ chối) `[nguồn]` (§3).
> 5. **`actions/checkout@v4`** đã cũ: bản lưu của trang releases (lấy 10/11/2026) ghi major mới nhất là **v7** `[nguồn]`; hãy kiểm lại tag khi viết workflow (§2).
> 6. **Ma trận `[stable, beta, "1.75"]` chạy `clippy -D warnings` trên cả 3** → lint của beta/MSRV khác stable, tạo job đỏ vì lý do không liên quan code. Quy tắc: **fmt/clippy/doc chỉ trên stable**; MSRV/beta chỉ build+test (§2).
> 7. **Ví dụ "PDMS deploy Rust 1.75 → MSRV = 1.75"** không còn khớp: baseline của series là **1.97** và `edition = "2024"` đòi `rust-version ≥ 1.85` (đã chạy ở Bài 23b: `rust-version 1.75 is incompatible with the version (1.85.0) required by the specified edition (2024)`).
> 8. **Fuzzing "cần nightly":** `cargo-fuzz` chính thức dùng nightly, nhưng đã chạy được trên **stable 1.97.0 với `RUSTC_BOOTSTRAP=1`** vì toolchain stable có sẵn `librustc-stable_rt.asan.a` — chỉ nên dùng cách này khi không có nightly và hiểu đó là cơ chế *không được hỗ trợ chính thức* (§4).
> 9. `cargo install cargo-fuzz`/`cargo-deny` **biên dịch lâu** (cargo-fuzz ~8 phút trên 2 core `[đo]`): trong CI dùng binary dựng sẵn/cache, không `cargo install` mỗi lần.

---

## 1. MSRV (Minimum Supported Rust Version) — cam kết version thấp nhất

Không giống JVM (bytecode tương thích ngược rất tốt), Rust liên tục thêm syntax/API mới, và nếu crate của bạn dùng API mới nhất mà không khai báo, người dùng dùng Rust cũ hơn sẽ build lỗi mà không biết tại sao:

```toml
[package]
name = "pdms-core"
version = "1.2.0"
rust-version = "1.75" # MSRV — cargo sẽ CẢNH BÁO nếu bạn code dùng feature mới hơn 1.75
```

> [!bug] Đính chính câu chú thích trên (giữ để đối chiếu)
> ~~"cargo sẽ CẢNH BÁO nếu bạn code dùng feature mới hơn 1.75"~~ → **`rust-version` là lời khai báo, không phải bộ kiểm tra code.**

### 1.1 Ai thi hành MSRV? — đã chạy `[chạy]`

```mermaid
flowchart TD
    RV["rust-version trong Cargo.toml"] --> C1["cargo (khi build)<br/>chỉ so với TOOLCHAIN đang chạy"]
    RV --> C2["resolver = 3<br/>chọn phiên bản dependency tương thích (Bài 23b)"]
    RV --> C3["clippy::incompatible_msrv<br/>cảnh báo item stable từ version cao hơn MSRV"]
    RV --> C4["job CI build bằng đúng toolchain MSRV<br/>(bằng chứng cuối cùng)"]
```

Thử crate `rust-version = "1.60"` với toolchain 1.97.0:

| Công cụ | Kết quả |
|---|---|
| `cargo build` (code dùng `Option::is_some_and`, `LazyLock`) | **Thành công, không cảnh báo** (`Finished … 0.40s`) |
| `cargo clippy` | `warning: current MSRV (Minimum Supported Rust Version) is 1.60.0 but this item is stable since 1.70.0` (cho `is_some_and`) và `… since 1.80.0` (cho `LazyLock`); `#[warn(clippy::incompatible_msrv)] on by default` |
| `clippy.toml` có `msrv = "1.60"` | cùng kết quả (cấu hình riêng cho clippy, hữu ích nếu muốn khác `rust-version`) |
| `rust-version = "1.99"` trên rustc 1.97.0 | `error: rustc 1.97.0 is not supported by the following package` |

> [!important] Kết luận
> Muốn MSRV **có ý nghĩa**: (a) bật `clippy` trong CI (bắt API quá mới), **và** (b) có một job build+test bằng *đúng toolchain MSRV* (ví dụ `1.85`). Chỉ khai báo `rust-version` mà không có (b) là **khai báo không được kiểm chứng**. Job (b) `[chưa chạy]` ở phiên này vì không tải được toolchain cũ.

### 1.2 Công cụ tìm/kiểm MSRV
```bash
cargo install cargo-msrv
cargo msrv find     # tự động dò MSRV thật sự của crate bằng cách build thử nhiều version
cargo msrv verify   # kiểm tra rust-version khai báo có đúng không, dùng trong CI
```
`[chưa chạy]` (chưa cài `cargo-msrv`; nó cần tải nhiều toolchain). Thay thế đơn giản: job CI `cargo +1.85 check --all-features` trên toolchain đã cố định.

### 1.3 Chính sách phổ biến
"N-2" (hỗ trợ 2 minor version release gần nhất; Rust phát hành **mỗi 6 tuần**, nên N-2 ≈ 12 tuần) hoặc pin cứng theo version dùng trong production. Ví dụ bản cũ nói "PDMS deploy Rust 1.75 → MSRV = 1.75" — với baseline hiện nay (**1.97**) và Edition 2024, MSRV tối thiểu có thể là `1.85`; còn nếu hạ tầng buộc ở `1.75` thì phải ở **edition 2021** (xem [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b]] §1.4). Với **ứng dụng** (service PDMS), MSRV ít quan trọng hơn *toolchain pin*: dùng `rust-toolchain.toml` (`channel = "1.97.0"`) để mọi dev/CI/image cùng một compiler `[chưa chạy]`.

### 1.4 Java mapping
`<maven.compiler.release>` + `maven-enforcer-plugin` (`requireJavaVersion`) ≈ `rust-version` + job MSRV. Khác biệt: Java có `--release N` **chặn API** của JDK mới hơn lúc compile; Rust **không có** cờ tương đương — chỉ có lint (`incompatible_msrv`) và CI.

---

## 2. CI Pipeline — GitHub Actions cho Rust

Khác Maven (thường chỉ cần `mvn test`), CI Rust chuẩn cần chạy NHIỀU kiểm tra riêng biệt vì mỗi cái bắt một loại lỗi khác nhau.

### 2.1 Bản cũ (giữ nguyên để đối chiếu)

```yaml
# .github/workflows/ci.yml
name: CI
on: [push, pull_request]

jobs:
  test:
    strategy:
      matrix:
        rust: [stable, beta, "1.75"] # test cả MSRV lẫn version mới nhất
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@master
        with:
          toolchain: ${{ matrix.rust }}
          components: clippy, rustfmt
      - run: cargo fmt --check          # format sai -> fail, không tự sửa trong CI
      - run: cargo clippy -- -D warnings # lint sai -> fail (biến warning thành error)
      - run: cargo test --all-features
      - run: cargo doc --no-deps        # doctest + doc phải build được (liên hệ Bài 15b)

  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cargo install cargo-deny
      - run: cargo deny check           # license + security advisory + duplicate deps
```

**`cargo fmt --check` và `cargo clippy -- -D warnings`** là 2 gate gần như bắt buộc trong mọi team Rust nghiêm túc — tương đương checkstyle/spotbugs trong Java CI, nhưng compiler-integrated nên bắt được nhiều hơn (clippy có hơn 700 lint rule, nhiều cái phát hiện logic bug thật, không chỉ style).

### 2.2 Vì sao bản cũ có thể "xanh giả" — đã chạy `[chạy]`

Crate thử có: lỗi lint trong `#[cfg(test)]`, lỗi lint sau `#[cfg(feature = "extra")]`, link rustdoc hỏng, code chưa format.

| Lệnh | Kết quả thật |
|---|---|
| `cargo clippy -- -D warnings` | **`exit=0` — không báo gì** (bỏ qua test và feature `extra`) |
| `cargo clippy --all-targets --all-features -- -D warnings` | `error: length comparison to zero`, `error: unnecessary map of the identity function`, `error: items after a test module` → **fail đúng** |
| `cargo doc --no-deps` | chỉ `warning: unresolved link to khong_ton_tai` / `Foo`; **không fail** |
| `RUSTDOCFLAGS="-D warnings" cargo doc --no-deps` | `error: unresolved link …` → fail đúng |
| `cargo fmt --check` | in diff (`-pub fn a(x: i32) -> i32 { if … }` / `+pub fn a… {\n    if …\n}`) và **`exit=1`** |

> [!bug] Pitfall: xanh giả
> Bốn lệnh mặc định "trông đủ" nhưng bỏ sót test, feature và rustdoc. Luôn thêm `--workspace --all-targets --all-features` cho clippy/test và `RUSTDOCFLAGS="-D warnings"` cho doc. Doctest chạy bằng `cargo test --doc` (nằm trong `cargo test` mặc định, **không** trong `cargo doc`).

### 2.3 Bản đề xuất (cấu trúc đúng; chưa chạy trên runner thật `[chưa chạy]`)

```yaml
name: CI
on: { push: { branches: [main] }, pull_request: {} }
env:
  CARGO_TERM_COLOR: always
  RUSTFLAGS: "-D warnings"            # biến mọi warning của rustc thành lỗi (kể cả build)
  RUSTDOCFLAGS: "-D warnings"         # link rustdoc hỏng → lỗi

jobs:
  lint:                               # CHỈ stable
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7                       # kiểm lại tag mới nhất khi viết [nguồn]
      - uses: dtolnay/rust-toolchain@stable
        with: { components: "clippy, rustfmt" }
      - run: cargo fmt --all --check
      - run: cargo clippy --workspace --all-targets --all-features --locked
      - run: cargo doc --workspace --no-deps --all-features --locked

  test:
    strategy:
      matrix:
        toolchain: [stable, beta, "1.85"]               # 1.85 = MSRV
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: dtolnay/rust-toolchain@master
        with: { toolchain: "${{ matrix.toolchain }}" }
      - run: cargo test --workspace --all-features --locked

  deny:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: EmbarkStudios/cargo-deny-action@v2        # binary dựng sẵn, không biên dịch lại
```

Ghi chú: `--locked` làm CI **fail nếu `Cargo.lock` cần đổi** (đảm bảo build tái lập, xem Bài 23b §1.3). `RUSTFLAGS="-D warnings"` ở `env` gộp vào mọi bước nhưng **đổi fingerprint** của cache (build lại toàn bộ khi bật/tắt) và `-D warnings` trên beta có thể đỏ vì lint mới — nên chỉ áp ở job stable nếu bạn dùng ma trận. `Swatinem/rust-cache` thường được dùng để cache `target/` `[nguồn: thực hành phổ biến, chưa kiểm]`.

> [!tip] Java mapping
> `lint` ≈ Checkstyle+SpotBugs+`javadoc -Xdoclint`; `test` ma trận ≈ Maven + JDK matrix; `deny` ≈ OWASP Dependency-Check. Khác: Rust lint nằm *trong compiler toolchain*, nên đảm bảo cùng phiên bản clippy với rustc bạn pin.

---

## 3. `cargo-deny` — Audit License & Security

Bản cũ (giữ để đối chiếu — **đã lỗi thời**):

```toml
# deny.toml
[licenses]
allow = ["MIT", "Apache-2.0", "BSD-3-Clause"]
deny = ["GPL-3.0"] # chặn dependency có license không phù hợp dùng trong sản phẩm thương mại

[advisories]
vulnerability = "deny" # fail CI nếu có dependency với CVE đã biết (từ RustSec advisory database)

[bans]
multiple-versions = "warn" # cảnh báo khi 2 version khác nhau của cùng 1 crate cùng tồn tại trong dependency tree
```

> [!bug] Đính chính theo tài liệu cargo-deny hiện hành `[nguồn]` (trang lưu 22/12/2026)
> - `[advisories] vulnerability` **đã bị xoá**: *mọi advisory lỗ hổng luôn phát lỗi*; `notice` cũng đã xoá; `severity-threshold` đã xoá.
> - Còn lại: `unmaintained` (`all`/`workspace` — mặc định/`transitive`/`none`), `unsound`, `yanked`, `ignore` (có `expiry`), `db-urls`, `maximum-db-staleness`, …
> - `[licenses] deny` **đã bị xoá**: license không có trong `allow` **mặc định bị từ chối**; `unlicensed`, `copyleft`, `default`, `allow-osi-fsf-free` cũng đã xoá (đặt vào sẽ **lỗi**). Còn: `allow`, `exceptions`, `clarify`, `confidence-threshold`, `private`, …
> - `[bans] multiple-versions = "warn"` vẫn là tuỳ chọn hợp lệ theo tài liệu cũ; `[chưa chạy]` chưa kiểm bằng binary ở phiên này.

Cấu hình tương đương, theo cú pháp hiện hành `[nguồn]`, chưa chạy `[chưa chạy]`:

```toml
# deny.toml
[advisories]
unmaintained = "workspace"     # chỉ fail với crate trực tiếp của workspace
unsound = "all"
yanked = "deny"
ignore = [ ]                   # ví dụ { id = "RUSTSEC-xxxx-xxxx", reason = "…", } khi chấp nhận rủi ro có thời hạn

[licenses]
allow = ["MIT", "Apache-2.0", "BSD-3-Clause", "Unicode-3.0"]   # mọi thứ khác bị từ chối (GPL-3.0 tự bị chặn)

[bans]
multiple-versions = "warn"
```

Tương đương OWASP Dependency-Check hoặc Snyk trong thế giới Java/Maven, nhưng tích hợp thẳng vào `cargo` workflow. Cơ sở dữ liệu advisory (RustSec) cần mạng; `cargo audit` là lựa chọn nhẹ hơn chỉ cho advisory `[chưa chạy]`.

---

## 4. Fuzzing — `cargo-fuzz`, khác property-testing (Bài 15b) như thế nào

Bài 15b đã có `proptest` — sinh input ngẫu nhiên theo **kiểu dữ liệu Rust có cấu trúc** (`Vec<i32>`, struct...) để kiểm property bạn tự định nghĩa. Fuzzing khác: sinh **byte ngẫu nhiên vô nghĩa** (không quan tâm cấu trúc) và feed thẳng vào hàm parse/deserialize của bạn, mục tiêu là tìm **panic hoặc crash**, không kiểm property logic. Điểm khác quan trọng: fuzzer (libFuzzer) **dẫn đường bằng độ phủ code (coverage-guided)** — nó giữ lại input nào chạm nhánh mới và đột biến từ đó, nên tìm được lỗi nằm sau nhiều điều kiện mà random thuần gần như không bao giờ chạm.

```bash
cargo install cargo-fuzz
cargo fuzz init
```

```rust
// fuzz/fuzz_targets/parse_config.rs
#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    // Fuzzer feed hàng triệu tổ hợp byte ngẫu nhiên vào đây
    if let Ok(s) = std::str::from_utf8(data) {
        let _ = pdms_core::parse_config(s); // mục tiêu: không bao giờ panic/crash, kể cả input rác
    }
});
```

```bash
cargo fuzz run parse_config           # chạy liên tục tới khi tìm crash hoặc bạn dừng
cargo fuzz run parse_config -- -max_total_time=300  # giới hạn 5 phút, dùng trong CI nightly
```

### 4.1 Chạy thật — từ lỗi tới sửa `[chạy]`

Hàm đối tượng (cố ý có lỗi — kiểu lỗi **rất hay gặp** khi parse text):

```rust
pub fn parse_config(s: &str) -> Result<Vec<(String, u8)>, String> {
    let mut out = Vec::new();
    for line in s.lines() {
        if line.len() >= 3 && &line[..3] == "###" { continue; }   // ← cắt BYTE, không phải ký tự
        let (k, v) = line.split_once('=').ok_or("thiếu '='")?;
        let v: u8 = v.trim().parse().map_err(|e| format!("{e}"))?;
        out.push((k.trim().to_string(), v));
    }
    Ok(out)
}
```

Cài đặt: `cargo install cargo-fuzz --locked` mất **~8 phút** trên 2 core `[đo]`; `cargo fuzz init` tạo thư mục `fuzz/` (crate riêng, có `fuzz_targets/` và sau này `corpus/`, `artifacts/`). Trên stable 1.97.0 dùng `RUSTC_BOOTSTRAP=1` (xem đính chính #8).

**Bước 1 — chạy fuzzer:** chỉ sau **~170 lần thực thi** (vài giây) nó dừng với crash:

```
thread '<unnamed>' panicked at src/lib.rs:5:36:
end byte index 3 is not a char boundary; it is inside 'Ά' (bytes 2..4 of string)
==…== ERROR: libFuzzer: deadly signal
artifact: fuzz/artifacts/fuzz_target_1/crash-6b3a8908…
```

**Bước 2 — tái hiện** bằng chính file artifact: `cargo fuzz run <target> fuzz/artifacts/<target>/crash-…` → panic lặp lại ngay. **Bước 3 — thu nhỏ:** `cargo fuzz tmin <target> <artifact>` → input **4 byte** `[61, 54, 206, 134]` = `"=6Ά"` (`cargo fuzz fmt` in dạng mảng byte để dán vào unit test).

**Bước 4 — viết test hồi quy + sửa:**

```rust
#[test]
fn regression_multibyte_prefix() { let _ = parse_config("=6\u{386}"); }   // input thu nhỏ từ fuzzer
// Sửa: so sánh theo prefix, không cắt byte
if line.starts_with("###") { continue; }
```

**Bước 5 — chạy lại 60 giây:** `Done 2111177 runs in 61 second(s)` (~**34 600 exec/s**, corpus 294 mẫu, rss ~522 MB), **không còn crash**; chạy lại input thu nhỏ trên code đã sửa: `Executed … in 0 ms` (không panic).

> [!bug] Pitfall (đã thấy): lọc `from_utf8` làm phí input
> `if let Ok(s) = std::str::from_utf8(data)` bỏ phần lớn input byte ngẫu nhiên. Hiệu quả hơn: dùng `String::from_utf8_lossy(data)` hoặc crate `arbitrary` để sinh kiểu có cấu trúc (`#[derive(Arbitrary)]`) `[chưa chạy]` — nhưng chú ý lossy sẽ **che** lỗi liên quan UTF-8 không hợp lệ nếu hàm thật nhận `&[u8]`.

### 4.2 Khi nào cần fuzzing thật sự
Bất kỳ hàm nào parse input **không tin cậy** (file upload, network payload, config từ bên ngoài) — đây chính xác là nhóm chức năng dễ có lỗi bảo mật nhất (buffer over-read, panic-based DoS, integer overflow dẫn tới UB nếu có unsafe — liên hệ Bài 19). Fuzzing không thay thế unit test/proptest — nó là lớp phòng thủ thứ 3, chuyên tìm edge case bạn không thể nghĩ ra bằng tay.

Trong CI: chạy fuzz **theo lịch** (nightly/weekly) với `-max_total_time` và **commit corpus/artifact** làm test hồi quy; không chạy fuzz dài trong mỗi PR.

### 4.3 PDMS example
Các điểm vào nhận dữ liệu không tin cậy của PDMS: **file Excel/CSV import** (xem [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c]] cho xử lý chuỗi/số), tên tệp/đường dẫn tài liệu, payload JSON/Kafka. Ưu tiên đặt fuzz target cho parser CSV/ngày/số tiền; chạy `cargo fuzz` hàng đêm.

### 4.4 Java mapping
Jazzer/JQF tương đương nhưng ít phổ biến; JUnit không có. Khác biệt: ở Java lỗi kiểu "cắt chuỗi sai" sinh `StringIndexOutOfBoundsException` (bắt được), ở Rust là `panic` (có thể abort cả process, nhất là khi `panic = "abort"`, xem Bài 23b §3.3) — fuzz tìm chúng *trước* production.

---

## 5. Pitfall tổng hợp

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | Tin rằng `rust-version` chặn API mới | Cargo không phân tích code | `clippy::incompatible_msrv` + job build bằng toolchain MSRV |
| 2 | CI xanh nhưng test/feature có lỗi lint | `cargo clippy` mặc định chỉ lint lib/bin, không bật feature | `--workspace --all-targets --all-features` |
| 3 | Link doc hỏng vẫn qua CI | rustdoc chỉ warning | `RUSTDOCFLAGS="-D warnings"` |
| 4 | Tưởng doctest chạy trong `cargo doc` | Doctest nằm ở `cargo test --doc` | Giữ `cargo test` trong CI |
| 5 | Job beta/MSRV đỏ vì lint mới | Chạy clippy `-D warnings` trên mọi toolchain | Lint chỉ trên stable |
| 6 | `deny.toml` lỗi khi chạy | Khoá đã xoá (`vulnerability`, `licenses.deny`…) | Cấu hình hiện hành (§3) |
| 7 | CI chậm vì `cargo install` | Biên dịch tool mỗi lần | Binary dựng sẵn/cache |
| 8 | `rust-version 1.75` + `edition 2024` lỗi | Edition 2024 cần ≥ 1.85 | Nâng MSRV hoặc dùng edition 2021 |
| 9 | Fuzzer không chạy trên stable | Cần nightly | Cài nightly, hoặc `RUSTC_BOOTSTRAP=1` (không chính thức) |
| 10 | Panic "not a char boundary" | Cắt `&s[..n]` theo byte | `starts_with`, `char_indices`, `get(..n)` |

---

## 6. Cheat Sheet

| Nhu cầu | Java/Maven | Rust |
|---|---|---|
| Cam kết version thấp nhất hỗ trợ | `<source>/<target>`, `maven-enforcer` | `rust-version` + clippy `incompatible_msrv` + job CI MSRV |
| CI test đa version | Maven + matrix CI | GitHub Actions matrix (stable/beta/MSRV) |
| Lint gate | Checkstyle, SpotBugs | `cargo clippy --workspace --all-targets --all-features` (+`-D warnings`) |
| Format gate | Spotless | `cargo fmt --all --check` |
| Audit license/CVE dependency | OWASP Dependency-Check, Snyk | `cargo-deny` (cấu hình hiện hành §3), `cargo audit` |
| Tìm crash bằng input ngẫu nhiên | JQF, Jazzer | `cargo-fuzz` (+ `tmin`, `fmt`, corpus) |

---

## 7. Bài tập (3 mức)

**Mức 1 — Nhớ**
1. `rust-version` có ngăn bạn dùng API mới hơn MSRV không? Công cụ nào mới ngăn/cảnh báo?
2. Kể tên 3 cờ khiến `cargo clippy` lint nhiều hơn mặc định.
3. `cargo doc` có chạy doctest không?

**Mức 2 — Hiểu**
4. Giải thích vì sao nên chạy clippy chỉ trên stable còn MSRV/beta chỉ build+test.
5. `vulnerability = "deny"` bị xoá khỏi `cargo-deny` — hành vi mặc định hiện giờ là gì?
6. Vì sao fuzzer tìm được lỗi `"=6Ά"` sau ~170 lần chạy trong khi sinh chuỗi ngẫu nhiên thuần có thể mất rất lâu? (gợi ý: coverage-guided.)

**Mức 3 — Áp dụng**
7. Thêm `rust-version` vào crate demo; chứng minh `cargo build` **không** báo gì khi dùng API mới hơn MSRV nhưng `cargo clippy` báo `incompatible_msrv`. Sau đó cài `cargo-msrv` và so kết quả `cargo msrv find`.
8. Viết `.github/workflows/ci.yml` theo §2.3 cho crate demo; cố ý đưa vào lỗi trong `#[cfg(test)]`, trong code sau feature, và link rustdoc hỏng; xác nhận CI **đỏ** cả ba (và `cargo clippy` trần thì xanh).
9. Viết fuzz target cho parser CSV (từ [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b]]/Bài 4c) có lỗi cố ý; chạy `cargo fuzz run`, `tmin`, viết test hồi quy bằng input thu nhỏ, sửa lỗi, chạy lại 60 giây.
10. (Thêm) Viết `deny.toml` theo §3 và chạy `cargo deny check`; ghi lại cảnh báo/lỗi nhận được.

> [!hint]- Gợi ý (mở khi bị kẹt)
> - (7) Clippy đọc `rust-version` từ `Cargo.toml`; có thể ghi đè bằng `clippy.toml` (`msrv = "…"`).
> - (8) Với clippy chỉ cần `--all-targets --all-features`; `cargo fmt --check` trả exit 1 khi cần định dạng lại.
> - (9) Artifact nằm ở `fuzz/artifacts/<target>/crash-…`; `cargo fuzz fmt` in dạng mảng byte.

**Tự kiểm tra:**
- [ ] Tôi biết cargo chỉ so `rust-version` với toolchain đang chạy, còn API quá mới do clippy/CI bắt.
- [ ] Tôi viết được CI không "xanh giả" (scope + feature + rustdoc).
- [ ] Tôi dùng cấu hình `cargo-deny` hiện hành, không dùng khoá đã xoá.
- [ ] Tôi chạy được vòng fuzz: run → artifact → tmin → test hồi quy → sửa → chạy lại.
- [ ] Tôi biết fuzz nên chạy theo lịch, không chạy dài trên mỗi PR.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-23b-Cargo-Build-System-Advanced|Bài 23b: Cargo build system]] ← trước (MSRV-aware resolver)
- [[Rust-Zero-To-Hero/Bai-23-Workspace-Architecture|Bài 23: Workspace]]
- [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b: proptest, doctest]]
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: UB, unsafe]]
- [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency|Bài 22: loom/Miri cho code lock-free]]
- [[Rust-Zero-To-Hero/Bai-24-Axum-Advanced|Bài 24: Axum nâng cao]] → tiếp theo (Wave 4)
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]

---
*Nhãn xác minh: `[chạy]` đã chạy với cargo/clippy/cargo-fuzz trên máy 2 core; `[đo]` số đo; `[nguồn]` tài liệu chính thức (bản lưu có ghi ngày); `[chưa chạy]` GitHub runner, cargo-deny, cargo-msrv, toolchain MSRV, `arbitrary`.*
