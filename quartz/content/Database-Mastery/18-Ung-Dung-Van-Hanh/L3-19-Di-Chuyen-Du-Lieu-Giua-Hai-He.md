---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, l3, migration, dual-write, backfill, cdc, reconciliation, cutover]
aliases: [Di chuyển dữ liệu, Data migration, Dual write, Backfill, Đối soát dữ liệu, Cutover]
---

# L3-19 — Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover

> **Bài này dành cho ai?** Bạn phải chuyển một hệ đang chạy sang database khác, schema khác hoặc cụm khác, mà không được dừng lâu và không được mất hay sai một bản ghi.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3. Khác biệt giữa các engine (kiểu dữ liệu, mã trong database) xem [[Database-Mastery/03-Relational/So-Sanh/REL-X-09-Chuyen-Doi-Giua-Cac-Engine]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao dual write trong ứng dụng không tự đảm bảo hai hệ giống nhau?
> 2. Backfill làm dữ liệu đã xoá sống lại bằng cách nào?
> 3. CDC giải quyết gì mà dual write không giải quyết?
> 4. Đối soát hai hệ đang thay đổi liên tục thế nào?
> 5. Cutover đúng thứ tự gồm những bước gì?
> 6. Sau cutover muốn quay lại thì cần chuẩn bị gì **từ trước**?

> [!summary] TL;DR (7 dòng)
> 1. Di chuyển = **sao chép ban đầu** + **bắt kịp thay đổi** + **chứng minh giống nhau** + **đổi đích ghi** + **đường lui**.
> 2. Ghi hai nơi không có giao dịch chung: một bên thành công, một bên lỗi, hoặc thứ tự hai bên khác nhau.
> 3. Ưu tiên lấy thay đổi từ **log** của hệ nguồn (CDC), vì log có thứ tự commit.
> 4. Backfill phải **idempotent** và không được ghi đè dữ liệu mới hơn, kể cả lệnh xoá.
> 5. Đối soát theo lát, so checksum, rồi khoan vào lát lệch; kiểm lại trước khi kết luận.
> 6. Cutover: chặn ghi, drain, đặt sequence, đổi đích, mở ghi. Một người ghi tại một thời điểm.
> 7. Đường lui = sao chép ngược chạy sẵn trước khi mở ghi ở hệ mới.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> PostgreSQL theo tài liệu `REL_18_STABLE`; lab trên **16.16**. PostgreSQL 19 đã phát hành (release notes ghi 2026-11-19) và thêm đồng bộ sequence cho logical replication (xem mục 3.2); hãy đối chiếu đúng phiên bản đích. Debezium, gh-ost theo nhánh mặc định của repo.

---

## 0. Ẩn dụ: chuyển kho khi vẫn bán hàng

Bạn chuyển hàng từ kho cũ sang kho mới trong khi đơn vẫn về. Chép sổ kiểm kê hôm thứ hai rồi mang sang thì hôm thứ ba đã sai. Bạn cần: một đợt chở lớn, một người đi theo ghi lại **mọi phiếu xuất nhập theo đúng thứ tự**, một đợt kiểm đếm đối chiếu, và một khoảnh khắc ngắn đóng cửa để chuyển quầy thu ngân.

---

## 1. Chọn chiến lược

| Chiến lược | Cách làm | Downtime | Rủi ro chính |
|---|---|---|---|
| Dump và nạp | Dừng ghi, xuất, nạp, đổi | Theo kích thước dữ liệu | Cửa sổ quá dài |
| Dual write ở ứng dụng + backfill | Ứng dụng ghi cả hai, job chép phần cũ | Rất ngắn | Lệch âm thầm |
| Snapshot + CDC | Chép ảnh đầu, áp log thay đổi | Ngắn | Vận hành pipeline, khác biệt kiểu dữ liệu |
| Replication gốc của engine | Physical hoặc logical replication | Ngắn | Ràng buộc phiên bản và hạn chế của cơ chế |
| Outbox | Ứng dụng ghi sự kiện cùng giao dịch, consumer dựng hệ mới | Ngắn | Chỉ bao phủ đường ghi đã sửa |

Nếu dump/nạp vừa cửa sổ bảo trì thì **chọn nó**: ít trạng thái, ít lỗi nhất.

![[Database-Mastery/assets/dbm-l3-19-01-sau-pha.svg]]

---

## 2. Dual write: mẫu phổ biến và giới hạn

Stripe mô tả mẫu bốn bước cho một cuộc di chuyển online: (1) ghi vào cả nơi cũ và mới, đồng thời backfill; (2) chuyển mọi đường **đọc** sang nơi mới; (3) chuyển mọi đường **ghi** sang chỉ nơi mới; (4) xoá dữ liệu và code cũ. Trước khi chuyển đọc, họ so kết quả hai đường code bằng thư viện Scientist và chạy job đối chiếu offline cho phần backfill [STR].

Điều cần hiểu: hai lệnh ghi vào hai database **không có giao dịch chung**.

```
 app: ghi CŨ  ✔      app: ghi MỚI  ✘ (timeout)        → lệch: mới thiếu
 app: ghi MỚI ✔      app: ghi CŨ  ✘ / rollback        → lệch: mới thừa
 request A: CŨ=1 ─────────────── MỚI=1
 request B:        CŨ=2 ── MỚI=2                       → CŨ=2, MỚI=1: sai thứ tự
```

Trường hợp thứ ba không sinh ra lỗi nào. Muốn chặn phải có **version** theo hàng (hệ nguồn cấp) và hệ đích chỉ nhận version lớn hơn; hoặc 2PC (hiếm khi khả dụng và có cái giá riêng, xem [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan]]). Ngoài ra, mọi đường ghi phải được sửa: job batch, script vận hành, trigger, thao tác tay đều hay bị sót.

Dual write hợp khi hệ mới có **mô hình khác hẳn** và logic ánh xạ nằm trong ứng dụng. Khi đó vẫn nên đối soát và sửa lệch liên tục.

---

## 3. CDC: lấy thay đổi từ log

Log của database (WAL, binlog, redo) ghi mọi thay đổi **đã commit**, bất kể đến từ đường code nào, theo một thứ tự. CDC đọc log và áp vào đích ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]], [[Microservices-Patterns/Debezium-CDC-Deep-Dive]]).

### 3.1 Ghép snapshot với stream

Cách cổ điển: ghi lại vị trí log, chụp snapshot nhất quán tại đó, nạp, rồi áp log từ vị trí đó. Nhược điểm: snapshot lớn giữ transaction dài và khó chạy tiếp khi lỗi.

**DBLog** (Netflix) xen kẽ sự kiện log với các lô `SELECT` trực tiếp từ bảng nhờ **watermark**: log vẫn chảy trong khi chép, chép theo chunk có lưu tiến độ, tạm dừng và chạy tiếp được, không khoá bảng [DBL]. Debezium có *incremental snapshot* theo ý tưởng này, với cửa sổ snapshot để giải quyết va chạm giữa hàng đọc được và sự kiện cùng khoá; connector PostgreSQL còn có biến thể read-only dùng transaction ID làm watermark (cần PostgreSQL 13 trở lên) [DEB].

```
 log:   ... e1  e2 [LOW] e3(k=7)  e4  [HIGH] e5 ...
 chunk:            SELECT k 1..10 chạy ở giữa hai watermark
 luật:  khoá nào xuất hiện trong log giữa LOW và HIGH (k=7) → bỏ bản đọc từ chunk, giữ sự kiện log
```

### 3.2 Logical replication của PostgreSQL: đọc kỹ phần hạn chế

Tài liệu nêu [LR]: **schema và DDL không được nhân bản**; **dữ liệu sequence không được nhân bản** (giá trị trong cột thì có, bản thân sequence ở đích vẫn ở giá trị đầu); large object không được nhân bản; chỉ nhân bản bảng (kể cả partitioned), không view hay materialized view. Khi đích có ghi riêng, dữ liệu vi phạm ràng buộc làm replication **dừng** vì conflict; `UPDATE`/`DELETE` không tìm thấy hàng thì bị bỏ qua [LR].

Đó là hành vi tới bản 18. **PostgreSQL 19** đồng bộ được giá trị sequence (`CREATE PUBLICATION ... FOR ALL SEQUENCES`, rồi `ALTER SUBSCRIPTION ... REFRESH SEQUENCES`), nhưng đồng bộ theo từng lần gọi, không liên tục; DDL vẫn không được nhân bản [LR19].

---

## 4. Backfill đúng cách

Backfill là job dài, sẽ bị ngắt, sẽ chạy lại. Yêu cầu:

1. **Phân lô theo khoá** (keyset), không dùng `OFFSET` ([[Database-Mastery/04-Toi-Uu-Truy-Van/QO-04-Pagination]]).
2. **Idempotent**: upsert, chạy lại một lô không đổi kết quả ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-20-ETL-ELT-Va-Nap-Lo-Lon]]).
3. **Checkpoint** vị trí bền vững.
4. **Điều tiết** theo replica lag, latency nguồn.
5. **Không thắng dữ liệu mới hơn** (version hoặc thứ tự log).

![[Database-Mastery/assets/dbm-l3-19-02-dua-backfill.svg]]

---

## 5. Đối soát

So từng hàng giữa hai hệ đang thay đổi vừa chậm vừa cho nhiều báo động giả. Cách làm thực tế:

1. Chia không gian khoá thành lát; với mỗi lát tính `count` và một checksum gộp **không phụ thuộc thứ tự**.
2. Chỉ lát lệch mới so từng hàng.
3. Hàng lệch được **kiểm lại** sau vài giây: đa số là độ trễ.
4. Ghi kết quả vào sổ: lát, thời điểm, số lệch, loại (thiếu, thừa, khác giá trị).

`pt-table-checksum` là ví dụ cho MySQL replication: cắt bảng theo index thành chunk, chạy câu checksum trên nguồn, để chính câu lệnh đó nhân bản (statement-based) và thực thi lại trên replica, rồi so; hàm mặc định CRC32 nhanh nhưng dễ va chạm [PTC]. Vitess có VDiff so từng hàng giữa nguồn và đích, báo thiếu, thừa, lệch, và chạy tiếp được; tài liệu lưu ý kết quả khi resume có thể sai nếu hai bên khác collation [VD].

Khi hai hệ khác engine, phải **chuẩn hoá trước khi băm**: múi giờ, độ chính xác timestamp, số thập phân, chuỗi rỗng và NULL, khoảng trắng đuôi, chuẩn Unicode ([[Database-Mastery/03-Relational/So-Sanh/REL-X-07-Ngu-Nghia-Khac-Nhau-Kieu-NULL-Chuoi-Collation]]). Đối soát thêm ở mức **bất biến nghiệp vụ** (tổng tiền theo ngày, số đơn theo trạng thái) để bắt lỗi ánh xạ mà checksum cùng logic không thấy.

---

## 6. Những vấn đề hóc búa

### 6.1 Backfill ghi đè và hồi sinh

**Hiện tượng.** Một số bản ghi "quay về trạng thái cũ"; bản ghi đã xoá xuất hiện lại.
**Nguyên nhân.** Giữa lúc backfill đọc và lúc ghi, hàng đã đổi. Upsert mù ghi đè bằng dữ liệu cũ.
**Giới hạn của version guard.** `ON CONFLICT DO UPDATE ... WHERE orders.version < excluded.version` chặn được ghi đè, nhưng hàng đã **xoá** không còn để so, nên vẫn được chèn lại (lab xác nhận).
**Xử lý.** Đích giữ tombstone (xoá mềm trong giai đoạn di chuyển), hoặc áp backfill và thay đổi qua **một luồng có thứ tự** với watermark, hoặc backfill xong rồi mới bật apply từ vị trí log ghi trước khi chép.
**Phát hiện.** Đối soát tìm hàng "thừa ở đích".

### 6.2 Áp thay đổi song song làm đảo thứ tự

**Hiện tượng.** Đích thỉnh thoảng giữ giá trị áp chót.
**Nguyên nhân.** Chia partition theo khoá không ổn định, đổi số partition giữa chừng, hoặc retry một message cũ sau khi message mới đã áp.
**Xử lý.** Partition theo khoá chính, apply idempotent có version hoặc LSN; giao dịch nhiều bảng có thể cần ranh giới giao dịch từ CDC, nếu không đích sẽ tạm thời vi phạm FK.
**Phát hiện.** Lưu vị trí nguồn đã áp trên từng hàng.

### 6.3 Sequence và khoá tự tăng

**Hiện tượng.** Mở ghi ở hệ mới, `INSERT` đầu tiên báo trùng khoá.
**Nguyên nhân.** Sequence không được nhân bản [LR]; dữ liệu có id tới 100000 nhưng sequence vẫn ở 1.
**Xử lý.** Trong cửa sổ cutover, sau khi drain, đặt `setval` cho mọi sequence cao hơn max, chừa khoảng đệm cho đường lui (nếu cả hai phía là PostgreSQL 19 có thể dùng `REFRESH SEQUENCES` [LR19]). Chiến lược khoá không phụ thuộc nơi sinh: [[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]].
**Phát hiện.** Script liệt kê mọi sequence/identity, so với `max(id)` của cột dùng nó.

### 6.4 DDL trong lúc đang nhân bản

**Hiện tượng.** Replication dừng; nguồn đầy đĩa dần.
**Nguyên nhân.** DDL không nhân bản; đích thiếu cột làm apply worker lỗi và khởi động lại liên tục [LR]; slot giữ WAL chưa được xác nhận ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production]]).
**Xử lý.** Đóng băng schema trong thời gian di chuyển; nếu buộc đổi, thêm cột ở **đích trước** (tài liệu khuyên áp thay đổi cộng thêm ở subscriber trước) [LR]. Cảnh báo theo dung lượng slot giữ và trạng thái `active`.

### 6.5 Cutover: hai người cùng ghi

**Hiện tượng.** Sau đổi endpoint, một số instance ứng dụng còn ghi vào hệ cũ.
**Nguyên nhân.** Connection pool giữ kết nối cũ, DNS cache, job định kỳ, consumer quên cấu hình.
**Xử lý.** Chặn ghi **ở database cũ** (thu quyền, chế độ read-only, chấm dứt session), không chỉ đổi cấu hình ứng dụng. Thứ tự: chặn ghi → xác nhận không còn giao dịch ghi → đợi đích áp tới vị trí log cuối → đặt sequence → bật sao chép ngược → đổi endpoint → mở ghi.
**So sánh.** gh-ost giải bài toán tương tự ở phạm vi một bảng: cut-over nguyên tử hai bước, một kết nối giữ lock trong khi kết nối khác chờ `RENAME`, có bảng "sentry" chặn rename chạy sớm; thất bại thì tự quay về trạng thái trước cut-over [GH].
**Đo.** Thời gian chặn ghi trong diễn tập là downtime thật; lag phải gần 0 trước khi bắt đầu.

### 6.6 Đường lui không tồn tại

**Hiện tượng.** Một ngày sau cutover, hệ mới chậm; muốn quay lại nhưng hệ cũ thiếu một ngày dữ liệu.
**Xử lý.** Trước khi mở ghi ở hệ mới, bật sao chép ngược mới → cũ từ đúng vị trí đó, giữ chạy đủ một chu kỳ nghiệp vụ; diễn tập cả đường quay lại. Lưu ý vòng lặp: không để hai chiều cùng chạy trên cùng dữ liệu nếu công cụ không lọc được nguồn gốc. Định nghĩa trước **điểm không quay lại** (khi schema mới bắt đầu chứa dữ liệu hệ cũ không biểu diễn được).

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, 2026-12-24, hai database `src`, `dst` trong cùng một cụm, `wal_level=logical`, 100 000 đơn hàng.

```sql
-- cả hai database
CREATE TABLE orders(id bigserial PRIMARY KEY, status text NOT NULL,
                    amount int NOT NULL, version int NOT NULL DEFAULT 1);
```

**Đua backfill** (mô phỏng tuần tự đúng thứ tự xen kẽ): export `id 1..1000` từ `src`; sau đó đổi hàng 42 thành `PAID` v2 và xoá hàng 43 ở cả hai; rồi nạp lô cũ vào `dst` bằng upsert.

| Biến thể | Hàng 42 | Hàng 43 (đã xoá) |
|---|---|---|
| Upsert mù | quay về `NEW` v1 | sống lại |
| Có `WHERE orders.version < excluded.version` | giữ `PAID` v2 | **vẫn sống lại** |

**Đối soát theo lát:**

```sql
SELECT id/10000 AS b, count(*) n,
       sum(hashtextextended(row(id,status,amount,version)::text, 0)::numeric) h
FROM orders GROUP BY 1 ORDER BY 1;
```

Sửa lén một hàng ở đích (`amount+1` cho id 54321): chỉ lát 5 lệch checksum (count vẫn bằng nhau); so từng hàng trong lát 5 ra đúng id đó.

**Logical replication:**

```sql
-- src
CREATE PUBLICATION p FOR TABLE orders;
SELECT pg_create_logical_replication_slot('mig', 'pgoutput');
-- dst (cùng cụm nên tạo slot riêng trước)
CREATE SUBSCRIPTION s CONNECTION '... dbname=src' PUBLICATION p
  WITH (create_slot = false, slot_name = 'mig');
```

Quan sát: đích nhận đủ 99 999 hàng, `max(id)` = 100000, nhưng `orders_id_seq` ở đích vẫn `1`; `INSERT` thử báo `duplicate key ... (id)=(1)`. Sau đó `ALTER TABLE orders ADD COLUMN note text` chỉ ở nguồn rồi cập nhật một hàng: log đích báo `missing replicated column: "note"`, slot chuyển `active = f` và đang giữ khoảng 9 MB WAL. Thêm cột ở đích, replication tự chạy tiếp và hàng đó có `note = 'x'`. Cuối cùng `DROP SUBSCRIPTION` xoá luôn slot.

Chưa chạy: Debezium, gh-ost, `pt-table-checksum`, VDiff.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Dual write trong một khối `@Transactional` là nguyên tử"
> Transaction manager của một database không bao được database kia.

> [!question]- "Số hàng bằng nhau là giống nhau"
> Lab cho thấy count khớp mà một giá trị khác. Cần checksum và bất biến nghiệp vụ.

> [!question]- "CDC nên không cần đối soát"
> Sai cấu hình publication, bỏ qua conflict, ánh xạ kiểu sai, `TRUNCATE` bị bỏ qua (connector PostgreSQL của Debezium mặc định `skipped.operations=t` [DEB]; logical replication của PostgreSQL thì mặc định có phát `TRUNCATE` [CP]): đều chỉ lộ ra khi đối soát.

> [!question]- "Cutover là đổi connection string"
> Đó là một trong sáu bước.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Vì sao thứ tự "ghi vị trí log → snapshot" đúng, còn "snapshot → ghi vị trí log" sai?
> Thay đổi xảy ra giữa hai bước sẽ không nằm trong snapshot lẫn phần log được áp. Ghi vị trí trước thì có thể áp trùng, nên apply phải idempotent.

> [!question]- Câu 2. Lag = 0 có nghĩa đã an toàn để cutover chưa?
> Chưa: còn phải chặn ghi rồi mới đo lag, đặt sequence, đối soát sạch, và có đường lui.

> [!question]- Câu 3. Checksum bằng tổng các hash từng hàng có nhược điểm gì?
> Không phụ thuộc thứ tự (tốt) nhưng về lý thuyết có thể va chạm; hai lỗi bù nhau rất hiếm nhưng không phải không thể. Bổ sung tổng nghiệp vụ hoặc đổi seed ở lần kiểm sau.

> [!question]- Câu 4. Vì sao đối soát báo lệch rồi tự hết?
> Hai lần đọc ở hai thời điểm của hệ đang ghi. Kiểm lại, hoặc so tại cùng vị trí log.

---

## 10. Checklist

- [ ] Liệt kê **mọi** đường ghi vào dữ liệu (kể cả batch, script, trigger).
- [ ] Chọn nguồn thứ tự: log hay version; backfill không thắng được thay đổi mới và lệnh xoá.
- [ ] Danh sách những thứ cơ chế sao chép **không** mang theo: DDL, sequence, quyền, job, function.
- [ ] Đối soát tự động chạy liên tục, có sổ kết quả.
- [ ] Đã diễn tập cutover và rollback trên bản sao đủ lớn, có đo thời gian.
- [ ] Chặn ghi hệ cũ ở mức database.
- [ ] Sao chép ngược sẵn sàng; tiêu chí quyết định quay lại được viết ra.
- [ ] Sau thời gian giữ: xoá slot, pipeline, quyền, và dữ liệu cũ theo chính sách ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu]]).

---

## Chuỗi tri thức liên quan

- [[Microservices-Patterns/Transactional-Outbox]]
- [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search]] — cùng bài toán dual write, đích là search engine.
- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate]]

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Bốn bước dual writing, Scientist | STR |
| DBLog watermark | DBL |
| Debezium incremental snapshot, read-only | DEB |
| Hạn chế logical replication, conflict | LR |
| Đồng bộ sequence ở PostgreSQL 19 | LR19 |
| Thao tác mặc định của publication | CP |
| `pt-table-checksum` | PTC |
| VDiff | VD |
| Cut-over của gh-ost | GH |
| Kết quả lab | Tôi chạy trên PG 16.16 |

## Danh mục nguồn

- **STR** — Stripe, *Online migrations at scale*: https://stripe.com/blog/online-migrations
- **DBL** — *DBLog: A Watermark Based Change-Data-Capture Framework*: https://arxiv.org/abs/2010.12597
- **DEB** — Debezium, connector PostgreSQL (mã nguồn tài liệu): https://raw.githubusercontent.com/debezium/debezium/main/documentation/modules/ROOT/pages/connectors/postgresql.adoc
- **LR** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/logical-replication.sgml
- **LR19** — https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/doc/src/sgml/logical-replication.sgml
- **CP** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/create_publication.sgml
- **PTC** — https://docs.percona.com/percona-toolkit/pt-table-checksum.html
- **VD** — https://vitess.io/docs/reference/vreplication/vdiff/
- **GH** — https://raw.githubusercontent.com/github/gh-ost/master/doc/cut-over.md

> [!note] Lưu ý trung thực
> (1) Sơ đồ watermark ở mục 3.1 là giản lược của tác giả theo ý tưởng DBLog; chi tiết thuật toán xem bài báo (tôi chỉ đọc phần tóm tắt). (2) Lab mô phỏng race bằng cách chạy tuần tự, không phải hai tiến trình đồng thời. (3) Trình tự cutover, chiến lược lát và đường lui là khuyến nghị kỹ thuật của tác giả.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-20-ETL-ELT-Va-Nap-Lo-Lon|L3-20 ETL/ELT và nạp lô lớn: COPY, bulk load, idempotent load, kiểm tra chất lượng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
