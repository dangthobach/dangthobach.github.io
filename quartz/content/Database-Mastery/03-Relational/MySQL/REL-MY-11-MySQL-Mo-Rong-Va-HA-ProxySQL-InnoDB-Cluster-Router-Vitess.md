---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, mysql, relational, high-availability, innodb-cluster, mysql-router, proxysql, vitess, sharding, failover, learning]
aliases: [MySQL HA, InnoDB Cluster, MySQL Router, ProxySQL, Vitess, MySQL sharding, MySQL read write splitting]
---

# REL-MY-11 — Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess

> **Bài này dành cho ai?** Bạn biết Patroni/PgBouncer của PostgreSQL và cần hiểu ở tầng MySQL: ai quyết định primary, proxy biết điều đó bằng cách nào, ứng dụng thấy gì trong vài chục giây chuyển đổi, và khi nào mới cần chia shard.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Cơ chế Group Replication, GTID, semi-sync đã trình bày ở [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]]; bài này bàn lớp **phía trên** nó.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Router biết ai là primary bằng cách nào, và làm gì khi không còn đa số?
> 2. Primary chết thì ứng dụng bị gián đoạn bao lâu, gồm những khoảng nào?
> 3. Primary **treo** (không chết) khác primary chết ở đâu?
> 4. Transaction nhận lỗi lúc failover đã commit hay chưa?
> 5. Ghi qua primary, đọc ngay ở secondary: thấy gì, sửa thế nào, trả giá gì?
> 6. Vitess đổi những gì so với "một database MySQL", và điều gì không còn đúng nữa?

> [!summary] TL;DR (8 dòng)
> 1. **HA** (nhiều bản sao) và **scale-out ghi** (chia shard) là hai bài toán riêng. Group Replication không tăng sức ghi.
> 2. **InnoDB Cluster** = Group Replication + MySQL Shell (quản trị) + **MySQL Router** (định tuyến).
> 3. Router đọc metadata và trạng thái nhóm; nó **không bầu** primary.
> 4. Gián đoạn = phát hiện + thời gian chờ loại thành viên + bầu primary + áp tồn đọng + proxy cập nhật + client nối lại.
> 5. Lỗi lúc failover là kết quả **không xác định**: phải idempotent.
> 6. Đọc từ secondary có thể cũ; `group_replication_consistency` đổi độ trễ lấy độ mới.
> 7. **ProxySQL** thêm định tuyến theo câu lệnh và multiplexing kết nối; trạng thái phiên làm mất multiplexing.
> 8. **Vitess** chia shard sau một proxy nói giao thức MySQL; cái giá là Vindex, scatter query và giao dịch xuyên shard không có isolation đầy đủ.

---

## 0. Ẩn dụ: tổng đài và chi nhánh

| Đời thực | MySQL |
|---|---|
| Ba quầy giữ sổ giống hệt nhau, quyết định theo đa số | Group Replication |
| Lễ tân hỏi "hôm nay quầy nào nhận ghi" rồi dẫn khách tới | MySQL Router |
| Lễ tân đọc nội dung yêu cầu để chia quầy, và cho nhiều khách dùng chung một đường dây | ProxySQL |
| Nhiều chi nhánh, mỗi chi nhánh giữ khách theo vần họ tên | Vitess shard |
| Bảng tra "khách này ở chi nhánh nào" | Vindex |

---

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - MySQL LTS 9.7.4 và 8.4.13; 8.0 hết hỗ trợ ngày 30/04/2026. [E1] Vitess 24 công bố 30/04/2026 [V6]; tài liệu Vitess trích bản 25.0.
> - **Lab: MySQL 8.0.46, MySQL Shell 8.0.36, MySQL Router 8.0.46** (gói Ubuntu 24.04), cluster 3 instance trên **một máy**, XCom stack, single-primary. Mặc định quan sát được: `group_replication_consistency = EVENTUAL`, `exit_state_action = READ_ONLY`, `member_expel_timeout = 5`, `autorejoin_tries = 3`, `unreachable_majority_timeout = 0`. Từ 8.4 hai mặc định đầu đổi thành `BEFORE_ON_PRIMARY_FAILOVER` và `OFFLINE_MODE` (xem REL-MY-04).
> - **Không chạy**: ProxySQL và Vitess (không có gói trong kho phân phối; tôi không tải binary bên thứ ba), Router read/write splitting (cần bản 8.2 trở lên). Phần về ba thứ này dựa trên tài liệu.

---

## 2. Bức tranh tổng thể

![[Database-Mastery/assets/dbm-rel-my-11-ha-va-sharding.svg]]

| Nhu cầu | Công cụ | Không giải quyết |
|---|---|---|
| Mất máy mà vẫn ghi được | Group Replication / InnoDB Cluster | Sức ghi, lỗi logic |
| Ứng dụng tự tìm primary | Router, ProxySQL | Transaction đang dở |
| Thêm sức đọc | Secondary / replica | Đọc cũ |
| Nhiều kết nối, ít backend | ProxySQL multiplexing | Phiên có trạng thái |
| Ghi vượt một máy | Sharding (Vitess hoặc ở ứng dụng) | Đơn giản |

Trước khi nghĩ tới shard: tối ưu query và index, tách đọc, nâng cấp máy, partition để quản lý vòng đời. Sharding là quyết định khó đảo ngược nhất trong danh sách.

---

## 3. InnoDB Cluster và MySQL Router

### 3.1 Dựng cluster

AdminAPI của MySQL Shell cấu hình instance, tạo nhóm và ghi **metadata** vào schema riêng trong chính cluster:

```python
dba.configure_instance(...)                       # tung instance
c = dba.create_cluster('lab')                     # bootstrap nhom
c.add_instance(...)                               # them thanh vien
c.status()   # "Cluster is ONLINE and can tolerate up to ONE failure."
```

Nhóm tối đa 9 thành viên; transaction lớn hơn `group_replication_transaction_size_limit` (mặc định 150 000 000 byte) bị rollback. [G3]

### 3.2 Router làm gì

`mysqlrouter --bootstrap` sinh cấu hình và các cổng (ở lab dùng `--conf-base-port`):

```ini
[metadata_cache:bootstrap]
ttl=0.5
[routing:bootstrap_rw]
destinations=metadata-cache://lab/?role=PRIMARY
routing_strategy=first-available
[routing:bootstrap_ro]
destinations=metadata-cache://lab/?role=SECONDARY
routing_strategy=round-robin-with-fallback
```

- `first-available`: kết nối mới vào đích khả dụng đầu tiên. `round-robin-with-fallback`: xoay vòng các secondary, hết secondary thì về primary. [R1]
- Định tuyến theo **kết nối**, không theo câu lệnh: ứng dụng tự chọn cổng RW hay RO.
- Kết nối tới primary bị hạ vai, hoặc tới node rời cluster, sẽ bị Router ngắt. [R1]

**Read/write splitting** (bản mới) cho phép một cổng tự chia theo câu lệnh: `access_mode=auto`, `connection_sharing=1`, protocol classic, `role=PRIMARY_AND_SECONDARY`. `SELECT` không khoá đi read-only; DML, DDL, `BEGIN` đi read-write; `FOR UPDATE`, `GET_LOCK()` buộc sang read-write; hàm có ghi bên trong `SELECT` sẽ lỗi `--super-read-only`. `wait_for_my_writes` làm câu đọc chờ transaction ghi cuối của phiên, quá `wait_for_my_writes_timeout` (mặc định 1 giây) thì chuyển sang read-write. [R2][R3]

---

## 4. ProxySQL

ProxySQL là proxy hiểu giao thức MySQL, cấu hình bằng bảng [P1]:

- `mysql_servers` chia backend thành **hostgroup**.
- `mysql_query_rules` định tuyến, viết lại, cache theo mẫu câu.
- `mysql_replication_hostgroups` chia writer/reader theo `read_only`; `mysql_group_replication_hostgroups` cho Group Replication.

**Monitor** [P2]: kiểm `read_only` mỗi 1000 ms (timeout 800 ms; 3 lần timeout liên tiếp coi như `read_only=1`); kiểm lag mỗi 10 000 ms; health check Group Replication mỗi 5000 ms. Các con số này **cộng vào** thời gian gián đoạn: proxy chỉ đổi hướng sau khi tự nhận ra.

**Multiplexing** cho nhiều kết nối client dùng chung ít kết nối backend. Nó tắt khi [P3]: transaction đang mở, `LOCK TABLES`, `GET_LOCK()`, biến `@user`, bảng tạm, `PREPARE` dạng text, `SQL_LOG_BIN=0`... Với vài trường hợp (`GET_LOCK`, bảng tạm, biến người dùng) kết nối **không bao giờ** được multiplex lại.

**Causal read**: ProxySQL lấy GTID của lệnh ghi từ OK packet (`session_track_gtids`), một tiến trình Binlog Reader trên mỗi server báo GTID đã áp, và câu đọc được gửi tới server đã có GTID đó, không có thì về primary. Cần GTID và binlog ROW. [P4]

| | MySQL Router | ProxySQL |
|---|---|---|
| Gắn với InnoDB Cluster metadata | Có | Không, tự cấu hình |
| Định tuyến theo mẫu câu | Chỉ phân loại đọc/ghi | Luật tuỳ ý |
| Multiplexing | Connection sharing | Mạnh, nhiều điều kiện tắt |
| Vận hành | Ít nút vặn | Nhiều nút vặn, nhiều cách sai |

Read/write splitting theo regex có bẫy ngữ nghĩa giống mục 3.2: `SELECT ... FOR UPDATE`, hàm có ghi, đọc sau ghi. Mặc định an toàn là **mọi thứ về primary**, rồi chuyển từng digest đọc đã xem xét sang reader.

---

## 5. Vitess

Thành phần: **VTGate** (proxy không trạng thái, nói MySQL protocol, chọn shard) [V1], **VTTablet** đứng trước mỗi `mysqld`, **Topology service** giữ metadata, `vtctld`/VTOrc quản trị và failover.

**Keyspace** là database logic; keyspace có shard trải hàng ra nhiều database cùng schema, mỗi **shard** phụ trách một dải keyspace ID và được đặt tên theo dải hex (`80-c0`). [V2]

**Vindex** ánh xạ giá trị cột sang keyspace ID [V3]:

- **Primary Vindex** quyết định hàng ở shard nào; giá trị cột không được update.
- **Lookup Vindex** là một bảng MySQL ánh xạ giá trị → keyspace ID, giúp câu lọc theo cột khác không phải hỏi mọi shard. Chi phí định tuyến: functional 1, lookup unique 10, lookup non-unique 20.
- Không có Vindex dùng được thì **scatter**: gửi tới mọi shard.

**Giao dịch** [V4]:

| `transaction_mode` | Bảo đảm |
|---|---|
| `SINGLE` | Chỉ một shard, ACID đầy đủ |
| `MULTI` (mặc định) | Xuyên shard, commit best-effort, **không atomic** |
| `TWOPC` | Atomic xuyên shard, nhưng không có isolation: câu đọc xuyên shard có thể thấy commit dở |

**Reshard** bằng VReplication [V5]: tạo workflow → copy → VDiff kiểm dữ liệu → `SwitchTraffic` (dừng ghi ở nguồn, chờ đích đuổi kịp, mặc định timeout 30 giây) → replication ngược để có thể `ReverseTraffic` → `Complete` (xoá nguồn).

---

## 6. Những vấn đề hóc búa

### 6.1 Gián đoạn failover gồm những gì

![[Database-Mastery/assets/dbm-rel-my-11-thoi-gian-failover.svg]]

**Đo** (đã chạy): 4 client ghi qua cổng RW của Router, `kill -9` primary.

| Mốc (tính từ lúc kill) | Sự kiện |
|---|---|
| 0 s | tiến trình primary chết |
| ~6 s | nhóm đánh dấu `UNREACHABLE` |
| ~22 s | loại khỏi nhóm, bầu primary mới |
| 22,15 s | lần ghi thành công đầu tiên (khoảng gián đoạn dài nhất) |

Lỗi phía client: 671 lần `2003 Connection refused` (Router **đóng cổng** khi không có đích), 4 lần `2013 Lost connection during query`, 1 lần `2013` lúc kết nối. 7985 lần ghi đã xác nhận, **mất 0**.

**Cơ chế.** Phát hiện lỗi khoảng 5 s, rồi `member_expel_timeout` (mặc định 5 s) trước khi được phép loại; thành viên quay lại trong khoảng đó được tiếp tục như cũ. [G1] Phần còn lại là XCom đạt đồng thuận, bầu chọn và áp tồn đọng. Lab đo tổng 16 giây giữa `UNREACHABLE` và loại, dài hơn con số 5 giây của cấu hình; tôi không tách được nguyên nhân.

**Giới hạn.** Hạ timeout thì failover nhanh hơn nhưng mạng chập chờn gây loại nhầm; tài liệu gợi ý **tăng** `member_expel_timeout` khi thông điệp lớn làm thành viên bị loại oan. [G3]

**Xử lý.** Đặt ngân sách: connect timeout ngắn, retry có backoff và jitter, tổng thời gian retry dài hơn thời gian failover **đã đo** (ở đây trên 30 giây), circuit breaker để không dồn request.

### 6.2 Primary bị treo, không chết

**Đo** (đã chạy): `SIGSTOP` primary 35 giây rồi `SIGCONT`.

- Gián đoạn ghi **31,4 s**, dài hơn khi kill.
- Khoảng 11 s sau khi đóng băng, Router ghi log ngắt 4 kết nối client đang treo tới primary cũ (`metadata change`).
- Sau khi chạy lại, 8 giây sau thành viên cũ ở trạng thái `RECOVERING`, `super_read_only = 1`: nó đã bị loại và đang tự nối lại.

**Cơ chế.** Tiến trình treo vẫn giữ socket mở: client không nhận được lỗi nào. Nếu không có Router ngắt giúp, một driver không đặt socket timeout sẽ treo tới khi TCP bỏ cuộc. Connection refused (máy chết) rõ ràng hơn nhiều so với im lặng. Thành viên tỉnh lại sau khi bị loại thì tự thử nối lại (3 lần ở 8.4) rồi mới áp exit action. [G1]

**Xử lý.** Luôn đặt socket/query timeout ở driver; không chỉ connect timeout. Diễn tập bằng đóng băng tiến trình hoặc drop gói, không chỉ kill.

### 6.3 Lỗi lúc chuyển đổi: đã commit hay chưa

**Đo** (đã chạy):

| Kịch bản | Lệnh báo lỗi | Trong đó **đã commit** |
|---|---|---|
| Chuyển primary có kế hoạch (`set_primary_instance`) | 12 (8 × `1290 super-read-only`, 4 × `2013`) | **2** |
| `SIGSTOP` | 4 (`2013`) | **2** |
| `kill -9` | 4 (`2013`) | 0 |

Chuyển có kế hoạch chỉ gián đoạn 0,39 giây mà vẫn sinh kết quả mơ hồ.

**Cơ chế.** `OK` là gói tin cuối cùng. Mất kết nối **sau** khi nhóm đã đồng thuận và commit nhưng **trước** khi gói đó tới client thì client chỉ thấy lỗi. Proxy không thể biết thay bạn.

**Xử lý.** Mọi thao tác ghi có khoá idempotency (unique key do client sinh); retry = thử chèn lại và coi trùng khoá là thành công. `1290` là tín hiệu "đóng kết nối này, mở kết nối mới", connection pool phải loại nó chứ không trả về pool. Với Java, kiểm tra `SQLException` kiểu kết nối khi gọi `commit()`: **không** được tự coi là rollback.

### 6.4 Đọc sau ghi trên secondary

![[Database-Mastery/assets/dbm-rel-my-11-doc-sau-ghi.svg]]

**Đo** (đã chạy): ghi qua cổng RW, đọc ngay qua cổng RO, 300 lần, có 3 luồng cập nhật nền.

| Cấu hình | Đọc cũ | ghi p50/p99 | đọc p50/p99 |
|---|---|---|---|
| `EVENTUAL` | **298/300** | 3,0 / 16,5 ms | 0,4 / 4,6 ms |
| Phiên đọc `BEFORE` | 0/300 | 2,3 / 23,2 ms | 1,6 / 100,9 ms |
| Phiên ghi `AFTER` | 0/300 | 3,5 / 119,8 ms | 0,4 / 42,7 ms |

**Cơ chế.** Certification chỉ bảo đảm thứ tự; applier ở secondary chạy sau. `BEFORE` bắt câu đọc chờ mọi transaction đứng trước được áp. `AFTER` bắt commit chờ mọi thành viên áp xong, và còn làm các transaction `EVENTUAL` bắt đầu trong lúc đó ở thành viên khác phải chờ. [G2] Điều này giải thích đọc p99 của hàng `AFTER` tăng lên 42,7 ms dù phiên đọc không đặt gì.

`BEFORE_ON_PRIMARY_FAILOVER` (mặc định 8.4) giữ transaction trên primary mới tới khi áp hết tồn đọng; chờ quá `wait_timeout` thì lỗi. [G2]

**Xử lý.** Đọc nghiệp vụ cần mới thì đi primary; chỉ đặt `BEFORE` cho câu thật cần; `AFTER` hiếm khi đáng vì mọi người trả giá; một member chậm làm chậm cả `AFTER`. Với replication async, dùng GTID: ProxySQL causal read [P4] hoặc Router `wait_for_my_writes` [R2].

### 6.5 Mất đa số: Router đóng cả cổng đọc

**Đo** (đã chạy): kill 2 trong 3 thành viên (gồm primary). Thành viên còn lại: thấy hai bạn `UNREACHABLE`, `super_read_only = 1`, đọc trực tiếp được, ghi bị `1290`. Router ghi log `not a member of quorum group - skipping` và **cả hai cổng 34400, 34401 đều từ chối kết nối**: ứng dụng mất cả đọc.

**Cơ chế.** Không có đa số thì nhóm không tự cấu hình lại được. [G4] Router coi metadata từ node thiểu số là không đáng tin. (Nếu node còn lại là primary, lệnh ghi trực tiếp sẽ **treo** thay vì báo lỗi; xem REL-MY-04.)

**Khôi phục** (đã chạy): `cluster.force_quorum_using_partition_of(node)`. Sau đó node còn lại thành `PRIMARY`, cổng RW hoạt động, cổng RO rơi về primary đúng như `round-robin-with-fallback`. Trạng thái `OK_NO_TOLERANCE_PARTIAL`.

**Cảnh báo.** Phải chắc các node bị loại đã **tắt hẳn**; nếu chúng còn chạy ở phía kia phân vùng và giữ đa số, bạn tạo ra split brain. Loại primary có thể mất transaction chỉ có trên nó. [G4]

**Xử lý.** Ba vùng lỗi thật sự; cân nhắc `unreachable_majority_timeout` để node thiểu số tự rời nhóm; tự động hoá việc cách ly máy (fencing) trước khi cho phép force.

### 6.6 Kết nối có trạng thái phá vỡ pooling và splitting

**Hiện tượng.** ProxySQL cấu hình 100 backend nhưng vẫn cạn; hoặc câu đọc "thỉnh thoảng" trả sai do mất biến phiên.

**Cơ chế.** Proxy chỉ chia sẻ được backend khi phiên không mang trạng thái không chuyển được. [P3] Framework hay đặt biến, dùng `GET_LOCK` làm distributed lock, hoặc tạo bảng tạm.

**Phát hiện.** So số kết nối frontend với backend đang dùng trên proxy; tìm `GET_LOCK`, `CREATE TEMPORARY`, `SET @` trong digest.

**Xử lý.** Dùng transaction ngắn; chuyển advisory lock sang hostgroup/pool riêng; thống nhất biến phiên ở cấu hình server thay vì `SET` mỗi kết nối.

### 6.7 Shard: chọn sai khoá và giao dịch xuyên shard

**Hiện tượng.** Sau khi shard, một số màn hình chậm hơn trước; số dư hai bên lệch sau sự cố.

**Cơ chế.** (a) Truy vấn không chứa cột Vindex thành scatter [V3]: latency bằng shard **chậm nhất**, và mỗi shard thêm vào lại làm xác suất dính đuôi cao hơn. ◇ (b) `MULTI` mặc định commit từng shard, lỗi giữa chừng để lại một nửa [V4]. (c) Unique constraint và foreign key chỉ có hiệu lực trong một shard ◇; unique toàn cục phải qua lookup unique.

**Phát hiện.** `VEXPLAIN`/`EXPLAIN` qua VTGate xem route ◇; đếm tỷ lệ scatter; đối soát định kỳ các bất biến xuyên shard.

**Xử lý.** Chọn khoá shard theo đơn vị mà **hầu hết transaction** nằm trọn (tenant, khách hàng); colocate bảng con cùng Vindex; luồng xuyên shard dùng saga có bù trừ; bật `TWOPC` chỉ khi cần atomic và chấp nhận đọc thấy commit dở. Kiểm tra khoá nóng: một khách rất lớn làm một shard quá tải mà chia đôi không giải quyết.

### 6.8 So với PostgreSQL ◇

| Vai trò | MySQL | PostgreSQL |
|---|---|---|
| Đồng thuận chọn primary | Trong server (Group Replication) | Ngoài server (Patroni + etcd) |
| Định tuyến | Router, ProxySQL | HAProxy, PgBouncer (+ Patroni) |
| Sharding | Vitess | Citus, ở ứng dụng |
| Đọc sau ghi | `group_replication_consistency`, GTID wait | `synchronous_commit=remote_apply` |

---

## 7. Lab tự chạy

> [!info] Đã chạy thật
> Mục 6.1–6.5, ngày 2026-12-24, một máy, không có độ trễ mạng. Thời gian chỉ có ý nghĩa tương đối. **Không** thử phân vùng mạng thật, ProxySQL, Vitess, ClusterSet.

```bash
# 3 instance: gtid_mode=ON, enforce_gtid_consistency=ON, server_id khac nhau
mysqlsh --py --file create_cluster.py           # configure_instance, create_cluster, add_instance
mysqlrouter --bootstrap admin@host:3306 --directory ./router --conf-base-port=34400
mysqlrouter -c ./router/mysqlrouter.conf
```

Client đo gián đoạn (rút gọn):

```python
while time.time() < stop:
    seq += 1
    try:
        conn = conn or connect(port=34400, connect_timeout=2)
        conn.cursor().execute("INSERT INTO app.w(client,seq) VALUES(%s,%s)", (cid, seq))
        acked.append((cid, seq, time.time()))
    except Exception as e:
        unknown.append((cid, seq)); conn = None; time.sleep(0.1)
# sau lab: moi (cid,seq) trong acked phai co trong bang; dem unknown co trong bang
```

```bash
kill -9 <pid primary>                 # 6.1
kill -STOP <pid>; sleep 35; kill -CONT <pid>   # 6.2
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "Thêm node Group Replication là tăng sức ghi?"
> Mỗi node áp mọi transaction. Đó là thêm bản sao, không phải chia tải ghi.

> [!question]- "Router làm failover?"
> Nhóm bầu primary; Router chỉ quan sát và đổi hướng.

> [!question]- "Failover tự động thì ứng dụng không cần làm gì?"
> Lab: hơn 20 giây không ghi được và có kết quả mơ hồ.

> [!question]- "Vitess là MySQL lớn hơn?"
> Giao thức giống, ngữ nghĩa không: giao dịch mặc định xuyên shard không atomic. [V4]

> [!question]- "Đọc từ replica là miễn phí?"
> 298/300 lần cũ trong lab khi secondary đang bận.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Cluster 5 node chịu được mấy node hỏng đồng thời?
> Hai; mất ba thì mất đa số và phải can thiệp tay. [G4]

> [!question]- Câu 2. Retry budget 10 giây, failover đo được 22–31 giây. Chuyện gì xảy ra?
> Request thất bại hàng loạt dù cluster tự phục hồi đúng. Hoặc kéo dài budget, hoặc xếp hàng/ghi nhận để làm sau.

> [!question]- Câu 3. Nhận `2013` khi `COMMIT`. Được phép chạy lại nguyên transaction không?
> Chỉ khi nó idempotent hoặc có khoá phát hiện trùng; lab cho thấy một phần đã commit.

> [!question]- Câu 4. Vì sao `AFTER` làm chậm cả phiên không dùng nó?
> Transaction `EVENTUAL` bắt đầu trên thành viên khác trong lúc commit `AFTER` đang chờ cũng phải đợi. [G2]

> [!question]- Câu 5. Bảng `orders` shard theo `order_id`, màn hình chính liệt kê đơn theo `customer_id`. Sửa thế nào?
> Scatter ở mọi request. Shard theo `customer_id` (colocate), tra `order_id` bằng lookup vindex. [V3]

---

## 10. Checklist thực hành

- [ ] Đã trả lời riêng "cần HA" và "cần thêm sức ghi".
- [ ] Ít nhất 3 node ở 3 vùng lỗi; `group_replication_consistency` chọn có chủ ý.
- [ ] Router/ProxySQL **không** là điểm chết đơn (nhiều instance, hoặc cạnh ứng dụng).
- [ ] Driver có connect timeout **và** socket timeout; pool loại kết nối gặp 1290/2013.
- [ ] Mọi ghi quan trọng idempotent.
- [ ] Đã diễn tập và ghi số đo: kill, đóng băng, chuyển có kế hoạch, mất đa số.
- [ ] Runbook `force_quorum` có bước xác nhận node kia đã tắt.
- [ ] Trước khi shard: liệt kê truy vấn và transaction không chứa khoá shard dự kiến.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · Bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | E1, V6 |
| Giới hạn 9 thành viên, transaction size, expel timeout khi thông điệp lớn | G3 |
| `member_expel_timeout`, hành vi quay lại, autorejoin | G1 |
| Các mức consistency và chi phí | G2 |
| Mất đa số, `force_members` | G4 |
| Routing strategy, Router ngắt kết nối | R1 |
| Read/write splitting | R2, R3 |
| ProxySQL bảng cấu hình, monitor, multiplexing, causal read | P1, P2, P3, P4 |
| VTGate, sharding, vindex, transaction mode, reshard | V1–V5 |
| Số liệu lab | Tôi đo trên 8.0.46 ngày 2026-12-24 |

### Danh mục nguồn

- **E1** — https://endoflife.date/mysql (bên thứ ba)
- **G1** — https://dev.mysql.com/doc/refman/8.4/en/group-replication-responses-failure-expel.html
- **G2** — https://dev.mysql.com/doc/refman/8.4/en/group-replication-configuring-consistency-guarantees.html
- **G3** — https://dev.mysql.com/doc/refman/8.4/en/group-replication-limitations.html
- **G4** — https://dev.mysql.com/doc/refman/8.4/en/group-replication-network-partitioning.html
- **R1** — https://dev.mysql.com/doc/mysql-router/8.4/en/mysql-router-conf-options.html
- **R2** — https://dev.mysql.com/doc/mysql-router/8.4/en/router-read-write-splitting-configuration.html
- **R3** — https://dev.mysql.com/doc/mysql-router/8.4/en/router-read-write-splitting-statements.html
- **P1** — https://proxysql.com/documentation/main-runtime/
- **P2** — https://proxysql.com/documentation/global-variables/mysql-monitor-variables/
- **P3** — https://proxysql.com/documentation/multiplexing/
- **P4** — https://proxysql.com/blog/proxysql-gtid-causal-reads/ (bài 2018)
- **V1** — https://vitess.io/docs/25.0/concepts/vtgate/
- **V2** — https://vitess.io/docs/25.0/reference/features/sharding/
- **V3** — https://vitess.io/docs/reference/features/vindexes/
- **V4** — https://vitess.io/docs/reference/features/distributed-transaction/
- **V5** — https://vitess.io/docs/25.0/reference/vreplication/reshard/
- **V6** — https://vitess.io/blog/2026-04-30-announcing-vitess-24/

> Lưu ý trung thực: (1) Lab trên 8.0.46 (đã EOL), một máy; mỗi kịch bản failover chạy **một lần**. (2) ProxySQL, Vitess, read/write splitting **chưa chạy**. (3) ◇: vai trò VTTablet/Topology/VTOrc ở mục 5 (trang đã mở chỉ mô tả VTGate); scatter và đuôi latency; ràng buộc unique/FK theo shard; `VEXPLAIN`; bảng PostgreSQL. (4) Khoảng 16 giây từ `UNREACHABLE` tới loại dài hơn cấu hình gợi ý; chưa giải thích được. (5) Không rõ vì sao đóng băng gián đoạn lâu hơn kill. (6) Nguồn P4 cũ (ProxySQL 2.0); kiểm lại với bản đang dùng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|REL-MY-04 Replication và HA: binlog, GTID, semi-sync, Group Replication]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04 Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
