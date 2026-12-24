---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, oracle, relational, rac, cache-fusion, data-guard, partitioning, migration, postgresql, plsql, learning]
aliases: [Oracle RAC, cache fusion, global enqueue, Oracle Data Guard, protection mode, Oracle partitioning, Oracle to PostgreSQL migration, empty string NULL Oracle, Oracle DATE, Oracle NUMBER]
---

# REL-ORA-04 — Oracle: RAC, Data Guard, partitioning và khác biệt khi chuyển sang PostgreSQL

> **Bài này dành cho ai?** Bạn đã nắm một instance Oracle hoạt động thế nào và giờ gặp phần "doanh nghiệp": nhiều instance cùng mở một database (RAC), bản sao ở site khác (Data Guard), bảng nghìn partition. Hoặc bạn đang ở chiều ngược lại: mang một ứng dụng Oracle sang PostgreSQL và cần biết những chỗ code **vẫn chạy nhưng cho kết quả khác**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational. Bài cuối của track Oracle, dựa trên [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]] và [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Trong RAC, khi instance 2 cần sửa một block mà instance 1 vừa sửa xong và chưa ghi đĩa, block đi đường nào?
> 2. Vì sao thêm node RAC có thể làm một ứng dụng insert-nặng chạy **chậm hơn**?
> 3. "Maximum Availability" có bảo đảm không mất dữ liệu không? Trong điều kiện nào thì không?
> 4. Vì sao `DROP PARTITION` trên Oracle có thể làm index hỏng, còn trên PostgreSQL thì không có khái niệm đó?
> 5. Cột `VARCHAR2 NOT NULL` trên Oracle từ chối chuỗi rỗng. Sang PostgreSQL thì sao, và ứng dụng sai ở đâu?
> 6. Một transaction Oracle gặp lỗi trùng khoá ở câu thứ hai rồi chạy tiếp câu thứ ba và commit. Cùng đoạn code đó trên PostgreSQL cho kết quả gì?

> [!summary] TL;DR (9 dòng)
> 1. **RAC** = nhiều instance, **một** database trên shared storage. Mỗi instance có SGA, redo thread và undo tablespace riêng; data file là chung.
> 2. **Cache fusion**: block (kể cả block bẩn) được chuyển thẳng giữa các buffer cache qua interconnect, do Global Cache Service điều phối; khoá phi-block do Global Enqueue Service điều phối.
> 3. RAC mở rộng tốt khi các instance làm việc trên **dữ liệu khác nhau**; cùng tranh một block nóng thì block chạy qua lại trên mạng.
> 4. **Data Guard** chuyển redo sang standby. Ba protection mode khác nhau ở hai câu hỏi: commit có chờ standby không, và mất standby thì primary làm gì.
> 5. Maximum Performance (mặc định) là ASYNC; Maximum Availability là SYNC nhưng **tự hạ cấp** khi mất standby; Maximum Protection thì primary **tự tắt**.
> 6. **Partitioning**: range, list, hash, interval, reference, composite. Index *local* đi theo partition; index *global* bị `UNUSABLE` khi bảo trì partition nếu thiếu `UPDATE INDEXES`.
> 7. Oracle coi **chuỗi rỗng là NULL**; `DATE` **có giờ phút giây**; DDL **tự commit**; lỗi chỉ rollback **câu lệnh**.
> 8. PostgreSQL: `''` khác `NULL`; `date` chỉ có ngày; DDL nằm trong transaction; một lỗi làm **cả transaction** hỏng.
> 9. Migration thất bại ở ngữ nghĩa nhiều hơn ở cú pháp: công cụ chuyển được DDL, không chuyển được giả định ngầm của code.

---

## 0. Ẩn dụ: hai quầy, một kho; và bản sao ở thành phố khác

- **RAC** như hai quầy bán hàng dùng chung một kho và mỗi quầy có một bàn tạm (buffer cache). Món hàng đang nằm trên bàn quầy 1 mà quầy 2 cần thì nhân viên **chuyền tay qua lối đi riêng** (interconnect), không cất vào kho rồi lấy ra lại. Một tổng đài (Global Resource Directory) ghi món nào đang ở bàn nào. Hai quầy bán hai loại hàng khác nhau thì trơn tru; cùng tranh một món thì món đó chạy qua chạy lại cả ngày.
- **Data Guard** như gửi bản sao sổ nhật ký sang chi nhánh ở thành phố khác. Câu hỏi duy nhất quan trọng: bạn có **đợi chi nhánh ký nhận** rồi mới báo khách "xong" không, và nếu đường dây đứt thì bạn tiếp tục bán hay đóng cửa.

---

## 1. Phạm vi phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Tài liệu Oracle dùng trong bài: bộ **26ai** (*RAC Administration and Deployment Guide*, *Data Guard Concepts and Administration*, *VLDB and Partitioning Guide*, *SQL Language Reference*, *Reference*). Một số chi tiết về cache fusion chỉ có trong trang giới thiệu RAC bản **19c** mà tôi đọc được, đã ghi rõ ở từng chỗ.
> - PostgreSQL: tài liệu `current` ngày kiểm tra là **PostgreSQL 19**; phần thực nghiệm của tôi chạy trên **PostgreSQL 16.16**.
> - **RAC và Data Guard không có trong lab** của bài: không dựng được trong môi trường viết bài, và tôi không xác minh được Oracle Free có cho phép hay không.

---

## 2. RAC: nhiều instance, một database

![[Database-Mastery/assets/dbm-rel-ora-04-rac-cache-fusion.svg]]

### 2.1 Cái gì riêng, cái gì chung

RAC cho nhiều database instance chạy trên các máy chủ khác nhau cùng truy cập **một** database dùng chung. Mọi file của database phải nằm trên shared storage được hỗ trợ (Oracle ASM, cluster file system…). Mỗi instance có **redo thread** và **undo tablespace** riêng. [RA1]

| Riêng từng instance | Chung cả cluster |
|---|---|
| SGA (buffer cache, shared pool) và background process | Data file, control file |
| Redo thread: LGWR và online redo log riêng [RA1][O4] | Data dictionary |
| Undo tablespace [RA1] | Dịch vụ, SCAN listener, do Oracle Clusterware quản lý [RA1] |

Hệ quả: mỗi instance tự commit bằng LGWR của mình, không chờ instance khác. Thứ phải phối hợp là **block** và **enqueue**.

### 2.2 Cache fusion và ba thành phần điều phối

- **Global Cache Service (GCS)** quản lý quyền trên **data block**; **Global Enqueue Service (GES)** quản lý các enqueue và tài nguyên phi-block. Cả hai ghi trạng thái vào **Global Resource Directory (GRD)**, một cấu trúc phân tán trên mọi instance đang chạy. Tài liệu 19c nêu GRD cùng các thành phần cache fusion chiếm gần 10% SGA. [RA2][RA1]
- **Cache fusion** chuyển block giữa các buffer cache qua **interconnect**, mạng riêng không được dùng cho lưu lượng người dùng. Khi cache đã ấm, lấy block từ instance khác thường nhanh hơn đọc đĩa; ngay cả khi instance kia cần một bản nhất quán, cache fusion gửi thẳng ảnh block. [RA2][RA1]
- Tiến trình: **LMS** quản lý tài nguyên global cache và thực hiện việc truyền block giữa các instance; **LMD** xử lý yêu cầu enqueue từ instance khác và **phát hiện deadlock phân tán**; **LMON** theo dõi thành viên cluster và cấu hình lại tài nguyên GES/GCS khi instance vào/ra; **LCK0** lo các yêu cầu không phải data block như library cache và row cache. [RB]

Nhớ lại REL-ORA-03: row lock nằm trong block, còn TX và TM là enqueue. Trong RAC, block mang dấu khoá đi theo cache fusion; TX/TM trở thành **global enqueue** do GES điều phối. Vì vậy phiên ở instance 2 chờ được row lock của phiên ở instance 1, và deadlock xuyên instance vẫn được phát hiện.

### 2.3 Ba kịch bản chuyển block

Phần dưới theo mô tả trong một bài tổng hợp của Rackspace [RK] (nguồn bên thứ ba) và kiến thức nền; tài liệu chính thức tôi mở được không đi tới mức này. ◇

| Kịch bản | Diễn biến |
|---|---|
| **Đọc – đọc** | Instance 2 cần đọc block mà instance 1 đang giữ ở mode shared. GCS cho instance 1 gửi block; cả hai cùng giữ shared. |
| **Ghi – đọc** | Instance 1 giữ block ở mode exclusive, đang sửa. Instance 2 chỉ cần **đọc**: instance 1 dựng bản consistent-read (dùng undo của chính nó) và gửi bản đó. Instance 2 không cần thấy undo của instance 1. |
| **Ghi – ghi** | Instance 2 cần **sửa**. Instance 1 bảo đảm redo của block đã lên đĩa, giữ lại một **past image (PI)** của block, rồi gửi bản current. Không có lần ghi data file nào. |

**Past image** tồn tại vì block bẩn rời instance 1 mà chưa hề lên đĩa: nếu instance đang giữ bản current chết, recovery cần một điểm xuất phát mới hơn bản trên đĩa. PI được bỏ khi một bản của block đã được ghi xuống đĩa. [RK]

Chi tiết "ghi redo trước khi gửi" có dấu vết trong tài liệu chính thức: wait event `gc current block busy` được mô tả là bản current bị giữ lại ở instance phục vụ, chẳng hạn vì buffer bẩn cần **redo flush** trước khi chuyển. [R2]

### 2.4 Khi một instance chết

SMON của một instance còn sống thực hiện instance recovery cho instance chết [O2]: đọc redo thread của nó, roll forward, rồi roll back. Trong lúc đó các tài nguyên mà instance chết từng nắm phải được dựng lại trong GRD (việc của LMON [RB]). Ứng dụng được chuyển hướng nhờ dịch vụ, VIP, FAN và, nếu cấu hình, Application Continuity. [RA1]

RAC bảo vệ khỏi hỏng **máy chủ hoặc instance**. Nó không bảo vệ khỏi hỏng storage, hỏng site hay lỗi con người, vì chỉ có một bản dữ liệu; tài liệu nói rõ phục hồi thảm hoạ toàn diện cần Data Guard. [RA1]

---

## 3. Data Guard: bản sao bằng redo

![[Database-Mastery/assets/dbm-rel-ora-04-data-guard-protection-mode.svg]]

### 3.1 Các loại standby

| Loại | Giữ đồng bộ bằng | Đặc điểm | Nguồn |
|---|---|---|---|
| **Physical standby** | *Redo Apply*: áp redo lên block | Giống primary từng block. Có thể vừa nhận, vừa áp redo, vừa mở read-only cho truy vấn | [DG2] |
| **Logical standby** | *SQL Apply*: chuyển redo thành SQL rồi chạy | Cùng dữ liệu logic, cấu trúc vật lý có thể khác | [DG2] |
| **Snapshot standby** | Nhận và lưu redo nhưng **không áp** | Mở ghi được để thử nghiệm; khi chuyển lại thành physical thì bỏ thay đổi cục bộ rồi áp redo dồn lại | [DG2] |

Một cấu hình có một primary và tối đa 30 đích. Primary và standby đều có thể là single-instance hoặc RAC. [DG2]

So với PostgreSQL: physical standby tương ứng *streaming replication* (áp WAL theo block), logical standby gần với *logical replication*. ◇ Khác biệt lớn ở phần điều khiển: Data Guard có *broker* và *fast-start failover* tích hợp [DG2]; PostgreSQL cần công cụ ngoài cho việc đó. ◇

### 3.2 Đường đi của redo

Trên primary, redo được ghi vào online redo log như thường lệ, đồng thời được gửi tới standby: tiến trình **NSS** cho đích cấu hình `SYNC`, các tiến trình **TT** cho đích `ASYNC`. [RB] Trên standby, redo được ghi vào **standby redo log**; với *real-time apply*, redo được áp ngay từ standby redo log khi nó đang được ghi, không chờ file được archive. **MRP** là tiến trình điều phối redo apply trên physical standby. [DG2][RB] Khi mạng đứt rồi nối lại, phần redo thiếu (gap) được phát hiện và lấy bù tự động. [DG2]

Một chi tiết nối với REL-ORA-01: các tiến trình LGnn (worker của LGWR trên máy nhiều CPU) **không được dùng** khi có đích standby `SYNC`. [RB]

### 3.3 Ba protection mode

| Mode | Transport bắt buộc | Commit trả về khi | Không còn standby đồng bộ |
|---|---|---|---|
| **Maximum Performance** (mặc định) | `ASYNC` | Redo đã vào online redo log của primary | Không ảnh hưởng |
| **Maximum Availability** | `SYNC` + `AFFIRM` hoặc `NOAFFIRM` | `AFFIRM`: standby đã **ghi** redo vào standby redo log và xác nhận. `NOAFFIRM` (FastSync): standby đã nhận, việc ghi mới khởi động | Primary chạy tiếp **như Maximum Performance** cho tới khi đồng bộ lại được |
| **Maximum Protection** | `SYNC` + `AFFIRM` | Như Maximum Availability với `AFFIRM` | Primary **tự tắt** thay vì nhận transaction không được bảo vệ |

Nguồn: [DG1]. Cả ba mode đều cần standby có standby redo log. Với Maximum Protection, Oracle khuyên có ít nhất hai standby để hỏng một standby không kéo sập primary. [DG1]

Chuyển vai: **switchover** là đổi vai có kế hoạch, không mất dữ liệu; **failover** là đưa standby lên khi primary hỏng, mất dữ liệu hay không tuỳ cấu hình. [DG2]

Tương ứng bên PostgreSQL ◇: ASYNC ↔ `synchronous_commit = local/off` với replica async; SYNC+NOAFFIRM ↔ `remote_write`; SYNC+AFFIRM ↔ `on` (replica đã flush). Khác biệt: PostgreSQL khi mất replica đồng bộ duy nhất sẽ **treo commit** (gần Maximum Protection nhưng không tự tắt), không có chế độ tự hạ cấp kiểu Maximum Availability trong lõi.

---

## 4. Partitioning

### 4.1 Các chiến lược

Bảng được chia theo **partitioning key**; Oracle tự định tuyến insert/update/delete. Tài liệu khuyên xem xét partition cho bảng lớn hơn 2 GB, bảng lịch sử mà dữ liệu mới chỉ vào partition mới nhất. Một bảng có thể tới khoảng một triệu partition. [PT1]

| Chiến lược | Cơ chế | Dùng khi |
|---|---|---|
| **Range** | Khoảng giá trị của key | Dữ liệu theo thời gian |
| **List** | Danh sách giá trị rời rạc; có partition `DEFAULT` | Theo vùng, trạng thái |
| **Hash** | Băm key | Rải đều, giảm tranh chấp |
| **Interval** | Mở rộng của range: partition mới được **tự tạo** khi dữ liệu vượt mọi partition hiện có | Thời gian, không muốn tạo partition trước |
| **Reference** | Bảng con thừa hưởng cách chia của bảng cha qua khoá ngoại, không cần lặp lại cột key | Cặp cha–con cần cùng vòng đời |
| **Composite** | Hai tầng: range-hash, range-list, list-range, hash-hash… (chín tổ hợp) | Vừa quản lý theo thời gian vừa rải tải |
| **System, virtual column** | Ứng dụng tự chọn partition; hoặc key là biểu thức | Trường hợp đặc biệt |

Nguồn: [PT1].

### 4.2 Index trên bảng partition

- **Local index**: *equipartitioned*, mỗi partition của bảng có đúng một partition index tương ứng. Bảo trì partition không ảnh hưởng phần còn lại. Chỉ làm **unique** được khi partitioning key nằm trong khoá index. [PT1]
- **Global index**: một cây (hoặc chia range/hash theo cách riêng) phủ mọi partition. Global **hash** partitioned index rải tranh chấp insert trên index có khoá tăng đơn điệu. Theo tài liệu: global hợp OLTP, local hợp kho dữ liệu; bitmap index bắt buộc là local. [PT1]
- **Cái giá của global index**: mặc định các thao tác `DROP`, `TRUNCATE`, `SPLIT`, `MERGE`, `MOVE`, `EXCHANGE` partition đánh dấu global index là **`UNUSABLE`**. Thêm `UPDATE INDEXES` để giữ chúng dùng được. Với `DROP` và `TRUNCATE`, việc bảo trì global index chỉ là thao tác metadata. [PT1]

**Partition pruning** hoạt động với mọi kiểu truy cập; **partition-wise join** áp dụng khi hai bảng cùng chia theo khoá join. [PT1] Trong plan, cột `Pstart`/`Pstop` cho biết partition nào được đọc.

So với PostgreSQL 19 [P2]: có range, list, hash và partition con, có pruning lúc plan và lúc chạy. **Không** tự tạo partition: hàng không thuộc partition nào thì lỗi (trừ khi có partition default). Unique/primary key **phải chứa mọi cột của partition key**, tức không có thứ tương đương global unique index. Vì thế PostgreSQL không có vấn đề "index `UNUSABLE` sau khi drop partition", nhưng cũng không cưỡng chế được "`id` duy nhất trên toàn bảng" khi chia theo ngày.

---

## 5. Khác biệt ngữ nghĩa khi chuyển sang PostgreSQL

![[Database-Mastery/assets/dbm-rel-ora-04-bay-khac-biet-migration.svg]]

### 5.1 Chuỗi rỗng là NULL

Oracle coi giá trị ký tự độ dài 0 là null. Tài liệu kèm cảnh báo rằng điều này có thể không còn đúng ở bản sau và khuyên đừng coi chuỗi rỗng như null; cảnh báo đó đã tồn tại qua rất nhiều thế hệ mà hành vi chưa đổi. [N1] Mọi toán tử trả null khi có toán hạng null, **trừ phép nối chuỗi**. [N1]

PostgreSQL phân biệt `''` với `NULL`, và nối chuỗi với `NULL` cho `NULL`. [W1]

| Biểu thức | Oracle | PostgreSQL |
|---|---|---|
| `'' IS NULL` | đúng [N1] | sai (đã chạy) |
| `'a' \|\| NULL` | `'a'` ◇ | `NULL` (đã chạy) |
| `LENGTH('')` | `NULL` ◇ | `0` (đã chạy) |
| `INSERT` `''` vào cột `NOT NULL` | lỗi ◇ | thành công (đã chạy) |
| `WHERE col = ''` | không bao giờ đúng ◇ | khớp các hàng có chuỗi rỗng (đã chạy) |

Hệ quả khi migrate: (1) dữ liệu Oracle **không có** chuỗi rỗng, chỉ có NULL; sau khi chuyển, code mới bắt đầu ghi `''` và hai kiểu "trống" cùng tồn tại; (2) mọi phép nối chuỗi có cột nullable trả về NULL; (3) ràng buộc `NOT NULL` không còn chặn giá trị trống; (4) unique index: PostgreSQL coi các `NULL` là khác nhau nhưng các `''` là trùng nhau. ◇

### 5.2 `DATE` có giờ

`DATE` của Oracle lưu thế kỷ, năm, tháng, ngày, **giờ, phút, giây**, không có phần lẻ giây và không có múi giờ, cố định 7 byte. Cộng một số vào `DATE` là cộng số **ngày**. [N2] `DATE` của PostgreSQL chỉ có ngày; ánh xạ thông dụng là `timestamp`. [W1]

Bẫy: ánh xạ `DATE` → `date` làm **mất giờ** mà không báo lỗi (ép `'2026-12-23 14:30:00'` về `date` trên PostgreSQL cho `2026-12-23`, đã chạy). Ánh xạ sang `timestamp` thì các phép `d2 - d1` đổi kiểu kết quả: Oracle trả **số ngày** (có phần lẻ), PostgreSQL trả `interval`. ◇ `TRUNC(d)` phải thành `date_trunc('day', d)`; `SYSDATE` lấy giờ của **máy chủ database** còn `now()` của PostgreSQL trả `timestamptz` theo múi giờ phiên. ◇

`TIMESTAMP` của Oracle có phần lẻ giây 0–9 chữ số, mặc định 6 [N2]; PostgreSQL tối đa 6. ◇ Ai dùng `TIMESTAMP(9)` sẽ mất độ chính xác.

### 5.3 Transaction ngầm, DDL tự commit, và lỗi giữa transaction

Ba khác biệt này cùng gốc: Oracle và PostgreSQL định nghĩa ranh giới transaction khác nhau.

| | Oracle | PostgreSQL |
|---|---|---|
| Bắt đầu | Ngầm, ở câu lệnh thực thi đầu tiên [O6] | Ngoài `BEGIN` thì mỗi lệnh tự commit [W1] (driver như JDBC với `autoCommit=false` tự gửi `BEGIN` ◇) |
| DDL | `COMMIT` ngầm **trước và sau** mỗi DDL [O6] | DDL nằm trong transaction, rollback được (đã chạy) |
| Một câu lệnh lỗi | Chỉ câu đó bị rollback; phần trước giữ nguyên, transaction chạy tiếp [O6] | Transaction vào trạng thái *aborted*; mọi lệnh sau bị từ chối tới khi `ROLLBACK` (đã chạy) |

Hệ quả:

- Script migration trên Oracle có một `CREATE INDEX` ở giữa sẽ **commit mọi DML đứng trước nó**. Chuyển sang PostgreSQL, cùng script trở thành một transaction duy nhất: an toàn hơn, nhưng giữ khoá lâu hơn.
- Code kiểu "thử insert, bắt lỗi trùng khoá, rồi update" chạy đúng trên Oracle. Trên PostgreSQL, sau lỗi trùng khoá transaction đã hỏng; phải dùng `SAVEPOINT` quanh câu insert hoặc viết lại bằng `INSERT … ON CONFLICT`. Trong PL/pgSQL, khối `BEGIN … EXCEPTION` tự tạo savepoint ngầm, có chi phí. ◇
- Thí nghiệm của tôi trên PostgreSQL 16.16: `BEGIN; INSERT 1; INSERT 1 (lỗi); INSERT 2; COMMIT;` để lại **0 hàng**; thêm `SAVEPOINT` trước câu lỗi và `ROLLBACK TO` sau nó thì để lại 2 hàng. Trên Oracle, phiên bản không có savepoint để lại 2 hàng (theo tài liệu [O6]; tôi không chạy Oracle).

### 5.4 Sequence

Oracle: `seq.NEXTVAL`, mặc định `CACHE 20`, `NOORDER`, `NOCYCLE`. Sequence tăng **độc lập với transaction**: rollback không trả số lại. Khi hệ thống hỏng, các giá trị trong cache chưa dùng bị mất, tối đa bằng kích thước cache. [N3] PostgreSQL: `nextval('seq')` [W1]; cũng không transactional (đã chạy: 1, rollback 2, tiếp theo 3) và cache mặc định là 1 (đã kiểm trong `pg_sequence`).

Khác biệt thật nằm ở **phạm vi của cache**. Oracle giữ cache trong SGA, mọi session của instance dùng chung, nên trong một instance số được cấp gần như theo thứ tự thời gian. PostgreSQL cache theo **từng session**: đặt `CACHE 20` thì mỗi kết nối giữ riêng 20 số, thứ tự giữa các kết nối lộn xộn. ◇ Trong RAC, mỗi instance có cache riêng nên thứ tự cũng không toàn cục trừ khi dùng `ORDER`; `SCALE` gắn thêm tiền tố suy ra từ số instance và số session để các instance không tranh nhau một block lá của index. [N3]

Dù ở hệ nào: **đừng dựa vào sequence để có dãy số liền nhau hay thứ tự thời gian.**

### 5.5 `NUMBER`

`NUMBER(p,s)`: precision 1–38 chữ số thập phân, scale −84 tới 127, lưu độ dài thay đổi 1–22 byte. `NUMBER` không tham số cho dải và độ chính xác tối đa. [N2] Thói quen phổ biến trên Oracle là khai báo khoá chính và khoá ngoại bằng `NUMBER` trần.

PostgreSQL `numeric` là kiểu số thập phân độ chính xác tuỳ ý, tương đương về ngữ nghĩa [W1] nhưng đắt hơn kiểu nguyên: thí nghiệm của tôi cho `pg_column_size` 8 byte với `bigint`, 12 byte với cùng giá trị kiểu `numeric`, 26 byte với một số 38 chữ số; phép so sánh và join trên `numeric` cũng chậm hơn trên `bigint`. ◇ Ánh xạ máy móc `NUMBER` → `numeric` cho mọi cột id là sai lầm hiệu năng phổ biến nhất; nhưng ánh xạ sang `bigint` đòi phải **kiểm chứng dữ liệu thật** không có phần thập phân và không vượt 19 chữ số. Và kiểu ở cột khoá ngoại phải khớp kiểu ở khoá chính, nếu không join sẽ ép kiểu.

Từ bản 23, Oracle có kiểu `BOOLEAN` cho cột [N2]; schema cũ dùng `NUMBER(1)` hoặc `CHAR(1)` làm cờ.

### 5.6 Package, PL/SQL và hint

- **Package.** PL/SQL gom thủ tục, hàm, kiểu, và **biến trạng thái sống theo session** vào package. PostgreSQL không có package; cách chuyển thông dụng là mỗi package thành một schema chứa các hàm. ◇ Biến package không có tương đương trực tiếp (phải dùng tham số cấu hình tuỳ biến theo session hoặc bảng tạm), và càng nguy hiểm khi dùng connection pool ở chế độ transaction. ◇
- **Autonomous transaction** (`PRAGMA AUTONOMOUS_TRANSACTION` [O6]), hay dùng để ghi log không bị rollback theo transaction chính, không có trong PL/pgSQL; phải mô phỏng bằng kết nối thứ hai. ◇
- **Ngoại lệ.** `SELECT … INTO` trong PL/SQL ném `NO_DATA_FOUND`/`TOO_MANY_ROWS`; trong PL/pgSQL mặc định **không**, phải thêm `STRICT`. [W1]
- **Cú pháp.** `FROM DUAL` bỏ được; `(+)` thành `LEFT JOIN`; `CONNECT BY` thành `WITH RECURSIVE`; `ROWNUM` (gán trước `ORDER BY`) thành `ROW_NUMBER()` hoặc `LIMIT`; `NVL` thành `COALESCE`; `DECODE` thành `CASE` nhưng lưu ý `DECODE` coi hai null là bằng nhau. [W1][N1]
- **Hint.** Oracle cho hint dạng comment để chỉ đạo optimizer. [O7] PostgreSQL không có hint trong lõi (có extension bên ngoài). ◇ Mỗi hint trong code Oracle là dấu vết của một lần optimizer đoán sai; sang PostgreSQL phải giải lại bài toán đó bằng statistics, index hoặc viết lại truy vấn.
- **Công cụ.** `ora2pg` chuyển schema và sinh script; `orafce` cung cấp một số hàm và package tương thích Oracle. [W1][A1] Chúng chuyển cú pháp, không chuyển ngữ nghĩa ở các mục 5.1–5.5.

### 5.7 Khác biệt động cơ ảnh hưởng tới ứng dụng

Tổng hợp từ ba bài trước của track, những giả định mà code Oracle thường ngầm dựa vào:

| Giả định trên Oracle | Thực tế trên PostgreSQL |
|---|---|
| Truy vấn dài không làm hại ai ngoài chính nó (ORA-01555) | Transaction dài chặn VACUUM, gây bloat cho cả hệ thống ◇ |
| `SERIALIZABLE` = snapshot isolation | Tương ứng `REPEATABLE READ`; `SERIALIZABLE` của PostgreSQL chặt hơn và cần retry |
| `UPDATE` không đụng cột index thì không đụng index nào | Chỉ đúng khi được HOT update (còn chỗ trong page) ◇ |
| Plan dùng chung cả instance, cần bind variable để tránh hard parse | Plan theo từng kết nối; prepared statement tự chọn custom/generic plan ◇ |
| Khoá ngoại thiếu index gây khoá bảng | Không khoá bảng, chỉ chậm ◇ |
| Deadlock chỉ huỷ một câu lệnh | Huỷ cả transaction ◇ |

---

## 6. Những vấn đề hóc búa

### 6.1 Block nóng "bóng bàn" giữa các instance

**Hiện tượng.** Chuyển một ứng dụng insert-nặng từ một instance lên RAC hai node, thông lượng **giảm**. AWR đầy các wait event `gc buffer busy acquire`, `gc current block busy`.

**Cơ chế.** Khoá chính sinh từ sequence tăng dần → mọi insert rơi vào **block lá ngoài cùng bên phải** của index. Hai instance cùng cần block đó ở mode exclusive; mỗi lần đổi chủ là một lần ép redo, tạo past image và gửi block qua interconnect (mục 2.3). `gc buffer busy acquire` nghĩa là phiên chờ vì một phiên khác **cùng instance** đã xin block đó từ instance xa; `gc current block busy` nghĩa là bản current bị giữ ở instance phục vụ, ví dụ vì phải flush redo trước. [R2]

**Giới hạn của cơ chế.** Cache fusion làm việc chuyển block rẻ hơn đọc đĩa, nhưng không làm nó miễn phí: một block chỉ có một chủ ở mode exclusive tại một thời điểm.

**Đo.** Các event họ `gc` trong `V$SESSION`/AWR; tìm segment liên quan qua thống kê theo segment (`V$SEGMENT_STATISTICS`, các chỉ số `gc buffer busy`). ◇

**Xử lý.** (1) **Phân vùng tải theo dịch vụ**: mỗi instance phục vụ một tập dữ liệu khác nhau (theo module, theo tenant). Đây là cách hiệu quả nhất. (2) Rải điểm chèn của index: global **hash** partitioned index [PT1], hoặc sequence có `SCALE` để mỗi instance/session chèn vào vùng khoá riêng [N3]. (3) Sequence có `CACHE` lớn; tài liệu khuyên dùng `CACHE` trong RAC. [N3]

### 6.2 "Zero data loss" có điều kiện

**Hiện tượng.** Cấu hình Maximum Availability, sau một lần failover vẫn thiếu vài giây giao dịch.

**Cơ chế.** Ba đường dẫn tới mất dữ liệu trong mode này, đều có trong tài liệu [DG1]:
1. Primary đã mất liên lạc với standby từ trước và đang **âm thầm chạy như Maximum Performance**; sau đó primary hỏng.
2. Dùng `SYNC` + `NOAFFIRM`: standby xác nhận khi mới nhận redo; primary hỏng **đồng thời** với việc standby mất điện trước khi kịp ghi.
3. Transaction commit bất đồng bộ (`COMMIT WRITE NOWAIT`) không được bảo vệ cho tới khi redo của nó nằm trên standby redo log của một standby đồng bộ.

**Đánh đổi.** `SYNC` + `AFFIRM` cộng vào mỗi commit một vòng mạng và một lần ghi đĩa ở standby. Maximum Protection đổi tính sẵn sàng của primary lấy bảo đảm tuyệt đối.

**Đo.** `SELECT protection_mode, protection_level FROM v$database`: `PROTECTION_LEVEL` khác `PROTECTION_MODE` nghĩa là đang chạy hạ cấp. ◇ (trang tôi đọc chỉ nêu cột `PROTECTION_MODE`.) Cảnh báo trên độ trễ transport/apply.

**Xử lý.** Chọn mode theo câu hỏi nghiệp vụ "khi site phụ mất, có được phép nhận giao dịch không?". Nếu câu trả lời là "có" thì phải chấp nhận cửa sổ mất dữ liệu ở kịch bản 1 và giám sát nó. Cấm `COMMIT WRITE NOWAIT` cho dữ liệu cần bảo vệ. Bật `FORCE LOGGING` trên primary để thao tác `NOLOGGING` không làm hỏng block trên standby (xem REL-ORA-03).

### 6.3 Đọc từ standby không phải là đọc từ primary

**Hiện tượng.** Ứng dụng ghi vào primary rồi đọc ngay từ standby (Active Data Guard) và không thấy dữ liệu vừa ghi.

**Cơ chế.** Protection mode nói về việc redo đã **tới** standby, không nói về việc redo đã được **áp**. Redo apply chạy sau transport; với real-time apply khoảng trễ nhỏ nhưng khác 0. [DG2]

**Xử lý.** Coi standby là nguồn đọc *eventually consistent*: chỉ đưa sang đó các truy vấn chịu được trễ (báo cáo), giữ luồng "ghi rồi đọc lại" trên primary. Cùng bài toán với replica của PostgreSQL. ◇

### 6.4 Bảo trì partition làm hỏng index

**Hiện tượng.** Job dọn dữ liệu `ALTER TABLE … DROP PARTITION` chạy xong, các truy vấn theo khoá chính báo lỗi index không dùng được, hoặc chuyển sang full scan.

**Cơ chế.** Khoá chính không chứa partitioning key nên phải được cưỡng chế bằng **global** index; thao tác partition mặc định đánh dấu global index `UNUSABLE`. [PT1]

**Xử lý.** Luôn thêm `UPDATE INDEXES` vào lệnh bảo trì partition [PT1]; hoặc thiết kế để index quan trọng là local (đưa partitioning key vào khoá). Kiểm tra `STATUS` trong `DBA_INDEXES`/`DBA_IND_PARTITIONS` sau mỗi lần bảo trì. ◇

**Một bẫy liên quan:** partition pruning chỉ xảy ra khi điều kiện đặt trên partitioning key ở dạng optimizer nhận ra. Bọc cột key trong hàm (`TRUNC(created_at) = …`) hoặc để ép kiểu ngầm thì mọi partition đều bị đọc. ◇ Kiểm bằng `Pstart`/`Pstop` trong plan.

### 6.5 Chuỗi rỗng: dữ liệu đúng, ý nghĩa sai

**Hiện tượng.** Sau migration, báo cáo "khách hàng chưa có email" thiếu số; API trả `null` cho các trường nối chuỗi; có hai khách hàng "trùng" mã số thuế rỗng.

**Cơ chế.** Mục 5.1. Trên Oracle, mọi đường ghi đều hội tụ về NULL nên code chỉ cần `IS NULL`. Trên PostgreSQL, form gửi `""` ghi chuỗi rỗng, còn dữ liệu cũ mang NULL: hai biểu diễn cho cùng một ý nghĩa.

**Đo.** Đếm theo từng cột chuỗi: `count(*) FILTER (WHERE col = '')` so với `count(*) FILTER (WHERE col IS NULL)`.

**Xử lý.** Chọn **một** quy ước và cưỡng chế bằng database: hoặc `CHECK (col <> '')` để giữ đúng ngữ nghĩa Oracle (ứng dụng phải chuyển `""` thành `NULL` trước khi ghi), hoặc `NOT NULL DEFAULT ''`. Rà mọi phép `||` có cột nullable (dùng `concat()` hoặc `COALESCE`). Rà mọi so sánh `= ''` và `IS NULL`.

### 6.6 Xử lý lỗi dựa trên statement-level rollback

**Hiện tượng.** Batch import chạy đúng trên Oracle; sau khi chuyển, mỗi lần gặp một dòng lỗi thì **cả lô** mất, log đầy "current transaction is aborted".

**Cơ chế.** Mục 5.3. Oracle rollback riêng câu lệnh lỗi [O6]; PostgreSQL đánh hỏng cả transaction.

**Xử lý.** Theo thứ tự ưu tiên: (1) viết lại để không cần lỗi làm luồng điều khiển (`INSERT … ON CONFLICT DO NOTHING/UPDATE`, kiểm tra trước bằng dữ liệu staging); (2) `SAVEPOINT` cho từng dòng, chấp nhận chi phí subtransaction; (3) với JDBC, tham số `autosave` của driver PostgreSQL tự làm việc (2). ◇ Đừng bật (3) toàn cục mà không đo.

### 6.7 Kiểu dữ liệu ánh xạ "đúng cú pháp, sai chi phí"

**Hiện tượng.** Sau migration, join giữa hai bảng lớn chậm bất thường; kích thước database lớn hơn dự tính.

**Cơ chế.** Mục 5.5 và 5.2: `NUMBER` → `numeric` cho khoá; một bên `numeric`, một bên `bigint` khiến join phải ép kiểu và có thể không dùng được index; `DATE` → `timestamp` nhưng ứng dụng so sánh với tham số kiểu `date`.

**Xử lý.** Lập bảng ánh xạ kiểu theo **từng cột** dựa trên dữ liệu thật (min, max, có phần thập phân không, có giờ khác 00:00:00 không) trước khi sinh DDL. Bảo đảm khoá ngoại cùng kiểu với khoá chính. Sau khi nạp, kiểm plan của các truy vấn chính để tìm ép kiểu ngầm.

---

## 7. Phòng thí nghiệm

> [!info] Phần PostgreSQL ĐÃ chạy; phần Oracle CHƯA chạy
> - Tôi đã chạy toàn bộ khối lệnh PostgreSQL dưới đây ngày 2026-12-23 trên **PostgreSQL 16.16** (gói Ubuntu 24.04) và ghi lại kết quả quan sát.
> - Các lệnh Oracle **chưa chạy**: sandbox không cài được Oracle. Kết quả Oracle là **kỳ vọng theo tài liệu**; hãy tự chạy trên Oracle Free.
> - RAC và Data Guard không có lab.

**Lab 1 — Chuỗi rỗng.**

```sql
-- PostgreSQL (đã chạy)
SELECT '' IS NULL, 'a' || NULL, length(''), coalesce('', 'x') = '';
--      f          NULL         0           t
CREATE TABLE t_e (id int, name varchar(10) NOT NULL);
INSERT INTO t_e VALUES (1, '');                -- thành công
SELECT count(*) FROM t_e WHERE name = '';      -- 1

-- Oracle (chưa chạy; kỳ vọng)
SELECT CASE WHEN '' IS NULL THEN 'NULL' ELSE 'NOT NULL' END, 'a' || NULL, LENGTH('') FROM dual;
--      NULL                                                  a            (null)
CREATE TABLE t_e (id NUMBER, name VARCHAR2(10) NOT NULL);
INSERT INTO t_e VALUES (1, '');                -- kỳ vọng ORA-01400: cannot insert NULL
```

**Lab 2 — `DATE`.**

```sql
-- PostgreSQL (đã chạy)
SELECT pg_typeof(date '2026-12-23' + 1), date '2026-12-23' + 1;   -- date | 2026-12-24
SELECT '2026-12-23 14:30:00'::date;                                -- 2026-12-23  (mất giờ)

-- Oracle (chưa chạy; kỳ vọng)
ALTER SESSION SET nls_date_format = 'YYYY-MM-DD HH24:MI:SS';
SELECT SYSDATE, SYSDATE + 1, SYSDATE + 1/24, TRUNC(SYSDATE) FROM dual;
-- cùng giờ hôm nay, cùng giờ ngày mai, một giờ sau, 00:00:00 hôm nay
```

**Lab 3 — DDL và ranh giới transaction.**

```sql
-- PostgreSQL (đã chạy)
BEGIN; CREATE TABLE t_ddl (x int); INSERT INTO t_ddl VALUES (1); ROLLBACK;
SELECT to_regclass('t_ddl');                   -- NULL: bảng không tồn tại

-- Oracle (chưa chạy; kỳ vọng)
CREATE TABLE t_a (x NUMBER);
INSERT INTO t_a VALUES (1);
CREATE TABLE t_b (x NUMBER);                   -- commit ngầm cả câu INSERT ở trên
ROLLBACK;
SELECT COUNT(*) FROM t_a;                      -- kỳ vọng 1
```

**Lab 4 — Lỗi giữa transaction.**

```sql
-- PostgreSQL (đã chạy)
CREATE TABLE t_u (id int PRIMARY KEY);
BEGIN; INSERT INTO t_u VALUES (1); INSERT INTO t_u VALUES (1); INSERT INTO t_u VALUES (2); COMMIT;
-- câu 2: ERROR duplicate key; câu 3: ERROR current transaction is aborted; COMMIT thực chất là ROLLBACK
SELECT count(*) FROM t_u;                      -- 0
BEGIN; INSERT INTO t_u VALUES (1); SAVEPOINT s; INSERT INTO t_u VALUES (1); ROLLBACK TO s;
INSERT INTO t_u VALUES (2); COMMIT;
SELECT count(*) FROM t_u;                      -- 2

-- Oracle (chưa chạy; kỳ vọng): ba câu INSERT rồi COMMIT, không savepoint → 2 hàng (1 và 2)
```

**Lab 5 — Sequence.**

```sql
-- PostgreSQL (đã chạy)
CREATE SEQUENCE s1;
SELECT nextval('s1');                          -- 1
BEGIN; SELECT nextval('s1'); ROLLBACK;         -- 2, rồi rollback
SELECT nextval('s1');                          -- 3: rollback không trả số
SELECT seqcache FROM pg_sequence WHERE seqrelid = 's1'::regclass;   -- 1

-- Oracle (chưa chạy; kỳ vọng)
CREATE SEQUENCE s1;
SELECT s1.NEXTVAL FROM dual;  ROLLBACK;  SELECT s1.NEXTVAL FROM dual;   -- 1 rồi 2
SELECT cache_size FROM user_sequences WHERE sequence_name = 'S1';       -- 20
```

**Lab 6 — Kích thước `numeric` và khoá chính trên bảng partition (PostgreSQL, đã chạy).**

```sql
SELECT pg_column_size(123456789::bigint), pg_column_size(123456789::numeric),
       pg_column_size(12345678901234567890123456789012345678::numeric);   -- 8 | 12 | 26
CREATE TABLE m (id bigint PRIMARY KEY, d date) PARTITION BY RANGE (d);
-- ERROR: unique constraint on partitioned table must include all partitioning columns
CREATE TABLE m2 (id bigint, d date, PRIMARY KEY (id, d)) PARTITION BY RANGE (d);
CREATE TABLE m2_p1 PARTITION OF m2 FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
INSERT INTO m2 VALUES (1, '2028-01-01');
-- ERROR: no partition of relation "m2" found for row
```

Lưu ý: `pg_column_size` trên hằng số tính cả header 4 byte của kiểu độ dài thay đổi; khi lưu trong bảng, giá trị ngắn dùng header 1 byte nên chênh lệch thực tế nhỏ hơn. ◇

**Lab 7 — Partition trên Oracle (chưa chạy; cần bản có tính năng Partitioning).**

```sql
CREATE TABLE ev (id NUMBER, created DATE, payload VARCHAR2(100))
PARTITION BY RANGE (created) INTERVAL (NUMTOYMINTERVAL(1,'MONTH'))
(PARTITION p0 VALUES LESS THAN (DATE '2026-01-01'));
ALTER TABLE ev ADD CONSTRAINT ev_pk PRIMARY KEY (id);          -- global index
INSERT INTO ev VALUES (1, DATE '2026-03-15', 'a');             -- kỳ vọng: tự tạo partition tháng 3
INSERT INTO ev VALUES (2, DATE '2026-04-15', 'b'); COMMIT;
SELECT partition_name, high_value FROM user_tab_partitions WHERE table_name = 'EV';
ALTER TABLE ev DROP PARTITION FOR (DATE '2026-03-15');
SELECT index_name, status FROM user_indexes WHERE table_name = 'EV';   -- kỳ vọng UNUSABLE
-- lặp lại với:  … DROP PARTITION FOR (…) UPDATE INDEXES;              -- kỳ vọng VALID
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "RAC là cluster shared-nothing, mỗi node giữ một phần dữ liệu?"
> Ngược lại: shared-everything. Mọi instance thấy toàn bộ dữ liệu trên shared storage; cái được chia là CPU và bộ nhớ. [RA1]

> [!question]- "Thêm node RAC là tăng thông lượng ghi tuyến tính?"
> Chỉ khi các node không tranh cùng block. Tải dồn vào vài block nóng sẽ chậm đi vì chi phí chuyển block. [R2]

> [!question]- "RAC thay được Data Guard?"
> RAC chỉ có một bản dữ liệu; nó không bảo vệ khỏi mất storage, mất site hay xoá nhầm. [RA1]

> [!question]- "Maximum Availability nghĩa là không bao giờ mất dữ liệu?"
> Chỉ khi còn standby đồng bộ tại thời điểm primary hỏng; mất standby thì primary chạy tiếp không được bảo vệ. [DG1]

> [!question]- "Standby đồng bộ nên đọc từ standby luôn thấy dữ liệu mới nhất?"
> Đồng bộ là về việc redo đã tới nơi; áp redo là bước sau. [DG1][DG2]

> [!question]- "Partition là để truy vấn nhanh hơn?"
> Lợi ích chắc chắn nhất là **quản lý vòng đời** dữ liệu (drop, exchange partition). Truy vấn chỉ nhanh hơn khi có pruning; truy vấn không có điều kiện trên partitioning key đi qua local index có thể chậm hơn vì phải dò nhiều cây. ◇

> [!question]- "Công cụ chuyển đổi chạy không lỗi nghĩa là migration xong?"
> Công cụ chuyển cú pháp. Chuỗi rỗng, `DATE`, ranh giới transaction, xử lý lỗi là ngữ nghĩa: không lỗi biên dịch, sai lúc chạy.

> [!question]- "`NUMBER` cứ chuyển thành `numeric` là an toàn nhất?"
> An toàn về giá trị, đắt về hiệu năng với cột khoá và cột đếm. Chọn theo dữ liệu thật.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Trong RAC hai node, instance 1 sửa block B và chưa commit. Instance 2 chạy `SELECT` cần hàng trong B. Mô tả đường đi.
> Instance 2 hỏi GCS; GRD cho biết instance 1 giữ B ở mode exclusive. Instance 1 dựng bản consistent-read của B (áp undo của nó) và LMS gửi bản đó qua interconnect. Instance 2 không đọc đĩa và không cần undo của instance 1.

> [!question]- Câu 2. Vì sao mỗi instance RAC cần undo tablespace và redo thread riêng, trong khi data file thì chung?
> Redo và undo là điểm ghi tuần tự nóng nhất; dùng chung sẽ thành nút cổ chai toàn cluster. Riêng từng instance thì commit không phải phối hợp. Recovery của instance chết đọc đúng redo thread của nó.

> [!question]- Câu 3. Cấu hình Maximum Availability với `SYNC NOAFFIRM`. Kể một chuỗi sự kiện dẫn tới mất giao dịch đã commit.
> Standby nhận redo vào bộ nhớ và xác nhận; primary trả commit cho client; ngay sau đó site primary sập và standby mất điện trước khi ghi redo xuống standby redo log.

> [!question]- Câu 4. Bảng `orders` partition theo `created` (range, theo tháng), khoá chính `id`. Vì sao khoá chính phải là global index trên Oracle, và PostgreSQL xử lý thế nào?
> Local unique index đòi partitioning key nằm trong khoá; `id` một mình thì không. Oracle dùng global index (và chịu rủi ro `UNUSABLE` khi bảo trì). PostgreSQL bắt khoá chính chứa `created`: `(id, created)`, tức không cưỡng chế được `id` duy nhất toàn bảng.

> [!question]- Câu 5. Đoạn code: `first_name || ' ' || middle_name || ' ' || last_name`, `middle_name` thường trống. Kết quả trên Oracle và PostgreSQL sau migration?
> Oracle: nối bình thường (NULL coi như rỗng trong phép nối), có hai dấu cách liền. PostgreSQL: nếu `middle_name` là NULL thì cả biểu thức thành NULL. Sửa bằng `concat_ws(' ', …)` hoặc `COALESCE`.

> [!question]- Câu 6. Vì sao "bắt lỗi trùng khoá rồi update" phải viết lại khi sang PostgreSQL?
> Lỗi làm transaction PostgreSQL vào trạng thái aborted; câu update sau đó bị từ chối. Dùng `INSERT … ON CONFLICT DO UPDATE` hoặc savepoint quanh câu insert.

---

## 10. Checklist thực hành

**RAC**
- [ ] Tải được chia theo dịch vụ sao cho mỗi instance chủ yếu chạm dữ liệu riêng.
- [ ] Index trên khoá tăng dần của bảng insert-nặng đã được rải (hash partition hoặc sequence `SCALE`); sequence có `CACHE` đủ lớn.
- [ ] Có giám sát các wait event họ `gc`.

**Data Guard**
- [ ] Protection mode được chọn từ yêu cầu nghiệp vụ và được ghi lại cùng hệ quả khi mất standby.
- [ ] Có cảnh báo khi primary đang chạy hạ cấp và khi độ trễ apply vượt ngưỡng.
- [ ] `FORCE LOGGING` bật trên primary; đã diễn tập switchover.
- [ ] Truy vấn đưa sang standby đều chịu được dữ liệu trễ.

**Partitioning**
- [ ] Mỗi lệnh bảo trì partition có `UPDATE INDEXES` hoặc mọi index là local.
- [ ] Truy vấn chính có điều kiện trực tiếp trên partitioning key; đã xem `Pstart`/`Pstop`.

**Migration sang PostgreSQL**
- [ ] Có quy ước duy nhất cho "chuỗi trống" và có constraint cưỡng chế.
- [ ] Bảng ánh xạ kiểu theo từng cột, dựa trên dữ liệu thật (`NUMBER`, `DATE`, `TIMESTAMP(9)`).
- [ ] Đã rà mọi chỗ dùng lỗi làm luồng điều khiển, mọi DDL nằm giữa DML, mọi autonomous transaction, mọi biến package.
- [ ] Mỗi hint trong code cũ có một ghi chú "bài toán gốc là gì" và cách giải mới.
- [ ] Kiểm thử bằng **so sánh kết quả** hai hệ trên cùng dữ liệu, không chỉ bằng "chạy không lỗi".

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/03-Relational/Oracle/REL-ORA-01-Oracle-Kien-Truc-Instance-Va-Database]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-02-Oracle-Read-Consistency-Va-Undo]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Định nghĩa RAC; shared storage; redo thread và undo riêng; cache fusion do GCS, GES, GRD hỗ trợ; interconnect riêng; Clusterware, SCAN, dịch vụ, FAN, Application Continuity; cần Data Guard cho thảm hoạ | RA1 |
| GRD phân tán trên các instance, khoảng 10% SGA; chuyển block qua mạng riêng thường nhanh hơn đọc đĩa; gửi cả ảnh nhất quán | RA2 (tài liệu 19c) |
| Vai trò LMON, LMD (deadlock phân tán), LMS (truyền block), LCK0; LGnn không dùng khi có đích SYNC; TTnn cho ASYNC, NSSn cho SYNC; MRP0 | RB |
| Mode N/S/X; past image; ba kịch bản đọc–đọc, ghi–đọc, ghi–ghi; PI bỏ khi block đã lên đĩa | RK (nguồn bên thứ ba) |
| Mô tả `gc buffer busy acquire`, `gc current block busy` (redo flush) | R2 |
| SMON của instance khác recover instance chết | O2 |
| Ba loại standby; Redo Apply, SQL Apply; real-time apply từ standby redo log; tự xử lý gap; switchover/failover; broker và fast-start failover; tối đa 30 đích; kết hợp RAC | DG2 |
| Ba protection mode: transport bắt buộc, điều kiện commit, hành vi khi mất standby, mặc định; FastSync; rủi ro `NOAFFIRM`; khuyên hai standby cho Maximum Protection; commit bất đồng bộ không được bảo vệ | DG1 |
| Chiến lược partition; chín tổ hợp composite; interval tự tạo partition; reference; local/global index, điều kiện unique của local; global hash rải tranh chấp; thao tác làm `UNUSABLE` và `UPDATE INDEXES`; pruning, partition-wise join; ngưỡng 2 GB; khoảng một triệu partition | PT1 |
| PostgreSQL 19: phương pháp partition; khoá unique phải chứa partition key; không tự tạo partition; pruning lúc plan và lúc chạy | P2 |
| Chuỗi rỗng là null và cảnh báo kèm theo; mọi toán tử trừ nối chuỗi trả null; `DECODE` coi hai null bằng nhau | N1 |
| `DATE` 7 byte có giờ phút giây, cộng số là cộng ngày; `TIMESTAMP` 0–9, mặc định 6; `NUMBER` precision 1–38, scale −84..127, 1–22 byte; `BOOLEAN` | N2 |
| Mặc định sequence (CACHE 20, NOORDER, NOCYCLE); không transactional; mất cache khi hỏng; `SCALE`; khuyên `CACHE` cho RAC | N3 |
| Transaction bắt đầu ngầm; commit ngầm trước và sau DDL; statement-level rollback; autonomous transaction | O6 |
| Hint là comment chỉ đạo optimizer | O7 |
| PostgreSQL: `''` khác NULL; `DATE` → `timestamp`; `NUMBER` → `numeric`; `nextval('seq')`; DUAL, `(+)`, `ROWNUM`, `CONNECT BY`, `NVL`, `DECODE`; autocommit ngoài `BEGIN`; `STRICT`; ora2pg, orafce | W1 |
| ora2pg là công cụ tự do chuyển database Oracle sang schema tương thích PostgreSQL | A1 |
| Kết quả các lệnh PostgreSQL trong Lab 1–6 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| ◇ Kết quả `'a' \|\| NULL`, `LENGTH('')`, insert `''` vào `NOT NULL` trên Oracle; phép trừ hai `DATE`; `SYSDATE`; sequence cache theo session của PostgreSQL; `ORDER` trong RAC; cách chuyển package, autonomous transaction; `autosave` của JDBC; tương ứng `synchronous_commit`; `PROTECTION_LEVEL`; `V$SEGMENT_STATISTICS`; pruning mất khi bọc hàm; bảng 5.7 | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **RA1** — Oracle RAC Administration and Deployment Guide 26ai, *Introduction to Oracle RAC*: https://docs.oracle.com/en/database/oracle/oracle-database/26/racad/introduction-to-oracle-rac.html
- **RA2** — Cùng chương, bản 19c: https://docs.oracle.com/en/database/oracle/oracle-database/19/racad/introduction-to-oracle-rac.html
- **RB** — Database Reference 26ai, *Background Processes*: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/background-processes.html
- **RK** — Rackspace, *Understanding Cache Fusion in RAC*: https://www.rackspace.com/blogs/understanding-cache-fusion-in-rac/
- **R2** — Database Reference, *Descriptions of Wait Events*: https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/descriptions-of-wait-events.html
- **O2** — Concepts, *Process Architecture*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/process-architecture.html
- **O4** — Concepts, *Physical Storage Structures*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/physical-storage-structures.html
- **O6** — Concepts, *Transactions*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/transactions.html
- **O7** — Concepts, *SQL*: https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/sql.html
- **DG1** — Data Guard Concepts and Administration, *Oracle Data Guard Protection Modes*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sbydb/oracle-data-guard-protection-modes.html
- **DG2** — Data Guard Concepts and Administration, *Introduction to Oracle Data Guard*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sbydb/introduction-to-oracle-data-guard-concepts.html
- **PT1** — VLDB and Partitioning Guide, *Partitioning Concepts*: https://docs.oracle.com/en/database/oracle/oracle-database/26/vldbg/partition-concepts.html
- **N1** — SQL Language Reference, *Nulls*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Nulls.html
- **N2** — SQL Language Reference, *Data Types*: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Data-Types.html
- **N3** — SQL Language Reference, `CREATE SEQUENCE`: https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/CREATE-SEQUENCE.html
- **W1** — PostgreSQL wiki, *Oracle to Postgres Conversion*: https://wiki.postgresql.org/wiki/Oracle_to_Postgres_Conversion
- **P2** — PostgreSQL documentation (bản `current`, PostgreSQL 19), *Table Partitioning*: https://www.postgresql.org/docs/current/ddl-partitioning.html
- **A1** — Ora2Pg documentation: https://ora2pg.darold.net/documentation.html

> Lưu ý trung thực: (1) **Không lệnh Oracle nào được chạy.** Phần PostgreSQL chạy thật trên 16.16, không phải 19; các hành vi được thử (chuỗi rỗng, `date`, DDL trong transaction, transaction aborted, sequence, ràng buộc khoá trên bảng partition) là hành vi nền tảng lâu đời, nhưng tôi không kiểm lại trên 19. (2) Cơ chế chi tiết của cache fusion (mode N/S/X, past image, ba kịch bản) lấy từ một bài bên thứ ba (RK) không ghi tác giả và ngày; tài liệu chính thức tôi mở được chỉ mô tả ở mức tổng quan, cộng với mô tả wait event xác nhận gián tiếp bước "redo flush trước khi chuyển". (3) Trang giới thiệu RAC 26ai và 19c bị cắt bớt khi đọc; số instance tối đa của RAC và mô tả chính thức về instance recovery trong RAC không nằm trong phần tôi đọc được nên không nêu. (4) Trang *Background Processes* không có RFS, NSA trong phần tôi đọc được nên bài không gọi tên tiến trình nhận redo trên standby. (5) Tôi không xác minh được Oracle Free có bao gồm Partitioning, RAC hay Data Guard; Lab 7 ghi điều kiện "cần bản có tính năng Partitioning". (6) Trang tài liệu ora2pg tôi mở chỉ có phần giới thiệu, nên bài không nêu chi tiết ánh xạ kiểu hay tuỳ chọn của công cụ. (7) Tài liệu Oracle từ lâu cảnh báo hành vi "chuỗi rỗng là NULL" có thể đổi; tôi không tìm thấy thông báo nào rằng nó đã đổi ở 26ai.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03 Oracle: redo, khoá và optimizer]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-05-Oracle-Index-Va-Access-Path|REL-ORA-05 Oracle: index và access path]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11 Mở rộng và HA: ProxySQL, InnoDB Cluster, Router, Vitess]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
