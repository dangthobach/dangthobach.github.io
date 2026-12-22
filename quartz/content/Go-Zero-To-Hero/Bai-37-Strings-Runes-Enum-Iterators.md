---
type: course
domain: languages/go
status: active
created: 2026-08-16
updated: 2026-08-16
tags: []
---

# Bài 37: Strings/Runes, Enum Pattern & Range-over-Func Iterators

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, stdlib, 2 vCPU. Thư viện ngoài (`x/text`, `uniseg`, `exhaustive`) không tải được nên chỉ `[nguồn]`/`[chưa chạy]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn xử lý chuỗi Unicode (tiếng Việt, emoji) không làm hỏng dữ liệu, dựng được **enum an toàn** có `String()`/`Valid()`/JSON, và viết/ghép **iterator** (`iter.Seq`) đúng luật `yield`. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-34-Constants-Control-Flow-Arrays|Bài 34]], [[Go-Zero-To-Hero/Bai-35-Functions-Deep-Dive|Bài 35]], [[Go-Zero-To-Hero/Bai-6-Interfaces-Generics|Bài 6]].

```mermaid
flowchart LR
  S[string = bytes UTF-8, bất biến] --> L["len = số BYTE"]
  S --> R["[]rune / range = số RUNE (code point)"]
  R --> G["người dùng thấy = GRAPHEME (nhiều rune)"]
  E[enum = int có tên] --> V[Valid + String + JSON ở biên]
  I["iter.Seq: func(yield)"] --> Y["yield trả false ⇒ PHẢI dừng"]
```
**Mẹo nhớ:** *byte ≠ rune ≠ grapheme. enum Go không "đóng". `yield` false = dừng ngay.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `len("Hồ sơ")` | "7 byte" (và sơ đồ cộng `1+3+1+1+2 = … = 7`) | **Sai: là 8 byte.** Đã chạy: `48 e1 bb 93 20 73 c6 a1` ⇒ `len=8`, `5 rune`. Offset khi `range`: `H=0, ồ=1 (3B), space=4, s=5, ơ=6 (2B)` — khớp §1.4 (offset đúng, tổng byte = 8, không phải 7). Lưu ý: kết quả này áp dụng cho dạng **NFC** (ồ = `U+1ED3` dựng sẵn); nếu dữ liệu ở dạng **NFD** (tổ hợp) thì số byte/rune khác (xem hàng 5). | `[chạy]` |
| 2 | §1 `s[1]` | "1 byte giữa" | Đã chạy: `s[1]=0xe1` (byte đầu của `ồ`); `s[1:2]="\xe1"` (không hợp lệ), `s[1:4]="ồ"` (đúng), `utf8.ValidString(s[1:3])=false`. | `[chạy]` |
| 3 | §1.3 `s[:n]` "panic hoặc data hỏng" | Mô tả | Chính xác hơn: `s[:n]` **chỉ panic khi `n > len(s)`** (đã chạy: `slice bounds out of range [:100] with length 8`); khi `n` nằm giữa ký tự thì **không panic**, trả chuỗi UTF-8 không hợp lệ: `s[:2]="H\xe1"`, và `range` cho `U+FFFD` ở vị trí đó. | `[chạy]` |
| 4 | §1.2 `reverse` "ĐÚNG" | Reverse theo rune | Đúng với dạng NFC: `reverse("Hồ sơ")="ơs ồH"`, còn `reverseBad` ra chuỗi **không hợp lệ UTF-8** (đã chạy, `valid=false`). **Nhưng chưa đúng với ký tự tổ hợp (NFD) hoặc emoji ghép**: dữ liệu NFD `"Hồ sơ"` (11 byte, 8 rune) bị đảo thành `"̛os ̀̂oH"` — dấu thanh/mũ đứng **trước** chữ cái sai chỗ. Muốn đảo "ký tự người dùng nhìn thấy" phải đảo theo grapheme (`uniseg`). | `[chạy]` |
| 5 | §1.1 `norm` + `uniseg` | Ví dụ import | (a) Mẫu import `golang.org/x/text/unicode/norm` **không dùng** ⇒ compile lỗi `imported and not used` (cùng loại với lỗi đã chạy với `"os"`). (b) `uniseg.GraphemeClusterCount(s string) (n int)` có thật; pkg.go.dev (bản lưu 20/12/2026) cho thấy tài liệu v0.4.7 (08/02/2024) và cảnh báo có bản mới hơn trong module. Chưa chạy được. Dùng `norm.NFC.String(s)` để chuẩn hóa trước khi so sánh/đếm dữ liệu từ hệ thống cũ. Số liệu emoji ghép: `"👨‍👩‍👧‍👦"` = **25 byte, 7 rune** (đã chạy), nhưng 1 grapheme. | `[chạy]` (số liệu) · `[nguồn]`/`[chưa chạy]` (uniseg, norm) |
| 6 | §1 (thiếu) | UTF-8 không hợp lệ | `range` trên byte lỗi cho `U+FFFD` (đã chạy). Kiểm tra `utf8.ValidString` ở biên; sửa bằng `strings.ToValidUTF8("a\xffb","?")` ⇒ `"a?b"` (đã chạy). Bỏ ký tự điều khiển: `unicode.IsControl('\n')=true`. | `[chạy]` |
| 7 | §1 (thiếu) | Chữ hoa/thường | `strings.ToUpper("hồ sơ")="HỒ SƠ"`, `strings.EqualFold("Hồ","HỒ")=true`; nhưng `ToUpper("Straße")="STRAßE"` (không đổi ß → SS). Với so khớp Unicode phức tạp dùng `x/text`. | `[chạy]` |
| 8 | §1.5 `+=` vs `Builder` | "~50M byte copy thừa" | **Đo thực tế (10.000 id dạng `doc-00001`, `go1.24.7`):** `+=` **109,5 ms/op, 582 MB/op, 10.002 alloc**; `Builder`+`Grow` **0,14 ms/op, 160 KB/op, 1 alloc**; `strings.Join` **0,086 ms/op, 112 KB/op, 1 alloc**. Con số "50M" của bài gốc thấp hơn thực tế khoảng 10×; nó phụ thuộc độ dài id (tổng ≈ ½·n²·độ dài mỗi phần). Với dữ liệu sẵn trong slice, **`strings.Join` là cách ngắn nhất**. | `[đo]` |
| 9 | §2.1 enum + `Valid()` | `DocumentStatus(99)` | Đã chạy: `DocumentStatus(99)` in `DocumentStatus(99)`, `Valid()=false`, và `-1` cũng in `DocumentStatus(-1)` (không panic). `%v %d %s %q` ⇒ `approved 2 approved "approved"`. | `[chạy]` |
| 10 | §2.4 `MarshalJSON` trên enum | Cách làm | Đã chạy: **không** cài marshal ⇒ `"s":2`; có `MarshalJSON` ⇒ `"sj":"approved"`. Nhưng: dùng làm **khóa map** thì `MarshalJSON` **bị bỏ qua** (`map[StatusJ]int` ⇒ `{"1":3}`), còn **`MarshalText`/`UnmarshalText`** thì chạy cả cho giá trị lẫn khóa (`{"pending_review":3}`). Khuyến nghị: cài **`encoding.TextMarshaler`** thay vì `MarshalJSON` cho enum. | `[chạy]` |
| 11 | §2.4 `UnmarshalJSON` | Bản của bài | Đã chạy 4 trường hợp: số `2` ⇒ `json: cannot unmarshal number into Go value of type string`; `"nope"` ⇒ `invalid status "nope"`; trường **vắng** ⇒ không gọi, giữ zero value (`draft`); `null` ⇒ **vẫn gọi** `UnmarshalJSON` với `null` và bản của bài báo lỗi `invalid status ""`. Theo quy ước, xử lý `null` là **no-op** (`if string(data)=="null" { return nil }`). | `[chạy]` |
| 12 | §2.2 bit flag `uint8` | "bỏ quyền bằng `&^=`" | Đã chạy: `0011` ⇒ sau `&^= PermEdit` thành `0001`. Giới hạn: kiểu `uint8` chỉ chứa **8 cờ**; cờ thứ 9 ⇒ lỗi `cannot use 1 << iota (untyped int constant 256) as P value in constant declaration (overflows)`. | `[chạy]` |
| 13 | §2.2 (thiếu) | Kiểm tra nhiều cờ | `u&mask != 0` là **"có ÍT NHẤT MỘT cờ"**; muốn "có TẤT CẢ" dùng `u&mask == mask`. Đã chạy: `u=0001`, mask=`View|Edit` ⇒ `u&mask != 0` là `true` nhưng `Has(mask)` là `false`. | `[chạy]` |
| 14 | §2.3 `exhaustive` | `//exhaustive:enforce` | README `nishanths/exhaustive` (bản lưu 17/10/2026) mô tả công cụ kiểm tra `switch` trên kiểu enum và liệt kê cờ (`-check`, `-default-signifies-exhaustive`…) nhưng **không nêu** chỉ thị `//exhaustive:enforce` — tôi không xác minh được chỉ thị này; kiểm tra tài liệu `doc.go` của gói trước khi dùng. Chưa chạy. | `[nguồn]` (một phần) · `[chưa chạy]` |
| 15 | §3 `iter.Seq` | Model | Đã chạy: `AllDocuments`-kiểu `All()`, `break` giữa chừng dừng đệ quy (`a b (break at b)`); `slices.Collect(Map(Filter(…)))` ⇒ `[b c1]`. | `[chạy]` |
| 16 | §3 (thiếu) | Iterator **bỏ qua** `yield=false` | Đã chạy: iterator vẫn gọi `yield` sau khi vòng lặp `break` ⇒ **panic** `runtime error: range function continued iteration after function for loop body returned false`. Luật: **`yield` trả `false` ⇒ return ngay.** | `[chạy]` |
| 17 | §3.2 `maps.Keys` | Dùng với range | Đã chạy: ba lần liên tiếp cho thứ tự khác nhau (`[approved archived draft]` rồi `[draft approved archived]`) — thứ tự map **ngẫu nhiên**; cần ổn định ⇒ `slices.Sorted(maps.Keys(m))` ⇒ `[draft approved archived]` (sắp theo giá trị int). | `[chạy]` |
| 18 | §3.4 `iter.Pull` | "chạy trên goroutine riêng, dùng channel" | Cơ chế không phải channel: source `iter/iter.go` dùng `newcoro`/`coroswitch` (coroutine của runtime). Nhưng hệ quả quan sát được đúng: `NumGoroutine` **1 → 2** khi `Pull`, **về 1** sau `stop()`; `next()` sau `stop()` trả `ok=false`. | `[chạy]` · `[nguồn]` |
| 19 | §3.4 quên `stop()` | "goroutine leak" | Xác nhận: **100 lần `Pull` không gọi `stop`** ⇒ `NumGoroutine = 101` sau `runtime.GC()` (rò rỉ thật). Luôn `defer stop()`. | `[chạy]` |
| 20 | §3 mới (Go 1.24) | Iterator trong stdlib | `strings.SplitSeq`, `strings.Lines`, `strings.FieldsSeq` (Go **1.24**) đã chạy: `a|b|c|`, `"x\n""y\n"`, `[a b]`; tránh cấp phát slice trung gian khi chỉ cần duyệt một lần. | `[chạy]` |
| 21 | §3.3 "chưa có trong stdlib" | Filter/Map | Đúng ở 1.24.7 (tự viết như bài); `slices.Collect`/`Sorted`/`Values`/`All` có sẵn từ 1.23. Hỗ trợ **generic methods** (Go 1.27) không thay đổi `Filter/Map` dạng hàm nhưng mở đường cho API dạng method `[nguồn]`/`[chưa chạy]`. | `[chạy]` · `[nguồn]` |

## 2. Mẫu dùng ngay

```go
// Cắt tên hiển thị an toàn theo rune, có chuẩn hóa NFC (cần x/text)
func SafeName(s string, max int) string {
    s = strings.TrimSpace(strings.ToValidUTF8(s, ""))
    s = strings.Map(func(r rune) rune { if unicode.IsControl(r) { return -1 }; return r }, s)
    if utf8.RuneCountInString(s) <= max { return s }
    r := []rune(s)
    return string(r[:max]) + "…"
}

// Enum + TextMarshaler (dùng được cho cả khóa map)
func (s DocumentStatus) MarshalText() ([]byte, error) { return []byte(s.String()), nil }
func (s *DocumentStatus) UnmarshalText(b []byte) error {
    for i, n := range names { if n == string(b) { *s = DocumentStatus(i); return nil } }
    return fmt.Errorf("invalid document status: %q", b)
}

// Iterator đúng luật
func (f *Node) All() iter.Seq[Doc] {
    return func(yield func(Doc) bool) {
        var walk func(*Node) bool
        walk = func(n *Node) bool {
            for _, d := range n.Docs { if !yield(d) { return false } }
            for _, c := range n.Children { if !walk(c) { return false } }
            return true
        }
        walk(f)
    }
}
```
`[chạy]` cho cấu trúc enum/iterator (đã chạy các biến thể); `SafeName` đầy đủ `[mô hình]` (ghép từ các hàm đã chạy riêng).

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `len(s)` coi là số ký tự | tiếng Việt/emoji sai | `utf8.RuneCountInString`; grapheme dùng `uniseg` |
| `s[:n]` giữa ký tự | chuỗi lỗi UTF-8, `\uFFFD` | cắt theo rune |
| Đảo chuỗi theo byte | UTF-8 hỏng | đảo theo rune (và grapheme với NFD/emoji) |
| `+=` trong vòng lặp lớn | 110 ms, 582 MB (n=10k) | `Builder`/`Join` |
| Enum chỉ có `iota` | giá trị rác lọt vào | `Valid()` ở biên + `TextUnmarshaler` |
| `MarshalJSON` mà dùng làm khóa map | khóa là số | dùng `MarshalText` |
| `UnmarshalJSON` không xử lý `null` | lỗi bất ngờ | `null` ⇒ no-op |
| Cờ `uint8` quá 8 cờ | lỗi tràn khi biên dịch | dùng `uint16/32` |
| `u&mask != 0` tưởng "có tất cả" | quyền sai | `u&mask == mask` |
| Iterator tiếp tục sau `yield=false` | panic | `if !yield(v) { return }` |
| Quên `stop()` của `iter.Pull` | rò goroutine | `defer stop()` |

## 4. Lab & đáp án gợi ý
1. `SanitizeDisplayName` với bộ test: `"Hồ sơ"` (NFC), cùng chuỗi dạng NFD, emoji ghép, chuỗi chứa byte lỗi `\xff`, chuỗi điều khiển.
2. Enum `DocumentPriority` bit-flag 4 cờ + `Has(all)`/`HasAny`.
3. Iterator `Seq2[int, Doc]` trả (độ sâu, doc); kiểm tra `break` dừng đệ quy; test iterator **xấu** để thấy panic.
4. Benchmark `+=` / `Builder` / `Join` với n=1k, 10k, 100k, ghi lại độ tăng thời gian (kỳ vọng ~bậc hai với `+=`).
5. `json.Marshal(map[Enum]int)` với `MarshalJSON` vs `MarshalText`.
**Gợi ý 3:** truyền `depth` qua tham số của hàm đệ quy `walk(n, depth)` và `yield(depth, d)`.

## 5. Tự kiểm tra
- [ ] `len("Hồ sơ")` bằng bao nhiêu và vì sao?
- [ ] `s[:2]` có panic không? Nếu không thì kết quả là gì?
- [ ] Vì sao `reverse` theo rune vẫn sai với dữ liệu NFD?
- [ ] `MarshalJSON` hay `MarshalText` dùng được cho khóa map?
- [ ] `u&mask != 0` và `u&mask == mask` khác nhau thế nào?
- [ ] Điều gì xảy ra nếu iterator bỏ qua `yield=false`?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7):** len/rune/offset của "Hồ sơ" (8 byte), `s[1]`/`s[:2]`/panic `[:100]`, reverse đúng/sai/NFD, truncate, emoji 25B/7 rune, `ToValidUTF8`, `IsControl`, `ToUpper/EqualFold`, benchmark `+=`/Builder/Join (109 ms/582 MB vs 0,14 ms/160 KB vs 0,086 ms), enum `String/Valid`, JSON marshal/unmarshal (số, sai, null, vắng, khóa map), bit flag (tràn `uint8`, `&^=`, mask), iterator `break`/Filter/Map/Collect, `maps.Keys` ngẫu nhiên, `iter.Pull` (+stop, rò rỉ 101), iterator panic, `SplitSeq/Lines/FieldsSeq`.
> **Theo tài liệu:** `uniseg.GraphemeClusterCount` (pkg.go.dev, v0.4.7), README `exhaustive` (không xác nhận chỉ thị). **Không chạy:** `x/text/norm`, `uniseg`, `exhaustive`, Go ≥1.25.


> **Mục tiêu:** Bài cuối nhóm "Cú pháp nền tảng" — nặng về code thực chiến hơn lý thuyết. String Go là UTF-8 immutable byte sequence (khác Java `String` UTF-16), Go không có `enum` native nên cần pattern chuẩn, và Go 1.23+ có iterator model hoàn toàn mới (`range-over-func`) đang dần thay thế việc viết getter trả `[]T`.
>
> **Level:** Foundation (đọc sau Bài 35). Range-over-func yêu cầu Go ≥ 1.23.

---

## 1. Strings & Runes — UTF-8 Byte Sequence, không phải mảng ký tự

```go
s := "Hồ sơ" // "Hồ sơ" = document record, ví dụ domain PDMS
fmt.Println(len(s))          // 7 — SỐ BYTE, không phải số ký tự!
fmt.Println(len([]rune(s)))  // 5 — số RUNE (ký tự Unicode thật)
```

```
┌────────────────────────────────────────────────────────────┐
│         "Hồ sơ" TRONG BỘ NHỚ — UTF-8 BYTE SEQUENCE            │
│                                                              │
│  H    ồ          s    ơ                                     │
│  │    │           │    │                                     │
│  1B  3B (ồ=U+1ED3) 1B 1B  2B (ơ=U+01A1)     ← 1 space = 1B    │
│  ─────────────────────────────────────                      │
│  Tổng: 1+3+1+1+2 = ... = 7 byte, nhưng chỉ 5 rune             │
│                                                              │
│  s[1] KHÔNG PHẢI 'ồ' — nó là 1 BYTE GIỮA của chuỗi UTF-8 3    │
│  byte, vô nghĩa nếu đứng riêng lẻ!                             │
└────────────────────────────────────────────────────────────┘
```

⚠ **Trap kinh điển:** `s[i]` index vào **byte**, không phải ký tự. Với ASCII thuần (a-z, 0-9) thì 1 byte = 1 ký tự nên không sao — nhưng bất kỳ dữ liệu tiếng Việt/CJK/emoji nào trong PDMS (tên người, tên hồ sơ tiếng Việt có dấu) mà index/slice theo byte sẽ cắt đứt giữa 1 ký tự multi-byte, gây `�` hoặc dữ liệu hỏng.

### 1.1 Advanced #1 — Đếm ký tự đúng chuẩn (không chỉ đếm rune)

```go
import (
    "unicode/utf8"
    "golang.org/x/text/unicode/norm" // xử lý ký tự tổ hợp (combining marks)
)

// Đếm rune — ĐỦ cho hầu hết trường hợp
n := utf8.RuneCountInString("Hồ sơ khách hàng") // đúng, nhanh, không alloc

// Đếm "grapheme cluster" (ký tự người dùng NHÌN THẤY) — cần khi
// có emoji ghép (👨‍👩‍👧‍👦 = 1 grapheme nhưng NHIỀU rune) hoặc
// tiếng Việt dùng dấu tổ hợp thay vì ký tự dựng sẵn (rất hiếm gặp
// nhưng có thể xảy ra với dữ liệu nhập từ hệ thống cũ/OCR)
import "github.com/rivo/uniseg"
n2 := uniseg.GraphemeClusterCount("Hồ sơ 👨‍👩‍👧") // đúng số ký tự hiển thị
```

### 1.2 Advanced #2 — Reverse string UTF-8-safe (câu hỏi phỏng vấn kinh điển, code sai rất phổ biến)

```go
// ❌ SAI — reverse theo byte, phá vỡ multi-byte character
func reverseBad(s string) string {
    b := []byte(s)
    for i, j := 0, len(b)-1; i < j; i, j = i+1, j-1 {
        b[i], b[j] = b[j], b[i]
    }
    return string(b) // "Hồ" → chuỗi rác vì đảo ngược byte giữa char 3-byte
}

// ✅ ĐÚNG — reverse theo rune
func reverse(s string) string {
    r := []rune(s)
    for i, j := 0, len(r)-1; i < j; i, j = i+1, j-1 {
        r[i], r[j] = r[j], r[i]
    }
    return string(r)
}
```

### 1.3 Advanced #3 — Truncate string an toàn (rất hay cần khi cắt preview tên hồ sơ)

```go
// ❌ SAI — s[:n] cắt theo byte offset, có thể cắt giữa ký tự
func truncateBad(s string, n int) string {
    return s[:n] // panic hoặc data hỏng nếu n rơi giữa multi-byte char
}

// ✅ ĐÚNG — cắt theo rune, kiểm tra boundary
func truncate(s string, maxRunes int) string {
    if utf8.RuneCountInString(s) <= maxRunes {
        return s
    }
    r := []rune(s)
    return string(r[:maxRunes]) + "…"
}

truncate("Hồ sơ vay vốn khách hàng doanh nghiệp", 10)
// → "Hồ sơ vay …" — cắt đúng ranh giới ký tự
```

### 1.4 Advanced #4 — Iterate rune với index byte chính xác (dùng khi cần vị trí gốc)

```go
s := "Hồ sơ"
for i, r := range s { // i = BYTE offset, r = rune (KHÔNG phải index thứ i)
    fmt.Printf("byte offset %d: %c (U+%04X)\n", i, r, r)
}
// byte offset 0: H (U+0048)
// byte offset 1: ồ (U+1ED3)   ← nhảy 3 byte cho 'ồ', không phải +1
// byte offset 4: (space)
// byte offset 5: s (U+0073)
// byte offset 6: ơ (U+01A1)
```

### 1.5 Advanced #5 — `strings.Builder` cho concatenation hiệu năng cao

```go
// ❌ O(n²) — mỗi lần += tạo string MỚI (string immutable trong Go)
func buildBad(docs []Document) string {
    var result string
    for _, d := range docs {
        result += d.ID + ", " // allocate + copy TOÀN BỘ result mỗi lần
    }
    return result
}

// ✅ O(n) — Builder ghi trực tiếp vào buffer nội bộ, không copy lại
func build(docs []Document) string {
    var b strings.Builder
    b.Grow(len(docs) * 16) // pre-allocate ước lượng — tránh grow nhiều lần
    for _, d := range docs {
        b.WriteString(d.ID)
        b.WriteString(", ")
    }
    return b.String() // KHÔNG copy — trả trực tiếp buffer nội bộ
}
```

```
┌────────────────────────────────────────────────────────────┐
│  string += string (loop N lần)     │  strings.Builder        │
├────────────────────────────────────┼──────────────────────────┤
│  Mỗi vòng: allocate string mới độ   │  Ghi trực tiếp vào []byte│
│  dài tăng dần, copy TOÀN BỘ nội     │  buffer nội bộ, chỉ grow │
│  dung cũ sang → O(n²) tổng          │  buffer khi cần → O(n)   │
│  Với 10.000 document ID: ~50M byte │  Với 10.000: chỉ vài KB   │
│  copy thừa (tam giác cấp số cộng)   │  buffer thao tác          │
└────────────────────────────────────┴──────────────────────────┘
```

---

## 2. Enum Pattern — Go không có `enum`, phải tự dựng đúng chuẩn

Đã giới thiệu `iota` cơ bản ở Bài 34. Giờ đi vào pattern **production-grade** đầy đủ.

### 2.1 Advanced #1 — Enum an toàn kiểu (type-safe) + `Stringer` + validation

```go
type DocumentStatus int

const (
    StatusDraft DocumentStatus = iota
    StatusPendingReview
    StatusApproved
    StatusArchived
    statusCount // trick: giữ chỗ để biết TỔNG số status, không export
)

// Implement fmt.Stringer — bất kỳ đâu dùng %v, %s, Println đều tự
// gọi String() thay vì in số nguyên vô nghĩa
func (s DocumentStatus) String() string {
    names := [...]string{"draft", "pending_review", "approved", "archived"}
    if s < 0 || int(s) >= len(names) {
        return fmt.Sprintf("DocumentStatus(%d)", int(s)) // fallback an toàn
    }
    return names[s]
}

// Validation — Go compiler KHÔNG tự chặn DocumentStatus(999),
// phải tự viết hàm kiểm tra tại boundary (API handler, DB scan)
func (s DocumentStatus) Valid() bool {
    return s >= StatusDraft && s < statusCount
}

fmt.Println(StatusApproved)        // "approved" — nhờ Stringer
fmt.Println(DocumentStatus(99))    // "DocumentStatus(99)" — không panic
```

⚠ **Khác biệt cốt lõi với Java enum:** Java `enum` là **closed type** — compiler đảm bảo giá trị luôn nằm trong tập hợp đã khai báo. Go `DocumentStatus(99)` **biên dịch được và chạy được** — nó chỉ là `int` được đặt tên. Đây là lý do method `Valid()` ở trên **bắt buộc phải có** ở mọi enum dùng cho dữ liệu đến từ bên ngoài (JSON request, DB row, message Kafka).

### 2.2 Advanced #2 — Bit flag enum (iota với shift) — dùng cho permission/feature flag

```go
type DocumentPermission uint8

const (
    PermView DocumentPermission = 1 << iota // 1  (0b0001)
    PermEdit                                 // 2  (0b0010)
    PermDelete                               // 4  (0b0100)
    PermShare                                // 8  (0b1000)
)

// Kết hợp nhiều permission bằng OR
userPerms := PermView | PermEdit // 0b0011 = 3

// Kiểm tra CÓ permission bằng AND
if userPerms&PermEdit != 0 {
    fmt.Println("user có quyền edit")
}

// Bỏ 1 permission bằng AND NOT (&^)
userPerms &^= PermEdit // bỏ quyền Edit, giữ nguyên các quyền khác
```

```
┌────────────────────────────────────────────────────────────┐
│              BIT FLAG — iota << N                            │
├───────────────┬──────────────┬───────────────────────────┤
│  Const         │  iota        │  Giá trị nhị phân          │
├───────────────┼──────────────┼───────────────────────────┤
│  PermView      │  0            │  1 << 0 = 0001             │
│  PermEdit      │  1            │  1 << 1 = 0010             │
│  PermDelete    │  2            │  1 << 2 = 0100             │
│  PermShare     │  3            │  1 << 3 = 1000             │
└───────────────┴──────────────┴───────────────────────────┘
So sánh Java: EnumSet<Permission> dùng bitmask nội bộ tương tự,
nhưng Go bit flag là kỹ thuật TƯỜNG MINH developer tự quản lý.
```

### 2.3 Advanced #3 — Exhaustive switch check tại compile-time (giả lập, vì Go không có native)

```go
// Go KHÔNG cảnh báo nếu switch thiếu case như Java "sealed" pattern
// matching — nhưng có công cụ lint để giả lập:
// go install github.com/nishanths/exhaustive/cmd/exhaustive@latest
// exhaustive ./...
//
//exhaustive:enforce
func slaHours(s DocumentStatus) int {
    switch s {
    case StatusDraft:
        return 0
    case StatusPendingReview:
        return 24
    case StatusApproved:
        return 0
    case StatusArchived:
        return 0
    // Nếu thêm StatusRejected sau này mà QUÊN thêm case ở đây,
    // linter `exhaustive` sẽ FAIL build trong CI — đây là cách
    // PDMS mô phỏng "sealed enum" của Java mà Go không có sẵn
    }
    return 0
}
```

### 2.4 Advanced #4 — Enum + JSON marshal/unmarshal tường minh

```go
// Mặc định json.Marshal(StatusApproved) → 2 (số nguyên vô nghĩa
// với client). Muốn API trả "approved" phải tự implement:

func (s DocumentStatus) MarshalJSON() ([]byte, error) {
    return json.Marshal(s.String())
}

func (s *DocumentStatus) UnmarshalJSON(data []byte) error {
    var str string
    if err := json.Unmarshal(data, &str); err != nil {
        return err
    }
    names := map[string]DocumentStatus{
        "draft": StatusDraft, "pending_review": StatusPendingReview,
        "approved": StatusApproved, "archived": StatusArchived,
    }
    v, ok := names[str]
    if !ok {
        return fmt.Errorf("invalid document status: %q", str)
    }
    *s = v
    return nil
}
```

---

## 3. Range-over-Func — Iterator Model Mới (Go 1.23+)

Trước Go 1.23, muốn duyệt custom collection phải trả `[]T` (tốn memory copy toàn bộ) hoặc tự viết interface kiểu `Next() (T, bool)` cồng kềnh. Go 1.23 đưa iterator vào cú pháp `range` trực tiếp qua package `iter`.

```
┌────────────────────────────────────────────────────────────┐
│                 ITER PACKAGE — 2 KIỂU CHUẨN                  │
├────────────────────────────────────────────────────────────┤
│  iter.Seq[V]      = func(yield func(V) bool)                 │
│    → range trả 1 giá trị mỗi lần   (for v := range seq)       │
│  iter.Seq2[K, V]  = func(yield func(K, V) bool)               │
│    → range trả 2 giá trị mỗi lần   (for k, v := range seq2)   │
│                                                              │
│  "yield" là callback do RUNTIME cung cấp — hàm iterator gọi   │
│  yield(v) cho MỖI phần tử; yield trả false = caller đã break, │
│  iterator PHẢI dừng lại ngay (không được yield thêm)           │
└────────────────────────────────────────────────────────────┘
```

### 3.1 Advanced #1 — Custom iterator cho cây thư mục PDMS (nối tiếp ví dụ Bài 35)

```go
import "iter"

type FolderNode struct {
    Name      string
    Documents []Document
    Children  []*FolderNode
}

// AllDocuments trả về iter.Seq[Document] — duyệt TOÀN BỘ document
// trong cây (kể cả folder con) mà KHÔNG cần allocate []Document
// trung gian chứa hết mọi thứ trước
func (f *FolderNode) AllDocuments() iter.Seq[Document] {
    return func(yield func(Document) bool) {
        var walk func(n *FolderNode) bool
        walk = func(n *FolderNode) bool {
            for _, d := range n.Documents {
                if !yield(d) {
                    return false // caller break → dừng đệ quy ngay
                }
            }
            for _, child := range n.Children {
                if !walk(child) {
                    return false // propagate break lên toàn bộ cây
                }
            }
            return true
        }
        walk(f)
    }
}

// Dùng y hệt range trên slice — nhưng KHÔNG có []Document trung
// gian nào được allocate, và break dừng NGAY LẬP TỨC giữa cây
for doc := range root.AllDocuments() {
    if doc.Status == StatusRejected {
        fmt.Println("found rejected:", doc.ID)
        break // yield nhận false, walk() dừng đệ quy ngay tức khắc
    }
}
```

```
┌────────────────────────────────────────────────────────────┐
│      SO SÁNH: []Document RETURN vs iter.Seq[Document]        │
├──────────────────────────────┬───────────────────────────────┤
│  func AllDocuments() []Document│  func AllDocuments() iter.Seq  │
│  → phải duyệt HẾT cây, gom     │  → LAZY — chỉ tính tới đâu cần │
│    hết vào 1 slice TRƯỚC KHI   │    tới đó, break dừng NGAY,     │
│    caller kịp dùng phần tử đầu │    không tốn công duyệt phần    │
│    tiên                         │    còn lại của cây               │
│  → tốn memory O(n) cho slice   │  → O(1) memory phụ trội          │
│    trung gian dù caller chỉ    │    (không có slice trung gian)   │
│    cần 1-2 phần tử đầu           │                                 │
└──────────────────────────────┴───────────────────────────────┘
```

### 3.2 Advanced #2 — `iter.Seq2` cho key-value, tương thích stdlib mới

```go
// Go 1.23+ stdlib đã có sẵn iterator cho map — maps.Keys/maps.Values
// (package "maps", KHÔNG phải built-in map type)
import "maps"

statusCounts := map[DocumentStatus]int{
    StatusDraft: 5, StatusApproved: 12,
}
for status := range maps.Keys(statusCounts) {
    fmt.Println(status)
}

// Tự viết Seq2 — ví dụ trả (folder path, document) cho toàn cây
func (f *FolderNode) AllWithPath() iter.Seq2[string, Document] {
    return func(yield func(string, Document) bool) {
        var walk func(n *FolderNode, path string) bool
        walk = func(n *FolderNode, path string) bool {
            full := path + "/" + n.Name
            for _, d := range n.Documents {
                if !yield(full, d) {
                    return false
                }
            }
            for _, c := range n.Children {
                if !walk(c, full) {
                    return false
                }
            }
            return true
        }
        walk(f, "")
    }
}

for path, doc := range root.AllWithPath() {
    fmt.Printf("%s/%s\n", path, doc.ID)
}
```

### 3.3 Advanced #3 — Compose iterator kiểu "filter/map" (functional style, không cần library ngoài)

```go
// Filter — trả iterator MỚI chỉ yield phần tử thỏa điều kiện
func Filter[V any](seq iter.Seq[V], keep func(V) bool) iter.Seq[V] {
    return func(yield func(V) bool) {
        for v := range seq {
            if keep(v) {
                if !yield(v) {
                    return
                }
            }
        }
    }
}

// Map — biến đổi type, giống stream().map() của Java
func Map[V, R any](seq iter.Seq[V], fn func(V) R) iter.Seq[R] {
    return func(yield func(R) bool) {
        for v := range seq {
            if !yield(fn(v)) {
                return
            }
        }
    }
}

// Compose — chain 3 iterator, KHÔNG allocate slice trung gian nào
approvedIDs := Map(
    Filter(root.AllDocuments(), func(d Document) bool {
        return d.Status == StatusApproved
    }),
    func(d Document) string { return d.ID },
)
for id := range approvedIDs {
    fmt.Println(id)
}
```

```
┌────────────────────────────────────────────────────────────┐
│  Java Stream API              │  Go 1.23+ iter.Seq            │
├──────────────────────────────────┼──────────────────────────────┤
│  docs.stream()                  │  Filter(Map(seq, ...), ...)   │
│    .filter(d -> ...)             │  → compose bằng function call, │
│    .map(d -> d.getId())          │    không có method chaining    │
│    .collect(toList())            │    cú pháp sẵn (chưa có trong  │
│                                   │    stdlib, tự viết như trên)   │
│  Lazy evaluation (Stream)        │  Lazy evaluation (yield-based) │
│  Terminal operation trigger chạy │  range loop trigger chạy thật   │
└──────────────────────────────────┴──────────────────────────────┘
```

### 3.4 Advanced #4 — `iter.Pull` khi cần iterator "kéo" thủ công (không dùng trong range)

```go
// Hiếm dùng nhưng quan trọng khi cần dừng/tiếp tục iterator giữa
// chừng mà KHÔNG nằm trong 1 range loop liên tục (ví dụ paginate
// qua nhiều HTTP request riêng biệt, giữ trạng thái giữa các request)
next, stop := iter.Pull(root.AllDocuments())
defer stop() // LUÔN gọi stop() để giải phóng goroutine nội bộ

doc1, ok := next()
if ok {
    fmt.Println("first:", doc1.ID)
}
doc2, ok := next()
if ok {
    fmt.Println("second:", doc2.ID)
}
// iter.Pull chạy iterator function trên 1 goroutine riêng, dùng
// channel để "kéo" từng giá trị — cost cao hơn range trực tiếp,
// chỉ dùng khi thực sự cần pull-based control flow
```

⚠ **Trap:** quên gọi `stop()` sau `iter.Pull` gây **goroutine leak** thật sự — vì `iter.Pull` chạy sẵn 1 goroutine chờ ở channel, không tự dọn nếu không được báo dừng. Đây là ví dụ nối tiếp trực tiếp phần "goroutine leak" đã nói ở Bài 3 mục 5.1.

---

## 4. Tổng kết Bài 37

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ string Go = UTF-8 byte sequence immutable — len() đếm │
│     byte, không đếm ký tự. Index/slice theo byte có thể   │
│     cắt đứt giữa ký tự multi-byte (tiếng Việt, CJK, emoji)│
│  ✅ range string trả (byte offset, rune) — không phải      │
│     (index tuần tự, char)                                 │
│  ✅ strings.Builder cho concatenation O(n) thay vì O(n²)   │
│  ✅ Go không có enum native — pattern chuẩn: iota + type   │
│     riêng + Stringer + Valid() + MarshalJSON tường minh    │
│  ✅ Bit flag enum dùng iota << N cho permission/feature flag│
│  ✅ Linter `exhaustive` giả lập sealed-enum check của Java  │
│  ✅ Go 1.23+ range-over-func (iter.Seq/Seq2): iterator lazy,│
│     break dừng ngay, không allocate slice trung gian        │
│  ✅ Compose Filter/Map trên iterator = functional style     │
│     không cần library ngoài, nhưng phải tự viết chaining     │
│  ✅ iter.Pull chạy goroutine riêng — PHẢI gọi stop() để       │
│     tránh goroutine leak                                     │
└─────────────────────────────────────────────────────────┘
```

**Hoàn thành Nhóm 1 (Cú pháp nền tảng):** Bài 34 → 35 → 36 (Scheduler, bonus) → 37. Toàn bộ 14 gap ban đầu từ gobyexample.com đã được cover, cộng thêm 1 bài deep-dive scheduler không có trong list gốc.

**Liên quan trong vault:** [[Bai-34-Constants-Control-Flow-Arrays|Bài 34]] · [[Bai-35-Functions-Deep-Dive|Bài 35]] · [[Bai-2-Syntax-Types-Structs|Bài 2]] (Slices, Maps) · [[Bai-6-Interfaces-Generics|Bài 6]] (Generics dùng trong Filter/Map ở mục 3.3)

---

**Bài tập:**
1. Viết `SanitizeDisplayName(s string, maxRunes int) string` xử lý đúng UTF-8: trim whitespace, truncate an toàn theo rune, loại bỏ control character — test với tên có dấu tiếng Việt và ít nhất 1 emoji
2. Định nghĩa `DocumentPriority` bit-flag enum (`Urgent`, `NeedsLegalReview`, `NeedsManagerApproval`, `CustomerFacing`) và viết hàm `RoutingRule(p DocumentPriority) []string` trả danh sách team cần route dựa trên tổ hợp flag
3. Viết iterator `iter.Seq2[int, Document]` trả (độ sâu trong cây, document) cho `FolderNode`, dùng để in ra document kèm thụt lề theo độ sâu
4. Benchmark (`go test -bench`) so sánh `string +=` vs `strings.Builder` với 10.000 lần ghép — verify độ chênh lệch O(n²) vs O(n) bằng số liệu thật

---
*Tags: #go #strings #runes #enum #iota #iterators #range-over-func #zero-to-hero #foundation*


> [!warning] Đính chính hàng 14 (depth-pass, 22/12/2026)
> Ở hàng 14 tôi viết cờ `-default-signifies-exhaustive` — **tên cờ này tôi không xác minh được** từ README. Những cờ README thực sự liệt kê (bản lưu 17/10/2026) là: `-check`, `-constignore`, `-typeignore`, `-typeonly` (và vài cờ ngắn như `-B`, `-casenil`, `-d`, `-e`, `-g`, `-i`, `-p`). Chỉ thị `//exhaustive:enforce` cũng **chưa được xác nhận**. Hãy chạy `exhaustive -help` và đọc tài liệu gói trước khi đưa vào CI. `[nguồn]` · `[chưa chạy]`
