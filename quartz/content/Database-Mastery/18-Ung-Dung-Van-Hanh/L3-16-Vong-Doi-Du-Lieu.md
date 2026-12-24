---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 32 min
tags: [database, database-mastery, l3, retention, archival, erasure, gdpr, ttl, partitioning, tiering]
aliases: [Vòng đời dữ liệu, Data retention, Archival, Xoá theo quy định, Data tiering]
---

# L3-16 — Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering

> **Bài này dành cho ai?** Hệ của bạn chỉ có `INSERT`. Ba năm sau bảng vài tỷ hàng, backup chạy cả đêm, và có người yêu cầu "xoá toàn bộ dữ liệu của tôi".
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao `DELETE` hàng loạt không làm bảng nhỏ đi, và thay bằng gì?
> 2. TTL của từng database thực sự xoá **lúc nào**?
> 3. Archive khác backup ở điểm nào?
> 4. Xoá một người dùng thì còn những bản sao nào?
> 5. Làm sao "xoá" trong backup bất biến?
> 6. Vì sao khôi phục backup có thể làm dữ liệu đã xoá sống lại?

> [!summary] TL;DR (7 dòng)
> 1. Vòng đời phải thiết kế **từ schema**: cột thời gian, khoá partition, nhóm dữ liệu theo mục đích và thời hạn.
> 2. Xoá theo lô thời gian thì **bỏ cả partition/index/part**, đừng xoá từng hàng.
> 3. TTL là **bất đồng bộ**: "hết hạn" khác "đã biến mất khỏi đĩa".
> 4. Tiering đổi chi phí lấy latency; dữ liệu lạnh vẫn phải đọc lại được và vẫn chịu nghĩa vụ xoá.
> 5. Lệnh xoá ở bản gốc không tự tới backup, file export, search index hay topic.
> 6. Crypto-shredding xoá bằng cách huỷ khoá, chỉ đúng nếu khoá và bản rõ không còn bản sao nào khác.
> 7. Mọi quy trình restore phải **phát lại danh sách đã xoá**.

> [!note] Ghi chú phiên bản và phạm vi (kiểm tra ngày 2026-12-24)
> PostgreSQL theo tài liệu nhánh `REL_18_STABLE`; lab trên **PostgreSQL 16.16**. Các phần về quy định pháp lý chỉ để định hướng kỹ thuật, **không phải tư vấn pháp lý**; thời hạn lưu cụ thể phụ thuộc luật áp dụng cho bạn.

---

## 0. Ẩn dụ: kho hồ sơ giấy

Hồ sơ đang xử lý nằm trên bàn. Hồ sơ đã đóng xuống tủ. Hồ sơ cũ đóng thùng gửi kho ngoại thành, lấy lại mất một ngày. Hết hạn lưu thì huỷ, có biên bản. Khó nhất: ai đó đã **photo** vài tờ để trong ngăn kéo riêng. Vòng đời dữ liệu là bài toán quản lý cả bản chính lẫn các bản photo.

---

## 1. Chính sách trước, cơ chế sau

GDPR nêu nguyên tắc *storage limitation*: dữ liệu cá nhân không được giữ ở dạng nhận diện được lâu hơn mức cần cho mục đích xử lý, trừ một số mục đích lưu trữ, nghiên cứu, thống kê có biện pháp bảo vệ [G5]. Điều 17 cho quyền yêu cầu xoá trong các trường hợp như dữ liệu không còn cần thiết, rút đồng ý, xử lý trái luật; và **không áp dụng** khi việc xử lý cần cho nghĩa vụ pháp lý, y tế công cộng, lưu trữ/nghiên cứu, khiếu kiện, hay tự do biểu đạt [G17].

Báo cáo phối hợp 2025 của EDPB về quyền xoá ghi nhận các khó khăn thực tế: nhiều tổ chức khó đặt thời hạn lưu cho từng hoạt động xử lý; khuyến nghị ghi thời hạn và nghĩa vụ pháp lý vào hồ sơ xử lý, và dùng "ma trận xoá" liên kết loại dữ liệu, cơ sở pháp lý, thời hạn [EDPB].

Chuyển thành bảng kỹ thuật, mỗi nhóm dữ liệu một dòng:

| Nhóm | Mốc tính hạn | Online | Archive | Sau đó | Ngoại lệ |
|---|---|---|---|---|---|
| Đơn hàng | ngày hoàn tất | 18 tháng | đến 10 năm | xoá | đang tranh chấp: legal hold |
| Log truy cập | thời điểm ghi | 30 ngày | 1 năm | xoá | điều tra sự cố |
| Hồ sơ người dùng | ngày đóng tài khoản | 30 ngày | không | ẩn danh hoá | còn nghĩa vụ kế toán |

Số trong bảng là **ví dụ**, không phải chuẩn. Điểm quan trọng: "mốc tính hạn" phải là một **cột có thật** trong schema. Nếu hạn tính từ "ngày đóng hợp đồng" mà bảng chứng từ con không có cột đó, job xoá phải join ngược hàng tỷ hàng.

---

## 2. Cơ chế xoá: từ đắt đến rẻ

![[Database-Mastery/assets/dbm-l3-16-02-delete-vs-drop.svg]]

### 2.1 `DELETE` từng hàng

Trong engine MVCC, `DELETE` chỉ đánh dấu; chỗ trống được thu sau ([[Database-Patterns/PostgreSQL/19-Heap-CTID-Vacuum]], [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]). Chi phí gồm ghi WAL cho mọi hàng và index, vacuum, replica lag, và bloat. `VACUUM` thường không nhằm trả dung lượng cho hệ điều hành; `VACUUM FULL` trả được nhưng là thao tác viết lại [MNT].

Với LSM (Cassandra), `DELETE` là **ghi thêm** một tombstone ([[Database-Mastery/08-Wide-Column/WC-02-Wide-Column-Duong-Ghi-Doc-SSTable-Tombstone-Compaction]]).

### 2.2 `TRUNCATE`, `DROP PARTITION`

`TRUNCATE` bỏ toàn bộ nội dung bảng ngay, không cần vacuum sau đó [MNT]. Với bảng partition, tài liệu PostgreSQL nêu rõ: drop hoặc detach một partition nhanh hơn hẳn thao tác hàng loạt và tránh hoàn toàn chi phí vacuum của `DELETE` lớn [DDL]. MySQL `ALTER TABLE ... DROP PARTITION` xoá partition cùng dữ liệu và không báo số hàng như `DELETE` [MYP]. Elasticsearch làm tương tự bằng cách xoá cả index theo thời gian ([[Database-Mastery/07-Search/SRCH-05-Cluster-Va-Phan-Tan]]).

Cái giá của partition theo thời gian: ràng buộc unique/PK phải chứa toàn bộ cột partition key [DDL], và truy vấn không lọc theo thời gian phải xét mọi partition. Chi tiết: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]], [[Database-Mastery/03-Relational/MySQL/REL-MY-08-Partitioning-Pruning-Gioi-Han-Vong-Doi]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-06-Oracle-Partitioning-Chuyen-Sau]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-13-Partitioning-Va-Sliding-Window]].

`pg_partman` tự động hoá retention, nhưng **mặc định chỉ detach, không drop**: `retention_keep_table` mặc định `true` [PARTT], nên dữ liệu vẫn nằm trên đĩa và vẫn đọc được cho tới khi bạn đặt `false` hoặc tự drop. `drop_partition_time` xử lý các bảng con chỉ chứa dữ liệu cũ hơn thời hạn; `p_keep_table := false` mới drop, còn `p_retention_schema` chuyển bảng sang schema khác [PART].

### 2.3 TTL: hết hạn không phải là biến mất

| Hệ | Khi nào dữ liệu thật sự bị xoá |
|---|---|
| MongoDB TTL index | Tiến trình nền chạy mỗi 60 giây, có thể trễ hơn khi tải cao; mỗi vòng có giới hạn 50 000 document hoặc 1 giây mỗi index; chỉ primary xoá, secondary nhận qua replication; index ghép không hỗ trợ [MTTL] |
| Cassandra | TTL hết thì dữ liệu được coi như đã xoá, chỉ bị loại bỏ vĩnh viễn khi compaction chạy sau khi qua `gc_grace_seconds` (mặc định 864000 giây, 10 ngày) và thoả điều kiện về các SSTable liên quan [CAS] |
| ClickHouse | Xoá khi **merge**; `merge_with_ttl_timeout` mặc định 14400 giây (4 giờ) [CH] |
| Redis | Thụ động khi truy cập và chủ động bằng lấy mẫu ([[Database-Mastery/05-Key-Value/KV-01-Redis-Kien-Truc-Va-Co-Che-Ben-Trong]]) |

Hệ quả: nếu quy định đòi "không còn đọc được sau thời điểm T", truy vấn phải **tự lọc theo hạn**; TTL chỉ là dọn rác.

---

## 3. Archival và tiering

**Backup** để khôi phục cả hệ sau sự cố, giữ ngắn hạn, không truy vấn được. **Archive** là nơi ở mới của dữ liệu cũ: phải tìm được, đọc được sau nhiều năm, và vẫn xoá được theo từng đối tượng khi cần.

```
 nóng                ấm                       lạnh                          hết hạn
 bảng/partition  ─► partition trên đĩa rẻ ─► file cột (Parquet) trên     ─► xoá, ghi biên bản
 SSD, đủ index       ít index hơn             object storage + catalog
```

Elasticsearch đặt tên các tầng hot, warm, cold, frozen; cold có thể dùng searchable snapshot để bỏ replica, giảm khoảng 50% đĩa so với index thường [ES]. PostgreSQL cho phép đặt partition ít dùng lên tablespace rẻ hơn [DDL].

Quy trình chuyển sang archive an toàn (không bao giờ xoá trước khi kiểm):

1. `DETACH PARTITION ... CONCURRENTLY` (partition tách ra thành bảng độc lập) [ALT].
2. Export ra định dạng mở, kèm schema và phiên bản schema.
3. Đối chiếu số hàng và checksum giữa file và bảng.
4. Ghi manifest (khoảng thời gian, số hàng, checksum, khoá mã hoá dùng).
5. Đợi một khoảng an toàn, rồi mới `DROP`.

Object storage có thể khoá chống xoá: S3 Object Lock có *compliance mode* (không ai, kể cả root, xoá hay rút ngắn hạn được), *governance mode* (người có quyền đặc biệt vượt được), và *legal hold* không có ngày hết hạn [S3]. Đây là con dao hai lưỡi: đặt compliance 10 năm lên file chứa dữ liệu cá nhân thì không thể xoá theo yêu cầu nữa.

---

## 4. Xoá theo quy định: bản sao ở khắp nơi

![[Database-Mastery/assets/dbm-l3-16-01-ban-do-ban-sao.svg]]

Ba chiến lược cho mỗi bản sao:

1. **Truyền lệnh xoá**: CDC phát sự kiện delete, sink áp dụng ([[Microservices-Patterns/Debezium-CDC-Deep-Dive]]).
2. **Để tự hết hạn**: retention ngắn hơn thời hạn cam kết phản hồi.
3. **Huỷ khoá** (crypto-shredding).

Không được gộp "xoá" với "soft delete": cờ `deleted_at` là dữ liệu vẫn còn nguyên.

**Ẩn danh hoá** thay cho xoá chỉ đúng khi không thể nhận diện lại, kể cả bằng cách ghép nguồn khác. Thay tên bằng hash của email là *giả danh hoá*, không phải ẩn danh: ai có email vẫn tính lại được hash. Opinion 05/2014 của Article 29 Working Party nêu giả danh hoá không phải phương pháp ẩn danh, và đánh giá ẩn danh theo ba rủi ro: tách riêng cá nhân (singling out), liên kết (linkability), suy diễn (inference) [WP216]. EDPB đã công bố dự thảo hướng dẫn ẩn danh hoá mới (07/2026, để lấy ý kiến) [EDPBA]. Đánh giá một tập dữ liệu cụ thể là việc riêng, ngoài phạm vi bài.

### 4.1 Crypto-shredding

Mã hoá dữ liệu của mỗi chủ thể bằng khoá riêng; khi cần xoá, huỷ khoá, mọi bản mã ở mọi backup trở thành vô dụng. NIST SP 800-88 Rev. 2 (9/2025) là hướng dẫn hiện hành về làm sạch phương tiện lưu trữ [NIST] và nêu điều kiện cho cryptographic erase [NISTF]: không dùng khi phương tiện từng chứa dữ liệu nhạy cảm ở dạng rõ; không nên tin khi khoá đã được backup hoặc escrow, trừ khi biết chắc các bản đó ở đâu và xử lý chúng theo chính sách riêng; mọi bản của khoá đích phải huỷ được; thuật toán mạnh tối thiểu 128 bit; với dữ liệu phải giữ bí mật hàng chục năm, cách này có thể không chấp nhận được. Chuẩn này viết cho phương tiện lưu trữ; áp nó cho khoá theo từng chủ thể ở tầng ứng dụng là suy rộng của tác giả.

Điều kiện kỹ thuật để nó thật sự có tác dụng:

- Khoá **không nằm trong cùng backup** với bản mã.
- Không còn bản rõ: index, cột tìm kiếm, cache, log, search engine.
- Khoá không bị cache lâu ở ứng dụng.
- Huỷ khoá là không đảo ngược: xoá nhầm là mất dữ liệu.

---

## 5. Những vấn đề hóc búa

### 5.1 Job purge tự làm sập production

**Hiện tượng.** Đêm chạy `DELETE FROM events WHERE created_at < ...` 500 triệu hàng: replica lag tăng, WAL đầy đĩa, khoá giữ hàng giờ.
**Nguyên nhân.** Một transaction khổng lồ: WAL/undo tăng theo số hàng, vacuum không dọn được gì cho tới khi commit.
**Xử lý.** Xoá theo lô theo khoá (`WHERE id IN (SELECT id ... ORDER BY id LIMIT 5000)`), commit từng lô, điều tiết theo replica lag, lưu vị trí để chạy tiếp; về dài hạn chuyển sang partition.
**Phát hiện.** Theo dõi `n_dead_tup`, replica lag, dung lượng WAL ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-38-Bloat-Va-Rebuild-Online]]).
**Giới hạn.** Xoá theo lô vẫn sinh đúng chừng đó WAL, chỉ rải đều.

### 5.2 `DETACH` / `DROP` cũng cần khoá

**Hiện tượng.** Lệnh drop partition "tức thì" lại treo, và mọi truy vấn sau nó xếp hàng.
**Nguyên nhân.** DDL cần khoá mạnh; một transaction đọc dài giữ khoá yếu đủ để chặn, rồi hàng đợi khoá chặn tiếp những người đến sau ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-37-Lock-Manager-Va-Tranh-Chap]]).
**Cơ chế giảm nhẹ.** `DETACH ... CONCURRENTLY` chạy bằng hai transaction: giao dịch đầu lấy `SHARE UPDATE EXCLUSIVE`, đánh dấu rồi đợi các transaction đang dùng bảng kết thúc; giao dịch sau hoàn tất, lấy `SHARE UPDATE EXCLUSIVE` trên bảng cha và `ACCESS EXCLUSIVE` trên chính partition (truy vấn thẳng vào partition đó vẫn bị chặn). Không chạy trong transaction block, không được khi bảng có default partition; nếu bị huỷ giữa chừng thì dùng `FINALIZE` [ALT].
**Quan sát trong lab.** Lệnh detach đứng chờ `virtualxid` cho tới khi transaction đọc cũ kết thúc; trong lúc đó một truy vấn **mới** vẫn chạy được và không còn thấy partition đang detach.
**Xử lý.** `lock_timeout` ngắn và thử lại; kiểm tra transaction dài trước khi chạy.

### 5.3 Khoá ngoại chằng chịt

**Hiện tượng.** Không drop được partition bảng cha vì bảng con còn tham chiếu; `ON DELETE CASCADE` xoá một khách kéo theo hàng triệu hàng trong một transaction.
**Nguyên nhân.** Vòng đời của cha và con không đồng bộ; khi detach, PostgreSQL còn lấy `SHARE` lock trên các bảng tham chiếu [ALT].
**Xử lý.** Partition cha và con theo cùng khoá thời gian, bỏ con trước cha; hoặc thay FK xuyên vòng đời bằng kiểm tra ứng dụng kèm job đối soát; tách dữ liệu định danh (phải xoá) khỏi dữ liệu giao dịch (phải giữ), để yêu cầu xoá chỉ chạm bảng định danh.

### 5.4 Restore làm người đã xoá sống lại

**Hiện tượng.** Sau sự cố, khôi phục về hôm qua; tài khoản xoá sáng nay xuất hiện lại.
**Nguyên nhân.** Backup là ảnh quá khứ. Với Cassandra còn có biến thể phân tán: node vắng lâu hơn `gc_grace_seconds` quay lại mang theo dữ liệu mà tombstone đã bị dọn, và repair lan nó ra cả cluster (*zombie*) [CAS].
**Xử lý.** Duy trì **sổ xoá** ngoài vòng backup dữ liệu và phát lại sau restore; EDPB cũng ghi nhận rằng không phải lúc nào cũng nên sửa backup, nhưng nên theo dõi yêu cầu xoá và áp dụng lại lên hệ được khôi phục [EDPB]. Với Cassandra: chạy repair trong chu kỳ ngắn hơn `gc_grace_seconds`, node vắng quá lâu thì dựng lại.
**Phát hiện.** Diễn tập restore có bước kiểm tra ID trong sổ xoá không còn tồn tại.

Sổ xoá cũng là dữ liệu cá nhân: chỉ lưu định danh tối thiểu và có hạn (không ngắn hơn hạn giữ backup).

### 5.5 Archive đọc không được sau 7 năm

**Hiện tượng.** File còn đó nhưng không ai biết cột `status=7` nghĩa là gì, hoặc khoá giải mã đã mất khi đổi hệ quản lý khoá.
**Xử lý.** Định dạng mở tự mô tả, lưu kèm DDL và bảng mã; mỗi năm **thử đọc** một mẫu archive; vòng đời khoá gắn với vòng đời archive ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu]]).

### 5.6 Dữ liệu lạnh bỗng thành nóng

**Hiện tượng.** Một đợt kiểm toán quét 5 năm dữ liệu, kéo từ object storage, chi phí và thời gian vượt dự kiến, đẩy working set ra khỏi cache.
**Xử lý.** Đường đọc archive tách khỏi OLTP; thiết kế theo truy vấn kiểm toán dự kiến (partition theo tháng và theo chủ thể, giữ bảng chỉ mục nhỏ ở tầng nóng: chủ thể → file).

---

## 6. Phòng thí nghiệm

> [!info] Đã chạy thật
> PostgreSQL 16.16, 2026-12-24, máy 2 vCPU. 1,5 triệu hàng trải 90 ngày, hai bản: bảng thường và bảng partition theo tháng.

```sql
CREATE TABLE ev_plain(id bigint, at timestamptz NOT NULL, payload text);
CREATE TABLE ev(id bigint, at timestamptz NOT NULL, payload text) PARTITION BY RANGE(at);
CREATE TABLE ev_2026_01 PARTITION OF ev FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE ev_2026_02 PARTITION OF ev FOR VALUES FROM ('2026-02-01') TO ('2026-03-01');
CREATE TABLE ev_2026_03 PARTITION OF ev FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
-- index trên (at) và (id) ở cả hai; nạp payload 100 byte
DELETE FROM ev_plain WHERE at < '2026-02-01';  VACUUM ev_plain;
ALTER TABLE ev DETACH PARTITION ev_2026_01 CONCURRENTLY;  DROP TABLE ev_2026_01;
```

| Đo | `DELETE` + `VACUUM` | `DETACH` + `DROP` |
|---|---|---|
| Thời gian | 244 ms + 137 ms | khoảng 1 ms + 23 ms |
| WAL | 101 MB + 26 MB | 111 kB |
| Dung lượng sau đó | vẫn 277 MB | partition bị xoá khỏi đĩa |

Thử nghiệm khoá: mở một session `BEGIN; SELECT count(*) FROM ev; SELECT pg_sleep(6);` rồi chạy `DETACH ... CONCURRENTLY` cho tháng 2. `pg_stat_activity` cho thấy lệnh detach chờ `Lock/virtualxid`; một `count(*)` mới (với `lock_timeout='1s'`) chạy ngay và chỉ đếm tháng 3.

Crypto-shredding thu nhỏ:

```sql
CREATE EXTENSION pgcrypto;
CREATE TABLE user_key(uid int PRIMARY KEY, k text);
CREATE TABLE note(uid int, body bytea);
INSERT INTO user_key VALUES (1, encode(gen_random_bytes(32), 'hex'));
INSERT INTO note SELECT 1, pgp_sym_encrypt('ghi chu rieng', k) FROM user_key WHERE uid = 1;
DELETE FROM user_key WHERE uid = 1;   -- note còn 1 hàng, không còn khoá để giải mã
```

Lab này **chỉ minh hoạ ý tưởng**, và cố ý để lộ điểm yếu: khoá nằm chung database, nên WAL và backup cũ vẫn chứa khoá. Trong thiết kế thật khoá ở KMS/HSM tách riêng.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Đã `DELETE` và commit là dữ liệu biến mất"
> Về logic thì đúng; về vật lý còn trong tuple chết, WAL, replica, backup cho tới khi từng nơi được dọn hay hết hạn.

> [!question]- "Đặt TTL 30 ngày là đúng 30 ngày sau dữ liệu không còn"
> TTL là dọn rác bất đồng bộ [MTTL][CAS][CH].

> [!question]- "Backup dùng làm archive được"
> Backup phục hồi cả cụm theo phiên bản engine; không truy vấn, không xoá chọn lọc, và thường hết hạn sớm.

> [!question]- "Quyền xoá nghĩa là phải xoá mọi thứ ngay"
> Điều 17 có ngoại lệ, gồm nghĩa vụ pháp lý và khiếu kiện [G17]. Cần người có chuyên môn pháp lý quyết định; hệ thống chỉ cần thực thi được quyết định đó theo từng nhóm dữ liệu.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng partition theo tháng, hạn giữ 12 tháng tính từ ngày **đóng** đơn. Partition theo ngày tạo có đủ không?
> Không: đơn tạo 14 tháng trước có thể mới đóng tuần rồi. Hoặc partition theo ngày đóng (đơn mở nằm partition riêng, chuyển khi đóng), hoặc đơn giản là kiểm tra không còn đơn chưa đủ hạn trước khi drop.

> [!question]- Câu 2. Vì sao retention của Kafka quan trọng với yêu cầu xoá?
> Với chính sách `delete`, Kafka bỏ **cả segment** cũ theo `retention.ms`, nên sự kiện còn đọc được tới khi segment của nó bị bỏ [KAFC]. Compaction bảo đảm giữ ít nhất giá trị cuối của mỗi key, chạy nền và không đụng segment đang ghi, nên bản cũ còn tồn tại một thời gian. Muốn xoá một key phải phát tombstone (value null); tombstone được giữ theo `delete.retention.ms`, mặc định 24 giờ [KAF].

> [!question]- Câu 3. Khi nào crypto-shredding không đạt?
> Còn bản rõ ở index, search, log; hoặc khoá có bản sao trong backup.

> [!question]- Câu 4. `DETACH CONCURRENTLY` bị huỷ giữa chừng. Làm gì?
> Chạy `ALTER TABLE ... DETACH PARTITION ... FINALIZE` [ALT].

---

## 9. Checklist

- [ ] Ma trận: nhóm dữ liệu → cơ sở giữ → mốc → thời hạn → hành động → người chịu trách nhiệm.
- [ ] Mốc tính hạn là cột có thật; partition key khớp mốc.
- [ ] Purge theo partition; nếu theo hàng thì chia lô và điều tiết.
- [ ] Bản đồ mọi bản sao, mỗi bản có chiến lược xoá.
- [ ] Legal hold chặn được job purge.
- [ ] Sổ xoá và bước phát lại nằm trong runbook restore.
- [ ] Archive có manifest, checksum, khoá, và được đọc thử định kỳ.

---

## Chuỗi tri thức liên quan

- [[Database-Mastery/10-Time-Series/TS-02-TimescaleDB-Hypertable-Columnstore-Continuous-Aggregate]] — chunk và nén theo thời gian.
- [[Database-Mastery/09-OLAP/OLAP-03-Sua-Xoa-Va-Cac-Engine-Ho-MergeTree]] — xoá trong columnar.
- [[Database-Mastery/06-Document/DOC-05-MongoDB-Index-Va-Aggregation]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu]]

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Storage limitation | G5 |
| Quyền xoá và ngoại lệ | G17 |
| Khó khăn về backup, thời hạn lưu | EDPB |
| Drop/detach partition so với DELETE; ràng buộc unique; tablespace | DDL |
| `DETACH CONCURRENTLY`, `FINALIZE`, khoá | ALT |
| `VACUUM`, `VACUUM FULL`, `TRUNCATE` | MNT |
| MySQL `DROP PARTITION` | MYP |
| `pg_partman` retention | PART |
| TTL MongoDB / Cassandra / ClickHouse | MTTL / CAS / CH |
| Data tiers Elasticsearch | ES |
| S3 Object Lock | S3 |
| NIST 800-88r2 | NIST, NISTF |
| `retention_keep_table` mặc định của `pg_partman` | PARTT |
| Giả danh hoá và ẩn danh hoá | WP216, EDPBA |
| Retention, compaction của Kafka | KAF, KAFC |
| Số đo lab | Tôi chạy trên PG 16.16 |

## Danh mục nguồn

- **G5** — Regulation (EU) 2016/679, Art. 5 (bản as adopted): https://www.legislation.gov.uk/eur/2016/679/article/5/adopted/data.html
- **G17** — Art. 17: https://www.legislation.gov.uk/eur/2016/679/article/17/adopted/data.html
- **EDPB** — *CEF 2025: right to erasure*: https://www.edpb.europa.eu/system/files/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf
- **DDL** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ddl.sgml
- **ALT** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/alter_table.sgml
- **MNT** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/maintenance.sgml
- **MYP** — https://dev.mysql.com/doc/refman/8.4/en/partitioning-management-range-list.html
- **PART** — https://raw.githubusercontent.com/pgpartman/pg_partman/master/doc/pg_partman.md
- **MTTL** — https://www.mongodb.com/docs/manual/core/index-ttl/
- **CAS** — https://raw.githubusercontent.com/apache/cassandra/trunk/doc/modules/cassandra/pages/managing/operating/compaction/tombstones.adoc
- **CH** — https://raw.githubusercontent.com/ClickHouse/clickhouse-docs/main/docs/guides/developer/ttl.md
- **ES** — https://raw.githubusercontent.com/elastic/docs-content/main/manage-data/lifecycle/data-tiers.md
- **S3** — https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html
- **NIST** — https://csrc.nist.gov/pubs/sp/800/88/r2/final
- **NISTF** — toàn văn: https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-88r2.pdf
- **PARTT** — https://raw.githubusercontent.com/pgpartman/pg_partman/master/sql/tables/tables.sql
- **WP216** — https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2014/wp216_en.pdf
- **EDPBA** — https://www.edpb.europa.eu/system/files/2026-09/edpb_guidelines_202602_anonymisation_v1_en_0.pdf
- **KAF** — https://raw.githubusercontent.com/apache/kafka/trunk/docs/design/design.md
- **KAFC** — https://raw.githubusercontent.com/apache/kafka/trunk/clients/src/main/java/org/apache/kafka/common/config/TopicConfig.java

> [!note] Lưu ý trung thực
> (1) Đây không phải tư vấn pháp lý; văn bản luật và báo cáo EDPB được đọc qua công cụ tóm tắt trang. (2) NIST 800-88r2: chỉ đọc các đoạn về cryptographic erase (mục 3.2) qua công cụ đọc trang, không đọc toàn văn. (3) Quy trình archive 5 bước và sổ xoá là khuyến nghị kỹ thuật của tác giả. (4) Số đo lab là một lần chạy trên dữ liệu nhỏ; tỷ lệ, không phải con số tuyệt đối, là điều nên rút ra.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
