---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, wal, checkpoint, crash-recovery, aries, durability, torn-page, doublewrite, group-commit, postgresql, innodb, oracle, learning]
aliases: [Write-ahead logging, WAL, ARIES, Crash recovery, Checkpoint, Full-page write, Doublewrite buffer, Group commit]
---

# L1-03 — WAL, checkpoint và crash recovery

> **Bài này dành cho ai?** Bạn biết "database ghi log trước rồi mới ghi dữ liệu" nhưng chưa trả lời được: log chứa cái gì ở mức byte, sau khi rút điện database dựng lại trạng thái đúng theo thứ tự nào, và vì sao tắt một tham số tưởng vô hại có thể khiến database không khởi động lại được.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1 (cơ chế chung). Nên đọc trước: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] (page, `pd_lsn`, buffer pool, ai ghi page bẩn). Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Quy tắc write-ahead phát biểu chính xác là gì, và nó ràng buộc ai?
> 2. *Steal* và *no-force* là hai quyết định gì của buffer manager, và vì sao chúng sinh ra nhu cầu undo và redo?
> 3. ARIES làm gì ở từng pha analysis, redo, undo? Vì sao redo cả những thay đổi sắp bị huỷ?
> 4. Vì sao PostgreSQL phục hồi mà không có pha undo?
> 5. Torn page là gì, vì sao bản ghi WAL dạng delta bó tay với nó, và hai cách vá khác nhau thế nào?
> 6. Vì sao 16 client commit đồng thời lại tốn ít `fsync` hơn 1 client?

> [!summary] TL;DR (8 dòng)
> 1. **WAL** là nhật ký chỉ ghi nối đuôi mọi thay đổi. Mỗi bản ghi có một địa chỉ tăng dần gọi là **LSN**.
> 2. **Quy tắc write-ahead:** page mang LSN = X chỉ được ghi ra đĩa sau khi log đã bền tới X; `COMMIT` chỉ trả về sau khi bản ghi commit đã bền.
> 3. Buffer manager chọn **steal** (được ghi page chứa thay đổi chưa commit) và **no-force** (không buộc ghi page lúc commit) để nhanh; cái giá là phải có **undo** và **redo**.
> 4. **ARIES** phục hồi bằng ba lượt trên log: *analysis* (ai đang dở, page nào có thể bẩn), *redo* (lặp lại toàn bộ lịch sử), *undo* (huỷ kẻ thua, ghi CLR để việc huỷ cũng khởi động lại được).
> 5. **Checkpoint** giới hạn độ dài log phải đọc lại. Checkpoint thực tế là *fuzzy*: không dừng hệ thống.
> 6. **Torn page** (page ghi dở) phá giả định của redo. PostgreSQL chép cả page vào WAL ở lần sửa đầu sau checkpoint; InnoDB ghi page hai lần qua doublewrite buffer.
> 7. **Group commit:** nhiều transaction chung một lần `fsync`. Đây là lý do thông lượng commit không bị trói vào số `fsync` mỗi giây của đĩa.
> 8. PostgreSQL không có pha undo vì phiên bản cũ nằm ngay trong heap; InnoDB và Oracle redo rồi rollback bằng undo log.

---

## 0. Ẩn dụ: sổ nhật ký của kế toán

Một kế toán sửa số liệu trên các tờ sổ cái (page) đang bày trên bàn (buffer pool). Trước khi sửa bất cứ gì, anh ta viết một dòng vào **sổ nhật ký** đóng gáy, đánh số trang liên tục (WAL). Cháy nhà, mất hết giấy trên bàn; còn sổ nhật ký trong két và các tờ sổ cái đã cất kho.

| Văn phòng kế toán | Database |
|---|---|
| Sổ nhật ký đóng gáy, chỉ viết tiếp | WAL, append-only |
| Số thứ tự dòng nhật ký | LSN |
| Trên mỗi tờ sổ cái ghi "đã cập nhật tới dòng nhật ký số mấy" | `pageLSN` (`pd_lsn`) |
| Không cất tờ sổ cái vào kho khi dòng nhật ký tương ứng chưa vào két | Quy tắc write-ahead |
| Cuối ngày: cất hết giấy trên bàn, ghi "đã chốt tới dòng N" | Checkpoint |
| Sau cháy: đọc nhật ký từ dòng chốt, làm lại từng việc | Redo |
| Việc nào chưa có chữ ký hoàn tất thì gạch ngược lại | Undo |
| Gom chữ ký của năm khách rồi mang vào két một lần | Group commit |

---

## 1. Vì sao cần log, và log chứa gì

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Tài liệu PostgreSQL "current" là bản **19**; lab chạy trên **16.16**. MySQL đối chiếu theo Reference Manual **8.4**, Oracle theo Database Concepts **19c**. ARIES theo bài báo gốc của Mohan và cộng sự (1992), đối chiếu qua bản tóm tắt [W1].

Ghi thẳng page dữ liệu lúc commit có hai vấn đề. Một transaction chạm 20 page nằm rải rác thì cần 20 lần ghi ngẫu nhiên, và nếu mất điện sau lần thứ 7 thì đĩa ở trạng thái nửa vời không có cách nhận ra. Log đổi 20 lần ghi ngẫu nhiên thành **một lần ghi tuần tự**, và biến "trạng thái đúng" thành thứ **tính lại được**: trạng thái = ảnh đĩa cũ + log.

### 1.1 LSN

LSN (log sequence number) là vị trí của bản ghi trong dòng log, tăng đơn điệu. Ba nơi giữ LSN và so sánh chúng là toàn bộ logic phục hồi:

| Nơi giữ | Ý nghĩa |
|---|---|
| Mỗi bản ghi log | Địa chỉ của nó; kèm `prevLSN` trỏ về bản ghi trước của cùng transaction |
| Mỗi page (`pageLSN`) | Bản ghi log mới nhất đã được áp lên page này |
| "Flushed LSN" toàn cục | Log đã bền trên đĩa tới đâu |

Ở PostgreSQL, LSN là một số 64-bit viết dạng `0/590D140`; file WAL được chia thành segment (đo ở lab: 16 MB mỗi segment, khối WAL 8 kB). InnoDB cũng dùng LSN tăng dần và duy trì 32 file redo trong thư mục `#innodb_redo`, mỗi file bằng 1/32 `innodb_redo_log_capacity`. [M7]

### 1.2 Quy tắc write-ahead

Hai điều kiện, áp lên hai tác nhân khác nhau:

1. **Lên buffer manager:** trước khi ghi một page ra đĩa, log phải bền tới `pageLSN` của page đó. (Bảo đảm undo được.)
2. **Lên commit:** trước khi báo thành công cho client, bản ghi commit phải bền. (Bảo đảm redo được.)

### 1.3 Physical, logical, physiological

| Kiểu bản ghi | Nội dung | Ưu | Nhược |
|---|---|---|---|
| Physical | "Byte 7904–7946 của page 12 trở thành …" | Redo đơn giản, idempotent | To; mọi dịch chuyển byte trong page đều phải ghi |
| Logical | "`UPDATE acct SET bal = 90 WHERE id = 1`" | Nhỏ | Redo phải chạy lại cả executor; không idempotent; phụ thuộc trạng thái toàn cục |
| **Physiological** | "Trên **page 0** của quan hệ 16481, cập nhật tuple ở **ô 2**, tạo bản mới ở ô 89" | Nhỏ, redo cục bộ một page | Cần page ở trạng thái nhất quán để áp (xem torn page) |

*Physiological* nghĩa là **vật lý tới page, logic trong page** ◇ (thuật ngữ của Gray và Reuter; ARIES dùng kiểu này). Bản ghi thật đo ở Lab 1 đúng dạng đó:

```
Heap  len 71  HOT_UPDATE old_xmax: 769, old_off: 2, new_xmax: 0, new_off: 89,
      blkref #0: rel 1663/5/16481 blk 0
```

Nó chỉ rõ page (file 16481, block 0) nhưng bên trong page chỉ nói số ô, không nói byte offset. Vì thế việc dồn page không phải ghi log từng byte.

---

## 2. Steal và force: bốn ô lựa chọn

Hai câu hỏi độc lập cho buffer manager:

- **Steal?** Có được ghi ra đĩa một page đang chứa thay đổi của transaction **chưa commit** không?
- **Force?** Có **bắt buộc** ghi mọi page của một transaction ra đĩa lúc nó commit không?

| | No-steal | Steal |
|---|---|---|
| **Force** | Không cần undo, không cần redo. Nhưng buffer pool phải chứa hết mọi page của mọi transaction đang chạy, và commit là một loạt ghi ngẫu nhiên. | Cần undo. Commit vẫn chậm. |
| **No-force** | Cần redo. Transaction lớn hơn RAM thì không chạy được. | **Cần cả undo và redo. Đây là lựa chọn của gần như mọi engine đĩa.** |

Steal + no-force cho buffer manager toàn quyền quyết định ghi page nào lúc nào, và commit chỉ tốn một lần ghi log. WAL là thứ làm cho sự tự do đó an toàn.

---

## 3. ARIES: ba lượt trên log

ARIES dựa trên ba nguyên tắc [W1]: (1) write-ahead logging; (2) **lặp lại lịch sử** khi redo: dựng lại đúng trạng thái ngay trước crash, kể cả thay đổi của transaction chưa commit; (3) **ghi log cả thao tác undo** bằng *compensation log record* (CLR), để crash trong lúc phục hồi không làm việc huỷ bị lặp.

Hai bảng trong RAM, được chụp vào log mỗi checkpoint [W1]:

- **Bảng transaction (TT):** transaction đang chạy → `lastLSN` (bản ghi cuối của nó).
- **Bảng page bẩn (DPT):** page bẩn → `recLSN` (LSN đầu tiên làm nó bẩn kể từ lần cuối nó sạch).

![[Database-Mastery/assets/dbm-l1-03-aries-ba-pha.svg]]

### 3.1 Ví dụ từng bước

Ba page P1, P2, P3 chứa ba số dư A = 100, B = 50, C = 5. Log trước crash:

| LSN | Bản ghi | prevLSN |
|---|---|---|
| 10 | T1 sửa P1: A 100 → 90 | — |
| 20 | T2 sửa P3: C 5 → 6 | — |
| 30 | CHECKPOINT: TT = {T1: 10, T2: 20}, DPT = {P1: 10, P3: 20} | |
| 40 | T1 sửa P2: B 50 → 70 (cộng 20) | 10 |
| 50 | T2 COMMIT | 20 |
| 60 | T3 sửa P2: B 70 → 80 (cộng 10) | — |
| 70 | T1 sửa P1: A 90 → 85 | 40 |
| | **CRASH** | |

> T1 và T3 đều chưa commit mà cùng sửa B chỉ hợp lệ vì đây là phép **cộng dồn** dưới khoá increment: hai phép cộng giao hoán, nên khoá cho phép chạy đồng thời, và undo là trừ lại đúng lượng đã cộng. [A1] Với khoá ghi độc quyền thông thường, T3 phải chờ T1 (không có dirty write).

Trước crash, buffer manager đã kịp ghi P2 ra đĩa (sau LSN 60). P1 và P3 chưa từng được ghi. Trên đĩa: A = 100 (pageLSN 0), B = 80 (pageLSN 60), C = 5 (pageLSN 0). Hai điều sai cùng lúc: B chứa thay đổi của T1 và T3 chưa commit (hệ quả của *steal*), C thiếu thay đổi của T2 đã commit (hệ quả của *no-force*).

**Pha 1 — Analysis** (từ checkpoint tới cuối log). Nạp TT và DPT từ bản ghi checkpoint, rồi đọc tiến:

- LSN 40: T1.lastLSN = 40; P2 chưa có trong DPT nên thêm với recLSN = 40.
- LSN 50: T2 commit, bỏ khỏi TT.
- LSN 60: thêm T3 (lastLSN 60); P2 đã có trong DPT, giữ recLSN = 40.
- LSN 70: T1.lastLSN = 70.

Kết quả: kẻ thua = {T1: 70, T3: 60}; DPT = {P1: 10, P3: 20, P2: 40}. DPT là tập **bao trùm**: nó có thể chứa page thực ra đã sạch (như P2), không bao giờ thiếu page bẩn.

**Pha 2 — Redo** (từ recLSN nhỏ nhất = 10 tới cuối log). Với mỗi bản ghi sửa page, kiểm ba điều, phép rẻ làm trước [W1]: page có trong DPT không; LSN bản ghi có ≥ recLSN của page không; cuối cùng mới đọc page và so `pageLSN < LSN`.

| LSN | Page | pageLSN hiện có | Quyết định |
|---|---|---|---|
| 10 | P1 | 0 | Làm lại: A = 90, pageLSN = 10 |
| 20 | P3 | 0 | Làm lại: C = 6, pageLSN = 20 |
| 40 | P2 | 60 | Bỏ qua (đĩa đã mới hơn) |
| 60 | P2 | 60 | Bỏ qua |
| 70 | P1 | 10 | Làm lại: A = 85, pageLSN = 70 |

Sau redo: A = 85, B = 80, C = 6, đúng bằng trạng thái RAM lúc crash. Redo **không quan tâm** transaction thắng hay thua. So sánh `pageLSN` làm cho redo *idempotent*: crash giữa redo rồi chạy lại vẫn ra cùng kết quả.

**Pha 3 — Undo** (đi lùi). Luôn chọn LSN lớn nhất trong các bản ghi còn phải huỷ của mọi kẻ thua:

| Bước | Huỷ bản ghi | Thao tác | Ghi CLR | undoNextLSN |
|---|---|---|---|---|
| 1 | 70 (T1) | A 85 → 90 | LSN 80 | 40 |
| 2 | 60 (T3) | B 80 → 70 | LSN 90 | — (T3 kết thúc) |
| 3 | 40 (T1) | B 70 → 50 | LSN 100 | 10 |
| 4 | 10 (T1) | A 90 → 100 | LSN 110 | — (T1 kết thúc) |

Kết quả cuối: A = 100, B = 50, C = 6. Chỉ còn tác động của T2.

### 3.2 Vì sao thiết kế như vậy

- **Vì sao redo cả kẻ thua?** Để page ở đúng trạng thái mà bản ghi undo giả định. Bản ghi physiological "huỷ thay đổi ở ô 2 của page 0" chỉ có nghĩa khi page đang ở trạng thái ngay sau thay đổi đó. Lặp lại lịch sử trước, huỷ sau thì undo lúc phục hồi và rollback lúc bình thường là **cùng một đoạn mã**.
- **Vì sao CLR?** CLR mô tả thao tác huỷ theo dạng redo-only và mang `undoNextLSN` trỏ tới bản ghi kế tiếp cần huỷ. [W1] Nếu crash sau bước 2 ở trên, lần phục hồi sau sẽ redo CLR 80 và 90, rồi undo tiếp từ `undoNextLSN = 40` của T1; bản ghi 70 và 60 không bị huỷ lần thứ hai. Lượng việc undo vì thế có trần dù crash lặp lại bao nhiêu lần.
- **Vì sao huỷ theo LSN giảm dần trên toàn cục?** Để một lượt đọc lùi duy nhất trên log phục vụ mọi kẻ thua cùng lúc [A1], thay vì quét riêng cho từng transaction. Trong mỗi transaction, thứ tự ngược là bắt buộc; giữa hai kẻ thua, khoá đã bảo đảm chúng không ghi đè giá trị của nhau (ở đây phép cộng trên B giao hoán: trừ 10 và trừ 20 theo thứ tự nào cũng ra 50).

---

## 4. Checkpoint

Không có checkpoint thì phục hồi phải đọc log từ đầu. Checkpoint là một mốc ghi vào log để phục hồi không phải bắt đầu từ đầu. Nó cam kết điều gì thì tuỳ loại: với sharp checkpoint và với PostgreSQL, mọi thay đổi trước **điểm redo** đã nằm trong file dữ liệu; còn fuzzy checkpoint của ARIES **không** ép ghi page bẩn ra đĩa, nó ghi lại bảng transaction và bảng page bẩn để biết redo phải bắt đầu từ đâu. [A1]

- **Sharp checkpoint:** dừng mọi ghi, đẩy hết page bẩn, ghi dấu. Đơn giản, nhưng hệ thống đứng hình.
- **Fuzzy checkpoint:** ghi dấu bắt đầu, vừa chụp bảng vừa cho hệ thống chạy tiếp, rồi ghi dấu kết thúc. [W1]

Cách ba engine làm:

| | Cơ chế | Nguồn |
|---|---|---|
| PostgreSQL | Ghi nhớ **vị trí redo** lúc bắt đầu, rồi ghi mọi page bẩn rải ra theo `checkpoint_completion_target` (mặc định 0.9 của chu kỳ), `fsync` các file, cuối cùng ghi bản ghi checkpoint. Phục hồi đọc bản ghi checkpoint mới nhất để lấy vị trí redo. Kích hoạt mỗi `checkpoint_timeout` (5 phút) hoặc khi WAL sắp vượt `max_wal_size` (1 GB). | [P8][P6] |
| InnoDB | *Fuzzy checkpointing*: đẩy page bẩn theo lô nhỏ liên tục; LSN checkpoint được ghi vào header file redo; redo dùng nhiều dung lượng hơn `innodb_redo_log_capacity` thì đẩy page hung hăng hơn. | [M9][M7] |
| Oracle | *Incremental checkpoint*: DBW kiểm tra ít nhất mỗi 3 giây; khi ghi page bẩn thì vị trí checkpoint tiến lên và CKPT ghi nó vào control file. Vị trí checkpoint do buffer bẩn **cũ nhất** quyết định. | [O2] |

Lab 1 cho thấy tính "fuzzy" của PostgreSQL bằng số: `pg_controldata` in vị trí bản ghi checkpoint `0/590B168` và vị trí redo `0/590B130`. Vị trí redo đứng **trước** bản ghi checkpoint: mọi thay đổi xảy ra trong lúc checkpoint đang chạy nằm giữa hai mốc đó và sẽ được phát lại.

**Đánh đổi cốt lõi:** checkpoint thưa thì phục hồi lâu và phải giữ nhiều log; checkpoint dày thì nhiều I/O ghi và (ở PostgreSQL) WAL phình vì full-page image. [P8]

---

## 5. Torn page

![[Database-Mastery/assets/dbm-l1-03-torn-page-hai-cach-chong.svg]]

Ổ đĩa ghi theo sector 512 byte; một page 8192 byte là 16 sector. Mất điện giữa chừng có thể để lại page mà một phần sector mới, phần còn lại cũ. [P7] Bản ghi physiological không sửa được page như vậy: nó giả định cấu trúc trong page nhất quán. `pageLSN` cũng không tin được, vì nó nằm ở đầu page và có thể đã là giá trị mới trong khi nửa sau còn cũ.

**PostgreSQL: full-page writes.** Lần sửa đầu tiên của mỗi page sau một checkpoint, WAL chứa **cả ảnh page**. Khi phục hồi, ảnh này được chép đè lên page (không cần đọc nội dung cũ), rồi các bản ghi delta phía sau được áp tiếp. [P7][P6] Mặc định `full_page_writes = on`; có thể tắt khi filesystem tự chống ghi dở, tài liệu nêu ZFS làm ví dụ. [P7] Bộ điều khiển RAID có pin cũng **không** tự động chống được torn page, trừ khi nó bảo đảm dữ liệu tới bộ nhớ có pin theo nguyên page 8 kB. [P7]

**InnoDB: doublewrite buffer.** Page sắp flush được ghi trước vào file doublewrite thành một khối tuần tự lớn với một lần `fsync`, rồi mới ghi vào vị trí thật. Nếu tiến trình hoặc máy chết giữa lần ghi thứ hai, phục hồi lấy bản tốt từ doublewrite. Tài liệu nhấn mạnh rằng dù ghi hai lần, chi phí I/O không tăng gấp đôi. [M6] Nhờ đó redo log của InnoDB không cần chứa ảnh page.

| | Full-page image (PostgreSQL) | Doublewrite (InnoDB) |
|---|---|---|
| Bản page nguyên vẹn nằm ở | Trong WAL | File doublewrite riêng |
| Trả giá lúc | Lần sửa đầu của page sau mỗi checkpoint | Mỗi lần flush page |
| Ảnh hưởng tới log | WAL lớn hơn nhiều ngay sau checkpoint; replica và archive cũng nhận phần này | Không |
| Giảm chi phí bằng | Checkpoint thưa hơn; `wal_compression` (`pglz`, `lz4`, `zstd`) [P6] | Đặt file doublewrite trên thiết bị nhanh nhất [M6] |

---

## 6. Group commit và các mức độ bền

`fsync` là thao tác đắt nhất trên đường commit. Nếu mỗi transaction tự `fsync` thì thông lượng bị chặn ở số `fsync` mỗi giây của thiết bị. **Group commit:** trong lúc một `fsync` đang chạy, các transaction khác vẫn nối bản ghi commit vào WAL buffer; lần `fsync` kế tiếp mang tất cả xuống đĩa cùng lúc.

Ở PostgreSQL, hiệu ứng này xảy ra tự nhiên kể cả khi `commit_delay = 0` (mặc định): các phiên tới điểm flush trong lúc một flush khác đang chạy sẽ đi chung chuyến sau. `commit_delay` (micro-giây) thêm một quãng ngủ có chủ đích cho người dẫn đầu, chỉ khi có ít nhất `commit_siblings` (mặc định 5) transaction khác đang mở. [P8][P6]

Các mức nới độ bền của PostgreSQL [P6]:

| Thiết lập | Client nhận OK khi | Crash thì mất | Có hỏng dữ liệu không |
|---|---|---|---|
| `synchronous_commit = on` (mặc định) | WAL đã flush | Không mất commit đã báo | Không |
| `synchronous_commit = off` | Ngay, WAL flush sau | Tối đa khoảng 3 × `wal_writer_delay` (≈ 600 ms mặc định) | **Không**: trạng thái vẫn nhất quán, như thể các transaction cuối đã abort |
| `fsync = off` | Ngay | Không xác định | **Có thể hỏng không cứu được** |

Khác biệt giữa hai dòng cuối là điểm hay bị nhầm nhất: `synchronous_commit = off` chỉ trì hoãn điều kiện 2 của quy tắc write-ahead (commit bền), còn điều kiện 1 (log trước page) vẫn giữ. `fsync = off` bỏ cả hai.

RocksDB dùng WAL cho mục đích hẹp hơn: bảo vệ memtable. Mỗi lần ghi vào cả memtable và WAL; một file WAL bị xoá hoặc lưu trữ khi mọi column family đã flush qua số thứ tự lớn nhất trong nó. Cấu hình mặc định bảo đảm nhất quán khi **tiến trình** chết, bằng cách flush WAL sau mỗi lần ghi của người dùng. [K2]

---

## 7. Ai có pha undo, ai không

| | Redo | Undo khi phục hồi | Mở cho kết nối khi |
|---|---|---|---|
| ARIES chuẩn | Lặp lại lịch sử | Có, ghi CLR | Không bắt buộc chờ undo: bài báo đặt mục tiêu nhận transaction mới trước khi undo xong [A1] |
| InnoDB | Áp redo lúc khởi tạo, **trước** khi nhận kết nối | Rollback transaction dở bằng undo log, do luồng nền chạy **song song** với kết nối mới; kết nối mới có thể vướng lock của transaction đang được phục hồi | Ngay sau redo [M8] |
| Oracle | *Cache recovery* (rolling forward): áp mọi thay đổi trong online redo log, kể cả chưa commit; redo cũng tái tạo undo segment | *Transaction recovery* (rolling back) bằng undo; transaction mới có thể tự rollback từng block nó cần thay vì chờ SMON | [O2] |
| PostgreSQL | Áp WAL từ vị trí redo | **Không có** | Sau redo và checkpoint cuối phục hồi |

**Vì sao PostgreSQL không cần undo.** `UPDATE` không ghi đè mà tạo tuple mới; tuple cũ còn nguyên trong heap. Một transaction "bị huỷ" chỉ cần **không được đánh dấu commit** trong nhật ký trạng thái transaction: mọi tuple nó tạo ra tự động vô hình với mọi snapshot, và sẽ được `VACUUM` dọn sau. Phục hồi vì thế chỉ là redo. Lab 2 xác nhận: log khởi động chỉ có `redo starts at` và `redo done at`, và thay đổi chưa commit không hiện ra. Cái giá được trả ở nơi khác: rác trong heap và nhu cầu `VACUUM`. Tài liệu PostgreSQL mô tả phục hồi từ WAL là *roll-forward*, tức REDO [P9]; lời giải thích vì sao không cần undo ở trên là suy ra từ cơ chế MVCC và khớp với Lab 2.

Hệ quả vận hành với engine có undo: tài liệu MySQL cho biết rollback một transaction dở có thể mất **gấp ba tới bốn lần** thời gian nó đã chạy trước khi bị ngắt, và không huỷ được việc rollback đó. [M8]

---

## 8. Những vấn đề hóc búa

### 8.1 Tắt `full_page_writes` rồi gặp torn page: database không khởi động được

**Hiện tượng (Lab 3, chạy thật).** Cùng một kịch bản "sửa một hàng, crash, nửa sau của page bị ghi rác":

- `full_page_writes = on`: khởi động bình thường, hàng có giá trị mới.
- `full_page_writes = off`: phục hồi dừng với `FATAL: invalid page in block 0 of relation base/5/16481` sau cảnh báo `page verification failed`, server **không lên**.

**Nguyên nhân.** Bản ghi `HOT_UPDATE` là delta. Redo đọc page lên để áp delta, checksum phát hiện page hỏng, không có ảnh nào để thay. Không bật checksum thì còn tệ hơn: delta được áp lên page rác mà không ai biết.

**Giới hạn còn lại.** Full-page image chỉ cứu page **có thay đổi sau checkpoint cuối**. Page hỏng vì lý do khác (bit rot, firmware) trên một page không ai sửa thì WAL không có ảnh; chỉ checksum phát hiện được và phải lấy lại từ backup hoặc replica.

**Thực tế.** Chỉ tắt khi tầng dưới thật sự bảo đảm ghi nguyên tử page 8 kB. Tài liệu chỉ nêu ZFS làm ví dụ. [P7]

### 8.2 Bão full-page image sau mỗi checkpoint

**Hiện tượng (Lab 1).** Hai câu `UPDATE` một hàng giống hệt nhau, chạy liên tiếp ngay sau `CHECKPOINT`:

| | Bản ghi | Byte WAL |
|---|---|---|
| UPDATE thứ nhất | `FPI_FOR_HINT` 8169 + `LOCK` 54 + `UPDATE` 3133 + `Btree INSERT_LEAF` 7453 + `COMMIT` 34 | **18 843** |
| UPDATE thứ hai | `HOT_UPDATE` 71 + `COMMIT` 34 | **105** |

Trong cả đoạn log đó, ảnh page chiếm 97,76% số byte.

**Nguyên nhân.** Mỗi page (heap, index, và cả page chỉ bị đặt hint bit khi bật checksum) trả một ảnh ở lần chạm đầu sau checkpoint. [P8]

**Hệ quả.** Đỉnh WAL ngay sau checkpoint, kéo theo đỉnh băng thông replication và archive; `wal_buffers` nhỏ thì backend phải tự ghi WAL trong khi giữ exclusive lock trên page. [P8] Bảng có khoá ngẫu nhiên (UUID v4) chạm rất nhiều page index khác nhau nên chịu nặng nhất.

**Đo.** `pg_stat_wal.wal_fpi` so với `wal_records`; `pg_waldump --stats=record`.

**Xử lý.** Tăng `checkpoint_timeout` và `max_wal_size` (đổi lấy phục hồi lâu hơn); bật `wal_compression`; ưu tiên khoá tăng dần theo thời gian để các lần ghi dồn vào ít page.

### 8.3 Thời gian phục hồi không tỷ lệ với "lượng dữ liệu mất"

**Hiện tượng.** Sau crash, database mất 20 phút mới nhận kết nối dù chỉ vài giây cuối chưa được checkpoint.

**Nguyên nhân.** Redo bắt đầu từ vị trí redo của checkpoint **hoàn tất** gần nhất, có thể cách hiện tại gần hai chu kỳ. Redo truyền thống chạy một luồng và phải đọc ngẫu nhiên từng page mà log nhắc tới, trong khi lúc bình thường nhiều backend sinh log song song. PostgreSQL có `recovery_prefetch` (mặc định `try`) để nhờ kernel đọc trước các block sắp cần. [P8] Với engine có undo, cộng thêm thời gian rollback (mục 7).

**Đo.** Dòng log `redo starts at … redo done at …` và hiệu hai LSN; khoảng cách giữa các checkpoint (`log_checkpoints`).

**Xử lý.** Chọn `checkpoint_timeout`/`max_wal_size` theo mục tiêu thời gian phục hồi chứ không theo mặc định; với hệ cần sẵn sàng cao, dựa vào failover sang replica thay vì chờ phục hồi tại chỗ.

### 8.4 Transaction dài giữ đuôi log

**Hiện tượng.** Ổ chứa log đầy dù tải ghi không tăng.

**Nguyên nhân chung.** Log chỉ được cắt tới điểm mà không ai còn cần. "Ai" gồm: checkpoint (vị trí redo), và ở engine có undo trong log hoặc undo log, transaction đang chạy **lâu nhất**. Trong ARIES, undo có thể phải đọc lùi tới bản ghi đầu tiên của kẻ thua già nhất.

**PostgreSQL.** Đuôi WAL không bị transaction dài giữ, nhưng bị giữ bởi archive lỗi, replication slot của standby chậm hoặc đã chết, và `wal_keep_size`. [P8] Transaction dài gây hại ở chỗ khác: chặn `VACUUM`.

**Xử lý.** Cảnh báo theo tuổi transaction già nhất và theo độ trễ của từng replication slot; đặt giới hạn giữ WAL cho slot.

### 8.5 Checkpoint làm độ trễ dao động

**Hiện tượng.** Cứ vài phút p99 lại nhô lên.

**Nguyên nhân.** Checkpoint ghi hàng loạt page vào page cache của kernel rồi `fsync`; nếu kernel dồn việc đẩy đĩa vào lúc `fsync`, mọi I/O khác cùng thiết bị bị chậm. Cộng thêm bão full-page image ngay sau đó (8.2).

**Xử lý.** Giữ `checkpoint_completion_target` ở 0.9 để rải đều (tài liệu khuyên không vượt 0.9) [P8]; `checkpoint_flush_after` (mặc định 256 kB trên Linux) ép kernel đẩy sớm theo từng phần [P6]; theo dõi `checkpoint_warning` để biết khi checkpoint bị kích bởi dung lượng WAL thay vì bởi thời gian.

### 8.6 "Đã `fsync`" chưa chắc đã bền

**Hiện tượng (Lab 4).** `pg_test_fsync` trên máy thử báo khoảng 15 000 tới 26 000 lần đồng bộ mỗi giây, tức 40–65 micro-giây mỗi lần.

**Nguyên nhân.** Con số đó nhanh hơn nhiều so với khả năng của một thiết bị thật sự đẩy cache xuống vật liệu bền. Tầng dưới (ở đây là đĩa ảo) trả lời xong trước khi dữ liệu an toàn. Tài liệu PostgreSQL cảnh báo đúng điều này: nhiều ổ có cache ghi trễ dễ bay hơi, nhiều SSD mặc định không tôn trọng lệnh flush, và hệ điều hành không thể tự bảo đảm dữ liệu đã tới nơi bền. [P7]

**Hệ quả.** Mọi bảo đảm trong bài này là bảo đảm **có điều kiện**: đúng nếu `fsync` nói thật. Chi tiết về các tầng cache và cách kiểm thuộc bài về phần cứng và hệ điều hành của series.

---

## 9. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16**, cụm riêng `initdb -k`, `shared_buffers = 32MB`, ext4 trên đĩa ảo. "Crash" được giả lập bằng `pg_ctl stop -m immediate` (tiến trình chết ngay, không checkpoint). Lab 3 **phá hỏng cụm**: chỉ chạy trên cụm vứt đi.

### Lab 1 — Đọc WAL bằng `pg_waldump`

```bash
psql -c "CREATE TABLE acct(id int PRIMARY KEY, bal int, pad text);
         INSERT INTO acct SELECT g, 100, repeat('x',50) FROM generate_series(1,1000) g; CHECKPOINT;"
pg_controldata $PGDATA | grep -E 'checkpoint location|REDO location|WAL segment'
#  Latest checkpoint location:        0/590B168
#  Latest checkpoint's REDO location: 0/590B130
#  Bytes per WAL segment:             16777216
L0=$(psql -Atc "select pg_current_wal_insert_lsn()")
psql -c "update acct set bal=bal-10 where id=1" -c "update acct set bal=bal+10 where id=2"
L1=$(psql -Atc "select pg_current_wal_insert_lsn()")
pg_waldump -p $PGDATA/pg_wal -s $L0 -e $L1
pg_waldump -p $PGDATA/pg_wal -s $L0 -e $L1 --stats=record
```

Kết quả rút gọn (8 bản ghi, tổng 19 005 byte, trong đó ảnh page 18 580 byte):

```
XLOG  FPI_FOR_HINT   tot 8169   blk 0 FPW
Heap  LOCK           tot   54
Heap  UPDATE         tot 3133   blk 11 FPW, blk 0
Btree INSERT_LEAF    tot 7453   blk 1 FPW
Xact  COMMIT         tot   34
Heap2 PRUNE          tot   57
Heap  HOT_UPDATE     tot   71   blk 0
Xact  COMMIT         tot   34
```

### Lab 2 — Crash với một transaction đã commit và một transaction dở

```bash
psql -c "checkpoint" -c "update acct set bal=555 where id=10"
psql -c "begin; update acct set bal=999 where id=11; select pg_sleep(30);" &
sleep 1; pg_ctl -D $PGDATA -m immediate stop; pg_ctl -D $PGDATA start
```

Log khởi động:

```
LOG:  database system was not properly shut down; automatic recovery in progress
LOG:  redo starts at 0/592AFB0
LOG:  redo done at 0/592ECE8
LOG:  checkpoint starting: end-of-recovery immediate wait
LOG:  database system is ready to accept connections
```

`SELECT id, bal … WHERE id IN (10,11)` trả `10 | 555` và `11 | 100`. Không có dòng nào về undo.

### Lab 3 — Torn page, có và không có full-page image

```bash
F=$PGDATA/$(psql -Atc "select pg_relation_filepath('acct')")
psql -c "checkpoint" -c "update acct set bal=777 where id=3"
pg_ctl -D $PGDATA -m immediate stop
dd if=/dev/urandom of=$F bs=4096 seek=1 count=1 conv=notrunc   # rác vào nửa sau của block 0
pg_ctl -D $PGDATA start          # lên bình thường; id=3 có bal=777

psql -c "alter system set full_page_writes=off" -c "select pg_reload_conf()" \
     -c "checkpoint" -c "update acct set bal=888 where id=4"
pg_ctl -D $PGDATA -m immediate stop
dd if=/dev/urandom of=$F bs=4096 seek=1 count=1 conv=notrunc
pg_ctl -D $PGDATA start          # KHÔNG lên
#  WARNING: page verification failed, calculated checksum 49179 but expected 21526
#  CONTEXT: WAL redo at 0/593A5E0 for Heap/HOT_UPDATE: ... blkref #0: rel 1663/5/16481, blk 0
#  FATAL:   invalid page in block 0 of relation base/5/16481
```

### Lab 4 — Group commit đo bằng số `fsync`

```bash
pgbench -i -s 5
for c in 1 4 16; do
  psql -c "select pg_stat_reset_shared('wal')"
  pgbench -N -c $c -j 2 -T 6
  psql -c "select wal_sync from pg_stat_wal"
done
```

| Client | Transaction trong 6 giây | `wal_sync` | Transaction mỗi `fsync` |
|---|---|---|---|
| 1 | 23 796 | 23 798 | 1,00 |
| 4 | 36 481 | 28 617 | 1,27 |
| 16 | 37 681 | 19 456 | 1,94 |
| 4, `synchronous_commit = off` | 42 025 | 36 | 1167 |

Máy lab có 2 CPU và `fsync` rất rẻ (mục 8.6), nên tỷ lệ gom còn thấp; trên thiết bị có `fsync` cỡ mili-giây, tỷ lệ này cao hơn nhiều ◇ (kỳ vọng, chưa đo trên phần cứng như vậy).

---

## 10. Hiểu lầm thường gặp

> [!question]- "WAL là để replication?"
> Replication dùng lại WAL, nhưng lý do tồn tại của nó là atomicity và durability trên một máy. Không có replica vẫn phải có WAL.

> [!question]- "Checkpoint là lúc dữ liệu được commit?"
> Commit bền ngay khi bản ghi commit vào log. Checkpoint chỉ rút ngắn đoạn log phải phát lại, không liên quan tới ranh giới transaction.

> [!question]- "Redo chỉ làm lại transaction đã commit?"
> Redo làm lại **mọi thứ** trong log, kể cả của transaction dở. Phân biệt thắng thua là việc của pha undo (ARIES, InnoDB, Oracle) hoặc của quy tắc hiển thị MVCC (PostgreSQL).

> [!question]- "`synchronous_commit = off` có thể làm hỏng database?"
> Không. Nó có thể làm mất vài trăm mili-giây commit cuối, nhưng trạng thái sau phục hồi nhất quán. Thứ làm hỏng là `fsync = off`. [P6]

> [!question]- "Có checksum rồi thì không cần full-page writes?"
> Checksum **phát hiện** page hỏng; nó không có dữ liệu để **sửa**. Lab 3 cho thấy: có checksum, không có ảnh page, kết quả là phát hiện được và dừng.

> [!question]- "Doublewrite làm InnoDB ghi chậm gấp đôi?"
> Lần ghi vào doublewrite là một khối tuần tự lớn với một `fsync` cho cả lô; tài liệu nói rõ chi phí không gấp đôi. [M6]

> [!question]- "Log lớn thì phục hồi lâu?"
> Phục hồi phụ thuộc đoạn log **từ vị trí redo của checkpoint cuối**, không phụ thuộc tổng log đang giữ.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Trong ví dụ mục 3, nếu P1 đã được ghi ra đĩa ngay sau LSN 10 thì bảng redo đổi thế nào?
> P1 trên đĩa có A = 90, pageLSN = 10. Bản ghi 10: pageLSN (10) không nhỏ hơn 10, bỏ qua. Bản ghi 70: 10 < 70, làm lại. Kết quả sau redo không đổi.

> [!question]- Câu 2. Crash lần hai xảy ra ngay sau khi CLR 90 đã bền. Lần phục hồi sau làm gì?
> Analysis thấy T1 có lastLSN = 80 (CLR, undoNextLSN = 40) và T3 có CLR 90 kết thúc chuỗi. Redo áp lại CLR 80 và 90 nếu page chưa có. Undo tiếp T1 từ LSN 40, rồi 10. Bản ghi 70 và 60 không bị huỷ lần nữa.

> [!question]- Câu 3. Vì sao buffer manager phải flush log trước khi "steal" một page bẩn?
> Page đó có thể chứa thay đổi chưa commit. Nếu page ra đĩa mà bản ghi log mô tả thay đổi chưa bền, sau crash không còn thông tin để undo.

> [!question]- Câu 4. Một hệ thống chọn force + no-steal. Nó có cần WAL không?
> Về lý thuyết không cần undo lẫn redo, nhưng việc ghi nhiều page lúc commit phải nguyên tử, điều mà đĩa không cho sẵn; và mọi page của transaction đang chạy phải nằm trong RAM. Thực tế vẫn cần một cơ chế kiểu log hoặc shadow paging.

> [!question]- Câu 5. PostgreSQL vừa checkpoint xong. Trong 1 giây tiếp theo có 10 000 câu UPDATE trải đều trên 10 000 page heap khác nhau. Ước lượng WAL sinh ra?
> Mỗi page trả một ảnh gần 8 kB ở lần chạm đầu: khoảng 80 MB cho heap, chưa kể page index. Cùng 10 000 câu đó ở giây thứ hai (cùng các page) chỉ sinh khoảng 1 MB.

> [!question]- Câu 6. Vì sao InnoDB có thể nhận kết nối trước khi rollback xong còn redo thì không?
> Redo đưa các page về trạng thái cấu trúc đúng; trước đó không thể đọc gì an toàn. Sau redo, transaction dở chỉ là transaction đang giữ lock: kết nối mới chạy song song và chỉ vướng nếu chạm đúng hàng đó. [M8]

---

## 12. Checklist thực hành

- [ ] Biết `checkpoint_timeout`, `max_wal_size` hiện tại và thời gian phục hồi tương ứng (đã diễn tập crash trên môi trường thử).
- [ ] `log_checkpoints` bật; biết tỷ lệ checkpoint do thời gian so với do dung lượng.
- [ ] `full_page_writes = on`, hoặc có bằng chứng tầng lưu trữ ghi nguyên tử 8 kB.
- [ ] Data checksums bật.
- [ ] Biết `wal_fpi / wal_records` ở giờ cao điểm; đã cân nhắc `wal_compression`.
- [ ] Không có `fsync = off` ở bất kỳ môi trường nào mà dữ liệu có giá trị.
- [ ] Nơi dùng `synchronous_commit = off` có ghi lại lý do và cửa sổ mất dữ liệu chấp nhận được.
- [ ] Đã chạy `pg_test_fsync` trên đúng thiết bị production và con số hợp lý với loại thiết bị.
- [ ] Có cảnh báo cho replication slot giữ WAL và cho archive bị lỗi.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng tầng L1: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] (buffer pool, `pd_lsn`, ai ghi page bẩn)

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Ba nguyên tắc ARIES; cấu trúc bản ghi và CLR với undoNextLSN; bảng transaction và bảng page bẩn; điểm bắt đầu và kết thúc ba pha; ba phép kiểm khi redo; fuzzy checkpoint | W1 (tóm tắt), bài báo gốc Mohan et al. 1992 (trích theo tên) |
| Mặc định `synchronous_commit`, `wal_sync_method` (Linux: `fdatasync`), `full_page_writes`, `wal_compression`, `wal_buffers`, `commit_delay`, `commit_siblings`, `checkpoint_timeout` 5 phút, `checkpoint_completion_target` 0.9, `checkpoint_flush_after` 256 kB, `max_wal_size` 1 GB; cửa sổ rủi ro 3 × `wal_writer_delay`; `fsync = off` có thể hỏng không cứu được | P6 |
| Sector 512 byte và page 16 sector; full-page image chống ghi dở; ZFS; BBU không tự chống torn page; cache ghi trễ và SSD không tôn trọng flush; CRC-32C trên bản ghi WAL | P7 |
| Checkpoint bảo đảm gì; vị trí redo; hai điều kiện kích hoạt; rải ghi; full-page image làm tăng WAL sau checkpoint; `XLogInsertRecord` có thể phải ghi khi giữ lock; cơ chế `commit_delay` và group commit khi delay = 0; điều gì giữ segment WAL; `recovery_prefetch` | P8 |
| Doublewrite: thứ tự ghi, một `fsync` cho khối tuần tự, chi phí không gấp đôi, các giá trị `innodb_doublewrite` | M6 |
| Redo log InnoDB: LSN, 32 file trong `#innodb_redo`, LSN checkpoint trong header file, đẩy page hung hăng hơn khi vượt dung lượng | M7 |
| Các bước phục hồi của InnoDB; redo trước khi nhận kết nối; rollback nền song song; rollback có thể mất 3–4 lần thời gian transaction đã chạy | M8 |
| InnoDB fuzzy checkpointing, flush theo lô nhỏ | M9 |
| Oracle: vị trí checkpoint do buffer bẩn cũ nhất quyết định; incremental checkpoint mỗi 3 giây; cache recovery rồi transaction recovery; transaction mới tự rollback block | O2 |
| RocksDB: WAL bảo vệ memtable; khi nào WAL bị xoá; mặc định flush WAL sau mỗi lần ghi | K2 |
| Mọi số liệu ở mục 9 và các bảng số ở 8.1, 8.2, 8.6 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Một lượt đọc lùi khi undo; khoá increment; fuzzy checkpoint không ép ghi page; nhận transaction mới trước khi undo xong | A1 (đối chiếu ngày 2026-12-24) |
| Phục hồi của PostgreSQL là roll-forward (REDO) | P9 |
| ◇ Thuật ngữ physiological; kỳ vọng tỷ lệ group commit trên thiết bị `fsync` chậm | Kiến thức nền, **chưa mở nguồn đối chiếu** |

### Danh mục nguồn

- **P6** — PostgreSQL docs, *Write Ahead Log* (tham số): https://www.postgresql.org/docs/current/runtime-config-wal.html
- **P7** — PostgreSQL docs, *Reliability*: https://www.postgresql.org/docs/current/wal-reliability.html
- **P8** — PostgreSQL docs, *WAL Configuration*: https://www.postgresql.org/docs/current/wal-configuration.html
- **M6** — MySQL 8.4, *Doublewrite Buffer*: https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html
- **M7** — MySQL 8.4, *Redo Log*: https://dev.mysql.com/doc/refman/8.4/en/innodb-redo-log.html
- **M8** — MySQL 8.4, *InnoDB Recovery*: https://dev.mysql.com/doc/refman/8.4/en/innodb-recovery.html
- **M9** — MySQL 8.4, *InnoDB Checkpoints*: https://dev.mysql.com/doc/refman/8.4/en/innodb-checkpoints.html
- **O2** — Oracle Database Concepts 19c, *Oracle Database Instance*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/oracle-database-instance.html
- **K2** — RocksDB wiki, *Write Ahead Log (WAL)*: https://github.com/facebook/rocksdb/wiki/Write-Ahead-Log-(WAL)
- **W1** — Wikipedia, *Algorithms for Recovery and Isolation Exploiting Semantics*: https://en.wikipedia.org/wiki/Algorithms_for_Recovery_and_Isolation_Exploiting_Semantics
- **A1** — C. Mohan et al., *ARIES* (ACM TODS 1992), toàn văn, đã đọc một phần: https://cs.uwaterloo.ca/%7Edavid/cs448/aries-mohan.pdf
- **P9** — PostgreSQL docs source, `wal.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/wal.sgml
- Bài báo và sách (trích theo tên): C. Mohan et al., *ARIES: A Transaction Recovery Method Supporting Fine-Granularity Locking and Partial Rollbacks Using Write-Ahead Logging*, ACM TODS 1992; Gray & Reuter, *Transaction Processing: Concepts and Techniques* (1993); Haerder & Reuter, *Principles of Transaction-Oriented Database Recovery* (1983) cho phân loại steal/force.

> Lưu ý trung thực: (1) Ví dụ ARIES ở mục 3 do tôi tự dựng và tự lần theo quy tắc; nguồn [W1] không có ví dụ từng bước, và phát biểu của trang đó về phép so `pageLSN` khá rối nên tôi dùng quy tắc chuẩn (làm lại khi `pageLSN < LSN`). Đợt rà soát 2026-12-24 đã đối chiếu một phần toàn văn bài báo ARIES [A1]. (2) Lab chạy trên PostgreSQL 16.16 và đĩa ảo có `fsync` nhanh bất thường; số liệu group commit phản ánh môi trường đó. (3) "Crash" là dừng tiến trình tức thời, và torn page là do tôi ghi rác bằng `dd`; đây là giả lập, không phải mất điện thật. (4) Trang redo log của MySQL không nêu mặc định `innodb_redo_log_capacity`; trang doublewrite không nêu giá trị mặc định tường minh ngoài "bật trong đa số trường hợp"; bài không nêu các con số đó, và cũng không bàn `innodb_flush_log_at_trx_commit` vì chưa mở được trang tham số. (5) Bảng mục 7 ghi PostgreSQL mở kết nối "sau redo và checkpoint cuối phục hồi" dựa trên thứ tự dòng log quan sát ở Lab 2.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi|L1-01 Page, slotted page, buffer pool và đường đi của một lần đọc/ghi]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-07-Xu-Ly-Truy-Van-Va-Optimizer|L1-07 Xử lý truy vấn và optimizer]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
