---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, log, event-sourcing, event-store, projection, snapshot, postgresql, learning]
aliases: [Event store internals, Event sourcing store, Gap trong event store, Projection checkpoint]
---

# LOG-02 — Event sourcing store: thứ tự, snapshot, projection

> **Bài này dành cho ai?** Bạn đã biết ý tưởng event sourcing (xem [[Microservices-Patterns/Event-Sourcing]] cho domain model, repository Java và schema cơ bản). Bài này đi vào phần khó ở tầng lưu trữ: **ai được ghi, đọc theo thứ tự nào, và vì sao projection âm thầm mất sự kiện**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Log và event store.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Hai lệnh cùng sửa một aggregate: cơ chế nào đảm bảo chỉ một lệnh thắng?
> 2. Vì sao `WHERE global_seq > :checkpoint` bỏ sót sự kiện vĩnh viễn?
> 3. Đọc theo `xid8` dưới `xmin` sửa được gì và tạo bẫy gì mới?
> 4. Projection làm sao áp mỗi sự kiện đúng một lần về hiệu ứng?
> 5. Snapshot có phải là dữ liệu cần bảo toàn?
> 6. Log bất biến thì xoá dữ liệu cá nhân bằng cách nào?

> [!summary] TL;DR
> 1. Event store là hai thao tác: **append vào một stream có kiểm tra version** và **đọc tiếp theo thứ tự** cho subscriber.
> 2. `UNIQUE(stream_id, version)` cho optimistic concurrency theo stream.
> 3. Số từ sequence được **cấp** theo `nextval` nhưng **nhìn thấy** theo commit, nên checkpoint bằng số lớn nhất là sai.
> 4. Hai lối thoát: chỉ đọc phần đã "chín" (dưới `xmin`, hoặc high water mark), hoặc tuần tự hoá ghi.
> 5. Projection lưu checkpoint **cùng transaction** với read model; bên ngoài transaction đó chỉ có at-least-once.
> 6. Snapshot và read model là cache dựng lại được; sự kiện mới là dữ liệu.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên **PostgreSQL 16.16** (gói Ubuntu 24.04) với psycopg 3.3.11. Tài liệu PostgreSQL trích ở bản 18; các hàm `pg_current_xact_id`, `pg_current_snapshot` đã chạy được trên 16. Marten và KurrentDB được trích làm ví dụ sản phẩm, không chạy trong bài.

---

## 0. Ẩn dụ: sổ công chứng và các bảng tổng hợp

Phòng công chứng ghi từng việc đã xảy ra vào sổ, không sửa; sai thì ghi một dòng đính chính. Người làm báo cáo đọc sổ và cập nhật bảng tổng hợp, kẹp một **cái ghim** ở dòng đã đọc tới. Mọi rắc rối của bài này là về cái ghim: nếu có người giữ chỗ một số dòng nhưng viết muộn, ghim đã đi qua mất.

---

## 1. Mô hình lưu trữ

![[Database-Mastery/assets/dbm-log-02-kien-truc-event-store.svg]]

Một **stream** là chuỗi sự kiện của một thực thể (một đơn hàng). State hiện tại là `fold(sự kiện)`. Lệnh đi theo: nạp stream → quyết định → append, với điều kiện stream chưa đổi từ lúc nạp. Không sửa dữ liệu sự kiện đã ghi; muốn đảo ngược thì ghi sự kiện bù ([Azure Architecture Center](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)).

```sql
create table events(
  global_seq bigint generated always as identity,
  tx_id      xid8   not null default pg_current_xact_id(),
  stream_id  text   not null,
  version    int    not null,
  type       text   not null,
  data       jsonb  not null default '{}',
  primary key (stream_id, version)
);
create index on events (tx_id, global_seq);
```

| Cột | Vai trò |
|---|---|
| `(stream_id, version)` | Đọc một aggregate bằng range scan; chặn hai người cùng ghi |
| `global_seq` | Thứ tự phụ, định danh tăng dần (không liền mạch) |
| `tx_id` | ID transaction 64 bit, không quay vòng ([functions-info](https://www.postgresql.org/docs/18/functions-info.html)) |

Append-only nên được cưỡng chế bằng quyền (`REVOKE UPDATE, DELETE`), không chỉ bằng quy ước. Nhưng chủ bảng và superuser vẫn sửa được; chống sửa thật sự là chủ đề của [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03]].

### 1.1 Database chuyên dụng làm gì tương tự

KurrentDB (tên mới của EventStoreDB, [README](https://raw.githubusercontent.com/kurrent-io/KurrentDB/master/README.md)) cho append kèm trạng thái mong đợi của stream: `any`, `noStream`, `streamExists`, hoặc một revision cụ thể; không khớp thì lỗi. Nó cũng chống trùng theo `eventId` khi append lặp trong thời gian ngắn ([KurrentDB Java client](https://docs.kurrent.io/clients/java/v1.2/appending-events)). Lưu ý chữ "trong thời gian ngắn": đừng coi đó là bảo đảm idempotency vĩnh viễn.

---

## 2. Ghi: optimistic concurrency theo stream

Hai writer cùng đọc stream `order-1` đang rỗng, cùng ghi version 1. Index unique chỉ cho một bên; bên kia nhận `23505 unique_violation` (đã chạy thật, mục 8). Đây là kiểm tra-rồi-ghi an toàn mà không cần khoá lúc đọc, vì ràng buộc duy nhất được kiểm ở lúc chèn index (xem [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi]]).

Phản ứng đúng khi thua **không phải** ghi lại cùng sự kiện với version mới: phải nạp lại stream và **quyết định lại**, vì sự kiện mới chen vào có thể làm lệnh không còn hợp lệ ([Azure](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing) mô tả cùng vòng reload–đánh giá lại–retry).

Ca khó hơn là **không biết kết quả**: gửi `COMMIT` thì mất kết nối. Retry có thể nhận `23505` vì chính mình đã ghi thành công. Thêm cột `command_id` với ràng buộc unique (hoặc bảng `processed_commands`) ghi cùng transaction; khi retry, tra `command_id` trước.

---

## 3. Đọc: thứ tự toàn cục và cái lỗ

Projection xuyên stream cần "cho tôi mọi thứ mới hơn vị trí P". Cách hiển nhiên là `global_seq > P`. Nó sai.

![[Database-Mastery/assets/dbm-log-02-commit-trai-thu-tu.svg]]

`nextval` cấp giá trị riêng cho từng session và giá trị đó không được thu hồi khi transaction abort, nên sequence không liền mạch ([functions-sequence](https://www.postgresql.org/docs/18/functions-sequence.html)). Quan trọng hơn: T1 lấy 1, T2 lấy 2, T2 commit trước. Người đọc thấy 2, đặt checkpoint 2; khi 1 hiện ra thì nó nằm **sau lưng**. Không có lỗi nào được ném ra.

Vì lỗ có hai loại (đang chờ commit, hoặc vĩnh viễn do rollback), người đọc không thể phân biệt chỉ bằng con số.

### 3.1 Cách A: chỉ đọc phần đã chín

`pg_snapshot_xmin(pg_current_snapshot())` là transaction ID nhỏ nhất còn đang chạy; mọi ID nhỏ hơn đã kết thúc ([functions-info](https://www.postgresql.org/docs/18/functions-info.html)). Do đó các dòng có `tx_id < xmin` là tập **đã đóng băng**: sau này không thể xuất hiện thêm dòng nào có `tx_id` trong vùng đó.

```sql
select tx_id, global_seq, stream_id, version, type, data
from events
where (tx_id, global_seq) > (:last_tx::xid8, :last_seq)
  and tx_id < pg_snapshot_xmin(pg_current_snapshot())
order by tx_id, global_seq
limit 500;
```

Checkpoint là **cặp** `(tx_id, global_seq)`. Thứ tự này không phải thứ tự commit, cũng không phải thứ tự `global_seq`; nó chỉ cần ổn định và không chèn lùi.

### 3.2 Cách B: tuần tự hoá ghi

Mỗi append cập nhật một hàng đếm rồi mới chèn; khoá hàng giữ tới commit, nên thứ tự số trùng thứ tự commit và không có lỗ:

```sql
with h as (update head set n = n + 1 returning n)
insert into ev_b(pos, v) select n, 'x' from h;
```

Cái giá đo được trên máy lab (2 vCPU, 16 client, 8 giây mỗi lượt, mỗi transaction chèn thêm `pg_sleep(0.002)` để giả lập việc khác trước commit; chạy 2 lượt):

| Cách | TPS lượt 1 / lượt 2 | Latency trung bình |
|---|---|---|
| Identity (song song) | 5685 / 5796 | ~2,8 ms |
| Hàng đếm toàn cục | 361 / 363 | ~44 ms |

Con số chỉ đúng cho kịch bản này. Ý nghĩa bền vững: với khoá toàn cục, thông lượng bị chặn bởi `1 / thời gian giữ khoá`, thêm client chỉ làm hàng chờ dài ra. Chấp nhận được khi tải ghi thấp và transaction rất ngắn.

### 3.3 Cách C: high water mark trong ứng dụng

Marten (event store trên PostgreSQL cho .NET) giữ một mốc chỉ tiến qua dải liên tục và **dừng ở lỗ**; lỗ tồn tại quá `StaleSequenceThreshold` (mặc định 3 giây) thì được xét bỏ qua, mặc định có kiểm tra xem còn transaction sống nào có thể lấp nó ([Marten async daemon](https://martendb.io/events/projections/async-daemon)). Tài liệu cũng nói thẳng: sự kiện commit vào dải đã bị bỏ qua là "late event" mà projection đã đi qua sẽ không thấy; phát hiện late event là tuỳ chọn. Đây là đánh đổi giữa **đứng chờ** và **có thể bỏ sót**.

| | A: dưới `xmin` | B: hàng đếm | C: high water mark |
|---|---|---|---|
| Ghi | Song song | Tuần tự | Song song |
| Bỏ sót | Không (trừ bẫy 7.3 về thứ tự) | Không | Có thể, khi ép bỏ lỗ |
| Đứng chờ | Theo transaction lâu nhất | Không có lỗ | Tới ngưỡng |

---

## 4. Projection: hiệu ứng đúng một lần

Quy tắc: **read model và checkpoint commit trong cùng một transaction**.

```sql
begin;
select pos from ckpt where name = 'order_summary' for update;  -- chỉ một worker
-- đọc lô sự kiện sau pos, áp vào read model
update ckpt set pos = :new_pos where name = 'order_summary';
commit;
```

Chết giữa chừng thì cả hai rollback, lô được đọc lại (lab 8 cho thấy read model vẫn rỗng sau lần "chết"). Marten dùng đúng cách này và tài liệu gọi việc phát là at-least-once: việc làm **ngoài** session lưu trữ (gọi HTTP, gửi mail) không rollback được nên có thể lặp ([Marten](https://martendb.io/events/projections/async-daemon)).

Nếu read model ở database khác (search engine, cache), không có transaction chung. Khi đó mỗi phép áp phải idempotent: lưu version cuối trên từng document và bỏ qua sự kiện có version ≤ giá trị đó. Đây cũng là lưới an toàn cho bẫy thứ tự ở 7.3.

Đẩy sự kiện sang broker cho service khác là bài toán [[Microservices-Patterns/Transactional-Outbox|outbox]]/[[Microservices-Patterns/Debezium-CDC-Deep-Dive|CDC]]; bảng sự kiện chính là outbox sẵn có, nhưng người đọc bằng polling gặp **đúng cái lỗ** ở mục 3. CDC đọc WAL phát theo thứ tự commit (logical decoding giải mã các transaction đồng thời theo thứ tự commit, [logicaldecoding.sgml](https://raw.githubusercontent.com/postgres/postgres/REL_18_1/doc/src/sgml/logicaldecoding.sgml); xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]]) nên tránh được.

---

## 5. Rebuild

Rebuild là xoá read model, đặt checkpoint về 0, đọc lại. Trong thực tế nên dựng **bản mới bên cạnh** (bảng `order_summary_v2` với checkpoint riêng), chờ bắt kịp, đổi view hoặc cấu hình đọc, rồi bỏ bản cũ: tránh khoảng thời gian read model rỗng. Code projection phải tất định: không đọc đồng hồ hiện tại, không gọi dịch vụ ngoài mà kết quả đổi theo thời gian; thứ gì cần thì ghi sẵn vào sự kiện lúc quyết định.

Thời gian rebuild ≈ số sự kiện / thông lượng projector. Đo số này định kỳ: nó là RTO của read model.

---

## 6. Snapshot

Snapshot lưu state tại version N để chỉ phải replay phần sau. Nó là tối ưu, luồng sự kiện vẫn là nguồn sự thật và snapshot dựng lại được ([Azure](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)).

```sql
create table snapshots(
  stream_id text, version int, state_schema int, state jsonb,
  primary key (stream_id, version)
);
-- chỉ dùng snapshot khớp phiên bản code
select version, state from snapshots
where stream_id = $1 and state_schema = $2 order by version desc limit 1;
```

Cột `state_schema` là điểm hay bị thiếu: đổi logic `fold` mà vẫn nạp snapshot cũ thì state sai **âm thầm**. Tạo snapshot bất đồng bộ, không nằm trên đường ghi. Stream vài chục sự kiện thì không cần snapshot; nếu stream phình vô hạn thì thường ranh giới aggregate đang sai, nên tách theo chu kỳ (mỗi kỳ kế toán một stream).

---

## 7. Những vấn đề hóc búa

### 7.1 Retry sau khi không biết kết quả
**Hiện tượng:** sự kiện trùng, hoặc người dùng nhận lỗi conflict cho lệnh đã thành công. **Cơ chế:** phản hồi `COMMIT` mất, client không phân biệt được hai kết cục. **Xử lý:** `command_id` unique cùng transaction. **Đo:** đếm `23505` tách theo constraint. **Giới hạn:** dịch vụ ngoài mà lệnh gọi phải có idempotency key riêng.

### 7.2 Projection lặng lẽ thiếu dòng
**Hiện tượng:** tổng trên read model lệch vài đơn vị, không log lỗi. **Cơ chế:** lỗ ở mục 3, chỉ xuất hiện dưới tải đồng thời nên test tuần tự không bắt được. **Phát hiện:** job đối soát so `count/max(version)` theo stream giữa nguồn và read model. **Xử lý:** đổi cách đọc (A, B hoặc C) rồi rebuild.

### 7.3 Cách A đảo thứ tự trong một stream

![[Database-Mastery/assets/dbm-log-02-tx-id-cap-som.svg]]

**Hiện tượng:** projector nhận `version 2` trước `version 1`. **Cơ chế:** XID được cấp ở **lần ghi đầu tiên** của transaction ([functions-info](https://www.postgresql.org/docs/18/functions-info.html)), không phải lúc append. T1 ghi bảng khác trước (nhận XID nhỏ), T2 sau đó ghi stream C version 1 và commit, rồi T1 append version 2. Sắp theo `(tx_id, global_seq)` đặt v2 trước v1. Tôi tái hiện được đúng như vậy trên 16.16.

**Xử lý:** (a) với transaction chỉ append **một** stream, để `insert` vào `events` là lệnh ghi đầu tiên: khi đó XID được cấp sau khi writer đã thấy version trước commit (`SELECT ... FOR UPDATE` cũng cấp XID, nên trước đó không được khoá hàng nào; đã kiểm trên 16.16); (b) transaction append nhiều stream thì lập luận (a) không còn đủ, nên projector phải kiểm version và đọc bù từ stream khi thấy nhảy cóc. **Đo:** đếm lần projector gặp `version != last_version + 1`.

### 7.4 Một transaction dài làm đứng mọi projector
**Hiện tượng:** projection trễ hàng phút dù ghi vẫn chạy. **Cơ chế:** `xmin` bị giữ bởi transaction ghi cũ nhất, **kể cả transaction không liên quan**. Trong lab, một transaction ghi mở ở **database khác** cùng cluster đã làm truy vấn trả về 0 dòng; nó rollback thì đọc được 1. **Đo:** tuổi của `backend_xid` cũ nhất trong `pg_stat_activity`; lag = now − thời điểm sự kiện cuối đã xử lý. **Xử lý:** đặt `transaction_timeout`/`idle_in_transaction_session_timeout` (`transaction_timeout` có từ PostgreSQL 17, [release notes](https://raw.githubusercontent.com/postgres/postgres/REL_17_0/doc/src/sgml/release-17.sgml)), không đặt event store chung cluster với batch ghi dài. Cùng họ vấn đề với xmin horizon của vacuum ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]]).

### 7.5 Sự kiện năm ngoái, code năm nay
**Hiện tượng:** replay ném lỗi deserialize, hoặc tệ hơn, hiểu sai nghĩa. **Cơ chế:** schema nằm trong code, dữ liệu bất biến. **Xử lý** theo thứ tự ưu tiên: đọc khoan dung; version trong envelope; **upcasting** (biến đổi lúc đọc, giữ nguyên bản lưu); chuyển đổi tại chỗ là phương án cuối vì phá tính bất biến ([Azure](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)). **Phát hiện:** test CI replay một tập sự kiện mẫu của mọi phiên bản.

### 7.6 Quyền được xoá trên log bất biến
**Hai lối:** giữ dữ liệu cá nhân ngoài event store, sự kiện chỉ tham chiếu ID; hoặc crypto-shredding: mã hoá theo từng chủ thể rồi huỷ khoá, kèm chi phí mã hoá và gánh quản lý khoá ([Azure](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)). **Giới hạn hay quên:** read model, snapshot, search index và backup vẫn giữ bản rõ; phải xoá hoặc dựng lại. Huỷ khoá có được coi là "xoá" theo luật hay không là câu hỏi pháp lý, không phải kỹ thuật.

### 7.7 Khi nào đừng dùng
CRUD đơn giản, hệ sống ngắn, cần đọc nhất quán tức thì, hoặc đội chưa quen hướng sự kiện thì không nên; áp dụng chọn lọc cho phần cần lịch sử (ví dụ sổ thanh toán) ([Azure](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)). Nếu chỉ cần lịch sử thay đổi, bảng audit hoặc bitemporal rẻ hơn nhiều: [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit]].

---

## 8. Phòng thí nghiệm (đã chạy thật)

> [!info] Môi trường
> PostgreSQL 16.16 cluster riêng, cổng 55437, psycopg 3.3.11, ngày 2026-12-24.

```python
import psycopg
DSN = "host=/tmp/dbm-log-pg port=55437 user=postgres dbname=postgres"
def c(auto=False): return psycopg.connect(DSN, autocommit=auto)
a = c(True)   # tạo bảng events (DDL ở mục 1) và bảng other(x int)
ins = "insert into events(stream_id,version,type) values(%s,%s,%s) returning global_seq"
t1, t2 = c(), c()

# Lỗ do commit trái thứ tự
t1.execute(ins, ('A', 1, 'X'))              # seq 1, chưa commit
t2.execute(ins, ('B', 1, 'Y')); t2.commit() # seq 2
print(a.execute("select global_seq from events where global_seq > 0").fetchall())  # [(2,)]
t1.commit()
print(a.execute("select global_seq from events where global_seq > 2").fetchall())  # []

# Bẫy XID cấp sớm (truncate events trước)
t1.execute("insert into other values(1)")
t2.execute(ins, ('C', 1, 'Opened')); t2.commit()
t1.execute(ins, ('C', 2, 'Closed')); t1.commit()
print(a.execute("""select version from events
  where tx_id < pg_snapshot_xmin(pg_current_snapshot())
  order by tx_id, global_seq""").fetchall())                               # [(2,), (1,)]
```

Kết quả đã quan sát:

| Thử nghiệm | Kết quả |
|---|---|
| Hai writer cùng version | Writer 2 nhận `UniqueViolation 23505` |
| Poll theo `global_seq` | Poll 1 thấy seq 2; poll sau khi T1 commit rỗng: mất seq 1 |
| Poll theo cách A | Poll 1 rỗng (chờ T1); poll 2 trả cả seq 1 và 2 |
| XID cấp sớm | Đọc ra `C v2` rồi `C v1` |
| Projector chết trước khi lưu checkpoint | Read model rỗng; chạy lại 2 lần vẫn đúng `('C', 2)` |
| Transaction ghi mở ở database khác | Đọc được 0 dòng; sau khi nó kết thúc đọc được 1 |

**Chưa chạy:** Marten, KurrentDB, crypto-shredding.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Có `bigserial` là có thứ tự sự kiện"
> Chỉ là thứ tự **cấp số**, không phải thứ tự nhìn thấy, và có lỗ.

> [!question]- "Dùng `timestamp > last_seen` thì ổn"
> Cùng bệnh, thêm trùng giá trị và lệch đồng hồ.

> [!question]- "Event sourcing bắt buộc phải có Kafka"
> Không. `ProducerRecord` của Kafka chỉ mang topic, partition, timestamp, key, value và header, không có trường "expected version" ([source](https://raw.githubusercontent.com/apache/kafka/4.4.0/clients/src/main/java/org/apache/kafka/clients/producer/ProducerRecord.java)), nên chỗ kiểm tra điều kiện ghi vẫn cần thiết. Xem [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01]].

> [!question]- "Snapshot là backup"
> Snapshot dựng từ sự kiện, không dựng ngược lại được.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao unique `(stream_id, version)` đủ thay `SELECT ... FOR UPDATE`?
> Hai writer cùng tính một version; index unique chỉ cho một bên commit. Bên thua nạp lại và quyết định lại.

> [!question]- Câu 2. Vì sao `tx_id < xmin` không thể bị chèn lùi?
> Mọi transaction dưới `xmin` đã kết thúc; transaction mới luôn nhận ID lớn hơn.

> [!question]- Câu 3. Khi nào chọn hàng đếm toàn cục?
> Ghi thấp, transaction ngắn, cần thứ tự liền mạch đơn giản.

> [!question]- Câu 4. Projector gửi email trong vòng áp sự kiện. Rủi ro?
> Rollback không thu hồi email; lô chạy lại sẽ gửi lần nữa. Ghi ý định gửi vào outbox cùng transaction rồi gửi với idempotency key.

> [!question]- Câu 5. Đổi công thức tính state, cần làm gì với snapshot?
> Tăng `state_schema` để snapshot cũ bị bỏ qua và dựng lại.

---

## 11. Checklist

- [ ] Ràng buộc unique theo stream và `command_id`.
- [ ] Cách đọc toàn cục đã chọn rõ (A/B/C) và có test đồng thời chứng minh không sót.
- [ ] Projector kiểm version liên tục trong stream.
- [ ] Cảnh báo lag theo thời gian và tuổi transaction cũ nhất.
- [ ] Đã đo thời gian rebuild.
- [ ] Có upcaster và test replay mọi phiên bản sự kiện.
- [ ] Kế hoạch xoá dữ liệu cá nhân bao cả read model và backup.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng nhánh: [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01]] · [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03]]
- [[Microservices-Patterns/Event-Sourcing]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[Microservices-Patterns/Transactional-Outbox]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Sự kiện bất biến, bù thay vì sửa, versioning/upcasting, snapshot, crypto-shredding, khi nào không dùng | S1 |
| `nextval` không thu hồi, sequence không gapless | S2 |
| `xid8`, snapshot, `xmin`, XID cấp khi ghi lần đầu | S3 |
| High water mark, ngưỡng 3 giây, late event, commit chung progression | S4 |
| Expected revision và chống trùng theo eventId | S5 |
| Hành vi quan sát trong lab, số TPS | Tôi chạy trên PostgreSQL 16.16 |

- **S1** https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing
- **S2** https://www.postgresql.org/docs/18/functions-sequence.html
- **S3** https://www.postgresql.org/docs/18/functions-info.html
- **S4** https://martendb.io/events/projections/async-daemon
- **S5** https://docs.kurrent.io/clients/java/v1.2/appending-events

> [!warning] Lưu ý trung thực
> - Rà soát 2026-12-24 đã đối chiếu tên KurrentDB, thứ tự commit của logical decoding, `transaction_timeout` từ PostgreSQL 17 (link đặt ngay trong bài) và chạy lại lab mục 8 (trừ dòng projector chết giữa chừng và số TPS).
> - Lập luận "insert sự kiện là lệnh ghi đầu tiên thì không đảo thứ tự trong stream" là suy luận của tôi, chỉ cho transaction append một stream; chưa kiểm chứng vét cạn.
> - TPS phụ thuộc máy 2 vCPU và `pg_sleep` giả lập; đừng dùng làm số capacity.
> - Trang Marten chỉ được đọc một phần.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]] · [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
