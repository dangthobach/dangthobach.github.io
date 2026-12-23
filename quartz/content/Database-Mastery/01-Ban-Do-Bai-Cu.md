---
type: moc
domain: database
status: living-document
created: 2026-12-23
updated: 2026-12-23
tags: [moc, database, refactor, database-mastery]
aliases: [Bản đồ bài cũ database, Database refactor map]
---

# Bản đồ bài cũ → vị trí trong Database Mastery

> Mọi bài database đã có trong vault, nằm ở đâu và thuộc ô nào của [[Database-Mastery/00-Hub-Database-Mastery]].
> **Không bài nào bị đổi tên, di chuyển hay sửa nội dung.** Tuân theo 7 bất biến ở [[_moc/VAULT-REFACTOR-2026-10]].

> [!warning] Phạm vi đã kiểm
> Bảng này lập từ **tên file và các hub/MOC hiện có** (ngày 2026-12-23). Trong đợt này tôi chỉ đọc toàn văn: `19-Heap-CTID-Vacuum`, `00-PostgreSQL-Hub`, `00-Hub-Database-Persistence`, `MOC-Database`, `MOC-Database-Internals`. Các dòng ghi "nghi trùng" là **giả thuyết cần đọc đối chiếu** trước khi gắn `superseded`.

## 1. Database-Patterns/PostgreSQL (20 bài) → REL

| Bài | Ô trong series | Vai trò |
|---|---|---|
| [[Database-Patterns/PostgreSQL/00-PostgreSQL-Hub]] | REL | Hub con, giữ nguyên |
| [[Database-Patterns/PostgreSQL/01-ACID-Internals]] | REL internals · nguồn cho L1-03 | Bài chính |
| [[Database-Patterns/PostgreSQL/02-MVCC-Concurrency]] | REL internals · nguồn cho L1-05 | Bài chính |
| [[Database-Patterns/PostgreSQL/03-Concurrency-Patterns]] | REL thực chiến · L1-06 | Bài chính |
| [[Database-Patterns/PostgreSQL/04-Index-Internals]] | REL trung cấp · L1-08 | Nghi trùng với `concepts/postgresql-index-internals` |
| [[Database-Patterns/PostgreSQL/05-Performance-Tuning]] | REL trung cấp | Nghi trùng với `concepts/postgresql-performance-deep-dive` |
| [[Database-Patterns/PostgreSQL/06-Query-Planner]] | REL trung cấp · L1-07 | Nghi trùng với `concepts/query-planner-optimizer` |
| [[Database-Patterns/PostgreSQL/07-Count-Star-vs-Count-Column]] | REL cơ bản | Bài chính |
| [[Database-Patterns/PostgreSQL/08-MVCC-MySQL-PostgreSQL-Oracle]] | L1-05 | Bài chính của L1-05 |
| [[Database-Patterns/PostgreSQL/09-Temporal-Data-Types]] | REL cơ bản | Bài chính |
| [[Database-Patterns/PostgreSQL/10-Sharding-When-Why-Pitfalls]] | L1-10 | Bài chính; trùng chủ đề với 3 bài Notion về sharding |
| [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]] | KV-05 | Bài chính |
| [[Database-Patterns/PostgreSQL/12-UNION-and-LIKE-Optimization]] | REL cơ bản | Bài chính |
| [[Database-Patterns/PostgreSQL/13-Grouping-and-Aggregation]] | REL cơ bản | Bài chính |
| [[Database-Patterns/PostgreSQL/14-CTE-Recursive-Advanced-SQL]] | REL trung cấp · GR-03 | Bài chính |
| [[Database-Patterns/PostgreSQL/15-Transaction-Isolation-Levels-Compared]] | L1-04 | Bài chính của L1-04 |
| [[Database-Patterns/PostgreSQL/16-JSON-JSONB-Complete-Guide]] | REL trung cấp · đối chiếu DOC | Bài chính |
| [[Database-Patterns/PostgreSQL/17-Time-Series-Complete-Guide]] | TS | Bài chính |
| [[Database-Patterns/PostgreSQL/18-Snapshot-Internals-Deep-Dive]] | REL internals | Bài chính (mega-note ≈ 73 KB, không tách) |
| [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]] | REL internals · L1-01 | Bài chính, **mẫu chuẩn của series** |

## 2. Database-Patterns (gốc) → REL, L1, L3

| Bài | Ô | Vai trò |
|---|---|---|
| [[Database-Patterns/00-Hub-Database-Persistence]] | L3 | Hub con cho persistence Java |
| [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost]] | L1-02 · REL MySQL | Bài chính |
| [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] | L3 · REL MySQL | Bài chính |
| [[Database-Patterns/Hibernate-Performance-Deep-Dive]] | L3 | Bài chính (mega-note ≈ 272 KB, không tách) |
| [[Database-Patterns/Hibernate-Reactive-Deep-Dive]] | L3 | Bài chính |
| [[Database-Patterns/JDBC-vs-R2DBC-vs-VirtualThreads]] | L3 | Bài chính |
| [[Database-Patterns/Spring-Data-R2DBC-Deep-Dive]] | L3 | Bài chính |

## 3. Schema migration → L3

- [[Database-Patterns/DBMigration/DBMigration-MOC]] và 7 bài `DBMigration-00` đến `DBMigration-06` (Flyway, Atlas, so sánh, enterprise, roadmap, governance).
- [[Database-Patterns/Liquibase/Liquibase-MOC]] và 5 bài `Liquibase-01` đến `Liquibase-05`.

Hai cụm này đã có MOC riêng, giữ nguyên; hub mới chỉ trỏ tới MOC.

## 4. Performance-System-Programming/01-Database-Internals → L1-02, L1-03

| Bài | Ô |
|---|---|
| [[Performance-System-Programming/01-Database-Internals/01-Bitcask-Architecture]] | L1-02 |
| [[Performance-System-Programming/01-Database-Internals/02-Append-Only-Log-Rust]] | L1-03 |
| [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]] | L1-02 |
| [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format]] | L1-02 · nền cho WC-02 |
| [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList]] | L1-02 · nền cho KV-02 |

> [!note] Lệch nhỏ đã thấy
> [[_moc/MOC-Database-Internals]] ghi "07. B-Tree vs LSM-Tree *(planned)*" trong khi file `03-BTree-vs-LSM` đã tồn tại. Chưa sửa MOC cũ; hub mới đã trỏ đúng file.

## 5. concepts/ → L1, L3

| Bài | Ô | Ghi chú |
|---|---|---|
| [[concepts/postgresql-index-internals]] | L1-08 · REL | Nghi trùng với PostgreSQL/04 |
| [[concepts/postgresql-performance-deep-dive]] | REL | Nghi trùng với PostgreSQL/05 |
| [[concepts/query-planner-optimizer]] | L1-07 | Nghi trùng với PostgreSQL/06 |
| [[concepts/connection-pooling-pgbouncer]] | L3 | |
| [[concepts/caching-strategies-comprehensive]] | L3 · KV-05 | |
| [[concepts/probabilistic-data-structures]] | L1-08 | Bloom filter, HyperLogLog |
| [[concepts/consistency-models-spectrum]] | L1-11 | |
| [[concepts/consensus-raft-paxos]] | L1-11 · DSQL | |
| [[concepts/distributed-clocks-ordering]] | L1-11 · DSQL | |
| [[concepts/memory-hierarchy-cpu-cache]] | L1-01 | |
| [[concepts/hibernate-cache-architecture]] · [[concepts/hibernate-entity-state-and-merge]] · [[concepts/hibernate-transaction-flush-clear]] | L3 | Tracker cũ ghi là note ngắn dưới 1 KB |

## 6. Deep-Research-Articles → L1, REL

| Bài | Ô |
|---|---|
| [[Deep-Research-Articles/01-Thiet-ke-index-B-tree-cho-query-thuc-te]] | L1-08 · REL |
| [[Deep-Research-Articles/03-Export-5-trieu-rows-khong-qua-tai-database]] | REL thực chiến |
| [[Deep-Research-Articles/04-Chon-co-che-khoa-bi-quan-dung-bai-toan]] | L1-06 |
| [[Deep-Research-Articles/05-PostgreSQL-locking-thuc-chien-FOR-UPDATE-advisory-SKIP-LOCKED]] | L1-06 · REL |
| [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]] | L1-06 · KV-05 |

## 7. Microservices-Patterns (phần chạm database) → L3

[[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/Debezium-Postgres-to-MongoDB-Guide]] · [[Microservices-Patterns/Transactional-Outbox]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[Microservices-Patterns/Database-per-Service]] · [[Microservices-Patterns/Event-Sourcing]] · [[Microservices-Patterns/Source-Of-Truth-Snapshot-Strategy]]

Các bài này thuộc cụm Microservices; series database chỉ dẫn chiếu, không nhận làm bài chính.

## 8. Notion Knowledge (tầng D, tiếng Anh, tổng quan)

Danh sách lấy từ [[_moc/MOC-Database]]. Vai trò: tài liệu tham khảo; khi bài L0/L1 tương ứng được viết xong thì chắt lọc ý còn thiếu rồi mới xét `superseded`.

| Chủ đề Notion | Ô sẽ thay thế |
|---|---|
| Understanding Database Types · SQL vs NoSQL · Key Steps in the Database Selection Process | L0-01 (đã viết), L0-02 |
| A Crash Course on Relational Database Design · Normalization vs Denormalization | REL (thiết kế schema, chưa có ô riêng) |
| Database Index Internals · Database Indexing Demystified | L1-08 |
| A Guide to Database Transactions: From ACID to Concurrency Control | L1-04 |
| A Crash Course in Database Scaling Strategies · A Crash Course in Database Sharding · A Guide to Database Sharding: Key Strategies | L1-10 |
| A Guide to Database Replication · How to Choose a Replication Strategy | L1-09 |
| A Guide to Top Caching Strategies · Distributed Caching | KV-05 |
| Database Performance Demystified · Unlocking the Power of SQL Queries · SQL Query Optimization — From Simple to Complex · Material view | REL trung cấp |
| How Atlassian Migrated 4 Million Jira Databases to AWS Aurora | L3 case study |

## 9. Việc cần quyết ở đợt sau

- [ ] Đọc đối chiếu 3 cặp nghi trùng (PostgreSQL/04–06 ↔ concepts) và chọn bài canonical theo knowledge ledger.
- [ ] Cụm sharding (PostgreSQL/10 + 3 Notion) → gom ý vào L1-10.
- [ ] Cụm index (concepts + PostgreSQL/04 + Deep-Research/01 + 2 Notion) → gom ý vào L1-08.
- [ ] Thêm ô "thiết kế schema quan hệ" vào REL nếu muốn giữ hai bài Notion về normalization làm nền.
