---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, relational, comparison, high-availability, failover, replication, rpo, rto, split-brain, postgresql, mysql, oracle, sql-server, learning]
aliases: [So sánh HA bốn engine, RPO RTO failover, mất dữ liệu khi failover, semi-sync vs synchronous]
---

# REL-X-05 — HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO

> **Bài này dành cho ai?** Bạn được hỏi "có replica đồng bộ thì failover có mất dữ liệu không" và muốn trả lời bằng cơ chế cùng thí nghiệm, không bằng tên tính năng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Đào sâu: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]], [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]], [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Đã commit" nghĩa là bản ghi đã nằm ở đâu?
> 2. Replica đồng bộ chết thì primary chờ hay đi tiếp?
> 3. `synchronous` vẫn mất dữ liệu trong tình huống nào?
> 4. Huỷ một commit đang chờ replica thì dữ liệu ra sao?
> 5. Primary cũ sống lại có gì nguy hiểm?
> 6. RTO gồm những đoạn nào, đoạn nào database không lo giúp bạn?

> [!summary] TL;DR
> 1. RPO được quyết định bởi **commit chờ cái gì**, và bởi việc engine có **tự nới** điều kiện chờ khi replica chậm hay không.
> 2. Lab: PostgreSQL async và MySQL semi-sync sau timeout đều mất **1 000/1 000** giao dịch đã báo thành công.
> 3. PostgreSQL sync thà treo còn hơn nói dối, nhưng huỷ chờ thì giao dịch **đã commit cục bộ**.
> 4. MySQL semi-sync, Oracle Max Availability và SQL Server sync AG đều có đường tự chuyển sang "đi một mình".
> 5. Không engine nào tự mình giải quyết trọn split-brain nếu bạn không có quorum và fencing.
> 6. Primary cũ phải coi là **bẩn** cho tới khi chứng minh được ngược lại.

---

## 0. Ẩn dụ

Kế toán trưởng chỉ trả biên nhận sau khi bản sao đã tới kho phụ. Đường tới kho phụ đứt: **đóng quầy** (không mất gì, không phục vụ) hay **cứ trả biên nhận** (phục vụ tiếp, cháy kho chính là mất)? Mọi cấu hình HA là câu trả lời cho câu hỏi đó, kể cả khi bạn chưa từng chủ động chọn.

> [!note] Phiên bản và nhãn (kiểm tra ngày 2026-12-24)
> **đo** = PostgreSQL 16.16 và MySQL 8.0.46, hai instance trên **một máy**. **tài liệu** = docs chính thức (PostgreSQL bản `current`, MySQL 8.4, Oracle 26ai, SQL Server 2025). Oracle và SQL Server **không chạy được**.

---

## 1. Bản đồ cơ chế

| | PostgreSQL | MySQL | Oracle | SQL Server |
|---|---|---|---|---|
| Đơn vị truyền | WAL (vật lý) | binlog (logic, ROW) | redo | log record |
| Bất đồng bộ | streaming mặc định | replication mặc định | Max Performance | asynchronous-commit |
| Đồng bộ | `synchronous_standby_names` | semi-sync; Group Replication | Max Availability / Max Protection | synchronous-commit |
| Phát hiện và failover tự động | **không có sẵn** (Patroni…) ◇ | Group Replication / InnoDB Cluster | Fast-Start Failover + observer | WSFC (cluster trên Windows) |
| HA chia sẻ lưu trữ | ngoài engine | ngoài engine | RAC (nhiều instance, một database) ◇ | Failover cluster instance |

RAC và FCI bảo vệ khỏi hỏng **máy chủ**, không bảo vệ khỏi hỏng **lưu trữ dùng chung**.

---

## 2. Commit chờ tới đâu

**PostgreSQL** (`synchronous_commit`, khi có standby đồng bộ): `remote_write` (standby đã ghi ra OS), `on` (đã flush ở cả hai), `remote_apply` (đã replay, đọc ở standby thấy được). `FIRST n (…)` chọn theo thứ tự ưu tiên, `ANY n (…)` theo quorum. [P1]

**MySQL semi-sync**: chờ ít nhất một replica xác nhận đã nhận; mặc định đợi sau khi sync binlog và **trước** khi commit vào engine; hết timeout thì **quay về async**. [M1] Lab thấy mặc định `AFTER_SYNC`, chờ 1 replica. Semi-sync xác nhận đã **nhận**, chưa phải đã **áp dụng**.

**Oracle**: `SYNC` (Max Protection), `SYNC`/`FASTSYNC` (Max Availability), `ASYNC` (Max Performance). `FASTSYNC` không chờ standby ghi đĩa (`NOAFFIRM`) nên có thể mất dữ liệu. [O1]

**SQL Server synchronous-commit**: primary chờ secondary harden log rồi mới xác nhận. [S1]

---

## 3. Thí nghiệm mất dữ liệu

![[Database-Mastery/assets/dbm-rel-x-05-mat-du-lieu-do-duoc.svg]]

Cách làm: ngắt replica (tắt standby PostgreSQL; `STOP REPLICA IO_THREAD` ở MySQL), ghi 1 000 giao dịch đơn, `kill -9` primary, promote replica, đếm hàng.

| Kịch bản | Kết quả đo |
|---|---|
| PostgreSQL async | 1 000 commit thành công, primary mới có **0** |
| MySQL semi-sync, `rpl_semi_sync_source_timeout = 2000` | insert đầu chờ **2,01 s**, insert hai 8 ms; `Rpl_semi_sync_source_status = OFF`; primary mới thiếu **1 000** hàng |
| PostgreSQL sync (`s2`) | insert **treo** ở wait event `SyncRep`; primary mới có 0, và cũng chưa client nào được báo thành công |

Ở MySQL, người gọi hầu như không biết gì ngoài **một** giao dịch chậm 2 giây. Mặc định của `rpl_semi_sync_source_timeout` không nằm trong phần tài liệu tôi đọc; thường được biết là 10 giây ◇. `Rpl_semi_sync_source_clients` trong lab vẫn báo 1 sau khi dừng IO thread, nên **đừng cảnh báo dựa trên số client**; cảnh báo trên `Rpl_semi_sync_source_status` và `Rpl_semi_sync_source_no_tx`.

---

## 4. Khi replica đồng bộ biến mất

![[Database-Mastery/assets/dbm-rel-x-05-replica-mat-lien-lac.svg]]

PostgreSQL: tài liệu nói commit có thể **không bao giờ** hoàn tất nếu standby đồng bộ chết; lối ra là giảm số standby bắt buộc hoặc gỡ `synchronous_standby_names` rồi reload. [P1] Oracle: Max Protection **tắt primary**; Max Availability hạ xuống hành vi Max Performance cho tới khi đồng bộ lại. [O1] SQL Server: quá session timeout (mặc định 10 s) thì replica là `DISCONNECTED`, primary ngừng chờ [S1][S2]; `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` buộc phải có đủ secondary đồng bộ mới commit. [S1]

---

## 5. Những vấn đề hóc búa

### 5.1 "Huỷ" một commit đang chờ không phải rollback

**Hiện tượng.** Ứng dụng timeout, coi như thất bại và tạo lại đơn; sau đó có hai đơn.

**Cơ chế (đo).** PostgreSQL ghi commit record và flush **cục bộ trước**, rồi mới chờ standby. Trong lúc chờ, hàng **chưa hiện** với phiên khác. Huỷ bằng `pg_cancel_backend`, client nhận:

```
WARNING:  canceling wait for synchronous replication due to user request
DETAIL:  The transaction has already committed locally, but might not have been replicated to the standby.
```

Hàng hiện ra ngay trên primary. Chỉ là **warning**, lệnh được coi là thành công. Tương tự, primary khởi động lại trong lúc commit đang chờ thì các giao dịch đó được coi là đã commit sau recovery. [P1] Lab còn thấy `statement_timeout = 2s` **không** kết thúc được lần chờ này (lệnh treo tới khi bị giết từ ngoài sau hơn một phút); tôi chỉ quan sát, chưa đối chiếu tài liệu.

**Phát hiện.** `pg_stat_activity.wait_event = 'SyncRep'`; log chứa warning trên.

**Xử lý.** Kết quả không rõ phải được xử lý bằng **idempotency key**: hỏi lại database trước khi làm lại. Đặt `ANY`/`FIRST` trên nhiều standby để một máy chết không làm treo.

### 5.2 Đọc được trước khi bền

**Hiện tượng.** Một service đọc thấy đơn hàng trên primary; sau failover đơn biến mất.

**Cơ chế.** Nếu engine commit cho người khác thấy trước khi replica xác nhận, người đọc đó đã hành động trên dữ liệu có thể mất. PostgreSQL ẩn hàng trong lúc chờ (đo), **trừ** khi bị huỷ hoặc restart. MySQL `AFTER_SYNC` chờ trước khi commit vào engine; đổi `rpl_semi_sync_source_wait_point` sang chờ sau commit thì người khác có thể thấy sớm. [M1] Sau khi semi-sync đã tắt do timeout, mọi điểm chờ đều vô nghĩa.

**Xử lý.** Phát sự kiện ra ngoài qua outbox đọc từ log ở phía đã được replica xác nhận; không coi "đã đọc thấy" là "đã bền".

### 5.3 Primary cũ quay lại

**Hiện tượng.** Sau failover, máy cũ bật lên và vẫn nhận ghi.

**Cơ chế và đo.** PostgreSQL: primary cũ khởi động bình thường với 1 000 hàng, **timeline 1**, trong khi primary mới ở timeline 2 có dữ liệu khác. Không gì ngăn client ghi vào nó. MySQL: primary cũ có GTID `…:1-1006`, primary mới chỉ có `…:1-6` cộng giao dịch riêng; `GTID_SUBTRACT` chỉ ra 1 000 **errant transaction** `…:7-1006`.

**Đưa về làm replica.** PostgreSQL: `pg_rewind`. Trong lab nó **thất bại**: WAL ở điểm phân kỳ đã bị xoay vòng (`could not open file "…000000010000000000000097"`), phải dựng lại bằng `pg_basebackup`. Chuẩn bị trước: `wal_log_hints` hoặc data checksums, giữ đủ WAL hoặc có archive. MySQL: tài liệu semi-sync khuyên **bỏ** source đã lỗi, không tái sử dụng làm source, vì nó có thể chứa giao dịch chưa ai xác nhận. [M1] Oracle: Fast-Start Failover mặc định tự reinstate primary cũ (`FastStartFailoverAutoReinstate = TRUE`) [O2]; thường cần Flashback Database ◇.

**Xử lý.** Trước khi cho primary cũ chạm mạng: **fencing** (cắt điện, cắt mạng, thu hồi VIP). Cứu dữ liệu phân kỳ bằng cách dump riêng rồi đối soát theo nghiệp vụ, không nhập tự động.

### 5.4 Split-brain

**Hiện tượng.** Mạng chia đôi; cả hai bên tự coi mình là primary.

**Cơ chế.** "Tôi không thấy bạn" không phân biệt được với "bạn đã chết". Chỉ đa số (quorum) cộng fencing mới giải được. SQL Server dựa vào quorum của WSFC [S1]; Oracle dùng observer đặt ở vị trí thứ ba, failover khi cả observer và standby mất liên lạc với primary quá `FastStartFailoverThreshold` (mặc định 30 s) [O2]; Group Replication dùng đồng thuận nhóm ◇; PostgreSQL thuần không có cơ chế này, cần Patroni cùng kho quorum ngoài ◇.

**Xử lý.** Số node lẻ, đặt ở ít nhất ba miền lỗi; diễn tập chia mạng, không chỉ diễn tập tắt máy.

### 5.5 RPO bằng 0 chỉ đúng khi đang đồng bộ

**Hiện tượng.** Failover tự động xong vẫn mất dữ liệu dù "đang chạy synchronous".

**Cơ chế.** Replica đã tụt khỏi trạng thái đồng bộ từ trước đó (mục 4). SQL Server chỉ tự failover khi secondary ở trạng thái synchronized; nếu không, chỉ còn forced failover có thể mất dữ liệu. [S1] Oracle FSFO: Max Protection không mất; Max Availability không mất khi `FastStartFailoverLagLimit = 0`, khác 0 thì mất tối đa chừng đó giây; Max Performance mất tối đa theo lag limit (mặc định 30 s). [O2]

**Phát hiện.** Cảnh báo trên **trạng thái đồng bộ**: `pg_stat_replication.sync_state`; `Rpl_semi_sync_source_status`; `synchronization_health_desc` trong `sys.dm_hadr_database_replica_states` [S2]; `V$DATAGUARD_STATS` ◇.

**Xử lý.** Quyết trước: khi không đồng bộ thì có cho phép promote tự động không. Nếu RPO = 0 là bắt buộc, câu trả lời là không.

### 5.6 RTO không chỉ là thời gian promote

RTO = phát hiện + quyết định + fencing + promote (kèm replay phần log còn tồn) + chuyển hướng client + pool kết nối lại + làm nóng cache.

| Đoạn | Phụ thuộc |
|---|---|
| Phát hiện | timeout; ngắn quá thì failover giả (Microsoft khuyên giữ session timeout từ 10 s [S1]) |
| Replay | lag áp dụng, không phải lag nhận |
| Chuyển hướng | listener AG [S1], MySQL Router, service của Oracle, VIP/DNS/proxy |
| Client | TTL DNS, TCP keepalive, `socketTimeout` JDBC, thời gian pool loại kết nối chết |

Đoạn client thường bị bỏ quên khi đo. Đo RTO từ **góc nhìn ứng dụng**: khoảng thời gian không ghi thành công được.

---

## 6. Chọn cấu hình theo cam kết

| Cam kết | Hướng |
|---|---|
| Không mất giao dịch đã xác nhận, chấp nhận dừng ghi khi thiếu replica | PostgreSQL sync + quorum `ANY`; Oracle Max Protection; SQL Server sync + `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` |
| Ưu tiên phục vụ, mất tối đa một cửa sổ biết trước | async có giám sát lag; Oracle Max Performance + lag limit |
| Ở giữa | semi-sync, Max Availability, sync AG mặc định: **phải cảnh báo khi hạ cấp** |
| MySQL cần đa số xác nhận và failover tự động | Group Replication / InnoDB Cluster ◇ |

Đồng bộ xuyên vùng cộng nguyên một RTT vào mỗi commit; thường dùng đồng bộ trong vùng và bất đồng bộ sang vùng DR.

---

## 7. Lab tự chạy

> [!info] Đã chạy trên PostgreSQL 16.16 và MySQL 8.0.46. Chỉ chạy trên instance thử nghiệm riêng: lab có `kill -9`

```bash
# PostgreSQL: dựng standby từ primary cổng 55461
pg_basebackup -h 127.0.0.1 -p 55461 -U postgres -D ./standby -R -X stream -c fast
pg_ctl -D ./standby -o '-p 55462' -w start
pg_ctl -D ./standby -w stop                      # ngắt replica
for i in $(seq 1000); do echo "insert into ha values($i);"; done | psql -p 55461 -q
kill -9 "$(head -1 ./primary/postmaster.pid)"
pg_ctl -D ./standby -o '-p 55462' -w start && pg_ctl -D ./standby -w promote
psql -p 55462 -c 'select count(*) from ha'
```

```sql
-- MySQL: semi-sync (hai instance bật GTID)
INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';    -- source
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';  -- replica
SET GLOBAL rpl_semi_sync_replica_enabled = ON;  STOP REPLICA; START REPLICA;
SET GLOBAL rpl_semi_sync_source_enabled = ON;
SET GLOBAL rpl_semi_sync_source_timeout = 2000;
STOP REPLICA IO_THREAD;                          -- trên replica
SHOW GLOBAL STATUS LIKE 'Rpl_semi_sync_source%';
SELECT GTID_SUBTRACT('<gtid của primary cũ>', '<gtid của primary mới>');
```

Giới hạn của lab: một máy, nên không tái hiện được chia mạng, độ trễ mạng hay hỏng đĩa; đó cũng là lý do bài không đưa số RTO.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Có replica đồng bộ là RPO = 0?"
> Chỉ khi đang thực sự đồng bộ lúc sự cố, và engine không tự hạ cấp trước đó.

> [!question]- "Commit timeout nghĩa là chưa commit?"
> Không. Kết quả là **chưa biết**; ở PostgreSQL huỷ chờ còn chắc chắn đã commit cục bộ.

> [!question]- "Replica là backup?"
> `DELETE` nhầm được sao chép ngay. Cần PITR riêng.

> [!question]- Tự kiểm tra 1. Semi-sync có cảnh báo nào đáng đặt đầu tiên?
> `Rpl_semi_sync_source_status = OFF` hoặc `no_tx` tăng.

> [!question]- Tự kiểm tra 2. Vì sao một standby đồng bộ duy nhất làm giảm khả dụng so với không có standby?
> Nó chết thì commit treo: thêm một thành phần mà ghi phụ thuộc vào.

> [!question]- Tự kiểm tra 3. `pg_rewind` báo thiếu WAL. Làm gì?
> Lấy WAL từ archive nếu có, nếu không thì base backup lại; dump dữ liệu phân kỳ trước nếu cần đối soát.

## 9. Checklist

- [ ] RPO/RTO viết ra bằng số, kèm hành vi mong muốn khi mất replica.
- [ ] Cảnh báo khi đồng bộ bị hạ cấp, không chỉ khi replica chết.
- [ ] Có fencing và quorum; primary cũ không thể tự nhận ghi.
- [ ] Quy trình đưa primary cũ về (rewind, clone, reinstate) đã diễn tập.
- [ ] Ứng dụng xử lý kết quả commit không rõ bằng idempotency.
- [ ] Đo RTO từ phía ứng dụng, định kỳ.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Mức `synchronous_commit`, `FIRST`/`ANY`, commit treo khi standby chết, restart khi đang chờ | P1 |
| Semi-sync quay về async khi timeout; điểm chờ; bỏ source đã lỗi | M1 |
| Ba protection mode và transport | O1 |
| FSFO: observer, threshold 30 s, lag limit, mức mất dữ liệu, auto reinstate | O2 |
| Kiểu failover, session timeout, `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT`, listener, WSFC | S1 |
| Primary ngừng chờ secondary timeout; trạng thái đồng bộ | S2 |
| Số liệu mất dữ liệu, warning khi huỷ, timeline, GTID, lỗi `pg_rewind` | Lab của tác giả, 2026-12-24 |

- **P1** — https://www.postgresql.org/docs/current/warm-standby.html
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/replication-semisync.html
- **O1** — https://docs.oracle.com/en/database/oracle/oracle-database/26/dgbkr/managing-data-protection-modes.html
- **O2** — https://docs.oracle.com/en/database/oracle/oracle-database/26/dgbkr/fast-start-failover2.html
- **S1** — https://learn.microsoft.com/en-us/sql/database-engine/availability-groups/windows/overview-of-always-on-availability-groups-sql-server?view=sql-server-ver17
- **S2** — https://learn.microsoft.com/en-us/sql/database-engine/availability-groups/windows/availability-modes-always-on-availability-groups?view=sql-server-ver17

> Lưu ý trung thực: (1) Oracle và SQL Server không được chạy. (2) Lab một máy: "ngắt replica" là tắt tiến trình hoặc dừng IO thread, không phải chia mạng. Mỗi kịch bản chạy một lần. (3) Việc `statement_timeout` không cắt được chờ `SyncRep` là quan sát đơn lẻ trên 16.16. (4) ◇: công cụ failover ngoài PostgreSQL; RAC; mặc định 10 s của semi-sync timeout; Group Replication; Flashback cho reinstate; `V$DATAGUARD_STATS`; điều kiện của `pg_rewind`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
