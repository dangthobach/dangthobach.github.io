---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, oracle, relational, mvcc, undo, scn, read-consistency, ora-01555, snapshot-isolation, flashback, learning]
aliases: [Oracle read consistency, Oracle undo, Oracle SCN, ORA-01555, snapshot too old, Oracle MVCC, Oracle serializable, Oracle flashback, delayed block cleanout]
---

# REL-ORA-02 — Oracle: read consistency và undo

> **Bài này dành cho ai?** Bạn hiểu MVCC của PostgreSQL (tuple có `xmin`/`xmax`, VACUUM dọn) và muốn biết Oracle đạt cùng mục tiêu bằng một cơ chế gần như ngược lại: block chỉ giữ bản mới nhất, bản cũ được **dựng lại** từ undo khi cần. Bạn cũng muốn hiểu tận gốc lỗi `ORA-01555 snapshot too old` thay vì chỉ "tăng undo retention".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bài này dựa trên cấu trúc block, ITL và undo segment đã giới thiệu ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một câu `SELECT` chạy hai giờ trên bảng đang bị ghi liên tục trả về dữ liệu của thời điểm nào, và Oracle lấy dữ liệu đó ở đâu ra?
> 2. Vì sao lỗi `ORA-01555` rơi vào **người đọc** trong khi nguyên nhân là **người ghi**?
> 3. Vì sao một `SELECT` thuần tuý có thể sinh redo?
> 4. `SERIALIZABLE` của Oracle có thật sự cho kết quả như chạy tuần tự không?
> 5. Trong `READ COMMITTED`, một `UPDATE … WHERE status = 'NEW'` bị chặn bởi transaction khác; khi được chạy tiếp nó dùng giá trị `status` nào để quyết định?
> 6. Vì sao truy vấn dài trên PostgreSQL làm bảng phình, còn trên Oracle thì làm chính truy vấn đó chết?

> [!summary] TL;DR (8 dòng)
> 1. Mọi thay đổi được đánh thứ tự bằng **SCN**. Mỗi truy vấn có một *snapshot SCN* và chỉ thấy dữ liệu đã commit tại SCN đó.
> 2. Data block chỉ chứa **trạng thái mới nhất**. Gặp block mới hơn snapshot, Oracle chép block sang buffer khác và **áp undo ngược lại** cho tới khi ra bản *consistent read (CR)*.
> 3. Đọc không khoá, không chờ ghi; ghi không chờ đọc. Cái giá: undo phải còn đó khi người đọc cần.
> 4. Undo là **vòng tròn có hạn**: hết retention thì được ghi đè. Truy vấn cần đúng phần đã bị ghi đè sẽ nhận `ORA-01555`.
> 5. Commit không quay lại dọn mọi block. Block còn dấu vết transaction cũ được người tới sau dọn (**delayed block cleanout**), và việc dọn đó sinh redo.
> 6. `READ COMMITTED` (mặc định) cho nhất quán theo **câu lệnh**; `SERIALIZABLE` cho nhất quán theo **transaction** nhưng thực chất là *snapshot isolation*, vẫn để lọt write skew.
> 7. DML trong `READ COMMITTED` tìm hàng bằng bản CR rồi sửa bản current; nếu hai bản lệch nhau ở cột điều kiện thì câu lệnh **rollback và chạy lại** (statement restart).
> 8. Flashback Query, Version Query, Flashback Table chỉ là cùng cơ chế CR với một SCN do bạn chỉ định, nên chịu cùng giới hạn của undo.

---

## 0. Ẩn dụ: bảng tin có sổ "bản trước khi sửa"

Một bảng tin lớn có nhiều ô. Ai sửa một ô thì trước hết chép nội dung cũ của ô vào **sổ lưu** kèm số thứ tự lần sửa, rồi mới viết đè lên bảng. Bảng luôn chỉ có bản mới nhất.

Một người đến lúc 9 giờ để chép lại toàn bộ bảng, việc mất hai tiếng. Tới ô nào đã bị sửa sau 9 giờ, anh ta lật sổ lưu, lần ngược các lần sửa cho tới khi ra nội dung lúc 9 giờ. Không ai phải chờ ai.

Sổ lưu chỉ có 200 trang, dùng xoay vòng. Nếu trong hai tiếng đó có quá nhiều lần sửa, trang ghi nội dung cũ mà anh ta cần đã bị viết đè. Anh ta không thể hoàn thành bản chép **đúng thời điểm 9 giờ**, và buộc phải bỏ cuộc. Đó là `snapshot too old`.

| Ở bảng tin | Trong Oracle |
|---|---|
| Số thứ tự lần sửa | SCN |
| Bảng chỉ có bản mới nhất | Data block (bản current) |
| Sổ lưu xoay vòng | Undo segment trong undo tablespace |
| Lật sổ lần ngược | Dựng CR block bằng undo record |
| Trang sổ bị viết đè | Undo hết hạn bị tái sử dụng |
| Bỏ cuộc giữa chừng | `ORA-01555` |

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bài bám theo tài liệu **Oracle AI Database 26ai** (bản Long Term Support hiện hành; 19c vẫn còn Premier Support tới 12/2029). Nguồn về phiên bản xem REL-ORA-01.
> - Cơ chế read consistency bằng undo không đổi về bản chất qua nhiều thế hệ; khác biệt theo phiên bản chủ yếu ở quản trị undo (automatic undo management, local undo trong CDB).
> - Phần so sánh dùng tài liệu **PostgreSQL 19** (trang `current` ngày kiểm tra) và **MySQL 8.4**. [P1][M1]

---

## 2. SCN: đồng hồ logic của database

**System change number (SCN)** là số tăng dần mà Oracle dùng để xếp thứ tự mọi sự kiện: tài liệu mô tả SCN là thứ định thứ tự các transaction, và mọi mốc quan trọng đều quy về SCN: savepoint là một SCN, checkpoint là một SCN trong luồng redo, commit sinh ra một *commit SCN*. [O8][O6][O5]

Ba vai trò cần phân biệt:

| SCN | Ghi ở đâu | Dùng để |
|---|---|---|
| **Commit SCN** của transaction | Slot của transaction trong transaction table (header undo segment); được chép vào ITL của block khi block được dọn | Quyết định ai nhìn thấy thay đổi của transaction đó [O6][O8] |
| **Snapshot SCN** của truy vấn | Trong cursor | Mốc "dữ liệu đã commit tại thời điểm này" [O8] |
| **Checkpoint SCN** | Control file, header data file | Mốc bắt đầu recovery [O5] |

Quy tắc nhìn thấy rất gọn: truy vấn với snapshot SCN = *S* thấy thay đổi của transaction *T* khi và chỉ khi *T* đã commit với commit SCN ≤ *S* (hoặc *T* là chính nó). So với PostgreSQL, snapshot là một **con số** thay vì bộ ba (`xmin`, `xmax`, danh sách transaction đang chạy), vì Oracle so sánh theo thứ tự commit chứ không theo thứ tự bắt đầu. ◇

Snapshot SCN được chốt lúc nào tuỳ isolation level [O8]:

- `READ COMMITTED`: lúc **câu lệnh** được mở. Ví dụ của tài liệu: `SELECT` mở ở SCN 1000 thì nhất quán tại SCN 1000 dù chạy bao lâu.
- `SERIALIZABLE` và `READ ONLY`: lúc **transaction** bắt đầu.
- Flashback Query (`AS OF`): do bạn chỉ định.

---

## 3. Undo: nơi ở của quá khứ

Mỗi lần sửa, Oracle ghi một *undo record* vào undo segment mà transaction đang gắn. Undo giữ giá trị cũ của các transaction chưa commit hoặc mới commit gần đây. [O8] Undo segment gồm:

- **Header** chứa **transaction table**: mỗi transaction chiếm một slot, ghi trạng thái (đang chạy hay đã commit) và commit SCN. Transaction ID chính là (số undo segment, slot, sequence). [O6]
- **Undo block** chứa undo record. Extent của segment nối thành vòng; transaction viết vào extent hiện tại, và chỉ khi extent kế tiếp còn dữ liệu của transaction **đang chạy** thì segment mới xin thêm extent. [O3]

Sau khi transaction commit, undo của nó không còn cần cho rollback, nhưng còn cần cho người đọc. Tài liệu quản trị chia undo đã commit thành hai loại [U1]:

- **Unexpired**: trẻ hơn *undo retention* hiện hành, được giữ cho consistent read và Flashback.
- **Expired**: già hơn retention, chỗ của nó được phép ghi đè.

Cộng với undo của transaction đang chạy (**active**, không bao giờ bị ghi đè), ta có ba trạng thái. ◇ Tên `ACTIVE`/`UNEXPIRED`/`EXPIRED` là giá trị cột `STATUS` của `DBA_UNDO_EXTENTS`; trang tôi đọc chỉ nói view này cho biết trạng thái từng extent mà không liệt kê giá trị.

Điểm mấu chốt: **không có tiến trình nào theo dõi xem còn truy vấn nào cần một undo record hay không.** Việc giữ undo dựa trên **thời gian** (retention), không dựa trên snapshot cũ nhất đang sống. Đây là khác biệt thiết kế lớn nhất so với PostgreSQL và InnoDB, và là nguồn gốc của ORA-01555.

---

## 4. Dựng consistent-read block

![[Database-Mastery/assets/dbm-rel-ora-02-dung-cr-block.svg]]

Khi truy vấn đọc một block [O8]:

1. Lấy block trong buffer cache (hoặc đọc từ đĩa). Xem các entry **ITL** ở header: mỗi entry cho biết một transaction đã sửa block, và trỏ sang transaction table để biết transaction đó đã commit chưa, ở SCN nào.
2. Nếu mọi thay đổi trên block đều thuộc transaction đã commit ở SCN ≤ snapshot: dùng luôn.
3. Nếu không: **chép block sang một buffer mới** và áp undo vào bản chép để lùi nó về quá khứ. Bản dựng được gọi là *consistent read clone*. Ví dụ trong tài liệu: truy vấn ở SCN 10023 gặp các block mang SCN 10024, và dựng hai clone, một nhất quán tới SCN 10006 và một tới SCN 10021.
4. Bản current không bị đụng tới; writer tiếp tục sửa nó.

Chi tiết của vòng lặp lùi (◇ mức trường, theo *Oracle Core* và quan sát block dump): entry ITL có con trỏ `Uba` tới undo record **mới nhất** mà transaction đó ghi cho block này. Undo record chứa ảnh cũ của phần dữ liệu bị sửa **và nội dung cũ của chính entry ITL**, nên áp xong một record thì entry ITL lộ ra transaction trước đó đã dùng slot ấy, kèm `Uba` của nó. Lặp cho tới khi mọi entry đều "đủ cũ". Nhờ vậy lịch sử của block là một danh sách liên kết ngược xuyên qua undo, đi được bao xa tuỳ undo còn giữ được bao xa.

Ba hệ quả hiệu năng:

- **Chi phí đọc phụ thuộc lượng ghi.** Mỗi bước lùi là một lần truy cập undo block. Một block bị sửa 1000 lần kể từ snapshot đòi 1000 bước. Truy vấn càng chạy lâu trên dữ liệu càng nóng thì càng chậm dần.
- **Buffer cache chứa nhiều bản của cùng một block.** Clone được giữ lại để truy vấn khác có snapshot gần đó dùng chung. ◇
- **Index cũng vậy.** Index block có ITL và được dựng CR giống data block, nên một index-only scan trên Oracle không cần quay lại bảng để kiểm tra khả năng nhìn thấy. ◇ (PostgreSQL cần visibility map cho việc đó; InnoDB phải tra clustered index khi nghi ngờ. [M1])

---

## 5. Commit cleanout và delayed block cleanout

Lúc commit, Oracle **không** quay lại từng block để xoá dấu khoá. Việc bắt buộc duy nhất là ghi commit SCN vào transaction table và ghi commit record ra redo. Sau đó có một bước tuỳ khả năng gọi là *commit cleanout*: nếu block vừa sửa còn trong SGA và không ai đang sửa nó, Oracle xoá thông tin transaction khỏi ITL của block; tài liệu ghi rõ bước này có thể sinh redo. [O6]

Những block không được dọn lúc commit (transaction sửa quá nhiều block, hoặc block đã bị DBWn ghi ra và đẩy khỏi cache) vẫn mang entry ITL "trông như đang chạy". Tài liệu mô tả chuyện gì xảy ra tiếp: transaction ID nằm lại ở header block; transaction tới sau muốn dùng hàng sẽ kiểm tra xem khoá đó còn hiệu lực không, bằng cách tra transaction table. [O8] Nếu transaction kia đã commit, người tới sau **dọn giúp**: ghi commit SCN vào ITL, xoá dấu khoá trên hàng. Đó là **delayed block cleanout**.

Hai hệ quả gây bất ngờ:

- **`SELECT` sinh redo.** Dọn block là sửa block, mà sửa block thì phải có redo. Câu `SELECT` đầu tiên quét một bảng vừa được nạp hàng loạt có thể sinh lượng redo đáng kể và làm bẩn hàng loạt buffer. (Một bài tổng hợp của David Fitzjarrell nêu ngưỡng: lúc commit Oracle chỉ dọn tối đa khoảng 10% buffer cache; con số này tôi chỉ thấy ở nguồn bên thứ ba. [D1])
- **Dọn cần transaction table còn nhớ.** Slot trong transaction table cũng được tái sử dụng. Nếu slot đã bị dùng lại, Oracle phải lùi chính header của undo segment bằng undo để tìm commit SCN, hoặc chấp nhận một cận trên. ◇ Khi không lùi được nữa thì sinh ra biến thể ORA-01555 ở mục 10.2.

PostgreSQL có hiện tượng anh em: *hint bit*. Lần đọc đầu tiên sau khi transaction commit phải tra commit log rồi đặt hint bit trên tuple, làm bẩn page (và sinh WAL nếu bật checksum). ◇ Cùng một ý tưởng: trì hoãn việc đánh dấu "đã commit" tới lúc có người đọc.

---

## 6. Isolation level

Oracle cung cấp ba mức [O8]:

| Mức | Snapshot chốt lúc | Thấy gì | Ghi đụng độ |
|---|---|---|---|
| `READ COMMITTED` (mặc định) | Mỗi câu lệnh bắt đầu | Dữ liệu commit trước khi **câu lệnh** bắt đầu; giữa hai câu có thể thấy non-repeatable read và phantom | Chờ; khi bên kia commit thì tiếp tục trên hàng đã đổi |
| `SERIALIZABLE` | Transaction bắt đầu | Dữ liệu commit trước khi **transaction** bắt đầu, cộng thay đổi của chính nó | Hàng đã bị transaction khác sửa và commit sau khi mình bắt đầu → `ORA-08177` |
| `READ ONLY` | Transaction bắt đầu | Như serializable | Không được ghi; không bao giờ gặp ORA-08177 |

Không có `READ UNCOMMITTED`: Oracle không bao giờ cho đọc dữ liệu chưa commit. Và không có khoá đọc chia sẻ ở bất kỳ mức nào. [O8][K2]

### 6.1 `READ COMMITTED` chặt hơn tên gọi của nó

Ở các hệ dùng khoá đọc, read committed nghĩa là "mỗi hàng đọc được đều đã commit", nhưng các hàng trong **cùng một kết quả** có thể thuộc những thời điểm khác nhau. Tom Kyte minh hoạ bằng phép cộng số dư: truy vấn tính tổng đang chạy thì một giao dịch chuyển 400 từ tài khoản đầu bảng sang tài khoản cuối bảng; hệ khoá-đọc ở read committed sẽ cộng 400 đó hai lần, cho một tổng chưa từng tồn tại. Oracle dựng lại giá trị cũ của tài khoản cuối từ undo và trả tổng đúng tại thời điểm truy vấn bắt đầu, không chờ. [K2]

PostgreSQL cho cùng bảo đảm này (snapshot theo câu lệnh ở Read Committed). ◇

### 6.2 `SERIALIZABLE` thực chất là snapshot isolation

Tài liệu Oracle nói transaction serializable không gặp dirty read, fuzzy read hay phantom. [O8] Ba hiện tượng đó vắng mặt **không** đồng nghĩa với "kết quả tương đương một thứ tự chạy tuần tự". Ví dụ của Kyte: hai bảng `a` và `b` đều rỗng; phiên 1 chèn vào `a` số hàng đếm được ở `b`; phiên 2 chèn vào `b` số hàng đếm được ở `a`; cả hai ở `SERIALIZABLE`, chạy đồng thời rồi commit. Kết quả: cả hai bảng đều có một hàng mang giá trị 0. Không thứ tự tuần tự nào cho ra kết quả đó (chạy tuần tự thì một bên phải thấy 1). [K2]

Đây là **write skew**, dị thường đặc trưng của snapshot isolation (Berenson và cộng sự, *A Critique of ANSI SQL Isolation Levels*, 1995). Oracle chỉ phát hiện xung đột **ghi-ghi trên cùng hàng**; nó không theo dõi phụ thuộc đọc-ghi.

So với PostgreSQL 19 [P1]:

- `REPEATABLE READ` của PostgreSQL chính là snapshot isolation và tương đương `SERIALIZABLE` của Oracle; lỗi tương ứng là `could not serialize access due to concurrent update`.
- `SERIALIZABLE` của PostgreSQL là *Serializable Snapshot Isolation*: thêm predicate lock (`SIReadLock`, không chặn ai) để theo dõi phụ thuộc đọc-ghi và huỷ một transaction khi phát hiện cấu trúc nguy hiểm. Ví dụ write skew ở trên bị PostgreSQL chặn; Oracle thì không.

Khi chuyển ứng dụng giữa hai hệ, đừng ánh xạ tên sang tên. Ánh xạ đúng theo ngữ nghĩa là: Oracle `SERIALIZABLE` ↔ PostgreSQL `REPEATABLE READ`.

### 6.3 `ORA-08177`

Transaction serializable chỉ sửa được hàng nếu mọi thay đổi trước đó trên hàng đã commit **trước khi nó bắt đầu**. Nếu nó chạm vào hàng đã bị sửa và commit sau mốc đó, câu lệnh nhận `ORA-08177: Cannot serialize access for this transaction`. Ứng dụng có thể commit phần đã làm, làm việc khác, hoặc rollback và chạy lại; chạy lại là cách thường dùng. [O8]

Kyte lưu ý một điểm khó chịu: lỗi có thể xuất hiện cả khi hàng bạn sửa **không** bị ai đổi, chỉ cần một hàng khác trên cùng block đã bị sửa. [K2] Lý do nằm ở cơ chế: transaction serializable cần một entry ITL trong block và cần lịch sử block đủ để phán xét, nên độ mịn của phép kiểm tra có lúc là block chứ không phải hàng. ◇ Tài liệu cũ khuyên tăng `INITRANS` cho bảng dùng với serializable; trang 26ai tôi đọc chỉ nói `INITRANS` quyết định lượng lịch sử transaction giữ trong block. [O8]

---

## 7. Write consistency và statement restart

Câu hỏi: trong `READ COMMITTED`, `UPDATE orders SET status = 'PICKED' WHERE status = 'NEW'` tìm hàng theo snapshot lúc câu lệnh bắt đầu. Nếu trong lúc nó chạy, một phiên khác đổi một hàng `NEW` thành `CANCELLED` và commit thì sao? Sửa hàng theo ảnh cũ sẽ ghi đè lên một đơn đã huỷ.

Oracle xử lý bằng hai chế độ đọc trong một câu DML (mô tả của Tom Kyte, có kèm thí nghiệm lặp lại được [K1]):

1. **Tìm** hàng thoả điều kiện bằng *consistent read* tại snapshot của câu lệnh.
2. **Sửa** hàng trên bản *current* của block. Lúc lấy bản current, so các cột trong mệnh đề `WHERE` (và các cột mà row trigger tham chiếu qua `:OLD`/`:NEW`) giữa bản CR và bản current.
3. Nếu khác nhau: câu lệnh **rollback toàn bộ phần đã làm và chạy lại** với snapshot mới. Lần chạy lại này khoá hàng trước rồi mới sửa. ◇ (chi tiết "chuyển sang kiểu `SELECT FOR UPDATE`" theo sách của Kyte.)

Tài liệu chính thức chỉ nói: khi transaction chặn mình commit, transaction đang chờ tiếp tục thao tác trên hàng **đã được thay đổi**; không nhắc tới restart. [O8]

PostgreSQL giải cùng bài toán theo cách khác: sau khi chờ xong, nó đánh giá lại `WHERE` **chỉ trên phiên bản mới của hàng đó**; nếu còn thoả thì sửa tiếp, không thì bỏ qua hàng, và **không** chạy lại cả câu lệnh. [P1] Hệ quả: câu `UPDATE` của PostgreSQL có thể thao tác trên một tập hàng không thuộc về một snapshot duy nhất nào; câu `UPDATE` của Oracle sau restart thì nhất quán với một snapshot, đổi lại là làm lại từ đầu.

Hệ quả thực tế của restart [K1]:

- `BEFORE … FOR EACH ROW` trigger **có thể chạy hai lần cho cùng một hàng**. Thay đổi mang tính transaction của lần đầu được rollback; hiệu ứng ngoài transaction (autonomous transaction ghi log, gửi mail, gọi dịch vụ, ghi file, tăng biến package) thì **không**.
- Câu `UPDATE` lớn trên bảng nóng có thể làm lại nhiều lần, tốn undo/redo gấp bội mà bạn không thấy lỗi nào.

---

## 8. Undo retention: giữ quá khứ bao lâu

- `UNDO_RETENTION` mặc định **900 giây**, đổi được bằng `ALTER SYSTEM`, đặt riêng cho từng PDB nếu CDB ở local undo mode. [U2]
- Oracle **tự chỉnh** retention thực tế, xem ở `V$UNDOSTAT.TUNED_UNDORETENTION`; view này có một dòng cho mỗi 10 phút, giữ 4 ngày. [U1][U2]
- Undo tablespace **`AUTOEXTEND`**: Oracle cố giữ ít nhất `UNDO_RETENTION`, thiếu chỗ thì nới file thay vì ghi đè undo chưa hết hạn; chạm `MAXSIZE` thì undo chưa hết hạn **có thể bị ghi đè**. [U1]
- Undo tablespace **kích thước cố định**: theo *Administrator's Guide*, `UNDO_RETENTION` **bị bỏ qua**; hệ thống tự chọn retention tốt nhất theo kích thước tablespace và tải. [U1] (Trang *Reference* của tham số lại viết rằng với cả hai kiểu tablespace hệ thống giữ undo ít nhất bằng giá trị tham số; hai trang không khớp nhau, xem Lưu ý trung thực.)
- Dù ở kiểu nào: khi transaction đang chạy cần chỗ mà không còn, Oracle bắt đầu dùng lại undo chưa hết hạn, và truy vấn nào cần phần đó có thể nhận snapshot too old. [U2]
- **`RETENTION GUARANTEE`** (mặc định tắt) đảo ưu tiên: undo chưa hết hạn không bao giờ bị ghi đè, kể cả khi vì thế mà **DML thất bại** do hết chỗ undo. [U1]
- **LOB** là ngoại lệ: undo của LOB nằm trong chính segment LOB, không trong undo tablespace, và không được tự chỉnh retention. [U1]

Lựa chọn giữa "truy vấn dài có thể chết" (mặc định) và "ghi có thể chết" (`GUARANTEE`) là một quyết định nghiệp vụ, không phải kỹ thuật.

---

## 9. Flashback: cùng cơ chế, SCN do bạn chọn

| Tính năng | Dựa trên | Ghi chú | Nguồn |
|---|---|---|---|
| Flashback Query `SELECT … AS OF SCN / TIMESTAMP` | Undo | Dựng CR tại SCN chỉ định | [F1] |
| Flashback Version Query `VERSIONS BETWEEN` | Undo | Các pseudocolumn `VERSIONS_STARTSCN`, `VERSIONS_ENDSCN`, `VERSIONS_XID`, `VERSIONS_OPERATION` (I/U/D) | [F1] |
| Flashback Transaction Query (`FLASHBACK_TRANSACTION_QUERY`) | Undo | Cần bật supplemental logging | [F1] |
| Flashback Table | Undo | Khôi phục hàng của bảng về SCN/timestamp chỉ định | [F1] |
| Flashback Drop | **Recycle Bin** (data dictionary), **không** dùng undo/SCN | Khôi phục bảng đã `DROP` bằng đổi tên lại từ Recycle Bin | [F2] |
| Flashback Database | Vùng recovery area, **không** dùng undo | Quay cả database về quá khứ mà không restore backup | [F1] |
| Flashback Time Travel (Flashback Data Archive) | Bảng lịch sử riêng | Không bị giới hạn bởi undo retention | [F1] |

Giới hạn cần biết [F1]:

- Ánh xạ timestamp ↔ SCN có độ mịn **3 giây**; cần chính xác thì dùng SCN.
- DDL đổi cấu trúc bảng (drop/modify cột, move, truncate, thêm constraint) làm undo của bảng **mất hiệu lực** cho flashback; truy vấn về trước mốc đó nhận `ORA-01466`.
- Flashback dựa trên undo chỉ lùi được trong phạm vi undo còn giữ. Tài liệu khuyên bật `RETENTION GUARANTEE` nếu ứng dụng phụ thuộc vào Flashback Query.

---

## 10. Ba cách cài MVCC

![[Database-Mastery/assets/dbm-rel-ora-02-ba-cach-mvcc.svg]]

- **InnoDB** gần Oracle nhất: bản mới nhất nằm tại chỗ, bản cũ trong undo log. Khác ở độ mịn: mỗi **hàng** mang `DB_TRX_ID` (6 byte) và `DB_ROLL_PTR` (7 byte) trỏ sang undo, nên dựng lại từng hàng chứ không cả block. Undo của update chỉ bị bỏ khi không còn snapshot nào có thể cần nó; việc xoá thật các bản ghi đã đánh dấu xoá gọi là *purge*. Tài liệu MySQL cảnh báo: transaction để mở lâu (kể cả chỉ đọc) làm undo không purge được và undo tablespace phình ra. [M1]
- **PostgreSQL** để mọi phiên bản trong heap; đọc không phải dựng lại gì, rollback gần như miễn phí, nhưng cần VACUUM và trả giá bằng bloat khi có snapshot già. ◇
- **Oracle** là hệ duy nhất trong ba hệ **không cho người đọc quyền giữ lại quá khứ**. Ưu: transaction ghi không bao giờ bị một báo cáo quên đóng làm phình kho lưu trữ. Nhược: báo cáo có thể chết.

Không cách nào "đúng hơn"; mỗi cách chọn ai phải trả giá cho một snapshot sống lâu: bộ lưu trữ (PostgreSQL, InnoDB) hay chính người đọc (Oracle).

---

## 11. Những vấn đề hóc búa

### 11.1 ORA-01555 kinh điển: undo bị ghi đè dưới chân truy vấn

![[Database-Mastery/assets/dbm-rel-ora-02-ora-01555-truc-thoi-gian.svg]]

**Hiện tượng.** Báo cáo chạy 3 giờ, tới phút 170 thì chết với `ORA-01555: snapshot too old: rollback segment number … too small`.

**Cơ chế.** Thông báo lỗi chính thức ghi nguyên nhân: các rollback record mà người đọc cần để consistent read đã bị người ghi khác viết đè. [E1] Ba điều kiện phải trùng nhau: truy vấn sống lâu hơn thời gian undo được giữ; block nó đọc tới đã bị sửa và commit sau snapshot của nó; và hệ thống thiếu chỗ nên đã tái sử dụng phần undo đó. Thiếu một trong ba thì không lỗi: undo hết hạn nhưng chưa ai ghi đè thì vẫn dùng được.

**Giới hạn của cơ chế tự chỉnh.** Retention tự chỉnh bám theo truy vấn dài nhất đang chạy, nhưng chỉ trong phạm vi chỗ trống cho phép; truy vấn chạy quá lâu thì retention bị hạ về mức tốt nhất có thể. [U1]

**Đo.** `V$UNDOSTAT`: so `MAXQUERYLEN` (truy vấn dài nhất, giây) với `TUNED_UNDORETENTION`. [U1] Hai cột `SSOLDERRCNT` (số lần ORA-01555) và `UNXPSTEALCNT` (số lần phải lấy undo chưa hết hạn) cho biết lỗi có đang xảy ra và vì thiếu chỗ hay không. ◇

**Xử lý, theo thứ tự nên thử.**
1. Làm truy vấn ngắn lại hoặc chạy ở lúc ít ghi. Đây là cách duy nhất chữa tận gốc.
2. Cho undo tablespace đủ lớn (dùng Undo Advisor [U1]) và đặt `UNDO_RETENTION` ≥ thời gian truy vấn dài nhất.
3. `RETENTION GUARANTEE` nếu báo cáo quan trọng hơn khả năng ghi lúc cao điểm.
4. Đừng xử lý bằng "bắt lỗi rồi chạy lại từ đầu": lần chạy lại gặp đúng điều kiện cũ.

**Mẫu tự gây lỗi.** Mở cursor trên bảng `T`, với mỗi hàng fetch được thì cập nhật `T` và **commit ngay trong vòng lặp** (*fetch across commit*). Mỗi commit biến undo của chính mình thành thứ được phép ghi đè, trong khi cursor ngoài vẫn cần nó để giữ snapshot lúc mở. Một phiên duy nhất tự gây ORA-01555 cho mình. ◇ (Kyte, *Expert Oracle Database Architecture*.) Sửa: commit một lần ở cuối, hoặc chia việc theo khoảng khoá chính và mở lại cursor cho mỗi lô.

### 11.2 ORA-01555 do delayed block cleanout: dữ liệu không đổi mà vẫn lỗi

**Hiện tượng.** Đêm qua nạp 200 triệu hàng và commit. Sáng nay báo cáo đầu tiên đọc bảng đó chết với ORA-01555, dù từ lúc báo cáo bắt đầu **không ai sửa bảng**.

**Cơ chế.** Các block nạp đêm qua chưa được dọn: ITL vẫn trỏ về transaction nạp dữ liệu mà không có commit SCN. Báo cáo phải tra transaction table để biết transaction đó commit lúc nào so với snapshot của mình. Nhưng từ đó tới giờ hệ thống đã chạy rất nhiều transaction nhỏ, slot trong transaction table bị dùng lại nhiều vòng, và phần undo cần để lùi header của undo segment cũng đã bị ghi đè. Oracle không còn cách nào **chứng minh** commit kia xảy ra trước snapshot, nên phải báo lỗi. [D1] ◇

**Đo.** Khó thấy trực tiếp. Dấu hiệu: ORA-01555 trên bảng không bị ghi trong lúc truy vấn chạy; truy vấn đầu tiên sau đợt nạp sinh nhiều redo (thống kê `redo size` của phiên đọc tăng).

**Xử lý.** Sau đợt nạp lớn, chủ động đọc toàn bộ bảng một lần (thu thập statistics làm đúng việc này [D1]) để mọi block được dọn khi transaction table còn nhớ. Nạp bằng direct-path (`INSERT /*+ APPEND */`, `CREATE TABLE AS SELECT`) tạo block đã sạch sẵn. ◇

### 11.3 `SERIALIZABLE` để lọt write skew

**Hiện tượng.** Quy tắc nghiệp vụ "mỗi ca phải còn ít nhất một người trực". Hai người cùng ca đồng thời xin nghỉ; mỗi transaction (serializable) đếm thấy còn hai người, cập nhật hàng **của mình**, commit. Kết quả: ca không còn ai. Không có lỗi nào.

**Cơ chế.** Hai transaction sửa hai hàng khác nhau nên không có xung đột ghi-ghi; Oracle không ghi nhận rằng mỗi bên đã **đọc** hàng mà bên kia sửa. Xem mục 6.2 và ví dụ hai bảng của Kyte. [K2]

**Xử lý.** Biến xung đột đọc-ghi thành xung đột ghi-ghi: (1) `SELECT … FOR UPDATE` trên một hàng "đại diện" cho bất biến (hàng của ca trực) trước khi kiểm tra; (2) đưa bất biến vào constraint mà database tự cưỡng chế; (3) cập nhật một cột đếm ở bảng cha để hai transaction đụng cùng một hàng. Trên PostgreSQL có thêm lựa chọn `SERIALIZABLE` thật và retry khi gặp SQLSTATE 40001. [P1]

### 11.4 Lost update trong `READ COMMITTED`

**Hiện tượng.** Hai người mở cùng một màn hình sửa hồ sơ, mỗi người đổi một trường rồi lưu; ứng dụng ghi **cả** các trường. Thay đổi của người lưu trước biến mất.

**Cơ chế.** Câu `UPDATE … WHERE id = ?` thứ hai chờ câu thứ nhất commit rồi ghi đè; điều kiện `WHERE` chỉ có khoá chính nên không có gì lệch giữa bản CR và bản current, không restart. Tài liệu Oracle có đúng ví dụ này và gọi thẳng là lost update. [O8]

**Xử lý.** Optimistic locking: thêm vào `WHERE` các giá trị đã đọc (hoặc một cột version) và kiểm tra số hàng bị ảnh hưởng; tài liệu đưa chính mẫu `UPDATE … WHERE id = ? AND email = ? AND phone = ?`. [O8] Hoặc pessimistic: `SELECT … FOR UPDATE` khi mở form, với cái giá giữ khoá suốt thời gian người dùng suy nghĩ. Với JPA, `@Version` sinh đúng mẫu optimistic này.

### 11.5 Statement restart và trigger có hiệu ứng phụ

**Hiện tượng.** Bảng audit ghi bằng autonomous transaction trong `BEFORE UPDATE` trigger thỉnh thoảng có **hai** dòng cho một lần sửa. Hoặc: một `UPDATE` hàng loạt lúc cao điểm tốn gấp ba thời gian bình thường mà plan không đổi.

**Cơ chế.** Mục 7: bản current lệch bản CR ở cột điều kiện → rollback câu lệnh → chạy lại; `BEFORE ROW` trigger đã chạy ở lần đầu sẽ chạy lần nữa. [K1]

**Đo.** Không có lỗi hay cảnh báo. Có thể đếm số lần trigger chạy so với số hàng thực sửa, hoặc so undo/redo sinh ra với kỳ vọng.

**Xử lý.** Không đặt hiệu ứng ngoài transaction trong `BEFORE ROW` trigger; dùng `AFTER ROW` nếu không cần sửa `:NEW` [K1]; với update hàng loạt trên bảng nóng, khoá trước bằng `SELECT … FOR UPDATE` rồi mới sửa, hoặc chia lô nhỏ.

### 11.6 Truy vấn chậm dần trên dữ liệu nóng

**Hiện tượng.** Cùng một truy vấn, chạy lúc vắng mất 10 giây, chạy lúc có batch cập nhật thì mất 10 phút. Plan y hệt, số hàng trả về y hệt.

**Cơ chế.** Mỗi block mà batch đã sửa sau snapshot phải được dựng CR; số bước lùi bằng số thay đổi phải gỡ. Truy vấn càng chậm thì batch càng kịp sửa thêm, càng nhiều bước lùi: một vòng phản hồi dương, kết thúc bằng ORA-01555.

**Đo.** Thống kê phiên `data blocks consistent reads - undo records applied` và `consistent gets` tăng bất thường so với lần chạy lúc vắng. ◇

**Xử lý.** Tách lịch batch và báo cáo; đưa báo cáo sang standby chỉ đọc; hoặc để batch commit theo lô lớn hơn thay vì cập nhật cùng một block hàng nghìn lần bằng hàng nghìn transaction nhỏ.

---

## 12. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Các lab dưới đây CHƯA được chạy
> Sandbox viết bài không cài được Oracle. Kết quả ghi dưới là **kỳ vọng theo tài liệu và theo các thí nghiệm đã công bố của Tom Kyte**, không phải quan sát của tôi. Cần hai phiên SQL*Plus/SQLcl (A và B).

**Lab 1 — Snapshot theo câu lệnh.**

```sql
-- A
CREATE TABLE acct (id NUMBER PRIMARY KEY, bal NUMBER);
INSERT INTO acct SELECT level, 100 FROM dual CONNECT BY level <= 1000; COMMIT;
VARIABLE rc REFCURSOR
EXEC OPEN :rc FOR SELECT SUM(bal) FROM acct;      -- snapshot chốt tại đây
-- B
UPDATE acct SET bal = bal + 1000; COMMIT;
-- A
PRINT rc                                           -- kỳ vọng 100000, không phải 1100000
SELECT SUM(bal) FROM acct;                         -- câu mới, snapshot mới: 1100000
```

**Lab 2 — Tái hiện ORA-01555.**

```sql
-- (DBA) undo nhỏ, cố định
CREATE UNDO TABLESPACE undo_small DATAFILE SIZE 16M AUTOEXTEND OFF;
ALTER SYSTEM SET undo_tablespace = undo_small;
-- A
EXEC OPEN :rc FOR SELECT * FROM acct ORDER BY id;  -- chưa fetch
-- B: nhiều transaction nhỏ xoay vòng undo
BEGIN FOR i IN 1..200 LOOP UPDATE acct SET bal = bal + 1; COMMIT; END LOOP; END;
/
-- A
PRINT rc                                           -- kỳ vọng ORA-01555
```

Sau đó xem `SELECT begin_time, maxquerylen, tuned_undoretention FROM v$undostat ORDER BY begin_time DESC FETCH FIRST 3 ROWS ONLY;`. Nhớ trả `undo_tablespace` về như cũ.

**Lab 3 — Write skew ở `SERIALIZABLE`** (thí nghiệm của Kyte [K2]).

```sql
CREATE TABLE a (x INT); CREATE TABLE b (x INT);
-- A                                               -- B
ALTER SESSION SET isolation_level = serializable;  -- (làm tương tự)
INSERT INTO a SELECT COUNT(*) FROM b;
                                                   INSERT INTO b SELECT COUNT(*) FROM a;
COMMIT;                                            COMMIT;
SELECT * FROM a; SELECT * FROM b;                  -- kỳ vọng: cả hai đều là 0
```

**Lab 4 — Statement restart** (thí nghiệm của Kyte [K1]).

```sql
CREATE TABLE t (x INT, y INT); INSERT INTO t VALUES (1, 1); COMMIT;
CREATE OR REPLACE TRIGGER t_bu BEFORE UPDATE ON t FOR EACH ROW
BEGIN dbms_output.put_line('old.x=' || :old.x || ' new.x=' || :new.x); END;
/
-- A: UPDATE t SET x = x + 1;                      (chưa commit)
-- B: SET SERVEROUTPUT ON;  UPDATE t SET x = x + 1 WHERE x > 0;   (bị chặn)
-- A: COMMIT;
-- B: kỳ vọng trigger in HAI dòng: old.x=1 new.x=2, rồi old.x=2 new.x=3
```

**Lab 5 — Flashback.**

```sql
SELECT dbms_flashback.get_system_change_number FROM dual;   -- ghi lại SCN, gọi là :s
UPDATE acct SET bal = 0 WHERE id = 1; COMMIT;
SELECT bal FROM acct AS OF SCN :s WHERE id = 1;
SELECT versions_startscn, versions_endscn, versions_operation, bal
FROM   acct VERSIONS BETWEEN SCN :s AND MAXVALUE WHERE id = 1;
ALTER TABLE acct ADD (note VARCHAR2(10));  ALTER TABLE acct DROP COLUMN note;
SELECT bal FROM acct AS OF SCN :s WHERE id = 1;             -- kỳ vọng ORA-01466
```

**Lab 6 — `SELECT` sinh redo.** Nạp vài trăm nghìn hàng trong một transaction lớn hơn nhiều so với buffer cache của bản Free, commit, rồi ở phiên khác đo `redo size` trong `V$MYSTAT` trước và sau `SELECT COUNT(*)` lần đầu và lần hai. Kỳ vọng: lần đầu sinh redo, lần hai gần 0.

---

## 13. Hiểu lầm thường gặp

> [!question]- "ORA-01555 nghĩa là undo tablespace quá nhỏ, cứ tăng là xong?"
> Tăng undo chỉ nới một trong ba điều kiện. Nguyên nhân gốc là truy vấn sống lâu hơn thời gian undo được giữ; với kiểu fetch-across-commit hay delayed block cleanout, undo to gấp mười vẫn có thể lỗi.

> [!question]- "Đặt `UNDO_RETENTION = 3600` là undo chắc chắn được giữ một giờ?"
> Không. Đó là mục tiêu; thiếu chỗ thì undo chưa hết hạn vẫn bị dùng lại, trừ khi bật `RETENTION GUARANTEE`. Với undo tablespace cố định, Administrator's Guide còn nói tham số bị bỏ qua. [U1][U2]

> [!question]- "`SELECT` không bao giờ ghi gì?"
> Nó có thể dọn block (delayed block cleanout), làm bẩn buffer và sinh redo. [O6][D1]

> [!question]- "`SERIALIZABLE` của Oracle bảo đảm kết quả như chạy tuần tự?"
> Không. Đó là snapshot isolation; write skew vẫn xảy ra. [K2]

> [!question]- "Oracle giữ nhiều phiên bản của hàng như PostgreSQL?"
> Trên đĩa chỉ có bản mới nhất của block. Phiên bản cũ là kết quả **tính toán** từ undo, tồn tại tạm trong buffer cache. [O8]

> [!question]- "Người đọc chặn người ghi nếu đọc đủ lâu?"
> Không bao giờ (trừ `SELECT … FOR UPDATE`). Thứ người đọc lâu phải chịu là nguy cơ ORA-01555, không phải khoá. [O8]

> [!question]- "Trigger chạy đúng một lần cho mỗi hàng bị sửa?"
> `BEFORE ROW` trigger có thể chạy lại khi câu lệnh restart. [K1]

> [!question]- "Flashback Query đọc từ backup hay từ redo?"
> Từ undo, bằng đúng cơ chế consistent read. Hết undo là hết flashback; DDL đổi cấu trúc cũng cắt đứt. [F1]

---

## 14. Tự kiểm tra

> [!question]- Câu 1. Truy vấn Q có snapshot SCN 500. Block chứa hàng R có ITL: transaction T1 commit SCN 480, T2 commit SCN 520, T3 đang chạy. Q thấy thay đổi của ai?
> Chỉ T1. Oracle áp undo để gỡ thay đổi của T3 (chưa commit) và T2 (commit sau 500), rồi đọc.

> [!question]- Câu 2. Undo tablespace 100 GB, `UNDO_RETENTION` 6 giờ. Một job PL/SQL duyệt cursor trên bảng lớn và commit sau mỗi hàng nó cập nhật trên chính bảng đó, chết với ORA-01555 sau 20 phút. Vì sao?
> Chưa chắc do thiếu undo theo nghĩa thông thường; nghi phạm là fetch-across-commit kết hợp delayed block cleanout và việc transaction table xoay vòng nhanh do hàng triệu commit nhỏ. Sửa cấu trúc job (commit theo lô, mở lại cursor theo khoảng khoá).

> [!question]- Câu 3. Vì sao Oracle `SERIALIZABLE` tương ứng PostgreSQL `REPEATABLE READ` chứ không phải `SERIALIZABLE`?
> Cả hai là snapshot isolation: snapshot chốt lúc transaction bắt đầu, phát hiện xung đột ghi-ghi. PostgreSQL `SERIALIZABLE` thêm theo dõi phụ thuộc đọc-ghi (SSI), thứ Oracle không có.

> [!question]- Câu 4. `UPDATE t SET flag = 'Y' WHERE amount > 100` bị chặn bởi phiên khác vừa đổi `amount` của một hàng từ 150 xuống 50 rồi commit. Oracle làm gì? PostgreSQL làm gì?
> Oracle: bản current có `amount` khác bản CR → rollback câu lệnh, chạy lại với snapshot mới; hàng đó không còn thoả, không bị sửa. PostgreSQL: đánh giá lại `WHERE` trên phiên bản mới của riêng hàng đó, thấy không thoả, bỏ qua hàng; không chạy lại cả câu.

> [!question]- Câu 5. Bật `RETENTION GUARANTEE` đổi lỗi nào lấy lỗi nào?
> Giảm ORA-01555 cho người đọc, đổi lấy khả năng DML thất bại vì hết chỗ undo khi undo chưa hết hạn không được phép ghi đè.

> [!question]- Câu 6. Một transaction mở 3 ngày không làm gì sau một câu `SELECT` (READ COMMITTED). Trên PostgreSQL và trên Oracle, hậu quả khác nhau thế nào?
> PostgreSQL: nếu phiên còn giữ snapshot/xid, VACUUM không dọn được tuple chết mới hơn mốc đó, bảng phình. Oracle: câu `SELECT` đã xong nên không còn snapshot nào được giữ; transaction chỉ đọc không giữ undo; không hậu quả lưu trữ. (Nếu transaction đó đã **ghi** thì undo của nó là active và không bị ghi đè, kèm khoá hàng.)

---

## 15. Checklist thực hành

- [ ] Biết truy vấn/báo cáo dài nhất của hệ thống chạy bao lâu và so được với `TUNED_UNDORETENTION`.
- [ ] Biết undo tablespace là autoextend hay cố định, có `MAXSIZE` không, có `RETENTION GUARANTEE` không, và vì sao chọn vậy.
- [ ] Không có job nào commit trong vòng lặp fetch trên chính bảng đang duyệt.
- [ ] Sau mỗi đợt nạp lớn có bước thu thập statistics (hoặc đọc toàn bảng) trước khi mở cho báo cáo.
- [ ] Mọi luồng "đọc rồi ghi lại" có optimistic locking (cột version) hoặc `SELECT … FOR UPDATE`.
- [ ] Bất biến nhiều hàng không dựa vào `SERIALIZABLE`; có khoá tường minh hoặc constraint.
- [ ] `BEFORE ROW` trigger không có hiệu ứng ngoài transaction.
- [ ] Tính năng nào dựa vào Flashback Query đều có giới hạn thời gian nêu rõ và không nằm sau DDL đổi cấu trúc.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] (block, ITL, undo segment, redo). Bài kế tiếp [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]] bàn về khoá (TX/TM enqueue), redo và optimizer.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Read consistency theo câu lệnh và theo transaction; mốc snapshot theo isolation level; CR clone dựng bằng undo (ví dụ SCN 10023/10006/10021); ITL trong header và trỏ tới transaction table; ba isolation level; hành vi chờ khi ghi đụng độ; ví dụ lost update và mẫu update có điều kiện; ORA-08177; đọc không khoá | O8 |
| Transaction ID gồm undo segment/slot/sequence; các bước commit; commit cleanout có thể sinh redo; savepoint là SCN | O6 |
| Undo segment dạng vòng; công dụng của undo | O3 |
| Checkpoint là SCN trong luồng redo | O5 |
| Undo expired/unexpired; tự chỉnh retention; khác biệt autoextend và cố định; `RETENTION GUARANTEE` và DML có thể lỗi; `V$UNDOSTAT` 10 phút/4 ngày, các cột `TUNED_UNDORETENTION`, `MAXQUERYLEN`; Undo Advisor; undo của LOB | U1 |
| `UNDO_RETENTION` mặc định 900; đặt theo PDB ở local undo mode; thiếu chỗ thì dùng lại undo chưa hết hạn | U2 |
| Văn bản, nguyên nhân và hành động của ORA-01555 | E1 |
| Danh sách tính năng Flashback, phụ thuộc undo; pseudocolumn của Version Query; độ mịn 3 giây; DDL làm mất hiệu lực (ORA-01466); Flashback Database dùng recovery area; Flashback Time Travel | F1 |
| Flashback Drop dùng Recycle Bin (data dictionary), không dùng undo | F2 |
| Statement restart: CR để tìm, current để sửa, so cột trong `WHERE` và cột trigger tham chiếu; trigger chạy hai lần; khuyên dùng AFTER trigger | K1 |
| Ví dụ tổng số dư; `SERIALIZABLE` không tương đương tuần tự (ví dụ hai bảng); ORA-08177 có thể do hàng khác cùng block; Oracle không dùng khoá đọc | K2 |
| Delayed block cleanout: ngưỡng khoảng 10% buffer cache, `SELECT` sinh redo, liên hệ ORA-01555, thu thập statistics để dọn | D1 (nguồn bên thứ ba) |
| InnoDB: `DB_TRX_ID` 6 byte, `DB_ROLL_PTR` 7 byte; insert/update undo log; purge; secondary index; transaction dài làm undo phình | M1 |
| PostgreSQL 19: đánh giá lại `WHERE` ở Read Committed; Repeatable Read là snapshot isolation; Serializable là SSI với `SIReadLock`; SQLSTATE 40001 | P1 |
| ◇ Chi tiết `Uba` và việc undo record chứa ITL cũ; clone được dùng chung; index dựng CR; tên trạng thái trong `DBA_UNDO_EXTENTS`; các cột `SSOLDERRCNT`, `UNXPSTEALCNT`; thống kê `data blocks consistent reads - undo records applied`; fetch-across-commit; direct-path tạo block sạch; lùi header undo segment; hint bit, VACUUM và bloat của PostgreSQL | Kiến thức nền (*Oracle Core* của Jonathan Lewis; *Expert Oracle Database Architecture* của Kyte & Kuhn; tài liệu PostgreSQL), **chưa mở nguồn đối chiếu trong đợt này** |
| Write skew là dị thường của snapshot isolation | Berenson, Bernstein, Gray, Melton, O'Neil, O'Neil, *A Critique of ANSI SQL Isolation Levels* (SIGMOD 1995), trích theo tên |

### Danh mục nguồn

- **O3** — Oracle AI Database Concepts 26ai, *Logical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/logical-storage-structures.html
- **O5** — Concepts, *Oracle Database Instance*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/oracle-database-instance.html
- **O6** — Concepts, *Transactions*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/transactions.html
- **O8** — Concepts, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **U1** — Database Administrator's Guide, *Managing Undo*: https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-undo.html
- **U2** — Database Reference, `UNDO_RETENTION`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/UNDO_RETENTION.html
- **E1** — Oracle Database Error Help, ORA-01555: https://docs.oracle.com/en/error-help/db/ora-01555/
- **F1** — Database Development Guide, *Using Oracle Flashback Technology*: https://docs.oracle.com/en/database/oracle/oracle-database/26/adfns/flashback.html
- **F2** — Database Administrator's Guide, *Managing Tables — Using Flashback Drop and Managing the Recycle Bin*: https://docs.oracle.com/en/database/oracle/oracle-database/26/admin/managing-tables.html
- **K1** — Tom Kyte, *Part II: Seeing a Restart* (Ask TOM): https://asktom.oracle.com/Misc/part-ii-seeing-restart.html
- **K2** — Tom Kyte, *On Transaction Isolation Levels* (Oracle Connect): https://blogs.oracle.com/connect/on-transaction-isolation-levels
- **D1** — David Fitzjarrell, *Delayed Block Cleanout in Oracle* (Database Journal): https://www.databasejournal.com/oracle/delayed-block-cleanout-in-oracle/
- **M1** — MySQL 8.4 Reference Manual, *InnoDB Multi-Versioning*: https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html
- **P1** — PostgreSQL documentation (bản `current`, PostgreSQL 19), *Transaction Isolation*: https://www.postgresql.org/docs/current/transaction-iso.html

> Lưu ý trung thực: (1) Tôi **không chạy** lab nào. Lab 3 và 4 lặp lại thí nghiệm Tom Kyte đã công bố; kỳ vọng ghi theo kết quả của ông. (2) **Mâu thuẫn giữa hai tài liệu chính thức:** *Administrator's Guide* nói với undo tablespace kích thước cố định thì `UNDO_RETENTION` bị bỏ qua; trang *Reference* của tham số nói hệ thống giữ undo ít nhất bằng giá trị đó với cả hai kiểu tablespace. Tôi trình bày theo Administrator's Guide vì nó mô tả cơ chế chi tiết hơn, và khuyên bạn tự đo `TUNED_UNDORETENTION`. (3) Tài liệu chính thức 26ai không dùng cụm "delayed block cleanout" trong các trang tôi mở, và không mô tả statement restart; hai cơ chế này dựa vào bài của Kyte, một bài bên thứ ba (D1) và sách, nên phần nào đi sâu hơn các nguồn đó đều đánh dấu ◇. (4) Con số "10% buffer cache" chỉ có ở D1. (5) Trang *Concepts* viết thông báo ORA-08177 là "Cannot serialize access for this transaction"; bài dùng đúng cách viết này. (6) Tôi không tìm được trang chính thức định nghĩa kích thước và tốc độ tăng của SCN nên không nêu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database|REL-ORA-01 Oracle: kiến trúc instance và database]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03 Oracle: redo, khoá và optimizer]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL|REL-MY-03 Khoá trong InnoDB: record, gap, next-key, deadlock và metadata lock]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03 Oracle: redo, khoá và optimizer]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
