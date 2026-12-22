---
type: moc
domain: languages/go
status: active
created: 2026-12-22
updated: 2026-12-22
tags: [go, audit, depth-pass, moc]
---

# Go Zero-to-Hero — Báo cáo audit & depth-pass 22/12/2026

> [!info] Cách đọc
> Mỗi bài có khối **"depth-pass 22/12/2026"**: với Bài 1–11, 23, 32–44 khối nằm **ở đầu bài**; với Bài 12–22 và 24–31 khối tên **"Phụ lục kiểm chứng"** nằm **ở cuối bài** (quyết định để tiết kiệm công sức cập nhật — nội dung gốc luôn được giữ, chỗ sai được đánh dấu "Đính chính" trong bảng). Nhãn: `[chạy]` đã biên dịch/chạy thật · `[đo]` có số đo · `[nguồn]` đối chiếu tài liệu/mã nguồn · `[mô hình]` mô phỏng hoặc đề xuất · `[chưa chạy]` chưa kiểm chứng.
> Lộ trình đọc: [[Go-Zero-To-Hero/Lộ-trình-Tổng-quan|Lộ trình tổng quan]] · [[Go-Zero-To-Hero/Curriculum-Full|Curriculum]] · báo cáo Rust tương ứng: [[_moc/RUST-SERIES-AUDIT-2026-12|Rust audit]].

## Giới hạn của đợt kiểm chứng (đọc trước)

- Toolchain duy nhất: **Go 1.24.7 linux/amd64, 2 vCPU**. Tính năng **Go 1.25+/1.26/1.27** (ví dụ `new(expr)`, generic methods, `WaitGroup.Go`) chỉ đối chiếu release notes; vài ví dụ được chạy để chứng minh rằng chúng **không biên dịch trên 1.24**.
- `proxy.golang.org` bị chặn: **không tải được module bên thứ ba** (Gin, Fiber, Echo, Chi, GORM, Sarama, gRPC, go-redis…). Bài 10–22, 26–31 được kiểm bằng tài liệu chính thức/pkg.go.dev/CHANGELOG và các **mô hình stdlib** (đã ghi rõ ở từng phụ lục). Muốn chạy thật, bật `proxy.golang.org` trong cấu hình mạng.
- **Không có Docker daemon**: Dockerfile ở Bài 21 chưa được build ở đây.
- Số benchmark trong audit là **một lần chạy trên máy chia sẻ**; chỉ tin tỷ lệ và số alloc.
- Bốn việc nhỏ của series Rust còn mở (Bài 6 §5.1, Bài 9b §13 hàng 6/E0034, Bài 11 import `StatusCode`, Bài 13 trích dẫn "Bài 11 §3").

## Phát hiện nổi bật theo bài

### Nền tảng ngôn ngữ (khối ở đầu bài)
| Bài | Phát hiện chính |
|---|---|
| [[Go-Zero-To-Hero/Bai-1-Go-Mindset\|1]] | Câu hỏi `pkg/` đã được chốt theo go.dev/doc/modules/layout; bổ sung nhãn nguồn. |
| [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep\|9]] | Đính chính hàng 15 (hành vi server/timeout); xem khối đầu bài. |
| [[Go-Zero-To-Hero/Bai-23-Pointers-Deep-Dive\|23]] | Đính chính hàng 1 (mô tả con trỏ); xem khối đầu bài. |
| [[Go-Zero-To-Hero/Bai-34-Constants-Control-Flow-Arrays\|34]] | Ví dụ "ternary" từng không biên dịch → sửa. |
| [[Go-Zero-To-Hero/Bai-35-Functions-Deep-Dive\|35]] | Khẳng định về variadic được sửa; helper không biên dịch được → sửa. |
| [[Go-Zero-To-Hero/Bai-36-Scheduler-GMP-Internals\|36]] | Ví dụ gây treo được làm lại; đính chính `entersyscallblock`. |
| [[Go-Zero-To-Hero/Bai-37-Strings-Runes-Enum-Iterators\|37]] | `len("Hồ sơ")` = 8 byte (không phải số ký tự); hàng 14 sửa. |
| [[Go-Zero-To-Hero/Bai-38-Strings-Fmt-Templates-Regex\|38]] | `Formatter`/verb làm lộ dữ liệu trong JSON. |
| [[Go-Zero-To-Hero/Bai-39-JSON-XML-Time-Epoch\|39]] | `Decoder` có thể lặp vô hạn trong tình huống nhất định; hàng 1 sửa. |
| [[Go-Zero-To-Hero/Bai-40-Random-Strconv-URL-Hashes-Base64\|40]] | `parseAmount` chấp nhận `NaN`/`Inf`; nhầm phiên bản `math/rand`; lỗi `declared and not used`. |
| [[Go-Zero-To-Hero/Bai-41-Timers-Tickers-Atomic-Stateful-Goroutines\|41]] | Cảnh báo "`time.Tick` rò" đã lỗi thời (từ Go 1.23); rò ở stateful goroutine; hàng 1, 13 sửa. |
| [[Go-Zero-To-Hero/Bai-42-File-IO-Paths-Embed\|42]] | Đảo thứ tự `defer`; `rename` khác thiết bị (EXDEV); bypass bằng symlink; file tạm mồ côi. |
| [[Go-Zero-To-Hero/Bai-43-CLI-Flags-Subcommands-EnvVars\|43]] | `LookupEnv` với giá trị rỗng; `--bool false` không như kỳ vọng. |
| [[Go-Zero-To-Hero/Bai-44-TCP-HTTPClient-Exec-Signals\|44]] | `Accept` quay vòng khi lỗi; deadline tuyệt đối; race ở `Wait`; `CommandContext` không giết tiến trình cháu; quên `stop()` của `NotifyContext`; `Shutdown` bỏ qua kết nối hijack. |
| [[Go-Zero-To-Hero/Bai-32-Data-Structures-Algorithms\|32]], [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs\|2]]–[[Go-Zero-To-Hero/Bai-8-Testing-Benchmarking\|8]], [[Go-Zero-To-Hero/Bai-33-Dependency-Injection-Go\|33]] | Thêm bảng đính chính, mẫu dùng ngay, bẫy người mới, lab; xem khối đầu mỗi bài. |

### Backend & framework (phụ lục cuối bài, trừ Bài 10–11 ở đầu bài)
| Bài | Phát hiện chính |
|---|---|
| [[Go-Zero-To-Hero/Bai-10-GORM-PostgreSQL\|10]] | 13 hàng đính chính (khối đầu bài). |
| [[Go-Zero-To-Hero/Bai-11-Gin-Core\|11]] | 14 hàng; hai hàng (5 và 8) sửa bằng callout bổ sung. |
| [[Go-Zero-To-Hero/Bai-12-Gin-Advanced\|12]] | **Refresh token dùng được như access token**; `ClientIP` tin mọi proxy theo mặc định; **race** ở hub WebSocket (`[chạy]`); `Shutdown` trả về ngay với kết nối hijack (`[chạy]`) → dùng `RegisterOnShutdown`; `CheckOrigin: true` tắt kiểm tra origin. |
| [[Go-Zero-To-Hero/Bai-13-Fiber\|13]] | "Gin chậm hơn 32%" là **tính sai** (153/202 ⇒ Gin chậm ≈24%, Fiber nhanh ≈32%); số TechEmpower không xác minh được; giá trị `Ctx` được tái sử dụng. |
| [[Go-Zero-To-Hero/Bai-14-Echo\|14]] | Echo v4 hết vòng đời; CORS `AllowOrigins` bắt buộc; `%v` của map ra `map[code:…]` (`[chạy]`); HTTP/2 qua `ServeTLS` stdlib (`[chạy]`); autocert `HostPolicy` nil cho mọi host. |
| [[Go-Zero-To-Hero/Bai-15-Chi-Clean-Architecture\|15]] | `RealIP` bị deprecated; `Timeout` cần `ctx.Done()`; `.(string)` panic (`[chạy]`); 403 vs 404 lộ sự tồn tại (`[chạy]`); **lost update 2000/2000** (`[chạy]`). |
| [[Go-Zero-To-Hero/Bai-16-Framework-Comparison\|16]] | Định tuyến `ServeMux` ≈152–207 ns/op (`[đo]`); số sao cập nhật; Chi hỗ trợ regexp param. |

### Production
| Bài | Phát hiện chính |
|---|---|
| [[Go-Zero-To-Hero/Bai-17-Kafka-Sarama\|17]] | `AutoCommit=false` + `MarkMessage` **không** commit; đánh dấu sau lỗi làm mất message; `Headers` khác kiểu (`[]*RecordHeader` vs `[]RecordHeader`) nên `processWithDLQ` không biên dịch; idempotent cần `Version ≥ V0_11`. |
| [[Go-Zero-To-Hero/Bai-18-gRPC\|18]] | **Stream RPC không qua auth**; thứ tự interceptor; `NewClient` không I/O; giới hạn nhận 4 MiB; `GracefulStop` treo với stream; `reflection` lộ schema. |
| [[Go-Zero-To-Hero/Bai-19-Config-Log-Trace\|19]] | Viper không tài liệu hoá `${VAR}`; slog JSON `Duration` = nano giây (`[chạy]`); slog in mật khẩu nguyên văn (`[chạy]`); `go vet` bắt đối số lẻ; head sampling không đảm bảo trace lỗi. |
| [[Go-Zero-To-Hero/Bai-20-Redis-Caching\|20]] | `errors.Is(nil, redis.Nil)` sai; `DEL` khoá không điều kiện cho 3 goroutine cùng vào (`[chạy]` mô hình); `<-ch` trên kênh đóng → nil panic; mặc định pool/timeout. |
| [[Go-Zero-To-Hero/Bai-21-Docker-Deploy\|21]] | `ARG` rỗng làm `-X main.Version=` rỗng (`[chạy]`); binary tĩnh 5,97 MB (`[đo]`); preStop `/bin/sh` không có trên distroless; Go 1.25 `GOMAXPROCS` theo cgroup; chưa build Docker. |
| [[Go-Zero-To-Hero/Bai-22-Microservices-Patterns\|22]] | Saga không reset `completed` ⇒ thứ tự bù sai, 8 lần song song ⇒ `len=8` (`[chạy]`); `SKIP LOCKED` ngoài transaction; `ReadyToTrip` chú thích AND nhưng code dùng `||`; `ReverseProxy` giữ Host gateway và nối XFF giả (`[chạy]`). |

### Cập nhật công nghệ
| Bài | Phát hiện chính |
|---|---|
| [[Go-Zero-To-Hero/Bai-24-Go-1.26-1.27-Changelog-Deep-Dive\|24]] | Go 1.27 đã phát hành (19/08/2026); `new(42)`, tham số kiểu đệ quy và generic method **không biên dịch trên 1.24** (`[chạy]`); cảnh báo "JSON v2 phá hành vi" **sai** (chỉ đổi text lỗi); `goroutineleak` cần cờ ở 1.26, GA ở 1.27. |
| [[Go-Zero-To-Hero/Bai-25-Go-1.26-Technology-Update\|25]] | "1.26.5 mới nhất" lỗi thời; mẫu `gctrace` đã chạy; tên bài 26–31 gợi ý đã cũ. |
| [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026\|26]] | Phiên bản: Fiber v3.7.0, Echo v5.5.0, Chi v5.5.0, Gin v1.12.0. |
| [[Go-Zero-To-Hero/Bai-27-Gin-1.12-Production-Update\|27]] | "Go tối thiểu 1.24" **không có nguồn** (CHANGELOG: CI/docs 1.25+); không có bản vá bảo mật trong 1.12; XFF từ unix socket luôn tin; `MaxBytesReader` không tự trả 413 (`[chạy]`). |
| [[Go-Zero-To-Hero/Bai-28-Fiber-v3-Migration\|28]] | Fiber đã v3.7.0, cần **Go 1.26+** từ v3.6.0; `SharedState` thuộc v3.3.0 chứ không phải v3.4.0. |
| [[Go-Zero-To-Hero/Bai-29-Echo-v5-Migration\|29]] | Echo v5.5.0; advisory **GHSA-vfp3-v2gw-7wfq** (`%2F` qua static handler) vá ở v4.15.3 / v5.2.0; `IPExtractor` bắt buộc sau proxy; v4 hết vá lỗi thường 31/12/2026. |
| [[Go-Zero-To-Hero/Bai-30-Chi-5.3-Production-Router\|30]] | Chữ ký `ClientIPFromHeader` có thêm prefix; **mẫu shutdown thiếu `SIGTERM`** và nuốt lỗi `ListenAndServe` (`[chạy]`); `Logger` nên đứng trước `Recoverer`. |
| [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026\|31]] | Cả 4 mốc phiên bản lỗi thời (GORM 1.31.2, Sarama 1.62.0, grpc-go 1.86.0, go-redis 9.24.1); retry nhiều tầng nhân bội. |

### File meta
| File | Việc đã làm |
|---|---|
| [[Go-Zero-To-Hero/Lộ-trình-Tổng-quan\|Lộ trình tổng quan]] | Thêm bản đồ 44 bài, thứ tự học cho người mới, đính chính bảng so sánh (GC "stop-the-world", số sao, số liệu không nguồn). |
| [[Go-Zero-To-Hero/Curriculum-Full\|Curriculum]] | Đính chính "22 bài/83 giờ", thêm Phase 5–7 (Bài 23–44). |
| [[Go-Zero-To-Hero/Performance-Pitfalls-Go\|Performance Pitfalls]] | Đo lại benchmark: số gốc phóng đại (concat 10× → ≈5×; map hint, pool); "stack segmented" sai; map không shrink xác nhận trên Go 1.24. |
| [[Go-Zero-To-Hero/Deep-Dive-VirtualThreads-vs-Goroutines-vs-RustAsync\|Deep-dive VT vs Goroutine vs Tokio]] | `WaitGroup.Go` từ Go **1.25** (không phải 1.24); ping-pong ≈152–161 ns/switch (`[đo]`); 100 000 goroutine ≈154 MB stack; baseline Go 1.26.6 lỗi thời; thứ tự JEP Structured Concurrency mâu thuẫn. |

## Danh sách việc còn mở
- Bốn việc nhỏ của series Rust (xem trên).
- Chạy lại các phần framework bằng module thật khi mạng cho phép `proxy.golang.org` (đổi `[chưa chạy]` → `[chạy]`).
- Build Dockerfile Bài 21 ở môi trường có Docker daemon.
- Kiểm JEP Structured Concurrency, Tokio/Rust baseline, hành vi `UnmarshalText` của Gin với tham số vắng mặt.


## Cập nhật chiều 22/12/2026 — xử lý các giới hạn

- **Bốn việc Rust còn mở: đã xử lý** (đều có đính chính trong bài):
  - [[Rust-Zero-To-Hero/Bai-6-Generics-Traits-Advanced|Bài 6 §5.1]]: `Box<dyn Error>` + `tokio::spawn` có hai nguyên nhân (Output không `Send`; giá trị sống qua `.await`) `[chạy]`.
  - [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b §13 hàng 6]]: `E0034` tái hiện được; **`as _` không hết mơ hồ** (cách sửa gốc sai) `[chạy]` (mô hình hai trait tự định nghĩa).
  - [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11 §2.1]]: thiếu `use axum::http::StatusCode` **và** thứ tự `RequestBodyLimitLayer` làm chuỗi layer không biên dịch (E0277); đã sửa tại chỗ và biên dịch lại với axum 0.8.9 / tower-http 0.6.11 `[chạy]`.
  - [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13]]: trích dẫn "Bài 11 §3" đổi thành "§1 và §3.2".
- **Còn bị giới hạn:** `proxy.golang.org` vẫn bị chặn *trong phiên này* (cấu hình mới thường chỉ áp dụng cho chat mới) ⇒ phần framework Go chưa chạy lại với module thật; Docker daemon vẫn không có.


## Rà soát cú pháp Mermaid — 23/12/2026

- **Phương pháp:** tách mọi khối ```` ```mermaid ```` bằng tìm kiếm của Obsidian, chạy `mermaid.parse()` (mermaid 11, Node + jsdom) trên từng khối. 487 khối / 205 file `[chạy]`. Chỉ kiểm cú pháp (parse), **chưa** kiểm hiển thị thực tế trong Obsidian.
- **Lỗi trong file đã sửa: 5 khối, đã vá tại chỗ và parse lại đều qua.**
  - [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Go Bài 2]] §4, [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Go Bài 4]] §0, [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Go Bài 6]] §0 và §2: nhãn node có `(`, `{`, `:` hoặc `\n` nằm ngoài ngoặc kép ⇒ đặt nhãn trong `"…"`, đổi `\n` thành `<br/>`.
  - [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Rust Bài 9b]] §1.1: `stateDiagram` không cho `::` trong nhãn chuyển trạng thái (`Poll::Pending`) ⇒ bỏ `::`.
- **Phát hiện thêm ở Bài 9b:** ô cảnh báo §6.3 cũng khuyên `as _` (sai, xem đính chính E0034); đã thêm đính chính cuối bài.
- **Còn lỗi ở 7 file ngoài hai series này (chưa sửa, không nằm trong đợt sửa của mình):** `Microservices-Patterns/Kafka-Configuration-Deep-Dive` (2 khối, `Note over` với 3 participant), `BPMP-Platform/BPMP-Architecture-Technology-Deep-Dive` (2 khối, sequenceDiagram), `Performance-System-Programming/.../01-Calamine-Cross-Language-Benchmark`, `concepts/data-binding-one-way-vs-two-way`, `concepts/ssr-vs-csr-deep-dive`, `Angular-Latest-Series/15-Change-Detection-and-OnPush`, `React-Latest-Series/13-React-Server-Components-and-NextJS-Intro`.


## Cập nhật Mermaid — 23/12/2026 (khối ngoài phạm vi)

Đã xử lý 9 khối mermaid từng báo lỗi ở 7 file ngoài series Rust/Go. Parser mermaid@11 (`mermaid.parse`) chạy lại trên 487 khối toàn vault: không còn khối nào lỗi thật.

**Đã sửa thật (7 khối, 5 file):**
- `Microservices-Patterns/Kafka-Configuration-Deep-Dive.md` (§3.0.4): 2 sequenceDiagram dùng `Note over C1,C2,C3`, vì `Note over` chỉ nhận tối đa 2 participant. Đổi thành `Note over C1,C3`.
- `BPMP-Platform/BPMP-Architecture-Technology-Deep-Dive.md` (§6, §11): dấu `;` trong nội dung message (`Verify workload and actor; evaluate...`, `BEGIN; inbox...; COMMIT`). Parser coi `;` là dấu kết thúc câu lệnh, nên đã đổi thành dấu phẩy.
- `Performance-System-Programming/03-Data-Format-Parsing/01-Calamine-Cross-Language-Benchmark.md`: `participant X as "..."` (alias có dấu nháy kép) không hợp lệ. Đã bỏ nháy, ghi `<row>`, `<c>` bằng entity `#lt;` / `#gt;`.
- `Angular-Latest-Series/15-Change-Detection-and-OnPush.md` (§8): nhãn node có `()` chưa được bọc nháy. Đã bọc nháy.
- `React-Latest-Series/13-React-Server-Components-and-NextJS-Intro.md`: nhãn `C[Trình duyệt (Người dùng)]` chưa được bọc nháy. Đã bọc nháy.

**Dương tính giả (2 khối, không sửa):** `concepts/data-binding-one-way-vs-two-way.md` và `concepts/ssr-vs-csr-deep-dive.md`. Hai lỗi "stray K" và `"ve"` là do bước ghép các cửa sổ kết quả tìm kiếm của chính script rà soát (lệch offset ở ký tự đa byte), không có trong file thật. Đã đối chiếu: nội dung file đúng, API từ chối ghi đè vì nội dung đã giống hệt.

Lưu ý: kiểm tra này chỉ là parse cú pháp. Nó không bảo đảm Obsidian vẽ đúng bố cục.
