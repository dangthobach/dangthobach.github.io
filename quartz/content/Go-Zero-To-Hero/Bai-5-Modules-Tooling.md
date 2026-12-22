---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 5: Packages, Modules & Go Tooling

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, 2 vCPU; máy kiểm thử **không tải được module bên thứ ba** (proxy bị chặn) nên mọi thử nghiệm dùng module cục bộ (`replace`, `go.work`). Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn tự dựng được một module Go, hiểu `go.mod`/`go.sum` thật sự làm gì, dùng đúng 12 lệnh `go` hằng ngày, biết `internal/` được trình biên dịch bảo vệ, dùng `tool` directive (Go 1.24) thay `tools.go`, và tránh 4 lỗi cấu hình hay gặp. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-1-Go-Mindset|Bài 1]].

```mermaid
flowchart LR
  SRC[.go files trong package] --> PKG[Package: 1 thư mục = 1 package]
  PKG --> MOD[Module: có go.mod ở gốc, nhiều package]
  MOD --> WS[Workspace go.work: ghép nhiều module để dev cục bộ]
  MOD -->|go.mod| REQ[require: phiên bản TỐI THIỂU - MVS]
  MOD -->|go.sum| SUM[hash toàn vẹn - không phải lockfile]
```
**Ba khái niệm hay bị nhầm:** *package* (thư mục), *module* (cây thư mục có `go.mod`), *workspace* (`go.work`, chỉ để phát triển cục bộ).

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §9 TIP 4 `export GONOSUMCHECK="*"` | Bỏ qua checksum cho repo nội bộ | **Biến này không tồn tại**: không xuất hiện trong `go help environment`, `modules`, `goproxy`, `private`. Biến thật cho module riêng tư là **`GOPRIVATE`** (và `GONOPROXY`, `GONOSUMDB` — đều có trong `go help private`). Ví dụ: `GOPRIVATE=git.vpbank.example/*`. Đặt sai tên khiến checksum DB vẫn được hỏi và build chậm/lỗi 410. | `[chạy]` (`go help`) |
| 2 | §1 "go.mod (lock file + version spec)" và "go.sum như npm package-lock" | Ví von | Không chính xác: **go.sum không phải lockfile** mà là **bảng hash toàn vẹn** (`go mod verify` kiểm). Phiên bản được chọn theo **MVS (Minimal Version Selection)** từ các `require` trong `go.mod`; không có bước "giải phiên bản mới nhất" như npm. Gần nhất với Maven: `go.mod` ≈ `dependencyManagement` + BOM. | `[mô hình]` · `[chạy]` (`go mod verify` có trong `go help mod`) |
| 3 | §1 ví dụ `go 1.22`, gin v1.10.0, gorm v1.25.7, zap v1.27.0 | Phiên bản mẫu | Chỉ là ví dụ nhưng đã cũ. Với toolchain **1.24.7**, `go mod init` ghi **`go 1.24.7`** (đã chạy); **Go 1.26** ghi `go 1.25.0` (N−1). Phiên bản framework hiện hành: xem [[Go-Zero-To-Hero/Bai-26-Go-Framework-Radar-2026|Bài 26]] (không chạy được ở đây vì không tải được module). | `[chạy]` · `[nguồn]` |
| 4 | §3 & §2 `pkg/` | "Có thể import từ ngoài module" | **Sai về ngữ nghĩa**: `pkg/` **không có ý nghĩa đặc biệt với compiler**; bất cứ package nào *không* nằm dưới `internal/` đều import được. Trang chính thức về layout module **không hề nhắc `pkg/`**; khuyên: package đơn giản → để ở gốc; server → logic trong `internal/`, lệnh trong `cmd/<tên>/main.go`. `internal/` mới là ranh giới **cưỡng chế bởi compiler**. | `[nguồn]` go.dev/doc/modules/layout |
| 5 | §7 Build tags `// +build linux,amd64` | Cú pháp cũ | Chỉ cần dòng **`//go:build linux && amd64`**. Nếu giữ cả hai mà **không khớp**, `go vet` báo `+build lines do not match //go:build condition` (đã chạy). Với module hiện đại hãy xóa dòng `// +build`. | `[chạy]` · `[mô hình]` (xóa) |
| 6 | §5 `.golangci.yml` | Cấu hình kiểu v1 | **golangci-lint v2 đổi định dạng**: thêm `version: "2"`; `linters.default` thay `enable-all/disable-all`; `linters-settings` tách thành `linters.settings` và `formatters.settings`; **`gosimple` và `stylecheck` đã gộp vào `staticcheck`**; `gofumpt/goimports/gofmt/gci` chuyển sang mục `formatters`; `run.timeout` không còn mặc định (không giới hạn). Dùng `golangci-lint migrate` để chuyển. Chưa chạy được vì không cài được. | `[nguồn]` golangci-lint.run/docs/product/migration-guide · `[chưa chạy]` |
| 7 | §9 TIP 5 `go build -race` "~2x CPU" | Chi phí | Tài liệu chính thức: bộ nhớ có thể tăng **5–10×**, thời gian **2–20×**, tùy chương trình; yêu cầu **cgo bật** và (không phải macOS) có C compiler; cảnh báo thêm 8 byte mỗi `defer/recover` không giải phóng đến khi goroutine kết thúc ⇒ goroutine sống lâu dùng defer/recover lặp lại có thể phình bộ nhớ. Đo kích thước binary hello: thường **2.209.231 B**, `-ldflags="-s -w"` **1.437.880 B (−35 %)**, `-race` **2.854.986 B (+29 %)**. Đừng đưa binary `-race` vào production thường trực. | `[nguồn]` go.dev/doc/articles/race_detector · `[đo]` |
| 8 | §4 `go vet ./...` | Phân tích tĩnh | Đã chạy: từ module có `go 1.24`, vet báo `fmt.Printf(s)` với `s` không phải hằng: `non-constant format string in call to fmt.Printf` (analyzer `printf` mở rộng ở Go 1.24, chỉ áp dụng khi `go` directive ≥ 1.24). Go 1.24 thêm analyzer `tests` (tên Test/Example sai chữ ký…). | `[chạy]` · `[nguồn]` go.dev/doc/go1.24 |
| 9 | Chưa có trong bài | **`tool` directive (Go 1.24)** | `tools.go` + blank import đã lỗi thời. `go.mod` có thể ghi `tool example.com/mytool`; chạy bằng `go tool mytool`; thêm bằng `go get -tool <pkg>`; cập nhật tất cả `go get tool`. Đã chạy với module cục bộ: `go tool mytool` in `mytool ran`, `go.mod` chứa dòng `tool example.com/mytool`. Executable do `go run`/`go tool` được **cache** trong build cache (nhanh hơn, cache lớn hơn). | `[chạy]` · `[nguồn]` |
| 10 | §8 Workspace | `go work init ./pdms-core ./pdms-iam` | Đã chạy: `go.work` có `go 1.24.7` và `use ( ./lib ./use )`; module `use` import `lib` **không cần `replace`**, chạy ra `hi from lib`. **Bẫy:** một `go.work` nằm ở **thư mục cha** sẽ áp dụng cho mọi module con; khi build module không có trong `use` Go báo `current directory is contained in a module that is not one of the workspace modules listed in go.work` (đã gặp thật khi thử). Thường **không commit** `go.work`; tắt tạm bằng `GOWORK=off`. | `[chạy]` |
| 11 | §4 `go mod vendor` (TIP 4 `-mod=vendor`) | Vendor | Đã chạy: `go mod vendor` tạo `vendor/` + `vendor/modules.txt` ghi `# example.com/lib v0.0.0 => ../lib`. Dùng khi cần build offline/CI kín. | `[chạy]` |
| 12 | Mới (Go 1.24) | Dấu vân VCS | `go build` đóng dấu **phiên bản module chính** vào binary từ tag/commit VCS (thêm `+dirty` nếu chưa commit); tắt bằng `-buildvcs=false`. Xem bằng `go version -m <binary>` (ở thư mục không có git ra `(devel)`). Cũng thêm `go build -json`, `go test -json` báo lỗi build dạng JSON; biến `GOAUTH` cho module riêng. | `[nguồn]` · `[chạy]` (`go version -m`) |
| 13 | Mới (Go 1.25–1.27) | `go.mod` & lệnh | **1.25:** directive **`ignore`** trong go.mod (bỏ qua thư mục khi khớp `./...`). **1.26:** `go fix` được viết lại (modernizers, `//go:fix inline`); `go mod init` ghi N−1. **1.27:** `go mod tidy` gộp các khối `require`; `go doc pkg@version` và cờ `-ex`; `go test` chạy thêm vet `stdversion`; `go tool trace -http` chỉ bind localhost. | `[nguồn]` go.dev/doc/go1.25–1.27 · `[chưa chạy]` |
| 14 | §4 `go get -u ./...` | Nâng cấp | Đúng nhưng nguy hiểm trên dự án thật: nâng **mọi** dependency (kể cả gián tiếp) lên bản mới nhất. Ưu tiên `go get example.com/x@vX.Y.Z` từng cái, rồi `go mod tidy`, `go test ./...`. | `[mô hình]` |
| 15 | §4 `go install` trong §5 `@latest` | Cài công cụ | Không chạy được ở máy kiểm thử (`proxy.golang.org` bị chặn). Với **công cụ của dự án** nên dùng `tool` directive (#9) để cố định phiên bản trong `go.mod` thay vì `@latest` bay phiên bản. | `[chưa chạy]` · `[mô hình]` |

## 2. Mô hình "đường đi của một lệnh import"

```mermaid
sequenceDiagram
  participant You as go build
  participant Mod as go.mod (MVS)
  participant Cache as GOMODCACHE (~/go/pkg/mod)
  participant Proxy as GOPROXY (proxy.golang.org,direct)
  participant Sum as GOSUMDB (sum.golang.org)
  You->>Mod: cần package example.com/x/y
  Mod->>Cache: đã có đúng phiên bản?
  alt chưa có
    Cache->>Proxy: tải zip + go.mod
    Proxy-->>Cache: nội dung
    Cache->>Sum: kiểm hash (trừ GOPRIVATE/GONOSUMDB)
  end
  Cache-->>You: compile
```
Mặc định (đã `go env`): `GOPROXY=https://proxy.golang.org,direct`, `GOSUMDB=sum.golang.org`, `GOTOOLCHAIN=auto`, `GOMODCACHE=/root/go/pkg/mod`, `GOCACHE=/root/.cache/go-build`. `GOTOOLCHAIN=auto` nghĩa là nếu `go.mod` yêu cầu `go 1.26` mà bạn dùng 1.24, Go **tự tải toolchain mới hơn** (cần mạng) — điều này cũng giải thích vì sao máy kiểm thử không chạy được 1.26/1.27.

## 3. 12 lệnh hằng ngày (cho người mới)

| Việc | Lệnh | Ghi chú đã kiểm |
|---|---|---|
| tạo module | `go mod init <path>` | ghi `go 1.24.7` trên toolchain 1.24.7 `[chạy]` |
| dọn deps | `go mod tidy` | bỏ thừa, thêm thiếu |
| xem deps | `go list -m all` | module riêng chỉ liệt kê chính nó `[chạy]` |
| chạy / build | `go run .` · `go build -o bin/app ./cmd/app` | `-ldflags="-s -w"` nhỏ hơn ~35 % `[đo]` |
| test | `go test ./...` · `-race` · `-cover` | `coverage: 0.0%` khi test rỗng `[chạy]` |
| định dạng | `go fmt ./...` (= `gofmt -l -w`) | `gofmt -d` chỉ xem diff `[chạy]` |
| phân tích | `go vet ./...` | printf/copylock/buildtag `[chạy]` |
| xem tài liệu | `go doc fmt.Println` | 1.27: `go doc pkg@version` `[nguồn]` |
| công cụ dự án | `go get -tool x` · `go tool x` | Go 1.24 `[chạy]` |
| đa module cục bộ | `go work init` · `go work use` | đừng commit `[chạy]` |
| vendor | `go mod vendor` | build offline `[chạy]` |
| kiểm toàn vẹn | `go mod verify` | so hash với `go.sum` |

## 4. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `go.work` thừa ở thư mục cha | lỗi "not one of the workspace modules" | `GOWORK=off` hoặc xóa/`go work use .` |
| Tên biến môi trường tự chế (`GONOSUMCHECK`) | không có tác dụng | `go help private` |
| `// +build` lệch `//go:build` | vet báo lỗi | chỉ giữ `//go:build` |
| `package main` ở cả `internal/…` lẫn gốc | "multiple main" | mỗi lệnh một thư mục `cmd/<tên>` |
| Gọi `go get -u ./...` rồi hỏng build | nâng đồng loạt | nâng từng module, chạy test |
| Cấu hình golangci-lint v1 dán vào v2 | lỗi cấu hình | `golangci-lint migrate` |
| `internal/` bị import ngoài module | `use of internal package not allowed` | đúng như thiết kế |

## 5. Lab
1. Tạo hai module `lib` và `app` cạnh nhau; nối bằng `replace` rồi bằng `go work`; chạy `go run` cả hai cách.
2. Thêm một công cụ nội bộ bằng `tool` directive và chạy bằng `go tool <tên>`.
3. Viết file `//go:build integration` + test; chạy `go test ./...` rồi `go test -tags=integration ./...` và thấy khác biệt số test.
4. Tạo `go.work` ở thư mục cha rồi mở module không nằm trong `use` để tái hiện lỗi; sửa bằng `GOWORK=off`.
5. So sánh kích thước binary: mặc định / `-s -w` / `-race`.
**Gợi ý đáp án 3:** build tag `integration` loại file khỏi biên dịch khi không có `-tags`, nên `go test ./...` không thấy test đó.

## 6. Tự kiểm tra
- [ ] `go.sum` có phải lockfile không? Vì sao?
- [ ] `pkg/` khác `internal/` thế nào đối với compiler?
- [ ] Dòng `go 1.xx` trong `go.mod` quyết định điều gì (ngôn ngữ/vet), và `GOTOOLCHAIN=auto` làm gì?
- [ ] Vì sao `tool` directive tốt hơn `go install …@latest`?
- [ ] Biến nào dùng cho module riêng tư?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** `go help` tìm biến môi trường, `go env`, `go mod init`, `tool` directive + `go tool`, `go.work` + chạy module cục bộ, lỗi go.work ở thư mục cha, `go mod vendor`, build tag mismatch (`vet`), printf vet, kích thước binary (mặc định/`-s -w`/`-race`), `go version -m`, `go list -m all`, `go test -cover`.
> **Chỉ theo tài liệu:** layout module (go.dev), race detector overhead (go.dev), golangci-lint v2 migration, Go 1.24–1.27 release notes. **Không chạy được:** `go get`/`go install` từ proxy, golangci-lint, mockgen, migrate.


> **Mục tiêu:** Hiểu hệ thống module của Go, cách tổ chức packages, và làm chủ bộ công cụ CLI của Go.

---

## 1. Module System — go.mod là trái tim

```
┌──────────────────────────────────────────────────────────────┐
│                   GO MODULE SYSTEM                           │
│                                                              │
│  Before Go Modules (GOPATH era):                             │
│  ~/go/src/github.com/user/project/ ← tất cả code ở đây     │
│  → Khó quản lý, không version isolation                      │
│                                                              │
│  Go Modules (Go 1.11+, default Go 1.16+):                   │
│  Any directory → go mod init → tự quản lý dependencies      │
│                                                              │
│  go.mod (lock file + version spec):                          │
│  ┌─────────────────────────────────────────┐                │
│  │ module github.com/bach/pdms             │                │
│  │                                         │                │
│  │ go 1.22                                 │                │
│  │                                         │                │
│  │ require (                               │                │
│  │   github.com/gin-gonic/gin v1.10.0      │                │
│  │   gorm.io/gorm v1.25.7                  │                │
│  │   go.uber.org/zap v1.27.0               │                │
│  │ )                                       │                │
│  └─────────────────────────────────────────┘                │
│                                                              │
│  go.sum (cryptographic hashes — như npm package-lock):       │
│  github.com/gin-gonic/gin v1.10.0 h1:...                    │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Package Structure

```go
// Package = directory = đơn vị compilation
// Package name phải match directory name (convention)

// File: internal/domain/user.go
package domain          // package name

type User struct {
    ID    string
    Email string
}

// File: internal/domain/user_test.go
package domain_test    // hoặc "domain" — test package

// File: cmd/server/main.go
package main           // entry point — phải là "main"

func main() { ... }
```

### Visibility Rules
```
┌──────────────────────────────────────────────────────────────┐
│                VISIBILITY IN GO                              │
│                                                              │
│  Uppercase = Exported (Public)                               │
│  type User struct { ... }     → visible outside package     │
│  func NewUser(...) *User { }  → visible outside package     │
│  var DefaultTimeout = 30s     → visible outside package     │
│                                                              │
│  Lowercase = Unexported (Private to package)                 │
│  type userCache struct { ... } → only within package        │
│  func validateEmail(s string) → only within package         │
│  var maxRetries = 3           → only within package         │
│                                                              │
│  NOTE: NO class-level private — package-level only!         │
│  (Không có "private field accessible within same class"      │
│   như Java — một file khác trong cùng package THẤY hết)     │
└──────────────────────────────────────────────────────────────┘
```

---

## 3. Standard Project Layout

```
pdms-service/
├── cmd/
│   └── server/
│       └── main.go              # Entry point — chỉ khởi động
├── internal/                    # Không thể import từ ngoài module
│   ├── domain/                  # Entities, Value Objects
│   │   ├── document.go
│   │   └── user.go
│   ├── usecase/                 # Business logic
│   │   ├── document_service.go
│   │   └── document_service_test.go
│   ├── repository/              # Data access interfaces + impls
│   │   ├── document_repo.go     # Interface
│   │   └── postgres/
│   │       └── document_repo.go # Implementation
│   └── delivery/
│       └── http/
│           ├── handler.go
│           └── middleware.go
├── pkg/                         # Có thể import từ ngoài module
│   ├── logger/
│   └── config/
├── migrations/
├── docker/
│   └── Dockerfile
├── go.mod
├── go.sum
└── Makefile
```

---

## 4. Go CLI Commands — Bộ công cụ đầy đủ

```bash
# ── PROJECT INIT ──
go mod init github.com/bach/project   # Tạo module
go mod tidy                           # Remove unused, add missing deps
go mod download                       # Download all deps to cache

# ── BUILD & RUN ──
go run ./cmd/server/                  # Chạy không compile file
go build -o bin/server ./cmd/server/  # Compile thành binary
go build ./...                        # Build tất cả packages

# ── TESTING ──
go test ./...                         # Run all tests
go test -v ./...                      # Verbose output
go test -run TestName ./...           # Run specific test
go test -race ./...                   # Detect race conditions
go test -cover ./...                  # Coverage report
go test -bench=. ./...                # Run benchmarks
go test -benchmem ./...               # Benchmark + memory allocs

# ── DEPENDENCY MANAGEMENT ──
go get github.com/gin-gonic/gin       # Add dependency
go get github.com/gin-gonic/gin@v1.9  # Specific version
go get -u ./...                       # Update all deps
go list -m all                        # List all modules

# ── CODE QUALITY ──
go fmt ./...                          # Format code (gofmt)
go vet ./...                          # Static analysis
go doc fmt.Println                    # View docs

# ── PROFILING ──
go tool pprof                         # CPU/memory profiler
go tool trace                         # Execution tracer

# ── GENERATE ──
go generate ./...                     # Run //go:generate directives
```

---

## 5. golangci-lint — Linter tổng hợp

```yaml
# .golangci.yml
linters:
  enable:
    - errcheck      # Check unhandled errors
    - gosimple      # Simplification suggestions
    - govet         # Suspicious code constructs
    - ineffassign   # Detect ineffectual assignments
    - staticcheck   # Comprehensive static analysis
    - unused        # Check unused code
    - gofumpt       # Strict formatting (superset of gofmt)
    - goimports     # Auto-manage imports
    - revive        # Replacement for golint
    - gosec         # Security checks

linters-settings:
  errcheck:
    check-type-assertions: true
  govet:
    enable-all: true

run:
  timeout: 5m
```

```bash
# Cài đặt
go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest

# Chạy
golangci-lint run ./...
golangci-lint run --fix ./...  # Auto-fix where possible
```

---

## 6. Makefile — Automation

```makefile
# Makefile
.PHONY: build run test lint clean migrate

BUILD_DIR := bin
BINARY := $(BUILD_DIR)/server

build:
	@mkdir -p $(BUILD_DIR)
	go build -ldflags="-s -w" -o $(BINARY) ./cmd/server/

run:
	go run ./cmd/server/

test:
	go test -race -cover ./...

lint:
	golangci-lint run ./...

fmt:
	gofumpt -l -w .
	goimports -l -w .

clean:
	rm -rf $(BUILD_DIR)

migrate-up:
	migrate -path migrations/ -database "$(DATABASE_URL)" up

tidy:
	go mod tidy
	go mod verify

.DEFAULT_GOAL := build
```

---

## 7. Build Tags — Conditional Compilation

```go
//go:build linux && amd64
// +build linux,amd64   (Go < 1.17 syntax)

package main

// File này chỉ compile trên Linux AMD64

// Dùng cho:
// - Platform-specific code
// - Integration tests (chỉ chạy khi có flag)
// - Debug builds
```

```go
// file: integration_test.go
//go:build integration

package usecase_test

// Chạy với: go test -tags=integration ./...
```

---

## 8. Workspace Mode — Multi-module Development

```bash
# Khi develop nhiều module cùng lúc (ví dụ: pdms-core + pdms-iam)
go work init ./pdms-core ./pdms-iam

# go.work file:
# go 1.22
# use (
#   ./pdms-core
#   ./pdms-iam
# )
# → Module này refer nhau qua local path thay vì published version
```

---

## 9. Tips & Tricks

```
💡 TIP 1: internal/ là hard boundary
   Code trong internal/ không thể bị import bởi external modules
   → Dùng cho implementation details bạn muốn giữ private

💡 TIP 2: go mod tidy sau mỗi change dependencies
   Giữ go.mod và go.sum sạch sẽ, không có orphaned deps

💡 TIP 3: Đặt //go:generate ở file để track code generation
   //go:generate mockgen -source=repo.go -destination=mock/repo.go
   → Chạy go generate ./... để regenerate

💡 TIP 4: GOFLAGS environment variable
   export GOFLAGS="-mod=vendor"  # Dùng vendor directory
   export GONOSUMCHECK="*"       # Skip checksum (internal repos)

💡 TIP 5: go build -race binary (production debug)
   Có thể ship race-enabled binary để debug production issues
   (tốn ~2x CPU, dùng cẩn thận)
```

---

## 10. Tổng kết Bài 5

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ go.mod = Maven pom.xml, Gradle build.gradle     │
│  ✅ Uppercase = exported, lowercase = package-only  │
│  ✅ internal/ = private to module (hard boundary)   │
│  ✅ go test -race là bắt buộc trong CI/CD           │
│  ✅ golangci-lint thay thế nhiều linters riêng lẻ  │
│  ✅ Makefile chuẩn hóa workflow cho team            │
│  ✅ go work cho multi-module local development      │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-6-Interfaces-Generics|Bài 6: Interfaces Deep Dive & Generics]]

---
*Tags: #go #modules #packages #tooling #go-mod #zero-to-hero*


> [!warning] Đính chính nhãn (22/12/2026)
> Trong bảng "Đính chính" ở đầu bài, dòng #1: câu "build chậm/lỗi 410" là **suy đoán `[mô hình]`**, chưa chạy được (không có proxy). Phần chắc chắn: `GONOSUMCHECK` **không có** trong `go help`; biến đúng là `GOPRIVATE`/`GONOSUMDB`/`GONOPROXY` `[chạy]`. Bảng "Bẫy" dòng "`package main` ở cả internal…" cũng là lời khuyên cấu trúc `[mô hình]`, chưa tái hiện lỗi.
