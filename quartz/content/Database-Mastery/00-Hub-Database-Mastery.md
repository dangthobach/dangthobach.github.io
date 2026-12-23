---
type: moc
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
tags: [moc, database, hub, database-mastery]
aliases: [Database Mastery, Hub Database, Lộ trình Database]
---

# 🗄️ Database Mastery — Hub

> **Điểm vào duy nhất** cho mọi kiến thức database trong vault, đi từ bản đồ tổng quan → nền tảng chung → từng họ database → tầng ứng dụng và vận hành.
> Series này **không di chuyển bài cũ**: bài cũ giữ nguyên đường dẫn và được xếp vào đúng ô trong lộ trình dưới đây. Bản đồ chi tiết bài cũ → vị trí mới: [[Database-Mastery/01-Ban-Do-Bai-Cu]].

![[Database-Mastery/assets/dbm-l0-01-ban-do-10-ho-database.svg]]

## Cách đọc lộ trình

| Ký hiệu | Nghĩa |
|---|---|
| ✅ | Bài đã có trong vault (giữ nguyên chỗ cũ), dùng làm bài chính của ô này |
| 🆕 | Bài viết mới trong series `Database-Mastery` |
| ⬜ | Dự kiến viết, chưa có bài |

Mã bài: `L0` bản đồ · `L1` nền tảng · `REL` relational · `KV` key-value · `DOC` document · `SRCH` search · `WC` wide-column · `OLAP` columnar · `TS` time-series · `DSQL` distributed SQL · `VEC` vector · `GR` graph · `L3` ứng dụng và vận hành.

---

## L0 — Bản đồ

| Mã | Bài | Trạng thái |
|---|---|---|
| L0-01 | [[Database-Mastery/L0-01-Ban-Do-Cac-Ho-Database]] — 10 họ database, 4 cách xếp dữ liệu trên đĩa, 3 mô hình nhân bản | 🆕 |
| L0-02 | Khung chọn database theo workload (đọc/ghi, truy vấn, nhất quán, vận hành) | ⬜ |
| L0-03 | Polyglot persistence trong PDMS: bản ghi gốc và các bản sao phục vụ đọc | ⬜ |

## L1 — Nền tảng chung cho mọi database

| Mã | Chủ đề | Bài đã có để đọc ngay | Trạng thái |
|---|---|---|---|
| L1-01 | Page, buffer pool, đường đi của một lần đọc/ghi | [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]] · [[concepts/memory-hierarchy-cpu-cache]] | ⬜ bài tổng hợp |
| L1-02 | B-tree và LSM-tree | [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]] · [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]] · [[Performance-System-Programming/01-Database-Internals/01-Bitcask-Architecture]] · [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format]] · [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]] | ✅ |
| L1-03 | WAL, checkpoint, crash recovery | [[Database-Patterns/PostgreSQL/01-ACID-Internals]] · [[Performance-System-Programming/01-Database-Internals/02-Append-Only-Log-Rust]] | ⬜ bài tổng hợp |
| L1-04 | Transaction, isolation, anomaly | [[Database-Patterns/PostgreSQL/15-Transaction-Isolation-Levels-Compared]] | ✅ |
| L1-05 | MVCC: ba trường phái | [[Database-Patterns/PostgreSQL/08-MVCC-MySQL-PostgreSQL-Oracle]] · [[Database-Patterns/PostgreSQL/02-MVCC-Concurrency]] | ✅ |
| L1-06 | Lock, latch, deadlock, điều phối bi quan | [[Deep-Research-Articles/04-Chon-co-che-khoa-bi-quan-dung-bai-toan]] · [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]] | ✅ |
| L1-07 | Xử lý truy vấn: parser, optimizer, executor | [[concepts/query-planner-optimizer]] · [[Database-Patterns/PostgreSQL/06-Query-Planner]] | ⬜ bài tổng hợp |
| L1-08 | Họ cấu trúc index: B-tree, hash, inverted, bitmap, skiplist, HNSW | [[Deep-Research-Articles/01-Thiet-ke-index-B-tree-cho-query-thuc-te]] · [[concepts/probabilistic-data-structures]] | ⬜ bài tổng hợp |
| L1-09 | Replication: single-leader, multi-leader, leaderless | (Notion: xem bản đồ bài cũ) | ⬜ |
| L1-10 | Partitioning và sharding | [[Database-Patterns/PostgreSQL/10-Sharding-When-Why-Pitfalls]] | ⬜ bài tổng hợp |
| L1-11 | Nhất quán, đồng thuận, giao dịch phân tán | [[concepts/consistency-models-spectrum]] · [[concepts/consensus-raft-paxos]] · [[concepts/distributed-clocks-ordering]] | ✅ |

## L2 — Từng họ database

### REL — Relational

**PostgreSQL (trục chính, 20 bài đã có).** Hub riêng: [[Database-Patterns/PostgreSQL/00-PostgreSQL-Hub]]. Thứ tự đọc từ cơ bản đến chuyên sâu:

| Bậc | Bài |
|---|---|
| Cơ bản | [[Database-Patterns/PostgreSQL/09-Temporal-Data-Types]] · [[Database-Patterns/PostgreSQL/07-Count-Star-vs-Count-Column]] · [[Database-Patterns/PostgreSQL/13-Grouping-and-Aggregation]] · [[Database-Patterns/PostgreSQL/12-UNION-and-LIKE-Optimization]] |
| Trung cấp | [[Database-Patterns/PostgreSQL/14-CTE-Recursive-Advanced-SQL]] · [[Database-Patterns/PostgreSQL/16-JSON-JSONB-Complete-Guide]] · [[Database-Patterns/PostgreSQL/04-Index-Internals]] · [[Database-Patterns/PostgreSQL/05-Performance-Tuning]] · [[Database-Patterns/PostgreSQL/06-Query-Planner]] |
| Internals | [[Database-Patterns/PostgreSQL/01-ACID-Internals]] · [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]] · [[Database-Patterns/PostgreSQL/02-MVCC-Concurrency]] · [[Database-Patterns/PostgreSQL/18-Snapshot-Internals-Deep-Dive]] · [[Database-Patterns/PostgreSQL/15-Transaction-Isolation-Levels-Compared]] |
| Thực chiến | [[Database-Patterns/PostgreSQL/03-Concurrency-Patterns]] · [[Deep-Research-Articles/05-PostgreSQL-locking-thuc-chien-FOR-UPDATE-advisory-SKIP-LOCKED]] · [[Deep-Research-Articles/03-Export-5-trieu-rows-khong-qua-tai-database]] · [[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]] · [[Database-Patterns/PostgreSQL/10-Sharding-When-Why-Pitfalls]] · [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]] |

Khoảng trống PostgreSQL: ⬜ REL-PG-20 Kiến trúc process và connection · ⬜ REL-PG-21 Replication và HA (streaming, logical, failover) · ⬜ REL-PG-22 Declarative partitioning · ⬜ REL-PG-23 Backup, PITR · ⬜ REL-PG-24 Extension đáng biết.

**MySQL InnoDB.** ✅ [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]] · [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] · ⬜ REL-MY-01 Kiến trúc InnoDB (buffer pool, change buffer, doublewrite) · ⬜ REL-MY-02 Undo, redo, binlog và two-phase commit nội bộ · ⬜ REL-MY-03 Gap lock, next-key lock · ⬜ REL-MY-04 Replication (GTID, Group Replication).

**Oracle.** ⬜ REL-ORA-01 Kiến trúc instance (SGA, PGA, redo, undo) · ⬜ REL-ORA-02 Read consistency, SCN, ORA-01555 · ⬜ REL-ORA-03 RAC, Data Guard, partitioning · ⬜ REL-ORA-04 Oracle ↔ PostgreSQL: khác biệt khi migration.

### KV — Key-value trong bộ nhớ (Redis, Valkey)

| Mã | Bài | Trạng thái |
|---|---|---|
| KV-01 | [[Database-Mastery/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] — event loop, encoding, persistence, replication, cluster | 🆕 |
| KV-02 | Cấu trúc dữ liệu chuyên sâu: SDS, listpack, quicklist, skiplist, hash table và rehash | ⬜ |
| KV-03 | Persistence chuyên sâu: RDB, AOF, fork, latency | ⬜ |
| KV-04 | Replication, Sentinel, Cluster: failover và mất ghi | ⬜ |
| KV-05 | Pattern: cache, lock, rate limit, stream. Đã có: [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]] · [[concepts/caching-strategies-comprehensive]] | ⬜ bài tổng hợp |
| KV-06 | Vận hành: bộ nhớ, eviction, big key, hot key | ⬜ |

### DOC — Document (MongoDB)

⬜ DOC-01 Mô hình tài liệu và thiết kế schema · ⬜ DOC-02 WiredTiger internals · ⬜ DOC-03 Replica set, oplog, read/write concern · ⬜ DOC-04 Sharding · ⬜ DOC-05 Index và aggregation pipeline · ⬜ DOC-06 Transaction đa tài liệu.
Đã có (tích hợp): [[Microservices-Patterns/Debezium-Postgres-to-MongoDB-Guide]].

### SRCH — Search (Elasticsearch, OpenSearch)

⬜ SRCH-01 Inverted index và segment của Lucene · ⬜ SRCH-02 Shard, replica, đường ghi (translog, refresh, flush) · ⬜ SRCH-03 Mapping, analyzer, chấm điểm BM25 · ⬜ SRCH-04 Hiệu năng query và aggregation · ⬜ SRCH-05 Đồng bộ từ PostgreSQL và lọc theo quyền · ⬜ SRCH-06 Vận hành cluster.
Đã có (liên quan): [[Microservices-Patterns/AuthZ-Platform-Dynamic-5-Layer-Design]] (dịch filter sang ES DSL).

### WC — Wide-column (Cassandra, ScyllaDB)

⬜ WC-01 Mô hình partition key, clustering key · ⬜ WC-02 Đường ghi/đọc, compaction, tombstone · ⬜ WC-03 Ring, gossip, tunable consistency, repair · ⬜ WC-04 Mô hình hóa theo truy vấn, lightweight transaction · ⬜ WC-05 ScyllaDB: shard-per-core.

### OLAP — Columnar (ClickHouse)

⬜ OLAP-01 Lưu theo cột, nén, thực thi vector hóa · ⬜ OLAP-02 MergeTree: part, sparse primary index · ⬜ OLAP-03 Replication và bảng phân tán · ⬜ OLAP-04 Materialized view, projection · ⬜ OLAP-05 Pipeline PostgreSQL → ClickHouse cho báo cáo.

### TS — Time-series

✅ [[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]] · ⬜ TS-01 Mô hình và nén dữ liệu time-series · ⬜ TS-02 TimescaleDB: hypertable, chunk, columnstore · ⬜ TS-03 InfluxDB và Prometheus TSDB.

### DSQL — Distributed SQL

⬜ DSQL-01 SQL trên KV nhân bản: range, Raft, phân phối giao dịch · ⬜ DSQL-02 Spanner: TrueTime và external consistency · ⬜ DSQL-03 CockroachDB · ⬜ DSQL-04 TiDB (TiKV, TiFlash) · ⬜ DSQL-05 Khi nào không cần distributed SQL.
Nền tảng đã có: [[concepts/consensus-raft-paxos]] · [[concepts/distributed-clocks-ordering]].

### VEC — Vector

⬜ VEC-01 Embedding và tìm lân cận gần đúng · ⬜ VEC-02 HNSW, IVF, product quantization · ⬜ VEC-03 pgvector so với engine chuyên dụng · ⬜ VEC-04 Hybrid search cho kho hồ sơ.

### GR — Graph

⬜ GR-01 Property graph và RDF · ⬜ GR-02 Neo4j: native storage, Cypher · ⬜ GR-03 Đồ thị trong PostgreSQL và đồ thị phân quyền.
Đã có (liên quan): [[Database-Patterns/PostgreSQL/14-CTE-Recursive-Advanced-SQL]].

## L3 — Tầng ứng dụng và vận hành

| Chủ đề | Bài đã có |
|---|---|
| Persistence trong Java | [[Database-Patterns/00-Hub-Database-Persistence]] · [[Database-Patterns/Hibernate-Performance-Deep-Dive]] · [[Database-Patterns/JDBC-vs-R2DBC-vs-VirtualThreads]] · [[Database-Patterns/Hibernate-Reactive-Deep-Dive]] · [[Database-Patterns/Spring-Data-R2DBC-Deep-Dive]] |
| Connection pooling | [[concepts/connection-pooling-pgbouncer]] |
| Schema migration | [[Database-Patterns/DBMigration/DBMigration-MOC]] · [[Database-Patterns/Liquibase/Liquibase-MOC]] |
| Caching | [[concepts/caching-strategies-comprehensive]] |
| CDC và tích hợp | [[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/Transactional-Outbox]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[Microservices-Patterns/Database-per-Service]] |
| Chọn kiểu ID | [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] |

---

## Lộ trình đọc đề xuất

- **Từ con số 0:** L0-01 → L1-02 → L1-04 → REL PostgreSQL (bậc Cơ bản → Trung cấp) → KV-01.
- **Backend PDMS (đã vững PostgreSQL):** L0-01 → KV-01 → SRCH-01/02 → DOC-01/03 → L1-09 → L1-10.
- **Internals:** L1-01 → L1-02 → L1-03 → L1-05 → REL PostgreSQL (bậc Internals) → KV-02 → WC-02 → OLAP-02.
- **System design:** L0-01 → L1-09 → L1-10 → L1-11 → DSQL-01 → L0-02.

## Chuẩn bài viết của series

Mỗi bài 🆕 theo mẫu của [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]]: câu hỏi mở đầu → TL;DR → cơ chế có hình minh họa → lab tự chạy → áp dụng PDMS → hiểu lầm thường gặp → tự kiểm tra → bảng "khẳng định → nguồn". Hình minh họa là SVG trong `Database-Mastery/assets/`. Khẳng định gắn phiên bản phải ghi ngày kiểm tra nguồn (`source_checked`).

## Liên kết

- MOC cũ (vẫn dùng được): [[_moc/MOC-Database]] · [[_moc/MOC-Database-Internals]]
- Tracker refactor vault: [[_moc/VAULT-REFACTOR-2026-10]]

## Nhật ký

- 2026-12-23 — Tạo series: hub, bản đồ bài cũ, 2 bài mẫu (L0-01, KV-01), 5 hình SVG. Chưa đổi tên, di chuyển hay gộp bài cũ nào.
