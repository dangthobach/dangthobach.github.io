---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, concurrency-control, serializability, two-phase-locking, occ, timestamp-ordering, mvcc, snapshot-isolation, ssi, write-skew, postgresql, innodb, oracle, rocksdb, learning]
aliases: [Concurrency control, 2PL, OCC, Timestamp ordering, SSI, Serializable snapshot isolation, Write skew, Conflict serializability]
---

# L1-12 — Thuật toán điều khiển đồng thời: 2PL, T/O, OCC, MVCC và SSI

> **Bài này dành cho ai?** Bạn đã dùng isolation level và `SELECT ... FOR UPDATE`. Bài này đi xuống một tầng: "đúng" nghĩa là gì về mặt toán, mỗi thuật toán bảo đảm điều đó bằng cách nào, trả giá ở đâu. Cách học: **cùng một lịch giao dịch** được chạy qua từng thuật toán, rồi chạy lại trên PostgreSQL thật.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Liên quan: [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]] (rollback và độ bền của commit).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Làm sao kiểm tra một lịch xen kẽ có tương đương với chạy tuần tự hay không?
> 2. 2PL "nghiêm ngặt" thêm gì so với 2PL, và vì sao 2PL bảo đảm serializable?
> 3. Timestamp ordering và OCC abort giao dịch nào, vào lúc nào?
> 4. Vì sao snapshot isolation cho phép write skew dù không ai đọc dữ liệu bẩn?
> 5. SSI tìm cấu trúc gì, và vì sao nó được phép abort nhầm?
> 6. PostgreSQL, InnoDB, Oracle, RocksDB thực sự cho bạn bảo đảm nào?

> [!summary] TL;DR
> 1. Chuẩn đúng là **serializability**: kết quả phải giống một thứ tự chạy tuần tự nào đó. Kiểm tra bằng đồ thị phụ thuộc: **không chu trình**.
> 2. **2PL nghiêm ngặt**: khoá trước, giữ tới commit. Xung đột thành chờ; chờ thành vòng thì deadlock.
> 3. **T/O**: thứ tự tuần tự được định sẵn bằng timestamp; thao tác đến "muộn" thì giao dịch bị abort.
> 4. **OCC**: chạy không khoá, kiểm tra lúc commit. Rẻ khi ít xung đột, phí công khi nhiều.
> 5. **MVCC + SI**: đọc trên snapshot, chỉ chặn xung đột ghi–ghi. Nhanh, nhưng **không** serializable: write skew.
> 6. **SSI** = SI cộng theo dõi phụ thuộc đọc–ghi; abort khi thấy hai cạnh `rw` liên tiếp.
> 7. `SERIALIZABLE` mỗi hãng một nghĩa. Ở mọi engine, ứng dụng phải sẵn sàng **retry cả giao dịch**.

---

## 0. Ẩn dụ: hai người cùng sửa lịch trực

Quy định: phải luôn có ít nhất một bác sĩ trực. Hai bác sĩ đang trực cùng mở lịch, cùng thấy "còn người kia", cùng xoá tên mình. Không ai ghi đè dòng của ai, mỗi người đều làm đúng theo những gì mình thấy, nhưng kết quả là không còn ai trực.

| Cách tổ chức | Thuật toán |
|---|---|
| Ai muốn xem để quyết định phải giữ cuốn sổ tới khi xong | 2PL |
| Phát số thứ tự ở cửa; ai làm trái thứ tự phải làm lại | Timestamp ordering |
| Cứ làm trên bản nháp, trước khi nộp kiểm tra xem ai đã đổi thứ mình đã xem | OCC |
| Mỗi người xem một bản photo, chỉ cấm hai người sửa cùng một dòng | Snapshot isolation (hỏng ở ví dụ này) |
| Như trên, nhưng ghi lại ai đã xem gì và phát hiện vòng phụ thuộc | SSI |

---

## 1. Thế nào là đúng

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Tài liệu PostgreSQL "current" là bản **19**; README-SSI đọc ở nhánh `REL_16_STABLE`; lab chạy trên **16.16**. MySQL theo Reference Manual **8.4**, Oracle theo Database Concepts **19c**. Phần RocksDB đọc từ một bản sao mã nguồn **cũ** được đóng gói trong dự án khác (xem mục nguồn).

### 1.1 Lịch, xung đột, đồ thị

Một **lịch** (schedule) là dãy thao tác `r(x)`, `w(x)`, `commit` của nhiều giao dịch theo thứ tự thực thi. Hai thao tác **xung đột** khi thuộc hai giao dịch khác nhau, cùng đụng một mục dữ liệu, và ít nhất một là ghi.

Dựng đồ thị: mỗi giao dịch đã commit là một đỉnh; có cạnh T → U khi T bắt buộc đứng trước U. Lịch là **conflict serializable** khi và chỉ khi đồ thị không có chu trình; một thứ tự topo chính là thứ tự tuần tự tương đương. (Khái niệm rộng hơn, *view serializability*, có bài toán kiểm tra là NP-đầy đủ [PA]; theo đánh giá của tôi đó là lý do các engine phổ biến không dùng nó.)

Với dữ liệu nhiều phiên bản, "đọc" trả về một bản cụ thể, nên cạnh được định nghĩa theo phiên bản:

| Cạnh | Ý nghĩa | T phải đứng trước U vì |
|---|---|---|
| `wr` | U đọc bản do T ghi | U thấy kết quả của T |
| `ww` | U tạo bản kế tiếp sau bản của T | Giá trị cuối là của U |
| `rw` | T đọc bản cũ, U tạo bản mới hơn | T không thấy thay đổi của U |

`rw` (còn gọi *anti-dependency*) là cạnh duy nhất có thể chỉ **ngược thứ tự commit** giữa hai giao dịch chạy chồng nhau dưới snapshot, và là gốc của mọi rắc rối ở mục 3.

![[Database-Mastery/assets/dbm-l1-12-do-thi-va-dangerous-structure.svg]]

### 1.2 Serializable chưa đủ: phải phục hồi được

Nếu U đọc dữ liệu T chưa commit rồi U commit trước, sau đó T abort, thì U đã công bố kết quả dựa trên dữ liệu không tồn tại. Ba mức bảo đảm tăng dần:

- **Recoverable:** U chỉ commit sau khi mọi giao dịch mà nó đọc đã commit.
- **Tránh abort dây chuyền:** chỉ đọc dữ liệu đã commit.
- **Strict:** không đọc **và không ghi đè** dữ liệu chưa commit; rollback chỉ cần khôi phục giá trị cũ.

### 1.3 Bốn lịch dùng xuyên suốt

`x = y = 50`. Bước đến theo đúng thứ tự viết.

| Lịch | Các bước | Ý nghĩa |
|---|---|---|
| **A** lost update | `r1(x) r2(x) w1(x) w2(x) c1 c2` | Hai bên đọc–sửa–ghi cùng một hàng |
| **B** write skew | `r1(x) r1(y) r2(x) r2(y) w1(x) w2(y) c1 c2` | Đọc chung, ghi hai hàng khác nhau |
| **C** đọc rồi bị ghi đè | `r1(x) w2(x) c2 w1(y) c1` | Tương đương T1 rồi T2 |
| **D** đọc muộn | `r1(y) w2(x) c2 r1(x) c1` | Tương đương T2 rồi T1 nếu T1 thấy `x` mới |

---

## 2. Ba thuật toán cổ điển

![[Database-Mastery/assets/dbm-l1-12-thoi-diem-kiem-tra.svg]]

### 2.1 Two-phase locking

Khoá đọc (S) chia sẻ được; khoá ghi (X) độc quyền. Quy tắc 2PL: một giao dịch **đã nhả khoá thì không được lấy thêm**. Có pha lớn (lấy) và pha co (nhả). [W1]

**Vì sao serializable.** Gọi *lock point* của T là lúc nó lấy khoá cuối cùng. Nếu có cạnh T → U thì U chỉ lấy được khoá xung đột sau khi T nhả, tức sau lock point của T; còn U vẫn đang lấy khoá, nên lock point của U muộn hơn. Cạnh nào cũng đi từ lock point sớm sang muộn, nên không thể có chu trình.

| Biến thể | Giữ tới khi kết thúc | Được gì |
|---|---|---|
| 2PL cơ bản | Không bắt buộc | Serializable, có thể abort dây chuyền |
| Strict 2PL | Khoá X | Schedule strict [W1] |
| Strong strict 2PL | Cả S và X | Thứ tự commit là thứ tự tuần tự; đơn giản nhất [W1] |

**Deadlock** là hệ quả tất yếu khi vừa giữ vừa chờ [W1]: phát hiện bằng đồ thị chờ (wait-for graph) rồi huỷ một giao dịch, hoặc dùng timeout.

**Phantom.** Khoá từng hàng không khoá được hàng **chưa tồn tại**. 2PL đầy đủ cần khoá theo vị từ; thực tế dùng khoá trên **khoảng của index**, như next-key lock của InnoDB. [M2]

Trên lịch B: T1 và T2 cùng giữ S trên `x`, `y`. `w1(x)` cần X nên chờ T2; `w2(y)` cần X nên chờ T1. Vòng chờ: T2 bị huỷ.

### 2.2 Timestamp ordering

Mỗi giao dịch nhận timestamp TS khi bắt đầu; thứ tự tuần tự được **quyết định trước** là thứ tự TS. Mỗi mục dữ liệu nhớ R-TS và W-TS lớn nhất. [CM]

| Thao tác của T | Điều kiện abort | Nếu được phép |
|---|---|---|
| Đọc X | TS < W-TS(X): một giao dịch "tương lai" đã ghi | R-TS(X) = max(R-TS(X), TS) |
| Ghi X | TS < R-TS(X) hoặc TS < W-TS(X) | W-TS(X) = TS |

**Thomas write rule:** nếu chỉ vi phạm TS < W-TS(X) thì bỏ qua lệnh ghi thay vì abort, vì một lần ghi mới hơn đã che nó. [CM]

Không ai chờ ai nên không có deadlock. Đổi lại:

- **Basic T/O không bảo đảm recoverable** [CM]: nó cho đọc giá trị chưa commit. Muốn an toàn phải trì hoãn commit hoặc chặn đọc, tức đưa sự chờ trở lại.
- Mỗi lần **đọc** cũng phải ghi R-TS: đọc trở thành ghi metadata.
- Giao dịch dài dễ bị giao dịch ngắn đến sau làm "muộn" liên tục.

Trên lịch B: R-TS(x) = 2 do T2 đọc, nên `w1(x)` của T1 (TS = 1) bị từ chối.

### 2.3 Optimistic concurrency control

Ba pha [CM]:

1. **Read:** đọc, ghi vào vùng nháp riêng, ghi lại read set và write set.
2. **Validation:** kiểm tra xung đột RW và WW.
3. **Write:** hợp lệ thì cài write set vào database, không thì abort.

Với TS(Ti) < TS(Tj), một trong các điều kiện phải đúng [CM]:

1. Ti xong cả ba pha trước khi Tj bắt đầu.
2. Ti xong pha Write trước khi Tj vào pha Write, và `WriteSet(Ti) ∩ ReadSet(Tj) = ∅`.
3. Ti xong pha Read trước khi Tj xong pha Read, và WriteSet(Ti) không giao với ReadSet(Tj) lẫn WriteSet(Tj).

**Backward validation** so giao dịch đang commit với những giao dịch đã commit; **forward validation** so với những giao dịch đang chạy, cho phép chọn huỷ bên nào. [CM]

OCC không khoá trong lúc chạy, nhưng validate cộng write phải **nguyên tử** so với các giao dịch khác, nên vẫn có một đoạn tới hạn ngắn.

---

## 3. MVCC, snapshot isolation và SSI

### 3.1 Snapshot isolation

Giao dịch đọc từ snapshot dữ liệu đã commit tại thời điểm bắt đầu; đọc không bị chặn. [BE] Khi hai giao dịch chồng nhau cùng ghi một mục, chỉ một bên được commit. Có hai cách hiện thực:

- **First-committer-wins:** kiểm tra lúc commit (bản định nghĩa lý thuyết; trình mô phỏng dùng cách này).
- **First-updater-wins:** bên ghi sau chờ khoá hàng, bên trước commit thì bên sau lỗi. PostgreSQL ở `REPEATABLE READ` làm vậy: `could not serialize access due to concurrent update`. [PG1]

SI chặn được dirty read, non-repeatable read, lost update. Nó **không** chặn được **write skew**: hai bên đọc chung một ràng buộc rồi ghi hai mục khác nhau [BE], vì write set không giao nhau nên không có gì để phát hiện.

### 3.2 SSI

*Serializable Snapshot Isolation* (Cahill, Röhm, Fekete, SIGMOD 2008 [SSI][CA]) giữ SI nguyên vẹn và thêm một bộ dò. Cơ sở lý thuyết: mọi bất thường của SI ứng với một chu trình chứa **hai cạnh `rw` liên tiếp** `Tin → Tpivot → Tout` giữa các giao dịch chạy chồng nhau, trong đó `Tout` commit đầu tiên. [SSI]

SSI không dựng và duyệt cả đồ thị. Thấy cấu trúc đó (gọi là *dangerous structure*) thì huỷ một bên. Không phải cấu trúc nào cũng nằm trong chu trình thật, nên có **false positive**, đổi lấy chi phí thấp. [SSI]

PostgreSQL hiện thực như sau [SSI]:

- **SIREAD lock** ghi lại "tôi đã đọc cái này". Nó **không chặn** ai [PG1], chỉ để giao dịch ghi phát hiện cạnh `rw`.
- Độ mịn: tuple, page, hoặc cả quan hệ; quá nhiều khoá mịn thì **gộp** lên mức thô. Sequential scan khoá cả bảng. B-tree khoá các lá phủ khoảng đã quét, nhờ đó bắt được phantom.
- SIREAD lock **sống lâu hơn** giao dịch tạo ra nó, vì cạnh nguy hiểm có thể xuất hiện sau khi nó đã commit.
- Bộ nhớ cho khoá vị từ được cấp cố định lúc khởi động; thông tin giao dịch cũ được **tóm tắt** và có thể tràn ra đĩa thay vì làm giao dịch mới thất bại.
- Nạn nhân được chọn sao cho **retry ngay** không đụng lại chính các giao dịch đó; không ai bị huỷ trước khi có một bên xung đột đã commit.
- Tối ưu cho chỉ đọc: khai báo `READ ONLY` giúp giảm theo dõi; `DEFERRABLE` chờ tới một snapshot an toàn rồi chạy mà không cần SSI.

---

## 4. Cùng một lịch, năm kết quả

![[Database-Mastery/assets/dbm-l1-12-mot-lich-nam-thuat-toan.svg]]

Kết quả của trình mô phỏng (phụ lục). "OK" nghĩa là cả hai commit.

| Lịch | S2PL | T/O | OCC | SI | SSI |
|---|---|---|---|---|---|
| **A** lost update | T2 huỷ (deadlock) | T1 huỷ | T2 huỷ | T2 huỷ (ww) | T2 huỷ (ww) |
| **B** write skew | T2 huỷ (deadlock) | T1 huỷ | T2 huỷ | **OK, sai** | T2 huỷ |
| **C** | OK (T2 chờ) | OK | **T1 huỷ** | OK | OK |
| **D** | OK | **T1 huỷ** | **T1 huỷ** | OK | OK |

Hai lịch C và D đáng đọc kỹ, vì ở đó **lịch vốn đúng** mà vẫn có kẻ bị huỷ:

- **C:** backward validation thấy T2 đã commit và ghi `x`, thứ T1 đã đọc, nên huỷ T1. Nhưng T1 → T2 là một thứ tự tuần tự hợp lệ. OCC này ép thứ tự tuần tự phải trùng thứ tự commit.
- **D:** T/O đã định T1 đứng trước, nên T1 không được đọc bản do T2 ghi. 2PL và SI không định trước thứ tự nên qua được.

Trong lịch D, SI trả cho T1 giá trị `x` **cũ** (50), còn 2PL trả giá trị mới. Cả hai đều serializable, theo hai thứ tự khác nhau.

### 4.1 Thống kê trên lịch ngẫu nhiên

Mọi cách xen kẽ của 400 cặp giao dịch, mỗi giao dịch đọc 2 trong 3 khoá rồi ghi 1 khoá: 28 000 lịch.

| Thuật toán | Tỷ lệ giao dịch bị huỷ | Lịch commit không serializable |
|---|---|---|
| S2PL | 14,40% | 0% |
| Basic T/O | 27,14% | 0% |
| OCC (backward) | 32,00% | 0% |
| SI | 16,64% | **28,17%** |
| SSI | 30,72% | 0% |

Đọc bảng:

1. SI huỷ ít gần bằng 2PL nhưng hơn một phần tư số lịch cho kết quả sai. Tải này cố ý rất xung đột.
2. SSI huỷ thêm khoảng 14 điểm so với SI, đúng bằng một giao dịch cho mỗi lịch sai (28,17% ÷ 2). Với chỉ hai giao dịch, cấu trúc nguy hiểm luôn là chu trình thật nên không có false positive.
3. 2PL huỷ ít nhất vì nó **chờ** thay vì huỷ; thời gian chờ không hiện trong bảng.
4. Thêm một phép đo: **3,80%** lịch dưới Basic T/O không recoverable. Con số "0% không serializable" của T/O chỉ xét giao dịch đã commit, chưa tính lỗi này.

Đây là mô hình đồ chơi. Đừng suy ra "thuật toán nào nhanh hơn" từ tỷ lệ huỷ.

---

## 5. Sản phẩm thật làm gì

### 5.1 PostgreSQL 16, chạy thật

| Lịch | `READ COMMITTED` | `REPEATABLE READ` | `SERIALIZABLE` |
|---|---|---|---|
| A | Cả hai commit, `x = 70`: **mất update** | T2 lỗi `40001` (concurrent update) | T2 lỗi `40001` (concurrent update) |
| B | Cả hai commit, `x = y = -30` | Cả hai commit, `x = y = -30` | T2 lỗi `40001` (pivot, lúc commit) |
| C | OK | OK | OK |
| D | T1 đọc `x = 99` | T1 đọc `x = 50` | T1 đọc `x = 50` |

Khớp với cột SI và SSI của mô phỏng. `REPEATABLE READ` của PostgreSQL chính là snapshot isolation. `READ COMMITTED` lấy snapshot mới cho mỗi câu lệnh; khi `UPDATE` đụng hàng vừa bị người khác sửa, nó chờ rồi đánh giá lại `WHERE` trên bản mới. [PG1] Ở lịch A, lệnh ghi đặt `v=70` tính từ giá trị ứng dụng đọc trước đó, nên đè mất 60.

Mô phỏng 2PL bằng khoá tường minh ở `READ COMMITTED` cũng chạy thật:

| Lịch | Khoá | Kết quả |
|---|---|---|
| A | `FOR SHARE` | T2 lỗi `40P01 deadlock detected` |
| B | `FOR SHARE` | T2 lỗi `40P01` |
| A | `FOR UPDATE` | T2 chờ ngay ở lệnh đọc, rồi thấy `x = 60` |
| B | `FOR UPDATE` | T2 chờ, rồi thấy `x = -30, y = 50` |

Với `FOR UPDATE`, T2 nhận **dữ liệu mới**, nhưng database không tự kiểm ràng buộc. Lab cố ý cho T2 trừ tiếp và kết quả vẫn là `-30, -30`. Khoá chỉ giúp khi ứng dụng **đọc lại và quyết định lại** trên giá trị mới.

Các mức khoá hàng là `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE`, `FOR KEY SHARE`; mức yếu cho phép kiểm tra khoá ngoại chạy song song với update không đổi khoá. [PG2]

### 5.2 MySQL InnoDB (theo tài liệu 8.4; vài điểm đã chạy trên 8.0.46)

- Mặc định `REPEATABLE READ`. `SELECT` thường đọc snapshot lập ở lần đọc đầu; **locking read, `UPDATE`, `DELETE` đọc bản commit mới nhất** và khoá. [M1]
- Hệ quả: lịch A viết bằng `SELECT` thường rồi `UPDATE ... SET v = <số>` sẽ **mất update** ở `REPEATABLE READ`, khác PostgreSQL vốn báo lỗi. Đã chạy trên MySQL **8.0.46** (gói Ubuntu): cả hai commit, `x = 70`. Cùng lab, lịch A và B ở `SERIALIZABLE` đều kết thúc bằng lỗi deadlock `1213`. Tài liệu cũng khuyên không trộn câu lệnh khoá với `SELECT` thường trong cùng giao dịch ở mức này. [M1]
- Trên điều kiện khoảng, InnoDB dùng gap và next-key lock; next-key là khoá record cộng khoảng trống phía trước, chặn phantom. Gap lock không xung đột với nhau, chỉ chặn insert. [M1][M2]
- `SERIALIZABLE`: như `REPEATABLE READ`, nhưng khi tắt autocommit thì `SELECT` thường thành `SELECT ... FOR SHARE`. [M1] Đó là con đường **2PL**: lịch B sẽ kết thúc bằng deadlock thay vì lỗi serialization.

### 5.3 Oracle (chưa chạy, theo tài liệu)

- Đọc dựng lại bản cũ từ undo; đọc không chặn ghi. [O1]
- Ở `SERIALIZABLE`, giao dịch thấy dữ liệu tại lúc bắt đầu; sửa một hàng mà giao dịch khác đã commit **sau đó** thì nhận `ORA-08177`. [O1]
- Đây là hành vi kiểu snapshot isolation: chỉ xét xung đột trên **hàng được ghi**. Vì vậy write skew vẫn có thể xảy ra ◇ (suy luận từ cơ chế; trang tài liệu đã đọc không nhắc tới write skew). Muốn chặn phải dùng `SELECT ... FOR UPDATE` hoặc ràng buộc.
- Khoá hàng ghi trong header của data block, không có lock escalation; deadlock được phát hiện và giải bằng cách rollback **một câu lệnh** (`ORA-00060`), giao dịch vẫn còn mở. [O1]

### 5.4 RocksDB (chưa chạy, đọc mã nguồn bản cũ)

- **Optimistic transaction:** không lấy khoá; mỗi khoá đụng tới được ghi lại kèm sequence number. Lúc commit, trong write thread, nó kiểm trên memtable xem khoá có bị đổi không; trả `Busy` nếu xung đột, `TryAgain` nếu lịch sử memtable không đủ để kết luận. [R1]
- **Pessimistic transaction:** khoá từng khoá; nếu có snapshot thì sau khi khoá còn kiểm khoá đó có đổi sau snapshot không, đổi thì trả khoá và báo lỗi. Có tuỳ chọn lock timeout, phát hiện deadlock và hạn sống. [R2]

Đó là OCC và khoá kiểu 2PL ở mức key–value. Ngữ nghĩa serializable phụ thuộc việc ứng dụng **đăng ký đủ read set** (bằng `GetForUpdate`); đọc thường bằng `Get` không được theo dõi. [R3]

---

## 6. Những vấn đề hóc búa

### 6.1 Write skew: không hàng nào bị ghi đè mà dữ liệu vẫn sai

**Hiện tượng.** Tổng hạn mức âm, ca trực trống người, hai lịch đặt phòng trùng nhau, dù mỗi giao dịch đã tự kiểm tra.

**Cơ chế.** Quyết định dựa trên một **tập đọc**, hiệu lực của nó nằm ở hàng khác. Xung đột duy nhất là cạnh `rw`, thứ SI không theo dõi.

**Các cách chặn và giới hạn.**

| Cách | Cơ chế | Giới hạn |
|---|---|---|
| `SERIALIZABLE` (PostgreSQL) | SSI | Phải retry; **mọi** giao dịch liên quan phải chạy ở mức này |
| `SELECT ... FOR UPDATE` trên tập đọc | Biến `rw` thành chờ khoá | Không khoá được hàng chưa tồn tại |
| Vật chất hoá xung đột | Mọi bên cùng update một hàng đại diện (ví dụ hàng "ca trực ngày D") | Tuần tự hoá thô; quên một đường ghi là thủng |
| Ràng buộc khai báo | `UNIQUE`, `EXCLUDE`, `CHECK` | Chỉ diễn đạt được một số dạng |

**Phát hiện.** Khó thấy bằng log vì không có lỗi. Cần truy vấn đối soát ràng buộc định kỳ, và test đồng thời ép đúng thứ tự xen kẽ như script ở mục 7.

**Thực tế.** Ưu tiên ràng buộc khai báo, rồi tới khoá hàng đại diện, rồi `SERIALIZABLE` có vòng retry.

### 6.2 Phantom và độ mịn của khoá

**Hiện tượng.** `SELECT count(*) ... WHERE room = 5` trả 0, hai giao dịch cùng insert.

**Cơ chế.** Không có hàng nào để khoá; phải bảo vệ **vị từ**.

**Cách xử lý.** InnoDB khoá khoảng của index [M2]: chặn thật, có thể deadlock giữa hai insert intention. PostgreSQL SSI không chặn, ghi SIREAD trên page lá index rồi phát hiện khi có insert. [SSI] Cả hai đều phụ thuộc **đường truy cập**: thiếu index phù hợp thì phạm vi khoá phình ra cả bảng (hoặc mọi hàng đã quét).

**Đo.** PostgreSQL: `pg_locks` với `mode = 'SIReadLock'`. [PG1] InnoDB: `performance_schema.data_locks` (đã xem trên 8.0.46: cột `lock_type`, `lock_mode`, `lock_data`).

### 6.3 False positive và sequential scan

**Hiện tượng (chạy thật).** Bảng 100 000 hàng. T1 đọc và sửa `id = 10`; T2 đọc và sửa `id = 90000`. Hai giao dịch không đụng gì nhau.

| Kế hoạch | SIREAD lock quan sát được | Kết quả |
|---|---|---|
| Index scan | 2 tuple và 2 page index | Cả hai commit |
| Sequential scan | 2 khoá mức **relation** trên `t` | T2 lỗi `40001` |

**Cơ chế.** Scan tuần tự coi như đã đọc cả bảng, nên mỗi lệnh ghi thành cạnh `rw` với người kia: đủ hai cạnh để tạo dangerous structure.

**Giới hạn còn lại.** Cùng một câu SQL có thể đổi từ "không bao giờ lỗi" sang "lỗi thường xuyên" khi planner đổi kế hoạch. Bảng rất nhỏ thường được seq scan. Gộp khoá do hết chỗ cũng làm tăng lỗi.

**Xử lý.** Bảo đảm index; giao dịch ngắn; hạn chế số kết nối đồng thời; tăng `max_pred_locks_per_transaction`, `max_pred_locks_per_relation`, `max_pred_locks_per_page` khi khoá bị gộp. Tài liệu cũng gợi ý chỉnh tham số chi phí để thiên về index scan, có cân nhắc thời gian truy vấn. [PG1]

### 6.4 Nâng khoá S → X tự tạo deadlock

**Hiện tượng.** Deadlock giữa hai giao dịch chạy **cùng một đoạn code** trên cùng một hàng.

**Cơ chế.** Cả hai lấy khoá chia sẻ để đọc, rồi cùng xin khoá ghi. Mỗi bên chờ bên kia nhả S. Lab lịch A với `FOR SHARE` tái hiện đúng điều này. Thứ tự khoá nhất quán **không** cứu được, vì chỉ có một hàng.

**Xử lý.** Lấy ngay mức khoá mạnh nhất cần dùng (`FOR UPDATE` hoặc `FOR NO KEY UPDATE`); với nhiều hàng, khoá theo một thứ tự cố định; vẫn phải retry khi bị chọn làm nạn nhân. [PG2] Hoặc bỏ bước đọc: `UPDATE t SET v = v - 80 WHERE k = 'x' AND v >= 80` rồi kiểm số hàng bị ảnh hưởng.

### 6.5 Hot row: abort nối abort

**Hiện tượng.** Chuyển sang optimistic hoặc `SERIALIZABLE`, thông lượng tốt ở tải thấp rồi **sụp** khi nhiều luồng cùng ghi một bộ đếm.

**Cơ chế.** Trong *k* giao dịch cùng đọc một phiên bản rồi ghi, chỉ một bên commit được; *k − 1* bên vứt toàn bộ công đã làm rồi retry, lại đụng nhau. Công có ích không tăng trong khi công tổng tăng theo *k*. Với khoá, *k − 1* bên chỉ ngủ chờ.

**Đo.** Tỷ lệ `40001` trên tổng giao dịch, số lần retry trên mỗi yêu cầu, không chỉ TPS thành công.

**Xử lý.** Retry có backoff ngẫu nhiên và trần số lần; rút ngắn đoạn đọc→commit; dùng update nguyên tử hoặc `FOR UPDATE` cho đúng hàng nóng; tách bộ đếm thành nhiều mảnh.

### 6.6 Retry là một phần của thuật toán

**Hiện tượng.** Ứng dụng bật `SERIALIZABLE` rồi trả lỗi 500 lẻ tẻ, hoặc retry làm gửi email hai lần.

**Cơ chế.** Mọi thuật toán lạc quan trả xung đột bằng **abort**, và 2PL cũng vậy khi deadlock. Sau lỗi, snapshot và mọi giá trị đã đọc đều vô giá trị.

**Xử lý.** Retry **cả giao dịch**, gồm các bước đọc và quyết định, không chỉ câu lệnh lỗi [PG1]; bắt theo SQLSTATE (`40001`, `40P01`); để tác dụng phụ bên ngoài **sau** commit hoặc làm idempotent. Với `SERIALIZABLE`, dữ liệu đọc trong giao dịch chưa commit thành công thì chưa được tin.

**Một giới hạn khác.** Theo README-SSI, SSI không bảo đảm thứ tự phát lại WAL tương ứng một thứ tự tuần tự, nên đọc trên hot standby chỉ tương đương snapshot isolation. [SSI] Đừng chuyển truy vấn cần serializable sang replica.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16 với psycopg 3.3.11, và trình mô phỏng Python (hạt giống cố định). Oracle, RocksDB **chưa chạy**; InnoDB chỉ chạy một kiểm tra nhỏ trên MySQL 8.0.46 (lịch A và B, `data_locks`), không phải bản 8.4 mà tài liệu trích.

### Lab 1 — Write skew bằng hai cửa sổ `psql`

```sql
CREATE TABLE acc(k text PRIMARY KEY, v int);
INSERT INTO acc VALUES ('x',50),('y',50);
VACUUM ANALYZE acc;
-- cả hai phiên
SET enable_seqscan = off;
BEGIN ISOLATION LEVEL SERIALIZABLE;   -- thử lại với REPEATABLE READ
SELECT sum(v) FROM acc WHERE k IN ('x','y');
-- T1:
UPDATE acc SET v = v - 80 WHERE k = 'x';
-- T2:
UPDATE acc SET v = v - 80 WHERE k = 'y';
-- phiên thứ ba: xem ai đã "đọc" gì
SELECT pid, locktype, relation::regclass, page, tuple FROM pg_locks WHERE mode = 'SIReadLock';
-- T1: COMMIT;   rồi T2: COMMIT;
```

Ở `SERIALIZABLE`, T2 nhận:

```
ERROR:  could not serialize access due to read/write dependencies among transactions
DETAIL: Reason code: Canceled on identification as a pivot, during commit attempt.
```

Mỗi phiên giữ một tuple lock và một page lock trên `acc_pkey`.

### Lab 2 — False positive

```sql
CREATE TABLE t(id int PRIMARY KEY, v int);
INSERT INTO t SELECT g, 0 FROM generate_series(1,100000) g;  VACUUM ANALYZE t;
-- cả hai phiên, lần chạy "seq scan":
SET enable_indexscan = off; SET enable_bitmapscan = off;
BEGIN ISOLATION LEVEL SERIALIZABLE;
-- T1: SELECT v FROM t WHERE id = 10;      T2: SELECT v FROM t WHERE id = 90000;
-- T1: UPDATE t SET v = 1 WHERE id = 10;   T2: UPDATE t SET v = 1 WHERE id = 90000;
-- T1: COMMIT;  T2: COMMIT;
```

### Lab 3 — Trình mô phỏng

Chạy phụ lục bằng `python3 cc.py`. Gợi ý: thêm lịch của riêng bạn vào `SCHED`; tăng số khoá từ 3 lên 30 để thấy mọi tỷ lệ huỷ giảm khi xung đột thưa đi.

---

## 8. Hiểu lầm thường gặp

> [!question]- "`REPEATABLE READ` thì an toàn rồi"
> Ở PostgreSQL nó là snapshot isolation, còn write skew. Ở InnoDB nó có nghĩa khác: đọc thường theo snapshot, ghi theo bản mới nhất. [PG1][M1]

> [!question]- "`SERIALIZABLE` giống nhau ở mọi database"
> PostgreSQL dùng SSI, InnoDB đổi đọc thành khoá chia sẻ, Oracle xét xung đột hàng ghi. [SSI][M1][O1]

> [!question]- "MVCC là không khoá"
> MVCC bỏ xung đột đọc–ghi. Hai bên ghi cùng hàng vẫn chờ khoá và vẫn deadlock.

> [!question]- "Optimistic lock bằng cột `version` chống được mọi bất thường"
> Nó chỉ phát hiện ghi đè **đúng hàng đó**. Write skew ghi hai hàng khác nhau nên lọt, trừ khi cùng tăng version của một hàng đại diện.

> [!question]- "Bị lỗi serialization là database có vấn đề"
> Đó là hành vi thiết kế: huỷ thay vì cho kết quả sai.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Lịch `r1(a) w2(a) r2(b) w1(b) c1 c2` (đơn phiên bản) có serializable không?
> Không. `r1(a)` trước `w2(a)` cho T1 → T2; `r2(b)` trước `w1(b)` cho T2 → T1. Có chu trình.

> [!question]- Câu 2. Vì sao 2PL thường chặn lịch đó?
> T1 giữ S trên `a`, T2 giữ S trên `b`; `w2(a)` chờ T1, `w1(b)` chờ T2: deadlock, một bên bị huỷ.

> [!question]- Câu 3. T/O: TS(T1) = 5, TS(T2) = 9. T2 đã ghi `x`. T1 đọc `x` thì sao? T1 ghi `x` (chưa ai đọc sau T2) thì sao?
> Đọc: abort vì 5 < W-TS = 9. Ghi: basic T/O abort; với Thomas write rule thì bỏ qua lệnh ghi. [CM]

> [!question]- Câu 4. Vì sao SI chặn được lost update mà không chặn được write skew?
> Lost update có hai lệnh ghi cùng một mục, bị quy tắc ghi–ghi bắt. Write skew ghi hai mục khác nhau, chỉ còn cạnh `rw`.

> [!question]- Câu 5. SSI có `T1 → T2 → T3` (hai cạnh `rw`) nhưng `T1` commit trước `T3`. Có cần huỷ không?
> Chỉ nguy hiểm khi `Tout` (T3) commit trước cả hai bên còn lại. T1 đã commit trước nên cấu trúc này không tạo được bất thường. [SSI]

> [!question]- Câu 6. Vì sao khai báo `READ ONLY` giúp SSI?
> Giao dịch chỉ đọc không có cạnh `rw` đi vào, chỉ gây bất thường trong điều kiện hẹp hơn (`Tout` commit trước snapshot của nó), nên được theo dõi ít hơn hoặc bỏ theo dõi. [SSI]

---

## 10. Checklist thực hành

- [ ] Viết ra được các **ràng buộc trải trên nhiều hàng** và cơ chế nào bảo vệ từng cái.
- [ ] Biết isolation level mặc định của engine và nó thật sự bảo đảm gì.
- [ ] Mọi giao dịch ghi có vòng retry theo SQLSTATE, có trần và backoff.
- [ ] Không có tác dụng phụ ngoài database bên trong giao dịch có thể retry.
- [ ] Đọc–sửa–ghi dùng update nguyên tử, `FOR UPDATE`, hoặc kiểm version.
- [ ] Với `SERIALIZABLE`: có index cho đường đọc, theo dõi tỷ lệ `40001`.
- [ ] Có test ép thứ tự xen kẽ cho các bất biến quan trọng.

---

## Phụ lục: `cc.py` (lõi trình mô phỏng)

Trích phần quyết định của ba thuật toán optimistic; `H` là lịch sử phiên bản dùng để dựng đồ thị.

```python
def snapshot_family(ops,mode):              # mode: 'occ' | 'si' | 'ssi'
    H=Hist(); start={}; rs={}; ws={}; cstamp={}; aborted=set(); com=[]; log=[]; clock=0
    def concurrent(a,b):
        return not (a in cstamp and cstamp[a]<start[b]) and not (b in cstamp and cstamp[b]<start[a])
    for k,t,x in ops:
        clock+=1; start.setdefault(t,clock); rs.setdefault(t,set()); ws.setdefault(t,set())
        if t in aborted: continue
        if k=='r':
            if x in ws[t]: continue
            rs[t].add(x); v=H.ver.get(x,[])
            if mode!='occ': v=[w for w in v if cstamp[w]<start[t]]     # doc theo snapshot
            H.reads.append((t,x,v[-1] if v else 0))
        elif k=='w': ws[t].add(x)
        else:
            why=None; later=[u for u in com if cstamp[u]>start[t]]
            if mode=='occ':
                if any(ws[u]&rs[t] for u in later): why="read set bi ghi"
            elif any(ws[u]&ws[t] for u in later): why="ww conflict"
            if not why and mode=='ssi':
                others=[u for u in start if u not in aborted]
                E={(a,b) for a in others for b in others if a!=b and concurrent(a,b) and rs[a]&ws[b]}
                for a,p in E:
                    for p2,o in E:
                        if p2==p and t in (a,p) and o in cstamp and all(
                                o==u or u not in cstamp or cstamp[o]<cstamp[u] for u in (a,p)):
                            why="dangerous structure"
            if why: aborted.add(t); log.append(f"T{t} abort ({why})"); continue
            cstamp[t]=clock; com.append(t); log.append(f"T{t} commit")
            for y in ws[t]: H.ver.setdefault(y,[]).append(t)
    return H,com,log
```

S2PL trong mô phỏng là bản strong strict (giữ cả S và X), phát hiện deadlock bằng vòng chờ và huỷ bên vừa xin khoá. Đồ thị kiểm tra gồm ba loại cạnh ở mục 1.1.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng tầng L1: [[Database-Mastery/02-Co-Che-Chung/L1-01-Page-Buffer-Pool-Va-Duong-Di-Doc-Ghi]] · [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]] · [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định trong bài | Nguồn |
|---|---|
| Các phenomena, định nghĩa snapshot isolation, write skew | BE (bản tóm tắt), BE0 |
| 2PL và các biến thể, deadlock | W1 |
| Quy tắc T/O, Thomas write rule, recoverability, pha và điều kiện validate của OCC | CM |
| Dangerous structure, điều kiện commit, SIREAD, gộp khoá, tóm tắt, tối ưu chỉ đọc, hot standby | SSI |
| Hành vi ba mức isolation, thông báo lỗi, khuyến nghị cho `SERIALIZABLE` | PG1 |
| Mức khoá hàng, phòng deadlock | PG2 |
| Isolation level của InnoDB | M1 |
| Record, gap, next-key, insert intention lock | M2 |
| Oracle: serializable, ORA-08177, khoá hàng, ORA-00060 | O1 |
| RocksDB optimistic và pessimistic | R1, R2 |
| Bảng kết quả mục 4, 5.1, 6.3 | Chạy trực tiếp trong phiên viết bài |

- **BE** — A. Colyer, tóm tắt *A Critique of ANSI SQL Isolation Levels*: https://blog.acolyer.org/2016/02/24/a-critique-of-ansi-sql-isolation-levels/
- **BE0** — Berenson, Bernstein, Gray, Melton, O'Neil, O'Neil, trang arXiv của bài báo: https://arxiv.org/abs/cs/0701157
- **W1** — Wikipedia, *Two-phase locking*: https://en.wikipedia.org/wiki/Two-phase_locking
- **CM** — CMU 15-445, ghi chú bài *Timestamp Ordering* (Spring 2024): https://15445.courses.cs.cmu.edu/spring2024/notes/18-timestampordering.pdf
- **SSI** — PostgreSQL source, `README-SSI` (REL_16_STABLE): https://raw.githubusercontent.com/postgres/postgres/REL_16_STABLE/src/backend/storage/lmgr/README-SSI
- **PG1** — PostgreSQL, *Transaction Isolation*: https://www.postgresql.org/docs/current/transaction-iso.html
- **PG2** — PostgreSQL, *Explicit Locking*: https://www.postgresql.org/docs/current/explicit-locking.html
- **M1** — MySQL 8.4, *Transaction Isolation Levels*: https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html
- **M2** — MySQL 8.4, *InnoDB Locking*: https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html
- **O1** — Oracle Database Concepts 19c, *Data Concurrency and Consistency*: https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/data-concurrency-and-consistency.html
- **R1** — `optimistic_transaction.cc` (bản sao trong Apache NiFi MiNiFi C++): https://apache.googlesource.com/nifi-minifi-cpp/+/18f2a7b59bd0845d97d1432f8f4f7b24b27edf05/thirdparty/rocksdb/utilities/transactions/optimistic_transaction.cc
- **R2** — `pessimistic_transaction.cc` (cùng bản sao): https://apache.googlesource.com/nifi-minifi-cpp/+/18f2a7b59bd0845d97d1432f8f4f7b24b27edf05/thirdparty/rocksdb/utilities/transactions/pessimistic_transaction.cc
- **CA** — M. J. Cahill, *Serializable Isolation for Snapshot Databases*, luận án tiến sĩ, University of Sydney, 2009 (bản mở rộng của bài SIGMOD 2008): https://core.ac.uk/download/41233593.pdf
- **PA** — C. Papadimitriou, *The Serializability of Concurrent Database Updates*, JACM 1979: https://www.cs.purdue.edu/homes/bb/cs542-16Spr/SCDU-Papa-79.pdf
- **R3** — RocksDB, `include/rocksdb/utilities/transaction.h` (nhánh main): https://raw.githubusercontent.com/facebook/rocksdb/main/include/rocksdb/utilities/transaction.h
- Trích theo tên, không mở trong phiên này: Kung và Robinson, *On Optimistic Methods for Concurrency Control*, 1981; Bernstein, Hadzilacos, Goodman, *Concurrency Control and Recovery in Database Systems*.

> Lưu ý trung thực: (1) Trình mô phỏng do tôi viết và rút gọn: một mục dữ liệu mỗi lần, không có predicate, không mất điện, SSI chỉ xét cấu trúc tại lúc commit; hành vi PostgreSQL khớp ở bốn lịch đã thử, không phải bằng chứng cho mọi lịch. (2) Toàn văn bài báo Berenson không được mở; chỉ mở trang arXiv và một bản tóm tắt. (3) Phần RocksDB dựa trên mã **cũ**, có thể khác bản hiện hành. (4) Phần Oracle và RocksDB chưa chạy; InnoDB chỉ chạy lịch A, B và `data_locks` trên MySQL 8.0.46. (5) Điểm ◇ còn lại: write skew ở Oracle `SERIALIZABLE` (suy luận từ cơ chế). (6) Chứng minh 2PL ở mục 2.1 là lập luận chuẩn trong sách, tôi trình bày lại.

---

## Phụ lục: phần còn lại của `cc.py`

File chạy được là ba khối ghép theo thứ tự: **khối 1** dưới đây, rồi hàm `snapshot_family` ở phụ lục phía trên, rồi **khối 2**.

### Khối 1: lịch, đồ thị, S2PL, T/O

```python
import itertools

def parse(s):
    out=[]
    for t in s.split():
        k,rest=t[0],t[1:]
        if k=='c': out.append(('c',int(rest),None))
        else: n,x=rest.split('('); out.append((k,int(n),x[:-1]))
    return out

class Hist:
    def __init__(s): s.reads=[]; s.ver={}            # ver[x] = thu tu nguoi ghi
    def graph(s,committed):
        E=set()
        for x,ws in s.ver.items():
            ws=[w for w in ws if w in committed]
            for a,b in zip(ws,ws[1:]): E.add((a,b,'ww',x))
        for t,x,src in s.reads:
            if t not in committed: continue
            ws=[w for w in s.ver.get(x,[]) if w in committed]
            if src!=0 and src!=t and src in committed: E.add((src,t,'wr',x))
            nxt = ws[0] if src==0 and ws else (ws[ws.index(src)+1] if src in ws and ws.index(src)+1<len(ws) else None)
            if nxt and nxt!=t: E.add((t,nxt,'rw',x))
        return E

def cycle(E):
    adj={}
    for a,b,*_ in E: adj.setdefault(a,set()).add(b)
    def reach(a,goal,seen):
        for b in adj.get(a,()):
            if b==goal: return True
            if b not in seen:
                seen.add(b)
                if reach(b,goal,seen): return True
        return False
    return any(reach(a,a,set()) for a in adj)

def s2pl(ops):
    H=Hist(); S={}; X={}; blocked={}; waits={}; done=set(); com=[]; log=[]
    def holders(x,t,mode):
        h=set()
        if x in X and X[x]!=t: h.add(X[x])
        if mode=='w': h|=S.get(x,set())-{t}
        return h
    def release(t):
        for x in list(X):
            if X[x]==t: del X[x]
        for v in S.values(): v.discard(t)
    def abort(t,why):
        done.add(t); release(t); blocked.pop(t,None); waits.pop(t,None); log.append(f"T{t} abort ({why})")
        for x in H.ver: H.ver[x]=[w for w in H.ver[x] if w!=t]
    def wouldloop(t,h):
        seen=set(); st=list(h)
        while st:
            u=st.pop()
            if u==t: return True
            if u in seen: continue
            seen.add(u); st+=list(waits.get(u,()))
        return False
    def run(op):
        k,t,x=op
        if t in done: return
        if k=='c': done.add(t); com.append(t); release(t); log.append(f"T{t} commit"); return
        h=holders(x,t,k)
        if h:
            if wouldloop(t,h): abort(t,"deadlock"); return
            waits[t]=h; blocked[t]=[op]; log.append(f"T{t} cho {k}({x}) vi T{','.join(map(str,h))}"); return
        if k=='r':
            S.setdefault(x,set()).add(t); v=H.ver.get(x,[]); H.reads.append((t,x,v[-1] if v else 0))
        else:
            X[x]=t; H.ver.setdefault(x,[]); H.ver[x]=[w for w in H.ver[x] if w!=t]+[t]
    def pump(op):
        if op[1] in blocked: blocked[op[1]].append(op)
        else: run(op)
    for op in ops:
        pump(op)
        again=True
        while again:
            again=False
            for t in list(blocked):
                k,_,x=blocked[t][0]
                if not holders(x,t,k):
                    pend=blocked.pop(t); waits.pop(t,None)
                    for o in pend: pump(o)
                    again=True; break
    return H,com,log

def to(ops):
    H=Hist(); ts={}; R={}; W={}; done=set(); com=[]; log=[]
    for k,t,x in ops:
        ts.setdefault(t,len(ts)+1)
        if t in done: continue
        if k=='c': done.add(t); com.append(t); log.append(f"T{t} commit"); continue
        bad = ts[t]<W.get(x,0) if k=='r' else (ts[t]<R.get(x,0) or ts[t]<W.get(x,0))
        if bad:
            done.add(t); log.append(f"T{t} abort ({k}({x}) den muon so voi timestamp)")
            for y in H.ver: H.ver[y]=[w for w in H.ver[y] if w!=t]
            continue
        if k=='r':
            R[x]=max(R.get(x,0),ts[t]); v=H.ver.get(x,[]); H.reads.append((t,x,v[-1] if v else 0))
        else:
            W[x]=ts[t]; H.ver.setdefault(x,[]).append(t)
    return H,com,log
```

### Khối 2: bốn lịch và thống kê

```python
import random
ALG=[("S2PL",s2pl),("T/O",to),("OCC",lambda o:snapshot_family(o,'occ')),
     ("SI",lambda o:snapshot_family(o,'si')),("SSI",lambda o:snapshot_family(o,'ssi'))]
SCHED=[("A lost update","r1(x) r2(x) w1(x) w2(x) c1 c2"),
       ("B write skew","r1(x) r1(y) r2(x) r2(y) w1(x) w2(y) c1 c2"),
       ("C doc roi bi ghi de","r1(x) w2(x) c2 w1(y) c1"),
       ("D doc muon","r1(y) w2(x) c2 r1(x) c1")]
for name,s in SCHED:
    print(f"== {name}: {s}")
    for an,f in ALG:
        H,com,log=f(parse(s)); E=H.graph(set(com))
        print(f"  {an:5s} committed={sorted(com)} serializable={'KHONG' if cycle(E) else 'co'} | "+"; ".join(log))
def interleave(a,b):
    n=len(a)+len(b)
    for pos in itertools.combinations(range(n),len(a)):
        ia,ib=iter(a),iter(b); yield [next(ia) if i in pos else next(ib) for i in range(n)]
rng=random.Random(1); tot={an:[0,0] for an,_ in ALG}; cnt=0; unrec=0
for trial in range(400):
    def tx(t):
        a,b=rng.sample('xyz',2); w=rng.choice('xyz')
        return [('r',t,a),('r',t,b),('w',t,w),('c',t,None)]
    a,b=tx(1),tx(2)
    for sch in interleave(a,b):
        cnt+=1
        for an,f in ALG:
            H,com,_=f(sch); tot[an][0]+=2-len(com); tot[an][1]+=cycle(H.graph(set(com)))
        H,com,_=to(sch); pos={o[1]:i for i,o in enumerate(sch) if o[0]=='c'}
        cpos=lambda t: pos[t] if t in com else 10**9
        unrec+=any(src and src!=t and t in com and cpos(src)>cpos(t) for t,x,src in H.reads)
for an,_ in ALG: print(f"{an:5s} abort {100*tot[an][0]/(2*cnt):5.2f}%  khong serializable {100*tot[an][1]/cnt:5.2f}%")
print(f"{cnt} lich; T/O khong recoverable {100*unrec/cnt:.2f}%")
```

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding|L1-10 Partitioning và sharding]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-13-Engine-Thuc-Thi-Truy-Van|L1-13 Engine thực thi truy vấn]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch, MVCC và khoá|Giao dịch, MVCC và khoá]]:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap|REL-PG-37 Lock manager và tranh chấp: fast path, LWLock, subtransaction SLRU, multixact]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
