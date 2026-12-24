---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, schema-migration, zero-downtime, expand-contract, backfill, ddl-lock, postgresql, mysql, learning]
aliases: [Zero downtime migration, expand contract, parallel change, backfill, đổi schema không dừng]
---

# L3-10 — Thay đổi schema không dừng: expand/contract, backfill, khoá DDL

> **Bài này dành cho ai?** Bạn deploy kiểu rolling, nghĩa là trong vài phút hai phiên bản ứng dụng cùng chạy trên một database. Bài này nói về **giao thức nhiều bước** giữa ứng dụng và database. Cơ chế DDL của từng engine đã có bài riêng: [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung|REL-PG-30]], [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-22-Oracle-Patch-Nang-Cap-Va-Doi-Schema-Online|REL-ORA-22]].
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao đổi tên một cột không thể làm trong một lần deploy rolling?
> 2. Ở mỗi bước của expand/contract, ai ghi gì, ai đọc gì, và lùi về bằng cách nào?
> 3. Một `ALTER TABLE` chạy trong mili giây vì sao vẫn làm cả bảng đứng?
> 4. Backfill một câu `UPDATE` gây hại gì so với chia batch?
> 5. Backfill và ghi đồng thời tranh nhau ra sao?
> 6. Bước nào không lùi được, và cần bằng chứng gì trước khi làm?

> [!summary] TL;DR (7 dòng)
> 1. Schema và code không đổi cùng một thời điểm; mọi thay đổi phải **tương thích với phiên bản code liền trước**.
> 2. **Expand → migrate → contract**: thêm cái mới, chuyển dần, rồi mới bỏ cái cũ. [EC]
> 3. Khoá mạnh tuy ngắn vẫn nguy hiểm vì **xếp hàng**: DDL chờ giao dịch cũ, truy vấn mới chờ sau DDL.
> 4. Luôn đặt timeout chờ khoá cho DDL và thử lại.
> 5. Backfill theo batch nhỏ, theo khoá, idempotent, dừng và chạy tiếp được, tự giảm tốc.
> 6. Bật ghi hai chỗ **trước** khi backfill; backfill không được ghi đè giá trị mới hơn.
> 7. `DROP` là bước duy nhất không lùi được; làm sau cùng, sau đối soát và sau khi chứng minh không còn ai dùng.

---

## 0. Ẩn dụ: thay cầu khi xe vẫn chạy

Không ai phá cầu cũ rồi mới xây cầu mới. Người ta xây cầu mới bên cạnh (expand), chuyển xe từng làn (migrate), đo tải, rồi mới dỡ cầu cũ (contract). Đắt hơn, lâu hơn, nhưng lúc nào xe cũng qua được, và thấy sai thì quay lại làn cũ.

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - PostgreSQL 19 phát hành 2026-11-19, có `REPACK (CONCURRENTLY)` để thu hồi dung lượng mà không chặn đọc ghi [P19]. Chi tiết DDL trích từ nhánh tài liệu 18; lab chạy trên **16.16**.
> - MySQL: trích manual 8.4 (LTS). Lab MySQL chạy trên **8.0.46** (gói Ubuntu), chỉ cho các điểm có ghi rõ.

---

## 2. Vấn đề gốc: hai phiên bản code, một schema

Trong rolling deploy, N−1 và N cùng phục vụ. Nếu rollback, N−1 phải chạy được trên schema **đã đổi**. Từ đó suy ra bảng tương thích:

| Thay đổi | Code cũ chạy được trên schema mới? | Cách làm |
|---|---|---|
| Thêm cột nullable hoặc có default | Thường có; **không** nếu đường đó dùng `SELECT *` qua prepared statement phía server (xem dưới bảng) | Một bước, sau khi bỏ `SELECT *` |
| Thêm index | Có | Một bước, tạo online |
| Thêm `NOT NULL`, `CHECK`, FK | Không chắc: code cũ có thể ghi vi phạm | Sửa code ghi đúng trước, rồi mới thêm ràng buộc |
| Đổi tên, đổi kiểu, tách, gộp cột | Không | Expand/contract |
| Xoá cột hoặc bảng | Không, nếu còn ai đọc | Gỡ khỏi code trước, xoá ở lần sau |

**Bẫy `SELECT *`.** Lab (pgJDBC 42.7.2, PostgreSQL 16.16): chạy `select * from s where id=?` tám lần, rồi session khác `ADD COLUMN`. Ở autocommit, lần chạy kế tiếp vẫn thành công; trong giao dịch (autocommit tắt, mặc định `autosave=never`) lần kế tiếp lỗi `0A000 cached plan must not change result type`. Xem thêm [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline|L3-01]] mục 8.3.

Với JPA cần nhớ: entity khai cột nào thì câu `SELECT` sinh ra liệt kê cột đó ◇, nên xoá cột trước khi mọi instance bỏ mapping sẽ làm instance cũ lỗi ngay.

---

## 3. Expand, migrate, contract

Mẫu này được mô tả dưới tên *parallel change*: **expand** thêm phiên bản mới bên cạnh cũ, **migrate** chuyển dần mọi bên dùng, **contract** bỏ cái cũ. Bài gốc cảnh báo rằng bỏ dở ở giữa, không làm contract, có thể để hệ thống **tệ hơn** lúc đầu. [EC]

Ví dụ xuyên suốt: đổi `price numeric` sang `price_cents bigint`.

![[Database-Mastery/assets/dbm-l3-10-01-expand-contract.svg]]

### 3.1 Giữ hai cột đồng bộ: trigger hay dual write

| | Trigger trong database | Ứng dụng ghi cả hai cột |
|---|---|---|
| Phủ mọi đường ghi (batch job, sửa tay, service khác) | Có | Không |
| Code phiên bản cũ | Vẫn được đồng bộ | **Bỏ sót** |
| Chi phí | Thêm việc trên mỗi lần ghi | Không đáng kể |
| Kiểm thử và quan sát | Khó thấy hơn | Nằm trong code |

Dual write thuần ở ứng dụng chỉ đúng **sau khi** mọi instance đã ghi cả hai, nên backfill phải bắt đầu sau thời điểm đó. Lab cho thấy lỗ hổng: một câu `UPDATE p SET price=30` kiểu code cũ để `price_cents` lại ở 2000.

Trigger hai chiều cần xét cột nào vừa đổi, không chỉ xét NULL:

```sql
CREATE FUNCTION sync_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.price_cents IS NULL THEN NEW.price_cents := round(NEW.price*100);
    ELSIF NEW.price IS NULL THEN NEW.price := NEW.price_cents/100.0; END IF;
  ELSIF NEW.price IS DISTINCT FROM OLD.price THEN            -- code cũ ghi
    NEW.price_cents := round(NEW.price*100);
  ELSIF NEW.price_cents IS DISTINCT FROM OLD.price_cents     -- code mới ghi
        AND NEW.price_cents IS DISTINCT FROM round(OLD.price*100) THEN -- bỏ qua backfill
    NEW.price := NEW.price_cents/100.0;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER t_sync_price BEFORE INSERT OR UPDATE ON p
  FOR EACH ROW EXECUTE FUNCTION sync_price();
```

Lab (16.16): trigger đồng bộ đúng cho ghi kiểu cũ, ghi kiểu mới, hai kiểu `INSERT` và backfill. Điều kiện `round(OLD.price*100)` là cần thiết: thiếu nó, backfill làm trigger ghi ngược cột cũ, ví dụ `price` 10.005 bị đổi thành 10.01.

### 3.2 Đối soát trước khi chuyển đọc

```sql
SELECT count(*) FROM p WHERE price_cents IS DISTINCT FROM round(price*100);
```

Dùng `IS DISTINCT FROM` để hàng NULL không lọt lưới. Trên bảng lớn, chạy theo từng dải khoá trên replica. Chuyển đọc bằng feature flag để lùi không cần deploy.

---

## 4. Thêm index và ràng buộc mà không chặn

Trong PostgreSQL:

- `ADD COLUMN` với default **không volatile** chỉ ghi giá trị vào metadata, không rewrite bảng. [P1]
- `ADD ... NOT VALID` bỏ qua lần quét ban đầu nhưng vẫn áp cho ghi mới; `VALIDATE CONSTRAINT` sau đó chỉ cần `SHARE UPDATE EXCLUSIVE`. [P1]
- `SET NOT NULL` bình thường quét cả bảng; nếu đã có `CHECK` hợp lệ chứng minh không có NULL thì bỏ qua lần quét. [P1] Từ bản 18, ràng buộc not-null cũng thêm được dạng `NOT VALID`. [P1]
- `CREATE INDEX CONCURRENTLY` cho phép ghi trong lúc tạo nhưng tốn nhiều việc hơn, phải chờ các giao dịch liên quan kết thúc; thất bại thì để lại index **INVALID**: không dùng cho truy vấn nhưng vẫn tốn chi phí khi ghi (nếu đã tới giai đoạn nhận ghi), cần drop rồi làm lại. [P2]

Số đo lab trên 500.000 hàng:

| Lệnh | Thời gian |
|---|---|
| `SET NOT NULL` trực tiếp | 324 ms, giữ khoá mạnh suốt lần quét |
| `ADD CHECK ... NOT VALID` | 0,9 ms |
| `VALIDATE CONSTRAINT` | 55,5 ms, khoá nhẹ |
| `SET NOT NULL` sau khi có CHECK | 0,7 ms |

Hai lần đo trên hai bảng và trạng thái cache khác nhau, nên đừng so 324 ms với 55,5 ms; điều đáng chú ý là phần quét đã chuyển sang lệnh khoá nhẹ, còn lệnh khoá mạnh còn dưới 1 ms.

Trong MySQL 8.4, `ALGORITHM=INSTANT` chỉ sửa metadata (có thể giữ metadata lock độc quyền rất ngắn), `LOCK=NONE` cho phép đọc ghi đồng thời. [M1] Nên **viết rõ** `ALGORITHM` và `LOCK`: nếu thao tác không làm được theo cách đã yêu cầu, lệnh báo lỗi thay vì âm thầm chọn cách nặng hơn. [M1] Lưu ý `ALGORITHM=INSTANT` không đi cùng `LOCK=NONE`. Lab (MySQL 8.0.46, không phải 8.4): `MODIFY a bigint, ALGORITHM=INSTANT` báo lỗi 1846; `ADD COLUMN ..., ALGORITHM=INSTANT, LOCK=NONE` báo lỗi 1221.

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — Hàng đợi khoá

![[Database-Mastery/assets/dbm-l3-10-02-hang-doi-khoa.svg]]

**Hiện tượng.** `ADD COLUMN` thử ở staging mất 5 ms; ở production toàn bộ truy vấn vào bảng treo 40 giây.

**Nguyên nhân.** DDL xin khoá xung đột với mọi khoá đang có, nên chờ giao dịch dài nhất. Truy vấn đến sau xung đột với yêu cầu đang chờ nên xếp sau. Khoá đã lấy được giữ tới cuối giao dịch. [P3] MySQL mô tả đúng hiện tượng này với metadata lock: yêu cầu độc quyền đang chờ của DDL chặn các giao dịch đến sau. [M1]

**Xử lý.**

```sql
SET lock_timeout = '200ms';          -- PostgreSQL [P4]
SET lock_wait_timeout = 2;           -- MySQL, tính bằng giây (lab 8.0.46: ALTER bỏ cuộc sau 2,0 s; mặc định 31536000)
```

Bọc trong vòng lặp thử lại với backoff. Mỗi file migration chỉ **một** thay đổi cần khoá mạnh: gộp nhiều lệnh trong một giao dịch thì khoá đầu tiên bị giữ suốt các lệnh sau, kể cả một backfill.

**Giới hạn.** Trên bảng luôn có giao dịch dài (report, export), timeout ngắn khiến DDL không bao giờ lấy được khoá. Khi đó phải xử lý nguồn: `statement_timeout`, chuyển report sang replica, chọn cửa sổ vắng. Lưu ý replica: DDL phát sang standby có thể xung đột với truy vấn đang chạy ở đó ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21]]).

**Phát hiện.** PostgreSQL: `pg_stat_activity` kết hợp `pg_blocking_pids`. MySQL: trạng thái `Waiting for table metadata lock` và bảng `performance_schema.metadata_locks`. [M1]

### Vấn đề 2 — Backfill một phát

**Hiện tượng.** `UPDATE big SET new = f(old)` chạy lâu, bảng phình, replica trễ, request khác bị khoá hàng.

**Nguyên nhân.** Trong PostgreSQL mỗi `UPDATE` tạo phiên bản hàng mới; một giao dịch khổng lồ giữ row lock tới cuối và không cho VACUUM dọn gì trong suốt thời gian đó ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38]]). MySQL: undo phình, và cả giao dịch nằm trong binlog như một khối duy nhất để replica áp lại (lab 8.0.46: một `UPDATE` 16 384 hàng cho đúng một `BEGIN` và một `Xid`; không dựng replica).

**Lab**, 500.000 hàng, bảng 71 MB, tắt autovacuum để quan sát:

| Cách | Thời gian | WAL | Kích thước bảng sau |
|---|---|---|---|
| Một câu `UPDATE` | 5,59 s | 244 MB | **146 MB** |
| Batch 5.000, `VACUUM` mỗi 10 batch | 4,73 s | 247 MB | **82 MB** |

Ba điều đọc được: (1) chia batch **không giảm WAL**; (2) nó giảm bloat vì chỗ của phiên bản cũ được tái sử dụng giữa các đợt; (3) batch dài nhất 99 ms, nên row lock chỉ bị giữ cỡ đó thay vì 5,59 s. Thời gian hai cách không nên dùng để kết luận cái nào nhanh hơn (một lần đo, cache khác nhau).

**Khung job backfill.**

```sql
WITH b AS (SELECT id FROM p WHERE id > :last ORDER BY id LIMIT 5000),
     u AS (UPDATE p SET price_cents = round(price*100)
           WHERE id IN (SELECT id FROM b) AND price_cents IS NULL)
SELECT max(id) FROM b;      -- NULL nghĩa là xong; lưu giá trị này làm checkpoint
```

- Đi theo khoá (`id > :last`), không `OFFSET` ([[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination|QO-04]]).
- Mỗi batch một giao dịch; checkpoint lưu bền để chạy tiếp sau khi chết.
- Giảm tốc theo **tín hiệu**: replication lag, độ trễ p99 của ứng dụng, số session chờ khoá. Công cụ như gh-ost chủ động theo dõi lag của replica để tạm dừng ghi vào bảng ghost. [G1] Job tự viết nên có cùng cơ chế.
- Có công tắc dừng khẩn cấp.

### Vấn đề 3 — Backfill ghi đè giá trị mới hơn

**Hiện tượng.** Đối soát lệch vài hàng, đúng vào các hàng được cập nhật trong lúc backfill.

**Nguyên nhân.** Job đọc giá trị vào ứng dụng, tính, rồi ghi lại. Giữa đọc và ghi, request khác đã cập nhật. Lab mô phỏng đúng thứ tự: kết quả `price = 20` nhưng `price_cents = 1000`.

**Xử lý.** Ưu tiên tính **ngay trong câu UPDATE** và có điều kiện `price_cents IS NULL`; lab cho 0 hàng bị đụng, giá trị mới được giữ. Nếu phép biến đổi buộc phải chạy ở ứng dụng (mã hoá, gọi thư viện), khoá hàng bằng `SELECT ... FOR UPDATE` trong cùng giao dịch, hoặc ghi có điều kiện theo cột version và thử lại. Điều kiện `IS NULL` không đủ khi NULL là giá trị hợp lệ: cần cột đánh dấu hoặc checkpoint kèm đối soát.

**Thứ tự bắt buộc:** đồng bộ ghi mới (trigger hoặc dual write đã phủ hết) → backfill → đối soát → chuyển đọc.

### Vấn đề 4 — Bước contract

**Hiện tượng.** Xoá cột "không ai dùng", một job hằng tháng chết ba tuần sau.

**Nguyên nhân.** Schema là API có nhiều bên gọi: service khác, view, procedure, ETL, CDC, báo cáo ad-hoc. Code search trong một repo không thấy hết.

**Xử lý theo thứ tự.**
1. Gỡ mapping và truy vấn khỏi mọi ứng dụng; deploy.
2. Quan sát đủ lâu để phủ chu kỳ dài nhất (cuối tháng, cuối quý): `pg_stat_statements` hoặc digest của MySQL tìm text còn nhắc cột ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29]], [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10]]).
3. Thu quyền trước, hoặc đổi tên tạm, để lỗi lộ ra khi **còn lùi được** (đổi tên cũng cần khoá mạnh).
4. Backup đã kiểm thử khôi phục, rồi mới `DROP`.

Kiểm tra view phụ thuộc và publication của CDC trước ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26]]).

### Vấn đề 5 — Migration chạy lúc ứng dụng khởi động

**Hiện tượng.** Pod mới chạy migration, vượt thời gian của liveness probe, bị kill giữa chừng, khởi động lại, lặp vô tận; hoặc 10 pod cùng chờ lock của công cụ migration.

**Nguyên nhân.** Vòng đời của DDL dài bị buộc vào vòng đời của một tiến trình phục vụ request.

**Xử lý.** Tách migration thành bước riêng trong pipeline (job chạy một lần), chỉ deploy code sau khi xong. Backfill **không** nằm trong công cụ migration mà là job riêng quan sát được. Với DDL không chạy được trong giao dịch như `CREATE INDEX CONCURRENTLY`, phải cấu hình công cụ chạy script đó ngoài transaction ([[Database-Patterns/DBMigration/DBMigration-MOC]]).

### Vấn đề 6 — Đổi kiểu và đổi khoá chính

Đổi kiểu cột trong PostgreSQL có thể phải rewrite bảng; một số cặp kiểu tương thích thì không, nhưng index vẫn có thể phải xây lại. [P1] Với trường hợp nặng (ví dụ `int` sang `bigint` cho khoá sắp cạn), dùng expand/contract trên **cả khoá ngoại**: thêm cột mới ở bảng cha và mọi bảng con, đồng bộ, backfill, tạo unique index concurrently, rồi hoán đổi ràng buộc trong một cửa sổ khoá ngắn. MySQL thường dùng công cụ bảng ghost; gh-ost hoán đổi bảng bằng một thủ tục cut-over nguyên tử hai bước, thất bại thì bảng gốc vẫn nguyên. [G2] Theo dõi mức tiêu thụ sequence để bắt đầu từ nhiều tháng trước khi cạn.

---

## 6. Lab tự chạy

> [!info] Đã chạy ngày 2026-12-24
> PostgreSQL 16.16, psycopg 3.3.11, máy ảo thử nghiệm, mỗi phép đo một lần.

**Lab hàng đợi khoá** (ba cửa sổ `psql`):

```sql
-- cửa sổ 1
BEGIN; SELECT count(*) FROM ord WHERE id = 1;
-- cửa sổ 2
ALTER TABLE ord ADD COLUMN note text;          -- treo
-- cửa sổ 3
SELECT count(*) FROM ord WHERE id = 2;         -- cũng treo
SELECT pid, pg_blocking_pids(pid), query FROM pg_stat_activity
 WHERE cardinality(pg_blocking_pids(pid)) > 0; -- chạy ở cửa sổ thứ tư
```

Quan sát: DDL bị cửa sổ 1 chặn, `SELECT` bị DDL chặn. Lặp lại với `SET lock_timeout='200ms'`: nhận `55P03` sau 0,202 s.

**Lab index concurrently thất bại:** tạo unique index concurrently trên cột có trùng. Nhận `23505`; `pg_index` cho thấy index tồn tại với `indisvalid = false`. Trong lab lỗi xảy ra sớm (`indisready = false`, 0 byte), nên index này chưa gây chi phí ghi; lỗi ở giai đoạn sau sẽ khác. [P2]

**Lab backfill:** dùng khung SQL ở vấn đề 2; đo `pg_table_size` và `pg_wal_lsn_diff` trước sau.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Công cụ online DDL nghĩa là không chặn gì"
> Vẫn cần khoá độc quyền ngắn ở đầu hoặc cuối, và vẫn xếp hàng sau giao dịch dài. [M1]

> [!question]- "Chia batch thì giảm WAL"
> Lab: 247 MB so với 244 MB. Chia batch giảm thời gian giữ khoá và bloat.

> [!question]- "Đã backfill xong là dữ liệu đúng"
> Chỉ đúng nếu ghi mới đã được đồng bộ từ trước và đối soát bằng 0.

> [!question]- "Rollback migration bằng script down là an toàn"
> Down của `DROP COLUMN` tạo lại cột rỗng, dữ liệu không quay về. Ưu tiên tiến tới (roll forward) và giữ cái cũ lâu hơn.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Đổi tên cột bằng `RENAME COLUMN` nhanh gần như tức thì. Vì sao vẫn không dùng khi rolling deploy?
> Instance cũ còn gọi tên cũ. Vấn đề là tương thích, không phải tốc độ.

> [!question]- Câu 2. Vì sao phải đợi **mọi** instance ghi hai cột rồi mới backfill (khi không dùng trigger)?
> Instance cũ sửa cột cũ của hàng đã backfill sẽ làm cột mới lệch, và job không quay lại hàng đó.

> [!question]- Câu 3. DDL có `lock_timeout` vẫn gây một đỉnh độ trễ. Vì sao?
> Trong thời gian chờ (tới đúng giá trị timeout), truy vấn mới vẫn xếp sau nó.

> [!question]- Câu 4. Sau bước chuyển đọc sang cột mới, vì sao còn tiếp tục ghi cột cũ?
> Để bật lại cờ đọc cũ mà dữ liệu vẫn đủ.

> [!question]- Câu 5. Index INVALID còn lại có vô hại không?
> Không chắc: nó không phục vụ truy vấn nhưng có thể vẫn được cập nhật khi ghi và vẫn ép uniqueness. [P2] Drop rồi tạo lại.

---

## 9. Checklist

- [ ] Thay đổi tương thích với code phiên bản liền trước; đã test điều đó ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08]]).
- [ ] DDL có timeout chờ khoá và retry.
- [ ] Không có giao dịch dài đang chạy lúc bắt đầu.
- [ ] Backfill: theo khoá, có checkpoint, idempotent, throttle theo lag, có nút dừng.
- [ ] Đồng bộ ghi phủ mọi đường ghi trước khi backfill.
- [ ] Đối soát bằng 0 trước khi chuyển đọc.
- [ ] Mỗi bước có cách lùi được viết ra; bước contract có ngày hẹn và người chịu trách nhiệm.
- [ ] Trước `DROP`: đã chứng minh không còn ai dùng và đã kiểm thử backup.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database]]
- [[Database-Patterns/Liquibase/Liquibase-MOC]] · [[Database-Patterns/DBMigration/DBMigration-MOC]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Parallel change; rủi ro bỏ dở contract | EC |
| Fast default; `NOT VALID`; `VALIDATE`; `SET NOT NULL` bỏ quét; not-null `NOT VALID`; rewrite khi đổi kiểu | P1 |
| Index concurrently và INVALID | P2 |
| Khoá giữ tới cuối giao dịch, bảng xung đột | P3 |
| `lock_timeout` | P4 |
| Metadata lock ba pha, DDL chờ chặn giao dịch sau, INSTANT, `LOCK=NONE`, cách quan sát | M1 |
| gh-ost theo dõi replica lag | G1 |
| gh-ost cut-over nguyên tử | G2 |
| PostgreSQL 19 `REPACK (CONCURRENTLY)` | P19 |
| Số đo | Lab của tôi trên PostgreSQL 16.16 |

### Danh mục nguồn

- **EC** — https://martinfowler.com/bliki/ParallelChange.html
- **P1** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/alter_table.sgml
- **P2** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_index.sgml
- **P3** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/mvcc.sgml
- **P4** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html
- **G1** — https://raw.githubusercontent.com/github/gh-ost/master/doc/throttle.md
- **G2** — https://raw.githubusercontent.com/github/gh-ost/master/doc/cut-over.md
- **P19** — https://postgresql.org/about/news/postgresql-19-released-3449

> [!warning] Lưu ý trung thực
> Điểm còn đánh dấu ◇ chưa kiểm được: SQL do JPA sinh (không tải được Hibernate để chạy). Lab MySQL dùng 8.0.46, không phải 8.4, và không dựng replica. Số đo là một lần chạy trên máy ảo, chỉ để thấy xu hướng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08 Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine|REL-X-09 Chuyển đổi giữa các engine: schema, mã trong database, dữ liệu, cutover]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
