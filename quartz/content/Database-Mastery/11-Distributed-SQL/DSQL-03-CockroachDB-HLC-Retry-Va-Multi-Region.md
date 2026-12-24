---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, distributed-sql, cockroachdb, hlc, uncertainty-interval, serializable, read-committed, follower-read, multi-region, pebble, learning]
aliases: [CockroachDB internals, hybrid logical clock, uncertainty interval, read refresh, transaction retry 40001, survival goal, Pebble LSM]
---

# DSQL-03 — CockroachDB: hybrid logical clock, retry và multi-region

> **Bài này dành cho ai?** Bạn đã nắm khung chung ở [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]] và lời giải bằng TrueTime ở [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]]. Bài này trả lời: **không có đồng hồ nguyên tử thì làm thế nào**, cái giá chuyển từ đâu sang đâu, và vì sao ứng dụng trên CockroachDB phải biết thử lại giao dịch.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Distributed SQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. HLC gồm những gì, và *uncertainty interval* giải quyết vấn đề nào mà commit wait của Spanner giải quyết theo cách khác?
> 2. CockroachDB cam kết serializable nhưng **không** cam kết external consistency. Khe hở nằm ở đâu?
> 3. Lỗi `40001` sinh ra từ những cơ chế nào, và khi nào server tự thử lại được thay bạn?
> 4. `READ COMMITTED` ở đây khác `SERIALIZABLE` về snapshot, khoá và các bất thường thế nào?
> 5. Follower read đọc dữ liệu cũ **bao nhiêu**, và điều gì làm nó vẫn bị chặn?
> 6. `SURVIVE REGION FAILURE` thay đổi quorum ra sao, và bảng `GLOBAL` trả giá gì để đọc nhanh ở mọi vùng?

> [!summary] TL;DR (8 dòng)
> 1. Mỗi node có một **hybrid logical clock** (thành phần vật lý + bộ đếm logic). Không có khoảng tin cậy đo được như TrueTime; chỉ có một **giả định**: độ lệch giữa các node không quá `--max-offset` (mặc định 500 ms).
> 2. Người đọc tại `ts` coi mọi giá trị trong `(ts, ts + max-offset]` là **bất định**: gặp thì đẩy `ts` lên và đọc lại. Spanner bắt *mọi lần ghi chờ*; CockroachDB bắt *đôi khi lần đọc chờ*.
> 3. Bảo đảm: **serializable + không đọc dữ liệu cũ trên từng key**. Hai giao dịch chạm key **rời nhau** có thể nhận timestamp ngược thứ tự thời gian thật (causal reverse).
> 4. Mặc định `SERIALIZABLE`. Khi timestamp của giao dịch bị đẩy, hệ thống **refresh** các lần đọc; refresh thất bại thì trả `40001` và ứng dụng phải thử lại.
> 5. `READ COMMITTED` lấy snapshot **theo từng lệnh**, không refresh, hầu như không trả `40001`, đổi lại cho phép lost update và write skew; khoá của `SELECT FOR UPDATE` và kiểm tra foreign key được **nhân bản qua Raft**.
> 6. Follower read cần `AS OF SYSTEM TIME`; `follower_read_timestamp()` lùi ít nhất **4,2 giây**.
> 7. Multi-region: *survival goal* quyết định quorum (3 voter trong một vùng, hay 5 voter rải 2+2+1); *table locality* quyết định dữ liệu "có nhà" ở đâu.
> 8. Mỗi store là một LSM **Pebble** (viết bằng Go, L0–L6); sức khoẻ của LSM quyết định đuôi độ trễ.

---

## 0. Ẩn dụ: hai trọng tài không có đồng hồ chung

Hai trọng tài ở hai sân ghi giờ ghi bàn bằng đồng hồ đeo tay. Họ không có đồng hồ nguyên tử, chỉ thoả thuận: "đồng hồ hai ta không lệch nhau quá nửa giây; ai lệch hơn phải rời sân".

Khi cần trả lời "tính tới 10:00:00, tỷ số bao nhiêu?", trọng tài xem sổ. Bàn thắng ghi lúc 09:59:58 thì chắc chắn tính. Bàn ghi lúc 10:00:03 thì chắc chắn không. Nhưng bàn ghi lúc **10:00:00.2** theo đồng hồ của trọng tài kia? Có thể nó thật sự xảy ra *trước* 10:00:00 và đồng hồ bên kia chạy nhanh. Để an toàn, trọng tài **lùi câu hỏi**: "vậy tôi trả lời tỷ số tính tới 10:00:00.2".

| Trong ẩn dụ | Trong CockroachDB |
|---|---|
| Thoả thuận "không lệch quá nửa giây" | `--max-offset` |
| Ai lệch hơn phải rời sân | Node tự tắt khi lệch quá 80% max-offset so với đa số |
| Khoảng "không chắc" sau thời điểm hỏi | Uncertainty interval |
| Lùi câu hỏi tới sau bàn thắng đáng ngờ | Uncertainty restart: đẩy timestamp đọc |

---

## 1. CockroachDB hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản GA mới nhất: **v26.4** (2026-10-26, sẽ được nâng lên LTS). v26.3 là bản Innovation (2026-08-19). v26.2 và v25.4 đang ở giai đoạn LTS. [C7]
> - **Giấy phép**: từ 24.3.0 mọi binary theo *CockroachDB Software License*; bản Core đã bị khai tử cuối 2024. [C7] Các loại license key cho bản tự vận hành: *Enterprise* (trả phí), *Enterprise Free* (đủ tính năng, miễn phí cho doanh nghiệp doanh thu dưới 10 triệu USD/năm, **bắt buộc gửi telemetry**, gia hạn hằng năm), *Enterprise Trial* (30 ngày). [C8]
> - **Bẫy vận hành**: cluster không có key hợp lệ, hoặc dùng Free/Trial mà không gửi được telemetry quá thời gian ân hạn 7 ngày, sẽ bị **giới hạn còn 5 giao dịch SQL đồng thời**. Cluster một node chạy bằng `cockroach start-single-node` hoặc `cockroach demo` không cần key và không bị giới hạn. [C8]
> - Kiểu lease mặc định là *leader lease* (từ v25.2). [C2] Từ v26.3 bộ cân bằng theo tải mặc định là *multi-metric allocator*. [C2]
> - Tài liệu tôi đọc là nhánh `stable`; công cụ đọc trả về bản lưu cuối tháng 10/2026.

---

## 2. Thời gian: HLC và uncertainty interval

### 2.1 HLC

Timestamp của CockroachDB có hai thành phần: **vật lý** (đồng hồ hệ thống) và **logic** (bộ đếm để phân biệt các sự kiện trong cùng một tích tắc vật lý). Node gateway chọn timestamp cho giao dịch từ HLC của nó; mỗi node **đẩy đồng hồ của mình lên** theo timestamp nhận được trong các thông điệp. [C3] Nhờ vậy HLC có tính nhân quả kiểu Lamport giữa các node *có trao đổi với nhau*, đồng thời vẫn bám sát thời gian thật.

HLC **không** cho biết sai số. Thay vào đó cluster vận hành theo một giả định cấu hình được:

- `--max-offset` mặc định **500 ms**, đặt cho từng node lúc khởi động. [C9]
- Node tự tắt nếu đồng hồ của nó lệch so với ít nhất một nửa số node khác quá **80%** max-offset (400 ms với mặc định). [C9]
- Khuyến nghị 250 ms cho cluster mới dùng các tính năng multi-region. [C9]

### 2.2 Uncertainty interval

![[Database-Mastery/assets/dbm-dsql-03-uncertainty-va-read-refresh.svg]]

Giao dịch chọn timestamp tạm `ts` và coi `[ts, ts + max-offset]` là cửa sổ bất định. [C10] Khi đọc một key:

- Giá trị có timestamp `≤ ts`: thấy.
- Giá trị có timestamp `> ts + max-offset`: chắc chắn được ghi sau khi ta bắt đầu, bỏ qua.
- Giá trị nằm **trong cửa sổ**: không thể biết nó được commit trước hay sau thời điểm thật ta bắt đầu (đồng hồ của node ghi có thể chạy nhanh hơn). Giao dịch đẩy `ts` lên **ngay trên giá trị đó** và đọc lại: *uncertainty restart*. [C3][C10]

Cận trên của cửa sổ **giữ nguyên** qua các lần đẩy, nên cửa sổ co lại từ bên dưới và số lần đẩy có chặn. [C10] Bài viết của Cockroach Labs so sánh thẳng: Spanner luôn làm chậm *ghi* một khoảng ngắn; CockroachDB *đôi khi* làm chậm *đọc*, thường một lần thử lại, và với NTP độ trễ do đồng hồ bị chặn trên cỡ 250 ms. [C10]

Lỗi tương ứng khi không tự xử lý được là `ReadWithinUncertaintyIntervalError`. [C12]

### 2.3 Bảo đảm chính xác là gì

- Mức `SERIALIZABLE` và `READ COMMITTED` đều cho đọc **nhất quán toàn cục, không cũ**, và commit nguyên tử, bất kể độ lệch đồng hồ. [C9]
- Cockroach Labs tuyên bố **serializable, không linearizable**. [C10] Khe hở: hai giao dịch chạm các key **rời nhau**, cái sau bắt đầu sau khi cái trước đã xong, vẫn có thể nhận timestamp ngược thứ tự. Bài viết nói rõ hiện tượng này chỉ xảy ra khi hai giao dịch không có key chung. [C10] Nếu chúng có key chung thì giao dịch sau sẽ *nhìn thấy* giá trị của giao dịch trước (trực tiếp, hoặc qua uncertainty restart) và được xếp sau.
- Khi đồng hồ **vượt quá** max-offset mà node chưa kịp tự tắt, tài liệu thừa nhận có thể vi phạm linearizability trên từng key giữa các giao dịch có quan hệ nhân quả. [C9]

So với Spanner: ví dụ "thấy thông báo mà chưa thấy đơn hàng" ở DSQL-02 mục 3 là thứ commit wait loại bỏ và CockroachDB **không** loại bỏ theo mặc định.

---

## 3. Đường đi của một lệnh ghi tại leaseholder

Theo thứ tự [C3]:

1. **Latch manager.** Xin latch ngắn hạn trên các key của request để xếp thứ tự các request chồng lấn. Đọc chia sẻ latch với đọc; đọc và ghi trên cùng key thì không.
2. **Lock table.** Cấu trúc trong bộ nhớ, theo từng node. Mỗi khoá có hàng đợi; đại thể vào trước ra trước, với ngoại lệ (giao dịch đã giữ khoá được đi trước).
3. **Kiểm tra timestamp.** Nếu đã có giá trị commit mới hơn timestamp của giao dịch, hoặc key đã được *đọc* tại timestamp cao hơn (tra **timestamp cache**: mốc đọc cao nhất leaseholder ghi nhớ), lệnh ghi bị **đẩy** lên timestamp cao hơn.
4. **Ghi write intent** qua Raft: một giá trị MVCC tạm kèm con trỏ tới transaction record; nó đồng thời là **khoá độc quyền đã nhân bản**.
5. Trả lời coordinator. Với pipelining, coordinator không chờ Raft xong mới gửi lệnh kế tiếp.

Hai loại khoá cần phân biệt:

| | Intent (replicated lock) | Unreplicated lock |
|---|---|---|
| Nằm ở đâu | Trong storage engine, nhân bản qua Raft | Lock table trong RAM của leaseholder |
| Sinh ra bởi | Mọi lệnh ghi | `SELECT FOR UPDATE/SHARE` ở mức `SERIALIZABLE` (mặc định) |
| Qua lease transfer | Còn | **Best-effort, có thể mất** [C3] |

Ở `SERIALIZABLE`, khoá của `SELECT FOR UPDATE` chỉ thành khoá bền nếu bật `enable_durable_locking_for_serializable`. [C3] Mất khoá không làm sai dữ liệu (tính serializable do timestamp cache và refresh bảo đảm) nhưng làm mất tác dụng **xếp hàng** của `FOR UPDATE`, tức giao dịch dễ gặp `40001` hơn.

Từ các bản gần đây còn có **buffered writes**: với giao dịch `SERIALIZABLE` tường minh, lệnh ghi được giữ ở gateway tới lúc commit, đọc lại các key đó được phục vụ tại chỗ, và chỉ lần ghi cuối cùng của mỗi key được gửi đi; mặc định bật cho loại giao dịch này. [C3]

**Tranh chấp.** Gặp intent của giao dịch khác: nếu một bên có độ ưu tiên tường minh `HIGH`/`LOW` thì bên thấp bị huỷ (ghi-ghi) hoặc bị đẩy timestamp (ghi-đọc); nếu giao dịch kia đã hết hạn (không heartbeat) thì huỷ nó; còn lại thì vào `TxnWaitQueue`, cấu trúc chạy trên leader của range chứa transaction record, ghi nhận ai đang chờ ai. Deadlock được phá bằng cách huỷ ngẫu nhiên một giao dịch trong vòng. [C3]

---

## 4. Serializable, read refresh và lỗi 40001

### 4.1 Vì sao timestamp bị đẩy

Giao dịch `SERIALIZABLE` phải có **một** timestamp mà tại đó mọi lần đọc và mọi lần ghi của nó cùng đúng. Đọc xảy ra tại `ts` ban đầu. Ghi có thể bị đẩy lên `ts' > ts` vì ba lý do ở mục 3 bước 3. Lúc đó câu hỏi là: các lần đọc ở `ts` còn đúng ở `ts'` không?

### 4.2 Read refresh

Giao dịch gửi `RefreshRequest` cho các khoảng key đã đọc: **có ai ghi vào đó trong `(ts, ts']` không?** Nếu không, nó dời timestamp đọc lên `ts'` và đi tiếp như chưa có gì. Nếu có, nó phải thử lại. Chỉ `SERIALIZABLE` làm refresh. [C3]

### 4.3 Bản đồ lỗi thử lại

Mọi lỗi thử lại mang SQLSTATE **`40001`** và chuỗi "restart transaction". [C12]

| Lỗi | Cơ chế sinh ra | Xử lý |
|---|---|---|
| `RETRY_WRITE_TOO_OLD` | Ghi vào hàng mà giao dịch có timestamp lớn hơn đã ghi và commit | Thử lại; dùng `SELECT FOR UPDATE` để xếp hàng sớm |
| `RETRY_SERIALIZABLE` | Timestamp bị đẩy và refresh thất bại | Thử lại; rút ngắn giao dịch; đọc lịch sử bằng `AS OF SYSTEM TIME` |
| `ReadWithinUncertaintyIntervalError` | Mục 2.2 | Thử lại; cân nhắc giảm `--max-offset` nếu tin đồng hồ |
| `RETRY_ASYNC_WRITE_FAILURE` | Một lệnh ghi pipelined không nhân bản được (lease chuyển, phân vùng mạng) | Thử lại và xem sức khoẻ cluster |
| `RETRY_COMMIT_DEADLINE_EXCEEDED` | Giao dịch dài bị đẩy quá hạn chót của nó | Rút ngắn giao dịch; thử lại nguyên xi có thể lại hỏng |
| `ABORT_REASON_ABORTED_RECORD_FOUND` và họ `ABORT_REASON_*` | Bị giao dịch ưu tiên cao đẩy, coordinator bị coi là chết khi quá tải, hoặc deadlock | Với ưu tiên mặc định, coi là dấu hiệu quá tải |
| `ABORT_REASON_NEW_LEASE_PREVENTS_TXN` | Lease đổi chỗ làm mất timestamp cache | Thử lại |

[C12]

### 4.4 Khi nào server tự thử lại thay bạn

CockroachDB tự thử lại khi có thể. Nó **không thể** khi: (a) giao dịch nhiều lệnh đã trao đổi với client quá một lượt (server không biết client đã làm gì với kết quả trước đó), trừ khi cả giao dịch được gửi trong một batch; (b) kết quả đã vượt bộ đệm `sql.defaults.results_buffer.size` và một phần đã được gửi đi. [C12]

Hệ quả cho code Java/Spring: mọi phương thức `@Transactional` chạy ở `SERIALIZABLE` cần một **vòng thử lại bọc ngoài** bắt `40001`, và phần thân phải chạy lại được (không có hiệu ứng phụ ngoài database trước khi commit).

So với PostgreSQL: `SERIALIZABLE` của PostgreSQL (SSI) cũng trả `40001` và cũng đòi thử lại ◇. Khác biệt là PostgreSQL mặc định `READ COMMITTED` nên đa số ứng dụng chưa từng viết vòng thử lại; chuyển sang CockroachDB với mặc định `SERIALIZABLE` làm lộ ra điều đó.

---

## 5. READ COMMITTED

Được bật qua cluster setting `sql.txn.read_committed_isolation.enabled` (mặc định `true`); chọn theo giao dịch, session, role hoặc database. [C13]

| | `SERIALIZABLE` | `READ COMMITTED` |
|---|---|---|
| Snapshot | Một, cho cả giao dịch | **Mới cho mỗi lệnh** |
| Refresh | Có | Không |
| `40001` | Thường gặp khi tranh chấp | Không có `RETRY_SERIALIZABLE`; chỉ còn deadlock và vài trường hợp hiếm khi lệnh đã stream một phần kết quả |
| Thử lại | Client | Server thử lại **từng lệnh** |
| Khoá của `FOR UPDATE`, kiểm tra FK | Không nhân bản (mặc định) | **Nhân bản qua Raft** |
| Bất thường cho phép | Không | Non-repeatable read, phantom, lost update, write skew |

[C13][C3]

Ba chi tiết dễ bỏ sót [C13]:

1. **Khoá nhân bản có giá.** Mỗi `SELECT FOR UPDATE` và mỗi kiểm tra foreign key ở `READ COMMITTED` là một vòng Raft. Locking read còn thường thêm một lookup join cho mỗi bảng bị khoá.
2. **Lost update là thật.** Ghi-ghi không huỷ nhau: giao dịch sau **chờ** giao dịch trước rồi ghi đè. Mẫu "đọc số dư ở lệnh 1, ghi số dư mới ở lệnh 2" mất cập nhật nếu không dùng `FOR UPDATE` hoặc viết thành một lệnh `UPDATE … SET x = x + 1`.
3. **Trộn hai mức** trong cùng workload: phải bật khoá kiểm tra foreign key cho các giao dịch `SERIALIZABLE` để tránh race.

Ví dụ write skew của tài liệu: hai bác sĩ cùng xin nghỉ trực, mỗi giao dịch kiểm tra "còn ít nhất một người trực" rồi cập nhật hàng của mình; cả hai commit và không còn ai trực. [C13]

---

## 6. Follower read và closed timestamp

Leaseholder liên tục nâng một mốc **closed timestamp**, thường chậm hơn hiện tại vài giây, và hứa không nhận lệnh ghi nào tại hoặc dưới mốc đó. Follower đã apply log tới vị trí tương ứng thì phục vụ được đọc tại timestamp `≤` mốc ấy. [C3]

| Kiểu | Cú pháp | Giới hạn |
|---|---|---|
| Exact staleness | `AS OF SYSTEM TIME follower_read_timestamp()` (lùi ít nhất **4,2 giây**) hoặc một timestamp cụ thể | Dùng được cho giao dịch chỉ-đọc nhiều lệnh; nếu timestamp chưa đủ cũ thì rơi về leaseholder |
| Bounded staleness | `AS OF SYSTEM TIME with_max_staleness('10s')` hoặc `with_min_timestamp(…)` | Chỉ một lệnh, giao dịch ngầm định, đọc **một hàng**, không cần index join |

[C14]

Follower read chỉ áp dụng cho đọc và không dùng trong giao dịch đọc-ghi. [C14] Bẫy: giao dịch ghi chạy lâu để lại intent có timestamp gần lúc nó bắt đầu; follower read gặp intent đó phải vào hàng chờ. Tài liệu gợi ý chạy lệnh đọc trong giao dịch `PRIORITY HIGH`. [C14]

So với Spanner: cùng ý tưởng "mốc an toàn" (`t_safe`), khác tên và khác chu kỳ.

---

## 7. Multi-region

![[Database-Mastery/assets/dbm-dsql-03-survival-goal-va-locality.svg]]

Mỗi node khai `region` và `zone` lúc khởi động. Database khai một *primary region* và các region khác. [C15]

**Survival goal** [C11][C15]:

- `ZONE` (mặc định): 3 replica; mọi voter nằm trong vùng nhà. Mất một zone vẫn chạy; mất nhiều zone cùng vùng thì có thể mất khả dụng.
- `REGION`: hệ số nhân bản tăng từ 3 lên **5**, rải **2+2+1** trên ba vùng; cần ít nhất 3 vùng. Ghi phải phối hợp qua 2 trong 3 vùng nên độ trễ tăng **ít nhất một khứ hồi tới vùng gần nhất**; đọc không đổi.

**Table locality** [C16]:

- `REGIONAL BY TABLE` (mặc định): cả bảng có nhà ở một vùng.
- `REGIONAL BY ROW`: mỗi hàng có nhà riêng, ghi trong cột ẩn `crdb_region` (mặc định là vùng của gateway đã chèn hàng); bảng và mọi index được partition theo cột đó. *Locality-optimized search* tra vùng của gateway trước, chỉ sang vùng khác khi không thấy.
- `GLOBAL`: đọc độ trễ thấp ở mọi vùng; ghi chậm ở mọi vùng. Cơ chế là *non-blocking transaction*: ghi tại một timestamp **trong tương lai**, giao dịch ghi chờ tới khi HLC vượt qua timestamp đó mới hoàn tất, nhờ vậy mọi replica đều có thể phục vụ đọc nhất quán ở hiện tại. [C3][C16] Độ trễ ghi phụ thuộc `--max-offset`, đó là lý do có khuyến nghị 250 ms. [C9][C16]

Chú ý sự đối xứng thú vị: bảng `GLOBAL` chính là CockroachDB **tự nguyện dùng commit wait kiểu Spanner** cho một lớp bảng ít ghi, để đổi lấy đọc không cần tới leaseholder.

Ngoài ra: *secondary region* (ưu tiên lease thứ hai khi failover), *super region* (giữ mọi replica trong một nhóm vùng để đáp ứng quy định nơi lưu dữ liệu), `PLACEMENT RESTRICTED` (không tạo non-voter ngoài vùng nhà; không tương thích với `REGION` survival). [C15]

---

## 8. Pebble: LSM dưới mỗi store

- Pebble là KV store nhúng viết bằng Go, lấy cảm hứng từ RocksDB, do Cockroach Labs phát triển; cung cấp write batch nguyên tử và snapshot. [C4]
- Cây LSM có các tầng **L0 tới L6**. Chỉ L0 được phép có SST chồng khoảng key; mỗi tầng nên chứa khoảng **1/10** dữ liệu của tầng ngay dưới nó. SST bất biến; compaction viết SST mới rồi xoá cái cũ. [C4]
- Mỗi memtable đi cặp 1:1 với một WAL. [C4]
- Độ song song compaction mặc định là 3. [C4]
- **LSM đảo ngược** (tầng trên nhiều dữ liệu hơn tầng dưới) làm đọc chậm và dồn nợ compaction. [C4]
- *Value separation*: đưa giá trị lớn ra blob file ngoài LSM; tài liệu nêu giảm khoảng 50% write amplification, đổi lại tăng khoảng 20% dung lượng. [C4]
- Mỗi store có hai instance engine (một cho dữ liệu tạm của SQL phân tán, một cho phần còn lại); block cache dùng chung giữa các store của một node. [C4]
- **MVCC GC** xoá phiên bản cũ hơn `gc.ttlseconds` (bảng biến ghi mặc định 14400 giây = 4 giờ). [C4][C5] *Protected timestamp* ngăn GC xoá dữ liệu mà backup hoặc changefeed còn cần. [C4] `AS OF SYSTEM TIME` lùi được tối đa tới giới hạn GC. [C4]

So với PostgreSQL: không có heap, không có VACUUM theo nghĩa quen thuộc; "bloat" ở đây là phiên bản MVCC cũ và tombstone chưa được compaction đẩy xuống đáy, và nó biểu hiện thành **read amplification** (mỗi lần quét phải lướt qua nhiều phiên bản chết).

---

## 9. Những vấn đề hóc búa

### 9.1 Chọn `--max-offset`: không có giá trị nào miễn phí

- **Hiện tượng.** Giảm max-offset thì node thỉnh thoảng tự tắt; để nguyên 500 ms thì bảng `GLOBAL` ghi chậm và uncertainty restart nhiều.
- **Nguyên nhân.** Max-offset tham gia ba chỗ cùng lúc: độ rộng cửa sổ bất định (mục 2.2), ngưỡng tự tắt 80% (mục 2.1), và thời gian chờ của non-blocking transaction (mục 7).
- **Giới hạn.** Đây là **giả định**, không phải phép đo. Đặt nhỏ hơn độ lệch thật của hạ tầng là đánh đổi tính đúng lấy độ trễ. [C9]
- **Đo.** Theo dõi độ lệch đồng hồ giữa các node và số lỗi `ReadWithinUncertaintyIntervalError`.
- **Xử lý.** Một nguồn giờ thống nhất cho mọi node, không trộn nguồn smear giây nhuận khác kiểu, không chạy hai dịch vụ đồng bộ giờ trên cùng máy [C9]; chỉ hạ max-offset khi đã có số liệu về độ lệch thật.

### 9.2 `40001` ở nơi không ai bắt

- **Hiện tượng.** Ứng dụng chuyển từ PostgreSQL chạy tốt khi test, lên tải thật thì lỗi rải rác với thông điệp "restart transaction".
- **Nguyên nhân.** Mục 4: refresh thất bại, ghi bị đẩy, deadlock.
- **Hệ thống làm gì.** Tự thử lại nếu chưa gửi gì cho client; buffered writes và refresh giảm tần suất. [C3][C12]
- **Giới hạn.** Giao dịch tương tác nhiều lượt thì chỉ client mới thử lại được.
- **Phát hiện.** Phân loại theo tên lỗi trong bảng 4.3; mỗi tên chỉ ra một nguyên nhân khác nhau. Dùng biến session `inject_retry_errors_enabled` để **ép** lỗi trong môi trường thử và kiểm tra vòng thử lại. [C12]
- **Xử lý.** Vòng thử lại có backoff ở biên giao dịch; giao dịch ngắn, ít lượt; `SELECT FOR UPDATE` sớm cho mẫu đọc-rồi-ghi; hoặc chuyển những đường không cần serializable sang `READ COMMITTED`.

### 9.3 Chuyển sang READ COMMITTED để "hết lỗi" rồi mất cập nhật

- **Hiện tượng.** Hết `40001`, vài tuần sau phát hiện số liệu lệch.
- **Nguyên nhân.** Snapshot theo lệnh và ghi-ghi chờ thay vì huỷ (mục 5). Code viết theo kiểu "đọc, tính ở ứng dụng, ghi" vốn được `SERIALIZABLE` che chở.
- **Xử lý.** Rà mọi mẫu read-modify-write: thêm `FOR UPDATE`, hoặc dồn vào một lệnh, hoặc dùng ràng buộc/cột phiên bản. Bất biến liên quan nhiều hàng (kiểu "ít nhất một người trực") cần khoá tường minh trên một hàng đại diện, hoặc giữ ở `SERIALIZABLE`.

### 9.4 Thứ tự ngược giữa các giao dịch không chung key

- **Hiện tượng.** Hệ thống hạ nguồn đọc theo timestamp (ví dụ lấy thay đổi "từ mốc T trở đi") bỏ sót một bản ghi vừa commit.
- **Nguyên nhân.** Mục 2.3: không có commit wait nên timestamp commit có thể nhỏ hơn timestamp của một giao dịch đã hoàn tất trước đó ở node khác, miễn hai bên không chạm key chung.
- **Xử lý.** Không suy thứ tự thời gian thật từ timestamp MVCC giữa các hàng độc lập. Nếu cần thứ tự nhân quả, cho hai giao dịch **chạm một key chung** (ví dụ cùng cập nhật một hàng "phiên bản" của aggregate), khi đó hệ thống buộc phải xếp chúng đúng thứ tự.

### 9.5 Intent của giao dịch dài làm tắc cả đọc lẫn follower read

- **Hiện tượng.** Một job cập nhật hàng triệu hàng trong một giao dịch; trong lúc nó chạy, truy vấn đọc bị chậm, follower read mất tác dụng, và job kết thúc bằng `RETRY_COMMIT_DEADLINE_EXCEEDED`.
- **Nguyên nhân.** Intent là khoá: người đọc gặp intent phải xác định trạng thái giao dịch. Giao dịch càng dài càng dễ bị đẩy timestamp, mà càng đọc nhiều thì refresh càng dễ thất bại. [C3][C12][C14]
- **Xử lý.** Chia lô theo khoảng khoá chính, mỗi lô một giao dịch ngắn; lệnh đọc phân tích chạy `AS OF SYSTEM TIME`.

### 9.6 `REGION` survival và hoá đơn độ trễ

- **Hiện tượng.** Bật `SURVIVE REGION FAILURE`, p50 ghi tăng từ vài mili-giây lên hàng chục mili-giây.
- **Nguyên nhân.** Quorum 3/5 với phân bố 2+2+1 không bao giờ nằm gọn trong một vùng. [C11]
- **Giới hạn.** Đây là sàn quorum của DSQL-01, không tối ưu được.
- **Xử lý.** Chọn ba vùng gần nhau; chỉ bật cho database thật sự cần; dữ liệu tham chiếu ít ghi cân nhắc `GLOBAL`; dữ liệu theo người dùng cân nhắc `REGIONAL BY ROW` để leaseholder ở gần người dùng.

### 9.7 LSM đảo ngược

- **Hiện tượng.** Sau một đợt nạp dữ liệu hoặc xoá hàng loạt, độ trễ đọc tăng trên vài node dù CPU không cao.
- **Nguyên nhân.** L0 tích nhiều SST chồng nhau, mỗi lần đọc phải dò nhiều file; compaction không theo kịp. [C4]
- **Xử lý.** Giới hạn tốc độ nạp; xoá theo lô nhỏ hoặc dùng TTL/drop partition; theo dõi số file L0 và nợ compaction trên từng store.

---

## 10. Lab tự chạy

> [!warning] Chưa chạy
> Tôi đã thử tải binary CockroachDB trong sandbox nhưng máy chủ phát hành (`binaries.cockroachdb.com`) bị chặn ở tầng mạng, nên **không lab nào dưới đây được chạy**. Lệnh lấy từ kiến thức nền và các trang đã dẫn (◇ cho cú pháp); kết quả là **kỳ vọng theo tài liệu**.

```bash
cockroach demo --nodes 3 --no-example-database   # cluster 3 node trong một tiến trình, không cần license key [C8]
```

**Lab 1 — Ép `40001` và xem vòng thử lại.**
```sql
SET inject_retry_errors_enabled = true;   -- [C12]
BEGIN; SELECT 1; COMMIT;                  -- kỳ vọng: ERROR … restart transaction (SQLSTATE 40001)
```

**Lab 2 — `RETRY_SERIALIZABLE` thật.** Hai session trên bảng `acct(id INT PRIMARY KEY, bal INT)` có hai hàng:
```sql
-- S1                                   -- S2
BEGIN;                                  BEGIN;
SELECT bal FROM acct WHERE id = 1;      SELECT bal FROM acct WHERE id = 2;
UPDATE acct SET bal = bal+1 WHERE id=2; UPDATE acct SET bal = bal+1 WHERE id=1;
COMMIT;                                 COMMIT;   -- kỳ vọng: một bên nhận 40001
```
Lặp lại với `BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED` ở cả hai. Kỳ vọng: cả hai commit (đây chính là write skew được phép). [C13]

**Lab 3 — Follower read.**
```sql
SELECT now() - follower_read_timestamp();                          -- kỳ vọng ≥ 4,2 giây [C14]
EXPLAIN ANALYZE SELECT * FROM acct AS OF SYSTEM TIME follower_read_timestamp() WHERE id = 1;
```

**Lab 4 — Multi-region giả lập.** `cockroach demo --global --nodes 9` rồi `ALTER DATABASE … SURVIVE REGION FAILURE`, so `SHOW ZONE CONFIGURATION` trước và sau. Kỳ vọng: `num_replicas` từ 3 lên 5. [C11]

---

## 11. Hiểu lầm thường gặp

> [!question]- "CockroachDB giống Spanner nhưng dùng NTP?"
> Cùng họ kiến trúc, khác bảo đảm: Spanner cho external consistency nhờ commit wait; CockroachDB cho serializable và chuyển chi phí sang uncertainty restart ở phía đọc. [C10]

> [!question]- "Đồng hồ lệch thì dữ liệu hỏng?"
> Lệch **trong** max-offset: không ảnh hưởng tính đúng. Lệch **vượt** max-offset: node tự tắt; trong khe hẹp trước đó có thể vi phạm thứ tự trên từng key. Commit vẫn nguyên tử. [C9]

> [!question]- "`SELECT FOR UPDATE` ở SERIALIZABLE giữ khoá chắc như PostgreSQL?"
> Mặc định là khoá không nhân bản, có thể mất khi lease chuyển. Nó là công cụ **giảm thử lại**, không phải nền của tính đúng. [C3]

> [!question]- "READ COMMITTED ở đây y hệt PostgreSQL?"
> Tài liệu nói hành vi khoá đọc không chặn phantom insert, giống PostgreSQL [C13]; nhưng chi phí khác hẳn: khoá và kiểm tra FK là các vòng Raft.

> [!question]- "Follower read là đọc eventual consistency?"
> Không. Nó đọc một **snapshot nhất quán** ở quá khứ gần, tại đúng một timestamp. Cũ nhưng không lẫn lộn. [C14]

> [!question]- "Bản miễn phí thì cứ cài là chạy?"
> Cluster nhiều node cần license key; Free/Trial cần telemetry; thiếu thì bị bóp còn 5 giao dịch đồng thời sau thời gian ân hạn. [C8]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Giao dịch đọc key k tại ts = 1000 (ms), max-offset 500. Có ba phiên bản k@900, k@1200, k@1600. Nó đọc ra phiên bản nào?
> k@1200 nằm trong (1000, 1500] nên bất định: đẩy ts lên ngay trên 1200 và đọc lại, kết quả là k@1200. k@1600 vượt cận trên cố định 1500 nên bị bỏ qua.

> [!question]- Câu 2. Vì sao READ COMMITTED không cần read refresh?
> Refresh nhằm chứng minh các lần đọc cũ còn đúng ở timestamp mới của **cả giao dịch**. READ COMMITTED không hứa điều đó: mỗi lệnh có snapshot riêng, nên khi bị đẩy chỉ cần chạy lại lệnh hiện tại.

> [!question]- Câu 3. Một giao dịch gồm `SELECT` trả 50 MB kết quả rồi `UPDATE`. Nó gặp `RETRY_SERIALIZABLE`. Server có tự thử lại không?
> Không: kết quả đã vượt bộ đệm và được gửi cho client, server không thu hồi được. Client phải thử lại.

> [!question]- Câu 4. Database 3 vùng, `SURVIVE REGION FAILURE`, khứ hồi primary↔vùng B là 25 ms, primary↔vùng C là 70 ms. Phân bố voter 2 (primary) + 2 (B) + 1 (C). Sàn ghi?
> Cần 3/5: hai phiếu ở primary và một phiếu nhanh nhất từ B. Khoảng 25 ms cộng fsync.

> [!question]- Câu 5. Vì sao bảng GLOBAL đọc được ở mọi replica mà không cần `AS OF SYSTEM TIME`?
> Vì lệnh ghi đã được gán timestamp tương lai và chỉ hoàn tất sau khi thời gian vượt qua nó; closed timestamp của range do đó đi **trước** hiện tại, nên mọi replica đều biết chắc trạng thái tại "bây giờ".

> [!question]- Câu 6. Hai giao dịch T1 (ghi bảng A) và T2 (ghi bảng B), T2 bắt đầu sau khi T1 trả lời. Có thể `commit_ts(T2) < commit_ts(T1)` không?
> Có, nếu chúng qua hai gateway có đồng hồ lệch nhau và không chạm key chung. Không có giao dịch nào quan sát được mâu thuẫn *trên một key*, nhưng một người đọc cả hai bảng ở timestamp nằm giữa sẽ thấy T2 mà không thấy T1.

---

## 13. Checklist

- [ ] Mọi biên giao dịch `SERIALIZABLE` có vòng thử lại bắt `40001`, đã kiểm bằng `inject_retry_errors_enabled`.
- [ ] Đã quyết định có chủ đích mức cô lập cho từng nhóm đường ghi; các mẫu read-modify-write ở `READ COMMITTED` có `FOR UPDATE`.
- [ ] Độ lệch đồng hồ được giám sát; `--max-offset` khớp với hạ tầng giờ thực tế.
- [ ] Giao dịch ghi lớn được chia lô; truy vấn phân tích chạy `AS OF SYSTEM TIME`.
- [ ] Survival goal và locality của từng bảng được ghi thành tài liệu, kèm sàn độ trễ ghi dự kiến.
- [ ] License key và đường gửi telemetry (nếu dùng Free) được theo dõi như một phụ thuộc vận hành.
- [ ] Theo dõi số file L0 và nợ compaction trên từng store.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]] · [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]]
- Tiếp theo: DSQL-04 (TiDB) và DSQL-05 (bẫy chung, khung quyết định).

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Leader lease mặc định (từ v25.2), store liveness; multi-metric allocator từ v26.3 | C2 |
| HLC và cách node cập nhật đồng hồ; latch manager, lock table, TxnWaitQueue; intent và unreplicated lock; `enable_durable_locking_for_serializable`; timestamp cache; read refresh; buffered writes; closed timestamp; non-blocking transaction; xử lý tranh chấp và deadlock | C3 |
| Pebble: Go, L0–L6, tỷ lệ 1/10, memtable–WAL 1:1, compaction concurrency 3, LSM đảo ngược, value separation, hai instance engine, GC và protected timestamp | C4 |
| `gc.ttlseconds` 14400 trong bảng biến | C5 |
| Phiên bản v26.4/v26.3/v26.2/v25.4; chuyển giấy phép từ 24.3.0 | C7 |
| Các loại license, ngưỡng 10 triệu USD, telemetry, giới hạn 5 giao dịch đồng thời, ngoại lệ single-node | C8 |
| `--max-offset` 500 ms, tự tắt ở 80%, khuyến nghị 250 ms, nguồn giờ, bảo đảm khi lệch đồng hồ | C9 |
| Cửa sổ bất định, cận trên cố định, so sánh chi phí với Spanner, serializable không linearizable, causal reverse chỉ khi key rời nhau | C10 |
| `REGION` survival: 3 → 5 replica, 2+2+1, tối thiểu 3 vùng, cộng một khứ hồi | C11 |
| Danh mục lỗi `40001`, điều kiện tự thử lại, `inject_retry_errors_enabled` | C12 |
| READ COMMITTED: setting mặc định bật, snapshot theo lệnh, bất thường, khoá nhân bản, ví dụ bác sĩ, giới hạn | C13 |
| Follower read: 4,2 giây, exact và bounded staleness, giới hạn, bẫy giao dịch ghi dài | C14 |
| Region, primary region, secondary region, super region, `PLACEMENT RESTRICTED`, voter ở vùng nhà với `ZONE` survival | C15 |
| Ba locality, `crdb_region`, locality-optimized search, `GLOBAL` và timestamp tương lai | C16 |
| ◇ SSI của PostgreSQL cũng trả `40001` | Kiến thức nền, không đối chiếu lại |
| ◇ Cú pháp lệnh trong lab; cờ `--global` của `cockroach demo` | Kiến thức nền, chưa chạy |

### Danh mục nguồn

- **C2** — *Replication Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/replication-layer
- **C3** — *Transaction Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/transaction-layer
- **C4** — *Storage Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/storage-layer
- **C5** — *Replication Controls*: https://docs.cockroachlabs.com/docs/stable/configure-replication-zones
- **C7** — *Releases*: https://docs.cockroachlabs.com/docs/releases.md
- **C8** — *Licensing FAQs*: https://docs.cockroachlabs.com/docs/stable/licensing-faqs
- **C9** — *Production Checklist*: https://docs.cockroachlabs.com/docs/stable/recommended-production-settings
- **C10** — Cockroach Labs blog, *Living without atomic clocks*: https://www.cockroachlabs.com/blog/living-without-atomic-clocks/
- **C11** — *Multi-Region Survival Goals*: https://docs.cockroachlabs.com/docs/stable/multiregion-survival-goals
- **C12** — *Transaction Retry Error Reference*: https://docs.cockroachlabs.com/docs/stable/transaction-retry-error-reference
- **C13** — *Read Committed Transactions*: https://docs.cockroachlabs.com/docs/stable/read-committed
- **C14** — *Follower Reads*: https://docs.cockroachlabs.com/docs/stable/follower-reads
- **C15** — *Multi-Region Capabilities Overview*: https://docs.cockroachlabs.com/docs/stable/multiregion-overview
- **C16** — *Table Localities*: https://docs.cockroachlabs.com/docs/stable/table-localities

> Lưu ý trung thực: (1) Không lab nào được chạy; lý do ở mục 10. (2) Hình multi-region vẽ vùng primary giữ 2 trong 5 voter và leaseholder; trang survival goal chỉ nói "2+2+1" mà không nói vùng nào giữ phần nào, nên chi tiết đó là giả định hợp lý của người viết. Tương tự, việc non-voter mặc định được đặt ở các vùng không phải nhà là suy ra từ mô tả `PLACEMENT RESTRICTED`. (3) Bài viết *Living without atomic clocks* là bài cũ của Cockroach Labs; nó mô tả cửa sổ bất định ở dạng gốc. Các tối ưu về sau (thu hẹp cửa sổ theo timestamp quan sát được trên từng node) không nằm trong trang tôi đọc nên không nêu. (4) Trang READ COMMITTED tôi đọc không ghi phiên bản bắt đầu GA; bài không nêu. (5) Mục 9.4 (hạ nguồn bỏ sót theo timestamp) là hệ quả tôi suy ra từ việc không có commit wait; tài liệu không mô tả kịch bản đó. (6) Con số "vài giây" của closed timestamp và cách tính 4,2 giây không được trang follower reads giải thích; bài chỉ dùng con số được nêu. (7) `gc.ttlseconds`: xem ghi chú mâu thuẫn 14400/90000 ở DSQL-01.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|DSQL-02 Spanner: TrueTime, commit wait và external consistency]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|DSQL-04 TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|DSQL-02 Spanner: TrueTime, commit wait và external consistency]] · [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|DSQL-04 TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
