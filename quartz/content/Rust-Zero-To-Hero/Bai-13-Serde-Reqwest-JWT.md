---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, serde, reqwest, jwt, auth, integration]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10]]", "[[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11]]", "[[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]]"]
---

# Bài 13: Serde + reqwest + JWT — Integration Layer

> [!info] Phiên bản & kiểm chứng
> - **Chạy thật** (22/12/2026, `rustc 1.97.0`, Edition 2024): `serde` (derive) + `serde_json 1.0.157`, `reqwest 0.13.5`, `jsonwebtoken 12.0.0` (backend `aws_lc_rs`), `axum 0.8.9`, `tower 0.5.3`, `chrono 0.4.46`.
> - HTTP client chạy với server `axum` cục bộ (127.0.0.1); **không** gọi Internet thật (sandbox chặn). Số đo thời gian là một lần chạy trên máy 2 core, bản `--release`.
> - Chưa kiểm chứng: TLS thật tới dịch vụ ngoài, RS256/ES256 và JWKS, `serde_with` (chỉ chạy `DisplayFromStr`), refresh token.

> [!abstract] Sau bài này bạn làm được
> 1. Dự đoán chính xác Serde sẽ chấp nhận/từ chối JSON nào, và đọc được thông báo lỗi của nó.
> 2. Chọn đúng biểu diễn enum (`tag`, `content`, `untagged`) và tránh các bẫy `flatten`/số lớn/tiền.
> 3. Dùng `reqwest::Client` đúng cách: timeout, kiểm status, phân loại lỗi, retry **chỉ** khi nên retry.
> 4. Xây luồng JWT hoàn chỉnh với `jsonwebtoken` 12: ký, kiểm hết hạn/issuer/audience, middleware 401/403.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên; các chỗ sau được sửa hoặc bổ sung:
> 1. **Số hiệu năng Java/Rust trong bản cũ không có nguồn** (µs/object, req/s, token/s, byte/kết nối) → **xóa**, thay bằng số đo thật chỉ ở phía Rust (§6). Không có phép đo Jackson/WebClient nào ở bài này.
> 2. **Serializer tiền `(f * 100.0) as i64` sai**: đo `0.29 → 28`, `0.57 → 56`, `1.15 → 114`. Phải `.round()` — hoặc tốt hơn: đừng truyền tiền bằng số thực (§1.7). Ví dụ cũng đặt tên nhầm `amount_vnd` + "cents" (VND không có đơn vị nhỏ hơn đồng).
> 3. **`jsonwebtoken = "9"` đã cũ** → 12.0.0: bắt buộc chọn backend (`aws_lc_rs` hoặc `rust_crypto`); `EncodingKey::from_secret` giờ trả `Result` và **từ chối khóa rỗng**; `Validation` có `leeway` mặc định **60 giây** (§3).
> 4. **`Validation` + `set_audience`/`set_issuer` không bắt token *thiếu* `aud`/`iss`** — phải thêm vào `required_spec_claims` (đo: token không có aud/iss vẫn `OK`). Bản cũ không đặt cả hai.
> 5. **`with_retry` cũ retry mọi lỗi** (kể cả 4xx), không có jitter, `max_attempts = 3` thực ra gọi **tối đa 4 lần**, và dễ gây **trùng lặp** khi POST (§2.5).
> 6. `reqwest` 0.13: `json()` là **feature tùy chọn** (`E0599` nếu thiếu), TLS mặc định là `rustls` (cây phụ thuộc không có `openssl`); `send()` trả `Ok` cả với 404/500 (§2).
> 7. `Claims.sub: i64` / `exp: usize` vẫn chạy (đo), nhưng chuẩn JWT dùng `sub` kiểu chuỗi và `exp` số nguyên 64-bit → dùng `String`/`u64` (§3.2).
> 8. Bổ sung: biểu diễn enum 3 kiểu, `deny_unknown_fields`, PATCH 3 trạng thái (thiếu/`null`/giá trị), zero-copy `Cow`, số nguyên lớn qua JS, 401 vs 403, `WWW-Authenticate`.

---

## PHẦN 1 — SERDE: SERIALIZATION ENGINE

### 1.1 Cơ chế hoạt động — so sánh với Java Jackson

```mermaid
flowchart LR
    subgraph Java["Jackson"]
      J1["ObjectMapper"] --> J2["Reflection lúc chạy:<br/>đọc annotation/getter"] --> J3["Cây JsonNode / đối tượng"]
    end
    subgraph Rust["Serde"]
      R1["#[derive(Serialize, Deserialize)]"] --> R2["proc-macro sinh mã<br/>LÚC COMPILE (impl trait)"] --> R3["Gọi trực tiếp Serializer/Deserializer<br/>(serde_json, v.v.)"]
    end
```

- Serde **tách dữ liệu và định dạng**: kiểu của bạn implement `Serialize`/`Deserialize` (sinh bởi derive); định dạng (`serde_json`, `toml`, `bincode`…) implement `Serializer`/`Deserializer`. Cùng một `struct` ra JSON, TOML, v.v. mà không viết lại.
- Không có reflection: mọi tên trường, thứ tự, `rename`… được "đóng cứng" vào mã sinh ra lúc compile. Sai cấu trúc → lỗi *lúc chạy* ở dạng `Err` có vị trí dòng/cột (§1.8), không phải panic.

> [!note] Bản cũ có bảng so sánh "~2-5 µs vs ~0.3-0.8 µs" — đã xóa vì không có nguồn. Với 20.000 lần `decode` JWT, tôi chỉ đo được phía Rust (§6).

### 1.2 Derive cơ bản [chạy]

```rust
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
struct User {
    id: i64,
    name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    phone: Option<String>,        // None → bị omit khi serialize

    #[serde(default)]
    active: bool,                 // thiếu trong JSON → false

    #[serde(rename = "createdAt")]
    created_at: String,
}
```

Kết quả đo:

```text
serialize {id:1,name:"A",phone:None,active:true,created_at:"2026"}
  → {"id":1,"name":"A","active":true,"createdAt":"2026"}          (phone bị bỏ)
deserialize thiếu phone & active          → phone: None, active: false
deserialize "phone": null                 → Ok(None)
deserialize "name": null  (String)        → invalid type: null, expected a string at line 1 column 19
deserialize thiếu "name"                  → missing field `name` at line 1 column 24
deserialize "id": "1"                     → invalid type: string "1", expected i64 at line 1 column 9
deserialize có trường thừa "zzz"          → OK (mặc định BỎ QUA trường lạ)
```

Quy tắc ghi nhớ:
- `Option<T>` thiếu hoặc `null` → `None` (không cần `#[serde(default)]`).
- Trường kiểu không-Option thiếu → lỗi `missing field`.
- **Serde không ép kiểu**: `"1"` không tự thành `1` (Jackson có thể cấu hình `ALLOW_COERCION`). Muốn nhận cả hai, viết `deserialize_with` hoặc dùng `serde_with`.
- Mặc định **bỏ qua** trường lạ (giống Jackson với `FAIL_ON_UNKNOWN_PROPERTIES=false`); đổi bằng `#[serde(deny_unknown_fields)]` (§1.5).

Mã sinh ra (mô hình, rút gọn):

```rust
// impl Serialize for User {
//     fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
//         let mut st = s.serialize_struct("User", 5)?;      // số trường tối đa
//         st.serialize_field("id", &self.id)?;
//         // …phone: nếu is_none → st.skip_field("phone")
//         st.end()
//     }
// }
```

### 1.3 Rename strategies

```rust
// Java: @JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]            // firstName, lastName
struct UserDto { first_name: String, last_name: String }

// Các giá trị: "snake_case" | "PascalCase" | "SCREAMING_SNAKE_CASE" | "kebab-case" | "lowercase" | "UPPERCASE" …
// Tách chiều: #[serde(rename(serialize = "a", deserialize = "b"))]
// Nhận tên cũ: #[serde(alias = "old_name")]
```

`alias` hữu ích khi đổi tên trường mà vẫn nhận payload cũ (Kafka, Bài 14).

### 1.4 Enum trong JSON — 4 cách biểu diễn [chạy]

```rust
#[derive(Serialize, Deserialize)]
#[serde(tag = "type")]                       // internally tagged
enum Event {
    UserCreated { user_id: i64, email: String },
    OrderPlaced { order_id: i64, total: f64 },
    PaymentFailed { reason: String },
}
```

```text
UserCreated{user_id:1,email:"a@b"} → {"type":"UserCreated","user_id":1,"email":"a@b"}
tag lạ  {"type":"Nope"}            → unknown variant `Nope`, expected one of `UserCreated`, `OrderPlaced`, `PaymentFailed` at line 1 column 14
thiếu tag {"user_id":1}            → missing field `type` at line 1 column 13
```

| Kiểu | Attribute | JSON ra | Ghi chú đã đo |
|---|---|---|---|
| Externally tagged (mặc định) | — | `{"Variant":{…}}` | giống Jackson `WRAPPER_OBJECT` |
| **Internally tagged** | `tag = "type"` | `{"type":"V", …trường…}` | variant **tuple 1 phần tử kiểu số** → *lỗi serialize*: `cannot serialize tagged newtype variant Bad::Num containing an integer`; variant struct thì OK |
| **Adjacently tagged** | `tag = "t", content = "c"` | `{"t":"Num","c":5}`, `{"t":"Unit"}` | an toàn với mọi kiểu variant |
| **Untagged** | `untagged` | không có thẻ | thử **lần lượt** từng variant; lỗi chung chung |

```rust
#[derive(Deserialize)] #[serde(untagged)]
enum Resp { Ok { id: i64 }, Err { code: String } }
// {"id":1} → Ok{id:1}; {"code":"E1"} → Err{code:"E1"}
// {"zz":1} → "data did not match any variant of untagged enum Resp"   ← KHÔNG nói variant nào sai vì sao
```

> [!tip] Chọn: dùng **internally tagged** cho sự kiện Kafka (có trường `type`) vì dễ đọc/định tuyến; dùng **adjacently tagged** nếu variant chứa số/chuỗi trần; dùng **untagged** chỉ cho phản hồi bên ngoài bạn không kiểm soát — và nhớ lỗi của nó rất khó chẩn đoán (§7).

### 1.5 Flatten & trường lạ [chạy]

```rust
#[derive(Serialize, Deserialize)]
struct Address { street: String, city: String }

#[derive(Serialize, Deserialize)]
struct UserFlat {
    id: i64,
    #[serde(flatten)]        // Java: @JsonUnwrapped
    address: Address,
}
// ser → {"id":1,"street":"S","city":"HN"}
```

- **Bắt trường lạ** bằng flatten một `HashMap<String, Value>`:
  ```rust
  #[derive(Serialize, Deserialize)]
  struct WithExtra { id: i64, #[serde(flatten)] extra: HashMap<String, serde_json::Value> }
  // {"id":1,"a":"x","b":2} → extra có khóa ["a","b"]
  ```
  Dùng cho payload mở rộng (metadata tùy ý) mà không mất dữ liệu khi ghi lại.
- **`deny_unknown_fields`** (không flatten): `{"id":1,"x":2}` → `unknown field `x`, expected `id` at line 1 column 11`. Kết hợp `flatten` + `deny_unknown_fields`: đo hợp lệ vẫn `Ok`, và `{"id":1,"street":"S","zzz":1}` vẫn bị từ chối (`unknown field zzz`) — nhưng tài liệu serde cảnh báo tổ hợp này "không hỗ trợ chính thức" nên **hãy có test** nếu dùng.
- Dùng `deny_unknown_fields` cho cấu hình/lệnh (phát hiện lỗi gõ sai tên trường), **không** dùng cho API công khai cần tương thích tiến (client mới gửi thêm trường).

### 1.6 JSON động với `serde_json::Value` [chạy]

```rust
use serde_json::{json, Value};

let body = json!({ "user_id": 42, "tags": ["rust","axum"], "metadata": {"source":"api","version":2} });
let v: Value = serde_json::from_str(raw_json)?;
let name = v["user"]["name"].as_str().unwrap_or("unknown");
```

- Chỉ mục `v["a"]["b"]` **không panic** khi thiếu khóa: trả `Value::Null` (đo: `v["user"]["zzz"] = Null`). Dùng `v.pointer("/user/name")` → `Option<&Value>` (đo: `Some("A")`).
- `Value` tiện nhưng mất kiểu và tốn bộ nhớ hơn struct; chỉ dùng cho phần thật sự động.

### 1.7 Custom serializer — và bẫy tiền [chạy]

Bản cũ:

```rust
#[serde(serialize_with = "serialize_cents", deserialize_with = "deserialize_cents")]
amount_vnd: i64,
fn deserialize_cents<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let f = f64::deserialize(d)?;
    Ok((f * 100.0) as i64)          // ❌
}
```

> [!bug] `as i64` **cắt cụt**, không làm tròn
> ```text
> 0.29 * 100.0 = 28.999999999999996  → as i64 = 28   (kỳ vọng 29)
> 0.57 * 100.0 = 56.99999999999999   → as i64 = 56   (kỳ vọng 57)
> 1.15 → 114 (kỳ vọng 115)
> ```
> Mất 1 đơn vị nhỏ nhất — lỗi kế toán kinh điển. Sửa tối thiểu: `(f * 100.0).round() as i64`.
> **Tốt hơn:** không dùng số thực cho tiền. Truyền **số nguyên đơn vị nhỏ nhất** (VND: đồng) hoặc **chuỗi thập phân** (`"12345.67"`) rồi parse bằng `rust_decimal`/`bigdecimal` *(chưa thử ở bài này)*.

Mẫu gọn dùng module `with` cho cả hai chiều (đã chạy với múi giờ VN):

```rust
mod vn_time {
    use chrono::{DateTime, FixedOffset, Utc};
    use serde::{Deserialize, Deserializer, Serializer};
    const FMT: &str = "%Y-%m-%dT%H:%M:%S%:z";
    pub fn serialize<S: Serializer>(dt: &DateTime<Utc>, s: S) -> Result<S::Ok, S::Error> {
        let vn = FixedOffset::east_opt(7 * 3600).unwrap();
        s.serialize_str(&dt.with_timezone(&vn).format(FMT).to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<DateTime<Utc>, D::Error> {
        let s = String::deserialize(d)?;
        DateTime::parse_from_str(&s, FMT).map(|x| x.with_timezone(&Utc)).map_err(serde::de::Error::custom)
    }
}
#[derive(Serialize, Deserialize)] struct Stamp { #[serde(with = "vn_time")] at: DateTime<Utc> }
```

```text
mặc định DateTime<Utc> : {"at":"2024-01-15T03:30:00Z"}
với vn_time            : {"at":"2024-01-15T10:30:00+07:00"}
đọc "2024-01-15T10:30:00+07:00" → cùng thời điểm UTC (round-trip: true)
```

Đây là lời giải **Bài tập 3** của bản cũ. Lưu ý: **lưu/so sánh bằng UTC**, chỉ định dạng theo múi giờ ở biên API.

### 1.8 Lỗi, số lớn, PATCH, zero-copy [chạy]

**Thông báo lỗi có vị trí:** `invalid type: string "1", expected i64 at line 1 column 9`; `trailing characters at line 1 column 9`; JSON rỗng: `EOF while parsing a value at line 1 column 0`; `u64` nhận `-1`: `invalid value: integer -1, expected u64`; `u64` nhận `1.0`: `invalid type: floating point 1.0, expected u64`; `f64` nhận `1` → `1.0` (OK). Lỗi từ `deserialize_with` kèm thông điệp của bạn: `timestamp âm: -5 at line 1 column 8`.

**Số nguyên lớn qua JavaScript:**

```text
i64 = 9007199254740993 → JSON số "9007199254740993" (serde_json ghi đúng)
nhưng client JS/f64 đọc thành 9007199254740992   (mất 1)
→ id dạng i64 lớn: gửi dưới dạng CHUỖI:  #[serde_as(as = "serde_with::DisplayFromStr")]
   {"id":"9007199254740993"}  ↔  i64 round-trip đúng (đã chạy)
```

PDMS: mã hồ sơ/ID snowflake 64-bit trả cho frontend nên là chuỗi.

**NaN/∞:** `serde_json::to_string(&f64::NAN)` → `"null"` (JSON không có NaN) — dữ liệu bị đổi âm thầm; kiểm số hữu hạn trước khi ghi.

**PATCH 3 trạng thái** (thiếu / `null` / có giá trị) — `Option<T>` không phân biệt được thiếu và `null`; dùng `Option<Option<T>>` + `deserialize_with`:

```rust
#[derive(Deserialize)]
struct Patch {
    #[serde(default, deserialize_with = "double_opt")]
    nickname: Option<Option<String>>,
}
fn double_opt<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?))
}
// {}                    → None            (không đổi)
// {"nickname":null}     → Some(None)      (xóa)
// {"nickname":"x"}      → Some(Some("x")) (đặt)
```

**Zero-copy:**

```rust
#[derive(Deserialize)] struct Borrowed<'a> { name: &'a str }
// {"name":"abc"}   → OK (mượn thẳng từ chuỗi đầu vào)
// {"name":"a\nb"}  → LỖI: invalid type: string "a\nb", expected a borrowed string
//                    (chuỗi có escape phải được cấp phát mới, không thể mượn)

#[derive(Deserialize)] struct Cowed<'a> { #[serde(borrow)] name: Cow<'a, str> }
// {"name":"a\nb"}  → OK, là Cow::Owned (có escape); không escape thì Cow::Borrowed
```

→ `&str` trong struct deserialize **dễ vỡ** với dữ liệu thật; `Cow<str>` + `#[serde(borrow)]` an toàn. Với handler Axum (`Json<T>` sở hữu dữ liệu), đa số **không cần** zero-copy — hãy đo trước.

---

## PHẦN 2 — REQWEST: ASYNC HTTP CLIENT

### 2.1 So sánh với Spring WebClient

```text
Spring WebClient:  WebClient.create().get().uri(..).retrieve().bodyToMono(User.class)   ← Mono<User>
reqwest:           client.get(url).send().await?.json::<User>().await?                    ← async/await
```

```toml
reqwest = { version = "0.13", features = ["json"] }    # `json` là feature TÙY CHỌN
# TLS mặc định = rustls (cây phụ thuộc đã kiểm: không có openssl)
```

Thiếu feature `json`: `error[E0599]: no method named json found for struct Response` (đã chạy).

### 2.2 Client — dùng lại, đừng tạo mới mỗi lần [chạy]

`Client` giữ **connection pool** và cấu hình TLS bên trong; `Clone` rẻ (chia sẻ cùng pool) nên truyền thẳng vào `AppState`.

```rust
let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(30))            // TOÀN BỘ request (kết nối + gửi + đọc body)
    .connect_timeout(Duration::from_secs(3))     // chỉ giai đoạn kết nối
    .pool_max_idle_per_host(20)
    .build()?;                                    // Result — đừng .expect trong thư viện
```

Đo (200 request tuần tự tới server cục bộ, release):

```text
dùng lại một Client        :  16 ms
Client::new() mỗi request  : 523 ms      ← mỗi lần dựng lại pool/TLS config, mất kết nối keep-alive
```

(≈32× trên localhost không TLS; với TLS thật chênh lệch còn lớn hơn — *chưa đo*.) Java: `HttpClient` cũng nên là singleton.

**Timeout theo từng request** ghi đè timeout của Client: `client.get(url).timeout(Duration::from_millis(200))` — đo: `is_timeout() = true` sau đúng ≈200 ms dù Client đặt 10 s.

### 2.3 GET — `send()` thành công không có nghĩa HTTP 2xx [chạy]

```rust
let resp = client.get(&url)
    .header("User-Agent", "pdms/1.0")
    .send().await?;                    // Ok cả khi server trả 404/500!
let user = resp.error_for_status()?    // biến 4xx/5xx thành Err
    .json::<GitHubUser>().await?;
```

Bảng lỗi đã đo (mỗi dòng là một tình huống thật):

| Tình huống | Kết quả | Phân loại (`is_*`) |
|---|---|---|
| server trả 404 | `send()` = **Ok**, status 404 | — |
| 404 + `.error_for_status()` | `HTTP status client error (404 Not Found) for url (…)` | `is_status`, `status()=Some(404)` |
| 404 **bỏ qua** status rồi `.json::<Item>()` | `error decoding response body` | `is_decode` (**che mất** mã 404!) |
| body là HTML thay vì JSON | `error decoding response body` | `is_decode` |
| timeout 500 ms | `error sending request for url (…)` sau **502 ms** | `is_timeout` **và** `is_request` |
| kết nối bị từ chối | `error sending request for url (…)` | `is_connect` |
| URL sai (`"not a url"`) | `builder error` | không cờ nào bật |

> [!bug] Hai bẫy trong thông báo lỗi
> 1. Gọi `.json()` mà không kiểm status ⇒ lỗi hiện là "decode" dù nguyên nhân thật là 404/500. **Luôn `error_for_status()` (hoặc kiểm `resp.status()`) trước `.json()`.**
> 2. `Display` của lỗi kết nối chỉ nói *"error sending request"*; **nguyên nhân thật nằm ở chuỗi `source()`**: `error sending request → client error (Connect) → tcp connect error → Connection refused (os error 111)`. Khi log, in cả chuỗi (`{:#}` với `anyhow`, hoặc lặp `.source()`), không chỉ `e.to_string()`.

Bản cũ có `e.status().unwrap()` trong nhánh `error_for_status()` — an toàn ở đúng chỗ đó (lỗi chắc chắn có status) nhưng sẽ **panic** nếu bạn copy sang nhánh `send()`; dùng `e.status().map(|s| s.as_u16())`.

### 2.4 POST với JSON body

```rust
client.post("https://order-service/api/orders")
    .bearer_auth(&token)            // header Authorization: Bearer …
    .json(&request)                 // serde serialize + Content-Type: application/json
    .send().await?
    .error_for_status()?
    .json::<CreateOrderResponse>().await
    .map_err(Into::into)
```

Đã chạy: `POST /echo` với `{id:7, name:"hồ sơ"}` → trả đúng `{"id":7,"name":"hồ sơ"}` (UTF-8 giữ nguyên).

Khác cần biết (đo):
- **Redirect**: mặc định *tự theo* (307 → `/ok` rồi 200); tắt bằng `redirect(Policy::none())` (thấy `307`). Với API nội bộ nên tắt hoặc giới hạn để tránh bị chuyển hướng tới host lạ mang theo header.
- **Đọc body lớn**: `resp.chunk().await` đọc từng mảnh — đã đọc 5 MB và dừng sau ≈1,18 MB mà không nạp hết vào RAM. `resp.bytes()/text()/json()` nạp **toàn bộ**; với tải xuống lớn hoặc nguồn không tin cậy, hãy đọc theo chunk và tự giới hạn kích thước.

### 2.5 Retry — đúng và sai [chạy một phần]

Bản cũ:

```rust
match f().await {
    Ok(v) => return Ok(v),
    Err(e) if attempt < max_attempts => { attempt += 1; sleep(100 * 2^attempt).await; }
    Err(e) => return Err(e),
}
```

Vấn đề:
1. **Retry mọi lỗi** — kể cả 400/404/422 (vô ích, tăng tải) và 401/403.
2. `max_attempts = 3` ⇒ `attempt` đi 0→3 ⇒ **tối đa 4 lần gọi** (1 + 3 retry): đặt tên gây hiểu lầm.
3. Không **jitter**: nhiều client cùng backoff ⇒ dồn sóng thử lại ("thundering herd").
4. Không tôn trọng `Retry-After` (đo: server 429 gửi `retry-after: 3`).
5. **POST không idempotent** bị retry ⇒ có thể tạo **hai** đơn hàng nếu lần đầu thực ra đã thành công nhưng phản hồi bị mất/timeout.

Bản đúng (đã chạy phần phân loại: server trả 503 hai lần rồi 200 ⇒ **3 lần gọi**, 123 ms với backoff 40+80 ms):

```rust
fn retryable(e: &reqwest::Error) -> bool {
    e.is_timeout() || e.is_connect()
        || e.status().is_some_and(|s| s.is_server_error() || s == reqwest::StatusCode::TOO_MANY_REQUESTS)
}

async fn get_json_with_retry<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client, url: &str, max_tries: u32,
) -> Result<T, reqwest::Error> {
    let mut n = 0;
    loop {
        n += 1;
        let res = async { client.get(url).send().await?.error_for_status()?.json::<T>().await }.await;
        match res {
            Ok(v) => return Ok(v),
            Err(e) if n < max_tries && retryable(&e) => {
                let base = 20u64 * 2u64.pow(n);                         // 40, 80, 160…
                let jitter = fastrand::u64(0..=base / 2);               // thêm ngẫu nhiên
                tokio::time::sleep(Duration::from_millis(base + jitter)).await;
            }
            Err(e) => return Err(e),
        }
    }
}
```

Quy tắc: **chỉ tự động retry thao tác idempotent** (GET/PUT/DELETE), hoặc POST có **khóa idempotency** (`Idempotency-Key`) mà server hỗ trợ. Mức hạ tầng: dùng `tower::retry` hoặc crate `reqwest-middleware` *(chưa thử)* khi cần chính sách chung. `Fut` trong chữ ký cũ cần `Future` — từ **Edition 2024** `Future` đã nằm trong prelude, không cần `use std::future::Future` nữa.

---

## PHẦN 3 — JWT: AUTHENTICATION

### 3.1 Kiến trúc

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Axum (require_auth)
    participant H as Handler
    C->>A: GET /me  (Authorization: Bearer <JWT>)
    A->>A: verify(chữ ký, exp, iss, aud)
    alt hợp lệ
        A->>H: request + Extension<Claims>
        H-->>C: 200
    else thiếu/hết hạn/sai
        A-->>C: 401 + WWW-Authenticate: Bearer
    end
    Note over A,H: 403 = đã xác thực nhưng không đủ quyền (require_admin)
```

Spring: `JwtAuthenticationFilter` + `SecurityContextHolder` ↔ Axum: `from_fn_with_state(require_auth)` + `req.extensions_mut().insert(claims)`.

> [!warning] JWT **được ký, không được mã hóa**. Giải mã payload chỉ bằng `base64 -d` (đã chạy): `{"sub":42,"role":"admin","exp":1797879989,"iat":1797876389}`. **Không đặt dữ liệu nhạy cảm** (số CCCD, số tài khoản) vào claims.

### 3.2 Setup — `jsonwebtoken` 12

```toml
jsonwebtoken = { version = "12", features = ["aws_lc_rs"] }   # hoặc "rust_crypto"; BẮT BUỘC chọn đúng một
```

Theo README/CHANGELOG 12.0.0 (13/11/2026): chọn một backend mật mã (`aws_lc_rs` hoặc `rust_crypto`), nếu không bạn phải tự cung cấp `CryptoProvider`; `EncodingKey`/`DecodingKey` **từ chối khóa HMAC rỗng**.

```rust
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Claims {
    pub sub: String,      // user id dạng chuỗi (chuẩn JWT: "sub" là chuỗi)
    pub role: String,
    pub exp: u64,         // Unix giây
    pub iat: u64,
    pub iss: String,      // ai cấp:      "pdms-auth"
    pub aud: String,      // dành cho ai: "pdms-api"
}
```

Đo: `Claims { sub: i64, exp: usize }` (bản cũ) **vẫn** encode/decode được (`Ok(42)`), nhưng dùng `String`/`u64` để khớp chuẩn và các thư viện khác.

**Khóa:**

```rust
EncodingKey::from_secret(secret)?   // Result: Err(InvalidKeyFormat) nếu secret rỗng (đo; `.unwrap()` panic)
```

Secret lấy từ cấu hình/secret store ([[Rust-Zero-To-Hero/Bai-15-Config-Tracing-Testing|Bài 15]]), **không hard-code**, đủ dài (≥32 byte ngẫu nhiên cho HS256 — khuyến nghị chung, không đo). Với nhiều dịch vụ cùng xác thực, ưu tiên **bất đối xứng (RS256/ES256 + JWKS)**: dịch vụ chỉ cần khóa công khai *(chưa thử ở bài này)*.

### 3.3 Encode (Login)

```rust
pub fn issue(&self, sub: &str, role: &str, ttl_secs: u64) -> Result<String, AuthError> {
    let now = now_secs();
    encode(
        &Header::new(Algorithm::HS256),
        &Claims { sub: sub.into(), role: role.into(), exp: now + ttl_secs, iat: now,
                  iss: "pdms-auth".into(), aud: "pdms-api".into() },
        &self.enc,
    ).map_err(|_| AuthError::Internal)
}
```

Token đo được: **160–209 ký tự**, 3 phần phân cách `.`. Bản cũ dùng `chrono` + `checked_add_signed(...).unwrap()` và `Duration::hours(24)`: token sống **24 giờ** — quá dài cho access token (không thu hồi được, xem §3.7); thường 5–15 phút + refresh token.

### 3.4 Decode & Verify — những gì thực sự được kiểm [chạy]

```rust
pub fn new(secret: &[u8]) -> Result<Self, jsonwebtoken::errors::Error> {
    let mut v = Validation::new(Algorithm::HS256);   // CHỈ cho phép HS256
    v.set_issuer(&["pdms-auth"]);
    v.set_audience(&["pdms-api"]);
    v.set_required_spec_claims(&["exp", "sub", "iss", "aud"]);   // ← then chốt
    v.leeway = 5;
    Ok(Self { enc: EncodingKey::from_secret(secret)?, dec: DecodingKey::from_secret(secret)?, validation: v })
}
pub fn verify(&self, tok: &str) -> Result<Claims, AuthError> {
    use jsonwebtoken::errors::ErrorKind::*;
    decode::<Claims>(tok, &self.dec, &self.validation).map(|d| d.claims).map_err(|e| match e.kind() {
        ExpiredSignature => AuthError::Expired,
        _ => AuthError::Invalid,           // log e.kind() ở mức debug, ĐỪNG trả chi tiết cho client
    })
}
```

Bảng hành vi đã đo (`jsonwebtoken 12.0.0`):

| Token | Kết quả |
|---|---|
| hợp lệ | `Ok` |
| `exp` = now − 10 s, leeway mặc định | **`Ok`** (leeway mặc định **60 s**!) |
| `exp` = now − 61 s / − 1 giờ | `ExpiredSignature` |
| `exp` = now − 10 s, `leeway = 0` | `ExpiredSignature` |
| không có `exp`, mặc định | `MissingRequiredClaim("exp")` |
| không có `exp`, đã bỏ `required_spec_claims` + `validate_exp=false` | `Ok` (nguy hiểm: token **vĩnh viễn**) |
| sai secret | `InvalidSignature` |
| **sửa payload, giữ chữ ký cũ** (đổi role thành admin) | `InvalidSignature` |
| token HS256 nhưng `Validation::new(HS512)` | `InvalidAlgorithm` |
| chuỗi rác `abc` / chuỗi rỗng | `InvalidToken` |
| header `{"alg":"none"}` | lỗi JSON: `unknown variant none, expected one of HS256, HS384, …` (enum `Algorithm` **không có** `none`) |
| `aud` sai / `iss` sai | `InvalidAudience` / `InvalidIssuer` |
| token **không có** `aud`/`iss`, `Validation` đã `set_audience/issuer` | **`Ok`** ← lỗ hổng |
| …thêm `set_required_spec_claims(&["exp","aud","iss"])` | `MissingRequiredClaim("aud")` |
| token có `aud`, `Validation` không đặt audience | `InvalidAudience` |
| `nbf` tương lai, mặc định | **`Ok`** (`validate_nbf` mặc định `false`) |
| `nbf` tương lai, `validate_nbf = true` | `ImmatureSignature` |

> [!bug] Ba thứ dễ tin nhầm
> 1. **Leeway 60 s mặc định**: token vừa hết hạn 10 giây vẫn được chấp nhận. Muốn chặt, đặt `leeway` nhỏ (chấp nhận lệch đồng hồ giữa các máy) — chính vì thế mô hình trên đặt 5 s. Trong test end-to-end, token `ttl = 0` vẫn qua (`200`) vì leeway.
> 2. **`set_audience`/`set_issuer` chỉ kiểm khi claim *có mặt*.** Kẻ tấn công có chữ ký hợp lệ từ *dịch vụ khác dùng cùng secret* và không có `aud` sẽ lọt. Luôn liệt kê chúng trong `required_spec_claims`.
> 3. **`nbf` không được kiểm mặc định.**

Vì sao `Validation::new(Algorithm::HS256)` quan trọng: nó **cố định thuật toán chấp nhận**; thuật toán lấy từ header của token chỉ để *so khớp*, không để *quyết định* (chống tấn công đổi thuật toán). Đã đo: `alg=none` và HS512 đều bị từ chối.

Đọc header trước khi verify (chọn khóa theo `kid`, xoay khóa): `jsonwebtoken::decode_header(&token)?.kid` → `Some("key-2026-12")`.

### 3.5 Axum auth middleware — 401 vs 403 [chạy end-to-end]

```rust
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("thiếu token")] Missing, #[error("token hết hạn")] Expired,
    #[error("token không hợp lệ")] Invalid, #[error("không đủ quyền")] Forbidden,
    #[error("lỗi nội bộ")] Internal,
}
impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let (status, www) = match self {
            Self::Missing | Self::Expired | Self::Invalid => (StatusCode::UNAUTHORIZED, Some("Bearer")),
            Self::Forbidden => (StatusCode::FORBIDDEN, None),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, None),
        };
        let mut r = (status, self.to_string()).into_response();
        if let Some(s) = www { r.headers_mut().insert("www-authenticate", s.parse().unwrap()); }
        r
    }
}

async fn require_auth(State(st): State<AppState>, mut req: Request, next: Next) -> Result<Response, AuthError> {
    let h = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).ok_or(AuthError::Missing)?;
    let tok = h.strip_prefix("Bearer ").ok_or(AuthError::Invalid)?;
    req.extensions_mut().insert(st.keys.verify(tok)?);
    Ok(next.run(req).await)
}

async fn require_admin(Extension(c): Extension<Claims>, req: Request, next: Next) -> Result<Response, AuthError> {
    if c.role != "admin" { return Err(AuthError::Forbidden); }
    Ok(next.run(req).await)
}

let admin = Router::new().route("/admin", get(admin_only)).route_layer(middleware::from_fn(require_admin));
let prot  = Router::new().route("/me", get(me)).merge(admin)
              .route_layer(middleware::from_fn_with_state(st.clone(), require_auth));
```

(Router dùng `oneshot` để test, như Bài 10.) Kết quả đo:

```text
/me   không header          → 401  www-authenticate: Bearer   "thiếu token"
/me   Bearer <hợp lệ>       → 200  "sub=an role=staff"
/me   "bearer <token>"      → 401  "token không hợp lệ"        ← scheme viết thường bị từ chối
/me   token trần (không scheme) → 401
/me   Bearer abc            → 401
/me   token hết hạn 10 phút → 401  "token hết hạn"
/admin staff                → 403  "không đủ quyền"
/admin admin                → 200
/admin không token          → 401   (require_auth chạy TRƯỚC require_admin)
/nope (không có route)      → 404   (route_layer không bọc fallback)
```

- **401** = chưa xác thực (kèm `WWW-Authenticate`); **403** = đã xác thực nhưng không đủ quyền. Đừng trả 403 cho token hỏng.
- Thứ tự layer: lớp ngoài (`require_auth`) chạy trước lớp trong (`require_admin`) — xem Bài 11 §3 (đã đo). Dùng `route_layer` để 404 không bị biến thành 401.
- Theo đặc tả HTTP, tên scheme (`Bearer`) **không phân biệt hoa thường** (kiến thức chung, chưa đối chiếu RFC); code trên chỉ nhận `Bearer ` đúng hoa/thường — chấp nhận được cho client do bạn kiểm soát; nếu cần tuân thủ chặt, so sánh bỏ qua hoa thường.
- Không log token; chỉ log `sub` và kết quả.

### 3.6 Handler dùng claims

```rust
async fn get_profile(Extension(claims): Extension<Claims>, State(state): State<AppState>)
    -> Result<Json<UserProfile>, AppError>
{
    let id: i64 = claims.sub.parse().map_err(|_| AppError::Unauthorized)?;   // sub là chuỗi
    let user = state.user_repo.find_by_id(id).await?
        .ok_or(AppError::NotFound("User not found".into()))?;
    Ok(Json(UserProfile::from(user)))
}
```

Bẫy: `Extension<Claims>` **panic-free nhưng trả 500** nếu quên gắn middleware (Bài 10: thiếu Extension → 500). Phân quyền theo **vai trò trong claims** nhanh nhưng có thể lỗi thời (user bị hạ quyền vẫn giữ token cho tới `exp`); với thao tác nhạy cảm của PDMS, kiểm quyền hiện hành trong DB.

### 3.7 Những gì JWT không làm hộ

- **Không thu hồi được** token chưa hết hạn (stateless) ⇒ TTL ngắn + refresh token + danh sách thu hồi (Redis) cho trường hợp khẩn.
- **Không mã hóa**: xem §3.1.
- **Lưu trữ phía client** (cookie `HttpOnly`/`Secure`/`SameSite` vs `localStorage`) và CSRF là chủ đề riêng — *chưa trình bày ở bài này*.
- **Mật khẩu**: băm bằng thuật toán chuyên dụng (Argon2/bcrypt) — *chưa thử ở bài này*.

---

## 6. Hiệu năng — chỉ số liệu đã đo

> [!note] Bản cũ có bảng "Java vs Rust" với số tuyệt đối (µs/object, 50K vs 150–250K req/s, 100K vs 500K token/s, bytes/kết nối) **không có nguồn** → đã xóa. Dưới đây là toàn bộ những gì tôi **đã đo**, chỉ phía Rust, một luồng, release, máy 2 core.

```text
jsonwebtoken HS256, token ≈160 ký tự:
  decode (verify + parse claims) × 20.000 :  24,7 ms  → ≈1,2 µs/lần
  encode                         × 20.000 :  13,9 ms  → ≈0,7 µs/lần
reqwest, 200 GET tuần tự tới localhost:
  dùng lại Client       :  16 ms
  Client::new() mỗi lần : 523 ms
```

Ý nghĩa thực tế: xác thực JWT HS256 **không phải nút thắt** (so với một truy vấn DB cỡ mili-giây ở Bài 12). Bài học hiệu năng lớn nhất ở tầng tích hợp là **tái dùng `Client`**, **timeout hợp lý**, và **không `fetch_all`/`bytes()` dữ liệu lớn**. Muốn so sánh với Jackson/JJWT thì phải tự đo trên cùng máy, cùng payload, có warm-up JIT — bài này không làm.

---

## 7. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | `E0599 no method named json` (reqwest) | thiếu feature `json` | `features = ["json"]` |
| 2 | `missing field` / `invalid type: string "1"` | Serde không ép kiểu | `deserialize_with`/`serde_with`, hoặc sửa client |
| 3 | `data did not match any variant of untagged enum` | `untagged` lỗi chung | chuyển sang `tag`; hoặc thử parse từng kiểu để lấy lỗi chi tiết |
| 4 | lỗi serialize `cannot serialize tagged newtype variant` | `tag` + variant tuple kiểu số | đổi variant thành struct, hoặc dùng `tag`+`content` |
| 5 | tiền lệch 1 đơn vị | `(f*100.0) as i64` cắt cụt | `.round()`, hoặc số nguyên/chuỗi thập phân |
| 6 | ID 64-bit sai ở frontend | JS làm tròn qua 2^53 | gửi ID dạng chuỗi |
| 7 | `&str` trong struct lỗi `expected a borrowed string` | chuỗi có escape | `Cow<str>` + `#[serde(borrow)]` hoặc `String` |
| 8 | log chỉ thấy `error decoding response body` | gọi `.json()` mà quên kiểm status | `error_for_status()` trước `.json()` |
| 9 | log `error sending request` không rõ nguyên nhân | `Display` bỏ nguyên nhân | in cả chuỗi `source()` |
| 10 | tạo trùng đơn hàng | retry POST không idempotent | `Idempotency-Key`, hoặc không retry POST |
| 11 | token hết hạn vẫn được chấp nhận vài chục giây | `leeway` mặc định 60 s | đặt `leeway` nhỏ |
| 12 | token thiếu `aud`/`iss` vẫn qua | chỉ kiểm khi claim có mặt | `set_required_spec_claims` |
| 13 | panic/lỗi khởi động với JWT 12 | secret rỗng, hoặc chưa chọn backend | kiểm cấu hình; bật `aws_lc_rs`/`rust_crypto` |
| 14 | 401 cho cả route không tồn tại | dùng `.layer` thay vì `.route_layer` | `route_layer` |
| 15 | 500 ở handler dùng `Extension<Claims>` | route chưa gắn middleware | gắn `require_auth` cho router chứa nó |

---

## 8. Java ↔ Rust

| Java/Spring | Rust |
|---|---|
| Jackson `ObjectMapper` | `serde_json` + derive |
| `@JsonProperty/@JsonNaming` | `#[serde(rename/rename_all)]` |
| `@JsonUnwrapped` | `#[serde(flatten)]` |
| `@JsonTypeInfo(use=NAME, property="type")` | `#[serde(tag = "type")]` |
| `@JsonIgnoreProperties(ignoreUnknown=false)` | `#[serde(deny_unknown_fields)]` |
| `JsonNode` | `serde_json::Value` |
| `WebClient` / `HttpClient` | `reqwest::Client` |
| Resilience4j retry | tự viết có điều kiện / `tower::retry` |
| Spring Security JWT filter | `from_fn_with_state(require_auth)` |
| `SecurityContextHolder` | `req.extensions_mut()` + `Extension<Claims>` |
| 401/403 qua `AuthenticationEntryPoint` / `AccessDeniedHandler` | `AuthError::into_response` |

---

## 9. Bài tập

### Mức 1 — Nhớ
1. `#[serde(default)]` và `Option<T>` khác nhau thế nào khi trường thiếu?
2. `reqwest::send()` trả `Ok` cho HTTP 404 không? Làm sao biến nó thành lỗi?
3. 401 và 403 khác nhau thế nào?
4. JWT có mã hóa payload không?

### Mức 2 — Hiểu
5. Vì sao `(f * 100.0) as i64` cho 28 khi f = 0.29? Sửa thế nào, và cách *đúng hơn* là gì?
6. Vì sao `set_audience(&["pdms-api"])` chưa đủ để chặn token không có `aud`?
7. Vì sao `Validation::new(Algorithm::HS256)` là cố định thuật toán, và tấn công nào nó ngăn?
8. Vì sao không nên retry POST tạo đơn hàng một cách tự động?

### Mức 3 — Áp dụng (PDMS)
9. Viết client gọi một dịch vụ phê duyệt nội bộ: `Client` dùng chung trong `AppState`, timeout 3 s/10 s, `error_for_status`, retry chỉ GET/5xx/timeout với jitter, log cả chuỗi `source()`; kiểm thử bằng server `axum` giả trả 503 hai lần.
10. Hoàn thiện luồng `/login` (đọc user từ DB, so mật khẩu), `/refresh` (refresh token lưu Redis, xoay vòng), `/logout` (thu hồi) — viết test `oneshot` cho 401/403/200.
11. Thiết kế `Event` Kafka (Bài 14) dạng `tag = "type"` có `#[serde(alias)]` để nhận tên trường cũ, và test: payload cũ vẫn deserialize được.
12. Viết `serde_with`/module `with` cho `i64` ↔ chuỗi, và test round-trip với `9007199254740993`.

<details>
<summary>💡 Gợi ý</summary>

- (1) `Option<T>`: thiếu hoặc `null` → `None`; `default`: thiếu → giá trị `Default`, còn `null` vẫn **lỗi** với kiểu không-Option.
- (2) Có (`Ok`); `error_for_status()`.
- (5) Số thực nhị phân không biểu diễn chính xác 0.29; `as` cắt về 0; dùng `.round()` hoặc số nguyên/chuỗi thập phân.
- (6) Kiểm chỉ chạy khi claim có mặt; thêm vào `required_spec_claims`.
- (7) Thuật toán chấp nhận do server quyết định, không tin `alg` trong header; chặn đổi `alg` (kể cả `none`).
- (9) Dùng `AtomicUsize` đếm lần gọi trong handler giả như bài này; khẳng định số lần gọi = 3.
- (10) Refresh token: lưu hash + `jti` trong Redis, mỗi lần dùng thì thay token mới và vô hiệu hóa token cũ.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi dự đoán được Serde sẽ từ chối payload nào và đọc được lỗi.
- [ ] Không có số thực nào trong đường đi của tiền.
- [ ] Mọi lời gọi reqwest dùng `Client` chung, có timeout, kiểm status trước `.json()`.
- [ ] Retry của tôi chỉ áp dụng cho thao tác idempotent và có jitter.
- [ ] `Validation` của tôi cố định thuật toán, đặt `iss/aud`, **và** liệt kê chúng trong `required_spec_claims`.
- [ ] Tôi phân biệt đúng 401/403 và không đặt dữ liệu nhạy cảm trong JWT.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: State & Extractors]]
- [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11: Middleware, thứ tự layer, AppError]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx]]
- [[Rust-Zero-To-Hero/Bai-14-Kafka-rdkafka|Bài 14: Kafka (dùng Serde cho sự kiện)]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-PDMS]]


> [!bug] Đính chính trích dẫn chéo (22/12/2026)
> Ở ghi chú về thứ tự layer của `require_auth`/`require_admin`, bài viết dẫn "**Bài 11 §3 (đã đo)**". Trích dẫn đó **lệch mục**: thứ tự layer ngoài/trong được đo ở [[Rust-Zero-To-Hero/Bai-11-Axum-Middleware-Error|Bài 11 §1]] (`Router.layer(A).layer(B)` chạy B rồi A; `ServiceBuilder` chạy A rồi B), còn **§3.2** nói về `layer` vs `route_layer` (404 không bị đổi thành 401). Đọc "Bài 11 §3" trong bài này thành "**Bài 11 §1 và §3.2**".
