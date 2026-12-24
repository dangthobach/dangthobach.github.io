---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, upgrade, pg_upgrade, schema-migration, lock_timeout, zero-downtime, learning]
aliases: [pg_upgrade, PostgreSQL major upgrade, zero downtime migration, CREATE INDEX CONCURRENTLY, lock_timeout, expand contract PostgreSQL]
---

# REL-PG-30 — PostgreSQL: nâng cấp phiên bản và đổi schema không dừng

> **Bài này dành cho ai?** Bạn phải thêm cột, đổi kiểu, thêm ràng buộc hay lên phiên bản major trên database đang phục vụ, và muốn biết trước lệnh nào khoá gì, lâu bao nhiêu, quay lui được tới đâu.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Chặn hàng đợi khoá được minh hoạ ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan]]; giới hạn của logical replication ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Lệnh `ALTER` nào chỉ sửa catalog, lệnh nào viết lại cả bảng?
> 2. Vì sao một DDL chạy 1 ms vẫn có thể gây sự cố nhiều phút?
> 3. Thêm `NOT NULL` và khoá ngoại trên bảng lớn thế nào?
> 4. `CREATE INDEX CONCURRENTLY` chờ những ai, hỏng thì để lại gì?
> 5. `pg_upgrade --link` xong còn quay lại được không?
> 6. Những gì **không** đi theo sang cluster mới?

> [!summary] TL;DR
> 1. Rủi ro DDL = **mức khoá × thời gian giữ + thời gian xếp hàng**.
> 2. Luôn đặt `lock_timeout` và thử lại.
> 3. Tách thay đổi: thêm kiểu `NOT VALID`, rồi `VALIDATE` dưới khoá nhẹ.
> 4. Index dùng `CONCURRENTLY`, chấp nhận nó chờ cả transaction không liên quan.
> 5. Đổi kiểu viết lại bảng ⇒ dùng expand/contract.
> 6. `pg_upgrade`: chọn chế độ file là chọn đường lui; kiểm tra statistics, slot, extension.

---

## 0. Ẩn dụ: sửa cầu đang thông xe

Sơn vạch mất vài giây nhưng phải **đóng làn**, mà muốn đóng làn phải chờ xe đang trên cầu đi hết, và trong lúc đó xe mới bị chặn ở đầu cầu. Kỹ thuật không dừng là làm phần lớn việc khi cầu vẫn mở, chỉ đóng trong tích tắc, và bỏ cuộc sớm nếu chưa đóng được.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Hiện hành **PostgreSQL 19** (19.0); 18.7, 17.12, 16.16, 15.20. Bản 15 hết hỗ trợ tháng 11/2027. [V1]
> - **18**: `pg_upgrade` giữ optimizer statistics (không gồm extended statistics), thêm `--swap`, kiểm tra song song theo `--jobs`; `NOT NULL ... NOT VALID`; data checksum bật mặc định ở `initdb`. [V2]
> - **19**: `REPACK (CONCURRENTLY)` dựng lại bảng không cần khoá độc quyền suốt quá trình; `max_locks_per_transaction` mặc định 64 → 128; parser FTS, `pg_trgm` và vài hàm `fuzzystrmatch` đổi cách xử lý ký tự: release notes **khuyên** reindex index dùng `fuzzystrmatch`, và index FTS/`pg_trgm` khi database dùng locale provider khác libc (ICU, builtin) mà cư xử khác `LC_CTYPE`, kèm tính lại `tsvector` đã lưu. [V3]
> - Tài liệu hiện hành của `pg_upgrade` nói statistics được chuyển "phần lớn", không gồm statistics riêng của extension và cumulative statistics. [U1]
> - Lab chạy trên **16.16** (kể cả `pg_upgrade` 16 → 16 để quan sát cơ chế).

---

## 2. Cơ chế: một DDL thực sự làm gì

### 2.1 Mức khoá

`ALTER TABLE` lấy `ACCESS EXCLUSIVE` trừ khi dạng con ghi khác; gộp nhiều mục thì lấy mức nặng nhất. [A1]

| Thao tác | Khoá |
|---|---|
| `ADD COLUMN`, `ALTER TYPE`, `SET NOT NULL`, đa số `ADD constraint` | `ACCESS EXCLUSIVE` |
| `ADD FOREIGN KEY` | `SHARE ROW EXCLUSIVE` trên **cả hai** bảng |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` (FK: thêm `ROW SHARE` ở bảng được tham chiếu) |
| `SET STATISTICS`, fillfactor, tham số autovacuum | `SHARE UPDATE EXCLUSIVE` |

### 2.2 Metadata hay viết lại

Theo tài liệu [A1]: `ADD COLUMN` với default không volatile chỉ ghi vào catalog; default volatile, cột sinh `STORED`, identity, domain có ràng buộc thì viết lại. `SET DATA TYPE` thường viết lại bảng và index, trừ khi nội dung không đổi và kiểu cũ binary-coercible sang kiểu mới.

Đo trên 2 triệu hàng bằng cách so `pg_relation_filenode` (đổi số = viết lại):

| Lệnh | Viết lại | Thời gian |
|---|---|---|
| `add column c1 int default 42` | không | 0,6 ms |
| `add column c2 timestamptz default now()` | không | 0,3 ms |
| `add column c3 timestamptz default clock_timestamp()` | **có** | 1.384 ms |
| `s varchar(10) → varchar(20)` | không | 0,6 ms |
| `n numeric(10,2) → numeric(12,2)` | không | 0,3 ms |
| `a int → bigint` | **có** | 1.315 ms |
| `ts timestamp → timestamptz` (`TimeZone` của phiên lab, khác UTC) | **có** | 1.749 ms |
| `s varchar(20) → varchar(5)` | **có** | 1.462 ms |

Cùng lệnh `timestamp → timestamptz` khi `set timezone='UTC'` thì **không** viết lại trong lab: kết quả phụ thuộc cấu hình phiên chạy migration.

Cảnh báo ít người biết: các dạng viết lại **không an toàn MVCC**; transaction giữ snapshot cũ sau đó sẽ thấy bảng **rỗng**. [A1]

---

## 3. Những vấn đề hóc búa

### Vấn đề 1 — Lệnh 1 ms, sự cố nhiều phút

**Cơ chế.** DDL xếp hàng sau một truy vấn dài; mọi truy vấn đến sau xếp hàng sau DDL.

**Cách xử lý: bỏ cuộc sớm.** `lock_timeout` ngắn rồi thử lại, lùi dần có jitter. Bài postgres.ai (2021) minh hoạ `lock_timeout` 50 ms và khuyên thử lại **cả transaction** hơn là savepoint, vì subtransaction tốn XID và transaction kéo dài giữ horizon của VACUUM. [P1]

**Đo.** Một transaction giữ `ACCESS SHARE` 3 giây; script thử lại với `lock_timeout = 200ms` thành công sau **7 lần**. Trong thời gian đó, một `SELECT` chạy xen vào lần đầu mất 125 ms (kẹt sau DDL đang chờ), các lần sau dưới 1 ms. Trần chờ của người dùng bị chặn bởi `lock_timeout`, không phải bởi độ dài transaction cũ.

```bash
# mỗi lần thử là một transaction riêng
for i in $(seq 1 30); do
  psql -v ON_ERROR_STOP=1 -c "set lock_timeout='200ms'" -c "alter table d add column y int" && break
  sleep 0.$((RANDOM % 3 + 1))
done
```

**Giới hạn.** `lock_timeout` chỉ tính lúc **chờ khoá**, không giới hạn thời gian viết lại sau khi đã có khoá. Nếu bảng luôn bận, thử mãi không xong: phải xử lý transaction dài (timeout cho vai trò báo cáo, dời giờ). Autovacuum thường bị ngắt khi có lệnh xin khoá xung đột; autovacuum chống wraparound (tên truy vấn kết thúc bằng `(to prevent wraparound)`) thì **không** bị ngắt, DDL phải chờ nó [M1].

### Vấn đề 2 — Ràng buộc trên bảng lớn

![[Database-Mastery/assets/dbm-rel-pg-30-not-null-ba-buoc.svg]]

`NOT VALID` bỏ bước quét nhưng ràng buộc **áp ngay** cho hàng mới và hàng được sửa; `VALIDATE` quét sau, không chặn ghi. `SET NOT NULL` bỏ quét nếu đã có `CHECK` hợp lệ chứng minh không có `NULL`. [A1]

| Bước | Đo |
|---|---|
| `SET NOT NULL` trực tiếp | 179 ms, dưới `ACCESS EXCLUSIVE` |
| `ADD CONSTRAINT a_nn CHECK (a IS NOT NULL) NOT VALID` | 1 ms |
| `VALIDATE CONSTRAINT a_nn` | 150 ms, khoá nhẹ |
| `SET NOT NULL` (có CHECK) | 0,4 ms |

Sau đó `DROP CONSTRAINT a_nn`. Với khoá ngoại, lab cho thấy `ADD ... NOT VALID` giữ `ShareRowExclusiveLock` trên cả `m` và `ref` (chặn ghi cả hai, ngắn), còn `VALIDATE` chỉ giữ `ShareUpdateExclusiveLock` và `RowShareLock` (1,5 giây mà ghi vẫn chạy).

**Bẫy.** Ứng dụng phải ngừng ghi giá trị vi phạm **trước** bước `NOT VALID`. Và đừng gộp `ADD ... NOT VALID` với `VALIDATE` trong một transaction: khoá nặng của bước đầu được giữ suốt bước quét.

**Unique/primary key.** `CREATE UNIQUE INDEX CONCURRENTLY` rồi `ALTER TABLE ... ADD CONSTRAINT ... UNIQUE USING INDEX` [A1]. Với `PRIMARY KEY USING INDEX`, cột chưa `NOT NULL` sẽ bị `SET NOT NULL`, tức là quét cả bảng; index phải là B-tree thứ tự mặc định, không biểu thức, không partial [A1].

### Vấn đề 3 — `CREATE INDEX CONCURRENTLY` chờ cả người không liên quan

**Cơ chế.** Index được ghi vào catalog ở trạng thái invalid; hai lần quét trong các transaction riêng; trước mỗi lần quét chờ các transaction đã sửa bảng; sau lần hai chờ mọi transaction giữ **snapshot** cũ hơn. [I1]

**Đo.**
- Trong khi chờ, `pg_stat_progress_create_index` báo `waiting for old snapshots`, `lockers_total = 1`; phiên CIC chờ `Lock:virtualxid`.
- Một transaction `REPEATABLE READ` chỉ đọc bảng **`other`** giữ 8 giây: `CREATE INDEX CONCURRENTLY` trên `m` mất **7.009 ms**, `CREATE INDEX` thường mất 370 ms.
- `CREATE UNIQUE INDEX CONCURRENTLY` trên dữ liệu trùng: lỗi, và để lại index với `indisvalid = f` (trong lab `indisready` cũng `f`).

**Rủi ro.** Index invalid không phục vụ truy vấn nhưng có thể vẫn làm ghi tốn thêm; unique invalid hỏng ở pha sau còn tiếp tục **ép duy nhất**. Sửa bằng `DROP INDEX` rồi tạo lại, hoặc `REINDEX INDEX CONCURRENTLY`. [I1] Không chạy được trong transaction block, mỗi bảng một lần, và không hỗ trợ trực tiếp trên bảng partition (tạo từng partition rồi gắn). [I1] Công cụ migration bọc mỗi script trong transaction phải tắt cho script này.

**Kiểm tra sau mỗi migration:**

```sql
select indexrelid::regclass from pg_index where not indisvalid;
```

### Vấn đề 4 — Đổi kiểu khi buộc phải viết lại: expand/contract

`int → bigint` sắp tràn khoá là ví dụ kinh điển. Không chạy `ALTER TYPE` trực tiếp:

```
 expand    1. thêm cột id_new bigint (metadata)
           2. trigger ghi id_new = id cho hàng mới/sửa
           3. backfill theo lô nhỏ, commit từng lô, theo dõi lag và bloat
 chuyển    4. index unique CONCURRENTLY, FK mới NOT VALID rồi VALIDATE
           5. một transaction ngắn (lock_timeout): đổi tên cột, đổi default/sequence, đổi ràng buộc
 contract  6. bỏ trigger, cột cũ sau khi mọi phiên bản ứng dụng không còn dùng
```

Nguyên tắc: tại mọi thời điểm, **phiên bản ứng dụng cũ và mới đều chạy được** trên schema hiện tại, vì rollout không tức thời.

Bẫy của backfill: một `UPDATE` khổng lồ tạo dead tuple bằng cả bảng, sinh WAL lớn, làm replica trễ và giữ khoá hàng lâu. Cập nhật theo khoảng khoá chính, mỗi lô vài nghìn hàng, có điều kiện `where id_new is null` để chạy lại được.

Với kế hoạch generic/prepared statement ở client: đổi kiểu cột kết quả có thể gây lỗi `cached plan must not change result type` [PC] (lab 16.16: `prepare` một `select *`, đổi `int` thành `bigint`, `execute` lại thì lỗi), nên tránh `SELECT *` và chuẩn bị recycle pool.

### Vấn đề 5 — `pg_upgrade`: đường lui

![[Database-Mastery/assets/dbm-rel-pg-30-pg-upgrade-duong-lui.svg]]

`pg_upgrade` không chuyển đổi dữ liệu người dùng: nó dựng lại catalog trên cluster mới rồi sao chép hoặc liên kết file dữ liệu, nên thời gian phụ thuộc số đối tượng hơn là dung lượng (ở chế độ link/swap). Chế độ file [U1]:

| Chế độ | Cluster cũ sau đó |
|---|---|
| `--copy` (mặc định) | Nguyên vẹn |
| `--clone` (reflink; Btrfs, XFS, APFS) | Nguyên vẹn |
| `--link` | Nếu cluster mới **chưa start**: bỏ hậu tố `.old` ở `global/pg_control` để dùng lại. Đã start: khôi phục từ backup |
| `--swap` | Đã bắt đầu chuyển file: khôi phục từ backup |

Luôn chạy `--check` trước (chạy được khi server cũ đang hoạt động, cổng khác nhau; thêm `--link`/`--swap` để kiểm đúng chế độ). [U1]

**Đo.** `--check` giữa cluster cũ không checksum và cluster mới có checksum: `old cluster does not use data checksums but the new one does / Failure`. Đây là bẫy trực tiếp khi lên 18+, nơi `initdb` bật checksum mặc định: dùng `--no-data-checksums` hoặc bật checksum cho cluster cũ trước. [V2] Sau `--link`: file trong `old/base` có link count 2, `pg_control` thành `pg_control.old`, và `pg_ctl start` bản cũ báo `could not find the database system`.

**Standby.** Ở chế độ link, tài liệu mô tả đồng bộ standby bằng `rsync --hard-links --size-only` khi tất cả đang dừng [U1]; làm sai một bước là phải dựng lại standby.

### Vấn đề 6 — Thứ không đi theo

**Statistics.** Lab 16 → 16: trước nâng cấp `pg_stats` có 2 dòng cho bảng `t`, sau nâng cấp **0**. Cùng câu `where id between 1 and 100`:

```
trước ANALYZE:  Bitmap Heap Scan  rows=5324
sau ANALYZE:    Index Scan        rows=103
```

`pg_upgrade` của 16 in khuyến cáo `vacuumdb --all --analyze-in-stages`. Từ 18 phần lớn statistics được giữ, nhưng extended statistics (theo release notes 18) và statistics của extension không [V2][U1]; tài liệu hiện hành đề xuất `vacuumdb --all --analyze-in-stages --missing-stats-only` rồi `--analyze-only`. Đừng mở traffic trước khi chạy xong.

**Logical slot và subscription.** Lab tạo slot `cdc` trước khi nâng cấp; sau đó `pg_replication_slots` có **0** dòng, không cảnh báo nào trong output tôi giữ lại. Tài liệu: chỉ cluster cũ **17 trở lên** mới được chuyển slot và trạng thái subscription; cũ hơn thì bị bỏ qua âm thầm. [U2] Consumer CDC phải được xử lý trong runbook (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]]). Physical slot cũng phải tạo lại. [U1]

**Khác.** Extension cần bản thư viện cho phiên bản mới; index FTS/`pg_trgm` nên reindex khi cluster dùng provider ICU/builtin (18, 19) [V2][V3]; khi định nghĩa collation đổi (lên major OS mới, ICU mới hơn) thì mọi đối tượng phụ thuộc collation đó phải dựng lại, ví dụ `REINDEX`, rồi `ALTER COLLATION ... REFRESH VERSION` [C1].

### Vấn đề 7 — Nâng cấp bằng logical replication để giảm downtime

Dựng cluster mới, replicate logic, chuyển khi lag bằng 0. Downtime còn giây tới phút, đổi lại phải tự lo DDL (đóng băng schema), sequence, large object, bảng thiếu khoá chính (xem vấn đề 6 của REL-PG-21 trong series). Trước 19, sequence phải đặt tay; 19 có `REFRESH SEQUENCES`. [V3]

| | `pg_upgrade --link` | Logical replication |
|---|---|---|
| Downtime | Phút (tăng theo số đối tượng) | Giây tới phút |
| Đường lui sau khi mở ghi | Backup (mất ghi mới) | Có thể replicate ngược nếu chuẩn bị trước |
| Công vận hành | Thấp | Cao |
| Giới hạn | Extension, checksum | DDL, sequence, LO, replica identity |

---

## 4. Phòng thí nghiệm

> [!info] Đã chạy thật trên PostgreSQL 16.16 ngày 2026-12-24

```sql
create table m(id int, a int, s varchar(10), n numeric(10,2), ts timestamp);
insert into m select g,g,'x',1,now() from generate_series(1,2000000) g;
select pg_relation_filenode('m');            -- chạy lại sau mỗi ALTER
alter table m add constraint a_nn check (a is not null) not valid;
alter table m validate constraint a_nn;
alter table m alter column a set not null;
alter table m drop constraint a_nn;
```

```bash
pg_upgrade -b $BIN -B $BIN -d old -D new --check
pg_upgrade -b $BIN -B $BIN -d old -D new --link
ls old/global/pg_control*        # pg_control.old
```

Chưa chạy: nâng cấp giữa hai major khác nhau, `--swap`, standby rsync, nâng cấp bằng logical replication, `REPACK`.

---

## 5. Hiểu lầm thường gặp

> [!question]- "Thêm cột có default luôn viết lại bảng?"
> Default không volatile chỉ ghi catalog; volatile thì viết lại. [A1]

> [!question]- "`CONCURRENTLY` là không khoá?"
> Vẫn giữ `SHARE UPDATE EXCLUSIVE` và phải chờ transaction cũ.

> [!question]- "`lock_timeout` đặt 5 phút cho chắc?"
> Đó là 5 phút mọi truy vấn có thể phải đứng.

> [!question]- "Nâng cấp xong chạy được là xong?"
> Plan sai vì thiếu statistics và slot biến mất thường lộ ra sau đó.

---

## 6. Tự kiểm tra

> [!question]- Câu 1. Migration gồm `ADD COLUMN` rồi `UPDATE` 50 triệu hàng trong một transaction. Sai gì?
> `ACCESS EXCLUSIVE` giữ suốt `UPDATE`. Tách thành các transaction, backfill theo lô.

> [!question]- Câu 2. Deploy bị huỷ giữa `CREATE INDEX CONCURRENTLY`. Kiểm gì?
> Index invalid; drop rồi tạo lại.

> [!question]- Câu 3. Sau `pg_upgrade --link`, mở app 1 giờ rồi phát hiện lỗi. Quay lại?
> Khôi phục backup (hoặc PITR của cluster cũ), mất ghi trong 1 giờ trừ khi tự trích lại.

---

## 7. Checklist

**DDL**
- [ ] Biết mức khoá và có viết lại không (thử trên bản sao).
- [ ] `lock_timeout` + thử lại; không có transaction dài đang chạy.
- [ ] Ràng buộc theo `NOT VALID` → `VALIDATE`, hai transaction.
- [ ] Kiểm index invalid sau migration.

**Nâng cấp**
- [ ] `--check` trên bản sao production; diễn tập cả đường lui.
- [ ] Backup đã **khôi phục thử**.
- [ ] Danh sách: extension, slot, subscription, reindex, statistics.
- [ ] So sánh plan của các truy vấn chính trước khi chuyển.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Mức khoá, rewrite, `NOT VALID`, `SET NOT NULL`, `USING INDEX`, không an toàn MVCC | A1 |
| Autovacuum chống wraparound không bị ngắt | M1 |
| Lỗi cached plan | PC |
| Collation đổi phiên bản | C1 |
| Các pha CIC, invalid index, hạn chế | I1 |
| Chế độ `pg_upgrade`, `--check`, statistics, standby | U1 |
| Điều kiện chuyển logical slot | U2 |
| `lock_timeout` + retry | P1 |
| Thay đổi 18, 19, lịch hỗ trợ | V1–V3 |

- **A1** https://www.postgresql.org/docs/current/sql-altertable.html
- **I1** https://www.postgresql.org/docs/current/sql-createindex.html
- **M1** https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/maintenance.sgml (mục autovacuum)
- **PC** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/utils/cache/plancache.c
- **C1** https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/alter_collation.sgml
- **U1** https://www.postgresql.org/docs/current/pgupgrade.html
- **U2** https://www.postgresql.org/docs/current/logical-replication-upgrade.html
- **P1** postgres.ai, 23/09/2021: https://postgres.ai/blog/20210923-zero-downtime-postgres-schema-migrations-lock-timeout-and-retries
- **V1** https://www.postgresql.org/support/versioning/
- **V2** https://www.postgresql.org/docs/release/18.0/
- **V3** https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) Hành vi autovacuum chống wraparound và collation dựa trên tài liệu, không chạy lab. (2) Quy trình expand/contract là khuyến nghị thiết kế, chưa chạy trọn trong lab. (3) `pg_upgrade` lab là 16 → 16 nên chỉ minh hoạ cơ chế. (4) Vòng lặp bash thử lại ở vấn đề 1 là bản minh hoạ; bản đã chạy là vòng lặp trong `DO`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29 PostgreSQL: quan sát và chẩn đoán]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** [[Database-Mastery/03-Relational/MySQL/REL-MY-07-Doi-Schema-Online-Instant-Inplace-gh-ost-pt-osc|REL-MY-07 Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
