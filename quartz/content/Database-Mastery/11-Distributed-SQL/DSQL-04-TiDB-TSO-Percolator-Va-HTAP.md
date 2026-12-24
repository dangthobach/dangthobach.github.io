---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, distributed-sql, tidb, tikv, pd, tso, percolator, pessimistic-transaction, tiflash, htap, hotspot, learning]
aliases: [TiDB internals, TiKV, Placement Driver, timestamp oracle, Percolator, primary lock, TiFlash, AUTO_RANDOM, hotspot TiDB]
---

# DSQL-04 — TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner

> **Bài này dành cho ai?** Bạn đã đọc [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]], đã thấy hai cách lấy timestamp không cần trọng tài ở [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]] và [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region]]. TiDB chọn cách thứ ba, thẳng thắn nhất: **có một trọng tài**. Bài này đi qua hệ quả của lựa chọn đó, giao thức commit Percolator, và cách một bản sao dạng cột được gắn vào cùng nhóm Raft.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Distributed SQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. PD làm ba việc gì, và việc nào nằm trên đường nóng của mọi giao dịch?
> 2. TSO có định dạng thế nào, và "một nơi cấp timestamp" đổi được gì, mất gì so với TrueTime và HLC?
> 3. Trong Percolator, vì sao **primary lock** là điểm commit, và người đọc làm gì khi gặp một lock còn sót?
> 4. Giao dịch pessimistic của TiDB khác InnoDB ở đâu, dù cùng mang tên `REPEATABLE READ`?
> 5. TiFlash nhận dữ liệu bất đồng bộ mà vẫn đọc nhất quán: bằng cách nào?
> 6. Vì sao `AUTO_INCREMENT` làm nghẽn một cluster nhiều node, và `AUTO_RANDOM` sắp xếp các bit thế nào để tránh?

> [!summary] TL;DR (8 dòng)
> 1. Ba thành phần: **TiDB server** (SQL, không trạng thái), **TiKV** (KV có giao dịch, mỗi Region một nhóm Raft, RocksDB bên dưới), **PD** (cấp timestamp, giữ bản đồ Region, điều phối).
> 2. Mọi timestamp đến từ **TSO** ở PD: 46 bit mili-giây + 18 bit logic, luôn tăng. Không cần giả định về đồng hồ giữa các node dữ liệu; đổi lại mọi giao dịch phụ thuộc một dịch vụ tập trung.
> 3. Giao dịch theo **Percolator**: prewrite (ghi lock + giá trị tại `start_ts`) → lấy `commit_ts` → commit **primary** → commit phần còn lại bất đồng bộ.
> 4. Ba column family: `CF_DEFAULT` (giá trị tại `start_ts`), `CF_LOCK` (lock đang giữ), `CF_WRITE` (bản ghi commit tại `commit_ts`, trỏ về `start_ts`).
> 5. Mặc định **pessimistic** (từ v3.0.8): DML khoá hàng ngay khi chạy. `REPEATABLE READ` của TiDB thật ra là **snapshot isolation**; không có gap lock.
> 6. Async commit và 1PC (bật mặc định cho cluster mới từ v5.0) bỏ bớt vòng trên đường trả lời client.
> 7. **TiFlash** là Raft *learner* lưu theo cột: nhận log bất đồng bộ, không bỏ phiếu; trước mỗi lần đọc nó xác nhận tiến độ với leader nên vẫn đọc snapshot nhất quán.
> 8. Khoá tăng dần gây hotspot: `AUTO_RANDOM` đặt các **bit shard ở phía cao** của khoá để rải ghi ra nhiều Region.

---

## 0. Ẩn dụ: quầy phát số thứ tự

Một toà nhà nhiều quầy giao dịch (TiKV) và nhiều lễ tân (TiDB server). Ở sảnh có **một máy phát số** (TSO). Mọi việc, dù ở quầy nào, đều phải lấy số trước. Vì chỉ có một máy, hai số bất kỳ luôn so sánh được, và ai lấy sau chắc chắn có số lớn hơn: không cần đồng bộ đồng hồ giữa các quầy, không cần chờ "cho chắc".

Cái giá hiển nhiên: ai cũng phải đi qua sảnh. Sảnh xa thì mất thời gian đi lại; máy hỏng thì cả toà nhà chờ.

| Trong ẩn dụ | Trong TiDB |
|---|---|
| Máy phát số ở sảnh | TSO trong PD leader |
| Lấy số khi bắt đầu việc | `start_ts` |
| Lấy thêm số khi hoàn tất | `commit_ts` |
| Lễ tân nhận yêu cầu, không giữ hồ sơ | TiDB server không trạng thái |
| Quầy giữ hồ sơ theo ngăn A–C, D–F | TiKV, Region |
| Bản sao chụp theo cột để thống kê | TiFlash |

---

## 1. TiDB hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Trang lịch phát hành liệt kê các bản mới nhất của dòng tự vận hành: **8.5.8** (2026-08-27), 8.5.7 (2026-07-09), và 7.5.8 (2026-09-17) cho dòng 7.5. Bản DMR gần nhất trong danh sách là 8.4.0-DMR (2024-11). [T8] Trang đó không gắn nhãn LTS; việc 8.5 và 7.5 là các dòng hỗ trợ dài hạn là hiểu biết nền ◇.
> - TiDB dùng giấy phép **Apache 2.0**. [T9]
> - Tài liệu `stable` tôi đọc thuộc nhánh 8.5.
> - PingCAP còn có các dịch vụ đám mây với kiến trúc riêng; bài này chỉ nói về TiDB tự vận hành.

---

## 2. Ba thành phần

![[Database-Mastery/assets/dbm-dsql-04-kien-truc-tidb-htap.svg]]

### 2.1 TiDB server

Nhận kết nối giao thức MySQL, phân tích và tối ưu SQL, dịch thành thao tác key-value. Nó **đệm các lệnh ghi của giao dịch trong bộ nhớ riêng** cho tới lúc commit và đóng vai coordinator của 2PC. [T5] Vì không giữ dữ liệu bền, thêm bớt TiDB server là thêm bớt năng lực tính toán.

Mã hoá bảng xuống key-value [T1]:

```
Hàng:               t{TableID}_r{RowID}                           → các cột
Index unique / PK:  t{TableID}_i{IndexID}_{giá trị cột}           → RowID
Index thường:       t{TableID}_i{IndexID}_{giá trị cột}_{RowID}   → null
```

Nếu bảng có khoá chính kiểu số nguyên thì giá trị đó được dùng làm RowID. [T1] Với khoá chính `CLUSTERED`, chính khoá chính đóng vai RowID. [T13]

### 2.2 TiKV

- Dữ liệu chia thành **Region**, mỗi Region là khoảng `[StartKey, EndKey)`; mặc định 256 MiB, tách khi vượt 384 MiB, gộp với hàng xóm khi dưới 54 MiB. [T2][T3]
- Mỗi Region là một nhóm Raft, thường 3 peer; chỉ leader nhận ghi; ghi thành công khi đa số có log. [T3]
- Mỗi store có một RocksDB cho dữ liệu Region và một instance RocksDB **riêng** cho Raft log. [T3]
- TiKV tự mô tả cơ chế multi-Raft của mình là dựa trên thiết kế của Spanner. [T3]
- **Coprocessor**: TiDB đẩy một phần tính toán (lọc, gộp) xuống TiKV; mỗi request chỉ chạm dữ liệu của một Region. [T3]

### 2.3 PD

1. **Cấp timestamp** (TSO, mục 3).
2. **Giữ bản đồ Region**: TiDB hỏi PD để biết key nào thuộc Region nào ở store nào, rồi gom key theo Region. [T5]
3. **Điều phối**: cân bằng Region và leader, xử lý Region nóng. [T2][T13]

Chỉ việc thứ nhất nằm trên đường nóng của **mọi** giao dịch; bản đồ Region được cache ở TiDB.

---

## 3. TSO: một nơi cấp timestamp

### 3.1 Định dạng

TSO là một số nguyên gồm hai phần: **46 bit đầu** là thời gian vật lý tính bằng mili-giây UNIX, **18 bit cuối** là bộ đếm logic. Ví dụ của tài liệu: `443852055297916932` ứng với thời điểm vật lý 2023-08-27 20:33:41.687 và phần logic 4. [T4] Bộ đếm logic tăng khi nhiều timestamp rơi vào cùng một mili-giây hoặc khi đồng hồ lùi; TSO luôn tiến, không bao giờ lùi. [T4]

18 bit logic cho tối đa 2^18 = 262 144 giá trị trong một mili-giây (đây là phép tính từ định dạng, không phải con số thông lượng được công bố).

```sql
BEGIN; SET @ts := @@tidb_current_ts; ROLLBACK;
SELECT TIDB_PARSE_TSO(@ts), TIDB_PARSE_TSO_LOGICAL(@ts);   -- [T4]
```

### 3.2 Cách cấp

Theo mô tả trong TiKV Deep Dive [T7]:

- Oracle định kỳ **đặt trước một dải timestamp** bằng cách ghi mốc cao nhất đã cấp phát xuống lưu trữ bền, rồi phục vụ yêu cầu **từ bộ nhớ**. Không có ghi đĩa cho từng timestamp.
- Nếu oracle khởi động lại, timestamp **nhảy vọt** tới mốc đã lưu, nên không bao giờ lùi.
- **Gom lô**: mỗi bên yêu cầu chỉ giữ một RPC đang chờ tới oracle; tải càng cao thì mỗi RPC gom càng nhiều yêu cầu. Thông lượng tăng mà thứ tự vẫn giữ.
- Oracle nằm trong PD và được nhân bản bằng Raft. Khi leader hỏng, **không cấp được timestamp cho tới khi bầu xong leader mới**.
- Giới hạn được nêu thẳng: một node không scale ngang được, và bên yêu cầu ở xa phải chịu độ trễ khứ hồi; TrueTime và HLC được nhắc tới như các phương án thay thế.

### 3.3 Đổi được gì, mất gì

| | TrueTime (Spanner) | HLC + max-offset (CockroachDB) | TSO (TiDB) |
|---|---|---|---|
| Thứ tự toàn cục giữa mọi giao dịch | Có, nhờ commit wait | Chỉ giữa giao dịch chung key | Có, vì mọi timestamp từ một nguồn |
| Giả định về đồng hồ các node dữ liệu | ε đo được | Lệch ≤ max-offset | **Không cần** |
| Chi phí trên mỗi giao dịch | Chờ ~2ε khi ghi | Đôi khi đẩy timestamp khi đọc | Khứ hồi tới PD leader (lấy `start_ts`, thường thêm `commit_ts`) |
| Điểm yếu | Cần hạ tầng giờ đặc biệt | Tính đúng dựa trên giả định | Phụ thuộc tập trung; đắt khi trải nhiều vùng |

Nguồn của từng cột: [S1], [C10], [T4][T7] (xem bài DSQL-02 và DSQL-03 cho hai cột đầu).

---

## 4. Giao dịch kiểu Percolator

![[Database-Mastery/assets/dbm-dsql-04-percolator-primary-lock.svg]]

### 4.1 Ba column family

TiKV ánh xạ ba "cột" của Percolator thành ba column family của RocksDB [T6]:

| CF | Key → Value | Ý nghĩa |
|---|---|---|
| `CF_DEFAULT` | `(key, start_ts)` → giá trị | Dữ liệu, ghi ngay từ lúc prewrite |
| `CF_LOCK` | `key` → thông tin lock | Lock đang giữ; lock phụ ghi vị trí của primary |
| `CF_WRITE` | `(key, commit_ts)` → thông tin commit (chứa `start_ts`) | "Phiên bản này đã commit"; có bốn loại: Put, Delete, Rollback, Lock |

Key được mã hoá giữ thứ tự rồi nối thêm timestamp **đảo bit** theo big-endian, nên phiên bản mới đứng trước. [T6] Chỉ bản ghi loại Put mới có giá trị tương ứng trong `CF_DEFAULT`. [T6] **Ngoại lệ, giá trị ngắn (`short_value`):** giá trị dài không quá 255 byte (hằng `SHORT_VALUE_MAX_LEN`) không được ghi vào `CF_DEFAULT`. Lúc prewrite TiKV nhúng nó vào lock; lúc commit nó được chuyển sang bản ghi `CF_WRITE`, nên đường đọc chỉ cần `CF_WRITE`. Trang T6 không mô tả tối ưu này; nguồn là mã nguồn TiKV [T19].

**Đọc tại `ts`** [T6]: nếu `CF_LOCK` có lock với timestamp trong `[0, ts]` thì lùi lại và thử sau (hoặc xử lý lock, mục 4.3); nếu không, tìm bản ghi mới nhất trong `CF_WRITE` có `commit_ts ≤ ts`, lấy `start_ts` trong đó, rồi đọc `CF_DEFAULT[(key, start_ts)]` (giá trị ngắn thì nằm ngay trong bản ghi `CF_WRITE`, không cần bước này [T19]).

### 4.2 Thứ tự thao tác (optimistic)

1. `BEGIN`: lấy `start_ts` từ PD. Nó cũng là phiên bản snapshot để đọc. [T5]
2. Đọc: lấy định tuyến từ PD, đọc phiên bản tại `start_ts` từ TiKV. [T5]
3. Ghi: TiDB kiểm tra kiểu dữ liệu, `NOT NULL` rồi **giữ trong bộ nhớ**, chưa đụng TiKV. [T5]
4. `COMMIT`, pha một: chọn một key làm **primary**; gom key theo Region; gửi **prewrite**. Mỗi TiKV kiểm tra xung đột rồi ghi `CF_LOCK` và `CF_DEFAULT` tại `start_ts` (giá trị ngắn nằm luôn trong lock, không ghi `CF_DEFAULT` [T19]). Prewrite thất bại nếu key đã có lock hoặc đã có phiên bản commit mới hơn `start_ts`. [T5][T6]
5. Mọi prewrite thành công: lấy `commit_ts` từ PD. [T5]
6. Pha hai: gửi **commit cho primary**: xoá lock của primary và ghi `CF_WRITE[(primary, commit_ts)]` trỏ về `start_ts`. Nếu lock của primary không còn, commit thất bại. [T6]
7. Trả lời client. [T5]
8. Commit các key còn lại và dọn lock **bất đồng bộ**. [T5][T6]

**Vì sao primary là điểm commit.** Bước 6 là một thao tác ghi nguyên tử trong **một** Region, tức một nhóm Raft. Trước nó, mọi thứ có thể bị cuốn lui; sau nó, giao dịch đã xong dù các key phụ chưa được commit. [T6] Đây là cùng một ý với transaction record của CockroachDB ở DSQL-01: trạng thái của cả giao dịch nằm ở đúng một nơi.

### 4.3 Người đọc gặp lock còn sót

Gặp lock của giao dịch khác, người đọc tra **primary** của lock đó [T6]:

- Primary không còn lock và có bản ghi commit trong `CF_WRITE`: giao dịch đã commit → **cuốn tới** key này (ghi nốt bản ghi commit).
- Primary không còn lock và không có bản ghi commit: giao dịch đã huỷ → **cuốn lui**.
- Primary còn lock nhưng quá cũ (tuổi tính theo thời gian ghi trong lock): coi như coordinator đã chết → cuốn lui.
- Còn lại: giao dịch đang chạy → chờ.

### 4.4 Pessimistic: mặc định từ v3.0.8

Cluster tạo mới từ v3.0.8 dùng giao dịch pessimistic; cluster nâng cấp giữ chế độ cũ. Chọn bằng `tidb_txn_mode` hoặc `BEGIN PESSIMISTIC`. [T12]

Khác biệt so với optimistic: `UPDATE`, `DELETE`, `INSERT`, `SELECT FOR UPDATE` là *current read*, đọc phiên bản commit **mới nhất** và **khoá hàng ngay khi chạy**, không đợi tới commit. `SELECT` thường vẫn đọc snapshot tại lúc giao dịch bắt đầu. [T12] Khi `COMMIT`, giao thức prewrite/commit ở mục 4.2 vẫn chạy; lock pessimistic đã giữ chỗ nên prewrite hầu như không thất bại vì xung đột.

Chi tiết vận hành [T12]:

- Chờ khoá hết `innodb_lock_wait_timeout` (mặc định 50 giây) thì lỗi 1205; deadlock được phát hiện và một giao dịch bị kết thúc với lỗi 1213.
- **Pipelined locking** (mặc định bật): TiKV báo đã khoá cho TiDB *trước khi* lock được ghi bền, để giảm độ trễ. Rủi ro: phân vùng mạng hoặc node hỏng đúng lúc đó có thể làm giao dịch khác không bị chặn, và hiếm khi làm commit thất bại.
- **In-memory pessimistic lock** (từ TiKV v6.0.0, mặc định bật): lock chỉ nằm trong RAM của leader; có thể mất khi cô lập mạng hoặc node hỏng.
- Giao dịch pessimistic sống tối đa 1 giờ theo mặc định (`max-txn-ttl`).
- Lệnh autocommit thử commit kiểu optimistic trước.

Hai tối ưu "giảm độ trễ bằng cách không ghi bền lock" trên đây an toàn vì tính đúng cuối cùng vẫn do **prewrite** bảo đảm: lock pessimistic bị mất thì prewrite sẽ phát hiện xung đột và giao dịch thất bại lúc commit thay vì âm thầm ghi đè.

### 4.5 Mức cô lập

- `REPEATABLE READ` (mặc định) của TiDB được cài đặt là **snapshot isolation** và chỉ mang tên đó để tương thích MySQL; tài liệu nói rõ nó khác cả Repeatable Read của ANSI lẫn của MySQL. Nó không cho phantom theo nghĩa chặt nhưng **cho phép write skew**. [T18]
- `READ COMMITTED` có từ v4.0, **chỉ có hiệu lực trong chế độ pessimistic**; trong optimistic nó bị bỏ qua. [T18]
- Khác MySQL: MySQL ở Repeatable Read có thể cập nhật một hàng đã bị giao dịch khác sửa sau khi mình bắt đầu; TiDB optimistic sẽ cuốn lui giao dịch đó lúc commit, TiDB pessimistic thì chờ khoá rồi commit. [T18]
- **Không có gap lock**: chèn đồng thời vào một khoảng đang bị khoá không bị chặn. `SELECT … LOCK IN SHARE MODE` mặc định không làm gì. [T12]

### 4.6 Async commit và 1PC

Từ v5.0, với **async commit** client được trả lời sau khi pha prewrite hoàn tất, pha hai chạy nền; khi giao dịch chỉ chạm **một Region**, pha hai được bỏ hẳn thành commit một pha. Bật mặc định cho cluster tạo mới từ v5.0; cluster nâng cấp phải bật `tidb_enable_async_commit` và `tidb_enable_1pc`. Số liệu của release notes: độ trễ sysbench update-index ở 64 luồng giảm từ 12,04 ms xuống 7,01 ms. [T10]

Tương ứng với parallel commit của CockroachDB (DSQL-01, mục 4.3): cả hai biến điều kiện commit thành một mệnh đề về trạng thái đã bền của các key, để không phải chờ thêm một vòng.

---

## 5. HTAP: TiFlash là một Raft learner

- Replica của TiFlash là một vai đặc biệt, **Raft Learner**, nhân bản **bất đồng bộ**. TiFlash chậm hoặc ngừng không ảnh hưởng tới TiKV. [T16]
- TiFlash cho **snapshot isolation** như TiKV. Trước mỗi lần đọc, replica gửi một yêu cầu xác nhận tiến độ nhẹ tới leader, và chỉ đọc khi tiến độ nhân bản của nó đã bao phủ timestamp đọc. [T16]
- Dữ liệu **không** tự có ở TiFlash: phải tạo replica TiFlash cho từng bảng. [T16]
- Optimizer có thể dùng TiFlash (theo cột), TiKV (theo hàng) hoặc cả hai trong một truy vấn, chọn theo ước lượng chi phí, tương tự cách chọn index. [T16]
- Khuyến nghị đặt TiFlash trên node khác TiKV để cách ly tải. [T16] Chế độ MPP (từ v5.0) cho nhiều node TiFlash cùng thực thi join lớn, trao đổi dữ liệu qua toán tử `Exchange`. [T10]

Vì sao thiết kế này đáng chú ý: thông thường OLAP đọc từ một bản sao **qua ETL hoặc CDC**, nghĩa là có độ trễ không xác định và không có snapshot chung với OLTP. Ở đây bản cột là một thành viên (không bỏ phiếu) của **chính nhóm Raft** chứa dữ liệu, nên "tôi đã nhận tới đâu" là một câu hỏi có câu trả lời chính xác (vị trí trong log). Kết hợp với timestamp đọc từ TSO, truy vấn phân tích thấy đúng snapshot mà một truy vấn OLTP tại cùng timestamp sẽ thấy.

Cái giá: độ trễ của truy vấn TiFlash bao gồm **thời gian chờ learner bắt kịp**. Nếu learner tụt xa, truy vấn chậm thay vì trả dữ liệu cũ.

---

## 6. Hotspot do khoá tăng dần

### 6.1 Cơ chế

Bảng có khoá chính số nguyên tự tăng (hoặc RowID ẩn tự tăng): hàng mới luôn có key lớn nhất, luôn rơi vào **Region cuối** của bảng. [T13] Một leader trên một store nhận toàn bộ ghi. Tách Region không giúp: nửa bên phải lại hứng hết. Tài liệu liệt kê thêm: index trên cột tăng đơn điệu theo thời gian; `INSERT` với nhiều giá trị index lặp lại; bảng nhỏ bị đọc dày đặc (hotspot đọc). [T13]

### 6.2 Các phương án

| Phương án | Cách làm | Giới hạn |
|---|---|---|
| `SHARD_ROW_ID_BITS = n` | Rải RowID ẩn ra 2^n shard (4 bit = 16, 6 bit = 64) | Chỉ áp dụng cho dữ liệu ghi mới; **không dùng được với khoá chính `CLUSTERED`** [T13] |
| `AUTO_RANDOM` | Thay `AUTO_INCREMENT` khi khoá chỉ cần duy nhất | Chỉ cho `BIGINT`, phải là cột đầu của khoá chính, không dùng với khoá chính `NONCLUSTERED`; không thêm/bỏ bằng `ALTER TABLE` [T14] |
| `PRE_SPLIT_REGIONS = n` | Tách sẵn 2^n Region lúc tạo bảng | Đi kèm một trong hai cách trên [T14] |
| Coprocessor cache, đọc ở follower theo tải (v7.1+) | Cho hotspot **đọc** | [T13] |

**Bố cục bit của `AUTO_RANDOM(S, R)`** với cột có dấu [T14]:

```
bit 63                                                            bit 0
┌────┬──────────────────┬───────────────┬───────────────────────────────┐
│dấu │ dự trữ (64 − R)  │ shard: S bit  │ tăng dần: R − 1 − S bit       │
└────┴──────────────────┴───────────────┴───────────────────────────────┘
 mặc định S = 5 (1–15), R = 64 (32–64); phần tăng dần phải ≥ 27 bit
```

Bit shard lấy từ một hàm băm của **thời điểm bắt đầu giao dịch**; phần tăng dần được cấp tuần tự để bảo đảm duy nhất. [T14] Vì bit shard nằm **phía cao**, các giao dịch khác nhau rơi vào 2^S khoảng key khác nhau; các hàng trong cùng một giao dịch thì chung shard và vẫn nằm cạnh nhau.

Phát hiện: **Key Visualizer** trong TiDB Dashboard: vệt chéo bậc thang sáng là hotspot ghi kiểu nối đuôi, vệt ngang sáng là hotspot đọc; hoặc xem store nào có CPU Raftstore cao lệch hẳn. [T13]

---

## 7. Những vấn đề hóc búa

### 7.1 TSO: điểm tập trung trên đường nóng

- **Hiện tượng.** Triển khai trải hai vùng; TiDB server ở vùng xa PD leader có độ trễ mọi giao dịch cao hơn đều một lượng cố định. Hoặc: PD đổi leader, toàn cluster khựng vài giây.
- **Nguyên nhân.** Mỗi giao dịch cần `start_ts`, thường thêm `commit_ts`, đều từ PD leader. [T5][T7]
- **Hệ thống làm gì.** Cấp từ bộ nhớ, đặt trước theo dải, gom lô theo tải. [T7]
- **Giới hạn.** Oracle không scale ngang; client ở xa chịu khứ hồi; leader hỏng thì ngừng cấp tới khi bầu xong. [T7]
- **Đo.** Tách riêng thời gian chờ TSO trong độ trễ giao dịch (TiDB có metric cho việc này ◇).
- **Xử lý.** Đặt PD leader gần nơi tập trung TiDB server; với triển khai nhiều vùng, chấp nhận rằng TiDB thiên về "một vùng chính" hơn là ghi đồng đều ở mọi vùng.

### 7.2 Tên giống MySQL, ngữ nghĩa không giống

- **Hiện tượng.** Ứng dụng chuyển từ MySQL dựa vào gap lock để chặn chèn trùng theo khoảng, hoặc dựa vào `LOCK IN SHARE MODE`; sang TiDB xuất hiện dữ liệu vi phạm bất biến.
- **Nguyên nhân.** Không có gap lock; `LOCK IN SHARE MODE` mặc định là no-op; `REPEATABLE READ` là snapshot isolation nên cho phép write skew. [T12][T18]
- **Giới hạn.** Từ v8.3.0 có `tidb_enable_shared_lock_promotion` để `LOCK IN SHARE MODE` lấy khoá **độc quyền**, tức an toàn hơn nhưng không phải khoá chia sẻ thật. [T12]
- **Xử lý.** Ràng buộc bằng unique index thay cho gap lock; bất biến nhiều hàng thì khoá tường minh một hàng đại diện bằng `SELECT … FOR UPDATE`.

### 7.3 Lỗi xuất hiện ở `COMMIT`

- **Hiện tượng.** Mọi lệnh trong giao dịch trả về thành công, `COMMIT` mới báo lỗi xung đột; code không kiểm tra kết quả `COMMIT` nên mất dữ liệu trong im lặng.
- **Nguyên nhân.** Chế độ optimistic chỉ phát hiện xung đột lúc prewrite. [T5] Ngay cả pessimistic, pipelined locking và in-memory lock vẫn để lại khả năng hiếm là commit thất bại. [T12]
- **Hệ thống làm gì.** Từ v8.0.0, TiDB **không còn** tự thử lại giao dịch optimistic (`tidb_disable_txn_auto_retry` bị loại bỏ); tài liệu cảnh báo cơ chế cũ có thể gây lost update vì lần thử lại dùng `start_ts` mới. [T5]
- **Xử lý.** Luôn xử lý lỗi của `COMMIT`; ứng dụng tự thử lại cả giao dịch; ưu tiên pessimistic cho tải có tranh chấp.

### 7.4 `AUTO_RANDOM` sửa hotspot ghi, không sửa mọi hotspot

- **Hiện tượng.** Đã đổi khoá chính sang `AUTO_RANDOM`, Key Visualizer vẫn có một vệt chéo sáng.
- **Nguyên nhân.** Bảng có **secondary index trên cột thời gian** (`created_at`). Entry của index đó có key tăng dần và dồn về Region cuối của *index*. [T13]
- **Giới hạn.** Không có thuộc tính tương tự `AUTO_RANDOM` cho index trên cột có sẵn ý nghĩa thứ tự: rải nó ra thì mất khả năng quét theo khoảng thời gian.
- **Xử lý.** Bỏ index nếu không thật cần; hoặc ghép một cột có độ phân tán cao lên đầu index (ví dụ `(tenant_id, created_at)`) nếu truy vấn luôn lọc theo cột đó.

### 7.5 Giao dịch dài: GC và DDL cùng bị kẹt

- **Hiện tượng.** Một phiên quên commit; vài giờ sau truy vấn quét chậm dần và một lệnh `ALTER TABLE` treo.
- **Nguyên nhân.** (a) Từ v6.1.0, TiDB tính `startTS` của các giao dịch đang chạy khi xác định **GC safe point**; giao dịch dài chặn safe point, phiên bản cũ tích lại. Mức chặn tối đa do `tidb_gc_max_wait_time` quy định, quá thì safe point bị đẩy cưỡng bức. [T17] (b) **Metadata lock** (mặc định bật từ v6.5.0): mỗi lần đổi trạng thái của DDL phải chờ mọi giao dịch đang dùng phiên bản metadata cũ của bảng đó kết thúc. DML không bao giờ bị chặn, **DDL thì bị giao dịch cũ chặn**. [T15]
- **Phát hiện.** `mysql.tidb_mdl_view` cho biết DDL nào bị phiên nào chặn. [T15]
- **Xử lý.** Timeout cho giao dịch nhàn rỗi ở phía ứng dụng và connection pool; `KILL` phiên chặn. [T15]

### 7.6 TiFlash tụt lại

- **Hiện tượng.** Truy vấn phân tích bình thường mất 2 giây, giờ cao điểm ghi mất 30 giây, dù TiFlash không quá tải CPU.
- **Nguyên nhân.** Đọc ở TiFlash phải chờ learner bắt kịp vị trí log mà leader báo (mục 5). Ghi dày làm learner tụt, thời gian chờ cộng thẳng vào truy vấn. [T16]
- **Xử lý.** Tách node TiFlash khỏi TiKV [T16]; theo dõi độ trễ nhân bản của learner; với báo cáo chịu được dữ liệu cũ vài giây, đọc ở timestamp quá khứ gần để không phải chờ (tính năng stale read của TiDB ◇, tôi không mở trang đó trong đợt này).

### 7.7 Follower read không miễn phí

- **Hiện tượng.** Bật `tidb_replica_read = follower` để giảm tải leader, CPU của TiKV lại tăng.
- **Nguyên nhân.** Mỗi lần follower read, follower phải gửi `ReadIndex` tới leader và chờ apply; chi phí này cố định cho mỗi lệnh bất kể đọc nhiều hay ít, nên nặng nhất với truy vấn điểm. [T11]
- **Xử lý.** Dùng `closest-adaptive` (chỉ đọc gần khi kết quả đủ lớn) hoặc chỉ bật cho các truy vấn quét. [T11]

---

## 8. Lab tự chạy

> [!warning] Chưa chạy
> Tôi **không cài và không chạy** TiDB trong đợt này (sandbox chặn các máy chủ tải ngoài kho gói chuẩn). Mọi kết quả là **kỳ vọng theo tài liệu**. Các câu lệnh `SHOW … REGIONS`, `SPLIT TABLE`, `ALTER TABLE … SET TIFLASH REPLICA` lấy từ kiến thức nền ◇; hãy đối chiếu với tài liệu phiên bản bạn dùng. Môi trường gợi ý: `tiup playground` trên máy cá nhân.

**Lab 1 — Đọc một TSO.** Chạy đoạn SQL ở mục 3.1. Kỳ vọng: phần vật lý khớp giờ hệ thống của PD, phần logic là số nhỏ. [T4]

**Lab 2 — Nhìn hotspot rồi làm nó biến mất.**
```sql
CREATE TABLE ev_inc (id BIGINT AUTO_INCREMENT PRIMARY KEY, payload VARCHAR(200));
CREATE TABLE ev_rnd (id BIGINT AUTO_RANDOM(5) PRIMARY KEY, payload VARCHAR(200)) PRE_SPLIT_REGIONS = 4;
```
Nạp song song vài triệu hàng vào từng bảng, mở Key Visualizer. Kỳ vọng: `ev_inc` cho một vệt chéo sáng duy nhất; `ev_rnd` cho nhiều dải mờ song song. [T13][T14] Sau đó `SELECT id FROM ev_rnd LIMIT 5` để thấy các giá trị không liền nhau.

**Lab 3 — Lỗi ở COMMIT.** Hai phiên `BEGIN OPTIMISTIC`, cùng `UPDATE` một hàng, lần lượt `COMMIT`. Kỳ vọng: phiên commit sau nhận lỗi xung đột ghi. Lặp lại với `BEGIN PESSIMISTIC`: lệnh `UPDATE` thứ hai **chờ**, không có lỗi lúc commit. [T5][T12][T18]

**Lab 4 — Write skew dưới "REPEATABLE READ".** Bảng `oncall(doctor, on_duty)` có hai hàng đều `on_duty = 1`. Hai phiên pessimistic, mỗi phiên `SELECT COUNT(*) … WHERE on_duty = 1` (thấy 2) rồi `UPDATE` hàng **của mình** về 0, rồi `COMMIT`. Kỳ vọng: cả hai thành công, không còn ai trực. [T18]

**Lab 5 — DDL bị chặn.** Phiên A: `BEGIN; SELECT * FROM t;` rồi để yên. Phiên B: `ALTER TABLE t ADD COLUMN c INT;` Kỳ vọng: B treo; `SELECT * FROM mysql.tidb_mdl_view` chỉ ra phiên A. [T15]

---

## 9. Hiểu lầm thường gặp

> [!question]- "TiDB là MySQL phân tán?"
> Giao thức và cú pháp tương thích MySQL; lưu trữ, khoá và mức cô lập thì không. Không có gap lock, `REPEATABLE READ` là snapshot isolation. [T12][T18]

> [!question]- "PD nằm trên đường đi của mọi truy vấn?"
> Chỉ việc cấp timestamp là trên đường nóng. Định tuyến Region được cache ở TiDB; dữ liệu không đi qua PD. [T5]

> [!question]- "Pessimistic nghĩa là không dùng Percolator nữa?"
> Vẫn prewrite và commit như cũ. Pessimistic chỉ thêm một lớp khoá sớm để xung đột lộ ra ở lệnh DML thay vì ở `COMMIT`. [T12]

> [!question]- "TiFlash bất đồng bộ nên đọc dữ liệu cũ?"
> Nhân bản bất đồng bộ, nhưng **đọc** thì chờ bắt kịp timestamp cần đọc. Cái bị ảnh hưởng là độ trễ truy vấn, không phải độ mới của kết quả. [T16]

> [!question]- "`SHARD_ROW_ID_BITS` dùng được cho mọi bảng?"
> Không dùng được khi khoá chính là `CLUSTERED`, vì khi đó khoá chính chính là RowID. [T13]

> [!question]- "Giao dịch mở lâu thì chỉ tốn một kết nối?"
> Nó còn giữ GC safe point và chặn DDL trên các bảng nó đã chạm. [T15][T17]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Giao dịch ghi k1 (primary, Region A) và k2 (Region B). TiDB server chết ngay sau khi commit k1 thành công, trước khi commit k2. Một người đọc k2 tại ts lớn hơn thấy gì?
> Gặp `CF_LOCK[k2]` trỏ về k1. Tra k1: lock đã mất và có `CF_WRITE[k1@commit_ts]`, vậy giao dịch đã commit. Người đọc cuốn tới k2 (ghi `CF_WRITE[k2@commit_ts]`, xoá lock) rồi đọc ra giá trị mới.

> [!question]- Câu 2. Vì sao `CF_DEFAULT` dùng `start_ts` còn `CF_WRITE` dùng `commit_ts`?
> Lúc prewrite chưa biết `commit_ts`, nên giá trị chỉ có thể gắn với `start_ts`. Tính nhìn thấy được quyết định bởi `commit_ts`, nên chỉ mục "phiên bản nào đã commit, tại lúc nào" phải sắp theo `commit_ts` và trỏ ngược về `start_ts`.

> [!question]- Câu 3. `AUTO_RANDOM(5)` trên `BIGINT` có dấu: còn bao nhiêu bit cho phần tăng dần, và rải ra bao nhiêu khoảng?
> 64 − 1 (dấu) − 5 (shard) = 58 bit tăng dần; 2^5 = 32 khoảng.

> [!question]- Câu 4. Cluster có TiDB server ở hai vùng cách nhau 40 ms khứ hồi, PD leader ở vùng 1. Giao dịch đi qua TiDB ở vùng 2, dữ liệu cũng ở vùng 2. Độ trễ tối thiểu do TSO?
> Ít nhất một khứ hồi 40 ms cho `start_ts`; nếu giao dịch cần thêm `commit_ts` từ PD thì thêm một khứ hồi nữa. Dữ liệu ở gần không giúp được phần này.

> [!question]- Câu 5. In-memory pessimistic lock có thể bị mất khi leader chết. Vì sao điều đó không dẫn tới ghi đè sai?
> Vì lúc commit, prewrite vẫn kiểm tra: nếu giao dịch khác đã chen vào và commit một phiên bản mới hơn, prewrite thất bại và giao dịch bị huỷ. Mất lock chỉ làm mất tác dụng xếp hàng, không làm mất kiểm tra xung đột.

> [!question]- Câu 6. Vì sao TiFlash là learner chứ không phải follower?
> Follower nằm trong quorum: nếu engine cột chậm hoặc chết, ghi OLTP sẽ bị ảnh hưởng. Learner nhận cùng log nhưng không bỏ phiếu, nên tải phân tích không kéo lùi đường ghi.

---

## 11. Checklist

- [ ] Biết PD leader ở đâu so với các TiDB server; đo được phần độ trễ do TSO.
- [ ] Mọi bảng ghi nặng: khoá chính không tăng đơn điệu (`AUTO_RANDOM` hoặc khoá nghiệp vụ phân tán); rà các index trên cột thời gian.
- [ ] Code luôn kiểm tra lỗi của `COMMIT` và có đường thử lại cả giao dịch.
- [ ] Không dựa vào gap lock hay `LOCK IN SHARE MODE`; các bất biến nhiều hàng có khoá tường minh.
- [ ] Biết cluster đang chạy pessimistic hay optimistic (`tidb_txn_mode`), async commit và 1PC có bật không.
- [ ] Có timeout cho giao dịch nhàn rỗi; biết dùng `mysql.tidb_mdl_view`.
- [ ] Bảng cần phân tích đã có replica TiFlash trên node riêng; theo dõi độ trễ của learner.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]] · [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]] · [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region]]
- Tiếp theo: DSQL-05 (bẫy chung và khung quyết định).

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Mã hoá hàng và index xuống key; khoá chính số nguyên làm RowID | T1 |
| Region `[StartKey, EndKey)`, 256 MiB; MVCC `Key_Version`; PD cân bằng Region | T2 |
| Tách ở 384 MiB, gộp dưới 54 MiB; Raft; hai instance RocksDB; Coprocessor; dựa trên thiết kế Spanner | T3 |
| TSO 46 + 18 bit, ví dụ, không lùi, `TIDB_PARSE_TSO` | T4 |
| Các bước giao dịch optimistic; TiDB đệm ghi trong bộ nhớ; bỏ tự thử lại từ v8.0.0 | T5 |
| Ba CF, mã hoá timestamp đảo bit, prewrite/commit, primary là điểm commit, xử lý lock còn sót | T6 |
| Giá trị ≤ 255 byte được nhúng vào lock lúc prewrite và chuyển sang bản ghi `CF_WRITE` lúc commit | T19 |
| TSO đặt trước dải, phục vụ từ bộ nhớ, gom lô, ngừng cấp khi leader hỏng, giới hạn | T7 |
| Lịch phát hành 8.5.8, 7.5.8, 8.4.0-DMR | T8 |
| Apache 2.0 | T9 |
| Async commit, 1PC, mặc định cho cluster mới từ v5.0, số liệu sysbench; MPP của TiFlash | T10 |
| `tidb_replica_read`, ReadIndex, chi phí, `closest-adaptive` | T11 |
| Pessimistic mặc định từ v3.0.8; current read; timeout 50 giây; deadlock; pipelined locking; in-memory lock; `max-txn-ttl` 1 giờ; không gap lock; `LOCK IN SHARE MODE`; `tidb_enable_shared_lock_promotion` | T12 |
| Nguyên nhân hotspot, `SHARD_ROW_ID_BITS`, Key Visualizer, đọc ở follower theo tải, khoá chính clustered | T13 |
| `AUTO_RANDOM`: bố cục bit, mặc định, ràng buộc, nguồn của bit shard, `PRE_SPLIT_REGIONS` | T14 |
| Metadata lock: phiên bản, cơ chế, `mysql.tidb_mdl_view` | T15 |
| TiFlash: learner bất đồng bộ, xác nhận tiến độ trước khi đọc, snapshot isolation, phải tạo replica, optimizer chọn theo chi phí, khuyến nghị tách node | T16 |
| GC safe point tính cả giao dịch đang chạy từ v6.1.0; `tidb_gc_max_wait_time` | T17 |
| `REPEATABLE READ` = snapshot isolation, write skew, khác MySQL; `READ COMMITTED` chỉ trong pessimistic | T18 |
| ◇ 8.5 và 7.5 là dòng LTS; PD thường triển khai 3 node; metric thời gian chờ TSO; stale read; cú pháp lab | Kiến thức nền, chưa đối chiếu trong đợt này |

### Danh mục nguồn

- **T1** — *TiDB Computing*: https://docs.pingcap.com/tidb/stable/tidb-computing/
- **T2** — *TiDB Storage*: https://docs.pingcap.com/tidb/stable/tidb-storage/
- **T3** — *TiKV Overview*: https://docs.pingcap.com/tidb/stable/tikv-overview/
- **T4** — *TimeStamp Oracle (TSO) in TiDB*: https://docs.pingcap.com/tidb/stable/tso/
- **T5** — *TiDB Optimistic Transaction Model*: https://docs.pingcap.com/tidb/stable/optimistic-transaction/
- **T6** — TiKV Deep Dive, *Percolator*: https://tikv.org/deep-dive/distributed-transaction/percolator/
- **T7** — TiKV Deep Dive, *Timestamp Oracle*: https://tikv.org/deep-dive/distributed-transaction/timestamp-oracle/
- **T8** — *TiDB Release Timeline*: https://docs.pingcap.com/tidb/stable/release-timeline/
- **T9** — README của `pingcap/tidb`: https://raw.githubusercontent.com/pingcap/tidb/master/README.md
- **T10** — *TiDB 5.0 Release Notes*: https://docs.pingcap.com/tidb/stable/release-5.0.0/
- **T11** — *Follower Read*: https://docs.pingcap.com/tidb/stable/follower-read/
- **T12** — *TiDB Pessimistic Transaction Mode*: https://docs.pingcap.com/tidb/stable/pessimistic-transaction/
- **T13** — *Troubleshoot Hotspot Issues*: https://docs.pingcap.com/tidb/stable/troubleshoot-hot-spot-issues/
- **T14** — *AUTO_RANDOM*: https://docs.pingcap.com/tidb/stable/auto-random/
- **T15** — *Metadata Lock*: https://docs.pingcap.com/tidb/stable/metadata-lock/
- **T16** — *TiFlash Overview*: https://docs.pingcap.com/tidb/stable/tiflash-overview/
- **T17** — *Garbage Collection Configuration*: https://docs.pingcap.com/tidb/stable/garbage-collection-configuration/
- **T18** — *TiDB Transaction Isolation Levels*: https://docs.pingcap.com/tidb/stable/transaction-isolation-levels/
- **T19** — Mã nguồn TiKV nhánh master, đọc ngày 2026-12-24: `components/txn_types/src/types.rs` (`SHORT_VALUE_MAX_LEN`, `is_short_value`), `src/storage/txn/actions/prewrite.rs`, `src/storage/txn/actions/commit.rs`: https://github.com/tikv/tikv/blob/master/components/txn_types/src/types.rs
- Bài báo gốc (trích theo tên, không mở trong đợt này): Peng & Dabek, *Large-scale Incremental Processing Using Distributed Transactions and Notifications*, OSDI 2010.

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Trang *System Variables* của TiDB quá dài, công cụ đọc không tới được phần cần, nên bài **không** nêu giá trị mặc định của `tidb_gc_life_time`, `tidb_gc_max_wait_time`, `tidb_enable_async_commit`, `tidb_enable_1pc` ngoài những gì release notes 5.0 nói. (3) Cơ chế chọn `commit_ts` của async commit (không xin PD mà tính từ timestamp lớn nhất các TiKV đã thấy) là kiến thức nền mà tôi không tìm được nguồn mở được trong đợt này, nên bài không khẳng định; vì vậy cũng không khẳng định async commit có giữ thứ tự toàn cục chặt như commit thường hay không. (4) Trang TSO của docs không mô tả cơ chế lưu mốc vào etcd hay độ dài cửa sổ đặt trước; bài chỉ dùng mô tả định tính của TiKV Deep Dive. (5) Trang TiKV Overview mô tả hai instance RocksDB; các bản mới có thể dùng engine log khác cho Raft log, tôi không kiểm chứng. (6) Phần "vì sao an toàn" ở cuối mục 4.4 và câu 5 phần tự kiểm tra là lập luận của người viết từ mô tả prewrite; tài liệu chỉ nói "commit có thể thất bại trong trường hợp hiếm". (7) Con số 2^18 timestamp mỗi mili-giây là suy ra từ định dạng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|DSQL-03 CockroachDB: hybrid logical clock, retry và multi-region]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL|DSQL-05 Những bẫy chung và khi nào không cần distributed SQL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|DSQL-03 CockroachDB: hybrid logical clock, retry và multi-region]] · [[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL|DSQL-05 Những bẫy chung và khi nào không cần distributed SQL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
