---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, distributed-sql, spanner, truetime, external-consistency, paxos, commit-wait, stale-read, interleaving, learning]
aliases: [Spanner internals, TrueTime, commit wait, external consistency, strict serializability, Spanner interleave]
---

# DSQL-02 — Spanner: TrueTime, commit wait và external consistency

> **Bài này dành cho ai?** Bạn đã đọc [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]] (range, nhóm đồng thuận, 2PC trên đồng thuận, MVCC theo timestamp) và muốn hiểu lời giải "gốc" cho câu hỏi khó nhất của họ này: **lấy timestamp ở đâu để thứ tự timestamp khớp thứ tự thời gian thật**, khi không có máy nào làm trọng tài.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Distributed SQL. Spanner là hệ mà CockroachDB, TiDB và YugabyteDB đều lấy làm điểm tham chiếu, kể cả khi chọn đi đường khác.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `TT.now()` trả về gì, và vì sao trả về một **khoảng** lại hữu ích hơn một con số?
> 2. Commit wait chờ cái gì, chờ bao lâu, và điều gì hỏng nếu bỏ nó?
> 3. External consistency khác serializable và linearizable ở điểm nào? Cho được một lịch chạy serializable mà **không** external consistent.
> 4. Vì sao một giao dịch 2PC đang ở trạng thái prepared có thể làm **lệnh đọc ở replica** đứng lại?
> 5. Strong read, bounded staleness, exact staleness khác nhau thế nào về đường đi và độ trễ?
> 6. Interleaving đổi được gì, và vì sao nó là quyết định khó đảo ngược?

> [!summary] TL;DR (8 dòng)
> 1. **TrueTime** không cho biết "bây giờ là mấy giờ" mà cho biết "bây giờ chắc chắn nằm trong `[earliest, latest]`". Độ bất định ε được **đo và công bố**, không phải giả định.
> 2. Giao dịch ghi lấy commit timestamp `s ≥ TT.now().latest`, rồi **chờ tới khi `TT.after(s)` đúng** mới nhả khoá và trả lời. Đó là *commit wait*, kỳ vọng ít nhất 2ε.
> 3. Nhờ vậy: T1 trả lời xong trước khi T2 xin commit ⇒ `s1 < s2`, **không cần hai máy trao đổi**. Đây là *external consistency* (strict serializability).
> 4. Mỗi split là một **nhóm Paxos**; leader giữ lease 10 giây, giữ lock table, làm two-phase locking với **wound-wait**.
> 5. Giao dịch nhiều split dùng **2PC giữa các leader**; commit timestamp phải ≥ mọi prepare timestamp.
> 6. Replica chỉ được trả lời đọc tại `t ≤ t_safe`. Giao dịch đang prepared **ghim** `t_safe` lại.
> 7. Giao dịch chỉ-đọc **không khoá**: strong read có thể cần một khứ hồi tới leader; stale read từ khoảng 10–15 giây trở lên thì replica gần nhất tự trả.
> 8. Cái giá của đồng hồ: một **sàn độ trễ ghi cỡ 2ε** và sự phụ thuộc vào hạ tầng giờ (GPS + đồng hồ nguyên tử) mà bạn không tự dựng được.

---

## 0. Ẩn dụ: công chứng viên có đồng hồ biết mình sai bao nhiêu

Hai phòng công chứng ở hai thành phố đóng dấu giờ lên hợp đồng. Đồng hồ mỗi nơi có thể lệch. Quy ước của họ: mỗi đồng hồ ghi kèm **sai số tối đa** ("bây giờ là 10:00:00 ± 4 ms"). Khi đóng dấu, công chứng viên lấy **cận trên** (10:00:00.004) làm giờ ghi trên hợp đồng, rồi **giữ hợp đồng lại** cho tới khi đồng hồ của mình, kể cả trừ đi sai số, cũng đã qua giờ đó. Chỉ khi ấy mới trao cho khách.

Hệ quả: nếu khách A đã cầm hợp đồng ra khỏi phòng trước khi khách B bước vào phòng công chứng ở thành phố kia, dấu giờ của B chắc chắn lớn hơn của A. Không ai phải gọi điện cho ai.

| Trong ẩn dụ | Trong Spanner |
|---|---|
| "10:00:00 ± 4 ms" | `TT.now() = [earliest, latest]`, ε = nửa độ rộng |
| Lấy cận trên làm dấu giờ | *Start rule*: `s ≥ TT.now().latest` |
| Giữ hợp đồng tới khi chắc chắn đã qua giờ ghi | *Commit wait*: chờ `TT.after(s)` |
| Trao hợp đồng | Nhả khoá, trả lời client, dữ liệu hiện ra |
| Đồng hồ càng chính xác, khách chờ càng ít | ε nhỏ ⇒ commit wait ngắn |

---

## 1. Spanner hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Spanner là **dịch vụ quản lý độc quyền** của Google Cloud: không có binary tự cài, không có giấy phép phần mềm để chọn; không có số phiên bản. Bài này dựa trên bài báo OSDI 2012 [S1] cho cơ chế gốc và tài liệu Cloud Spanner hiện hành [S2]–[S7] cho hành vi ngày nay. Chỗ hai nguồn dùng thuật ngữ khác nhau sẽ ghi cả hai (bài báo: *tablet*, *directory*; tài liệu: *split*).
> - Tài liệu hiện hành liệt kê **hai mức cô lập**: *serializable* (mặc định, cho external consistency) và *repeatable read* (cài đặt như snapshot isolation, mặc định dùng optimistic concurrency, cho phép write skew). [S7] Trang tôi đọc không ghi repeatable read ra mắt khi nào hay đang ở giai đoạn nào.
> - Một số tính năng (ví dụ *locality group*) chỉ có ở edition Enterprise và Enterprise Plus. [S5]

---

## 2. TrueTime: đồng hồ biết mình sai bao nhiêu

### 2.1 API

| Lời gọi | Trả về |
|---|---|
| `TT.now()` | Khoảng `[earliest, latest]` **bảo đảm chứa** thời gian tuyệt đối tại lúc gọi |
| `TT.after(t)` | Đúng nếu `t` **chắc chắn đã qua** |
| `TT.before(t)` | Đúng nếu `t` **chắc chắn chưa tới** |

ε là nửa độ rộng của khoảng. [S1]

### 2.2 ε đến từ đâu

- Mỗi datacenter có các **time master**: loại gắn ăng-ten GPS và loại dùng đồng hồ nguyên tử (bài báo gọi là *Armageddon master*). Hai loại có kiểu hỏng khác nhau nên bù cho nhau. [S1]
- Mỗi máy chạy một daemon, cứ **30 giây** hỏi nhiều master một lần và dùng một biến thể của thuật toán Marzullo để loại master nói sai. [S1]
- Giữa hai lần đồng bộ, daemon tăng dần ε theo giới hạn trôi tệ nhất của đồng hồ cục bộ là **200 µs mỗi giây**. 30 giây × 200 µs/s = 6 ms, cộng khoảng 1 ms trễ liên lạc với master. Vì thế ε có dạng **răng cưa từ khoảng 1 tới 7 ms**, trung bình khoảng 4 ms trong số liệu của bài báo. [S1]
- Máy nào có tần số trôi vượt giới hạn thì bị loại khỏi cụm. [S1]

Điểm khác biệt về triết lý so với NTP: NTP cho một ước lượng tốt nhất và không cam kết sai số; TrueTime cho một **cận có cam kết**, và phần còn lại của hệ thống được chứng minh đúng *dựa trên cận đó*.

### 2.3 Commit wait

![[Database-Mastery/assets/dbm-dsql-02-truetime-commit-wait.svg]]

Hai quy tắc [S1]:

1. **Start rule.** Leader điều phối chọn commit timestamp `s` không nhỏ hơn `TT.now().latest`, tính **sau khi** yêu cầu commit tới nơi.
2. **Commit wait.** Leader không cho bất kỳ ai thấy dữ liệu đã commit tại `s` cho tới khi `TT.after(s)` đúng.

Chứng minh rút gọn. Gọi `e1_commit` là sự kiện T1 hoàn tất, `e2_start` là sự kiện T2 xin commit, và giả sử `e1_commit` xảy ra trước `e2_start` trong thời gian thật:

```
s1  <  t_abs(e1_commit)        do commit wait (s1 đã chắc chắn là quá khứ lúc T1 hoàn tất)
       t_abs(e1_commit) < t_abs(e2_start)      giả thiết
       t_abs(e2_start) ≤ s2    do start rule (s2 ≥ latest ≥ thời gian thật lúc đó)
⇒ s1 < s2
```

Thời gian chờ kỳ vọng ít nhất 2ε: lúc chọn `s` thì `s` có thể đi trước thời gian thật tới 2ε trong trường hợp xấu. [S1] Trong thực nghiệm một replica của bài báo, commit wait khoảng 5 ms còn Paxos khoảng 9 ms. [S1] Tài liệu hiện hành nói commit wait "thường vài mili-giây" và **chồng lên** thời gian nhân bản nên chi phí thêm là nhỏ. [S2][S3]

---

## 3. External consistency so với serializable và linearizable

| Thuộc tính | Áp dụng cho | Bảo đảm |
|---|---|---|
| **Serializable** | Giao dịch nhiều đối tượng | Kết quả tương đương **một** thứ tự tuần tự nào đó. Thứ tự đó **không buộc** khớp thời gian thật. |
| **Linearizable** | Một thao tác trên một đối tượng | Thao tác có hiệu lực tại một điểm giữa lúc gọi và lúc trả lời; thứ tự khớp thời gian thật. Không nói gì về giao dịch nhiều đối tượng. |
| **External consistency** | Giao dịch nhiều đối tượng | Serializable **và** nếu T1 commit xong trước khi T2 bắt đầu commit thì T1 đứng trước T2 trong thứ tự tuần tự. |

Tài liệu Spanner xếp serializability và linearizability đều **yếu hơn** external consistency, và coi linearizability là trường hợp riêng cho thao tác đơn trên một đối tượng. [S3] Trong sách vở, external consistency thường được gọi là *strict serializability* ◇.

**Một lịch chạy serializable nhưng không external consistent.** Hai bảng nằm ở hai split, hai máy khác nhau:

1. T1 ghi `orders` (đơn hàng mới) tại máy A, nhận timestamp 105 theo đồng hồ của A, commit, trả lời client.
2. Client thấy OK rồi mới gửi T2: ghi `notifications` ("đơn đã tạo") tại máy B. Đồng hồ B chậm hơn nên T2 nhận timestamp 100.
3. Một giao dịch đọc T3 đọc cả hai bảng tại snapshot 102: **thấy thông báo mà không thấy đơn hàng**.

Thứ tự tuần tự T2 → T3 → T1 hoàn toàn hợp lệ theo định nghĩa serializable. Nhưng nó mâu thuẫn với điều client đã quan sát (T1 xong rồi mới có T2). Hiện tượng này còn gọi là *causal reverse*. Commit wait loại nó: T1 chỉ trả lời khi 105 đã là quá khứ ở mọi máy, nên B không thể cấp cho T2 một timestamp nhỏ hơn 105.

So với PostgreSQL một node: mọi giao dịch đi qua cùng một tiến trình và cùng một WAL, nên "commit xong trước" tự động kéo theo "được nhìn thấy trước" ◇. Thuộc tính mà Spanner tốn TrueTime để có được là thứ một node cho không; khó là ở chỗ giữ nó khi **không có điểm chung nào** giữa hai giao dịch.

---

## 4. Bên dưới: nhóm Paxos, khoá và 2PC

### 4.1 Một split là một nhóm Paxos

- Dữ liệu sắp theo khoá chính và cắt thành các **split** theo kích thước và theo tải. [S5] Mỗi split được nhân bản qua Paxos; cần đa số replica có quyền bỏ phiếu để bầu leader. [S2]
- Trong bài báo: mỗi spanserver phục vụ 100 tới 1000 tablet, mỗi tablet một máy trạng thái Paxos; lệnh ghi được log hai lần (log của tablet và log của Paxos); *directory* (tập key chung tiền tố) là đơn vị đặt chỗ và di chuyển. [S1]
- **Leader lease** mặc định 10 giây. Bất biến: các khoảng lease của các leader kế tiếp trong một nhóm **không chồng nhau**; leader muốn thoái vị phải chờ `TT.after(s_max)` với `s_max` là timestamp lớn nhất nó từng dùng. [S1] Đây là chỗ thứ hai TrueTime tham gia tính đúng, ngoài commit wait.
- Ba loại replica trong cấu hình hiện hành [S4]:

| Loại | Bỏ phiếu | Làm leader | Phục vụ đọc |
|---|---|---|---|
| Read-write | Có | Có | Có |
| Read-only | Không | Không | Có |
| Witness | Có | Không | Không (không giữ bản dữ liệu đầy đủ) |

Cấu hình regional có đúng ba replica read-write ở ba zone. [S4] Read-only replica không bỏ phiếu nên vị trí của nó không cộng vào độ trễ ghi. [S4]

### 4.2 Giao dịch đọc-ghi

Ở mức serializable, leader của split giữ **lock table** và làm two-phase locking; deadlock được tránh bằng **wound-wait**: giao dịch già hơn gặp khoá của giao dịch trẻ hơn thì "làm bị thương" (buộc huỷ) giao dịch trẻ; giao dịch trẻ gặp khoá của giao dịch già thì chờ. [S1][S2] Lệnh ghi được client đệm lại tới lúc commit. [S1]

**Ghi một split** [S2]: (1) định tuyến tới leader; (2) lấy khoá ghi; (3) leader gán commit timestamp TrueTime lớn hơn mọi giao dịch đã commit trước đó trên dữ liệu ấy; (4) gửi thay đổi kèm timestamp tới replica, đa số ghi xong thì bền; (5) commit wait, chạy chồng lên bước 4; (6) trả lời client; (7) apply và nhả khoá.

**Ghi nhiều split (2PC)** [S1][S2]:

1. Mỗi split bị chạm là một *participant*; một trong số đó làm *coordinator*.
2. **Prepare.** Mỗi participant (trừ coordinator) lấy khoá ghi, chọn một **prepare timestamp** lớn hơn mọi timestamp nó từng cấp, và ghi bản ghi prepare qua Paxos của nó.
3. Coordinator bỏ qua pha prepare cho chính nó; sau khi nghe đủ, nó chọn commit timestamp `s` thoả ba điều kiện: `s ≥` mọi prepare timestamp, `s > TT.now().latest` tại lúc nhận yêu cầu commit, và `s >` mọi timestamp nó đã cấp. Nó ghi bản ghi commit qua Paxos.
4. Coordinator làm commit wait rồi trả lời client, đồng thời báo kết quả cho các participant; mỗi participant ghi kết quả qua Paxos của mình, apply tại **cùng timestamp `s`** và nhả khoá.

Vì 2PC đặt trên Paxos nên coordinator chết không làm treo vĩnh viễn như 2PC cổ điển: trạng thái prepare và commit đều nằm trong log đã nhân bản, leader mới đọc lại và đi tiếp.

Số đo trong bài báo: 2PC trung bình 17,0 ms với 1 participant, 42,7 ms với 50, 150,5 ms với 200. [S1]

---

## 5. Đọc: safe time, strong read, stale read

![[Database-Mastery/assets/dbm-dsql-02-ba-duong-doc-ghi.svg]]

### 5.1 Khi nào một replica được trả lời

Replica có thể phục vụ đọc tại timestamp `t` khi `t ≤ t_safe`, với [S1]:

```
t_safe = min( t_Paxos_safe , t_TM_safe )

t_Paxos_safe = timestamp của lệnh ghi Paxos cao nhất đã apply
t_TM_safe    = +∞ nếu không có giao dịch nào đang prepared tại replica này
             = (prepare timestamp nhỏ nhất của các giao dịch đang prepared) − 1
```

Hai hệ quả đáng nhớ:

- **Replica nhàn rỗi.** Nếu không có ghi mới, `t_Paxos_safe` đứng yên và replica không trả lời được đọc "mới". Leader vì thế định kỳ cam kết một mốc "sẽ không cấp timestamp nào dưới đây nữa": bài báo nêu mặc định 8 giây [S1]; tài liệu hiện hành nói leader cập nhật mốc an toàn cho replica khoảng mỗi 10 giây. [S2]
- **Giao dịch prepared ghim `t_safe`.** Replica không biết giao dịch đang prepared sẽ commit tại timestamp nào (chỉ biết ≥ prepare timestamp), nên không dám trả lời đọc tại `t` lớn hơn mốc đó. Xem vấn đề 7.3.

### 5.2 Ba kiểu timestamp bound [S6]

| Kiểu | Đọc tại | Dùng trong giao dịch chỉ-đọc nhiều lệnh | Đường đi |
|---|---|---|---|
| **Strong** (mặc định) | Dữ liệu mới nhất | Có | Replica nào cũng nhận, nhưng replica chưa đủ mới phải hỏi leader rồi chờ apply [S2] |
| **Bounded staleness** | Hệ thống tự chọn timestamp mới nhất trong giới hạn cho phép sao cho replica gần nhất trả được mà không chặn | Không, chỉ single-use | Replica gần nhất |
| **Exact staleness** | Đúng timestamp bạn nêu | Có | Replica gần nhất nếu đủ cũ |

Giao dịch chỉ-đọc **không lấy khoá** và không chặn ghi. [S2][S3] Với strong read nhiều split, tầng API chọn một timestamp TrueTime hiện tại và gửi cùng timestamp đó tới replica của từng split, để mọi split trả cùng một snapshot. [S2] Bài báo mô tả lựa chọn đơn giản là `s_read = TT.now().latest`, chấp nhận có thể phải chờ `t_safe` đuổi kịp. [S1]

Khuyến nghị về độ cũ: tối thiểu khoảng 10 giây mới có lợi [S6]; tài liệu về replication nói từ khoảng 15 giây thì read-only replica thường không cần liên lạc leader. [S4] Ví dụ của tài liệu: strong read từ `us-east1` tới một cấu hình có leader ở châu Âu mất khoảng 100 ms vì khứ hồi tới vùng leader; stale read đủ cũ thì tránh được. [S4]

Phiên bản cũ được giữ theo `version_retention_period`, mặc định 1 giờ, tối đa 1 tuần; đọc ở timestamp cũ hơn sẽ lỗi `FAILED_PRECONDITION`. [S6]

---

## 6. Interleaving: đặt hàng con cạnh hàng cha

```sql
CREATE TABLE Customers (CustomerId INT64 NOT NULL, Name STRING(MAX)) PRIMARY KEY (CustomerId);
CREATE TABLE Orders (CustomerId INT64 NOT NULL, OrderId INT64 NOT NULL, Total NUMERIC)
  PRIMARY KEY (CustomerId, OrderId),
  INTERLEAVE IN PARENT Customers ON DELETE CASCADE;
```

Thứ tự vật lý sau khi interleave:

```
Customers(1)
  Orders(1, 1001)
  Orders(1, 1002)
Customers(2)
  Orders(2, 1003)
───────────── ranh giới split có thể đặt giữa hai khách hàng
Customers(3)
  Orders(3, 1004)
```

- Hàng con nằm **xen ngay sau** hàng cha có cùng tiền tố khoá. Khoá chính của bảng con bắt buộc bắt đầu bằng các cột khoá của bảng cha (cùng tên, kiểu, thứ tự sắp, nullability). [S5]
- Cây interleave sâu tối đa **7 tầng** (một bảng gốc và sáu tầng con). [S5]
- `ON DELETE CASCADE` xoá con theo cha; với `NO ACTION` phải xoá con trước. Hàng cha phải tồn tại trước hoặc được chèn trong cùng giao dịch. [S5]
- Có biến thể `INTERLEAVE IN` (không `PARENT`): chỉ đặt cạnh nhau, **không ràng buộc** sự tồn tại của hàng cha. [S5]
- Interleave **không gỡ được**: muốn bỏ phải tạo lại bảng và chuyển dữ liệu. [S5]
- Foreign key thì không đặt hàng cạnh nhau; tài liệu khuyên với mỗi quan hệ cha-con chỉ chọn một trong hai. [S5]

Giá trị của interleave theo ngôn ngữ của DSQL-01: giao dịch "một khách hàng và các đơn của họ" có xác suất cao nằm gọn trong **một split**, tức một nhóm Paxos, tức **không cần 2PC**. Đây là cách người thiết kế schema mua lại đường tắt một nhóm đồng thuận.

---

## 7. Những vấn đề hóc búa

### 7.1 Sàn độ trễ ghi do đồng hồ, và chuyện gì xảy ra khi ε phình

- **Hiện tượng.** Ghi một hàng trong một vùng mất vài mili-giây chứ không dưới một mili-giây; thỉnh thoảng cả cụm ghi chậm đồng loạt.
- **Nguyên nhân.** Commit wait ≥ 2ε là chi phí cố định của mọi giao dịch ghi (mục 2.3). ε không phải hằng số: nó phụ thuộc lần đồng bộ gần nhất với time master.
- **Hệ thống làm gì.** Cho commit wait chạy chồng lên nhân bản Paxos. Khi nhân bản (thường vài mili-giây trở lên) dài hơn 2ε thì commit wait gần như miễn phí. [S2][S3]
- **Giới hạn còn lại.** Nếu ε lớn lên (time master không tới được), hệ thống **chậm lại để chờ hết độ bất định** chứ không trả kết quả sai ◇ (ý này nằm ở phần mở đầu bài báo [S1]; tôi không trích lại nguyên văn trong đợt này). Tính đúng được giữ, cái trả giá là độ trễ.
- **Đo.** So độ trễ commit của giao dịch một split trong một vùng với thời gian khứ hồi giữa các zone: phần dư không giải thích được bằng mạng và đĩa là commit wait.
- **Thực tế.** Bạn không điều chỉnh được ε. Thứ điều chỉnh được là số giao dịch: gom nhiều thay đổi vào một commit để trả commit wait một lần.

### 7.2 Nhầm "serializable" với "không bao giờ thấy thứ tự ngược"

- **Hiện tượng.** Trên hệ chỉ cam kết serializable, một màn hình đọc hai bảng thấy thông báo mà chưa thấy đơn hàng (ví dụ mục 3), dù service A chỉ gọi service B sau khi đã commit.
- **Nguyên nhân.** Serializable cho phép chọn *bất kỳ* thứ tự tuần tự nào. Hai giao dịch không chạm key chung thì không có gì trong dữ liệu buộc thứ tự của chúng.
- **Spanner xử lý.** Commit wait buộc thứ tự timestamp khớp thứ tự thời gian thật cho **mọi** cặp giao dịch, kể cả không chạm key chung. [S1][S3]
- **Giới hạn còn lại.** Bảo đảm chỉ nói về giao dịch đọc-ghi và strong read. Stale read **cố ý** nhìn quá khứ; và mức repeatable read cho phép write skew. [S7]
- **Thực tế.** Khi so sánh các hệ, hỏi đúng câu: "hai giao dịch không chạm key chung, cái sau bắt đầu sau khi cái trước đã trả lời, có bảo đảm thứ tự không?"

### 7.3 Giao dịch prepared chặn lệnh đọc ở replica

- **Hiện tượng.** Một lô ghi lớn chạm nhiều split chạy chậm; cùng lúc đó các lệnh strong read vào những split ấy tăng độ trễ, kể cả đọc những hàng không liên quan.
- **Nguyên nhân.** `t_TM_safe` = prepare timestamp nhỏ nhất − 1 (mục 5.1). Chừng nào giao dịch còn prepared, `t_safe` của replica không vượt qua mốc đó, nên mọi lệnh đọc tại `t` lớn hơn phải chờ. [S1]
- **Giới hạn.** Mốc này tính theo cả nhóm Paxos chứ không theo từng hàng trong mô tả của bài báo [S1]; tôi không tìm thấy trong tài liệu hiện hành mô tả về mức mịn hơn, nên coi đây là hành vi cần đo trên hệ thật.
- **Thực tế.** Giữ số participant của 2PC nhỏ (interleave, khoá chung tiền tố); chia lô ghi lớn thành nhiều giao dịch nhỏ; với đọc không cần mới nhất, dùng stale read để `t` nằm dưới mốc bị ghim.

### 7.4 Strong read ở xa leader

- **Hiện tượng.** Đặt read-only replica ở châu Á để phục vụ người dùng châu Á, nhưng độ trễ đọc vẫn cỡ 100 ms.
- **Nguyên nhân.** Strong read ở replica không phải leader cần biết mình đã apply đủ chưa, tức một khứ hồi tới leader ở vùng khác (hình mục 5, đường B). [S2][S4]
- **Xử lý.** Dùng stale read với độ cũ ≥ 10–15 giây cho các màn hình chịu được [S4][S6]; hoặc chuyển vùng leader về gần nơi cần đọc mới nhất. Lưu ý bounded staleness chỉ dùng được cho **một lệnh** (single-use), giao dịch chỉ-đọc nhiều lệnh phải dùng strong hoặc exact staleness. [S6]

### 7.5 Wound-wait và giao dịch đọc-ghi dài

- **Hiện tượng.** Một giao dịch dài đọc nhiều hàng rồi ghi; nó liên tục bị huỷ và thử lại, hoặc nó liên tục làm giao dịch khác bị huỷ.
- **Nguyên nhân.** Ở mức serializable, đọc trong giao dịch đọc-ghi lấy **khoá đọc**; ghi gặp khoá đọc thì xung đột. Wound-wait ưu tiên giao dịch già: giao dịch trẻ giữ khoá bị huỷ. [S1][S2] Tài liệu thừa nhận serializable có thể huỷ nhiều giao dịch khi tranh chấp đọc-ghi cao. [S7]
- **Xử lý.** Đọc không cần khoá thì đưa ra giao dịch chỉ-đọc riêng; giao dịch đọc-ghi chỉ đọc đúng những hàng sẽ sửa; hoặc cân nhắc mức repeatable read (đọc không khoá, kiểm tra xung đột ghi lúc commit) và **chấp nhận write skew** ở những chỗ nghiệp vụ cho phép. [S7]

### 7.6 Khoá đơn điệu và interleave quá lớn

- **Hiện tượng.** Bảng có khoá chính bắt đầu bằng timestamp hoặc số tăng dần: mọi `INSERT` dồn về một máy. Hoặc: một khách hàng có hàng triệu đơn interleave bên dưới và mọi thao tác trên khách hàng đó chậm.
- **Nguyên nhân.** Chia theo khoảng khoá (xem DSQL-01): key mới luôn ở cuối. [S5] Với interleave, toàn bộ cây con của một hàng gốc có xu hướng nằm cùng split; tài liệu nói khi cây của một hàng gốc vượt giới hạn kích thước split hoặc thành hotspot, Spanner sẽ **cố** tách hàng nóng đó cùng các con của nó, và tách theo tải dừng lại khi split chỉ còn một hàng không có con interleave. [S5]
- **Xử lý.** Khoá: băm một cột vào đầu khoá, đổi thứ tự cột, dùng UUID v4 (không dùng v1 vì timestamp nằm ở các bit cao), hoặc đảo bit giá trị tuần tự. [S5] Interleave: chỉ interleave khi kích thước cây con của một hàng gốc **có chặn trên** theo nghiệp vụ.

---

## 8. Lab tự chạy

> [!warning] Chưa chạy
> Spanner là dịch vụ đám mây; tôi **không** tạo instance hay chạy emulator trong đợt này. Mọi kết quả dưới đây là **kỳ vọng theo tài liệu**. Cú pháp DDL ở mục 6 theo mô tả của trang schema [S5]; các bước lab là gợi ý cách quan sát, bạn cần đối chiếu cú pháp client library của ngôn ngữ mình dùng.

1. **Thấy commit wait.** Tạo instance regional nhỏ nhất, chạy 1000 giao dịch ghi một hàng tuần tự từ một VM cùng vùng, ghi lại p50. Kỳ vọng: vài mili-giây, không xuống dưới một mili-giây dù hàng rất nhỏ. [S2]
2. **Thấy 2PC.** Ghi hai hàng có khoá cách xa nhau trong bảng đã lớn (đã có nhiều split) trong một giao dịch, so với hai hàng cạnh nhau. Kỳ vọng: trường hợp đầu chậm hơn "vài mili-giây". [S2]
3. **Thấy strong so với stale.** Trên cấu hình multi-region, từ một VM ở vùng không phải leader, đọc một hàng theo strong rồi theo exact staleness 15 giây. Kỳ vọng: chênh nhau xấp xỉ một khứ hồi tới vùng leader. [S4]
4. **Thấy interleave.** Chèn một khách hàng và 10 đơn trong một giao dịch, với và không có `INTERLEAVE IN PARENT`, trên bảng đã đủ lớn để có nhiều split. Kỳ vọng: bản interleave có độ trễ ổn định hơn vì ít khi thành giao dịch nhiều split.

---

## 9. Hiểu lầm thường gặp

> [!question]- "TrueTime là đồng hồ chính xác tuyệt đối?"
> Không. Nó là đồng hồ **thành thật về sai số**. Hệ thống đúng vì nó chờ hết sai số đã công bố, không phải vì sai số bằng 0. [S1]

> [!question]- "Commit wait cộng thẳng vài mili-giây vào mọi lệnh ghi?"
> Nó chạy song song với nhân bản Paxos. Chỉ phần 2ε **vượt quá** thời gian nhân bản mới là chi phí thêm. [S2][S3]

> [!question]- "External consistency chỉ là tên tiếp thị của serializable?"
> Không. Serializable không ràng buộc thứ tự theo thời gian thật; external consistency có. Ví dụ ở mục 3 là một lịch chạy phân biệt hai thứ.

> [!question]- "Đọc từ replica là đọc dữ liệu cũ?"
> Strong read từ replica vẫn trả dữ liệu mới nhất, vì replica chờ apply đủ trước khi trả; cái giá là có thể tốn một khứ hồi tới leader. Chỉ stale read mới cố ý cũ. [S2]

> [!question]- "Giao dịch chỉ-đọc cũng có thể bị huỷ vì xung đột khoá?"
> Giao dịch chỉ-đọc không lấy khoá. Thứ có thể xảy ra là nó phải **chờ** `t_safe`, hoặc lỗi vì timestamp cũ hơn thời hạn giữ phiên bản. [S2][S6]

> [!question]- "Interleave là foreign key nhanh hơn?"
> Interleave là quyết định về **vị trí vật lý** (và kèm ràng buộc cha-con). Foreign key là ràng buộc logic, không đặt hàng cạnh nhau. [S5]

---

## 10. Tự kiểm tra

> [!question]- Câu 1. ε hiện là 3 ms. Một giao dịch chọn `s` tại thời gian thật `t0`. Commit wait kết thúc khi nào, thông thường và trong trường hợp xấu nhất?
> Thông thường (độ lệch của đồng hồ cục bộ gần như không đổi trong lúc chờ): chờ khoảng `2ε` = 6 ms, tức kết thúc quanh `t0 + 6 ms`. Xấu nhất: lúc chọn `s` đồng hồ nhanh tối đa (`s = latest ≈ t0 + 2ε`), trong lúc chờ lại chậm tối đa (`earliest ≈ t − 2ε`), nên phải tới `t ≈ t0 + 4ε` = `t0 + 12 ms`.

> [!question]- Câu 2. Split P có một giao dịch prepared với prepare timestamp 500 đã 2 giây chưa có kết quả. Một replica của P nhận lệnh đọc tại `t = 520`. Chuyện gì xảy ra?
> `t_TM_safe = 499 < 520`, nên `t_safe < t` và lệnh đọc phải chờ tới khi giao dịch kia commit hoặc abort. Đọc tại `t ≤ 499` thì trả ngay.

> [!question]- Câu 3. Vì sao coordinator phải chọn `s ≥` mọi prepare timestamp?
> Mỗi participant đã hứa không cấp timestamp nhỏ hơn prepare timestamp của nó cho giao dịch khác sau thời điểm đó, và các replica dùng prepare timestamp làm cận dưới để tính `t_safe`. Nếu `s` nhỏ hơn, một lệnh đọc đã được trả lời tại `t` với `s < t` sẽ bị "viết lại quá khứ".

> [!question]- Câu 4. Màn hình báo cáo cần đọc 5 câu truy vấn trên cùng một snapshot, chịu được cũ 30 giây, client ở xa leader. Chọn bound nào?
> Exact staleness trong một giao dịch chỉ-đọc nhiều lệnh. Bounded staleness không dùng được vì chỉ áp dụng cho single-use; strong thì tốn khứ hồi tới leader.

> [!question]- Câu 5. Hai giao dịch đọc-ghi serializable: T_già (bắt đầu trước) cần khoá ghi trên hàng mà T_trẻ đang giữ khoá đọc. Ai nhường?
> Theo wound-wait, T_già làm bị thương T_trẻ: T_trẻ bị huỷ và thử lại. Nếu ngược lại (T_trẻ cần khoá của T_già) thì T_trẻ chờ.

> [!question]- Câu 6. Vì sao witness replica giúp ghi nhưng không giúp đọc?
> Nó bỏ phiếu nên góp vào quorum, nhưng không giữ bản dữ liệu đầy đủ nên không trả lời đọc được.

---

## 11. Checklist

- [ ] Phân loại từng đường đọc: strong, exact staleness hay bounded staleness, và lý do.
- [ ] Biết vùng leader của instance và khứ hồi từ các vùng client tới đó.
- [ ] Khoá chính của bảng ghi nặng không đơn điệu ở phần đầu.
- [ ] Mỗi quan hệ interleave có chặn trên về kích thước cây con; đã chấp nhận rằng không gỡ được.
- [ ] Giao dịch đọc-ghi ngắn, chỉ đọc những hàng sẽ sửa; phần đọc còn lại nằm ở giao dịch chỉ-đọc.
- [ ] Lô ghi lớn được chia nhỏ để không giữ prepared lâu trên nhiều split.
- [ ] Nếu dùng repeatable read: đã liệt kê các bất biến nghiệp vụ có thể bị write skew phá.
- [ ] `version_retention_period` đủ cho truy vấn đọc ở quá khứ dài nhất.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Bài nền của track: [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]]
- Tiếp theo: DSQL-03 (CockroachDB: sống không có đồng hồ nguyên tử) và DSQL-04 (TiDB: một dịch vụ cấp timestamp tập trung).

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| API TrueTime; ε răng cưa 1–7 ms, trung bình ~4 ms; trôi 200 µs/s, chu kỳ hỏi 30 giây; master GPS và nguyên tử; Marzullo; loại máy trôi quá giới hạn | S1 |
| Start rule, commit wait, chờ kỳ vọng ≥ 2ε; commit wait ~5 ms và Paxos ~9 ms trong thực nghiệm một replica | S1 |
| Lease leader 10 giây, bất biến không chồng nhau, điều kiện thoái vị | S1 |
| Tablet, directory, 100–1000 tablet mỗi spanserver, log hai lần | S1 |
| Lock table ở leader, 2PL, wound-wait, client đệm lệnh ghi | S1 |
| 2PC: prepare timestamp, ba điều kiện chọn `s`, coordinator bỏ qua prepare, apply cùng timestamp | S1 |
| `t_safe = min(t_Paxos_safe, t_TM_safe)`, MinNextTS mặc định 8 giây; `s_read = TT.now().latest` | S1 |
| Số đo 2PC 17,0 / 42,7 / 150,5 ms | S1 |
| Các bước ghi một split và nhiều split; strong read ở replica hỏi leader rồi chờ; stale read; leader cập nhật mốc an toàn ~10 giây; đọc không khoá | S2 |
| Định nghĩa external consistency; so với serializability và linearizability; commit wait chồng lên nhân bản | S3 |
| Ba loại replica; regional = 3 read-write; read-only không ảnh hưởng độ trễ ghi; ví dụ ~100 ms; ngưỡng ~15 giây | S4 |
| Sắp theo khoá chính; split theo kích thước và tải; interleave (ràng buộc khoá, 7 tầng, CASCADE, `INTERLEAVE IN`, không gỡ được); so với foreign key; khuyến nghị khoá chống hotspot; locality group theo edition | S5 |
| Ba kiểu timestamp bound; bounded staleness chỉ single-use; độ cũ tối thiểu ~10 giây; `version_retention_period` 1 giờ tới 1 tuần; `FAILED_PRECONDITION` | S6 |
| Hai mức cô lập; repeatable read là snapshot isolation, optimistic mặc định, cho phép write skew; serializable có thể huỷ nhiều khi tranh chấp cao | S7 |
| ◇ "External consistency" tương ứng "strict serializability" trong sách vở | Kiến thức nền, chưa mở nguồn riêng |
| ◇ Khi ε lớn, Spanner chậm lại để chờ | Nhớ từ phần mở đầu của S1; không nằm trong phần tôi trích được ở đợt này |
| ◇ So sánh với PostgreSQL một node | Suy luận của người viết |

### Danh mục nguồn

- **S1** — Corbett và cộng sự, *Spanner: Google's Globally-Distributed Database*, OSDI 2012: https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf
- **S2** — Spanner docs, *Life of Spanner Reads & Writes*: https://docs.cloud.google.com/spanner/docs/whitepapers/life-of-reads-and-writes
- **S3** — Spanner docs, *TrueTime and external consistency*: https://docs.cloud.google.com/spanner/docs/true-time-external-consistency
- **S4** — Spanner docs, *Replication*: https://docs.cloud.google.com/spanner/docs/replication
- **S5** — Spanner docs, *Schema and data model*: https://docs.cloud.google.com/spanner/docs/schema-and-data-model
- **S6** — Spanner docs, *Timestamp bounds*: https://docs.cloud.google.com/spanner/docs/timestamp-bounds
- **S7** — Spanner docs, *Isolation levels*: https://docs.cloud.google.com/spanner/docs/isolation-levels

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Cơ chế ở mục 2, 4, 5.1 lấy từ bài báo năm 2012; Spanner ngày nay đã thay đổi nhiều chi tiết cài đặt mà Google không công bố đầy đủ. Những con số như ε 1–7 ms, lease 10 giây, MinNextTS 8 giây là **của bài báo**, không phải cam kết của dịch vụ hiện tại. (3) Ví dụ causal reverse ở mục 3 và chứng minh rút gọn ở mục 2.3 do người viết dựng lại theo lập luận của bài báo, không phải trích nguyên văn. (4) Đáp án câu 1 phần tự kiểm tra là phần trường hợp xấu nhất là lập luận của người viết; bài báo chỉ nêu "kỳ vọng ít nhất 2ε". (5) Tôi không kiểm chứng giá, SLA hay giới hạn hạn mức của Spanner trong đợt này nên bài không nêu. (6) Mô tả wound-wait chi tiết (ai chờ, ai bị huỷ) kết hợp bài báo với trang *Life of reads and writes*; chiều "trẻ chờ già" là phần định nghĩa chuẩn của wound-wait, đánh dấu ◇.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|DSQL-03 CockroachDB: hybrid logical clock, retry và multi-region]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung|DSQL-01 Distributed SQL: kiến trúc chung từ bảng SQL xuống key-value, range và Raft]] · [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region|DSQL-03 CockroachDB: hybrid logical clock, retry và multi-region]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
