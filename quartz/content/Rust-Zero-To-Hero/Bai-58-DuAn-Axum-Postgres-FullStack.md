---
type: course
domain: languages/rust
status: active
created: 2026-08-25
updated: 2026-08-25
tags: []
---

# Bài 58 (Dự án 2): Axum + PostgreSQL Full-Stack Service — Capstone Stage 4 (Production Backend)

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Service được dựng lại từ code trong bài và chạy trên **PostgreSQL 16.15** thật (rustc 1.97.0, Edition 2024): axum **0.8.9**, sqlx **0.9.1**, tower-http **0.7.1**, validator **0.21.0**, tracing 0.1.45, thiserror 2, tokio 1.55.0. Không có Docker daemon trong môi trường → phần testcontainers **chưa chạy**. Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ crate/source · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

> [!warning] Các lỗi chặn (code trong bài không chạy được đúng như viết)
> Hàng 1, 2 và 4 làm service **panic khi khởi động / không compile / trả sai status** nếu chép nguyên văn.

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §Mục tiêu — `GET /documents/:id` | Cú pháp route | **Axum 0.8 panic lúc khởi động:** `Path segments must not start with ':'. For capture groups, use {capture}.` (exit code 101). Dùng `/documents/{id}`. Đây là lỗi cùng họ với hotfix Axum 0.8 đã sửa ở Bài 10/27/30/35/39. | `[chạy]` |
| 2 | §7 `#[instrument(skip(pool))]` | Tự log args trừ `pool` | **Không compile (E0277):** `CreateDocumentRequest` không implement `Debug`, mà `#[instrument]` ghi mọi tham số không bị `skip` bằng `Debug`. Sửa bằng `#[derive(Debug, Deserialize, Validate)]` hoặc `#[instrument(skip_all)]` (rồi tự ghi field cần thiết, ví dụ `title = %payload.title`). Cũng lưu ý bài viết ghi "tự gắn trace_id xuyên request" — `#[instrument]` chỉ tạo span cho **hàm**, không tự tạo `trace_id`; cần layer `TraceLayer`/OpenTelemetry (không chạy ở đây). | `[chạy]` |
| 3 | §5 `TimeoutLayer::new(Duration::from_secs(5))` | "→ 408" | Hành vi 408 đúng (đã đo: handler `pg_sleep(2)`, timeout 300 ms → **408 sau 0.302 s**), nhưng `TimeoutLayer::new` bị **`#[deprecated]`** từ tower-http 0.6.7; compile báo warning "Use `TimeoutLayer::with_status_code` instead". Dùng `TimeoutLayer::with_status_code(StatusCode::REQUEST_TIMEOUT, Duration::from_secs(5))`. | `[chạy]` `[nguồn]` |
| 4 | §8 `assert_eq!(response.status(), StatusCode::CREATED)` | Test mong đợi 201 | Handler trong bài trả `Json<DocumentResponse>` → **200 OK**, không phải 201 (đã đo: `POST /documents` → `200`). Muốn 201 phải trả `(StatusCode::CREATED, Json(d))`. Test mẫu như viết sẽ **fail**. Ngoài ra request test dùng `Request::post(..).body(json_body(..))` không đặt `content-type: application/json` → axum trả **415** `Expected request with Content-Type: application/json` (đã đo bằng curl không header). | `[chạy]` |
| 5 | §5 `shutdown_signal()` — "chờ SIGTERM" | Comment nói chờ SIGTERM, code chỉ `ctrl_c()` | **SIGTERM không được xử lý.** Đã đo: `kill -TERM` khiến process thoát **ngay** (exit code **143**) — mọi request đang chạy bị cắt, **không** graceful. Chỉ SIGINT (`ctrl_c`) mới kích hoạt `with_graceful_shutdown`. Với Kubernetes (gửi SIGTERM) đây là lỗi thật; cần `tokio::signal::unix::signal(SignalKind::terminate())` và `select!` cả hai. Bài ghi chú "Production: nên bắt cả SIGTERM", nhưng checklist lại đánh dấu graceful shutdown là xong. | `[chạy]` |
| 6 | §Mục tiêu — `GET /health`, `GET /metrics` | Liệt kê 4 endpoint | Chỉ `/health/live` và `/health/ready` được cài (§6); `/health` → **404**, `/metrics` → **404** (không có code Prometheus). Tức mục tiêu và code không khớp; checklist nói `/health/live`/`/health/ready` nên giữ hai đường dẫn đó. | `[chạy]` |
| 7 | §1 Migration | `sqlx migrate add …` + file `…up.sql` | `sqlx::migrate!("./migrations").run(&pool)` chạy được với **một** file `20260825_create_documents_table.up.sql` (không có `down`): in "migration OK", bảng `documents` được tạo. Cần bật feature `migrate` (và `macros`) của sqlx. Lệnh `sqlx migrate add <tên>` (không `-r`) tạo **một** file không hậu tố, còn cặp `up/down` cần `-r` — nguyên tắc "luôn có cặp up/down" của bài cần kèm cờ `-r`. Chưa chạy `sqlx-cli` (cài lâu). | `[chạy]` · `[chưa chạy]` |
| 8 | §3/§4 Validation + `AppError` | `validate()` → `AppError::Validation` → 400 | Đã đo: `title` rỗng → **400**, body `{"error":"dữ liệu không hợp lệ: title: Validation error: length [{\"min\": Number(1), …`; 201 ký tự → 400. Thông báo là `Display` thô của `ValidationErrors` (rò cấu trúc nội bộ như `Number(1)`, `String(\"\")`), và lỗi database trả `self.to_string()` có thể lộ chi tiết SQL — nên map sang thông điệp an toàn cho client, log chi tiết phía server. | `[chạy]` |
| 9 | §4 `Path(id)` không hợp lệ | (bài không nêu) | `GET /documents/abc` → **400** `Invalid URL: Cannot parse id with value abc: UUID parsing failed …` (rejection mặc định của axum, **không** đi qua `AppError`, nên **trái** claim "1 enum AppError duy nhất"); id đúng định dạng nhưng không tồn tại → **404** `{"error":"không tìm thấy document"}`; id có thật → 200. | `[chạy]` |
| 10 | §2 Pool (`max_connections(20)`, `acquire_timeout(3s)`) | Cấu hình pool | Chạy được với sqlx 0.9.1 (`max 2` trong thử nghiệm để dễ bão hòa). `idle_timeout`, `min_connections` biên dịch bình thường. | `[chạy]` |
| 11 | **Câu hỏi phản tư:** "connection về pool ở trạng thái nào khi `TimeoutLayer` hủy giữa chừng?" | Câu hỏi mở | Đo thực tế (pool max 2, handler `SELECT pg_sleep(2)`, timeout 300 ms): (a) request bị 408 sau ≈0.30 s; (b) **truy vấn phía server vẫn chạy** (`pg_stat_activity` thấy 1 backend `pg_sleep` còn active); (c) bắn 2 request `/slow` rồi gọi ngay `/health/ready` → **408 sau 0.30 s** (readiness cũng bị timeout vì **cả 2 connection còn bận**); (d) sau ≈2.5 s `/health/ready` → 200 trong 2 ms. Kết luận: hủy ở tầng Axum **không** hủy truy vấn DB; connection không leak (hồi phục sau khi server xong) nhưng pool có thể **cạn tạm thời**, và liveness/readiness dùng chung pool sẽ fail theo → k8s ngừng route traffic. Giảm thiểu: `statement_timeout`/`SET LOCAL statement_timeout` ở DB, pool riêng cho health check, hoặc readiness kiểm tra bằng kết nối riêng. (Xem thêm Bài 53 mục cancellation.) | `[chạy]` |
| 12 | `testcontainers` (testcontainers 0.29.2) | Integration test với DB container | **Không chạy:** có binary `docker` nhưng không có daemon (`/var/run/docker.sock` không tồn tại). Các test `oneshot` với router + PostgreSQL thật vẫn có thể thay thế trong CI không có Docker. | `[chưa chạy]` |
| 13 | Tham chiếu bài "10, 11, 12, 26, 30, 15, 34, 35", "Bài 9b/9c, 22, 35", "Bài 21" | Liên hệ | Chưa đối chiếu từng số bài với nội dung thực tế. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (PostgreSQL 16.15, axum 0.8.9, sqlx 0.9.1):** migration tự động; POST/GET/validation/404/400/415; `/health/live`, `/health/ready`; timeout 408; SIGTERM vs SIGINT; bão hòa pool sau timeout; route `:id` panic; lỗi biên dịch `#[instrument]`.
> **Đối chiếu nguồn:** `tower-http` 0.7.1 (`#[deprecated]` trên `TimeoutLayer::new`).
> **Không chạy:** testcontainers/Docker, `sqlx-cli`, Prometheus metrics, `TraceLayer`/OpenTelemetry, tải thực tế.


Đây là dự án lắp ráp — không giới thiệu khái niệm mới, mà **kết nối 8 bài đã học riêng lẻ** (10, 11, 12, 26, 30, 15, 34, 35) thành một service hoàn chỉnh chạy được thật, đúng như một service PDMS module thực tế cần có. Nếu Bài 10-35 là các phụ tùng, đây là bài lắp ráp thành cả cỗ máy.

## Mục tiêu

Service quản lý "Document Metadata" tối giản (đủ để soi toàn bộ kỹ thuật, không cần domain phức tạp):

```
POST   /documents          - tạo document (có validation)
GET    /documents/:id      - lấy document theo id
GET    /health             - health check (cho k8s liveness/readiness)
GET    /metrics            - Prometheus metrics (liên hệ Bài 34)
```

## 1. Migration — Schema có kiểm soát version (Bài 12/26)

```bash
cargo install sqlx-cli
sqlx migrate add create_documents_table
```

```sql
-- migrations/20260825_create_documents_table.up.sql
CREATE TABLE documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

```rust
// Chạy migration tự động khi service start — quan trọng cho CI/CD, không cần bước thủ công
sqlx::migrate!("./migrations").run(&pool).await?;
```

**Nguyên tắc:** migration luôn có cặp `up`/`down`, không sửa migration đã merge — chỉ thêm migration mới (giống Flyway/Liquibase convention bạn đã quen ở Java).

## 2. Connection Pool có cấu hình đúng (Bài 12)

```rust
use sqlx::postgres::PgPoolOptions;

let pool = PgPoolOptions::new()
    .max_connections(20)                 // tương ứng HikariCP maximumPoolSize
    .min_connections(2)
    .acquire_timeout(Duration::from_secs(3)) // fail nhanh thay vì treo connection request
    .idle_timeout(Duration::from_secs(600))
    .connect(&database_url)
    .await?;
```

## 3. Request Validation (Bài 30)

```rust
use validator::Validate;
use serde::Deserialize;

#[derive(Deserialize, Validate)]
struct CreateDocumentRequest {
    #[validate(length(min = 1, max = 200))]
    title: String,
}

async fn create_document(
    State(pool): State<PgPool>,
    Json(payload): Json<CreateDocumentRequest>,
) -> Result<Json<DocumentResponse>, AppError> {
    payload.validate().map_err(AppError::Validation)?; // reject sớm trước khi chạm DB
    // ...
}
```

## 4. Error Design nhất quán toàn service (Bài 8, 3c)

```rust
use axum::{response::{IntoResponse, Response}, http::StatusCode, Json};

#[derive(Debug, thiserror::Error)]
enum AppError {
    #[error("dữ liệu không hợp lệ: {0}")]
    Validation(#[from] validator::ValidationErrors),
    #[error("không tìm thấy document")]
    NotFound,
    #[error("lỗi database: {0}")]
    Database(#[from] sqlx::Error),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = match &self {
            AppError::Validation(_) => StatusCode::BAD_REQUEST,
            AppError::NotFound => StatusCode::NOT_FOUND,
            AppError::Database(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(serde_json::json!({ "error": self.to_string() }))).into_response()
    }
}
```

Mọi handler trả `Result<T, AppError>` — Axum tự gọi `IntoResponse` cho nhánh lỗi, không cần match tay ở từng handler.

## 5. Timeout & Graceful Shutdown (Bài 9b/9c, 22, 35)

```rust
use tower_http::timeout::TimeoutLayer;
use std::time::Duration;

let app = Router::new()
    .route("/documents", post(create_document))
    .layer(TimeoutLayer::new(Duration::from_secs(5))) // mọi request quá 5s -> 408, không treo worker
    .with_state(pool.clone());

let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
axum::serve(listener, app)
    .with_graceful_shutdown(shutdown_signal()) // chờ SIGTERM, cho request đang chạy hoàn tất trước khi thoát
    .await?;

async fn shutdown_signal() {
    tokio::signal::ctrl_c().await.expect("lỗi cài SIGINT handler");
    // Production: nên bắt cả SIGTERM (k8s gửi SIGTERM khi terminate pod)
}
```

## 6. Health Check phân biệt Liveness vs Readiness

```rust
async fn health_live() -> StatusCode { StatusCode::OK } // process còn sống — không check dependency

async fn health_ready(State(pool): State<PgPool>) -> StatusCode {
    match sqlx::query("SELECT 1").fetch_one(&pool).await {
        Ok(_) => StatusCode::OK,                    // sẵn sàng nhận traffic — DB kết nối được
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,  // k8s sẽ ngừng route traffic tới pod này
    }
}
```

**Phân biệt quan trọng:** liveness fail → k8s **restart pod**; readiness fail → k8s chỉ **ngừng gửi traffic**, không restart. Gộp chung 2 cái này là lỗi thiết kế phổ biến gây restart loop không cần thiết khi DB tạm chậm.

## 7. Structured Tracing xuyên suốt request (Bài 15, 34)

```rust
use tracing::instrument;

#[instrument(skip(pool))] // tự log entry/exit + args (trừ pool), tự gắn trace_id xuyên request
async fn create_document(State(pool): State<PgPool>, Json(payload): Json<CreateDocumentRequest>)
    -> Result<Json<DocumentResponse>, AppError>
{
    tracing::info!(title = %payload.title, "đang tạo document");
    // ...
}
```

## 8. Integration Test — test cả HTTP layer lẫn DB thật (Bài 15b)

```rust
// tests/api_test.rs — dùng testcontainers để spawn Postgres thật trong Docker cho test
#[tokio::test]
async fn create_and_get_document() {
    let pool = setup_test_db().await; // testcontainers: PostgreSQL container riêng cho mỗi test run
    let app = build_app(pool);

    let response = app.clone()
        .oneshot(Request::post("/documents").body(json_body(r#"{"title":"Hợp đồng A"}"#)).unwrap())
        .await.unwrap();

    assert_eq!(response.status(), StatusCode::CREATED);
}
```

## Checklist hoàn thành

- [ ] Migration chạy tự động khi service start, có `up`/`down`
- [ ] Connection pool có `max_connections`/`acquire_timeout` tường minh
- [ ] Validation reject request sai TRƯỚC khi chạm DB
- [ ] 1 enum `AppError` duy nhất, implement `IntoResponse`, không handler nào tự map status code tay
- [ ] `/health/live` và `/health/ready` tách riêng, ý nghĩa khác nhau rõ ràng
- [ ] Timeout áp dụng ở tầng middleware (`TimeoutLayer`), không phải try/catch trong từng handler
- [ ] Graceful shutdown chờ request đang chạy xong trước khi thoát process
- [ ] Ít nhất 2 integration test dùng DB thật (qua testcontainers), không mock DB layer

---
**Câu hỏi phản tư (bắt buộc trả lời để hoàn thành dự án):** Nếu 1 request đang giữ DB connection trong pool mà bị timeout ở tầng Axum (`TimeoutLayer`) hủy giữa chừng, connection đó về pool ở trạng thái nào? Có rủi ro leak hay corrupt state không? (Gợi ý: liên hệ `Drop` ở Bài 8 và cancellation-safety của Tokio ở Bài 21).


> [!check] Đính chính nhãn (22/12/2026, lượt rà soát cuối)
> Bảng "Đính chính" ở đầu bài, **hàng 7** (`sqlx migrate add` không có `-r` tạo một file duy nhất không hậu tố) từng ghi `[chạy]·[chưa chạy]`. Nhãn đúng là **`[nguồn]`**: đã đọc mã nguồn `sqlx-cli 0.9.1` (`src/migrate.rs`, `src/opt.rs`). Không có `-r`/`--simple`, lệnh tạo **một file `.sql` đơn**; nhưng nếu migration **cuối cùng** trong thư mục đã là kiểu reversible thì cờ mặc định "inferred" sẽ tạo cặp `.up.sql`/`.down.sql`. Nội dung claim ở hàng 7 vẫn đúng; chưa chạy binary `sqlx` thật.
