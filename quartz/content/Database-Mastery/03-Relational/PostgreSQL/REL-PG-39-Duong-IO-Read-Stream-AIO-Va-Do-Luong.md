---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 phút
tags: [database, postgresql, io, aio, read-stream, buffer-ring, pg-stat-io]
aliases: [PostgreSQL I/O path, effective_io_concurrency, Asynchronous IO PostgreSQL 18]
---

# REL-PG-39 — Đường I/O: asynchronous I/O, read stream, effective_io_concurrency và cách đo

Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ PostgreSQL. Liên quan trong track: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-36-Index-Nang-Cao-GIN-GiST-SPGiST-BRIN]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]].

> **Bài này dành cho ai:** backend engineer đã đọc được `EXPLAIN (ANALYZE, BUFFERS)` và muốn biết một block đi từ đĩa vào backend bằng những lời gọi nào, PostgreSQL 17/18/19 đổi điều gì, và con số nào đo được cái gì.

> [!question] Đọc xong bạn trả lời được
> 1. Vì sao quét một bảng 651 MB chỉ để lại 32 buffer trong `shared_buffers`?
> 2. `effective_io_concurrency` thực sự sinh ra syscall nào trên PG16, và đổi nghĩa ra sao khi có AIO?
> 3. Read stream là gì, nó khác "prefetch" ở đâu?
> 4. `shared read` và `I/O Timings` có nói được là đã chạm đĩa không?
> 5. Vì sao một câu `UPDATE` lớn khiến chính backend phải tự ghi hàng chục nghìn page?

> [!summary] TL;DR
> - PostgreSQL đọc qua `shared_buffers`, và mặc định vẫn đi qua page cache của OS. `shared read` nghĩa là không có trong `shared_buffers`, không có nghĩa là đã đọc đĩa.
> - Quét lớn dùng **ring buffer** nhỏ để không xoá sạch cache.
> - PG16: bitmap heap scan gợi ý trước bằng `posix_fadvise(WILLNEED)`, rồi vẫn `pread` đồng bộ từng block 8 kB.
> - PG17 thêm **read stream** và gộp đọc (`io_combine_limit`); PG18 thêm **asynchronous I/O** (`io_method`); PG19 cho số IO worker tự co giãn.
> - Trên lab, tăng `effective_io_concurrency` từ 1 lên 16 giảm thời gian bitmap scan lạnh khoảng 3,8 lần; mức 1 không hơn gì mức 0.

## Ẩn dụ

Thủ thư lấy sách từ kho tầng hầm. Cách cũ: xuống lấy một cuốn, mang lên, đọc, rồi mới xuống lấy cuốn kế. Gợi ý trước: nhắn người giữ kho "lát nữa tôi cần cuốn B", nhưng vẫn tự đi lấy. Bất đồng bộ: đưa cả danh sách cho người chạy việc, sách được đặt thẳng lên bàn trong lúc thủ thư đọc cuốn trước.

**Ghi chú phiên bản (kiểm tra ngày 2026-12-24):** các bản đang được hỗ trợ là 19.x, 18.x, 17.x, 16.x và 15.x. Toàn bộ lab trong bài chạy trên **16.16**. Phần AIO và read stream của 17/18/19 dựa trên docs, release notes và source, **chưa được chạy**.

## 1. Từ executor tới block

Khi executor cần một page, nó hỏi buffer manager. Có sẵn trong `shared_buffers` thì là **hit**. Không có thì backend chọn một buffer làm "nạn nhân", ghi nó ra nếu đang dirty, rồi đọc block mới vào: đó là **read**. Trên Linux với cấu hình mặc định, lời đọc này đi qua page cache, nên một page có thể nằm hai nơi cùng lúc (double buffering).

![[Database-Mastery/assets/dbm-rel-pg-39-tang-cache.svg]]

### 1.1. Ring buffer: ba chiến lược cho truy cập một lần

Theo README của buffer manager, một page chỉ được quét lớn chạm một lần thì ít khả năng được dùng lại, nên thao tác đó được cấp một vòng buffer nhỏ để tái sử dụng.

| Chiến lược (`context` trong `pg_stat_io`) | Kích thước (PG16) | Dùng cho |
|---|---|---|
| `bulkread` | 256 kB (32 buffer) | seq scan bảng lớn hơn 1/4 `shared_buffers` |
| `bulkwrite` | 16 MB, không quá 1/8 `shared_buffers` | `COPY IN`, `CREATE TABLE AS` |
| `vacuum` | `vacuum_buffer_usage_limit`, mặc định 256 kB trên lab | `VACUUM`, autovacuum |

Bảng trên là của PG16. Hai kích thước đổi ở bản mới (đọc từ source và docs, chưa chạy): từ 17, `vacuum_buffer_usage_limit` mặc định là **2 MB** ([config 18](https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml), [freelist.c 17](https://raw.githubusercontent.com/postgres/postgres/REL_17_STABLE/src/backend/storage/buffer/freelist.c)); từ 18, ring `bulkread` không còn cố định 256 kB mà bắt đầu từ 256 kB rồi cộng thêm `io_combine_limit × effective_io_concurrency` block, chặn bởi giới hạn pin của backend ([freelist.c 18](https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/buffer/freelist.c), [19](https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/storage/buffer/freelist.c)).

Hai quy tắc ít người để ý:

- Với `bulkread`, nếu buffer trong vòng đã bị làm bẩn và muốn tái dùng thì phải flush WAL trước, buffer đó bị **loại khỏi vòng** và backend lấy buffer khác bằng clock sweep. README nói thẳng: với bulk `UPDATE`/`DELETE` sửa mọi page, chiến lược ring suy biến về chiến lược thường.
- Với `vacuum`, buffer bẩn **không** bị loại; VACUUM flush WAL khi cần để tái dùng.

### 1.2. Số đo trên lab

Bảng `big` 2 triệu dòng, 651 MB; `shared_buffers = 256MB`; restart instance và bỏ page cache riêng của file bảng trước khi quét.

- Sau một seq scan: `pg_buffercache` chỉ thấy **32 buffer** của bảng.
- Chạy lại lần hai: `shared hit=32 read=83302`. Cache nội bộ hầu như không giúp, nhưng thời gian giảm từ 493 ms xuống 271 ms vì dữ liệu còn trong page cache.
- `pg_stat_io`, context `bulkread`, cộng hai lần quét: 166636 reads, 166572 reuses, **0 evictions**.

## 2. Đọc trước trên PG16: ai đọc trước, đọc bằng gì

PG16 có hai nguồn đọc trước khác nhau.

**Readahead của kernel.** Seq scan phát các `pread64` 8 kB liên tiếp; kernel nhận ra mẫu tuần tự và tự đọc trước. `strace` trên lab: **83356 `pread64` 8192 byte, không có `fadvise` nào** cho một lần seq scan. Máy lab có `read_ahead_kb = 128`.

**Gợi ý của PostgreSQL.** Bitmap heap scan biết trước danh sách block (đã sắp theo vị trí) nhưng các block có lỗ hổng, kernel khó đoán. PostgreSQL gọi `posix_fadvise(..., POSIX_FADV_WILLNEED)` cho các block sắp cần, theo độ sâu do `effective_io_concurrency` quyết định (mặc định trên 16.16 của lab là 1).

`strace` cùng một bitmap scan (khoảng 17.900 heap block rải rác):

| `effective_io_concurrency` | `pread64` | `fadvise64` |
|---|---|---|
| 0 | 17938 | 0 |
| 1 | 17938 | 17852 |
| 16 | 17938 | 17852 |

Số syscall đọc **không đổi**: `fadvise` là phần cộng thêm, không thay `pread`. Khác biệt nằm ở **khoảng cách** giữa gợi ý và lần đọc. Ở mức 1, trace cho thấy `fadvise(offset X)` đứng ngay trước `pread(offset X)`, nên thiết bị gần như không có thời gian làm trước. Ở mức 16, gợi ý đi trước khá xa lần đọc.

Thời gian thực thi (ms), 7 lần mỗi mức, xen kẽ, mỗi lần restart và bỏ page cache của file bảng:

| eic | trung vị | nhỏ nhất | lớn nhất |
|---|---|---|---|
| 0 | 855 | 616 | 892 |
| 1 | 977 | 853 | 1282 |
| 16 | 260 | 233 | 334 |
| 128 | 245 | 217 | 328 |

Đọc bảng này cẩn thận: khoảng giá trị của mức 0 và 1 chồng nhau, nên chỉ kết luận được là mức 1 **không giúp** trong thí nghiệm này. Từ 16 lên 128 gần như không đổi. Đây là ổ đĩa ảo trong VM 2 vCPU; con số tuyệt đối không suy ra được cho phần cứng của bạn.

![[Database-Mastery/assets/dbm-rel-pg-39-ba-cach-doc.svg]]

## 3. PG17: read stream

Cách viết cũ trộn hai việc trong mỗi access method: quyết định block nào, và lo đọc/prefetch block đó. **Read stream** tách ra: bên dùng chỉ đưa một callback trả về số block kế tiếp; stream lo phần còn lại. Theo phần chú thích đầu file `read_stream.c` (REL_18):

- Các block liền nhau được **gộp** thành một IO lớn, tối đa `io_combine_limit`.
- Việc đọc chia hai pha: bắt đầu (`StartReadBuffers`) và chờ (`WaitReadBuffers`).
- **Khoảng nhìn trước thích nghi**: bắt đầu từ 1, tăng nhanh khi gặp miss, giảm dần khi toàn hit. Vì vậy quét dữ liệu đã nằm trong cache không phải trả giá cho một hàng đợi sâu.

Release notes 17 ghi nhận đọc tuần tự dùng streaming I/O và thêm `io_combine_limit` để gộp các lần đọc. Hệ quả khi đo: số lời gọi IO không còn bằng số block 8 kB. So sánh `reads` giữa PG16 và PG17+ mà không tính tới gộp đọc là so hai đơn vị khác nhau.

## 4. PG18 và PG19: asynchronous I/O

### 4.1. Ba chế độ

PG18 đưa vào hệ AIO, áp dụng cho sequential scan, bitmap heap scan và vacuum (theo release notes). Cấu hình chính (docs bản current):

| Tham số | Mặc định | Ghi chú |
|---|---|---|
| `io_method` | `worker` | còn `io_uring` và `sync` |
| `io_combine_limit` | 128 kB | trần cứng là `io_max_combine_limit` |
| `effective_io_concurrency` | 16 | 0 tắt IO bất đồng bộ cho các yêu cầu này |
| `maintenance_io_concurrency` | 16 | cho công việc bảo trì |
| `io_max_concurrency` | -1 (tự tính, tối đa 64) | số IO đồng thời mỗi process |
| `io_min_workers` / `io_max_workers` | 2 / 8 | PG19: thay cho `io_workers` |

- **worker:** backend giao yêu cầu cho các process IO worker. Theo README của AIO, chế độ này có trên mọi nền tảng.
- **io_uring:** cần Linux 5.1+; backend nộp yêu cầu thẳng cho kernel qua ring.
- **sync:** đường đồng bộ; README cho biết nó cũng là phương án dự phòng khi worker không thực hiện được một IO.

PG19 cho số worker tự co giãn trong khoảng min/max và thêm tuỳ chọn `EXPLAIN (ANALYZE, IO)` để báo cáo IO bất đồng bộ.

### 4.2. Vì sao AIO trong PostgreSQL khó

README nêu hai ràng buộc đáng nhớ:

1. **IO phải phát được trong critical section** (ví dụ ghi WAL). Khi đó không được cấp phát bộ nhớ hay báo lỗi thông thường, nên trạng thái của mỗi IO được chuẩn bị sẵn trong shared memory.
2. **Tránh deadlock.** Backend A phát IO trên một buffer rồi đi chờ khoá; backend B đang giữ khoá đó lại cần buffer kia. Nếu chỉ A mới hoàn tất được IO thì kẹt. Do đó việc hoàn tất phải làm được bởi process khác, hoặc được bảo đảm xảy ra kể cả khi backend phát lệnh đang bị chặn.

AIO không đồng nghĩa với direct I/O. README trình bày direct I/O như một động lực kèm theo, đồng thời liệt kê lý do chưa nên dùng nó; ở cấu hình mặc định, đọc bất đồng bộ vẫn đi qua page cache.

### 4.3. Số liệu bên ngoài (không phải của bài này)

pganalyze đo trên c7i.8xlarge, ổ io2 20k IOPS, `COUNT(*)` lạnh trên bảng 3458 MB: PG17 15,83 s; PG18 `sync` 15,07 s; `worker` (3 worker) 10,05 s; `io_uring` 5,72 s. Đó là một cấu hình cụ thể; đừng coi thứ hạng là quy luật. Cùng bài viết lưu ý độ sâu đọc trước tối đa xấp xỉ `effective_io_concurrency × io_combine_limit`.

## Những vấn đề hóc búa

### Vấn đề 1. "Đọc 4 GB từ đĩa" nhưng đĩa không nhúc nhích

**Hiện tượng.** `EXPLAIN` báo `shared read` rất lớn, iostat gần như đứng yên.

**Cơ chế.** `read` là miss ở `shared_buffers`; `pread` có thể được page cache phục vụ. `pg_stat_io` cũng đếm thao tác của PostgreSQL, không tách được hai nguồn này.

**Đo trên lab.** Cùng bitmap scan, restart instance nhưng không bỏ page cache: `shared read=17896`, `I/O Timings: shared read=100.7` ms, tổng 131 ms. Khi bỏ page cache (lần đo riêng, eic = 1) phần chờ đọc là 1,1 đến 2,6 giây. Số block giống nhau, thời gian khác nhau hơn một bậc.

**Cách xử lý.** Bật `track_io_timing` và nhìn **thời gian trung bình mỗi lần đọc**, không chỉ số block; đối chiếu với số đo ở mức OS. `pg_test_timing` cho biết chi phí lấy thời gian: trên lab là 27,75 ns mỗi vòng, 97,3% dưới 1 µs.

**Giới hạn.** Trung bình che mất phân phối: vài lần đọc chậm lẫn trong hàng nghìn lần trúng page cache sẽ không lộ ra.

### Vấn đề 2. `I/O Timings` giảm một nửa nhưng đĩa không nhanh hơn

**Cơ chế.** Với IO bất đồng bộ, thời gian được tính là phần backend **phải chờ**, không phải thời gian thiết bị làm việc. pganalyze ghi nhận cùng 442.478 buffer, con số này giảm từ 14,8 s (PG17) xuống 7,2 s (PG18, `worker`); trong cùng phép đo, thời gian thực thi cũng giảm từ 18,0 s xuống 10,5 s, nên phải đọc cả hai số. Tương tự, trên PG16, eic = 16 làm `I/O Timings` của lab còn khoảng 100 ms so với 640 đến 810 ms ở eic = 0, dù lượng dữ liệu đọc y hệt.

**Cách xử lý.** Khi so trước/sau nâng cấp, so tổng thời gian thực thi và băng thông ở mức OS. Với `io_uring`, IO đang bay không hiện ra qua wait event của backend như trước; xem view `pg_aios`. Wait event liên quan trong docs: `AioIoCompletion`, `AioIoUringExecution`, `AioIoUringSubmit`.

### Vấn đề 3. Backend làm việc của checkpointer và bgwriter

**Hiện tượng.** Một câu `UPDATE` hàng loạt chậm thất thường, `pg_stat_io` cho thấy client backend ghi rất nhiều.

**Đo trên lab.** `UPDATE` một phần ba số dòng của `big`:

| backend_type | context | writes | reuses | evictions |
|---|---|---|---|---|
| client backend | bulkread | 55690 | 390 | 60538 |
| client backend | normal | 26185 | | 28670 |
| background writer | normal | 4300 | | |

**Cơ chế.** Câu lệnh quét bằng ring `bulkread`, nhưng page vừa sửa đã bẩn nên liên tục bị loại khỏi ring (reuses chỉ 390, evictions 60538). Backend tự ghi page bẩn khi cần buffer.

**Cách xử lý.** Chia lô để giãn tốc độ sinh page bẩn và WAL; xem lại `shared_buffers`, cấu hình bgwriter và checkpoint; theo dõi tỉ lệ `writes` của client backend theo thời gian chứ không theo giá trị tích luỹ.

**Lưu ý phiên bản.** Release notes 17 ghi: `buffers_backend` bị bỏ khỏi `pg_stat_bgwriter`, dùng `pg_stat_io`. Dashboard cũ sẽ gãy khi nâng cấp.

### Vấn đề 4. Đặt `effective_io_concurrency` theo cảm giác

**Hiện tượng.** Có nơi để 1 trên SSD, nơi khác đặt 1000 "vì NVMe".

**Cơ chế.** Tham số là độ sâu yêu cầu cho **một** truy vấn, không phải ngân sách toàn máy. 100 backend mỗi cái xin 200 IO đồng thời là tải rất khác một backend. Trên lab, lợi ích bão hoà quanh 16.

**Cách xử lý.** Đo trên đúng loại lưu trữ bằng một bitmap scan lạnh với vài mức; đặt theo tablespace nếu có nhiều loại đĩa (`ALTER TABLESPACE ... SET (effective_io_concurrency = ...)`, [docs ALTER TABLESPACE](https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/ref/alter_tablespace.sgml)). pganalyze lưu ý rằng bitmap scan thưa được lợi nhiều từ giá trị cao, còn quét dày có thể để readahead của kernel lo.

**Giới hạn.** Trên PG16 nó không tác động tới seq scan hay index scan thường: trace seq scan ở mục 2 không có `fadvise`. Giá trị mặc định đổi từ PG18, nên file cấu hình chép từ bản cũ có thể đang **hạ** mặc định mới.

### Vấn đề 5. VACUUM và báo cáo làm chậm OLTP dù cache "được bảo vệ"

**Cơ chế.** Ring chỉ bảo vệ `shared_buffers`. Page cache của OS và băng thông thiết bị vẫn bị chiếm. Trên lab, một `VACUUM` sau khi xoá 10% số dòng tạo 105470 reads và 105420 writes ở context `vacuum`, tái dùng buffer 105437 lần, chỉ 33 lần lấy thêm từ pool.

**Cách phát hiện.** `pg_stat_io` theo `backend_type` và `context`, lấy chênh lệch theo khoảng thời gian, đặt cạnh độ trễ ứng dụng.

**Cách xử lý.** `vacuum_cost_delay`/`cost_limit` để giãn IO; `vacuum_buffer_usage_limit` lớn hơn giúp VACUUM bớt flush WAL nhưng lấy nhiều cache hơn. Chuyển báo cáo nặng sang replica.

### Vấn đề 6. Benchmark "lạnh" không lạnh

**Cơ chế.** Restart PostgreSQL chỉ làm trống `shared_buffers`. Page cache, cache của hypervisor và của thiết bị vẫn còn.

**Cách xử lý trong lab.** Restart, rồi gọi `posix_fadvise(DONTNEED)` trên đúng các file của bảng (không xả cache toàn máy, không ảnh hưởng tiến trình khác). Index trong lab này không bị xả, và cache phía dưới VM nằm ngoài tầm kiểm soát. Luôn chạy xen kẽ các cấu hình và báo cả khoảng dao động: lần thử đầu chỉ 3 lần mỗi mức cho mức 1 dao động từ 1,5 đến 3,0 giây.

## Lab tự chạy (đã chạy trên 16.16)

```sql
CREATE EXTENSION pg_buffercache;
CREATE TABLE big(id int, r int, pad text) WITH (autovacuum_enabled=off);
INSERT INTO big SELECT g, (random()*1000000)::int, repeat('x',300)
FROM generate_series(1,2000000) g;
CREATE INDEX big_r ON big(r);
VACUUM ANALYZE big; CHECKPOINT;
SELECT pg_relation_filepath('big');
```

Bỏ page cache của riêng bảng (chạy bằng user đọc được data directory, truyền đường dẫn file):

```python
import os, sys
base, p, i = sys.argv[1], sys.argv[1], 0
while os.path.exists(p):
    fd = os.open(p, os.O_RDONLY)
    os.fsync(fd); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)
    i += 1; p = f"{base}.{i}"
```

Ring và bitmap scan:

```sql
SET max_parallel_workers_per_gather = 0; SET jit = off; SET track_io_timing = on;
SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM big;
SELECT count(*) FROM pg_buffercache WHERE relfilenode = pg_relation_filenode('big');

SET enable_bitmapscan = on; SET enable_seqscan = off;
SET effective_io_concurrency = 16;   -- thử 0, 1, 16, 128
EXPLAIN (ANALYZE, BUFFERS) SELECT count(pad) FROM big WHERE r < 10000;

SELECT backend_type, context, reads, writes, reuses, evictions
FROM pg_stat_io WHERE object = 'relation' ORDER BY 1, 2;
```

`count(*)` không điều kiện có thể được planner chạy bằng index-only scan (lần đầu trên lab đúng là vậy), nên phải tắt nó để quan sát ring. Để thấy syscall: `strace -f -e trace=pread64,fadvise64 -p <pg_backend_pid>`.

> [!question]- Hiểu lầm thường gặp
> - "`shared read` là đọc đĩa." Không: chỉ là miss ở `shared_buffers`.
> - "`effective_io_concurrency` làm seq scan trên PG16 nhanh hơn." Lab không thấy `fadvise` nào trong seq scan.
> - "Có AIO nghĩa là PostgreSQL bỏ page cache." Không: AIO và direct I/O là hai chuyện.
> - "AIO làm mọi truy vấn nhanh hơn." Release notes 18 nêu seq scan, bitmap heap scan và vacuum; truy vấn trúng cache hoặc index scan điểm không thuộc danh sách đó.
> - "Bảng lớn quét xong sẽ nằm trong cache." Với ring `bulkread`, lab PG16 chỉ còn 32 buffer (từ 18 ring có thể lớn hơn).

> [!question]- Tự kiểm tra (có đáp án)
> 1. Bảng 100 MB, `shared_buffers` 1 GB, seq scan có dùng ring không? **Không**: chưa vượt 1/4 pool (256 MB).
> 2. eic = 1 sinh gợi ý cho gần như mọi block, sao không nhanh? Gợi ý đi quá sát lần đọc nên không kịp chồng lấp.
> 3. `reuses` cao, `evictions` gần 0 ở `bulkread` nói gì? Ring đang quay đúng thiết kế, không lấy thêm buffer của pool.
> 4. Sau khi lên PG18, `I/O Timings` giảm mạnh có chứng minh đĩa nhanh hơn không? Không: đó là thời gian chờ của backend.
> 5. Vì sao AIO phải cho process khác hoàn tất IO? Để tránh deadlock khi backend phát lệnh đang chờ khoá.

## Checklist

- [ ] Biết `io_method`, `effective_io_concurrency`, `io_combine_limit` hiện tại (PG18+), và file cấu hình có đang ghi đè mặc định mới bằng giá trị cũ không.
- [ ] `track_io_timing` đã bật sau khi kiểm tra chi phí bằng `pg_test_timing`.
- [ ] Thu `pg_stat_io` định kỳ và tính chênh lệch.
- [ ] Sau nâng cấp lên 17+: sửa query giám sát dùng cột cũ (`buffers_backend`, `blk_read_time` của `pg_stat_statements` đổi thành `shared_blk_read_time`).
- [ ] Benchmark ghi rõ cache nào đã được xả, số lần chạy, khoảng dao động.

## Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Kích thước ring, quy tắc loại buffer bẩn | README buffer manager, `freelist.c` (REL_16) |
| Ngưỡng 1/4 `shared_buffers` | `heapam.c` (REL_16) |
| Read stream: gộp IO, hai pha, nhìn trước thích nghi | `read_stream.c` (REL_18) |
| Ràng buộc critical section, deadlock, các `io_method` | README AIO (REL_18) |
| Mặc định các tham số IO | docs, Resource Consumption (current) |
| Ý nghĩa cột `pg_stat_io`, wait event | docs, Monitoring Statistics |
| Phạm vi AIO 18; thay đổi 19; đổi tên cột 17 | release notes 17.0, 18.0, 19.0 |
| Số đo AIO, tương tác với `I/O Timings` và `pg_aios` | pganalyze (bên thứ ba) |
| Syscall, ring, thời gian, writes | lab PG 16.16 của bài |

## Nguồn

- https://www.postgresql.org/support/versioning/
- https://www.postgresql.org/docs/current/runtime-config-resource.html
- https://www.postgresql.org/docs/current/monitoring-stats.html
- https://www.postgresql.org/docs/release/17.0/
- https://www.postgresql.org/docs/release/18.0/
- https://www.postgresql.org/docs/release/19.0/
- https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/buffer/README
- https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/aio/read_stream.c
- https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/aio/README.md
- https://pganalyze.com/blog/postgres-18-async-io
- https://pganalyze.com/blog/5mins-postgres-linux-readahead-effective-io-concurrency
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/config.sgml (đối chiếu nguyên văn mặc định các tham số IO)
- https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/doc/src/sgml/ref/alter_tablespace.sgml
- https://raw.githubusercontent.com/postgres/postgres/REL_17_STABLE/src/backend/storage/buffer/freelist.c
- https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/storage/buffer/freelist.c
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/storage/buffer/freelist.c
- https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/heap/heapam.c

## Lưu ý trung thực

- **Chưa chạy:** mọi hành vi của PG17, 18, 19 (read stream, gộp đọc, AIO, `pg_aios`, `EXPLAIN ... IO`).
- Ngưỡng 1/4 đọc từ source REL_16 và đối chiếu lại ở REL_19 (`heapam.c`), vẫn là `NBuffers / 4`.
- Trang Monitoring Statistics được đọc qua bản tóm tắt của công cụ fetch.
- Số đo lab đến từ một VM nhỏ với đĩa ảo, chỉ dùng để thấy cơ chế và xu hướng, không dùng làm chuẩn hiệu năng.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online|REL-PG-38 Bloat và rebuild online: đo, REINDEX CONCURRENTLY, pg_repack]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production|REL-PG-40 Playbook sự cố production: cạn connection, khoá dây chuyền, đầy đĩa WAL, plan đổi đột ngột]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Chẩn đoán, cấu hình và sự cố|Chẩn đoán, cấu hình và sự cố]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-29-Quan-Sat-Va-Chan-Doan|REL-PG-29 PostgreSQL: quan sát và chẩn đoán]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh|REL-PG-42 Cấu hình server và hệ điều hành: bộ nhớ, huge page, I/O, tablespace]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
