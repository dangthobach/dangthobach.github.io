---
type: course
domain: languages/go
status: active
created: 2026-08-17
updated: 2026-08-17
tags: []
---

# Bài 39: JSON, XML, Time & Epoch — Nhóm 4 Phần 2

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5**. `[chạy]`/`[đo]` = Go **1.24.7**, stdlib (`encoding/json`, `encoding/xml`, `time`), 2 vCPU, múi giờ máy chạy `Asia/Saigon`. Thay đổi của Go 1.27 (`encoding/json` chạy trên v2) chỉ có `[nguồn]` (go.dev/doc/go1.27), **chưa chạy**. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn serialize/parse JSON–XML đúng contract, đọc file lớn **không OOM và không treo**, và xử lý thời gian không sai múi giờ. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-37-Strings-Runes-Enum-Iterators|Bài 37]], [[Go-Zero-To-Hero/Bai-38-Strings-Fmt-Templates-Regex|Bài 38]].

```mermaid
flowchart LR
  A[bytes] -->|Unmarshal / Decoder| B[struct]
  B -->|Marshal / Encoder| A
  B --> C{field đặc biệt}
  C -->|tiền| D[int64 cent, không float]
  C -->|thời gian| E[time.Time lưu UTC, so bằng Equal]
  C -->|payload động| F[json.RawMessage]
```
**Mẹo nhớ:** *Tiền = số nguyên. Thời gian = lưu UTC, so `Equal`. File lớn = `Decoder`, nhưng **dừng khi gặp lỗi cú pháp**.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1.1 tag cơ bản | `-`, `omitempty`, embedded | Đã chạy: `InternalRef json:"-"` biến mất; embedded `Address` "trồi" lên (`"city":"HN"`); `Amount *float64` trỏ tới `0` **vẫn xuất** `"amount":0`, còn `float64 omitempty` bằng 0 bị bỏ; struct con `Metadata{}` với `omitempty` **vẫn xuất** `"metadata":{}` (omitempty không bỏ struct). | `[chạy]` |
| 2 | §1.1 (thiếu) | `omitempty` với `time.Time` | **Không có tác dụng**: `time.Time` là struct nên field zero vẫn ra `"at":"0001-01-01T00:00:00Z"`. Từ **Go 1.24** có tag **`omitzero`** (bỏ field khi zero value, dùng được `IsZero()`): `At2 time.Time json:"at2,omitzero"` bị bỏ, `M2 Metadata json:"m2,omitzero"` cũng bị bỏ. Trước 1.24 dùng `*time.Time`. | `[chạy]` |
| 3 | §1.1 (thiếu) | Khớp tên field | Unmarshal **không phân biệt hoa thường**: `{"ID":"A","NAME":"B"}` vào tag `id`/`name` vẫn khớp. Trường lạ bị bỏ qua; muốn từ chối dùng `dec.DisallowUnknownFields()` ⇒ `json: unknown field "extra"`. | `[chạy]` |
| 4 | §1 (thiếu) | Số lớn vào `any` | `any` luôn dùng `float64`: `9007199254740993` thành `9.007199254740992e+15` (**mất 1 đơn vị**). `UseNumber()` giữ `9007199254740993`; vào field `int64` thì đúng. Số thực vào `int` ⇒ `cannot unmarshal number 1.5 into Go struct field .N of type int`. Với ID số lớn từ JS: dùng string hoặc `int64`, đừng dùng `map[string]any`. | `[chạy]` |
| 5 | §1 (thiếu) | HTML escape | `json.Marshal("<a&b>")` ra `"\u003ca\u0026b\u003e"`. Tắt bằng `enc.SetEscapeHTML(false)` ⇒ `"<a&b>"`. | `[chạy]` |
| 6 | §1.2 `RawMessage` | Parse hai lần | Đã chạy đúng: `Payload` giữ nguyên bytes `{"id":"x","n":1}`. | `[chạy]` |
| 7 | §1.3 streaming | "tránh OOM" | **Đo** file 31,3 MB / 300.000 object (hai tiến trình riêng, `VmHWM` đỉnh RSS): `ReadFile+Unmarshal` **148 MB**, 575 ms; `Decoder` stream **7,7 MB**, 448 ms (chỉ cộng dồn một trường, không giữ object). Đúng ý bài: ~19× ít bộ nhớ ở đỉnh. | `[đo]` |
| 8 | §1.3 `log.Printf("skip malformed…"); continue` | Bỏ qua bản ghi lỗi | **Sai khi lỗi là cú pháp: vòng lặp vô hạn.** Input `[{"id":"a"},{"id": oops},{"id":"c"}]`: sau lỗi `invalid character 'o' looking for beginning of value`, `Decode` **tiếp tục trả lỗi đó mãi**; vòng `for dec.More()` + `continue` chạy ≥100.000 lần (đã cắt). Còn **lỗi kiểu** (`{"id": 5}` vào `string`, `UnmarshalTypeError`) thì `continue` hợp lệ — decoder đã đọc hết giá trị và đi tiếp (`doc c` vẫn được). Cách đúng: `errors.As(err, &typeErr)` ⇒ `continue`; lỗi khác ⇒ `return`/`break`. | `[chạy]` |
| 9 | §1.3 `dec.Token()` | Bỏ qua lỗi | Nên kiểm tra token đầu là `json.Delim('[')`; file rỗng/không phải mảng sẽ cho kết quả khó hiểu. | `[mô hình]` |
| 10 | §1.4 `Money.MarshalJSON` | `float64(cent)/100` | Đã chạy cho số thường: `{"amount":"123.45","currency":"USD"}`. **Nhưng chính bài vừa dạy "đừng dùng float" lại dùng float**: với `9007199254740993` cent bản float cho `90071992547409.92`, bản số nguyên `90071992547409.93`. Dùng `fmt.Sprintf("%d.%02d", c/100, c%100)` (xử lý dấu âm riêng, đã chạy). | `[chạy]` |
| 11 | §1.4 (thiếu) | Chiều ngược | `Money` chỉ có `MarshalJSON`: Unmarshal chính output đó ⇒ `{0 USD}` (**mất số tiền, không báo lỗi**) vì không có field khớp `amount`. Phải cài `UnmarshalJSON` (đây chính là Bài tập 1). | `[chạy]` |
| 12 | §1.4 "0.1 + 0.2 != 0.3" | IEEE 754 | Đúng ở **runtime**: `a,b := 0.1,0.2; a+b = 0.30000000000000004`, `a+b==0.3` false; cộng 10 lần `0.1` = `0.9999999999999999`. **Nhưng** biểu thức hằng `0.1+0.2 == 0.3` ra **true** trong Go (hằng không kiểu tính số học chính xác tuỳ ý) — đừng dùng nó làm ví dụ trong test. | `[chạy]` |
| 13 | §1 `time.Duration` | (thiếu) | JSON hoá thành **số nano giây**: `90 * time.Second` ⇒ `{"W":90000000000}`. API công khai nên dùng string (`"1m30s"`) hoặc số giây tường minh. | `[chạy]` |
| 14 | §2 XML | tag `>` / `attr` / `innerxml` | Đã chạy: `GrpHdr>MsgId` ⇒ `M-1`; `Amt,attr` ⇒ `12.5`; `innerxml` ⇒ `<GrpHdr><MsgId>M-1</MsgId></GrpHdr><Other>z</Other>`; namespace ISO 20022 lọt vào `XMLName.Space`. `xml:"Document"` khớp dù có namespace. Root sai ⇒ `expected element type <Document> but have <Wrong>`. `MarshalIndent` ra `<Document Amt="1.5">…`. **`Amount float64` cho tiền vẫn là float** — với ISO 20022 nên đọc string rồi parse số nguyên/decimal. | `[chạy]` |
| 15 | §2 (thiếu) | XXE | Go **không** nạp entity ngoài: `<!ENTITY x SYSTEM "file:///etc/passwd">` ⇒ lỗi `invalid character entity &x;`, `MsgID` rỗng. Không có "đọc file local" qua `encoding/xml`. | `[chạy]` |
| 16 | §3.1 layout | "gõ nhầm 2016… không lỗi" | **Đúng, và kết quả rất đáng sợ**: `t.Format("2016-01-02")` với `2026-08-17` ra **`17086-08-17`** (không panic, không lỗi). `Parse("2006-01-02","2026-02-30")` ⇒ `day out of range`; sai layout ⇒ `cannot parse "17/08/2026" as "2006"`. `DateOnly`/`TimeOnly` chạy: `2026-08-17`, `09:30:00`. | `[chạy]` |
| 17 | §3.1 (thiếu) | `Parse` không có múi giờ | `Parse("…","2026-08-17 09:30")` coi là **UTC** (`…09:30:00Z`); `ParseInLocation(…, loc)` ra `09:30+07:00`, **lệch 7 giờ**. Giờ nhập từ người dùng VN không kèm offset ⇒ dùng `ParseInLocation`. | `[chạy]` |
| 18 | §3.2 `time.Now().Add(24h)` "theo timezone NÀO?" | Mơ hồ múi giờ | **Mệnh đề này sai.** `Add(24h)` cộng **khoảng thời gian tuyệt đối**: kết quả là cùng một thời điểm dù máy đặt múi giờ nào (`now.Add(24h).Equal(now.In(loc).Add(24h))` = true). Múi giờ chỉ ảnh hưởng **cách hiển thị** và **logic theo lịch** (ngày/tháng). Ví dụ: 2026-08-17 20:00 UTC là **ngày 18** ở VN; `Truncate(24h)` luôn cắt theo UTC (ra `2026-08-17T07:00+07:00`, không phải nửa đêm VN). Qua DST New York 7/3/2026 12:00: `Add(24h)` ⇒ `13:00-04:00`, `AddDate(0,0,1)` ⇒ `12:00-04:00`. SLA "24 giờ" ⇒ `Add(24h)`; "ngày làm việc kế tiếp" ⇒ logic theo lịch trong `loc`. | `[chạy]` |
| 19 | §3.2 `LoadLocation` | (thiếu) | Cần tzdata: tìm `ZONEINFO`, thư mục hệ thống rồi `$GOROOT/lib/time/zoneinfo.zip` (doc trong `time/zoneinfo.go`). Container tối giản có thể thiếu ⇒ nhúng `import _ "time/tzdata"` (~**450 KB**, ghi trong source; `zoneinfo.zip` đo `406.409` byte). Tên sai ⇒ `unknown time zone Asia/Nowhere`. `time.FixedZone("ICT", 7*3600)` không cần tzdata (VN không có DST). | `[chạy]` / `[nguồn]` |
| 20 | §3.3 `==` vs `Equal` | Mô tả | Đã chạy: cùng thời điểm sau `Format`/`Parse` ⇒ `==` **false**, `Equal` **true**; `t == t.UTC()` false, `Equal` true. Chuỗi `t.String()` của `time.Now()` chứa `m=+…` (monotonic); `Round(0)` xóa nó. Cơ chế chính xác: `time.Time` có `wall`, `ext` và con trỏ `loc`. `Compare` (Go 1.20) cho `-1/0/1`. **Không** dùng `time.Time` làm khóa map; dùng `t.UTC().Round(0)` hoặc `UnixNano`. | `[chạy]` |
| 21 | §3 (thiếu) | JSON round-trip | `time.Time` ⇒ chuỗi RFC3339 giữ offset: `"2026-08-17T09:30:00+07:00"`, parse lại `Equal` true, nhưng `==` false. Zero time ⇒ `"0001-01-01T00:00:00Z"`, `IsZero()=true`, `Unix()=-62135596800` (dễ lọt vào DB). | `[chạy]` |
| 22 | §4 epoch | Đơn vị giây/mili giây | Đã chạy: `1755400000` giây = `2025-08-17T03:06:40Z`; đọc nhầm là mili giây ⇒ năm **1970**; nhét mili giây vào `time.Unix` ⇒ năm **57596**. `UnixNano` của 2262-04-11 là `9223286400000000000`, của 2263-01-01 **tràn** thành `-9200561673709551616`. | `[chạy]` |
| 23 | Go 1.24 | `omitzero` | Xem hàng 2. Đây là chỗ nên dùng cho `time.Time` và struct lồng. | `[chạy]` |
| 24 | Go 1.27 | `encoding/json` | Theo go.dev: `encoding/json` nay **chạy trên v2**, hành vi "được giữ nguyên" nhưng **nội dung thông báo lỗi có thể khác**; unmarshal "nhanh hơn đáng kể"; opt-out `GOEXPERIMENT=nojsonv2` (sẽ bị gỡ). Có thêm gói mới `encoding/json/v2` và `encoding/json/jsontext`. **Hệ quả:** đừng assert chuỗi lỗi JSON trong test (bảng hàng 3, 4, 8 ghi thông báo của 1.24.7 — có thể khác ở 1.27). Chưa chạy trên 1.27. | `[nguồn]` · `[chưa chạy]` |
| 25 | Go 1.27 | `time` | `GODEBUG asynctimerchan` bị **gỡ hẳn**: kênh timer luôn đồng bộ (unbuffered); đặt giá trị cũ trong `go.mod` sẽ báo lỗi (liên quan Bài 41). | `[nguồn]` |

## 2. Mẫu dùng ngay

```go
// 1) Đọc mảng JSON lớn, chịu lỗi kiểu nhưng DỪNG khi lỗi cú pháp
func each(r io.Reader, fn func(Doc)) error {
    dec := json.NewDecoder(r)
    if t, err := dec.Token(); err != nil || t != json.Delim('[') {
        return fmt.Errorf("expect JSON array: %v %w", t, err)
    }
    for dec.More() {
        var d Doc
        if err := dec.Decode(&d); err != nil {
            var te *json.UnmarshalTypeError
            if errors.As(err, &te) { log.Printf("skip: %v", err); continue }
            return err // lỗi cú pháp/EOF: KHÔNG continue
        }
        fn(d)
    }
    return nil
}

// 2) Tiền bằng số nguyên
func (m Money) String() string { // chưa xử lý số âm: thêm dấu trước khi chia
    return fmt.Sprintf("%d.%02d %s", m.Cent/100, m.Cent%100, m.Currency)
}

// 3) Thời gian: nhận giờ VN không offset, lưu UTC
loc := time.FixedZone("ICT", 7*3600)
t, err := time.ParseInLocation("2006-01-02 15:04", in, loc)
stored := t.UTC()

// 4) Omit time zero (Go 1.24+)
type Out struct { At time.Time `json:"at,omitzero"` }
```
`[mô hình]` (ghép từ các phần đã chạy riêng; mẫu 1 chưa chạy nguyên khối — hãy viết test với input lỗi cú pháp).

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `Decode` lỗi cú pháp rồi `continue` | treo 100% CPU | `return` khi không phải `UnmarshalTypeError` |
| `omitempty` với `time.Time` | vẫn thấy `0001-01-01…` | `omitzero` (1.24) hoặc `*time.Time` |
| `map[string]any` chứa ID lớn | sai 1 đơn vị | `UseNumber` / struct |
| Marshal-only `Money` | Unmarshal ra 0 lặng lẽ | cài cả `UnmarshalJSON` |
| `Parse` giờ VN không có offset | lệch 7h | `ParseInLocation` |
| Tin `time.Now().Add(24h)` mơ hồ múi giờ | sửa nhầm chỗ | lỗi thường nằm ở logic *ngày theo lịch*, `Format`, `Truncate` |
| `t1 == t2` | false dù cùng thời điểm | `Equal` / `Compare` |
| Epoch giây ↔ mili giây | năm 1970 / 57596 | ghi rõ đơn vị trong contract |
| Container thiếu tzdata | `unknown time zone` | `import _ "time/tzdata"` |
| Assert chuỗi lỗi JSON | test vỡ khi lên Go 1.27 | so `errors.As` theo kiểu |

## 4. Lab & đáp án gợi ý
1. Sinh file 300k object, viết hai chương trình `all`/`stream`, đọc `VmHWM` từ `/proc/self/status` (Linux) — kỳ vọng ~148 MB vs ~8 MB.
2. Tạo input có lỗi cú pháp ở giữa mảng; chứng minh vòng lặp cũ treo (dùng `timeout 5`), rồi sửa theo mẫu 1.
3. `Money` đầy đủ `MarshalJSON`/`UnmarshalJSON` + test với `9007199254740993` cent và số âm.
4. Hàm `IsWithinSLA(created, hours)` dùng `Add(time.Duration(hours)*time.Hour)` và `Before`; chạy test với `TZ=UTC` và `TZ=Asia/Ho_Chi_Minh`.
5. Parse `pain.001` mẫu: lấy `MsgId`, thử thêm `<!ENTITY …>` xem lỗi.
**Gợi ý 2:** `errors.As(err, new(*json.UnmarshalTypeError))` phân biệt lỗi kiểu với lỗi cú pháp.

## 5. Tự kiểm tra
- [ ] Vì sao `continue` sau mọi lỗi `Decode` có thể treo chương trình?
- [ ] `omitempty` và `omitzero` khác nhau thế nào với `time.Time`?
- [ ] `Add(24h)` có phụ thuộc múi giờ máy không? Cái gì thì có?
- [ ] Vì sao `t1 == t2` có thể false dù `Equal` true?
- [ ] Hai điều có thể đổi ở `encoding/json` khi lên Go 1.27?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7):** tag JSON (`-`, `omitempty`, `omitzero`, embedded, con trỏ), khớp tên không phân biệt hoa thường, `DisallowUnknownFields`, `UseNumber`, escape HTML, `RawMessage`, vòng lặp vô hạn khi `Decode` lỗi cú pháp vs `continue` OK với lỗi kiểu, đỉnh RSS 148 MB vs 7,7 MB, `Money` float vs số nguyên và mất dữ liệu khi không có `UnmarshalJSON`, `0.1+0.2` runtime vs hằng, `Duration` JSON, XML (`>`, `attr`, `innerxml`, namespace, XXE, root sai), `time` (layout 2016, `Parse` lỗi, `ParseInLocation`, `Add` vs `AddDate` qua DST, `Truncate`, `==`/`Equal`/`Compare`, monotonic, zero time, epoch, tràn `UnixNano`), `LoadLocation`.
> **`[nguồn]`:** thay đổi `encoding/json` và `asynctimerchan` ở Go 1.27; `ZONEINFO`/tzdata (source cục bộ). **Chưa chạy:** Go ≥1.25, `shopspring/decimal`.


> **Mục tiêu:** Serialization (JSON/XML) và xử lý thời gian là 2 nguồn bug production phổ biến nhất trong hệ thống banking — sai timezone gây lệch SLA, thiếu `omitempty` làm vỡ contract API, streaming JSON sai cách gây OOM khi document lớn. Bài này tập trung vào **cách làm đúng trong production**, không chỉ cú pháp cơ bản.
>
> **Level:** Foundation → Intermediate (đọc sau Bài 38)

---

## 1. JSON — Struct Tags & Streaming

### 1.1 Struct tags đầy đủ

```go
type DocumentDTO struct {
    ID          string     `json:"id"`
    InternalRef string     `json:"-"`                    // KHÔNG BAO GIỜ serialize — dùng cho field nội bộ
    Note        string     `json:"note,omitempty"`        // bỏ qua nếu là zero value ("")
    Metadata    Metadata   `json:"metadata"`
    Amount      *float64   `json:"amount,omitempty"`      // con trỏ — phân biệt "0" với "không có field"
    Tags        []string   `json:"tags,omitempty"`
    Address                                                // embedded struct — field của Address "trồi" lên cấp DocumentDTO
}
```

```
┌────────────────────────────────────────────────────────────┐
│  ⚠ TRAP: `Amount float64 json:"amount,omitempty"`            │
│  → omitempty với float64 VALUE (không phải pointer) bỏ qua   │
│  field khi Amount == 0 — NHƯNG "0" và "không có giá trị"     │
│  là 2 Ý NGHĨA HOÀN TOÀN KHÁC NHAU trong banking (số tiền     │
│  = 0 đồng khác với "chưa nhập số tiền"). Dùng *float64 để    │
│  phân biệt nil (chưa có) với &0.0 (có, bằng 0)                │
└────────────────────────────────────────────────────────────┘
```

### 1.2 Advanced #1 — `json.RawMessage` khi cần "hoãn parse" một phần payload

```go
// Webhook nhận nhiều loại event khác nhau, "payload" có schema khác
// nhau tuỳ "event_type" — KHÔNG thể định nghĩa 1 struct cố định
type WebhookEvent struct {
    EventType string          `json:"event_type"`
    Payload   json.RawMessage `json:"payload"` // giữ nguyên bytes, parse SAU
}

var evt WebhookEvent
json.Unmarshal(data, &evt)

switch evt.EventType {
case "document.approved":
    var p ApprovedPayload
    json.Unmarshal(evt.Payload, &p) // parse LẦN 2, đúng type theo event_type
case "document.rejected":
    var p RejectedPayload
    json.Unmarshal(evt.Payload, &p)
}
```

### 1.3 Advanced #2 — Streaming Decoder cho document lớn (tránh OOM)

```go
// ❌ Load TOÀN BỘ file vào memory trước khi parse — nguy hiểm với
// document metadata export hàng trăm MB (batch export nhiều hồ sơ)
data, _ := os.ReadFile("large-export.json")
var docs []Document
json.Unmarshal(data, &docs) // peak memory = file size + parsed struct size

// ✅ Decoder đọc streaming, xử lý từng object mà không load hết vào RAM
f, _ := os.Open("large-export.json")
defer f.Close()
dec := json.NewDecoder(f)

dec.Token() // đọc '[' mở đầu mảng
for dec.More() {
    var doc Document
    if err := dec.Decode(&doc); err != nil {
        log.Printf("skip malformed record: %v", err)
        continue
    }
    process(doc) // xử lý từng document, giải phóng ngay sau khi dùng
}
```

### 1.4 Advanced #3 — Custom Marshal cho nested time/money type (nối tiếp pattern enum ở Bài 37)

```go
type Money struct {
    CentAmount int64  // lưu bằng cent, TRÁNH float cho tiền tệ (rounding error)
    Currency   string
}

func (m Money) MarshalJSON() ([]byte, error) {
    return json.Marshal(struct {
        Amount   string `json:"amount"`   // trả string để client không mất precision
        Currency string `json:"currency"`
    }{
        Amount:   strconv.FormatFloat(float64(m.CentAmount)/100, 'f', 2, 64),
        Currency: m.Currency,
    })
}
```

⚠ **Vì sao không dùng `float64` cho tiền:** `0.1 + 0.2 != 0.3` trong IEEE 754 — sai số tích luỹ qua hàng triệu giao dịch là lỗi nghiêm trọng trong banking. Luôn lưu tiền bằng số nguyên (cent/xu) hoặc `decimal` library (`shopspring/decimal`), không bao giờ `float64` cho amount thật.

---

## 2. XML — Vẫn Cần Trong Banking (SWIFT/ISO 20022)

JSON thống trị API hiện đại, nhưng tích hợp core banking, SWIFT MT/MX message, ISO 20022 vẫn dùng XML rộng rãi.

```go
type SwiftMessage struct {
    XMLName   xml.Name `xml:"Document"`
    MsgID     string   `xml:"GrpHdr>MsgId"`        // nested path bằng ">"
    Amount    float64  `xml:"Amt,attr"`             // đọc từ ATTRIBUTE, không phải element
    Reference string   `xml:"Ref,omitempty"`
    RawBody   string   `xml:",innerxml"`            // giữ nguyên XML con chưa parse — hữu ích khi chỉ cần vài field, phần còn lại forward nguyên trạng
}

var msg SwiftMessage
xml.Unmarshal(data, &msg)
```

```
┌────────────────────────────────────────────────────────────┐
│  JSON tag       │  XML tag tương đương                       │
├───────────────────┼───────────────────────────────────────────┤
│  json:"field"     │  xml:"field"          → element            │
│  (không có)        │  xml:"field,attr"     → XML attribute       │
│  json:"a.b"(ko có) │  xml:"a>b"            → nested path         │
│  json:"-"          │  xml:"-"              → bỏ qua               │
└───────────────────┴───────────────────────────────────────────┘
```

---

## 3. `time` — Reference Time & Timezone (nguồn bug #1 trong banking)

### 3.1 Reference time — cú pháp Go KHÔNG giống bất kỳ ngôn ngữ nào khác

```go
// Go dùng 1 THỜI ĐIỂM CỤ THỂ làm layout, KHÔNG dùng ký hiệu như yyyy-MM-dd
// Ghi nhớ bằng số thứ tự: 01/02 03:04:05 PM '06 -0700
//                          tháng/ngày giờ:phút:giây  năm  timezone
const referenceLayout = "2006-01-02 15:04:05 -0700"

t, err := time.Parse("2006-01-02", "2026-08-17")
formatted := t.Format("02/01/2006") // "17/08/2026" — format kiểu VN
```

```
┌────────────────────────────────────────────────────────────┐
│  Java: SimpleDateFormat("yyyy-MM-dd")  ← ký hiệu chữ cái      │
│  Go:   "2006-01-02"                     ← THỜI ĐIỂM THẬT       │
│                                                              │
│  Ghi nhớ: 1=tháng(Jan/01), 2=ngày(02), 3=giờ 12h(03),         │
│  4=phút(04), 5=giây(05), 6=năm(06/2006), 7=timezone(-0700)     │
│  Đây LUÔN LÀ THỨ TỰ 1-2-3-4-5-6-7, học thuộc 1 lần dùng mãi   │
└────────────────────────────────────────────────────────────┘
```

⚠ **Trap:** viết sai layout (ví dụ gõ nhầm `2016` thay vì `2006`) KHÔNG gây lỗi compile hay panic — `Format`/`Parse` chỉ trả kết quả sai lặng lẽ hoặc `err` khó hiểu. Luôn dùng constant có sẵn khi có thể:

```go
time.RFC3339       // "2006-01-02T15:04:05Z07:00" — chuẩn cho API JSON
time.RFC3339Nano   // kèm nanosecond — dùng cho audit log cần độ chính xác cao
time.DateOnly      // "2006-01-02" (Go 1.20+)
time.TimeOnly      // "15:04:05" (Go 1.20+)
```

### 3.2 Advanced #1 — Timezone: `time.Now()` không đủ, phải tường minh location

```go
// ❌ time.Now() dùng LOCAL timezone của MÁY CHẠY SERVER — khác nhau
// giữa dev laptop (giờ VN), CI runner (UTC), production pod (tuỳ config)
deadline := time.Now().Add(24 * time.Hour) // "24h nữa" theo timezone NÀO?

// ✅ Luôn tường minh location cho business logic (SLA, deadline)
loc, err := time.LoadLocation("Asia/Ho_Chi_Minh")
now := time.Now().In(loc)
deadline := now.Add(24 * time.Hour)

// ✅✅ Lưu trữ/so sánh internal LUÔN dùng UTC, chỉ convert sang local
// KHI HIỂN THỊ cho người dùng — tránh nhầm lẫn khi service chạy ở
// nhiều region hoặc DB lưu timestamp không rõ timezone
storedAt := time.Now().UTC()
```

### 3.3 Advanced #2 — So sánh `time.Time` — KHÔNG dùng `==`

```go
t1 := time.Now()
t2, _ := time.Parse(time.RFC3339, t1.Format(time.RFC3339))

t1 == t2        // ⚠ có thể FALSE dù cùng thời điểm — time.Time chứa
                // monotonic clock reading + wall clock + location,
                // struct so sánh field-by-field có thể lệch dù cùng instant

t1.Equal(t2)    // ✅ ĐÚNG — so sánh đúng thời điểm, bỏ qua khác biệt location/monotonic
```

```
┌────────────────────────────────────────────────────────────┐
│  time.Time chứa 3 phần: wall clock, monotonic clock reading, │
│  location pointer. Sau khi Marshal/Unmarshal (qua JSON, DB), │
│  monotonic reading bị "strip" — 2 time.Time cùng 1 khoảnh     │
│  khắc có thể có representation nội bộ khác nhau → == sai      │
│  → LUÔN dùng .Equal(), .Before(), .After() — KHÔNG BAO GIỜ ==  │
└────────────────────────────────────────────────────────────┘
```

---

## 4. Epoch — Unix Timestamp

```go
now := time.Now()
now.Unix()       // int64 — giây từ 1970-01-01 UTC
now.UnixMilli()  // Go 1.17+ — mili giây, hay dùng khi tích hợp JS/frontend
now.UnixNano()   // nano giây — CẨN THẬN: int64 overflow sau năm ~2262

// Convert ngược từ epoch
t := time.Unix(1755400000, 0)        // từ giây
t2 := time.UnixMilli(1755400000123)  // từ mili giây
```

⚠ **Trap tích hợp hệ thống cũ:** một số core banking legacy lưu epoch bằng **giây**, hệ thống mới (JS-based) mặc định dùng **mili giây** — nhầm đơn vị khi tích hợp cho ra timestamp sai lệch 1000 lần (năm 1970 hoặc năm 50000+). Luôn document rõ đơn vị epoch trong contract API/message Kafka.

---

## 5. Tổng kết Bài 39

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ *T + omitempty phân biệt "0/rỗng" với "không có field" │
│     — quan trọng cho field tiền tệ, số lượng trong banking │
│  ✅ json.RawMessage hoãn parse phần payload chưa biết schema│
│  ✅ json.Decoder streaming tránh OOM khi parse file/response│
│     lớn — đừng ReadFile toàn bộ rồi Unmarshal một lần        │
│  ✅ Tiền LUÔN lưu bằng số nguyên (cent) hoặc decimal lib,    │
│     KHÔNG BAO GIỜ float64 — tránh rounding error IEEE 754    │
│  ✅ XML vẫn cần cho tích hợp SWIFT/ISO 20022 — struct tag     │
│     dùng ">" cho nested path, ",attr" cho attribute            │
│  ✅ Go time layout dùng THỜI ĐIỂM THẬT (2006-01-02...), không │
│     dùng ký hiệu chữ như Java SimpleDateFormat                 │
│  ✅ Business logic (SLA, deadline) PHẢI tường minh timezone,   │
│     lưu trữ dùng UTC, chỉ convert sang local khi hiển thị       │
│  ✅ So sánh time.Time bằng .Equal(), KHÔNG BAO GIỜ dùng ==       │
│  ✅ Cẩn thận đơn vị epoch (giây vs mili giây) khi tích hợp hệ   │
│     thống khác nhau                                              │
└─────────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** Bài 40 — Random Numbers, Number Parsing, URL Parsing, SHA256, Base64 (Nhóm 4 phần 3, hoàn thành Nhóm 4)

---

**Bài tập:**
1. Viết `Money` type đầy đủ: `MarshalJSON`/`UnmarshalJSON`, `Add`/`Sub` (kiểm tra cùng `Currency` trước khi cộng), test với số tiền có phần thập phân dễ gây rounding error nếu dùng float
2. Viết function `IsWithinSLA(createdAt time.Time, slaHours int) bool` xử lý đúng timezone `Asia/Ho_Chi_Minh`, viết test chạy đúng ở CI (thường chạy UTC) lẫn máy dev (giờ VN)
3. Parse 1 đoạn XML ISO 20022 mẫu (tìm 1 ví dụ `pain.001` trên mạng) lấy ra `MsgId` và `Amount` bằng struct tag
4. Viết streaming JSON parser đọc file NDJSON (mỗi dòng 1 JSON object) xử lý từng dòng, so sánh peak memory với cách load toàn bộ rồi Unmarshal (dùng `runtime.MemStats`)

---
*Tags: #go #json #xml #time #epoch #zero-to-hero #foundation*


> [!warning] Đính chính hàng 1 (bảng depth-pass)
> Câu "struct con `Metadata{}` với `omitempty` vẫn xuất `"metadata":{}`" **diễn đạt sai so với thứ đã chạy**: harness dùng tag `json:"metadata"` (**không** có `omitempty`) và nhận `"metadata":{}`. Việc `omitempty` không bỏ được struct **chưa chạy** riêng ở đây (`[nguồn]`: doc `encoding/json`, "empty" chỉ gồm false, 0, nil pointer/interface, array/slice/map/string rỗng); cái đã chạy là `omitzero` bỏ được struct zero (`"m2"` biến mất).
