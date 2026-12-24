---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, backup, restore, disaster-recovery, pitr, rpo, rto, runbook, learning]
aliases: [Backup và DR, RPO RTO, kiểm thử khôi phục, disaster recovery runbook]
---

# L3-11 — Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook

> **Bài này dành cho ai?** Hệ thống của bạn "đã có backup" và "đã có replica", nhưng chưa ai trả lời được bằng số: mất tối đa bao nhiêu dữ liệu, mất bao lâu để chạy lại, và lần cuối khôi phục thành công là khi nào. Bài này là phần **xuyên engine**: thiết kế, kiểm thử, vận hành. Cơ chế từng engine: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR|REL-PG-23]], [[Database-Mastery/03-Relational/MySQL/REL-MY-09-MySQL-Backup-Va-Point-In-Time-Recovery|REL-MY-09]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-07-Backup-Recovery-Model-Log-Chain-PITR|REL-MS-07]], so sánh ở [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08]].
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. RPO, RTO và MTD khác nhau thế nào, và thành phần nào quyết định từng con số?
> 2. Vì sao replica không thay được backup?
> 3. Giao dịch đã commit vẫn có thể không nằm trong kho backup trong trường hợp nào?
> 4. Kiểm tra checksum của backup chứng minh được gì và không chứng minh được gì?
> 5. Khôi phục về một thời điểm xong thì dữ liệu ghi sau thời điểm đó đi đâu?
> 6. Một runbook dùng được lúc 3 giờ sáng cần có gì?

> [!summary] TL;DR (7 dòng)
> 1. **RPO** là lượng dữ liệu được phép mất, **RTO** là thời gian được phép gián đoạn; cả hai phải đo bằng diễn tập, không suy từ cấu hình.
> 2. Replica bảo vệ khỏi hỏng máy; nó sao chép trung thành cả `DROP TABLE`.
> 3. PITR = base backup + chuỗi log liên tục. **Đứt một mắt xích là mất mọi điểm phía sau.**
> 4. RPO của kho log bằng phần log chưa rời khỏi máy.
> 5. Backup chưa khôi phục thử chỉ là giả thuyết.
> 6. Giữ ít nhất một bản sao ở ngoài vùng sự cố và ngoài tầm quyền của tài khoản vận hành.
> 7. Sau khi khôi phục về quá khứ còn một bài toán nghiệp vụ: đối soát phần đã mất và các hệ xung quanh.

---

## 0. Ẩn dụ: bảo hiểm có điều khoản

Backup giống hợp đồng bảo hiểm mà bạn chỉ biết điều khoản loại trừ khi đi đòi tiền. Diễn tập khôi phục là đọc hợp đồng **trước** khi cháy nhà.

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> PostgreSQL 19 đã phát hành (2026-11-19) [P19]; tài liệu trích từ nhánh 18, lab chạy trên **16.16**. Incremental backup bằng `pg_basebackup --incremental` và `pg_combinebackup` có trong tài liệu nhánh 18 [P1], **không có trong lab**.

---

## 2. RPO, RTO, MTD

NIST SP 800-34 định nghĩa: **RPO** là thời điểm trước sự cố mà dữ liệu có thể được khôi phục về (đo lượng mất chấp nhận được); **RTO** là thời gian tối đa một tài nguyên được phép không sẵn sàng trước khi ảnh hưởng không chấp nhận được; **MTD** là tổng thời gian gián đoạn quy trình nghiệp vụ mà người sở hữu chấp nhận. RTO thường phải nhỏ hơn MTD vì còn thời gian xử lý lại công việc. [N1]

![[Database-Mastery/assets/dbm-l3-11-01-rpo-rto.svg]]

Hai hệ quả thiết kế:

- RPO, RTO là thuộc tính **của từng loại dữ liệu**, không phải của "database". Sổ cái giao dịch và bảng cache tìm kiếm (dựng lại được) không cần cùng mức.
- Mỗi bậc RPO có một cơ chế tương ứng:

| Muốn RPO | Cơ chế tối thiểu | Cái giá |
|---|---|---|
| Một ngày | Dump hoặc snapshot hằng đêm | Rẻ |
| Vài phút | Base backup + lưu trữ log, ép cắt segment định kỳ | Vận hành kho log |
| Vài giây | Stream log liên tục ra kho ngoài | Thêm một thành phần phải giám sát |
| Gần 0 khi hỏng một máy | Replication đồng bộ | Độ trễ commit, phụ thuộc replica ([[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09]]) |

Hàng cuối không chống được lỗi logic: nó cần đi **kèm** một trong ba hàng trên.

---

## 3. Vật liệu khôi phục

| Loại | Bản chất | Khôi phục được | Giới hạn |
|---|---|---|---|
| Logical dump | Câu lệnh hoặc dữ liệu xuất qua SQL | Từng bảng, khác phiên bản | Chậm với database lớn; chỉ là một thời điểm |
| Physical base backup | Chép file dữ liệu | Cả instance | Cùng major version và kiến trúc [P6] |
| Log (WAL, binlog, redo) | Chuỗi thay đổi | Bất kỳ thời điểm sau base | Phải liên tục |
| Snapshot ổ đĩa | Ảnh tầng block | Nhanh | Snapshot các volume phải đồng thời, nếu không thì không dùng được [P6]; thường cùng nhà cung cấp, cùng quyền |

`pg_dump` cho bản xuất nhất quán trong khi database vẫn chạy, nhưng chỉ **một** database; role và tablespace là đối tượng toàn cluster, cần `pg_dumpall`. [P2] Đây là lỗ hổng hay gặp: khôi phục được bảng nhưng không có role nào.

Ngoài dữ liệu, bộ khôi phục phải gồm: cấu hình server, khoá mã hoá (mất khoá thì bản backup mã hoá vô dụng), extension và phiên bản binary, DNS và thông tin kết nối, danh sách job định kỳ.

---

## 4. PITR ở mức khái niệm

Trình tự chung: khôi phục base backup rồi phát lại log tới điểm đích. MySQL mô tả đúng ý này: khôi phục full backup rồi đưa dần lên thời điểm muộn hơn. [M1] Với PostgreSQL:

- `archive_command` phải trả 0 **khi và chỉ khi** lưu thành công; server dựa vào đó để tái sử dụng segment. [P3]
- Nếu kho lỗi, WAL tích lại; `pg_wal` đầy thì server PANIC và nằm im cho tới khi có chỗ, giao dịch đã commit không mất. [P3]
- Lệnh chỉ được gọi cho segment **đã đầy**; hệ ghi ít cần `archive_timeout`, khoảng một phút là hợp lý theo tài liệu. [P4]
- Mỗi lần khôi phục xong tạo **timeline** mới để WAL mới không ghi đè lịch sử cũ. [P3]

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — "Đã commit" không có nghĩa là "đã ở trong kho"

**Hiện tượng.** Máy chủ cháy. Khôi phục thành công, nhưng thiếu các đơn hàng cuối cùng.

**Nguyên nhân.** Commit chỉ bảo đảm log bền trên máy chủ đó. Kho archive chỉ nhận segment hoàn chỉnh. Phần log trong segment đang viết dở chết cùng máy.

**Lab.** Sau một lần `pg_switch_wal()`, chèn một hàng vào bảng `marker` rồi khôi phục **chỉ từ archive**: bảng `marker` có (nằm trong segment đã lưu), hàng bên trong thì **không** (0 hàng).

**Xử lý.** Đặt `archive_timeout` theo RPO, hoặc stream WAL liên tục sang máy khác bằng công cụ nhận WAL, hoặc replication đồng bộ. Giới hạn: `archive_timeout` quá nhỏ làm phình kho vì mỗi segment bị cắt vẫn có kích thước đầy đủ. [P4]

**Phát hiện.** Cảnh báo theo **tuổi của segment archive thành công gần nhất**, không chỉ theo số lỗi: `pg_stat_archiver` cho `last_archived_wal`, `failed_count`. Archive treo không báo lỗi nào mà tuổi vẫn tăng.

### Vấn đề 2 — Replica sao chép cả sai lầm

![[Database-Mastery/assets/dbm-l3-11-02-lop-bao-ve.svg]]

**Hiện tượng.** `DELETE` thiếu `WHERE`; ba replica đồng bộ mất sạch sau vài mili giây.

**Nguyên nhân.** Replication tái tạo mọi thay đổi vật lý hoặc logic; nó không biết ý định.

**Xử lý và giới hạn.** PITR ra một instance **bên cạnh**, rồi trích đúng phần bị mất chép về (không quay lui cả hệ). Replica trễ (`recovery_min_apply_delay` trong PostgreSQL [P4]) cho một cửa sổ để dừng replay trước lỗi, nhanh hơn PITR nhưng chỉ trong cửa sổ trễ, và phải có người phát hiện kịp. Flashback của Oracle là hướng khác ([[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]]).

**Khó nhất là chọn điểm đích.** Lỗi thường bắt đầu trước lúc bị phát hiện, đôi khi nhiều ngày. Cần audit log hoặc đọc log để tìm giao dịch đầu tiên gây hại. Và lỗi phát hiện sau khi đã quá retention thì không lớp nào cứu được.

### Vấn đề 3 — Backup "thành công" nhưng không khôi phục được

**Hiện tượng.** Job xanh hằng đêm trong một năm; ngày cần thì file rỗng.

**Ví dụ thật.** Sự cố GitLab ngày 2017-01-31: một kỹ sư xoá nhầm thư mục dữ liệu của primary. Bản `pg_dump` lên S3 đã hỏng âm thầm vì dùng `pg_dump` 9.2 cho server 9.6, email cảnh báo lại bị từ chối; snapshot ổ đĩa không bật cho máy database. Họ phải dùng một LVM snapshot khoảng 6 giờ tuổi, mất dữ liệu nhiều giờ và gián đoạn cỡ 18 giờ, phần lớn vì chép dữ liệu từ đĩa chậm. [GL]

**Nguyên nhân.** Giám sát đo "job đã chạy" thay vì "khôi phục được".

**Xử lý: bốn tầng kiểm chứng**, mỗi tầng bắt thêm một loại lỗi:

| Tầng | Kiểm | Bắt được | Không bắt được |
|---|---|---|---|
| 1. File | Tồn tại, kích thước, tuổi hợp lý | Job chết | Nội dung hỏng |
| 2. Checksum | `pg_verifybackup` với manifest | File hỏng, thiếu | Backup chép từ nguồn đã hỏng logic; không nạp được |
| 3. Khôi phục | Dựng instance, phát log tới điểm đích | Chuỗi đứt, thiếu khoá, sai phiên bản | Dữ liệu sai nghĩa |
| 4. Nghiệp vụ | Truy vấn bất biến, đếm, đối soát, chạy `pg_amcheck` | Thiếu dữ liệu, index hỏng | Thứ bạn không nghĩ tới |

Tài liệu `pg_verifybackup` nói rõ nó không thay được việc khôi phục thử. [P5] Lab: sửa 4 byte trong một file của backup, công cụ báo `checksum mismatch`. Chi tiết `amcheck` và checksum: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-43-Hong-Du-Lieu-Checksum-Amcheck-Cuu-Du-Lieu|REL-PG-43]].

Tự động hoá tầng 3 và 4 theo lịch (hằng ngày hoặc hằng tuần), ghi lại **thời gian khôi phục**; đó chính là số đo RTO và là cảnh báo sớm khi database lớn lên.

### Vấn đề 4 — Chuỗi phụ thuộc: một mắt xích hỏng kéo theo phần sau

**Hiện tượng.** Retention dọn file cũ; bản backup "tuần trước" không dùng được.

**Nguyên nhân.** Incremental cần toàn bộ các bản trước nó; bạn phải tự theo dõi quan hệ này, đừng xoá bản còn làm nền. [P1] Log thiếu một segment thì replay dừng ở đó.

**Lab.** Giấu một segment ở giữa rồi khôi phục tới điểm đích nằm sau nó: PostgreSQL **không khởi động**, báo `recovery ended before configured recovery target was reached`. Đó là hành vi an toàn. Khôi phục **không đặt đích** thì dừng sớm mà vẫn lên bình thường: lab thứ hai (16.16) giấu segment chứa đợt ghi thứ hai, instance vẫn khởi động với 110 hàng và các đợt sau mất lặng lẽ. Hãy luôn kiểm tra điểm đạt được sau khi khôi phục.

**Xử lý.** Xoá theo **cửa sổ khôi phục** ("khôi phục được mọi thời điểm trong 14 ngày"), nghĩa là giữ base gần nhất **trước** mốc 14 ngày cùng log sau nó; dùng công cụ hiểu quan hệ này. Kiểm tra liên tục của chuỗi log như một metric.

### Vấn đề 5 — Mất vùng và kẻ xoá backup

**Hiện tượng.** Ransomware hoặc tài khoản quản trị bị chiếm: xoá database rồi xoá backup.

**Nguyên nhân.** Backup nằm cùng tài khoản, cùng quyền, cùng vùng với dữ liệu.

**Xử lý.** Sao sang tài khoản và vùng khác, quyền ghi không kèm quyền xoá, và dùng kho bất biến. Ví dụ S3 Object Lock theo mô hình WORM: ở compliance mode không ai, kể cả root, xoá hay ghi đè được phiên bản trong thời hạn giữ (tài liệu nêu lối duy nhất là xoá cả AWS account); governance mode cho người có quyền đặc biệt vượt qua. [S3] Giới hạn: compliance mode cũng không cho **bạn** xoá, nên tính chi phí và yêu cầu xoá dữ liệu theo quy định trước khi bật.

**DR site.** Ba mức thường gặp (cách phân loại của bài, ◇): chỉ có backup ở vùng khác (rẻ, RTO tính bằng giờ); replica bất đồng bộ chạy sẵn (RTO phút, RPO bằng lag); hai nơi cùng phục vụ (đắt, phải giải quyết xung đột ghi). Chuyển vùng là quyết định **của người**, vì failover nhầm khi vùng chính chỉ bị mất kết nối sẽ tạo ra hai bản ghi gốc (cơ chế failover: [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05]] và L3-12).

### Vấn đề 6 — Khôi phục xong, thế giới bên ngoài không quay lại

**Hiện tượng.** Database về 10:00, nhưng message broker, search index, file storage, cổng thanh toán đều đã ở 10:30.

**Nguyên nhân.** PITR chỉ quay ngược một kho. Đơn hàng biến mất nhưng email đã gửi, tiền đã trừ. Sequence quay lui có thể **cấp lại ID** mà hệ khác đã nhận: lab (16.16) cấp ID tới 230 (100 giao dịch riêng sau điểm đích), khôi phục về điểm đích rồi `nextval` trả **134**. PostgreSQL ghi trước vài chục giá trị sequence vào WAL, nên khi chỉ cấp rất ít ID sau đích thì có thể không thấy trùng; đừng dựa vào điều đó. Consumer CDC giữ vị trí log của timeline cũ.

**Xử lý.** Trong runbook: liệt kê mọi hệ dẫn xuất; với mỗi hệ ghi rõ "dựng lại từ database" hay "đối soát"; đẩy sequence vượt một khoảng an toàn; tạo lại replication slot, snapshot lại CDC; giữ instance hỏng nguyên trạng để trích các giao dịch sau điểm đích và phát lại có chọn lọc.

### Vấn đề 7 — RTO trên giấy và RTO lúc 3 giờ sáng

**Nguyên nhân.** RTO thực gồm cả phát hiện, ra quyết định, xin quyền truy cập, tìm đúng bản backup, chép dữ liệu, phát log, kiểm tra, trỏ lại ứng dụng. Sự cố GitLab cho thấy riêng khâu chép dữ liệu có thể chiếm phần lớn. [GL]

**Xử lý.** Runbook theo khung:

```text
1. Kích hoạt     : ai được quyết định, tiêu chí đo được (vd primary mất > N phút)
2. Đóng băng     : chặn ghi (fencing), dừng job, KHÔNG xoá gì trên máy hỏng
3. Phân loại     : hỏng máy | lỗi logic | mất vùng | bị xâm nhập  -> mỗi loại một nhánh
4. Chọn đích     : mốc thời gian/LSN, ghi lại bằng chứng
5. Khôi phục     : lệnh cụ thể, copy-paste được, ra instance MỚI
6. Xác nhận      : truy vấn bất biến + số mong đợi
7. Chuyển tải    : DNS/proxy, pool, cache
8. Đối soát      : hệ dẫn xuất, giao dịch bị mất
9. Sau sự cố     : backup mới ngay, ghi RTO/RPO đạt được
```

Nguyên tắc: thao tác phá huỷ phải có bước xác nhận đang đứng ở máy nào; khôi phục ra chỗ mới, không đè bản đang có; runbook và khoá phải truy cập được khi hệ chính đã chết. NIST nhấn mạnh kiểm thử xác nhận khả năng khôi phục, huấn luyện chuẩn bị con người; chính sách mẫu yêu cầu kiểm thử hằng năm, và phần hướng dẫn huấn luyện nói ít nhất mỗi năm một lần. [N1] Với database production, nhịp hằng quý cho diễn tập đầy đủ là khuyến nghị của tôi ◇.

---

## 6. Lab tự chạy

> [!info] Đã chạy ngày 2026-12-24, PostgreSQL 16.16
> Cluster thử nghiệm với `archive_mode=on`, 200.000 hàng. Thời gian khôi phục trên dữ liệu nhỏ này không có ý nghĩa nên không báo cáo.

```bash
# cấu hình (cần restart)
archive_mode = on
archive_command = 'test ! -f /tmp/arch/%f && cp %p /tmp/arch/%f'

pg_basebackup -D base -Fp -X stream -c fast
pg_verifybackup base                       # backup successfully verified
# ghi thêm 2 hàng, chờ 1s, lấy T=now(), chờ 1s, DROP TABLE ord, pg_switch_wal()

cp -a base r1 && rm -rf r1/pg_wal/*        # mô phỏng: chỉ còn archive
cat >> r1/postgresql.auto.conf <<EOF
port = 55612
archive_mode = off
restore_command = 'cp /tmp/arch/%f %p'
recovery_target_time = '$T'
recovery_target_action = 'promote'
EOF
touch r1/recovery.signal && pg_ctl -D r1 start
```

Kết quả quan sát: bảng `ord` trở lại với 200.002 hàng (gồm hai hàng ghi sau base), timeline thành 2, log có dòng `recovery stopping before commit of transaction ...`.

Đặt `archive_mode = off` ở bản khôi phục là chủ ý: để instance diễn tập không ghi đè kho của production.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Có 2 replica nên không cần backup"
> Replica nhân bản cả lỗi logic.

> [!question]- "Cloud tự backup rồi"
> Kiểm tra retention, phạm vi (vùng, tài khoản), quyền xoá, và đã khôi phục thử chưa. Trách nhiệm chia sẻ tuỳ dịch vụ ◇.

> [!question]- "Checksum xanh là backup tốt"
> Không thay được khôi phục thử. [P5]

> [!question]- "PITR đưa hệ thống về đúng trạng thái cũ"
> Chỉ database. Các hệ ngoài vẫn ở hiện tại.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Backup đêm 01:00, archive mỗi segment, hệ rất vắng ghi, không đặt `archive_timeout`. RPO khi mất máy?
> Không chặn trên được: segment chưa đầy có thể chứa nhiều giờ thay đổi.

> [!question]- Câu 2. Vì sao base backup càng cũ thì RTO càng xấu?
> Phải phát lại nhiều log hơn.

> [!question]- Câu 3. Phát hiện lỗi logic sau 20 ngày, retention 14 ngày. Còn đường nào?
> Logical dump lưu dài hạn (nếu có), hoặc dựng lại từ hệ khác, audit log. PITR không tới được.

> [!question]- Câu 4. Vì sao khôi phục ra instance mới?
> Để giữ bằng chứng, có đường lùi nếu chọn sai điểm đích, và trích được dữ liệu sau điểm đó.

> [!question]- Câu 5. Sau khôi phục, hệ tìm kiếm có tài liệu trỏ tới đơn hàng khác nội dung. Vì sao có thể?
> Sequence quay lui và cấp lại ID mà hệ dẫn xuất đã giữ.

---

## 9. Checklist

- [ ] RPO/RTO viết ra theo từng loại dữ liệu, người nghiệp vụ đã đồng ý.
- [ ] Cảnh báo theo tuổi backup thành công, tuổi log archive, và lỗi archive; kênh cảnh báo được thử.
- [ ] Khôi phục tự động theo lịch, có truy vấn xác nhận và ghi thời gian.
- [ ] Backup gồm cả role, cấu hình, khoá mã hoá.
- [ ] Có bản sao khác tài khoản/vùng, không xoá được bằng quyền vận hành thường.
- [ ] Runbook có nhánh cho hỏng máy, lỗi logic, mất vùng, bị xâm nhập; đã diễn tập bởi người không viết nó.
- [ ] Danh sách hệ dẫn xuất và cách đối soát.

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO]]
- [[Database-Mastery/02-Co-Che-Chung/L1-03-WAL-Checkpoint-Va-Crash-Recovery]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Định nghĩa RPO, RTO, MTD; kiểm thử và huấn luyện | N1 |
| Incremental backup và phụ thuộc | P1 |
| Phạm vi `pg_dump` | P2 |
| `archive_command`, đầy `pg_wal`, timeline | P3 |
| `archive_timeout`, `recovery_min_apply_delay` | P4 |
| Giới hạn của `pg_verifybackup` | P5 |
| Ý niệm PITR của MySQL | M1 |
| S3 Object Lock | S3 |
| Sự cố GitLab 2017 | GL |
| Ràng buộc phiên bản, kiến trúc; snapshot nhiều volume | P6 |
| Kết quả lab | Tôi chạy trên PostgreSQL 16.16 |

### Danh mục nguồn

- **N1** — NIST SP 800-34 Rev.1: https://nvlpubs.nist.gov/nistpubs/legacy/sp/nistspecialpublication800-34r1.pdf
- **P1, P3** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/backup.sgml
- **P2** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/pg_dump.sgml
- **P4** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/config.sgml
- **P5** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/pg_verifybackup.sgml
- **P6** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/backup.sgml
- **M1** — https://dev.mysql.com/doc/refman/8.4/en/point-in-time-recovery.html
- **S3** — https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html
- **GL** — https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/
- **P19** — https://postgresql.org/about/news/postgresql-19-released-3449

> [!warning] Lưu ý trung thực
> Điểm còn đánh dấu ◇: ba mức DR (cách phân loại của bài); trách nhiệm chia sẻ của cloud (chưa đối chiếu); nhịp diễn tập hằng quý (ý kiến của tôi). NIST SP 800-34 viết cho hệ thống liên bang Mỹ và tôi chỉ đọc một phần tài liệu. Lab không bao gồm incremental backup, replica trễ, MySQL, Oracle, SQL Server.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-10-Thay-Doi-Schema-Khong-Dung-Expand-Contract|L3-10 Thay đổi schema không dừng: expand/contract, backfill, khoá DDL]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#WAL, recovery, backup và cứu dữ liệu|WAL, recovery, backup và cứu dữ liệu]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-08-Backup-Va-PITR-Tren-Bon-Engine|REL-X-08 Backup và PITR: cùng một sự cố trên bốn engine]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu|L3-16 Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
