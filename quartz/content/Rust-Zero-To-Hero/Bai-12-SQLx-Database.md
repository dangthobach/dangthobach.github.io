---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, sqlx, postgres, database, migration, transaction]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]]", "[[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]"]
---

# Bài 12: SQLx — Type-safe Database Layer

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** trên **PostgreSQL 16.15** (cluster có sẵn trong sandbox, khởi động riêng cho bài này) với `sqlx 0.9.1` (đã bật `runtime-tokio`, `tls-rustls`, `postgres`, `macros`, `migrate`, `uuid`, `chrono`), `tokio 1.55.0`, `rustc 1.97.0` (ngày 22/12/2026).
> - Theo changelog SQLx 0.9.0 (06/05/2026): **MSRV 1.94**, đã **xóa** các feature gộp runtime+TLS (ví dụ `runtime-tokio-native-tls`), **mọi hàm `query*()` nhận `impl SqlSafeStr`**; 0.9.1 (17/11/2026) bắt lỗi các file `.sql` sai định dạng tên khi migrate. Bản cũ của bài ghi `sqlx = "0.7"`.
> - Số liệu hiệu năng là **một lần chạy trên máy 2 core, localhost**, chỉ để so bậc độ lớn.
> - Chưa kiểm chứng ở bài này: `sqlx-cli` (`cargo sqlx prepare` — tôi tái tạo cơ chế bằng biến `SQLX_OFFLINE_DIR`), PgBouncer, kiểu `NUMERIC`/`rust_decimal`, TLS thật tới Postgres.

> [!abstract] Sau bài này bạn làm được
> 1. Cấu hình pool đúng (và biết `max_connections` cạn thì chuyện gì xảy ra).
> 2. Dùng `query!`/`query_as!` (kiểm tra lúc compile) và `query_as` + `FromRow` (kiểm tra lúc chạy) — chọn đúng và đọc được thông báo lỗi của chúng.
> 3. Viết transaction **đúng nghiệp vụ** (bản `transfer_funds` cũ làm *tiền tự sinh ra*).
> 4. Chạy migration an toàn (checksum, advisory lock) và test với `#[sqlx::test]`.
> 5. Phân trang đúng (OFFSET vs keyset), bộ lọc động bằng `QueryBuilder`, tránh N+1, stream dữ liệu lớn.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên; các chỗ sau được sửa hoặc bổ sung:
> 1. **`transfer_funds` có lỗi nghiệp vụ nghiêm trọng**: lệnh trừ tiền `… AND balance >= $1` cập nhật **0 dòng** khi thiếu tiền nhưng lệnh cộng tiền vẫn chạy ⇒ đo: tổng tiền **100 → 600**. Phải kiểm `rows_affected()` (§6).
> 2. **`#[sqlx::test]` không "rollback"**: nó tạo **một database mới cho mỗi test** (`_sqlx_test_<ngẫu nhiên>`), xóa khi test thành công, **giữ lại** khi test thất bại để bạn điều tra (§9).
> 3. `sqlx = "0.7"` đã cũ; 0.9 đổi feature (không còn `runtime-tokio-native-tls`…) và bắt `query()` nhận `&'static str` hoặc `AssertSqlSafe` (§2, §10).
> 4. `#[derive(sqlx::FromRow)]` **không cần** cho `query_as!` (macro tự map theo tên cột); chỉ cần cho `query_as` thường (§4).
> 5. `PgPool::connect(...).expect()` panic khi DB chưa sẵn sàng — nên retry/health (§2).
> 6. Repository cũ `.map_err(AppError::Database)` làm mất ánh xạ `RowNotFound → 404` của `From<sqlx::Error>`; dùng `?` (§8).
> 7. Bổ sung hoàn toàn mới: chế độ **offline** (`.sqlx`), `QueryBuilder`, `ANY($1)`, keyset pagination, stream, checksum migration, advisory lock còn sót sau lỗi migrate.

---

## 1. SQLx vs JPA — triết lý khác nhau

| | JPA/Hibernate | SQLx |
|---|---|---|
| Kiểu truy vấn | JPQL / method names | **SQL thật** bạn viết |
| Kiểm tra | runtime | **compile-time** (`query!`) hoặc runtime (`query_as`) |
| N+1 | dễ xảy ra với LAZY | tường minh — bạn viết JOIN/`ANY` |
| "Phép thuật" | nhiều (proxy, session, dirty checking) | ít — dự đoán được |
| Migration | Flyway/Liquibase | `sqlx migrate` (tích hợp) |
| Pool | HikariCP (JDBC, blocking) | pool async tích hợp (`PgPool`) |

**Tư duy:** SQLx giống `JdbcTemplate` nhưng async và kiểu được kiểm tra lúc compile. **Không có ORM**: không entity trạng thái, không cache cấp 1, không lazy-loading; mỗi truy vấn là một lệnh SQL bạn nhìn thấy được.

```mermaid
flowchart LR
    C["Cargo build"] -- "query!(…) macro" --> DB1[("Postgres<br/>DATABASE_URL")]
    DB1 -- "describe: cột, kiểu, nullable" --> C
    C -- "(tùy chọn) ghi .sqlx/*.json" --> OFF[".sqlx (offline cache)"]
    OFF -- "SQLX_OFFLINE=true" --> C2["Build CI không cần DB"]
    RUN["Chạy app"] --> POOL["PgPool"] --> DB2[("Postgres")]
```

---

## 2. Setup & Pool

```toml
[dependencies]
sqlx = { version = "0.9", features = [
    "runtime-tokio", "tls-rustls",               # 0.9: runtime và TLS là 2 feature RIÊNG
    "postgres", "macros", "migrate", "uuid", "chrono",
] }
tokio = { version = "1", features = ["full"] }
```

> [!warning] 0.9 đã xóa các feature gộp như `runtime-tokio-native-tls` / `runtime-tokio-rustls` (changelog 0.9.0). Nếu bạn copy `Cargo.toml` từ tutorial cũ, build sẽ lỗi "feature không tồn tại".

```rust
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;

let pool = PgPoolOptions::new()
    .max_connections(20)
    .min_connections(5)
    .acquire_timeout(Duration::from_secs(3))
    .connect(&database_url)
    .await?;
```

**Mặc định** (đọc từ mã nguồn `sqlx-core 0.9.1`): `max_connections = 10`, `min_connections = 0`, `acquire_timeout = 30 s`, `idle_timeout = 10 phút`, `max_lifetime = 30 phút`, `test_before_acquire = true`, ngưỡng cảnh báo acquire chậm 2 s. Chú thích trong chính mã nguồn: *"A production application will want to set a higher limit than this."*

### 2.1 Thí nghiệm: pool cạn [chạy]

Pool `max_connections = 3`, `acquire_timeout = 300 ms`, giữ cả 3 kết nối rồi xin kết nối thứ 4:

```text
lỗi sau ≈300ms: PoolTimedOut — "pool timed out while waiting for an open connection"
```

→ **Lỗi cạn pool = `sqlx::Error::PoolTimedOut`**, không phải deadlock vô hạn — *miễn là bạn đặt `acquire_timeout` hợp lý* (mặc định 30 s dễ khiến request treo rất lâu). Nguyên nhân kinh điển trong code async: **giữ kết nối/transaction qua `.await` của việc khác** (gọi HTTP khi đang mở transaction). Quy tắc: **transaction càng ngắn càng tốt**, không chờ mạng ngoài bên trong transaction.

Java: HikariCP `maximumPoolSize` + `connectionTimeout` (30 s) — cùng ý tưởng, cùng bẫy.

### 2.2 Khởi động & sức khỏe

`PgPool::connect(url).await.expect(..)` (bản cũ) panic nếu DB chưa lên (K8s thường khởi động app trước DB một chút). Dùng retry có giới hạn hoặc `connect_lazy` (không kết nối ngay; lỗi lộ ra ở truy vấn đầu) kèm readiness probe (Bài 11 §6). Truy vấn readiness **phải có timeout**; đã đo:

```text
timeout(200ms, "SELECT pg_sleep(2)") → Elapsed (đúng)
sau timeout: pool size=3 idle=2     ← kết nối đang chạy truy vấn bị hủy KHÔNG quay về pool ngay
```

---

## 3. `query!` — kiểm tra lúc compile

```rust
let row = sqlx::query!("SELECT id, name, email FROM users WHERE id = $1", user_id)
    .fetch_one(&pool).await?;
println!("{}: {}", row.id, row.name);        // struct ẩn danh, trường có kiểu
```

Macro **kết nối DB lúc biên dịch** (qua `DATABASE_URL`, đọc từ môi trường hoặc `.env`), gửi `PREPARE`/`DESCRIBE` để biết kiểu tham số và cột. Kết quả đo:

| Lỗi trong code | Phát hiện lúc | Thông báo (rút gọn) |
|---|---|---|
| tên cột sai | compile | `error returned from database: column "idd" does not exist` |
| bảng chưa tồn tại (chưa áp migration vào DB dev) | compile | `error returned from database: relation "users" does not exist` |
| tham số sai kiểu (`"abc"` cho `id BIGINT`) | compile | `E0308 mismatched types` |
| struct sai kiểu (`created_at: String`) | compile | `E0277 String: From<DateTime<Utc>> is not satisfied` |
| cột NULL map vào `String` | compile | `E0277 String: From<Option<String>> is not satisfied` |
| không có `DATABASE_URL` và không có `.sqlx` | compile | `set DATABASE_URL to use query macros online, or run cargo sqlx prepare to update the query cache` |
| `query(&format!(…))` (0.9) | compile | `E0277 dynamic SQL strings should be audited for possible injections` |

→ Đây là lợi thế lớn so với JDBC: **sai tên cột/kiểu là lỗi build, không phải 500 lúc 2 giờ sáng**.

### 3.1 Nullability — quy tắc suy luận

`nickname TEXT` (nullable) → `Option<String>`; `name VARCHAR NOT NULL` → `String`; `id BIGSERIAL` → `i64`; `created_at TIMESTAMPTZ NOT NULL` → `chrono::DateTime<Utc>`. Biểu thức/JOIN trái mà SQLx không suy được nullability sẽ mặc định là `Option<_>`; ép bằng **hậu tố trong alias**: `SELECT x AS "x!"` (không null), `"x?"` (nullable), và `"x: Kiểu"` (ép kiểu).

### 3.2 Chế độ offline — build CI không cần DB [chạy]

Đã kiểm chứng đường đi (không dùng `sqlx-cli`, mà đặt biến môi trường mà `cargo sqlx prepare` thực chất dùng):

```bash
# 1) Có DB: build 1 lần, macro GHI cache vào .sqlx/
mkdir .sqlx && SQLX_OFFLINE_DIR=$PWD/.sqlx cargo build        # → 11 file query-<hash>.json

# 2) Không có DB / không DATABASE_URL: build bằng cache
SQLX_OFFLINE=true cargo build                                  # → build thành công
```

Mỗi file là JSON: `{"db_name":"PostgreSQL","query":"UPDATE accounts SET balance = 0","describe":{"columns":[],"parameters":{"Left":[]},"nullable":[]},"hash":"…"}`. **Commit thư mục `.sqlx/` vào git** và chạy `cargo sqlx prepare --check` trong CI (lệnh chính thức, *chưa chạy ở bài này*) để đảm bảo cache khớp mã.

> [!tip] Với PDMS: pipeline CI dựng image không cần Postgres; DB chỉ cần ở máy dev khi sửa SQL.

---

## 4. `query_as!` vs `query_as` — map vào struct

```rust
#[derive(Debug)]
pub struct User {
    pub id: i64, pub name: String, pub email: String,
    pub nickname: Option<String>,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

// MACRO: map theo TÊN cột, KHÔNG cần derive FromRow
let user = sqlx::query_as!(User,
    "SELECT id, name, email, nickname, created_at FROM users WHERE id = $1", user_id)
    .fetch_one(&pool).await?;                 // Err(RowNotFound) nếu không có
```

**HÀM runtime** (không cần DB lúc compile, cần `FromRow`):

```rust
#[derive(Debug, sqlx::FromRow)]
struct Doc { id: i64, owner_id: i64, title: String, status: String }

let d: Doc = sqlx::query_as("SELECT id, owner_id, title, status FROM documents WHERE id = $1")
    .bind(7_i64).fetch_one(&pool).await?;
```

Đo — lỗi của bản runtime xảy ra **lúc chạy**:

```text
thiếu cột:  no column found for name: title
sai kiểu :  error occurred while decoding column 0: mismatched types; Rust type `String` (as SQL type `TEXT`) is not compatible with SQL type `INT8`
```

`FromRow` còn có `#[sqlx(rename = "title")]`, `#[sqlx(default)]` (đã chạy: cột thiếu → `Default`).

| | `query!` / `query_as!` | `query` / `query_as` + `bind` |
|---|---|---|
| Kiểm tra SQL & kiểu | **compile** | runtime |
| Cần DB / `.sqlx` lúc build | **có** | không |
| SQL động (số điều kiện thay đổi) | không (chuỗi phải là literal) | có (`QueryBuilder`) |
| Khi nào dùng | truy vấn cố định (đa số CRUD) | lọc/sắp xếp động, tiện ích |

Ba kiểu lấy kết quả:

```rust
.fetch_one(&pool)      // đúng 1 dòng, Err(RowNotFound) nếu không có (đo: "no rows returned by a query that expected to return at least one row")
.fetch_optional(&pool) // Option<T>   (đo: None khi không có)
.fetch_all(&pool)      // Vec<T>      — cẩn thận bảng lớn, xem §11 (stream)
```

---

## 5. Insert / Update / Delete

```rust
// INSERT … RETURNING — lấy lại dòng vừa tạo (đã chạy: id sinh tự động, nickname = None)
let user = sqlx::query_as!(User,
    r#"INSERT INTO users (name, email) VALUES ($1, $2)
       RETURNING id, name, email, nickname, created_at"#,
    dto.name, dto.email)
    .fetch_one(&pool).await?;

// UPDATE … RETURNING + fetch_optional → None khi id không tồn tại
let updated = sqlx::query_as!(User,
    r#"UPDATE users SET name = $1 WHERE id = $2
       RETURNING id, name, email, nickname, created_at"#,
    dto.name, user_id)
    .fetch_optional(&pool).await?
    .ok_or(AppError::NotFound(format!("User {user_id} not found")))?;

// DELETE — dùng rows_affected()
let result = sqlx::query!("DELETE FROM users WHERE id = $1", user_id).execute(&pool).await?;
if result.rows_affected() == 0 { return Err(AppError::NotFound(format!("User {user_id}"))); }
```

(Bản cũ dùng `NOW()` trong INSERT dù cột đã có `DEFAULT NOW()`; bỏ cho gọn — hành vi như nhau.)

### 5.1 Lỗi ràng buộc — đọc mã lỗi thay vì chuỗi [chạy]

```rust
let e = sqlx::query!("INSERT INTO users (name, email) VALUES ('Bob', $1)", "alice@pdms.vn")
    .execute(&pool).await.unwrap_err();
if let sqlx::Error::Database(db) = &e {
    db.is_unique_violation();   // true
    db.code();                  // Some("23505")
    db.constraint();            // Some("users_email_key")
    db.message();               // "duplicate key value violates unique constraint \"users_email_key\""
}
// FK: is_foreign_key_violation() = true, code "23503"
```

→ Phân biệt **ràng buộc nào** vi phạm bằng `db.constraint()` (ví dụ `users_email_key` → "email đã tồn tại", `users_username_key` → "tên đăng nhập đã tồn tại") thay vì gộp mọi unique violation thành một thông báo. Đừng so khớp chuỗi `message()` (phụ thuộc ngôn ngữ/phiên bản Postgres). Java: `DataIntegrityViolationException` + `getCause()`.

---

## 6. Transaction — và lỗi nghiệp vụ trong bản cũ

Tx bị **drop mà không `commit()` ⇒ tự rollback** (đã chạy: `UPDATE accounts SET balance = 0` trong tx bị drop → tổng tiền vẫn 100).

Bản cũ:

```rust
let mut tx = pool.begin().await?;
sqlx::query!("UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1", amount, from_id)
    .execute(&mut *tx).await?;                       // ← không kiểm rows_affected
sqlx::query!("UPDATE accounts SET balance = balance + $1 WHERE id = $2", amount, to_id)
    .execute(&mut *tx).await?;
tx.commit().await?;
```

> [!bug] Lỗi nghiệp vụ: **tiền tự sinh ra**
> Điều kiện `balance >= $1` làm UPDATE trừ tiền **không khớp dòng nào** khi thiếu tiền — SQL **không báo lỗi**. Bản cũ vẫn chạy lệnh cộng tiền và `commit`. Đo: tài khoản 1 có 100, tài khoản 2 có 0, chuyển **500**:
> ```text
> tổng tiền trước: 100
> BẢN CŨ  : chuyển 500 → Ok;  tổng tiền sau = 600     ← tiền tự sinh ra!
> BẢN ĐÚNG: chuyển 500 → Err(Insufficient); tổng sau = 100
> BẢN ĐÚNG: chuyển 30  → Ok;  tổng sau = 100
> ```

**Bản đúng** — kiểm `rows_affected()` và trả lỗi (tx drop → rollback):

```rust
#[derive(Debug, thiserror::Error)]
enum TransferError { #[error("không đủ số dư")] Insufficient, #[error(transparent)] Db(#[from] sqlx::Error) }

async fn transfer_funds(pool: &PgPool, from: i64, to: i64, amount: i64) -> Result<(), TransferError> {
    let mut tx = pool.begin().await?;
    let debit = sqlx::query!(
        "UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1", amount, from)
        .execute(&mut *tx).await?;
    if debit.rows_affected() != 1 { return Err(TransferError::Insufficient); }   // rollback tự động
    sqlx::query!("UPDATE accounts SET balance = balance + $1 WHERE id = $2", amount, to)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}
```

Thêm: ràng buộc `CHECK (balance >= 0)` ở schema (như bài này đã dùng) là **lưới an toàn cuối** — nhưng không thay được kiểm tra nghiệp vụ vì lúc đó lỗi là `23514` thay vì lỗi có nghĩa. Cộng tiền cho tài khoản `to` **không tồn tại** cũng khớp 0 dòng — kiểm `rows_affected()` ở cả lệnh thứ hai.

> [!note] Cách dùng `&mut *tx`: `tx` là `Transaction`; `&mut *tx` deref ra `&mut PgConnection` (đã chạy trên 0.9.1). Hàm nhận `impl Executor` hoặc `&mut PgConnection` dùng chung được cho pool và tx.

**Concurrency:** mức cô lập mặc định của Postgres là `READ COMMITTED`; hai transfer đồng thời trên cùng tài khoản được bảo vệ bởi khóa dòng của `UPDATE`. Cần tuần tự hóa chặt hơn thì `SELECT … FOR UPDATE` hoặc `SERIALIZABLE` + retry khi `40001` *(không thử ở bài này)*.

Java: `@Transactional` ↔ `pool.begin()…commit()` **tường minh**; không có "phép thuật" bắt `RuntimeException` để rollback — nhưng `?` + drop làm điều tương tự.

---

## 7. Migration

```bash
cargo install sqlx-cli --no-default-features --features postgres,rustls   # tên feature theo từng bản CLI — xem `cargo install` docs
sqlx migrate add create_users_table
```

> [!note] `sqlx-cli` 0.9 không được cài trong bài này (compile lâu); lệnh trên theo bản cũ + lưu ý tên feature có thể khác theo phiên bản — kiểm tra `sqlx-cli --help`/README. Thư viện (`sqlx::migrate!`, `Migrator`) thì **đã chạy**.

```sql
-- migrations/20261201000000_init.sql   (tên: <VERSION>_<MÔ TẢ>.sql)
CREATE TABLE users (
    id BIGSERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    nickname TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT users_email_key UNIQUE (email)       -- đặt TÊN để §5.1 phân biệt được
);
```

```rust
sqlx::migrate!("./migrations").run(&pool).await.expect("migrate lỗi");   // nhúng vào binary lúc compile
```

Đo:

```text
migrate!(...).run() hai lần → _sqlx_migrations có 1 dòng (idempotent, theo version)
sửa nội dung file đã áp   → "migration 20261201000001 was previously applied but has been modified"
file .sql tên sai         → "error parsing migration filename "bad-name.sql"; expected the format `<VERSION>_<DESCRIPTION>.sql`"   (0.9.1)
```

Quy tắc vàng: **không bao giờ sửa migration đã áp** (checksum sẽ báo lỗi); sửa bằng migration mới. `migrate!` nhúng file **lúc compile** — đổi file mà không build lại thì binary vẫn mang bản cũ.

> [!bug] Bẫy: lỗi migrate có thể để lại **advisory lock** trên kết nối trong pool
> Sau lỗi checksum ở trên, đo: `pg_locks` còn **1 advisory lock** đang cấp phát. Một lần chạy sau đó (lần đầu của tôi) **treo vĩnh viễn** ở `SELECT pg_advisory_lock($1)` vì được kết nối *khác* xin khóa; lần chạy lại trên **cùng kết nối** thì qua (khóa advisory tái nhập theo session). Hệ quả thực tế: **khi `migrate().run()` lỗi, hãy thoát tiến trình (`expect`/`?` ở `main`), đừng tiếp tục dùng pool hay thử chạy lại migrate** — đúng như mẫu `.expect("Failed to run migrations")` của bản cũ. Nếu nhiều instance cùng khởi động, SQLx dùng advisory lock để chỉ một instance chạy migrate (đó là lý do khóa tồn tại). *(Quan sát từ thực nghiệm; chưa đọc kỹ mã để khẳng định đây có phải bug đã biết của SQLx hay không.)*

PDMS: với bảng lớn, migration đổi cấu trúc (thêm cột có DEFAULT, tạo index) có thể khóa bảng — dùng `CREATE INDEX CONCURRENTLY` (cần `-- no-transaction` hoặc migration riêng; *chưa thử*) và triển khai theo kiểu expand/contract. Xem Bài 52+ về migration dữ liệu quy mô lớn nếu có.

---

## 8. Repository pattern

```rust
#[derive(Clone)]
pub struct UserRepository { pool: PgPool }          // PgPool đã là handle Arc → Clone rẻ

impl UserRepository {
    pub fn new(pool: PgPool) -> Self { Self { pool } }

    pub async fn find_by_id(&self, id: i64) -> Result<Option<User>, AppError> {
        Ok(sqlx::query_as!(User,
            "SELECT id, name, email, nickname, created_at FROM users WHERE id = $1", id)
            .fetch_optional(&self.pool).await?)             // `?` dùng From<sqlx::Error> (Bài 11 §4)
    }

    pub async fn create(&self, dto: CreateUserDto) -> Result<User, AppError> {
        sqlx::query_as!(User,
            r#"INSERT INTO users (name, email) VALUES ($1, $2)
               RETURNING id, name, email, nickname, created_at"#,
            dto.name, dto.email)
            .fetch_one(&self.pool).await
            .map_err(|e| match e {
                sqlx::Error::Database(db) if db.constraint() == Some("users_email_key") =>
                    AppError::BadRequest("Email already exists".into()),
                other => other.into(),
            })
    }
}
```

> [!bug] Đính chính: `.map_err(AppError::Database)` (bản cũ) bỏ qua `impl From<sqlx::Error>` có ánh xạ `RowNotFound → NotFound`. Dùng `?`/`.into()` để lỗi được phân loại đúng (404 thay vì 500).

`Arc<UserRepository>` (bản cũ) không cần: struct chỉ chứa `PgPool` (đã Clone rẻ); `Arc` chỉ hữu ích nếu repo có state riêng nặng. Tách trait `UserRepo` (Bài 6) khi cần mock; với SQLx thường **test với DB thật** (§9) hiệu quả hơn mock.

---

## 9. Test với `#[sqlx::test]` [chạy]

```rust
#[sqlx::test(migrations = "./migrations")]
async fn test_create_user(pool: PgPool) {
    let repo = UserRepository::new(pool);
    let user = repo.create(CreateUserDto { name: "Alice".into(), email: "alice@test.com".into() }).await.unwrap();
    assert_eq!(user.name, "Alice");
    assert!(user.id > 0);
}
```

> [!bug] Đính chính: không phải "rollback"
> Đo với 3 test chạy song song (2 pass, 1 cố ý panic):
> ```text
> test A: db=_sqlx_test_nTVyhOVA…  users=1
> test B: db=_sqlx_test_KY1XEfLD…  users=0      ← DATABASE KHÁC, dữ liệu của A không thấy
> test thất bại → database _sqlx_test_89ceNXvE… ĐƯỢC GIỮ LẠI sau khi test chạy xong
> ```
> Mỗi test nhận **một database mới** (đã áp `migrations`), test thành công thì database bị xóa; test thất bại thì **giữ lại** để bạn kết nối vào xem. Hệ quả: (1) cần `DATABASE_URL` trỏ tới Postgres mà user có quyền **tạo database** (superuser/`CREATEDB`); (2) test song song an toàn; (3) CI nên dọn các database `_sqlx_test_*` còn sót.

Java: Testcontainers (Postgres thật) ↔ `#[sqlx::test]` (DB riêng mỗi test trên Postgres bạn cung cấp). Kết hợp `fixtures("users")` để nạp dữ liệu mẫu *(không thử)*.

---

## 10. SQL động — `QueryBuilder`, `ANY($1)`, và `SqlSafeStr` của 0.9

### 10.1 Bộ lọc động (tìm hồ sơ PDMS) [chạy]

```rust
use sqlx::{QueryBuilder, Postgres};

async fn search(pool: &PgPool, owner: Option<i64>, status: Option<&str>, q: Option<&str>, limit: i64)
    -> Result<Vec<Doc>, sqlx::Error>
{
    let mut qb: QueryBuilder<Postgres> =
        QueryBuilder::new("SELECT id, owner_id, title, status FROM documents WHERE 1=1");
    if let Some(o) = owner  { qb.push(" AND owner_id = ").push_bind(o); }
    if let Some(s) = status { qb.push(" AND status = ").push_bind(s.to_string()); }
    if let Some(q) = q      { qb.push(" AND title ILIKE ").push_bind(format!("%{q}%")); }
    qb.push(" ORDER BY id LIMIT ").push_bind(limit);
    qb.build_query_as::<Doc>().fetch_all(pool).await
}
```

Kết quả: `owner=2` → 6 dòng; `owner=2,status=DONE` → 2; `q="Hồ sơ 1"` → 11. **Chuỗi tấn công qua `push_bind`:** `"'; DROP TABLE documents;--"` → 0 dòng, bảng còn nguyên (30 dòng) — giá trị đi qua **tham số bind**, không bao giờ nối vào SQL.

### 10.2 `ANY($1)` thay cho `IN (…)` [chạy]

```rust
let ids = vec![1_i64, 5, 9, 999];
let got: Vec<i64> = sqlx::query_scalar("SELECT id FROM documents WHERE id = ANY($1) ORDER BY id")
    .bind(&ids).fetch_all(&pool).await?;      // [1, 5, 9]
// Vec rỗng → [] (không lỗi cú pháp như `IN ()`)
```

Một tham số mảng duy nhất ⇒ **một** câu lệnh đã chuẩn bị bất kể số phần tử (JDBC `IN (?, ?, …)` sinh câu lệnh khác nhau theo độ dài).

### 10.3 `SqlSafeStr` (0.9)

```rust
sqlx::query(&format!("SELECT {col} FROM users"))          // ❌ 0.9: E0277 "dynamic SQL strings should be audited for possible injections"
sqlx::query(AssertSqlSafe(format!("SELECT {col} FROM users")))   // ✅ khi BẠN đảm bảo `col` nằm trong danh sách trắng
```

Chỉ `&'static str` được chấp nhận trực tiếp. Giá trị người dùng → **bind**. Tên cột/bảng/hướng sắp xếp (không bind được) → **ánh xạ qua `match`/enum** sang `&'static str`, rồi mới ghép:

```rust
let order = match sort { Sort::Id => "id", Sort::Created => "created_at" };   // danh sách trắng
qb.push(" ORDER BY ").push(order);
```

---

## 11. N+1, phân trang, stream — hiệu năng thật

### 11.1 N+1 vs `ANY` [chạy, localhost]

5 user: N+1 = **5 truy vấn** (≈1.9 ms) vs **1 truy vấn** `owner_id = ANY($1)` (≈0.5 ms). Trên localhost chênh nhỏ; qua mạng, mỗi truy vấn thêm 1 RTT — với 1000 user, N+1 = 1000 RTT. SQLx **không** che giấu N+1 (không lazy-loading): bạn thấy từng `.await` trong vòng lặp là dấu hiệu.

### 11.2 OFFSET vs keyset — bảng 1.000.000 dòng [chạy bằng `EXPLAIN ANALYZE`]

```text
ORDER BY id LIMIT 20 OFFSET 0              →  ≈ 0.03 ms
ORDER BY id LIMIT 20 OFFSET 900000         →  ≈ 62.7 ms   (Index Scan "actual rows=900020" — quét và BỎ 900000 dòng)
WHERE id > 900000 ORDER BY id LIMIT 20     →  ≈ 0.03 ms   (keyset)
WHERE owner_id=7 AND id>900000 ORDER BY id LIMIT 20  (index (owner_id,id))  → ≈ 0.04 ms
SELECT count(*)                            →  ≈ 30 ms     (Parallel Seq Scan 3 worker)
```

→ `OFFSET` tốn **O(offset)**: càng về trang cuối càng chậm; **keyset** (`WHERE id > $last ORDER BY id LIMIT n`) **không đổi** theo độ sâu. Đánh đổi: keyset không nhảy tới "trang N" tùy ý; hợp với "cuộn vô hạn / tiếp tục". `count(*)` trên bảng lớn cũng đắt — đừng tính tổng ở mỗi lần phân trang; ước lượng hoặc cache.

```rust
// Keyset: client gửi `after_id` (con trỏ), trả về next_cursor = id cuối
sqlx::query_as!(Doc, "SELECT id, owner_id, title, status FROM documents WHERE id > $1 ORDER BY id LIMIT $2", after_id, size)
```

Bản cũ dùng `LIMIT $1 OFFSET $2` với `(page - 1) * size` — hợp lý cho bảng nhỏ/quản trị; **bảng hồ sơ PDMS (hàng triệu dòng) dùng keyset** cho API công khai.

### 11.3 Stream dữ liệu lớn

```rust
use futures::TryStreamExt;
let mut s = sqlx::query("SELECT g FROM generate_series(1, 1000000) g").fetch(&pool);
while let Some(row) = s.try_next().await? { /* xử lý từng dòng */ }
```

Đã chạy 1.000.000 dòng (bản **debug**, ≈2.4 s — con số không đại diện cho release). `fetch_all` đọc **toàn bộ** vào `Vec` (bộ nhớ tăng theo số dòng); `fetch` (stream) xử lý từng dòng — dùng cho **xuất báo cáo/ETL** như [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|9b]] (backpressure) hoặc các pipeline file-etl. *(Mức bộ nhớ đỉnh: chưa đo.)*

### 11.4 Khác

- **Prepared statement cache:** SQLx cache câu lệnh theo kết nối; với **PgBouncer chế độ transaction** phải tắt/chỉnh (`statement_cache_capacity`) — *theo tài liệu, chưa thử*.
- Truy vấn bị hủy giữa chừng (timeout/drop future) để lại kết nối cần dọn: đã thấy `size=3 idle=2` ở §2.2.

---

## 12. Java ↔ Rust

| Java/Spring | SQLx |
|---|---|
| `JdbcTemplate.query(sql, rowMapper)` | `query_as::<_, T>(sql).bind(..).fetch_all` |
| JPA entity + `@Query` | struct + `query_as!` |
| HikariCP | `PgPoolOptions` |
| `@Transactional` | `pool.begin()` … `commit()` (drop = rollback) |
| `DataIntegrityViolationException` | `sqlx::Error::Database` + `is_unique_violation()` / `constraint()` |
| Flyway (checksum, `flyway_schema_history`) | `sqlx::migrate!` (checksum, `_sqlx_migrations`) |
| Testcontainers | `#[sqlx::test]` |
| `NamedParameterJdbcTemplate` IN-list | `= ANY($1)` với `Vec<T>` |
| Spring Data `Pageable` (OFFSET) | OFFSET hoặc **keyset** tường minh |

---

## 13. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | build: `relation "x" does not exist` | schema DB dev chưa áp migration | áp migration vào DB dev trước khi build |
| 2 | build: `set DATABASE_URL … or run cargo sqlx prepare` | thiếu env/`.sqlx` | đặt `DATABASE_URL` hoặc dùng cache offline |
| 3 | build trong CI lỗi dù local OK | `.sqlx` lỗi thời/không commit | `cargo sqlx prepare --check` trong CI |
| 4 | `E0277 String: From<Option<String>>` | cột nullable map vào `String` | đổi sang `Option<String>` hoặc `"col!"` |
| 5 | `E0277 dynamic SQL strings …` (0.9) | `query(&format!(..))` | bind tham số; whitelist + `AssertSqlSafe` |
| 6 | `PoolTimedOut` | pool cạn (giữ kết nối/tx quá lâu, `max` nhỏ) | rút ngắn tx, tăng `max_connections` có tính toán, kiểm tra rò rỉ |
| 7 | tổng tiền sai sau chuyển khoản | UPDATE khớp 0 dòng không báo lỗi | kiểm `rows_affected()` |
| 8 | `previously applied but has been modified` | sửa migration đã áp | tạo migration mới |
| 9 | migrate treo ở `pg_advisory_lock` | lỗi migrate trước đó để lại lock trên kết nối trong pool | thoát tiến trình khi migrate lỗi |
| 10 | `#[sqlx::test]` lỗi quyền | user DB thiếu `CREATEDB` | cấp quyền / dùng superuser cho test |
| 11 | trang cuối API rất chậm | OFFSET lớn | keyset pagination |
| 12 | OOM khi xuất báo cáo | `fetch_all` bảng lớn | `fetch` (stream) |
| 13 | 500 thay vì 404 khi không có dòng | `map_err(AppError::Database)` bỏ qua `RowNotFound` | dùng `?` với `From<sqlx::Error>` |
| 14 | build lỗi feature không tồn tại | dùng `runtime-tokio-native-tls` (0.9 đã xóa) | `runtime-tokio` + `tls-rustls`/`tls-native-tls` |

---

## 14. Bài tập

### Mức 1 — Nhớ
1. `fetch_one` / `fetch_optional` / `fetch_all` khác nhau thế nào khi không có dòng?
2. `query_as!` có cần `#[derive(FromRow)]` không? `query_as` thì sao?
3. Tx bị drop không `commit` thì sao?
4. `.sqlx/` dùng để làm gì?

### Mức 2 — Hiểu
5. Vì sao UPDATE có `AND balance >= $1` khớp 0 dòng không trả lỗi, và cách bắt?
6. Vì sao OFFSET chậm dần còn keyset thì không? Nhược điểm của keyset?
7. Vì sao SQLx 0.9 từ chối `query(&format!(..))`? Khi nào dùng `AssertSqlSafe`?
8. Vì sao nên thoát tiến trình khi `migrate().run()` lỗi?

### Mức 3 — Áp dụng (PDMS)
9. Viết `DocumentRepository` (create, find_by_id, search động bằng `QueryBuilder`, keyset list, `update_status` với `rows_affected()`), kèm test `#[sqlx::test]` cho mọi hàm.
10. Viết `move_documents(pool, from_box, to_box, ids: Vec<i64>)` trong **một** transaction với `ANY($1)`; nếu số dòng cập nhật ≠ `ids.len()` thì rollback và trả lỗi nêu `id` thiếu (gợi ý: `RETURNING id`).
11. Viết endpoint xuất CSV 1 triệu dòng bằng `fetch` + `Body::from_stream` (Axum) — đo bộ nhớ đỉnh (`/usr/bin/time -v`) so với `fetch_all`.
12. Dựng pipeline CI: build **không** có Postgres bằng `.sqlx`, kèm bước kiểm tra cache khớp.

<details>
<summary>💡 Gợi ý</summary>

- (1) `fetch_one` → `Err(RowNotFound)`; `fetch_optional` → `Ok(None)`; `fetch_all` → `Ok(vec![])`.
- (5) SQL coi "0 dòng khớp" là thành công; kiểm `rows_affected()` hoặc dùng `RETURNING` + `fetch_optional`.
- (6) OFFSET: DB phải đọc rồi bỏ `offset` dòng đầu; keyset dùng index nhảy thẳng tới vị trí; nhược điểm: không nhảy trang tùy ý, cần cột sắp xếp duy nhất/ổn định.
- (10) `UPDATE … WHERE id = ANY($1) RETURNING id` → so tập `ids` với tập trả về.
- (11) `futures::Stream` → `axum::body::Body::from_stream`; cần map `sqlx::Error` sang lỗi body.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi đặt `acquire_timeout` và biết `PoolTimedOut` nghĩa là gì.
- [ ] Mọi UPDATE/DELETE nghiệp vụ của tôi kiểm `rows_affected()` hoặc dùng `RETURNING`.
- [ ] Tôi phân biệt lỗi unique theo `constraint()`, không theo chuỗi.
- [ ] Tôi không sửa migration đã áp, và thoát tiến trình khi migrate lỗi.
- [ ] Tôi dùng bind/`QueryBuilder`/whitelist, không bao giờ nối chuỗi người dùng vào SQL.
- [ ] API công khai dùng keyset; xuất dữ liệu lớn dùng stream.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: State integration]] · [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: AppError/health/shutdown]]
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: AppError từ sqlx::Error]]
- [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Semaphore, Stream, backpressure]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-Database]] · [[MOC-PDMS]] — áp dụng cho truy vấn PDMS
