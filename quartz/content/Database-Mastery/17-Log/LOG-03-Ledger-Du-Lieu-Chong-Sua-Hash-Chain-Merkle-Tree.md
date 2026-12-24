---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, log, ledger, hash-chain, merkle-tree, tamper-evident, audit, learning]
aliases: [Ledger database, Tamper-evident log, Hash chain, Merkle tree, Dữ liệu chống sửa]
---

# LOG-03 — Ledger và dữ liệu chống sửa: hash chain, Merkle tree

> **Bài này dành cho ai?** Bạn có bảng audit "chỉ insert" và được hỏi: *lấy gì chứng minh không ai, kể cả DBA, đã sửa nó?* Bài này trả lời ở mức cấu trúc dữ liệu và thứ tự thao tác.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Log và event store.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Không sửa được" khác "sửa thì bị phát hiện" ở đâu?
> 2. Hash chain phát hiện được gì và bỏ lọt gì?
> 3. Merkle tree thêm khả năng nào mà chuỗi băm không có?
> 4. Vì sao tiền tố `0x00`/`0x01` và cách xử lý nút lẻ lại quan trọng?
> 5. Hai transaction ghi đồng thời làm chuỗi rẽ nhánh thế nào?
> 6. SQL Server ledger làm những việc này ra sao?

> [!summary] TL;DR
> 1. Phần mềm không ngăn được người có toàn quyền trên máy; mục tiêu thực tế là **tamper-evident** (sửa thì lộ).
> 2. Hash chain gắn mỗi bản ghi với toàn bộ quá khứ, nhưng kẻ sửa được bảng cũng **tính lại được cả chuỗi**.
> 3. Bảo đảm chỉ xuất hiện khi có **mốc neo ngoài** database (digest) và có job **thật sự kiểm**.
> 4. Merkle tree cho **inclusion proof** và **consistency proof** dài O(log n), không cần đưa toàn bộ dữ liệu cho người kiểm.
> 5. Cần mã hoá đầu vào băm không mơ hồ, và tuần tự hoá điểm cuối chuỗi.
> 6. Toàn vẹn không phải đúng đắn: dữ liệu sai ngay từ lúc ghi vẫn băm "đúng".

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Lab chạy trên **PostgreSQL 16.16** (Ubuntu 24.04), psycopg 3.3.11, Python 3.13.18. Cấu trúc Merkle theo **RFC 9162** (Certificate Transparency 2.0). Phần SQL Server theo tài liệu Microsoft Learn hiện hành; không chạy trong bài.

---

## 0. Ẩn dụ: niêm phong và công chứng

Đóng dấu giáp lai giữa các trang: thay một trang thì dấu lệch. Nhưng người giữ cả quyển **và** con dấu có thể đóng lại toàn bộ. Chỉ khi một bản chụp dấu trang cuối được gửi cho bên thứ ba, việc đóng lại mới lộ.

---

## 1. Mô hình đe doạ trước, cấu trúc sau

| Kẻ tấn công | Append-only bằng quyền | Hash chain | Hash + neo ngoài |
|---|---|---|---|
| Ứng dụng lỗi hoặc user ứng dụng | Chặn được | Phát hiện | Phát hiện |
| Chủ bảng hoặc superuser sửa dòng | Không chặn | Phát hiện **nếu** không tính lại | Phát hiện |
| Người sửa dòng rồi tính lại chuỗi | Không | **Không** | Phát hiện |
| Người kiểm soát cả database lẫn nơi lưu mốc | Không | Không | **Không** |
| Người ghi dữ liệu sai ngay từ đầu | Không | Không | Không |

Tài liệu ledger của SQL Server nói cùng ý: nó không ngăn được người có quyền ở mức máy sửa trực tiếp file, nó bảo đảm việc đó **bị phát hiện khi verify**, với điều kiện digest được bảo vệ ([Ledger overview](https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview)).

---

## 2. Hash chain

`h_i = SHA-256(h_{i-1} ‖ encode(record_i))`, với `h_0` là hằng số. Vì `h_i` phụ thuộc `h_{i-1}`, đổi một bản ghi cũ làm đổi mọi hash sau nó.

![[Database-Mastery/assets/dbm-log-03-hash-chain-tan-cong.svg]]

Chi phí: ghi thêm O(1); kiểm toàn bộ O(n); chứng minh một bản ghi i thuộc chuỗi có đầu `h_n` cần đưa ra mọi thứ từ i đến n. Điểm cuối là chỗ yếu: cắt đuôi vẫn để lại một chuỗi **hoàn toàn hợp lệ**.

### 2.1 Mã hoá đầu vào: chỗ sai nhiều nhất

Băm là trên **byte**. Nối chuỗi trần làm mất ranh giới: `('ab','c')` và `('a','bc')` ra cùng một đầu vào. Phải có độ dài trước mỗi trường (hoặc định dạng tự phân tách), kiểu và thứ tự trường cố định, encoding cố định.

Với JSON, cùng một nội dung có nhiều dạng byte. `jsonb` của PostgreSQL không giữ khoảng trắng, thứ tự key và key trùng (chỉ giữ giá trị cuối) ([JSON types](https://www.postgresql.org/docs/18/datatype-json.html)), nên hash của chuỗi client gửi và hash của `payload::text` đọc lại **khác nhau** (đã chạy ở lab). Hai cách: lưu đúng byte đã băm (`bytea`/`text`), hoặc chuẩn hoá theo **JCS (RFC 8785)**: sắp key tất định, số theo quy tắc ECMAScript; số cần độ chính xác hơn double phải để trong string; `NaN`/`Infinity` bị cấm ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html)). Số tiền lớn viết dạng số JSON là bẫy.

Ghi kèm `hash_version` để sau này đổi thuật toán mà vẫn kiểm được đoạn cũ.

### 2.2 Cài đặt trong PostgreSQL

```sql
create table ledger(
  seq bigint primary key, payload text not null,
  prev bytea not null, hash bytea not null unique
);
create function row_hash(p bytea, s bigint, d text) returns bytea
language sql immutable as $$
  select sha256(p || int8send(s) || int4send(octet_length(d)) || convert_to(d,'UTF8'))
$$;
create function chain() returns trigger language plpgsql as $$
declare l record;
begin
  perform pg_advisory_xact_lock(42);            -- giữ tới commit
  select seq, hash into l from ledger order by seq desc limit 1;
  new.seq  := coalesce(l.seq, 0) + 1;
  new.prev := coalesce(l.hash, decode(repeat('00',32),'hex'));
  new.hash := row_hash(new.prev, new.seq, new.payload);
  return new;
end $$;
create trigger t_chain before insert on ledger
  for each row execute function chain();
```

Truy vấn kiểm (chạy với quyền chỉ đọc, ở nơi khác):

```sql
select seq from (
  select seq, payload, prev, hash,
         lag(hash,1,decode(repeat('00',32),'hex')) over (order by seq) as expect
  from ledger) x
where prev <> expect or hash <> row_hash(prev, seq, payload);
```

Lưu ý: người kiểm không nên tin hàm `row_hash` nằm trong chính database bị kiểm; chủ hàm có thể thay nó. Cài đặt lại phép băm ở phía job kiểm.

Trigger là tiện lợi, không phải hàng rào: chủ bảng tắt được nó. Seq cấp dưới khoá nên liền mạch (khác sequence, xem [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02]]), đổi lại mọi insert bị tuần tự hoá.

---

## 3. Merkle tree

Cây băm trên danh sách bản ghi. Theo [RFC 9162 mục 2.1](https://www.rfc-editor.org/rfc/rfc9162.html):

- lá: `H(0x00 ‖ d)`; nút trong: `H(0x01 ‖ trái ‖ phải)`; danh sách rỗng: `H()`;
- với n > 1 lá, cây trái chứa `k` lá, `k` là **luỹ thừa 2 lớn nhất nhỏ hơn n**.

Tiền tố khác nhau (domain separation) cần cho khả năng chống second preimage: không thể đem một nút trong giả làm lá.

### 3.1 Inclusion proof

![[Database-Mastery/assets/dbm-log-03-merkle-inclusion-proof.svg]]

Để chứng minh bản ghi thứ m nằm trong cây có root đã công bố, chỉ cần các **hash anh em** trên đường lên gốc ([RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html)). Người kiểm có bản ghi, chỉ số, kích thước cây, proof và root; không cần dữ liệu của người khác. Cây 1000 lá cần tối đa 10 hash (320 byte), 100 000 lá tối đa 17 hash (544 byte); lá nằm ở nhánh phải nông hơn cần ít hơn (ít nhất 8 và 10).

### 3.2 Consistency proof

Chứng minh cây cũ m lá là **tiền tố** của cây mới n lá, tức lịch sử chỉ được nối thêm; proof dài tối đa `ceil(log2 n) + 1` nút ([RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html)). Đây là thứ hash chain không làm gọn được: người kiểm chỉ cần giữ `(m, root_m)` từ lần trước.

```text
kiểm lần trước:  (size=60,  root_60)     ← người kiểm lưu
server đưa ra:   (size=100, root_100) + proof
hợp lệ  ⇔ từ proof tính lại được cả root_60 lẫn root_100
```

Sửa lá thứ 5 rồi dựng cây mới thì kiểm consistency với `root_60` trả `False` (lab).

### 3.3 Bẫy nút lẻ

Cài đặt "ngây thơ" hay gặp: số nút lẻ thì nhân đôi nút cuối. Khi đó `[a,b,c]` và `[a,b,c,c]` cho **cùng root** (đã chạy). Hai tập dữ liệu khác nhau có cùng cam kết là hỏng từ gốc. Cách chia của RFC 9162 không nhân đôi nên hai root khác nhau. Đừng tự phát minh cây; dùng đặc tả đã công bố và luôn cam kết cả **kích thước cây** cùng root.

---

## 4. Neo: nơi bảo đảm thật sự đến từ

![[Database-Mastery/assets/dbm-log-03-neo-digest.svg]]

**Digest** là hash đại diện toàn bộ trạng thái ledger tại một thời điểm, đem cất ngoài tầm người có thể sửa database. Lựa chọn nơi cất: object storage có chính sách bất biến (WORM), dịch vụ sổ cái độc lập, hoặc bên đối tác; SQL Server liệt kê Azure Blob Storage với immutability policy, Azure Confidential Ledger, thiết bị WORM tại chỗ ([Ledger overview](https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview)).

Ba điều kiện:

1. **Tách quyền**: tài khoản ghi digest không xoá hoặc sửa được; DBA không quản kho digest.
2. **Đủ thường xuyên**: thay đổi sau digest cuối chưa được che.
3. **Có kiểm**: digest không ai so sánh thì không phát hiện gì.

Ký số digest thêm **chống chối bỏ** (ai phát hành) và cho bên ngoài kiểm; trong Certificate Transparency, tree head được ký ([RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html)). Chữ ký không thay được neo: người giữ khoá ký vẫn ký được một lịch sử khác, nên cần người khác đã lưu các head cũ để đối chiếu.

---

## 5. Ledger trong SQL Server (ví dụ sản phẩm)

Theo [Ledger overview](https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview):

- hàng bị một transaction thay đổi được băm SHA-256 thành Merkle tree; các transaction lại thành Merkle tree tạo một **block**; hash block nối với block trước: Merkle tree bên trong, chain bên ngoài;
- **append-only ledger table** chặn `UPDATE`/`DELETE` ở mức API; **updatable ledger table** cho sửa/xoá nhưng giữ bản cũ trong history table, kèm ledger view;
- ledger database phải chọn lúc tạo, không chuyển đổi sau;
- verify nhận digest đã lưu, tính lại từ trạng thái hiện tại và so sánh.

Block đóng khi một trong các sự kiện: khoảng 30 giây nếu bật lưu digest tự động, khi gọi `sys.sp_generate_database_ledger_digest`, hoặc khi đủ 100 nghìn transaction; việc đóng block chạy đơn luồng, bất đồng bộ ([Database ledger](https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-database-ledger)). Ý thiết kế đáng học: **không** bắt mỗi transaction xếp hàng ở đầu chuỗi; transaction băm song song, việc nối chuỗi dồn vào khâu đóng block.

---

## 6. Những vấn đề hóc búa

### 6.1 Chuỗi rẽ nhánh khi ghi đồng thời
**Hiện tượng:** hai bản ghi cùng `prev`. **Cơ chế:** ở READ COMMITTED, cả hai đọc "đầu chuỗi" trước khi bên kia commit; trong lab (bảng không có ràng buộc unique trên `seq` hay `prev`) hai session đều ghi `prev = genesis`. **Xử lý:** khoá giữ tới commit (advisory lock hoặc `FOR UPDATE` trên hàng head), hoặc `unique(prev)` để bên thua lỗi và retry, hoặc một writer duy nhất. **Giới hạn:** tuần tự hoá; thông lượng ≤ 1 / thời gian giữ khoá (số đo minh hoạ ở LOG-02 mục 3.2). **Mở rộng:** chia nhiều chuỗi theo tenant hoặc tài khoản rồi định kỳ gom head của chúng vào một Merkle root để neo; hoặc băm theo block như mục 5. **Lưu ý:** ở REPEATABLE READ, snapshot lấy trước khi có khoá nên phiên phải chờ vẫn đọc head cũ. Đã chạy trên 16.16 với bảng mục 2.2: phiên đó nhận `duplicate key ... ledger_pkey` thay vì rẽ nhánh, nhờ `seq` là khoá chính; không có unique nào trên `seq`/`prev` thì chuỗi rẽ nhánh. Giữ READ COMMITTED, hoặc sẵn sàng retry.

### 6.2 "Chuỗi vẫn OK" nhưng dữ liệu đã đổi
**Cơ chế:** kẻ sửa tính lại toàn bộ; hoặc cắt đuôi. **Phát hiện:** chỉ bằng mốc ngoài. **Bẫy ngược:** chỉ so mốc mà không tính lại cũng sai, vì sửa `payload` không đổi cột `hash` đang lưu. Job kiểm phải làm **cả hai** (lab mục 7).

### 6.3 Xoá dữ liệu theo quy định
**Vấn đề:** xoá bản ghi làm gãy chuỗi. **Cách làm:** trong chuỗi chỉ băm **commitment** `H(salt ‖ dữ liệu)`; dữ liệu và salt để bảng riêng, xoá được. Chuỗi vẫn kiểm được, nội dung không còn. **Giới hạn:** không có salt ngẫu nhiên thì giá trị ít khả năng (số điện thoại) dò ngược được bằng băm thử; hash còn lại có còn là dữ liệu cá nhân hay không là câu hỏi pháp lý.

### 6.4 Đúng hash, sai sự thật
Ledger chứng minh "không đổi từ lúc ghi", không chứng minh "ghi đúng". Ứng dụng bị chiếm có thể ghi giao dịch giả hợp lệ. Cần thêm xác thực người ghi (chữ ký từng bản ghi bởi khoá phía client), đối soát nghiệp vụ, và bất biến kiểu tổng nợ bằng tổng có.

### 6.5 Kiểm O(n) không chạy nổi
**Cơ chế:** n tăng mãi. **Xử lý:** kiểm tăng dần từ checkpoint đã kiểm (kèm hash tại đó), thêm một lượt kiểm toàn bộ theo chu kỳ dài, vì kiểm tăng dần không thấy sửa đổi ở đoạn đã qua. Merkle consistency proof xác nhận phần cũ còn là tiền tố, nhưng chỉ đúng nếu bên dựng proof tính từ dữ liệu thật; so dữ liệu với cây vẫn cần đọc dữ liệu.

### 6.6 Khôi phục từ backup
Restore về thời điểm cũ tạo lịch sử ngắn hơn mốc neo, và sau đó là một nhánh mới. Đúng về mặt kỹ thuật là "không nhất quán". Runbook phải ghi lại sự kiện khôi phục, giữ digest của cả hai nhánh, và giải trình được. Liên quan timeline: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]].

### 6.7 Đồng hồ và thứ tự
Timestamp trong bản ghi do máy chủ ghi đặt; chuỗi chỉ chứng minh **thứ tự**, không chứng minh giờ. Neo digest ở bên thứ ba cho một cận trên: dữ liệu đã tồn tại trước thời điểm bên đó nhận (dịch vụ timestamp theo [RFC 3161](https://www.rfc-editor.org/rfc/rfc3161.html) cấp bằng chứng rằng dữ liệu đã tồn tại trước một thời điểm).

---

## 7. Phòng thí nghiệm (đã chạy thật)

> [!info] PostgreSQL 16.16 cluster riêng, psycopg 3.3.11, Python 3.13.18, ngày 2026-12-24. Đã dừng cluster sau lab.

Lab 1: tạo bảng và trigger như mục 2.2, chèn 4 dòng, lưu mốc `(4, h4)` ở biến Python (đóng vai kho ngoài), rồi tấn công bằng superuser.

```sql
update ledger set payload='order-2 999' where seq=2;           -- tấn công 1
do $$ declare r record; p bytea := decode(repeat('00',32),'hex'); h bytea;
begin                                                           -- tấn công 2
  for r in select * from ledger order by seq loop
    h := row_hash(p, r.seq, r.payload);
    update ledger set prev=p, hash=h where seq=r.seq; p := h;
  end loop;
end $$;
delete from ledger where seq=4;                                 -- tấn công 3 (sau khi neo lại)
```

| Bước | Kiểm chuỗi nội bộ | So mốc ngoài |
|---|---|---|
| Ban đầu | OK | OK |
| Sửa dòng 2 | Hỏng tại seq 2 | OK (không thấy) |
| Tính lại chuỗi | OK (bị qua mặt) | **Lệch** |
| Xoá dòng cuối | OK (bị qua mặt) | **Lệch** |

Lab 2: cài Merkle theo RFC 9162 bằng Python và thuật toán verify của mục 2.1.3.2, 2.1.4.2.

```python
import hashlib
H = lambda b: hashlib.sha256(b).digest()
leaf = lambda d: H(b'\x00' + d)
node = lambda l, r: H(b'\x01' + l + r)
def split(n):
    k = 1
    while k * 2 < n: k *= 2
    return k
def mth(D):
    if not D: return H(b'')
    if len(D) == 1: return leaf(D[0])
    k = split(len(D)); return node(mth(D[:k]), mth(D[k:]))
def path(m, D):                      # inclusion proof
    if len(D) == 1: return []
    k = split(len(D))
    return path(m, D[:k]) + [mth(D[k:])] if m < k else path(m-k, D[k:]) + [mth(D[:k])]
def verify_incl(i, n, h, proof, root):
    if i >= n: return False              # bước 1 của 2.1.3.2
    fn, sn, r = i, n-1, h
    for p in proof:
        if sn == 0: return False
        if fn & 1 or fn == sn:
            r = node(p, r)
            while not fn & 1 and fn: fn >>= 1; sn >>= 1
        else:
            r = node(r, p)
        fn >>= 1; sn >>= 1
    return sn == 0 and r == root
```

Kết quả: với mọi n từ 1 đến 130, **8515** inclusion proof và **8385** consistency proof đều verify đúng; sửa một lá rồi kiểm consistency 60→100 cho `False`; cây nhân đôi nút lẻ cho `root([a,b,c]) == root([a,b,c,c])` là `True`, cây RFC cho `False`.

Lab 3: hai session ghi đồng thời không khoá đều nhận `prev = 'genesis'`; `json` giữ `{"b":1,  "a":2, "a":3}` còn `jsonb` trả `{"a": 3, "b": 1}`, hai hash khác nhau.

**Chưa chạy:** SQL Server ledger, ký số, kho WORM.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Bảng chỉ cấp quyền INSERT là chống sửa"
> Chống ứng dụng sửa, không chống người quản trị.

> [!question]- "Có hash chain là không sửa được"
> Sửa được và tính lại được. Cần neo ngoài.

> [!question]- "Ledger là blockchain"
> Dùng chung cấu trúc băm; ledger tập trung không có đồng thuận giữa các bên không tin nhau. Bảo đảm đến từ digest đã phát tán.

> [!question]- "Nhân bản sang replica là đủ làm mốc"
> Replica sao chép trung thành cả lệnh sửa, và thường cùng người quản trị.

> [!question]- "Mã hoá dữ liệu là chống sửa"
> Bảo mật khác toàn vẹn. Cần băm có neo, MAC hoặc chữ ký.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Vì sao cắt đuôi qua mặt kiểm chuỗi?
> Tiền tố của một chuỗi hợp lệ vẫn hợp lệ.

> [!question]- Câu 2. Người kiểm giữ gì để bắt server viết lại lịch sử mà không tải toàn bộ?
> Kích thước và root lần trước; yêu cầu consistency proof tới root mới.

> [!question]- Câu 3. Bỏ tiền tố 0x00/0x01 thì sao?
> Nội dung một nút trong (hai hash nối nhau) có thể được trình bày như một lá.

> [!question]- Câu 4. Digest neo mỗi 24 giờ. Rủi ro còn lại?
> Thay đổi trong vòng tối đa 24 giờ chưa được che, kể cả xoá hẳn.

> [!question]- Câu 5. Vì sao lưu `hash_version`?
> Để đổi thuật toán hoặc cách mã hoá mà đoạn cũ vẫn kiểm được.

---

## 10. Checklist

- [ ] Viết rõ mô hình đe doạ: chống ai, không chống ai.
- [ ] Mã hoá đầu vào băm không mơ hồ, có đặc tả và version.
- [ ] Đầu chuỗi được tuần tự hoá, có `unique(prev)`.
- [ ] Digest ra kho bất biến, quyền tách khỏi DBA, chu kỳ khớp mức rủi ro.
- [ ] Job kiểm độc lập tính lại **và** so mốc; cảnh báo khi job không chạy.
- [ ] Đã diễn tập: sửa thử một dòng ở môi trường thử, job có báo không.
- [ ] Có kế hoạch cho xoá dữ liệu cá nhân và restore backup.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- Cùng nhánh: [[Database-Mastery/17-Log/LOG-01-Log-Bat-Bien-Nhin-Kafka-Duoi-Goc-Luu-Tru|LOG-01]] · [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02]]
- [[Database-Mastery/03-Relational/SQL-Server/REL-MS-14-Bao-Mat-Quyen-RLS-Ma-Hoa-Audit]] · [[Database-Mastery/01-Nen-Tang-Quan-He/F-06-Mo-Hinh-Hoa-Thoi-Gian-Bitemporal-Audit]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Định nghĩa Merkle, domain separation, inclusion và consistency proof, tree head được ký | S1 |
| Ledger SQL Server: cấu trúc, loại bảng, verify, giới hạn, nơi cất digest | S2 |
| Điều kiện đóng block | S3 |
| Canonical JSON và giới hạn số | S4 |
| Hành vi `jsonb` | S5 |
| Kết quả tấn công, fork, cây nhân đôi nút, kích thước proof | Tôi chạy trong lab |

- **S1** https://www.rfc-editor.org/rfc/rfc9162.html
- **S2** https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview
- **S3** https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-database-ledger
- **S4** https://www.rfc-editor.org/rfc/rfc8785.html
- **S5** https://www.postgresql.org/docs/18/datatype-json.html
- **S6** https://www.rfc-editor.org/rfc/rfc3161.html

> [!warning] Lưu ý trung thực
> - Đã chạy trên 16.16 khi rà soát: head cũ ở REPEATABLE READ (6.1); chủ bảng `DISABLE TRIGGER` được, user khác thì không; chủ hàm thay được thân hàm bằng `CREATE OR REPLACE`.
> - Các khuyến nghị ở mục 6.3 đến 6.6 là lập luận thiết kế của tôi, không phải trích từ chuẩn.
> - Lab chứng minh cơ chế, không phải một cài đặt sẵn cho production.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/17-Log/LOG-02-Event-Sourcing-Store-Thu-Tu-Snapshot-Projection|LOG-02 Event sourcing store: thứ tự, snapshot, projection]] · [[Database-Mastery/08-Wide-Column/WC-04-Wide-Column-LWT-Paxos-Batch-Counter-Accord|WC-04 Lightweight transaction, batch, counter và giao dịch Accord]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
