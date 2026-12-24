---
type: moc
domain: database
tags: [moc, database-mastery]
aliases: [Chuỗi tri thức Database]
---

# Chuỗi tri thức Database Mastery

Mỗi mạch đi theo một câu hỏi xuyên nhiều database: đọc nguyên lý chung trước, rồi xem từng engine hiện thực, cuối cùng so sánh. Hub: [[Database-Mastery/00-Hub-Database-Mastery]].

## Mô hình hoá dữ liệu

1. [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 Bản đồ các họ database: mô hình dữ liệu, cách lưu, cách nhân bản]]
2. [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]]
3. [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat|L0-03 Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ]]
4. [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema|F-11 Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema]]
5. [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]]
6. [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF|F-04 Chuẩn hoá: từ phụ thuộc hàm tới BCNF]]
7. [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]]
8. [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit|F-06 Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit]]
9. [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]]
10. [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]]
11. [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON|DOC-01 MongoDB: mô hình tài liệu và BSON]]
12. [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|WC-01 Wide-column: mô hình dữ liệu, partition key và clustering key]]
13. [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|GR-01 Mô hình và truy vấn đồ thị: property graph, RDF, và vì sao join sâu thì đắt]]
14. [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|GR-03 Đồ thị không cần graph database, đồ thị phân tán, và phân quyền kiểu Zanzibar]]

## SQL, kiểu dữ liệu và ngữ nghĩa

1. [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia|F-02 Thứ tự xử lý logic của SQL, NULL và các bẫy ngữ nghĩa]]
2. [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]]
3. [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert|F-10 SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]]
6. [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]]
8. [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07 Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation]]

## Lưu trữ và bộ nhớ

1. [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi|L1-01 Page, slotted page, buffer pool và đường đi của một lần đọc/ghi]]
2. [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15 Phần cứng và hệ điều hành dưới database]]
3. [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu|L1-16 Nén và mã hoá dữ liệu trong database]]
4. [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17 Quản lý bộ nhớ và thay trang]]
5. [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 Redis: kiến trúc và cơ chế bên trong]]
6. [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|KV-02 Redis: cấu trúc dữ liệu bên trong]]
7. [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|DOC-02 MongoDB: WiredTiger internals]]
8. [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite: định dạng file, B-tree, rollback journal, WAL và khoá]]
9. [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]]
10. [[Database-Mastery/08-Wide-Column/WC-06-Bigtable-Va-HBase-Tablet-Region-Server-HDFS|WC-06 Bigtable và HBase: tablet, region server, tầng file phân tán]]
11. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho|REL-PG-20 PostgreSQL: kiến trúc process và bộ nhớ]]
12. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|REL-PG-24 PostgreSQL: TOAST và giá trị lớn]]
13. [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01 InnoDB: kiến trúc page, index và buffer pool]]
14. [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]]
15. [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01 Oracle: kiến trúc instance và database]]
16. [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]]
17. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler|REL-MS-01 SQL Server: buffer pool, transaction log và scheduler]]
18. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]]
19. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]]
20. [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh|REL-X-03 Heap và clustered index: hệ quả tới đọc, ghi và khoá chính]]

## Giao dịch, MVCC và khoá

1. [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi|L1-12 Thuật toán điều khiển đồng thời: 2PL, T/O, OCC, MVCC và SSI]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]]
3. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03 Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock]]
6. [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02 Oracle: read consistency và undo]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03 Oracle: redo, khoá và optimizer]]
8. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]]
9. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]]
10. [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01 Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server]]
11. [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock|REL-X-02 Khoá trên bốn engine: hạt khoá, escalation, deadlock]]

## WAL, recovery, backup và cứu dữ liệu

1. [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03 WAL, checkpoint và crash recovery]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]]
3. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23 PostgreSQL: backup và point-in-time recovery]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|REL-MY-02 Redo, undo, binlog: MVCC, commit hai pha và crash recovery]]
6. [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]]
8. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]]
9. [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]]
10. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]]
11. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu|L3-16 Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering]]

## Index

1. [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index|L1-08 Họ cấu trúc index]]
2. [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|DOC-05 MongoDB: index và aggregation]]
3. [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable|QO-01 Điều kiện SARGable: viết sao để index còn dùng được]]
4. [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]]
5. [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]]
6. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]]
7. [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]]
8. [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]]
9. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]]
10. [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]]
11. [[Database-Mastery/03-Relational/So-Sanh/REL-X-10-Index-Toan-Tap-Co-Che-Cac-Loai-Index-Va-Thiet-Ke-Theo-Bai-Toan|REL-X-10 Index toàn tập: cơ chế, các loại index trên bốn engine và thiết kế theo bài toán]]

## Optimizer và thực thi truy vấn

1. [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07 Xử lý truy vấn và optimizer]]
2. [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13 Engine thực thi truy vấn]]
3. [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]]
4. [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan|QO-05 Tối ưu join và đọc execution plan từ đầu đến cuối]]
5. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao|REL-PG-32 Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan]]
6. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]]
7. [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]]
8. [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]]
9. [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]]
10. [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]]
11. [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]]
12. [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]]
13. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]]
14. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing|REL-MS-05 SQL Server: execution plan, Query Store và parameter sniffing]]

## Replication, HA và CDC

1. [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09 Replication]]
2. [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18 Mô hình lỗi và kiểm chứng]]
3. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21 PostgreSQL: replication và high availability]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|REL-MY-04 Replication và HA: binlog, GTID, semi-sync, Group Replication]]
6. [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04 Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL]]
8. [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]]
9. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]]
10. [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]]
11. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]]
12. [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]]
13. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]]

## Partitioning và sharding

1. [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding|L1-10 Partitioning và sharding]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|REL-PG-22 PostgreSQL: declarative partitioning]]
3. [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]]
4. [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]]
5. [[Database-Mastery/03-Relational/Oracle/REL-ORA-24-Oracle-In-Memory-Sharding-Va-Transactional-Event-Queues|REL-ORA-24 In-Memory, sharding và Transactional Event Queues]]
6. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]]
7. [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|DOC-04 MongoDB: sharding]]
8. [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03 Phân tán: token ring, tunable consistency và ba cơ chế sửa replica]]
9. [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]]

## Giao dịch phân tán và đồng thuận

1. [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan|L1-14 Giao dịch phân tán]]
2. [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]]
3. [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|DSQL-02 Spanner: TrueTime, commit wait và external consistency]]
4. [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|DSQL-03 CockroachDB: hybrid logical clock, retry và multi-region]]
5. [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|DSQL-04 TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner]]
6. [[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL|DSQL-05 Những bẫy chung và khi nào không cần distributed SQL]]
7. [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|KV-04 Redis: replication, Sentinel và Cluster]]
8. [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|DOC-03 MongoDB: replica set]]
9. [[Database-Mastery/06-Document/DOC-06-MongoDB-Transaction-Da-Tai-Lieu|DOC-06 MongoDB: transaction đa tài liệu]]
10. [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd và ZooKeeper: kho cấu hình có đồng thuận]]
11. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
12. [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]]
13. [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree]]
14. [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04 Lightweight transaction, batch, counter và giao dịch Accord]]
15. [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed]]
16. [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|SRCH-05 Cluster và phân tán: cluster state, bầu master, phân bổ shard, vòng đời index]]
17. [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|GR-02 Neo4j bên trong: lưu trữ native, khoá, isolation và cluster Raft]]

## Đường ghi: log-structured và nén

1. [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau|KV-03 Redis: persistence chuyên sâu]]
2. [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]]
3. [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ]]
4. [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|WC-02 Đường ghi, đường đọc, tombstone và compaction]]
5. [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05 ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets]]
6. [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene|SRCH-01 Inverted index và segment của Lucene]]
7. [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|SRCH-02 Đường ghi và độ bền: buffer, refresh, translog, flush, nhân bản]]
8. [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]]
9. [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree bên trong: part, granule, mark, sparse index và merge]]
10. [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|OLAP-03 Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL]]
11. [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|TS-01 Bản chất dữ liệu time-series và nén]]
12. [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|TS-02 TimescaleDB: hypertable, columnstore và continuous aggregate]]
13. [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|TS-03 Prometheus TSDB và InfluxDB]]
14. [[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN|OLAP-05 Nạp dữ liệu và materialized view: insert theo lô, MV là trigger, dictionary, JOIN, Kafka/CDC]]
15. [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]]
16. [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
17. [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]]

## Chẩn đoán, cấu hình và sự cố

1. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29 PostgreSQL: quan sát và chẩn đoán]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]]
3. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]]
6. [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]]
8. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]]
9. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]]
10. [[Database-Mastery/05-Key-Value/KV-06-Redis-Van-Hanh-Bo-Nho-Eviction-Do-Tre|KV-06 Redis: vận hành, bộ nhớ, eviction và độ trễ]]
11. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]]
12. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning|L3-14 Benchmark và capacity planning: workload model, percentile, coordinated omission]]

## Kết nối và phía ứng dụng

1. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline|L3-01 Driver, wire protocol, prepared statement, pipeline]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]]
3. [[Database-Mastery/03-Relational/MySQL/REL-MY-20-MySQL-Phia-Ung-Dung-Connector-J|REL-MY-20 MySQL phía ứng dụng: Connector/J]]
4. [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]]
5. [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|KV-05 Redis: pattern và ngữ nghĩa]]
6. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
7. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08 Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời]]

## Lập trình trong database

1. [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven|F-03 Ràng buộc toàn vẹn: database hay ứng dụng?]]
2. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-28-PLpgSQL-Function-Trigger-Procedure|REL-PG-28 PostgreSQL: PL/pgSQL, function, trigger, procedure]]
3. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-46-Mo-Rong-PostgreSQL-Type-Operator-Index-AM-Worker-JIT|REL-PG-46 Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT]]
5. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]]
6. [[Database-Mastery/03-Relational/MySQL/REL-MY-14-Stored-Procedure-Function-Trigger-Event-View|REL-MY-14 Procedure, function, trigger, event, view]]
7. [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]]
8. [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]]
9. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-16-TSQL-Procedure-Trigger-Loi-Va-Giao-Dich|REL-MS-16 T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch]]
10. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP|REL-MS-03 SQL Server: In-Memory OLTP]]

## Bảo mật

1. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat|REL-PG-25 PostgreSQL: bảo mật từ kết nối tới từng hàng]]
2. [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]]
3. [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]]
4. [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]]
5. [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]]
6. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]]
7. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor|L3-07 Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor]]

## Đổi schema, nâng cấp và chuyển đổi

1. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung|REL-PG-30 PostgreSQL: nâng cấp phiên bản và đổi schema không dừng]]
2. [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]]
3. [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]]
4. [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]]
5. [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]]
6. [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]]
7. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]]
8. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]]

## Search, JSON và vector

1. [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25|SRCH-03 Mapping, analyzer và chấm điểm BM25]]
2. [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|SRCH-04 Thực thi truy vấn và aggregation]]
3. [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search|SRCH-06 Đồng bộ từ database gốc, và vector/hybrid search]]
4. [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]]
5. [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]]
6. [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]]
7. [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall|VEC-01 Nền tảng tìm kiếm vector: embedding, độ đo, lời nguyền số chiều và recall]]
8. [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|VEC-02 Thuật toán index vector: HNSW, IVF, quantization và DiskANN]]
9. [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|VEC-03 pgvector so với engine chuyên dụng: page, MVCC, WAL và segment]]
10. [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant|VEC-04 Vận hành vector search: filter, hybrid, cập nhật, đổi model, đa tenant]]

## Cloud, serverless và vận hành hạ tầng

1. [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01 Tách compute và storage: Aurora, Neon, "log là database"]]
2. [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]]
3. [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]]
4. [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]]
5. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]]
6. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]]

## Phân tích: columnar, warehouse, lakehouse

1. [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]]
2. [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|OLAP-01 Nền tảng columnar: lưu theo cột, codec, vector hoá và late materialization]]
3. [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]]
4. [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]]
5. [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
6. [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]]
7. [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]]
8. [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc]]
9. [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-20-ETL-ELT-Va-Nap-Lo-Lon|L3-20 ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng]]
