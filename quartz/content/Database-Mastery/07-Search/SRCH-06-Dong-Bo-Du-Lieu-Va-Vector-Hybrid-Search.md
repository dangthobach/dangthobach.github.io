---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, search, elasticsearch, opensearch, cdc, debezium, outbox, external-version, idempotency, vector-search, hnsw, hybrid-search, rrf, learning]
aliases: [dual write, CDC to Elasticsearch, external versioning, gc_deletes, dense_vector, kNN search, reciprocal rank fusion, hybrid search]
---

# SRCH-06 — Đồng bộ từ database gốc, và vector/hybrid search

> **Bài này dành cho ai?** Bạn có một database quan hệ làm nguồn sự thật, một search index làm bản sao phục vụ truy vấn, và từng gặp cảnh hai bên lệch nhau mà không biết từ lúc nào. Sau đó bạn được yêu cầu thêm "tìm theo ngữ nghĩa".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Search. Nền cần có: segment bất biến ([[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]]), refresh và seq_no ([[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]]), BM25 ([[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25]]), query then fetch ([[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation]]), alias ([[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan]]).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao ghi kép (dual write) làm index lệch **vĩnh viễn**, kể cả khi không có lỗi nào được báo?
> 2. CDC cho bạn thứ tự nào, và **không** cho thứ tự nào?
> 3. External versioning biến at-least-once thành kết quả đúng ra sao, và lỗ hổng của nó nằm đâu?
> 4. Document ghép từ nhiều bảng thì lấy version ở đâu?
> 5. HNSW trong Lucene tìm láng giềng thế nào, vì sao số segment và bộ lọc ảnh hưởng mạnh?
> 6. Vì sao không cộng thẳng điểm BM25 với điểm cosine, và RRF giải quyết được gì, mất gì?

> [!summary] TL;DR (8 dòng)
> 1. Search index là **bản sao dẫn xuất**. Phải xây lại được từ nguồn, và phải đo được độ lệch.
> 2. Dual write không có transaction chung và không có thứ tự chung. CDC đọc log của database nên lấy thứ tự từ nơi quyết định thứ tự.
> 3. CDC giao **at-least-once**: phải chấp nhận trùng lặp. [D1][P1]
> 4. `_id` = khoá nghiệp vụ, `version_type=external` = chỉ ghi khi số mới **lớn hơn hẳn**, còn lại 409. [E1]
> 5. Xoá là chỗ thủng: version của doc đã xoá chỉ được nhớ một thời gian ngắn, mặc định **60 giây**. [E2][E3]
> 6. Vector index là đồ thị HNSW **theo từng segment**, tìm **xấp xỉ**; đo bằng recall, không chỉ latency.
> 7. Lượng tử hoá giảm bộ nhớ khoảng 4 tới 32 lần, trả bằng recall, bù bằng lấy dư rồi chấm lại. [V1][V2]
> 8. Hybrid: RRF trộn theo **thứ hạng**, không cần hai thang điểm so được với nhau. [R1]

---

## 0. Ẩn dụ: sổ cái và tủ phiếu tra cứu

| Thư viện | Hệ thống |
|---|---|
| Sổ cái của thủ thư, mỗi thay đổi ghi một dòng theo thứ tự | Database gốc và WAL |
| Tủ phiếu tra theo chủ đề, do người khác chép lại từ sổ cái | Search index |
| Thủ thư vừa ghi sổ vừa tự chạy đi sửa phiếu | Dual write |
| Một người chuyên đọc sổ cái rồi sửa phiếu, có đánh dấu đã đọc tới đâu | CDC connector và offset |
| Mỗi phiếu ghi số lần sửa; tờ lệnh cũ hơn thì bỏ | External version |
| Phiếu bị rút, người chép chỉ nhớ "đã rút" trong chốc lát | Tombstone có hạn |
| Xếp sách theo "nội dung gần nhau" thay vì theo từ khoá | Vector search |

---

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23 và 2026-12-24)
> - **Elasticsearch**: release notes có dòng 9.5.x và 9.6.0. [L1] Giấy phép chọn một trong SSPL, AGPLv3, Elastic License 2.0. [L2]
> - **OpenSearch**: bản mới nhất thấy được là 3.10.1, nhánh 2.x tới 2.19.8. [L3] Giấy phép Apache 2.0. [L4]
> - **PostgreSQL**: lab chạy trên **16.16**; các mặc định cấu hình trích từ tài liệu bản 18. [P2]
> - **Debezium**: tài liệu mở được là bản Red Hat build **2.3.4**, đã cũ. Kiểm tra lại với bản bạn dùng. [D1]
> - Mục filtered kNN dựa trên guide Elasticsearch **8.11**. [V4]

## 1. Vì sao dual write hỏng

![[Database-Mastery/assets/dbm-srch-06-dual-write-va-cdc.svg]]

Dual write: trong một request, ứng dụng ghi database rồi ghi search index. Có bốn đường hỏng, và `try/catch` chỉ che được một phần:

| Đường hỏng | Kết quả |
|---|---|
| Ghi DB xong, tiến trình chết trước khi ghi index | Index thiếu, không ai biết |
| Ghi index lỗi hoặc timeout | Không rõ index đã nhận chưa; gửi lại có thể đè bản mới hơn |
| Ghi index **trước** khi commit DB, rồi rollback | Index chứa dữ liệu chưa từng tồn tại |
| Hai request cùng sửa một bản ghi, tới hai nơi theo thứ tự khác nhau | DB đúng, index giữ bản cũ **mãi mãi** |

Dòng cuối là đáng sợ nhất vì **mọi lệnh đều trả thành công**:

```
T1: UPDATE orders SET status='PAID'      -- commit trước
T2: UPDATE orders SET status='REFUNDED'  -- commit sau, DB = REFUNDED
T2: index(status='REFUNDED')             -- tới search trước
T1: index(status='PAID')                 -- tới sau, đè; index = PAID
```

Database tuần tự hoá T1 và T2 bằng row lock. Khoá đó nhả khi commit, còn hai lệnh index xảy ra **ngoài** vùng bảo vệ. Không có gì ràng buộc thứ tự của chúng.

Gắn version cho lệnh ghi (mục 3) sửa được lỗi **thứ tự**, nhưng không sửa được lỗi **mất** lệnh. Muốn không mất thì ý định ghi index phải bền cùng transaction với dữ liệu. Đó là CDC, hoặc outbox.

---

## 2. CDC: lấy thay đổi từ log

### 2.1 Cơ chế với PostgreSQL

Debezium dùng **logical decoding**: database giải mã WAL thành thay đổi ở mức hàng qua một **replication slot**, connector đọc và đẩy vào Kafka. [D1]

- Mỗi sự kiện có `before`, `after`, `source` (gồm LSN, txId, thời điểm) và `op` (`c`, `u`, `d`, `r` cho snapshot). [D1]
- Offset của connector là LSN; sau khi khởi động lại nó đọc tiếp từ đó, miễn slot còn nguyên. [D1]
- Lần đầu chạy, connector chụp snapshot trong một transaction chỉ đọc mức serializable, ghi lại vị trí WAL, rồi mới stream. Snapshot bị gián đoạn thì làm lại từ đầu. [D1]
- Sau sự kiện xoá, connector phát thêm một **tombstone** (cùng key, value `null`) để log compaction của Kafka dọn được key đó. [D1]

### 2.2 At-least-once, không phải exactly-once

Tài liệu Debezium nói bình thường sự kiện được giao một lần, nhưng sau sự cố thì **không mất mà có thể lặp**. [D1] Ở phía PostgreSQL, vị trí của slot chỉ được lưu ở checkpoint, nên sau crash nó có thể lùi lại và gửi lại thay đổi gần đây; client phải tự xử lý trùng. [P1]

### 2.3 Thứ tự nào được bảo đảm

Lab 1 (chạy thật) cho kết quả đáng chú ý. Transaction 732 sửa hàng 1 **trước**, transaction 733 sửa hàng 2 **sau** nhưng commit trước. Output của logical decoding:

```
0/152C3A0 | 733 | UPDATE: id:2 ...     <- phát trước
0/152C340 | 732 | UPDATE: id:1 ...     <- phát sau, LSN NHỎ hơn
```

Thay đổi được phát theo **thứ tự commit**, còn LSN của từng bản ghi thay đổi phản ánh lúc nó được ghi vào WAL. Hệ quả:

- **Không** được khử trùng kiểu "nhớ LSN thay đổi lớn nhất đã xử lý, bỏ mọi thứ nhỏ hơn": bạn sẽ vứt mất thay đổi của hàng 1.
- Với **cùng một hàng**, row lock buộc transaction sau chỉ sửa được sau khi transaction trước commit, nên thứ tự LSN và thứ tự commit trùng nhau (suy luận từ cơ chế khoá, không trích tài liệu). So sánh version **theo từng document** vì thế hợp lệ.
- Kafka chỉ giữ thứ tự **trong một partition**. Partition theo khoá chính thì mọi thay đổi của một hàng đi một đường. Hai bảng khác nhau nằm ở hai topic, không có thứ tự chung.

### 2.4 Outbox

Thay vì CDC bảng nghiệp vụ, ứng dụng ghi thêm một hàng vào bảng `outbox` **trong cùng transaction**, chứa sẵn document (hoặc id cần index) và version; CDC chỉ đọc bảng này ◇.

| | CDC bảng gốc | Outbox |
|---|---|---|
| Sửa mã ứng dụng | Không | Có |
| Ràng buộc vào schema | Đổi cột là vỡ consumer | Hợp đồng sự kiện riêng |
| Document ghép nhiều bảng | Consumer tự ghép | Ứng dụng ghép sẵn, trong cùng snapshot nghiệp vụ |
| Script sửa dữ liệu trực tiếp | Vẫn bắt được | **Bỏ sót**, trừ khi dùng trigger |

---

## 3. Idempotency bằng external version

### 3.1 Quy tắc

Elasticsearch có hai kiểu version [E1]:

- **internal** (mặc định): bắt đầu từ 1, tăng mỗi lần ghi hay xoá. Nó đếm số lần *index* bị ghi, không nói gì về thứ tự ở nguồn.
- **external**: bạn cấp một số nguyên không âm (tới khoảng 9,2×10¹⁸). Ghi chỉ thành công khi số mới **lớn hơn hẳn** số đang lưu, nếu không trả **409**. `external_gte` chấp nhận cả bằng, và tài liệu cảnh báo dùng sai có thể mất dữ liệu.

```http
PUT orders/_doc/7?version=42&version_type=external
{ "status": "REFUNDED", "total": 120000 }
```

Với version lấy từ nguồn, tài liệu nói không còn cần giữ thứ tự chặt cho các lệnh bất đồng bộ; việc kiểm version là real-time, không phụ thuộc refresh. [E1]

Trong bulk, hãy đọc kết quả **từng item**: `409` do version là thành công theo nghĩa nghiệp vụ (đã có bản mới hơn), `429` thì gửi lại, lỗi mapping thì đưa vào dead-letter queue ◇. Coi mọi 409 là lỗi và retry mãi là cách phổ biến làm kẹt pipeline.

Đừng nhầm với `if_seq_no` / `if_primary_term`: đó là optimistic locking cho vòng **đọc rồi sửa** trên chính index. [E4] Đồng bộ một chiều từ nguồn thì dùng external version.

### 3.2 Chọn nguồn version

| Nguồn | Ưu | Bẫy |
|---|---|---|
| Cột `version` của hàng (`version = version + 1`, như JPA `@Version`) | Đơn điệu theo hàng, không phụ thuộc hạ tầng | Mọi đường ghi (cả script, bulk update) phải tăng nó; dùng lại khoá chính sau khi xoá làm version đếm lại từ đầu |
| LSN của thay đổi | Có sẵn trong sự kiện | Chỉ so được trong cùng một lịch sử WAL; chuyển sang cluster mới (migrate, dump/restore) có thể làm số nhỏ đi ◇ |
| `updated_at` | Dễ có | Trùng nhau, đồng hồ lệch; với `external` thì bản sau cùng mốc bị từ chối |
| Offset Kafka | Connector cấp sẵn | Chỉ đơn điệu trong một partition; đổi số partition hay tạo lại topic làm vỡ giả định (suy luận) |

Khuyến nghị: cột version do database tăng. Lý do nó đúng: phép `+1` được tính trên phiên bản hàng mới nhất, dưới row lock.

Trường hợp xấu nhất khi version **đi lùi** là im lặng: mọi lệnh mới nhận 409, bạn lại đang coi 409 là bình thường, và index đóng băng ở dữ liệu cũ. Vì thế phải **đếm tỷ lệ 409** và cảnh báo khi nó tăng đột biến.

### 3.3 Nếu dùng Kafka Connect sink của Confluent

Theo tài liệu connector [C1]:

- Giao hàng at-least-once, dựa vào ghi idempotent.
- `key.ignore=false`: `_id` là key của record, external version lấy từ offset Kafka (hoặc từ header khai ở `external.version.header`). Insert và delete theo key được bảo đảm đúng thứ tự.
- `key.ignore=true`: `_id` là topic+partition+offset, tức không còn là khoá nghiệp vụ.
- `write.method=upsert` **không mang version**: record cũ được giao lại có thể đè field mới hơn; thứ tự chỉ giữ khi `max.in.flight.requests=1`.
- `behavior.on.null.values` quyết định tombstone được xử lý ra sao. Kiểm tra nó, nếu không lệnh xoá ở nguồn có thể không tới index.

---

## 4. Kiến trúc kNN: HNSW trong Lucene

![[Database-Mastery/assets/dbm-srch-06-hnsw-va-hybrid.svg]]

Full-text tìm theo từ; vector search tìm theo **khoảng cách giữa embedding** do một model sinh ra. Tìm chính xác là quét mọi vector (`script_score`), chi phí tuyến tính; tìm xấp xỉ dùng đồ thị. [V3]

### 4.1 HNSW

Đồ thị nhiều tầng: tầng trên thưa với cạnh dài để tới nhanh vùng gần đích, tầng 0 chứa mọi vector với cạnh ngắn. Tìm kiếm đi tham lam từ tầng trên xuống; ở tầng 0 giữ một danh sách ứng viên rộng hơn số kết quả cần. Danh sách càng rộng thì recall càng cao và càng chậm.

Trong Lucene, **mỗi segment có đồ thị riêng** (file `.vex` cho đồ thị, `.vem` cho metadata, vector thô do định dạng flat riêng giữ). Segment quá nhỏ thì không dựng đồ thị mà quét thẳng (ngưỡng `HNSW_GRAPH_THRESHOLD` = 100). [U1] Vì segment bất biến (SRCH-01), merge phải dựng đồ thị cho segment mới, và đó là việc tốn CPU. [V2]

### 4.2 Tham số ở Elasticsearch

Theo trang `dense_vector` [V1]:

| Mục | Giá trị |
|---|---|
| `similarity` | `cosine` (mặc định), `dot_product`, `l2_norm`, `max_inner_product`; kiểu `bit` mặc định `l2_norm`, `byte` với `bbq_disk` mặc định `dot_product` |
| Số chiều tối đa | 4096 |
| `element_type` | `float` (mặc định), `bfloat16`, `byte`, `bit` |
| `m`, `ef_construction` | 16 và 100 |
| `index_options` | `hnsw`, `int8_hnsw`, `int4_hnsw`, `bbq_hnsw`, các biến thể `flat`, `bbq_disk` (giấy phép Enterprise) |

> Trang này **tự mâu thuẫn** về mặc định cho `float`: một chỗ nói `bbq_disk` nếu có giấy phép, không thì `bbq_hnsw` (từ 384 chiều) hoặc `int8_hnsw` (dưới 384); chỗ khác vẫn ghi mặc định là `int8_hnsw`. Đừng dựa vào mặc định: **khai `index_options` tường minh** và kiểm lại bằng `GET <index>/_mapping`.

Khi gọi kNN: mỗi shard tìm `num_candidates` láng giềng xấp xỉ, giữ `k` tốt nhất, rồi kết quả các shard được gộp thành top `k` toàn cục. [V4] Đây là cùng hình dạng query then fetch của SRCH-04.

### 4.3 Bộ nhớ và lượng tử hoá

Vector float32 tốn 4 byte mỗi chiều: 10 triệu vector 768 chiều là khoảng **30,7 GB** dữ liệu thô, chưa kể đồ thị và replica. Với HNSW, tài liệu yêu cầu toàn bộ dữ liệu vector phải nằm trong **page cache** [V2], tức RAM **ngoài** JVM heap. Tăng heap lên quá nhiều lại lấy mất page cache.

| Kiểu | Giảm bộ nhớ (xấp xỉ) | Đĩa thêm vì vẫn giữ float gốc |
|---|---|---|
| int8 | 4 lần | +25% |
| int4 | 8 lần | +12,5% |
| BBQ (lượng tử nhị phân cải tiến) | 32 lần | +3,1% |

Số liệu từ [V1]. Vector float gốc vẫn ở trên đĩa, nên có thể **lấy dư ứng viên** bằng bản nén rồi **chấm lại** bằng bản gốc (`rescore_vector.oversample`, giá trị trong khoảng (1, 10) hoặc 0 để tắt). [V1] Lượng tử hoá làm giảm recall, oversampling và rescoring bù lại một phần. [V2]

---

## 5. Hybrid search

BM25 không chặn trên và phụ thuộc thống kê của corpus (SRCH-03); độ tương đồng cosine nằm trong một khoảng hẹp. Cộng thẳng hai số thì một bên lấn át, và trọng số đúng hôm nay sai vào ngày corpus đổi.

| Cách | Công thức | Được | Mất |
|---|---|---|---|
| Tổng có trọng số (`boost`) | `0.9*bm25 + 0.1*knn` [V4] | Đơn giản, dùng được độ lớn điểm | Phải canh trọng số; hai thang không so được |
| Chuẩn hoá rồi kết hợp (OpenSearch) | min-max hoặc L2 rồi trung bình [O2] | Đưa về cùng thang | Nhạy với outlier [O2] |
| **RRF** | `Σ 1/(k + rank)` [R1] | Không cần chuẩn hoá | Bỏ mất khoảng cách điểm: hạng 1 áp đảo hay hơn sít sao đều như nhau |

RRF ở Elasticsearch: `rank` đếm từ 1, `rank_constant` mặc định 60, `rank_window_size` mặc định bằng `size`, node điều phối gộp và tự tạo PIT; cần ít nhất hai retriever con; không dùng cùng `scroll`, `sort`, `rescore`. [R1]

Ví dụ tính được bằng tay (`k=60`), BM25 trả `[d3,d1,d7,d2,d9]`, kNN trả `[d5,d1,d3,d8,d2]`:

| Doc | Điểm RRF |
|---|---|
| d3 | 1/61 + 1/63 = 0,03227 |
| d1 | 1/62 + 1/62 = 0,03226 |
| d2 | 1/64 + 1/65 = 0,03101 |
| d5 (hạng 1 của kNN, chỉ có ở một danh sách) | 1/61 = 0,01639 |

Xuất hiện ở **cả hai** danh sách giá trị hơn đứng đầu một danh sách. Nếu `rank_window_size` chỉ bằng `size` = 10, một doc hạng 15 ở cả hai bên không bao giờ được xét; nên đặt cửa sổ lớn hơn `size` và đo.

```http
GET products/_search
{
  "retriever": { "rrf": {
    "rank_window_size": 100,
    "retrievers": [
      { "standard": { "query": { "match": { "description": "tai nghe chống ồn" } } } },
      { "knn": { "field": "embedding", "query_vector": [ ... ], "k": 100, "num_candidates": 500 } }
    ] } },
  "size": 10
}
```

*(Cú pháp theo mô hình retriever; chưa chạy.)*

### 5.1 OpenSearch khác ở đâu

- Nhiều **engine** kNN: Faiss (mặc định; HNSW, IVF, PQ/SQ), Lucene (HNSW, thêm flat từ 3.6), NMSLIB đã deprecated. [O1]
- Faiss giữ đồ thị trong **native memory ngoài heap**, có circuit breaker (mặc định 50%). [O1] Lập kế hoạch bộ nhớ vì thế khác với Lucene.
- Engine Lucene: `m`=16, `ef_construction`=100, `ef_search` bị bỏ qua (lấy bằng `k`); Faiss có `ef_search`=100. Tài liệu gợi ý Lucene cho quy mô dưới khoảng 10 triệu vector. [O1]
- RRF có từ 2.19, qua `score-ranker-processor` trong search pipeline, `rank_constant` mặc định 60. [O2]

Hai hệ **không** dùng chung cú pháp mapping vector hay hybrid query. Chuyển đổi giữa chúng là viết lại.

---

## 6. Những vấn đề hóc búa

### 6.1 Doc đã xoá sống lại

**Hiện tượng.** Đơn hàng đã xoá ở database vẫn hiện trong kết quả tìm kiếm, vài ngày một trường hợp.

**Nguyên nhân.** Xoá trên index không để lại dấu vết lâu dài. Version của doc đã xoá chỉ còn trong một khoảng ngắn do `index.gc_deletes` quy định, mặc định 60 giây. [E2][E3] Sau đó một lệnh ghi cũ (version 41) không còn gì để so và được nhận như doc mới.

Phân biệt hai trường hợp (Lab 2, mô phỏng):

- Phát lại **trọn chuỗi** 41, 42, 43 theo thứ tự: doc sống lại trong chốc lát rồi bị xoá lần nữa. Tự hội tụ.
- Chỉ bản **41** đến muộn, không kèm lệnh xoá: sống lại **vĩnh viễn**. Nguồn điển hình: xử lý lại một record từ DLQ, job backfill đọc hàng trước khi nó bị xoá rồi ghi sau, hai pipeline cùng ghi một index.

**Cách hệ thống xử lý và giới hạn.** External version chặn được trong cửa sổ tombstone, không chặn ngoài cửa sổ đó.

**Phát hiện.** Đối soát id: id có ở index mà không có ở nguồn.

**Xử lý.** (a) **Soft delete**: thay vì xoá, ghi `{"deleted": true}` với version mới; version được giữ cùng doc; lọc bằng filtered alias; dọn định kỳ những doc xoá đã cũ hơn thời gian lưu của mọi đường có thể phát lại. (b) Tăng `index.gc_deletes`: chỉ nới cửa sổ, tốn thêm bộ nhớ ◇. (c) Không cho đường ghi nào đi vòng qua hàng đợi có thứ tự.

### 6.2 Document ghép từ nhiều bảng và fan-out

**Hiện tượng.** Index đơn hàng nhúng `customer_name`, `items[]`. Đổi tên một khách hàng lớn phải cập nhật hàng trăm nghìn doc; thỉnh thoảng doc trộn dữ liệu mới và cũ.

**Nguyên nhân.** Index không join (SRCH-03) nên phải denormalize. Doc phụ thuộc nhiều hàng nên **không có một version đơn điệu sẵn**: version của `orders` không tăng khi `customers` đổi; hai sự kiện từ hai topic không có thứ tự chung.

**Cách xử lý.**

1. **Coi sự kiện là tín hiệu, không là dữ liệu**: nhận sự kiện, lấy ra id đơn hàng, đọc trạng thái hiện tại bằng **một** câu SQL (một snapshot), rồi index.
2. Version lấy từ một cột tổng hợp `search_version` trên `orders`, được trigger tăng khi bất kỳ phần nào của doc đổi, và đọc **trong cùng câu SQL** đó. Đổi lại, trigger fan-out làm transaction đổi tên khách hàng rất nặng và khoá nhiều hàng.
3. Thay thế: một indexer duy nhất xử lý tuần tự theo id đơn hàng (gom mọi tín hiệu vào một topic partition theo `order_id`), khi đó luôn đọc mới hơn lần đọc trước, miễn đọc từ primary. Đọc từ replica trễ sẽ phá điều này.
4. Với dữ liệu đổi thường xuyên và fan-out lớn, cân nhắc **không nhúng**: chỉ lưu `customer_id` rồi ghép ở tầng ứng dụng.

**Phát hiện.** Đo độ sâu hàng đợi fan-out; đối soát theo mẫu từng field.

### 6.3 Độ trễ và read-your-writes

**Hiện tượng.** Người dùng tạo bản ghi, chuyển sang trang danh sách, không thấy.

**Nguyên nhân.** Độ trễ cộng dồn: commit → connector đọc WAL → Kafka → indexer gom bulk → ghi → **refresh** (SRCH-02). Ứng dụng không thực hiện lệnh index nên không thể gắn `refresh=wait_for` cho nó.

**Xử lý.** Đọc bản ghi vừa sửa từ database gốc theo id; hoặc UI chèn tạm kết quả của chính người dùng; hoặc API trả về version và client chờ tới khi index đạt version đó (tốn kém, chỉ cho luồng cần thiết). Đừng ép `refresh=true` mỗi lệnh: nó tạo vô số segment nhỏ.

**Phát hiện.** Đo trễ đầu cuối: lấy `source.ts_ms` của sự kiện [D1] so với lúc ghi xong; theo dõi cả consumer lag. Một pipeline im lặng vì không có thay đổi và một pipeline chết trông giống nhau, nên cần heartbeat.

### 6.4 Slot bị bỏ quên làm đầy đĩa database gốc

**Hiện tượng.** Connector dừng từ tối thứ Sáu; sáng thứ Hai `pg_wal` đầy, **database chính** ngừng.

**Nguyên nhân.** Slot giữ WAL kể cả khi không ai kết nối. [P1] `max_slot_wal_keep_size` mặc định `-1`, tức không giới hạn. [P2] Lab 1: slot không được đọc giữ 107 MB WAL sinh ra bởi một bảng **khác**. Trường hợp kín đáo hơn: database được capture ít thay đổi trong khi database khác cùng instance ghi nhiều, LSN của slot không tiến; dùng `heartbeat.interval.ms` và `heartbeat.action.query`. [D1]

**Đánh đổi.** Đặt `max_slot_wal_keep_size` cứu primary nhưng slot vượt ngưỡng có thể mất WAL cần thiết [P2], khi đó phải snapshot lại toàn bộ.

**Failover.** Tài liệu Debezium 2.3.4 nói slot không được chép sang replica và phải tạo lại trên primary mới trước khi ứng dụng ghi. [D1] Đây là mô tả cũ: PostgreSQL đời mới có đồng bộ **failover slot** sang standby, cần bật `failover` trên slot và `sync_replication_slots` (mặc định `off`) cùng vài điều kiện khác. [P1][P2]

**Phát hiện.**

```sql
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots;
```

### 6.5 Reindex và backfill trong khi dòng thay đổi vẫn chảy

**Hiện tượng.** Đổi mapping hoặc đổi model embedding, cần xây index mới mà không dừng ghi.

**Nguyên nhân.** Bản chép và bản trực tiếp **đua nhau**: backfill đọc hàng ở trạng thái cũ, ghi sau sự kiện mới hơn.

**Xử lý.**

1. Tạo index mới. Cho một **consumer thứ hai** ghi thay đổi trực tiếp vào đó ngay.
2. Backfill từ database gốc, dùng **cùng** external version: bản cũ hơn tự nhận 409.
3. Lệnh xoá trong lúc backfill: dùng soft delete ở index mới (6.1), nếu không hàng đã đọc có thể được ghi lại sau khi tombstone hết hạn.
4. Đối soát, rồi đổi alias nguyên tử (SRCH-05).

Sai thứ tự (backfill xong mới bật consumer) tạo một khoảng trống mất thay đổi.

### 6.6 Đối soát: biết mình lệch bao nhiêu

Mọi pipeline rồi sẽ lệch: bug transform, record vào DLQ, script sửa tay. Không đo thì người dùng là hệ giám sát.

| Tầng | Cách | Bắt được |
|---|---|---|
| Đếm | `count` hai bên theo ngày tạo | Thiếu, thừa hàng loạt |
| Băm theo khoảng | Chia theo dải id; so tổng hash của `(id, version)` | Lệch version |
| Quét so khớp | Duyệt index bằng PIT + `search_after` (SRCH-04), so với nguồn | Đúng id nào |
| Mẫu nội dung | So từng field một mẫu ngẫu nhiên | Bug transform (version khớp nhưng nội dung sai) |

Vì dữ liệu đang đổi, chỉ kết luận lệch khi một id vẫn lệch sau lần kiểm thứ hai cách vài phút. Sửa bằng cách **phát lại qua pipeline** (đẩy id vào hàng đợi), không ghi tay vào index; nếu version ở index đã cao hơn do lỗi, cần xoá doc rồi ghi lại sau khi tombstone hết hạn, hoặc reindex.

### 6.7 Vector search: recall tụt mà không ai thấy

**Hiện tượng.** Latency đẹp, không lỗi, nhưng kết quả đúng hay vắng mặt. Đặc biệt sau khi thêm bộ lọc, bật lượng tử hoá, hoặc đổi số segment.

**Nguyên nhân.** Tìm xấp xỉ không báo nó đã bỏ sót gì.

- **Segment và ứng viên.** Lab 3: 10 segment và 10 ứng viên mỗi segment cho recall@10 = 0,772; 200 ứng viên cho 0,998 nhưng latency từ 5,8 lên 19,1 ms. Cùng tham số, cấu trúc segment khác cho recall khác (0,772 so với 0,613 ở 3 segment): nhiều đồ thị nghĩa là tổng số ứng viên được xét nhiều hơn. Force merge do đó có thể **làm recall đổi** dù query không đổi.
- **Bộ lọc.** Lucene lọc **trong lúc** duyệt đồ thị nên vẫn trả đủ `k`. Nếu tập qua lọc không lớn hơn `num_candidates`, hoặc việc duyệt đã thăm nhiều nút hơn số doc khớp, nó chuyển sang quét chính xác trên tập đã lọc. [V4] Vì thế latency theo độ chọn lọc **không đơn điệu**: đắt nhất thường ở khoảng giữa (diễn giải). Dùng `post_filter` thì ngược lại, có thể trả ít hơn `k`. [V4]
- **Lượng tử hoá.** Giảm recall nếu không rescore. [V2]

**Phát hiện.** Lấy một tập truy vấn thật, tính đáp án chính xác bằng `script_score`, đo recall@k theo lịch và sau mỗi thay đổi cấu hình. Đo riêng cho nhóm truy vấn có lọc.

**Xử lý.** Tăng `num_candidates`; rescore; giảm số segment cho index ít ghi; đủ page cache; tách index theo chiều lọc chính nếu nó luôn có mặt.

**Lưu ý thêm.** Đổi model embedding là đổi **không gian toạ độ**: vector cũ và mới không so được, phải reindex toàn bộ (6.5). Lưu tên và phiên bản model trong doc, và lưu embedding theo hash nội dung để không phải sinh lại khi backfill.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Có `@Transactional` bao cả lệnh index thì an toàn"
> Transaction của database không rollback được HTTP request đã gửi tới search.

> [!question]- "Kafka bảo đảm thứ tự nên không cần version"
> Chỉ trong một partition, và chỉ khi mọi đường ghi đi qua đó. DLQ, backfill và gửi lại phá giả định này.

> [!question]- "LSN tăng dần nên bỏ mọi sự kiện có LSN nhỏ hơn cái đã thấy"
> Sai. Lab 1 cho thấy thay đổi phát sau có LSN nhỏ hơn.

> [!question]- "External version giải quyết mọi thứ, kể cả xoá"
> Tombstone có hạn (mặc định 60 giây). [E3]

> [!question]- "Vector search trả top-k đúng nhất"
> HNSW là xấp xỉ. Muốn chính xác phải quét (`script_score`). [V3]

> [!question]- "Điểm hybrid cao nghĩa là liên quan cao"
> Điểm RRF chỉ là hàm của thứ hạng, không so được giữa hai truy vấn để đặt ngưỡng.

---

## 8. Phòng thí nghiệm

> [!info] Phần nào đã chạy thật
> - **Lab 1**: chạy thật trên PostgreSQL 16.16 (plugin `test_decoding`, không có Debezium hay Kafka).
> - **Lab 2**: **mô phỏng** bằng Python các quy tắc trong tài liệu, không phải Elasticsearch.
> - **Lab 3**: chạy thật trên **thư viện Lucene 10.5.0** (OpenJDK 21, 2 vCPU), không qua Elasticsearch/OpenSearch.
> - Các lệnh REST trong bài: **chưa chạy** (không cài được Elasticsearch/OpenSearch).

### Lab 1 — Thứ tự commit, gửi lại, WAL bị giữ

```sql
-- cần wal_level = logical
SELECT pg_create_logical_replication_slot('s','test_decoding');
-- phiên A: BEGIN; UPDATE orders SET status='PAID' WHERE id=1;
-- phiên B: BEGIN; UPDATE orders SET status='PAID' WHERE id=2; COMMIT;
-- phiên A: COMMIT;
SELECT * FROM pg_logical_slot_peek_changes('s',NULL,NULL);  -- chạy 2 lần
SELECT * FROM pg_logical_slot_get_changes('s',NULL,NULL);   -- tiêu thụ
```

Quan sát: hàng 2 được phát trước hàng 1 dù LSN lớn hơn; hai lần `peek` cho output giống hệt (chưa xác nhận thì nhận lại); sau `get` không còn gì; ghi 200 000 hàng vào bảng khác rồi checkpoint, lượng WAL slot giữ từ 344 byte lên 107 MB. Nhớ `pg_drop_replication_slot('s')`.

### Lab 2 — Version và tombstone (mô phỏng)

| Kịch bản | Trạng thái cuối của doc |
|---|---|
| Đến sai thứ tự 42 rồi 41, không version | `PAID` (sai) |
| Như trên, external version | `REFUNDED` (đúng) |
| Xoá ở 43, bản 41 đến sau 30 giây | không có doc (đúng) |
| Xoá ở 43, bản 41 đến sau 120 giây | `PAID` sống lại |
| Soft delete, bản 41 đến sau 120 giây | vẫn là đã xoá |
| Phát lại trọn 41, 42, 43 sau 120 giây | không có doc (hội tụ) |

Bài tập: lặp lại trên Elasticsearch thật, đặt `index.gc_deletes` ngắn để quan sát nhanh.

### Lab 3 — Recall của HNSW

50 000 vector đơn vị ngẫu nhiên 64 chiều, 200 truy vấn, `DOT_PRODUCT`, tắt auto merge. Quét chính xác: 10,16 ms mỗi truy vấn.

| Ứng viên mỗi segment | 10 segment: recall@10 / ms | 3 segment: recall@10 / ms |
|---|---|---|
| 10 | 0,772 / 5,83 | 0,613 / 5,56 |
| 50 | 0,934 / 10,08 | 0,872 / 6,08 |
| 200 | 0,998 / 19,08 | 0,980 / 7,26 |

Với bộ lọc giữ 1% doc, `k`=10: vẫn trả đủ 10 hit, 6,78 ms (10 segment) và 1,35 ms (3 segment).

Đọc kết quả thận trọng: vector ngẫu nhiên là trường hợp xấu, không giống embedding thật; tập nhỏ nên quét chính xác vẫn cạnh tranh được; `k` ở đây là tham số của `KnnFloatVectorQuery` áp cho từng segment rồi lấy top 10. Đừng mang các con số này đi định cỡ hệ thống.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Dual write có external version từ cột `version`. Còn lỗi nào?
> Mất lệnh: tiến trình chết giữa commit DB và lệnh index. Version chỉ sửa thứ tự.

> [!question]- Câu 2. Indexer nhận 409 khi ghi version 41 trong khi index đang ở 42. Làm gì?
> Coi là đã xử lý, commit offset. Đồng thời đếm; tỷ lệ tăng đột biến có thể là version bị đi lùi.

> [!question]- Câu 3. Vì sao backfill không làm hỏng dữ liệu mới nếu dùng external version, nhưng vẫn có thể làm sống lại doc đã xoá?
> Bản cũ hơn doc đang có bị 409. Doc đã xoá thì sau cửa sổ tombstone không còn version để so.

> [!question]- Câu 4. 20 triệu vector 1024 chiều float32, 1 replica. Dữ liệu thô? Với int8?
> 20e6 × 1024 × 4 = khoảng 82 GB mỗi bản, 164 GB cả replica. int8 cần khoảng một phần tư trong page cache (khoảng 41 GB cả hai bản), cộng đồ thị; đĩa vẫn giữ bản float.

> [!question]- Câu 5. Doc A hạng 1 BM25, không có trong kNN. Doc B hạng 20 ở cả hai. `k`=60, ai cao hơn?
> A = 1/61 = 0,0164. B = 2/80 = 0,025. B cao hơn, miễn là `rank_window_size` từ 20 trở lên.

> [!question]- Câu 6. Sau force merge, recall đo được giảm. Vì sao có thể?
> Ít đồ thị hơn nên tổng ứng viên được xét ít hơn với cùng tham số. Tăng `num_candidates`.

---

## 10. Checklist thực hành

- [ ] Không có dual write; thay đổi đến index qua CDC hoặc outbox.
- [ ] `_id` là khoá nghiệp vụ; mọi lệnh ghi và xoá mang external version từ nguồn.
- [ ] 409 được đếm riêng; lỗi khác có retry và DLQ; xử lý lại DLQ vẫn giữ version.
- [ ] Có chiến lược xoá (soft delete hoặc chứng minh được không đường nào phát lại quá cửa sổ).
- [ ] Cảnh báo WAL bị slot giữ; đã quyết định `max_slot_wal_keep_size`; đã thử failover database.
- [ ] Đo trễ đầu cuối; có heartbeat.
- [ ] Đã diễn tập xây lại index từ đầu và biết mất bao lâu.
- [ ] Có job đối soát.
- [ ] `index_options` khai tường minh; đo recall định kỳ, cả truy vấn có lọc.
- [ ] Ghi lại model embedding và phiên bản trong doc.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben]] · [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25]] · [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation]] · [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| internal/external/external_gte, 409, không cần thứ tự chặt, real-time | E1 |
| Version của doc xoá được giữ một thời gian theo `gc_deletes`; mặc định 60 giây | E2, E3 |
| `_seq_no`, `_primary_term` | E4 |
| Hành vi Confluent sink | C1 |
| Logical decoding, cấu trúc sự kiện, snapshot, tombstone, at-least-once, slot và failover (2.3.4), heartbeat | D1 |
| Slot giữ WAL; gửi lại sau crash; failover slot | P1 |
| `max_slot_wal_keep_size` = -1; `sync_replication_slots` = off | P2 |
| `dense_vector`: similarity, chiều, kiểu, index_options, lượng tử hoá, oversample | V1 |
| Page cache, chi phí dựng đồ thị, recall khi lượng tử | V2 |
| Exact so với approximate | V3 |
| `k`/`num_candidates` theo shard, lọc, quét chính xác, hybrid bằng boost | V4 (8.11) |
| File đồ thị, ngưỡng 100 | U1 |
| RRF Elasticsearch | R1 |
| Engine kNN OpenSearch | O1 |
| RRF và chuẩn hoá ở OpenSearch | O2 |
| Phiên bản, giấy phép | L1–L4 |
| Thứ tự commit so với LSN, WAL 107 MB | Lab 1 |
| Recall và latency | Lab 3 |

### Danh mục nguồn

- **E1** https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-index
- **E2** https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-delete
- **E3** https://www.elastic.co/guide/en/elasticsearch/reference/8.8/docs-delete.html
- **E4** https://www.elastic.co/docs/reference/elasticsearch/rest-apis/optimistic-concurrency-control
- **C1** https://docs.confluent.io/kafka-connectors/elasticsearch/current/overview.html
- **D1** https://docs.redhat.com/en/documentation/red_hat_build_of_debezium/2.3.4/html/debezium_user_guide/debezium-connector-for-postgresql
- **P1** https://www.postgresql.org/docs/current//logicaldecoding-explanation.html
- **P2** https://www.postgresql.org/docs/18/runtime-config-replication.html
- **V1** https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/dense-vector
- **V2** https://www.elastic.co/docs/solutions/search/vector/knn/approximate-knn
- **V3** https://www.elastic.co/docs/solutions/search/vector/knn
- **V4** https://www.elastic.co/guide/en/elasticsearch/reference/8.11/knn-search.html
- **U1** https://lucene.apache.org/core/10_5_0/core/org/apache/lucene/codecs/lucene99/Lucene99HnswVectorsFormat.html
- **R1** https://www.elastic.co/docs/reference/elasticsearch/rest-apis/reciprocal-rank-fusion
- **O1** https://docs.opensearch.org/3.6/mappings/supported-field-types/knn-methods-engines/
- **O2** https://opensearch.org/blog/introducing-reciprocal-rank-fusion-hybrid-search/
- **L1** https://www.elastic.co/docs/release-notes/elasticsearch
- **L2** https://www.elastic.co/pricing/faq/licensing
- **L3** https://github.com/opensearch-project/OpenSearch/releases
- **L4** https://github.com/opensearch-project/OpenSearch

> Lưu ý trung thực: (1) Không có lab nào chạy trên Elasticsearch, OpenSearch, Debezium hay Kafka. (2) Các điểm ◇ chưa đối chiếu: mẫu outbox và bảng so sánh của nó; cách phân loại lỗi 429/mapping trong bulk; LSN đi lùi khi chuyển sang cluster mới; chi phí bộ nhớ khi tăng `gc_deletes`. (3) Phần sau cũng là suy luận của tôi chứ không trích tài liệu: thứ tự LSN theo từng hàng, lý do `version + 1` an toàn, rủi ro dùng offset Kafka, các quy trình ở 6.2, 6.5, 6.6, mô tả cách HNSW duyệt tầng, và các phép tính dung lượng. (4) Tôi chưa kiểm tra OpenSearch có hành xử external version và giữ version sau xoá giống hệt không. (5) Bộ lọc kNN và `num_candidates` lấy từ tài liệu 8.11, bản hiện hành có thể khác. (6) Debezium 2.3.4 là bản cũ.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|SRCH-05 Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|SRCH-04 Thực thi truy vấn và aggregation]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
