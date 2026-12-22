---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, config, tracing, testing, mockall, axum-test, production]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]]", "[[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]", "[[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]]", "[[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13]]"]
---

# Bài 15: Config, Tracing & Testing — Production Readiness

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): `config 0.15.27`, `dotenvy 0.15.7`, `secrecy 0.10.3`, `tracing 0.1.45`, `tracing-subscriber 0.3.24`, `tracing-opentelemetry 0.34.0` + `opentelemetry 0.33.1`, `axum-test 21.1.0` (có bản `22.0.0-rc.1`, chưa dùng), `mockall 0.15.0`, `async-trait 0.1.92`, `sqlx 0.9.1` trên PostgreSQL 16.15.
> - Bản cũ ghi `config = "0.14"`, `tracing-opentelemetry = "0.22"`, `axum-test = "14"` — **đều đã cũ**.
> - **Chưa kiểm chứng:** xuất OpenTelemetry thật tới collector (chỉ biên dịch + chạy layer), `cargo nextest`, `cargo llvm-cov`, ghi log ra file xoay vòng (`tracing-appender` chỉ biên dịch), Kubernetes Secret.
> - Số đo thời gian: một lần chạy, máy 2 core, bản `--release`.

> [!abstract] Sau bài này bạn làm được
> 1. Nạp cấu hình nhiều lớp (mặc định → file theo môi trường → biến môi trường) **an toàn**: không lộ secret trong log, không nuốt lỗi gõ sai.
> 2. Dùng `tracing` đúng: span qua `.await`, `#[instrument]` không rò mật khẩu, log JSON, bộ lọc.
> 3. Viết test 3 tầng: unit (mockall), handler (axum-test), DB (`sqlx::test`) — kể cả các bẫy `async fn` trong trait.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên; các chỗ sau được sửa hoặc bổ sung:
> 1. **`#[derive(Debug)]` trên config in thẳng secret** (đo: `OldJwt { secret: "0123…" }`) → dùng `SecretString` (Debug in `[REDACTED]`) (§1.3).
> 2. **Gõ sai tên khóa trong file config bị bỏ qua âm thầm** (đo: `prot` thay `port` ⇒ port vẫn 3000) → `#[serde(deny_unknown_fields)]` (§1.6).
> 3. **"Span propagate qua `.await`" chỉ đúng với `.instrument(span)` / `#[instrument]`**, **không** đúng với `let _g = span.enter()` giữ qua `.await` — đo: log của task B bị gắn `req{A}:req{B}` (§2.1).
> 4. **`#[instrument]` mặc định in MỌI tham số** — đo: `login_bad{user="an" password="mat-khau-bi-lo"}` (§2.3).
> 5. `EnvFilter::new(rác)` **không lỗi mà lặng lẽ giảm xuống chỉ-ERROR** (§2.5). `init()` lần hai **panic**; test dùng `try_init` (§2.6).
> 6. `axum_test::TestServer::new(app)` **trả `TestServer`, không phải `Result`** ⇒ `.unwrap()` ở bản cũ không biên dịch; không có `assert_status_created` (§3.3).
> 7. **`async fn` trong trait** (native): không dùng được `Arc<dyn Trait>` (**E0038**) và **future không `Send`** nên không làm handler Axum được (**E0277**); `mockall` cần `Box::pin` và đúng thứ tự attribute (§3.5).
> 8. **`#[sqlx::test]` không "tự rollback"**: nó tạo database riêng cho từng test (xem Bài 12 §9) (§3.4).
> 9. **Bảng "Spring vs Rust" về tốc độ test không có nguồn** → xóa; thay bằng số đo thật (§3.7).
> 10. `std::env::set_var` là **`unsafe` ở Edition 2024** (E0133) — ảnh hưởng test đặt biến môi trường (§1.7).
> 11. `expiry_hours: i64` → đổi sang phút `u64` cho khớp Bài 13 (access token ngắn).

---

## PHẦN 1 — CONFIG MANAGEMENT

### 1.1 So sánh với Spring Boot Config

```mermaid
flowchart LR
  D["Mặc định trong code<br/>set_default"] --> F1["config/default.toml"]
  F1 --> F2["config/{APP_ENV}.toml<br/>(production, staging…)"]
  F2 --> E["Biến môi trường<br/>APP__SERVER__PORT=9000"]
  E --> S["try_deserialize::&lt;AppConfig&gt;()"]
  ENV[".env (dotenvy)<br/>chỉ để dev"] -. "nạp vào môi trường TRƯỚC" .-> E
```

Lớp sau **ghi đè** lớp trước. Spring tương đương: `application.yml` → `application-{profile}.yml` → env/`-D`; `@ConfigurationProperties` ↔ `#[derive(Deserialize)]`.

### 1.2 Setup

```toml
[dependencies]
config  = "0.15"                                  # mặc định bật toml, json, yaml, ini, ron, json5
dotenvy = "0.15"
secrecy = { version = "0.10", features = ["serde"] }   # bọc secret
serde   = { version = "1", features = ["derive"] }
```

### 1.3 Config struct — và đừng để secret lọt vào log [chạy]

```rust
use secrecy::SecretString;
use serde::Deserialize;

#[derive(Debug, Deserialize, Clone)]
pub struct AppConfig {
    pub server: ServerConfig,
    pub database: DatabaseConfig,
    pub kafka: KafkaConfig,
    pub jwt: JwtConfig,
    pub observability: ObservabilityConfig,
}
#[derive(Debug, Deserialize, Clone)]
pub struct ServerConfig { pub host: String, pub port: u16, pub request_timeout_secs: u64 }
#[derive(Debug, Deserialize, Clone)]
pub struct DatabaseConfig {
    pub url: SecretString,                 // URL có mật khẩu → bí mật
    pub max_connections: u32, pub min_connections: u32, pub acquire_timeout_secs: u64,
}
#[derive(Debug, Deserialize, Clone)]
pub struct KafkaConfig { pub brokers: String, pub consumer_group: String }
#[derive(Debug, Deserialize, Clone)]
pub struct JwtConfig { pub secret: SecretString, pub expiry_minutes: u64 }
#[derive(Debug, Deserialize, Clone)]
pub struct ObservabilityConfig { pub log_level: String, pub service_name: String }
```

Đo:

```text
secret là String + derive(Debug):  OldJwt { secret: "0123456789abcdef0123456789abcdef" }   ← lộ ra log khi `{:?}` cả config
secret là SecretString:             DatabaseConfig { url: SecretBox<str>([REDACTED]), max_connections: 20, … }
dùng giá trị:                       cfg.jwt.secret.expose_secret()        // chỉ gọi tại nơi thật sự cần
```

Java: `@ConfigurationProperties` + `toString()` của Lombok cũng hay làm lộ mật khẩu — cùng bẫy.

### 1.4 Loader với layering [chạy]

```rust
use config::{Config, Environment, File};

pub fn load_config() -> Result<AppConfig, config::ConfigError> {
    let _ = dotenvy::dotenv();                     // .env nếu có (chỉ tiện cho dev)
    let env = std::env::var("APP_ENV").unwrap_or_else(|_| "development".into());

    Config::builder()
        // Lớp 1: mặc định
        .set_default("server.host", "0.0.0.0")?
        .set_default("server.port", 3000)?
        .set_default("server.request_timeout_secs", 30)?
        .set_default("database.max_connections", 20)?
        .set_default("database.min_connections", 5)?
        .set_default("database.acquire_timeout_secs", 3)?
        .set_default("observability.log_level", "info")?
        // Lớp 2: file (không bắt buộc tồn tại)
        .add_source(File::with_name("config/default").required(false))
        .add_source(File::with_name(&format!("config/{env}")).required(false))
        // Lớp 3: biến môi trường — ưu tiên cao nhất
        .add_source(Environment::with_prefix("APP").prefix_separator("__").separator("__"))
        .build()?
        .try_deserialize()
}
```

Kết quả đo khi chạy binary thật với `config/default.toml` + `config/production.toml` (§1.5):

| Cách chạy | port | max_conn | min_conn | log_level |
|---|---|---|---|---|
| (không đặt gì) | 3000 | 20 | 2 *(mặc định trong code)* | info |
| `APP_ENV=production` | **8080** | **50** | **10** | **warn** |
| `APP_ENV=production APP__SERVER__PORT=9000 APP__DATABASE__MAX_CONNECTIONS=7` | **9000** | **7** | 10 | warn |

Quy tắc tên biến (đã đo):
- `APP__SERVER__PORT` → `server.port`; **dấu `__` phân cấp**. Tên trường có gạch dưới vẫn dùng được: `APP__SERVER__REQUEST_TIMEOUT_SECS=5` → `request_timeout_secs = 5`.
- **`APP_SERVER_PORT=1111` (một gạch dưới) bị bỏ qua** — port vẫn 3000, không báo lỗi.
- Giá trị env luôn là chuỗi nhưng `u16/u32/bool` vẫn được ép đúng (`"9000"` → 9000) mà **không cần** `.try_parsing(true)`. `try_parsing(true)` cần cho **danh sách**: `APP__HOSTS=a,b,c` với `.list_separator(",")` + `.with_list_parse_key("hosts")` → `["a","b","c"]`, `APP__N=5` → 5, `APP__FLAG=true` → true (đã chạy).

### 1.5 File cấu hình (giữ như bản cũ, bổ sung `url`/`jwt`/`kafka`)

```toml
# config/default.toml
[server]
host = "0.0.0.0"
port = 3000

[database]
url = "postgres://pdms:***@127.0.0.1:5432/pdms"   # dev; production lấy từ env/secret store
max_connections = 20

[jwt]
secret = "…"                                       # chỉ dev! production: APP__JWT__SECRET từ secret store
expiry_minutes = 15

[observability]
log_level = "info"
service_name = "pdms-service"

[kafka]
brokers = "localhost:9092"
consumer_group = "pdms-service"
```

```toml
# config/production.toml — chỉ GHI ĐÈ những gì khác default
[server]
port = 8080
[database]
max_connections = 50
min_connections = 10
[observability]
log_level = "warn"
```

> [!warning] **Không commit secret vào `config/*.toml`/`.env`.** File chỉ nên chứa giá trị không nhạy cảm; secret đến từ biến môi trường được inject (Kubernetes Secret/Vault) — xem Bài 16.

### 1.6 Lỗi cấu hình — thông báo thật [chạy]

| Tình huống | Thông báo |
|---|---|
| `APP__SERVER__PORT=abc` | `invalid type: string "abc", expected an integer for key server.port in the environment` |
| `APP__SERVER__PORT=70000` | `invalid type: 64-bit unsigned integer 70000, expected an unsigned 16 bit integer for key server.port` |
| thiếu trường bắt buộc (không file, không env) | `missing configuration field "database.url"` |
| TOML hỏng | `TOML parse error at line 1, column 8 … unclosed table, expected ] in config/broken.toml` |

Lỗi nói rõ **khóa nào** và **nguồn nào** — dễ sửa. Nhưng:

> [!bug] **Gõ sai tên khóa thì *không* có lỗi** (mặc định serde bỏ qua trường lạ)
> File `config/typo.toml` có `[server] prot = 9999`:
> ```text
> không deny_unknown_fields → port = 3000   (mặc định được dùng, "prot" biến mất âm thầm)
> #[serde(deny_unknown_fields)] → Err("unknown field `prot`, expected `host` or `port` for key `server`")
> ```
> Đặt `#[serde(deny_unknown_fields)]` cho struct cấu hình để bắt lỗi gõ sai. (Đổi lại: một biến `APP__…` thừa cũng thành lỗi — thường là điều bạn muốn.)

Tương tự: `File::with_name(...).required(false)` nghĩa là **thiếu file không phải lỗi**; `APP_ENV=prodution` (gõ sai) sẽ nạp mỗi `default` mà không cảnh báo. Hãy **log tên lớp đã nạp** lúc khởi động và **kiểm tra hợp lệ** sau khi nạp (ví dụ `min_connections <= max_connections`, `jwt.secret` đủ dài) rồi thoát nếu sai *(mô hình, viết `validate()` của riêng bạn)*.

### 1.7 `.env`, môi trường thật, và test

- `.env` **không ghi đè** biến môi trường thật [chạy]: `.env` có `APP__SERVER__PORT=5555`; chạy thường → port 5555; chạy với `APP__SERVER__PORT=6666` → **6666**. Đúng ý: môi trường production thắng file dev.
- Trong test, đừng `set_var` toàn cục: **ở Edition 2024 `std::env::set_var` là `unsafe`** (đã biên dịch: `error[E0133]: call to unsafe function set_var is unsafe and requires unsafe block`) vì đổi môi trường khi luồng khác đang đọc là hành vi không xác định; thử nghiệm song song dễ đua. Dùng **`Environment::source(Some(map))`** để tiêm "môi trường giả":

  ```rust
  let mut m = std::collections::HashMap::new();
  m.insert("APP__SERVER__PORT".to_string(), "7777".to_string());
  let port = Config::builder()
      .set_default("server.port", 1)?
      .add_source(Environment::with_prefix("APP").separator("__").source(Some(m)))
      .build()?.get_int("server.port")?;       // 7777, không đụng môi trường thật  [đã chạy]
  ```

Java: `@TestPropertySource(properties = …)` ↔ `Environment::source`.

---

## PHẦN 2 — TRACING & STRUCTURED LOGGING

### 2.1 So sánh với Spring (SLF4J + MDC) — và bẫy `span.enter()` [chạy]

```text
Spring + Logback: MDC dùng ThreadLocal → mất khi công việc nhảy sang thread khác (reactive, @Async, virtual thread nếu không truyền)
Rust tracing:     span gắn vào TASK (Future) khi dùng .instrument(span) / #[instrument]  → đi theo qua .await
```

Nhưng chỉ khi bạn dùng **đúng cách**. Hai task đan xen trên **cùng một luồng** (`current_thread`):

```rust
// SAI: giữ guard của span.enter() qua .await
let a = async { let s = info_span!("req", id = "A"); let _g = s.enter(); work("A").await };
let b = async { let s = info_span!("req", id = "B"); let _g = s.enter(); work("B").await };
tokio::join!(a, b);
```

```text
 INFO req{id="A"}: A: bắt đầu step=1
 INFO req{id="A"}:req{id="B"}: B: bắt đầu step=1      ← log của B bị gắn thêm span A!
 INFO req{id="A"}:req{id="B"}: B: kết thúc step=2
 INFO req{id="A"}: A: kết thúc step=2
```

```rust
// ĐÚNG: gắn span vào future
let a = work("A").instrument(info_span!("req", id = "A"));
let b = work("B").instrument(info_span!("req", id = "B"));
tokio::join!(a, b);
```

```text
 INFO req{id="A"}: A: bắt đầu step=1
 INFO req{id="B"}: B: bắt đầu step=1
 INFO req{id="B"}: B: kết thúc step=2
 INFO req{id="A"}: A: kết thúc step=2         ← đúng
```

> [!bug] Quy tắc: trong code `async`, **không giữ `span.enter()` qua `.await`**. Dùng `.instrument(span)` hoặc `#[instrument]` (macro này tự dùng `.instrument` cho `async fn`). `enter()` chỉ an toàn trong đoạn **đồng bộ** không có `.await`. (Bản cũ ở §2.1 minh họa bằng `let _guard = span.enter()` — đã sửa.)

### 2.2 Setup

```toml
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter", "json"] }
tracing-opentelemetry = "0.34"       # tùy chọn; đi cùng opentelemetry 0.33 / opentelemetry_sdk
```

Chọn **định dạng theo cấu hình lúc chạy**, không theo `cfg(debug_assertions)` (bản cũ chọn theo profile build: bạn khó bật JSON ở staging bản debug hay đọc log text ở production khi điều tra):

```rust
pub fn init_tracing(cfg: &ObservabilityConfig) {
    use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};
    let filter = EnvFilter::try_from_default_env()                 // RUST_LOG ưu tiên
        .unwrap_or_else(|_| EnvFilter::new(&cfg.log_level));
    let json = std::env::var("LOG_FORMAT").is_ok_and(|v| v == "json");
    let r = tracing_subscriber::registry().with(filter);
    if json {
        r.with(tracing_subscriber::fmt::layer().json().with_current_span(true).with_span_list(false)).init();
    } else {
        r.with(tracing_subscriber::fmt::layer().with_target(true)).init();
    }
}
```

Một dòng JSON thật (đã chạy; bỏ trường thời gian để dễ đọc):

```json
{"level":"INFO","fields":{"message":"Request completed","status":200,"duration_ms":3},"target":"tr1","span":{"method":"GET","request_id":"abc-123","name":"http_request"}}
```

→ `with_current_span(true)` đưa các trường của span (ví dụ `request_id`) vào **mỗi dòng log** — chính là thứ MDC làm.

### 2.3 Structured logging & `#[instrument]` [chạy]

```rust
#[instrument(skip_all, fields(email = %dto.email), err)]
pub async fn create_user(pool: &PgPool, dto: CreateUserDto) -> Result<User, AppError> {
    info!("Creating user");
    let user = sqlx::query_as!(User, /* … */).fetch_one(pool).await?;
    info!(user_id = user.id, "User created");
    Ok(user)
}
```

Đo 4 biến thể:

```text
#[instrument]                         → login_bad{user="an" password="mat-khau-bi-lo"}: đăng nhập      ← LỘ MẬT KHẨU
#[instrument(skip_all, fields(user = %dto.email))] → login_good{user=an@pdms.vn}: đăng nhập             ← an toàn
#[instrument(skip(dto), err, ret)]   → create{id=5}: return=5        và        create{id=0}: error=id=0
```

- **Mặc định `#[instrument]` ghi tất cả tham số bằng `Debug`**: mật khẩu, token, `Authorization` sẽ vào log. Quy tắc: luôn `skip_all` rồi liệt kê `fields(...)` mong muốn.
- `%x` = Display, `?x` = Debug. `err` ghi lỗi trả về ở mức ERROR; `ret` ghi giá trị trả về (cẩn thận dữ liệu nhạy cảm).
- **Tránh log hai lần**: `error!` trong repo rồi middleware lại log lỗi → một lỗi, hai dòng. Chọn **một nơi** (thường ở biên: middleware/handler) để log lỗi.

### 2.4 Request ID middleware

```rust
pub async fn tracing_middleware(req: Request, next: Next) -> Response {
    let request_id = req.headers().get("x-request-id").and_then(|h| h.to_str().ok())
        .filter(|s| s.len() <= 64)                      // đừng tin dữ liệu client: giới hạn độ dài
        .map(String::from).unwrap_or_else(|| Uuid::new_v4().to_string());
    let span = info_span!("http_request", request_id = %request_id, method = %req.method(), path = %req.uri().path());
    async move {
        let start = std::time::Instant::now();
        let mut response = next.run(req).await;
        info!(status = response.status().as_u16(), duration_ms = start.elapsed().as_millis() as u64, "Request completed");
        if let Ok(v) = request_id.parse() { response.headers_mut().insert("x-request-id", v); }
        response
    }.instrument(span).await
}
```

Khác bản cũ: giới hạn độ dài request-id (chống log phình/log injection), không `unwrap()` khi gán header. Trong thực tế, `tower_http::TraceLayer` + `SetRequestIdLayer/PropagateRequestIdLayer` làm sẵn việc này — Bài 11 đã **đo**: `TraceLayer` log ở mức **DEBUG** (filter `info` ⇒ 0 dòng; `info,tower_http=debug` ⇒ 2 dòng), request-id của client được giữ.

### 2.5 Bộ lọc `EnvFilter` [chạy]

```text
EnvFilter::new("info,tr1=warn")     → info!(…) từ target tr1 bị lọc; warn! đi qua
EnvFilter::try_new("info,[[[")      → Err("invalid filter directive")
EnvFilter::new("khong_hop_le===")   → KHÔNG panic, in cảnh báo ra stderr rồi dùng filter = "error"
                                       ("ignoring `khong_hop_le===`: error parsing level filter: expected one of "off","error","warn",…")
```

→ `RUST_LOG` gõ sai ⇒ bạn lặng lẽ **chỉ thấy ERROR**. Dùng `try_new`/`try_from_default_env` và xử lý `Err` rõ ràng (log và dùng mặc định có chủ đích). Mẫu hay dùng: `info,sqlx=warn,tower_http=debug,hyper=warn`.

### 2.6 Khởi tạo một lần; test dùng `try_init` [chạy]

```text
init() lần 2          → panic: failed to set global default subscriber: SetGlobalDefaultError("a global default trace dispatcher has already been set")
try_init() lần 2      → Err("a global default trace dispatcher has already been set")
```

Trong test (nhiều test cùng tiến trình) luôn dùng `try_init`, kèm `with_test_writer()` để log gắn vào cơ chế bắt đầu ra của libtest:

```rust
fn init() { let _ = tracing_subscriber::fmt().with_test_writer().try_init(); }
```

Đo: test **pass** ⇒ không in log; test **fail** ⇒ log hiện cùng lỗi; `-- --nocapture` ⇒ hiện tất cả.

### 2.7 OpenTelemetry & ghi file

- **Đã chạy**: `tracing_opentelemetry::layer().with_tracer(provider.tracer("pdms-service"))` với `SdkTracerProvider::builder().build()` (không exporter) biên dịch và chạy; `provider.shutdown()` → `Ok`. **Chưa** xuất tới collector (cần `opentelemetry-otlp` 0.33.x + Collector/Tempo) — *tự kiểm chứng*.
- `tracing_appender::non_blocking(writer)` trả `(writer, guard)`; **giữ `guard` tới cuối chương trình** (drop = flush). Trên Kubernetes nên log ra **stdout** và để hạ tầng thu thập (Bài 16).

---

## PHẦN 3 — TESTING

### 3.1 So sánh hệ test

```mermaid
flowchart TB
  U["Unit (#[cfg(test)] cùng file)<br/>nhanh nhất · mockall cho phụ thuộc"] --> H["Handler (axum-test / oneshot)<br/>router thật, repo in-memory hoặc mock"]
  H --> D["DB (#[sqlx::test])<br/>Postgres thật, DB riêng mỗi test"]
  D --> E2E["E2E (Docker compose)<br/>ít, chậm"]
```

| Java/Spring | Rust |
|---|---|
| `@SpringBootTest` (full context) | khởi tạo `Router` thẳng trong test — không có "context startup" |
| `@WebMvcTest` | `axum_test::TestServer::new(router)` |
| `@DataJpaTest` + `@Transactional` | `#[sqlx::test]` (DB riêng, **không** rollback) |
| Mockito | `mockall` |
| Testcontainers | Postgres do bạn cung cấp + `#[sqlx::test]` (hoặc crate `testcontainers`, chưa thử) |

### 3.2 Unit test (giữ như bản cũ)

```rust
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn password_hash_roundtrip() { /* … */ }
    #[tokio::test] async fn async_logic() { /* … */ }     // runtime mặc định: current_thread
}
```

`#[tokio::test]` mặc định chạy **`current_thread`**; cần đa luồng: `#[tokio::test(flavor = "multi_thread", worker_threads = 2)]`. Bản cũ dùng `Claims { sub: 1, exp: … as usize }` — đổi theo Bài 13 (`sub: String`, `exp: u64`).

### 3.3 Handler test với `axum-test` [chạy]

```toml
[dev-dependencies]
axum-test = "21"           # bản ổn định tại 22/12/2026 (22.0.0-rc.1 là bản thử)
```

```rust
use axum::http::StatusCode;
use axum_test::TestServer;
use serde_json::json;

fn server() -> TestServer { TestServer::new(build_router(Arc::new(MemRepo::default()))) }   // KHÔNG .unwrap()

#[tokio::test]
async fn create_ok() {
    let s = server();
    let r = s.post("/api/v1/users").json(&json!({"name":"Alice","email":"a@t.com"})).await;
    r.assert_status(StatusCode::CREATED);                  // không có assert_status_created
    assert_eq!(r.json::<serde_json::Value>()["name"], "Alice");
}
#[tokio::test] async fn duplicate_is_400() { /* gửi 2 lần cùng email → assert_status_bad_request(), body["error"] == "bad_request" */ }
#[tokio::test] async fn missing_field_is_422() { s.post(..).json(&json!({"name":"A"})).await.assert_status_unprocessable_entity(); }
#[tokio::test] async fn auth_required() { s.get("/api/v1/profile").await.assert_status_unauthorized(); }
#[tokio::test] async fn auth_ok() { s.get("/api/v1/profile").authorization_bearer("good").await.assert_status_ok(); } // hoặc .add_header("Authorization", "Bearer good")
#[tokio::test] async fn unknown_route() { s.get("/nope").await.assert_status_not_found(); }
```

7 test như trên **đều pass** (đã chạy). Khác biệt API so với bản cũ:
- `TestServer::new(app)` **trả `TestServer`** (panic khi lỗi); muốn `Result` dùng `TestServer::try_new`. `.unwrap()` ở bản cũ → lỗi biên dịch.
- Không có `assert_status_created`; dùng `assert_status(StatusCode::CREATED)`. Có: `assert_status_ok/bad_request/unauthorized/forbidden/not_found/unprocessable_entity/success`.
- `.authorization_bearer(token)` thay cho `format!("Bearer {}")`; `.add_header(name, value)` nhận 2 tham số.
- Thiếu field JSON → **422**, không phải 400 (đã đo ở Bài 10).
- Có thể không dùng `axum-test` mà gọi `router.oneshot(Request)` của `tower` (như Bài 10) — ít phụ thuộc hơn nhưng nhiều boilerplate.

### 3.4 Database test với `sqlx::test`

```rust
#[sqlx::test(migrations = "./migrations")]
async fn create_user(pool: PgPool) {
    sqlx::query("INSERT INTO users (name,email) VALUES ($1,$2)").bind("A").bind("a@t.com").execute(&pool).await.unwrap();
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM users").fetch_one(&pool).await.unwrap();
    assert_eq!(n, 1);                          // luôn 1: mỗi test một DB riêng, bắt đầu rỗng
}
```

> [!bug] Đính chính: **không phải rollback**. Mỗi test nhận một **database mới** (`_sqlx_test_<ngẫu nhiên>`) đã áp migration; xóa khi pass, **giữ lại khi fail** (Bài 12 §9). Cần `DATABASE_URL` và role có quyền tạo DB.

Đo: **20** test như trên (mỗi test tạo DB + áp migration), 2 luồng test: **1,17 s** và **1,24 s** (hai lần chạy), sau đó **0** database `_sqlx_test_*` còn sót. Tức vài chục mili-giây/test — đủ nhanh để dùng thay vì mock cho tầng repository. `query!` macro vẫn cần `DATABASE_URL`/`.sqlx` lúc biên dịch (Bài 12 §3).

### 3.5 Mock với `mockall` — các bẫy `async fn` trong trait [chạy]

**Bẫy 1 — `Arc<dyn Trait>` với `async fn` native không biên dịch:**

```rust
pub trait UserRepository: Send + Sync { async fn find_by_id(&self, id: i64) -> Result<Option<User>, AppError>; }
pub struct UserService { repo: Arc<dyn UserRepository> }
```

```text
error[E0038]: the trait `UserRepository` is not dyn compatible
  … because method `find_by_id` is `async`
```

⇒ dùng **generic** (`UserService<R: UserRepository>`) hoặc `#[async_trait]` nếu thật sự cần `dyn`.

**Bẫy 2 — future của `async fn` trong trait *không đảm bảo `Send`*, nên handler generic bị từ chối:**

```text
error[E0277]: the trait bound `fn(State<AppState<R>>, Json<CreateUser>) -> … {create_user::<R>}: Handler<_, _>` is not satisfied
```

Sửa: khai báo trả về `impl Future + Send`:

```rust
#[automock]
pub trait UserRepository: Send + Sync {
    fn find_by_id(&self, id: i64) -> impl std::future::Future<Output = Result<Option<User>, AppError>> + Send;
    fn create(&self, name: String, email: String) -> impl std::future::Future<Output = Result<User, AppError>> + Send;
}
// impl cho kiểu thật vẫn viết `async fn` bình thường (body Send là đủ)
```

**Bẫy 3 — mock trả về `Pin<Box<…>>`:**

```rust
m.expect_find_by_id()
 .with(eq(999i64)).times(1)
 .returning(|_| Box::pin(async { Ok(None) }));        // KHÔNG phải `|_| Ok(None)` → E0308 expected Pin<Box<…>>
```

**Bẫy 4 — thứ tự attribute với `async_trait`:** `#[automock] #[async_trait]` (đúng). Đảo thành `#[async_trait] #[automock]` ⇒ `returning(|_| Ok(()))` lỗi `E0308 expected Pin<Box<…>>`… **đã đo**. Với `async_trait`, `dyn` hoạt động: `let d: Arc<dyn Mailer> = Arc::new(MockMailer::new())`.

**Bẫy 5 — mock không thấy ở `tests/`:** `#[cfg_attr(test, automock)]` chỉ sinh `MockXxx` khi biên dịch **chính crate này ở chế độ test**; thư mục `tests/` liên kết với crate thư viện *không* ở chế độ `cfg(test)` ⇒ `error[E0432]: unresolved import bai15::MockMailer` (đã đo). Dùng feature (`#[cfg_attr(feature = "mock", automock)]`) hoặc đặt mock trong `tests/`.

Kiểm tra số lần gọi: `times(1)` mà gọi 2 lần ⇒ test **panic** (đã chạy với `#[should_panic]`).

> [!tip] Với tầng DB, ưu tiên **test với Postgres thật** (`sqlx::test`) hơn là mock repository — mock chỉ chứng minh bạn gọi đúng hàm, không chứng minh SQL đúng. Dùng mockall cho phụ thuộc ngoài (email, HTTP, Kafka).

### 3.6 Tổ chức test

```text
tests/
├── common/
│   └── mod.rs         ← helper dùng chung (`mod common;` ở mỗi file test). Dùng `common/mod.rs`, KHÔNG `common.rs`
├── api.rs             ← handler tests (mỗi file trong tests/ là một crate test riêng)
├── dbbulk.rs          ← sqlx::test
src/
└── services/user_service.rs  ← `#[cfg(test)] mod tests { … }` unit test ngay trong file
```

Mỗi file trực tiếp dưới `tests/` biên dịch thành **một binary riêng** (theo Cargo book): nhiều file ⇒ nhiều lần liên kết; gom các test cùng nhóm vào một file nếu thời gian biên dịch tăng. `cargo test` chạy **song song** theo số CPU (`RUST_TEST_THREADS` để đổi) — test dùng chung tài nguyên toàn cục (cổng cố định, biến môi trường, một DB) sẽ đua; nên mỗi test có tài nguyên riêng (đó là lý do `sqlx::test` tạo DB riêng).

### 3.7 Tốc độ test — chỉ số đo được

> [!note] Bản cũ có bảng "Spring 2–5 phút vs Rust 10–30 giây" **không có nguồn** → đã xóa. Dưới đây là số đo của bài này (không so với Spring).

```text
100 test handler axum-test, mỗi test 2 request, repo in-memory, release :  0,01 s  (không tính biên dịch)
20  test #[sqlx::test] (DB riêng + migrations mỗi test), 2 luồng        :  1,17–1,24 s
```

Điều **không** có trong con số: **thời gian biên dịch** — với Rust thường chiếm phần lớn vòng lặp phát triển (lần đầu build rdkafka mất ≈2 phút, Bài 14). Giảm bằng cache (`sccache`/cache `target`), `cargo check`, tách crate; *chưa đo ở bài này*.

---

## 4. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | secret xuất hiện trong log | `derive(Debug)` + `String` | `SecretString`; `skip` trong `#[instrument]` |
| 2 | cấu hình gõ sai tên vẫn "chạy" | serde bỏ qua trường lạ | `deny_unknown_fields` |
| 3 | `APP_SERVER_PORT` không có tác dụng | dùng một gạch dưới | `APP__SERVER__PORT` |
| 4 | `APP_ENV` gõ sai nạp cấu hình dev | `required(false)` | log lớp đã nạp, validate sau khi nạp |
| 5 | `E0133 set_var` | Edition 2024 | `Environment::source(Some(map))` / `unsafe` có kiểm soát |
| 6 | log của request này lẫn span request khác | `span.enter()` qua `.await` | `.instrument(span)` / `#[instrument]` |
| 7 | mật khẩu trong log | `#[instrument]` không `skip` | `skip_all` + `fields` |
| 8 | chỉ thấy log ERROR | `RUST_LOG` sai cú pháp → filter `error` | `try_new`, kiểm lỗi |
| 9 | panic `SetGlobalDefaultError` | `init()` hai lần | `try_init()` trong test |
| 10 | `.unwrap()` trên `TestServer::new` không biên dịch | API trả `TestServer` | bỏ `.unwrap()` hoặc `try_new` |
| 11 | `E0038 not dyn compatible` | `async fn` native + `dyn` | generic hoặc `async_trait` |
| 12 | `E0277 Handler<_,_> not implemented` | future trong trait không `Send` | `-> impl Future + Send` |
| 13 | mock `E0308 expected Pin<Box<…>>` | `returning` thiếu `Box::pin` / sai thứ tự attribute | `Box::pin(async {…})`; `#[automock]` trước `#[async_trait]` |
| 14 | `unresolved import MockXxx` trong `tests/` | `cfg_attr(test, automock)` | feature `mock` |
| 15 | test chạy song song hỏng thất thường | tài nguyên chung | tài nguyên riêng mỗi test; `RUST_TEST_THREADS=1` để chẩn đoán |

---

## 5. Java ↔ Rust

| Spring | Rust |
|---|---|
| `@ConfigurationProperties` | `#[derive(Deserialize)]` + `config` |
| `application-{profile}.yml` | `config/{APP_ENV}.toml` |
| `@Value("${...}")` | field trong struct cấu hình |
| `SPRING_*` env | `APP__A__B` |
| `toString()` lộ mật khẩu | `SecretString` |
| SLF4J `MDC.put` | span fields + `.instrument` |
| Logback JSON encoder | `fmt().json()` |
| `@Slf4j` + `log.info` | `tracing::info!` |
| `@Timed`/Micrometer span | `#[instrument]` + `tracing-opentelemetry` |
| Mockito `when().thenReturn()` | `expect_x().returning()` |
| `@SpringBootTest` | `build_router()` trong test |

---

## 6. Bài tập

### Mức 1 — Nhớ
1. Thứ tự ưu tiên các lớp config? Biến `APP__SERVER__PORT` ánh xạ tới khóa nào?
2. Vì sao `#[instrument]` mặc định nguy hiểm? Cách sửa?
3. `.instrument(span)` khác `span.enter()` thế nào trong code async?
4. `#[sqlx::test]` cô lập dữ liệu bằng cách nào?

### Mức 2 — Hiểu
5. Giải thích đầu ra `req{id="A"}:req{id="B"}` ở thí nghiệm `enter()`.
6. Vì sao `async fn` native trong trait làm handler Axum generic không biên dịch, và `impl Future + Send` giải quyết thế nào?
7. Vì sao `#[cfg_attr(test, automock)]` làm mock biến mất ở `tests/`?
8. Vì sao `required(false)` + gõ sai `APP_ENV` là nguy hiểm, bạn phòng thế nào?

### Mức 3 — Áp dụng (PDMS)
9. Triển khai `load_config()` đầy đủ: `default.toml` + `production.toml` + env, `SecretString`, `deny_unknown_fields`, `validate()`; viết test bằng `Environment::source` cho: ghi đè, lỗi kiểu, thiếu trường, giá trị ngoài khoảng.
10. Viết `tracing_middleware` (request-id, giới hạn độ dài) và test: gọi 2 request đồng thời, khẳng định **mỗi dòng log** chứa đúng `request_id` của nó (gợi ý: `with_writer` ghi vào `Arc<Mutex<Vec<u8>>>` + định dạng JSON).
11. Viết bộ test CRUD `/documents` gồm: success, 422 thiếu field, 404, trùng (400/409), 401/403 — 3 tầng (mock cho Kafka producer, `sqlx::test` cho repo, `axum-test` cho handler).
12. Đo thời gian bộ test của bạn: tách rõ thời gian biên dịch và thời gian chạy; thử `--test-threads=1` rồi mặc định, và giải thích khác biệt.

<details>
<summary>💡 Gợi ý</summary>

- (1) mặc định < `default.toml` < `{env}.toml` < biến môi trường; `server.port`.
- (2) ghi mọi tham số bằng Debug → `skip_all` + `fields(...)`.
- (5) guard `enter()` của A vẫn "đang vào" khi B chạy trên cùng luồng ⇒ span A là cha của span B.
- (6) future trả về từ `async fn` trong trait không đảm bảo `Send` (generic không biết); `impl Future + Send` ràng buộc điều đó.
- (10) cần `with_current_span(true)` và `.json()`; so khớp `span.request_id` trong từng dòng.
</details>

### ✅ Tự kiểm tra
- [ ] Secret không bao giờ xuất hiện trong log/`Debug`.
- [ ] Config có `deny_unknown_fields` và bước `validate()`; lỗi cấu hình dừng tiến trình khi khởi động.
- [ ] Không có `span.enter()` giữ qua `.await`; mọi `#[instrument]` có `skip_all`.
- [ ] `init_tracing` chọn định dạng theo cấu hình; test dùng `try_init` + `with_test_writer`.
- [ ] Trait cần mock/handler generic dùng `impl Future + Send` (hoặc `async_trait` khi cần `dyn`).
- [ ] Test DB dùng Postgres thật; tôi biết `sqlx::test` tạo DB riêng chứ không rollback.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: Middleware, TraceLayer, request-id]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: sqlx::test, pool, migration]]
- [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13: Claims, JWT, cấu hình bí mật]]
- [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka|Bài 14: mock Kafka producer, shutdown]]
- [[Rust-Zero-To-Hero/Bai-15b-Testing-Documentation-Deep-Dive|Bài 15b: Testing & Documentation chuyên sâu]] · [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c: Hệ sinh thái logging]]
- [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16: Deployment]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
