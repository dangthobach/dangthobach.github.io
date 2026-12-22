---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, axum, web, extractor]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]", "[[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6]]"]
---

# Bài 10: Axum Core — Routing, Extractors & App State

Chào Chuyên gia Java. Đây là bài bạn đã chờ đợi. Axum = Spring MVC nhưng **kiểm tra kiểu lúc biên dịch**, không reflection, xây trên Tokio + Tower + Hyper. Mọi thứ từ Bài 1–9 hội tụ tại đây.

> [!info] Phiên bản & kiểm chứng
> - Toàn bộ hành vi HTTP trong bài **đã chạy thật**: dựng `Router` bằng `axum 0.8.9`, `axum-core 0.5.6`, `axum-macros 0.5.1`, `tokio 1.55.0`, `tower 0.5.3`, `tower-http 0.6.11`, `rustc 1.97.0` (Edition 2024), gọi qua `tower::ServiceExt::oneshot` (22/12/2026). Bảng mã trạng thái §9 là số đo thật.
> - Không chạy được: kết nối Postgres thật (`PgPool`, `sqlx::query_as!`) — các đoạn dùng SQLx được giữ từ bản cũ, **chưa biên dịch** ở bài này; thay bằng store giả trong test.
> - Hotfix Axum 0.7→0.8 (21/12/2026) và tổng hợp production: [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51]]. Idiom Rust mới: [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]].

> [!abstract] Sau bài này bạn làm được
> 1. Dựng router lồng nhau (`nest`) và giải thích hành vi `/` và dấu `/` cuối.
> 2. Dùng `Path`/`Query`/`Json`/`State`/`Extension` và **biết mỗi loại trả mã lỗi nào** khi dữ liệu sai.
> 3. Giải thích *vì sao* handler hợp lệ (trait `Handler`, `FromRequestParts` vs `FromRequest`) và đọc được thông báo lỗi khi sai.
> 4. Viết extractor tùy biến (Axum 0.8, không `async_trait`), tùy biến rejection, và middleware inject `Extension` đúng.
> 5. Chia `AppState` thành các "substate" bằng `FromRef`.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> 1. **"State phải là tham số đầu tiên"** — sai. Đo: `async fn(Path(id), State(s))` chạy bình thường. Luật thật: mọi extractor *không tiêu thụ body* (`FromRequestParts`) đứng **thứ tự bất kỳ**; chỉ **một** extractor tiêu thụ body (`FromRequest`: `Json`, `String`, `Bytes`, `Form`…) và nó **phải đứng cuối** (§5).
> 2. **Middleware ví dụ không biên dịch**: `auth_middleware(...) -> Response` dùng `?` (lỗi E0277). Bản đúng trả `Result<Response, StatusCode>` (§7).
> 3. Chưa nói **`Option<Json<T>>` ở 0.8**: thiếu `Content-Type` → `None`, nhưng JSON hỏng vẫn → 400 (§9).
> 4. `.route("/", …)` trong router được `nest`: khớp `/api/v1/users` nhưng **không** khớp `/api/v1/users/` (404) (§3).
> 5. Tuple response: `StatusCode` phải đứng **đầu** (`(StatusCode, headers, body)`); đặt nó giữa là lỗi `E0277: StatusCode: IntoResponseParts` (§6).
> 6. Bản cũ chưa có bảng lỗi extractor (400/415/422/413/405) và chưa nói về **giới hạn body mặc định** (§9).

---

## 1. Bức tranh lớn — một request đi qua gì

```mermaid
flowchart LR
    C["Client"] --> H["Hyper (HTTP/1,2)"]
    H --> R["Router (matchit: radix tree)"]
    R --> ML["Layer / middleware<br/>(tower)"]
    ML --> X["Extractors<br/>(FromRequestParts… rồi FromRequest cuối)"]
    X --> HD["Handler async fn"]
    HD --> IR["IntoResponse"]
    IR --> C
    X -- "Rejection<br/>(400/415/422/413…)" --> IR
```

Ba ý cốt lõi:
- **Handler là một hàm `async fn` thường.** Axum không dùng annotation hay reflection; nó dùng *trait* `Handler` được cài sẵn cho hàm có ≤ 16 tham số mà mỗi tham số là extractor và kết quả là `IntoResponse`.
- **Extractor = chuyển HTTP request thành kiểu Rust, có thể thất bại.** Thất bại → *rejection* → `IntoResponse` → trả thẳng cho client, handler **không chạy**.
- **Tower `Service`/`Layer`** là nền: Axum không có hệ middleware riêng; bạn dùng `tower`/`tower-http` (Bài 11).

---

## 2. Project setup

```toml
[dependencies]
axum = { version = "0.8", features = ["macros"] }   # "macros" để dùng #[debug_handler]
tokio = { version = "1", features = ["full"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tower = "0.5"
tower-http = { version = "0.6", features = ["cors", "trace", "compression-gzip"] }
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
```

> [!tip] Dùng `cargo add` để lấy bản mới nhất tương thích; tránh gõ tay phiên bản cũ. Axum 0.8: MSRV 1.80 (theo ghi chú ở Bài 51).

## 3. Server tối thiểu & Routing

```rust
use axum::{routing::get, Router};

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/", get(root_handler))
        .route("/health", get(|| async { "OK" }));

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.unwrap();
    println!("Listening on {}", listener.local_addr().unwrap());
    axum::serve(listener, app).await.unwrap();
}
async fn root_handler() -> &'static str { "Hello from Axum!" }
```

**Java analog:**
```java
@RestController
public class RootController { @GetMapping("/") public String root() { return "Hello!"; } }
```

### 3.1 Path param `{id}` — và cú pháp cũ làm router **panic**

```rust
let docs = Router::new()
    .route("/",              get(list_docs).post(create_doc))
    .route("/{id}",          get(get_doc).put(update_doc).delete(delete_doc))
    .route("/{id}/pages/{p}", get(get_page));

let app = Router::new()
    .nest("/api/v1/docs", docs)
    .nest("/api/v1/orders", orders_router)
    .route("/health", get(health_check));
```

Hai panic khi khởi động (đã chạy):

```text
route("/users/:id")  → panic:
  Path segments must not start with `:`. For capture groups, use `{capture}`.
  If you meant to literally match a segment starting with a colon,
  call `without_v07_checks` on the router.

route("/a/{id}") rồi route("/a/{name}") → panic:
  Invalid route "/a/{name}": Insertion failed due to conflict with previously registered route: /a/{id}
```

→ Sai cú pháp/đụng route là lỗi **lúc khởi động** (fail-fast), không phải lúc có request. Wildcard: `"/{*rest}"`.

### 3.2 Hành vi `nest` — số đo

```text
GET /api/v1/docs               → 200  (route "/" trong router lồng)
GET /api/v1/docs/              → 404  (dấu / cuối KHÔNG khớp)
GET /api/v1/docs/42            → 200
GET /api/v1/docs/1/pages/7     → 200
DELETE /api/v1/docs/42         → 405  (path có, method không)
GET /khong-co                  → 404
```

Phân biệt **404** (không có path) và **405** (có path, sai method — Axum tự sinh, kèm header `Allow`). Muốn khớp cả `/docs/`: thêm route `"/"` ở cấp ngoài hoặc dùng `tower_http::normalize_path` (Bài 11) — *chưa thử trong bài này*.

---

## 4. Extractor — core concept của Axum

Extractor là kiểu implement **một trong hai trait**:

| Trait | Truy cập | Ví dụ | Ràng buộc vị trí |
|---|---|---|---|
| `FromRequestParts<S>` | chỉ phần đầu (method, URI, header, extensions) | `Path`, `Query`, `State`, `Extension`, `HeaderMap`, `ConnectInfo` | **đứng bất kỳ đâu** |
| `FromRequest<S>` | cả body (tiêu thụ body) | `Json`, `Form`, `String`, `Bytes`, `Request` | **chỉ một, và phải cuối** |

Mọi `FromRequestParts` tự động cũng là `FromRequest` (nên đứng cuối cũng được).

```mermaid
flowchart TD
    A["Handler(a, b, c, d)"] --> P1["a: FromRequestParts"]
    P1 --> P2["b: FromRequestParts"]
    P2 --> P3["c: FromRequestParts"]
    P3 --> F["d: FromRequest (body) — CUỐI"]
    P1 -. "Err(rejection)" .-> RJ["Trả response lỗi, dừng"]
    P2 -. "Err" .-> RJ
    F -. "Err" .-> RJ
```

Java: `HandlerMethodArgumentResolver` ↔ `FromRequestParts`; `@RequestBody` ↔ `FromRequest`.

### 4.1 `Path`

```rust
use axum::extract::Path;
async fn get_doc(Path(id): Path<i64>) -> String { format!("Doc {id}") }                 // GET /docs/42
async fn get_page(Path((doc, page)): Path<(i64, i64)>) -> String { format!("{doc}-{page}") } // /docs/1/pages/7
```

Parse hỏng → **400** (đo): `Invalid URL: Cannot parse \`abc\` to a \`i64\``.

### 4.2 `Query`

```rust
use axum::extract::Query;
#[derive(Deserialize)]
struct Pagination { page: Option<u32>, size: Option<u32> }

async fn list_docs(Query(p): Query<Pagination>) -> String {
    format!("Page {} Size {}", p.page.unwrap_or(1), p.size.unwrap_or(20))
}
```

Đo: `?page=2&size=5` → `2-5`; không query → `1-20`; `?page=x` → **400** `Failed to deserialize query string: page: invalid digit found in string`.

### 4.3 `Json` (body)

```rust
#[derive(Deserialize, Serialize)]
struct CreateDoc { title: String, pages: u32 }

async fn create_doc(Json(dto): Json<CreateDoc>) -> (StatusCode, Json<CreateDoc>) {
    (StatusCode::CREATED, Json(dto))
}
```

### 4.4 `State` — dependency dùng chung

```rust
#[derive(Clone)]
struct AppState { db: PgPool, config: Arc<Config> }

async fn get_user(State(state): State<AppState>, Path(id): Path<i64>)
    -> Result<Json<UserResponse>, AppError>
{
    let user = sqlx::query_as!(UserResponse, "SELECT id, name, email FROM users WHERE id = $1", id)
        .fetch_one(&state.db).await
        .map_err(|_| AppError::UserNotFound { id })?;
    Ok(Json(user))
}

let app = Router::new().route("/users/{id}", get(get_user)).with_state(AppState { db: pool, config: Arc::new(config) });
```

*(Đoạn SQLx: giữ từ bản cũ, chưa biên dịch ở bài này; kiểm chứng SQLx ở [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]].)*

- `State<S>` yêu cầu `S: Clone` — Axum **clone state cho mỗi request**. Vì vậy các trường nặng phải là `Arc<…>` hoặc kiểu handle rẻ clone (`PgPool` đã là handle `Arc`).
- Java: `@Autowired` bean ↔ trường trong `AppState`. Khác biệt: bean Spring tạo theo reflection lúc khởi động; ở Axum bạn tự dựng và truyền tường minh → thiếu dependency là **lỗi biên dịch**.

> [!bug] Quên `.with_state(...)` → lỗi biên dịch dài, đọc ở dòng đầu
> ```text
> error[E0277]: the trait bound `for<'a> Router<S>: tower_service::Service<IncomingStream<'a, TcpListener>>` is not satisfied
> ```
> `Router<S>` còn "thiếu state kiểu S"; chỉ `Router<()>` (đã `with_state`) mới `serve` được. Nhìn lỗi: nếu thấy `Router<S>` trong thông báo ⇒ quên `with_state`.

### 4.5 Substate với `FromRef` (giữ `State` nhỏ gọn theo handler)

Đã chạy:

```rust
#[derive(Clone)] struct AppState { name: Arc<String>, db: Db }
#[derive(Clone)] struct Db(Arc<Vec<i64>>);
impl FromRef<AppState> for Db { fn from_ref(s: &AppState) -> Db { s.db.clone() } }

async fn h_substate(State(db): State<Db>) -> String { format!("db={}", db.0.len()) } // chỉ lấy phần cần
// GET /sub → 200 "db=3"
```

Lợi: handler/middleware khai báo đúng phần nó cần (giống inject đúng bean), dễ test. Có `#[derive(FromRef)]` trong `axum-macros` cho trường hợp đơn giản *(chưa thử ở bài này)*.

### 4.6 `Extension` và `Option<Json>`

```rust
async fn profile(Extension(u): Extension<UserId>, State(s): State<AppState>) -> String { … }
```

- `Extension<T>` lấy dữ liệu middleware đã nhét vào `request.extensions`. **Thiếu → 500** (lỗi lập trình, không phải lỗi client), thông báo gợi ý (đo): `Missing request extension: Extension of type \`…UserId\` was not found. Perhaps you forgot to add it?`.
- Axum 0.8: `Option<T>` làm extractor **không còn nuốt mọi lỗi thành `None`**. Đo với `Option<Json<CreateDoc>>`: thiếu `Content-Type` → `None` (200 "none"); **JSON hỏng → 400** (không phải `None`); hợp lệ → `Some`. Extractor tự viết muốn dùng dưới `Option<T>` phải implement `OptionalFromRequestParts`/`OptionalFromRequest`.

---

## 5. Luật chữ ký handler — sửa lại cho đúng

```rust
// Tất cả hợp lệ (đã chạy phần lớn):
async fn h1() -> &'static str { "ok" }
async fn h2(Path(id): Path<i64>) -> String { format!("{id}") }
async fn h3(State(s): State<AppState>, Json(b): Json<Dto>) -> impl IntoResponse { … }
async fn h4(State(s): State<AppState>, Path(id): Path<i64>, Query(q): Query<Params>, Json(body): Json<CreateDto>)
    -> Result<Json<Response>, AppError> { … }
// ✅ State đứng cuối vẫn được:
async fn h5(Path(id): Path<i64>, State(s): State<AppState>) -> String { format!("{}:{}", s.name, id) } // 200 "pdms:42"
```

> [!bug] Đính chính: bản cũ viết "State phải là tham số đầu tiên nếu có"
> **Không đúng.** Đo `h5` ở trên → 200. Luật thật chỉ có một ràng buộc vị trí:
> **extractor tiêu thụ body phải là tham số cuối cùng, và chỉ được có một.**

**Lỗi khi vi phạm** — bật `#[debug_handler]` để có thông báo rõ (không bật chỉ thấy lỗi chung chung):

```text
// Không debug_handler:
error[E0277]: the trait bound `fn(Json<D>, String) -> impl Future<Output = String> {h}: Handler<_, _>` is not satisfied
  = note: Consider using `#[axum::debug_handler]` to improve the error message

// Có #[debug_handler]:
error: Can't have two extractors that consume the request body. `Json<_>` and `String` both do that.
error: `Json<_>` consumes the request body and thus must be the last argument to the handler function
```

Các lỗi khác `#[debug_handler]` làm rõ (đã chạy):

```text
// Rc giữ qua .await:
error: future cannot be sent between threads safely
  = help: within `impl Future<Output = String>`, the trait `Send` is not implemented for `Rc<i32>`
```
Giải thích: handler chạy trên worker nào cũng được ⇒ future phải `Send` (Bài 9). Dùng `Arc`, hoặc thu hẹp scope để `Rc` hết sống trước `.await`.

```text
// if/else trả 2 kiểu khác nhau:
error[E0308]: `if` and `else` have incompatible types   (expected reference `&str`)
```
→ `impl IntoResponse` là **một** kiểu cụ thể; để trả nhiều kiểu, gọi `.into_response()` ở mỗi nhánh (hoặc `Result<_, AppError>`).

> [!tip] Với `State` tùy biến: `#[debug_handler(state = AppState)]`.

---

## 6. Response

```rust
use axum::http::{StatusCode, header};

// (status, body)
async fn create_user(…) -> (StatusCode, Json<User>) { (StatusCode::CREATED, Json(user)) }

// (status, headers, body) — StatusCode PHẢI Ở ĐẦU
async fn h() -> impl IntoResponse {
    (StatusCode::ACCEPTED, [(header::CONTENT_TYPE, "text/plain"), (header::CACHE_CONTROL, "no-store")], "tuple")
}
// Đo: 202, content-type=text/plain, cache-control=no-store

// Result — Ok và Err đều là IntoResponse
async fn get_user(…) -> Result<Json<User>, AppError> { /* AppError: IntoResponse (Bài 8) */ }

// Response tùy biến đầy đủ
async fn download_file() -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=file.pdf")
        .body(axum::body::Body::from(file_bytes))
        .unwrap()
}
```

> [!bug] Thứ tự tuple: đặt `StatusCode` sau mảng header cho lỗi biên dịch
> ```text
> error[E0277]: the trait bound `StatusCode: IntoResponseParts` is not satisfied
> ```
> Quy tắc: phần tử **đầu** có thể là `StatusCode`; các phần tử giữa là `IntoResponseParts` (header, `Extension`…); phần tử **cuối** là body.

> [!note] Với file lớn trong PDMS (scan PDF hàng chục MB): đừng `Body::from(Vec<u8>)` cả file trong RAM; stream bằng `Body::from_stream(ReaderStream::new(file))` (cần `tokio-util`/`futures`) — *chưa chạy ở bài này*.

---

## 7. Request Extensions — middleware → handler

Bản cũ:

```rust
async fn auth_middleware(mut req: Request, next: Next) -> Response {
    let user_id = extract_user_id_from_jwt(&req).await?;   // ❌ `?` trong hàm trả Response
    …
}
```

Thông báo thật (đã chạy):

```text
error[E0277]: the `?` operator can only be used in an async function that returns `Result` or `Option`
```

**Bản đúng** (đã chạy; `route_layer` chỉ bọc các route đã khai báo, không bọc fallback 404):

```rust
use axum::{body::Body, extract::Request, middleware::{self, Next}, response::Response, http::StatusCode};

async fn auth(mut req: Request<Body>, next: Next) -> Result<Response, StatusCode> {
    let id: i64 = req.headers().get("x-user-id")
        .and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    req.extensions_mut().insert(UserId(id));         // inject
    Ok(next.run(req).await)
}

let app = Router::new()
    .route("/ext", get(profile).route_layer(middleware::from_fn(auth)))
    .with_state(state);
```

Kết quả đo:

```text
GET /ext + header x-user-id: 7     → 200 "user 7"
GET /ext (không header)            → 401
GET /ext-noauth-layer (quên layer) → 500 "Missing request extension…"
```

Java: `HandlerInterceptor.preHandle` + `request.setAttribute`. Ưu điểm Rust: `Extension<UserId>` là **kiểu**, không phải chuỗi key; nhưng *việc có/không có* vẫn là kiểm tra lúc chạy (500) — để chắc chắn hơn, tạo extractor `AuthenticatedUser` (§8) tự xác thực thay vì phụ thuộc layer.

> [!warning] Thứ tự `layer` quan trọng: layer thêm **sau** bọc ngoài layer thêm trước. Chi tiết ở [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]].

---

## 8. Custom extractor — Axum 0.8, không `#[async_trait]`

Đã chạy (extractor `Tenant` đọc `X-Tenant`):

```rust
use axum::{extract::FromRequestParts, http::{request::Parts, StatusCode}};

struct Tenant(String);

impl<S: Send + Sync> FromRequestParts<S> for Tenant {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        parts.headers.get("x-tenant").and_then(|v| v.to_str().ok())
            .map(|s| Tenant(s.to_string()))
            .ok_or((StatusCode::BAD_REQUEST, "thiếu X-Tenant"))
    }
}
// có header → 200 "HO";  thiếu header → 400 "thiếu X-Tenant"
```

Trộn nhiều loại (đã chạy): `State`, `Tenant` (parts), `Query` (parts) **trước**, `Json` (body) **cuối** → `POST /mixed?page=3` + `X-Tenant: CN1` → 200 `CN1 3 HS-01`.

Ví dụ nghiệp vụ `AuthenticatedUser` (giữ từ bản cũ; `verify_jwt`/`AppError` là của bạn — xem Bài 13):

```rust
struct AuthenticatedUser { id: i64, role: String }

impl<S: Send + Sync> FromRequestParts<S> for AuthenticatedUser {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, _s: &S) -> Result<Self, Self::Rejection> {
        let token = parts.headers.get("Authorization")
            .ok_or(AppError::Unauthorized)?.to_str().map_err(|_| AppError::Unauthorized)?
            .strip_prefix("Bearer ").ok_or(AppError::Unauthorized)?;
        let claims = verify_jwt(token)?;
        Ok(AuthenticatedUser { id: claims.sub, role: claims.role })
    }
}
async fn admin_action(user: AuthenticatedUser) -> Result<&'static str, AppError> {
    if user.role != "admin" { return Err(AppError::Forbidden); }
    Ok("done")
}
```

> [!note] Cách cũ (Axum ≤ 0.7) — giữ để nhận diện
> ```rust
> use axum::{async_trait, extract::FromRequestParts, http::request::Parts};
> #[async_trait] impl<S> FromRequestParts<S> for AuthenticatedUser where S: Send + Sync { /* … */ }
> ```
> Không biên dịch trên 0.8 (`axum::async_trait` đã gỡ). Bỏ macro và import là xong.

**Tùy biến rejection của extractor có sẵn** (đã chạy): nhận `Result<Json<T>, JsonRejection>`:

```rust
async fn create(r: Result<Json<CreateDoc>, JsonRejection>) -> Response {
    match r {
        Ok(Json(d)) => format!("ok {}", d.title).into_response(),
        Err(e) => (e.status(), format!("lỗi tùy biến: {}", e.body_text())).into_response(),
    }
}
```

Cách này cho phép trả lỗi theo định dạng riêng (ví dụ envelope lỗi thống nhất của PDMS) thay vì chuỗi mặc định.

---

## 9. Bảng mã lỗi extractor — số đo thật (Axum 0.8.9)

| Tình huống | Mã | Thông báo (rút gọn) |
|---|---|---|
| `Path<i64>` nhận `abc` | **400** | `Invalid URL: Cannot parse \`abc\` to a \`i64\`` |
| `Query` sai kiểu (`page=x`) | **400** | `Failed to deserialize query string: page: invalid digit…` |
| JSON thiếu `Content-Type: application/json` | **415** | `Expected request with \`Content-Type: application/json\`` |
| JSON sai cú pháp | **400** | `Failed to parse the request body as JSON: key must be a string at line 1 column 2` |
| JSON đúng cú pháp, thiếu field | **422** | `Failed to deserialize the JSON body into the target type: missing field \`pages\`…` |
| JSON sai kiểu field | **422** | `…pages: invalid type: string "ba", expected u32…` |
| Body > giới hạn (3 MB, `Bytes`/`String`) | **413** | `Failed to buffer the request body: length limit exceeded` |
| Body 1 MB (`String`) | 200 | (qua) |
| Body không phải UTF-8 (`String`) | **400** | `Request body didn't contain valid UTF-8…` |
| Sai method | **405** | (rỗng) |
| Không có path | **404** | (rỗng) |
| Thiếu `Extension<T>` | **500** | `Missing request extension…` |

- **400 vs 422:** 400 = *không phân tích được* (cú pháp); 422 = *phân tích được nhưng không hợp với kiểu* (thiếu/sai field). Nhiều client Java kỳ vọng 400 cho cả hai — nếu API công khai, hãy chuẩn hóa bằng rejection tùy biến (§8).
- **Giới hạn body mặc định:** theo tài liệu là 2 MB cho `Json`/`Bytes`/`String`; đo xác nhận 1 MB qua, 3 MB bị 413. Nâng/hạ bằng `DefaultBodyLimit::max(n)` (Bài 11) — với upload tài liệu scan trong PDMS **bắt buộc** đặt riêng cho route upload.

---

## 10. Java ↔ Rust (Spring MVC → Axum)

| Spring | Axum | Khác biệt đáng nhớ |
|---|---|---|
| `@RestController`/`@GetMapping("/{id}")` | `Router::route("/{id}", get(h))` | route là *giá trị*, ghép bằng code; sai cú pháp → panic lúc khởi động |
| `@PathVariable Long id` | `Path<i64>` | parse lỗi → 400 tự động |
| `@RequestParam`/`@ModelAttribute` | `Query<T>` (serde) | thiếu field bắt buộc → 400 |
| `@RequestBody` | `Json<T>` (cuối) | 415/400/422 như §9 |
| `@Autowired` | `State<AppState>` / `FromRef` | tường minh, kiểm tra lúc biên dịch |
| `HandlerMethodArgumentResolver` | `FromRequestParts`/`FromRequest` | trait, không reflection |
| `HandlerInterceptor`/`Filter` | `middleware::from_fn` / `tower::Layer` | Bài 11 |
| `@ControllerAdvice` | `impl IntoResponse for AppError` | Bài 8 |
| `ResponseEntity<T>` | `(StatusCode, Json<T>)` / `Result<_, AppError>` | tuple đa hình |
| `@Valid` | crate `validator` hoặc tự viết extractor | không có sẵn |

---

## 11. Tổ chức một app thật (giữ từ bản cũ)

```
src/
├── main.rs          ← setup runtime, ghép router
├── routes/          ← mod.rs, users.rs, orders.rs   (controller)
├── models/          ← DTO/entity                    (dto)
├── services/        ← nghiệp vụ                     (service)
├── db/queries.rs    ← SQLx                          (repository)
├── errors.rs        ← AppError + IntoResponse       (exception)
├── middleware/      ← auth.rs, logging.rs
└── config.rs
```

Trong PDMS, thêm lớp mỏng `api::documents` (route+extractor) → `service::documents` (nghiệp vụ, không biết HTTP) → `repo::documents` (SQL). Giữ handler **mỏng**: parse → gọi service → map lỗi. Nhờ đó service test được không cần HTTP.

### Test router không cần mở cổng (cách đã dùng ở bài này)

```rust
use tower::ServiceExt;                     // oneshot
let resp = app().oneshot(
    Request::builder().method("GET").uri("/api/v1/docs/42").body(Body::empty()).unwrap()
).await.unwrap();
assert_eq!(resp.status(), 200);
let bytes = resp.into_body().collect().await.unwrap().to_bytes(); // http_body_util::BodyExt
```

`Router` là một `tower::Service`, nên gọi trực tiếp, nhanh và xác định (không có socket/cổng). `app()` tạo router **mới mỗi lần** (vì `oneshot` tiêu thụ service); hoặc `.clone()` router.

---

## 12. Hiệu năng & thiết kế

- Không reflection: mỗi handler là hàm generic được **monomorphize** (Bài 6); chi phí extractor là chi phí hàm thường + serde. Router dùng cây radix (`matchit 0.8.4`) — tra cứu theo độ dài path chứ không theo số route *(mô tả theo thiết kế của matchit, chưa đo)*.
- `State` bị clone mỗi request ⇒ để `Arc`/handle, đừng để `Vec`/`String` lớn.
- Mỗi lớp `layer`/`Extension` thêm một lần clone/map; đừng chồng quá nhiều layer không cần.
- Chưa có benchmark HTTP trong bài này (cần `wrk`/`oha` trên máy thật); không nêu số req/s.

---

## 13. Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Lỗi | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | panic `Path segments must not start with ':'` | cú pháp 0.7 | `{id}`, `{*rest}` |
| 2 | panic `Insertion failed due to conflict` | hai route cùng "hình dạng" | gộp/đổi tên |
| 3 | `E0277 … Handler<_, _>` không rõ | sai extractor/kiểu trả về | thêm `#[debug_handler]` |
| 4 | `Json<_> consumes the request body and thus must be the last argument` | body extractor không cuối | đưa xuống cuối |
| 5 | `Can't have two extractors that consume the request body` | `Json` + `String`/`Bytes` | một body duy nhất; nếu cần cả hai, nhận `Bytes` rồi tự parse |
| 6 | `future cannot be sent between threads safely … Rc` | giữ `Rc`/guard `!Send` qua `.await` | `Arc`, thu hẹp scope |
| 7 | `E0277 … Router<S>: Service<IncomingStream…>` | quên `.with_state` | gọi `.with_state(state)` |
| 8 | `E0277 StatusCode: IntoResponseParts` | `StatusCode` không đứng đầu tuple | `(status, headers, body)` |
| 9 | 500 `Missing request extension` | quên layer inject | dùng extractor tự xác thực hoặc kiểm tra layer |
| 10 | 404 ở `/docs/` | dấu `/` cuối với `nest` | thêm route hoặc normalize path |
| 11 | 413 khi upload | giới hạn body mặc định | `DefaultBodyLimit::max(..)` riêng cho route upload |
| 12 | 415 từ client | thiếu `Content-Type: application/json` | sửa client / dùng `Option<Json>` có ý thức |
| 13 | `E0308 if and else have incompatible types` | `impl IntoResponse` nhiều kiểu | `.into_response()` mỗi nhánh |
| 14 | `E0277 ? … returns Response` | middleware trả `Response` mà dùng `?` | trả `Result<Response, E>` |

---

## 14. Bài tập

### Mức 1 — Nhớ
1. Hai trait extractor là gì, extractor nào phải đứng cuối và vì sao?
2. Cú pháp path param/wildcard Axum 0.8?
3. 404 và 405 khác nhau thế nào?
4. `State<S>` yêu cầu `S` có trait gì, hệ quả?

### Mức 2 — Hiểu
5. JSON thiếu field → 422, JSON sai cú pháp → 400. Vì sao khác nhau?
6. Vì sao `Option<Json<T>>` ở 0.8 trả 400 khi JSON hỏng nhưng `None` khi thiếu Content-Type?
7. Vì sao `route("/a/{id}")` rồi `route("/a/{name}")` panic?
8. Vì sao `Rc` giữ qua `.await` trong handler không biên dịch, trong khi trong một chương trình `current_thread` đơn giản thì được?

### Mức 3 — Áp dụng (PDMS)
9. Tạo CRUD router cho `Document` (GET list có phân trang, GET by id, POST, PUT, DELETE) với store `Arc<RwLock<HashMap<i64, Document>>>`. Viết test bằng `oneshot` cho mọi mã trạng thái trong §9.
10. Extractor `PaginationParams` (default page=1, size=20, kiểm tra `page ≥ 1`, `size ≤ 100`; vi phạm → 400 với JSON lỗi thống nhất).
11. Extractor `AuthenticatedUser` đọc `X-User-Id`/`X-User-Role` (giả lập gateway) và `Tenant` từ `X-Tenant`; viết handler dùng cả hai + `Json` cuối.
12. Đổi rejection của `Json` thành envelope `{ "code": "...", "message": "..." }` cho mọi handler (gợi ý: extractor bọc `Json<T>`).

<details>
<summary>💡 Gợi ý</summary>

- (1) `FromRequestParts` (không body) / `FromRequest` (có body). Body là luồng một lần, đã tiêu thụ thì extractor sau không đọc được ⇒ chỉ một và ở cuối.
- (5) Cú pháp hỏng → không thành cây JSON → 400; đúng cú pháp nhưng không khớp kiểu → 422 (Unprocessable).
- (7) `matchit` không phân biệt tên tham số; hai pattern cùng hình dạng gây xung đột.
- (8) `tokio::spawn` trên multi-thread runtime yêu cầu `Send` (Bài 9).
- (9) Dùng `RwLock` của `std` nếu không giữ khóa qua `.await` (9b §2).
- (12) Tạo `struct AppJson<T>(T)`, `impl<T: DeserializeOwned, S> FromRequest<S>` gọi `Json::<T>::from_request` rồi map rejection.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi nêu đúng luật vị trí extractor (không phải "State đứng đầu").
- [ ] Tôi thuộc bảng 400/415/422/413/405/500 và biết vì sao.
- [ ] Middleware của tôi trả `Result<Response, _>` khi cần `?`.
- [ ] Tôi đặt `#[debug_handler]` khi gặp lỗi `Handler` khó đọc.
- [ ] Tôi test router bằng `oneshot`, không cần mở cổng.
- [ ] Route upload của tôi có giới hạn body riêng.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Tokio]] — runtime; [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]] — khóa/graceful shutdown
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: Middleware & Production Patterns]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx Database]]
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: AppError pattern]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51: Axum 0.8.9 Production Update]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[_moc/MOC-Rust|MOC Rust]]
