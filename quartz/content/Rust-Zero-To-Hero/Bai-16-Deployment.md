---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, deployment, docker, kubernetes, graceful-shutdown, release-profile, distroless]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9]]", "[[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]]", "[[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]]", "[[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c]]"]
---

# Bài 16: Deployment — Docker, MUSL & Production

> [!info] Phiên bản & mức độ kiểm chứng — ĐỌC TRƯỚC
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024, axum 0.8.9, tokio 1.55.0, sqlx 0.9, PostgreSQL 16.15 cục bộ): kích thước/khởi động/RSS theo **5 profile build**, `ldd`, **graceful shutdown với SIGTERM khi có request đang chạy**, **`panic = "abort"`**, **readiness khi pool cạn**, **`sqlx::migrate!` nhúng trong binary**, `cargo build --locked`.
> - **KHÔNG chạy được ở sandbox này** (nên các phần liên quan mang nhãn *[chưa chạy]*): Docker daemon (chỉ có client), target `x86_64-unknown-linux-musl` (`static.rust-lang.org` bị chặn: HTTP 403), Kubernetes/`kubectl`, GitHub Actions, Kafka broker, image distroless thật. Mọi Dockerfile/manifest/workflow bên dưới là **thiết kế có phân tích tĩnh**, không phải thứ đã build/apply.
> - Ứng dụng đo là một **app Axum nhỏ** (2 route, tokio `full`, tracing) — **không có** sqlx/rdkafka. Con số của nó **không** ngoại suy được cho PDMS.

> [!abstract] Sau bài này bạn làm được
> 1. Chọn profile release dựa trên số đo và hiểu **cái giá** của từng tùy chọn (đặc biệt `panic = "abort"`).
> 2. Chọn đúng base image theo cách liên kết (glibc động vs musl tĩnh) bằng `ldd`, không đoán.
> 3. Viết graceful shutdown **đúng**: xả request đang chạy, có hạn chót, khớp với `terminationGracePeriodSeconds`.
> 4. Viết probe liveness/readiness không treo; chạy migration an toàn; build Docker không cần DB.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ được giữ; các điểm sau là **sửa lỗi / đã đo**:
> 1. **`panic = "abort"` trong profile bản cũ là bẫy**: một panic trong handler **giết cả process** (exit 134, probe sau đó thất bại) — đo ở §2.3. Mặc định unwind chỉ đóng kết nối đó.
> 2. **Mẫu graceful shutdown bản cũ sai** (§6): `select!` gộp server + tín hiệu + `sleep(5)` cố định. Đo: request dài 8 s bị **cắt ở ≈5,7 s** (curl exit 52), và request 3 s vẫn bắt chờ thêm tới 5,7 s mới thoát.
> 3. **Binary build cho target `gnu` mặc định liên kết động** với `libc.so.6`, `libm.so.6`, `libgcc_s.so.1` (đo bằng `ldd`) ⇒ **không chạy trong `distroless/static`** (không có glibc). Cần musl tĩnh **hoặc** `distroless/cc`.
> 4. **`preStop: exec /bin/sh -c "sleep 5"` hỏng trên distroless** (không có shell). Dùng `preStop.sleep.seconds` (K8s: alpha 1.29, beta 1.30, **stable 1.34**).
> 5. **Dockerfile bản cũ có lỗi thứ tự**: bước build "cache dependency" chạy **trước** `rustup target add`/cài `musl-tools` và nuốt lỗi bằng `2>/dev/null || true` ⇒ lớp cache không bao giờ build được dependency (§4). Ngoài ra `rust:1.78` quá cũ (Edition 2024 cần ≥1.85; sqlx 0.9 cần ≥1.94).
> 6. **`COPY migrations` vào image runtime là thừa**: `sqlx::migrate!` **nhúng** migration vào binary (đo: chạy từ `/tmp` khi thư mục `migrations` đã bị đổi tên vẫn áp dụng được).
> 7. **Readiness `SELECT 1` có thể treo** bằng `acquire_timeout` khi pool cạn (đo: 2,0 s; mặc định 30 s, Bài 12) (§7).
> 8. **Manifest Deployment bản cũ thiếu `selector` và `labels`** ⇒ `kubectl apply` sẽ từ chối *(phân tích tĩnh)*; thiếu `terminationGracePeriodSeconds`, `securityContext`.
> 9. **Bảng so sánh Java/Rust bản cũ bị gỡ**: các con số (Java 250–600 MB, Rust <100 ms, 8× mật độ…) không có đo kiểm. Thay bằng số đo thật của app thử (§11).

---

## 1. Rust deployment: khác ở đâu (và khác bao nhiêu thì *chưa biết*)

```
JAVA:  JVM + JAR + cấu hình heap (-Xmx); khởi động qua nạp lớp/JIT
RUST:  một file thực thi tự chứa (không runtime/VM); không JIT, không nạp lớp; bộ nhớ không có GC
```

Hệ quả kiến trúc (đúng về cơ chế, không phụ thuộc con số): không cần cài JRE trong image; bộ nhớ không dao động theo chu kỳ GC; không có pha "warm-up JIT". **Hệ quả định lượng cho PDMS (kích thước image, RSS, thời gian khởi động với sqlx + rdkafka + tonic) chỉ biết được khi bạn đo trên chính service** — số của app thử ở §11 chỉ là cận dưới.

---

## 2. Build Optimization

### 2.1 Release profile

```toml
# Cargo.toml
[profile.release]
opt-level = 3          # Max optimization
lto = true             # Link-Time Optimization — remove dead code across crates
codegen-units = 1      # Single codegen unit — slower build, smaller/faster binary
strip = true           # Strip debug symbols — binary nhỏ hơn
# panic = "abort"      # ★ ĐÍNH CHÍNH: bản cũ BẬT dòng này. Xem §2.3 trước khi bật.

[profile.release-with-debug]  # Custom profile cho profiling
inherits = "release"
strip = false
debug = true
```

```bash
cargo build --release
cargo build --release --locked        # ★ trong CI/Docker: fail nếu Cargo.lock lỗi thời
```

`--locked` [chạy]: thêm dependency vào `Cargo.toml` mà không cập nhật lock ⇒ `error: cannot update the lock file … because --locked was passed to prevent this`. Dùng `--locked` để build **tái lập** và bắt quên commit `Cargo.lock`.

### 2.2 Đo thật: kích thước, khởi động, RSS theo profile [chạy]

App thử (Axum, 2 route, `tokio full`, `tracing-subscriber` JSON), build `--release`, gnu target, máy 2 core:

| Profile (cộng dồn) | Kích thước | Khởi động→health OK (min/3) | RSS idle | RSS sau 5.000 request |
|---|---|---|---|---|
| mặc định release | **2,25 MiB** | 12 ms | 3.892 kB | 4.468 kB |
| + `strip = true` | 1,53 MiB | 10 ms | 3.860 kB | 4.436 kB |
| + `lto = true`, `codegen-units = 1` | 1,19 MiB | 14 ms | 3.660 kB | 4.236 kB |
| + `panic = "abort"` | 1,05 MiB | 12 ms | 3.496 kB | 4.076 kB |
| + `opt-level = "z"` | **0,83 MiB** | 10 ms | 3.284 kB | 3.864 kB |

Đọc kết quả đúng cách:
- Giảm ≈63 % kích thước từ mặc định tới `z`; **`strip` một mình cắt ≈32 %** (rẻ nhất, không đánh đổi hành vi).
- **Khởi động** là thời gian từ lúc spawn tiến trình tới khi `/health/live` trả 200 (gồm cả overhead polling của script) — mọi cấu hình ≈10–14 ms, **không phân biệt được** giữa các profile ở độ phân giải này.
- Khác biệt RSS giữa profile chỉ ≈0,6 MB: **RSS bị chi phối bởi runtime/tokio, không phải profile**.
- `opt-level = "z"` tối ưu **kích thước, không phải tốc độ** — *tốc độ chạy chưa đo*; đừng dùng cho đường nóng khi chưa benchmark.
- **Thời gian biên dịch:** log build là 43 s (mặc định), 71 s (strip), 42 s (LTO+cgu1), 39 s (+abort), 34 s (+z) — nhưng các lần build chạy xen kẽ với việc khác trên máy 2 core nên **nhiễu, không kết luận được** LTO chậm hơn bao nhiêu. Với dự án lớn (sqlx, rdkafka) LTO + `codegen-units = 1` thường tốn thời gian hơn rõ rệt — hãy tự đo trong CI.
- **Chưa đo:** UPX (bản cũ nhắc "~4 MB": *chưa thử; UPX làm tăng chi phí giải nén lúc khởi động và có thể bị bộ quét bảo mật gắn cờ — chỉ dùng khi thật sự cần*).
- Bản cũ nêu "~25 MB → ~8 MB" cho app mẫu: **không có đo kiểm**; với PDMS thật hãy tự đo.

### 2.3 `panic = "abort"` — đánh đổi thật sự [chạy]

Handler `async fn boom() { panic!() }`, hai build (unwind mặc định vs `panic = "abort"`):

| | Mặc định (unwind) | `panic = "abort"` |
|---|---|---|
| Request vào `/panic` | kết nối bị đóng, curl exit 52 (empty reply) | kết nối bị đóng, curl exit 52 |
| Process sau đó | **còn sống**; `/health/live` → 200 | **chết: SIGABRT, exit code 134**; `/health/live` → không kết nối được |
| Hệ quả | mất **một** request | mất **mọi request đang chạy** của pod + pod khởi động lại |

(`dev` profile + `CARGO_PROFILE_DEV_PANIC=abort`; cơ chế giống release.)

⇒ Với service HTTP phục vụ nhiều request đồng thời, `abort` biến *một* bug ở một handler thành sự cố của cả pod. Nó chỉ đáng giá khi bạn **chủ đích** muốn fail-fast (crash rồi để Kubernetes khởi động lại) và chấp nhận mất request đang xử lý; lợi ích đo được chỉ ≈12 % kích thước (1,19 → 1,05 MiB). Phương án thay thế: giữ unwind và chuyển panic thành lỗi 500 bằng `tower_http::catch_panic::CatchPanicLayer` *(chưa chạy ở bài này)*. Lưu ý: `panic = "abort"` cũng tắt `catch_unwind` — các bài test (Bài 15b) vẫn dùng profile `test`/`dev`, không bị ảnh hưởng.

---

## 3. Liên kết tĩnh với MUSL — Binary Không Cần Glibc

```
Vấn đề với dynamic linking:
  Binary yêu cầu glibc của host/image
  Ubuntu 22.04: glibc 2.35;  Debian Buster: glibc 2.28
  → Binary build trên Ubuntu mới có thể không chạy trên image có glibc cũ hơn,
    và KHÔNG chạy trên Alpine (musl) / distroless/static (không có libc)

Giải pháp: MUSL static linking — binary tự chứa, chạy trên image không có libc
```

```bash
rustup target add x86_64-unknown-linux-musl          # [chưa chạy: static.rust-lang.org bị chặn ở sandbox]
cargo build --release --target x86_64-unknown-linux-musl
ldd target/x86_64-unknown-linux-musl/release/myapp    # → "not a dynamic executable" / statically linked
```

### 3.1 Kiểm chứng: binary mặc định KHÔNG tĩnh [chạy]

```text
$ ldd t_full/release/bai16          (target x86_64-unknown-linux-gnu)
    linux-vdso.so.1
    libgcc_s.so.1 => /lib/x86_64-linux-gnu/libgcc_s.so.1
    libm.so.6     => /lib/x86_64-linux-gnu/libm.so.6
    libc.so.6     => /lib/x86_64-linux-gnu/libc.so.6
    /lib64/ld-linux-x86-64.so.2
```

⇒ Hai con đường (chọn theo phụ thuộc C của bạn):

| Phương án | Build | Runtime image | Phù hợp khi |
|---|---|---|---|
| **A. musl tĩnh** | target `…-musl` | `distroless/static` hoặc `scratch`/Alpine | Dependency thuần Rust hoặc C đơn giản; muốn image nhỏ nhất |
| **B. glibc động** | target `…-gnu` mặc định | **`distroless/cc`** (có glibc, libgcc) | Có C/C++ phức tạp: **`rdkafka` (librdkafka cần cmake + C++, Bài 14)**, OpenSSL, v.v. |

- `rdkafka` đòi hỏi `cmake` và trình biên dịch C++ trong stage build (đo ở Bài 14: build `librdkafka` ≈2 phút). Dùng musl cho nó cần **toolchain C++ musl** — *chưa thử*. Với PDMS (có Kafka) **phương án B thường ít rủi ro hơn**.
- TLS: dùng `rustls` (mặc định `reqwest 0.13`, `sqlx tls-rustls`) tránh phụ thuộc OpenSSL — cây phụ thuộc của Bài 13 **không** chứa openssl (đã kiểm).
- **Allocator trên musl:** bộ cấp phát mặc định của musl được cộng đồng ghi nhận chậm hơn glibc khi đa luồng nhiều tranh chấp; có thể thay (`mimalloc`/`jemalloc`). **Chưa đo ở đây** — benchmark trên workload thật trước khi chọn musl cho dịch vụ nhạy hiệu năng.

---

## 4. Multi-stage Dockerfile

> [!bug] Lỗi của Dockerfile bản cũ *(phân tích tĩnh; Docker daemon không chạy được)*
> 1. `RUN cargo build … --target x86_64-unknown-linux-musl 2>/dev/null || true` đứng **trước** `rustup target add` và `apt-get install musl-tools` ⇒ bước này **luôn lỗi** và bị nuốt ⇒ **lớp cache dependency không được tạo**; mỗi lần đổi source build lại tất cả.
> 2. Sau `COPY src ./src` cần `touch src/main.rs` (mtime của dummy có thể khiến cargo coi binary là mới) — hoặc dùng `cargo-chef` *(chưa thử)*.
> 3. `rust:1.78` không build nổi dự án Edition 2024/sqlx 0.9.
> 4. `COPY migrations` ở stage runtime thừa (đo: `migrate!` nhúng sẵn).
> 5. `query!` của sqlx cần DB lúc biên dịch — trong `docker build` không có DB: phải `COPY .sqlx` và `ENV SQLX_OFFLINE=true` (Bài 12).
> 6. `strip` thủ công thừa nếu đã `strip = true`.

### Option A: musl + distroless/static (sửa lại)

```dockerfile
# ====== Stage 1: Build ======
FROM rust:1.97-slim-bookworm AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools \
 && rustup target add x86_64-unknown-linux-musl          # ★ cài TRƯỚC khi build bất cứ thứ gì
ENV SQLX_OFFLINE=true                                    # ★ không có DB trong docker build (Bài 12)

# Lớp cache dependency: chỉ manifest + dummy main
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs \
 && cargo build --release --locked --target x86_64-unknown-linux-musl \
 && rm -rf src

# Source thật (+ dữ liệu sqlx offline)
COPY .sqlx ./.sqlx
COPY src ./src
COPY config ./config
COPY migrations ./migrations       # cần cho migrate!() lúc BIÊN DỊCH (nhúng vào binary), không cần ở runtime
RUN touch src/main.rs && cargo build --release --locked --target x86_64-unknown-linux-musl

# ====== Stage 2: Runtime ======
FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=builder /app/target/x86_64-unknown-linux-musl/release/myapp .
COPY --from=builder /app/config ./config       # chỉ nếu app đọc file config lúc chạy (Bài 15)
EXPOSE 3000
USER nonroot:nonroot
ENTRYPOINT ["./myapp"]
```

### Option C (khuyến nghị cho PDMS có rdkafka): glibc + distroless/cc

```dockerfile
FROM rust:1.97-slim-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV SQLX_OFFLINE=true
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release --locked && rm -rf src
COPY .sqlx ./.sqlx
COPY src ./src
COPY migrations ./migrations
RUN touch src/main.rs && cargo build --release --locked

FROM gcr.io/distroless/cc-debian12:nonroot       # có glibc + libgcc_s (đúng thứ `ldd` đã liệt kê)
COPY --from=builder /app/target/release/myapp /app/myapp
USER nonroot:nonroot
ENTRYPOINT ["/app/myapp"]
```

*Cả hai Dockerfile **chưa được build** ở sandbox này.* Khớp base image ↔ Debian của builder (bookworm ↔ debian12) để tránh lệch phiên bản glibc.

### Option B (giữ từ bản cũ): Alpine — vòng phản hồi dev nhanh

```dockerfile
FROM rust:1.97-alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /app
COPY . .
RUN cargo build --release --locked

FROM alpine:3.23
RUN apk add --no-cache ca-certificates
COPY --from=builder /app/target/release/myapp /usr/local/bin/
EXPOSE 3000
CMD ["myapp"]
```

(Alpine có shell ⇒ `exec` hook/`kubectl exec` dùng được; đổi lại bề mặt tấn công lớn hơn distroless. Tên tag Alpine/Rust: kiểm tra phiên bản mới nhất khi dùng.)

### Về distroless *(nguồn tài liệu GoogleContainerTools/distroless, đã tra 22/12/2026)*
- `static`: dành cho binary tĩnh; chứa `ca-certificates`, `/etc/passwd` (có user `nonroot`), `/tmp`, tzdata; **không có shell** (tag `:debug` thêm busybox — **đừng** đưa lên production). Có tag `latest`, `nonroot`, `debug`, `debug-nonroot`; đã có biến thể `debian13`.
- `cc`: dành cho C/C++/Rust cần glibc/libgcc.

```bash
# So sánh kích thước image — số đo thật: CHƯA CÓ (không build được image ở sandbox)
docker images | grep myapp
```

---

## 5. Docker Compose cho Local Development

```yaml
# docker-compose.yml   (★ bỏ dòng `version:` — Compose v2 coi là lỗi thời và bỏ qua)
services:
  app:
    build:
      context: .
      dockerfile: Dockerfile.dev    # faster dev build, không musl
    ports:
      - "3000:3000"
    environment:
      APP__DATABASE__URL: postgres://postgres:password@postgres:5432/myapp
      APP__KAFKA__BROKERS: kafka:9092
      APP__JWT__SECRET: dev-secret-not-for-production
      APP__OBSERVABILITY__LOG_LEVEL: debug
    depends_on:
      postgres:
        condition: service_healthy
      kafka:
        condition: service_healthy
    volumes:
      - ./config:/app/config       # ★ ĐÍNH CHÍNH: KHÔNG phải hot reload — config nạp lúc khởi động (Bài 15); sửa file xong phải restart container

  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: password
      POSTGRES_DB: myapp
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      timeout: 5s
      retries: 5

  kafka:
    image: confluentinc/cp-kafka:7.6.0      # cũ — kiểm tra tag mới khi dùng
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://kafka:9092
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@kafka:9093
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      CLUSTER_ID: MkU3OEVBNTcwNTJENDM2Qk
    ports:
      - "9092:9092"
    healthcheck:
      test: ["CMD-SHELL", "kafka-topics.sh --bootstrap-server localhost:9092 --list"]
      interval: 10s
      timeout: 10s
      retries: 10

volumes:
  pgdata:
```

*(Không chạy được: không có Docker daemon, không có Kafka broker ở sandbox. Secret trong `environment` chỉ dành cho dev cục bộ — production dùng secret của orchestrator, §8.)*

---

## 6. Graceful Shutdown — Hoàn Chỉnh

### 6.1 Mẫu bản cũ (giữ để so sánh) — và vì sao nó sai

```rust
tokio::select! {
    result = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_token.clone().cancelled()) => { /* … */ }
    _ = run_kafka_consumer(app_state.clone(), shutdown_token.clone()) => {}
    _ = run_outbox_poller(pool.clone(), shutdown_token.clone()) => {}
    _ = wait_for_signal() => { shutdown_token.cancel(); }       // ← nhánh này thắng khi có SIGTERM
}
tokio::time::sleep(Duration::from_secs(5)).await;               // ← "drain" cố định
pool.close().await;
```

Vấn đề (cái đo được ở 6.3, cái còn lại là phân tích mã):
1. **`select!` hủy (drop) các future còn lại ngay khi một nhánh xong.** Khi `wait_for_signal()` thắng, future `axum::serve(...)` bị drop ⇒ ngừng nhận kết nối mới nhưng `with_graceful_shutdown` **không còn được chờ**; "drain" chỉ là `sleep(5)` cố định.
2. **Request dài hơn 5 s bị cắt** (đo).
3. **Request ngắn vẫn bắt chờ đủ 5 s** (đo: thoát ở 5,7 s dù request xong từ giây thứ 3).
4. **Nhánh nền thoát sớm làm sập cả server** *(phân tích mã)*: nếu `run_kafka_consumer` hoặc `run_outbox_poller` trả về (lỗi hay xong), `select!` kết thúc ⇒ server bị drop, tiến trình đi tiếp xuống `sleep` rồi thoát **mã 0** — K8s thấy "exit 0".
5. Không có **hạn chót** cho drain và không có chờ các tác vụ nền thật sự dọn xong.

### 6.2 Mẫu đúng: tín hiệu chỉ *kích hoạt* token; từng phần được *chờ*

```rust
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use std::time::Duration;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let config = load_config()?;
    init_tracing(&config.observability);               // giữ WorkerGuard! (Bài 15c §2.3)

    let pool = create_pool(&config.database).await?;
    // sqlx::migrate!("./migrations").run(&pool).await?;   // ★ xem §9: KHÔNG nên chạy trong mọi replica

    let token = CancellationToken::new();
    let tracker = TaskTracker::new();

    // Tác vụ nền: mỗi cái nhận token và TỰ dọn khi bị hủy
    tracker.spawn(run_kafka_consumer(app_state.clone(), token.clone()));
    tracker.spawn(run_outbox_poller(pool.clone(), token.clone()));
    tracker.close();                                    // không nhận thêm task mới; wait() chờ các task hiện có

    // OS signal → chỉ hủy token
    { let t = token.clone(); tokio::spawn(async move { wait_for_signal().await; t.cancel(); }); }

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    let server = axum::serve(listener, build_router(app_state))
        .with_graceful_shutdown(token.clone().cancelled_owned());      // dừng nhận kết nối mới, XẢ request đang chạy

    // Có HẠN CHÓT cho drain (< terminationGracePeriodSeconds − preStop, xem §8)
    if tokio::time::timeout(Duration::from_secs(25), async { server.await }).await.is_err() {
        tracing::warn!("quá hạn drain — thoát dù còn request");
    }
    // Chờ tác vụ nền dọn xong (cũng có hạn chót)
    let _ = tokio::time::timeout(Duration::from_secs(5), tracker.wait()).await;

    pool.close().await;
    tracing::info!("Shutdown complete");
    Ok(())                                               // guard của tracing drop SAU CÙNG
}

async fn wait_for_signal() {
    let ctrl_c = async { tokio::signal::ctrl_c().await.unwrap() };
    #[cfg(unix)]
    let sigterm = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap().recv().await;
    };
    #[cfg(not(unix))]
    let sigterm = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = sigterm => {} }
}
```

> [!tip] Nếu tác vụ nền gặp lỗi chí mạng (consumer chết) thì sao?
> Đừng để nó âm thầm biến mất: cho nó **hủy token** (`token.cancel()`) và trả mã lỗi để pod khởi động lại — thiết kế có chủ đích, khác với `select!` ngầm.

### 6.3 Số đo thật: SIGTERM khi có request đang chạy [chạy]

Tác vụ nền giả lập cần 1 s dọn dẹp sau khi bị hủy. Client gửi `GET /slow` (handler `sleep`), 0,7 s sau gửi `SIGTERM`.

| Request chạy | Mẫu | Kết quả client | Tiến trình thoát |
|---|---|---|---|
| 3 s | cũ | 200 sau 3,0 s | **5,7 s** (sleep 5 s cố định) |
| 3 s | **mới** | 200 sau 3,0 s | **3,0 s** (ngay khi xả xong) |
| **8 s** | cũ | **mất kết nối, curl exit 52 sau 5,7 s** | 5,7 s |
| **8 s** | **mới** | 200 sau 8,0 s | 8,5 s (chờ thêm 0,5 s: tác vụ nền dọn xong) |

Mẫu mới: thời gian thoát = max(request dài nhất, thời gian dọn nền), bị chặn bởi hạn chót — **không** cố định.

Lưu ý đo được: ở mẫu cũ, kết nối đã nhận vẫn chạy vì mỗi kết nối nằm trong task riêng và runtime chưa thoát — nên request 3 s *tình cờ* sống sót; nó chết khi hàm `main` kết thúc và runtime bị hủy.

### 6.4 Khi nào *bắt đầu* từ chối traffic?

Giữa lúc K8s đánh dấu pod Terminating và lúc load balancer thực sự ngừng gửi traffic có độ trễ (xem §8: `preStop sleep`). Thiết kế thêm: khi nhận tín hiệu, **cho readiness trả 503** (ví dụ `AtomicBool shutting_down`) trước khi đóng listener *(thiết kế, chưa chạy)*.

---

## 7. Health Check & Readiness

```rust
use axum::http::StatusCode;

// Liveness: "Tiến trình còn chạy không?" — đơn giản, KHÔNG gọi DB
async fn liveness() -> StatusCode { StatusCode::OK }

// Readiness: "Có phục vụ traffic được không?" — kiểm dependency, nhưng CÓ HẠN CHÓT
async fn readiness(State(state): State<AppState>) -> impl IntoResponse {
    let db_ok = matches!(
        tokio::time::timeout(Duration::from_millis(300),                      // ★ thêm
            sqlx::query("SELECT 1").fetch_one(&state.pool)).await,
        Ok(Ok(_))
    );
    if db_ok {
        (StatusCode::OK, Json(json!({ "status": "ready", "db": "ok" })))
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "status": "not ready", "db": "error" })))
    }
}

// Routes (không qua auth middleware)
Router::new()
    .route("/health/live", get(liveness))
    .route("/health/ready", get(readiness))
```

### 7.1 Bẫy: readiness treo khi pool cạn [chạy]

Pool `max_connections = 1`, `acquire_timeout = 2 s`, giữ sẵn kết nối duy nhất:

| Cách kiểm | Kết quả |
|---|---|
| bình thường | OK sau 8,7 ms |
| pool cạn, **không** timeout riêng | **lỗi sau 2,0 s** (= `acquire_timeout`; mặc định sqlx là 30 s, Bài 12) |
| pool cạn, `timeout(300ms)` bọc ngoài | lỗi sau **301 ms** |
| **kết nối riêng** + `ping()`, `timeout(300ms)` | OK sau 52 ms (không phụ thuộc pool nghiệp vụ) |

- Probe K8s có `timeoutSeconds` (mặc định 1 s): handler treo 30 s vẫn giữ một kết nối HTTP và một task; luôn bọc `timeout` ngắn hơn `timeoutSeconds`.
- Dùng pool cho readiness phản ánh **đúng** khả năng phục vụ request thật (pool cạn = không nên nhận thêm); dùng kết nối riêng chỉ trả lời "DB còn sống" nhưng tốn thêm kết nối mỗi lần probe. **Chọn có chủ đích.**
- Readiness phụ thuộc DB nghĩa là DB chớp tắt ⇒ **mọi pod cùng unready** và traffic về 0. Liveness **không** nên kiểm DB (restart pod không sửa được DB).

---

## 8. Kubernetes Deployment Manifest

> [!bug] Các lỗi của manifest bản cũ *(phân tích tĩnh; không có cluster/`kubectl` để apply)*
> - Thiếu `spec.selector.matchLabels` và `template.metadata.labels` (bắt buộc với `apps/v1`).
> - `preStop` `exec: /bin/sh` **không chạy** trên image distroless (không có shell) — hook lỗi sẽ làm container bị kill.
> - Không có `terminationGracePeriodSeconds`: mặc định 30 s; thời gian `preStop` **nằm trong** khoảng này (tài liệu K8s: hook và container cùng bị giới hạn bởi grace period).
> - Số `requests/limits` (32Mi/128Mi) **chưa đo** với PDMS thật (sqlx pool, rdkafka, buffer) — đặt theo số đo của chính service.
> - Chưa có `securityContext` / `startupProbe`.

```yaml
# k8s/deployment.yaml   (sửa lại — chưa apply được ở sandbox)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: pdms-service
spec:
  replicas: 3
  selector:
    matchLabels: { app: pdms-service }
  template:
    metadata:
      labels: { app: pdms-service }
    spec:
      terminationGracePeriodSeconds: 40        # ≥ preStop(5) + drain timeout(25) + dọn nền(5) + dư
      securityContext:
        runAsNonRoot: true
      containers:
      - name: pdms-service
        image: registry.example.com/pdms-service:v1.2.0
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          capabilities: { drop: ["ALL"] }

        resources:
          requests: { memory: "64Mi", cpu: "50m" }     # ví dụ — ĐO bằng workload thật
          limits:   { memory: "256Mi", cpu: "500m" }

        env:
        - name: APP__DATABASE__URL
          valueFrom: { secretKeyRef: { name: pdms-secrets, key: database-url } }
        - name: APP__JWT__SECRET
          valueFrom: { secretKeyRef: { name: pdms-secrets, key: jwt-secret } }

        startupProbe:                              # cho phép khởi động chậm mà không bị liveness giết
          httpGet: { path: /health/live, port: 3000 }
          periodSeconds: 2
          failureThreshold: 30
        livenessProbe:
          httpGet: { path: /health/live, port: 3000 }
          periodSeconds: 10
        readinessProbe:
          httpGet: { path: /health/ready, port: 3000 }
          periodSeconds: 5
          timeoutSeconds: 1

        lifecycle:
          preStop:
            sleep: { seconds: 5 }                  # ★ thay cho exec /bin/sh -c "sleep 5"; chạy bởi kubelet, không cần shell
```

- **`preStop.sleep`** *(nguồn: KEP-3960/4818 và blog K8s v1.33)*: alpha v1.29, beta (bật mặc định) v1.30, **stable v1.34**; giá trị 0 được phép từ v1.33. Với cluster cũ hơn 1.30 phải bật feature gate hoặc dùng `exec` với image có `sleep`.
- **Công thức grace period:** `terminationGracePeriodSeconds ≥ preStop + drain timeout + dọn nền`. Mẫu §6.2: 5 + 25 + 5 = 35 → đặt 40.
- Secret qua `secretKeyRef`; **không** đóng gói secret vào image (§10).
- `readOnlyRootFilesystem: true` ⇒ app không được ghi file (log ra **stdout**, Bài 15c §5); nếu cần thư mục tạm, mount `emptyDir`.

---

## 9. Migration khi triển khai

- **Nhúng sẵn trong binary** [chạy]: `sqlx::migrate!("./migrations")` đọc thư mục **lúc biên dịch**. Thí nghiệm: build, đổi tên `migrations` → `migrations.bak`, chạy binary từ cwd `/tmp` ⇒ vẫn `áp dụng 1 migration` thành công. ⇒ Image runtime **không cần** `COPY migrations`. (Đổi file migration phải **build lại**; để cargo nhận biết thay đổi nên có `build.rs` với `cargo:rerun-if-changed=migrations` *(theo tài liệu sqlx; chưa chạy)*.)
- **Nhiều replica cùng chạy migrate lúc khởi động:** Bài 12 đã đo — sqlx dùng advisory lock nên chỉ một bên chạy, các bên khác **chờ**, nhưng pod chờ có thể vượt `startupProbe`. Với PDMS nên chạy migration bằng **Job/initContainer** riêng một lần cho mỗi lần release, rồi mới rollout app (thiết kế; chưa chạy trên cluster).
- Migration và rollout phải **tương thích hai chiều** (expand → deploy → contract) vì trong lúc rolling update, bản cũ và bản mới cùng chạy trên cùng schema.

---

## 10. CI/CD Pipeline (GitHub Actions) — phân tích

```yaml
# .github/workflows/ci.yml   (không chạy được ở sandbox; đã sửa các điểm nêu bên dưới)
name: CI
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env: { POSTGRES_PASSWORD: password }
        ports: ["5432:5432"]                   # ★ thiếu ở bản cũ: không map cổng thì localhost:5432 không tới được
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
    steps:
    - uses: actions/checkout@v4
    - uses: dtolnay/rust-toolchain@stable        # ★ ghim toolchain (hoặc rust-toolchain.toml)
      with: { components: "clippy, rustfmt" }
    - uses: actions/cache@v4
      with:
        path: |
          ~/.cargo/registry
          ~/.cargo/git
          target
        key: ${{ runner.os }}-cargo-${{ hashFiles('**/Cargo.lock') }}
    - name: Run tests
      env:
        DATABASE_URL: postgres://postgres:password@localhost:5432/postgres   # #[sqlx::test] cần quyền tạo DB (Bài 12, 15)
      run: cargo test --all-features --locked
    - run: cargo fmt --check
    - run: cargo clippy --all-targets --locked -- -D warnings

  build:
    needs: test
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
    # ★ Bản cũ có thêm bước "cargo build --release --target …musl" trước `docker build`:
    #   thừa — Dockerfile đã tự build bên trong, nên build hai lần.
    - name: Build Docker image
      run: docker build -t pdms-service:${{ github.sha }} .
    - name: Push to registry
      run: |
        docker tag pdms-service:${{ github.sha }} registry.example.com/pdms-service:${{ github.sha }}
        docker push registry.example.com/pdms-service:${{ github.sha }}     # cần bước `docker login` bằng secret của repo
```

Điểm cần nhớ: (1) `--locked` ở mọi lệnh cargo; (2) `SQLX_OFFLINE=true` + `.sqlx` được commit (kiểm `cargo sqlx prepare --check` trong CI — *chưa chạy*); (3) quét lỗ hổng phụ thuộc (`cargo audit` / `cargo deny`) — *chưa chạy ở bài này*; (4) cache `target` có thể phình to: cân nhắc `Swatinem/rust-cache`.

---

## 11. Số đo thật của app thử vs. bảng cũ

Bảng so sánh Java/Rust bản cũ (artifact 100–300 MB vs 10–30 MB, khởi động 10–60 s vs <100 ms, bộ nhớ, mật độ pod 2–4 vs 16–32…) **đã gỡ** vì không có đo kiểm. Những gì **đã đo** (app Axum nhỏ, gnu target, §2.2):

| Chỉ tiêu | Đo được (app thử) | Giới hạn khi suy luận |
|---|---|---|
| Binary (release, strip + LTO + cgu=1) | 1,19 MiB | PDMS có sqlx/rdkafka/tonic sẽ lớn hơn nhiều — **chưa đo** |
| Khởi động → health 200 | 10–14 ms | không gồm pool DB, migration, kết nối Kafka |
| RSS idle / sau 5.000 request | ≈3,7 MB / ≈4,2 MB | không có pool/buffer thật |
| Liên kết | **động** vào glibc (ldd) | cần `distroless/cc` hoặc musl |

Muốn so Spring Boot với Axum trên PDMS, hãy đo **cùng workload, cùng giới hạn tài nguyên** cho cả hai; bài này **không** có số đó.

---

## 12. Production Checklist

```
Binary & Build:
[ ] cargo build --release --locked (trong CI/Docker)
[ ] strip = true; lto = true, codegen-units = 1 (đã đo: 2,25 → 1,19 MiB trên app thử)
[ ] panic: ĐÃ CHỌN CÓ CHỦ ĐÍCH — unwind (+CatchPanicLayer) hoặc abort (chấp nhận pod chết khi panic)
[ ] Kiểm `ldd`: gnu → distroless/cc; musl tĩnh → distroless/static
[ ] Rust toolchain được ghim (rust-toolchain.toml / tag image)

Container:
[ ] Multi-stage Dockerfile; lớp cache dependency THỰC SỰ build được (thứ tự cài target/tool trước)
[ ] SQLX_OFFLINE=true + .sqlx trong repo
[ ] Non-root (:nonroot), readOnlyRootFilesystem
[ ] Không có shell trong image production → preStop dùng `sleep:` chứ không `exec`
[ ] Không có secrets trong layer (kiểm `docker history`) — chưa chạy

Config:
[ ] Mọi secret qua env/Secret của orchestrator; không hardcode (Bài 15: SecretString không lộ qua Debug)
[ ] Config validate lúc khởi động (fail fast)
[ ] Biết rõ config nạp lúc khởi động, không hot reload

Observability:
[ ] JSON log ra stdout, non_blocking + giữ WorkerGuard (Bài 15c)
[ ] Request ID/trace_id (Bài 34); /health/live (không DB) và /health/ready (có timeout)
[ ] Metrics endpoint (tùy chọn: Prometheus)

Reliability:
[ ] Graceful shutdown: token + serve được CHỜ + hạn chót + TaskTracker (§6.2)
[ ] terminationGracePeriodSeconds ≥ preStop + drain + dọn nền
[ ] Migration chạy bằng Job/initContainer; tương thích hai chiều
[ ] Timeout trên mọi cuộc gọi ngoài (Bài 13); pool có acquire_timeout hợp lý (Bài 12)

Security:
[ ] Kế hoạch xoay JWT secret; TLS ở ingress/ALB
[ ] Rate limiting; validate input
[ ] cargo audit / cargo deny trong CI
```

---

## 13. Java ↔ Rust (khái niệm, không phải con số)

| Java/Spring | Rust |
|---|---|
| JAR + JRE | binary tự chứa (động glibc hoặc tĩnh musl) |
| Actuator `/actuator/health/{liveness,readiness}` | tự viết `/health/live`, `/health/ready` |
| `server.shutdown=graceful` + `spring.lifecycle.timeout-per-shutdown-phase` | `with_graceful_shutdown` + `timeout` + `CancellationToken`/`TaskTracker` |
| Flyway/Liquibase khi khởi động | `sqlx::migrate!` (nhúng) — nên tách thành Job |
| `-Xmx` | `resources.limits.memory` (không có heap chỉnh tay) |
| Uncaught exception ở thread request → 500, thread tiếp tục | panic ở task → mặc định chỉ hủy task/kết nối; `panic=abort` → chết cả process |
| Jib / buildpacks | multi-stage Dockerfile, distroless |

---

## 14. Bài tập

### Mức 1 — Nhớ
1. `strip = true` làm gì? Nêu 2 tùy chọn khác trong `[profile.release]` ảnh hưởng kích thước.
2. `ldd` cho biết gì? Binary gnu mặc định có chạy được trên `distroless/static` không?
3. `terminationGracePeriodSeconds` mặc định bao nhiêu và `preStop` có nằm trong khoảng đó không?
4. Vì sao liveness không nên kiểm DB?

### Mức 2 — Hiểu
5. Vì sao `panic = "abort"` có thể biến một lỗi ở một handler thành sự cố của cả pod? Nêu một trường hợp chấp nhận được.
6. Mẫu `select!`+`sleep(5)` sai ở những điểm nào? Mô tả kết quả cho request 8 s.
7. Vì sao readiness có thể treo bằng `acquire_timeout`, và cách bọc timeout?
8. Vì sao `COPY migrations` ở stage runtime là thừa nhưng ở stage build thì cần?

### Mức 3 — Áp dụng (PDMS)
9. Với app Axum của bạn, build 4 profile (mặc định → +strip → +LTO/cgu1 → +`z`) và lập bảng kích thước/khởi động/RSS như §2.2; chỉ rõ cái nào đáng bật cho PDMS.
10. Viết lại graceful shutdown theo §6.2; kiểm bằng script: gửi `/slow` 8 s, `kill -TERM` sau 0,7 s, xác nhận client nhận 200 và tiến trình thoát trước hạn chót. Thêm nhánh nền "consumer" cần 1 s dọn.
11. Viết readiness có timeout 300 ms; mô phỏng pool cạn bằng `max_connections = 1` + giữ một kết nối; đo thời gian lỗi trước/sau khi thêm timeout.
12. Viết Dockerfile (Option C) cho service có rdkafka; chạy `docker build` ở máy bạn, ghi lại kích thước image và `ldd` của binary; đối chiếu với base `distroless/cc`.
13. (Thử thách) Thêm `CatchPanicLayer` (tower-http) và kiểm: panic trong handler trả 500, process sống, `/health/live` vẫn 200.

<details>
<summary>💡 Gợi ý</summary>

- (2) binary gnu cần `libc.so.6`/`libm.so.6`/`libgcc_s.so.1` ⇒ không chạy trên `static` (không libc); dùng `cc` hoặc musl.
- (5) abort ⇒ SIGABRT ⇒ mất mọi request đang chạy; chấp nhận được khi muốn fail-fast + orchestrator tự restart + request idempotent/ngắn.
- (6) select! hủy các future còn lại, drain là `sleep` cố định, request dài hơn 5 s bị cắt, nhánh nền thoát sớm làm sập server.
- (8) `migrate!` đọc thư mục lúc biên dịch và nhúng nội dung vào binary.
- (10) `curl --max-time`, `kill -TERM $pid`, `wait $pid; echo $?`; token + `timeout` + `TaskTracker`.
- (13) `tower_http::catch_panic::CatchPanicLayer::new()` thêm bằng `.layer(...)`; **không** dùng cùng `panic = "abort"`.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi biết binary của mình liên kết động hay tĩnh và chọn image tương ứng.
- [ ] Tôi đã quyết định có chủ đích về `panic = "abort"` và hậu quả của nó.
- [ ] Shutdown của tôi xả được request dài nhất và bị chặn bởi hạn chót khớp với `terminationGracePeriodSeconds`.
- [ ] Readiness có timeout ngắn hơn `timeoutSeconds`; liveness không đụng DB.
- [ ] Docker build không cần DB (`SQLX_OFFLINE`) và lớp cache dependency thật sự được dùng.
- [ ] Mọi con số kích thước/RSS/khởi động trong tài liệu của team đều từ đo thật trên service thật.

---

## Nguồn
- Kubernetes KEP-3960 (Pod lifecycle sleep action; alpha 1.29, beta 1.30, stable 1.34): https://www.kubernetes.dev/resources/keps/3960/
- Kubernetes KEP-4818 (zero value cho Sleep; stable 1.34): https://www.kubernetes.dev/resources/keps/4818/
- Kubernetes v1.33 blog "Updates to Container Lifecycle": https://kubernetes.io/blog/2025/05/14/Kubernetes-v1-33-updates-to-container-lifecycle/
- Distroless (image `static`, `cc`, tag `nonroot`/`debug`): https://github.com/GoogleContainerTools/distroless/blob/main/README.md

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15: Config & Tracing]]
- [[Rust-Zero-To-Hero/Bai-15c-Logging-Ecosystem-Request-Logging|Bài 15c: non_blocking, guard, log ra stdout]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx offline, pool, migration]]
- [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka|Bài 14: rdkafka cần cmake/C++, outbox, shutdown]]
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: CancellationToken, select!]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60: Edition 2024]]
- [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61: Rust 1.98 → 1.100]]
- [[MOC-PDMS]] — production deployment context
