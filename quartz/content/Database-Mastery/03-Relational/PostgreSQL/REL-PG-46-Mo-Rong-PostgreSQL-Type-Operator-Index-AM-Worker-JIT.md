---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, extensibility, c-function, operator-class, index-am, background-worker, jit, learning]
aliases: [PostgreSQL extensibility, Custom type, Operator class, Index access method, Background worker, PostgreSQL JIT]
---

# REL-PG-46 — Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT

> **Bài này dành cho ai?** Bạn đã dùng extension có sẵn. Bài này cho thấy vì sao PostgreSQL mở rộng được sâu như vậy, bằng cách tự viết một kiểu dữ liệu và một background worker, rồi xem chúng hỏng thế nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Danh mục extension thực dụng nằm ở REL-PG-31. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Planner biết toán tử của bạn dùng được index bằng cách nào?
> 2. Vì sao tạo type xong vẫn không `ORDER BY` được?
> 3. Index access method là gì?
> 4. Vì sao một hàm C lỗi làm mất mọi kết nối?
> 5. Background worker cần những gì để tắt được cho tử tế?
> 6. JIT được quyết định lúc nào, và khi nào nó làm chậm?

> [!summary] TL;DR
> 1. Kiểu, hàm, toán tử, operator class, index AM đều là **hàng trong catalog**; planner chỉ tin những gì catalog khai.
> 2. Operator class gán số strategy cho toán tử; thiếu nó thì không sắp được và không index được.
> 3. Toán tử, hàm so sánh và thuộc tính như `IMMUTABLE` là **lời hứa**; hứa sai thì kết quả sai.
> 4. Mã C chạy trong process server, không có hộp cát.
> 5. Vòng lặp dài phải gọi `CHECK_FOR_INTERRUPTS()`.
> 6. JIT quyết định theo cost lúc lập plan; từ 19 mặc định tắt.

---

## 0. Ẩn dụ

Một nhà máy có dây chuyền chung. Bạn mang tới loại linh kiện mới. Muốn máy phân loại xử lý được, bạn phải đưa: khuôn đóng gói (type), dụng cụ đo (function), ký hiệu (operator), và bảng chỉ dẫn "dụng cụ nào nghĩa là nhỏ hơn" (operator class). Máy không tự kiểm tra bảng chỉ dẫn đúng hay sai.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1] **Lab chạy trên 16.16** với header từ gói `postgresql-server-dev-16`.
> - **19:** JIT **tắt theo mặc định** vì mô hình chi phí kích hoạt không đáng tin; thêm nhiều hook cho planner; handler của index AM chuyển sang cấu trúc tĩnh. [S2] (Mục 6 của bài đo trên 16, nơi `jit` còn mặc định `on`.)
> - ABI và API **không** được hứa giữa các bản major: extension C phải biên dịch lại, thường phải sửa mã. [S3]

---

## 2. Vì sao mở rộng được

Lõi server hầu như không hard-code kiểu dữ liệu. Nó tra catalog: kiểu nào (`pg_type`), hàm nào (`pg_proc`), toán tử nào (`pg_operator`), operator class nào (`pg_opclass`), access method nào (`pg_am`). Lab:

```text
SELECT amname, amhandler FROM pg_am;
 brin | brinhandler     gist  | gisthandler     spgist | spghandler
 btree| bthandler       hash  | hashhandler
 gin  | ginhandler      heap  | heap_tableam_handler
```

B-tree cũng chỉ là một access method đăng ký qua cùng cơ chế; `heap` là table access method.

![[Database-Mastery/assets/dbm-rel-pg-46-tang-mo-rong-kieu.svg]]

---

## 3. Lab: một kiểu `semver`

Mục tiêu: `'1.10.0' > '1.9.0'` (so chuỗi thì sai), lưu 12 byte, có index.

### 3.1 Type và hàm C

```c
typedef struct { int32 major, minor, patch; } SemVer;

PG_FUNCTION_INFO_V1(semver_in);
Datum semver_in(PG_FUNCTION_ARGS)
{
    char *s = PG_GETARG_CSTRING(0);
    SemVer *v = palloc(sizeof(SemVer));
    char tail;
    if (sscanf(s, "%d.%d.%d%c", &v->major, &v->minor, &v->patch, &tail) != 3)
        ereport(ERROR, (errcode(ERRCODE_INVALID_TEXT_REPRESENTATION),
                        errmsg("invalid input syntax for type semver: \"%s\"", s)));
    PG_RETURN_POINTER(v);
}
```

Ba quy ước quan trọng [S3]: mỗi module có đúng một `PG_MODULE_MAGIC` (server từ chối thư viện biên dịch cho major khác); cấp phát bằng `palloc` để bộ nhớ được giải phóng theo memory context; **không bao giờ** sửa giá trị đầu vào truyền theo tham chiếu vì con trỏ có thể trỏ thẳng vào buffer.

```sql
CREATE TYPE semver;                       -- shell type
CREATE FUNCTION semver_in(cstring) RETURNS semver AS '.../semver','semver_in' LANGUAGE C IMMUTABLE STRICT;
CREATE FUNCTION semver_out(semver) RETURNS cstring AS '.../semver','semver_out' LANGUAGE C IMMUTABLE STRICT;
CREATE TYPE semver (INPUT=semver_in, OUTPUT=semver_out, INTERNALLENGTH=12, ALIGNMENT=int4);
```

(Lab nạp hàm bằng đường dẫn tuyệt đối tới file `.so` để khỏi cài vào thư mục hệ thống. Đóng gói thành extension thật xem REL-PG-31.)

### 3.2 Toán tử và operator class

```sql
CREATE OPERATOR < (LEFTARG=semver, RIGHTARG=semver, FUNCTION=semver_lt,
  COMMUTATOR = >, NEGATOR = >=, RESTRICT=scalarltsel, JOIN=scalarltjoinsel);
-- tương tự <=, =, >=, >
CREATE OPERATOR CLASS semver_ops DEFAULT FOR TYPE semver USING btree AS
  OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
  FUNCTION 1 semver_cmp(semver,semver);
```

`COMMUTATOR` cho phép planner đảo hai vế; `RESTRICT`/`JOIN` cho ước lượng số hàng. Với B-tree, strategy 1–5 lần lượt là `<`, `<=`, `=`, `>=`, `>`; support function 1 trả số âm, 0, dương. [S4]

### 3.3 Kết quả

| Thao tác | Trước operator class | Sau |
|---|---|---|
| `ORDER BY v` | `could not identify an ordering operator for type semver` | chạy |
| `CREATE INDEX ON rel(v)` | `has no default operator class for access method "btree"` | tạo được |
| `WHERE v = '1.2.3'` | `Seq Scan` | `Bitmap Index Scan` |
| `WHERE v BETWEEN ... ORDER BY v` | | `Index Cond` hai biên |
| `SELECT DISTINCT v` | | `Unique` trên `Index Only Scan` |
| `a.v = b.v` | | `Merge Join` |

`'1.10.0'::semver > '1.9.0'::semver` trả `t`, còn so chuỗi trả `f`. `'1.2'::semver` bị từ chối.

`ORDER BY`, `DISTINCT`, `GROUP BY`, so sánh mảng đều dựa vào operator class B-tree **mặc định**. [S4]

---

## 4. Index access method

Index AM là giao diện giữa lõi và một cấu trúc index: lõi không biết gì về index ngoài những gì giao diện này nêu; mỗi index là một quan hệ riêng, nội dung do AM quyết định, ánh xạ khoá tới TID. [S5] Handler trả về một struct `IndexAmRoutine` gồm cờ khả năng và con trỏ hàm (build, insert, vacuum, cost estimate, scan). [S5][S9]

Hai mức mở rộng rất khác nhau về công sức:

| Muốn | Cần làm | Ví dụ |
|---|---|---|
| Kiểu mới dùng cấu trúc có sẵn | operator class | lab `semver`; `pg_trgm` cho GIN/GiST |
| Ngữ nghĩa tìm mới trên cây/inverted index | support function của GiST, SP-GiST, GIN, BRIN | PostGIS, range type |
| Cấu trúc trên đĩa mới | viết index AM: page layout, khoá buffer, WAL, vacuum | `bloom` (contrib) [S10], `pgvector` (`hnsw`, `ivfflat`) [S11] |

Phần khó của index AM không phải thuật toán mà là **đúng đắn khi đồng thời và khi crash**: mọi thay đổi trang phải được WAL ghi lại (generic WAL hoặc resource manager riêng [S12][S13]), và vacuum phải dọn mục trỏ tới tuple chết.

---

## 5. Background worker và hook

![[Database-Mastery/assets/dbm-rel-pg-46-ma-chay-o-dau.svg]]

Worker đăng ký khi nạp qua `shared_preload_libraries` (trong `_PG_init`), hoặc động lúc chạy. `BGWORKER_SHMEM_ACCESS` là bắt buộc; muốn chạy SQL thì thêm `BGWORKER_BACKEND_DATABASE_CONNECTION`. Tổng số bị giới hạn bởi `max_worker_processes` [S6] (lab: 8).

```c
void ticker_main(Datum arg)
{
    pqsignal(SIGTERM, die);
    pqsignal(SIGHUP, SignalHandlerForConfigReload);
    BackgroundWorkerUnblockSignals();
    for (;;) {
        (void) WaitLatch(MyLatch, WL_LATCH_SET | WL_TIMEOUT | WL_EXIT_ON_PM_DEATH,
                         tick_ms, PG_WAIT_EXTENSION);
        ResetLatch(MyLatch);
        CHECK_FOR_INTERRUPTS();
        /* việc định kỳ */
    }
}
```

Lab: sau restart, `ps` thấy process `postgres: semver ticker`, nhưng **không** có hàng nào trong `pg_stat_activity` (worker này không kết nối database). `kill -TERM` thì log ghi `terminating background worker "semver ticker" due to administrator command`, rồi một PID mới xuất hiện sau khoảng `bgw_restart_time = 5` giây. Worker thoát mã 0 thì bị gỡ đăng ký. [S6]

Ngoài worker, extension có thể gắn **hook** vào planner, executor, utility command. Đây là cách `pg_stat_statements`, `auto_explain` hoạt động. [S14][S15] Nhiều extension cùng một hook phải tự nối chuỗi; quên gọi hook trước là vô hiệu extension khác.

---

## 6. JIT

PostgreSQL dùng LLVM để biên dịch hai việc: tính biểu thức (`WHERE`, target list, aggregate) và **tuple deforming**; có thể inline thân hàm nhỏ. [S7] Ba ngưỡng cost: `jit_above_cost` (100 000), `jit_inline_above_cost` và `jit_optimize_above_cost` (500 000). Quyết định được đưa ra **lúc lập plan**; với generic plan, cấu hình tại thời điểm prepare quyết định. [S8]

**Lab** (16.16, 2 triệu hàng, truy vấn nhiều phép `numeric`, không song song, mỗi cấu hình chạy hai lần):

| Cấu hình | Thời gian (lần 1 / lần 2) |
|---|---|
| `jit=off` | 512 / 495 ms |
| JIT không inline, không optimize | 585 / 484 ms |
| JIT đầy đủ | 549 / 494 ms |

Không có lợi ích đo được: thời gian nằm trong số học `numeric` mà JIT không làm cho nhanh hơn đáng kể ◇. Truy vấn này có cost khoảng 67 800, dưới `jit_above_cost`, nên mặc định đã không JIT.

---

## 7. Những vấn đề hóc búa

### 7.1 JIT làm truy vấn ngắn chậm đi hàng nghìn lần

**Hiện tượng.** Một truy vấn thỉnh thoảng mất vài trăm ms dù trả vài hàng.

**Cơ chế.** Cost ước lượng cao (ước lượng sai, hoặc seq scan bảng lớn chỉ trả ít hàng) kích hoạt JIT; thời gian biên dịch không phụ thuộc số hàng trả về.

**Lab** (ép ngưỡng về 0):

```text
Seq Scan  : JIT Total 117.170 ms, Execution 254.546 ms
Index Scan: JIT Total  29.494 ms, Execution  29.576 ms
Index Scan, jit=off:                Execution   0.017 ms
```

**Phát hiện.** Khối `JIT:` trong `EXPLAIN ANALYZE`; `pg_stat_statements` có cột thời gian JIT từ 15 [S16].

**Xử lý.** Tải OLTP: `jit=off` hoặc nâng ngưỡng; bật riêng cho role phân tích. 19 đã đổi mặc định thành tắt. [S2] **Giới hạn:** ngưỡng dựa trên cost nên vẫn sai khi ước lượng sai.

### 7.2 Hàm C không huỷ được

**Hiện tượng.** `statement_timeout`, `pg_cancel_backend` không có tác dụng trong khi một hàm extension đang chạy.

**Cơ chế.** Tín hiệu huỷ chỉ **đặt cờ**; mã phải tự kiểm tra cờ. PostgreSQL không cắt ngang một vòng lặp C.

**Lab.** Hàm quay vòng 3 giây, `statement_timeout = 500ms`:

| Phiên bản | Lỗi timeout xuất hiện sau |
|---|---|
| không kiểm tra cờ | 2 933 ms (khi hàm tự kết thúc) |
| có `CHECK_FOR_INTERRUPTS()` trong vòng lặp | 500 ms |

**Xử lý.** Gọi `CHECK_FOR_INTERRUPTS()` trong mọi vòng lặp dài; không gọi khi đang giữ spinlock; lời gọi thư viện ngoài chặn lâu cũng không xử lý được tín hiệu huỷ, phải dùng cách gọi không chặn (với libpq trong extension có sẵn helper) [S17]. **Giới hạn:** với hàm đã kẹt như vậy, dừng kiểu `fast` cũng phải chờ nó xong (lab: hàm quay 20 giây, `pg_ctl stop -m fast` mất 18 giây còn lại); muốn cắt ngay chỉ còn dừng `immediate` (chạy crash recovery). `kill -9` backend thì mọi kết nối mất.

### 7.3 Một lỗi con trỏ, cả server khởi động lại

**Cơ chế.** Mã C chạy trong address space của backend, ghi được vào shared memory. Segfault buộc postmaster coi shared memory là không tin được.

**Lab.** Hàm đọc con trỏ NULL:

```text
server process (PID 17122) was terminated by signal 11: Segmentation fault
all server processes terminated; reinitializing
FATAL: the database system is in recovery mode
```

Lỗi tệ hơn segfault là ghi **sai mà không chết**: hỏng buffer rồi ghi ra đĩa (REL-PG-43).

**Cách hệ thống hạn chế.** Ngôn ngữ `c` không "trusted": role thường tạo hàm C bị `permission denied for language c` (lab). `pg_language.lanpltrusted` là `f` cho `c`, `internal`; `t` cho `sql`, `plpgsql`. Nhưng khi đã cài, **không có hộp cát** nào.

**Xử lý.** Chỉ cài extension đã được kiểm; chạy test trên bản build có assert; dịch vụ managed thường chỉ cho một danh sách; logic nghiệp vụ để ở SQL/PL.

### 7.4 Toán tử hoặc opclass nói dối

**Hiện tượng.** Index scan và seq scan cho kết quả khác nhau; `UNIQUE` lọt trùng.

**Cơ chế.** B-tree và planner giả định: `semver_cmp` là thứ tự toàn phần, các toán tử **nhất quán** với nó, hàm `IMMUTABLE` luôn trả cùng kết quả. Không có gì kiểm khi `CREATE OPERATOR CLASS`.

**Cách tránh.** Viết một hàm `cmp` duy nhất rồi cho mọi toán tử gọi nó, đúng như lab và khuyến nghị của tài liệu [S4]; kiểm thử tính bắc cầu, phản đối xứng bằng dữ liệu ngẫu nhiên; kiểm index bằng `amcheck` `heapallindexed` (REL-PG-43). Đổi ngữ nghĩa so sánh ở bản mới của extension bắt buộc `REINDEX`.

**Giới hạn.** Với index, `amcheck` chỉ kiểm được B-tree (và GIN từ 18; heap có `verify_heapam`); AM khác phải tự viết phép kiểm. [S18]

### 7.5 Nâng cấp major và khôi phục bị extension chặn

**Cơ chế.** Catalog lưu lời khai về hàm; mã nằm ở file `.so` trên đĩa **của từng máy**. Thiếu file đúng phiên bản trên máy mới thì `pg_upgrade`, restore hoặc standby được promote sẽ lỗi khi gọi tới. ABI không được giữ giữa các major [S3], nên mỗi major cần một bản build.

**Phát hiện.**

```sql
SELECT e.extname, e.extversion, a.default_version, a.installed_version
FROM pg_extension e JOIN pg_available_extensions a ON a.name = e.extname;
SHOW shared_preload_libraries;
```

**Xử lý.** Trước khi nâng cấp: xác nhận mọi extension có bản cho major đích; cài giống nhau trên mọi node (REL-PG-30). Thư viện trong `shared_preload_libraries` mà thiếu thì server không khởi động: lab 16.16 cho `FATAL: could not access file ...: No such file or directory`.

### 7.6 Background worker ảnh hưởng vận hành

**Cơ chế.** Worker giữ kết nối database sẽ cản `DROP DATABASE`; giao dịch dài của nó giữ xmin và chặn vacuum; nó chiếm chỗ trong `max_worker_processes` chung với parallel query.

**Xử lý.** Giao dịch ngắn mỗi vòng; xử lý `SIGTERM`; từ 19, đặt `BGWORKER_INTERRUPTIBLE` để server dừng worker khi database của nó bị drop, đổi tên hay dùng làm template [S6][S19]; tính đủ `max_worker_processes`. Nếu việc chỉ là SQL định kỳ thì một scheduler có sẵn (`pg_cron`) hoặc tiến trình ngoài thường an toàn hơn mã C tự viết.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16, instance riêng. Phần `boom` làm **sập instance**, chỉ chạy trên cụm vứt đi.

```bash
gcc -Wall -O2 -fPIC -shared -I"$(pg_config --includedir-server)" -o semver.so semver.c
echo "shared_preload_libraries = '/duong/dan/semver.so'" >> $PGDATA/postgresql.conf   # cho worker
pg_ctl -D $PGDATA restart
```

```c
/* boom.c: hai hàm để quan sát crash và huỷ truy vấn */
#include "postgres.h"
#include <time.h>
#include "fmgr.h"
#include "miscadmin.h"
PG_MODULE_MAGIC;
PG_FUNCTION_INFO_V1(boom);
Datum boom(PG_FUNCTION_ARGS) { volatile int *p = NULL; PG_RETURN_INT32(*p); }
PG_FUNCTION_INFO_V1(spin);
Datum spin(PG_FUNCTION_ARGS) {
    time_t end = time(NULL) + PG_GETARG_INT32(0);
    while (time(NULL) < end) ;            /* thêm CHECK_FOR_INTERRUPTS(); để so sánh */
    PG_RETURN_VOID();
}
```

```sql
CREATE TABLE m AS SELECT g id, g%1000 a, (g%100)::numeric b, random() c FROM generate_series(1,2000000) g;
VACUUM ANALYZE m; SET max_parallel_workers_per_gather=0;
SET jit_above_cost=0; SET jit_inline_above_cost=0; SET jit_optimize_above_cost=0;
EXPLAIN (ANALYZE) SELECT a+1, b*2 FROM m WHERE id < 10;
```

---

## 9. Hiểu lầm thường gặp

> [!question]- "Tạo type là đủ để index"
> Cần operator class. [S4]

> [!question]- "`IMMUTABLE` là gợi ý tối ưu vô hại"
> Nó cho phép đánh index trên biểu thức và gấp hằng; khai sai thì dữ liệu index sai.

> [!question]- "JIT làm mọi truy vấn nhanh hơn"
> Chi phí biên dịch cố định; chỉ đáng với truy vấn CPU dài.

> [!question]- "Extension chạy tách biệt với server"
> Nó chạy trong process server.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Vì sao `CREATE TYPE semver;` chạy trước khi có hàm vào/ra?
> Hàm cần kiểu trong chữ ký, kiểu cần hàm; shell type phá vòng phụ thuộc.

> [!question]- Câu 2. Muốn hash join trên `semver` cần gì thêm?
> Operator class hash với hàm băm nhất quán với `=`, và khai `HASHES` trên toán tử `=`.

> [!question]- Câu 3. Hàm C khai `STRICT` nhận NULL thì sao?
> Không được gọi; kết quả là NULL. [S3]

> [!question]- Câu 4. Prepare truy vấn khi `jit=on`, đổi `jit_above_cost` rồi `EXECUTE` với generic plan. Ngưỡng nào áp dụng?
> Ngưỡng lúc prepare. [S8] Riêng `jit=off` tác động cả lúc chạy. [S8]

## 11. Checklist

- [ ] Mọi extension C có nguồn tin được và có bản cho major kế tiếp.
- [ ] Toán tử suy ra từ một hàm so sánh; có test tính chất.
- [ ] Vòng lặp dài có `CHECK_FOR_INTERRUPTS()`.
- [ ] `jit` được quyết định có chủ ý theo loại tải.
- [ ] `max_worker_processes` đủ cho worker của extension và parallel query.
- [ ] File thư viện giống nhau trên mọi node.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản; thay đổi ở 19 | S1, S2 |
| Hàm C, magic block, `palloc`, ABI, `STRICT` | S3 |
| Strategy, support function, phụ thuộc vào opclass mặc định | S4 |
| Giao diện index AM | S5 |
| Background worker | S6 |
| JIT làm gì; quyết định khi nào | S7, S8 |
| Index AM, ví dụ AM, WAL cho extension, hook, cột JIT, thư viện ngoài chặn, phạm vi amcheck, cờ worker | S9–S19 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/19/release-19.html
- **S3** — https://www.postgresql.org/docs/current/xfunc-c.html
- **S4** — https://www.postgresql.org/docs/current/xindex.html
- **S5** — https://www.postgresql.org/docs/current/indexam.html
- **S6** — https://www.postgresql.org/docs/current/bgworker.html
- **S7** — https://www.postgresql.org/docs/current/jit-reason.html
- **S8** — https://www.postgresql.org/docs/current/jit-decision.html
- **S9** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/indexam.sgml
- **S10** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/doc/src/sgml/bloom.sgml
- **S11** — https://raw.githubusercontent.com/pgvector/pgvector/v0.8.1/sql/vector.sql
- **S12** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/generic-wal.sgml
- **S13** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/custom-rmgr.sgml
- **S14** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/contrib/pg_stat_statements/pg_stat_statements.c
- **S15** — https://raw.githubusercontent.com/postgres/postgres/REL_16_16/contrib/auto_explain/auto_explain.c
- **S16** — https://raw.githubusercontent.com/postgres/postgres/REL_15_19/doc/src/sgml/pgstatstatements.sgml
- **S17** — https://raw.githubusercontent.com/postgres/postgres/REL_17_12/src/include/libpq/libpq-be-fe-helpers.h
- **S18** — https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/amcheck.sgml
- **S19** — https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/bgworker.sgml

> [!warning] Lưu ý trung thực
> ◇ chưa đối chiếu: lý do JIT không giúp truy vấn `numeric` (chỉ có số đo tổng thời gian, chưa profile). `HASHES` ở câu 2 là kiến thức nền. Không viết index AM và không chạy trên PostgreSQL 19.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
