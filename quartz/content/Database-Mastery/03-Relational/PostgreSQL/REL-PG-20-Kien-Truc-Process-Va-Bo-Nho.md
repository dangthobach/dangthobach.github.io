---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, process-model, shared-memory, shared-buffers, work-mem, memory-context, connection-pooling, checkpointer, learning]
aliases: [PostgreSQL process architecture, PostgreSQL kiến trúc process, postmaster backend, PostgreSQL shared memory, work_mem, vì sao kết nối PostgreSQL đắt]
---

# REL-PG-20 — PostgreSQL: kiến trúc process và bộ nhớ

> **Bài này dành cho ai?** Bạn đã viết SQL và đọc `EXPLAIN` thành thạo, nhưng chưa có hình dung rõ về thứ đang chạy trên máy chủ: có bao nhiêu process, chúng chia nhau bộ nhớ thế nào, và vì sao mọi tài liệu đều bảo "đừng mở nhiều kết nối".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Relational, track PostgreSQL. Bản đồ các họ database: [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]. Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một kết nối là một process. Vậy process đó dùng chung gì và giữ riêng gì?
> 2. Vì sao mở một kết nối đắt gấp cả trăm lần chạy một truy vấn đơn giản?
> 3. `work_mem = 64MB` và 200 kết nối: trần bộ nhớ thật sự là bao nhiêu?
> 4. Vì sao một backend bị `kill -9` làm **mọi** kết nối khác rớt theo?
> 5. `top` báo mỗi backend dùng 2 GB RAM. Con số đó sai ở đâu?
> 6. Lỗi `out of shared memory` xuất hiện khi máy còn trống 50 GB RAM. Thứ gì đã hết?

> [!summary] TL;DR (8 dòng)
> 1. Một instance PostgreSQL là **một nhóm process** dùng chung **một vùng shared memory**; không có thread dùng chung heap như trong JVM.
> 2. **postmaster** lắng nghe cổng, sinh một **backend process** cho mỗi kết nối, và giám sát mọi process con. [P1][P9]
> 3. Shared memory được cấp **một lần lúc khởi động**, kích thước cố định: `shared_buffers`, WAL buffers, lock table, ProcArray, SLRU… Muốn đổi phải restart. [P3]
> 4. Mỗi backend có bộ nhớ **cục bộ** tổ chức thành cây **memory context**: cache catalog sống suốt đời kết nối, bộ nhớ truy vấn được giải phóng theo từng context. [P12]
> 5. `work_mem` là hạn mức cho **mỗi node sort/hash**, không phải mỗi truy vấn hay mỗi kết nối. [P3]
> 6. Việc ghi đĩa được chia cho các process phụ trợ: **checkpointer**, **background writer**, **walwriter**; backend chỉ bắt buộc tự flush WAL lúc commit. [P7][P9]
> 7. Một process chết bất thường thì postmaster **cho tất cả thoát** và chạy crash recovery, vì không thể tin shared memory còn nguyên vẹn. [P8]
> 8. Kết nối đắt vì ba thứ: tạo process, làm ấm cache riêng, và chi phí mà **mỗi kết nối thêm vào cho mọi kết nối khác**. Lời giải là connection pool. [P13]

---

## 0. Ẩn dụ: một xưởng thủ công có kho chung

Hình dung một xưởng mà mỗi khách hàng được giao **riêng một người thợ** suốt thời gian họ ở xưởng.

| Ở xưởng | Trong PostgreSQL |
|---|---|
| Người gác cổng nhận khách và gọi thợ mới | postmaster sinh backend |
| Mỗi khách một người thợ riêng | Mỗi kết nối một backend process |
| Kho vật liệu chung, có sổ ghi ai đang giữ kệ nào | Shared memory: buffer pool, lock table |
| Bàn làm việc và sổ tay riêng của từng thợ | Bộ nhớ cục bộ: `work_mem`, catalog cache |
| Thợ mới phải chép lại danh mục vật liệu vào sổ tay | Backend mới nạp relcache/catcache |
| Đội dọn kho, đội ghi sổ cái chạy nền | checkpointer, bgwriter, walwriter, autovacuum |
| Một thợ gục ngã giữa lúc đang sửa sổ kho: cả xưởng dừng, kiểm kê lại | Một backend crash: mọi process thoát, crash recovery |

Điểm mấu chốt của ẩn dụ: thợ **không dùng chung sổ tay**. Mười nghìn khách là mười nghìn sổ tay, và gọi một thợ mới luôn tốn công hơn nhờ một thợ đang rảnh.

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành là **PostgreSQL 19** (19.0, phát hành 2026-11-19). Các nhánh còn hỗ trợ: 19, 18 (18.7), 17 (17.12), 16 (16.16), 15 (15.20); 14 đã hết hỗ trợ từ 2026-11-12. [P16]
> - **18** đưa vào hệ **asynchronous I/O**: tham số `io_method` (mặc định `worker`), thêm loại process *io worker*, view `pg_aios`; `effective_io_concurrency` mặc định lên 16. [P14][P3]
> - **19** bỏ `io_workers`, thay bằng `io_min_workers` (2) và `io_max_workers` (8) để số io worker tự co giãn; nâng mặc định `max_locks_per_transaction` từ 64 lên **128**; tắt JIT theo mặc định. [P15][P3][P5]
> - **18** đổi view `pg_backend_memory_contexts`: bỏ cột `parent`, thêm `path` và `type`, `level` đếm từ 1. [P14] Lab trong bài chạy trên 16 nên còn dùng cột `parent`.
> - Mô hình **process-per-connection** không đổi qua các phiên bản này. [P1]

---

## 2. Bản đồ process

![[Database-Mastery/assets/dbm-rel-pg-20-process-va-shared-memory.svg]]

### 2.1 postmaster

Process đầu tiên của instance. Nó làm ba việc và cố tình **không làm gì khác** [P1][P9]:

1. Lắng nghe socket (TCP và Unix socket).
2. Với mỗi yêu cầu kết nối, sinh ra một backend process mới.
3. Khởi động và giám sát các process phụ trợ; khi một process con chết, quyết định khởi động lại nó hay khởi động lại cả instance.

Tài liệu gọi đây là mô hình "process per user": mỗi client nối với đúng một backend. [P1] Trên Unix việc sinh process dùng `fork()` [K1], nên backend thừa hưởng sẵn ánh xạ tới shared memory của postmaster mà không phải nạp lại.

postmaster gần như không chạm vào shared memory. Đó là chủ ý thiết kế, ghi ngay trong chú thích của `postmaster.c` [K2]: nếu một backend làm hỏng shared memory, postmaster vẫn còn nguyên để dọn dẹp và khởi động lại.

### 2.2 Backend

Process phục vụ một phiên làm việc của client. [P9] Nó nhận chuỗi SQL dạng văn bản, tự parse, lập plan, thực thi rồi trả kết quả qua kết nối. [P1] Mọi việc của một truy vấn chạy trên **một** process đó, trừ khi planner chọn parallel query và mượn thêm *parallel worker*.

### 2.3 Process phụ trợ

| Process | Việc | Vì sao tách riêng |
|---|---|---|
| **checkpointer** | Thực hiện checkpoint: ghi mọi page bẩn xuống đĩa và ghi một bản ghi checkpoint vào WAL [P7][P9] | Checkpoint là điểm bắt đầu của crash recovery; I/O của nó được rải đều theo `checkpoint_completion_target` (0.9) để không tạo đỉnh [P7] |
| **background writer** | Thức dậy định kỳ (`bgwriter_delay` 200 ms), ghi một ít page bẩn có khả năng sắp bị thay thế, tối đa `bgwriter_lru_maxpages` (100) mỗi vòng [P3][P9][P11] | Để backend cần buffer trống tìm được buffer sạch, khỏi phải tự ghi |
| **walwriter** | Ghi WAL từ WAL buffers ra file theo chu kỳ `wal_writer_delay` (200 ms) [P6][P9] | Giảm việc backend phải tự ghi; là nơi commit bất đồng bộ được làm bền |
| **autovacuum launcher + worker** | Launcher luôn chạy khi autovacuum bật; worker làm vacuum và analyze [P9] | Dọn tuple chết và cập nhật thống kê mà không cần người gọi |
| **startup** | Phát lại WAL khi crash recovery và trên replica [P9] | |
| **archiver**, **logger** | Chép WAL segment đã đầy ra kho lưu trữ; ghi log ra file [P9] | Chỉ chạy khi được bật |
| **walsender / walreceiver** | Gửi và nhận WAL cho replication [P9] | walsender thực chất là một backend đặc biệt |
| **walsummarizer** | Tóm tắt WAL cho incremental backup (từ 17) [P9] | |
| **io worker** | Thực hiện I/O bất đồng bộ thay backend khi `io_method = worker` (từ 18) [P3][P14] | |
| **background worker** | Chạy code hệ thống hoặc extension: parallel query, logical replication [P9] | Tổng số bị chặn bởi `max_worker_processes` (8) [P3] |

Kiểm tra trên máy bạn: cột `backend_type` của `pg_stat_activity` liệt kê đúng các loại này. [P10]

---

## 3. Shared memory: cấp một lần, kích thước cố định

Theo mặc định PostgreSQL xin hệ điều hành một vùng `mmap` ẩn danh lớn và một segment System V rất nhỏ (cỡ vài chục byte). [P8] Kích thước vùng này được tính từ cấu hình **lúc khởi động** và không thay đổi sau đó. Vì thế gần như mọi tham số quyết định kích thước shared memory (`shared_buffers`, `max_connections`, `max_locks_per_transaction`, `wal_buffers`, `max_worker_processes`…) đều chỉ đổi được bằng restart. [P3][P4][P5][P6]

### 3.1 `shared_buffers`: buffer pool

Thành phần lớn nhất. [P9] Gồm ba cấu trúc:

- **Buffer blocks:** mảng các page 8 kB.
- **Buffer descriptors:** mỗi buffer một header nhỏ ghi page nào đang nằm trong đó, số pin, `usage_count`, cờ bẩn. Trong lab, 128 MB `shared_buffers` (16384 buffer) đi kèm đúng 1024 kB descriptor, tức 64 byte mỗi buffer.
- **Bảng băm ánh xạ** `(relation, fork, block) → buffer id`, chia thành nhiều phân vùng, mỗi phân vùng một lock riêng để nhiều backend tra cứu song song. [P11]

Hai loại "khoá" trên buffer cần phân biệt [P11]:

| | Pin | Content lock |
|---|---|---|
| Ý nghĩa | "Tôi đang dùng buffer này, đừng thay nó bằng page khác" | "Tôi đang đọc/sửa nội dung page" |
| Dạng | Bộ đếm tham chiếu | Shared / exclusive (từ 19 có thêm share-exclusive) |
| Giữ bao lâu | Có thể lâu (suốt một lần scan page) | Rất ngắn |

**Thay thế buffer: clock sweep.** Khi cần một buffer cho page mới, backend chạy thuật toán sau [P11]:

1. Lấy buffer tại vị trí "kim đồng hồ" `nextVictimBuffer`, rồi dịch kim.
2. Nếu buffer đang bị pin hoặc `usage_count > 0`: giảm `usage_count` đi 1, quay lại bước 1.
3. Nếu không: pin buffer đó và dùng nó (ghi nội dung cũ xuống đĩa trước nếu đang bẩn).

`usage_count` tăng mỗi lần buffer được pin, tới một giới hạn nhỏ (`BM_MAX_USAGE_COUNT = 5`) [K3]. Đây là xấp xỉ của LRU với chi phí O(1) cho mỗi lần truy cập: không có danh sách liên kết nào phải sắp lại khi đọc một page, chỉ một phép tăng bộ đếm.

**Buffer ring.** Một lần sequential scan bảng lớn (hơn 1/4 `shared_buffers`) sẽ đẩy hết page nóng ra khỏi buffer pool nếu để mặc. PostgreSQL tránh bằng cách cho các thao tác quét lớn dùng một vòng buffer nhỏ riêng: cho sequential scan lớn là 256 kB ở bản 17 trở về trước; từ 18 là 256 kB cộng phần cho I/O đồng thời (`io_combine_limit × effective_io_concurrency`), bị chặn bởi hạn mức pin của mỗi backend [K8]. Cho ghi hàng loạt như `COPY` là 16 MB (không quá 1/8 `shared_buffers`) [P11], và cho VACUUM là `vacuum_buffer_usage_limit` (mặc định 2 MB) [K6]. README của buffer manager vẫn ghi 256 KB cho sequential scan, không phản ánh phần cộng thêm từ bản 18.

**Double buffering.** PostgreSQL đọc ghi file qua page cache của hệ điều hành, nên một page có thể nằm ở cả hai nơi. Tài liệu khuyên bắt đầu ở 25% RAM trên máy chuyên dụng và nói rằng vượt 40% hiếm khi có lợi. [P3] Mặc định 128 MB chỉ phù hợp để khởi động được trên máy nhỏ.

### 3.2 WAL buffers

Vùng đệm cho bản ghi WAL chưa được ghi ra file. Mặc định `wal_buffers = -1`, nghĩa là 1/32 `shared_buffers`, tối thiểu 64 kB và tối đa một WAL segment (thường 16 MB). [P6] Backend chèn bản ghi vào đây trong lúc đang giữ exclusive lock trên page dữ liệu, nên thao tác chèn phải nhanh; nếu hết chỗ, chính backend đó phải ghi bớt buffer ra file. [P7]

### 3.3 Lock table

Bảng băm chứa các **heavyweight lock** (khoá bảng, khoá hàng đang chờ, advisory lock…). Kích thước cố định: có chỗ cho `max_locks_per_transaction` đối tượng cho **mỗi** server process hoặc prepared transaction. [P5] Đây là **tổng chung**, không phải hạn mức từng transaction: một transaction có thể khoá nhiều hơn con số đó miễn là cả bảng còn chỗ. Số mục danh nghĩa là `max_locks_per_transaction × (số slot process + max_prepared_transactions)` [K7]. Bản 19 đổi cách cấp phát lock table: để giữ cùng sức chứa như bản cũ, giá trị đặt phải gấp đôi [P15]. Khi bảng đầy, lỗi là `out of shared memory` (xem vấn đề 5).

### 3.4 ProcArray và các cấu trúc khác

- **ProcArray**: mỗi backend một phần tử, ghi XID đang chạy và `xmin` của nó [K4]. Để tạo một MVCC snapshot, backend phải biết tập transaction nào đang chạy, và nguồn dữ liệu là mảng này. Kích thước tính theo số slot process (gồm `max_connections`, các worker, walsender) cộng `max_prepared_transactions`. [K4]
- **SLRU**: các cache nhỏ cho trạng thái commit (`pg_xact`), subtransaction, multixact. Trong lab chúng hiện ra với tên `Xact`, `Subtrans`, `MultiXactMember`, `CommitTs`.
- **Thống kê tích luỹ** (`Shared Memory Stats`), hàng đợi thông báo vô hiệu cache, trạng thái checkpointer, replication slot.
- **Semaphore**: mỗi slot kết nối, autovacuum worker, walsender, worker process cần một semaphore. [P8]

View `pg_shmem_allocations` liệt kê từng vùng theo tên và kích thước (xem lab 1).

---

## 4. Bộ nhớ cục bộ của backend

![[Database-Mastery/assets/dbm-rel-pg-20-memory-context-va-work-mem.svg]]

### 4.1 Memory context: giải phóng theo vùng thay cho `free` từng khối

PostgreSQL không gọi `malloc`/`free` trực tiếp. Mọi cấp phát đi qua `palloc()`, và mỗi khối thuộc về một **memory context**. Các context tạo thành cây gốc là `TopMemoryContext`; xoá hoặc reset một context sẽ giải phóng mọi khối trong nó và trong mọi context con. [P12]

Đây là cách một hệ thống viết bằng C tránh rò rỉ mà không cần garbage collector: khi truy vấn kết thúc hay lỗi, chỉ cần xoá context của truy vấn. Nếu bạn quen JVM, hãy nghĩ tới *region-based allocation*: thời gian sống của đối tượng gắn với vùng, không theo dõi từng đối tượng.

| Context | Chứa gì | Sống tới khi |
|---|---|---|
| `TopMemoryContext` | Gốc; dữ liệu sống mãi | Process thoát |
| `CacheMemoryContext` | relcache, catcache | Process thoát; **không bao giờ reset** |
| `MessageContext` | Lệnh vừa nhận từ client, parse tree, plan của lệnh đơn | Đầu mỗi vòng lặp nhận lệnh |
| `TopTransactionContext` | Trạng thái transaction | Transaction cấp cao nhất kết thúc |
| `PortalContext` và executor context con | Trạng thái thực thi một truy vấn | Truy vấn kết thúc |
| Per-tuple context | Kết quả tạm khi tính biểu thức | Trước mỗi tuple kế tiếp |
| `ErrorContext` | Dành sẵn vài kB để vẫn báo được lỗi khi hết bộ nhớ | Process thoát |

Nguồn của cả bảng: [P12].

Loại context mặc định là **AllocSet**: block đầu khoảng 8 kB, mỗi block sau gấp đôi tới một trần. Có ba loại chuyên dụng: *Slab* (khối cùng kích thước), *Generation* (khối có tuổi thọ gần nhau, kiểu FIFO), *Bump* (chỉ cấp, không bao giờ `pfree` từng khối, không có header). [P12]

### 4.2 Các hạn mức bộ nhớ cục bộ

| Tham số | Mặc định | Áp cho | Bẫy |
|---|---|---|---|
| `work_mem` | 4 MB | **Mỗi** thao tác sort hoặc hash trong một truy vấn, trước khi tràn ra file tạm | Một truy vấn có nhiều node; nhiều phiên chạy cùng lúc [P3] |
| `hash_mem_multiplier` | 2.0 | Node dựa trên hash được dùng `work_mem × hệ số` | [P3] |
| `maintenance_work_mem` | 64 MB | VACUUM, CREATE INDEX, ADD FOREIGN KEY; mỗi phiên một thao tác tại một thời điểm | Autovacuum có thể dùng tới `autovacuum_max_workers ×` giá trị này [P3] |
| `temp_buffers` | 8 MB | Buffer cho bảng tạm, **mỗi phiên** | Chỉ đổi được trước lần dùng bảng tạm đầu tiên [P3] |
| `logical_decoding_work_mem` | 64 MB | Mỗi kết nối replication | [P3] |

Parallel query nhân thêm: hạn mức áp cho **từng worker**, nên một node chạy với 4 worker có thể dùng tới 5 lần. [P3]

`work_mem` **không phải** trần cứng cho bộ nhớ của backend. Nó chỉ quyết định lúc nào sort chuyển sang external merge và lúc nào hash chia thành nhiều batch trên đĩa. Bộ nhớ cho catalog cache, plan cache, kết quả trung gian không thuộc sort/hash đều nằm ngoài hạn mức này.

### 4.3 Cache riêng của mỗi backend

Mỗi backend tự giữ bản sao những gì nó đã tra từ catalog:

- **catcache**: các hàng catalog (kiểu dữ liệu, hàm, toán tử…).
- **relcache**: mô tả đã dựng sẵn của từng bảng và index nó từng mở.
- **plan cache**: plan của prepared statement.

Chúng nằm trong `CacheMemoryContext`, chỉ lớn lên và không được chia sẻ giữa các backend. Khi ai đó đổi schema, các backend khác nhận thông báo vô hiệu qua hàng đợi trong shared memory và tự dựng lại mục tương ứng khi cần [K5].

---

## 5. Vòng đời một kết nối và một truy vấn

![[Database-Mastery/assets/dbm-rel-pg-20-vong-doi-ket-noi-va-truy-van.svg]]

**Mở kết nối** (trả một lần):

1. Bắt tay TCP, và TLS nếu bật.
2. postmaster sinh backend. [P1]
3. Backend đọc gói khởi động, đối chiếu `pg_hba.conf`, chạy xác thực (SCRAM mất vài lượt đi về; `authentication_timeout` mặc định 1 phút). [P4]
4. Backend đăng ký vào shared memory: nhận một slot trong ProcArray, một semaphore. [P8]
5. Nạp các mục cache khởi đầu, áp tham số theo role và database.
6. Gửi `ReadyForQuery` và ngồi chờ.

**Một truy vấn** [P2]:

1. **Parse**: kiểm tra cú pháp, tạo cây truy vấn.
2. **Rewrite**: áp các rule lưu trong catalog; view được mở thành truy vấn trên bảng gốc.
3. **Plan**: sinh các đường thực thi khả dĩ, ước lượng chi phí, chọn đường rẻ nhất.
4. **Execute**: đi qua cây plan, kéo từng hàng lên; sort, hash, join diễn ra ở đây.
5. **Commit**: ghi bản ghi commit vào WAL buffers rồi flush xuống đĩa trước khi trả lời (với `synchronous_commit = on`). [P6][P7]

Nhiều transaction commit sát nhau được gộp vào chung một lần flush (group commit), kể cả khi `commit_delay = 0`. [P7]

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — Vì sao kết nối đắt, và vì sao kết nối *nhàn rỗi* cũng đắt

**Hiện tượng.** Ứng dụng mở kết nối mới cho mỗi request thì thông lượng tụt hai bậc độ lớn. Riêng biệt với chuyện đó: tăng `max_connections` lên vài nghìn "cho chắc" làm các truy vấn đang chạy chậm đi, dù phần lớn kết nối không làm gì.

**Nguyên nhân ở mức cơ chế.** Có ba khoản phí khác nhau:

1. *Phí mở:* tạo process, xác thực, đăng ký vào shared memory, nạp cache. Trong lab 2, một truy vấn `SELECT` theo khoá chính mất 0,14 ms trên kết nối có sẵn, còn mở kết nối mất trung bình 7,1 ms (Unix socket, không TLS, không mật khẩu). TLS và SCRAM làm khoảng cách rộng hơn.
2. *Phí giữ:* bộ nhớ cục bộ của backend, đặc biệt catalog cache (vấn đề 3). Phân tích của Andres Freund đo được chi phí bộ nhớ thật của một kết nối dưới 2 MiB khi cấu hình đúng (có huge pages). [P13]
3. *Phí áp lên người khác:* để tạo snapshot, backend phải duyệt trạng thái của **mọi** kết nối. Cùng phân tích đó, trên PostgreSQL 12, với 1 kết nối hoạt động và 5.000 kết nối nhàn rỗi, khoảng một nửa thời gian CPU nằm trong hàm tạo snapshot; thông lượng của một kết nối đọc giảm từ khoảng 33 nghìn xuống 23 nghìn TPS, và xuống 14 nghìn TPS ở 10.000 kết nối nhàn rỗi. [P13]

**Hệ thống đã xử lý tới đâu.** Bài phân tích cho biết vấn đề snapshot được giải quyết trong PostgreSQL 14. [P13] Hai khoản phí còn lại là hệ quả trực tiếp của mô hình process-per-connection và vẫn còn nguyên.

**Cách đo.** `pgbench -C` (kết nối lại mỗi transaction) so với không `-C`; `log_connections` (từ 18 báo được thời lượng từng giai đoạn [P14]); đếm `state` trong `pg_stat_activity`.

**Cách xử lý.**
- Pool phía ứng dụng (HikariCP) với kích thước nhỏ và cố định. Số backend *đang thực thi* có ích bị chặn bởi số core và khả năng I/O, không phải bởi số request.
- Khi có nhiều instance ứng dụng, đặt thêm pooler phía server (PgBouncer, Odyssey) ở chế độ transaction. Cái giá: trạng thái gắn với phiên (bảng tạm, `SET` cấp phiên, advisory lock cấp phiên, và prepared statement tuỳ phiên bản pooler) không còn dùng tự do được. [P13]
- Giữ `max_connections` gần với nhu cầu thật; mỗi slot làm lớn ProcArray, lock table và số semaphore. [P5][P8]

### Vấn đề 2 — `work_mem` nhân lên, OOM killer, và sự cố lan ra cả instance

**Hiện tượng.** Một truy vấn báo cáo nặng chạy đồng thời vài chục bản. Kernel giết một backend. Mọi kết nối khác, kể cả những kết nối chỉ đang `SELECT 1`, nhận thông báo "terminating connection because of crash of another server process".

**Nguyên nhân.** Hai cơ chế ghép lại:

- Trần bộ nhớ sort/hash là `số node × (1 + số worker) × số phiên × work_mem` (hash nhân thêm `hash_mem_multiplier`). [P3] Không có hạn mức tổng nào ở cấp instance.
- Khi một backend chết vì tín hiệu, postmaster giả định nó có thể đã chết giữa lúc sửa shared memory, nên ra lệnh cho mọi process khác thoát, khởi tạo lại shared memory và chạy crash recovery. [P8] Lab 4 cho thấy đúng chuỗi sự kiện này.

Nếu bị giết là **postmaster** thì tệ hơn: không còn ai nhận kết nối mới và phải khởi động lại bằng tay. [P8]

**Giới hạn còn lại.** PostgreSQL không có cơ chế "giết riêng truy vấn tốn bộ nhớ nhất". `temp_file_limit` chỉ chặn dung lượng file tạm, không chặn RAM. [P3]

**Cách đo.** `EXPLAIN (ANALYZE)` in `Sort Method: external merge Disk: …` hoặc `quicksort Memory: …`, và `Batches` của node hash; `log_temp_files`; `pg_stat_database.temp_bytes`.

**Cách xử lý.**
- Đặt `work_mem` toàn cục thấp, nâng theo từng role hoặc từng transaction cho việc cần (`SET LOCAL work_mem`).
- Trên Linux: `vm.overcommit_memory = 2` để cấp phát thất bại thành lỗi `out of memory` trong **một** backend, thay cho việc bị OOM killer giết; và đặt `oom_score_adj = -1000` cho postmaster. [P8]
- Giới hạn số phiên chạy đồng thời bằng pool.

### Vấn đề 3 — Catalog cache phình trong từng backend

**Hiện tượng.** Hệ thống có hàng nghìn bảng (nhiều partition, hoặc schema-per-tenant). Bộ nhớ máy chủ tăng dần theo tuổi của kết nối trong pool, không theo tải.

**Nguyên nhân.** Mỗi backend dựng một mục relcache cho từng bảng và index nó chạm tới, giữ trong `CacheMemoryContext`, vốn không bao giờ reset. [P12] Kết nối trong pool sống hàng giờ nên dần dần mỗi backend chạm đủ mọi bảng. Trong lab 3, một backend mới có 1,3 MB memory context; sau khi `SELECT` trên 3.000 bảng (mỗi bảng có một index khoá chính) con số là **23 MB**, trong đó 19 MB thuộc `CacheMemoryContext` và các context con. Nhân với 200 kết nối là 4,6 GB không xuất hiện trong bất kỳ tham số cấu hình nào.

**Giới hạn.** Danh sách tham số của 19.0 không có tham số nào đặt trần cho relcache hay catcache [K6]. Bộ nhớ chỉ được trả khi backend thoát.

**Cách đo.** `pg_backend_memory_contexts` cho phiên hiện tại; `pg_log_backend_memory_contexts(pid)` ghi cây context của backend khác ra log server.

**Cách xử lý.** Đặt tuổi thọ tối đa cho kết nối trong pool (`maxLifetime` của HikariCP, `server_lifetime` của PgBouncer); giảm số backend bằng pooler; tránh số partition quá lớn khi truy vấn không prune được.

### Vấn đề 4 — Đo bộ nhớ của backend: RSS nói dối

**Hiện tượng.** `top` hoặc `ps` báo mỗi backend có RSS vài GB; cộng lại vượt xa RAM của máy.

**Nguyên nhân.** RSS của một process tính cả những trang shared memory mà process đó đã chạm tới. Một backend đọc qua nhiều page trong `shared_buffers` sẽ có RSS tiến dần tới kích thước `shared_buffers`, nhưng những trang đó là **cùng một** vùng nhớ vật lý dùng chung cho mọi backend. Trong lab 3, backend sau khi quét 3.000 bảng có `Rss` 90 MB, nhưng `Pss_Anon` (bộ nhớ riêng thật sự) chỉ 24 MB; 53 MB còn lại là phần shared memory được chia theo tỷ lệ.

**Cách đo đúng.** Đọc `/proc/<pid>/smaps_rollup` và nhìn `Pss_Anon` hoặc `Private_Dirty`; hoặc từ bên trong, `pg_backend_memory_contexts`.

**Liên quan: huge pages.** Với trang 4 kB, mỗi process cần bảng trang riêng để ánh xạ `shared_buffers`; đo trên 16.16 với `huge_pages = off`, một backend chạm đủ 1 GB buffer pool có `VmPTE` tăng từ 184 kB lên 2.148 kB, tức khoảng 2 MB cho mỗi GB. Nếu 200 backend đều chạm hết pool 32 GB thì bảng trang cộng lại khoảng 13 GB (ngoại suy, đây là trường hợp xấu nhất). Tài liệu cũng nêu huge pages làm bảng trang nhỏ đi [P3]. `huge_pages = try` (mặc định) dùng trang 2 MB nếu kernel đã dành sẵn; tính số trang cần bằng `postgres -C shared_memory_size_in_huge_pages`. [P3][P8] Trong lab, `huge_pages` là `try` nhưng sandbox không dành sẵn trang nào nên instance chạy với trang thường.

### Vấn đề 5 — `out of shared memory` khi RAM còn thừa

**Hiện tượng.** `ERROR: out of shared memory`, kèm gợi ý tăng `max_locks_per_transaction`, giữa lúc máy còn rất nhiều RAM trống.

**Nguyên nhân.** Thứ hết là **lock table**, một bảng băm kích thước cố định trong shared memory (mục 3.3). Mọi bảng, index, bảng TOAST mà một transaction chạm tới đều cần một mục, giữ tới cuối transaction. Các tình huống điển hình: truy vấn trên bảng có hàng nghìn partition mà không prune được; `pg_dump` hoặc migration tạo/xoá hàng nghìn đối tượng trong một transaction.

Lab 5 gặp đúng lỗi này một cách tình cờ: tạo bảng trong một khối `DO` duy nhất (một transaction), với mặc định `max_locks_per_transaction = 64` và `max_connections = 100` của bản 16, lỗi xuất hiện ở bảng thứ **2.142**. Mỗi `CREATE TABLE` có cột `text` và khoá chính khoá bốn relation (bảng, index khoá chính, bảng TOAST, index của TOAST), cùng với row type và ràng buộc khoá chính là sáu đối tượng khoá được cho mỗi bảng. Đếm `pg_locks` ngay trước ngưỡng cho khoảng 12.850 đối tượng khác nhau. Con số này **lớn hơn** dung lượng danh nghĩa `64 × 122 = 7.808` (122 = 100 kết nối + 3 autovacuum worker + 1 launcher + 8 worker process + 10 walsender): trên bản 16, bảng băm còn lấy được thêm từ phần shared memory dư [K7]. Vì thế đừng coi công thức là ngưỡng chính xác, và đừng mang ngưỡng 2.142 sang bản 19, nơi cách cấp phát đã đổi [P15].

**Giới hạn.** Tham số chỉ đổi được bằng restart, và trên standby phải bằng hoặc lớn hơn primary. [P5]

**Cách đo.** `SELECT count(*) FROM pg_locks` so với `max_locks_per_transaction × max_connections`. Đây chỉ là ước lượng thô: `pg_locks` có thể liệt kê nhiều mode cho cùng một đối tượng, và một phần khoá yếu nằm ở fast path, không chiếm chỗ trong bảng băm.

**Cách xử lý.** Chia thao tác DDL hàng loạt thành nhiều transaction; bảo đảm truy vấn trên bảng partition có điều kiện prune được; tăng tham số khi số partition lớn là chủ ý. Bản 19 đã nâng mặc định lên 128, nhưng vì cách cấp phát đổi nên 128 ở bản 19 chỉ tương đương sức chứa cỡ 64 trước đây. [P15]

### Vấn đề 6 — Ai thật sự ghi page xuống đĩa

**Hiện tượng.** Độ trễ ghi nhảy theo chu kỳ vài phút, hoặc các truy vấn đọc thuần tuý lại phát sinh I/O ghi.

**Nguyên nhân.** Một page bẩn có thể được ghi bởi ba bên:

1. **checkpointer**, theo lịch (`checkpoint_timeout` 5 phút) hoặc khi WAL sắp vượt `max_wal_size` (1 GB). [P7]
2. **background writer**, từng ít một, nhắm vào buffer sắp bị thay thế. [P11]
3. **Chính backend**, khi clock sweep chọn trúng một buffer bẩn làm nạn nhân: backend đang chạy `SELECT` phải ghi page đó ra trước khi dùng buffer. [P11]

Trường hợp 3 là dấu hiệu background writer không theo kịp. Còn checkpoint dồn dập (do `max_wal_size` nhỏ so với tốc độ sinh WAL) tạo ra hai chi phí: I/O dồn cục, và ngay sau mỗi checkpoint, lần sửa đầu tiên trên mỗi page phải ghi nguyên page vào WAL (`full_page_writes`). [P6][P7]

**Cách đo.** `pg_stat_checkpointer` và `pg_stat_bgwriter`; `pg_stat_io` cho số lần ghi theo từng loại backend; thông báo "checkpoints are occurring too frequently" trong log (`checkpoint_warning`). [P7][P10]

**Cách xử lý.** Tăng `max_wal_size` để checkpoint chủ yếu do thời gian kích hoạt; giữ `checkpoint_completion_target = 0.9`; tăng `bgwriter_lru_maxpages` nếu backend phải tự ghi nhiều. [P3][P7]

---

## 7. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **PostgreSQL 16.16** (gói Ubuntu 24.04), cluster mới `initdb`, cấu hình mặc định, máy 2 vCPU / 8 GB. Bản hiện hành là 19; chỗ nào bản mới khác đã ghi chú. Số đo thời gian chỉ có ý nghĩa tương đối.

### Lab 1 — Nhìn các process và shared memory

```bash
ps -o pid,ppid,rss,cmd --ppid $(head -1 $PGDATA/postmaster.pid)
```

Kết quả: năm process con ngay sau khi khởi động: `checkpointer`, `background writer`, `walwriter`, `autovacuum launcher`, `logical replication launcher`.

```sql
SHOW shared_memory_size;          -- 143MB  (shared_buffers = 128MB)
SELECT name, pg_size_pretty(allocated_size)
FROM pg_shmem_allocations ORDER BY allocated_size DESC LIMIT 6;
```

| name | kích thước |
|---|---|
| Buffer Blocks | 128 MB |
| `<anonymous>` | 4619 kB |
| XLOG Ctl | 4110 kB |
| Buffer Descriptors | 1024 kB |
| CommitTs | 522 kB |
| Xact | 517 kB |

`XLOG Ctl` chứa WAL buffers: 4 MB, đúng bằng 128 MB / 32. Tổng cộng 59 vùng có tên, 143 MB.

### Lab 2 — Giá của một lần mở kết nối

```bash
pgbench -i -s 5 postgres
pgbench -S -c 4 -j 2 -T 10 postgres        # giữ kết nối
pgbench -S -C -c 4 -j 2 -T 10 postgres     # mở lại kết nối mỗi transaction
```

| | TPS | Độ trễ trung bình |
|---|---|---|
| Giữ kết nối | 28.105 | 0,142 ms |
| Mở lại mỗi transaction (`-C`) | 274 | 14,6 ms (trong đó kết nối 7,1 ms) |

Chênh khoảng 100 lần, trên Unix socket và không có TLS.

### Lab 3 — Cache riêng của backend lớn dần

```sql
-- tạo 3000 bảng, MỖI BẢNG MỘT TRANSACTION (xem lab 5 để biết vì sao)
SELECT format('create table many.t%s(id int primary key, a text, b timestamptz);', i)
FROM generate_series(1,3000) i \gexec

-- mở phiên mới:
SELECT pg_size_pretty(sum(total_bytes)) FROM pg_backend_memory_contexts;   -- 1291 kB
SELECT format('select count(*) from many.t%s;', i) FROM generate_series(1,3000) i \gexec
SELECT pg_size_pretty(sum(total_bytes)) FROM pg_backend_memory_contexts;   -- 23 MB
```

`/proc/<pid>/smaps_rollup` của backend đó, trước và sau:

| | Rss | Pss_Anon | Pss_Shmem |
|---|---|---|---|
| Trước | 15,5 MB | 1,6 MB | 2,4 MB |
| Sau | 90,0 MB | 24,3 MB | 53,3 MB |

`Pss_Anon` khớp với tổng memory context; phần tăng còn lại của `Rss` là các trang `shared_buffers` mà backend đã chạm.

### Lab 4 — Một backend chết, cả instance khởi động lại

```bash
# phiên A và B cùng chạy: select pg_sleep(8)
kill -9 <pid của A>
```

Phiên B (không liên quan) nhận: `WARNING: terminating connection because of crash of another server process`. Log server:

```
20:22:42.345 LOG:  server process (PID 11071) was terminated by signal 9: Killed
20:22:42.345 LOG:  terminating any other active server processes
20:22:42.354 LOG:  all server processes terminated; reinitializing
20:22:42.711 LOG:  database system was not properly shut down; automatic recovery in progress
20:22:44.043 LOG:  redo done at 0/C1F0850 ... elapsed: 1.32 s
```

Trong khoảng đó kết nối mới bị từ chối với `the database system is not yet accepting connections`. Ở đây recovery mất chưa tới 2 giây vì lượng WAL từ checkpoint gần nhất nhỏ; trên hệ thống ghi nặng, thời gian này tỷ lệ với khoảng cách tới checkpoint trước.

### Lab 5 — Làm đầy lock table

```sql
DO $$ BEGIN FOR i IN 1..3000 LOOP
  EXECUTE format('create table many.t%s(id int primary key, a text, b timestamptz)', i);
END LOOP; END $$;
-- ERROR:  out of shared memory
-- HINT:  You might need to increase max_locks_per_transaction.
-- CONTEXT: ... "create table if not exists many.t2142(...)"
```

Toàn bộ khối `DO` là một transaction nên rollback sạch; không bảng nào được tạo.

### Lab 6 — `work_mem` quyết định thuật toán

```sql
SET max_parallel_workers_per_gather = 0;
SET work_mem = '4MB';  EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT * FROM ords ORDER BY note;
-- Sort Method: external merge  Disk: 19976kB
SET work_mem = '64MB'; -- cùng truy vấn
-- Sort Method: quicksort  Memory: 40414kB
```

Bảng `ords` có 400.000 hàng. Một truy vấn ghép hai nhánh sort và một hash join với `work_mem = 1MB` cho ra **ba** node sort đều tràn đĩa (20 MB, 20 MB, 36 MB) và một node hash chia 32 batch: mỗi node có hạn mức riêng.

Quan sát phụ: lần chạy sort trong bộ nhớ (726 ms) không nhanh hơn external merge (506 ms) trên máy này. Một lần đo không đủ để kết luận, nhưng nó nhắc rằng tăng `work_mem` không tự động làm sort nhanh hơn.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`work_mem` là bộ nhớ tối đa của một kết nối?"
> Không. Đó là hạn mức cho từng node sort/hash; một truy vấn có thể có nhiều node, mỗi parallel worker có hạn mức riêng, và cache của backend nằm ngoài hạn mức này. [P3]

> [!question]- "Đặt `shared_buffers` càng lớn càng tốt?"
> Dữ liệu còn được cache lần nữa ở page cache của hệ điều hành. Tài liệu khuyên khởi đầu 25% RAM và nói trên 40% hiếm khi hiệu quả hơn. [P3]

> [!question]- "Kết nối nhàn rỗi không tốn gì?"
> Nó giữ một process, cache riêng đã phình, một slot trong ProcArray và lock table. Trước bản 14, số kết nối nhàn rỗi lớn còn làm chậm rõ rệt việc tạo snapshot của kết nối khác. [P13]

> [!question]- "PostgreSQL dùng nhiều thread như MySQL?"
> Không. Mỗi kết nối là một process hệ điều hành; các process nói chuyện qua shared memory và semaphore. [P1]

> [!question]- "`kill -9` một truy vấn treo là an toàn vì chỉ ảnh hưởng phiên đó?"
> Sai. Nó khiến postmaster cho mọi phiên thoát và chạy crash recovery (lab 4). Dùng `pg_cancel_backend()` hoặc `pg_terminate_backend()`.

> [!question]- "Checkpointer là nơi duy nhất ghi dữ liệu xuống đĩa?"
> Background writer và chính các backend cũng ghi page bẩn khi cần buffer trống. [P11]

> [!question]- "Tăng `max_connections` không mất gì nếu không dùng tới?"
> Nó làm lớn các cấu trúc trong shared memory và số semaphore, và phải restart để đổi. Standby còn phải đặt bằng hoặc cao hơn primary. [P4][P8]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Pool 50 kết nối, `work_mem = 32MB`, truy vấn điển hình có 2 node sort và 1 hash join, không parallel. Trần bộ nhớ sort/hash?
> Mỗi phiên: 2 × 32 MB + 1 × 32 MB × 2.0 = 128 MB. Nhân 50 phiên = 6,4 GB, chưa kể catalog cache và `shared_buffers`.

> [!question]- Câu 2. Vì sao đổi `shared_buffers` cần restart còn `work_mem` thì không?
> `shared_buffers` quyết định kích thước vùng shared memory được cấp một lần lúc khởi động và ánh xạ vào mọi process. `work_mem` chỉ là ngưỡng mà mỗi backend tự kiểm khi cấp phát bộ nhớ cục bộ.

> [!question]- Câu 3. Backend A đang chạy `SELECT` thuần tuý nhưng `pg_stat_io` cho thấy nó có ghi đĩa. Giải thích.
> Clock sweep chọn một buffer bẩn làm nạn nhân cho page A cần đọc; A phải ghi page cũ ra trước. Dấu hiệu background writer chưa đủ tích cực hoặc `shared_buffers` nhỏ so với tập dữ liệu nóng. (Một nguyên nhân khác là hint bit, không thuộc phạm vi bài này.)

> [!question]- Câu 4. Sau sự cố OOM, log có "terminating any other active server processes". Thứ gì đã mất?
> Mọi transaction chưa commit và mọi phiên đang mở. Dữ liệu đã commit không mất: crash recovery phát lại WAL từ checkpoint gần nhất.

> [!question]- Câu 5. Hệ thống có 5.000 partition. Một truy vấn không có điều kiện trên khoá partition bị `out of shared memory`. Vì sao tăng RAM không giúp?
> Lock table có kích thước cố định tính từ `max_locks_per_transaction` và số slot process lúc khởi động. Phải tăng tham số đó (restart) hoặc sửa truy vấn để prune được.

> [!question]- Câu 6. `ps` cho thấy 100 backend, mỗi cái RSS 6 GB, máy chỉ có 32 GB và không swap. Mâu thuẫn ở đâu?
> RSS tính trùng các trang `shared_buffers` vào từng process đã chạm tới chúng. Dùng PSS hoặc bộ nhớ anonymous riêng để cộng.

---

## 10. Checklist thực hành

- [ ] Biết `shared_memory_size` thực tế và đã quyết định có dùng huge pages hay không.
- [ ] `max_connections` khớp với tổng kích thước pool của mọi instance ứng dụng, có pooler nếu tổng đó lớn.
- [ ] `work_mem` toàn cục thấp; truy vấn nặng nâng bằng `SET LOCAL` hoặc theo role.
- [ ] Kết nối trong pool có tuổi thọ tối đa.
- [ ] `vm.overcommit_memory` và `oom_score_adj` của postmaster đã được cấu hình trên Linux.
- [ ] Theo dõi tỷ lệ checkpoint do yêu cầu so với do thời gian, và số lần backend tự ghi.
- [ ] Quy trình vận hành dùng `pg_terminate_backend()`, không dùng `kill -9`.
- [ ] Với schema nhiều bảng hoặc nhiều partition: đã kiểm `max_locks_per_transaction` và bộ nhớ cache mỗi backend.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Mô hình process-per-user; postmaster sinh backend cho mỗi kết nối; backend tự parse, plan, execute; giao tiếp qua semaphore và shared memory | P1 |
| Năm giai đoạn của một truy vấn | P2 |
| Mặc định và ngữ nghĩa của `shared_buffers` (128 MB, 25%/40%), `work_mem` (4 MB, mỗi thao tác), `hash_mem_multiplier` (2.0), `maintenance_work_mem`, `temp_buffers`, `bgwriter_*`, `vacuum_buffer_usage_limit`, `huge_pages`, `io_method`, `io_min/max_workers`, `max_worker_processes`, hạn mức theo từng parallel worker | P3 |
| `max_connections` (100), ràng buộc trên standby, `authentication_timeout` | P4 |
| `max_locks_per_transaction`: ngữ nghĩa, mặc định 128 ở bản 19, ràng buộc standby | P5 |
| `wal_buffers` (1/32, 64 kB tới một segment), `wal_writer_delay`, `synchronous_commit`, `full_page_writes` | P6 |
| Checkpoint làm gì, điều kiện kích hoạt, `checkpoint_completion_target`, `XLogInsertRecord`/`XLogFlush`, group commit | P7 |
| mmap ẩn danh + segment SysV nhỏ; semaphore mỗi slot; OOM killer, `overcommit_memory`, `oom_score_adj`; hành vi khi process con bị giết; huge pages | P8 |
| Định nghĩa các process phụ trợ, backend, background worker, shared memory | P9 |
| Giá trị `backend_type`, các view `pg_stat_*` | P10 |
| Pin và content lock; bảng ánh xạ phân vùng; clock sweep; buffer ring (README ghi 256 kB / 16 MB); background writer; backend tự ghi buffer bẩn | P11 |
| Memory context, cây context, các context toàn cục và thời gian sống, AllocSet/Slab/Generation/Bump | P12 |
| Số đo TPS với kết nối nhàn rỗi trên PG 12; chi phí bộ nhớ dưới 2 MiB mỗi kết nối; snapshot là nút cổ chai; đã xử lý ở 14; khuyến nghị pooler và hạn chế của transaction pooling | P13 |
| Thay đổi của bản 18 (AIO, `pg_backend_memory_contexts`, `log_connections`) | P14 |
| Thay đổi của bản 19 (`io_workers` bị bỏ, `max_locks_per_transaction` 128, JIT tắt, đổi tên wait event) | P15 |
| Bảng phiên bản và ngày hết hỗ trợ | P16 |
| Kết quả lab 1–6 | Tôi chạy trực tiếp trên PostgreSQL 16.16 ngày 2026-12-23 |
| `fork()` trên Unix | K1 |
| postmaster tránh chạm shared memory | K2 |
| Trần `usage_count` là 5 | K3 |
| ProcArray | K4 |
| Thông báo vô hiệu cache | K5 |
| Không có tham số trần cho relcache; mặc định `vacuum_buffer_usage_limit` | K6 |
| Công thức lock table và phần dư của bản 16 | K7, P15 |
| Kích thước ring của sequential scan theo phiên bản | K8 |
| Kích thước bảng trang đo được; ngưỡng 2.142 bảng và số đối tượng bị khoá | Lab trên 16.16 |

### Danh mục nguồn

- **P1** — PostgreSQL docs, *How Connections Are Established*: https://www.postgresql.org/docs/current/connect-estab.html
- **P2** — PostgreSQL docs, *The Path of a Query*: https://www.postgresql.org/docs/current/query-path.html
- **P3** — PostgreSQL docs, *Resource Consumption*: https://www.postgresql.org/docs/current/runtime-config-resource.html
- **P4** — PostgreSQL docs, *Connections and Authentication*: https://www.postgresql.org/docs/current/runtime-config-connection.html
- **P5** — PostgreSQL docs, *Lock Management*: https://www.postgresql.org/docs/current/runtime-config-locks.html
- **P6** — PostgreSQL docs, *Write Ahead Log* (cấu hình): https://www.postgresql.org/docs/current/runtime-config-wal.html
- **P7** — PostgreSQL docs, *WAL Configuration*: https://www.postgresql.org/docs/current/wal-configuration.html
- **P8** — PostgreSQL docs, *Managing Kernel Resources*: https://www.postgresql.org/docs/current/kernel-resources.html
- **P9** — PostgreSQL docs, *Glossary*: https://www.postgresql.org/docs/current/glossary.html
- **P10** — PostgreSQL docs, *The Cumulative Statistics System*: https://www.postgresql.org/docs/current/monitoring-stats.html
- **P11** — Mã nguồn PostgreSQL, `src/backend/storage/buffer/README`: https://raw.githubusercontent.com/postgres/postgres/master/src/backend/storage/buffer/README
- **P12** — Mã nguồn PostgreSQL, `src/backend/utils/mmgr/README`: https://raw.githubusercontent.com/postgres/postgres/master/src/backend/utils/mmgr/README
- **P13** — Andres Freund, *Analyzing the Limits of Connection Scalability in Postgres* (2020): https://www.citusdata.com/blog/2020/10/08/analyzing-connection-scalability/
- **P14** — PostgreSQL 18 release notes: https://www.postgresql.org/docs/release/18.0/
- **P15** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/release/19.0/
- **P16** — PostgreSQL *Versioning Policy*: https://www.postgresql.org/support/versioning/
- **K1** — `launch_backend.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/postmaster/launch_backend.c
- **K2** — `postmaster.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/postmaster/postmaster.c
- **K3** — `buf_internals.h` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/include/storage/buf_internals.h
- **K4** — `procarray.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/storage/ipc/procarray.c
- **K5** — `inval.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/utils/cache/inval.c
- **K6** — `guc_parameters.dat` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/utils/misc/guc_parameters.dat
- **K7** — `lock.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/storage/lmgr/lock.c và (16.16): https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/storage/lmgr/lock.c
- **K8** — `freelist.c` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/storage/buffer/freelist.c

> Lưu ý trung thực: (1) Lab chạy trên 16.16, không phải 19; các điểm bản mới khác (AIO, tên cột `pg_backend_memory_contexts`, mặc định `max_locks_per_transaction`) lấy từ tài liệu và mã nguồn, chưa chạy lại. (2) Trang tài liệu bản 19 không nêu công thức kích thước lock table và không nói lỗi gì xảy ra khi đầy; thông báo lỗi và ngưỡng 2.142 bảng là quan sát thực nghiệm trên 16.16; công thức lấy từ mã nguồn. (3) README của buffer manager không ghi giá trị số của số phân vùng bảng ánh xạ và trần `usage_count`. (4) Số liệu về kết nối nhàn rỗi là của PostgreSQL 12 trên phần cứng của tác giả bài phân tích; tôi không tái lập phép đo đó, và chưa mở bài tiếp theo mô tả chi tiết thay đổi ở bản 14. (5) Phép đo sort ở lab 6 chỉ chạy một lần mỗi cấu hình.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21 PostgreSQL: replication và high availability]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/08-Wide-Column/WC-06-Bigtable-Va-HBase-Tablet-Region-Server-HDFS|WC-06 Bigtable và HBase: tablet, region server, tầng file phân tán]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-24-TOAST-Va-Gia-Tri-Lon|REL-PG-24 PostgreSQL: TOAST và giá trị lớn]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
