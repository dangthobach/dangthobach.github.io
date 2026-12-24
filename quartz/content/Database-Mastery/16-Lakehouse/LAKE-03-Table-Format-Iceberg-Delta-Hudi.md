---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, lakehouse, iceberg, delta-lake, hudi, table-format, mvcc, learning]
aliases: [Table format, Apache Iceberg internals, Delta Lake transaction log, Apache Hudi timeline]
---

# LAKE-03 — Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)

> **Bài này dành cho ai?** Bạn hiểu WAL và MVCC của PostgreSQL, và muốn biết làm sao một đống file trên object storage có được snapshot, commit nguyên tử và `UPDATE`.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Data lake và lakehouse. Nền: [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01]] · [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02]]. Engine đọc: [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Bảng" trong lakehouse được định nghĩa bằng gì, nếu không phải bằng thư mục?
> 2. Điểm commit của Iceberg và Delta nằm ở đâu?
> 3. Hai writer cùng commit thì ai phân xử, kẻ thua làm gì?
> 4. `UPDATE` một hàng: copy-on-write và merge-on-read khác nhau thế nào?
> 5. Vì sao đổi tên cột không phải viết lại dữ liệu?
> 6. Dọn file cũ có thể làm hỏng bảng như thế nào?

> [!summary] TL;DR
> 1. Table format = **metadata liệt kê chính xác file nào thuộc phiên bản nào** + một giao thức commit.
> 2. **Iceberg:** cây metadata; commit là hoán đổi nguyên tử con trỏ tới metadata file. [I1]
> 3. **Delta:** log JSON đánh số trong `_delta_log`; mỗi file commit không được ghi đè. [D1]
> 4. **Hudi:** timeline các action có trạng thái; dữ liệu tổ chức theo file group, hai kiểu bảng CoW và MoR. [H1][H2]
> 5. Đồng thời theo kiểu **optimistic**: ghi trước, kiểm xung đột lúc commit.
> 6. File cũ không tự biến mất; **expire snapshot, dọn orphan, compaction** là việc vận hành bắt buộc.

---

## 0. Ẩn dụ: sổ danh mục của thư viện

Sách (data file) một khi đã đóng thì không sửa. Thứ quyết định "thư viện hiện có gì" là **cuốn danh mục**. Muốn sửa một cuốn, in cuốn mới rồi phát hành **bản danh mục mới** trỏ tới nó. Ai đang cầm bản danh mục cũ vẫn tìm được sách cũ, cho tới khi thủ thư đem huỷ.

## Ghi chú phiên bản (kiểm tra ngày 2026-12-24)

- **Iceberg spec:** v1, v2 (row-level delete), v3 (deletion vector, row lineage, kiểu variant/geometry, timestamp nanosecond, default value) đã được thông qua; **v4 đang phát triển, chưa chính thức**. [I1]
- **Delta:** bài đọc `PROTOCOL.md` tại tag v4.4.1. [D1]
- **Hudi:** theo trang tài liệu hiện hành. [H1][H2][H3]
- Lab: `pyiceberg` **0.12.0**, `deltalake` (delta-rs) **1.7.0**, `pyarrow` 27.0.0, filesystem cục bộ. **Không** dùng Spark, không dùng S3. Lab Hudi **chưa chạy**.

---

## 1. Vấn đề: "bảng là một thư mục" không đủ

Cách của Hive: bảng là thư mục, partition là thư mục con, đọc bảng là LIST rồi đọc mọi file. Hệ quả trên object storage (xem LAKE-02):

- Không có nguyên tử nhiều file: người đọc thấy job ghi dở.
- LIST chậm và tính tiền.
- Đổi cách partition nghĩa là viết lại dữ liệu và sửa mọi truy vấn.

Table format thay LIST bằng **danh sách file tường minh có phiên bản**.

---

## 2. Iceberg: cây metadata bất biến

![[Database-Mastery/assets/dbm-lake-03-cay-iceberg.svg]]

### 2.1 Các tầng

| Tầng | Chứa | Ghi chú [I1] |
|---|---|---|
| Table metadata file | Schema, partition spec, danh sách snapshot, snapshot hiện tại | Mỗi commit sinh file mới |
| Snapshot | `snapshot-id`, `parent-snapshot-id`, `sequence-number`, `timestamp-ms`, `summary.operation` (append, replace, overwrite, delete) | Trỏ tới manifest list (v2–v3) |
| Manifest list | Đường dẫn từng manifest, số file/hàng thêm/còn/xoá, cận theo partition | Cho phép bỏ cả manifest |
| Manifest | Mỗi entry một data/delete file, trạng thái `EXISTING`/`ADDED`/`DELETED`, thống kê theo **field id** | Được dùng lại giữa các snapshot |

Thống kê theo cột gồm số giá trị, số null, số NaN, cận dưới/trên. Cờ tính "chặt" cho biết cận có đúng giá trị thật không; thiếu cờ nghĩa là không chặt, và cận của chuỗi/binary **không bao giờ** được coi là chặt. [I1] Planning vì thế lọc hai tầng: manifest list loại manifest, manifest loại file, **trước khi** mở footer Parquet nào.

### 2.2 Commit

Spec yêu cầu commit là **hoán đổi nguyên tử** con trỏ metadata từ phiên bản gốc sang phiên bản mới; nếu gốc không còn là hiện tại, writer thử lại trên bản mới. Cơ chế hoán đổi cụ thể tuỳ cách theo dõi bảng [I1]:

- **Metastore/catalog:** writer ghi metadata file mới (tên gồm version và UUID) rồi yêu cầu catalog đổi con trỏ từ V sang V+1.
- **File system table** (rename file metadata): **đã deprecated**; spec nói cách này không an toàn trên object store và cả filesystem cục bộ, sẽ bị bỏ ở v4.

Vậy với Iceberg, **catalog là thành phần giao dịch**, giống vai trò của commit log: chọn catalog là chọn nơi phân xử.

### 2.3 Sequence number và row-level delete

Mỗi commit nhận sequence number tiếp theo; entry mới để `null` và **kế thừa** số này lúc đọc, nhờ đó writer retry không phải viết lại manifest chỉ để đổi số. [I1]

Delete file áp theo số này [I1]:
- **Equality delete** ("xoá mọi hàng có `id = 7`") chỉ áp cho data file có sequence **nhỏ hơn hẳn**.
- **Position delete / deletion vector** ("file X, hàng thứ 12") áp cho sequence **nhỏ hơn hoặc bằng**.
- Nói chung delete chỉ có hiệu lực trong cùng partition, trừ equality delete không partition là toàn cục.

Quy tắc "nhỏ hơn hẳn" giải bài toán upsert: trong cùng một commit, bạn có thể xoá `id = 7` cũ và chèn `id = 7` mới mà hàng mới không bị chính delete đó xoá.

### 2.4 Tiến hoá schema và partition

Cột trong data file được chọn theo **field id**, không theo tên: đổi tên, đổi thứ tự không đụng dữ liệu; thêm cột nhận id mới; chỉ một số nâng kiểu được phép (int → long, float → double, tăng precision của decimal). [I1]

Partition khai bằng **transform** trên cột (`identity`, `bucket`, `truncate`, `year`, `month`, `day`, `hour`, `void`). Vị từ partition được suy ra từ vị từ trên cột dữ liệu [I1], nên người viết SQL lọc `order_ts >= ...` mà không cần cột `dt` riêng.

---

## 3. Delta Lake: log giao dịch đánh số

![[Database-Mastery/assets/dbm-lake-03-diem-commit.svg]]

`_delta_log/` chứa các file JSON đặt tên theo version, đệm 0 thành 20 chữ số; mỗi file là **một đơn vị nguyên tử** gồm nhiều action [D1]:

| Action | Ý nghĩa |
|---|---|
| `protocol` | Phiên bản và feature mà reader/writer phải hỗ trợ |
| `metaData` | Schema, cột partition, cấu hình |
| `add` / `remove` | Thêm/bỏ một data file logic (kèm statistics) |
| `txn` | Cặp appId/version để ghi idempotent |
| `commitInfo` | Nguồn gốc commit |

- **Đọc bảng** = phát lại log: trạng thái là tập `add` chưa bị `remove` che. **Checkpoint** (Parquet) tóm tắt trạng thái để khỏi đọc từ đầu; `_last_checkpoint` chỉ chỗ gần cuối log. [D1] Đây đúng là cặp WAL + checkpoint của database.
- **Writer không được ghi đè** entry đã có, và nên dùng thao tác nguyên tử của kho lưu trữ. [D1]
- Tài liệu cấu hình lưu trữ đòi ba tính chất: file hiện ra trọn vẹn hoặc không hiện, **chỉ một writer** tạo được file đích, và liệt kê nhất quán. [D2]
- **`remove` là tombstone**: file vật lý còn đó cho tới khi quá hạn giữ (mặc định 7 ngày theo tổng quan protocol) và được VACUUM. [D1]
- **Deletion vector:** đánh dấu hàng bị xoá mà không viết lại data file; reader không được trả các hàng đó. [D1]
- **Catalog-managed commit:** biến thể trong đó **catalog** quyết định commit thành công hay không; commit được dàn dựng ở `_staged_commits` rồi publish vào log, ghi thẳng filesystem bị cấm. [D1] Tức là Delta cũng đang đi về mô hình catalog phân xử.

> [!warning] S3 và nhiều writer
> Trang cấu hình lưu trữ của Delta ghi rằng chế độ S3 mặc định chỉ an toàn khi ghi từ **một Spark driver**, vì "S3 thiếu mutual exclusion"; ghi nhiều cluster (experimental) dùng DynamoDB. [D2] Trang đó **không** nhắc tới conditional write mà S3 hiện đã có (LAKE-02). Thư viện khác nhau xử lý khác nhau: hãy kiểm đúng phiên bản writer bạn dùng, đừng suy từ tính năng của S3.

---

## 4. Hudi: timeline và file group

Hudi xem bảng là một **timeline** các action (commit, delta commit, replace commit, compaction, clean, clustering, rollback, savepoint, restore…), mỗi action đi qua `REQUESTED → INFLIGHT → COMPLETED`, mỗi bước là một file. Instant time tăng đơn điệu; action hoàn tất mang cả thời điểm yêu cầu lẫn thời điểm hoàn tất. Lịch sử cũ được nén vào một **LSM timeline**. [H1]

Dữ liệu chia thành **file group**; cập nhật tạo **file slice** mới trong nhóm. [H2]

| | Copy-on-Write | Merge-on-Read |
|---|---|---|
| `UPDATE` làm gì | Viết lại base file | Ghi vào log file |
| Độ trễ ghi | Cao hơn | Thấp hơn |
| Đọc | Chỉ base file, nhanh | Trộn base + log, chậm dần tới khi compaction |
| Kiểu truy vấn thêm | — | **Read optimized** (chỉ base, có thể cũ) |

Cả hai còn có truy vấn snapshot, time travel và **incremental** (bản ghi đổi từ một mốc, có dạng CDC). [H2] Đây là điểm Hudi đặt trọng tâm: upsert và tiêu thụ tăng dần theo khoá bản ghi.

---

## 5. So sánh

| | Iceberg | Delta Lake | Hudi |
|---|---|---|---|
| Trạng thái bảng | Cây metadata | Log + checkpoint | Timeline + file group |
| Phân xử commit | Catalog đổi con trỏ [I1] | Tạo file log duy nhất, hoặc catalog [D1] | OCC cần lock provider [H3] |
| Xoá mức hàng | Delete file, deletion vector [I1] | Viết lại file, deletion vector [D1] | CoW hoặc log file [H2] |
| Time travel | Theo snapshot | Theo version | Theo instant |

So với MVCC của PostgreSQL: snapshot ở đây là **tập file**, hạt của phiên bản là file (hoặc bitmap hàng), không phải tuple; "vacuum" là expire snapshot cộng xoá file. Không có khoá hàng: xung đột chỉ phát hiện **lúc commit**.

---

## 6. Những vấn đề hóc búa

### 6.1 Xung đột ghi: optimistic nghĩa là làm xong rồi mới biết thua

**Hiện tượng.** `DELETE`/`MERGE` chạy 30 phút rồi fail vì "concurrent modification".
**Cơ chế.** Delta: đọc phiên bản, ghi file mới, **validate và commit**. Ma trận của tài liệu: INSERT với INSERT không xung đột; INSERT với UPDATE/DELETE/MERGE có thể xung đột; compaction với INSERT không xung đột nhưng với UPDATE/DELETE hoặc compaction khác thì có thể. [D3] Iceberg: append luôn áp lại được (trừ ràng buộc); thao tác thay file phải kiểm file cần xoá còn đó; xoá theo biểu thức luôn áp được; đổi schema/partition phải kiểm schema chưa đổi. [I1]
**Đo.** Lab 3 và 4.
**Thực tế.** Tách vùng ghi (partition khác nhau), giữ transaction ngắn, xếp lịch compaction tránh job MERGE, retry phải **tính lại** từ snapshot mới. Delta có action `txn` để ghi idempotent khi retry streaming. [D1]
**Giới hạn.** Một bảng là một điểm tuần tự hoá; hàng trăm commit mỗi phút sẽ retry liên tục.

### 6.2 Mâu thuẫn quan sát được: hai DELETE khác hàng vẫn xung đột

**Quan sát (delta-rs 1.7.0).** Hai handle cùng phiên bản; handle 1 xoá `order_id = 10`, handle 2 xoá `order_id = 11` cùng file: handle 2 bị `CommitFailedError` ("added new data"). Append từ handle cũ sau một append khác: **thành công**. Append từ handle cũ sau một DELETE: **thất bại** ("deleted data this operation read").
**Đối chiếu.** Hai kết quả đầu khớp ma trận [D3] (xung đột theo file, INSERT-INSERT không xung đột). Kết quả thứ ba nghiêm hơn điều tôi kỳ vọng từ một "append mù"; ma trận chỉ nói INSERT với DELETE **có thể** xung đột. Đây là hành vi của một thư viện, phiên bản cụ thể.
**Bài học.** Luôn có đường retry cho **mọi** loại ghi, kể cả append.

### 6.3 Small files và phình metadata

**Cơ chế.** Mỗi commit thêm file dữ liệu, manifest, metadata. Streaming commit mỗi phút tạo 1 440 snapshot mỗi ngày.
**Xử lý (Iceberg)** [I2]: `rewriteDataFiles` gộp file; rewrite manifest; `expireSnapshots` bỏ snapshot cũ; metadata file cũ được giới hạn bằng `write.metadata.delete-after-commit.enabled` (mặc định **false**) và `write.metadata.previous-versions-max` (100).
**Đo.** Bảng metadata `files`; số file và kích thước trung bình mỗi partition.
**Giới hạn.** Compaction cũng là một writer, xung đột được với UPDATE/DELETE.

### 6.4 Dọn dẹp phá bảng

**Cơ chế.** Orphan cleanup xoá file trong thư mục bảng mà metadata không tham chiếu. File của job **đang chạy** cũng chưa được tham chiếu. Tài liệu Iceberg đặt ngưỡng mặc định **3 ngày** và cảnh báo rút ngắn là nguy hiểm, có thể làm hỏng bảng; đổi cách viết đường dẫn (ví dụ đổi authority HDFS) cũng có thể gây mất dữ liệu. [I2]
**Tương tự ở Delta:** VACUUM với hạn giữ quá ngắn làm reader cũ và time travel hỏng. ◇
**Xử lý.** Ngưỡng phải lớn hơn job ghi và truy vấn dài nhất; chạy dry-run; không đặt lifecycle xoá theo tuổi lên thư mục bảng.

### 6.5 Merge-on-read: nợ trả lúc đọc

**Cơ chế.** Delete file, DV, log file làm ghi rẻ nhưng mọi lần đọc phải trộn. Hudi mô tả read amplification của MoR tăng theo số bản ghi đã đổi trong file group được đọc. [H2] Equality delete đắt hơn position delete vì phải so theo giá trị. ◇
**Đo.** Tỉ lệ file có delete đi kèm; thời gian đọc trước và sau compaction.
**Xử lý.** Compaction theo ngưỡng; dùng CoW cho bảng ít sửa, đọc nhiều.

### 6.6 Nhiều writer trên Hudi

**Cơ chế.** [H3] **OCC:** hai writer đụng file khác nhau đều thành công, cùng file thì một; cần lock provider ngoài (storage-based, ZooKeeper, Hive Metastore, DynamoDB); trang ghi multi-writer OCC là experimental. **NBCC:** nhiều writer ghi cùng file group, xung đột giải ở reader và compactor; chỉ cho MoR với bucket index; chưa hỗ trợ đồng thời giữa ingestion và clustering. **MVCC** giữa writer và table service. FileSystem lock provider không dùng cho production và không hỗ trợ trên S3/GCS.

### 6.7 Tương thích feature giữa engine

**Cơ chế.** Bảng do engine A bật deletion vector hoặc v3 có thể không đọc được từ engine B. Delta khai báo yêu cầu trong action `protocol`; Iceberg qua format version. [D1][I1]
**Xử lý.** Lập ma trận engine × phiên bản × feature trước khi nâng; hạ cấp thường không dễ. ◇

---

## 7. Phòng thí nghiệm

> [!info] Đã chạy ngày 2026-12-24: delta-rs 1.7.0, pyiceberg 0.12.0, filesystem cục bộ
> Catalog Iceberg là SQLite (`SqlCatalog`). Kết quả không đại diện cho Spark.

```python
import os, json, glob, pyarrow as pa
from deltalake import DeltaTable, write_deltalake
from pyiceberg.catalog.sql import SqlCatalog
def batch(a,b): return pa.table({'order_id': pa.array(range(a,b), pa.int64()),
                                 'status':   pa.array(['NEW']*(b-a))})
os.makedirs('tf/ice')
```

### Lab 1 — Đọc Delta log

```python
write_deltalake('tf/d', batch(0,1000))
write_deltalake('tf/d', batch(1000,2000), mode='append')
DeltaTable('tf/d').delete('order_id = 5')
for f in sorted(glob.glob('tf/d/_delta_log/*.json')):
    print(os.path.basename(f), [list(json.loads(l))[0] for l in open(f)])
```

Quan sát:

```
00000000000000000000.json ['commitInfo', 'protocol', 'metaData', 'add']
00000000000000000001.json ['commitInfo', 'add']
00000000000000000002.json ['commitInfo', 'add', 'remove']
```

Xoá **một** hàng viết lại cả file (`add` + `remove`), vì bảng này không bật deletion vector. Trên đĩa có 3 file Parquet, bảng chỉ tham chiếu 2. `add.stats` chứa `numRecords`, `minValues`, `maxValues`, `nullCount`.

### Lab 2 — Time travel

```python
DeltaTable('tf/d', version=1).to_pyarrow_table().num_rows   # 2000
DeltaTable('tf/d').to_pyarrow_table().num_rows              # 1999
```

### Lab 3 — Xung đột trên Delta

```python
h1 = DeltaTable('tf/d'); h2 = DeltaTable('tf/d')
h1.delete('order_id = 10')
h2.delete('order_id = 11')   # CommitFailedError
```

Kết quả hai phép append từ handle cũ ở mục 6.2.

### Lab 4 — Iceberg: manifest và retry

```python
cat = SqlCatalog('c', uri='sqlite:///tf/cat.db', warehouse='file://'+os.path.abspath('tf/ice'))
cat.create_namespace('ns'); t = cat.create_table('ns.orders', schema=batch(0,1).schema)
t.append(batch(0,1000)); t.append(batch(1000,2000))
a = cat.load_table('ns.orders'); b = cat.load_table('ns.orders')
a.append(batch(2000,2001)); b.append(batch(3000,3001))
```

Quan sát: bảng tạo ra ở format-version **2**. Sau hai append có 3 file `*.metadata.json`, 2 manifest, 2 manifest list; snapshot thứ hai dùng lại manifest sequence 1. Append của `b` in `Commit failed due to a concurrent update, retrying (1/4)` rồi **thành công**; tổng 2 002 hàng.

### Lab 5 — Đổi tên cột

```python
with cat.load_table('ns.orders').update_schema() as u:
    u.rename_column('status', 'order_status')
t = cat.load_table('ns.orders')
print(t.schema()); print(t.scan(row_filter='order_id == 7').to_arrow().to_pydict())
```

Quan sát: schema in `2: order_status`, truy vấn trả `'NEW'` từ file cũ ghi với tên `status`: field id làm việc.

---

## 8. Quy tắc thực hành

- Chọn **catalog** kỹ như chọn database: nó là điểm commit, cần HA và backup.
- Lên lịch compaction, expire snapshot, dọn orphan từ ngày đầu.
- Gộp commit; đừng commit mỗi vài giây nếu không cần độ tươi đó.
- Không bao giờ sửa hoặc xoá file trong thư mục bảng bằng tay.
- Time travel không phải backup: expire và VACUUM xoá lịch sử.

## 9. Hiểu lầm thường gặp

> [!question]- "Table format là một loại file."
> File dữ liệu vẫn là Parquet/ORC/Avro; format mô tả metadata và giao thức.

> [!question]- "Có ACID nên dùng như OLTP."
> Commit ở mức bảng, mỗi commit ghi nhiều object. Không hợp cho hàng nghìn giao dịch nhỏ mỗi giây.

> [!question]- "Giao dịch xuyên nhiều bảng có sẵn."
> Giao thức cơ bản mô tả commit **một bảng**. Nhiều bảng cần hỗ trợ riêng của catalog. ◇

> [!question]- "DELETE là dữ liệu đã biến mất."
> File cũ còn tới khi expire/VACUUM; với yêu cầu xoá theo quy định phải chạy đủ cả chuỗi và kiểm lại.

## 10. Tự kiểm tra

> [!question]- Câu 1. Writer chết sau khi ghi data file, trước khi commit. Người đọc thấy gì?
> Không thấy gì. File thành orphan, được dọn sau.

> [!question]- Câu 2. Vì sao manifest dùng lại được giữa các snapshot?
> Chúng bất biến; snapshot mới chỉ liệt kê thêm manifest mới.

> [!question]- Câu 3. Commit 10 chèn `id=7` và có equality delete `id=7`. Hàng mới có bị xoá không?
> Không: equality delete chỉ áp cho sequence nhỏ hơn hẳn.

> [!question]- Câu 4. Delta version 500 đọc thế nào khi có checkpoint ở 490?
> Nạp checkpoint 490 rồi phát lại commit 491–500.

> [!question]- Câu 5. Vì sao rút ngưỡng orphan xuống 1 giờ nguy hiểm?
> Job dài hơn 1 giờ chưa commit sẽ bị xoá file, rồi vẫn commit tham chiếu tới file không còn.

## 11. Checklist

- [ ] Biết điểm commit và thành phần phân xử của bảng mình.
- [ ] Mọi writer retry được và tính lại từ snapshot mới.
- [ ] Có job compaction và expire, có giám sát số file.
- [ ] Ngưỡng dọn lớn hơn job dài nhất.
- [ ] Đã kiểm ma trận feature giữa các engine.

---

## Đọc tiếp

- [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời]]
- [[Database-Mastery/00-Hub-Database-Mastery|Hub]]

---

## Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phiên bản spec, metadata/manifest, thống kê, commit, sequence, delete, field id, transform, kiểm xung đột | I1 |
| Expire, orphan 3 ngày, metadata cleanup, compaction | I2 |
| Log, action, checkpoint, tombstone, DV, catalog-managed, không ghi đè | D1 |
| Yêu cầu lưu trữ, S3 một/nhiều cluster | D2 |
| Ba bước optimistic và ma trận xung đột | D3 |
| Timeline, LSM | H1 |
| File group, CoW/MoR, query type | H2 |
| OCC, NBCC, MVCC, lock provider | H3 |
| Hành vi quan sát | Lab của tôi |

### Danh mục nguồn

- **I1** — Apache Iceberg Table Spec: https://iceberg.apache.org/spec/
- **I2** — Iceberg, Maintenance: https://iceberg.apache.org/docs/latest/maintenance/
- **D1** — Delta Transaction Log Protocol (v4.4.1): https://raw.githubusercontent.com/delta-io/delta/v4.4.1/PROTOCOL.md
- **D2** — Delta, Storage configuration: https://docs.delta.io/latest/delta-storage.html
- **D3** — Delta, Concurrency control: https://docs.delta.io/concurrency-control/
- **H1** — Hudi, Timeline: https://hudi.apache.org/docs/timeline/
- **H2** — Hudi, Table & Query Types: https://hudi.apache.org/docs/table_types/
- **H3** — Hudi, Concurrency Control: https://hudi.apache.org/docs/concurrency_control/

> Lưu ý trung thực: (1) Spec Iceberg và protocol Delta rất dài; tôi đọc qua công cụ tóm lược theo từng đoạn, phần phụ lục cuối chưa đọc. (2) ◇ VACUUM ngắn hạn, chi phí tương đối của equality delete, khả năng hạ cấp, giao dịch đa bảng. (3) Không chạy Spark/Hudi; lab không chạm object storage. (4) Ví dụ 1 440 snapshot/ngày là phép tính.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-02-Object-Storage-Lam-Tang-Luu-Tru|LAKE-02 Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí]] · [[Database-Mastery/16-Lakehouse/LAKE-04-Query-Engine-Tach-Roi-Trino-Spark-SQL|LAKE-04 Query engine tách rời: Trino và Spark SQL]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
