---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, oracle, relational, redo, recovery, locking, enqueue, deadlock, optimizer, bind-variable, cursor-sharing, execution-plan, learning]
aliases: [Oracle redo log, Oracle archive log, Oracle TX TM enqueue, ORA-00060, Oracle unindexed foreign key, Oracle CBO, bind peeking, adaptive cursor sharing, Oracle hard parse, Oracle execution plan]
---

# REL-ORA-03 — Oracle: redo, khoá và optimizer

> **Bài này dành cho ai?** Bạn đã hiểu block, ITL, undo và read consistency của Oracle, giờ cần ba mảnh còn lại quyết định hành vi của một hệ OLTP: redo bảo đảm độ bền và phục hồi ra sao, session chờ nhau theo cơ chế nào khi không có lock manager cho hàng, và vì sao cùng một câu SQL hôm nay chạy 5 ms, ngày mai 50 giây.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Dựa trên [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] (LGWR, DBWn, ITL) và [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]] (SCN, undo, statement restart).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao cả database đứng hình khi ổ chứa archived log đầy, dù data file còn trống?
> 2. Khoá hàng nằm trong block và không có hàng đợi. Vậy session bị chặn ngủ ở đâu, và ai đánh thức nó?
> 3. Sau `ORA-00060`, transaction của bạn còn sống không, còn giữ khoá không?
> 4. Vì sao xoá một hàng ở bảng cha có thể chặn mọi DML trên bảng con?
> 5. Bind variable giải quyết hard parse nhưng gây ra vấn đề gì, và adaptive cursor sharing chữa được tới đâu?
> 6. Nhìn vào plan, cột nào cho biết optimizer đã đoán sai?

> [!summary] TL;DR (9 dòng)
> 1. **Redo** là nhật ký vật lý theo block: mỗi redo record gồm các change vector, kể cả cho undo block. Online redo log ghi xoay vòng; `ARCHIVELOG` mode chép từng group đã đầy ra archived log.
> 2. Một group chỉ được ghi đè khi checkpoint đã đi qua nó **và** (ở `ARCHIVELOG`) nó đã được archive. Không thoả thì mọi session ghi chờ.
> 3. Instance recovery = roll forward bằng redo rồi roll back bằng undo. Media recovery cần thêm backup và archived log. Thao tác `NOLOGGING` không phục hồi được bằng media recovery.
> 4. Row lock là dấu trong block. Hàng đợi nằm ở **TX enqueue** của transaction đang giữ hàng: người bị chặn xin TX đó ở mode exclusive và ngủ.
> 5. **TM enqueue** là khoá mức bảng; DML thường lấy mode row-exclusive, tương thích với nhau, chỉ để chặn DDL.
> 6. Deadlock: Oracle rollback **một câu lệnh** của một bên, không rollback transaction.
> 7. Khoá ngoại không index → sửa/xoá khoá chính ở bảng cha lấy khoá **toàn bảng** con.
> 8. Optimizer dựa trên chi phí: selectivity → cardinality → cost. Sai cardinality là gốc của gần như mọi plan tồi.
> 9. Plan nằm trong **child cursor** dùng chung cả instance. Bind variable tránh hard parse nhưng plan bị chốt theo giá trị được peek đầu tiên; **adaptive cursor sharing** sửa dần sau khi đã chạy sai ít nhất một lần.

---

## 0. Ẩn dụ: sổ nhật ký tàu, chìa khoá phòng và người xếp lịch

- **Redo** như sổ nhật ký hải trình: ghi nối tiếp, không sửa. Tàu gặp sự cố, người ta dựng lại hành trình từ lần ghi vị trí gần nhất (checkpoint) bằng cách đọc sổ. Sổ có ba quyển dùng luân phiên; quyển đầy phải được chép lưu (archive) trước khi tẩy để viết lại.
- **Khoá hàng** như tấm biển "đang dọn" treo ngay trên cửa phòng (trong block). Biển không có chỗ ghi danh sách chờ. Ai cần phòng thì ra quầy lễ tân, đăng ký **chờ người đang dọn đó xong mọi việc** (TX enqueue), không phải chờ riêng phòng này.
- **Optimizer** như người xếp lịch giao hàng: ước lượng mỗi tuyến bao nhiêu kiện rồi chọn xe. Ước lượng sai thì chọn sai xe, và vì lịch được dán lên bảng chung cho mọi tài xế dùng lại, một lần chọn sai kéo dài cho tới khi có người gỡ lịch.

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bài bám theo tài liệu **Oracle AI Database 26ai**: *Concepts*, *Administrator's Guide*, *SQL Tuning Guide*, *Reference*. 19c vẫn trong Premier Support.
> - Mặc định liên quan optimizer theo tài liệu 26ai: `OPTIMIZER_ADAPTIVE_PLANS = TRUE`, `OPTIMIZER_ADAPTIVE_STATISTICS = FALSE`, `OPTIMIZER_DYNAMIC_SAMPLING = 2`, `CURSOR_SHARING = EXACT`, `OPTIMIZER_REAL_TIME_STATISTICS = FALSE`. [T2][T4][T1]
> - So sánh với PostgreSQL trong bài là kiến thức nền, đánh dấu ◇.

---

## 2. Redo: nhật ký vật lý của mọi thay đổi

### 2.1 Redo record chứa gì

Một **redo record** là một nhóm **change vector**; mỗi vector mô tả thay đổi trên một block. Ví dụ của tài liệu: một lệnh cập nhật lương sinh redo record gồm vector cho data block của bảng, cho undo block, và cho transaction table của undo segment. Kèm theo là SCN và thời điểm thay đổi, transaction ID, loại thao tác. [O4]

Ba điểm cần nắm:

- Redo ghi **cả transaction chưa commit** và cả thay đổi trên undo. [O4] Recovery cần dựng lại undo trước rồi mới rollback được.
- Server process chép redo vào redo log buffer; **LGWR** ghi xuống group hiện hành khi có commit, log switch, mỗi 3 giây, buffer đầy một phần ba hoặc 1 MB, hoặc khi DBWn cần. [O2]
- Mỗi instance có một **redo thread** riêng; RAC có nhiều thread. [O4][R1]

So với WAL của PostgreSQL: cùng nguyên tắc write-ahead, cùng là nhật ký vật lý theo block. Khác biệt đáng kể: PostgreSQL ghi nguyên ảnh page (*full-page write*) ở lần sửa đầu sau mỗi checkpoint để chống ghi dở; Oracle không làm vậy trong vận hành thường và dựa vào kiểm tra tính toàn vẹn của block. ◇ Và PostgreSQL không có undo để ghi vào WAL.

### 2.2 Online redo log: vòng xoay

![[Database-Mastery/assets/dbm-rel-ora-03-redo-xoay-vong-va-recovery.svg]]

- Tối thiểu **hai group**; file redo nhỏ nhất 4 MB; các member trong một group phải cùng kích thước. [R1]
- Trạng thái trong `V$LOG`: `CURRENT` (LGWR đang ghi), `ACTIVE` (còn cần cho instance recovery), `INACTIVE` (không còn cần cho instance recovery). [R1]
- Kích thước block của redo mặc định bằng sector vật lý của đĩa, thường 512 byte hoặc 4K. [R1]
- **Multiplexing:** LGWR ghi đồng thời mọi member của group. Còn ghi được ít nhất một member thì tiếp tục, member hỏng bị đánh dấu `INVALID`. Mất **mọi** member của group đang ghi thì instance tắt ngay. [R1]
- `ARCHIVE_LAG_TARGET` (mặc định 0 = tắt) ép log switch sau tối đa N giây để giới hạn lượng redo chưa archive; tài liệu lấy 1800 làm giá trị điển hình. [R1]

**Điều kiện ghi đè.** Ở `NOARCHIVELOG`, group đã đầy được dùng lại khi các thay đổi trong đó đã được checkpoint xuống data file. Ở `ARCHIVELOG` phải thêm: ARCn đã chép xong. [O4] Khi LGWR tới lượt quay lại một group chưa thoả, hoạt động của database tạm dừng cho tới khi group sẵn sàng. [R1] Hai wait event tương ứng là `log file switch (checkpoint incomplete)` và `log file switch (archiving needed)`. [R2]

### 2.3 Recovery

- **Instance recovery** (sau khi instance chết): SMON tự chạy khi mở lại; chỉ cần online redo log. Pha *roll forward* áp lại toàn bộ redo từ vị trí checkpoint, dựng lại cả undo; pha *roll back* dùng undo huỷ transaction chưa commit. [O5]
- **Media recovery** (mất hoặc hỏng data file): restore file từ backup rồi áp archived redo log và online redo log lên. Archived log chứa bản sao của mọi group kể từ khi bật archiving, và cũng là thứ nuôi standby database. [O4]
- Ở `NOARCHIVELOG` không có archived log, nên không thể đưa một bản backup cũ tiến tới hiện tại. ◇ (suy ra từ điều kiện trên; tài liệu backup/recovery chưa được mở trong đợt này.)

**`NOLOGGING` và `FORCE LOGGING`.** Thao tác direct-path ở chế độ `NOLOGGING` không ghi đủ redo để dựng lại dữ liệu, nên **không phục hồi được bằng media recovery thông thường**. `FORCE LOGGING` (đặt ở mức CDB, PDB, tablespace) ghi redo cho mọi thay đổi trừ temporary tablespace, và thắng mọi thiết lập `NOLOGGING`. [R1] Có standby thì gần như bắt buộc bật.

---

## 3. Khoá: dấu trong block, hàng đợi ở enqueue

![[Database-Mastery/assets/dbm-rel-ora-03-row-lock-tx-tm-enqueue.svg]]

### 3.1 Ba tầng cơ chế

| Tầng | Bảo vệ gì | Có hàng đợi? | Giữ bao lâu | Nguồn |
|---|---|---|---|---|
| **Latch, mutex** | Cấu trúc trong SGA (hash bucket của buffer cache, cursor trong library cache…) | Không. Latch: quay vòng (spin) xin lại rồi ngủ; ai tới đúng lúc thì được. Mutex bảo vệ một object đơn lẻ (cột "không xếp hàng" với mutex: ◇, trang được dẫn chỉ nói điều này cho latch) | Cực ngắn | [O8] |
| **Enqueue** (TX, TM, UL…) | Transaction, bảng, khoá do người dùng định nghĩa | Có, theo thứ tự | Tới cuối transaction (hoặc câu lệnh) | [O8][L1] |
| **Dấu khoá hàng trong block** | Hàng | Không | Tới khi được dọn | [O8] |

### 3.2 Row lock và TX enqueue

Mỗi hàng bị `INSERT`, `UPDATE`, `DELETE`, `MERGE` hay `SELECT … FOR UPDATE` chạm tới đều bị khoá exclusive cho tới commit/rollback. Thông tin khoá nằm trong block chứa hàng; không có lock manager cho hàng. [O8]

Vậy chờ ở đâu? Mỗi transaction, khi bắt đầu ghi, giữ một **TX enqueue** của chính nó ở mode exclusive. Session B gặp hàng mang dấu khoá sẽ lần lock byte → entry ITL → transaction ID, tra transaction table: nếu transaction còn chạy, B **xin TX enqueue của transaction đó** và ngủ. Tài liệu mô tả đúng trình tự này: transaction tới sau kiểm tra khoá còn hiệu lực không; còn thì chờ được báo, hết thì lấy khoá. [O8] Wait event tương ứng là `enq: TX - row lock contention`. [R2]

Trong `V$LOCK`, `TYPE = 'TX'`, `LMODE = 6` là bên giữ, `REQUEST = 6` là bên chờ; bảng mã mode: 0 none, 1 null, 2 row-S (SS), 3 row-X (SX), 4 share (S), 5 S/row-X (SSX), 6 exclusive (X). [L1]

Hệ quả của việc "chờ transaction, không chờ hàng":

- Khi transaction giữ khoá **rollback về savepoint** và vì thế nhả hàng mà B cần, B **vẫn chờ**: nó đang ngủ trên TX enqueue, mà TX chỉ nhả khi transaction kết thúc hẳn. Tài liệu ghi rõ: transaction đang chờ tiếp tục chờ cho tới khi transaction gốc commit hoặc rollback hoàn toàn. [O8]
- Không có lock escalation: số hàng bị khoá không làm tăng số enqueue. [O8]
- PostgreSQL làm gần như y hệt: dấu khoá nằm ở `xmax` của tuple, người chờ xin khoá trên **transaction ID** của người giữ. ◇ Hai hệ đi tới cùng thiết kế vì cùng lý do: bảng lock cho từng hàng không co giãn được.

`enq: TX - row lock contention` không chỉ sinh ra khi hai bên sửa cùng hàng. Tài liệu liệt kê thêm: chờ kiểm tra **trùng khoá** trong unique index (hai phiên chèn cùng giá trị, phiên sau phải chờ phiên trước commit hay rollback mới biết có vi phạm không), và các hàng dùng chung một đoạn **bitmap index**. [R2]

### 3.3 TM enqueue: khoá bảng

DML lấy thêm một khoá mức bảng (hiện là `TM` trong `V$LOCK`), mục đích chính là chặn DDL đổi cấu trúc bảng giữa chừng. [O8]

| Mode | Ai lấy | Cho phép bên khác | Nguồn |
|---|---|---|---|
| Row share (RS, SS) | Transaction đã khoá hàng và định sửa | Mọi thứ trừ khoá exclusive toàn bảng | [O8] |
| Row exclusive (RX, SX) | `INSERT`/`UPDATE`/`DELETE`/`MERGE`, `SELECT … FOR UPDATE` | Đọc và DML đồng thời; nhiều transaction cùng giữ SX được | [O8] |
| Share (S) | `LOCK TABLE … IN SHARE MODE`; trường hợp khoá ngoại không index | Đọc; **không** cho DML của transaction khác | [O8] |
| Share row exclusive (SRX, SSX) | `LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE` | Chỉ một transaction giữ; bên khác chỉ đọc | [O8] |
| Exclusive (X) | `LOCK TABLE … IN EXCLUSIVE MODE`, nhiều DDL | Chỉ đọc | [O8] |

Người đọc không lấy khoá nào trong bảng trên, nên DDL và truy vấn không chặn nhau qua TM; chúng tương tác qua *breakable parse lock* của cursor (DDL làm cursor mất hiệu lực). [O8]

### 3.4 Deadlock

Oracle tự phát hiện deadlock và rollback **một câu lệnh**: câu của transaction phát hiện ra deadlock. Các thay đổi trước đó trong transaction ấy vẫn còn, khoá vẫn giữ. [O8] Thông báo: `ORA-00060: deadlock detected while waiting for resource`; hành động tài liệu khuyên là xem trace file để biết các transaction và tài nguyên liên quan, rồi thử lại nếu cần. [E2]

Khác PostgreSQL: PostgreSQL huỷ **cả transaction** của nạn nhân. ◇ Trên Oracle, nếu ứng dụng bắt `ORA-00060` rồi im lặng thử lại đúng câu lệnh đó mà không rollback, phiên bên kia vẫn đang chờ và deadlock tái diễn ngay.

### 3.5 Khoá ngoại không index

Oracle lấy **khoá toàn bảng trên bảng con** khi cả hai điều sau đúng: cột khoá ngoại ở bảng con không có index, và một phiên sửa khoá chính ở bảng cha (xoá hàng, đổi giá trị khoá chính) hoặc `MERGE` vào bảng cha. Khoá này chỉ giữ trong lúc thao tác trên hàng cha diễn ra và nhả ngay sau đó, mỗi hàng cha một lần lấy-nhả; trong lúc đó phiên khác đọc được bảng con nhưng không sửa được. `INSERT` vào bảng cha không lấy khoá chặn kiểu này. Khi khoá ngoại **có index**, không có khoá toàn bảng trên bảng con. [O8]

Tài liệu kết luận khoá ngoại gần như luôn nên có index, trừ khi khoá chính/unique tương ứng không bao giờ bị sửa hay xoá. [O8]

PostgreSQL không khoá bảng con trong tình huống này; thiếu index chỉ làm phép kiểm tra tham chiếu phải quét tuần tự bảng con. ◇ Thói quen "FK không cần index nếu không join theo nó" mang từ PostgreSQL sang Oracle sẽ thành sự cố khoá.

---

## 4. Optimizer: từ câu SQL tới plan

### 4.1 Ba khối và ba đại lượng

Optimizer gồm **query transformer** (viết lại câu lệnh sang dạng tương đương, ví dụ `OR` thành `UNION ALL`), **estimator** (ước lượng chi phí từ statistics) và **plan generator** (so sánh các plan, chọn plan rẻ nhất). [T2]

| Đại lượng | Định nghĩa | Ví dụ từ tài liệu |
|---|---|---|
| **Selectivity** | Tỷ lệ hàng qua được một điều kiện, 0.0–1.0. Không có histogram thì điều kiện bằng dùng 1/NDV | 1/150 ≈ 0,006 |
| **Cardinality** | Số hàng mỗi bước trả về; cột `Rows` trong plan | 107 hàng / 58 giá trị ≈ 1,84 → hiện 2 |
| **Cost** | Đơn vị nội bộ để so các plan **của cùng một câu**; phản ánh I/O, CPU, bộ nhớ ước tính. Không so được giữa các câu khác nhau | — |

Nguồn: [T2]. Chuỗi suy luận là một chiều: statistics → selectivity → cardinality → cost → plan. Sai ở đầu chuỗi thì mọi thứ phía sau sai theo.

### 4.2 Statistics

- **Bảng:** số hàng, số block, độ dài hàng trung bình. **Cột:** số giá trị khác nhau (NDV), số null, giá trị nhỏ nhất/lớn nhất, histogram. **Index:** chiều cao (`BLEVEL`), số leaf block, số khoá khác nhau, **clustering factor**. [T4]
- **Clustering factor** đo mức độ các hàng được xếp vật lý theo thứ tự khoá index: gần số block của bảng nghĩa là hàng nằm theo thứ tự khoá và index range scan rẻ; gần số hàng nghĩa là mỗi entry trỏ tới một block khác và full scan có thể rẻ hơn. [T4]
- Thu thập bằng `DBMS_STATS` (lệnh `ANALYZE … COMPUTE/ESTIMATE STATISTICS` đã lỗi thời). Mặc định có tác vụ tự động thu thập cho object thiếu hoặc cũ statistics; từ 19c có thêm tác vụ tần suất cao (mặc định 15 phút một lần). [T4]
- Nạp dữ liệu direct-path vào bảng **rỗng** (`CREATE TABLE AS SELECT`, `INSERT /*+ APPEND */ … SELECT`) được thu thập statistics ngay trong lúc nạp, nhưng không tạo histogram. [T4]
- **Dynamic statistics:** lúc parse, nếu statistics thiếu, cũ hoặc không đủ, optimizer lấy mẫu một số block bằng SQL đệ quy. `OPTIMIZER_DYNAMIC_SAMPLING` mặc định 2. [T4]

**Histogram** dùng khi dữ liệu lệch. Mặc định optimizer giả định phân bố đều giữa các giá trị. Oracle chỉ tự tạo histogram cho cột **đã từng xuất hiện trong điều kiện truy vấn** (ghi lại trong `SYS.COL_USAGE$`) và khi thu thập với `METHOD_OPT … SIZE AUTO`; bảng vừa nạp chưa ai truy vấn thì không có histogram. Số bucket mặc định 254. Với lấy mẫu tự động: NDV ≤ 254 cho *frequency* histogram; NDV > 254 mà 254 giá trị phổ biến nhất chiếm từ 99,6% số hàng cho *top-frequency*; còn lại là *hybrid*. *Height-balanced* là kiểu cũ, chỉ còn khi tự đặt tỷ lệ lấy mẫu. [T3]

### 4.3 Cursor: plan được lưu và dùng chung thế nào

![[Database-Mastery/assets/dbm-rel-ora-03-parse-va-adaptive-cursor-sharing.svg]]

- **Parent cursor** ứng với văn bản SQL; hai câu chỉ chung parent khi giống nhau **từng ký tự**, kể cả khoảng trắng, hoa thường, comment. **Child cursor** chứa plan, metadata của bind, môi trường optimizer. `V$SQLAREA` một dòng mỗi parent; `V$SQL` một dòng mỗi child; `V$SQL_SHARED_CURSOR` giải thích vì sao một child không dùng chung được. [T1]
- **Hard parse** dựng phiên bản thực thi mới: kiểm tra cú pháp, ngữ nghĩa, quyền, chạy optimizer, truy cập library cache và dictionary cache dưới latch. Tài liệu gọi đây là phần tốn tài nguyên nhất; tranh chấp latch làm giảm khả năng chạy đồng thời. **Soft parse** dùng lại. [T1]
- Câu lệnh chỉ khác nhau ở literal là câu lệnh khác nhau, mỗi câu một hard parse. Bind variable cho phép dùng lại cursor và là cách duy nhất loại bỏ SQL injection kiểu nối chuỗi. [T1]
- `CURSOR_SHARING = FORCE` thay literal bằng bind do hệ thống sinh (`:"SYS_B_0"`). Tài liệu nói rõ nó **không** giảm số lần parse, **không** chống SQL injection, làm mất thông tin hữu ích của literal, và không nên dùng làm giải pháp lâu dài. [T1]

Đây là khác biệt lớn với PostgreSQL, nơi plan cache thuộc từng backend và prepared statement chuyển từ *custom plan* sang *generic plan* theo so sánh chi phí qua vài lần chạy đầu. ◇ Trên Oracle, một plan là tài sản **của cả instance**: lợi về chi phí parse, hại ở chỗ một plan tồi lan ra mọi session.

### 4.4 Bind peeking và adaptive cursor sharing

**Bind peeking.** Ở lần hard parse, optimizer nhìn giá trị bind và ước lượng cardinality như thể đó là literal. Plan được chọn theo giá trị đầu tiên đó và có thể không hợp với giá trị khác. [T1]

**Adaptive cursor sharing (ACS)** cho phép một câu có bind dùng nhiều plan [T1]:

1. Lần hard parse đầu peek bind; nếu bind nằm trong điều kiện bằng hoặc khoảng mà optimizer đã dùng để ước lượng cardinality, cursor được đánh dấu **bind-sensitive**.
2. Các lần chạy sau với giá trị khác được theo dõi, so sánh thống kê thực thi.
3. Thống kê lệch đáng kể → cursor thành **bind-aware**. Lần chạy kế với giá trị mới được hard parse và sinh child mới; child cũ bị đánh dấu `IS_SHAREABLE = N`.
4. Với cursor bind-aware, mỗi giá trị bind được quy ra selectivity và so với **khoảng selectivity** lưu cho từng child: nằm trong khoảng thì dùng child đó, ngoài khoảng thì hard parse.
5. Child mới có plan trùng child cũ thì hai child được **gộp**, khoảng selectivity nới rộng.

Quan sát bằng các cột `IS_BIND_SENSITIVE`, `IS_BIND_AWARE`, `IS_SHAREABLE` của `V$SQL` và các view `V$SQL_CS_HISTOGRAM`, `V$SQL_CS_SELECTIVITY`, `V$SQL_CS_STATISTICS`. ACS không áp dụng cho bind kiểu collection hoặc khi số bind vượt một giới hạn nội bộ (tài liệu không nêu con số). [T1]

### 4.5 Plan thích nghi lúc chạy

Với `OPTIMIZER_ADAPTIVE_PLANS = TRUE` (mặc định), plan có thể chứa hai nhánh con cho một phép join và một *statistics collector*: lần chạy đầu, collector đếm hàng từ đầu vào bên trái; dưới ngưỡng thì chạy nested loops, trên ngưỡng thì hash join. Plan cuối cùng được lưu vào child cursor cho các lần sau. [T2]

`OPTIMIZER_ADAPTIVE_STATISTICS` mặc định `FALSE`; bật lên sẽ kích hoạt SQL plan directive, statistics feedback cho join và dynamic sampling thích nghi. *Statistics feedback* cho một bảng (so cardinality ước lượng với thực tế sau lần chạy đầu rồi tối ưu lại) vẫn hoạt động khi tham số này tắt. [T2]

**SQL plan management** lưu *SQL plan baseline*: tập plan đã được chấp nhận cho một câu lệnh, để plan mới chỉ được dùng sau khi chứng minh tốt hơn. [T2]

### 4.6 Đọc execution plan

- `EXPLAIN PLAN` cho biết plan **sẽ** được chọn trong môi trường lúc explain; nó có thể khác plan thật, nhất là khi có bind (kiểu và giá trị bind khác, tham số phiên khác). [T5]
- Plan **thật** nằm trong cursor cache: `DBMS_XPLAN.DISPLAY_CURSOR`. Với `STATISTICS_LEVEL = ALL` và `FORMAT => 'ALLSTATS LAST'` (trang tài liệu dùng `'+ALLSTATS'`), kết quả có cả `E-Rows` (ước lượng) và `A-Rows` (thực tế) cho từng bước. [T5]
- **Thứ tự đọc:** thực thi bắt đầu từ bước không có con (thụt sâu nhất, trên cùng trong nhóm); mỗi bước lấy hàng từ các con và đẩy lên cha. [T5]
- **Predicate:** `access(...)` là điều kiện dùng để định vị (đi index, khoá hash join); `filter(...)` là điều kiện áp lên hàng **sau khi** đã lấy ra. [T5] Một điều kiện bạn tưởng là access mà hiện ở filter (ví dụ do ép kiểu ngầm trên cột) nghĩa là index không được dùng để thu hẹp.
- `Pstart`/`Pstop` cho biết partition pruning; `'+ADAPTIVE'` hiện cả nhánh bị loại của adaptive plan. [T5]

Quy trình chẩn đoán gọn: tìm **bước sớm nhất** (sâu nhất) mà `E-Rows` và `A-Rows` chênh nhau từ một bậc độ lớn trở lên. Mọi quyết định phía trên bước đó (thứ tự join, kiểu join) đều dựa trên con số sai.

---

## 5. Những vấn đề hóc búa

### 5.1 Database "treo" vì redo log không xoay được

**Hiện tượng.** Mọi lệnh ghi đứng im, lệnh đọc vẫn chạy. CPU gần 0. Không có session nào giữ khoá bất thường.

**Cơ chế.** LGWR cần sang group kế tiếp nhưng group đó chưa được phép ghi đè: checkpoint chưa đi qua (DBWn ghi không kịp), hoặc chưa archive xong (đích archive đầy, ARCn lỗi). [O4][R1] Mọi thay đổi đều cần redo, nên mọi session ghi xếp hàng sau LGWR.

**Đo.** Wait event `log file switch (archiving needed)` hoặc `log file switch (checkpoint incomplete)`; tài liệu chỉ dẫn xem alert log để tìm lỗi ghi archive. [R2] `SELECT group#, sequence#, status, archived FROM v$log` cho thấy mọi group không-`CURRENT` đều `ACTIVE` hoặc `ARCHIVED = NO`.

**Xử lý.** Giải phóng hoặc mở rộng đích archive (với ARCHIVELOG, đây là cảnh báo dung lượng quan trọng nhất của cả hệ thống). Với checkpoint incomplete lặp lại: thêm group hoặc tăng kích thước redo log, đúng như tài liệu khuyên. [R1] Giám sát tần suất log switch trong giờ cao điểm.

### 5.2 `NOLOGGING`: nhanh hôm nay, mất dữ liệu ngày restore

**Hiện tượng.** Sau khi restore và recover, một số bảng báo block hỏng logic; standby có bảng không đọc được.

**Cơ chế.** Các bảng đó từng được nạp direct-path ở chế độ `NOLOGGING`: redo không chứa nội dung block, nên media recovery không dựng lại được. [R1]

**Xử lý.** Bật `FORCE LOGGING` ở mức CDB khi có standby hoặc yêu cầu phục hồi tới thời điểm bất kỳ. [R1] Nếu buộc phải nạp `NOLOGGING` vì tốc độ, backup ngay các data file liên quan sau khi nạp. ◇

### 5.3 Chờ TX mà không ai sửa hàng của mình

**Hiện tượng.** Phiên treo ở wait event họ `enq: TX`, nhưng hàng nó định sửa không bị ai sửa.

**Cơ chế.** TX enqueue là điểm chờ chung cho nhiều tình huống "phải đợi một transaction khác kết thúc":

| Tình huống | Vì sao phải chờ transaction kia | Nguồn |
|---|---|---|
| Hai phiên chèn cùng giá trị vào unique/primary key | Chưa biết phiên trước commit hay rollback nên chưa kết luận được có trùng không | [R2] |
| Sửa các hàng thuộc cùng một đoạn bitmap index | Một entry bitmap phủ nhiều hàng; khoá entry là khoá cả dải | [R2] |
| Block hết chỗ cho entry ITL | Phải đợi một transaction đang có entry trong block kết thúc (`enq: TX - allocate ITL entry`) | ◇ tên event; cơ chế ITL xem REL-ORA-01 |
| Transaction kia đã rollback tới savepoint | TX chỉ nhả khi transaction kết thúc hẳn | [O8] |

**Đo.** `V$SESSION` (`BLOCKING_SESSION`, `EVENT`, `ROW_WAIT_OBJ#`) và `V$LOCK`: bên chờ có `REQUEST` = 6 (cùng sửa/xoá một hàng) hoặc 4 (trùng unique/primary key, ITL, bitmap). Ba nguyên nhân của `enq: TX - row lock contention` theo [R2], bảng mã mode theo [L1]; hai trang này **không** gán mode cho từng nguyên nhân. Phép gán 6/4 lấy từ *Performance Tuning Guide* 10g Release 2 [R3], một tài liệu cũ; tôi không tìm thấy câu tương đương trong bộ tài liệu 26ai.

**Xử lý.** Unique key: tránh để hai luồng tranh cùng khoá tự nhiên, dùng sequence. Bitmap index: không dùng trên bảng OLTP có DML đồng thời. ITL: tăng `INITRANS` (mặc định 1 cho bảng, 2 cho index [O9]). Savepoint: đừng giữ transaction mở lâu sau `ROLLBACK TO SAVEPOINT`.

### 5.4 Deadlock và khoá ngoại không index

**Hiện tượng.** `ORA-00060` xuất hiện rải rác trên một bảng con sau khi thêm chức năng xoá ở bảng cha; hoặc thông lượng insert vào bảng con sụt mỗi khi có job dọn bảng cha.

**Cơ chế.** Mỗi lần xoá một hàng cha, phiên xoá xin khoá toàn bảng con (mục 3.5). Phiên khác đang có DML chưa commit trên bảng con giữ khoá row-exclusive, không tương thích, nên phiên xoá phải chờ. Trong lúc nó chờ, mọi yêu cầu DML mới trên bảng con xếp hàng sau nó. Hai phiên vừa xoá cha vừa chèn con theo thứ tự ngược nhau tạo thành chu trình. [O8]

**Đo.** Trace file sinh cùng ORA-00060 có *deadlock graph* nêu loại tài nguyên; tài nguyên `TM` (thay vì `TX`) là dấu hiệu khoá bảng, thường do khoá ngoại không index. ◇ Truy vấn data dictionary (`DBA_CONSTRAINTS`, `DBA_CONS_COLUMNS`, `DBA_IND_COLUMNS`) để liệt kê khoá ngoại mà các cột không là tiền tố của index nào.

**Xử lý.** Tạo index trên mọi khoá ngoại có bảng cha bị xoá hoặc đổi khoá. Với deadlock nói chung: thống nhất thứ tự khoá (sắp theo khoá chính trước khi cập nhật lô), và ở tầng ứng dụng khi gặp ORA-00060 phải **rollback cả transaction** rồi mới thử lại.

### 5.5 Plan đổi theo giá trị bind đầu tiên

**Hiện tượng.** Sau khi khởi động lại, hoặc sau đêm thu thập statistics, một câu truy vấn đang chạy vài mili-giây bỗng mất hàng chục giây cho mọi người dùng. Không ai đổi code.

**Cơ chế.** Cursor bị loại khỏi shared pool hoặc bị invalidate (thu thập statistics, DDL). Lần hard parse kế tiếp peek trúng một giá trị không điển hình (ví dụ trạng thái chiếm 95% bảng), sinh plan full scan, và plan đó được **mọi session** dùng lại. [T1]

**ACS chữa tới đâu.** Nó chỉ kích hoạt sau khi đã quan sát lần chạy lệch, nên luôn có ít nhất một lần chạy tồi; trạng thái "đã học" mất khi cursor bị loại; và nó cần histogram để thấy dữ liệu lệch. [T1][T3]

**Đo.** `V$SQL` cho `sql_id`: nhiều child với `PLAN_HASH_VALUE` khác nhau; `DBMS_XPLAN.DISPLAY_CURSOR` với format có `PEEKED_BINDS` cho biết giá trị đã peek. ◇ (tuỳ chọn format này không có trên trang tôi đọc.)

**Xử lý.** (1) Có histogram đúng trên cột lệch. (2) Tách câu lệnh cho hai lớp giá trị khác hẳn nhau (hai văn bản SQL → hai cursor). (3) Cố định plan bằng SQL plan baseline cho các câu sống còn. [T2] (4) Dùng invalidation trễ khi thu thập statistics để các cursor không cùng hard parse một lúc: `CURSOR_INVALIDATION = DEFERRED` rải thời điểm parse lại. [T1]

### 5.6 Bão hard parse

**Hiện tượng.** CPU 100%, `latch: shared pool` và các event `cursor: …`/`library cache: …` đứng đầu, thêm session thì thông lượng giảm. ◇ tên `latch: shared pool`.

**Cơ chế.** SQL nối literal sinh vô số parent cursor; mỗi cái một hard parse, mỗi hard parse cấp phát trong shared pool dưới latch (không xếp hàng) và mutex. [T1][O8] Một nguồn khác: thu thập statistics hay DDL invalidate hàng loạt cursor cùng lúc, mọi session cùng parse lại.

**Đo.** `V$SQLAREA`: rất nhiều câu chỉ chạy một lần, giống nhau trừ literal. Wait event `cursor: pin S wait on X` (một phiên xin mutex chia sẻ trên cursor mà phiên khác đang giữ độc quyền) cho thấy nhiều phiên chờ **cùng một** cursor đang được parse. [R2]

**Xử lý.** Bind variable; statement cache phía client để giảm cả soft parse. `CURSOR_SHARING = FORCE` chỉ là băng dán tạm, với các hạn chế tài liệu đã nêu. [T1]

### 5.7 Ước lượng cardinality sai

**Hiện tượng.** Plan chọn nested loops với ước lượng 1 hàng, thực tế 2 triệu hàng.

**Nguyên nhân ở mức cơ chế.**
- **Cột tương quan.** Optimizer nhân selectivity của từng điều kiện như thể độc lập. `city = 'Hà Nội' AND country = 'VN'` bị ước lượng thấp gấp nhiều lần. Chữa bằng *extended statistics* dạng column group. [T4]
- **Dữ liệu lệch, không có histogram** (cột chưa từng được truy vấn trước lần thu thập). [T3]
- **Statistics cũ:** giá trị mới nằm ngoài khoảng min–max đã ghi (cột ngày tăng dần) bị ước lượng gần 0. ◇
- **Hàm bọc cột** hoặc ép kiểu ngầm: optimizer không dùng được statistics của cột. ◇

**Đo.** So `E-Rows` và `A-Rows` (mục 4.6). [T5]

**Xử lý.** Sửa nguồn thông tin (statistics, histogram, column group) trước khi nghĩ tới hint. Hint ghi đè quyết định mà không sửa ước lượng, nên các quyết định khác trong cùng plan vẫn dựa trên số sai.

---

## 6. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Các lab dưới đây CHƯA được chạy
> Sandbox viết bài không cài được Oracle. Kết quả ghi dưới là **kỳ vọng theo tài liệu**. Cần quyền DBA cho các view `V$`.

**Lab 1 — Vòng xoay redo.**

```sql
SELECT group#, sequence#, bytes/1024/1024 mb, members, archived, status FROM v$log;
ALTER SYSTEM SWITCH LOGFILE;
SELECT group#, sequence#, archived, status FROM v$log;   -- group cũ: ACTIVE, sau checkpoint: INACTIVE
ALTER SYSTEM CHECKPOINT;
SELECT group#, status FROM v$log;
```

**Lab 2 — Ai chặn ai.**

```sql
-- A
CREATE TABLE inv (id NUMBER PRIMARY KEY, qty NUMBER);
INSERT INTO inv VALUES (1, 10); INSERT INTO inv VALUES (2, 10); COMMIT;
UPDATE inv SET qty = qty - 1 WHERE id = 1;
-- B
UPDATE inv SET qty = qty - 1 WHERE id = 1;               -- treo
-- C (DBA)
SELECT sid, type, id1, id2, lmode, request, block FROM v$lock WHERE type IN ('TX','TM') ORDER BY type, sid;
SELECT sid, blocking_session, event FROM v$session WHERE blocking_session IS NOT NULL;
```

Kỳ vọng: hai dòng `TM` mode 3 (A và B); một dòng `TX` của A với `LMODE = 6, BLOCK = 1`; một dòng `TX` của B với `REQUEST = 6`; event của B là `enq: TX - row lock contention`.

**Lab 3 — Deadlock chỉ rollback câu lệnh.**

```sql
-- A: UPDATE inv SET qty = 0 WHERE id = 1;
-- B: UPDATE inv SET qty = 0 WHERE id = 2;
-- A: UPDATE inv SET qty = 0 WHERE id = 2;   -- chờ
-- B: UPDATE inv SET qty = 0 WHERE id = 1;   -- tạo chu trình
-- Một phiên nhận ORA-00060. Ở phiên đó: SELECT * FROM inv;  → vẫn thấy thay đổi đầu tiên của chính nó, chưa commit.
-- Phiên kia vẫn treo cho tới khi phiên nhận lỗi ROLLBACK.
```

**Lab 4 — Khoá ngoại không index.**

```sql
CREATE TABLE parent (id NUMBER PRIMARY KEY);
CREATE TABLE child  (id NUMBER PRIMARY KEY, pid NUMBER REFERENCES parent);
INSERT INTO parent VALUES (1); INSERT INTO parent VALUES (2); COMMIT;
-- A: INSERT INTO child VALUES (10, 1);      (chưa commit: giữ TM mode 3 trên CHILD)
-- B: DELETE FROM parent WHERE id = 2;       → kỳ vọng TREO, xin TM trên CHILD
-- C: xem v$lock như Lab 2
-- A: COMMIT;  rồi  CREATE INDEX child_pid_ix ON child(pid);  lặp lại → B không treo
```

**Lab 5 — Bind peeking và ACS.**

```sql
CREATE TABLE ord AS
SELECT level id, CASE WHEN MOD(level,1000)=0 THEN 'CANCELLED' ELSE 'DONE' END status, RPAD('x',100) pad
FROM dual CONNECT BY level <= 500000;
CREATE INDEX ord_status_ix ON ord(status);
SELECT COUNT(*) FROM ord WHERE status = 'DONE';          -- để cột được ghi vào col_usage
EXEC DBMS_STATS.GATHER_TABLE_STATS(user,'ORD');          -- kỳ vọng có frequency histogram trên STATUS
VARIABLE s VARCHAR2(10)
EXEC :s := 'CANCELLED'
SELECT /* acs */ COUNT(pad) FROM ord WHERE status = :s;
EXEC :s := 'DONE'
SELECT /* acs */ COUNT(pad) FROM ord WHERE status = :s;  -- chạy 2–3 lần
SELECT child_number, executions, buffer_gets, is_bind_sensitive, is_bind_aware, is_shareable, plan_hash_value
FROM   v$sql WHERE sql_text LIKE 'SELECT /* acs */%';
```

Kỳ vọng: ban đầu một child (index range scan, bind-sensitive = Y); sau vài lần chạy với `'DONE'` xuất hiện child thứ hai (full scan, bind-aware = Y), child đầu `IS_SHAREABLE = N`.

**Lab 6 — E-Rows và A-Rows.**

```sql
ALTER SESSION SET statistics_level = ALL;
SELECT COUNT(pad) FROM ord WHERE status = 'CANCELLED' AND MOD(id,1000) = 0;   -- hai điều kiện tương quan hoàn toàn
SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(FORMAT => 'ALLSTATS LAST'));
```

Kỳ vọng: `E-Rows` thấp hơn `A-Rows` nhiều lần, vì selectivity của hai điều kiện bị nhân với nhau.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Redo chỉ chứa thay đổi đã commit?"
> Không. Nó chứa mọi thay đổi, kể cả của transaction chưa commit và thay đổi trên undo. [O4]

> [!question]- "Data file còn trống thì database không thể dừng vì hết chỗ?"
> Đầy đích archive là đủ để mọi lệnh ghi đứng lại, vì LGWR không được ghi đè group chưa archive. [R1]

> [!question]- "Oracle có bảng lock chứa mọi hàng đang bị khoá, xem trong `V$LOCK`?"
> `V$LOCK` chỉ có enqueue (TX, TM…). Một transaction khoá một triệu hàng vẫn chỉ có một dòng TX. Hàng nào bị khoá thì chỉ block biết. [O8][L1]

> [!question]- "ORA-00060 đã tự rollback transaction của tôi?"
> Chỉ câu lệnh gặp lỗi bị rollback. Transaction còn mở và còn giữ khoá. [O8]

> [!question]- "Khoá ngoại chỉ cần index khi hay join theo nó?"
> Trên Oracle, thiếu index còn gây khoá toàn bảng con khi sửa/xoá khoá chính ở bảng cha. [O8]

> [!question]- "`EXPLAIN PLAN` cho biết plan đang chạy?"
> Nó cho plan của một lần tối ưu giả định trong phiên hiện tại; plan thật nằm trong cursor cache và có thể khác, nhất là với bind. [T5]

> [!question]- "Cost cao hơn nghĩa là câu chậm hơn?"
> Cost chỉ để so các plan của cùng một câu; không so được giữa các câu. [T2]

> [!question]- "`CURSOR_SHARING = FORCE` thay được bind variable?"
> Nó không giảm số lần parse, không chống SQL injection, và làm mất thông tin literal có ích cho optimizer. [T1]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Database ARCHIVELOG có 3 group 200 MB. Batch sinh 2 GB redo trong 1 phút, đích archive là NFS chậm. Dự đoán triệu chứng và cách chữa.
> Log switch khoảng 6 giây một lần; ARCn không chép kịp; LGWR quay vòng gặp group chưa archive → `log file switch (archiving needed)`, mọi lệnh ghi khựng từng đợt. Chữa: redo log lớn hơn và nhiều group hơn để hấp thụ đỉnh, đích archive nhanh hơn, giảm redo của batch.

> [!question]- Câu 2. Phiên B chờ phiên A trên một hàng. A chạy `ROLLBACK TO SAVEPOINT` huỷ đúng thay đổi trên hàng đó. B có chạy tiếp không?
> Không. B ngủ trên TX enqueue của A, thứ chỉ nhả khi A commit hoặc rollback toàn bộ. Một phiên thứ ba tới sau lại có thể lấy được hàng đó trước B.

> [!question]- Câu 3. Vì sao hai `INSERT` vào hai hàng khác nhau có thể chờ nhau?
> Cùng giá trị unique key (phải chờ biết phiên trước commit hay không); cùng đoạn bitmap index; hoặc block (thường là leaf block của index) hết chỗ cho entry ITL.

> [!question]- Câu 4. Câu truy vấn với bind có histogram trên cột lệch. Lần đầu sau restart chạy với giá trị phổ biến. Chuyện gì xảy ra với người dùng giá trị hiếm, và khi nào khá lên?
> Plan đầu là full scan (peek giá trị phổ biến); người dùng giá trị hiếm chịu full scan. Cursor là bind-sensitive; sau khi các lần chạy với giá trị hiếm cho thống kê lệch, cursor thành bind-aware và lần kế sinh child dùng index.

> [!question]- Câu 5. Trong plan, một điều kiện trên cột có index hiện ở `filter` thay vì `access`. Nêu hai nguyên nhân.
> Cột bị bọc hàm hoặc bị ép kiểu ngầm (so `VARCHAR2` với số); hoặc cột không phải cột dẫn đầu của index đang dùng nên chỉ lọc được sau khi đã đọc entry.

> [!question]- Câu 6. Vì sao hint sửa được triệu chứng nhưng thường không sửa được plan?
> Hint ép một quyết định (đường truy cập, kiểu join) nhưng không sửa cardinality ước lượng; các quyết định còn lại vẫn dựa trên số sai. Sửa statistics/histogram/column group mới sửa gốc.

---

## 9. Checklist thực hành

- [ ] Biết chế độ `ARCHIVELOG`/`FORCE LOGGING` của database và có cảnh báo dung lượng đích archive.
- [ ] Redo log đủ lớn để log switch không dày đặc lúc cao điểm; mỗi group có từ hai member trên thiết bị khác nhau.
- [ ] Mọi khoá ngoại có bảng cha bị xoá hoặc đổi khoá đều có index.
- [ ] Ứng dụng xử lý `ORA-00060` bằng rollback cả transaction rồi thử lại, có giới hạn số lần.
- [ ] Cập nhật theo lô luôn theo một thứ tự khoá cố định.
- [ ] Không có bitmap index trên bảng OLTP.
- [ ] Mọi câu OLTP dùng bind; không dựa vào `CURSOR_SHARING = FORCE`.
- [ ] Với câu quan trọng: đã xem plan **thật** bằng `DISPLAY_CURSOR`, so `E-Rows` với `A-Rows`.
- [ ] Cột lệch dùng trong điều kiện có histogram; cột tương quan có column group.
- [ ] Biết lịch thu thập statistics và cách cursor bị invalidate sau đó.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]]. Bài kế tiếp REL-ORA-04 bàn về RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Điều kiện LGWR ghi; write-ahead | O2 |
| Redo record gồm change vector cho data block, undo block, transaction table; redo chứa cả transaction chưa commit và undo; redo thread; điều kiện tái sử dụng group; archived redo log và công dụng | O4 |
| Hai pha instance recovery; SMON; vị trí checkpoint | O5 |
| Row lock trong block; trình tự kiểm tra khoá của transaction tới sau; không lock escalation; các mode khoá bảng; chờ tiếp sau rollback to savepoint; deadlock rollback một câu lệnh; quy tắc khoá ngoại không index và có index; parse lock; latch (spin, không xếp hàng), mutex | O8 |
| Mặc định `INITRANS` | O9 |
| Tối thiểu hai group, 4 MB; trạng thái CURRENT/ACTIVE/INACTIVE; block size redo; hành vi khi member hỏng; `ARCHIVE_LAG_TARGET`; tạm dừng khi group chưa archive; khuyên thêm group; `FORCE LOGGING`, `NOLOGGING` không phục hồi được | R1 |
| Mô tả các wait event `log file switch (…)`, `enq: TX - row lock contention` (ba nguyên nhân), `cursor: pin S wait on X`, `log file sync` | R2 |
| Cột và bảng mã mode của `V$LOCK` | L1 |
| Gán mode cho chờ TX: 6 khi chờ khoá hàng; 4 khi chờ ITL, trùng khoá unique, bitmap index (tài liệu 10.2) | R3 |
| Văn bản, nguyên nhân, hành động của ORA-00060 | E2 |
| Parent/child cursor; `V$SQLAREA`, `V$SQL`, `V$SQL_SHARED_CURSOR`; hard/soft parse; literal và SQL injection; `CURSOR_SHARING`; bind peeking; các bước adaptive cursor sharing và view liên quan; invalidation trễ | T1 |
| Ba khối optimizer; selectivity, cardinality, cost; adaptive plans và mặc định; adaptive statistics và mặc định; statistics feedback; SQL plan management | T2 |
| Histogram: giả định phân bố đều, điều kiện tự tạo, 254 bucket, tiêu chí frequency/top-frequency/hybrid/height-balanced | T3 |
| Các loại statistics; clustering factor; `DBMS_STATS`; tác vụ tự động và tần suất cao 15 phút; online statistics cho bulk load; dynamic statistics mặc định 2; column group; real-time statistics mặc định tắt | T4 |
| `EXPLAIN PLAN` có thể khác plan thật; `DBMS_XPLAN.DISPLAY_CURSOR`; `STATISTICS_LEVEL = ALL`; E-Rows/A-Rows; thứ tự đọc; access/filter; `+ADAPTIVE` | T5 |
| ◇ Full-page write, khoá trên transaction ID, huỷ cả transaction khi deadlock, hành vi FK và plan cache của PostgreSQL; `NOARCHIVELOG` không recover tới hiện tại; tên event `enq: TX - allocate ITL entry`, `latch: shared pool`; deadlock graph với tài nguyên TM; format `PEEKED_BINDS` và `ALLSTATS LAST`; ước lượng ngoài khoảng min–max; hàm bọc cột; mode chính xác của khoá bảng con trong Lab 4 | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **O2** — Oracle AI Database Concepts 26ai, *Process Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/process-architecture.html
- **O4** — Concepts, *Physical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/physical-storage-structures.html
- **O5** — Concepts, *Oracle Database Instance*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/oracle-database-instance.html
- **O8** — Concepts, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **O9** — SQL Language Reference, *physical_attributes_clause*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/physical_attributes_clause.html
- **R1** — Database Administrator's Guide, *Managing the Redo Log*: https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-the-redo-log.html
- **R2** — Database Reference, *Descriptions of Wait Events*: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html
- **L1** — Database Reference, `V$LOCK`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/V-LOCK.html
- **R3** — Database Performance Tuning Guide 10g Release 2, *Instance Tuning Using Performance Views* (mục TX enqueue): https://docs.oracle.com/cd/B19306_01/server.102/b14211/instance_tune.htm
- **E2** — Oracle Database Error Help, ORA-00060: https://docs.oracle.com/en/error-help/db/ora-00060/
- **T1** — SQL Tuning Guide, *Improving Real-World Performance Through Cursor Sharing*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/improving-rwp-cursor-sharing.html
- **T2** — SQL Tuning Guide, *Query Optimizer Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/query-optimizer-concepts.html
- **T3** — SQL Tuning Guide, *Histograms*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/histograms.html
- **T4** — SQL Tuning Guide, *Optimizer Statistics Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/optimizer-statistics-concepts.html
- **T5** — SQL Tuning Guide, *Generating and Displaying Execution Plans*: https://docs.oracle.com/en/database/oracle/oracle-database/26/tgsql/generating-and-displaying-execution-plans.html

> Lưu ý trung thực: (1) Tôi **không chạy** lab nào; mọi "kỳ vọng" là suy ra từ tài liệu. Riêng Lab 4 và Lab 5 phụ thuộc chi tiết phiên bản (mode khoá bảng con; số lần chạy cần để ACS kích hoạt) nên kết quả thật có thể lệch. (2) Trang *Concepts* mô tả row-exclusive là khoá của transaction đã sửa hàng **hoặc** đã chạy `SELECT … FOR UPDATE`, còn row-share chỉ được mô tả chung chung; tôi ghi theo đúng trang đó, khác với nhiều tài liệu cũ gán `SELECT … FOR UPDATE` cho row-share. (3) Trang `V$LOCK` không giải thích `ID1`/`ID2` cho TX và TM; cách đọc "TM: `ID1` = object_id; TX: `ID1`/`ID2` mã hoá undo segment, slot, sequence" là kiến thức nền ◇. (4) Trang wait event dài, công cụ chỉ trả về một phần; các event `enq: TX - allocate ITL entry`, `enq: TM - contention`, `latch: shared pool` không nằm trong phần tôi đọc được. (5) Tài liệu không nêu giới hạn số bind của ACS; con số "14" lưu truyền trên mạng không được trang 26ai xác nhận nên không đưa vào bài. (6) Ngưỡng 10% cho statistics "cũ" (`STALE_PERCENT`) và lịch maintenance window không có trên trang tôi đọc nên không nêu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02 Oracle: read consistency và undo]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04 Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02 Oracle: read consistency và undo]] · [[Database-Mastery/03-Relational/SQL-Server/REL-MS-02-SQL-Server-Khoa-Lock-Escalation-RCSI-Va-Snapshot-Isolation|REL-MS-02 SQL Server: khoá, lock escalation, RCSI và snapshot isolation]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
