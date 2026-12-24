---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mongodb, replication, replica-set, oplog, raft, write-concern, read-concern, rollback, causal-consistency, learning]
aliases: [MongoDB replica set, MongoDB oplog, write concern, read concern, MongoDB rollback, majority commit point, MongoDB election]
---

# DOC-03 — MongoDB: replica set

> **Bài này dành cho ai?** Bạn hiểu streaming replication và `synchronous_commit` của PostgreSQL, và muốn biết MongoDB nhân bản bằng cơ chế gì: oplog chứa gì, primary được bầu ra sao, "majority" được tính thế nào, và những lúc nào một lệnh ghi đã trả `OK` vẫn biến mất.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document. Bài trước: [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một entry oplog chứa gì, và vì sao `$inc` không được ghi vào oplog dưới dạng `$inc`?
> 2. Nhân bản của MongoDB "kiểu Raft" ở điểm nào và khác Raft ở điểm nào?
> 3. Majority commit point là gì, ai tính, và nó liên quan thế nào tới `w: "majority"` và `readConcern: "majority"`?
> 4. `w: "majority"` trả `OK` rồi đọc secondary ngay có thấy dữ liệu không?
> 5. Rollback xảy ra khi nào, dữ liệu bị cuộn lùi đi đâu?
> 6. Lỗi `WriteConcernTimeout` có nghĩa là lệnh ghi đã thất bại không?

> [!summary] TL;DR (8 dòng)
> 1. Mọi thay đổi dữ liệu thành một entry trong **oplog** (`local.oplog.rs`), ghi **cùng một transaction storage** với dữ liệu. Entry ở dạng **idempotent**: ghi kết quả, không ghi phép toán.
> 2. Secondary **kéo** oplog từ một sync source do nó tự chọn, ghi vào oplog của mình, rồi áp dụng theo lô song song.
> 3. Bầu chọn theo giao thức pv1 xây trên Raft: **term**, một phiếu mỗi term, chỉ bầu cho node có oplog không cũ hơn mình, cần đa số. Mặc định phát hiện mất primary sau 10 giây.
> 4. **Majority commit point** là vị trí oplog mà đa số đã ghi bền. Chỉ dữ liệu tới điểm này mới không thể bị rollback.
> 5. **Write concern** quyết định khi nào client nhận `OK`; mặc định ngầm là `w: "majority"`, trừ một số cấu hình có arbiter thì thành `w: 1`.
> 6. **Read concern** quyết định đọc ở mốc nào: `local` (mới nhất của node, có thể bị rollback), `majority`, `linearizable`, `snapshot`.
> 7. Từ 8.0, `w: "majority"` xác nhận khi đa số đã **ghi bền entry oplog**, chưa chắc đã **áp dụng**: đọc secondary ngay sau đó có thể chưa thấy.
> 8. Chỉ tổ hợp ghi `majority` + đọc `majority` trong **causally consistent session** cho đủ bốn bảo đảm nhân quả kể cả khi có hai primary tạm thời.

---

## 0. Ẩn dụ: sổ biên bản của hội đồng

Một hội đồng có nhiều thư ký, mỗi người giữ một bản **sổ biên bản**. Chỉ **thư ký trưởng** được ghi nghị quyết mới.

| Ở hội đồng | Trong replica set |
|---|---|
| Sổ biên bản đánh số dòng | Oplog |
| Thư ký trưởng | Primary |
| Các thư ký chép lại từ sổ của người khác | Secondary kéo oplog từ sync source |
| "Nhiệm kỳ thứ n" của thư ký trưởng | Term |
| Nghị quyết đã có ở quá bán số sổ | Entry đã qua majority commit point |
| Người gửi kiến nghị chờ một sổ, hay chờ quá bán sổ | Write concern `w: 1` hay `w: "majority"` |
| Người tra cứu đọc dòng mới nhất, hay chỉ đọc dòng đã quá bán | Read concern `local` hay `majority` |
| Thư ký trưởng cũ bị kẹt ngoài phòng họp vẫn ghi vào sổ mình | Primary bị cô lập nhận ghi `w: 1` |
| Khi trở lại, xé các dòng không ai khác có | Rollback |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MongoDB hiện hành: **9.0** (GA 2026-09-28; 9.0.10 ngày 2026-12-16). [P9]
> - Từ **8.0**, `w: "majority"` xác nhận khi đa số thành viên mang dữ liệu đã ghi bền entry vào oplog cục bộ; trước 8.0 phải chờ chúng **áp dụng** xong. [P3]
> - Từ **5.0**, `w: "majority"` là write concern mặc định cho phần lớn cấu hình [P5], và `enableMajorityReadConcern` luôn bật, không đổi được. [P5]
> - 9.0 thêm các trường theo dõi initial sync trong `replSetGetStatus` (`initialSyncStatus.phase`, `bytesPerSecond`…). [P9]
> - Lab chạy trên **MongoDB 9.0.9**, replica set ba node trên một máy; cấu hình mặc định đọc được: `electionTimeoutMillis` 10000, `heartbeatIntervalMillis` 2000, `protocolVersion` 1, `chainingAllowed` true, `writeConcernMajorityJournalDefault` true.

---

## 2. Oplog

### 2.1 Nó là gì

Oplog là một capped collection đặc biệt, `local.oplog.rs`, có trên mọi thành viên, ghi lại lần lượt mọi thao tác **làm thay đổi dữ liệu**. Lệnh ghi không đổi gì hoặc thất bại thì không sinh entry. [P1] Lab: `updateOne` đặt `n: 10` lên tài liệu đang có `n: 10` không để lại entry nào.

Trên primary, tài liệu, các khoá index và entry oplog được ghi trong **cùng một transaction** của storage engine: hoặc tất cả có, hoặc không gì cả. ◇ Đây là lý do oplog dùng được làm WAL logic khi khôi phục ([[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]], mục 6.3).

Mỗi entry mang một **OpTime** = (timestamp, term). Timestamp là kiểu BSON `timestamp` (giây + số thứ tự); term là nhiệm kỳ của primary đã tạo entry. [P8]

### 2.2 Idempotent: ghi kết quả, không ghi phép toán

Tài liệu khẳng định mỗi thao tác trong oplog cho cùng kết quả dù áp dụng một hay nhiều lần. [P1] Lab cho thấy điều đó được thực hiện thế nào:

| Lệnh của client | Entry trong oplog (trường `o`) |
|---|---|
| `$inc: {n: 5}` trên tài liệu có `n: 10` | `{$v: 2, diff: {u: {n: 15}}}` : đặt `n` thành 15 |
| `$push: {tags: "b"}` trên `tags: ["a"]` | `{$v: 2, diff: {stags: {a: true, u1: "b"}}}` : đặt phần tử chỉ số 1 |
| `$currentDate: {d: true}`, `$mul: {n: 3}` | `diff: {u: {n: 30}, i: {d: <thời điểm cụ thể>}}` |
| `updateMany({}, {$set: {flag: true}})` khớp 3 tài liệu | **3 entry** `u`, mỗi entry một `_id` |
| `insertMany` 3 tài liệu | **1 entry** `c` với `applyOps: [i, i, i]` |
| `deleteMany` khớp 2 tài liệu | **1 entry** `c` với `applyOps: [d, d]` |

Ba hệ quả:

- **Mọi thứ không tất định được primary tính trước.** Thời gian hiện tại, kết quả phép cộng, vị trí trong mảng đều thành giá trị cụ thể. Secondary không tính lại gì.
- **Phát lại an toàn.** Sau khi sập, node có thể phát lại một đoạn oplog đã áp dụng một phần mà không sai.
- **Một lệnh có thể thành rất nhiều entry.** `updateMany` trên một triệu tài liệu là một triệu entry; tài liệu nêu rõ đây là trường hợp oplog lớn nhanh mà dữ liệu không lớn theo. [P1]

So với PostgreSQL: WAL là log **vật lý** (thay đổi theo byte trên page), chỉ phát lại được trên bản sao giống hệt về nhị phân. Oplog là log **logic** theo từng tài liệu, gần với logical replication hơn; nhờ vậy các thành viên có thể khác phiên bản trong lúc nâng cấp cuốn chiếu và change stream đọc được trực tiếp. ◇

### 2.3 Kích thước và cửa sổ

- Kích thước mặc định: 5% dung lượng đĩa trống, tối thiểu 990 MB, tối đa 50 GB. [P1] Lab: oplog trên máy thử có trần 2 475 MB.
- **Oplog window** là khoảng thời gian giữa entry mới nhất và cũ nhất. Secondary mất kết nối chỉ bắt kịp lại được nếu quay lại **trong** cửa sổ này. [P1]
- Khác capped collection thường, oplog **được phép vượt kích thước cấu hình** để không xoá mất majority commit point. [P1]
- `storage.oplogMinRetentionHours` giữ entry tối thiểu một số giờ: entry chỉ bị xoá khi oplog đã đầy **và** entry cũ hơn ngưỡng. Mặc định không đặt. [P1]
- Đổi kích thước lúc đang chạy bằng `replSetResizeOplog`. [P1]

---

## 3. Vòng đời một lệnh ghi

![[Database-Mastery/assets/dbm-doc-03-vong-doi-lenh-ghi.svg]]

Phía secondary là một dây chuyền ba khâu [P8]:

1. **OplogFetcher** chạy trên một kết nối riêng, dùng cursor tailable kiểu exhaust có `awaitData` trên sync source, và xếp các lô vào bộ đệm.
2. **OplogWriter** ghi entry vào `oplog.rs` của node, cập nhật `lastWritten` và flush journal.
3. **OplogApplier** áp dụng theo lô, song song: các thao tác trên cùng một tài liệu đi vào cùng một luồng ghi để giữ thứ tự; insert được gom nhóm.

**Sync source** do secondary tự chọn: ưu tiên node có ping thấp nhất trong số các node không chậm quá `maxSyncSourceLagSecs` (mặc định 30 giây); có thể là primary hoặc một secondary khác (*chaining*). [P8]

**Báo cáo tiến độ** đi ngược lại qua `replSetUpdatePosition`, gửi định kỳ mỗi nửa election timeout; heartbeat giữa mọi cặp node chạy mỗi 2 giây. [P8]

> [!tip] Vì sao tách "ghi oplog" khỏi "áp dụng"
> Để một entry an toàn, chỉ cần nó **nằm bền trong oplog của đa số**: node nào lên làm primary cũng sẽ áp dụng nó trước khi nhận ghi mới. Không cần chờ áp dụng vào B-tree dữ liệu. Tách hai khâu cho phép xác nhận `w: "majority"` sớm hơn, với giá là đọc secondary ngay sau đó có thể chưa thấy (vấn đề 8.2).

---

## 4. Bầu chọn và commit point

![[Database-Mastery/assets/dbm-doc-03-oplog-term-commit-point.svg]]

### 4.1 Giao thức pv1

Giao thức nhân bản phiên bản 1 được mô tả là xây trên Raft; OpTime mang term, và không thể có hai primary được bầu trong cùng một term. [P8]

Các luật (phần ◇ là luật Raft nguyên bản theo bài báo của Ongaro và Ousterhout, tôi không đối chiếu được phần tương ứng trong README của MongoDB vì trang bị cắt):

- Ứng viên tăng term và xin phiếu. Mỗi node bỏ tối đa một phiếu cho mỗi term. ◇
- Node chỉ bỏ phiếu cho ứng viên có oplog **không cũ hơn** oplog của mình. ◇ Tài liệu người dùng diễn đạt: một thành viên chỉ thành primary nếu có optime cao nhất trong các thành viên nó nhìn thấy; node đầu tiên nhận được đa số phiếu thành primary. [P2]
- Một primary chỉ nhìn thấy thiểu số thành viên có quyền bầu sẽ **tự hạ xuống** secondary. [P2]

**Vì sao luật "log không cũ hơn" bảo vệ dữ liệu đã commit:** một entry đã commit nằm trên đa số node. Mọi đa số bỏ phiếu đều giao với đa số đó ở ít nhất một node. Node giao đó từ chối ứng viên thiếu entry. Vậy ứng viên thắng cử luôn có mọi entry đã commit.

### 4.2 Các con số mặc định

| Tham số | Giá trị | Nguồn |
|---|---|---|
| `electionTimeoutMillis` | 10 000 ms | [P2], lab |
| Chu kỳ heartbeat | 2 giây | [P2], lab |
| Thời gian failover điển hình | trung vị không quá khoảng 12 giây | [P2] |
| Số thành viên tối đa | 50, trong đó tối đa 7 có quyền bầu | [P2] |
| Chờ trước khi node ưu tiên cao giành lại quyền | election timeout × (thứ hạng ưu tiên + 1) | [P8] |

Lab: `kill -9` primary rồi gửi ngay một insert `w: "majority"` qua driver có retryable writes: lệnh thành công sau **10,3 giây**. Hai lần khác, primary mới xuất hiện sau 8,5 và 9,1 giây.

**Priority** không phải là luật an toàn mà là ưu tiên "cố gắng hết sức": node ưu tiên thấp vẫn có thể làm primary tạm thời; các node tiếp tục gọi bầu cho tới khi node ưu tiên cao nhất khả dụng lên nắm quyền. [P2] Thành viên không có quyền bầu phải có `priority: 0`. [P2]

### 4.3 Khác Raft ở đâu

| | Raft nguyên bản ◇ | MongoDB pv1 |
|---|---|---|
| Hướng dữ liệu | Leader **đẩy** `AppendEntries` | Follower **kéo** bằng cursor [P8] |
| Nguồn sao chép | Luôn là leader | Bất kỳ node nào đủ mới (chaining) [P8] |
| Báo tiến độ | Trả lời của `AppendEntries` | `replSetUpdatePosition` riêng + heartbeat [P8] |
| Ưu tiên | Không có | Priority, takeover [P2][P8] |
| Xác nhận cho client | Sau khi commit | Tuỳ write concern, kể cả trước khi commit (`w: 1`) |

Hàng cuối là khác biệt quan trọng nhất cho người dùng: Raft thuần không có khái niệm "ghi đã xác nhận nhưng chưa commit". MongoDB có, và đó là nguồn gốc của rollback nhìn thấy được.

### 4.4 Majority commit point

Primary nâng commit point khi vị trí `lastWritten` cao nhất mà **đa số** đã đạt (hoặc `lastDurable`, khi majority đòi journal) vượt commit point hiện tại. [P8] Secondary biết commit point qua heartbeat và metadata đi kèm dữ liệu oplog, và chỉ nhận nó nếu commit point cùng term với `lastWritten` của mình. [P8]

Tầng storage dùng điểm này làm **stable timestamp**: đọc `majority` đọc ở mốc đó [P8], checkpoint ổn định cũng lấy mốc đó (DOC-02). Lab: trên replica set khoẻ, `replSetGetStatus.optimes` cho `lastCommittedOpTime`, `readConcernMajorityOpTime`, `writtenOpTime`, `durableOpTime`, `appliedOpTime` bằng nhau.

---

## 5. Write concern, read concern, read preference

Ba núm độc lập, trả lời ba câu hỏi khác nhau.

### 5.1 Write concern: khi nào trả `OK`

`{w, j, wtimeout}` [P3]:

- `w: 1`: primary đã ghi. Dữ liệu **có thể bị rollback** nếu primary hạ xuống trước khi nhân bản.
- `w: "majority"`: *đa số được tính* trong các thành viên mang dữ liệu và có quyền bầu đã ghi bền thay đổi vào oplog cục bộ. Đa số được tính = min(đa số của mọi thành viên có quyền bầu kể cả arbiter, số thành viên mang dữ liệu có quyền bầu). P-S-S cho 2; P-S-A cũng cho 2.
- `j: true`: các node được tính trong `w` phải ghi tới journal trên đĩa. `w: "majority"` ngầm định `j: true` khi `writeConcernMajorityJournalDefault` là true (mặc định).
- `wtimeout`: giới hạn thời gian chờ nhân bản. Hết hạn thì trả lỗi write concern, nhưng MongoDB **không hoàn tác** thay đổi đã thực hiện. Không đặt `wtimeout` với một write concern không thể đạt thì lệnh treo vô hạn.

**Mặc định ngầm** là `w: "majority"`, với ngoại lệ [P3]:

```
nếu (số arbiter > 0) VÀ (số node không phải arbiter ≤ đa số của các node có quyền bầu)
    mặc định = { w: 1 }
ngược lại
    mặc định = { w: "majority" }
```

Cấu hình P-S-A kinh điển (2 node dữ liệu, 1 arbiter, đa số 2) rơi vào nhánh `w: 1`.

### 5.2 Read concern: đọc ở mốc nào

| Mức | Đọc gì | Có thể bị rollback | Ghi chú |
|---|---|---|---|
| `local` (mặc định) | Dữ liệu mới nhất của node được hỏi | Có | |
| `available` | Như `local` | Có | Trên sharded cluster có thể trả tài liệu mồ côi |
| `majority` | Dữ liệu đã được đa số xác nhận, từ ảnh trong RAM tại majority commit point | Không | |
| `linearizable` | Mọi ghi majority hoàn tất trước khi lệnh đọc bắt đầu | Không | Chỉ trên primary; chỉ bảo đảm khi bộ lọc xác định duy nhất một tài liệu; luôn kèm `maxTimeMS` |
| `snapshot` | Dữ liệu majority tại một thời điểm duy nhất | Không | Trong transaction, hoặc `find`/`aggregate`/`distinct` ngoài transaction trên collection không shard |

Nguồn: [P4]. `linearizable` chậm hơn vì primary xác nhận lại với secondary rằng nó vẫn còn là primary có khả năng xác nhận ghi majority. [P4]

Một câu trong tài liệu đáng đọc kỹ: bất kể read concern nào, dữ liệu mới nhất **trên một node** có thể không phản ánh phiên bản mới nhất của hệ thống; trong phân vùng mạng, primary cũ có thể phục vụ dữ liệu cũ **ngay cả với read preference `primary`**. [P4]

### 5.3 Read preference: đọc ở node nào

`primary` (mặc định), `primaryPreferred`, `secondary`, `secondaryPreferred`, `nearest`. Mọi chế độ trừ `primary` có thể trả dữ liệu cũ vì nhân bản là bất đồng bộ. `maxStalenessSeconds` cho client loại các secondary ước lượng chậm quá ngưỡng; ước lượng dựa trên so sánh lần ghi cuối của secondary với của primary. Transaction có lệnh đọc phải dùng `primary`. [P7]

### 5.4 Causal consistency

Trong một *causally consistent session*, driver gắn `afterClusterTime` vào mỗi lệnh đọc; node nhận lệnh **chờ** oplog của mình đạt tới thời điểm đó rồi mới trả lời. [P4] Bảng bảo đảm chính thức [P6]:

| Đọc | Ghi | Đọc được ghi của mình | Đọc đơn điệu | Ghi đơn điệu | Ghi theo sau đọc |
|---|---|---|---|---|---|
| `majority` | `majority` | ✅ | ✅ | ✅ | ✅ |
| `majority` | `w: 1` | | ✅ | | ✅ |
| `local` | `w: 1` | | | | |
| `local` | `majority` | | | ✅ | |

Bảng này tính cho tình huống xấu nhất: phân vùng mạng khiến hai node cùng tin mình là primary trong chốc lát. Chỉ `majority`/`majority` giữ đủ bốn bảo đảm khi đó. [P6]

---

## 6. Rollback

![[Database-Mastery/assets/dbm-doc-03-rollback.svg]]

Rollback xảy ra khi một primary cũ quay lại làm secondary mà mang theo các lệnh ghi chưa node nào khác nhân bản. Nó **không** xảy ra nếu các lệnh ghi đó đã tới được một thành viên còn liên lạc với đa số. [P5]

Cơ chế mặc định là *Recover to a Timestamp*: không giới hạn lượng dữ liệu bị cuộn lùi. [P5] Giới hạn về thời gian: mặc định 24 giờ (`rollbackTimeLimitSecs`), đo từ thao tác chung đầu tiên tới entry cuối của node bị cuộn. [P5] Khi vào trạng thái `ROLLBACK`, mọi thao tác đang chạy của người dùng trên node đó bị huỷ. [P5]

Dữ liệu bị bỏ được ghi ra file BSON tại `<dbpath>/rollback/<collectionUUID>/removed.<timestamp>.bson` nếu `createRollbackDataFiles` bật. Hai ngoại lệ: **xoá tài liệu và drop collection** bị rollback không được ghi ra thư mục này. [P5]

Thứ tự các bước trong hình (cuộn storage về stable timestamp, cắt oplog sau điểm chung, phát lại tới điểm chung) được dựng lại từ thông điệp log của node trong lab ◇; tôi không có mô tả thuật toán chính thức đầy đủ.

---

## 7. Những vấn đề hóc búa

### 7.1 Ghi đã `OK` rồi biến mất

**Hiện tượng.** Client nhận xác nhận; sau một sự cố failover, tài liệu không còn ở đâu.

**Nguyên nhân.** Có hai cơ chế khác nhau, cả hai đều tái hiện được trong lab.

*(a) Rollback.* Ba node; hai secondary bị tắt; primary còn lại nhận hai insert với `w: 1, j: true` (`A2`, `B2`), đều trả `OK`. Primary bị tắt. Hai node kia khởi động, bầu primary mới sau 9,1 giây ở term cao hơn và nhận `C2` với `w: "majority"`. Node cũ khởi động lại: sau khoảng một giây nó là SECONDARY và chỉ còn `base`, `C2`. Thư mục `rollback/` của nó có hai file: một chứa hai tài liệu `A2`, `B2`, một chứa hai entry oplog tương ứng (thư mục con tên `local.oplog.rs`).

*(b) Cửa sổ journal.* Cùng kịch bản nhưng ghi `w: 1` **không** kèm `j: true` và primary bị `kill -9` ngay sau đó: `A`, `B` cũng mất, nhưng **không có file rollback nào**. Giải thích hợp lý nhất: hai entry chưa tới journal trên đĩa (journal sync mỗi 100 ms) nên sau khởi động lại node không còn gì để cuộn lùi. Đây là suy luận từ cơ chế, tôi không kiểm bằng cách đọc journal.

**Hệ thống bảo vệ đến đâu.** Với `w: "majority"` và journal mặc định, một lệnh ghi đã xác nhận nằm bền trên đa số, nên mọi primary tương lai đều có nó. Ngoại lệ: `writeConcernMajorityJournalDefault: false` cộng với việc đa số node cùng sập. [P3][P5]

**Phát hiện.** Thư mục `rollback/` trên các node; trạng thái `ROLLBACK` trong log; `getDefaultRWConcern` để biết mặc định thật (lab trả `w: "majority"`, nguồn `implicit`).

**Xử lý.** Giữ `w: "majority"`. Kiểm tra cấu hình có arbiter: P-S-A âm thầm dùng mặc định `w: 1`. Đặt mặc định tường minh bằng `setDefaultRWConcern` thay vì dựa vào mặc định ngầm.

### 7.2 `w: "majority"` trả `OK` nhưng secondary chưa thấy

**Hiện tượng.** Ghi với majority, đọc lại ngay từ secondary: thỉnh thoảng không thấy tài liệu vừa ghi.

**Nguyên nhân.** Từ 8.0, xác nhận majority đến khi đa số đã **ghi bền entry vào oplog**; việc **áp dụng** vào dữ liệu diễn ra sau, bất đồng bộ. Tài liệu nói thẳng: truy vấn secondary ngay sau xác nhận có thể chưa thấy thay đổi. [P3]

**Đo (lab, 300 lần mỗi kiểu, đọc với read preference `secondary`):**

| Cách ghi rồi đọc | Số lần đọc không thấy |
|---|---|
| `w: 1`, đọc secondary ngay | 280 / 300 |
| `w: "majority"`, đọc secondary ngay, không session | 65 / 300 |
| `w: "majority"` + đọc `majority` trong causally consistent session | 0 / 300 |

**Xử lý.** Cần đọc được ghi của mình từ secondary thì dùng causally consistent session: driver gửi `afterClusterTime`, secondary chờ tới mốc đó. Giá là độ trễ của lệnh đọc bằng độ trễ nhân bản. Không cần thì đọc primary.

### 7.3 `WriteConcernTimeout` không có nghĩa là ghi thất bại

**Hiện tượng.** Lệnh ghi trả lỗi mã 64. Ứng dụng coi là thất bại và ghi lại, hoặc báo lỗi cho người dùng. Về sau dữ liệu "thất bại" đó vẫn nằm trong database.

**Nguyên nhân.** Lệnh ghi có hai giai đoạn: thực hiện trên primary, rồi chờ nhân bản. `wtimeout` chỉ giới hạn giai đoạn hai, và hết hạn **không hoàn tác** giai đoạn một. [P3]

**Đo (lab).** Hai secondary bị đóng băng. Insert `A` với `w: "majority", wtimeout: 2000` trả lỗi 64 `WriteConcernTimeout`. Ngay sau đó trên primary: đọc `local` **thấy** `A`; đọc `majority` **không thấy**. Khi các node được nối lại, `A` có mặt trên primary mới: lệnh ghi "lỗi" rốt cuộc đã commit.

Kết cục của một lệnh ghi bị timeout vì thế là **chưa xác định**: nó có thể commit về sau (nếu entry kịp tới đa số) hoặc bị rollback (nếu primary mất quyền trước đó).

**Xử lý.** Thiết kế lệnh ghi idempotent: `_id` do client sinh (insert lần hai đụng unique index), hoặc upsert theo khoá nghiệp vụ. Coi timeout là "không biết", rồi đọc lại bằng `majority` để phân xử. Không tự động đảo ngược.

### 7.4 Primary cũ vẫn trả lời đọc

**Hiện tượng.** Trong vài giây quanh một phân vùng mạng, hai client đọc cùng một khoá từ "primary" nhận hai giá trị khác nhau.

**Nguyên nhân.** Primary bị cô lập chỉ tự hạ khi nhận ra mình không còn thấy đa số. Trước lúc đó nó vẫn phục vụ đọc `local` và nhận ghi `w: 1`. Phía bên kia, đa số bầu primary mới sau election timeout. Hai cửa sổ này có thể chồng nhau. Tài liệu xác nhận primary cũ có thể phục vụ dữ liệu cũ ngay cả với read preference `primary`. [P4]

**Đo (lab).** Sau khi hai secondary bị đóng băng, primary còn tự nhận là primary thêm **7,9 giây** (tính từ lần ghi `w: 1` cuối) rồi mới hạ xuống.

**Xử lý.** Đọc phải tuyệt đối mới: `linearizable` (chỉ trên primary, theo một tài liệu duy nhất, kèm `maxTimeMS`). [P4] Đọc cần bền nhưng chấp nhận trễ: `majority`. Phần lớn đọc nghiệp vụ: chấp nhận `local` và hiểu rõ cửa sổ này.

### 7.5 Một lệnh, một triệu entry: lag và rơi khỏi oplog

**Hiện tượng.** Một job `updateMany` hoặc xoá hàng loạt chạy xong trên primary trong vài phút; replica lag tăng tới hàng chục phút; một secondary chuyển sang `RECOVERING` và không tự bắt kịp.

**Nguyên nhân.** Mỗi tài liệu bị sửa là một entry oplog riêng để giữ tính idempotent. [P1] Lab: `updateMany` khớp 3 tài liệu sinh 3 entry. Oplog là vòng tròn có kích thước cố định; cửa sổ thời gian của nó co lại khi tốc độ ghi tăng. Secondary nào chậm hơn cửa sổ sẽ không tìm thấy điểm nối tiếp trong oplog của sync source và phải **initial sync** lại từ đầu. [P1]

**Chi tiết dễ bỏ sót.** Oplog chỉ tự giãn để bảo vệ majority commit point [P1], không giãn để chờ một secondary chậm nằm ngoài đa số.

**Phát hiện.** `rs.printReplicationInfo()` cho cửa sổ oplog; `rs.printSecondaryReplicationInfo()` cho lag; cảnh báo khi cửa sổ nhỏ hơn thời gian bảo trì dài nhất dự kiến.

**Xử lý.** Chia job thành lô nhỏ có nghỉ, quan sát lag giữa các lô. Dùng `w: "majority"` cho từng lô để chính job bị ghìm theo tốc độ nhân bản. Tăng oplog (`replSetResizeOplog`) và đặt `oplogMinRetentionHours` cho khớp cửa sổ bảo trì.

### 7.6 Arbiter: rẻ lúc mua, đắt lúc sự cố

**Hiện tượng.** Cấu hình P-S-A. Secondary hỏng. Mọi lệnh ghi `w: "majority"` treo, dù primary vẫn sống và vẫn là primary.

**Nguyên nhân.** Arbiter có phiếu bầu nhưng không có dữ liệu. Primary và arbiter là đa số **phiếu**, nên primary giữ được ghế. Nhưng đa số được tính cho write concern là 2 thành viên **mang dữ liệu** [P3], mà chỉ còn một. Commit point đứng yên; đọc `majority` trả dữ liệu ngày càng cũ; và theo DOC-02, lịch sử bị ghim nên cache chịu áp lực tăng dần.

Đây cũng là lý do công thức mặc định ngầm rơi về `w: 1` cho P-S-A [P3]: để hệ thống không treo, đổi lại rủi ro rollback của mục 7.1.

**Xử lý.** Ưu tiên ba node mang dữ liệu. Nếu buộc phải dùng arbiter, quyết định tường minh giữa "treo khi mất một node dữ liệu" và "có thể mất ghi khi failover", rồi đặt write concern mặc định cho đúng lựa chọn đó.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> Chạy ngày 2026-12-23 trên **MongoDB 9.0.9** (bản conda-forge), replica set `rs1` ba node ở cổng 27021–27023 trên cùng một máy, PyMongo 4.20.3. "Phân vùng mạng" được mô phỏng bằng `kill -9` hoặc `SIGSTOP`/`SIGCONT` lên tiến trình `mongod`, không phải bằng tường lửa.

### Lab 1 — Đọc oplog

```python
t0 = client.admin.command("hello")["lastWrite"]["opTime"]["ts"]
db.o.insert_many([{"_id": i, "n": 10, "tags": ["a"]} for i in range(3)])
db.o.update_one({"_id": 0}, {"$inc": {"n": 5}})
db.o.update_one({"_id": 0}, {"$push": {"tags": "b"}})
db.o.update_many({}, {"$set": {"flag": True}})
db.o.update_one({"_id": 1}, {"$set": {"n": 10}})          # không đổi gì → không có entry
for e in client.local["oplog.rs"].find({"ts": {"$gt": t0}, "op": {"$ne": "n"}}).sort("$natural", 1):
    print(e["op"], e["ns"], e.get("o2"), e["o"])
```

### Lab 2 — Đọc secondary sau khi ghi

```python
sec = MongoClient(URI, readPreference="secondary")
miss = 0
for i in range(300):
    db.get_collection("s3", write_concern=WriteConcern(w="majority")).insert_one({"_id": i})
    miss += sec.lab03.s3.find_one({"_id": i}) is None
# 65/300 trong lần chạy của tôi; với w=1 là 280/300

with sec.start_session(causal_consistency=True) as s:
    col = sec.lab03.get_collection("s2", write_concern=WriteConcern(w="majority"),
                                   read_concern=ReadConcern("majority"))
    # insert_one(..., session=s) rồi find_one(..., session=s): 0/300
```

### Lab 3 — Timeout không phải thất bại

```bash
kill -STOP <pid secondary 1> <pid secondary 2>
```

```python
d = MongoClient("mongodb://127.0.0.1:<cổng primary>", directConnection=True)
d.lab03.get_collection("m", write_concern=WriteConcern(w="majority", wtimeout=2000)).insert_one({"_id": "A"})
# WriteConcernError code 64 WriteConcernTimeout
d.lab03.m.find_one({"_id": "A"})                                                  # thấy
d.lab03.get_collection("m", read_concern=ReadConcern("majority")).find_one({"_id": "A"})   # None
```

### Lab 4 — Failover và rollback

```bash
kill -9 <pid primary>          # đo thời gian tới khi insert w:majority qua driver thành công: 10,3 s
```

Kịch bản rollback: `kill -9` hai secondary → trên primary insert `A2`, `B2` với `w=1, j=True` → chờ 1 giây, `kill -9` primary → khởi động hai node kia, chờ có primary, insert `C2` với `w="majority"` → khởi động node cũ → liệt kê `<dbpath>/rollback/*/*` và giải mã bằng `bson.decode_all`.

> [!warning] Một lần thử hỏng đáng ghi lại
> Lần đầu tôi mô phỏng phân vùng bằng `SIGSTOP` lên hai secondary rồi sau đó `SIGSTOP` primary và `SIGCONT` hai node kia. Rollback **không** xảy ra: primary mới có cả hai tài liệu "bị cô lập". Lý do khả dĩ: dữ liệu oplog đã nằm trong bộ đệm socket của các tiến trình bị đóng băng (fetcher dùng cursor exhaust nên sync source cứ gửi), và được đọc ngay khi chúng chạy lại. Trong lần đó, bầu chọn sau khi rã băng mất 20,9 giây. Bài học: `SIGSTOP` không tương đương với đứt mạng.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Oplog ghi lại lệnh mà client gửi"
> Nó ghi **kết quả** theo từng tài liệu ở dạng idempotent. `$inc` thành "đặt giá trị", `updateMany` thành nhiều entry. [P1]

> [!question]- "Primary đẩy dữ liệu cho secondary"
> Secondary kéo, từ một sync source tự chọn, có thể là secondary khác. [P8]

> [!question]- "`w: majority` nghĩa là đa số node đã có dữ liệu để đọc"
> Từ 8.0 nó nghĩa là đa số đã ghi bền entry oplog. Áp dụng vào dữ liệu diễn ra sau. [P3]

> [!question]- "Lỗi write concern nghĩa là lệnh ghi đã bị huỷ"
> Thay đổi trên primary không bị hoàn tác khi `wtimeout` hết hạn. Kết cục chưa xác định. [P3]

> [!question]- "Đọc từ primary luôn là dữ liệu mới nhất"
> Trong phân vùng mạng, primary cũ có thể trả dữ liệu cũ trước khi nó tự hạ. Chỉ `linearizable` loại trừ điều này. [P4]

> [!question]- "Arbiter giúp có đa số nên an toàn như ba node"
> Arbiter cho đa số phiếu bầu, không cho đa số dữ liệu. Mất một node dữ liệu là `w: "majority"` không đạt được. [P3]

> [!question]- "Rollback luôn giữ lại dữ liệu trong thư mục rollback"
> Thao tác xoá tài liệu và drop collection bị rollback không được ghi ra đó. [P5]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Replica set 5 node có quyền bầu, trong đó 1 arbiter. `w: "majority"` cần mấy node mang dữ liệu xác nhận? Mặc định ngầm là gì?
> Đa số của 5 phiếu là 3; số node mang dữ liệu có quyền bầu là 4; đa số được tính = min(3, 4) = 3. Mặc định ngầm: số node không phải arbiter (4) > đa số (3) nên là `w: "majority"`.

> [!question]- Câu 2. Vì sao secondary có oplog ngắn hơn không thể thắng cử khi các node đầy đủ hơn còn bỏ phiếu?
> Node chỉ bỏ phiếu cho ứng viên có oplog không cũ hơn mình. Các node đầy đủ hơn sẽ từ chối, và ứng viên không gom đủ đa số.

> [!question]- Câu 3. Client ghi `w: 1`, nhận OK, rồi đọc `readConcern: "majority"` trên chính primary và không thấy. Có lỗi không?
> Không. Đọc majority trả dữ liệu tại majority commit point; entry vừa ghi chưa được đa số ghi bền nên chưa qua điểm đó.

> [!question]- Câu 4. `updateMany` sửa 2 triệu tài liệu trong 4 phút; oplog window bình thường là 6 giờ. Rủi ro là gì?
> 2 triệu entry dồn vào oplog trong 4 phút làm cửa sổ co mạnh trong thời gian đó. Secondary đang lag hoặc đang bảo trì có thể rơi khỏi cửa sổ và phải initial sync. Chia lô và ghìm bằng `w: "majority"`.

> [!question]- Câu 5. Insert với `_id` do client sinh, `w: "majority", wtimeout: 5000`, nhận lỗi 64. Làm gì tiếp?
> Coi kết cục là chưa biết. Thử lại đúng lệnh đó với cùng `_id`: nếu lần trước rốt cuộc đã commit, lần này nhận lỗi trùng khoá (tức là đã có); nếu chưa, lần này ghi mới. Hoặc đọc lại bằng `majority`.

> [!question]- Câu 6. Vì sao tổ hợp đọc `majority` + ghi `w: 1` không bảo đảm "đọc được ghi của mình"?
> Ghi `w: 1` có thể bị rollback, hoặc chưa qua commit point lúc đọc; đọc majority chỉ thấy dữ liệu đã commit. Trong tình huống hai primary, ghi `w: 1` lên primary cũ không bao giờ được đa số thấy.

> [!question]- Câu 7. Sau rollback, một tài liệu bị **xoá** trên primary cũ (lệnh xoá chưa nhân bản) ở trạng thái nào?
> Lệnh xoá bị cuộn lùi, nên tài liệu "sống lại" trên node đó, khớp với đa số. Không có gì được ghi vào thư mục rollback cho thao tác xoá.

---

## 11. Checklist thực hành

- [ ] Chạy `db.adminCommand({getDefaultRWConcern: 1})` và biết mặc định là ngầm hay tường minh; có arbiter thì đã kiểm công thức.
- [ ] Dữ liệu không được mất dùng `w: "majority"`; `writeConcernMajorityJournalDefault` giữ true.
- [ ] Mọi lệnh ghi quan trọng idempotent (`_id` do client sinh hoặc upsert theo khoá nghiệp vụ) và ứng dụng coi timeout là "chưa biết".
- [ ] Biết đường đọc nào đi secondary; đường nào cần đọc được ghi của mình thì dùng causally consistent session.
- [ ] Theo dõi oplog window và replica lag; cửa sổ lớn hơn thời gian bảo trì dài nhất.
- [ ] Job ghi hàng loạt chia lô và ghìm theo lag.
- [ ] Có cảnh báo khi thư mục `rollback/` xuất hiện file mới, và có quy trình xem xét chúng.
- [ ] Ứng dụng chịu được khoảng 10–12 giây không có primary: timeout của driver và retryable writes đã được thử bằng cách tắt primary thật.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]] · các bài tiếp theo theo mã: DOC-04 Sharding, DOC-05 Index và aggregation, DOC-06 Transaction.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Oplog là capped collection `local.oplog.rs`; idempotent; kích thước mặc định; oplog window; vượt kích thước để giữ commit point; `oplogMinRetentionHours`; multi-update thành nhiều thao tác; `replSetResizeOplog` | P1 |
| `electionTimeoutMillis` 10 s; heartbeat 2 s; failover trung vị khoảng 12 s; 50 thành viên, 7 có quyền bầu; priority; primary thấy thiểu số thì hạ xuống; điều kiện optime cao nhất | P2 |
| Ý nghĩa `w`, `j`, `wtimeout`; đa số được tính; xác nhận majority từ 8.0; mặc định ngầm và công thức arbiter; timeout không hoàn tác | P3 |
| Năm mức read concern và điều kiện của `linearizable`, `snapshot`; primary cũ có thể trả dữ liệu cũ; `afterClusterTime` | P4 |
| Điều kiện rollback; file rollback và ngoại lệ; 24 giờ; Recover to a Timestamp không giới hạn kích thước; huỷ thao tác khi vào ROLLBACK; mặc định majority từ 5.0 | P5 |
| Bảng bốn bảo đảm nhân quả; kịch bản hai primary | P6 |
| Năm chế độ read preference; `maxStalenessSeconds`; transaction phải dùng primary | P7 |
| OplogFetcher, OplogWriter, OplogApplier; chọn sync source và `maxSyncSourceLagSecs`; `replSetUpdatePosition`; cách primary và secondary nâng commit point; pv1 xây trên Raft; priority takeover; majority read dùng stable timestamp | P8 |
| 9.0 GA, 9.0.10, trường initial sync mới | P9 |
| Hình dạng entry oplog; 65/300 và 280/300; lỗi 64 kèm đọc local/majority; 7,9 s; 10,3 s, 8,5 s, 9,1 s; file rollback; mặc định cấu hình; trần oplog 2 475 MB | Tôi chạy trực tiếp trên MongoDB 9.0.9 ngày 2026-12-23 |
| ◇ Luật một phiếu mỗi term và luật so log khi bỏ phiếu; dữ liệu và oplog ghi cùng một transaction storage; so sánh với WAL và logical replication của PostgreSQL; thứ tự chi tiết các bước rollback | Luật Raft theo bài báo *In Search of an Understandable Consensus Algorithm* (Ongaro, Ousterhout, 2014) và kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **P1** — MongoDB Manual, *Replica Set Oplog*: https://www.mongodb.com/docs/manual/core/replica-set-oplog/
- **P2** — MongoDB Manual, *Replica Set Elections*: https://www.mongodb.com/docs/manual/core/replica-set-elections/
- **P3** — MongoDB Manual, *Write Concern*: https://www.mongodb.com/docs/manual/reference/write-concern/
- **P4** — MongoDB Manual, *Read Concern*: https://www.mongodb.com/docs/manual/reference/read-concern/
- **P5** — MongoDB Manual, *Rollbacks During Replica Set Failover*: https://www.mongodb.com/docs/manual/core/replica-set-rollbacks/
- **P6** — MongoDB Manual, *Causal Consistency and Read and Write Concerns*: https://www.mongodb.com/docs/manual/core/causal-consistency-read-write-concerns/
- **P7** — MongoDB Manual, *Read Preference*: https://www.mongodb.com/docs/manual/core/read-preference/
- **P8** — Mã nguồn MongoDB, *Replication Internals* (README): https://github.com/mongodb/mongo/blob/master/src/mongo/db/repl/README.md
- **P9** — MongoDB Manual, *Release Notes for MongoDB 9.0*: https://www.mongodb.com/docs/manual/release-notes/9.0/
- Bài báo (trích theo tên, không mở trong đợt này): Ongaro, Ousterhout, *In Search of an Understandable Consensus Algorithm*, USENIX ATC 2014.

> Lưu ý trung thực: (1) README về replication dài gần 200 000 ký tự; công cụ đọc của tôi chỉ lấy được nửa đầu (bản lưu ngày 2026-10-23, nhánh master chứ không phải nhánh 9.0), nên phần bầu chọn chi tiết, rollback và oplog hole **không** được đối chiếu; các luật bầu chọn đánh dấu ◇ là luật Raft nguyên bản. (2) Trang read preference không nêu con số tối thiểu của `maxStalenessSeconds` hay mặc định `localThresholdMS`, nên bài không nêu. (3) Mọi "phân vùng mạng" trong lab là mô phỏng bằng tín hiệu tiến trình trên một máy; thời gian bầu chọn thực tế phụ thuộc mạng. (4) Giải thích ở 7.1(b) và ở ghi chú `SIGSTOP` là suy luận từ cơ chế, không phải điều đã được chứng minh. (5) Con số 65/300 phụ thuộc mạnh vào tải và phần cứng; ý nghĩa của nó là "khác 0".

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|DOC-02 MongoDB: WiredTiger internals]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|DOC-04 MongoDB: sharding]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|KV-04 Redis: replication, Sentinel và Cluster]] · [[Database-Mastery/06-Document/DOC-06-MongoDB-Transaction-Da-Tai-Lieu|DOC-06 MongoDB: transaction đa tài liệu]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
