---
type: course
domain: languages/go
status: active
created: 2026-07-13
updated: 2026-07-13
tags: []
---

# Bài 23: Pointers Deep Dive — Bản Chất, Escape Analysis & Tối Ưu

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, linux/amd64, 2 vCPU. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn trả lời được 4 câu hỏi **bằng công cụ, không bằng cảm tính**: (1) giá trị này nằm stack hay heap? (2) nên trả `T` hay `*T`? (3) vì sao struct này làm GC chậm? (4) vì sao `T` không thỏa interface còn `*T` thì có? **Cần biết trước:** [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Bài 2]], [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Bài 6]].

```mermaid
flowchart TD
  A[Bạn viết &x / return &x / gán vào any / closure / gửi channel] --> B[Compiler: escape analysis]
  B -- chứng minh không thoát hàm --> S[Stack: rẻ, tự dọn]
  B -- không chứng minh được --> H[Heap: cấp phát + GC phải quét]
  H --> G[GC scan chỉ các ô có CON TRỎ]
```
**Mẹo nhớ:** *Stack/heap do **compiler** quyết (`go build -gcflags=-m`), không do ký hiệu `&`.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §3 "Output mẫu" `-m` | `&u escapes to heap` | Thông điệp thật (Go 1.24.7) là **`moved to heap: u`** cho biến local bị lấy địa chỉ rồi trả ra; `u escapes to heap` dùng cho giá trị bị đóng gói vào interface; `x does not escape` chỉ in khi bạn dùng `-m -m`/mức chi tiết (với `-m` thường **không in gì** cho biến ở lại stack). Đã chạy: `newUser` → `moved to heap: u`; `toIface(u)` → `u escapes to heap`; `fmt.Println(x)` → `x escapes to heap`, `... argument does not escape`; `sum()`, `localPtr()`, `usesClosureLocally()` → **không in gì (ở stack)**. | `[chạy]` |
| 2 | §0 "`&x` nghĩa là x lên heap — Sai" | Ngộ nhận | Đúng và đã chạy: `localPtr` có `p := &x; *p += 1` mà **không escape**. | `[chạy]` |
| 3 | §3 mục 3 closure | Code mẫu | Đoạn `makeHandler` **thiếu `}` đóng** nên không biên dịch: `syntax error: unexpected name main, expected (` (đã chạy). Bản đúng: `func makeHandler() func() int { counter := 0; return func() int { counter++; return counter } }`. Đã chạy: `moved to heap: counter` + `func literal escapes to heap`. Closure **dùng cục bộ** (`f := func(){c++}; f(); f()`) thì `c` **ở lại stack**. | `[chạy]` |
| 4 | §3 mục 2 "log.Info(zap.Any(...)) → có thể escape" | Interface | Đúng hướng (`fmt.Println(x)` → `x escapes to heap`, đã chạy). Lưu ý: "escape" không đồng nghĩa "chậm bất thường" — nó là **1 lần cấp phát nhỏ**; chỉ quan trọng ở hot path. | `[chạy]` · `[mô hình]` |
| 5 | §3 mục 4 channel | `ch <- &user` → escape | Đã chạy: `moved to heap: u`. | `[chạy]` |
| 6 | §4 "Nhẹ hơn — các field giá trị Go không cần scan" (`Key, Value string`) | **Sai với `string`** | **`string` chứa một con trỏ tới byte** (header 16 B: ptr + len) nên **vẫn bị GC quét**. Chỉ kiểu **không chứa con trỏ** (số, bool, mảng cố định `[N]byte`, struct của chúng) mới "noscan". Đo `runtime.GC()` đầy đủ, 2 triệu bản ghi, tốt nhất trong 5 lần: **`*string,*string,*int` (mỗi con trỏ trỏ tới một object riêng): 153 ms**; **`string` trong slice liền: 31 ms**; **mảng cố định `[16]byte` (noscan): 0,1 ms**. ⚠ Phép so sánh không "cùng điều kiện": biến thể con trỏ có ~8 triệu object heap, biến thể string 1 slice 80 MB + một ít chuỗi dùng chung; kết luận định tính (con trỏ ⇒ chi phí; noscan ⇒ gần 0) đáng tin, tỉ lệ chính xác thì không. | `[đo]` |
| 7 | §4 "GC scan tuyến tính theo số object" | Mô hình | Đúng về định tính: chi phí mark phụ thuộc **số object chứa con trỏ + lượng con trỏ phải duyệt**. Từ **Go 1.26** Green Tea GC là **mặc định**, giảm 10–40 % chi phí GC "ở chương trình dùng GC nặng" (theo release notes); **1.25** là experimental (`GOEXPERIMENT=greenteagc`). Chưa đo ở máy này. | `[nguồn]` go.dev/doc/go1.25, go1.26 · `[chưa chạy]` |
| 8 | §5 "Struct lớn → pointer để tránh copy tốn kém" | Quy tắc | Đã đo (`b.Loop`, noinline, `-count=3`): receiver **Small(16 B)** value ≈ **1,8–2,2 ns**, pointer ≈ **1,7–2,2 ns** (hòa). **Big (160 B)**: value receiver ≈ **5,9–7,3 ns**, pointer ≈ **1,7–2,0 ns** ⇒ truyền **con trỏ** có lợi **khi chỉ đọc/ghi qua tham số**. Nhưng **trả về**: `func() Big` (160 B) ≈ **5,6–7,3 ns, 0 alloc**; `func() *Big` ≈ **64–76 ns, 160 B/op, 1 alloc** — tức **trả con trỏ chậm ~10×** vì phải cấp phát heap (chưa tính áp lực GC). ⇒ "trả `*Entity` để tránh copy" **không phải lúc nào cũng thắng**; benchmark theo kích thước thật (đúng với cảnh báo cuối §10). | `[đo]` |
| 9 | §6 thông báo lỗi interface | `User does not implement Notifier (Notify method has pointer receiver)` | Thông điệp thật (1.24.7): `cannot use User{…} (value of struct type User) as Notifier value in variable declaration: User does not implement Notifier (method Notify has pointer receiver)`. Kiểm tra runtime: `any(User{}).(Notifier)` = **false**, `any(&User{}).(Notifier)` = **true**. | `[chạy]` |
| 10 | §6 map value | `m["a"].SetName("X")` | Lỗi thật: `cannot call pointer method SetName on User`. Thêm: `m["a"].Name = "Y"` → `cannot assign to struct field m["a"].Name in map`. Cách sửa gốc (đọc → sửa → ghi lại) đã chạy: `X`. Cách khác: lưu `map[string]*User`. | `[chạy]` |
| 11 | §5 `go vet copylocks` | Cảnh báo | Đã chạy: `Bad passes lock by value`, `use passes lock by value`, `call of use copies lock value: SafeCounter contains sync.Mutex`. Cả **value receiver** lẫn truyền tham số đều bị bắt. | `[chạy]` |
| 12 | §7 `*T` làm optional / PATCH | "phân biệt được 'set về 0' vs 'không gửi field'" | Đúng cho **chuỗi rỗng vs vắng**: đã chạy `{"status":""}` → `""`, `{}` → `nil`. **Nhưng `{}` và `{"status":null}` đều ra `nil`** — không phân biệt "vắng" với "null". Muốn phân biệt, dùng kiểu 3 trạng thái (vd. `type Optional[T any] struct{ Set bool; Val *T }` + `UnmarshalJSON`) hoặc `map[string]json.RawMessage`. | `[chạy]` |
| 13 | §8 unsafe | "Go không có pointer arithmetic" | Đúng ở ngôn ngữ thường; `unsafe` có `unsafe.Add`, `unsafe.Slice`, `unsafe.String`/`unsafe.StringData`/`unsafe.SliceData` (1.17–1.20). Đã chạy: `unsafe.String(unsafe.SliceData(b), len(b))` **chia sẻ byte** với `b` — sửa `b[0]='J'` làm chuỗi thành `Jello` (vi phạm tính bất biến của string ⇒ chỉ dùng khi chắc chắn không ai sửa `b`). Go 1.25 ghi rõ việc cấp phát stack mới "có thể khuếch đại hậu quả của dùng `unsafe.Pointer` sai". | `[chạy]` · `[nguồn]` go1.25 |
| 14 | §9 bảng Java "luôn heap" | So sánh | Chính xác hơn: ngữ nghĩa Java là mọi object ở heap, nhưng **JIT HotSpot có escape analysis + scalar replacement** nên một số object thực tế không được cấp phát. Không đo ở đây. | `[mô hình]` · `[chưa chạy]` |
| 15 | §9 Rust "Box<T> heap, borrow checker bắt dangling" | So sánh | Hợp lý (xem series Rust). Không kiểm chứng lại ở bài này. | `[mô hình]` |
| 16 | Mới (Go 1.25–1.26) | Compiler | **1.25 & 1.26:** compiler cấp phát *backing store của slice trên stack trong nhiều trường hợp hơn* (`-gcflags=all=-d=variablemakehash=n` để tắt; công cụ `bisect -compile=variablemake`). **1.25:** sửa lỗi compiler (từ 1.21) làm trì hoãn kiểm tra nil — `f, err := os.Open(..); name := f.Name(); if err != nil` nay **panic** (Bài 4). **1.26:** `new(expr)`, ví dụ `Age: new(yearsSince(born))` — tiện cho field `*int` optional (§7 gốc). | `[nguồn]` go.dev/doc/go1.25, go1.26 · `[chưa chạy]` |

## 2. Cẩm nang quyết định (rút gọn)

```mermaid
flowchart TD
  Q1{Kiểu có sync.Mutex/WaitGroup/noCopy?} -- có --> P[LUÔN *T, receiver con trỏ]
  Q1 -- không --> Q2{Cần sửa gốc hoặc nil = vắng?}
  Q2 -- có --> P
  Q2 -- không --> Q3{Kích thước ≲ 64 B hoặc bất biến?}
  Q3 -- có --> V[Giá trị T]
  Q3 -- không --> B[Đo: truyền *T; còn trả về thì đo cấp phát]
```

- **Đọc kết quả escape:** `go build -gcflags=-m ./pkg 2>&1 | grep -E "moved to heap|escapes to heap"`; thêm `-m -m` để biết **vì sao**.
- **Đo cấp phát:** `go test -bench . -benchmem` (cột `allocs/op`) + `b.Loop()` (Bài 8).
- **Giảm áp lực GC:** ít object, ít con trỏ; cấp phát một slice liền thay vì hàng triệu `*T` nhỏ; dùng mảng/số thay cho `string` khi dữ liệu có độ dài cố định.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Tin `&x` ⇒ heap | tối ưu sai chỗ | đọc `-m` |
| Giả định `string` field "không con trỏ" | GC vẫn quét | `[N]byte`/số cho dữ liệu cố định |
| Copy struct có Mutex | `copylocks` / race | `*T` + vet |
| `T` vào interface cần `*T` | lỗi biên dịch dài | truyền `&t` |
| `map[string]T` + method con trỏ | `cannot call pointer method` | `map[string]*T` hoặc đọc-sửa-ghi |
| PATCH bằng `*T` mong phân biệt `null` | `null` = vắng | kiểu Optional riêng |
| Trả `*Big` "cho nhanh" | 64 ns, 1 alloc | đo trước |
| `unsafe.String` rồi sửa byte gốc | chuỗi đổi ngầm | không sửa nguồn |

## 4. Lab & đáp án gợi ý
1. Viết 6 hàm (trả `&local`, `any`, closure thoát, closure cục bộ, gửi channel, `fmt.Println`) và dự đoán trước, rồi đối chiếu với `-gcflags=-m`.
2. Benchmark `retVal() Big` vs `retPtr() *Big` với `Big` 16/64/160/1024 B; tìm ngưỡng hòa vốn trên máy bạn.
3. Tạo 2 triệu bản ghi `*string` vs `string` vs `[16]byte`; đo `runtime.GC()` (best of 5).
4. Dùng `go vet` bắt một struct có Mutex bị copy.
5. Viết `Optional[T]` phân biệt vắng/null/giá trị cho PATCH.
**Gợi ý 2:** nhớ `//go:noinline` để compiler không nội tuyến hóa che chi phí; ngưỡng hòa vốn nằm khoảng vài chục đến vài trăm byte tùy CPU.

## 5. Tự kiểm tra
- [ ] `p := &x` có chắc làm `x` lên heap không?
- [ ] Vì sao `string` vẫn khiến GC phải quét?
- [ ] Vì sao `User{}` không gán được cho interface có method con trỏ?
- [ ] `{}` và `{"a":null}` giải mã vào `*string` ra gì?
- [ ] Khi nào trả `T` tốt hơn trả `*T`?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** `-gcflags=-m` cho 7 trường hợp, snippet closure thiếu `}`, lỗi interface/map/field, `copylocks`, PATCH `*string` (`{}`/`null`/`""`/`"A"`), `unsafe.String`, kích thước (string 16, `*T` 8), GC đầy đủ 3 kiểu bản ghi, benchmark receiver Small/Big và trả `T` vs `*T`.
> **Chỉ theo tài liệu:** Green Tea GC (1.25/1.26), slice stack-alloc (1.25/1.26), `new(expr)` (1.26). **Không đo:** JIT Java, Rust.


> **Mục tiêu:** Hiểu pointer trong Go ở tầng bản chất (memory layout, escape analysis, GC interaction) — không chỉ "cú pháp `&` và `*`" — để ra quyết định đúng về performance và correctness. So sánh trực tiếp với Java reference và Rust ownership.
>
> **Level:** Advanced (bonus lesson — đọc sau Bài 2, trước khi vào Production Phase 4)

---

## 0. Vì sao cần bài riêng cho pointer?

Bài 2 đã giới thiệu pointer ở mức cú pháp. Nhưng phần lớn bug/perf issue thực chiến ở PDMS đến từ **hiểu sai bản chất**:

```
┌───────────────────────────────────────────────────────────┐
│  NGỘ NHẬN PHỔ BIẾN                 │  SỰ THẬT              │
├─────────────────────────────────────┼───────────────────────┤
│ "dùng pointer luôn nhanh hơn"       │ Sai — tuỳ struct size │
│                                     │ và escape analysis    │
│ "&x nghĩa là x lên heap"            │ Sai — compiler quyết  │
│                                     │ định qua escape       │
│                                     │ analysis, không phải  │
│                                     │ cú pháp & quyết định   │
│ "pointer receiver luôn implement    │ Sai — method set rule │
│ được interface"                    │ khác nhau giữa T và *T│
│ "Go có GC nên không cần quan tâm   │ Sai — pointer density │
│ pointer nữa"                       │ ảnh hưởng trực tiếp   │
│                                     │ GC pause time          │
└─────────────────────────────────────┴───────────────────────┘
```

---

## 1. Pointer là gì — bản chất

Một pointer là **một giá trị chứa địa chỉ bộ nhớ**, có kiểu (`*T`), cho biết ô nhớ đó lưu giá trị kiểu `T`.

```
Biến thường:                  Pointer:
┌────────────┐                ┌────────────┐
│ x = 42     │                │ p          │
│ addr: 0xc000  │             │ addr: 0xc040  │
└────────────┘                │ value: 0xc000 │ ──► trỏ tới x
                               └────────────┘

var x int = 42
var p *int = &x
```

Khác Java: trong Java **mọi object variable đã là reference** (bạn không thấy con trỏ, JVM ẩn nó đi). Trong Go, bạn **chọn** khi nào dùng giá trị (copy) và khi nào dùng pointer (reference) — đây là khác biệt tư duy lớn nhất khi chuyển từ Java sang Go.

```go
// Java: reference là mặc định và ẩn
User u = new User("Bach");
modify(u); // luôn truyền reference, không copy

// Go: bạn CHỌN tường minh
u := User{Name: "Bach"}
modifyByValue(u)   // copy toàn bộ struct
modifyByPointer(&u) // truyền địa chỉ, có thể mutate gốc
```

---

## 2. Stack vs Heap — vùng nhớ pointer trỏ tới

```
┌─────────────────────────────────────────────────────────┐
│                    GOROUTINE STACK                      │
│  (nhỏ, nhanh, tự grow/shrink, dọn dẹp = pop frame)       │
│  ┌─────────────┐                                         │
│  │ func foo()  │  local var x int = 42                  │
│  │ frame       │  → nằm trên stack NẾU không escape      │
│  └─────────────┘                                         │
├─────────────────────────────────────────────────────────┤
│                        HEAP                              │
│  (chậm hơn, dọn dẹp bởi GC — tracing GC quét pointer)    │
│  ┌─────────────┐                                         │
│  │ *User{...}  │  → nằm trên heap NẾU escape ra ngoài    │
│  └─────────────┘     scope của hàm tạo ra nó             │
└─────────────────────────────────────────────────────────┘
```

Điểm mấu chốt: **Go compiler tự quyết định** một giá trị nằm ở stack hay heap thông qua **escape analysis**, không phải do bạn viết `&` hay không.

---

## 3. Escape Analysis — trái tim của vấn đề

**Quy tắc cốt lõi:** nếu compiler chứng minh được một giá trị **không thể được tham chiếu sau khi hàm return**, nó ở lại stack. Nếu không chứng minh được (giá trị "thoát" — escape), nó phải lên heap.

```go
// KHÔNG escape — ở lại stack
func sum() int {
    x := 42
    y := x + 1
    return y   // chỉ trả về giá trị, không trả về địa chỉ của x
}

// ESCAPE — lên heap
func newUser() *User {
    u := User{Name: "Bach"}
    return &u   // trả về ĐỊA CHỈ — caller giữ tham chiếu sau khi
                 // frame của newUser() đã bị pop → bắt buộc heap
}
```

Kiểm tra thật, đừng đoán — dùng chính công cụ compiler:

```bash
go build -gcflags="-m" ./...

# Output mẫu:
# ./main.go:12:9: &u escapes to heap
# ./main.go:20:6: x does not escape
```

### Các trường hợp escape phổ biến ở PDMS

```go
// 1. Trả về pointer tới local variable → escape
func NewOrder(id string) *Order { o := Order{ID: id}; return &o }

// 2. Gán vào interface{} (kể cả log.Println, fmt.Sprintf) → thường escape
//    vì interface value cần lưu type info + pointer tới data
logger.Info("order created", zap.Any("order", order)) // order có thể escape

// 3. Closure capture biến bên ngoài → escape nếu closure thoát khỏi hàm
func makeHandler() func() {
    counter := 0
    return func() { counter++ } // counter escape lên heap, sống cùng closure

// 4. Gửi qua channel → escape, vì goroutine khác đọc data này
ch <- &user

// 5. Slice/map append vượt capacity → element có thể bị copy sang
//    vùng nhớ mới (không hẳn là "escape" theo nghĩa GC nhưng tương tự
//    về hệ quả: đừng giữ pointer trỏ vào phần tử cũ trước khi append)
```

**Hệ quả thực chiến:** hàm `Repository.FindByID()` trả `*Entity` gần như luôn khiến entity escape lên heap — đó là **trade-off có chủ đích** (tránh copy struct lớn), không phải lỗi.

---

## 4. GC và pointer — vì sao "pointer density" quan trọng

Go dùng **tracing, concurrent, tri-color mark-and-sweep GC**. GC phải **quét mọi pointer** để biết object nào còn sống.

```
┌──────────────────────────────────────────────────────────┐
│  STRUCT NHIỀU POINTER          │  STRUCT ÍT/KHÔNG POINTER │
├─────────────────────────────────┼──────────────────────────┤
│ type Node struct {              │ type Point struct {      │
│   Value *string                 │   X, Y float64           │
│   Next  *Node                   │ }                        │
│   Meta  map[string]*Tag         │                          │
│ }                                │                          │
│                                  │                          │
│ GC phải scan 3 pointer field    │ GC scan = 0 (scalar-only │
│ mỗi Node → GC pause time tăng   │ struct — GC bỏ qua hoàn  │
│ tuyến tính theo số object       │ toàn khi quét)            │
└─────────────────────────────────┴──────────────────────────┘
```

**Rule of thumb tối ưu GC:** với struct chứa hàng triệu instance (cache, hot path), **giảm số lượng pointer field**, ưu tiên giá trị nhúng (embedded value) thay vì `*T` field khi có thể — điều này trực tiếp giảm GC scan time.

```go
// Nặng cho GC khi có 1M records trong cache
type CacheEntry struct {
    Key   *string
    Value *string
    Meta  *Metadata
}

// Nhẹ hơn — Go tự động không cần scan các field giá trị
type CacheEntry struct {
    Key   string
    Value string
    Meta  Metadata // nếu Metadata cũng toàn giá trị
}
```

---

## 5. Value semantics vs Pointer semantics — khi nào dùng gì

```
┌────────────────────────────────────────────────────────────┐
│                    QUYẾT ĐỊNH THỰC CHIẾN                   │
├──────────────────────────────┬───────────────────────────────┤
│  DÙNG VALUE (copy)            │  DÙNG POINTER                │
├──────────────────────────────┼───────────────────────────────┤
│ Struct nhỏ (≤ 3-4 field,      │ Struct lớn (nhiều field,      │
│ ~vài chục byte)                │ tránh copy tốn kém)           │
│ Immutable / DTO                │ Cần mutate field gốc          │
│ Không có mutex/state bên trong│ Có sync.Mutex/sync.WaitGroup  │
│                                │ bên trong (BẮT BUỘC pointer,  │
│                                │ copy mutex là bug nghiêm trọng)│
│ Concurrency: mỗi goroutine     │ Optional value — nil biểu thị │
│ cần bản riêng, tránh race      │ "không có" (thay vì zero value)│
│ Value implement interface đơn │ Cần implement interface qua    │
│ giản, không cần method mutate │ pointer receiver method set   │
└──────────────────────────────┴───────────────────────────────┘
```

⚠️ **Trap nghiêm trọng nhất:** copy một struct chứa `sync.Mutex` hoặc field đã lock → data race hoặc deadlock khó debug. `go vet` sẽ cảnh báo `copylocks` — đừng bỏ qua warning này.

```go
type SafeCounter struct {
    mu    sync.Mutex // KHÔNG BAO GIỜ copy struct này theo value
    count int
}

func (c *SafeCounter) Inc() { // bắt buộc pointer receiver
    c.mu.Lock()
    defer c.mu.Unlock()
    c.count++
}
```

---

## 6. Method Set — vì sao pointer receiver "kén" hơn bạn tưởng

Đây là chỗ dev từ Java hay bị bug runtime khó hiểu nhất: **giá trị kiểu `T` và `*T` có method set khác nhau.**

```
┌─────────────────────────────────────────────────────────┐
│  Method set của T          │  Method set của *T          │
├─────────────────────────────┼──────────────────────────────┤
│  chỉ các method có value    │  TẤT CẢ method có value     │
│  receiver (u User)          │  receiver LẪN pointer        │
│                              │  receiver (u User) VÀ       │
│                              │  (u *User)                  │
└─────────────────────────────┴──────────────────────────────┘
```

```go
type Notifier interface { Notify() }

type User struct{ Name string }
func (u *User) Notify() { fmt.Println("hi", u.Name) } // pointer receiver

var n Notifier
n = &User{Name: "Bach"} // ✅ OK — *User có Notify()
n = User{Name: "Bach"}  // ❌ compile error!
// "User does not implement Notifier (Notify method has pointer receiver)"
```

**Vì sao rule này tồn tại:** value `User{}` không có địa chỉ đảm bảo tại chỗ gọi (ví dụ map value không addressable), nên Go không thể tự động lấy `&u` để gọi pointer-receiver method một cách an toàn trong mọi context → compiler chặn từ sớm thay vì để runtime panic.

```go
// TRAP kinh điển: map value không addressable
m := map[string]User{"a": {Name: "Bach"}}
// m["a"].SetName("X") // ❌ compile error nếu SetName là pointer receiver
// → phải: u := m["a"]; u.SetName("X"); m["a"] = u
```

---

## 7. Pointer to Pointer & nil — dùng đúng chỗ

```go
var p *int        // p == nil, kiểu *int
var pp **int = &p // pointer trỏ tới pointer — hiếm dùng, chủ yếu khi
                   // cần hàm modify chính biến pointer của caller

func replace(pp **User, newUser *User) {
    *pp = newUser // thay đổi con trỏ mà caller đang giữ
}
```

Thực chiến ở PDMS, pattern phổ biến hơn nhiều là **dùng `*T` để biểu diễn optional/nullable field** — thay thế cho Java's `null` nhưng tường minh hơn:

```go
type UpdateDocumentRequest struct {
    Status   *string // nil = "không update field này"
    Priority *int    // phân biệt được "set về 0" vs "không gửi field"
}

// So sánh: nếu dùng string/int thường, không phân biệt được
// "client gửi status rỗng" với "client không gửi field status" —
// đây chính là JSON PATCH semantics, *T là cách Go giải bài toán này.
```

---

## 8. unsafe.Pointer — biết để tránh, không phải để dùng

Go **cố tình không có pointer arithmetic** (khác C/Rust unsafe) để giữ memory safety. `unsafe.Pointer` là cửa hậu — chỉ dùng trong thư viện hiệu năng cực cao (ví dụ zero-copy `[]byte` ↔ `string` conversion), **không dùng trong business code**.

```go
// unsafe.Pointer cho phép "ép kiểu" giữa các pointer type —
// dùng trong std lib (ví dụ strings.Builder) nhưng bypass hoàn toàn
// type safety và GC assumptions. Nếu bạn thấy mình cần unsafe.Pointer
// trong code nghiệp vụ PDMS → dừng lại, gần như luôn có cách khác an toàn hơn.
```

---

## 9. So sánh tổng thể: Go vs Java vs Rust

```
┌────────────────┬───────────────────┬────────────────────┬─────────────────────┐
│                │ Java               │ Go                 │ Rust                │
├────────────────┼───────────────────┼────────────────────┼─────────────────────┤
│ Mặc định        │ reference (ẩn)     │ value (tường minh) │ value + ownership   │
│ Null            │ null → NPE         │ nil → panic khi    │ Option<T> — không   │
│                 │                    │ dereference        │ có null             │
│ Bộ nhớ          │ luôn heap, GC      │ stack hoặc heap    │ stack mặc định,      │
│                 │ quản lý toàn bộ    │ (escape analysis)  │ Box<T> cho heap      │
│ An toàn tại     │ GC dọn runtime,    │ GC dọn runtime,     │ Compile-time qua     │
│ compile-time?   │ không kiểm tra     │ không kiểm tra      │ borrow checker —     │
│                 │ tại compile-time   │ tại compile-time    │ dangling pointer bị  │
│                 │                    │                     │ bắt lúc compile      │
│ Con trỏ số học  │ Không có           │ Không có            │ Không có (an toàn)   │
│ Nhiều owner     │ GC tự động         │ GC tự động          │ Rc<T>/Arc<T> tường   │
│                 │                    │                     │ minh                 │
└────────────────┴───────────────────┴────────────────────┴─────────────────────┘
```

**Insight quan trọng nhất cho bạn (Java background):** Java ẩn hoàn toàn khái niệm pointer, khiến bạn quen "không cần nghĩ" về vùng nhớ. Go bắt bạn nghĩ tường minh nhưng vẫn có GC bảo vệ khỏi dangling pointer/use-after-free — một **điểm trung gian có chủ đích** giữa sự an toàn của Java và sự kiểm soát của C/Rust.

---

## 10. Checklist tối ưu pointer trong production (PDMS)

```
┌─────────────────────────────────────────────────────────┐
│  ✅ Luôn chạy `go build -gcflags="-m"` khi nghi ngờ một  │
│     giá trị hot-path bị escape ngoài ý muốn              │
│  ✅ Struct chứa sync.Mutex/sync.WaitGroup → LUÔN pointer  │
│     receiver, không bao giờ copy                          │
│  ✅ Struct lớn (>3-4 field hoặc chứa slice/map/string     │
│     nhiều) truyền qua repository/service layer → dùng     │
│     pointer để tránh copy                                 │
│  ✅ DTO nhỏ, immutable, đi qua nhiều layer trong 1 request │
│     → value được, tránh alias bug (function khác vô tình  │
│     mutate)                                                │
│  ✅ Field optional trong request DTO (PATCH semantics) →   │
│     dùng *T                                                │
│  ✅ Cache/struct có hàng triệu instance → giảm số pointer  │
│     field để giảm áp lực GC scan                           │
│  ✅ Nếu method cần implement interface qua pointer receiver│
│     → nhớ rule: giá trị T không tự động thoả mãn interface │
│  ❌ Đừng dùng pointer "cho chắc" hoặc "cho nhanh" mà không  │
│     benchmark — với struct nhỏ, pointer có thể CHẬM hơn    │
│     (thêm 1 lần dereference + áp lực GC) so với value copy │
└─────────────────────────────────────────────────────────┘
```

---

## 11. Tổng kết Bài 23

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────┤
│  ✅ Pointer = giá trị chứa địa chỉ; Go bắt bạn chọn   │
│     tường minh giữa value và pointer semantics        │
│  ✅ Stack vs heap KHÔNG do cú pháp & quyết định — do   │
│     escape analysis của compiler quyết định            │
│  ✅ Nhiều pointer field = nhiều việc cho GC scan —     │
│     ảnh hưởng trực tiếp GC pause time                  │
│  ✅ Method set của T và *T khác nhau — pointer         │
│     receiver không tự implement interface cho T value  │
│  ✅ *T là cách Go biểu diễn "optional field" tường minh│
│     (PATCH semantics), thay vì null ẩn như Java        │
│  ✅ unsafe.Pointer tồn tại nhưng gần như không bao giờ │
│     cần trong business code                            │
│  ✅ Đừng tối ưu bằng cảm tính — benchmark trước khi     │
│     quyết định value hay pointer                        │
└─────────────────────────────────────────────────────┘
```

**Xem lại:** [[Bai-2-Syntax-Types-Structs|Bài 2: Syntax, Types, Structs & Methods]] (phần 5 — pointer cơ bản)
**Liên quan:** [[Performance-Pitfalls-Go|Performance Pitfalls in Go]]
**Bài tiếp theo gợi ý:** Áp dụng escape analysis vào GORM repository layer của PDMS — benchmark `FindByID() User` vs `FindByID() *User` với struct thật.

---

**Bài tập:**
1. Chạy `go build -gcflags="-m"` trên một service thật của PDMS, tìm 3 chỗ escape lên heap không cần thiết
2. Viết benchmark so sánh value receiver vs pointer receiver cho struct 2 field vs struct 20 field
3. Tìm 1 chỗ trong PDMS đang copy struct chứa `sync.Mutex` (nếu có) — sửa lại bằng `go vet`

---
*Tags: #go #pointers #escape-analysis #gc #performance #zero-to-hero*


> [!warning] Đính chính hàng 1 của bảng ở đầu bài (22/12/2026)
> Câu "`x does not escape` chỉ in khi dùng `-m -m`" là **sai**. Đã chạy lại (Go 1.24.7): với `-m` thường, compiler **có in** `does not escape` cho giá trị kiểu *con trỏ/composite* (`&U{...} does not escape`, tham số `u does not escape`). Nó **không in gì** cho biến **số nguyên cục bộ** như `x := 42` (không có gì để "thoát"). `-m -m` chỉ thêm lý do chi tiết/đồ thị luồng. `[chạy]`
