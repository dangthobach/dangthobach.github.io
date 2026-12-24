---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, logical-decoding, cdc, replication-slot, pgoutput, publication, debezium, learning]
aliases: [PostgreSQL logical decoding, PostgreSQL CDC, output plugin, logical replication slot, pgoutput, catalog_xmin]
---

# REL-PG-26 — PostgreSQL: logical decoding và CDC

> **Bài này dành cho ai?** Bạn đang (hoặc sắp) đẩy thay đổi từ PostgreSQL sang Kafka, search engine hay kho phân tích bằng CDC, và cần biết chính xác database hứa gì về thứ tự, độ trùng, độ đầy đủ, và cái giá nó trả để giữ lời.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Phần replica identity, DDL, sequence và xung đột apply của logical replication đã có ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]]; bài này đi xuống tầng giải mã và vòng đời slot.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. WAL ghi theo page vật lý, làm sao dựng lại được "UPDATE hàng này của bảng kia"?
> 2. Hai transaction ghi xen kẽ, consumer nhận theo thứ tự nào?
> 3. Vì sao consumer đã đọc hết mà WAL vẫn phình?
> 4. Vì sao tạo slot có thể treo nhiều phút?
> 5. Sau khi server crash, consumer có thể nhận trùng không?
> 6. Cột lớn không đổi trong `UPDATE` xuất hiện thế nào trong sự kiện CDC?

> [!summary] TL;DR
> 1. Logical decoding đọc WAL, tra catalog **theo đúng thời điểm trong quá khứ**, rồi đưa thay đổi mức hàng cho một **output plugin**.
> 2. Transaction được gom trong *reorder buffer* và phát theo **thứ tự commit**; transaction abort không bao giờ được phát (trừ chế độ streaming, nơi consumer nhận lệnh abort).
> 3. **Replication slot** giữ hai thứ: WAL (`restart_lsn`) và phiên bản catalog cũ (`catalog_xmin`).
> 4. Một transaction mở lâu giữ `restart_lsn` lại dù consumer đã xác nhận xa hơn nhiều.
> 5. Giao nhận là **at-least-once** xét qua crash: vị trí slot được ghi bền không đồng bộ với xác nhận.
> 6. DDL không nằm trong dòng sự kiện; giá trị TOAST không đổi chỉ được đánh dấu chứ không gửi lại.

---

## 0. Ẩn dụ: người chép biên bản từ băng ghi âm

WAL giống băng ghi âm một phòng họp nhiều bàn nói cùng lúc: đủ để dựng lại mọi thứ nhưng lộn xộn. Logical decoding là người chép biên bản: nghe băng, tách lời theo từng bàn, chỉ ghi vào biên bản khi bàn đó **chốt** (commit), và phải tra "sơ đồ chỗ ngồi của hôm đó" (catalog cũ) để biết ai là ai. Replication slot là cái kẹp đánh dấu trên băng: chừng nào chưa chép xong, không ai được xoá đoạn băng phía sau kẹp.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Hiện hành: **PostgreSQL 19** (2026-11-19); còn hỗ trợ 19, 18, 17, 16, 15. [V1][V2]
> - **18**: mặc định `streaming` của `CREATE SUBSCRIPTION` là `parallel`; publish được generated column; có `idle_replication_slot_timeout`. [V3]
> - **19**: `wal_level = replica` có thể tự nâng lên mức đủ cho logical decoding khi có slot (xem `effective_wal_level`); đồng bộ sequence cho logical replication; publication `FOR ALL TABLES` cho phép loại trừ bảng bằng `EXCEPT`. [V2]
> - Failover logical slot (đồng bộ slot sang standby) được mô tả trong tài liệu hiện hành [W1]; tính năng này có **từ bản 17**. [P1]
> - Lab của bài chạy trên **16.16**.

---

## 2. Cơ chế: từ record vật lý tới sự kiện logic

![[Database-Mastery/assets/dbm-rel-pg-26-reorder-buffer.svg]]

### 2.1 Vì sao cần `wal_level = logical`

WAL mức `replica` đủ để dựng lại **page**. Để dựng lại **hàng**, record phải mang thêm thông tin: khoá cũ của hàng bị sửa hoặc xoá (theo replica identity), và đủ dữ liệu về thay đổi catalog để giải mã đúng. `wal_level = logical` bổ sung những thứ đó, đổi lại WAL lớn hơn: record `UPDATE`/`DELETE` mang khoá cũ (hoặc cả hàng cũ) theo replica identity, và thay đổi trên bảng catalog ghi thêm command id để decoder dựng lại được snapshot lịch sử. [P2]

### 2.2 Đọc catalog trong quá khứ

Record chỉ chứa định danh file vật lý và byte của tuple. Muốn biết bảng nào, cột nào, kiểu gì, decoder phải đọc system catalog **như nó tồn tại tại thời điểm record được ghi** (historic snapshot), vì từ đó tới lúc giải mã bảng có thể đã `ALTER`. Hệ quả trực tiếp: PostgreSQL không được VACUUM các phiên bản catalog cũ mà slot còn cần. Đó là `catalog_xmin`. [W5]

Bảng của người dùng thì **không** đọc được theo cách này: output plugin chỉ được truy cập catalog hệ thống và những bảng khai báo `user_catalog_table = true`. [W2]

### 2.3 Reorder buffer

WAL là dòng xen kẽ của mọi transaction. Walsender gom thay đổi theo transaction, và khi gặp commit mới gọi plugin: `begin`, từng `change`, `commit`. [W2] Ba bất biến:

- Phát theo **thứ tự commit**, không theo thứ tự ghi hay thứ tự `xid`. [W2]
- Transaction rollback không bao giờ được giải mã ra ngoài; savepoint thành công được gộp vào transaction cha. [W2]
- Chỉ transaction đã flush bền mới được giải mã; với `synchronous_commit = off`, commit có thể chưa hiện ngay. [W2]

Khi tổng dữ liệu đang gom vượt `logical_decoding_work_mem` (64 MB mỗi kết nối [W4]), có hai đường:

| Đường | Khi nào | Hệ quả |
|---|---|---|
| **Spill** ra đĩa | Mặc định của cơ chế giải mã | Bộ nhớ bị chặn, nhưng consumer chỉ nhận sau commit |
| **Stream** transaction đang dở | Plugin có callback `stream_*` và consumer bật | Transaction lớn nhất được gửi từng khối trước khi commit; consumer phải tự xử lý `stream abort` [W3] |

Ngay cả khi bật streaming, decoder vẫn có thể spill nếu gặp thay đổi chưa đủ để ghép, ví dụ mới thấy phần TOAST mà chưa thấy hàng chính. [W3]

### 2.4 Output plugin

Plugin biến thay đổi nội bộ thành định dạng cho consumer. Bắt buộc có `begin_cb`, `change_cb`, `commit_cb`; còn `truncate`, `message`, lọc origin, streaming và two-phase là tuỳ chọn. [W2]

- `test_decoding`: plugin mẫu, ra text, chỉ dùng để học và kiểm thử.
- `pgoutput`: plugin của logical replication tích hợp, ra nhị phân, lọc theo **publication**. Vì nhị phân nên phải đọc bằng `pg_logical_slot_peek_binary_changes`. Tham số gồm `proto_version` (1–4), `publication_names`, `streaming`, `two_phase`, `messages`, `origin`. [W6]

Publication quyết định bảng và loại thao tác (`insert`, `update`, `delete`, `truncate`) được phát. [W7] Slot quyết định **từ đâu** đọc. Hai thứ độc lập: nhiều slot có thể dùng chung một publication, và một slot chỉ thuộc **một database**, tại một thời điểm chỉ một consumer. [W1]

---

## 3. Replication slot: ba con trỏ

![[Database-Mastery/assets/dbm-rel-pg-26-con-tro-slot.svg]]

| Cột trong `pg_replication_slots` | Ý nghĩa [W5] |
|---|---|
| `confirmed_flush_lsn` | Consumer đã xác nhận tới đây; dữ liệu commit trước mốc này không lấy lại được |
| `restart_lsn` | WAL cũ nhất còn có thể cần; checkpoint không được xoá |
| `catalog_xmin` | VACUUM không được dọn tuple catalog bị xoá sau transaction này |
| `wal_status` | `reserved`, `extended`, `unreserved`, `lost` |
| `safe_wal_size` | Còn ghi được bao nhiêu byte WAL trước khi slot có nguy cơ `lost` (chỉ có khi đặt trần) |
| `invalidation_reason` | (bản mới) `wal_removed`, `rows_removed`, `wal_level_insufficient`, `idle_timeout` |

`restart_lsn` khác `confirmed_flush_lsn` vì reorder buffer nằm trong bộ nhớ: nếu walsender khởi động lại, nó phải đọc lại WAL từ trước khi **transaction cũ nhất còn đang mở** bắt đầu để gom lại đủ thay đổi của transaction đó.

### 3.1 Khởi tạo: điểm nhất quán và snapshot

Khi tạo logical slot, decoder chưa biết gì về các transaction đang chạy dở: WAL trước đó của chúng không được gom. Vì vậy nó phải **đợi** các transaction đang mở (có `xid`) kết thúc mới đạt điểm nhất quán. Lab: một transaction giữ 5 giây làm lệnh tạo slot chờ 3,97 giây, `pg_locks` cho thấy phiên tạo slot chờ `ShareLock` trên `transactionid`.

Qua giao thức replication, lệnh `CREATE_REPLICATION_SLOT` còn **export một snapshot** khớp đúng điểm bắt đầu của slot. [W1] Đây là nền của "snapshot + stream": mở transaction dùng `SET TRANSACTION SNAPSHOT`, copy toàn bộ bảng, rồi đọc slot từ điểm đó; không thiếu và không trùng ở mối nối. Logical replication tích hợp làm tương tự theo từng bảng: mỗi *table sync worker* tạo slot riêng, copy, đuổi kịp rồi trả quyền cho apply worker chính. [W8]

---

## 4. Những vấn đề hóc búa

### Vấn đề 1 — Consumer đuổi kịp nhưng WAL vẫn phình: transaction mở lâu

**Hiện tượng.** Dashboard CDC báo lag gần bằng 0, mà `pg_wal` tăng hàng chục GB.

**Nguyên nhân.** `restart_lsn` không thể vượt qua điểm bắt đầu của transaction cũ nhất còn mở, dù transaction đó chỉ ghi **một** hàng rồi ngồi im.

**Đo được (lab).** Một transaction `INSERT` một hàng rồi ngủ 8 giây; trong lúc đó ghi ba đợt vào bảng khác, consumer đọc hết sau mỗi đợt:

| Sau đợt | `restart_lsn` | `confirmed_flush_lsn` | WAL giữ |
|---|---|---|---|
| 1 | 0/199E078 | 0/34AAF08 | 27 MB |
| 2 | 0/199E078 | 0/4F9B088 | 54 MB |
| 3 | 0/199E078 | 0/6A8BCA8 | 81 MB |
| Sau khi nó commit | 0/6A8DE00 | 0/6A8DEB0 | 176 byte |

**Cách phát hiện.** Theo dõi `pg_current_wal_lsn() - restart_lsn` **tách riêng** khỏi `- confirmed_flush_lsn`; soi `pg_stat_activity.xact_start` và `pg_prepared_xacts` (transaction prepared bỏ quên cũng giữ).

**Xử lý.** `idle_in_transaction_session_timeout` và `transaction_timeout` (từ 17 [P1]); chia job ghi dài thành nhiều transaction nhỏ.

### Vấn đề 2 — Slot giữ catalog: bloat không nằm ở bảng của bạn

**Hiện tượng.** `pg_attribute`, `pg_class` phình; lập kế hoạch truy vấn chậm dần; ứng dụng dùng nhiều bảng tạm.

**Nguyên nhân.** `catalog_xmin` đứng yên thì mọi phiên bản catalog chết sau đó đều phải giữ. Mỗi `CREATE TEMP TABLE` / `DROP` để lại hàng chết trong catalog.

**Đo được.** Slot không được đọc, tạo và xoá 300 bảng tạm: `VACUUM VERBOSE pg_attribute` báo **5.700 tuple chết chưa dọn được**, `removable cutoff` cách hiện tại 600 xid. Xoá slot rồi vacuum lại: dọn hết 5.700.

**Giới hạn.** `max_slot_wal_keep_size` không giới hạn thứ này. Tài liệu cảnh báo slot bỏ quên còn có thể tiến tới mức buộc dừng server để tránh wraparound. [W1]

**Xử lý.** Cảnh báo theo `age(catalog_xmin)`; xoá slot mồ côi; trên 18+ cân nhắc `idle_replication_slot_timeout` (mặc định `0` = tắt). [W9]

### Vấn đề 3 — Đặt trần WAL: mất slot thay vì mất database

**Hiện tượng.** Sau một đợt batch, connector báo `can no longer get changes from replication slot`.

**Cơ chế.** `max_slot_wal_keep_size` mặc định `-1` (giữ vô hạn) [W9]. Đặt trần thì checkpoint được phép bỏ WAL của slot quá trần và **vô hiệu** nó.

**Đo được.** Trần 32 MB, `max_wal_size` 64 MB, ghi ba đợt khi không ai đọc: đợt một `reserved` (còn 17 MB an toàn, đang giữ 30 MB), đợt hai đã `lost`. Log: `invalidating obsolete replication slot "sp"`, `exceeds the limit by 15852736 bytes`; đọc lại nhận `This slot has been invalidated because it exceeded the maximum reserved size`.

**Hệ quả thật.** Slot `lost` **không hồi phục**. Phải tạo slot mới và **snapshot lại toàn bộ**; mọi thay đổi trong khoảng trống (kể cả `DELETE`) không còn trong dòng sự kiện, nên đích phải được đối soát hoặc nạp lại từ đầu, không chỉ upsert đè.

**Xử lý.** Chọn trần theo `tốc độ sinh WAL lúc đỉnh × thời gian sự cố consumer chấp nhận được`, rồi kiểm tra đĩa chứa được; cảnh báo ở 50% trần bằng `safe_wal_size`.

### Vấn đề 4 — Gửi lại sau crash

**Hiện tượng.** Sau khi primary restart đột ngột, đích nhận lại vài transaction đã xử lý.

**Cơ chế.** Xác nhận của consumer cập nhật slot trong bộ nhớ; trạng thái xuống đĩa vào những thời điểm khác (checkpoint, hoặc khi `restart_lsn`/`catalog_xmin` tiến). Tài liệu nói rõ sau crash slot có thể lùi về LSN cũ hơn và gửi lại. [W1]

**Đo được.** Đọc transaction kết thúc ở `0/199E078`, `confirmed_flush_lsn` là `0/199E078`. Dừng server bằng `-m immediate`. Khởi động lại: `confirmed_flush_lsn` là **`0/199DBF8`**, và cùng transaction (cùng xid 759, cùng LSN) được phát lần nữa. Một lần thử khác, khi slot vừa được lưu do `restart_lsn` tiến, thì không trùng; nghĩa là hiện tượng **phụ thuộc thời điểm**, test một lần không thấy không có nghĩa là không có.

**Xử lý.** Consumer phải idempotent (upsert theo khoá, `DELETE` lặp vô hại), hoặc lưu LSN commit đã áp dụng **cùng transaction** với dữ liệu ở đích và bỏ qua sự kiện cũ. Logical replication tích hợp dùng *replication origin* cho việc này. [W1]

Lưu ý: khoá khử trùng nên là **LSN commit**, không phải `xid` (xid quay vòng) và không phải LSN của từng thay đổi (thay đổi của T ghi trước có thể được phát sau, xem vấn đề 5).

### Vấn đề 5 — Thứ tự: theo commit, không theo thời điểm ghi

**Đo được.** Phiên A `BEGIN`, chèn id=1, ngủ 1,5 giây. Phiên B chèn id=2 và commit ngay; thêm một transaction rollback id=3. Dòng sự kiện:

```
0/19923E8 | 744 | BEGIN 744
0/19923E8 | 744 | table public.orders: INSERT: id[integer]:2 ...'B-commits-first'
0/19924A8 | 744 | COMMIT 744
0/19922F8 | 743 | BEGIN 743
0/19922F8 | 743 | table public.orders: INSERT: id[integer]:1 ...'A-first-to-start'
0/1992588 | 743 | COMMIT 743
```

LSN của các dòng **không tăng đơn điệu**; LSN của dòng `COMMIT` thì tăng. Hàng rollback không xuất hiện.

**Hệ quả.** Đừng suy thứ tự nghiệp vụ từ `created_at` hay sequence: hàng có id nhỏ có thể tới sau. Đây cũng là lý do CDC đúng đắn hơn cách polling `WHERE updated_at > :last` (poller bỏ sót hàng commit muộn mang timestamp cũ). Ngược lại, khi consumer phân phối sang nhiều partition, thứ tự giữa các transaction bị mất trừ khi khoá partition giữ được quan hệ cần thiết.

### Vấn đề 6 — Hàng thiếu dữ liệu: replica identity và TOAST

**Đo được**, bảng có cột `note` 10.000 byte lưu ngoài hàng (TOAST):

| Thao tác | Sự kiện |
|---|---|
| `UPDATE status` (identity mặc định) | khoá `id`, `status` mới, `note: unchanged-toast-datum` |
| `UPDATE id` (đổi khoá) | có thêm `old-key: id:10` trước `new-tuple` |
| `UPDATE` sau `REPLICA IDENTITY FULL` | `old-key` mang **cả hàng cũ**, gồm `note` đầy đủ |
| `DELETE` với `FULL` | mang cả hàng cũ |

**Cơ chế.** `UPDATE` không sửa giá trị TOAST thì WAL không chứa lại giá trị đó, nên decoder không có gì để gửi. Giao thức `pgoutput` đánh dấu cột bằng byte `u` thay vì dữ liệu. [W10] Với khoá không đổi và identity không phải `FULL`, message `UPDATE` không có phần dữ liệu cũ. [W10]

**Bẫy.** Consumer ghi đè nguyên hàng ở đích sẽ thay nội dung thật bằng chuỗi placeholder hoặc `NULL`. Consumer phải **merge** (chỉ cập nhật cột có giá trị), hoặc bảng đặt `REPLICA IDENTITY FULL` và chấp nhận WAL lớn hơn (mỗi `UPDATE`/`DELETE` ghi thêm hàng cũ). Với `FULL`, giá trị TOAST không đổi có đủ trong phần hàng cũ, còn phần hàng mới **vẫn** ghi `unchanged-toast-datum` (kiểm lại trên 16.16 với `test_decoding`), nên consumer phải lấy giá trị từ phần hàng cũ. Debezium thay giá trị không cung cấp được bằng `unavailable.value.placeholder` [D1]. Về chi phí: trên 16.16, `UPDATE` một cột `int` của 100.000 hàng (mỗi hàng kèm chuỗi 320 byte) sinh khoảng 93 MB WAL với identity mặc định và 127 MB với `FULL`; tỷ lệ thật tuỳ độ rộng hàng.

### Vấn đề 7 — Những thứ không đi theo dòng sự kiện

- **DDL** không được phát. Trong lab, `ADD COLUMN extra` không tạo sự kiện thay đổi, chỉ có một cặp `BEGIN/COMMIT` rỗng; hàng sau đó tự nhiên có thêm cột `extra`. Consumer chỉ biết schema đổi khi thấy hình dạng hàng đổi.
- **Publication tạo sau thay đổi.** Tạo slot `pgoutput`, ghi một hàng, **rồi** mới `CREATE PUBLICATION p2`, và đọc slot với `p2`. Catalog được đọc theo thời điểm của record, lúc đó publication chưa tồn tại. Hành vi **khác nhau theo phiên bản**:
  - **16 và 17**: lỗi `publication "p2" does not exist`, kèm `in the change callback` (quan sát trên 16.16; mã 17 cũng gọi `GetPublicationByName` ở chế độ báo lỗi). Slot kẹt ở đó. [P3]
  - **18 và 19**: chỉ có `WARNING: skipped loading publication "p2"` rồi giải mã đi tiếp [P4]. Slot không kẹt, nhưng các thay đổi mà lẽ ra `p2` phải phát, ghi trước khi nó tồn tại, **bị bỏ qua mà không có lỗi**. Phần này đọc từ mã nguồn, chưa chạy lab.

  Quy tắc cho mọi phiên bản: **tạo publication trước, tạo slot sau**, và trên 18+ cảnh báo theo dòng `skipped loading publication` trong log.
- **Database khác.** WAL là chung cho cả cluster còn slot thuộc một database. Database được theo dõi ít ghi, database khác ghi nhiều: consumer hiếm khi có sự kiện để xác nhận, WAL dồn lại. Tài liệu Debezium khuyên bật `heartbeat.interval.ms` và phát sinh thay đổi định kỳ trong database được theo dõi. [D1] Không cần bảng heartbeat cũng có thể dùng `pg_logical_emit_message(true,'hb','tick')`: lab thấy `message: transactional: 1 prefix: hb ... content:tick` trong dòng sự kiện (với `pgoutput` phải bật `messages`). Connector Debezium 3.8 có loại sự kiện *message* cho việc này, qua `pgoutput` trên PostgreSQL 14+ [D1]; connector khác cần kiểm riêng. Lưu ý thêm từ tài liệu Debezium: nếu heartbeat dùng một bảng, bảng đó phải nằm trong publication. [D1]
- **Failover.** Slot vật lý nằm trên primary; standby được promote không có slot trừ khi bật failover slot: `failover = true` khi tạo, `sync_replication_slots` trên standby, `primary_slot_name`, `hot_standby_feedback`, `primary_conninfo` **có `dbname`** hợp lệ, và nên đặt `synchronized_standby_slots` để consumer không chạy trước standby. [W1][W9] Không có các thứ đó, failover đồng nghĩa một lần snapshot lại.

---

## 5. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL **16.16** (Ubuntu 24.04), một instance riêng, `wal_level = logical`, ngày 2026-12-24.

```sql
create table orders(id int primary key, status text, note text);
select pg_create_logical_replication_slot('s','test_decoding');

-- 1. thứ tự commit: phiên A "begin; insert id=1; pg_sleep(1.5); commit",
--    phiên B chèn id=2 rồi một transaction rollback id=3
select lsn,xid,data from pg_logical_slot_peek_changes('s',null,null);
select count(*) from pg_logical_slot_get_changes('s',null,null);  -- 11 dòng
select count(*) from pg_logical_slot_get_changes('s',null,null);  -- 0: get tiêu thụ, peek thì không

-- 2. TOAST và replica identity
alter table orders alter column note set storage external;
insert into orders values (10,'x',repeat('z',10000));
update orders set status='y' where id=10;
update orders set id=11 where id=10;
alter table orders replica identity full;
update orders set status='w' where id=11;
delete from orders where id=11;

-- 3. spill
alter system set logical_decoding_work_mem='64kB'; select pg_reload_conf();
select pg_create_logical_replication_slot('sp','test_decoding');
create table filler(x text);
insert into filler select repeat('k',100) from generate_series(1,20000);
select count(*) from pg_logical_slot_peek_changes('sp',null,null);
select spill_txns,spill_count,spill_bytes,stream_txns from pg_stat_replication_slots;
```

Phần spill: `spill_txns=1, spill_count=73, spill_bytes≈4629 kB, stream_txns=0`. Đọc lại cùng slot với tuỳ chọn `'stream-changes','1'`: nhận 73 cặp "opening/closing a streamed block" và một "committing streamed transaction", `stream_count=73`.

Phần `pgoutput` (đọc byte đầu mỗi message của một transaction insert + update):

```sql
select lsn, chr(get_byte(data,0)), length(data)
from pg_logical_slot_peek_binary_changes('po',null,null,'proto_version','1','publication_names','p');
-- B (begin), R (mô tả relation), I, U, C (commit)
```

Các lab transaction mở, catalog, trần WAL, crash: số liệu như ở mục 4. Lab crash dùng `pg_ctl -m immediate stop`, chỉ chạy trên instance thử.

**Chưa chạy:** failover slot, `idle_replication_slot_timeout`, streaming song song, mọi thứ cần Debezium/Kafka.

---

## 6. Chọn thiết kế

| Nhu cầu | Cách | Đánh đổi |
|---|---|---|
| Bản sao bảng sang PostgreSQL khác | Publication/subscription | Tự lo DDL, sequence, xung đột ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]]) |
| Đẩy sự kiện sang hệ khác | CDC đọc slot `pgoutput` | Vận hành slot; sự kiện theo hình dạng bảng, không theo ý định nghiệp vụ |
| Sự kiện nghiệp vụ có hợp đồng rõ | Bảng outbox + CDC | Thêm một lần ghi; phải dọn outbox (partition rồi `DROP` rẻ hơn `DELETE`) |
| Outbox không cần bảng | `pg_logical_emit_message` transactional | Không truy vấn lại được; consumer phải hỗ trợ message |
| Đồng bộ thưa, không cần thấy `DELETE` | Polling theo cột phiên bản | Bỏ sót nếu không tính commit muộn |

---

## 7. Hiểu lầm thường gặp

> [!question]- "CDC là exactly-once vì đọc từ WAL?"
> WAL đúng một lần, nhưng vị trí consumer có thể lùi sau crash. Exactly-once là việc của đích. [W1]

> [!question]- "Lag bằng 0 nghĩa là slot vô hại?"
> `restart_lsn` và `catalog_xmin` có thể vẫn đứng yên.

> [!question]- "`wal_level=logical` là đủ, slot chỉ là con trỏ?"
> Slot là lời hứa giữ WAL và catalog, tồn tại cả khi không ai kết nối. [W1]

> [!question]- "Sự kiện `UPDATE` luôn có đủ hàng cũ và mới?"
> Mặc định không có hàng cũ (trừ khoá khi khoá đổi), và cột TOAST không đổi không được gửi. [W10]

> [!question]- "Publication lọc dữ liệu nên WAL giữ ít hơn?"
> Lọc diễn ra khi phát; WAL bị giữ theo vị trí, không theo bảng.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Một migration backfill 200 triệu hàng trong một transaction. CDC chịu gì?
> Consumer không nhận gì tới khi commit (nếu không streaming), decoder spill ra đĩa, `restart_lsn` đứng suốt thời gian đó, rồi một đợt sự kiện khổng lồ. Chia lô nhỏ.

> [!question]- Câu 2. `age(catalog_xmin)` tăng đều nhưng `restart_lsn` gần hiện tại. Có thể không?
> Hai con trỏ độc lập; hãy tìm mọi nguồn giữ horizon (slot khác, `xmin` của slot vật lý, transaction dài) và đo từng cột thay vì suy từ cột kia.

> [!question]- Câu 3. Consumer lưu `lsn` của từng thay đổi và bỏ qua mọi sự kiện có lsn nhỏ hơn mức đã thấy. Sai ở đâu?
> Thay đổi của transaction commit muộn có LSN nhỏ hơn; consumer sẽ vứt dữ liệu thật. Phải so theo LSN commit.

> [!question]- Câu 4. Tạo slot mới lúc 2 giờ sáng bị treo. Nhìn đâu?
> `pg_locks` chờ `transactionid`; tìm transaction đang mở lâu hoặc prepared transaction.

---

## 9. Checklist

- [ ] Mỗi slot có chủ sở hữu, có cảnh báo cho: WAL giữ theo `restart_lsn`, `age(catalog_xmin)`, `active = false`, `wal_status <> 'reserved'`.
- [ ] `max_slot_wal_keep_size` được chọn có chủ ý, kèm runbook "slot lost → snapshot lại và đối soát".
- [ ] `idle_in_transaction_session_timeout` đã đặt.
- [ ] Publication tạo trước slot; thao tác tạo nằm trong script, không làm tay.
- [ ] Consumer idempotent theo khoá và LSN commit; xử lý cột "unchanged".
- [ ] Mọi bảng được publish có replica identity phù hợp.
- [ ] Có heartbeat nếu database được theo dõi ít ghi.
- [ ] Đã diễn tập failover: slot có còn trên primary mới không.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Ngữ nghĩa slot, một consumer, một database, gửi lại sau crash, giữ WAL và catalog, export snapshot, failover slot | W1 |
| Callback, thứ tự commit, abort, flush, truy cập catalog | W2 |
| Streaming transaction lớn, spill | W3 |
| `logical_decoding_work_mem` 64 MB | W4 |
| Cột của `pg_replication_slots` | W5 |
| Tham số `pgoutput`, cần hàm binary | W6 |
| Publication, replica identity | W7 |
| Table sync worker | W8 |
| `max_slot_wal_keep_size`, `idle_replication_slot_timeout`, slot sync | W9 |
| Byte `u`, phần `K`/`O` | W10 |
| Heartbeat, sự kiện message, placeholder TOAST | D1 |
| Failover slot, `transaction_timeout` có từ bản 17 | P1 |
| Thông tin thêm trong WAL mức `logical` | P2 |
| Publication chưa tồn tại: 16/17 báo lỗi, 18/19 bỏ qua | P3, P4 |
| `unchanged-toast-datum` ở hàng mới khi `FULL`; chi phí WAL của `FULL` | Lab trên 16.16 |
| Phiên bản | V1, V2, V3 |

- **W1** https://www.postgresql.org/docs/current/logicaldecoding-explanation.html
- **W2** https://www.postgresql.org/docs/16/logicaldecoding-output-plugin.html
- **W3** https://www.postgresql.org/docs/16/logicaldecoding-streaming.html
- **W4** https://www.postgresql.org/docs/current/runtime-config-resource.html
- **W5** https://www.postgresql.org/docs/current/view-pg-replication-slots.html
- **W6** https://www.postgresql.org/docs/current/logicaldecoding-output-plugin.html
- **W7** https://www.postgresql.org/docs/current/logical-replication-publication.html
- **W8** https://www.postgresql.org/docs/current/logical-replication-architecture.html
- **W9** https://www.postgresql.org/docs/current/runtime-config-replication.html
- **W10** https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html
- **D1** Debezium 3.8.0, connector PostgreSQL: https://raw.githubusercontent.com/debezium/debezium/v3.8.0.Final/documentation/modules/ROOT/pages/connectors/postgresql.adoc
- **P1** `release-17.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_17_0/doc/src/sgml/release-17.sgml
- **P2** `heapam.c` (19.0), `ExtractReplicaIdentity`, `log_heap_new_cid`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/access/heap/heapam.c
- **P3** `pgoutput.c` (17.0), `LoadPublications`: https://raw.githubusercontent.com/postgres/postgres/REL_17_0/src/backend/replication/pgoutput/pgoutput.c
- **P4** `pgoutput.c` (18.0 và 19.0): https://raw.githubusercontent.com/postgres/postgres/REL_18_0/src/backend/replication/pgoutput/pgoutput.c và https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/replication/pgoutput/pgoutput.c
- **V1** https://www.postgresql.org/support/versioning/
- **V2** https://www.postgresql.org/docs/19/release-19.html
- **V3** https://www.postgresql.org/docs/release/18.0/

> Lưu ý trung thực: (1) Hành vi publication trên 18/19 và toàn bộ failover slot chưa được chạy trong lab; phép đo WAL của `REPLICA IDENTITY FULL` chỉ chạy một lần trên một hình dạng hàng. (2) Cách `restart_lsn` phụ thuộc transaction cũ nhất là giải thích của tôi, khớp với lab. (3) Lab chạy trên 16.16, không phải 19. (4) Đã thay nguồn Debezium bản 2020 bằng tài liệu 3.8.0 trong mã nguồn; tôi không chạy Debezium.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat|REL-PG-25 PostgreSQL: bảo mật từ kết nối tới từng hàng]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21 PostgreSQL: replication và high availability]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|REL-MY-04 Replication và HA: binlog, GTID, semi-sync, Group Replication]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
