---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, lock-manager, fast-path, lwlock, subtransaction, slru, multixact, contention, learning]
aliases: [PostgreSQL lock manager, Fast path locking, LockManager LWLock, SubtransSLRU, Subtransaction overflow, MultiXact contention, Lock queue]
---

# REL-PG-37 — Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact

> **Bài này dành cho ai?** Bạn biết `FOR UPDATE` và deadlock ở mức SQL. Bài này đi xuống tầng dưới: khoá nằm ở đâu trong shared memory, và vì sao hệ thống có thể nghẽn khi **không ai chờ ai** theo nghĩa thông thường.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan trong track: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. PostgreSQL có mấy tầng khoá, tầng nào phát hiện deadlock?
> 2. Vì sao một `SELECT` không cắt được partition có thể làm throughput giảm hơn một nửa dù không có xung đột khoá?
> 3. Vì sao một `ALTER TABLE` đang **chờ** làm mọi `SELECT` đứng theo?
> 4. Con số 64 subtransaction có ý nghĩa gì, và vì sao một giao dịch làm chậm **mọi** giao dịch khác?
> 5. Row lock nằm ở đâu, và multixact sinh ra khi nào?
> 6. Nhìn `wait_event` nào để biết mình đang gặp loại nghẽn nào?

> [!summary] TL;DR
> 1. Ba tầng: **spinlock** (rất ngắn), **LWLock** (bảo vệ cấu trúc shared memory, không phát hiện deadlock), **heavyweight lock** (thứ thấy trong `pg_locks`, có hàng đợi và phát hiện deadlock). **Row lock** không nằm trong bảng khoá mà ghi vào tuple.
> 2. Khoá relation yếu đi **fast path** trong slot riêng của backend; hết slot thì vào bảng khoá chung chia 16 partition.
> 3. Hàng đợi khoá là FIFO có điều kiện: request mới phải xếp sau một request mạnh đang chờ.
> 4. Quá **64** subxid đang mở, snapshot của backend khác phải tra `pg_subtrans`.
> 5. Nhiều người khoá một hàng thì `xmax` trỏ tới một **MultiXactId**, tra qua hai SLRU riêng.
> 6. Phòng nghẽn chủ yếu bằng thiết kế: giao dịch ngắn, cắt partition, ít savepoint, `lock_timeout` cho DDL.

---

## 0. Ẩn dụ

Một toà nhà có sổ đăng ký phòng ở quầy lễ tân (bảng khoá chung). Vào phòng đọc bình thường thì chỉ cần ghi vào sổ tay của chính mình (fast path). Khi đội sửa chữa muốn đóng cửa phòng, họ phải đi gom ghi chép trong mọi sổ tay, rồi đứng chờ trước cửa; khách đến sau thấy đội sửa chữa đang đợi thì cũng phải xếp sau.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16**; mọi thứ của 17–19 dưới đây **chưa chạy**.
> - **17:** kích thước các SLRU cache cấu hình được (`subtransaction_buffers`, `multixact_offset_buffers`, `multixact_member_buffers`, ...); `subtransaction_buffers`, `transaction_buffers` và `commit_timestamp_buffers` mặc định tự co giãn theo `shared_buffers`. [S8]
> - **18:** số slot fast path không còn cố định 16 mà tính theo `max_locks_per_transaction`; theo commit, mỗi relation băm vào một nhóm 16 slot, tối đa 1024 nhóm. [S9]
> - **19:** `max_locks_per_transaction` mặc định đổi từ 64 sang 128; multixact members thành 64-bit; thêm view `pg_stat_lock`; `log_lock_waits` bật mặc định; một số wait event liên quan buffer đổi tên. [S10]

---

## 2. Bốn thứ cùng gọi là "khoá"

| Loại | Bảo vệ | Giữ bao lâu | Deadlock | Nhìn ở đâu |
|---|---|---|---|---|
| Spinlock | vài trường trong shared memory | vài lệnh CPU | không xử lý | gián tiếp |
| LWLock | cấu trúc dùng chung: buffer, WAL, bảng khoá, SLRU | ngắn, shared/exclusive | không phát hiện; code phải lấy theo thứ tự | `wait_event_type = LWLock` |
| Heavyweight (regular) lock | relation, transaction id, tuple, advisory... | thường tới cuối giao dịch | **có** phát hiện | `pg_locks`, `wait_event_type = Lock` |
| Row lock | một hàng | tới cuối giao dịch | thông qua khoá transactionid | header tuple (`xmax`) |

### 2.1 Bảng khoá chung

Mỗi đối tượng khoá được định danh bằng `LOCKTAG`. Bảng khoá chia thành **16 partition** theo hash của tag, mỗi partition một LWLock; phát hiện deadlock phải khoá **tất cả** partition theo thứ tự. [S2][S3] Mỗi đối tượng có một bản ghi LOCK, mỗi cặp (đối tượng, backend) một PROCLOCK kèm hàng đợi PGPROC đang chờ. [S2] Vì toàn bộ nằm trong shared memory cấp phát lúc khởi động, số khoá bị giới hạn bởi `max_locks_per_transaction × (max_connections + ...)`; tràn thì lỗi `out of shared memory` [S3][S16].

Deadlock detector không chạy liên tục: một backend chờ quá `deadlock_timeout` (mặc định 1 s [S16]) mới kiểm tra đồ thị chờ. Ngoài cạnh "cứng" (chờ người đang giữ) còn cạnh "mềm" (chờ người đứng trước trong hàng), và detector có thể **đảo thứ tự hàng đợi** để gỡ thay vì huỷ giao dịch. [S2]

### 2.2 Tám mức khoá bảng

`SELECT` lấy `ACCESS SHARE`; `SELECT ... FOR` lấy `ROW SHARE`; DML lấy `ROW EXCLUSIVE`; `VACUUM`, `ANALYZE`, `CREATE INDEX CONCURRENTLY` lấy `SHARE UPDATE EXCLUSIVE`; `CREATE INDEX` lấy `SHARE`; `DROP`, `TRUNCATE`, `VACUUM FULL`, `REINDEX` và nhiều dạng `ALTER TABLE` lấy `ACCESS EXCLUSIVE`, mức duy nhất chặn `SELECT` thường. [S4] Tên có chữ "row" vẫn là khoá **bảng**. [S4]

---

## 3. Fast path

![[Database-Mastery/assets/dbm-rel-pg-37-fastpath-queue.svg]]

### 3.1 Vấn đề nó giải

Ba mức yếu (`ACCESS SHARE`, `ROW SHARE`, `ROW EXCLUSIVE`) hầu như không xung đột nhau nhưng được lấy trên mọi bảng, mọi index, mọi truy vấn. Partition không cứu được: **một** relation luôn rơi vào đúng một partition, nên nhiều truy vấn ngắn trên cùng bảng sẽ tranh một LWLock. [S2]

### 3.2 Cách làm

- Mỗi backend có mảng slot riêng trong `PGPROC` (bản 16: `FP_LOCK_SLOTS_PER_BACKEND = 16` [S5]), được bảo vệ bằng LWLock **của riêng backend**.
- Một mảng **1024 bộ đếm** dùng chung ghi số khoá mạnh trên mỗi phân vùng băm của relation. Khác 0 thì không dùng fast path cho phân vùng đó. [S2]
- Người xin khoá mạnh (`SHARE` trở lên, trừ chính ba mức yếu) tăng bộ đếm, rồi **duyệt mảng của mọi backend**, chuyển các khoá trùng vào bảng chung để xung đột và deadlock được thấy. [S2]
- Khoá trên **virtual transaction id** của chính giao dịch cũng đi đường này. [S2]

Cột `pg_locks.fastpath` cho biết khoá đang ở đâu. Lab, bảng `p` 32 partition hash, có index:

| Truy vấn | `fastpath = t` | `fastpath = f` |
|---|---|---|
| `WHERE k = 5` (quét mọi partition) | 16 | **50** |
| `WHERE id = 5 AND k = 5` (cắt còn một) | 4 | 0 |

66 khoá gồm bảng cha, 32 partition, và index của chúng. Index được khoá cả khi plan không dùng tới hết.

Trong lab hàng đợi ở mục 6.2, ngay cả `AccessShareLock` của session đến trước cũng hiện `fastpath = f`: nó đã bị `ALTER TABLE` kéo sang bảng chung.

---

## 4. Row lock: ghi vào tuple, không ghi vào bảng khoá

PostgreSQL ghi xid người khoá vào `xmax` của tuple cùng các bit `infomask` cho biết mức khoá. Nhờ vậy khoá một triệu hàng không tốn một triệu entry trong shared memory; đổi lại, `SELECT FOR UPDATE` **làm bẩn trang** và ghi đĩa. [S4][S6]

Bốn mức và bảng xung đột [S6]:

| Đang giữ \ xin | UPDATE | NO KEY UPDATE | SHARE | KEY SHARE |
|---|---|---|---|---|
| FOR UPDATE | xung đột | xung đột | xung đột | xung đột |
| FOR NO KEY UPDATE | xung đột | xung đột | xung đột | được |
| FOR SHARE | xung đột | xung đột | được | được |
| FOR KEY SHARE | xung đột | được | được | được |

`KEY SHARE` là mức kiểm tra foreign key dùng; `UPDATE` không đụng cột khoá tự lấy `NO KEY UPDATE`, nên **sửa hàng cha không bị chặn bởi việc chèn hàng con**. [S6]

### 4.1 Chờ một hàng trông thế nào

Người đến sau không chờ "trên hàng"; nó xin `ShareLock` trên **transaction id** của người đang giữ. Để công bằng khi nhiều người chờ, trước đó nó lấy một heavyweight lock loại `tuple`; mỗi backend chỉ giữ hoặc chờ tối đa một khoá tuple tại một thời điểm. [S6]

Lab: ba session cùng `UPDATE` một hàng (`w1` giữ, `w2`, `w3` chờ):

| Session | `tuple` | `transactionid` chờ | `pg_blocking_pids` |
|---|---|---|---|
| w1 | — | — | `{}` |
| w2 | đã cấp | chờ xid của w1 | `{w1}` |
| w3 | **chờ** | — | `{w2}` |

`pg_blocking_pids` cho thấy w3 bị w2 chặn, dù w2 chưa sửa gì. Khi đọc cây khoá, hãy lần tới **gốc**.

---

## 5. MultiXact

`xmax` chỉ chứa một ID. Khi có hai người khoá trở lên, PostgreSQL thay bằng một **MultiXactId**, trỏ tới mảng thành viên gồm xid và mức khoá; thành viên có thể gồm cả một người update. Khoá được gán cho đúng **subtransaction** đã lấy nó. Vì có thể chứa update, dữ liệu `pg_multixact` phải sống qua crash và chỉ bị cắt sau khi VACUUM đã xử lý. [S6]

Lưu trữ gồm hai SLRU: `offsets` (MultiXactId → vị trí) và `members` (danh sách). Bản 16 chỉ có 8 buffer cho offsets và 16 cho members. [S7] MultiXact là bất biến: thêm một người khoá nghĩa là tạo multixact **mới** chứa toàn bộ thành viên cũ cộng người mới [S17], nên n người lần lượt khoá một hàng tốn tổng cỡ O(n²) entry thành viên.

Lab với foreign key:

| Bước | `pgrowlocks('par')` |
|---|---|
| 1 giao dịch chèn hàng con | `multi = f`, `For Key Share`, xids `{842}` |
| Giao dịch thứ 2 chèn hàng con | `multi = t`, `{Key Share, Key Share}`, xids `{842,843}` |
| Giao dịch thứ 3 `UPDATE par SET name='b'` | **không bị chặn**; phiên bản mới ở `(0,2)` mang theo cả hai khoá |

---

## 6. Những vấn đề hóc búa

### 6.1 `LWLock:LockManager`: nghẽn không cần xung đột

**Hiện tượng.** CPU cao, throughput không tăng khi thêm kết nối, `pg_locks` không có ai `granted = false`.

**Cơ chế.** Truy vấn chạm nhiều relation hơn số slot fast path. Phần tràn phải lấy và trả khoá qua 16 LWLock partition, hai lần mỗi giao dịch.

**Đo (lab).** 16 client `pgbench -M prepared` trên bảng `p` ở trên, máy 2 vCPU, lấy mẫu `pg_stat_activity`:

| Truy vấn | TPS | Mẫu `LWLock:LockManager` / mẫu CPU |
|---|---|---|
| Không cắt partition | 11 681 | **259** / 68 |
| Cắt còn một partition | 27 968 | 0 / 28 |

Chênh lệch TPS gồm cả chi phí quét 32 partition, không chỉ do khoá; phần đáng chú ý là wait event chủ đạo.

**Phát hiện.** `wait_event = 'LockManager'` chiếm đa số; đếm `pg_locks` theo `pid` với `fastpath = false`.

**Xử lý.** (1) Đưa khoá partition vào điều kiện để prune. (2) Xoá index thừa: mỗi index là một khoá mỗi lần lập kế hoạch và thực thi. (3) Giảm số partition. (4) Lên bản 18+ và xem lại `max_locks_per_transaction`. [S9] **Giới hạn:** truy vấn buộc phải quét mọi partition vẫn trả chi phí tỉ lệ số relation.

### 6.2 Một DDL đang chờ làm sập cả bảng

**Hiện tượng.** Chạy migration "chỉ thêm một cột", vài giây sau mọi request tới bảng đó timeout, pool cạn.

**Cơ chế.** `ALTER TABLE` cần `ACCESS EXCLUSIVE`, phải đợi một truy vấn dài. Request `ACCESS SHARE` đến sau **xung đột với người đang chờ**, nên được xếp sau nó thay vì vượt lên. [S2] Nhờ vậy DDL không bị bỏ đói, và cũng vì vậy cả bảng đứng hình.

**Đo (lab).**

| pid | Câu lệnh | `wait_event` | `pg_blocking_pids` |
|---|---|---|---|
| 3704 | `SELECT ...; pg_sleep(8)` | `PgSleep` | `{}` |
| 3707 | `ALTER TABLE t ADD COLUMN x` | `relation` | `{3704}` |
| 3710 | `SELECT count(*) FROM t` | `relation` | **`{3707}`** |

`SELECT` thứ ba mất 7 008 ms cho bảng 1 000 hàng.

**Xử lý.**

```sql
SET lock_timeout = '500ms';
ALTER TABLE t ADD COLUMN y int;  -- ERROR: canceling statement due to lock timeout
```

Bọc trong vòng retry có backoff. Kiểm tra giao dịch dài trước khi chạy DDL. **Giới hạn:** `lock_timeout` chỉ tính thời gian chờ, không giới hạn thời gian **giữ** khoá sau khi đã lấy được; DDL cần rewrite bảng vẫn chặn suốt thời gian chạy.

### 6.3 Subtransaction overflow

![[Database-Mastery/assets/dbm-rel-pg-37-subtrans-multixact.svg]]

**Hiện tượng.** Toàn hệ thống chậm, wait `SubtransSLRU`/`SubtransBuffer`, thường đi cùng một giao dịch dài.

**Cơ chế.** `SAVEPOINT` và khối `EXCEPTION` của PL/pgSQL tạo subtransaction; chỉ subtransaction **có ghi** mới nhận subxid, và cha trực tiếp của mỗi subxid được ghi vào `pg_subtrans`. [S11] Mỗi backend quảng bá tối đa 64 subxid đang mở trong shared memory [S11][S12]; vượt quá thì đánh dấu *overflowed*, và backend khác không còn suy được từ snapshot xid nào đang chạy, phải tra `pg_subtrans` để tìm xid cấp cao nhất. [S12]

Một trang `pg_subtrans` chứa 8192 / 4 = 2 048 xid [S13]; bản 16 có 32 buffer [S14], tức phủ 65 536 xid. Giao dịch dài giữ mốc xmin cũ, khoảng xid phải tra rộng ra; vượt cửa sổ đó thì mỗi lần tra là một lần đọc ngoài cache kèm LWLock exclusive [S18].

**Đo (lab).** Một giao dịch giữ N savepoint có ghi rồi ngủ; 8 client chạy song song `SAVEPOINT; UPDATE; SELECT 101 hàng` trong 15 s:

| N | `Subtrans blks_hit` | `blks_read` | TPS |
|---|---|---|---|
| 10 | 90 840 | 0 | 6 058 |
| 100 | **7 706 567** | **456 630** | 4 141 |

Chỉ khác số savepoint của **một** giao dịch đang ngủ. (Hai lượt chạy nối tiếp trên cùng bảng nên TPS có thể chịu thêm ảnh hưởng khác; chênh lệch ở `pg_stat_slru` mới là bằng chứng chính.)

**Phát hiện.** `SELECT * FROM pg_stat_slru WHERE name = 'Subtrans'` (bản 16; từ 17 nhãn đổi thành `subtransaction`, các nhãn multixact thành `multixact_offset`, `multixact_member` [S19]). Tìm thủ phạm: giao dịch có `xact_start` cũ; bản 16 có thể dùng `pg_stat_get_backend_subxact()` để xem số subxid và cờ overflow [S20].

**Xử lý.** Không dùng savepoint cho từng hàng trong batch (dùng `ON CONFLICT`, kiểm tra trước, hoặc chia batch thành nhiều giao dịch); cẩn thận tuỳ chọn tự tạo savepoint của driver/ORM (pgJDBC `autosave=always` đặt savepoint trước mỗi câu, mặc định là `never` [S21]); đặt `idle_in_transaction_session_timeout` và `transaction_timeout` (từ 17 [S8]); trên 17+ tăng `subtransaction_buffers`. [S8] **Giới hạn:** tăng buffer chỉ đẩy ngưỡng ra, không bỏ được việc tra cứu.

### 6.4 MultiXact trên hàng "nóng"

**Hiện tượng.** Nhiều giao dịch cùng chèn hàng con trỏ tới một hàng cha (ví dụ mọi đơn hàng trỏ tới một kênh bán), wait `MultiXactOffsetSLRU`/`MultiXactMemberSLRU`, autovacuum chạy sớm để chống wraparound multixact.

**Cơ chế.** Mỗi người khoá mới tạo một multixact mới, thêm ghi và WAL vào hai SLRU nhỏ; mọi người đọc hàng đó phải tra thành viên để biết có ai update chưa.

**Đo.** `pg_stat_slru` cho `MultiXactMember`/`MultiXactOffset` (lab nhỏ: `blks_hit` 7 và 8, chỉ để xác nhận đường đi); `pgrowlocks`; `SELECT relname, mxid_age(relminmxid) FROM pg_class WHERE relkind='r' ORDER BY 2 DESC`. Wait event có trong tài liệu gồm `MultiXactMemberBuffer`, `MultiXactOffsetSLRU`, `MultiXactGen`... [S15]

**Xử lý.** Bỏ `FOR SHARE` không cần thiết; không `FOR UPDATE` hàng cha (xung đột với `KEY SHARE` của FK, dùng `FOR NO KEY UPDATE`); tách cột hay sửa khỏi hàng bị tham chiếu dày; giao dịch ngắn. Savepoint kết hợp row lock trên cùng hàng cũng sinh multixact vì khoá gắn với từng subtransaction. [S6] **Giới hạn:** FK trên hàng cha nóng vẫn sinh multixact; muốn hết phải bỏ FK, đánh đổi toàn vẹn.

### 6.5 Hàng đợi trên một hàng và "đoàn tàu khoá"

**Hiện tượng.** Cập nhật bộ đếm số dư/tồn kho: thêm client không tăng throughput, độ trễ tăng tuyến tính.

**Cơ chế.** Throughput tối đa của một hàng ≈ 1 / thời gian **giữ** khoá, tính từ `UPDATE` tới `COMMIT` gồm cả fsync và mọi round trip giữa chúng. Giữ 5 ms thì trần 200 giao dịch/s dù máy có bao nhiêu core. Khi người giữ commit, người chờ (`READ COMMITTED`) phải đọc phiên bản mới nhất và đánh giá lại điều kiện [S22].

**Phát hiện.** Nhiều `Lock:transactionid` và `Lock:tuple` trỏ về cùng một bảng.

**Xử lý.** Đặt `UPDATE` hàng nóng **cuối** giao dịch; gộp thành một câu `UPDATE ... WHERE stock >= :q RETURNING`; chia bộ đếm thành nhiều hàng; gom ghi qua hàng đợi. `SKIP LOCKED` cho mẫu job queue.

### 6.6 Deadlock ẩn sau foreign key, index và thứ tự batch

**Cơ chế.** Hai batch `UPDATE ... WHERE id IN (...)` chạm các hàng theo thứ tự plan chọn, có thể ngược nhau; `ON CONFLICT` trên nhiều hàng cũng vậy. PostgreSQL chọn một nạn nhân, khó đoán là ai. [S4]

**Xử lý.** Khoá theo một thứ tự ổn định (`SELECT ... ORDER BY id FOR NO KEY UPDATE` trước khi `UPDATE`); retry cả giao dịch khi gặp `40P01`; bật `log_lock_waits` để có dấu vết.

---

## 7. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16, 2 vCPU, instance riêng, `autovacuum = off`

```bash
# 32 partition
psql -c "CREATE TABLE p(id int, k int) PARTITION BY HASH(id)"
for g in $(seq 0 31); do echo "CREATE TABLE p$g PARTITION OF p FOR VALUES WITH (modulus 32, remainder $g);"; done | psql -q
psql -c "CREATE INDEX ON p(k)" -c "INSERT INTO p SELECT g,g FROM generate_series(1,100000) g" -c "VACUUM ANALYZE p"
```

```sql
BEGIN;
SELECT count(*) FROM p WHERE k = 5;
SELECT fastpath, count(*) FROM pg_locks WHERE pid = pg_backend_pid()
  AND locktype='relation' AND relation::regclass::text ~ '^p'
  AND relation::regclass::text !~ '^pg_' GROUP BY 1;
ROLLBACK;
```

```bash
echo "SELECT count(*) FROM p WHERE k = 5;" > s.sql
pgbench -n -f s.sql -c 16 -j 2 -T 12 -M prepared &
# lặp nhiều lần trong lúc pgbench chạy:
psql -Atc "select wait_event_type||':'||wait_event from pg_stat_activity where state='active'"

# subtransaction: giữ N savepoint trong một session
{ echo "begin;"; for n in $(seq 1 100); do echo "savepoint s$n; insert into s values($((300000+n)),0);"; done
  echo "select pg_sleep(20); rollback;"; } | psql -q &
psql -c "select pg_stat_reset_slru('Subtrans')"
printf '\\set i random(1,100000)\nBEGIN;\nSAVEPOINT a; UPDATE s SET v=v+1 WHERE id=:i;\nSELECT count(*) FROM s WHERE id BETWEEN :i AND :i+100;\nCOMMIT;\n' > sub.sql
pgbench -n -f sub.sql -c 8 -j 2 -T 15 -M prepared
psql -c "select blks_hit, blks_read from pg_stat_slru where name='Subtrans'"
```

(Bảng `s(id int primary key, v int)` có 100 000 hàng.)

---

## 8. Hiểu lầm thường gặp

> [!question]- "Không có `granted = false` thì không phải vấn đề khoá"
> LWLock không xuất hiện trong `pg_locks`. Phải nhìn `wait_event`.

> [!question]- "SELECT không khoá gì"
> Nó lấy `ACCESS SHARE` trên mọi bảng và index liên quan, đủ để chặn DDL.

> [!question]- "Row lock nhiều sẽ escalate thành table lock"
> PostgreSQL ghi row lock vào tuple và không escalate. [S4][S6]

> [!question]- "Savepoint miễn phí vì rollback rẻ"
> Mỗi savepoint có ghi tiêu một xid và quá 64 thì ảnh hưởng cả hệ thống. [S11]

> [!question]- "Advisory lock session tự nhả khi rollback"
> Không; nó sống tới khi unlock hoặc đóng session, nên đặc biệt nguy hiểm sau connection pooler. [S4]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng 200 partition, truy vấn không có khoá partition, bản 16. Một lần chạy lấy khoảng bao nhiêu khoá ngoài fast path, nếu mỗi partition có 3 index?
> 200 × 4 + bảng cha và index cha, trừ 16 slot: hơn 780.

> [!question]- Câu 2. `lock_timeout = 2s` cho DDL có bảo đảm request khác không chờ quá 2 s?
> Chỉ với giai đoạn DDL đang **chờ**. Đã lấy được khoá thì request khác chờ tới khi DDL commit.

> [!question]- Câu 3. Vì sao giao dịch chỉ đọc nhiều savepoint không gây overflow?
> Subtransaction chưa ghi thì chưa được cấp subxid. [S11]

> [!question]- Câu 4. `FOR UPDATE` trên hàng `customer` khiến `INSERT` đơn hàng của khách đó treo. Sửa?
> Dùng `FOR NO KEY UPDATE`; nó không xung đột với `KEY SHARE` của FK. [S6]

## 10. Checklist

- [ ] Mọi migration có `lock_timeout` và retry.
- [ ] Truy vấn nóng trên bảng partition có prune.
- [ ] Đã đếm index trên các bảng nóng.
- [ ] Batch không tạo savepoint theo từng hàng.
- [ ] Có cảnh báo cho giao dịch dài và `idle in transaction`.
- [ ] Theo dõi `mxid_age` và `pg_stat_slru`.
- [ ] Ứng dụng retry `40P01`.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản đang hỗ trợ | S1 |
| Partition của bảng khoá, fast path, 1024 bộ đếm, deadlock detector, hàng đợi | S2, S3 |
| Mức khoá bảng, deadlock, advisory lock | S4 |
| 16 slot, 64 subxid (hằng số) | S5, S12 |
| Row lock, bảng xung đột, khoá tuple, multixact, infomask | S6 |
| Số buffer multixact ở 16 | S7 |
| SLRU cấu hình được ở 17 | S8 |
| Fast path co giãn (18) | S9 |
| Thay đổi ở 19 | S10 |
| Subxid, `pg_subtrans`, 64 | S11 |
| 2 048 xid mỗi trang; 32 buffer | S13, S14 |
| Tên wait event | S15 |
| `max_locks_per_transaction`, `deadlock_timeout` | S16 |
| Thêm thành viên nghĩa là tạo multixact mới | S17 |
| Đọc SLRU ngoài buffer lấy LWLock exclusive | S18 |
| Tên nhãn `pg_stat_slru` | S19 |
| `pg_stat_get_backend_subxact` | S20 |
| `autosave` của pgJDBC | S21 |
| Đánh giá lại điều kiện ở `READ COMMITTED` | S22 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — lmgr README (16): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/lmgr/README
- **S3** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/lmgr/lock.c
- **S4** — https://www.postgresql.org/docs/current/explicit-locking.html
- **S5** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/storage/proc.h
- **S6** — README.tuplock: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/heap/README.tuplock
- **S7** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/access/multixact.h
- **S8** — https://www.postgresql.org/docs/17/release-17.html
- **S9** — commit fast-path slots: https://www.postgresql.org/message-id/E1ss4gX-000IvX-63@gemulon.postgresql.org ; release notes 18: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/release-18.sgml ; https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/lmgr/lock.c
- **S10** — https://www.postgresql.org/docs/release/19.0/ (đọc phần đầu trang)
- **S11** — https://www.postgresql.org/docs/current/subxacts.html
- **S12** — `proc.h` (chú thích về cache subxid): như S5
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/subtrans.c
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/access/subtrans.h
- **S15** — https://www.postgresql.org/docs/current/monitoring-stats.html (đọc phần đầu trang)
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/config.sgml
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/multixact.c
- **S18** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/slru.c
- **S19** — https://raw.githubusercontent.com/postgres/postgres/REL_17_STABLE/src/include/utils/pgstat_internal.h (đối chiếu với cùng file ở https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/)
- **S20** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/monitoring.sgml
- **S21** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.15/pgjdbc/src/main/java/org/postgresql/PGProperty.java
- **S22** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/mvcc.sgml

> [!warning] Lưu ý trung thực
> Đợt soát ngày 2026-12-24 đã đối chiếu các điểm từng đánh dấu chưa kiểm chứng bằng tài liệu và mã nguồn. Chi phí O(n²) là phép cộng suy từ việc mỗi lần thêm thành viên tạo multixact mới, không phải số đo. Release notes 18 xác nhận bản 18 có thay đổi fast path.

---

## Đọc thêm từ nguồn chuyên gia (mở ngày 2026-12-24)

- **CYBERTEC, *Subtransactions and performance in PostgreSQL* (đăng 2020-03-11, cập nhật 2023-01-24; benchmark trên PostgreSQL 12)** — https://www.cybertec-postgresql.com/en/subtransactions-and-performance-in-postgresql/ . Trong benchmark của họ, tăng từ 60 lên 90 savepoint mỗi giao dịch làm TPS giảm khoảng 60%. Bài cũng nêu hai điểm khớp với mục 6.3: JDBC `autosave=always` bọc từng câu lệnh bằng savepoint, và từ PostgreSQL 16 có `pg_stat_get_backend_subxact()` để xem số subxid và trạng thái overflow (`pg_stat_slru` có từ bản 13). Một nguồn subtransaction ẩn đáng tìm: function có khối `EXCEPTION` được gọi theo từng hàng, ví dụ từ trigger.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12 Thuật toán điều khiển đồng thời: 2PL, T/O, OCC, MVCC và SSI]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
