---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, stored-procedure, trigger, event, view, transaction]
aliases: [MySQL stored procedure, MySQL trigger, MySQL view merge, event scheduler]
---

# REL-MY-14 — Procedure, function, trigger, event, view

> **Bài này dành cho ai?** Bạn quen PL/pgSQL và cần biết logic trong MySQL khác ở ranh giới giao dịch, replication và kế hoạch thực thi ra sao.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `CALL` có nguyên tử không?
> 2. Vì sao một function trong `SELECT` có thể làm câu truy vấn chậm hơn 10 lần?
> 3. `DETERMINISTIC` đổi gì trong kế hoạch và ai kiểm lời khai đó?
> 4. Trigger nào không chạy dù hàng bị xoá?
> 5. Event làm gì trên replica và sau failover?
> 6. View nào được trộn vào câu ngoài, view nào bị vật chất hoá?

> [!summary] TL;DR
> 1. Stored program chạy trong thread của session, từng câu lệnh một; **không tự tạo giao dịch**.
> 2. Function và trigger chạy **theo từng hàng**; chi phí gọi cộng dồn.
> 3. Khai `DETERMINISTIC` cho phép optimizer tính một lần; server không kiểm lời khai.
> 4. Cascade của foreign key **không** kích hoạt trigger.
> 5. Event tạo trên source bị vô hiệu trên replica; failover phải bật tay.
> 6. View đơn giản được `MERGE`; view phức tạp thành bảng tạm, có hoặc không đẩy được điều kiện.

---

## 0. Ẩn dụ: quy trình dán sẵn trong kho

Procedure là tờ hướng dẫn dán trong kho: nhân viên làm từng bước, bước nào xong là xong, trừ khi tờ giấy ghi rõ "gom lại, hỏng thì trả hết". Trigger là chuông tự reo mỗi khi **một** món đi qua cửa. View là một nhãn đặt cho một câu hỏi, không phải một cái kệ chứa sẵn đáp án.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Theo tài liệu 8.4 LTS. Lab: **MySQL 8.0.46**, máy ảo 2 vCPU, bảng `t(id PK, v INT, KEY(v))` 200 000 hàng, `v = id % 1000`. Số thời gian chỉ để so tương đối. Replication của event chưa chạy.

---

## 2. Cơ chế thực thi

| Loại | Gọi bằng | Được mở/đóng giao dịch | Dynamic SQL | Ngữ cảnh quyền |
|---|---|---|---|---|
| Procedure | `CALL` | có | có | definer hoặc invoker |
| Function | trong biểu thức | không | không | definer hoặc invoker |
| Trigger | theo DML, mỗi hàng | không | không | definer |
| Event | theo lịch | có | có ◇ | definer |

Function và trigger không được chạy lệnh commit/rollback tường minh hay ngầm; function không đệ quy được; cả hai không dùng `PREPARE`. [S1] Phần quyền definer ở REL-MY-12.

Mỗi câu lệnh dùng một ảnh chụp các routine và trigger hiện có, không thấy thay đổi giữa chừng của session khác. Cache trigger **không** phát hiện metadata của bảng được dùng đã đổi, nên trigger có thể chạy với định nghĩa cũ. [S1] `stored_program_cache` trên lab là 256.

`sql_mode` được **chụp lại lúc tạo** object. Đã chạy: tạo procedure khi `sql_mode=''`, gọi từ session strict, chèn `'abcdef'` vào `VARCHAR(3)` vẫn thành công và cắt còn `abc` kèm warning 1265. `information_schema.routines.sql_mode` cho thấy giá trị đã ghim.

---

## 3. Giao dịch và xử lý lỗi

![[Database-Mastery/assets/dbm-rel-my-14-ranh-gioi-giao-dich.svg]]

Với `autocommit=1`, mỗi câu lệnh trong procedure là một giao dịch. Muốn nguyên tử phải tự `START TRANSACTION` và khai handler:

```sql
CREATE PROCEDURE move_ok(amt INT)
BEGIN
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
  START TRANSACTION;
  UPDATE acc SET bal = bal + amt WHERE id = 2;
  UPDATE acc SET bal = bal - amt WHERE id = 1;
  COMMIT;
END
```

Lưu ý `START TRANSACTION` **commit ngầm** giao dịch đang mở; DDL cũng vậy. [S2] Trong stored program, `BEGIN` là mở khối, không phải mở giao dịch. [S1]

So với PostgreSQL: function PL/pgSQL chạy trọn trong giao dịch của câu gọi, lỗi làm huỷ cả giao dịch nếu không bắt ◇. Người chuyển sang MySQL dễ tin `CALL` cũng thế.

---

## 4. Binlog

Binlog bật mặc định. [S3] Theo `ROW`, server ghi thay đổi hàng do routine gây ra, không ghi `CALL`; câu `CREATE`/`DROP` stored program luôn ghi dạng statement. Theo `STATEMENT`, routine không tất định làm replica lệch. [S3]

Tạo function khi binlog bật đòi khai một trong `DETERMINISTIC`, `NO SQL`, `READS SQL DATA`, nếu không lỗi 1418. `log_bin_trust_function_creators=1` bỏ yêu cầu này (và yêu cầu quyền cao). [S3] MySQL **không kiểm** lời khai `DETERMINISTIC`. [S3]

---

## 5. Trigger

Trigger chạy `BEFORE` hoặc `AFTER`, một lần cho **mỗi hàng**; chỉ `BEFORE` sửa được `NEW`. Lỗi trong trigger làm hỏng cả câu lệnh; bảng transactional được rollback phần của câu đó. Nhiều trigger cùng loại chạy theo thứ tự tạo, đổi bằng `FOLLOWS`/`PRECEDES`. [S4]

---

## 6. Event

Event scheduler là một thread riêng; `event_scheduler` mặc định `ON`. [S5] Trên replica, event nhận từ source được đặt `REPLICA_SIDE_DISABLED` bất kể khai báo. [S6]

---

## 7. View

View là câu truy vấn được đặt tên. Hai thuật toán [S7]:

- `MERGE`: trộn định nghĩa view vào câu ngoài; index bảng gốc dùng bình thường.
- `TEMPTABLE`: vật chất hoá kết quả vào bảng tạm rồi mới chạy câu ngoài; view không cập nhật được.

`UNDEFINED` (mặc định) thích `MERGE` khi được; `DISTINCT`, `LIMIT` và các cấu trúc tương tự ngăn trộn. [S7] MySQL không có materialized view; muốn lưu sẵn phải tự duy trì bảng tổng hợp.

![[Database-Mastery/assets/dbm-rel-my-14-view.svg]]

**Đo** (đã chạy, `EXPLAIN ANALYZE`, lọc `v = 7`):

| Đối tượng | Kế hoạch |
|---|---|
| View lọc `v < 500` | lookup trên index `v`, 200 hàng |
| View `ALGORITHM=TEMPTABLE` của `t` | lookup trên `v` **bên trong**, vật chất hoá 200 hàng |
| Subquery `GROUP BY v ... LIMIT 100000` | quét 200 000 entry, vật chất hoá 1 000 nhóm, rồi lấy 1 |

Dòng 2 cho thấy `TEMPTABLE` không đồng nghĩa với vật chất hoá toàn bộ: optimizer đẩy điều kiện vào trong khi ngữ nghĩa cho phép. `LIMIT` chặn việc đẩy vì lọc trước hay sau sẽ cho kết quả khác.

---

## 8. Những vấn đề hóc búa

### 8.1 Procedure hỏng giữa chừng để lại dữ liệu nửa vời

**Hiện tượng.** Tổng số dư tăng lên sau một lần gọi lỗi.

**Nguyên nhân.** Autocommit (mục 3). Lỗi chỉ rollback câu lệnh đang chạy.

**Đo** (đã chạy): `acc` = (100, 0), cột `bal` có `CHECK (bal >= 0)`. `move_bad(500)` cộng trước trừ sau: lỗi 3819, bảng còn (100, **500**). `move_ok(500)`: cùng lỗi, bảng giữ (100, 0).

**Cách hệ thống xử lý và giới hạn.** MySQL chỉ bảo đảm nguyên tử ở mức câu lệnh trừ khi bạn mở giao dịch. Một số lỗi như deadlock rollback cả giao dịch (REL-MY-03), lỗi khác thì không.

**Phát hiện.** Rà routine có hơn một DML mà thiếu `START TRANSACTION`/handler; job đối soát bất biến.

**Xử lý.** Chọn một nơi sở hữu giao dịch: hoặc ứng dụng (routine không commit), hoặc procedure (ứng dụng không mở giao dịch). Trộn hai cách thì `START TRANSACTION` bên trong commit ngầm việc của bên gọi.

> [!question]- Hiểu lầm: "`EXIT HANDLER` tự rollback"
> Handler chỉ chạy đoạn bạn viết. Không có `ROLLBACK` thì không rollback.

> [!question]- Tự kiểm: vì sao cần `RESIGNAL`?
> Không có nó, client nhận kết quả như thành công.

### 8.2 Function chạy theo từng hàng

**Hiện tượng.** Gói một phép tính vào function cho gọn, báo cáo chậm hẳn.

**Nguyên nhân.** Mỗi lần gọi phải dựng ngữ cảnh thực thi và thông dịch thân hàm; không được inline ◇.

**Đo** (đã chạy, 200 000 hàng): `SUM(v+1)` mất 18–19 ms; `SUM(f_d(v))` với `f_d` chỉ `RETURN x+1` mất 218–220 ms, hơn khoảng 11 lần, khoảng 1 µs mỗi lần gọi.

**Giới hạn.** Không có cơ chế inline kiểu SQL function của PostgreSQL ◇.

**Phát hiện.** `performance_schema` cho routine (`events_statements_summary_by_program`) ◇; so `EXPLAIN ANALYZE` có và không có hàm.

**Xử lý.** Viết biểu thức trực tiếp, dùng generated column, hoặc tính ở ứng dụng.

> [!question]- Tự kiểm: function đọc bảng gọi trên 10 000 hàng là mẫu gì?
> N+1 nằm trong server: 10 000 truy vấn con, không optimizer nào gộp thành join.

### 8.3 Thiếu `DETERMINISTIC` làm mất index

**Hiện tượng.** `WHERE v = f(5)` quét cả index.

**Nguyên nhân.** Hàm không tất định phải được tính lại cho từng hàng, nên giá trị không là hằng để dò cây.

**Đo** (đã chạy):

| Khai báo | Kế hoạch | `rows` ước lượng |
|---|---|---|
| không `DETERMINISTIC` | index scan + filter `t.v = f_nd(5)` | 200 376 |
| `DETERMINISTIC` | covering lookup `v = f_d(5)`, giá trị được `<cache>` | 202 |

Với `f_nd`, `Handler_read_next` = 200 000 để trả 200 hàng.

**Giới hạn.** Khai gian thì optimizer và replication statement-based cho kết quả sai mà không báo lỗi. [S3]

**Xử lý.** Khai đúng; hàm dùng `NOW()`, `RAND()`, `UUID()` hay đọc bảng thay đổi được thì đừng khai `DETERMINISTIC`, hãy tính giá trị ra biến trước.

> [!question]- Tự kiểm: cách né mà không phụ thuộc khai báo?
> `SET @k = f(5); SELECT ... WHERE v = @k;`

### 8.4 Trigger không chạy, hoặc chạy quá đắt

**Hiện tượng.** Bảng audit thiếu bản ghi xoá; nạp lô chậm gấp ba.

**Nguyên nhân.** Cascade của foreign key được InnoDB làm trực tiếp, không kích hoạt trigger. [S8] Còn trigger per-row thêm một lần ghi cho mỗi hàng.

**Đo** (đã chạy): trigger `AFTER DELETE` trên bảng con. Xoá trực tiếp hàng con 10: audit có `del 10`. Xoá hàng cha của hàng con 20: hàng con biến mất, audit **không** có gì. `INSERT ... SELECT` 200 000 hàng: 0,70 s không trigger, 2,09 s có trigger ghi log một hàng mỗi hàng.

**Giới hạn.** Không có statement-level trigger hay transition table như PostgreSQL ◇.

**Phát hiện.** `information_schema.TRIGGERS` giao với các foreign key có `ON DELETE/UPDATE CASCADE`.

**Xử lý.** Audit đầy đủ thì dùng CDC từ binlog (nó thấy thay đổi hàng ở tầng engine, nhưng cascade cũng cần kiểm: InnoDB không ghi riêng hàng cascade vào binlog ◇), hoặc bỏ cascade và xoá tường minh. Nạp lô thì cân nhắc ghi log theo tập sau khi nạp.

> [!question]- Tự kiểm: vì sao không nên tắt trigger bằng cách `DROP` lúc nạp lô trên hệ đang chạy?
> Các giao dịch khác ghi trong khoảng đó cũng mất audit; MySQL không có tắt trigger theo session sẵn có ◇.

### 8.5 Event biến mất sau failover

**Hiện tượng.** Đổi primary, job dọn dữ liệu ngừng chạy, không lỗi nào.

**Nguyên nhân.** Event trên replica ở trạng thái `REPLICA_SIDE_DISABLED`. [S6]

**Cách hệ thống xử lý và giới hạn.** Không tự bật khi promote.

**Phát hiện.** `SELECT event_schema, event_name, status, last_executed FROM information_schema.EVENTS;`

**Xử lý.** Đưa `ALTER EVENT ... ENABLE` vào runbook failover, và `DISABLE` trên primary cũ khi nó quay lại làm replica [S6]; hoặc đặt lịch ở bộ lập lịch ngoài. Event chạy chồng nhau khi lần trước chưa xong thì khoá bằng `GET_LOCK` (mục 9).

> [!question]- Tự kiểm: event có chạy hai nơi được không?
> Được, nếu primary cũ sống lại với event vẫn bật.

### 8.6 View lồng view che mất kế hoạch

**Hiện tượng.** `SELECT ... FROM v3 WHERE id = ?` chậm; `v3` dựng trên `v2` dựng trên `v1`.

**Nguyên nhân.** Một tầng không trộn được (mục 7) tạo bảng tạm; điều kiện không đẩy qua được thì tầng dưới tính toàn bộ.

**Phát hiện.** Dòng `Materialize` trong `EXPLAIN FORMAT=TREE`, và `actual rows` lớn hơn nhiều so với kết quả.

**Xử lý.** Phẳng hoá view ở đường nóng; tránh `LIMIT`, `ORDER BY` thừa trong định nghĩa view.

> [!question]- Hiểu lầm: "View giúp cache kết quả"
> Không. Mỗi lần truy vấn view là một lần tính lại.

---

## 9. Mẫu hoàn chỉnh: job dọn dữ liệu bằng event

Mẫu dưới gộp các bài học ở trên: xoá theo lô nhỏ, mỗi lô tự commit, có khoá chống chạy chồng, có ghi vết cả khi lỗi.

```sql
CREATE PROCEDURE purge_logs()
main: BEGIN
  DECLARE n, total INT DEFAULT 0;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN
    GET DIAGNOSTICS CONDITION 1 @m = MESSAGE_TEXT;
    ROLLBACK;
    INSERT INTO job_run VALUES (NOW(3), -1, LEFT(@m,100));
    DO RELEASE_LOCK('purge_logs');
    RESIGNAL;
  END;
  IF GET_LOCK('purge_logs',0) <> 1 THEN LEAVE main; END IF;
  REPEAT
    DELETE FROM logs WHERE created_at < NOW() - INTERVAL 30 DAY
    ORDER BY created_at LIMIT 5000;
    SET n = ROW_COUNT(); SET total = total + n;
  UNTIL n = 0 END REPEAT;
  INSERT INTO job_run VALUES (NOW(3), total, 'ok');
  DO RELEASE_LOCK('purge_logs');
END

CREATE EVENT ev_purge ON SCHEDULE EVERY 1 HOUR DO CALL purge_logs();
```

**Đo** (đã chạy với lịch 1 giây cho lab): 25 000 hàng cũ và 100 hàng mới; sau vài giây còn đúng 100 hàng, `job_run` ghi một lần xoá 25 000 rồi các lần sau xoá 0.

Vì sao viết như vậy:

- **Lô nhỏ, không bọc cả vòng lặp trong một giao dịch**: khoá được giữ ngắn, undo không phình, replica không nhận một giao dịch khổng lồ. Đổi lại job không nguyên tử, nhưng chạy lại được vì điều kiện xoá tự mô tả việc còn lại.
- **`ORDER BY` cùng index của điều kiện**: lô nào cũng đi từ đầu dải, và tập hàng của `DELETE ... LIMIT` là xác định ◇.
- **`GET_LOCK` không chờ**: lượt trước chưa xong thì lượt này bỏ qua. Named lock không tự nhả theo commit, nên handler phải nhả.
- **Bảng `job_run`**: event lỗi không có client nào nhận; bảng vết (và error log) là nơi duy nhất để biết. Cảnh báo nên đặt trên "lâu rồi không có dòng `ok`", cách này bắt được cả trường hợp event bị tắt sau failover.

Nếu dữ liệu xoá theo thời gian là phần lớn bảng, partition theo tháng rẻ hơn nhiều so với job này (REL-MY-08).

---

## 10. Khi nào đặt logic trong database

| Nên | Không nên |
|---|---|
| gom nhiều vòng mạng trong một giao dịch ngắn | tính toán nặng theo hàng |
| bất biến phải đúng với mọi client | nghiệp vụ đổi thường xuyên, khó versioning |
| view làm lớp tương thích khi đổi schema | view lồng nhiều tầng làm API |

Tài nguyên CPU của primary là thứ khó mở rộng nhất; logic đẩy vào đó tranh với truy vấn.

---

## 11. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24.

```sql
CREATE TABLE p(id INT PRIMARY KEY);
CREATE TABLE c(id INT PRIMARY KEY, pid INT, FOREIGN KEY(pid) REFERENCES p(id) ON DELETE CASCADE);
CREATE TABLE audit(msg VARCHAR(50));
CREATE TRIGGER c_ad AFTER DELETE ON c FOR EACH ROW INSERT INTO audit VALUES (CONCAT('del ', OLD.id));
INSERT INTO p VALUES (1),(2); INSERT INTO c VALUES (10,1),(20,2);
DELETE FROM c WHERE id = 10; DELETE FROM p WHERE id = 2; SELECT * FROM audit;

CREATE FUNCTION f_nd(x INT) RETURNS INT NO SQL RETURN x+1;
CREATE FUNCTION f_d(x INT) RETURNS INT DETERMINISTIC NO SQL RETURN x+1;
EXPLAIN FORMAT=TREE SELECT COUNT(*) FROM t WHERE v = f_nd(5);
EXPLAIN FORMAT=TREE SELECT COUNT(*) FROM t WHERE v = f_d(5);
```

---

## 12. Checklist

- [ ] Routine nhiều DML có giao dịch và `EXIT HANDLER` với `ROLLBACK; RESIGNAL`.
- [ ] Một nơi duy nhất sở hữu giao dịch.
- [ ] `DETERMINISTIC` khai đúng sự thật.
- [ ] Không có function đọc bảng trong `SELECT` trả nhiều hàng.
- [ ] Đã rà cascade trên bảng có trigger.
- [ ] Runbook failover bật/tắt event.
- [ ] View trên đường nóng đã kiểm bằng `EXPLAIN ANALYZE`.
- [ ] Mã routine nằm trong version control, tạo với `sql_mode` chuẩn.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-12-Bao-Mat-Xac-Thuc-Quyen-Role-TLS-Ma-Hoa-Audit]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Hạn chế của stored program, ảnh chụp routine, cache trigger | S1 |
| Commit ngầm | S2 |
| Binlog, `DETERMINISTIC`, lỗi 1418 | S3 |
| Trigger | S4 |
| Event scheduler | S5 |
| Event trên replica | S6 |
| View | S7 |
| Cascade không kích hoạt trigger | S8 |

- **S1** https://dev.mysql.com/doc/refman/8.4/en/stored-program-restrictions.html
- **S2** https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/stored-programs-logging.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/trigger-syntax.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/events-configuration.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/replication-features-invoked.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/view-algorithms.html
- **S8** https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46, mỗi phép đo một đến hai lần. (2) ◇ chưa kiểm chứng: dynamic SQL trong event; chi tiết vì sao function đắt; so sánh PostgreSQL; bảng thống kê theo program; cascade trong binlog; tắt trigger theo session; vòng đời named lock và tính xác định của `DELETE ... LIMIT`. (3) Chưa chạy: binlog của routine và event trên replica.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-13-Charset-Collation-Utf8mb4-Va-Index|REL-MY-13 Charset và collation: utf8mb4, so sánh, ảnh hưởng tới index]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus|REL-PG-31 Extension đáng biết: cơ chế mở rộng, PostGIS, pg_partman, pg_cron, FDW, Citus]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
