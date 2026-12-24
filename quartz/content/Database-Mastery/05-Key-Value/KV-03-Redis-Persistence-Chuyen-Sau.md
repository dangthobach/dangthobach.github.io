---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, redis, valkey, key-value, in-memory, persistence, rdb, aof, fork, copy-on-write, fsync, durability, learning]
aliases: [Redis persistence internals, Redis RDB format, Redis AOF rewrite, Redis fork copy-on-write, Redis mất dữ liệu, Redis THP latency]
---

# KV-03 — Redis: persistence chuyên sâu

> **Bài này dành cho ai?** Bạn biết Redis có RDB và AOF, biết `appendfsync everysec`. Bài này đi xuống mức byte trong file, mức trang nhớ trong `fork()`, và mức "restart xong thì dữ liệu đi đâu", gồm cả hai kịch bản mất sạch dữ liệu mà tôi tái hiện được trong lab.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài trước: [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong]]. Tổng quan: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. File `dump.rdb` bắt đầu bằng những byte nào, và một key có TTL được ghi ra sao?
> 2. `EXPIRE k 100` được ghi vào AOF thành lệnh gì, và vì sao không ghi nguyên văn?
> 3. Cùng 1,5 triệu lệnh `SET` trong lúc `BGSAVE`, vì sao có lúc tốn thêm 33 MB RAM, có lúc 505 MB?
> 4. Với `everysec`, khi đĩa chậm thì luồng chính có bị chặn không, và mất tối đa bao nhiêu giây dữ liệu?
> 5. Sửa `appendonly yes` trong file cấu hình rồi restart một server đang chỉ có RDB: chuyện gì xảy ra?
> 6. `kill -9` tiến trình Redis và mất điện khác nhau thế nào về dữ liệu còn lại?

> [!summary] TL;DR (8 dòng)
> 1. **RDB** là ảnh nhị phân: `REDIS` + 4 chữ số phiên bản, các trường phụ, từng database, từng key (kèm opcode hết hạn), byte `0xFF`, rồi CRC64.
> 2. **AOF** là chuỗi lệnh ở định dạng giao thức Redis; lệnh có tính tương đối (`EXPIRE`, `SETEX`) được **viết lại thành dạng tuyệt đối** để phát lại vào lúc nào cũng cho cùng kết quả.
> 3. Cả RDB lẫn AOF rewrite đều dựa trên `fork()`. `fork` chép **bảng trang**, không chép dữ liệu; chi phí RAM sau đó là số **trang** bị ghi trong lúc tiến trình con còn sống.
> 4. `fsync` chạy ở luồng nền. Với `everysec`, nếu `fsync` trước chưa xong thì `write` bị hoãn tối đa 2 giây rồi vẫn phải ghi, và lúc đó luồng chính có thể bị chặn.
> 5. Từ Redis 7.0, AOF là **base + incr + manifest**; rewrite thay manifest một cách nguyên tử.
> 6. Khởi động: `appendonly yes` thì **chỉ nạp AOF**, kể cả khi `dump.rdb` mới hơn hoặc AOF chưa tồn tại.
> 7. Đuôi AOF bị cụt thì được cắt bỏ và nạp tiếp (`aof-load-truncated yes`); hỏng ở giữa thì server **từ chối khởi động**.
> 8. Persistence của Redis bảo vệ khỏi **restart**, không thay cho bản sao ở máy khác và backup.

---

## 0. Ẩn dụ: sổ cái và ảnh chụp

Một thủ kho ghi nhớ toàn bộ tồn kho trong đầu (RAM). Để không mất khi nghỉ ốm, anh ta có hai cách:

| Ở kho | Trong Redis | Điểm yếu |
|---|---|---|
| Thỉnh thoảng nhờ một người **sao lại y nguyên trí nhớ** tại thời điểm đó ra giấy | RDB qua `fork()` | Mọi thứ sau lần sao gần nhất chưa có trên giấy |
| **Ghi nhật ký** từng lần nhập, xuất | AOF | Nhật ký dài mãi; đọc lại từ đầu rất lâu |
| Định kỳ **tóm tắt nhật ký** thành một bản tồn kho rồi viết tiếp trang mới | AOF rewrite | Lúc tóm tắt cần thêm một người và thêm giấy |
| Mực chưa khô: chữ đã viết nhưng chưa bám vào giấy | `write()` xong nhưng chưa `fsync()` | Mất điện là mất phần mực chưa khô |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Lab chạy trên **Redis 7.0.15**; hằng số định dạng lấy từ mã nguồn nhánh 7.0 (`RDB_VERSION 10`). [P3]
> - Tài liệu persistence hiện hành mô tả AOF nhiều phần từ 7.0, và có thêm nhóm lệnh `BACKUP` từ **8.10** để tạo bản sao lưu trực tuyến; tôi chưa thử nhóm lệnh này. [P1]
> - Bản GA mới nhất của Redis Open Source trong bảng phiên bản là 8.12; Valkey đã có 9.2 (9.2.2 ngày 09/12/2026). [P5][P6] Cơ chế fork, RDB, AOF trong bài là phần chung của hai nhánh; chi tiết log và tên trường `INFO` có thể khác ở bản mới.
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 1. RDB: định dạng trên đĩa

### 1.1 Giải mã một file thật

Lab: bốn key (`user:1`, `n`, `tmp` có TTL, hash `h`), rồi `SAVE`. File 143 byte, in ra với byte không in được ở dạng `<hex>`:

```
REDIS0010
<fa><09>redis-ver<06>7.0.15
<fa><0a>redis-bits<c0>@
<fa><05>ctime<c2>....
<fa><08>used-mem<c2>....
<fa><08>aof-base<c0><00>
<fe><00>
<fb><04><01>
<00><06>user:1<02>An
<10><01>h<0c><0c><00><00><00><02><00><81>a<02><01><01><ff>
<fc>........<00><03>tmp<01>x
<00><01>n<c1>90
<ff>........
```

Đọc từng phần, đối chiếu hằng số trong `rdb.h` [P3]:

| Byte | Ý nghĩa |
|---|---|
| `REDIS0010` | Magic 5 byte + phiên bản định dạng 4 chữ số (`RDB_VERSION 10`) |
| `FA` (250, `AUX`) | Trường phụ dạng cặp chuỗi: phiên bản server, số bit, thời điểm tạo, RAM đang dùng, cờ "đây là base của AOF" |
| `FE 00` (254, `SELECTDB`) | Bắt đầu database 0 |
| `FB 04 01` (251, `RESIZEDB`) | Gợi ý kích thước bảng băm: 4 key, trong đó 1 key có TTL. Nhờ đó lúc nạp server cấp bảng đúng cỡ ngay, khỏi rehash nhiều lần |
| `00 …` | Kiểu 0 = string: key `user:1`, value `An` |
| `10 …` | Kiểu 16 = hash dạng listpack: value là **nguyên khối listpack 12 byte** chép từ RAM ra |
| `FC` + 8 byte (252, `EXPIRETIME_MS`) | Thời điểm hết hạn **tuyệt đối** tính bằng mili-giây, đứng ngay trước key mà nó áp dụng |
| `C1 39 30` | Value của `n`: mã hoá đặc biệt số nguyên 16 bit, 0x3039 = 12345 |
| `FF` (255, `EOF`) + 8 byte | Kết thúc, theo sau là CRC64 của toàn bộ file (`rdbchecksum yes` mặc định) [P4] |

### 1.2 Mã hoá độ dài

Mọi độ dài trong RDB dùng một sơ đồ biến độ dài: hai bit cao của byte đầu chọn dạng [P3]:

| Hai bit cao | Dạng |
|---|---|
| `00` | 6 bit còn lại là độ dài (0–63) |
| `01` | 14 bit (byte này + byte kế) |
| `10` | Độ dài đầy đủ 32 bit (`0x80`) hoặc 64 bit (`0x81`) ở các byte sau |
| `11` | **Không phải độ dài**: mã hoá đặc biệt. 0/1/2 = số nguyên 8/16/32 bit, 3 = chuỗi nén LZF |

Vì thế `<06>user:1` là chuỗi 6 byte, `<c0>@` là số nguyên 8 bit có giá trị 0x40 = 64, và chuỗi dài lặp lại nhiều sẽ xuất hiện ở dạng nén LZF (`rdbcompression yes` mặc định). [P4]

### 1.3 Ba hệ quả của định dạng này

1. **Dạng gọn được chép nguyên khối.** Listpack, intset đi thẳng từ RAM ra file và ngược lại, nên lưu và nạp các object nhỏ rất nhanh. Danh sách kiểu RDB có mã riêng cho từng encoding: `HASH_LISTPACK` 16, `ZSET_LISTPACK` 17, `SET_INTSET` 11, `LIST_QUICKLIST_2` 18, `STREAM_LISTPACKS_2` 19… [P3]
2. **TTL là tuyệt đối.** Nạp một file RDB cũ thì key đã quá hạn bị bỏ ngay lúc nạp; log lab ghi `keys loaded: 6, keys expired: 0`.
3. **Thứ tự key là thứ tự của bảng băm**, không phải thứ tự chèn. Hai file RDB của cùng một dataset không nhất thiết giống nhau từng byte.

RDB không có khả năng ghi thêm: mỗi lần chụp là viết lại **toàn bộ** vào file tạm rồi đổi tên đè lên file cũ, nên file trên đĩa lúc nào cũng trọn vẹn và sao chép an toàn khi server đang chạy. [P1]

### 1.4 Khi nào chụp

Mặc định `save 3600 1 300 100 60 10000`: chụp sau 1 giờ nếu có ít nhất 1 thay đổi, sau 5 phút nếu có 100, sau 1 phút nếu có 10 000. [P4] (Lab: `CONFIG GET save` trả đúng chuỗi này.) Nếu lần chụp nền gần nhất thất bại, mặc định `stop-writes-on-bgsave-error yes` khiến server **từ chối lệnh ghi** cho tới khi chụp được, để người vận hành không thể không biết. [P4]

---

## 2. `fork()` và copy-on-write

![[Database-Mastery/assets/dbm-kv-03-fork-copy-on-write.svg]]

### 2.1 `fork` chép gì

`fork()` tạo tiến trình con có **cùng không gian địa chỉ ảo**. Kernel không chép dữ liệu; nó chép **bảng trang** và đánh dấu mọi trang là chỉ đọc cho cả hai bên. Bảng trang tốn 8 byte cho mỗi trang 4 KB: tài liệu Redis lấy ví dụ instance 24 GB cần chép 48 MB bảng trang. [P2]

Việc chép bảng trang diễn ra **trong luồng chính**, nên `fork` là một khoảng dừng. Tài liệu đưa các số đo từ khoảng 9–13 ms mỗi GB trên máy vật lý, tới hơn 200 ms mỗi GB trên một số môi trường ảo hoá Xen đời cũ. [P2] Trong lab, `latest_fork_usec` là 19 525 µs cho 537 MB (máy ảo 2 vCPU).

### 2.2 Chi phí sau `fork`: đếm theo trang, không theo lệnh

Sau `fork`, khi tiến trình cha ghi vào một trang, kernel chép trang đó cho cha rồi mới cho ghi; con vẫn thấy bản cũ. RAM phụ trội = số trang bị chạm × 4 KB.

Lab với 3 triệu key, value 100 byte (số MB ghi theo cách Redis in ra trong log `Fork CoW`):

| Tải trong lúc `BGSAVE` | Copy-on-write |
|---|---|
| Không ghi gì | 1 MB |
| 1,5 triệu `SET` tạo **key mới** | 33 MB |
| 1,5 triệu `SET` **đè key cũ**, chọn ngẫu nhiên trong 3 triệu key | **505 MB** (dataset 753 MB) |

Cùng số lệnh, chênh nhau 15 lần. Key mới được cấp ở vùng nhớ mới (trang mới không cần chép), chỉ chạm vào bảng băm. Ghi đè rải rác thì gần như mỗi lệnh chạm một trang cũ khác nhau: trang chứa entry của key, trang chứa value bị giải phóng. Đây cũng là lý do Redis tránh rehash khi có tiến trình con (KV-02, mục 6.2).

Redis ghi con số này vào log khi tiến trình con kết thúc (`Fork CoW for RDB: current 505 MB, peak 505 MB, average 429 MB`) và vào `INFO persistence` (`current_cow_size` trong lúc chạy, `rdb_last_cow_size`, `aof_last_cow_size` sau khi xong; các trường này tính bằng byte).

### 2.3 Transparent huge pages

Với THP, kernel gộp bộ nhớ thành trang 2 MB. Copy-on-write khi đó chép **cả 2 MB cho mỗi trang bị chạm**: theo tài liệu, trên một instance bận chỉ vài vòng event loop là gần như toàn bộ bộ nhớ tiến trình bị chép, gây cả trễ lẫn phình RAM. [P2] Cách tắt toàn hệ thống: ghi `never` vào `/sys/kernel/mm/transparent_hugepage/enabled`. [P2] Ngoài ra `redis.conf` 7.0 có `disable-thp yes` mặc định, tức Redis tự tắt THP cho riêng tiến trình của nó. [P4] (Máy lab đang ở chế độ `madvise`.)

### 2.4 Overcommit

Lúc khởi động, Redis 7.0.15 trong lab in cảnh báo `Memory overcommit must be enabled!` vì máy có `vm.overcommit_memory = 0`. Lý do: `fork` một tiến trình 20 GB trên máy còn trống 10 GB về mặt sổ sách là "xin thêm 20 GB", kernel có thể từ chối dù thực tế copy-on-write chỉ cần một phần nhỏ. Đặt `vm.overcommit_memory = 1` để `fork` không bị từ chối oan (nội dung cảnh báo trong log lab).

---

## 3. AOF: nhật ký lệnh

### 3.1 Trong file có gì

File incr trong lab, sau bốn lệnh `SET k1 v1`, `INCR n`, `EXPIRE k1 100`, `SETEX k2 50 v` (xuống dòng lược bớt):

```
*2 $6 SELECT $1 0
*3 $3 SET $2 k1 $2 v1
*2 $4 INCR $1 n
*3 $9 PEXPIREAT $2 k1 $13 1798032422229
*5 $3 SET $2 k2 $1 v $4 PXAT $13 1798032372241
```

Ba điều đáng chú ý:

- Định dạng là chính **giao thức Redis** (RESP): `*N` là số đối số, `$L` là độ dài từng đối số. Phát lại AOF là cho một client giả gửi lại các lệnh này. Vì là văn bản, file sửa tay được khi cần cứu dữ liệu. [P1]
- `SELECT 0` được chèn để lệnh sau biết thuộc database nào.
- **`EXPIRE k1 100` biến thành `PEXPIREAT` với mốc tuyệt đối**, `SETEX` biến thành `SET … PXAT`. Nếu ghi nguyên văn "100 giây nữa", phát lại sau một giờ sẽ hồi sinh key đáng lẽ đã chết. AOF ghi **hiệu ứng**, không nhất thiết ghi lệnh gốc.

### 3.2 Đường đi của một lệnh ghi tới đĩa

1. Luồng chính thực thi lệnh, nối dạng RESP của nó vào bộ đệm AOF trong RAM (`aof_buffer_length` trong `INFO`).
2. Trước khi quay lại chờ sự kiện, luồng chính gọi `write(2)` đẩy bộ đệm vào file. Dữ liệu lúc này nằm trong **page cache của kernel**.
3. `fsync` đưa page cache xuống thiết bị. Từ Redis 2.4 việc này chạy ở **luồng nền**. [P2]

Ba chính sách `appendfsync` khác nhau ở bước 3 [P1][P2]:

| Chính sách | Hành vi | Mất tối đa khi mất điện |
|---|---|---|
| `always` | `fsync` sau mỗi lô lệnh, **trước khi** trả lời client; các lệnh cùng một vòng event loop gộp chung một `fsync` | Không mất lệnh đã trả `OK`; rất chậm trên đĩa chậm |
| `everysec` (mặc định) | Luồng nền `fsync` mỗi giây | Khoảng 1 giây khi đĩa theo kịp; không có cận cứng khi `fsync` bị treo (mục 6.3) |
| `no` | Không gọi `fsync`; kernel tự xả, trên Linux thường khoảng 30 giây | Tới hàng chục giây |

So với PostgreSQL: `always` tương ứng `synchronous_commit = on` (trả lời sau khi WAL đã xuống đĩa), `everysec` gần với `synchronous_commit = off` (WAL writer xả định kỳ, chấp nhận mất một cửa sổ nhỏ nhưng không hỏng dữ liệu). Khác biệt lớn: WAL của PostgreSQL ghi thay đổi ở mức trang và có checkpoint; AOF ghi lệnh logic và "checkpoint" của nó là rewrite.

### 3.3 AOF nhiều phần và rewrite

![[Database-Mastery/assets/dbm-kv-03-aof-rewrite-va-thu-tu-nap.svg]]

Từ 7.0, thư mục `appendonlydir` chứa ba loại file. Lab:

```
appendonly.aof.1.base.rdb      ← ảnh chụp, định dạng RDB (aof-use-rdb-preamble yes)
appendonly.aof.1.incr.aof      ← lệnh từ sau ảnh chụp
appendonly.aof.manifest        ← "file appendonly.aof.1.base.rdb seq 1 type b"
                                  "file appendonly.aof.1.incr.aof seq 1 type i"
```

Quy trình rewrite [P1], khớp với log lab:

1. Cha `fork()`. Con có ảnh dataset tại thời điểm đó.
2. Cha **mở một file incr mới** và ghi mọi lệnh từ đây vào đó (log: `Creating AOF incr file appendonly.aof.2.incr.aof on background rewrite`).
3. Con viết base mới vào file tạm (log: `Successfully created the temporary AOF base file`).
4. Con xong: cha dựng manifest mới trỏ tới base mới + incr mới, rồi **thay manifest một cách nguyên tử**.
5. File cũ bị xoá ở luồng nền (log: `Removing the history file … in the background`).

Nếu rewrite thất bại giữa chừng thì không mất gì: base cũ cộng mọi file incr (kể cả cái vừa mở) vẫn là dataset đầy đủ. Redis còn giãn dần tần suất thử lại để không sinh ra hàng loạt file incr. [P1]

Trước 7.0, cha phải **đệm trong RAM** mọi lệnh phát sinh trong lúc rewrite rồi nối vào file mới ở cuối [P1]: tốn RAM gấp đôi cho phần ghi mới và có một nhịp chặn khi nối. Thiết kế nhiều phần bỏ được cả hai.

Rewrite tự động theo hai tham số: `auto-aof-rewrite-percentage 100` (AOF lớn gấp đôi so với sau lần rewrite trước) và `auto-aof-rewrite-min-size 64mb`. [P4] Redis không chạy đồng thời một lần chụp RDB và một lần rewrite AOF: `BGREWRITEAOF` gọi trong lúc đang chụp sẽ được xếp lịch chạy sau. [P1]

---

## 4. Khởi động: nạp gì, theo thứ tự nào

Quy tắc trong tài liệu: khi cả hai cùng tồn tại, Redis dựng lại dataset từ **AOF** vì nó đầy đủ hơn. [P1] Lab cho thấy quy tắc thực tế chặt hơn thế: quyết định dựa trên **cấu hình `appendonly`**, không dựa trên file nào mới hơn.

| Cấu hình khi khởi động | Trên đĩa có | Kết quả quan sát (7.0.15) |
|---|---|---|
| `appendonly no` | `dump.rdb` (+ thư mục AOF) | Nạp `dump.rdb`; thư mục AOF bị bỏ qua |
| `appendonly yes` | Thư mục AOF + `dump.rdb` | Nạp base rồi incr theo manifest; `dump.rdb` bị bỏ qua |
| `appendonly yes` | **Chỉ** `dump.rdb` | Tạo base **rỗng** (`keys loaded: 0`); `dump.rdb` bị bỏ qua: **server lên với 0 key** |
| `appendonly yes` | Thư mục AOF **cũ** + `dump.rdb` mới hơn | Nạp AOF cũ; key chỉ có trong `dump.rdb` biến mất |

Khi nạp AOF, log cho thấy thứ tự: `Reading RDB base file on AOF loading…` → `DB loaded from base file` → `DB loaded from incr file` → `Opening AOF incr file … on server start`.

Thời gian nạp cũng là một phần của tính sẵn sàng: lab nạp 4,2 triệu key (112 MB file RDB) mất **9,35 giây**, trong lúc đó mọi lệnh nhận lỗi `LOADING Redis is loading the dataset in memory`.

---

## 5. Kịch bản mất dữ liệu, xếp theo nguyên nhân

| # | Kịch bản | Mất gì | Vì sao |
|---|---|---|---|
| 1 | Chỉ RDB, tiến trình chết (`kill -9`, OOM killer) | Mọi thứ từ lần chụp cuối | Giữa hai lần chụp không có gì trên đĩa. Lab: `SET important 1`, `kill -9`, khởi động lại → key không còn |
| 2 | AOF `everysec`, **tiến trình** chết | Gần như không | `write(2)` đã đưa dữ liệu vào page cache; kernel còn sống sẽ xả. Lab: `kill -9` ngay sau `SET` → key còn |
| 3 | AOF `everysec`, **mất điện** hoặc kernel panic | Khoảng 1–2 giây; nhiều hơn nếu `fsync` đang treo | Page cache chưa `fsync` mất theo RAM |
| 4 | AOF `always`, mất điện | Không mất lệnh đã `OK`, nếu thiết bị thật sự tôn trọng `fsync` | ◇ Ổ đĩa/bộ điều khiển có cache ghi không được bảo vệ nguồn có thể báo xong khi chưa ghi; đây là kiến thức nền về lưu trữ, không phải từ tài liệu Redis |
| 5 | Bật AOF bằng cách sửa cấu hình rồi restart | **Toàn bộ** | Mục 4, dòng 3 |
| 6 | Thư mục AOF cũ còn sót | Mọi thứ sau thời điểm AOF cũ | Mục 4, dòng 4 |
| 7 | Master không persistence tự khởi động lại | Toàn bộ, **cả trên replica** | Master lên rỗng, replica đồng bộ lại theo master rỗng (chi tiết ở bài replication) |
| 8 | `FLUSHALL` nhầm | Toàn bộ, trừ khi kịp chặn rewrite | Lệnh được ghi vào AOF như mọi lệnh khác; có thể cứu bằng cách dừng server và cắt lệnh đó khỏi file trước lần rewrite kế tiếp [P1] |
| 9 | Đĩa đầy | Lệnh ghi sau đó | `aof_last_write_status` báo lỗi; chụp RDB lỗi thì `stop-writes-on-bgsave-error` chặn ghi [P4] |

---

## 6. Những vấn đề hóc búa

### 6.1 Bật AOF sai cách: server khởi động với 0 key

**Hiện tượng.** Server đang chạy chỉ với RDB. Ai đó thêm `appendonly yes` vào cấu hình và restart. Server lên, không lỗi, `DBSIZE` trả 0. Lần `BGSAVE` kế tiếp ghi đè `dump.rdb` bằng dataset rỗng.

**Nguyên nhân.** Khi `appendonly yes`, đường khởi động chỉ đi qua AOF. Không có manifest thì server coi như AOF rỗng và tạo base mới từ bộ nhớ đang trống. Lab trên 7.0.15: log ghi `Creating AOF base file appendonly.aof.1.base.rdb on server start`, và key đã `SAVE` trước đó trả về rỗng.

**Hệ thống xử lý tới đâu.** Tài liệu cảnh báo rõ rằng chỉ đổi cấu hình rồi restart có thể mất dữ liệu, và đưa quy trình đúng [P1]: sao lưu `dump.rdb`; `CONFIG SET appendonly yes` trên server **đang chạy** (lệnh này kích hoạt một lần rewrite tạo base từ dữ liệu trong RAM); chờ `aof_rewrite_in_progress` và `aof_rewrite_scheduled` về 0 và `aof_last_bgrewrite_status` là `ok`; rồi mới cập nhật file cấu hình (`CONFIG REWRITE`).

**Phát hiện.** Sau mọi lần restart: so `DBSIZE` với trước đó; đọc dòng `keys loaded` trong log.

**Lab.** Xem Lab 4.

### 6.2 RAM tăng vọt và server bị OOM giữa lúc chụp

**Hiện tượng.** Instance dùng 60% RAM máy, chạy ổn nhiều tuần. Một đợt ghi đè hàng loạt trùng lúc `BGSAVE`: RSS của hai tiến trình cộng lại vượt RAM, OOM killer giết Redis.

**Nguyên nhân.** Mục 2.2: ghi đè rải khắp keyspace chép gần hết các trang. Trong lab, 505 MB trên dataset 753 MB, tức khoảng 67%. Tiến trình con càng chạy lâu (đĩa chậm, dataset lớn) thì cửa sổ càng dài; lab cho thấy `BGSAVE` mất 6 giây khi rảnh nhưng 37 giây khi máy 2 vCPU phải vừa ghi vừa chụp.

**Giới hạn còn lại.** Không có cách nào giảm copy-on-write ngoài việc ghi ít hơn hoặc chụp nhanh hơn. Redis chỉ giúp gián tiếp: tránh rehash khi có con, và tắt THP.

**Phát hiện.** `current_cow_size` trong lúc chạy; `rdb_last_cow_size`, `aof_last_cow_size`; dòng `Fork CoW` trong log. Vẽ đồ thị các giá trị này theo thời gian để biết mức xấu nhất **thực tế** của workload.

**Xử lý.** Chừa RAM theo mức copy-on-write đo được, không theo quy tắc ngón tay cái; xếp lịch job ghi đè hàng loạt lệch với lịch chụp; chụp trên replica thay vì master; đặt `vm.overcommit_memory = 1` để `fork` không bị từ chối.

### 6.3 `everysec` và quy tắc hai giây

**Hiện tượng.** Độ trễ p99 nhảy lên hàng trăm mili-giây đúng lúc đĩa bận (đang rewrite, hoặc một tiến trình khác ghi nặng), dù `fsync` đã chạy ở luồng nền.

**Nguyên nhân.** `write(2)` và `fsync` trên cùng một file không độc lập: khi `fsync` đang chạy, `write` vào file đó có thể bị kernel chặn. Redis biết điều này: nếu tới lúc cần `write` mà `fsync` nền trước đó **chưa xong**, luồng chính **hoãn `write`** và để dữ liệu trong bộ đệm. Nhưng chỉ hoãn tối đa **hai giây**; quá mốc đó nó ghi bất chấp, và lần `write` ấy có thể chặn luồng chính. [P2]

**Hệ quả độ bền.** "Mất tối đa một giây" là trường hợp đĩa khoẻ. Trong lúc `write` bị hoãn (tối đa hai giây), dữ liệu còn nằm trong bộ đệm của tiến trình, nên **kể cả `kill -9` cũng làm mất** phần chưa `write`. Sau mốc hai giây Redis vẫn `write` nhưng không gọi thêm `fsync` khi lần trước chưa xong, nên nếu `fsync` treo lâu thì phần mất khi mất điện cũng dài theo, không dừng ở hai giây (`flushAppendOnlyFile` trong `aof.c`). [M1]

**Phát hiện.** `aof_delayed_fsync` trong `INFO persistence` đếm số lần phải hoãn; `aof_pending_bio_fsync`; `strace -T -e trace=fdatasync,write` trên tiến trình để thấy lời gọi nào chậm. [P2]

**Xử lý.** Đĩa riêng, đủ nhanh cho AOF. `no-appendfsync-on-rewrite yes` bỏ `fsync` trong lúc có tiến trình con đang ghi nặng: bớt trễ, đổi lại trong khoảng đó độ bền tụt xuống mức `appendfsync no`. [P2][P4]

### 6.4 `fork` trên instance lớn: khoảng dừng không tránh được

**Hiện tượng.** Mỗi lần chụp hoặc rewrite, mọi client khựng vài chục tới vài trăm mili-giây, đều đặn như đồng hồ.

**Nguyên nhân.** Chép bảng trang là O(RSS) và diễn ra trên luồng chính (mục 2.1). Con số mỗi GB phụ thuộc mạnh vào tầng ảo hoá. [P2]

**Phát hiện.** `latest_fork_usec` trong `INFO stats`; sự kiện `fork` trong latency monitor.

**Xử lý.** Giữ mỗi instance vừa phải (chia bằng Cluster) thay vì một instance vài chục GB; giảm tần suất chụp; đo `fork` trên đúng loại máy sẽ chạy production trước khi chốt kích thước instance.

### 6.5 AOF hỏng: đuôi cụt thì sống, giữa file thì chết

**Hiện tượng.** Sau sự cố mất điện, server (a) khởi động được nhưng thiếu lệnh cuối, hoặc (b) không khởi động.

**Nguyên nhân và cách hệ thống xử lý.**
- (a) Lệnh cuối bị ghi dở. Mặc định `aof-load-truncated yes`: server cắt bỏ phần dở và chạy tiếp. Lab: cắt 7 byte cuối file incr → log `!!! Truncating the AOF appendonly.aof.1.incr.aof at offset 155 !!!`, server trả `PONG`, key cuối cùng mất, các key trước còn. [P1][P4]
- (b) Byte sai ở **giữa** file. Server dừng với `Bad file format reading the append only file … make a backup of your AOF file, then use ./redis-check-aof --fix <filename.manifest>`. Lab: sửa một byte ở lệnh thứ hai → server không lên; `redis-check-aof` báo `ok_up_to=23 … diff=132`.

Bản 8.x còn có `aof-load-corrupt-tail-max-size`: cho phép server tự cắt phần đuôi hỏng nếu nó không dài quá mức cấu hình; thông báo lỗi trên 8.8.6 và 8.12.2 gợi ý giá trị cần đặt. [M1]

**Giới hạn.** `--fix` cắt bỏ **mọi thứ từ điểm hỏng tới hết file**. Hỏng ở đầu file nghĩa là mất gần hết. Tài liệu khuyên chạy không có `--fix` trước, xem offset, và sửa tay nếu được vì định dạng là văn bản. [P1] Phần base ở định dạng RDB có CRC64 riêng; phần incr không có checksum từng lệnh.

**Xử lý.** Luôn sao lưu thư mục AOF trước khi `--fix`. Đừng coi AOF là bản sao lưu: nó nằm cùng đĩa, cùng máy.

### 6.6 Persistence không phải là backup

**Hiện tượng.** Có cả RDB và AOF `everysec`, vẫn mất dữ liệu sau một lệnh `FLUSHALL` nhầm, một bản phát hành xoá nhầm key, hoặc hỏng đĩa.

**Nguyên nhân.** Cả hai file ghi nhận trung thành mọi thay đổi, kể cả thay đổi sai, và nằm trên cùng thiết bị với server.

**Xử lý.** Tài liệu đưa một nếp cụ thể [P1]: sao chép file RDB theo giờ và theo ngày (an toàn khi server đang chạy vì file được đổi tên nguyên tử), giữ nhiều thế hệ, và đưa ít nhất một bản mỗi ngày ra **ngoài máy, ngoài trung tâm dữ liệu**. Với AOF nhiều phần: tạm tắt rewrite tự động (`auto-aof-rewrite-percentage 0`), chờ `aof_rewrite_in_progress` về 0, sao chép cả thư mục, rồi bật lại.

---

## 7. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **Redis 7.0.15** (Linux x86-64, 2 vCPU, 8 GB RAM, `vm.overcommit_memory = 0`, THP `madvise`). Thời gian và số MB phụ thuộc máy; hãy coi tỷ lệ giữa các trường hợp là kết quả chính.

### Lab 1 — Đọc file RDB

```bash
R="redis-cli -p 6411"
$R SET user:1 An; $R SET n 12345; $R SET tmp x EX 1000; $R HSET h a 1; $R SAVE
python3 -c "
d=open('dump.rdb','rb').read()
print(''.join(chr(b) if 32<=b<127 else '<%02x>'%b for b in d))"
```

Kết quả ở mục 1.1 (143 byte).

### Lab 2 — AOF nhiều phần và rewrite

```bash
$R CONFIG SET appendonly yes; sleep 2
$R SET k1 v1; $R INCR n; $R EXPIRE k1 100; $R SETEX k2 50 v
cat appendonlydir/appendonly.aof.manifest; cat appendonlydir/*.incr.aof
$R BGREWRITEAOF; sleep 2; ls appendonlydir     # …2.base.rdb  …2.incr.aof  manifest
```

Quan sát: `PEXPIREAT`/`PXAT` thay cho `EXPIRE`/`SETEX`; sau rewrite số thứ tự file tăng từ 1 lên 2 và file cũ bị xoá.

### Lab 3 — Đo copy-on-write

```bash
$R DEBUG POPULATE 3000000 key 100            # cần --enable-debug-command local
$R BGSAVE                                     # (a) không ghi: rdb_last_cow_size 1204224
$R BGSAVE; redis-benchmark -p 6411 -q -t set -r 3000000 -n 1500000 -d 100 -P 16
                                              # (b) key MỚI (benchmark sinh tên key khác): 34840576
V=$(head -c 100 /dev/zero | tr '\0' z)
$R BGSAVE; redis-benchmark -p 6411 -q -n 1500 -c 4 \
  EVAL "for i=1,1000 do redis.call('SET','key:'..math.random(0,2999999), ARGV[1]) end" 0 $V
$R INFO persistence | grep -E "current_cow_size|rdb_last_cow_size"   # (c) ĐÈ key cũ: 530288640
$R INFO stats | grep latest_fork_usec         # 19525 rồi 14821
```

Trường hợp (b) ban đầu là một nhầm lẫn có ích: `redis-benchmark -r` sinh key dạng `key:000000123456`, không trùng key của `DEBUG POPULATE`, nên nó chèn key mới thay vì ghi đè. Chính sự khác biệt đó cho thấy copy-on-write phụ thuộc trang bị chạm.

### Lab 4 — Hai cách mất sạch dữ liệu khi khởi động

```bash
# Thư mục dữ liệu trống. Server chỉ có RDB:
redis-server --port 6411 --dir $D --daemonize yes --save ""
$R SET from_rdb 1; $R SAVE; $R SHUTDOWN NOSAVE
# "Bật AOF" bằng tham số cấu hình rồi khởi động lại:
redis-server --port 6411 --dir $D --daemonize yes --save "" --appendonly yes
$R GET from_rdb        # (nil)   ← dump.rdb vẫn nằm đó nhưng không được nạp
```

Biến thể thứ hai: thư mục có `appendonlydir` từ một lần bật AOF trước đây và một `dump.rdb` mới hơn; khởi động với `--appendonly yes` nạp AOF cũ, khởi động với `--appendonly no` nạp `dump.rdb`. Hai lần khởi động cho hai dataset khác nhau từ cùng một thư mục.

### Lab 5 — Tiến trình chết và AOF hỏng

```bash
# RDB-only: SET rồi kill -9 → mất.  AOF everysec: SET rồi kill -9 ngay → còn.
# Đuôi cụt:
F=$(ls appendonlydir/*.incr.aof); truncate -s $(( $(stat -c %s $F) - 7 )) $F   # server vẫn lên, mất lệnh cuối
# Hỏng giữa: đổi 1 byte ở lệnh thứ hai → server không lên
redis-check-aof appendonlydir/appendonly.aof.manifest
# BASE AOF … is valid / AOF analyzed: … ok_up_to=23 … / … is not valid. Use the --fix option
```

Tôi **không** chạy thí nghiệm mất điện thật (không cắt nguồn được trong sandbox); dòng 3 và 4 của bảng ở mục 5 là theo tài liệu.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`fork()` nhân đôi RAM"
> Không: nó chép bảng trang (48 MB cho 24 GB). Nhưng "không bao giờ tốn thêm RAM" cũng sai: lab đo khoảng 67% dung lượng dataset bị chép khi ghi đè rải rác. [P2]

> [!question]- "`everysec` mất tối đa đúng một giây"
> Đó là khi đĩa theo kịp. Khi `fsync` chậm, `write` bị hoãn tới hai giây, và `fsync` treo lâu thì cửa sổ mất dữ liệu còn dài hơn. [P2][M1]

> [!question]- "Có AOF thì `kill -9` vẫn mất dữ liệu trong một giây cuối"
> Thường là không: dữ liệu đã `write` nằm trong page cache và kernel vẫn xả. Thứ mất là phần còn trong bộ đệm của tiến trình (hiếm, trừ lúc `write` đang bị hoãn). Mất điện mới làm mất page cache.

> [!question]- "Bật cả RDB lẫn AOF thì khi khởi động Redis chọn file mới hơn"
> Không có so sánh thời gian nào. `appendonly yes` thì AOF, ngược lại thì RDB (mục 4).

> [!question]- "AOF ghi đúng lệnh client gửi"
> Nó ghi lệnh tương đương có kết quả xác định: `EXPIRE` thành `PEXPIREAT`, `SETEX` thành `SET … PXAT`.

> [!question]- "AOF hỏng thì `redis-check-aof --fix` là xong"
> `--fix` cắt từ điểm hỏng tới hết file. Hỏng sớm là mất nhiều. [P1]

> [!question]- "Replica thay được persistence"
> Master không persistence mà tự khởi động lại sẽ lên rỗng và kéo các replica rỗng theo.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Trong RDB, byte `C0` theo sau là `07` nghĩa là gì? Còn `07` đứng một mình ở vị trí độ dài?
> `C0`: hai bit cao `11` = mã hoá đặc biệt, loại 0 = số nguyên 8 bit, giá trị 7. `07` đứng một mình: hai bit cao `00` = độ dài 7, theo sau là 7 byte chuỗi.

> [!question]- Câu 2. Instance 40 GB, `fork` đo được 12 ms/GB. Khoảng dừng mỗi lần chụp là bao nhiêu, và bảng trang lớn cỡ nào?
> Khoảng 480 ms mỗi lần `fork`. Bảng trang: 40 GB / 4 KB × 8 byte = 80 MB.

> [!question]- Câu 3. Job chạy lúc 2 giờ sáng cập nhật TTL của mọi key bằng `EXPIRE`, trùng lịch `BGSAVE`. Dự đoán copy-on-write?
> Gần bằng toàn bộ phần bộ nhớ chứa bảng băm và bảng TTL, cộng các trang metadata bị chạm: đặt TTL cho mọi key là ghi rải khắp keyspace. Nên lệch lịch.

> [!question]- Câu 4. AOF `always` trên Redis có tương đương `synchronous_commit = on` của PostgreSQL về mọi mặt không?
> Về "trả lời sau khi đã `fsync`" thì có. Nhưng Redis không có rollback và không có khái niệm transaction nhiều lệnh được ghi nguyên tử theo nghĩa WAL; và nhân bản vẫn bất đồng bộ.

> [!question]- Câu 5. Sau rewrite, vì sao phải thay **manifest** nguyên tử thay vì chỉ đổi tên file base?
> Vì trạng thái đúng là một **cặp** (base nào đi với những incr nào). Đổi tên riêng base rồi sập trước khi cập nhật danh sách incr sẽ phát lại sai tập lệnh. Một file manifest được thay nguyên tử giữ cặp đó luôn nhất quán.

> [!question]- Câu 6. Server chỉ dùng làm cache, dữ liệu dựng lại được. Cấu hình persistence nào hợp lý?
> Tắt cả hai (`save ""`, `appendonly no`) để khỏi trả giá `fork` và I/O, miễn là hiểu rằng restart cho ra cache rỗng và hệ thống phía sau chịu được đợt nạp lại; và không để master như vậy tự khởi động lại nếu có replica.

---

## 10. Checklist thực hành

- [ ] Biết chính xác `appendonly`, `appendfsync`, `save` của từng instance, và giá trị đó có trong **file cấu hình** chứ không chỉ trong bộ nhớ.
- [ ] Mọi thay đổi `appendonly` đi qua `CONFIG SET` trên server đang chạy, chờ rewrite xong, rồi mới `CONFIG REWRITE`.
- [ ] Thư mục dữ liệu không có `appendonlydir` hoặc `dump.rdb` mồ côi từ cấu hình cũ.
- [ ] Sau mỗi lần restart có bước so `DBSIZE` và đọc `keys loaded` trong log.
- [ ] Đã vẽ đồ thị `rdb_last_cow_size`, `aof_last_cow_size`, `latest_fork_usec`, `aof_delayed_fsync`.
- [ ] RAM chừa cho copy-on-write dựa trên số đo ở tải ghi cao nhất.
- [ ] `vm.overcommit_memory = 1`; THP đã tắt (hoặc xác nhận `disable-thp yes`).
- [ ] AOF nằm trên đĩa không bị tranh I/O; đã quyết định có dùng `no-appendfsync-on-rewrite` hay không và hiểu cái giá.
- [ ] Có bản sao RDB theo lịch ở **máy khác**, và đã thử khôi phục từ nó.
- [ ] Biết thời gian nạp lại dataset (giây mỗi GB) để ước lượng thời gian ngừng khi restart.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Quy trình chuyển RDB → AOF và cảnh báo mất dữ liệu khi chỉ sửa cấu hình rồi restart; nạp AOF khi cả hai tồn tại; các bước rewrite ≥ 7.0 và < 7.0; giãn tần suất thử lại; AOF cụt và hỏng, `redis-check-aof`; ba mức `appendfsync`, `no` ≈ 30 giây trên Linux; không chạy đồng thời chụp RDB và rewrite; nếp sao lưu; nhóm lệnh `BACKUP` từ 8.10; cứu sau `FLUSHALL` | P1 |
| Bảng trang 48 MB cho 24 GB; bảng thời gian `fork` theo môi trường; THP và lệnh tắt; `write(2)`/`fdatasync(2)`, `fsync` ở luồng nền từ 2.4; hoãn `write` tối đa hai giây với `everysec`; `always` gộp `fsync`; `no-appendfsync-on-rewrite`; lệnh `strace` | P2 |
| `RDB_VERSION 10`; sơ đồ mã hoá độ dài và mã hoá đặc biệt; mã các kiểu RDB; các opcode 250–255 | P3 |
| Mặc định `save 3600 1 300 100 60 10000`, `stop-writes-on-bgsave-error yes`, `rdbcompression yes`, `rdbchecksum yes`, `appendfsync everysec`, `auto-aof-rewrite-percentage 100`, `auto-aof-rewrite-min-size 64mb`, `aof-load-truncated yes`, `aof-use-rdb-preamble yes`, `no-appendfsync-on-rewrite no`, `disable-thp yes` | P4 |
| Phiên bản hiện hành của Redis và Valkey | P5, P6 |
| Nội dung file RDB và AOF, log rewrite, tên các trường `INFO persistence`, số đo copy-on-write và `fork`, thời gian nạp, bảng hành vi khởi động (mục 4), kết quả `kill -9`, AOF cụt và hỏng | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |
| Bộ đệm AOF được `write` trong `beforeSleep`; `CONFIG SET appendonly yes` gọi `startAppendOnly` và kích hoạt rewrite; quy tắc hoãn và `fsync` của `everysec`; bảng hành vi khởi động, AOF cụt và hỏng trên 8.x | M1 và lab 2026-12-24 |
| ◇ Thiết bị lưu trữ có thể không tôn trọng `fsync` | Kiến thức nền, **chưa mở nguồn đối chiếu** |

### Danh mục nguồn

- **P1** — Redis docs, *Persistence*: https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/
- **P2** — Redis docs, *Diagnosing latency issues*: https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/
- **P3** — Redis 7.0 `src/rdb.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/rdb.h
- **P4** — `redis.conf` nhánh 7.0: https://raw.githubusercontent.com/redis/redis/7.0/redis.conf
- **M1** — Mã nguồn Redis theo tag (`aof.c`, `server.c`, `config.c`): https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2
- **P5** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **P6** — Valkey releases: https://github.com/valkey-io/valkey/releases

> Lưu ý trung thực: (1) **Mâu thuẫn bề ngoài giữa tài liệu và thực nghiệm**: tài liệu nói khi cả RDB và AOF tồn tại thì nạp AOF "vì đầy đủ hơn"; lab cho thấy trên 7.0.15 quyết định theo `appendonly`, và với `appendonly yes` mà chưa có AOF thì `dump.rdb` bị bỏ qua hoàn toàn. Điều này khớp với cảnh báo mất dữ liệu ở phần chuyển RDB sang AOF của chính tài liệu đó, và đợt rà 2026-12-24 thấy hành vi đó giống nhau trên 7.0.15, 8.8.6, 8.12.2; chưa kiểm trên Valkey. (2) Đường ghi AOF ở mục 3.2 đã đối chiếu với `aof.c`, `server.c`; định dạng RDB thì chưa đọc `rdb.c` chi tiết. (3) Ý nghĩa từng trường `AUX` và chi tiết `RESIZEDB` là tôi suy từ nội dung file lab và tên opcode, không phải từ một bản đặc tả. (4) Số đo `fork` và copy-on-write lấy trên máy ảo nhỏ; trên máy thật con số tuyệt đối sẽ khác. (5) Chưa thử mất điện thật và chưa thử `appendfsync always`.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong|KV-02 Redis: cấu trúc dữ liệu bên trong]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|KV-04 Redis: replication, Sentinel và Cluster]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB: LSM chi tiết, compaction, column family và write stall]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
