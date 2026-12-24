---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, rocksdb, lsm, storage-engine, decision, trade-off]
aliases: [BPMP Vì sao RocksDB]
series: BPMP-Platform
order: 6
---

# 06 — Vì sao RocksDB

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/05-Raft-Journal-Va-Do-Ben|05]]. Bài kế: [[BPMP-Platform/07-RocksDB-Mo-Hinh-Luu-Tru|07]]. Nền tảng LSM: [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall]].

## Câu hỏi mở đầu

State machine của một engine quy trình nhận hàng nghìn batch nhỏ mỗi giây, mỗi batch chạm khoảng chục khóa rải trên nhiều "bảng", phần lớn là khóa **mới** chưa từng tồn tại. Cấu trúc lưu trữ nào trả ít chi phí nhất cho đúng hình dạng tải đó, và vẫn cho phép chụp ảnh nhất quán toàn bộ để gửi cho một node mới?

## TL;DR

- Chọn storage engine bắt đầu từ **hình dạng tải**, không từ tên sản phẩm. Tải của state machine là: ghi nhiều, khóa tăng dần theo tiền tố, kiểm "khóa chưa tồn tại" rất thường xuyên, quét theo tiền tố, cần batch nguyên tử xuyên nhiều không gian khóa, cần snapshot rẻ.
- LSM-tree đáp ứng cả sáu điểm; RocksDB là hiện thực LSM nhúng trưởng thành nhất có đủ: column family, `WriteBatch` nguyên tử, checkpoint hard link, bloom filter, chế độ khôi phục WAL chọn được.
- RocksDB **không** được dùng cho Raft log nữa: log là tệp nối đuôi, LSM trả chi phí thừa ở đó.
- Cái giá của LSM là compaction, write stall và ngân sách bộ nhớ; mỗi thứ có metric và trần đi kèm.

## 1. Yêu cầu lưu trữ của state machine

| # | Yêu cầu | Đến từ đâu |
|---|---|---|
| R1 | Một batch chạm nhiều "bảng" phải nguyên tử | Event + version stream + idempotency + audit + outbox + timer của một lệnh |
| R2 | Ghi nhiều hơn đọc; ghi phải tuần tự trên đĩa | Mỗi lệnh sinh event mới; event không bao giờ sửa |
| R3 | Kiểm "khóa chưa tồn tại" rẻ | Precondition `Missing` trên event, dedup, idempotency, audit ở **mọi** apply |
| R4 | Quét có thứ tự theo tiền tố | Event của một instance theo sequence; timer theo thời hạn; outbox theo số thứ tự |
| R5 | Chụp ảnh nhất quán toàn bộ mà không dừng ghi | Snapshot Raft cho node mới, backup |
| R6 | Nhúng trong tiến trình, không qua mạng | Apply nằm trên đường nóng; không chấp nhận một chặng RPC |
| R7 | Khôi phục sau crash cho tiền tố nhất quán | State được bù bằng replay log từ `last_applied` |
| R8 | Xoá theo khoảng và theo vòng đời | Retention, prune instance đã lưu trữ |
| R9 | Tự đo được | Nguyên tắc "không giám sát được coi như chưa chạy" |

## 2. Hai họ cấu trúc: B-tree và LSM

```mermaid
flowchart TB
    subgraph BT["B-tree: cập nhật tại chỗ"]
        b1["Ghi: tìm trang lá, sửa trang, có thể tách trang"]
        b2["Mỗi khóa mới rải rác = một trang ngẫu nhiên bị bẩn"]
        b3["Đọc: một đường từ gốc tới lá"]
    end
    subgraph LS["LSM: ghi nối đuôi, gộp sau"]
        l1["Ghi: WAL + memtable trong RAM"]
        l2["Memtable đầy: flush thành SST bất biến ở L0"]
        l3["Compaction nền gộp SST xuống tầng dưới"]
        l4["Đọc: memtable, rồi L0, rồi từng tầng; bloom filter bỏ qua SST không chứa khóa"]
    end
```

| Tiêu chí | B-tree | LSM |
|---|---|---|
| Chi phí một lần ghi | I/O ngẫu nhiên theo trang | Ghi tuần tự vào WAL; phần còn lại trả sau ở nền |
| Khuếch đại ghi | Thấp với khóa đơn điệu, cao với khóa rải | Cao hơn về tổng byte (mỗi byte được viết lại qua các tầng), nhưng toàn bộ là tuần tự |
| Đọc điểm khóa **có** | Một đường đi | Có thể chạm nhiều tầng |
| Đọc điểm khóa **không có** | Vẫn phải đi tới lá | Bloom filter trả lời từ khối filter, không đọc khối dữ liệu |
| Quét khoảng | Rất tốt | Tốt; phải trộn nhiều nguồn |
| Xoá | Tại chỗ | Tombstone, dọn khi compaction |
| Snapshot nhất quán | Copy-on-write hoặc khoá | Tệp SST bất biến → hard link |

Chi tiết cơ chế ở [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall]] và so sánh tổng quát ở [[Performance-System-Programming/01-Database-Internals/03-BTree-vs-LSM]].

Hai dòng quyết định với BPMP là **R3** và **R5**. Precondition `Missing` nghĩa là phần lớn phép đọc của apply là đọc một khóa *không tồn tại*; với B-tree mỗi phép đó là một lần đi tới lá, với LSM có bloom filter nó là một phép kiểm trong bộ nhớ. Và vì SST bất biến, chụp ảnh toàn bộ state là tạo hard link chứ không sao chép dữ liệu.

## 3. Ánh xạ yêu cầu → tính năng RocksDB

| Yêu cầu | Tính năng dùng | Cách BPMP dùng |
|---|---|---|
| R1 | `WriteBatch` nguyên tử xuyên column family | Một batch cho cả lô entry của một lần apply, kèm `last_applied` |
| R2 | WAL + memtable | Ghi `set_sync(false)`; độ bền thuộc Raft log |
| R3 | Bloom filter whole-key | 10 bit mỗi khóa cho các family tra điểm; ≈ 1 % dương tính giả, 1,25 byte mỗi khóa |
| R4 | Khóa có thứ tự byte, iterator | Khóa ghép `tenant ‖ instance ‖ be64(sequence)` |
| R5 | `Checkpoint` | Snapshot Raft và backup |
| R6 | Thư viện nhúng | Đọc không copy qua ranh giới tiến trình |
| R7 | Chế độ khôi phục WAL chọn được | `PointInTime`: cắt ở bản ghi rách đầu tiên |
| R8 | Xoá theo khóa, compaction | Batch retention là loại batch duy nhất được xoá bản ghi append-only |
| R9 | Property theo column family, ticker, histogram | Probe lúc scrape: memtable, L0, nợ compaction, block cache, bloom |

## 4. Các phương án khác và lý do loại

| Phương án | Điểm mạnh | Lý do không chọn cho state machine |
|---|---|---|
| B-tree nhúng copy-on-write dùng mmap | Đọc cực nhanh, không compaction | Một writer giữ khoá toàn cục cả giao dịch; khóa mới rải theo tenant làm bẩn nhiều trang; workspace cấm `unsafe` nên mmap không hợp; hành vi khi đĩa đầy khó kiểm soát |
| SQLite nhúng | SQL, công cụ tốt | Một writer; không có khái niệm tương đương batch nguyên tử xuyên nhiều không gian khóa với chi phí thấp như `WriteBatch`; snapshot online phức tạp hơn hard link |
| PostgreSQL làm state store | Giao dịch, index giàu | Thêm chặng mạng trên đường apply; state của mỗi replica Raft phải **cục bộ** với replica đó; dùng một DB chung phá mô hình nhân bản |
| Tự viết store log-structured | Vừa khít | Phải tự làm compaction, bloom, recovery, thống kê: chi phí lớn, rủi ro cao, lợi ích chưa đo |
| LSM thuần Rust khác | Không có phụ thuộc C++ | Độ trưởng thành và bề mặt tính năng (checkpoint, thống kê, tuỳ chọn theo family) thấp hơn ◇ |
| **RocksDB** | Đủ R1–R9, đã được kiểm nghiệm ở đúng vai trò này trong các engine tương tự | Build native nặng; phải quản compaction và bộ nhớ |

Kết luận của đợt rà soát engine: **không đổi RocksDB sang engine khác**. Các vấn đề hiệu năng từng thấy đến từ cấu hình và từ việc để Raft log chung instance.

## 5. Ranh giới: RocksDB cho state, journal cho log

Một sai lầm dễ mắc là "đã có RocksDB thì để luôn Raft log vào đó". Hai cấu trúc dữ liệu này có hình dạng khác nhau:

| | Raft log | State |
|---|---|---|
| Kiểu truy cập | Nối đuôi, đọc đuôi, cắt đầu | Tra điểm + quét tiền tố + ghi rải theo tenant |
| Xoá | Cả khoảng đầu, theo mốc snapshot | Từng khóa, theo vòng đời |
| Cấu trúc hợp nhất | Tệp phân đoạn | LSM |
| Cần fsync mỗi lô | Có | Không |

BPMP đi qua ba chặng: (1) log và state chung một instance; (2) tách log sang instance RocksDB riêng; (3) log sang journal phân đoạn. Chặng 2 vẫn giữ làm đường rút lui bằng cấu hình (`raft.log_backend = "rocksdb"`), và log được chuyển hai chiều tự động lúc mở.

## 6. Khoa học đằng sau ba tham số quan trọng

### 6.1 Bloom filter và precondition `Missing`

Với `k` hàm băm tối ưu và `b` bit mỗi khóa, tỉ lệ dương tính giả xấp xỉ `0,6185^b`. Với `b = 10` là khoảng 0,8–1 %. Nghĩa là trong 100 lần kiểm một khóa không tồn tại trên một SST, 99 lần không phải đọc khối dữ liệu.

Số đo trên engine 📐: khi state đã nằm trong SST (memtable nhỏ 8 MiB), bật bloom 10 bit bỏ qua được 1,08 triệu lần dò SST cho khóa vắng trong một lượt chạy, dương tính giả đo được 0,94 %, thông lượng 128 lệnh đang bay tăng từ khoảng 15–17 nghìn lên 19–21 nghìn lệnh/giây. Khi memtable lớn (64 MiB) và mọi tra cứu kết thúc ở memtable thì **không khác biệt**: filter chỉ có giá trị khi dữ liệu đã xuống đĩa.

Family chỉ được **quét** (chỉ mục timer theo hạn, outbox, chỉ mục vòng đời) không được ghi filter: không ai gọi `Get` trên chúng, filter chỉ tốn bộ nhớ.

### 6.2 Vì sao không tắt WAL của state

Tắt WAL cho state là an toàn **khi chỉ có một column family**: mất gì thì replay từ Raft log. Với nhiều family, chính WAL là thứ bảo đảm các family nhất quán với nhau lúc tạo checkpoint. State của BPMP có 31 family, nên WAL được giữ và chỉ bỏ `fsync` từng lần ghi. Muốn tắt WAL thì trước hết phải gộp về một family vật lý có tiền tố, việc chưa làm 🎯.

### 6.3 Checkpoint và số family

`create_checkpoint` luôn flush mọi memtable rồi mới link. Với 31 family, mỗi checkpoint thêm tới 31 tệp L0. Vì vậy chu kỳ snapshot phải đủ thưa (mặc định 300 s và ít nhất 10.000 entry), và số tệp L0 từng family là metric phải theo dõi. Nếu L0 tăng không kiểm soát, bước kế là gộp các family ít ghi thành một family có tiền tố.

## 7. Cái giá của LSM và cách chặn

| Rủi ro | Biểu hiện | Chặn bằng |
|---|---|---|
| Nợ compaction | Byte chờ compaction tăng, đọc chậm dần | Metric nợ compaction + cảnh báo; `level_compaction_dynamic_level_bytes` |
| Write stall | RocksDB tự hãm rồi dừng ghi | Metric tốc độ ghi bị hãm (cảnh báo sớm) và cờ dừng ghi |
| Bộ nhớ memtable | 31 family × write buffer | Trần tổng `db_write_buffer_size`; block cache dùng chung |
| WAL sống quá lâu | Một family ít ghi giữ WAL, replay khởi động dài | `max_total_wal_size` |
| Lỗi nền (đĩa hỏng) | Flush/compaction báo lỗi | Partition chuyển **chỉ đọc có kiểm soát**, nhường leader |
| Đĩa đầy | Ghi thất bại | Bảo vệ đĩa ba mức 70/85/95 % |
| Khuếch đại không gian | Tombstone và bản cũ chưa dọn | Lưu trữ instance đã kết thúc rồi prune; theo dõi byte SST sống |

Hai hàng cuối cùng và cơ chế chỉ-đọc được mô tả ở [[BPMP-Platform/11-Scale-Va-Cao-Tai]].

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "RocksDB nhanh nên chọn" | Chọn vì hình dạng tải khớp; cùng RocksDB dùng cho Raft log thì lại chậm |
| "LSM đọc chậm" | Với tải kiểm khóa vắng, LSM có bloom đọc ít hơn B-tree |
| "Bloom filter luôn có lợi" | Chỉ khi dữ liệu đã ở SST và family được tra điểm |
| "Tắt WAL như engine khác cho nhanh" | Chỉ an toàn với một column family |

## Tự kiểm tra

1. Trong R1–R9, hai yêu cầu nào tách LSM khỏi B-tree rõ nhất với tải của state machine? Vì sao?
2. Vì sao family chỉ mục timer không có bloom filter?
3. Điều kiện nào phải đạt trước khi cân nhắc tắt WAL của state?

## Khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Phân lớp family tra điểm / quét, 10 bit, 1,25 byte mỗi khóa | `crates/bpmp-adapter-rocksdb/src/rocks/mod.rs` (`FamilyAccess`, `DEFAULT_POINT_LOOKUP_BLOOM_BITS`) |
| Số đo bloom 0 so với 10 bit | `docs/perf/baseline.md` mục T10 |
| Điều kiện tắt WAL, WAL point-in-time, `max_total_wal_size` | `docs/adr/ADR-016` §1, §2.1 |
| Checkpoint flush mọi family, chu kỳ scheduler | `docs/adr/ADR-015` §2.2 |
| Chi phí của log trong LSM | `docs/adr/ADR-020` §1.1 |
| "Không đổi RocksDB sang engine khác" | `docs/engine/ENGINE-RESCAN-AND-DIRECTION.md` §12 |
| Công thức dương tính giả của bloom filter | Lý thuyết bloom filter chuẩn; tài liệu RocksDB về full filter ◇ (chưa đối chiếu lại số mũ trên bản đang dùng) |
