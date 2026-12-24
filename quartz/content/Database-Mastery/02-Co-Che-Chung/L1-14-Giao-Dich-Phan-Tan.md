---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, distributed-transaction, two-phase-commit, 3pc, percolator, calvin, saga, xa, learning]
aliases: [Giao dịch phân tán, Two-phase commit, 2PC, Three-phase commit, Percolator, Saga, Calvin, XA transaction, Atomic commit, In-doubt transaction]
---

# L1-14 — Giao dịch phân tán

> **Bài này dành cho ai?** Bạn cần một thao tác ghi vào hai database, hai shard hoặc database cộng message broker, và muốn biết chính xác cái gì được bảo đảm, cái gì bị kẹt khi có lỗi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Liên quan: [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]] (nhân bản một mảnh) và [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding]] (vì sao dữ liệu nằm ở nhiều mảnh).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao "commit ở A rồi commit ở B" không nguyên tử, dù cả hai đều là database ACID?
> 2. Trạng thái in-doubt là gì và vì sao participant không được tự quyết?
> 3. 3PC hứa bỏ tính chặn, vì sao thực tế hiếm ai dùng?
> 4. Spanner và Percolator làm gì để một máy chết không làm kẹt giao dịch?
> 5. Calvin bỏ được 2PC bằng cách nào, và trả giá gì?
> 6. Saga khác giao dịch phân tán ở bảo đảm nào?

> [!summary] TL;DR (8 dòng)
> 1. **Atomic commit**: mọi participant cùng commit hoặc cùng abort.
> 2. **2PC**: prepare (mỗi bên hứa "tôi chắc chắn commit được") rồi commit (một người quyết định).
> 3. Sau khi vote YES mà mất liên lạc, participant ở **in-doubt**: giữ khoá và chờ. 2PC là giao thức **chặn**.
> 4. **3PC** cần giả định độ trễ có chặn; mạng thật không cho điều đó.
> 5. Cách thực dụng: **nhân bản trạng thái giao dịch** bằng đồng thuận (Spanner), hoặc đặt điểm commit vào **một khoá primary** trong kho đã nhân bản (Percolator).
> 6. **Deterministic** (Calvin): thống nhất thứ tự trước khi chạy, không cần vòng commit; phải biết trước read/write set.
> 7. **Saga**: chuỗi giao dịch cục bộ kèm bù trừ; không có isolation.
> 8. Câu hỏi đầu tiên: có thể thiết kế để giao dịch nằm trọn trong một mảnh không?

---

## 0. Ẩn dụ: hẹn ba người cùng ký

| Ngoài đời | Trong giao thức |
|---|---|
| Thư ký hỏi từng người "anh ký được không?" | Phase 1: prepare |
| Ai nói "được" thì phải giữ lịch và cây bút | Vote YES, giữ khoá |
| Thư ký ghi vào sổ "đã chốt ký" | Ghi quyết định commit |
| Thư ký ngất sau khi nhận đủ câu trả lời | Coordinator chết |
| Người đã hứa không biết chốt hay huỷ, không dám bỏ đi | In-doubt |
| Sổ được sao ra ba bản ở ba phòng | 2PC trên nền đồng thuận |

---

## 1. Bài toán, và phiên bản đối chiếu

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL: tài liệu "current" (19) [PG]; lab trên **16.16**. MySQL: tài liệu 8.4 [XA]. Percolator (OSDI 2010) [PC], Calvin (SIGMOD 2012) [CV], Spanner (OSDI 2012) [SP], Gray và Lamport về Paxos Commit [GL]: mô tả hệ thống tại thời điểm công bố.

Một giao dịch cục bộ nguyên tử nhờ **một** bản ghi commit trong **một** log. Khi có hai log, không tồn tại thao tác "ghi cả hai cùng lúc": tiến trình có thể chết giữa hai lần commit, hoặc lần commit thứ hai bị từ chối (vi phạm ràng buộc, serialization failure, mạng đứt). `@Transactional` không có XA còn yếu hơn thế: nó dùng **một** transaction manager, và `DataSourceTransactionManager` chỉ gắn connection của đúng datasource của nó vào giao dịch [SPR]. Lệnh ghi sang datasource thứ hai không thuộc giao dịch đó; với pool để autocommit mặc định, nó commit ngay từng câu và **không** rollback theo khi phương thức ném lỗi.

Cần phân biệt: **atomic commit** (mọi bên cùng quyết định) khác **isolation** (người ngoài không thấy trạng thái dở). 2PC cho cái thứ nhất; isolation toàn cục cần thêm cơ chế khoá hoặc timestamp chung.

---

## 2. Two-phase commit

![[Database-Mastery/assets/dbm-l1-14-2pc-in-doubt.svg]]

1. **Prepare.** Coordinator yêu cầu mỗi participant chuẩn bị. Participant kiểm tra ràng buộc, ghi bền mọi thứ cần để commit, giữ khoá, rồi trả YES. YES là lời hứa không rút lại. Trả NO thì abort ngay.
2. **Quyết định.** Nếu mọi vote là YES, coordinator **ghi bền** COMMIT. Đây là điểm không quay lại.
3. **Commit.** Gửi quyết định; participant commit, nhả khoá, xác nhận. Gửi lại cho tới khi mọi bên xác nhận.

**Ai chết thì sao:**

| Thời điểm lỗi | Kết cục |
|---|---|
| Participant chết trước khi vote | Coordinator hết hạn chờ, abort |
| Participant chết sau khi vote YES | Khởi động lại vẫn còn trạng thái prepared, hỏi quyết định |
| Coordinator chết trước khi ghi quyết định | Participant đã vote YES bị treo cho tới khi coordinator phục hồi (thường sẽ abort) |
| Coordinator chết sau khi ghi COMMIT | Participant bị treo; phục hồi xong thì commit |
| Mất hẳn log của coordinator | Người vận hành phải quyết định tay |

Gray và Lamport nêu đúng điểm này: hỏng transaction manager có thể làm giao thức chặn cho tới khi nó được sửa. [GL]

**Chi phí.** Với N participant, 2PC cơ bản tốn 4 độ trễ thông điệp và N+1 lần ghi bền [GL]; khoá được giữ suốt các vòng đó, nên tranh chấp tăng theo độ trễ mạng, đặc biệt giữa các vùng địa lý. Có **một participant** thì bỏ được pha prepare (one-phase commit). [XA]

### 2.1 Vì sao không để participant hỏi nhau?

Nếu một bên đã nhận COMMIT hoặc ABORT, nó báo cho bên khác được. Nhưng nếu **mọi** bên còn liên lạc được đều đang prepared và coordinator im lặng, không ai phân biệt được "chưa quyết" với "đã ghi COMMIT và có thể đã báo cho bên đang vắng". Tự abort có thể mâu thuẫn với bên đã commit.

---

## 3. 3PC và Paxos Commit

**Three-phase commit** chèn pha *pre-commit*: coordinator báo trước rằng mọi người đã vote YES, chờ xác nhận, rồi mới ra lệnh commit. Nhờ vậy participant còn sống có đủ thông tin để tự hoàn tất **nếu** mạng có độ trễ chặn trên và nút phản hồi trong thời gian chặn trên. Với độ trễ không chặn và tiến trình bị treo, là điều hệ thật gặp, 3PC không bảo đảm được tính nguyên tử. [3P] Nó còn tốn thêm một vòng.

**Paxos Commit** đi hướng khác: mỗi quyết định prepare của participant là một instance đồng thuận với 2F+1 acceptor; tiến được khi F+1 còn sống. 2PC chính là trường hợp F = 0. Giá phải trả là thêm thông điệp: với N = 5, F = 1 (đặt cùng chỗ) là 17 so với 12, độ trễ 5 bước so với 4, có biến thể giảm về 4. [GL]

---

## 4. Ba cách làm thực dụng

![[Database-Mastery/assets/dbm-l1-14-ben-vung-nguoi-quyet-dinh.svg]]

### 4.1 2PC trên nền đồng thuận (Spanner)

Chỉ giao dịch chạm **hơn một** nhóm Paxos mới cần 2PC. Một nhóm làm coordinator. Mỗi participant leader lấy khoá ghi, chọn prepare timestamp, ghi bản ghi prepare **qua Paxos** rồi mới trả lời. Coordinator leader chọn commit timestamp không nhỏ hơn mọi prepare timestamp, ghi commit qua Paxos, chờ cho timestamp chắc chắn đã ở quá khứ (*commit wait*), rồi báo kết quả. [SP] Bài báo nói chạy 2PC trên Paxos **giảm nhẹ** vấn đề khả dụng [SP]: trạng thái không còn nằm trên một máy. Một nhóm mất đa số thì giao dịch vẫn phải chờ.

### 4.2 Percolator: client điều phối, kho dữ liệu giữ trạng thái

Mỗi cột logic được tách thành `data`, `lock`, `write` trong Bigtable; một timestamp oracle cấp `start_ts` và `commit_ts`. [PC]

- **Prewrite**: chọn một ô làm *primary*. Với mỗi ô, abort nếu đã có write record sau `start_ts` hoặc có bất kỳ lock nào; nếu không, ghi data và lock (lock secondary trỏ về primary).
- **Commit**: thay lock của primary bằng write record. Đó là **điểm commit**, nguyên tử vì nằm trên một hàng. Sau đó xử lý secondary.
- **Đọc**: gặp lock trong khoảng ≤ `start_ts` thì chờ hoặc dọn.
- **Phục hồi**: ai gặp lock bỏ rơi thì xem primary; đã có write record thì *roll forward*, chưa thì *roll back*.

Cô lập đạt được là **snapshot isolation**, không phải serializable: vẫn có write skew. Dọn lock kiểu lười có thể làm commit chậm hàng chục giây, bài báo coi là chấp nhận được cho lập chỉ mục nhưng không cho OLTP. Đo trên một tablet server, ghi đạt khoảng 0.23 lần Bigtable trần. [PC]

### 4.3 Calvin: quyết thứ tự trước, chạy sau

*Sequencer* gom yêu cầu theo epoch 10 ms, nhân bản lô đầu vào và đưa ra một thứ tự toàn cục; *scheduler* cấp khoá **đúng theo thứ tự đó**. Vì mọi bản sao biết sẽ chạy gì và theo thứ tự nào, lỗi phi tất định không buộc abort, nên không cần vòng commit cuối: nút chết thì bản sao khác làm tiếp hoặc phát lại đầu vào. [CV]

Cái giá: giao dịch phải **khai trước read/write set**. Nếu tập khoá phụ thuộc dữ liệu đọc được, phải chạy một truy vấn trinh sát trước, rồi kiểm tra lại và khởi động lại nếu đã đổi (OLLP). [CV] Không có kiểu giao dịch hội thoại "đọc, để ứng dụng suy nghĩ, rồi ghi".

---

## 5. XA trong thực tế

XA là chuẩn giao diện giữa **transaction manager** (TM) và **resource manager** (RM). Trong MySQL, server đóng vai RM, chương trình client đóng vai TM; giao dịch toàn cục gồm nhiều *branch*, mỗi branch đi qua `ACTIVE → IDLE → PREPARED`, và `XA RECOVER` liệt kê các branch đang prepared. [XA] [XS] Chỉ InnoDB hỗ trợ; XA không dùng được cùng replication filter, và không an toàn với statement-based binlog. [XR]

Trong PostgreSQL, lệnh tương ứng là `PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED`. Tài liệu nói thẳng: trừ khi bạn đang viết transaction manager, có lẽ không nên dùng. `max_prepared_transactions` mặc định **0** (tắt); trên standby phải đặt bằng hoặc lớn hơn primary. [PG] [CF] `postgres_fdw` **không** prepare giao dịch từ xa cho 2PC, nên ghi qua nhiều foreign server không nguyên tử. [FD]

Với Java/Jakarta, XA đi qua JTA và một TM (ví dụ Narayana, Atomikos). Điều phải kiểm tra trước khi dùng: TM lưu log ở đâu, log có sống qua việc pod bị thay không, và ai phục hồi branch mồ côi (khuyến nghị của tôi).

---

## 6. Saga

Saga là một giao dịch dài viết thành chuỗi giao dịch ngắn có thể xen kẽ với giao dịch khác; bảo đảm là hoặc mọi bước hoàn thành, hoặc các **giao dịch bù** được chạy để sửa phần dở dang. [SG]

![[Database-Mastery/assets/dbm-l1-14-saga.svg]]

Hai kiểu điều phối [MS]: *orchestration* (một bộ điều phối ra lệnh cho từng participant) và *choreography* (các service phản ứng theo sự kiện của nhau). Với cả hai, bước nào cũng phải **idempotent** vì sẽ được thử lại.

Bù đắp việc thiếu isolation ◇: cờ trạng thái `PENDING` để người khác biết dữ liệu chưa chốt; thao tác giao hoán; đọc lại và kiểm tra trước khi ghi; sắp bước khó bù nhất xuống cuối.

**Outbox** giải một bài toán hẹp hơn: "ghi database và phát sự kiện". Ghi sự kiện vào bảng outbox trong **cùng giao dịch cục bộ**, rồi một tiến trình đọc và phát đi ít nhất một lần; bên nhận phải idempotent, ví dụ khử trùng lặp theo mã sự kiện. [OB]

---

## 7. Những vấn đề hóc búa

### 7.1 Giao dịch prepared bị bỏ rơi

**Hiện tượng.** Vài hàng không cập nhật được, bảng phình dần, không thấy phiên nào đang chạy.

**Cơ chế.** Giao dịch prepared không còn gắn với phiên; nó vẫn giữ mọi khoá và ngăn `VACUUM` dọn các phiên bản mới hơn nó. Để lâu, trong trường hợp cực đoan, có thể phải dừng database để tránh transaction ID wraparound. [PG]

**Lab.** Sau khi prepare rồi **restart kiểu immediate**:

```
  gid   | prepared | database
 tx42-b | t        | postgres
   locktype    | relation  |       mode       | virtualtransaction
 transactionid |           | ExclusiveLock    | -1/732
 relation      | acct_pkey | RowExclusiveLock | -1/732
 relation      | acct      | RowExclusiveLock | -1/732

UPDATE acct ... WHERE id=9;          -> ERROR: canceling statement due to lock timeout
VACUUM VERBOSE t (bảng KHÁC):
  tuples: 0 removed, 10000 remain, 10000 are dead but not yet removable
-- sau COMMIT PREPARED:
  tuples: 10000 removed, 0 remain
```

Điểm đáng chú ý: giao dịch prepared chỉ sửa `acct`, nhưng chặn dọn rác ở bảng `t` không liên quan. Trong `pg_locks`, `virtualtransaction` dạng `-1/xid` và không có `pid`, nên `pg_terminate_backend` không có gì để giết.

**Phát hiện.** Cảnh báo khi `pg_prepared_xacts.prepared` cũ hơn vài phút. **Xử lý.** Hỏi TM xem quyết định là gì rồi mới `COMMIT PREPARED` hoặc `ROLLBACK PREPARED`.

### 7.2 Quyết định tay (heuristic) phá nguyên tử

Người vận hành thấy khoá kẹt và rollback một branch, trong khi TM đã ghi COMMIT và branch kia đã commit. Kết quả: một nửa giao dịch, không có lỗi nào tự nổi lên. Quy trình an toàn: tra log TM theo `gid`, kiểm tra các branch còn lại, ghi lại quyết định, rồi đối soát dữ liệu. Vì vậy `gid` nên mã hoá đủ để truy ngược (định danh TM, giao dịch, branch).

**Lab** mô phỏng khoảng giữa: commit branch A rồi "coordinator chết". Đọc hai database cho thấy A đã trừ 30 (còn 70) trong khi B vẫn 100: **tổng tiền tạm thời mất 30**. 2PC bảo đảm cuối cùng cả hai cùng commit, không bảo đảm người đọc hai nơi thấy chúng cùng lúc.

### 7.3 Timeout không nói được kết quả

Client gửi COMMIT và hết hạn chờ. Có ba khả năng: chưa tới, đang xử lý, đã commit nhưng mất phản hồi. Thử lại mù tạo giao dịch thứ hai. **Xử lý:** khoá idempotency do client sinh, lưu trong cùng giao dịch cục bộ với ràng buộc duy nhất; khi không biết kết quả thì **tra** theo khoá đó.

### 7.4 Coordinator không bền

TM giữ log quyết định trên ổ tạm của container: pod bị thay là mất log, mọi branch prepared thành mồ côi. Coordinator là một thành phần **có trạng thái** và cần độ bền như database. Đây là lý do các hệ distributed SQL đưa trạng thái này vào chính kho đã nhân bản [SP] [PC].

### 7.5 Bù trừ thất bại, hoặc đến trước bước chính

Lệnh bù có thể lỗi (đích đang sập) hoặc, qua hàng đợi, tới **trước** lệnh mà nó phải bù do lệnh đầu bị chậm. ◇ Cần: máy trạng thái lưu bền cho từng saga; thử lại có backoff; ghi nhận "đã huỷ" để lệnh đến muộn bị từ chối; hàng đợi cho trường hợp phải người xử lý.

### 7.6 Deadlock phân tán

T1 giữ khoá ở shard A chờ B; T2 giữ ở B chờ A. Bộ phát hiện deadlock của từng database chỉ thấy đồ thị chờ cục bộ. Percolator không có bộ phát hiện toàn cục nên xung đột kéo dài [PC]. Bản thân Percolator abort ngay khi prewrite gặp lock của giao dịch khác [PC], nên không tạo vòng chờ; cái giá của nó là abort và lock bỏ rơi. Với hệ có chờ khoá, cách thường gặp ◇: lock timeout; truy cập tài nguyên theo một thứ tự cố định; hoặc wound-wait theo timestamp (Spanner dùng wound-wait cho các lần đọc trong giao dịch đọc–ghi [SP]). Calvin tránh bằng cách xin khoá theo thứ tự toàn cục [CV].

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-24, PostgreSQL 16.16, hai instance riêng (cổng 5461, 5462), `max_prepared_transactions=5`, `autovacuum=off`. Coordinator được mô phỏng bằng lệnh psql thủ công; không thử một TM thật.

```sql
-- instance A
BEGIN; UPDATE acct SET bal = bal - 30 WHERE id = 1; PREPARE TRANSACTION 'tx42-a';
-- instance B
BEGIN; UPDATE acct SET bal = bal + 30 WHERE id = 9; PREPARE TRANSACTION 'tx42-b';
-- "coordinator" chỉ commit A rồi chết
COMMIT PREPARED 'tx42-a';
-- restart B (pg_ctl -m immediate), rồi quan sát
SELECT gid, prepared, database FROM pg_prepared_xacts;
SET lock_timeout = '2s'; UPDATE acct SET bal = bal + 1 WHERE id = 9;
SELECT * FROM acct WHERE id = 9 FOR UPDATE NOWAIT;   -- could not obtain lock on row
COMMIT PREPARED 'tx42-b';                            -- từ một phiên khác hẳn
```

Hai quan sát phụ: giao dịch đã dùng bảng tạm bị từ chối với `cannot PREPARE a transaction that has operated on temporary objects`; khi `max_prepared_transactions=0` thì lỗi là `prepared transactions are disabled`.

---

## 9. Hiểu lầm thường gặp

> [!question]- "2PC là đồng thuận"
> Không. 2PC cần **mọi** participant đồng ý và một coordinator; đồng thuận (Paxos, Raft) chỉ cần đa số và chịu được mất leader.

> [!question]- "Có 2PC là có serializable toàn cục"
> 2PC chỉ lo commit nguyên tử. Lab trên cho thấy người đọc hai database vẫn thấy trạng thái lệch.

> [!question]- "Thêm timeout là hết chặn"
> Timeout ở pha prepare thì an toàn (abort). Sau khi đã vote YES, tự quyết theo timeout là đánh đổi tính nguyên tử lấy khả dụng.

> [!question]- "Saga là giao dịch phân tán nhẹ hơn"
> Saga đổi bảo đảm: không có isolation, và "rollback" là logic nghiệp vụ do bạn viết.

> [!question]- "Exactly-once nhờ 2PC"
> Chỉ trong phạm vi các bên cùng tham gia giao thức. Gọi ra hệ ngoài vẫn cần idempotency.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Participant đã vote YES, mất liên lạc 10 phút. Được tự abort không?
> Không, vì quyết định có thể đã là COMMIT và đã được bên khác thực hiện. Nó chỉ được quyết khi học được kết quả.

> [!question]- Câu 2. Trong Percolator, client chết ngay sau khi thay lock primary nhưng trước khi xử lý secondary. Người đọc secondary làm gì?
> Theo con trỏ về primary, thấy write record, nên roll forward secondary. [PC]

> [!question]- Câu 3. Vì sao 2PC giữa hai vùng địa lý làm thông lượng trên hàng nóng giảm mạnh?
> Khoá giữ qua nhiều vòng mạng; thông lượng tối đa trên một hàng xấp xỉ nghịch đảo thời gian giữ khoá.

> [!question]- Câu 4. Calvin xử lý "cập nhật mọi đơn của khách có tên X" thế nào?
> Tập khoá chưa biết trước: chạy trinh sát để tìm, đưa vào thứ tự, kiểm tra lại lúc chạy, khởi động lại nếu đã đổi. [CV]

> [!question]- Câu 5. Cần ghi đơn hàng và phát sự kiện lên Kafka. Có cần XA không?
> Thường không: outbox cộng consumer idempotent đủ cho "ít nhất một lần" mà không chặn.

> [!question]- Câu 6. `pg_locks` cho thấy khoá có `virtualtransaction = -1/812`, không có pid. Đó là gì?
> Một giao dịch prepared. Tra `pg_prepared_xacts`, rồi commit hoặc rollback theo quyết định của TM.

---

## 11. Checklist thực hành

- [ ] Đã thử đổi khoá chia để giao dịch nằm trong một mảnh.
- [ ] Ghi rõ bảo đảm cần có: nguyên tử, isolation, hay chỉ "cuối cùng nhất quán".
- [ ] Nếu dùng 2PC: log của TM bền và được sao lưu; có quy trình phục hồi branch mồ côi.
- [ ] Cảnh báo tuổi của `pg_prepared_xacts` hoặc kết quả `XA RECOVER`.
- [ ] `max_prepared_transactions = 0` nếu không có TM quản lý.
- [ ] Mọi bước saga và lệnh bù đều idempotent, trạng thái lưu bền.
- [ ] Có đối soát định kỳ giữa các hệ.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Ngữ nghĩa, giới hạn, khoá, VACUUM, cảnh báo của PREPARE TRANSACTION | PG |
| Mặc định `max_prepared_transactions`, yêu cầu trên standby | CF |
| `postgres_fdw` không hỗ trợ 2PC | FD |
| Vai trò TM/RM, 2PC, 1PC, trạng thái, giới hạn XA của MySQL | XA, XS, XR |
| 2PC chặn; chi phí; Paxos Commit | GL |
| Giả định của 3PC | 3P |
| 2PC trên Paxos, commit wait | SP |
| Giao thức Percolator, cô lập, độ trễ dọn lock, số đo | PC |
| Sequencer, scheduler, OLLP | CV |
| Định nghĩa saga | SG |
| Các kết quả lab | Tôi chạy ngày 2026-12-24 |

### Danh mục nguồn

- **PG** — https://www.postgresql.org/docs/current/sql-prepare-transaction.html
- **CF** — https://www.postgresql.org/docs/current/runtime-config-resource.html
- **FD** — https://www.postgresql.org/docs/current/postgres-fdw.html
- **XA** — https://dev.mysql.com/doc/refman/8.4/en/xa.html
- **XS** — https://dev.mysql.com/doc/refman/8.4/en/xa-states.html
- **XR** — https://dev.mysql.com/doc/refman/8.4/en/xa-restrictions.html
- **GL** — Gray & Lamport, *Consensus on Transaction Commit*: https://arxiv.org/pdf/cs/0408036
- **3P** — Wikipedia, *Three-phase commit protocol*: https://en.wikipedia.org/wiki/Three-phase_commit_protocol
- **SP** — Corbett et al., *Spanner*, OSDI 2012: https://www.cs.princeton.edu/courses/archive/fall15/cos518/papers/spanner.pdf
- **PC** — Peng & Dabek, *Percolator*, OSDI 2010: https://www.cs.princeton.edu/courses/archive/fall10/cos597B/papers/percolator-osdi10.pdf
- **CV** — Thomson et al., *Calvin*, SIGMOD 2012: https://www.cs.princeton.edu/courses/archive/fall19/cos418/papers/calvin.pdf
- **SG** — Garcia-Molina & Salem, *Sagas* (bản tóm tắt báo cáo kỹ thuật): https://www.cs.princeton.edu/research/techreps/598
- **SPR** — Spring Framework, `DataSourceTransactionManager.java`: https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-jdbc/src/main/java/org/springframework/jdbc/datasource/DataSourceTransactionManager.java
- **MS** — C. Richardson, *Saga pattern*: https://microservices.io/patterns/data/saga.html
- **OB** — C. Richardson, *Transactional outbox*: https://microservices.io/patterns/data/transactional-outbox.html

> Lưu ý trung thực: (1) Điểm ◇ còn lại chưa đối chiếu nguồn: các biện pháp bù isolation; lệnh bù đến trước; lock timeout và thứ tự cố định để tránh deadlock phân tán. Phần `@Transactional` dựa trên mã nguồn Spring, tôi không chạy thử với hai datasource. (2) Với *Sagas* tôi chỉ đọc phần tóm tắt, không đọc toàn văn bài SIGMOD 1987. (3) Phần 3PC dựa trên Wikipedia, không phải bài gốc của Skeen. (4) Phần lý giải vì sao participant không tự quyết và bảng kịch bản lỗi là trình bày lại kiến thức chuẩn về 2PC, chỉ có ý "chặn khi TM hỏng" được dẫn nguồn. (5) Lab không dùng TM thật và không thử XA của MySQL.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13 Engine thực thi truy vấn]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15 Phần cứng và hệ điều hành dưới database]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
