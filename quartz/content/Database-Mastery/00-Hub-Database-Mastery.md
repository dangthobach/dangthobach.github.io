---
type: moc
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
tags: [moc, database, hub, database-mastery]
aliases: [Database Mastery, Hub Database, Lộ trình Database]
---

# 🗄️ Database Mastery — Hub

> **Điểm vào duy nhất** cho mọi kiến thức database trong vault. Danh mục đầy đủ và phần còn thiếu: [[Database-Mastery/02-De-Cuong-Toan-Bo-Topic]]. Vị trí các bài cũ: [[Database-Mastery/01-Ban-Do-Bai-Cu]].

![[Database-Mastery/assets/dbm-l0-01-ban-do-10-ho-database.svg]]

Ký hiệu: ✅ bài cũ có sẵn · 🆕 bài mới của series · ⬜ chưa viết.

---

## L0 — Bản đồ

- 🆕 [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 Bản đồ các họ database]]
- ⬜ L0-02 Khung chọn database theo workload · L0-03 Polyglot persistence

## F — Nền tảng quan hệ, mô hình hoá và SQL

- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-01-Mo-Hinh-Quan-He-Va-Dai-So-Quan-He|F-01 Mô hình quan hệ và đại số quan hệ]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-02-Thu-Tu-Xu-Ly-SQL-NULL-Va-Bay-Ngu-Nghia|F-02 Thứ tự xử lý logic của SQL, NULL và các bẫy ngữ nghĩa]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-03-Rang-Buoc-Toan-Ven|F-03 Ràng buộc toàn vẹn: database hay ứng dụng?]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-04-Chuan-Hoa-Phu-Thuoc-Ham-1NF-Den-BCNF|F-04 Chuẩn hoá: từ phụ thuộc hàm tới BCNF]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat|F-05 Phi chuẩn hoá có kiểm soát]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit|F-06 Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh|F-07 Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault|F-08 Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-09-Window-Function-Frame-Peer-Va-Gaps-Islands|F-09 Window function: frame, peer, thứ tự đánh giá, chi phí sort, gaps-and-islands]]
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert|F-10 SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời]]

## L1 — Cơ chế chung

| Nhóm | Bài |
|---|---|
| Lưu trữ | 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi\|L1-01 Page, buffer pool]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery\|L1-03 WAL, recovery]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-08-Ho-Cau-Truc-Index\|L1-08 Họ index]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database\|L1-15 Phần cứng và OS]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-16-Nen-Va-Ma-Hoa-Du-Lieu\|L1-16 Nén và mã hoá]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang\|L1-17 Bộ nhớ, thay trang]] |
| Lưu trữ (bài cũ, L1-02) | ✅ [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]] · [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]] · [[Performance-System-Programming/01-Database-Internals/01-Bitcask-Architecture]] · [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format]] · [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]] |
| Giao dịch | ✅ L1-04 [[Database-Patterns/PostgreSQL/15-Transaction-Isolation-Levels-Compared]] · ✅ L1-05 [[Database-Patterns/PostgreSQL/08-MVCC-MySQL-PostgreSQL-Oracle]] · ✅ L1-06 [[Deep-Research-Articles/04-Chon-co-che-khoa-bi-quan-dung-bai-toan]] · [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-12-Thuat-Toan-Dieu-Khien-Dong-Thoi\|L1-12 Điều khiển đồng thời]] |
| Truy vấn | 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer\|L1-07 Optimizer]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van\|L1-13 Engine thực thi]] |
| Phân tán | 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication\|L1-09 Replication]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding\|L1-10 Partitioning, sharding]] · ✅ L1-11 [[concepts/consistency-models-spectrum]] · [[concepts/consensus-raft-paxos]] · [[concepts/distributed-clocks-ordering]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan\|L1-14 Giao dịch phân tán]] · 🆕 [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung\|L1-18 Mô hình lỗi, kiểm chứng]] |

## L2 — Từng họ database

### PostgreSQL

Hub bài cũ (20 bài): [[Database-Patterns/PostgreSQL/00-PostgreSQL-Hub]].

| Bậc | Bài cũ |
|---|---|
| Cơ bản | [[Database-Patterns/PostgreSQL/09-Temporal-Data-Types]] · [[Database-Patterns/PostgreSQL/07-Count-Star-vs-Count-Column]] · [[Database-Patterns/PostgreSQL/13-Grouping-and-Aggregation]] · [[Database-Patterns/PostgreSQL/12-UNION-and-LIKE-Optimization]] |
| Trung cấp | [[Database-Patterns/PostgreSQL/14-CTE-Recursive-Advanced-SQL]] · [[Database-Patterns/PostgreSQL/16-JSON-JSONB-Complete-Guide]] · [[Database-Patterns/PostgreSQL/04-Index-Internals]] · [[Database-Patterns/PostgreSQL/05-Performance-Tuning]] · [[Database-Patterns/PostgreSQL/06-Query-Planner]] |
| Internals | [[Database-Patterns/PostgreSQL/01-ACID-Internals]] · [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]] · [[Database-Patterns/PostgreSQL/02-MVCC-Concurrency]] · [[Database-Patterns/PostgreSQL/18-Snapshot-Internals-Deep-Dive]] |
| Thực chiến | [[Database-Patterns/PostgreSQL/03-Concurrency-Patterns]] · [[Deep-Research-Articles/05-PostgreSQL-locking-thuc-chien-FOR-UPDATE-advisory-SKIP-LOCKED]] · [[Deep-Research-Articles/03-Export-5-trieu-rows-khong-qua-tai-database]] · [[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]] · [[Database-Patterns/PostgreSQL/10-Sharding-When-Why-Pitfalls]] · [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]] |

Bài mới:
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho|20 Process và bộ nhớ]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|21 Replication và HA]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|22 Partitioning]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|23 Backup và PITR]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|24 TOAST]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat|25 Bảo mật]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-27-Full-Text-Search-Va-Trigram|REL-PG-27 PostgreSQL: full-text search và trigram]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-28-PLpgSQL-Function-Trigger-Procedure|REL-PG-28 PostgreSQL: PL/pgSQL, function, trigger, procedure]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29 PostgreSQL: quan sát và chẩn đoán]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung|REL-PG-30 PostgreSQL: nâng cấp phiên bản và đổi schema không dừng]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao|REL-PG-32 Thống kê và ước lượng nâng cao: lấy mẫu, extended statistics, data skew, generic và custom plan]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-33-Join-Sort-Hash-Va-Parallel-Query|REL-PG-33 Join, sort, hash và parallel query trong PostgreSQL]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-39-Duong-IO-Read-Stream-AIO-Va-Do-Luong|REL-PG-39 Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]]

### MySQL InnoDB

- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|01 Kiến trúc]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|02 Redo, undo, binlog]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|03 Khoá]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|04 Replication]]
- ⬜ 05 → 11

### Oracle

- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|01 Kiến trúc]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|02 Read consistency]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|03 Redo, khoá, optimizer]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|04 RAC, Data Guard, migration]]
- ⬜ 05 → 10

### SQL Server và so sánh chéo

⬜ REL-MS-01 → 08 · REL-X-01 → 05

### Redis, Valkey

🆕 [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|01 Kiến trúc]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|02 Cấu trúc dữ liệu]] · [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau|03 Persistence]] · [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|04 Replication, Cluster]] · [[Database-Mastery/05-Key-Value/KV-05-Redis-Pattern-Va-Ngu-Nghia|05 Pattern]] · [[Database-Mastery/05-Key-Value/KV-06-Redis-Van-Hanh-Bo-Nho-Eviction-Do-Tre|06 Vận hành]]

### MongoDB

🆕 [[Database-Mastery/06-Document/DOC-01-MongoDB-Mo-Hinh-Tai-Lieu-Va-BSON|01 Mô hình, BSON]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|02 WiredTiger]] · [[Database-Mastery/06-Document/DOC-03-MongoDB-Replica-Set|03 Replica set]] · [[Database-Mastery/06-Document/DOC-04-MongoDB-Sharding|04 Sharding]] · [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation|05 Index, aggregation]] · [[Database-Mastery/06-Document/DOC-06-MongoDB-Transaction-Da-Tai-Lieu|06 Transaction]]

### Elasticsearch, OpenSearch

🆕 [[Database-Mastery/07-Search/SRCH-01-Inverted-Index-Va-Segment-Lucene|01 Inverted index]] · [[Database-Mastery/07-Search/SRCH-02-Duong-Ghi-Va-Do-Ben|02 Đường ghi]] · [[Database-Mastery/07-Search/SRCH-03-Mapping-Analyzer-Va-Cham-Diem-BM25|03 Mapping, BM25]] · [[Database-Mastery/07-Search/SRCH-04-Thuc-Thi-Truy-Van-Va-Aggregation|04 Truy vấn]] · [[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan|05 Cluster]] · [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search|06 Đồng bộ, hybrid]]

### Cassandra, ScyllaDB

🆕 [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering|01 Mô hình]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction|02 Đường ghi/đọc]] · [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|03 Phân tán]] · [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|04 LWT]] · [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|05 ScyllaDB]]

### ClickHouse

🆕 [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa|01 Columnar]] · [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|02 MergeTree]] · [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree|03 Sửa, xoá]] · [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|04 Replication]] · [[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN|05 Nạp dữ liệu]]

### Time-series

🆕 [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|01 Bản chất, nén]] · [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate|02 TimescaleDB]] · [[Database-Mastery/10-Time-Series/TS-03-Prometheus-TSDB-Va-InfluxDB|03 Prometheus, InfluxDB]] · ✅ [[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]]

### Distributed SQL

🆕 [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|01 Kiến trúc]] · [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency|02 Spanner]] · [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|03 CockroachDB]] · [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|04 TiDB]] · [[Database-Mastery/11-Distributed-SQL/DSQL-05-Bay-Chung-Va-Khi-Nao-Khong-Can-Distributed-SQL|05 Khi nào không cần]]

### Vector

🆕 [[Database-Mastery/12-Vector/VEC-01-Nen-Tang-Tim-Kiem-Vector-Do-Do-Va-Recall|01 Nền tảng]] · [[Database-Mastery/12-Vector/VEC-02-Thuat-Toan-Index-HNSW-IVF-Quantization-DiskANN|02 Thuật toán index]] · [[Database-Mastery/12-Vector/VEC-03-Pgvector-Va-Engine-Chuyen-Dung-Qdrant-Milvus|03 pgvector và engine chuyên dụng]] · [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant|04 Vận hành]]

### Graph

🆕 [[Database-Mastery/13-Graph/GR-01-Mo-Hinh-Va-Truy-Van-Do-Thi|01 Mô hình, truy vấn]] · [[Database-Mastery/13-Graph/GR-02-Neo4j-Ben-Trong-Luu-Tru-Khoa-Va-Cluster|02 Neo4j]] · [[Database-Mastery/13-Graph/GR-03-Do-Thi-Tren-PostgreSQL-Do-Thi-Phan-Tan-Va-Zanzibar|03 PostgreSQL, Zanzibar]]

### Tối ưu truy vấn thực hành

- 🆕 [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable|QO-01 Điều kiện SARGable: viết sao để index còn dùng được]]
- 🆕 [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-02-Composite-Index|QO-02 Composite index: thứ tự cột, bằng và khoảng, sort, skip scan]]
- 🆕 [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-03-Covering-Index-Va-Index-Only-Scan|QO-03 Covering index và index-only scan: đọc nhanh, trả giá khi ghi]]
- 🆕 [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04 Pagination: OFFSET, keyset, thứ tự ổn định và đếm tổng]]
- 🆕 [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-05-Toi-Uu-Join-Va-Doc-Execution-Plan|QO-05 Tối ưu join và đọc execution plan từ đầu đến cuối]]

### Chưa viết

⬜ EMB (5) · CLOUD (4) · LAKE (5) · LOG (3) · WC-06

## L3 — Ứng dụng và vận hành

| Chủ đề | Bài đã có |
|---|---|
| Persistence trong Java | [[Database-Patterns/00-Hub-Database-Persistence]] · [[Database-Patterns/Hibernate-Performance-Deep-Dive]] · [[Database-Patterns/JDBC-vs-R2DBC-vs-VirtualThreads]] · [[Database-Patterns/Hibernate-Reactive-Deep-Dive]] · [[Database-Patterns/Spring-Data-R2DBC-Deep-Dive]] |
| Connection pooling | [[concepts/connection-pooling-pgbouncer]] |
| Schema migration | [[Database-Patterns/DBMigration/DBMigration-MOC]] · [[Database-Patterns/Liquibase/Liquibase-MOC]] |
| Caching | [[concepts/caching-strategies-comprehensive]] |
| CDC và tích hợp | [[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/Transactional-Outbox]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[Microservices-Patterns/Database-per-Service]] |
| Chọn kiểu ID | [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] |

⬜ 14 bài L3 còn lại: xem đề cương.

---

## Lộ trình đọc đề xuất

- **Từ con số 0:** L0-01 → L1-01 → L1-02 → L1-04 → PostgreSQL (cơ bản → trung cấp) → KV-01.
- **Internals:** L1-01 → L1-03 → L1-05 → L1-12 → PostgreSQL (internals) → KV-02 → WC-02 → OLAP-02.
- **System design:** L0-01 → L1-09 → L1-10 → L1-14 → L1-18 → DSQL-01.

## Chuẩn bài viết của series

Câu hỏi mở đầu → TL;DR → cơ chế có hình minh hoạ → những vấn đề hóc búa → lab → hiểu lầm thường gặp → tự kiểm tra → bảng "khẳng định → nguồn". Khẳng định chưa kiểm chứng đánh dấu ◇.

## Liên kết

- MOC cũ: [[_moc/MOC-Database]] · [[_moc/MOC-Database-Internals]]
- Tracker refactor vault: [[_moc/VAULT-REFACTOR-2026-10]]

## Nhật ký

- 2026-12-23 — Tạo series: hub, bản đồ bài cũ, L0-01, KV-01.
- 2026-12-24 — Xong đợt Đ2 (69 bài). Xong đợt Đ3: F-01→10, REL-PG-26→40. Chia bài vào sub folder. Xong track QO.

## Nguồn tham khảo

- [[Database-Mastery/03-Nguon-Tham-Khao-Hieu-Nang]] — website và công cụ chuyên sâu về hiệu năng PostgreSQL, MySQL (2026-12-24).
