---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, cassandra, scylladb, wide-column, lightweight-transaction, paxos, batch, counter, accord, transactions, linearizability, learning]
aliases: [Cassandra LWT, lightweight transaction, Cassandra Paxos, IF NOT EXISTS, logged batch, batchlog, Cassandra counter, Accord, Cassandra ACID transactions, CEP-15]
---

# WC-04 — Lightweight transaction, batch, counter và giao dịch Accord

> **Bài này dành cho ai?** Bạn đã thấy ở [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair]] rằng `QUORUM` không cho compare-and-set, không cho isolation. Bài này trả lời: Cassandra có gì khi bạn **thật sự** cần "chỉ ghi nếu…", "ghi mấy bảng cùng nhau", "đếm", và giao dịch ACID nhiều partition; mỗi thứ hoạt động bằng cơ chế gì và hỏng theo kiểu nào.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Wide-column. Nên đọc trước [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] và [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một lệnh `INSERT … IF NOT EXISTS` tốn bao nhiêu lượt đi-về mạng, và mỗi lượt làm gì?
> 2. LWT trả về timeout: lệnh đó đã được áp hay chưa, và làm sao biết?
> 3. Vì sao trộn ghi thường với LWT trên cùng một hàng cho kết quả "vô lý"?
> 4. `BEGIN BATCH` bảo đảm điều gì trong ACID và **không** bảo đảm điều gì?
> 5. Vì sao counter không thử lại an toàn được, và tại sao bảng counter chỉ chứa counter?
> 6. Accord khác Paxos-LWT ở phạm vi, số lượt đi-về và mô hình lập trình thế nào; hiện đã dùng production được chưa?

> [!summary] TL;DR (7 dòng)
> 1. **LWT** = compare-and-set **trong một partition**, linearizable, cài bằng Paxos. Paxos v1 (mặc định 5.0) tốn khoảng 4 lượt đi-về cho ghi; Paxos v2 (phải bật) còn 2.
> 2. LWT chỉ chặn LWT khác, không chặn đọc/ghi thường. Trộn hai loại trên cùng dữ liệu là nguồn lỗi kinh điển.
> 3. LWT timeout là trạng thái **không biết**: một proposer khác có thể hoàn tất đề xuất dở dang của bạn sau đó.
> 4. **Logged batch** cho "tất cả cuối cùng đều được áp, hoặc không gì cả" qua batchlog. Không isolation giữa các partition, không rollback, và không phải công cụ tăng tốc.
> 5. Batch **trong một partition** thì khác: một mutation duy nhất, nguyên tử và cô lập.
> 6. **Counter** là kiểu riêng có đọc-trước-khi-ghi ở replica; tăng/giảm không idempotent nên timeout dẫn tới đếm thừa hoặc thiếu.
> 7. **Accord** (CEP-15) mang giao dịch nhiều partition, nhiều bảng với một lượt đi-về ở fast path. Nó thuộc Cassandra **6.0, còn ở giai đoạn alpha** tại ngày viết.

---

## 0. Ẩn dụ: ba loại thủ tục ở một văn phòng không có trưởng phòng

Trong văn phòng "hội đồng không chủ toạ" của bài trước, phần lớn giấy tờ chỉ cần hai trong ba thư ký ký nhận. Nhưng có ba loại việc đặc biệt:

| Việc | Thủ tục | Trong Cassandra |
|---|---|---|
| "Chỉ cấp số hồ sơ này nếu chưa ai giữ nó" | Lấy số thứ tự ưu tiên, hỏi ý ba thư ký, đọc sổ, đề xuất, chốt. Bốn vòng hỏi. | LWT bằng Paxos |
| "Nộp bộ ba tờ này, tờ nào vào sổ của tờ đó" | Gửi một bản sao cả bộ cho người làm chứng trước, rồi mới nộp từng tờ. Ai đó có thể thấy sổ một đã ghi mà sổ ba chưa. | Logged batch |
| "Cộng thêm 1 vào tổng" | Thư ký phải đọc tổng hiện tại rồi mới ghi. Nếu không chắc đã cộng chưa mà cộng lại thì thừa. | Counter |
| "Chuyển quyền giữa hai sổ, hoặc cả hai hoặc không" | Cả văn phòng thống nhất **thời điểm** thực hiện rồi ai cũng làm theo đúng thứ tự đó. | Accord |

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **Cassandra 5.0.9** là GA mới nhất. [C1] Trong 5.0, `paxos_variant` mặc định là **`v1`**; `v2` được ghi là "recommended" nhưng phải tự bật theo quy trình nâng cấp. [C4]
> - Paxos được tối ưu ở **4.1** (phát hành 12/2022): số lượt đi-về để đạt đồng thuận giảm một nửa, hiệu năng LWT tăng khoảng 50%, và linearizability được bảo đảm qua các lần dịch chuyển dải token. [B1]
> - **Cassandra 6.0** chứa Accord. `6.0-alpha1` phát hành **21/03/2026** [A1]; trang tài liệu chính thức hiện trỏ tới `6.0-alpha2` [C2]; trang tải về chưa liệt kê bản 6.0 GA nào. [C1] Mọi mô tả Accord trong bài là về **bản chưa phát hành chính thức** và có thể đổi.
> - Cú pháp giao dịch trong bài lấy từ một **bản nháp tài liệu 6.0 không chính thức** (trang tự ghi "Preview | Unofficial | For review only") [A2] và bài của Instaclustr [I2]. Tài liệu 6.0 của Apache không đọc được bằng công cụ của tôi.
> - **ScyllaDB** hỗ trợ LWT; bản 2026.3 giới thiệu ở mức *experimental* một chế độ "strong consistency" dùng một nhóm Raft cho mỗi tablet. [S2] Chi tiết ở bài WC-05.

---

## 2. Lightweight transaction: Paxos cho một partition

![[Database-Mastery/assets/dbm-wc-04-paxos-lwt-bon-pha.svg]]

### 2.1 Bài toán

`INSERT` và `UPDATE` thường không kiểm tra hàng có tồn tại hay không; không có cách nào biết lệnh vừa chạy đã tạo mới hay ghi đè. [M1] Đọc-rồi-ghi ở `QUORUM` thì hai client có thể đan xen. LWT thêm mệnh đề điều kiện:

```sql
INSERT INTO users (email, id) VALUES ('a@x.vn', 42) IF NOT EXISTS;
UPDATE seats SET owner = 'u7' WHERE show = 9 AND seat = 'A1' IF owner = null;
DELETE FROM locks WHERE name = 'job-1' IF holder = 'worker-3';
```

Trang guarantees mô tả bảo đảm của LWT là **linearizable**, cài bằng Paxos. [Y5] Tài liệu DML cảnh báo chi phí "không nhỏ" và khuyên dùng dè sẻn. [M1]

### 2.2 Bốn pha (Paxos v1)

Tài liệu mô tả bốn pha, tổng cộng **bốn lượt đi-về** giữa coordinator và các replica [D2]:

1. **Prepare / Promise.** Coordinator gửi một số đề xuất (ballot) tới các replica. Replica *hứa* không chấp nhận ballot nhỏ hơn. Cần quorum hứa.
2. **Read / Results.** Coordinator đọc giá trị hiện tại từ quorum và đánh giá điều kiện `IF`.
3. **Propose / Accept.** Nếu điều kiện đúng, coordinator đề xuất mutation với ballot đó. Cần quorum chấp nhận.
4. **Commit / Acknowledge.** Giá trị được ghi như một lệnh ghi Cassandra bình thường.

Điểm tinh tế ở pha 1: nếu replica trả về một **đề xuất dở dang** của coordinator khác (đã được accept ở đâu đó nhưng chưa commit), coordinator hiện tại phải **hoàn tất đề xuất đó trước** rồi mới làm việc của mình ◇. Đây là luật an toàn của Paxos và là gốc của vấn đề 6.2.

Hai mức consistency tham gia: mức *serial* (`SERIAL`, hoặc `LOCAL_SERIAL` giới hạn trong một datacenter ◇) cho các pha Paxos, và mức thường cho pha commit ◇. Một lệnh **đọc** ở `SERIAL` trả về trạng thái hiện tại kể cả phần đang dở: nếu thấy một giao dịch đang tiến hành, nó hoàn tất giao dịch đó như một phần của việc đọc. [D2]

### 2.3 Các biến thể trong `cassandra.yaml` 5.0

| `paxos_variant` | Lượt đi-về (ghi / đọc) | Ghi chú trong yaml |
|---|---|---|
| `v1` (**mặc định**) | khoảng 4 / 3 | Paxos cũ |
| `v1_without_linearizable_reads_or_rejected_writes` | 4 / 2 | Bỏ bảo đảm linearizable cho đọc và cho ghi bị từ chối |
| `v2` (**khuyên dùng**) | 2 / 1–2 | Paxos tối ưu |
| `v2_without_linearizable_reads` | 2 / 1 | Đọc không linearizable |
| `v2_without_linearizable_reads_or_rejected_writes` | 2 / 1 | Nới như biến thể v1 cùng tên |

Nguồn: [C4]. Quy trình chuyển sang v2 ghi trong yaml: mọi node chạy 4.1 trở lên → chạy `nodetool repair --full -pr` trên từng node → đặt `paxos_variant: v2` và rolling restart; quay lại v1 được coi là an toàn. [C4]

### 2.4 Phạm vi và tương tranh

- Đơn vị đồng thuận là **partition** ◇: hai LWT trên hai hàng khác nhau của cùng một partition vẫn tranh nhau.
- LWT **chặn LWT khác**, nhưng không chặn đọc và ghi thường. [D2]
- Khi nhiều coordinator tranh cùng partition, bên có ballot nhỏ hơn bị từ chối và phải thử lại. `cas_contention_timeout` (mặc định **1000 ms**) là thời gian coordinator tiếp tục thử khi đụng độ. [C4]

So với PostgreSQL: LWT tương đương `UPDATE … WHERE id = ? AND version = ?` rồi kiểm tra số hàng bị ảnh hưởng, nhưng ở đây mỗi lần như vậy là một vòng đồng thuận trên các replica thay vì một row lock cục bộ.

---

## 3. Batch: hiểu đúng

![[Database-Mastery/assets/dbm-wc-04-logged-batch-batchlog.svg]]

### 3.1 Logged batch (mặc định)

`BEGIN BATCH … APPLY BATCH` gom nhiều `INSERT`/`UPDATE`/`DELETE`. Batch mặc định là **logged**: bảo đảm mọi mutation cuối cùng đều hoàn tất, hoặc không cái nào. [M1] Cơ chế: dữ liệu batch được ghi trước vào **batchlog** và xoá khi đã lưu xong; batchlog được nhân bản sang **node khác** để batch vẫn hoàn tất khi coordinator hỏng. [Y5] Node nhận batchlog được chọn theo `batchlog_endpoint_strategy`, mặc định `random_remote` (ngẫu nhiên, tránh rack của coordinator khi có thể); phát lại batchlog bị giới hạn bởi `batchlog_replay_throttle` (1024 KiB/s, giảm theo số node). [C4]

Đối chiếu với ACID:

| | Logged batch nhiều partition | Ghi chú |
|---|---|---|
| Atomicity | **Cuối cùng** tất cả hoặc không | Không có thời điểm "commit" chung |
| Consistency (ràng buộc) | Không | Không có ràng buộc để kiểm |
| Isolation | **Không** giữa các partition | Người đọc có thể thấy một phần [M1] |
| Durability | Như ghi thường + batchlog | |
| Rollback | **Không có** | Đã vào batchlog thì sẽ được áp |

Tài liệu nói thẳng batch không phải là tương đương đầy đủ của giao dịch SQL. [M1]

### 3.2 Batch trong một partition

Mọi cập nhật trong batch thuộc **cùng một partition key** được thực hiện **cô lập**. [M1] Lý do: chúng gộp thành một mutation duy nhất, đi qua commit log và memtable của mỗi replica như một đơn vị ◇. Vì thế một logged batch chỉ chạm một partition được tự động chuyển thành unlogged: không cần batchlog. [M1] Đây là dạng batch "tốt": nguyên tử và cô lập trên từng replica, không tốn thêm gì. (Read repair kiểu `BLOCKING` vẫn có thể làm nó hiện ra từng phần **giữa các replica**, xem WC-03 mục 5.2.)

### 3.3 Unlogged batch và batch counter

- `UNLOGGED` bỏ batchlog: tránh được chi phí của tính nguyên tử nhiều partition, đổi lại một batch lỗi có thể chỉ được áp một phần. [M1]
- `COUNTER` batch dành cho cập nhật counter, vốn không idempotent. [M1]

### 3.4 Thứ tự trong batch

Các lệnh không ghi timestamp riêng sẽ dùng **chung một timestamp**; do hoà timestamp, chúng có thể được áp theo thứ tự khác thứ tự viết. Muốn ép thứ tự phải đặt timestamp riêng cho từng lệnh. [M1] Ví dụ gây bất ngờ: `DELETE` rồi `INSERT` cùng một hàng trong một batch, cùng timestamp, và phép phân xử hoà nghiêng về tombstone ◇.

### 3.5 Guardrail

`batch_size_warn_threshold` 5 KiB và `batch_size_fail_threshold` 50 KiB; `unlogged_batch_across_partitions_warn_threshold` = 10 partition. [C4] Các con số nhỏ này phản ánh ý đồ thiết kế: batch là công cụ cho **tính đúng** của một nhóm nhỏ thay đổi liên quan, không phải cho nạp dữ liệu hàng loạt.

---

## 4. Counter

```sql
CREATE TABLE page_views (page text PRIMARY KEY, views counter);
UPDATE page_views SET views = views + 1 WHERE page = '/home';
```

Counter là số nguyên 64-bit có dấu, **chỉ** thay đổi được bằng tăng/giảm; không gán trực tiếp, và `INSERT` không dùng được cho counter. [C6][M1] Các ràng buộc [C6]:

- Không nằm trong khoá chính; bảng có counter thì mọi cột ngoài khoá đều phải là counter.
- Không hỗ trợ TTL.
- Xoá counter chỉ đáng tin lần đầu; không nên cập nhật lại một counter đã xoá.
- Cập nhật **không idempotent**: sau timeout, client không biết lệnh đã được áp chưa; thử lại có thể đếm thừa.

Vì sao counter khác mọi kiểu còn lại: phép "+1" không gộp được bằng last-write-wins (hai "+1" đồng thời phải cho "+2", không phải một cái thắng). Cassandra xử lý bằng cách cho một replica **đọc giá trị hiện tại rồi mới ghi** giá trị mới, sau đó nhân bản kết quả ◇. Chú thích trong `cassandra.yaml` xác nhận phần đọc-trước: counter write đọc giá trị hiện tại trước khi tăng, nên `concurrent_counter_writes` (32) được khuyên đặt theo số ổ đĩa như luồng đọc. [C4] Vì có lần đọc đó, counter write có timeout riêng dài hơn ghi thường: `counter_write_request_timeout` 5000 ms so với 2000 ms; và có `counter_cache_size` (tự động: min(2,5% heap, 50 MiB)) để giảm chi phí đọc. [C4]

Đây cũng là lý do bảng counter phải tách riêng: đường ghi của nó (đọc-rồi-ghi, cache, timeout, kiểu batch) khác hẳn đường ghi thường.

---

## 5. Accord: giao dịch ACID nhiều partition (Cassandra 6.0, chưa GA)

![[Database-Mastery/assets/dbm-wc-04-accord-fast-slow-path.svg]]

### 5.1 Nó thêm gì

LWT giới hạn trong **một partition** [I2]; logged batch không có isolation. Accord (CEP-15) là một khung giao dịch tổng quát dùng giao thức đồng thuận **không leader**, cho hành vi ACID trên các bảng được bật giao dịch [I1], phủ **nhiều partition và nhiều bảng** [I2].

### 5.2 Mô hình lập trình (theo bản nháp tài liệu)

Một giao dịch là **một khối gửi đi một lần** [A2]:

```sql
BEGIN TRANSACTION
  LET s = (SELECT owner FROM seats WHERE show = 9 AND seat = 'A1');
  IF s.owner IS NULL THEN
    UPDATE seats SET owner = 'u7' WHERE show = 9 AND seat = 'A1';
    INSERT INTO tickets_by_user (user, show, seat) VALUES ('u7', 9, 'A1');
  END IF
COMMIT TRANSACTION
```

- Các lệnh `LET` đọc trước; mỗi `LET` phải cho đủ partition key bằng `=` và trả **tối đa một hàng** (đủ khoá chính, hoặc partition key kèm `LIMIT 1`). Không range query, `ORDER BY`, `GROUP BY`, aggregate, counter. [A2]
- Tuỳ chọn một `SELECT` trả kết quả, rồi một khối `IF … THEN … END IF` chứa các lệnh ghi. Điều kiện chỉ gồm `IS NULL`, `IS NOT NULL` và so sánh, nối bằng `AND`; không có `OR`. [A2]
- Trong khối giao dịch không dùng `USING TIMESTAMP`, `USING TTL`, hay `IF [NOT] EXISTS` trên từng lệnh. [A2]
- Bảng phải bật qua tuỳ chọn `transactional_mode` (`full` hoặc `mixed_reads`; `off` thì giao dịch trên bảng đó bị từ chối). [A2]
- Theo bản nháp: đọc trong khối thấy một ảnh chụp nhất quán tại một timestamp `executeAt` duy nhất, và các lệnh ghi commit nguyên tử. [A2]

Khác biệt lớn với PostgreSQL: **không có giao dịch tương tác**. Bạn không thể `BEGIN`, đọc về ứng dụng, tính toán bằng Java, rồi ghi và `COMMIT`. Mọi logic phải biểu diễn được trong khối `LET` / `IF` gửi một lần.

### 5.3 Giao thức ở mức ý tưởng

Theo mô tả của Instaclustr [I2] và bài báo Accord (trích theo tên, ◇ cho các chi tiết pha):

- **Không leader:** node nào cũng điều phối được giao dịch nào.
- **Timestamp** là đồng hồ logic lai (hybrid logical clock) gắn kèm ID duy nhất của node; các giao dịch **xung đột** được thực thi theo thứ tự timestamp trên **mọi** replica.
- **Fast path:** coordinator đề xuất một timestamp cho các replica của mọi partition liên quan (*PreAccept*); nếu một "fast quorum" đồng ý, giao dịch được quyết trong **một lượt đi-về** ở điều kiện bình thường. Nếu có replica đã thấy giao dịch xung đột với timestamp lớn hơn, cần thêm một lượt (*Accept*) để chốt timestamp lớn hơn (slow path) ◇.
- **Reorder buffer:** replica chờ một khoảng vừa đủ bù lệch đồng hồ và trễ mạng để các giao dịch đến hơi lệch nhau vẫn vào fast path.
- Tập bầu cho fast path được điều chỉnh khi replica hỏng, để fast path vẫn dùng được khi một thiểu số node chết.
- **Thực thi:** sau khi commit timestamp và danh sách phụ thuộc, mỗi replica chờ các giao dịch xung đột có timestamp nhỏ hơn xong rồi mới đọc, đánh giá điều kiện và áp ghi ◇.

Điểm đối lập với LWW: ở ghi thường, đồng hồ **quyết định** ai thắng và có thể quyết sai (WC-03 mục 7.2). Ở Accord, timestamp chỉ là **đề xuất** phải được quorum đồng thuận; đồng hồ lệch làm chậm (rơi vào slow path) chứ không làm sai.

### 5.4 Điều kiện triển khai

Accord cần **Cluster Metadata Service** (CEP-21) hoạt động trước. Nâng cấp từ 5.x: mọi node phải lên 6.0 (không chạy lẫn phiên bản), rồi `nodetool cms initialize` trên một node và `nodetool cms reconfigure` để thêm thành viên; CMS cần ít nhất ba node; bước khởi tạo được mô tả là khó đảo ngược. Cụm 6.0 dựng mới thì bật CMS tự động. [I2] LWT hiện có (`IF NOT EXISTS`, `IF EXISTS`, điều kiện trên `UPDATE`) vẫn tiếp tục hoạt động. [I2]

---

## 6. Những vấn đề hóc búa

### 6.1 LWT trên partition nóng: đồng thuận biến thành tranh chấp

**Hiện tượng.** Một bảng "khoá phân tán" hoặc "cấp số thứ tự" dùng LWT. Ở tải thấp chạy tốt; tải tăng thì p99 nhảy lên giây và xuất hiện lỗi timeout CAS.

**Nguyên nhân.** Paxos không có leader ổn định: mỗi coordinator tự đề xuất. Hai coordinator xen kẽ `Prepare` sẽ liên tục làm lời hứa của nhau mất hiệu lực. Mỗi lần thua là một lần lùi và làm lại từ pha 1, và mỗi vòng v1 tốn 4 lượt đi-về [C4]. Đơn vị tranh chấp là partition ◇, nên một partition chứa nhiều hàng "độc lập" vẫn nối đuôi nhau.

**Hệ thống xử lý tới đâu.** Lùi ngẫu nhiên và thử lại trong `cas_contention_timeout` = 1000 ms [C4]; Paxos v2 giảm số lượt đi-về mỗi vòng [C4][B1]. Không có hàng đợi công bằng.

**Phát hiện.** Theo dõi tỷ lệ timeout CAS và số lần đụng độ mỗi thao tác (metric contention của CAS ◇).

**Xử lý.** Giảm tranh chấp bằng mô hình dữ liệu (mỗi đối tượng cần CAS là một partition riêng); chuyển sang v2; nếu thật sự cần thứ tự nghiêm ngặt trên một khoá nóng thì đó là việc của một hệ có leader (Raft) hoặc hàng đợi, không phải Paxos không leader.

### 6.2 LWT timeout: "không biết" theo nghĩa đen

**Hiện tượng.** `INSERT … IF NOT EXISTS` trả timeout. Ứng dụng thử lại và nhận `[applied] = false` vì hàng đã tồn tại, với chính dữ liệu của lần thử đầu.

**Nguyên nhân.** Lần đầu có thể đã qua pha Propose trên một phần replica rồi coordinator hết hạn. Đề xuất đó nằm lại trong trạng thái Paxos. Thao tác `SERIAL` kế tiếp trên partition (kể cả lần thử lại, hoặc một lệnh đọc `SERIAL`) gặp đề xuất dở dang ở pha 1 và **hoàn tất nó** [D2]. Kết quả: lệnh bạn tưởng thất bại được commit bởi người khác.

**Giới hạn.** Không có cách nào từ phía client để huỷ một đề xuất dở.

**Xử lý.** Sau timeout, đọc lại ở mức `SERIAL` để buộc hoàn tất mọi thứ đang dở rồi mới quyết định; đưa một **định danh yêu cầu** vào dữ liệu (ví dụ cột `request_id`) để phân biệt "hàng đã tồn tại do chính tôi" với "do người khác".

### 6.3 Trộn LWT với ghi thường

**Hiện tượng.** `DELETE` (thường) → `INSERT … IF NOT EXISTS` → `SELECT` trả về rỗng dù `INSERT` báo applied.

**Nguyên nhân.** LWT dùng timestamp khác với thao tác thường (suy từ ballot của Paxos), nên trộn hai loại trên cùng partition có thể cho thứ tự gộp không như ý: tombstone của `DELETE` thường có thể mang timestamp **lớn hơn** timestamp của lệnh LWT đến sau và che nó. Tài liệu nêu chính chuỗi trên là chuỗi có thể hỏng, và chuỗi `DELETE … IF EXISTS` → `INSERT … IF NOT EXISTS` là chuỗi chạy đúng. [D2]

Mặt thứ hai: LWT không chặn ghi thường [D2]. Một `UPDATE` không điều kiện chen vào giữa pha Read và pha Commit của một LWT không bị phát hiện, và điều kiện `IF` đã kiểm tra trên dữ liệu cũ.

**Xử lý.** Quy tắc cứng: dữ liệu nào đã ghi bằng LWT thì **mọi** thao tác ghi lên nó, kể cả trong batch, đều dùng LWT; đọc cần tính đúng thì đọc ở `SERIAL`. [D2]

### 6.4 Batch bị dùng như bulk insert

**Hiện tượng.** Ứng dụng gom 500 `INSERT` vào các partition khác nhau trong một logged batch "cho nhanh". Coordinator quá tải, cảnh báo batch quá lớn, thỉnh thoảng lỗi.

**Nguyên nhân.** Logged batch nhiều partition làm **thêm việc**: ghi batchlog sang node khác trước, rồi coordinator phải giữ và điều phối toàn bộ mutation tới nhiều tập replica, rồi xoá batchlog [Y5]. Nó không tiết kiệm I/O ở replica; nó chỉ tiết kiệm lượt đi-về client–coordinator [M1] và dồn tải lên một coordinator. Ngưỡng 5 KiB / 50 KiB [C4] sẽ cảnh báo rồi từ chối.

**Xử lý.** Nạp dữ liệu bằng nhiều lệnh ghi đơn chạy song song (async) với prepared statement; batch chỉ cho (a) nhiều hàng của **cùng một partition**, hoặc (b) nhóm nhỏ mutation ở các bảng nhân bản phải đi cùng nhau.

### 6.5 Logged batch không có isolation và không rollback

**Hiện tượng.** Sau `APPLY BATCH` ghi đơn hàng vào ba bảng, một màn hình đọc thấy đơn trong bảng A mà chưa có trong bảng C. Hoặc: client nhận timeout, cho là thất bại, tạo đơn mới; về sau cả hai đơn đều hiện.

**Nguyên nhân.** Các mutation tới các tập replica khác nhau ở các thời điểm khác nhau; không có timestamp đọc chung để che phần chưa xong [M1]. Và một khi batch đã nằm trong batchlog, nó **sẽ** được phát lại cho tới khi áp xong [Y5]; timeout ở client không huỷ nó.

**Xử lý.** Thiết kế đọc chịu được trạng thái trung gian (bảng "nguồn sự thật" đọc trước, các bảng còn lại là chỉ mục có thể trễ); khoá của mọi hàng trong batch được sinh ở client để thử lại là ghi đè chính nó; khi bất biến xuyên bảng là bắt buộc thì cần giao dịch thật (Accord khi GA, hoặc hệ khác).

### 6.6 Counter đếm sai sau sự cố

**Hiện tượng.** Sau một đợt timeout, counter cao hơn số sự kiện thật vài phần trăm.

**Nguyên nhân.** Tăng counter không idempotent; client thử lại sau timeout mà lần đầu thực ra đã thành công [C6][M1]. Không có cách hỏi "lệnh +1 trước của tôi đã áp chưa".

**Giới hạn.** Bản chất kiểu dữ liệu, không phải lỗi cấu hình. Thêm vào đó xoá rồi dùng lại counter không đáng tin [C6]; chú thích yaml còn cảnh báo nên tắt counter cache nếu xoá counter và dựa vào `gc_grace_seconds` thấp. [C4]

**Xử lý.** Counter chỉ cho số liệu chấp nhận sai số (lượt xem, thống kê gần đúng). Số liệu phải chính xác: ghi **từng sự kiện** với khoá idempotent (ví dụ `event_id` trong clustering key) rồi tổng hợp khi đọc hoặc bằng job; hoặc dùng LWT trên một cột số thường nếu tần suất thấp.

### 6.7 Accord: đừng thiết kế hệ thống hôm nay dựa vào tính năng chưa GA

**Hiện tượng.** Đội thiết kế mô hình dữ liệu mới giả định "đã có giao dịch ACID nên không cần nghĩ tới lệch bảng".

**Thực tế đã kiểm chứng được.** (a) 6.0 mới có bản alpha [A1][C1]. (b) Cú pháp được chính tài liệu nháp ghi là có thể đổi, và nó liệt kê các câu hỏi còn mở: hành vi phân trang, mặc định của `accord.enabled`, bảng `mixed_reads` có tham gia giao dịch được không [A2]. (c) Hai nguồn mô tả mức isolation khác nhau: Instaclustr viết "strict serializable" [I2], bản nháp tài liệu viết "serializable" [A2]. (d) Các hạn chế trong bản nháp: không `USING TIMESTAMP`/`TTL`, không counter, không range, không `OR`, không prepared statement cho khối giao dịch, và một số consistency level (`LOCAL_QUORUM`, `LOCAL_SERIAL`, `EACH_QUORUM`…) không được chấp nhận [A2]. (e) Phải bật CMS trước, một bước khó đảo ngược [I2].

**Câu hỏi chưa có lời đáp trong nguồn tôi mở được.** Điều gì xảy ra khi ghi **không** giao dịch vào bảng `transactional_mode = full`; độ trễ thực tế ở topology nhiều datacenter; chi phí vận hành của nhật ký Accord.

**Xử lý.** Thiết kế cho 5.0 bằng các công cụ ở mục 2–4. Dùng Accord trong môi trường thử để học mô hình "giao dịch một khối". Kiểm tra lại trạng thái phát hành và tài liệu chính thức trước khi đưa vào kế hoạch production.

---

## 7. Lab

> [!info] Chưa chạy
> Sandbox không cài được Cassandra/ScyllaDB (máy chủ tải về và kho Maven bị chặn, không có Docker daemon). **Không lệnh nào dưới đây được chạy**; kết quả ghi kèm là **kỳ vọng theo tài liệu**. Các lab 1–4 chạy được trên một node Cassandra 5.0; lab 5 cần bản 6.0 alpha.

```sql
-- Lab 1: compare-and-set
CREATE TABLE lab.users (email text PRIMARY KEY, id int, request_id uuid);
INSERT INTO lab.users (email, id) VALUES ('a@x.vn', 1) IF NOT EXISTS;   -- kỳ vọng: [applied] = True
INSERT INTO lab.users (email, id) VALUES ('a@x.vn', 2) IF NOT EXISTS;   -- kỳ vọng: [applied] = False, kèm hàng hiện có
UPDATE lab.users SET id = 3 WHERE email = 'a@x.vn' IF id = 1;           -- True
SERIAL CONSISTENCY SERIAL;  CONSISTENCY SERIAL;
SELECT * FROM lab.users WHERE email = 'a@x.vn';                         -- đọc linearizable

-- Lab 2: trộn ghi thường và LWT (mục 6.3). Lặp nhiều lần; kết quả phụ thuộc timestamp.
DELETE FROM lab.users WHERE email = 'b@x.vn';
INSERT INTO lab.users (email, id) VALUES ('b@x.vn', 9) IF NOT EXISTS;
SELECT * FROM lab.users WHERE email = 'b@x.vn';      -- có thể rỗng dù applied = True

-- Lab 3: thứ tự trong batch (mục 3.4)
CREATE TABLE lab.t (k int PRIMARY KEY, v text);
BEGIN BATCH
  INSERT INTO lab.t (k, v) VALUES (1, 'x');
  DELETE FROM lab.t WHERE k = 1;
  INSERT INTO lab.t (k, v) VALUES (1, 'y');
APPLY BATCH;
SELECT * FROM lab.t WHERE k = 1;     -- ba lệnh cùng timestamp; ghi lại kết quả bạn thấy và giải thích bằng quy tắc hoà

-- Lab 4: counter
CREATE TABLE lab.pv (page text PRIMARY KEY, views counter);
UPDATE lab.pv SET views = views + 1 WHERE page = '/home';
INSERT INTO lab.pv (page, views) VALUES ('/x', 1);   -- kỳ vọng: lỗi, INSERT không dùng cho counter
ALTER TABLE lab.pv ADD note text;                    -- kỳ vọng: lỗi, không trộn counter với cột thường
```

```bash
# Lab 1b: đo chi phí. TRACING ON trong cqlsh rồi so số thông điệp của
#   INSERT thường   với   INSERT ... IF NOT EXISTS
# kỳ vọng với paxos_variant v1: thấy các bước prepare / read / propose / commit.
# Đổi paxos_variant: v2 (theo đúng quy trình trong cassandra.yaml) rồi so lại.
```

```sql
-- Lab 5 (Cassandra 6.0 alpha, cú pháp theo bản nháp tài liệu; có thể đã đổi)
CREATE TABLE lab.seats (show int, seat text, owner text, PRIMARY KEY (show, seat))
  WITH transactional_mode = 'full';
CREATE TABLE lab.tickets_by_user (user text, show int, seat text, PRIMARY KEY (user, show, seat))
  WITH transactional_mode = 'full';
-- chạy khối giao dịch ở mục 5.2 từ hai phiên cqlsh đồng thời với hai user khác nhau:
-- kỳ vọng đúng một phiên ghi được, và hai bảng luôn khớp nhau.
```

---

## 8. Hiểu lầm thường gặp

> [!question]- "Lightweight nghĩa là rẻ?"
> "Nhẹ" so với giao dịch ACID đầy đủ, không so với ghi thường. Mặc định 5.0 là khoảng 4 lượt đi-về mỗi lệnh ghi có điều kiện. [C4][D2]

> [!question]- "BATCH là transaction của Cassandra?"
> Logged batch chỉ cho "cuối cùng tất cả được áp". Không isolation giữa partition, không rollback. Tài liệu ghi rõ nó không tương đương giao dịch SQL. [M1]

> [!question]- "Gom vào batch thì nhanh hơn?"
> Chỉ đúng với nhiều hàng **cùng partition**. Nhiều partition trong logged batch là thêm batchlog và dồn tải lên coordinator.

> [!question]- "LWT khoá hàng lại nên ghi thường phải chờ?"
> Không. LWT chỉ cạnh tranh với LWT khác; ghi thường đi thẳng. [D2]

> [!question]- "Timeout LWT nghĩa là không được áp?"
> Có thể đã được chấp nhận một phần và sẽ được proposer kế tiếp hoàn tất. Phải đọc lại ở `SERIAL`.

> [!question]- "Cassandra 5 có giao dịch ACID nhờ Accord?"
> Không. Accord thuộc 6.0, hiện ở alpha. [A1][C1]

> [!question]- "Có Accord rồi thì viết giao dịch như với JDBC?"
> Theo bản nháp tài liệu, giao dịch là một khối `BEGIN TRANSACTION … COMMIT TRANSACTION` gửi một lần, không tương tác; logic rẽ nhánh giới hạn trong `IF` với phép so sánh nối bằng `AND`. [A2]

---

## 9. Tự kiểm tra

> [!question]- Câu 1. RF = 3, một replica chết. `INSERT … IF NOT EXISTS` có chạy được không? Hai replica chết thì sao?
> Một replica chết: được, vì mỗi pha Paxos chỉ cần quorum (2/3). Hai replica chết: không; không thể đạt quorum cho Prepare.

> [!question]- Câu 2. Vì sao hai LWT trên hai hàng khác nhau trong cùng một partition vẫn làm chậm nhau?
> Trạng thái Paxos gắn với partition, nên hai đề xuất tranh cùng một "ô" đồng thuận dù chạm hai hàng khác nhau.

> [!question]- Câu 3. Batch gồm 3 `INSERT` vào cùng partition `customer_id = 42` của một bảng. Có batchlog không? Có isolation không?
> Không batchlog: logged batch một partition được chuyển thành unlogged. Có isolation trên từng replica: cả ba là một mutation.

> [!question]- Câu 4. Client gửi logged batch 2 bảng, nhận `WriteTimeout`. Hai trạng thái cuối có thể là gì? Trạng thái nào **không** thể xảy ra về lâu dài?
> Hoặc batch chưa kịp vào batchlog và không gì được áp; hoặc đã vào batchlog và cuối cùng **cả hai** bảng được áp. Về lâu dài không thể có trạng thái chỉ một bảng được áp (trạng thái đó chỉ tồn tại tạm thời).

> [!question]- Câu 5. Vì sao không thể làm counter idempotent bằng cách thử lại với cùng timestamp như ghi thường?
> Ghi thường là "gán giá trị", gộp bằng LWW nên lặp lại vô hại. Tăng counter là "cộng thêm" dựa trên giá trị đọc tại replica; lặp lại là cộng hai lần, và không có định danh thao tác để khử trùng.

> [!question]- Câu 6. Nêu hai khác biệt về mô hình lập trình giữa một khối giao dịch Accord và một transaction PostgreSQL.
> (1) Không tương tác: toàn bộ đọc, điều kiện, ghi gửi trong một khối. (2) Đọc bị giới hạn ở tra theo khoá trả tối đa một hàng mỗi `LET`; không range, không aggregate; điều kiện chỉ là so sánh nối `AND`. [A2]

---

## 10. Checklist thực hành

- [ ] Liệt kê mọi chỗ dùng LWT; mỗi chỗ có ước lượng mức tranh chấp trên cùng partition.
- [ ] Dữ liệu ghi bằng LWT không bao giờ bị ghi bằng lệnh thường; đọc cần tính đúng dùng `SERIAL`.
- [ ] Mã xử lý timeout của LWT đọc lại trạng thái thay vì giả định thất bại.
- [ ] Biết cụm đang chạy `paxos_variant` nào; có kế hoạch chuyển v2 theo quy trình trong yaml.
- [ ] Không có logged batch nhiều partition dùng để nạp dữ liệu; batch lớn bị guardrail chặn sớm ở môi trường thử.
- [ ] Mọi mutation trong batch idempotent.
- [ ] Counter chỉ dùng cho số liệu chịu được sai số; số liệu chính xác đi theo mô hình sự kiện.
- [ ] Không có hạng mục production nào phụ thuộc Accord cho tới khi 6.0 GA và tài liệu chính thức được đối chiếu.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/08-Wide-Column/WC-01-Wide-Column-Mo-Hinh-Du-Lieu-Partition-Va-Clustering]] · [[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]] · [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair]]
- ScyllaDB (kể cả cách nó xử lý LWT và nhất quán mạnh trên tablets) là chủ đề bài WC-05 của track.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| 5.0.9 GA; chưa có 6.0 GA trên trang tải về | C1 |
| Băng thông báo docs trỏ tới 6.0-alpha2 | C2 |
| `paxos_variant` các giá trị, số lượt đi-về, mặc định v1, v2 khuyên dùng, quy trình chuyển; `cas_contention_timeout` 1000 ms; `batchlog_replay_throttle`, `batchlog_endpoint_strategy`; ngưỡng batch 5/50 KiB và 10 partition; `counter_write_request_timeout`, `concurrent_counter_writes` và chú thích đọc-trước, `counter_cache_size` và cảnh báo | C4 |
| Kiểu counter: 64-bit, chỉ tăng/giảm, ràng buộc bảng, không TTL, xoá không đáng tin, không idempotent | C6 |
| `IF`/`IF NOT EXISTS` dùng Paxos, chi phí; INSERT/UPDATE không biết hàng có tồn tại; batch: logged/unlogged/counter, isolation trong một partition, chuyển unlogged khi một partition, không tương đương SQL transaction, timestamp chung và thứ tự; INSERT không dùng cho counter | M1 |
| LWT linearizable bằng Paxos; batchlog và nhân bản sang node khác | Y5 |
| Bốn pha và bốn lượt đi-về; đọc `SERIAL` hoàn tất giao dịch dở; LWT chỉ chặn LWT; không trộn với ghi thường và chuỗi ví dụ | D2 (tài liệu Cassandra 3.x của DataStax) |
| Cải tiến Paxos ở 4.1: giảm nửa số lượt, +50%, linearizable qua range movement | B1 |
| 6.0-alpha1 ngày 21/03/2026 | A1 |
| Ngữ pháp và ràng buộc khối giao dịch, `transactional_mode`, ảnh chụp tại `executeAt`, các câu hỏi còn mở | A2 (**bản nháp không chính thức**) |
| Accord: không leader, HLC + node ID, thứ tự theo timestamp, reorder buffer, fast path một lượt, electorate; "strict serializable"; cần CMS và các bước; LWT giới hạn một partition và vẫn hoạt động | I2 (blog nhà cung cấp) |
| Accord là khung giao dịch tổng quát, ACID trên bảng giao dịch | I1 (blog nhà cung cấp) |
| ScyllaDB 2026.3: strong consistency experimental bằng Raft theo tablet | S2 |
| Paxos; Accord | Lamport, *Paxos Made Simple* (2001); Elliott Smith và cộng sự, *Fast General Purpose Transactions in Apache Cassandra* (CEP-15). Trích theo tên, **không mở trong đợt này** |
| ◇ Coordinator phải hoàn tất đề xuất dở ở pha Prepare; `LOCAL_SERIAL`; mức serial cho pha Paxos và mức thường cho commit; đơn vị Paxos là partition; batch một partition là một mutation; hoà timestamp nghiêng về tombstone; cơ chế counter đọc-rồi-ghi ở một replica rồi nhân bản; chi tiết pha PreAccept/Accept/Commit/Execute của Accord; tên metric CAS; cột `[applied]` trong cqlsh | Kiến thức nền, **chưa mở nguồn đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — *Downloading Cassandra*: https://cassandra.apache.org/_/download.html
- **C2** — Cassandra 5.0 docs, *Data Definition (DDL)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/ddl.html
- **C4** — `cassandra.yaml` nhánh `cassandra-5.0`: https://raw.githubusercontent.com/apache/cassandra/cassandra-5.0/conf/cassandra.yaml
- **C6** — Cassandra 5.0 docs, *Data Types*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/types.html
- **M1** — Cassandra 5.0 docs, *Data Manipulation (DML)*: https://cassandra.apache.org/doc/latest/cassandra/developing/cql/dml.html
- **Y5** — Cassandra 5.0 docs, *Guarantees*: https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html
- **D2** — DataStax docs (Cassandra 3.x), *How do I accomplish lightweight transactions with linearizable consistency?*: https://docs.datastax.com/en/cassandra-oss/3.x/cassandra/dml/dmlLtwtTransactions.html
- **B1** — Apache Cassandra blog, *Cassandra 4.1 is here* (13/12/2022): https://cassandra.apache.org/_/blog/Cassandra-4.1-is-here.html
- **A1** — ASF Release catalog, Cassandra 6.0-alpha1: https://release-catalog.apache.org/cassandra/6.0-alpha1/index.html
- **A2** — Bản nháp tài liệu Cassandra 6 (không chính thức), *CQL Transaction Reference*: https://pmcfadin.github.io/cassandra6-docs-workzone/developers/draft/cql/txn-reference.html
- **I1** — Instaclustr, *What's new in Cassandra 6?* (14/05/2026): https://www.instaclustr.com/blog/whats-new-in-cassandra-6-a-roundup-of-features-for-users-and-operators/
- **I2** — Instaclustr, *Apache Cassandra 6 Accord transactions: what you need to know* (24/04/2026): https://www.instaclustr.com/blog/apache-cassandra-6-accord-transactions-what-you-need-to-know/
- **S2** — ScyllaDB blog, *ScyllaDB 2026.3* (08/09/2026): https://www.scylladb.com/2026/09/08/scylladb-2026-3/

> Lưu ý trung thực: (1) Toàn bộ lab **chưa chạy**. Riêng lab 3 tôi cố ý không ghi kết quả kỳ vọng vì nó phụ thuộc quy tắc phân xử hoà timestamp mà tôi chưa đối chiếu nguồn. (2) Phần Accord dựa trên **nguồn thứ cấp**: một bản nháp tài liệu tự nhận là không chính thức và hai bài blog nhà cung cấp. Tài liệu 6.0-alpha2 của Apache chặn công cụ đọc của tôi; bài báo Accord và trang CEP-15 không được mở. Mô tả các pha giao thức (PreAccept, Accept, Commit, Execute) là hiểu biết nền của tôi về bài báo, đánh dấu ◇. (3) **Mâu thuẫn giữa nguồn:** bài Instaclustr dùng `COMMIT TRANSACTION` ở ví dụ nhưng viết "END TRANSACTION" ở một đoạn khác; bản nháp dùng `COMMIT TRANSACTION`. Mức isolation được gọi là "strict serializable" ở một nguồn và "serializable" ở nguồn kia. (4) Mô tả bốn pha Paxos lấy từ tài liệu 3.x; số lượt đi-về của từng biến thể lấy từ chú thích `cassandra.yaml` 5.0 (ghi "khoảng 4 lượt cho ghi, 3 cho đọc" với v1). (5) Tôi không tìm được trong các nguồn đã mở mô tả chính thức về cơ chế bên trong của counter ngoài chú thích "đọc giá trị hiện tại trước khi tăng"; phần còn lại đánh dấu ◇. (6) Ngày phát hành của 6.0-alpha2 không được xác minh.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-03-Wide-Column-Phan-Tan-Token-Ring-Consistency-Repair|WC-03 Phân tán: token ring, tunable consistency và ba cơ chế sửa replica]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/08-Wide-Column/WC-05-ScyllaDB-Shard-Per-Core-IO-Scheduler-Tablets|WC-05 ScyllaDB: shard-per-core, I/O scheduler trong userspace và tablets]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/17-Log/LOG-03-Ledger-Du-Lieu-Chong-Sua-Hash-Chain-Merkle-Tree|LOG-03 Ledger và dữ liệu chống sửa: hash chain, Merkle tree]] · [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
