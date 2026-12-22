---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, macros, macro_rules, proc-macro, derive, syn, quote, edition-2024]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]]", "[[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b]]", "[[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18]]"]
---

# Bài 20: Macro System — Code Sinh Ra Code

> [!info] Phiên bản & kiểm chứng
> - **Biên dịch và chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): `macro_rules!` (12 thí nghiệm, gồm cả lỗi cố ý), một workspace proc-macro dùng **syn 3.0.10 / quote 1.0.47 / proc-macro2 1.0.107** (derive, attribute, helper attribute, `syn::Error`), ứng dụng `tokio 1.55.0` + `thiserror 2.0.21` + `tracing`, `trybuild 1.0.128`, và **mở rộng macro thật** bằng `RUSTC_BOOTSTRAP=1 cargo rustc -- -Zunpretty=expanded`.
> - **Chưa chạy:** `cargo-expand 1.0.130` (chưa cài; dùng lệnh `-Zunpretty` tương đương), `darling 0.24.1`, `proc-macro-error2 2.0.1`, `macro_rules_attribute 0.2.3` (chỉ tra phiên bản), `sqlx::query!` (cần DB — xem [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]]).
> - Chi phí biên dịch của macro: **chưa đo** trong bài này.

> [!abstract] Sau bài này bạn làm được
> 1. Viết `macro_rules!` đúng (lặp, dấu phẩy cuối, đệ quy, `$crate`) và đọc được lỗi khi nó sai.
> 2. Viết proc-macro **derive / attribute** hoàn chỉnh: giữ chữ ký hàm, hỗ trợ generics, báo lỗi có `span`, có thuộc tính phụ (`#[builder(default)]`).
> 3. Hiểu chính xác macro hoạt động trên cái gì (token, không phải AST), hygiene bảo vệ gì và **không** bảo vệ gì.
> 4. Xem được code sau khi mở rộng và test proc-macro bằng `trybuild`.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau **sai hoặc không biên dịch**:
> 1. **"Rust macros operate trên AST" — chưa chính xác.** `macro_rules!` làm việc trên **token tree**; proc-macro nhận/trả **`TokenStream`**. AST chỉ có khi *bạn* gọi `syn` để parse (§3.1).
> 2. **Mọi `let gen = quote! {…}` trong bản cũ KHÔNG biên dịch ở Edition 2024:** `error: expected identifier, found reserved keyword `gen``. Đổi tên (`expanded`) hoặc `r#gen` (§3.2).
> 3. **Derive `Builder` cũ có 3 lỗi biên dịch + thiếu chức năng:** (a) không `use quote::format_ident`; (b) `#(#(#fields.ident)?: None,)*` ⇒ `E0277: repetition contains no interpolated value that is an iterator`; (c) sau khi sửa vẫn **không có `build()`**, không hỗ trợ generics/visibility, và dùng `panic!` ⇒ thông báo mơ hồ `proc-macro derive panicked` (§3.3).
> 4. **Attribute `#[retry]` cũ chạy sai dù (sau khi sửa lỗi cú pháp) biên dịch được:** viết lại hàm thành `async fn #name()` — **mất tham số và kiểu trả về** ⇒ `E0425 cannot find value counter`, `E0308 expected (), found Result`, `E0061`. Ngoài ra `attr.to_string().parse()` mong manh (§3.4).
> 5. **`syn = "2"` → hiện là `syn 3.0`** (syn 2 vẫn còn dùng rộng rãi: `tokio-macros`, `thiserror` kéo syn 2.0.x). Với syn 3, `ItemFn` có field mới `modifiers` ⇒ destructure `ItemFn { attrs, vis, sig, block }` cho `E0027`; dùng `..` (§3.1).
> 6. **`cargo expand` mẫu cũ lỗi thời:** `#[derive(Debug)]` hiện mở rộng thành `Formatter::debug_struct_field2_finish(f, "Point", "x", &self.x, "y", &&self.y)`, không phải chuỗi `.debug_struct().field().finish()`; `#[tokio::main]` dùng `.expect("Failed building the Runtime")`, không `.unwrap()` (§4).
> 7. **Ví dụ C `MAX(i++, j++)` mô tả sai:** *chỉ toán hạng thắng* bị tăng 2 lần (đo: `i=5,j=3` → `m=6, i=7, j=4`), không phải cả hai. `SQUARE(1+2)=5` đúng (§6).
> 8. **Hygiene chỉ bảo vệ biến cục bộ và nhãn (label)** — *item* (hàm, struct…) do macro sinh ra **không** hygienic: `generated()` gọi được từ bên ngoài (§6).
> 9. **`hashmap!` bản cũ đã hỗ trợ dấu phẩy cuối** (nhờ `$(,)?`) — bài tập 1 cũ yêu cầu thứ đã có; còn `my_vec!` thì **không** (E: `unexpected end of macro invocation`) (§2).
> 10. Bổ sung Edition 2024: fragment `expr` giờ khớp cả `const { … }` và `_`; dùng `expr_2021` để giữ hành vi cũ (§2.3).

> [!tip] Java analog (giữ từ bản cũ, tinh chỉnh)
> **APT + Lombok.** Nhưng macro Rust: không cần reflection, **không có overhead lúc chạy** (sinh mã lúc biên dịch), lỗi có `span` ngay tại chỗ dùng. Khác biệt lớn: APT/Lombok làm việc trên AST đã parse của `javac`; macro Rust nhận **token** thô trước khi có AST.

---

## 1. Bức tranh lớn

```mermaid
flowchart LR
    SRC["Mã nguồn"] --> TOK["Token<br/>(lexer)"]
    TOK --> EXP["Mở rộng macro<br/>macro_rules: khớp token tree<br/>proc-macro: TokenStream → TokenStream"]
    EXP --> AST["AST đầy đủ"]
    AST --> TC["Kiểm tra kiểu,<br/>borrow check…"]
    TC --> BIN["Mã máy"]
    style EXP fill:#ffd,stroke:#cc3
```

**Hệ quả:** macro chạy **trước** type-check ⇒ nó *không biết* kiểu của biểu thức (không có `if $x là i32`); nó chỉ thấy hình dạng token. Lỗi trong mã sinh ra được báo **sau** khi mở rộng (nên khó đọc nếu macro viết ẩu).

### Hai loại macro (giữ từ bản cũ)

```
Declarative (macro_rules!):
  Pattern matching trên token trees
  → Simple, trong cùng crate (hoặc #[macro_export])
  → Ví dụ: vec!, println!, assert_eq!

Procedural (proc-macro):
  Function nhận TokenStream, trả TokenStream
  → Powerful, cần crate riêng (proc-macro = true)
  → Ví dụ: #[derive(Serialize)], #[tokio::main], #[instrument]

Java analog:
  macro_rules!  ≈ không có gì gần giống
  proc-macro    ≈ Annotation Processor (APT) nhưng không cần reflection
```

---

## 2. Declarative Macros — `macro_rules!`

```rust
macro_rules! my_vec {
    () => { Vec::new() };                                   // Pattern 1: vec![]
    ($($x:expr),+) => {{                                    // Pattern 2: vec![1, 2, 3]
        let mut v = Vec::new();
        $( v.push($x); )+                                   // $x được expand cho mỗi element
        v
    }};
}
let empty: Vec<i32> = my_vec![];     // []        (đã chạy)
let nums  = my_vec![1, 2, 3, 4];     // [1,2,3,4] (đã chạy)
```

> [!bug] Bẫy: dấu phẩy cuối [chạy]
> `my_vec![1, 2, 3,]` ⇒
> ```text
> error: unexpected end of macro invocation
>   = note: missing tokens in macro arguments
> ```
> Sửa: `($($x:expr),+ $(,)?)`. Thói quen: **mọi macro lặp có dấu phẩy nên có `$(,)?`** (như `vec!`, `hashmap!` bên dưới).

### 2.1 Fragment specifiers

| Specifier | Khớp | Chạy? |
|---|---|---|
| `expr` | biểu thức: `1 + 2`, `"hello"`, `func()` | ✅ |
| `ident` | định danh: `foo`, `my_var` | ✅ |
| `ty` | kiểu: `i32`, `Vec<String>` | nguồn |
| `stmt` | câu lệnh `let x = 5;` | nguồn |
| `pat` | pattern: `Some(x)`, `(a, b)` | nguồn |
| `block` | `{ … }` | ✅ (`retry!`) |
| `tt` | **token tree** — bất kỳ token/nhóm nào | ✅ |
| `literal` | `42`, `"hello"` | nguồn |
| `path`, `vis`, `lifetime`, `item`, `meta`, `pat_param` | (bổ sung) đường dẫn, visibility, lifetime, item, nội dung attribute | nguồn (Rust Reference) |
| `expr_2021` | `expr` kiểu Edition ≤ 2021 (không khớp `const {}`/`_`) | ✅ |

**Quy tắc follow-set** [chạy]: sau `$e:expr` chỉ được là `=>`, `,`, `;`. Viết `($e:expr $f:expr)`:
```text
error: `$e:expr` is followed by `$f:expr`, which is not allowed for `expr` fragments
```
(Lý do: parser phải biết biểu thức kết thúc ở đâu.) Cần ngăn cách bằng `,`/`;`/`=>` hoặc dùng `tt`.

### 2.2 Ví dụ — HashMap builder macro

```rust
macro_rules! hashmap {
    ($($key:expr => $val:expr),* $(,)?) => {{
        let mut map = std::collections::HashMap::new();
        $( map.insert($key, $val); )*
        map
    }};
}
let config = hashmap! { "host" => "localhost", "port" => "5432", "dbname" => "pdms", };   // dấu phẩy cuối OK (đã chạy)
```
- Tương đương `Map.of(...)` trong Java; trong std Rust có sẵn `HashMap::from([("host","localhost"), …])` — macro chỉ đẹp hơn cú pháp.
- **Bẫy** [chạy]: `hashmap!{}` (rỗng) ⇒ `error[E0282]: type annotations needed for HashMap<_, _>` — khai báo `let m: HashMap<&str, i32> = hashmap!{};`.

### 2.3 Edition 2024: `expr` đổi hành vi [chạy]

```rust
macro_rules! show   { ($e:expr)      => { stringify!($e) }; }
macro_rules! show21 { ($e:expr_2021) => { stringify!($e) }; }
show!(const { 1 + 2 })     // "const { 1 + 2 }" ✅
show!(_)                   // "_"              ✅  (2024: expr khớp `_` và const block)
show21!(const { 1 + 2 })   // ❌ error: no rules expected keyword `const`
```
Macro cũ cần hành vi 2021 thì dùng `expr_2021`.

### 2.4 Ví dụ — retry macro [chạy]

```rust
macro_rules! retry {
    ($times:expr, $body:block) => {{
        let mut attempt = 0;
        loop {
            attempt += 1;
            let result = $body;                         // ★ $body được DÁN lại mỗi vòng
            if result.is_ok() || attempt >= $times { break result; }
            tracing::warn!(attempt, "Retrying...");
        }
    }};
}
```
Đo với hàm thất bại 2 lần đầu: `retry!(5, { flaky(&mut n) })` ⇒ `Ok(3)`, `n=3`; `retry!(2, …)` ⇒ `Err("fail 2")`, `m=2`. **Hygiene:** `attempt` trong macro **không** xung đột với biến `attempt = 100` của người gọi (`Ok(100)`).
Ở bản gốc, `retry!(3, { http_client.get(url).send().await })?` dùng `.await` trong khối — chỉ hợp lệ khi gọi trong ngữ cảnh `async`.

### 2.5 Kỹ thuật nâng cao (đã chạy)

**`$crate` — bắt buộc cho macro xuất khẩu** [chạy: 2 crate]:
```rust
// crate mlib
pub fn helper() -> &'static str { "helper của mlib" }
#[macro_export] macro_rules! good { () => { $crate::helper() }; }   // ✅ in "helper của mlib"
#[macro_export] macro_rules! bad  { () => { helper() }; }            // ❌ ở crate khác:
```
```text
error[E0425]: cannot find function `helper` in this scope
  = note: this error originates in the macro `mlib::bad`
```

**Thứ tự định nghĩa:** `macro_rules!` có phạm vi **theo thứ tự văn bản** [chạy]:
```text
error: cannot find macro `later` in this scope
  = help: consider moving the definition of `later` before this call
```
(`#[macro_export]`/`use` đường dẫn đổi quy tắc này cho phạm vi crate/module.)

**Đệ quy "tt-muncher"** [chạy]:
```rust
macro_rules! count { () => { 0usize }; ($head:tt $($tail:tt)*) => { 1usize + count!($($tail)*) }; }
count!(a b c d e)   // 5
```
Giới hạn đệ quy mặc định **128**: `count!` với 200 token ⇒ `error: recursion limit reached while expanding count!` — tăng bằng `#![recursion_limit = "256"]` hoặc viết lại không đệ quy.

**Báo lỗi có chủ đích:**
```rust
macro_rules! only_ident { ($i:ident) => { stringify!($i) }; ($($t:tt)*) => { compile_error!("only_ident! nhận đúng 1 ident") }; }
only_ident!(1 + 2)   // error: only_ident! nhận đúng 1 ident   (đã chạy)
```
Luôn có nhánh cuối `($($t:tt)*) => { compile_error!(…) }` thay cho lỗi "no rules expected the token…".

---

## 3. Procedural Macros — Ba Loại

```
1. Custom derive:   #[derive(MyTrait)]
2. Attribute macro: #[my_attribute]
3. Function-like:   my_macro!(...)
```

### 3.1 Setup — proc-macro cần crate riêng

```toml
# Cargo.toml của proc-macro crate:
[lib]
proc-macro = true

[dependencies]
syn = { version = "3", features = ["full"] }     # parse Rust → AST   (syn 2 vẫn dùng được: version = "2")
quote = "1"                                       # sinh Rust từ template
proc-macro2 = "1"                                 # TokenStream dùng được cả ngoài proc-macro
```
Quy tắc: crate `proc-macro = true` **chỉ export macro** (không export hàm/kiểu thường); nó chạy **trên máy build** như một chương trình.

> [!bug] syn 3: `ItemFn` có field mới
> ```rust
> let ItemFn { attrs, vis, sig, block } = f;      // ❌ E0027: pattern does not mention field `modifiers`
> let ItemFn { attrs, vis, sig, block, .. } = f;  // ✅
> ```
> (`modifiers: FnModifiers` — "non-exhaustive" — hiện chỉ chứa `defaultness`.) Hãy dùng `..` hoặc truy cập field.

### 3.2 Custom Derive — `#[derive(HelloWorld)]`

```rust
// proc-macro crate (src/lib.rs):
use proc_macro::TokenStream;
use quote::quote;
use syn::{parse_macro_input, DeriveInput};

#[proc_macro_derive(HelloWorld)]
pub fn hello_world_derive(input: TokenStream) -> TokenStream {
    let ast = parse_macro_input!(input as DeriveInput);
    let name = &ast.ident;
    let (ig, tg, wc) = ast.generics.split_for_impl();      // ★ hỗ trợ generics: struct Gen<T>(T)
    let expanded = quote! {                                 // ★ KHÔNG đặt tên `gen` (Edition 2024: từ khoá dành riêng)
        impl #ig HelloWorld for #name #tg #wc {
            fn hello_world() { println!("Hello, World! My name is {}", stringify!(#name)); }
        }
    };
    expanded.into()
}
```
```rust
// Crate dùng — trait HelloWorld phải CÓ SẴN trong phạm vi:
use my_derive::HelloWorld;        // import derive macro
trait HelloWorld { fn hello_world(); }      // (macro và trait cùng tên nằm ở namespace khác nhau — OK)
#[derive(HelloWorld)] struct MyStruct;
MyStruct::hello_world();          // "Hello, World! My name is MyStruct"   (đã chạy; Gen::<u8> cũng chạy)
```

> [!bug] `gen` là từ khoá dành riêng (Edition 2024) [chạy]
> ```text
> error: expected identifier, found reserved keyword `gen`
>   help: escape `gen` to use it as an identifier   → r#gen
> ```
> Bản cũ đặt tên `gen` ở **cả 3** macro — không biên dịch trên 2024 (biên dịch bình thường ở 2021: `let gen = 5` in `5`). Quy ước mới: `expanded`/`output`.

> [!note] Derive macro "ngầm giả định" trait có sẵn
> Nếu trait **không** được import mà chỉ import derive, rustc báo `E0404: expected trait, found derive macro HelloWorld` (đã gặp khi thử). Trong thực tế crate runtime định nghĩa trait và **re-export** derive cùng tên (`serde::Serialize` vừa là trait vừa là macro); mã sinh nên dùng đường dẫn tuyệt đối `::my_crate::HelloWorld`.

### 3.3 Builder derive — bản cũ hỏng, bản đúng

**Bản cũ (giữ nguyên để so sánh)** — 3 lỗi biên dịch [chạy]:

```rust
let builder_name = format_ident!("{}Builder", name);            // ❌ error: cannot find macro `format_ident` (thiếu import)
…
impl #name { pub fn builder() -> #builder_name {
    #builder_name { #(#(#fields.ident)?: None,)* } } }          // ❌ E0277: repetition contains no interpolated value that is an iterator
_ => panic!("Builder only works on structs"),                    // ⚠ "error: proc-macro derive panicked"
```
Sửa 2 lỗi đầu thì `Config::builder().host(..).port(..).build()` vẫn **`E0599: no method named build`** — bản cũ không có `build()`.

**Bản đúng** (chạy thật; hỗ trợ generics, visibility, `#[builder(default)]`, lỗi có span):

```rust
#[proc_macro_derive(Builder, attributes(builder))]        // ★ khai báo helper attribute
pub fn derive_builder(input: TokenStream) -> TokenStream {
    let ast = parse_macro_input!(input as DeriveInput);
    expand_builder(&ast).unwrap_or_else(syn::Error::into_compile_error).into()   // lỗi → compile_error!, KHÔNG panic
}

fn expand_builder(ast: &DeriveInput) -> syn::Result<proc_macro2::TokenStream> {
    let (name, vis) = (&ast.ident, &ast.vis);
    let builder_name = format_ident!("{}Builder", name);
    let fields = match &ast.data {
        Data::Struct(s) => match &s.fields {
            Fields::Named(n) => &n.named,
            other => return Err(Error::new_spanned(other, "Builder chỉ hỗ trợ struct có field đặt tên")),
        },
        Data::Enum(e)  => return Err(Error::new(e.enum_token.span, "Builder không hỗ trợ enum")),
        Data::Union(u) => return Err(Error::new(u.union_token.span, "Builder không hỗ trợ union")),
    };
    let (impl_g, ty_g, where_c) = ast.generics.split_for_impl();
    let (mut slots, mut setters, mut inits, mut builds) = (vec![], vec![], vec![], vec![]);
    for f in fields {
        let id = f.ident.as_ref().unwrap(); let ty = &f.ty;
        let mut use_default = false;
        for a in f.attrs.iter().filter(|a| a.path().is_ident("builder")) {
            a.parse_nested_meta(|m| {
                if m.path.is_ident("default") { use_default = true; Ok(()) }
                else { Err(m.error("thuộc tính builder không hợp lệ (chỉ hỗ trợ `default`)")) }
            })?;
        }
        slots.push(quote! { #id: ::core::option::Option<#ty> });
        setters.push(quote! { pub fn #id(mut self, v: #ty) -> Self { self.#id = ::core::option::Option::Some(v); self } });
        inits.push(quote! { #id: ::core::option::Option::None });
        builds.push(if use_default { quote! { #id: self.#id.unwrap_or_default() } }
            else { let msg = format!("thiếu field `{}`", id);
                   quote! { #id: self.#id.ok_or_else(|| ::std::string::String::from(#msg))? } });
    }
    Ok(quote! {
        #vis struct #builder_name #impl_g #where_c { #(#slots,)* }
        impl #impl_g #builder_name #ty_g #where_c {
            #(#setters)*
            pub fn build(self) -> ::core::result::Result<#name #ty_g, ::std::string::String> {
                ::core::result::Result::Ok(#name { #(#builds,)* })
            }
        }
        impl #impl_g #name #ty_g #where_c { pub fn builder() -> #builder_name #ty_g { #builder_name { #(#inits,)* } } }
    })
}
```
Kết quả chạy:
```text
Config::builder().host("localhost").port(5432).build()  → Ok(Config { host: "localhost", port: 5432, retries: 0 })   (retries nhờ #[builder(default)])
Config::builder().host("h").build()                     → Err("thiếu field `port`")
Wrapper::<i32>::builder().inner(7).label("x").build()   → Ok(Wrapper { inner: 7, label: "x" })   (generics + where)
```
**Thông báo lỗi** — so sánh `panic!` (cũ) với `syn::Error` (mới) [chạy]:

| | Thông báo |
|---|---|
| cũ: `panic!("Builder only works on structs")` | `error: proc-macro derive panicked … = help: message: Builder only works on structs` (trỏ vào `Builder` trong `#[derive]`) |
| mới: `Error::new(e.enum_token.span, …)` | `error: Builder không hỗ trợ enum` — **mũi tên trỏ đúng từ khoá `enum`** |
| helper sai: `#[builder(skip)]` | `error: thuộc tính builder không hợp lệ (chỉ hỗ trợ default)` — trỏ đúng vào `skip` |
| `#[builder(default)]` đặt ngoài derive | `error: cannot find attribute builder in this scope` + gợi ý "attribute that can be used by the derive macro Builder" |

> [!tip] Quy tắc vàng khi viết proc-macro
> - **Không `panic!`/`unwrap()`** với input người dùng — trả `syn::Error` (có `span`) và biến thành `compile_error!` bằng `into_compile_error()`.
> - Mã sinh dùng **đường dẫn tuyệt đối** (`::core::…`, `::std::…`, `::my_crate::…`) để không bị shadow bởi tên của người dùng.
> - `split_for_impl()` cho mọi derive có thể chạm generics.
> - Với nhiều thuộc tính phụ, dùng `darling 0.24.1` *(chưa chạy)*.

### 3.4 Attribute Macro — `#[retry(times = 3)]`

**Bản cũ (giữ để so sánh)** viết lại hàm thành `async fn #fn_name()` rồi dùng `async #fn_body.await` ⇒ [chạy] với hàm `async fn fetch_data(counter: &mut u32) -> Result<Data, Error>`:
```text
error[E0425]: cannot find value `counter` in this scope      ← tham số đã mất
error[E0308]: mismatched types … expected `()`, found `Result<Data, Error>`   ← kiểu trả về đã mất
error[E0061]: this function takes 0 arguments but 1 argument was supplied
```
Thêm: `attr.to_string().parse().unwrap_or(3)` nuốt lỗi âm thầm (`#[retry(abc)]` ⇒ 3 lần); `let mut function` thừa `mut`.

**Bản đúng** (giữ nguyên `attrs/vis/sig`, bọc *thân hàm*):
```rust
#[proc_macro_attribute]
pub fn retry(attr: TokenStream, item: TokenStream) -> TokenStream {
    let mut times: usize = 3;
    let parser = syn::meta::parser(|m| {
        if m.path.is_ident("times") { times = m.value()?.parse::<syn::LitInt>()?.base10_parse()?; Ok(()) }
        else { Err(m.error("tham số không hợp lệ; dùng #[retry(times = N)]")) }
    });
    parse_macro_input!(attr with parser);
    let f = parse_macro_input!(item as ItemFn);
    if f.sig.asyncness.is_none() {
        return Error::new_spanned(&f.sig, "#[retry] chỉ dùng cho `async fn`").into_compile_error().into();
    }
    let ItemFn { attrs, vis, sig, block, .. } = f;
    quote! {
        #(#attrs)* #vis #sig {
            let mut __attempt: usize = 0;
            loop {
                __attempt += 1;
                let __r = (async #block).await;      // `?`/`return` trong thân chỉ thoát khối async này
                if __r.is_ok() || __attempt >= #times { break __r; }
            }
        }
    }.into()
}
```
Kết quả [chạy]: `#[retry(times = 3)] async fn fetch_data(counter: &mut u32) -> Result<Data, Error>` ⇒ `Ok(Data)` sau **3** lần gọi; hàm dùng `?` bên trong với `#[retry(times = 5)]` ⇒ `Ok(3)`, đúng 3 lần gọi (mỗi lần `?` chỉ kết thúc *một lần thử*). Lỗi cố ý:
| Dùng sai | Thông báo (đã chạy) |
|---|---|
| `#[retry]` trên `fn` thường | `#[retry] chỉ dùng cho async fn` (trỏ vào chữ ký) |
| `#[retry(count = 3)]` | `tham số không hợp lệ; dùng #[retry(times = N)]` (trỏ vào `count`) |
| `async fn f() -> i32` | `E0599: no method named is_ok found for type {integer}` **trỏ vào attribute** — thông báo thuần "hậu mở rộng", khó hiểu; cải thiện bằng cách kiểm tra kiểu trả về (`sig.output`) trong macro |

> [!warning] Giới hạn của `#[retry]` kiểu này
> - **Thân hàm được chạy lại**: có tác dụng phụ không idempotent (ghi DB, gửi mail) ⇒ chỉ retry thao tác idempotent.
> - Không có **backoff**/jitter/giới hạn thời gian; trong thực tế dùng `tower` retry hoặc `backon` (Bài 35 Resilience).
> - Tham số `&mut` được *reborrow* qua các lần thử (OK ở ví dụ); tham số bị **move** vào khối `async` sẽ không dùng lại được ở lần thử sau.

### 3.5 Bài tập 3 của bản cũ: `#[log_calls]` [chạy]

```rust
#[proc_macro_attribute]
pub fn log_calls(_attr: TokenStream, item: TokenStream) -> TokenStream {
    let mut f = parse_macro_input!(item as ItemFn);
    let name = f.sig.ident.to_string();
    let log: syn::Stmt = syn::parse_quote! { ::tracing::info!("calling {}", #name); };
    f.block.stmts.insert(0, log);
    quote!(#f).into()
}
#[log_calls] fn add(a: i32, b: i32) -> i32 { a + b }      // in "INFO calling add" rồi trả 5
```
(Crate dùng macro phải có dependency `tracing` — mã sinh tham chiếu `::tracing`; cách tốt hơn: re-export `tracing` từ crate runtime và dùng `::my_runtime::__private::tracing`.)

### 3.6 Test proc-macro bằng `trybuild` [chạy]

```rust
// tests/ui_test.rs
#[test] fn ui() { let t = trybuild::TestCases::new(); t.compile_fail("tests/ui/*.rs"); t.pass("tests/pass/*.rs"); }
```
`tests/ui/builder_enum.rs` là `#[derive(Builder)] enum E { A }`. **Lần chạy đầu `FAILS` có chủ đích** (giống insta, Bài 15b): `successfully created new stderr files for 1 test cases`, tạo `wip/builder_enum.stderr`; xem lại, **copy sang `tests/ui/`** rồi chạy lại ⇒ `test tests/ui/builder_enum.rs [should fail to compile] ... ok`, `builder_ok.rs [should pass] ... ok`.

```text
error: Builder không hỗ trợ enum
 --> tests/ui/builder_enum.rs:3:1
  |
3 | enum E { A }
  | ^^^^
```
(Snapshot bám theo thông báo rustc nên đổi khi nâng toolchain — pin `rust-toolchain.toml`, Bài 23c.)

---

## 4. Xem macro output (`cargo expand` và lựa chọn thay thế)

```bash
cargo install cargo-expand       # [chưa chạy] — 1.0.130; cần toolchain nightly hoặc RUSTC_BOOTSTRAP
cargo expand                     # mở rộng cả crate
cargo expand my_module           # chỉ một module
```
**Cách đã chạy** (không cần cài gì, dùng được trên stable bằng `RUSTC_BOOTSTRAP`):
```bash
RUSTC_BOOTSTRAP=1 cargo rustc -q -- -Zunpretty=expanded > expanded.rs
```
> [!warning] `RUSTC_BOOTSTRAP=1` chỉ để **khám phá** cục bộ; không đưa vào CI/build sản phẩm (nó mở khoá tính năng nightly trên stable).

Dùng để: debug macro sai, hiểu `#[derive(Serialize)]` sinh gì, kiểm tra mã sinh. Kết quả thật (Rust 1.97):

```rust
// Input:  #[derive(Debug)] struct Point { x: i32, y: i32 }
#[automatically_derived]
impl ::core::fmt::Debug for Point {
    #[inline]
    fn fmt(&self, f: &mut ::core::fmt::Formatter) -> ::core::fmt::Result {
        ::core::fmt::Formatter::debug_struct_field2_finish(f, "Point", "x", &self.x, "y", &&self.y)
    }
}
```
> [!bug] Đính chính: bản cũ vẽ `.debug_struct("Point").field("x", …).field("y", …).finish()`; rustc hiện sinh các biến thể `debug_struct_fieldN_finish` (gộp thành 1 lời gọi để giảm kích thước mã). **Hành vi như nhau, mã khác** — nên đừng "học thuộc" output của expand.

---

## 5. Macro thường gặp trong Web Stack — expansion thật

```rust
// tokio::main — attribute macro (đã expand trên tokio 1.55.0)
#[tokio::main] async fn main() { … }
// ⇒
fn main() {
    let body = async { … };
    let body = { if false { let _: &dyn ::core::future::Future<Output = ()> = &body; } body };   // kiểm tra Output
    use tokio::runtime::Builder;
    return Builder::new_multi_thread().enable_all().build()
        .expect("Failed building the Runtime")      // ★ expect, không phải unwrap
        .block_on(body);
}
```
```rust
// thiserror::Error — derive macro (thiserror 2.0.21). Thực tế sinh: impl Display (match từng variant, dùng `AsDisplay`),
// impl From<std::io::Error> for AppError (nhờ #[from]), impl std::error::Error (source() qua #[from]/#[source]).
#[derive(thiserror::Error, Debug)]
enum AppError {
    #[error("Not found: {0}")] NotFound(String),
    #[error("io: {0}")] Io(#[from] std::io::Error),
}
```
`tracing::instrument` (attribute — tạo span, ghi đối số), `sqlx::query!` (function-like — **kiểm tra SQL lúc biên dịch** bằng cách kết nối DB qua `DATABASE_URL` hoặc dùng dữ liệu `.sqlx/` offline; cột nullable thành `Option<T>`; *chưa chạy ở bài này*, xem Bài 12). Điểm chung: tất cả chỉ là `TokenStream → TokenStream`; bạn đọc được chúng bằng §4.

---

## 6. Macro Hygiene — Tại Sao Rust Macros An toàn Hơn C Macros

```c
// C macro — không hygienic
#define SQUARE(x) x * x
// SQUARE(1 + 2) = 1 + 2 * 1 + 2 = 5 (sai, muốn 9)           ← đã chạy: in 5

#define MAX(a, b) ((a) > (b) ? (a) : (b))
// MAX(i++, j++): toán hạng THẮNG được đánh giá 2 lần         ← đã chạy: i=5,j=3 → m=6, i=7, j=4
```
> [!bug] Đính chính: bản cũ viết "i và j bị increment 2 lần". Đo thật: chỉ **toán hạng thắng** (`i`) tăng 2 lần (`i=7`), `j` tăng 1 lần (`j=4`). Macro C dán *văn bản* nên đánh giá biểu thức nhiều lần; `macro_rules!` thì `$a:expr` là **một** biểu thức đã parse — nhưng nếu bạn viết `$a` hai lần trong thân, nó vẫn được *đánh giá hai lần*; gán vào biến tạm trước (`let a = $a;`) khi cần.

```rust
// Rust macro — hygienic với biến cục bộ
macro_rules! swap { ($a:ident, $b:ident) => { let temp = $a; $a = $b; $b = temp; }; }
let temp = "I am caller's temp"; let mut x = 1; let mut y = 2;
swap!(x, y);
println!("{}", temp);     // "I am caller's temp" — không bị override! (đã chạy; x=2, y=1)
```
Đặc biệt: `swap!(temp2, z)` với biến của người gọi **cũng tên `temp`-giống** vẫn đúng (`temp2=20, z=10`) — `temp` trong macro và `temp` của người gọi là hai biến khác nhau.

> [!warning] Hygiene có giới hạn [chạy]
> - **Chỉ** áp dụng cho biến cục bộ và nhãn (`'label`). **Item (hàm, struct, trait…) do macro sinh ra không hygienic**: `macro_rules! make_fn { () => { fn generated() -> i32 { 7 } } }` ⇒ `generated()` gọi được từ ngoài.
> - Macro **không** thấy biến của người gọi nếu không được truyền vào: `macro_rules! use_local { () => { x + 1 } }` rồi `let x = 1; use_local!()` ⇒ `error[E0425]: cannot find value x in this scope` (hygiene cũng chặn chiều ngược lại).
> - Proc-macro **không** hygienic mặc định (`quote!` dùng span `call_site`) ⇒ đặt tên biến tạm có tiền tố (`__attempt`) và dùng đường dẫn tuyệt đối.

---

## 7. Java vs Rust — Metaprogramming Comparison

| Feature | Java | Rust |
|---|---|---|
| Code generation | APT, Lombok | `macro_rules!`, proc-macro |
| Runtime reflection | `Class.getMethod()`, `Field.get()` | Không có — tất cả compile time |
| Boilerplate reduction | `@Data`, `@Builder` (Lombok) | `#[derive(Debug, Clone, Builder)]` |
| Overhead | Runtime reflection cost | Không có overhead lúc chạy (mã được sinh sẵn) |
| Error messages | Runtime StackTrace | Compile error có span (nếu viết `syn::Error`) |
| Type safety | Annotation strings | Token-level; mã sinh được type-check như mã tay |
| Debugging | Decompile `.class` | `cargo expand` / `-Zunpretty=expanded` |
| Phạm vi hoạt động | AST đã parse (javac) | **Token** trước parse (macro_rules: token tree; proc: `TokenStream`) |
| Hygiene | Lombok sinh code vào AST (không hygiene) | `macro_rules!` hygienic với biến cục bộ |

---

## 8. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Lỗi | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `unexpected end of macro invocation` | không cho phép dấu phẩy cuối | thêm `$(,)?` |
| 2 | `E0282 type annotations needed` với macro rỗng | `HashMap::new()` không có phần tử | chú thích kiểu |
| 3 | `$e:expr is followed by $f:expr…` | follow-set | thêm `,`/`;`/`=>` hoặc dùng `tt` |
| 4 | `cannot find macro … consider moving the definition` | `macro_rules!` theo thứ tự văn bản | định nghĩa trước chỗ dùng / `#[macro_export]` + `use` |
| 5 | `E0425 cannot find function helper` ở crate khác | thiếu `$crate::` | `$crate::helper()` |
| 6 | `recursion limit reached while expanding` | tt-muncher > 128 | `#![recursion_limit]` hoặc viết lại |
| 7 | `expected identifier, found reserved keyword gen` | Edition 2024 | đổi tên / `r#gen` |
| 8 | `cannot find macro format_ident` | thiếu `use quote::format_ident` | import |
| 9 | `E0277 repetition contains no interpolated value that is an iterator` | `#(...)*` không có biến lặp được | chuyển vào iterator: `let none_fields = fields.iter().map(...)` |
| 10 | `proc-macro derive panicked` | `panic!`/`unwrap` trong proc-macro | trả `syn::Error` + `into_compile_error()` |
| 11 | `E0027 pattern does not mention field modifiers` | syn 3 `ItemFn` | `..` |
| 12 | `E0425`/`E0308`/`E0061` sau `#[attr]` | attribute viết lại hàm, mất tham số/kiểu | giữ `attrs, vis, sig`, chỉ bọc `block` |
| 13 | `E0404 expected trait, found derive macro` | chỉ import derive, thiếu trait | định nghĩa/import trait cùng tên |
| 14 | `cannot find attribute builder` | dùng helper attribute ngoài derive | đặt trong struct có `#[derive(Builder)]`, khai báo `attributes(builder)` |
| 15 | test proc-macro `FAILED` lần đầu | trybuild tạo snapshot mới | duyệt `wip/*.stderr` → chép sang `tests/ui/` |

---

## 9. Hiệu năng & chi phí

- **Lúc chạy:** macro không thêm chi phí — mã sinh ra được tối ưu như mã viết tay (xem bản expand ở §4–5: chỉ là mã Rust thường).
- **Lúc biên dịch:** proc-macro là **chương trình riêng** chạy trong rustc; `syn` với feature `full` + nhiều derive làm build chậm hơn, và macro nặng tăng thời gian mở rộng — *chưa đo trong bài này*. Đo thật bằng `cargo build --timings`. Hạn chế `syn` `full` nếu chỉ cần `derive`.
- **Đệ quy `macro_rules!`** tối đa 128 mức mặc định (đã đo: 200 token ⇒ lỗi), tốn thời gian biên dịch tuyến tính-đến-bậc hai tuỳ kiểu muncher *(không đo)*.
- **Kích thước mã:** derive sinh nhiều mã cho mỗi kiểu (đặc biệt `serde`); đây là lý do `debug_struct_fieldN_finish` tồn tại.

## 10. Modern Rust note

- Edition 2024: `gen` là từ khoá; `expr` fragment khớp `const {}`/`_` (`expr_2021` để giữ cũ) — xem [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].
- Hệ sinh thái (tra phiên bản, chưa chạy): `darling 0.24.1` (parse attribute dạng struct), `proc-macro-error2 2.0.1` (cảnh báo/lỗi đẹp; thay `proc-macro-error` cũ), `macro_rules_attribute 0.2.3` (dùng `macro_rules!` như attribute/derive).
- `macro_rules!` "declarative macros 2.0" (`macro` keyword) **chưa ổn định**. Với nhu cầu đơn giản, ưu tiên **generics/trait/const generics** (Bài 18) trước khi viết macro — macro là công cụ cuối cùng.

---

## 11. Bài tập

### Mức 1 — Nhớ
1. Hai loại macro chính khác nhau thế nào? Proc-macro có mấy kiểu?
2. Macro chạy trước hay sau type-check? Hệ quả?
3. `$crate` dùng làm gì? `$(,)?` dùng làm gì?
4. Vì sao không được đặt tên biến `gen` trong Edition 2024?

### Mức 2 — Hiểu
5. Vì sao `my_vec![1,2,3,]` lỗi còn `hashmap!{…,}` thì chạy?
6. Vì sao `retry` attribute cũ mất tham số và kiểu trả về? Sửa thế nào?
7. Vì sao `panic!` trong proc-macro là thói quen xấu so với `syn::Error`?
8. Giải thích vì sao `swap!(temp2, z)` vẫn đúng dù macro có biến `temp`; hygiene **không** che chắn điều gì?

### Mức 3 — Áp dụng (PDMS)
9. Viết `hashmap!` hỗ trợ dấu phẩy cuối và nhận kiểu tường minh `hashmap!(String => i32; "a".into() => 1)`; so sánh với `HashMap::from([...])` (ưu/nhược).
10. Dùng `RUSTC_BOOTSTRAP=1 cargo rustc -- -Zunpretty=expanded` trên struct `#[derive(Debug, Serialize)]` — đọc code sinh ra và giải thích từng phương thức.
11. Mở rộng `#[derive(Builder)]` hỗ trợ `#[builder(default = 8080)]` (giá trị tuỳ ý) và `#[builder(rename = "...")]`; thêm test `trybuild` cho 3 lỗi sai.
12. (PDMS) Viết derive `#[derive(DocCode)]` cho enum loại hồ sơ (`CCCD`, `HoChieu`, …) sinh `const ALL: &[Self]`, `fn code(&self) -> &'static str` (đọc từ `#[doc_code("CCCD")]`) và `fn from_code(&str) -> Option<Self>`; so với `strum` về công sức.
13. Viết `#[log_calls]` ghi cả **thời gian chạy** của hàm (async + sync) mà không đổi chữ ký; test bằng `trybuild::pass` với cả hai loại hàm.
14. `#[retry]` hiện không phân biệt lỗi retry được hay không. Thêm tham số `when = path::to::predicate` và giữ chữ ký; cân nhắc vì sao trong production nên dùng `tower`/`backon` (Bài 35).

<details>
<summary>💡 Gợi ý</summary>

- (2) Macro chạy **trước** type-check ⇒ không biết kiểu của biểu thức; không có "overload theo kiểu".
- (5) `my_vec!` không có `$(,)?` trong pattern lặp; `hashmap!` có.
- (6) bản cũ sinh `async fn #name()` mới; bản đúng giữ `#vis #sig` và chỉ thay `#block`.
- (7) panic ⇒ thông báo chung chung, không có span; `Error::new_spanned` trỏ đúng token.
- (8) hygiene che **biến cục bộ/nhãn**; **item** thì không; macro cũng không thấy biến người gọi nếu không được truyền.
- (10) `serde` expand dài; chú ý `serialize_struct`, `serialize_field`, `end`.
- (11) `m.value()?.parse::<syn::Expr>()?` rồi `unwrap_or_else(|| #expr)`.
- (12) thuộc tính `#[doc_code("…")]` đọc bằng `a.parse_args::<syn::LitStr>()`.
</details>

### ✅ Tự kiểm tra
- [ ] Mọi macro lặp của tôi có `$(,)?` và nhánh cuối `compile_error!`.
- [ ] Macro xuất khẩu dùng `$crate::`; mã proc-macro sinh dùng đường dẫn tuyệt đối.
- [ ] Không đặt tên `gen`; không `panic!` trong proc-macro — dùng `syn::Error`.
- [ ] Attribute macro giữ nguyên `attrs/vis/sig`; có xử lý generics (`split_for_impl`).
- [ ] Tôi có test `trybuild` cho cả đường lỗi và đường đúng.
- [ ] Tôi xem được mã sau expand (`-Zunpretty=expanded`/`cargo expand`) khi debug.
- [ ] Tôi biết hygiene che gì (biến cục bộ, nhãn) và không che gì (item).

---

## Nguồn
- The Rust Reference — Macros By Example, Procedural Macros: https://doc.rust-lang.org/reference/macros.html
- The Little Book of Rust Macros: https://veykril.github.io/tlborm/
- `syn`/`quote` docs.rs; `trybuild` README.

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6: Traits — macros derive từ traits]]
- [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13: Serde — proc-macro in action]]
- [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b: test, snapshot (insta/trybuild cùng ý tưởng)]]
- [[Rust-Zero-To-Hero/Bai-18-Type-System-Advanced|Bài 18: const generics/typestate — thay thế macro khi được]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: sqlx::query!]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024 (`gen`, `expr`)]]
- [[Rust-Zero-To-Hero/Bai-21-Async-Internals-Pin|Bài 21: Async Internals]] → tiếp theo
