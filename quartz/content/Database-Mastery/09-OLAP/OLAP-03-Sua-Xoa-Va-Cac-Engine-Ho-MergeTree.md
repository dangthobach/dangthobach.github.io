---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 45 min
tags: [database, database-mastery, olap, clickhouse, mergetree, mutation, lightweight-delete, lightweight-update, replacingmergetree, collapsingmergetree, aggregatingmergetree, final, learning]
aliases: [ClickHouse mutation, ALTER UPDATE, lightweight delete, patch parts, ReplacingMergeTree, CollapsingMergeTree, AggregatingMergeTree, aggregate state, FINAL]
---

# OLAP-03 — Sửa, xoá và các engine họ MergeTree: mutation, ReplacingMergeTree, aggregate state, FINAL

> **Bài này dành cho ai?** Bạn quen `UPDATE`/`DELETE` có transaction của PostgreSQL và đang phải đưa dữ liệu *có thay đổi* (đơn hàng đổi trạng thái, bản ghi bị xoá) vào ClickHouse. Bạn cần biết mỗi cách "sửa" thật sự làm gì với file trên đĩa, và vì sao kết quả truy vấn có thể sai một cách hợp lệ.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Columnar OLAP. Cần nắm part, granule và merge ở [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index]] trước.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `ALTER TABLE ... UPDATE` một cột của 1% số hàng viết lại bao nhiêu dữ liệu?
> 2. Lightweight delete "nhẹ" ở đâu, và hàng bị xoá thật sự biến khỏi đĩa lúc nào?
> 3. Patch part của lightweight update là gì, ai trả chi phí cho nó?
> 4. Vì sao `count()` trên ReplacingMergeTree có thể sai *ngay cả sau khi* đã `OPTIMIZE ... FINAL`?
> 5. `FINAL` làm gì lúc đọc mà chậm hơn hàng chục lần?
> 6. Vì sao cộng hai kết quả `uniq` là sai, còn gộp hai *state* của `uniq` thì đúng?

> [!summary] TL;DR (8 dòng)
> 1. Part là bất biến. Mọi phép "sửa" đều là **ghi thêm thứ mới**, rồi dựa vào merge để dọn.
> 2. **Mutation** (`ALTER ... UPDATE/DELETE`) viết lại trọn file của các cột bị động tới trong mọi part có hàng khớp; không nguyên tử, không rollback.
> 3. **Lightweight delete** là mutation đặt `_row_exists = 0`; hàng bị ẩn lúc đọc và chỉ bị xoá vật lý khi merge.
> 4. **Lightweight update** ghi **patch part** chứa đúng các hàng và cột bị sửa; truy vấn trộn patch lúc đọc.
> 5. **ReplacingMergeTree** giữ bản mới nhất theo khoá sắp xếp, nhưng **chỉ khi các part chứa các bản đó được gộp với nhau**.
> 6. **Collapsing/VersionedCollapsing** huỷ cặp hàng bằng cột dấu; bản không có version phụ thuộc thứ tự chèn.
> 7. **AggregatingMergeTree** lưu *trạng thái trung gian* của hàm gộp, không lưu kết quả; đọc phải dùng `-Merge`.
> 8. **`FINAL`** thực hiện phép gộp của engine ngay lúc truy vấn: đúng, nhưng phải đọc thêm cột khoá và trộn có thứ tự.

---

## 0. Ẩn dụ: sổ kế toán không được tẩy xoá

Kế toán viên không tẩy một dòng đã ghi. Muốn sửa, họ ghi **bút toán điều chỉnh** vào trang mới. Số dư đúng là kết quả của việc cộng mọi trang lại. Cuối kỳ, ai đó **lập bảng tổng hợp** và cất các trang cũ đi.

| Trong sổ | Trong MergeTree |
|---|---|
| Trang đã ghi không tẩy xoá | Part bất biến |
| Chép lại cả cột "số tiền" của mọi trang có dòng sai | Mutation |
| Dán nhãn "đã huỷ" cạnh dòng | Lightweight delete (`_row_exists`) |
| Kẹp tờ đính chính vào trang | Patch part của lightweight update |
| Ghi dòng mới cùng mã, số phiên bản cao hơn | ReplacingMergeTree |
| Ghi bút toán đảo dấu âm | CollapsingMergeTree |
| Lập bảng tổng hợp cuối kỳ | Merge nền |
| Đọc sổ mà tự cộng trừ mọi trang trong đầu | `SELECT ... FINAL` |

Điều khó chịu của mô hình này: giữa hai lần tổng hợp, **người đọc phải tự biết mình đang nhìn sổ chưa tổng hợp**.

---

## 1. Ba cách sửa trên part bất biến

![[Database-Mastery/assets/dbm-olap-03-ba-cach-sua-du-lieu.svg]]

### 1.1 Mutation: `ALTER TABLE ... UPDATE / DELETE`

Mutation là một tiến trình nền, tương tự merge, sinh ra **phiên bản mới của các part**. Trên bảng họ MergeTree, nó viết lại trọn part. [C1] Chính xác hơn, quan sát được trong lab: sau `ALTER TABLE lab.mut UPDATE v = 1 WHERE grp = 7`, part `all_1_1_0` được thay bằng `all_1_1_0_3`; file `v.bin` có inode mới (được viết lại toàn bộ), còn `big.bin` **cùng inode** với part cũ, tức là hardlink. Chi phí vì thế là: *trọn file của mỗi cột bị sửa, trong mỗi part có ít nhất một hàng khớp*, bất kể tỉ lệ hàng khớp.

Các tính chất phải nhớ [C1]:

- **Không nguyên tử.** Part được thay bằng bản đã mutate ngay khi từng cái xong. Một `SELECT` chạy giữa chừng thấy lẫn lộn part đã sửa và chưa sửa.
- **Bất đồng bộ.** Câu lệnh trả về khi mục mutation đã được ghi nhận (trên filesystem, hoặc trong Keeper với bảng replicated); công việc chạy nền. `mutations_sync` điều khiển việc chờ: 0 không chờ, 1 chờ trên server hiện tại, 2 chờ mọi replica. [S]
- **Theo thứ tự.** Mỗi part nhận các mutation theo thứ tự tạo. Mutation tác động lên dữ liệu chèn **trước** khi nó được gửi, không lên dữ liệu chèn sau; nó không chặn insert.
- **Không rollback.** Đã gửi là sống qua cả lần khởi động lại. Mutation kẹt thì huỷ bằng `KILL MUTATION`; tiến độ xem ở `system.mutations`.

So với PostgreSQL: `UPDATE` ở đó tạo tuple mới trong heap và để tuple cũ cho VACUUM; chi phí tỉ lệ với số hàng sửa. Ở đây chi phí tỉ lệ với **kích thước các cột bị sửa trong các part bị chạm**. Sửa một cờ trên 100 hàng rải ở 100 part là viết lại cột cờ của cả 100 part.

### 1.2 Lightweight delete: `DELETE FROM`

`DELETE FROM t WHERE ...` được dịch thành mutation `ALTER TABLE ... UPDATE _row_exists = 0 WHERE ...`. [C2] Lab xác nhận nguyên văn: `system.mutations` ghi lệnh `(UPDATE _row_exists = 0 WHERE grp = 8)`, và thư mục part xuất hiện thêm `_row_exists.bin` cùng mark của nó.

- Part bị ảnh hưởng nhận một cột ẩn `_row_exists`; part không có hàng bị xoá thì không có cột này. Với part **Wide** chỉ cột mặt nạ được ghi, các cột khác là hardlink. Với part **Compact** mọi cột phải viết lại vì chúng chung một file. [C2]
- `SELECT` được tự động thêm điều kiện trên `_row_exists`. [C2]
- Hàng chỉ bị **xoá vật lý trong một lần merge sau đó**, thời điểm không xác định. Muốn chặn trên thời gian thì dùng `min_age_to_force_merge_seconds`, hoặc dùng `ALTER TABLE ... DELETE` (nặng hơn). [C2]
- Mặc định lệnh chờ tới khi đánh dấu xong (`lightweight_deletes_sync`; bản lab là 2). [C2][S]
- Mặc định **không chạy được trên bảng có projection**; setting `lightweight_mutation_projection_mode` (mặc định `throw` trên bản lab) đổi hành vi này. [C2][S]

"Nhẹ" ở đây nghĩa là: chỉ ghi một cột 1 byte mỗi hàng thay vì viết lại mọi cột. Nó vẫn là một mutation, vẫn xếp hàng sau các mutation khác, vẫn tạo phiên bản part mới.

### 1.3 Lightweight update: `UPDATE ... SET` và patch part

Đây là cơ chế mới hơn (tài liệu hiện ghi là beta). [C3] Thay vì viết lại cột, lệnh `UPDATE` ghi một **patch part** chỉ chứa các hàng và các cột bị sửa, kèm các cột hệ thống để định vị: `_part`, `_part_offset`, `_block_number`, `_block_offset`, `_data_version`; chi phí khoảng 40 byte cho mỗi hàng được sửa. [C3]

Lab: `UPDATE lab.mut SET v = 5 WHERE grp = 9` trên bảng 2 triệu hàng không đổi tên hai part dữ liệu; xuất hiện một part `patch-17bc…-all_6_6_0_5` gồm 20 000 hàng, 92 KB. Truy vấn ngay sau đó đã thấy giá trị mới.

Cơ chế [C3]:

- Patch part nằm trong partition riêng tên `patch-<băm tên các cột>-<partition gốc>`, nên các lệnh sửa những tập cột khác nhau sinh các patch khác nhau. Patch được sắp theo `(_part, _part_offset)`.
- **Lúc đọc**, patch được áp lên dữ liệu. Trường hợp thường là trộn theo `(_part, _part_offset)` đã sắp. Nếu có merge chạy đồng thời với lệnh update (part gốc đã đổi tên), engine phải dùng phép nối theo `(_block_number, _block_offset)`, chậm hơn và tốn bộ nhớ hơn.
- **Merge và mutation** ghi giá trị mới vào part dữ liệu; patch bị xoá khi mọi part active đã chứa nó. `APPLY PATCHES` ép việc này.
- Bảng phải bật `enable_block_number_column` và `enable_block_offset_column`.
- Không sửa được cột thuộc primary key, partition key hay biểu thức TTL.

Chi phí chuyển sang phía đọc [C3]: truy vấn chịu thêm việc áp patch; **skipping index không được dùng trên cột đang có patch**; **projection bị tắt cho cả bảng khi còn patch part**; nhiều update nhỏ liên tiếp có thể gây "too many parts". Tài liệu định vị nó cho thay đổi tới khoảng 10% số hàng; lớn hơn thì dùng `ALTER TABLE ... UPDATE`.

`lightweight_delete_mode` cho phép `DELETE` chạy theo cơ chế patch thay vì mutation; trên bản lab mặc định vẫn là `alter_update`. [C3][S]

### 1.4 Bảng so sánh

| | Mutation | Lightweight delete | Lightweight update |
|---|---|---|---|
| Ghi gì | File mới cho mỗi cột bị sửa, mỗi part bị chạm | Cột `_row_exists` (Wide) | Patch part nhỏ |
| Thấy thay đổi khi | Từng part xong | Mutation xong | Ngay khi lệnh trả về |
| Chi phí đọc sau đó | Không | Lọc mặt nạ | Trộn patch; mất skip index/projection liên quan |
| Dọn dẹp cuối | Xong là xong | Merge xoá hàng | Merge ghi giá trị vào part |
| Hợp khi | Sửa hiếm, số lượng lớn, bảo trì | Xoá lẻ không thường xuyên | Sửa nhỏ, cần thấy ngay |

---

## 2. Các engine "gộp theo khoá"

Các engine này **không thêm index hay ràng buộc nào**. Chúng chỉ thay *hàm được gọi khi merge gặp nhiều hàng cùng khoá sắp xếp*. Mọi hệ quả trong bài suy ra từ câu đó.

### 2.1 ReplacingMergeTree

![[Database-Mastery/assets/dbm-olap-03-replacing-va-final.svg]]

- Hàng được coi là trùng khi **cùng giá trị `ORDER BY`** (không phải `PRIMARY KEY`). Việc khử chỉ diễn ra trong merge nền, vào thời điểm không đoán trước; bảng không bảo đảm đã hết trùng. [C4]
- Tham số `ver`: không có thì bản chèn sau cùng thắng; có thì bản có version lớn nhất thắng, hoà thì bản chèn sau thắng. [C4]
- Tham số `is_deleted` (`UInt8`, chỉ dùng kèm `ver`): 1 là hàng xoá. Mặc định **bản cuối cùng của một khoá vẫn được giữ kể cả khi nó là dấu xoá**, để một bản version thấp hơn tới muộn vẫn bị nó đè đúng. [C4]
- Muốn bỏ hẳn các dấu xoá phải bật `allow_experimental_replacing_merge_with_cleanup` rồi dùng `OPTIMIZE ... FINAL CLEANUP` hoặc nhóm setting `min_age_to_force_merge_*`. [C4]

Đây là cách phổ biến để nhận CDC từ OLTP: mỗi thay đổi của một hàng nguồn là một `INSERT` vào ClickHouse với version tăng dần. Sửa và xoá trở thành ghi nối đuôi, thứ MergeTree làm tốt nhất.

### 2.2 CollapsingMergeTree và VersionedCollapsingMergeTree

Mỗi hàng có cột `sign`: `1` là hàng trạng thái, `-1` là hàng huỷ. Sửa một đối tượng là chèn một cặp: hàng huỷ sao y trạng thái cũ với `sign = -1`, và hàng trạng thái mới với `sign = 1`. Khi merge, các cặp trái dấu cùng khoá triệt tiêu nhau.

Ưu điểm so với Replacing: truy vấn gộp viết được **không cần `FINAL`** bằng cách nhân với dấu. Lab:

```sql
SELECT id, sum(qty * sign) FROM lab.col GROUP BY id HAVING sum(sign) > 0;   -- 1  7
```

Nhược điểm: phía ghi phải biết **trạng thái cũ** để sinh hàng huỷ, và bản không có version **phụ thuộc thứ tự**: lab chèn hàng huỷ của `id = 2` *trước* hàng trạng thái của nó (hai insert riêng), sau `OPTIMIZE ... FINAL` cả hai hàng **vẫn còn**. Cùng kịch bản trên `VersionedCollapsingMergeTree(sign, ver)` thì bảng còn 0 hàng: cột version cho phép ghép cặp không phụ thuộc thứ tự tới. (Mô tả thuật toán ghép cặp là kiến thức nền, ◇; hai kết quả là quan sát từ lab.)

### 2.3 SummingMergeTree

Gộp các hàng cùng khoá sắp xếp thành một, cộng các cột số. [C5] Đủ dùng cho bộ đếm thuần tuý; không biểu diễn được trung bình, số phần tử khác nhau, phân vị.

### 2.4 AggregatingMergeTree và aggregate state

AggregatingMergeTree lưu **trạng thái gộp dở** theo khoá sắp xếp. [C5] Đây là khái niệm trung tâm, đáng hiểu ở mức byte.

Một hàm gộp có ba pha: tạo trạng thái, **gộp hai trạng thái**, và chốt thành kết quả. `avg` có trạng thái là cặp (tổng, số lượng); `uniq` có trạng thái là một cấu trúc xấp xỉ tập hợp; `quantile` có trạng thái là một mẫu các giá trị. ClickHouse phơi ba pha đó ra SQL bằng hậu tố:

| Hậu tố | Làm gì | Kiểu trả về |
|---|---|---|
| `avgState(x)` | Tạo trạng thái, **không chốt** | `AggregateFunction(avg, Float64)` |
| `avgMerge(state)` | Gộp các trạng thái rồi chốt | `Float64` |
| `avgMergeState(state)` | Gộp các trạng thái, giữ là trạng thái | `AggregateFunction(...)` |
| `finalizeAggregation(state)` | Chốt một trạng thái đơn lẻ | kiểu kết quả |

Lab cho thấy trạng thái là byte thật: `hex(avg_ms)` của một hàng là `00000000C04AF840` `E807`: 8 byte đầu là số thực 99 500,0 (tổng), hai byte sau là 1000 mã hoá varint (số lượng). `byteSize` của ba trạng thái trong lab: `uniq` 104 byte, `quantile(0.95)` 128 byte, `avg` 24 byte.

Khi merge, AggregatingMergeTree gọi pha **gộp** trên các trạng thái cùng khoá. Vì gộp trạng thái có tính kết hợp và giao hoán, thứ tự và thời điểm merge **không ảnh hưởng kết quả cuối**, miễn là lúc đọc bạn cũng gộp:

```sql
SELECT day, site, sum(hits), uniqMerge(users), quantileMerge(0.95)(p95), avgMerge(avg_ms)
FROM lab.agg GROUP BY day, site;
```

`SimpleAggregateFunction(sum, UInt64)` là dạng rút gọn cho các hàm mà trạng thái trùng với kết quả (`sum`, `min`, `max`, `any`): cột lưu giá trị thường, đọc không cần `-Merge` nhưng vẫn phải `sum()` lại khi chưa merge hết. (◇ định nghĩa này là kiến thức nền; lab dùng nó và cho kết quả đúng.)

---

## 3. `FINAL`: gộp lúc đọc

`FINAL` buộc ClickHouse **gộp dữ liệu hoàn toàn ngay lúc truy vấn**, áp đúng phép biến đổi mà engine vẫn làm khi merge. Nó dùng được cho Replacing, Summing, Aggregating, Collapsing và VersionedCollapsing. [C6]

### 3.1 Vì sao đắt

1. **Đọc thêm cột.** Để biết hai hàng có cùng khoá không và bản nào mới hơn, engine phải đọc các cột khoá sắp xếp (và cột version, cột xoá) dù truy vấn không nhắc tới. Tài liệu nêu rõ truy vấn `FINAL` có thể đọc thêm cột primary key. [C6] Lab: `count(), sum(amount)` không `FINAL` đọc 16 MB; có `FINAL` đọc 82 MB. Kế hoạch `EXPLAIN` cho `count()` có `FINAL: 1` và `Output: deleted`.
2. **Trộn có thứ tự.** Các part chồng khoảng khoá lên nhau phải được trộn theo khoá (k-way merge) để các bản của cùng khoá đứng cạnh nhau rồi mới chọn. Đây là phép toán tuần tự theo khoá, trái với kiểu đọc song song độc lập từng part.
3. **Ràng buộc với các tối ưu khác.** PREWHERE được tính trước `FINAL`, nên lọc trên cột ngoài khoá có thể loại bản mới nhất và để lọt bản cũ; vì vậy việc tự chuyển sang PREWHERE khi có `FINAL` cần bật thêm setting riêng (xem OLAP-01). Projection không dùng được với `FINAL` (xem OLAP-02).

Truy vấn `FINAL` có chạy song song, giới hạn bởi `max_final_threads`. [C6] Bản lab còn bật `split_parts_ranges_into_intersecting_and_non_intersecting_final`: theo tên, engine tách các khoảng khoá **không** chồng nhau giữa các part để đọc thẳng, và chỉ trộn phần chồng nhau (◇ tôi không mở tài liệu của setting này).

Tài liệu cũng nói một điều công bằng: chi phí của `FINAL` vẫn thấp hơn việc chạy `OPTIMIZE` để ép merge. [C6]

### 3.2 Số đo

Bảng `ReplacingMergeTree(ver, deleted) ORDER BY id`: 3 triệu hàng gốc, 1 triệu bản cập nhật, 100 nghìn dấu xoá, nằm ở 5 part chưa merge.

| Truy vấn | Kết quả `count()` | Byte đọc | Thời gian |
|---|---|---|---|
| Không `FINAL` | 4 100 000 | 16 MB | 0,012 s |
| `FINAL` | 2 900 000 | 82 MB | 0,44 s |
| `argMax(..., ver)` + `GROUP BY id` | 2 900 000 | 82 MB | 0,81 s |
| Không `FINAL`, **sau** `OPTIMIZE ... FINAL` | 3 000 000 | 12 MB | 0,009 s |

Dòng cuối là điểm đáng giật mình: sau khi đã gộp hết, `count()` vẫn là 3 000 000 chứ không phải 2 900 000, vì 100 000 dấu xoá vẫn nằm trong bảng như những hàng bình thường (vấn đề hóc búa số 4).

---

## 4. Tính eventual của merge

Gom các ý trên thành một mô hình nhất quán:

- Trạng thái "đúng" của bảng là **kết quả của việc gộp mọi part theo quy tắc của engine**.
- Trạng thái trên đĩa tại một thời điểm là **một bước trung gian bất kỳ** trên đường tới đó.
- Merge nền đưa đĩa tiến dần về trạng thái đúng nhưng **không cam kết thời điểm**, và có những cặp part **không bao giờ** được gộp: khác partition, hoặc đã chạm trần kích thước merge.
- Truy vấn có hai lựa chọn: tự làm phép gộp (`FINAL`, hoặc viết `GROUP BY` với `argMax`/`-Merge`/`sum(x * sign)`), hoặc chấp nhận nhìn thấy trạng thái trung gian.

So với MVCC của PostgreSQL: ở đó tuple chết cũng nằm lại trên đĩa chờ VACUUM, nhưng **mọi truy vấn đều tự động bỏ qua chúng** nhờ luật hiển thị. Ở MergeTree, luật hiển thị là thứ bạn phải tự gọi.

Lab về partition: chèn `(id=1, 2026-01-15, ver=1)` và `(id=1, 2026-02-15, ver=2)` vào bảng `PARTITION BY toYYYYMM(d)`. Sau `OPTIMIZE ... FINAL`, bảng **vẫn có hai hàng**. `SELECT ... FINAL` trả đúng một hàng (ver 2), vì trên bản lab `do_not_merge_across_partitions_select_final = 0`, tức `FINAL` gộp qua cả ranh giới partition.

---

## 5. Phòng thí nghiệm

> [!info] Kết quả dưới đây đã chạy thật
> Chạy ngày 2026-12-23 bằng **chdb 4.6.0** (engine `v26.12.1.1-stable`), 2 vCPU. Trên bản này `mutations_sync` mặc định là 1 nên `ALTER ... UPDATE` chờ xong mới trả về; đừng suy ra điều đó cho bản server.

### Lab 1 — Mutation viết lại cột nào

```sql
CREATE TABLE lab.mut (id UInt64, grp UInt32, v UInt32, big String)
ENGINE = MergeTree ORDER BY id
SETTINGS min_bytes_for_wide_part = 0, enable_block_number_column = 1, enable_block_offset_column = 1;
INSERT INTO lab.mut SELECT number, number % 100, 0, randomPrintableASCII(100) FROM numbers(2000000);

ALTER TABLE lab.mut UPDATE v = 1 WHERE grp = 7;
SELECT name FROM system.parts WHERE table = 'mut' AND active;                 -- all_1_1_0_3, all_2_2_0_3
SELECT mutation_id, command, is_done FROM system.mutations WHERE table = 'mut';
```

So inode của `v.bin` và `big.bin` giữa thư mục part cũ và mới (`stat` hoặc `ls -i`): `v.bin` khác, `big.bin` giống.

### Lab 2 — Lightweight delete

```sql
DELETE FROM lab.mut WHERE grp = 8;
SELECT name, has_lightweight_delete FROM system.parts WHERE table = 'mut' AND active;   -- ..._4, 1
SELECT count() FROM lab.mut;                                                             -- 1 980 000
SELECT count() FROM lab.mut WHERE _row_exists = 0 SETTINGS apply_deleted_mask = 0;       -- 20 000
```

Truy vấn cuối cho thấy 20 000 hàng "đã xoá" vẫn đọc được nếu tắt mặt nạ.

### Lab 3 — Lightweight update

```sql
UPDATE lab.mut SET v = 5 WHERE grp = 9;
SELECT name, rows, bytes_on_disk FROM system.parts WHERE table = 'mut' AND name LIKE 'patch%';
-- patch-17bcba0039db4130adac906019dbca7f-all_6_6_0_5   20000   92251
SELECT v, count() FROM lab.mut WHERE grp IN (7, 8, 9) GROUP BY v;   -- 1: 20000 · 5: 20000
```

### Lab 4 — ReplacingMergeTree và `FINAL`

```sql
CREATE TABLE lab.rmt (id UInt64, status LowCardinality(String), amount UInt32, ver UInt64, deleted UInt8)
ENGINE = ReplacingMergeTree(ver, deleted) ORDER BY id;
SYSTEM STOP MERGES lab.rmt;
INSERT INTO lab.rmt SELECT number, 'NEW', 10, 1, 0 FROM numbers(3000000);
INSERT INTO lab.rmt SELECT number * 3, 'PAID', 10, 2, 0 FROM numbers(1000000);
INSERT INTO lab.rmt SELECT number * 30, '', 0, 3, 1 FROM numbers(100000);

SELECT count(), sum(amount) FROM lab.rmt;         -- 4 100 000 · 40 000 000
SELECT count(), sum(amount) FROM lab.rmt FINAL;   -- 2 900 000 · 29 000 000
SELECT status, amount, ver, deleted FROM lab.rmt WHERE id = 300 ORDER BY ver;   -- 3 hàng: NEW, PAID, dấu xoá
SELECT status, amount FROM lab.rmt FINAL WHERE id = 300;                        -- 0 hàng

SYSTEM START MERGES lab.rmt;
OPTIMIZE TABLE lab.rmt FINAL;
SELECT count(), sum(amount) FROM lab.rmt;         -- 3 000 000 · 29 000 000
```

Sau đó tôi chạy `OPTIMIZE TABLE lab.rmt FINAL CLEANUP` khi `allow_experimental_replacing_merge_with_cleanup = 0`: lệnh không báo lỗi trong phiên của tôi và bảng vẫn 3 000 000 hàng. Tôi không khẳng định đây là hành vi của bản server.

### Lab 5 — Aggregate state

```sql
CREATE TABLE lab.agg (day Date, site LowCardinality(String),
  hits SimpleAggregateFunction(sum, UInt64),
  users AggregateFunction(uniq, UInt64),
  p95 AggregateFunction(quantile(0.95), Float64),
  avg_ms AggregateFunction(avg, Float64))
ENGINE = AggregatingMergeTree ORDER BY (day, site);
SYSTEM STOP MERGES lab.agg;
-- ba insert, mỗi cái gộp 1000 số; ba dải số chồng nhau một nửa:
INSERT INTO lab.agg SELECT toDate('2026-01-01'), 'a', count(), uniqState(toUInt64(number % 1000)),
       quantileState(0.95)(toFloat64(number % 200)), avgState(toFloat64(number % 200))
FROM numbers(0, 1000);          -- lặp lại với numbers(500, 1000) và numbers(1000, 1000)

SELECT sum(hits), sum(finalizeAggregation(users)) FROM lab.agg;                 -- 3000 · 3000  (SAI cho users)
SELECT sum(hits), uniqMerge(users), avgMerge(avg_ms) FROM lab.agg GROUP BY day, site;   -- 3000 · 1000 · 99.5
```

Sau `OPTIMIZE ... FINAL`: còn 1 hàng, `hits` = 3000, `finalizeAggregation(users)` = 1000.

### Lab 6 — Collapsing phụ thuộc thứ tự

```sql
CREATE TABLE lab.col (id UInt64, qty Int32, sign Int8) ENGINE = CollapsingMergeTree(sign) ORDER BY id;
INSERT INTO lab.col VALUES (2, 9, -1);     -- hàng huỷ tới trước
INSERT INTO lab.col VALUES (2, 9, 1);      -- hàng trạng thái tới sau
OPTIMIZE TABLE lab.col FINAL;
SELECT * FROM lab.col WHERE id = 2;        -- vẫn 2 hàng
```

Cùng dữ liệu với `VersionedCollapsingMergeTree(sign, ver)` và `ver = 1`: 0 hàng.

---

## 6. Những vấn đề hóc búa

### Vấn đề 1 — Dùng mutation như `UPDATE` của OLTP

**Hiện tượng.** Ứng dụng phát `ALTER TABLE ... UPDATE` cho từng thay đổi nghiệp vụ. Vài giờ sau `system.mutations` có hàng nghìn mục chưa xong, đĩa I/O bão hoà, merge đứng, insert bắt đầu báo `Too many parts`.

**Nguyên nhân ở mức cơ chế.** Mỗi mutation viết lại trọn file cột trong mọi part có hàng khớp (lab 1). Các mutation áp lên một part **theo thứ tự** [C1], nên một mutation chậm chặn cả hàng phía sau. Mutation và merge dùng chung tài nguyên nền; mutation chiếm chỗ thì merge không chạy, part nhỏ tích tụ.

**Hệ thống xử lý tới đâu.** Lệnh mutation không chặn insert và không chặn đọc. Gửi dồn dập nhiều `ALTER` trên bảng replicated có thể lỗi `CANNOT_ASSIGN_ALTER` (mã 517); tài liệu khuyên tuần tự hoá và chờ mutation trước xong. [C1] Không có rollback.

**Phát hiện.** `SELECT count() FROM system.mutations WHERE NOT is_done`; cột `parts_to_do`, và lý do thất bại gần nhất của từng mutation.

**Xử lý thực tế.** Mutation dành cho thao tác **hiếm và lớn**: sửa dữ liệu sai hàng loạt, xoá theo yêu cầu pháp lý, backfill cột. Thay đổi nghiệp vụ thường xuyên thì mô hình hoá thành **insert phiên bản mới** (ReplacingMergeTree) hoặc dùng lightweight update với lô gom lại.

### Vấn đề 2 — Mutation không nguyên tử, không cô lập

**Hiện tượng.** Báo cáo chạy trong lúc `ALTER ... UPDATE` đang chạy cho tổng không khớp với cả trạng thái trước lẫn trạng thái sau.

**Nguyên nhân.** Part được thay từng cái khi xong. [C1] Truy vấn chụp tập part lúc bắt đầu, nên thấy một hỗn hợp: part A đã sửa, part B chưa. Không có điểm commit chung cho cả bảng.

**Giới hạn.** Đây là thiết kế, không phải lỗi. MergeTree không có transaction nhiều part theo nghĩa OLTP cho mutation.

**Xử lý thực tế.** Chạy mutation có ảnh hưởng tới số liệu ngoài giờ báo cáo, hoặc dùng `mutations_sync = 2` và chỉ mở báo cáo khi lệnh trả về. Với thay đổi cần "bật" nguyên tử: ghi vào bảng mới rồi `EXCHANGE TABLES`, hoặc thay cả partition bằng `REPLACE PARTITION` (◇ hai lệnh này tôi không mở tài liệu trong đợt này).

### Vấn đề 3 — "Đã xoá" nhưng vẫn nằm trên đĩa

**Hiện tượng.** Sau `DELETE FROM`, dung lượng bảng không giảm; kiểm toán viên hỏi dữ liệu cá nhân đã thật sự bị huỷ chưa.

**Nguyên nhân.** Lightweight delete chỉ đặt mặt nạ. Lab 2 đọc lại được 20 000 hàng đã xoá bằng `apply_deleted_mask = 0`. Xoá vật lý chỉ xảy ra khi một merge thường lệ viết lại part [C2], và part lớn đã chạm trần có thể **không bao giờ** được merge lại.

**Cách hệ thống hỗ trợ.** `min_age_to_force_merge_seconds` để ép merge theo tuổi; `ALTER TABLE ... DELETE` viết lại ngay; `DROP PARTITION` nếu xoá theo đơn vị thời gian. [C2]

**Phát hiện.** `has_lightweight_delete` trong `system.parts`.

**Xử lý thực tế.** Nhu cầu xoá có hạn định pháp lý: thiết kế partition theo thời gian và xoá bằng TTL/`DROP PARTITION`, hoặc dùng mutation `DELETE` và chờ `is_done`. Đừng dùng lightweight delete làm bằng chứng huỷ dữ liệu.

### Vấn đề 4 — ReplacingMergeTree: sai hợp lệ, kể cả sau khi merge hết

**Hiện tượng.** (a) `count()` trả 4,1 triệu thay vì 2,9 triệu. (b) Sau `OPTIMIZE ... FINAL` vẫn trả 3,0 triệu. (c) Cùng một khoá có hai bản sống mãi.

**Nguyên nhân.**
(a) Các bản nằm ở các part chưa được gộp với nhau; khử trùng chỉ xảy ra trong merge. [C4]
(b) Dấu xoá là **một hàng bình thường** được giữ lại sau merge để đè các bản tới muộn [C4]; truy vấn không `FINAL` đếm cả nó. Trong lab `sum(amount)` đúng (29 triệu) chỉ vì tôi chèn dấu xoá với `amount = 0`.
(c) Hai bản nằm ở hai partition; merge không vượt partition (lab mục 4).

**Giới hạn còn lại.** Không có cấu hình nào biến ReplacingMergeTree thành ràng buộc duy nhất. Nó là *hội tụ dần*, có điều kiện.

**Phát hiện.** So `count()` với `count() FROM t FINAL`; đếm `GROUP BY khoá HAVING count() > 1`.

**Xử lý thực tế.**
- Khoá partition phải là **hàm của khoá sắp xếp** hoặc không đổi theo thời gian sống của một đối tượng. Partition theo `updated_at` là sai: bản mới rơi sang partition khác.
- Truy vấn cần đúng thì dùng `FINAL`, kèm lọc theo tiền tố khoá sắp xếp để thu hẹp vùng phải trộn.
- Truy vấn không `FINAL` phải tự loại dấu xoá (`WHERE deleted = 0`) và hiểu rằng vẫn còn trùng.

### Vấn đề 5 — `FINAL` chậm, và các lối thoát đều có điều kiện

**Hiện tượng.** Thêm `FINAL` làm truy vấn chậm từ 0,012 s lên 0,44 s trong lab (khoảng 37 lần), và đọc gấp 5 lần số byte.

**Nguyên nhân.** Mục 3.1: đọc thêm cột khoá và version, trộn có thứ tự các part chồng khoá.

**Cách hệ thống giảm chi phí.** Chạy song song theo `max_final_threads` [C6]; tách phần khoảng khoá không chồng nhau để đọc thẳng (setting nêu ở 3.1, ◇); `do_not_merge_across_partitions_select_final = 1` cho phép xử lý từng partition độc lập, **chỉ đúng khi một khoá không bao giờ nằm ở hai partition** (◇ ngữ nghĩa suy từ tên setting và lab mục 4).

**Các lối thoát và điều kiện của chúng.**
- *Tự gộp bằng `argMax`*: trong lab chậm hơn `FINAL` (0,81 s so với 0,44 s). Chỉ lợi khi bạn gộp ở mức thô hơn khoá.
- *Chấp nhận trùng*: hợp với phép đo xấp xỉ, xu hướng.
- *Lọc theo khoá sắp xếp*: `FINAL` chỉ phải trộn phần đã thu hẹp. Lab: `FINAL WHERE id = 300` đọc 24 576 hàng.
- *Giảm dữ liệu chồng nhau*: ít part hơn thì ít phải trộn; part đã merge thành một không còn gì để trộn.

**Phát hiện.** `EXPLAIN` có dòng `FINAL: 1`; so thời gian và byte đọc khi có và không có `FINAL`.

### Vấn đề 6 — Cộng kết quả thay vì gộp trạng thái

**Hiện tượng.** Bảng tổng hợp theo giờ có cột "số người dùng khác nhau". Báo cáo theo ngày cộng 24 giờ lại và ra con số lớn hơn thực tế nhiều lần. Trung bình theo ngày tính bằng trung bình của các trung bình giờ cũng lệch.

**Nguyên nhân.** `uniq` và `avg` không cộng được qua các nhóm: một người xuất hiện ở ba giờ bị đếm ba lần; trung bình của trung bình bỏ mất trọng số. Lab 5: cộng ba kết quả `uniq` ra 3000, gộp ba trạng thái ra 1000 (đúng). Phép gộp đúng cần **trạng thái trung gian**: tập hợp xấp xỉ cho `uniq`, cặp (tổng, số lượng) cho `avg`.

**Cách hệ thống xử lý.** Lưu trạng thái bằng `AggregateFunction(...)` và hậu tố `-State`; gộp bằng `-Merge`. Vì phép gộp kết hợp và giao hoán, merge nền gộp lúc nào cũng cho cùng kết quả.

**Giới hạn.** Trạng thái là blob nhị phân: không đọc được bằng mắt, kích thước lớn hơn kết quả (lab: 104 và 128 byte so với 8 byte), và định dạng gắn với hàm cùng tham số: đổi `quantile(0.95)` thành `quantile(0.99)` là một kiểu khác. Truy vấn **quên `-Merge`** không lỗi mà trả về blob hoặc kết quả từng phần.

**Phát hiện.** So kết quả từ bảng tổng hợp với kết quả tính trực tiếp trên dữ liệu thô cho một khoảng nhỏ.

**Xử lý thực tế.** Quy ước: mọi truy vấn vào bảng Aggregating đều `GROUP BY` và dùng `-Merge` (hoặc `sum` với `SimpleAggregateFunction`), kể cả khi "biết chắc" đã merge hết. Bọc bằng view để người dùng không đụng trạng thái trực tiếp.

### Vấn đề 7 — Collapsing và thứ tự tới của sự kiện

**Hiện tượng.** Tổng tồn kho âm, hoặc có hàng huỷ mồ côi không bao giờ biến mất.

**Nguyên nhân.** `CollapsingMergeTree` ghép hàng huỷ với hàng trạng thái dựa trên thứ tự chúng xuất hiện; khi hàng huỷ tới trước hàng trạng thái mà nó huỷ (hai luồng ghi song song, retry, replay từ hàng đợi), cặp không triệt tiêu. Lab 6 tái hiện: hai hàng còn nguyên sau merge đầy đủ.

**Cách hệ thống xử lý.** `VersionedCollapsingMergeTree` thêm cột version vào tiêu chí ghép, làm kết quả không phụ thuộc thứ tự tới (lab: 0 hàng).

**Giới hạn.** Cả hai biến thể đều đòi phía ghi **biết trạng thái cũ** để sinh hàng huỷ khớp từng cột. Với nguồn CDC chỉ phát bản sau thay đổi, điều này không tự nhiên; ReplacingMergeTree hợp hơn.

**Xử lý thực tế.** Chọn Collapsing khi cần truy vấn gộp không `FINAL` và luồng ghi có sẵn "before image". Luôn viết truy vấn dạng `sum(x * sign) ... HAVING sum(sign) > 0`.

---

## 7. Hiểu lầm thường gặp

> [!question]- "`ALTER TABLE ... UPDATE` chỉ sửa các hàng khớp điều kiện?"
> Về logic thì đúng. Về vật lý, nó viết lại **trọn file** của cột bị sửa trong mọi part có hàng khớp. [C1]

> [!question]- "Lightweight delete không phải mutation?"
> Nó chính là mutation `UPDATE _row_exists = 0`; chỉ khác là cột bị ghi rất nhỏ. [C2]

> [!question]- "ReplacingMergeTree bảo đảm mỗi khoá một hàng?"
> Không. Nó chỉ khử trùng khi merge, không cam kết thời điểm, không vượt partition. [C4]

> [!question]- "Chạy `OPTIMIZE ... FINAL` xong thì khỏi cần `FINAL` trong truy vấn?"
> Chỉ đúng tới insert kế tiếp, và dấu xoá vẫn còn trong bảng. Tài liệu khuyên không dựa vào `OPTIMIZE` vì nó đắt. [C4]

> [!question]- "`FINAL` tương đương `DISTINCT`?"
> `FINAL` áp đúng luật của engine: chọn theo version, bỏ dấu xoá, cộng dồn, gộp trạng thái. `DISTINCT` chỉ loại hàng giống hệt nhau.

> [!question]- "Cột `AggregateFunction` chứa kết quả đã tính sẵn?"
> Nó chứa trạng thái trung gian. Kết quả chỉ có sau `-Merge` hoặc `finalizeAggregation`.

> [!question]- "Lightweight update miễn phí vì chỉ ghi vài KB?"
> Phía ghi rẻ; phía đọc trả: trộn patch, mất skipping index trên cột đang có patch, mất projection trên cả bảng khi còn patch. [C3]

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Bảng 500 GB, 200 part, cột `flag UInt8`. `ALTER TABLE t UPDATE flag = 1 WHERE id IN (...)` với 200 id rải mỗi part một hàng. Ghi bao nhiêu?
> Viết lại file `flag.bin` của cả 200 part (toàn bộ cột `flag`, vài trăm MB sau nén), tạo 200 thư mục part mới với các cột khác là hardlink. Không viết lại 500 GB, nhưng cũng không phải 200 byte.

> [!question]- Câu 2. Vì sao lightweight delete trên bảng toàn part Compact lại đắt?
> Part Compact chứa mọi cột trong một file, nên thêm cột mặt nạ buộc viết lại cả file, tức mọi cột của part.

> [!question]- Câu 3. ReplacingMergeTree `PARTITION BY toYYYYMM(updated_at) ORDER BY id`. Sai ở đâu?
> Bản cập nhật của cùng `id` ở tháng khác rơi vào partition khác và không bao giờ được merge với bản cũ. Partition phải theo thuộc tính không đổi của đối tượng (ví dụ `created_at`).

> [!question]- Câu 4. Bảng Replacing có dấu xoá. Viết truy vấn đếm số đối tượng còn sống mà không dùng `FINAL`.
> `SELECT count() FROM (SELECT id, argMax(deleted, ver) AS d FROM t GROUP BY id HAVING d = 0)`. Nó làm đúng việc của `FINAL` bằng tay và thường không nhanh hơn.

> [!question]- Câu 5. Bảng tổng hợp theo giờ lưu `avgState(latency)`. Tính trung bình cả ngày thế nào cho đúng?
> `SELECT avgMerge(avg_latency) FROM t WHERE day = ...`. Gộp trạng thái (tổng và số lượng) rồi mới chia; không lấy `avg` của 24 giá trị trung bình giờ.

> [!question]- Câu 6. Sau một lightweight update, truy vấn dùng bloom filter index trên cột vừa sửa chậm hẳn. Vì sao?
> Skipping index không được dùng trên cột đang có patch chưa được ghi vào part. Chạy `APPLY PATCHES` hoặc chờ merge.

---

## 9. Checklist thực hành

- [ ] Không có luồng nghiệp vụ nào phát `ALTER TABLE ... UPDATE/DELETE` theo từng bản ghi.
- [ ] Có cảnh báo trên số mutation chưa xong và thời gian chạy của mutation cũ nhất.
- [ ] Bảng nhận dữ liệu thay đổi dùng ReplacingMergeTree với cột version đơn điệu từ nguồn; khoá partition không đổi theo vòng đời đối tượng.
- [ ] Mỗi truy vấn trên bảng Replacing/Collapsing/Aggregating có quyết định tường minh: `FINAL`, tự gộp, hay chấp nhận trạng thái trung gian.
- [ ] Truy vấn không `FINAL` trên bảng có dấu xoá đều lọc dấu xoá.
- [ ] Mọi truy vấn vào cột `AggregateFunction` dùng `-Merge` và `GROUP BY`.
- [ ] Yêu cầu xoá vật lý có hạn định được đáp ứng bằng partition/TTL hoặc mutation có kiểm `is_done`, không bằng lightweight delete.
- [ ] Nếu dùng lightweight update: gom lô, theo dõi số patch part, biết các index/projection bị vô hiệu tạm thời.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cùng track: [[Database-Mastery/09-OLAP/OLAP-01-Nen-Tang-Columnar-Codec-Va-Vector-Hoa]] · [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Mutation là tiến trình nền viết lại part; không nguyên tử; trả về khi mục được ghi nhận; áp theo thứ tự tạo; chỉ tác động dữ liệu chèn trước; không chặn insert; không rollback; `KILL MUTATION`; `system.mutations`; `CANNOT_ASSIGN_ALTER` | C1 |
| Lightweight delete: cột `_row_exists`; dịch thành `ALTER ... UPDATE _row_exists = 0`; Wide chỉ ghi mặt nạ, Compact viết lại mọi cột; xoá vật lý khi merge; mặc định chờ; không chạy với projection theo mặc định; khuyến nghị thay thế | C2 |
| Lightweight update: patch part và các cột hệ thống, khoảng 40 byte mỗi hàng; partition `patch-…`; hai cách áp lúc đọc; merge ghi patch vào part; `APPLY PATCHES`; setting bắt buộc; cột không sửa được; skipping index và projection bị vô hiệu; nguy cơ too many parts; định vị tới khoảng 10% số hàng; trạng thái beta; `lightweight_delete_mode` | C3 |
| ReplacingMergeTree: khử theo `ORDER BY`, chỉ khi merge, không bảo đảm; ngữ nghĩa `ver` và `is_deleted`; bản cuối được giữ kể cả là dấu xoá; cách dọn dấu xoá; không nên dựa vào `OPTIMIZE` | C4 |
| Summing cộng cột số theo khoá; Aggregating lưu trạng thái gộp dở theo khoá | C5 |
| `FINAL` gộp lúc truy vấn; danh sách engine; chạy song song với `max_final_threads`; có thể đọc thêm cột primary key; rẻ hơn `OPTIMIZE`; gợi ý viết truy vấn chịu được dữ liệu chưa merge | C6 |
| Giá trị `mutations_sync`; `lightweight_delete_mode`; `lightweight_deletes_sync`; `lightweight_mutation_projection_mode` | S |
| Mọi tên part, inode, nội dung `system.mutations`, số hàng, byte đọc, thời gian, hex của trạng thái | Tôi chạy trực tiếp trên chdb 4.6.0 / engine 26.12.1.1 ngày 2026-12-23 |
| ◇ Thuật toán ghép cặp của Collapsing/VersionedCollapsing; định nghĩa `SimpleAggregateFunction`; ngữ nghĩa `split_parts_ranges_into_intersecting_and_non_intersecting_final` và `do_not_merge_across_partitions_select_final`; `EXCHANGE TABLES`/`REPLACE PARTITION`; bảng hậu tố `-State`/`-Merge`/`-MergeState` | Kiến thức nền (phần hậu tố và Collapsing có lab xác nhận hành vi), **chưa mở tài liệu đối chiếu trong đợt này** |

### Danh mục nguồn

- **C1** — ClickHouse docs, `ALTER` (mục Mutations): https://clickhouse.com/docs/sql-reference/statements/alter
- **C2** — ClickHouse docs, lightweight `DELETE`: https://clickhouse.com/docs/sql-reference/statements/delete
- **C3** — ClickHouse docs, lightweight `UPDATE`: https://clickhouse.com/docs/sql-reference/statements/update
- **C4** — ClickHouse docs, *ReplacingMergeTree*: https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree
- **C5** — ClickHouse docs, *Part merges*: https://clickhouse.com/docs/merges
- **C6** — ClickHouse docs, `FROM` (mục `FINAL`): https://clickhouse.com/docs/sql-reference/statements/select/from
- **S** — Mô tả tích hợp của setting trong `system.settings` và `system.merge_tree_settings`, đọc từ engine 26.12.1.1 của lab.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> Lab trên engine `v26.12.1.1-stable` (chdb 4.6.0). Lightweight update bằng patch part được tài liệu hiện hành ghi là **beta**; trên bản lab `enable_lightweight_update = 1` và lệnh `UPDATE` chạy được không cần bật gì thêm ngoài hai setting cột block. `lightweight_delete_mode` mặc định trên bản lab vẫn là `alter_update`. Tôi không xác định được phiên bản nào giới thiệu từng tính năng.

> Lưu ý trung thực: (1) Lab chạy trên bản nhúng chdb; `mutations_sync = 1` ở đó có thể không phải mặc định của server. (2) Tôi không tái hiện được tình huống "truy vấn thấy hỗn hợp part đã và chưa mutate" vì bản nhúng chạy một tiến trình; khẳng định đó dựa vào tài liệu. (3) Trang tài liệu riêng của CollapsingMergeTree, AggregatingMergeTree và các combinator **chưa được mở**; phần đó dựa vào lab và kiến thức nền, đã đánh dấu ◇. (4) Số đo `FINAL` là một lần chạy trên 2 vCPU, cache ấm; tỉ lệ 37 lần chỉ đúng cho bộ dữ liệu này. (5) Hành vi im lặng của `OPTIMIZE ... FINAL CLEANUP` khi chưa bật setting là quan sát một lần, chưa đối chiếu.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree bên trong: part, granule, mark, sparse index và merge]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Replication và phân tán: ReplicatedMergeTree, Keeper, bảng Distributed]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đường ghi: log-structured và nén|Đường ghi: log-structured và nén]]:** ← [[Database-Mastery/09-OLAP/OLAP-02-MergeTree-Ben-Trong-Part-Granule-Index|OLAP-02 MergeTree bên trong: part, granule, mark, sparse index và merge]] · [[Database-Mastery/10-Time-Series/TS-01-Ban-Chat-Du-Lieu-Time-Series-Va-Nen|TS-01 Bản chất dữ liệu time-series và nén]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
