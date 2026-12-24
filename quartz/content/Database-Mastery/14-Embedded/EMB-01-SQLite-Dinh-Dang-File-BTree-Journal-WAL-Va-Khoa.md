---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, sqlite, embedded, b-tree, wal, journal, locking, learning]
aliases: [SQLite internals, SQLite WAL, SQLite rollback journal, SQLITE_BUSY, SQLITE_BUSY_SNAPSHOT]
---

# EMB-01 — SQLite: định dạng file, B-tree, rollback journal, WAL và khoá

> **Bài này dành cho ai?** Bạn vững PostgreSQL và đã gặp SQLite trong test, trên thiết bị di động hoặc trong một công cụ CLI, nhưng muốn hiểu: một database không có server thì ai điều phối ghi, một `COMMIT` thật sự xảy ra ở thao tác nào trên đĩa, và vì sao vẫn gặp `database is locked` dù đã bật WAL.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Engine nhúng và key-value trên đĩa.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. 100 byte đầu file chứa gì, và một bảng nằm trên đĩa theo cấu trúc nào?
> 2. Trong rollback journal mode, **thao tác nào** là thời điểm commit?
> 3. WAL mode cho reader và writer chạy song song bằng cơ chế gì?
> 4. Vì sao file `-wal` có thể phình không giới hạn?
> 5. `SQLITE_BUSY` và `SQLITE_BUSY_SNAPSHOT` khác nhau thế nào, và vì sao đặt `busy_timeout` không cứu được cái thứ hai?
> 6. Những thao tác "vô hại" nào có thể làm hỏng file database?

> [!summary] TL;DR (7 dòng)
> 1. SQLite là **thư viện**: tiến trình ứng dụng tự đọc ghi file, điều phối giữa các tiến trình bằng **khoá file** (và shared memory ở WAL mode).
> 2. Một database là một file chia thành page; mỗi bảng và index là một **B-tree** gồm nhiều page.
> 3. Mặc định là **rollback journal** (`journal_mode=DELETE`): chép page cũ ra `-journal`, sửa file chính, commit khi xoá journal.
> 4. **WAL mode** làm ngược lại: ghi page mới vào `-wal`, reader nhớ một *end mark*, checkpoint chép ngược về sau.
> 5. Ở cả hai chế độ, **tại một thời điểm chỉ có một writer** cho cả database.
> 6. Trong WAL, `synchronous=NORMAL` không fsync lúc commit: mất điện có thể mất giao dịch đã commit.
> 7. Bản 3.7.0 đến 3.51.2 có lỗi hiếm **WAL-reset** có thể làm hỏng database; hãy dùng 3.51.3 trở lên hoặc bản backport.

---

## 0. Ẩn dụ: cuốn sổ chung không có thủ thư

PostgreSQL giống một thư viện có thủ thư: mọi yêu cầu đi qua server, server giữ buffer và khoá trong bộ nhớ của nó. SQLite giống một cuốn sổ đặt giữa phòng: ai cần thì tự mở, và mọi người tuân theo cùng một quy ước treo biển "đang đọc" / "sắp ghi" / "đang ghi".

| Ở cuốn sổ | Trong SQLite |
|---|---|
| Sổ chia thành các trang đánh số | File database chia thành page |
| Mục lục nhiều tầng | B-tree |
| Photo trang cũ ra kẹp riêng trước khi tẩy | Rollback journal |
| Viết bản sửa vào tờ nháp nối đuôi, sau này chép vào sổ | WAL và checkpoint |
| Biển treo ở cửa | Khoá file SHARED / RESERVED / PENDING / EXCLUSIVE |
| Ai đó vứt tờ kẹp khi sổ đang sửa dở | Xoá hot journal: hỏng dữ liệu |

---

## 1. Phiên bản và mặc định cần biết

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Bản mới nhất trong trang release là **3.55.0** (2026-12-07); trước đó 3.54.1 (2026-10-16), 3.54.0 (2026-10-09), dòng 3.53.x. [S9]
> - Lỗi **WAL-reset** được sửa ở 3.51.3 (2026-03-13), có backport 3.44.6 và 3.50.7. [S2]
> - Lab trong bài chạy bằng module `sqlite3` của Python 3.13.18, liên kết thư viện SQLite **3.55.0**.

| Thiết lập | Mặc định | Ghi chú |
|---|---|---|
| `journal_mode` | `DELETE` | WAL phải bật tường minh, và được ghi nhớ trong file [S2][S5] |
| `synchronous` | `FULL` (ở rollback mode) | Người đóng gói có thể biên dịch khác; hãy đọc `PRAGMA synchronous` [S5] |
| `wal_autocheckpoint` | 1000 page | [S2] |
| `foreign_keys` | tắt | Phải bật theo từng connection nếu cần [S5] |
| Busy handler | không có | Đụng khoá là trả `SQLITE_BUSY` ngay [S7]. Nhiều driver tự đặt timeout riêng ◇ |

---

## 2. Định dạng file

![[Database-Mastery/assets/dbm-emb-01-file-va-page.svg]]

### 2.1 Header 100 byte

Page 1 mở đầu bằng header 100 byte, số nguyên lưu big-endian. [S1]

| Offset | Trường | Ý nghĩa thực dụng |
|---|---|---|
| 0 | chuỗi `SQLite format 3\0` | Nhận dạng file |
| 16 | page size (2 byte) | Luỹ thừa của 2 từ 512 tới 32768; giá trị 1 nghĩa là 65536 |
| 18, 19 | write version, read version | 1 = rollback journal, 2 = WAL |
| 24 | file change counter | Cho connection khác biết file đã đổi ◇ |
| 28 | kích thước database tính bằng page | |
| 32, 36 | trunk page đầu của freelist, tổng page rỗng | |
| 40 | schema cookie | Đổi schema thì statement đã prepare phải biên dịch lại ◇ |
| 60, 68 | `user_version`, `application_id` | Dành cho ứng dụng |

Số 18/19 giải thích một hiện tượng: chuyển sang WAL là thuộc tính **của file**, không phải của connection.

### 2.2 B-tree page

Byte đầu của page B-tree cho biết loại [S1]:

| Giá trị | Loại |
|---|---|
| `0x05` | table interior |
| `0x0d` | table leaf |
| `0x02` | index interior |
| `0x0a` | index leaf |

Header page dài 8 byte (leaf) hoặc 12 byte (interior, thêm con trỏ con ngoài cùng bên phải). Sau header là mảng con trỏ cell, mỗi con trỏ 2 byte; nội dung cell mọc từ cuối page ngược về. [S1] Đây là kiểu **slotted page** quen thuộc ([[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi|L1-01]]).

- **Table B-tree** khoá theo `rowid` số nguyên 64-bit, dữ liệu chỉ nằm ở leaf; cell interior không mang payload. [S1][S8]
- **Index B-tree** mang khoá là bản ghi index; dữ liệu có cả ở interior.
- Bảng `WITHOUT ROWID` được lưu như một B-tree khoá theo PRIMARY KEY, nên **bảng chính là index**. [S8]

So với PostgreSQL: bảng rowid của SQLite giống bảng clustered theo một khoá ẩn (gần InnoDB hơn heap). Tra theo `PRIMARY KEY` kiểu text trên bảng rowid phải đi hai cây (index rồi bảng); `WITHOUT ROWID` chỉ đi một. [S8] Tài liệu khuyên dùng `WITHOUT ROWID` khi khoá không phải số nguyên hoặc là khoá ghép và hàng nhỏ (kinh nghiệm: dưới khoảng 1/20 page), tránh khi khoá là một `INTEGER PRIMARY KEY` hoặc hàng lớn. [S8]

### 2.3 Overflow, freelist, pointer map

Gọi `U` là số byte dùng được của page và `P` là kích thước payload. Với table leaf, nếu `P ≤ U-35` thì toàn bộ payload nằm trong page; nếu lớn hơn, chỉ một phần (ít nhất `M = ((U-12)*32/255)-23`) nằm lại và phần còn lại đi vào chuỗi overflow page. Index dùng ngưỡng thấp hơn, `((U-12)*64/255)-23`, để mỗi page giữ được nhiều khoá. [S1] Với `U = 4096`, ngưỡng table leaf là 4061 byte.

Mỗi overflow page dùng 4 byte đầu làm số page kế tiếp. [S1] Đọc giá trị 1 MB nghĩa là lần theo khoảng 256 page theo chuỗi.

Page được giải phóng không trả về hệ điều hành mà vào **freelist** (trunk page liệt kê các leaf page rỗng). [S1] Vì thế `DELETE` không làm file nhỏ đi; cần `VACUUM` hoặc `auto_vacuum`. Ở chế độ auto/incremental vacuum, file có thêm **pointer map page** ghi cha của mỗi page để có thể dời page. [S1]

---

## 3. Khoá file và rollback journal

### 3.1 Năm trạng thái

| Trạng thái | Ý nghĩa | Ai được vào thêm |
|---|---|---|
| UNLOCKED | không giữ gì | |
| SHARED | đang đọc | nhiều reader khác |
| RESERVED | định ghi, vẫn đang chuẩn bị | reader mới vẫn vào được; chỉ một RESERVED |
| PENDING | chờ reader cũ ra | **không nhận SHARED mới** |
| EXCLUSIVE | đang ghi file chính | không ai |

[S3] PENDING là cách chống đói writer: reader mới bị chặn nên số SHARED chỉ giảm. [S3]

### 3.2 Thứ tự commit

```
BEGIN            (chưa lấy khoá nào)
SELECT           → SHARED
UPDATE           → RESERVED; chép NGUYÊN BẢN page sắp sửa vào <db>-journal
                   (sửa trong page cache)
COMMIT
  1. fsync journal
  2. PENDING → EXCLUSIVE           (chờ reader rời đi; không được thì SQLITE_BUSY)
  3. ghi page đã sửa vào file database
  4. fsync file database
  5. xoá journal                   ← ĐIỂM COMMIT
  6. nhả khoá
```

[S3] Với `journal_mode=TRUNCATE` điểm commit là cắt journal về 0 byte; với `PERSIST` là ghi đè header bằng 0. [S3] Nếu cache đầy giữa chừng, SQLite phải lấy EXCLUSIVE sớm để tràn page ra file, chặn mọi reader trước cả lúc `COMMIT`. [S3]

Mỗi record trong journal là `số page | nội dung cũ | checksum`; header ghi kích thước database ban đầu để rollback cắt file về đúng cỡ. [S1]

### 3.3 Hot journal: recovery không cần server

Nếu tiến trình chết giữa bước 3 và 5, file chính đang dở. Người mở tiếp theo kiểm tra journal có **hot** không: tồn tại, lớn hơn 512 byte, header hợp lệ, super-journal (nếu được nhắc tới) còn tồn tại, và không ai giữ RESERVED. Nếu hot, nó lấy PENDING và EXCLUSIVE, chép các page cũ trở lại, rồi mới đọc. [S3]

So với ARIES ([[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03]]): đây là recovery **chỉ undo**, không cần redo vì file chính đã được fsync trước điểm commit.

Giao dịch trên nhiều database gắn bằng `ATTACH` dùng thêm **super-journal** liệt kê các journal con; xoá super-journal là điểm commit chung. [S3] Ở WAL mode, tính nguyên tử chỉ giữ cho từng file riêng ◇.

---

## 4. WAL mode

![[Database-Mastery/assets/dbm-emb-01-wal-end-mark.svg]]

### 4.1 Đường ghi

File chính giữ nguyên. Writer nối các **frame** (header 24 byte + một page) vào `-wal`; commit là khi frame commit được ghi: frame đó có trường "kích thước database sau commit" khác 0. [S1][S2]

WAL header 32 byte chứa page size, checkpoint sequence, hai **salt** và checksum. Frame chỉ hợp lệ khi salt trùng header **và** checksum tích luỹ khớp. [S1] Nhờ salt đổi sau mỗi lần WAL quay đầu, frame rác của vòng trước không bị đọc nhầm; nhờ checksum tích luỹ, frame ghi dở làm chuỗi đứt tại đó.

### 4.2 Đường đọc và wal-index

Khi bắt đầu giao dịch đọc, reader ghi nhận **end mark** (`mxFrame` lúc đó) và dùng nó suốt giao dịch. [S2][S4] Để đọc page `P`: tìm frame lớn nhất ≤ end mark chứa `P`; không có thì đọc từ file chính.

Quét WAL tuyến tính sẽ chậm, nên có **wal-index** trong file `-shm`, được mmap và chia sẻ giữa các tiến trình [S4]:

- Header gồm hai bản sao của thông tin (mxFrame, salt, checksum), `nBackfill` (đã chép tới đâu) và 5 ô `aReadMark`.
- Mỗi khối 32 KB có mảng số page và một bảng băm 8192 ô, hàm băm `(P*383) % 8192`; tìm từ khối mới nhất về cũ.
- Số ô read mark và khoá đi kèm là hữu hạn (5), reader dùng chung mark.

`-shm` không cần bền: sau crash, connection đầu tiên quét lại WAL, kiểm checksum, dừng ở frame hỏng đầu tiên và đặt `mxFrame` là frame commit hợp lệ cuối cùng. [S4] Vì wal-index nằm trong shared memory, **WAL không chạy trên network filesystem**: mọi tiến trình phải cùng một máy. [S2]

### 4.3 Checkpoint

Checkpoint chép frame về file chính. Tự động chạy khi WAL đạt 1000 page (kiểu PASSIVE) và khi connection cuối đóng. [S2]

| Kiểu | Hành vi |
|---|---|
| PASSIVE | Chép được bao nhiêu thì chép, không chờ ai |
| FULL | Chờ writer để chép hết |
| RESTART | Như FULL, rồi chờ reader để writer kế tiếp ghi lại từ đầu WAL |
| TRUNCATE | Như RESTART, rồi cắt file WAL về 0 |

[S2] (mô tả chờ chi tiết của FULL/RESTART là diễn giải theo tên gọi và tài liệu C API ◇). Checkpoint không bao giờ được chép quá read mark mà một reader đang giữ, nếu không reader đó sẽ thấy page "từ tương lai" trong file chính. [S4]

### 4.4 Độ bền

| `synchronous` | Rollback journal | WAL |
|---|---|---|
| EXTRA | ACID | ACID |
| FULL | có thể không bền | ACID |
| NORMAL | có thể không nhất quán | có thể không bền |
| OFF | không nhất quán | không nhất quán |

[S5] Với WAL + `NORMAL`, fsync chỉ xảy ra khi checkpoint, nên mất điện có thể làm mất các giao dịch đã commit, nhưng database vẫn nhất quán. [S2] Crash của riêng tiến trình ứng dụng không làm mất dữ liệu đã ghi vào page cache của OS ◇. `FULL` ở rollback mode "có thể không bền" vì không fsync thư mục sau khi xoá journal; `EXTRA` thêm bước đó. [S5]

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — `SQLITE_BUSY` khi nâng cấp từ đọc sang ghi

**Hiện tượng.** Hai request cùng làm `BEGIN; SELECT ...; UPDATE ...`. Một bên lỗi `database is locked` **ngay lập tức**, dù đã đặt busy timeout 5 giây.

**Cơ chế.** `BEGIN` mặc định là `DEFERRED`: `SELECT` mở giao dịch đọc, `UPDATE` mới xin nâng cấp. [S6]
- Rollback mode: bên kia đang giữ RESERVED và chờ EXCLUSIVE; bạn đang giữ SHARED và xin RESERVED. Chờ nhau là deadlock, nên SQLite **không gọi busy handler** mà trả lỗi ngay. [S7]
- WAL mode: nếu connection khác đã commit sau snapshot của bạn, mã lỗi mở rộng là `SQLITE_BUSY_SNAPSHOT`. [S10] Chờ bao lâu cũng vô ích vì snapshot của bạn đã cũ.

**Cách xử lý.** Giao dịch nào biết trước sẽ ghi thì mở bằng `BEGIN IMMEDIATE`: xin quyền ghi ngay từ đầu, khi đó busy handler có tác dụng. [S6][S10] Nếu vẫn gặp `BUSY_SNAPSHOT`, phải `ROLLBACK` rồi chạy lại **toàn bộ** giao dịch, gồm cả phần đọc.

**Giới hạn còn lại.** Đây giống first-updater-wins ở snapshot isolation của PostgreSQL nhưng hạt xung đột là **cả database**, không phải hàng: hai giao dịch sửa hai bảng khác nhau vẫn xung đột.

**Đo.** Ghi lại mã lỗi mở rộng (`sqlite_errorname` trong Python, `getResultCode()` ở driver JDBC ◇), đừng chỉ ghi chuỗi "database is locked".

### Vấn đề 2 — WAL phình và checkpoint starvation

**Hiện tượng.** File `-wal` lên hàng GB, truy vấn đọc chậm dần, `PRAGMA wal_checkpoint` báo thành công nhưng file không nhỏ đi.

**Cơ chế.** Ba lý do độc lập:
1. Một giao dịch đọc sống lâu giữ read mark thấp; checkpoint không vượt qua được. [S2][S4]
2. Reader nối đuôi nhau không kẽ hở: không lúc nào WAL được quay đầu (starvation). [S2]
3. Kể cả đã chép hết, WAL mặc định **không bị cắt** mà được ghi đè từ đầu. [S2]

Hiệu năng đọc giảm khi WAL lớn dù đã có wal-index. [S2]

**Đo.** Kích thước file `-wal`; ba cột trả về của `PRAGMA wal_checkpoint` là (bị bận, số frame trong WAL, số frame đã chép). Cột ba nhỏ hơn cột hai kéo dài nghĩa là có reader chặn. [S5]

**Xử lý.** Đóng giao dịch đọc sớm (đừng giữ cursor mở trong lúc gọi HTTP); định kỳ chạy checkpoint `RESTART` hoặc `TRUNCATE` chấp nhận nó chặn; đặt `journal_size_limit` để cắt bớt sau checkpoint. [S2] Cùng họ vấn đề với giao dịch dài chặn VACUUM ở PostgreSQL.

### Vấn đề 3 — Một writer duy nhất: trần thông lượng ghi

**Hiện tượng.** Thêm luồng ghi không tăng thông lượng, chỉ tăng `SQLITE_BUSY`.

**Cơ chế.** Chỉ một giao dịch ghi tại một thời điểm cho mỗi file [S6]; WAL không đổi điều này vì chỉ có một WAL để nối đuôi. [S2] Chi phí mỗi commit bị chi phối bởi fsync ([[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15]]), và SQLite không có group commit giữa các connection ◇.

**Xử lý.** Gom nhiều lệnh vào một giao dịch; dồn mọi ghi qua **một** connection ghi (hàng đợi trong ứng dụng), mở nhiều connection đọc; tách dữ liệu độc lập thành nhiều file. Nếu cần nhiều writer đồng thời trên cùng dữ liệu từ nhiều máy, đó là dấu hiệu cần database client/server.

### Vấn đề 4 — Làm hỏng database từ bên ngoài engine

**Hiện tượng.** `database disk image is malformed` sau khi backup, deploy hoặc chạy trên ổ mạng.

**Cơ chế** (tất cả đều là tài liệu chính thức liệt kê [S11]):

| Việc làm | Vì sao hỏng |
|---|---|
| `cp db.sqlite` khi đang có giao dịch | Bản sao trộn page cũ và mới; thiếu `-wal`/`-journal` |
| Xoá hoặc đổi tên `-journal`/`-wal` sau crash | Mất thông tin recovery |
| Truy cập cùng file qua hard link/đường dẫn khác | Hai tên journal khác nhau |
| Dùng trên NFS | Khoá file lỗi hoặc không có |
| `close()` một fd khác trỏ tới file database trong cùng tiến trình | Quy ước POSIX huỷ **mọi** khoá của tiến trình trên file đó |
| Mang connection qua `fork()` | Trạng thái khoá không còn đúng |
| Ổ đĩa nói dối về sync, hoặc `synchronous=OFF` | Thứ tự ghi bị đảo khi mất điện |

**Xử lý.** Backup bằng backup API, `VACUUM INTO` hoặc `sqlite3_rsync`; không copy file sống. [S11] Kiểm tra bằng `PRAGMA integrity_check`.

### Vấn đề 5 — Lỗi WAL-reset

**Hiện tượng.** Hỏng dữ liệu rất hiếm khi nhiều connection ghi hoặc checkpoint đồng thời.

**Cơ chế.** Một checkpoint bắt đầu ngay sau checkpoint khác, trong lúc đó một connection commit và làm WAL quay đầu; một data race để lại trường header sai, checkpoint sau bỏ sót một phần giao dịch. [S2]

**Phạm vi.** Có khả năng ảnh hưởng từ 3.7.0 đến 3.51.2; sửa ở 3.51.3, backport 3.44.6 và 3.50.7. [S2]

**Phát hiện và xử lý.** `SELECT sqlite_version()` trong **đúng runtime đang chạy**: thư viện thường được nhúng bên trong driver (JDBC jar, wheel, hệ điều hành di động), nâng cấp gói hệ thống không chắc đổi nó ◇.

### Vấn đề 6 — Giao dịch không tự rollback như bạn nghĩ

**Hiện tượng.** Một lệnh trong giao dịch lỗi, ứng dụng bắt exception rồi `COMMIT`, kết quả là commit một nửa.

**Cơ chế.** Với `SQLITE_FULL`, `IOERR`, `NOMEM`, `INTERRUPT`, SQLite cố chỉ undo **lệnh đang chạy** và giữ giao dịch, nhưng cũng có thể phải rollback cả giao dịch. [S6] Khác PostgreSQL, nơi một lỗi đưa giao dịch vào trạng thái aborted.

**Xử lý.** Coi mọi lỗi là phải `ROLLBACK`; dùng `sqlite3_get_autocommit()` để biết giao dịch còn mở không. [S6]

---

## 6. Lab tự chạy

> [!info] Đã chạy thật ngày 2026-12-24
> Python 3.13.18, SQLite 3.55.0, Linux sandbox. Không cài thêm gói nào.

### Lab 1 — Đọc header và page gốc

```python
import sqlite3, struct
c = sqlite3.connect("a.db", isolation_level=None)
c.execute("create table t(id integer primary key, v text)")
c.execute("begin")
c.executemany("insert into t(v) values(?)", [("x"*100,)]*2000)
c.execute("commit")
h = open("a.db","rb").read(100)
print(h[:16], struct.unpack(">H", h[16:18])[0], h[18], h[19], struct.unpack(">I", h[28:32])[0])
root = c.execute("select rootpage from sqlite_master where name='t'").fetchone()[0]
with open("a.db","rb") as f:
    f.seek((root-1)*4096); pg = f.read(12)
print(root, hex(pg[0]), struct.unpack(">H", pg[3:5])[0])
```

Quan sát: magic đúng, page size 4096, version `1 1`, 57 page; root của `t` là page 2, loại `0x5` (table interior) với 54 cell. Đóng connection đọc file trước khi làm tiếp: đọc file database bằng `open()` rồi đóng trong tiến trình đang có connection giữ khoá chính là bẫy POSIX ở Vấn đề 4; ở đây an toàn chỉ vì lúc đó không có giao dịch.

### Lab 2 — Journal, WAL, snapshot cũ

Tiếp trên file đó (mỗi connection `timeout=0`):

| Bước | Kết quả quan sát |
|---|---|
| `cache_size=10`, `BEGIN IMMEDIATE`, update 2000 hàng | `a.db-journal` tồn tại, 231992 byte, bắt đầu bằng `d9d505f920a163d7` |
| `ROLLBACK` | journal biến mất |
| `PRAGMA journal_mode=wal` | trả `wal`; byte 18, 19 thành `2 2` |
| Reader `BEGIN` + đếm, writer insert 1 hàng | writer thấy 2001, reader vẫn thấy 2000 |
| Reader thử `UPDATE` | `database is locked`, mã `SQLITE_BUSY_SNAPSHOT` |
| Writer chạy 3000 update trong khi reader còn mở | `-wal` = 8 244 152 byte = 32 + 2001 × 4120 |
| `wal_checkpoint(passive)` | `(0, 2001, 0)`: không chép được frame nào |
| Reader `ROLLBACK`, checkpoint lại | `(0, 2001, 2001)`, file `-wal` **vẫn** 8 244 152 byte |
| `wal_checkpoint(truncate)` | `(0, 0, 0)`, file 0 byte |
| Một connection `BEGIN IMMEDIATE`, connection kia cũng thế | `SQLITE_BUSY` |

Chỉ 2001 frame cho 3000 update vì 1000 update cuối ghi lại đúng giá trị đã có. Cơ chế theo mã nguồn [S12]: khi bản ghi mới cùng khoá và **cùng kích thước payload** với bản ghi cũ, `sqlite3BtreeInsert` đi đường ghi đè tại chỗ (`btreeOverwriteCell`); ở đó `btreeOverwriteContent` so `memcmp` vùng đích với dữ liệu mới và chỉ gọi `sqlite3PagerWrite` khi có khác biệt, nên page không đổi không bị đánh dấu bẩn và không sinh frame WAL. Update làm đổi kích thước bản ghi thì không đi đường này.

Phép kiểm bổ sung, **tách khỏi lab trên** (SQLite 3.55.0; bảng 10 hàng `(id INTEGER PRIMARY KEY, v INT)`; WAL, tắt autocheckpoint, một reader giữ snapshot, mỗi update một transaction): 1000 update đổi giá trị sinh 1000 frame; thêm 1000 update ghi lại đúng giá trị cũ rồi 1000 `SET v = v`, số frame vẫn là 1000.

### Lab 3 — Giết tiến trình giữa giao dịch

```python
import sqlite3, os, subprocess, sys
a = sqlite3.connect("b.db", isolation_level=None)
a.execute("create table t(v blob)")
a.executemany("insert into t values(zeroblob(500))", [()]*500); a.close()
child = '''
import sqlite3, os
a = sqlite3.connect("b.db", isolation_level=None)
a.execute("pragma cache_size=5"); a.execute("begin immediate")
a.execute("update t set v=randomblob(500)")
os._exit(9)
'''
subprocess.run([sys.executable, "-c", child])
print(os.path.getsize("b.db-journal"))
b = sqlite3.connect("b.db", isolation_level=None)
print(b.execute("select count(*) from t where v=zeroblob(500)").fetchone())
print(os.path.exists("b.db-journal"), b.execute("pragma integrity_check").fetchone())
```

Quan sát: còn lại journal 290312 byte; connection mới đọc đủ 500 hàng giá trị cũ, journal bị xoá, `integrity_check` = `ok`. Đây là hot journal rollback. Lab này mô phỏng **process crash**, không mô phỏng mất điện.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Bật WAL là nhiều writer chạy song song"
> Không. WAL cho reader chạy song song với **một** writer. [S2][S6]

> [!question]- "Đặt busy_timeout lớn là hết lỗi locked"
> Không với deadlock nâng cấp khoá và `BUSY_SNAPSHOT`. [S7][S10]

> [!question]- "SQLite chỉ để test, không bền"
> Ở `FULL` trong WAL, tài liệu xếp là ACID [S5]; độ bền phụ thuộc ổ đĩa tôn trọng sync. [S11]

> [!question]- "Xoá file -wal để dọn chỗ là an toàn"
> Có thể mất giao dịch đã commit hoặc hỏng database. Dùng checkpoint TRUNCATE. [S11][S2]

> [!question]- "DELETE làm file nhỏ lại"
> Page vào freelist; file giữ nguyên trừ khi vacuum. [S1]

> [!question]- "SQLite có MVCC như PostgreSQL"
> WAL cho snapshot theo **page** tại một end mark, không có phiên bản hàng, không có hai writer. [S2]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Rollback mode, mất điện ngay sau fsync file database nhưng trước khi xoá journal. Giao dịch còn không?
> Không. Journal còn và hot, lần mở sau sẽ rollback. Điểm commit là xoá journal.

> [!question]- Câu 2. Vì sao checkpoint không thể chép frame mới hơn read mark của một reader?
> Reader đó không thấy frame trong WAL sau end mark và sẽ đọc file chính; nếu file chính đã bị ghi bản mới thì snapshot bị phá.

> [!question]- Câu 3. Endpoint "đọc số dư rồi trừ" thỉnh thoảng lỗi BUSY_SNAPSHOT. Sửa?
> Mở bằng `BEGIN IMMEDIATE`, hoặc viết một `UPDATE ... WHERE balance >= ?` duy nhất; vẫn giữ vòng retry cho `BUSY`.

> [!question]- Câu 4. Database 3 GB trên ổ NFS dùng chung cho hai pod. Vấn đề?
> WAL không hoạt động giữa hai máy [S2], khoá file trên NFS không đáng tin [S11]. Cần một tiến trình sở hữu file hoặc chuyển sang client/server.

> [!question]- Câu 5. Sau crash, file `-shm` bị hỏng. Mất dữ liệu không?
> Không: wal-index dựng lại được từ WAL bằng cách quét và kiểm checksum. [S4]

---

## 9. Checklist

- [ ] `SELECT sqlite_version()` trong ứng dụng thật cho 3.51.3+, 3.50.7 hoặc 3.44.6.
- [ ] Đã quyết định `journal_mode` và `synchronous` một cách tường minh.
- [ ] Giao dịch có ghi mở bằng `BEGIN IMMEDIATE`; có busy timeout và retry toàn giao dịch.
- [ ] Một đường ghi duy nhất; không giữ giao dịch đọc qua I/O ngoài.
- [ ] Theo dõi kích thước `-wal`.
- [ ] Backup bằng backup API / `VACUUM INTO`, đã thử khôi phục.
- [ ] File nằm trên đĩa cục bộ.
- [ ] `PRAGMA foreign_keys=ON` trên mỗi connection nếu dựa vào FK.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]] · Bản đồ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Trong nhánh: [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB]] · [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB]]
- Nền: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi|L1-01]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03]] · [[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database|L1-15]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Header 100 byte, loại page, header page, overflow, freelist, ptrmap, định dạng journal và WAL, checksum | S1 |
| WAL: end mark, checkpoint 1000 page, starvation, không cắt file, không chạy qua mạng, NORMAL, lỗi WAL-reset | S2 |
| Trạng thái khoá, thứ tự commit, hot journal, super-journal | S3 |
| Cấu trúc wal-index, khoá, hash, recovery | S4 |
| Mức synchronous, mặc định, `wal_checkpoint` | S5 |
| DEFERRED/IMMEDIATE/EXCLUSIVE, một writer, lỗi trong giao dịch | S6 |
| Busy handler không được gọi khi có nguy cơ deadlock; mặc định không có | S7 |
| Rowid và WITHOUT ROWID | S8 |
| Phiên bản và ngày phát hành | S9 |
| Mã lỗi BUSY, BUSY_SNAPSHOT | S10 |
| Các cách làm hỏng file, backup an toàn | S11 |
| Số liệu lab | Chạy trực tiếp ngày 2026-12-24 |
| `sqlite3BtreeInsert` ghi đè tại chỗ khi cùng khoá và cùng kích thước payload; `btreeOverwriteContent` so `memcmp`, bỏ qua `sqlite3PagerWrite` khi nội dung không đổi | S12 |

- **S1** https://www.sqlite.org/fileformat2.html
- **S2** https://www.sqlite.org/wal.html
- **S3** https://www.sqlite.org/lockingv3.html
- **S4** https://www.sqlite.org/walformat.html
- **S5** https://www.sqlite.org/pragma.html
- **S6** https://www.sqlite.org/lang_transaction.html
- **S7** https://www.sqlite.org/c3ref/busy_handler.html
- **S8** https://www.sqlite.org/withoutrowid.html
- **S9** https://www.sqlite.org/changes.html
- **S10** https://www.sqlite.org/rescode.html#busy_snapshot
- **S11** https://www.sqlite.org/howtocorrupt.html
- **S12** Mã nguồn SQLite, `src/btree.c` (`btreeOverwriteContent` và nhánh ghi đè trong `sqlite3BtreeInsert`), đọc qua mirror GitHub nhánh master ngày 2026-12-24: https://github.com/sqlite/sqlite/blob/master/src/btree.c

> Lưu ý trung thực: (1) Các trang `fileformat2`, `pragma`, `changes` rất dài, công cụ chỉ đọc phần đầu (với `fileformat2` là gần hết). (2) Các điểm ◇ là kiến thức nền chưa đối chiếu: busy timeout của driver, ý nghĩa change counter và schema cookie, tính nguyên tử đa database ở WAL, chi tiết chờ của FULL/RESTART, không có group commit, getResultCode ở JDBC, thư viện nhúng trong driver, process crash với NORMAL. (3) Chưa thử mất điện thật và chưa tái hiện lỗi WAL-reset.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|DOC-02 MongoDB: WiredTiger internals]] · [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB: B-tree copy-on-write và mmap]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
