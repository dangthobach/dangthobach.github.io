---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 33 min
tags: [database, database-mastery, l3, etl, elt, bulk-load, copy, idempotency, data-quality]
aliases: [ETL ELT, Bulk load, COPY, Nạp lô lớn, Idempotent load, Kiểm tra chất lượng dữ liệu]
---

# L3-20 — ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng

> **Bài này dành cho ai?** Job đêm của bạn chèn vài chục triệu dòng bằng vòng lặp `save()`, thỉnh thoảng chạy lại ra dữ liệu nhân đôi, và không ai biết hôm nay nạp thiếu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `COPY` nhanh hơn `INSERT` từng dòng hàng chục lần trở lên?
> 2. Nạp vào bảng đang có index và khoá ngoại tốn thêm gì?
> 3. Thiết kế thế nào để chạy lại job bao nhiêu lần cũng ra cùng kết quả?
> 4. Một dòng hỏng trong file 10 triệu dòng thì xử lý sao?
> 5. Nạp tăng dần theo `updated_at` bỏ sót dữ liệu bằng cách nào?
> 6. Làm sao biết lần nạp **đúng**, không chỉ là **không lỗi**?

> [!summary] TL;DR (7 dòng)
> 1. ETL biến đổi trước khi vào kho; ELT nạp thô rồi biến đổi bằng chính engine đích.
> 2. Tốc độ đến từ: ít round trip, ít lần parse, ít commit, ít WAL và ít bảo trì index trên mỗi dòng.
> 3. Bỏ index/ràng buộc khi nạp là đổi an toàn lấy tốc độ; chỉ làm khi hiểu khoảng hở.
> 4. Idempotent = lô có định danh + ghi sổ cùng giao dịch + ghi đích theo khoá.
> 5. Dữ liệu lỗi đi vào bảng reject có ngưỡng; không im lặng bỏ qua.
> 6. Watermark theo thời gian bỏ sót giao dịch commit muộn; cần cửa sổ chồng lấn hoặc CDC.
> 7. Kiểm chất lượng là cổng chặn trước khi công bố dữ liệu, gồm cả đối chiếu với nguồn.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> `COPY ... ON_ERROR ignore` và `LOG_VERBOSITY` có từ **PostgreSQL 17** [R17]; `REJECT_LIMIT` từ **18** [R18]. Lab chạy trên **16.16** nên **không** dùng các tuỳ chọn này. PostgreSQL 19 đã phát hành; kiểm release notes của bản bạn dùng.

---

## 0. Ẩn dụ: nhập hàng vào kho

Xách từng món từ cổng vào kệ, mỗi món ký một biên bản: rất chậm. Xe tải đổ cả pallet vào **khu tập kết**, kiểm đếm, loại hàng hỏng, rồi chuyển lên kệ một lượt và ký **một** biên bản ghi số chuyến. Nếu xe cùng số chuyến quay lại, thủ kho nhìn sổ và từ chối nhận lần hai.

---

## 1. ETL và ELT

| | ETL | ELT |
|---|---|---|
| Biến đổi ở | Engine riêng (Spark, ứng dụng) | Trong database/warehouse đích bằng SQL |
| Dữ liệu thô ở đích | Thường không | Có, tầng raw/staging |
| Sửa logic rồi chạy lại | Phải trích lại từ nguồn (nếu không giữ thô) | Biến đổi lại từ raw |
| Hợp khi | Phải che/loại dữ liệu trước khi vào đích; biến đổi ngoài khả năng SQL | Đích đủ mạnh (columnar, warehouse) |
| Cái giá | Thêm hệ phải vận hành | Tải lên đích; dữ liệu thô cần chính sách bảo mật và hạn giữ |

Phân tầng thường gặp: `raw` (nguyên trạng, chỉ ghi thêm) → `staging` (ép kiểu, khử trùng) → `mart` (mô hình cho truy vấn, xem [[Database-Mastery/01-Nen-Tang-Quan-He/F-08-Mo-Hinh-Hoa-Cho-Phan-Tich-Star-SCD-Data-Vault]]).

---

## 2. Cơ chế làm nên tốc độ nạp

Mỗi `INSERT` riêng lẻ trả các khoản: một round trip mạng, parse/plan, ghi WAL, cập nhật **mọi** index, kiểm ràng buộc, và nếu autocommit thì một lần `fsync` khi commit ([[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]).

Tài liệu PostgreSQL "Populating a Database" gợi ý theo đúng các khoản đó [POP]:

| Khoản | Cách giảm |
|---|---|
| Commit | Tắt autocommit, commit một lần |
| Parse/round trip | Dùng `COPY`; nếu không được thì prepared statement |
| Index | Bảng mới: nạp rồi mới tạo index |
| Khoá ngoại | Kiểm hàng loạt rẻ hơn từng dòng: có thể bỏ rồi tạo lại |
| `CREATE INDEX` / thêm FK | Tăng `maintenance_work_mem` (ít giúp bản thân `COPY`) |
| Checkpoint dồn | Tăng `max_wal_size` tạm thời |
| WAL | Với `wal_level = minimal`, lệnh trên bảng được tạo/truncate trong cùng giao dịch có thể không ghi WAL; nhưng khi đó không có archive hay streaming replication; đổi cần restart và làm các base backup trước đó không dùng được cho archive recovery hay standby, có thể mất dữ liệu |
| Plan sau nạp | Chạy `ANALYZE` |

`COPY` kém linh hoạt hơn `INSERT` nhưng overhead thấp hơn nhiều, và là một lệnh duy nhất [POP]. `FREEZE` cho phép nạp dòng đã đóng băng khi bảng được tạo hoặc truncate trong giao dịch hiện tại [CPY] (liên quan [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]]).

**MySQL/InnoDB** [MYB]: tắt autocommit; insert nhiều dòng; chèn theo thứ tự primary key vì dữ liệu clustered theo PK; `innodb_autoinc_lock_mode=2` cho bulk insert; có thể tạm tắt `unique_checks`, `foreign_key_checks` **khi chắc dữ liệu sạch**. Tắt redo log chỉ dành cho instance mới, tài liệu cảnh báo mất dữ liệu và hỏng instance nếu dừng đột ngột khi đang tắt [MYB].

**JDBC.** `addBatch` của pgjdbc mặc định không gộp thành insert nhiều dòng; bật `reWriteBatchedInserts=true` (mặc định `false`) để driver viết lại, tài liệu driver nêu cải thiện 2–3 lần [PGJ]. Với lô lớn, `CopyManager` (COPY) vẫn là đường nhanh hơn: xem lab 6.4. Trong JPA còn phải lo batch size, flush/clear và chiến lược sinh ID ([[Database-Patterns/Hibernate-Performance-Deep-Dive]]).

**SQL Server, Oracle** có đường nạp riêng (minimal logging, direct path), xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo]]. **ClickHouse** ưa lô lớn ([[Database-Mastery/09-OLAP/OLAP-05-Nap-Du-Lieu-Materialized-View-Va-JOIN]]).

![[Database-Mastery/assets/dbm-l3-20-02-toc-do-nap.svg]]

---

## 3. Idempotent load

Job **sẽ** bị chạy lại: retry của scheduler, người trực bấm lại, mất kết nối ngay sau `COMMIT` nên client không biết đã thành công hay chưa. Ba thành phần:

1. **Định danh lô ổn định**, suy từ dữ liệu (ngày nghiệp vụ, tên file + checksum), không phải timestamp lúc chạy.
2. **Sổ lô** được ghi **cùng giao dịch** với dữ liệu.
3. **Ghi đích theo khoá nghiệp vụ**: upsert/`MERGE`, hoặc thay nguyên phân vùng.

![[Database-Mastery/assets/dbm-l3-20-01-nap-idempotent.svg]]

Ba kiểu ghi đích:

| Kiểu | Cách làm | Hợp với | Lưu ý |
|---|---|---|---|
| Thay phân vùng | Nạp bảng mới, rồi detach cũ + attach mới | Snapshot theo ngày | Tự nhiên idempotent; DDL cần khoá |
| Upsert theo khoá | `ON CONFLICT DO UPDATE` / `MERGE` | Thay đổi theo thực thể | Lô phải khử trùng trước; cần cột version |
| Chỉ ghi thêm + khử trùng khi đọc | Append, view lấy bản mới nhất | Log, lịch sử | Đọc đắt hơn |

`ON CONFLICT DO UPDATE` là câu lệnh "tất định": không được tác động một hàng hai lần trong một lệnh, nếu lô có khoá trùng sẽ lỗi [INS]. `MERGE` và `ON CONFLICT` không thay thế nhau được; dưới ghi đồng thời `MERGE` theo quy tắc isolation thông thường ([[Database-Mastery/01-Nen-Tang-Quan-He/F-10-SQL-Nang-Cao-LATERAL-MERGE-Grouping-Sets-Upsert]]) [MRG].

**ClickHouse** khử trùng theo **khối**: mỗi block có `block_id` là hash của dữ liệu (hoặc `insert_deduplication_token`); khối trùng trong cửa sổ log khử trùng bị bỏ. Bảng `ReplicatedMergeTree` bật mặc định, bảng không replicated phụ thuộc `non_replicated_deduplication_window`; quá cửa sổ thì retry vẫn có thể nhân đôi [CHD]. Vì vậy retry phải gửi **đúng cùng lô, cùng cách chia khối**.

---

## 4. Kiểm tra chất lượng

| Lớp kiểm | Ví dụ | Khi trượt |
|---|---|---|
| Cấu trúc | Số cột, kiểu, encoding | Dừng cả lô |
| Dòng | Không null, miền giá trị, định dạng | Vào bảng reject, dừng nếu vượt ngưỡng |
| Tập | Khoá duy nhất, quan hệ cha-con | Dừng trước khi công bố |
| Khối lượng | Số dòng so với 7 ngày trước | Cảnh báo, giữ lô chờ duyệt |
| Đối chiếu nguồn | Số dòng và tổng tiền nguồn = đích | Dừng |

dbt diễn đạt kiểm tra thành truy vấn tìm dòng **vi phạm**: trả 0 dòng là đạt; có sẵn `unique`, `not_null`, `accepted_values`, `relationships` [DBTT]. Ý tưởng này dùng được với SQL thuần.

Mẫu **write–audit–publish**: nạp vào chỗ chưa ai đọc, chạy kiểm, chỉ khi đạt mới đổi con trỏ (view, partition, snapshot) sang dữ liệu mới.

---

## 5. Những vấn đề hóc búa

### 5.1 Dòng hỏng làm đổ cả lô

**Hiện tượng.** Dòng 9 999 999 có ngày sai, `COPY` huỷ toàn bộ.
**Nguyên nhân.** `COPY` mặc định dừng ở lỗi đầu (`ON_ERROR stop`) [CPY].
**Cách hệ thống xử lý và giới hạn.** Từ 17, `ON_ERROR ignore` bỏ dòng lỗi, nhưng chỉ cho lỗi **chuyển đổi giá trị sang kiểu cột**; vi phạm ràng buộc vẫn làm lệnh thất bại. Không đặt `REJECT_LIMIT` thì số dòng bị bỏ không giới hạn [CPY].
**Xử lý.** Nạp vào staging toàn cột `text`, tự kiểm và ép kiểu, ghi dòng lỗi vào reject kèm số dòng và lý do, đặt ngưỡng dừng.
**Hiểu lầm.** "Job xanh nghĩa là đủ dữ liệu": `ignore` không ngưỡng có thể bỏ 90% file mà vẫn thành công.

### 5.2 Watermark bỏ sót giao dịch commit muộn

**Hiện tượng.** Vài bản ghi không bao giờ sang kho.
**Nguyên nhân.** `updated_at = now()` trong PostgreSQL là thời điểm **bắt đầu giao dịch** [FDT]. Giao dịch A bắt đầu trước nhưng commit sau B; lần trích thấy B, đặt watermark bằng thời gian của B, rồi A mới hiện ra với thời gian nhỏ hơn watermark.
**Lab** bên dưới tái hiện được: lần trích thứ hai trả rỗng trong khi hàng 1 chưa từng được lấy.
**Xử lý.** Đọc chồng lấn (`updated_at > wm − Δ`, Δ lớn hơn giao dịch dài nhất) kết hợp upsert idempotent; hoặc CDC theo log, vốn theo thứ tự commit ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]]). dbt cảnh báo tương tự ở mức mô hình incremental: bộ lọc `is_incremental()` quyết định dòng nào được xử lý, và `unique_key` giúp bản ghi bị sửa không thành bản sao [DBTI].
**Giới hạn.** Watermark không thấy `DELETE`.

### 5.3 Nạp lô làm chậm OLTP

**Hiện tượng.** Trong giờ nạp, API chậm, replica trễ.
**Nguyên nhân.** WAL dồn dập, checkpoint sớm, cache bị đẩy, vacuum theo sau, khoá lâu.
**Xử lý.** Chia lô, điều tiết theo replica lag; chạy ngoài giờ đỉnh; nạp vào partition mới rồi attach; theo dõi checkpoint ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning]]). Đo bằng phương pháp ở [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning]].

### 5.4 Bỏ index và ràng buộc: khoảng hở

**Hiện tượng.** Nạp nhanh gấp đôi, sau đó `CREATE UNIQUE INDEX` thất bại vì trùng khoá; hoặc người dùng truy vấn trúng lúc không có index.
**Nguyên nhân.** Trong lúc thiếu ràng buộc, không ai kiểm; tài liệu nêu đúng đánh đổi mất kiểm lỗi này [POP].
**Xử lý.** Chỉ làm trên bảng chưa ai dùng (bảng mới, partition chưa attach), rồi tạo index, thêm ràng buộc, `ANALYZE`, sau đó mới công bố.

### 5.5 Song song hoá không tăng tốc

**Hiện tượng.** 16 worker chậm hơn 4.
**Nguyên nhân.** Tranh chấp ở trang cuối của index khoá tăng dần, ở WAL, ở khoá mở rộng file; I/O đã bão hoà. Hai worker upsert trùng khoá theo thứ tự khác nhau gây deadlock.
**Xử lý.** Chia theo dải khoá không giao nhau; sắp xếp khoá trong lô; tăng dần số worker và đo ([[Database-Mastery/03-Relational/SQL-Server/REL-MS-15-Tranh-Chap-Latch-Va-Spinlock]] cho một trường hợp điển hình).

### 5.6 "Exactly once" giữa hai hệ

**Hiện tượng.** Đọc từ Kafka/file rồi nạp; crash giữa commit database và ghi nhận offset.
**Nguyên nhân.** Hai kho trạng thái không chung giao dịch.
**Xử lý.** Lưu offset/tên file **trong chính database đích**, cùng giao dịch với dữ liệu; khi khởi động đọc vị trí từ đích. Kết quả là xử lý *ít nhất một lần* cộng ghi idempotent.

---

## 6. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, 2026-12-24, máy 2 vCPU, `fsync=on`, `synchronous_commit=on`, `wal_level=logical` (cấu hình còn lại từ lab khác), client cùng máy. Một lần chạy mỗi phép.

### 6.1 Bốn cách nạp

200 000 dòng 4 cột (riêng autocommit chỉ 20 000 dòng), bảng không index:

| Cách | Số dòng | Giây | WAL |
|---|---|---|---|
| `INSERT` từng dòng, autocommit | 20 000 | 2,12 | 2,6 MB |
| `INSERT` từng dòng, một giao dịch | 200 000 | 9,08 | 17 MB |
| `INSERT` 1000 dòng mỗi lệnh | 200 000 | 0,44 | 17 MB |
| `COPY` | 200 000 | 0,09 | 8,3 MB |
| `COPY` vào bảng có PK + 2 index | 200 000 | 0,47 | 50 MB |
| `COPY` rồi tạo PK + 2 index | 200 000 | 0,24 | 20 MB |

Trong một giao dịch, gộp câu lệnh cho tốc độ tăng khoảng 20 lần: chi phí round trip chi phối. Lab chạy qua Unix socket cùng máy.

Đo thêm (PostgreSQL 16 trên máy ảo, cấu hình mặc định ngoài `wal_level=logical`, 5 000 dòng trong một giao dịch qua `psql`, ba lần; độ trễ mạng giả lập bằng proxy TCP tự viết thêm 1 ms mỗi chiều):

| Đường nối | Từng dòng | 1000 dòng mỗi lệnh |
|---|---|---|
| Unix socket | 0,25–0,27 s | 0,037–0,046 s |
| Qua proxy có trễ | 13,5–14,1 s | 0,060–0,067 s |

### 6.2 Nạp idempotent

```sql
CREATE TABLE fact(id bigint PRIMARY KEY, cust int, amount int, updated_at timestamptz);
CREATE TABLE load_ledger(batch_id text PRIMARY KEY, rows_in int, rows_ok int);
CREATE TABLE reject(batch text, id text, cust text, amount text, updated_at text);
```

```sql
-- load.sql  (psql -v batch=... -f load.sql)
\set ON_ERROR_STOP on
BEGIN;
WITH i AS (INSERT INTO load_ledger(batch_id) VALUES (:'batch')
           ON CONFLICT DO NOTHING RETURNING 1)
SELECT count(*) > 0 AS ok FROM i \gset
\if :ok
  CREATE TEMP TABLE stg(id text, cust text, amount text, updated_at text) ON COMMIT DROP;
  \copy stg from 'b.tsv'
  CREATE TEMP TABLE clean ON COMMIT DROP AS
    SELECT DISTINCT ON (id::bigint) id::bigint id, cust::int cust,
           amount::int amount, updated_at::timestamptz updated_at
    FROM stg WHERE amount ~ '^\d+$'
    ORDER BY id::bigint, updated_at::timestamptz DESC;
  INSERT INTO reject SELECT :'batch', stg.* FROM stg WHERE amount !~ '^\d+$';
  INSERT INTO fact SELECT * FROM clean
    ON CONFLICT (id) DO UPDATE SET cust = excluded.cust, amount = excluded.amount,
                                   updated_at = excluded.updated_at
    WHERE fact.updated_at < excluded.updated_at;
  UPDATE load_ledger SET rows_in = (SELECT count(*) FROM stg),
         rows_ok = (SELECT count(*) FROM clean) WHERE batch_id = :'batch';
  \echo loaded
\else
  \echo skipped
\endif
COMMIT;
```

File có 4 dòng (một khoá trùng hai phiên bản, một `amount = abc`). Lần 1 in `loaded`, lần 2 in `skipped`. Đích có `(1,100)`, `(2,250)`; sổ ghi `4` vào, `2` đạt; `reject` có 1 dòng. Chênh 4 − 2 gồm 1 dòng lỗi và 1 dòng bị khử trùng: sổ nên ghi cả hai con số để phương trình cân được. Ví dụ chỉ kiểm cột `amount`; job thật phải kiểm mọi cột được ép kiểu.

Đưa hai dòng cùng khoá vào một `ON CONFLICT DO UPDATE` cho lỗi `cannot affect row a second time`.

### 6.3 Commit muộn

```bash
psql -c "create table src(id int primary key, updated_at timestamptz default now())"
psql -c "begin; insert into src(id) values (1); select pg_sleep(3); commit" &   # bắt đầu trước, commit sau
sleep 1; psql -c "insert into src(id) values (2)"
W=$(psql -At -c "select max(updated_at) from src")    # lần trích 1: chỉ thấy id 2
wait
psql -At -c "select id from src where updated_at > '$W'"   # rỗng: id 1 bị bỏ sót vĩnh viễn
```

### 6.4 JDBC: batch, rewrite và `CopyManager`

Java 21, pgjdbc 42.7.2 (gói Ubuntu), PostgreSQL 16 cục bộ qua TCP loopback, 200 000 dòng 4 cột, không index, `executeBatch` mỗi 1000 dòng, một lần commit. Lặp bốn vòng, lấy hai vòng cuối sau khi JVM ấm:

| Cách | Giây |
|---|---|
| `addBatch` mặc định | 0,82–0,83 |
| `addBatch` + `reWriteBatchedInserts=true` | 0,36 |
| `CopyManager.copyIn` | 0,12–0,14 |

Thời gian của COPY gồm cả việc dựng chuỗi dữ liệu trong bộ nhớ. Chỉ dùng tỷ lệ.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Truncate rồi nạp lại là idempotent nên an toàn"
> Kết quả cuối đúng, nhưng nếu tách giao dịch, người đọc thấy bảng rỗng; `TRUNCATE` cần khoá mạnh. Thay partition hoặc đổi view an toàn hơn.

> [!question]- "Có primary key là đủ chống trùng"
> Chống trùng hàng, không chống cộng dồn hai lần vào bảng tổng hợp. `amount = amount + x` không idempotent nếu thiếu sổ lô.

> [!question]- "Batch JPA là bulk load"
> Vẫn là `INSERT` qua ORM với chi phí persistence context; kiểm SQL thực sự gửi đi.

> [!question]- "Sau khi nạp database tự biết thống kê"
> Autovacuum analyze có độ trễ; chạy `ANALYZE` ngay [POP].

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Client mất kết nối đúng lúc `COMMIT`. Chạy lại có nhân đôi không?
> Với sổ lô trong cùng giao dịch thì không: hoặc cả hai đã commit (lần sau `skipped`), hoặc cả hai chưa.

> [!question]- Câu 2. Vì sao `batch_id = now()` phá idempotency?
> Mỗi lần chạy lại ra định danh mới.

> [!question]- Câu 3. Bảng 2 tỷ dòng đang phục vụ, cần nạp thêm 100 triệu. Có nên drop index?
> Không nên: truy vấn mất index và tạo lại trên 2,1 tỷ dòng rất đắt. Nạp vào partition mới có index tạo sau, rồi attach.

> [!question]- Câu 4. Cửa sổ chồng lấn Δ chọn thế nào?
> Lớn hơn thời gian giao dịch ghi dài nhất cộng độ trễ replica nếu trích từ replica; và theo dõi giao dịch dài để cảnh báo khi vượt Δ.

---

## 9. Checklist

- [ ] Lô có định danh suy từ dữ liệu; sổ lô cùng giao dịch.
- [ ] Đường nạp dùng `COPY`/bulk API; đã đo.
- [ ] Staging tách khỏi đích; dòng lỗi có lý do và ngưỡng.
- [ ] Khử trùng trong lô trước khi upsert; upsert chỉ nhận bản mới hơn.
- [ ] Cách trích xử lý được commit muộn và xoá.
- [ ] Kiểm chất lượng và đối chiếu nguồn trước khi công bố.
- [ ] `ANALYZE` sau nạp; theo dõi replica lag, WAL, thời gian job.
- [ ] Đã thử chạy lại và thử kill job giữa chừng.

---

## Chuỗi tri thức liên quan

- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu]]
- [[Deep-Research-Articles/03-Export-5-trieu-rows-khong-qua-tai-database]]
- [[Microservices-Patterns/Debezium-CDC-Deep-Dive]]

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Gợi ý nạp dữ liệu PostgreSQL | POP |
| `ON_ERROR`, `REJECT_LIMIT`, `FREEZE` | CPY |
| Phiên bản 17, 18 | R17, R18 |
| Tính tất định của `ON CONFLICT` | INS |
| `MERGE` đồng thời | MRG |
| InnoDB bulk load | MYB |
| `reWriteBatchedInserts` | PGJ |
| ClickHouse insert deduplication | CHD |
| dbt incremental, data tests | DBTI, DBTT |
| `now()` là thời điểm bắt đầu giao dịch | FDT |
| Số đo lab | Tôi chạy trên PG 16 |

## Danh mục nguồn

- **POP** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/perform.sgml
- **CPY** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/copy.sgml
- **FDT** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/func.sgml
- **INS** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/insert.sgml
- **MRG** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/merge.sgml
- **R17** — https://raw.githubusercontent.com/postgres/postgres/REL_17_STABLE/doc/src/sgml/release-17.sgml
- **R18** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/release-18.sgml
- **MYB** — https://dev.mysql.com/doc/refman/8.4/en/optimizing-innodb-bulk-data-loading.html
- **PGJ** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/master/docs/content/documentation/use.md
- **CHD** — https://raw.githubusercontent.com/ClickHouse/clickhouse-docs/main/docs/guides/developer/deduplicating-inserts-on-retries.md
- **DBTI** — https://raw.githubusercontent.com/dbt-labs/docs.getdbt.com/current/website/docs/docs/build/incremental-models.md
- **DBTT** — https://raw.githubusercontent.com/dbt-labs/docs.getdbt.com/current/website/docs/docs/build/data-tests.md

> [!note] Lưu ý trung thực
> (1) Số đo JDBC và độ trễ mạng giả lập là một máy ảo, dữ liệu nhỏ; proxy giả lập không thay được mạng thật. (2) Write–audit–publish, phân tầng raw/staging/mart, mục 5.5–5.6 là mẫu kỹ thuật chung do tác giả trình bày, không trích nguồn. (3) Số đo nạp là một lần chạy với dữ liệu nhỏ; chỉ dùng tỷ lệ. (4) Không chạy lab MySQL, ClickHouse, dbt.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-05-Warehouse-Dam-May-Snowflake-BigQuery-Redshift|LAKE-05 Warehouse đám mây: Snowflake, BigQuery, Redshift ở mức kiến trúc]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
