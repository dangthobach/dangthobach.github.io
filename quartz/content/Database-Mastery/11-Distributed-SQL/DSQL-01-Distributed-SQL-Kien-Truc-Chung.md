---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, distributed-sql, newsql, raft, range, mvcc, two-phase-commit, parallel-commit, leaseholder, quorum, learning]
aliases: [Distributed SQL kiến trúc, NewSQL internals, SQL trên key-value, Raft per range, Multi-Raft]
---

# DSQL-01 — Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft

> **Bài này dành cho ai?** Bạn vững PostgreSQL (heap, B-tree, WAL, MVCC bằng xmin/xmax, streaming replication) và muốn hiểu một database "SQL mà scale ngang, vẫn ACID" thật ra được lắp từ những mảnh nào, mảnh nào quyết định độ trễ, mảnh nào quyết định tính đúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Distributed SQL (xem vị trí của họ này ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài nền; các bài DSQL-02 (Spanner), DSQL-03 (CockroachDB), DSQL-04 (TiDB), DSQL-05 (bẫy chung và khung quyết định) đào từng hệ.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một hàng và một entry của secondary index trông thế nào khi đã thành key-value, và vì sao key phải *giữ thứ tự*?
> 2. Vì sao chia dữ liệu theo **khoảng khoá** (range) chứ không băm, và cái giá của lựa chọn đó là gì?
> 3. "Mỗi range một nhóm Raft" khác gì so với một primary PostgreSQL kèm hai standby đồng bộ?
> 4. Leader đọc dữ liệu **không qua Raft** mà vẫn không trả dữ liệu cũ: dựa vào đâu, và giả định nào có thể gãy?
> 5. Vì sao `INSERT` một hàng vào bảng có một secondary index đã là giao dịch phân tán?
> 6. Độ trễ ghi thấp nhất có thể đạt là bao nhiêu, và parallel commit rút được gì, không rút được gì?

> [!summary] TL;DR (8 dòng)
> 1. Distributed SQL = **tầng SQL không trạng thái** đặt trên **một bản đồ key → value có thứ tự, phân tán, có giao dịch**.
> 2. Bảng và index được mã hoá thành key sao cho **thứ tự byte = thứ tự SQL**; quét index thành quét một khoảng key liên tiếp.
> 3. Keyspace được cắt thành **range/Region/split** liên tiếp (vài chục tới vài trăm MiB), tự tách và gộp.
> 4. **Mỗi range là một nhóm đồng thuận riêng** (Raft hoặc Paxos), thường 3 bản sao. Ghi bền khi **đa số** bản sao của *range đó* đã ghi log.
> 5. Một bản sao giữ **lease** nên phục vụ đọc mà không cần hỏi quorum. Lease đúng chỉ khi các đồng hồ không lệch quá một giới hạn.
> 6. Giao dịch chạm nhiều range dùng **2PC đặt trên các nhóm đồng thuận**: giá trị tạm (intent/lock) nằm cạnh dữ liệu, trạng thái giao dịch nằm ở **một** chỗ duy nhất.
> 7. Mọi giá trị mang **timestamp**; đọc là đọc snapshot tại một timestamp (MVCC). Ba hệ khác nhau chủ yếu ở chỗ **lấy timestamp từ đâu**.
> 8. **Sàn độ trễ ghi = một vòng tới quorum** của range chậm nhất. Parallel commit, async commit, 1PC chỉ bỏ các vòng *thừa*, không bỏ được vòng này.

---

## 0. Ẩn dụ: bộ từ điển nhiều tập, mỗi tập ba bản có công chứng

Hình dung một bộ từ điển khổng lồ được xếp theo thứ tự chữ cái và chia thành nhiều **tập** (A–C, D–F…). Mỗi tập có **ba bản in** đặt ở ba thành phố. Muốn sửa một mục từ, người giữ bản chính của tập đó phải được ít nhất một trong hai thành phố kia ký nhận trước khi coi là xong.

| Trong ẩn dụ | Trong hệ thống |
|---|---|
| Từ điển xếp theo chữ cái | Keyspace có thứ tự |
| Một tập (A–C) | Range / Region / split |
| Ba bản in của một tập | Ba replica của một range |
| Người giữ bản chính của tập | Raft leader, thường kiêm leaseholder |
| "Hai trong ba ký nhận" | Quorum |
| Mục lục "chữ nào ở tập nào, tập đó đặt ở đâu" | Meta range / PD / lookup service |
| Sửa cùng lúc hai mục ở hai tập khác nhau | Giao dịch phân tán (2PC) |
| Tập dày quá thì tách đôi | Range split |

Điểm mấu chốt của ẩn dụ: **mỗi tập có nhóm ký nhận riêng**. Không có "một primary của cả database". Hệ thống có hàng nghìn tới hàng triệu nhóm đồng thuận nhỏ chạy song song.

---

## 1. Ba hệ đại diện và phiên bản hiện hành

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **CockroachDB**: bản GA mới nhất là **v26.4** (GA 2026-10-26, sẽ được nâng thành LTS); v26.3 là bản Innovation; v26.2 và v25.4 đang ở giai đoạn LTS. [C7] Từ 24.3.0, mọi binary phát hành theo **CockroachDB Software License** (không còn bản Core); bản Enterprise miễn phí cho cá nhân và doanh nghiệp doanh thu dưới 10 triệu USD/năm nhưng bắt buộc gửi telemetry; cụm chạy bằng `cockroach start-single-node` hoặc `cockroach demo` không cần license key. [C7][C8]
> - **TiDB**: dòng tự vận hành mới nhất trên trang lịch phát hành là **8.5.x** (8.5.8 ngày 2026-08-27); 7.5.8 ra ngày 2026-09-17. [T8] TiDB dùng giấy phép **Apache 2.0**. [T9]
> - **Spanner**: dịch vụ quản lý của Google Cloud, không có số phiên bản để cài; hành vi lấy theo tài liệu hiện hành và bài báo OSDI 2012. [S1][S2]
> - Bài này mô tả phần **chung** của cả ba. Chỗ nào chỉ đúng với một hệ sẽ ghi tên hệ đó.

| Khái niệm chung | CockroachDB | TiDB / TiKV | Spanner |
|---|---|---|---|
| Đơn vị chia dữ liệu | Range | Region | Split (bài báo: tablet, directory) |
| Kích thước mặc định | tối đa 512 MiB, tối thiểu 128 MiB [C5] | 256 MiB; tách khi vượt 384 MiB, gộp khi dưới 54 MiB [T3] | theo kích thước và tải, không công bố con số [S5] |
| Đồng thuận | Raft [C2] | Raft [T3] | Paxos [S1] |
| Định tuyến | hai tầng meta1 → meta2, chính chúng là range [C1] | PD (Placement Driver) [T5] | lookup service [S2] |
| Storage engine mỗi node | Pebble (LSM) [C4] | RocksDB (LSM) [T3] | hệ file phân tán của Google [S2] |
| Nguồn timestamp | hybrid logical clock trên mỗi node [C3] | TSO tập trung ở PD [T4] | TrueTime [S1] |

---

## 2. Từ bảng SQL xuống key-value có thứ tự

![[Database-Mastery/assets/dbm-dsql-01-sql-xuong-kv-range-raft.svg]]

### 2.1 Một hàng thành những cặp key-value nào

Tầng lưu trữ chỉ biết một thứ: bản đồ `key (chuỗi byte) → value (chuỗi byte)`, **sắp theo key**, hỗ trợ `Get`, `Put`, `Delete`, `Scan(start, end)`. Tầng SQL có nhiệm vụ dịch mọi thứ về bản đồ đó.

**TiDB** (ví dụ trong tài liệu: bảng `User` có TableID 10, index `idxAge` có IndexID 1) [T1]:

```
Hàng:               t10_r1            → [cột của hàng 1]
                    t10_r2            → [cột của hàng 2]
Index không unique: t10_i1_10_1       → null      (age=10, RowID=1)
                    t10_i1_20_2       → null
Index unique/PK:    t{TableID}_i{IndexID}_{giá trị cột index} → RowID
```

**CockroachDB** (ví dụ `accounts`, table ID 51) [C6]:

```
Primary index:  /Table/51/1/<giá trị PK>/<column family ID> → tuple các cột không thuộc PK
Index thường:   /Table/51/3/"Alice"/1/0   → (rỗng hoặc cột STORING)   PK nằm TRONG key
Index unique:   /Table/51/2/<giá trị>/0   → <PK>                      PK nằm TRONG value
```

Ba quy tắc lặp lại ở mọi hệ:

1. **Tiền tố bảng + index.** Mọi key của cùng một index có chung tiền tố, nên chúng nằm liền nhau trong keyspace. Quét index = `Scan` một khoảng.
2. **Mã hoá giữ thứ tự.** Số nguyên, chuỗi, timestamp được mã hoá sao cho so sánh byte trên key cho cùng kết quả như so sánh giá trị SQL; cột `DESC` thì đảo. [C6][T1] Mã hoá còn phải *prefix-free* để biết cột này kết thúc ở đâu. [C6]
3. **Index không unique kéo PK vào key** để hai hàng trùng giá trị index vẫn ra hai key khác nhau; index unique để PK ở value, nhờ đó "key đã tồn tại" chính là vi phạm unique và tầng KV phát hiện được. [C6][T1] Trường hợp riêng: hàng có `NULL` ở cột của unique index vẫn phải kéo PK vào key, vì `NULL` không bằng `NULL`. [C6]

So với PostgreSQL: ở đó index B-tree trỏ tới `ctid` (vị trí vật lý trong heap). Ở đây **không có heap**: bảng *là* primary index, giống index-organized table; secondary index trỏ tới **khoá chính** chứ không tới vị trí vật lý. Hệ quả: tra theo secondary index tốn hai lần tìm (index → PK → hàng), và hai lần đó có thể rơi vào **hai range ở hai máy khác nhau**.

### 2.2 Vì sao chia theo khoảng khoá chứ không băm

| | Chia theo khoảng (range) | Chia theo băm (hash) |
|---|---|---|
| `WHERE id BETWEEN a AND b`, `ORDER BY pk LIMIT n` | Một hoặc vài range liền nhau | Phải hỏi mọi shard |
| Tách/gộp khi dữ liệu lớn lên | Cắt tại một key, không phải di chuyển dữ liệu của range khác | Thường phải băm lại hoặc dùng consistent hashing |
| Khoá tăng dần (sequence, timestamp) | **Mọi ghi dồn vào range cuối** | Tự rải đều |

Distributed SQL chọn range vì SQL cần quét có thứ tự. Cái giá là **hotspot do khoá tăng dần**, một chủ đề xuyên suốt cả series (mục 7.5 và các bài sau).

### 2.3 Tìm range chứa một key

- **CockroachDB**: chỉ mục hai tầng nằm ngay đầu keyspace. `meta1` trỏ tới các range `meta2`, `meta2` trỏ tới range dữ liệu. Vị trí `meta1` được lan truyền bằng gossip và `meta1` không bao giờ bị tách. Node cache các entry `meta2`; phần lớn lần tra không tốn RPC. [C1]
- **TiDB**: tầng SQL hỏi **PD** để biết Region nào giữ key nào rồi gom key theo Region trước khi gửi. [T5]
- **Spanner**: một lookup service ánh xạ khoảng khoá tới máy. [S2]

Cache định tuyến **được phép cũ**. Khi gửi nhầm, replica trả lỗi kèm gợi ý leaseholder mới nhất nó biết và phía gửi thử lại; client SQL không nhìn thấy lỗi này. [C1] Tính đúng không dựa vào cache: mỗi replica tự kiểm tra key có thuộc khoảng của nó và nó có giữ lease hay không.

---

## 3. Mỗi range một nhóm đồng thuận

### 3.1 Ghi bền nghĩa là gì

Mỗi range có một **log nhân bản**. Leader nhận lệnh ghi, nối vào log của mình, gửi cho follower; lệnh **committed** khi đa số replica đã ghi nó xuống đĩa; sau đó từng replica **apply** lệnh vào state machine (LSM cục bộ). [C2][T3] Với N replica, nhóm chịu được ⌊(N−1)/2⌋ replica hỏng: 3 replica chịu 1, 5 replica chịu 2. [C2]

Khác biệt căn bản với PostgreSQL `synchronous_standby_names = 'ANY 1 (s1, s2)'`:

| | PostgreSQL + synchronous standby | Raft theo range |
|---|---|---|
| Đơn vị nhân bản | Cả cluster, một dòng WAL | Từng range, mỗi range một log |
| Ai quyết định primary mới | Công cụ ngoài (Patroni, người vận hành) | Chính giao thức: bầu cử theo term ◇ |
| Primary cũ "tỉnh lại" | Phải có fencing bên ngoài | Leader cũ không gom được quorum nên không commit được gì ◇ |
| Phạm vi ảnh hưởng khi một máy chết | Toàn bộ ghi dừng tới khi failover | Chỉ các range có leader ở máy đó bầu lại, từng range độc lập |

### 3.2 Lease: đọc không cần quorum

Nếu mọi lệnh đọc cũng phải đi qua log thì đọc đắt ngang ghi. Cách làm chung: tại mỗi thời điểm có **đúng một replica được quyền** phục vụ đọc nhất quán và đề xuất ghi; quyền đó là một **lease có thời hạn**.

- CockroachDB gọi replica này là **leaseholder**; nó phục vụ đọc nhất quán mạnh mà không qua Raft, và được đặt trùng với Raft leader (trừ lúc đang chuyển lease). Từ v25.2 kiểu mặc định là *leader lease*: leader phải được một quorum store "bảo chứng" qua cơ chế store liveness. [C2]
- Spanner: leader giữ lease mặc định dài 10 giây, với bất biến các khoảng lease của hai leader kế tiếp **không bao giờ chồng nhau**. [S1]
- TiDB: mặc định mọi lệnh đọc tới leader của Region (`tidb_replica_read = leader`); muốn đọc ở follower thì follower phải hỏi leader chỉ số commit mới nhất (ReadIndex) và chờ apply tới đó. [T11]

Lease là chỗ **đồng hồ vật lý chen vào tính đúng**: replica cũ tin mình còn lease tới thời điểm T theo đồng hồ của nó; replica mới chỉ được nhận lease sau T theo đồng hồ của nó. Nếu hai đồng hồ lệch nhau nhiều hơn giả định, có một khoảnh khắc hai replica cùng tin mình có quyền. Xem vấn đề 7.2.

### 3.3 Tách, gộp, cân bằng

Range vượt ngưỡng kích thước thì tách đôi: tạo một nhóm Raft mới có cùng thành viên và cập nhật `meta2` **trong một giao dịch**. [C1] Range nhỏ được gộp với hàng xóm bên phải. [C1] Bộ cân bằng di chuyển replica và leader giữa các node theo dung lượng và tải. [C2] Thêm replica mới bằng cách gửi **snapshot** rồi phát lại log từ điểm đó. [C2]

Ngoài replica có quyền bỏ phiếu còn có loại chỉ nhận log: *non-voting replica* (CockroachDB) [C2], *learner* (TiKV; TiFlash là một learner dạng cột) [T11], *read-only replica* (Spanner) [S4]. Chúng phục vụ đọc ở xa mà **không làm tăng độ trễ ghi** vì không nằm trong quorum.

---

## 4. Giao dịch phân tán: 2PC đặt trên các nhóm đồng thuận

### 4.1 Vì sao gần như giao dịch nào cũng "phân tán"

Hàng nằm trong primary index, entry của secondary index nằm ở khoảng key khác. Khi bảng đủ lớn, hai khoảng đó thuộc hai range khác nhau, có hai leader khác nhau. `INSERT` một hàng vào bảng có một secondary index = **ghi hai key ở hai nhóm đồng thuận**, và hai ghi đó phải cùng thành công hoặc cùng thất bại. Đây là lý do tầng giao dịch phân tán nằm trên đường nóng chứ không phải trường hợp hiếm.

### 4.2 Hai mảnh ghép: giá trị tạm và bản ghi trạng thái

Mọi hệ trong họ dùng cùng một ý:

1. **Giá trị tạm nằm ngay tại key**, đóng vai trò khoá ghi. CockroachDB gọi là *write intent*: một giá trị kiểu MVCC có thêm con trỏ tới bản ghi giao dịch. [C3] TiKV (theo Percolator) ghi một *lock* vào `CF_LOCK` và giá trị vào `CF_DEFAULT` tại `start_ts`. [T6]
2. **Trạng thái của cả giao dịch nằm ở đúng một nơi.** CockroachDB: *transaction record* đặt ở range chứa lần ghi đầu tiên, có các trạng thái `PENDING`, `STAGING`, `COMMITTED`, `ABORTED`. [C3] TiKV: **primary lock**; các lock phụ ghi vị trí của primary. [T6] Spanner: nhóm Paxos được chọn làm *coordinator* ghi bản ghi commit. [S1]

Tính nguyên tử quy về **một thao tác ghi nguyên tử trên một nhóm đồng thuận**: giao dịch đã commit khi và chỉ khi bản ghi trạng thái nói vậy. Ai gặp một giá trị tạm đều lần theo con trỏ tới bản ghi trạng thái để biết nên coi nó là đã commit, đã huỷ, hay còn đang chạy. Dọn giá trị tạm chỉ là tối ưu, làm sau và làm bất đồng bộ. [C3][T6]

### 4.3 Thứ tự thao tác và số vòng đồng thuận

![[Database-Mastery/assets/dbm-dsql-01-giao-dich-phan-tan-parallel-commit.svg]]

**2PC cổ điển trên Raft**: (a) ghi mọi intent, mỗi intent một vòng Raft ở range của nó; (b) *sau khi tất cả đã bền* mới ghi bản ghi commit, thêm một vòng Raft; (c) trả lời client. Hai vòng quorum **nối tiếp**.

**Parallel commit (CockroachDB)** [C3]:

1. Trong lúc giao dịch chạy, các lệnh ghi được gửi tới leaseholder mà không chờ nhân bản xong (*transaction pipelining*).
2. Khi `COMMIT`, coordinator ghi bản ghi giao dịch thẳng ở trạng thái `STAGING` kèm **danh sách key đang nhân bản dở**, không chờ các ghi đó.
3. Khi bản ghi `STAGING` và mọi ghi trong danh sách đều đã đạt quorum, giao dịch **đã commit ngầm định**; coordinator trả lời client.
4. Sau đó coordinator chuyển bản ghi sang `COMMITTED` và gỡ intent, bất đồng bộ.

Điều kiện commit vì thế là một **mệnh đề kiểm tra được bởi bất kỳ ai**: "bản ghi ở `STAGING` VÀ mọi key trong danh sách đã ghi thành công". Nếu coordinator chết sau bước 2, giao dịch khác gặp bản ghi `STAGING` sẽ xem coordinator còn heartbeat không; nếu không, nó chạy thủ tục khôi phục: kiểm tra từng key trong danh sách để kết luận commit hay abort. [C3]

**TiDB** có cặp tối ưu tương đương từ v5.0: *async commit* (trả lời client sau pha prewrite, pha hai chạy nền) và *one-phase commit* khi giao dịch chỉ chạm một Region; bật mặc định cho cluster tạo mới từ v5.0. [T10] CockroachDB có đường tắt 1PC khi mọi ghi rơi vào một range. [C3] Spanner giữ 2PC kinh điển: các participant ghi bản ghi *prepare* qua Paxos, coordinator chọn commit timestamp rồi ghi bản ghi commit qua Paxos. [S1]

### 4.4 Tranh chấp

Ghi gặp giá trị tạm của giao dịch khác thì **chờ hoặc đẩy**, tuỳ hệ: CockroachDB có lock table trong bộ nhớ ở leaseholder với hàng đợi theo từng khoá và một `TxnWaitQueue` để phát hiện ai đang chặn ai [C3]; TiDB mặc định dùng giao dịch *pessimistic* từ v3.0.8 với lock chờ và dò deadlock [T12]; Spanner dùng two-phase locking với *wound-wait* (giao dịch già hơn "làm bị thương" giao dịch trẻ hơn đang giữ khoá). [S1]

---

## 5. MVCC theo timestamp

Mỗi phiên bản của một key được lưu thành một cặp KV riêng, key vật lý = `key logic + timestamp`. TiKV nối timestamp đã **đảo bit** theo big-endian vào sau key để phiên bản mới nằm trước; đọc tại `ts` là một lần `Seek` tới phiên bản đầu tiên không lớn hơn `ts`. [T2][T6] CockroachDB lưu dữ liệu MVCC với timestamp HLC trong Pebble. [C4]

| | PostgreSQL | Distributed SQL |
|---|---|---|
| Định danh phiên bản | `xmin`/`xmax` (transaction ID) trong tuple header | Timestamp trong key |
| "Giao dịch X đã commit chưa?" | Tra `pg_xact` (commit log) | Phiên bản đã có commit timestamp; chỉ giá trị tạm mới phải tra bản ghi trạng thái |
| Snapshot | Danh sách XID đang chạy | **Một con số**: timestamp đọc |
| Dọn rác | VACUUM theo `xmin` già nhất | GC theo tuổi: `gc.ttlseconds` mặc định 14400 giây (4 giờ) ở CockroachDB [C5]; `version_retention_period` mặc định 1 giờ ở Spanner [S6] |

"Snapshot là một con số" là thứ làm cho đọc nhất quán **trên nhiều máy** khả thi: gửi cùng một timestamp tới mọi range, mỗi range tự trả phiên bản đúng. Toàn bộ độ khó dồn về câu hỏi: **timestamp đó lấy ở đâu để thứ tự timestamp khớp với thứ tự thời gian thực?**

- **Spanner**: TrueTime trả về một *khoảng* chắc chắn chứa thời gian thật; hệ thống chờ hết khoảng bất định rồi mới công bố commit. [S1]
- **CockroachDB**: đồng hồ lai (HLC) trên từng node, giả định độ lệch tối đa (mặc định 500 ms [C9]); đọc gặp giá trị nằm trong vùng bất định thì phải đẩy timestamp lên. [C3]
- **TiDB**: mọi timestamp xin từ một dịch vụ duy nhất (TSO ở PD): 46 bit mili-giây vật lý + 18 bit logic, không bao giờ lùi. [T4]

Ba lựa chọn này cho ba hồ sơ độ trễ và ba kiểu lỗi khác nhau; mỗi bài DSQL-02, 03, 04 xoay quanh một lựa chọn.

---

## 6. Vì sao độ trễ ghi có sàn

Gọi `d_i` là thời gian khứ hồi từ leader tới replica thứ i cộng thời gian replica đó `fsync` log. Một lệnh ghi vào range có N replica chỉ committed khi leader và ⌈(N+1)/2⌉ − 1 follower nhanh nhất đã ghi xong. Vậy:

```
T_ghi(range)  ≥  fsync(leader) song song với  d_(k)      k = ⌈(N+1)/2⌉ − 1, d_(k) là giá trị nhỏ thứ k
T_commit(txn) ≥  max qua các range tham gia của T_ghi(range)        (nếu các ghi chạy song song)
              +  1 vòng nữa nếu giao thức ghi bản ghi commit SAU khi intent đã bền
              +  thời gian lấy timestamp (TSO) hoặc chờ đồng hồ (commit wait)
```

Vài hệ quả cụ thể:

- 3 replica ở 3 zone cùng vùng, khứ hồi ~1 ms: sàn cỡ vài mili-giây, chủ yếu là `fsync`. Bài báo Spanner đo ghi trong một datacenter khoảng 14 ms, trong đó khoảng 9 ms là Paxos và 5 ms là commit wait. [S1]
- 5 replica rải 3 vùng theo kiểu 2+2+1 để sống sót khi mất cả một vùng: quorum 3/5 buộc **ít nhất một replica ở vùng khác** phải xác nhận, nên mỗi lệnh ghi cộng ít nhất một khứ hồi tới vùng gần nhất. [C11]
- Bài báo Spanner đo 2PC trung bình 17 ms với 1 participant, 42,7 ms với 50 và 150,5 ms với 200 participant: nhiều range hơn thì `max` lớn hơn và đuôi phân phối dày hơn. [S1]

**Điều không thể tối ưu**: một vòng tới quorum. Mọi kỹ thuật (pipelining, parallel commit, async commit, 1PC, gộp batch) chỉ loại vòng thừa hoặc chạy các vòng song song. Muốn thấp hơn sàn thì phải **đổi bài toán**: đặt leader gần nơi ghi, giảm số vùng trong quorum, hoặc chấp nhận nhân bản bất đồng bộ, tức là rời khỏi họ này.

Đọc thì khác: đọc tại leaseholder không tốn vòng quorum nào [C2]; đọc snapshot cũ ở replica gần nhất còn không cần tới leader. [S2]

---

## 7. Những vấn đề hóc búa

### 7.1 Sàn quorum bị hiểu nhầm thành "database chậm"

- **Hiện tượng.** Chuyển một service từ PostgreSQL đơn node sang distributed SQL, p50 của `INSERT` tăng từ dưới 1 ms lên 3–10 ms dù cluster rảnh.
- **Nguyên nhân.** PostgreSQL với `synchronous_commit = on` và không có standby đồng bộ chỉ chờ **một** `fsync` cục bộ. Ở đây mỗi commit chờ `fsync` trên đa số replica cộng khứ hồi mạng, nhân với số vòng của giao thức (mục 6).
- **Hệ thống làm gì.** Pipelining + parallel commit rút về một vòng [C3]; 1PC khi mọi ghi nằm trong một range. [C3][T10]
- **Giới hạn còn lại.** Vòng quorum duy nhất đó.
- **Phát hiện.** So độ trễ commit với khứ hồi mạng giữa các zone/vùng chứa replica. Nếu độ trễ ≈ k × khứ hồi với k nguyên nhỏ thì bạn đang nhìn thấy giao thức, không phải tắc nghẽn.
- **Xử lý.** Gom nhiều lệnh ghi vào một giao dịch và một lần khứ hồi client; giảm số secondary index trên bảng ghi nóng (mỗi index có thể thêm một range vào giao dịch); đặt leader cùng vùng với nơi ghi.

### 7.2 Lease đọc dựa vào đồng hồ

- **Hiện tượng.** Hầu như không bao giờ thấy trực tiếp. Khi xảy ra thì là một lệnh đọc trả dữ liệu cũ ngay sau failover, loại lỗi chỉ lộ ra qua kiểm thử kiểu Jepsen.
- **Nguyên nhân.** Lease là lời hứa theo thời gian (mục 3.2). Lời hứa chỉ an toàn khi độ lệch đồng hồ giữa các node nằm trong giới hạn hệ thống giả định.
- **Hệ thống làm gì.** Spanner dựa vào TrueTime và bất biến lease không chồng nhau. [S1] CockroachDB cho node **tự tắt** khi đồng hồ của nó lệch so với ít nhất một nửa số node quá 80% `--max-offset` (400 ms với mặc định). [C9] Phương án không cần đồng hồ là hỏi quorum cho mỗi lần đọc (ReadIndex), đổi lại một khứ hồi. [T11]
- **Giới hạn còn lại.** Một VM bị treo rồi chạy tiếp (live migration) có thể hoạt động với đồng hồ cũ trong chốc lát; tài liệu CockroachDB nêu rõ kịch bản này có thể dẫn tới đọc dữ liệu cũ. [C9]
- **Phát hiện và xử lý.** Giám sát độ lệch đồng hồ như một chỉ số an toàn, không phải chỉ số vận hành; dùng cùng một nguồn giờ cho mọi node và không trộn các nguồn "smear" giây nhuận khác kiểu. [C9]

### 7.3 Giá trị tạm mồ côi khi coordinator chết

- **Hiện tượng.** Một client chết giữa giao dịch; vài giây sau các giao dịch khác chạm đúng những hàng đó bị chậm bất thường rồi tự hết.
- **Nguyên nhân.** Intent/lock còn nằm tại key, bản ghi trạng thái chưa kết thúc. Người đến sau không được phép đoán: phải xác định giao dịch kia còn sống không.
- **Hệ thống làm gì.** CockroachDB: coordinator heartbeat bản ghi giao dịch; quá ngưỡng không heartbeat thì giao dịch bị coi là hết hạn và người gặp intent được quyền huỷ nó; với bản ghi `STAGING` thì chạy thủ tục khôi phục. [C3] TiKV: người đọc gặp lock cũ sẽ kiểm tra primary: primary đã có bản ghi commit thì cuốn tới (roll forward), không có thì cuốn lui, primary còn đó nhưng quá hạn thì cuốn lui. [T6]
- **Giới hạn còn lại.** Trong cửa sổ chờ hết hạn, hàng bị chặn. Cửa sổ này là đánh đổi giữa "huỷ nhầm giao dịch chậm" và "chờ lâu sau sự cố".
- **Xử lý.** Giữ giao dịch ngắn; đặt timeout phía client nhỏ hơn timeout phía server; coi lỗi commit mơ hồ (mất kết nối đúng lúc `COMMIT`) là **không biết kết quả**, và thiết kế thao tác idempotent để thử lại an toàn.

### 7.4 Bảng định tuyến cũ và range đang tách

- **Hiện tượng.** Đuôi độ trễ (p99) nhảy lên theo đợt khi cluster đang cân bằng lại hoặc ngay sau khi thêm node.
- **Nguyên nhân.** Cache định tuyến trỏ tới leader/leaseholder cũ; mỗi lần trượt là một khứ hồi thừa cộng một lần tra meta. [C1]
- **Hệ thống làm gì.** Lỗi định tuyến mang theo gợi ý vị trí mới; phía gửi cập nhật cache và thử lại trong suốt. [C1]
- **Giới hạn còn lại.** Thử lại là trong suốt về tính đúng, không trong suốt về độ trễ.
- **Xử lý.** Tách sẵn range trước khi nạp dữ liệu lớn; tránh thêm/bớt nhiều node đúng giờ cao điểm.

### 7.5 Khoá tăng dần biến cluster N máy thành một máy

- **Hiện tượng.** Thêm node nhưng thông lượng ghi không tăng; một node CPU cao, các node khác nhàn rỗi.
- **Nguyên nhân.** Chia theo khoảng (mục 2.2): key mới luôn lớn nhất nên luôn rơi vào **range cuối cùng**, do một leader phục vụ. Tách range không cứu được vì nửa mới bên phải lại nhận toàn bộ ghi.
- **Hệ thống làm gì.** Tách theo tải, khoá có tiền tố băm, `AUTO_RANDOM`, UUID ngẫu nhiên, đảo bit. [S5][T13]
- **Giới hạn còn lại.** Rải đều ghi đồng nghĩa mất tính cục bộ cho truy vấn theo khoảng thời gian. Không có khoá nào tốt cho cả hai.
- **Xử lý.** Chi tiết theo từng hệ ở các bài sau; quy tắc chung: khoá chính của bảng ghi nặng **không được đơn điệu ở các bit cao**.

### 7.6 MVCC theo tuổi và giao dịch đọc dài

- **Hiện tượng.** Truy vấn báo cáo chạy lâu thất bại vì snapshot đã bị dọn; hoặc ngược lại, kéo dài thời gian giữ phiên bản làm các lệnh quét chậm dần.
- **Nguyên nhân.** GC xoá phiên bản cũ hơn một ngưỡng thời gian [C4][C5][S6], không theo "giao dịch già nhất còn sống" như VACUUM. Phiên bản cũ nằm xen giữa phiên bản mới trong LSM, nên giữ càng lâu thì mỗi lần quét phải bỏ qua càng nhiều.
- **Xử lý.** Đọc dài chạy ở timestamp cũ có chủ đích và trong giới hạn GC; tách khối phân tích sang replica cột hoặc kho riêng.

---

## 8. Lab tự chạy

> [!warning] Chưa chạy
> Sandbox viết bài không tải được binary CockroachDB hay TiDB (máy chủ phát hành bị chặn ở tầng mạng), nên **toàn bộ lab trong bài này chưa được chạy**. Các lệnh dưới đây lấy từ kiến thức nền về hai sản phẩm (◇), kết quả mô tả là **kỳ vọng theo tài liệu** chứ không phải quan sát. Hãy đối chiếu cú pháp với tài liệu của đúng phiên bản bạn cài.

**Lab 1 — Nhìn range và leaseholder (CockroachDB, cụm demo 3 node trong một tiến trình).**

```bash
cockroach demo --nodes 3 --no-example-database
```
```sql
CREATE TABLE orders (id INT PRIMARY KEY, customer STRING, total DECIMAL, INDEX idx_customer (customer));
INSERT INTO orders SELECT g, 'c' || (g % 100)::STRING, g FROM generate_series(1, 100000) AS g;
SHOW RANGES FROM TABLE orders WITH DETAILS;        -- kỳ vọng: khoảng key, replica, leaseholder của từng range
ALTER TABLE orders SPLIT AT VALUES (50000);        -- ép tách để thấy hai range
ALTER INDEX orders@idx_customer SPLIT AT VALUES ('c50');
SHOW RANGES FROM TABLE orders WITH DETAILS;
```
Kỳ vọng: sau khi tách, primary index và `idx_customer` nằm ở các range khác nhau, có thể khác leaseholder. Một `INSERT` lúc này chạm ít nhất hai range.

**Lab 2 — Nhìn Region (TiDB, `tiup playground`).**

```sql
SHOW TABLE orders REGIONS;                 -- kỳ vọng: START_KEY/END_KEY dạng t<id>_r…, LEADER_STORE_ID
SHOW TABLE orders INDEX idx_customer REGIONS;
SELECT TIDB_PARSE_TSO(@@tidb_current_ts);  -- trong một giao dịch: thời điểm vật lý của start_ts [T4]
```

**Lab 3 — Đo sàn quorum.** Trên cụm nhiều node thật (không phải demo trong một tiến trình), đo p50 của `INSERT` một hàng vào bảng **không** có secondary index, rồi thêm một index và tách nó sang range khác, đo lại. Kỳ vọng: p50 gần như không đổi (các ghi song song, cùng một vòng), p99 tăng nhẹ (`max` của hai phân phối).

---

## 9. Hiểu lầm thường gặp

> [!question]- "Distributed SQL là PostgreSQL có sharding tự động?"
> Không. Sharding chia **dữ liệu**; distributed SQL còn chia **đồng thuận** (mỗi range một nhóm Raft) và có **giao dịch nguyên tử xuyên range** với snapshot nhất quán toàn cục. Lớp giao thức wire có thể giống PostgreSQL hoặc MySQL, phần lưu trữ và giao dịch thì khác hẳn.

> [!question]- "Raft bảo đảm giao dịch ACID?"
> Raft chỉ bảo đảm **một log** được nhân bản nhất quán. Nguyên tử giữa nhiều range là việc của tầng 2PC đặt bên trên; cô lập là việc của MVCC, timestamp và khoá.

> [!question]- "Thêm node thì ghi nhanh hơn?"
> Thêm node tăng **thông lượng** nếu tải rải đều trên nhiều range. **Độ trễ** của một lệnh ghi không giảm, vì nó bị chặn bởi một vòng quorum.

> [!question]- "Parallel commit bỏ được 2PC?"
> Nó vẫn là commit nguyên tử hai giai đoạn; khác ở chỗ điều kiện commit được viết thành mệnh đề kiểm tra được ("`STAGING` và mọi ghi đã bền") nên client được trả lời sớm một vòng. [C3]

> [!question]- "Đọc ở leader là phải hỏi quorum?"
> Không, nhờ lease. Cái giá là tính đúng của đọc phụ thuộc giả định về đồng hồ. [C2][S1]

> [!question]- "Secondary index miễn phí như ở PostgreSQL?"
> Ở PostgreSQL thêm index là thêm ghi vào cùng một WAL. Ở đây mỗi index có thể kéo thêm một nhóm đồng thuận vào giao dịch và chặn đường tắt 1PC.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Bảng `events(id BIGINT PK tăng dần, ts, payload)` trên cụm 9 node. Thông lượng ghi không tăng khi thêm node. Vì sao tách range tự động không giúp?
> Key mới luôn lớn hơn mọi key cũ nên luôn thuộc range cuối. Tách range cuối tạo ra nửa trái "đông cứng" và nửa phải tiếp tục nhận mọi ghi; vẫn chỉ một leader làm việc.

> [!question]- Câu 2. Range có 5 replica: 2 ở vùng A (leader ở đây), 2 ở vùng B (khứ hồi 30 ms), 1 ở vùng C (khứ hồi 80 ms). Sàn độ trễ một lệnh ghi?
> Quorum 3/5. Leader + replica cùng vùng A là 2 phiếu; phiếu thứ ba nhanh nhất đến từ vùng B. Sàn ≈ 30 ms cộng `fsync`. Vùng C không ảnh hưởng tới sàn.

> [!question]- Câu 3. Coordinator chết ngay sau khi ghi bản ghi `STAGING`, trước khi trả lời client. Giao dịch đã commit chưa?
> Chưa thể nói nếu chỉ nhìn bản ghi. Nó đã commit khi và chỉ khi **mọi** ghi trong danh sách kèm bản ghi đã đạt quorum. Giao dịch đến sau sẽ kiểm tra từng key để quyết định. Client thì nhận lỗi mơ hồ và không biết kết quả.

> [!question]- Câu 4. Vì sao index unique đặt PK ở value còn index thường đặt PK ở key?
> Index thường cần PK trong key để các hàng trùng giá trị không đè nhau. Index unique cần key **chỉ gồm giá trị index** để một lần ghi "nếu chưa tồn tại" phát hiện trùng lặp ngay ở tầng KV.

> [!question]- Câu 5. Snapshot trong PostgreSQL là danh sách XID; ở distributed SQL là một timestamp. Lợi ích chính khi dữ liệu nằm trên nhiều máy?
> Chỉ cần gửi một con số tới mọi range; mỗi range tự chọn phiên bản đúng mà không cần biết trạng thái của mọi giao dịch trong toàn cụm.

> [!question]- Câu 6. Non-voting replica ở vùng xa có làm chậm ghi không?
> Không đáng kể: nó nhận log nhưng không nằm trong quorum, nên leader không chờ nó.

---

## 11. Checklist

- [ ] Vẽ được một hàng và một entry index của bảng quan trọng nhất dưới dạng key-value, biết chúng thuộc range nào.
- [ ] Biết số replica, vị trí các replica và vị trí leader của các bảng ghi nóng; tính được sàn độ trễ theo mục 6.
- [ ] Khoá chính của bảng ghi nặng không đơn điệu ở các bit cao, hoặc đã chấp nhận hotspot có chủ đích.
- [ ] Mỗi secondary index trên bảng ghi nóng đều có lý do tồn tại.
- [ ] Ứng dụng xử lý được lỗi commit mơ hồ bằng thao tác idempotent.
- [ ] Độ lệch đồng hồ giữa các node được giám sát và cảnh báo.
- [ ] Truy vấn đọc dài không vượt quá cửa sổ GC của MVCC.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài tiếp theo của track (đọc theo thứ tự): DSQL-02 Spanner và TrueTime → DSQL-03 CockroachDB → DSQL-04 TiDB → DSQL-05 bẫy chung và khung quyết định.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| meta1/meta2 hai tầng, gossip, cache, lỗi định tuyến kèm gợi ý leaseholder; tách range tạo nhóm Raft mới và cập nhật meta2 trong giao dịch; gộp với hàng xóm phải | C1 |
| Quorum, số lỗi chịu được; leaseholder đọc không qua Raft, trùng Raft leader; leader lease mặc định từ v25.2; snapshot; non-voting replica | C2 |
| Write intent, transaction record và 4 trạng thái; pipelining; parallel commit và khôi phục `STAGING`; 1PC; lock table, TxnWaitQueue; HLC; uncertainty; giao dịch hết hạn | C3 |
| Pebble là LSM; MVCC dùng timestamp HLC; GC theo `gc.ttlseconds` | C4 |
| `range_min_bytes` 128 MiB, `range_max_bytes` 512 MiB, `gc.ttlseconds` 14400, `num_replicas` 3 | C5 |
| Mã hoá key của primary index, secondary index unique/không unique, NULL trong unique index, giữ thứ tự và prefix-free | C6 |
| Phiên bản CockroachDB và chuyển sang CockroachDB Software License từ 24.3.0 | C7 |
| Enterprise Free dưới 10 triệu USD, telemetry bắt buộc, single-node không cần key | C8 |
| `--max-offset` mặc định 500 ms; node tự tắt ở 80%; rủi ro đồng hồ cũ sau khi VM bị treo; khuyến nghị nguồn giờ | C9 |
| Sống sót mất vùng: 5 replica rải 2+2+1, ghi cộng ít nhất một khứ hồi liên vùng | C11 |
| Mã hoá `t{TableID}_r{RowID}`, `t{TableID}_i{IndexID}_…`, ví dụ `t10_…` | T1 |
| MVCC `Key_Version`, phiên bản lớn đứng trước; Region 256 MiB | T2 |
| Region 256 MiB, tách ở 384 MiB, gộp dưới 54 MiB; Raft; RocksDB | T3 |
| TSO 46 bit vật lý + 18 bit logic, không lùi; `TIDB_PARSE_TSO` | T4 |
| TiDB hỏi PD để định tuyến và gom key theo Region; các bước 2PC | T5 |
| `CF_DEFAULT`/`CF_LOCK`/`CF_WRITE`; primary lock; timestamp đảo bit; cách người đọc xử lý lock cũ | T6 |
| Lịch phát hành TiDB (8.5.8, 7.5.8) | T8 |
| TiDB theo Apache 2.0 | T9 |
| Async commit và 1PC bật mặc định cho cluster mới từ v5.0 | T10 |
| `tidb_replica_read` mặc định `leader`; follower read dùng ReadIndex; learner | T11 |
| Giao dịch pessimistic mặc định từ v3.0.8, dò deadlock | T12 |
| `AUTO_RANDOM`, `SHARD_ROW_ID_BITS` chống hotspot | T13 |
| TrueTime, commit wait, lease 10 giây và bất biến không chồng nhau, wound-wait, 2PC qua Paxos, số đo 14 ms / 9 ms / 5 ms và 17 / 42,7 / 150,5 ms | S1 |
| Split, lookup service, leader, đọc stale ở replica gần | S2 |
| Replica read-only và witness của Spanner | S4 |
| Split theo kích thước và tải; khuyến nghị khoá chống hotspot | S5 |
| `version_retention_period` mặc định 1 giờ, tối đa 1 tuần | S6 |
| ◇ Cơ chế bầu cử theo term của Raft, leader cũ không commit được khi mất quorum | Kiến thức nền (Ongaro & Ousterhout, *In Search of an Understandable Consensus Algorithm*, USENIX ATC 2014), **chưa mở lại trong đợt này** |
| ◇ Cú pháp các lệnh trong lab | Kiến thức nền, chưa chạy |

### Danh mục nguồn

- **C1** — CockroachDB docs, *Distribution Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/distribution-layer
- **C2** — CockroachDB docs, *Replication Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/replication-layer
- **C3** — CockroachDB docs, *Transaction Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/transaction-layer
- **C4** — CockroachDB docs, *Storage Layer*: https://docs.cockroachlabs.com/docs/stable/architecture/storage-layer
- **C5** — CockroachDB docs, *Replication Controls*: https://docs.cockroachlabs.com/docs/stable/configure-replication-zones
- **C6** — CockroachDB tech note, *Structured data encoding*: https://raw.githubusercontent.com/cockroachdb/cockroach/master/docs/tech-notes/encoding.md
- **C7** — CockroachDB *Releases*: https://docs.cockroachlabs.com/docs/releases.md
- **C8** — CockroachDB docs, *Licensing FAQs*: https://docs.cockroachlabs.com/docs/stable/licensing-faqs
- **C9** — CockroachDB docs, *Production Checklist* (mục clock synchronization): https://docs.cockroachlabs.com/docs/stable/recommended-production-settings
- **C11** — CockroachDB docs, *Multi-Region Survival Goals*: https://docs.cockroachlabs.com/docs/stable/multiregion-survival-goals
- **T1** — TiDB docs, *TiDB Computing*: https://docs.pingcap.com/tidb/stable/tidb-computing/
- **T2** — TiDB docs, *TiDB Storage*: https://docs.pingcap.com/tidb/stable/tidb-storage/
- **T3** — TiDB docs, *TiKV Overview*: https://docs.pingcap.com/tidb/stable/tikv-overview/
- **T4** — TiDB docs, *TimeStamp Oracle (TSO)*: https://docs.pingcap.com/tidb/stable/tso/
- **T5** — TiDB docs, *Optimistic Transaction Model*: https://docs.pingcap.com/tidb/stable/optimistic-transaction/
- **T6** — TiKV Deep Dive, *Percolator*: https://tikv.org/deep-dive/distributed-transaction/percolator/
- **T8** — TiDB *Release Timeline*: https://docs.pingcap.com/tidb/stable/release-timeline/
- **T9** — README của kho `pingcap/tidb`: https://raw.githubusercontent.com/pingcap/tidb/master/README.md
- **T10** — TiDB 5.0 Release Notes: https://docs.pingcap.com/tidb/stable/release-5.0.0/
- **T11** — TiDB docs, *Follower Read*: https://docs.pingcap.com/tidb/stable/follower-read/
- **T12** — TiDB docs, *Pessimistic Transaction Mode*: https://docs.pingcap.com/tidb/stable/pessimistic-transaction/
- **T13** — TiDB docs, *Troubleshoot Hotspot Issues*: https://docs.pingcap.com/tidb/stable/troubleshoot-hot-spot-issues/
- **S1** — Corbett và cộng sự, *Spanner: Google's Globally-Distributed Database*, OSDI 2012: https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf
- **S2** — Spanner docs, *Life of Spanner Reads & Writes*: https://docs.cloud.google.com/spanner/docs/whitepapers/life-of-reads-and-writes
- **S4** — Spanner docs, *Replication*: https://docs.cloud.google.com/spanner/docs/replication
- **S5** — Spanner docs, *Schema and data model*: https://docs.cloud.google.com/spanner/docs/schema-and-data-model
- **S6** — Spanner docs, *Timestamp bounds*: https://docs.cloud.google.com/spanner/docs/timestamp-bounds

> Lưu ý trung thực: (1) Không lab nào trong bài được chạy; lý do và phạm vi ghi ở mục 8. (2) Các trang tài liệu CockroachDB tôi đọc là bản `stable`; công cụ đọc trả về bản lưu từ cuối tháng 10/2026, có thể chậm hơn bản v26.4 vài chi tiết. (3) Trang *Replication Controls* của CockroachDB tự mâu thuẫn về `gc.ttlseconds`: bảng biến ghi 14400 nhưng ví dụ `SHOW ZONE CONFIGURATION` in 90000; bài dùng con số trong bảng. (4) Phần Raft (bầu cử, term, vì sao leader cũ vô hại) là kiến thức nền đánh dấu ◇. (5) Công thức sàn độ trễ ở mục 6 là suy luận của người viết từ định nghĩa quorum, không phải trích từ tài liệu nào. (6) Bảng so sánh với PostgreSQL dựa trên kiến thức nền về PostgreSQL, không đối chiếu lại tài liệu PostgreSQL trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|DSQL-02 Spanner: TrueTime, commit wait và external consistency]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Partitioning và sharding|Partitioning và sharding]]:** ← [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03 Phân tán: token ring, tunable consistency và ba cơ chế sửa replica]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan|L1-14 Giao dịch phân tán]] · [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|DSQL-02 Spanner: TrueTime, commit wait và external consistency]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
