---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, postgresql, relational, full-text-search, trigram, pg_trgm, gin, tsvector, unaccent, learning]
aliases: [PostgreSQL full-text search, tsvector, tsquery, pg_trgm, tìm kiếm tiếng Việt PostgreSQL, GIN pending list]
---

# REL-PG-27 — PostgreSQL: full-text search và trigram

> **Bài này dành cho ai?** Bạn đã tạo `tsvector` và GIN index, hoặc dùng `pg_trgm` cho `ILIKE '%x%'`, và giờ gặp: có lúc 1 ms, có lúc vài giây; tìm mã chứng từ không ra; người dùng gõ tiếng Việt đúng mà không khớp.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track PostgreSQL. Cú pháp cơ bản của `tsvector`, `pg_trgm` và cách chọn kiểu tìm kiếm đã có trong note cũ về tối ưu UNION và LIKE (thư mục Database-Patterns/PostgreSQL); bài này đi vào cơ chế và các bẫy.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một chuỗi đi qua những bước nào trước khi thành lexeme?
> 2. Vì sao tìm `2024` không ra chứng từ `HD-2024/001`?
> 3. Vì sao cùng câu truy vấn, từ hiếm mất 0,2 ms còn từ phổ biến mất 160 ms?
> 4. Vì sao GIN index bỗng chậm sau một đợt nạp dữ liệu?
> 5. Vì sao "hợp đồng" gõ từ máy này không khớp "hợp đồng" trong database?
> 6. Khi nào nên chuyển sang search engine?

> [!summary] TL;DR
> 1. FTS = **parser** cắt token + **dictionary** chuẩn hoá thành lexeme; `@@` so lexeme, không so chuỗi.
> 2. GIN lưu `lexeme → danh sách ctid`, **không** lưu vị trí hay weight; phrase, weight và ranking phải đọc heap.
> 3. `ts_rank` không dùng thống kê toàn cục (**không có IDF**) và phải đọc `tsvector` của mọi tài liệu khớp.
> 4. `pg_trgm` là bộ lọc gần đúng: lấy ứng viên rồi recheck; mẫu không rút được trigram nào (ví dụ `%ab%`) thì index không lọc được gì. Mẫu ngắn neo đầu (`'ab%'`) vẫn dùng được nhờ khoảng trắng đệm.
> 5. Với tiếng Việt: dùng cấu hình `unaccent` + `simple`, **chuẩn hoá NFC** ở cả hai phía.
> 6. PostgreSQL đủ dùng khi tập khớp nhỏ sau khi lọc; không đủ khi cần relevance tốt trên tập khớp lớn.

---

## 0. Ẩn dụ: mục lục cuối sách

Full-text search giống **mục lục thuật ngữ** cuối sách: đã đưa từ về dạng chuẩn, liệt kê trang, nhưng không ghi từ nằm dòng nào. Trigram giống mục lục theo **mảnh ba chữ cái**: tìm được mảnh bất kỳ giữa từ, đổi lại phải mở từng trang để kiểm lại.

---

## 1. Phiên bản

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> - Hiện hành **PostgreSQL 19**. [V1]
> - **18**: full-text search đọc file cấu hình và từ điển theo collation provider mặc định của cluster thay vì luôn libc; nếu cluster mặc định dùng ICU hoặc builtin và hành vi khác libc thì nên reindex mọi index FTS và `pg_trgm` sau khi nâng cấp. [V2]
> - **19**: parser của FTS và `pg_trgm` phân loại ký tự theo locale provider. Với database dùng provider khác libc (ICU, builtin) mà cư xử khác `LC_CTYPE` (nhất là `LC_CTYPE=C`), release notes khuyên reindex index FTS và `pg_trgm` rồi tính lại `tsvector` đã lưu sau `pg_upgrade`. [V3] Một số stemmer Snowball cũng đổi (thêm Ba Lan, Esperanto; Hà Lan đổi thuật toán), cho stem khác với một số từ [V3]; `tsvector` lưu sẵn bằng các cấu hình đó nên được tính lại (◇ suy luận: release notes không đưa chỉ dẫn riêng cho stemmer).
> - Lab chạy trên **16.16**, `UTF8`, `C.UTF-8`.

---

## 2. Đường đi từ văn bản tới index

![[Database-Mastery/assets/dbm-rel-pg-27-van-ban-toi-gin.svg]]

### 2.1 Parser rồi dictionary

Parser chia văn bản thành token có **loại** (`asciiword`, `word`, `int`, `email`, `url`, `file`…). Mỗi loại được ánh xạ tới một chuỗi dictionary; dictionary trả lexeme, trả rỗng (stop word), hoặc không nhận ra để dictionary sau xử lý. `ts_debug` cho thấy từng bước:

| Token | Loại | Lexeme (`english`) |
|---|---|---|
| `The` | asciiword | (rỗng: stop word) |
| `running` | asciiword | `run` |
| `HD` | asciiword | `hd` |
| `-2024` | **int** | `-2024` |
| `/001` | **file** | `/001` |
| `an@ex.com` | email | `an@ex.com` |
| `a.io/x?q=1` | url | giữ nguyên |

Hệ quả nhìn thấy ở dòng `-2024`: dấu gạch nối trở thành **dấu âm** của số nguyên. Đây là vấn đề 1.

### 2.2 `tsvector` và giới hạn

`tsvector` là danh sách lexeme đã sắp xếp, mỗi lexeme kèm vị trí và weight A–D. Giới hạn đáng nhớ [F2]: tối đa 256 vị trí cho một lexeme; giá trị vị trí tối đa 16.383; một `tsvector` dưới 1 MB; một lexeme dưới 2 KB. Tài liệu rất dài vì thế mất dần thông tin vị trí ở phần cuối.

### 2.3 GIN bên trong

GIN là một B-tree trên **khoá** (lexeme hoặc trigram); lá giữ *posting list* các ctid, hoặc trỏ sang *posting tree* (B-tree ctid) khi danh sách không vừa một tuple index. [F3] Một từ có ở 1 triệu tài liệu chỉ tốn một khoá.

GIN **không lưu weight**, nên truy vấn có weight phải recheck trên heap. [F4] GiST là lựa chọn khác: mỗi tài liệu thành một chữ ký độ dài cố định, **lossy**, `siglen` mặc định 124 byte, tối đa 2024. [F4] Tài liệu khuyến nghị GIN cho FTS. [F4]

### 2.4 Trigram

`pg_trgm` bỏ ký tự không phải chữ/số, thêm **hai** khoảng trắng đầu và một cuối mỗi từ, rồi cắt cửa sổ 3 ký tự: `cat` → `"  c"`, `" ca"`, `"cat"`, `"at "`. [T1] Với ký tự nhiều byte, `show_trgm('hợp')` trả về những mã hex như `0xa2f2ad`: trigram có độ dài khác 3 byte được băm CRC32 và chỉ giữ 3 byte [T2], nên có thể trùng và luôn cần recheck.

Ba độ đo và ngưỡng mặc định [T1]: `similarity` (`%`, 0,3), `word_similarity` (`<%`, 0,6), `strict_word_similarity` (`<<%`, 0,5).

---

## 3. Những vấn đề hóc búa

### Vấn đề 1 — Mã chứng từ biến dạng khi qua parser

**Hiện tượng.** Tìm `2024` không ra `HD-2024/001`.

**Nguyên nhân (lab).**

```
to_tsvector('simple','HD-2024/001')  →  '-2024':2 '/001':3 'hd':1
@@ plainto_tsquery('simple','2024')     → false
@@ plainto_tsquery('simple','HD 2024')  → false
```

Parser được thiết kế cho văn bản ngôn ngữ, không cho định danh. `'simple'` chỉ đổi dictionary, **không đổi parser**.

**Cách xử lý.** Đừng đưa mã vào FTS dạng thô. Tìm mã bằng B-tree (`=`, hoặc tiền tố với `text_pattern_ops`) hay trigram; nếu cần chung một ô tìm kiếm thì tự tách: `regexp_replace(code,'[^[:alnum:]]+',' ','g')` trước khi `to_tsvector`, và làm y hệt với truy vấn.

**Đo.** Viết test `ts_debug` trên mẫu thật của từng loại định danh.

### Vấn đề 2 — Tiếng Việt: dấu, `đ`, và NFC/NFD

**Ba lớp vấn đề.**

1. PostgreSQL không có từ điển tiếng Việt, nên dùng `simple`: tách theo âm tiết, không biết "hợp đồng" là một từ. Truy vấn `plainto_tsquery` khớp tài liệu có "hợp" và "đồng" ở bất kỳ đâu; muốn đúng cụm phải dùng `phraseto_tsquery` (và trả giá recheck).
2. Gõ không dấu. Cấu hình riêng dùng `unaccent` làm *filtering dictionary* đứng trước `simple` [U1]; lab: `to_tsvector('vi','Hợp đồng Đà Nẵng') @@ plainto_tsquery('vi','hop dong da nang')` cho `true`, và `unaccent` đổi được cả `Đường` → `Duong`.
3. **Dạng Unicode.** Cùng chữ "hợp đồng" có thể là NFC (8 ký tự) hoặc NFD (12 ký tự, dấu tách rời). Lab: `tsvector` từ chuỗi NFD **không khớp** truy vấn NFC, và `similarity` giữa hai chuỗi nhìn giống hệt nhau chỉ là **0,18**.

**Xử lý.** Chuẩn hoá `normalize(x, NFC)` khi ghi (có thể thêm `CHECK (x IS NFC NORMALIZED)`) và khi nhận tham số tìm kiếm. `unaccent` làm tăng khớp nhầm ("bàn/bán/bản"): hãy xếp hạng khớp-có-dấu cao hơn bằng hai cột weight khác nhau.

**Bẫy khi index biểu thức.** `to_tsvector(body)` một tham số phụ thuộc `default_text_search_config` nên chỉ `STABLE`; `unaccent()` cũng `STABLE`. Cả hai `CREATE INDEX` trong lab đều lỗi `functions in index expression must be marked IMMUTABLE`. Dùng `to_tsvector('vi', body)` với cấu hình đã nhúng `unaccent`. Đừng bọc `unaccent` trong hàm tự khai `IMMUTABLE` mà quên rằng khi file luật đổi thì index thành sai âm thầm (xem thêm về volatility ở bài REL-PG-28 cùng track).

### Vấn đề 3 — Xếp hạng tốn theo số tài liệu khớp

**Hiện tượng.** `ORDER BY ts_rank(...) DESC LIMIT 10` chậm với từ phổ biến.

**Nguyên nhân.** GIN không có thứ tự theo điểm. Muốn lấy 10 tài liệu điểm cao nhất, phải tính điểm **mọi** tài liệu khớp, mỗi lần đọc `tsvector` (thường phải de-TOAST). Tài liệu nói thẳng ranking có thể rất tốn I/O và khó tránh. [F1]

**Đo** (200.000 tài liệu, heap 223 MB, GIN 16 MB):

| Truy vấn | Tài liệu khớp | Buffer | Thời gian |
|---|---|---|---|
| `kho` (phổ biến), `LIMIT 10` **không** xếp hạng | dừng sau 10 | 2 | 0,04 ms |
| `kho`, `ORDER BY ts_rank LIMIT 10` | 193.494 | 28.575 | 159 ms |
| `zirconium` (hiếm), có xếp hạng | 40 | 44 | 0,21 ms |

Planner chọn `Seq Scan` cho `kho` vì khớp gần cả bảng: index không giúp.

**Cách xử lý.** Lọc trước bằng điều kiện chọn lọc (tenant, thời gian, trạng thái); xếp hạng trên **tập ứng viên có trần** (ví dụ 1.000 bản mới nhất khớp rồi mới `ts_rank`), và nói rõ với người dùng đó là xấp xỉ. Extension bên thứ ba RUM lưu thêm thông tin vị trí trong index để xếp hạng và phrase search không phải đọc lại heap, đổi lại build và insert chậm hơn GIN [R1] (không có trong bản cài lab, chưa thử).

### Vấn đề 4 — `ts_rank` không có IDF

**Nguyên nhân.** Hàm xếp hạng chỉ nhìn tài liệu đang xét, không dùng thông tin toàn cục. [F1] Từ hiếm và từ phổ biến đáng giá như nhau.

**Đo.**

| Trường hợp | `ts_rank` |
|---|---|
| Khớp một lần từ phổ biến | 0,0608 |
| Khớp một lần từ hiếm | 0,0608 |
| Lặp từ 6 lần | 0,0907 |

Độ dài tài liệu cũng bị bỏ qua khi `normalization = 0` (mặc định): tài liệu 3 từ và 200 từ cùng được 0,0608. Với cờ `2` (chia cho độ dài): 0,0203 so với 0,0003. [F1] Weight mặc định `{D,C,B,A} = {0.1, 0.2, 0.4, 1.0}`; `ts_rank_cd` tính thêm độ gần giữa các từ và cần thông tin vị trí. [F1]

**Hệ quả.** Không có BM25 trong lõi. Nếu chất lượng thứ hạng là tính năng sản phẩm, đây là ranh giới thật; so sánh với BM25 ở [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]] và họ search engine.

### Vấn đề 5 — Trigram: khi bộ lọc không lọc

![[Database-Mastery/assets/dbm-rel-pg-27-trigram-recheck.svg]]

Bảng 500.000 mã dạng `HD-20xx-0000000`, heap 56 MB, index trigram 14 MB:

| Mẫu | Ứng viên | Kết quả | Buffer | Thời gian |
|---|---|---|---|---|
| `%0123456%` | 1 | 1 | 26 | 0,5 ms |
| `%HD-20%` | 500.000 | 500.000 | 7.353 | 137 ms |
| `%45%` (ép dùng index) | 500.000 | 29.551 (loại 470.449) | 8.930 | 181 ms |
| `%45%` (planner tự chọn Seq Scan) | — | 29.551 | — | 68 ms |

`%45%` không có trigram nào nên thoái hoá thành quét toàn bộ index. [T1] Trên 16.16, `LIKE 'QZ%'` (neo đầu) vẫn lọc còn đúng 1 ứng viên, còn `'%QZ%'` phải recheck toàn bảng 200.001 hàng (lab). Planner tự chọn đúng; rủi ro thật là **ước lượng sai** với tham số hoá, hoặc ai đó đặt `enable_seqscan=off`.

**Xử lý.** Ứng dụng yêu cầu tối thiểu 3 ký tự chữ-số liên tiếp; bỏ tiền tố chung (`HD-`) khỏi ô tìm; đặt `statement_timeout` cho API tìm kiếm.

### Vấn đề 6 — GIN pending list: đọc trả nợ cho ghi

**Hiện tượng.** Sau đợt nạp lớn, truy vấn GIN chậm cả trăm lần rồi "tự nhiên" nhanh lại.

**Cơ chế.** Một tài liệu sinh hàng chục khoá; chèn từng khoá rất tốn. Với `fastupdate` (bật mặc định), mục mới vào **pending list** chưa sắp xếp, được gộp vào cấu trúc chính khi VACUUM, autoanalyze, gọi `gin_clean_pending_list`, hoặc vượt `gin_pending_list_limit`. Truy vấn phải quét cả danh sách này; phiên nào làm tràn danh sách thì chịu dọn ngay tại chỗ (độ trễ ghi nhảy vọt). [F3]

**Đo.** 100.000 hàng nằm chờ (autovacuum tắt cho bảng, trần 64 MB): `pgstatginindex` báo **736 pending page**. Truy vấn `v @@ 'w42'`: 739 buffer index, **16,8 ms**. Sau `gin_clean_pending_list`: 3 buffer, **0,18 ms**. `ANALYZE` thủ công **không** dọn danh sách, autoanalyze thì có (khớp lab và mã nguồn: ANALYZE-only là no-op ngoài autovacuum worker [G1]).

**Xử lý.** Bảng đọc nhạy độ trễ: `fastupdate = off`, hoặc hạ `gin_pending_list_limit` (tính bằng kB) và cho autovacuum chạy sát hơn; sau bulk load chạy `VACUUM` trước khi mở truy cập. Cách đo: `pgstattuple` → `pgstatginindex()`.

### Vấn đề 7 — Gần đúng theo khoảng cách: GiST và chữ ký

`ORDER BY name <-> 'abc' LIMIT 5` chỉ GiST phục vụ được, GIN không. [T1] Nhưng "dùng được index" chưa phải "nhanh". Lab trên chuỗi 65 ký tự gần như ngẫu nhiên: `siglen` mặc định (12 byte) đọc **29.244 buffer**, 1.073 ms (đọc phần lớn index, cache lạnh); `siglen=256` đọc 16.480 buffer, 237 ms, index 129 MB. Chữ ký quá ngắn so với số trigram thì mọi nhánh cây đều "có thể khớp". Hai lần đo có trạng thái cache khác nhau nên chỉ so số buffer. Dữ liệu ngẫu nhiên là trường hợp xấu; hãy đo trên dữ liệu thật.

---

## 4. Khi nào đủ, khi nào cần search engine

| Dấu hiệu | PostgreSQL | Search engine |
|---|---|---|
| Luôn lọc theo tenant/thời gian, còn vài nghìn ứng viên | Đủ | Thừa |
| Cần nhất quán ngay sau commit | Đủ | Khó (đồng bộ trễ) |
| Tìm substring mã, tên | `pg_trgm` | Cần n-gram, tốn dung lượng |
| Relevance là tính năng chính (BM25, boost, synonym theo ngữ cảnh) | Yếu | Phù hợp |
| Facet và đếm trên hàng triệu kết quả | Đắt | Phù hợp |
| Tách từ tiếng Việt/CJK | Tự làm ở ứng dụng | Có analyzer/plugin |
| Ghi nặng trên bảng giao dịch chính | GIN làm ghi đắt | Tách tải |

Chi phí của search engine không nằm ở cụm search mà ở **đường đồng bộ**: CDC (bài [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC]]), xử lý trùng, xoá, reindex, đối soát.

---

## 5. Phòng thí nghiệm

> [!info] Đã chạy thật trên PostgreSQL 16.16 ngày 2026-12-24

```sql
create extension pg_trgm; create extension unaccent; create extension pgstattuple;
create text search configuration vi (copy = simple);
alter text search configuration vi alter mapping for hword, hword_part, word with unaccent, simple;

create table docs(id serial primary key, title text, body text,
  tsv tsvector generated always as
   (setweight(to_tsvector('vi',title),'A') || setweight(to_tsvector('vi',body),'B')) stored);
-- 200.000 hàng: body ghép ngẫu nhiên 40–160 từ từ một vốn 21 từ; 1/5000 hàng có thêm 'zirconium'
create index docs_tsv on docs using gin(tsv);

set max_parallel_workers_per_gather = 0; set jit = off;
explain (analyze, buffers)
select id, ts_rank(tsv,q) r from docs, plainto_tsquery('vi','kho') q
where tsv @@ q order by r desc limit 10;

-- NFC/NFD
select to_tsvector('simple', normalize('hợp đồng', NFD)) @@ plainto_tsquery('simple','hợp đồng');

-- pending list
create table p(id serial, v tsvector) with (autovacuum_enabled = off);
create index p_gin on p using gin(v) with (fastupdate = on, gin_pending_list_limit = 65536);
insert into p(v) select to_tsvector('simple','w'||(g%5000)||' x'||(g%777)||' common')
  from generate_series(1,100000) g;
select pending_pages, pending_tuples from pgstatginindex('p_gin');
select gin_clean_pending_list('p_gin');
```

Ghi chú thiết kế: cột sinh sẵn `GENERATED ... STORED` giúp recheck và ranking không phải tính lại `to_tsvector`; index trên biểu thức tiết kiệm dung lượng nhưng mỗi lần recheck phải parse lại văn bản (lab không đo phần này).

---

## 6. Hiểu lầm thường gặp

> [!question]- "`to_tsvector('simple', …)` là tìm đúng chuỗi?"
> Không. `simple` chỉ bỏ stemming; parser vẫn cắt và phân loại token.

> [!question]- "`LIMIT 10` nên ranking rẻ?"
> Phải tính điểm mọi tài liệu khớp rồi mới lấy 10. [F1]

> [!question]- "Có GIN thì phrase search cũng index-only?"
> Vị trí không nằm trong GIN; phải recheck trên heap. [F4]

> [!question]- "`ILIKE` + trigram luôn nhanh?"
> Chỉ khi mẫu cho trigram chọn lọc. [T1]

> [!question]- "`ts_rank` giống BM25?"
> Không có thống kê toàn cục. [F1]

---

## 7. Tự kiểm tra

> [!question]- Câu 1. Ô tìm kiếm nhận `'the'` với cấu hình `english`. Kết quả?
> `tsquery` rỗng (kèm NOTICE chỉ có stop word) nên không khớp gì. Ứng dụng cần xử lý riêng.

> [!question]- Câu 2. Dùng `websearch_to_tsquery` hay `to_tsquery` cho input người dùng?
> `websearch_to_tsquery`: không bao giờ ném lỗi cú pháp và hiểu ngoặc kép, `OR`, dấu trừ. `to_tsquery` đòi toán tử đúng cú pháp. [F1]

> [!question]- Câu 3. Sau nâng cấp major, tìm kiếm thiếu kết quả dù dữ liệu còn đủ. Nghi gì?
> Stemmer hoặc phân loại ký tự đổi: cột `tsvector` lưu sẵn và index được tạo theo luật cũ. Tính lại và reindex. [V3]

> [!question]- Câu 4. Highlight bằng `ts_headline` trên 10.000 kết quả?
> Sai: nó chạy trên văn bản gốc, chậm; chỉ gọi cho các hàng đã phân trang, và phải lọc HTML vì output không tự an toàn XSS. [F1]

---

## 8. Checklist

- [ ] Có test `ts_debug` cho mã, email, số, tiếng Việt có và không dấu.
- [ ] Chuẩn hoá NFC ở đường ghi và đường tìm.
- [ ] Cấu hình FTS được nêu tên tường minh, không dựa vào `default_text_search_config`.
- [ ] Ranking luôn có trần ứng viên hoặc điều kiện lọc chọn lọc.
- [ ] Đã quyết định `fastupdate` và có giám sát pending list.
- [ ] API tìm substring yêu cầu độ dài tối thiểu và có `statement_timeout`.
- [ ] Runbook nâng cấp có bước reindex FTS/trigram.

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| `ts_rank`, normalization, weight, chi phí, `ts_headline`, các hàm tạo tsquery | F1 |
| Giới hạn `tsvector` | F2 |
| Cấu trúc GIN, pending list | F3 |
| GIN/GiST cho FTS, weight cần recheck, `siglen` | F4 |
| Trích trigram, ngưỡng, `<->` chỉ GiST, mẫu không có trigram | T1 |
| Băm trigram nhiều byte | T2 |
| RUM so với GIN | R1 |
| `ANALYZE` thủ công không dọn pending list | G1 |
| `unaccent` là filtering dictionary | U1 |
| Thay đổi 18, 19 | V2, V3 |

- **F1** https://www.postgresql.org/docs/current/textsearch-controls.html
- **F2** https://www.postgresql.org/docs/current/textsearch-limitations.html
- **F3** https://www.postgresql.org/docs/current/gin.html
- **F4** https://www.postgresql.org/docs/current/textsearch-indexes.html
- **T1** https://www.postgresql.org/docs/current/pgtrgm.html
- **T2** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/contrib/pg_trgm/trgm_op.c (hàm `compact_trigram`)
- **R1** https://raw.githubusercontent.com/postgrespro/rum/master/README.md
- **G1** https://raw.githubusercontent.com/postgres/postgres/REL_16_16/src/backend/access/gin/ginvacuum.c (hàm `ginvacuumcleanup`)
- **U1** https://www.postgresql.org/docs/current/unaccent.html
- **V1** https://www.postgresql.org/support/versioning/
- **V2** https://www.postgresql.org/docs/release/18.0/
- **V3** https://www.postgresql.org/docs/19/release-19.html

> Lưu ý trung thực: (1) Phần RUM chỉ dựa trên README của extension, chưa chạy thử. (2) Dữ liệu lab là tổng hợp, vốn từ rất nhỏ nên từ phổ biến khớp gần toàn bảng, khuếch đại chi phí ranking. (3) Thời gian đo trên máy ảo 2 vCPU, một lần chạy, cache không được kiểm soát; số buffer đáng tin hơn số ms. (4) Không đo so sánh với search engine.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26 PostgreSQL: logical decoding và CDC]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-28-PLpgSQL-Function-Trigger-Procedure|REL-PG-28 PostgreSQL: PL/pgSQL, function, trigger, procedure]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Search, JSON và vector|Search, JSON và vector]]:** ← [[Database-Mastery/07-Search/SRCH-06-Dong-Bo-Du-Lieu-Va-Vector-Hybrid-Search|SRCH-06 Đồng bộ từ database gốc, và vector/hybrid search]] · [[Database-Mastery/03-Relational/MySQL/REL-MY-15-JSON-Full-Text-Va-Spatial|REL-MY-15 JSON, full-text và spatial]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
