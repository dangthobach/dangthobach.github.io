---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, mongodb, document-database, bson, objectid, schema-design, schema-validation, data-modeling, learning]
aliases: [MongoDB BSON, mô hình tài liệu MongoDB, ObjectId, embed vs reference, MongoDB schema pattern, MongoDB schema validation]
---

# DOC-01 — MongoDB: mô hình tài liệu và BSON

> **Bài này dành cho ai?** Bạn vững mô hình quan hệ và PostgreSQL, đã dùng MongoDB qua driver hoặc Spring Data, nhưng chưa nhìn thấy một tài liệu thật sự nằm thế nào trên dây và trên đĩa, vì sao `{a:1,b:2}` khác `{b:2,a:1}`, và vì sao một mảng "cứ push thêm" lại là quả bom hẹn giờ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document (xem vị trí trong [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài mở đầu track DOC; các bài DOC-02 đến DOC-06 đi vào storage engine, replication, sharding, index và transaction.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một tài liệu BSON gồm những byte nào, và vì sao tìm một field là thao tác tuần tự?
> 2. 12 byte của ObjectId chứa gì, và nó **không** bảo đảm điều gì?
> 3. Giới hạn 16 MiB áp vào lúc nào: lúc thiết kế, lúc insert, hay lúc update?
> 4. Khi nào nhúng (embed), khi nào tham chiếu (reference), và ba câu hỏi nào quyết định?
> 5. `validationLevel: "strict"` có bảo đảm mọi tài liệu trong collection hợp lệ không?
> 6. Bài toán nào mô hình tài liệu thua mô hình quan hệ, và thua ở cơ chế nào?

> [!summary] TL;DR (7 dòng)
> 1. Tài liệu là một chuỗi byte **BSON**: `int32 độ dài` + dãy phần tử `(byte kiểu, tên field, giá trị)` + `0x00`. Không có bảng offset: đọc field thứ k phải đi qua k−1 field trước.
> 2. **Tên field nằm trong mọi tài liệu.** Schema sống trong dữ liệu, không sống trong catalog.
> 3. `_id` bắt buộc, duy nhất, bất biến, luôn là field đầu. ObjectId mặc định = 4 byte giây + 5 byte ngẫu nhiên theo tiến trình + 3 byte bộ đếm; nó **gần** tăng dần, không phải thứ tự toàn cục.
> 4. Một tài liệu tối đa **16 MiB**, và giới hạn này bị kiểm ở **mọi lần ghi**, kể cả `$push` thứ một triệu.
> 5. Đơn vị nguyên tử tự nhiên là **một tài liệu**. Thiết kế tốt là đặt bất biến nghiệp vụ gọn trong một tài liệu; embed là công cụ để làm việc đó.
> 6. Schema validation chạy **lúc ghi**, không hồi tố. Muốn bảo đảm toàn collection hợp lệ cần mức `constraint` (mới ở 9.0).
> 7. Mô hình tài liệu thua khi dữ liệu có **nhiều đường truy cập ngang hàng**, quan hệ nhiều–nhiều dày, hoặc bất biến trải trên nhiều thực thể.

---

## 0. Ẩn dụ: hồ sơ giấy trong bìa kẹp

Hình dung kho lưu trữ dùng **bìa hồ sơ**. Mỗi bìa chứa mọi giấy tờ của một vụ việc, mỗi tờ có nhãn dán tay ghi tên mục. Không có mẫu biểu chung: bìa nào dán nhãn nấy.

| Ở kho hồ sơ | Trong MongoDB |
|---|---|
| Một bìa hồ sơ | Một tài liệu BSON |
| Nhãn dán trên từng tờ | Tên field lặp lại trong mọi tài liệu |
| Muốn tìm tờ "địa chỉ" phải lật từ đầu bìa | Tìm field là quét tuần tự |
| Lấy cả bìa ra bàn trong một lần | Đọc một tài liệu = đọc mọi thứ nhúng trong nó |
| Sửa một tờ là thay cả bìa trên giá | Ghi là ghi phiên bản mới của cả tài liệu (xem mục 8.1) |
| Bìa dày quá không nhét vừa ngăn | Giới hạn 16 MiB |
| Phiếu "xem thêm bìa số 9" | Reference sang tài liệu khác |
| Quy định "bìa phải có tờ khai" kiểm ở cửa nhận | Schema validation lúc ghi |

So với PostgreSQL: bảng quan hệ giống **sổ cái kẻ sẵn cột**. Tên cột ghi một lần ở đầu sổ (catalog), mỗi dòng chỉ chứa giá trị.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành là **MongoDB 9.0** (9.0.0 ngày 2026-09-28; bản vá mới nhất trên trang release notes là 9.0.10 ngày 2026-12-16). Bộ chọn phiên bản của tài liệu liệt kê 9.0 (Current), 9.1 (Upcoming), 8.3, 8.0, 7.0. [D13]
> - Điểm mới liên quan bài này: mức validation `constraint` (9.0) [D7][D13]; hành động `errorAndLog` (8.1) [D8]; mọi BSON nhận vào đều được kiểm tra hợp lệ theo mặc định, `net.wireObjectCheck` bị deprecated (9.0) [D13]; time series collection lưu thành một namespace gồm các bucket nén (9.0) [D13].
> - Lab trong bài chạy trên **MongoDB 9.0.9** (bản dựng conda-forge, Linux x86_64) với PyMongo 4.20.3.

---

## 2. BSON ở mức byte

![[Database-Mastery/assets/dbm-doc-01-bson-muc-byte.svg]]

### 2.1 Văn phạm

Toàn bộ định dạng gói trong vài luật [D1]:

```
document ::= int32  e_list  0x00        -- int32 = tổng số byte, gồm cả chính nó và byte 0x00 cuối
e_list   ::= element e_list | ""
element  ::= type_byte  e_name  payload
e_name   ::= cstring                    -- byte bất kỳ khác 0x00, kết thúc bằng 0x00, KHÔNG có độ dài đứng trước
string   ::= int32  bytes  0x00         -- int32 đếm cả byte 0x00 cuối
```

Mọi số nhiều byte là **little-endian**. [D1]

Hình trên là kết quả thật của `bson.encode({a: 1, s: "hi", arr: [true, null]})`: 39 byte. Đọc theo từng dòng của hình là đọc đúng thứ tự byte.

### 2.2 Bảng kiểu thường gặp

| Byte kiểu | Kiểu | Payload | Ghi chú |
|---|---|---|---|
| `0x01` | double | 8 byte IEEE 754 | |
| `0x02` | string | int32 độ dài + UTF-8 + `00` | |
| `0x03` | document nhúng | một `document` hoàn chỉnh | có độ dài riêng |
| `0x04` | array | một `document` với tên field `"0"`, `"1"`, … | mảng **là** tài liệu có khoá số |
| `0x05` | binary | int32 độ dài + 1 byte subtype + dữ liệu | subtype 4 = UUID, 7 = cột nén, 9 = vector |
| `0x07` | ObjectId | 12 byte | |
| `0x08` | boolean | 1 byte | |
| `0x09` | UTC datetime | int64 mili-giây từ epoch | |
| `0x0A` | null | không có | |
| `0x10` | int32 | 4 byte | |
| `0x11` | timestamp | uint64: 4 byte thấp là số thứ tự, 4 byte cao là giây | dùng nội bộ (oplog) |
| `0x12` | int64 | 8 byte | |
| `0x13` | decimal128 | 16 byte | |
| `0xFF` / `0x7F` | min key / max key | không có | dùng làm biên trong so sánh |

Nguồn: [D1], [D2]. Kiểu `timestamp` khác `date`: tài liệu nói rõ nó dành cho dùng nội bộ, và `mongod` luôn so phần giây trước phần thứ tự. [D2]

### 2.3 Năm hệ quả của định dạng này

**(1) Không có bảng offset, nên truy cập field là tuần tự.** Để lấy field thứ k, bộ đọc phải nhảy qua k−1 phần tử trước. Phần tử có độ dài cố định hoặc có tiền tố độ dài thì nhảy được ngay, nhưng **tên field là cstring không có độ dài**, phải quét tới byte `00`. Độ phức tạp là O(số field đứng trước + tổng độ dài tên của chúng). Tiền tố độ dài của tài liệu con và mảng cho phép **bỏ qua cả cây con** trong O(1), đó là lý do BSON duyệt nhanh hơn JSON văn bản dù không gọn hơn.

**(2) Tên field trả tiền trong mọi tài liệu.** Lab: `{"customerShippingAddressLine1": "x"}` mã hoá thành 41 byte; `{"a": "x"}` thành 14 byte. Chênh 27 byte đúng bằng chênh lệch độ dài tên. PostgreSQL không trả chi phí này vì tên cột nằm trong catalog. Trên đĩa, nén khối của storage engine bù lại phần lớn (xem DOC-02), nhưng trong cache và trên dây thì tài liệu ở dạng **chưa nén**.

**(3) Mảng tốn thêm tên chỉ số.** Phần tử thứ 0 mang tên `"0"`, phần tử thứ 999 mang tên `"999"`. Lab: mảng 1 000 số int32 chiếm 8 903 byte cả tài liệu, tức khoảng 8,9 byte mỗi phần tử cho 4 byte dữ liệu. Truy cập `arr.500` vẫn là quét tuần tự từ phần tử 0.

**(4) Kiểu đi kèm từng giá trị, không đi kèm cột.** Cùng field `v` có thể là int32 ở tài liệu này và string ở tài liệu kia. Server có luật so sánh xuyên kiểu rõ ràng [D5]: thứ tự là MinKey < Null < **Số** (int, long, double, decimal coi như cùng nhóm, so theo giá trị) < String < Object < Array < BinData < ObjectId < Boolean < Date < Timestamp < Regex < … < MaxKey. Lab: `find({v: 1})` khớp `1` (int32), `1` (int64) và `1.0` (double), **không** khớp `"1"`.

**(5) So sánh hai object là so theo thứ tự field.** Luật so sánh object đi từng cặp theo thứ tự xuất hiện: kiểu, rồi tên, rồi giá trị. [D5] Hệ quả là `{a: 1, b: 1}` **không bằng** `{b: 1, a: 1}`. [D3] Đây là vấn đề hóc búa 8.2.

### 2.4 Server có giữ nguyên byte bạn gửi không?

Gần như có. Thứ tự field được giữ sau các lệnh ghi, với hai ngoại lệ: `_id` luôn bị đưa lên đầu, và `$rename` có thể đổi thứ tự. [D3] Lab: insert `{z: 1, _id: 5, a: 2}`, đọc lại được `_id, z, a`. Ngoài ra, các stage `$project`, `$addFields`, `$set`, `$unset` có thể sắp lại field trong kết quả, nên đừng dựa vào thứ tự field ở đầu ra của aggregation. [D3]

Tên field trùng nhau trong một tài liệu không được hỗ trợ; driver có thể âm thầm bỏ bớt hoặc ghi ra tài liệu không hợp lệ. Từ 6.1 có thể dò bằng `validate` với `full: true`. [D3]

---

## 3. `_id` và ObjectId

### 3.1 Luật của `_id`

- Bắt buộc với collection thường, **duy nhất** trong collection và **bất biến**; MongoDB tự tạo unique index trên nó. [D3]
- Có thể là bất kỳ kiểu BSON nào trừ array, regex và undefined. Một tài liệu con cũng hợp lệ, ví dụ `_id: {tenant: 7, order: 1001}`. [D3]
- Nếu bạn không gửi `_id`, **driver** sinh ObjectId ở phía client, kể cả với upsert. [D2][D3] Hệ quả: ứng dụng biết khoá trước khi server trả lời, và lệnh insert có thể retry an toàn vì lần hai đụng unique index.

### 3.2 Cấu trúc ObjectId

12 byte gồm [D2]:

| Byte | Nội dung | Endian |
|---|---|---|
| 0–3 | Giây kể từ Unix epoch lúc tạo | big-endian |
| 4–8 | Giá trị ngẫu nhiên, sinh **một lần cho mỗi tiến trình client** | — |
| 9–11 | Bộ đếm tăng dần, khởi tạo ngẫu nhiên, đặt lại khi tiến trình khởi động lại | big-endian |

Phần thời gian và bộ đếm dùng big-endian (ngược với phần còn lại của BSON) để **so sánh byte từ trái sang phải cho đúng thứ tự thời gian**. [D2] Lab: hai ObjectId tạo liên tiếp trong cùng tiến trình là `6b2bc9c6 fb77d2fa43 d0b557` và `6b2bc9c6 fb77d2fa43 d0b558`: cùng giây, cùng 5 byte ngẫu nhiên, bộ đếm hơn nhau đúng 1. Bốn byte đầu `0x6b2bc9c6` = 1798031814 giây = 2026-12-23 13:16:54 UTC.

### 3.3 Điều ObjectId **không** bảo đảm

- **Không phải thứ tự toàn cục.** Độ phân giải thời gian là một giây và đồng hồ là của **máy client**. Hai client khác nhau trong cùng một giây được sắp theo 5 byte ngẫu nhiên, không theo thứ tự ghi thật. Client lệch đồng hồ sinh ra `_id` "trong quá khứ".
- **Không bí mật.** Ai có `_id` đều đọc được thời điểm tạo, và đoán được các `_id` lân cận trong cùng tiến trình. Đừng dùng ObjectId trần làm token truy cập.
- **Gần đơn điệu** có giá ở hai nơi: mọi insert dồn về mép phải của B-tree `_id` (tốt cho cache, xấu nếu bạn mong ghi rải đều), và nếu dùng làm shard key ranged thì mọi insert dồn về một shard. [D4] Chi tiết ở DOC-04.

---

## 4. Các giới hạn cứng và vì sao chúng tồn tại

| Giới hạn | Giá trị | Nguồn |
|---|---|---|
| Kích thước một tài liệu BSON | 16 MiB (16 777 216 byte) | [D3][D4], lab |
| Độ sâu lồng nhau | 100 mức theo tài liệu | [D4]; lab cho số khác, xem dưới |
| Số index mỗi collection | 64 | [D4] |
| Số field trong compound index | 32 | [D4] |
| Số thao tác trong một lô ghi | 100 000 | [D4], lab (`maxWriteBatchSize`) |
| Kích thước một message trên dây | 48 000 000 byte | lab (`hello.maxMessageSizeBytes`) |

**16 MiB là trần của đơn vị nguyên tử.** Một tài liệu được đọc, ghi, nhân bản và đặt vào cache như một khối liền. Trần này giữ cho không một khối nào chiếm quá nhiều RAM hay băng thông. ◇ Dữ liệu lớn hơn dùng GridFS, tức là chia thành nhiều tài liệu chunk. [D3]

**Giới hạn được kiểm ở mọi lần ghi.** Lab: insert tài liệu 16 777 238 byte bị từ chối với mã 10334 và thông báo nêu rõ kích thước thật và trần. Quan trọng hơn: tài liệu đang 15 MiB, `$push` thêm 1 MiB, bị từ chối cũng với mã 10334, thông báo rằng tài liệu **sau** update vượt 16 777 216. Lỗi này xuất hiện ở production nhiều tháng sau khi thiết kế, đúng trên các tài liệu "nóng" nhất.

> [!warning] Tài liệu và thực nghiệm lệch nhau về độ sâu lồng
> Trang giới hạn ghi tối đa 100 mức lồng. [D4] Trên 9.0.9, tôi insert được tài liệu lồng **180 mức**; mức 181 bị từ chối với thông báo vượt 180 mức. Tham số `maxBSONDepth` trên server đó trả về 200. Kết luận thực dụng: coi 100 là giới hạn được hỗ trợ theo tài liệu, đừng thiết kế dựa vào con số quan sát được.

---

## 5. Embed hay reference

![[Database-Mastery/assets/dbm-doc-01-embed-vs-reference.svg]]

### 5.1 Vì sao lựa chọn này quan trọng hơn ở MongoDB

Trong PostgreSQL bạn chuẩn hoá trước rồi để join và transaction lo phần còn lại; cả hai đều rẻ và là đường chính. Trong MongoDB:

- **Đọc:** một tài liệu = một lần tra B-tree. Dữ liệu nhúng đi kèm miễn phí. Dữ liệu tham chiếu tốn thêm một lần tra cho mỗi tham chiếu, hoặc một `$lookup` (DOC-05).
- **Ghi:** một lần ghi vào một tài liệu là nguyên tử mà không cần gì thêm. Ghi vào hai tài liệu muốn nguyên tử phải dùng transaction đa tài liệu (DOC-06), có chi phí và giới hạn riêng.

Tài liệu chính thức nêu đúng ba lợi ích của embed: đọc nhanh hơn, lấy dữ liệu liên quan trong một thao tác, và cập nhật dữ liệu liên quan trong **một lần ghi nguyên tử**. [D9] Hai giá phải trả được nêu: tài liệu phải dưới 16 MiB, và mô hình nhúng là phi chuẩn hoá nên dữ liệu bị nhân bản. [D9]

### 5.2 Ba câu hỏi quyết định

1. **Có luôn đọc cùng nhau không?** Embed khi con được xem trong ngữ cảnh của cha ("contains", một–nhiều mà con thuộc về cha). [D9] Nếu thường chỉ cần một phần nhỏ của nhóm, gộp lại không giúp gì. [D9]
2. **Phía "nhiều" có trần không?** Dòng hàng của một đơn: có trần tự nhiên. Bình luận của một bài viết, sự kiện của một thiết bị: không. Mảng không trần là anti-pattern đầu tiên trong danh sách chính thức, vì vượt giới hạn kích thước và làm giảm hiệu năng index. [D12]
3. **Bất biến nghiệp vụ nằm ở đâu?** "Tổng tiền bằng tổng các dòng" nằm gọn trong một đơn: embed, mọi cập nhật là nguyên tử. "Tồn kho không âm trên mọi đơn" trải trên nhiều tài liệu: embed không cứu được.

### 5.3 Dạng lai: extended reference và subset ◇

Hai dạng trung gian hay dùng (tên gọi theo loạt bài *Building with Patterns* của MongoDB, tôi chưa mở lại trong đợt này):

- **Extended reference:** tham chiếu kèm bản sao vài field hay đọc, ví dụ `customer: {id: 7, name: "An"}` trong đơn hàng. Đọc đơn không cần tra khách. Giá: `name` giờ có nhiều bản sao.
- **Subset:** nhúng N phần tử gần nhất (10 đánh giá mới), phần còn lại ở collection riêng.

Cả hai đều biến một phép join lúc đọc thành một nghĩa vụ đồng bộ lúc ghi. Xem vấn đề 8.5.

---

## 6. Các schema pattern

Tài liệu hiện hành nhóm các pattern thành sáu mục [D10]:

| Nhóm | Pattern | Ý tưởng | Giá phải trả |
|---|---|---|---|
| Computed values | Computed; Approximation ◇ | Tính sẵn tổng, đếm, trung bình lúc ghi để lúc đọc có ngay | Mỗi lần ghi tốn thêm; số liệu có thể trễ hoặc xấp xỉ |
| Group data | **Bucket**; **Outlier**; Attribute ◇; Subset ◇ | Gom chuỗi dài thành khối; tách ngoại lệ khỏi số đông | Kích thước bucket phải có trần; code hai nhánh |
| Polymorphic | Polymorphic | Nhiều dạng tài liệu trong một collection, phân biệt bằng field kiểu | Mọi truy vấn và index phải tính tới field kiểu |
| Versioning | Schema versioning; Document versioning | Ghi `schema_version` trong tài liệu để nhiều phiên bản cùng tồn tại | Code đọc phải hiểu mọi phiên bản còn sống |
| Archive | Archive | Chuyển dữ liệu cũ ra nơi khác | Truy vấn xuyên hai nơi phức tạp hơn |
| Single collection | Single collection | Nhiều loại tài liệu liên quan trong một collection, nối bằng tham chiếu | Cần quy ước khoá chặt chẽ |

![[Database-Mastery/assets/dbm-doc-01-bucket-outlier.svg]]

**Bucket** gom một chuỗi lớn thành các chuỗi nhỏ; tài liệu chính thức lấy ví dụ phân trang đánh giá sản phẩm, và ghi rằng time series collection áp dụng bucket tự động. [D11] Từ 9.0, time series collection được lưu thành một namespace gồm các bucket nén. [D13]

**Outlier** tách các giá trị ngoại lệ của một chuỗi để chúng không làm xáo trộn các tài liệu điển hình; ví dụ là cuốn sách nổi tiếng có quá nhiều đánh giá, được tách sang các tài liệu riêng. [D11] Cờ `has_overflow` trong hình là quy ước phổ biến để ứng dụng biết phải đọc thêm. ◇

**Schema versioning** đáng chú ý với người đến từ PostgreSQL: không có `ALTER TABLE` đồng bộ. "Migration" là một quá trình **lười**: code mới đọc được cả v1 và v2, ghi ra v2, và một job nền (hoặc không bao giờ) nâng các tài liệu v1 còn lại. Schema là thuộc tính của **từng tài liệu**, không phải của collection.

---

## 7. Schema validation

### 7.1 Cơ chế

Validator là một biểu thức truy vấn (thường là `$jsonSchema`) gắn vào collection. Mỗi lần insert hoặc update, server đánh giá tài liệu **kết quả** theo biểu thức đó. [D6] Hai núm điều chỉnh:

| `validationLevel` | Insert | Update tài liệu đang hợp lệ | Update tài liệu đang **không** hợp lệ | Tài liệu cũ không hợp lệ |
|---|---|---|---|---|
| `strict` (mặc định) | kiểm | kiểm | kiểm: thất bại cho tới khi sửa xong | **được phép tồn tại** |
| `moderate` | kiểm | kiểm | không bắt buộc qua kiểm | được phép tồn tại |
| `constraint` (9.0) | kiểm | kiểm | — | **không được tồn tại** |

Nguồn: [D7].

| `validationAction` | Hành vi |
|---|---|
| `error` (mặc định) | Từ chối lệnh ghi |
| `warn` | Cho ghi, ghi cảnh báo vào log (id 20294) |
| `errorAndLog` (8.1) | Từ chối và ghi log; đang dùng giá trị này thì không hạ cấp được về bản cũ hơn |

Nguồn: [D8].

### 7.2 `constraint`: lần đầu MongoDB có bảo đảm kiểu CHECK

Với `strict`, việc thêm validator **không** quét dữ liệu cũ; tài liệu không hợp lệ có sẵn vẫn nằm đó. [D7] Mức `constraint` thêm bảo đảm toàn cục: collection chỉ chứa tài liệu thoả luật. Đổi lại [D7]:

- `validationAction` phải là `error` hoặc `errorAndLog`.
- Không sửa được validator khi đang ở `constraint`; phải hạ về `strict`, sửa, rồi nâng lại.
- Không bypass được validation.
- Nâng một collection có sẵn là thủ tục ba bước: (1) đặt `strict`; (2) `collMod` với `prepareConstraintValidationLevel: true`, từ đó chặn bypass và chặn sửa validator; (3) `collMod` đặt `validationLevel: "constraint"`. Bước 3 **quét mọi tài liệu** và thất bại nếu có tài liệu vi phạm.

So với PostgreSQL: `strict` giống `ADD CONSTRAINT … NOT VALID` (chỉ áp cho ghi mới), còn bước nâng lên `constraint` giống `VALIDATE CONSTRAINT`. Khác biệt lớn còn lại: validator chỉ nhìn **một tài liệu**. Không có khoá ngoại, không có ràng buộc xuyên tài liệu; duy nhất tính duy nhất thì dùng unique index.

---

## 8. Những vấn đề hóc búa

### 8.1 Mảng không trần: mỗi `$push` tốn theo kích thước cả tài liệu

**Hiện tượng.** Một tài liệu "phòng chat" hoặc "lịch sử thiết bị" có mảng cứ dài ra. Ban đầu mọi thứ nhanh. Vài tháng sau, ghi vào đúng các tài liệu hoạt động nhiều nhất chậm dần, replica lag tăng, rồi một ngày lệnh ghi lỗi 10334.

**Nguyên nhân.** Tài liệu là một khối byte liền, không có bảng offset. Thêm một phần tử vào cuối mảng nghĩa là server đọc tài liệu, dựng phiên bản mới và ghi phiên bản đó. Chi phí CPU và bộ nhớ của **mỗi** lần cập nhật tỷ lệ với kích thước tài liệu, không tỷ lệ với kích thước thay đổi. ◇ Cơ chế chi tiết ở tầng storage (update chain, delta) thuộc DOC-02; ở đây chỉ dựa vào số đo.

**Đo.** Lab trên 9.0.9, cùng một lệnh `$push` một phần tử khoảng 120 byte, 200 lần:

| Tài liệu đích | Kích thước | 200 lần `$push` | Mỗi lần |
|---|---|---|---|
| Mảng rỗng | vài chục byte | 189 ms | ~0,9 ms |
| Mảng 60 000 phần tử | 7,7 MiB | 17 299 ms | ~86 ms |

Chênh khoảng **90 lần** cho cùng một thay đổi logic. Tổng chi phí để xây một mảng n phần tử bằng n lần `$push` vì thế là O(n²).

**Hệ thống xử lý đến đâu.** Không có cơ chế tự chia tài liệu. Trần 16 MiB là hàng rào cuối, và nó biểu hiện thành lỗi ghi.

**Phát hiện.** `$bsonSize` trong aggregation cho kích thước từng tài liệu: tìm phân vị cao và giá trị lớn nhất, theo dõi theo thời gian. Bất kỳ mảng nào mà bạn không viết ra được con số trần đều là ứng viên.

**Xử lý.** Bucket theo thời gian hoặc theo số lượng (mỗi bucket tối đa N phần tử, bucket mới khi đầy); subset (giữ N phần tử mới nhất bằng `$push` kèm `$slice`); hoặc đưa hẳn phía "nhiều" ra collection riêng.

### 8.2 Bằng nhau theo object phụ thuộc thứ tự field

**Hiện tượng.** `find({addr: {zip: "100", city: "HN"}})` không trả về tài liệu có `addr: {city: "HN", zip: "100"}`.

**Nguyên nhân.** So khớp bằng trên cả một tài liệu con là so sánh BSON theo thứ tự cặp (kiểu, tên, giá trị). [D5] Hai object cùng nội dung nhưng khác thứ tự field là hai giá trị khác nhau. [D3] Lab: cùng thứ tự khớp 1 tài liệu, đảo thứ tự khớp 0, còn truy vấn dot notation `{"addr.zip": "100", "addr.city": "HN"}` khớp 1.

**Vì sao khó thấy.** Nhiều ngôn ngữ dùng map không có thứ tự; hai service viết cùng một object bằng hai thư viện có thể sinh hai thứ tự. Lỗi nặng nhất khi object làm `_id` hoặc nằm trong unique index: `{tenant: 7, order: 1}` và `{order: 1, tenant: 7}` là **hai khoá khác nhau**, cả hai cùng insert được.

**Xử lý.** Truy vấn bằng dot notation trên từng field. Với `_id` dạng object: cố định thứ tự field ở một chỗ duy nhất trong code (một lớp khoá), hoặc dùng chuỗi ghép.

### 8.3 Kiểu số: bốn kiểu, một nhóm so sánh, và tiền tệ

**Hiện tượng.** Validator yêu cầu `total` là `int`, `long` hoặc `decimal`; ứng dụng gửi `12.5` và bị từ chối. Hoặc ngược lại, không có validator, và tổng tiền lệch vài phần nghìn sau một thời gian.

**Nguyên nhân.** BSON có int32, int64, double, decimal128 là bốn kiểu riêng với bốn byte kiểu riêng. [D1] Khi **so sánh và sắp xếp**, chúng thuộc một nhóm và so theo giá trị. [D5] Khi **lưu**, kiểu do driver quyết định từ kiểu của ngôn ngữ: một số thực của ngôn ngữ thành double 8 byte nhị phân, không biểu diễn chính xác phần lớn số thập phân. Lab: `{v: 1}` 12 byte, `{v: Int64(1)}` 16 byte, `{v: 1.0}` 16 byte, `{v: Decimal128("1")}` 24 byte; lỗi validation trả về `consideredType: "double"`.

**Điều kiện biên.** `find({v: 1})` khớp cả ba kiểu số nhưng không khớp chuỗi `"1"` (lab). Dữ liệu nhập từ CSV hay JSON lỏng lẻo dễ tạo collection mà cùng một field vừa là số vừa là chuỗi; truy vấn khoảng `{$gt: 0}` khi đó âm thầm bỏ qua mọi tài liệu kiểu chuỗi.

**Xử lý.** Tiền tệ: decimal128, hoặc số nguyên đơn vị nhỏ nhất. Dùng validator với `bsonType` để chặn kiểu sai ngay cửa vào. Kiểm kê kiểu hiện có bằng `$group` theo `{$type: "$field"}`.

### 8.4 ObjectId "tăng dần" không phải là thứ tự ghi

**Hiện tượng.** Phân trang hoặc đồng bộ tăng dần theo `_id > lastSeen` thỉnh thoảng **bỏ sót** tài liệu.

**Nguyên nhân.** `_id` sinh ở client lúc *bắt đầu* tạo tài liệu; thứ tự commit trên server là chuyện khác. Client A sinh `_id` nhỏ hơn nhưng ghi tới server sau client B. Người đọc quét tới `_id` của B, ghi nhớ mốc, rồi tài liệu của A mới xuất hiện **phía sau** mốc. Thêm vào đó là độ phân giải một giây và lệch đồng hồ giữa các client (mục 3.3).

**Xử lý.** Cần thứ tự thay đổi thật thì dùng change stream (dựa trên oplog, DOC-03). Cần phân trang ổn định thì chấp nhận một khoảng trễ an toàn (chỉ đọc tới `now − vài giây`), hoặc dùng một số thứ tự do server cấp trong cùng lệnh ghi.

### 8.5 Phi chuẩn hoá: join lúc đọc đổi thành nghĩa vụ lúc ghi

**Hiện tượng.** Tên khách hàng được chép vào mọi đơn hàng. Khách đổi tên. Một số màn hình hiện tên cũ, một số hiện tên mới.

**Nguyên nhân.** Mỗi bản sao là một lời hứa đồng bộ. Cập nhật N tài liệu không nguyên tử trừ khi bọc trong transaction, và transaction có trần thời gian (mặc định 60 giây [D4]) nên không bọc nổi việc sửa hàng triệu đơn. Trong mô hình quan hệ, tên chỉ có một bản và join lúc đọc luôn thấy giá trị hiện hành.

**Cách nghĩ đúng.** Phân loại từng field được chép:

| Loại | Ví dụ | Xử lý |
|---|---|---|
| Ảnh chụp có chủ đích | Giá và địa chỉ giao hàng tại thời điểm đặt | Chép là **đúng**; không bao giờ đồng bộ lại |
| Bản sao chấp nhận trễ | Tên hiển thị, avatar | Cập nhật nền qua change stream; ghi rõ độ trễ chấp nhận |
| Phải luôn hiện hành | Số dư, hạn mức, trạng thái khoá tài khoản | **Không chép**; tham chiếu và đọc từ nguồn |

### 8.6 Validator không hồi tố

**Hiện tượng.** Collection có validator `strict`, nhưng báo cáo vẫn gặp tài liệu thiếu field bắt buộc.

**Nguyên nhân.** Ba đường lọt: (a) tài liệu tồn tại trước khi có validator; `strict` không quét dữ liệu cũ [D7]; (b) ghi với `bypassDocumentValidation`; (c) validator từng ở `warn` hoặc `moderate`. Lab: tài liệu không hợp lệ chèn bằng bypass; dưới `strict`, update nó lỗi 121; đổi sang `moderate`, cùng update đó thành công.

**Phát hiện.** Truy vấn phủ định chính validator: `find({$nor: [{$jsonSchema: …}]})`. Lab trả về đúng tài liệu vi phạm.

**Xử lý.** Dọn dữ liệu rồi nâng lên `constraint`. Lab trên 9.0.9: khi còn một tài liệu vi phạm, bước nâng thất bại với mã 12370902 và thông báo nêu `_id` của tài liệu vi phạm đầu tiên kèm sẵn câu truy vấn để tìm phần còn lại; sau khi xoá tài liệu đó, nâng thành công, và insert kèm bypass bị từ chối. Nhớ rằng bước nâng quét toàn bộ collection. [D7]

---

## 9. Khi mô hình tài liệu thua relational

Mô hình tài liệu tối ưu cho **một đường truy cập chính**: lấy một aggregate theo khoá. Nó thua khi:

1. **Nhiều đường truy cập ngang hàng.** Cùng dữ liệu cần đọc theo khách, theo sản phẩm, theo kho, theo ngày với trọng số như nhau. Embed theo chiều nào cũng làm các chiều kia phải quét hoặc phải nhân bản. Bảng chuẩn hoá cộng index và join phục vụ mọi chiều từ một bản dữ liệu.
2. **Quan hệ nhiều–nhiều dày và hay đổi.** Sinh viên–lớp học, người dùng–nhóm–quyền. Không có "cha" tự nhiên; mảng tham chiếu hai đầu phải giữ đồng bộ bằng tay.
3. **Bất biến xuyên thực thể.** Chuyển khoản giữa hai tài khoản, tồn kho không âm trên nhiều đơn. Làm được bằng transaction đa tài liệu, nhưng khi đó bạn dùng MongoDB như một RDBMS mà thiếu khoá ngoại và CHECK xuyên bảng.
4. **Truy vấn ad-hoc chưa biết trước.** Schema tài liệu được thiết kế **theo truy vấn**. Câu hỏi mới thường đòi `$lookup` nhiều tầng hoặc `$unwind` mảng lớn.
5. **Cần toàn vẹn tham chiếu.** Không có khoá ngoại: xoá khách hàng không chặn, không cascade; tham chiếu mồ côi là việc của ứng dụng.

Và nó thắng khi aggregate tự chứa, hình dạng dữ liệu thay đổi theo từng bản ghi, và đường đọc chính là "lấy cả cụm theo khoá".

---

## 10. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **MongoDB 9.0.9** (standalone, cấu hình mặc định, bản conda-forge) với **PyMongo 4.20.3**, Python 3.13. Thời gian đo trên máy sandbox, chỉ có ý nghĩa tương đối.

### Lab 1 — Nhìn byte BSON

```python
import bson
from bson.son import SON
b = bson.encode(SON([("a", 1), ("s", "hi"), ("arr", [True, None])]))
print(len(b), b.hex(" "))
# 39  27 00 00 00 10 61 00 01 00 00 00 02 73 00 03 00 00 00 68 69 00
#     04 61 72 72 00 0c 00 00 00 08 30 00 01 0a 31 00 00 00
```

### Lab 2 — Mổ một ObjectId

```python
from bson import ObjectId
o = ObjectId(); b = o.binary
print(o, int.from_bytes(b[:4], "big"), b[4:9].hex(), int.from_bytes(b[9:], "big"), o.generation_time)
```

Quan sát: hai ObjectId liên tiếp giống nhau 9 byte đầu, bộ đếm hơn nhau 1.

### Lab 3 — Thứ tự field và so sánh kiểu

```python
db.t.insert_one(SON([("z", 1), ("_id", 5), ("a", 2)]))
list(db.t.find_one({"_id": 5}))                                    # ['_id', 'z', 'a']
db.t.insert_one({"_id": 6, "addr": SON([("city", "HN"), ("zip", "100")])})
db.t.count_documents({"addr": SON([("zip", "100"), ("city", "HN")])})   # 0
db.t.count_documents({"addr.zip": "100", "addr.city": "HN"})            # 1
```

### Lab 4 — Trần 16 MiB lúc update

```python
db.big2.insert_one({"_id": 1, "a": ["y" * 1024 * 1024] * 15})
db.big2.update_one({"_id": 1}, {"$push": {"a": "y" * 1024 * 1024}})
# WriteError code 10334: Resulting document after update is larger than 16777216
```

### Lab 5 — Chi phí `$push` theo kích thước tài liệu

```python
db.g.insert_one({"_id": "small", "a": []})
db.g.insert_one({"_id": "big", "a": [{"i": i, "pad": "p" * 100} for i in range(60000)]})
for k in ("small", "big"):
    t = time.perf_counter()
    for i in range(200):
        db.g.update_one({"_id": k}, {"$push": {"a": {"i": i, "pad": "p" * 100}}})
    print(k, time.perf_counter() - t)        # small 0.19 s, big 17.3 s
```

### Lab 6 — Validation từ `strict` tới `constraint`

```python
schema = {"bsonType": "object", "required": ["total", "status"], "properties": {
    "total": {"bsonType": ["int", "long", "decimal"], "minimum": 0},
    "status": {"enum": ["NEW", "PAID", "CANCELLED"]}}}
db.create_collection("orders", validator={"$jsonSchema": schema})
db.orders.insert_one({"total": 12.5, "status": "NEW"})          # lỗi 121, consideredType: double
db.orders.insert_one({"_id": 2, "total": -5, "status": "???"}, bypass_document_validation=True)
db.orders.update_one({"_id": 2}, {"$set": {"note": "x"}})       # strict: lỗi 121
db.command("collMod", "orders", validationLevel="moderate")
db.orders.update_one({"_id": 2}, {"$set": {"note": "x"}})       # moderate: thành công
list(db.orders.find({"$nor": [{"$jsonSchema": schema}]}))       # trả về _id 2
db.command("collMod", "orders", validationLevel="strict")
db.command("collMod", "orders", prepareConstraintValidationLevel=True)
db.command("collMod", "orders", validationLevel="constraint", validationAction="error")
# lỗi 12370902: còn tài liệu không thoả validator, nêu _id: 2
db.orders.delete_one({"_id": 2})
db.command("collMod", "orders", validationLevel="constraint", validationAction="error")   # ok
```

Một chi tiết quan sát được: `listCollections` ngay sau khi tạo chỉ trả `validator` trong `options`, không in `validationLevel`/`validationAction` khi chúng ở mặc định.

---

## 11. Hiểu lầm thường gặp

> [!question]- "MongoDB là schemaless"
> Schema không biến mất; nó chuyển từ catalog vào từng tài liệu và vào code ứng dụng. Mọi tài liệu mang tên field và kiểu của chính nó. Muốn server cưỡng chế thì có validator, và từ 9.0 có mức `constraint` bảo đảm toàn collection. [D7]

> [!question]- "BSON là JSON nhị phân nên nhỏ hơn JSON"
> Không nhất thiết. Số nguyên nhỏ tốn 4 byte, mảng tốn thêm tên chỉ số, mọi string có tiền tố 4 byte. BSON được thiết kế để **duyệt và bỏ qua nhanh** nhờ tiền tố độ dài, và để có kiểu phong phú hơn (date, int64, decimal, binary), không phải để gọn. [D1]

> [!question]- "ObjectId cho biết thứ tự insert"
> Nó cho biết gần đúng thời điểm **client** tạo giá trị, độ phân giải một giây. Thứ tự giữa các tiến trình trong cùng một giây là ngẫu nhiên, và thứ tự commit trên server có thể khác. [D2]

> [!question]- "Embed luôn nhanh hơn"
> Nhanh hơn cho đường đọc lấy cả cụm. Chậm hơn khi chỉ cần một phần nhỏ (vẫn phải nạp cả tài liệu), và mỗi lần ghi tốn theo kích thước cả tài liệu (lab 5).

> [!question]- "Validator `strict` nghĩa là dữ liệu sạch"
> `strict` chỉ kiểm lệnh ghi từ lúc nó được bật; tài liệu cũ không hợp lệ vẫn tồn tại, và bypass vẫn dùng được. Chỉ `constraint` loại trừ cả hai. [D7]

> [!question]- "Giới hạn lồng nhau là 100, chắc chắn"
> Tài liệu ghi 100. [D4] Bản 9.0.9 tôi thử nhận tới 180. Con số được hỗ trợ là con số trong tài liệu.

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Tài liệu có 200 field ở mức gốc. Đọc field cuối cùng tốn gì so với field đầu?
> Bộ đọc phải đi qua 199 phần tử trước: với mỗi phần tử, quét tên tới byte `00` rồi nhảy qua payload (O(1) nhờ độ dài cố định hoặc tiền tố độ dài). Chi phí tuyến tính theo số field và tổng độ dài tên. Field hay đọc nên đặt gần đầu chỉ có ý nghĩa ở mức vi mô; điều quan trọng hơn là đừng để tài liệu có hàng nghìn field mức gốc.

> [!question]- Câu 2. `_id: {tenant: 7, order: 1}` đã tồn tại. Insert `_id: {order: 1, tenant: 7}` có bị trùng khoá không?
> Không. Hai object khác thứ tự field là hai giá trị BSON khác nhau, nên unique index coi là hai khoá. Phải cố định thứ tự field khi dựng khoá.

> [!question]- Câu 3. Vì sao phần thời gian của ObjectId dùng big-endian trong khi BSON là little-endian?
> Để so sánh byte từ trái sang phải (cách B-tree so khoá nhị phân) cho đúng thứ tự thời gian: byte có trọng số cao nhất đứng trước.

> [!question]- Câu 4. Tài liệu 12 MiB, mỗi ngày `$push` thêm 100 KiB. Chuyện gì xảy ra và khi nào?
> Khoảng ngày thứ 40 tài liệu chạm 16 MiB và lệnh ghi lỗi 10334. Trước đó rất lâu, mỗi `$push` đã tốn hàng chục đến hàng trăm mili-giây vì chi phí tỷ lệ với kích thước tài liệu. Phải đổi sang bucket hoặc collection riêng.

> [!question]- Câu 5. Bạn thêm validator `strict` vào collection 50 triệu tài liệu. Lệnh `collMod` mất bao lâu và bảo đảm gì?
> Gần như tức thì, vì không quét dữ liệu cũ. Nó chỉ bảo đảm các lệnh ghi **từ đó về sau** tạo ra tài liệu hợp lệ. Tài liệu cũ vi phạm vẫn ở đó, và update lên chúng sẽ lỗi cho tới khi sửa xong.

> [!question]- Câu 6. Field `price` có chỗ là `19.99` (double), chỗ là `"19.99"` (string). `find({price: {$gt: 10}})` trả gì?
> Chỉ các tài liệu có `price` kiểu số lớn hơn 10. Chuỗi thuộc nhóm kiểu khác trong thứ tự so sánh nên không khớp điều kiện số. Kết quả thiếu mà không có lỗi nào.

> [!question]- Câu 7. Khi nào chép `customer.name` vào đơn hàng là đúng, khi nào sai?
> Đúng nếu nghiệp vụ cần tên **tại thời điểm đặt hàng** (ảnh chụp) hoặc chấp nhận hiển thị trễ. Sai nếu mọi nơi phải thấy tên hiện hành ngay và không có cơ chế đồng bộ.

---

## 13. Checklist thực hành

- [ ] Mỗi mảng trong schema có một con số trần viết ra được; mảng không trần đã chuyển sang bucket hoặc collection riêng.
- [ ] Theo dõi phân vị cao và giá trị lớn nhất của `$bsonSize` cho các collection chính.
- [ ] `_id` dạng object được dựng ở đúng một chỗ trong code với thứ tự field cố định.
- [ ] Không truy vấn bằng cả tài liệu con; dùng dot notation.
- [ ] Tiền tệ là decimal128 hoặc số nguyên; validator chặn double.
- [ ] Mỗi field phi chuẩn hoá được phân loại: ảnh chụp, bản sao chấp nhận trễ, hay không được chép.
- [ ] Collection quan trọng có validator; đã chạy truy vấn `$nor` + `$jsonSchema` để đếm tài liệu vi phạm; có kế hoạch nâng lên `constraint` nếu dùng 9.0.
- [ ] Tài liệu có `schema_version` nếu hình dạng sẽ thay đổi theo thời gian.
- [ ] Không dùng `_id > lastSeen` làm cơ chế đồng bộ mà không có khoảng trễ an toàn.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track DOC (theo mã): DOC-02 WiredTiger · DOC-03 Replica set · DOC-04 Sharding · DOC-05 Index và aggregation · DOC-06 Transaction.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Văn phạm BSON; little-endian; bảng byte kiểu; string đếm cả NUL; cstring không có độ dài; mảng là document với khoá "0","1"; binary subtype | D1 |
| Cấu trúc ObjectId 4+5+3; big-endian ở thời gian và bộ đếm; timestamp dùng nội bộ; date là int64 mili-giây; driver sinh `_id` khi thiếu | D2 |
| `_id` duy nhất, bất biến, luôn đứng đầu, kiểu cho phép; thứ tự field được giữ trừ `_id` và `$rename`; `{a,b}` ≠ `{b,a}`; aggregation có thể sắp lại field; tên field trùng không được hỗ trợ; 16 MiB và GridFS | D3 |
| 16 MiB; 100 mức lồng; 64 index; 32 field compound; lô 100 000; `transactionLifetimeLimitSeconds` 60 s; shard key đơn điệu dồn insert | D4 |
| Thứ tự so sánh xuyên kiểu; các kiểu số so theo giá trị; luật so sánh object theo thứ tự cặp | D5 |
| Validation chạy lúc insert/update; mặc định từ chối | D6 |
| `strict` mặc định, không quét dữ liệu cũ; `moderate`; `constraint` mới ở 9.0, các hạn chế và thủ tục nâng cấp | D7 |
| `error`/`warn`/`errorAndLog` (8.1); log id 20294; hạn chế hạ cấp | D8 |
| Lợi ích và giá của embed; khi nào embed | D9 |
| Sáu nhóm pattern chính thức | D10 |
| Bucket và outlier; time series áp dụng bucket tự động | D11 |
| Năm anti-pattern chính thức, đứng đầu là mảng không trần | D12 |
| 9.0 GA 2026-09-28; 9.0.10; `constraint`; BSON được kiểm tra mặc định; time series là một namespace bucket nén | D13 |
| Mọi con số byte, mã lỗi 10334 / 121 / 12370902, thời gian `$push`, 180 mức lồng, `maxMessageSizeBytes` | Tôi chạy trực tiếp trên MongoDB 9.0.9 ngày 2026-12-23 |
| ◇ Lý do của trần 16 MiB; tên pattern attribute, subset, extended reference, approximation; cờ `has_overflow`; cơ chế ghi lại cả tài liệu ở tầng storage | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **D1** — BSON Specification 1.1: https://bsonspec.org/spec.html
- **D2** — MongoDB Manual, *BSON Types*: https://www.mongodb.com/docs/manual/reference/bson-types/
- **D3** — MongoDB Manual, *Documents*: https://www.mongodb.com/docs/manual/core/document/
- **D4** — MongoDB Manual, *MongoDB Limits and Thresholds*: https://www.mongodb.com/docs/manual/reference/limits/
- **D5** — MongoDB Manual, *Comparison/Sort Order*: https://www.mongodb.com/docs/manual/reference/bson-type-comparison-order/
- **D6** — MongoDB Manual, *Schema Validation*: https://www.mongodb.com/docs/manual/core/schema-validation/
- **D7** — MongoDB Manual, *Specify Validation Level*: https://www.mongodb.com/docs/manual/core/schema-validation/specify-validation-level/
- **D8** — MongoDB Manual, *Handle Invalid Documents*: https://www.mongodb.com/docs/manual/core/schema-validation/handle-invalid-documents/
- **D9** — MongoDB Manual, *Embedded Data Models*: https://www.mongodb.com/docs/manual/data-modeling/embedding/
- **D10** — MongoDB Manual, *Schema Design Patterns*: https://www.mongodb.com/docs/manual/data-modeling/design-patterns/
- **D11** — MongoDB Manual, *Group Data*: https://www.mongodb.com/docs/manual/data-modeling/design-patterns/group-data/
- **D12** — MongoDB Manual, *Schema Design Anti-Patterns*: https://www.mongodb.com/docs/manual/data-modeling/design-antipatterns/
- **D13** — MongoDB Manual, *Release Notes for MongoDB 9.0*: https://www.mongodb.com/docs/manual/release-notes/9.0/

> Lưu ý trung thực: (1) Trang giới hạn rất dài, công cụ đọc của tôi chỉ lấy được khoảng 100 000 ký tự đầu, nên phần cuối trang chưa được đối chiếu. (2) Độ sâu lồng: tài liệu ghi 100, thực nghiệm trên 9.0.9 cho 180; tôi không tìm nguồn giải thích chênh lệch này trong đợt này. (3) Trang mức validation không nhắc giá trị `off`, nên bài không nêu nó. (4) Các mục đánh dấu ◇ là kiến thức nền chưa đối chiếu. (5) Mục 9 là lập luận thiết kế dựa trên các cơ chế đã dẫn nguồn, không phải trích từ một tài liệu. (6) Số đo thời gian ở lab 5 lấy trên một máy sandbox, một lần chạy; tỷ lệ mới là điều đáng tin, không phải trị tuyệt đối.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|DOC-02 MongoDB: WiredTiger internals]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]] · [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01 Wide-column: mô hình dữ liệu, partition key và clustering key]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
