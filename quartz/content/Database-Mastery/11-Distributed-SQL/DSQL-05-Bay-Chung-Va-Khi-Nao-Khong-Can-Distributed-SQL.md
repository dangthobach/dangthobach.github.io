---
type: guide
domain: database
status: active
created: 2026-12-23
updated: 2026-12-23
source_checked: 2026-12-23
difficulty: ⭐⭐⭐⭐
estimated-read: 40 min
tags: [database, database-mastery, distributed-sql, hotspot, clock-skew, online-schema-change, f1, sharding, citus, vitess, yugabytedb, aurora-dsql, decision-framework, learning]
aliases: [Distributed SQL pitfalls, khi nào không cần distributed SQL, online schema change F1, Citus vs CockroachDB, Vitess vs TiDB, Aurora DSQL, YugabyteDB]
---

# DSQL-05 — Những bẫy chung và khi nào không cần distributed SQL

> **Bài này dành cho ai?** Bạn đã đi qua bốn bài trước của track: [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]], [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]], [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region]], [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP]]. Bài này gom các bẫy **lặp lại ở mọi hệ** về một chỗ, giải thích một cơ chế còn thiếu (đổi schema trực tuyến), đặt distributed SQL cạnh các phương án rẻ hơn, và kết thúc bằng một khung quyết định.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], họ Distributed SQL.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Năm bẫy nào xuất hiện ở mọi hệ distributed SQL, và mỗi bẫy bắt nguồn từ quyết định kiến trúc nào?
> 2. Vì sao `CREATE INDEX` trên cluster nhiều node phải đi qua các trạng thái `delete-only` và `write-only`?
> 3. Sharding kiểu Citus hoặc Vitess cho gì và **không** cho gì so với distributed SQL khi giao dịch chạm nhiều shard?
> 4. Aurora DSQL và YugabyteDB đứng ở đâu so với ba hệ đã học?
> 5. Ba "khoản phí cố định" phải chấp nhận khi vào họ này là gì?
> 6. Chuỗi câu hỏi nào dẫn tới kết luận "ở lại PostgreSQL"?

> [!summary] TL;DR (8 dòng)
> 1. Năm bẫy chung: **hotspot** (do chia theo khoảng khoá), **giao dịch dài** (do intent/lock và GC theo tuổi), **độ trễ liên vùng** (do quorum), **lệch đồng hồ** (do lease và timestamp), **đổi schema** (do nhiều node giữ nhiều phiên bản schema).
> 2. Đổi schema trực tuyến theo giao thức **F1**: mỗi phần tử schema đi qua `absent → delete-only → write-only → public`; tại mọi thời điểm cluster chỉ có **hai phiên bản liền kề**, và hai phiên bản liền kề luôn tương thích.
> 3. **Sharding** (Citus, Vitess, tự làm) giữ nguyên engine quen thuộc ở mỗi shard, rẻ và nhanh khi giao dịch nằm gọn trong một shard; xuyên shard thì nguyên tử là tuỳ chọn và **cô lập không được bảo đảm**.
> 4. **YugabyteDB**: cùng họ với CockroachDB (HLC, Raft theo tablet), dùng lại tầng query của PostgreSQL. **Aurora DSQL**: serverless, **optimistic toàn phần**, không khoá chờ, xung đột lộ ra ở commit.
> 5. Ba khoản phí cố định: sàn độ trễ quorum, ứng dụng phải thử lại giao dịch, khoá chính không được đơn điệu.
> 6. Hỏi theo thứ tự: một máy có đủ không → giao dịch có gọn theo một khoá không → có chấp nhận ba khoản phí không. Dừng ở câu đầu tiên cho phép dừng.
> 7. Distributed SQL mua được: **RPO = 0 với failover tự động** và **ACID xuyên khoá bất kỳ ở quy mô nhiều máy**. Nếu không cần cả hai, bạn đang trả tiền cho thứ mình không dùng.
> 8. Không có hệ nào trong họ này nhanh hơn PostgreSQL một node cho một giao dịch đơn lẻ.

---

## 0. Ẩn dụ: mở chi nhánh

Một cửa hàng một quầy phục vụ nhanh nhất có thể: mọi thứ trong tầm tay. Mở thêm chi nhánh thì phục vụ được nhiều khách hơn và một chi nhánh cháy không làm sập cả doanh nghiệp. Nhưng từ đó mỗi quyết định chung cần **gọi điện xin đa số đồng ý**, sổ sách phải khớp giữa các nơi, và đổi mẫu hoá đơn phải làm từng bước để không có lúc hai chi nhánh dùng hai mẫu không đọc được của nhau.

Mở chi nhánh không làm *một* giao dịch nhanh hơn. Nó làm doanh nghiệp **lớn hơn và khó chết hơn**. Câu hỏi của bài này: bạn có đang cần lớn hơn và khó chết hơn tới mức đó không?

---

## 1. Các hệ được nhắc tới

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-23)
> - **CockroachDB** v26.4 (GA 2026-10-26), CockroachDB Software License. [C7][C8] **TiDB** dòng 8.5 (8.5.8, 2026-08-27), Apache 2.0. [T8][T9] **Spanner**: dịch vụ quản lý.
> - **YugabyteDB**: các dòng đang hỗ trợ trên trang phát hành gồm v2026.1 (STS), v2025.2 (LTS), v2025.1 (STS), v2024.2 (LTS); v2026.2 được ghi là LTS kế tiếp, dự kiến cuối 2026. [Y3] Kho mã có hai giấy phép: phần lõi database theo **Apache 2.0**, phần YugabyteDB Anywhere theo Polyform Free Trial 1.0.0. [Y2]
> - **Aurora DSQL**: dịch vụ serverless của AWS, hiện tương thích PostgreSQL 16. [A1]
> - **Citus**: tài liệu `stable` là bản 13.0. [CI1] **Vitess**: tài liệu `stable` là v24.0. [V1]

---

## 2. Cơ chế còn thiếu: đổi schema trực tuyến kiểu F1

### 2.1 Bài toán

Ở PostgreSQL, `ALTER TABLE` lấy một khoá trên bảng trong **một tiến trình quản lý khoá duy nhất**; mọi backend thấy schema mới cùng lúc ◇. Ở distributed SQL, tầng SQL là nhiều node không trạng thái, mỗi node **cache schema** và không thể bị buộc cập nhật cùng một tích tắc. Trong một khoảng thời gian luôn có node dùng schema cũ và node dùng schema mới, cùng ghi vào một kho key-value.

Bài báo F1 của Google nêu ví dụ hỏng kinh điển: node theo schema mới chèn hàng kèm entry của index mới; node theo schema cũ xoá hàng đó mà không biết có index; entry index còn lại **mồ côi**, và truy vấn chỉ đọc index trả kết quả sai vĩnh viễn. [F1]

### 2.2 Lời giải

![[Database-Mastery/assets/dbm-dsql-05-online-schema-change-f1.svg]]

Hai ý ghép lại [F1]:

1. **Tối đa hai phiên bản cùng lúc**, ép bằng *schema lease*: mỗi node giữ một lease (thường vài phút) trên schema và phải đọc lại schema để gia hạn; node không gia hạn được thì **tự dừng**. Các lệnh ghi mang hạn chót để không commit dưới một lease đã hết. Tiến trình đổi schema ghi tối đa **một** phiên bản mới mỗi chu kỳ lease.
2. **Trạng thái trung gian** sao cho hai phiên bản liền kề bất kỳ không phá dữ liệu của nhau:

| Trạng thái | Đọc qua phần tử | Thêm/sửa | Xoá |
|---|---|---|---|
| `absent` | Không | Không | Không |
| `delete-only` | Không | Không | Có |
| `write-only` | Không | Có | Có |
| `public` | Có | Có | Có |

Thêm index: `absent → delete-only → write-only → (backfill) → public`. Backfill chạy tại một snapshot, làm lại được và idempotent; hàng đã bị giao dịch người dùng sửa sau snapshot thì bỏ qua. Xoá index đi theo chiều ngược lại. Ràng buộc thì đi `absent → write-only → public`. [F1]

Một thay đổi không cần tổ chức lại dữ liệu mất cỡ **10 tới 20 phút** trong mô tả của bài báo, vì mỗi bước chờ một chu kỳ lease. [F1]

### 2.3 Các hệ hiện nay

- **TiDB** đặt tên các trạng thái DDL gần như nguyên văn: None, Delete Only, Write Only, Write Reorg, Public. *Metadata lock* (mặc định từ v6.5.0) giữ cho phiên bản metadata mà các giao dịch đang dùng không lệch quá **một** phiên bản so với mới nhất; mỗi lần DDL đổi trạng thái phải chờ các giao dịch dùng phiên bản cũ. DML không bao giờ bị chặn; DDL có thể bị giao dịch cũ chặn. [T15]
- **CockroachDB**: đổi schema chạy như job nền, chuyển schema theo các bước rời rạc trong khi phiên bản cũ vẫn được dùng, backfill ở nền. Trang tài liệu không gọi tên giao thức, nhưng nêu các giới hạn đáng nhớ: đổi schema nói chung **không nguyên tử trong giao dịch tường minh** (trừ vài lệnh như `CREATE TABLE`, `CREATE INDEX`); một lệnh đổi schema trong giao dịch nhiều lệnh có thể thất bại lúc `COMMIT` trong khi các lệnh khác đã thành công; khuyến nghị chạy từng thay đổi một ở production. [C17]
- **Spanner**: bài báo gốc mô tả đổi schema như một giao dịch được gán **timestamp tương lai** đăng ký ở pha prepare; đọc ghi có timestamp trước mốc đó chạy bình thường, sau mốc đó phải chờ. [S1]
- **Aurora DSQL**: phiên có catalog cache cũ nhận lỗi `OC001` (SQLSTATE `40001`) khi giao dịch không thể chuyển sang catalog mới; bất kỳ thao tác đổi catalog nào cũng có thể gây ra, kể cả `GRANT`. [A2]

---

## 3. Các phương án bên cạnh

### 3.1 Sharding: Citus, Vitess, tự làm

**Citus** là extension của PostgreSQL: một *coordinator* nhận truy vấn và định tuyến tới *worker*; bảng phân tán được băm theo *distribution column* thành các shard là **bảng PostgreSQL thường** trên worker; *reference table* được chép tới mọi worker và ghi bằng 2PC; các bảng phân tán theo cùng cột được *co-locate* để join tại chỗ; nhân bản dựa vào streaming replication của PostgreSQL. Từ Citus 12.0 có *schema-based sharding* (mỗi tenant một schema). [CI1]

**Vitess** đặt VTGate trước các shard MySQL. Ba chế độ giao dịch [V1]:

| Chế độ | Ghi xuyên shard | Bảo đảm |
|---|---|---|
| `SINGLE` | Bị từ chối | Mọi giao dịch nằm trong một shard |
| `MULTI` (mặc định) | Được, commit lần lượt từng shard | **Không nguyên tử**: một shard commit lỗi sau khi shard khác đã commit thì không cuốn lui được |
| `TWOPC` | Được | Nguyên tử; **cô lập không được bảo đảm** (client khác có thể thấy commit dở); chậm hơn `MULTI` cỡ một bậc độ lớn; tài liệu nói đa số người dùng không dùng |

So sánh cốt lõi:

| | Sharding (Citus, Vitess) | Distributed SQL |
|---|---|---|
| Engine ở mỗi node | PostgreSQL / MySQL nguyên bản: đủ tính năng, công cụ, kinh nghiệm vận hành | Engine riêng, tương thích ở mức giao thức và cú pháp |
| Giao dịch trong một shard | Nhanh như một node | Vẫn trả một vòng quorum |
| Giao dịch xuyên shard | Nguyên tử tuỳ chế độ; không có snapshot nhất quán chung ◇ | ACID đầy đủ, snapshot tại một timestamp |
| Chọn khoá phân vùng | **Bạn** chọn, và mô hình dữ liệu phải theo nó | Hệ thống tự cắt range; bạn chỉ cần tránh khoá đơn điệu |
| Failover | Theo cơ chế replication của engine (thường bất đồng bộ hoặc bán đồng bộ) ◇ | Trong giao thức đồng thuận, RPO = 0 |
| Cân bằng lại dữ liệu | Thao tác vận hành có chủ đích | Tự động, liên tục |

Kết luận thực dụng: nếu gần như mọi giao dịch gọn trong một tenant hoặc một người dùng, sharding cho **độ trễ tốt hơn** và giữ nguyên PostgreSQL. Distributed SQL thắng khi giao dịch **không** có khoá phân vùng tự nhiên.

### 3.2 YugabyteDB

Cùng họ kiến trúc với CockroachDB: mỗi node có HLC là cặp (vật lý, logic), trao đổi và đẩy lên qua mỗi RPC; MVCC với timestamp nối sau key trong RocksDB; ghi chưa commit lưu thành *provisional record* ở cấu trúc riêng; cập nhật được xác nhận khi nhân bản tới đa số theo Raft. Tài liệu nói thẳng việc giải quyết xung đột **phụ thuộc độ lệch đồng hồ tối đa** của cluster. [Y1] Khác biệt lớn nhất ở tầng trên: YSQL **dùng lại tầng query của PostgreSQL**, thiết kế dựa trên Spanner. [Y2]

Hệ quả: mọi điều ở DSQL-03 về uncertainty do đồng hồ và về sàn quorum áp dụng tương tự; khác là mức tương thích PostgreSQL (extension, cú pháp, hành vi) cao hơn vì dùng chính mã của PostgreSQL ở tầng query.

### 3.3 Aurora DSQL

- Serverless, active-active; các thành phần tách rời: relay và kết nối, compute, transaction log + concurrency control + isolation, storage; mỗi thành phần dự phòng trên ba Availability Zone. [A1]
- Cluster nhiều vùng: hai vùng peer cùng đọc-ghi trên một database logic với nhất quán mạnh, cộng một **witness region**. [A1]
- **Optimistic concurrency control toàn phần**: không khoá, không deadlock; xung đột được phân xử lúc commit. Hai giao dịch sửa cùng một hàng: bên commit trước thắng, bên sau nhận `OC000` (SQLSTATE `40001`). [A2]
- `SELECT … FOR UPDATE` **không khoá**: nó được phân xử như thể giao dịch có ghi các hàng đã chọn. [A2]
- Snapshot isolation; với giao dịch tường minh, snapshot lấy lúc `BEGIN` (khác PostgreSQL `REPEATABLE READ` lấy ở lệnh đầu tiên cần snapshot). [A1][A2]
- Tài liệu yêu cầu ứng dụng có logic thử lại, ưu tiên giao dịch idempotent, và tránh dồn cập nhật vào một key hoặc một khoảng key nhỏ. [A2]

Đặt cạnh ba hệ đã học: Aurora DSQL đi tới cùng của trục "lạc quan". Giao dịch chậm không chặn ai, đổi lại **mọi** tranh chấp đều thành thử lại, kể cả những chỗ pessimistic chỉ cần chờ vài mili-giây.

### 3.4 Bảng tổng hợp

| | Nguồn timestamp | Kiểm soát tranh chấp mặc định | Mức cô lập mặc định | Giấy phép / hình thức |
|---|---|---|---|---|
| Spanner | TrueTime | Khoá bi quan, wound-wait | Serializable (external consistency) | Dịch vụ quản lý |
| CockroachDB | HLC + max-offset | Intent + hàng đợi khoá; refresh | Serializable | CockroachDB Software License |
| TiDB | TSO tập trung | Pessimistic (Percolator bên dưới) | Snapshot isolation (tên `REPEATABLE READ`) | Apache 2.0 |
| YugabyteDB | HLC | Phụ thuộc độ lệch đồng hồ | (không kiểm chứng trong đợt này) | Lõi Apache 2.0 |
| Aurora DSQL | (không công bố trong trang đã đọc) | Optimistic toàn phần | Snapshot isolation | Dịch vụ quản lý |

Nguồn: [S1][S7] · [C3][C10] · [T4][T12][T18] · [Y1][Y2] · [A1][A2].

---

## 4. Khung quyết định

![[Database-Mastery/assets/dbm-dsql-05-khung-quyet-dinh.svg]]

### 4.1 Ba khoản phí cố định

1. **Sàn độ trễ quorum.** Mỗi commit chờ đa số replica của range chậm nhất (DSQL-01 mục 6). Không cấu hình nào bỏ được.
2. **Ứng dụng phải thử lại.** `40001` ở CockroachDB `SERIALIZABLE` [C12], lỗi ở `COMMIT` với TiDB [T5], giao dịch bị wound-wait huỷ ở Spanner [S1], `OC000` ở Aurora DSQL [A2]. Tần suất khác nhau, nhưng **không hệ nào bằng 0**.
3. **Khoá chính không đơn điệu.** Do chia theo khoảng khoá; mọi hệ đều có trang tài liệu riêng về chuyện này. [S5][T13][A2]

### 4.2 Thứ mua được

- **RPO = 0 với failover trong giao thức**: mất một node, một zone (hoặc một vùng nếu cấu hình) mà không mất ghi đã xác nhận và không cần người quyết định ai lên thay.
- **ACID xuyên khoá bất kỳ ở quy mô nhiều máy**, với snapshot nhất quán tại một timestamp.
- **Co giãn và cân bằng dữ liệu tự động.**

Nếu yêu cầu của bạn không chứa ít nhất một trong hai mục đầu ở mức **bắt buộc**, các phương án ở ô 1 và ô 2 của hình rẻ hơn cả về độ trễ lẫn công vận hành.

### 4.3 Các tín hiệu "chưa cần"

- Dữ liệu vài trăm GB tới vài TB, ghi vài nghìn giao dịch mỗi giây: vẫn trong tầm một PostgreSQL primary cấu hình tốt ◇ (ước lượng kinh nghiệm, phụ thuộc mạnh vào tải; không có nguồn dẫn).
- Chấp nhận mất vài giây dữ liệu hoặc vài chục giây gián đoạn khi failover.
- Nút cổ chai là **đọc**: replica đọc và cache giải quyết trước.
- Nút cổ chai là một bảng log/sự kiện chỉ nối đuôi: partition theo thời gian, hoặc đưa sang một họ database khác (xem [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]).
- Đội chưa có kinh nghiệm vận hành LSM, Raft và chưa có vòng thử lại giao dịch trong code.

---

## 5. Những vấn đề hóc búa

### 5.1 Hotspot: cùng một gốc, năm tên gọi

- **Hiện tượng.** Thêm node mà thông lượng ghi không tăng; một node nóng.
- **Nguyên nhân.** Chia theo khoảng khoá + khoá tăng dần ⇒ mọi ghi vào range cuối (DSQL-01 mục 2.2).
- **Cách từng hệ đối phó.**

| Hệ | Công cụ | Nguồn |
|---|---|---|
| Spanner | Băm vào đầu khoá, đổi thứ tự cột, UUID v4, đảo bit giá trị tuần tự; tách theo tải | [S5] |
| TiDB | `AUTO_RANDOM`, `SHARD_ROW_ID_BITS`, `PRE_SPLIT_REGIONS` | [T13][T14] |
| CockroachDB | Tách theo tải; khoá ngẫu nhiên hoặc index băm ◇ (tôi không mở trang tương ứng trong đợt này) | — |
| Aurora DSQL | Khuyên dùng khoá chính ngẫu nhiên, tránh dồn cập nhật vào một key | [A2] |

- **Giới hạn chung.** Rải ghi = mất tính cục bộ theo thứ tự chèn. Index phụ trên cột thời gian vẫn nóng dù khoá chính đã rải (DSQL-04 mục 7.4).
- **Đo.** Phân bố CPU và số lệnh ghi theo node; bản đồ nhiệt theo khoảng key (Key Visualizer của TiDB [T13]).
- **Xử lý.** Quyết định khoá chính **trước khi có dữ liệu**; đổi khoá chính về sau là viết lại cả bảng.

### 5.2 Giao dịch dài: ba thứ cùng hỏng

- **Hiện tượng.** Một job lô chạy một giao dịch lớn; trong lúc đó độ trễ đọc tăng, DDL treo, và job kết thúc bằng lỗi thử lại.
- **Nguyên nhân.** (a) Giá trị tạm (intent, lock) là chướng ngại cho mọi người đọc và người ghi gặp nó. (b) GC theo tuổi: phiên bản cũ hoặc bị giữ lại (TiDB từ v6.1 tính giao dịch đang chạy vào safe point [T17]) hoặc snapshot của giao dịch bị dọn mất. (c) Giao dịch càng dài càng dễ bị đẩy timestamp và càng khó refresh (CockroachDB: `RETRY_COMMIT_DEADLINE_EXCEEDED` [C12]); TiDB giới hạn giao dịch pessimistic 1 giờ theo mặc định [T12]; ở Spanner giao dịch prepared lâu ghim safe time của replica. [S1] (d) DDL chờ giao dịch dùng schema cũ. [T15]
- **Giới hạn.** Không hệ nào trong họ thiết kế cho giao dịch tương tác kéo dài nhiều phút.
- **Xử lý.** Chia lô theo khoảng khoá chính, mỗi lô một giao dịch, mỗi lô idempotent; đọc phân tích ở timestamp quá khứ hoặc trên replica cột; timeout cho phiên nhàn rỗi.

### 5.3 Độ trễ liên vùng: bạn đang trả cho quorum nào?

- **Hiện tượng.** "Multi-region" trên slide; trên thực tế ghi mất hàng chục tới hàng trăm mili-giây.
- **Nguyên nhân.** Muốn sống sót khi mất một vùng thì quorum phải vươn ra ngoài một vùng (CockroachDB: 2+2+1, cộng ít nhất một khứ hồi tới vùng gần nhất [C11]). Đọc mới nhất từ vùng xa leader cũng tốn một khứ hồi (Spanner: ví dụ ~100 ms [S4]). TiDB còn thêm khứ hồi tới PD leader cho timestamp. [T7]
- **Hệ thống làm gì.** Đặt leader gần nơi ghi; replica không bỏ phiếu để đọc gần; đọc ở quá khứ gần (stale/follower read); bảng "global" đọc nhanh mọi nơi, ghi chậm. [C14][C16][S4][S6]
- **Giới hạn.** Vật lý. Hai vùng cách nhau 60 ms khứ hồi thì ghi bền ở cả hai không thể dưới 60 ms.
- **Xử lý.** Viết ra giấy cho từng bảng: ai ghi, ở đâu; ai đọc, cần mới tới mức nào; mất gì thì phải sống. Ba câu trả lời đó quyết định vị trí replica; đừng để mặc định quyết định thay.

### 5.4 Lệch đồng hồ: lỗi hiếm, hậu quả không hiếm

- **Hiện tượng.** Node tự tắt hàng loạt sau một sự cố NTP; hoặc tệ hơn, không có gì xảy ra nhưng một kiểm thử nhất quán phát hiện đọc cũ.
- **Nguyên nhân.** Lease đọc và (với hệ dùng HLC) cửa sổ bất định đều dựa trên giả định về độ lệch tối đa. [C9][Y1] Spanner dựa vào TrueTime có cận đo được. [S1] TiDB không dựa vào đồng hồ các node dữ liệu cho thứ tự giao dịch vì timestamp đến từ TSO [T4], nhưng PD vẫn dùng thời gian vật lý cho phần cao của TSO.
- **Hệ thống làm gì.** CockroachDB: node tự tắt khi lệch quá 80% max-offset so với đa số. [C9]
- **Giới hạn.** VM bị treo rồi chạy tiếp có thể hoạt động với đồng hồ cũ trong chốc lát trước khi cơ chế phát hiện kịp. [C9]
- **Xử lý.** Một nguồn giờ thống nhất; cảnh báo độ lệch như cảnh báo an toàn dữ liệu; kiểm tra chính sách smear giây nhuận của nhà cung cấp. [C9]

### 5.5 Đổi schema: chậm theo thiết kế, và không hoàn toàn nguyên tử

- **Hiện tượng.** `ADD COLUMN` mất hàng phút trên bảng rỗng; migration gói nhiều DDL trong một giao dịch commit một nửa; một phiên mở từ sáng làm DDL treo cả ngày.
- **Nguyên nhân.** Mục 2: mỗi bước chờ mọi node chuyển phiên bản; backfill là job nền; DDL không cùng ngữ nghĩa giao dịch với DML. [F1][C17][T15]
- **Giới hạn.** CockroachDB: lệnh đổi schema trong giao dịch nhiều lệnh có thể lỗi lúc `COMMIT` khi các lệnh khác đã thành công. [C17] TiDB: giao dịch bắt đầu trước một DDL đổi dữ liệu có thể lỗi `8028`. [T15] Aurora DSQL: `OC001`. [A2]
- **Xử lý.** Mỗi migration một DDL, chạy ngoài giao dịch nghiệp vụ; công cụ migration không được giả định "DDL transactional" như PostgreSQL; theo dõi job đổi schema như một job dài; code ứng dụng phải chạy đúng với **cả hai** phiên bản schema liền kề (quy tắc expand → migrate → contract).

### 5.6 Xuyên shard trong sharding: đọc thấy trạng thái chưa từng tồn tại

- **Hiện tượng.** Chuyển tiền giữa hai tài khoản ở hai shard; báo cáo tổng số dư chạy đúng lúc đó ra con số thiếu hoặc thừa.
- **Nguyên nhân.** 2PC bảo đảm *cuối cùng* cả hai shard cùng commit, không bảo đảm người đọc thấy cả hai **cùng lúc**. Vitess ghi rõ: ở `TWOPC`, client khác vẫn có thể thấy commit dở; ở `MULTI` thì ngay cả nguyên tử cũng không được bảo đảm. [V1] Không có timestamp chung để đọc snapshot xuyên shard ◇.
- **Giới hạn.** Đây là ranh giới thật giữa sharding và distributed SQL, không phải chi tiết cài đặt.
- **Xử lý.** Thiết kế để bất biến nằm trong một shard (co-location theo tenant [CI1]); phép tổng hợp xuyên shard coi là xấp xỉ, hoặc tính từ một dòng sự kiện có thứ tự.

### 5.7 "Tương thích PostgreSQL" không phải "là PostgreSQL"

- **Hiện tượng.** ORM và công cụ chạy được; hiệu năng và hành vi khoá thì lạ: `SELECT FOR UPDATE` không chặn ai (Aurora DSQL [A2]), khoá `FOR UPDATE` có thể mất khi lease chuyển (CockroachDB `SERIALIZABLE` [C3]), gap lock không tồn tại (TiDB với ứng dụng MySQL [T12]).
- **Nguyên nhân.** Giao thức wire và cú pháp là lớp vỏ; ngữ nghĩa khoá và cô lập đến từ tầng giao dịch phân tán bên dưới.
- **Xử lý.** Trước khi chuyển, liệt kê mọi chỗ code **dựa vào khoá để đúng** (hàng đợi bằng `SKIP LOCKED`, advisory lock, chèn có điều kiện dưới gap lock…) và kiểm từng chỗ trên hệ đích bằng test đồng thời, không bằng đọc tài liệu.

---

## 6. Lab tự chạy

> [!warning] Chưa chạy
> Không lab nào trong bài này được chạy: sandbox không tải được binary của CockroachDB, TiDB hay YugabyteDB, và Spanner, Aurora DSQL là dịch vụ đám mây. Các thí nghiệm dưới đây là **thiết kế đề xuất**; kết quả nêu ra là kỳ vọng theo tài liệu.

1. **Đo ba khoản phí trên chính tải của bạn.** Lấy 3 giao dịch tiêu biểu nhất của ứng dụng. Chạy trên PostgreSQL một node và trên một cụm distributed SQL 3 node ở 3 zone. Ghi lại: p50/p99 mỗi giao dịch, tỷ lệ giao dịch phải thử lại ở 1, 16, 64 client đồng thời, và phân bố ghi theo node. Kỳ vọng: p50 cao hơn ở cụm phân tán; tỷ lệ thử lại tăng theo số client nếu các giao dịch chạm hàng chung.
2. **Thấy trạng thái schema trung gian.** Trên TiDB: mở một phiên `BEGIN; SELECT * FROM t;` rồi chạy `ALTER TABLE t ADD INDEX …` ở phiên khác và xem `mysql.tidb_mdl_view`. [T15] Trên CockroachDB: `CREATE INDEX` trên bảng lớn và theo dõi job tương ứng tiến dần. [C17]
3. **Thấy đọc xuyên shard không cô lập.** Trên Vitess hai shard với `transaction_mode = 'twopc'`: vòng lặp chuyển một đơn vị giữa hai hàng ở hai shard; phiên khác liên tục `SELECT SUM`. Kỳ vọng: thỉnh thoảng tổng lệch. [V1] Lặp lại trên một hệ distributed SQL: tổng không bao giờ lệch.
4. **Thấy OCC.** Trên Aurora DSQL: hai phiên cùng `SELECT … FOR UPDATE` một hàng. Kỳ vọng: **không phiên nào chờ**; phiên commit sau nhận `OC000`. [A2]

---

## 7. Hiểu lầm thường gặp

> [!question]- "Distributed SQL là bước tiến hoá tự nhiên của PostgreSQL khi dữ liệu lớn lên?"
> Nó là một điểm đánh đổi khác, không phải phiên bản tốt hơn. Bạn đổi độ trễ từng giao dịch và sự đơn giản lấy khả năng co giãn ghi và RPO = 0.

> [!question]- "Sharding là distributed SQL tự làm?"
> Sharding chia dữ liệu. Nó không tự cho bạn snapshot nhất quán xuyên shard hay đồng thuận trong giao thức. [V1]

> [!question]- "Đổi schema trực tuyến nghĩa là tức thời?"
> "Trực tuyến" nghĩa là không chặn đọc ghi. Nó thường **chậm hơn** `ALTER TABLE` của một node vì phải chờ từng bước lan ra mọi node. [F1]

> [!question]- "Optimistic thì không cần nghĩ về khoá?"
> Bạn đổi "nghĩ về khoá" lấy "nghĩ về thử lại". Tải có điểm nóng (bộ đếm, hàng tổng) dưới OCC có thể gần như không tiến được. [A2]

> [!question]- "Multi-region nghĩa là ghi nhanh ở mọi vùng?"
> Ghi bền ở nhiều vùng bị chặn dưới bởi khứ hồi giữa các vùng trong quorum. Thứ có thể nhanh ở mọi vùng là **đọc**, nếu chấp nhận hơi cũ hoặc bảng thuộc loại ghi chậm. [C11][C16][S4]

> [!question]- "Chọn hệ nào cũng được vì cùng kiến trúc?"
> Cùng khung, khác ở nguồn timestamp, kiểu kiểm soát tranh chấp và mức cô lập mặc định (bảng 3.4). Ba khác biệt đó quyết định loại lỗi ứng dụng phải xử lý.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Vì sao trạng thái `delete-only` phải đứng trước `write-only` khi thêm index?
> Nếu nhảy từ `absent` sang `write-only`, node mới tạo entry index trong khi node cũ (đang ở `absent`) xoá hàng mà không xoá entry: mồ côi. Với `delete-only` chen giữa, khi có node bắt đầu tạo entry thì mọi node còn lại ít nhất đã biết xoá entry.

> [!question]- Câu 2. Hệ thống đặt hàng: mỗi giao dịch chạm một đơn, các dòng của đơn, và trừ tồn kho của vài sản phẩm dùng chung cho mọi khách. Sharding theo `customer_id` có ổn không?
> Đơn và dòng đơn gọn theo `customer_id`, nhưng tồn kho thì không: mỗi giao dịch thành xuyên shard. Hoặc tách tồn kho ra cơ chế khác (giữ chỗ, đối soát), hoặc đây là trường hợp trả lời "không" ở câu 2 của khung quyết định.

> [!question]- Câu 3. Ba vùng, khứ hồi A–B 20 ms, A–C 90 ms, B–C 80 ms. Leader ở A, 5 voter rải 2 (A) + 2 (B) + 1 (C). Mất vùng B. Sàn ghi mới?
> Còn 3 voter: 2 ở A và 1 ở C. Quorum vẫn là 3/5, nên cần cả voter ở C: sàn ≈ 90 ms cho tới khi hệ thống bổ sung voter thay thế.

> [!question]- Câu 4. Ứng dụng dùng `SELECT … FOR UPDATE SKIP LOCKED` làm hàng đợi công việc. Điều gì cần kiểm khi chuyển sang một hệ OCC?
> `FOR UPDATE` không còn khoá nên `SKIP LOCKED` không có gì để bỏ qua: nhiều worker cùng lấy một việc và chỉ một commit được, số còn lại thử lại. Cần thiết kế lại (chia việc theo khoảng khoá cho từng worker, hoặc dùng hàng đợi chuyên dụng).

> [!question]- Câu 5. Nêu một yêu cầu nghiệp vụ mà sharding không đáp ứng được còn distributed SQL thì có.
> Đọc một snapshot nhất quán trên dữ liệu của nhiều tenant tại cùng một thời điểm (ví dụ đối soát tổng số dư toàn hệ thống trong khi vẫn đang có chuyển khoản xuyên tenant).

> [!question]- Câu 6. Vì sao "p50 ghi thấp hơn PostgreSQL một node" không phải mục tiêu hợp lý khi chọn distributed SQL?
> PostgreSQL một node không có standby đồng bộ chỉ chờ một `fsync` cục bộ. Distributed SQL chờ `fsync` trên đa số replica cộng khứ hồi mạng. Sàn của nó cao hơn theo cấu trúc.

---

## 9. Checklist trước khi quyết định

- [ ] Có số liệu cho câu 1: thông lượng ghi đỉnh, dung lượng sau 3 năm, RPO và RTO **bắt buộc** (không phải mong muốn).
- [ ] Có số liệu cho câu 2: tỷ lệ giao dịch gọn trong một khoá phân vùng ứng viên.
- [ ] Đã đo ba khoản phí trên tải thật (lab 1).
- [ ] Đã liệt kê mọi chỗ code dựa vào ngữ nghĩa khoá của PostgreSQL/MySQL.
- [ ] Vòng thử lại giao dịch đã có và đã được kiểm bằng lỗi ép.
- [ ] Quy trình migration schema tương thích với DDL không transactional và chạy chậm.
- [ ] Biết giấy phép và điều kiện của bản định dùng (telemetry, giới hạn theo doanh thu, tính năng theo edition).
- [ ] Có phương án quay lui: dữ liệu xuất được về PostgreSQL/MySQL bằng công cụ chuẩn.

---

## 🔗 Chuỗi tri thức liên quan

- Hub và bản đồ: [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/00-Ban-Do/L0-01-Ban-Do-Cac-Ho-Database]]
- Cả track: [[Database-Mastery/11-Distributed-SQL/DSQL-01-Distributed-SQL-Kien-Truc-Chung]] → [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]] → [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region]] → [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP]] → bài này.

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định trong bài | Nguồn |
|---|---|
| Ví dụ entry index mồ côi; tối đa hai phiên bản; schema lease và node tự dừng; bốn trạng thái; thứ tự thêm/xoá index; backfill; ràng buộc; 10–20 phút | F1 |
| Trạng thái DDL của TiDB; metadata lock; lỗi 8028; `mysql.tidb_mdl_view` | T15 |
| Đổi schema của CockroachDB là job nền; giới hạn về tính nguyên tử trong giao dịch; khuyến nghị một thay đổi mỗi lần | C17 |
| Đổi schema của Spanner bằng timestamp tương lai; wound-wait; safe time bị ghim bởi giao dịch prepared | S1 |
| Citus: coordinator/worker, shard là bảng PostgreSQL, reference table + 2PC, co-location, streaming replication, schema-based sharding từ 12.0, bản tài liệu 13.0 | CI1 |
| Vitess: ba chế độ giao dịch và bảo đảm của từng chế độ; mặc định `MULTI`; `TWOPC` không cô lập, chậm hơn cỡ một bậc; tài liệu v24.0 | V1 |
| YugabyteDB: HLC, MVCC, provisional record, Raft, phụ thuộc độ lệch đồng hồ | Y1 |
| YugabyteDB: giấy phép kép, dùng lại tầng query PostgreSQL, dựa trên thiết kế Spanner | Y2 |
| YugabyteDB: các dòng phát hành đang hỗ trợ | Y3 |
| Aurora DSQL: serverless, active-active, các thành phần, ba AZ, peer + witness region, snapshot isolation, tương thích PostgreSQL 16 | A1 |
| Aurora DSQL: OCC, `OC000`/`OC001`, `FOR UPDATE` không khoá, thời điểm lấy snapshot, khuyến nghị thử lại và tránh key nóng | A2 |
| Các khẳng định về CockroachDB, TiDB, Spanner được nhắc lại | Mã nguồn C*, T*, S* như ở DSQL-01 tới DSQL-04 |
| ◇ `ALTER TABLE` của PostgreSQL và khoá bảng; sharding không có snapshot chung xuyên shard; failover của sharding theo replication của engine; ước lượng "tầm một PostgreSQL"; hash-sharded index của CockroachDB | Kiến thức nền, **chưa đối chiếu nguồn trong đợt này** |

### Danh mục nguồn

- **F1** — Rae và cộng sự, *Online, Asynchronous Schema Change in F1*, VLDB 2013: https://static.googleusercontent.com/media/research.google.com/en//pubs/archive/41376.pdf
- **A1** — *What is Amazon Aurora DSQL?*: https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html
- **A2** — *Concurrency control in Aurora DSQL*: https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-concurrency-control.html
- **Y1** — YugabyteDB docs, *Transactions overview*: https://docs.yugabyte.com/stable/architecture/transactions/transactions-overview/
- **Y2** — README của `yugabyte/yugabyte-db`: https://raw.githubusercontent.com/yugabyte/yugabyte-db/master/README.md
- **Y3** — YugabyteDB *Releases*: https://docs.yugabyte.com/stable/releases/
- **CI1** — Citus docs, *Concepts*: https://docs.citusdata.com/en/stable/get_started/concepts.html
- **V1** — Vitess docs, *Shard Isolation and Atomicity Model*: https://vitess.io/docs/user-guides/configuration-advanced/shard-isolation-atomicity
- **C3** *Transaction Layer* · **C7** *Releases* · **C8** *Licensing FAQs* · **C9** *Production Checklist* · **C10** *Living without atomic clocks* · **C11** *Survival Goals* · **C12** *Transaction Retry Error Reference* · **C14** *Follower Reads* · **C16** *Table Localities*: URL đầy đủ ở [[Database-Mastery/11-Distributed-SQL/DSQL-03-CockroachDB-HLC-Retry-Va-Multi-Region]]
- **C17** — CockroachDB docs, *Online Schema Changes*: https://docs.cockroachlabs.com/docs/stable/online-schema-changes
- **T4**, **T5**, **T7**, **T8**, **T9**, **T12**, **T13**, **T14**, **T15**, **T17**, **T18**: URL đầy đủ ở [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP]]
- **S1**, **S4**, **S5**, **S6**, **S7**: URL đầy đủ ở [[Database-Mastery/11-Distributed-SQL/DSQL-02-Spanner-TrueTime-Va-External-Consistency]]

> Lưu ý trung thực: (1) Không lab nào được chạy. (2) Khung quyết định ở mục 4 là **quan điểm tổng hợp của người viết** từ các cơ chế đã dẫn, không phải khuyến nghị của nhà cung cấp nào; các ngưỡng định lượng ở mục 4.3 là ước lượng kinh nghiệm đánh dấu ◇. (3) Trang Citus đã đọc không bàn về tính cô lập xuyên shard; nhận định "không có snapshot chung" cho Citus là kiến thức nền, chỉ phần Vitess có nguồn trực tiếp. (4) Trang CockroachDB về đổi schema không nhắc tên F1 hay các trạng thái delete-only/write-only; việc CockroachDB đi theo giao thức họ F1 là kiến thức nền, bài chỉ khẳng định những gì trang đó viết. (5) Với YugabyteDB tôi không mở trang về mức cô lập và về cấu hình độ lệch đồng hồ nên bảng 3.4 để trống ô đó. (6) Với Aurora DSQL tôi không kiểm chứng ngày GA, các hạn mức giao dịch, hay cơ chế thời gian bên dưới; bài không nêu. (7) Đáp án câu 3 phần tự kiểm tra giả định leader vẫn ở A và hệ thống chưa kịp bổ sung voter; thời gian bổ sung phụ thuộc cấu hình.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|DSQL-04 TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/11-Distributed-SQL/DSQL-04-TiDB-TSO-Percolator-Va-HTAP|DSQL-04 TiDB: TSO, giao dịch kiểu Percolator và HTAP qua Raft learner]] · [[Database-Mastery/05-Key-Value/KV-04-Redis-Replication-Sentinel-Cluster|KV-04 Redis: replication, Sentinel và Cluster]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
