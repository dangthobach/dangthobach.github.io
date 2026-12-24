---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, shared-pool, library-cache, hard-parse, soft-parse, cursor, mutex, bind-peeking, adaptive-cursor-sharing, invalidation, learning]
aliases: [Oracle hard parse, Oracle shared pool, Oracle library cache, child cursor, version count, V$SQL_SHARED_CURSOR, ORA-04031, rolling invalidation, session cursor cache]
---

# REL-ORA-08 — Oracle: hard parse, shared pool, bind peeking và adaptive cursor sharing

> **Bài này dành cho ai?** Bạn đã đọc phần cursor và bind peeking ở REL-ORA-03 và muốn đi xuống một tầng: shared pool cấp phát và thu hồi thế nào, vì sao một câu SQL có hàng trăm child cursor, khi nào cursor bị vô hiệu, và ứng dụng Java góp phần vào tranh chấp parse ra sao.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Dựng trên [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] (SGA, PGA) và [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]] (optimizer, cursor).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Giữa "không parse", "softer soft parse", "soft parse" và "hard parse", mỗi mức bỏ qua được việc gì?
> 2. Vì sao cùng một văn bản SQL có thể có hàng trăm child cursor, và xem lý do ở đâu?
> 3. Thu thập statistics xong, cursor cũ còn chạy được bao lâu?
> 4. Một cursor bind-aware quyết định dùng lại child nào bằng phép so sánh gì?
> 5. `ORA-04031` nói gì về shared pool, và vì sao "tăng shared pool" đôi khi chỉ hoãn lỗi?
> 6. Ứng dụng đã dùng `PreparedStatement` mà vẫn parse hàng nghìn lần mỗi giây: vì đâu?

> [!summary] TL;DR (8 dòng)
> 1. Kế hoạch thực thi là tài sản **của cả instance**, nằm trong library cache; mỗi phiên chỉ giữ private SQL area trong PGA trỏ tới nó.
> 2. Tra cứu đi theo: hash văn bản → so từng ký tự (parent) → so môi trường (child). Trượt ở bước nào thì hard parse.
> 3. Đồng thời trên library cache được bảo vệ bằng **mutex**, lock và pin. Hard parse nhiều, hoặc một câu nóng bị parse lại, biến chúng thành hàng đợi.
> 4. Bộ nhớ shared pool cấp theo chunk, thu hồi theo LRU; có **reserved pool** cho cấp phát trên 5 KB.
> 5. `V$SQL_SHARED_CURSOR` cho biết vì sao child không được dùng chung: lệch bind metadata, lệch optimizer environment, selectivity khác, object khác schema…
> 6. `DBMS_STATS` mặc định dùng **rolling invalidation**; DDL mặc định vô hiệu ngay.
> 7. **Adaptive cursor sharing** gắn mỗi child bind-aware với khoảng selectivity, ngoài khoảng thì hard parse, plan trùng thì gộp.
> 8. Phía ứng dụng: bind, giữ statement cache, không đóng cursor rồi mở lại trong vòng lặp.

---

## 0. Ẩn dụ: thư viện công thức của một bếp lớn

Một bếp có một kệ công thức dùng chung. Đầu bếp nhận món thì tra kệ theo **tên món viết y hệt**. Có sẵn công thức hợp với bếp đang dùng (lò, đơn vị đo) thì làm ngay; chưa có thì phải ngồi soạn (hard parse), trong lúc soạn những người cần cùng món phải đợi. Kệ có hạn nên công thức lâu không ai dùng bị bỏ. Đổi nhà cung cấp nguyên liệu (statistics mới) thì công thức cũ bị dán nhãn "soạn lại", hoặc ngay lập tức, hoặc mỗi tờ một hạn để cả bếp không cùng dừng tay.

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bài theo tài liệu **Oracle AI Database 26ai**: *SQL Tuning Guide*, *Database Performance Tuning Guide*, *Concepts*, *Reference*. Danh sách cột `V$SQL_SHARED_CURSOR` lấy từ *Reference* **21c**, trang JDBC statement caching từ bản **12.2**.
> - Cấu trúc nội bộ library cache (handle, các heap con) không được tài liệu chính thức mô tả; phần nào nói tới đều đánh dấu ◇.

---

## 2. Shared pool chứa gì và thu hồi thế nào

Shared pool là vùng trong SGA chứa **library cache** (SQL, PL/SQL đã parse cùng các cấu trúc điều khiển), **data dictionary cache** (còn gọi *row cache* vì giữ dữ liệu dictionary theo hàng) và tuỳ cấu hình là server result cache. [M1][P1]

- **Cấp phát theo chunk.** Object lớn hơn 5 KB không cần một vùng liền nhau. [P1]
- **Thu hồi theo LRU** khi cần chỗ. [M1][P1] Cursor đang thực thi hoặc chưa fetch hết thì không bị đẩy; cursor mở mà lâu không dùng vẫn có thể bị đẩy và phải parse lại ở lần dùng kế. [T1]
- **Reserved pool** là phần dành cho cấp phát lớn hơn 5 KB, để phân mảnh không làm cạn vùng liền nhau. [M1] `SHARED_POOL_RESERVED_SIZE` mặc định 5% của `SHARED_POOL_SIZE`, không quá một nửa, khuyến nghị tối đa 10%; kích thước cấp phát tối thiểu mặc định dùng tới vùng này là 4.400 byte. [P1] (Hai tài liệu nêu hai ngưỡng khác nhau: 5 KB và 4.400 byte; xem Lưu ý trung thực.)
- **Ghim object.** `DBMS_SHARED_POOL.KEEP` giữ các package PL/SQL lớn, trigger, sequence khỏi bị đẩy, nên gọi sớm sau khi khởi động. [P1]
- `ALTER SYSTEM FLUSH SHARED_POOL` xoá toàn bộ nội dung. [M1]

Data dictionary cache là chỗ hard parse phải ghé để hỏi "bảng này có những cột nào, ai có quyền". Thiếu nó ở đó sinh **recursive SQL** xuống dictionary. ◇ Tài liệu đưa mốc tham khảo: tỷ lệ `GETMISSES/GETS` dưới 10–15%, tuỳ ứng dụng. [P1]

---

## 3. Tra cứu cursor và bốn mức chi phí

![[Database-Mastery/assets/dbm-rel-ora-08-duong-di-parse.svg]]

### 3.1 Shared pool check

1. Băm văn bản câu lệnh. Không có hash tương ứng thì hard parse.
2. Có hash thì so **từng ký tự**, kể cả khoảng trắng, hoa thường, comment. Lệch thì hard parse.
3. Khớp **parent cursor** thì xét từng **child cursor**: object được tham chiếu có phân giải về cùng object không, môi trường optimizer có giống không, bind metadata có vừa không. [T1]

Parent giữ văn bản; child giữ plan, bind, metadata object và môi trường optimizer. `V$SQLAREA` một dòng mỗi parent (cột `VERSION_COUNT` là số child), `V$SQL` một dòng mỗi child. [T1] Mỗi phiên đang chạy câu đó có một private SQL area trong PGA trỏ tới shared SQL area. [M1]

### 3.2 Bốn mức

| Mức | Khi nào | Việc còn phải làm | Nguồn |
|---|---|---|---|
| **Không parse** | Ứng dụng giữ statement mở và chỉ execute lại | Gửi giá trị bind, chạy | ◇ |
| **Softer soft parse** | Cursor nằm trong *session cursor cache* của phiên | Ít việc tra cứu hơn soft parse | [P1] cho cache; tên gọi ◇ |
| **Soft parse** | Có parent và child dùng được | Hash, so văn bản, kiểm tra child | [T1] |
| **Hard parse** | Không có gì dùng lại được | Kiểm tra cú pháp, ngữ nghĩa, quyền; tối ưu; sinh plan; cấp phát shared pool | [T1] |

**Session cursor cache** do `SESSION_CACHED_CURSORS` điều khiển, mặc định 50; một cursor được đưa vào cache sau khi đã bị đóng ba lần. [P1] Đo tỷ lệ trúng bằng `session cursor cache hits` chia `parse count (total)` trong `V$SESSTAT`. [P1] Nó làm lời gọi parse **rẻ hơn**, không làm nó biến mất.

### 3.3 Mutex, lock, pin

Ba cơ chế bảo vệ library cache, nhận ra qua wait event [R2]:

| Wait event | Ý nghĩa |
|---|---|
| `library cache: mutex X` | Mutex bảo vệ hash bucket (mỗi bucket chứa nhiều cursor); muốn đổi cấu trúc phải giữ độc quyền. Thường đi cùng hoạt động parse cao |
| `cursor: pin S wait on X` | Xin pin chia sẻ trên cursor mà phiên khác đang giữ độc quyền; `P2` chứa SID của bên giữ |
| `cursor: mutex S` / `cursor: mutex X` | Chờ mutex của cursor ở mode chia sẻ / độc quyền |
| `library cache lock` | Khoá *handle* của object, chặn client khác truy cập hoặc giữ phụ thuộc lâu |
| `library cache pin` | Sau khi có lock, ghim để nạp heap của object vào bộ nhớ trước khi đọc hay sửa |

Latch không cho phiên xếp hàng: latch vừa nhả thì ai xin trúng trước được, bên chờ quay vòng (spin) hoặc ngủ rồi xin lại. [O8] Mutex tương tự latch nhưng bảo vệ một object đơn lẻ. [O8] Việc mutex cũng quay vòng khi chờ là kiến thức nền ◇. Vì thế khi CPU đã bão hoà, tranh chấp có thể tự khuếch đại: phiên quay vòng ăn CPU, phiên đang giữ khó được lên CPU để nhả. ◇

---

## 4. Vì sao một câu SQL có nhiều child cursor

`V$SQL_SHARED_CURSOR` có một dòng cho mỗi child, gồm hàng chục cột `Y/N` cùng cột `REASON` (XML) giải thích vì sao không dùng chung được. [V1] Các cột gặp nhiều:

| Cột | Ý nghĩa | Thủ phạm thường gặp |
|---|---|---|
| `BIND_MISMATCH`, `BIND_LENGTH_UPGRADEABLE` | Bind metadata không khớp; cần buffer dài hơn bản đã dựng | Độ dài hoặc kiểu bind thay đổi giữa các lần gọi |
| `OPTIMIZER_MISMATCH`, `OPTIMIZER_MODE_MISMATCH` | Môi trường optimizer khác | `ALTER SESSION` khác nhau giữa các pool |
| `TRANSLATION_MISMATCH` | Tên bảng phân giải ra object khác | Mỗi schema (tenant) một bảng cùng tên |
| `LANGUAGE_MISMATCH` | NLS khác | Client khác locale |
| `BIND_EQUIV_FAILURE` | Selectivity của bind không khớp child hiện có | Adaptive cursor sharing |
| `ROLL_INVALID_MISMATCH` | Đã quá cửa sổ rolling invalidation | Thu thập statistics |
| `USE_FEEDBACK_STATS` | Ép hard parse để tối ưu lại với ước lượng đã sửa | Statistics feedback |
| `STB_OBJECT_MISMATCH` | Có SQL plan baseline, profile hoặc patch mới tạo | Can thiệp ổn định plan (REL-ORA-09) |

Nguồn: [V1] cho ý nghĩa cột; cột "thủ phạm" là suy luận của tôi.

**Bind metadata và độ dài.** Client khai báo buffer cho từng bind; buffer lớn hơn bản child đã dựng thì cần child mới. [V1] Tài liệu *SQL Tuning Guide* xác nhận lệch độ dài bind là một lý do không dùng chung. [T1] Các nấc độ dài cụ thể không có trong tài liệu chính thức tôi đọc; một thư trên danh sách oracle-l (Tanel Poder) nêu 32, 128, 1000, 2000 byte và lưu ý JDBC có thể đổi cỡ buffer theo độ dài giá trị. [X1] Số child tối đa theo tổ hợp vì thế tăng theo **tích** số nấc của các bind kiểu chuỗi: 3 bind, mỗi bind 3 nấc, có thể tới 27 child. ◇

**Trần số child.** Khi một parent có quá nhiều child, Oracle đánh dấu cả parent là lỗi thời và tạo parent mới. Ngưỡng do tham số ẩn `_cursor_obsolete_threshold` quy định; một blog bên thứ ba ghi mặc định 8192 từ 12.2 (trước đó 1024). [X2] Không đổi tham số ẩn khi chưa có chỉ đạo của Oracle Support.

---

## 5. Invalidation: khi cursor bị bắt parse lại

![[Database-Mastery/assets/dbm-rel-ora-08-invalidation.svg]]

**Vô hiệu tức thì** xảy ra khi `DBMS_STATS` chạy với `NO_INVALIDATE => FALSE`, hoặc DDL dùng kiểu vô hiệu tức thì (mặc định) đụng object được tham chiếu; `CURSOR_INVALIDATION = IMMEDIATE`. Lần chạy kế phải parse lại; `V$SQL.INVALIDATIONS` tăng. [T1]

**Rolling (deferred) invalidation** rải hard parse theo thời gian: mỗi cursor được gán một khoảng thời gian **ngẫu nhiên**, chỉ lần chạy sau khi hết khoảng đó mới hard parse. [T1]

- Là mặc định của `DBMS_STATS` (`NO_INVALIDATE => DBMS_STATS.AUTO_INVALIDATE`).
- Áp cho một số DDL khi viết `DEFERRED INVALIDATION` hoặc đặt `CURSOR_INVALIDATION = DEFERRED`, ví dụ `CREATE INDEX`, `DROP INDEX`, `ALTER INDEX … REBUILD`/`UNUSABLE`, `TRUNCATE` hay `ALTER TABLE` trên bảng partition.
- Parallel SQL bị đánh dấu thì parse lại ngay lần sau.
- `V$SQL.IS_ROLLING_INVALID = Y` nghĩa là đang chờ hard parse; `IS_ROLLING_REFRESH_INVALID = Y` nghĩa là chỉ cập nhật metadata, không biên dịch lại. [T1]

Hệ quả hay bị quên: sau khi thu thập statistics để chữa một plan tồi, plan cũ **vẫn có thể chạy tiếp**. Cần hiệu lực ngay cho một bảng thì gọi `DBMS_STATS` với `NO_INVALIDATE => FALSE` và chấp nhận đợt parse.

---

## 6. Bind peeking và adaptive cursor sharing ở mức cơ chế

REL-ORA-03 đã nêu năm bước của ACS. Phần này nói về **dữ liệu** mà quyết định dựa vào và biên của nó.

### 6.1 Ba view, ba loại dữ liệu

| View | Chứa gì |
|---|---|
| `V$SQL_CS_HISTOGRAM` | Phân bố số lần chạy trên histogram lịch sử thực thi **ba bucket** |
| `V$SQL_CS_STATISTICS` | Mẫu số hàng xử lý, buffer gets, CPU time dùng để quyết định bind-aware; `PEEKED = YES` nếu bộ bind đó đã dùng để dựng cursor |
| `V$SQL_CS_SELECTIVITY` | Khoảng selectivity (thấp, cao) theo từng predicate chứa bind |

Nguồn: [T1].

### 6.2 Vòng đời

- **Bind-sensitive:** optimizer đã peek để ước lượng cardinality, bind nằm trong điều kiện bằng hoặc khoảng. Không áp dụng cho bind kiểu collection, hoặc khi số bind vượt giới hạn nội bộ. [T1]
- **Bind-aware:** thống kê thực thi giữa các giá trị lệch đáng kể. Child đầu bị đánh dấu `IS_SHAREABLE = N`. [T1]
- **Chọn child:** quy bind thành selectivity, so với các khoảng đã lưu. Trong khoảng thì soft parse; ngoài thì hard parse. [T1]
- **Gộp:** child mới ra plan trùng child cũ thì gộp, khoảng được nới. [T1]

![[Database-Mastery/assets/dbm-rel-ora-08-acs-khoang-selectivity.svg]]

Ví dụ của tài liệu cho thấy trạng thái ổn định: 12 giá trị bind, mỗi giá trị chạy hai lần, chỉ sinh 5 hard parse và thêm 2 plan. [T1] Số parse không tăng tuyến tính theo số giá trị.

### 6.3 Ép sớm bằng hint

Hint `BIND_AWARE` bật bind-aware từ lần chạy đầu, chỉ có tác dụng khi các điều kiện khác thoả (bind trong `WHERE`, cột có statistics phù hợp như histogram). [B1] Cái giá được nêu: thêm bộ nhớ cursor, thêm việc tính selectivity ở mỗi soft parse, có thể thêm hard parse vô ích, nhiều child hơn gây tranh chấp. [B1] Chỉ dùng cho câu đã biết chắc cần nhiều plan.

### 6.4 So với PostgreSQL ◇

PostgreSQL lập plan trong từng backend; prepared statement vài lần đầu dùng *custom plan* theo giá trị thật, rồi so chi phí để có thể chuyển sang *generic plan*. Nó không có khoảng selectivity, không có plan chia sẻ, nên cũng không có tranh chấp library cache, version count hay bão invalidation toàn instance.

---

## 7. Phía ứng dụng Java

Oracle JDBC có **implicit statement caching**: khi `close()`, `PreparedStatement` được giữ lại cùng cursor; `prepareStatement` với đúng chuỗi SQL, cùng loại statement và cùng kiểu result set sẽ lấy lại. Cache theo từng connection, thay thế theo LRU; `setStatementCacheSize` đặt kích thước, dùng chung cho implicit và explicit caching. [J1]

```java
OracleConnection ora = conn.unwrap(OracleConnection.class);
ora.setImplicitStatementCachingEnabled(true);   // API trên connection ◇
ora.setStatementCacheSize(50);                  // [J1]
```

Trang 12.2 minh hoạ bật qua `OracleDataSource.setImplicitCachingEnabled(true)` và **phải đặt cỡ cache cho từng connection**. [J1] Với pool bên ngoài (ví dụ HikariCP), đường thường dùng là property `oracle.jdbc.implicitStatementCacheSize`. ◇

Hai điểm cần cân khi đặt cỡ: mỗi statement trong cache giữ một cursor mở, tính vào `OPEN_CURSORS` của phiên ◇; và số câu khác nhau (`IN` list độ dài thay đổi, SQL sinh động) lớn hơn cỡ cache thì cache chỉ quay vòng.

---

## 8. Những vấn đề hóc búa

### 8.1 Bão hard parse vì literal

**Hiện tượng.** CPU cao, thêm session thì thông lượng giảm, `library cache: mutex X` nổi lên.
**Cơ chế.** Mỗi literal khác nhau là một parent mới: một hard parse, một lần cấp phát, một mục nữa đẩy mục khác ra theo LRU. [T1] Cursor hữu ích bị đẩy theo, nên cả câu viết đúng cũng phải parse lại.
**Đo.** `V$SESS_TIME_MODEL`: tỷ trọng `hard parse elapsed time` trong `DB time`; thống kê `parse count (hard)`. [R3] Tìm họ câu chỉ khác literal bằng `FORCE_MATCHING_SIGNATURE`, chữ ký dùng khi `CURSOR_SHARING = FORCE` [V2]:

```sql
SELECT force_matching_signature, COUNT(*) AS n, MIN(sql_id) AS vi_du
FROM   v$sql
WHERE  force_matching_signature <> 0
GROUP  BY force_matching_signature
HAVING COUNT(*) > 100
ORDER  BY n DESC;
```

**Xử lý.** Bind ở nguồn. `CURSOR_SHARING = FORCE` chỉ là tạm. Với cột có rất ít giá trị phân biệt và lệch mạnh (cờ trạng thái), giữ literal **cố định trong code** là hợp lệ: số câu hữu hạn, mỗi câu một plan đúng. ◇
**Giới hạn.** `FORCE` không giảm số parse call và không chống SQL injection. [T1]

### 8.2 Version count bùng nổ

**Hiện tượng.** Một `SQL_ID` có hàng trăm, hàng nghìn child; `cursor: mutex S`, `library cache lock` tăng dù chỉ có một câu nóng.
**Cơ chế.** Mỗi parse phải duyệt danh sách child để tìm cái khớp; danh sách càng dài, mutex giữ càng lâu. ◇
**Đo.** `SELECT sql_id, version_count FROM v$sqlarea ORDER BY version_count DESC FETCH FIRST 10 ROWS ONLY;` rồi đọc `V$SQL_SHARED_CURSOR` của `sql_id` đó, đếm cột nào bằng `Y`. [V1]
**Xử lý theo nguyên nhân.** Bind length: khai báo độ dài nhất quán (luôn `setString` với cùng kiểu cột, không trộn `setNString`/`setString`) ◇. Translation mismatch ở hệ nhiều schema: chấp nhận, hoặc chèn comment tenant để tách parent nếu số tenant nhỏ ◇. Optimizer mismatch: thống nhất cài đặt phiên giữa các pool.

### 8.3 Bão invalidation

**Hiện tượng.** Ngay sau job đêm hay một lệnh DDL trong giờ, mọi phiên đứng ở `library cache lock` hoặc `cursor: pin S wait on X` vài chục giây.
**Cơ chế.** Cursor nóng bị vô hiệu tức thì; một phiên hard parse giữ độc quyền, các phiên còn lại chờ đúng cursor đó. [R2][T1]
**Đo.** `V$SQL.INVALIDATIONS`, `V$LIBRARYCACHE` cột `RELOADS` và `INVALIDATIONS`. [P1]
**Xử lý.** Giữ `AUTO_INVALIDATE` cho job thống kê; DDL trên bảng nóng viết `DEFERRED INVALIDATION` khi loại DDL hỗ trợ; không chạy `GRANT`/`REVOKE`, `COMMENT`, DDL giữa giờ cao điểm ◇.
**Giới hạn.** DDL đổi cấu trúc cột không thể hoãn: plan cũ không còn hợp lệ. ◇

### 8.4 ORA-04031

**Hiện tượng.** `unable to allocate … bytes of shared memory`, thường ở câu đang hard parse hoặc khi nạp package.
**Cơ chế.** Cần cấp phát mà shared pool không đáp ứng được: thiếu tổng dung lượng, hoặc còn nhiều mảnh nhỏ nhưng không đủ mảnh theo yêu cầu. [E1] (phần phân mảnh ◇)
**Đo.** `V$SGASTAT` (dòng `free memory` của shared pool); `V$SHARED_POOL_RESERVED` với mục tiêu `REQUEST_FAILURES` bằng 0 hoặc không tăng; `failed parse (out of shared memory) elapsed time` trong time model. [P1][R3]
**Xử lý.** Theo trang lỗi: ghim package lớn, giảm nhu cầu bộ nhớ chia sẻ, hoặc tăng `SHARED_POOL_SIZE`, `SHARED_POOL_RESERVED_SIZE`. [E1] Khi dùng `SGA_TARGET`, tăng tham số đó. [E1]
**Vì sao tăng pool có thể chỉ hoãn lỗi.** Nếu gốc là literal hoặc version count, nhu cầu tăng không giới hạn; pool lớn hơn chỉ chứa thêm rác trước khi đầy. Chữa nguồn sinh cursor trước.

### 8.5 Plan bấp bênh dù đã có ACS

**Hiện tượng.** Sau restart, flush hoặc invalidation, người dùng giá trị hiếm lại chậm vài lần rồi tự nhanh.
**Cơ chế.** Trạng thái ACS sống cùng cursor trong shared pool; cursor mất thì việc "học" bắt đầu lại, và luôn cần ít nhất một lần chạy tồi. ◇ ACS còn phụ thuộc histogram. [B1]
**Đo.** `V$SQL` theo `sql_id`: `is_bind_sensitive`, `is_bind_aware`, `is_shareable`, `plan_hash_value`, `buffer_gets/executions`. [T1]
**Xử lý.** Hai văn bản SQL cho hai lớp giá trị; hint `BIND_AWARE` [B1]; hoặc SQL plan baseline nhiều plan (REL-ORA-09). Với batch hay báo cáo chạy thưa, literal là lựa chọn tốt: thời gian tối ưu không đáng kể so với thời gian chạy.

### 8.6 Bão soft parse và rò cursor từ ứng dụng

**Hiện tượng.** `parse count (hard)` thấp nhưng `parse count (total)` gần bằng `execute count`; hoặc `ORA-01000: maximum open cursors exceeded`.
**Cơ chế.** Mở rồi đóng statement cho mỗi lần execute: mỗi lần vẫn là một parse call, vẫn đụng mutex nếu không trúng session cursor cache. Ngược lại, không đóng statement thì cursor tích dần tới `OPEN_CURSORS`. ◇
**Đo.** Tỷ số `parse count (total)` / `execute count` trong `V$SYSSTAT` ◇; `opened cursors current` theo phiên; `V$OPEN_CURSOR` để thấy câu nào bị mở nhiều bản ◇.
**Xử lý.** `try-with-resources` cho mọi statement, bật statement cache; đưa `prepareStatement` ra ngoài vòng lặp và dùng batch. Đừng tăng `OPEN_CURSORS` để che một chỗ rò.

---

## 9. Phòng thí nghiệm

> [!warning] Các lab dưới đây CHƯA được chạy
> Không có Oracle trong môi trường viết bài. Kết quả là **kỳ vọng theo tài liệu**. Cần quyền đọc các view `V$`; chỉ chạy `FLUSH` trên database thử nghiệm.

**Lab 1 — Literal so với bind.**

```sql
CREATE TABLE p (id NUMBER PRIMARY KEY, v VARCHAR2(100));
INSERT INTO p SELECT level, 'x' FROM dual CONNECT BY level <= 10000; COMMIT;
SELECT name, value FROM v$mystat JOIN v$statname USING (statistic#)
WHERE  name IN ('parse count (total)', 'parse count (hard)');
DECLARE n NUMBER;
BEGIN
  FOR i IN 1..5000 LOOP
    EXECUTE IMMEDIATE 'SELECT /* lit */ COUNT(*) FROM p WHERE id = ' || i INTO n;
  END LOOP;
END;
/
-- đo lại; rồi lặp với:  EXECUTE IMMEDIATE '... WHERE id = :1' INTO n USING i;
SELECT COUNT(*) FROM v$sql WHERE sql_text LIKE 'SELECT /* lit */%';
```

Kỳ vọng: bản literal tăng `parse count (hard)` cỡ 5000 và để lại hàng nghìn parent; bản bind tăng vài đơn vị.

**Lab 2 — Child do môi trường optimizer.**

```sql
ALTER SESSION SET optimizer_mode = all_rows;
SELECT /* env */ COUNT(*) FROM p;
ALTER SESSION SET optimizer_mode = first_rows_1;
SELECT /* env */ COUNT(*) FROM p;
SELECT c.child_number, c.optimizer_mode_mismatch, c.optimizer_mismatch
FROM   v$sql_shared_cursor c JOIN v$sql s
       ON s.sql_id = c.sql_id AND s.child_number = c.child_number
WHERE  s.sql_text LIKE 'SELECT /* env */%';
```

Kỳ vọng: hai child, child thứ hai có cột mismatch bằng `Y`.

**Lab 3 — Rolling so với tức thì.**

```sql
SELECT /* inv */ COUNT(*) FROM p;
EXEC DBMS_STATS.GATHER_TABLE_STATS(user, 'P')
SELECT /* inv */ COUNT(*) FROM p;
SELECT child_number, invalidations, is_rolling_invalid FROM v$sql WHERE sql_text LIKE 'SELECT /* inv */%';
EXEC DBMS_STATS.GATHER_TABLE_STATS(user, 'P', no_invalidate => FALSE)
SELECT /* inv */ COUNT(*) FROM p;
SELECT child_number, invalidations, loads FROM v$sql WHERE sql_text LIKE 'SELECT /* inv */%';
```

Kỳ vọng: sau lần gather đầu cursor được đánh dấu chờ; sau lần thứ hai `INVALIDATIONS` tăng ngay. (Lần gather đầu có thể không đánh dấu nếu statistics không đổi ◇.)

**Lab 4 — Theo dõi ACS.** Dùng bảng lệch ở Lab 5 của REL-ORA-03, thêm:

```sql
SELECT child_number, predicate, low, high FROM v$sql_cs_selectivity WHERE sql_id = :id;
SELECT child_number, bucket_id, count FROM v$sql_cs_histogram WHERE sql_id = :id;
```

Kỳ vọng: khi cursor thành bind-aware, mỗi child có một khoảng `low`–`high`; chạy thêm giá trị mới làm khoảng nới rộng nếu plan trùng.

---

## 10. Hiểu lầm thường gặp

> [!question]- "Soft parse miễn phí"
> Nó vẫn băm, tra cache, lấy mutex. Ở tần suất cao đây là điểm tranh chấp thật; mức rẻ nhất là không gửi parse call.

> [!question]- "Flush shared pool chữa được chậm"
> Nó xoá mọi thứ [M1], đổi một plan tồi lấy một đợt hard parse toàn hệ thống và làm mất trạng thái ACS. Cần bỏ một cursor thì có `DBMS_SHARED_POOL.PURGE` ◇.

> [!question]- "Đã gather statistics thì câu lệnh dùng ngay"
> Mặc định là rolling invalidation, cursor cũ có thể sống thêm một khoảng ngẫu nhiên. [T1]

> [!question]- "Nhiều child cursor nghĩa là lỗi"
> Vài child do ACS là đúng thiết kế. Đáng lo là số child tăng không dừng.

> [!question]- "Dùng `PreparedStatement` là hết parse"
> Chỉ khi statement được giữ lại hoặc cache ở driver. Đóng mà không cache thì lần sau vẫn là parse call.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Hai câu `select * from t where id=:1` và `SELECT * FROM t WHERE id=:1` có chung parent không?
> Không. So khớp theo từng ký tự, kể cả hoa thường. Chúng là hai parent.

> [!question]- Câu 2. Cùng parent, hai schema có bảng `t` riêng. Có mấy child, lý do ghi ở cột nào?
> Ít nhất hai child; `TRANSLATION_MISMATCH = Y`.

> [!question]- Câu 3. Cursor bind-aware có child A khoảng hẹp dùng index. Bind mới ngoài khoảng cho ra lại plan index. Chuyện gì xảy ra?
> Một hard parse, sau đó gộp: khoảng được nới, child cũ thành không dùng chung.

> [!question]- Câu 4. `ORA-04031` xuất hiện hằng tuần dù đã tăng shared pool gấp đôi. Kiểm tra gì?
> Nguồn sinh cursor (literal qua `force_matching_signature`, `VERSION_COUNT` cao), `V$SHARED_POOL_RESERVED`, và package lớn chưa được ghim.

> [!question]- Câu 5. Vì sao `DEFERRED` invalidation là đánh đổi chứ không phải miễn phí?
> Trong cửa sổ hoãn, cursor chạy plan dựng từ thông tin cũ; bù lại tránh đợt parse đồng loạt.

---

## 12. Checklist

- [ ] Đo được `parse count (hard)`, `parse count (total)`, `execute count` và tỷ trọng parse trong `DB time`.
- [ ] Không có SQL nối literal từ dữ liệu người dùng.
- [ ] Driver bật statement cache, cỡ đủ cho tập câu nóng và nằm trong `OPEN_CURSORS`.
- [ ] Theo dõi các `SQL_ID` có `VERSION_COUNT` cao nhất.
- [ ] Job thống kê giữ `AUTO_INVALIDATE`; biết khi nào cố ý dùng `NO_INVALIDATE => FALSE`.
- [ ] DDL trên bảng nóng có cửa sổ bảo trì hoặc dùng deferred invalidation.
- [ ] Không dùng flush shared pool như biện pháp vận hành thường xuyên.

---

## 🔗 Chuỗi tri thức liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]]. Bài kế REL-ORA-09 bàn cách giữ plan ổn định.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Thành phần shared pool, row cache, LRU, reserved pool trên 5 KB, private/shared SQL area, flush | M1 |
| Cấp phát chunk; `SHARED_POOL_RESERVED_SIZE`; 4.400 byte; `KEEP`; `SESSION_CACHED_CURSORS` 50 và ba lần đóng; các view đo; mốc dictionary miss | P1 |
| Shared pool check; parent/child; lý do không dùng chung; vòng đời shared SQL area; invalidation tức thì và rolling; ACS, ba view, ví dụ 12 giá trị | T1 |
| Ý nghĩa cột `V$SQL_SHARED_CURSOR` | V1 |
| Mô tả wait event mutex, lock, pin | R2 |
| Latch không xếp hàng, spin/sleep; mutex bảo vệ một object | O8 |
| `FORCE_MATCHING_SIGNATURE` | V2 |
| Cây thống kê parse trong time model | R3 |
| Nguyên nhân và hành động của ORA-04031 | E1 |
| Hint `BIND_AWARE` và chi phí | B1 |
| Implicit statement caching JDBC | J1 |
| Các nấc độ dài bind | X1 (bên thứ ba) |
| `_cursor_obsolete_threshold` | X2 (bên thứ ba) |

### Danh mục nguồn

- **T1** — SQL Tuning Guide 26ai, *Improving Real-World Performance Through Cursor Sharing*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/improving-rwp-cursor-sharing.html
- **P1** — Database Performance Tuning Guide 26ai, *Tuning the Shared Pool and Large Pool*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgdba/tuning-shared-pool-and-large-pool.html
- **M1** — Concepts 26ai, *Memory Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/memory-architecture.html
- **O8** — Concepts, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **V1** — Database Reference 21c, `V$SQL_SHARED_CURSOR`: https://docs.oracle.com/en/database/oracle/oracle-database/21/refrn/V-SQL_SHARED_CURSOR.html
- **V2** — Database Reference 26ai, `V$SQL`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/V-SQL.html
- **R2** — Reference, *Descriptions of Wait Events*: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html
- **R3** — Reference, `V$SESS_TIME_MODEL`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/V-SESS_TIME_MODEL.html
- **E1** — Error Help, ORA-04031: https://docs.oracle.com/en/error-help/db/ora-04031/
- **B1** — Oracle Optimizer blog, *How do I force a query to use bind-aware cursor sharing*: https://blogs.oracle.com/optimizer/how-do-i-force-a-query-to-use-bind-aware-cursor-sharing
- **J1** — JDBC Developer's Guide 12.2, *Statement and Result Set Caching*: https://docs.oracle.com/en/database/oracle/oracle-database/12.2/jjdbc/statement-and-resultset-caching.html
- **X1** — oracle-l, Tanel Poder (2010): https://www.orafaq.com/maillist/oracle-l/2010/07/12/0066.htm
- **X2** — Blog bên thứ ba về `_cursor_obsolete_threshold`: https://oraclequest1.blogspot.com/2022/03/cursorobseletethreshold-oracle-database.html

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Mọi mục đánh dấu ◇ là kiến thức nền chưa đối chiếu: recursive SQL; tên "softer soft parse"; việc mutex quay vòng và vòng khuếch đại khi CPU bão hoà; tính tổ hợp số child; gợi ý literal cố định, comment tách tenant; `setNString`; API `setImplicitStatementCachingEnabled`, property `oracle.jdbc.implicitStatementCacheSize`; quan hệ với `OPEN_CURSORS`; `V$OPEN_CURSOR`; `DBMS_SHARED_POOL.PURGE`; so sánh PostgreSQL. (3) Concepts nói reserved pool dành cho cấp phát trên 5 KB, còn Performance Tuning Guide nêu kích thước tối thiểu mặc định 4.400 byte; tôi ghi cả hai. (4) Trang Concepts và trang wait event chỉ đọc được một phần; `latch: shared pool` không nằm trong phần đã đọc. (5) Ví dụ số trong hình ACS là minh hoạ, không phải số đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Optimizer và thực thi truy vấn|Optimizer và thực thi truy vấn]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-15-Oracle-Optimizer-Chuyen-Sau-Query-Transformation-Thong-Ke-Join|REL-ORA-15 Optimizer chuyên sâu: query transformation, thống kê, join]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09 Oracle: ổn định kế hoạch với SPM, SQL profile, SQL patch và adaptive plan]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
