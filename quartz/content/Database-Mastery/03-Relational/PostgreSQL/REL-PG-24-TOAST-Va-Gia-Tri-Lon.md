---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, postgresql, relational, toast, jsonb, compression, lz4, pglz, bloat, vacuum, learning]
aliases: [TOAST, PostgreSQL TOAST, giá trị lớn PostgreSQL, out-of-line storage, default_toast_compression, SET STORAGE, detoast, JSONB lớn]
---

# REL-PG-24 — PostgreSQL: TOAST và giá trị lớn

> **Bài này dành cho ai?** Bạn có một cột `jsonb` hay `text` lớn. Bảng "chỉ có 12 page" mà truy vấn đọc hàng chục nghìn buffer, sửa một khoá JSON sinh ra hàng chục KB WAL, và `EXPLAIN` không nói gì về chuyện đó.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Liên quan: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]] (buffer), [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]] (WAL). Bài đọc độc lập được.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Ngưỡng "2 kB" áp lên cột hay lên cả hàng?
> 2. PLAIN, MAIN, EXTERNAL, EXTENDED khác nhau ở bước nào của thuật toán?
> 3. Vì sao cùng một chuỗi lặp lại mà pglz không nén được gì còn lz4 nén được?
> 4. Sửa một cột nhỏ, và sửa một khoá trong JSONB 60 KB, tốn khác nhau thế nào?
> 5. Vì sao `EXPLAIN ANALYZE SELECT *` nhanh trong khi ứng dụng chạy cùng câu đó lại chậm?
> 6. Vì sao planner không thấy chi phí TOAST?

> [!summary] TL;DR (8 dòng)
> 1. Một hàng heap không trải qua nhiều page; giá trị lớn được **nén** và/hoặc **cắt chunk** đưa sang bảng TOAST. [T1]
> 2. TOAST chạy khi **cả tuple** vượt ngưỡng khoảng 2 kB (2.032 byte với page 8 kB). [T1][T8]
> 3. Ngoài dòng, heap chỉ giữ con trỏ **18 byte**. [T1]
> 4. Đọc giá trị ngoài dòng là một lần dò index rồi lấy từng chunk; không đụng tới giá trị thì không tốn gì.
> 5. UPDATE không đổi giá trị lớn giữ nguyên con trỏ; đổi **một byte** thì ghi lại **toàn bộ** giá trị. [T1][T9]
> 6. Mỗi chunk là một tuple MVCC: nó thành dead tuple và cần vacuum như mọi tuple.
> 7. `SET STORAGE` và `SET COMPRESSION` **không** viết lại dữ liệu cũ. [T3]
> 8. Từ PostgreSQL 19, `default_toast_compression` mặc định là `lz4`. [T2][T7]

---

## 0. Ẩn dụ: hồ sơ và kho phụ

| Trong văn phòng | Trong PostgreSQL |
|---|---|
| Mỗi phiếu phải nằm gọn trên một trang sổ | Tuple không trải qua nhiều page |
| Phụ lục dày thì ép mỏng lại | Nén (pglz, lz4) |
| Vẫn dày thì cắt tập, cất kho phụ, phiếu chỉ ghi số kệ | Con trỏ TOAST + bảng toast |
| Muốn đọc phụ lục phải xuống kho lấy từng tập | Detoast qua index `(chunk_id, chunk_seq)` |
| Sửa một chữ trong phụ lục: photo lại cả bộ, bộ cũ chờ dọn | UPDATE giá trị lớn + vacuum |
| Người lập kế hoạch chỉ đếm số trang sổ chính | Cost của planner |

---

## 1. PostgreSQL hôm nay

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - Bản hiện hành: **PostgreSQL 19**. Release notes 19 ghi đổi nén TOAST mặc định từ `pglz` sang `lz4`. [T7] Trang cấu hình nói mặc định là `lz4` nếu binary được build với lz4, ngược lại `pglz`. [T2]
> - Lab chạy trên **16.16**, ở đó `show default_toast_compression` trả `pglz`. Nâng cấp không tự nén lại dữ liệu cũ: phương thức nén được ghi theo từng giá trị.

---

## 2. Vì sao phải có TOAST

PostgreSQL dùng page kích thước cố định (thường 8 kB) và không cho một tuple nằm trên nhiều page. Trường lớn do đó phải được nén hoặc chia nhỏ ra ngoài; mỗi giá trị tối đa 1 GB. [T1][T4]

Chỉ kiểu **độ dài thay đổi** (varlena) mới TOAST được. Varlena mang một header độ dài; vài bit của header cho biết giá trị đang ở dạng thường, header ngắn 1 byte (giá trị nhỏ), đã nén, hay là con trỏ. [T1] Mọi hàm đọc giá trị phải "detoast" trước; lớp kiểu dữ liệu che việc đó đi, nên SQL của bạn không đổi nhưng chi phí thì có.

### 2.1 Bảng toast

Bảng có cột TOAST được sẽ đi kèm một bảng `pg_toast.pg_toast_<oid>` (xem `pg_class.reltoastrelid`) gồm `chunk_id`, `chunk_seq`, `chunk_data`, và một index duy nhất trên `(chunk_id, chunk_seq)`. [T1]

![[Database-Mastery/assets/dbm-rel-pg-24-giai-phau-toast.svg]]

- Chunk tối đa khoảng 2000 byte, chọn sao cho 4 chunk vừa một page [T1]; lab đo được `max(length(chunk_data)) = 1996`.
- Con trỏ ngoài dòng gồm: kích thước gốc (`va_rawsize`), kích thước lưu và mã nén (`va_extinfo`), `va_valueid` (chính là `chunk_id`), `va_toastrelid`. [T9]
- Trong lab, `t_data` của hàng chứa giá trị ngẫu nhiên 10.000 byte là `\x01 12 14270000 10270000 60400000 5e400000`: tag, rawsize 10004 (kể cả header 4 byte), extsize 10000, value id, OID bảng toast. Cả tuple dài 42 byte.

---

## 3. Thuật toán: khi nào, cột nào, theo thứ tự nào

### 3.1 Ngưỡng tính trên cả hàng

`TOAST_TUPLE_THRESHOLD` được định nghĩa là "số byte tối đa mỗi tuple để một page chứa 4 tuple". [T8] Với page 8 kB con số đó là 2.032 byte. Lab khớp chính xác: hàng có chuỗi 2.000 byte dài 2.032 byte và **ở lại** heap; chuỗi 2.010 byte đã bị đẩy ra ngoài, heap còn 46 byte.

Hệ quả: ba cột mỗi cột 900 byte không cột nào "lớn", nhưng cộng lại vẫn kích hoạt TOAST.

### 3.2 Bốn chiến lược, bốn lượt

| Chiến lược | Nén | Ra ngoài dòng | Ghi chú [T1] |
|---|---|---|---|
| `PLAIN` | Không | Không | Kiểu không TOAST được chỉ có lựa chọn này |
| `EXTENDED` | Có | Có | Mặc định của đa số kiểu |
| `EXTERNAL` | Không | Có | Cắt chuỗi `text`/`bytea` nhanh hơn, tốn chỗ hơn |
| `MAIN` | Có | Chỉ khi hết cách | |

![[Database-Mastery/assets/dbm-rel-pg-24-bon-luot-quyet-dinh.svg]]

`heap_toast_insert_or_update` đi bốn lượt và dừng ngay khi tuple đủ nhỏ [T10]: (1) nén các cột EXTENDED, giá trị quá lớn thì đẩy ra luôn; (2) đẩy ra ngoài các cột EXTENDED/EXTERNAL; (3) nén cột MAIN; (4) đẩy ra ngoài cột MAIN, lúc này đích được nới rộng (`TOAST_TUPLE_TARGET_MAIN`). Mỗi lượt chọn giá trị lớn nhất trước. Trong lab với `a=900, b=700, c=600`, chỉ `a` rời heap (còn 1.352 byte) rồi thuật toán dừng.

`toast_tuple_target` (theo bảng, từ 128 byte tới 8.160 byte) đổi ngưỡng nén/đẩy và đích cần đạt; chỉ áp cho tuple mới. [T5] Hạ nó để giữ heap "gầy" khi các cột lớn ít được đọc; nâng nó để giữ giá trị cỡ vài KB trong dòng khi hầu như truy vấn nào cũng đọc.

### 3.3 Khi nào nén được chấp nhận

- Mọi phương thức: kết quả phải nhỏ hơn bản gốc **hơn 2 byte**, nếu không thì bỏ. [T11]
- `pglz` thêm điều kiện của chiến lược mặc định: đầu vào từ 32 byte, phải giảm ít nhất **25%**, và bỏ cuộc nếu 1 kB đầu ra đầu tiên chưa nén được gì. [T12]
- `pglz` chỉ tìm đoạn lặp cách tối đa **4.095 byte**. [T12]

Gạch đầu dòng cuối tạo ra một vách đứng. Lab ghép 3.200 khối md5 (102.400 byte) lặp theo chu kỳ khác nhau:

| Chu kỳ lặp (byte) | pglz lưu | lz4 lưu |
|---|---|---|
| 1.024 | 2.302 | 1.443 |
| 3.200 | 4.585 | 3.615 |
| 4.064 | 5.460 | 4.479 |
| 4.160 | **102.400 (không nén)** | 4.576 |
| 16.000 | **102.400 (không nén)** | 16.412 |

Tài liệu JSON kiểu mảng gồm các phần tử dài hơn vài KB có thể rơi đúng phía bên kia của vách này với pglz. Đo bằng `pg_column_size` và `pg_column_compression` trên dữ liệu thật trước khi kết luận.

---

## 4. Đường đọc: phải lấy bao nhiêu

- Không tham chiếu cột lớn: không đọc bảng toast.
- Cần độ dài byte: `octet_length` đọc được từ con trỏ. Lab: 1 buffer cho giá trị 10 MB.
- Cần cả giá trị: dò index theo `chunk_id`, lấy chunk theo thứ tự [T10], ghép, giải nén.
- Cần một lát: phụ thuộc kiểu, mã hoá và nén.

![[Database-Mastery/assets/dbm-rel-pg-24-chi-phi-doc-lat.svg]]

Ba chi tiết từ mã nguồn giải thích hình trên:

1. Với encoding nhiều byte như UTF-8, `substr` trên `text` không biết ký tự thứ N nằm ở byte nào, nên lấy lát **từ byte 0** dài (vị trí cuối − 1) × số byte tối đa của một ký tự. [T13] Vì thế lấy 100 ký tự ở vị trí 5.000.000 đọc toàn bộ 1.269 buffer. `bytea` nhảy thẳng tới chunk cần: 4 buffer.
2. Giá trị nén bằng `lz4` được lấy **toàn bộ** phần nén dù chỉ cần đoạn đầu, vì không có API cho biết cần bao nhiêu byte đầu vào; `pglz` tính được cận trên và chỉ lấy đủ. [T14] Lab (bản nén): `substr(t,1,100)` đọc 3 buffer với pglz, 8 buffer với lz4.
3. Cả hai đều giải nén tuần tự từ đầu: lát ở giữa một giá trị nén không thể "nhảy cóc".

Kết luận: lz4 rẻ CPU hơn khi đọc hết (tài liệu release notes gọi là hiệu quả hơn [T7]), nhưng nếu workload chủ yếu cắt lát đầu hoặc giữa một blob lớn thì `EXTERNAL` + `bytea` mới là thứ đúng.

---

## 5. Đường ghi: UPDATE, WAL và vacuum

Giá trị ngoài dòng **không đổi** được giữ nguyên, UPDATE không tốn thêm chi phí TOAST. [T1] Giá trị đổi thì toàn bộ chunk mới được chèn, chunk cũ được đánh dấu xoá [T11]; không có cơ chế sửa một phần.

Lab trên 1.000 tài liệu JSONB khoảng 60 KB mỗi cái (heap 64 kB, toast 63 MB):

| Thao tác trên cả 1.000 hàng | WAL | Bảng toast |
|---|---|---|
| `SET hits = hits + 1` | 326 kB | không đổi |
| `SET doc = doc` | 381 kB | không đổi |
| `SET doc = jsonb_set(doc,'{type}','"z"')` | **124 MB** | 63 MB → **126 MB** |

Đổi vài byte logic tạo ra lượng WAL gấp đôi toàn bộ dữ liệu: chunk mới, đánh dấu xoá chunk cũ, index của bảng toast, và full-page image sau checkpoint. WAL đó đi tiếp vào replica và kho archive.

Sau đó `pg_stat_all_tables` báo bảng toast có 31.000 dead tuple. `VACUUM` dọn chúng nhưng file **không co lại** (vẫn 126 MB); chỗ trống được dùng lại cho lần ghi sau. Bản thân vacuum ở đây sinh thêm 128 MB WAL (15.508 full-page image).

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — `EXPLAIN ANALYZE` nói 0,16 ms, ứng dụng đợi 180 ms

**Hiện tượng.** `SELECT * FROM docs` chạy chậm; `EXPLAIN (ANALYZE, BUFFERS)` cùng câu đó báo 12 buffer, dưới 1 ms.

**Nguyên nhân.** `EXPLAIN ANALYZE` thực thi plan nhưng không chuyển kết quả sang dạng gửi cho client, nên cột lớn không bị detoast. Lab: `EXPLAIN` 0,16 ms; `SELECT * … \g /dev/null` **179 ms**; `SELECT id` 0,7 ms.

**Đo.** Bấm giờ thật ở client; cộng `pg_statio_all_tables.toast_blks_hit/read` [U1]; từ bản 17 có `EXPLAIN (SERIALIZE)` [U2].

**Xử lý.** Đừng `SELECT *` trên bảng có cột lớn. Với JPA/Hibernate, ánh xạ cột lớn sao cho không bị nạp mặc định (projection/DTO, hoặc tách entity). Đừng trông vào riêng `@Basic(fetch = LAZY)`: nạp lười từng thuộc tính trong Hibernate cần **bytecode enhancement**, và mặc định các thuộc tính lười đơn trị chung một nhóm, chạm một cái là nạp cả nhóm. [U3]

### Vấn đề 2 — Planner không thấy TOAST

**Hiện tượng.** Truy vấn lọc theo `doc->>'type'` quét tuần tự 15 ms, đọc 10.674 buffer, không song song, cost ước lượng chỉ 27.

**Nguyên nhân.** Trong lab, `docs` có `relpages = 12` trong khi tổng kích thước là 12.526 page. Cost của Seq Scan tính theo heap chính, và 12 page thấp hơn `min_parallel_table_scan_size` (8 MB) nên cũng không xét song song. Bảng `inl` 5 page chứa chuỗi một ký tự có cost 17,5, gần bằng bảng 98 MB. Chi phí detoast trong biểu thức lọc gần như vô hình.

**Giới hạn.** Index trên biểu thức giúp tránh detoast khi lọc, nhưng nếu planner tưởng seq scan rẻ, nó vẫn có thể chọn seq scan trên bảng heap nhỏ.

**Xử lý.** Đưa trường dùng để lọc ra **cột riêng** (generated column). Lab: `type text generated always as (doc->>'type') stored` làm cùng câu đếm còn **8 buffer, 0,1 ms**, từ 10.674 buffer, 15 ms.

### Vấn đề 3 — Mỗi lần truy cập khoá là một lần detoast

**Hiện tượng.** Thêm vài trường JSON vào danh sách `SELECT` làm truy vấn chậm tuyến tính.

**Nguyên nhân.** Kết quả detoast không được dùng chung giữa các biểu thức. Lab: `doc->>'k1'` đọc 10.674 buffer, 14,8 ms; năm khoá `k1…k5` đọc **53.338 buffer** (đúng 5 lần), 36 ms.

**Xử lý.** Lấy cả tài liệu một lần rồi tách ở ứng dụng; hoặc tách các trường nóng thành cột; hoặc dùng `jsonb_to_record` để một lần gọi trả nhiều trường. Đo trên 16.16 với 300 tài liệu khoảng 60 kB (dữ liệu khác bảng `docs` ở trên): một khoá `->>` đọc 3.212 buffer, năm khoá `->>` đọc 16.002 buffer, còn `jsonb_to_record` lấy đủ năm khoá chỉ đọc 3.202 buffer.

### Vấn đề 4 — JSONB lớn bị sửa liên tục

**Hiện tượng.** Một "document trạng thái" được cập nhật nhiều lần mỗi phút: bảng toast phình, replica trễ, autovacuum chạy mãi.

**Nguyên nhân.** Như mục 5: đơn vị ghi là cả giá trị. Thêm nữa, mọi update khoá cả hàng; tài liệu JSON khuyên giữ tài liệu ở kích thước quản được để giảm tranh chấp khoá, lý tưởng là mỗi tài liệu là một đơn vị dữ liệu nguyên tử. [T6]

**Xử lý.** Tách phần **hay đổi** (status, bộ đếm) khỏi phần **ít đổi** (payload) thành cột hoặc bảng khác. Cột nhỏ đổi thì con trỏ TOAST được mang theo nguyên vẹn (326 kB so với 124 MB). Ghi phụ lục dạng danh sách thì dùng bảng con, mỗi phần tử một hàng.

### Vấn đề 5 — Transaction dài giữ chunk chết

**Hiện tượng.** `VACUUM` chạy đều mà bảng toast vẫn lớn dần.

**Nguyên nhân.** Chunk cũ là tuple MVCC; còn snapshot có thể nhìn thấy nó thì không được xoá. Lab: giữ một transaction `REPEATABLE READ` mở, sửa 200 tài liệu ba lần: toast 63 MB → 101 MB, `VACUUM VERBOSE` trên bảng toast báo `18600 are dead but not yet removable`. Đóng transaction rồi vacuum mới dọn được; file vẫn 101 MB, lần update sau dùng lại chỗ trống.

**Đo.** Theo dõi riêng `n_dead_tup` và kích thước của bảng toast (`pg_stat_all_tables`, `pg_relation_size(reltoastrelid)`); `pg_table_size` đã gồm toast.

**Xử lý.** Đặt giới hạn cho transaction nhàn rỗi/dài; chỉnh autovacuum riêng cho toast bằng tham số `toast.*` (nếu không đặt, bảng toast dùng giá trị của bảng chính). [T5] Muốn trả đĩa thì thường phải viết lại bảng: `VACUUM FULL` khoá độc quyền bảng [U4]; bản 19 có thêm lệnh `REPACK (CONCURRENTLY)` cho phép đọc ghi trong lúc viết lại [U5][T7]; bản cũ hơn dùng công cụ ngoài như pg_repack.

### Vấn đề 6 — Đổi chiến lược mà dữ liệu cũ vẫn thế

**Hiện tượng.** Đã `SET COMPRESSION lz4` hoặc nâng lên 19, kích thước và thời gian đọc không đổi.

**Nguyên nhân.** `SET STORAGE` không tự đổi gì trong bảng; `SET COMPRESSION` không viết lại bảng. [T3] Lab còn cho thấy sau `SET COMPRESSION lz4`: `VACUUM FULL` → vẫn `pglz`; `UPDATE c SET v = v` → vẫn `pglz`; `CREATE TABLE … AS SELECT` → vẫn `pglz`; chỉ khi giá trị được tính lại (`SET v = v || ''`) mới thành `lz4`. Tài liệu nói `pg_restore` nén lại toàn bộ theo cấu hình. [T3]

**Xử lý.** Viết lại theo lô nhỏ với một biểu thức tạo giá trị mới, chấp nhận WAL và bloat tạm (mục 5); hoặc dump/restore khi nâng cấp. Kiểm tiến độ: `count(*) … group by pg_column_compression(v)` (câu này không phải giải nén hay đọc bảng toast: phương thức nén đọc được từ con trỏ hoặc header [U6]; lab `pg_column_compression` trên 300 hàng ngoài dòng chỉ đọc 2 buffer).

### Vấn đề 7 — Giới hạn ít ai nhớ: OID và index

**OID.** Mỗi giá trị ngoài dòng cần một `chunk_id` 32 bit, nên lý thuyết tối đa 2^32 giá trị mỗi bảng; thực tế thấp hơn nhiều vì khi không gian OID đầy, tìm OID trống ngày càng đắt và làm chậm INSERT/UPDATE. Tài liệu gợi ý partitioning. [T4] Xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-22-Declarative-Partitioning]].

**Index.** Index B-tree không dùng bảng toast. Lab:

```
ERROR:  index row size 3016 exceeds btree version 4 maximum 2704 for index "ix_v_idx"
```

trong khi chuỗi 100.000 chữ `a` vẫn chèn được vì nén xuống 1.156 byte. Nghĩa là lỗi này phụ thuộc **độ nén được của dữ liệu**: chạy tốt với dữ liệu test lặp lại, vỡ với dữ liệu thật. Index trên hash, hoặc full-text, hoặc GIN cho JSONB.

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy thật
> Ngày 2026-12-23/24, **PostgreSQL 16.16** (Ubuntu 24.04), UTF-8, `autovacuum = off`, checksum bật, page 8 kB. Các tính năng 19 chưa chạy.

### Lab 1 — Ngưỡng và chunk

```sql
create extension pageinspect;
create function rnd(n int) returns text language sql volatile as
 $$ select left(string_agg(chr(33+floor(random()*94)::int), ''), n) from generate_series(1,n) $$;
create table th(n int, v text);
insert into th select n, rnd(n) from unnest(array[1000,1900,1990,2000,2010,2100,4000,10000]) n;
select n, pg_column_size(v), lp_len from th
 join lateral (select lp_len from heap_page_items(get_raw_page('th',0))
               where lp = (th.ctid::text::point)[1]::int) h on true;
select reltoastrelid::regclass from pg_class where relname='th' \gset
select chunk_id, count(*), max(length(chunk_data)), sum(length(chunk_data))
from :reltoastrelid group by 1;
```

Quan sát: tới 2.000 byte ở trong dòng (`lp_len` = n + 32); từ 2.010 byte `lp_len` = 46. Số chunk: 2, 2, 3, 6 cho 2.010 / 2.100 / 4.000 / 10.000 byte.

### Lab 2 — Bốn chiến lược

Chuỗi `repeat(md5('x'),2000)` (64.000 byte):

| Cột | `pg_column_size` | Nén | Toast |
|---|---|---|---|
| EXTENDED (pglz) | 779 | pglz | 0 |
| EXTENDED lz4 | 301 | lz4 | 0 |
| MAIN | 779 | pglz | 0 |
| EXTERNAL | 64.000 | — | có |

`PLAIN` với chuỗi 10.000 byte: `ERROR: row is too big: size 10032, maximum size 8160`. Với `MAIN` và dữ liệu không nén được: 5.000 byte ở trong dòng, 10.000 byte ra ngoài.

### Lab 3 — Đọc lát

Ba bảng chứa `text` và `bytea` 10.000.000 byte (EXTERNAL; pglz; lz4), đo bằng `explain (analyze, buffers, costs off) select substr(...)`.

| Phép toán (buffer / ms) | EXTERNAL | pglz (117.882 byte) | lz4 (42.430 byte) |
|---|---|---|---|
| `octet_length(t)` | 1 / 0,007 | 1 / 0,008 | 1 / 0,013 |
| `substr(t,1,100)` | 4 / 0,01 | 3 / 0,01 | 8 / 0,04 |
| `substr(t,1000000,100)` | 510 / 4,4 | 17 / 4,8 | 8 / 7,3 |
| `substr(t,5000000,100)` | 1.269 / 15,9 | 17 / 16,3 | 8 / 22,9 |
| `substr(b,5000000,100)` | 4 / 0,03 | 17 / 0,48 | 8 / 1,8 |
| `length(t)` | 1.269 / 14,0 | 17 / 12,3 | 8 / 18,9 |

Dữ liệu này lặp rất mạnh và nằm trọn trong cache, nên số thời gian không so sánh được pglz với lz4 một cách tổng quát.

### Lab 4 — JSONB, UPDATE, vacuum

```sql
create table docs(id int primary key, status text, hits int default 0, doc jsonb);
create function mkdoc(i int) returns jsonb language sql volatile as $$
 select jsonb_object_agg('k'||g, md5(random()::text)||md5(random()::text))
        || jsonb_build_object('type', case when i%10=0 then 'a' else 'b' end)
 from generate_series(1,800) g $$;
insert into docs select i,'new',0,mkdoc(i) from generate_series(1,1000) i;

select pg_current_wal_lsn() a \gset
update docs set doc = jsonb_set(doc,'{type}','"z"');
select pg_current_wal_lsn() b \gset
select pg_size_pretty(pg_wal_lsn_diff(:'b',:'a'));
```

Số liệu ở mục 5 và vấn đề 2, 3, 5. Lưu ý: chuỗi hex ngẫu nhiên không được pglz nén (không đạt 25%), nên `pg_column_compression` là NULL.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Cột lớn hơn 2 kB thì bị TOAST"
> Điều kiện là cả tuple vượt ngưỡng, và giá trị có thể chỉ bị nén mà vẫn ở trong dòng.

> [!question]- "EXTENDED nghĩa là luôn ra ngoài dòng"
> Không. Nén trước; nếu tuple đã đủ nhỏ thì ở lại.

> [!question]- "`UPDATE` cột status sẽ chép lại cả JSONB"
> Không, nếu giá trị ngoài dòng không đổi thì con trỏ được giữ. [T1] (Giá trị nén **trong dòng** thì được chép cùng tuple mới.)

> [!question]- "`jsonb_set` chỉ ghi khoá thay đổi"
> Không. Nó tạo giá trị mới; TOAST ghi lại toàn bộ.

> [!question]- "Đổi `default_toast_compression` là dữ liệu được nén lại"
> Chỉ giá trị ghi mới. [T3]

> [!question]- "Bảng nhỏ (`pg_relation_size`) thì quét rẻ"
> `pg_relation_size` chỉ tính heap chính. Dùng `pg_table_size`.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Bảng có 4 cột text, mỗi cột 600 byte ngẫu nhiên. Có TOAST không?
> Có: tuple khoảng 2.400 byte, vượt 2.032. Một cột (lớn nhất) bị đẩy ra là đủ.

> [!question]- Câu 2. Lưu file nhị phân, cần đọc theo dải byte. Chọn gì?
> `bytea` với `SET STORAGE EXTERNAL`, đặt **trước khi** nạp dữ liệu.

> [!question]- Câu 3. Vì sao đếm theo `doc->>'type'` chậm dù heap chỉ 12 page?
> Mỗi hàng phải detoast toàn bộ tài liệu để lấy một khoá.

> [!question]- Câu 4. `VACUUM` xong bảng toast không nhỏ đi. Có lỗi không?
> Không. Vacuum thường chủ yếu đánh dấu chỗ trống để dùng lại.

> [!question]- Câu 5. Dữ liệu lặp theo khối 8 kB, nén mặc định trên 16 có tác dụng không?
> Với pglz thì gần như không (cửa sổ 4.095 byte); lz4 nén được.

> [!question]- Câu 6. Vì sao test với chuỗi `aaaa…` không phát hiện lỗi index row size?
> Vì nó nén rất tốt trước khi vào index.

---

## 10. Checklist thực hành

- [ ] Biết bảng nào có toast lớn: so `pg_relation_size` với `pg_table_size`.
- [ ] Không `SELECT *` trên bảng có cột lớn; đo latency ở client.
- [ ] Trường dùng để lọc/sắp xếp nằm ở cột riêng.
- [ ] Phần hay đổi tách khỏi payload lớn.
- [ ] Theo dõi dead tuple của bảng toast và tuổi của transaction cũ nhất.
- [ ] Chọn `STORAGE`/`COMPRESSION` trước khi nạp; đo bằng `pg_column_compression` trên dữ liệu thật.
- [ ] Blob rất lớn, ít khi cần giao dịch cùng hàng: cân nhắc lưu ở object storage, database giữ tham chiếu ◇ (khuyến nghị thiết kế, không phải điều tài liệu PostgreSQL nói).

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Không trải tuple qua nhiều page, 1 GB, varlena, bốn chiến lược, cấu trúc bảng toast, con trỏ 18 byte, chunk ~2000 byte, UPDATE không đổi giá trị thì không tốn | T1 |
| Mặc định `default_toast_compression` | T2, T7 |
| `SET STORAGE`, `SET COMPRESSION`, ngoại lệ `pg_restore` | T3 |
| Giới hạn 2^32 giá trị ngoài dòng | T4 |
| `toast_tuple_target`, tham số `toast.*` | T5 |
| Khoá hàng và cỡ tài liệu JSON | T6 |
| Định nghĩa ngưỡng | T8 |
| Trường của con trỏ | T9 |
| Bốn lượt, đọc chunk theo thứ tự, xoá kèm | T10 |
| Luật "hơn 2 byte", cách lưu và xoá chunk | T11 |
| Tham số pglz, offset 4.095 | T12 |
| `substr` trên encoding nhiều byte | T13 |
| pglz lấy một phần, lz4 lấy toàn bộ | T14 |
| Mọi số đo | Lab trên 16.16 |
| `pg_statio_all_tables.toast_blks_*` | U1 |
| `EXPLAIN (SERIALIZE)` từ 17 | U2 |
| Nạp lười thuộc tính trong Hibernate | U3 |
| `jsonb_to_record` giảm detoast | Lab trên 16.16 |
| `VACUUM FULL`, `REPACK` | U4, U5, T7 |
| `pg_column_compression` không detoast | U6 và lab |
| ◇ Khuyến nghị object storage | Ý kiến thiết kế |

### Danh mục nguồn

- **T1** — *TOAST*: https://www.postgresql.org/docs/current/storage-toast.html
- **T2** — *Client Connection Defaults*: https://www.postgresql.org/docs/current/runtime-config-client.html
- **T3** — `ALTER TABLE`: https://www.postgresql.org/docs/current/sql-altertable.html
- **T4** — *PostgreSQL Limits*: https://www.postgresql.org/docs/current/limits.html
- **T5** — `CREATE TABLE`: https://www.postgresql.org/docs/current/sql-createtable.html
- **T6** — *JSON Types*: https://www.postgresql.org/docs/current/datatype-json.html
- **T7** — PostgreSQL 19 release notes: https://www.postgresql.org/docs/release/19.0/
- **T8** — `heaptoast.h`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/access/heaptoast.h
- **T9** — `varatt.h`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/include/varatt.h
- **T10** — `heaptoast.c`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/heap/heaptoast.c
- **T11** — `toast_internals.c`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/common/toast_internals.c
- **T12** — `pg_lzcompress.c`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/common/pg_lzcompress.c
- **T13** — `varlena.c`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/utils/adt/varlena.c
- **T14** — `detoast.c`: https://raw.githubusercontent.com/postgres/postgres/REL_19_STABLE/src/backend/access/common/detoast.c
- **U1** — `monitoring.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/monitoring.sgml
- **U2** — `release-17.sgml`: https://raw.githubusercontent.com/postgres/postgres/REL_17_0/doc/src/sgml/release-17.sgml
- **U3** — Hibernate ORM 7.4.9, *Bytecode Enhancement*: https://raw.githubusercontent.com/hibernate/hibernate-orm/7.4.9/documentation/src/main/asciidoc/userguide/chapters/pc/BytecodeEnhancement.adoc
- **U4** — `vacuum.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/vacuum.sgml
- **U5** — `repack.sgml` (19.0): https://raw.githubusercontent.com/postgres/postgres/REL_19_0/doc/src/sgml/ref/repack.sgml
- **U6** — `varlena.c` (19.0), `pg_column_compression`: https://raw.githubusercontent.com/postgres/postgres/REL_19_0/src/backend/utils/adt/varlena.c

> Lưu ý trung thực: (1) Mã nguồn đối chiếu là nhánh 19, lab chạy 16.16; hành vi đo được khớp với những gì đã đọc nhưng không chứng minh mã hai bản giống nhau. (2) Trang TOAST không mô tả bốn lượt; phần đó lấy từ `heaptoast.c` (đã đối chiếu lại trực tiếp với mã 19.0 ngày 2026-12-24). (3) Số thời gian đo trên máy 2 vCPU, dữ liệu nằm trong cache, dữ liệu tổng hợp.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23 PostgreSQL: backup và point-in-time recovery]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat|REL-PG-25 PostgreSQL: bảo mật từ kết nối tới từng hàng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Lưu trữ và bộ nhớ|Lưu trữ và bộ nhớ]]:** ← [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho|REL-PG-20 PostgreSQL: kiến trúc process và bộ nhớ]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-01-InnoDB-Kien-Truc-Page-Index-Buffer-Pool|REL-MY-01 InnoDB: kiến trúc page, index và buffer pool]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
