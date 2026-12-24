---
type: moc
domain: database
status: living-document
created: 2026-12-23
updated: 2026-12-24
tags: [moc, database, syllabus, database-mastery]
aliases: [Đề cương Database Mastery, Database syllabus, Toàn bộ topic database]
---

# Đề cương toàn bộ topic — Database Mastery

> Danh mục **đầy đủ** các chủ đề của series, dùng làm thước đo "còn thiếu gì". Hub [[Database-Mastery/00-Hub-Database-Mastery]] cho biết bài nào đã có; file này cho biết **tổng thể phải có những gì**.
> Quy ước đợt: **Đ1** đã xong · **Đ2** giao viết 2026-12-23/24 · **Đ3+** các đợt sau. Mỗi dòng là một bài độc lập trừ khi ghi khác.

## Cách tổ chức

```
 L0  Bản đồ ───────────────► nhìn toàn cảnh, chọn họ
 F   Nền tảng quan hệ ─────► mô hình dữ liệu, SQL, thiết kế schema
 L1  Cơ chế chung ─────────► lưu trữ · giao dịch · truy vấn · phân tán
 L2  Từng họ database ─────► 17 họ + 1 nhóm so sánh chéo, mỗi họ cơ bản → internals → vận hành
 L3  Ứng dụng và vận hành ─► truy cập từ ứng dụng · vận hành · tích hợp dữ liệu
```

---

## L0 — Bản đồ (3 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| L0-01 | Bản đồ các họ database: mô hình, lưu trữ, nhân bản | Đ1 |
| L0-02 | Khung chọn database theo workload: đo gì, hỏi gì, loại gì | Đ8 |
| L0-03 | Polyglot persistence: bản ghi gốc, bản dẫn xuất, các đường đồng bộ | Đ8 |

## F — Nền tảng quan hệ, mô hình hoá và SQL (10 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| F-01 | Mô hình quan hệ và đại số quan hệ: relation, key, phép toán, vì sao SQL khai báo được | Đ3 |
| F-02 | Thứ tự xử lý logic của SQL, NULL và logic ba trị, các bẫy ngữ nghĩa | Đ3 |
| F-03 | Ràng buộc toàn vẹn: PK, FK, UNIQUE, CHECK, deferrable; ràng buộc ở database hay ở ứng dụng | Đ3 |
| F-04 | Chuẩn hoá: phụ thuộc hàm, 1NF → BCNF, anomaly cập nhật | Đ3 |
| F-05 | Phi chuẩn hoá có kiểm soát: bảng tổng hợp, materialized view, cột tính sẵn | Đ3 |
| F-06 | Mô hình hoá thời gian: lịch sử, hiệu lực, bitemporal, soft delete, audit | Đ3 |
| F-07 | Mô hình hoá phân cấp và đa hình: adjacency list, nested set, closure table, kế thừa bảng, EAV | Đ3 |
| F-08 | Mô hình hoá cho phân tích: star schema, slowly changing dimension, data vault | Đ3 |
| F-09 | Window function: frame, peer, thứ tự đánh giá, chi phí sort, các mẫu gaps-and-islands | Đ3 |
| F-10 | SQL nâng cao: LATERAL, MERGE, GROUPING SETS, upsert và ngữ nghĩa đồng thời | Đ3 |

## L1 — Cơ chế chung của mọi database (18 bài)

### L1.A Lưu trữ

| Mã | Chủ đề | Đợt |
|---|---|---|
| L1-01 | Page, slotted page, buffer pool và đường đi của một lần đọc/ghi | Đ2 |
| L1-02 | B-tree và LSM-tree: cấu trúc, split/merge, compaction, ba loại amplification | Đ1 (bài cũ) |
| L1-03 | WAL, checkpoint và crash recovery (ARIES: analysis, redo, undo) | Đ2 |
| L1-15 | Phần cứng và hệ điều hành dưới database: SSD, fsync, page cache, direct I/O, torn write | Đ2 |
| L1-16 | Nén và mã hoá dữ liệu: dictionary, RLE, delta, bit-packing, LZ4/ZSTD; khi nào nén làm nhanh hơn | Đ2 |
| L1-17 | Quản lý bộ nhớ và thay trang: LRU, clock, 2Q, ARC; double buffering | Đ2 |
| L1-08 | Họ cấu trúc index: B-tree, hash, bitmap, inverted, GiST/R-tree, skiplist, bloom filter, HNSW | Đ2 |

### L1.B Giao dịch và đồng thời

| Mã | Chủ đề | Đợt |
|---|---|---|
| L1-04 | Transaction, ACID, các anomaly và mức isolation | Đ1 (bài cũ) |
| L1-05 | MVCC: ba trường phái lưu phiên bản và dọn rác | Đ1 (bài cũ) |
| L1-06 | Lock, latch, deadlock, điều phối bi quan | Đ1 (bài cũ) |
| L1-12 | Thuật toán điều khiển đồng thời: 2PL, OCC, timestamp ordering, SSI; so sánh trên cùng một lịch | Đ2 |

### L1.C Truy vấn

| Mã | Chủ đề | Đợt |
|---|---|---|
| L1-07 | Xử lý truy vấn: parser, rewriter, optimizer (cost model, cardinality estimation, join ordering) | Đ2 |
| L1-13 | Engine thực thi: Volcano, vector hoá, biên dịch JIT; thuật toán join, sort, aggregate và tràn bộ nhớ | Đ2 |

### L1.D Phân tán

| Mã | Chủ đề | Đợt |
|---|---|---|
| L1-09 | Replication: single-leader, multi-leader, leaderless; sync/async; lag và các anomaly khi đọc | Đ2 |
| L1-10 | Partitioning và sharding: range/hash/consistent hashing, rebalancing, hotspot, secondary index phân tán | Đ2 |
| L1-11 | Mô hình nhất quán, CAP/PACELC, đồng thuận, đồng hồ | Đ1 (bài cũ) |
| L1-14 | Giao dịch phân tán: 2PC và điểm nghẽn, 3PC, Percolator, saga, deterministic database | Đ2 |
| L1-18 | Mô hình lỗi và kiểm chứng: fail-stop, gray failure, split-brain, fencing; Jepsen, linearizability checker | Đ2 |

---

## L2 — Từng họ database (17 họ + so sánh chéo)

### REL-PG — PostgreSQL

Đã có 20 bài cũ (xem hub). Trước khi viết bài mới phải đối chiếu với các bài cũ để không trùng.

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-PG-20 | Kiến trúc process và bộ nhớ: postmaster, backend, shared buffers, work_mem, background worker | Đ2 |
| REL-PG-21 | Replication và HA: streaming, synchronous, logical, slot, failover, split-brain | Đ2 |
| REL-PG-22 | Declarative partitioning: pruning, partition-wise join, khoá khi attach/detach, giới hạn | Đ2 |
| REL-PG-23 | Backup và PITR: base backup, WAL archiving, timeline, kiểm thử khôi phục | Đ2 |
| REL-PG-24 | TOAST và giá trị lớn: ngưỡng, chiến lược lưu, chi phí cập nhật, JSONB lớn | Đ2 |
| REL-PG-25 | Bảo mật: role, privilege, row-level security, pg_hba, mã hoá, audit | Đ2 |
| REL-PG-26 | Logical decoding và CDC: output plugin, replication slot, publication, rủi ro giữ WAL | Đ3 |
| REL-PG-27 | Full-text search và trigram: tsvector, GIN, ranking, khi nào đủ thay search engine | Đ3 |
| REL-PG-28 | PL/pgSQL, function, trigger, procedure: ngữ nghĩa giao dịch, volatility, chi phí | Đ3 |
| REL-PG-29 | Quan sát và chẩn đoán: pg_stat_statements, wait event, auto_explain, lock tree | Đ3 |
| REL-PG-30 | Nâng cấp phiên bản và thay đổi schema không dừng: pg_upgrade, logical, lock timeout | Đ3 |
| REL-PG-31 | Extension đáng biết: PostGIS, pg_partman, pg_cron, FDW, Citus | Đ3 |
| REL-PG-32 | Thống kê và ước lượng nâng cao: extended statistics, data skew, generic và custom plan | Đ3 |
| REL-PG-33 | Join, sort, hash và parallel query: chọn thuật toán, work_mem, tràn đĩa, giới hạn song song | Đ3 |
| REL-PG-34 | Autovacuum chuyên sâu: tuning, freeze, XID và multixact wraparound | Đ3 |
| REL-PG-35 | WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, I/O đỉnh | Đ3 |
| REL-PG-36 | Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering | Đ3 |
| REL-PG-37 | Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact | Đ3 |
| REL-PG-38 | Bloat và rebuild online: đo bloat, REINDEX CONCURRENTLY, pg_repack | Đ3 |
| REL-PG-39 | Đường I/O: asynchronous I/O, read stream, effective_io_concurrency, đo I/O | Đ3 |
| REL-PG-40 | Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột | Đ3 |

### REL-MY — MySQL InnoDB (11 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-MY-01 | Kiến trúc InnoDB: page, index, buffer pool | Đ2 |
| REL-MY-02 | Redo, undo, binlog, MVCC, crash recovery | Đ2 |
| REL-MY-03 | Khoá: gap, next-key, deadlock, MDL | Đ2 |
| REL-MY-04 | Replication, GTID, semi-sync, Group Replication | Đ2 |
| REL-MY-05 | Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace | Đ4 |
| REL-MY-06 | Thiết kế index: ICP, MRR, covering, index merge, invisible index | Đ4 |
| REL-MY-07 | Đổi schema online: instant/in-place DDL, gh-ost, pt-online-schema-change | Đ4 |
| REL-MY-08 | Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời | Đ4 |
| REL-MY-09 | Backup và PITR: logical, physical, XtraBackup, binlog | Đ4 |
| REL-MY-10 | Chẩn đoán: performance_schema, sys, slow log, wait analysis | Đ4 |
| REL-MY-11 | Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess | Đ4 |

### REL-ORA — Oracle (10 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-ORA-01 | Kiến trúc instance và database | Đ2 |
| REL-ORA-02 | Read consistency và undo | Đ2 |
| REL-ORA-03 | Redo, khoá, optimizer | Đ2 |
| REL-ORA-04 | RAC, Data Guard, partitioning, khác biệt khi chuyển sang PostgreSQL | Đ2 |
| REL-ORA-05 | Index và access path: B-tree, bitmap, function-based, IOT, clustering factor | Đ4 |
| REL-ORA-06 | Partitioning chuyên sâu: chiến lược, local/global index, pruning, exchange | Đ4 |
| REL-ORA-07 | Chẩn đoán hiệu năng: AWR, ASH, ADDM, wait event | Đ4 |
| REL-ORA-08 | Hard parse, shared pool, bind peeking, adaptive cursor sharing | Đ4 |
| REL-ORA-09 | Ổn định kế hoạch: SQL Plan Management, SQL profile, adaptive plan | Đ4 |
| REL-ORA-10 | Backup và khôi phục: RMAN, Flashback, kiểm thử khôi phục | Đ4 |

### REL-MS — SQL Server (8 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-MS-01 | Kiến trúc: buffer pool, transaction log, scheduler | Đ5 |
| REL-MS-02 | Khoá, lock escalation, RCSI và snapshot isolation | Đ5 |
| REL-MS-03 | In-Memory OLTP (Always On chuyển sang REL-MS-12) | Đ5 |
| REL-MS-04 | Index và columnstore: clustered, nonclustered, included column, rowgroup | Đ5 |
| REL-MS-05 | Query Store, execution plan, parameter sniffing | Đ5 |
| REL-MS-06 | tempdb: version store, tranh chấp allocation, spill | Đ5 |
| REL-MS-07 | Backup và recovery: recovery model, log chain, PITR | Đ5 |
| REL-MS-08 | Chẩn đoán: wait statistics, DMV, Extended Events | Đ5 |

### REL-X — So sánh chéo bốn RDBMS (5 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-X-01 | Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server | Đ6 |
| REL-X-02 | Khoá trên bốn engine: hạt khoá, escalation, deadlock | Đ6 |
| REL-X-03 | Heap và clustered index: hệ quả tới đọc, ghi và khoá chính | Đ6 |
| REL-X-04 | Đổi schema không dừng trên bốn engine | Đ6 |
| REL-X-05 | HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO | Đ6 |

### KV — Key-value trong bộ nhớ: Redis, Valkey (6 bài)

KV-01 Kiến trúc và cơ chế (Đ1) · KV-02 Cấu trúc dữ liệu · KV-03 Persistence · KV-04 Replication, Sentinel, Cluster · KV-05 Pattern và ngữ nghĩa · KV-06 Vận hành (Đ2).

### EMB — Engine nhúng và key-value trên đĩa (5 bài, Đ7)

EMB-01 SQLite: định dạng file, B-tree, rollback journal và WAL, khoá · EMB-02 RocksDB: LSM chi tiết, compaction, column family, write stall · EMB-03 LMDB và B-tree copy-on-write, mmap · EMB-04 DuckDB: engine phân tích nhúng · EMB-05 etcd/ZooKeeper: kho cấu hình có đồng thuận.

### DOC — Document: MongoDB (6 bài, Đ2)

DOC-01 Mô hình và BSON · DOC-02 WiredTiger · DOC-03 Replica set · DOC-04 Sharding · DOC-05 Index và aggregation · DOC-06 Transaction.

### SRCH — Search: Elasticsearch, OpenSearch (6 bài, Đ2)

SRCH-01 Inverted index và segment · SRCH-02 Đường ghi và độ bền · SRCH-03 Mapping, analyzer, BM25 · SRCH-04 Thực thi truy vấn và aggregation · SRCH-05 Cluster · SRCH-06 Đồng bộ và hybrid search.

### WC — Wide-column: Cassandra, ScyllaDB (5 bài, Đ2) và HBase/Bigtable (1 bài, Đ7)

WC-01 Mô hình dữ liệu · WC-02 Đường ghi/đọc, compaction, tombstone · WC-03 Phân tán · WC-04 LWT và giao dịch · WC-05 ScyllaDB · WC-06 Bigtable/HBase: tablet, region server, HDFS (Đ7).

### OLAP — Columnar: ClickHouse (5 bài, Đ2)

OLAP-01 Nền tảng columnar · OLAP-02 MergeTree · OLAP-03 Sửa/xoá và các engine · OLAP-04 Replication và phân tán · OLAP-05 Nạp dữ liệu và materialized view.

### LAKE — Data lake và lakehouse (5 bài, Đ7)

LAKE-01 Parquet và ORC ở mức byte · LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán, chi phí · LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit) · LAKE-04 Query engine tách rời: Trino, Spark SQL · LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc.

### TS — Time-series (3 bài, Đ2)

TS-01 Bản chất và nén · TS-02 TimescaleDB · TS-03 Prometheus TSDB và InfluxDB.

### DSQL — Distributed SQL (5 bài, Đ2)

DSQL-01 Kiến trúc chung · DSQL-02 Spanner · DSQL-03 CockroachDB · DSQL-04 TiDB · DSQL-05 Bẫy chung và khung quyết định.

### CLOUD — Database cloud-native (4 bài, Đ7)

CLOUD-01 Tách compute và storage: Aurora, Neon, log là database · CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design · CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn · CLOUD-04 Multi-region và global database.

### VEC — Vector (4 bài, Đ2)

VEC-01 Nền tảng · VEC-02 Thuật toán index · VEC-03 pgvector và engine chuyên dụng · VEC-04 Vận hành và hybrid.

### GR — Graph (3 bài, Đ2)

GR-01 Mô hình và truy vấn · GR-02 Neo4j bên trong · GR-03 Đồ thị không cần graph database và đồ thị phân tán.

### LOG — Log và event store (3 bài, Đ7)

LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ (segment, index, retention, compaction) · LOG-02 Event sourcing store: thứ tự, snapshot, projection · LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree.

---

## L3 — Ứng dụng và vận hành (20 bài)

### L3.A Truy cập từ ứng dụng

| Mã | Chủ đề | Trạng thái |
|---|---|---|
| L3-01 | Driver, wire protocol, prepared statement, pipeline | Đ8 |
| L3-02 | Connection pooling: mô hình process/thread, pool sizing, pooler ngoài | Bài cũ: [[concepts/connection-pooling-pgbouncer]] |
| L3-03 | ORM và persistence trong Java | Bài cũ: [[Database-Patterns/00-Hub-Database-Persistence]] |
| L3-04 | Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock | Đ8 |
| L3-05 | Caching: chiến lược, vô hiệu hoá, stampede | Bài cũ: [[concepts/caching-strategies-comprehensive]] |
| L3-06 | Chọn kiểu ID | Bài cũ: [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] |
| L3-07 | Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor | Đ8 |
| L3-08 | Kiểm thử với database: container, dữ liệu mẫu, kiểm thử migration và đồng thời | Đ8 |

### L3.B Vận hành

| Mã | Chủ đề | Trạng thái |
|---|---|---|
| L3-09 | Schema migration | Bài cũ: [[Database-Patterns/DBMigration/DBMigration-MOC]] · [[Database-Patterns/Liquibase/Liquibase-MOC]] |
| L3-10 | Thay đổi schema không dừng: expand/contract, backfill, khoá DDL | Đ8 |
| L3-11 | Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook | Đ8 |
| L3-12 | Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery | Đ8 |
| L3-13 | Quan sát: metric vàng của database, slow query, wait analysis, cảnh báo | Đ8 |
| L3-14 | Benchmark và capacity planning: workload model, percentile, coordinated omission | Đ8 |
| L3-15 | Bảo mật dữ liệu: xác thực, phân quyền, mã hoá at-rest/in-transit, masking, audit | Đ8 |
| L3-16 | Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering | Đ8 |
| L3-17 | Database trên Kubernetes: operator, storage, khi nào nên và không nên | Đ8 |

### L3.C Tích hợp dữ liệu

| Mã | Chủ đề | Trạng thái |
|---|---|---|
| L3-18 | CDC và outbox | Bài cũ: [[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/Transactional-Outbox]] |
| L3-19 | Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover | Đ8 |
| L3-20 | ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng | Đ8 |

---

## Tổng kết khối lượng

| Tầng | Số bài theo đề cương | Đã có (bài cũ + Đ1) | Đợt Đ2 | Còn lại |
|---|---|---|---|---|
| L0 | 3 | 1 | 0 | 2 |
| F | 10 | 0 | 0 | 10 |
| L1 | 18 | 5 | 13 | 0 |
| L2 | 136 (gồm 20 bài PostgreSQL cũ) | 21 | 56 | 59 |
| L3 | 20 | 6 | 0 | 14 |
| **Tổng** | **187** | **33** | **69** | **85** |

> Đợt Đ2: tính đến sáng 2026-12-24 đã có file cho 67/69 bài, còn L1-16 và L1-12 đang viết. Hub ghi nhận bài thực sự có.

## Thứ tự các đợt sau

Ưu tiên RDBMS trước, mỗi lượt khoảng 5 thread.

1. **Đ3:** F-01 → F-10, REL-PG-26 → 40 (25 bài).
2. **Đ4:** REL-MY-05 → 11, REL-ORA-05 → 10 (13 bài).
3. **Đ5:** REL-MS-01 → 08 (8 bài).
4. **Đ6:** REL-X-01 → 05 (5 bài).
5. **Đ7:** EMB, CLOUD, LAKE, LOG, WC-06 (18 bài).
6. **Đ8:** L3 phần còn thiếu, L0-02, L0-03 (16 bài).
7. **Song song:** đọc đối chiếu các cặp bài cũ nghi trùng ở [[Database-Mastery/01-Ban-Do-Bai-Cu]].

---

## Bổ sung 2026-12-24 — QO: Tối ưu truy vấn thực hành (5 bài)

So sánh PostgreSQL và MySQL trên cùng một ví dụ. Viết ngay sau đợt Đ3.

| Mã | Chủ đề | Đợt |
|---|---|---|
| QO-01 | Điều kiện SARGable: hàm trên cột, ép kiểu ngầm, LIKE, OR, IN, NULL | Đ3b |
| QO-02 | Composite index: thứ tự cột, điều kiện bằng và khoảng, sort, index skip scan | Đ3b |
| QO-03 | Covering index và index-only scan: visibility map, clustered index, cái giá khi ghi | Đ3b |
| QO-04 | Pagination: OFFSET, keyset, thứ tự ổn định, đếm tổng | Đ3b |
| QO-05 | Tối ưu join và đọc execution plan từ đầu đến cuối: ước lượng so với thực tế, ca điển hình | Đ3b |

> Tổng sau bổ sung này: **192 bài**, trong đó 33 bài cũ và Đ1, 69 bài Đ2, **90 bài** thuộc Đ3 trở đi. Số ở mục "Tổng kết khối lượng" phía trên chưa gồm QO.

---

## Bổ sung 2026-12-24 (lần 2) — rà RDBMS theo mục lục tài liệu chính thức

> Đối chiếu: mục lục PostgreSQL docs, Oracle Database Concepts, danh sách architecture guide của SQL Server. MySQL chưa lấy được mục lục chương, rà theo hiểu biết.

### SQL Server thêm (thuộc Đ5, tổng 16 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-MS-09 | Lưu trữ: page, extent, heap, allocation map, forwarded record, ghost cleanup | Đ5 |
| REL-MS-10 | SQLOS: bộ nhớ, scheduler, memory grant, parallelism | Đ5 |
| REL-MS-11 | Optimizer: cardinality estimator, thống kê, Intelligent Query Processing | Đ5 |
| REL-MS-12 | Always On availability group và failover cluster instance | Đ5 |
| REL-MS-13 | Partitioning và sliding window | Đ5 |
| REL-MS-14 | Bảo mật: quyền, row-level security, TDE, Always Encrypted, audit | Đ5 |
| REL-MS-15 | Tranh chấp latch và spinlock | Đ5 |
| REL-MS-16 | T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch | Đ5 |

### So sánh chéo thêm (thuộc Đ6, tổng 9 bài)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-X-06 | Index và optimizer: khả năng khác nhau trên cùng một truy vấn | Đ6 |
| REL-X-07 | Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation | Đ6 |
| REL-X-08 | Backup và PITR trên bốn engine | Đ6 |
| REL-X-09 | Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover | Đ6 |
| REL-X-10 | Index toàn tập: cơ chế, các loại index trên bốn engine, thiết kế theo bài toán (NULL, ORDER BY, khoảng ngày, bảng 10 triệu hàng, nhiều cột) | bổ sung |

### Khoảng trống còn lại của F, PostgreSQL, MySQL, Oracle

| Mã | Chủ đề | Đợt |
|---|---|---|
| F-11 | Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema | Đ6b |
| REL-PG-41 | Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation | Đ6b |
| REL-PG-42 | Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace | Đ6b |
| REL-PG-43 | Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal | Đ6b |
| REL-PG-44 | System catalog, DDL bên trong, view và rule system | Đ6b |
| REL-PG-45 | Wire protocol, prepared statement, pooling theo transaction | Đ6b |
| REL-PG-46 | Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT | Đ6b |
| REL-MY-12 | Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit | Đ6b |
| REL-MY-13 | Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index | Đ6b |
| REL-MY-14 | Procedure, function, trigger, event, view | Đ6b |
| REL-MY-15 | JSON, full-text và spatial | Đ6b |
| REL-MY-16 | Cấu hình: bộ nhớ, thread, I/O | Đ6b |
| REL-MY-17 | Nâng cấp phiên bản và tương thích | Đ6b |
| REL-ORA-11 | PL/SQL: package, cursor, bulk, exception, giao dịch | Đ6b |
| REL-ORA-12 | Multitenant: CDB, PDB, cô lập tài nguyên | Đ6b |
| REL-ORA-13 | Lưu trữ: tablespace, segment, extent, quản lý không gian | Đ6b |
| REL-ORA-14 | Bảo mật: privilege, VPD, TDE, unified auditing | Đ6b |
| REL-ORA-15 | Optimizer chuyên sâu: query transformation, thống kê, join | Đ6b |
| REL-ORA-16 | Parallel execution, direct path và xử lý lô lớn | Đ6b |

> Tổng sau bổ sung: **223 bài**.

### Ba khoảng trống MySQL phát hiện khi đối chiếu mục lục manual 8.4 (chưa viết)

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-MY-18 | Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column | Đ6c |
| REL-MY-19 | Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng | Đ6c |
| REL-MY-20 | MySQL phía ứng dụng: Connector/J | Đ6c |

> Tổng: **226 bài**. Ghi chú “MySQL chưa lấy được mục lục chương” ở trên đã được giải quyết ở mức tên chương và mục cấp một.

### Oracle bổ sung đợt Đ6d

| Mã | Chủ đề | Đợt |
|---|---|---|
| REL-ORA-17 | Kiểu dữ liệu và schema object: sequence, identity, temporary và external table, table cluster, constraint, data dictionary | Đ6d |
| REL-ORA-18 | Materialized view, refresh và query rewrite | Đ6d |
| REL-ORA-19 | Trigger: mutating table, compound trigger | Đ6d |
| REL-ORA-20 | Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC | Đ6d |
| REL-ORA-21 | Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate | Đ6d |
| REL-ORA-22 | Patch, nâng cấp và đổi schema online | Đ6d |
| REL-ORA-23 | JSON, JSON duality và vector search | Đ6d |
| REL-ORA-24 | In-Memory, sharding và Transactional Event Queues | Đ6d |

> Tổng: **234 bài**.

---

## Trạng thái 2026-12-24

Đã viết toàn bộ các đợt Đ1–Đ8, Đ6b, Đ6d và ba bài MySQL bổ sung. L3-02, 03, 05, 06, 09, 18 dùng ghi chú cũ. Các ghi chú “chưa viết” ở trên là lịch sử.
