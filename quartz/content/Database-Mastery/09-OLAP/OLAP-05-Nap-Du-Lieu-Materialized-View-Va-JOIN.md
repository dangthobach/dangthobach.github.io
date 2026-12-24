---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, olap, clickhouse, ingestion, async-insert, materialized-view, refreshable-materialized-view, dictionary, join, kafka, cdc, exactly-once, learning]
aliases: [ClickHouse insert batching, async insert, materialized view ClickHouse, refreshable materialized view, ClickHouse dictionary, ClickHouse JOIN algorithms, Kafka engine, exactly-once ClickHouse]
---

# OLAP-05 — Nạp dữ liệu và materialized view: insert theo lô, MV là trigger, dictionary, JOIN, Kafka/CDC

> **Bài này dành cho ai?** Bạn sắp dựng đường ống đưa dữ liệu từ ứng dụng, Kafka hoặc CDC của một OLTP vào ClickHouse và dựng các bảng tổng hợp phía sau. Bạn cần hiểu vì sao materialized view ở đây **không** giống của PostgreSQL, JOIN ăn bộ nhớ ở đâu, và "exactly-once" thật ra được ghép từ những mảnh nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Columnar OLAP. Bài này dựa trực tiếp vào [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree]] (aggregate state, ReplacingMergeTree) và [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan]] (khử trùng lặp block).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao 1000 insert một hàng tệ hơn hẳn 1 insert 1000 hàng, và async insert sửa điều đó bằng cách nào?
> 2. Materialized view của ClickHouse chạy lúc nào, trên dữ liệu nào?
> 3. Một view có `JOIN` sẽ bỏ sót thay đổi nào?
> 4. Một view lỗi giữa chừng thì bảng nguồn và các view khác ở trạng thái gì?
> 5. Hash join đặt bảng nào vào RAM, và điều gì xảy ra khi nó không vừa?
> 6. Nạp từ Kafka: mất ở đâu, trùng ở đâu, và chặn bằng gì?

> [!summary] TL;DR (8 dòng)
> 1. Chi phí của một `INSERT` là **chi phí tạo một part**, gần như không phụ thuộc số hàng. Vì vậy: gom lô lớn, hoặc để server gom hộ bằng **async insert**.
> 2. **Incremental materialized view là trigger trên insert**: chạy `SELECT` của nó trên **đúng block vừa chèn**, ghi kết quả vào bảng đích.
> 3. Hệ quả: view không thấy dữ liệu cũ, không thấy `UPDATE`/`DELETE` của bảng nguồn, và với `JOIN` chỉ bảng trái nhất kích hoạt nó.
> 4. Insert vào bảng nguồn và các view **không nguyên tử** với nhau.
> 5. **Refreshable MV** chạy lại trọn truy vấn theo lịch và thay kết quả: hợp với truy vấn mà cách tăng dần không biểu diễn được.
> 6. **Dictionary** là bảng tra khoá-giá trị nằm trong RAM, cho phép "join" bằng một lần tra băm.
> 7. **Hash join** nạp vế phải vào RAM; bản hiện hành tự tràn xuống đĩa khi vượt ngưỡng, với điều kiện.
> 8. Đường ống Kafka/CDC cho **at-least-once**; "exactly-once" đạt được bằng **lô xác định + khử trùng lặp block**, và lùi về **ReplacingMergeTree** khi điều kiện đó không giữ được.

---

## 0. Ẩn dụ: bưu cục và băng chuyền phân loại

Bưu cục không cho xe chạy mỗi khi có một lá thư. Thư được **gom vào bao**; đủ bao hoặc tới giờ thì xe chạy. Khi một bao tới trung tâm, nó đi qua **băng chuyền**: mỗi trạm trên băng chuyền nhìn **đúng bao đó** và cập nhật sổ thống kê của mình (số thư theo tỉnh, theo loại). Không trạm nào quay lại lục các bao của hôm qua.

| Ở bưu cục | Trong ClickHouse |
|---|---|
| Một chuyến xe cho mỗi bao | Một part cho mỗi insert |
| Gom thư vào bao tại quầy | Client gom lô |
| Bưu cục tự gom hộ thư lẻ, tới giờ thì đóng bao | Async insert |
| Trạm thống kê trên băng chuyền, chỉ nhìn bao đang đi qua | Incremental materialized view |
| Cuối ngày kiểm kê lại toàn bộ kho | Refreshable materialized view |
| Bảng tra mã bưu chính dán sẵn trên tường | Dictionary |
| Xe hỏng giữa đường, bưu cục gửi lại nguyên bao; trung tâm nhận ra số niêm phong | Retry + khử trùng lặp block |

---

## 1. Insert: đơn vị là lô, không phải hàng

### 1.1 Vì sao lô nhỏ là kẻ thù

Mỗi insert đồng bộ tạo **một part** (mỗi partition bị chạm một part). [C5] Tạo part nghĩa là: sắp xếp, nén từng cột, ghi một thư mục nhiều file, và với bảng replicated là khoảng mười mục trong Keeper (xem OLAP-04). Các chi phí này gần như cố định theo part, nên 1000 insert một hàng tốn gấp cỡ 1000 lần một insert 1000 hàng, **và** để lại 1000 part cho merge dọn. Vượt quá sức merge là lỗi `Too many parts` ở OLAP-02.

Trong lab, 50 insert một hàng liên tiếp tạo đúng 50 part.

Khi một insert lớn đi vào, server cắt nó thành các block theo `min_insert_block_size_rows` (1 048 449 trên bản lab) và `min_insert_block_size_bytes` (khoảng 256 MiB); mỗi block thành một part. Lab ở OLAP-02 cho thấy một `INSERT ... SELECT` 4 triệu hàng tạo bốn part.

### 1.2 Async insert: server gom hộ

Khi client không gom được (hàng nghìn tiến trình nhỏ, mỗi tiến trình vài hàng mỗi giây), async insert chuyển việc gom sang server: dữ liệu của nhiều lệnh `INSERT` được đệm trong bộ nhớ và ghi thành part khi **điều kiện đầu tiên** trong ba điều kiện xảy ra [C3]:

| Ngưỡng | Setting | Mặc định (mã nguồn mở) |
|---|---|---|
| Kích thước bộ đệm | `async_insert_max_data_size` | 10 MiB |
| Thời gian từ lệnh đầu | `async_insert_busy_timeout_ms` (max) | 200 ms |
| Số lệnh đã gom | `async_insert_max_query_number` | 450 |

Từ bản 24.2 timeout là **thích nghi**: dao động từ 50 ms tới mức tối đa theo tốc độ dữ liệu tới. [C3] Bộ đệm tách riêng theo "hình dạng" của lệnh insert và tổ hợp setting; trong cụm, bộ đệm nằm trên từng node. [C3] Async insert chạy qua giao thức HTTP và native TCP. [C3]

Setting quyết định ngữ nghĩa là `wait_for_async_insert` [C3]:

- `1` (mặc định, được khuyên dùng): server chỉ xác nhận **sau khi bộ đệm đã được ghi xuống**. Lỗi quay về client. Client chờ lâu hơn (tới hết timeout) nhưng OK có nghĩa.
- `0`: xác nhận ngay khi dữ liệu vào bộ đệm. Lỗi lúc ghi chỉ nằm trong log của server; không có hàng đợi thư chết; server sập là mất phần đang đệm. Tài liệu khuyên mạnh là không dùng.

Một chi tiết về lỗi: dữ liệu được phân tích và kiểm kiểu **lúc ghi xuống**; nếu một hàng trong một lệnh hỏng thì toàn bộ dữ liệu của lệnh đó bị từ chối. [C3]

Về khử trùng lặp: từ 26.2 nó áp dụng cho cả insert đồng bộ lẫn async, điều khiển bằng `deduplicate_insert` (mặc định `enable`), tính **theo từng lệnh của người dùng**. [C3]

So với bảng `Buffer` đời cũ: async insert không cần DDL thêm, và ở chế độ mặc định dữ liệu đã nằm trên đĩa trước khi xác nhận, còn bảng `Buffer` mất phần đệm khi sập. [C3]

### 1.3 Bậc thang lựa chọn cho phía ghi

| Tình huống | Cách ghi |
|---|---|
| Một vài tiến trình nạp, chủ động được | Client gom lô lớn (hàng chục nghìn tới hàng triệu hàng), insert đồng bộ |
| Rất nhiều client nhỏ, không gom được | `async_insert = 1`, `wait_for_async_insert = 1` |
| Telemetry chấp nhận mất | Như trên; chỉ cân nhắc `wait_for_async_insert = 0` khi mất dữ liệu thật sự không sao |

---

## 2. Incremental materialized view: trigger trên insert

![[Database-Mastery/assets/dbm-olap-05-materialized-view-la-trigger.svg]]

### 2.1 Định nghĩa đúng

Trong PostgreSQL, materialized view là **ảnh chụp kết quả** của một truy vấn, làm mới bằng `REFRESH`. Trong ClickHouse, incremental materialized view là **một trigger**: mỗi khi một block được chèn vào bảng nguồn, engine chạy `SELECT` của view **trên block đó** và ghi kết quả vào bảng đích (mệnh đề `TO`). Kết quả từng phần được gộp dần ở bảng đích. [C1]

Dạng chuẩn gồm ba đối tượng:

```sql
CREATE TABLE raw (ts DateTime, user_id UInt64, amount UInt32) ENGINE = MergeTree ORDER BY ts;

CREATE TABLE daily (day Date,
    orders  SimpleAggregateFunction(sum, UInt64),
    revenue SimpleAggregateFunction(sum, UInt64),
    users   AggregateFunction(uniq, UInt64))
ENGINE = AggregatingMergeTree ORDER BY day;

CREATE MATERIALIZED VIEW mv_daily TO daily AS
SELECT toDate(ts) AS day, count() AS orders, sum(amount) AS revenue, uniqState(user_id) AS users
FROM raw GROUP BY day;
```

Hàm gộp trong view dùng hậu tố `State` để lưu **trạng thái dở** vào bảng `AggregatingMergeTree`; đọc thì dùng hậu tố `Merge`. Tổng đơn giản có thể dùng `SummingMergeTree`. [C1] Đây chính là máy móc ở OLAP-03: mỗi block sinh một hàng trạng thái cho mỗi khoá; merge nền gộp chúng; truy vấn gộp lần cuối.

### 2.2 Thấy bằng lab

Ba insert, mỗi cái 1000 hàng; view được tạo **sau** insert đầu tiên:

| Quan sát | Kết quả |
|---|---|
| Số hàng ở `daily` ngay sau `CREATE MATERIALIZED VIEW` | 0 |
| Sau hai insert tiếp: nội dung thô của `daily` | 2 hàng cùng ngày, mỗi hàng `orders = 1000`, `uniq = 500` |
| Đọc đúng: `sum(orders)`, `uniqMerge(users)` | 2000 và 1000 |
| Sự thật trong `raw` | 3000 hàng (1000 hàng đầu không bao giờ vào `daily`) |
| Sau `ALTER TABLE raw DELETE` 1000 hàng | `raw`: `uniq` còn 500; `daily`: `uniqMerge` **vẫn 1000** |

Và một view "ngây thơ" `SELECT count() AS n, max(ts) FROM raw`: sau khi chèn 7 hàng vào bảng đang có 2000 hàng, nó ghi `n = 7`.

### 2.3 Quy tắc suy ra từ "trigger trên block"

1. **Phạm vi là block.** Mọi hàm gộp, `DISTINCT`, window, `LIMIT` trong view chỉ tính trong block đang chèn. Muốn có nghĩa toàn cục phải dùng dạng gộp được (state) và gộp lại khi đọc.
2. **Không hồi tố.** Dữ liệu có trước khi tạo view không vào bảng đích. Backfill là việc riêng (`INSERT INTO daily SELECT ... FROM raw WHERE ...` với cùng biểu thức).
3. **Chỉ insert kích hoạt.** Mutation, lightweight delete/update, `DROP PARTITION`, TTL trên bảng nguồn **không** lan sang bảng đích (lab ở trên; trang tài liệu tôi đọc không nêu điểm này một cách tường minh, ◇ ngoài phần đã quan sát).
4. **`JOIN`: chỉ bảng trái nhất kích hoạt.** Bảng bên phải được đọc tại thời điểm insert; thay đổi về sau của nó không cập nhật kết quả đã ghi. Tài liệu khuyên dùng dictionary cho tra cứu đơn giản và bảo đảm dữ liệu vế phải có trước khi hàng nguồn tới. [C1] Lab: hàng chèn vào `raw` *trước* khi `dim` có khách 42 được ghi với `tier` rỗng; hàng chèn *sau* có `tier = 'gold'`; hàng đầu không bao giờ được sửa.
5. **`UNION ALL` không dùng trực tiếp**; mỗi nhánh một view cùng ghi vào một bảng đích. [C1]
6. **CTE không đệ quy được nội tuyến**, tức chạy lại ở mỗi insert. [C1]
7. **Chi phí nằm trên đường ghi.** View nặng hoặc có `JOIN` làm tăng độ trễ insert. [C1]

### 2.4 Thứ tự và lỗi

Với `parallel_view_processing = 0` (mặc định), các view chạy **tuần tự** theo thứ tự UUID; bật lên thì chạy song song: thông lượng insert tốt hơn, CPU và bộ nhớ cao hơn, không còn bảo đảm thứ tự. Chế độ tuần tự cho ngữ nghĩa lỗi rõ ràng hơn. [C1]

Không có giao dịch bao quanh. Lab: bảng `raw` có ba view; view thứ ba cố tình ném lỗi với một giá trị. Chèn giá trị đó:

- Client nhận lỗi `boom ... while executing FUNCTION throwIf`.
- `raw` **đã có** hàng mới (2009 → 2010).
- `daily` **đã được cộng** (2009 → 2010).
- `bad_target` không có gì.

Với `materialized_views_ignore_errors = 1` thì insert trả OK và view lỗi bị bỏ qua lặng lẽ.

Hệ quả cho phía gửi: sau một lỗi, **gửi lại nguyên lô** là cách duy nhất đưa mọi bảng về trạng thái đủ, và nó chỉ không sinh trùng nhờ khử trùng lặp block. Trên bản lab `deduplicate_blocks_in_dependent_materialized_views = 1`, tức block gửi lại cũng được khử ở các bảng đích của view; điều kiện để cơ chế này hoạt động là bảng có lưu nhật ký khử trùng (bảng replicated, hoặc bảng thường có `non_replicated_deduplication_window` dương; xem OLAP-04). (◇ Tôi không chạy kịch bản retry đầy đủ qua view.)

### 2.5 View xếp tầng

View có thể nối chuỗi: bảng đích của view này là bảng nguồn của view kia. [C1] Mẫu thường gặp: dữ liệu thô → tổng hợp theo phút → tổng hợp theo giờ. Mỗi tầng thêm một lần ghi vào đường insert và một nơi nữa có thể lỗi giữa chừng.

---

## 3. Refreshable materialized view

Refreshable MV lưu kết quả của một truy vấn vào bảng đích và **chạy lại truy vấn trên toàn bộ dữ liệu theo lịch**; kết quả được thay thế một cách nguyên tử ở mỗi lần làm mới. [C2] Đây mới là thứ tương ứng với `REFRESH MATERIALIZED VIEW` của PostgreSQL, cộng thêm bộ lập lịch.

```sql
CREATE MATERIALIZED VIEW rmv REFRESH EVERY 1 MINUTE TO target AS SELECT ...;
SYSTEM REFRESH VIEW rmv;                     -- làm mới thủ công
```

- `APPEND` thay vì thay thế: mỗi lần chạy **thêm** hàng, dùng để chụp ảnh định kỳ. [C2]
- View có thể phụ thuộc view khác để chạy nối tiếp. [C2]
- Theo dõi ở `system.view_refreshes` (trạng thái, lần thành công gần nhất, lần kế tiếp). [C2]
- Cảnh báo trong tài liệu: view không được điều phối qua Keeper **quên thời điểm làm mới gần nhất**; sau khi server khởi động lại, tất cả có thể cùng làm mới một lúc. [C2]

Khi nào dùng: incremental MV xử lý từng block chèn và mở rộng tốt hơn cho phép gộp trên một bảng; refreshable MV dành cho truy vấn **không hợp với xử lý tăng dần**, như join phức tạp, hoặc chỉ cần tính lại toàn bộ định kỳ. [C2] Cái giá là độ trễ bằng chu kỳ làm mới và chi phí tính lại toàn bộ mỗi lần.

Lab: `CREATE MATERIALIZED VIEW lab.rmv REFRESH EVERY 1 SECOND ENGINE = MergeTree ORDER BY day AS SELECT toDate(ts) day, count() c FROM lab.raw GROUP BY day` chạy được trên bản nhúng; sau 3 giây bảng có đủ bốn ngày với số đếm đúng trên **toàn bộ** `raw` (kể cả dữ liệu có trước khi tạo view).

---

## 4. Dictionary: bảng tra trong RAM

Dictionary là một ánh xạ khoá → thuộc tính, nạp từ một nguồn (bảng ClickHouse, file, cơ sở dữ liệu ngoài) vào bộ nhớ theo một bố cục (`hashed`, `flat`, …), và được **nạp lại theo chu kỳ** `LIFETIME`. Truy cập bằng `dictGet` hoặc dùng như vế phải của `JOIN`. (◇ Định nghĩa và danh sách bố cục là kiến thức nền; hành vi dưới đây là lab.)

```sql
CREATE DICTIONARY lab.d_tier (user_id UInt64, tier String)
PRIMARY KEY user_id
SOURCE(CLICKHOUSE(DB 'lab' TABLE 'dim')) LAYOUT(HASHED()) LIFETIME(MIN 0 MAX 0);

SELECT dictGet('lab.d_tier', 'tier', toUInt64(42));                     -- gold
SELECT dictGetOrDefault('lab.d_tier', 'tier', toUInt64(43), 'none');    -- none
```

Quan sát:

- Chèn khách 43 vào bảng nguồn `dim`: dictionary **vẫn trả `none`** cho tới khi `SYSTEM RELOAD DICTIONARY`. Với `LIFETIME` dương, việc nạp lại tự diễn ra theo chu kỳ. Dictionary là **bản sao có độ trễ**, không phải view sống.
- `JOIN` với dictionary cho kế hoạch `Algorithm: DirectKeyValueJoin`: không dựng hash table cho truy vấn, mỗi hàng bên trái là một lần tra. Thuật toán `direct` được hỗ trợ bởi các kho đặc biệt như Dictionary, EmbeddedRocksDB và bảng MergeTree; chỉ cho `INNER` và `LEFT` join với khoá đẳng thức một cột. [S]

Vai trò trong đường ống: thay `JOIN` với bảng chiều trong materialized view. `dictGet` trong view vẫn là "giá trị tại lúc insert", nhưng không trả chi phí đọc lại bảng chiều cho mỗi block, và trên cụm mỗi node có bản dictionary riêng nên không gặp bài toán join phân tán của OLAP-04.

---

## 5. JOIN: thuật toán và bộ nhớ

### 5.1 Các thuật toán

| Thuật toán | Cách làm | Bộ nhớ | Ghi chú |
|---|---|---|---|
| `hash` | Nạp **vế phải** vào hash table trong RAM, quét vế trái và tra | Tỉ lệ với vế phải | Tổng quát nhất: mọi loại join và độ chặt, cả điều kiện `OR` [S] |
| `parallel_hash` | Như `hash`, dựng hash table trên nhiều luồng | Như trên | Nay cùng một cài đặt với `hash`; `parallel_hash_join_threshold` quyết định khi nào dựng song song [S][C6] |
| `grace_hash` | Chia vế phải thành các bucket theo hash của khoá; một bucket trong RAM, còn lại ra đĩa; xử lý lần lượt | Có giới hạn | Ngoài bộ nhớ ngay từ block đầu; chủ yếu để chẩn đoán, vì hash join thường đã tự tràn [S] |
| `full_sorting_merge` | Sắp cả hai vế theo khoá rồi trộn | Thấp nếu dữ liệu đã sắp sẵn theo khoá | Bản `parallel_` chia theo hash của khoá để chạy nhiều luồng [S] |
| `partial_merge` | Chỉ sắp trọn vế phải (ra đĩa, kèm min-max theo block), sắp vế trái từng phần | Thấp | Chậm [S] |
| `direct` | Tra từng khoá bên trái vào kho khoá-giá trị | Không dựng gì | Dictionary, EmbeddedRocksDB, MergeTree; chỉ `INNER`/`LEFT`, khoá một cột [S] |
| `inequality` | Join theo bất đẳng thức dựa trên sắp xếp | Giữ cả hai vế trong RAM | Dùng khi `ON` không có điều kiện bằng [S] |

Mặc định trên bản lab: `join_algorithm = 'direct,hash,inequality'`. Changelog 26.11 ghi `hash` và `parallel_hash` được gộp thành một cài đặt và `parallel_hash` rời khỏi giá trị mặc định (vẫn được chấp nhận). [C6]

### 5.2 Vế phải vào RAM, và bộ tối ưu thứ tự

Với hash join, **vế phải được nạp vào RAM**. [S] Quy tắc truyền thống vì thế là "bảng nhỏ đặt bên phải". Bản hiện hành giảm nhẹ gánh này: bộ tối ưu thứ tự join theo chi phí được bật mặc định từ 26.11, dùng thuật toán DPsub thay cho cách tham lam và mở rộng việc sắp lại sang outer, semi và anti join. [C6][C7] Kế hoạch `EXPLAIN` trên bản lab cho thấy ước lượng lực lượng hai vế (`f[no_stats~20000000] ⋈ d[no_stats~8000000]`) và một **runtime filter** áp lên vế trái (`RF1(k, k from lab.dimbig)`): engine dựng một bộ lọc từ khoá của vế phải để loại sớm hàng vế trái.

Trong lab, viết bảng lớn bên phải rồi so hai chế độ: `query_plan_join_swap_table = 'false'` mất 19,5 s; để `auto` mất 9,9 s.

### 5.3 Khi vế phải không vừa RAM

Bản 26.12 có **tràn tự động** cho hash join: `max_bytes_ratio_before_external_join` (0,5 trên bản lab) là tỉ lệ bộ nhớ khả dụng mà join được dùng; chạm ngưỡng thì hash join đẩy dữ liệu vế phải xuống đĩa và tiếp tục như một grace hash join (hoặc partial merge join khi kế hoạch cần giữ thứ tự dòng trái). Việc tràn **chỉ xảy ra khi grace hash chạy được phép join đó**: một cụm điều kiện bằng, loại join và độ chặt được hỗ trợ. Điều kiện `ON` có `OR` thì ở lại `hash` và có thể chạm giới hạn bộ nhớ mà không tràn. [S] Kế hoạch trên bản lab ghi `Algorithm: SpillingHashJoin(HashJoin)`.

Lab, join 20 triệu hàng với bảng chiều 8 triệu hàng (vế phải vài trăm MB):

| Cấu hình | Kết quả |
|---|---|
| `hash`, không giới hạn | 4,2–4,6 s |
| `hash`, `max_memory_usage` 200 MB, tràn **tắt** (`ratio = 0`) | Lỗi `MEMORY_LIMIT_EXCEEDED` sau 1,3 s |
| `hash`, 200 MB, tràn mặc định | Thành công, 7,0 s |
| `full_sorting_merge`, 200 MB | Lỗi `MEMORY_LIMIT_EXCEEDED` |
| `grace_hash`, tràn tắt | Bị từ chối ngay: cần một ngưỡng tràn khác 0 |
| `hash`, `max_bytes_in_join` 100 MB, tràn tắt | Lỗi `SET_SIZE_LIMIT_EXCEEDED` (đã dùng 256,88 MiB) |

Hai lưu ý từ mô tả tích hợp: chỉ cần **liệt kê** các thuật toán dựa trên sắp xếp trong `join_algorithm` (kể cả khi không được chọn) đã làm suy luận kiểu khoá chặt hơn và có thể làm kế hoạch `ORDER BY ... LIMIT` kém hiệu quả hơn; và việc đặt ngưỡng tràn khác 0 cũng có tác dụng phụ thứ hai. [S]

### 5.4 Cách nghĩ về JOIN trong OLAP

ClickHouse sinh ra cho bảng rộng đã phi chuẩn hoá. JOIN chạy được và ngày càng tốt, nhưng mỗi JOIN lớn là một phép toán có trạng thái tỉ lệ với một vế. Thứ tự ưu tiên thực dụng:

1. **Phi chuẩn hoá lúc nạp**: đưa thuộc tính cần lọc và gom nhóm vào bảng sự kiện (chấp nhận rằng nó là giá trị tại lúc nạp).
2. **Dictionary** cho bảng chiều nhỏ tới vừa.
3. **Lọc trước khi join**; giữ vế phải nhỏ.
4. JOIN lớn-lớn: bảo đảm có đường tràn xuống đĩa và đo thật.

---

## 6. Nạp từ Kafka và CDC: bài toán exactly-once

![[Database-Mastery/assets/dbm-olap-05-nap-kafka-exactly-once.svg]]

### 6.1 Engine Kafka

Bảng engine `Kafka` là một **consumer**: nó đọc từ topic, vị trí đọc được theo dõi theo consumer group nên mỗi message được tính một lần cho mỗi group. `SELECT` trực tiếp chủ yếu để gỡ lỗi. Để lưu dữ liệu, gắn một materialized view đọc từ bảng Kafka và ghi vào bảng MergeTree. [C4]

Thứ tự thao tác quyết định ngữ nghĩa: **offset được commit sau khi lô đã đi hết qua các materialized view**. Lỗi trước lúc commit dẫn tới việc đọc lại. [C4] Đó là at-least-once: không mất, có thể trùng. Trang tài liệu còn nêu một lỗ nhỏ theo hướng ngược lại: độ bền phụ thuộc `fsync_after_insert`, vì mất page cache có thể làm rơi hàng **sau khi** offset đã commit. [C4]

Mặc định đáng biết [C4]: `kafka_num_consumers` = 1; `kafka_flush_interval_ms` lấy theo `stream_flush_interval_ms` (7500 ms); `kafka_max_block_size` bằng `max_insert_block_size` chia cho số consumer; `kafka_skip_broken_messages` = 0; `kafka_handle_error_mode` = `default` (đặt `stream` thì có thêm cột ảo `_raw_message` và `_error` để hứng message hỏng). Cột ảo `_topic`, `_partition`, `_offset`, `_timestamp`, `_key` cho phép mang toạ độ Kafka vào bảng đích.

Có một biến thể **thử nghiệm** lưu offset trong Keeper (`kafka_keeper_path`, `kafka_replica_name`, cần bật `allow_kafka_offsets_storage_in_keeper`); tài liệu nói với nó, các message bị đọc lại cho phép bật khử trùng lặp. [C4] Trang này không dùng từ "exactly-once".

### 6.2 Ghép exactly-once từ các mảnh

Không có giao dịch chung giữa Kafka và ClickHouse. Cái đạt được là *hiệu quả* exactly-once, ghép từ:

1. **Commit offset sau khi ghi** (không mất).
2. **Lô xác định**: cùng một khoảng offset luôn sinh cùng một block, hoặc mang cùng `insert_deduplication_token`.
3. **Khử trùng lặp block** ở ClickHouse trong cửa sổ (OLAP-04): block gửi lại bị bỏ qua.

Mảnh 2 là mảnh hay vỡ. Engine Kafka tích hợp cắt lô theo thời gian và kích thước, nên sau khi khởi động lại, lô đọc lại **không nhất thiết** trùng ranh giới với lô cũ, và khử trùng theo hash block không bắt được. Một consumer tự viết (hoặc một connector) cắt lô theo **khoảng offset cố định** và đặt token theo `(topic, partition, offset đầu, offset cuối)` thì giữ được. (◇ Phân tích về ranh giới lô của engine Kafka là suy luận từ cơ chế, tôi không kiểm chứng bằng lab.)

### 6.3 Khi lô không xác định: khử trùng ở tầng dữ liệu

Lùi về tầng hai: làm cho **bản thân dữ liệu** idempotent.

- Bảng đích là `ReplacingMergeTree(version)` với `ORDER BY` là khoá nghiệp vụ; `version` lấy từ nguồn (offset Kafka, LSN của CDC, hoặc số phiên bản của bản ghi). Bản gửi lại có cùng khoá và cùng version: merge giữ một.
- Đọc đúng cần `FINAL` hoặc tự gộp; mọi giới hạn ở OLAP-03 áp dụng (không vượt partition, hội tụ dần).
- **Bảng tổng hợp phía sau thì không cứu được bằng cách này**: `SummingMergeTree`/`AggregatingMergeTree` đã cộng block trùng vào rồi thì không trừ ra được. Với các bảng đó chỉ có khử trùng lặp block (tầng một) hoặc xây lại.

### 6.4 CDC từ OLTP

CDC đưa mỗi thay đổi hàng của OLTP thành một sự kiện có thứ tự (LSN). Ánh xạ sang ClickHouse theo đúng mô hình ở OLAP-03:

| Sự kiện nguồn | Ghi vào ClickHouse |
|---|---|
| `INSERT` | Một hàng, `version = LSN`, `deleted = 0` |
| `UPDATE` | Một hàng mới cùng khoá, `version` lớn hơn |
| `DELETE` | Một hàng dấu xoá, `deleted = 1` |

Ba cái bẫy riêng của CDC:

- **`UPDATE` đổi khoá chính** phải thành một cặp: dấu xoá cho khoá cũ và hàng mới cho khoá mới.
- **Sự kiện tới lệch thứ tự** (nhiều partition Kafka, retry) không sao **nếu** `version` đơn điệu theo nguồn; đó là lý do dùng LSN chứ không dùng thời điểm nạp.
- **Materialized view phía sau bảng CDC** thấy mỗi phiên bản như một hàng mới: một đơn hàng được cập nhật ba lần sẽ được đếm ba lần trong bảng tổng hợp tăng dần. Tổng hợp trên dữ liệu có cập nhật cần refreshable MV, hoặc mô hình cặp dấu (`CollapsingMergeTree`) với "before image" từ CDC.

(◇ Mục 6.4 là thiết kế suy từ các cơ chế đã kiểm ở OLAP-03; tôi không chạy một đường ống CDC thật và không mở tài liệu của công cụ CDC cụ thể nào.)

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật, trừ chỗ ghi rõ
> Chạy ngày 2026-12-23 bằng **chdb 4.6.0** (engine `v26.12.1.1-stable`), 2 vCPU. **Async insert không quan sát được** trên bản nhúng: 50 insert một hàng với `async_insert = 1` vẫn tạo 50 part, có lẽ vì bản nhúng không đi qua giao thức HTTP/native nơi async insert hoạt động. **Kafka và CDC chưa chạy.**

### Lab 1 — View là trigger trên block

Dùng ba bảng ở mục 2.1 (tiền tố `lab.`), rồi:

```sql
INSERT INTO lab.raw SELECT toDateTime('2026-03-01 00:00:00') + number, number % 500, 10 FROM numbers(1000);
-- tạo mv_daily SAU insert trên
INSERT INTO lab.raw SELECT toDateTime('2026-03-01 12:00:00') + number, number % 500, 10 FROM numbers(1000);
INSERT INTO lab.raw SELECT toDateTime('2026-03-01 18:00:00') + number, 1000 + number % 500, 10 FROM numbers(1000);

SELECT day, orders, revenue, finalizeAggregation(users) FROM lab.daily;          -- 2 hàng thô
SELECT day, sum(orders), sum(revenue), uniqMerge(users) FROM lab.daily GROUP BY day;   -- 2000, 20000, 1000
SELECT count(), uniq(user_id) FROM lab.raw;                                       -- 3000, 1000
```

### Lab 2 — View có JOIN và view lỗi

```sql
CREATE TABLE lab.dim (user_id UInt64, tier String) ENGINE = MergeTree ORDER BY user_id;
CREATE TABLE lab.joined (ts DateTime, user_id UInt64, tier String) ENGINE = MergeTree ORDER BY ts;
CREATE MATERIALIZED VIEW lab.mv_join TO lab.joined AS
SELECT r.ts, r.user_id, d.tier FROM lab.raw r LEFT JOIN lab.dim d ON r.user_id = d.user_id;

INSERT INTO lab.raw VALUES ('2026-03-03 00:00:00', 42, 5);
INSERT INTO lab.dim VALUES (42, 'gold');
INSERT INTO lab.raw VALUES ('2026-03-03 00:00:01', 42, 5);
SELECT * FROM lab.joined ORDER BY ts;      -- hàng 1: tier ''  ·  hàng 2: tier 'gold'

CREATE TABLE lab.bad_target (ts DateTime, v UInt8) ENGINE = MergeTree ORDER BY ts;
CREATE MATERIALIZED VIEW lab.mv_bad TO lab.bad_target AS
SELECT ts, toUInt8(throwIf(amount = 999, 'boom')) AS v FROM lab.raw;
INSERT INTO lab.raw VALUES ('2026-03-04 00:00:00', 7, 999);   -- lỗi 'boom', nhưng raw và daily đã tăng 1
```

### Lab 3 — Dictionary và refreshable MV

Các lệnh ở mục 3 và 4. Kiểm tra `SELECT name, status, element_count, bytes_allocated FROM system.dictionaries` (lab: `LOADED`, 2 phần tử, 10 504 byte) và `EXPLAIN` của join với dictionary (`DirectKeyValueJoin`).

### Lab 4 — JOIN dưới giới hạn bộ nhớ

```sql
CREATE TABLE lab.fact (id UInt64, k UInt64, v UInt32) ENGINE = MergeTree ORDER BY id;
CREATE TABLE lab.dimbig (k UInt64, name String, attr String) ENGINE = MergeTree ORDER BY k;
INSERT INTO lab.fact SELECT number, cityHash64(number) % 8000000, 1 FROM numbers(20000000);
INSERT INTO lab.dimbig SELECT number, concat('name-', toString(number)), randomPrintableASCII(60) FROM numbers(8000000);

SELECT count(), sum(length(d.name)) FROM lab.fact f JOIN lab.dimbig d ON f.k = d.k
SETTINGS join_algorithm = 'hash', max_memory_usage = 200000000, max_bytes_ratio_before_external_join = 0;   -- lỗi 241
-- bỏ setting cuối: chạy được nhờ tràn xuống đĩa
```

Kết quả ở bảng mục 5.3. Thời gian giữa các lần chạy dao động mạnh trên máy 2 vCPU (cùng truy vấn mặc định có lần 4,4 s, có lần 16 s khi kèm giới hạn 600 MB), nên tôi chỉ dùng chúng để phân biệt "chạy được" với "lỗi", không để xếp hạng thuật toán.

### Lab 5 — Kafka (chưa chạy)

Kỳ vọng theo tài liệu: tạo bảng engine `Kafka`, bảng đích MergeTree có thêm cột `_topic`, `_partition`, `_offset`, và một materialized view nối hai bảng; dừng server giữa lúc đang tiêu thụ rồi bật lại sẽ thấy một số offset xuất hiện hai lần ở bảng đích (đếm `GROUP BY _partition, _offset HAVING count() > 1`), trừ khi bảng đích khử được.

---

## 8. Những vấn đề hóc búa

### Vấn đề 1 — Async insert: OK chưa chắc là đã ghi

**Hiện tượng.** Đội vận hành bật `async_insert` cùng `wait_for_async_insert = 0` để giảm độ trễ. Vài tuần sau phát hiện thiếu dữ liệu ở những phút server khởi động lại, và một lớp sự kiện bị rơi hoàn toàn mà không ai nhận lỗi.

**Nguyên nhân ở mức cơ chế.** Ở chế độ `0`, xác nhận được trả khi dữ liệu mới nằm trong bộ đệm RAM của server. Hai đường mất: server chết trước khi bộ đệm được ghi; hoặc việc ghi thất bại (sai kiểu, bảng đầy part) và lỗi chỉ đi vào log của server vì client đã ngắt từ lâu. Thêm nữa, kiểm tra dữ liệu diễn ra lúc ghi và **một hàng hỏng làm rơi toàn bộ dữ liệu của lệnh insert đó**. [C3]

**Hệ thống xử lý tới đâu.** `wait_for_async_insert = 1` giữ client chờ tới khi ghi xong và trả lỗi thật. [C3] Không có hàng đợi thư chết tích hợp. [C3]

**Phát hiện.** So số bản ghi gửi và số bản ghi có; xem bảng log của async insert trên server (tài liệu gọi `system.asynchronous_insert_log`; bản nhúng của tôi không có bảng này).

**Xử lý thực tế.** Giữ `wait_for_async_insert = 1`. Nếu client không thể chờ, đặt một hàng đợi bền (Kafka) phía trước thay vì dựa vào RAM của server.

### Vấn đề 2 — Materialized view cho số "đúng lúc đầu, sai dần"

**Hiện tượng.** Bảng tổng hợp khớp với bảng nguồn trong tuần đầu. Sau một đợt sửa dữ liệu (xoá bản ghi lỗi, cập nhật trạng thái) hai bên lệch nhau và không bao giờ tự khớp lại.

**Nguyên nhân.** View chỉ chạy khi có **insert** vào bảng nguồn và chỉ thấy block đó (lab 1). Mutation, lightweight delete, `DROP PARTITION`, TTL trên bảng nguồn không sinh sự kiện nào cho view. Tương tự, bản trùng bị ReplacingMergeTree loại ở bảng nguồn **đã** được view đếm từ lúc chèn.

**Giới hạn cấu trúc.** Incremental MV là phép biến đổi *luồng insert*, không phải phép duy trì *kết quả truy vấn*. Nó đúng khi bảng nguồn là append-only.

**Phát hiện.** Truy vấn đối soát định kỳ: tính lại từ nguồn cho một khoảng nhỏ và so với bảng tổng hợp.

**Xử lý thực tế.** (a) Giữ bảng nguồn của view là append-only; sửa bằng cách chèn bản bù (mô hình dấu `sign`). (b) Khi phải sửa nguồn: xoá phần tương ứng ở bảng đích (thường theo partition) và backfill lại. (c) Với dữ liệu vốn có cập nhật: refreshable MV, chấp nhận độ trễ.

### Vấn đề 3 — View có `JOIN`: chậm insert và sai lặng lẽ

**Hiện tượng.** Sau khi thêm một view ghép sự kiện với bảng khách hàng, insert chậm gấp nhiều lần; một phần hàng trong bảng đích có thuộc tính khách rỗng hoặc cũ.

**Nguyên nhân.** Chỉ bảng trái nhất kích hoạt view; với **mỗi block chèn**, vế phải được đọc lại toàn bộ để dựng hash table, rồi bỏ. [C1] Chi phí insert vì thế tỉ lệ với kích thước bảng chiều chứ không với kích thước block. Về tính đúng: view chụp giá trị vế phải **tại lúc insert**; khách được thêm hay đổi hạng sau đó không làm lại các hàng cũ (lab 2).

**Hệ thống hỗ trợ.** Tài liệu khuyên dùng dictionary cho tra cứu đơn giản. [C1] Dictionary nằm sẵn trong RAM nên không phải dựng lại cho mỗi block.

**Giới hạn còn lại.** Dictionary cũng trễ theo chu kỳ nạp lại (lab mục 4), và vẫn là "giá trị tại lúc insert". Không cơ chế tăng dần nào cho bạn "thuộc tính hiện tại của khách" trên dữ liệu đã ghi.

**Xử lý thực tế.** Tách hai nhu cầu: thuộc tính **tại thời điểm sự kiện** thì làm giàu lúc nạp (dictionary hoặc ngay ở nguồn phát); thuộc tính **hiện tại** thì join lúc truy vấn, với dictionary.

### Vấn đề 4 — Ghi một phần: insert lỗi nhưng dữ liệu đã vào nửa chừng

**Hiện tượng.** Client nhận lỗi và gửi lại. Bảng nguồn và hai bảng tổng hợp có trùng; bảng thứ ba thì không.

**Nguyên nhân.** Không có giao dịch bao quanh bảng nguồn và các view (lab 2: lỗi ở view thứ ba, hai nơi trước đó đã ghi). Mỗi bảng đích là một insert riêng với part riêng.

**Hệ thống xử lý tới đâu.** Chạy tuần tự cho ngữ nghĩa lỗi rõ hơn; tài liệu ghi các bản mới cô lập lỗi theo block. [C1] Khử trùng lặp block làm cho việc gửi lại nguyên lô hội tụ về trạng thái đúng ở các bảng có nhật ký khử trùng, kể cả bảng đích của view khi `deduplicate_blocks_in_dependent_materialized_views` bật. [S]

**Giới hạn.** Hội tụ chỉ khi lô gửi lại **y hệt** và còn trong cửa sổ. `materialized_views_ignore_errors = 1` đổi "lỗi ồn ào" thành "thiếu dữ liệu lặng lẽ" ở view lỗi.

**Xử lý thực tế.** Coi "insert + mọi view" là một thao tác at-least-once; phía gửi retry nguyên lô có token. Giữ view đơn giản để chúng khó lỗi: ép kiểu và kiểm dữ liệu **trước** khi tới ClickHouse. Bật nhật ký khử trùng cho bảng thường nếu không dùng bảng replicated.

### Vấn đề 5 — JOIN nuốt hết bộ nhớ

**Hiện tượng.** Truy vấn ghép hai bảng lớn chạy tốt ở môi trường thử, lên sản xuất thì lỗi `MEMORY_LIMIT_EXCEEDED`, hoặc tệ hơn là làm các truy vấn khác bị giết.

**Nguyên nhân.** Hash join dựng hash table cho toàn bộ vế phải trong RAM [S]; kích thước tỉ lệ với số hàng và độ rộng các cột lấy ra từ vế phải (lab: 8 triệu hàng với một cột tên đã là 256 MiB tại thời điểm vượt ngưỡng 100 MB). Viết bảng lớn bên phải, hoặc `SELECT *` từ vế phải, nhân chi phí lên.

**Hệ thống xử lý tới đâu.** Bộ tối ưu sắp lại thứ tự join theo chi phí [C6][C7]; runtime filter loại sớm hàng vế trái; hash join tự tràn xuống đĩa khi vượt tỉ lệ bộ nhớ cho phép. [S]

**Giới hạn còn lại.** Tràn chỉ xảy ra khi phép join chạy được bằng grace hash; điều kiện `ON` có `OR` thì không tràn. [S] Tràn cần đường dẫn dữ liệu tạm được cấu hình và đĩa đủ nhanh; lab: 4,2 s không giới hạn so với 7,0 s khi phải tràn. Ước lượng lực lượng cần thống kê cột; kế hoạch trong lab ghi `no_stats`.

**Phát hiện.** `EXPLAIN` đọc dòng `Algorithm` và ước lượng hai vế; theo dõi bộ nhớ đỉnh của truy vấn trong `system.query_log` (◇ tôi không mở tài liệu bảng này trong đợt này).

**Xử lý thực tế.** Chỉ lấy cột cần từ vế phải; lọc vế phải bằng truy vấn con trước khi join; dùng dictionary cho bảng chiều; tránh `OR` trong `ON`; đặt `max_memory_usage` theo truy vấn để một JOIN xấu không kéo sập node.

### Vấn đề 6 — "Exactly-once" từ Kafka: trùng ở bảng tổng hợp

**Hiện tượng.** Sau mỗi lần node ClickHouse khởi động lại, bảng thô (ReplacingMergeTree) vẫn đúng khi đọc với `FINAL`, nhưng bảng doanh thu theo giờ (SummingMergeTree, nuôi bằng materialized view) nhảy vọt.

**Nguyên nhân.** Offset được commit sau khi lô đi hết các view [C4]; sập trong khoảng giữa "đã ghi" và "đã commit" thì lô được đọc lại. Bảng thô hội tụ nhờ khoá và version. Bảng tổng hợp thì đã **cộng** block lần một và cộng tiếp block lần hai: phép cộng không idempotent. Khử trùng lặp block chỉ cứu khi block đọc lại trùng hệt block cũ, điều mà cách cắt lô theo thời gian không bảo đảm (mục 6.2).

**Hệ thống xử lý tới đâu.** Biến thể lưu offset trong Keeper (thử nghiệm) nhắm tới việc cho phép khử trùng các message đọc lại. [C4]

**Giới hạn.** Không có giao dịch hai pha giữa Kafka và ClickHouse. Bảo đảm cuối cùng luôn là idempotency ở phía ghi.

**Phát hiện.** Mang `_partition`, `_offset` vào bảng thô và đếm trùng; đối soát bảng tổng hợp với phép tính lại từ bảng thô đã `FINAL`.

**Xử lý thực tế.** Chọn một trong ba: (a) consumer ngoài cắt lô theo khoảng offset cố định, đặt token xác định, bật khử trùng lặp block cho mọi bảng đích; (b) không nuôi bảng tổng hợp bằng incremental MV từ luồng có thể trùng, mà dùng refreshable MV tính từ bảng thô đã khử trùng; (c) chấp nhận sai số nhỏ và có quy trình tính lại theo partition khi cần số chính xác.

### Vấn đề 7 — Quá nhiều view trên một bảng nguồn

**Hiện tượng.** Bảng sự kiện có hai chục materialized view. Độ trễ insert tăng dần; một view lỗi làm cả đường nạp dừng; số part tăng nhanh.

**Nguyên nhân.** Mỗi view là thêm một truy vấn và một insert trên đường ghi, chạy tuần tự theo mặc định [C1]; mỗi block nguồn sinh thêm một part ở mỗi bảng đích, nên áp lực merge nhân theo số view. Với bảng replicated, số giao dịch Keeper cũng nhân theo.

**Hệ thống hỗ trợ.** `parallel_view_processing = 1` đổi độ trễ lấy CPU và bộ nhớ, mất thứ tự. [C1]

**Xử lý thực tế.** Gom các tổng hợp cùng khoá vào một view và một bảng đích nhiều cột trạng thái. Xếp tầng (thô → phút → giờ) thay vì hai chục view cùng đọc bảng thô. Insert lô lớn hơn để mỗi block nguồn "đáng" chi phí của các view. Đo độ trễ insert trước và sau mỗi view mới.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Materialized view của ClickHouse giống của PostgreSQL?"
> Incremental MV là trigger trên insert, chạy trên block vừa chèn. Thứ giống PostgreSQL là refreshable MV. [C1][C2]

> [!question]- "View luôn phản ánh đúng bảng nguồn?"
> Chỉ khi bảng nguồn append-only. Sửa, xoá, TTL và khử trùng ở bảng nguồn không tới được view (lab 1).

> [!question]- "`count()` trong view đếm cả bảng?"
> Nó đếm số hàng của block đang chèn. Lab: chèn 7 hàng vào bảng 2000 hàng, view ghi 7.

> [!question]- "Async insert làm insert nhanh hơn?"
> Nó làm **server** chịu được nhiều insert nhỏ bằng cách gom chúng thành ít part. Với `wait_for_async_insert = 1`, từng client còn chờ lâu hơn (tới hết timeout gom). [C3]

> [!question]- "Dictionary luôn có dữ liệu mới nhất?"
> Nó là bản sao nạp lại theo chu kỳ `LIFETIME`. Lab: thêm hàng vào nguồn, dictionary chưa thấy cho tới khi nạp lại.

> [!question]- "ClickHouse không JOIN được bảng lớn?"
> Được, và bản hiện hành tự tràn xuống đĩa. Nhưng có điều kiện (không `OR` trong `ON`) và chậm hơn; JOIN lớn vẫn là thứ phải thiết kế và đo. [S]

> [!question]- "Engine Kafka cho exactly-once?"
> Offset commit sau khi ghi, nên là at-least-once; trùng được chặn ở phía ghi bằng khử trùng lặp block hoặc ReplacingMergeTree. [C4]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Dịch vụ gửi 2000 insert mỗi giây, mỗi insert 5 hàng, vào bảng replicated. Hai hậu quả chính và cách chữa?
> 2000 part mỗi giây vượt xa sức merge (`Too many parts`), và khoảng 20 000 mục Keeper mỗi giây. Chữa bằng gom lô phía client hoặc `async_insert = 1` với `wait_for_async_insert = 1`.

> [!question]- Câu 2. View `SELECT user_id, max(ts) AS last_seen FROM events GROUP BY user_id` ghi vào bảng MergeTree thường. Vì sao bảng đích có nhiều hàng cho một user?
> Mỗi block chèn sinh một hàng cho mỗi user có mặt trong block đó. Bảng đích phải là AggregatingMergeTree với `SimpleAggregateFunction(max, DateTime)` (hoặc `maxState`), và truy vấn đọc phải `max()` lại theo `user_id`.

> [!question]- Câu 3. View ghép `orders` (trái) với `customers` (phải). Một khách đổi hạng. Điều gì xảy ra với bảng đích?
> Không gì cả: chèn vào `customers` không kích hoạt view, và các hàng đã ghi giữ hạng cũ. Chỉ đơn hàng chèn sau đó mới mang hạng mới.

> [!question]- Câu 4. Insert trả lỗi từ view thứ hai trong ba view tuần tự. Trạng thái các bảng?
> Bảng nguồn và bảng đích của view thứ nhất đã có dữ liệu; view thứ hai không ghi; view thứ ba chưa chạy. Gửi lại nguyên lô sẽ hội tụ nếu các bảng đã ghi khử được block trùng.

> [!question]- Câu 5. JOIN với `ON a.k = b.k OR a.alt = b.alt` chết vì hết bộ nhớ dù đã đặt ngưỡng tràn. Vì sao?
> Tràn xuống đĩa chỉ xảy ra khi grace hash chạy được phép join, tức một cụm điều kiện bằng. Điều kiện `OR` giữ phép join ở `hash` trong RAM. Tách thành hai join rồi `UNION`, hoặc thu nhỏ vế phải.

> [!question]- Câu 6. Vì sao ReplacingMergeTree chặn được trùng từ Kafka ở bảng thô nhưng không ở bảng `SummingMergeTree` phía sau?
> Replacing hội tụ theo khoá và version: bản lặp bị loại khi merge hoặc khi đọc với `FINAL`. Summing chỉ cộng: block lặp đã được cộng vào tổng và không có thông tin nào để trừ ra.

---

## 11. Checklist thực hành

- [ ] Biết số insert mỗi giây và kích thước lô trung bình của từng nguồn ghi; không nguồn nào insert từng hàng mà không qua async insert.
- [ ] `wait_for_async_insert = 1` ở mọi nơi dữ liệu không được phép mất lặng lẽ.
- [ ] Mỗi incremental MV có bảng nguồn append-only, hoặc có quy trình backfill khi nguồn bị sửa.
- [ ] Bảng đích của view gộp dùng AggregatingMergeTree/SummingMergeTree, và mọi truy vấn đọc đều gộp lại.
- [ ] Không có `JOIN` với bảng lớn trong view; tra cứu dùng dictionary, và đã chấp nhận ngữ nghĩa "giá trị tại lúc insert".
- [ ] Có truy vấn đối soát định kỳ giữa bảng tổng hợp và bảng thô.
- [ ] Phía gửi retry **nguyên lô** kèm token xác định; các bảng đích có nhật ký khử trùng.
- [ ] Với Kafka/CDC: bảng thô mang toạ độ nguồn (partition, offset hoặc LSN) và dùng nó làm version; đã quyết định cách bảo vệ bảng tổng hợp khỏi block lặp.
- [ ] Các JOIN lớn đã được chạy với `max_memory_usage` thực tế của sản xuất và đã xem `EXPLAIN`.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa]] · [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index]] · [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree]] · [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Incremental MV là trigger chạy trên block chèn, ghi vào bảng `TO`; `-State`/`-Merge` với AggregatingMergeTree; chỉ bảng trái nhất kích hoạt, vế phải đọc lúc insert, khuyên dùng dictionary; `UNION ALL`; xếp tầng; `parallel_view_processing` và thứ tự UUID; view nặng làm chậm insert; CTE nội tuyến | C1 |
| Refreshable MV: chạy lại trên toàn bộ dữ liệu theo lịch, thay kết quả nguyên tử; `REFRESH EVERY`, `APPEND`, phụ thuộc; `system.view_refreshes`; cảnh báo quên thời điểm làm mới khi không điều phối qua Keeper; khi nào dùng | C2 |
| Async insert: ba ngưỡng và mặc định; timeout thích nghi từ 24.2; bộ đệm theo hình dạng lệnh và theo node; `wait_for_async_insert` 1 và 0; kiểm lỗi lúc ghi, một hàng hỏng loại cả lệnh; khử trùng từ 26.2 với `deduplicate_insert`; so với bảng `Buffer`; giao thức | C3 |
| Engine Kafka: consumer theo group; cần materialized view để lưu; offset commit sau khi lô qua các view; phụ thuộc `fsync_after_insert`; mặc định các setting; cột ảo; lưu offset trong Keeper (thử nghiệm) | C4 |
| Một part cho mỗi insert đồng bộ; async insert đệm theo kích thước và thời gian | C5 |
| 26.11: `hash` và `parallel_hash` gộp một cài đặt; DPsub là thuật toán sắp thứ tự join mặc định | C6 |
| 26.11: bộ tối ưu join theo chi phí bật mặc định, mở rộng sang outer/semi/anti | C7 |
| Mô tả từng thuật toán join; vế phải vào RAM; `direct` và các kho hỗ trợ; ngữ nghĩa `max_bytes_ratio_before_external_join` và điều kiện tràn; tác dụng phụ của việc liệt kê thuật toán sắp xếp; `deduplicate_blocks_in_dependent_materialized_views`; `materialized_views_ignore_errors` | S |
| Mọi kết quả lab ở mục 1, 2, 3, 4, 5, 7 | Tôi chạy trực tiếp trên chdb 4.6.0 / engine 26.12.1.1 ngày 2026-12-23 |
| ◇ Định nghĩa và bố cục dictionary; việc mutation/TTL không kích hoạt view (ngoài phần đã quan sát với `ALTER DELETE`); retry đầy đủ qua view; ranh giới lô của engine Kafka; toàn bộ mục 6.4 về CDC; `system.query_log` | Kiến thức nền hoặc suy luận từ cơ chế, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — ClickHouse docs, *Incremental materialized view*: https://clickhouse.com/docs/materialized-view/incremental-materialized-view
- **C2** — ClickHouse docs, *Refreshable materialized view*: https://clickhouse.com/docs/materialized-view/refreshable-materialized-view
- **C3** — ClickHouse docs, *Asynchronous inserts*: https://clickhouse.com/docs/optimize/asynchronous-inserts
- **C4** — ClickHouse docs, *Kafka table engine*: https://clickhouse.com/docs/engines/table-engines/integrations/kafka
- **C5** — ClickHouse docs, *Architecture overview* (bản web của bài báo VLDB 2024): https://clickhouse.com/docs/academic_overview
- **C6** — ClickHouse docs, changelog 2026: https://clickhouse.com/docs/whats-new/changelog
- **C7** — ClickHouse blog, *ClickHouse release 26.11*: https://clickhouse.com/blog/clickhouse-release-26-11
- **S** — Mô tả tích hợp của setting trong `system.settings`, đọc từ engine 26.12.1.1 của lab.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Lab trên engine `v26.12.1.1-stable` (chdb 4.6.0). Các điểm thay đổi theo phiên bản xuất hiện trong bài: timeout thích nghi của async insert từ 24.2; khử trùng thống nhất cho insert đồng bộ và async từ 26.2; bộ tối ưu thứ tự join theo chi phí bật mặc định và `hash`/`parallel_hash` gộp làm một từ 26.11; hash join tự tràn xuống đĩa trên bản 26.12 của lab (tôi không xác định được phiên bản giới thiệu). Trên bản nhúng `async_insert` báo giá trị 1; trang tài liệu tôi đọc **không nêu** mặc định của server, nên tôi không khẳng định async insert là mặc định.

> Lưu ý trung thực: (1) **Async insert, Kafka và CDC không được chạy thật**: bản nhúng không gom async insert và không có broker. (2) Số đo JOIN dao động mạnh giữa các lần chạy; chỉ dùng để phân biệt chạy được và lỗi. (3) Trang riêng về thuật toán JOIN và về dictionary **chưa được mở**; phần JOIN dựa vào mô tả tích hợp của setting `join_algorithm` trong chính engine, phần dictionary dựa vào lab. (4) Mục 6.2–6.4 là thiết kế suy từ cơ chế đã kiểm ở các bài trước; hãy coi là khung lập luận cần thử trên hệ thống thật trước khi tin. (5) Tôi không khảo sát các dịch vụ nạp dữ liệu được quản lý (ClickPipes) hay các connector cụ thể.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|TS-03 Prometheus TSDB và InfluxDB]] · [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
