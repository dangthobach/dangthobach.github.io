---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, oracle, relational, sga, pga, buffer-cache, redo, undo, data-block, itl, multitenant, learning]
aliases: [Oracle architecture, Oracle instance, Oracle SGA PGA, Oracle background process, Oracle data block, Oracle ITL, Oracle CDB PDB]
---

# REL-ORA-01 — Oracle: kiến trúc instance và database

> **Bài này dành cho ai?** Bạn vững PostgreSQL và JDBC, nay phải làm việc với Oracle (vận hành, tối ưu, hoặc chuyển dữ liệu ra khỏi nó) và muốn biết bên trong thật sự có gì: bộ nhớ chia thế nào, tiến trình nào ghi file nào, một block 8 KB chứa những gì, và `COMMIT` trả về nghĩa là điều gì đã nằm trên đĩa.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational (bản đồ các họ: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Đây là bài mở đầu của track Oracle; ba bài sau (read consistency và undo; redo, khoá và optimizer; RAC, Data Guard, partitioning và migration) dựng trên các khái niệm ở đây.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Instance" và "database" trong Oracle khác nhau thế nào, và vì sao một bên có thể tồn tại không cần bên kia?
> 2. `COMMIT` trả về thành công thì **chính xác** cái gì đã nằm trên đĩa? Data block đã được ghi chưa?
> 3. Vì sao data file trên đĩa có thể chứa dữ liệu **chưa commit**, và điều đó không phá vỡ tính đúng?
> 4. Oracle khoá một triệu hàng mà không tốn byte nào cho lock manager. Thông tin khoá nằm ở đâu?
> 5. `DELETE` hết bảng rồi `SELECT COUNT(*)` vẫn chậm như cũ. Vì sao?
> 6. Trong kiến trúc multitenant, PDB có redo log riêng không? Có SGA riêng không?

> [!summary] TL;DR (8 dòng)
> 1. **Instance** = SGA (bộ nhớ dùng chung) + background process + server process. **Database** = các file trên đĩa. Instance mount database; hai thứ tách rời.
> 2. Mỗi kết nối (dedicated server) có một **server process** với **PGA** riêng. Thay đổi dữ liệu diễn ra trên bản sao block trong **buffer cache**, không ghi thẳng ra đĩa.
> 3. Mọi thay đổi sinh **redo**; `COMMIT` chỉ chờ **LGWR** ghi redo xuống online redo log. **DBWn** ghi data block sau, theo lô, không liên quan tới thời điểm commit.
> 4. Ảnh cũ của dữ liệu được ghi vào **undo segment**, nằm trong data file như mọi block khác và cũng được redo bảo vệ.
> 5. Mỗi data block có **ITL** trong header; mỗi hàng có một lock byte trỏ vào ITL; ITL trỏ sang transaction table trong undo segment. **Row lock nằm trong block**, không có bảng lock trong RAM.
> 6. `PCTFREE` (mặc định 10) giữ chỗ cho hàng dài ra; thiếu chỗ thì hàng bị **migrate** và mỗi lần đọc qua index tốn thêm một block.
> 7. **High water mark** chỉ tiến, không lùi khi `DELETE`; full scan đọc tới HWM.
> 8. Từ 21c chỉ còn kiến trúc **CDB/PDB**: một instance, một bộ redo log và control file cho cả CDB; mỗi PDB có data file và data dictionary riêng.

---

## 0. Ẩn dụ: xưởng in có phòng soạn bản và sổ giao ca

Hình dung một xưởng in. Kho giấy thành phẩm (data files) rất lớn và chậm lấy. Thợ không sửa thẳng trong kho mà mang bản ra **bàn soạn chung** (buffer cache), sửa ở đó. Mỗi lần sửa, thợ ghi một dòng vào **sổ giao ca** (redo log): sửa trang nào, từ gì thành gì. Trước khi sửa, thợ còn chép **bản cũ** vào một ngăn riêng (undo) để ai đang đọc dở vẫn xem được bản trước khi sửa, và để huỷ được nếu khách đổi ý.

| Ở xưởng in | Trong Oracle |
|---|---|
| Bàn soạn chung, ai cũng thấy | SGA: buffer cache, shared pool, redo log buffer |
| Bàn làm việc riêng của từng thợ | PGA của server process |
| Sổ giao ca, chỉ ghi nối đuôi | Online redo log, do LGWR ghi |
| Khách ký nhận khi dòng sổ đã khô mực | `COMMIT` trả về khi redo đã lên đĩa |
| Người cất bản đã sửa vào kho, làm dần | DBWn |
| Người ghi "đã cất tới dòng sổ thứ mấy" | CKPT |
| Ngăn giữ bản cũ | Undo segment |
| Tem dán ngay trên trang: "ai đang sửa dòng nào" | ITL và lock byte trong data block |

---

## 1. Oracle hôm nay: phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Oracle AI Database 26ai** là bản Long Term Support hiện hành. Bảng Lifetime Support của Oracle ghi GA tháng 10/2025, Premier Support tới tháng 12/2031. [O13] Bản on-premises cho Linux x86-64 phát hành ngày 27/01/2026 với số phiên bản **23.26.1**, đi cùng Release Update quý của tháng 1/2026. [O14]
> - **19c** vẫn là bản Long Term Support đang được dùng rất rộng: Premier Support tới tháng 12/2029, Extended Support tới tháng 12/2032. **21c** là Innovation Release, Premier Support tới tháng 7/2027 và không có Extended Support. [O13]
> - Bảng Lifetime Support bản tôi đọc **không còn dòng 23ai**; số phiên bản 23.26.x cho thấy 26ai tiếp nối dòng mã 23. Tôi không mở được tài liệu nào nói rõ thủ tục chuyển từ 23ai sang 26ai nên không khẳng định gì thêm.
> - **Oracle AI Database 26ai Free** là bản miễn phí để học: giới hạn 2 CPU cho foreground process, 2 GB RAM (SGA + PGA) và 12 GB dữ liệu người dùng; có container image `container-registry.oracle.com/database/free`. [O15]
> - Bài này bám theo bộ tài liệu *Database Concepts* của 26ai. Các cơ chế cốt lõi (SGA/PGA, redo, undo, cấu trúc block) có từ nhiều thế hệ trước và đúng cho 19c; chỗ nào đổi theo phiên bản sẽ ghi rõ.

---

## 2. Instance và database: hai thứ khác nhau

![[Database-Mastery/assets/dbm-rel-ora-01-instance-va-database.svg]]

Tài liệu Oracle định nghĩa rất gọn: **database** là tập file trên đĩa do lệnh `CREATE DATABASE` tạo ra; **instance** là tập cấu trúc bộ nhớ (SGA) cùng các background process quản lý những file đó. Một instance có thể chạy mà chưa có database (trạng thái `NOMOUNT`), và database có thể nằm yên trên đĩa không có instance nào. [O5]

Khởi động đi qua ba nấc, mỗi nấc đọc thêm một loại file [O5]:

| Nấc | Đọc gì | Làm gì |
|---|---|---|
| `NOMOUNT` | Parameter file (SPFILE hoặc PFILE) | Cấp phát SGA, khởi động background process |
| `MOUNT` | Control file (theo `CONTROL_FILES`) | Biết vị trí data file và online redo log; chưa mở |
| `OPEN` | Data file, online redo log | Lấy undo tablespace, mở cho người dùng; nếu lần tắt trước không sạch thì chạy instance recovery |

So với PostgreSQL: "instance" tương ứng với một cụm postmaster + shared memory, "database" của Oracle gần với cả *data directory*. Khác biệt lớn là Oracle tách ba loại file với ba vai trò rõ rệt (data file, online redo log, control file), còn PostgreSQL gom vào cây thư mục `base/`, `pg_wal/`, `global/pg_control`. ◇

### 2.1 Các file của database

- **Data file.** Chứa mọi segment: bảng, index, và cả **undo**. Header mỗi file có *checkpoint SCN*; mỗi file có số tuyệt đối (duy nhất trong database) và số tương đối (duy nhất trong tablespace). [O4]
- **Online redo log.** Ít nhất hai file (group) được cấp phát trước, ghi **xoay vòng**. Tại một thời điểm chỉ một group là *current*. Khi đầy thì **log switch** sang group kế, và group mới nhận một *log sequence number* mới. Mỗi group có thể có nhiều *member* giống hệt nhau trên các đĩa khác nhau (multiplexing); LGWR ghi đồng thời mọi member của group hiện hành. [O4]
- **Control file.** File nhị phân nhỏ ghi tên database, DBID, danh sách data file và redo log, thông tin checkpoint, bản ghi backup của RMAN. Phải ghi được suốt lúc database mở. [O4]
- **Archived redo log.** Bản sao của redo log group đã đầy, do ARCn chép ra, chỉ có khi chạy `ARCHIVELOG` mode. Nó không thuộc database theo nghĩa hẹp nhưng là điều kiện để phục hồi tới một thời điểm và để nuôi standby. [O4]

Quy tắc tái sử dụng redo log group quyết định nhiều sự cố vận hành: ở `NOARCHIVELOG`, một group đã đầy chỉ được ghi đè sau khi các thay đổi trong đó đã được checkpoint xuống data file; ở `ARCHIVELOG` còn phải thêm điều kiện **đã archive xong**. [O4] Nếu LGWR quay lại một group chưa thoả điều kiện, mọi session ghi đều đứng chờ.

---

## 3. Bộ nhớ: SGA và PGA

### 3.1 SGA: bộ nhớ dùng chung

| Thành phần | Chứa gì | Điểm cần nhớ | Nguồn |
|---|---|---|---|
| **Database buffer cache** | Bản sao các block đọc từ data file (data, index, undo) | Buffer ở một trong ba trạng thái: *unused*, *clean*, *dirty*; và đang *pinned* hoặc *free* | [O1] |
| **Shared pool** | *Library cache* (shared SQL area: câu lệnh đã parse và execution plan), *data dictionary cache*, *server result cache*, *reserved pool* | Tìm thấy cursor dùng lại được = **soft parse**; không thấy, phải dựng mới = **hard parse** | [O1] |
| **Redo log buffer** | Redo entry chưa xuống đĩa | Bộ đệm vòng, kích thước theo `LOG_BUFFER` | [O1] |
| **Large pool** | Cấp phát lớn: buffer của parallel execution, RMAN, hàng đợi của shared server | Tuỳ chọn, không có LRU | [O1][O2] |
| **Fixed SGA, Java pool, In-Memory area** | Dữ liệu nội bộ; JVM; column store trong RAM | In-Memory area là tuỳ chọn | [O1] |

**Buffer cache thay thế buffer theo LRU có điều chỉnh.** Danh sách có *đầu nóng* và *đầu lạnh*; mỗi buffer có *touch count*, và để một cụm truy cập dồn dập không thổi phồng độ nóng, bộ đếm chỉ tăng tối đa một lần trong ba giây. [O1] Có ba pool: *default*, *keep*, *recycle*; tài liệu nói rõ keep pool **không** dùng thuật toán riêng nào, tên gọi chỉ là quy ước để bạn gán các object muốn tách vùng nhớ. [O1]

Một block có thể có **nhiều bản** trong buffer cache cùng lúc: một bản *current* (trạng thái mới nhất, bản duy nhất được phép sửa) và các bản *consistent read clone* dựng lại cho những câu truy vấn cần ảnh cũ hơn. [O8] Đây là điểm khác căn bản với PostgreSQL, nơi mỗi page chỉ có một bản trong `shared_buffers` và các phiên bản cũ của hàng nằm ngay trong page. ◇ Bài REL-ORA-02 của track này đào sâu cơ chế dựng CR clone.

### 3.2 PGA: bộ nhớ riêng của từng tiến trình

PGA thuộc về đúng một server process hoặc background process và không bao giờ nằm trong SGA. Nó chứa [O1]:

- **Private SQL area:** trạng thái của từng cursor đang mở (giá trị bind, vị trí fetch).
- **SQL work area:** vùng làm việc cho sort, hash join, bitmap merge. Khi dữ liệu không vừa work area, phần dư tràn xuống **temporary segment** trong temporary tablespace. [O3]

Với *dedicated server* (mặc định), bộ nhớ phiên (UGA) nằm trong PGA; với *shared server*, một dispatcher nhận yêu cầu từ nhiều client, xếp vào hàng đợi trong large pool, và các shared server process thay nhau xử lý, nên bộ nhớ phiên phải nằm ở vùng dùng chung. [O1][O2]

`PGA_AGGREGATE_TARGET` là **mục tiêu**, không phải trần. Trần thật là `PGA_AGGREGATE_LIMIT`: khi không dùng `MEMORY_TARGET`, mặc định bằng 200% của `PGA_AGGREGATE_TARGET`, và không dưới 2 GB hay 3 MB × `PROCESSES`. Vượt trần thì Oracle **huỷ call** của các session đang dùng nhiều bộ nhớ không điều chỉnh được nhất; nếu vẫn vượt thì kết thúc luôn các session đó. [O11]

So với PostgreSQL: `work_mem` áp cho **từng node** sort/hash của **từng** backend và không có tổng trần; Oracle quản lý work area theo một mục tiêu tổng của cả instance và tự chia. ◇ Hệ quả thực tế: trên Oracle ít khi phải chỉnh bộ nhớ sort cho từng câu, nhưng một hệ thống quá nhiều session vẫn có thể đẩy work area của mỗi session xuống rất nhỏ.

---

## 4. Tiến trình

### 4.1 Server process

Ở chế độ dedicated, mỗi kết nối có một server process riêng (20 client là 20 process trên Linux). [O2] Server process làm **gần như mọi việc** của một câu lệnh: parse, đọc block từ data file vào buffer cache khi cache miss, sửa buffer, sinh redo vào redo log buffer. Nó **không** ghi data file và không ghi redo log file; hai việc đó thuộc về DBWn và LGWR. Mặc định Oracle chạy ở *process mode*; đặt `THREADED_EXECUTION = TRUE` thì nhiều tiến trình nền chạy dưới dạng thread. [O2]

Mô hình này giống PostgreSQL (một backend process cho mỗi kết nối) nên các bài học về connection pool áp dụng y nguyên: process đắt, đừng mở hàng nghìn kết nối.

### 4.2 Background process

| Process | Việc làm | Không làm | Nguồn |
|---|---|---|---|
| **DBWn** (database writer) | Ghi buffer bẩn xuống data file, khi server process quét quá ngưỡng mà không thấy buffer sạch, hoặc định kỳ để đẩy checkpoint tiến lên | Không ghi theo từng commit | [O2] |
| **LGWR** (log writer) | Ghi redo log buffer xuống online redo log, đồng bộ | Không ghi data block | [O2] |
| **CKPT** | Cập nhật control file và header data file với vị trí checkpoint; ra hiệu cho DBWn | Không tự ghi data block hay redo | [O2] |
| **SMON** | Instance recovery lúc mở; dọn temporary segment thừa | | [O2] |
| **PMON** (cùng CLMN, CLnn) | Phát hiện process chết, dọn tài nguyên, nhả lock của nó | | [O2] |
| **ARCn** | Chép redo log group đã đầy thành archived redo log sau log switch | Chỉ tồn tại ở `ARCHIVELOG` mode | [O2] |
| **LREG** | Đăng ký instance với listener (trước 12c là việc của PMON) | | [O2] |
| **MMON, MMNL** | Chụp AWR snapshot; ghi ASH từ SGA xuống đĩa | | [O2] |

**LGWR ghi khi nào.** Tài liệu liệt kê năm điều kiện: có commit; có log switch; đã ba giây kể từ lần ghi trước; redo log buffer đầy một phần ba hoặc chứa 1 MB; và khi DBWn cần ghi một buffer mà redo của nó chưa lên đĩa. [O2] Hệ quả: redo của một transaction lớn **đã được ghi dần** từ lâu trước khi bạn gõ `COMMIT`, nên thời gian commit không tăng theo kích thước transaction. [O6]

**Write-ahead.** Trước khi DBWn ghi một buffer bẩn, mọi redo mô tả thay đổi trên buffer đó phải ở trên đĩa; nếu chưa, DBWn báo LGWR và chờ. [O2] Đây đúng là nguyên tắc WAL của PostgreSQL.

**Checkpoint.** Vị trí checkpoint là điểm trong luồng redo mà từ đó instance recovery phải bắt đầu, xác định bởi **buffer bẩn cũ nhất**. *Incremental checkpoint*: DBWn kiểm tra ít nhất ba giây một lần, và khi nó ghi buffer bẩn thì vị trí checkpoint tiến lên; CKPT ghi vị trí đó vào control file nhưng không vào header data file. *Thread checkpoint* đầy đủ xảy ra khi shutdown sạch, `ALTER SYSTEM CHECKPOINT`, log switch. [O5]

---

## 5. Lưu trữ logic: từ tablespace xuống tới hàng

```
 tablespace ─┬─ segment (một bảng, một index, một partition, một undo segment…)
             │     └─ extent (dãy block liền nhau trong MỘT data file)
             │            └─ data block (mặc định 8 KB trên phần lớn nền tảng)
             │                   └─ row piece
             └─ data file(s)
```

- **Data block** là đơn vị I/O nhỏ nhất. Kích thước đặt bằng `DB_BLOCK_SIZE` lúc tạo database và không đổi được nếu không tạo lại. Tài liệu chỉ nói kích thước chuẩn là 4 KB hoặc 8 KB tuỳ hệ điều hành; con số 8 KB trong bài là giá trị thường gặp. ◇ [O3]
- **Extent** là dãy block liền nhau, luôn nằm trọn trong một data file. **Segment** là tập extent của một object. Extent đã cấp cho segment **không** tự trả về tablespace; chỉ trả khi drop, truncate, shrink, move hoặc rebuild. [O3]
- Tablespace mặc định là *locally managed* (bitmap trong header data file theo dõi extent trống) với *ASSM* (bitmap theo dõi mức đầy của từng block, thay cho free list). Với ASSM chỉ còn `PCTFREE` có tác dụng; `PCTUSED` và `FREELISTS` bị bỏ qua. [O3]
- Từ 26ai, `SYSTEM`, `SYSAUX` và `USERS` được tạo dạng *bigfile* (một file rất lớn cho một tablespace) theo mặc định; database nâng cấp lên giữ nguyên kiểu cũ. [O3]

### 5.1 Giải phẫu một data block

![[Database-Mastery/assets/dbm-rel-ora-01-data-block-itl.svg]]

Từ trên xuống [O3]:

1. **Block header** cùng *table directory* và *row directory* tạo thành phần *overhead*, trung bình 84 tới 107 byte.
2. Trong header có danh sách **transaction entry**, chính là **ITL (interested transaction list)**. Mỗi entry khoảng 23 byte. Số entry cấp sẵn là `INITRANS` (mặc định 1 cho bảng, 2 cho index); cần thêm thì lấy từ free space của block, tối đa 255 entry nếu còn chỗ (`MAXTRANS` đã bị loại bỏ, đặt gì cũng thành 255). [O3][O9]
3. **Row directory**: mỗi hàng một slot trỏ tới vị trí bắt đầu của hàng. Khi hàng bị dời **trong** block, chỉ con trỏ đổi, *rowid* giữ nguyên. Chỗ của directory **không được thu hồi** sau khi xoá hàng, chỉ được dùng lại khi có hàng mới.
4. **Free space** ở giữa; **row data** xếp từ đáy lên.

**Rowid** không được lưu trong hàng mà suy ra từ vị trí: `OOOOOO.FFF.BBBBBB.RRR` = data object number, số file tương đối, số block, số slot trong row directory, mã hoá base64. [O3] Index của Oracle lưu rowid này, giống `ctid` của PostgreSQL về vai trò. Khác biệt: `ctid` đổi mỗi lần `UPDATE` tạo tuple mới, còn rowid của Oracle **ổn định** qua update thường, kể cả khi hàng bị migrate (mục 7.4). ◇

**Định dạng hàng.** Hàng là bản ghi độ dài thay đổi, gồm một hoặc nhiều *row piece*; mỗi row piece có row header (tối thiểu 3 byte khi hàng nằm trọn một block) và dữ liệu cột, mỗi cột kèm độ dài. Một row piece chứa tối đa 255 cột; bảng 1000 cột cần 4 row piece nối nhau. [O3]

### 5.2 Row lock nằm trong block

Tài liệu nói thẳng: thông tin khoá hàng được lưu **trong data block chứa hàng đó**, không ở một lock manager riêng; mỗi hàng bị sửa trỏ tới một bản sao transaction ID nằm trong block header. [O8] Chi tiết nhìn thấy khi dump block (◇ theo quan sát block dump và sách *Oracle Core*, tài liệu chính thức không mô tả tới mức trường):

- Mỗi entry ITL có `Xid` (undo segment number . slot . sequence), `Uba` (địa chỉ undo record mới nhất của transaction trên block này), `Flag` (trạng thái commit), `Lck` (số hàng đang khoá) và `Scn`.
- Row header có một **lock byte**: số thứ tự của entry ITL đang giữ hàng, hoặc 0.

`Xid` gồm ba phần undo segment number, slot, sequence là điều tài liệu xác nhận (`XIDUSN`, `XIDSLOT`, `XIDSQN` trong `V$TRANSACTION`). [O6] Entry ITL trỏ tới **transaction table** trong header của undo segment; đó là nơi duy nhất ghi dứt khoát transaction đang chạy hay đã commit, với commit SCN nào. [O8][O6]

Ba hệ quả kiến trúc:

- **Chi phí khoá không phụ thuộc số hàng.** Khoá 10 hàng hay 10 triệu hàng đều không cấp phát thêm cấu trúc nào trong RAM, nên Oracle **không bao giờ lock escalation**. [O8]
- **Nhả khoá không cần quay lại từng block.** Commit chỉ đổi trạng thái slot trong transaction table. Block có thể vẫn mang lock byte cũ; ai tới sau sẽ tra transaction table, thấy đã commit, rồi dọn giúp. [O8][O6]
- **Chờ khoá cần một cơ chế khác.** Vì block không có hàng đợi, session bị chặn chờ trên một *enqueue* kiểu TX của transaction đang giữ hàng (bài REL-ORA-03).

PostgreSQL cũng ghi khoá hàng vào chính tuple (`xmax` và các bit infomask) chứ không vào bảng lock trong RAM, nên ở điểm này hai hệ giống nhau hơn người ta tưởng. ◇ Khác ở chỗ Oracle gom thông tin transaction về **một danh sách ở đầu block** với số chỗ có hạn, sinh ra vấn đề thiếu slot ITL (mục 7.3).

### 5.3 Undo segment

Undo nằm **trong database**, trong undo tablespace, dưới dạng block được đọc/ghi qua buffer cache như data block. Mỗi transaction gắn với một undo segment và một slot trong transaction table của segment đó. Extent của undo segment nối thành **vòng**; transaction ghi vào extent hiện tại và chỉ cấp extent mới khi extent kế tiếp còn chứa dữ liệu của transaction đang chạy. [O3] Thay đổi trên undo block **cũng sinh redo**, nên undo của object thường trực luôn phục hồi được. [O4]

Undo phục vụ bốn việc: rollback, phục hồi transaction chết, read consistency, và một số thao tác Flashback. [O3]

---

## 6. Đường đi của một câu lệnh

### 6.1 `SELECT`

1. **Parse.** Kiểm tra cú pháp, ngữ nghĩa, rồi *shared pool check*: tìm một shared SQL area dùng lại được. Thấy thì soft parse; không thì hard parse, tức chạy optimizer và sinh *row source*. [O7][O1]
2. **Execute.** Chạy cây row source. Với mỗi block cần đọc: nếu có trong buffer cache thì dùng, nếu không server process đọc từ data file. Nếu block đã bị thay đổi sau thời điểm ảnh chụp của câu truy vấn, Oracle chép block sang buffer mới và áp undo ngược lại cho tới khi ra ảnh nhất quán (CR clone). [O8]
3. **Fetch.** Trả hàng theo lô cho client. [O7]

Câu `SELECT` thường **không lấy row lock nào** và không bao giờ đọc dữ liệu chưa commit của transaction khác. [O8]

### 6.2 `UPDATE` rồi `COMMIT`

![[Database-Mastery/assets/dbm-rel-ora-01-duong-di-update-commit.svg]]

1. Parse như trên. Phần tìm hàng của `UPDATE` là một truy vấn nhất quán theo thời điểm câu lệnh bắt đầu.
2. Ở câu DML đầu tiên, transaction được gán vào một undo segment và nhận một slot trong transaction table; lúc đó nó mới có transaction ID. [O6]
3. Với mỗi hàng: lấy block ở *current mode*; sinh redo record. Một redo record là nhóm *change vector*, mỗi vector mô tả thay đổi trên **một** block; ví dụ của tài liệu cho một lệnh update lương gồm vector cho data block của bảng, cho undo block, và cho transaction table của undo segment. [O4]
4. Áp thay đổi vào các buffer: ghi ảnh cũ vào undo block, sửa hàng, cập nhật entry ITL và lock byte. Các buffer thành dirty. (◇ Thứ tự "sinh change vector trước, chép vào redo log buffer, rồi mới áp vào buffer" là theo *Oracle Core*; tài liệu chính thức chỉ bảo đảm nguyên tắc write-ahead.)
5. `COMMIT`: sinh SCN cho commit và ghi vào transaction table, đánh dấu transaction đã commit. [O6]
6. LGWR ghi phần redo còn lại cùng commit record xuống online redo log. **Việc ghi commit record này là sự kiện duy nhất làm transaction thành commit.** [O2][O6] Xong, session mới nhận lại quyền điều khiển (mặc định `COMMIT WRITE WAIT IMMEDIATE`). [O10]
7. Nhả khoá, xoá savepoint, và *commit cleanout*: nếu các block vừa sửa còn trong buffer cache và không ai khác đang sửa, Oracle xoá thông tin khoá khỏi ITL của chúng. [O6]
8. Vào một lúc khác, DBWn ghi các buffer bẩn xuống data file.

`ROLLBACK` đi ngược: đọc undo record theo thứ tự ngược và áp lại ảnh cũ, nên thời gian rollback **tỷ lệ với lượng dữ liệu đã sửa**, trái với commit. [O6] PostgreSQL thì ngược lại: abort gần như tức thời (chỉ đánh dấu trong commit log), cái giá trả sau bằng VACUUM. ◇

### 6.3 Instance recovery

Sau khi instance chết, lần mở kế tiếp SMON tự chạy hai pha [O5]:

1. **Roll forward (cache recovery):** áp lại toàn bộ redo từ vị trí checkpoint. Vì undo cũng được redo bảo vệ, pha này dựng lại luôn undo segment. Kết quả có thể chứa cả thay đổi **chưa commit**.
2. **Roll back (transaction recovery):** dùng undo để huỷ các transaction chưa commit. Database mở cho người dùng trước khi pha này xong; một transaction mới chạm vào block còn dở có thể tự rollback phần của block đó thay vì chờ SMON.

---

## 7. Multitenant: CDB và PDB

Từ Oracle Database 21c, **container database (CDB)** là kiến trúc duy nhất được hỗ trợ; non-CDB chỉ còn ở các bản trước. [O12]

- Một CDB có đúng một *root* (`CDB$ROOT`), đúng một *seed* (`PDB$SEED`, khuôn để tạo PDB mới), và không hay nhiều **PDB** do người dùng tạo. [O12]
- **Dùng chung cả CDB:** một instance (nhiều instance nếu RAC), và một bộ file vật lý gồm control file và online redo log. [O12b] Control file gắn với CDB; PDB không có control file riêng. [O4]
- **Riêng từng PDB:** bộ data file và data dictionary đầy đủ của nó. Với ứng dụng, mỗi PDB trông như một database độc lập; ứng dụng không cần biết nó đang nối vào CDB hay PDB. [O12b]
- **Undo:** ở *local undo mode*, mỗi container có undo tablespace riêng; `UNDO_RETENTION` đặt được riêng cho từng PDB chỉ khi ở chế độ này. [O3][O16]

Điều một kỹ sư PostgreSQL nên rút ra: PDB **không** phải là một instance thu nhỏ. Nó giống một *database* trong cụm PostgreSQL ở chỗ chung bộ nhớ, chung tiến trình, chung luồng WAL/redo, nhưng cách ly mạnh hơn (dictionary riêng, có thể rút ra cắm sang CDB khác). Hệ quả vận hành: một PDB sinh redo dồn dập ảnh hưởng LGWR của **mọi** PDB cùng CDB, và log switch là chuyện của cả CDB.

---

## 8. Những vấn đề hóc búa

### 8.1 "Commit complete" nhưng data file chưa đổi; data file đổi nhưng chưa commit

**Hiện tượng.** Sau `COMMIT`, dump block trên đĩa vẫn thấy giá trị cũ. Ngược lại, một transaction dài chưa commit mà data file đã chứa giá trị mới của nó.

**Cơ chế.** Hai luồng ghi độc lập. Độ bền do redo bảo đảm: commit chỉ chờ LGWR. [O2] DBWn ghi buffer bẩn theo nhu cầu buffer sạch và tiến độ checkpoint, **không hỏi** transaction đã commit chưa. [O2] Tính đúng được phục hồi lúc recovery: roll forward đưa mọi block về trạng thái cuối theo redo, rồi roll back dùng undo huỷ phần chưa commit. [O5]

**Giới hạn còn lại.** Thời gian instance recovery tỷ lệ với lượng redo từ vị trí checkpoint tới cuối log. Checkpoint thưa thì chạy nhanh hơn lúc bình thường nhưng mở lại lâu hơn sau sự cố.

**Đo.** `V$INSTANCE_RECOVERY` cho ước lượng thời gian phục hồi và số redo block phải áp. ◇

**Thực tế.** Đừng suy luận "đã commit" từ nội dung data file, và đừng sao chép data file của database đang mở bằng công cụ hệ điều hành rồi coi là bản backup: file đó chỉ có nghĩa khi đi cùng redo.

### 8.2 `log file sync`: commit từng hàng làm LGWR thành nút cổ chai

**Hiện tượng.** Batch chèn một triệu hàng, commit sau mỗi hàng, chạy chậm gấp hàng chục lần so với commit mỗi nghìn hàng; AWR đầy `log file sync`.

**Cơ chế.** Mỗi commit, session báo LGWR ghi rồi chờ cho tới khi LGWR ghi xong và báo lại; thời gian chờ đó là `log file sync`, bao gồm cả lần ghi lẫn hai lần báo hiệu. Thời gian I/O thuần của LGWR là `log file parallel write`. [O17] Chỉ có một luồng redo cho mỗi instance, nên mọi commit xếp hàng qua cùng một điểm.

**Hệ thống tự xử lý tới đâu.** *Group commit*: các commit tới trong lúc LGWR đang ghi được gom vào lần ghi kế tiếp, một lần I/O mang nhiều commit record. [O2] Cơ chế này cứu hệ thống **nhiều session**; nó không giúp một session đơn commit tuần tự, vì session đó phải chờ từng lần ghi.

**Đo.** So `log file sync` với `log file parallel write`: hai số gần nhau thì nghẽn ở đĩa redo; `log file sync` lớn hơn nhiều thì nghẽn ở CPU hoặc ở việc đánh thức tiến trình.

**Xử lý.** (1) Commit theo đơn vị nghiệp vụ, không theo hàng; với JDBC tắt auto-commit và dùng batch. (2) Đặt redo log trên thiết bị có độ trễ ghi thấp, tách khỏi data file. (3) `COMMIT WRITE BATCH NOWAIT` trả về ngay không chờ redo lên đĩa; tài liệu cảnh báo rõ: nếu instance chết sau khi client đã nhận thông báo thành công mà redo chưa kịp ghi, transaction đó **mất**. [O10] Chỉ dùng cho dữ liệu chấp nhận mất, tương đương `synchronous_commit = off` của PostgreSQL. ◇

### 8.3 Thiếu slot ITL: chờ khoá dù không ai đụng hàng của mình

**Hiện tượng.** Hai session sửa **hai hàng khác nhau** trong cùng block, một session vẫn bị treo. Khi lặp lại ở nhiều block có thể thành deadlock mà không hề có xung đột hàng.

**Cơ chế.** Mỗi transaction sửa block cần một entry ITL riêng trong block đó. Bảng mặc định chỉ có `INITRANS 1`. [O9] Entry thứ hai trở đi lấy từ free space của block, mỗi entry khoảng 23 byte. [O3] Nếu block đã đầy (thường do `PCTFREE` thấp và hàng đã dài ra) thì không còn chỗ cho entry mới, và transaction phải chờ một transaction đang có entry trong block kết thúc.

**Giới hạn.** Entry ITL đã cấp thêm không tự co lại; `INITRANS` mới chỉ áp cho block được định dạng sau khi đổi, muốn áp cho block cũ phải tổ chức lại segment (`ALTER TABLE … MOVE`, rebuild index). ◇

**Đo.** Wait event `enq: TX - allocate ITL entry`; thống kê "ITL waits" theo segment trong `V$SEGMENT_STATISTICS`. ◇

**Xử lý.** Tăng `INITRANS` cho các bảng và index có nhiều transaction đồng thời chạm cùng block (bảng hàng đợi nhỏ, index trên cột tăng dần mà mọi insert dồn vào block lá cuối), và giữ `PCTFREE` đủ để ITL còn chỗ lớn.

### 8.4 Row migration và row chaining

**Hiện tượng.** Sau một đợt `UPDATE` làm hàng dài ra (điền các cột trước đó `NULL`), truy vấn qua index tốn gần gấp đôi số block đọc dù plan không đổi.

**Cơ chế.** Khi hàng dài ra mà block không còn chỗ, Oracle chuyển **cả hàng** sang block khác và để lại ở chỗ cũ một con trỏ chuyển tiếp; rowid không đổi nên **không index nào phải sửa**. Đó là *migration*. *Chaining* là khi hàng quá lớn so với một block (hoặc hơn 255 cột) nên buộc phải cắt thành nhiều row piece ở nhiều block. [O3]

**Đánh đổi.** Oracle chọn giữ rowid ổn định, trả bằng một lần đọc block thêm cho mỗi hàng bị migrate. PostgreSQL chọn ngược lại: update luôn tạo tuple mới; nếu tuple mới không cùng page hoặc có cột index bị đổi thì **mọi** index phải có entry mới (không được HOT). ◇

**Đo.** Thống kê `table fetch continued row` trong `V$SYSSTAT`/`V$MYSTAT` tăng khi truy cập hàng bị migrate hoặc chain; `ANALYZE TABLE … LIST CHAINED ROWS` liệt kê cụ thể. ◇

**Xử lý.** Tăng `PCTFREE` (mặc định 10 [O9]) cho bảng có kiểu "chèn hàng ngắn, cập nhật dần cho đầy"; sửa hàng đã migrate bằng `ALTER TABLE … MOVE` (rowid đổi, phải rebuild index) hoặc shrink. Chaining do hàng quá to thì chỉ còn cách đổi thiết kế (tách cột lớn ra LOB hoặc bảng phụ).

### 8.5 High water mark không lùi

**Hiện tượng.** Bảng từng có 50 triệu hàng, đã `DELETE` còn vài nghìn. `SELECT COUNT(*)` vẫn mất hàng chục giây.

**Cơ chế.** Mỗi segment có *high water mark*: ranh giới mà phía trên là block chưa từng định dạng. Full table scan đọc mọi block dưới *low HWM* và các block đã định dạng giữa low HWM và HWM, bất kể còn hàng hay không. `DELETE` chỉ đánh dấu hàng; HWM **không bao giờ lùi** trừ khi rebuild, truncate hoặc shrink. [O3]

**So với PostgreSQL.** Cùng bản chất với bloat: VACUUM thường cũng chỉ đánh dấu chỗ trống để dùng lại và chỉ cắt được các page trống ở **cuối** file. ◇ Khác ở chỗ Oracle không cần tiến trình dọn hàng chết trong heap (ảnh cũ nằm ở undo), nên chỗ trống sau `DELETE` dùng lại được ngay khi transaction xoá commit. [O3]

**Xử lý.** Xoá toàn bộ thì dùng `TRUNCATE` (DDL, hạ HWM, không rollback được). Xoá phần lớn: `ALTER TABLE … SHRINK SPACE` (cần `ENABLE ROW MOVEMENT`) hoặc `MOVE`. ◇ Dữ liệu có vòng đời theo thời gian thì partition theo thời gian và drop partition (bài REL-ORA-04).

### 8.6 Hard parse: shared pool là tài nguyên tranh chấp

**Hiện tượng.** Ứng dụng nối chuỗi giá trị vào SQL (`WHERE id = 1001`, `WHERE id = 1002`…). CPU cao, thông lượng không tăng khi thêm session, shared pool phình và báo thiếu bộ nhớ.

**Cơ chế.** Mỗi câu có văn bản khác nhau là một cursor khác nhau trong library cache: không tìm thấy bản dùng lại được thì phải hard parse, tức chạy optimizer. [O1][O7] Hard parse tốn CPU, và phải cấp phát trong shared pool dưới sự bảo vệ của latch và mutex, những cơ chế **không xếp hàng công bằng**: tiến trình quay vòng (spin) xin lại, ai tới đúng lúc thì được. [O8]

**So với PostgreSQL.** PostgreSQL không có plan cache dùng chung giữa các backend; mỗi backend tự lập plan, nên SQL literal "chỉ" tốn CPU lập plan, không tạo điểm tranh chấp toàn cục. ◇ Trên Oracle, cùng thói quen đó có thể làm sập cả instance.

**Xử lý.** Bind variable ở mọi câu lệnh OLTP (`PreparedStatement` với tham số), kèm statement cache ở phía driver để tránh cả soft parse. Mặt trái của bind (bind peeking, plan không hợp với giá trị lệch) là chủ đề của REL-ORA-03.

---

## 9. Phòng thí nghiệm (tự chạy trên Oracle Free)

> [!warning] Các lab dưới đây CHƯA được chạy
> Sandbox viết bài không cài được Oracle. Mọi kết quả nêu dưới là **kỳ vọng theo tài liệu**, không phải quan sát của tôi. Tên view `V$…` và cú pháp lấy từ kiến thức nền ◇ trừ khi có ghi nguồn; hãy coi sai khác trên máy bạn là điều cần ghi lại.

**Chuẩn bị.** Image chính thức: `docker pull container-registry.oracle.com/database/free`. [O15] Cách đặt mật khẩu và tên PDB mặc định xem trang của image trên Oracle Container Registry; tôi chưa đối chiếu nên không ghi lệnh `docker run` cụ thể.

**Lab 1 — Nhìn thấy instance.**

```sql
SELECT name, bytes/1024/1024 AS mb FROM v$sgainfo ORDER BY bytes DESC;
SELECT name, description FROM v$bgprocess WHERE paddr <> HEXTORAW('00') ORDER BY name;
SELECT name, con_id FROM v$containers ORDER BY con_id;   -- CDB$ROOT=1, PDB$SEED=2, PDB của bạn ≥ 3
SELECT group#, sequence#, status, members FROM v$log;     -- đúng một group CURRENT
```

Kỳ vọng: thấy DBW0, LGWR, CKPT, SMON, PMON; không có ARCn nếu database ở `NOARCHIVELOG`.

**Lab 2 — Rowid và ITL trong block.**

```sql
CREATE TABLE orders (id NUMBER PRIMARY KEY, status VARCHAR2(10), note VARCHAR2(200));
INSERT INTO orders SELECT level, 'NEW', NULL FROM dual CONNECT BY level <= 100;
COMMIT;
SELECT id, rowid,
       dbms_rowid.rowid_relative_fno(rowid) AS fno,
       dbms_rowid.rowid_block_number(rowid) AS blk,
       dbms_rowid.rowid_row_number(rowid)   AS slot
FROM   orders WHERE id <= 3;

UPDATE orders SET status = 'PAID' WHERE id = 1;          -- chưa commit
SELECT xidusn, xidslot, xidsqn, used_ublk, used_urec FROM v$transaction;
-- (quyền DBA) ALTER SYSTEM DUMP DATAFILE <fno tuyệt đối> BLOCK <blk>;
```

Kỳ vọng: trong trace file, phần đầu block có bảng `Itl  Xid  Uba  Flag  Lck  Scn/Fsc`; một dòng có `Xid` khớp `xidusn.xidslot.xidsqn` và `Lck` = 1; hàng `id = 1` có `lb:` khác 0. Sau `COMMIT` rồi dump lại để xem block được dọn tới mức nào.

**Lab 3 — Commit từng hàng so với commit theo lô.**

```sql
-- đo redo và thời gian cho hai cách
SET TIMING ON
BEGIN FOR i IN 1..50000 LOOP INSERT INTO orders VALUES (1000+i,'NEW',NULL); COMMIT; END LOOP; END;
/
BEGIN FOR i IN 1..50000 LOOP INSERT INTO orders VALUES (100000+i,'NEW',NULL); END LOOP; COMMIT; END;
/
SELECT n.name, s.value FROM v$mystat s JOIN v$statname n USING (statistic#)
WHERE  n.name IN ('redo size','user commits','redo synch writes');
```

Lưu ý ◇: PL/SQL tối ưu commit trong vòng lặp (không chờ LGWR cho từng commit, chỉ chờ khi trả quyền về client), nên chênh lệch trong PL/SQL **nhỏ hơn** so với khi commit từng hàng từ JDBC. Muốn thấy rõ `log file sync`, chạy vòng lặp từ client. Đây là kiến thức nền từ sách của Tom Kyte, tôi chưa đối chiếu tài liệu chính thức.

**Lab 4 — Row migration.**

```sql
CREATE TABLE t_mig (id NUMBER, pad VARCHAR2(2000)) PCTFREE 0;
INSERT INTO t_mig SELECT level, NULL FROM dual CONNECT BY level <= 2000; COMMIT;
UPDATE t_mig SET pad = RPAD('x', 1500, 'x'); COMMIT;
-- đo 'table fetch continued row' trước và sau câu dưới
SELECT /*+ INDEX(t) */ COUNT(pad) FROM t_mig t WHERE id > 0;   -- cần index trên id để đi qua rowid
```

Kỳ vọng: bộ đếm `table fetch continued row` tăng gần bằng số hàng bị migrate. Lặp lại với `PCTFREE 90` để thấy bộ đếm gần 0.

**Lab 5 — HWM.** Nạp 1 triệu hàng, `SET AUTOTRACE TRACEONLY STATISTICS`, chạy `SELECT COUNT(*)` và ghi `consistent gets`; `DELETE` hết, `COMMIT`, chạy lại (kỳ vọng `consistent gets` gần như không đổi); `TRUNCATE` rồi chạy lại (kỳ vọng tụt về vài block).

---

## 10. Hiểu lầm thường gặp

> [!question]- "Commit xong là dữ liệu đã nằm trong data file?"
> Không. Chỉ redo (kèm commit record) chắc chắn đã lên đĩa. Data block được DBWn ghi vào lúc khác. [O2][O6]

> [!question]- "Transaction càng lớn thì commit càng lâu?"
> Không. Redo đã được LGWR ghi dần trong lúc transaction chạy; commit chỉ ghi nốt phần còn lại. Thứ tỷ lệ với kích thước transaction là **rollback**. [O6]

> [!question]- "Redo dùng để làm lại, undo dùng để huỷ, hai thứ độc lập?"
> Undo là dữ liệu nằm trong block của undo tablespace, và mọi thay đổi lên undo block cũng sinh redo. Recovery dựng lại undo từ redo trước, rồi mới dùng undo để rollback. [O4][O5]

> [!question]- "Oracle giữ một bảng lock khổng lồ cho các hàng đang bị khoá?"
> Không. Khoá hàng ghi ngay trong block (ITL + dấu trên hàng). Không có lock escalation. [O8]

> [!question]- "CKPT là tiến trình ghi data block lúc checkpoint?"
> Không. CKPT chỉ cập nhật control file và header data file, và ra hiệu cho DBWn. Ghi block là việc của DBWn. [O2]

> [!question]- "Keep pool giữ block mãi trong RAM?"
> Không có thuật toán đặc biệt nào; "keep" chỉ là tên một vùng buffer riêng. Block ở lại được hay không tuỳ bạn cấp vùng đó đủ lớn so với object gán vào. [O1]

> [!question]- "Mỗi PDB có redo log riêng nên cách ly I/O ghi?"
> Không. Online redo log và control file thuộc về CDB. PDB chỉ có data file (và undo riêng ở local undo mode). [O12b][O4]

> [!question]- "`DELETE` trả chỗ cho tablespace?"
> Không. Chỗ trống trong block dùng lại được cho chính segment đó; extent không trả về tablespace và HWM không lùi. [O3]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Instance chết ngay sau khi client nhận "Commit complete", trước khi DBWn ghi block. Dữ liệu còn không? Vì sao?
> Còn. Commit record đã ở online redo log. Lúc mở lại, SMON roll forward từ vị trí checkpoint, áp lại redo lên block (và lên undo), rồi roll back các transaction chưa có commit record.

> [!question]- Câu 2. Một transaction cập nhật 5 triệu hàng chưa commit thì instance chết. Vì sao database mở lại được nhanh nhưng vài phút đầu một số truy vấn chậm?
> Database mở sau pha roll forward; pha roll back chạy nền. Truy vấn chạm block còn mang thay đổi của transaction chết phải áp undo cho block đó (hoặc chờ), nên chậm cho tới khi rollback xong.

> [!question]- Câu 3. Bảng có `INITRANS 1`, `PCTFREE 0`, block đầy. Ba session cùng sửa ba hàng khác nhau trong một block. Điều gì xảy ra?
> Session đầu dùng entry ITL có sẵn. Hai session sau cần entry mới nhưng block không còn free space để cấp, nên chờ cho tới khi một transaction có entry trong block kết thúc. Sửa bằng tăng `INITRANS`/`PCTFREE` rồi tổ chức lại segment.

> [!question]- Câu 4. Vì sao Oracle chấp nhận row migration thay vì cập nhật rowid trong index?
> Giữ rowid ổn định thì một `UPDATE` không đụng cột index không phải sửa index nào, kể cả khi hàng đổi block. Cái giá là một lần đọc block thêm khi truy cập hàng đã migrate qua rowid.

> [!question]- Câu 5. LGWR ghi redo trong những trường hợp nào? Trường hợp nào giải thích vì sao redo log buffer nhỏ vẫn chạy được transaction rất lớn?
> Commit; log switch; mỗi 3 giây; buffer đầy 1/3 hoặc có 1 MB; DBWn cần ghi block mà redo chưa lên đĩa. Điều kiện "1/3 hoặc 1 MB" và "3 giây" khiến redo được ghi liên tục trong lúc transaction chạy.

> [!question]- Câu 6. Trong một CDB có 20 PDB, PDB A chạy batch sinh rất nhiều redo. PDB B (OLTP) bị ảnh hưởng thế nào?
> Cùng một LGWR, một bộ online redo log: commit của B xếp chung hàng với A, log switch dày hơn, và nếu archive không kịp thì cả CDB chờ. Cách ly phải làm bằng Resource Manager hoặc tách CDB.

---

## 12. Checklist thực hành

- [ ] Vẽ lại được hình instance/database và nói được tiến trình nào ghi file nào.
- [ ] Biết database của mình đang `ARCHIVELOG` hay không, redo log có mấy group, mỗi group mấy member, kích thước bao nhiêu, và log switch bao lâu một lần.
- [ ] Ứng dụng dùng bind variable cho mọi câu OLTP; có statement cache ở driver/pool.
- [ ] Không commit theo từng hàng trong batch; nếu dùng `COMMIT WRITE NOWAIT` thì đã ghi rõ dữ liệu nào được phép mất.
- [ ] Bảng/index nóng nhiều transaction đồng thời có `INITRANS` > mặc định; bảng "chèn ngắn, cập nhật dài" có `PCTFREE` phù hợp.
- [ ] Bảng xoá định kỳ số lượng lớn có kế hoạch hạ HWM (truncate, shrink hoặc partition).
- [ ] Biết `PGA_AGGREGATE_TARGET`, `PGA_AGGREGATE_LIMIT` hiện tại và hiểu chuyện gì xảy ra khi vượt limit.
- [ ] Trong CDB: biết PDB nào chung redo với PDB nào, và đang local undo hay shared undo.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Các bài kế tiếp của track Oracle: [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02]] (read consistency và undo) · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]] (redo, khoá, optimizer) · [[Database-Mastery/03-Relational/Oracle/REL-ORA-04-Oracle-RAC-Data-Guard-Partitioning-Va-Migration|REL-ORA-04]] (RAC, Data Guard, partitioning, migration).

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Thành phần SGA; trạng thái buffer; LRU nóng/lạnh, touch count tối đa một lần mỗi 3 giây; keep/recycle pool; library cache, soft/hard parse; redo log buffer vòng; PGA gồm private SQL area và work area; vị trí UGA | O1 |
| Vai trò PMON/CLMN, SMON, DBW, LGWR, CKPT, ARCn, LREG, MMON, MMNL; năm điều kiện LGWR ghi; write-ahead; fast commit, group commit; dedicated và shared server; `THREADED_EXECUTION` | O2 |
| Overhead block 84–107 byte; entry ITL khoảng 23 byte; row directory không thu hồi; row piece tối đa 255 cột; migration và chaining; định dạng rowid; PCTFREE; HWM; ASSM; extent, segment; undo segment dạng vòng; bigfile mặc định từ 26ai | O3 |
| Control file; online redo log ≥ 2 file, xoay vòng, log sequence number, multiplexing; điều kiện tái sử dụng group; redo record gồm change vector cho data block, undo block, transaction table; undo được redo bảo vệ; archived redo log | O4 |
| Định nghĩa instance/database; ba nấc khởi động; các loại checkpoint; vị trí checkpoint theo buffer bẩn cũ nhất; hai pha instance recovery | O5 |
| Transaction ID cấp ở DML đầu tiên, gồm undo segment number/slot/sequence; các bước commit; commit cleanout; commit không phụ thuộc kích thước; rollback phụ thuộc lượng dữ liệu | O6 |
| Các bước parse; optimizer chạy trong hard parse; execution; fetch | O7 |
| Row lock lưu trong block; ITL trỏ tới transaction table; CR clone; không lock escalation; đọc không khoá; latch không xếp hàng, spin | O8 |
| Mặc định `PCTFREE` 10, `INITRANS` 1 (bảng) và 2 (index); `MAXTRANS` bị loại bỏ, tối đa 255 | O9 |
| `COMMIT WRITE` WAIT/NOWAIT, IMMEDIATE/BATCH và cảnh báo mất transaction | O10 |
| Mặc định và hành vi của `PGA_AGGREGATE_LIMIT` | O11 |
| CDB có đúng một root và một seed; non-CDB hết hỗ trợ từ 21c | O12, O12b |
| CDB có một instance và một bộ control file + online redo log; PDB có data file và dictionary riêng | O12b, O4 |
| Phiên bản và hạn hỗ trợ 19c, 21c, 26ai | O13 |
| 26ai on-premises Linux x86-64 GA ngày 27/01/2026, phiên bản 23.26.1 | O14 |
| Giới hạn tài nguyên và image của 26ai Free | O15 |
| `UNDO_RETENTION` đặt riêng cho PDB chỉ ở local undo mode | O16 |
| Ý nghĩa `log file sync`, `log file parallel write` | O17 |
| ◇ Tên trường trong ITL và lock byte; thứ tự sinh redo trước khi sửa buffer; tên wait event `enq: TX - allocate ITL entry`; thống kê `table fetch continued row`; `V$INSTANCE_RECOVERY`; `SHRINK SPACE`; hành vi commit trong vòng lặp PL/SQL; mọi so sánh với PostgreSQL | Kiến thức nền (sách *Oracle Core* của Jonathan Lewis, *Expert Oracle Database Architecture* của Thomas Kyte; tài liệu PostgreSQL), **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **O1** — Oracle AI Database Concepts 26ai, *Memory Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/memory-architecture.html
- **O2** — Concepts, *Process Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/process-architecture.html
- **O3** — Concepts, *Logical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/logical-storage-structures.html
- **O4** — Concepts, *Physical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/physical-storage-structures.html
- **O5** — Concepts, *Oracle Database Instance*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/oracle-database-instance.html
- **O6** — Concepts, *Transactions*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/transactions.html
- **O7** — Concepts, *SQL*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/sql.html
- **O8** — Concepts, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html
- **O9** — SQL Language Reference, *physical_attributes_clause*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/physical_attributes_clause.html
- **O10** — SQL Language Reference, `COMMIT`: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/COMMIT.html
- **O11** — Database Reference, `PGA_AGGREGATE_LIMIT`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/PGA_AGGREGATE_LIMIT.html
- **O12** — Concepts, *CDBs and PDBs*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/CDBs-and-PDBs.html
- **O12b** — Multitenant Administrator's Guide, *Introduction to Multitenant Administration*: https://docs.oracle.com/en/database/oracle/oracle-database/26/multi/introduction-to-the-multitenant-architecture.html
- **O13** — Oracle Lifetime Support Policy, Technology Products (PDF): https://www.oracle.com/assets/lifetime-support-technology-069183.pdf
- **O14** — Oracle Database blog, GA của 26ai cho Linux x86-64 on-premises: https://blogs.oracle.com/database/ga-of-oracle-ai-database-26ai-for-linux-x86-64-on-premises-platforms
- **O15** — Oracle Database Free FAQ: https://www.oracle.com/database/free/faq/
- **O16** — Database Reference, `UNDO_RETENTION`: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/UNDO_RETENTION.html
- **O17** — Database Reference, *Descriptions of Wait Events*: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html
- Sách (trích theo tên, không có URL): Jonathan Lewis, *Oracle Core: Essential Internals for DBAs and Developers* (Apress, 2011); Thomas Kyte, Darl Kuhn, *Expert Oracle Database Architecture* (Apress).

> Lưu ý trung thực: (1) Tôi **không chạy** lab nào; Oracle không cài được trong môi trường viết bài. (2) Các trang *Concepts* rất dài, công cụ đọc của tôi trả về bản tóm lược theo câu hỏi, nên những chi tiết không hỏi tới có thể bị sót; mọi con số trong bài đều là con số công cụ trích ra từ trang tương ứng. (3) Tài liệu chính thức không mô tả cấu trúc ITL tới mức từng trường, không nêu lock byte và không nêu thứ tự nội bộ "redo trước, sửa buffer sau"; các phần đó đánh dấu ◇. (4) Trang *Logical Storage Structures* có hai câu về `PCTFREE` đọc qua thì như mâu thuẫn ("bảo đảm ít nhất 20% trống" và ví dụ insert để lại 10% trống); tôi dùng cách hiểu thông dụng: `PCTFREE` là ngưỡng mà dưới đó block **thôi nhận insert mới**, phần trống còn lại dành cho update. (5) Kích thước block mặc định 8 KB là giá trị thường gặp, tài liệu chỉ ghi "tuỳ hệ điều hành, chuẩn là 4 KB hoặc 8 KB". (6) Số PDB tối đa và điều kiện giấy phép Multitenant không được nêu vì tôi không mở được trang tương ứng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo|REL-ORA-02 Oracle: read consistency và undo]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-19-InnoDB-Luu-Tru-Tablespace-Nen-Thu-Hoi-Dung-Luong|REL-MY-19 Lưu trữ InnoDB: tablespace, quản lý không gian, nén, thu hồi dung lượng]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-13-Oracle-Luu-Tru-Tablespace-Segment-Extent-Quan-Ly-Khong-Gian|REL-ORA-13 Lưu trữ: tablespace, segment, extent và quản lý không gian]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
