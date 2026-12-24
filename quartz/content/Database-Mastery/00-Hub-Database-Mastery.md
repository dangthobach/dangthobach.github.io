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

> 🧭 Đọc theo mạch chủ đề xuyên database: [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]].

Ký hiệu: ✅ bài cũ có sẵn · 🆕 bài mới của series · ⬜ chưa viết.

---

## L0 — Bản đồ

- 🆕 [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 Bản đồ các họ database]]
- 🆕 [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]]
- 🆕 [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat|L0-03 Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ]]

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
- 🆕 [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema|F-11 Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema]]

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
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation|REL-PG-41 Kiểu dữ liệu, chuyển đổi kiểu, encoding và collation]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]]
- 🆕 [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-46-Mo-Rong-PostgreSQL-Type-Operator-Index-AM-Worker-JIT|REL-PG-46 Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT]]

### MySQL InnoDB

- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|01 Kiến trúc]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery|02 Redo, undo, binlog]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|03 Khoá]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication|04 Replication]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-05-Optimizer-Va-EXPLAIN-ANALYZE|REL-MY-05 Optimizer và EXPLAIN ANALYZE: thống kê, histogram, hint, optimizer trace]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09 Backup và PITR: logical, physical, XtraBackup, binlog]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit|REL-MY-12 Bảo mật: xác thực, quyền, role, TLS, mã hoá, audit]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-14-Stored-Procedure-Function-Trigger-Event-View|REL-MY-14 Procedure, function, trigger, event, view]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-16-Cau-Hinh-Bo-Nho-Thread-IO|REL-MY-16 Cấu hình: bộ nhớ, thread, I/O]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]]

- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-18-Kieu-Du-Lieu-Va-Thiet-Ke-Bang|REL-MY-18 Kiểu dữ liệu và thiết kế bảng: số, thời gian, múi giờ, DECIMAL, AUTO_INCREMENT, generated column]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]]
- 🆕 [[Database-Mastery/03-Relational/MySQL/REL-MY-20-MySQL-Phia-Ung-Dung-Connector-J|REL-MY-20 MySQL phía ứng dụng: Connector/J]]

### Oracle

- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|01 Kiến trúc]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|02 Read consistency]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|03 Redo, khoá, optimizer]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|04 RAC, Data Guard, migration]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau|REL-ORA-06 Oracle: partitioning chuyên sâu]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08 Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14 Bảo mật: privilege, VPD, TDE và unified auditing]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16 Parallel execution, direct path và xử lý lô lớn]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17 Kiểu dữ liệu, schema object, constraint và data dictionary]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22 Patch, nâng cấp và đổi schema online]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]]
- 🆕 [[Database-Mastery/03-Relational/Oracle/REL-ORA-24-Oracle-In-Memory-Sharding-Va-Transactional-Event-Queues|REL-ORA-24 In-Memory, sharding và Transactional Event Queues]]

### SQL Server và so sánh chéo

- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-01-SQL-Server-Kien-Truc-Buffer-Pool-Log-Scheduler|REL-MS-01 SQL Server: buffer pool, transaction log và scheduler]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-03-SQL-Server-In-Memory-OLTP|REL-MS-03 SQL Server: In-Memory OLTP]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-04-SQL-Server-Index-Va-Columnstore|REL-MS-04 SQL Server: index và columnstore]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-05-Query-Store-Execution-Plan-Parameter-Sniffing|REL-MS-05 SQL Server: execution plan, Query Store và parameter sniffing]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-06-Tempdb-Version-Store-Allocation-Contention-Spill|REL-MS-06 SQL Server tempdb: version store, tranh chấp cấp phát và spill]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07 SQL Server: backup, recovery model, log chain và PITR]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-08-Chan-Doan-Wait-Statistics-DMV-Extended-Events|REL-MS-08 SQL Server: chẩn đoán bằng wait statistics, DMV và Extended Events]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-09-SQL-Server-Luu-Tru-Page-Extent-Heap|REL-MS-09 SQL Server: lưu trữ từ page, extent tới heap, forwarded record và ghost cleanup]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-10-SQL-Server-SQLOS-Bo-Nho-Scheduler-Parallelism|REL-MS-10 SQL Server: SQLOS, bộ nhớ, scheduler, memory grant và parallelism]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-11-SQL-Server-Optimizer-Cardinality-Statistics-IQP|REL-MS-11 SQL Server: optimizer, cardinality estimator, thống kê và Intelligent Query Processing]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12 SQL Server: Always On availability group và failover cluster instance]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window|REL-MS-13 SQL Server: partitioning và sliding window]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit|REL-MS-14 SQL Server: quyền, Row-Level Security, TDE, Always Encrypted và audit]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock|REL-MS-15 SQL Server: tranh chấp latch và spinlock]]
- 🆕 [[Database-Mastery/03-Relational/SQL-Server/REL-MS-16-TSQL-Procedure-Trigger-Loi-Va-Giao-Dich|REL-MS-16 T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch]]

**So sánh bốn engine**

- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-01-Cung-Mot-Lich-Giao-Dich-Bon-Engine|REL-X-01 Cùng một lịch giao dịch trên PostgreSQL, MySQL, Oracle, SQL Server]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-02-Khoa-Tren-Bon-Engine-Hat-Khoa-Escalation-Deadlock|REL-X-02 Khoá trên bốn engine: hạt khoá, escalation, deadlock]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-03-Heap-Va-Clustered-Index-He-Qua-Doc-Ghi-Khoa-Chinh|REL-X-03 Heap và clustered index: hệ quả tới đọc, ghi và khoá chính]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-06-Index-Va-Optimizer-Tren-Bon-Engine|REL-X-06 Index và optimizer: cùng một truy vấn trên bốn engine]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation|REL-X-07 Ngữ nghĩa khác nhau: kiểu dữ liệu, NULL, chuỗi rỗng, collation]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]]
- 🆕 [[Database-Mastery/03-Relational/So-Sanh/REL-X-10-Index-Toan-Tap-Co-Che-Cac-Loai-Index-Va-Thiet-Ke-Theo-Bai-Toan|REL-X-10 Index toàn tập: cơ chế, các loại index trên bốn engine và thiết kế theo bài toán]]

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

### Engine nhúng và key-value trên đĩa

- 🆕 [[Database-Mastery/14-Embedded/EMB-01-SQLite-Dinh-Dang-File-BTree-Journal-WAL-Va-Khoa|EMB-01 SQLite: định dạng file, B-tree, rollback journal, WAL và khoá]]
- 🆕 [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]]
- 🆕 [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]]
- 🆕 [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]]
- 🆕 [[Database-Mastery/14-Embedded/EMB-05-Etcd-ZooKeeper-Kho-Cau-Hinh-Co-Dong-Thuan|EMB-05 etcd và ZooKeeper: kho cấu hình có đồng thuận]]

### Database cloud-native

- 🆕 [[Database-Mastery/15-Cloud/CLOUD-01-Tach-Compute-Va-Storage-Aurora-Neon-Log-La-Database|CLOUD-01 Tách compute và storage: Aurora, Neon, "log là database"]]
- 🆕 [[Database-Mastery/15-Cloud/CLOUD-02-DynamoDB-Partition-Capacity-Index-Single-Table-Design|CLOUD-02 DynamoDB: partition, capacity, GSI/LSI, single-table design]]
- 🆕 [[Database-Mastery/15-Cloud/CLOUD-03-Serverless-Autoscaling-Cold-Start-Connection-Gioi-Han|CLOUD-03 Serverless và autoscaling: cold start, connection, giới hạn]]
- 🆕 [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]]

### Bigtable và HBase

- 🆕 [[Database-Mastery/08-Wide-Column/WC-06-Bigtable-Va-HBase-Tablet-Region-Server-HDFS|WC-06 Bigtable và HBase: tablet, region server, tầng file phân tán]]

### Data lake và lakehouse

- 🆕 [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]]
- 🆕 [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
- 🆕 [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]]
- 🆕 [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]]
- 🆕 [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc]]

### Log và event store

- 🆕 [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01 Log bất biến làm nguồn sự thật: Kafka dưới góc nhìn lưu trữ]]
- 🆕 [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]]
- 🆕 [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree]]

## L3 — Ứng dụng và vận hành

| Chủ đề | Bài đã có |
|---|---|
| Persistence trong Java | [[Database-Patterns/00-Hub-Database-Persistence]] · [[Database-Patterns/Hibernate-Performance-Deep-Dive]] · [[Database-Patterns/JDBC-vs-R2DBC-vs-VirtualThreads]] · [[Database-Patterns/Hibernate-Reactive-Deep-Dive]] · [[Database-Patterns/Spring-Data-R2DBC-Deep-Dive]] |
| Connection pooling | [[concepts/connection-pooling-pgbouncer]] |
| Schema migration | [[Database-Patterns/DBMigration/DBMigration-MOC]] · [[Database-Patterns/Liquibase/Liquibase-MOC]] |
| Caching | [[concepts/caching-strategies-comprehensive]] |
| CDC và tích hợp | [[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/Transactional-Outbox]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[Microservices-Patterns/Database-per-Service]] |
| Chọn kiểu ID | [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]] |

### Bài mới

- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline|L3-01 Driver, wire protocol, prepared statement, pipeline]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-07-Da-Tenant-Co-Lap-Va-Noisy-Neighbor|L3-07 Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08 Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning|L3-14 Benchmark và capacity planning: workload model, percentile, coordinated omission]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu|L3-16 Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]]
- 🆕 [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-20-ETL-ELT-Va-Nap-Lo-Lon|L3-20 ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng]]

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
- 2026-12-24 — Xong đợt Đ2 (69 bài). Xong đợt Đ3: F-01→10, REL-PG-26→40. Chia bài vào sub folder. Xong track QO. Xong đợt Đ4: REL-MY-05→11, REL-ORA-05→10.
- 2026-12-24 — Xong Đ5 (REL-MS-01→16), Đ6 (REL-X-01→09), Đ6b (F-11, REL-PG-41→46, REL-MY-12→17, REL-ORA-11→16). Lab SQL Server và Oracle chưa chạy.
- 2026-12-24 — Xong Đ6d (REL-ORA-17→24). Chạy lại lab F-01→05, REL-PG-31→35 trên PostgreSQL 16.16. Thêm trang Chuỗi tri thức.
- 2026-12-24 — Xong REL-MY-18→20, Đ7 (18 bài), Đ8 (16 bài).
- 2026-12-24 — Thêm REL-X-10: bài tổng hợp về index (cơ chế, NULL, ORDER BY, khoảng ngày, bảng 10 triệu hàng, nhiều cột), lab 10 triệu hàng trên PostgreSQL 16.16 và MySQL 8.0.46.

## Nguồn tham khảo

- [[Database-Mastery/03-Nguon-Tham-Khao-Hieu-Nang]] — website và công cụ chuyên sâu về hiệu năng PostgreSQL, MySQL (2026-12-24).
