---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, failure-model, gray-failure, split-brain, fencing, durability, jepsen, linearizability, learning]
aliases: [Mô hình lỗi, Crash-stop, Crash-recovery, Gray failure, Byzantine, Split-brain, Fencing token, Durability, Jepsen, Linearizability]
---

# L1-18 — Mô hình lỗi và kiểm chứng

> **Bài này dành cho ai?** Bạn đọc thấy "strongly consistent", "durable", "highly available" trong tài liệu sản phẩm và muốn biết hỏi gì để kiểm tra: chịu được **lỗi nào**, hứa **điều gì**, và ai đã **thử**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L1. Nên đọc cùng [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]] và [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Crash-stop, crash-recovery, omission, gray và Byzantine khác nhau thế nào?
> 2. Vì sao nút chậm khó xử lý hơn nút chết?
> 3. Split-brain xảy ra thế nào và vì sao lease không đủ?
> 4. "COMMIT thành công" bảo đảm chính xác điều gì, và những thiết lập nào làm nó rỗng?
> 5. Một lịch sử thao tác thế nào thì không linearizable?
> 6. Đọc báo cáo Jepsen cần xem gì, và nó **không** chứng minh gì?

> [!summary] TL;DR (8 dòng)
> 1. Mọi bảo đảm đều có điều kiện: **mô hình lỗi** nói giao thức chịu được gì.
> 2. Trong mạng bất đồng bộ không phân biệt được **chết** với **chậm**; timeout là phỏng đoán.
> 3. **Gray failure**: bộ giám sát thấy khoẻ, ứng dụng thấy hỏng.
> 4. **Split-brain** chặn bằng quorum để chọn chủ và **fencing** ở nơi nhận ghi.
> 5. **Durable** nghĩa là qua được một tập lỗi cụ thể, không phải "không bao giờ mất".
> 6. **Linearizability**: mỗi thao tác hiệu lực tại một điểm giữa lúc gọi và lúc trả, đúng thứ tự thời gian thực.
> 7. **Jepsen** tiêm lỗi và kiểm lịch sử: tìm được lỗi, không chứng minh được vắng lỗi.
> 8. Hỏi nhà cung cấp: mức nhất quán nào, ở cấu hình nào, dưới lỗi nào.

---

## 0. Ẩn dụ: người gác đêm

| Ngoài đời | Trong hệ phân tán |
|---|---|
| Người gác nghỉ hẳn | Crash-stop |
| Ngất rồi tỉnh, quên vừa làm gì trừ những gì đã ghi sổ | Crash-recovery |
| Bộ đàm lúc được lúc không | Omission, partition |
| Vẫn đáp "nghe rõ" nhưng không đi tuần | Gray failure |
| Cố tình báo sai | Byzantine |
| Ngủ quên, tỉnh dậy vẫn tưởng đang trong ca | Chủ cũ sau khi hết lease |
| Cửa chỉ nhận thẻ đời mới nhất | Fencing token |

---

## 1. Mô hình lỗi

![[Database-Mastery/assets/dbm-l1-18-mo-hinh-loi.svg]]

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL: tài liệu "current" (19) [WC] [WR] [EH]; lab trên **16.16**. Các báo cáo và bài báo được dẫn mô tả phiên bản tại thời điểm công bố.

| Mô hình | Giả định | Cơ chế đáp ứng |
|---|---|---|
| Crash-stop ◇ | Nút chạy đúng hoặc dừng hẳn | Bản sao, bầu chủ |
| Crash-recovery [RF] | Dừng rồi quay lại, mất bộ nhớ, còn đĩa | Ghi bền trước khi hứa (WAL, phiếu bầu, term) |
| Omission ◇ | Thông điệp mất hoặc trễ tuỳ ý | Gửi lại, idempotency, quorum |
| Gray / partial | Hỏng một phần, quan sát không nhất quán | Đo từ góc người dùng |
| Byzantine | Hành vi tuỳ ý, kể cả nói dối | BFT, chữ ký, 3m+1 |

Về Byzantine: với thông điệp không ký, không thể đồng thuận nếu n < 3m+1 khi có m kẻ phản; có chữ ký không giả được thì giải được với số kẻ phản bất kỳ đã biết trước. [BG][LS] Cả hai kết quả giả định mạng **đồng bộ**: việc thiếu một thông điệp phải phát hiện được bằng timeout với độ trễ có chặn. [LS] Các giao thức như Raft chỉ hứa an toàn dưới lỗi **không** Byzantine [RF], nên database dựng trên chúng không chịu được loại lỗi này: một nút hỏng bộ nhớ gửi dữ liệu sai có thể được sao chép đi như dữ liệu đúng. Vì thế vẫn cần checksum, ECC và đối soát. PostgreSQL nói rõ nó không bảo vệ trước lỗi bộ nhớ sửa được và giả định dùng ECC. [WR]

**Thời gian** là trục thứ hai. Thuật toán đồng thuận như Raft, Paxos giữ an toàn không phụ thuộc thời gian; thời gian chỉ ảnh hưởng khả năng tiến triển. Giao thức dựa vào chặn trên của độ trễ, thời gian dừng tiến trình và sai lệch đồng hồ để **an toàn** thì yếu hơn nhiều. [KL]

---

## 2. Partition mạng trong thực tế

Một nghiên cứu 136 sự cố do partition ở 25 hệ phân tán [NP]:

- khoảng 80% gây hậu quả thảm hoạ;
- 90% **im lặng**, không trả lỗi hay cảnh báo;
- 21% để lại trạng thái sai **kéo dài sau khi mạng đã lành**;
- khoảng 29% do partition **một phần** (A thấy C, B thấy C, A không thấy B);
- 88% kích được chỉ bằng cách cô lập **một** nút;
- 83% tái hiện được với ba nút.

Ý nghĩa cho bạn: kiểm thử chịu lỗi không cần cụm lớn, và phải kiểm **dữ liệu** sau khi mạng lành, không chỉ kiểm "service còn trả lời".

---

## 3. Gray failure

Đặc điểm cốt lõi là **quan sát khác nhau** (*differential observability*): ít nhất một ứng dụng thấy hệ hỏng trong khi bộ phát hiện lỗi vẫn thấy khoẻ. [GF] Ví dụ trong bài: tiến trình xử lý yêu cầu bị kẹt nhưng heartbeat vẫn chạy; máy lưu trữ sắp hết chỗ, bị tiếp tục giao ghi, khởi động lại liên tục và lan sang máy khác.

Dư thừa không tự cứu: định tuyến đi vòng được switch chết hẳn nhưng không vòng được switch âm thầm rơi gói; với yêu cầu toả ra nhiều nơi, thêm thiết bị làm tăng xác suất chạm phải một cái đang gray. [GF] Hướng xử lý được đề xuất: giám sát đa chiều thay một tín hiệu, probe mô phỏng đúng đường đi của ứng dụng, tổng hợp quan sát từ nhiều nơi. [GF]

Với database (gợi ý của tôi): `SELECT 1` thành công không nói gì về đĩa đang chậm 2 giây mỗi fsync. Health check nên gồm một lần ghi thật có đo thời gian, và so sánh độ trễ giữa các replica.

---

## 4. Split-brain và fencing

![[Database-Mastery/assets/dbm-l1-18-split-brain-fencing.svg]]

**Split-brain**: hai nút cùng tin mình là chủ và cùng nhận ghi. Hai lớp phòng:

1. **Chọn chủ bằng đa số** [RF]: phía thiểu số của partition không bầu được chủ mới.
2. **Vô hiệu chủ cũ**: quorum không làm chủ cũ *biết* mình đã bị thay. Nó có thể vừa tỉnh sau một lần dừng dài.

Ví dụ của Kleppmann: client giữ khoá, bị GC dừng, khoá hết hạn, client khác lấy khoá; client đầu tỉnh dậy vẫn tưởng mình giữ. **Fencing token** là số tăng dần cấp theo mỗi lần lấy khoá, và **nơi lưu trữ** từ chối token nhỏ hơn token đã thấy. [KL] Ông cũng phân biệt khoá để **hiệu quả** (làm trùng chỉ tốn thêm chút) với khoá để **đúng đắn** (sai là hỏng dữ liệu); loại sau cần hệ đồng thuận hoặc database có giao dịch, kèm fencing. [KL]

Trong SQL, fencing là một điều kiện trên câu ghi. Dùng `<=` để chủ hiện tại ghi được nhiều lần với cùng token; chỉ token **cũ hơn** bị từ chối [KL]:

```sql
UPDATE res SET owner = 'client1', token = 33 WHERE id = 1 AND token <= 33;
-- UPDATE 0 khi token 34 đã ghi trước: người đến muộn bị từ chối
```

Các cách khác: STONITH (tắt nguồn nút cũ; tài liệu PostgreSQL coi việc báo cho primary cũ biết mình không còn là primary là bắt buộc [HA]), thu hồi quyền ghi storage, chặn ở proxy (hai cách sau ◇). Điểm chung: cơ chế chặn nằm **ngoài** nút bị nghi ngờ.

---

## 5. "Durable" thực sự nghĩa là gì

Một `COMMIT` đi qua: bộ đệm của database → page cache của hệ điều hành → cache của controller/ổ đĩa → môi trường bền. `fsync` là yêu cầu đẩy xuống; lời hứa chỉ thật khi **mọi tầng** tôn trọng nó.

| Thiết lập / điều kiện | Mất gì khi mất điện hoặc OS crash |
|---|---|
| `synchronous_commit = on` (mặc định [WC]) | Chờ flush WAL cục bộ [WC] |
| `synchronous_commit = off` | Có thể mất vài giao dịch đã báo thành công (tối đa 3 lần `wal_writer_delay`), **không** gây bất nhất [WC] |
| `fsync = off` | Có thể hỏng dữ liệu không cứu được [WC] |
| `full_page_writes = off` | Có thể hỏng, kể cả hỏng im lặng [WC] |
| Ổ có write-back cache không có nguồn dự phòng | Mất dữ liệu trong cache khi mất điện [WR] |

Tài liệu PostgreSQL nhắc nhiều SSD mặc định không tuân lệnh flush và gợi ý công cụ kiểm tra. [WR]

Ba câu cần hỏi khi ai đó nói "durable": qua được **lỗi nào** (tiến trình chết, máy mất điện, mất ổ, mất cả vùng)? trên **mấy bản**? xác nhận **lúc nào** so với khi client nhận phản hồi? Bền trên một máy không giúp khi mất máy đó; khi ấy câu trả lời nằm ở replication ([[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]]) và backup.

---

## 6. Linearizability và kiểm chứng

**Linearizability**: mỗi thao tác như có hiệu lực tức thời tại một điểm giữa lúc gọi và lúc trả, theo đúng thứ tự thời gian thực; A xong trước khi B bắt đầu thì B phải đứng sau A. Đây là mô hình trên **một đối tượng**; muốn nhiều đối tượng cần **strict serializability**. Nó không thể vừa giữ vừa bảo đảm mọi nút đều tiến được khi mạng phân mảnh. [JL] Sơ đồ các mô hình của Jepsen xếp strict serializable trên đỉnh, rẽ hai nhánh: nhánh giao dịch (serializable, snapshot isolation, read committed…) và nhánh một đối tượng (linearizable, sequential, causal…). [JM]

![[Database-Mastery/assets/dbm-l1-18-linearizability.svg]]

**Lab**: tôi viết bộ kiểm vét cạn (thử mọi hoán vị) cho bốn lịch sử trên một thanh ghi ban đầu bằng 0:

| Lịch sử | Linearizable | Sequential consistency |
|---|---|---|
| H1: ghi xong rồi mới đọc ra 0 | Không | Có (xếp đọc trước ghi) |
| H2: đọc 0 rồi đọc 1 trong lúc đang ghi | Có | Có |
| H3: đọc 1, sau đó người khác đọc 0 | Không | Có |
| H4: ghi timeout, đọc 0 rồi đọc 1 | Có | Có |

```python
def check(h, realtime=True):          # rút gọn
    for p in permutations(ops):
        if respects(p, realtime) and legal(p):   # giữ thứ tự thời gian thực, đọc đúng giá trị
            return p
    return None
```

Sequential consistency bỏ yêu cầu thời gian thực giữa các client nên chấp nhận H1, H3. H4 cho thấy quy tắc hay bị quên: thao tác **không rõ kết quả** phải được xét cả hai khả năng. Vét cạn tăng theo giai thừa; công cụ thật làm khác đi: Knossos tìm một thứ tự tuyến tính hoá cho lịch sử [KN], Elle suy ra đồ thị phụ thuộc giữa các giao dịch rồi tìm chu trình, chạy gần tuyến tính theo độ dài lịch sử [EL].

### 6.1 Đọc một báo cáo Jepsen

Lấy báo cáo PostgreSQL 12.3 [J12] làm mẫu:

| Câu hỏi | Trong báo cáo này |
|---|---|
| Phiên bản? | 12.3; cũng đánh giá 9.5.22, 10.13, 11.8 |
| Cấu trúc triển khai? | **Một nút** Debian, cấu hình gần mặc định |
| Workload và checker? | list-append ngẫu nhiên, kiểm bằng Elle |
| Lỗi được tiêm? | Có khả năng kill tiến trình; phát hiện **không cần** crash |
| Phát hiện? | `serializable` cho ra G2-item khi chạy bình thường; `repeatable read` thực chất là snapshot isolation |
| Nguyên nhân? | SSI gắn sai XID khi dò xung đột; mã gần như không đổi từ 2011 |
| Đã sửa? | Có bản vá, lên lịch cho bản minor tháng 8/2020 |
| Không kiểm gì? | delete, predicate, aggregation, stored procedure; không phân biệt được mọi dạng G2 |

Khi đọc báo cáo bất kỳ: (1) so phiên bản và **cấu hình** với của bạn; (2) phân biệt lỗi phần mềm (đã vá) với **hành vi thiết kế** mà tài liệu nói chưa rõ; (3) xem mức nào đã được test; (4) nhớ rằng kiểm thử chứng minh được lỗi tồn tại, không chứng minh không có lỗi [J12]; (5) "không tìm thấy vi phạm" chỉ có nghĩa trong phạm vi workload đó.

---

## 7. Những vấn đề hóc búa

### 7.1 Timeout bao nhiêu là đúng?

**Cơ chế.** Trong hệ bất đồng bộ không có giá trị đúng: ngắn thì failover nhầm khi GC hoặc I/O giật; dài thì thời gian gián đoạn lớn. Failover nhầm có thể **khuếch đại** sự cố vì dồn tải và chép lại dữ liệu. **Xử lý** (khuyến nghị của tôi): đo phân bố độ trễ thật; phát hiện thích nghi; hỏi nhiều người quan sát; giới hạn số lần failover tự động trong một khoảng.

### 7.2 Chủ cũ không biết mình cũ

**Lab.** Promote standby trong khi primary cũ vẫn chạy, rồi ghi vào cả hai:

```
                    pg_is_in_recovery  timeline  nội dung bảng log
primary cũ (5471)          f               1     old:ghi vao primary cu
primary mới (5472)         f               2     new:ghi vao primary moi
```

Cả hai đều trả `false` cho `pg_is_in_recovery()` và đều nhận ghi: hai lịch sử đã rẽ. PostgreSQL tự nó không ngăn được việc này; phải có cơ chế ngoài. Hai chi tiết khi phát hiện: so **timeline** giữa các nút; và ngay sau promote, `pg_control_checkpoint()` trên nút mới còn báo timeline 1 cho tới khi một checkpoint hoàn tất (trong lab, gọi `CHECKPOINT` rồi mới thấy 2).

**Khôi phục.** Chọn một lịch sử làm gốc, trích phần ghi riêng của bên kia để đối soát **trước** khi dựng lại nó làm standby.

### 7.3 Lỗi fsync bị nuốt

PostgreSQL từng giả định `fsync` thành công nghĩa là mọi dữ liệu của file đã xuống đĩa. Trên một số hệ điều hành, lỗi write-back có thể không được báo, và gọi lại `fsync` có thể báo thành công **dù dữ liệu đã mất**. Bản sửa: **PANIC** khi `fsync` lỗi để khôi phục từ WAL, được backport về tới 9.4. [FS] Tham số `data_sync_retry` mặc định `off` giữ hành vi này. [EH] Bài học: "thử lại cho chắc" có thể sai; phải biết tầng dưới làm gì với dữ liệu sau khi lỗi.

### 7.4 Partition một phần

A không thấy B nhưng cả hai thấy C. Nếu A và B cùng tìm được đa số qua C, việc bầu chủ có thể lặp đi lặp lại, hoặc hai thành phần giám sát đưa ra kết luận trái nhau. ◇ 29% sự cố trong nghiên cứu thuộc loại này [NP], nên kịch bản test chỉ "rút dây một nút" là chưa đủ.

### 7.5 Đồng hồ

Last-write-wins theo đồng hồ tường bỏ mất lần ghi **sau** nếu nút ghi nó có đồng hồ chậm ◇. Lease dựa vào thời gian cũng cần giả định về sai lệch và thời gian dừng [KL]. Dùng số đơn điệu (term, epoch, fencing token) cho quyết định thứ tự; đồng hồ để hiển thị và làm gợi ý.

### 7.6 Hệ "đúng" nhưng ứng dụng vẫn sai

Database linearizable từng thao tác không làm chuỗi "đọc rồi ghi" trở thành nguyên tử. Đọc từ replica trễ phá read-your-writes. Retry không idempotent ghi hai lần. Bảo đảm cuối cùng là của **toàn đường đi**, từ client tới đĩa.

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-24: PostgreSQL 16.16, primary cổng 5471 và standby dựng bằng `pg_basebackup -R` cổng 5472, trên cùng một máy; bộ kiểm linearizability bằng Python 3. **Không** tiêm lỗi mạng, không chạy Jepsen, không thử mất điện.

```sql
SELECT pg_promote();                                  -- trên standby, primary vẫn sống
INSERT INTO log VALUES ('old', ...);                  -- trên primary cũ: thành công
INSERT INTO log VALUES ('new', ...);                  -- trên primary mới: thành công
UPDATE res SET owner='client2', token=34 WHERE id=1 AND token < 34;  -- UPDATE 1
UPDATE res SET owner='client1', token=33 WHERE id=1 AND token < 33;  -- UPDATE 0
-- lab dùng `<`; bản `<=` ở mục 4 đã chạy lại: chủ cùng token ghi tiếp được, token cũ vẫn UPDATE 0
```

Gợi ý mở rộng (chưa chạy): dùng `iptables` hoặc Toxiproxy để tạo partition một phần giữa ba nút, ghi lịch sử phía client rồi đưa qua checker.

---

## 9. Hiểu lầm thường gặp

> [!question]- "Ping được nghĩa là nút khoẻ"
> Heartbeat có thể chạy khi đường xử lý yêu cầu đã kẹt. [GF]

> [!question]- "Có quorum thì không còn split-brain"
> Quorum ngăn bầu hai chủ cùng term; chủ cũ vẫn có thể hành động nếu nơi nhận không kiểm term hoặc token.

> [!question]- "Đã fsync là an toàn tuyệt đối"
> Phụ thuộc hệ điều hành và phần cứng tôn trọng flush, và chỉ là một bản.

> [!question]- "Qua Jepsen là chứng nhận đúng"
> Jepsen là kiểm thử, không phải chứng minh. [J12]

> [!question]- "Partition hiếm, khỏi lo"
> Dừng tiến trình dài tạo hiệu ứng giống partition mà không cần lỗi mạng.

---

## 10. Tự kiểm tra

> [!question]- Câu 1. Ghi trả về timeout. Người đọc sau thấy giá trị cũ, một phút sau thấy giá trị mới. Có vi phạm linearizability không?
> Không nhất thiết: thao tác không rõ kết quả có thể hiệu lực muộn (H4). Vi phạm nếu đã thấy mới rồi lại thấy cũ.

> [!question]- Câu 2. Vì sao cần 3m+1 nút cho Byzantine không chữ ký, ví dụ m = 1?
> Cần ít nhất 4; với 3 nút không thể biết ai trong hai bên còn lại đang nói dối. [BG]

> [!question]- Câu 3. Khoá Redis có TTL dùng để ngăn hai job ghi đè một file. Thiếu gì?
> Fencing token được kiểm ở nơi ghi; TTL không chặn được tiến trình bị dừng quá lâu. [KL]

> [!question]- Câu 4. `synchronous_commit=off` có làm hỏng database khi mất điện không?
> Không; có thể mất các giao dịch gần nhất, trạng thái vẫn nhất quán. [WC]

> [!question]- Câu 5. Vì sao checksum vẫn cần dù đã có ba bản sao?
> Giao thức crash-fault tin dữ liệu nhận được; bản sai có thể được sao chép. Cần cơ chế phát hiện sai.

> [!question]- Câu 6. Một báo cáo test trên một nút tìm thấy bất thường serializable. Kết luận gì cho cụm có replica đọc?
> Lỗi nằm ở engine nên có mặt trên primary; còn hành vi qua replica chưa được báo cáo đó kiểm, phải xét riêng.

---

## 11. Checklist thực hành

- [ ] Viết ra mô hình lỗi hệ của bạn **tuyên bố** chịu được và những gì ngoài phạm vi.
- [ ] Mọi vai "duy nhất" (leader, job runner) có fencing tại nơi ghi.
- [ ] Health check đo được đường ghi thật, không chỉ kết nối.
- [ ] Kiểm `fsync`, `full_page_writes`, `synchronous_commit` và cache của ổ.
- [ ] Đã diễn tập failover, gồm cả trường hợp chủ cũ quay lại.
- [ ] Test lỗi có kiểm tính đúng của dữ liệu sau khi hồi phục.
- [ ] Đọc báo cáo Jepsen của sản phẩm, đúng phiên bản và cấu hình.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Gray failure, quan sát khác nhau, ví dụ, hướng xử lý | GF |
| Số liệu sự cố partition | NP |
| 3m+1 và thông điệp có ký | BG |
| Process pause, fencing token, hiệu quả và đúng đắn, giả định thời gian | KL |
| fsync, synchronous_commit, full_page_writes | WC |
| Cache ổ đĩa, ECC, SSD và flush | WR |
| Lỗi fsync và bản sửa PANIC; `data_sync_retry` | FS, EH |
| Định nghĩa linearizability, khả dụng; sơ đồ mô hình | JL, JM |
| Báo cáo PostgreSQL 12.3 | J12 |
| Kết quả split-brain, fencing, checker | Tôi chạy ngày 2026-12-24 |

### Danh mục nguồn

- **GF** — Huang et al., *Gray Failure*, HotOS 2017: https://pages.cs.wisc.edu/~ra/Classes/739-sp20/papers/grayfailure-hotos17.pdf
- **NP** — Alquraan et al., *Network-Partitioning Failures*, OSDI 2018: https://usenix.org/system/files/osdi18-alquraan.pdf
- **BG** — ghi chú Cornell CS614 về *Byzantine Generals*: https://www.cs.cornell.edu/courses/cs614/1999sp/notes99/byzantine.html
- **KL** — M. Kleppmann, *How to do distributed locking*: https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- **WC** — https://www.postgresql.org/docs/current/runtime-config-wal.html
- **WR** — https://www.postgresql.org/docs/current/wal-reliability.html
- **EH** — https://www.postgresql.org/docs/current/runtime-config-error-handling.html
- **FS** — PostgreSQL wiki, *Fsync Errors*: https://wiki.postgresql.org/wiki/Fsync_Errors
- **JM** — https://jepsen.io/consistency/models
- **JL** — https://jepsen.io/consistency/models/linearizable
- **J12** — Jepsen, *PostgreSQL 12.3*: https://jepsen.io/analyses/postgresql-12.3
- **LS** — Lamport, Shostak, Pease, *The Byzantine Generals Problem*, 1982: https://lamport.azurewebsites.net/pubs/byz.pdf
- **RF** — Ongaro & Ousterhout, *In Search of an Understandable Consensus Algorithm* (Raft): https://raft.github.io/raft.pdf
- **HA** — tài liệu PostgreSQL, *High Availability* (mã nguồn SGML): https://raw.githubusercontent.com/postgres/postgres/master/doc/src/sgml/high-availability.sgml
- **KN** — Knossos README: https://raw.githubusercontent.com/jepsen-io/knossos/master/README.md
- **EL** — Kingsbury & Alvaro, *Elle*: https://arxiv.org/pdf/2003.10554

> Lưu ý trung thực: (1) Điểm ◇ chưa đối chiếu nguồn: định nghĩa crash-stop, omission; thu hồi quyền storage và chặn ở proxy; vòng lặp bầu chủ khi partition một phần; mất ghi do last-write-wins. (2) Gợi ý health check và cách chọn timeout là khuyến nghị của tôi. (3) Checker là đồ chơi vét cạn, chỉ cho một thanh ghi. (4) Lab split-brain chạy hai instance trên một máy, mô phỏng bằng promote thủ công, không có partition thật.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/02-Co-Che-Chung/L1-17-Quan-Ly-Bo-Nho-Va-Thay-Trang|L1-17 Quản lý bộ nhớ và thay trang]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09 Replication]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21 PostgreSQL: replication và high availability]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
