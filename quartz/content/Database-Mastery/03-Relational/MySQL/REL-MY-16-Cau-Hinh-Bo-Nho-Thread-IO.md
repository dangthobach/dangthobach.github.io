---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, mysql, configuration, memory, threads, io, tuning]
aliases: [MySQL configuration, MySQL memory, innodb_dedicated_server, TempTable, max_connections]
---

# REL-MY-16 — Cấu hình: bộ nhớ, thread, I/O

> **Bài này dành cho ai?** Bạn phải đặt cấu hình cho một instance MySQL và muốn hiểu mỗi nút vặn tác động vào cơ chế nào, thay vì chép một file `my.cnf` trên mạng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track MySQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Bộ nhớ của `mysqld` gồm những tầng nào, tầng nào không có trần?
> 2. Vì sao tăng `sort_buffer_size` toàn cục là nguy hiểm?
> 3. Bảng tạm tràn đĩa khi nào?
> 4. Mỗi connection tốn gì, và `max_connections` thật ra cho phép bao nhiêu?
> 5. Default 8.4 khác 8.0 ở những chỗ nào?
> 6. Redo nhỏ làm ghi giật như thế nào?

> [!summary] TL;DR
> 1. Buffer pool là phần lớn nhất; phần còn lại nhân theo connection và câu lệnh.
> 2. MySQL mặc định một thread cho một connection.
> 3. TempTable giới hạn theo từng bảng (`tmp_table_size`) và toàn cục (`temptable_max_ram`).
> 4. 8.4 đổi nhiều default về I/O: không nâng cấp mà giữ niềm tin cũ.
> 5. `innodb_dedicated_server` chỉ cho máy dành riêng.
> 6. Đổi một biến mỗi lần, đo trước và sau.

---

## 0. Ẩn dụ: xưởng in

Kho giấy chung (buffer pool) cấp một lần. Mỗi thợ có một bàn (connection). Mỗi việc đang làm lại xin thêm khay (sort, join, bảng tạm). Tính chi phí xưởng mà chỉ đếm kho thì sẽ hết chỗ đúng lúc đông khách.

## 1. Phiên bản và lab

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu 8.4 LTS; lab **MySQL 8.0.46** (2 vCPU, khoảng 7 GB RAM, gói Ubuntu). Default khác nhau nhiều giữa hai bản; bảng ở mục 5 nêu rõ. Không chạy 8.4.

---

## 2. Bộ nhớ

![[Database-Mastery/assets/dbm-rel-my-16-bo-nho.svg]]

### 2.1 Ba tầng [S1]

| Tầng | Thành phần | Trần |
|---|---|---|
| Toàn server | buffer pool (cấp đủ lúc khởi động), table cache, Performance Schema (tăng dần, giữ tới restart) | theo biến hoặc theo tải |
| Theo connection | thread stack, connection và result buffer (bắt đầu từ `net_buffer_length`, lớn tới `max_allowed_packet`), digest | nhân với số connection |
| Theo câu lệnh | sort buffer, read buffer, random-read buffer, bảng tạm | một câu có thể xin nhiều |

Tài liệu khuyên buffer pool cỡ 50–75% bộ nhớ hệ thống; đổi được khi đang chạy. [S1]

**Đo** (đã chạy, instance gần rỗng): `memory_summary_global_by_event_name` cho buffer pool 131 MiB, digest của Performance Schema 40 MiB, `link_buf` 24 MiB, log buffer 16 MiB, history_long 14 MiB. Phần "không phải buffer pool" lớn hơn buffer pool ở cấu hình mặc định. Máy nhỏ hoặc container chật phải tính tới Performance Schema.

100 connection rỗi chỉ làm RSS tăng khoảng 5,8 MB (chừng 60 KB mỗi cái). Con số này **không** dùng để tính capacity: stack và buffer chỉ chiếm trang thật khi được dùng.

### 2.2 Bảng tạm nội bộ

Engine trong RAM mặc định là `TempTable`. [S2]

- Một bảng vượt `tmp_table_size` (mặc định 16 MiB) chuyển sang bảng tạm InnoDB trên đĩa.
- Tổng RAM của TempTable bị chặn bởi `temptable_max_ram`: ở 8.4 mặc định 3% bộ nhớ, tối thiểu 1 GB, tối đa 4 GB.
- `temptable_max_mmap` ở 8.4 mặc định 0 (tắt file mmap).
- `Created_tmp_disk_tables` không đếm phần tràn sang mmap.

**Đo** (đã chạy): đặt `tmp_table_size=1M` rồi `GROUP BY` 200 000 nhóm, `Created_tmp_disk_tables` = 2 trên 2 bảng tạm. Trên 8.0.46, `temptable_max_ram` và `temptable_max_mmap` đều là 1 GiB, khác 8.4.

### 2.3 Sort buffer

Câu cần sort xin sort buffer; dữ liệu lớn hơn thì sinh run và merge, đếm ở `Sort_merge_passes`. [S1]

**Đo** (đã chạy, `ORDER BY v, id DESC LIMIT 199999,1`): với 256 KB (mặc định) có 5 merge pass; với 8 MB đặt theo **session** là 0. Đó là cách dùng đúng: nâng cho đúng câu cần, không nâng toàn cục.

---

## 3. Thread và connection

Mỗi connection có một thread riêng cho xác thực và xử lý; thread được tái dùng từ thread cache. Thread pool thay thế là tính năng Enterprise. [S3]

- `max_connections` mặc định 151. Server thực tế nhận `max_connections + 1`, chỗ dư dành cho account có `CONNECTION_ADMIN`. [S3]
- **Đo** (đã chạy): đặt `max_connections=3` và giữ 3 connection: root vẫn vào được, `u1` nhận `ERROR 1040 Too many connections`.
- Thiếu file descriptor thì server tự **giảm** `max_connections`; kiểm giá trị thực sau khởi động. [S3]
- Theo dõi `Threads_created` để biết thread cache có đủ không. [S3]

So với PostgreSQL: thread nhẹ hơn process nên MySQL chịu được nhiều connection hơn, nhưng số câu lệnh **chạy đồng thời** vẫn bị giới hạn bởi CPU và I/O; pool ở ứng dụng vẫn cần ◇.

---

## 4. I/O và đường ghi

![[Database-Mastery/assets/dbm-rel-my-16-duong-ghi.svg]]

Cơ chế redo, doublewrite và commit đã nói ở REL-MY-01 và REL-MY-02; ở đây chỉ bàn nút vặn.

### 4.1 Redo capacity

`innodb_redo_log_capacity` đổi được khi đang chạy. Giảm thì flush gắt hơn để log co lại; tăng thì flush nhẹ hơn. [S4] Đã chạy: `SET GLOBAL ... = 200M` cho `Innodb_redo_log_resize_status = OK`, capacity 209715200. Lớn hơn đổi lại recovery có thể lâu hơn ◇.

### 4.2 `innodb_dedicated_server`

Bật lúc khởi động, tự đặt [S5]:

| Bộ nhớ phát hiện | Buffer pool |
|---|---|
| dưới 1 GB | 128 MB |
| 1–4 GB | 50% |
| trên 4 GB | 75% |

Redo capacity = (số CPU logic / 2) GB, tối đa 16 GB. Ở 8.4 nó không còn đặt `innodb_flush_method`. Chỉ dùng cho máy dành riêng; biến đặt tường minh thắng giá trị tự động. [S5]

---

## 5. Default đổi từ 8.0 sang 8.4

| Biến | 8.0 | 8.4 | Lab 8.0.46 |
|---|---|---|---|
| `innodb_io_capacity` | 200 | **10000** | 200 |
| `innodb_flush_method` (Linux) | `fsync` | `O_DIRECT` nếu có | `fsync` |
| `innodb_log_buffer_size` | 16 MiB | 64 MiB | 16 MiB |
| `innodb_adaptive_hash_index` | ON | **OFF** | ON |
| `innodb_change_buffering` | all | **none** | all |
| `innodb_numa_interleave` | OFF | ON | |
| `temptable_max_mmap` | 1 GiB | tắt | 1 GiB |
| `innodb_purge_threads` | 4 | 1 nếu ≤ 16 CPU | |

[S6] Ngoài ra `innodb_buffer_pool_instances`, số I/O thread và parallel read thread được tính theo kích thước pool và CPU. [S6]

---

## 6. Những vấn đề hóc búa

### 6.1 `mysqld` bị OOM killer giết

**Hiện tượng.** Instance ổn nhiều tuần rồi bị giết lúc cao điểm.

**Nguyên nhân.** Buffer pool đặt sát RAM, trong khi tầng 2 và 3 tăng theo tải (mục 2).

**Cách hệ thống xử lý và giới hạn.** Không có trần tổng kiểu một biến duy nhất ◇. 8.0 có các biến giới hạn bộ nhớ theo connection ◇, chưa kiểm trong bài này.

**Phát hiện.** `memory_summary_global_by_event_name` sắp giảm dần; `sys.memory_global_total`; so với RSS của process.

**Xử lý.** Bắt đầu buffer pool ở mức thấp của khoảng khuyến nghị khi connection nhiều; giới hạn pool ứng dụng; trong container đặt theo giới hạn **cgroup** chứ không theo RAM máy.

> [!question]- Hiểu lầm: "buffer pool 75% là luôn an toàn"
> Chỉ đúng khi 25% còn lại đủ cho mọi thứ khác; máy 4 GB thì rất chật.

> [!question]- Tự kiểm: RSS cao hơn tổng Performance Schema, vì sao?
> Không phải cấp phát nào cũng được instrument, và allocator giữ lại bộ nhớ đã trả ◇.

### 6.2 Tăng buffer "cho nhanh" lại chậm hơn

**Hiện tượng.** Đặt `sort_buffer_size=256M`, `join_buffer_size=256M` toàn cục; bộ nhớ phình, throughput không tăng.

**Nguyên nhân.** Buffer cấp theo câu lệnh và theo connection; 200 câu sort đồng thời là 200 buffer.

**Phát hiện.** `Sort_merge_passes` trên `Sort_rows`; digest nào sinh nhiều merge pass nhất trong `events_statements_summary_by_digest` (`SUM_SORT_MERGE_PASSES`).

**Xử lý.** Giữ default toàn cục; đặt theo session hoặc bằng hint `/*+ SET_VAR(sort_buffer_size=8M) */` cho câu cần; tốt hơn nữa là index để khỏi sort.

> [!question]- Tự kiểm: `Sort_merge_passes` tăng nhưng rất chậm, có cần hành động?
> Xét tỉ lệ và thời gian thật; vài pass hiếm không đáng đổi cấu hình.

### 6.3 Bảng tạm tràn đĩa

**Hiện tượng.** I/O ghi tăng khi chạy báo cáo, dù báo cáo chỉ đọc.

**Nguyên nhân.** Bảng tạm vượt `tmp_table_size` hoặc tổng vượt `temptable_max_ram`; on-disk dùng InnoDB trong session temporary tablespace. [S2]

**Giới hạn.** Nâng `tmp_table_size` nhân rủi ro với số câu đồng thời.

**Phát hiện.** `Created_tmp_disk_tables`; `memory/temptable/physical_disk`; cột `SUM_CREATED_TMP_DISK_TABLES` theo digest.

**Xử lý.** Giảm độ rộng hàng trước khi group/sort, thêm index theo cột group, rồi mới nâng theo session.

> [!question]- Tự kiểm: `tmp_table_size=1G`, `temptable_max_ram=1G`, hai câu cùng tạo bảng 800 MB?
> Câu sau đụng trần toàn cục và chuyển xuống đĩa. [S2]

### 6.4 Bão connection

**Hiện tượng.** DB chậm, ứng dụng mở thêm connection, DB chậm hơn, cuối cùng lỗi 1040.

**Nguyên nhân.** Một thread mỗi connection; thêm thread chạy đồng thời chỉ thêm tranh chấp CPU, khoá và bộ nhớ.

**Cách hệ thống xử lý và giới hạn.** `max_connections` từ chối; Community không có hàng đợi thread. [S3]

**Phát hiện.** `Threads_running` so với số CPU; `Connection_errors_max_connections`.

**Xử lý.** Giới hạn pool ở ứng dụng theo tổng số instance ứng dụng; dùng proxy ghép connection (REL-MY-11); chuẩn bị administrative interface hoặc account có `CONNECTION_ADMIN` để vào khi sự cố. [S3]

> [!question]- Tự kiểm: cấp `CONNECTION_ADMIN` cho account ứng dụng được không?
> Đừng: ứng dụng sẽ chiếm luôn chỗ cấp cứu.

### 6.5 Ghi giật theo chu kỳ

**Hiện tượng.** Latency commit đều rồi thỉnh thoảng vọt lên vài giây.

**Nguyên nhân.** Redo gần đầy, InnoDB buộc flush gấp để đẩy checkpoint; hoặc `innodb_io_capacity` thấp hơn nhiều khả năng đĩa nên dirty page dồn lại ◇.

**Cách hệ thống xử lý và giới hạn.** Flush thích nghi theo mức đầy của redo [S4]; không tạo thêm được băng thông đĩa.

**Phát hiện.** `SHOW ENGINE INNODB STATUS` mục LOG: khoảng cách giữa log sequence number và checkpoint so với capacity; `Innodb_buffer_pool_pages_dirty`; `Innodb_log_waits`.

**Xử lý.** Tăng redo capacity; đặt `innodb_io_capacity` theo IOPS **đo được** của đĩa. Default 10000 của 8.4 có thể quá cao cho volume đám mây nhỏ ◇.

> [!question]- Tự kiểm: tắt doublewrite để hết giật?
> Đổi độ an toàn trước torn page lấy hiệu năng (REL-MY-01); hiếm khi đáng.

### 6.6 Nâng cấp xong hiệu năng đổi mà "không đổi cấu hình"

**Hiện tượng.** Lên 8.4, một số truy vấn hoặc mẫu ghi chậm hơn.

**Nguyên nhân.** File cấu hình không ghi tường minh nên nhận default mới (mục 5): AHI tắt, change buffer tắt, `O_DIRECT`.

**Phát hiện.** Xuất `performance_schema.global_variables` trước và sau rồi diff; bảng `variables_info` cho biết nguồn của từng giá trị ◇.

**Xử lý.** Thử tải thật trên 8.4; nếu cần thì ghim giá trị cũ tường minh, kèm lý do và ngày xem lại (REL-MY-17).

> [!question]- Tự kiểm: biến nào ảnh hưởng nhiều tới bảng có nhiều secondary index ghi ngẫu nhiên?
> `innodb_change_buffering`: 8.4 không còn hoãn cập nhật index phụ theo mặc định.

---

## 7. Cách làm một cấu hình khởi đầu

1. Ghi ra ngân sách: RAM tổng (hoặc cgroup) trừ OS, trừ connection tối đa nhân ước lượng, trừ Performance Schema; phần còn lại cho buffer pool.
2. Đo đĩa để chọn `innodb_io_capacity`.
3. Chọn độ bền (`innodb_flush_log_at_trx_commit`, `sync_binlog`; xem REL-MY-02) theo RPO, không theo benchmark.
4. Redo capacity đủ chứa lượng ghi của một khoảng cao điểm; đo bằng tốc độ tăng `Innodb_os_log_written`.
5. Chỉ ghi vào file những biến đã quyết định; mỗi dòng có lý do.
6. Dùng `SET PERSIST` thì nhớ nó thắng file cấu hình qua restart; rà `performance_schema.persisted_variables` ◇.

---

## 8. Lab tự chạy

> [!info] Đã chạy thật
> MySQL 8.0.46, 2026-12-24.

```sql
SHOW VARIABLES WHERE variable_name IN ('tmp_table_size','temptable_max_ram','sort_buffer_size','max_connections');
SELECT event_name, FORMAT_BYTES(current_number_of_bytes_used)
  FROM performance_schema.memory_summary_global_by_event_name
  ORDER BY current_number_of_bytes_used DESC LIMIT 6;
FLUSH STATUS;
-- chạy một câu ORDER BY lớn, rồi:
SHOW SESSION STATUS LIKE 'Sort_merge_passes';
SET SESSION sort_buffer_size = 8*1024*1024;   -- chạy lại
SET GLOBAL innodb_redo_log_capacity = 200*1024*1024;
SHOW GLOBAL STATUS LIKE 'Innodb_redo_log%';
```

---

## 9. Checklist

- [ ] Ngân sách bộ nhớ có cả ba tầng; có dư cho OS.
- [ ] Không nâng buffer theo câu lệnh ở mức global.
- [ ] Pool ứng dụng cộng lại nhỏ hơn `max_connections`.
- [ ] Có đường vào cấp cứu.
- [ ] `innodb_io_capacity` và redo capacity dựa trên đo.
- [ ] Diff biến trước khi nâng cấp.

---

## 🔗 Đọc liên quan

- [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Phân tầng bộ nhớ, sort buffer, buffer pool 50–75% | S1 |
| TempTable | S2 |
| Connection, thread cache, `max_connections` | S3 |
| Redo capacity | S4 |
| Dedicated server | S5 |
| Default 8.4 | S6 |

- **S1** https://dev.mysql.com/doc/refman/8.4/en/memory-use.html
- **S2** https://dev.mysql.com/doc/refman/8.4/en/internal-temporary-tables.html
- **S3** https://dev.mysql.com/doc/refman/8.4/en/connection-interfaces.html
- **S4** https://dev.mysql.com/doc/refman/8.4/en/innodb-redo-log.html
- **S5** https://dev.mysql.com/doc/refman/8.4/en/innodb-dedicated-server.html
- **S6** https://dev.mysql.com/doc/refman/8.4/en/mysql-nutshell.html

> Lưu ý trung thực: (1) Chỉ chạy 8.0.46, instance gần rỗng; số bộ nhớ không đại diện cho production. (2) ◇ chưa kiểm chứng: biến giới hạn bộ nhớ connection; allocator; recovery theo kích thước redo; nguyên nhân ghi giật do `io_capacity`; so sánh PostgreSQL; `variables_info`, `persisted_variables`. (3) Trang S1 không nêu join buffer; mô tả join buffer dựa trên kiến thức nền ◇. Các biến đếm theo digest là tên cột của bảng Performance Schema đã dùng trong REL-MY-10, không mở lại nguồn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-10-MySQL-Chan-Doan-Performance-Schema-Sys-Slow-Log-Wait|REL-MY-10 Chẩn đoán: performance_schema, sys, slow log và phân tích wait]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-07-Oracle-Chan-Doan-Hieu-Nang-AWR-ASH-ADDM|REL-ORA-07 Oracle: chẩn đoán hiệu năng với wait event, AWR, ASH, ADDM]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
