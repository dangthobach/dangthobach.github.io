---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, postgresql, wal, checkpoint, full-page-write, wal-compression, performance, tuning, learning]
aliases: [WAL tuning, Checkpoint tuning, Full-page write storm, wal_compression, max_wal_size]
---

# REL-PG-35 — WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O

> **Bài này dành cho ai?** Bạn đã biết write-ahead rule, redo và torn page (phần nền nằm ở bài L1-03), và giờ phải trả lời câu hỏi vận hành: từng byte WAL đến từ đâu, vì sao cứ sau checkpoint là WAL và p99 nhô lên, và chỉnh núm nào thì đổi được cái gì.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một WAL record gồm những phần nào, và vì sao 71 byte lại đủ mô tả một UPDATE?
> 2. Cái gì quyết định một page có bị chép nguyên vào WAL hay không?
> 3. Vì sao một câu `SELECT` có thể sinh hàng chục MB WAL?
> 4. `max_wal_size = 256MB` thì checkpoint được kích sau bao nhiêu WAL, và vì sao không phải 256 MB?
> 5. `wal_compression` nên chọn thuật toán nào, và khi nào gần như vô ích?
> 6. Vì sao khoá UUID v4 làm WAL lớn gấp nhiều lần khoá tăng dần?

> [!summary] TL;DR
> - Một record = header 24 byte, tham chiếu block, dữ liệu block, dữ liệu chung. Bản ghi delta chỉ vài chục byte; ảnh page nặng vài KB.
> - Page được chép nguyên khi LSN của nó không mới hơn redo pointer hiện hành. Lần sửa đầu sau checkpoint trả giá đó.
> - Trong lab tải cố định, ảnh page chiếm khoảng 92–94% byte WAL. Muốn giảm WAL, hãy giảm **số page bị chạm** và **số lần chạm đầu**, rồi mới tới nén.
> - Ngưỡng kích checkpoint theo dung lượng xấp xỉ `max_wal_size / (1 + checkpoint_completion_target)`.
> - `lz4` rẻ CPU, `zstd` nén mạnh hơn, `pglz` tốn CPU nhất trong lab.
> - Checkpoint tốt là checkpoint **theo thời gian**, đủ thưa, có đủ dư địa WAL.

---

## 0. Ẩn dụ: biên bản sửa đổi và bản photo nguyên trang

Thủ thư sửa sổ thì ghi biên bản ngắn: "trang 12, dòng 3, đổi 100 thành 90". Nhưng nếu trang sổ có thể bị rách giữa lúc đang viết, biên bản ngắn vô dụng. Vì vậy, lần đầu sửa một trang sau mỗi đợt "chốt sổ", thủ thư kẹp thêm **bản photo cả trang**. Chốt sổ càng dày, photo càng nhiều. Sửa rải rác khắp nghìn trang thì photo nhiều hơn hẳn so với sửa dồn vào vài trang cuối.

| Trong ẩn dụ | Trong PostgreSQL |
|---|---|
| Biên bản ngắn | WAL record dạng delta |
| Bản photo cả trang | Full-page image (FPI) |
| Đợt chốt sổ | Checkpoint |
| Mốc "từ đây phải photo lại" | Redo pointer (`RedoRecPtr`) |

---

## 1. Giải phẫu một WAL record

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> **Server và gói của lab.** PostgreSQL **16.16**, gói `16.16-0ubuntu0.24.04.1` từ kho Ubuntu 24.04 (noble-updates/security), máy ảo 2 vCPU, chạy lại ngày 2026-12-24. Kho PGDG `apt.postgresql.org` bị chính sách mạng của môi trường lab từ chối (HTTP 403), nên **không có lab nào chạy trên PostgreSQL 19**; hành vi chỉ có ở 19 được ghi rõ "chưa chạy" và dẫn tài liệu chính thức.
>
> **Quy ước nguồn.** `[MÃ]` trỏ tới danh mục nguồn cuối bài (URL đã mở khi soạn lại); `[LAB]` là số đo, plan, log của lab trong bài; đoạn **Hiện tượng** là kịch bản minh hoạ; ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn. Các phần tóm tắt, hỏi đáp và checklist nhắc lại nội dung đã dẫn nguồn ở thân bài.
> Cơ chế đối chiếu với tài liệu PostgreSQL 16 và mã nguồn nhánh `REL_16_STABLE`. `jit` được tắt.
> Khác biệt theo phiên bản: ở 16, `wal_compression = on` là cách viết cũ của `pglz` [P2]; tài liệu 19 nói `on` chọn thuật toán đầu tiên có sẵn theo thứ tự `zstd`, `lz4`, `pglz` [P2N] (chưa chạy). PostgreSQL 18 bật data checksum mặc định khi `initdb`, và chuyển các cột ghi/đồng bộ WAL từ `pg_stat_wal` sang `pg_stat_io` [P4].

Bố cục một record theo `xlogrecord.h` [S1]:

1. `XLogRecord` cố định 24 byte: tổng độ dài, xid, LSN của record trước, cờ, resource manager (rmgr), CRC.
2. Một header cho **mỗi block** bị đụng (tối đa 33 block id), kèm header ảnh page nếu có, định danh relation và số block.
3. Header của phần dữ liệu chung.
4. Dữ liệu theo block, gồm ảnh page nếu có.
5. Dữ liệu chung (main data) của rmgr.

**Rmgr** là "trình phiên dịch" của từng loại record: `Heap`, `Btree`, `Transaction`, `XLOG`… Lúc redo, rmgr tương ứng biết cách áp phần dữ liệu riêng của nó (`rm_redo`) [S6].

![[Database-Mastery/assets/dbm-rel-pg-35-giai-phau-wal-record.svg]]

Đo thật bằng `pg_walinspect` trên 16.16 (Lab 1), một HOT update đổi một cột `int` [LAB]:

| Record | Tổng | main data | block data | Ảnh page |
|---|---|---|---|---|
| `HOT_UPDATE` | 71 B | 14 B | 11 B | 0 |
| `PRUNE` | 59 B | 9 B | 4 B | 0 |
| `COMMIT` | 34 B | 8 B | — | 0 |
| `FPI_FOR_HINT` | 6617 B | 0 | 0 | 6568 B |

Cộng lại khớp từng byte: 71 = 24 + 4 + 16 + 2 + 11 + 14. [S1][LAB]

Ba chi tiết đáng chú ý:

- **Hole bị cắt.** Page chuẩn có khoảng trống toàn số 0 giữa mảng line pointer và vùng tuple. Ảnh trong WAL bỏ khoảng đó [S1]. Ở trên, 8192 − 1624 = 6568.
- **Ảnh có thể thay cả delta.** Với record thường, khi đã kèm ảnh page thì dữ liệu block tương ứng được coi là không cần (`needs_data = !needs_backup`, trừ khi rmgr yêu cầu giữ) [S2].
- **Cùng relation thì không lặp định danh.** Cờ `BKPBLOCK_SAME_REL` bỏ 12 byte định danh ở block reference kế tiếp [S1].

### 1.1 Đường đi của một record

Backend dựng record trong bộ nhớ riêng, sau đó **giành chỗ** trong luồng WAL rồi chép vào WAL buffer. Việc chép được bảo vệ bởi 8 *WAL insertion lock* (`NUM_XLOGINSERT_LOCKS`), nên nhiều backend chép song song [S3]. Ai cần bản ghi bền (commit, hoặc ghi một page bẩn) thì gọi flush tới LSN đó.

Có một chi tiết hay: quyết định "page này cần ảnh không" được tính **trước** khi giành lock. Nếu giữa chừng checkpointer dời redo pointer, `XLogInsertRecord` phát hiện, trả về rỗng và record được **dựng lại từ đầu** [S3]. Một điểm nữa trong cùng đoạn mã: ảnh page vẫn được ghi khi đang có base backup chạy, kể cả khi `full_page_writes = off` (`fullPageWrites || runningBackups > 0`) [S3].

---

## 2. Full-page write: luật quyết định và cái giá

Luật trong `XLogRecordAssemble` chỉ có một dòng [S2]:

```
needs_backup = (page_lsn <= RedoRecPtr)
```

`page_lsn` không mới hơn redo pointer nghĩa là page chưa được sửa kể từ khi checkpoint hiện hành bắt đầu. Hệ quả:

- Mỗi page trả **một** ảnh cho mỗi chu kỳ checkpoint, dù sau đó bị sửa một triệu lần.
- Mốc tính là lúc checkpoint **bắt đầu** (redo pointer), không phải lúc nó kết thúc. FPI dồn lên ngay khi checkpoint còn đang ghi đĩa.
- Chi phí tỷ lệ với số **page khác nhau** bị chạm trong một chu kỳ, không tỷ lệ với số hàng. [S2]

Lab 5 cho thấy hình dạng đó ở tải cố định 600 TPS (pgbench TPC-B, scale 30, 16.16), lấy mẫu vị trí WAL mỗi 3 giây rồi phân tích từng đoạn bằng `pg_get_wal_stats` [LAB]:

![[Database-Mastery/assets/dbm-rel-pg-35-rang-cua-full-page-write.svg]]

| `checkpoint_timeout` | WAL trong ~91 giây | trong đó FPI | TPS |
|---|---|---|---|
| 30s | 537 MB | 507 MB (94%) | 598 |
| 15min | 344 MB | 317 MB (92%) | 602 |

(MB ở đây là 10⁶ byte.) Đỉnh xuất hiện ngay sau mỗi checkpoint rồi tắt dần khi các page "nóng" đã trả xong ảnh. Cấu hình 30 giây sinh WAL gấp 1,56 lần cho cùng khối lượng việc. Độ trễ trung bình của hai lần chạy là 3,7 và 2,0 ms; mỗi cấu hình chỉ chạy một lần trên máy 2 vCPU dùng chung, nên bài **không** kết luận gì về latency từ phép đo này. [LAB]

---

## 3. Checkpoint: ai kích, ghi ra sao

### 3.1 Hai cò súng

Checkpoint khởi động khi hết `checkpoint_timeout` (mặc định 5 phút) hoặc khi WAL sắp vượt `max_wal_size` (mặc định 1 GB), cái nào đến trước [P1]. `max_wal_size` là giới hạn **mềm**: tải nặng, archive lỗi hay `wal_keep_size` lớn có thể làm `pg_wal` vượt qua [P2].

Ngưỡng theo dung lượng được tính trong `CalculateCheckpointSegments` [S3]:

```
CheckPointSegments = int( max_wal_size tính theo segment / (1 + checkpoint_completion_target) )
yêu cầu checkpoint khi: segment vừa ghi đầy >= segment chứa redo pointer + CheckPointSegments - 1
```

Lý do chia cho 1.9: WAL từ redo pointer cũ phải giữ tới khi checkpoint **mới hoàn tất**, mà trong lúc nó chạy WAL vẫn tiếp tục sinh. Với 256 MB và segment 16 MB: int(16 / 1.9) = 8 segment, checkpoint được yêu cầu khi segment thứ 7 sau segment chứa redo được ghi đầy, tức sau khoảng 112 đến 128 MB WAL tuỳ vị trí của redo trong segment đầu. [S3]

![[Database-Mastery/assets/dbm-rel-pg-35-nguong-checkpoint-theo-wal.svg]]

### 3.2 Pha ghi và pha fsync

`BufferSync` làm ba việc đáng biết [S5]:

1. Đánh dấu `BM_CHECKPOINT_NEEDED` cho các buffer bẩn **tại thời điểm bắt đầu**. Page bị làm bẩn sau đó thuộc về checkpoint sau.
2. **Sắp xếp** danh sách theo tablespace, file, block để ghi gần tuần tự.
3. **Trộn** việc ghi giữa các tablespace theo tỷ lệ, để không dồn hết vào một thiết bị.

Giữa các lần ghi, checkpointer gọi `CheckpointWriteDelay`: nếu đang **kịp tiến độ** thì ngủ 100 ms, nếu chậm thì ghi liên tục [S4]. "Kịp tiến độ" được xét theo **cả hai** đồng hồ [S4]:

- tỷ lệ thời gian đã trôi so với `checkpoint_timeout`;
- tỷ lệ WAL đã sinh so với `CheckPointSegments`.

Tiến độ được nhân với `checkpoint_completion_target` rồi phải vượt cả hai. Mặc định 0.9 rải việc ghi gần hết chu kỳ; đặt 1.0 thì dễ không xong đúng hạn [P1].

Hệ quả suy ra từ mã (◇): vì FPI làm WAL tăng vọt **đầu chu kỳ**, đồng hồ WAL chạy nhanh hơn đồng hồ thời gian, và checkpointer ghi dồn về phía đầu. Lab 6 (16.16) **không** quan sát được khác biệt đó: với `checkpoint_timeout = 30s`, 9 giây đầu của mỗi checkpoint ghi 53–56% số buffer khi `max_wal_size = 352MB` và 58% khi `max_wal_size = 4GB`; `write=` đều khoảng 26–27 giây, checkpoint đều do thời gian kích (mỗi cấu hình đo 2 checkpoint) [LAB]. Phần đầu ghi nhiều hơn ở **cả hai** cấu hình, nên không thể quy cho đồng hồ WAL. ◇ Một lời giải thích có thể: tiến độ tính theo buffer đã duyệt, còn bộ đếm chỉ tăng khi checkpointer thật sự phải ghi [S5], và càng về sau càng nhiều page đã được backend hay bgwriter ghi trước.

`checkpoint_flush_after` (256 kB trên Linux [CFG]) ép kernel đẩy sớm các page đã ghi, để pha `fsync` cuối không phải nuốt một cục lớn; nó có thể gây hại khi working set lớn hơn `shared_buffers` nhưng nhỏ hơn page cache [P1][P2].

---

## 4. Nén WAL: nén cái gì, được bao nhiêu

`wal_compression` chỉ nén **ảnh page**, sau khi đã cắt hole; delta record không được nén [P2][S1]. Nếu nén không lợi thì ảnh gốc được giữ [S1].

Lab 2 (16.16, data checksum bật): bảng 200 000 hàng (3449 page), UPDATE 5000 hàng rải đều ngay sau `CHECKPOINT` nên gần như mọi page trả một ảnh. Ba lần chạy: [LAB]

| Dữ liệu | Thuật toán | WAL | Thời gian UPDATE |
|---|---|---|---|
| Lặp (`abcdefgh` × 12) | off | 33,7–33,8 MB | 55–63 ms |
| | pglz | 5,9 MB | 217–228 ms |
| | lz4 | 6,7–6,8 MB | 38–40 ms |
| | zstd | 4,1 MB | 148–166 ms |
| Chuỗi hex từ `md5` | off | 33,7–33,8 MB | 56–58 ms |
| | pglz | 31,7–31,9 MB | 565–685 ms |
| | lz4 | 26,4 MB | 89–120 ms |
| | zstd | 15,7–15,8 MB | 301–362 ms |

(MB ở đây là 10⁶ byte.) Đọc bảng này cho đúng:

- `pglz` là lựa chọn kém nhất trong lab: chậm nhất, và gần như không giảm gì với dữ liệu hex.
- `lz4` giảm 5 lần trên dữ liệu lặp mà không làm câu lệnh chậm hơn mức nhiễu.
- `zstd` giảm mạnh nhất, đổi bằng CPU. [LAB]
- Dữ liệu đã nén hoặc mã hoá ở tầng ứng dụng còn kém nén hơn hex. Lab bổ sung với 96 byte ngẫu nhiên mỗi hàng (`gen_random_bytes`, giả lập bản mã): `off` 29,4 MB, `pglz` 29,3 MB, `lz4` 24,5 MB, `zstd` 22,3 MB. [LAB]

`lz4` và `zstd` chỉ dùng được nếu server được biên dịch kèm [P2]; kiểm `pg_settings.enumvals` trước khi đưa vào cấu hình (gói Ubuntu 16.16 có cả ba [LAB]).

---

## 5. Những vấn đề hóc búa

### 5.1 `SELECT` sinh 28 MB WAL

**Hiện tượng (Lab 1b).** Nạp 200 000 hàng, `CHECKPOINT`, rồi chạy `count(*)`: [LAB]

| Lần | WAL | Thời gian |
|---|---|---|
| 1 | 3449 record, 3449 FPI, 28,3 MB, `wal_buffers_full` tăng 2951 | 34,6 ms |
| 2 | 0 | 16,5 ms |

**Nguyên nhân.** Người đọc đầu tiên sau khi transaction nạp đã commit đặt **hint bit** lên tuple. Với data checksum, thay đổi hint bit luôn phải được WAL-log (`wal_log_hints` bị bỏ qua) [P2], và nếu page chưa được sửa sau checkpoint thì record là nguyên ảnh page (`FPI_FOR_HINT`). Trong lab 16.16, `pg_get_wal_stats` trên câu đọc chỉ thấy `XLOG/FPI_FOR_HINT` [LAB] (bảng mới nạp nên không có tuple chết để dọn).

**Cách phát hiện.** `EXPLAIN (ANALYZE, WAL, BUFFERS)` trên chính câu đọc; `pg_get_wal_stats` thấy `XLOG/FPI_FOR_HINT` chiếm đa số.

**Xử lý và giới hạn** (◇ khuyến nghị). Sau bulk load, chạy `VACUUM (FREEZE, ANALYZE)` trong cửa sổ bảo trì để trả giá một lần, có kiểm soát, thay vì để traffic đọc đầu tiên gánh. WAL không biến mất, chỉ dời thời điểm. Không tắt checksum để né chuyện này.

### 5.2 `max_wal_size` nhỏ: checkpoint nối đuôi nhau

**Hiện tượng (Lab 4).** `max_wal_size = 256MB`, `checkpoint_timeout = 15min`, nạp liên tục. Log: [LAB]

```
LOG:  checkpoints are occurring too frequently (1 second apart)
LOG:  checkpoint starting: wal
LOG:  checkpoint complete: wrote 8567 buffers (52.3%); ... write=0.421 s, sync=0.106 s, total=0.568 s; ... distance=158087 kB
```

Các `distance` đo được (16.16): 129, 154, 150, 136 MB, quanh mức 256 / 1.9 ≈ 135 MB chứ không phải 256 MB. Chúng lớn hơn 7 segment (112 MB) vì yêu cầu chỉ phát khi segment thứ 7 sau segment chứa redo đã đầy (112 đến 128 MB), và WAL vẫn chảy từ lúc đó tới khi redo pointer mới được đặt [S3].

**Nguyên nhân.** Ngưỡng theo mục 3.1. Checkpoint do WAL kích không còn thời gian để rải: ghi trong khoảng nửa giây, rồi vòng mới bắt đầu và mọi page nóng lại trả FPI. Đây là vòng xoáy: nhiều checkpoint → nhiều FPI → nhiều WAL → nhiều checkpoint. [S3] Tài liệu cũng nói chu kỳ ngắn làm tăng lượng WAL, phần nào triệt tiêu chính mục đích rút ngắn chu kỳ [P1].

**Cách phát hiện.** `pg_stat_bgwriter` ở 16: `checkpoints_req` so với `checkpoints_timed` [LAB] (từ 17 là `pg_stat_checkpointer` [REL17]); dòng `checkpoint starting: wal`; `checkpoint_warning`.

**Xử lý.** Đo lượng WAL trong một khoảng `checkpoint_timeout` ở giờ cao điểm (hiệu hai `pg_current_wal_lsn()`), rồi đặt `max_wal_size` ≥ khoảng 1,9 lần con số đó, cộng dư cho đỉnh. Bài của Percona cũng khuyên đặt đủ lớn để giữ được WAL giữa hai checkpoint theo lịch, và minh hoạ bằng `distance`/`estimate` trong log [B1]. Cái giá: `pg_wal` lớn hơn và đoạn redo sau crash dài hơn.

### 5.3 Khoá ngẫu nhiên: cùng 20 000 hàng, WAL gấp 11 lần

**Hiện tượng (Lab 3).** Ba bảng 1 triệu hàng đã vacuum, mỗi bảng chèn thêm 20 000 hàng ngay sau `CHECKPOINT` (16.16; `uuidv7()` chỉ có từ 18 [REL18] nên lab dùng hàm SQL `v7()` tự viết, xem Lab 3):

| Khoá chính | Index trước khi chèn | FPI | WAL |
|---|---|---|---|
| `bigint` tăng dần | 21 MB | 6 | 2,7 MB |
| UUID v7 (`v7()` tự viết) | 30 MB | 6 | 3,0 MB |
| UUID v4 (`gen_random_uuid()`) | 37 MB | 4733 | 31,1 MB |
| UUID v4, chèn tiếp, không checkpoint | — | 119 | 3,9 MB |

**Nguyên nhân.** Khoá tăng dần chỉ chạm mép phải của B-tree. UUID v4 rơi vào khắp các leaf page; mỗi leaf bị chạm lần đầu trả một ảnh. Dòng cuối chứng minh: cùng kiểu khoá, khi các page đã trả ảnh, WAL tụt gần về mức tuần tự. [LAB] Lab kiểm tra cơ chế bằng `pg_get_wal_block_info` (bảng 200 000 khoá v4, chèn thêm 5 000 sau `CHECKPOINT`): index khoá chính có 1000 ảnh trên đúng 1000 block khác nhau, còn bảng chỉ có 4. [LAB]

**Xử lý và giới hạn** (◇ khuyến nghị). Dùng khoá có tính thời gian (`uuidv7()` từ 18, sequence). Không đổi được khoá thì kéo dài chu kỳ checkpoint và bật nén. Index ngẫu nhiên khác (hash của email, mã ngoài) gây đúng hiệu ứng này dù khoá chính đã tuần tự.

### 5.4 Index thừa làm mất HOT và nhân WAL lên

**Hiện tượng (Lab 7).** Bảng `fillfactor = 50` có ba index phụ; page đã trả FPI trước khi đo:

| UPDATE 10 000 hàng | Record | WAL | Byte/hàng |
|---|---|---|---|
| Cột không có index (HOT) | 10 000 | 0,71 MB | ~71 |
| Cột có index | 50 552 | 3,79 MB | ~379 |

**Nguyên nhân.** Không HOT thì mỗi hàng cần thêm một record chèn vào **mỗi** index (4 index ở đây), mỗi index lại là một tập page có thể trả FPI sau checkpoint. HOT tránh được các entry mới đó [HOT].

**Xử lý** (◇ khuyến nghị). Xoá index không dùng; không đánh index cột cập nhật liên tục nếu không bắt buộc; chừa `fillfactor` cho bảng hay UPDATE [HOT]. Theo dõi `n_tup_hot_upd / n_tup_upd` trong `pg_stat_all_tables` [HOT].

### 5.5 Đỉnh I/O và p99 theo nhịp checkpoint

**Hiện tượng** (kịch bản). p99 nhô theo chu kỳ, trùng với checkpoint.

**Nguyên nhân có thể, theo thứ tự nên kiểm:** (◇)

| Dấu hiệu | Gợi ý nguyên nhân | Núm |
|---|---|---|
| Đỉnh ngay **sau** khi checkpoint bắt đầu, FPI trong WAL tăng | FPI làm đầy băng thông WAL, replication, archive | chu kỳ thưa hơn, nén, giảm page bị chạm |
| `sync=` hoặc `longest=` lớn trong log | Kernel dồn writeback vào `fsync` | `checkpoint_flush_after`, cấu hình dirty page của OS |
| `starting: wal` liên tiếp | Không kịp rải | `max_wal_size` |
| `wal_buffers_full` tăng | Backend phải tự ghi WAL để lấy chỗ | `wal_buffers` |

Pha ghi được điều tiết bằng `CheckpointWriteDelay`; pha `fsync` (`ProcessSyncRequests`) không có lời gọi ngủ điều tiết tương tự [S7], nên một `fsync` chậm vẫn là một cú nghẽn.

**Giới hạn.** Trên máy lab `fsync` rất rẻ (`sync=` khoảng 0,1 s trở xuống), nên tôi **không tái hiện được** đỉnh p99. Đừng lấy lab này làm bằng chứng rằng checkpoint vô hại trên đĩa của bạn.

### 5.6 `wal_buffers` đầy lúc bão FPI

**Hiện tượng** (kịch bản). Trên 16.16, Lab 1b làm `wal_buffers_full` tăng 2951 với một câu `SELECT`; Lab 3 tăng khoảng 3340–3390 cho đợt chèn UUID v4, còn `bigint` và v7 tăng 0 [LAB].

**Nguyên nhân.** `wal_buffers` mặc định `-1` là 1/32 `shared_buffers`, tối đa một segment [P2]; ở lab là 4 MB. FPI làm đầy vòng đệm nhanh, backend đang chèn record phải ghi phần cũ xuống trước. Tài liệu khuyên tăng `wal_buffers` khi lượng WAL lớn, đặc biệt để làm mượt độ trễ ngay sau checkpoint [P1].

**Cách phát hiện.** `pg_stat_wal.wal_buffers_full` [LAB]; từ 18, thống kê I/O của WAL (backend hay walwriter ghi) nằm trong `pg_stat_io`, bật `track_wal_io_timing` nếu cần thời gian [P4] (chưa chạy).

**Xử lý** (◇ khuyến nghị). Thử 16–64 MB; chi phí là bộ nhớ và một lần restart. Giới hạn: nó chỉ hấp thụ đỉnh ngắn, không làm thiết bị WAL nhanh hơn.

---

## 6. Trình tự tuning đề xuất

Đây là đề xuất của tôi (◇), suy ra từ cơ chế và lab ở trên; hãy đo lại trên workload thật.

1. **Đo trước:** WAL mỗi giờ cao điểm, tỷ lệ FPI (19 có cột thống kê [PG19]; ở 16 dùng `pg_get_wal_stats`), tỷ lệ `checkpoints_req`, `distance` trong log.
2. **Hết checkpoint do WAL:** tăng `max_wal_size`.
3. **Giãn chu kỳ:** tăng `checkpoint_timeout` (ví dụ 15 phút) tới mức mà thời gian phục hồi còn chấp nhận được. Percona thích từ 30 phút cho hệ có standby vật lý [B1]; đó là ý kiến vận hành, không phải luật.
4. **Bật nén:** bắt đầu với `lz4`, so `zstd` nếu băng thông replica hay archive là nút thắt.
5. **Giảm page bị chạm:** khoá có tính thời gian, bỏ index thừa, giữ HOT.
6. **Chỉ sau đó** mới đụng `wal_buffers`, `checkpoint_flush_after`, thiết bị riêng cho WAL.

Những thứ **không** phải tuning: `full_page_writes = off` và `fsync = off` là đổi tính đúng lấy tốc độ; tài liệu cảnh báo tắt `full_page_writes` có thể dẫn tới hỏng dữ liệu, kể cả hỏng im lặng [P2]. `synchronous_commit = off` giảm độ trễ commit nhưng **không** giảm byte WAL nào.

---

## 7. Phòng thí nghiệm

> [!info] Kết quả đã chạy thật
> Ngày 2026-12-24, máy ảo 2 vCPU, đĩa ảo. PostgreSQL 16.16 gói Ubuntu (`shared_buffers` 128 MB, data checksum bật, `fsync` bật, `jit` tắt) cho mọi lab. Lab 4 nạp liên tục bằng 8 lần `INSERT` 400 000 hàng.

### Lab 1 — Xem từng record

```sql
CREATE EXTENSION pg_walinspect;
CREATE TABLE acct(id int PRIMARY KEY, bal int, pad text) WITH (fillfactor = 80);
INSERT INTO acct SELECT g, 100, repeat('x',50) FROM generate_series(1,100000) g;
VACUUM (ANALYZE, FREEZE) acct;
UPDATE acct SET bal = bal + 1 WHERE id = 20;   -- làm nóng page
CHECKPOINT;
SELECT pg_current_wal_insert_lsn() AS l0 \gset
UPDATE acct SET bal = bal + 1 WHERE id = 21;
UPDATE acct SET bal = bal + 1 WHERE id = 22;   -- cùng page
SELECT pg_current_wal_insert_lsn() AS l1 \gset
SELECT record_type, record_length, main_data_length, fpi_length
  FROM pg_get_wal_records_info(:'l0', :'l1');
SELECT block_id, record_type, block_data_length, block_fpi_length, block_fpi_info
  FROM pg_get_wal_block_info(:'l0', :'l1');
SELECT * FROM pg_get_wal_stats(:'l0', :'l1', true) WHERE count > 0;
```

Lần UPDATE đầu có thêm `FPI_FOR_HINT` 6,6 KB với cờ `{HAS_HOLE,APPLY}`; lần thứ hai chỉ còn 59 + 71 + 34 byte. [LAB]

### Lab 2 — Nén

```sql
SET wal_compression = lz4;          -- off | pglz | lz4 | zstd
CHECKPOINT;
SELECT pg_current_wal_insert_lsn() AS l0 \gset
UPDATE t SET v = v + 1 WHERE id % 40 = 0;
SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), :'l0');
VACUUM t;
```

### Lab 3 và 7 — Đo WAL ngay trong EXPLAIN

```sql
-- thay cho uuidv7() (chỉ có từ 18): 48 bit mili-giây, 12 bit phần lẻ, phần còn lại ngẫu nhiên
CREATE FUNCTION v7() RETURNS uuid LANGUAGE sql VOLATILE AS $f$
  SELECT (lpad(to_hex(us/1000),12,'0') || '7' || lpad(to_hex((us%1000)*4096/1000),3,'0')
          || substr(replace(gen_random_uuid()::text,'-',''),17))::uuid
  FROM (SELECT (extract(epoch FROM clock_timestamp())*1000000)::bigint AS us) t $f$;
CHECKPOINT;
EXPLAIN (ANALYZE, WAL, COSTS OFF, TIMING OFF)
INSERT INTO k_v4 SELECT gen_random_uuid(), 0 FROM generate_series(1,20000);
```

Trên 16.16 dòng `WAL:` in `records`, `fpi`, `bytes` [LAB]; 19 thêm số byte của full-page image [PG19] (chưa chạy).

### Lab 4–6 — Nhịp checkpoint

```bash
pgbench -i -s 30 bench
psql -c "ALTER SYSTEM SET checkpoint_timeout='30s'" -c "SELECT pg_reload_conf()"
pgbench -n -c 4 -j 2 -R 600 -T 90 -P 3 bench &
# mỗi 3 giây:
psql -Atc "SELECT pg_current_wal_insert_lsn(), buffers_checkpoint,
  checkpoints_timed, checkpoints_req FROM pg_stat_bgwriter"
# sau khi chạy, phân tích từng đoạn (cần wal_keep_size đủ lớn và extension pg_walinspect):
# SELECT sum(fpi_size), sum(combined_size) FROM pg_get_wal_stats(lsn_truoc, lsn_sau);
```

`-R` giữ tải cố định để so WAL giữa hai cấu hình. Trước khi đo, xoá bảng nạp của lab trước và (◇) kiểm `pg_stat_progress_vacuum` để autovacuum không làm nhiễu số WAL.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Đặt `max_wal_size = 10GB` thì 10 GB WAL mới checkpoint một lần?"
> Khoảng 10 / 1.9 ≈ 5,3 GB [S3], và thường `checkpoint_timeout` đã kích trước.

> [!question]- "`SELECT` thì không sinh WAL?"
> Có thể sinh rất nhiều: hint bit dưới data checksum, dọn page khi đọc.

> [!question]- "`wal_compression` nén toàn bộ WAL?"
> Chỉ ảnh page. Tải mà FPI ít (chu kỳ dài, ghi dồn chỗ) được lợi rất ít.

> [!question]- "Giảm `checkpoint_timeout` chỉ tốn thêm I/O ghi page?"
> Phần đắt thường là WAL: mỗi chu kỳ mới bắt mọi page nóng trả ảnh lại. WAL đó còn đi qua replica, archive và backup.

> [!question]- "`synchronous_commit = off` làm giảm WAL?"
> Không. Cùng số byte, chỉ khác lúc flush.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Một workload UPDATE 1 triệu lần vào đúng 100 page trong một chu kỳ checkpoint. Tối đa bao nhiêu FPI heap (bỏ qua hint bit)?
> 100, mỗi page một ảnh. Phần còn lại là delta.

> [!question]- Câu 2. Checkpoint đang chạy được một nửa, một page đã được checkpointer ghi ra đĩa lại bị sửa. Có FPI không?
> Tuỳ page LSN so với redo pointer của checkpoint **đang chạy**. Nếu page chưa được sửa kể từ redo pointer đó thì có; nếu đã sửa (đã trả ảnh) thì không.

> [!question]- Câu 3. `max_wal_size = 4GB`, target 0.9, WAL 20 MB/s, timeout 15 phút. Cái gì kích checkpoint?
> Ngưỡng WAL ≈ 4096 / 1.9 ≈ 2,1 GB, đạt sau khoảng 108 giây, ít hơn nhiều 900 giây. WAL kích. Muốn theo thời gian cần `max_wal_size` cỡ 20 × 900 × 1.9 ≈ 34 GB, hoặc giảm lượng WAL trước.

> [!question]- Câu 4. Bật `zstd` mà WAL chỉ giảm 3%. Giải thích có thể?
> FPI chiếm ít trong tổng WAL, hoặc dữ liệu đã nén/mã hoá [LAB]. Xem tỷ lệ FPI bằng `pg_get_wal_stats`.

> [!question]- Câu 5. Vì sao mốc FPI là redo pointer chứ không phải lúc checkpoint kết thúc?
> Recovery bắt đầu từ redo pointer. Mọi page được sửa sau mốc đó phải có ảnh trong đoạn WAL sẽ được đọc lại, nếu không torn page không sửa được.

> [!question]- Câu 6. Server đặt `full_page_writes = off` và đang có `pg_basebackup` chạy. WAL có FPI không?
> Có. `doPageWrites` đúng khi có base backup đang chạy [S3].

---

## 10. Checklist

- [ ] `log_checkpoints` bật; biết tỷ lệ checkpoint `wal` so với `time`.
- [ ] `max_wal_size` ≥ ~1,9 × WAL của một chu kỳ cao điểm; đĩa `pg_wal` còn dư.
- [ ] Biết tỷ lệ FPI trong WAL: `pg_get_wal_stats` (16) hoặc thống kê của 19.
- [ ] Đã thử `lz4`/`zstd` và kiểm CPU.
- [ ] Sau bulk load có `VACUUM (FREEZE, ANALYZE)`.
- [ ] Rà index thừa và tỷ lệ HOT.
- [ ] Theo dõi `wal_buffers_full`.
- [ ] Đã diễn tập thời gian crash recovery với chu kỳ đã chọn.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound]]: freeze và vacuum cũng là nguồn WAL và FPI.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Hai cò checkpoint, `completion_target`, `wal_buffers` làm mượt sau checkpoint, `checkpoint_flush_after`, thống kê trong `pg_stat_io` | P1 |
| Mặc định `wal_buffers`, `max_wal_size` mềm, `wal_compression` ở 16, `wal_log_hints` bị bỏ qua khi có checksum, cảnh báo tắt `full_page_writes` | P2 |
| `wal_compression = on` ở 19 | P2N |
| Mặc định `checkpoint_flush_after` | CFG |
| Thống kê byte FPI ở 19 | PG19 |
| `uuidv7()` từ 18 | REL18 (trang release notes 18, cùng URL với P4) |
| Checksum mặc định và thay đổi `pg_stat_wal`/`pg_stat_io` ở bản 18 | P4 |
| Bố cục record, hole, nén ảnh, `SAME_REL` | S1 |
| Luật `page_lsn <= RedoRecPtr`, `needs_data` | S2 |
| 8 insertion lock, dựng lại record, base backup ép FPI, `CalculateCheckpointSegments`, `XLogCheckpointNeeded` | S3 |
| Hai đồng hồ tiến độ, ngủ 100 ms | S4 |
| Đánh dấu, sắp xếp, trộn tablespace | S5 |
| Lời khuyên cỡ `max_wal_size`; sở thích chu kỳ ≥ 30 phút | B1 |
| `rm_redo` | S6 |
| Pha fsync của checkpoint | S7 |
| Điều kiện và lợi ích của HOT, `fillfactor` | HOT |
| `pg_stat_checkpointer` từ 17 | REL17 |
| Mọi số đo ở mục 1–5 và 7 | LAB: lab của tôi, PostgreSQL 16.16 (gói Ubuntu), 2026-12-24, không có URL |

### Danh mục nguồn

- **P1** — PostgreSQL 16, *WAL Configuration*: https://www.postgresql.org/docs/16/wal-configuration.html
- **P2** — PostgreSQL 16, *Write Ahead Log* (tham số): https://www.postgresql.org/docs/16/runtime-config-wal.html
- **P2N** — PostgreSQL 19, cùng trang: https://www.postgresql.org/docs/19/runtime-config-wal.html
- **PG19** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/19/release-19.html
- **CFG** — mã nguồn tài liệu 16, `config.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/config.sgml
- **P4** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **S1** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/access/xlogrecord.h
- **S2** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/xloginsert.c
- **S3** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/access/transam/xlog.c
- **S4** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/postmaster/checkpointer.c
- **S5** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/buffer/bufmgr.c
- **S6** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/include/access/xlog_internal.h
- **S7** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/sync/sync.c
- **HOT** — https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/storage.sgml
- **REL17** — https://raw.githubusercontent.com/postgres/postgres/REL_17_STABLE/doc/src/sgml/release-17.sgml
- **REL18** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **B1** — Jobin Augustine (Percona), *Importance of Tuning Checkpoint in PostgreSQL*, 2026-02-02: https://www.percona.com/blog/importance-of-tuning-checkpoint-in-postgresql/

> Lưu ý trung thực: (1) Mọi điểm ◇ là kiến thức nền, suy luận hoặc khuyến nghị chưa có nguồn, gồm: giải thích vì sao Lab 6 không thấy checkpointer ghi dồn đầu chu kỳ, bảng dấu hiệu p99 ở 5.5 và các khuyến nghị. (2) Lab chạy trên máy 2 vCPU, `fsync` rất rẻ: số byte WAL đáng tin hơn số thời gian; đỉnh p99 do checkpoint không được tái hiện. (3) Không có lab nào chạy trên PostgreSQL 19. (4) `v7()` trong Lab 3 là hàm mô phỏng, không phải `uuidv7()` của 18. (5) Trình tự ở mục 6 là đề xuất của tôi.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-34-Autovacuum-Chuyen-Sau-Freeze-Wraparound|REL-PG-34 Autovacuum chuyên sâu: lập lịch, ngân sách I/O, freeze, XID và multixact wraparound]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN|REL-PG-36 Index nâng cao: GIN, GiST, SP-GiST, BRIN, partial, expression, covering]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery|L1-03 WAL, checkpoint và crash recovery]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23 PostgreSQL: backup và point-in-time recovery]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
