---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, polyglot-persistence, cdc, outbox, idempotency, consistency, reconciliation, learning]
aliases: [Polyglot persistence, System of record, Bản ghi gốc và bản dẫn xuất, Đồng bộ dữ liệu giữa các database]
---

# L0-03 — Polyglot persistence: bản ghi gốc, bản dẫn xuất và các đường đồng bộ

> **Bài này dành cho ai?** Bạn đã có một relational database và đang (hoặc sắp) giữ thêm bản sao dữ liệu ở cache, search engine, read model hay kho phân tích, và muốn biết chính xác chúng lệch nhau **bằng cách nào**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Chọn họ database: [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload]]. Đồng bộ sang search đã có bài sâu ở [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search]]; bài này nói **nguyên tắc chung** cho mọi đích.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Bản ghi gốc" phải thoả điều kiện gì?
> 2. Vì sao ghi kép từ ứng dụng làm lệch ngay cả khi không lỗi nào xảy ra?
> 3. Một poller outbox "trông đúng" có thể bỏ sót sự kiện thế nào?
> 4. Làm sao áp một sự kiện hai lần, hoặc sai thứ tự, mà kết quả vẫn đúng?
> 5. Người dùng vừa ghi xong đọc từ bản dẫn xuất chưa thấy: xử lý ra sao?
> 6. Làm sao biết hai bên đang lệch bao nhiêu?

> [!summary] TL;DR
> 1. Mỗi sự thật có **đúng một** nơi được quyền quyết định; mọi nơi khác là bản dẫn xuất **dựng lại được**.
> 2. Ứng dụng ghi **một** chỗ. Phần còn lại đi qua log (CDC) hoặc bảng outbox trong cùng giao dịch.
> 3. Giả định **at-least-once** và mất thứ tự giữa các khoá: bên nhận phải idempotent và so **version**.
> 4. Xoá là một sự kiện cần được nhớ; quên tombstone quá sớm thì dữ liệu đã xoá sống lại.
> 5. Không có đối soát thì "nhất quán cuối cùng" chỉ là niềm tin.

---

## 0. Ẩn dụ: sổ cái và các bảng niêm yết

Kế toán có một sổ cái. Bảng tổng hợp treo tường, thư mục tra theo tên khách, báo cáo tháng đều chép từ sổ. Chép nhầm thì xoá đi chép lại. Nhưng nếu nhân viên được phép sửa thẳng lên bảng treo tường, hoặc vừa ghi sổ vừa tự tay cập nhật bảng theo hai lần độc lập, thì sớm muộn không ai biết số nào đúng.

---

## 1. Ba loại dữ liệu

| Loại | Ví dụ | Mất thì sao | Ai được ghi |
|---|---|---|---|
| **Bản ghi gốc** (system of record) | đơn hàng, số dư, quyền | mất là mất thật | chỉ dịch vụ sở hữu, trong giao dịch |
| **Bản dẫn xuất** (derived) | cache, search index, read model, cube | dựng lại được | chỉ pipeline đồng bộ |
| **Trạng thái tạm** (ephemeral) | session, rate limit, lock | chấp nhận làm lại | ứng dụng |

Ba bài kiểm tra cho một bản dẫn xuất:

1. **Xoá trắng nó đi, dựng lại được không, mất bao lâu?** Nếu không, nó đang là bản ghi gốc mà chưa ai nhận.
2. **Có đường ghi nào đi thẳng vào nó không?** Nếu có, lần dựng lại sẽ làm mất các ghi đó.
3. **Trễ bao lâu thì nghiệp vụ còn chịu được?** Con số này thành SLO.

![[Database-Mastery/assets/dbm-l0-03-01-goc-va-dan-xuat.svg]]

---

## 2. Các đường đồng bộ

| Đường | Cơ chế | Được | Trả giá / giới hạn |
|---|---|---|---|
| Ghi kép ở ứng dụng | code ghi hai nơi | đơn giản | không nguyên tử, không thứ tự (6.1) |
| Outbox + poller | sự kiện ghi cùng giao dịch, tiến trình quét gửi | không cần CDC | thứ tự, trùng, tải quét (6.2) |
| CDC từ log | đọc WAL/binlog, phát theo thứ tự commit | bắt mọi thay đổi, không sửa code ghi | vận hành slot, schema đổi theo bảng |
| Outbox + CDC | CDC đọc **bảng outbox** | hợp đồng sự kiện tách khỏi schema | thêm một bảng và một pipeline |
| Nạp theo lô | quét theo mốc `updated_at` | rẻ, dễ hiểu | trễ lớn, **không thấy xoá** nếu không soft delete |
| Cơ chế trong database | materialized view, read replica, index | database lo phần lớn | chỉ trong một engine; replica vẫn có lag ([[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]]) |

Trước khi dựng pipeline, hỏi dòng cuối có đủ không: một index, một materialized view ([[Database-Mastery/01-Nen-Tang-Quan-He/F-05-Phi-Chuan-Hoa-Co-Kiem-Soat]]) hay replica không thêm đường đồng bộ nào do bạn tự viết.

### 2.1 CDC bảo đảm gì

Với PostgreSQL, logical slot bình thường phát mỗi thay đổi một lần, nhưng vị trí slot chỉ được lưu ở checkpoint, nên sau crash nó có thể lùi lại và **gửi lại**; bên nhận phải tự chịu được việc xử lý một thông điệp nhiều lần. [P1] Slot cũng giữ WAL và hàng catalog kể cả khi không ai kết nối, nên slot bỏ hoang phải được xoá. [P1] Cơ chế chi tiết: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]]; cấu hình connector: [[Microservices-Patterns/Debezium-CDC-Deep-Dive]].

Debezium PostgreSQL connector chụp snapshot nhất quán ở lần chạy đầu rồi stream từ vị trí ghi lại lúc bắt đầu snapshot; dừng giữa snapshot thì khi chạy lại làm snapshot mới. [P2]

### 2.2 Qua broker

Kafka mặc định at-least-once; idempotent producer và transaction cho exactly-once **bên trong Kafka**, còn ghi ra hệ ngoài cần hệ đó hợp tác: lưu offset cùng chỗ với kết quả, hoặc ghi idempotent theo khoá. [P3] Thứ tự chỉ có trong một partition; outbox event router của Debezium dùng `aggregateid` làm message key để sự kiện cùng aggregate vào cùng partition theo thứ tự, và đặt `id` sự kiện vào header để bên nhận khử trùng. [P4]

### 2.3 Outbox tối thiểu

```sql
BEGIN;
UPDATE orders SET status = 'PAID', version = version + 1 WHERE id = 1001 RETURNING version;
INSERT INTO outbox(id, aggregatetype, aggregateid, type, payload)
VALUES (gen_random_uuid(), 'order', '1001', 'OrderPaid',
        '{"orderId":1001,"status":"PAID","version":7}');
COMMIT;
```

Năm cột theo quy ước outbox router là `id`, `aggregatetype`, `aggregateid`, `type`, `payload`. [P4] Phần cài đặt poller/CDC trong Spring đã có ở [[Microservices-Patterns/Transactional-Outbox]].

---

## 3. Năm invariant của một đường đồng bộ tốt

1. **Một nguồn quyết định.** Không bản dẫn xuất nào nhận ghi nghiệp vụ.
2. **Không mất sự kiện:** sự kiện bền cùng giao dịch với thay đổi (outbox, WAL).
3. **Áp lại vô hại:** idempotent theo khoá + version hoặc event id.
4. **Không đi lùi:** bản cũ đến muộn không được đè bản mới.
5. **Kiểm chứng được:** có đối soát và đường dựng lại đã tập dượt.

---

## 4. Version: trái tim của idempotency

Version nên tăng **theo aggregate**, do bản ghi gốc cấp trong cùng giao dịch (`version = version + 1` dưới row lock). Đồng hồ ứng dụng không phải lựa chọn tốt vì các máy lệch nhau ([[concepts/distributed-clocks-ordering]]).

- **Đích là PostgreSQL:** `INSERT ... ON CONFLICT DO UPDATE ... WHERE đích.version < EXCLUDED.version`.
- **Đích là Elasticsearch:** `version_type=external` chỉ nhận khi version gửi lên **lớn hơn hẳn** bản đang lưu, nếu không trả 409; `external_gte` cho phép bằng và cần dùng thận trọng. [P5]
- **Đích là Redis/cache:** thường đơn giản nhất là **xoá** khoá thay vì ghi giá trị; nhưng vẫn còn cuộc đua giữa người đọc đang nạp lại và sự kiện xoá (xem [[Database-Patterns/PostgreSQL/11-PostgreSQL-Redis-Consistency]]).

---

## 5. Dựng lại và backfill

Bất kỳ đích nào cũng sẽ phải dựng lại: đổi mapping, thêm cột, sửa bug transform. Quy trình:

1. Tạo đích **mới** (index, bảng), chưa nhận đọc.
2. Bắt đầu thu dòng thay đổi, rồi chép dữ liệu hiện có.
3. Áp cả hai với version guard, để bản chép cũ không đè thay đổi mới.
4. Đuổi kịp, đối soát, đổi alias; giữ đích cũ để quay lui.

Snapshot một lần rồi stream là đủ khi bảng nhỏ. Với bảng lớn đang ghi, DBLog (Netflix) đề xuất đan các lần đọc theo khúc vào dòng log bằng **watermark**, không khoá bảng, tạm dừng và tiếp tục được. [P6] Incremental snapshot của Debezium được điều khiển qua signal; chi tiết ở bài Debezium cũ.

---

## 6. Những vấn đề hóc búa

Các lab chạy trên PostgreSQL 16.16 (gói Ubuntu), Python `psycopg` 3.3.11; thứ tự xen kẽ được **dàn dựng tuần tự** để kết quả tất định. Bảng `cache` trong lab 6.1 chỉ là bảng giả lập cache.

### 6.1 Ghi kép: lệch mà không có lỗi nào

**Hiện tượng.** Database nói `CANCELLED`, cache nói `PAID`. Không log lỗi.

**Cơ chế.** Hai request A, B cùng cập nhật. Thứ tự ở database là A rồi B; thứ tự ở đích thứ hai là B rồi A, vì hai hệ không chia chung bộ xếp thứ tự.

**Lab (đã chạy).**

```sql
CREATE TABLE src(id int PRIMARY KEY, status text, version bigint);
CREATE TABLE cache(id int PRIMARY KEY, status text);
INSERT INTO src VALUES(1,'NEW',1); INSERT INTO cache VALUES(1,'NEW');
UPDATE src   SET status='PAID'      WHERE id=1;  -- A
UPDATE src   SET status='CANCELLED' WHERE id=1;  -- B
UPDATE cache SET status='CANCELLED' WHERE id=1;  -- B
UPDATE cache SET status='PAID'      WHERE id=1;  -- A đến muộn
SELECT s.status, c.status FROM src s JOIN cache c USING(id);  -- CANCELLED | PAID
```

Thêm lỗi mạng hoặc crash giữa hai lần ghi thì còn thêm kiểu lệch thứ hai: một bên có, một bên không.

**Xử lý.** Ghi một nơi; đích nhận từ log. Retry không chữa được vì retry không tạo ra thứ tự. **Phát hiện:** chỉ đối soát.

### 6.2 Poller outbox bỏ sót: số cấp trước, commit sau

**Hiện tượng.** Hàng outbox nằm trong bảng nhưng không bao giờ được gửi.

**Cơ chế.** `bigserial` cấp số lúc `INSERT`, còn hàng chỉ hiện ra lúc `COMMIT`. Poller nhớ "số lớn nhất đã gửi" sẽ nhảy qua số nhỏ hơn commit muộn. Sequence còn có lỗ hổng tự nhiên vì `nextval` không được trả lại khi rollback [P7], nên cũng không thể "đợi cho đủ số".

**Lab (đã chạy).**

```sql
CREATE TABLE outbox(seq bigserial PRIMARY KEY, note text);
-- T1: BEGIN; INSERT INTO outbox(note) VALUES('T1') RETURNING seq;  -- 1, chưa commit
-- T2: BEGIN; INSERT INTO outbox(note) VALUES('T2') RETURNING seq;  -- 2; COMMIT
SELECT * FROM outbox WHERE seq > 0 ORDER BY seq;  -- chỉ thấy (2,'T2'), last = 2
-- T1: COMMIT
SELECT * FROM outbox WHERE seq > 2 ORDER BY seq;  -- rỗng
SELECT * FROM outbox ORDER BY seq;                -- (1,'T1'), (2,'T2')
```

![[Database-Mastery/assets/dbm-l0-03-02-outbox-mat-su-kien.svg]]

**Xử lý.** Đánh dấu từng hàng đã gửi (`published_at IS NULL` + `FOR UPDATE SKIP LOCKED`), hoặc dùng CDC vì log phát theo thứ tự commit. Lưu ý: nhiều poller song song với `SKIP LOCKED` có thể gửi hai sự kiện **cùng aggregate** sai thứ tự; chia việc theo hash của `aggregateid` hoặc dựa vào version ở đích. ◇ **Phát hiện:** đếm hàng chưa gửi quá N phút.

### 6.3 Trùng và đảo thứ tự ở bên nhận

**Hiện tượng.** Trạng thái quay về giá trị cũ sau khi consumer rebalance hoặc replay.

**Lab (đã chạy).** Áp lần lượt version 1, 2, 3 (xoá), rồi gửi lại 2 và 1:

```sql
CREATE TABLE view_doc(id int PRIMARY KEY, status text, version bigint, deleted bool DEFAULT false);
-- :id, :status, :version, :deleted là tham số
INSERT INTO view_doc VALUES (:id,:status,:version,:deleted)
ON CONFLICT (id) DO UPDATE SET status=excluded.status, version=excluded.version, deleted=excluded.deleted
WHERE view_doc.version < excluded.version;
```

Số hàng bị ảnh hưởng lần lượt: 1, 1, 1, **0, 0**. Kết quả cuối `(1, NULL, 3, deleted=true)`.

**Giới hạn.** Guard chỉ đúng khi sự kiện mang **trạng thái đầy đủ**. Sự kiện kiểu delta ("cộng 10") phải khử trùng bằng bảng `processed_events(event_id)` ghi cùng giao dịch với kết quả ([[Microservices-Patterns/01-Data-Consistency]]) và cần đúng thứ tự.

### 6.4 Bản đã xoá sống lại

**Cơ chế.** Xoá vật lý ở đích làm mất version, nên sự kiện cũ đến muộn được coi là bản mới.

**Lab (đã chạy).** Tiếp lab trên: xoá vật lý các hàng `deleted`, rồi gửi lại sự kiện version 2 `PAID`. Đích lại có `(1,'PAID',2,false)`.

**Xử lý.** Giữ tombstone lâu hơn khoảng replay tối đa. Phía Kafka compaction cũng vậy: tombstone bị dọn sau `delete.retention.ms` (mặc định 24 giờ), consumer tụt lại lâu hơn có thể không thấy lệnh xoá. [P3][P8] Với yêu cầu xoá dữ liệu theo quy định, lập danh sách **mọi** bản sao (cache, index, kho lô, backup, topic) ngay từ thiết kế.

### 6.5 Read-your-writes qua bản dẫn xuất

**Hiện tượng.** Lưu xong, danh sách (đọc từ search) chưa có bản ghi.

**Cơ chế.** Độ trễ pipeline cộng độ trễ của đích (search còn chờ refresh, xem SRCH-06).

**Các cách, theo chi phí tăng dần:**

1. Trang ngay sau ghi đọc từ bản ghi gốc.
2. UI chèn lạc quan kết quả vừa lưu.
3. Trả về **token vị trí** (version của aggregate); đường đọc chờ đến khi đích có version đó, có timeout rồi rơi về gốc. ◇
4. Ghi đồng bộ sang đích trong request: quay lại bài toán ghi kép; tránh.

**Đo.** `lag = thời điểm áp ở đích − thời điểm commit ở gốc`, lấy p99, kèm tuổi của thay đổi cũ nhất chưa áp.

### 6.6 Đối soát: không đo thì không biết

**Cơ chế.** Mọi pipeline đều có đường lệch mà giám sát lag không thấy: bug transform, sự kiện bị bỏ vào dead letter, thao tác sửa tay, slot bị tạo lại.

**Cách làm.** So theo khoảng khoá để thu hẹp dần:

```sql
SELECT id / 10000 AS bucket, count(*) AS n,
       sum(hashtextextended(id::text || ':' || version::text, 0)::numeric) AS digest
FROM orders GROUP BY 1 ORDER BY 1;
```

Chạy cùng công thức trên đích (hoặc tính ở ứng dụng nếu đích không có hàm tương đương), so từng bucket, chỉ tải chi tiết bucket lệch. Vì dữ liệu đang chạy, chỉ kết luận lệch khi **cùng một khoá** vẫn lệch qua hai lần đo cách nhau lớn hơn lag. ◇ Đoạn SQL này là mẫu thiết kế, chưa chạy trong lab.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Kafka exactly-once nên đích không cần idempotent"
> Bảo đảm đó nằm trong Kafka; ghi ra database hay search cần hệ đích hợp tác. [P3]

> [!question]- "Bọc hai lần ghi trong `@Transactional` là nguyên tử"
> Giao dịch local của Spring chỉ quản lý resource của nó; lệnh HTTP sang search engine không rollback theo. ◇

> [!question]- "CDC là event sourcing"
> CDC phát ra **thay đổi trạng thái của hàng**, mang hình dạng schema. Event sourcing lưu **sự kiện nghiệp vụ** làm nguồn sự thật ([[Microservices-Patterns/Event-Sourcing]]).

> [!question]- "Có version là đủ thứ tự"
> Version cho thứ tự **trong một aggregate**. Invariant giữa hai aggregate (đơn và dòng đơn) có thể tạm vỡ ở đích.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Cache được ghi thêm trường "lần xem cuối" không có ở database. Vấn đề?
> Cache không còn dựng lại được: nó đã thành bản ghi gốc cho trường đó mà không có backup.

> [!question]- Câu 2. Sự kiện version 5 đến trước version 4, sự kiện mang trạng thái đầy đủ. Kết quả với guard?
> 5 được áp, 4 bị bỏ qua. Trạng thái cuối đúng; chỉ mất bước trung gian, không chấp nhận được nếu đích cần lịch sử.

> [!question]- Câu 3. Vì sao phải bắt đầu thu thay đổi **trước** khi chép dữ liệu khi dựng lại?
> Nếu chép trước, thay đổi xảy ra giữa lúc chép và lúc bắt đầu thu bị mất.

> [!question]- Câu 4. Slot CDC bị xoá rồi tạo lại. Đích có tự đúng không?
> Không. Thay đổi trong khoảng trống bị mất; phải snapshot lại hoặc đối soát, gồm cả các hàng đã bị xoá ở gốc.

---

## 9. Checklist

- [ ] Mỗi trường dữ liệu chỉ có một chủ ghi.
- [ ] Không còn đường ghi kép không có cơ chế sửa.
- [ ] Sự kiện mang version theo aggregate; đích từ chối version cũ.
- [ ] Tombstone sống lâu hơn cửa sổ replay.
- [ ] Đã dựng lại đích từ gốc ít nhất một lần và biết mất bao lâu.
- [ ] Có metric lag, cảnh báo slot giữ WAL, và job đối soát.
- [ ] Phân quyền và dữ liệu cá nhân được xét cho **mọi** bản sao.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload]]
- [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]] · [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan]]
- [[Microservices-Patterns/Transactional-Outbox]] · [[Microservices-Patterns/Debezium-CDC-Deep-Dive]] · [[Microservices-Patterns/CQRS-Materialized-View]] · [[concepts/caching-strategies-comprehensive]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Slot có thể gửi lại sau crash; giữ WAL; phải xoá slot bỏ | P1 |
| Debezium: snapshot rồi stream; snapshot dở thì làm lại | P2 |
| Kafka: at-least-once, phạm vi exactly-once, offset cùng chỗ hoặc ghi idempotent, tombstone 24 giờ | P3, P8 |
| Cột outbox, `aggregateid` làm key, `id` để khử trùng | P4 |
| `version_type=external` | P5 |
| DBLog watermark | P6 |
| `nextval` không được trả lại | P7 |
| Kết quả lab 6.1–6.4 | Tự chạy ngày 2026-12-24 |

### Nguồn (đã mở ngày 2026-12-24)

- **P1** — https://www.postgresql.org/docs/current/logicaldecoding-explanation.html
- **P2** — https://debezium.io/documentation/reference/stable/connectors/postgresql.html (chỉ đọc phần đầu trang)
- **P3** — https://kafka.apache.org/39/design/design/
- **P4** — https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html
- **P5** — https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-index
- **P6** — Andreakis, Papapanagiotou, *DBLog*: https://arxiv.org/abs/2010.12597 (đọc phần tóm tắt)
- **P7** — https://www.postgresql.org/docs/current/functions-sequence.html
- **P8** — Confluent, *Log Compaction*: https://docs.confluent.io/kafka/design/log_compaction.html

> [!note] Ghi chú phiên bản và lưu ý trung thực (kiểm tra ngày 2026-12-24)
> - Trang Kafka đã đọc là bản tài liệu 3.9; trang Kafka hiện hành liệt kê tới 4.4. Trang PostgreSQL `current` mới hơn bản 16 dùng trong lab.
> - ◇ Chưa đối chiếu nguồn: cách chia poller theo aggregate, token vị trí ở 6.5, mẫu SQL đối soát 6.6, nhận xét về `@Transactional`, và phần phân loại/invariant do tôi tổng hợp.
> - Lab không chạy Kafka, Debezium, Redis hay Elasticsearch; chỉ mô phỏng logic trên PostgreSQL.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Mô hình hoá dữ liệu|Mô hình hoá dữ liệu]]:** ← [[Database-Mastery/00-Ban-Do/L0-02-Khung-Chon-Database-Theo-Workload|L0-02 Khung chọn database theo workload: đo gì, hỏi gì, loại gì]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-11-Mo-Hinh-Hoa-Khai-Niem-Tu-ER-Toi-Schema|F-11 Mô hình hoá khái niệm: thực thể, quan hệ, từ ER tới schema]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
