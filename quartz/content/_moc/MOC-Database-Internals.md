---
tags: [moc, database, internals, performance, rust]
aliases: [DB Internals MOC]
created: 2026-05-01
type: moc
domain: knowledge-management
status: active
updated: 2026-05-01
---

# 🗄️ Database Internals — MOC

> **Mục tiêu:** Hiểu cách dữ liệu được lưu trữ, đánh chỉ mục và truy xuất ở mức độ byte. Từ Bitcask đến LSM-Tree và B-Tree.

---

## 🗺️ Lộ trình học tập (ViperKV Project)

### 🟢 Level 1: Log-Structured Storage (Bitcask)
- [[Performance-System-Programming/01-Database-Internals/01-Bitcask-Architecture|01. Kiến trúc Bitcask]] — Hash Table + Append-only Log.
- [[Performance-System-Programming/01-Database-Internals/02-Append-Only-Log-Rust|02. Triển khai Append-only Log với Rust]] — `std::fs` và Binary Encoding.
- 03. Cơ chế Merge & Compaction *(planned)* — Dọn dẹp đĩa hiệu quả.

### 🟡 Level 2: Sorted Storage (LSM-Tree)
- [[Performance-System-Programming/01-Database-Internals/04-SSTable-Format|04. Định dạng SSTable]] — Sorted String Table.
- [[Performance-System-Programming/01-Database-Internals/05-Memtable-SkipList|05. Memtable & SkipList]] — Cấu trúc dữ liệu trong bộ nhớ.
- 06. Bloom Filters *(planned)* — Tối ưu hóa I/O cho "Key not found".

### 🔴 Level 3: Advanced Topics
- 07. B-Tree vs LSM-Tree *(planned)* — Khi nào dùng cái nào?
- 08. Write-Ahead Log & Crash Recovery *(planned)*.

---

## 🛠️ ViperKV Project Log
- Mật ký dự án ViperKV *(planned)*

---

## 🔗 Liên kết liên quan
- [[_moc/MOC-Rust|MOC Rust]]
- [[_moc/MOC-Database|MOC Database (Usage)]]
- [[concepts/postgresql-performance-deep-dive|PostgreSQL Internals]]


## Bổ sung (P1.5 · 2026-10-25) — Data format parsing & ETL performance

> `Performance-System-Programming/03-Data-Format-Parsing` trước đây chưa có hub.

- [[Performance-System-Programming/03-Data-Format-Parsing/01-Calamine-Cross-Language-Benchmark|Calamine Cross-Language Benchmark]]
- [[Performance-System-Programming/03-Data-Format-Parsing/02-Read-Write-Separation-Type-Conversion|Read/Write Separation & Type Conversion]]


## Bổ sung (2026-11-02) — ID strategy ở mức B+Tree

- [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai|Chọn kiểu ID cho hệ thống hiện đại (Database)]] — PK ngẫu nhiên vs PK theo thời gian trên clustered index (InnoDB): page split, fill factor, buffer pool, PK nhân vào secondary index.
- [[Database-Patterns/B-Tree-Clustered-Index-Random-Write-Cost|B-tree, clustered index và cái giá của ghi random (Database)]] — mạch nhân quả từ page → buffer pool → page split → change buffer → phân mảnh, kèm cách đo trên InnoDB/PostgreSQL.
- [[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum|Heap, CTID và VACUUM (Database)]] — phía PostgreSQL của câu chuyện lưu trữ: heap + index trỏ CTID, tuple versioning, vacuum, bloat, visibility map; đối trọng với InnoDB clustered index.


## Bổ sung (2026-12-23) — Series Database Mastery

- [[Database-Mastery/00-Hub-Database-Mastery|Database Mastery — Hub]] — các bài Bitcask / LSM / SSTable / Memtable ở trên được xếp vào ô L1-02 và L1-03 (nền tảng lưu trữ) của lộ trình mới.
- [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database|L0-01 — Bản đồ các họ database]] — đặt row store, LSM-tree, column store và inverted index cạnh nhau trên cùng một ví dụ.
- [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 — Redis internals]] — listpack, quicklist, skiplist, hash table trong một engine thật.
