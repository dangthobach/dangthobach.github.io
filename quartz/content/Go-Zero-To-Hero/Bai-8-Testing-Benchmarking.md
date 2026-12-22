---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 8: Testing, Table-driven Tests & Benchmarking

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, 2 vCPU (Xeon 2,3 GHz), `-count=3`. testify / gomock / testcontainers **không tải được** nên chỉ `[nguồn]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn viết được: test bảng (table-driven) chạy song song, benchmark **không bị compiler "lừa"**, fuzz test tự tìm lỗi, example test làm tài liệu, và đọc được báo cáo `-race`/coverage. **Chỉ dùng thư viện chuẩn** là đủ cho 90 % nhu cầu; testify/gomock là tùy chọn. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]], [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Bài 6]].

```mermaid
flowchart LR
  U[Unit test: TestXxx] --> T[Table-driven + t.Run + t.Parallel]
  U --> F[Fuzz: FuzzXxx - tự sinh input]
  U --> E[Example: ExampleXxx - tài liệu chạy được]
  U --> B[Benchmark: BenchmarkXxx - b.Loop]
  U --> R[-race / -cover / -shuffle]
  I[Integration: build tag integration] --> TC[testcontainers]
```
**Mẹo nhớ:** *Test = hàm `TestXxx(t *testing.T)` trong file `_test.go`; chạy bằng `go test`.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 `package usecase_test` + `NewDocumentService(repo)` | "black-box testing" | Trong package `xxx_test` **phải import và gọi `usecase.NewDocumentService`**. Gọi trần như bài sẽ lỗi `undefined: Divide` (đã chạy với `package calc_test`). Nếu muốn test thẳng hàm không export: dùng `package usecase` (white-box). | `[chạy]` |
| 2 | §2/§4 `&mockDocumentRepo{}` với `Create` ghi vào `m.docs` | Mock thủ công | **`docs` là `nil` map ⇒ panic** khi `Create` ghi: `assignment to entry in nil map` (đã chạy `MockRepo{}`). Luôn khởi tạo trong constructor: `&mockDocRepo{docs: map[string]*Document{}}`. | `[chạy]` |
| 3 | §6 Benchmark kiểu `for i := 0; i < b.N; i++` | Vòng benchmark | Có bẫy compiler: nếu kết quả không dùng, compiler có thể **loại bỏ/ inline** việc cần đo. Đo `Reverse` 23 ký tự: kiểu cũ **143–172 ns, 0 alloc**; kiểu **`for b.Loop()`** (Go 1.24) **≈195–199 ns, 32 B/op, 1 alloc** — số thật hơn (compiler không còn "tối ưu mất" cấp phát). `b.Loop` còn tự loại phần setup khỏi thời gian (không cần `b.ResetTimer()`). Dùng `b.Loop()` cho benchmark mới. | `[đo]` |
| 4 | §6 `b.RunParallel` | Dùng song song | Chạy được: `Mutex` + đếm: **≈21 ns/op** (2 vCPU) — nhớ `-cpu` để đổi số goroutine. Số `-8` ở cuối tên benchmark là `GOMAXPROCS` (ở đây `-2`). | `[đo]` |
| 5 | §6 `benchstat old.txt new.txt` | So sánh | `benchstat` (gói `golang.org/x/perf/cmd/benchstat`) cần **nhiều mẫu**: chạy `go test -bench=. -count=10 > old.txt`. Một mẫu cho kết luận vô nghĩa. Không cài được ở máy kiểm thử. | `[mô hình]` · `[chưa chạy]` |
| 6 | §3 `tests := …; for _, tt := range tests { t.Run(…, func(t){ t.Parallel() … }) }` | Table-driven | Đã chạy **an toàn từ Go 1.22**: mỗi vòng có biến `tt` riêng, nên `t.Parallel()` không còn bẫy "tất cả test dùng case cuối". (Trước 1.22 cần `tt := tt`.) Log `-v` cho thấy `PAUSE`/`CONT`: subtest tạm dừng rồi chạy song song sau khi test cha chạy xong phần tuần tự. | `[chạy]` |
| 7 | §9 TIP 4 `-count=N` | Chạy nhiều lần | Đúng; ngoài ra mặc định `go test` **cache kết quả**: lần 2 in `ok  t  (cached)`; `-count=1` buộc chạy lại (đã chạy). Hay gặp khi test phụ thuộc môi trường/ DB: dùng `-count=1`. | `[chạy]` |
| 8 | Chưa nêu | **Fuzz test** (Go 1.18) | `func FuzzXxx(f *testing.F){ f.Add("seed"); f.Fuzz(func(t *testing.T, s string){ … }) }`; chạy `go test -fuzz=FuzzBuggy -fuzztime=10s`. Đã chạy: tìm ra panic với input **`go00!`** trong **0,3 s**, ghi vào `testdata/fuzz/FuzzBuggy/<hash>` để **tái hiện** bằng `go test -run=FuzzBuggy/<hash>`; thư mục đó nên được commit làm regression test. | `[chạy]` |
| 9 | Chưa nêu | **Example test** | `func ExampleReverse(){ fmt.Println(Reverse("Xin chào")); // Output: oàhc niX }` — `go test` **so khớp output**, đồng thời hiện trong godoc. Đã chạy PASS. | `[chạy]` |
| 10 | Chưa nêu | API mới ở `testing` | Go **1.24**: `t.Context()` (bị hủy **trước** khi `t.Cleanup` chạy; đã chạy: `ctx cancelled before cleanup: true`), `t.Chdir(dir)` (đã chạy), `b.Loop()`. Có sẵn từ trước: `t.Setenv`, `t.TempDir()`, `t.Cleanup()`, `-skip`, `-shuffle=on` (in `-test.shuffle <seed>` để tái hiện). | `[chạy]` |
| 11 | §7 Race test | Output mẫu | Đúng dạng. Đã chạy: `WARNING: DATA RACE`, `Read at 0x… by goroutine 8`, `Previous write at 0x… by goroutine 10` kèm stack tạo goroutine. Lưu ý: mục "Write … by goroutine" hay "Read…" tùy goroutine nào bị phát hiện trước. Chi phí `-race` theo tài liệu: bộ nhớ 5–10×, thời gian 2–20× (Bài 5). | `[chạy]` · `[nguồn]` |
| 12 | §9 TIP 5 coverage | `go tool cover -html` | Cần trình duyệt; trên server dùng `go tool cover -func=c.out` (đã chạy, ví dụ `Divide 100.0%`, tổng `58.3%`). Coverage ≠ chất lượng: hàm có 100 % vẫn có thể sai (Bài 4: `Buggy` 0 % bị fuzz bắt). | `[chạy]` |
| 13 | §5 `gomock` | `defer ctrl.Finish()` | Với `gomock.NewController(t)` **không cần** `ctrl.Finish()` nữa (cleanup tự đăng ký theo `t`). Module nay là **`go.uber.org/mock`** (bài đã đúng); trang pkg.go.dev ghi phiên bản đã xem v0.6.0 (không phải mới nhất). `go install …/mockgen@latest` không chạy được ở đây. | `[nguồn]` · `[chưa chạy]` |
| 14 | §8 `postgres.RunContainer(ctx, testcontainers.WithImage("postgres:16"), …)` | testcontainers | **`RunContainer` đã bị đánh dấu deprecated, dùng `postgres.Run(ctx, "postgres:16", opts...)`** (image là tham số thứ hai). Phiên bản trên pkg.go.dev: v0.45.0 (05/11/2026). Còn `BasicWaitStrategies()` để đợi DB sẵn sàng. Cần Docker daemon — máy kiểm thử không có. | `[nguồn]` pkg.go.dev · `[chưa chạy]` |
| 15 | §3 `assert.InDelta`, `require` | testify | testify là thư viện ngoài; **tất cả có thể thay bằng stdlib**: `if got != want { t.Errorf("got %v, want %v", got, want) }`, `cmp.Diff` (go-cmp) cho struct. `require` ≈ `t.Fatalf`, `assert` ≈ `t.Errorf`. Chưa chạy testify (không tải được). | `[mô hình]` · `[chưa chạy]` |
| 16 | Mới (Go 1.25–1.27) | Công cụ test | **1.25:** `testing/synctest` GA (test code đồng thời với **đồng hồ giả**, không `Sleep` thật); vet analyzer `waitgroup`. **1.26:** `T.ArtifactDir()`; `B.Loop` không còn chặn inline. **1.27:** `synctest.Sleep`; `httptest.NewTestServer`; `go test` chạy vet `stdversion`. (Ở 1.24 synctest chỉ là thử nghiệm sau `GOEXPERIMENT=synctest` — chưa chạy ở đây.) | `[nguồn]` go.dev/doc/go1.25–1.27 · `[chưa chạy]` |

## 2. Kiến thức nền cho người mới

- **File & tên:** `xxx_test.go`; hàm `TestXxx(t *testing.T)`, `BenchmarkXxx(b *testing.B)`, `FuzzXxx(f *testing.F)`, `ExampleXxx()`.
- **`t.Fatal` vs `t.Error`:** `Fatal*` dừng test ngay; `Error*` ghi lỗi rồi chạy tiếp (≈ `require` vs `assert`).
- **`t.Helper()`** đánh dấu hàm hỗ trợ để dòng lỗi trỏ về nơi **gọi**.
- **Thư mục `testdata/`** bị `go build` bỏ qua; để dữ liệu mẫu/golden file/corpus fuzz.
- **Phân loại nhanh:** unit (không I/O), integration (`//go:build integration`, DB thật), e2e. Chạy `go test ./...` mặc định chỉ unit.

```mermaid
flowchart TD
  A[Viết hàm] --> B{Có nhiều case đầu vào/ra?}
  B -- có --> C[Table-driven + t.Run]
  B -- input vô hạn/ parser --> D[Fuzz + corpus]
  B -- hiệu năng --> E[b.Loop + -benchmem + -count=10 + benchstat]
  C --> F[go test -race -shuffle=on -count=1]
```

## 3. Mẫu copy dùng được (đã chạy 1.24)

```go
func TestDivide(t *testing.T) {
    tests := []struct {
        name    string
        a, b    float64
        want    float64
        wantErr error
    }{
        {"normal", 10, 2, 5, nil},
        {"zero", 10, 0, 0, ErrDiv},
    }
    for _, tt := range tests {
        t.Run(tt.name, func(t *testing.T) {
            t.Parallel()
            got, err := Divide(tt.a, tt.b)
            if !errors.Is(err, tt.wantErr) || got != tt.want {
                t.Fatalf("got (%v,%v), want (%v,%v)", got, err, tt.want, tt.wantErr)
            }
        })
    }
}

func BenchmarkReverse(b *testing.B) {
    s := "hello world, this is go"
    for b.Loop() {            // Go 1.24+
        Reverse(s)
    }
}
```
Lệnh: `go test -race -shuffle=on -count=1 ./...`; benchmark: `go test -run xxx -bench . -benchmem -count=10`.

## 4. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Test pass "(cached)" khi bạn đã đổi DB/env | không chạy lại | `-count=1` |
| Mock map nil | `assignment to entry in nil map` | khởi tạo trong constructor |
| `package x_test` mà gọi trần | `undefined: …` | `x.Func` hoặc `package x` |
| Benchmark vòng cũ, kết quả bị loại bỏ | số quá đẹp | `b.Loop()` hoặc gán kết quả vào biến toàn cục |
| Test phụ thuộc thứ tự/`Sleep` | flaky | `-shuffle=on`, `t.Cleanup`, `synctest` (≥1.25) |
| Tin coverage 100 % | vẫn có bug | thêm fuzz + property |
| Dùng `time.Sleep` đợi goroutine | chậm, flaky | channel/`WaitGroup`/`synctest` |
| Không commit `testdata/fuzz` | mất regression | commit corpus lỗi |

## 5. Lab & đáp án gợi ý
1. Viết `Parse(s string) (Doc, error)` (CSV 3 cột) + table test ≥ 8 case (rỗng, thừa cột, ký tự Unicode).
2. Viết `FuzzParse` và chạy 30 s; sửa mọi panic tìm được; commit `testdata/fuzz`.
3. Benchmark hai cách nối chuỗi (`+=` vs `strings.Builder`) bằng `b.Loop` + `-benchmem`; ghi lại alloc/op.
4. Viết `ExampleXxx` cho hàm công khai.
5. Dùng `go test -race -count=20 ./...` để săn flaky.
**Gợi ý 3:** `+=` tạo chuỗi mới mỗi lần (alloc tăng tuyến tính), `strings.Builder` tái dùng buffer.

## 6. Tự kiểm tra
- [ ] `t.Fatal` khác `t.Error` thế nào? Trong testify là cặp nào?
- [ ] Vì sao benchmark kiểu cũ có thể báo 0 alloc?
- [ ] Fuzz test lưu input lỗi ở đâu? Làm sao tái hiện?
- [ ] `go test` hiện `(cached)` nghĩa là gì và tắt thế nào?
- [ ] `Run` hay `RunContainer` trong testcontainers hiện nay?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** table-driven + `t.Parallel`, mock map nil, `t.Context/Cleanup/Setenv/TempDir/Chdir`, Example, `b.Loop` vs vòng cũ, `RunParallel`, fuzz (tìm `go00!`), `-race`, cache `(cached)`/`-count=1`, `-skip`/`-shuffle`, `-coverprofile` + `cover -func`, lỗi `package_test` gọi trần.
> **Chỉ theo tài liệu:** gomock (`go.uber.org/mock`), testcontainers (`Run`, `RunContainer` deprecated), Go 1.25–1.27. **Không chạy:** testify, mockgen, benchstat, Docker.


> **Mục tiêu:** Viết tests chất lượng production — table-driven tests, mocking interfaces, race detection, benchmark và profiling.

---

## 1. Testing Philosophy của Go

```
┌──────────────────────────────────────────────────────────────┐
│              GO TESTING vs JAVA TESTING                      │
├───────────────────────────┬──────────────────────────────────┤
│  Java (JUnit 5)           │  Go (testing package)            │
├───────────────────────────┼──────────────────────────────────┤
│  @Test annotation         │  func TestXxx(t *testing.T)     │
│  @BeforeEach             │  TestMain / setup inline         │
│  @ParameterizedTest      │  Table-driven tests              │
│  Mockito.mock()          │  gomock / testify mock           │
│  assert.assertEquals    │  t.Errorf / testify assert       │
│  Maven test lifecycle    │  go test ./...                   │
│  Separate test config    │  _test.go files                  │
└───────────────────────────┴──────────────────────────────────┘
```

---

## 2. Basic Testing

```go
// File: internal/usecase/document_service_test.go
package usecase_test // "_test" suffix = black-box testing

import (
    "context"
    "testing"
    "github.com/stretchr/testify/assert"
    "github.com/stretchr/testify/require"
)

func TestDocumentService_Create(t *testing.T) {
    // Arrange
    repo := &mockDocumentRepo{}
    svc := NewDocumentService(repo)
    ctx := context.Background()
    
    doc := &Document{Title: "Test Doc", OwnerID: "user-1"}

    // Act
    err := svc.Create(ctx, doc)

    // Assert
    require.NoError(t, err)          // require.X → stop test on fail
    assert.NotEmpty(t, doc.ID)       // assert.X → continue test on fail
    assert.Equal(t, "user-1", doc.OwnerID)
}

// t.Run — subtests (like @Nested in JUnit)
func TestDocumentService_Validate(t *testing.T) {
    t.Run("empty title should fail", func(t *testing.T) {
        doc := &Document{Title: ""}
        err := validateDocument(doc)
        assert.ErrorIs(t, err, ErrValidation)
    })

    t.Run("valid document should pass", func(t *testing.T) {
        doc := &Document{Title: "Valid Title"}
        err := validateDocument(doc)
        assert.NoError(t, err)
    })
}
```

---

## 3. Table-Driven Tests — Go's Superpower

```go
func TestDivide(t *testing.T) {
    // Table of test cases
    tests := []struct {
        name      string
        a, b      float64
        want      float64
        wantErr   bool
    }{
        {name: "normal division",      a: 10, b: 2,   want: 5,   wantErr: false},
        {name: "division by zero",     a: 10, b: 0,   want: 0,   wantErr: true},
        {name: "float division",       a: 7,  b: 2,   want: 3.5, wantErr: false},
        {name: "negative numerator",   a: -6, b: 2,   want: -3,  wantErr: false},
        {name: "both negative",        a: -6, b: -2,  want: 3,   wantErr: false},
    }

    for _, tt := range tests {
        t.Run(tt.name, func(t *testing.T) {
            got, err := divide(tt.a, tt.b)

            if tt.wantErr {
                assert.Error(t, err)
                return
            }

            require.NoError(t, err)
            assert.InDelta(t, tt.want, got, 0.001)
        })
    }
}
```

```
💡 WHY TABLE-DRIVEN?
   ✅ Thêm test case = thêm 1 dòng struct
   ✅ Code DRY — logic test viết 1 lần
   ✅ Parallel-friendly với t.Parallel()
   ✅ Output rõ ràng khi fail: "--- FAIL: TestDivide/division_by_zero"
```

---

## 4. Mocking Interfaces

```go
// Interface cần mock
type DocumentRepository interface {
    FindByID(ctx context.Context, id string) (*Document, error)
    Create(ctx context.Context, doc *Document) error
}

// Option 1: Manual mock (đơn giản nhất)
type mockDocRepo struct {
    docs   map[string]*Document
    findErr error
}

func (m *mockDocRepo) FindByID(ctx context.Context, id string) (*Document, error) {
    if m.findErr != nil {
        return nil, m.findErr
    }
    doc, ok := m.docs[id]
    if !ok {
        return nil, ErrNotFound
    }
    return doc, nil
}

func (m *mockDocRepo) Create(ctx context.Context, doc *Document) error {
    doc.ID = uuid.New().String()
    m.docs[doc.ID] = doc
    return nil
}

// Option 2: testify/mock (feature-rich)
type MockDocRepo struct {
    mock.Mock
}

func (m *MockDocRepo) FindByID(ctx context.Context, id string) (*Document, error) {
    args := m.Called(ctx, id)
    if args.Get(0) == nil {
        return nil, args.Error(1)
    }
    return args.Get(0).(*Document), args.Error(1)
}

// Trong test:
func TestService_GetDocument(t *testing.T) {
    mockRepo := new(MockDocRepo)
    
    // Setup expectations
    mockRepo.On("FindByID", mock.Anything, "doc-123").
        Return(&Document{ID: "doc-123", Title: "Test"}, nil)
    
    svc := NewDocumentService(mockRepo)
    doc, err := svc.GetDocument(context.Background(), "doc-123")
    
    assert.NoError(t, err)
    assert.Equal(t, "doc-123", doc.ID)
    mockRepo.AssertExpectations(t) // Verify all mocked calls were made
}
```

---

## 5. gomock — Code Generation cho Mocks

```bash
# Install
go install go.uber.org/mock/mockgen@latest

# Generate mock
mockgen -source=internal/repository/document_repo.go \
        -destination=internal/repository/mock/document_repo.go \
        -package=mock
```

```go
//go:generate mockgen -source=document_repo.go -destination=mock/document_repo.go

// Generated mock sử dụng
func TestService_WithGomock(t *testing.T) {
    ctrl := gomock.NewController(t)
    defer ctrl.Finish()

    mockRepo := mock.NewMockDocumentRepository(ctrl)
    
    mockRepo.EXPECT().
        FindByID(gomock.Any(), "doc-123").
        Return(&Document{ID: "doc-123"}, nil).
        Times(1)

    svc := NewDocumentService(mockRepo)
    doc, err := svc.GetDocument(context.Background(), "doc-123")
    
    require.NoError(t, err)
    assert.Equal(t, "doc-123", doc.ID)
}
```

---

## 6. Benchmarking

```go
// File: internal/usecase/document_service_bench_test.go
func BenchmarkDocumentService_Create(b *testing.B) {
    svc := setupBenchService()
    ctx := context.Background()
    
    b.ResetTimer() // Không tính setup time
    
    b.RunParallel(func(pb *testing.PB) {
        for pb.Next() {
            doc := &Document{Title: "Bench Doc", OwnerID: "user-1"}
            _ = svc.Create(ctx, doc)
        }
    })
}

// Benchmark với table
func BenchmarkJSON(b *testing.B) {
    type Encoder interface{ Encode(any) []byte }
    
    encoders := []struct {
        name    string
        encoder Encoder
    }{
        {"stdlib json",    stdlibEncoder{}},
        {"sonic json",     sonicEncoder{}},
        {"jsoniter",       jsoniterEncoder{}},
    }
    
    for _, e := range encoders {
        b.Run(e.name, func(b *testing.B) {
            for i := 0; i < b.N; i++ {
                _ = e.encoder.Encode(testDocument)
            }
        })
    }
}
```

```bash
# Run benchmarks
go test -bench=. -benchmem ./...

# Output:
# BenchmarkDocumentService_Create-8    125432    9543 ns/op    2048 B/op    15 allocs/op
#                                      ^iters    ^time/op      ^bytes       ^allocations

# Compare benchmarks
go test -bench=. > old.txt
# make changes
go test -bench=. > new.txt
benchstat old.txt new.txt
```

---

## 7. Race Condition Detection

```go
// Code có race condition
var counter int

func TestRaceCondition(t *testing.T) {
    var wg sync.WaitGroup
    for i := 0; i < 100; i++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            counter++ // ⚠ DATA RACE!
        }()
    }
    wg.Wait()
}
```

```bash
go test -race ./...
# OUTPUT:
# WARNING: DATA RACE
# Write at 0x00c000018230 by goroutine 8:
#   main.TestRaceCondition.func1()
#       .../service_test.go:12 +0x3c
# Previous write at 0x00c000018230 by goroutine 7:
#   main.TestRaceCondition.func1()
#       .../service_test.go:12 +0x3c
```

---

## 8. Integration Tests

```go
//go:build integration

package repository_test

func TestDocumentRepo_Integration(t *testing.T) {
    // Dùng testcontainers-go để spin up PostgreSQL
    ctx := context.Background()
    
    container, err := postgres.RunContainer(ctx,
        testcontainers.WithImage("postgres:16"),
        postgres.WithDatabase("testdb"),
        postgres.WithUsername("test"),
        postgres.WithPassword("test"),
    )
    require.NoError(t, err)
    defer container.Terminate(ctx)
    
    connStr, _ := container.ConnectionString(ctx, "sslmode=disable")
    
    db, err := gorm.Open(postgres.Open(connStr))
    require.NoError(t, err)
    db.AutoMigrate(&Document{})
    
    repo := NewDocumentRepo(db)
    
    // Test với real database
    doc := &Document{Title: "Integration Test"}
    err = repo.Create(ctx, doc)
    require.NoError(t, err)
    assert.NotEmpty(t, doc.ID)
}
```

---

## 9. Tips & Tricks

```
💡 TIP 1: Parallel tests tăng tốc
   func TestXxx(t *testing.T) {
       t.Parallel() // Run this test in parallel with others
   }

💡 TIP 2: TestMain cho global setup/teardown
   func TestMain(m *testing.M) {
       setup()
       code := m.Run()
       teardown()
       os.Exit(code)
   }

💡 TIP 3: t.Helper() trong helper functions
   func assertValidDoc(t *testing.T, doc *Document) {
       t.Helper() // Stack trace points to caller, not this function
       assert.NotEmpty(t, doc.ID)
   }

💡 TIP 4: -count=N để run tests nhiều lần (flaky test detection)
   go test -count=10 -race ./...

💡 TIP 5: Coverage với HTML report
   go test -coverprofile=coverage.out ./...
   go tool cover -html=coverage.out
```

---

## 10. Tổng kết Bài 8

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Table-driven tests = Go's best practice         │
│  ✅ t.Run() cho subtests, t.Parallel() cho speed    │
│  ✅ Manual mock cho simple, gomock cho complex      │
│  ✅ -race flag bắt buộc trong CI/CD                 │
│  ✅ -benchmem để xem allocations (performance)      │
│  ✅ testcontainers cho integration tests            │
│  ✅ require.X dừng test, assert.X tiếp tục         │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-9-Net-Http-Deep|Bài 9: net/http Deep Dive]]

---
*Tags: #go #testing #benchmark #mock #table-driven #zero-to-hero*
