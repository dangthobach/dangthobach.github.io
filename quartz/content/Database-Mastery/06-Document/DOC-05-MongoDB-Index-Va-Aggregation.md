---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mongodb, index, esr, multikey, query-planner, plan-cache, explain, aggregation, lookup, learning]
aliases: [MongoDB index, ESR rule, multikey index, MongoDB plan cache, explain, aggregation pipeline, $lookup, replanning]
---

# DOC-05 — MongoDB: index và aggregation

> **Bài này dành cho ai?** Bạn đã viết `createIndex` và pipeline hàng ngày, và muốn hiểu vì sao cùng một index lúc nhanh lúc chậm, planner chọn plan bằng cách nào, khi nào nó tự đổi ý, và aggregation tốn bộ nhớ ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document. Bài trước: [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao thứ tự "bằng, sắp xếp, khoảng" thường đúng, và khi nào nó sai?
> 2. Multikey index làm gì với mảng, và vì sao hai điều kiện trên cùng một mảng không tự giao bound?
> 3. Planner chọn plan thắng bằng đại lượng nào, plan cache sống ra sao?
> 4. Khi nào một plan đang cache bị bỏ giữa chừng?
> 5. Optimizer viết lại pipeline thế nào, và stage nào còn dùng được index?
> 6. `$lookup` tốn gì khi thiếu index, và giới hạn 100 MB đụng ở đâu?

> [!summary] TL;DR
> 1. Index của MongoDB là cây B-tree chứa khoá sắp thứ tự trỏ tới bản ghi. Compound index chỉ dùng tốt khi thứ tự field khớp hình dạng truy vấn.
> 2. **ESR** (Equality, Sort, Range) là mặc định hợp lý; khi điều kiện khoảng rất chọn lọc, **ERS** có thể rẻ hơn nhiều dù phải sort trong RAM.
> 3. Field mảng biến index thành **multikey**: mỗi phần tử một entry. Bound chỉ giao nhau khi dùng `$elemMatch`.
> 4. Planner chạy thử các plan ứng viên và đo **works**; plan thắng được cache theo hình dạng truy vấn.
> 5. Plan cache có trạng thái Inactive/Active; plan active tốn quá **10 lần** số works đã ghi thì bị replan (quan sát được trong lab).
> 6. Optimizer đẩy `$match` lên đầu, gộp `$sort` + `$limit`, gộp `$unwind` vào `$lookup`. Chỉ phần đầu pipeline dùng được index.
> 7. Mỗi stage chặn (`$sort`, `$group`…) có trần 100 MB RAM; vượt thì ghi đĩa (mặc định từ 6.0) hoặc lỗi.
> 8. `$lookup` thiếu index trên `foreignField` là phép nối lặp quét toàn bộ bảng trong cho mỗi tài liệu ngoài; lab: 34,7 s so với 2,0 s.

---

## 0. Ẩn dụ: danh bạ điện thoại

Một danh bạ sắp theo (thành phố, họ, tên) trả lời rất nhanh "mọi người họ Trần ở Huế, theo tên". Nó gần như vô dụng cho "mọi người tên An". Compound index là đúng cuốn danh bạ đó: **thứ tự cột quyết định câu hỏi nào rẻ**. Plan cache là trí nhớ của người tra: "lần trước câu hỏi kiểu này, tra cuốn A nhanh nhất". Trí nhớ đó đúng cho đến khi giá trị được hỏi khác hẳn lần trước.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MongoDB hiện hành: **9.0** (GA 2026-09-28; 9.0.10 ngày 2026-12-16). [S9]
> - 8.0: thêm `planCacheShapeHash` (bản trùng `queryHash` cũ), index filter bị deprecate, thay bằng **query settings**. [S2]
> - 8.3: với truy vấn đủ điều kiện, multi-planning có **cost-based ranker (CBR)** dự phòng là mặc định. [S2]
> - 9.0: `queryStats` bật mặc định; `$match` trên field tính toán được kéo lên trước cùng phép tính. [S4][S9]
> - Lab chạy trên **MongoDB 9.0.9**, một node standalone, collection `orders` 200 000 tài liệu.

---

## 2. Cấu trúc index và chi phí cơ bản

Mỗi collection có index `_id`. Mỗi index phụ là một B-tree riêng trong WiredTiger (xem [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]]): khoá là giá trị các field theo thứ tự khai báo, giá trị trỏ tới bản ghi. Đọc qua index gồm hai việc khác nhau: **IXSCAN** duyệt khoá, **FETCH** lấy tài liệu. Ba con số trong `explain("executionStats")` nói gần hết câu chuyện:

| Số đo | Ý nghĩa | Lành mạnh khi |
|---|---|---|
| `totalKeysExamined` | Số entry index đã đi qua | Gần `nReturned` |
| `totalDocsExamined` | Số tài liệu đã đọc | Gần `nReturned`, hoặc 0 nếu covered |
| `nReturned` | Số kết quả | |

Giá của ghi: mỗi insert cập nhật mọi index chứa tài liệu đó. Giới hạn cứng: 64 index mỗi collection, 32 field trong một compound index. [S8]

Lab cho thấy index không rẻ: trên 200 000 tài liệu, `_id_` chiếm 1,43 MB, hai index ba field chiếm 2,90 và 3,58 MB, index trên mảng `tags` chiếm 2,70 MB với **600 000 khoá** (ba phần tử mỗi tài liệu).

**So với PostgreSQL.** ◇ Cả hai dùng B-tree. PostgreSQL trỏ bằng `ctid` và có vấn đề HOT/visibility map; MongoDB không có visibility map, nên covered query không phụ thuộc vacuum.

---

## 3. Compound index và quy tắc ESR

![[Database-Mastery/assets/dbm-doc-05-esr.svg]]

Truy vấn mẫu:

```js
db.orders.find({status: "PAID", amount: {$gt: 900}}).sort({created: -1}).limit(20)
```

Ba vai trò: `status` là **bằng**, `created` là **sắp xếp**, `amount` là **khoảng**. [S1]

- **Bằng đứng trước:** thu hẹp về một đoạn liên tục của cây.
- **Sắp xếp đứng giữa:** trong đoạn đó khoá đã theo thứ tự `created`, không cần stage `SORT`, và `limit` dừng sớm được. Index chỉ phục vụ sort khi có điều kiện bằng trên mọi field đứng trước field sort. [S1]
- **Khoảng đứng cuối:** nếu đứng trước field sort, kết quả chỉ sắp theo (amount, created), phải sort lại.

`$ne`, `$nin`, `$regex` được xếp vào nhóm khoảng. `$in` đứng một mình là bằng; `$in` kèm sort thì dưới 201 phần tử được bung ra và trộn bằng `SORT_MERGE` (cư xử như bằng), từ 201 phần tử cư xử như khoảng; tài liệu cảnh báo ngưỡng này không được bảo đảm giữa các phiên bản. [S1]

### 3.1 Số đo

| Plan | Stage | Keys | Docs | ms |
|---|---|---|---|---|
| Không index | `SORT > COLLSCAN` | 0 | 200 000 | 366 |
| ESR `{status:1, created:-1, amount:1}` | `LIMIT > FETCH > IXSCAN` | 217 | 20 | 4 |
| ERS `{status:1, amount:1, created:-1}` | `FETCH > SORT > IXSCAN` | 4 069 | 20 | 7 |

Đổi điều kiện thành `amount > 999` (rất chọn lọc):

| Plan | Keys | ms |
|---|---|---|
| ESR | 20 011 | 83 |
| ERS | 37 | 3 |

ESR phải đi dọc thứ tự thời gian cho đến khi gom đủ 20 đơn thoả `amount`; đơn như vậy hiếm nên đi rất xa. ERS nhảy thẳng tới đoạn `amount > 999` rồi sort vài chục khoá. Bỏ `limit` (với `amount > 900`): ESR 40 001 khoá, 136 ms; ERS 4 069 khoá, 59 ms. Tài liệu nêu đúng ngoại lệ này: khoảng rất chọn lọc thì nên cân nhắc ERS. [S1]

Với `$in` ba trạng thái, sort và limit 20 trên ESR: plan là `LIMIT > FETCH > SORT_MERGE > 3 × IXSCAN`, 22 khoá, 3 ms.

### 3.2 Covered query

Nếu mọi field cần lọc và trả về đều nằm trong index (và loại `_id`), không cần FETCH. Lab: `PROJECTION_COVERED > IXSCAN`, 4 069 khoá, **0 tài liệu**, 9 ms.

---

## 4. Các loại index đặc biệt

### 4.1 Multikey

Khi một field được index chứa mảng, index tự trở thành **multikey**: một entry cho mỗi giá trị phân biệt trong mảng. [S3] Hệ quả:

- Trong một compound index, mỗi tài liệu chỉ được có **tối đa một** field mảng. [S3] Lab: chèn `{a:[1,2], b:[3,4]}` vào collection có index `{a:1,b:1}` lỗi mã 171 *cannot index parallel arrays*. Lý do: số entry sẽ là tích Descartes.
- Unique multikey chỉ cưỡng chế giữa các tài liệu; một tài liệu được lặp giá trị trong mảng của chính nó. [S3]
- Sort trên field multikey cần `SORT` trong RAM trừ khi bound của mọi field sort là `[MinKey, MaxKey]` và không có bound multikey nào chung tiền tố. [S3]
- Không làm shard key được; hashed index không multikey được. [S3]
- Một tài liệu sinh tối đa 100 000 khoá mỗi index. [S8]

**Bound.** Không có `$elemMatch`, hai điều kiện trên cùng mảng có thể được thoả bởi hai phần tử khác nhau, nên server chỉ dùng **một** trong hai bound. Có `$elemMatch`, chúng được giao. [S10]

| Lab trên `tags` (3 số trong 0..49) | Bound | n | Keys | Docs | ms |
|---|---|---|---|---|---|
| `{tags: {$gt:5, $lt:8}}` | `(5, +∞]` | 82 809 | 527 927 | 199 784 | 1 203 |
| `{tags: {$elemMatch: {$gt:5, $lt:8}}}` | `(5, 8)` | 23 568 | 24 061 | 23 568 | ~100 |

Chú ý `n` khác nhau: đây là **hai câu hỏi khác nhau**, không phải một câu viết hai kiểu.

Ghép bound của hai field trong cùng một mảng (`ratings.score`, `ratings.by`) cần cả hai điều: chung đường dẫn cha trong index, và `$elemMatch` đặt đúng trên đường dẫn đó. [S10]

### 4.2 Partial

Chỉ index tài liệu thoả `partialFilterExpression`. Toán tử được phép: `$eq`, `$exists: true`, `$gt/$gte/$lt/$lte`, `$type`, `$and`, `$or`, `$in`, `$geoWithin`, `$geoIntersects`. [S6] Truy vấn chỉ dùng được nếu điều kiện của nó chứa filter của index hoặc một tập con chặt hơn, để không sót kết quả. [S6] Unique partial chỉ cưỡng chế trên tài liệu được index; `_id` và shard key không làm partial. [S6]

Lab với index `{customer:1}` filter `{status:"NEW"}`:

- `{customer:7, status:"NEW"}` → dùng `IXSCAN[cust_new]`.
- `{customer:7}` → `COLLSCAN` 200 000 tài liệu, 243 ms: index có đó nhưng không dùng được.

### 4.3 TTL

Index một field kiểu date (hoặc mảng date, lấy giá trị sớm nhất) với `expireAfterSeconds`. [S5] Đây **không** phải hẹn giờ chính xác:

- Luồng nền chạy mỗi 60 giây, một luồng; không bảo đảm xoá kịp thời. Chỉ primary xoá. [S5]
- Từ 6.1 xoá theo lô; mỗi TTL index mỗi lượt dừng khi đạt 50 000 tài liệu, 1 giây, hoặc hết. [S5]
- Giá trị không phải date hoặc thiếu field thì **không bao giờ** hết hạn. [S5]

Lab (`expireAfterSeconds: 1`, 1 000 tài liệu date, 1 tài liệu chuỗi, 1 tài liệu thiếu field): còn lại đúng 2; `metrics.ttl.deletedDocuments` 1 003 (tính cả toàn server), `deletedKeys` 2 006.

### 4.4 Wildcard

`{"attrs.$**": 1}` index mọi field con, dùng khi tên field không biết trước. Tài liệu nói nó kém hiệu quả hơn index nhắm đích; nó sparse; chỉ covered khi predicate trên đúng một field, loại `_id`, chỉ chiếu field đó và field không bao giờ là mảng. [S7]

Lab: `explain` cho `keyPattern {$_path:1, "attrs.color":1}`: bên trong, wildcard index là index trên cặp (đường dẫn, giá trị). Truy vấn `attrs.color > 95` duyệt 2 505 khoá cho 2 505 kết quả, 72 ms.

---

## 5. Query planner và plan cache

![[Database-Mastery/assets/dbm-doc-05-plan-cache.svg]]

### 5.1 Chọn plan bằng cách chạy thử

Planner cổ điển sinh các plan ứng viên theo index dùng được, chạy xen kẽ chúng trong một giai đoạn thử, và chọn plan trả nhiều kết quả nhất với ít **works** nhất. Works là đơn vị công việc của execution engine. [S2] Từ 8.3 có thêm CBR làm dự phòng cho một số ít truy vấn. [S2] Lab không quan sát được CBR được gọi.

Khác biệt gốc so với PostgreSQL: ◇ PostgreSQL ước lượng chi phí từ thống kê rồi mới chạy; planner cổ điển của MongoDB **đo** bằng chạy thật. Ưu điểm là không lệ thuộc thống kê cũ; nhược điểm là quyết định được cache và có thể lỗi thời.

### 5.2 Vòng đời một entry

Khoá cache dựa trên **hình dạng truy vấn**: predicate, sort, projection (không phải giá trị cụ thể). [S2]

| Trạng thái | Ý nghĩa | Chuyển tiếp |
|---|---|---|
| Missing | Chưa có entry | Chạy xong multi-planning → Inactive, ghi works |
| Inactive | Giữ chỗ, chưa được dùng | Plan thắng mới có works ≤ giá trị lưu → Active; lớn hơn thì tăng giá trị lưu |
| Active | Được dùng thẳng | Không còn đạt tiêu chí → Inactive |

[S2] Trạng thái Inactive là bộ đệm chống việc một lần chạy may mắn quyết định plan cho mọi lần sau.

Cache mất khi restart; bị xoá khi tạo, xoá, ẩn index hoặc drop collection; thay thế theo LRU. `planCacheShapeHash` định danh hình dạng; `planCacheKey` còn phụ thuộc index đang có. `explain` bỏ qua cache và không tạo entry. [S2] Đó là lý do `explain` cho plan đẹp trong khi production đang chạy plan khác.

Lab: `queryHash` = `planCacheShapeHash` = `A66CA2E6`, `planCacheKey` = `5F057BAF`.

### 5.3 Replanning

Khi chạy plan đã cache, nếu số works vượt xa con số đã ghi, server bỏ lần chạy đó và multi-plan lại. Lab (index `{status:1}` và `{created:1}`, truy vấn `find({status: X}).sort({created:1}).limit(1)`; 10 tài liệu `RARE` là 10 tài liệu mới nhất):

1. `RARE` ba lần → chọn `IXSCAN{status:1}`, 10 khoá; entry Active, works 12.
2. `PAID` → `replanned: true`, lý do ghi trong profiler: dự kiến 12 works nhưng đã mất ít nhất **120**. Plan mới `IXSCAN{created:1}`, 2 khoá, works 2.
3. `RARE` → `replanned: true` lần nữa (dự kiến 2, mất ít nhất 20) → quay về `{status:1}`; entry chuyển về Inactive, works 16.

Một hình dạng truy vấn, hai giá trị, hai plan tốt nhất đối nghịch. Xem vấn đề 8.1.

### 5.4 Can thiệp

`hint()` ép index cho một lời gọi. **Query settings** (`setQuerySettings`) đặt giới hạn index theo hình dạng truy vấn, ở phía server, bền; nó thay index filter đã deprecate từ 8.0 (index filter còn làm `hint()` bị bỏ qua). [S2]

---

## 6. Aggregation pipeline

![[Database-Mastery/assets/dbm-doc-05-pipeline-toi-uu.svg]]

### 6.1 Optimizer viết lại gì

[S4]

- `$match` được kéo lên trước `$project`/`$addFields` khi không phụ thuộc field mới; 9.0 còn kéo được cả `$match` trên field tính toán, mang theo phép tính lên trước `$lookup`.
- `$sort` + `$match` đổi chỗ để lọc trước.
- `$sort` + `$limit` gộp lại: sort chỉ giữ top N trong RAM. `$sort + $skip + $limit` cho giới hạn sort là `skip + limit`.
- `$lookup` + `$unwind` (+ `$match`) gộp vào một stage, tránh dựng mảng trung gian lớn.
- Phân tích phụ thuộc để chỉ đọc field cần dùng. Tự thêm `$project` sớm để "tối ưu" thường là thừa.

Index dùng được bởi: `$match` đầu pipeline; `$sort` nếu không đứng sau `$project`, `$unwind`, `$group`; `$group` với `$first`/`$last` qua `DISTINCT_SCAN`; `$geoNear`. [S4] Một phần pipeline (`$group`, `$lookup`) có thể được đẩy xuống engine SBE. [S4]

### 6.2 Quan sát

| Pipeline | Kết quả `explain` |
|---|---|
| `$sort created` → `$match PAID` → `$limit 5` | `LIMIT > FETCH > IXSCAN[created_1]`: cả ba stage biến thành một plan tìm kiếm |
| `$addFields` → `$match RARE` | `$cursor(FETCH > IXSCAN[status_1])` rồi mới `$addFields`: match đã được kéo lên |
| `$sort{status,created}` → `$group $first`, không có compound index | `GROUP > SORT > PROJECTION_SIMPLE > COLLSCAN`, `explainVersion "2"` (SBE) |
| Cùng pipeline, có `{status:1, created:1}` | `PROJECTION_COVERED > DISTINCT_SCAN` rồi `$groupByDistinctScan` |

Dòng cuối là khác biệt giữa đọc mọi tài liệu và nhảy qua mỗi nhóm một lần.

### 6.3 Giới hạn bộ nhớ

Mỗi stage có trần **100 MB** RAM; `allowDiskUseByDefault` là true từ 6.0, nên stage vượt trần ghi tạm ra đĩa. [S8] 9.0 còn có trần bộ nhớ theo thao tác (giá trị lớn hơn giữa 1 GB và 20%). [S8] Kết quả từng tài liệu vẫn chịu trần 16 MB (xem [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]]).

Lab với 120 000 tài liệu khoảng 1 KB, `$sort → $limit 200000 → $group`:

- `allowDiskUse: false` → lỗi **292**, *Sort exceeded memory limit of 104857600 bytes*.
- Mặc định → xong trong 473 ms; `explain` cho `usedDisk: true`, 2 lần spill.

Một sort 200 000 đơn hàng chỉ chiếu `_id` và `pad` với `allowDiskUse: false` vẫn chạy được (4,15 s): thứ tính vào trần là dữ liệu stage phải giữ, không phải kích thước collection.

---

## 7. $lookup

Left outer join trong cùng database, ba dạng: `localField`/`foreignField`; `let` + `pipeline`; và dạng gọn kết hợp cả hai (5.0+). [S11] Ngữ nghĩa dễ quên: `localField` là mảng thì khớp từng phần tử; field thiếu được coi là `null`; pipeline con không được có `$out`/`$merge`; `from` sharded được hỗ trợ từ 5.1. [S11]

Index: cần index trên `foreignField`. Trong dạng pipeline, `$expr` chỉ dùng index khi so field với giá trị không đổi trong lần chạy đó, và không dùng multikey, partial hay sparse index. Pipeline con không tương quan được cache. [S11]

Lab: khoảng 40 000 đơn `PAID` nối 1 000 khách, rồi `$unwind` và `$group`:

| Dạng | Thời gian |
|---|---|
| `localField`, **không** index trên `cid` | 34 678 ms |
| `localField`, có index | 2 002 ms |
| `let` + `$expr`, có index | 2 906 ms |
| `let` + `$expr`, không index, chỉ **10** tài liệu ngoài | 23 ms |

Bảng trong chỉ 1 000 tài liệu mà chênh 17 lần: thiếu index thì chi phí là (số tài liệu ngoài) × (kích thước bảng trong). Bảng trong 1 triệu tài liệu sẽ tệ hơn khoảng ba bậc độ lớn. ◇ PostgreSQL có thể tự chọn hash join hay merge join khi thiếu index; đừng mang trực giác đó sang đây.

---

## 8. Những vấn đề hóc búa

### 8.1 Plan cache và dữ liệu lệch: một hình dạng, hai thế giới

**Hiện tượng.** p99 của một truy vấn dao động theo đợt; `explain` thủ công luôn nhanh.

**Nguyên nhân.** Cache khoá theo hình dạng, không theo giá trị. `status = "RARE"` cần index `status`; `status = "PAID"` kèm sort và limit cần index `created`. Ai chạy trước quyết định plan cho người sau, cho đến khi ngưỡng replan kích hoạt. `explain` không dùng cache nên không thấy gì. [S2]

**Hệ thống xử lý đến đâu.** Replanning cứu trường hợp xấu nhất, nhưng mỗi lần là công bỏ đi (lên tới 10 lần works cũ) cộng một lần multi-plan. Giá trị xen kẽ liên tục thì replan liên tục. Ngưỡng tính theo số đã ghi, nên nếu works cũ lớn, plan xấu có thể "đủ tốt" mãi.

**Phát hiện.** Slow log và profiler: `replanned`, `replanReason`, `fromPlanCache`, `planCacheShapeHash`. `$planCacheStats` xem entry.

**Xử lý.** Tạo một compound index phục vụ tốt **cả hai** giá trị, ở đây `{status:1, created:1}`, để không còn lựa chọn đối nghịch. Nếu không được, tách thành hai hình dạng truy vấn, hoặc ghim bằng query settings. Xoá cache (`planCacheClear`) chỉ là giảm đau.

### 8.2 ESR không phải định luật

**Hiện tượng.** Index "đúng quy tắc" mà `keysExamined` lớn gấp hàng trăm lần `nReturned`.

**Nguyên nhân.** ESR tối ưu việc **tránh sort**, không tối ưu số khoá duyệt. Với `limit` N và điều kiện khoảng khớp tỉ lệ p, ESR phải đi cỡ N/p khoá (giới hạn bởi số khoá thoả phần bằng). p = 10%: khoảng 200, lab 217. p = 0,1%: khoảng 20 000, lab 20 011.

**Phát hiện.** Tỉ số `keysExamined / nReturned` trong slow log.

**Xử lý.** So hai index bằng `hint` trên **phân bố thật**, với giá trị khoảng điển hình và cực đoan. ERS đổi rủi ro: nếu khoảng rộng, `SORT` phải giữ nhiều dữ liệu và có thể chạm trần 100 MB. Chọn theo trường hợp xấu mà bạn chịu được.

### 8.3 Multikey: index phình và bound lỏng

**Hiện tượng.** Truy vấn trên mảng duyệt khoá nhiều hơn cả số tài liệu.

**Nguyên nhân.** Một tài liệu có nhiều entry (cùng tài liệu gặp lại nhiều lần khi quét đoạn rộng), và không có `$elemMatch` thì bound không giao. Lab: 527 927 khoá cho 82 809 kết quả.

**Phát hiện.** `isMultiKey: true` và `indexBounds` trong `explain`; `validate` cho `keysPerIndex`.

**Xử lý.** Dùng `$elemMatch` khi ý định là "một phần tử thoả cả hai" (nhớ rằng nó đổi kết quả). Mảng lớn và tăng không giới hạn thì đổi mô hình: tách phần tử thành tài liệu riêng.

### 8.4 TTL không phải đồng hồ

**Hiện tượng.** Tài liệu đã quá hạn vẫn được đọc ra; hoặc sau một đợt nạp lớn, dữ liệu hết hạn tồn đọng hàng giờ.

**Nguyên nhân.** Một luồng, mỗi 60 giây, mỗi index mỗi lượt có ngân sách 50 000 tài liệu hoặc 1 giây. [S5] Mỗi lần xoá còn là ghi oplog và cập nhật mọi index.

**Phát hiện.** `serverStatus().metrics.ttl`; đếm tài liệu quá hạn; replication lag.

**Xử lý.** Logic nghiệp vụ phải tự lọc `expiresAt > now`; TTL chỉ để thu hồi dung lượng. Khối lượng rất lớn thì cân nhắc time series collection hoặc tách collection theo kỳ rồi drop.

### 8.5 $lookup và pipeline nặng tranh tài nguyên với OLTP

**Hiện tượng.** Một báo cáo chạy thì độ trễ giao dịch thường tăng.

**Nguyên nhân.** `$sort`/`$group` không có index đọc toàn bộ dữ liệu qua cache WiredTiger, đẩy trang nóng ra (xem DOC-02); vượt 100 MB thì thêm I/O đĩa tạm; `$lookup` thiếu index nhân chi phí.

**Phát hiện.** `explain("executionStats")`: `usedDisk`, `spills`, `keysExamined`; slow log.

**Xử lý.** `$match` chọn lọc và có index ở đầu; index cho `foreignField`; đưa báo cáo sang secondary riêng khi chấp nhận đọc trễ (xem [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]]); hoặc tính trước bằng `$merge` theo lịch.

### 8.6 Partial index "biến mất" khi code đổi

**Hiện tượng.** Một thay đổi nhỏ trong repository Spring Data bỏ điều kiện `status`, và truy vấn thành COLLSCAN.

**Nguyên nhân.** Planner chỉ dùng partial index khi chứng minh được truy vấn nằm trọn trong filter. [S6]

**Xử lý.** Kiểm thử `explain` cho các truy vấn đường nóng trong CI: fail nếu có `COLLSCAN`. Ghi filter của index cạnh method truy vấn.

---

## 9. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Ngày 2026-12-23, MongoDB **9.0.9** (conda-forge), standalone, PyMongo 4.20.3. Số mili giây phụ thuộc máy; số khoá và tài liệu mới là thứ đáng so.

### Lab 1 — Dữ liệu và ESR/ERS

```python
STATUS = ['NEW','PAID','SHIPPED','DONE','CANCELLED']
docs = ({'_id': i, 'customer': i % 1000,
         'status': STATUS[i % 5] if i % 20000 else 'RARE',
         'created': base + timedelta(minutes=i),
         'amount': random.randint(1, 1000),
         'tags': random.sample(range(50), 3), 'pad': 'x'*100} for i in range(200_000))
# insert theo lô, rồi:
db.orders.create_index([('status',1),('created',-1),('amount',1)], name='ESR')
db.orders.create_index([('status',1),('amount',1),('created',-1)], name='ERS')
db.command('explain', {'find':'orders','filter':{'status':'PAID','amount':{'$gt':999}},
           'sort':{'created':-1},'limit':20,'hint':'ERS'}, verbosity='executionStats')
```

### Lab 2 — Ép replanning

Đổi 10 tài liệu mới nhất thành `RARE`, chỉ giữ `{status:1}`, `{created:1}`, gọi `planCacheClear`, bật `profile` mức 2, rồi chạy `find({status: X}).sort({created:1}).limit(1)` với X là `RARE` ba lần, `PAID` bốn lần, `RARE` ba lần. Đọc `system.profile`: `planSummary`, `replanned`, `replanReason`.

### Lab 3 — Spill

```python
p = [{'$sort': {'pad':1,'k':-1}}, {'$limit': 200000}, {'$group': {'_id': None, 'n': {'$sum':1}}}]
db.big.aggregate(p, allowDiskUse=False)   # lỗi 292 với 120 000 tài liệu ~1 KB
db.big.aggregate(p)                       # ghi đĩa tạm
```

**Chưa chạy:** CBR và `setQuerySettings`; `$lookup` trên sharded collection; TTL ở quy mô tồn đọng lớn.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Cứ ESR là tối ưu"
> ESR tránh sort. Khi khoảng rất chọn lọc, ERS duyệt ít khoá hơn hàng trăm lần (lab: 37 so với 20 011). [S1]

> [!question]- "explain cho thấy đúng plan production đang chạy"
> `explain` không dùng và không tạo plan cache. [S2]

> [!question]- "TTL xoá đúng giờ"
> Không bảo đảm; luồng chạy mỗi 60 giây và có ngân sách mỗi lượt. [S5]

> [!question]- "Hai điều kiện trên mảng tự thu hẹp bound"
> Chỉ với `$elemMatch`. [S10]

> [!question]- "Phải thêm $project đầu pipeline cho nhanh"
> Optimizer đã tự phân tích field cần dùng. [S4]

> [!question]- "allowDiskUse giải quyết xong pipeline nặng"
> Nó đổi lỗi thành I/O. Việc cần làm vẫn là giảm dữ liệu vào stage.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. `find({tenant:1, total:{$gt:100}}).sort({createdAt:-1})`. Index ESR là gì?
> `{tenant:1, createdAt:-1, total:1}`. Nếu `total > 100` rất chọn lọc thì thử cả `{tenant:1, total:1, createdAt:-1}`.

> [!question]- Câu 2. Vì sao không index được `{tags:1, categories:1}` khi cả hai là mảng?
> Mỗi tài liệu sẽ sinh tích Descartes số khoá; server từ chối ghi tài liệu như vậy.

> [!question]- Câu 3. Entry Active có works 4. Truy vấn mới tốn 50 works trước khi ra đủ kết quả. Chuyện gì xảy ra?
> Vượt 10 lần (40) nên lần chạy bị bỏ và replan. Hệ số 10 là quan sát từ thông báo trong lab.

> [!question]- Câu 4. Vì sao `{status:1, created:1}` chấm dứt dao động ở vấn đề 8.1?
> Nó tốt cho cả giá trị hiếm (nhảy thẳng tới đoạn) lẫn giá trị phổ biến (đã sắp theo `created`, dừng ở 1).

> [!question]- Câu 5. `$lookup` với 100 000 tài liệu ngoài và bảng trong 1 triệu, không index. Xấp xỉ bao nhiêu công?
> Cỡ 10^11 lần xét tài liệu. Cần index trên `foreignField` trước mọi thứ khác.

---

## 12. Checklist

- [ ] Mỗi truy vấn đường nóng có `explain` với `keysExamined/nReturned` gần 1.
- [ ] Đã thử giá trị phổ biến **và** hiếm cho các field lệch.
- [ ] Giám sát `replanned` trong slow log.
- [ ] Field mảng: biết index nào là multikey, dùng `$elemMatch` đúng chỗ.
- [ ] Nghiệp vụ không dựa vào TTL để ẩn dữ liệu hết hạn.
- [ ] Mọi `$lookup` có index trên `foreignField`.
- [ ] Pipeline bắt đầu bằng `$match` chọn lọc; theo dõi `usedDisk`.
- [ ] Định kỳ tìm index thừa (`$indexStats`), vì mỗi index là chi phí ghi. ◇

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]] · [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]] · [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| ESR, ERS, `$in` 201, toán tử khoảng, điều kiện sort dùng index | S1 |
| Multi-planner, works, CBR 8.3, trạng thái cache, khoá cache, khi nào xoá, `explain`, query settings | S2 |
| Multikey: entry, mảng song song, unique, sort, shard key, hashed | S3 |
| Viết lại pipeline, stage dùng index, SBE | S4 |
| TTL | S5 |
| Partial index | S6 |
| Wildcard index | S7 |
| 64 index, 32 field, 100 000 khoá, 100 MB, `allowDiskUseByDefault`, trần theo thao tác | S8 |
| Phiên bản 9.0, queryStats | S9 |
| Giao và ghép bound multikey | S10 |
| `$lookup` | S11 |
| Mọi số đo khoá, tài liệu, thời gian, lỗi 171 và 292, hệ số 10 của replanning, tên stage | Lab trên 9.0.9 |
| ◇ So sánh PostgreSQL; `$indexStats`; ước lượng ba bậc độ lớn | Kiến thức nền, chưa đối chiếu |

### Danh mục nguồn

- **S1** — https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/
- **S2** — https://www.mongodb.com/docs/manual/core/query-plans/
- **S3** — https://www.mongodb.com/docs/manual/core/indexes/index-types/index-multikey/
- **S4** — https://www.mongodb.com/docs/manual/core/aggregation-pipeline-optimization/
- **S5** — https://www.mongodb.com/docs/manual/core/index-ttl/
- **S6** — https://www.mongodb.com/docs/manual/core/index-partial/
- **S7** — https://www.mongodb.com/docs/manual/core/indexes/index-types/index-wildcard/
- **S8** — https://www.mongodb.com/docs/manual/reference/limits/
- **S9** — https://www.mongodb.com/docs/manual/release-notes/9.0/
- **S10** — https://www.mongodb.com/docs/manual/core/indexes/index-types/index-multikey/multikey-index-bounds/
- **S11** — https://www.mongodb.com/docs/manual/reference/operator/aggregation/lookup/

> Lưu ý trung thực: (1) Hệ số 10 của replanning lấy từ thông báo `replanReason` trong lab; trang query plans tôi đọc không nêu con số. (2) Trang đó nói về CBR từ 8.3 nhưng lab không quan sát được CBR. (3) Số đo lấy trên một máy, dữ liệu nhỏ, nằm gần trọn trong cache; tỉ lệ đáng tin hơn giá trị tuyệt đối. (4) Đoạn code lab trong bài được rút gọn từ script đã chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|DOC-04 MongoDB: sharding]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/06-Document/DOC-06-MongoDB-Transaction-Da-Tai-Lieu|DOC-06 MongoDB: transaction đa tài liệu]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Index|Index]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|L1-08 Họ cấu trúc index]] · [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable|QO-01 Điều kiện SARGable: viết sao để index còn dùng được]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
