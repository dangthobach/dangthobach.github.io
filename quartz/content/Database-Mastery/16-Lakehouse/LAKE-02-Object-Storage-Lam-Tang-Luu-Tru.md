---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, lakehouse, object-storage, s3, consistency, cost, learning]
aliases: [Object storage internals, S3 consistency, S3 conditional writes, chi phí object storage]
---

# LAKE-02 — Object storage làm tầng lưu trữ: ngữ nghĩa nhất quán và chi phí

> **Bài này dành cho ai?** Bạn quen database ghi vào page trên đĩa và `fsync` WAL. Khi "đĩa" là một dịch vụ HTTP kiểu S3, nhiều giả định ngầm không còn đúng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Data lake và lakehouse. Trước: [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC]]. Sau: [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format]].

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. S3 hiện bảo đảm nhất quán tới đâu, và **không** bảo đảm điều gì?
> 2. Vì sao "đổi tên thư mục để commit" đúng trên HDFS mà sai trên object storage?
> 3. `If-None-Match` và `If-Match` cho bạn primitive gì?
> 4. Liệt kê một prefix một triệu object tốn bao nhiêu request?
> 5. Vì sao file 1 MB đắt hơn file 256 MB dù tổng dung lượng như nhau?
> 6. `503 Slow Down` đến từ đâu?

> [!summary] TL;DR
> 1. Object storage là một **kho key → blob** qua HTTP, không phải filesystem: không sửa tại chỗ, "thư mục" chỉ là tiền tố của key.
> 2. S3 cho **strong read-after-write** và cập nhật **nguyên tử trên một key**, nhưng **không có giao dịch nhiều key**. [A1]
> 3. Ghi đồng thời cùng key mặc định là **last-writer-wins**; muốn an toàn phải dùng **conditional write**. [A1][A2]
> 4. Rename trên S3 loại general purpose được giả lập bằng copy + delete, không nguyên tử. [H1]
> 5. Đơn vị chi phí là **request, byte lưu, byte truyền**; độ trễ tính theo request.
> 6. Vì thiếu rename và giao dịch nhiều key, cần **table format** đặt một điểm commit duy nhất.

---

## 0. Ẩn dụ: kho gửi đồ có số tủ

Bạn gửi một gói và nhận một mã. Muốn đổi nội dung, bạn gửi **gói mới** đè lên mã đó; không thể mở ra sửa một dòng. Nhân viên cho bạn xem danh sách các mã bắt đầu bằng "2026-12/", mỗi lần tối đa một nghìn mã. Kho rất lớn, bền, nhưng mỗi lần hỏi là một lượt xếp hàng.

## Ghi chú phiên bản (kiểm tra ngày 2026-12-24)

- Số liệu S3 lấy từ tài liệu AWS tại ngày trên. Trang giới hạn multipart ghi kích thước object tối đa **48,8 TiB** [A5]; AWS công bố ngày 2025-12-02 nâng mức tối đa từ 5 TB lên 50 TB [A6].
- Lab chạy trên **moto 5.2.7** (trình giả lập S3 cục bộ) với **boto3 1.45.8**, **pyarrow 27.0.0**. Giả lập **không** chứng minh hành vi, độ trễ hay giới hạn của AWS thật.

---

## 1. Mô hình dữ liệu và thao tác

| Filesystem cục bộ | Object storage |
|---|---|
| `write` ở offset bất kỳ, `fsync` | `PUT` cả object; sửa nghĩa là thay cả object |
| Thư mục là cấu trúc thật | Key phẳng; `/` chỉ là ký tự, được dùng để gom khi liệt kê |
| `rename` nguyên tử | Copy + delete (trừ trường hợp đặc biệt, mục 4) |
| `readdir` | `ListObjectsV2`, mỗi response tối đa 1 000 key, phân trang bằng continuation token [A7] |
| Khoá file | Không có khoá object trên đường ghi thường [A1] |

Đọc một phần object bằng **byte-range GET**. AWS khuyên tải song song nhiều range để tăng thông lượng, căn theo ranh giới part nếu object được upload multipart, và tái sử dụng kết nối HTTP. [A4]

### 1.1 Multipart upload

Object lớn được chia thành part, upload song song, rồi gọi `CompleteMultipartUpload`. Giới hạn: tối đa **10 000 part**, mỗi part **5 MiB đến 5 GiB** (part cuối không có mức tối thiểu); nên cân nhắc multipart từ khoảng 100 MB. [A5]

Hai hệ quả cơ chế:

- Trước khi complete, object **chưa tồn tại** với người đọc; conditional write cũng bỏ qua các upload đang dở. [A2] Đây là nền của các "committer" ở mục 4.
- Upload bỏ dở vẫn giữ part; tài liệu khuyên đặt lifecycle rule `AbortIncompleteMultipartUpload`. [A2]

---

## 2. Ngữ nghĩa nhất quán

### 2.1 Được bảo đảm

Theo mô hình nhất quán hiện hành của S3 [A1]:

- **Strong read-after-write** cho PUT và DELETE, cả object mới lẫn ghi đè, ở mọi Region. GET hoặc LIST **bắt đầu sau** khi PUT thành công sẽ thấy dữ liệu mới.
- Cập nhật **một key** là nguyên tử: GET đồng thời thấy bản cũ hoặc bản mới, không thấy nửa vời.

Google Cloud Storage cũng ghi nhận strong consistency cho đọc sau ghi, đọc sau xoá và liệt kê object; phần eventual là cấp/thu hồi quyền và tạo lại bucket. Riêng object công khai **có cache** thì có thể cũ cho tới khi hết `Cache-Control` (mặc định tới 60 phút). [G1]

> [!warning] Kiến thức cũ
> Nhiều bài viết và cả thiết kế cũ giả định S3 eventual consistency khi liệt kê. Điều đó không còn đúng với dữ liệu object. Cấu hình bucket vẫn eventual (ví dụ sau khi bật versioning lần đầu, tài liệu khuyên chờ khoảng 15 phút trước khi ghi). [A1]

### 2.2 Không được bảo đảm

- **Không có cập nhật nguyên tử nhiều key.** [A1] Một "bảng" gồm 500 file không thể được thay trong một thao tác.
- **Hai PUT đồng thời cùng key**: bản có timestamp mới nhất thắng, thứ tự không đoán được. [A1]
- LIST phân trang nhiều request **không phải snapshot**: các trang được trả ở các thời điểm khác nhau. ◇ (suy luận từ việc phân trang bằng nhiều request; tài liệu đã mở không nêu bảo đảm snapshot).

So với PostgreSQL: ở đó MVCC cho một snapshot nhất quán trên mọi hàng của mọi bảng; ở đây đơn vị nhất quán lớn nhất là **một object**.

---

## 3. Conditional write: compare-and-swap của object storage

![[Database-Mastery/assets/dbm-lake-02-ghi-co-dieu-kien.svg]]

S3 hỗ trợ hai điều kiện trên `PutObject`, `CopyObject`, `CompleteMultipartUpload` [A2]:

| Header | Ý nghĩa | Thất bại |
|---|---|---|
| `If-None-Match: *` | Chỉ tạo nếu key chưa tồn tại | `412 Precondition Failed`; có delete đồng thời có thể trả `409 Conflict` |
| `If-Match: <ETag>` | Chỉ ghi nếu object vẫn đúng ETag | `412` nếu ETag khác, `404` nếu không còn object, có thể `409` khi ghi đồng thời |

Với ghi đồng thời dùng `If-None-Match`, request hoàn tất đầu tiên thắng, các request sau nhận `412`. Với multipart bị `409`/`404` do delete chen vào, phải khởi tạo upload mới. [A2]

Đây là đủ để dựng hai cấu trúc:

1. **Log tuần tự:** commit thứ N = tạo `log/N.json` với "chỉ khi chưa có". Ai tạo được thì sở hữu phiên bản N. (Delta Lake dùng đúng ý tưởng này, LAKE-03.)
2. **Con trỏ:** một object `current` được cập nhật bằng `If-Match`.

GCS có cơ chế tương ứng: `ifGenerationMatch` (giá trị `0` nghĩa là chỉ tạo khi chưa có object sống), sai điều kiện trả `412`. [G2]

---

## 4. Rename và bài toán commit đầu ra

Công cụ kiểu Hadoop/Spark truyền thống commit job bằng cách ghi vào thư mục tạm rồi **rename** sang thư mục đích. Trên S3, client S3A giả lập rename bằng copy từng file rồi xoá bản gốc. Tài liệu Hadoop nêu các hệ quả: có thể hỏng giữa chừng để lại trạng thái không xác định, hai tiến trình commit cùng lúc có thể trộn kết quả, và thời gian commit tăng theo lượng dữ liệu. [H1]

**S3A committers** đi đường khác [H1]:

- *Staging:* task ghi ra đĩa cục bộ; lúc task commit thì upload thành multipart **chưa complete**; job commit mới complete.
- *Magic:* ghi vào đường dẫn đặc biệt, biến thành multipart chưa complete ngay trong lúc ghi; job commit complete. Trang tài liệu gọi nó là committer kém chín nhất.

Cả hai dựa trên tính chất "chưa complete thì vô hình". Nhưng job commit vẫn gọi complete **từng file một**: người đọc đồng thời có thể thấy một phần kết quả. ◇ Đây là suy luận từ việc S3 không có giao dịch nhiều key [A1]; lời giải triệt để là table format.

Ngoại lệ: với **directory bucket** (S3 Express One Zone) có API `RenameObject` đổi tên **một** object một cách nguyên tử, không di chuyển dữ liệu, hỗ trợ `If-None-Match`. [A8] Nó không biến cả một "thư mục" thành một đơn vị commit.

---

## 5. Hiệu năng: tính theo request

![[Database-Mastery/assets/dbm-lake-02-doc-range.svg]]

- **Tần suất:** ít nhất 3 500 PUT/COPY/POST/DELETE hoặc **11 000 GET/HEAD** mỗi giây **trên một partitioned prefix**, tự mở rộng cao hơn. [A3] (Bạn có thể gặp con số 5 500 GET ở tài liệu cũ ◇; hãy dùng trang hiện hành.)
- Việc mở rộng diễn ra **dần dần**; trong lúc đó, nhất là khi tải dồn đột ngột vào prefix trước đó ít dùng, có thể nhận `503 Slow Down`. Ký tự `/` không có gì đặc biệt với việc chia partition. [A3]
- **Độ trễ:** với request nhỏ (và byte đầu của object lớn), AWS nêu mức đạt được ổn định khoảng 100–200 ms. [A3]
- **Retry:** SDK tự backoff khi 503; với request cố định kích thước, AWS gợi ý retry 1% chậm nhất bằng kết nối và DNS lookup mới. [A4]

### Vì sao footer-trước cần ít nhất hai vòng

Reader Parquet phải GET đuôi để lấy footer, sau đó mới biết offset. Hai vòng mạng tuần tự này là sàn độ trễ cho mỗi file; các range dữ liệu có thể chạy song song. Với một triệu file nhỏ, sàn này nhân một triệu.

---

## 6. Chi phí

Đơn giá tham chiếu (us-east-1, **kiểm lại trước khi dùng**): lưu trữ S3 Standard 0,023 USD/GB-tháng cho 50 TB đầu, PUT/COPY/POST/LIST 0,005 USD mỗi 1 000 request [A10]; GET 0,0004 USD mỗi 1 000 [A9]; truyền dữ liệu tới dịch vụ AWS **cùng Region** miễn phí [A9]. Hai con số của [A10] đến từ một ví dụ chi phí trong tài liệu giải pháp AWS, không phải bảng giá chính thức.

**Ví dụ tính** cho 1 TiB dữ liệu, giả sử mỗi file cần 2 GET (footer + dữ liệu):

| | File 1 MiB | File 256 MiB (mỗi file giả sử 5 GET) |
|---|---|---|
| Số object | 1 048 576 | 4 096 |
| PUT khi ghi (multipart tốn thêm request) | ≈ 5,24 USD | ≈ 0,02 USD nếu tính 1 PUT/file |
| GET cho một lần quét | ≈ 2,1 triệu GET ≈ 0,84 USD | 20 480 GET ≈ 0,008 USD |
| LIST toàn bộ | 1 049 request | 5 request |
| Thời gian chỉ riêng độ trễ GET (100 ms, song song 64) | ≈ 55 phút | ≈ 32 giây |

Đây là phép tính minh hoạ với giả định nêu rõ, không phải benchmark. Tiền lưu trữ hai bên như nhau (khoảng 25 USD/tháng); **số request** mới khác hai bậc độ lớn. Quét 100 lần mỗi ngày thì chênh lệch GET thành hàng nghìn USD mỗi tháng.

---

## 7. Những vấn đề hóc búa

### 7.1 Lost update khi read-modify-write

**Hiện tượng.** Nhiều worker cùng cập nhật một object "trạng thái"; kết quả thiếu, không lỗi nào.
**Cơ chế.** Nguyên tử từng PUT không làm chuỗi GET → sửa → PUT nguyên tử; mặc định last-writer-wins. [A1]
**Đo.** Lab 2: 8 thread, mỗi thread tăng bộ đếm 10 lần. Không điều kiện: kết quả **15** thay vì 80. Có `If-Match`: **80**, sau **228** lần retry.
**Xử lý và giới hạn.** CAS đúng nhưng dưới tranh chấp cao thì phí retry tăng nhanh; một object là một điểm nóng tuần tự. Gộp commit hoặc dùng dịch vụ catalog điều phối.
**Thực tế.** Kiểm xem thư viện của bạn có bật conditional write không, và kho "tương thích S3" đang dùng có thật sự hỗ trợ. ◇

### 7.2 Commit nhiều file không nguyên tử

**Hiện tượng.** Job chết giữa chừng; người đọc thấy một nửa partition mới, một nửa cũ.
**Cơ chế.** Không có giao dịch nhiều key. [A1] Rename giả lập càng kéo dài cửa sổ. [H1]
**Xử lý.** Ghi file dữ liệu tên duy nhất (không đè), rồi commit **một** object metadata bằng CAS; người đọc chỉ tin danh sách file trong metadata, không tin LIST.
**Giới hạn còn lại.** File mồ côi của job hỏng vẫn nằm đó và vẫn tính tiền; cần dọn dẹp định kỳ có ngưỡng tuổi.

### 7.3 Retry mù và thao tác không idempotent

**Cơ chế.** Request timeout không cho biết server đã ghi hay chưa. Retry một `If-None-Match` đã thành công sẽ nhận `412`, trông giống như "người khác thắng". ◇
**Xử lý.** Nhúng mã định danh của writer vào nội dung; khi nhận 412, đọc lại và so: là của mình thì coi như thành công.

### 7.4 Liệt kê làm truy vấn chậm

**Cơ chế.** 1 000 key mỗi request [A7], tuần tự theo continuation token trong cùng một prefix. Một triệu object là hơn một nghìn vòng nối tiếp; 100 ms mỗi vòng đã là khoảng 100 giây trước khi đọc byte dữ liệu nào.
**Đo.** Lab 3: 2 500 key cho 3 trang `[1000, 1000, 500]`.
**Xử lý.** Lưu danh sách file trong metadata của bảng thay vì LIST lúc truy vấn. Lưu ý thêm: directory bucket **không** trả kết quả theo thứ tự từ điển, khác general purpose bucket. [A7]

### 7.5 `503 Slow Down` và điểm nóng theo prefix

**Cơ chế.** Giới hạn tính theo partitioned prefix và partition tách dần [A3]. Job mới dồn hàng chục nghìn GET vào một prefix lạnh.
**Đo.** Đếm 503 và số retry trong metric của client.
**Xử lý.** Tăng tải từ từ, rải key bằng ký tự băm ở đầu [A3], giảm số request (file lớn hơn, gộp range). Đánh đổi: key băm làm mất khả năng liệt kê theo thời gian, lại càng cần metadata ngoài.

### 7.6 Chi phí ẩn: phiên bản cũ, part dở, file mồ côi

**Cơ chế.** Bật versioning thì xoá và ghi đè giữ lại bản cũ; multipart bỏ dở giữ part [A2]; table format giữ file của snapshot cũ. Ba nguồn này không xuất hiện khi bạn chỉ đếm "dữ liệu hiện hành".
**Đo.** So dung lượng bucket với tổng dung lượng file mà snapshot hiện tại tham chiếu.
**Xử lý.** Lifecycle rule cho part dở và noncurrent version; expire snapshot rồi mới xoá file mồ côi. Cẩn thận: lifecycle xoá theo tuổi áp lên file dữ liệu của bảng có thể phá bảng.

---

## 8. Phòng thí nghiệm

> [!info] Đã chạy ngày 2026-12-24 trên moto 5.2.7, không phải AWS thật
> Server giả lập chạy trong tiến trình tại `127.0.0.1`, credential giả `test/test`.

```python
import boto3, threading
from botocore.exceptions import ClientError
from moto.server import ThreadedMotoServer
srv = ThreadedMotoServer(port=5055); srv.start()
s3 = boto3.client('s3', endpoint_url='http://127.0.0.1:5055', region_name='us-east-1',
                  aws_access_key_id='test', aws_secret_access_key='test')
s3.create_bucket(Bucket='lab-bucket')
```

### Lab 1 — Hai điều kiện

```python
s3.put_object(Bucket='lab-bucket', Key='log/0001', Body=b'A', IfNoneMatch='*')  # 200
s3.put_object(Bucket='lab-bucket', Key='log/0001', Body=b'B', IfNoneMatch='*')  # 412
e = s3.head_object(Bucket='lab-bucket', Key='log/0001')['ETag']
s3.put_object(Bucket='lab-bucket', Key='log/0001', Body=b'C', IfMatch=e)        # 200
s3.put_object(Bucket='lab-bucket', Key='log/0001', Body=b'D', IfMatch=e)        # 412
```

### Lab 2 — Lost update

```python
def run(cas, n=8, k=10):
    s3.put_object(Bucket='lab-bucket', Key='ctr', Body=b'0')
    def w():
        for _ in range(k):
            while True:
                r = s3.get_object(Bucket='lab-bucket', Key='ctr'); v = int(r['Body'].read())
                try:
                    s3.put_object(Bucket='lab-bucket', Key='ctr', Body=str(v+1).encode(),
                                  **({'IfMatch': r['ETag']} if cas else {})); break
                except ClientError: pass
    t = [threading.Thread(target=w) for _ in range(n)]
    [x.start() for x in t]; [x.join() for x in t]
    print(cas, s3.get_object(Bucket='lab-bucket', Key='ctr')['Body'].read())
run(False); run(True)
```

Quan sát một lần chạy: `b'15'` rồi `b'80'`. Con số đầu thay đổi theo lịch thread.

### Lab 3 — Phân trang và multipart

Tạo 2 500 key dưới `data/` rồi dùng paginator `list_objects_v2`: 3 trang. Tạo multipart hai part 1 000 byte: `head_object` trước khi complete trả `404`; complete trả `400 EntityTooSmall` vì part không phải cuối nhỏ hơn 5 MiB.

### Lab 4 — Đọc một cột bằng range

Bảng 200 000 hàng × 20 cột int, row group 50 000. Đọc 64 KiB cuối, parse footer, rồi GET đúng byte range của cột `c3` ở mỗi row group (offset từ `dictionary_page_offset`, độ dài `total_compressed_size`). Quan sát: object 23 849 172 byte, footer 10 880 byte, **5 GET**, tổng **1 257 450 byte** (5,3%).

---

## 9. Quy tắc thực hành

- Coi object là **bất biến**: tên mới cho mỗi lần ghi.
- Đúng **một** điểm commit, cập nhật bằng conditional write.
- Không dùng LIST làm "danh sách bảng".
- Giữ file dữ liệu cỡ hàng trăm MB nếu engine cho phép; gộp file nhỏ.
- Đặt engine cùng Region với bucket.
- Giám sát số request theo loại, không chỉ dung lượng.

## 10. Hiểu lầm thường gặp

> [!question]- "S3 là eventual consistency."
> Dữ liệu object có strong read-after-write. Cấu hình bucket thì không. [A1]

> [!question]- "Strong consistency nghĩa là có transaction."
> Không. Chỉ trên từng key; không có nguyên tử nhiều key. [A1]

> [!question]- "Thư mục tồn tại, rename thư mục rẻ."
> Key phẳng; rename giả lập bằng copy và delete từng object. [H1]

> [!question]- "Lưu trữ rẻ nên file nhỏ không sao."
> Phí và độ trễ tính theo request.

## 11. Tự kiểm tra

> [!question]- Câu 1. Hai job cùng tạo `_SUCCESS` bằng `If-None-Match: *`. Ai thắng?
> Request hoàn tất trước; request kia nhận 412.

> [!question]- Câu 2. Writer A ghi object xong, B LIST ngay sau đó. B có thấy không?
> Có, với S3: LIST bắt đầu sau PUT thành công phải thấy.

> [!question]- Câu 3. Vì sao CAS không đủ để thay nguyên tử 100 file?
> CAS chỉ trên một key. Cần gián tiếp: 100 file mới, rồi đổi một object liệt kê chúng.

> [!question]- Câu 4. 5 TiB trong file 512 KiB, quét một lần tốn bao nhiêu GET nếu 2 GET mỗi file?
> 10 485 760 file, khoảng 21 triệu GET, khoảng 8,4 USD theo đơn giá trên, chưa kể thời gian.

## 12. Checklist

- [ ] Mọi đường commit dùng conditional write hoặc catalog giao dịch.
- [ ] Đã kiểm kho đang dùng (đặc biệt kho "tương thích S3") hỗ trợ điều kiện cần thiết.
- [ ] Có lifecycle cho multipart dở; có quy trình dọn file mồ côi.
- [ ] Theo dõi 503, kích thước file trung bình, số request mỗi truy vấn.

---

## Đọc tiếp

- [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format]]
- [[Database-Mastery/00-Hub-Database-Mastery|Hub]]

---

## Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Mô hình nhất quán, last-writer-wins, không nguyên tử nhiều key | A1 |
| Conditional write, mã lỗi, multipart vô hình | A2 |
| Tần suất, độ trễ, 503, prefix | A3 |
| Range GET, retry | A4 |
| Giới hạn multipart, object tối đa | A5, A6 |
| LIST 1 000 key, thứ tự | A7 |
| RenameObject | A8 |
| Giá GET, truyền cùng Region | A9 |
| Giá lưu trữ và PUT/LIST (từ ví dụ chi phí) | A10 |
| Nhất quán và precondition của GCS | G1, G2 |
| Rename giả lập, S3A committer | H1 |
| Số đo | Lab của tôi trên moto |

### Danh mục nguồn

- **A1** — Amazon S3 User Guide, data consistency model: https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html
- **A2** — Conditional writes: https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html
- **A3** — Optimizing performance: https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html
- **A4** — Performance design patterns: https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance-design-patterns.html
- **A5** — Multipart upload limits: https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html
- **A6** — What's New, 50 TB: https://aws.amazon.com/about-aws/whats-new/2025/12/amazon-s3-maximum-object-size-50-tb/
- **A7** — ListObjectsV2: https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html
- **A8** — Renaming objects in directory buckets: https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-objects-rename.html
- **A9** — S3 pricing: https://aws.amazon.com/s3/pricing/
- **A10** — Ví dụ chi phí: https://docs.aws.amazon.com/solutions/latest/live-streaming-on-aws-with-amazon-s3/cost-example-1.html
- **G1** — GCS consistency: https://docs.cloud.google.com/storage/docs/consistency
- **G2** — GCS request preconditions: https://docs.cloud.google.com/storage/docs/request-preconditions
- **H1** — Hadoop S3A committers: https://hadoop.apache.org/docs/current/hadoop-aws/tools/hadoop-aws/committers.html

> Lưu ý trung thực: (1) ◇ LIST phân trang không phải snapshot; khả năng nhìn thấy một phần khi job commit complete từng file; tình huống retry nhận 412; mức hỗ trợ của kho tương thích S3. (2) Phép tính chi phí dùng giả định, không phải đo. (3) Lab chạy trên giả lập. (4) Đơn giá thay đổi theo Region và thời gian.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]] · [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Phân tích: columnar, warehouse, lakehouse|Phân tích: columnar, warehouse, lakehouse]]:** ← [[Database-Mastery/16-Lakehouse/LAKE-01-Parquet-Va-ORC-Muc-Byte|LAKE-01 Parquet và ORC ở mức byte]] · [[Database-Mastery/16-Lakehouse/LAKE-03-Table-Format-Iceberg-Delta-Hudi|LAKE-03 Table format: Iceberg, Delta Lake, Hudi (snapshot, manifest, commit)]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
