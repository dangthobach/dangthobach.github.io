---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 6: Interfaces Deep Dive & Generics

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, 2 vCPU, số đo là *best of 5*, chỉ so bậc độ lớn. GORM không tải được nên ví dụ repository dùng giả lập. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn: (1) biết *vì sao* `Dog{}` không thỏa interface khi method có pointer receiver, (2) không còn bị bẫy typed-nil, (3) viết generic đúng (biết `~`, `comparable`, `cmp.Ordered`) và biết khi nào **không** nên dùng generic, (4) hiểu chi phí thật của interface/generic. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Bài 2]], [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]].

```mermaid
flowchart TD
  Q{"Cần cùng một thuật toán cho nhiều kiểu?"}
  Q -- "các kiểu có cùng HÀNH VI (method)" --> I["interface: Sound(), Read()..."]
  Q -- "các kiểu có cùng PHÉP TOÁN / cấu trúc dữ liệu" --> G["generics: Map, Set, Stack"]
  Q -- "chỉ 1-2 kiểu cụ thể" --> C["viết hàm cụ thể, đừng trừu tượng sớm"]
```
**Quy tắc ngón tay cái:** "bắt đầu bằng kiểu cụ thể → thấy trùng lặp thật → mới tách interface/generic".

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §5 `type Number interface{ int \| … \| float64 }` + `Sum` | Constraint | **Thiếu `~`**: kiểu tự định nghĩa `type MyInt int` **không** thỏa. Lỗi thật: `MyInt does not satisfy Number (possibly missing ~ for int in Number)`. Dùng `~int \| ~int64 \| ~float64` (đã chạy `Sum2([]MyInt{1,2})=3`), hoặc `cmp.Ordered` (Go 1.21) cho so sánh. | `[chạy]` |
| 2 | §5 `fmt.Println(Sum([]float64{1.1, 2.2})) // 3.3` | Giá trị in | **In ra `3.3000000000000003`** (float64 nhị phân). Đừng so sánh `==` số thực; làm tròn khi hiển thị. | `[chạy]` |
| 3 | §5 "Generics … No runtime overhead" | Chi phí | **Không hoàn toàn đúng.** Go dùng *GC-shape stenciling*: các kiểu con trỏ chia sẻ một bản sinh mã + "dictionary", nên gọi method qua type parameter **không rẻ như gọi trực tiếp**. Đo: gọi `Double()` qua interface ≈ **1,3–1,65 ns**, qua `generic[T Doubler]` ≈ **1,08 ns**, gọi trực tiếp (có thể inline) ≈ **0,53 ns**. Với phép tính thuần số (`Sum` trên `[]int` 1000 phần tử): concrete **265 ns**, generic **257 ns** — không chậm hơn. Kết luận: generic tốt cho container/thuật toán; nếu cần gọi method nóng, đo trước. | `[đo]` |
| 4 | §3 "Interface value (16 bytes)" | Kích thước | Đúng: `unsafe.Sizeof` của `any`, `error`, `Animal`, `string` đều **16 B** (hai từ; với interface có method thì từ đầu là *itab*, với `any` là *type*). | `[chạy]` |
| 5 | §3 typed-nil trap | `var p *MyError = nil; return p` | Đúng, đã chạy: `err != nil` → **true**. Bổ sung: **gọi method trên con trỏ nil trong interface vẫn chạy** nếu method xử lý `nil` (`(*Dog)(nil).Sound()` trả `"nil-dog"`), nên bug thường chỉ lộ khi chạm field. | `[chạy]` |
| 6 | §4 type assertion | "unsafe (panics)" | Thông báo thật: `interface conversion: io.Writer is *os.File, not *bytes.Buffer`; với interface rỗng nil: `interface conversion: interface {} is nil, not int`. Luôn dùng dạng `v, ok := x.(T)` khi không chắc. Type switch có `case nil` hoạt động (đã chạy: `nil`). | `[chạy]` |
| 7 | Chưa nêu | Method set | **Bẫy #1 của người mới:** khi method có *pointer receiver*, `var a Animal = Dog{}` **không compile**: `Dog does not implement Animal (method Sound has pointer receiver)`; phải dùng `&Dog{}`. Mẹo kiểm tra lúc biên dịch: `var _ Animal = (*Dog)(nil)` (đã chạy, compile ok). | `[chạy]` |
| 8 | §2 interface chồng | `ReadWriter` nhúng 2 interface | Nhúng nhiều interface có **trùng method** (ví dụ cùng có `Close()`) được phép từ **Go 1.14** (đã chạy: `RW{R; W}` với `Close` chung compile). | `[chạy]` |
| 9 | §5 `PostgresRepo.FindByID` | `return &entity, result.Error` | Trả **con trỏ khác nil kèm lỗi** — caller dễ quên kiểm `err` và dùng entity rỗng. Chuẩn: `if err != nil { return nil, err }; return &entity, nil`. Struct còn có field `table` không dùng. Không chạy được GORM ở đây. | `[mô hình]` · `[chưa chạy]` |
| 10 | §5 `type UserRepo = PostgresRepo[User, string]` | Alias | Hợp lệ (alias cho kiểu đã khởi tạo). Từ **Go 1.24** còn có **generic type alias**: `type Set[T comparable] = map[T]struct{}` (đã chạy, `Set[string]{"x":{}}` có len 1). | `[chạy]` |
| 11 | §6 Map/Filter/Reduce | Tự viết | Chạy đúng (`[a c] 55`). Nhưng thư viện chuẩn đã có sẵn: `slices.Contains/IndexFunc/Sort/…`, `maps.Keys/Values`, `cmp.Compare`; từ **Go 1.23** có `iter.Seq` + range-over-func (Bài 37). Chỉ tự viết `Map/Filter/Reduce` khi stdlib chưa có. Go không có `slices.Map` nên 3 hàm này vẫn hữu ích. | `[chạy]` · `[nguồn]` |
| 12 | §8 TIP 5 `Contains[T comparable]` | `comparable` | Từ Go 1.20 **`any` thỏa `comparable`** nên `Contains[any]` biên dịch được, nhưng nếu phần tử là kiểu không so sánh được thì **panic lúc chạy**: `runtime error: comparing uncomparable type []int` (đã chạy). Dùng `slices.Contains` (cũng cần `comparable`). | `[chạy]` |
| 13 | §7 Event bus | `go h(event)` | Phát **bất đồng bộ, không đợi**: sau `Publish` ×10 ngay lập tức, handler đã xử lý **0** sự kiện; sau 50 ms mới đủ **10** (đã chạy). Nghĩa là: không đảm bảo thứ tự, không đợi hoàn tất khi thoát chương trình, panic trong handler làm sập tiến trình (Bài 4). Thêm `WaitGroup`/`context`, `recover` trong goroutine, và quyết định có cần thứ tự không. | `[chạy]` |
| 14 | Chưa nêu | Boxing vào interface | Gán giá trị vào `any` có thể **cấp phát heap**: `int` 7 → **0 alloc** (giá trị nhỏ dùng bảng tĩnh), `100000` → **1 alloc**, `struct{string,int}` → **1 alloc**, con trỏ → 1 alloc (của `&User{}`). Hệ quả: API nhận `any`/`interface{}` ở vòng lặp nóng sinh rác. | `[chạy]` |
| 15 | Chưa nêu | Suy luận kiểu | `Max[T int\|float64](1, 2.5)` **biên dịch** (hằng số không kiểu hỗn hợp ⇒ T=`float64`, quy tắc từ Go 1.21); nhưng `Max(i, 2.5)` với `i` là `int` lỗi `cannot use 2.5 (untyped float constant) as int value … (truncated)` (đã chạy). | `[chạy]` |
| 16 | Chưa nêu | Giới hạn generic | Ở Go 1.24 **method không thể có type parameter riêng**: `func (T) M[U any](u U)` → `syntax error: method must have no type parameters` (đã chạy). **Go 1.27 cho phép generic method** nhưng chúng **không thể thỏa interface**; Go 1.26 cho phép ràng buộc tự tham chiếu (`type Adder[A Adder[A]] interface{ Add(A) A }`); Go 1.25 bỏ khái niệm *core type* khỏi spec; 1.27 mở rộng suy luận kiểu cho hàm. | `[chạy]` (1.24) · `[nguồn]` go.dev/doc/go1.25–1.27 |
| 17 | §8 TIP 3 | "Consumer tự định nghĩa interface" | Đúng và đáng nhấn mạnh: định nghĩa interface **ở nơi dùng** (package gọi), không ở nơi cài đặt (như Java hay làm). Giữ interface 1–3 method; tránh "interface chỉ có một implementation" khi chưa cần mock. | `[mô hình]` |

## 2. Bốn chân kiềng để hiểu interface

1. **Interface = tập method** (hành vi), không phải kiểu dữ liệu. Kiểu nào *có đủ* method thì thỏa — không khai báo.
2. **Giá trị interface = (type, data)** (16 B). `nil` interface ⇔ cả hai nil. Con trỏ nil có kiểu bên trong ⇒ **khác nil**.
3. **Method set** quyết định "thỏa hay không": `T` chỉ có method receiver `T`; `*T` có cả hai.
4. **Gọi qua interface = dynamic dispatch** (tra itab), thường ~1–2 ns; không inline được trừ khi compiler *devirtualize* (trường hợp đơn giản, ví dụ benchmark đầu của tôi ra 0,00 ns vì bị tối ưu hết — nên viết benchmark **không devirtualize được**, như kết quả ở #3).

```mermaid
flowchart LR
  subgraph iface["Giá trị interface Animal - 16 B"]
    T["itab / type"]:::a
    D["data ptr"]:::a
  end
  T --> M["bảng method của *Dog"]
  D --> V[("Dog{Name: 'Rex'}")]
  classDef a fill:#eef,stroke:#88a
```

## 3. Generics: "viết một lần, chạy trên nhiều kiểu" — checklist
- Ràng buộc: `any` (không phép toán), `comparable` (`==`), `cmp.Ordered` (`<`), hoặc tập kiểu có `~` (`~int | ~float64`).
- Suy luận kiểu từ đối số: `Map(xs, f)` không cần ghi `Map[int,string]`.
- Giá trị zero của `T`: `var zero T`.
- Không tạo generic **method** ở Go ≤1.26 (Go 1.27 có, hạn chế) — dùng hàm generic thay thế.
- Đừng generic hóa khi chỉ có một kiểu cụ thể hoặc khi interface đã đủ.

## 4. Mẫu chuẩn để copy (đã biên dịch)

```go
type Number interface{ ~int | ~int64 | ~float64 }

func Sum[T Number](xs []T) (t T) { for _, x := range xs { t += x }; return }

// Repository chuẩn (không trả entity khi lỗi)
func (r *Repo[T, ID]) FindByID(ctx context.Context, id ID) (*T, error) {
    var e T
    if err := r.db.WithContext(ctx).First(&e, "id = ?", id).Error; err != nil {
        return nil, fmt.Errorf("find %v: %w", id, err)
    }
    return &e, nil
}
```
(`FindByID` là mẫu sửa của §5; GORM không chạy được ở đây `[chưa chạy]`.)

## 5. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Pointer receiver mà gán giá trị | `method … has pointer receiver` | gán `&T{}`; thêm `var _ I = (*T)(nil)` |
| Constraint thiếu `~` | `possibly missing ~ for int` | dùng `~int` |
| `any` ở vòng nóng | nhiều alloc | generic hoặc kiểu cụ thể |
| So sánh interface chứa slice/map | `panic: comparing uncomparable type` | kiểm kiểu trước, hoặc `slices.Equal` |
| Trả `&entity, err` | dùng dữ liệu rỗng | `return nil, err` |
| Sự kiện async không đợi | mất sự kiện khi thoát | `WaitGroup`/channel đóng |
| Interface quá lớn | khó mock | tách theo vai trò (Reader/Writer) |

## 6. Lab & đáp án gợi ý
1. Viết `Set[T comparable]` (alias hoặc struct) với `Add/Has/Len`; thử `Set[[]int]` → phải lỗi biên dịch (slice không `comparable`).
2. Viết interface `Shape{ Area() float64 }` và hai kiểu; thử cả receiver giá trị và con trỏ; xem lỗi method set.
3. Viết `EventBus[T]` có `PublishSync` đợi hết handler bằng `WaitGroup`, và `recover` trong mỗi handler.
4. Benchmark `sumConcrete` vs `Sum[T]` vs gọi qua interface bằng `go test -bench`; ghi lại kết quả máy bạn.
**Gợi ý 3:** `var wg sync.WaitGroup; for _, h := range hs { wg.Add(1); go func(){ defer wg.Done(); defer func(){ _ = recover() }(); h(e) }() }; wg.Wait()` (1.25+: `wg.Go`).

## 7. Tự kiểm tra
- [ ] Vì sao `Dog{}` không gán được vào `Animal` khi `Sound` có receiver `*Dog`?
- [ ] `~int` nghĩa là gì và vì sao `MyInt` cần nó?
- [ ] Nêu 2 điều làm `err != nil` bất ngờ là true.
- [ ] Generics "không overhead" sai ở chỗ nào?
- [ ] Interface nên đặt ở package nào: người cài đặt hay người dùng?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** `writeJSON` với `os.Stdout`/`bytes.Buffer`, kích thước interface, typed-nil, assertion (panic message), type switch, `Sum`/`Sum2`/`Map`/`Filter`/`Reduce`, `slices.Contains/IndexFunc`, generic alias `Set`, `Contains[any]` panic, event bus (async), boxing alloc, benchmark interface/generic/direct, 4 trường hợp lỗi biên dịch (thiếu `~`, pointer receiver, method generic, hằng số hỗn hợp).
> **Chỉ theo tài liệu:** Go 1.25–1.27 (core type, `Adder[A Adder[A]]`, generic methods, suy luận mở rộng). **Không chạy:** GORM repo.


> **Mục tiêu:** Hiểu interface implicit của Go, composition pattern, type system, và Generics từ Go 1.18+. Đây là tính năng QUAN TRỌNG NHẤT của Go type system.

---

## 1. Interface Implicit — Khác hoàn toàn Java

```
┌──────────────────────────────────────────────────────────────┐
│           JAVA vs GO INTERFACE                               │
├──────────────────────────────────────────────────────────────┤
│  JAVA (Explicit/Nominal typing):                             │
│  class Dog implements Animal { ... }  ← phải khai báo       │
│                                                              │
│  → Vấn đề: Library code phải biết về interface của bạn     │
│  → Coupling giữa implementation và interface definition     │
│                                                              │
│  GO (Implicit/Structural typing):                            │
│  type Dog struct { ... }                                     │
│  func (d Dog) Sound() string { return "Woof" }               │
│  // Dog TỰ ĐỘNG implements Animal nếu có Sound() method     │
│                                                              │
│  → Library code KHÔNG cần biết interface của bạn           │
│  → Duck typing với compile-time safety                      │
│  → "If it walks like a duck and quacks like a duck..."      │
└──────────────────────────────────────────────────────────────┘
```

```go
// Interface definition
type Writer interface {
    Write(p []byte) (n int, err error)
}

// ALL of these implement Writer WITHOUT saying so:
// - os.File (writes to filesystem)
// - bytes.Buffer (writes to memory)
// - net.Conn (writes to network)
// - http.ResponseWriter (writes HTTP response)

// Bạn có thể viết function nhận Writer từ thư viện chuẩn
func writeJSON(w Writer, data interface{}) error {
    return json.NewEncoder(w).Encode(data)
}

// Gọi với bất kỳ Writer nào
writeJSON(os.Stdout, user)          // print to console
writeJSON(bytes.NewBuffer(nil), user) // write to memory
writeJSON(httpResponseWriter, user) // write HTTP response
```

---

## 2. Interface Composition

```go
// Nhỏ và focused — Go style
type Reader interface { Read(p []byte) (n int, err error) }
type Writer interface { Write(p []byte) (n int, err error) }
type Closer interface { Close() error }

// Compose thành interface lớn hơn
type ReadWriter interface {
    Reader
    Writer
}

type ReadWriteCloser interface {
    Reader
    Writer
    Closer
}

// Real example: Repository pattern
type DocumentReader interface {
    FindByID(ctx context.Context, id string) (*Document, error)
    FindAll(ctx context.Context, filter Filter) ([]*Document, error)
}

type DocumentWriter interface {
    Create(ctx context.Context, doc *Document) error
    Update(ctx context.Context, doc *Document) error
    Delete(ctx context.Context, id string) error
}

type DocumentRepository interface {
    DocumentReader
    DocumentWriter
}

// Service chỉ cần ReadOnly?
type DocumentQueryService struct {
    repo DocumentReader // Chỉ nhận reader — narrow interface!
}
```

---

## 3. Interface Anatomy — Bên trong

```
┌──────────────────────────────────────────────────────────────┐
│             INTERFACE VALUE INTERNALS (16 bytes)             │
│                                                              │
│  ┌──────────────┬──────────────────────────────────┐        │
│  │   type ptr   │          data ptr                │        │
│  │  (itab/type) │       (concrete value)           │        │
│  └──────────────┴──────────────────────────────────┘        │
│         │                      │                            │
│         ▼                      ▼                            │
│  ┌────────────┐      ┌───────────────────┐                  │
│  │ Type info  │      │  Concrete struct   │                  │
│  │ *Dog       │      │  Dog{Name:"Rex"}  │                  │
│  │ method set │      └───────────────────┘                  │
│  └────────────┘                                             │
│                                                              │
│  nil interface: BOTH type and data are nil                   │
│  (*Dog)(nil) stored in interface: type!=nil, data==nil       │
│  → Interface != nil even though Dog pointer is nil!          │
└──────────────────────────────────────────────────────────────┘
```

```go
// ⚠ Classic nil interface trap
func getError() error {
    var p *MyError = nil
    return p  // DANGER! Returns non-nil interface with nil data
}

err := getError()
fmt.Println(err == nil) // false! Mặc dù *MyError là nil

// ✅ Fix: trả nil trực tiếp
func getError() error {
    // ...
    return nil // interface nil — both type and data are nil
}
```

---

## 4. Type Assertion & Type Switch

```go
var r io.Reader = os.Stdin

// Type assertion — unsafe (panics nếu sai type)
f := r.(*os.File)

// Type assertion — safe (comma ok idiom)
f, ok := r.(*os.File)
if ok {
    // r là *os.File
    fmt.Println("Is file:", f.Name())
}

// Type switch — handle nhiều types
func describe(i interface{}) string {
    switch v := i.(type) {
    case int:
        return fmt.Sprintf("int: %d", v)
    case string:
        return fmt.Sprintf("string: %q", v)
    case []byte:
        return fmt.Sprintf("bytes: len=%d", len(v))
    case nil:
        return "nil"
    default:
        return fmt.Sprintf("unknown: %T", v)
    }
}
```

---

## 5. Generics (Go 1.18+) — Type Parameters

```
┌──────────────────────────────────────────────────────────────┐
│                   GENERICS EVOLUTION                         │
│                                                              │
│  Pre-1.18 — 3 ways to handle "any type":                    │
│  1. interface{} → runtime type checks, no compile safety    │
│  2. Code generation → boilerplate hell                       │
│  3. Separate functions per type → duplicate code            │
│                                                              │
│  Go 1.18+ — Generics:                                       │
│  func Map[T, U any](s []T, f func(T) U) []U { ... }        │
│  → Type-safe at compile time                                │
│  → No runtime overhead                                      │
│  → No code generation needed                                │
└──────────────────────────────────────────────────────────────┘
```

```go
// Constraints — giới hạn type parameter
type Number interface {
    int | int8 | int16 | int32 | int64 |
    float32 | float64
}

// Hàm generic với constraint
func Sum[T Number](nums []T) T {
    var total T
    for _, n := range nums {
        total += n
    }
    return total
}

fmt.Println(Sum([]int{1, 2, 3}))     // 6
fmt.Println(Sum([]float64{1.1, 2.2})) // 3.3

// Generic struct — Repository pattern
type Repository[T any, ID comparable] interface {
    FindByID(ctx context.Context, id ID) (*T, error)
    FindAll(ctx context.Context) ([]*T, error)
    Create(ctx context.Context, entity *T) error
    Update(ctx context.Context, entity *T) error
    Delete(ctx context.Context, id ID) error
}

// Concrete implementation
type PostgresRepo[T any, ID comparable] struct {
    db    *gorm.DB
    table string
}

func (r *PostgresRepo[T, ID]) FindByID(ctx context.Context, id ID) (*T, error) {
    var entity T
    result := r.db.WithContext(ctx).First(&entity, "id = ?", id)
    return &entity, result.Error
}

// Usage — no code duplication!
type UserRepo = PostgresRepo[User, string]
type DocRepo  = PostgresRepo[Document, string]
```

---

## 6. Functional Patterns với Generics

```go
// Map, Filter, Reduce — type-safe
func Map[T, U any](slice []T, f func(T) U) []U {
    result := make([]U, len(slice))
    for i, v := range slice {
        result[i] = f(v)
    }
    return result
}

func Filter[T any](slice []T, pred func(T) bool) []T {
    var result []T
    for _, v := range slice {
        if pred(v) {
            result = append(result, v)
        }
    }
    return result
}

func Reduce[T, U any](slice []T, init U, f func(U, T) U) U {
    result := init
    for _, v := range slice {
        result = f(result, v)
    }
    return result
}

// Real usage
users := []User{{Age: 25}, {Age: 17}, {Age: 30}}

adults := Filter(users, func(u User) bool { return u.Age >= 18 })
names  := Map(adults, func(u User) string { return u.Name })
total  := Reduce(adults, 0, func(sum int, u User) int { return sum + u.Age })
```

---

## 7. Case Study: Event Bus với Generics

```go
// Generic Event Bus — type-safe pub/sub
type Handler[T any] func(event T)

type EventBus[T any] struct {
    mu       sync.RWMutex
    handlers []Handler[T]
}

func (b *EventBus[T]) Subscribe(h Handler[T]) {
    b.mu.Lock()
    defer b.mu.Unlock()
    b.handlers = append(b.handlers, h)
}

func (b *EventBus[T]) Publish(event T) {
    b.mu.RLock()
    defer b.mu.RUnlock()
    for _, h := range b.handlers {
        go h(event) // async dispatch
    }
}

// Usage
type DocumentCreatedEvent struct {
    DocID   string
    OwnerID string
    At      time.Time
}

bus := &EventBus[DocumentCreatedEvent]{}

bus.Subscribe(func(e DocumentCreatedEvent) {
    notifyUser(e.OwnerID, "Document created: "+e.DocID)
})

bus.Subscribe(func(e DocumentCreatedEvent) {
    auditLog.Record(e.DocID, "CREATED")
})

bus.Publish(DocumentCreatedEvent{DocID: "doc-123", OwnerID: "user-1", At: time.Now()})
```

---

## 8. Tips & Tricks

```
💡 TIP 1: Accept interfaces, return structs
   ✅ func NewService(repo DocumentRepository) *DocumentService
   ❌ func NewService(repo *PostgresRepository) *DocumentService
   → Nhận interface để dễ test mock, trả struct để caller biết type

💡 TIP 2: Interface nhỏ tốt hơn interface lớn
   ✅ io.Reader (1 method), io.Writer (1 method)
   ❌ interface với 20 methods → khó implement, khó mock

💡 TIP 3: Đừng export interface nếu không cần
   Interface không cần thiết phải exported từ package của nó
   Consumer package tự define interface mình cần (PDMS pattern)

💡 TIP 4: any = interface{} (Go 1.18+)
   ✅ func Log(v any) — readable
   ❌ func Log(v interface{}) — old style

💡 TIP 5: comparable constraint cho map keys
   func Contains[T comparable](slice []T, item T) bool
   → Dùng == operator an toàn
```

---

## 9. Tổng kết Bài 6

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Interface là structural/implicit — không cần    │
│     "implements" keyword                            │
│  ✅ Interface nhỏ (1-3 methods) > interface lớn    │
│  ✅ Interface value = type ptr + data ptr (16B)     │
│  ✅ nil *T inside interface ≠ nil interface         │
│  ✅ Generics: [T Constraint] cho type-safe code    │
│  ✅ any = interface{}, comparable = map key safe   │
│  ✅ Accept interfaces, return concrete structs      │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-7-Context-Cancellation|Bài 7: Context Package & Cancellation]]

---
*Tags: #go #interfaces #generics #type-system #composition #zero-to-hero*
