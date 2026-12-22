---
type: course
domain: languages/go
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [go, go-1-26, technology-update, gc, tooling, security, gin]
source_checked: 2026-07-24
---

# Go 1.26 — Technology Update

## Mental model

Go 1.26 không thay đổi triết lý ngôn ngữ. Giá trị lớn nằm ở runtime, toolchain và standard library:

```mermaid
flowchart LR
    C["Code hiện tại"] --> F["go fix modernizers"]
    F --> B["Build với Go 1.26"]
    B --> G["Green Tea GC mặc định"]
    G --> P["Giảm GC overhead"]
    B --> L["Standard library mới"]
```

Stable mới nhất tại thời điểm kiểm tra là Go **1.26.5** (07/07/2026). Minor release có security fixes, vì vậy production không nên dừng ở 1.26.0.

## 1. Green Tea GC bật mặc định

Green Tea GC tối ưu marking/scanning của nhiều object nhỏ bằng locality và khả năng scale trên nhiều CPU tốt hơn. Go team kỳ vọng workload dùng GC nặng có thể giảm khoảng 10–40% GC overhead, nhưng đây không phải cam kết latency cho mọi service.

Ý nghĩa thực tế:

- API tạo nhiều object ngắn hạn có thể hưởng lợi.
- Không bỏ qua profiling; allocation rate vẫn quan trọng.
- So sánh `GODEBUG=gctrace=1`, heap profile và p99 trước/sau nâng cấp.
- Có thể tạm opt-out bằng `GOEXPERIMENT=nogreenteagc` khi build, nhưng lựa chọn này dự kiến bị bỏ ở Go 1.27.

## 2. `go fix` trở thành modernizer

`go fix` mới dùng cùng analysis framework với `go vet`, có thể đề xuất và áp dụng idiom/API hiện đại mà không chủ ý đổi behavior.

Quy trình an toàn:

```text
test baseline → go fix ./... → review diff → gofmt → go vet → test → benchmark
```

Không chạy rồi commit mù: modernizer giảm thao tác cơ học, không thay code review.

## 3. `new(expression)` đơn giản hóa optional pointer

Trước đây code thường cần biến tạm:

```go
age := yearsSince(born)
p := Person{Age: &age}
```

Go 1.26 cho phép:

```go
p := Person{Age: new(yearsSince(born))}
```

Điều này đặc biệt hữu ích với JSON/Protobuf khi pointer biểu diễn “có giá trị” khác với zero value.

## 4. Security và system programming

- `crypto/hpke` thêm HPKE theo RFC 9180, bao gồm hybrid KEM hậu lượng tử.
- `simd/archsimd` còn experimental; không dùng như stable production API.
- `runtime/secret` còn experimental, hướng tới xóa an toàn temporary chứa secret.
- WebAssembly quản lý heap theo chunk nhỏ hơn, giảm memory cho app có heap nhỏ.

## 5. Framework radar

Gin đã tiến tới dòng 1.12 và yêu cầu Go mới hơn; release notes nhấn mạnh dependency/security updates, HTTP handling và tránh panic ở một số response path. Khi nâng Gin:

1. Chốt Go toolchain trước.
2. Kiểm tra trusted proxy và forwarded headers.
3. Test upload limit/HTTP 413.
4. Test streaming, flush và hijack nếu dùng WebSocket/SSE.
5. Chạy race detector cho middleware dùng shared state.

## Article nên bổ sung tiếp

- `Bai-26-Green-Tea-GC-Internals-and-Benchmark.md`
- `Bai-27-Go-Fix-Modernizers-Migration-Workflow.md`
- `Bai-28-HPKE-and-Post-Quantum-Go-Services.md`
- `Bai-29-Gin-1.12-Production-Migration.md`
- `Bai-30-Go-1.26-HTTP-Performance-Lab.md`
- `Bai-31-Go-SIMD-and-Data-Oriented-Design.md`

## Liên kết trong Vault

- [[Go-Zero-To-Hero/Performance-Pitfalls-Go|Performance Pitfalls Go]]
- [[Go-Zero-To-Hero/Bai-8-Testing-Benchmarking|Testing và Benchmarking]]
- [[Go-Zero-To-Hero/Bai-11-Gin-Core|Gin Core]]
- [[concepts/memory-hierarchy-cpu-cache|Memory hierarchy và CPU cache]]

## Nguồn chính thức

- [Go 1.26 release notes](https://go.dev/doc/go1.26)
- [Go release history](https://go.dev/doc/devel/release)
- [Gin releases](https://github.com/gin-gonic/gin/releases)



---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc (kiểm tra 24/07/2026) giữ nguyên bên trên. `[nguồn]` = go.dev/doc/go1.26 và go.dev/doc/go1.27 (đã đọc 21–22/12/2026). `[chạy]` = chạy trên **Go 1.24.7** cục bộ (không có toolchain ≥ 1.26 ⇒ **không chạy được** Green Tea, `go fix` modernizers, `new(expr)`; chỉ chứng minh được cái chưa tồn tại ở 1.24). Bản chi tiết các điểm 1.26/1.27: [[Go-Zero-To-Hero/Bai-24-Go-1.26-1.27-Changelog-Deep-Dive|Bài 24]] (phụ lục).

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | "Stable mới nhất là Go 1.26.5 (07/07/2026)" | Phiên bản | **Lỗi thời.** Đến 22/12/2026: Go 1.27 đã phát hành (19/08/2026, vá mới nhất go1.27.5) và Go 1.26 đã lên go1.26.12. "Stable mới nhất" hiện là **1.27.x**; 1.26.x vẫn được hỗ trợ (hai bản lớn mới nhất). Ý chính "production không nên dừng ở 1.26.0" vẫn đúng. | `[nguồn]` |
| 2 | §1 Green Tea | "10–40%… không phải cam kết" | Khớp notes 1.26: đó là kỳ vọng "for real-world programs that heavily use the GC", thêm ~10% trên Intel Ice Lake/AMD Zen 4+ amd64. `GOEXPERIMENT=nogreenteagc`: notes 1.26 nói "expected to be removed in Go 1.27"; notes 1.27 **không nhắc** — chưa xác nhận đã bị xoá. Mô tả "locality và scale nhiều CPU" là diễn giải của bài, **không có trong notes đã đọc**. | `[nguồn]` `[chưa chạy]` |
| 3 | §1 "So sánh `GODEBUG=gctrace=1`" | Công cụ | Đã chạy mẫu (3 triệu cấp phát `*obj`, Go 1.24.7, 2 P). Dòng đầu: `gc 1 @0.011s 5%: 0.086+1.4+0.066 ms clock, 0.17+0.53/0.76/0+0.13 ms cpu, 3->3->1 MB, 4 MB goal, 0 MB stacks, 0 MB globals, 2 P`. Cách đọc, theo `runtime/extern.go` (GOROOT): `gc #` số lần; `@#s` thời gian từ khi chạy; `#%` **phần trăm thời gian dành cho GC từ lúc chương trình bắt đầu**; ba số `a+b+c ms clock` = **STW sweep termination + mark/scan đồng thời + STW mark termination**; `x->y->z MB` = heap **lúc bắt đầu GC, lúc kết thúc, phần còn sống (live)**; `# MB goal` = heap mục tiêu; `# P` số bộ xử lý. Định dạng "**subject to change**" (docs) ⇒ đừng parse bằng regex trong production. Đó là cách lấy số **trước/sau** thay vì tin "10–40%". | `[chạy]` `[nguồn]` |
| 4 | §2 `go fix` "không chủ ý đổi behavior" | Mô tả | Notes 1.26 chỉ nêu: `go fix` được **viết lại** thành nơi chứa **"modernizers"** và bộ inliner mức nguồn (`//go:fix inline`). Cam kết "không đổi hành vi" **không nằm trong đoạn đã đọc** ⇒ coi quy trình (test → fix → review diff) là bắt buộc thật sự. Trên Go 1.24.7, `go fix` là bản **cũ** (chưa thử modernizer). | `[nguồn]` `[chưa chạy]` |
| 5 | §3 `new(yearsSince(born))` | Ví dụ | Khớp ví dụ của notes (`Age: new(yearsSince(born))`). Đã chạy trên 1.24.7: `new(42)` ⇒ lỗi biên dịch **`42 is not a type`** (xem Bài 24 hàng 4). Cần `go 1.26` trong `go.mod`; CI dùng Go cũ sẽ vỡ. Trước 1.26 vẫn cần biến tạm hoặc hàm trợ giúp generic `func ptr[T any](v T) *T`. | `[nguồn]` `[chạy]` |
| 6 | §4 `crypto/hpke` "gồm hybrid KEM hậu lượng tử" | Mô tả | Notes 1.26: "New `crypto/hpke` package"; hybrid PQ **TLS** `SecP256r1MLKEM768`, `SecP384r1MLKEM1024` bật mặc định. Việc **HPKE hỗ trợ KEM hậu lượng tử** (RFC 9180 chỉ định các KEM cổ điển; PQ là phần mở rộng) **không xác nhận được** từ đoạn đã đọc ⇒ đừng dựa vào câu này. | `[nguồn]` `[chưa chạy]` |
| 7 | §4 `simd/archsimd`, `runtime/secret` experimental | Mô tả | Khớp: `simd/archsimd` chỉ **amd64**, bật bằng `GOEXPERIMENT=simd`; `runtime/secret` bằng `GOEXPERIMENT=runtimesecret`. Go 1.27 giữ `simd` và `simd/archsimd` là thử nghiệm (`GOEXPERIMENT=simd`). | `[nguồn]` |
| 8 | §4 "WebAssembly heap theo chunk nhỏ hơn" | Mô tả | **Không xác nhận được** từ các đoạn notes 1.26 đã đọc (đoạn kết quả không nhắc). Bỏ qua tới khi đối chiếu trực tiếp. | `[chưa chạy]` |
| 9 | §5 Framework radar "Gin 1.12 yêu cầu Go mới hơn" | Gin | Gin v1.12.0 (28/02/2026): README nói **Go 1.26**, đoạn pkg.go.dev nói **Go 1.25** — hai nguồn mâu thuẫn (Bài 11). Chốt `go` directive bằng `go.mod` của chính phiên bản bạn tải. Checklist 5 mục (trusted proxy, 413, streaming…) hợp lý; trusted proxy: Gin mặc định **tin mọi proxy** (Bài 12 hàng 8). | `[nguồn]` |
| 10 | "Article nên bổ sung tiếp" (Bài 26–31) | Gợi ý tên file | **Đã lệch thực tế.** Các số 26–31 trong vault là: Bài 26 Framework-Radar, 27 Gin 1.12, 28 Fiber v3, 29 Echo v5, 30 Chi 5.3, 31 Data-Messaging-Clients (xem liên kết ở đầu mục `Liên kết`). Những chủ đề gợi ý ban đầu — Green Tea benchmark, `go fix` workflow, HPKE/post-quantum, HTTP perf lab, SIMD — **chưa có bài**. | `[nguồn]` |
| 11 | Thiếu | Thay đổi 1.26 đáng biết | `errors.AsType`, `slog.NewMultiHandler`, **`httputil.ReverseProxy.Director` deprecated → `Rewrite`**, `ServeMux` redirect `/` cuối dùng 307, `net/url` từ chối `http://::1/`, cgo giảm ~30% overhead, ngẫu nhiên hoá địa chỉ gốc heap (64-bit), pprof web UI mặc định flame graph, `go mod init` ghi `go` thấp hơn mặc định, `cmd/doc`/`go tool doc` bị xoá. | `[nguồn]` |

### Mẫu dùng ngay

```bash
# So sánh GC trước/sau nâng cấp (chạy được, Go bất kỳ):
GODEBUG=gctrace=1 ./server 2> gc.log
# đọc: %GC tích luỹ, ba pha clock, heap start->end->live, MB goal
# Quy trình nâng Go (đã nêu trong bài, dùng thật):
#   test baseline → go fix ./... → review diff → gofmt → go vet → test → benchmark
```

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Tin "1.26.5 là mới nhất" | thiếu bản vá bảo mật | `go.dev/dl` / release history |
| Hiểu 10–40% là cam kết | kỳ vọng sai | đo `gctrace` + p99 |
| Parse `gctrace` bằng regex ở production | vỡ khi runtime đổi | dùng `runtime/metrics` |
| `new(expr)` + CI Go cũ | lỗi biên dịch | ghim toolchain |

### Lab & tự kiểm tra
1. Chạy chương trình mẫu `gctrace` trên service nhỏ của bạn; ghi lại `%`, số lần GC, `live` heap.
2. Khi có Go 1.26+: chạy lại cùng chương trình trước/sau, so `%GC` và p99 (chỉ khi đó ghi `[đo]`).
3. [ ] Ba số `a+b+c ms clock` là gì? [ ] Heap `3->4->1 MB` đọc ra sao? [ ] `new(expr)` cần `go` mấy trong `go.mod`?
