---
type: architecture
domain: bpmp-platform
status: active
created: 2026-12-24
updated: 2026-12-24
tags: [bpmp, operations, observability, metrics, failure-modes, backup, restore, upgrade, runbook]
aliases: [BPMP Operations, BPMP Observability, BPMP Failure Modes]
series: BPMP-Platform
order: 12
---

# 12 — Vận hành, quan sát và khôi phục

> Thuộc series [[BPMP-Platform/00-Hub-BPMP-Platform|BPMP Platform]]. Bài trước: [[BPMP-Platform/11-Scale-Va-Cao-Tai|11]]. Về hub: [[BPMP-Platform/00-Hub-BPMP-Platform|00]].

## Câu hỏi mở đầu

Ba giờ sáng, một lệnh mất 400 ms thay vì 2 ms. Thời gian đó nằm ở hàng đợi, ở quyết định, ở đĩa của leader, ở mạng tới follower, hay ở apply? Một hệ thống vận hành được là hệ thống trả lời câu đó bằng số, không bằng phỏng đoán.

## TL;DR

- Nguyên tắc: **không giám sát được coi như chưa chạy**. Mỗi cơ chế mới đi kèm metric và cảnh báo trong cùng thay đổi; không nuốt lỗi.
- Ba histogram cắt một lệnh thành ba đoạn: toàn trình, đề xuất Raft, apply. Cộng thêm hàng đợi mailbox và thời gian stage là định vị được chỗ chậm.
- Mọi lỗi storage là **fail-stop có chủ đích**: node rời phục vụ, quorum còn lại tiếp tục.
- Mỗi cơ chế lớn có **công tắc rút lui bằng cấu hình + khởi động lại**, không cần khôi phục dữ liệu.
- Backup là checkpoint; khôi phục có kịch bản diễn tập đo RTO.

## 1. Bề mặt quan sát

Engine phục vụ `/metrics`, `/healthz`, `/readyz` và `/drain`. Khoảng 290 tên metric, chia theo tầng:

```mermaid
flowchart TB
    subgraph CMD["Lệnh đầu cuối"]
        m1["command_duration: path, result"]
    end
    subgraph PART["Partition actor"]
        m2["queue_wait, stage_duration"]
        m3["mailbox, inflight, cache, retries, gate"]
    end
    subgraph RAFT["Đồng thuận"]
        m4["proposal_duration, proposals_refused"]
        m5["server_state, quorum_ack_age, replication_lag theo peer"]
    end
    subgraph LOG["Journal"]
        m6["log_append_duration, journal_sync_duration"]
        m7["appends_synced, unsynced_appends, segments, torn_tails"]
    end
    subgraph APP["Apply và state"]
        m8["apply_duration, apply_batch_entries/bytes"]
        m9["barrier_duration, unsynced_bytes, state_generation, schema"]
    end
    subgraph RDB["RocksDB"]
        m10["theo family: memtable, L0, nợ compaction, bloom"]
        m11["instance: block cache, tốc độ ghi bị hãm, dừng ghi"]
    end
    subgraph OPS["Bảo vệ và worker"]
        m12["admission, disk_protection, read_only, safe_point"]
        m13["worker heartbeat, outbox, timer, snapshot, lifecycle"]
    end
    CMD --> PART --> RAFT --> LOG --> APP --> RDB
    OPS -.-> CMD
```

Trang metric được dựng lúc scrape từ bộ đếm trong tiến trình và các probe. Một probe hỏng **không** làm hỏng trang; nó tăng một bộ đếm lỗi probe có cảnh báo riêng.

### 1.1 Định vị độ trễ của một lệnh

```mermaid
flowchart LR
    T0["Lệnh tới"] -->|"queue_wait"| T1["Ra khỏi mailbox"]
    T1 -->|"stage_duration"| T2["Đã propose"]
    T2 -->|"proposal_duration"| T3["Raft trả lời"]
    T3 --> T4["Receipt"]
    T0 -.->|"command_duration"| T4
    T2 -.->|"log_append + journal_sync"| D["Đĩa leader"]
    T2 -.->|"replication_lag, quorum_ack_age"| N["Follower"]
    T3 -.->|"apply_duration"| AP["Apply"]
```

| Triệu chứng | Xem | Nguyên nhân thường gặp |
|---|---|---|
| `command` cao, `queue_wait` cao | Độ sâu mailbox, số từ chối | Quá tải; một tenant ồn |
| `stage` cao | Cache miss, số lần quyết định lại, fallback đồng bộ | State lớn, snapshot thưa, đường ghi khác tranh instance |
| `proposal` cao, `journal_sync` cao | Số append mỗi sync | Đĩa leader chậm |
| `proposal` cao, sync bình thường | Lag theo peer, tuổi quorum ack | Follower chậm hoặc mạng |
| `apply` cao | Tốc độ ghi bị hãm, nợ compaction, L0 | RocksDB đang hãm ghi |
| Mọi thứ bình thường, client vẫn chậm | Histogram gRPC theo method | Chặng mạng hoặc gateway |

### 1.2 Dashboard và cảnh báo

- Dashboard được **sinh từ code**, cùng nguồn với tên metric; một test hợp đồng chặn dashboard đọc metric không tồn tại (đã từng xảy ra).
- Hơn 80 luật cảnh báo cho engine. Nhãn có trần số chuỗi: tối đa 64 tenant hoặc method có nhãn riêng, phần còn lại gộp `_other`.
- Thống kê RocksDB chạy ở mức bỏ qua bộ đếm thời gian chi tiết; mức đầy đủ đo cả thời gian giữ mutex và đắt hơn.

| Nhóm cảnh báo | Ví dụ điều kiện |
|---|---|
| Sẵn sàng | Node không ready; worker quá hạn heartbeat; Raft core dừng |
| Đường lệnh | p99 lệnh cao; mailbox trên 80 %; tỉ lệ quyết định lại trên 5 %; lệnh bị bỏ vì client ngắt |
| Đồng thuận | Follower tụt; quorum ack cũ; bị từ chối vì lease kéo dài 5 phút |
| Journal | Append p99 trên 50 ms; sync lỗi; journal trên 4 GiB; đuôi rách ngoài bối cảnh crash |
| State | Barrier lỗi; version schema lẫn lộn giữa các node; quét bị bỏ ngoài lúc cài snapshot |
| RocksDB | Ghi bị hãm; nợ compaction; flush tồn; dương tính giả của bloom cao |
| Sức chứa | Admission từ chối; đĩa mức 2 và 3; overlay trên 256 MiB |
| Tích hợp | Outbox phát lỗi; backlog tăng; lưu trữ instance lỗi; prune khi chưa lưu trữ |
| Vận hành | Chuyển leader thất bại; drain quá lâu; safe point quá hạn |

## 2. Readiness hai pha và supervisor

```mermaid
stateDiagram-v2
    [*] --> Opening: mở journal, mở state, kiểm schema
    Opening --> Replaying: Raft khởi động
    Replaying --> Ready: last_applied ≥ committed lúc mở
    Ready --> NotReady: lag vượt ngưỡng hoặc worker quá hạn
    NotReady --> Ready: bắt kịp
    Ready --> Draining: preStop hoặc SIGTERM
    Draining --> [*]: đã chuyển leader, thoát
    Ready --> Stopped: lỗi storage, Raft core dừng
    Stopped --> [*]: supervisor dừng tiến trình
```

Mọi worker nền chạy dưới một supervisor và phải beat đều, kể cả khi rỗi. Worker dừng sớm hay quá hạn thì readiness đổi trong vài giây và tiến trình thoát có kiểm soát, để orchestrator khởi động lại thay vì chạy tiếp ở trạng thái thiếu một nửa.

## 3. Ma trận sự cố

| Sự cố | Hệ thống tự làm | Client thấy | Người vận hành |
|---|---|---|---|
| Một follower chết | Quorum còn; leader tiếp tục | Không gì | Thay node; node mới nhận checkpoint |
| Leader chết | Bầu lại trong 1,2–1,3 s 📐; actor mới dựng cache từ state | Lệnh đang bay: `Unavailable`; thử lại cùng key ra đúng một kết quả | Không cần |
| Dừng pod có kế hoạch | Tắt readiness, chuyển leader, thoát; dưới 1 s 📐 | Gần như không gì | Không cần |
| Mất quorum | Không commit được | Ghi bị từ chối; đọc cục bộ vẫn được | Khôi phục node; **không** ép cụm một node nếu chưa hiểu hậu quả |
| Mất điện cả cụm | Journal cắt đuôi rách; state replay WAL; Raft áp lại tới `committed` | Gián đoạn tới khi replay xong | Theo dõi readiness |
| `fdatasync` của journal lỗi | Fail-stop node đó; từ chối mọi ghi sau | Chuyển leader | Kiểm đĩa, thay volume |
| Lỗi nền RocksDB | Partition chỉ đọc, nhường leader, ghi thăm dò | Chuyển leader | Kiểm đĩa |
| Đĩa đầy dần | Mức 2 rồi 3; maintenance vẫn chạy | Không tạo được instance mới | Thêm đĩa; kiểm lưu trữ và purge |
| Journal hỏng giữa chừng | **Từ chối khởi động** | Node vắng | Xoá journal để nhận snapshot, hoặc khôi phục checkpoint; không sửa tay |
| Con trỏ thế hệ state sai | **Từ chối khởi động** | Node vắng | Khôi phục hoặc sửa con trỏ sau khi xác minh |
| Kafka ngừng | Backlog outbox tăng | Lệnh vẫn commit; UI và read model trễ | Khôi phục Kafka; backlog tự xả |
| KMS ngừng | Ghi cần khoá mới bị huỷ; không lùi về plaintext | Lỗi ghi | Khôi phục KMS |
| PDP phân quyền ngừng | Dịch vụ miền từ chối; engine vẫn quyết định bằng bundle cục bộ | Truy vấn danh sách lỗi; lệnh tới engine vẫn chạy | Khôi phục PDP |
| Bản ghi thu hồi hỏng | Projection dựng rào chặn mọi truy vấn | Truy vấn bị chặn | Đối chiếu hash, gỡ rào |
| Snapshot không build được vì thiếu đĩa | Scheduler hoãn, cảnh báo | Không gì; log dài dần | Giải phóng đĩa |
| Receiver snapshot bị bỏ dở | Worker quét dọn theo thời gian nhàn rỗi | Không gì | Không cần |

Hai hàng "từ chối khởi động" là có chủ đích: khi không chắc dữ liệu nào đúng, engine **không đoán**.

## 4. Backup, lưu trữ và khôi phục

```mermaid
flowchart LR
    subgraph HOT["Dữ liệu nóng"]
        J["Journal"]
        S["State"]
    end
    HOT -->|"checkpoint: hard link + copy journal tới phần đã lập chỉ mục"| CK["Bản checkpoint mở được"]
    S -->|"instance đã kết thúc"| AR["Object store: tenant/instance/completed_at"]
    AR -->|"xác nhận"| PR["Prune khỏi state"]
    CK --> RS["Khôi phục cả node"]
    AR --> RI["Khôi phục từng instance, offline"]
```

| Việc | Cơ chế | Lưu ý |
|---|---|---|
| Backup một node | Lệnh checkpoint: state bằng hard link, journal sao chép theo vị trí tới phần đã lập chỉ mục | Bản checkpoint mang version schema; binary cũ hơn sẽ từ chối mở |
| Kiểm tra | Mở thử checkpoint như một `data_path` | Từng có lỗi cho ra bản sao journal rỗng sau restart; test hiện reopen trước và checkpoint hai lần |
| Lưu trữ instance | Gom mọi bản ghi của instance + SHA-256; chỉ prune sau khi sink xác nhận | Lỗi đầu tiên dừng lưu trữ của lượt |
| Khôi phục instance | Lệnh offline; từ chối instance còn sống, family lạ, bản ghi không thuộc instance | Dùng cho điều tra và yêu cầu pháp lý |
| Diễn tập | Kịch bản đo từng bước và tổng RTO | 2.000 instance đã kết thúc đã được đo 📐 |
| Read model | Không backup như nguồn sự thật; dựng lại từ sự kiện | — |

## 5. Nâng cấp

| Loại thay đổi | Cách làm | Rollback |
|---|---|---|
| Binary không đổi định dạng | Cuốn chiếu: follower trước, leader cuối; mỗi pod drain trước khi dừng | Cuốn chiếu ngược |
| Đổi version schema state | Bước nâng idempotent chạy lúc mở; node cũ không nhận snapshot từ node mới | Chỉ bằng checkpoint lấy **trước** khi nâng |
| Đổi codec entry Raft | Bản mới đọc được định dạng cũ; bộ đếm entry cũ về 0 sau khi purge qua | Không hạ cấp sau khi đã ghi entry mới |
| Nâng thư viện Raft qua bản phá vỡ hành vi | **Cold restart** cả cụm; cụm lẫn phiên bản không được kiểm chứng | Chỉ bằng backup trước khi nâng |
| Đổi backend Raft log | Đổi cấu hình, khởi động lại node; log được sao chép lúc mở qua thư mục tạm rồi `rename` | Đổi cấu hình ngược lại; hai backend chạy chung cụm được |
| Bật tính năng cần mọi node hỗ trợ | Mỗi node quảng bá version tính năng; chỉ bật khi cả cụm đạt | Có cảnh báo khi rollout bị chặn |
| Cấu hình động | Publish version mới; áp tại safe point | Publish version trỏ về nội dung cũ |

### Các công tắc rút lui

| Cấu hình | Mặc định | Rút lui về |
|---|---|---|
| `raft.command_path` | `actor` | `blocking`: một luồng blocking mỗi lệnh |
| `raft.log_backend` | `journal` | `rocksdb` |
| `raft.journal_sync` | `pipelined` | `inline`: một `fdatasync` trong mỗi append |
| `raft.snapshot_format` | theo triển khai | định dạng tệp cũ |
| `workers.boundary.timer_path` | hàng đợi | `lease` |
| `workers.boundary.timer_inflight` | 8 | 1 |
| `rocksdb.point_lookup_bloom_bits` | 10 | 0 |
| `raft.disk_protection_enabled` | bật | tắt |
| `raft.read_only_on_storage_error` | bật | tắt: fail-stop như cũ |
| `raft.leader_handover_on_shutdown` | bật | tắt |

Giữ đường cũ chạy được không chỉ để rút lui: nó là **đối chứng đo đạc** trên cùng binary.

## 6. Kỷ luật thay đổi

Mỗi thay đổi lớn của engine đi theo một khuôn:

1. ADR có số đo **trước khi làm** và các phương án bị loại.
2. Bảng điều kiện chấp nhận: từng dòng trỏ tới một test cụ thể.
3. Bảng metric và cảnh báo **trong cùng thay đổi**.
4. Mục "khác biệt khi triển khai" ghi lại chỗ thực tế lệch thiết kế và lý do.
5. Số đo sau khi làm, cùng máy, cùng giờ, cùng binary nếu có thể.

Hai đợt rà soát độc lập trên code đã tìm ra lỗi thật (một family không được mở; bản sao journal rỗng; cửa sổ mất vote khi truncate; segment mới tạo trước khi segment cũ được sync). Mỗi lỗi được sửa kèm một test tái tạo và, khi có thể, một test quét mã nguồn để cả lớp lỗi đó không quay lại.

## 7. Những gì còn thiếu

| Mục | Vì sao quan trọng |
|---|---|
| Chaos mất điện thật trên block device, chạy hằng đêm | Chứng minh khôi phục WAL của đường apply, điều mà test `kill -9` không phủ |
| Chaos đổi leader tự động trên cụm 3 node thật | Hiện có test ở tầng actor và tầng Raft trong một tiến trình |
| Test tích hợp giết từng worker trên stack đầy đủ | Kiểm readiness và cảnh báo đầu cuối |
| Đo qua gRPC với quy trình thật; ba node trên ba máy | Số so sánh cùng đơn vị |
| Nhiều nhóm Raft | Mở rộng thông lượng ghi |
| Giảm byte nhân bản: bỏ nhân bản snapshot instance, dedup, chỉ mục TTL | Chỉ làm sau khi chaos replay chứng minh an toàn |

## Hiểu lầm thường gặp

| Hiểu lầm | Thực tế |
|---|---|
| "Fail-stop là kém sẵn sàng" | Với lỗi đĩa, dừng một node để hai node kia phục vụ là hành vi đúng |
| "Từ chối khởi động là lỗi phần mềm" | Là lựa chọn: không đoán khi dữ liệu mơ hồ |
| "Có metric là quan sát được" | Phải có histogram cắt đúng ranh giới thì mới định vị được |
| "Rolling upgrade lúc nào cũng được" | Thay đổi hành vi đồng thuận cần cold restart |

## Tự kiểm tra

1. `proposal_duration` cao nhưng `journal_sync_duration` bình thường: xem metric nào tiếp theo?
2. Nêu hai tình huống engine từ chối khởi động và vì sao không tự sửa.
3. Vì sao đường cũ (`blocking`, `inline`, `lease`) được giữ thay vì xoá?

## Khẳng định → nguồn

| Khẳng định | Nguồn trong repo |
|---|---|
| Bề mặt metric, ba histogram, dashboard sinh từ code, trần nhãn | `docs/engine/OBSERVABILITY.md` |
| Readiness hai pha, supervisor, heartbeat | `docs/adr/ADR-016` §2.3; `docs/OPERATIONS.md` §6.4g |
| Ma trận sự cố | `docs/OPERATIONS.md` §3, §6.4; `docs/adr/ADR-002`, `ADR-015`, `ADR-020` |
| Backup, lưu trữ, diễn tập | `docs/OPERATIONS.md` §3; `docs/perf/baseline.md` mục T12 |
| Nâng cấp schema, codec, cold restart | `docs/adr/ADR-021`, `ADR-022` §3; `docs/OPERATIONS.md` §3, §5d |
| Rollout tính năng theo version cụm | `docs/OPERATIONS.md` §6.4f |
| Công tắc rút lui | `ADR-018` §2.6, `ADR-019` §2.4, `ADR-020` §2.3; `docs/OPERATIONS.md` §3 |
| Lỗi tìm thấy qua rà soát | `docs/audit/`; `ENGINE-RESCAN-AND-DIRECTION.md` §11 dòng T19, T20, T29 |
| Việc còn thiếu | `ENGINE-RESCAN-AND-DIRECTION.md` §11 |
