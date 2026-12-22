---
type: moc
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Go Zero-to-Hero — Curriculum Full

> Technology Update 2026: [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Framework Radar]] → [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update|Gin]] → [[Go-Zero-To-Hero/Bai-28-Fiber-v3-Migration|Fiber]] → [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration|Echo]] → [[Go-Zero-To-Hero/Bai-30-Chi-5.3-Production-Router|Chi]] → [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026|Data & Messaging]]

> Series hoàn chỉnh dành cho Java/Spring Boot developer muốn master Go trong môi trường production.

---

## Tổng quan

| Metric | Giá trị |
|---|---|
| Tổng số bài | 22 bài |
| Phases | 4 phases |
| Thời lượng ước tính | ~11 tuần (2 bài/tuần) |
| Level | Intermediate → Advanced |
| Target | Java/Spring Boot developer → Go production |

---

## Phase 1 — Foundation (Bài 1–5)

> **Goal:** Hiểu tư duy Go, type system, concurrency primitives

| Bài | Tên | Thời lượng | Status |
|---|---|---|---|
| [[Bai-1-Go-Mindset\|Bài 1]] | Go Mindset & Setup | 3h | ✅ Done |
| [[Bai-2-Syntax-Types-Structs\|Bài 2]] | Syntax, Types & Structs | 4h | ✅ Done |
| [[Bai-3-Goroutines-Channels\|Bài 3]] | Goroutines & Channels | 5h | ✅ Done |
| [[Bai-4-Error-Defer-Panic\|Bài 4]] | Error Handling, defer & panic | 3h | ✅ Done |
| [[Bai-5-Modules-Tooling\|Bài 5]] | Packages, Modules & Tooling | 2h | ✅ Done |

**Phase 1 Total:** ~17h

---

## Phase 2 — Intermediate (Bài 6–10)

> **Goal:** Interface system, context, testing, HTTP & database

| Bài | Tên | Thời lượng | Status |
|---|---|---|---|
| [[Bai-6-Interfaces-Generics\|Bài 6]] | Interfaces Deep Dive & Generics | 4h | ✅ Done |
| [[Bai-7-Context-Cancellation\|Bài 7]] | Context Package & Cancellation | 3h | ✅ Done |
| [[Bai-8-Testing-Benchmarking\|Bài 8]] | Testing, Table-driven & Benchmark | 4h | ✅ Done |
| [[Bai-9-Net-Http-Deep\|Bài 9]] | net/http Deep Dive | 3h | ✅ Done |
| [[Bai-10-GORM-PostgreSQL\|Bài 10]] | GORM & PostgreSQL | 4h | ✅ Done |

**Phase 2 Total:** ~18h

---

## Phase 3 — Frameworks (Bài 11–16)

> **Goal:** Gin, Fiber, Echo, Chi — pick the right framework

| Bài | Tên | Thời lượng | Status |
|---|---|---|---|
| [[Bai-11-Gin-Core\|Bài 11]] | Gin Core — Routing, Binding, Middleware | 4h | ✅ Done |
| [[Bai-12-Gin-Advanced\|Bài 12]] | Gin Advanced — JWT, CORS, Rate Limit, WS | 4h | ✅ Done |
| [[Bai-13-Fiber\|Bài 13]] | Fiber — Zero-allocation, Prefork | 3h | ✅ Done |
| [[Bai-14-Echo\|Bài 14]] | Echo — Standard Context, Auto-TLS | 3h | ✅ Done |
| [[Bai-15-Chi-Clean-Architecture\|Bài 15]] | Chi + Clean Architecture | 5h | ✅ Done |
| [[Bai-16-Framework-Comparison\|Bài 16]] | Framework So Sánh & Decision Matrix | 2h | ✅ Done |

**Phase 3 Total:** ~21h

---

## Phase 4 — Production (Bài 17–22)

> **Goal:** Kafka, gRPC, Observability, Redis, Docker, Microservices Patterns

| Bài | Tên | Thời lượng | Status |
|---|---|---|---|
| [[Bai-17-Kafka-Sarama\|Bài 17]] | Kafka với Sarama — Producer, Consumer Group, DLQ | 5h | ✅ Done |
| [[Bai-18-gRPC\|Bài 18]] | gRPC — Protobuf, Streaming, Interceptors | 5h | ✅ Done |
| [[Bai-19-Config-Log-Trace\|Bài 19]] | Config (Viper), Logging (Zap), Tracing (OTEL) | 4h | ✅ Done |
| [[Bai-20-Redis-Caching\|Bài 20]] | Redis — Cache-aside, Distributed Lock, Pub/Sub | 3h | ✅ Done |
| [[Bai-21-Docker-Deploy\|Bài 21]] | Docker Multi-stage, CI/CD, Kubernetes | 5h | ✅ Done |
| [[Bai-22-Microservices-Patterns\|Bài 22]] | Saga, Outbox, Circuit Breaker, Service Discovery | 5h | ✅ Done |

**Phase 4 Total:** ~27h

---

## Tổng thời lượng: ~83 giờ học

---

## Framework Decision Cheatsheet

```
Gin   → General REST API, biggest community (★75K)
Fiber → Max throughput, Linux prefork
Echo  → Auto-TLS, standard context
Chi   → Clean Architecture, net/http compatible
```

---

## Stack Reference cho PDMS Project

```
HTTP Framework:  Gin (★75K, Keycloak OAuth compat)
ORM:            GORM + PostgreSQL
Messaging:      Kafka (Sarama)
Cache:          Redis (go-redis)
Config:         Viper
Logging:        Zap (structured JSON)
Tracing:        OpenTelemetry → Jaeger
Metrics:        Prometheus + Grafana
Auth:           JWT (golang-jwt) + Keycloak
gRPC:           protoc-gen-go + google.golang.org/grpc
Testing:        testify + gomock + testcontainers
Linter:         golangci-lint
Deploy:         Docker multi-stage → distroless → K8s
```

---

## Học Path Gợi ý

```
Tuần 1:  Bài 1, 2
Tuần 2:  Bài 3, 4
Tuần 3:  Bài 5, 6
Tuần 4:  Bài 7, 8
Tuần 5:  Bài 9, 10
Tuần 6:  Bài 11, 12
Tuần 7:  Bài 13, 14
Tuần 8:  Bài 15, 16
Tuần 9:  Bài 17, 18
Tuần 10: Bài 19, 20
Tuần 11: Bài 21, 22
```

---

## Related Series trong Vault

- [[Rust-Zero-To-Hero/|Rust Zero-to-Hero]] — Systems programming
- [[JVM-Frameworks-2026/|JVM Frameworks 2026]] — Quarkus, Micronaut, Vert.x
- [[Microservices-Patterns/|Microservices Patterns]] — Architecture deep dive
- [[concepts/|Concepts]] — Foundational CS concepts

---
*Tags: #go #zero-to-hero #curriculum #roadmap*


---

## Cập nhật depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc bên trên giữ nguyên (ghi 05/2026, "22 bài"). Phần này sửa số liệu lỗi thời và thêm các bài 23–44. Bản đồ phân nhóm xem [[Go-Zero-To-Hero/Lộ-trình-Tổng-quan|Lộ trình tổng quan]]; báo cáo kiểm chứng xem [[_moc/GO-SERIES-AUDIT-2026-12]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính | Nhãn |
|---|-----|--------------|------------|------|
| 1 | "Tổng số bài: 22" và "~83 giờ học" | Số liệu | Series có **44 bài**. Số giờ 3h/4h/5h trong bảng là **ước lượng của tác giả, không đo**; thời lượng thực với người mới thường lớn hơn nếu làm hết Lab. Con số 83 giờ không còn đúng cho 44 bài. | `[mô hình]` |
| 2 | Cột "Status ✅ Done" | Trạng thái | Nghĩa là "đã viết", **không** có nghĩa đã kiểm chứng hết. Từ 22/12/2026 mỗi bài có khối depth-pass ghi rõ phần đã chạy `[chạy]`/`[đo]`/đối chiếu nguồn `[nguồn]`/chưa chạy `[chưa chạy]`. | — |
| 3 | "Gin ★75K", "Chi, Echo…" | Số sao | Gin **89,8k**, Fiber **40,4k**, Chi **23,3k** (đọc 12/2026); Echo chưa đọc lại. | `[nguồn]` |
| 4 | "Echo — Standard Context, Auto-TLS" | Mô tả | Echo v5 dùng `*echo.Context`; auto-TLS không độc quyền của Echo (Bài 16 hàng 12). | `[nguồn]` |
| 5 | Stack PDMS: "Gin (★75K, Keycloak OAuth compat)" | Khẳng định | "Keycloak compat" chưa được kiểm trong series; điểm cần làm là **xác thực JWT đúng cách** (khoá, `alg`, `exp`, phân biệt access/refresh) — Bài 12 phụ lục. Gin v1.12.0 (28/02/2026). | `[nguồn]` |
| 6 | Stack: "Logging: Zap" | Công cụ | Có thể dùng `log/slog` stdlib; hai lựa chọn đều ổn — chú ý mặc định Zap (sampling, encoder thời gian/Duration) và slog (không tự che mật khẩu) ở Bài 19. | `[chạy]` / `[nguồn]` |
| 7 | Stack: "Testing: testify + gomock + testcontainers" | Công cụ | Chưa kiểm trạng thái hiện tại của `gomock` và `testcontainers-go` trong đợt này; môi trường dựng bài **không có Docker daemon** nên không chạy được testcontainers. | `[chưa chạy]` |
| 8 | Stack: "Messaging: Kafka (Sarama)" | Công cụ | Sarama v1.62.0 (20/11/2026); franz-go là lựa chọn thuần Go khác (Bài 17). Chọn theo EOS, hiệu năng đo thật, và độ chín mùi vận hành. | `[nguồn]` |
| 9 | Mục "Học Path Gợi ý" 11 tuần | Lịch | Chỉ phủ Bài 1–22. | — |

### Phase 5–7 (Bài 23–44) — bổ sung

| Phase | Bài | Chủ đề |
|---|---|---|
| **5 — Ngôn ngữ chuyên sâu** | [[Go-Zero-To-Hero/Bai-23-Pointers-Deep-Dive\|23]], [[Go-Zero-To-Hero/Bai-34-Constants-Control-Flow-Arrays\|34]], [[Go-Zero-To-Hero/Bai-35-Functions-Deep-Dive\|35]], [[Go-Zero-To-Hero/Bai-37-Strings-Runes-Enum-Iterators\|37]] | Con trỏ, hằng/điều khiển/mảng, hàm, chuỗi/rune/enum/iterator |
| **5 — Runtime & concurrency** | [[Go-Zero-To-Hero/Bai-36-Scheduler-GMP-Internals\|36]], [[Go-Zero-To-Hero/Bai-41-Timers-Tickers-Atomic-Stateful-Goroutines\|41]] | Bộ lập lịch G-M-P, timer/atomic/stateful goroutine |
| **6 — Stdlib thực dụng** | [[Go-Zero-To-Hero/Bai-38-Strings-Fmt-Templates-Regex\|38]], [[Go-Zero-To-Hero/Bai-39-JSON-XML-Time-Epoch\|39]], [[Go-Zero-To-Hero/Bai-40-Random-Strconv-URL-Hashes-Base64\|40]], [[Go-Zero-To-Hero/Bai-42-File-IO-Paths-Embed\|42]], [[Go-Zero-To-Hero/Bai-43-CLI-Flags-Subcommands-EnvVars\|43]], [[Go-Zero-To-Hero/Bai-44-TCP-HTTPClient-Exec-Signals\|44]] | fmt/template/regex, JSON/XML/time, rand/strconv/hash, file I/O, CLI, TCP/HTTP client/exec/signal |
| **6 — Cấu trúc & thiết kế** | [[Go-Zero-To-Hero/Bai-32-Data-Structures-Algorithms\|32]], [[Go-Zero-To-Hero/Bai-33-Dependency-Injection-Go\|33]] | Cấu trúc dữ liệu/giải thuật, DI |
| **7 — Cập nhật công nghệ** | [[Go-Zero-To-Hero/Bai-24-Go-1.26-1.27-Changelog-Deep-Dive\|24]], [[Go-Zero-To-Hero/Bai-25-Go-1.26-Technology-Update\|25]], [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026\|26]], [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update\|27]], [[Go-Zero-To-Hero/Bai-28-Fiber-v3-Migration\|28]], [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration\|29]], [[Go-Zero-To-Hero/Bai-30-Chi-5.3-Production-Router\|30]], [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026\|31]] | Go 1.26/1.27, radar, migration framework, client data/messaging |

> [!tip] Lịch học gợi ý (ước lượng, 2 bài/tuần)
> Tuần 1–3: 1, 2, 34, 35, 23, 4. Tuần 4–6: 6, 37, 5, 8, 3, 7. Tuần 7–9: 41, 36, 38, 39, 40, 42. Tuần 10–12: 43, 44, 9, 32, 33, 10. Tuần 13–16: 11, 12, 13–16. Tuần 17–19: 19, 20, 17, 18, 21, 22. Tuần 20–22: 24–31 khi nâng phiên bản. Đây là đề xuất, **không đo thời gian thực**.

### Điểm kiểm chứng nổi bật theo phase (chi tiết trong báo cáo audit)
- **Nền tảng:** tất cả ví dụ chạy trên **Go 1.24.7**; tính năng Go 1.26/1.27 không chạy được ở môi trường dựng bài (chỉ đối chiếu release notes).
- **Framework:** không tải được module bên thứ ba (proxy bị chặn) — kiểm chứng dựa vào tài liệu và mô hình stdlib, đã ghi rõ từng bài.
- **Production:** không có Docker daemon, nên Dockerfile chưa build được ở đây.
