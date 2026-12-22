---
type: course
domain: languages/go
status: active
created: 2026-08-05
updated: 2026-08-05
tags: []
---

# Bài 34: Constants, Control Flow & Arrays — Nền Tảng Hay Bị Bỏ Qua

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]` = Go **1.24.7**, stdlib. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn dùng đúng `const`/`iota`, 4 dạng `for` (cộng `range` trên số nguyên), `if` với init statement, `switch` không rơi xuống, và hiểu **mảng `[N]T` là kiểu giá trị**. Đây là bài **nền tảng**, đọc ngay sau Bài 1. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-1-Go-Mindset|Bài 1]].

```mermaid
flowchart LR
  C[const] --> U[untyped: kiểu theo ngữ cảnh]
  C --> T[typed: kiểu cố định]
  C --> I[iota: đếm theo dòng trong block]
  F[for] --> F1[3 phần] & F2[điều kiện] & F3[vô hạn] & F4[range]
  S[switch] --> S1[không fallthrough] & S2[không điều kiện] & S3[type switch]
  A["[N]T"] --> V[copy khi gán/truyền/range]
```
**Mẹo nhớ:** *const = tính lúc biên dịch; switch = tự break; array = giá trị, slice = tham chiếu.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1.1 untyped constant | `x + MaxRetries` cho int32/int64 | Đã chạy: `13 23 4.5` (int32, int64, float64 cùng một `MaxRetries`). Kiểu mặc định khi không có ngữ cảnh: `3`→`int`, `3.0`→`float64`, `'a'`→`int32` (rune), `1<<3`→`int`. Hằng số chưa định kiểu có **độ chính xác tùy ý** (đã chạy: `1<<100 >> 98 = 4`) nhưng khi gán vào biến phải vừa: `var small int32 = 1<<40` ⇒ lỗi `cannot use big (untyped int constant 1099511627776) as int32 value in variable declaration (overflows)`. | `[chạy]` |
| 2 | §1.1 typed const | `Timeout time.Duration` | Đã chạy: `%T` = `time.Duration`, in ra `5s`. | `[chạy]` |
| 3 | §1.2 `iota` + "skip bằng `_`" | Lớp ví dụ | Đã chạy: `StatusDraft, StatusPendingReview, _ , StatusArchived` → `0 1 3` (`_` chiếm số 2). Hai mẫu rất hay dùng: bit flag `1 << iota` → `1 2 4`; nhiều giá trị trên một dòng cùng `iota`: `a, b = iota, iota*10` → `0 0` rồi `1 10`. | `[chạy]` |
| 4 | §1.2 enum bằng `iota` | "dùng thay cho enum" | Không phải enum thật: **`DocumentStatus(99)` vẫn biên dịch** (đã chạy, in `99`) và giá trị **zero = `StatusDraft`**. Nên có `func (s DocumentStatus) Valid() bool`, `String()` (hoặc `stringer`), và cân nhắc bắt đầu từ `iota + 1` để zero value = "chưa đặt" (đã chạy với `Priority`: `Low=1`, `High=3`). | `[chạy]` |
| 5 | §1.3 "Go đảm bảo ở mức spec, Java thì phụ thuộc javac" | So sánh | **Không công bằng với Java:** JLS cũng định nghĩa *constant expression* và yêu cầu tính khi biên dịch (dùng trong `switch case`, inline `static final`). Khác biệt thật: hằng số Go có độ chính xác tùy ý và **untyped**. | `[mô hình]` |
| 6 | §2 danh sách `for` | "4 dạng" | Thiếu **`for i := range 5`** (range trên số nguyên, Go **1.22**) — đã chạy: tổng `0..4 = 10`. Từ 1.22 mỗi vòng `for i := 0; …` có **biến `i` riêng** (đã chạy: closure trả `0 1 2`, trước 1.22 sẽ là `3 3 3`). Range-over-func ở Go 1.23 (Bài 32). | `[chạy]` |
| 7 | §3 `if doc, err := …; err != nil { } else { }` | Phạm vi | Đã chạy: dùng `doc` sau khối `if` ⇒ lỗi `undefined: doc`. (Cách thường dùng: `doc, err := f(); if err != nil { return err }` để `doc` còn dùng tiếp.) | `[chạy]` |
| 8 | §3 "không có ternary" | Đúng | Đã chạy: `x > 0 ? 1 : 2` ⇒ `invalid character U+003F '?'` + `syntax error` (lỗi cú pháp, không phải lỗi kiểu). Go 1.26 `new(expr)` và 1.21 `min/max` giảm nhu cầu; còn lại dùng `if`. | `[chạy]` |
| 9 | §4 switch "Java mặc định fallthrough" | So sánh | Đúng với `case X:` kiểu cũ; **Java 14+ có `case X ->` không fallthrough** — nên nói "Java kiểu truyền thống". | `[mô hình]` (không chạy Java) |
| 10 | §4 `fallthrough` | "rơi xuống case sau" | **`fallthrough` vào case kế tiếp mà không kiểm tra điều kiện.** Đã chạy: `n=50` khớp `n>0` rồi `fallthrough` vào `case n>100` ⇒ chạy cả nhánh `>100` dù `50 ≤ 100`. Chỉ dùng khi chắc chắn. Không dùng được ở case cuối và trong type switch. | `[chạy]` |
| 11 | §4 `switch` | `case` trùng | Compiler bắt: `duplicate case 1 (constant of type int) in expression switch`. | `[chạy]` |
| 12 | §4 `break` trong switch trong for | Không nói | `break` chỉ thoát `switch`, không thoát `for` (Bài 32 hàng 14). | `[chạy]` (Bài 32) |
| 13 | §5 array copy | "COPY TOÀN BỘ" | Đã chạy: `b := a; b[0]=100` ⇒ `a[0]=1`; `modifyArr(a)` ⇒ không đổi; `modifyPtr(&a)` ⇒ **999**; `modifySl(slice)` ⇒ 999. | `[chạy]` |
| 14 | §5 (thiếu) | **`range` trên array duyệt BẢN SAO** | Đã chạy: sau khi trong vòng lặp đặt `arr[2]=100`: `for _, v := range arr` thấy `[1 2 3]` (bản sao), `range slice` thấy **`[1 2 100]`**, `range &arr` thấy **`[1 2 100]`**. Bẫy khi bạn vừa duyệt vừa sửa. | `[chạy]` |
| 15 | §5 kích thước là một phần của kiểu | Mô tả | `[3]int` và `[4]int` là **hai kiểu khác nhau**: `a == b` ⇒ `invalid operation: a == b (mismatched types [3]int and [4]int)`; chỉ số hằng ngoài giới hạn bị bắt khi biên dịch: `invalid argument: index 5 out of bounds [0:3]`. `[...]string{2:"c", 0:"a"}` có độ dài 3. Mảng dùng được làm **khóa map** (`map[[2]int]string` đã chạy). Kích thước: `[32]byte`=32 B, `[1024]int`=8192 B (copy 8 KB mỗi lần truyền giá trị). | `[chạy]` |
| 16 | §5 so sánh checksum bằng `==` | Ví dụ SHA-256 | Đã chạy: `sha256.Sum256` có kiểu `[32]uint8`, `c1 == c2` đúng. **Lưu ý bảo mật:** với MAC/token bí mật không dùng `==` (rò thời gian) mà dùng `hmac.Equal`/`subtle.ConstantTimeCompare` (kiến thức chung; chưa chạy). Checksum toàn vẹn file thì `==` vẫn ổn. | `[chạy]` · `[mô hình]` |
| 17 | Bài tập 3 `DocumentEvent` type switch | Gợi ý | Type switch không dùng được `fallthrough`; `case nil` khớp interface rỗng (Bài 4: typed-nil khác `nil`). | `[mô hình]` |
| 18 | Mới (Go 1.21–1.26) | Liên quan | `min`/`max`/`clear` builtin (1.21), loopvar (1.22), `range` int (1.22), `new(expr)` (1.26), `go vet` bắt `Println` có `%T` (đã gặp khi chạy: *"call has possible Printf formatting directive"*). | `[chạy]` · `[nguồn]` (1.26) |

## 2. Bảng ghi nhớ nhanh

| Chủ đề | Quy tắc |
|---|---|
| `const` | tính lúc biên dịch; untyped thì theo ngữ cảnh; tràn kiểu ⇒ lỗi biên dịch |
| `iota` | tăng theo **dòng** trong block; reset mỗi block; `_` bỏ qua |
| `switch` | tự `break`; `fallthrough` **vô điều kiện**; có `switch {}` không điều kiện |
| `for` | 5 dạng: 3 phần / điều kiện / vô hạn / `range` / `range N` |
| `[N]T` | kiểu giá trị; copy khi gán, truyền, **và khi `range`** |
| Dùng gì | slice mặc định; array cho dữ liệu cố định nhỏ (hash, UUID, khóa map) |

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Enum `iota` nhận giá trị rác | `DocumentStatus(99)` biên dịch | `Valid()` + kiểm tra ở biên |
| Zero value của enum là giá trị thật đầu tiên | `Draft` mặc định | bắt đầu `iota + 1` hoặc có `Unknown` |
| `fallthrough` tưởng "kiểm tra điều kiện" | chạy nhánh sai | tránh, dùng `case a, b:` |
| Sửa array trong `range` mong thấy thay đổi | vẫn giá trị cũ | `range &arr` hoặc slice |
| Truyền mảng lớn theo giá trị | copy nhiều KB | truyền `*[N]T` hoặc slice |
| Dùng `==` cho mảng khác kích thước | lỗi `mismatched types` | cùng kiểu |
| `i++` vòng `for` + closure (trước 1.22) | mọi closure thấy giá trị cuối | từ 1.22 đã sửa |

## 4. Lab & đáp án gợi ý
1. Enum `Priority` (Low..Critical) có `String()`, `Valid()`, và `ParsePriority(string)`; test mọi giá trị + giá trị rác.
2. Hàm `sla(p Priority) time.Duration` dùng `switch` và kiểm tra bằng test bảng.
3. Chứng minh bằng test: `[16]byte` truyền theo giá trị không ảnh hưởng caller; `*[16]byte` thì có.
4. Viết vòng `for` có `range arr` và `range &arr` và so sánh đầu ra khi sửa trong vòng lặp.
5. Dùng `for i := range 3` thay cho vòng 3-phần ở mọi nơi có thể.
**Gợi ý 1:** `[...]string{"?","Low","Medium","High","Critical"}[p]` làm `String()`; kiểm tra `p >= Low && p <= Critical`.

## 5. Tự kiểm tra
- [ ] Vì sao `var small int32 = 1<<40` không biên dịch được còn `1<<100 >> 98` thì được?
- [ ] `fallthrough` có kiểm tra điều kiện của case kế tiếp không?
- [ ] `range arr` và `range &arr` khác gì khi sửa phần tử trong vòng lặp?
- [ ] `[3]int` có so sánh `==` được với `[4]int` không?
- [ ] Vì sao `DocumentStatus(99)` hợp lệ về mặt biên dịch?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** untyped/typed const, hằng chính xác tùy ý, tràn kiểu, `iota` (skip, flag, nhiều giá trị/dòng), enum rác, `fallthrough` vô điều kiện, `range` int, loopvar, `if` scope, ternary, `case` trùng, array copy/ptr/slice, kích thước, `range` array vs slice vs `&arr`, `sha256`, `[...]`, khóa map mảng.
> **Chỉ theo hiểu biết chung:** so sánh Java (JLS constant expression, `case ->`), `hmac.Equal`. **Chưa chạy:** Go 1.25+.


> **Mục tiêu:** Đây là nhóm khái niệm tưởng "quá cơ bản để viết riêng một bài", nhưng chính vì bị coi nhẹ mà dev Java/Spring chuyển sang Go hay dính bug từ `iota`, từ switch **không fallthrough** (ngược hẳn Java!), và từ array copy-by-value. Bài này lấp khoảng trống đó — so sánh trực tiếp với Java như các bài trước.
>
> **Level:** Foundation (nên đọc trước Bài 2, dù được viết sau)

---

## 0. Vì sao cần viết riêng?

```
┌──────────────────────────────────────────────────────────┐
│  GIẢ ĐỊNH SAI CỦA DEV JAVA        │  THỰC TẾ TRONG GO       │
├────────────────────────────────────┼─────────────────────┤
│ "const" giống Java final           │ const là COMPILE-TIME, │
│                                     │ untyped, khác hẳn cơ   │
│                                     │ chế final runtime      │
│ switch có fallthrough như Java/C  │ Go switch KHÔNG         │
│                                     │ fallthrough mặc định    │
│ Array = List/ArrayList             │ Array là value type,    │
│                                     │ copy toàn bộ khi gán    │
│ for/while/do-while ba loại riêng  │ Go chỉ có DUY NHẤT `for`│
└────────────────────────────────────┴─────────────────────┘
```

---

## 1. Constants — Không chỉ là "final" của Java

### 1.1 Typed vs Untyped constant

```go
const MaxRetries = 3          // untyped constant — linh hoạt kiểu
const Timeout time.Duration = 5 * time.Second  // typed constant

var x int32 = 10
var y int64 = 20
// x + MaxRetries hoạt động với CẢ int32 và int64 vì MaxRetries untyped
fmt.Println(x + MaxRetries) // OK
fmt.Println(y + MaxRetries) // OK — cùng 1 hằng số, không cần ép kiểu
```

```
┌───────────────────────────────────────────────────────────┐
│              UNTYPED CONSTANT — "KIỂU LINH HOẠT"            │
│                                                             │
│   const MaxRetries = 3                                     │
│              │                                             │
│              ▼  compiler tự suy kiểu tại nơi SỬ DỤNG        │
│   ┌─────────┐  ┌─────────┐  ┌─────────┐                    │
│   │ int32   │  │ int64   │  │ float64 │                    │
│   │ context │  │ context │  │ context │                    │
│   └─────────┘  └─────────┘  └─────────┘                    │
│                                                             │
│   Khác Java: final int MAX = 3 luôn cố định là int,         │
│   muốn dùng ở long context phải ép kiểu (long) MAX          │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 `iota` — bộ đếm compile-time, dùng thay cho enum

Ví dụ gắn với domain PDMS — trạng thái vòng đời hồ sơ:

```go
type DocumentStatus int

const (
    StatusDraft DocumentStatus = iota // 0
    StatusPendingReview               // 1 — tự động += 1
    StatusApproved                    // 2
    StatusArchived                    // 3
)
```

```
┌─────────────────────────────────────────────────────────┐
│                  IOTA TRONG const BLOCK                  │
├───────────────────────────┬───────────────────────────┤
│  Dòng trong block          │  Giá trị iota tương ứng    │
├───────────────────────────┼───────────────────────────┤
│  StatusDraft = iota         │  0                         │
│  StatusPendingReview        │  1 (kế thừa "= iota" ngầm) │
│  StatusApproved             │  2                         │
│  StatusArchived             │  3                         │
└───────────────────────────┴───────────────────────────┘
iota reset về 0 ở MỖI const block mới — không phải biến toàn cục.
```

⚠ **Trap:** `iota` chỉ tăng theo **dòng**, không theo giá trị gán. Skip dòng bằng `_` nếu cần bỏ một giá trị (ví dụ giữ chỗ cho `StatusRejected` sau này mà không đổi số của các status phía sau).

### 1.3 Constant compile-time evaluation

```go
const KB = 1 << 10        // 1024, tính tại compile-time, không tốn cost runtime
const MB = KB * 1024
// So với Java: static final int KB = 1 << 10 vẫn phải qua constant
// folding của javac — Go đảm bảo điều này ở mức spec ngôn ngữ,
// không phụ thuộc optimization level của compiler
```

---

## 2. For — Duy nhất một loại vòng lặp

Go không có `while` hay `do-while` riêng — tất cả đều là `for`:

```go
// Dạng 1: classic 3-phần (giống Java for)
for i := 0; i < 10; i++ {
    fmt.Println(i)
}

// Dạng 2: chỉ có điều kiện — thay thế "while" của Java
count := 0
for count < 5 {
    count++
}

// Dạng 3: vô hạn — thay thế "while(true)"
for {
    if shouldStop() {
        break
    }
}

// Dạng 4: range — duyệt collection (chi tiết ở Bài 35)
for i, v := range []string{"a", "b"} {
    fmt.Println(i, v)
}
```

```
┌────────────────────────────────────────────────────┐
│  Java            │  Go tương đương                  │
├───────────────────┼──────────────────────────────────┤
│  for(;;)          │  for i := 0; i < n; i++ { }       │
│  while(cond)      │  for cond { }                     │
│  do { } while()    │  không có — mô phỏng bằng for{}   │
│                    │  + break ở cuối thân vòng lặp     │
│  for(T x : list)  │  for _, x := range list { }        │
└───────────────────┴──────────────────────────────────┘
```

---

## 3. If/Else — Không ngoặc, có init statement

```go
// Không cần ngoặc quanh điều kiện (khác Java bắt buộc có "()")
if x > 0 {
    fmt.Println("positive")
} else if x < 0 {
    fmt.Println("negative")
} else {
    fmt.Println("zero")
}

// Init statement — biến chỉ scope trong if/else, RẤT hay dùng
// với error handling (xem thêm Bài 4 — Error, defer, panic)
if doc, err := fetchDocument(id); err != nil {
    log.Printf("fetch failed: %v", err)
} else {
    process(doc) // doc chỉ tồn tại trong nhánh này
}
// doc và err KHÔNG tồn tại ở đây nữa — khác Java nơi biến khai báo
// trước if vẫn sống sau khối if/else
```

⚠ Go **không có toán tử ternary** (`cond ? a : b`). Muốn viết ngắn gọn phải dùng if/else đầy đủ hoặc một hàm helper — đây là lựa chọn thiết kế có chủ đích của Go team để tránh nested ternary khó đọc.

---

## 4. Switch — Trap lớn nhất cho dev Java: KHÔNG fallthrough

```go
switch docType {
case "invoice":
    handleInvoice()
case "contract":
    handleContract()
default:
    handleGeneric()
}
// Mỗi case tự động break — KHÔNG rơi xuống case tiếp theo
// Java/C: quên "break" là bug kinh điển. Go: ngược lại,
// muốn fallthrough phải viết TƯỜNG MINH bằng từ khoá `fallthrough`
```

```
┌──────────────────────────────────────────────────────────┐
│  JAVA switch                │  GO switch                  │
├──────────────────────────────┼──────────────────────────────┤
│  Mặc định: fallthrough        │  Mặc định: KHÔNG fallthrough│
│  Phải viết break để dừng      │  Phải viết `fallthrough` để  │
│                                │  cố tình rơi xuống case sau  │
│  Quên break = bug phổ biến    │  An toàn hơn theo mặc định   │
└──────────────────────────────┴──────────────────────────────┘
```

### 4.1 Switch không điều kiện — thay thế if/else chain dài

```go
switch {
case priority > 90:
    return "critical"
case priority > 50:
    return "normal"
default:
    return "low"
}
```

### 4.2 Type switch — dùng với interface (liên quan Bài 6)

```go
func describe(v any) string {
    switch val := v.(type) {
    case DocumentStatus:
        return fmt.Sprintf("status: %d", val)
    case string:
        return "text: " + val
    case nil:
        return "empty"
    default:
        return "unknown type"
    }
}
```

---

## 5. Arrays — Value type, KHÁC hoàn toàn Java array

Đây là trap nguy hiểm nhất trong bài — vì cú pháp `[N]T` trông giống mảng Java/C nhưng **semantics hoàn toàn khác**.

```go
// Array — kích thước là 1 phần của TYPE, cố định tại compile-time
var checksum [32]byte // ví dụ: SHA256 checksum của 1 file hồ sơ PDMS

a := [3]int{1, 2, 3}
b := a        // COPY TOÀN BỘ mảng, không phải reference!
b[0] = 100
fmt.Println(a[0]) // vẫn là 1 — a không đổi

func modify(arr [3]int) {
    arr[0] = 999 // chỉ sửa bản copy được truyền vào
}
modify(a)
fmt.Println(a[0]) // vẫn là 1
```

```
┌────────────────────────────────────────────────────────────┐
│         JAVA: int[] LUÔN LÀ REFERENCE (giống object)         │
│                                                               │
│   int[] a = {1,2,3};                                          │
│   int[] b = a;        b ──┐                                   │
│                            ▼                                  │
│                     ┌───┬───┬───┐                              │
│                a ──►│ 1 │ 2 │ 3 │   ← CÙNG 1 mảng trên heap    │
│                     └───┴───┴───┘                              │
│   b[0] = 100  →  a[0] cũng đổi thành 100!                      │
├────────────────────────────────────────────────────────────┤
│         GO: [N]T LÀ VALUE TYPE (giống struct/int)             │
│                                                               │
│   a := [3]int{1,2,3}   ┌───┬───┬───┐                           │
│                    a──►│ 1 │ 2 │ 3 │                            │
│                        └───┴───┴───┘                            │
│   b := a          COPY TOÀN BỘ                                 │
│                    b──►│ 1 │ 2 │ 3 │  ← mảng RIÊNG BIỆT         │
│                        └───┴───┴───┘                            │
│   b[0] = 100  →  a[0] VẪN LÀ 1                                 │
└────────────────────────────────────────────────────────────┘
```

⚠ **Vì sao PDMS code gần như luôn dùng slice `[]T` chứ không dùng array `[N]T`:** slice có con trỏ tới underlying array (xem lại slice header ở Bài 2) nên truyền qua function không copy toàn bộ dữ liệu. Array chỉ nên dùng khi kích thước thật sự cố định và nhỏ về mặt ngữ nghĩa — ví dụ `[32]byte` cho SHA256 checksum, `[4]byte` cho IPv4 — nơi "cố định kích thước + value semantics" chính là điều mình muốn (so sánh checksum bằng `==` trực tiếp được, vì array hỗ trợ so sánh bằng `==` còn slice thì không).

```go
c1 := sha256.Sum256(data1) // trả về [32]byte
c2 := sha256.Sum256(data2)
if c1 == c2 { // so sánh trực tiếp được vì là array, không phải slice!
    fmt.Println("checksums match")
}
```

---

## 6. Tổng kết Bài 34

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ const untyped linh hoạt hơn Java final, tính tại      │
│     compile-time                                          │
│  ✅ iota = bộ đếm theo dòng trong const block, dùng thay  │
│     cho enum (reset về 0 mỗi block mới)                   │
│  ✅ for là loop DUY NHẤT — 4 dạng thay cho while/do-while  │
│  ✅ if/else không ngoặc, có init statement scope riêng,    │
│     KHÔNG có ternary operator                              │
│  ✅ switch KHÔNG fallthrough mặc định — ngược Java/C        │
│  ✅ [N]T là value type, copy toàn bộ khi gán/truyền —       │
│     khác hẳn Java array (luôn reference). Dùng slice cho   │
│     hầu hết trường hợp, array cho fixed-size value data     │
│     (checksum, hash) cần so sánh bằng ==                    │
└─────────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** Bài 35 — Functions Sâu Hơn (Multiple Return Values, Variadic Functions, Closures, Recursion, Range over Built-in Types)

---

**Bài tập:**
1. Viết `const` block dùng `iota` cho `DocumentPriority` (Low, Medium, High, Critical) và một hàm nhận `switch` không điều kiện để map priority sang SLA (số giờ xử lý)
2. Viết function nhận `[16]byte` (giả lập UUID dạng array) bằng value và thử sửa nó bên trong function — verify caller không bị ảnh hưởng bằng test
3. Viết type switch xử lý 3 loại document event (`UploadedEvent`, `ApprovedEvent`, `ArchivedEvent`) implement chung 1 interface `DocumentEvent`

---
*Tags: #go #constants #control-flow #arrays #switch #zero-to-hero #foundation*
