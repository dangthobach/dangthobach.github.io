---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 2: Syntax, Types, Structs & Methods

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). Code trong bài được chạy trên **Go 1.24.7** (máy kiểm thử không tải được toolchain mới). Nội dung gốc bên dưới được **giữ nguyên**. Nhãn: `[chạy]` chạy thật · `[nguồn]` tài liệu chính thức · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn **dự đoán đúng** điều gì xảy ra với: biến chưa gán, slice/map, `append`, receiver, embedding, generics — và biết 5 bẫy làm newbie mất nhiều giờ nhất. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-1-Go-Mindset|Bài 1]].

```mermaid
flowchart LR
  V[Giá trị: int, string, struct] -->|copy khi gán/truyền| V
  P[Con trỏ *T] -->|trỏ tới| V
  S[Slice = ptr+len+cap] -->|trỏ vào| A[(mảng nền)]
  M[Map = con trỏ tới bảng băm] --> H[(hash table)]
```
**Quy tắc vàng:** *mọi thứ trong Go được truyền theo giá trị (copy)* — nhưng thứ bị copy có thể là một "header" nhỏ trỏ tới dữ liệu chung (slice, map, channel, con trỏ).

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §6 `constraints.Number` | `import "golang.org/x/exp/constraints"` rồi `Sum[T constraints.Number]` | **Không compile — `constraints.Number` không tồn tại.** Package chỉ có `Complex, Float, Integer, Ordered, Signed, Unsigned`; và `constraints.Ordered` đã **thừa từ Go 1.21** vì có `cmp.Ordered` trong thư viện chuẩn. Cách đúng, không cần phụ thuộc ngoài: `type Number interface{ ~int \| ~int64 \| ~float64 }` rồi `Sum[T Number]`. Đã chạy: `Sum([]int{1,2,3})=6`, `Sum([]float64{1.5,2.5})=4`. | `[nguồn]` pkg.go.dev · `[chạy]` |
| 2 | §2 `s = append(s, 40) // cap đủ: append in-place` | Comment trên slice `{10,20,30}` (len=3, **cap=3**) | **Sai.** `cap=3` đã đầy nên `append` **phải cấp mảng mới** (cap thành **6**). Đã chạy: sau `b := append(a, 40); b[0] = 999` thì `a[0]` vẫn là **10** (mảng riêng). Muốn in-place cần `cap > len`, ví dụ `make([]int, 3, 5)`. | `[chạy]` |
| 3 | §2 `s3 := s[1:3] // share cùng array` | Sub-slice | Đúng: `&s3[0] == &a[1]` → `true`. Hệ quả: `append` vào sub-slice **ghi đè phần tử của slice gốc**: `y := x[:2]; y = append(y, 99)` làm `x` = `[1 2 99 4 5]` (đã chạy). Chặn bằng *full slice expression* `x[:2:2]` (cap bị giới hạn → `append` cấp mảng mới, `x` không đổi). | `[chạy]` |
| 4 | §2 hình "Slice header (24 bytes)" | Kích thước | Đúng trên 64-bit: `unsafe.Sizeof([]int{})=24`; `string`=16; `map`=8 (con trỏ). | `[chạy]` |
| 5 | §1 `String s; s.length(); // NPE` (Java) | Ví dụ Java | Trong Java, **biến cục bộ** chưa gán là *lỗi biên dịch*; NPE xảy ra với **field** hoặc biến gán `null`. Ý chính về zero value của Go vẫn đúng. | `[chưa chạy]` (Java) |
| 6 | §1 bảng "channel nil (blocks forever!)", "map nil (cannot write!)" | Zero value | Đã chạy: `m["x"]` đọc từ map nil → `0` (không panic), **ghi** → `panic: assignment to entry in nil map`; `len(nilSlice)=0`, `nilSlice == nil` → `true`, `cap=0`. Đúng. | `[chạy]` |
| 7 | §3 "Value receiver … Goroutine-safe (mỗi goroutine có copy riêng)" | Khẳng định an toàn | Chỉ đúng với struct **không chứa con trỏ/map/slice/channel** — copy nông (shallow) vẫn chia sẻ dữ liệu bên trong. Ngoài ra struct chứa `sync.Mutex` mà dùng **value receiver** làm copy luôn cả khóa: `go vet` báo `Bad passes lock by value: Guarded contains sync.Mutex` (đã chạy). Quy tắc: có mutex → **pointer receiver** (đúng như bài ghi). | `[chạy]` |
| 8 | §3 "Struct … Generics [T any] (Go 1.18)" | Generics | Đúng. Cập nhật: **Go 1.26** cho phép kiểu tự tham chiếu trong danh sách tham số (`type Adder[A Adder[A]] interface{ Add(A) A }`); **Go 1.27** cho phép **generic method** (method có type parameter riêng) nhưng method generic **không thể** dùng để thỏa interface. | `[nguồn]` (go.dev/doc/go1.26, go1.27) |
| 9 | §5 con trỏ | `x := 42; p := &x` | Đúng, đã chạy. **Go 1.26:** `new` nhận **biểu thức**: `new(expr)` tạo con trỏ tới giá trị khởi tạo (ví dụ `Age: new(yearsSince(born))`), tiện cho field con trỏ trong struct JSON. | `[chạy]` · `[nguồn]` (1.26) |
| 10 | Chưa có trong bài | Map | **Thứ tự duyệt `range map` ngẫu nhiên.** Ba lần duyệt cùng map 5 phần tử cho `eabcd`, `cdeab`, `cdeab`. Muốn thứ tự: lấy khóa rồi sắp xếp — `slices.Sorted(maps.Keys(m))` → `[a b c d e]` (đã chạy trên 1.24). | `[chạy]` |

## 2. Bẫy mà người mới hay dính (đã chạy để chắc)

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `append` vào sub-slice ghi đè dữ liệu gốc | `x=[1 2 99 4 5]` sau `append(x[:2], 99)` | `x[:2:2]` hoặc copy: `slices.Clone` |
| Ghi vào map nil | `panic: assignment to entry in nil map` | `make(map…)` hoặc map literal |
| `nil` con trỏ gói trong interface ≠ `nil` | `var up *User; var i any = up; i == nil` → **false** | Trả `nil` tường minh khi lỗi; đừng trả con trỏ nil có kiểu qua interface `error` |
| Duyệt map mong thứ tự | Mỗi lần mỗi khác | Sắp xếp khóa trước |
| Copy struct có `sync.Mutex` | `go vet` cảnh báo | Pointer receiver, hoặc `sync.Mutex` bằng con trỏ |

## 3. Cú pháp hiện đại (có sẵn từ Go 1.21–1.23, đã chạy trên 1.24)

```go
for i := range 3 { fmt.Print(i) }       // Go 1.22: range trên số nguyên → 0 1 2
fmt.Println(min(3, 1, 2), max(2.5, 1))   // Go 1.21: min/max có sẵn → 1 2.5
clear(m)                                 // Go 1.21: xóa mọi khóa của map (hoặc zero slice)
slices.Sort(xs)                          // Go 1.21: gói slices/maps trong stdlib
func MaxO[T cmp.Ordered](a, b T) T { return max(a, b) }
```
Cũng nên biết: biến vòng lặp `for` có phạm vi **mỗi vòng** (từ 1.22), nên closure/goroutine bắt đúng giá trị (xem Bài 1).

## 4. Trực giác receiver (nhìn nhanh)

```mermaid
flowchart TD
  Q{"Method có sửa receiver,<br/>struct lớn, hoặc chứa mutex?"}
  Q -- "có" --> PR["pointer receiver: func (u *User)"]
  Q -- "không, struct nhỏ bất biến" --> VR["value receiver: func (u User)"]
  PR --> R1["Nhất quán: nếu một method dùng pointer<br/>thì cả kiểu nên dùng pointer"]
```
Đã chạy: `u.Deactivate()` (pointer receiver) đổi `IsActive` thành `false` dù `u` là biến giá trị — Go tự lấy `&u`. Embedding: `d.Name` và `d.Animal.Name` đều là `Rex`; `d.Breathe()` được *promote* từ `Animal`.

## 5. Lab & đáp án gợi ý
1. Viết `Stack[T]` (đã chạy: `Pop` rỗng trả `(zero, false)`). Thêm `Peek`, `Len`.
2. Dự đoán rồi chạy: `a := []int{1,2,3}; b := a[:2]; b = append(b, 10); fmt.Println(a)`. (Đáp án: `[1 2 10]`.)
3. Viết `Repository[T any]` interface: `Get(id int) (T, error)`, `Save(T) error`. Lưu ý: **interface không thể có method generic** (kể cả Go 1.27), nhưng interface **có thể** là generic.
**Bài tập 1–3 gốc:** làm như đề; đối chiếu mục "Bẫy" ở trên.

## 6. Tự kiểm tra
- [ ] Vì sao `append(a, 40)` với `cap(a)==len(a)` không đổi `a`?
- [ ] `x[:2:2]` làm gì?
- [ ] Khi nào dùng pointer receiver?
- [ ] Vì sao `i == nil` có thể `false` dù bên trong là con trỏ nil?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** zero values, panic ghi map nil, kích thước header, `append`/sub-slice/full-slice, cap growth `1 2 4 8 16 32 64 128 256 512 848 1280 1792 2560`, thứ tự map, receiver/embedding, generics (`Max`, `Sum`, `Stack`), `range 3`/`min`/`max`/`clear`/`slices`, `go vet` copylocks, nil-in-interface.
> **Chỉ đối chiếu tài liệu:** `x/exp/constraints` (pkg.go.dev), tính năng Go 1.26/1.27.


> **Mục tiêu:** Nắm vững hệ thống kiểu dữ liệu Go, struct, methods, pointers — so sánh trực tiếp Java/Rust.

---

## 1. Zero Values — Go's Safety Default

Go không cho phép uninitialized memory. Mọi biến đều có **zero value**:

```
┌────────────────────────────────────────┐
│         GO ZERO VALUES                 │
├────────────┬───────────────────────────┤
│  Type      │  Zero Value               │
├────────────┼───────────────────────────┤
│  int/float │  0                        │
│  bool      │  false                    │
│  string    │  ""  (empty string)       │
│  pointer   │  nil                      │
│  slice     │  nil (len=0, cap=0)       │
│  map       │  nil (cannot write!)      │
│  channel   │  nil (blocks forever!)    │
│  interface │  nil                      │
│  struct    │  all fields zeroed        │
└────────────┴───────────────────────────┘
```

```go
// Java — NullPointerException trap!
String s;
s.length(); // NPE

// Go — zero value an toàn
var s string
fmt.Println(len(s)) // 0 — không panic

var p *int
fmt.Println(p) // <nil> — nhưng dereference sẽ panic
```

---

## 2. Slices — Quan trọng hơn Array

### Anatomy của Slice
```
┌──────────────────────────────────────────────────────┐
│                  SLICE HEADER (24 bytes)              │
│                                                      │
│  ┌─────────┐  ┌─────┐  ┌─────┐                      │
│  │  ptr    │  │ len │  │ cap │                       │
│  │ ─────►  │  │  3  │  │  5  │                       │
│  └─────────┘  └─────┘  └─────┘                       │
│       │                                              │
│       ▼  Underlying Array                            │
│  ┌────┬────┬────┬────┬────┐                          │
│  │ 10 │ 20 │ 30 │    │    │                          │
│  └────┴────┴────┴────┴────┘                          │
│   [0]  [1]  [2]  [3]  [4]  ← capacity               │
│   ─────────────            ← length                  │
└──────────────────────────────────────────────────────┘
```

```go
// Tạo slice
s := []int{10, 20, 30}          // len=3, cap=3
s2 := make([]int, 3, 5)         // len=3, cap=5
s3 := s[1:3]                    // sub-slice, SHARE cùng array!

// ⚠ TRAP: append có thể tạo array mới
s = append(s, 40)               // cap đủ: append in-place
s = append(s, 50, 60, 70)      // cap hết: copy sang array mới

// So sánh với Java ArrayList
// ArrayList tự động resize — Go yêu cầu bạn hiểu khi nào resize xảy ra
```

### Map — Luôn phải initialize
```go
// ❌ Sai — nil map panic khi write
var m map[string]int
m["key"] = 1  // panic: assignment to entry in nil map

// ✅ Đúng
m := make(map[string]int)
m["key"] = 1

// Hoặc map literal
m2 := map[string]int{
    "a": 1,
    "b": 2,
}

// Check key exists — QUAN TRỌNG
val, ok := m["key"]
if ok {
    fmt.Println(val)
}
```

---

## 3. Structs & Methods

### Struct trong Go vs Java Class
```
┌──────────────────────────────────────────────────────┐
│  JAVA CLASS          │  GO STRUCT                    │
├──────────────────────┼───────────────────────────────┤
│  Fields + Methods    │  Struct (data only)           │
│  Constructor         │  Struct literal / New func    │
│  Inheritance         │  Embedding (composition)      │
│  Abstract class      │  Interface                    │
│  Generics <T>        │  Generics [T any] (Go 1.18)  │
└──────────────────────┴───────────────────────────────┘
```

```go
type User struct {
    ID       int64
    Name     string
    Email    string
    IsActive bool
}

// Constructor pattern (Go convention)
func NewUser(name, email string) *User {
    return &User{
        Name:     name,
        Email:    email,
        IsActive: true,
    }
}

// Methods: Value receiver vs Pointer receiver
func (u User) Greet() string {          // Value receiver — copy
    return "Hello, " + u.Name
}

func (u *User) Deactivate() {           // Pointer receiver — modify original
    u.IsActive = false
}
```

### Value Receiver vs Pointer Receiver
```
┌─────────────────────────────────────────────────────┐
│           VALUE RECEIVER (u User)                   │
│                                                     │
│  Caller          Method gets a COPY                 │
│  ┌──────┐        ┌──────────┐                       │
│  │  u   │──copy─►│  u (copy)│                       │
│  └──────┘        └──────────┘                       │
│                                                     │
│  ✅ Safe — không modify original                    │
│  ✅ Goroutine-safe (mỗi goroutine có copy riêng)    │
│  ⚠ Tốn memory nếu struct lớn                       │
├─────────────────────────────────────────────────────┤
│           POINTER RECEIVER (u *User)                │
│                                                     │
│  Caller          Method gets POINTER                │
│  ┌──────┐        ┌──────────┐                       │
│  │  u   │──ptr──►│  u (ptr) │                       │
│  └──────┘        └──────────┘                       │
│       ▲                │ modify                     │
│       └────────────────┘                            │
│                                                     │
│  ✅ Modify original struct                          │
│  ✅ Efficient cho struct lớn                        │
│  ⚠ Cần chú ý concurrency                           │
└─────────────────────────────────────────────────────┘

RULE OF THUMB:
- Struct có mutex/state → Pointer receiver
- Struct nhỏ, immutable → Value receiver  
- Nếu một method dùng pointer → dùng pointer cho TẤT CẢ methods
```

---

## 4. Struct Embedding — Composition thay Inheritance

```go
// Java Inheritance
class Animal { String name; void breathe() {...} }
class Dog extends Animal { void bark() {...} }

// Go Embedding (Composition)
type Animal struct {
    Name string
}

func (a Animal) Breathe() {
    fmt.Println(a.Name, "is breathing")
}

type Dog struct {
    Animal           // Embedded — KHÔNG phải field, là embedding
    Breed string
}

func (d Dog) Bark() {
    fmt.Println("Woof!")
}

// Usage
d := Dog{
    Animal: Animal{Name: "Rex"},
    Breed:  "Labrador",
}

d.Breathe() // ✅ "promoted" từ Animal — gọi trực tiếp được!
d.Bark()
d.Name      // ✅ field promotion
d.Animal.Name // cũng được
```

```
Embedding promotion:
┌─────────────────────┐
│  Dog                │
│  ┌───────────────┐  │
│  │ Animal        │  │
│  │  .Name        │──┼──► d.Name (promoted)
│  │  .Breathe()   │──┼──► d.Breathe() (promoted)
│  └───────────────┘  │
│  .Breed             │
│  .Bark()            │
└─────────────────────┘
```

---

## 5. Pointers trong Go vs Java vs Rust

```
┌──────────────────────────────────────────────────────────────┐
│                    POINTER COMPARISON                        │
├──────────────┬──────────────────┬───────────────────────────┤
│  Java        │  Go              │  Rust                     │
├──────────────┼──────────────────┼───────────────────────────┤
│  Object refs │  *T pointers     │  &T, &mut T, Box<T>       │
│  always ref  │  explicit *      │  explicit + lifetime      │
│  GC manages  │  GC manages      │  Ownership manages        │
│  No arith    │  No arith        │  No arith (safe)          │
│  Null NPE    │  nil (panic)     │  Option<T> (no null)      │
└──────────────┴──────────────────┴───────────────────────────┘
```

```go
x := 42
p := &x          // lấy địa chỉ của x
fmt.Println(*p)  // derereference: 42
*p = 100         // modify qua pointer
fmt.Println(x)   // 100

// Khi nào dùng pointer?
// 1. Muốn function modify caller's value
// 2. Struct lớn — tránh copy
// 3. Optional value (nil = absent)
// 4. Implement interface với pointer receiver

// ⚠ Go KHÔNG có pointer arithmetic (khác C/Rust unsafe)
// p++ // compile error!
```

---

## 6. Generics (Go 1.18+)

```go
// Trước Go 1.18 — phải dùng interface{} hoặc codegen
func MaxInterface(a, b interface{}) interface{} {
    // type assertion cồng kềnh...
}

// Go 1.18+ — Generics
func Max[T int | float64 | string](a, b T) T {
    if a > b {
        return a
    }
    return b
}

// Dùng với constraints
import "golang.org/x/exp/constraints"

func Sum[T constraints.Number](nums []T) T {
    var total T
    for _, n := range nums {
        total += n
    }
    return total
}

// Generic struct
type Stack[T any] struct {
    items []T
}

func (s *Stack[T]) Push(item T) {
    s.items = append(s.items, item)
}

func (s *Stack[T]) Pop() (T, bool) {
    if len(s.items) == 0 {
        var zero T
        return zero, false
    }
    item := s.items[len(s.items)-1]
    s.items = s.items[:len(s.items)-1]
    return item, true
}
```

---

## 7. Tổng kết Bài 2

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Zero values — không có uninitialized variable   │
│  ✅ Slice = ptr + len + cap, share underlying array │
│  ✅ Map phải make() trước khi write                 │
│  ✅ Value receiver = copy, Pointer receiver = ref   │
│  ✅ Embedding = composition (không có inheritance)  │
│  ✅ Generics từ Go 1.18 — type-safe containers      │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-3-Goroutines-Channels|Bài 3: Goroutines & Channels — Go Concurrency Model]]

---

**Bài tập:**
1. Tạo generic `Repository[T any]` interface với methods CRUD
2. Implement `UserRepository` và `ProductRepository` concrete structs
3. Viết `Stack[T]` dùng slice, test với int và string

---
*Tags: #go #structs #types #generics #pointers #zero-to-hero*
