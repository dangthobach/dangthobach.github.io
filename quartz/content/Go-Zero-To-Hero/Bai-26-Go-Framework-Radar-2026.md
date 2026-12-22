---
type: moc
domain: languages/go
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [go, frameworks, technology-update, roadmap, production, moc]
source_checked: 2026-07-24
---

# Bài 26 — Go Framework Radar 2026

## Mục tiêu

Học theo chuỗi **runtime → HTTP abstraction → data/integration → production**, không học framework như các API rời rạc.

```mermaid
flowchart LR
    G["Go 1.26 runtime<br/>scheduler · GC · netpoller"] --> N["net/http"]
    N --> W["Gin · Fiber · Echo · Chi"]
    W --> D["GORM · Redis"]
    W --> I["gRPC · Kafka"]
    D --> P["Production<br/>timeout · security · observability"]
    I --> P
```

## Phiên bản cần theo dõi

| Công nghệ | Dòng phiên bản | Loại thay đổi | Bài học |
|---|---:|---|---|
| Gin | 1.12 | Minor đáng chú ý | [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update]] |
| Fiber | 3.4 | Major/breaking | [[Go-Zero-To-Hero/Bai-28-Fiber-v3-Migration]] |
| Echo | 5.3 | Major/breaking | [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration]] |
| Chi | 5.3 | Compatible evolution | [[Go-Zero-To-Hero/Bai-30-Chi-5.3-Production-Router]] |
| GORM, Sarama, gRPC-Go, go-redis | Current stable | Integration | [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026]] |

## Cách học hiệu quả

Mỗi bài đi qua năm bước:

1. Vẽ request lifecycle.
2. Xác định ownership của request, response và connection.
3. Thực hiện một migration nhỏ.
4. Test timeout, cancellation và shutdown.
5. Đo allocation, latency và goroutine.

## Decision rule

- Chọn **Chi/net-http** nếu cần idiomatic Go và interoperability cao.
- Chọn **Gin** nếu cần ecosystem lớn và delivery nhanh.
- Chọn **Echo** nếu thích framework cân bằng, centralized error handling.
- Chọn **Fiber** khi benchmark chứng minh fasthttp có lợi và đội hiểu rõ lifetime khác `net/http`.

> [!warning] Gap cần tránh
> Không chọn framework chỉ theo benchmark “hello world”. Với production, correctness của timeout, proxy headers, cancellation, streaming và middleware quan trọng hơn vài phần trăm throughput.

## Capstone

Xây cùng một API `POST /documents` bằng hai stack:

- Chi + `net/http`
- Một framework được chọn

So sánh: p99, allocations/op, graceful shutdown, trace propagation, behavior khi PostgreSQL/Redis chậm.

## Nguồn chính thức

- [Gin releases](https://github.com/gin-gonic/gin/releases)
- [Fiber releases](https://github.com/gofiber/fiber/releases)
- [Echo releases](https://github.com/labstack/echo/releases)
- [Chi releases](https://github.com/go-chi/chi/releases)



---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc (kiểm tra 24/07/2026) giữ nguyên bên trên. `[nguồn]` = pkg.go.dev và GitHub đã đọc trong các phụ lục Bài 11–16 (ngày lưu bản sao ghi ở từng bài). Không chạy được framework nào (không tải được module). Chi tiết từng framework: [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update|Bài 27]], [[Go-Zero-To-Hero/Bai-28-Fiber-v3-Migration|28]], [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration|29]], [[Go-Zero-To-Hero/Bai-30-Chi-5.3-Production-Router|30]], [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026|31]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | Bảng "Phiên bản cần theo dõi" | Gin 1.12, Fiber 3.4, Echo 5.3, Chi 5.3 | Số trên pkg.go.dev (đọc 10–22/12/2026): **Gin v1.12.0** (28/02/2026); **Fiber v3.7.0** (09/11/2026, trang cảnh báo còn bản mới hơn, README cần **Go 1.26+**); **Echo v5.5.0** (12/12/2026); **Chi v5.5.0** (14/10/2026). Ba hàng Fiber/Echo/Chi trong bảng **đã cũ** (lệch vài minor). Hãy coi cột "dòng phiên bản" là điểm bắt đầu, kiểm lại `go list -m -versions` khi bắt tay làm. | `[nguồn]` |
| 2 | "Echo 5.3 — Major/breaking" | Loại thay đổi | Đúng là major: handler chuyển sang **`*echo.Context`** (con trỏ) ở v5. Echo v4 chỉ còn **sửa lỗi đến 31/12/2026** và **vá bảo mật đến 31/12/2027**. Mã Bài 14 (v4) không biên dịch trên v5. | `[nguồn]` |
| 3 | "Chi 5.3 — Compatible evolution" | Loại thay đổi | Với v5.5.0: `middleware.RealIP` đã **Deprecated** ("vulnerable to IP spoofing"), thay bằng `ClientIPFrom*` — là thay đổi **hành vi cần đọc** dù API vẫn tương thích (Bài 15 hàng 1). | `[nguồn]` |
| 4 | "Fiber 3.4 — Major/breaking" | Loại thay đổi | Đúng là major (`fiber.Ctx` là kiểu riêng ở v3; handler `func(c fiber.Ctx) error`). Giá trị lấy từ Ctx **"không bất biến và sẽ được tái sử dụng"** — vòng đời khác `net/http` (Bài 13 hàng 2), khớp lời cảnh báo cuối mục "Decision rule". | `[nguồn]` |
| 5 | Decision rule "Chọn Fiber khi benchmark chứng minh…" | Nguyên tắc | **Đồng ý và củng cố**: các số TechEmpower trong Bài 13/16 **không kiểm được**; đo overhead định tuyến stdlib chỉ ~0,2–1,2 µs (Bài 16 hàng 2). Capstone (Chi + một framework) là cách **đúng** để tự có số liệu. | `[đo]` `[nguồn]` |
| 6 | Sơ đồ "runtime → net/http → framework" | Mô hình | Ghi chú: Fiber dựa trên **fasthttp**, không qua `net/http` (Bài 13) — sơ đồ chỉ đúng cho Gin/Echo/Chi. | `[nguồn]` |
| 7 | "Gap cần tránh" | Cảnh báo | Danh sách cần kiểm tra cụ thể theo framework (nguồn: các phụ lục 11–16): **Gin** tin mọi proxy mặc định ("NOT safe"); **Echo v4** tin `X-Forwarded-For` (v5 từ 5.1.0 không); **Chi** `RealIP` deprecated; **Fiber** giá trị Ctx tái sử dụng; **`http.Server`/Gin `r.Run`** không có timeout/graceful shutdown mặc định. | `[nguồn]` |
| 8 | Capstone | `POST /documents` | Thêm yêu cầu đã phát hiện ở các bài trước: giữ `ctx` xuống DB (`Timeout` của chi **không** tự huỷ truy vấn), shutdown có `RegisterOnShutdown` nếu có WebSocket (Bài 12), `Content-Type` rõ ràng, giới hạn thân request (HTTP 413) và test `X-Forwarded-For` giả. Bài 26 gốc **chưa nhắc** "đo trước/sau" bằng `GODEBUG=gctrace=1` (Bài 25 hàng 3). | `[nguồn]` `[mô hình]` |

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Tin bảng phiên bản cũ | nâng nhầm | kiểm `go list -m -versions` |
| Chọn theo "hello world" | quyết định sai | capstone có DB chậm |
| Bỏ qua mặc định IP/proxy | né rate limit | cấu hình theo framework |

### Lab & tự kiểm tra
1. Với mỗi framework bạn định dùng: ghi (phiên bản, Go tối thiểu, mặc định IP/proxy, timeout/shutdown) vào một bảng — mọi ô phải có nguồn.
2. [ ] Vì sao Fiber khác `net/http` về vòng đời? [ ] Echo v4 hết hỗ trợ khi nào? [ ] Vì sao `chi.RealIP` bị deprecated?
