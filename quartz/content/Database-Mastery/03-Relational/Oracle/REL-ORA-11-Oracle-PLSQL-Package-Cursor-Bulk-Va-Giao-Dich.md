---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, plsql, package, cursor, bulk-collect, forall, exception, autonomous-transaction, learning]
aliases: [Oracle PL/SQL internals, FORALL BULK COLLECT, ORA-04068, PL/SQL exception, autonomous transaction Oracle]
---

# REL-ORA-11 — PL/SQL: package, cursor, bulk, exception và giao dịch

> **Bài này dành cho ai?** Bạn viết service Java và quen PL/pgSQL, nay gặp một hệ Oracle mà nửa nghiệp vụ nằm trong package. Bạn cần hiểu mã đó chạy ở đâu, giữ trạng thái ở đâu, và khi lỗi thì cái gì còn lại trong database.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Nền kiến trúc: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01]]. Parse, shared pool và cursor sharing đã có ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08]], không lặp lại ở đây.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao cùng một lượng việc, vòng lặp từng hàng chậm hơn hẳn `FORALL`?
> 2. Biến khai báo trong package sống bao lâu, và connection pool làm gì với nó?
> 3. Deploy một package body mới lúc hệ thống đang chạy thì session cũ thấy gì?
> 4. Procedure ném exception không ai bắt: những `INSERT` trước đó trong procedure còn không?
> 5. `FORALL` lỗi ở phần tử thứ 500 thì 499 phần tử đầu ra sao?
> 6. Autonomous transaction tự deadlock với chính "cha" của nó bằng cách nào?

> [!summary] TL;DR
> 1. PL/SQL engine chạy logic, SQL engine chạy câu lệnh; mỗi lần qua lại là một chi phí. `BULK COLLECT` và `FORALL` gom lại theo lô.
> 2. Cursor `FOR` loop đã được compiler tự lấy 100 hàng một lần (optimize level ≥ 2); vòng lặp có DML thì **không** tự gom.
> 3. Package state (biến, hằng, cursor) là **của từng session** và sống cùng session.
> 4. Biên dịch lại package body làm state cũ bị bỏ; lần gọi kế tiếp nhận `ORA-04068`.
> 5. Câu DML lỗi chỉ rollback chính nó. Thoát procedure bằng exception không tự rollback gì; phía gọi quyết định.
> 6. Mặc định commit trong PL/SQL là `BATCH NOWAIT` khi `COMMIT_LOGGING`/`COMMIT_WAIT` không được đặt.
> 7. Autonomous transaction hoàn toàn độc lập: không dùng chung lock với transaction chính, nên có thể deadlock với nó.

---

## 0. Ẩn dụ: hai phòng ban và một cửa sổ chuyển hồ sơ

PL/SQL là phòng nghiệp vụ, SQL là kho. Giữa hai bên có một cửa sổ. Đưa qua từng tờ phiếu thì người ta mất thời gian mở và đóng cửa sổ nhiều hơn thời gian làm việc. `FORALL` là đưa cả chồng phiếu một lượt. Còn package state là ngăn kéo riêng ở bàn của một nhân viên (session): người khách sau ngồi đúng bàn đó sẽ thấy đồ người trước để lại.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu dùng cho bài là *PL/SQL Language Reference* 26ai và 19c (một mục dùng 12.2). PL/SQL có trong mọi edition. Riêng **PL/SQL function result cache** (mục 6) chỉ có ở Enterprise Edition. [P8]

---

## 1. Mã chạy ở đâu

PL/SQL được biên dịch và lưu trong database; khi chạy, server process của session thực thi nó. Biến cục bộ, collection và trạng thái cursor nằm trong bộ nhớ của phiên (PGA, xem REL-ORA-01). ◇ Một collection nạp 5 triệu hàng là 5 triệu hàng trong PGA của **một** session.

Optimizer của PL/SQL điều khiển bằng `PLSQL_OPTIMIZE_LEVEL`, mặc định 2. Mức 1 không cho sắp xếp lại mã; mức 2 chỉ inline subprogram khi có `PRAGMA INLINE`; mức 3 để compiler tự tìm chỗ inline. [P7] `NOCOPY` là lời **đề nghị** truyền `OUT`/`IN OUT` theo tham chiếu; không được dựa vào giá trị tham số thực khi subprogram thoát bằng exception. [P7]

---

## 2. Cursor

Cursor là con trỏ tới private SQL area của một câu lệnh. ◇ Ba dạng dùng hằng ngày:

| Dạng | Cách lấy hàng | Khi nào dùng |
|---|---|---|
| `SELECT … INTO` (implicit) | Đúng một hàng; 0 hàng ném `NO_DATA_FOUND`, nhiều hàng ném `TOO_MANY_ROWS` ◇ | Tra theo khoá |
| Cursor `FOR` loop | Compiler tự fetch 100 hàng một lần khi optimize level ≥ 2; không đổi được con số này [P5] | Đọc rồi xử lý trong PL/SQL |
| Explicit cursor + `FETCH … BULK COLLECT … LIMIT n` | n hàng do bạn chọn | Đọc lô rồi ghi lô |

`SYS_REFCURSOR` là biến cursor: procedure mở rồi trả cho client fetch. ◇ Lợi là client nhận result set theo lô; hại là cursor bị rò nếu code gọi không đóng, cuối cùng chạm `OPEN_CURSORS` (`ORA-01000`). ◇

**SQL tĩnh trong PL/SQL tự thành bind variable**, còn SQL động ghép chuỗi thì không. ◇ `EXECUTE IMMEDIATE` phải truyền giá trị qua `USING`; ghép chuỗi vừa sinh hard parse (REL-ORA-08) vừa mở đường SQL injection, và trong procedure chạy bằng quyền người tạo thì injection được hưởng quyền của người tạo.

---

## 3. Bulk SQL: cắt số lần qua cửa sổ

![[Database-Mastery/assets/dbm-rel-ora-11-context-switch.svg]]

Bình thường mỗi câu DML hay truy vấn được gửi từ PL/SQL sang SQL rồi trả kết quả từng cái một. `FORALL` gửi DML theo lô, `BULK COLLECT` trả kết quả theo lô; tài liệu nói lợi ích đáng kể khi câu lệnh tác động từ bốn hàng trở lên. [P1]

```sql
DECLARE
  TYPE t_ids IS TABLE OF orders.id%TYPE;
  l_ids t_ids;
  CURSOR c IS SELECT id FROM orders WHERE status = 'NEW';
BEGIN
  OPEN c;
  LOOP
    FETCH c BULK COLLECT INTO l_ids LIMIT 1000;
    EXIT WHEN l_ids.COUNT = 0;          -- kiểm tra COUNT, không phải %NOTFOUND
    FORALL i IN 1 .. l_ids.COUNT
      UPDATE orders SET status = 'QUEUED' WHERE id = l_ids(i);
  END LOOP;
  CLOSE c;
END;
```

Ba điểm hay sai:

- **`%NOTFOUND` đặt sai chỗ.** Với `LIMIT`, lần fetch cuối trả ít hơn n hàng **và** bật `%NOTFOUND`; thoát ngay sau fetch là bỏ mất lô cuối. Kiểm tra `COUNT = 0` sau fetch, hoặc đặt `EXIT WHEN c%NOTFOUND` **sau** phần xử lý. Cả hai cách đều có trong ví dụ của tài liệu. [P1]
- **`BULK COLLECT` không ném `NO_DATA_FOUND`** khi không có hàng nào; phải tự kiểm tra collection. [P1]
- **Collection thưa** (đã `DELETE` phần tử) phải dùng `INDICES OF` hoặc `VALUES OF`, không dùng `1 .. COUNT`. [P1]

`SQL%BULK_ROWCOUNT(i)` là số hàng bị câu thứ i tác động, `SQL%ROWCOUNT` là tổng. [P1]

**Trước cả bulk là một câu SQL.** `UPDATE orders SET status='QUEUED' WHERE status='NEW'` không cần vòng lặp nào. Bulk chỉ cần khi mỗi hàng phải qua logic không viết được bằng SQL, hoặc khi phải chia lô có chủ đích.

---

## 4. Package

Package gồm **specification** (giao diện công khai) và **body** (cài đặt). Người phụ thuộc trỏ vào specification, nên sửa body không kéo theo biên dịch lại họ. ◇

### 4.1 Package state

State là tập giá trị của biến, hằng và cursor khai báo trong spec hoặc body. Package có ít nhất một thứ như vậy là **stateful**; mỗi session tham chiếu nó có bản instantiation riêng. [P2] Package chỉ toàn hằng biết được lúc biên dịch thì được coi là stateless; vì hằng không literal có được rút gọn hay không tuỳ mức tối ưu, cùng một package có thể stateless ở mức này và stateful ở mức khác. [P2]

State sống hết session, trừ khi package là `SERIALLY_REUSABLE` (đơn vị sống là một server call [P6]) hoặc bị mất do biên dịch lại. [P2]

### 4.2 Phụ thuộc và invalidation

Oracle theo dõi phụ thuộc mịn: chỉ đối tượng phụ thuộc vào phần đã đổi mới bị invalid. Ví dụ view chọn `c1`, `c2` không bị ảnh hưởng khi đổi `c3`. `CREATE OR REPLACE` với mã và tham số biên dịch y hệt không gây gì. Thêm thành phần mới vào **cuối** package spec giữ được các dependent cũ; chen vào giữa thì có thể làm chúng invalid. Đối tượng invalid được biên dịch lại khi có người gọi. [P3]

---

## 5. Exception và giao dịch

### 5.1 Cái gì bị rollback

Trước mỗi `INSERT`, `UPDATE`, `DELETE`, `MERGE`, database đặt một savepoint ngầm; câu lỗi thì rollback về đó, tức **chỉ câu đó**. Lỗi phát hiện lúc parse không gây rollback. [P4] Khi một stored subprogram thoát bằng exception chưa bắt, PL/SQL không gán `OUT` parameter và **không rollback gì**; môi trường gọi quyết định số phận transaction. [P4]

```sql
CREATE OR REPLACE PROCEDURE place_order(p_id NUMBER) IS
BEGIN
  INSERT INTO orders(id, status) VALUES (p_id, 'NEW');
  RAISE_APPLICATION_ERROR(-20001, 'hết hàng');   -- mã trong dải -20000..-20999 ◇
END;
```

Gọi `place_order` rồi bắt `SQLException` trong Java: transaction JDBC vẫn mở. Nếu code `commit` sau đó thì phải biết hàng kia còn hay không. ◇ Khi lời gọi từ client là một block ẩn danh, tính nguyên tử ở mức câu lệnh áp cho cả block, nên exception thoát ra ngoài block sẽ huỷ DML của block đó. ◇ Đừng dựa vào ranh giới tinh tế này: **người mở transaction phải là người `ROLLBACK` khi lỗi**.

### 5.2 `WHEN OTHERS`

`WHEN OTHERS THEN NULL` biến lỗi thành thành công giả: caller commit phần đã làm dở. Mẫu tối thiểu: ghi log, rồi `RAISE;` (ném lại đúng exception). ◇ `SQLERRM` chỉ cho thông báo; dòng phát sinh lỗi lấy từ `DBMS_UTILITY.FORMAT_ERROR_BACKTRACE`. ◇

### 5.3 Lỗi trong `FORALL`

| Tình huống | Kết quả [P1] |
|---|---|
| Không `SAVE EXCEPTIONS`, exception thoát ra không được xử lý | Dừng; mọi thay đổi của các lần lặp trước **trong `FORALL` đó** bị rollback |
| Không `SAVE EXCEPTIONS`, bắt exception ngay quanh `FORALL` | Chỉ câu lỗi bị rollback; các câu trước **còn nguyên**, các câu sau không chạy |
| `SAVE EXCEPTIONS` | Ghi nhận lỗi, chạy tiếp; cuối cùng ném `ORA-24381` |

Với `SAVE EXCEPTIONS`, `SQL%BULK_EXCEPTIONS` cho `ERROR_INDEX` và `ERROR_CODE` từng lỗi; thông báo lấy bằng `SQLERRM(-ERROR_CODE)`. [P1] `ERROR_INDEX` là số thứ tự lần lặp, với collection thưa phải tự dò ngược ra phần tử. [P1]

### 5.4 Commit trong PL/SQL

Nếu tham số `COMMIT_LOGGING` và `COMMIT_WAIT` không được đặt, hành vi commit mặc định của PL/SQL cho transaction không phân tán là `BATCH NOWAIT`. [P4] Nghĩa là vòng lặp commit trong PL/SQL không chờ redo xuống đĩa ở từng commit như `COMMIT` thường gọi từ SQL (xem REL-ORA-01 §8.2). Khi nào PL/SQL chờ một lần trước khi trả quyền về client thì tôi chỉ biết theo kinh nghiệm cộng đồng ◇; nếu yêu cầu độ bền chặt, viết `COMMIT WRITE IMMEDIATE WAIT` cho commit cuối.

---

## 6. Function gọi từ SQL

Function PL/SQL trong `SELECT`/`WHERE` làm SQL engine gọi ngược sang PL/SQL, có thể hàng triệu lần; tài liệu khuyên không gọi function trong query khi không cần. [P7] Các lựa chọn, theo thứ tự nên thử: viết bằng biểu thức SQL hoặc join; SQL macro (bản mới) ◇; `PRAGMA UDF` hay function khai trong `WITH` ◇; `DETERMINISTIC` (lời hứa của bạn, không được kiểm chứng) ◇; `RESULT_CACHE` (Enterprise Edition [P8]).

---

## 7. Những vấn đề hóc búa

### 7.1 Vòng lặp "chậm từng hàng"

**Hiện tượng.** Job xử lý một triệu hàng chạy hàng chục phút, mỗi câu `UPDATE` riêng lẻ đều dùng index và nhanh.

**Cơ chế.** Chi phí cố định cho mỗi lượt PL/SQL ↔ SQL (chuyển engine, bind, mở và đóng execution) nhân với số hàng. [P1][P5] Cursor `FOR` loop tự fetch 100 hàng nhưng tối ưu đó không áp cho DML trong thân vòng lặp. [P5]

**Giới hạn còn lại.** `FORALL` giảm lượt đi về, không giảm số lần thực thi câu lệnh bên trong SQL engine, redo hay undo cho mỗi hàng.

**Đo.** SQL trace hoặc `V$SQL`: `EXECUTIONS` bằng số hàng đã xử lý là dấu hiệu row-by-row. ◇ `DBMS_HPROF` chia thời gian theo subprogram. ◇

**Xử lý.** Một câu SQL (`UPDATE`/`MERGE`) → nếu không được thì `BULK COLLECT LIMIT` + `FORALL` → dữ liệu rất lớn thì xem parallel DML và `DBMS_PARALLEL_EXECUTE` ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-16-Oracle-Parallel-Execution-Direct-Path-Va-Xu-Ly-Lo|REL-ORA-16]].

### 7.2 `ORA-04068` sau khi deploy

**Hiện tượng.** Ngay sau khi thay một package body, một loạt request lỗi `ORA-04068: existing state of package has been discarded`, rồi tự hết.

**Cơ chế.** Session đã instantiate package stateful giữ state ứng với bản cũ. Body bị biên dịch lại thì lần gọi kế tiếp ném lỗi, bỏ state và khởi tạo lại. [P2] Nếu bất kỳ package đã instantiate nào của session bị invalid rồi revalidate, có thể mất **toàn bộ** package state của session. [P2][P3]

![[Database-Mastery/assets/dbm-rel-ora-11-package-state.svg]]

**Giới hạn.** Oracle không chuyển state cũ sang mã mới. Từ 19c RU 19.23, `SESSION_EXIT_ON_PACKAGE_STATE_ERROR = TRUE` cho session thoát luôn thay vì chỉ ném lỗi, để pool thay connection hỏng. [P2]

**Xử lý.** Giữ package gọi từ ứng dụng ở dạng **stateless** (không biến, không cursor mức package); nếu cần hằng, dùng hằng literal. Deploy lúc ít tải hoặc làm mới pool sau deploy. Retry một lần chỉ an toàn khi lỗi xảy ra ở lời gọi đầu tiên của transaction. Nâng cấp không dừng bài bản là Edition-Based Redefinition ◇.

### 7.3 State rò giữa các request qua connection pool

**Hiện tượng.** Thỉnh thoảng request của người dùng B trả dữ liệu mang ngữ cảnh người dùng A.

**Cơ chế.** Pool trả connection về không kết thúc session, mà state theo session. [P2] Biến `g_current_user` gán ở request trước vẫn còn.

**Đo.** Khó thấy bằng view; rà mã tìm biến mức package được gán trong procedure nghiệp vụ. ◇

**Xử lý.** Truyền ngữ cảnh bằng tham số; nếu dùng application context (cơ sở của VPD, xem [[Database-Mastery/03-Relational/Oracle/REL-ORA-14-Oracle-Bao-Mat-Privilege-VPD-TDE-Unified-Auditing|REL-ORA-14]]) thì đặt khi mượn và xoá khi trả. `DBMS_SESSION.RESET_PACKAGE` / `MODIFY_PACKAGE_STATE` xoá state nhưng là biện pháp chữa. ◇

### 7.4 Nuốt lỗi và transaction nửa vời

**Hiện tượng.** Đơn hàng có header mà không có dòng hàng, log ứng dụng sạch.

**Cơ chế.** Câu DML lỗi chỉ tự huỷ chính nó [P4]; một handler nuốt exception rồi để luồng chạy tiếp tới `COMMIT` sẽ chốt các câu đã thành công.

**Đo.** `USER_SOURCE` tìm `WHEN OTHERS`; bật cảnh báo biên dịch (`PLSQL_WARNINGS`) để compiler chỉ ra handler không `RAISE`. ◇

**Xử lý.** Quy ước: thủ tục con **không** commit, không rollback toàn transaction, không nuốt lỗi; dùng `SAVEPOINT` đặt tên nếu cần huỷ một đoạn; ranh giới transaction thuộc về tầng gọi ngoài cùng.

### 7.5 Autonomous transaction tự deadlock

**Hiện tượng.** Procedure ghi audit ném `ORA-00060` dù chỉ có một người dùng.

**Cơ chế.** `PRAGMA AUTONOMOUS_TRANSACTION` mở một transaction độc lập: không chia sẻ lock, tài nguyên hay commit dependency với transaction chính. [P9] Nó cần đúng hàng mà cha đang khoá thì cha đang đứng chờ nó, nó chờ cha: deadlock, exception ném trong autonomous transaction. [P9] Nó cũng **không thấy** thay đổi chưa commit của cha. ◇

**Giới hạn.** Ra khỏi routine mà autonomous transaction còn mở thì lỗi và bị rollback; phải tự `COMMIT` hoặc `ROLLBACK`. [P9] Những gì nó commit không bị huỷ khi cha rollback; cha ở `READ COMMITTED` thấy chúng khi chạy tiếp, ở `SERIALIZABLE` thì không. [P9]

**Xử lý.** Chỉ dùng cho log/audit ghi vào bảng riêng. Dùng nó để né lỗi mutating table (`ORA-04091`, trigger hàng đọc chính bảng đang bị sửa ◇) là sai: kết quả đọc được thiếu thay đổi hiện tại. Sửa đúng là compound trigger hoặc constraint ◇.

### 7.6 Commit giữa vòng lặp: nhanh tay mà hỏng việc

**Hiện tượng.** Job commit mỗi 1000 hàng, chạy nửa chừng thì `ORA-01555`, hoặc chết và để dữ liệu xử lý một nửa.

**Cơ chế.** Cursor đang mở đọc ảnh tại lúc `OPEN`; commit cho phép undo của chính job (và của người khác) bị tái sử dụng sớm hơn, trong khi cursor vẫn cần dựng ảnh cũ (cơ chế ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]]). ◇ Mỗi commit cũng là một điểm không quay lại.

**Xử lý.** Nếu undo đủ thì một transaction một câu SQL là đúng nhất. Nếu buộc chia lô: chia theo khoảng khoá, **mỗi lô một cursor mới**, đánh dấu tiến độ trong cùng transaction với dữ liệu, và làm cho chạy lại được (idempotent).

### 7.7 Function trong SQL nhìn thấy "thời điểm khác"

**Hiện tượng.** Báo cáo có cột lấy bằng function tra bảng tỷ giá; tổng lệch khi tỷ giá được sửa giữa lúc báo cáo chạy.

**Cơ chế ◇.** Câu SQL bên trong function là một câu lệnh mới, lấy snapshot tại lúc **nó** chạy chứ không phải lúc câu ngoài bắt đầu. Statement-level read consistency không tự lan vào PL/SQL.

**Đo.** Lab 3 bên dưới.

**Xử lý.** Join trực tiếp thay cho function; hoặc chạy trong transaction `SERIALIZABLE` / `SET TRANSACTION READ ONLY` để mọi câu cùng một snapshot ◇.

---

## 8. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài. Kết quả dưới đây là kỳ vọng theo tài liệu hoặc kiến thức nền, không phải quan sát.

**Lab 1 — Row-by-row và FORALL.** Tạo bảng 200.000 hàng; viết hai block cập nhật cùng tập hàng (vòng lặp và `BULK COLLECT`/`FORALL`); đo bằng `DBMS_UTILITY.GET_TIME` và `SELECT executions, sql_text FROM v$sql WHERE sql_text LIKE 'UPDATE%'`. Kỳ vọng: thời gian và `executions` của bản vòng lặp cao hơn hẳn.

**Lab 2 — ORA-04068.**

```sql
CREATE OR REPLACE PACKAGE p IS FUNCTION bump RETURN NUMBER; END;
/
CREATE OR REPLACE PACKAGE BODY p IS
  g NUMBER := 0;
  FUNCTION bump RETURN NUMBER IS BEGIN g := g + 1; RETURN g; END;
END;
/
-- session A: SELECT p.bump FROM dual;  (chạy 2 lần)
-- session B: sửa body (thêm một chú thích) rồi CREATE OR REPLACE lại
-- session A: SELECT p.bump FROM dual;  -- kỳ vọng ORA-04068, lần sau trả 1
```

**Lab 3 — Snapshot của function.** Viết function `get_rate` đọc bảng `rates`; chạy `SELECT get_rate('USD'), slow_fn(level) FROM dual CONNECT BY level <= 10` (`slow_fn` ngủ 1 giây bằng `DBMS_SESSION.SLEEP`); session khác sửa tỷ giá và commit giữa chừng. Kỳ vọng: các hàng sau mang giá trị mới (tắt scalar subquery caching khi quan sát).

**Lab 4 — FORALL lỗi.** Chèn mảng `(1, 2, 2, 3)` vào bảng có primary key, thử ba cách ở bảng 5.3 và đếm hàng còn lại. Kỳ vọng: 0 hàng; 2 hàng; 3 hàng.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Procedure lỗi thì mọi thứ nó làm tự rollback."
> Không hẳn. Chỉ câu DML lỗi tự rollback. Thoát subprogram bằng exception không rollback gì; phía gọi quyết định. [P4]

> [!question]- "Biến package là biến toàn cục của ứng dụng."
> Không. Mỗi session một bản. [P2]

> [!question]- "`FORALL` là vòng lặp nhanh hơn."
> Nó là một lần gửi cả lô DML; thân của nó chỉ được là một câu DML. ◇ Không chèn logic rẽ nhánh vào giữa được.

> [!question]- "Package hoá là tối ưu hiệu năng."
> Package chủ yếu cho đóng gói và giảm invalidation. SQL chậm trong package vẫn chậm.

## 10. Tự kiểm tra

> [!question]- Câu 1. `FETCH … LIMIT 100; EXIT WHEN c%NOTFOUND;` rồi mới xử lý, bảng 250 hàng. Xử lý được bao nhiêu?
> 200. Lần fetch thứ ba trả 50 hàng và bật `%NOTFOUND`, thoát trước khi xử lý.

> [!question]- Câu 2. Procedure insert A, rồi insert B vi phạm khoá, không có handler; caller Java bắt lỗi rồi `commit()`. A còn không?
> Phụ thuộc lời gọi có được gói thành một câu lệnh (block) huỷ toàn bộ hay không (◇). Đừng viết code phụ thuộc điều này: `rollback()` khi lỗi.

> [!question]- Câu 3. Vì sao package chỉ có hằng literal tránh được `ORA-04068`?
> Nó được coi là stateless, không có state để mất. [P2]

> [!question]- Câu 4. Autonomous transaction commit xong, cha rollback. Còn gì?
> Phần autonomous còn nguyên. [P9]

## 11. Checklist

- [ ] Không có vòng lặp DML từng hàng ở đường nóng.
- [ ] Mọi `BULK COLLECT` mở rộng được đều có `LIMIT`.
- [ ] Package gọi từ ứng dụng không giữ state theo người dùng.
- [ ] Không có `WHEN OTHERS` thiếu `RAISE`; thủ tục con không commit.
- [ ] Autonomous transaction chỉ dùng cho log.
- [ ] Quy trình deploy tính tới invalidation và `ORA-04068`.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-08-Oracle-Hard-Parse-Shared-Pool-Va-Adaptive-Cursor-Sharing|REL-ORA-08]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Bulk SQL, ngưỡng bốn hàng, hành vi lỗi của `FORALL`, `SQL%BULK_*`, `LIMIT`, `INDICES OF` | P1 |
| Package state, stateless, `ORA-04068`, `SESSION_EXIT_ON_PACKAGE_STATE_ERROR` | P2 |
| Invalidation mịn, revalidation, mất state | P3 |
| Savepoint ngầm, không rollback khi thoát subprogram, commit `BATCH NOWAIT` | P4 |
| Cursor `FOR` loop fetch 100 hàng, DML trong vòng lặp không tự gom | P5 |
| Đơn vị sống của `SERIALLY_REUSABLE` | P6 |
| `PLSQL_OPTIMIZE_LEVEL`, `NOCOPY`, gọi function trong query | P7 |
| Result cache chỉ EE | P8 |
| Luật autonomous transaction | P9 |

- **P1** https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/bulk-sql-and-bulk-binding.html
- **P2** https://docs.oracle.com/en/database/oracle/oracle-database/26/lnpls/package-state.html
- **P3** https://docs.oracle.com/en/database/oracle/oracle-database/26/adfns/schema-object-dependency.html
- **P4** https://docs.oracle.com/en/database/oracle/oracle-database/19/lnpls/transaction-processing-and-control.html
- **P5** https://blogs.oracle.com/connect/solving-the-row-by-row-problem (blog trên trang Oracle, không phải tài liệu tham chiếu)
- **P6** https://docs.oracle.com/en/database/oracle/oracle-database/19/lnpls/plsql-packages.html
- **P7** https://docs.oracle.com/en/database/oracle/oracle-database/12.2/lnpls/plsql-optimization-and-tuning.html
- **P8** https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html
- **P9** https://docs.oracle.com/en/database/oracle/oracle-database/19/lnpls/autonomous-transactions.html

> Lưu ý trung thực: không lab nào được chạy. Mọi chỗ đánh dấu ◇ là kiến thức nền chưa đối chiếu trong phiên này, gồm: bố trí bộ nhớ khi chạy PL/SQL, `OPEN_CURSORS`, bind tự động của SQL tĩnh, dải `RAISE_APPLICATION_ERROR`, nguyên tử của block ẩn danh, mutating table, SQL macro, `PRAGMA UDF`, snapshot của function trong SQL, cơ chế `ORA-01555` khi commit giữa cursor, và các công cụ đo.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10 Oracle: backup, khôi phục với RMAN và Flashback, kiểm thử khôi phục]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen|REL-ORA-12 Multitenant: CDB, PDB và cô lập tài nguyên]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lập trình trong database|Lập trình trong database]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-14-Stored-Procedure-Function-Trigger-Event-View|REL-MY-14 Procedure, function, trigger, event, view]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-19-Oracle-Trigger-Mutating-Table-Va-Compound-Trigger|REL-ORA-19 Trigger: thứ tự kích hoạt, mutating table và compound trigger]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
