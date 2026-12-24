---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, redis, valkey, key-value, in-memory, data-structures, sds, listpack, quicklist, intset, skiplist, hash-table, rehash, radix-tree, learning]
aliases: [Redis data structures internals, Redis SDS, Redis listpack, Redis skiplist, Redis incremental rehash, Valkey hashtable, Redis rax stream]
---

# KV-02 — Redis: cấu trúc dữ liệu bên trong

> **Bài này dành cho ai?** Bạn đã biết Redis có "encoding gọn" và "encoding đầy đủ" (bài [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]]), giờ muốn nhìn xuống tận từng byte: một chuỗi nằm thế nào trong RAM, listpack mã hoá số 30 thành mấy byte, vì sao sorted set dùng skiplist chứ không dùng cây đỏ-đen, và bảng băm lớn dần ra sao mà không làm server đứng hình.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value (xem bản đồ các họ ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài đọc độc lập được; mọi con số đều kèm nguồn hoặc kết quả lab.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao ngưỡng `embstr` là đúng 44 byte, và `APPEND` 3 byte vào một chuỗi 45 byte làm nó chiếm bao nhiêu?
> 2. Listpack ghi số `70000` thành những byte nào, và vì sao nó thay được ziplist?
> 3. Thêm **một** số lớn vào một intset 500 phần tử thì tốn gì? Xoá số đó đi có lấy lại được không?
> 4. Skiplist của Redis khác bản gốc của Pugh ở đâu, và `ZRANK` chạy O(log N) nhờ trường nào?
> 5. Trong lúc incremental rehash, một key mới được ghi vào bảng nào, và RAM đỉnh là bao nhiêu?
> 6. Hashtable mới của Valkey 8.1 bỏ đi cấu trúc nào của dict cũ, và tiết kiệm được gì?

> [!summary] TL;DR (8 dòng)
> 1. Mọi value là một `robj` 16 byte (kiểu, encoding, 24 bit LRU/LFU, refcount, con trỏ) trỏ tới cấu trúc thật; từ 8.2 object trong keyspace nhúng luôn tên key.
> 2. **SDS** là chuỗi có header biến độ dài (1, 3, 5, 9 hoặc 17 byte) ghi `len` và `alloc`; nối chuỗi thì cấp phát dư gấp đôi (tới 1 MB) để lần sau khỏi `realloc`.
> 3. **Listpack** là một mảng byte liền: header 6 byte, các entry `encoding | data | backlen`, kết thúc bằng `0xFF`. `backlen` là độ dài của chính entry nên không còn cascading update như ziplist.
> 4. **Quicklist** = danh sách liên kết đôi của các listpack (mặc định mỗi nút tối đa 8 KB); **intset** = mảng số nguyên đã sắp, độ rộng 16/32/64 bit, chỉ nâng cấp chứ không hạ cấp.
> 5. **Sorted set** đầy đủ tới 8.10 = skiplist (P = 0.25, tối đa 32 tầng, có `span` để tính rank) + hash table (member → score); **8.12 thay bằng B+ tree** (`btree`).
> 6. **Hash table (dict)** luôn có kích thước là luỹ thừa của 2, giải quyết va chạm bằng xích, và **rehash tăng dần**: hai bảng cùng tồn tại, mỗi thao tác chuyển một bucket.
> 7. **Stream** = radix tree mà khoá là ID 128 bit big-endian, mỗi lá là một listpack chứa tối đa 100 entry / 4096 byte.
> 8. **Valkey 8.1** thay dict bằng bảng bucket 64 byte (7 phần tử mỗi bucket), bỏ `dictEntry`, tiết kiệm khoảng 20 byte mỗi key.

---

## 0. Ẩn dụ: hai cách xếp hồ sơ

Một văn phòng nhỏ có hai cách cất giấy tờ:

| Cách cất | Trong Redis | Ưu | Nhược |
|---|---|---|---|
| **Xếp chồng liền nhau trong một hộp**, muốn tìm thì lật từ đầu | listpack, intset | Không tốn chỗ cho nhãn và ngăn; lật rất nhanh vì mọi thứ nằm cạnh nhau (CPU cache) | Hộp to dần thì tìm tuyến tính chậm; chèn giữa phải dồn cả chồng |
| **Tủ nhiều ngăn có mục lục**, mỗi tờ một bìa riêng | hashtable, skiplist | Tìm O(1) hoặc O(log N) với mọi kích cỡ | Mỗi tờ tốn thêm bìa và nhãn (con trỏ, header cấp phát) |

Toàn bộ nghệ thuật cấu trúc dữ liệu của Redis là quyết định **khi nào chuyển từ hộp sang tủ**, và làm sao để việc dựng tủ mới không khiến cả văn phòng ngừng làm việc.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Mã nguồn trích trong bài là nhánh **Redis 7.0** (cùng dòng với bản 7.0.15 tôi chạy lab). [S2]–[S9]
> - Bảng phiên bản của Redis Open Source hiện liệt kê bản GA mới nhất là **8.12**; 7.2 và 7.4 là bản Extended còn hỗ trợ tới 2029. [S13]
> - Valkey: đã có **9.2** (9.2.0 GA ngày 18/11/2026, 9.2.2 ngày 09/12/2026). [S14] Hashtable mới thuộc về Valkey **8.1** trở lên. [S11]
> - Các định dạng listpack, intset, quicklist, rax có ở cả hai nhánh. Bảng băm cấp cao nhất là chỗ hai nhánh đã rẽ: bài mô tả `dict` cổ điển (mục 6) và hashtable của Valkey (mục 8) riêng.
> - Phần mô tả `robj`, `dict`, skiplist là của **7.0**. Redis 8.x đã đổi: từ 8.2 tên key và TTL nhúng vào object (`kvobj`), từ 8.12 sorted set lớn dùng B+ tree. [M1]
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 1. `robj`: 16 byte đứng trước mọi value

Mọi value trong keyspace được bọc bởi một `redisObject` [S4]:

```c
typedef struct redisObject {
    unsigned type:4;        // string, list, hash, set, zset, stream…
    unsigned encoding:4;    // raw, int, embstr, listpack, hashtable, skiplist…
    unsigned lru:LRU_BITS;  // 24 bit: đồng hồ LRU hoặc bộ đếm LFU
    int refcount;
    void *ptr;              // trỏ tới cấu trúc thật
} robj;
```

4 + 4 + 24 bit = 4 byte, `refcount` 4 byte, `ptr` 8 byte: tổng **16 byte** trên máy 64 bit (tự cộng từ định nghĩa struct). Từ 8.2 struct này có thêm cờ `iskvobj` và `metabits`, `refcount` thu còn 23 bit (8.8.6, vẫn 16 byte), và với key trong keyspace thì tên key nằm ngay sau struct trong cùng một khối. [M1] Ba hệ quả:

- **`type` tách khỏi `encoding`**: cùng là hash, hôm nay là listpack, mai là hashtable, API không đổi. Danh sách encoding còn dùng trong 7.0: `raw`, `int`, `embstr`, `hashtable`, `intset`, `skiplist`, `quicklist`, `stream`, `listpack`; `ziplist`, `zipmap`, `linkedlist` vẫn còn hằng số nhưng được ghi chú là không còn dùng. [S4]
- **24 bit `lru`** là toàn bộ thông tin mà eviction có về một key. Đó là lý do LRU/LFU của Redis chỉ là xấp xỉ.
- **Số nguyên nhỏ dùng chung**: Redis tạo sẵn các object cho số từ 0 tới 9999 (`OBJ_SHARED_INTEGERS 10000`). [S4] Trong lab 7.0.15, `OBJECT REFCOUNT` của key chứa `9999` trả `2147483647` (object dùng chung), còn `10000` trả `1`; trên 8.8.6 và 8.12.2 cả hai key đều trả `1`, vì value trong keyspace không dùng chung object nữa. [M1]

---

## 2. SDS: chuỗi có header biến độ dài

### 2.1 Cấu trúc

Redis không dùng chuỗi C trần. Mỗi chuỗi (key, value string, field của hash, member của set) là một **SDS**: một header đứng ngay trước mảng byte, con trỏ SDS chỉ vào đầu mảng byte nên vẫn truyền được cho hàm C thông thường. [S2]

```c
struct __attribute__ ((__packed__)) sdshdr8 {
    uint8_t len;          // số byte đang dùng
    uint8_t alloc;        // số byte đã cấp, không tính header và '\0'
    unsigned char flags;  // 3 bit thấp: loại header
    char buf[];
};
```

Có năm loại header, chọn theo độ dài chuỗi [S2]:

| Loại | `len`/`alloc` | Kích thước header | Chuỗi dài tới |
|---|---|---|---|
| `sdshdr5` | 5 bit cao của `flags` chứa độ dài, không có `alloc` | 1 byte | 31 byte |
| `sdshdr8` | `uint8_t` | 3 byte | 255 byte |
| `sdshdr16` | `uint16_t` | 5 byte | 65 535 byte |
| `sdshdr32` | `uint32_t` | 9 byte | ~4 GB |
| `sdshdr64` | `uint64_t` | 17 byte | — |

Cột "kích thước header" và "dài tới" là tôi tính từ kiểu của các trường; struct được khai báo `packed` nên không có padding. [S2]

Ba tính chất mà chuỗi C không có: `STRLEN` là O(1) (đọc `len`), chuỗi **an toàn nhị phân** (có thể chứa byte `\0` vì độ dài không dựa vào ký tự kết thúc), và nối chuỗi không phải lúc nào cũng `realloc` (nhờ `alloc`).

### 2.2 Vì sao `embstr` dừng ở 44 byte

Với chuỗi ngắn, Redis cấp **một khối duy nhất** chứa cả `robj` lẫn SDS (encoding `embstr`), thay vì hai khối rời (`raw`). Một khối 64 byte của allocator chứa được: 16 byte `robj` + 3 byte `sdshdr8` + N byte dữ liệu + 1 byte `\0`. Giải ra N = 64 − 16 − 3 − 1 = **44**. Đây là phép tính từ hai struct ở [S2][S4]; lab xác nhận ranh giới: chuỗi 44 byte báo `embstr`, 45 byte báo `raw`.

**Từ 8.2** phép tính trên chỉ đúng cho object không gắn key. Value nằm trong keyspace dùng chung khối 64 byte với tên key, nên còn ít chỗ hơn: lab 8.8.6 và 8.12.2 đo ngưỡng `embstr` là 38, 31, 21 byte với tên key dài 3, 10, 20 ký tự. [M1]

`embstr` là **bất biến**: mọi lệnh sửa (`APPEND`, `SETRANGE`) chuyển nó thành `raw` trước. Trong lab, `APPEND` 1 byte vào chuỗi 44 byte cho ra `raw` dài 45 với 47 byte dư.

### 2.3 Cấp phát dư khi nối chuỗi

Khi một SDS cần lớn lên, Redis cấp nhiều hơn mức cần: gấp đôi độ dài mới nếu độ dài mới dưới `SDS_MAX_PREALLOC` (1 MB), còn trên đó thì cộng thêm 1 MB. Hằng số 1 MB có trong [S2]; quy tắc gấp đôi tôi quan sát trực tiếp: chuỗi 45 byte `APPEND` thêm 3 byte → `len` 48, `avail` 60, khối cấp phát 112 byte (thay vì 64).

Hệ quả thực tế: một key bị `APPEND` nhiều lần có thể giữ gần **gấp đôi** RAM so với nội dung thật. Chuỗi được `SET` một lần thì không dư (`avail` 0 trong lab).

---

## 3. Listpack: mảng byte tự mô tả

### 3.1 Định dạng

![[Database-Mastery/assets/dbm-kv-02-listpack-dinh-dang-byte.svg]]

Một listpack là **một lần cấp phát** [S1]:

```
<tot-bytes: uint32 LE> <num-elements: uint16 LE> <entry> <entry> … <0xFF>
```

Mỗi entry gồm ba phần: `encoding` (byte đầu cho biết kiểu và, với chuỗi, độ dài), `data`, và `backlen`. Các kiểu mã hoá [S1]:

| Byte đầu | Ý nghĩa | Tổng số byte của phần encoding + data |
|---|---|---|
| `0xxxxxxx` | số nguyên không dấu 7 bit (0–127), giá trị nằm ngay trong byte | 1 |
| `10xxxxxx` | chuỗi dài tới 63 byte | 1 + độ dài |
| `110xxxxx` + 1 byte | số nguyên có dấu 13 bit | 2 |
| `1110xxxx` + 1 byte | chuỗi dài tới 4095 byte | 2 + độ dài |
| `0xF1` / `0xF2` / `0xF3` / `0xF4` | số nguyên có dấu 16 / 24 / 32 / 64 bit | 3 / 4 / 5 / 9 |
| `0xF0` + 4 byte độ dài | chuỗi dài | 5 + độ dài |
| `0xFF` | kết thúc listpack | — |

**Chuỗi trông giống số được lưu thành số.** Trong lab, `HSET h age 30` lưu value `"30"` thành đúng một byte `0x1E`, và `"70000"` thành `F2 70 11 01` (24 bit, little-endian: 0x011170 = 70000).

`backlen` nằm ở **cuối** entry và ghi độ dài của phần `encoding + data` của chính entry đó, dài 1 tới 5 byte, mỗi byte mang 7 bit, đọc từ phải sang trái. [S1] Nó chỉ có một mục đích: cho phép đi lùi. Đứng ở đầu entry B, đọc byte ngay trước nó là đọc `backlen` của entry A, từ đó biết lùi bao nhiêu để tới đầu A.

### 3.2 Vì sao listpack thay ziplist

Ziplist (encoding gọn trước Redis 7.0) lưu ở đầu mỗi entry **độ dài của entry đứng trước**, dùng 1 hoặc 5 byte. Nếu entry A lớn lên vượt ngưỡng 1 byte, trường "độ dài entry trước" trong B phải nở từ 1 lên 5 byte, làm B lớn lên, có thể đẩy tiếp sang C: **cascading update**, trường hợp xấu là O(N²) cho một lần chèn. Đặc tả listpack nêu đây là nguồn phức tạp chính của ziplist. [S1]

Listpack cắt đứt sự phụ thuộc đó: `backlen` chỉ nói về chính entry chứa nó. Sửa A có thể làm A đổi kích thước (phải `memmove` phần đuôi) nhưng **không bao giờ** làm B đổi kích thước. Đổi lại, header nhỏ đi (6 byte so với 10 byte của ziplist) vì không còn lưu offset tới phần tử cuối. [S1]

### 3.3 Độ phức tạp và giới hạn

| Thao tác | Chi phí | Vì sao |
|---|---|---|
| Tìm một field (`HGET` trên hash listpack) | O(N) | Duyệt tuyến tính từng entry |
| Thêm vào cuối | O(1) khấu hao + có thể `realloc` | Mảng liền |
| Chèn / xoá ở giữa | O(N) | `memmove` phần đuôi |
| Đếm phần tử | O(1), trừ khi ≥ 65 535 | `num-elements` 16 bit; chạm trần thì phải duyệt cả mảng [S1] |

Đó là lý do có ngưỡng chuyển đổi: mặc định hash rời listpack khi quá 512 field hoặc có value dài hơn 64 byte; sorted set khi quá 128 phần tử. [S10] Ngưỡng theo **độ dài value** tồn tại để một value lớn không biến mọi thao tác thành việc dịch chuyển hàng KB.

---

## 4. Quicklist và intset

### 4.1 Quicklist: danh sách liên kết của các listpack

List không thể là một listpack khổng lồ (chèn đầu sẽ O(N)), cũng không nên là danh sách liên kết thuần (mỗi phần tử tốn hai con trỏ và một lần cấp phát). Quicklist đứng giữa: **danh sách liên kết đôi mà mỗi nút là một listpack**. [S6]

- `quicklistNode` là struct 32 byte: `prev`, `next`, con trỏ `entry` tới listpack, `sz` (số byte), `count` 16 bit, cùng các cờ `encoding` (RAW hoặc LZF) và `container` (PLAIN hoặc PACKED). [S6]
- `list-max-listpack-size -2` (mặc định) nghĩa là mỗi nút tối đa **8 KB**; giá trị dương là số phần tử tối đa mỗi nút. [S10]
- `list-compress-depth N` nén LZF các nút ở giữa, chừa N nút mỗi đầu không nén; mặc định 0 là không nén. [S10]
- Nút `PLAIN` chứa đúng một phần tử lớn dưới dạng mảng byte trần, không qua listpack. [S6]

Hệ quả: `LPUSH`/`RPUSH`/`LPOP`/`RPOP` là O(1); `LINDEX` ở giữa là O(số nút) để tới đúng nút rồi O(phần tử trong nút) để tới đúng entry. Trong lab, 20 000 phần tử kiểu `item-12345` nằm trong 29 nút, trung bình 690 phần tử mỗi nút.

### 4.2 Intset: mảng số nguyên đã sắp

Set chỉ chứa số nguyên và có tối đa `set-max-intset-entries` (512) phần tử được lưu bằng intset [S10]: header `encoding` + `length`, theo sau là mảng số **đã sắp tăng dần**, mọi phần tử cùng độ rộng 2, 4 hoặc 8 byte. [S7]

- `SISMEMBER` là tìm nhị phân, O(log N). Thêm/xoá là O(N) vì phải `memmove`. [S7]
- **Nâng cấp**: thêm một số không vừa độ rộng hiện tại thì cả mảng được viết lại sang độ rộng lớn hơn, đi từ cuối về đầu để không ghi đè lên chính mình. Vì số mới nằm ngoài khoảng hiện có nên nó luôn ở đầu hoặc cuối. [S7]
- **Không có hạ cấp**: hàm xoá chỉ dồn mảng và thu nhỏ một phần tử, không có đoạn nào giảm độ rộng. [S7]

Lab cho thấy đúng như vậy. `DUMP` của set `{1,2,3}`: `02 00 00 00 | 03 00 00 00 | 01 00 02 00 03 00` (encoding 2, length 3, ba số 16 bit). Thêm `70000`: encoding thành `04`, mọi phần tử nở thành 4 byte. Thêm `5000000000` rồi xoá cả hai số lớn: `MEMORY USAGE` còn 80 byte, trong khi set `{1,2,3}` nguyên thuỷ là 64 byte.

---

## 5. Skiplist: sorted set dạng đầy đủ

![[Database-Mastery/assets/dbm-kv-02-skiplist-zset.svg]]

### 5.1 Hai cấu trúc cho một kiểu

Sorted set đầy đủ giữ **hai** chỉ mục trên cùng dữ liệu. Mục 5 mô tả cài đặt **skiplist** (tới 8.10); 8.12 thay bằng một B+ tree kèm bảng băm gọn, `OBJECT ENCODING` in `btree`, và skiplist chỉ còn dùng làm cấu trúc tạm cho `ZUNION`/`ZINTER`/`ZDIFF`. [M1] Phần dưới theo [S4][S5]:

```c
typedef struct zset { dict *dict; zskiplist *zsl; } zset;

typedef struct zskiplistNode {
    sds ele;  double score;
    struct zskiplistNode *backward;
    struct zskiplistLevel { struct zskiplistNode *forward; unsigned long span; } level[];
} zskiplistNode;
```

- `dict` ánh xạ member → score: `ZSCORE` O(1), và `ZADD` trên member đã có biết ngay score cũ để tìm nút trong skiplist.
- `zsl` giữ thứ tự theo (score, member): mọi truy vấn theo khoảng và theo rank.

### 5.2 Ba điểm khác bản gốc của Pugh

Chú thích đầu file `t_zset.c` mô tả cài đặt là bản dịch gần như nguyên vẹn thuật toán của William Pugh, với ba thay đổi [S5]:

1. **Cho phép score trùng nhau.**
2. **So sánh theo cả score lẫn member**: score bằng nhau thì xếp theo thứ tự byte của member. Nhờ vậy vị trí của mỗi phần tử là duy nhất và xác định.
3. **Con trỏ `backward`** chỉ có ở tầng thấp nhất, biến tầng đó thành danh sách liên kết đôi để duyệt ngược (`ZREVRANGE`).

Thêm vào đó là trường **`span`**: số nút mà con trỏ `forward` này nhảy qua. Cộng dồn `span` trên đường đi xuống cho ra đúng thứ hạng của nút đích. Đó là cách `ZRANK` và `ZRANGE` theo chỉ số chạy O(log N) mà không cần đếm. [S5]

### 5.3 Bốc tầng và độ phức tạp

Mỗi nút mới bốc tầng ngẫu nhiên: bắt đầu ở tầng 1, lặp lại "lên thêm một tầng" với xác suất `ZSKIPLIST_P = 0.25`, trần là `ZSKIPLIST_MAXLEVEL = 32`. [S4][S5] Số tầng kỳ vọng mỗi nút là 1/(1 − 0.25) ≈ **1.33** (chuỗi hình học). Với P = 1/4 mỗi tầng trên thưa hơn tầng dưới bốn lần, nên tìm kiếm kỳ vọng O(log N), tệ nhất O(N) nhưng với xác suất giảm theo hàm mũ (phân tích trong bài báo của Pugh).

### 5.4 Vì sao không phải cây cân bằng

Tác giả Redis nêu ba lý do [S12]:

1. **Bộ nhớ**: chỉnh P là chỉnh được số con trỏ trung bình mỗi nút; với P nhỏ, skiplist có thể tốn ít hơn B-tree.
2. **Truy vấn theo khoảng**: `ZRANGE` chủ yếu là đi dọc danh sách liên kết ở tầng thấp nhất; tính cục bộ bộ nhớ ít nhất cũng ngang các cây cân bằng khác.
3. **Đơn giản**: dễ cài, dễ gỡ lỗi, dễ mở rộng. Ví dụ ông đưa ra là `ZRANK` O(log N) được thêm vào với rất ít thay đổi mã.

Đặt cạnh PostgreSQL để thấy vì sao lựa chọn khác nhau: B-tree của PostgreSQL tối ưu cho **trang 8 KB trên đĩa**, fanout hàng trăm để giảm số lần đọc đĩa. Trong RAM không có chi phí theo trang, mỗi lần theo con trỏ đều là một lần có thể trượt cache, nên tiêu chí chuyển thành "ít con trỏ, mã đơn giản, không cần tái cân bằng phức tạp". Skiplist không có thao tác xoay cây: chèn chỉ sửa các con trỏ trên đường đi đã ghi lại trong mảng `update[]`. [S5]

**Giá phải trả**: lab đo sorted set 128 phần tử dạng listpack là 1 072 byte; thêm phần tử thứ 129 chuyển sang skiplist thành 15 009 byte (khoảng 14 lần). Với 10 000 member dạng `member:N`, trung bình khoảng 113 byte mỗi phần tử.

---

## 6. Hash table (`dict`) và incremental rehash

![[Database-Mastery/assets/dbm-kv-02-incremental-rehash.svg]]

### 6.1 Cấu trúc

`dict` của Redis 7.0 là bảng băm **xích riêng** (separate chaining): một mảng con trỏ bucket, mỗi bucket trỏ tới danh sách liên kết các `dictEntry`. Kích thước bảng luôn là **luỹ thừa của 2**, nên chỉ số bucket là `hash & (size − 1)`. Entry mới được chèn vào **đầu** xích. [S3]

Mỗi `dict` có chỗ cho **hai** bảng. Bình thường chỉ `ht[0]` được dùng; `ht[1]` chỉ tồn tại trong lúc rehash. [S3]

### 6.2 Khi nào bảng lớn lên

Logic nằm trong `_dictExpandIfNeeded` [S3]:

- Chế độ bình thường (`DICT_RESIZE_ENABLE`): mở rộng khi số phần tử **bằng** số bucket (load factor 1), kích thước mới là luỹ thừa của 2 nhỏ nhất chứa được `used + 1`, tức là gấp đôi.
- Chế độ tránh resize (`DICT_RESIZE_AVOID`): chỉ mở rộng khi `used / size > dict_force_resize_ratio` với `dict_force_resize_ratio = 5`. Biểu thức này là phép chia số nguyên, nên trên 7.0 bảng chỉ bị ép mở rộng khi số phần tử đạt **6 lần** số bucket. [S3] Trên 8.8.6 hằng số là 4 và điều kiện là `used >= 4 × size`. [M1]

Server bật chế độ tránh resize khi đang có **tiến trình con** (chụp RDB hoặc viết lại AOF), để không làm bẩn thêm trang nhớ dùng chung; bên trong chính tiến trình con thì resize bị cấm hẳn (`updateDictResizePolicy` trong `server.c`). [M1]

Đây là điểm giao giữa cấu trúc dữ liệu và persistence: rehash đụng vào toàn bộ bảng, mà mỗi trang bị đụng trong lúc tiến trình con còn sống là một trang bị copy-on-write.

### 6.3 Rehash tăng dần

Chép toàn bộ một bảng hàng trăm triệu entry trong một lần sẽ chặn luồng chính nhiều giây. Redis chia nhỏ [S3]:

1. Cấp phát `ht[1]` với kích thước mới, đặt `rehashidx = 0`.
2. **Mỗi thao tác** thêm, xoá, tìm, lấy ngẫu nhiên trên dict đều gọi `_dictRehashStep`, chuyển **một bucket** (cả xích của nó) từ `ht[0]` sang `ht[1]` rồi tăng `rehashidx`. Bước này bị bỏ qua khi có iterator an toàn đang mở (`pauserehash`).
3. Để bảng ít truy cập cũng xong được, cron của server gọi `dictRehashMilliseconds`: lặp từng lô 100 bucket cho tới khi hết ngân sách thời gian. Chú thích `redis.conf` mô tả ngân sách này là 1 ms mỗi 100 ms CPU, và có thể tắt bằng `activerehashing no`. [S3][S10]
4. Gặp bucket rỗng thì nhảy qua, nhưng mỗi bước chỉ được thăm tối đa `n × 10` bucket rỗng để giới hạn thời gian. [S3]
5. Khi `ht[0]` rỗng: giải phóng nó, `ht[1]` thành `ht[0]`, `rehashidx = −1`.

Invariant trong lúc rehash [S3]:

- **Tìm và xoá** xem `ht[0]` trước rồi `ht[1]`.
- **Thêm mới luôn vào `ht[1]`.** Vì vậy `ht[0]` chỉ vơi đi, đảm bảo rehash kết thúc.
- Bucket có chỉ số nhỏ hơn `rehashidx` trong `ht[0]` chắc chắn rỗng.

### 6.4 `SCAN` vẫn đúng khi bảng đổi kích thước

`SCAN` trả về một cursor và không giữ trạng thái nào phía server. Nếu cursor chỉ là chỉ số bucket tăng dần thì khi bảng gấp đôi, các bucket đã quét sẽ tách ra thành những vị trí chưa quét và ngược lại. Redis dùng **cursor đảo bit**: tăng cursor từ bit cao xuống thay vì từ bit thấp lên (đảo bit, cộng 1, đảo lại). [S3] Khi bảng lớn gấp đôi, bucket `i` tách thành `i` và `i + size` (đúng như hình: chỉ thêm một bit cao). Thứ tự đảo bit bảo đảm mọi bucket con của một bucket đã quét cũng được coi là đã quét. Nếu đang rehash, `dictScan` quét bucket ở bảng nhỏ rồi mọi bucket tương ứng ở bảng lớn. [S3]

Bảo đảm thu được: phần tử có mặt suốt quá trình quét được trả **ít nhất một lần**; có thể bị trả **lặp** (khi bảng co lại). Đây là lý do ứng dụng dùng `SCAN` phải tự khử trùng lặp.

---

## 7. Stream: radix tree của các listpack

`XADD` sinh ID dạng `<ms>-<seq>`: 64 bit thời gian mili-giây và 64 bit số thứ tự. [S9] ID tăng đơn điệu, nên hai ID liên tiếp có tiền tố dài giống nhau. Cấu trúc hợp nhất cho loại khoá đó là **radix tree** (`rax`) [S8][S9]:

- Khoá của cây là ID ở dạng **128 bit big-endian**, để thứ tự byte trùng thứ tự số. [S9]
- `rax` **nén** chuỗi các nút một con thành một nút chứa cả đoạn ký tự. Ví dụ trong mã nguồn: với ba khoá `foo`, `foobar`, `footer`, gốc là một nút nén chứa `foo`, rẽ nhánh ở `b` và `t`, rồi `ar` và `er` mỗi đoạn lại là một nút nén. Chèn một khoá rẽ ra giữa đoạn nén thì phải tách nút; xoá thì phải gộp lại. Mỗi nút có header 32 bit gồm ba cờ `iskey`, `isnull`, `iscompr` và 29 bit kích thước. [S8]
- Giá trị ở mỗi khoá không phải một entry mà là **một listpack** chứa nhiều entry liên tiếp. Nút đầy khi đạt `stream-node-max-entries` (100) hoặc `stream-node-max-bytes` (4096), khi đó `XADD` mở listpack mới. [S10]
- Consumer group là một `rax` khác (tên group → `streamCG`). Mỗi group và mỗi consumer giữ một **PEL** (pending entries list), cũng là `rax`, ánh xạ ID → `streamNACK` gồm thời điểm giao gần nhất, số lần giao, và consumer đang giữ. [S9]

Trong lab, 1 000 entry `sensor 7 temp 21.5` chiếm **10 khoá** radix tree, 22 nút, tổng 25 880 byte: khoảng 26 byte mỗi entry. Cùng dữ liệu đó để thành 1 000 hash riêng tốn 80 byte mỗi key (chưa tính tên key khác nhau). Listpack của stream còn nén tên field lặp lại bằng một "master entry" ở đầu mỗi nút (`t_stream.c`) [M1]; con số 26 byte là quan sát trên 7.0.15, 8.8.6 và 8.12.2 đo được khoảng 17 byte.

Hệ quả vận hành: `XRANGE` theo khoảng ID là O(log N) để tới nút rồi duyệt tuần tự; `XDEL` chỉ **đánh dấu** entry trong listpack là đã xoá (`t_stream.c`, 7.0.15) [M1], nên xoá rải rác không trả lại RAM cho tới khi cả nút trống.

---

## 8. Valkey 8.1: hashtable thay dict

![[Database-Mastery/assets/dbm-kv-02-valkey-hashtable.svg]]

Với `dict`, tra một key cần khoảng **bốn** lần đọc bộ nhớ ở bốn nơi khác nhau (bảng bucket → `dictEntry` → key → object), mỗi va chạm thêm hai lần nữa. [S11] Với dataset lớn hơn CPU cache, mỗi lần đó là một cache miss, đắt hơn nhiều so với vài phép so sánh.

Valkey 8.1 thay bằng thiết kế hướng cache line [S11]:

- **Bucket 64 byte** (một cache line) chứa tới **7 phần tử**. 8 byte metadata gồm: 1 bit báo có bucket con, 7 bit báo ô nào đang dùng, và 7 byte **hash phụ** (mỗi ô 1 byte).
- Từ hash 64 bit: 56 bit chọn bucket, 8 bit còn lại là hash phụ. Khi tra, so hash phụ trước; chỉ ô nào khớp mới phải lần theo con trỏ để so key. Xác suất khớp nhầm là 1/256.
- **Bỏ `dictEntry`**: key (và value) được nhúng vào chính object, nên mỗi ô chỉ là một con trỏ tới object đó. Tra một key còn **hai** lần đọc bộ nhớ.
- Bucket đầy thì ô cuối biến thành con trỏ tới **bucket con** cùng cấu trúc.
- Vẫn giữ ba khả năng mà Redis/Valkey cần: rehash tăng dần, `SCAN` đúng khi bảng đổi kích thước, và lấy mẫu ngẫu nhiên.

Kết quả công bố: giảm khoảng **20 byte** overhead mỗi cặp key-value, khoảng 30 byte nếu key có TTL; hash, set, sorted set lớn cũng dùng bảng mới và giảm 10–20 byte mỗi phần tử. [S11] Blog không nêu load factor hay ngưỡng resize, nên bài này không đưa con số đó.

Điểm cần nhớ khi so hai nhánh: mọi phép tính "một key tốn bao nhiêu byte" từ tài liệu Redis ≤ 7.x **không còn đúng** cho Valkey ≥ 8.1. Phía Redis, từ 8.2 keyspace cũng bỏ lớp `dictEntry` riêng cho value: tên key và TTL nhúng vào object (`kvobj`), `dict` của keyspace lưu chính object đó [M1]; thiết kế bảng khác với Valkey. Hãy đo bằng `MEMORY USAGE` trên đúng bản bạn chạy.

---

## 9. Những vấn đề hóc búa

### 9.1 Ngưỡng encoding là một vách đá bộ nhớ, và thường chỉ đi một chiều

**Hiện tượng.** Lab: hash 512 field ngắn = 6 192 byte. Thêm field thứ 513 → **28 816 byte** (gấp 4,65 lần). Xoá 512 field, chỉ còn 1: encoding vẫn là `hashtable`, ngay sau khi xoá vẫn chiếm 9 360 byte (bảng 1 024 bucket chưa co), một lúc sau còn 1 168 byte với bảng 128 bucket.

**Nguyên nhân.** Chuyển encoding xảy ra đúng lúc một thao tác ghi làm vi phạm ngưỡng, và với hash trong lab này không có đường quay lại khi xoá field. Dạng đầy đủ trả giá cho mỗi phần tử một `dictEntry`, hai SDS rời (mỗi cái một lần cấp phát, làm tròn lên size class của allocator), cộng mảng bucket.

**Giới hạn còn lại.** Hash, set, sorted set chỉ trở lại dạng gọn khi được **tạo lại**: nạp từ RDB (encoding được chọn lại theo ngưỡng hiện tại; lab `DEBUG RELOAD` trên 7.0.15, 8.8.6, 8.12.2: hash còn 1 field từ `hashtable` về `listpack`), hoặc ứng dụng xoá rồi ghi lại. List là ngoại lệ: từ 7.2 nó tự co về `listpack`. [M1]

**Phát hiện.** `OBJECT ENCODING key`, `MEMORY USAGE key`; quét mẫu bằng `SCAN` + `OBJECT ENCODING` để đếm tỷ lệ key đã vượt ngưỡng.

**Xử lý.** Thiết kế key sao cho mỗi hash nằm chắc dưới ngưỡng (chia bucket theo `id / 500` chẳng hạn). Nâng `hash-max-listpack-entries` là đánh đổi CPU lấy RAM: mọi `HGET` trên listpack là O(N). Một value duy nhất dài hơn 64 byte cũng đẩy cả hash sang hashtable, nên tách field lớn ra key riêng.

### 9.2 Cấp phát bảng mới khi rehash: đỉnh RAM và nhịp khựng

**Hiện tượng.** Lab: keyspace có đúng 131 072 key (bảng 131 072 bucket). `SET` thêm **một** key → `used_memory` tăng 2,1 MB ngay lập tức, và `DEBUG HTSTATS` hiện hai bảng: 131 072 và 262 144 bucket.

**Nguyên nhân.** Rehash là tăng dần, nhưng **cấp phát `ht[1]` thì không**: đó là một lần xin `8 byte × số bucket mới`. Ở 2^27 bucket (134 triệu) là 1 GB xin một lần, và cho tới khi rehash xong RAM phải chứa cả hai mảng bucket.

**Hệ thống xử lý tới đâu.** Việc chuyển entry được chia nhỏ (mục 6.3). Nhưng nếu `maxmemory` đang sát, cú nhảy này có thể kích hoạt eviction hàng loạt. Với keyspace trên 7.0.15, `dictExpandAllowed` hoãn việc mở rộng nếu cấp phát bảng mới sẽ vượt `maxmemory` và load factor còn chưa quá 1,618; quá mức đó thì vẫn mở rộng. [M1]

**Phát hiện.** Đồ thị `used_memory` hình bậc thang tại các mốc số key là luỹ thừa của 2; `DEBUG HTSTATS <db>` (cần bật `enable-debug-command`) cho thấy "rehashing target".

**Xử lý.** Chừa khoảng trống RAM tối thiểu bằng kích thước mảng bucket kế tiếp; với instance rất lớn, chia nhỏ bằng Cluster để mỗi bảng nhỏ hơn.

### 9.3 Rehash và `fork()` giẫm chân nhau

**Hiện tượng.** Trong lúc `BGSAVE`, bảng băm không lớn lên dù đã đầy; xích va chạm dài ra, lệnh chậm dần; chụp xong thì một đợt rehash dồn lại bắt đầu.

**Nguyên nhân.** Redis cố ý đặt chế độ "tránh resize" khi có tiến trình con, chỉ mở rộng khi load factor vượt ngưỡng (7.0: hơn 5; 8.8.6: từ 4). [S3][M1] Lý do: rehash ghi vào hầu hết các trang của bảng, mỗi trang đó sẽ bị nhân bản bởi copy-on-write.

**Giới hạn còn lại.** Load factor 5 nghĩa là xích trung bình 5 entry: tra cứu chậm hơn vài lần nhưng vẫn O(1). Nếu ghi rất dày trong lúc chụp, ngưỡng 5 bị vượt và rehash vẫn xảy ra, đúng lúc tệ nhất về bộ nhớ.

**Xử lý.** Lên lịch chụp RDB ngoài giờ ghi cao điểm; theo dõi mức copy-on-write mà Redis ghi vào log sau mỗi lần chụp.

### 9.4 Intset: một phần tử lạc loài làm nở cả mảng, vĩnh viễn

**Hiện tượng.** Set 500 ID nhỏ (16 bit) chiếm khoảng 1 KB. Ai đó thêm một ID 64 bit: mảng thành 4 KB. Xoá ID đó: vẫn 4 KB.

**Nguyên nhân.** Mọi phần tử phải cùng độ rộng để tìm nhị phân bằng chỉ số; nâng cấp viết lại cả mảng (O(N)); mã xoá không có nhánh hạ cấp. [S7]

**Xử lý.** Nếu miền giá trị hỗn hợp (đa số nhỏ, vài cái rất lớn), đừng trông vào intset. Thêm một member **không phải số** còn tệ hơn: trên 7.0.15 set chuyển thẳng sang `hashtable`.

### 9.5 Listpack lớn: tiết kiệm RAM bằng thời gian của luồng chính

**Hiện tượng.** Nâng `hash-max-listpack-entries` lên 10 000 để tiết kiệm RAM; sau đó `HSET`/`HGET` trên các hash lớn chậm hẳn và làm trễ mọi client.

**Nguyên nhân.** Tìm field trong listpack là duyệt tuyến tính, mỗi entry phải giải mã `encoding` để biết độ dài. Chèn vào giữa hoặc đổi value sang độ dài khác kéo theo `memmove` phần đuôi, có thể cả `realloc` nguyên mảng. Với mô hình một luồng, đó là thời gian chờ của mọi client khác.

**Đo.** `redis-benchmark` trên đúng kích thước hash dự kiến trước và sau khi đổi ngưỡng; `SLOWLOG`.

**Xử lý.** Giữ ngưỡng ở mức vài trăm tới khoảng một nghìn entry, và giữ value ngắn. Ngưỡng theo byte (`*-max-listpack-value`) nên để nhỏ.

### 9.6 Skiplist và chi phí ẩn của member dài

**Hiện tượng.** Sorted set với member là chuỗi JSON 200 byte tốn RAM nhiều hơn dự tính, và `ZADD` chậm hơn hẳn so với member là ID ngắn.

**Nguyên nhân.** Thứ tự là (score, member): khi nhiều phần tử **cùng score**, mỗi bước so sánh trong skiplist là một phép so chuỗi trên member. [S5] Mỗi nút còn mang SDS của member, mảng tầng, và một entry trong dict.

**Xử lý.** Để member là ID ngắn, dữ liệu để ở hash riêng. Tránh dồn hàng triệu phần tử vào cùng một score nếu không thật sự cần thứ tự từ điển.

---

## 10. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **Redis 7.0.15** (jemalloc 5.3.0, Linux x86-64), khởi động với `--save "" --enable-debug-command local`. Các con số byte phụ thuộc allocator và phiên bản; Redis 8.x hoặc Valkey 8.1+ sẽ cho số khác.

### Lab 1 — SDS và ranh giới `embstr`

```bash
R="redis-cli -p 6410"
for n in 44 45; do $R SET s$n $(head -c $n /dev/zero | tr '\0' a); $R OBJECT ENCODING s$n; $R DEBUG SDSLEN s$n; done
$R APPEND s45 bbb; $R DEBUG SDSLEN s45
```

Quan sát: 44 → `embstr`; 45 → `raw`, `val_sds_avail:0`, `val_zmalloc: 64`. Sau `APPEND`: `val_sds_len:48, val_sds_avail:60, val_zmalloc: 112`.

### Lab 2 — Đọc listpack bằng mắt

```bash
$R HSET h name An age 30 big 70000
redis-cli -p 6410 --no-raw DUMP h
# "\x10\"\"\x00\x00\x00\x06\x00\x84name\x05\x82An\x03\x83age\x04\x1e\x01\x83big\x04\xf2p\x11\x01\x04\xff\n\x00…"
$R DEBUG LISTPACK h     # in cấu trúc ra stdout của server
```

`\x10` là mã kiểu RDB của hash listpack, `"` (0x22 = 34) là độ dài chuỗi bọc ngoài; từ byte kế tiếp là đúng 34 byte listpack như hình ở mục 3. Server in: `{total bytes 34} {num entries 6}`.

### Lab 3 — Vách đá encoding

```bash
for i in $(seq 1 512); do echo "HSET h512 f$i v$i"; done | $R > /dev/null
$R MEMORY USAGE h512     # 6192   (listpack)
$R HSET h512 f513 v513
$R MEMORY USAGE h512     # 28816  (hashtable)
```

Sorted set: 128 phần tử listpack 1 072 byte → 129 phần tử skiplist 15 009 byte.

### Lab 4 — Bắt quả tang hai bảng băm

```bash
$R CONFIG SET activerehashing no
$R DEBUG POPULATE 131072
$R INFO memory | grep used_memory:      # 12843784
$R SET trigger x
$R INFO memory | grep used_memory:      # 14990392  (+2,1 MB cho ht[1])
$R DEBUG HTSTATS 0 | grep -E "table size|number of elements"
# table size: 131072 / elements: 131071     ← ht[0]
# table size: 262144 / elements: 2          ← ht[1]
```

Gửi tiếp 1 000 lệnh `GET`: `ht[1]` có 1 613 phần tử (mỗi lệnh chuyển một bucket, bucket có thể chứa hơn một key). Bật lại `activerehashing yes` thì cron đẩy tiếp phần còn lại.

### Lab 5 — Intset nâng cấp, stream gọn

```bash
$R SADD is 1 2 3;  $R MEMORY USAGE is   # 64
$R SADD is 70000;  $R MEMORY USAGE is   # 80   (4 byte mỗi số)
$R SADD is 5000000000; $R SREM is 5000000000 70000
$R MEMORY USAGE is                      # 80   (vẫn 8 byte mỗi số)

for i in $(seq 1 1000); do echo "XADD st * sensor 7 temp 21.5"; done | $R > /dev/null
$R XINFO STREAM st      # length 1000, radix-tree-keys 10, radix-tree-nodes 22
$R MEMORY USAGE st      # 25880
```

---

## 11. Hiểu lầm thường gặp

> [!question]- "Listpack chỉ là ziplist đổi tên?"
> Khác ở đúng một chỗ quan trọng: ziplist lưu độ dài entry **trước**, listpack lưu độ dài **chính mình**. Nhờ đó không còn cascading update. [S1]

> [!question]- "Hash trong Redis luôn tra O(1)?"
> Chỉ ở encoding `hashtable`. Ở `listpack` là O(N) với N tối đa bằng ngưỡng (mặc định 512), nhỏ nên nhanh nhưng không phải O(1).

> [!question]- "Xoá bớt phần tử thì object tự về dạng gọn?"
> Với hash, set, sorted set thì không: lab cho thấy hash còn 1 field vẫn là `hashtable`, intset đã nâng cấp không hạ cấp. [S7] List từ 7.2 thì có. [M1]

> [!question]- "Skiplist chậm hơn cây cân bằng vì là cấu trúc xác suất?"
> Kỳ vọng vẫn là O(log N). Lý do chọn là bộ nhớ chỉnh được, duyệt khoảng tốt và mã đơn giản. [S12]

> [!question]- "Rehash tăng dần nên không bao giờ gây khựng?"
> Việc **chuyển entry** là tăng dần; việc **cấp phát bảng mới** là một lần. Lab 4 cho thấy cú nhảy bộ nhớ tức thì.

> [!question]- "`SCAN` không bao giờ trả trùng?"
> Bảo đảm là không sót phần tử tồn tại suốt quá trình; trùng lặp có thể xảy ra khi bảng đổi kích thước. [S3]

> [!question]- "Sorted set chỉ là một skiplist?"
> Tới 8.10 là skiplist **và** hash table trên cùng các member, `OBJECT ENCODING` in `skiplist` [S4]; 8.12 là B+ tree và bảng băm, in `btree`. [M1]

---

## 12. Tự kiểm tra

> [!question]- Câu 1. Tính số byte listpack của hash `{id: 7, tag: "x"}`.
> Header 6. `"id"`: `82 69 64` + backlen 1 = 4. `7`: `07` + backlen 1 = 2. `"tag"`: 1 + 3 + 1 = 5. `"x"`: 1 + 1 + 1 = 3. Kết thúc 1. Tổng 6 + 4 + 2 + 5 + 3 + 1 = **21 byte**.

> [!question]- Câu 2. Vì sao thêm mới trong lúc rehash phải vào `ht[1]` chứ không vào `ht[0]`?
> Nếu vào `ht[0]`, bảng cũ có thể không bao giờ rỗng và rehash không kết thúc; ngoài ra bucket có chỉ số nhỏ hơn `rehashidx` được giả định là rỗng.

> [!question]- Câu 3. Sorted set 1 triệu phần tử, mọi phần tử cùng score 0. `ZRANGEBYLEX` vẫn nhanh, vì sao?
> Skiplist xếp theo (score, member); cùng score thì thứ tự là thứ tự byte của member, nên truy vấn theo khoảng từ điển vẫn là O(log N) + số kết quả. Giá là mỗi phép so sánh là so chuỗi.

> [!question]- Câu 4. Bảng 2^20 bucket đang có 2^20 key, server ở chế độ tránh resize suốt 60 giây và nhận thêm 3 triệu key. Bảng có lớn lên không?
> Trên 7.0: không. Tổng khoảng 4 triệu key, `used / size` (chia nguyên) bằng 3, chưa lớn hơn 5. Xích trung bình khoảng 4 entry, tra cứu chậm hơn nhưng vẫn chạy. Bảng chỉ bị ép mở rộng khi số key đạt 6 × 2^20 ≈ 6,3 triệu; còn không thì chờ tới khi chế độ tránh resize kết thúc. (Trên 8.8.6 ngưỡng ép là 4 × 2^20, nên bảng **có** lớn lên khi chạm khoảng 4,2 triệu.)

> [!question]- Câu 5. Vì sao stream dùng radix tree thay vì skiplist cho ID?
> ID tăng đơn điệu và có tiền tố chung dài, radix tree nén tiền tố đó; và vì mỗi khoá trỏ tới một listpack khoảng 100 entry, cây chỉ cần cỡ N/100 khoá.

> [!question]- Câu 6. Trên Valkey 8.1, tra một key không tồn tại rơi vào bucket có 7 ô đầy thì trung bình phải so key đầy đủ mấy lần?
> Mỗi ô có xác suất 1/256 khớp nhầm hash phụ, nên kỳ vọng 7/256 ≈ 0,03 lần: gần như luôn trả lời chỉ bằng một cache line.

---

## 13. Checklist thực hành

- [ ] Biết ngưỡng `*-max-listpack-*` và `set-max-intset-entries` trên server của mình (`CONFIG GET *listpack*`).
- [ ] Với mỗi nhóm key chính, đã kiểm `OBJECT ENCODING` trên dữ liệu thật để biết nó đang ở dạng gọn hay đầy đủ.
- [ ] Không có field/member nào tình cờ dài hơn 64 byte làm cả object rời dạng gọn.
- [ ] Key bị `APPEND` nhiều lần đã được đo bằng `MEMORY USAGE` (cấp phát dư).
- [ ] Biết số key hiện tại so với luỹ thừa của 2 kế tiếp, và đã chừa RAM cho mảng bucket mới.
- [ ] Mọi vòng lặp `SCAN` phía ứng dụng chịu được phần tử trùng.
- [ ] Member của sorted set là ID ngắn; payload nằm ở key khác.
- [ ] Khi đổi giữa Redis và Valkey (hoặc nâng lên Valkey 8.1+), đo lại RAM mỗi key thay vì dùng con số cũ.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Bài trước trong track: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Header listpack 6 byte, bảng mã hoá entry, `backlen` 1–5 byte đọc từ phải, `num-elements` chạm 65535 thì phải duyệt, lý do thay ziplist, header 6 so với 10 byte | S1 |
| Năm loại header SDS, trường `len`/`alloc`/`flags`, `packed`, `SDS_MAX_PREALLOC` 1 MB | S2 |
| Bảng luỹ thừa 2, chèn đầu xích, điều kiện mở rộng, `dict_force_resize_ratio = 5`, một bucket mỗi bước, `n×10` bucket rỗng, lô 100 bucket theo ngân sách ms, tìm ở hai bảng, thêm vào `ht[1]`, cursor đảo bit của `dictScan` | S3 |
| `robj` và `LRU_BITS 24`, `OBJ_SHARED_INTEGERS 10000`, danh sách encoding, `ZSKIPLIST_MAXLEVEL 32`, `ZSKIPLIST_P 0.25`, struct `zset`/`zskiplistNode` | S4 |
| Ba khác biệt so với skiplist của Pugh, `span` và rank, `update[]` khi chèn | S5 |
| `quicklistNode` 32 byte, các trường, container PLAIN/PACKED, nén LZF | S6 |
| Intset: ba độ rộng, nâng cấp từ cuối về đầu, không hạ cấp, tìm nhị phân | S7 |
| Radix tree nén nút, ba cờ + 29 bit kích thước, ví dụ foo/foobar/footer | S8 |
| `streamID` 128 bit, stream là rax, consumer group, PEL, `streamNACK` | S9 |
| Mặc định 512/64, 128/64, 512, `list-max-listpack-size -2` = 8 KB, `list-compress-depth 0`, stream node 100/4096, chú thích `activerehashing` | S10 |
| Hashtable Valkey 8.1: bucket 64 byte, 7 ô, metadata, hash phụ 8 bit, bỏ `dictEntry`, 4 → 2 lần đọc bộ nhớ, tiết kiệm ~20/~30 byte | S11 |
| Ba lý do chọn skiplist của tác giả Redis | S12 |
| Phiên bản Redis GA mới nhất 8.12; bản Valkey mới nhất | S13, S14 |
| `embstr` 44 byte = 64 − 16 − 3 − 1; kích thước header SDS; 1,33 tầng mỗi nút | Tự tính từ S2, S4; ranh giới 44/45 kiểm bằng lab |
| Mọi con số ở mục 9 và 10 | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |
| `sds.c`: `sdshdr5` được chọn cho chuỗi dưới 32 byte khi tạo (chuỗi rỗng và chuỗi bị nối thêm chuyển sang `sdshdr8`); "master entry" và xoá đánh dấu của stream; RDB chọn lại encoding khi nạp; `dictExpandAllowed`; chế độ resize theo tiến trình con; `kvobj` từ 8.2; B+ tree ở 8.12 | M1 và lab 2026-12-24 |

### Danh mục nguồn

- **S1** — Đặc tả listpack (antirez): https://raw.githubusercontent.com/antirez/listpack/master/listpack.md
- **S2** — Redis 7.0 `src/sds.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/sds.h
- **S3** — Redis 7.0 `src/dict.c`: https://raw.githubusercontent.com/redis/redis/7.0/src/dict.c
- **S4** — Redis 7.0 `src/server.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/server.h
- **S5** — Redis 7.0 `src/t_zset.c`: https://raw.githubusercontent.com/redis/redis/7.0/src/t_zset.c
- **S6** — Redis 7.0 `src/quicklist.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/quicklist.h
- **S7** — Redis 7.0 `src/intset.c`: https://raw.githubusercontent.com/redis/redis/7.0/src/intset.c
- **S8** — Redis 7.0 `src/rax.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/rax.h
- **S9** — Redis 7.0 `src/stream.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/stream.h
- **S10** — `redis.conf` nhánh 7.0: https://raw.githubusercontent.com/redis/redis/7.0/redis.conf
- **S11** — Valkey blog, *A new hash table*: https://valkey.io/blog/new-hash-table/
- **S12** — Bình luận của antirez về skiplist trên Hacker News: https://news.ycombinator.com/item?id=1171423
- **S13** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **S14** — Valkey releases: https://github.com/valkey-io/valkey/releases
- **M1** — Mã nguồn Redis theo tag (`sds.c`, `server.c`, `object.c`, `t_stream.c`, `rdb.c`, `dict.c`, `t_zset.c`, `zset_btree.c`): https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://raw.githubusercontent.com/redis/redis/8.2.0/src/object.c · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2
- **S15** — Redis Open Source 8.2 release notes: https://redis.io/docs/latest/operate/oss_and_stack/stack-with-enterprise/release-notes/redisce/redisos-8.2-release-notes/
- Sách/paper trích theo tên: William Pugh, *Skip Lists: A Probabilistic Alternative to Balanced Trees* (Communications of the ACM, 1990).

> Lưu ý trung thực: (1) Mã nguồn tôi đọc là nhánh 7.0; `server.h` và `t_zset.c` dài nên công cụ chỉ đọc được 100 000 ký tự đầu, đủ cho các định nghĩa đã trích. (2) Tôi **không** đọc `dict.h`, `ziplist.c`, `t_stream.c`, `listpack.c`, `sds.c`: bố cục `dictEntry` trong hình là theo mô tả của blog Valkey [S11], quy tắc cấp phát gấp đôi của SDS là quan sát từ lab cộng hằng số 1 MB trong [S2]. (3) Mô tả cascading update của ziplist dựa trên phần so sánh trong đặc tả listpack, không phải từ mã ziplist. (4) Lab chạy trên 7.0.15; trên bản mới hơn list nhỏ và set nhỏ có thể báo `listpack`, và các con số byte sẽ khác. (5) Thay đổi của Redis 8.x (`kvobj`, B+ tree) mới được nêu ở mức tóm tắt; chưa mô tả chi tiết cấu trúc. (6) Bài báo của Pugh được trích theo tên, tôi không mở bản PDF trong đợt này.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 Redis: kiến trúc và cơ chế bên trong]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau|KV-03 Redis: persistence chuyên sâu]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong|KV-01 Redis: kiến trúc và cơ chế bên trong]] · [[Database-Mastery/06-Document/DOC-02-MongoDB-WiredTiger-Internals|DOC-02 MongoDB: WiredTiger internals]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
