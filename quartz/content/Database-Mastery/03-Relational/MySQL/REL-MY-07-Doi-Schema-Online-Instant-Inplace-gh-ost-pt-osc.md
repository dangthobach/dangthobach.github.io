---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, mysql, innodb, online-ddl, instant-ddl, gh-ost, pt-online-schema-change, migration, operations]
aliases: [MySQL online DDL, ALGORITHM INSTANT, gh-ost, pt-online-schema-change, đổi schema không dừng MySQL]
---

# REL-MY-07 — Đổi schema online: INSTANT, INPLACE, COPY, gh-ost, pt-online-schema-change

> **Bài này dành cho ai?** Bạn phải đổi cấu trúc một bảng lớn đang phục vụ ghi, và muốn biết chính xác lúc nào ghi bị chặn, cái gì có thể làm lệnh thất bại ở phút cuối, và khi nào cần công cụ ngoài.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL. Metadata lock và bảng thuật toán cơ bản đã có ở [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]] (mục 7.6, 7.7); bài này đi tiếp vào cơ chế và chế độ hỏng.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `INSTANT` thêm cột mà không đụng hàng cũ bằng cách nào, và giới hạn là gì?
> 2. `INPLACE` với `LOCK=NONE` giữ thay đổi đồng thời ở đâu?
> 3. Vì sao một `ALTER` chạy hai giờ rồi mới thất bại?
> 4. pt-osc và gh-ost khác nhau ở điểm cơ bản nào?
> 5. Vì sao thêm unique index bằng công cụ ngoài có thể **mất dữ liệu**?
> 6. Online trên source có nghĩa là online trên replica không?

> [!summary] TL;DR (7 dòng)
> 1. Thử theo thứ tự: `INSTANT` → `INPLACE, LOCK=NONE` → công cụ ngoài. Tránh `COPY` trên bảng đang ghi.
> 2. **Luôn ghi tường minh `ALGORITHM=` và `LOCK=`**, nếu không MySQL có thể âm thầm chọn đường đắt.
> 3. `INSTANT` tạo phiên bản hàng; trần 64 (255 từ 9.1.0).
> 4. `INPLACE` rebuild dùng online log có trần kích thước; vượt trần thì mất công.
> 5. Lỗi trùng khoá do DML đồng thời làm hỏng cả lệnh tạo unique index.
> 6. pt-osc đồng bộ bằng trigger; gh-ost bằng binlog.
> 7. Mọi phương án đều cần MDL exclusive một lần: đặt `lock_wait_timeout` ngắn và thử lại.

---

## 0. Ẩn dụ: sửa cửa hàng đang mở

`INSTANT` là đổi biển hiệu: xong ngay, hàng cũ trên kệ giữ nguyên. `INPLACE` là xếp lại kho trong khi vẫn bán, ghi các giao dịch mới vào sổ tạm rồi nhập sau. `COPY` là đóng quầy thu ngân để chuyển kho. Công cụ ngoài là dựng cửa hàng thứ hai bên cạnh rồi đổi biển trong một nhịp.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu theo 8.4 LTS; đang hỗ trợ còn 9.7 LTS và 26.10 Innovation. [S1] Lab: **MySQL 8.0.46**, pt-online-schema-change **3.2.1** (gói `percona-toolkit` của Ubuntu 24.04). **gh-ost không được chạy**; phần gh-ost dựa trên tài liệu dự án. gh-ost thêm hỗ trợ 8.4 ở v1.1.8, bản mới nhất thấy được là v1.1.11. [S2]
> 26.10.0 có vài thay đổi liên quan: `INPLACE` rebuild trước đó có thể sinh file `.ibd` lớn hơn nhiều so với `COPY`, bản này thêm gợi ý cấp page để khắc phục. [S3]

Bảng lab `t7`: 1 000 000 hàng, khoá chính auto-increment, index trên `k`.

---

## 2. Ba thuật toán

![[Database-Mastery/assets/dbm-rel-my-07-thuat-toan.svg]]

Mọi online DDL đi qua ba pha: **khởi tạo** (giữ shared upgradeable MDL), **thực thi** (chỉ nâng lên exclusive nếu cần, và ngắn), **commit định nghĩa bảng** (nâng lên exclusive để bỏ định nghĩa cũ). `LOCK=NONE` cho phép đọc ghi, `SHARED` chỉ cho đọc, `EXCLUSIVE` chặn cả hai; bỏ trống là mức lỏng nhất làm được. [S4]

**Đo** (đã chạy, không có tải đồng thời):

| Lệnh | Kết quả | Thời gian |
|---|---|---|
| `ADD COLUMN c1 INT`, `INSTANT` | được | 0,14 s |
| `ADD INDEX (v)`, `INPLACE` | được | 2,2 s |
| `DROP INDEX`, `INPLACE` | được | 0,02 s |
| `ADD COLUMN c2`, ép `INPLACE` (rebuild) | được | 4,7 s |
| `MODIFY amount BIGINT`, `INPLACE` | lỗi 1846, chỉ `COPY` | |
| `MODIFY amount BIGINT`, `COPY` | được | 6,4 s, 255 MB redo |
| `MODIFY v VARCHAR(60→63)`, `INPLACE` | được | 0,03 s |
| `MODIFY v VARCHAR(63→64)`, `INPLACE` | lỗi 1846 | |

Dòng cuối là bẫy kinh điển: cột `utf8mb4` cần 4 byte mỗi ký tự, 63 ký tự = 252 byte dùng **1 byte độ dài**, 64 ký tự = 256 byte dùng **2 byte**. Đổi số byte độ dài thì phải `COPY`; thu nhỏ `VARCHAR` cũng vậy. [S5]

Một số thao tác khác theo tài liệu [S5]:

- Đổi kiểu cột: chỉ `COPY`, chặn ghi.
- `CONVERT TO CHARACTER SET`: không cho DML đồng thời.
- Thêm foreign key `INPLACE` chỉ khi `foreign_key_checks=OFF` (đã chạy: để mặc định thì lỗi 1846). Tắt kiểm tra nghĩa là **bạn** chịu trách nhiệm dữ liệu cũ hợp lệ.
- Thêm cột auto-increment: không cho DML đồng thời.
- Thêm/xoá khoá chính: rebuild, vì dữ liệu được tổ chức theo khoá chính.

---

## 3. INSTANT: phiên bản hàng

`INSTANT` chỉ sửa data dictionary. Hàng cũ giữ nguyên trên đĩa; mỗi lần `ADD`/`DROP COLUMN` tạo một **row version**, và khi đọc InnoDB dựa vào version của hàng để biết cột nào có mặt, cột thiếu lấy giá trị mặc định ◇. Số version xem ở `information_schema.innodb_tables.total_row_versions`; trần **64** (255 từ 9.1.0); rebuild đưa về 0. [S5]

Không dùng được cho `ROW_FORMAT=COMPRESSED`, bảng có `FULLTEXT`, bảng tạm; không gộp chung lệnh với thao tác không hỗ trợ `INSTANT`; kích thước hàng tối đa vẫn bị kiểm (lỗi 4092). [S5]

**Đo** (đã chạy): lặp 32 cặp thêm/xoá cột `INSTANT` đưa bảng tới đúng 64. Cặp kế tiếp:

```
ERROR 4092 (HY000): Maximum row versions reached for table lab/iv. No more columns can be
added or dropped instantly. Please use COPY/INPLACE.
```

Điều nguy hiểm hơn là bước sau đó: chạy `ALTER TABLE iv ADD COLUMN x INT` **không ghi `ALGORITHM`** thì lệnh thành công, không cảnh báo, và `total_row_versions` về 0. Tức là MySQL đã lặng lẽ rebuild cả bảng. Trên bảng 500 GB, đó là khác biệt giữa vài mili giây và nhiều giờ.

So với PostgreSQL: từ PG 11, `ADD COLUMN` có default hằng cũng không rewrite bảng ◇; `DROP COLUMN` chỉ đánh dấu cột trong catalog ◇.

---

## 4. INPLACE: chuyện xảy ra bên trong

### 4.1 Tạo secondary index: sorted index build

Ba bước: quét clustered index sinh entry và ghi từng "run" đã sắp ra file tạm; merge sort; chèn vào B-tree từ dưới lên. **Redo bị tắt** trong lúc dựng; thay vào đó InnoDB checkpoint, ghi mọi page bẩn xuống đĩa. [S6] Vì thế lab ghi gần như 0 MB redo cho lệnh thêm index, nhưng có một đợt ghi đĩa dồn dập.

### 4.2 Rebuild với DML đồng thời

InnoDB đọc bảng cũ để dựng bảng mới, trong khi mọi DML đồng thời được ghi vào **temporary log file** (online log). Cuối lệnh, log được áp vào bảng mới. Log tăng dần theo từng khối `innodb_sort_buffer_size` (1 MB) tới trần `innodb_online_alter_log_max_size` (128 MB); vượt trần thì lệnh thất bại và DML chưa commit đang chạy bị rollback. [S7]

### 4.3 Dung lượng đĩa

Ba nơi tốn chỗ [S7]: online log; file sort tạm trong `tmpdir`/`innodb_tmpdir`, có thể bằng dữ liệu cộng index; file bảng trung gian `#sql-ib*` **cùng thư mục** bảng gốc, có thể bằng cả bảng. Nên dự trù ít nhất gấp đôi kích thước bảng trước khi rebuild.

---

## 5. pt-online-schema-change và gh-ost

Cả hai: tạo bảng mới cấu trúc mới → chép dần theo chunk → giữ đồng bộ với thay đổi đang diễn ra → đổi tên nguyên tử. Khác nhau ở bước giữ đồng bộ.

![[Database-Mastery/assets/dbm-rel-my-07-trigger-vs-binlog.svg]]

### 5.1 pt-osc: trigger

Ba trigger `AFTER` đọc được trong lab khi công cụ đang chạy:

```sql
-- INSERT
REPLACE INTO _t7_new (...) VALUES (NEW....)
-- UPDATE
BEGIN DELETE IGNORE FROM _t7_new WHERE !(OLD.id <=> NEW.id) AND _t7_new.id <=> OLD.id;
      REPLACE INTO _t7_new (...) VALUES (NEW....); END
-- DELETE
DELETE IGNORE FROM _t7_new WHERE _t7_new.id <=> OLD.id
```

Luật hội tụ: chép chunk dùng kiểu "bỏ qua nếu đã có", trigger dùng `REPLACE`, nên thay đổi mới hơn luôn thắng bản chép. Trigger chạy **trong transaction của ứng dụng**: không có độ trễ đồng bộ, nhưng mỗi giao dịch ghi gấp đôi và giữ lock trên hai bảng, có thể sinh deadlock ◇.

Các núm điều tiết [S8]: `--chunk-time` (0,5 s), `--max-lag` (1 s), `--max-load` (`Threads_running=25`, tạm dừng), `--critical-load` (`Threads_running=50`, **huỷ**). Mặc định đặt `innodb_lock_wait_timeout=1`, `lock_wait_timeout=60`. Với foreign key trỏ vào bảng phải chọn `--alter-foreign-keys-method`: `rebuild_constraints` (ALTER bảng con) hoặc `drop_swap` (có khoảng thời gian bảng không tồn tại). [S8]

### 5.2 gh-ost: binlog

gh-ost kết nối như một replica, đọc binlog dạng row và áp thay đổi vào bảng `_gho`; một luồng duy nhất xen kẽ giữa chép chunk và backlog binlog, nên server chỉ thấy một kết nối ghi, và khi throttle thì **ngừng ghi hẳn**. [S9] Cut-over khoá bảng gốc, áp nốt backlog rồi đổi tên nguyên tử, có chốt an toàn để quay về trạng thái trước nếu timeout; có thể hoãn cut-over bằng file cờ để chọn giờ. [S9][S10]

Yêu cầu và giới hạn [S11]: binlog `ROW` với row image `FULL`; bảng phải có primary key hoặc unique key không chứa NULL; **không hỗ trợ foreign key và trigger**; không hỗ trợ binlog mã hoá, `RENAME TO`; hạn chế khi multi-source hay active-active.

### 5.3 Đo tác động

**Đo** (đã chạy, mỗi kịch bản 2 lần). Một phiên lặp: `UPDATE` một hàng ngẫu nhiên theo khoá chính rồi `INSERT` một hàng, nghỉ 2 ms. Song song chạy rebuild `ENGINE=InnoDB`:

| Kịch bản | Thời gian lệnh | Độ trễ lớn nhất của một vòng ghi | Số vòng > 100 ms |
|---|---|---|---|
| Không DDL | (nền 6 s) | 26–30 ms | 0 |
| `INPLACE, LOCK=NONE` | 5,9–6,2 s | 264 ms | 1 |
| `COPY` | 4,0 s | 3 979–4 047 ms | 1 |
| pt-osc | 12,3–12,8 s | 490–841 ms | 18–19 |

Đọc bảng này: `COPY` chỉ có "một vòng chậm" vì một lệnh ghi đứng chờ **suốt** lệnh. `INPLACE` có một nhịp dừng ngắn (tôi không đo nó rơi vào đầu hay cuối). pt-osc chạy lâu gấp đôi và rải nhiều nhịp chậm, đổi lại có thể tạm dừng và điều tiết, điều mà online DDL của InnoDB không làm được. [S12] Đây là một máy 2 vCPU, không replica; đừng suy ra tỷ lệ cho hệ của bạn.

Một bẫy gặp ngay khi viết script tải: `WHERE id = 1 + FLOOR(RAND()*1000000)` làm `RAND()` được tính cho **từng hàng**, biến mỗi `UPDATE` thành quét bảng. Hãy gán vào biến trước.

---

## 6. Những vấn đề hóc búa

### 6.1 `ALTER` chạy lâu rồi chết vì online log

**Hiện tượng.** Rebuild chạy nhiều giờ rồi báo lỗi 1799.

**Nguyên nhân.** DML đồng thời sinh log nhanh hơn trần cho phép trong suốt thời gian lệnh.

**Đo** (đã chạy): hạ trần còn 64 KB, `UPDATE` 50 000 hàng trong lúc rebuild:

```
ERROR 1799 (HY000): Creating index 'PRIMARY' required more than
'innodb_online_alter_log_max_size' bytes of modification log. Please try again.
```

`ALTER` thất bại, còn `UPDATE` vẫn thành công. Lần thử đầu với tải nhẹ (vài KB thay đổi mỗi giây) **không** tái hiện được lỗi dù trần 64 KB, phù hợp với việc log được đệm theo khối 1 MB ◇.

**Giới hạn.** Không tạm dừng hay throttle được; rollback một lệnh lớn thất bại cũng tốn kém. [S12]

**Phát hiện.** Trước khi chạy: ước lượng tốc độ ghi vào bảng × thời gian rebuild (đo trên bản sao). Trong khi chạy: các stage `stage/innodb/alter table%` ở Performance Schema ◇.

**Xử lý.** Tăng `innodb_online_alter_log_max_size` (biến động được), chạy giờ thấp điểm, hoặc dùng gh-ost/pt-osc. Trần lớn hơn cũng nghĩa là pha áp log cuối lâu hơn.

> [!question]- Tự kiểm: ghi 2 MB thay đổi mỗi giây, rebuild 30 phút, trần mặc định đủ không?
> 2 × 1 800 = 3 600 MB, gấp nhiều lần 128 MB. Không đủ.

### 6.2 Trùng khoá thoáng qua làm hỏng unique index

**Hiện tượng.** Dữ liệu trước và sau đều không trùng, mà `ADD UNIQUE` vẫn lỗi 1062.

**Nguyên nhân.** DML đồng thời được ghi vào online log và áp lại theo thứ tự. Trạng thái trùng **tạm thời** ở giữa cũng đủ gây lỗi, dù bản ghi sau đó đã xoá nó. [S12]

**Đo** (đã chạy): trong lúc `ADD UNIQUE(email)` trên 1 000 000 hàng, một phiên khác chèn email trùng rồi xoá ngay. DML xong trước khi `ALTER` kết thúc; `ALTER` báo `Duplicate entry 'u5@x' for key 'u.ue'`. Bảng cuối cùng không có bản trùng nào và không có index.

**Giới hạn.** Trong lúc chưa có index, không gì chặn ứng dụng tạo trùng.

**Xử lý.** Kiểm trùng trước; sửa đường ghi để không tạo trùng kể cả tạm thời; thử lại giờ vắng.

> [!question]- Hiểu lầm: "`LOCK=NONE` nghĩa là DML đồng thời không thể làm `ALTER` thất bại"
> Nó chỉ nghĩa là DML không bị chặn.

### 6.3 Công cụ ngoài và unique index: mất hàng im lặng

**Hiện tượng.** Thêm unique index bằng công cụ, "thành công", vài hàng biến mất.

**Nguyên nhân.** Chép chunk dùng `INSERT IGNORE`: hàng vi phạm unique mới bị bỏ qua, không lỗi. [S8]

**Đo** (đã chạy): bảng 3 hàng, hai hàng cùng `email='a@x'`. pt-osc mặc định **từ chối** (`--check-unique-key-change`) và in câu SQL gợi ý kiểm trùng. Thêm `--no-check-unique-key-change`: `Successfully altered`, còn lại **2 hàng**; hàng `id=2` mất.

**Giới hạn.** Kiểm trùng trước rồi mới chạy vẫn có khe hở: trùng phát sinh trong lúc chép cũng bị nuốt.

**Phát hiện.** So số hàng và đối soát theo khoá; `pt-table-checksum` cho replica ◇.

**Xử lý.** Giữ kiểm tra mặc định; chỉ tắt khi ứng dụng bảo đảm không thể tạo trùng. Giữ bảng cũ (`--no-drop-old-table`) để đối chiếu.

> [!question]- Tự kiểm: `INPLACE` của InnoDB gặp trùng thì sao?
> Báo lỗi và không đổi gì: an toàn hơn về dữ liệu.

### 6.4 MDL: lệnh "tức thời" làm đứng cả bảng

Cơ chế đã trình bày ở REL-MY-03. Điểm cần thêm là **cách rút lui**.

**Đo** (đã chạy): một transaction mở giữ MDL; `SET lock_wait_timeout=2; ALTER ... ALGORITHM=INSTANT` thất bại với lỗi 1205; một `SELECT` đến sau chờ khoảng 1,5 s rồi chạy được ngay khi `ALTER` bỏ cuộc. Độ trễ tối đa mà ứng dụng phải chịu vì thế bị chặn bởi `lock_wait_timeout`.

Mặc định của `lock_wait_timeout` là 31 536 000 giây (một năm, đọc từ lab). Đừng chạy DDL với mặc định.

```bash
for i in $(seq 1 30); do
  mysql -e "SET lock_wait_timeout=2; ALTER TABLE t ADD COLUMN c INT, ALGORITHM=INSTANT" && break
  sleep 10
done
```

Vòng lặp trên nên chỉ thử lại với lỗi 1205, không nuốt lỗi khác.

> [!question]- Hiểu lầm: "gh-ost/pt-osc tránh được MDL"
> Tạo trigger và đổi tên đều cần MDL exclusive; công cụ chỉ thử lại giúp bạn.

### 6.5 Replica: online trên source, trễ trên replica

**Hiện tượng.** `ALTER` không chặn gì ở source; sau đó replica trễ đúng bằng thời gian lệnh.

**Nguyên nhân.** DDL phải xong trên source rồi mới được chạy trên replica; DML đồng thời trên source chỉ được áp ở replica sau khi DDL ở đó xong. [S12]

**Cách hệ thống xử lý và giới hạn.** Applier đa luồng không giúp: DDL trên bảng buộc các transaction sau phải đợi ◇.

**Phát hiện.** Đo lag như ở [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]].

**Xử lý.** Với bảng lớn có replica phục vụ đọc hay dự phòng failover, dùng pt-osc/gh-ost: thay đổi đi theo dạng nhiều transaction nhỏ và công cụ tự giảm tốc theo lag (`--max-lag`). [S8] `INSTANT` không gặp vấn đề này.

> [!question]- Tự kiểm: vì sao RPO/RTO bị ảnh hưởng?
> Trong lúc replica trễ hàng giờ, failover sang nó hoặc mất dữ liệu hoặc phải chờ áp xong.

### 6.6 Foreign key và trigger sẵn có

**Hiện tượng.** Công cụ từ chối chạy.

**Nguyên nhân.** Foreign key trỏ theo **bảng**, nên đổi tên bảng làm bảng con trỏ nhầm; trigger gắn với bảng gốc, không tự sang bảng mới.

**Đo** (đã chạy): bảng cha có một foreign key trỏ vào, pt-osc dừng với `You did not specify --alter-foreign-keys-method`.

**Cách xử lý và giới hạn.** pt-osc có `rebuild_constraints` (đổi tên constraint, và ALTER bảng con cũng tốn kém), `--preserve-triggers`; gh-ost không hỗ trợ cả hai. [S8][S11] Nhiều khi phương án tốt nhất là quay lại online DDL của InnoDB và chấp nhận lag.

> [!question]- Tự kiểm: vì sao `drop_swap` bị coi là rủi ro?
> Bảng gốc bị xoá trước khi đổi tên; đổi tên hỏng thì mất bảng cũ. [S8]

---

## 7. Cây quyết định

1. Thao tác hỗ trợ `INSTANT` và còn dư row version? Dùng `INSTANT`.
2. Hỗ trợ `INPLACE, LOCK=NONE`, bảng vừa phải, chịu được replica lag bằng thời gian lệnh? Dùng online DDL.
3. Phải `COPY`, hoặc bảng lớn, hoặc không chịu được lag? gh-ost (không có FK/trigger) hoặc pt-osc.
4. Đổi theo cách làm ứng dụng cũ không chạy được (đổi tên, đổi kiểu)? Dùng expand/contract: thêm mới, ghi đôi, backfill, chuyển đọc, bỏ cũ. Công cụ không giải quyết tương thích ứng dụng.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật (trừ gh-ost)
> MySQL 8.0.46, pt-osc 3.2.1, 2026-12-24.

```sql
CREATE TABLE t7(id INT PRIMARY KEY AUTO_INCREMENT, k INT NOT NULL, v VARCHAR(60) NOT NULL,
  amount INT NOT NULL, pad CHAR(150) NOT NULL DEFAULT 'x', KEY(k)) CHARSET=utf8mb4;
-- nạp 1 000 000 hàng
ALTER TABLE t7 MODIFY v VARCHAR(63) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE;
ALTER TABLE t7 MODIFY v VARCHAR(64) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE;   -- lỗi 1846
SELECT name, total_row_versions FROM information_schema.innodb_tables WHERE name LIKE '%t7';
SET GLOBAL innodb_online_alter_log_max_size = 65536;
-- phiên 1: ALTER TABLE t7 ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
-- phiên 2 (ngay sau): UPDATE t7 SET amount = amount + 1 WHERE id <= 50000;
SET GLOBAL innodb_online_alter_log_max_size = DEFAULT;
```

```bash
pt-online-schema-change --alter "engine=innodb" D=lab,t=t7 --dry-run    # xem trước
pt-online-schema-change --alter "engine=innodb" D=lab,t=t7 --execute
```

---

## 9. Checklist

- [ ] Lệnh DDL có `ALGORITHM` và `LOCK` tường minh.
- [ ] Đã xem `total_row_versions`.
- [ ] Đã kiểm transaction dài; đặt `lock_wait_timeout` ngắn và vòng thử lại.
- [ ] Đủ đĩa cho bản sao bảng, file sort, online log.
- [ ] Đã ước lượng lượng DML trong thời gian rebuild.
- [ ] Đã tính lag replica và kế hoạch failover trong lúc đó.
- [ ] Thêm unique: đã kiểm trùng, giữ kiểm tra an toàn của công cụ.
- [ ] Đã thử trên bản sao có kích thước production.
- [ ] Ứng dụng tương thích cả cấu trúc cũ và mới.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-02-InnoDB-Redo-Undo-Binlog-MVCC-Crash-Recovery]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-03-InnoDB-Khoa-Gap-Next-Key-Deadlock-MDL]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-04-MySQL-Replication-GTID-Semi-Sync-Group-Replication]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible]]

---

## 📚 Tài liệu dẫn chứng

### Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản | S1 |
| gh-ost: hỗ trợ 8.4, bản mới | S2 |
| Sửa ở 26.10 về kích thước file sau `INPLACE` | S3 |
| Ba pha, MDL, `LOCK` | S4 |
| Khả năng của từng thao tác, `INSTANT`, `VARCHAR`, foreign key | S5 |
| Sorted index build | S6 |
| Online log, dung lượng đĩa | S7 |
| pt-osc | S8 (câu trigger đọc từ lab) |
| gh-ost: thiết kế, cut-over, giới hạn | S9, S10, S11 |
| Giới hạn online DDL: trùng khoá, không throttle, lag replica | S12 |

### Danh mục

- **S1** https://blogs.oracle.com/mysql/?p=5419
- **S2** https://github.com/github/gh-ost/releases
- **S3** https://dev.mysql.com/doc/relnotes/mysql/26.10/en/news-26-10-0.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/sorted-index-builds.html
- **S7** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-space-requirements.html
- **S8** https://docs.percona.com/percona-toolkit/pt-online-schema-change.html
- **S9** https://raw.githubusercontent.com/github/gh-ost/master/doc/triggerless-design.md
- **S10** https://raw.githubusercontent.com/github/gh-ost/master/doc/cut-over.md
- **S11** https://raw.githubusercontent.com/github/gh-ost/master/doc/requirements-and-limitations.md
- **S12** https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-limitations.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46 và pt-osc 3.2.1 (bản cũ, chưa thử với 8.4); gh-ost chưa chạy. (2) ◇ chưa kiểm chứng: cách đọc hàng theo row version; hành vi `ADD/DROP COLUMN` của PostgreSQL; deadlock do trigger; tên stage trong Performance Schema; giải thích vì sao tải nhẹ không làm tràn online log; `pt-table-checksum`; applier song song và DDL. (3) Số đo độ trễ là từ một phiên ghi duy nhất, 2 lần mỗi kịch bản.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-06-Thiet-Ke-Index-ICP-MRR-Index-Merge-Invisible|REL-MY-06 Thiết kế index: ICP, MRR, covering, index merge, invisible index]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi|REL-MY-08 Partitioning: pruning, giới hạn khoá duy nhất, quản lý vòng đời]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung|REL-PG-30 PostgreSQL: nâng cấp phiên bản và đổi schema không dừng]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
