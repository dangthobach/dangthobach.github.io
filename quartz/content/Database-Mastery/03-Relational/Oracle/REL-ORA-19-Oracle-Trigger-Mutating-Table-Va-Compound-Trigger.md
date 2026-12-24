---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, oracle, relational, trigger, compound-trigger, mutating-table, ora-04091, plsql, learning]
aliases: [Oracle trigger, mutating table, ORA-04091, compound trigger]
---

# REL-ORA-19 — Trigger: thứ tự kích hoạt, mutating table và compound trigger

> **Bài này dành cho ai?** Bạn thừa kế một schema Oracle có trigger ở khắp nơi, hoặc định dùng trigger để giữ một quy tắc nghiệp vụ, và cần biết nó chạy lúc nào, chạy mấy lần, và nó **không** bảo đảm được gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Package state, exception và autonomous transaction đã bàn ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Bốn timing point chạy theo thứ tự nào, mỗi cái mấy lần?
> 2. Mutating table là gì và ai bị luật này?
> 3. Compound trigger chia sẻ state ra sao và sống bao lâu?
> 4. Vì sao row trigger có thể chạy hai lần cho một hàng?
> 5. Trigger có thay được constraint khi có nhiều người ghi đồng thời không?
> 6. Khi nào dữ liệu đi vào bảng mà trigger không chạy?

> [!summary] TL;DR
> 1. Thứ tự: `BEFORE STATEMENT`, rồi row trigger cho từng hàng, rồi `AFTER STATEMENT`. [S3]
> 2. Row trigger đơn không được đọc hay sửa bảng mà câu lệnh đang sửa: `ORA-04091`. [S2]
> 3. Compound trigger gộp bốn section với state chung sống đúng một câu lệnh. [S1]
> 4. Câu lệnh có thể bị restart ngầm, nên `BEFORE` row trigger phải idempotent; biến package không được hoàn tác. [S4]
> 5. Trigger kiểm tra chéo hàng không tự chống được hai giao dịch đồng thời; cần khoá hoặc constraint. [S1] ◇
> 6. Direct-path load bằng SQL*Loader tắt insert trigger; `INSERT /*+ APPEND */` thì tự quay về đường thường khi bảng có trigger. [S6][S7]

---

## 0. Ẩn dụ: người gác cửa trong lúc đang dọn kho

Trigger là người gác đứng cạnh cửa kho, tự động làm việc mỗi khi có hàng vào ra. Người gác kiểm từng thùng thì không được đếm cả kho giữa chừng, vì kho đang dở dang: con số phụ thuộc thùng nào được xử lý trước. Người gác đó cũng không nhìn thấy xe hàng của cửa bên cạnh chừng nào xe ấy chưa ký giao.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Nguồn là PL/SQL Language Reference bản 26. Tài liệu cho biết assertion (từ 26ai Release Update 23.26.1) nay thay được nhiều trigger kiểm tra phức tạp. [S1] Trên 19c không có lựa chọn này ◇.

---

## 1. Phân loại

| Loại | Gắn vào | Đặc điểm |
|---|---|---|
| Simple DML | bảng, view | đúng một timing point [S1] |
| Compound DML | bảng, editioning view | nhiều timing point, state chung [S1] |
| `INSTEAD OF` | view (và cột nested table) | luôn row-level, không điều kiện, đọc được `OLD`/`NEW` nhưng không sửa [S1] |
| System | schema, database | sự kiện DDL, `AFTER LOGON`, `BEFORE LOGOFF`, `STARTUP`, `SERVERERROR`, `SUSPEND`... [S5] |
| Crossedition | dùng với edition-based redefinition | `FORWARD`/`REVERSE` [S5] |

`MERGE` không có trigger riêng: nó kích trigger `INSERT` và `UPDATE` tương ứng. `UPDATE OF cột` chỉ kích khi cột đó nằm trong câu update; predicate `INSERTING`, `UPDATING('col')`, `DELETING` cho phép một trigger phục vụ nhiều sự kiện. [S1]

Giới hạn chung: thân trigger không quá 32K; không `COMMIT`/`ROLLBACK`/DDL trừ khi là trigger autonomous; không gọi subprogram có lệnh điều khiển giao dịch. [S2]

---

## 2. Thứ tự kích hoạt

![[Database-Mastery/assets/dbm-rel-ora-19-thu-tu-kich-hoat.svg]]

Với cùng câu lệnh và bảng: toàn bộ `BEFORE STATEMENT`, rồi `BEFORE EACH ROW`, rồi `AFTER EACH ROW`, cuối cùng `AFTER STATEMENT`. Nhiều trigger cùng timing point thì thứ tự **không** được bảo đảm trừ khi khai `FOLLOWS` (hoặc `PRECEDES` cho reverse crossedition). Trigger kích trigger khác (cascade) tối đa 32 tầng. [S3] `FOLLOWS` có tính bắc cầu; trigger được tham chiếu phải tồn tại và biên dịch được. [S5]

`:NEW` chỉ sửa được ở `BEFORE EACH ROW`; `:OLD`/`:NEW` không tồn tại ở section mức câu lệnh. [S1]

`FORALL` đổi số lần kích hoạt: với `FORALL INSERT`, cả lô được xem là một thao tác và statement trigger chạy một lần; với `FORALL UPDATE`/`DELETE` thì trigger chạy cho từng lệnh DML. [S1] Đừng viết statement trigger giả định "một lần mỗi giao dịch".

---

## 3. Mutating table

![[Database-Mastery/assets/dbm-rel-ora-19-mutating.svg]]

**Mutating table** là bảng đang bị câu DML kích trigger sửa (kể cả do `DELETE CASCADE`). Row trigger đơn không được truy vấn hay sửa nó; vi phạm sinh `ORA-04091`, trigger và câu lệnh bị rollback. View được sửa bởi `INSTEAD OF` không tính là mutating. Luật không được thực thi khi truy cập qua node ở xa hoặc loopback database link, và từ 8i việc xoá ở bảng cha nới luật cho quan hệ cha-con. [S2]

**Vì sao có luật.** Giữa chừng một câu lệnh nhiều hàng, bảng ở trạng thái nửa cũ nửa mới, kết quả đọc sẽ phụ thuộc thứ tự xử lý hàng. Oracle chọn báo lỗi thay vì trả đáp án bất định ◇. Đừng né bằng loopback link: bạn chỉ tắt được cảnh báo.

**PostgreSQL thì khác ◇:** row trigger PostgreSQL đọc được chính bảng đang sửa, với quy tắc visibility phụ thuộc `BEFORE`/`AFTER` và volatility. Chuyển mã hai chiều phải xét lại từng trigger.

### 3.1 Compound trigger

```sql
CREATE OR REPLACE TRIGGER trg_salary_raise
  FOR UPDATE OF salary ON employees
COMPOUND TRIGGER
  TYPE t_avg IS TABLE OF NUMBER INDEX BY PLS_INTEGER;
  g_avg t_avg;

  BEFORE STATEMENT IS
  BEGIN
    FOR r IN (SELECT department_id d, AVG(salary) a
                FROM employees GROUP BY department_id) LOOP
      g_avg(NVL(r.d, -1)) := r.a;
    END LOOP;
  END BEFORE STATEMENT;

  AFTER EACH ROW IS
  BEGIN
    IF :NEW.salary - :OLD.salary > 0.1 * g_avg(NVL(:NEW.department_id, -1)) THEN
      RAISE_APPLICATION_ERROR(-20000, 'Raise too big');
    END IF;
  END AFTER EACH ROW;
END;
/
```

(Ví dụ viết lại theo mẫu trong tài liệu.) [S1] Luật của compound trigger [S1]:

- Các section không lặp; section vắng thì không làm gì.
- State khai ở phần declare sống từ đầu tới cuối câu lệnh, bị huỷ kể cả khi lỗi.
- Không có phần khởi tạo riêng; dùng `BEFORE STATEMENT`.
- Section này không bắt được exception của section khác.
- Không được autonomous.
- Nếu không có section mức câu lệnh và câu lệnh không đụng hàng nào, trigger không chạy.

**Cách dùng thứ hai là gom lô.** Row section chỉ ghi vào collection, tới ngưỡng hoặc ở `AFTER STATEMENT` thì `FORALL` insert một lượt. Compound trigger chỉ cho lợi ích này khi câu nguồn là bulk (`FORALL` đi với `BULK COLLECT INTO`), nếu không vẫn là nhiều DML một hàng. [S1] Chi phí context switch giữa SQL và PL/SQL xem REL-ORA-11.

Cách cũ là temporary table: `AFTER EACH ROW` ghi khoá vào bảng tạm, `AFTER STATEMENT` cập nhật bảng mutating. [S2]

### 3.2 `INSTEAD OF`: trigger như bộ dịch cho view

Khi view không tự cập nhật được (join nhiều bảng, tổng hợp), `INSTEAD OF` là cách duy nhất để cho phép DML trên nó; database chạy thân trigger thay vì chạy DML. [S1]

```sql
CREATE OR REPLACE TRIGGER order_view_ins
  INSTEAD OF INSERT ON order_view
BEGIN
  INSERT INTO customers(id, name) VALUES (:NEW.customer_id, :NEW.customer_name);
  INSERT INTO orders(id, customer_id) VALUES (:NEW.order_id, :NEW.customer_id);
END;
/
```

Hai điều cần tính trước ◇: nếu khách đã tồn tại thì câu đầu vi phạm unique nên trigger phải quyết định bỏ qua hay báo lỗi; và ORM đếm số hàng bị ảnh hưởng theo view, không theo các bảng phía sau. Coi trigger này là một API: viết test cho insert, update, delete riêng.

---

## 4. Trigger dùng cho toàn vẹn dữ liệu

Tài liệu khuyên: kiểm tra dữ liệu thì dùng constraint, trigger dành cho hành động phải xảy ra bất kể ai phát lệnh. [S4] Khi buộc dùng trigger cho quan hệ tham chiếu (ví dụ cha và con ở khác nơi), mẫu trong tài liệu `SELECT ... FOR UPDATE` hàng cha để giao dịch khác không xoá được nó trước khi commit. [S1]

Điểm cốt lõi: trigger đọc theo read consistency của câu lệnh ([[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]]), nên **không thấy** thay đổi chưa commit của người khác. Muốn quy tắc đúng khi đồng thời phải có một điểm mà hai bên buộc phải xếp hàng: unique index, khoá hàng cha, hoặc khoá ứng dụng. ◇

| Nhu cầu | Công cụ nên thử trước | Ghi chú |
|---|---|---|
| Giá trị trong một hàng | `CHECK` | khai báo, optimizer dùng được |
| Duy nhất có điều kiện | unique function-based index ◇ | `CASE WHEN ... THEN key END` |
| Tham chiếu | foreign key | |
| Giá trị mặc định, khoá tự tăng | `DEFAULT`, identity | [[Database-Mastery/03-Relational/Oracle/REL-ORA-17-Oracle-Kieu-Du-Lieu-Schema-Object-Va-Data-Dictionary|REL-ORA-17]] |
| Điều kiện trải nhiều hàng, bảng | assertion (26ai) | [S1] |
| Audit | unified auditing hoặc trigger | [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14]] |

---

## 5. Những vấn đề hóc búa

### 5.1 `ORA-04091` xuất hiện sau nhiều năm chạy ổn

**Hiện tượng.** Trigger cũ chạy tốt, một job mới `INSERT ... SELECT` hoặc `DELETE CASCADE` làm nó nổ.

**Cơ chế.** Row trigger đọc bảng đang sửa; đường sửa có thể đến gián tiếp qua cascade. [S2] Một số trường hợp một hàng không bị chặn ◇, nên lỗi chỉ lộ khi câu lệnh đổi dạng.

**Đo.** Liệt kê phụ thuộc: `USER_TRIGGERS` (timing, sự kiện) và `USER_DEPENDENCIES` để tìm trigger tham chiếu chính bảng của nó. ◇

**Xử lý và giới hạn.** Chuyển sang compound trigger. Không dùng `PRAGMA AUTONOMOUS_TRANSACTION` để né: trigger sẽ đọc dữ liệu **không gồm** thay đổi của giao dịch hiện tại ◇, sai lặng lẽ.

### 5.2 Hai giao dịch cùng vượt hạn mức

**Hiện tượng.** Quy tắc "mỗi phòng họp tối đa 10 người" được trigger kiểm, nhưng thực tế có 11.

**Cơ chế.** Cả hai giao dịch đếm ra 9, mỗi bên thêm 1; không bên nào thấy hàng chưa commit của bên kia ◇. Compound trigger sửa được mutating table chứ không sửa được điều này.

**Đo.** Truy vấn đối soát theo nhóm; tái hiện bằng hai session, không commit session đầu.

**Xử lý.** Khoá hàng "phòng" bằng `SELECT ... FOR UPDATE` trong `BEFORE` rồi mới đếm (ý tưởng khoá hàng cha giống mẫu tài liệu [S1]); hoặc duy trì cột đếm trên hàng cha kèm `CHECK (cnt <= 10)`. Cái giá: tuần tự hoá theo phòng và nguy cơ deadlock nếu khoá không cùng thứ tự. Cập nhật cột đếm an toàn hơn vì câu `UPDATE` tự khoá hàng ◇.

### 5.3 Trigger chạy hai lần cho một hàng

**Hiện tượng.** Bộ đếm trong package hoặc email gửi từ trigger lớn hơn số hàng thật.

**Cơ chế.** Khi một `UPDATE` đồng thời gây xung đột, database âm thầm `ROLLBACK TO SAVEPOINT`, chạy lại câu lệnh và trigger chạy lại. Thay đổi biến package **không** được hoàn tác. [S4] State của compound trigger thì được khởi tạo lại. [S1]

**Đo.** Biến đếm trong package giúp phát hiện restart [S4].

**Xử lý.** `BEFORE` row trigger phải cho cùng kết quả khi chạy lại; việc không lặp được chuyển sang `AFTER` row [S4]. Tác dụng phụ ra ngoài database (HTTP, mail, autonomous insert) không bị rollback ◇: dùng outbox, tức ghi một hàng trong cùng giao dịch rồi tiến trình khác gửi.

### 5.4 Nạp lớn chậm hàng chục lần

**Hiện tượng.** Batch 10 triệu hàng chậm sau khi thêm audit trigger.

**Cơ chế.** Mỗi hàng một lần chuyển SQL sang PL/SQL cộng một insert riêng ◇. Ngoài ra trigger khiến `INSERT /*+ APPEND */` tự thành conventional insert **không báo gì**. [S7]

**Đo.** `V$SQL` xem `EXECUTIONS` của câu insert audit; plan có `LOAD TABLE CONVENTIONAL` thay vì `LOAD AS SELECT` ◇.

**Xử lý.** Compound trigger gom lô [S1]; hoặc bỏ trigger trong cửa sổ nạp và ghi audit bằng một câu set-based. Giới hạn: tắt trigger tác động mọi session, không riêng job của bạn ◇.

### 5.5 Dữ liệu vào bảng mà trigger không chạy

**Hiện tượng.** Cột do trigger điền bị `NULL` sau một đợt nạp.

**Cơ chế.** SQL*Loader direct path **tắt** insert trigger lúc bắt đầu và bật lại sau; hàng đã nạp không được trigger xử lý bù. [S6] Partition exchange và một số đường thay đổi dữ liệu bằng DDL cũng không phát DML trigger ◇.

**Đo.** Đọc log SQL*Loader (liệt kê trigger bị tắt [S6]); truy vấn đối soát cột bắt buộc.

**Xử lý.** Đừng đặt invariant chỉ trong trigger; dùng `NOT NULL`, `CHECK`, `DEFAULT ON NULL`; hoặc chạy bước bù sau nạp như tài liệu gợi ý. [S6]

### 5.6 Một trigger lỗi biên dịch khoá toàn bộ ghi

**Hiện tượng.** Sau deploy, mọi `INSERT` vào bảng lỗi `ORA-04098`.

**Cơ chế.** Trigger có lỗi biên dịch vẫn được tạo và fail khi chạy, chặn mọi DML kích nó cho tới khi disable, sửa hoặc drop. [S5] `ORA-04098` nghĩa là trigger invalid, biên dịch lại hoặc kiểm quyền thất bại. [S8]

**Đo.** `SHOW ERRORS`, `USER_ERRORS`, `USER_OBJECTS` với `status='INVALID'`. ◇

**Xử lý.** Deploy với `DISABLE`, kiểm biên dịch rồi mới `ENABLE` [S5]; pipeline fail nếu còn object invalid. Với system trigger `AFTER LOGON`, lỗi có thể chặn đăng nhập; giữ sẵn tài khoản quản trị có quyền bỏ qua và thử trên môi trường khác trước ◇.

### 5.7 Chuỗi trigger không ai hiểu nổi

**Hiện tượng.** Update một hàng khiến năm bảng đổi, thứ tự khác nhau giữa các môi trường.

**Cơ chế.** Trigger cùng timing point không có thứ tự nếu thiếu `FOLLOWS`; cascade tối đa 32 tầng [S3]; trigger đệ quy chạy tới khi hết bộ nhớ. [S4]

**Đo.** SQL trace một câu lệnh để thấy recursive SQL ◇.

**Xử lý.** Một compound trigger cho mỗi bảng khi thứ tự quan trọng [S3] (tài liệu thiết kế cũng chấp nhận nhiều trigger để mô-đun hoá [S4], nên đây là đánh đổi); logic nghiệp vụ nhiều bước đặt trong package gọi tường minh.

---

## 6. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng.

```sql
CREATE TABLE room (id NUMBER PRIMARY KEY);
CREATE TABLE booking (room_id NUMBER REFERENCES room, who VARCHAR2(30));
INSERT INTO room VALUES (1); COMMIT;

-- Lab 1: mutating
CREATE OR REPLACE TRIGGER bk_limit AFTER INSERT ON booking FOR EACH ROW
DECLARE n NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM booking WHERE room_id = :NEW.room_id;
  IF n > 2 THEN RAISE_APPLICATION_ERROR(-20001,'full'); END IF;
END;
/
INSERT INTO booking SELECT 1, 'u'||level FROM dual CONNECT BY level <= 3;
-- kỳ vọng ORA-04091

-- Lab 2: đồng thời
CREATE OR REPLACE TRIGGER bk_limit FOR INSERT ON booking COMPOUND TRIGGER
  AFTER STATEMENT IS n NUMBER;
  BEGIN
    SELECT NVL(MAX(COUNT(*)),0) INTO n FROM booking GROUP BY room_id;
    IF n > 2 THEN RAISE_APPLICATION_ERROR(-20001,'full'); END IF;
  END AFTER STATEMENT;
END;
/
INSERT INTO booking VALUES (1,'a'); COMMIT;
-- session A: INSERT INTO booking VALUES (1,'b');   (chưa commit)
-- session B: INSERT INTO booking VALUES (1,'c');   (kỳ vọng: cũng qua)
-- commit cả hai rồi đếm: kỳ vọng 3 hàng, quy tắc bị phá
```

Sửa lab 2 bằng `SELECT id INTO ... FROM room WHERE id = ... FOR UPDATE` trước khi đếm; kỳ vọng session B phải đợi A.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Compound trigger giải quyết luôn đồng thời."
> Nó chỉ giải quyết mutating table và gom lô. ◇

> [!question]- "Trigger chạy đúng một lần mỗi hàng."
> Restart câu lệnh có thể chạy lại. [S4]

> [!question]- "Exception trong trigger chỉ rollback trigger."
> DML đang chờ của câu lệnh cũng bị rollback. [S1]

> [!question]- "Mọi cách nạp dữ liệu đều qua trigger."
> Direct path của SQL*Loader tắt insert trigger. [S6]

## 8. Tự kiểm tra

> [!question]- Câu 1. Statement trigger trên `UPDATE` không đụng hàng nào có chạy không?
> Có, vì là trigger mức câu lệnh ◇; riêng compound trigger **không có** section mức câu lệnh thì không chạy gì. [S1]

> [!question]- Câu 2. Sửa `:NEW` ở section nào?
> Chỉ `BEFORE EACH ROW`. [S1]

> [!question]- Câu 3. Vì sao `FORALL INSERT` làm statement trigger chạy một lần?
> Cả lô được coi là một thao tác. [S1]

> [!question]- Câu 4. `INSERT /*+ APPEND */` vào bảng có trigger thì sao?
> Âm thầm thành conventional insert. [S7]

## 9. Checklist

- [ ] Mỗi trigger trả lời được: constraint có làm được không?
- [ ] Không row trigger nào đọc bảng của chính nó.
- [ ] Quy tắc chéo hàng có điểm khoá rõ ràng, đã thử hai session.
- [ ] `BEFORE` row trigger idempotent; không gửi gì ra ngoài.
- [ ] Đường nạp lớn đã kiểm trigger có chạy, có tắt, có làm mất direct path không.
- [ ] Deploy trigger ở trạng thái `DISABLE`, kiểm biên dịch rồi mới bật.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Simple/compound/INSTEAD OF, state, hạn chế, `FORALL`, `FOR UPDATE`, assertion | [S1](https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/dml-triggers.html) |
| 32K, giao dịch, mutating table, workaround | [S2](https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/trigger-restrictions.html) |
| Thứ tự kích hoạt, `FOLLOWS`, cascade 32 | [S3](https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/order-which-triggers-fire.html) |
| Nguyên tắc thiết kế, restart, đệ quy | [S4](https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/trigger-design-guidelines.html) |
| `DISABLE`, trigger lỗi chặn DML, system và crossedition | [S5](https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/CREATE-TRIGGER-statement.html) |
| Direct path load tắt insert trigger (tài liệu 12.1) | [S6](https://docs.oracle.com/database/121/SUTIL/GUID-B5EA310B-FFB7-4CF0-8A2D-78E5E11EBC87.htm) |
| Direct-path `INSERT` chuyển thành conventional | [S7](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/INSERT.html) |
| `ORA-04098` | [S8](https://docs.oracle.com/en/error-help/db/ora-04098/) |

> Lưu ý trung thực: không lab nào được chạy; tài liệu đọc qua công cụ tóm tắt. S6 là bản 12.1, chưa đối chiếu bản mới. Mục ◇ chưa kiểm chứng: lý do thiết kế của luật mutating, hành vi PostgreSQL, kịch bản đồng thời (suy luận từ read consistency), autonomous để né lỗi, tác dụng phụ ngoài database, partition exchange, logon trigger, tên view và toán tử plan dùng để chẩn đoán.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-18-Oracle-Materialized-View-Refresh-Va-Query-Rewrite|REL-ORA-18 Materialized view, refresh và query rewrite]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11 PL/SQL: package, cursor, bulk, exception và giao dịch]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-16-TSQL-Procedure-Trigger-Loi-Va-Giao-Dich|REL-MS-16 T-SQL lập trình: procedure, trigger, xử lý lỗi và giao dịch]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
