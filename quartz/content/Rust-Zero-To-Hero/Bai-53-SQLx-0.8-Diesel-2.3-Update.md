---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, sqlx, diesel, database, migration, transactions]
source_checked: 2026-07-24
---

# Bài 53 — SQLx 0.8 và Diesel 2.3 Update

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Tiêu đề bài ("SQLx 0.8 / Diesel 2.3") **đã lỗi thời hai dòng phiên bản**. Hiện tại: **sqlx 0.9.1** (17/11/2026, `rust-version = 1.94.0`), **diesel 2.4.1** (`rust-version = 1.88.0`), **diesel-async 0.10.1**. Kiểm chứng trên rustc 1.97.0 (Edition 2024), PostgreSQL 16.15. Phần "Cập nhật 26/07/2026" ở cuối bài cũng cần đọc kèm bảng dưới đây. Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ `CHANGELOG.md`/`Cargo.toml` của crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | Tiêu đề / §SQLx 0.8 | "SQLx 0.8" là bản cần cập nhật | Dòng 0.8 kết thúc ở 0.8.6 (19/05/2025). **0.9.0** (06/05/2026) và **0.9.1** (17/11/2026) là bản hiện hành. 0.9.0 nâng MSRV lên **1.94.0**, xóa feature `runtime-tokio-native-tls`-kiểu kết hợp runtime+TLS (dùng `runtime-tokio` + `tls-rustls`/`tls-native-tls` riêng), thêm `sqlx.toml` (feature `sqlx-toml`), đổi tên field log `aquired_after_secs` cho đúng chính tả. | `[nguồn]` |
| 2 | "Database traits sử dụng GAT" | Liệt kê như update của 0.8 | Đúng — **0.8.0** (22/07/2024) thay `HasValueRef/HasArguments/HasStatement` bằng GAT (PR #2973). | `[nguồn]` |
| 3 | "Offline query metadata tách theo invocation" và "MSSQL driver không còn" | Liệt kê trong mục SQLx 0.8 | **Sai mốc phiên bản:** cả hai thay đổi này thuộc **0.7.0** (30/06/2023), không phải 0.8. Với 0.8.0 các "Breaking" thật là: GAT, bỏ cú pháp type ascription trong macro, thay đổi suy luận nullability cho Postgres/SQLite, `Encode` trả `Result`, thêm `-- no-transaction` cho migration Postgres, SQLite decode integer qua `i64`, đổi `FromRow` `try_from` lỗi thành `ColumnDecode`. | `[nguồn]` |
| 4 | "Query nullability inference có thể thay đổi" | Đúng, nhưng chung chung | Còn đúng ở 0.9.0: PR #3541 ép generic plan khi describe Postgres → output của `query!()` có thể đổi với một số query. | `[nguồn]` |
| 5 | **Breaking quan trọng của 0.9 mà bài chưa nêu: `SqlSafeStr`** | (không có) | Mọi hàm `query*()` giờ nhận `impl SqlSafeStr`, chỉ implement cho `&'static str` và `AssertSqlSafe`. Chạy: `sqlx::query(AssertSqlSafe(format!("SELECT count(*) FROM b53_doc WHERE {col} LIKE 'doc9%'")))` chạy được và trả `111`. Chưa thử dòng `sqlx::query(&String)` để lấy thông điệp lỗi chính xác của compiler. Hệ quả: mọi nơi dựng SQL động bằng `format!` cần gói `AssertSqlSafe` — tín hiệu rõ cho code review về SQL injection. | `[chạy]` `[nguồn]` |
| 6 | "Batch insert" (Lab) | Chỉ liệt kê | Chạy: `INSERT … SELECT * FROM UNNEST($1::text[])` với `Vec<String>` 1000 phần tử → `rows_affected = 1000`. Với diesel-async: `insert_into(t).values(&Vec<New>)` batch 3 dòng → 3; `.returning(id).get_results` trả `[4]`. | `[chạy]` |
| 7 | "Optimistic locking" (Lab) | Chỉ liệt kê | Chạy: `UPDATE … SET version=version+1 WHERE id=$ AND version=$` cho hai writer cùng đọc version 0 (`tokio::join!`): `rows_affected = 0` và `1`; trạng thái cuối `title=B version=1`. Writer có `rows_affected == 0` phải được ứng dụng coi là xung đột (retry/409). Diesel-async tuần tự cùng điều kiện cho `1` rồi `0`. | `[chạy]` |
| 8 | "Transaction rollback" | Chỉ liệt kê | `pool.begin()` + `INSERT` rồi **drop `Transaction` không commit** → bản ghi **không** tồn tại (0 dòng). Diesel-async: closure `async |conn| …` trả `Err(RollbackTransaction)` → 0 dòng. | `[chạy]` |
| 9 | §Transaction và cancellation — "Future bị cancel không đồng nghĩa operation chưa chạy" | Nguyên tắc | Đã đo: `tokio::time::timeout(200ms, query("SELECT pg_sleep(2)"))` → timeout xảy ra nhưng **ngay sau đó vẫn thấy 1 backend đang chạy `pg_sleep`** trong `pg_stat_activity` — server tiếp tục làm việc. Trong transaction bị cancel rồi drop, `INSERT` trước đó **bị rollback** (0 dòng). Ngoài transaction: sau cancel, pool `size=2 idle=1` (connection bị cancel chưa quay lại idle); query kế tiếp dùng connection còn lại → 1.6 ms. Ở lượt chạy đầu (không chờ giữa hai bước, `acquire_timeout` 500 ms) query kế tiếp nhận **`PoolTimedOut`** vì cả hai connection còn bận chạy `pg_sleep` — cancel ở client **không** hủy truy vấn phía server. | `[chạy]` |
| 10 | "Pool saturation test" | Chỉ liệt kê | `max_connections(2)`, giữ 2 connection, `acquire()` thứ 3 với `acquire_timeout(500ms)` → lỗi `pool timed out while waiting for an open connection` sau **≈502 ms**. | `[chạy]` |
| 11 | §Diesel 2.3 — "Diesel 2.3" / "2.3.10" | Bản hiện hành là 2.3.x | **Lỗi thời.** Hiện tại **diesel 2.4.1** (MSRV 1.88.0). Phần cập nhật cuối bài nói "Diesel 2.3.10 … không breaking, chỉ `cargo update -p diesel`" **không còn áp dụng** nếu nâng lên 2.4 — chưa chạy so sánh breaking giữa 2.3 và 2.4 (không có `CHANGELOG.md` trong gói crate tải về). | `[nguồn]` · `[chưa chạy]` |
| 12 | "Gọi blocking Diesel trên Tokio core thread" | Cảnh báo | Còn đúng với `diesel` đồng bộ. Phương án async: **diesel-async 0.10.1**. Lưu ý **API đổi**: `AsyncConnection::transaction` nay đòi `AsyncFnOnce(&mut Self)`; kiểu cũ `|conn| Box::pin(async move { … })` **không compile** (lỗi "implementation of `AsyncFnOnce` is not general enough"); dùng async closure `async |conn| { … }`. Ngoài ra bật feature `postgres` của `diesel` kéo `pq-sys` và **link lỗi `-lpq` nếu thiếu libpq-dev**; chỉ dùng `diesel = { features = ["postgres_backend"] }` + `diesel-async = { features = ["postgres", "deadpool"] }` thì build/chạy bình thường (tokio-postgres, không cần libpq). | `[chạy]` |
| 13 | Link nguồn "Diesel 2.3.7", "SQLx changelog (launchbadge/sqlx)" | Link cũ | Repository SQLx đã chuyển sang `transact-rs/sqlx` (xem 0.9.0 changelog); link cũ còn có thể redirect nhưng nên cập nhật. Link release Diesel 2.3.7 nay chỉ còn giá trị lịch sử. | `[nguồn]` |
| 14 | "Cập nhật 26/07/2026" (SQLx v0.9.0 06/05/2026, repo chuyển `transact-rs`, `Cargo.lock` bỏ tracking, `cargo install --locked sqlx-cli` không dùng được) | Khối cập nhật trước đó | Đối chiếu changelog: **đúng** các ý này. Thiếu: 0.9.1 (17/11/2026) và MSRV 1.94. | `[nguồn]` |
| 15 | Offline CI `cargo sqlx prepare --workspace -- --all-targets` + `cargo check` | Lệnh mẫu | Chưa chạy (cần `sqlx-cli` và `DATABASE_URL`; `cargo install sqlx-cli` không chạy trong lần này). Từ 0.9.0 có `SQLX_OFFLINE_DIR` được ưu tiên hơn biến môi trường khác trong macro (PR #3962). | `[nguồn]` · `[chưa chạy]` |
| 16 | Liên kết `Bai-27-Diesel`, `concepts/connection-pooling-pgbouncer` | Trỏ ghi chú | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (sqlx 0.9.1, diesel 2.4.1, diesel-async 0.10.1, PostgreSQL 16.15):** UNNEST batch insert; `AssertSqlSafe`; optimistic locking; rollback khi drop `Transaction`; cancel bằng `timeout` + `pg_stat_activity`; pool saturation; diesel-async insert/returning/transaction rollback/optimistic update.
> **Đối chiếu nguồn:** `CHANGELOG.md` sqlx 0.7.0/0.8.0/0.9.0/0.9.1; `Cargo.toml` của sqlx, diesel.
> **Không chạy:** `cargo sqlx prepare`/offline mode, `sqlx.toml`, PgListener, diesel đồng bộ (thiếu libpq), so sánh breaking Diesel 2.3→2.4, pgbouncer.


## Decision model

```mermaid
flowchart TD
    Q{"Ưu tiên gì?"}
    Q -->|"SQL explicit + async"| S["SQLx"]
    Q -->|"Typed query DSL + schema"| D["Diesel"]
    S --> SC["Compile-time checked query tùy chọn"]
    D --> DC["Compile-time schema/query types"]
```

## SQLx 0.8

Các điểm cần cập nhật:

- Database traits sử dụng GAT.
- Offline query metadata tách theo invocation.
- Query nullability inference có thể thay đổi.
- MSSQL driver không còn trong open-source set.
- `PgListener` có các sửa lỗi cancellation.
- MSRV theo policy release cycle.

### Offline CI

```bash
cargo sqlx prepare --workspace -- --all-targets
cargo check --workspace --all-targets
```

CI phải kiểm tra metadata không stale sau khi SQL thay đổi.

## Diesel 2.3

Khi nâng:

- Chạy migration test trên database thật.
- Audit derive/macro errors.
- Kiểm tra insert/returning khác biệt theo backend.
- Không giả định Diesel sync có thể chạy trực tiếp trên async worker.
- Dùng blocking pool hoặc integration phù hợp.

## Transaction và cancellation

Future bị cancel không đồng nghĩa database operation chắc chắn “chưa chạy”. Thiết kế idempotency và transaction boundary theo database guarantee, không theo cảm giác của async call site.

## Lab

Triển khai cùng use case bằng SQLx và Diesel:

- Optimistic locking.
- Transaction rollback.
- Batch insert.
- Query pagination.
- Pool saturation test.

## Gap cần tránh

- Tin compile-time SQL check thay thế integration test.
- Giữ transaction qua remote RPC.
- Pool size lớn hơn khả năng database.
- Gọi blocking Diesel trên Tokio core thread.
- Auto migration không có review/governance.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|SQLx foundation]]
- [[Rust-Zero-To-Hero/Bai-26-SQLx-Advanced|SQLx Advanced]]
- [[Rust-Zero-To-Hero/Bai-27-Diesel|Diesel]]
- [[concepts/connection-pooling-pgbouncer|Connection Pooling]]

## Nguồn

- [SQLx changelog](https://github.com/launchbadge/sqlx/blob/main/CHANGELOG.md)
- [Diesel 2.3.7](https://github.com/diesel-rs/diesel/releases/tag/v2.3.7)


## Cập nhật 26/07/2026 — thay đổi governance quan trọng

- **SQLx đã lên v0.9.0** (phát hành 06/05/2026) — vượt qua phạm vi "SQLx 0.8" của tiêu đề bài này. Đáng chú ý hơn cả version: **repository đã chuyển từ `launchbadge/sqlx` sang `transact-rs/sqlx`**, vì SQLx thực tế không còn được LaunchBadge, LLC. duy trì từ vài năm nay — việc chuyển tổ chức chỉ chính thức hoá quyền sở hữu tập thể của các tác giả chính. Link cũ (`github.com/launchbadge/sqlx`) vẫn hoạt động (redirect) nhưng nên cập nhật bookmark/CI script trỏ sang `transact-rs/sqlx`. Về mặt kỹ thuật, 0.9.0 đáng chú ý: `Cargo.lock` không còn track trong git (CI luôn test với dependency mới nhất theo mặc định), và `cargo install --locked sqlx-cli` không còn hoạt động như cũ.
- **Diesel đã lên 2.3.10** (bản `2.3.7` trong link nguồn của bài đã cũ hơn vài patch) — vẫn cùng dòng 2.3, không có breaking change, chỉ cần `cargo update -p diesel`.

**Hành động đề xuất:** nếu PDMS có pipeline pin `launchbadge/sqlx` trực tiếp qua git dependency (thay vì crates.io), kiểm tra lại — nên chuyển sang dùng crates.io như bình thường để tự động theo tổ chức mới, tránh phụ thuộc vào một repo có thể ngừng cập nhật.

*Nguồn: github.com/launchbadge/sqlx/discussions/4271, github.com/transact-rs/sqlx, crates.io/crates/diesel — truy cập 26/07/2026.*
