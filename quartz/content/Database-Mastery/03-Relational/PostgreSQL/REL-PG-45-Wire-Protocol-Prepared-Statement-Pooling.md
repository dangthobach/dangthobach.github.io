---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, wire-protocol, prepared-statement, pipeline, pgbouncer, connection-pooling, learning]
aliases: [PostgreSQL frontend backend protocol, Extended query protocol, Pipeline mode, PgBouncer transaction pooling, cached plan must not change result type]
---

# REL-PG-45 — Wire protocol, prepared statement, pooling theo transaction

> **Bài này dành cho ai?** Bạn dùng JDBC và một connection pool. Bài này đi xuống từng message trên dây, để hiểu vì sao một số lỗi chỉ xuất hiện khi có pooler ở giữa.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-41-Kieu-Du-Lieu-Ep-Kieu-Encoding-Collation]] (kiểu tham số), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule]] (invalidation).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Simple query và extended query khác nhau ở message nào?
> 2. Gửi ba `INSERT` trong một pipeline, câu thứ hai lỗi thì câu thứ nhất còn không?
> 3. Portal là gì và vì sao fetch size cần transaction?
> 4. Prepared statement sống ở đâu, ai biết tên của nó?
> 5. Vì sao transaction pooling làm rò `SET` và advisory lock sang client khác?
> 6. Vì sao sau một migration, **kết nối mới tinh** cũng nhận lỗi về cached plan?

> [!summary] TL;DR
> 1. Mỗi message: 1 byte loại + 4 byte độ dài (trừ startup).
> 2. Extended query tách `Parse` → `Bind` → `Execute`, kết thúc bằng `Sync`.
> 3. Lỗi giữa chừng: server bỏ mọi message tới `Sync`; ngoài `BEGIN`, cả đoạn đó rollback.
> 4. Prepared statement và portal là trạng thái của **một server process**.
> 5. Pooler theo transaction đổi process dưới chân client, nên mọi trạng thái session trở nên không tin được.
> 6. PgBouncer 1.21+ theo dõi prepared statement **mức giao thức**, kèm một bẫy sau DDL.

---

## 0. Ẩn dụ

Gọi món qua quầy. Simple query là đọc cả câu rồi đứng chờ. Extended query là điền phiếu: đăng ký công thức (`Parse`), ghi số lượng (`Bind`), bảo làm (`Execute`), rồi gạch chân "hết" (`Sync`). Pooler theo transaction là việc mỗi lần bạn quay lại quầy lại gặp một đầu bếp khác; công thức bạn dặn người trước không tự nhiên có trong đầu người sau.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - PostgreSQL đang hỗ trợ: 19.0, 18.7, 17.12, 16.16, 15.20. [S1]
> - Protocol **3.2** xuất hiện từ PostgreSQL 18, mở rộng khoá huỷ truy vấn thành độ dài biến đổi; 3.0 có từ 7.4 và libpq vẫn dùng mặc định để tương thích. [S2]
> - **17:** `sslnegotiation=direct` bỏ một round trip khi bắt tay TLS. [S3]
> - PgBouncer: prepared statement từ 1.21; `max_prepared_statements` mặc định 200 từ 1.24; bản mới nhất 1.26.2 (2026-12-15), vá nhiều CVE, trong đó có lỗi ở transaction mode cho phép chạy SQL dưới danh tính user khác ở các bản trước đó; đừng dừng ở mức "≥1.21". [S4][S15]
> - **Lab: PostgreSQL 16.16, PgBouncer 1.22.0** (gói Ubuntu, mặc định `max_prepared_statements = 0`).

---

## 2. Đường dây

### 2.1 Định dạng và khởi động

Mỗi message gồm một byte loại, bốn byte độ dài (tính cả chính nó, không tính byte loại), rồi nội dung; riêng message khởi động không có byte loại. [S2] Kết nối đi qua: (tuỳ chọn) bắt tay TLS → `StartupMessage` (user, database, tham số) → xác thực (SCRAM, ...) → `ParameterStatus` → `BackendKeyData` → `ReadyForQuery`.

`ReadyForQuery` mang một byte trạng thái: `I` rảnh, `T` trong transaction, `E` transaction đã lỗi. PgBouncer dựa vào byte này để biết khi nào thu lại kết nối server: chỉ `I` mới đánh dấu kết nối sẵn sàng trả về pool. [S10]

### 2.2 Simple query

Một message `Query` chứa SQL, có thể nhiều câu. Nhiều câu trong một `Query` chạy như **một** giao dịch ngầm, trừ khi có lệnh điều khiển giao dịch tường minh. [S5] Tham số phải ghép vào chuỗi SQL.

### 2.3 Extended query

| Message | Làm gì [S5] |
|---|---|
| `Parse` | tạo prepared statement từ **một** câu SQL, kèm OID kiểu tham số (tuỳ chọn) |
| `Bind` | gắn giá trị, tạo portal; planning thường xảy ra ở đây |
| `Describe` | hỏi kiểu tham số và cột kết quả |
| `Execute` | chạy portal, có thể giới hạn số hàng |
| `Sync` | kết thúc đoạn; ngoài `BEGIN` thì commit hoặc rollback |

Tên rỗng là statement/portal "vô danh": statement vô danh tồn tại tới lần `Parse` vô danh kế tiếp; statement có tên tới hết session; portal tới hết transaction. [S5] Giá trị truyền ở dạng text (0) hoặc binary (1). [S2]

Lab: một client Python viết thẳng trên socket (không dùng driver):

```text
== simple query "select 1; select 2"
S-> RowDescription, DataRow 1, CommandComplete SELECT 1
S-> RowDescription, DataRow 2, CommandComplete SELECT 1
S-> ReadyForQuery I
== Parse, Describe, Bind, Execute, Sync
S-> ParseComplete
S-> ParameterDescription oids=[23]        -- server suy ra int4
S-> RowDescription, BindComplete, DataRow binh, CommandComplete SELECT 1
S-> ReadyForQuery I
```

### 2.4 Portal và fetch theo lô

`Execute` với số hàng tối đa trả về `PortalSuspended`; `Execute` tiếp lấy phần sau. [S5] Lab, `Execute('p1', 2)` hai lần trong `BEGIN` cho hàng 1–2 rồi 3–4, `ReadyForQuery T`.

Vì portal chết cùng transaction, đọc theo lô cần transaction mở. Với pgjdbc, `defaultRowFetchSize` mặc định `0` là lấy hết [S6]; đặt fetch size còn đòi `autoCommit = false` và `ResultSet` forward-only, không holdable. [S11] Giữ portal lâu nghĩa là giữ transaction và snapshot lâu, cản vacuum.

### 2.5 Huỷ truy vấn

Huỷ được gửi trên **kết nối mới**, mang PID và secret key; server không trả lời và yêu cầu đến muộn thì vô tác dụng. [S5] Vì thế timeout phía client không bảo đảm câu lệnh đã dừng: vẫn phải đọc phản hồi, hoặc dùng `statement_timeout` phía server.

---

## 3. Prepared statement và plan

Statement đã parse giúp bỏ lại bước phân tích; plan có hai loại. Năm lần đầu server dùng **custom plan** theo giá trị tham số; sau đó so chi phí với **generic plan** và có thể chuyển hẳn. `plan_cache_mode` cho phép ép. [S7] (Cơ chế và bẫy dữ liệu lệch: REL-PG-32.)

pgjdbc chỉ tạo statement có tên trên server từ lần thực thi thứ `prepareThreshold` (mặc định 5), và cache tối đa `preparedStatementCacheQueries` (256) câu mỗi kết nối. [S6] Hai ngưỡng cộng lại khiến hiện tượng "chạy đúng vài lần rồi đổi hành vi" khá phổ biến.

---

## 4. Pooling theo transaction

PgBouncer ở `pool_mode = transaction` cho client mượn một kết nối server chỉ trong một giao dịch. Theo bảng tính năng, chế độ này **không bao giờ** hỗ trợ `SET/RESET`, `LISTEN`, cursor `WITH HOLD`, `PREPARE/DEALLOCATE` mức SQL, temp table `PRESERVE/DELETE ROWS`, `LOAD`, advisory lock mức session. [S8] `server_reset_query` không được chạy ở chế độ này. [S9]

![[Database-Mastery/assets/dbm-rel-pg-45-pooler-trang-thai.svg]]

Prepared statement mức giao thức là ngoại lệ có hỗ trợ: PgBouncer đặt tên nội bộ `PGBOUNCER_n` cho mỗi câu SQL khác nhau, viết lại message, và prepare bù trên kết nối server chưa có. [S9]

---

## 5. Những vấn đề hóc búa

### 5.1 Lỗi giữa pipeline: cái gì đã được ghi?

**Hiện tượng.** Gửi batch không chờ từng phản hồi; một phần tử lỗi và ứng dụng không chắc phần trước đã lưu chưa.

**Cơ chế.** Sau `ErrorResponse`, server **vứt** mọi message cho tới `Sync`, rồi trả `ReadyForQuery`. Các bước trước `Sync` nằm chung một giao dịch ngầm (nếu không có `BEGIN`). [S5]

![[Database-Mastery/assets/dbm-rel-pg-45-pipeline-loi.svg]]

**Lab.** `INSERT 10`, `INSERT 1` (trùng khoá), `INSERT 11`, một `Sync`:

```text
S-> ParseComplete, BindComplete, CommandComplete INSERT 0 1     -- id=10 "thành công"
S-> BindComplete, ErrorResponse 23505
S-> ReadyForQuery I
select count(*) from u where id>=10   →  0
```

`CommandComplete` của `INSERT` đầu **không** có nghĩa là đã commit. Câu thứ ba không có phản hồi nào.

**Phát hiện và xử lý.** Đếm `ReadyForQuery`, không đếm `CommandComplete` [S5]. Muốn các phần độc lập thì đặt `Sync` giữa chúng; muốn nguyên tử thì `BEGIN ... COMMIT` rõ ràng. Với pipeline và kết quả lớn, phải vừa gửi vừa đọc, nếu không hai bên có thể cùng chặn vì đầy buffer: client kẹt khi gửi, server kẹt khi trả kết quả. [S12]

### 5.2 Round trip là chi phí ẩn

**Cơ chế.** Mỗi câu chờ phản hồi tốn ít nhất một RTT, lớn hơn nhiều thời gian thực thi một `INSERT`.

**Lab.** Proxy nhỏ thêm trễ 1 ms mỗi chiều, 500 dòng:

| Cách | Thời gian |
|---|---|
| 500 `INSERT` tuần tự | 1 287 ms |
| pipeline | 87 ms |
| `COPY ... FROM STDIN` | 6 ms |

(Một lần đo, bảng tạm, qua proxy Python; dùng để thấy bậc độ lớn.)

**Xử lý.** Nạp lô dùng `COPY`; nhiều câu nhỏ độc lập dùng pipeline hoặc batch của driver (pgjdbc có `reWriteBatchedInserts`, mặc định `false` [S13]). **Giới hạn:** pipeline không giúp chuỗi lệnh mà câu sau cần kết quả câu trước; lúc đó gộp bằng CTE `INSERT ... RETURNING` hoặc đưa logic vào function.

### 5.3 `prepared statement "..." does not exist`

**Hiện tượng.** Chỉ xảy ra khi đi qua pooler, lác đác, tăng theo tải.

**Cơ chế.** Client prepare trên server process A, giao dịch sau được xếp vào process B. B không biết tên đó.

**Lab.** PgBouncer 1.22 với `max_prepared_statements = 0`, psycopg prepare rồi một client khác chiếm kết nối server vừa dùng:

```text
InvalidSqlStatementName: prepared statement "_pg3_0" does not exist
```

Đổi thành `100`: cùng kịch bản trả đúng kết quả.

**Xử lý.** Nâng PgBouncer (≥1.21) và đặt `max_prepared_statements` đủ lớn cho số câu khác nhau đang nóng; hoặc tắt server-side prepare ở driver (`prepareThreshold=0` với pgjdbc [S11]). **Giới hạn:** chỉ statement mức giao thức được theo dõi; `PREPARE`/`EXECUTE` viết trong SQL đi thẳng xuống server. [S9]

### 5.4 Rò trạng thái session sang client khác

**Cơ chế.** Trạng thái nằm ở server process. Giao dịch xong, process được trao cho client kế tiếp nguyên trạng.

**Lab.** Client A rồi B qua cùng pool:

```text
A: set statement_timeout='1234ms'        (backend 13372)
B: show statement_timeout  → 1234ms      (backend 13372)
A: pg_try_advisory_lock(42) → true
   sau câu lệnh, pg_locks vẫn còn 1 khoá của backend 13372
B: pg_try_advisory_lock(42) → true       -- cùng backend nên "vào được"
```

Hai client cùng tin mình giữ khoá độc quyền: advisory lock trong cùng session là reentrant. Ở kịch bản ngược (B rơi vào backend khác), khoá của A treo đó mà A không mở được.

**Phát hiện.** `SHOW` giá trị lạ trong truy vấn bất kỳ; `pg_locks` có advisory lock trên backend `idle`.

**Xử lý.** Trong giao dịch dùng `SET LOCAL` và `pg_advisory_xact_lock`; tham số cố định đặt bằng `ALTER ROLE/DATABASE`; `LISTEN` và job cần session dùng pool riêng ở session mode hoặc kết nối trực tiếp. Ngữ cảnh tenant cho RLS phải đặt bằng `set_config(..., true)` trong **mỗi** giao dịch (REL-PG-25).

### 5.5 Sau migration, kết nối mới cũng lỗi

**Hiện tượng.** Đã restart ứng dụng mà vẫn `cached plan must not change result type`.

**Cơ chế.** Statement `PGBOUNCER_n` sống trên **kết nối server**, lâu hơn client. Khi DDL đổi kiểu kết quả, client mới gửi cùng câu SQL sẽ được ghép vào statement cũ.

**Lab** (PgBouncer 1.22, `max_prepared_statements=100`):

```text
client 1 trước DDL:                     (1,)
ALTER TABLE w ADD COLUMN z int          (qua kết nối trực tiếp)
client 2, KẾT NỐI MỚI, lần chạy đầu:    ERROR cached plan must not change result type
client 3, kết nối mới:                  ERROR ...
RECONNECT ở admin console
client 4:                               (1, None)
```

Không qua pooler, chỉ session đã prepare trước DDL mới lỗi (và lỗi lặp lại ở mọi lần thực thi sau).

**Xử lý.** Thêm bước `RECONNECT` vào pipeline migration [S9]; tránh `SELECT *`; đổi văn bản SQL (ví dụ liệt kê cột) cũng tạo statement khác. **Giới hạn:** `RECONNECT` chỉ đóng mỗi kết nối server sau khi nó được trả về theo pool mode [S14], nên giao dịch dài làm chậm việc này.

Ghi chú từ lab: psycopg 3 tự xoá cache prepared khi chính nó chạy DDL, nên tái hiện phải cho DDL đi từ kết nối khác.

### 5.6 Cạn kết nối và pool size

**Cơ chế.** Mỗi kết nối server là một process; transaction pooling ghép hàng nghìn client vào vài chục process, nhưng chỉ khi giao dịch **ngắn**. Một giao dịch `idle in transaction` (gọi HTTP giữa chừng) chiếm trọn một slot. Với `pool_size = P` và thời gian giữ trung bình `t`, trần thông lượng xấp xỉ `P / t` giao dịch mỗi giây (định luật Little).

**Phát hiện.** `SHOW POOLS` trên admin console (`cl_waiting`, `maxwait`); `pg_stat_activity.state = 'idle in transaction'`.

**Xử lý.** Đặt `idle_in_transaction_session_timeout`; không gọi dịch vụ ngoài trong transaction; tổng `pool_size` của mọi pooler phải dưới `max_connections` trừ phần dự phòng. Pool hai tầng (pool trong ứng dụng cộng PgBouncer) cần tính cả hai.

---

## 6. Lab tự chạy

> [!info] Đã chạy thật trên PostgreSQL 16.16 và PgBouncer 1.22.0, instance và cổng riêng, `auth_type = trust` chỉ cho lab trên loopback

```ini
; pb.ini
[databases]
l45 = host=127.0.0.1 port=55741 dbname=l45 pool_size=2
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 56441
pool_mode = transaction
max_prepared_statements = 0      ; đổi thành 100 cho lượt hai
auth_type = trust
auth_file = users.txt
admin_users = postgres
```

Client tối giản để nhìn message:

```python
import socket, struct
def msg(t, body=b''): return t + struct.pack('!I', len(body)+4) + body
def cs(s): return s.encode() + b'\0'
def Parse(n,q): return msg(b'P', cs(n)+cs(q)+struct.pack('!H',0))
def Bind(p,s,vals):
    b = cs(p)+cs(s)+struct.pack('!HH',0,len(vals))
    for v in vals: b += struct.pack('!I',len(v))+v
    return msg(b'B', b+struct.pack('!H',0))
def Execute(p,rows=0): return msg(b'E', cs(p)+struct.pack('!I',rows))
Sync = msg(b'S')
# StartupMessage: int32 length, int32 196608, "user\0..\0database\0..\0\0"
```

Vòng đọc: lấy 1 byte loại, 4 byte độ dài, đọc đủ `length-4`, dừng khi gặp `Z`.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Prepared statement luôn nhanh hơn"
> Bỏ được parse, nhưng generic plan có thể tệ với dữ liệu lệch. [S7]

> [!question]- "Đã nhận `CommandComplete` là đã bền"
> Chỉ sau khi giao dịch commit, tức sau `ReadyForQuery` của `Sync` (autocommit).

> [!question]- "Pooler trong suốt với ứng dụng"
> Ở transaction mode thì không. [S8]

> [!question]- "`DISCARD ALL` của pooler dọn sạch giữa các giao dịch"
> Transaction mode mặc định không chạy `server_reset_query`. [S9]

> [!question]- "Client timeout thì truy vấn dừng"
> Chỉ khi cancel tới kịp, mà cancel không có xác nhận. [S5]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Ba câu trong một simple `Query`, câu giữa chia cho 0. Câu đầu còn không?
> Không, nếu không có `BEGIN/COMMIT` tường minh trong chuỗi. [S5]

> [!question]- Câu 2. Muốn đọc 10 triệu hàng mà không tràn bộ nhớ client?
> Transaction tường minh và fetch size (portal), hoặc `COPY ... TO STDOUT`.

> [!question]- Câu 3. Qua transaction pooling, `CREATE TEMP TABLE t ...; ` rồi câu sau `SELECT FROM t` ngoài transaction. Kết quả?
> Không xác định: có thể gặp backend khác và báo không có bảng. Dùng `ON COMMIT DROP` trong cùng transaction.

> [!question]- Câu 4. Pool 20, mỗi giao dịch giữ 50 ms. Trần?
> 20 / 0,05 = 400 giao dịch/s.

## 9. Checklist

- [ ] Biết driver của mình bật server-side prepare từ lần thứ mấy.
- [ ] `max_prepared_statements` > 0 nếu có pooler và prepare; PgBouncer đủ mới.
- [ ] Không có `SET`, `LISTEN`, advisory lock session qua transaction pooling.
- [ ] Migration có bước `RECONNECT`.
- [ ] `statement_timeout` và `idle_in_transaction_session_timeout` đặt ở server.
- [ ] Nạp lô dùng `COPY` hoặc pipeline.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phiên bản PostgreSQL | S1 |
| Định dạng message, protocol 3.0/3.2, format code | S2 |
| `sslnegotiation=direct` | S3 |
| Lịch sử và mặc định của PgBouncer | S4 |
| Extended query, vòng đời, lỗi, pipeline, cancel | S5 |
| Tham số pgjdbc | S6 |
| Custom/generic plan | S7 |
| Tính năng ở transaction mode | S8 |
| `max_prepared_statements`, DDL, `server_reset_query` | S9 |
| Byte trạng thái, fetch size, pipeline, tuỳ chọn pgjdbc, `RECONNECT`, bản vá bảo mật | S10–S15 |

- **S1** — https://www.postgresql.org/support/versioning/
- **S2** — https://www.postgresql.org/docs/current/protocol-overview.html
- **S3** — https://www.postgresql.org/docs/17/release-17.html
- **S4** — https://www.pgbouncer.org/changelog.html
- **S5** — https://www.postgresql.org/docs/current/protocol-flow.html
- **S6** — https://jdbc.postgresql.org/documentation/use/
- **S7** — https://www.postgresql.org/docs/current/sql-prepare.html
- **S8** — https://www.pgbouncer.org/features.html
- **S9** — https://www.pgbouncer.org/config.html
- **S10** — https://raw.githubusercontent.com/pgbouncer/pgbouncer/pgbouncer_1_22_0/src/server.c
- **S11** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.8/pgjdbc/src/main/java/org/postgresql/jdbc/PgStatement.java
- **S12** — https://raw.githubusercontent.com/postgres/postgres/REL_18_7/doc/src/sgml/libpq.sgml
- **S13** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.8/pgjdbc/src/main/java/org/postgresql/PGProperty.java
- **S14** — https://raw.githubusercontent.com/pgbouncer/pgbouncer/pgbouncer_1_22_0/doc/usage.md
- **S15** — https://raw.githubusercontent.com/pgbouncer/pgbouncer/master/NEWS.md

> [!warning] Lưu ý trung thực
> Đã đối chiếu lại (2026-12-24); không còn đánh dấu chưa kiểm. Không chạy pgjdbc: các hành vi Java lấy từ tài liệu và mã nguồn 42.7.8. Deadlock khi pipeline không được tái hiện. Các lab pooler dùng bản 1.22.0; bản mới hơn có thể xử lý khác ở mục 5.5.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-44-System-Catalog-DDL-View-Rule|REL-PG-44 System catalog, DDL bên trong, view và rule system]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-46-Mo-Rong-PostgreSQL-Type-Operator-Index-AM-Worker-JIT|REL-PG-46 Mở rộng PostgreSQL: type, operator, index AM, background worker, JIT]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline|L3-01 Driver, wire protocol, prepared statement, pipeline]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-20-MySQL-Phia-Ung-Dung-Connector-J|REL-MY-20 MySQL phía ứng dụng: Connector/J]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
