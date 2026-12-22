---
type: course
domain: languages/go
status: active
created: 2026-08-17
updated: 2026-08-17
tags: []
---

# Bài 40: Random Numbers, Number Parsing, URL, SHA256 & Base64 — Nhóm 4 Phần 3

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5**. `[chạy]`/`[đo]` = Go **1.24.7**, stdlib (`math/rand`, `math/rand/v2`, `crypto/rand`, `strconv`, `net/url`, `crypto/sha256`, `crypto/pbkdf2`, `encoding/base64`), 2 vCPU, Linux. `bcrypt`/`argon2` (`golang.org/x/crypto`) **không tải được** ⇒ chỉ `[nguồn]`/`[chưa chạy]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn: sinh OTP/token **an toàn**, parse số/tiền **không rơi vào bẫy float**, dựng URL **không bị injection**, băm file lớn **không tốn RAM**, và không dùng SHA256 cho mật khẩu. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-39-JSON-XML-Time-Epoch|Bài 39]], [[Go-Zero-To-Hero/Bai-34-Constants-Control-Flow-Arrays|Bài 34]].

```mermaid
flowchart TD
  Q{Giá trị dùng để làm gì?} -->|xác thực/bí mật| C[crypto/rand: OTP, token, salt]
  Q -->|shuffle, test, mô phỏng| M[math/rand/v2]
  S[chuỗi từ người dùng] -->|số nguyên/tiền| P[strconv + kiểm tra err; tiền = parse chuỗi thập phân]
  S -->|đưa vào URL| U[url.Values / PathEscape + JoinPath]
  F[file] -->|checksum| H[sha256.New + io.Copy]
  PW[mật khẩu] --> K[bcrypt / argon2 / PBKDF2 — chậm có chủ đích]
```
**Mẹo nhớ:** *Bí mật ⇒ `crypto/rand`. Tiền ⇒ chuỗi → số nguyên. ID vào URL ⇒ escape + validate. Mật khẩu ⇒ hash chậm.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `math/rand` ≠ `crypto/rand` | Quy tắc cốt lõi | **Vẫn đúng.** Quan sát: hai lần chạy cùng chương trình in `math/rand` `593775 240474` rồi `425895 711279` (khác nhau mỗi lần), `math/rand/v2` cũng khác. Dù khác nhau, nó không được thiết kế cho bí mật ⇒ OTP/token luôn `crypto/rand`. | `[chạy]` |
| 2 | §1 "Go **1.22+** tự seed `math/rand`" | Mốc phiên bản | **Sai mốc.** Go release notes **1.20**: "math/rand… nay tự seed bộ sinh toàn cục bằng giá trị ngẫu nhiên, `Seed` bị deprecated"; muốn hành vi cũ đặt `GODEBUG=randautoseed=0`. Go **1.22** là bản có `math/rand/v2`. (Bảng GODEBUG trong source 1.24.7 có `randautoseed`.) Muốn dãy tái lập: `rand.New(rand.NewSource(42))` (chạy 2 lần cùng `305`) hoặc v2 `rand.New(rand.NewPCG(1,2))` (cùng `769`). | `[nguồn]` · `[chạy]` |
| 3 | §1 `rand.Text()` "Go 1.22+" | Mốc phiên bản | **Sai mốc: Go 1.24** (release notes: "The new `Text` function can be used to generate cryptographically secure random text strings"). Đã chạy: trả chuỗi **26 ký tự** chữ hoa A–Z và 2–7 (base32), ví dụ `SQQYNYOQZLJAHIRDGXY226WOY2`. Go < 1.24 không có. | `[nguồn]` · `[chạy]` |
| 4 | §1 `crand.Read` kèm `if err` | Xử lý lỗi | Từ **Go 1.24** `Read` **luôn trả `nil`**; nếu thật sự lỗi thì chương trình **crash không phục hồi được** (chỉ ngoại lệ Linux < 3.17). Đã chạy: `8 <nil>`. Giữ `if err` cho tương thích Go cũ cũng không sao. | `[nguồn]` · `[chạy]` |
| 5 | §1 "entropy từ `/dev/urandom` trên Linux" | Cơ chế | **Không chính xác.** Source `crypto/rand` (1.24.7): Linux dùng **`getrandom(2)`**; chỉ Linux **< 3.17** mới mở `/dev/urandom`. | `[nguồn]` (source cục bộ) |
| 6 | §1 `secureOTP` | `n % 1000000` | Chạy được, nhưng: (a) **thiên lệch modulo** — `2^32 mod 10^6 = 967296`: số `< 967296` xuất hiện **4295** lần, còn lại **4294** (hơn ≈ **0,0233%**; không đáng kể với OTP 6 số). 1.000.000 mẫu chia 10 nhóm ≈ 99.2k–100.5k mỗi nhóm (đồng đều). (b) Không bias: `crand.Int(crand.Reader, big.NewInt(1000000))`. (c) `int` mất số 0 đầu: in bằng **`%06d`** (`42` ⇒ `000042`). OTP còn cần hết hạn, dùng một lần, giới hạn số lần thử (không kiểm chứng ở đây). | `[chạy]` · `[mô hình]` |
| 7 | §1.1 `math/rand/v2` | `IntN` | Đã chạy `IntN`; API v2 có `NewPCG`. Chỉ dùng cho dữ liệu không nhạy cảm. | `[chạy]` |
| 8 | §2 `Atoi` | "trả 0 và err" | Đúng: `Atoi("abc") = 0, invalid syntax`. Thêm: `""`, `" 5"` (khoảng trắng), `"1_000"`, `"1.5"`, `"0x1A"` đều lỗi cú pháp; `"+5"` = 5; `"99999999999999999999"` ⇒ **`9223372036854775807` kèm `value out of range`** (giá trị vẫn là max, đừng dùng khi `err != nil`). `errors.As(err, &*strconv.NumError)` lấy `Func/Num/Err`; `errors.Is(err, strconv.ErrSyntax)` = true. `ParseInt("200",10,8)` ⇒ `127` + range error. | `[chạy]` |
| 9 | §2.2 base 0 | Tự nhận diện | Đã chạy: `0x1A`→26, `0o17`→15, `0b101`→5, **`1_000`→1000 (gạch dưới chỉ hợp lệ với base 0)**. **Bẫy:** `"017"` base 0 ⇒ **15** (bát phân), không phải 17 — đừng dùng base 0 cho input người dùng. | `[chạy]` |
| 10 | §2.1 `parseAmount` | "round tường minh" | **Có 3 lỗi thật.** (1) Chấp nhận **`"NaN"`, `"Inf"` và `"1e30"`**: không lỗi, trả `-9223372036854775808` (tràn). (2) Nhận dạng khoa học `"1e2"` ⇒ 10000 cent. (3) Làm tròn theo nhị phân: `"0.285"` ⇒ **28** (kỳ vọng 29), `"1.005"` ⇒ **100**, `"2.675"` ⇒ **268**; `"90071992547409.93"` ⇒ `…94`. Chỉ `"1e400"` bị loại (range). `math.Round` không cứu được, vì lỗi nằm ở `f*100` (ví dụ `0.29*100 = 28.999999999999996`). **Sửa:** parse chuỗi thập phân, xem §2 mẫu `parseCents` (đã chạy: `"12.34"`→1234, `"12"`→1200, `"90071992547409.93"`→`…93`, và từ chối `NaN/Inf/1e2/0.285/-5/1,5/.5/5.`). | `[chạy]` |
| 11 | §2 `FormatFloat(12.345,'f',2,64)` "12.35" | Làm tròn | Đúng cho ví dụ này, nhưng cùng hàm cho `1.005` ⇒ **`1.00`**, `2.675` ⇒ **`2.67`**: làm tròn áp lên giá trị **nhị phân** gần nhất, không phải số thập phân bạn gõ. Đừng dùng cho tiền. | `[chạy]` |
| 12 | §3 `url.Parse` | Ví dụ cơ bản | Đã chạy đúng. **Bẫy:** `url.Parse("example.com/path?x=1")` **không lỗi**, `Scheme=""`, `Host=""`, `Path="example.com/path"`. `://bad` ⇒ `missing protocol scheme`; `http://a b.com/` ⇒ `invalid character " " in host name`. Cần URL tuyệt đối ⇒ tự kiểm tra `Scheme`/`Host`; `ParseRequestURI` chấp nhận `/just/path`. | `[chạy]` |
| 13 | §3.1 string concat | Rủi ro injection | **Chứng minh:** `docID = "D1&admin=true#frag x"` nối chuỗi ra `…?id=D1&admin=true#frag x` (thêm tham số `admin`, cắt bằng fragment). `Values.Encode()` ra `id=D1%26admin%3Dtrue%23frag+x&include=metadata%2Ccomments` (khoá sắp xếp theo thứ tự chữ cái, space là `+`). | `[chạy]` |
| 14 | §3.2 `url.JoinPath` | "luôn đúng" | Đúng với slash thừa/thiếu (`base`, `base/`, `base/v1/` đều ra `…/documents/D1`). **Nhưng không phải lá chắn cho ID tuỳ ý:** (a) `"../admin"` bị **làm sạch**: `JoinPath(base,"documents","../admin")` ⇒ `https://api.example.com/admin` (path traversal); (b) ID `a/b?x=1#y` ⇒ `/documents/a/b%3Fx=1%23y` — dấu `/` vẫn là **dấu phân đoạn**; (c) bọc `url.PathEscape(id)` sửa `/` (`a%2Fb%3Fx=1%23y`) nhưng **`PathEscape("..")` vẫn là `..`** ⇒ kết quả `https://api.example.com` (mất cả `documents`). ⇒ **validate ID theo allowlist** (`^[A-Za-z0-9_-]{1,64}$`) trước khi ghép. | `[chạy]` |
| 15 | §3 (thiếu) | Escape query vs path | `QueryEscape("a b&c=d")` ⇒ `a+b%26c%3Dd`; `PathEscape("a b&c/d")` ⇒ `a%20b&c%2Fd` (giữ `&`). `ParseQuery("a=1&a=2&b=%zz")` ⇒ trả map **một phần** `map[a:[1 2]]` **kèm lỗi** `invalid URL escape "%zz"`; `Get("a")`=`1` (lấy giá trị đầu). | `[chạy]` |
| 16 | §4 SHA256 | Ví dụ checksum | `sha256("abc")` = `ba7816bf…15ad` (trùng vector chuẩn). **Đo** file 200 MB: `io.Copy(h, f)` đỉnh RSS **2,4 MB**; `io.ReadAll` + `Sum256` **462 MB** (~2,3× kích thước file vì buffer nhân đôi khi tăng). Cùng hash `72abf2ca8f36…`. | `[đo]` |
| 17 | §4 (thiếu) | So sánh chữ ký | So sánh digest/HMAC của giá trị bí mật dùng `hmac.Equal` hoặc `subtle.ConstantTimeCompare` (chạy: `1`/`true`) thay vì `==`/`bytes.Equal`, để tránh rò theo thời gian. Rủi ro timing ở đây là kiến thức chuẩn, **chưa đo**. | `[chạy]` (API) · `[mô hình]` |
| 18 | §4 "SHA256 không dùng cho mật khẩu" | Đúng | Đo: `sha256.Sum256` một mật khẩu **84 ns**; PBKDF2-SHA256 **600.000 vòng** bằng stdlib `crypto/pbkdf2` (**mới ở Go 1.24**, cùng `hkdf`, `sha3` theo release notes) **92 ms** ⇒ ~**1,1 triệu lần**. Số vòng 600.000 là giá trị tôi chọn để minh hoạ, **chưa đối chiếu** khuyến nghị hiện hành. | `[đo]` · `[nguồn]` |
| 19 | §4 `bcrypt.GenerateFromPassword` | Mô tả | Theo pkg.go.dev: `MinCost=4`, `DefaultCost=10`, `MaxCost=31`; mật khẩu **> 72 byte** bị từ chối với `ErrPasswordTooLong` (mật khẩu tiếng Việt có dấu tốn nhiều byte hơn số ký tự — Bài 37). Trang ghi phiên bản **v0.62.0 (15/12/2026)** theo bản lưu. **Chưa chạy** (`x/crypto` không tải được). Bài tập 4 ("hàng nghìn lần") thực tế sẽ ra chênh lệch lớn hơn nhiều (xem hàng 18). | `[nguồn]` · `[chưa chạy]` |
| 20 | §5 Base64 | Mô tả `Std` vs `URL` | Đã chạy với bytes `fb ff fe 3f`: `Std` = `+//+Pw==`, `URL` = `-__-Pw==`, `RawURL` = `-__-Pw`. Giải mã chéo (`URLEncoding` ← chuỗi `Std`) ⇒ `illegal base64 data at input byte 0`; `Std` giải mã chuỗi **thiếu padding** (`SGk`) cũng lỗi. `Std` **bỏ qua xuống dòng** (`"SGVs\nbG8="` ⇒ `Hello`). | `[chạy]` |
| 21 | §5 `URLEncoding.WithPadding(NoPadding)` | Dài dòng | **Tương đương `base64.RawURLEncoding`** (đã chạy: kết quả bằng nhau) — dùng tên ngắn. Token 32 byte ⇒ **43** ký tự (có padding: 44). | `[chạy]` |
| 22 | §5.1 "~33%" | Overhead | Đo: `EncodedLen(3000)=4000` (×1,333). `"Hồ sơ vay vốn"` là **18 byte** (13 ký tự), mã hoá ra `SOG7kyBzxqEgdmF5IHbhu5Fu` (24). | `[chạy]` |
| 23 | §5.2 code | Alias `crand` | Snippet dùng `crand.Read` mà không có dòng import: cần `crand "crypto/rand"`. Đã biên dịch trong harness. | `[chạy]` |
| 24 | §6 liên kết `[[Bai-19\|Bài 19]]` | Wikilink | **Gãy:** file thực là `Bai-19-Config-Log-Trace`. Dùng `[[Go-Zero-To-Hero/Bai-19-Config-Log-Trace\|Bài 19]]`. | `[chạy]` (đối chiếu danh sách file) |

## 2. Mẫu dùng ngay

```go
// 1) OTP 6 số, không thiên lệch, giữ số 0 đầu
func otp6() (string, error) {
    n, err := crand.Int(crand.Reader, big.NewInt(1_000_000))
    if err != nil { return "", err }
    return fmt.Sprintf("%06d", n.Int64()), nil
}

// 2) Token URL-safe (RawURLEncoding = bỏ '=')
func token(nBytes int) (string, error) {
    b := make([]byte, nBytes)
    if _, err := crand.Read(b); err != nil { return "", err }
    return base64.RawURLEncoding.EncodeToString(b), nil
}

// 3) Tiền: chuỗi thập phân -> cent, KHÔNG qua float
func parseCents(raw string) (int64, error) {
    s := strings.TrimSpace(raw)
    whole, frac, hasDot := strings.Cut(s, ".")
    if whole == "" || len(frac) > 2 || (hasDot && frac == "") { return 0, ErrAmount }
    for _, p := range []string{whole, frac} {
        for _, r := range p { if r < '0' || r > '9' { return 0, ErrAmount } }
    }
    w, err := strconv.ParseInt(whole, 10, 64)
    if err != nil || w > (1<<63-1)/100-1 { return 0, ErrAmount }
    frac += strings.Repeat("0", 2-len(frac))
    f, _ := strconv.ParseInt(frac, 10, 64)
    return w*100 + f, nil
}

// 4) URL: validate ID rồi mới ghép
var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
func docURL(base, id string) (string, error) {
    if !idRe.MatchString(id) { return "", errors.New("bad id") }
    return url.JoinPath(base, "documents", id)
}

// 5) Checksum file streaming
h := sha256.New(); io.Copy(h, f); sum := hex.EncodeToString(h.Sum(nil))
```
Mẫu 3 đã chạy (`parseCents`). Mẫu 1, 2, 4, 5 ghép từ phần đã chạy riêng, **chưa chạy nguyên khối** ⇒ `[mô hình]`.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `math/rand` cho OTP | token đoán được | `crypto/rand` |
| Tưởng `rand.Text()` có từ 1.22 | không biên dịch trên Go < 1.24 | kiểm tra `go` trong `go.mod` |
| `ParseFloat` cho tiền | `NaN`, `Inf`, `1e30` lọt qua; `0.285`→28 | `parseCents` |
| Dùng giá trị khi `Atoi` lỗi range | được `MaxInt64` | luôn `if err != nil` trước |
| `ParseInt(s, 0, …)` cho input | `"017"` thành 15 | base 10 tường minh |
| Nối chuỗi tạo URL | `&admin=true#` lọt vào | `url.Values` |
| ID từ người dùng vào `JoinPath` | `..` sập đường dẫn | allowlist regex |
| `ReadAll` rồi băm | 462 MB cho file 200 MB | `io.Copy(h, f)` |
| SHA256 cho mật khẩu | 84 ns/lần | bcrypt/argon2/PBKDF2 |
| `Std` base64 trong URL | `+ /` bị biến đổi | `RawURLEncoding` |
| Wikilink rút gọn `[[Bai-19]]` | link gãy | dùng đường dẫn đầy đủ |

## 4. Lab & đáp án gợi ý
1. `otp6()` + test: 1.000.000 mẫu chia 10 nhóm, mỗi nhóm trong khoảng 99k–101k; test độ dài luôn 6 ký tự.
2. Bảng test `parseCents` với `NaN`, `Inf`, `1e2`, `0.285`, `-5`, `5.`, `.5`, số rất lớn.
3. Refactor `url` dùng `Values`/`JoinPath` + regex ID; thêm test `..`, `a/b`, `x&y`.
4. Đo RSS (`/proc/self/status` → `VmHWM`) của băm file 200 MB bằng `io.Copy` vs `io.ReadAll`; kỳ vọng ~2 MB vs ~460 MB.
5. Benchmark `sha256.Sum256` vs `pbkdf2.Key` (stdlib, Go 1.24); tự chọn số vòng và ghi lại nguồn khuyến nghị.
**Gợi ý 2:** tách chuỗi bằng `strings.Cut(s, ".")`, mọi ký tự phải là `0–9`, tối đa 2 chữ số thập phân.

## 5. Tự kiểm tra
- [ ] `math/rand` tự seed từ Go bao nhiêu? `rand.Text()` thì sao?
- [ ] Vì sao `ParseFloat("NaN")` có thể lọt qua `parseAmount` gốc?
- [ ] `JoinPath("…","documents","../admin")` trả gì? Vì sao nguy hiểm?
- [ ] Vì sao `io.Copy(h, f)` tiết kiệm RAM hơn `ReadAll`?
- [ ] Khi nào dùng `RawURLEncoding`?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7):** `math/rand` và v2 (khác nhau mỗi lần; seed tường minh tái lập), `crypto/rand` (`Read`, `Text`, `Int`), thiên lệch modulo, `Atoi`/`ParseInt`/`ParseFloat` (lỗi, range, base 0), `parseAmount` gốc vs `parseCents`, `FormatFloat`, `net/url` (Parse, Values, JoinPath, PathEscape, ParseQuery), SHA256 (vector `abc`, RSS stream 2,4 MB vs ReadAll 462 MB), `hmac.Equal`, `pbkdf2` 92 ms vs sha256 84 ns, Base64 (Std/URL/Raw, padding, newline, overhead).
> **`[nguồn]`:** go.dev/doc/go1.20 (auto-seed), go.dev/doc/go1.24 (`crypto/rand.Text/Read`, `pbkdf2/hkdf/sha3`), pkg.go.dev `x/crypto/bcrypt`, source `crypto/rand` (getrandom). **Chưa chạy:** bcrypt, argon2, scrypt, Go ≥1.25.


> **Mục tiêu:** Bài cuối Nhóm 4 — nhóm "utility" hay bị coi nhẹ nhưng chứa 1 trong những lỗi bảo mật nghiêm trọng nhất: dùng nhầm `math/rand` (không an toàn crypto) cho token/OTP trong hệ thống banking. Đây là điểm quan trọng nhất bài này.
>
> **Level:** Foundation → Security-critical (đọc kỹ mục 1)

---

## 1. Random Numbers — `math/rand` vs `crypto/rand`, KHÔNG BAO GIỜ nhầm lẫn

```
┌────────────────────────────────────────────────────────────┐
│  math/rand      →  PSEUDO-random, DETERMINISTIC nếu biết seed│
│                     NHANH, dùng cho: test data, shuffle UI,   │
│                     load test, simulation — KHÔNG liên quan   │
│                     bảo mật                                   │
│  crypto/rand    →  CRYPTOGRAPHICALLY SECURE random, lấy       │
│                     entropy từ OS (/dev/urandom trên Linux)   │
│                     CHẬM HƠN nhưng BẮT BUỘC cho: token, OTP,  │
│                     session ID, API key, salt, nonce, mọi thứ  │
│                     liên quan bảo mật                          │
└────────────────────────────────────────────────────────────┘
```

```go
// ❌ NGHIÊM TRỌNG — math/rand có thể bị PREDICT nếu attacker biết
// hoặc đoán được seed (thường là thời gian khởi động service) —
// KHÔNG BAO GIỜ dùng cho OTP, token xác thực, reset password link
import "math/rand"
otp := rand.Intn(1000000) // ⚠ CVE-worthy nếu dùng cho OTP thật

// ✅ ĐÚNG — crypto/rand cho MỌI THỨ liên quan bảo mật
import "crypto/rand"
import "encoding/binary"

func secureOTP() (int, error) {
    var b [4]byte
    if _, err := rand.Read(b[:]); err != nil {
        return 0, err
    }
    n := binary.BigEndian.Uint32(b[:])
    return int(n % 1000000), nil
}

// Go 1.22+: crypto/rand có thêm rand.Text() sinh chuỗi random an toàn sẵn
token := rand.Text() // base32, độ dài cố định, dùng cho session token/API key
```

⚠ **Go 1.22+ đã tự động seed `math/rand` bằng giá trị random thật mỗi lần chạy** (trước đó `rand.Seed` mặc định = 1, khiến sequence GIỐNG HỆT NHAU mỗi lần chạy chương trình nếu quên gọi `rand.Seed(time.Now().UnixNano())`) — nhưng **điều này KHÔNG làm `math/rand` an toàn cho crypto use case**. "Random hơn theo mặc định" ≠ "an toàn về bảo mật". Quy tắc vẫn không đổi: bất kỳ giá trị nào ảnh hưởng tới xác thực/bảo mật → `crypto/rand`, không có ngoại lệ.

### 1.1 Advanced — `math/rand/v2` (Go 1.22+) cho non-crypto use case

```go
import "math/rand/v2"

n := rand.IntN(100)              // API mới, tên rõ ràng hơn Intn cũ
rand.Shuffle(len(docs), func(i, j int) { docs[i], docs[j] = docs[j], docs[i] })
// dùng cho: xáo trộn thứ tự test case, A/B test bucket assignment (không cần crypto)
```

---

## 2. Number Parsing — `strconv`

```go
i, err := strconv.Atoi("123")              // string → int, error nếu không parse được
s := strconv.Itoa(123)                      // int → string

f, err := strconv.ParseFloat("12.34", 64)   // bitSize 64 = float64
n, err := strconv.ParseInt("-123", 10, 64)  // base 10, bitSize 64 (int64)
u, err := strconv.ParseUint("123", 10, 32)  // unsigned, bitSize 32 (uint32)

formatted := strconv.FormatFloat(12.345, 'f', 2, 64) // "12.35" — 2 chữ số thập phân, làm tròn
```

### 2.1 Advanced #1 — Parse input tiền tệ từ form/API an toàn (kèm validate)

```go
func parseAmount(raw string) (int64, error) { // trả về CENT, không phải float
    raw = strings.TrimSpace(raw)
    f, err := strconv.ParseFloat(raw, 64)
    if err != nil {
        return 0, fmt.Errorf("invalid amount format: %q", raw)
    }
    if f < 0 {
        return 0, fmt.Errorf("amount cannot be negative: %v", f)
    }
    cents := int64(math.Round(f * 100)) // round TƯỜNG MINH, tránh truncate sai
    return cents, nil
}
```

### 2.2 Advanced #2 — `ParseInt` với base tự động nhận diện (0x, 0o, 0b prefix)

```go
// base = 0 → tự nhận diện: "0x1A" → hex, "0o17" → octal, "0b101" → binary
n, _ := strconv.ParseInt("0x1A", 0, 64) // 26
n2, _ := strconv.ParseInt("0o17", 0, 64) // 15
```

⚠ **Trap phổ biến:** quên check `err` của `Atoi`/`ParseFloat` khi parse input từ user — input `"abc"` không panic, chỉ trả `err != nil` và `0` — nếu bỏ qua `err`, code âm thầm coi input rác là `0`, gây sai lệch số liệu (ví dụ amount = 0 thay vì reject request).

---

## 3. URL Parsing — `net/url`

```go
u, err := url.Parse("https://pdms.vpbank.internal/api/v1/documents?status=approved&limit=20")
u.Scheme   // "https"
u.Host     // "pdms.vpbank.internal"
u.Path     // "/api/v1/documents"
u.Query().Get("status") // "approved"
```

### 3.1 Advanced #1 — Build URL an toàn (tránh injection từ string concat)

```go
// ❌ String concat — nguy hiểm nếu docID chứa ký tự đặc biệt (&, ?, #, khoảng trắng)
endpoint := "https://api.example.com/documents?id=" + docID // ⚠ injection risk

// ✅ url.Values tự encode đúng chuẩn (percent-encoding)
u, _ := url.Parse("https://api.example.com/documents")
q := u.Query()
q.Set("id", docID)          // tự động escape ký tự đặc biệt
q.Set("include", "metadata,comments")
u.RawQuery = q.Encode()
finalURL := u.String() // an toàn dù docID chứa "&" hay khoảng trắng
```

### 3.2 Advanced #2 — `url.JoinPath` (Go 1.19+) tránh trap dấu `/` thừa/thiếu

```go
// ❌ String concat dễ lỗi double-slash hoặc thiếu slash
base + "/" + "documents/" + id // "api.com//documents/D1" hoặc "api.comdocuments/D1"

// ✅ JoinPath xử lý đúng mọi trường hợp
full, err := url.JoinPath("https://api.example.com", "documents", id)
// "https://api.example.com/documents/D1" — luôn đúng dù base có/không có trailing slash
```

---

## 4. SHA256 Hashes — Checksum & Integrity

Đã dùng ví dụ `[32]byte` cho SHA256 ở Bài 34 mục 5 — giờ xem cách dùng thực tế đầy đủ:

```go
import "crypto/sha256"

func checksumFile(path string) (string, error) {
    f, err := os.Open(path)
    if err != nil {
        return "", err
    }
    defer f.Close()

    h := sha256.New()
    if _, err := io.Copy(h, f); err != nil { // streaming — KHÔNG load toàn bộ file vào RAM
        return "", err
    }
    return hex.EncodeToString(h.Sum(nil)), nil // hex string, dễ lưu DB/so sánh
}
```

```
┌────────────────────────────────────────────────────────────┐
│  io.Copy(h, f) — h là io.Writer, f là io.Reader              │
│  → hash được tính STREAMING theo từng chunk khi đọc file,     │
│  KHÔNG cần load toàn bộ file (có thể vài trăm MB - GB) vào     │
│  memory trước — quan trọng khi checksum document lớn trong PDMS│
└────────────────────────────────────────────────────────────┘
```

⚠ **SHA256 KHÔNG dùng để hash password.** SHA256 quá nhanh (tính được hàng tỷ lần/giây trên GPU) — dùng cho password cho phép brute-force hiệu quả. Password PHẢI dùng thuật toán chậm có chủ đích: `bcrypt`, `argon2`, hoặc `scrypt` (`golang.org/x/crypto/bcrypt`). SHA256 chỉ hợp lý cho: checksum file, dedupe content, HMAC signature — không phải cho credential.

```go
// ✅ Password hashing — dùng bcrypt, KHÔNG dùng sha256.Sum256 trực tiếp
import "golang.org/x/crypto/bcrypt"

hashed, _ := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
err := bcrypt.CompareHashAndPassword(hashed, []byte(inputPassword)) // nil = khớp
```

---

## 5. Base64 Encoding

```go
import "encoding/base64"

encoded := base64.StdEncoding.EncodeToString([]byte("Hồ sơ vay vốn"))
decoded, err := base64.StdEncoding.DecodeString(encoded)
```

```
┌────────────────────────────────────────────────────────────┐
│  base64.StdEncoding    →  dùng '+' và '/' — KHÔNG an toàn để  │
│                            nhét trực tiếp vào URL (cần escape) │
│  base64.URLEncoding    →  dùng '-' và '_' thay '+'/'/' — AN    │
│                            TOÀN để nhét thẳng vào URL path/query│
│  ...WithPadding(base64.NoPadding) → bỏ ký tự '=' đệm cuối,     │
│                            hay dùng cho token/id ngắn gọn hơn   │
└────────────────────────────────────────────────────────────┘
```

### 5.1 Advanced #1 — Encode file đính kèm nhỏ vào JSON payload

```go
// Trường hợp thực tế PDMS: đính kèm ảnh chữ ký nhỏ (<1MB) trực tiếp
// trong JSON request thay vì upload riêng qua multipart
type SignatureUpload struct {
    DocumentID string `json:"document_id"`
    ImageData  string `json:"image_data"` // base64 của ảnh PNG
}

imgBytes, _ := os.ReadFile("signature.png")
payload := SignatureUpload{
    DocumentID: "D1",
    ImageData:  base64.StdEncoding.EncodeToString(imgBytes),
}
```

⚠ **Trap hiệu năng:** base64 tăng kích thước dữ liệu ~33% (4 byte output cho mỗi 3 byte input) — nhúng file lớn (>vài MB) vào JSON base64 tốn băng thông + memory đáng kể so với multipart upload hoặc pre-signed URL trực tiếp lên object storage (S3/MinIO). Chỉ base64-embed cho file thực sự nhỏ.

### 5.2 Advanced #2 — URL-safe token (kết hợp `crypto/rand` + `base64.URLEncoding`)

```go
func generateURLSafeToken(byteLen int) (string, error) {
    b := make([]byte, byteLen)
    if _, err := crand.Read(b); err != nil { // crypto/rand, alias crand
        return "", err
    }
    return base64.URLEncoding.WithPadding(base64.NoPadding).EncodeToString(b), nil
}
// dùng cho: reset-password link token, invite link, API key — an toàn nhét thẳng vào URL
```

---

## 6. Tổng kết Bài 40 — Hoàn Thành Nhóm 4

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ math/rand cho non-security (test, shuffle UI) — crypto/  │
│     rand BẮT BUỘC cho OTP/token/session/API key, KHÔNG NGOẠI  │
│     LỆ, kể cả sau khi Go 1.22 auto-seed math/rand              │
│  ✅ Luôn check err của strconv.Atoi/ParseFloat — input rác     │
│     không panic, chỉ âm thầm trả 0 nếu bị bỏ qua err            │
│  ✅ url.Values.Encode() / url.JoinPath thay string concat để   │
│     tránh injection và lỗi slash thừa/thiếu                     │
│  ✅ SHA256 dùng cho checksum/dedupe (io.Copy streaming, không   │
│     load hết file vào RAM) — KHÔNG BAO GIỜ dùng cho password,   │
│     phải dùng bcrypt/argon2 (chậm có chủ đích)                   │
│  ✅ base64.URLEncoding (không phải StdEncoding) khi nhét vào     │
│     URL; base64 tốn thêm ~33% kích thước — chỉ embed file nhỏ    │
└─────────────────────────────────────────────────────────┘
```

**Nhóm 4 hoàn thành: Bài 38 → 39 → 40** (Sorting đã có sẵn ở [[Bai-32-Data-Structures-Algorithms|Bài 32]], không lặp lại).

**Liên quan trong vault:** [[Bai-34-Constants-Control-Flow-Arrays|Bài 34]] (checksum `[32]byte` ban đầu) · [[Go-Zero-To-Hero/Bai-19-Config-Log-Trace|Bài 19]] (structured logging, liên quan mục 2.3 Bài 38)

---

**Bài tập:**
1. Viết `GenerateOTP()` dùng `crypto/rand` đúng chuẩn, viết test đảm bảo phân phối đều (không bias) qua nhiều lần gọi
2. Refactor 1 đoạn code thật trong PDMS đang dùng string concat build URL sang `url.Values`/`url.JoinPath`
3. Viết `VerifyFileIntegrity(path, expectedSHA256 string) (bool, error)` dùng streaming `io.Copy`, test với file vài trăm MB, đo memory bằng `runtime.MemStats` so với cách đọc hết file vào `[]byte` trước
4. So sánh thời gian hash bcrypt (cost=10) vs sha256.Sum256 cho cùng 1 password bằng benchmark — quan sát chênh lệch hàng nghìn lần, giải thích vì sao đó chính là điểm mạnh bảo mật của bcrypt

---
*Tags: #go #random #crypto #strconv #url #sha256 #base64 #security #zero-to-hero*


> [!note] Sửa liên kết (22/12/2026, đã sửa tại chỗ 23/12/2026)
> Dòng "Liên quan trong vault" của bản gốc dùng link ngắn `[[Bai-19|Bài 19]]` (không khớp tên file). Đã thay trực tiếp ở dòng đó bằng [[Go-Zero-To-Hero/Bai-19-Config-Log-Trace|Bài 19 — Config, Log, Trace]].
