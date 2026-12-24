---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, time-series, prometheus, tsdb, influxdb, wal, inverted-index, cardinality, staleness, parquet, arrow, datafusion, learning]
aliases: [Prometheus TSDB internals, head block, WAL Prometheus, memory-mapped chunk, block 2 giờ, staleness Prometheus, InfluxDB TSM, InfluxDB 3, InfluxDB 3 Core]
---

# TS-03 — Prometheus TSDB và InfluxDB

> **Bài này dành cho ai?** Bạn đã dùng Prometheus qua Micrometer và Grafana, từng thấy nó ăn hết RAM hoặc khởi động lại mất nhiều phút mà không rõ vì sao. Bạn cũng nghe InfluxDB "viết lại hoàn toàn" ở bản 3 và muốn biết thay đổi thật sự nằm ở đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Time-series ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài dùng lại khái niệm series, cardinality, nén XOR và out-of-order của [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen]]; cách tiếp cận dựng trên SQL nằm ở [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một mẫu vừa scrape nằm ở những đâu trước khi thành file bất biến, và cái gì bảo vệ nó khi tiến trình chết?
> 2. Vì sao block dài đúng 2 giờ, và compaction gộp chúng theo quy tắc nào?
> 3. Truy vấn `metric{a="x", b="y"}` tìm ra series bằng cấu trúc dữ liệu gì?
> 4. Vì sao đổi một giá trị nhãn mỗi lần deploy làm RAM tăng dù số mẫu mỗi giây không đổi?
> 5. Một series ngừng xuất hiện thì bao lâu sau nó biến mất khỏi kết quả truy vấn: ngay lập tức hay 5 phút?
> 6. InfluxDB 3 bỏ những thành phần nào của thế hệ TSM, và cardinality "không giới hạn" được trả giá bằng gì?

> [!summary] TL;DR (8 dòng)
> 1. Prometheus ghi mỗi mẫu vào **WAL** trên đĩa và vào **head block** trong RAM; mỗi series giữ một chunk đang mở tối đa 120 mẫu.
> 2. Chunk đầy được ghi ra `chunks_head/` và **memory-map**; RAM chỉ giữ tham chiếu.
> 3. Khi head chứa 3 giờ dữ liệu, 2 giờ cũ nhất được cắt thành một **block bất biến** (chunks + index + meta + tombstones); WAL được cắt bớt.
> 4. Compaction gộp block theo bậc 2h → 6h → 18h…, tối đa 31 ngày hoặc 10% retention. Retention xoá cả block.
> 5. Tìm series bằng **inverted index**: mỗi cặp nhãn trỏ tới danh sách ID series đã sắp; nhiều điều kiện là phép giao.
> 6. Mọi series đang có trong head tốn bộ nhớ, kể cả series đã ngừng: **cardinality và churn** là thứ làm nổ RAM.
> 7. **Staleness**: series vắng mặt ở lần scrape kế tiếp bị đánh dấu stale và biến mất ngay; cửa sổ lookback 5 phút chỉ áp dụng khi không có dấu đó.
> 8. InfluxDB **TSM** (1.x, 2.x) tổ chức theo series key có chỉ mục; **InfluxDB 3** là engine cột trên Arrow, DataFusion, Parquet và object storage, không có chỉ mục series trong RAM.

---

## 0. Ẩn dụ: bàn làm việc và tủ hồ sơ

Một thư ký ghi số liệu cho hàng nghìn khách. Trên bàn (RAM) mỗi khách có một tờ đang ghi dở, tối đa 120 dòng. Mỗi dòng viết ra đều được chép ngay vào một cuộn nhật ký (WAL) phòng khi mất điện. Tờ nào đầy thì bỏ vào ngăn kéo cạnh bàn (memory-mapped), trên bàn chỉ để lại mảnh giấy ghi "tờ số mấy, ngăn nào". Cứ hai tiếng, mọi thứ của hai tiếng trước được đóng thành một tập hồ sơ có mục lục riêng và cất lên tủ; cuộn nhật ký cũ được cắt bỏ.

| Trên bàn thư ký | Prometheus TSDB |
|---|---|
| Tờ đang ghi dở của một khách | Chunk đang mở của một `memSeries` |
| Cuộn nhật ký chép lại mọi dòng | WAL |
| Ngăn kéo chứa tờ đã đầy | `chunks_head/`, memory-mapped |
| Tập hồ sơ 2 tiếng có mục lục | Block: `chunks/` + `index` |
| Mục lục "khu A → khách số 1, 4" | Postings của một cặp nhãn |
| Gộp ba tập 2 tiếng thành một tập 6 tiếng | Compaction |
| Mỗi khách mới cần một chỗ trên bàn, dù chỉ ghi một dòng | Chi phí bộ nhớ theo series |
| Khách đổi tên mỗi sáng: bàn đầy tờ của người "đã đi" | Churn |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Prometheus:** bản mới nhất 3.16.0 (2026-11-04); 3.17.0-rc.0 phát hành 2026-11-30. [PR] Prometheus 3.0 ra tháng 11/2024 và thêm hỗ trợ UTF-8 cho tên metric và nhãn. [P1]
> - Kiến trúc TSDB trong bài (head, WAL, block 2 giờ, index) ổn định qua nhiều năm: memory-mapping chunk có từ 2.19; ghi lệch thứ tự có từ 2.39. [P9][P6] Thay đổi gần đây nằm ở mã hoá chunk: tài liệu định dạng hiện liệt kê thêm `XOR2`, chọn qua cấu hình `storage.tsdb.chunk_encoding.floats`. [P4]
> - **Lab của bài chạy trên Prometheus 2.45.3** (gói của Ubuntu 24.04), không phải 3.x. Các hành vi tôi quan sát (WAL, head, block, staleness) thuộc phần ổn định nói trên, nhưng con số bộ nhớ có thể khác trên 3.x.
> - **InfluxDB 3 Core và Enterprise** đạt GA ngày 15/04/2025; Core mang giấy phép MIT/Apache 2. [I9] Bản Core mới nhất trong release notes là **3.12.4**. [I5]
> - Tài liệu InfluxDB v2 tự ghi rằng nó mô tả một phiên bản cũ hơn và InfluxDB 3 Core là bản ổn định hiện hành. [I2]
> - InfluxDB 3 **Enterprise** có một engine lưu trữ mới (cờ `--upgrade-pacha-tree`, file `.pt`), là mặc định cho cụm mới; cụm khởi tạo từ 3.10 trở về trước giữ engine Parquet cho tới khi nâng cấp. [I8] Bài này mô tả đường Parquet của Core.

---

## 2. Prometheus: đường ghi

![[Database-Mastery/assets/dbm-ts-03-prometheus-duong-ghi-va-block.svg]]

### 2.1 Head block: phần nằm trong RAM

Mỗi series đang hoạt động có một đối tượng trong head, giữ tập nhãn và **một chunk đang mở**, phần duy nhất nhận ghi. Mẫu mới được nối vào chunk này (nén XOR như TS-01) và đồng thời nối vào WAL. [P9]

Chunk được coi là đầy khi đạt **120 mẫu** hoặc trải hết khoảng thời gian của chunk (mặc định 2 giờ). Với chu kỳ scrape 15 giây, 120 mẫu là 30 phút, nên thường số mẫu chạm ngưỡng trước. [P9]

Từ 2.19, chunk đầy được ghi xuống thư mục `chunks_head/` và **memory-map**: trong RAM chỉ còn tham chiếu, hệ điều hành nạp nội dung khi truy vấn cần. [P9] Trước thay đổi này mọi chunk của 2–3 giờ gần nhất nằm trọn trong heap của tiến trình.

Head còn giữ **inverted index** của mọi series nó chứa (mục 4). Phần này luôn ở RAM.

### 2.2 WAL: thứ duy nhất bảo vệ head

WAL nằm ở `wal/`, gồm các segment đánh số tăng dần, mỗi segment 128 MiB. Ba loại bản ghi [P10]:

| Bản ghi | Nội dung | Khi nào |
|---|---|---|
| `Series` | Tập nhãn của series và ID tham chiếu | **Một lần duy nhất**, khi series được tạo trong head |
| `Samples` | ID tham chiếu + (timestamp, giá trị) | Mỗi lần ghi |
| `Tombstones` | ID tham chiếu + khoảng thời gian bị xoá | Khi có yêu cầu xoá |

Vì nhãn chỉ ghi một lần, mẫu trong WAL chỉ mang ID. Hệ quả cho việc phát lại: bản ghi `Samples` vô nghĩa nếu thiếu bản ghi `Series` tương ứng, nên **checkpoint** phải giữ lại mọi series còn sống.

Bản ghi được viết theo trang 32 KiB, mỗi bản ghi có checksum; nén Snappy bật mặc định. [P10] WAL chứa dữ liệu chưa nén theo kiểu chunk nên lớn hơn hẳn block tương ứng; Prometheus giữ tối thiểu ba file WAL. [P3]

### 2.3 Cắt head thành block

Khi head chứa 3 giờ dữ liệu (1,5 lần khoảng chunk), 2 giờ cũ nhất được ghi thành một block bất biến trên đĩa. [P9] Ngay sau đó [P10]:

1. Head bị cắt bớt phần đã thành block; index trong RAM được dọn những series không còn mẫu nào.
2. **Hai phần ba số segment WAL đầu** bị xoá. Chọn theo tỷ lệ thay vì theo thời gian vì rẻ hơn việc dò khoảng thời gian của từng segment.
3. Trước khi xoá, một **checkpoint** được dựng từ chính các segment sắp xoá: giữ series còn trong head, mẫu chưa bị cắt, tombstone còn hiệu lực. Checkpoint tên `checkpoint.X` với X là số segment cuối nó bao phủ.

Khởi động lại sau sự cố: nạp các chunk memory-mapped, phát lại checkpoint số lớn nhất, rồi phát lại các segment từ X+1. [P9][P10]

Vì sao giữ 3 giờ mới cắt 2 giờ? Để lúc nào head cũng còn ít nhất một giờ dữ liệu gần nhất trong RAM cho các truy vấn mới nhất, và để mẫu đến hơi trễ vẫn còn chỗ ghi. ◇

### 2.4 Bên trong một block

Tôi tạo block bằng `promtool tsdb create-blocks-from openmetrics` (100 series, 6 giờ, chu kỳ 15 giây) và mở ra xem:

```
01MAHHY6WBXQACF0G0P4T4B2FM/        ← tên là một ULID
├── chunks/000001      22 408 byte
├── index              10 415 byte
├── meta.json             274 byte
└── tombstones              9 byte
```

`meta.json` ghi `minTime`, `maxTime`, thống kê (`numSamples: 48000`, `numSeries: 100`, `numChunks: 400`) và `compaction: {level: 1, sources: [chính nó]}`. 400 chunk cho 100 series trong 2 giờ: mỗi series 480 mẫu, đúng bốn chunk 120 mẫu. 48 000 mẫu trong 22 408 byte là **0,47 byte mỗi mẫu** (dữ liệu của tôi là số nguyên đổi chậm nên nén rất tốt; tài liệu nêu mức thường gặp 1–2 byte mỗi mẫu). [P3]

Định dạng file chunk: header gồm magic `0x85BD40DD`, version, padding; mỗi chunk là `len` (uvarint) + `encoding` (1 byte) + dữ liệu + CRC-32C 4 byte. Tham chiếu chunk là số 64 bit: 4 byte cao là số thứ tự file, 4 byte thấp là offset trong file. File tối đa 512 MiB. [P4][P11]

Xoá dữ liệu qua API không sửa chunk mà ghi vào `tombstones`; dữ liệu chỉ thật sự biến mất khi block được compaction lại. [P3]

---

## 3. Compaction và retention

### 3.1 Gộp theo bậc

Một chu trình compaction chạy mỗi phút và lặp cho tới khi không còn kế hoạch nào. Thứ tự ưu tiên [P12]:

1. **Block chồng thời gian** (thường do nạp bù): gộp trước.
2. **Theo bậc thời gian định sẵn:** 2h, 6h, 18h, 54h, 162h, 486h (mỗi bậc gấp ba). Block được xếp vào ô theo bậc; ô nào có hơn một block thì gộp. Các block mới nhất chưa lấp đầy ô thì để yên. Block lớn nhất bị chặn ở mức nhỏ hơn giữa **31 ngày** và **10% retention**. [P12][P3]
3. **Tombstone:** nếu tombstone chạm hơn 5% số series của một block, block đó được viết lại để bỏ dữ liệu đã xoá.

Khi gộp: series trùng được hợp nhất trong index; chunk không chồng nhau được nối nguyên trạng (không giải nén); chunk chồng nhau được giải nén, khử mẫu trùng timestamp rồi nén lại thành chunk tối đa 120 mẫu; mức `level` của block mới là mức cao nhất của nguồn cộng một. Block nguồn chỉ bị đánh dấu xoá và được dọn sau chu trình. [P12]

Vì sao phải gộp: mỗi block có index riêng. Truy vấn 30 ngày trên block 2 giờ phải mở 360 index và giao 360 lần; trên block lớn chỉ vài lần. Gộp còn loại bỏ việc lặp lại bảng symbol và mục series giữa các block liền kề.

### 3.2 Retention

Mặc định giữ 15 ngày nếu không đặt gì. Theo thời gian (`--storage.tsdb.retention.time`) hoặc theo dung lượng (`--storage.tsdb.retention.size`); đặt cả hai thì cái nào chạm trước sẽ áp dụng. [P3]

- Một block chỉ bị xoá khi **toàn bộ** nó nằm ngoài cửa sổ; mốc so là `maxTime` của block mới nhất, không phải đồng hồ. [P12]
- Retention theo dung lượng tính cả WAL và chunk memory-mapped vào tổng, nhưng **chỉ xoá được block**. [P3][P12]
- Trong lúc compaction, block nguồn và block đích cùng tồn tại nên dung lượng tạm vượt; tài liệu khuyên đặt giới hạn dung lượng ở 80–85% đĩa. [P3]

---

## 4. Inverted index theo label

![[Database-Mastery/assets/dbm-ts-03-inverted-index-va-cardinality.svg]]

### 4.1 Cấu trúc file index

Điểm vào là **TOC** ở 52 byte cuối file, chứa offset tới từng phần; mỗi phần có CRC32 riêng. [P11]

| Phần | Nội dung | Vai trò |
|---|---|---|
| Symbol table | Mọi chuỗi (tên nhãn, giá trị nhãn), đã sắp và khử trùng | Các phần khác chỉ lưu tham chiếu thay vì lặp chuỗi |
| Series | Mỗi mục: tập nhãn (dạng tham chiếu symbol) + danh sách chunk (minT, maxT, tham chiếu; lưu dạng delta). Sắp theo tập nhãn, căn lề 16 byte | **ID series = offset / 16** |
| Postings | Với mỗi cặp nhãn: danh sách ID series **đã sắp** | Lõi của inverted index |
| Postings offset table | (tên, giá trị) → offset của danh sách, sắp theo tên rồi giá trị | Tìm nhị phân tới danh sách cần |

[P11] Trong block lab: `promtool tsdb analyze` báo 100 series, 3 tên nhãn, **106** cặp nhãn phân biệt (1 tên metric + 100 thiết bị + 5 site) và **300** phần tử postings (mỗi series xuất hiện trong 3 danh sách).

### 4.2 Một truy vấn chạy thế nào

`lab_temp{site="s0", device="d004"}`:

1. Tra bảng offset để lấy ba danh sách: `__name__="lab_temp"`, `site="s0"`, `device="d004"`. Tên metric cũng chỉ là một nhãn tên `__name__`. [P1]
2. **Giao** ba danh sách. Vì đã sắp nên giao bằng một lượt duyệt song song, chi phí tỷ lệ với độ dài các danh sách.
3. Với mỗi ID còn lại, đọc mục series để lấy danh sách chunk giao với khoảng thời gian cần.
4. Đọc chunk từ `chunks/` và giải mã.

Bộ so khớp regex và phủ định không tra được một danh sách duy nhất: phải duyệt các giá trị của nhãn, chọn giá trị khớp rồi hợp các danh sách. ◇ Chi phí vì thế tỷ lệ với **số giá trị của nhãn**, tức với cardinality, chứ không với số kết quả.

So với PostgreSQL: đây gần với GIN index trên một cột mảng hơn là B-tree; và giống cấu trúc postings của một search engine (xem họ Search trong bản đồ L0).

---

## 5. Vì sao cardinality làm nổ bộ nhớ

Ba khoản chi phí cộng lại cho **mỗi series có mặt trong head**:

1. Đối tượng series: tập nhãn (chuỗi), chunk đang mở, tham chiếu tới chunk memory-mapped.
2. Một phần tử trong postings của **từng** cặp nhãn của nó, và một mục mới cho mỗi giá trị nhãn chưa từng thấy.
3. Bản ghi `Series` trong WAL, sống cho tới khi series rời head và checkpoint bỏ nó.

Điều quyết định là **series ở lại head bao lâu**. Head chỉ được dọn khi cắt block (mỗi 2 giờ), và chỉ bỏ series không còn mẫu nào trong phần giữ lại. Một series nhận đúng một mẫu rồi ngừng vẫn chiếm bộ nhớ trong vài giờ.

Tôi đo trên Prometheus 2.45.3 với một exporter tự viết sinh N series `lab_gauge{id="dev-…", site="hn"}`, scrape mỗi 5 giây:

| Trạng thái | `prometheus_tsdb_head_series` | RSS |
|---|---|---|
| N = 1 000 | 1 392 | 52 MB |
| N = 100 000 | 100 392 | 269 MB |
| N = 500 000 | 500 392 | 1 363 MB |
| Đổi `id` của 100 000 series sang giá trị mới (churn) | **600 392** | 1 935 MB |

Từ 1 392 lên 500 392 series, RSS tăng 1 311 MB: khoảng **2,6 kB mỗi series**. Ở bước cuối, mỗi lần scrape vẫn chỉ có 100 000 mẫu, nhưng head giữ 600 392 series. Số mẫu mỗi giây không đổi; thứ tăng là số series từng xuất hiện trong cửa sổ của head.

Đây là cơ chế đằng sau lời khuyên của tài liệu: không dùng nhãn cho tập giá trị không giới hạn. [P2] Và là lý do các nhãn thay đổi theo mỗi lần triển khai (tên pod, phiên bản, ID container) gây hại dù tổng số "thực thể đang chạy" không đổi.

Phòng vệ ở tầng scrape: `sample_limit`, `label_limit`, `label_value_length_limit`, đều mặc định 0 (không giới hạn); vượt giới hạn thì cả lần scrape bị coi là thất bại. [P8]

---

## 6. Staleness

Prometheus đánh giá truy vấn tại những thời điểm không trùng với lúc có mẫu. Quy tắc chọn mẫu cho một instant vector [P5]:

- Lấy mẫu mới nhất tại hoặc trước thời điểm đánh giá, miễn là nó không cũ hơn **lookback** (mặc định 5 phút, cờ `--query.lookback-delta`).
- Nếu một lần scrape hoặc một lần đánh giá rule **không còn trả** một series trước đó có mặt, series bị **đánh dấu stale**. Truy vấn tại thời điểm sau dấu đó không trả series này nữa.
- Nếu target bị gỡ, các series của nó bị đánh dấu stale ngay sau đó.
- Ngoại lệ: exporter tự gắn timestamp cho mẫu thì không có dấu stale; series giữ giá trị cuối thêm 5 phút rồi mới biến mất (trừ khi bật `track_timestamps_staleness`).

Tài liệu định dạng chunk cho biết dấu stale là một giá trị NaN đặc biệt, có mã riêng trong `XOR2`. [P4]

Kiểm trong lab: sau khi exporter đổi sang bộ `id` mới, khoảng 14 giây sau (chưa tới ba chu kỳ scrape):

```
lab_gauge{id="dev-0000005"}                         → rỗng
count_over_time(lab_gauge{id="dev-0000005"}[5m])    → 21
count(lab_gauge)                                    → 100000
count(count_over_time(lab_gauge[2m]))               → 600000
```

Series cũ còn 21 mẫu thật trong 5 phút gần nhất nhưng instant selector **không** trả nó: dấu stale thắng lookback. Range selector `[2m]` thì vẫn thấy dữ liệu của cả 600 000 series, vì nó đọc mẫu thô trong khoảng.

---

## 7. InfluxDB: từ TSM tới bản 3

![[Database-Mastery/assets/dbm-ts-03-influxdb-tsm-va-v3.svg]]

### 7.1 Thế hệ TSM (1.x, 2.x)

Đường ghi [I2][I3]:

1. Lô điểm được nối vào **WAL**, `fsync`, rồi áp vào cache, rồi mới xác nhận cho client. Segment WAL khoảng 10 MB, nén Snappy.
2. **Cache** là bản chưa nén trong RAM, khoá theo measurement, tag set và field; truy vấn đọc được ngay. Có ngưỡng dưới kích hoạt snapshot và ngưỡng trên từ chối ghi.
3. Snapshot của cache thành **file TSM**: chỉ đọc, memory-mapped, gồm header (magic 4 byte + version 1 byte), các block dữ liệu (mỗi block có CRC32), index và footer. Mỗi mục index mang khoá, kiểu, min/max time, offset và kích thước của block.
4. **Compaction** theo level 1–4, gộp dữ liệu của mỗi series thành các đoạn dài liên tục; full compaction khi shard nguội hoặc sau khi xoá.

Nén theo kiểu [I3]: timestamp dùng delta, chia cho ước chung, rồi RLE (khi delta không đổi) hoặc simple8b; float dùng XOR kiểu Gorilla; integer dùng ZigZag rồi simple8b; boolean 1 bit; string Snappy.

Xoá ghi một bản vào WAL, cache bỏ khoá tương ứng, mỗi file TSM bị ảnh hưởng có thêm file tombstone; dữ liệu thật sự mất khi compaction. Ghi đè là ghi bình thường, giá trị mới hơn thắng khi đọc. [I3]

**Chỉ mục:** đơn vị tổ chức là *series key* = measurement + tag set. Tag có chỉ mục, field thì không. [I1] Bản 1.x giữ chỉ mục trong RAM chung cho mọi shard; TSI là chỉ mục trên đĩa thay thế. [I2][I3] Dù ở dạng nào, mỗi tổ hợp tag mới là một mục chỉ mục mới: TSM chịu **cùng bài toán cardinality** như Prometheus.

So với Prometheus: giống ở WAL + bộ đệm RAM + file bất biến + compaction + inverted index theo tag. Khác ở chỗ InfluxDB `fsync` trước khi xác nhận, cho phép nhiều field mỗi điểm, nhiều kiểu dữ liệu, và là mô hình đẩy (push).

### 7.2 InfluxDB 3: thay nền

InfluxDB 3 viết bằng Rust trên Apache Arrow (xử lý trong bộ nhớ), DataFusion (engine truy vấn SQL và InfluxQL), Parquet (lưu trữ cột) và Flight (truyền kết quả). [I6][I7][I9] Core và Enterprise chạy một tiến trình duy nhất; tầng lưu trữ có thể là bộ nhớ, đĩa cục bộ hoặc object storage, và khi dùng object storage thì đó là lớp bền vững duy nhất. [I6]

Đường ghi của Core [I4]:

1. Ghi được kiểm tra rồi vào bộ đệm trong RAM.
2. **Mỗi giây** (mặc định) bộ đệm được flush thành một file WAL trong object store.
3. Sau khi WAL đã bền, dữ liệu vào **queryable buffer** (dạng Arrow) và truy vấn được. Mặc định server giữ tới 900 file WAL, tức 15 phút.
4. **Mỗi 10 phút** (mặc định) phần dữ liệu cũ nhất của buffer được ghi thành file **Parquet**; 5 phút gần nhất ở lại RAM.
5. Các file Parquet vừa ghi được giữ trong cache RAM để truy vấn dữ liệu gần không phải ra object store.

**Khi nào ghi được xác nhận:** mặc định (`no_sync=false`) server chỉ trả lời sau khi WAL đã flush; với `no_sync=true` server trả lời ngay mà không chờ. [I4]

### 7.3 Khác gì về bản chất

| | TSM (1.x, 2.x) | InfluxDB 3 Core |
|---|---|---|
| Đơn vị tổ chức | Series key, mỗi series một dãy block | Bảng dạng cột; tag là cột |
| Chỉ mục series | In-memory hoặc TSI | **Không có** chỉ mục series trong RAM [I7] |
| Cardinality | Trả bằng bộ nhớ chỉ mục | Trả bằng dung lượng lưu trữ, theo tuyên bố của nhà phát triển [I7] |
| Định dạng file | TSM riêng | Parquet mở [I4][I7] |
| Nơi lưu | Đĩa cục bộ | Bộ nhớ, đĩa, hoặc object storage [I6] |
| Độ bền của một lần ghi | `fsync` WAL cục bộ rồi mới trả lời [I2] | WAL flush mỗi giây lên object store rồi mới trả lời (mặc định) [I4] |
| Truy vấn | InfluxQL, Flux (2.x) | SQL và InfluxQL qua DataFusion [I6][I7] |
| Tối ưu dữ liệu lịch sử | Compaction level 1–4 | Compactor là phần của Enterprise; Core được định vị là engine cho dữ liệu gần [I6][I9] |

Điểm cần hiểu đúng về "cardinality không giới hạn": bỏ inverted index nghĩa là không còn cấu trúc lớn dần theo số series trong RAM. Đổi lại, lọc theo tag không còn là tra postings mà là **quét cột** có cắt tỉa bằng thống kê của file và thứ tự sắp. Chi phí chuyển từ "bộ nhớ theo số series" sang "I/O theo số file và độ chọn lọc của bộ lọc". ◇ (Phần lập luận về chi phí truy vấn là suy ra từ kiến trúc cột; tôi không đo.)

Để bù cho các truy vấn mà engine cột không giỏi, InfluxDB 3 có **Last Value Cache** và **Distinct Value Cache**: giữ sẵn giá trị cuối của mỗi series và tập giá trị phân biệt của tag. [I7]

Bản Enterprise còn có engine mới thay Parquet: file `.pt` sắp theo khoá column family, series key rồi timestamp, với mã hoá theo kiểu (delta-delta RLE cho timestamp, Gorilla cho float, dictionary cho chuỗi cardinality thấp); nâng cấp một chiều về dữ liệu (lệnh hạ cấp xoá mọi file `.pt`, kể cả dữ liệu ghi sau khi nâng cấp). [I8]

---

## 8. Những vấn đề hóc búa

### 8.1 Cardinality và churn

- **Hiện tượng.** RAM của Prometheus tăng theo bậc thang rồi bị OOM, thường sau một đợt triển khai hoặc khi một ứng dụng thêm nhãn mới.
- **Nguyên nhân.** Mục 5: chi phí theo series có mặt trong head, và series đã ngừng vẫn ở lại tới lần cắt head. Lab: 100 000 series đổi `id` làm head từ 500 392 lên 600 392 và RSS thêm khoảng 570 MB.
- **Hệ thống xử lý tới đâu.** Memory-mapping giải phóng chunk đầy khỏi heap [P9], nhưng không giảm được đối tượng series và index. Giới hạn scrape chỉ chặn từng target.
- **Đo.** `prometheus_tsdb_head_series`; `scrape_series_added` theo job; `promtool tsdb analyze <dir> <block>` in các cặp nhãn phổ biến nhất và các nhãn "tham gia churn nhiều nhất"; `count by (__name__)({__name__=~".+"})` cho metric lớn nhất (truy vấn này tự nó nặng).
- **Thực tế.** Bỏ nhãn không giới hạn bằng `metric_relabel_configs` trước khi vào TSDB; đặt `sample_limit` cho từng job; với nhãn đổi theo lần triển khai, cân nhắc có thật sự cần ở mức series không.

### 8.2 Khởi động lại chậm và cửa sổ mất dữ liệu

- **Hiện tượng.** Sau khi tiến trình bị kill, Prometheus mất nhiều phút mới sẵn sàng; trong thời gian đó không scrape.
- **Nguyên nhân.** Head phải được dựng lại bằng cách phát lại WAL: tạo lại mọi series rồi áp lại mọi mẫu chưa thành chunk memory-mapped. Thời gian tỷ lệ với kích thước WAL, tức với số series và lượng mẫu của 2–3 giờ gần nhất.
- **Đo.** Lab: `kill -9` khi head có 600 392 series và WAL 47 MB (mới chạy vài phút). Khởi động lại in `Replaying on-disk memory mappable chunks`, `Replaying WAL, this may take a while`, `WAL segment loaded segment=0 … segment=1`, `WAL replay completed … wal_replay_duration=10.25s`; sau đó `prometheus_tsdb_head_series` lại là 600 392. Một WAL của vài giờ với cùng số series sẽ lớn hơn nhiều lần.
- **Giới hạn.** Lưu trữ cục bộ của Prometheus không nhân bản, không phân cụm; filesystem không chuẩn POSIX và NFS không được hỗ trợ. [P3] Tài liệu tôi đọc không nói mỗi lần ghi WAL có `fsync` hay không, nên tôi không khẳng định mức bền của mẫu vừa ghi khi **máy** (không chỉ tiến trình) sập.
- **Thực tế.** Giảm số series là cách giảm thời gian phát lại hiệu quả nhất; chạy hai Prometheus scrape cùng target nếu cần sẵn sàng cao; dùng snapshot để sao lưu thay vì chép thư mục đang ghi. [P3]

### 8.3 Stale và lookback

- **Hiện tượng.** Cảnh báo "mất tín hiệu" bắn chậm 5 phút với một số metric nhưng tức thì với metric khác; biểu đồ có đoạn "kéo dài giá trị cuối".
- **Nguyên nhân.** Hai đường khác nhau (mục 6): có dấu stale thì series biến mất ngay ở lần scrape kế; không có dấu (exporter tự gắn timestamp, hoặc Prometheus chết trước khi kịp ghi dấu) thì phải chờ hết lookback.
- **Hệ quả tinh tế.** Chu kỳ scrape dài hơn lookback làm series "nhấp nháy" giữa các mẫu. ◇ Hàm trên range vector như `rate()` đọc mẫu thô nên không chịu quy tắc lookback của instant selector (lab: `count_over_time[5m]` vẫn trả 21).
- **Thực tế.** Viết cảnh báo vắng mặt bằng `absent()` hoặc `up == 0` thay vì dựa vào giá trị cuối; tránh để exporter tự gắn timestamp trừ khi cần; giữ chu kỳ scrape nhỏ hơn nhiều so với lookback.

### 8.4 Ghi lệch thứ tự và nạp bù

- **Hiện tượng.** Remote write hoặc agent gửi bù sau khi mất mạng bị từ chối với lỗi out-of-order hoặc out-of-bounds.
- **Nguyên nhân.** Chunk XOR chỉ nối đuôi được. Trước 2.39, mẫu trong một series phải đúng thứ tự và không cũ hơn mẫu mới nhất của TSDB quá một giờ. [P6]
- **Hệ thống xử lý tới đâu.** Từ 2.39: `out_of_order_time_window` (mặc định 0). Khi bật, mỗi series giữ tối đa 30 mẫu lệch thứ tự chưa nén trong RAM, đủ 30 thì nén và memory-map; một nhật ký riêng (Write-Behind Log) ghi các mẫu này **sau** khi đã thêm vào head, vì chỉ lúc thêm mới biết mẫu có lệch thứ tự hay không. Khi cắt head, dữ liệu lệch thứ tự thành các block riêng có thể chồng thời gian với block khác. [P7] Lab của tôi thấy dòng `wbl_replay_duration` trong log khởi động của 2.45.3, khớp với sự tồn tại của nhật ký này.
- **Giới hạn.** Block chồng nhau phải được gộp khi đọc cho tới khi compaction dọc hợp nhất chúng. Công cụ nạp bù từ OpenMetrics khuyến cáo không nạp dữ liệu của 3 giờ gần nhất vì chồng với head. [P3]
- **Thực tế.** Đặt cửa sổ theo độ trễ thật của nguồn; nạp bù lịch sử bằng `promtool tsdb create-blocks-from` thay vì đường ghi trực tuyến.

### 8.5 Retention và đĩa không như bạn tính

- **Hiện tượng.** Đặt retention 15 ngày nhưng dữ liệu 16–17 ngày vẫn còn; đĩa đầy dù đã đặt giới hạn dung lượng.
- **Nguyên nhân.** Block chỉ bị xoá khi nằm trọn ngoài cửa sổ, và block có thể dài tới 10% retention (1,5 ngày với retention 15 ngày). Giới hạn dung lượng chỉ xoá được block, trong khi WAL và `chunks_head` cũng tính vào tổng; compaction tạm thời nhân đôi block đang gộp. [P3][P12]
- **Đo.** `promtool tsdb list <dir>` liệt kê block với khoảng thời gian và kích thước; theo dõi kích thước `wal/` riêng.
- **Thực tế.** Dự toán đĩa = retention × mẫu mỗi giây × byte mỗi mẫu [P3], cộng đỉnh của WAL và một block lớn nhất; đặt giới hạn dung lượng ở 80–85% đĩa.

### 8.6 Độ trễ và độ bền của InfluxDB 3

- **Hiện tượng.** Client ghi tuần tự vào InfluxDB 3 chỉ đạt khoảng một request mỗi giây; hoặc bật `no_sync` để nhanh rồi mất dữ liệu khi sập.
- **Nguyên nhân.** Mặc định, ghi chỉ được xác nhận sau lần flush WAL kế tiếp, mà flush chạy mỗi giây. Bài kiến trúc của InfluxData nói thẳng: client một luồng bị giới hạn một request ghi mỗi giây; ghi song song làm giảm ảnh hưởng. [I6] Với `no_sync=true`, dữ liệu trong bộ đệm chưa flush sẽ mất nếu tiến trình chết. [I4]
- **So sánh.** TSM `fsync` từng lô vào đĩa cục bộ [I2]; InfluxDB 3 gom theo thời gian rồi đẩy lên object store. Đây là đánh đổi quen thuộc giữa độ trễ xác nhận và số lần ghi bền (giống group commit), nhưng cửa sổ gom ở đây là cả một giây vì mỗi lần ghi lên object store đắt.
- **Giới hạn khác.** Từ 3.12.0, bộ đệm WAL có trần (`--wal-max-buffered-writes`, mặc định 100 000) và trả `429` khi đầy; truy vấn dùng hết bộ nhớ của DataFusion trả `429`. [I5]
- **Thực tế.** Gom điểm thành lô lớn và ghi song song; chỉ dùng `no_sync` cho dữ liệu chấp nhận mất; cấp đủ bộ nhớ cho bước chuyển sang Parquet (`exec-mem-pool-size`). [I4]

---

## 9. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên Ubuntu 24.04 với **Prometheus 2.45.3** (`apt-get install prometheus`), không phải bản 3.16 hiện hành. Tôi **không** cài và chạy InfluxDB; mọi nội dung về InfluxDB là theo tài liệu.

### Lab 1 — Exporter sinh series và đo bộ nhớ

```python
# exporter.py: sinh N series, N đọc từ n.txt, lệch ID đọc từ o.txt
import http.server, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        n=int(open('n.txt').read()); o=int(open('o.txt').read()); t=int(time.time())
        body=["# TYPE lab_gauge gauge"]
        body+=['lab_gauge{id="dev-%07d",site="hn"} %d'%(i,40+(i+t)%3) for i in range(o,o+n)]
        b=("\n".join(body)+"\n").encode()
        s.send_response(200); s.send_header("Content-Type","text/plain; version=0.0.4")
        s.send_header("Content-Length",str(len(b))); s.end_headers(); s.wfile.write(b)
    def log_message(s,*a): pass
http.server.ThreadingHTTPServer(("127.0.0.1",9911),H).serve_forever()
```

```yaml
# prom.yml
global: {scrape_interval: 5s, scrape_timeout: 4s}
scrape_configs:
  - {job_name: lab,  static_configs: [{targets: ['127.0.0.1:9911']}]}
  - {job_name: self, static_configs: [{targets: ['127.0.0.1:9099']}]}
```

```bash
echo 1000 > n.txt; echo 0 > o.txt; python3 exporter.py &
prometheus --config.file=prom.yml --storage.tsdb.path=./data --web.listen-address=127.0.0.1:9099 &
# sau mỗi lần đổi n.txt, chờ vài chu kỳ scrape rồi hỏi:
curl -s 127.0.0.1:9099/api/v1/query --data-urlencode 'query=prometheus_tsdb_head_series'
curl -s 127.0.0.1:9099/api/v1/query --data-urlencode 'query=process_resident_memory_bytes{job="self"}'
```

Quan sát: bảng ở mục 5. Với N = 500 000, một lần scrape mất 1,37 giây. Thư mục dữ liệu lúc này chỉ có `wal/`, `chunks_head/` và `queries.active`; chưa có block nào vì chưa đủ 2 giờ.

### Lab 2 — Churn và staleness

```bash
echo 500000 > o.txt; echo 100000 > n.txt; sleep 14
# các truy vấn ở mục 6
```

Quan sát: `prometheus_tsdb_head_series` = 600 392; `count(lab_gauge)` = 100 000; `count(count_over_time(lab_gauge[2m]))` = 600 000; series cũ rỗng với instant selector.

### Lab 3 — Kill và phát lại WAL

```bash
ls -la data/wal            # một segment 46 835 648 byte
pkill -9 -x prometheus
prometheus --config.file=prom.yml --storage.tsdb.path=./data --web.listen-address=127.0.0.1:9099 > prom2.log 2>&1 &
grep -E "Replaying|WAL" prom2.log
```

Quan sát: các dòng log ở vấn đề 8.2; thời gian phát lại WAL 10,25 giây; số series trong head trở lại 600 392.

### Lab 4 — Mổ một block

```bash
# om.txt: 100 series lab_temp{device,site}, 6 giờ, mỗi 15 giây, định dạng OpenMetrics, kết thúc bằng "# EOF"
promtool tsdb create-blocks-from openmetrics om.txt bf
promtool tsdb list bf
ls -la bf/*/ ; cat bf/*/meta.json
promtool tsdb analyze bf <ULID>
```

Quan sát: 3 block, mỗi block gần 2 giờ (1h59m45s), 48 000 mẫu, 400 chunk, 100 series, 33 106 byte; `analyze` báo 106 cặp nhãn phân biệt và 300 phần tử postings.

### Chưa chạy

- Chờ đủ 2–3 giờ để xem head tự cắt block, checkpoint và việc cắt WAL: **chưa chạy**; mô tả theo [P9][P10].
- Compaction nhiều bậc, retention, `out_of_order_time_window`: **chưa chạy**.
- Mọi thứ về InfluxDB (TSM và bản 3): **chưa chạy**.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Prometheus giữ toàn bộ dữ liệu trong RAM?"
> Chỉ head (2–3 giờ gần nhất) có phần trong RAM, và từ 2.19 chunk đã đầy của head được memory-map. Block cũ nằm trên đĩa, chỉ được đọc khi truy vấn. Thứ luôn ở RAM là đối tượng series và index của head. [P9]

> [!question]- "RAM tỷ lệ với số mẫu mỗi giây?"
> Tỷ lệ chủ yếu với **số series trong head**. Lab: cùng 100 000 mẫu mỗi lần scrape nhưng head 600 392 series tốn 1,9 GB.

> [!question]- "Series ngừng gửi thì 5 phút sau mới biến mất?"
> Chỉ đúng khi không có dấu stale. Với scrape thông thường, series vắng mặt ở lần scrape kế tiếp là biến mất khỏi instant query ngay. [P5]

> [!question]- "Retention 15 ngày thì đúng ngày thứ 16 dữ liệu mất?"
> Block bị xoá khi nằm trọn ngoài cửa sổ; block có thể dài tới 10% retention, và việc dọn chạy nền. [P3][P12]

> [!question]- "InfluxDB 3 là InfluxDB 2 nhanh hơn?"
> Khác từ nền: không còn TSM, không còn chỉ mục series, lưu Parquet trên object storage, truy vấn bằng DataFusion. Đặc tính vận hành (độ trễ xác nhận ghi, chi phí cardinality, cách truy vấn) đổi theo. [I4][I6][I7]

> [!question]- "Cardinality không giới hạn nghĩa là miễn phí?"
> Nghĩa là không còn cấu trúc trong RAM lớn theo số series. Chi phí chuyển sang lưu trữ và quét cột, theo chính mô tả của nhà phát triển. [I7]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Chu kỳ scrape 30 giây. Một chunk của head đầy sau bao lâu, và một series có bao nhiêu chunk trong một block 2 giờ?
> 120 mẫu × 30 giây = 60 phút. Một block 2 giờ chứa 240 mẫu của series đó, tức 2 chunk.

> [!question]- Câu 2. Vì sao bản ghi `Series` trong WAL chỉ viết một lần, và điều đó buộc checkpoint phải làm gì?
> Để mẫu chỉ mang ID thay vì cả tập nhãn. Khi xoá segment cũ, bản ghi `Series` của những series còn sống nằm trong đó sẽ mất, nên checkpoint phải chép lại chúng; nếu không các bản ghi `Samples` về sau không gắn được vào series nào.

> [!question]- Câu 3. Retention 90 ngày. Block lớn nhất dài bao nhiêu, và dữ liệu cũ nhất có thể bao nhiêu ngày tuổi?
> Nhỏ hơn giữa 31 ngày và 10% × 90 = 9 ngày, tức 9 ngày (theo bậc gấp ba thì bậc thực tế gần nhất không vượt 9 ngày là 162 giờ = 6,75 ngày). Dữ liệu cũ nhất có thể tới khoảng 90 + 6,75 ngày.

> [!question]- Câu 4. Một dịch vụ 200 pod, mỗi pod 500 series, triển khai lại 6 lần trong 2 giờ, tên pod đổi mỗi lần. Head giữ khoảng bao nhiêu series ở cuối khoảng đó?
> Mỗi lần triển khai tạo 100 000 series mới; series cũ ở lại head tới lần cắt kế tiếp. Sau lần chạy đầu và 6 lần triển khai: tới 700 000 series trong head dù lúc nào cũng chỉ 100 000 đang nhận mẫu. Với khoảng 2,6 kB mỗi series như trong lab, đó là gần 2 GB.

> [!question]- Câu 5. Truy vấn `{job="api", path=~"/v1/.*"}` với `path` có 2 triệu giá trị. Bước nào đắt?
> Bước xử lý regex: phải duyệt các giá trị của `path` để tìm giá trị khớp rồi hợp các danh sách postings, trước khi giao với `job="api"`. Chi phí theo số giá trị của nhãn. ◇

> [!question]- Câu 6. Ứng dụng ghi vào InfluxDB 3 Core bằng một luồng, mỗi request một điểm, chờ phản hồi rồi mới gửi tiếp. Thông lượng tối đa xấp xỉ bao nhiêu và sửa thế nào?
> Khoảng một request mỗi giây, vì mỗi request chờ lần flush WAL kế tiếp. Sửa bằng cách gom nhiều điểm vào một request và gửi song song; `no_sync=true` bỏ chờ nhưng đánh đổi độ bền. [I4][I6]

---

## 12. Checklist thực hành

- [ ] Có biểu đồ `prometheus_tsdb_head_series` và `scrape_series_added` theo job, kèm cảnh báo khi tăng đột biến.
- [ ] Mọi job có `sample_limit`; nhãn không giới hạn bị bỏ bằng `metric_relabel_configs`.
- [ ] Biết thời gian phát lại WAL của Prometheus đang chạy (đọc log lần khởi động gần nhất) và nó có chấp nhận được không.
- [ ] Dự toán đĩa đã tính đỉnh WAL, `chunks_head` và block lớn nhất trong lúc compaction; giới hạn dung lượng ở 80–85%.
- [ ] Cảnh báo vắng mặt không dựa vào "giá trị cuối"; biết metric nào đến từ exporter tự gắn timestamp.
- [ ] Nếu có nguồn gửi trễ: đã đặt `out_of_order_time_window` theo độ trễ đo được; nạp bù lịch sử qua `promtool`.
- [ ] Với InfluxDB: biết mình đang ở thế hệ TSM hay bản 3; với bản 3, client ghi theo lô và song song, và đã quyết định về `no_sync`.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen]] · [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Tên metric là nhãn `__name__`; UTF-8 từ 3.0 | P1 |
| Không dùng nhãn cho tập giá trị không giới hạn | P2 |
| Block 2 giờ; WAL segment 128 MB, giữ tối thiểu 3 file; `chunks_head`; tombstones; retention mặc định 15 ngày, hai cờ retention; block lớn nhất 10% retention hoặc 31 ngày; 1–2 byte mỗi mẫu; công thức dung lượng; 80–85%; không nhân bản, không NFS; snapshot; không nạp bù 3 giờ gần nhất | P3 |
| Định dạng file chunk (magic, CRC-32C, 512 MiB, tham chiếu 64 bit); `XOR2` và cấu hình chọn mã hoá; mã cho stale NaN | P4 |
| Lookback 5 phút; quy tắc đánh dấu stale; exporter tự gắn timestamp; `track_timestamps_staleness` | P5 |
| Trước 2.39: thứ tự trong series và giới hạn 1 giờ; `out_of_order_time_window` | P6 |
| Mặc định 0; 30 mẫu lệch thứ tự chưa nén; Write-Behind Log; block chồng thời gian | P7 |
| `sample_limit`, `label_limit`, `label_value_length_limit` mặc định 0 | P8 |
| Chunk đang mở; 120 mẫu hoặc 2 giờ; memory-map từ 2.19; cắt head khi đủ 3 giờ; dựng lại head khi khởi động | P9 |
| Ba loại bản ghi WAL; `Series` ghi một lần; trang 32 KiB, checksum, Snappy; xoá 2/3 segment; checkpoint và thứ tự phát lại | P10 |
| Bố cục block; `meta.json`; TOC 52 byte; symbol table; series căn 16 byte; postings; postings offset table | P11 |
| Chu trình compaction mỗi phút; thứ tự ưu tiên; các bậc 2h…486h; ngưỡng tombstone 5%; cách gộp chunk; quy tắc retention theo thời gian và dung lượng | P12 |
| Phiên bản 3.16.0 và 3.17.0-rc.0 | PR |
| Series key, tag có chỉ mục, field không | I1 |
| Đường ghi TSM; `fsync` trước khi xác nhận; cache; TSI; ghi chú "phiên bản cũ hơn" | I2 |
| Thành phần TSM; segment WAL khoảng 10 MB; bố cục file TSM; nén theo kiểu; level compaction; tombstone; ghi đè | I3 |
| Đường ghi InfluxDB 3 Core: flush WAL mỗi giây, 900 file WAL, Parquet mỗi 10 phút, 5 phút gần nhất trong RAM, cache Parquet; `no_sync`; `exec-mem-pool-size` | I4 |
| Core 3.12.4; trần bộ đệm WAL và mã `429` từ 3.12.0 | I5 |
| Flight, DataFusion, Arrow, Parquet; một tiến trình; lưu trữ bộ nhớ/đĩa/object; client một luồng một request mỗi giây; compaction, HA, read replica ở Enterprise | I6 |
| Viết bằng Rust; tag là cột, không có chỉ mục series trong RAM; tuyên bố về cardinality; Last Value Cache, Distinct Value Cache; SQL và InfluxQL | I7 |
| Engine mới của Enterprise: cờ, file `.pt`, mặc định cho cụm mới, khoá sắp, mã hoá, hạ cấp xoá file `.pt` | I8 |
| GA 15/04/2025; giấy phép MIT/Apache 2 của Core; định vị "recent-data engine" | I9 |
| Mọi con số ở mục 2.4, 5, 6, 9 và các dòng log | Tôi chạy trực tiếp trên Prometheus 2.45.3 ngày 2026-12-23 |
| ◇ Lý do giữ 3 giờ rồi cắt 2 giờ; cách xử lý regex/phủ định trên postings; chu kỳ scrape dài hơn lookback; chi phí truy vấn theo tag của engine cột | Kiến thức nền hoặc suy luận, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **P1** — Prometheus docs, *Data model*: https://prometheus.io/docs/concepts/data_model/
- **P2** — Prometheus docs, *Metric and label naming*: https://prometheus.io/docs/practices/naming/
- **P3** — Prometheus docs, *Storage*: https://prometheus.io/docs/prometheus/latest/storage/
- **P4** — Prometheus source, *Chunks disk format*: https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/chunks.md
- **P5** — Prometheus docs, *Querying basics*: https://prometheus.io/docs/prometheus/latest/querying/basics/
- **P6** — PromLabs, *What's New in Prometheus 2.39?*: https://promlabs.com/blog/2022/10/05/whats-new-in-prometheus-2-39/
- **P7** — Grafana Labs, *Introducing out-of-order sample ingestion*: https://grafana.com/blog/2022/09/07/new-in-grafana-mimir-introducing-out-of-order-sample-ingestion
- **P8** — Prometheus docs, *Configuration*: https://prometheus.io/docs/prometheus/latest/configuration/configuration/
- **P9** — Ganesh Vernekar, *Prometheus TSDB (Part 1): The Head Block*: https://ganeshvernekar.com/blog/prometheus-tsdb-the-head-block/
- **P10** — Ganesh Vernekar, *Prometheus TSDB (Part 2): WAL and Checkpoint*: https://ganeshvernekar.com/blog/prometheus-tsdb-wal-and-checkpoint/
- **P11** — Ganesh Vernekar, *Prometheus TSDB (Part 4): Persistent Block and its Index*: https://ganeshvernekar.com/blog/prometheus-tsdb-persistent-block-and-its-index/
- **P12** — Ganesh Vernekar, *Prometheus TSDB (Part 6): Compaction and Retention*: https://ganeshvernekar.com/blog/prometheus-tsdb-compaction-and-retention/
- **PR** — Prometheus releases: https://github.com/prometheus/prometheus/releases/
- **I1** — InfluxDB v2 docs, *Data elements*: https://docs.influxdata.com/influxdb/v2/reference/key-concepts/data-elements/
- **I2** — InfluxDB v2 docs, *Storage engine*: https://docs.influxdata.com/influxdb/v2/reference/internals/storage-engine/
- **I3** — InfluxDB v1 docs, *In-memory indexing and the TSM storage engine*: https://docs.influxdata.com/influxdb/v1/concepts/storage_engine/
- **I4** — InfluxDB 3 Core docs, *Data durability*: https://docs.influxdata.com/influxdb3/core/reference/internals/durability/
- **I5** — InfluxDB 3 Core release notes: https://docs.influxdata.com/influxdb3/core/release-notes/
- **I6** — InfluxData blog, *InfluxDB 3 Core and Enterprise architecture* (27/02/2025): https://www.influxdata.com/blog/influxdb3-core-enterprise-architecture
- **I7** — InfluxData, *Architecture overview of InfluxDB 3*: https://www.influxdata.com/learn/architecture-overview-of-influxdb-3/
- **I8** — InfluxDB 3 Enterprise docs, *Storage engine*: https://docs.influxdata.com/influxdb3/enterprise/reference/internals/storage-engine/
- **I9** — InfluxData, *InfluxDB 3 OSS GA announcement*: https://www.influxdata.com/blog/influxdata-announces-influxdb-3-oss-ga/

> Lưu ý trung thực: (1) Lab chạy trên **Prometheus 2.45.3**, cũ hơn nhiều so với 3.16.0. Con số 2,6 kB mỗi series là RSS đo vài chục giây sau khi tạo series, gồm cả rác chưa được Go thu gom; nó là một phép đo, không phải hằng số, và trên 3.x có thể khác. (2) Tôi không đọc được trang định dạng index trong mã nguồn Prometheus (dịch vụ đọc trang bị giới hạn truy cập tại thời điểm đó), nên phần index dựa trên bài của Ganesh Vernekar, một maintainer của TSDB; bài viết từ 2020–2021 và có thể thiếu thay đổi sau này. (3) Bốn bài của Ganesh Vernekar và bài của PromLabs, Grafana là nguồn thứ cấp, không phải tài liệu chính thức của Prometheus. (4) Trang release notes của InfluxDB 3 Core không ghi ngày phát hành từng bản; tôi chỉ khẳng định 3.12.4 là bản đứng đầu trang. (5) Các tuyên bố về hiệu năng và "cardinality không giới hạn" của InfluxDB 3 là của nhà phát triển; tôi không kiểm chứng. (6) Bài kiến trúc I6 viết khi sản phẩm còn alpha (02/2025); chi tiết có thể đã đổi, tôi đã đối chiếu các con số 1 giây và 10 phút với trang durability hiện hành (I4). (7) Tôi không tìm thấy trong các nguồn đã mở câu trả lời rõ về việc WAL của Prometheus `fsync` ở thời điểm nào, nên bài không khẳng định. (8) Các dòng ◇ là kiến thức nền hoặc suy luận chưa đối chiếu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02 TimescaleDB: hypertable, columnstore và continuous aggregate]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02 TimescaleDB: hypertable, columnstore và continuous aggregate]] · [[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN|OLAP-05 Nạp dữ liệu và materialized view: insert theo lô, MV là trigger, dictionary, JOIN, Kafka/CDC]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
