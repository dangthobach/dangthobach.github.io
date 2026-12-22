---
type: course
domain: languages/rust
status: active
created: 2026-08-26
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, logging, tracing, observability, axum, tracing-appender]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]]", "[[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]"]
---

# Bài 15c: Logging Ecosystem & Request Logging Thực Chiến

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): `tracing 0.1.45`, `tracing-subscriber 0.3.24`, `tracing-appender 0.2.6`, `axum 0.8.9`, `tower 0.5.3`, `tower-http 0.7.1` (bản cargo chọn khi thêm mới), `serde_json 1.0.157`. Phiên bản các crate trong bảng §1: `log 0.4.35`, `env_logger 0.11.13`, `fern 0.7.1`, `slog 2.8.3`, `tracing-log 0.2.0` (từ `cargo search`).
> - **Mô hình, không phải production:** các số đo thời gian ở §7 dùng *writer giả có `sleep(50µs)` mỗi lần ghi* để mô phỏng I/O chậm — chúng minh họa **hành vi** (chặn/không chặn, mất dòng), không phải tốc độ stdout/đĩa thật.
> - **Chưa chạy:** Loki/ELK/Fluent Bit thật, `OtelAxumLayer` (xem Bài 34), `tower_http::TraceLayer` với OpenTelemetry exporter, xoay file qua nửa đêm.

> [!abstract] Sau bài này bạn làm được
> 1. Chọn đúng thư viện logging (`log` vs `tracing`) và giải thích bằng cơ chế, không bằng cảm tính.
> 2. Cấu hình JSON log + writer **không chặn** mà không làm mất dòng log cuối (guard, timeout 1 giây, hàng đợi).
> 3. Viết access-log middleware Axum 0.8 đúng thứ tự layer, đúng kiểu dữ liệu JSON, đúng level theo status.
> 4. Log body an toàn: redact **lồng nhau**, cắt chuỗi không panic trên UTF-8, không làm mất body của handler.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Toàn bộ kiến thức cũ được giữ. Các chỗ sau đã **đo** và sửa/bổ sung:
> 1. **`elapsed_ms` kiểu `u128` thành *chuỗi* trong JSON** (`"elapsed_ms":"0"`): `tracing` không có kiểu giá trị `u128` gốc nên rơi về Debug → Loki/ELK không tính được số. Sửa: `as_millis() as u64` (§3).
> 2. **`redact_body` bản cũ chỉ redact cấp cao nhất**: `{"user":{"password":"123456"}}` **không bị che** (bài tập 3 của bản cũ nêu đúng vấn đề này). Bản mới đệ quy, không phân biệt hoa/thường, đi vào mảng (§4).
> 3. **`truncate_for_log` bản cũ có thể panic** khi byte thứ `MAX` nằm giữa một ký tự UTF-8: `byte index 2048 is not a char boundary` (đo, với tiếng Việt/Unicode). Sửa bằng `is_char_boundary` (§4).
> 4. **Drop `WorkerGuard` sớm không chỉ "mất dòng cuối"**: guard chờ tối đa ≈1 giây khi drop, quá hạn là **bỏ** các dòng còn trong hàng đợi (đo: 8.268/20.000 dòng được ghi). Nếu guard bị drop *ngay* (`let _ = init()`), file ghi 0 dòng (§2.3).
> 5. **Chế độ mặc định của `non_blocking` là *lossy***: hàng đợi đầy thì dòng bị **bỏ im lặng** (đo: buffer 1000 → chỉ ghi 1.078/20.000); `lossy(false)` đổi mất dòng lấy chặn caller (đo: 2.427 ms) (§2.2).
> 6. **File rolling có hậu tố ngày**: `rolling::daily(dir, "service.log")` tạo `service.log.2026-12-21` chứ không phải `service.log` (đo) (§5).
> 7. Bổ sung: cầu nối `log`→`tracing`, thứ tự layer **đã chạy** với span, middleware đọc body trả lại đúng cách, bẫy "quên đóng gói lại body".

---

## 1. Bản đồ hệ sinh thái logging Rust — chọn cái nào?

| Crate | Vai trò | Khi dùng |
|---|---|---|
| `log` (0.4.35) | Facade tối giản (giống SLF4J) — chỉ định nghĩa macro `info!/warn!/error!`, không tự in ra đâu cả | Thư viện dùng chung, không quyết định implementation |
| `env_logger` (0.11.13) | Backend đơn giản cho `log`, in ra stdout theo `RUST_LOG` | CLI tool nhỏ, script, không cần structured log |
| `fern` (0.7.1) | Backend linh hoạt hơn cho `log` (nhiều output, custom format) | Khi cần multi-output nhưng vẫn ở hệ `log`, ít dùng trong service hiện đại |
| **`tracing`** (0.1.45) | Framework structured, **span-aware** (theo dõi được ngữ cảnh xuyên async task) | **Mặc định cho mọi service production, đặc biệt có async/Tokio** |
| `slog` (2.8.3) | Structured logging, ra trước `tracing`, cộng đồng đang giảm dần | Legacy project — không chọn cho project mới |

**Quyết định thực dụng cho PDMS:** luôn dùng `tracing` + `tracing-subscriber`. Lý do cốt lõi không phải "mới hơn là tốt hơn" mà là kỹ thuật: `log` chỉ ghi được **một dòng độc lập**, không biết dòng đó thuộc request nào khi có hàng nghìn task async chạy xen kẽ trên cùng thread pool. `tracing` gắn mỗi log vào 1 **span** (ngữ cảnh) — nhờ đó `request_id`/`trace_id` tự động đi theo, kể cả khi code nhảy qua `.await` nhiều lần và scheduler đổi OS thread giữa chừng (điều `log`+MDC kiểu Java/Log4j **không** làm được đúng trong môi trường async, vì `ThreadLocal` gãy khi task nhảy thread).

### 1.1 Thư viện bên thứ ba dùng `log` thì sao? [chạy]

Nhiều crate vẫn phát log qua `log::info!`. Nếu bạn khởi tạo bằng `tracing_subscriber::registry()…init()` (feature mặc định `tracing-log` bật), `init()` **tự cài cầu nối `log`→`tracing`**, nên log của thư viện vẫn xuất hiện cùng định dạng:

```text
2026-12-21T18:34:53.288736Z  INFO lg1: từ thư viện dùng crate `log`
2026-12-21T18:34:53.288776Z  INFO lg1: từ tracing
```

⇒ Không cần `env_logger` song song. (Nếu tắt default-features của `tracing-subscriber`, phải tự gọi `tracing_log::LogTracer::init()` — *chưa thử*.)

---

## 2. Setup `tracing` — output tối thiểu cần có

```rust
// Cargo.toml
// tracing = "0.1"
// tracing-subscriber = { version = "0.3", features = ["env-filter", "json"] }
// tracing-appender = "0.2"

use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

fn init_logging() -> tracing_appender::non_blocking::WorkerGuard {
    // Non-blocking writer — QUAN TRỌNG: ghi log không được block async runtime
    let (non_blocking, guard) = tracing_appender::non_blocking(std::io::stdout());

    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .with(
            tracing_subscriber::fmt::layer()
                .json()                          // structured JSON — bắt buộc cho log aggregator (Loki/ELK)
                .with_writer(non_blocking)        // không block executor thread khi ghi I/O
                .with_current_span(true)          // tự inject span context (trace_id ở Bài 34) vào mỗi dòng
                .with_target(true)
        )
        .init();

    guard // PHẢI giữ guard sống tới hết main() — drop sớm sẽ mất log cuối cùng chưa flush
}

#[tokio::main]
async fn main() {
    let _guard = init_logging();
    tracing::info!("Service starting");
    // ...
}
```

**Vì sao non-blocking bắt buộc:** `tracing::info!()` trong 1 async handler mà ghi thẳng ra file/stdout đồng bộ (blocking I/O) sẽ **block luôn worker thread của Tokio** trong khoảnh khắc đó — dưới tải cao, hàng nghìn request log cùng lúc có thể làm nghẽn cả service dù logic nghiệp vụ không hề chậm. `tracing-appender::non_blocking` đẩy việc ghi thật sự sang 1 thread riêng qua channel.

**`RUST_LOG` — điều khiển log level không cần recompile:**

```bash
RUST_LOG=info cargo run
RUST_LOG=pdms_core=debug,sqlx=warn,tower_http=info cargo run  # per-module level, giống Logback logger config
```

(Cú pháp lọc theo module và hành vi khi `EnvFilter` nhận chuỗi rác đã đo ở [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]].)

### 2.1 Hình dạng JSON thật [chạy]

```json
{"timestamp":"2026-12-21T18:34:51.740917Z","level":"WARN",
 "fields":{"message":"request completed with client error","method":"GET","path":"/nope","status":404,"elapsed_ms":0,"ip":"unknown"},
 "target":"ac1",
 "span":{"method":"GET","request_id":"req-42","uri":"/ok","name":"http"},
 "spans":[{"method":"GET","request_id":"req-42","uri":"/ok","name":"http"}]}
```

Các field của bạn nằm trong `fields`; `span` là span hiện tại, `spans` là chuỗi từ gốc tới hiện tại (chỉ có khi dòng log nằm **trong** một span — xem §6).

### 2.2 `non_blocking` thực sự làm gì — hàng đợi, **lossy**, guard [chạy]

`non_blocking(writer)` trả `(NonBlocking, WorkerGuard)`: log được đẩy vào một **hàng đợi có giới hạn** (mặc định theo tài liệu là 128.000 dòng), một thread riêng lấy ra và ghi. Mặc định **lossy**: hàng đợi đầy thì **bỏ dòng mới** thay vì chặn. Cấu hình: `NonBlockingBuilder::default().lossy(false).buffered_lines_limit(n).finish(writer)`.

Thí nghiệm: 20.000 dòng `info!`, writer giả `sleep(50µs)` mỗi lần ghi:

| Cấu hình | Thời gian gọi `info!` xong | Dòng ghi được |
|---|---|---|
| **Đồng bộ** (`fmt` ghi thẳng vào writer chậm) | **2.380 ms** | 20.000 |
| `non_blocking` mặc định, chờ 4 s rồi mới drop guard | **7,8 ms** | 20.000 |
| `non_blocking`, buffer 1000, `lossy(true)` | 9,5 ms | **1.078** — phần còn lại **bị bỏ im lặng** |
| `non_blocking`, buffer 1000, `lossy(false)` | **2.427 ms** (caller bị chặn lại) | 20.000 |

- Vì sao "đồng bộ" chậm 300 lần: mỗi `info!` chờ writer; trong handler async đó là thời gian **một worker thread Tokio bị giữ** (Bài 9c).
- **Lựa chọn thiết kế:** lossy = ưu tiên độ trễ của request, chấp nhận mất log khi quá tải; `lossy(false)` = không mất log nhưng backpressure kéo request chậm theo. Với **log kiểm toán** (audit) hãy dùng đường riêng đáng tin cậy (outbox/Kafka, Bài 14), đừng dựa vào log thông thường.

### 2.3 `WorkerGuard` và hạn 1 giây [chạy]

| Tình huống | Kết quả đo |
|---|---|
| Giữ guard, chờ worker xả hết, mới drop | 20.000/20.000 dòng; `drop` mất 1,3 ms |
| **Drop guard ngay sau khi đẩy 20.000 dòng** | `drop(guard)` **chặn đúng ≈1.000 ms** rồi bỏ cuộc → chỉ **8.268** dòng được ghi, phần còn lại mất |
| `rolling::daily` + guard bị drop **trước khi** ghi (kiểu `let _ = init()`) | file có **0** dòng; guard giữ tới cuối → 5 dòng |

⇒ Quy tắc: (1) giữ guard bằng **tên biến** (`let _guard = …`, không phải `let _ = …`) trong `main` cho tới khi thoát; (2) khi tắt service, để worker có thời gian xả hết (graceful shutdown, Bài 16) — guard chỉ chờ tối đa ≈1 giây.

---

## 3. Log Mọi Request/Response — Middleware thực dụng

Bài 34 dùng `OtelAxumLayer` cho **tracing span** (phục vụ Jaeger). Nhưng để có **access log** truyền thống (1 dòng JSON gọn cho mỗi request, dễ grep/filter, không cần mở Jaeger) — viết middleware riêng:

```rust
use axum::{extract::Request, middleware::Next, response::Response};
use std::time::Instant;

pub async fn access_log_middleware(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let user_agent = req.headers()
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown")
        .to_string();
    let client_ip = req.headers()
        .get("x-forwarded-for") // đứng sau load balancer/ingress — không dùng peer addr trực tiếp
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown")
        .to_string();

    let start = Instant::now();
    let response = next.run(req).await; // gọi tiếp handler thật
    let elapsed_ms = start.elapsed().as_millis() as u64;   // ★ ĐÍNH CHÍNH: u64, không phải u128 (xem dưới)
    let status = response.status().as_u16();

    // 1 dòng JSON duy nhất mỗi request — trace_id tự có nhờ span context (Bài 34)
    if status >= 500 {
        tracing::error!(%method, %path, status, elapsed_ms, %client_ip, %user_agent, "request completed with server error");
    } else if status >= 400 {
        tracing::warn!(%method, %path, status, elapsed_ms, %client_ip, "request completed with client error");
    } else {
        tracing::info!(%method, %path, status, elapsed_ms, "request completed");
    }

    response
}
```

> [!bug] Đính chính: `as_millis()` trả `u128` ⇒ JSON ra **chuỗi**
> Bản cũ ghi `let elapsed_ms = start.elapsed().as_millis();`. Đo với middleware này: `"elapsed_ms":"0"` (chuỗi). Sau `as u64`: `"elapsed_ms":0` (số). Kiểu `u128` không có đường ghi số trực tiếp trong `tracing`, nên rơi về dạng Debug/chuỗi; Loki/ELK sẽ không `sum`/`avg`/vẽ biểu đồ được trên trường chuỗi. (Cùng bẫy với số lớn ở JSON: Bài 13.)

### 3.1 Kết quả chạy thật (Axum 0.8.9, `oneshot`) [chạy]

| Request | Status | Level ghi ra | Field đặc trưng |
|---|---|---|---|
| `GET /ok` | 200 | INFO | method, path, status, elapsed_ms |
| `GET /nope` | 404 | WARN | + `ip` |
| `GET /boom` | 500 | **ERROR** | + `ip`, `ua` |
| `POST /ok` (route chỉ có GET) | 405 | WARN | |

- `GET /nope` (404 do **router** không khớp) vẫn đi qua `layer(...)` vì `Router::layer` bọc cả fallback. Vẫn được log đúng.
- Header `x-forwarded-for` có thể là **chuỗi nhiều IP** (`10.1.2.3, 10.0.0.1`): IP gốc là phần tử **đầu**. Chỉ tin header này khi ingress/LB của bạn ghi đè nó; nếu client có thể gửi trực tiếp, nó **giả mạo được** — đừng dùng cho quyết định bảo mật.

> [!tip] Có sẵn: `tower_http::trace::TraceLayer`
> Nếu không cần định dạng riêng, `TraceLayer::new_for_http()` (crate `tower-http`, feature `trace`) tạo span cho mỗi request. Middleware viết tay ở trên cho bạn toàn quyền về field, level theo status và giá trị `elapsed_ms`. *(Cấu hình `on_response`/`on_failure` của TraceLayer chưa đo ở bài này.)*

---

## 4. Có nên log Request Body / Response Body?

**Không log toàn bộ body mặc định** — 2 lý do thực tế trong bối cảnh banking (PDMS):
1. **Rò rỉ dữ liệu nhạy cảm:** body có thể chứa mật khẩu, token, số CMND/CCCD, thông tin tài khoản — log ra rồi bị đẩy sang Loki/ELK là vi phạm compliance ngay lập tức.
2. **Chi phí:** body lớn (upload file) log hết sẽ làm phình log storage vô ích.

Nếu THẬT SỰ cần debug body (môi trường dev/staging), luôn **redact field nhạy cảm** và **giới hạn kích thước**.

### 4.1 Bản cũ (giữ nguyên để so sánh) — có 2 lỗi

```rust
use serde_json::Value;

const SENSITIVE_FIELDS: &[&str] = &["password", "token", "access_token", "refresh_token", "id_card_number", "card_number"];
const MAX_BODY_LOG_SIZE: usize = 2048; // bytes

fn redact_body(mut body: Value) -> Value {            // ✗ chỉ cấp cao nhất
    if let Value::Object(map) = &mut body {
        for field in SENSITIVE_FIELDS {
            if map.contains_key(*field) {
                map.insert(field.to_string(), Value::String("***REDACTED***".into()));
            }
        }
    }
    body
}

fn truncate_for_log(s: &str) -> String {               // ✗ panic nếu MAX rơi giữa ký tự UTF-8
    if s.len() > MAX_BODY_LOG_SIZE {
        format!("{}... [truncated, {} bytes total]", &s[..MAX_BODY_LOG_SIZE], s.len())
    } else {
        s.to_string()
    }
}
```

**Đo với payload** `{"user":{"name":"A","password":"123456"},"Token":"abc","items":[{"card_number":"4111"}],"password":"top"}`:

```text
old : {"Token":"abc","items":[{"card_number":"4111"}],"password":"***REDACTED***","user":{"name":"A","password":"123456"}}
        ^ Token (hoa) lọt         ^ trong mảng lọt                                       ^ lồng nhau lọt  → RÒ RỈ
```

```text
thread 'main' panicked at …: end byte index 2048 is not a char boundary; it is inside 'é' (bytes 2047..2049 of string)
```

(Chuỗi tiếng Việt/Unicode có ký tự nhiều byte ⇒ `&s[..2048]` có thể cắt giữa ký tự ⇒ **panic trong middleware = sập request**. Khi chuỗi toàn ký tự 2 byte và 2048 chẵn thì không panic — nên lỗi chỉ lộ ra với một số payload.)

### 4.2 Bản sửa [chạy]

```rust
use serde_json::Value;

fn redact(v: &mut Value) {                                   // đệ quy: object lồng nhau + mảng
    match v {
        Value::Object(m) => for (k, x) in m.iter_mut() {
            if SENSITIVE_FIELDS.iter().any(|s| k.eq_ignore_ascii_case(s)) {   // Token/TOKEN cũng bị che
                *x = Value::String("***REDACTED***".into());
            } else {
                redact(x);
            }
        },
        Value::Array(a) => a.iter_mut().for_each(redact),
        _ => {}
    }
}

fn truncate_for_log(s: &str, max: usize) -> String {
    if s.len() <= max { return s.to_string(); }
    let mut i = max;
    while !s.is_char_boundary(i) { i -= 1; }                // lùi tới biên ký tự
    format!("{}... [truncated, {} bytes total]", &s[..i], s.len())
}
```

```text
new : {"Token":"***REDACTED***","items":[{"card_number":"***REDACTED***"}],"password":"***REDACTED***","user":{"name":"A","password":"***REDACTED***"}}
trunc_new: 2080 bytes     (chuỗi lệch biên — không panic)
```

> [!warning] Redact theo **tên field** chỉ là lưới an toàn cơ bản
> Không bắt được dữ liệu nhạy cảm nằm trong field tên lạ (`"note": "mật khẩu của tôi là ..."`), trong chuỗi đã serialize lồng (JSON-trong-chuỗi) hay trong header `Authorization`/`Cookie`. Allowlist (chỉ log các field biết là an toàn) mạnh hơn denylist.

### 4.3 Middleware đọc body mà vẫn để handler dùng được [chạy]

Body là **stream chỉ đọc một lần**: đọc xong phải **đóng gói lại** rồi chuyển tiếp.

```rust
use axum::{body::{Body, to_bytes}, extract::Request, http::StatusCode, middleware::Next, response::Response};

async fn log_body(req: Request, next: Next) -> Result<Response, StatusCode> {
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, 16 * 1024).await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?; // LUÔN đặt giới hạn
    // tracing::debug!(body = %truncate_for_log(&String::from_utf8_lossy(&bytes), 2048));      // + redact nếu là JSON
    Ok(next.run(Request::from_parts(parts, Body::from(bytes))).await)                          // ★ đóng gói lại
}
```

| Thử nghiệm | Kết quả đo |
|---|---|
| body `"hello"`, giới hạn 16 byte | middleware thấy 5 byte; handler echo trả `"hello"` (200) |
| body 29 byte, giới hạn 16 byte | `length limit exceeded` → **413** |
| **quên** `Request::from_parts(parts, Body::from(bytes))` (truyền `Body::empty()`) | handler nhận body **rỗng**, vẫn 200 — **lỗi im lặng** |

- `to_bytes(body, limit)` **buộc** có `limit`: không có giới hạn thì client gửi vài GB sẽ làm hết bộ nhớ. Giới hạn ở đây áp **trước** khi handler có cơ hội áp giới hạn của nó.
- Đọc cả body vào RAM **phá khả năng stream** (upload file lớn). Chỉ bật cho endpoint JSON nhỏ, tách khỏi route upload.
- Log **response body** cần cùng kỹ thuật cho `Response` (tách `into_parts`, `to_bytes`, đóng gói lại) — *chưa thử riêng ở bài này*.

**Quy tắc thực dụng:** log body chỉ nên bật qua feature flag/env var (`LOG_REQUEST_BODY=true`), tắt mặc định ở production, và luôn đi qua redact trước khi bật ở staging.

---

## 5. Rolling File Appender — khi cần log ra file (bên cạnh stdout cho k8s)

```rust
use tracing_appender::rolling;

let file_appender = rolling::daily("/var/log/pdms", "service.log"); // xoay file mỗi ngày
let (non_blocking, _guard) = tracing_appender::non_blocking(file_appender);
// Kết hợp cả stdout layer VÀ file layer cùng lúc bằng cách .with() 2 layer trong registry()
```

> [!bug] Đính chính tên file [chạy]
> Với `rolling::daily(dir, "keep.log")` file thật là **`keep.log.2026-12-21`** (hậu tố ngày, **múi giờ UTC** theo tài liệu), không phải `keep.log`. Cấu hình Fluent Bit/Promtail đọc theo pattern `service.log.*`, không phải tên trần.

- **Không tự xóa file cũ** ở cấu hình trên. Dọn bằng logrotate/cron hoặc dùng `RollingFileAppender::builder().max_log_files(n)` *(theo tài liệu; chưa chạy)*.
- Mỗi `non_blocking` có guard riêng ⇒ stdout + file = **2 guard** phải giữ.
- **Thực tế trên k8s:** hầu hết không cần ghi file — container log ra stdout, Fluent Bit/Promtail đọc stdout của container và đẩy vào Loki/ELK. Rolling file chỉ cần khi chạy bare-metal/VM không có log collector sidecar. Filesystem của container thường chỉ-đọc/tạm.

---

## 6. Distributed Log với `trace_id` — Cross-reference Bài 34

Phần "mọi log line của cùng 1 request, ở CẢ 2-3 service khác nhau, đều mang chung 1 `trace_id` để grep xuyên suốt" — đây chính là nội dung Bài 34 (OpenTelemetry) đã làm chi tiết: `TraceContextPropagator` (W3C `traceparent` header) qua HTTP (reqwest) và gRPC (Tonic metadata), và `tracing-opentelemetry` tự inject `trace_id`/`span_id` vào mọi dòng log JSON. Middleware `access_log_middleware` ở mục 3 **tự động** có `trace_id` trong output miễn là bạn đặt nó SAU `OtelAxumLayer` trong middleware stack (Bài 34 mục 2.2) — vì span context đã được tạo trước đó, mọi `tracing::info!()` gọi sau đều nằm trong span đó.

```rust
// Thứ tự middleware quan trọng — OtelAxumLayer PHẢI ở ngoài cùng để tạo span trước
let app = Router::new()
    .route("/documents", post(create_document))
    .layer(axum::middleware::from_fn(access_log_middleware)) // log dùng trace_id đã có
    .layer(OtelAxumLayer::default()); // tạo span/trace_id trước tiên — layer ngoài cùng chạy trước
```

### 6.1 Kiểm chứng thứ tự layer bằng span thật [chạy]

(Dùng `TraceLayer` với span chứa `request_id`, thay cho `OtelAxumLayer` — cùng nguyên lý "layer thêm **sau** là **ngoài cùng**, chạy **trước**".)

| Thứ tự trong code | Dòng access-log có `span`/`request_id`? |
|---|---|
| `.layer(access_log).layer(TraceLayer)` | **Có** — `"span":{"request_id":"req-42",…},"spans":[…]` |
| `.layer(TraceLayer).layer(access_log)` | **Không** — dòng log thiếu hẳn `span`/`spans` |
| chỉ `access_log` | Không |

⇒ Quy tắc đọc: *`.layer()` gọi sau cùng = lớp ngoài cùng.* Muốn access log mang `trace_id`/`request_id`, lớp tạo span phải **bọc ngoài** nó, tức được `.layer()` **sau**. (Thứ tự khác lỗi im lặng: không báo lỗi, chỉ thiếu trường — hãy có một test kiểm tra có `span` trong dòng log.)

---

## 7. Hiệu năng — những gì đã đo và những gì chưa

- §2.2: ghi đồng bộ qua writer chậm làm 20.000 lệnh `info!` mất ≈2,4 s, `non_blocking` ≈8 ms (**writer giả** 50µs — đo *tác động chặn*, không phải tốc độ thật của stdout).
- Chi phí mỗi dòng log JSON thật (format + serialize) **chưa đo** trong bài này; đo bằng benchmark với writer `io::sink()` trước khi quyết định bỏ log ở đường nóng.
- Lọc theo level là rẻ khi level bị tắt (callsite kiểm tra trước) — *nguyên lý của `tracing`, chưa benchmark ở đây*. Dù vậy, đừng đặt `format!`/`serialize` đắt **bên trong đối số** của `debug!` ở đường nóng mà không kiểm `tracing::enabled!`.
- Không có bảng so sánh với Logback/Log4j2 vì **không có số liệu đo**.

---

## 8. Cheat Sheet

| Nhu cầu | Java | Rust |
|---|---|---|
| Log facade | SLF4J | `tracing` (khuyến nghị) hoặc `log` (đơn giản) |
| Structured JSON log | Logstash encoder cho Logback | `tracing-subscriber` `.json()` |
| Context xuyên async (request_id) | MDC — GÃY khi dùng reactive/coroutine | Span — thiết kế đúng cho async từ đầu |
| Non-blocking log I/O | AsyncAppender (Logback) | `tracing-appender::non_blocking` |
| Level theo module | Logback `<logger name="...">` | `RUST_LOG=module=level` |
| Thư viện bên thứ ba dùng SLF4J/`log` | bridge `jul-to-slf4j` | `tracing-log` (tự cài bởi `.init()`) |
| Access log | Tomcat AccessLogValve / Filter | `from_fn` middleware hoặc `TraceLayer` |
| Xoay file | `RollingFileAppender` | `tracing_appender::rolling::{daily,hourly,…}` |

---

## 9. ⚠️ Lỗi thường gặp (triệu chứng → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | File log rỗng / mất dòng cuối | `WorkerGuard` bị drop sớm (`let _ = init()`), hoặc thoát trước khi worker xả (>1 s) | `let _guard = init_logging();` giữ tới cuối `main`; graceful shutdown |
| 2 | Log mất khi tải cao, không có lỗi | `non_blocking` mặc định **lossy**, hàng đợi đầy | tăng `buffered_lines_limit`, hoặc `lossy(false)` (đổi lấy độ trễ) |
| 3 | `elapsed_ms` là chuỗi trong Loki/ELK | `as_millis()` → `u128` | `as u64` |
| 4 | Mật khẩu lọt vào log | redact chỉ cấp cao nhất / phân biệt hoa-thường | redact đệ quy + `eq_ignore_ascii_case`, ưu tiên allowlist |
| 5 | Panic `is not a char boundary` trong middleware | cắt chuỗi theo byte | `is_char_boundary` |
| 6 | Handler nhận body rỗng sau middleware đọc body | quên `Request::from_parts(parts, Body::from(bytes))` | đóng gói lại body |
| 7 | OOM khi log body | `to_bytes` với giới hạn quá lớn / không giới hạn | giới hạn nhỏ + chỉ endpoint JSON nhỏ |
| 8 | Access log không có `trace_id` | span-layer nằm **trong** access-log (thứ tự `.layer`) | layer tạo span phải `.layer()` **sau** |
| 9 | Không thấy `tracing` log của thư viện dùng `log` | tắt feature `tracing-log` | bật lại hoặc `LogTracer::init()` |
| 10 | Collector không tìm thấy file | tên có hậu tố ngày | pattern `service.log.*` |

---

## 10. Bài tập

### Mức 1 — Nhớ
1. Vì sao dùng `tracing` thay vì `log` cho service async? (nêu cơ chế)
2. `WorkerGuard` dùng để làm gì và tối đa chờ bao lâu khi drop?
3. `non_blocking` mặc định xử lý hàng đợi đầy thế nào?
4. `.layer(a).layer(b)` — lớp nào chạy trước?

### Mức 2 — Hiểu
5. Vì sao `elapsed_ms` kiểu `u128` thành chuỗi trong JSON, và hậu quả với Loki?
6. Vì sao `to_bytes` bắt buộc có tham số giới hạn?
7. Khi nào nên chọn `lossy(false)`, khi nào giữ lossy? Log kiểm toán nên đi đường nào?
8. Vì sao `x-forwarded-for` không đáng tin nếu client gọi trực tiếp?

### Mức 3 — Áp dụng (PDMS)
9. Setup `tracing-subscriber` JSON + non-blocking; kiểm tra `RUST_LOG=sqlx=warn,my_app=debug` lọc đúng theo module (đối chiếu Bài 15).
10. Viết `access_log_middleware` như trên, thêm test (`oneshot` + writer bắt log) đảm bảo level tự đổi info/warn/error theo status, **và** `elapsed_ms` là số (không phải chuỗi).
11. Viết `redact` xử lý JSON lồng nhau (nested object) và mảng, test với payload `{"user": {"password": "123456"}, "items":[{"card_number":"4111"}]}` — phải che cả field lồng sâu và trong mảng, không phân biệt hoa/thường.
12. Viết test thứ tự layer: chứng minh dòng access log có `request_id` khi `TraceLayer` bọc ngoài, và không có khi đảo thứ tự.
13. (Thử thách) Mô phỏng tải: 20.000 dòng log qua writer chậm; so `lossy(true)` và `lossy(false)`; ghi lại số dòng và thời gian, rút ra chính sách cho PDMS.

<details>
<summary>💡 Gợi ý</summary>

- (4) lớp thêm **sau** là ngoài cùng, chạy trước (§6.1).
- (5) `tracing` không có giá trị `u128` gốc → dùng `as u64` (đủ cho mili-giây hàng tỷ năm).
- (10) bắt log: implement `MakeWriter` cho `Arc<Mutex<Vec<u8>>>`, `tracing::subscriber::set_default`, parse từng dòng JSON và kiểm `fields.elapsed_ms.is_u64()`.
- (11) viết hàm đệ quy `fn redact(v: &mut Value)`; khớp khóa bằng `eq_ignore_ascii_case`.
- (12) dùng `tower_http::trace::TraceLayer::make_span_with(|r| info_span!("http", request_id = "x"))`.
- (13) đo `produce time`, số dòng ghi, và nhớ chờ worker xả trước khi drop guard.
</details>

### ✅ Tự kiểm tra
- [ ] Guard được giữ bằng biến có tên tới cuối `main`; có graceful shutdown cho phép xả hàng đợi.
- [ ] Tôi biết service của tôi **lossy** hay **không**, và đã chọn có chủ đích.
- [ ] `elapsed_ms` và các số đo khác ghi ra là **số**.
- [ ] Redact đệ quy + không phân biệt hoa/thường; truncate không panic trên UTF-8.
- [ ] Body chỉ được log khi bật cờ, có giới hạn, và luôn đóng gói lại cho handler.
- [ ] Có test xác nhận access log mang `span`/`request_id`.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15: tracing cơ bản, `#[instrument]`, `EnvFilter`]]
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: middleware & thứ tự layer]]
- [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka|Bài 14: đường đáng tin cậy cho dữ liệu kiểm toán (outbox)]]
- [[Rust-Zero-To-Hero/Bai-16-Deployment|Bài 16: deployment, graceful shutdown, log ra stdout]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98 → 1.100]]
