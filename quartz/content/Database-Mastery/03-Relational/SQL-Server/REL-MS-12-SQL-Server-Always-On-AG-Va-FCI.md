---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, sql-server, relational, always-on, availability-group, failover-cluster, ha, dr, wsfc, learning]
aliases: [Always On availability group, SQL Server AG, failover cluster instance, SQL Server FCI, HADR_SYNC_COMMIT, lease timeout, forced failover]
---

# REL-MS-12 — SQL Server: Always On availability group và failover cluster instance

> **Bài này dành cho ai?** Bạn biết streaming replication của PostgreSQL và cần hiểu SQL Server giữ tính sẵn sàng thế nào, mất dữ liệu trong điều kiện nào, và vì sao failover đôi khi không xảy ra.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. FCI và AG bảo vệ trước những hỏng hóc nào khác nhau?
> 2. Commit đồng bộ chờ tới bước nào ở secondary?
> 3. Secondary đồng bộ chết thì primary dừng hay chạy tiếp?
> 4. Lease, health check và session timeout khác gì nhau?
> 5. Đọc trên secondary ảnh hưởng ngược gì tới primary?
> 6. Forced failover làm gì với phần dữ liệu chưa gửi?

> [!summary] TL;DR
> 1. **FCI**: một instance, một bản dữ liệu trên shared storage, chuyển node. **AG**: nhóm user database, mỗi replica một bản.
> 2. Synchronous commit chờ secondary **harden log**, không chờ redo.
> 3. Secondary quá session timeout bị gạt khỏi đường commit: mặc định **ưu tiên sẵn sàng hơn bảo vệ dữ liệu**. `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT` đảo lại.
> 4. Automatic failover cần cặp synchronous + automatic, đang `SYNCHRONIZED`, WSFC còn quorum, và điều kiện lỗi thoả.
> 5. RPO đo bằng log send queue, RTO bằng redo queue cộng thời gian phát hiện.
> 6. Login và Agent job không nằm trong AG thường.

---

## 0. Ẩn dụ: quầy giao dịch dự phòng

FCI là một quầy, một cuốn sổ, và một nhân viên dự bị ngồi vào khi người kia vắng. Cuốn sổ cháy thì hết. AG là nhiều chi nhánh, mỗi nơi chép một cuốn sổ riêng từ nhật ký gửi về. Chép đồng bộ thì khách chờ chi nhánh kia xác nhận "đã cất nhật ký vào két", chưa cần "đã chép vào sổ".

---

## 1. Hai công nghệ, hai phạm vi

![[Database-Mastery/assets/dbm-rel-ms-12-fci-vs-ag.svg]]

### 1.1 Failover cluster instance

FCI là **một instance** cài trên nhiều node của Windows Server Failover Cluster (WSFC). Tại một thời điểm chỉ một node sở hữu resource group; khi hỏng, cluster chuyển quyền và instance khởi động ở node khác. Client dùng cùng tên mạng ảo. [FCI]

- Bảo vệ ở mức **instance**: login, job, mọi database đi cùng nhau vì cùng một bộ đĩa. [FCI]
- Lưu trữ dùng chung: cluster disk, SMB, Storage Spaces Direct, CSV. [FCI]
- Thời gian failover gồm cả recovery. Nhiều dirty page làm thời gian dài và khó đoán; **indirect checkpoint** giới hạn lượng này. [FCI]
- Không bảo vệ trước hỏng chính bản dữ liệu dùng chung.

Một FCI có thể là replica của AG, nhưng khi đó **không có automatic failover** của AG từ FCI sang node khác. [FCI]

### 1.2 Availability group

AG là nhóm user database failover cùng nhau: một primary, **tối đa 8 secondary**, trong đó tối đa **5 replica synchronous** tính cả primary (từ 2019; 2017 là 3). [OV]

| Biến thể | Đặc điểm |
|---|---|
| AG đầy đủ | Enterprise edition; HA trên WSFC (Windows) hoặc Pacemaker (Linux) [OV] |
| Basic AG | Standard edition, một database [OV] |
| Read-scale AG | Không cluster manager, chỉ để mở rộng đọc [OV] |
| Contained AG | Mang theo phần `master`, `msdb` (user, login, quyền, job) [CAG] |
| Distributed AG | AG của hai AG, mỗi AG một cluster; chỉ một bên ghi; chuyển bên bằng failover thủ công [DAG] |

Secondary được dựng từ cùng chuỗi log; AG còn có **automatic page repair** khi gặp page hỏng. [OV]

---

## 2. Đường đi của log và commit

![[Database-Mastery/assets/dbm-rel-ms-12-commit-dong-bo.svg]]

Với synchronous commit [AM]:

1. Primary nhận transaction, ghi log record và **đồng thời** gửi sang secondary.
2. Primary chờ xác nhận.
3. Secondary ghi log xuống đĩa rồi trả ack.
4. Primary hoàn tất commit và trả lời client.

Một thread **redo** riêng cho mỗi secondary database áp log vào page sau đó. [RS] Thay đổi chỉ thấy được trên secondary sau khi redo xong, nên "synchronous" **không** có nghĩa là đọc được ngay (khác `remote_apply` của PostgreSQL ◇).

Commit đồng bộ chỉ xảy ra khi **cả** primary lẫn secondary đều đặt synchronous; primary đặt asynchronous thì không chờ ai. [AM] Thời gian chờ hiện ra ở wait `HADR_SYNC_COMMIT` ◇.

### 2.1 Flow control

Primary giới hạn số message chưa được ack theo replica và theo database, và khoảng cách LSN. Chạm ngưỡng thì ngừng gửi tới khi có ack; trạng thái đồng bộ vẫn báo bình thường nhưng RPO xấu đi. Đo bằng counter `Flow control/sec` và `Flow Control Time (ms/sec)`. [MON]

---

## 3. Failover

### 3.1 Ba hình thức [FO]

| Hình thức | Điều kiện | Mất dữ liệu |
|---|---|---|
| Automatic | primary và đích đều synchronous + `AUTOMATIC`, đích đang synchronized, WSFC có quorum, điều kiện failover policy thoả | Không |
| Planned manual | cả hai synchronous và đang `SYNCHRONIZED` | Không |
| Forced | DBA chạy lệnh, đích đang `SECONDARY` hoặc `RESOLVING`; vẫn cần quorum | Có thể |

Replica asynchronous không bao giờ ở trạng thái synchronized và chỉ hỗ trợ forced failover. [AM]

Sau khi đổi vai, primary mới **undo** các transaction chưa commit; transaction đã commit không bị cuộn lại. Lock cô lập phần đang undo nên client dùng được database trong lúc đó. [FO]

### 3.2 Phát hiện sự cố

![[Database-Mastery/assets/dbm-rel-ms-12-phat-hien-su-co.svg]]

**Lease** là cơ chế bắt tay giữa SQL Server và resource host của cluster. Mặc định `LeaseTimeout` 20 giây, gia hạn theo chu kỳ một nửa. Không gia hạn được thì AG tự offline **trước khi** cluster kịp dựng primary khác: đây là hàng rào chống split-brain. CPU ghim 100%, thiếu bộ nhớ, paging, đang ghi memory dump đều có thể làm lỡ lease. [LH]

**Health check**: resource DLL chạy `sp_server_diagnostics` mỗi `HealthCheckTimeout / 3` (mặc định 30 giây, tức 10 giây một lần), xét các thành phần system, resource, query processing, io subsystem, events. [LH] `FailureConditionLevel` 0–5 quyết định mức nào thì failover, mặc định **3** (lỗi nghiêm trọng của server). [LH][FP]

**Session timeout** (mặc định 10 giây, tối thiểu 5) là ping giữa các replica. Hết hạn thì replica `DISCONNECTED` và commit không chờ nó nữa. [OV]

Microsoft khuyên **không hạ** các timeout dưới mặc định; và `½ × LeaseTimeout` phải nhỏ hơn `SameSubnetThreshold × SameSubnetDelay` của cluster. [LH]

---

## 4. Secondary đọc được

- Mọi truy vấn trên secondary được ánh xạ thành **snapshot isolation**, kể cả khi đặt isolation khác; lock hint bị bỏ qua. [RS]
- Không tạo được index riêng; phải tạo ở primary rồi để log mang sang. [RS]
- Statistics còn thiếu được tạo dạng **tạm thời** trên secondary. [RS]
- Truy vấn giữ `Sch-S` có thể chặn redo của DDL; XEvent `lock_redo_blocked`. [RS]

Client nối qua **listener**. Read-only routing cần `ApplicationIntent=ReadOnly`, database trong AG ở connection string (hoặc làm default database), và cấu hình routing. [LS] Trải nhiều subnet thì đặt `MultiSubnetFailover=True` ◇.

---

## 5. Những vấn đề hóc búa

### 5.1 "Synchronous" mà vẫn mất dữ liệu

**Chuỗi sự kiện.** (1) Đường mạng tới secondary đứt. (2) Sau 10 giây primary đánh dấu `NOT SYNCHRONIZING` và commit một mình. [AM] (3) Vài phút sau primary hỏng. (4) Forced failover sang secondary: mọi commit trong khoảng đó biến mất.

**Cơ chế phòng.** `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = n` (mặc định 0, tối đa số replica trừ 1). Không đủ n replica thì **commit trên primary thất bại**. [CR]

**Đánh đổi.** Hai node với n = 1: secondary bảo trì là primary ngừng ghi. Muốn vừa bảo vệ vừa sẵn sàng cần ít nhất ba replica synchronous.

**Phát hiện.** Cảnh báo ngay khi một replica synchronous rời `SYNCHRONIZED`.

### 5.2 Automatic failover không xảy ra

Kiểm lần lượt [FO][LH]:

1. Failover mode của **cả hai** có phải `AUTOMATIC`?
2. Secondary có synchronized ở **mọi** database? `is_failover_ready` trong `sys.dm_hadr_database_replica_cluster_states`. [FF]
3. WSFC còn quorum? Quorum tính trên mọi node của cluster, kể cả node không chứa replica; không có witness kiểu database mirroring. [OV]
4. Lỗi có đạt `FailureConditionLevel`? Một database hỏng chưa chắc làm failover: mức mặc định xét sức khoẻ instance; muốn xét từng database cần bật database-level health detection ◇.
5. Cluster có giới hạn số lần failover trong một khoảng thời gian ◇.

### 5.3 Secondary đọc làm primary phình

**Cơ chế.** Vì truy vấn trên secondary chạy dưới snapshot isolation, ghost cleanup trên **primary** phải đợi đến khi không secondary nào còn cần bản cũ. [RS] Một báo cáo chạy 6 giờ làm ghost và version tích tụ ở primary; `DBCC SHRINKFILE` cũng có thể thất bại. [RS] Ngoài ra dòng mang thêm 14 byte versioning ([[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap]]).

**Phát hiện.** `version_ghost_record_count` cao trên primary. Chú ý: chạy `sys.dm_db_index_physical_stats` **trên secondary** lấy lock `IS` và có thể chặn redo. [RS]

**Xử lý.** Giới hạn thời gian truy vấn báo cáo; chia nhỏ; đưa báo cáo dài sang kho riêng.

So với PostgreSQL ◇: tương đương `hot_standby_feedback = on`, nhưng ở đây không có lựa chọn huỷ truy vấn thay vì phình.

### 5.4 Redo tụt lại, RTO phình

**Cơ chế.** Secondary harden log kịp nhưng redo chậm: I/O kém, redo bị `Sch-S` chặn, hoặc transaction cực lớn.

**Ước lượng** [MON]:

```
RTO ≈ T_phát_hiện + T_overhead_cluster + redo_queue_size / redo_rate
RPO ≈ log_send_queue_size / tốc_độ_sinh_log
```

RPO chia cho tốc độ **sinh** log, không phải tốc độ gửi. Cách xấp xỉ đơn giản hơn: chênh lệch `last_commit_time` giữa primary và secondary. [MON]

```sql
SELECT ar.replica_server_name, DB_NAME(d.database_id) AS db,
       d.synchronization_state_desc, d.log_send_queue_size, d.log_send_rate,
       d.redo_queue_size, d.redo_rate, d.last_commit_time
FROM sys.dm_hadr_database_replica_states d
JOIN sys.availability_replicas ar ON ar.replica_id = d.replica_id;
```

Với nhiều database, cái xấu nhất quyết định. [MON] Secondary bị suspend hoặc mất kết nối còn giữ **log truncation** ở primary, log đầy dần. [FF]

### 5.5 Forced failover và đường rẽ recovery

Forced failover mở một **recovery fork** mới. Bản cũ và bản mới đều chứa dữ liệu bên kia không có. Sau đó mọi secondary database, gồm primary cũ khi quay lại, ở trạng thái **SUSPENDED**. [FO][FF]

Trước khi `RESUME` (thao tác này cuộn bỏ phần không có trên primary mới), hãy tạo **database snapshot** trên database đang suspended để cứu dữ liệu. [FF] Chọn đích: so `end_of_log_lsn`, cao hơn là mới hơn. [FF] Từ 2025, bước đồng bộ lại (undo-of-redo) xin page theo lô bất đồng bộ nên nhanh hơn. [FO]

Ép quorum trên cluster cũng bắt buộc forced failover, vì thông tin "ai đang synchronized" trong cluster có thể đã cũ. [FO]

### 5.6 Failover xong ứng dụng không đăng nhập được, job biến mất

**Cơ chế.** AG thường chỉ mang user database; login, job nằm ở `master`, `msdb` của từng instance. [CAG]

**Xử lý.** Contained AG, hoặc quy trình đồng bộ login (giữ SID) và job; job cần kiểm "replica này có phải primary không" trước khi chạy ◇. Tương tự, **backup preference** chỉ là gợi ý; script backup phải tự tôn trọng. [OV]

### 5.7 Failover vì server bận, không phải vì chết

**Cơ chế.** Lỡ lease hoặc health check khi tài nguyên cạn: memory dump, paging, CPU ghim, I/O treo. [LH]

**Phát hiện.** Cluster log kèm bộ đếm CPU, bộ nhớ, đĩa khi lease timeout (2025 thêm cho health check timeout). [LH]

**Xử lý.** Sửa nguyên nhân trước; nới timeout chỉ khi hiểu rằng cũng làm chậm phát hiện hỏng thật.

---

## 6. Phòng thí nghiệm (tự chạy)

> **Chưa được chạy**: môi trường viết bài không có SQL Server. Cần hai instance Developer và một cluster; cách ít hạ tầng nhất là read-scale AG (`CLUSTER_TYPE = NONE`), không có automatic failover nhưng quan sát được đường log ◇.

Kịch bản trên cluster thử nghiệm:

1. Tạo AG hai replica synchronous + automatic; chạy vòng lặp insert ghi lại id đã được xác nhận.
2. Chặn mạng giữa hai node. Đo: sau bao lâu insert chạy tiếp; trạng thái `synchronization_state_desc`.
3. Đặt `ALTER AVAILABILITY GROUP [ag] SET (REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 1);` rồi lặp lại. Kỳ vọng commit thất bại.
4. Planned failover; đo thời gian gián đoạn phía client qua listener.
5. Trên secondary đọc được, mở transaction dài; `DELETE` ở primary và theo dõi `version_ghost_record_count`.
6. Với đặt về 0: chặn mạng, insert tiếp, tắt primary, `FORCE_FAILOVER_ALLOW_DATA_LOSS`; đếm id đã xác nhận nhưng không còn.

---

## 7. Hiểu lầm thường gặp

> [!warning]- "Synchronous commit nghĩa là không bao giờ mất dữ liệu"
> Chỉ đúng khi secondary đang synchronized tại lúc primary hỏng. [AM]

> [!warning]- "Đọc secondary đồng bộ luôn thấy dữ liệu mới nhất"
> Commit chờ harden, không chờ redo. [AM][RS]

> [!warning]- "AG thay được backup"
> Lệnh xoá nhầm cũng được redo sang mọi replica ◇.

> [!warning]- "FCI bảo vệ dữ liệu"
> Chỉ có một bản dữ liệu. [FCI]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Redo queue 6 GB, redo rate 50 MB/s. Phần redo trong RTO?
> `6144 / 50 ≈ 123 giây`, chưa kể phát hiện và overhead cluster.

> [!question]- Câu 2. Log send queue 500 MB, log sinh 20 MB/s. RPO?
> Khoảng 25 giây dữ liệu.

> [!question]- Câu 3. Session timeout hết hạn có tự gây failover không?
> Không tự nó; nó chỉ gạt replica khỏi đường commit. Failover do lease, health check và cluster quyết định.

> [!question]- Câu 4. Vì sao index không dùng cho báo cáo lại phải tạo ở primary?
> Secondary database chỉ đọc; thay đổi schema tới qua log. [RS]

---

## 9. Checklist thực hành

- [ ] RPO, RTO viết thành số và đo định kỳ bằng DMV.
- [ ] Quyết định rõ giá trị `REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT`.
- [ ] Cảnh báo: rời synchronized, send/redo queue, log sắp đầy.
- [ ] Login, job, linked server được đồng bộ hoặc dùng contained AG.
- [ ] Backup độc lập với AG, đã thử restore.
- [ ] Diễn tập forced failover, gồm bước database snapshot.
- [ ] Ứng dụng dùng listener, có retry cho lỗi chuyển tiếp.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng track: [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP]]

---

## 📚 Tài liệu dẫn chứng

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24).** Gồm thay đổi của SQL Server 2025 (17.x). Tài liệu đọc từ kho chính thức `MicrosoftDocs` trên GitHub.

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Số replica, edition, biến thể, quorum, session timeout, backup preference | OV |
| Chế độ commit, thứ tự commit, timeout đồng bộ | AM |
| Ba loại failover, undo-of-redo, recovery fork | FO |
| Forced failover, resume, snapshot, is_failover_ready | FF |
| Lease, health check, failure level mặc định | LH, FP |
| Secondary đọc | RS |
| Flow control, RPO/RTO | MON |
| REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT | CR |
| FCI | FCI |
| Contained, distributed AG, listener | CAG, DAG, LS |

### Danh mục nguồn

- [OV] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/overview-of-always-on-availability-groups-sql-server
- [AM] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/availability-modes-always-on-availability-groups
- [FO] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/failover-and-failover-modes-always-on-availability-groups
- [FF] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/perform-a-forced-manual-failover-of-an-availability-group-sql-server
- [LH] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/availability-group-lease-healthcheck-timeout
- [RS] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/active-secondaries-readable-secondary-replicas-always-on-availability-groups
- [MON] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/monitor-performance-for-always-on-availability-groups
- [CAG] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/contained-availability-groups-overview
- [DAG] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/distributed-availability-groups
- [LS] https://learn.microsoft.com/sql/database-engine/availability-groups/windows/listeners-client-connectivity-application-failover
- [FCI] https://learn.microsoft.com/sql/sql-server/failover-clusters/windows/always-on-failover-cluster-instances-sql-server
- [FP] https://learn.microsoft.com/sql/sql-server/failover-clusters/windows/failover-policy-for-failover-cluster-instances
- [CR] https://learn.microsoft.com/sql/t-sql/statements/create-availability-group-transact-sql

> Lưu ý trung thực: (1) Không lab hay câu SQL nào được chạy, không có failover nào được đo. (2) Điểm ◇ chưa đối chiếu: so sánh với PostgreSQL, `HADR_SYNC_COMMIT`, `MultiSubnetFailover`, database-level health detection, giới hạn số failover của cluster, script job kiểm vai trò, đặc điểm lab read-scale, AG không thay backup. (3) Ví dụ số ở mục 8 là giả định. (4) Danh sách kiểm và đề xuất thiết kế là gợi ý của bài.
>
> Về đường dẫn: nội dung được đọc từ file nguồn trong kho `MicrosoftDocs` (`sql-docs`, `SupportArticles-docs`) trên GitHub. Ngày 2026-12-24 đã đối chiếu từng link `learn.microsoft.com` với file nguồn tương ứng trong kho (link có tồn tại); không phải mọi trang đều được mở trực tiếp trên `learn.microsoft.com`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
