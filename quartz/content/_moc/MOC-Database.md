---
tags: [moc, database, postgresql, sql, nosql]
type: moc
domain: knowledge-management
status: active
created: 2026-04-12
updated: 2026-05-06
---

# 🗄️ MOC — Database

> **Mục tiêu:** Từ lý thuyết schema design → index internals → query optimization → scaling strategy. Kết nối trực tiếp với công việc PostgreSQL stored procedures trong PDMS.

---

## 🏗️ Schema Design

- Relational Database Design Crash Course
  → ER model, normalization 1NF→3NF, keys, constraints. Nền tảng trước khi đi vào advanced topics.
- Normalization vs Denormalization
  → Khi nào normalize (OLTP), khi nào denormalize (analytics, read-heavy). Trade-off cụ thể với ví dụ.
- SQL vs NoSQL
  → Không phải "NoSQL tốt hơn" hay ngược lại. Framework ra quyết định dựa trên data model, consistency, query patterns.
- Understanding Database Types
  → Relational, Document, Key-Value, Column-family, Graph, Time-series, Search. Use case của từng loại.
- Database Selection Process
  → Step-by-step: workload analysis → consistency requirements → query patterns → operational overhead → final decision.

---

## 📊 Indexing

- Index Internals — Data Structures
  → B-tree (sorted, range queries), Hash (equality only), LSM-tree (write-optimized), GIN (full-text, array), BRIN (time-series). Cơ chế hoạt động bên trong.
- Indexing Demystified — Types & Use-Cases
  → Clustered vs Non-clustered, Covering index, Partial index, Composite index. Khi nào index gây hại.
- SQL Query Performance
  → EXPLAIN ANALYZE, index scan vs seq scan, join strategies (Hash Join, Merge Join, Nested Loop). Query rewriting patterns.

---

## ⚡ Performance & Optimization

- Database Performance Demystified
  → Connection pooling, N+1 queries, query plan analysis, vacuum strategy (PostgreSQL), statistics update.
- Materialized Views
  → Khi nào dùng materialized view vs regular view vs application-level cache. Refresh strategies: full vs incremental.
- Database Transactions: ACID to Concurrency Control
  → ACID properties chi tiết. Isolation levels: Read Uncommitted → Serializable. Phantom reads, dirty reads. Row-level locking vs MVCC. **Cực kỳ relevant với stored procedures PDMS.**

---

## 📈 Scaling

### Sharding
- DB Scaling Strategies Crash Course
  → Vertical vs Horizontal scaling. Read replicas. Sharding. Connection pooling (PgBouncer).
- DB Sharding Crash Course
  → Range vs Hash vs Directory-based sharding. Hotspot problem. Cross-shard queries.
- DB Sharding Guide — Key Strategies
  → Shard key selection, resharding, consistent hashing cho sharding. Trade-offs mỗi strategy.

### Replication
- DB Replication Guide
  → Master-slave, synchronous vs asynchronous, replication lag, read-after-write consistency.
- Replication Strategy Decision
  → RPO (Recovery Point Objective) và RTO (Recovery Time Objective) → chọn strategy phù hợp.

### Caching Layer
- Top Caching Strategies
  → Cache-aside, Read-through, Write-through, Write-behind. Eviction policies: LRU, LFU, TTL.
- Distributed Caching
  → Redis vs Memcached. Consistent hashing trong caching. Cache stampede, thundering herd prevention.

---

## 🔄 Case Studies

- Atlassian: 4M Jira DBs → Aurora
  → Large-scale migration strategy. Zero-downtime migration. Schema compatibility. **Relevant với PDMS migration.**

---

## 🔗 Liên kết

- [[MOC-Distributed-Systems]] — Replication, consistency trong distributed context
- [[MOC-System-Design]] — DB là một layer trong system design
- [[MOC-PDMS]] — PostgreSQL stored procedures, batch validation, ETL pipeline
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx]] — Rust database layer

---

## ⚡ Query Optimization (Deep Dive)

- ⭐ SQL Query Optimization — From Simple to Complex
  → Mental model hoàn chỉnh: query lifecycle → EXPLAIN ANALYZE → Layer 1-5 từ simple đến bulk ops 10M+ records. PostgreSQL tricks: LATERAL, FILTER, covering index, UPSERT chaining, parallel query. Pattern áp dụng trực tiếp vào PDMS batch validation.

---

## 🐘 PostgreSQL — Deep Dive Cluster (New)

> Cluster chuyên sâu, tổ chức khoa học — thay thế các notes PostgreSQL phân mảnh trước đây.

- [[Database-Patterns/PostgreSQL/00-PostgreSQL-Hub]] — Entry point
  - [[Database-Patterns/PostgreSQL/01-ACID-Internals]] — Bản chất thật của ACID: WAL, fsync, crash recovery, isolation spectrum
  - [[Database-Patterns/PostgreSQL/02-MVCC-Concurrency]] — MVCC engine: xmin/xmax, snapshot, dead tuples, vacuum, HOT update
  - [[Database-Patterns/PostgreSQL/03-Concurrency-Patterns]] — Edge cases & bài toán thực tế: lost update, write skew, FOR UPDATE, SKIP LOCKED, advisory locks
  - [[Database-Patterns/PostgreSQL/04-Index-Internals]] — B-Tree, GIN, BRIN, partial/covering index
  - [[Database-Patterns/PostgreSQL/05-Performance-Tuning]] — Memory, vacuum, monitoring, anti-patterns
  - [[Database-Patterns/PostgreSQL/06-Query-Planner]] — Cost model, statistics, join algorithms

---

*Tags: #moc #database #postgresql #sql*
*Updated: 2026-05-06*


## Bổ sung (2026-11-02) — ID strategy

> Cách chọn kiểu ID: auto-increment vs UUIDv4 vs Snowflake vs UUIDv7/ULID (`BINARY(16)`), kèm cơ chế InnoDB/B+Tree.

- [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai|Chọn kiểu ID cho hệ thống hiện đại (Database)]]
  → 4 giới hạn của auto-increment · vì sao UUIDv4 làm hỏng InnoDB · nghĩa vụ workerID của Snowflake · vì sao UUIDv7/ULID lưu BINARY(16) là mặc định cho hệ mới.
- [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost|B-tree, clustered index và cái giá của ghi random (Database)]]
  → page · buffer pool · page split · change buffer · phân mảnh nối thành một mạch; cơ chế nền của bài ID strategy phía trên.
- [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum|Heap, CTID và VACUUM (Database)]]
  → PostgreSQL không xếp bảng theo PK: UPDATE tạo tuple mới, index trỏ CTID, vacuum dọn xác; vì sao bảng phình và index-only scan vẫn chạm bảng.


## Bổ sung (2026-12-23) — Series Database Mastery

> Hub mới gom toàn bộ kiến thức database theo 4 tầng (bản đồ → nền tảng → từng họ database → ứng dụng và vận hành). MOC này vẫn giữ nguyên; các link cũ không đổi.

- [[Database-Mastery/00-Hub-Database-Mastery|Database Mastery — Hub]] — lộ trình đánh số từ cơ bản đến chuyên sâu, trạng thái từng bài.
- [[Database-Mastery/01-Ban-Do-Bai-Cu|Bản đồ bài cũ → vị trí mới]] — mỗi bài database cũ thuộc ô nào, cặp nào nghi trùng.
- [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 — Bản đồ các họ database]] — 10 họ, 4 cách xếp dữ liệu trên đĩa, 3 mô hình nhân bản.
- [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 — Redis: kiến trúc và cơ chế bên trong]] — event loop, encoding, RDB/AOF, replication, cluster; có lab đã chạy.
