---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, backup, pitr, wal-archiving, pg-basebackup, pg-dump, incremental-backup, checksum, disaster-recovery, learning]
aliases: [PostgreSQL backup, PITR, point-in-time recovery, pg_basebackup, WAL archiving, restore_command, recovery target, pg_dump vs base backup, incremental backup PostgreSQL]
---

# REL-PG-23 — PostgreSQL: backup và point-in-time recovery

> **Bài này dành cho ai?** Hệ thống của bạn "có backup": một job chạy hằng đêm và báo xanh. Bạn muốn biết backup đó thật sự gồm những gì, khôi phục được tới thời điểm nào, và nó có thể hỏng theo những cách nào mà job vẫn xanh.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational, track PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]] (timeline, replication slot). Replica không thay thế backup: một `DELETE` nhầm được nhân bản trong vài mili-giây. Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `pg_dump` và base backup khác nhau ở tầng nào, và cái nào khôi phục được "tới 14:32 hôm qua"?
> 2. Base backup chép file trong lúc database đang ghi. Vì sao bản chép không nhất quán đó vẫn dùng được?
> 3. Điểm sớm nhất và muộn nhất có thể khôi phục tới là đâu?
> 4. `archive_command` trả mã 0 nghĩa là gì với PostgreSQL, và điều gì xảy ra khi nó nói dối?
> 5. Thiếu một WAL segment ở giữa kho lưu trữ: recovery báo lỗi hay "thành công"?
> 6. Data checksum phát hiện hỏng dữ liệu vào lúc nào?

> [!summary] TL;DR (8 dòng)
> 1. **`pg_dump`** là bản xuất *logic* của **một database** tại **một thời điểm**; không kèm role, không phát lại được WAL. [B6][B1]
> 2. **Base backup** là bản chép *vật lý* của **cả cluster**; cộng với WAL archive, nó khôi phục được tới bất kỳ thời điểm nào sau khi backup kết thúc. [B1][B3]
> 3. Bản chép file không cần nhất quán: mọi sai lệch được sửa bằng cách phát lại WAL từ điểm bắt đầu backup. [B1]
> 4. PITR cần **chuỗi WAL liên tục** từ lúc backup bắt đầu. Thiếu một segment là hết đường đi tiếp. [B1]
> 5. `archive_command` phải trả 0 **khi và chỉ khi** file đã nằm an toàn ở kho. PostgreSQL tin tuyệt đối vào mã trả về đó và xoá WAL gốc. [B1]
> 6. Recovery kết thúc sẽ mở **timeline mới**; mặc định `recovery_target_action = pause`. [B1][B2]
> 7. Từ bản 17 có **incremental backup** ở mức block (`pg_basebackup --incremental` + `pg_combinebackup`). [B3][B4]
> 8. Backup chưa từng được khôi phục thử là một giả thuyết. Công cụ kiểm tra của PostgreSQL tự nói rõ nó không thay được việc khôi phục thử. [B5]

---

## 0. Ẩn dụ: ảnh chụp sổ cái và cuộn băng ghi âm

Bạn muốn dựng lại sổ cái của một cửa hàng tại bất kỳ lúc nào trong quá khứ.

| Ở cửa hàng | Trong PostgreSQL |
|---|---|
| Chép tay lại nội dung sổ thành một bản kê sạch | `pg_dump` |
| Photo từng trang sổ trong lúc kế toán vẫn đang viết | Base backup |
| Cuộn băng ghi âm mọi bút toán, không ngắt quãng | WAL archive |
| "Bắt đầu nghe băng từ phút 127" ghi ở bìa tập photo | `backup_label` |
| Dựng lại: lấy tập photo, nghe băng từ phút 127, viết lại từng bút toán tới đúng 14:32 | Point-in-time recovery |
| Băng mất một đoạn: không dựng được gì sau đoạn đó | Thủng WAL |
| Dựng xong, mở **quyển băng mới** để khỏi ghi đè băng cũ | Timeline mới |

Tập photo một mình là vô dụng: trang 5 chụp lúc 10:00, trang 900 chụp lúc 10:20, giữa hai lúc đó có bút toán chuyển số từ trang này sang trang kia. Chỉ khi nghe lại băng từ 10:00 thì các trang mới khớp nhau.

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành: **PostgreSQL 19** (2026-11-19). [B10]
> - **17**: incremental backup (`pg_basebackup --incremental`, `pg_combinebackup`, process walsummarizer). [E1][B3]
> - **18**: `initdb` bật **data checksum theo mặc định** (tắt bằng `--no-data-checksums`); `pg_verifybackup` kiểm được backup định dạng tar; `pg_combinebackup --link`; `pg_dump` thêm `--statistics`, `--no-data`, `--no-schema`; `pg_upgrade` giữ thống kê của optimizer. [B8]
> - **19**: `pg_verifybackup` và `pg_waldump` đọc được WAL nằm trong file tar (`--wal-path`); `pg_stat_progress_basebackup` có cột `backup_type`; role `pg_read_all_data` đủ để chạy `pg_dump` cả large object. [B9]
> - Lab chạy trên 16.16, nên phần incremental backup **chưa được chạy**.

---

## 2. Hai tầng backup

| | `pg_dump` (logic) | Base backup + WAL (vật lý) |
|---|---|---|
| Đơn vị | Một database; role và tablespace phải lấy riêng bằng `pg_dumpall --globals-only` [B6] | Cả cluster, không chọn riêng database hay bảng [B3] |
| Nội dung | Lệnh SQL / archive dựng lại đối tượng và dữ liệu | Bản sao từng file dữ liệu, kể cả index và bloat |
| Thời điểm | Đúng một snapshot, lúc dump bắt đầu [B6] | Mọi thời điểm sau khi backup kết thúc, nếu có WAL [B1] |
| Khôi phục vào | Phiên bản chính mới hơn, kiến trúc khác đều được [B6] | Cùng phiên bản chính, cùng kiến trúc [E2] |
| Thời gian khôi phục | Nạp dữ liệu + **dựng lại mọi index** + `ANALYZE` | Chép file + phát lại WAL |
| Dùng để | Chuyển dữ liệu, nâng cấp, lấy lại một bảng, lưu trữ dài hạn | Disaster recovery, PITR, dựng standby |

`pg_dump` cho kết quả nhất quán ngay cả khi database đang được dùng, và không chặn người đọc hay người ghi. [B6] Nó lấy khoá `ACCESS SHARE` trên các bảng nó dump, nên xung đột với DDL cần `ACCESS EXCLUSIVE`. [B6] Tài liệu của chính `pg_dump` nói nó thường không phải lựa chọn đúng cho backup production định kỳ, trừ trường hợp đơn giản. [B6]

Hai thứ này không thay nhau. Dump không phát lại được WAL [B1]; base backup không khôi phục riêng được một bảng.

---

## 3. Cơ chế của base backup và PITR

![[Database-Mastery/assets/dbm-rel-pg-23-base-backup-wal-pitr.svg]]

### 3.1 Vì sao bản chép không nhất quán vẫn dùng được

`pg_basebackup` chép file qua giao thức replication trong lúc server vẫn phục vụ ghi. [B3] Bản chép chắc chắn không nhất quán: mỗi file được đọc ở một thời điểm khác, và một page 8 kB có thể bị đọc giữa lúc đang được ghi.

Tài liệu khẳng định điều đó không sao: không cần bản chép hệ thống file hoàn toàn nhất quán; mọi sai lệch nội bộ được sửa khi phát lại log. [B1] Ba cơ chế ghép lại để điều này đúng:

1. **Checkpoint mở đầu.** Backup bắt đầu bằng một checkpoint; vị trí của nó được ghi vào file `backup_label` (trong lab: `START WAL LOCATION: 0/C000028`, `CHECKPOINT LOCATION: 0/C000060`). Recovery sẽ bắt đầu phát lại **từ đây**, không phải từ checkpoint mới nhất ghi trong `pg_control` của bản chép.
2. **Full-page write.** Lần sửa đầu tiên của mỗi page sau một checkpoint ghi nguyên page vào WAL. [B2] Vì thế một page bị chép dở trong bản backup sẽ được **thay toàn bộ** bằng ảnh trong WAL khi phát lại, trước khi các thay đổi sau được áp lên. [B2] Trong lúc base backup đang chạy, server ghi full-page image kể cả khi `full_page_writes = off`. [E3]
3. **Điểm nhất quán.** Bản backup chỉ nhất quán sau khi đã phát lại hết WAL sinh ra **trong lúc backup**. Tài liệu: điểm dừng phải sau thời điểm kết thúc của base backup; không thể dùng một base backup để khôi phục về thời điểm nó còn đang chạy. [B1]

Đó là lý do chép thẳng data directory đang chạy bằng `cp` hay `rsync` không cho ra backup hợp lệ: tài liệu yêu cầu server phải tắt khi sao chép ở tầng file kiểu này [E2]. Không có `backup_label`, server lấy checkpoint ghi trong `pg_control` [E4], vốn có thể muộn hơn thời điểm nhiều file được chép.

`pg_basebackup -X stream` (mặc định) mở kết nối thứ hai để lấy luôn phần WAL sinh ra trong lúc backup, nên bản backup tự đủ để khởi động mà không cần kho archive. [B3] Với `-X none`, bạn phải có archive (lab 5).

### 3.2 WAL archiving

Ba tham số: `wal_level = replica` trở lên, `archive_mode = on`, và `archive_command` (hoặc `archive_library`). [B1]

Mỗi khi một WAL segment (16 MB) đầy, process archiver gọi lệnh với `%p` là đường dẫn file và `%f` là tên file. Hợp đồng [B1]:

- Trả **0 khi và chỉ khi** đã lưu thành công. Sau khi nhận 0, PostgreSQL coi segment đó là xong và có thể xoá hoặc tái sử dụng nó.
- Trả khác 0: PostgreSQL giữ file và thử lại định kỳ.
- **Không ghi đè** file đã có trong kho. Nếu file đã có và giống hệt thì trả 0; nếu khác thì trả lỗi.

Ví dụ trong tài liệu: `test ! -f /archive/%f && cp %p /archive/%f`. [B1]

Archive là **bất đồng bộ** và theo đơn vị segment: segment chưa đầy thì chưa được gửi. `archive_timeout` ép chuyển segment sau một khoảng thời gian nếu có hoạt động; tài liệu coi cỡ một phút là hợp lý, và nhắc rằng segment bị ép vẫn dài đủ 16 MB. [B1][B2] RPO của riêng archive do đó là "tới `archive_timeout`, cộng độ trễ của lệnh". Muốn nhỏ hơn thì stream WAL liên tục (`pg_receivewal` [E5] hoặc standby).

Nếu lệnh thất bại kéo dài, WAL dồn lại trong `pg_wal`; khi đầy đĩa PostgreSQL dừng kiểu PANIC, không mất transaction đã commit nhưng offline cho tới khi có chỗ. [B1]

### 3.3 Recovery

Quy trình [B1]:

1. Chép base backup vào một data directory rỗng (kể cả tablespace).
2. Xoá nội dung `pg_wal` của bản chép; nếu có WAL chưa kịp archive cứu được từ máy cũ thì chép vào đó.
3. Đặt `restore_command` (ngược với `archive_command`) và, nếu cần, một recovery target trong `postgresql.conf`.
4. Tạo file rỗng `recovery.signal`.
5. Khởi động. Server phát lại WAL; xong thì tự xoá `recovery.signal`.

`restore_command` phải trả **khác 0** khi file không có trong kho; đó là tình huống bình thường (server hỏi cả những file chưa tồn tại để biết đã hết WAL), không phải lỗi. [B1]

**Recovery target** — chỉ được đặt một trong năm [B2]:

| Tham số | Dừng ở |
|---|---|
| `recovery_target = 'immediate'` | Ngay khi đạt trạng thái nhất quán (cuối backup) |
| `recovery_target_name` | Một restore point tạo bằng `pg_create_restore_point()` |
| `recovery_target_time` | Một thời điểm |
| `recovery_target_xid` | Một transaction ID |
| `recovery_target_lsn` | Một vị trí WAL |

Không đặt gì thì phát lại **tới hết WAL có được**.

- `recovery_target_inclusive` (mặc định `on`): dừng ngay sau target hay ngay trước. [B2]
- `recovery_target_action` (mặc định **`pause`**): tới target, server dừng phát lại và cho đọc để bạn kiểm tra; `promote` thì mở ghi luôn; `shutdown` thì tắt. [B2] Nếu `hot_standby` tắt, `pause` hành xử như `shutdown`. [E6]

### 3.4 Timeline

Khi recovery kết thúc và server mở ghi, nó tạo một timeline mới và một file `.history` ghi điểm rẽ nhánh. [B1] Lý do: WAL mới sẽ có cùng dải LSN với đoạn WAL cũ nằm sau target; nếu dùng chung tên file, kho archive sẽ bị ghi đè và bạn mất khả năng thử lại với một target khác.

Mặc định, recovery đi theo timeline **mới nhất** tìm thấy trong kho (`recovery_target_timeline = latest`). [B1][B2] Hệ quả cần nhớ: nếu lần PITR đầu chọn sai target và server đã chạy, archive ra WAL của timeline 2, thì lần PITR thứ hai từ cùng base backup sẽ mặc định rẽ sang timeline 2. Muốn quay lại lịch sử gốc phải đặt `recovery_target_timeline = 'current'` hoặc ID cụ thể. Không khôi phục được vào timeline rẽ ra trước thời điểm base backup. [B1]

---

## 4. Incremental backup (17+)

Trước bản 17, "incremental" trong PostgreSQL thuần chỉ có nghĩa là WAL archive. Từ 17 có incremental ở mức block [B1][B3][B4]:

1. Bật `summarize_wal = on`. Process **walsummarizer** đọc WAL và ghi các file tóm tắt (block nào của relation nào đã đổi) vào `pg_wal/summaries`; chúng được giữ `wal_summary_keep_time` (10 ngày). [B2]
2. `pg_basebackup --incremental=<backup_manifest của bản trước>`: server dùng các bản tóm tắt phủ từ LSN bắt đầu của bản trước tới hiện tại để chỉ gửi block đã đổi. File không phải relation vẫn được chép nguyên.
3. Khôi phục: `pg_combinebackup full incr1 incr2 -o out` ghép chuỗi thành một bản full tổng hợp, rồi dùng như base backup thường.

Giới hạn tài liệu nêu:

- Phải giữ **mọi** bản trong chuỗi; PostgreSQL không theo dõi phụ thuộc giữa các bản. [B1][B4]
- `pg_combinebackup` kiểm tra các bản có tạo thành chuỗi hợp lệ, nhưng **không** kiểm từng bản còn nguyên vẹn; việc đó là của `pg_verifybackup`. [B4]
- Nó không tính lại checksum của page: nếu trạng thái checksum của cluster đổi giữa các bản trong chuỗi, kết quả có thể chứa page sai checksum. [B4]
- Trên standby, incremental có thể thất bại nếu từ bản trước chưa có restartpoint mới. [B1]
- Không đáng dùng cho database nhỏ hoặc database mà phần lớn dữ liệu bị sửa thường xuyên. [B1]

Incremental giảm dung lượng và thời gian **backup**, không giảm thời gian **khôi phục**: vẫn phải ghép chuỗi rồi phát lại WAL.

---

## 5. Checksum và kiểm tra backup

**Data checksum** bảo vệ page dữ liệu (không phủ cấu trúc nội bộ và file tạm), được kiểm mỗi lần page được đọc, bật ở cấp cả cluster. Bật hay tắt sau khi `initdb` phải làm offline bằng `pg_checksums`, trên mọi node của một cụm replication. [B7] Mặc định bật từ bản 18. [B8]

**Backup manifest**: `pg_basebackup` ghi file `backup_manifest` liệt kê từng file với kích thước và checksum (mặc định CRC32C; có lựa chọn SHA). [B3] Nếu server bật data checksum, `pg_basebackup` còn kiểm checksum của từng page trong lúc chép và trả mã khác 0 khi có lỗi. [B3]

**`pg_verifybackup`** làm bốn việc: đọc manifest; đối chiếu danh sách và kích thước file; tính lại checksum; chạy `pg_waldump` trên phần WAL cần cho recovery. [B5] Tài liệu của nó nói rõ công cụ không và không thể làm mọi kiểm tra mà một server đang chạy làm, và bạn vẫn nên khôi phục thử. [B5]

---

## 6. Những vấn đề hóc búa

![[Database-Mastery/assets/dbm-rel-pg-23-sau-mat-xich-khoi-phuc.svg]]

### Vấn đề 1 — "Chúng ta có `pg_dump` hằng đêm"

**Hiện tượng.** 14:35, ai đó chạy `DELETE` thiếu `WHERE`. Bản dump gần nhất lúc 02:00. Mười hai tiếng dữ liệu không có cách nào lấy lại.

**Nguyên nhân.** Dump là ảnh của một snapshot. Giữa hai lần dump không có gì. Và dump không phải điểm khởi đầu để phát lại WAL: tài liệu ghi rõ đầu ra của `pg_dump` không dùng được với WAL replay. [B1]

**Những thứ dump âm thầm thiếu.** Lab 6 khôi phục một dump định dạng custom vào cluster mới:

```
pg_restore: error: could not execute query: ERROR:  role "app_owner" does not exist
pg_restore: warning: errors ignored on restore: 2
```

Dữ liệu vào đủ, nhưng bảng thuộc về `postgres` thay vì `app_owner`; mọi `GRANT` tới role không tồn tại đều rơi. Mã thoát của `pg_restore` là 1, nhưng một script không kiểm mã thoát sẽ coi là xong. Sau khôi phục, `pg_stats` của bảng rỗng: planner chưa có thống kê cho tới khi `ANALYZE` (từ 18 có `--statistics`, và tài liệu vẫn khuyên chạy `ANALYZE` [B6]).

**Thời gian.** Khôi phục từ dump phải dựng lại mọi index và kiểm lại mọi constraint; với database lớn đó là hàng giờ tới hàng ngày, lâu hơn nhiều so với chép file.

**Cách xử lý.** Dùng dump cho đúng việc của nó (chuyển dữ liệu, lấy lại một bảng, lưu dài hạn độc lập phiên bản), luôn kèm `pg_dumpall --globals-only`, dùng `-Fd -j` để song song. Disaster recovery dựa trên base backup + WAL.

### Vấn đề 2 — `archive_command` nói dối

**Hiện tượng.** `pg_stat_archiver` báo `failed_count = 0`, `last_archived_wal` tăng đều. Đến ngày cần khôi phục, kho archive thiếu file.

**Nguyên nhân.** PostgreSQL không nhìn vào kho. Nó chỉ nhìn mã trả về. Lab 7 đặt `archive_command = 'exit 0'`: sau một đợt ghi, `pg_stat_archiver` báo `archived=29 failed=0 last=…1B`, và file `…1B` không tồn tại ở đâu cả. WAL gốc đã được phép tái sử dụng.

Các biến thể ngoài đời:

- Script kết thúc bằng một lệnh luôn thành công (`echo done`, dọn file tạm) che mã lỗi của lệnh chép.
- `cp` lên NFS/đĩa mạng trả về trước khi dữ liệu bền; máy đích sập thì file rỗng hoặc cụt.
- `scp`/`aws s3 cp` bị ngắt để lại file cụt, lần thử lại thấy "đã có" và bỏ qua.
- Hai cluster (ví dụ primary cũ và mới sau failover) cùng ghi một kho: cùng tên file, nội dung khác. Lệnh ghi đè thì phá lịch sử; đó là lý do có yêu cầu không ghi đè. [B1]

**Cách đo.** Đếm file trong kho so với dải WAL mong đợi; `pg_verifybackup` cho đoạn WAL của backup; quan trọng nhất là khôi phục thử.

**Cách xử lý.** Dùng công cụ backup chuyên dụng (pgBackRest, Barman, WAL-G) thay cho script tự viết. Ví dụ, pgBackRest tính checksum cho mọi file và kiểm lại khi restore hoặc verify, báo lỗi khi một segment cùng tên nhưng khác nội dung được đẩy lên, chờ đủ WAL cần cho backup vào tới kho, và `fsync` file lẫn thư mục [E7]. Đừng giả định công cụ nào cũng làm đủ các việc này; đọc tài liệu của đúng công cụ bạn dùng. Nếu tự viết: `set -e`, ghi ra tên tạm rồi `mv`, `fsync`, từ chối ghi đè.

### Vấn đề 3 — Thủng WAL: recovery "thành công" với dữ liệu cũ

**Hiện tượng.** Khôi phục chạy xong, server lên, ứng dụng kết nối được. Vài giờ sau mới có người nhận ra dữ liệu dừng ở ba ngày trước.

**Nguyên nhân.** Khi không đặt recovery target, hết WAL là điều kiện kết thúc **bình thường**. Server không thể phân biệt "kho hết WAL vì đây là segment cuối cùng" với "kho thiếu segment kế tiếp".

Lab 4 xoá segment `…0D` khỏi một bản sao của kho rồi khôi phục hai lần:

| | Có `recovery_target_name` | Không đặt target |
|---|---|---|
| Kết quả | `FATAL: recovery ended before configured recovery target was reached`; server không lên | `redo done at 0/C000100`, `selected new timeline ID: 2`, **server lên bình thường** |
| Dữ liệu | — | 200.000 hàng: đúng trạng thái lúc backup, thiếu mọi thứ sau đó |

**Cách xử lý.**
- Luôn khôi phục với một target tường minh (thời điểm, LSN hoặc restore point) kể cả khi muốn "mới nhất": lấy LSN cuối cùng mong đợi từ giám sát và đặt làm target.
- Sau khôi phục, kiểm một dấu mốc nghiệp vụ (bản ghi mới nhất, bảng heartbeat ghi mỗi phút).
- Giám sát tính liên tục của kho, không chỉ số file.

### Vấn đề 4 — Chọn target: thời gian không phải là thứ tự

**Hiện tượng.** Khôi phục tới "14:34:59", một giây trước `DELETE` nhầm lúc 14:35:00. Kết quả vẫn mất dữ liệu hợp lệ, hoặc vẫn chứa thao tác nhầm.

**Nguyên nhân.**
- Target theo thời gian so với **dấu thời gian trong bản ghi commit**. Một transaction dài bắt đầu 14:20 và commit 14:36 nằm **sau** target dù phần lớn việc của nó diễn ra trước. Lab 3: target theo thời gian cho log `recovery stopping before commit of transaction 735`, tức điểm dừng luôn là ranh giới một commit.
- Mọi thứ commit sau target đều mất, kể cả việc hợp lệ. Trong lab, hàng `written-after-the-mistake` (chèn sau `DELETE`) không còn sau PITR. PITR quay ngược **cả cluster**, không gỡ riêng một transaction.
- Target trước khi backup kết thúc là bất khả: `FATAL: requested recovery stop point is before consistent recovery point` (lab 3).

**Cách làm đúng.**
- Trước thao tác rủi ro (migration, xoá hàng loạt): `SELECT pg_create_restore_point('truoc_migration_x')`. Target theo tên không phụ thuộc đồng hồ.
- Để mặc định `recovery_target_action = pause`. Server dừng ở target và cho đọc: kiểm dữ liệu, nếu chưa đúng thì tắt, đổi target **muộn hơn** và khởi động lại để phát tiếp; nếu đã quá tay thì phải làm lại từ base backup. Lab 3 cho thấy trạng thái này: `in_recovery = t`, `pg_is_wal_replay_paused() = t`, `INSERT` bị từ chối, log gợi ý `pg_wal_replay_resume()` để promote.
- Muốn giữ cả dữ liệu hợp lệ sau thời điểm lỗi: khôi phục ra một **cluster phụ**, lấy riêng phần dữ liệu bị mất bằng `pg_dump`/`COPY` rồi nạp vào cluster chính.
- Nhớ bẫy timeline ở mục 3.4 khi phải làm PITR lần hai.

### Vấn đề 5 — Hỏng dữ liệu nằm im trong backup

**Hiện tượng.** Backup tháng trước khôi phục và khởi động bình thường. Ba tuần sau một báo cáo quét toàn bảng chết với `invalid page in block …`.

**Nguyên nhân.** Checksum của page chỉ được kiểm **khi page được đọc**. [B7] Một page hỏng nằm ở vùng ít truy cập có thể tồn tại rất lâu, và mọi backup chụp trong thời gian đó đều mang theo nó.

Lab 8 ghi đè 16 byte vào block 100 của một file bảng trong bản backup:

| Kiểm tra | Kết quả |
|---|---|
| `pg_verifybackup` | `error: checksum mismatch for file "base/5/16386"`, mã thoát 1 |
| Khởi động server | Bình thường |
| Tra một hàng theo khoá chính (ở block khác) | Bình thường |
| Quét toàn bảng | `WARNING: page verification failed, calculated checksum 64769 but expected 1353`, rồi `ERROR: invalid page in block 100 of relation base/5/16386` |
| `pg_stat_database.checksum_failures` | 1 |
| Cùng thao tác trên cluster **không bật checksum** | Quét thành công; 1 hàng trả về chứa rác; không cảnh báo nào |

Trường hợp cuối là tệ nhất: dữ liệu sai được trả cho ứng dụng như dữ liệu đúng.

**Cách xử lý.** Bật checksum (mặc định từ 18; cluster cũ bật offline bằng `pg_checksums`). Chạy `pg_verifybackup` sau mỗi backup. Định kỳ kiểm **toàn bộ** dữ liệu ở bản khôi phục thử: tắt sạch server đó rồi chạy `pg_checksums --check`, lệnh này quét mọi file của cluster [E8] (chỉ dùng được khi checksum đang bật). `pg_amcheck --heapallindexed` kiểm thêm cấu trúc heap và index. `pg_dump > /dev/null` không đủ: nó không đọc index và không xuất nội dung materialized view [B6]. Giữ nhiều thế hệ backup, vì bản mới nhất có thể đã mang sẵn lỗi.

### Vấn đề 6 — Base backup thiếu WAL của chính nó

**Hiện tượng.** Khôi phục: `FATAL: could not locate required checkpoint record`.

**Nguyên nhân.** Bản backup được lấy với `-X none` (hoặc bằng công cụ chỉ chép file), dựa vào archive để có WAL của khoảng backup. Lúc khôi phục, archive không tới được, `restore_command` sai, hoặc đoạn WAL đó đã bị chính sách dọn kho xoá. Lab 5 tái hiện: bản backup `-X none` khởi động không có `restore_command` cho đúng lỗi trên, kèm gợi ý tạo `recovery.signal`.

Biến thể nguy hiểm hơn của cùng gốc rễ: chính sách retention xoá WAL "cũ hơn 7 ngày" trong khi base backup gần nhất là 10 ngày tuổi. Mọi backup còn lại đều mất đoạn WAL nối tới hiện tại.

**Cách xử lý.** Retention tính theo **backup**, không theo tuổi file: giữ mọi WAL từ điểm bắt đầu của base backup cũ nhất còn giữ. Dùng `-X stream` để mỗi backup tự khởi động được. Với chuỗi incremental: giữ cả chuỗi.

### Vấn đề 7 — Chưa từng khôi phục

**Hiện tượng.** Ngày xảy ra sự cố mới biết: khôi phục mất 9 giờ thay vì 1 giờ như ước tính; thiếu khoá giải mã; thiếu `pg_hba.conf` và các file cấu hình nằm ngoài data directory; phiên bản minor của binary không có sẵn; tablespace trỏ tới đường dẫn không tồn tại.

**Nguyên nhân.** Thời gian khôi phục gồm ba phần độc lập: tải backup về, phát lại WAL (một process, tuần tự; với hệ ghi nặng có thể chậm hơn tốc độ sinh WAL ban đầu ◇, chưa đo), và làm ấm cache. Không phần nào suy ra được từ thời gian **làm** backup.

**Cách xử lý.** Khôi phục thử tự động, định kỳ, ra một máy riêng: dựng từ backup mới nhất tới một target tường minh, chạy `pg_verifybackup`, kiểm checksum toàn cluster, kiểm dấu mốc nghiệp vụ, ghi lại thời gian từng pha. RTO là con số **đo được** từ quy trình này. Lưu cùng backup: phiên bản PostgreSQL, danh sách extension, file cấu hình, và bản globals.

---

## 7. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (Ubuntu 24.04), cluster có checksum (`initdb -k`), kho archive là một thư mục cục bộ. Bản hiện hành là 19. **Incremental backup chưa chạy** vì cần server 17 trở lên; mục 4 hoàn toàn theo tài liệu.

### Lab 1 — Dựng archive và base backup

```bash
initdb -D p23 -k
# postgresql.conf:
#   archive_mode = on
#   archive_command = 'test ! -f /arch/%f && cp %p /arch/%f'
pg_ctl -D p23 start
psql -c "create table docs(id bigserial primary key, title text, body text, created timestamptz default clock_timestamp())"
psql -c "insert into docs(title,body) select 'doc '||g, repeat(md5(g::text),20) from generate_series(1,200000) g"

pg_basebackup -D bk/base -X stream -c fast      # 0.99 s, 186 MB
head -4 bk/base/backup_label
# START WAL LOCATION: 0/C000028 (file 00000001000000000000000C)
# CHECKPOINT LOCATION: 0/C000060
# BACKUP METHOD: streamed
# BACKUP FROM: primary
pg_verifybackup bk/base                         # backup successfully verified
```

Trong kho xuất hiện file `00000001000000000000000C.00000028.backup` (backup history file).

### Lab 2 — Tạo "sự cố"

```sql
insert into docs(title,body) select 'after-backup '||g, 'x' from generate_series(1,1000) g;
select pg_create_restore_point('before_bad_delete');      -- 0/D163A60
-- ghi lại thời điểm T_GOOD = 20:48:42.80
delete from docs where id <= 150000;                      -- thao tác nhầm
insert into docs(title,body) values ('written-after-the-mistake','keep me?');
select pg_switch_wal();
```

### Lab 3 — PITR

```bash
cp -a bk/base rA && rm -f rA/pg_wal/*
cat >> rA/postgresql.conf <<EOF
restore_command = 'cp /arch/%f %p'
recovery_target_name = 'before_bad_delete'
EOF
touch rA/recovery.signal && pg_ctl -D rA start
```

Log:

```
LOG:  starting point-in-time recovery to "before_bad_delete"
LOG:  restored log file "00000001000000000000000C" from archive
LOG:  recovery stopping at restore point "before_bad_delete", time 2026-12-23 20:48:41.782283+07
LOG:  pausing at the end of recovery
HINT:  Execute pg_wal_replay_resume() to promote.
```

`docs` có 201.000 hàng; `pg_is_in_recovery() = t`; `INSERT` bị từ chối. Sau `pg_promote()`: WAL file hiện tại là `00000002…0D`, `00000002.history` chứa `1  0/D163A60  at restore point "before_bad_delete"`, và `recovery.signal` đã biến mất.

Biến thể `recovery_target_time = T_GOOD`, `recovery_target_action = promote`: log `recovery stopping before commit of transaction 735`; 201.000 hàng, đủ 1.000 hàng `after-backup`, không có hàng `written-after-the-mistake`.

Biến thể `recovery_target_lsn = '0/C000030'` (trước khi backup kết thúc): `FATAL: requested recovery stop point is before consistent recovery point`.

### Lab 4 — Thủng WAL

```bash
cp -a /arch /arch_hole && rm /arch_hole/00000001000000000000000D
```

Kết quả hai lần khôi phục ở bảng của vấn đề 3.

### Lab 5 — Backup không kèm WAL

```bash
pg_basebackup -D bk/nowal -X none -c fast
cp -a bk/nowal rE && pg_ctl -D rE start
# FATAL:  could not locate required checkpoint record
# HINT:  If you are restoring from a backup, touch ".../recovery.signal" and add required recovery options.
```

### Lab 6 — Khôi phục `pg_dump` vào cluster mới

```bash
pg_dump -Fc -f dump.dump postgres                # 0.69 s
initdb -D rG && pg_ctl -D rG start
pg_restore -d postgres dump.dump; echo $?        # 2 lỗi role "app_owner" does not exist; mã thoát 1
```

Bảng có 51.001 hàng (dump lấy sau thao tác nhầm: dump không quay ngược được), chủ sở hữu là `postgres`, `pg_stats` rỗng.

### Lab 7 — `archive_command` luôn trả 0

```sql
alter system set archive_command = 'exit 0'; select pg_reload_conf();
-- ghi dữ liệu, pg_switch_wal()
select archived_count, failed_count, last_archived_wal from pg_stat_archiver;   -- 29 | 0 | …1B
```

`ls /arch/00000001000000000000001B`: không có file.

### Lab 8 — Hỏng một page

```bash
printf 'CORRUPTED-BLOCK!' | dd of=rH/base/5/16386 bs=1 seek=$((8192*100+4000)) conv=notrunc
pg_verifybackup rH; echo $?
```

Kết quả ở bảng của vấn đề 5.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Có replica đồng bộ rồi, không cần backup?"
> Replica nhân bản cả thao tác sai và cả hỏng hóc logic. Backup + WAL là thứ duy nhất cho phép quay lại quá khứ.

> [!question]- "Snapshot ổ đĩa của cloud là đủ?"
> Một snapshot **nguyên tử** của data directory (gồm cả WAL) cho ra trạng thái như server không được tắt đúng cách, và khôi phục được bằng crash recovery, với điều kiện bạn tin hệ thống file làm snapshot đúng. Nhiều volume thì các snapshot phải đồng thời. [E2] Snapshot không nguyên tử giữa nhiều volume, hoặc chép file thường, thì không. Và snapshot không cho PITR nếu không có WAL archive.

> [!question]- "Base backup là ảnh nhất quán tại lúc bắt đầu?"
> Nó chỉ nhất quán sau khi phát lại WAL tới lúc backup **kết thúc**; đó là điểm sớm nhất khôi phục được. [B1]

> [!question]- "`pg_stat_archiver.failed_count = 0` nghĩa là archive ổn?"
> Nó nghĩa là lệnh luôn trả 0. [B1]

> [!question]- "PITR gỡ được riêng một transaction sai?"
> Không. Nó đưa cả cluster về một thời điểm; mọi commit sau đó đều mất.

> [!question]- "Bật checksum là dữ liệu hỏng sẽ được báo ngay?"
> Chỉ khi page hỏng được đọc. [B7]

> [!question]- "Incremental backup giúp khôi phục nhanh hơn?"
> Nó giúp backup nhanh và nhỏ hơn. Khôi phục phải ghép cả chuỗi. [B4]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Base backup bắt đầu 01:00, xong 03:00. Sự cố lúc 02:30 cùng ngày. Khôi phục về 02:29 bằng backup này được không?
> Không. Điểm sớm nhất là 03:00. Phải dùng base backup của đêm trước và phát lại WAL tới 02:29, nên WAL từ backup đêm trước phải còn nguyên.

> [!question]- Câu 2. `archive_timeout = 0`, hệ thống ít ghi, mỗi segment 16 MB mất 6 giờ mới đầy. Server cháy. RPO của archive?
> Tới 6 giờ: segment đang viết dở chưa bao giờ được archive. Đặt `archive_timeout` hoặc stream WAL.

> [!question]- Câu 3. Sau PITR lần một (target sai), server đã chạy 10 phút và archive vào cùng kho. Làm PITR lần hai từ cùng base backup tới target đúng trên lịch sử gốc. Cần thêm gì?
> `recovery_target_timeline = 'current'` (hoặc `1`). Mặc định `latest` sẽ rẽ sang timeline 2 tại điểm rẽ nhánh của lần một.

> [!question]- Câu 4. Script archive: `cp %p /mnt/nfs/%f; echo archived`. Có gì sai?
> Mã trả về là của `echo`, luôn 0, kể cả khi `cp` lỗi. Ngoài ra nó ghi đè file cũ và không bảo đảm dữ liệu bền trên NFS.

> [!question]- Câu 5. Khôi phục xong, server lên, không có lỗi trong log. Làm sao biết đã tới đúng "mới nhất"?
> Không biết được nếu không đặt target hoặc không có dấu mốc để so. Kiểm LSN/thời điểm cuối cùng phát lại (`pg_last_xact_replay_timestamp()` [E9]: thời điểm sinh trên primary của bản ghi commit/abort cuối đã phát lại) với giá trị mong đợi, và kiểm dấu mốc nghiệp vụ.

> [!question]- Câu 6. Vì sao `full_page_writes` cần thiết cho base backup trực tuyến?
> Bản chép có thể chứa page bị đọc giữa lúc đang ghi. Ảnh nguyên page trong WAL thay thế hoàn toàn page đó khi phát lại, nên trạng thái dở của nó trong bản chép không còn quan trọng.

---

## 10. Checklist thực hành

- [ ] Có base backup định kỳ **và** WAL archive liên tục; biết RPO thật (`archive_timeout` hoặc streaming).
- [ ] `archive_command`/công cụ archive: trả 0 đúng nghĩa, ghi nguyên tử, không ghi đè.
- [ ] Retention tính theo backup: mọi WAL từ base backup cũ nhất còn giữ đều còn.
- [ ] Checksum bật; `pg_verifybackup` chạy sau mỗi backup.
- [ ] Khôi phục thử tự động, tới target tường minh, có kiểm dấu mốc nghiệp vụ và đo thời gian.
- [ ] Backup kèm globals, file cấu hình, phiên bản binary và danh sách extension.
- [ ] Quy trình có bước `pg_create_restore_point()` trước thao tác rủi ro.
- [ ] Runbook PITR ghi rõ: `recovery_target_action = pause`, cách kiểm, cách phát tiếp, và bẫy timeline.
- [ ] Kho backup ở vùng lỗi khác với database, và có ít nhất hai thế hệ.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Thiết lập archive; hợp đồng của `archive_command` (0 khi và chỉ khi thành công, không ghi đè, thử lại, PANIC khi đầy `pg_wal`); `archive_timeout`; bản chép không cần nhất quán; điểm khôi phục sớm nhất; quy trình recovery; `restore_command`; timeline và `.history`, mặc định theo timeline mới nhất; incremental backup và giới hạn; dump không dùng được với WAL replay; chỉ khôi phục cả cluster | B1 |
| `full_page_writes`; các recovery target, `recovery_target_inclusive`, `recovery_target_action` mặc định `pause`, `recovery_target_timeline`; `summarize_wal`, `wal_summary_keep_time`; `archive_mode` | B2 |
| `pg_basebackup`: phạm vi cả cluster, `-X` và mặc định `stream`, `-c`, manifest và thuật toán checksum, kiểm data checksum khi chép, `--incremental` cần 17+ | B3 |
| `pg_combinebackup`: thứ tự đối số, kiểm chuỗi nhưng không kiểm từng bản, không tính lại checksum, `--link` | B4 |
| `pg_verifybackup`: bốn bước kiểm, lời tự nhận không thay được khôi phục thử | B5 |
| `pg_dump`: một database, nhất quán khi đang dùng, không chặn, khoá ACCESS SHARE, không kèm globals, định dạng và song song, thống kê, khuyến nghị `ANALYZE`, không phải lựa chọn cho backup production định kỳ | B6 |
| Data checksum: phạm vi, kiểm khi đọc, cấp cluster, `pg_checksums` offline | B7 |
| Thay đổi bản 18 (checksum mặc định, `pg_verifybackup` tar, `--link`, tuỳ chọn mới của `pg_dump`) | B8 |
| Thay đổi bản 19 | B9 |
| Phiên bản hiện hành | B10 |
| Kết quả lab 1–8 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| Incremental backup ra mắt ở bản 17 | E1 |
| Base backup đòi cùng phiên bản chính và kiến trúc; `cp` thư mục đang chạy không hợp lệ; snapshot nguyên tử | E2 |
| Full-page image được ép bật trong lúc backup | E3 |
| Thiếu `backup_label` thì dùng checkpoint trong `pg_control` | E4 |
| `pg_receivewal` | E5 |
| `pause` khi `hot_standby` tắt | E6 |
| Các kiểm tra của pgBackRest | E7 |
| `pg_checksums --check` quét mọi file | E8 |
| `pg_last_xact_replay_timestamp()` | E9 |
| ◇ Phát lại WAL có thể chậm hơn tốc độ sinh WAL | Suy luận, chưa đo |

### Danh mục nguồn

- **B1** — PostgreSQL docs, *Continuous Archiving and Point-in-Time Recovery*: https://www.postgresql.org/docs/current/continuous-archiving.html
- **B2** — PostgreSQL docs, *Write Ahead Log* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-wal.html
- **B3** — PostgreSQL docs, `pg_basebackup`: https://www.postgresql.org/docs/current/app-pgbasebackup.html
- **B4** — PostgreSQL docs, `pg_combinebackup`: https://www.postgresql.org/docs/current/app-pgcombinebackup.html
- **B5** — PostgreSQL docs, `pg_verifybackup`: https://www.postgresql.org/docs/current/app-pgverifybackup.html
- **B6** — PostgreSQL docs, `pg_dump`: https://www.postgresql.org/docs/current/app-pgdump.html
- **B7** — PostgreSQL docs, *Data Checksums*: https://www.postgresql.org/docs/current/checksums.html
- **B8** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **B9** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/release/19.0/
- **B10** — PostgreSQL *Versioning Policy*: https://www.postgresql.org/support/versioning/
- **E1** — `release-17.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_17_0/doc/src/sgml/release-17.sgml
- **E2** — `backup.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/backup.sgml
- **E3** — `xlog.c` (19.0), `doPageWrites` và `runningBackups`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/access/transam/xlog.c
- **E4** — `xlogrecovery.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/access/transam/xlogrecovery.c
- **E5** — `pg_receivewal.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/pg_receivewal.sgml
- **E6** — `config.sgml` (19.0), `recovery_target_action`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/config.sgml
- **E7** — pgBackRest README: https://raw.githubusercontent.com/pgbackrest/pgbackrest/592d07d28fc334859d5a519df0727d76b35412c7/README.md
- **E8** — `pg_checksums.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/pg_checksums.sgml
- **E9** — `func-admin.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/func/func-admin.sgml

> Lưu ý trung thực: (1) Lab chạy trên 16.16, bản không có incremental backup; toàn bộ mục 4 là theo tài liệu, **chưa chạy**. (2) Kho archive trong lab là thư mục cục bộ và database chỉ 186 MB, nên các số đo thời gian không nói gì về hệ thống thật. (3) Trang checksum bản 19 không mô tả hành vi khi kiểm thất bại; thông báo `WARNING`/`ERROR` và bộ đếm `checksum_failures` là quan sát từ lab. (4) Tôi không tái hiện trường hợp chép thư mục đang chạy bằng `cp` vì kết quả của nó không tất định; mô tả ở mục 3.1 dựa vào tài liệu và mã nguồn. (5) Trang `pg_combinebackup` không ghi phiên bản đưa vào công cụ. (6) Bài không đánh giá các công cụ backup bên ngoài; chỉ các tính năng pgBackRest nêu trong README của nó được trích, Barman và WAL-G chỉ được nhắc tên. (7) `pg_checksums --check` trên bản khôi phục thử chưa được chạy trong lab.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning|REL-PG-22 PostgreSQL: declarative partitioning]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|REL-PG-24 PostgreSQL: TOAST và giá trị lớn]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-35-WAL-Va-Checkpoint-Tuning|REL-PG-35 WAL và checkpoint tuning: cấu trúc record, full-page write, nén WAL, đỉnh I/O]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43 Hỏng dữ liệu: checksum, amcheck, cứu dữ liệu, pg_resetwal]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
