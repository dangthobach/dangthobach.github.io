---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, axum, tower, middleware, error-handling, production]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]]", "[[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]"]
---

# Bài 11: Axum Middleware, Tower & Production Patterns

> [!info] Phiên bản & kiểm chứng
> - Mọi hành vi trong bài **đã chạy thật** (22/12/2026) với `axum 0.8.9`, `tower 0.5.3`, `tower-http 0.6.11`, `tokio 1.55.0`, `tracing-subscriber 0.3.24`, `thiserror 2.0.21`, `anyhow 1.0.105`, `rustc 1.97.0`. Thí nghiệm gồm gọi qua `oneshot` và **server TCP thật trên cổng tạm** (panic, graceful shutdown).
> - Chưa chạy: SQLx/Postgres thật (dùng `std::io::Error` làm "lỗi DB" thay thế), Kafka, Kubernetes.
> - Axum 0.8 nền tảng: [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]]; tổng hợp production: [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51]]; logging chi tiết: [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c]].

> [!abstract] Sau bài này bạn làm được
> 1. Nói đúng **thứ tự thực thi layer** (`Router::layer` ≠ `ServiceBuilder`) và biết hậu quả với CORS/auth.
> 2. Phân biệt `layer` / `route_layer`, và biết `layer` chỉ bọc route khai báo *trước* nó.
> 3. Cấu hình **timeout, giới hạn body, giới hạn đồng thời** đúng — tránh 3 bẫy "tưởng đã giới hạn mà chưa".
> 4. Thiết kế `AppError` production (log phía server, không lộ chi tiết, mã lỗi ổn định).
> 5. Bắt panic, request-id, health check, tracing JSON, graceful shutdown **có giới hạn thời gian**.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên, các chỗ sau được sửa hoặc bổ sung:
> 1. Sơ đồ "Request → [Layer N] … [Layer 1]" mơ hồ về thứ tự. Đo: `Router.layer(A).layer(B)` chạy **B rồi A**; `ServiceBuilder.layer(A).layer(B)` chạy **A rồi B** (§1).
> 2. Gói layer ở bản cũ **không biên dịch** (thiếu `use tower::ServiceBuilder`) và cần bật đúng *feature* của `tower-http` (`limit`, `timeout`, …) (§2).
> 3. `RequestBodyLimitLayer::new(10MB)` **không nâng** giới hạn: body 3 MB vẫn bị **413** vì `DefaultBodyLimit` mặc định của extractor còn đó (§2.2).
> 4. `allow_origin(Any)` + `allow_credentials(true)` **panic lúc khởi động**; CORS đặt *trong* auth làm preflight bị 401 (§2.3).
> 5. `layer` không bọc route khai báo **sau** nó; `layer` bọc cả 404 còn `route_layer` thì không (§3.2).
> 6. `ConcurrencyLimitLayer` qua `Router::layer` **không giới hạn thật** (đo 4×100 ms = 100 ms); dùng `GlobalConcurrencyLimitLayer` (§2.5).
> 7. Panic trong handler → client nhận **kết nối đóng, không có response**; cần `CatchPanicLayer` (§7).
> 8. `.json()` của `tracing-subscriber` cần feature `json` (lỗi E0599); `TraceLayer` log ở mức **DEBUG** nên filter `info` thấy 0 dòng (§9).
> 9. Graceful shutdown chuẩn nhưng **vô hạn nếu có request treo** — cần timeout bao ngoài (§8).
> 10. Health check bản cũ không có timeout cho truy vấn DB và gộp liveness/readiness (§6).

---

## 1. Mô hình Tower — và thứ tự layer

Axum xây trên Tower: mọi middleware là `Layer`, mọi handler cuối cùng là `Service`. `Layer` bọc một `Service` thành `Service` mới.

```mermaid
flowchart LR
    R["Request"] --> L1["Layer ngoài cùng"] --> L2["Layer giữa"] --> L3["Layer trong cùng"] --> H["Handler"]
    H --> L3b["↑ Layer trong cùng"] --> L2b["↑ Layer giữa"] --> L1b["↑ Layer ngoài cùng"] --> Resp["Response"]
```

**Thí nghiệm [chạy]** — mỗi middleware ghi `X↓` khi vào và `X↑` khi ra:

```text
Router::new().route(..).layer(A).layer(B)               → B↓ A↓ A↑ B↑   (layer thêm SAU là NGOÀI hơn)
Router::new().route(..).layer(ServiceBuilder::new().layer(A).layer(B))
                                                        → A↓ B↓ B↑ A↑   (ServiceBuilder: liệt kê TRÊN → DƯỚI = NGOÀI → TRONG)
```

> [!tip] Quy tắc nhớ
> - Gọi `.layer()` liên tiếp trên `Router`: **cái gọi sau chạy trước** (như bọc thêm một lớp vỏ ngoài).
> - `ServiceBuilder`: đọc từ trên xuống = thứ tự request đi vào. Khuyến nghị **dùng `ServiceBuilder`** để thứ tự đọc là thứ tự chạy.

Java: `Filter` chain của Spring Security / `OncePerRequestFilter` — bạn đăng ký bằng `@Order`; ở Axum thứ tự là thứ tự code.

---

## 2. Middleware dựng sẵn (`tower-http`)

### 2.1 Gói layer — bản đúng, biên dịch được
```toml
tower = { version = "0.5", features = ["timeout", "util", "limit"] }
tower-http = { version = "0.6", features = ["cors", "trace", "compression-gzip", "timeout", "limit", "catch-panic", "request-id", "propagate-header"] }
```

> [!bug] Đính chính: mỗi layer của `tower-http` nằm sau một **feature**; thiếu feature là lỗi "không tìm thấy module", không phải lỗi logic. Chỉ bật cái bạn dùng để giảm thời gian build.

> [!bug] Đính chính lần 2 (22/12/2026, biên dịch lại với `axum 0.8.9`, `tower 0.5.3`, `tower-http 0.6.11`, `rustc 1.97.0`, Edition 2024)
> Bản code trước đó **chưa biên dịch được**, vì hai lỗi:
> 1. Thiếu `use axum::http::StatusCode;` ⇒ `error[E0433]: cannot find type StatusCode in this scope`.
> 2. Đặt `RequestBodyLimitLayer` **trong cùng** (cuối chuỗi `ServiceBuilder`) ⇒ `error[E0277]: the trait bound tower_http::limit::ResponseBody<Body>: Default is not satisfied`: layer này bọc body của response thành `ResponseBody<Body>`, kiểu không có `Default`, mà các layer **ngoài** nó (như `TimeoutLayer`, `TraceLayer`) cần `Default`. Đặt `RequestBodyLimitLayer` **ngoài cùng** (đầu chuỗi) thì biên dịch được `[chạy]`; đặt nó giữa chuỗi (sau `CompressionLayer`, trước `TimeoutLayer`) vẫn lỗi `[chạy]`. Thí nghiệm chỉ kiểm **biên dịch**; hành vi chạy của chuỗi đã đổi thứ tự chưa chạy lại (giới hạn body vẫn là trần ở lớp ngoài cùng).

```rust
use axum::{http::StatusCode, routing::get, Router};   // ← bản trước thiếu StatusCode
use std::time::Duration;
use tower::ServiceBuilder;
use tower_http::{
    catch_panic::CatchPanicLayer,
    compression::CompressionLayer,
    cors::{Any, CorsLayer},
    limit::RequestBodyLimitLayer,
    timeout::TimeoutLayer,
    trace::TraceLayer,
};

let app = Router::new()
    .route("/users", get(list_users))
    .layer(
        ServiceBuilder::new()                      // NGOÀI → TRONG
            .layer(RequestBodyLimitLayer::new(10 * 1024 * 1024)) // ← NGOÀI CÙNG (bản trước đặt cuối ⇒ không biên dịch)
            .layer(TraceLayer::new_for_http())     // log mọi request (kể cả bị các lớp trong từ chối)
            .layer(CatchPanicLayer::new())         // panic → 500, không đóng kết nối (§7)
            .layer(CorsLayer::new().allow_origin(Any).allow_methods(Any).allow_headers(Any)) // trước auth (§2.3)
            .layer(CompressionLayer::new())
            .layer(TimeoutLayer::with_status_code(StatusCode::GATEWAY_TIMEOUT, Duration::from_secs(30))),
    );
```

Java: Spring Boot bật các việc này bằng property (`server.compression.enabled`, `spring.mvc.async.request-timeout`) và `CorsConfiguration`; ở Axum bạn **ghép tường minh** và chọn thứ tự.

### 2.2 Giới hạn body — **hai** lớp giới hạn khác nhau

Bản cũ đặt `RequestBodyLimitLayer::new(10MB)` "để nâng lên 10 MB". Đo với body 3 MB gửi tới handler nhận `Bytes`:

| Cấu hình | Kết quả |
|---|---|
| chỉ `RequestBodyLimitLayer(10 MB)` | **413** ❌ (vẫn bị chặn!) |
| chỉ `DefaultBodyLimit::max(10 MB)` | 200 |
| `DefaultBodyLimit::disable()` + `RequestBodyLimitLayer(10 MB)` | 200 |
| `DefaultBodyLimit::disable()` + `RequestBodyLimitLayer(1 MB)` | 413 (đúng ý) |

Giải thích: có **hai cơ chế độc lập**:
- `DefaultBodyLimit` — *extractor* của Axum (`Bytes`/`String`/`Json`/`Form`) tự giới hạn (mặc định 2 MB theo tài liệu; Bài 10 đã đo: 1 MB qua, 3 MB bị 413).
- `RequestBodyLimitLayer` — *middleware* cắt body ở mức `http_body`, áp dụng cho **mọi** body (kể cả stream, multipart), và kiểm tra `Content-Length`.

→ Muốn **nâng** giới hạn: `DefaultBodyLimit::max(n)` (hoặc `disable()`) **+** `RequestBodyLimitLayer(n)` làm trần thật. Chỉ dùng cái sau để *hạ* giới hạn xuống dưới mặc định.

```rust
// Route upload hồ sơ scan của PDMS: trần 50 MB, các route khác giữ mặc định
let upload = Router::new().route("/documents/{id}/file", post(upload_file))
    .layer(DefaultBodyLimit::disable())
    .layer(RequestBodyLimitLayer::new(50 * 1024 * 1024));
```

### 2.3 CORS — thứ tự và cấu hình hợp lệ

Đo preflight `OPTIONS /p` với `Origin` + `Access-Control-Request-*` khi route có auth:

```text
CORS NGOÀI auth : 200, access-control-allow-origin = *      ✅
CORS TRONG auth : 401, không có header CORS                  ❌ (preflight không mang Authorization → bị auth chặn)
```

→ **Đặt CORS ngoài auth.** Với `Router::layer`: gọi `.layer(auth)` trước rồi `.layer(cors)` sau; với `ServiceBuilder`: CORS ở trên auth.

**Panic lúc khởi động** (đo):

```text
allow_origin(Any) + allow_credentials(true) + allow_headers(Any)
  → panic: Invalid CORS configuration: Cannot combine `Access-Control-Allow-Credentials: true` with `Access-Control-Allow-Headers: *`
allow_origin(Any) + allow_credentials(true)
  → panic: … with `Access-Control-Allow-Origin: *`
```

Quy tắc của trình duyệt: khi cho phép credentials (cookie, `Authorization`), **không** được dùng wildcard. Liệt kê tường minh:

```rust
CorsLayer::new()
    .allow_origin("https://pdms.example.com".parse::<HeaderValue>().unwrap())
    .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE])
    .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
    .allow_credentials(true)
```

> [!warning] `allow_origin(Any)` chỉ hợp lý cho API công khai không dùng cookie. Với PDMS (nội bộ, đăng nhập) hãy liệt kê origin.

### 2.4 Timeout — hai họ

```rust
// tower-http: không lỗi, trả luôn response với mã chọn được
TimeoutLayer::with_status_code(StatusCode::GATEWAY_TIMEOUT, Duration::from_secs(30))   // đo: 504
TimeoutLayer::new(Duration::from_secs(30))                                              // đo: 408 Request Timeout
```

Họ `tower::timeout` (tức `ServiceBuilder::timeout`) trả **lỗi** `Elapsed`, mà Axum yêu cầu service **không lỗi** ⇒ phải bọc `HandleErrorLayer` (đã chạy: 408):

```rust
use axum::{error_handling::HandleErrorLayer, http::StatusCode, BoxError};

.layer(
    ServiceBuilder::new()
        .layer(HandleErrorLayer::new(|e: BoxError| async move {
            if e.is::<tower::timeout::error::Elapsed>() { (StatusCode::REQUEST_TIMEOUT, "timeout") }
            else { (StatusCode::INTERNAL_SERVER_ERROR, "lỗi") }
        }))
        .timeout(Duration::from_secs(30)),
)
```

→ Ưu tiên `tower_http::timeout::TimeoutLayer`; chỉ cần `HandleErrorLayer` cho layer **có thể lỗi** của `tower` (timeout, load-shed, rate-limit…).

> [!note] Timeout là *hủy future* (Bài 9b §8): handler bị drop tại `.await` gần nhất — thao tác ghi nhiều bước có thể dở dang. Với ghi DB hãy dùng transaction (Bài 12).

### 2.5 Giới hạn đồng thời — bẫy `ConcurrencyLimitLayer`

```rust
.layer(ConcurrencyLimitLayer::new(2))           // ❌ qua Router::layer: KHÔNG giới hạn thật
.layer(GlobalConcurrencyLimitLayer::new(2))     // ✅
```

Đo [4 request × 100 ms, giới hạn 2, Router + `oneshot` song song]:

```text
Router.layer(ConcurrencyLimitLayer(2))          → ≈100 ms   (không giới hạn)
Router.layer(ServiceBuilder.concurrency_limit(2)) → ≈100 ms
Router.layer(GlobalConcurrencyLimitLayer(2))    → ≈200 ms   (đúng)
tower thuần (service_fn, clone mỗi request)     → ≈200 ms   (ConcurrencyLimitLayer hoạt động bình thường)
```

Nguyên nhân (theo mã nguồn `tower`): `ConcurrencyLimitLayer::layer` tạo **một semaphore mới mỗi lần gọi `layer()`**, còn `GlobalConcurrencyLimitLayer` chia sẻ một `Arc<Semaphore>` cho mọi service nó bọc. Cách Axum áp layer lên router khiến semaphore "theo service" không được chia sẻ giữa các request *(cơ chế cụ thể bên trong Axum: chưa lần theo đến cùng; kết luận dựa trên số đo + mã nguồn tower)*. **Quy tắc thực dụng:** trong Axum dùng `GlobalConcurrencyLimitLayer`, và **luôn kiểm tra bằng test** như trên.

PDMS: giới hạn số upload/OCR đồng thời của một pod; kết hợp `tower::load_shed` để trả 503 thay vì xếp hàng vô hạn *(chưa thử load_shed ở bài này)*.

---

## 3. Middleware tùy biến với `from_fn`

```rust
use axum::{extract::Request, middleware::{self, Next}, response::Response};

async fn logging_middleware(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let start = std::time::Instant::now();

    let response = next.run(req).await;

    tracing::info!(
        method = %method, uri = %uri,
        status = response.status().as_u16(),
        duration_ms = start.elapsed().as_millis() as u64,
        "request completed"
    );
    response
}
```

### 3.1 Middleware có `State` và có thể từ chối — [chạy]

```rust
async fn require_auth(
    State(state): State<AppState>,         // extractor đứng TRƯỚC Request & Next
    mut req: Request,
    next: Next,
) -> Result<Response, AppError> {
    let token = req.headers().get("Authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .ok_or(AppError::Unauthorized)?;
    let claims = verify_jwt(token, &state.config.jwt_secret)?;
    req.extensions_mut().insert(claims);
    Ok(next.run(req).await)
}

let protected = Router::new()
    .route("/profile", get(profile_handler))
    .route("/admin", get(admin_handler))
    .route_layer(middleware::from_fn_with_state(state.clone(), require_auth));
```

Quy tắc chữ ký `from_fn`: `async fn(<extractors…>, Request, Next) -> impl IntoResponse`. Đo `from_fn_with_state`: đúng key → 200, sai key → 403. Dùng `?` được **khi hàm trả `Result`**; hàm trả `Response` thuần mà dùng `?` là lỗi `E0277` (Bài 10 §7).

### 3.2 `layer` vs `route_layer` & "layer chỉ bọc route khai báo trước" — [chạy]

```text
Router::route("/before").layer(auth).route("/after"):
   /before (không auth) → 401     /after (không auth) → 200      ← /after KHÔNG được bọc!

GET /unknown (không auth):   .layer(auth) → 401     .route_layer(auth) → 404
```

- **`layer`**: bọc *mọi route đã khai báo trước đó* **và cả fallback** (nên 404 bị auth biến thành 401 — lộ/giấu sai thông tin).
- **`route_layer`**: chỉ bọc **route khớp**, 404/405 giữ nguyên.
- Thứ tự khai báo quan trọng: gọi `.layer()` **sau cùng**, sau khi mọi `.route()`/`.merge()`/`.nest()` đã xong.

```rust
let app = Router::new()
    .merge(public)                                       // /login, /health
    .merge(protected)                                    // đã gắn route_layer(auth) bên trong
    .layer(middleware::from_fn(logging_middleware));     // bọc tất cả (kể cả 404) — chủ đích
```

Java: `SecurityFilterChain.securityMatcher(...)` chọn pattern được bảo vệ; ở Axum bạn chọn bằng **cấu trúc router** (router con có `route_layer`), không phải chuỗi pattern.

---

## 4. Thiết kế `AppError` production

### 4.1 Bản cũ (giữ nguyên để đối chiếu)

> [!example]- Bản cũ — `AppError` với `sqlx::Error` (bấm để mở)
> ```rust
> #[derive(Debug)]
> pub enum AppError {
>     NotFound(String), BadRequest(String), Unauthorized, Forbidden,
>     Internal(anyhow::Error), Database(sqlx::Error), Validation(Vec<ValidationError>),
> }
> impl IntoResponse for AppError {
>     fn into_response(self) -> Response {
>         let (status, body) = match self {
>             AppError::NotFound(msg) => (StatusCode::NOT_FOUND, json!({ "error": "not_found", "message": msg })),
>             AppError::BadRequest(msg) => (StatusCode::BAD_REQUEST, json!({ "error": "bad_request", "message": msg })),
>             AppError::Unauthorized => (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })),
>             AppError::Forbidden => (StatusCode::FORBIDDEN, json!({ "error": "forbidden" })),
>             AppError::Database(ref e) => { error!(err = %e, "Database error"); (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "internal_error" })) }
>             AppError::Internal(ref e) => { error!(err = ?e, "Internal error"); (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "internal_error" })) }
>             AppError::Validation(errors) => (StatusCode::UNPROCESSABLE_ENTITY, json!({ "error": "validation_error", "details": errors })),
>         };
>         (status, Json(body)).into_response()
>     }
> }
> impl From<sqlx::Error> for AppError {
>     fn from(e: sqlx::Error) -> Self {
>         match e { sqlx::Error::RowNotFound => AppError::NotFound("Record not found".to_string()), other => AppError::Database(other) }
>     }
> }
> impl From<anyhow::Error> for AppError { fn from(e: anyhow::Error) -> Self { AppError::Internal(e) } }
> ```
> Ý tưởng đúng (log chi tiết phía server, trả mã chung cho client). Điểm cần nâng cấp: không implement `std::error::Error`/`Display` (khó dùng với `?`/`anyhow`/log), body là `json!` rời rạc (dễ lệch định dạng giữa các nhánh), `Database(ref e)` trộn `ref` với move trong cùng `match` (biên dịch được nhưng khó đọc).

### 4.2 Bản nâng cấp — [chạy]

```rust
use axum::{http::StatusCode, response::{IntoResponse, Response}, Json};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct FieldError { pub field: &'static str, pub message: String }

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("not found: {0}")]    NotFound(String),
    #[error("bad request: {0}")]  BadRequest(String),
    #[error("unauthorized")]      Unauthorized,
    #[error("forbidden")]         Forbidden,
    #[error("validation failed")] Validation(Vec<FieldError>),
    #[error("database error")]    Database(#[source] sqlx::Error),     // (bài này test bằng std::io::Error)
    #[error(transparent)]         Internal(#[from] anyhow::Error),
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'a str,                       // mã ỔN ĐỊNH cho client/máy đọc
    message: String,                     // cho người đọc; KHÔNG chứa chi tiết nội bộ
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<&'a Vec<FieldError>>,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, message, details) = match &self {
            AppError::NotFound(m)   => (StatusCode::NOT_FOUND, "not_found", m.clone(), None),
            AppError::BadRequest(m) => (StatusCode::BAD_REQUEST, "bad_request", m.clone(), None),
            AppError::Unauthorized  => (StatusCode::UNAUTHORIZED, "unauthorized", "cần đăng nhập".into(), None),
            AppError::Forbidden     => (StatusCode::FORBIDDEN, "forbidden", "không đủ quyền".into(), None),
            AppError::Validation(v) => (StatusCode::UNPROCESSABLE_ENTITY, "validation_error", "dữ liệu không hợp lệ".into(), Some(v)),
            AppError::Database(_) | AppError::Internal(_) => {
                tracing::error!(error = ?self, "lỗi nội bộ");           // chi tiết CHỈ vào log
                (StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "lỗi hệ thống".into(), None)
            }
        };
        (status, Json(ErrorBody { code, message, details })).into_response()
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => AppError::NotFound("bản ghi không tồn tại".into()),
            other => AppError::Database(other),
        }
    }
}
```

Kết quả đo (dùng `io::ErrorKind::NotFound`/`other` thay `sqlx::Error`, và `anyhow!`):

```text
ok   → 200 ok
nf   → 404 {"code":"not_found","message":"bản ghi không tồn tại"}
db   → 500 {"code":"internal_error","message":"lỗi hệ thống"}
val  → 422 {"code":"validation_error","message":"dữ liệu không hợp lệ","details":[{"field":"title","message":"bắt buộc"}]}
any  → 500 {"code":"internal_error","message":"lỗi hệ thống"}
```

Điểm thiết kế:
- `match &self` + log `?self` → vừa dùng `self` để log vừa không move; `thiserror` cho `Display` + `Error::source`.
- Mã `code` là **hợp đồng** với client; `message` là văn bản thân thiện. Đừng bao giờ đưa `e.to_string()` của lỗi DB vào `message` (rò tên bảng/ràng buộc).
- Với PDMS: thêm `request_id` vào body (lấy từ extension, §5) để người dùng báo lỗi và bạn tra log.
- Đồng bộ với rejection của extractor (Bài 10 §8): bọc `Json<T>` để lỗi 400/415/422 cũng ra cùng `ErrorBody`.

Java: `@ControllerAdvice` + `@ExceptionHandler` ↔ `impl IntoResponse for AppError`; `ProblemDetail` (RFC 7807/9457) ↔ bạn có thể đổi `ErrorBody` theo chuẩn này *(chưa thử trong bài)*.

---

## 5. Request ID & Correlation

Bản cũ (đúng chức năng, giữ):

```rust
use uuid::Uuid;

async fn request_id_middleware(mut req: Request, next: Next) -> Response {
    let request_id = req.headers().get("X-Request-Id")
        .and_then(|h| h.to_str().ok()).map(String::from)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    req.extensions_mut().insert(RequestId(request_id.clone()));
    let mut response = next.run(req).await;
    response.headers_mut().insert("X-Request-Id", request_id.parse().unwrap());
    response
}
```

Điểm cần cẩn thận:
- **Tin cậy ID do client gửi?** ID là chuỗi tự do (độ dài, ký tự) đi vào log ⇒ rủi ro log injection/phình log. Ở biên công khai nên **luôn sinh mới** hoặc kiểm tra (`≤ 64` ký tự, `[A-Za-z0-9-]`). Trong mạng nội bộ giữa microservice thì *truyền tiếp* ID là mục đích.
- `request_id.parse().unwrap()`: header đã qua `to_str()` (ASCII hiển thị) nên parse lại thường thành công; vẫn nên `if let Ok(v) = request_id.parse()` thay vì `unwrap` trong đường nóng.
- `HeaderValue::from_str("a\nb")` trả `Err` (đã kiểm), nên giá trị có xuống dòng không thể lọt vào header.

**Cách có sẵn của `tower-http`** [chạy]:

```rust
use axum::http::HeaderName;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};

let x = HeaderName::from_static("x-request-id");
.layer(ServiceBuilder::new()
    .layer(SetRequestIdLayer::new(x.clone(), MakeRequestUuid))   // gán nếu CHƯA có
    .layer(PropagateRequestIdLayer::new(x)))                     // chép sang response
```

```text
không gửi header      → sinh UUID (36 ký tự) và trả về
gửi x-request-id: client-123 → giữ nguyên "client-123"
```

→ `SetRequestIdLayer` **giữ** ID client đã gửi (nên cùng cảnh báo tin cậy). Gắn ID vào span của `TraceLayer` (`make_span_with`) để mọi dòng log của request mang ID *(cấu hình chi tiết: Bài 15c)*. Trong PDMS, chuyển ID này vào **header Kafka** khi phát sự kiện để truy vết xuyên service.

---

## 6. Health check — liveness vs readiness

Bản cũ:

```rust
async fn health_check(State(state): State<AppState>) -> impl IntoResponse {
    let db_ok = sqlx::query("SELECT 1").fetch_one(&state.db).await.is_ok();
    let status = if db_ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (status, Json(json!({ "status": if db_ok {"healthy"} else {"unhealthy"}, "database": db_ok, "version": env!("CARGO_PKG_VERSION") })))
}
```

Vấn đề trên Kubernetes (PDMS chạy EKS):
1. Một endpoint cho cả **liveness** và **readiness**: DB sập ⇒ liveness fail ⇒ pod bị **restart hàng loạt** vô ích. Tách: `/livez` (tiến trình còn sống, không đụng DB) và `/readyz` (kiểm tra phụ thuộc).
2. Không **timeout**: DB treo ⇒ health treo ⇒ probe timeout lan sang hành vi khó đoán.
3. Lộ `version`/trạng thái DB cho mọi người: để endpoint nội bộ.

```rust
async fn livez() -> StatusCode { StatusCode::OK }

async fn readyz(State(state): State<AppState>) -> impl IntoResponse {
    let db_ok = tokio::time::timeout(Duration::from_secs(1),
        sqlx::query("SELECT 1").fetch_one(&state.db)).await
        .map(|r| r.is_ok()).unwrap_or(false);                 // timeout ⇒ false
    let status = if db_ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (status, Json(json!({ "database": db_ok })))
}
```

*(Cấu trúc `timeout(..., fut).await.map(...)` đã dùng ở các thí nghiệm khác; truy vấn SQLx thật: chưa chạy ở bài này.)* Khi tắt êm (§8), **cho `/readyz` trả 503 trước** để K8s ngừng gửi request mới, rồi mới dừng server.

---

## 7. Bắt panic — `CatchPanicLayer` [chạy trên server TCP thật]

Handler panic (`unwrap` trên `None`, chia 0, chỉ số ngoài giới hạn…):

```text
KHÔNG có CatchPanicLayer: GET /boom → EMPTY_REPLY (kết nối bị đóng, không có response) ; /ok sau đó → 200
CÓ CatchPanicLayer      : GET /boom → HTTP/1.1 500 Internal Server Error             ; /ok sau đó → 200
```

- Panic **chỉ giết task của request đó**, server vẫn sống (`/ok` vẫn 200) — đây là điểm khác JVM (nơi `RuntimeException` luôn được container biến thành 500).
- Nhưng **client không nhận được gì** (kết nối bị đóng) ⇒ load balancer báo 502, rất khó chẩn đoán.
- → Thêm `CatchPanicLayer::new()` ở ngoài cùng (sau `TraceLayer`) để luôn có 500; mặc định nó trả body trống/text chung — dùng `CatchPanicLayer::custom(handler)` để trả JSON `ErrorBody` và ghi log.

> [!note] `panic = "abort"` trong `Cargo.toml` (profile) làm **cả tiến trình** thoát khi panic — không còn "chỉ giết một task". Kiểm tra profile trước khi dựa vào cơ chế này.

---

## 8. Graceful shutdown — có giới hạn thời gian

Bản cũ (chuẩn, giữ nguyên): `with_graceful_shutdown(shutdown_signal())` với `ctrl_c` + SIGTERM.

```rust
axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()).await.unwrap();

async fn shutdown_signal() {
    let ctrl_c = async { tokio::signal::ctrl_c().await.expect("Ctrl+C handler failed"); };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler failed").recv().await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    tracing::info!("Shutdown signal received, draining requests...");
}
```

**Đo trên server thật** (handler `/slow` 300 ms, gửi tín hiệu lúc 100 ms):

```text
request ĐANG chạy      → HTTP/1.1 200 OK (hoàn thành, ≈300 ms)       ✅ drain đúng
kết nối MỚI sau tín hiệu → ConnectionRefused                          ✅ ngừng nhận
```

**Nhưng** với request treo (`/stuck` 30 s), sau 500 ms server **chưa dừng** (`false`): graceful shutdown **chờ mọi request xong, không có giới hạn**. Trên K8s, hết `terminationGracePeriodSeconds` thì bị `SIGKILL` — mất luôn việc "êm". Bọc timeout:

```rust
let server = axum::serve(listener, app).with_graceful_shutdown(shutdown_signal());
match tokio::time::timeout(Duration::from_secs(25), server).await {   // < terminationGracePeriodSeconds
    Ok(res) => res.unwrap(),
    Err(_) => tracing::warn!("quá hạn drain, thoát cưỡng bức"),
}
```

*(Bọc timeout ở dạng này **chưa chạy nguyên văn**; hành vi "chờ vô hạn" thì đã đo.)* Kết hợp với: `TimeoutLayer` cho từng request (§2.4) để không request nào sống lâu hơn thời hạn drain. Thứ tự đầy đủ cho PDMS: `/readyz`→503 ⇒ đợi vài giây cho LB cập nhật ⇒ `serve` ngừng nhận ⇒ drain (≤ hạn) ⇒ dừng consumer Kafka sau commit offset ⇒ đóng pool DB (xem [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b §9]]).

---

## 9. Tracing setup

```toml
tracing-subscriber = { version = "0.3", features = ["env-filter", "json"] }   # "json" BẮT BUỘC cho .json()
```

> [!bug] Đính chính: bản cũ (và Bài 10) chỉ bật `env-filter`; gọi `.json()` cho lỗi thật:
> ```text
> error[E0599]: no method named `json` found for struct `SubscriberBuilder<N, E, F, W>` in the current scope
> ```

```rust
fn init_tracing() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=debug".into()),
        )
        .with_target(true)
        .with_thread_ids(false)
        .json()                       // log JSON có cấu trúc cho production
        .init();
}
```

Đầu ra JSON đo được:

```json
{"timestamp":"2026-12-21T17:38:15.472415Z","level":"INFO","fields":{"message":"created","user_id":7},"target":"srv"}
```

**`TraceLayer` log ở mức DEBUG** — đo với cùng một request:

```text
EnvFilter "info"                  → 0 dòng log từ TraceLayer
EnvFilter "info,tower_http=debug" → 2 dòng (span `request{method=GET uri=/ …}` + `tower_http::trace::on_response`)
```

→ Nếu bạn đặt `RUST_LOG=info` trên production thì **không thấy log request**; hoặc dùng `tower_http=debug` (như mặc định trong ví dụ), hoặc tự cấu hình mức bằng `TraceLayer::new_for_http().on_response(DefaultOnResponse::new().level(Level::INFO))` *(chưa thử cấu hình này)*.

Trong handler dùng macro `tracing` với **trường có cấu trúc** (giữ từ bản cũ):

```rust
tracing::info!(email = %dto.email, "Creating user");          // % = Display, ? = Debug
let user = user_service.create(dto).await.map_err(|e| { tracing::error!(err = ?e, "Failed to create user"); e })?;
```

> [!warning] PDMS: **đừng log dữ liệu nhạy cảm** (số CCCD/CMND, nội dung hồ sơ, token). Log mã hồ sơ/ID, không log giá trị. Xem [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c]].

---

## 10. Java ↔ Rust

| Spring | Axum / Tower | Ghi chú |
|---|---|---|
| `Filter`/`OncePerRequestFilter`, `@Order` | `middleware::from_fn`, `tower::Layer`, thứ tự code | §1 |
| `SecurityFilterChain` + matcher | router con + `route_layer` | §3.2 |
| `CorsConfiguration` | `CorsLayer` | credentials + wildcard → panic, §2.3 |
| `spring.servlet.multipart.max-file-size` | `DefaultBodyLimit` + `RequestBodyLimitLayer` | hai lớp, §2.2 |
| `@ControllerAdvice` | `impl IntoResponse for AppError` | §4 |
| Resilience4j `Bulkhead` | `GlobalConcurrencyLimitLayer`, `load_shed` | §2.5 |
| Actuator `/health` (liveness/readiness) | `/livez`, `/readyz` tự viết | §6 |
| Micrometer + MDC (request id) | `tracing` span + `SetRequestIdLayer` | §5, §9 |
| `server.shutdown=graceful` | `with_graceful_shutdown` | cần timeout bao ngoài, §8 |

---

## 11. Hiệu năng & cân nhắc

- Mỗi layer thêm một lớp `Service` (không cấp phát heap thêm cho đường nóng nếu layer không box); nhiều layer là hợp lý, nhưng tránh layer làm việc nặng (parse body, gzip) cho route không cần.
- `CompressionLayer` tốn CPU: hiệu quả với JSON/text; tệp **đã nén** (PDF, ảnh JPEG) lợi ít hoặc không — đặt route tải tệp ngoài layer nén (suy luận, chưa đo).
- Đã đo duy nhất: giới hạn đồng thời (§2.5) và hành vi shutdown (§8). Không nêu số req/s vì chưa benchmark HTTP trên máy thật.

---

## 12. ⚠️ Lỗi thường gặp (tóm tắt)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `E0433 use of undeclared type ServiceBuilder` | thiếu `use tower::ServiceBuilder` | import |
| 2 | không tìm thấy `tower_http::limit` / `timeout` | thiếu feature | bật feature tương ứng |
| 3 | upload 3 MB bị 413 dù đã thêm `RequestBodyLimitLayer(10MB)` | `DefaultBodyLimit` mặc định 2 MB | `DefaultBodyLimit::max/disable` + `RequestBodyLimitLayer` |
| 4 | panic khi khởi động `Invalid CORS configuration` | credentials + wildcard | liệt kê origin/headers/methods |
| 5 | preflight 401 | CORS trong auth | CORS ngoài auth |
| 6 | route mới không được bảo vệ | `.layer()` trước `.route()` | `.layer()` sau cùng |
| 7 | 404 bị đổi thành 401 | `layer(auth)` bọc cả fallback | `route_layer` |
| 8 | `ConcurrencyLimitLayer` không giới hạn | semaphore theo service | `GlobalConcurrencyLimitLayer` + test |
| 9 | client nhận "empty reply"/502 khi handler panic | không bắt panic | `CatchPanicLayer` |
| 10 | log `info` không thấy request | `TraceLayer` ở DEBUG | `tower_http=debug` hoặc đổi level |
| 11 | `E0599 no method json` | thiếu feature `json` | bật feature |
| 12 | pod không tắt kịp, bị SIGKILL | drain chờ vô hạn request treo | timeout bao ngoài + `TimeoutLayer` |
| 13 | pod restart khi DB sập | liveness phụ thuộc DB | tách `/livez`, `/readyz` |
| 14 | `E0277` HandleError … Service | `HandleErrorLayer` cho service **không** lỗi (kiểu lỗi `Infallible`) | chỉ dùng cho layer có thể lỗi |

---

## 13. Bài tập

### Mức 1 — Nhớ
1. `Router.layer(A).layer(B)` thì ai chạy trước? Còn `ServiceBuilder`?
2. `layer` và `route_layer` khác nhau ở điểm nào?
3. Kể hai cơ chế giới hạn body độc lập.
4. Vì sao `allow_origin(Any)` + `allow_credentials(true)` bị từ chối?

### Mức 2 — Hiểu
5. Vì sao CORS phải ở ngoài auth?
6. Giải thích vì sao handler panic vẫn để server sống nhưng client nhận "empty reply".
7. Vì sao graceful shutdown cần timeout bao ngoài, và liên hệ với `terminationGracePeriodSeconds`?
8. Vì sao nên tách `/livez` và `/readyz`?

### Mức 3 — Áp dụng (PDMS)
9. Dựng router: public (`/login`, `/livez`, `/readyz`) + protected (`/documents/**`) với `route_layer(require_auth)`; upload tối đa 50 MB riêng cho `/documents/{id}/file`. Viết test `oneshot` chứng minh: 404 vẫn là 404 với không-auth; upload 60 MB → 413; upload 40 MB → 200.
10. Viết test chứng minh `GlobalConcurrencyLimitLayer(2)` làm 4 request × 100 ms mất ≈ 200 ms.
11. Thêm `CatchPanicLayer::custom` trả JSON `ErrorBody { code: "internal_error", … }` và log panic; kiểm bằng server TCP thật.
12. Viết middleware audit: ghi (không chặn) `{user_id, method, path, status, request_id, latency}` vào kênh `mpsc` bounded cho một task ghi DB; nếu kênh đầy thì **bỏ** bản ghi + đếm metric (bàn luận đánh đổi).

<details>
<summary>💡 Gợi ý</summary>

- (1) Router: B trước; ServiceBuilder: A trước.
- (5) Preflight `OPTIONS` không mang `Authorization`; nếu auth chạy trước nó trả 401 và trình duyệt chặn request thật.
- (6) Panic unwinding dừng task xử lý kết nối; tokio bắt panic ở ranh giới task nên runtime không chết, nhưng không ai ghi response.
- (9) `DefaultBodyLimit::disable()` + `RequestBodyLimitLayer(50MB)` chỉ ở router upload; `route_layer` cho auth.
- (12) `try_send` thay vì `send().await` để không làm chậm request; xem 9b §10.2.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi nêu đúng thứ tự layer của `Router::layer` và `ServiceBuilder`.
- [ ] Tôi gọi `.layer()` sau cùng, CORS ngoài auth, bảo vệ bằng `route_layer`.
- [ ] Tôi biết 2 lớp giới hạn body và đã cấu hình riêng cho route upload.
- [ ] Mọi `ConcurrencyLimit` của tôi được kiểm bằng test thật.
- [ ] Service có `CatchPanicLayer`, `/livez` + `/readyz`, graceful shutdown **có timeout**.
- [ ] Log request thấy được ở mức `INFO` (hoặc filter `tower_http=debug` có chủ đích) và không chứa dữ liệu nhạy cảm.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: Axum Core]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx]]
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async/Tokio]] · [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Graceful shutdown & cancellation]]
- [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c: Logging & Request Logging]]
- [[Rust-Zero-To-Hero/Bai-51-Axum-0.8.9-Production-Update|Bài 51: Axum 0.8.9 Production Update]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[_moc/MOC-Rust|MOC Rust]]
