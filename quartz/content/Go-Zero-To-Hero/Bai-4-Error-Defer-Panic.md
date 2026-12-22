---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 4: Error Handling, defer, panic & recover

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, 2 vCPU, 1 lần chạy. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` (suy luận từ spec) · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn viết được xử lý lỗi **đúng kiểu Go** mà không rơi vào 5 bẫy kinh điển: *typed-nil error*, *mất chuỗi lỗi vì `%v`*, *defer trong vòng lặp*, *commit khi panic*, *recover không bắt được*. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Bài 2]] (interface, nil), [[Go-Zero-To-Hero/Bai-3-Goroutines-Channels|Bài 3]].

```mermaid
flowchart TD
  F["Hàm có thể thất bại"] --> R{"Lỗi do dữ liệu/môi trường<br/>(file thiếu, mạng, input sai)?"}
  R -- "có" --> E["return error: gọi bên ngoài quyết định"]
  R -- "không: bug/vi phạm bất biến" --> P["panic"]
  E --> W["Bọc ngữ cảnh: fmt.Errorf với %w"]
  W --> C{"Nơi kiểm tra"}
  C --> I["errors.Is: so với giá trị sentinel"]
  C --> A["errors.As / errors.AsType: lấy kiểu cụ thể"]
  P --> RC["recover ở biên: HTTP handler, worker, main"]
```

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §5 `transfer` (defer commit/rollback) | `err == nil → Commit()` trong defer | **Có lỗi nghiêm trọng khi panic.** Nếu code giữa chừng panic, lúc defer chạy `err` vẫn là `nil` ⇒ nhánh `else` gọi **`Commit()`** trên giao dịch dở dang. Mô phỏng: `transferOrig` khi panic → log `[COMMIT]`; bản sửa → `[ROLLBACK]`. Mẫu an toàn: `committed := false; defer func(){ if !committed { tx.Rollback() } }(); … if err = tx.Commit(); err != nil { return err }; committed = true`. (Hoặc `defer tx.Rollback()` ngay sau `Begin` — với `database/sql`, Rollback sau Commit chỉ trả `sql.ErrTxDone`, vô hại.) | `[chạy]` (mô phỏng Tx) |
| 2 | §3 `fmt.Errorf("…: %w", err)` | Bọc lỗi | Đúng. Đã chạy: `wrapped == ErrDocNotFound` → **false**, `errors.Is(wrapped, ErrDocNotFound)` → **true**. Bọc bằng `%v` thay vì `%w` **làm đứt chuỗi** (`errors.Is` → false). Từ **Go 1.20** một `Errorf` có thể có **nhiều `%w`**: `Is` đúng với cả hai. | `[chạy]` |
| 3 | §2 `ValidationError` trả `&ValidationError{…}` | Kiểu lỗi tùy biến | Đúng, nhưng có bẫy: hàm khai báo trả `error` mà bạn trả **con trỏ nil có kiểu** (`var e *ValidationError; return e`) thì `err != nil` là **true** (đã chạy). Luôn `return nil` literal khi không lỗi; đừng khai báo biến con trỏ kiểu lỗi rồi trả về qua `error`. | `[chạy]` |
| 4 | §1 bảng "Stacktrace: No stacktrace (default)" | Stack | Đúng cho **error value**; còn **panic** luôn in stack (goroutine, file:line). Muốn stack ở error phải tự thêm (log `debug.Stack()` tại biên, hoặc thư viện). | `[chạy]` (panic có stack) |
| 5 | §6 middleware recover | "recover từng request" | `net/http` **tự recover panic mỗi kết nối**: handler panic → server **không chết**, log stack, client nhận `EOF`; request sau vẫn trả `ok`. Vậy middleware của bạn để trả **500 JSON đẹp**, ghi metric/ID; và nên **re-panic `http.ErrAbortHandler`** (giá trị đặc biệt) thay vì nuốt. | `[chạy]` · `[nguồn]` (ErrAbortHandler) |
| 6 | §6 `recover()` bắt mọi panic | Phạm vi | **Panic trong goroutine khác không bị `recover` của goroutine cha bắt**: chạy `go func(){ panic("in goroutine") }()` với `defer recover()` ở `main` → chương trình **crash** (exit 2), "main recover" không in. Mỗi goroutine bạn tạo cần `defer recover` riêng (nhất là trong handler spawn goroutine). | `[chạy]` |
| 7 | §6 `recover()` | "trong defer" | Chính xác hơn: `recover` chỉ có tác dụng khi được **gọi trực tiếp bởi hàm bị defer**. `defer func(){ helperRecover() }()` — helper gọi `recover()` gián tiếp → trả `nil`, panic **tiếp tục** (đã chạy: `outer recovered: boom`); còn `defer helperRecover()` (gọi trực tiếp) → bắt được. | `[chạy]` |
| 8 | §6 `panic` bảng | `panic(nil)` | Từ **Go 1.21**, `panic(nil)` không còn trả `recover()==nil`: nó thành `*runtime.PanicNilError` ("panic called with nil argument"), nên `recover() != nil` đúng. Lỗi runtime (chia 0, index, nil deref) là `runtime.Error`: `integer divide by zero`, `index out of range [3] with length 0`, `invalid memory address or nil pointer dereference`. | `[chạy]` |
| 9 | §8.5.1 `errors.Join` ví dụ cuối | `errors.Is(err, ErrValidation)` | Trong ví dụ, lỗi con tạo bằng `fmt.Errorf("…")` **không `%w`** nên `errors.Is(err, ErrValidation)` sẽ **false**. Phải `fmt.Errorf("document %s: %w", d.ID, ErrValidation)`. Đã chạy: `Join(nil,nil) == nil`; `Join(a,b,c).Error()` nối bằng **`\n`**; `errors.As`/`Is` duyệt vào mọi nhánh (`As=true Is=true`). | `[chạy]` · `[mô hình]` (lỗi trong ví dụ) |
| 10 | §8.5.2 re-panic `r.(net.Error)` | Ví dụ | Panic runtime **không phải** `net.Error` (đã chạy: `false`); lỗi mạng bình thường là **giá trị trả về**, không panic. Điều kiện hợp lý hơn: `if re, ok := r.(runtime.Error); ok { … }` hoặc kiểm một sentinel riêng. Khi re-panic, Go ≤1.24 in `panic: first [recovered]` rồi `panic: first`; **Go 1.25** đổi thành `[recovered, repanicked]` cho gọn. | `[chạy]` (1.24) · `[nguồn]` (1.25) |
| 11 | §8.5.3 defer trong loop | "có thể chạm giới hạn fd" | Đã chạy với `ulimit -n 256`: mở file trong vòng lặp có `defer f.Close()` → lỗi **`too many open files` sau 248 lần**. Đúng như bài cảnh báo; cách sửa (tách hàm con hoặc đóng ngay `f.Close()` cuối mỗi vòng) đúng. | `[chạy]` |
| 12 | Chưa nêu | Chi phí `defer` | Đo `Lock/Unlock` có `defer` vs không: **≈15,0 ns vs ≈14,0 ns** (3 lần, 2 triệu vòng). Từ Go 1.14 defer "mở" (open-coded) gần như không tốn thêm ⇒ **đừng bỏ defer vì sợ chậm**. | `[đo]` |
| 13 | Chưa nêu | Ngữ nghĩa defer | `defer fmt.Println(x)` **tính đối số lúc `defer`** (in `1` dù sau đó `x=3`), còn closure `defer func(){…x…}()` **thấy giá trị cuối** (`3`). LIFO: vòng lặp 1..3 in `d3 d2 d1`. Defer có thể **sửa named result**: `func() (n int){ defer func(){ n*=2 }(); return 21 }` trả **42**. | `[chạy]` |
| 14 | Mới (Go 1.26) | `errors.AsType` | `func AsType[E error](err error) (E, bool)` (đã thêm ở **Go 1.26**): thay `var ve *ValidationError; errors.As(err,&ve)` bằng `if ve, ok := errors.AsType[*ValidationError](err); ok { … }` — type-safe, không cần khai báo biến trước, duyệt cả nhánh `Unwrap() []error` (kể cả `Join`). | `[nguồn]` pkg.go.dev/errors · `[chưa chạy]` |
| 15 | Mới (Go 1.25) | Kiểm tra `err` | Go 1.25 sửa một lỗi trình biên dịch: **code dùng kết quả (ví dụ `f.Name()`) trước khi kiểm tra `err`** có thể trước kia "chạy lọt" nhưng nay **panic nil-pointer**. Quy tắc: luôn `if err != nil` **trước** khi chạm vào giá trị trả về. | `[nguồn]` go.dev/doc/go1.25 |
| 16 | §7 handler map lỗi | `c.JSON(404, gin.H{"error": docErr.Error()})` | Logic `errors.As` + `errors.Is` đúng: với `DocumentError{Wrapped: ErrDocNotFound}` có `Unwrap()`, `Is(notfound)=true`, `Is(unauth)=false` (đã chạy). Nhưng **đừng trả `err.Error()` thô cho client** — có thể lộ chi tiết nội bộ (SQL, đường dẫn). Trả mã ổn định (`DOC_NOT_FOUND`) và log chi tiết ở server. | `[chạy]` · `[mô hình]` (bảo mật) |
| 17 | Cấu trúc file | `# 8. Tips & Tricks` ở cuối | File có **hai H1** (H1 thứ hai "8. Tips & Tricks" là mục 8.5 bị chèn sai cấp). Nội dung vẫn đọc được; chưa sửa để không làm mất ghi chú gốc. | quan sát |

## 2. Quy tắc 6 dòng (thuộc lòng)

1. Hàm có thể thất bại → trả `error` cuối cùng; **kiểm `err` ngay**.
2. Bọc khi **đi lên** một tầng: `fmt.Errorf("getUser(%s): %w", id, err)` — dùng `%w`, không phải `%v`.
3. So sánh bằng `errors.Is` / `errors.As` (hoặc `AsType` ≥1.26), **không** dùng `==` với lỗi có thể bị bọc.
4. Chỉ log hoặc trả — **không làm cả hai** ở mọi tầng (log trùng lặp).
5. `panic` chỉ cho bug/bất biến; `recover` chỉ ở **biên** (handler, worker, `main`) và chỉ bắt thứ bạn hiểu; phần còn lại re-panic.
6. `defer` ngay sau khi acquire (`Open`, `Lock`, `Begin`) — nhưng **không trong vòng lặp dài**.

## 3. Mẫu "giao dịch an toàn" (đã chạy, giả lập)

```go
func transfer(tx Tx) (err error) {
    committed := false
    defer func() {
        if !committed { tx.Rollback() }      // chạy cả khi panic
    }()
    if err = deduct(tx); err != nil { return err }
    if err = credit(tx); err != nil { return err }
    if err = tx.Commit(); err != nil { return err }
    committed = true
    return nil
}
```
Khi panic: `committed=false` → `Rollback` (đã thấy `[ROLLBACK]`). Panic vẫn tiếp tục bay lên — đúng ý đồ.

## 4. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `return err` trần ở mọi tầng | Log `"not found"` không biết ở đâu | `fmt.Errorf("ctx: %w", err)` |
| `fmt.Errorf("…%v", err)` | `errors.Is` luôn false | dùng `%w` |
| Trả con trỏ lỗi nil qua `error` | `err != nil` luôn true | `return nil` tường minh |
| Panic trong goroutine | cả chương trình sập | `defer recover` ở đầu mỗi goroutine "bên ngoài vòng đời request" |
| `defer` trong `for` mở file | `too many open files` | hàm con hoặc đóng tay |
| Nuốt panic không phân biệt | bug ẩn | recover rồi re-panic nếu không nhận ra |
| Commit trong defer khi `err==nil` + panic | **ghi dữ liệu dở dang** | mẫu `committed` ở §3 |

## 5. Lab & đáp án gợi ý
1. Viết `ErrNotFound` + `NotFoundError{ID string}` có `Unwrap`; hàm ba tầng `repo → svc → handler` mỗi tầng bọc 1 lần; ở handler dùng `errors.Is` và `errors.As`. Kiểm tra: in `err` thấy cả chuỗi ngữ cảnh.
2. Tái hiện bẫy typed-nil rồi sửa. (Đáp án: trả `nil` literal.)
3. Mô phỏng `Tx` (như §3) và chứng minh rollback khi panic bằng slice log.
4. Viết `worker(ctx)` có `defer func(){ if r := recover(); r != nil { log … } }()` và kiểm tra panic trong goroutine **không** sập chương trình.
5. Với `ulimit -n 64`, dùng `defer` trong loop mở file và quan sát lỗi, sau đó sửa bằng hàm con.

## 6. Tự kiểm tra
- [ ] Vì sao `err == ErrNotFound` sai với lỗi đã bọc?
- [ ] `defer fmt.Println(x)` và `defer func(){ fmt.Println(x) }()` khác nhau thế nào?
- [ ] Vì sao pattern `if err != nil { Rollback } else { Commit }` trong defer nguy hiểm khi panic?
- [ ] `recover()` có bắt được panic ở goroutine con không?
- [ ] Nêu 2 điều `errors.AsType` (Go 1.26) cải thiện so với `errors.As`.

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** `errors.New`/`Is`/`As`/`Join`/nhiều `%w`; typed-nil; recover (chia 0, index, nil, `panic(nil)`); recover trực tiếp vs gián tiếp; defer (đối số, closure, named result, LIFO); net/http handler panic; panic trong goroutine; re-panic; defer-trong-loop (`ulimit -n 256`); mô phỏng Tx; benchmark defer.
> **Chỉ theo tài liệu:** `errors.AsType` (1.26), `[recovered, repanicked]` và sửa nil-check (1.25).


> **Mục tiêu:** Nắm vững triết lý xử lý lỗi của Go — error-as-value, defer stack, panic/recover pattern. So sánh sâu với Java exceptions và Rust Result<T,E>.

---

## 1. Triết lý Error của Go

```
┌──────────────────────────────────────────────────────────────┐
│               ERROR PHILOSOPHY COMPARISON                    │
├──────────────┬──────────────────┬───────────────────────────┤
│  Java        │  Rust            │  Go                       │
├──────────────┼──────────────────┼───────────────────────────┤
│  throw/catch │  Result<T, E>    │  (value, error) pair      │
│  Exception   │  Ok(v)/Err(e)    │  error interface          │
│  Hidden flow │  Explicit match  │  Explicit if err != nil   │
│  Stacktrace  │  No implicit     │  No stacktrace (default)  │
│  Checked/    │  Propagate with  │  Propagate with           │
│  Unchecked   │  ? operator      │  return err               │
└──────────────┴──────────────────┴───────────────────────────┘

Go RULE: Errors are VALUES, not exceptions.
→ Errors phải được xử lý TƯỜNG MINH.
→ Không có "hidden control flow" như Java exceptions.
```

---

## 2. error Interface — Cơ bản nhất

```go
// error là interface đơn giản nhất trong Go
type error interface {
    Error() string
}

// Cách tạo error đơn giản
err1 := errors.New("something went wrong")
err2 := fmt.Errorf("user %d not found", 42)

// Custom error type
type ValidationError struct {
    Field   string
    Message string
}

func (e *ValidationError) Error() string {
    return fmt.Sprintf("validation failed on %s: %s", e.Field, e.Message)
}

// Sử dụng
func validateAge(age int) error {
    if age < 0 {
        return &ValidationError{Field: "age", Message: "must be non-negative"}
    }
    if age > 150 {
        return &ValidationError{Field: "age", Message: "unrealistic value"}
    }
    return nil // nil = no error
}
```

---

## 3. Error Wrapping — Thêm Context

```
┌──────────────────────────────────────────────────────────────┐
│                  ERROR WRAPPING CHAIN                        │
│                                                              │
│  Original:  "connection refused"                             │
│       │ fmt.Errorf("connect to DB: %w", err)                │
│       ▼                                                      │
│  Layer 1: "connect to DB: connection refused"               │
│       │ fmt.Errorf("initialize service: %w", err)           │
│       ▼                                                      │
│  Layer 2: "initialize service: connect to DB: ..."          │
│                                                              │
│  Unwrap:   errors.Is(err, ErrConnRefused) → true ✅         │
│  Extract:  errors.As(err, &connErr)       → true ✅         │
└──────────────────────────────────────────────────────────────┘
```

```go
// Sentinel errors (pre-defined, like Java's specific exceptions)
var (
    ErrNotFound   = errors.New("not found")
    ErrForbidden  = errors.New("forbidden")
    ErrValidation = errors.New("validation error")
)

// Wrapping với %w
func getUser(id string) (*User, error) {
    user, err := db.Find(id)
    if err != nil {
        return nil, fmt.Errorf("getUser(%s): %w", id, err)
        // Thêm context mà không mất error gốc
    }
    return user, nil
}

// errors.Is — kiểm tra error trong chain
err := getUser("123")
if errors.Is(err, ErrNotFound) {
    // Xử lý not found, dù err có nhiều lớp wrap
}

// errors.As — extract type cụ thể
var valErr *ValidationError
if errors.As(err, &valErr) {
    fmt.Println("Field:", valErr.Field)
}
```

---

## 4. Pattern: Multiple Return Values

```go
// ❌ Java style — sai cách
func divide(a, b float64) float64 {
    if b == 0 {
        panic("division by zero") // ĐỪNG dùng panic cho business logic
    }
    return a / b
}

// ✅ Go idiom
func divide(a, b float64) (float64, error) {
    if b == 0 {
        return 0, fmt.Errorf("divide: divisor cannot be zero")
    }
    return a / b, nil
}

// Named return values (hữu ích cho defer + cleanup)
func openFile(path string) (f *os.File, err error) {
    f, err = os.Open(path)
    if err != nil {
        return // return f=nil, err=<lỗi>
    }
    return // return f=<file>, err=nil
}
```

---

## 5. defer — Stack-based Cleanup

```
┌──────────────────────────────────────────────────────────────┐
│                   DEFER STACK (LIFO)                         │
│                                                              │
│  func processFile() {                                        │
│      defer fmt.Println("3rd — last defer")  ← push 1st      │
│      defer fmt.Println("2nd — middle defer") ← push 2nd     │
│      defer fmt.Println("1st — first defer")  ← push 3rd     │
│      // ... function body ...                                │
│  }                                                           │
│                                                              │
│  Output order (LIFO — Last In, First Out):                   │
│  "1st — first defer"                                         │
│  "2nd — middle defer"                                        │
│  "3rd — last defer"                                          │
│                                                              │
│  Defer luôn chạy khi function return — dù return bình        │
│  thường HAY do panic!                                        │
└──────────────────────────────────────────────────────────────┘
```

```go
// Dùng defer cho resource cleanup
func readConfig(path string) ([]byte, error) {
    f, err := os.Open(path)
    if err != nil {
        return nil, fmt.Errorf("readConfig: %w", err)
    }
    defer f.Close() // LUÔN đóng file, dù return ở đâu

    return io.ReadAll(f)
}

// Defer với database transaction
func transfer(from, to string, amount float64) (err error) {
    tx, err := db.Begin()
    if err != nil {
        return
    }
    defer func() {
        if err != nil {
            tx.Rollback() // Rollback nếu có lỗi
        } else {
            err = tx.Commit() // err có thể thay đổi ở đây!
        }
    }()

    // Thực hiện operations...
    err = deduct(tx, from, amount)
    if err != nil { return }
    
    err = credit(tx, to, amount)
    return
}

// Defer để đo thời gian (common pattern)
func measureTime(name string) func() {
    start := time.Now()
    return func() {
        fmt.Printf("%s took %v\n", name, time.Since(start))
    }
}

func heavyOp() {
    defer measureTime("heavyOp")()  // Chú ý dấu () cuối
    // ... heavy work ...
}
```

---

## 6. panic & recover

```
┌──────────────────────────────────────────────────────────────┐
│                  PANIC vs ERROR                              │
│                                                              │
│  Dùng error cho:              Dùng panic cho:               │
│  ─────────────────            ──────────────────            │
│  - Business logic failures    - Programming errors           │
│  - Expected failure cases     - Invariant violations         │
│  - I/O errors                 - nil pointer (Go runtime)    │
│  - Validation failures        - Index out of bounds          │
│  - Network errors             - Type assertion failure       │
│                               - Startup fatal config error   │
│                                                              │
│  RULE: panic = "this should NEVER happen in correct code"   │
└──────────────────────────────────────────────────────────────┘
```

```go
// recover() — bắt panic trước khi crash
func safeDiv(a, b int) (result int, err error) {
    defer func() {
        if r := recover(); r != nil {
            err = fmt.Errorf("recovered from panic: %v", r)
        }
    }()
    return a / b, nil // Sẽ panic nếu b == 0
}

// Pattern: HTTP server — recover từng request
func recoveryMiddleware(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        defer func() {
            if err := recover(); err != nil {
                log.Printf("panic: %v\n%s", err, debug.Stack())
                http.Error(w, "Internal Server Error", 500)
            }
        }()
        next.ServeHTTP(w, r)
    })
}
```

---

## 7. Case Study: PDMS Document Service Error Handling

```go
// Domain errors
type DocumentError struct {
    Code    string
    DocID   string
    Wrapped error
}

func (e *DocumentError) Error() string {
    return fmt.Sprintf("[%s] document %s: %v", e.Code, e.DocID, e.Wrapped)
}

func (e *DocumentError) Unwrap() error { return e.Wrapped }

var (
    ErrDocNotFound  = errors.New("document not found")
    ErrDocArchived  = errors.New("document is archived")
    ErrUnauthorized = errors.New("unauthorized access")
)

// Service layer — wrap errors với context
func (s *DocumentService) GetDocument(ctx context.Context, id, userID string) (*Document, error) {
    doc, err := s.repo.FindByID(ctx, id)
    if err != nil {
        if errors.Is(err, sql.ErrNoRows) {
            return nil, &DocumentError{
                Code:    "DOC_NOT_FOUND",
                DocID:   id,
                Wrapped: ErrDocNotFound,
            }
        }
        return nil, fmt.Errorf("GetDocument: %w", err)
    }

    if doc.OwnerID != userID {
        return nil, &DocumentError{
            Code:    "UNAUTHORIZED",
            DocID:   id,
            Wrapped: ErrUnauthorized,
        }
    }

    return doc, nil
}

// Handler layer — map errors to HTTP status
func (h *Handler) GetDocument(c *gin.Context) {
    doc, err := h.svc.GetDocument(c.Request.Context(), c.Param("id"), c.GetString("userID"))
    if err != nil {
        var docErr *DocumentError
        if errors.As(err, &docErr) {
            switch {
            case errors.Is(err, ErrDocNotFound):
                c.JSON(404, gin.H{"error": docErr.Error()})
            case errors.Is(err, ErrUnauthorized):
                c.JSON(403, gin.H{"error": docErr.Error()})
            default:
                c.JSON(500, gin.H{"error": "internal error"})
            }
            return
        }
        c.JSON(500, gin.H{"error": "internal error"})
        return
    }
    c.JSON(200, doc)
}
```

---

## 8. Tips & Tricks

```
💡 TIP 1: Luôn wrap error với context
   ✅  return fmt.Errorf("createUser: %w", err)
   ❌  return err  // Mất context — khó debug

💡 TIP 2: Sentinel errors phải unexported nếu chỉ dùng nội bộ
   ✅  var errTimeout = errors.New("timeout")  // lowercase
   ✅  var ErrNotFound = errors.New(...)       // uppercase nếu public API

💡 TIP 3: errors.Is/As thay vì so sánh == trực tiếp
   ✅  errors.Is(err, ErrNotFound)
   ❌  err == ErrNotFound  // Không hoạt động với wrapped errors

💡 TIP 4: defer f.Close() ngay sau khi mở file/connection
   ✅  f, err := os.Open(...); if err != nil { return }; defer f.Close()

💡 TIP 5: Không dùng panic cho business logic
   ❌  panic("user not found")  // WRONG
   ✅  return nil, ErrNotFound  // RIGHT
```

---

## 9. Tổng kết Bài 4

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ error là interface{Error() string} đơn giản     │
│  ✅ fmt.Errorf("%w", err) để wrap giữ chain         │
│  ✅ errors.Is kiểm tra type trong chain             │
│  ✅ errors.As extract type cụ thể từ chain          │
│  ✅ defer chạy LIFO khi function return (dù panic)  │
│  ✅ panic = programming error, error = business     │
│  ✅ recover() trong defer để bắt panic              │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-5-Modules-Tooling|Bài 5: Packages, Modules & Go Tooling]]

---
*Tags: #go #error-handling #defer #panic #recover #zero-to-hero*
# 8. Tips & Tricks


## 8.5 Bổ sung (17/08/2026): `errors.Join`, Re-panic & Defer-trong-loop

> Rà soát lại Nhóm 2 (Error handling) so với gobyexample.com: Errors/Custom Errors/Panic/Defer/Recover đã cover đủ ở trên. 3 điểm sau là bổ sung cho case thực chiến hay gặp mà bài gốc chưa nói tới.

### 8.5.1 `errors.Join` (Go 1.20+) — gom nhiều lỗi, đừng fail-fast khi validate batch

```go
// Trường hợp PDMS rất thật: validate batch upload 50 document — nếu chỉ
// return lỗi ĐẦU TIÊN, user phải sửa từng lỗi một, submit lại 50 lần
func validateBatch(docs []Document) error {
    var errs []error
    for _, d := range docs {
        if d.ID == "" {
            errs = append(errs, fmt.Errorf("document at index missing ID"))
        }
        if d.Amount < 0 {
            errs = append(errs, fmt.Errorf("document %s: amount negative", d.ID))
        }
    }
    return errors.Join(errs...) // nil nếu errs rỗng — an toàn gọi cả khi không có lỗi
}

err := validateBatch(docs)
if err != nil {
    fmt.Println(err) // in TẤT CẢ lỗi, mỗi lỗi 1 dòng
}
// errors.Is / errors.As vẫn hoạt động ĐÚNG trên error đã Join — tự động
// duyệt qua từng lỗi con trong cây lỗi gộp
if errors.Is(err, ErrValidation) { ... }
```

### 8.5.2 Re-panic — recover() không có nghĩa là "nuốt mọi panic"

```go
func safeHandler() {
    defer func() {
        if r := recover(); r != nil {
            if _, ok := r.(net.Error); ok {
                log.Printf("recovered network panic: %v", r) // panic ĐÃ BIẾT, xử lý được
                return
            }
            panic(r) // panic KHÔNG rõ nguyên nhân — re-panic, đừng âm thầm nuốt lỗi lạ
        }
    }()
    doWork()
}
```

⚠ Recover "nuốt" mọi panic không phân biệt loại là anti-pattern nguy hiểm — nó biến lỗi nghiêm trọng (nil pointer do bug thật) thành im lặng bỏ qua, khó phát hiện trong production. Chỉ recover những gì bạn THỰC SỰ hiểu và xử lý được, còn lại re-panic để crash sớm, lộ bug ngay thay vì ẩn đi.

### 8.5.3 Trap: `defer` trong vòng lặp không chạy cho tới khi CẢ FUNCTION return

```go
// ❌ Mở 1000 file, tất cả defer f.Close() dồn lại tới cuối processAll()
// mới chạy — có thể chạm giới hạn file descriptor của OS trước khi xong
func processAll(paths []string) error {
    for _, p := range paths {
        f, err := os.Open(p)
        if err != nil {
            return err
        }
        defer f.Close() // ⚠ KHÔNG đóng ngay sau mỗi vòng lặp!
        process(f)
    }
    return nil // Close() của TẤT CẢ 1000 file chỉ chạy TỪ ĐÂY
}

// ✅ Tách logic mỗi file vào function riêng — defer chạy khi function
// con return, không phải khi processAll() return
func processAll(paths []string) error {
    for _, p := range paths {
        if err := processOne(p); err != nil {
            return err
        }
    }
    return nil
}

func processOne(path string) error {
    f, err := os.Open(path)
    if err != nil {
        return err
    }
    defer f.Close() // đóng ngay khi processOne() return, đúng như mong đợi
    return process(f)
}
```
