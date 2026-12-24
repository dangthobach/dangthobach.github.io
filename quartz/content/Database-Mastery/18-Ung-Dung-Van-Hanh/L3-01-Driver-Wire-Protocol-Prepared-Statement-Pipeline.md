---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, jdbc, driver, wire-protocol, prepared-statement, pipeline, batch, timeout, learning]
aliases: [Database driver internals, JDBC driver, Prepared statement phía ứng dụng, pgJDBC, Connector/J batch và timeout]
---

# L3-01 — Driver, wire protocol, prepared statement, pipeline

> **Bài này dành cho ai?** Bạn viết Java trên JDBC/JPA và muốn biết giữa `executeQuery()` và database thật sự xảy ra gì: bao nhiêu round trip, trạng thái nằm ở đâu, và ai dừng câu lệnh khi quá hạn.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Chi tiết **từng message** của giao thức PostgreSQL và pooling theo transaction đã có ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling]]; bài này đứng ở **phía driver**, không lặp lại phần đó.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao cùng một `PreparedStatement` lại đổi hành vi ở lần chạy thứ năm?
> 2. Đặt `fetchSize` rồi mà vẫn `OutOfMemoryError`, vì sao?
> 3. JDBC batch thật sự gửi bao nhiêu câu lệnh?
> 4. `socketTimeout` và `setQueryTimeout` khác nhau ở hậu quả nào?
> 5. Vì sao `setString` cho cột số lỗi ở PostgreSQL?
> 6. Chuyển từ PostgreSQL sang MySQL, giả định nào về driver sẽ sai?

> [!summary] TL;DR
> 1. Driver là một **máy trạng thái có cache**, không phải ống dẫn trong suốt.
> 2. Server-side prepare là tối ưu có điều kiện: trạng thái gắn với **một kết nối**.
> 3. Đọc theo lô và ghi theo lô đều có **điều kiện kích hoạt**; thiếu điều kiện thì driver lặng lẽ làm cách mặc định.
> 4. Timeout phía client **không** cho biết câu lệnh có chạy hay không.
> 5. Muốn biết driver làm gì: đo ở server (`pg_stat_statements`, `pg_prepared_statements`, log), đừng đoán.

---

## 0. Ẩn dụ: gọi món qua người phục vụ

Bạn không nói trực tiếp với bếp. Người phục vụ (driver) có sổ nhớ các món quen, có thể gom nhiều món vào một lượt đi, và nếu bạn bỏ về vì đợi lâu thì bếp **không tự biết** để ngừng nấu.

---

## 1. Các lớp và trạng thái

![[Database-Mastery/assets/dbm-l3-01-01-cac-lop.svg]]

| Trạng thái | Nằm ở | Chết khi |
|---|---|---|
| Cache câu SQL đã prepare | driver, theo từng `Connection` | đóng kết nối vật lý |
| Prepared statement có tên | server, theo session | đóng tường minh hoặc hết session |
| Portal / cursor | server, theo transaction | commit, rollback |
| `SET`, advisory lock, temp table | server, theo session | hết session, **không** phải khi trả về pool |
| Autocommit, isolation, read-only | cả driver và server | HikariCP tự đặt lại khi nhận kết nối về, **chỉ với** thay đổi đi qua API JDBC (`setAutoCommit`, `setReadOnly`, `setTransactionIsolation`...); `SET` viết bằng SQL không được đặt lại [HK] |

Pool trong ứng dụng (ví dụ HikariCP) giữ kết nối vật lý sống lâu, nên cache của driver tích luỹ theo kết nối: 30 kết nối × 256 câu là hàng nghìn statement có thể tồn tại trên server.

---

## 2. Hai cách nói chuyện

Cả PostgreSQL lẫn MySQL đều có hai đường:

| | Gửi văn bản SQL | Prepare rồi gửi tham số |
|---|---|---|
| PostgreSQL | simple query (`Query`) | extended query: `Parse`, `Bind`, `Execute`, `Sync` |
| MySQL | text protocol | binary protocol; statement thuộc session, bị giới hạn bởi `max_prepared_stmt_count` [D1] |

Ở PostgreSQL, statement **có tên** sống tới hết session, statement **vô danh** chỉ tới lần `Parse` vô danh kế tiếp. [D2] Vì thế "dùng extended query" không đồng nghĩa "có cache plan".

Tham số đi riêng khỏi văn bản SQL là điều ngăn SQL injection: giá trị không được phân tích như cú pháp. Ngược lại, chế độ **mô phỏng ở client** (mặc định của Connector/J, vì `useServerPrepStmts=false` [D3]) ghép giá trị đã escape vào chuỗi rồi gửi text; an toàn dựa vào việc driver escape đúng.

---

## 3. Prepared statement từ phía driver

pgJDBC chỉ chuyển sang statement phía server từ lần thực thi thứ `prepareThreshold` (mặc định 5), và cache tối đa `preparedStatementCacheQueries` (256) câu mỗi kết nối, loại câu ít dùng gần đây nhất khi đầy. [D4]

**Lab (đã chạy).** pgJDBC 42.7.2 (gói Ubuntu, không phải bản mới nhất), PostgreSQL 16.16, loopback:

```java
PreparedStatement ps = x.prepareStatement("select v from t where id=?");
for (int i = 1; i <= 7; i++) { ps.setInt(1, i); ps.executeQuery().close();
  // đếm trong pg_prepared_statements của CHÍNH kết nối này
}
```

| Lần | Số statement có tên trên server | `generic_plans / custom_plans` |
|---|---|---|
| 1–4 | 0 | — |
| 5 | 1 | 0 / 1 |
| 6 | 1 | 0 / 2 |
| 7 | 1 | 0 / 3 |

Sau ngưỡng của driver còn ngưỡng của server: PostgreSQL dùng custom plan năm lần đầu rồi mới cân nhắc generic plan (xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]]). Hệ quả: hiện tượng "chạy đúng khoảng mười lần rồi chậm" có thể không tái hiện được bằng `psql`.

Connector/J: `cachePrepStmts` mặc định `false`; bật lên thì cache cả bước phân tích ở client lẫn statement phía server. [D5] Bật `useServerPrepStmts` mà không cache thì mỗi lần gọi `prepareStatement` driver lại tạo statement phía server, tức thêm một lượt prepare. [CJ] (Đọc mã nguồn Connector/J, chưa đo.)

---

## 4. Đọc kết quả: tất cả một lần hay theo lô

pgJDBC mặc định `defaultRowFetchSize=0`: kéo **toàn bộ** hàng về bộ nhớ. [D4] Fetch theo cursor chỉ kích hoạt khi đủ: fetch size > 0, **autocommit tắt**, `ResultSet` forward-only, và chỉ một câu SQL; thiếu một điều kiện thì driver **lặng lẽ** lấy hết. [D6]

**Lab (đã chạy).** 300 000 hàng, mỗi hàng 200 ký tự, `setFetchSize(1000)`, heap 1 GB:

| autocommit | Thời gian tới hàng đầu | Heap tăng | Trạng thái session |
|---|---|---|---|
| `true` | 383 ms | ~89 MB | `idle` |
| `false` | 4,7 ms | ~1 MB | `idle in transaction` |

(Một lần đo; số heap lấy sau `System.gc()` nên chỉ gần đúng.)

Cột cuối là cái giá: đọc theo lô nghĩa là **giữ transaction mở** suốt thời gian xử lý, tức giữ kết nối của pool, giữ snapshot và cản vacuum.

Connector/J cũng mặc định đọc trọn kết quả vào bộ nhớ. Hai lựa chọn: `setFetchSize(Integer.MIN_VALUE)` với statement forward-only, read-only để stream từng hàng, khi đó phải đọc hết hoặc đóng trước khi chạy câu khác trên cùng kết nối, và lock của câu lệnh chỉ được nhả khi nó xong; hoặc `useCursorFetch=true` cùng `setFetchSize(n)`. [D7][D5]

---

## 5. Ghi theo lô và pipeline

Ba kỹ thuật khác nhau thường bị gọi chung là "batch":

| Kỹ thuật | Giảm cái gì |
|---|---|
| Pipeline: gửi nhiều message trước khi đọc trả lời | round trip |
| Viết lại thành `INSERT` nhiều hàng | round trip **và** số câu lệnh server phải thực thi |
| `COPY` / `LOAD DATA` | thêm cả chi phí parse theo từng hàng |

**Lab (đã chạy).** 10 000 lần `addBatch` cho `insert into p(id) values (?)`, đếm bằng `pg_stat_statements`:

| `reWriteBatchedInserts` | Thời gian | `res[0]` | Server thấy |
|---|---|---|---|
| `false` (mặc định) | 194 ms | 1 | 10 000 lần gọi câu một hàng |
| `true` | 28 ms | -2 | 78 lần câu nhiều hàng (128 hàng) + 1 lần cho 16 hàng còn lại |

`-2` là `Statement.SUCCESS_NO_INFO`: thành công nhưng không biết số hàng từng phần tử. [D8] Code kiểm tra `res[i] == 1` sẽ sai khi bật tối ưu này.

Ở loopback RTT gần bằng 0; qua mạng thật, chênh lệch giữa gửi tuần tự và pipeline lớn hơn nhiều (REL-PG-45 đo 1 287 ms so với 87 ms với trễ giả lập 1 ms). Connector/J cần `rewriteBatchedStatements=true` (mặc định `false`) để gộp `executeBatch` thành `INSERT` nhiều giá trị; cờ này dùng multi-query, và tài liệu cảnh báo rủi ro injection với statement thường ghép chuỗi chưa làm sạch. [D5]

---

## 6. Timeout và huỷ

| Cơ chế | Ai thực hiện | Khi quá hạn |
|---|---|---|
| `socketTimeout` (mặc định 0 = tắt) [D4] | driver, đọc socket | đóng kết nối |
| `setQueryTimeout` / `queryTimeout` [D4][D8] | driver gửi yêu cầu huỷ | `SQLTimeoutException` hoặc lỗi huỷ |
| `statement_timeout` | server | huỷ câu lệnh |
| Thời hạn mượn của pool | pool | request không lấy được kết nối |
| Deadline của HTTP request | ứng dụng | không tự lan xuống database (nhận định, ◇) |

Yêu cầu huỷ của PostgreSQL đi trên kết nối **mới**, server không trả lời trực tiếp, đến muộn thì vô tác dụng, và client vẫn phải chờ phản hồi của câu lệnh để biết kết quả. [D2]

**Lab (đã chạy).** `INSERT INTO w SELECT 1 FROM pg_sleep(3)` ở autocommit:

```text
socketTimeout=1
  -> state=08006 An I/O error occurred while sending to the backend. closed=true
  -> ngay sau lỗi: rows=0, server còn 1 session active đang chạy INSERT
  -> 3 giây sau:  rows=1                       (đã commit)

setQueryTimeout(1)
  -> state=57014 canceling statement due to user request
  -> 3 giây sau:  rows=0, kết nối vẫn dùng được
```

![[Database-Mastery/assets/dbm-l3-01-02-hai-kieu-timeout.svg]]

Thứ tự thời hạn hợp lý: `statement_timeout` < `socketTimeout` < deadline của request. `socketTimeout` chỉ là lưới an toàn cho trường hợp mạng chết; không đặt nó thì một kết nối "đen" có thể treo thread rất lâu. (Thứ tự này là khuyến nghị thiết kế, ◇.)

---

## 7. Kiểu dữ liệu đi qua driver

pgJDBC gửi `setString` với kiểu `varchar` theo mặc định; `stringtype=unspecified` để server tự suy kiểu. [D4]

**Lab (đã chạy).** `select ... from t where id=?` (cột `int`) với `ps.setString(1,"5")`:

```text
mặc định                -> 42883 operator does not exist: integer = character varying
stringtype=unspecified  -> chạy được
```

Sửa đúng là dùng `setInt`/`setObject` đúng kiểu. `unspecified` hữu ích khi framework chỉ truyền chuỗi (enum, `jsonb`, `uuid`) nhưng nó chuyển lỗi kiểu sang lúc chạy. Ở MySQL, sai kiểu thường **không báo lỗi** mà ép ngầm và có thể bỏ index, xem [[Database-Mastery/04-Toi-Uu-Truy-Van/QO-01-Dieu-Kien-SARGable]].

Hai bẫy khác, cần kiểm trên đúng phiên bản của bạn.

**Múi giờ.** `setTimestamp` gửi giá trị không kèm kiểu để server tự suy theo cột [PT]; `setObject(LocalDateTime)` gửi kiểu `timestamp` không múi giờ [PT]. Lab (pgJDBC 42.7.2, JVM `Asia/Ho_Chi_Minh`): cùng `LocalDateTime` 10:00 ghi vào cột `timestamptz` thành `03:00Z` khi session giữ múi giờ mặc định, nhưng thành `10:00Z` sau `SET timezone='UTC'`; `Timestamp` (một thời điểm tuyệt đối) vẫn ra `03:00Z` ở cả hai.

**Độ chính xác.** Lab: `NUMERIC` 12345678901234567.89 đọc bằng `getBigDecimal` giữ nguyên, bằng `getDouble` ra 12345678901234568.

---

## 8. Những vấn đề hóc búa

### 8.1 Kết quả không xác định sau lỗi mạng

**Hiện tượng.** Client nhận `08006`; người dùng bấm lại; có hai đơn hàng. **Cơ chế.** Lỗi xảy ra trên đường trả lời không nói gì về việc server đã commit hay chưa (lab mục 6). **Giới hạn.** Không cấu hình driver nào xoá được vùng mơ hồ này. **Phát hiện.** Đếm lỗi nhóm `08`, đối chiếu khoá nghiệp vụ trùng. **Xử lý.** Idempotency key có ràng buộc `UNIQUE`; chi tiết ở [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout]].

### 8.2 Tối ưu lặng lẽ không kích hoạt

**Hiện tượng.** Đã đặt `fetchSize` mà vẫn hết bộ nhớ; đã dùng `addBatch` mà vẫn chậm. **Cơ chế.** Điều kiện kích hoạt thiếu (autocommit, loại `ResultSet`, cờ kết nối). Driver không cảnh báo. [D6] **Phát hiện.** Heap dump cho thấy toàn bộ hàng nằm trong driver; `pg_stat_statements.calls` bằng đúng số phần tử batch. **Xử lý.** Viết test tích hợp khẳng định hành vi ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database]]), vì nâng cấp driver hoặc đổi ranh giới `@Transactional` có thể tắt tối ưu.

### 8.3 Trạng thái prepare lệch với server

**Hiện tượng.** `cached plan must not change result type` sau migration, hoặc `prepared statement ... does not exist` sau pooler. **Cơ chế.** Cache ở driver và statement ở server là hai bản trạng thái có thể rời nhau. pgJDBC có `autosave` (mặc định `never`); `conservative` đặt savepoint để rollback và thử lại trong trường hợp statement cache đổi kiểu trả về. [D4] **Giới hạn.** `autosave` gửi thêm lệnh `SAVEPOINT` trong giao dịch (chế độ `conservative` chỉ làm trước câu có trả về cột hoặc câu ghép [QE]; lab thấy `SAVEPOINT PGJDBC_AUTOSAVE` trong log server), tức thêm message và subtransaction. **Xử lý.** Tránh `SELECT *`; khởi động lại hoặc thải kết nối sau DDL; phía pooler xem REL-PG-45 mục 5.3 và 5.5.

### 8.4 Bùng nổ số câu SQL khác nhau

**Cơ chế.** `IN (?, ?, ?)` sinh một văn bản mới cho mỗi độ dài danh sách: trượt cache của driver, nhân số statement trên server và số dòng trong `pg_stat_statements`. **Phát hiện.** Nhiều dòng gần giống nhau; bộ nhớ backend tăng. **Xử lý.** PostgreSQL: `= ANY(?)` với mảng. Với ORM, bật padding tham số `IN`: `hibernate.query.in_clause_parameter_padding` làm tròn số tham số lên luỹ thừa của 2 và điền `null` vào chỗ thừa. [HQ]

### 8.5 Tràn hai chiều khi pipeline

**Cơ chế.** Client chỉ gửi mà không đọc: buffer nhận của client đầy, server chặn khi ghi trả lời, không đọc tiếp, client chặn khi gửi. Tài liệu libpq khuyên dùng pipeline ở chế độ non-blocking vì lý do này (chế độ blocking có thể deadlock client–server). [D9] Lỗi giữa pipeline cũng khiến các thao tác sau bị bỏ, và không được coi là đã commit khi mới gửi `COMMIT`. [D9] **Xử lý.** Để driver quản lý batch; nếu tự viết, chia lô có giới hạn và đọc xen kẽ.

### 8.6 Timeout chồng nhau sai thứ tự

**Hiện tượng.** Gateway trả 504 nhưng database vẫn chạy truy vấn; người dùng thử lại, tải nhân đôi. **Cơ chế.** Mỗi lớp có thời hạn riêng, không lớp nào báo cho lớp dưới. **Xử lý.** Ngân sách giảm dần từ ngoài vào trong; đặt `statement_timeout` theo role ở server làm chốt chặn; request bị huỷ thì gọi `Statement.cancel()` nếu framework cho phép. **Phát hiện.** `pg_stat_activity` có truy vấn chạy lâu hơn deadline HTTP.

### 8.7 Cách quan sát driver từ phía server

Ba công cụ đủ để trả lời hầu hết câu hỏi "driver đang làm gì":

```sql
-- 1. Statement có tên của CHÍNH session đang hỏi (chạy trong cùng kết nối của ứng dụng)
SELECT name, statement, generic_plans, custom_plans FROM pg_prepared_statements;

-- 2. Số lần server được gọi cho mỗi hình dạng câu (cần extension pg_stat_statements)
SELECT calls, rows, left(query, 80) FROM pg_stat_statements ORDER BY calls DESC LIMIT 20;

-- 3. Ai đang giữ transaction trong lúc ứng dụng làm việc khác
SELECT pid, application_name, state, now() - xact_start AS xact_age, left(query, 60)
FROM pg_stat_activity
WHERE state = 'idle in transaction' ORDER BY xact_age DESC;
```

Đặt `ApplicationName` trên URL kết nối để phân biệt các service trong `pg_stat_activity`. `pg_prepared_statements` chỉ thấy session hiện tại, nên không dùng nó để đếm toàn server. Khi cần nhìn từng message, bật log câu lệnh trên môi trường thử, không trên production vì khối lượng log và dữ liệu nhạy cảm trong tham số.

---

## 9. Hiểu lầm thường gặp

> [!question]- "PreparedStatement luôn nhanh hơn"
> Nó tiết kiệm parse (và có thể cả plan), nhưng generic plan có thể tệ với dữ liệu lệch, và câu chạy một lần không được lợi.

> [!question]- "Batch là nguyên tử"
> Không tự động. Muốn nguyên tử thì mở giao dịch quanh batch.

> [!question]- "Đóng `Connection` của pool là xoá trạng thái session"
> Đó chỉ là trả về pool. Kết nối vật lý và `SET` trên nó vẫn còn trừ khi pool đặt lại.

> [!question]- "Timeout nghĩa là đã rollback"
> Sai với timeout phía client, xem lab mục 6.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Pool 20 kết nối, mỗi kết nối cache tối đa 256 statement. Trần số statement có tên trên server?
> 5 120, mỗi cái chiếm bộ nhớ của backend tương ứng.

> [!question]- Câu 2. Đọc 2 triệu hàng để xuất file, `fetchSize=500`, vẫn OOM. Kiểm gì đầu tiên?
> Autocommit đã tắt chưa (pgJDBC). Với Connector/J: đã stream hoặc bật `useCursorFetch` chưa.

> [!question]- Câu 3. Sau khi bật rewrite batch, test `assertEquals(1, res[0])` hỏng. Vì sao?
> Driver trả `SUCCESS_NO_INFO` (-2).

> [!question]- Câu 4. `socketTimeout=2`, `statement_timeout=30s`. Rủi ro?
> Client bỏ cuộc trước, server chạy tiếp tới 30 giây và có thể commit. Đảo thứ tự hai ngưỡng.

---

## 11. Checklist

- [ ] Biết `prepareThreshold`/`cachePrepStmts` đang dùng và có pooler ở giữa hay không.
- [ ] Đường đọc lớn: autocommit, fetch size, thời gian giữ transaction đã được kiểm.
- [ ] Đường ghi lớn: đã đo số lần gọi ở server, không chỉ thời gian.
- [ ] `statement_timeout` < `socketTimeout` < deadline request; mọi ngưỡng khác 0.
- [ ] Ghi có thể retry đều có idempotency key.
- [ ] Phiên bản driver được ghim và có test hành vi.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout]]
- Bài cũ: [[concepts/connection-pooling-pgbouncer]] · [[Database-Patterns/00-Hub-Database-Persistence]] · [[Database-Patterns/JDBC-vs-R2DBC-vs-VirtualThreads]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Prepared statement MySQL theo session, `max_prepared_stmt_count`, binary protocol | D1 |
| Named/unnamed statement, huỷ truy vấn | D2 |
| `useServerPrepStmts=false` mặc định | D3 |
| Tham số pgJDBC: threshold, cache, fetch size, rewrite, timeout, `stringtype`, `autosave` | D4 |
| `cachePrepStmts`, `rewriteBatchedStatements`, `useCursorFetch` | D5 |
| Điều kiện fetch theo cursor của pgJDBC | D6 |
| Stream `ResultSet` ở Connector/J | D7 |
| `setQueryTimeout`, `SUCCESS_NO_INFO` | D8 |
| Pipeline: lỗi, non-blocking | D9 |
| HikariCP đặt lại trạng thái kết nối | HK |
| Connector/J tạo statement phía server khi không cache | CJ |
| Kiểu gửi đi của `setTimestamp`, `LocalDateTime` | PT |
| `SAVEPOINT` của autosave | QE |
| Padding tham số `IN` | HQ |
| Kết quả lab mục 3–8 | Tự chạy ngày 2026-12-24 |

### Nguồn (đã mở ngày 2026-12-24)

- **D1** — https://dev.mysql.com/doc/refman/8.4/en/sql-prepared-statements.html
- **D2** — https://www.postgresql.org/docs/current/protocol-flow.html
- **D3** — https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-prepared-statements.html
- **D4** — https://jdbc.postgresql.org/documentation/use/
- **D5** — https://dev.mysql.com/doc/connector-j/en/connector-j-connp-props-performance-extensions.html
- **D6** — https://jdbc.postgresql.org/documentation/query/
- **D7** — https://dev.mysql.com/doc/connector-j/en/connector-j-reference-implementation-notes.html
- **D8** — https://docs.oracle.com/en/java/javase/21/docs/api/java.sql/java/sql/Statement.html
- **D9** — https://www.postgresql.org/docs/current/libpq-pipeline-mode.html
- **HK** — https://raw.githubusercontent.com/brettwooldridge/HikariCP/dev/src/main/java/com/zaxxer/hikari/pool/PoolBase.java (nhánh `dev`)
- **CJ** — https://raw.githubusercontent.com/mysql/mysql-connector-j/release/9.x/src/main/user-impl/java/com/mysql/cj/jdbc/ConnectionImpl.java
- **PT** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.2/pgjdbc/src/main/java/org/postgresql/jdbc/PgPreparedStatement.java
- **QE** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/REL42.7.2/pgjdbc/src/main/java/org/postgresql/core/v3/QueryExecutorImpl.java
- **HQ** — https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/hibernate-core/src/main/java/org/hibernate/cfg/QuerySettings.java

> [!note] Ghi chú phiên bản và lưu ý trung thực (kiểm tra ngày 2026-12-24)
> - Lab dùng pgJDBC **42.7.2** (gói Ubuntu) trên JDK 21 và PostgreSQL 16.16; tài liệu trên mạng mô tả bản driver mới hơn.
> - **Không chạy lab Connector/J hay MySQL**: mọi hành vi MySQL lấy từ tài liệu.
> - ◇ còn lại là nhận định thiết kế: deadline HTTP không tự lan xuống database, thứ tự ngân sách timeout.
> - Số đo là một lần chạy trên loopback, chỉ để thấy hành vi.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-45-Wire-Protocol-Prepared-Statement-Pooling|REL-PG-45 Wire protocol, prepared statement, pooling theo transaction]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
