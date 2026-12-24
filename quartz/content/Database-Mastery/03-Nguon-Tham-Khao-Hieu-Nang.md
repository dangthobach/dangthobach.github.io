---
type: moc
domain: database
status: living-document
created: 2026-12-24
updated: 2026-12-24
tags: [moc, database, database-mastery, performance, reference]
aliases: [Nguồn tham khảo hiệu năng database, Database performance resources]
---

# Nguồn chuyên sâu về hiệu năng PostgreSQL và MySQL

> Danh sách do người dùng cung cấp ngày 2026-12-24, xếp vào series [[Database-Mastery/00-Hub-Database-Mastery]].
> Bản gốc không kèm URL. URL đánh dấu ◇ được điền theo hiểu biết sẵn có, **chưa mở kiểm tra**.

## Cách dùng khi viết bài

1. Tài liệu chính thức và mã nguồn là căn cứ cho khẳng định về cơ chế.
2. Blog chuyên gia dùng cho phân tích, tình huống thực tế; ghi rõ phiên bản và ngày bài viết.
3. Số liệu benchmark của blog không dùng làm kết luận chung; đo lại trên workload của mình.

## PostgreSQL

| Nguồn | Dùng cho | Đọc khi học |
|---|---|---|
| [PostgreSQL Docs, Performance Tips](https://www.postgresql.org/docs/current/performance-tips.html) ◇ | EXPLAIN, planner, statistics, vacuum, WAL | REL-PG-32 → 35 |
| [PostgreSQL Wiki, Performance Optimization](https://wiki.postgresql.org/wiki/Performance_Optimization) ◇ | Tuning, slow query | REL-PG-29, 40 |
| [CYBERTEC Blog](https://www.cybertec-postgresql.com/en/blog/) ◇ | MVCC, bloat, autovacuum, lock | REL-PG-34, 37, 38 |
| [pganalyze Blog](https://pganalyze.com/blog) | Phân tích plan, index, thống kê | REL-PG-29, 32, 36 |
| [Depesz](https://www.depesz.com) | Tính năng mới, explain visualizer | REL-PG-32, 33 |
| [Crunchy Data Blog](https://www.crunchydata.com/blog) ◇ | Partitioning, JSONB, HA. Đội ngũ đã về Snowflake, blog có thể ít cập nhật ◇ | REL-PG-31, 36 |

## MySQL

| Nguồn | Dùng cho | Đọc khi học |
|---|---|---|
| [MySQL Reference Manual, Optimization](https://dev.mysql.com/doc/refman/en/optimization.html) ◇ | Optimizer, InnoDB, Performance Schema | REL-MY-05 → 10 |
| [Percona Database Performance Blog](https://www.percona.com/blog/) | Troubleshooting, InnoDB, cả PostgreSQL | REL-MY-05 → 11 |
| [The Oracle MySQL Blog](https://blogs.oracle.com/mysql/) | Thay đổi engine và optimizer theo phiên bản. Bài cũ của MySQL Server Team nằm ở kho lưu trữ ◇ | REL-MY-05 |
| [PlanetScale Blog](https://planetscale.com/blog) ◇ | Sharding, Vitess, schema migration | REL-MY-07, 11 |
| [Severalnines Blog](https://severalnines.com/blog/) ◇ | Replication, failover, backup | REL-MY-09, 11 |

## Dùng chung

| Nguồn | Dùng cho |
|---|---|
| [Use The Index, Luke](https://use-the-index-luke.com) | Index, SARGable query, pagination, join |
| [Modern SQL](https://modern-sql.com) | Window function, CTE, SQL hiện đại (F-09, F-10) |
| [SQL Performance Explained](https://sql-performance-explained.com) ◇ | Bản sách của nội dung Use The Index, Luke ◇ |
| [DBA Stack Exchange](https://dba.stackexchange.com) | Case thực tế |
| [AWS Database Blog](https://aws.amazon.com/blogs/database/) ◇ | RDS, Aurora, Performance Insights |
| [Tiger Data Blog](https://www.tigerdata.com/blog) ◇ | Time-series, analytic query (TS-02) |

## Công cụ phân tích

| Công cụ | Database | Mục đích |
|---|---|---|
| [explain.dalibo.com](https://explain.dalibo.com) / PEV2 | PostgreSQL | Trực quan hoá execution plan |
| Explain Depesz | PostgreSQL | Đọc query plan |
| pg_stat_statements | PostgreSQL | Thống kê theo câu truy vấn |
| pgBadger | PostgreSQL | Phân tích log |
| MySQL Workbench | MySQL | Visual explain |
| pt-query-digest | MySQL | Phân tích slow log |
| Percona PMM | Nhiều DB | Monitoring |
| EverSQL | Nhiều DB | Tối ưu truy vấn. Đã được Aiven mua lại (2023); kiểm tra hiện trạng trước khi dùng |

> [!warning] Dữ liệu nhạy cảm
> Không tải execution plan, câu SQL hay schema nội bộ lên công cụ công cộng. Chạy PEV2 local.

## Lộ trình theo cấp

| Cấp | Nội dung | Bài trong series |
|---|---|---|
| 1. SQL optimization | Query, join, subquery, pagination | F-02, F-09, F-10 |
| 2. Index engineering | B-tree, composite, covering, partial, selectivity | L1-08, REL-PG-36, REL-MY-06 |
| 3. Query optimizer | Cost, cardinality, statistics, join | L1-07, L1-13, REL-PG-32, 33 |
| 4. Internals | MVCC, buffer pool, WAL, vacuum | L1-01, L1-03, REL-PG-34, 35 |
| 5. Concurrency | Lock, deadlock, contention, pool | L1-12, REL-PG-37 |
| 6. Production | Replication, partitioning, scaling, quan sát | L1-09, L1-10, REL-PG-21, 22, 29, 40 |

## Khoảng trống so với đề cương

Đề cương chưa có ô riêng cho **tối ưu truy vấn thực hành** (SARGable, thứ tự cột index, keyset pagination, join), phần mà Use The Index, Luke làm mạnh. Hiện nằm rải ở bài cũ, L1-07, L1-08 và REL-PG-36. Hibernate/JPA đã có ở [[Database-Patterns/Hibernate-Performance-Deep-Dive]].
