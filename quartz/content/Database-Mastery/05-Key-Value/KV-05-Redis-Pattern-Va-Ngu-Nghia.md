---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, redis, valkey, key-value, cache-stampede, distributed-lock, redlock, fencing-token, rate-limiter, transactions, lua, streams, consumer-group, learning]
aliases: [Redis patterns, Redis cache stampede, Redis distributed lock, Redlock fencing token, Redis rate limiter, Redis MULTI EXEC WATCH, Redis Lua atomic, Redis Streams consumer group PEL]
---

# KV-05 — Redis: pattern và ngữ nghĩa

> **Bài này dành cho ai?** Bạn dùng Redis cho cache, lock, giới hạn tần suất, hàng đợi. Các pattern đó ngắn tới mức dễ chép từ blog, và sai ở những chỗ rất khó thấy. Bài này đi qua từng pattern với câu hỏi: **chính xác thì Redis bảo đảm điều gì, và điều gì nó không bảo đảm?**
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Key-value ([[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]). Bài trước: [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster]]. Tổng quan: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. 30 request cùng gặp cache miss: vì sao database nhận 30 truy vấn, và ba cách chặn khác nhau ở đâu?
> 2. Vì sao phải nhả lock bằng script so sánh giá trị, và vì sao kể cả vậy lock vẫn chưa đủ để bảo vệ tính đúng?
> 3. Kleppmann phê bình Redlock ở điểm nào, tác giả Redis đáp lại thế nào, và phần nào hai bên đồng ý?
> 4. Trong `MULTI/EXEC`, lệnh thứ hai lỗi thì lệnh thứ nhất và thứ ba ra sao? Với Lua thì sao?
> 5. Một script Lua chạy quá lâu thì server làm gì, và khi nào `SCRIPT KILL` vô dụng?
> 6. Consumer chết sau khi `XREADGROUP` nhưng trước `XACK`: message đi đâu, và ai giao lại?

> [!summary] TL;DR (8 dòng)
> 1. **Cache stampede**: nhiều request cùng tính lại một giá trị vừa hết hạn. Chặn bằng một-người-tính (lock ngắn), làm mới sớm theo xác suất, hoặc phục vụ giá trị cũ trong lúc tính.
> 2. **Lock một instance**: `SET key <ngẫu nhiên> NX PX <ttl>`, nhả bằng so-sánh-rồi-xoá nguyên tử. Lock có TTL luôn có thể hết hạn khi người giữ chưa xong.
> 3. **Fencing token**: số tăng đơn điệu đi kèm mỗi lần ghi, được **nơi ghi** kiểm tra. Không có nó, không lock có TTL nào (kể cả Redlock) bảo vệ được tính đúng.
> 4. **Rate limiter**: `INCR` + `EXPIRE` rời nhau là sai; cửa sổ cố định cho phép gấp đôi ở biên; token bucket và sliding log cần Lua để nguyên tử.
> 5. **`MULTI/EXEC`**: các lệnh chạy liền nhau, không ai chen vào. **Không rollback**: lệnh lỗi lúc chạy không ảnh hưởng các lệnh khác.
> 6. **`WATCH`** = khoá lạc quan: key đổi thì `EXEC` trả null, client thử lại.
> 7. **Lua/Functions**: nguyên tử theo nghĩa chặn cả server; lỗi giữa chừng **không hoàn tác** phần đã ghi; script đã ghi rồi mà treo thì chỉ còn `SHUTDOWN NOSAVE`.
> 8. **Streams + consumer group**: mỗi message đã giao nằm trong PEL cho tới khi `XACK`. Bảo đảm là **ít nhất một lần**; consumer phải idempotent.

---

## 0. Ẩn dụ: một cái bảng trắng dùng chung

Redis giống tấm bảng trắng ở giữa văn phòng mà ai cũng viết được, mỗi lúc chỉ một người cầm bút.

| Trên bảng | Trong Redis | Chỗ hay hiểu sai |
|---|---|---|
| Một lần cầm bút viết một dòng | Một lệnh: nguyên tử | Hai lần cầm bút liên tiếp **không** nguyên tử |
| Cầm bút viết liền năm dòng | `MULTI/EXEC`, Lua | Viết sai dòng 2 thì dòng 1 vẫn nằm đó |
| Dán giấy "phòng họp đã đặt tới 15h" | Lock có TTL | 15h giấy tự rơi dù cuộc họp chưa xong |
| Số thứ tự phát ở cửa, bảo vệ chỉ cho số lớn hơn vào | Fencing token | Giấy dán không thay được bảo vệ |
| Sổ giao việc: ai nhận việc nào, đã báo xong chưa | PEL của consumer group | Người nhận nghỉ ốm thì việc nằm yên trong sổ |

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Lab chạy trên **Redis 7.0.15**. Functions có từ 7.0; verbatim replication của script bị bỏ từ 7.0. [Q5]
> - Tài liệu hiện hành nhắc các lệnh mới mà tôi **chưa chạy**: `SET … IFEQ/IFNE` và `DELEX` từ **8.4** (so-sánh-rồi-ghi/xoá không cần script) [Q1][Q2]; `XREADGROUP … CLAIM` từ 8.4, `XACKDEL`/`XDELEX` từ 8.2, sản xuất idempotent cho stream từ 8.6, `XNACK` từ 8.8. [Q6][Q7]
> - Bản GA mới nhất của Redis Open Source là 8.12; Valkey đã có 9.2. [Q10][Q11] Tôi không kiểm tra lệnh nào trong nhóm trên có ở Valkey.
> - **Rà soát 2026-12-24:** đã đối chiếu thêm với mã nguồn chính thức và chạy lại một phần lab trên bản dựng từ mã nguồn 7.0.15, 8.8.6, 8.12.2 ([M1]).

---

## 1. Tính nguyên tử trong Redis nghĩa là gì

Mọi thứ trong bài dựa trên một sự thật: **lệnh được thực thi tuần tự trên một luồng**. Từ đó:

| Đơn vị | Bảo đảm | Không bảo đảm |
|---|---|---|
| Một lệnh | Không lệnh nào khác chen vào giữa | — |
| Hai lệnh liên tiếp từ một client | Không gì cả: lệnh của client khác có thể chen vào giữa | Mọi logic "đọc rồi ghi" |
| `MULTI … EXEC` | Các lệnh chạy liền, cô lập với client khác [Q1] | Rollback; đọc giá trị giữa chừng để quyết định |
| Script Lua / Function | Chạy liền, **và** có logic rẽ nhánh theo dữ liệu đọc được [Q5] | Rollback; không chặn server |

"Nguyên tử" ở đây là **cô lập** (không ai thấy trạng thái dở dang), không phải "tất cả hoặc không gì cả" theo nghĩa ACID của PostgreSQL.

---

## 2. `MULTI/EXEC/WATCH`

### 2.1 Hai loại lỗi, hai kết cục

Lab:

```
# Lỗi lúc CHẠY: key s là string, LPOP sai kiểu
SET s abc
MULTI → SET a 1 → LPOP s → SET b 2 → EXEC
1) OK
2) WRONGTYPE Operation against a key holding the wrong kind of value
3) OK
MGET a b  →  1, 2          ← lệnh 1 và 3 vẫn có hiệu lực

# Lỗi lúc XẾP HÀNG: lệnh không tồn tại
MULTI → SET c 1 → NOSUCHCMD x → SET d 2 → EXEC
EXECABORT Transaction discarded because of previous errors.
MGET c d  →  (nil), (nil)  ← không lệnh nào chạy
```

- Lỗi phát hiện được **trước** `EXEC` (sai cú pháp, lệnh không tồn tại, hết bộ nhớ theo `maxmemory`): từ 2.6.5 server từ chối cả transaction. [Q1]
- Lỗi chỉ lộ ra **khi chạy** (sai kiểu dữ liệu): các lệnh còn lại vẫn chạy, `EXEC` trả mảng có phần tử lỗi ở đúng vị trí. [Q1]

Redis **không hỗ trợ rollback**; lý do nêu trong tài liệu là rollback sẽ ảnh hưởng đáng kể tới sự đơn giản và hiệu năng. [Q1] Phía sau là thực tế kỹ thuật: không có undo log, không có MVCC, nên không có gì để quay về.

Hai chi tiết nữa từ tài liệu [Q1]: client mất kết nối trước `EXEC` thì không lệnh nào chạy; và với AOF, một transaction được ghi bằng một lần `write(2)`, nếu server bị giết giữa chừng thì file có thể chứa nửa transaction, Redis phát hiện lúc khởi động; với mặc định `aof-load-truncated yes`, server tự cắt transaction dở ở cuối file rồi chạy tiếp (lab 7.0.15, 8.8.6, 8.12.2), còn `redis-check-aof` dùng khi server từ chối khởi động.

### 2.2 `WATCH`: khoá lạc quan

Trong `MULTI` không đọc được giá trị để rẽ nhánh (mọi lệnh chỉ trả `QUEUED`). Mẫu "đọc, tính, ghi" dùng `WATCH` [Q1]:

```
WATCH bal
v = GET bal            # đọc bên ngoài MULTI
MULTI
SET bal <v - 10>
EXEC                   # null nếu bal đã đổi kể từ WATCH → thử lại
```

Lab: client 1 `WATCH bal` (đang 100); client 2 `SET bal 500`; client 1 `MULTI / SET bal 90 / EXEC` → `EXEC` trả rỗng, `bal` vẫn là 500.

Điều kiện huỷ bao gồm cả thay đổi do chính Redis gây ra (hết hạn, eviction); trước 6.0.9 một key được watch bị hết hạn **không** làm huỷ transaction. [Q1] `EXEC` luôn gỡ mọi watch, dù thành công hay bị huỷ.

So với PostgreSQL: `WATCH` giống kiểm tra phiên bản lạc quan (`UPDATE … WHERE version = ?` rồi xem số hàng bị ảnh hưởng), không giống `SELECT … FOR UPDATE`. Dưới tranh chấp cao, vòng thử lại thành điểm nóng; khi đó chuyển logic vào một script Lua, vốn không bao giờ phải thử lại.

---

## 3. Lua và Functions

### 3.1 Bảo đảm

Trong lúc một script chạy, **mọi hoạt động khác của server bị chặn**; hiệu ứng của script hoặc chưa xảy ra, hoặc đã xảy ra toàn bộ, nhìn từ mọi client khác. [Q5] Tài liệu transaction nói thẳng: script có tính transaction, việc gì làm được bằng `MULTI/EXEC` cũng làm được bằng script, thường đơn giản và nhanh hơn. [Q1]

### 3.2 Lỗi giữa chừng không hoàn tác

Lab:

```
EVAL "redis.call('SET','l1','x'); redis.call('LPOP','l1'); redis.call('SET','l2','y')" 0
→ WRONGTYPE Operation against a key holding the wrong kind of value
GET l1 → "x"      GET l2 → (nil)
```

Lệnh ghi đầu tiên **giữ nguyên hiệu lực**; script dừng tại chỗ lỗi. `redis.call()` ném lỗi thẳng ra client; `redis.pcall()` trả lỗi về cho script để tự xử lý. [Q5] Nguyên tắc viết script vì thế là: **kiểm tra mọi điều kiện trước, ghi sau cùng**.

### 3.3 Script chạy quá lâu

Vì script chặn cả server, một vòng lặp vô hạn là sự cố toàn hệ thống. Sau `busy-reply-threshold` (mặc định 5000 ms, tên cũ `lua-time-limit`) [Q9], server bắt đầu trả lỗi `BUSY` cho client khác. Lab (ngưỡng hạ xuống 200 ms):

```
client khác:  BUSY Redis is busy running a script. You can only call SCRIPT KILL or SHUTDOWN NOSAVE.
SCRIPT KILL → OK                         (script chưa ghi gì)

# Script đã ghi rồi mới treo:
SCRIPT KILL → UNKILLABLE Sorry the script already executed write commands against the dataset.
              You can either wait the script termination or kill the server …
```

`SCRIPT KILL` chỉ dùng được khi script **chưa sửa dữ liệu** [Q5]: giết một script đã ghi dở sẽ phá vỡ chính bảo đảm nguyên tử. Lựa chọn còn lại là `SHUTDOWN NOSAVE`, tức bỏ mọi thay đổi chưa lưu. Ngưỡng 5 giây không giết script; nó chỉ là mốc bắt đầu cho phép can thiệp.

### 3.4 Các quy tắc còn lại

- **Khai báo key**: mọi key script chạm tới phải được truyền qua `KEYS[]`, không được dựng tên key trong script. [Q5] Trên Cluster đây là điều kiện để server biết script thuộc slot nào.
- **Cache script dễ bay hơi**: `EVALSHA` có thể trả `NOSCRIPT` sau restart, failover, hoặc `SCRIPT FLUSH`; client phải nạp lại. Trong pipeline không xử lý được `NOSCRIPT`, nên dùng `EVAL`. [Q5]
- **Nhân bản theo hiệu ứng**: thứ được gửi sang replica và AOF là các lệnh ghi script đã thực hiện, không phải mã script (mặc định từ 5.0, bắt buộc từ 7.0). [Q5]
- **Functions** (7.0+): mã được nạp vào server và gọi theo tên bằng `FCALL`, thay vì ứng dụng gửi mã mỗi lần. [Q5] Lab: `FUNCTION LOAD "#!lua name=mylib …"` đăng ký hàm `unlock`, rồi `FCALL unlock 1 lock:1 tokA`.

---

## 4. Cache stampede

**Hiện tượng.** Một key nóng hết hạn. Trong vài chục mili-giây cần để tính lại, mọi request tới đều thấy cache miss và cùng đi tính. Lab: 30 tiến trình đồng thời, tính lại mất 0,3 giây → nguồn dữ liệu bị gọi **30 lần**.

Ba chiến lược, khác nhau ở chỗ ai trả giá:

| Chiến lược | Cách làm | Giá |
|---|---|---|
| **Một người tính** (single-flight) | Miss → `SET lock:<key> <id> NX PX <ngắn>`. Ai được lock thì tính và ghi cache; ai không được thì chờ ngắn rồi đọc lại | Người chờ bị trễ; người giữ lock chết thì cả nhóm chờ tới khi lock hết hạn |
| **Làm mới sớm theo xác suất** | Mỗi lần đọc, gần hạn bao nhiêu thì xác suất tự tính lại cao bấy nhiêu, nên thường có một request làm mới **trước** khi key hết hạn | Thỉnh thoảng tính thừa; phải lưu thêm thời gian tính và hạn logic trong value |
| **Phục vụ giá trị cũ** (stale-while-revalidate) | TTL vật lý dài hơn hạn logic; quá hạn logic thì trả giá trị cũ ngay và cho một request đi làm mới | Người đọc thấy dữ liệu cũ thêm một lúc |

Lab cho chiến lược đầu: cùng 30 tiến trình, thêm lock `NX PX 5000` → nguồn bị gọi **1 lần**.

Lưu ý quan trọng: lock ở đây là lock **hiệu quả**, không phải lock **đúng đắn** (phân biệt của Kleppmann [Q3]). Nếu nó hỏng, hậu quả chỉ là tính thừa vài lần. Đây chính là loại việc mà lock Redis một instance làm tốt.

Hai biến thể liên quan: **miss trên key không tồn tại** (cache luôn miss vì không có gì để cache) xử lý bằng cache giá trị rỗng với TTL ngắn; **hết hạn đồng loạt** (nạp cache một lượt với cùng TTL) xử lý bằng cách cộng nhiễu ngẫu nhiên vào TTL. ◇ Chiến lược xác suất có phân tích trong bài báo *Optimal Probabilistic Cache Stampede Prevention* (Vattani, Chierichetti, Lowenstein, VLDB 2015), tôi trích theo tên và chưa mở trong đợt này.

---

## 5. Distributed lock

### 5.1 Lock một instance, làm cho đúng

```
SET lock:doc:42 <giá-trị-ngẫu-nhiên> NX PX 30000        # lấy
-- nhả: chỉ xoá nếu vẫn là của mình
if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end
```

- `NX` + `PX` trong **một lệnh**: không có khe giữa "đặt" và "đặt hạn". [Q2]
- Giá trị ngẫu nhiên là chữ ký của người giữ. Nhả bằng `DEL` trần có thể xoá lock của người khác. [Q2] Lab: A lấy lock TTL 300 ms, ngủ 400 ms; B lấy được lock; A gọi `DEL` → trả `1` (xoá lock của B); C lập tức lấy được lock trong khi B vẫn tưởng mình giữ. Với script so sánh, lần nhả muộn của A trả `0` và lock của B còn nguyên.
- Từ 8.4 có `DELEX key IFEQ <giá-trị>` thay cho script. [Q2]

### 5.2 Ba điểm lock này không bảo đảm

1. **Failover.** A lấy lock trên master; master chết trước khi key tới replica; replica lên thay; B lấy cùng lock. Tài liệu gọi đây là vi phạm an toàn và nói lock dựa trên nhân bản chỉ chấp nhận được khi thỉnh thoảng có hai người cùng giữ cũng không sao. [Q2]
2. **TTL hết khi việc chưa xong.** Không có cơ chế nào báo cho A biết lock của nó đã mất.
3. **Đồng hồ.** TTL của Redis không dùng đồng hồ đơn điệu; đồng hồ hệ thống nhảy có thể làm lock hết hạn sớm. [Q2]

### 5.3 Redlock

Thuật toán nhằm sửa điểm 1 bằng N master **độc lập** (thường 5), không nhân bản cho nhau [Q2]:

1. Ghi lại thời điểm bắt đầu.
2. Lần lượt (hoặc song song) `SET NX PX` cùng key, cùng giá trị ngẫu nhiên trên cả N instance, mỗi cái với timeout rất ngắn so với TTL.
3. Lock được coi là lấy được nếu thành công trên **ít nhất N/2 + 1** instance **và** thời gian đã trôi nhỏ hơn TTL.
4. Thời gian hiệu lực = TTL − thời gian đã trôi (trừ thêm một khoản cho lệch đồng hồ).
5. Không đạt: nhả trên **mọi** instance, chờ ngẫu nhiên rồi thử lại.

Giả định: các tiến trình không cần đồng hồ đồng bộ, nhưng đồng hồ của chúng phải chạy với **tốc độ gần bằng nhau**. [Q2] Về crash: instance khởi động lại không có persistence có thể cấp lại một lock đang có hiệu lực; giải pháp là `fsync` mọi lần ghi, hoặc giữ instance vừa sập ở ngoài lâu hơn TTL lớn nhất trước khi cho quay lại. [Q2]

### 5.4 Tranh luận, và phần hai bên đồng ý

**Kleppmann** [Q3]:
- Lock chỉ để **hiệu quả** thì một instance Redis là đủ, Redlock là thừa. Lock để **đúng đắn** thì Redlock không đủ.
- Lý do 1: tiến trình có thể đứng hình (GC, VM bị treo, trễ mạng) lâu hơn TTL **sau khi** đã lấy lock, rồi tỉnh lại và ghi. Kiểm tra hạn ngay trước khi ghi không giúp được vì khoảng dừng có thể rơi sau lần kiểm tra. Cách chặn là **fencing token**; Redlock không sinh ra được số tăng đơn điệu.
- Lý do 2: an toàn của Redlock dựa vào giả định thời gian (trễ mạng, khoảng dừng, sai số đồng hồ đều có cận trên). Ví dụ: client 1 lấy lock trên A, B, C; đồng hồ C nhảy tới làm lock ở C hết hạn sớm; client 2 lấy được trên C, D, E.

**Tác giả Redis** đáp [Q4]:
- Nếu nơi lưu trữ đã đủ khả năng từ chối token cũ thì nó đã tự giải quyết được tranh chấp; và giá trị ngẫu nhiên của lock có thể dùng cho so-sánh-rồi-ghi.
- Đồng ý rằng nên dùng đồng hồ đơn điệu để tránh đồng hồ nhảy.
- Redlock kiểm tra lại thời gian sau khi gom đủ đa số, nên trễ **trong lúc lấy** lock không làm một lock đã hết hạn trông như còn hiệu lực; còn khoảng dừng **sau khi** lấy lock thì ảnh hưởng mọi loại lock có hạn, không riêng Redlock.

**Phần hai bên đồng ý hẹp hơn thế:** khoảng dừng sau khi lấy lock là vấn đề của mọi lock có hạn, và nên dùng đồng hồ đơn điệu [Q3][Q4]. Về **fencing token** thì hai bài viết 2016 **không** đồng ý: antirez phản biện rằng nơi ghi đã từ chối được token cũ thì có thể dùng giá trị ngẫu nhiên của lock với so-sánh-rồi-ghi [Q4]. Tài liệu Redis hiện nay thì khuyên dùng fencing token và nhắc rằng TTL không dựa trên đồng hồ đơn điệu [Q2].

### 5.5 Fencing token

![[Database-Mastery/assets/dbm-kv-05-lock-fencing-token.svg]]

Lab dùng `INCR fence:doc` làm bộ cấp token và một script đóng vai "nơi ghi":

```
-- KEYS[1] = tài nguyên, ARGV[1] = token, ARGV[2] = dữ liệu
local cur = tonumber(redis.call("HGET",KEYS[1],"token") or "0")
if tonumber(ARGV[1]) < cur then return redis.error_reply("STALE token "..ARGV[1].." < "..cur) end
redis.call("HSET",KEYS[1],"token",ARGV[1],"data",ARGV[2]); return "OK"
```

A lấy lock (token 1), đứng hình quá TTL; B lấy lock (token 2), ghi → `OK`; A tỉnh lại, ghi → `STALE token 1 < 2`. Dữ liệu cuối cùng là của B.

Hai điều kiện để token có nghĩa: (1) nó **tăng đơn điệu qua mọi sự cố**; bộ đếm `INCR` trên Redis nhân bản bất đồng bộ có thể lùi sau failover, đúng như phê bình ở [Q3]; (2) **nơi ghi** phải kiểm tra, mà nơi ghi thường là database. Khi tài nguyên là một hàng trong PostgreSQL, điều kiện `WHERE version = ?` hoặc một cột token đã cho đủ cả hai, và lúc đó lock Redis chỉ còn vai trò giảm tranh chấp.

---

## 6. Rate limiter

### 6.1 Cái sai phổ biến nhất

```
INCR rl:u1          ← client chết ở đây
EXPIRE rl:u1 60
```

Lab: sau `INCR` mà không có `EXPIRE`, `TTL rl:u1` trả `-1`: bộ đếm không bao giờ tự xoá và người dùng bị chặn vĩnh viễn. Hai lệnh, không nguyên tử. Sửa bằng script, hoặc gói `INCR` + `EXPIRE` trong `MULTI`.

### 6.2 Ba thuật toán

| | Cửa sổ cố định | Token bucket | Sliding log |
|---|---|---|---|
| Trạng thái | 1 bộ đếm cho mỗi cửa sổ | 2 số: token còn lại, thời điểm cập nhật | Sorted set: mỗi request một phần tử |
| Bộ nhớ | O(1) | O(1) | O(giới hạn); lab: 208 byte cho 5 phần tử |
| Chính xác | Cho phép tới **2× giới hạn** quanh biên cửa sổ | Cho phép dồn tới sức chứa, rồi theo đúng tốc độ nạp | Chính xác theo cửa sổ trượt |
| Lab (giới hạn 5/giây) | 5 request cuối giây này + 5 đầu giây sau: **10 được nhận trong ~0,4 giây** | 8 liên tiếp: 5 nhận, 3 từ chối; chờ 0,45 giây: thêm 2 | 7 liên tiếp: 5 nhận, 2 từ chối |

Script token bucket của lab, để thấy vì sao phải là Lua (đọc, tính, ghi trong một bước):

```lua
local t = redis.call("TIME"); local now = t[1]*1000 + math.floor(t[2]/1000)
local d = redis.call("HMGET", KEYS[1], "tokens", "ts")
local rate, cap = tonumber(ARGV[1]), tonumber(ARGV[2])
local tokens = math.min(cap, (tonumber(d[1]) or cap) + (now - (tonumber(d[2]) or now)) * rate / 1000)
local ok = 0; if tokens >= 1 then tokens = tokens - 1; ok = 1 end
redis.call("HSET", KEYS[1], "tokens", tokens, "ts", now)
redis.call("PEXPIRE", KEYS[1], math.ceil(cap / rate * 1000) * 2); return ok
```

Hai lựa chọn thiết kế trong đó: lấy thời gian bằng `TIME` **của server** để mọi client dùng chung một đồng hồ; và đặt TTL để bucket của người dùng ngừng hoạt động tự biến mất.

### 6.3 Giới hạn của mọi rate limiter trên Redis

- **Failover làm bộ đếm lùi**: giới hạn có thể bị vượt quanh thời điểm failover. Chấp nhận được với chống lạm dụng, không chấp nhận được nếu giới hạn là ràng buộc nghiệp vụ.
- **Trên Cluster**, mỗi key ở một shard: giới hạn theo người dùng thì ổn, giới hạn toàn cục thì mọi request dồn về một key, một node (hot key).
- **Redis chết thì sao?** Phải quyết định trước: cho qua hết hay chặn hết.

---

## 7. Streams và consumer group

![[Database-Mastery/assets/dbm-kv-05-stream-consumer-group.svg]]

### 7.1 Mô hình

Stream là log chỉ nối đuôi; mỗi entry có ID `<ms>-<seq>` tăng dần. Một **consumer group** giữ ba thứ [Q6][Q8]:

- `last-delivered-id`: mốc entry cuối cùng đã giao cho **bất kỳ ai** trong group.
- Danh sách consumer.
- **PEL** (pending entries list): mỗi entry đã giao mà chưa `XACK`, kèm consumer đang giữ, thời điểm giao gần nhất, số lần giao.

`XREADGROUP GROUP g c STREAMS s >` trả các entry **chưa giao cho ai** trong group và ghi chúng vào PEL dưới tên `c`. Thay `>` bằng một ID (thường `0`) thì trả **lịch sử chờ của chính consumer đó**; mẫu khởi động lại chuẩn là đọc với `0` tới khi rỗng rồi chuyển sang `>`. [Q6] Mỗi lần đọc lại một entry, thời điểm giao được cập nhật và số lần giao tăng. [Q6]

### 7.2 Lab

```
XGROUP CREATE orders g1 $ MKSTREAM;  XADD orders * order 1|2|3
XREADGROUP GROUP g1 A COUNT 2 STREAMS orders >    → 2 entry cho A
XREADGROUP GROUP g1 B COUNT 2 STREAMS orders >    → 1 entry cho B
XPENDING orders g1          → 3  <id nhỏ nhất>  <id lớn nhất>  A 2  B 1
XACK orders g1 <id đầu>     → còn 2 entry chờ
XPENDING orders g1 - + 10   → <id> A 1264 1 ; <id> B 1220 1      (consumer, ms từ lần giao, số lần giao)
XREADGROUP GROUP g1 A STREAMS orders 0            → A nhận lại entry đang chờ của mình
XAUTOCLAIM orders g1 B 1000 0 COUNT 10            → entry chờ quá 1000 ms về tay B
XPENDING orders g1 - + 10   → <id> A 72 2 ; <id> B 40 2          (số lần giao đã thành 2)
XINFO GROUPS orders         → consumers 2  pending 2  last-delivered-id …  entries-read 3  lag 0
```

### 7.3 Bảo đảm: ít nhất một lần

- Entry đã giao nằm trong PEL cho tới khi `XACK`. Consumer chết thì entry **nằm yên**: Redis không tự giao lại. Consumer khác phải chủ động lấy bằng `XCLAIM`/`XAUTOCLAIM` với ngưỡng thời gian chờ. [Q6]
- Một consumer có thể đã xử lý xong nhưng chết trước `XACK`; entry sẽ được xử lý lần nữa. Vì thế consumer phải **idempotent**.
- `NOACK` bỏ qua PEL, tương đương xác nhận ngay khi đọc: thành "nhiều nhất một lần", chấp nhận mất. [Q6]
- Entry bị `XDEL` nhưng còn trong PEL thì đọc lịch sử trả ID kèm dữ liệu `nil`. [Q6]

So sánh của tôi với consumer group cổ điển của Kafka (không tính share group): offset của Kafka là **một con số cho mỗi partition**, nên xác nhận là tuần tự; PEL của Redis theo dõi **từng message**, cho phép xác nhận không theo thứ tự và nhiều consumer đọc chung một stream không cần chia partition. Giá là bộ nhớ: mỗi message chưa xác nhận là một nút trong radix tree, và PEL không có giới hạn kích thước.

---

## 8. Những vấn đề hóc búa

### 8.1 Lock hết hạn giữa chừng: không sửa được từ phía lock

**Hiện tượng.** Hai worker cùng xử lý một việc dù "đã có lock". Chỉ xảy ra khi hệ thống chậm bất thường.

**Nguyên nhân.** Lock là một **lease**: quyền có thời hạn. Người giữ không được báo khi hết hạn, và không thể tự kiểm đáng tin cậy vì có thể đứng hình ngay sau lần kiểm. [Q3]

**Hệ thống xử lý tới đâu.** Gia hạn lock định kỳ (script chỉ gia hạn khi giá trị còn khớp) thu hẹp xác suất, nhưng luồng gia hạn cũng đứng hình cùng tiến trình; và phải giới hạn số lần gia hạn nếu không sẽ mất tính sống. [Q2]

**Phát hiện.** Ghi log khi script nhả lock trả `0`: đó là bằng chứng lock đã mất trước khi nhả. Tỷ lệ này khác 0 nghĩa là TTL quá ngắn so với đuôi phân phối thời gian xử lý.

**Xử lý.** Fencing ở nơi ghi (mục 5.5), hoặc thiết kế thao tác idempotent để chạy hai lần cũng không sai.

### 8.2 Script Lua dài là một lần ngừng toàn hệ thống

**Hiện tượng.** Độ trễ mọi lệnh tăng đồng loạt; Sentinel (hoặc Cluster có `cluster-node-timeout` ngắn) failover dù master không chết.

**Nguyên nhân.** Script chặn luồng chính. Trước mốc `busy-reply-threshold` server không trả lời gì; sau mốc đó nó trả `BUSY`, mà Sentinel không tính `BUSY` là trả lời hợp lệ, nên script dài hơn `down-after-milliseconds` làm master bị coi là chết. Sentinel có gửi `SCRIPT KILL` cho instance đang SDOWN trả `-BUSY`, và chỉ thành công nếu script chưa ghi [Q12][M1]. Với **Cluster** thì khác: sau mốc `BUSY` server xử lý lại được sự kiện mạng, gồm cluster bus. Lab 3 master 1 replica, script 14 giây, `cluster-node-timeout 3000`: `busy-reply-threshold 1000` (7.0.15, 8.12.2) không node nào bị đánh dấu lỗi; đặt ngưỡng 20000 thì master bị đánh dấu FAIL. Với mặc định (5 giây < 15 giây) script dài không tự làm Cluster coi master là chết. [M1]

**Xử lý.** Script phải có độ phức tạp bị chặn (không lặp theo kích thước tập dữ liệu); việc lớn chia thành nhiều lần gọi với cursor; theo dõi script qua slowlog.

### 8.3 "Nguyên tử" nhưng không "tất cả hoặc không gì cả"

**Hiện tượng.** Chuyển điểm giữa hai tài khoản bằng `MULTI`: trừ bên A thành công, cộng bên B lỗi kiểu dữ liệu, tổng điểm lệch.

**Nguyên nhân.** Mục 2.1 và 3.2: không có rollback, ở cả `MULTI` lẫn Lua.

**Xử lý.** Trong Lua: kiểm tra kiểu và điều kiện của **mọi** key trước lệnh ghi đầu tiên. Trong `MULTI`: không có cách kiểm tra, nên chỉ dùng cho chuỗi lệnh không thể lỗi lúc chạy. Dữ liệu cần "tất cả hoặc không gì cả" thật sự thì thuộc về database có transaction.

### 8.4 PEL phình vô hạn

**Hiện tượng.** RAM của stream tăng dù đã `XTRIM`; `XPENDING` cho thấy hàng triệu entry với consumer không còn tồn tại.

**Nguyên nhân.** PEL độc lập với nội dung stream: mặc định cắt stream không xoá PEL (từ 8.2 `XTRIM`/`XADD` có tuỳ chọn `DELREF`, `ACKED` để xử lý tham chiếu) [M1]. Consumer được đặt tên theo pod hoặc hostname, mỗi lần triển khai lại sinh consumer mới và bỏ lại PEL của consumer cũ.

**Phát hiện.** `XPENDING <stream> <group>` (tổng và theo consumer); `XINFO GROUPS` (trường `pending`, `lag`); `XINFO CONSUMERS` (trường `idle`).

**Xử lý.** Một tiến trình dọn chạy `XAUTOCLAIM` định kỳ; ngưỡng số lần giao để chuyển message lỗi sang stream riêng rồi `XACK`; xoá consumer đã chết bằng `XGROUP DELCONSUMER` **sau khi** đã chuyển hết entry của nó (xoá consumer là xoá luôn PEL của nó; lab 7.0.15, 8.8.6, 8.12.2: `pending` từ 2 về 0).

### 8.5 Cửa sổ cố định và cú dồn ở biên

**Hiện tượng.** Giới hạn 100 request/phút nhưng backend nhận 200 request trong hai giây.

**Nguyên nhân.** Bộ đếm reset theo mốc đồng hồ; 100 request ở giây 59 và 100 ở giây 61 thuộc hai cửa sổ. Lab mục 6.2 tái hiện với 5/giây.

**Xử lý.** Token bucket (kiểm soát cả tốc độ lẫn độ dồn) hoặc sliding log; hoặc chấp nhận và đặt giới hạn bằng nửa mức backend chịu được.

### 8.6 Single-flight và người giữ lock chết

**Hiện tượng.** Sau khi thêm lock chống stampede, thỉnh thoảng một key nóng bị "treo": mọi request chờ vài giây.

**Nguyên nhân.** Tiến trình được lock chết trước khi ghi cache. Những người khác chờ tới khi lock hết hạn.

**Xử lý.** TTL của lock chỉ dài hơn thời gian tính lại một chút; người chờ có giới hạn số lần thử rồi tự tính hoặc trả giá trị cũ. Kết hợp với phục vụ giá trị cũ thì không ai phải chờ.

---

## 9. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 trên **Redis 7.0.15**, một instance, client là `redis-cli` và shell. Mọi đầu ra trích trong các mục trên là từ các lần chạy này. Redlock nhiều instance **chưa chạy**: phần 5.3–5.4 theo tài liệu.

### Lab 1 — Transaction và script

```bash
R="redis-cli -p 6412"
printf 'SET s abc\nMULTI\nSET a 1\nLPOP s\nSET b 2\nEXEC\nMGET a b\n' | $R
printf 'MULTI\nSET c 1\nNOSUCHCMD x\nSET d 2\nEXEC\nMGET c d\n' | $R
$R EVAL "redis.call('SET','l1','x'); redis.call('LPOP','l1'); redis.call('SET','l2','y')" 0
$R CONFIG SET busy-reply-threshold 200
$R EVAL "while true do end" 0 &   sleep 0.6;  $R GET x;  $R SCRIPT KILL          # BUSY … rồi OK
$R EVAL "redis.call('SET','dirty',1); while true do end" 0 &  sleep 0.6
$R SCRIPT KILL            # UNKILLABLE …
$R SHUTDOWN NOSAVE        # lối thoát duy nhất (chỉ làm ở máy thử)
```

### Lab 2 — Lock và fencing

```bash
$R SET lock:r A NX PX 300; sleep 0.4; $R SET lock:r B NX PX 30000
$R DEL lock:r                               # 1  ← A xoá lock của B
$R SET lock:r C NX PX 30000                 # OK ← C vào được
# Với script so sánh (mục 5.1): lần nhả muộn của A trả 0, GET lock:r vẫn là B.
TA=$($R INCR fence:doc)   # 1          TB=$($R INCR fence:doc)   # 2
$R EVAL "<script mục 5.5>" 1 doc:1 $TB fromB      # OK
$R EVAL "<script mục 5.5>" 1 doc:1 $TA fromA      # STALE token 1 < 2
```

### Lab 3 — Rate limiter và stampede

Ba script (cửa sổ cố định, token bucket ở mục 6.2, sliding log bằng `ZREMRANGEBYSCORE` + `ZCARD` + `ZADD`) chạy bằng `EVAL` trong vòng lặp; kết quả ở bảng mục 6.2. Stampede: 30 tiến trình shell nền, mỗi tiến trình `GET`, nếu rỗng thì `INCR cnt`, `sleep 0.3`, `SET`: `cnt` = 30. Thêm `SET lock:p … NX PX 5000` trước khi tính: `cnt` = 1.

### Lab 4 — Streams

Chuỗi lệnh ở mục 7.2. Tự thử thêm: giết một consumer giữa chừng, rồi xem `XPENDING` giữ nguyên entry của nó cho tới khi consumer khác `XAUTOCLAIM`.

---

## 10. Hiểu lầm thường gặp

> [!question]- "`MULTI/EXEC` là transaction như trong SQL"
> Có cô lập, không có rollback. Lệnh lỗi lúc chạy không huỷ các lệnh khác. [Q1]

> [!question]- "Script Lua lỗi thì mọi thay đổi được hoàn tác"
> Không. Lab: `SET` trước chỗ lỗi vẫn còn.

> [!question]- "`lua-time-limit` 5 giây sẽ tự dừng script chạy quá lâu"
> Nó chỉ là mốc server bắt đầu trả `BUSY` và cho phép `SCRIPT KILL`. Script đã ghi thì không giết được. [Q5]

> [!question]- "`SETNX` rồi `EXPIRE` là đủ cho lock"
> Hai lệnh, không nguyên tử: chết giữa chừng để lại lock vĩnh viễn. Dùng `SET … NX PX`. [Q2]

> [!question]- "Redlock giải quyết bài toán lock phân tán"
> Nó sửa điểm yếu failover của lock một instance. Nó không ngăn được người giữ cũ ghi muộn; chính tài liệu Redis khuyên dùng fencing token. [Q2][Q3]

> [!question]- "Consumer group bảo đảm mỗi message được xử lý đúng một lần"
> Ít nhất một lần. Và message của consumer đã chết không tự được giao lại. [Q6]

> [!question]- "`INCR` + `EXPIRE` là rate limiter chuẩn"
> Không nguyên tử, và cửa sổ cố định cho phép gấp đôi ở biên.

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Vì sao không thể viết "nếu số dư ≥ 10 thì trừ 10" chỉ bằng `MULTI/EXEC` không có `WATCH`?
> Trong `MULTI` mọi lệnh chỉ trả `QUEUED`; không đọc được số dư để rẽ nhánh. Hoặc `WATCH` + đọc ngoài + `MULTI`, hoặc Lua.

> [!question]- Câu 2. Script: `redis.call('DECRBY', KEYS[1], 10); redis.call('INCRBY', KEYS[2], 10)`. `KEYS[2]` là một list. Kết quả?
> `KEYS[1]` bị trừ 10, lệnh thứ hai lỗi `WRONGTYPE`, script dừng, không hoàn tác. Phải kiểm tra `TYPE` của cả hai key trước lệnh ghi đầu tiên.

> [!question]- Câu 3. Lock TTL 10 giây, việc thường mất 2 giây. Vì sao vẫn cần fencing?
> "Thường" không phải "luôn": một lần GC dài, một lần VM bị treo, một lần gọi mạng treo 15 giây là đủ. Xác suất nhỏ nhân với số lần chạy lớn là chắc chắn xảy ra.

> [!question]- Câu 4. Với Redlock 5 instance, vì sao instance vừa sập không nên quay lại ngay?
> Nếu nó không `fsync` mọi lần ghi, nó có thể đã quên một lock còn hiệu lực. Khi quay lại, nó sẵn sàng cấp lock đó cho người khác, và đa số 3/5 có thể thành hình lần thứ hai. Chờ lâu hơn TTL lớn nhất thì mọi lock nó từng giữ đã hết hạn. [Q2]

> [!question]- Câu 5. Consumer A đọc 100 entry rồi chết. Viết quy trình để không mất và không treo entry nào.
> Consumer khác định kỳ `XAUTOCLAIM` với `min-idle-time` lớn hơn thời gian xử lý tối đa; xử lý idempotent; `XACK`; entry có số lần giao vượt ngưỡng thì chuyển sang stream lỗi rồi `XACK`.

> [!question]- Câu 6. Token bucket rate 5/giây, sức chứa 5. Người dùng im lặng 10 giây rồi gửi 20 request cùng lúc. Bao nhiêu được nhận?
> 5. Bucket không tích quá sức chứa dù im lặng bao lâu. Sau đó cứ 0,2 giây được thêm 1.

---

## 12. Checklist thực hành

- [ ] Mọi chuỗi "đọc rồi ghi" trên Redis là một script, một Function, hoặc `WATCH` + `MULTI`; không có chuỗi lệnh rời.
- [ ] Script kiểm tra hết điều kiện rồi mới ghi; không lặp theo kích thước dữ liệu; mọi key đi qua `KEYS[]`.
- [ ] Client xử lý `NOSCRIPT`, `BUSY`, và kết quả null của `EXEC`.
- [ ] Lock: `SET NX PX` với giá trị ngẫu nhiên; nhả bằng so-sánh-rồi-xoá; ghi log khi nhả trả 0.
- [ ] Mỗi lock đã được phân loại: **hiệu quả** (Redis đủ) hay **đúng đắn** (cần fencing ở nơi ghi hoặc thao tác idempotent).
- [ ] Cache key nóng có cơ chế chống stampede; TTL có nhiễu ngẫu nhiên; giá trị rỗng cũng được cache.
- [ ] Rate limiter là một script nguyên tử; đã chọn thuật toán có chủ đích; đã quyết định hành vi khi Redis không trả lời.
- [ ] Stream: có tiến trình `XAUTOCLAIM`; có ngưỡng số lần giao; theo dõi `pending` và `lag`; tên consumer ổn định qua các lần triển khai.
- [ ] Consumer idempotent (khoá khử trùng theo ID message hoặc ràng buộc duy nhất ở database).

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-02-Redis-Cau-Truc-Du-Lieu-Ben-Trong]] · [[Database-Mastery/05-Key-Value/KV-03-Redis-Persistence-Chuyen-Sau]] · [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| `MULTI/EXEC` cô lập và tuần tự; mất kết nối trước `EXEC`; ghi AOF một lần `write(2)`; lỗi lúc xếp hàng (từ 2.6.5) và lỗi lúc chạy; không rollback và lý do; `WATCH`, `UNWATCH`, hành vi với key hết hạn trước 6.0.9; script có tính transaction; `SET IFEQ…`/`DELEX` từ 8.4 | Q1 |
| Ba tính chất của lock; kịch bản failover; `SET … NX PX` và script nhả; giá trị ngẫu nhiên; các bước Redlock, N/2+1, thời gian hiệu lực; giả định tốc độ đồng hồ; crash và khởi động lại trễ; gia hạn lock; khuyến nghị fencing token; TTL không dùng đồng hồ đơn điệu | Q2 |
| Lock hiệu quả so với lock đúng đắn; kịch bản đứng hình; fencing token; Redlock không sinh được token; giả định thời gian; ví dụ A–E; khuyến nghị cuối | Q3 |
| Ba luận điểm phản biện của tác giả Redis | Q4 |
| Script chặn mọi hoạt động của server; `call` và `pcall`; hiệu ứng nhân bản, bỏ verbatim từ 7.0; `SCRIPT KILL` chỉ khi chưa ghi; quy tắc `KEYS[]`; cache script và `NOSCRIPT`; Functions từ 7.0 | Q5 |
| `>` so với ID khác; PEL và bộ đếm giao; `NOACK`; nhận lại message qua claim; entry đã xoá trả `nil`; `@write`; `CLAIM` từ 8.4, `XNACK` từ 8.8 | Q6 |
| Tên các trường `XPENDING`, `XINFO`; các lệnh stream mới 8.2/8.6 | Q7 |
| Cấu trúc `streamCG`, `streamNACK` (consumer, thời điểm giao, số lần giao) | Q8 |
| `busy-reply-threshold` / `lua-time-limit` mặc định 5000 ms | Q9 |
| Phiên bản hiện hành | Q10, Q11 |
| Mọi đầu ra lệnh, thông báo lỗi, số đếm stampede, kết quả ba rate limiter, giá trị `XPENDING` | Tôi chạy trực tiếp trên Redis 7.0.15 ngày 2026-12-23 |
| Sentinel gửi `SCRIPT KILL` khi gặp `-BUSY`; hành vi Cluster khi script dài; `XGROUP DELCONSUMER` xoá PEL; `XTRIM` mặc định giữ PEL | Q12, M1 và lab 2026-12-24 |
| Chiến lược stale-while-revalidate, cache giá trị rỗng; so sánh với Kafka | Đánh giá của tác giả bài, không trích nguồn |
| ◇ Bài báo XFetch (trích theo tên) | **Chưa mở nguồn đối chiếu** |

### Danh mục nguồn

- **Q1** — Redis docs, *Transactions*: https://redis.io/docs/latest/develop/using-commands/transactions/
- **Q2** — Redis docs, *Distributed locks with Redis*: https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/
- **Q3** — Martin Kleppmann, *How to do distributed locking* (2016): https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- **Q4** — antirez, *Is Redlock safe?*: http://antirez.com/news/101
- **Q5** — Redis docs, *Scripting with Lua* (eval-intro): https://redis.io/docs/latest/develop/programmability/eval-intro/
- **Q6** — Redis docs, `XREADGROUP`: https://redis.io/docs/latest/commands/xreadgroup/
- **Q7** — Redis docs, *Redis Streams*: https://redis.io/docs/latest/develop/data-types/streams/
- **Q8** — Redis 7.0 `src/stream.h`: https://raw.githubusercontent.com/redis/redis/7.0/src/stream.h
- **Q9** — `redis.conf` nhánh 7.0: https://raw.githubusercontent.com/redis/redis/7.0/redis.conf
- **Q10** — Redis docs, *Redis Open Source version management*: https://redis.io/docs/latest/operate/oss_and_stack/install/version-mgmt/
- **Q11** — Valkey releases: https://github.com/valkey-io/valkey/releases
- **Q12** — Redis docs, *High availability with Redis Sentinel* (mục Handling of -BUSY state): https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/
- **M1** — Mã nguồn Redis theo tag (`sentinel.c`, `script.c`, `t_stream.c`): https://codeload.github.com/redis/redis/tar.gz/refs/tags/7.0.15 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.8.6 · https://codeload.github.com/redis/redis/tar.gz/refs/tags/8.12.2

> Lưu ý trung thực: (1) Trang *Redis Streams* rất dài; công cụ chỉ đọc được 100 000 ký tự đầu (trên tổng hơn 580 000), phần văn xuôi về consumer group nằm ngoài phạm vi đó, nên mục 7 dựa trên trang `XREADGROUP`, `stream.h` và lab. (2) Trang eval-intro **không** nói về rollback; kết luận "lỗi giữa chừng không hoàn tác" là từ lab. Trang đó cũng không nêu con số 5 giây; con số lấy từ `redis.conf` 7.0. (3) Tôi chưa chạy Redlock, chưa chạy các lệnh 8.x (`DELEX`, `SET IFEQ`, `XREADGROUP CLAIM`, `XNACK`). (4) Tóm tắt tranh luận Redlock là diễn đạt lại của tôi từ hai bài viết gốc; hãy đọc nguyên bản trước khi dùng làm căn cứ cho một quyết định thiết kế. (5) Lab stampede dùng tiến trình shell, không phải client thật có connection pool; con số 30 → 1 minh hoạ cơ chế, không phải số đo hiệu năng. (6) Bộ cấp fencing token bằng `INCR` trong lab chỉ để minh hoạ; như bài đã nói, nó không tăng đơn điệu qua failover.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|KV-04 Redis: replication, Sentinel và Cluster]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/05-Key-Value/KV-06-Redis-Van-Hanh-Bo-Nho-Eviction-Do-Tre|KV-06 Redis: vận hành, bộ nhớ, eviction và độ trễ]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Kết nối và phía ứng dụng|Kết nối và phía ứng dụng]]:** ← [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20 Kết nối và HA phía ứng dụng: listener, service, DRCP, FAN, Application Continuity, JDBC]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
