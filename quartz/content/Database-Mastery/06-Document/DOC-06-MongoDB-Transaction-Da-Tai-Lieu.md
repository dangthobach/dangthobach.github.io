---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, mongodb, transaction, snapshot-isolation, write-conflict, write-skew, retry, oplog, learning]
aliases: [MongoDB transaction, multi-document transaction, WriteConflict, TransientTransactionError, withTransaction, MongoDB snapshot isolation]
---

# DOC-06 — MongoDB: transaction đa tài liệu

> **Bài này dành cho ai?** Bạn quen `@Transactional` trên PostgreSQL và định dùng transaction MongoDB theo cùng trực giác. Bài này chỉ ra chỗ trực giác đó sai: xung đột không chờ, giới hạn thời gian và cache rất chặt, và retry là một phần của hợp đồng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Document. Bài trước: [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Snapshot của một transaction được giữ ở đâu, người ngoài thấy gì trước commit?
> 2. Hai transaction ghi cùng một tài liệu thì bên nào thua, sau bao lâu?
> 3. Snapshot isolation để lọt dị thường nào, và chặn nó thế nào khi không có `SELECT FOR UPDATE`?
> 4. `TransientTransactionError` và `UnknownTransactionCommitResult` đòi hai cách retry khác nhau ra sao?
> 5. Những giới hạn nào abort transaction, và cái nào retry vô ích?
> 6. Khi nào không nên dùng transaction?

> [!summary] TL;DR
> 1. Ghi trên **một** tài liệu đã nguyên tử. Transaction chỉ cần khi bất biến trải trên nhiều tài liệu.
> 2. `snapshot` read concern + commit `w: majority` cho snapshot isolation trên dữ liệu đã majority commit.
> 3. Xung đột ghi giữa các transaction: **bên ghi sau bị abort ngay**, không xếp hàng.
> 4. Ghi ngoài transaction đụng tài liệu đang bị transaction giữ thì **phải chờ** tới khi nó kết thúc.
> 5. **Write skew vẫn xảy ra**; chặn bằng cách ép hai bên ghi chung một tài liệu.
> 6. Mặc định: chờ lock 5 ms, sống tối đa 60 giây, và bị abort nếu ghim quá nhiều cache.
> 7. Phải retry: cả transaction cho lỗi tạm thời, riêng commit cho kết quả commit không rõ. Callback phải idempotent.
> 8. Trên document nóng, transaction đọc-rồi-ghi trong lab chậm hơn `$inc` nguyên tử khoảng 5 lần.

---

## 0. Ẩn dụ: sửa bản photo hồ sơ

Mỗi người nhận một bản photo của tủ hồ sơ tại cùng một thời điểm (snapshot). Muốn sửa tờ nào phải **đặt thẻ** lên tờ gốc. Tờ đã có thẻ của người khác, hoặc đã bị thay sau lúc bạn photo, thì bạn không được xếp hàng: bạn huỷ việc và photo lại từ đầu. Còn hai người sửa **hai tờ khác nhau** dựa trên cùng bản photo thì không ai cản, kể cả khi hai sửa đổi cộng lại phá một quy tắc.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - MongoDB hiện hành: **9.0** (GA 2026-09-28; 9.0.10 ngày 2026-12-16). [S8]
> - Transaction: replica set cần FCV ≥ 4.0, sharded cluster ≥ 4.2; primary phải dùng WiredTiger. [S1]
> - Từ 5.0 write concern mặc định của transaction là `w: "majority"` (chú ý ngoại lệ khi có arbiter). [S1]
> - 6.2+: transaction quá lớn so với cache trả `TransactionTooLargeForCache`. [S3]
> - 9.0: trần `maxConcurrentMultiDocumentTransactions` 10 000, vượt thì `TooManyOpenTransactions`. [S8]
> - Lab chạy trên **MongoDB 9.0.9**, replica set **một node**, cache 256 MB, PyMongo 4.20.3.

---

## 2. Mô hình và vòng đời

![[Database-Mastery/assets/dbm-doc-06-vong-doi-va-oplog.svg]]

Transaction gắn với một **session**; mỗi session tối đa một transaction mở, session kết thúc thì transaction bị abort. Mọi thao tác phải được truyền session đó. [S1] Quên truyền `session` là lỗi nguy hiểm vì im lặng: lệnh đó chạy **ngoài** transaction, không rollback theo, và đọc không theo snapshot.

Đọc trong transaction phải dùng read preference `primary`, mọi thao tác đi tới cùng một member. Write concern không đặt trên từng lệnh mà đặt cho transaction, áp dụng lúc commit. [S1]

### 2.1 Read concern

| Mức | Bảo đảm |
|---|---|
| `local` | Dữ liệu mới nhất trên node, có thể bị rollback; trên sharded cluster không có snapshot chung [S1] |
| `majority` | Dữ liệu majority-committed, **chỉ khi** commit bằng `w: majority`; không có snapshot chung xuyên shard [S1] |
| `snapshot` | Ảnh tại một thời điểm của dữ liệu majority-committed, đồng bộ xuyên shard, **chỉ khi** commit `w: majority` [S1][S4] |

Điểm dễ bỏ qua: bảo đảm của `snapshot` gắn với write concern của **commit**. Commit `w: 1` thì không còn bảo đảm đó, và transaction có thể bị rollback khi failover (xem [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]]). [S1]

### 2.2 Trước và sau commit

Trước commit, thay đổi không nhìn thấy từ ngoài; abort thì bỏ hết. [S1] Các phiên bản chưa commit nằm trong update chain trong cache WiredTiger (xem [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]]).

Oplog: transaction nhỏ trong lab (insert, update, delete, insert) sinh **một** entry `op: "c"` trên `admin.$cmd` chứa `applyOps` bốn thao tác. Server ghi nhiều entry khi cần; giới hạn 16 MB chỉ còn áp cho từng entry. [S2] Lab với ba tài liệu 7 MB: entry đầu khoảng 14,7 MB có `partialTxn: true` (gồm cả thao tác tạo collection và hai insert), entry sau khoảng 7,3 MB có `count: 4` và `prevOpTime` trỏ về entry đầu.

Trên sharded cluster, transaction nhiều shard đi qua hai pha (entry `prepare` rồi `commitTransaction`), đã phân tích ở [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding]]. Một chi tiết: đọc `local` có thể thấy phần ghi ở shard A mà chưa thấy phần ở shard B. [S1]

---

## 3. Snapshot isolation và xung đột

![[Database-Mastery/assets/dbm-doc-06-conflict-va-write-skew.svg]]

### 3.1 Đọc ổn định

Lab: transaction đọc `v = 100`; một lệnh ngoài đổi thành 200; transaction đọc lại vẫn thấy **100**. Tài liệu cảnh báo hệ quả: trong transaction bạn có thể đọc ra tài liệu đã bị người khác xoá. [S2]

### 3.2 Bốn kiểu va chạm, đo được

| Tình huống | Kết quả lab |
|---|---|
| Ngoài sửa trước, transaction (đã mở snapshot) sửa sau | 112 `WriteConflict`, nhãn Transient, sau 4,7 ms |
| Transaction T2 sửa tài liệu T1 đang giữ | T2 nhận 112 sau 0,9 ms, **không chờ** |
| Lệnh ngoài sửa tài liệu T1 đang giữ | **Bị chặn**; T1 commit sau 2 giây thì lệnh ngoài chạy xong sau 2 005 ms |
| Hai transaction sửa hai tài liệu khác nhau | Cả hai commit |

Hai dòng đầu khớp mô tả trong tài liệu: ghi từ ngoài làm transaction sau đó sửa cùng tài liệu bị abort; ngược lại lệnh ngoài chờ transaction kết thúc. [S2]

**So với PostgreSQL.** Ở Repeatable Read, PostgreSQL cho bên sau **chờ** người ghi trước; nếu người đó rollback thì đi tiếp, nếu commit thì báo lỗi serialize. [S7] MongoDB không chờ giữa hai transaction: abort ngay, kể cả khi người kia sau đó rollback. Hệ quả là dưới tranh chấp cao, PostgreSQL biến xung đột thành hàng đợi, MongoDB biến nó thành vòng retry.

### 3.3 Write skew

Quy tắc: luôn còn ít nhất một bác sĩ trực. Hai transaction cùng đếm thấy 2, mỗi bên tắt một người **khác nhau**. Lab: cả hai commit, còn **0** người trực, không lỗi nào. Hai tập ghi không giao nhau thì không có gì để xung đột.

PostgreSQL ở Repeatable Read cũng để lọt, nhưng có mức `SERIALIZABLE` phát hiện được. [S7] Tài liệu transaction MongoDB tôi đọc chỉ nêu ba read concern `local`, `majority`, `snapshot`, không có mức serializable cho transaction. [S1]

**Cách chặn.** Biến xung đột logic thành xung đột vật lý:

1. **Tài liệu gác.** Cả hai `$inc` một tài liệu đại diện cho bất biến (ca trực) trong cùng transaction. Lab: bên thứ hai nhận 112.
2. **Đưa bất biến vào một tài liệu.** `{_id: ca, onCall: ["a","b"]}` và update có điều kiện `onCall.1: {$exists: true}`; không cần transaction.
3. **Khoá tài liệu đã đọc** bằng `findOneAndUpdate` gán một giá trị mới (tài liệu gợi ý `lockId: ObjectId()`), tương tự `SELECT FOR UPDATE`. [S2] Phải thật sự làm tài liệu thay đổi.

---

## 4. Retry: một phần của hợp đồng

Hai nhãn lỗi, hai phạm vi retry khác nhau [S3]:

| Nhãn | Ý nghĩa | Retry cái gì |
|---|---|---|
| `TransientTransactionError` | Transaction không thành, lỗi có thể thoáng qua (write conflict, step-down…) | **Cả transaction**, từ đầu |
| `UnknownTransactionCommitResult` | Không biết commit đã xảy ra chưa | **Chỉ lệnh commit** |

Lệnh ghi riêng lẻ trong transaction không retry được dù bật `retryWrites`; commit thì là retryable write. [S3] Nhầm hai loại rất đắt: chạy lại cả transaction khi commit thực ra đã thành công sẽ áp thay đổi hai lần.

**Callback API** (`withTransaction`) tự làm cả hai; **Core API** thì không làm gì hộ bạn. [S3] Với PyMongo, vòng retry dừng sau 120 giây và không cấu hình được; callback có thể chạy nhiều lần; `ClientSession` không thread-safe. [S5] ◇ Spring Data MongoDB với `@Transactional` và `MongoTransactionManager` đi theo đường Core API, nên cần tự thêm retry theo nhãn; hãy kiểm tra phiên bản bạn dùng.

```java
// Khung cho driver Java: callback phải chạy lại được
try (ClientSession s = client.startSession()) {
    s.withTransaction(() -> {
        transfer(s, from, to, amount);   // mọi lệnh đều nhận s
        return null;
    }, TransactionOptions.builder()
          .readConcern(ReadConcern.SNAPSHOT)
          .writeConcern(WriteConcern.MAJORITY).build());
}
// Gửi email, gọi API, phát message: làm SAU khi trả về (hoặc qua outbox)
```

(Đoạn Java minh hoạ, chưa chạy. ◇)

---

## 5. Các giới hạn

![[Database-Mastery/assets/dbm-doc-06-cac-ly-do-abort.svg]]

| Giới hạn | Mặc định | Nguồn |
|---|---|---|
| Thời gian sống (`transactionLifetimeLimitSeconds`) | dưới 60 giây; tiến trình dọn định kỳ abort | [S2] |
| Chờ lock (`maxTransactionLockRequestTimeoutMillis`) | 5 ms | [S2] |
| Quá lớn so với cache (`transactionTooLargeForCacheThreshold`) | 0,75 cache, không retry phía server | [S3] |
| Kích thước mỗi oplog entry | 16 MB (tổng không còn giới hạn 16 MB) | [S2] |
| Transaction đồng thời (9.0) | 10 000 | [S8] |

Cấm trong transaction: ghi capped collection, đọc ghi `config`/`admin`/`local`, ghi `system.*`, `explain`, thao tác song song trong một transaction; không tạo collection mới trong transaction ghi xuyên shard. [S1]

---

## 6. Những vấn đề hóc búa

### 6.1 Tài liệu nóng: bão retry

**Hiện tượng.** Thêm thread thì throughput không tăng, CPU tăng, log đầy write conflict.

**Nguyên nhân.** Bên thua abort ngay và chạy lại toàn bộ, lại đụng người đang giữ. Công việc bỏ đi tăng theo mức tranh chấp.

**Đo (lab).** 8 thread, mỗi thread 200 lần cộng 1 vào cùng một tài liệu:

| Cách | Kết quả | Số lần chạy callback | Thời gian |
|---|---|---|---|
| `withTransaction` đọc rồi ghi | 1 600 | **3 090** | 3,61 s |
| `update $inc` nguyên tử, `w: majority` | 1 600 | không có | 0,71 s |

Gần một nửa số lần chạy bị vứt bỏ. `serverStatus` cuối toàn bộ lab: 3 103 bắt đầu, 1 607 commit, 1 496 abort.

**Phát hiện.** `serverStatus().transactions.totalAborted`; đếm số lần vào callback trong ứng dụng; `writeConflicts` trong slow log.

**Xử lý.** Dùng toán tử nguyên tử (`$inc`, update có điều kiện); tách bộ đếm thành nhiều shard logic; xếp hàng theo khoá ở ứng dụng. Nếu giữ transaction, đặt thao tác lên tài liệu nóng **cuối cùng** để thời gian giữ nó ngắn nhất, đổi lại công bỏ đi khi thua lớn hơn.

### 6.2 Write skew im lặng

**Hiện tượng.** Tồn kho âm, vượt hạn mức, hai lịch trùng phòng, dù mọi thao tác đều "trong transaction".

**Nguyên nhân.** Snapshot isolation chỉ phát hiện ghi-ghi trên cùng tài liệu (mục 3.3). Kiểm tra bằng `find` hoặc đếm không khoá gì.

**Phát hiện.** Không có lỗi để bắt. Phải có truy vấn kiểm bất biến định kỳ và kiểm thử đồng thời chủ động.

**Xử lý.** Tài liệu gác, gộp bất biến vào một tài liệu, hoặc unique index làm trọng tài (ví dụ `{room, slot}`).

### 6.3 Transaction lớn: chết và chết lại

**Hiện tượng.** Job `updateMany` trong transaction chạy lâu rồi lỗi; retry lại lỗi y hệt.

**Nguyên nhân.** Mọi phiên bản chưa commit phải ở trong cache. Khi transaction ghim quá nhiều, WiredTiger abort nó.

**Đo (lab).** 12 000 tài liệu 20 KB, cache 256 MB, mỗi vòng sửa toàn bộ. Vòng đầu xong (12 000 tài liệu); ở vòng sau, sau 8,8 giây, lỗi **112 `WriteConflict`** với lý do *Transaction has the oldest pinned transaction ID*, **không** phải `TransactionTooLargeForCache`, và mang nhãn Transient. Tài liệu mô tả cả hai đường này. [S2][S3] Hệ quả: `withTransaction` sẽ coi lỗi này là thử lại được và lặp cho tới hết 120 giây.

**Phát hiện.** Thông báo lỗi chứa *oldest pinned*; chỉ số eviction và cache dirty.

**Xử lý.** Chia lô nhỏ, mỗi lô một transaction, thiết kế job idempotent và tiếp tục được từ điểm dừng. Giới hạn số lần retry của riêng bạn. Đừng tăng cache để cứu một transaction thiết kế sai.

### 6.4 DDL chen giữa: hàng đợi lock

**Hiện tượng.** Đang tạo index thì mọi transaction mới trên collection lỗi `LockTimeout`, và cả lệnh ghi thường cũng đứng.

**Nguyên nhân.** DDL cần lock độc quyền, chờ transaction đang chạy; mọi thứ đến sau xếp sau DDL đang chờ. Transaction mới chỉ đợi 5 ms rồi abort; thao tác thường bị chặn tới `maxTimeMS`. [S2]

**Đo (lab).** T1 đang giữ collection, gọi `createIndex`: transaction mới lỗi mã **24** sau 9,9 ms; một `insert` thường vẫn bị chặn (chờ 1 506 ms) cho tới khi T1 commit; `createIndex` mất 2 659 ms.

**Xử lý.** Giữ transaction ngắn; chạy DDL ngoài giờ tải; đặt `maxTimeMS` cho lệnh ghi thường; retry có backoff cho mã 24. Tăng `maxTransactionLockRequestTimeoutMillis` làm bớt abort do va chạm ngắn nhưng trì hoãn việc phá thế kẹt. [S2]

### 6.5 Transaction bị bỏ quên

**Hiện tượng.** Lệnh ghi thường bỗng treo hàng chục giây; cache phình.

**Nguyên nhân.** Ứng dụng mở transaction rồi gọi dịch vụ ngoài, hoặc tiến trình chết giữa chừng. Tài liệu nó đã sửa vẫn bị giữ, snapshot vẫn ghim lịch sử, tới khi hết hạn.

**Đo (lab).** Hạ thời gian sống còn 5 giây, giữ transaction không commit: lệnh ghi ngoài được giải phóng sau **7,6 giây** (tiến trình dọn chạy định kỳ nên trễ hơn hạn), và commit sau đó lỗi **251 `NoSuchTransaction`**, nhãn Transient. Với mặc định 60 giây, thời gian treo tương ứng cỡ một phút trở lên. ◇

**Phát hiện.** `$currentOp` cho thấy phiên không hoạt động còn giữ lock của transaction. [S1]

**Xử lý.** Không làm I/O ngoài trong transaction; luôn abort trong `finally`; đặt `maxTimeMS`.

### 6.6 Commit không rõ kết quả

**Hiện tượng.** Mất mạng đúng lúc commit; ứng dụng không biết tiền đã chuyển chưa.

**Nguyên nhân.** Server có thể đã ghi commit nhưng câu trả lời bị mất, hoặc chưa đạt majority.

**Xử lý.** Retry **riêng commit** khi có `UnknownTransactionCommitResult`. [S3] Nếu tiến trình ứng dụng chết, session mất và không còn ai hỏi được: cần khoá idempotency ghi **trong chính transaction** (unique index trên `requestId`) để lần gọi lại từ phía client nhận biết việc đã xong. Lab chưa tái hiện được trường hợp này.

---

## 7. Khi nào không nên dùng

- Bất biến nằm gọn được trong một tài liệu: nhúng và dùng update có điều kiện. Tài liệu chính thức cũng khuyên mô hình phi chuẩn hoá để giảm nhu cầu transaction. [S1]
- Bộ đếm hoặc số dư nóng: toán tử nguyên tử.
- Nạp hoặc sửa hàng loạt: lô idempotent, không phải một transaction khổng lồ.
- Luồng có gọi dịch vụ ngoài hoặc chờ người dùng: saga hoặc outbox.
- Transaction xuyên shard trên đường nóng: đắt hơn rõ rệt (DOC-04).

Khi mô hình của bạn cần transaction ở hầu hết thao tác ghi, đó là tín hiệu nên xem lại mô hình ([[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]]) hoặc dùng database quan hệ.

---

## 8. Phòng thí nghiệm

> [!info] Kết quả trong bài đã chạy thật
> MongoDB **9.0.9** (conda-forge), replica set một node `rsTx`, `--wiredTigerCacheSizeGB 0.25`, PyMongo 4.20.3. Một node nên `majority` không chờ mạng; độ trễ không đại diện cho production.

```python
def begin():
    s = c.start_session()
    s.start_transaction(ReadConcern('snapshot'), WriteConcern('majority'))
    return s

# Lab 1: snapshot và conflict
s = begin(); db.a.find_one({'_id':1}, session=s)
db.a.update_one({'_id':1}, {'$set':{'v':200}})        # ngoài
db.a.update_one({'_id':1}, {'$inc':{'v':1}}, session=s)  # 112

# Lab 2: write skew
s1, s2 = begin(), begin()
n1 = db.d.count_documents({'on':True}, session=s1)    # 2
n2 = db.d.count_documents({'on':True}, session=s2)    # 2
db.d.update_one({'_id':'a'}, {'$set':{'on':False}}, session=s1)
db.d.update_one({'_id':'b'}, {'$set':{'on':False}}, session=s2)
s1.commit_transaction(); s2.commit_transaction()      # cả hai thành công

# Lab 3: hết hạn
c.admin.command('setParameter', 1, transactionLifetimeLimitSeconds=5)

# Lab 4: oplog
c.local['oplog.rs'].find({'o.applyOps':{'$exists':True}}).sort('$natural',-1).limit(1)
```

Client cần kết nối kiểu replica set (`?replicaSet=rsTx`); client mở bằng `directConnection` từ trước `replSetInitiate` báo không hỗ trợ session trong lab.

**Chưa chạy:** failover giữa lúc commit, `UnknownTransactionCommitResult`, rollback của transaction `w: 1`, `TooManyOpenTransactions`, đoạn Java.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Snapshot isolation nghĩa là serializable"
> Không. Write skew vẫn xảy ra (lab: còn 0 người trực).

> [!question]- "Đụng nhau thì transaction sau chờ như row lock"
> Giữa hai transaction, bên sau abort ngay. Chỉ lệnh **ngoài** transaction mới chờ. [S2]

> [!question]- "TransientTransactionError nghĩa là thử lại sẽ được"
> Transaction quá tải cache cũng mang nhãn này trong lab và sẽ chết lại.

> [!question]- "retryWrites=true lo hết"
> Lệnh ghi trong transaction không retry riêng; bạn phải retry cả transaction. [S3]

> [!question]- "Đọc trong transaction là dữ liệu mới nhất"
> Đọc theo snapshot, có thể thấy tài liệu đã bị xoá bên ngoài. [S2]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. T1 sửa A. Lệnh ngoài sửa A. T1 abort. Lệnh ngoài ra sao?
> Nó đang chờ; khi T1 kết thúc (abort) nó được chạy trên giá trị cũ của A.

> [!question]- Câu 2. Commit nhận lỗi mạng. Chạy lại callback ngay được không?
> Không. Kết quả commit chưa rõ; phải retry riêng commit trước. Chạy lại cả transaction có thể áp hai lần.

> [!question]- Câu 3. Hai yêu cầu cùng đặt phòng 101 slot 9h, mỗi bên kiểm "chưa có" rồi insert trong transaction. Đủ chưa?
> Chưa: hai insert hai tài liệu khác nhau không xung đột. Cần unique index `{room, slot}`.

> [!question]- Câu 4. Job sửa 5 triệu tài liệu trong một transaction. Hai lý do thất bại?
> Vượt thời gian sống 60 giây, và ghim cache quá mức. Chia lô idempotent.

> [!question]- Câu 5. Vì sao lệnh ngoài trong lab chỉ được giải phóng sau 7,6 giây khi hạn là 5 giây?
> Transaction hết hạn bị abort bởi tiến trình dọn chạy định kỳ, không đúng từng mili giây.

---

## 11. Checklist

- [ ] Đã thử mô hình một tài liệu trước khi dùng transaction.
- [ ] `snapshot` + `majority` cho luồng cần bất biến.
- [ ] Mọi lệnh trong khối đều truyền `session`.
- [ ] Retry đúng hai nhãn, có trần số lần và backoff; callback không có side effect ngoài database.
- [ ] Bất biến "đọc nhiều, ghi một" có tài liệu gác hoặc unique index.
- [ ] Transaction ngắn, ít tài liệu; job lớn chia lô.
- [ ] Giám sát `totalAborted`, write conflict, độ dài transaction.
- [ ] Có khoá idempotency cho yêu cầu từ client.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals]] · [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set]] · [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding]] · [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Session, read preference, read/write concern, khả kiến, hạn chế, FCV, `$currentOp` | S1 |
| 60 giây, 5 ms, oplog nhiều entry, áp lực cache, write conflict với lệnh ngoài, DDL, stale read, `findOneAndUpdate` | S2 |
| Callback và Core API, hai nhãn lỗi, ngưỡng 0,75 | S3 |
| `snapshot` read concern | S4 |
| PyMongo: 120 giây, callback chạy nhiều lần, thread safety | S5 |
| Transaction nhiều shard | S6 |
| PostgreSQL Repeatable Read và Serializable | S7 |
| 9.0, trần 10 000 | S8 |
| Mọi mã lỗi, độ trễ, số callback, hình dạng và kích thước oplog, thời gian chờ | Lab trên 9.0.9 |
| ◇ Spring Data đi theo Core API; đoạn Java; `startTransaction` chưa gửi gì tới server (nhãn trong hình); thời gian treo với mặc định 60 giây | Kiến thức nền hoặc suy luận, chưa đối chiếu |

### Danh mục nguồn

- **S1** — https://www.mongodb.com/docs/manual/core/transactions/
- **S2** — https://www.mongodb.com/docs/manual/core/transactions-production-consideration/
- **S3** — https://www.mongodb.com/docs/manual/core/transactions-in-applications/
- **S4** — https://www.mongodb.com/docs/manual/reference/read-concern-snapshot/
- **S5** — https://pymongo.readthedocs.io/en/4.16.0/api/pymongo/client_session.html
- **S6** — https://www.mongodb.com/docs/manual/core/transactions-sharded-clusters/
- **S7** — https://www.postgresql.org/docs/current/transaction-iso.html
- **S8** — https://www.mongodb.com/docs/manual/release-notes/9.0/

> Lưu ý trung thực: (1) Trang PyMongo đã mở là bản 4.16.0, lab dùng 4.20.3. (2) Lab một node nên không đo được chi phí chờ secondary. (3) Ở lab cache, server trả `WriteConflict` chứ không phải `TransactionTooLargeForCache`; ngưỡng nào chạm trước phụ thuộc hình dạng tải. (4) Mức cô lập serializable: tôi chỉ khẳng định các trang đã đọc không nêu mức đó.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|DOC-05 MongoDB: index và aggregation]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|DOC-03 MongoDB: replica set]] · [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd và ZooKeeper: kho cấu hình có đồng thuận]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
