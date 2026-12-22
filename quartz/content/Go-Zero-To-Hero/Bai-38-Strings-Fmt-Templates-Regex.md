---
type: course
domain: languages/go
status: active
created: 2026-08-16
updated: 2026-08-16
tags: []
---

# Bài 38: String Functions, Formatting, Templates & Regex — Nhóm 4 Phần 1

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5** (1.26.12 còn hỗ trợ). `[chạy]`/`[đo]` = Go **1.24.7**, stdlib, 2 vCPU (`strings`, `fmt`, `log/slog`, `text/template`, `html/template`, `regexp`). Zap không tải được ⇒ `[chưa chạy]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn dùng đúng `strings`, đọc/ghi đúng `fmt` verb, sinh email bằng template **an toàn XSS**, dùng `regexp` không phá hiệu năng — và biết **giới hạn của việc "mask PII"**. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-37-Strings-Runes-Enum-Iterators|Bài 37]], [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]].

```mermaid
flowchart LR
  T[text] --> S[strings: Cut, Fields, Replacer]
  T --> F["fmt: %v %+v %#v %T %w"]
  T --> TP{output đi đâu?}
  TP -->|browser/email HTML| H[html/template]
  TP -->|text/log| X[text/template]
  T --> R["regexp RE2: compile 1 lần, không lookbehind/backref"]
```
**Mẹo nhớ:** *HTML ⇒ `html/template`. regexp ⇒ compile 1 lần. Mask PII ⇒ chặn ở **mọi** đường ra (log, JSON), không chỉ `fmt`.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `EqualFold` "đúng hơn `ToLower==ToLower` (vd İ/i)" | Lý do | **Ví dụ bị đảo.** Đã chạy: `strings.EqualFold("İ","i") = false`, nhưng `strings.ToLower("İ") == "i"` là **true** (Go ánh xạ `U+0130` → `i`). Tức `ToLower==` mới là cách *coi İ bằng i*; còn `EqualFold` dùng simple case folding nên **không**. Cả hai đều coi Kelvin `K` (`U+212A`) bằng `K`; `EqualFold("ß","SS")=false`. Ưu điểm thật của `EqualFold`: **không cấp phát chuỗi** và theo đúng quy tắc fold; dùng thì ổn, nhưng đừng kỳ vọng xử lý đặc thù tiếng Thổ Nhĩ Kỳ — cần `golang.org/x/text/cases` + `language.Turkish` `[chưa chạy]`. | `[chạy]` |
| 2 | §1 `Split`/`Fields` | Mô tả | Đúng: `Split("a,b,,c",",")=["a" "b" "" "c"]`; `Fields` bỏ khoảng trắng thừa. `Cut("user:pa:ss",":")` ⇒ `user`, `pa:ss`, `true` (**chỉ cắt lần đầu**). Thêm Go 1.20: `CutPrefix("DOC-1","DOC-")` ⇒ `1,true`. | `[chạy]` |
| 3 | §1.2 `strings.Replacer` | "1 lần duyệt, nhanh hơn" | Đúng chiều, mức độ vừa phải: chuỗi 16 KB, 3 cặp thay — chuỗi `ReplaceAll`×3 **50,4 µs, 72 KB, 3 alloc**; `Replacer` **32,9 µs, 54 KB, 2 alloc** (~1,5×). Với HTML, **dùng `html.EscapeString` hoặc `html/template`** thay vì tự viết: `html.EscapeString` đổi `"` thành `&#34;` (không phải `&quot;`) — cả hai hợp lệ. **Bẫy thứ tự:** chuỗi `ReplaceAll` mà thay `<` **trước** `&` ⇒ `&amp;lt;x&gt;` (double-escape, đã chạy); `Replacer` tránh được vì quét một lượt. | `[đo]` · `[chạy]` |
| 4 | §2 `%v/%+v/%#v/%T` | Mô tả | Đã chạy: `{D1 approved}`, `{ID:D1 Status:approved}`, `main.Document{ID:"D1", Status:1}`, `main.Document`. Con trỏ in `&{D1 approved}`. | `[chạy]` |
| 5 | §2 (thiếu) | **Field không export bỏ qua `String()`** | Đã chạy: struct có field **chưa export** `status Status` in `{H1 1}` (số) chứ không phải `approved`, vì `fmt` không gọi method của field unexported. Sửa: export field hoặc cài `String()` cho cả struct. | `[chạy]` |
| 6 | §2 (thiếu) | Verb sai | Chạy: `%d` với string ⇒ `%!d(string=str)`; thiếu đối số ⇒ `%!d(MISSING)`; thừa ⇒ `%!(EXTRA string=b)`. **`go vet` bắt cả ba** (`wrong type`, `reads arg #2`, `needs 1 arg but has 2`) — chạy `go vet` trong CI. | `[chạy]` |
| 7 | §2.1 `fmt.Formatter` "bất biến ở mức type system" | Tuyên bố | **Quá mạnh — sai với đường JSON.** Đã chạy: `Masked` cài `Format` ⇒ `%v %s %d %+v %q` đều ra `****6789`, và `slog.TextHandler` cũng ra `acc=****6789`. **Nhưng** `json.Marshal` trả `"0123456789"` (**lộ đủ**) và `slog.JSONHandler` cũng `"acc":"0123456789"` (kể cả khi nằm trong struct lồng). Muốn mask ở mọi đường ra phải cài thêm **`json.Marshaler`/`encoding.TextMarshaler`** và **`slog.LogValuer`**. (Zap dùng reflection/`fmt.Stringer` riêng — chưa chạy.) | `[chạy]` |
| 8 | §2.1 `Format` + `len(s)` | Mask theo byte | `len(s)` đếm **byte**: với dữ liệu có ký tự đa byte, "4 cuối" có thể cắt giữa rune (Bài 37). Số tài khoản ASCII thì ổn. | `[mô hình]` |
| 9 | §2.2 `%w` | Mô tả | Đã chạy: `%w` ⇒ `errors.Is=true`; `%v` ⇒ `false`; Go 1.20+ cho **nhiều `%w`** (`errors.Is` đúng với cả hai: `io.EOF` và `base`). | `[chạy]` |
| 10 | §2.3 `log.Println(Sprintf)` vs `log.Printf` | "tốn thêm alloc" | Đúng nhưng **đo với writer thật**: `Println(Sprintf)` **362,7 ns, 64 B, 2 alloc**; `Printf` **178,5 ns, 0 B, 0 alloc** (writer ghi vào buffer). **Cẩn thận:** lần đo đầu với `io.Discard` cho `138 ns` so với `6 ns` — chênh lệch ảo vì `log` có đường tắt cho `io.Discard`; luôn đo bằng writer thật. | `[đo]` |
| 11 | §2.3 zap "tránh cost nếu log level tắt" | "lazy field evaluation" | **Tham số vẫn được tính sớm.** Đã chạy với `slog` (cùng nguyên lý): `off.Info("x","status",expensive())` khi level tắt vẫn gọi `expensive()` (**calls=1**). Chi phí tránh được là *định dạng* chuỗi, không phải *tính* tham số. Muốn lười thật: `slog.LogValuer` — khi level tắt `LogValue` được gọi **0 lần**, khi bật **1 lần** (đã chạy); hoặc bọc `if logger.Enabled(ctx, lvl) {…}`. Phía zap (`zap.String(...)` cũng đánh giá tham số trước) — chưa chạy. | `[chạy]` (slog) · `[chưa chạy]` (zap) |
| 12 | §3 `text/template` | Ví dụ | Đã chạy: `{{if}}`, `{{range}}`, `{{.}}`; `template.Must` panic khi parse lỗi: `template: bad:1: unclosed action`. Snippet bài gốc thiếu `import "bytes"` và kiểu `Comment` — cần khai báo khi chạy. | `[chạy]` |
| 13 | §3 `text/template` vs `html/template` | "KHÔNG escape HTML" | **Đã chứng minh:** cùng dữ liệu `<script>alert(1)</script>` — `text/template` in nguyên văn; `html/template` ra `&lt;script&gt;alert(1)&lt;/script&gt;`; `"quote" & co` ⇒ `&#34;quote&#34; &amp; co`. `html/template` còn **escape theo ngữ cảnh**: `href="javascript:alert(1)"` ⇒ `href="#ZgotmplZ"`, đối số JS `x"y` ⇒ `go(&#34;x\&#34;y&#34;)`. | `[chạy]` |
| 14 | §3 (thiếu) | Lỗi lúc chạy | Field không tồn tại ⇒ lỗi `executing "m" at <.Missing>: can't evaluate field Missing in type main.Data`. Map thiếu khóa mặc định in `<no value>`; thêm `Option("missingkey=error")` ⇒ `map has no entry for key "k"`. Cắt khoảng trắng: `{{- … -}}` (đã chạy `"a\nb\nc"`). | `[chạy]` |
| 15 | §4 compile regex mỗi lần | "tốn CPU" | **Đo:** compile mỗi lần **7.447 ns, 8.384 B, 96 alloc**; package-level **111,6 ns, 0 alloc** (~67×); `HasPrefix + len` **2,44 ns** (~46× nhanh hơn regex package-level) — khớp lời khuyên cuối §4. | `[đo]` |
| 16 | §4 Go regexp | Giới hạn | RE2: **thời gian tuyến tính**, `^(a+)+$` trên 40 chữ `a`+`b` trả `false` ngay (<100 ms, đã chạy) — không có "ReDoS kiểu backtracking". Đổi lại **không có** lookbehind (`error parsing regexp: invalid named capture: (?<=a)b`) và backreference (`invalid escape sequence: \1`). | `[chạy]` |
| 17 | §4 `\d`, `\w` | Mô tả | Đã chạy: `\d` **chỉ ASCII** (`"١٢٣"` không khớp), `\w` cũng ASCII (`"hồ"` ⇒ false); dùng `\pL`/`\p{Nd}` cho Unicode (`\pL` khớp `"hồ"`). | `[chạy]` |
| 18 | §4.1 named group | Dùng map thủ công | Có sẵn **`re.SubexpIndex("year")`** (Go 1.15): `m[re.SubexpIndex("year")]` ⇒ `2026`; không cần dựng map. Pattern không có `^…$` thì **khớp một phần** (`\d{4}` khớp `"xx20269yy"`). | `[chạy]` |
| 19 | §4.2 `FindAllStringSubmatch` | Parse key=value | Đã chạy: `level=info doc_id=DOC-001 status=approved`. Với log key=value hiện đại ưu tiên `log/slog` + handler thay vì regex. | `[chạy]` |
| 20 | §4 `MustCompile` | Package-level | Pattern sai ⇒ panic ngay lúc khởi động: `regexp: Compile(\`(\`): error parsing regexp: missing closing ): \`(\``. Tốt cho pattern hằng; với pattern từ cấu hình dùng `Compile` và xử lý lỗi. | `[chạy]` |
| 21 | Mới (1.23–1.26) | Liên quan | `log/slog` (1.21) là cách logging chuẩn trong stdlib; Go 1.26 thêm `slog.NewMultiHandler` `[nguồn]`/`[chưa chạy]`. `strings.SplitSeq/Lines/FieldsSeq` (1.24): xem Bài 37 hàng 20. | `[nguồn]` |

## 2. Mẫu dùng ngay

```go
// 1) Mask PII ở MỌI đường ra
type Masked string
func (a Masked) mask() string { s := string(a); if len(s) > 4 { return "****" + s[len(s)-4:] }; return s }
func (a Masked) String() string                { return a.mask() }
func (a Masked) Format(f fmt.State, _ rune)     { fmt.Fprint(f, a.mask()) }
func (a Masked) MarshalText() ([]byte, error)   { return []byte(a.mask()), nil } // json, map key
func (a Masked) LogValue() slog.Value           { return slog.StringValue(a.mask()) }

// 2) Template HTML an toàn, nạp 1 lần lúc khởi động
var notify = template.Must(template.New("notify").Parse(`<p>Hồ sơ {{.ID}}: {{.Status}}</p>`))   // html/template

// 3) Regex compile 1 lần; kiểm tra đơn giản dùng strings
var docCode = regexp.MustCompile(`^DOC-(?P<year>\d{4})-(?P<seq>\d{3,6})$`)
func parse(s string) (year, seq string, ok bool) {
    m := docCode.FindStringSubmatch(s)
    if m == nil { return }
    return m[docCode.SubexpIndex("year")], m[docCode.SubexpIndex("seq")], true
}
```
`[mô hình]` (ghép từ các phần đã chạy riêng: `Format`, `MarshalText` trên khóa/giá trị, `LogValuer`, `html/template`, `SubexpIndex`). Chưa chạy bản `Masked` đầy đủ cho cả JSON + slog — hãy thêm test.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| Tin `Formatter` che được PII khi log JSON | số tài khoản lộ nguyên | thêm `MarshalText`/`LogValue`; test từng đường ra |
| Dùng `text/template` cho HTML | XSS | luôn `html/template` |
| `regexp.MustCompile` trong hàm | 7,4 µs/lần, 96 alloc | package-level |
| `\d` với chữ số Unicode | không khớp | `\p{Nd}` |
| Field `status` viết thường trong struct in log | thấy số | export hoặc `String()` cả struct |
| Tính tham số log đắt khi level tắt | CPU lãng phí | `LogValuer`/`Enabled` |
| `ReplaceAll` `<` trước `&` | `&amp;lt;` | `Replacer`/`html.EscapeString` |
| Benchmark `log` với `io.Discard` | số liệu ảo | dùng writer thật |
| Dùng lookbehind/backref | lỗi biên dịch regex | tách bước xử lý bằng code |

## 4. Lab & đáp án gợi ý
1. Tạo `Masked` đầy đủ 4 đường: `%v`, `json`, `slog` Text và JSON; viết test chứng minh không đường nào lộ số đầy đủ.
2. Template email `html/template` với input chứa `<script>` và `javascript:`; kiểm tra output.
3. Regex parse số điện thoại VN (`+84`/`0`, có/không dấu cách) về dạng chuẩn; thêm test ReDoS (chuỗi dài) để thấy thời gian tuyến tính.
4. Benchmark ba cách xác thực mã hồ sơ: compile mỗi lần / package-level / `strings`; ghi lại tỷ lệ (kỳ vọng: ≈ 3000× giữa cách đầu và cuối).
5. Chạy `go vet` trên mã có verb sai.
**Gợi ý 1:** `slog.Any("acc", m)` gọi `LogValue()`; `json.Marshal` gọi `MarshalText`.

## 5. Tự kiểm tra
- [ ] `EqualFold("İ","i")` và `ToLower("İ")=="i"` cho kết quả gì?
- [ ] Vì sao `Formatter` một mình không đủ để che PII?
- [ ] `html/template` làm gì với `href="javascript:…"`?
- [ ] Khi level log tắt, tham số `expensive()` có được tính không?
- [ ] Vì sao RE2 không có lookbehind nhưng an toàn trước ReDoS?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7):** `strings` (Split/Fields/Cut/CutPrefix/FieldsFunc/EqualFold/ToLower İ), Replacer vs chuỗi ReplaceAll (50 µs vs 33 µs), `fmt` (các verb, field unexported, verb sai, `go vet`), `Formatter` + json + slog JSON/Text (lộ ở JSON), `%w` (đơn/nhiều), `log` Println(Sprintf) vs Printf (362 vs 178 ns), slog eager args + `LogValuer`, text/html template (XSS, ngữ cảnh, lỗi, missingkey, trim), regexp (compile mỗi lần 7,4 µs vs 112 ns vs 2,4 ns, RE2 tuyến tính, không lookbehind/backref, `\d` ASCII, `SubexpIndex`, `MustCompile` panic).
> **Chưa chạy:** zap, `x/text/cases`, Go ≥1.25.


> **Mục tiêu:** Nhóm 4 xử lý "text processing" — 4 mảnh cần trong hầu như mọi service PDMS: tra cứu/xử lý chuỗi (`strings`), format output (`fmt`), sinh nội dung động (`text/template` — email thông báo, PDF template) và validate pattern (`regexp`). Note: **Sorting/Sorting-by-Functions đã cover đầy đủ ở [[Bai-32-Data-Structures-Algorithms|Bài 32 mục 9-10]]** — không lặp lại ở đây.
>
> **Level:** Foundation → Intermediate (đọc sau Bài 37 — cần nền string/rune)

---

## 1. `strings` Package — Tour nhanh + trap hiệu năng

```go
strings.Contains("Hồ sơ vay vốn", "vay")     // true
strings.HasPrefix("DOC-2026-001", "DOC-")     // true
strings.Split("a,b,,c", ",")                  // ["a","b","","c"] — GIỮ empty string!
strings.Fields("  a   b  c ")                 // ["a","b","c"] — tự loại whitespace thừa
strings.TrimSpace("  hồ sơ  ")                // "hồ sơ"
strings.ToLower("DOC-001") == "doc-001"       // so sánh case-insensitive kiểu thủ công
strings.EqualFold("DOC-001", "doc-001")       // true — ĐÚNG hơn ToLower==ToLower (xử lý Unicode case folding đúng chuẩn, vd tiếng Thổ Nhĩ Kỳ "İ"/"i")
```

### 1.1 Advanced #1 — `strings.Cut` (Go 1.18+) thay cho `SplitN` khi chỉ cần 2 phần

```go
// Trước 1.18 — cồng kềnh cho trường hợp phổ biến "tách 1 lần"
parts := strings.SplitN("user:pass", ":", 2)
if len(parts) == 2 {
    user, pass := parts[0], parts[1]
}

// Go 1.18+ — rõ ràng, không cần check len
user, pass, found := strings.Cut("user:pass", ":")
if !found {
    // không có dấu ":" trong chuỗi
}
```

### 1.2 Advanced #2 — `strings.Replacer` khi thay THẬT NHIỀU cặp string cùng lúc

```go
// ❌ N lần Replace = N lần duyệt toàn bộ chuỗi
s = strings.ReplaceAll(s, "&", "&amp;")
s = strings.ReplaceAll(s, "<", "&lt;")
s = strings.ReplaceAll(s, ">", "&gt;")

// ✅ 1 lần duyệt cho TẤT CẢ cặp — dựng 1 lần, dùng lại nhiều lần
var htmlEscaper = strings.NewReplacer(
    "&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;",
)
escaped := htmlEscaper.Replace(rawInput) // dùng trong PDMS khi build nội dung email/notification
```

### 1.3 Advanced #3 — `FieldsFunc` cho custom delimiter logic

```go
// Tách theo NHIỀU loại delimiter khác nhau (vd parse mã hồ sơ cũ hệ legacy
// dùng lẫn lộn dấu / và - và khoảng trắng)
parts := strings.FieldsFunc("DOC-2026/08 VAY", func(r rune) bool {
    return r == '-' || r == '/' || r == ' '
})
// ["DOC", "2026", "08", "VAY"]
```

---

## 2. `fmt` — Verbs, Custom Formatting & Trap Hiệu Năng

```go
type Document struct {
    ID     string
    Status DocumentStatus
}
d := Document{ID: "D1", Status: StatusApproved}

fmt.Printf("%v\n",  d) // {D1 approved} — dùng Stringer nếu field có implement
fmt.Printf("%+v\n", d) // {ID:D1 Status:approved} — kèm tên field, RẤT hữu ích khi debug/log
fmt.Printf("%#v\n", d) // main.Document{ID:"D1", Status:2} — Go-syntax representation, dùng khi cần copy-paste literal
fmt.Printf("%T\n",  d) // main.Document — type, hữu ích khi debug interface{} chứa gì
```

```
┌────────────────────────────────────────────────────────────┐
│  %v    →  giá trị mặc định (gọi String() nếu có Stringer)   │
│  %+v   →  thêm tên field — DÙNG CHO LOG, dễ đọc nhất         │
│  %#v   →  Go syntax literal — DÙNG CHO DEBUG cần tái tạo code│
│  %T    →  type — DÙNG KHI debug any/interface{} không rõ type│
└────────────────────────────────────────────────────────────┘
```

### 2.1 Advanced #1 — Custom `Format` interface (mạnh hơn `Stringer`, kiểm soát từng verb)

```go
// Stringer chỉ can thiệp %v/%s. Muốn custom CẢ %x, %+v khác nhau
// phải implement fmt.Formatter — hiếm dùng nhưng quan trọng khi
// cần che dữ liệu nhạy cảm (PII) một cách nhất quán ở MỌI verb
type MaskedAccountNumber string

func (a MaskedAccountNumber) Format(f fmt.State, verb rune) {
    s := string(a)
    if len(s) > 4 {
        s = "****" + s[len(s)-4:] // chỉ hiện 4 số cuối, mọi verb đều bị mask
    }
    fmt.Fprint(f, s)
}
// fmt.Printf("%v", MaskedAccountNumber("0123456789")) → "****6789"
// fmt.Printf("%s", MaskedAccountNumber("0123456789")) → "****6789" — KHÔNG THỂ lộ full số
```

⚠ **Vì sao quan trọng với PDMS/banking:** nếu chỉ dựa vào developer "nhớ" luôn mask số tài khoản trước khi log, sớm muộn sẽ có chỗ quên → lộ PII vào log. Implement `Format()` một lần trên type khiến việc mask trở thành **bất biến ở mức type system** — bất kỳ đâu log struct chứa field này đều tự động mask.

### 2.2 Advanced #2 — `%w` wrap error (nối tiếp Bài 4, cần nhắc vì hay dùng chung với Sprintf)

```go
if err != nil {
    return fmt.Errorf("fetch document %s: %w", id, err) // %w giữ chain lỗi gốc
}
// Cho phép errors.Is / errors.Unwrap truy ngược lỗi gốc — %v/%s chỉ nối string,
// mất khả năng unwrap
```

### 2.3 Advanced #3 — Trap hiệu năng: `Sprintf` trong hot path

```go
// ❌ Sprintf allocate string trung gian rồi Println LẠI allocate/copy
log.Println(fmt.Sprintf("processing doc %s status %s", id, status))

// ✅ Println/Printf nhận args trực tiếp — build string 1 lần, đúng chỗ cần
log.Printf("processing doc %s status %s", id, status)

// ✅✅ Structured logging (Zap, đã dùng ở Bài 19) — KHÔNG format string ở tất cả,
// tránh cost format hoàn toàn nếu log level bị tắt (lazy field evaluation)
logger.Info("processing document", zap.String("id", id), zap.String("status", status.String()))
```

---

## 3. `text/template` — Sinh Nội Dung Động (Email, Thông Báo)

```go
import "text/template"

const notifyTmpl = `Kính gửi {{.RecipientName}},

Hồ sơ {{.DocumentID}} đã chuyển trạng thái: {{.Status}}.
{{if .IsUrgent}}⚠ Đây là hồ sơ ƯU TIÊN, cần xử lý trong {{.SLAHours}}h.{{end}}

{{range .Comments}}- {{.Author}}: {{.Text}}
{{end}}
Trân trọng,
Hệ thống PDMS
`

type NotifyData struct {
    RecipientName string
    DocumentID    string
    Status        string
    IsUrgent      bool
    SLAHours      int
    Comments      []Comment
}

tmpl := template.Must(template.New("notify").Parse(notifyTmpl))
var buf bytes.Buffer
err := tmpl.Execute(&buf, NotifyData{
    RecipientName: "Anh Bách", DocumentID: "DOC-2026-001",
    Status: "pending_review", IsUrgent: true, SLAHours: 24,
})
```

```
┌────────────────────────────────────────────────────────────┐
│  {{.Field}}       → truy cập field/method                    │
│  {{if .X}}...{{end}}       → điều kiện                        │
│  {{range .Items}}...{{end}} → lặp (bên trong {{.}} = item hiện tại)│
│  {{with .X}}...{{end}}      → đổi context nếu .X không rỗng   │
│  template.Must(...)         → panic ngay nếu parse lỗi (dùng  │
│                                 cho template load lúc khởi động,│
│                                 lỗi cấu hình PHẢI fail sớm)     │
└────────────────────────────────────────────────────────────┘
```

⚠ **CỰC KỲ quan trọng cho PDMS — `text/template` KHÔNG escape HTML:** nếu nội dung template được render ra và hiển thị trong browser (email HTML, trang xem trước hồ sơ), PHẢI dùng `html/template` (cùng API, khác package import) — nó tự động escape `<script>` trong dữ liệu người dùng nhập (comment, tên hồ sơ) để chống XSS. Dùng nhầm `text/template` cho output HTML là lỗ hổng bảo mật thực sự, không phải lý thuyết.

```go
// ❌ Nếu Comment.Text chứa "<script>alert(1)</script>" và render ra email HTML
import "text/template" // SAI cho HTML output

// ✅ Cùng cú pháp, tự động escape
import "html/template" // ĐÚNG — html/template.Must, .Parse, .Execute giống hệt API
```

---

## 4. `regexp` — Compile Once, Trap Hiệu Năng Kinh Điển

```go
// ❌ TRAP CỰC KỲ PHỔ BIẾN — compile regex MỖI LẦN gọi function
func isValidDocCode(s string) bool {
    re := regexp.MustCompile(`^DOC-\d{4}-\d{3,6}$`) // compile lại MỖI lần gọi!
    return re.MatchString(s)
}

// ✅ Compile MỘT LẦN ở package level (init time), tái sử dụng
var docCodeRegex = regexp.MustCompile(`^DOC-\d{4}-\d{3,6}$`)

func isValidDocCode(s string) bool {
    return docCodeRegex.MatchString(s)
}
```

```
┌────────────────────────────────────────────────────────────┐
│  regexp.Compile() KHÔNG rẻ — nó parse pattern thành finite   │
│  automaton (NFA), tốn CPU đáng kể. Gọi trong hot path (mỗi   │
│  request HTTP validate input) mà compile lại mỗi lần có thể   │
│  chiếm phần lớn latency của handler — dùng biến package-level │
│  hoặc sync.Once nếu cần compile lazy (pattern build từ config) │
└────────────────────────────────────────────────────────────┘
```

### 4.1 Advanced #1 — Named capture group cho parse có cấu trúc

```go
var docCodeParts = regexp.MustCompile(`^DOC-(?P<year>\d{4})-(?P<seq>\d{3,6})$`)

func parseDocCode(s string) (year, seq string, ok bool) {
    m := docCodeParts.FindStringSubmatch(s)
    if m == nil {
        return "", "", false
    }
    names := docCodeParts.SubexpNames()
    result := make(map[string]string)
    for i, name := range names {
        if i != 0 && name != "" {
            result[name] = m[i]
        }
    }
    return result["year"], result["seq"], true
}
```

### 4.2 Advanced #2 — `FindAllStringSubmatch` cho parse log/text nhiều dòng

```go
var kvPattern = regexp.MustCompile(`(\w+)=("[^"]*"|\S+)`)

// Parse structured log line kiểu: level=info doc_id="DOC-001" status=approved
matches := kvPattern.FindAllStringSubmatch(`level=info doc_id="DOC-001" status=approved`, -1)
for _, m := range matches {
    key, val := m[1], strings.Trim(m[2], `"`)
    fmt.Println(key, "=", val)
}
```

⚠ **Khi nào KHÔNG nên dùng regex:** validate format đơn giản (chỉ check prefix/suffix/length) nên dùng `strings.HasPrefix`/`len()` trực tiếp — nhanh hơn regex đáng kể và dễ đọc hơn. Regex hợp lý khi pattern thực sự phức tạp (nhiều nhóm, alternation, lookup theo vị trí) — đừng regex hoá mọi thứ chỉ vì quen tay từ ngôn ngữ khác.

---

## 5. Tổng kết Bài 38

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ strings.Cut thay SplitN khi chỉ cần tách 1 lần;        │
│     strings.Replacer cho nhiều cặp thay thế cùng lúc,      │
│     nhanh hơn N lần ReplaceAll liên tiếp                   │
│  ✅ %+v cho log dễ đọc, %#v cho debug tái tạo literal,      │
│     %T khi debug type của interface{}/any                  │
│  ✅ Implement fmt.Formatter để BẮT BUỘC mask dữ liệu nhạy   │
│     cảm (PII) ở mọi verb — an toàn hơn "nhớ" mask thủ công  │
│  ✅ text/template KHÔNG escape HTML — dùng html/template     │
│     cho bất kỳ output nào render ra browser/email HTML       │
│  ✅ regexp.MustCompile phải ở package level, KHÔNG compile   │
│     lại trong function gọi thường xuyên (hot path)            │
│  ✅ Không phải validate nào cũng cần regex — strings.HasPrefix│
│     đơn giản hơn và nhanh hơn cho pattern không phức tạp      │
└─────────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** Bài 39 — JSON, XML, Time & Epoch (Nhóm 4 phần 2)

---

**Bài tập:**
1. Viết `MaskedField` generic dùng cho cả số tài khoản, số CCCD, email — implement `fmt.Formatter` chung, tham số hoá số ký tự giữ lại
2. Viết template email HTML đầy đủ (dùng `html/template`) cho thông báo phê duyệt hồ sơ, test với input chứa `<script>` để verify escape hoạt động
3. Viết regex + named group parse số điện thoại Việt Nam ở nhiều format khác nhau (+84, 0, có/không dấu cách) về 1 dạng chuẩn hoá
4. Benchmark `regexp.MustCompile` gọi trong loop vs compile 1 lần package-level, đo chênh lệch với `go test -bench`

---
*Tags: #go #strings #fmt #templates #regexp #zero-to-hero #foundation*
