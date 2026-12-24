---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, high-availability, failover, quorum, fencing, split-brain, patroni, etcd, haproxy, learning]
aliases: [HA database, failover tự động, fencing, split brain, Patroni, service discovery database]
---

# L3-12 — Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery

> **Bài này dành cho ai?** Bạn biết replication là gì, giờ cần hiểu **ai quyết định** primary đã chết, điều gì ngăn hai primary, và ứng dụng tìm đường tới primary mới ra sao. Cơ chế replication từng engine không lặp lại ở đây: [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication|L1-09]], [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21]], [[Database-Mastery/03-Relational/MySQL/REL-MY-11-MySQL-Mo-Rong-Va-HA-ProxySQL-InnoDB-Cluster-Router-Vitess|REL-MY-11]], [[Database-Mastery/03-Relational/SQL-Server/REL-MS-12-SQL-Server-Always-On-AG-Va-FCI|REL-MS-12]], [[Database-Mastery/03-Relational/Oracle/REL-ORA-20-Oracle-Ket-Noi-Va-HA-Phia-Ung-Dung|REL-ORA-20]], so sánh mất dữ liệu ở [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05]].
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao không thể phân biệt chắc chắn "primary chết" với "primary chậm"?
> 2. Quorum của kho cấu hình bảo vệ được gì và không bảo vệ được gì?
> 3. Lease hết hạn có đủ để ngăn hai primary không?
> 4. Thời gian failover gồm những khoản nào?
> 5. Health check của proxy phải hỏi điều gì?
> 6. Khi kho cấu hình chết, cụm nên làm gì?

> [!summary] TL;DR (7 dòng)
> 1. HA tự động = **phát hiện** + **bầu chọn** + **fencing** + **chuyển đường**. Thiếu một mảnh là chưa xong.
> 2. Phát hiện lỗi chỉ là nghi ngờ dựa trên timeout: ngắn thì failover nhầm, dài thì gián đoạn lâu.
> 3. Quorum đảm bảo chỉ một bên **được cấp quyền**; nó không tự làm bên kia **ngừng ghi**.
> 4. Fencing là thứ làm primary cũ không thể ghi: watchdog, cắt nguồn, chặn mạng hay đĩa, hoặc token ở tầng lưu trữ.
> 5. Replication bất đồng bộ + failover = có thể mất giao dịch đã xác nhận.
> 6. Proxy phải hỏi "node này có quyền làm primary không", rồi cắt session cũ.
> 7. Lab: treo agent của primary tạo ra hai primary và **123 ghi đã xác nhận bị mất** khi client đi thẳng.

---

## 0. Ẩn dụ: trực ca và chìa khoá

Một ca chỉ một người giữ chìa khoá kho. Người trực điện báo định kỳ; im lặng quá lâu thì tổ trưởng giao ca cho người khác. Nhưng người cũ có thể chỉ ngủ quên, vẫn cầm chìa khoá, tỉnh dậy và mở kho. Giao ca (bầu chọn) chưa đủ; phải **đổi ổ khoá** (fencing).

---

## 1. Ghi chú phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> Lab: PostgreSQL 16.16, **Patroni 3.2.2**, etcd 3.4.30, HAProxy 2.8.30 (đều là gói Ubuntu 24.04). Tài liệu Patroni, HAProxy, pgJDBC trích từ nhánh `master`, **mới hơn** bản lab, có thể mô tả tính năng bản 3.2.2 không có. PostgreSQL 19 đã phát hành 2026-11-19, có `WAIT FOR LSN` cho đọc-thấy-ghi trên standby. [P19]

---

## 2. Bốn mảnh ghép

![[Database-Mastery/assets/dbm-l3-12-01-bon-vai.svg]]

### 2.1 Phát hiện lỗi

Không node nào biết chắc node khác đã chết; nó chỉ biết **chưa nghe thấy gì**. Mọi bộ phát hiện đánh đổi giữa nhanh và đúng ([[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18]]). Gray failure (đĩa chậm, mất gói một phần) còn khó hơn: tiến trình trả lời health check nhưng không phục vụ được.

### 2.2 Bầu chọn và quorum

Quyền làm primary được ghi vào một kho đồng thuận. etcd cần đa số, `(n/2)+1`, để đồng ý một thay đổi; số thành viên lẻ là khuyến nghị, cụm 5 chịu được 2 node hỏng, và không nên quá khoảng 7. [E1] Thêm một node chẵn làm quorum tăng mà khả năng chịu lỗi không tăng. [E1] Thuật toán: [[Database-Mastery/02-Co-Che-Chung/L1-14-Giao-Dich-Phan-Tan|L1-14]] và Raft paper (Ongaro, Ousterhout, 2014).

Đặt quorum theo **miền lỗi**: ba node etcd trên cùng một host thì một lần mất host là mất cả ba. Hai site không tự có đa số khi một site mất; cần nơi thứ ba làm trọng tài.

### 2.3 Lease có TTL

Trong Patroni, node giữ **leader key** có TTL trong DCS và phải gia hạn định kỳ. `ttl` mặc định 30 giây, được xem như thời gian trước khi failover bắt đầu; `loop_wait` mặc định 10; phải thoả `loop_wait + 2 * retry_timeout <= ttl`. [PA1] Không gia hạn được thì Patroni hạ PostgreSQL xuống trước khi key hết hạn. [PA2]

### 2.4 Định tuyến và service discovery

| Cách | Cơ chế | Điểm yếu |
|---|---|---|
| Proxy (HAProxy, ProxySQL, Router) | Health check rồi chuyển kết nối | Thêm một tầng cần HA riêng |
| Driver nhiều host | pgJDBC `targetServerType=primary` với danh sách node [J1]; libpq `target_session_attrs` [P1] | Chỉ kiểm lúc **mở** kết nối; không chặn được primary giả |
| VIP | Di chuyển địa chỉ IP | Kiểu tự quản phải gắn địa chỉ vào interface cục bộ, thuộc subnet đã khai, và cần quyền root; môi trường khác phải chuyển qua API nhà cung cấp [VM] |
| DNS | Đổi bản ghi | TTL và cache phía client (JDK 21 không có security manager: mặc định cache 30 giây; có security manager: mãi mãi [JS]) |
| Tính năng engine | AG listener, FAN, SCAN | Gắn với engine |

---

## 3. Fencing: phần hay bị bỏ qua

**Fencing** là bảo đảm node cũ **không còn gây được tác dụng**, chứ không chỉ "không còn được coi là leader".

Vì sao kiểm tra lease trước khi ghi không đủ: tiến trình có thể bị dừng (GC, VM pause, swap) **sau** khi kiểm tra và trước khi ghi; lúc tỉnh lại lease đã sang tay người khác. Lời giải ở tầng dữ liệu là **fencing token** tăng dần, được nơi lưu trữ kiểm tra và từ chối token cũ. [MK] PostgreSQL thông thường không nhận token trong mỗi lần ghi, nên cụm HA phải fencing bằng cách khác:

| Cơ chế | Cách làm | Giới hạn |
|---|---|---|
| Tự hạ cấp | Agent tắt database khi không gia hạn được | Agent treo hoặc chết thì không ai tắt |
| Watchdog | Phần cứng hoặc kernel reset máy nếu không được "nuôi" [PA3] | Cần `/dev/watchdog`; chỉ Linux trong Patroni [PA3] |
| STONITH | Cắt nguồn hoặc tắt VM qua API [PM] | Đường điều khiển cũng có thể đứt |
| Chặn I/O hoặc mạng (fabric fencing) | Cắt quyền vào đĩa chung hoặc mạng [PM], ví dụ thu hồi volume, security group | Phụ thuộc hạ tầng |
| Replication đồng bộ | Primary cũ không commit được vì không còn standby xác nhận | Chỉ khi cấu hình không tự hạ về async; và chờ bị huỷ thì transaction vẫn đã commit cục bộ (xem vấn đề 2) |

Patroni nêu ba tình huống tự hạ cấp thất bại: chính Patroni crash hay bị kill, PostgreSQL tắt quá chậm, hoặc Patroni không được cấp CPU. Watchdog là lớp bổ sung cho đúng các trường hợp đó; mặc định đặt hết hạn trước TTL 5 giây. [PA3]

---

## 4. Ngân sách thời gian failover

```text
gián đoạn ≈ phát hiện (tối đa ~ttl) + bầu chọn + promote (replay phần còn lại)
            + proxy nhận ra (inter × fall) + client kết nối lại (timeout, backoff của pool)
```

Công thức trên là cho trường hợp **mất cả node** (agent cũng chết, lock phải hết hạn). Nếu chỉ PostgreSQL crash mà Patroni còn sống, Patroni mặc định thử khôi phục tại chỗ tới `primary_start_timeout` = 300 giây trước khi failover; trường hợp xấu nhất là `loop_wait + primary_start_timeout + loop_wait`, và đặt `0` thì failover ngay khi phát hiện (nếu được). [PA1]

Với HAProxy `inter 1s fall 3`, riêng phát hiện phía proxy khoảng 3 giây. Lab với `ttl=20, loop_wait=5, retry_timeout=5` cho 17,5 giây tới khi promote và 18,9 giây khoảng ngừng ghi dài nhất. Đó là một lần đo trên localhost, không phải giá trị bảo đảm.

Phía ứng dụng quyết định nửa sau: nếu pool không đặt `connectTimeout`, `socketTimeout` và thời gian sống tối đa của connection, ứng dụng có thể treo trên socket chết lâu hơn cả failover ([[concepts/connection-pooling-pgbouncer]]). Giao dịch đang bay khi đứt có trạng thái **không biết** đã commit hay chưa; retry cần idempotency key.

---

## 5. Những vấn đề hóc búa

### Vấn đề 1 — Hai primary (split brain)

![[Database-Mastery/assets/dbm-l3-12-02-split-brain.svg]]

**Hiện tượng.** Hai node cùng nhận ghi; dữ liệu rẽ nhánh.

**Nguyên nhân.** Quyền đã được chuyển trong DCS, nhưng node cũ không hay biết. Trong lab, chỉ tiến trình Patroni bị `SIGSTOP`; PostgreSQL vẫn chạy và vẫn `pg_is_in_recovery() = false`. Sau 20,1 giây node kia promote: **cả hai** đều trả `false`.

**Đo được.** Client ghi thẳng vào node cũ nhận thêm 118 xác nhận sau khi node mới đã lên. Khi Patroni tỉnh lại, node cũ bị `pg_rewind`; tổng cộng **123 trên 575** ghi đã xác nhận không còn. Client ghi qua HAProxy: **0 trên 757** mất, vì health check REST của node treo thất bại và `on-marked-down shutdown-sessions` cắt mọi kết nối đang mở. [H1]

**Giới hạn còn lại.** Proxy chỉ là fencing "mềm": job chạy ngay trên máy, client dùng danh sách host trực tiếp, hoặc một proxy thứ hai bị phân vùng đều đi vòng được. `targetServerType=primary` cũng sẽ vui vẻ nối vào node cũ vì nó vẫn cho ghi.

**Xử lý.** Bật watchdog (`mode: required` thì node không kích hoạt được watchdog sẽ từ chối làm leader [PA3]); chặn truy cập trực tiếp bằng firewall; dùng replication đồng bộ. Lab này **không có** `/dev/watchdog` được cấu hình, nên không kiểm chứng watchdog.

**Phát hiện.** Cảnh báo khi số node trả `pg_is_in_recovery() = false` khác 1; so timeline giữa các node.

### Vấn đề 2 — Failover mất giao dịch đã xác nhận

**Hiện tượng.** Đơn hàng khách đã nhận thông báo thành công nhưng biến mất.

**Nguyên nhân.** Replication bất đồng bộ: commit trả về trước khi standby có WAL. Patroni nói rõ async chấp nhận mất một số giao dịch; `maximum_lag_on_failover` giới hạn độ trễ của ứng viên, nhưng vì vị trí log không được lấy mẫu liên tục nên chặn trên thực tế là giá trị đó **cộng** phần ghi trong khoảng thời gian cuối. [PA4]

**Xử lý.** `synchronous_mode`: Patroni không promote standby trừ khi chắc nó chứa mọi giao dịch đã trả thành công, đổi lại có thể không ghi được dù còn server sống. Mặc định khi hết standby đồng bộ, đồng bộ được tắt để ghi tiếp; `synchronous_mode_strict` cấm điều đó và primary ngừng nhận ghi. Chế độ `quorum` chờ một số bất kỳ trong nhóm, giảm độ trễ đuôi. [PA4]

**Ngay cả `synchronous_mode_strict` vẫn có thể mất.** Nếu backend bị huỷ trong lúc chờ standby xác nhận (client timeout, `pg_cancel_backend`, backend lỗi), thay đổi đã commit cục bộ và hiện ra cho session khác dù chưa được sao chép. [PA4] Lab (16.16): đặt `synchronous_standby_names` tới một standby không tồn tại, huỷ `INSERT` đang chờ; server trả `INSERT 0 1` kèm cảnh báo `canceling wait for synchronous replication`, và hàng đọc được. Ứng dụng nên coi cảnh báo này là kết quả chưa bảo đảm.

**Đánh đổi** phải quyết trước: khi mất hết standby, bạn muốn **dừng ghi** hay **ghi không bảo vệ**?

Lab E1 (async, localhost) mất 0 trên 131 ghi; đó là do lag gần 0, **không phải** bảo đảm.

### Vấn đề 3 — DCS chết kéo theo database chết

**Hiện tượng.** Database hoàn toàn khoẻ nhưng cụm chuyển thành read-only.

**Nguyên nhân.** Primary chỉ được làm primary khi còn gia hạn được lock. Không gia hạn được thì hạ cấp ngay, vì nó không phân biệt được "DCS chết" với "mình bị cô lập". [PA2]

**Lab.** Đóng băng etcd: primary chuyển về recovery sau 10,1 giây, không node nào làm primary. Thả etcd ra thì cụm tự phục hồi.

**Xử lý.** Coi DCS là thành phần tier cao nhất: 3 hoặc 5 node, đĩa nhanh, không chung host với nhau. `failsafe_mode` cho phép primary giữ vai khi DCS mất, **chỉ nếu** nó liên lạc được với **tất cả** thành viên qua REST; một thành viên im lặng là hạ cấp. Lý do không dùng đa số: phía thiểu số có thể chính là phía còn thấy DCS. [PA2] Tính năng mặc định tắt [PA1], phải bật chủ động. Lab không bật.

### Vấn đề 4 — Primary cũ quay lại

**Nguyên nhân.** Timeline đã rẽ: node cũ có WAL mà node mới không có, không thể chỉ nối lại.

**Xử lý.** `pg_rewind` đưa data directory cũ về trạng thái tương đương bản sao của node mới từ điểm rẽ, cần WAL ngược tới điểm đó. [P2] Cần bật trước `wal_log_hints` hoặc data checksums. [P2] Log lab: `servers diverged at WAL location ... on timeline 2`, `pg_rewind exit code=0`.

**Cạm bẫy.** Rewind **xoá** phần dữ liệu rẽ nhánh. Nếu có thể chứa giao dịch quan trọng (như 123 ghi ở trên), phải giữ bản sao data directory hoặc giải mã WAL để đối soát **trước** khi cho tự động rewind. Đây là quyết định chính sách.

### Vấn đề 5 — Flapping và failover nhầm

**Hiện tượng.** Một đỉnh tải làm primary trả lời chậm, cụm chuyển qua lại nhiều lần; mỗi lần cắt mọi kết nối và làm lạnh cache.

**Nguyên nhân.** Ngưỡng phát hiện ngắn hơn độ trễ đuôi bình thường của hệ.

**Xử lý.** Chọn `ttl` từ số đo (p99.9 của I/O stall, GC, VM pause), không từ mong muốn RTO; proxy dùng `fall`/`rise` để không đảo trạng thái vì một lần lỗi; giới hạn tần suất failover tự động; có chế độ pause khi bảo trì. Patroni tài liệu hoá `primary_start_timeout` để cho primary crash cơ hội khởi động lại tại chỗ trước khi chuyển. [PA1]

### Vấn đề 6 — Chuyển đường xong, ứng dụng vẫn lỗi

**Nguyên nhân.** Pool giữ connection tới node cũ; TCP không biết đối phương đã chết; DNS còn cache; consumer CDC mất replication slot logic; chuỗi retry đồng loạt đánh sập node mới đang cache lạnh.

**Xử lý.** Proxy cắt session khi đánh dấu down [H1]; client đặt timeout và TCP keepalive; retry có backoff và jitter; quản lý slot logic qua cơ chế của cụm ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-26-Logical-Decoding-Va-CDC|REL-PG-26]]); diễn tập **switchover có kế hoạch** định kỳ để chạy đường code này khi còn tỉnh táo.

### Vấn đề 7 — HAProxy hỏi sai câu hỏi

**Hiện tượng.** Check TCP vào port 5432 báo cả hai node UP.

**Xử lý.** Hỏi **vai trò có quyền**: Patroni trả 200 ở `GET /primary` chỉ khi node chạy như primary **và đang giữ leader lock**; `GET /replica` cho đọc, có tham số `lag`. [PA5]

```text
listen pg_primary
    bind *:5000
    option httpchk GET /primary
    http-check expect status 200
    default-server inter 1s fall 3 rise 2 on-marked-down shutdown-sessions
    server n1 10.0.0.1:5432 check port 8008
    server n2 10.0.0.2:5432 check port 8008
```

---

## 6. Lab tự chạy

> [!info] Đã chạy ngày 2026-12-24
> Một máy, mọi thứ trên localhost: **1 node etcd** (không kiểm chứng quorum), 2 node Patroni, HAProxy; `ttl=20`, `loop_wait=5`, `retry_timeout=5`, `maximum_lag_on_failover=1048576`, `use_pg_rewind=true`, data checksums, watchdog tắt. Writer chèn một hàng mỗi 50 ms và ghi lại các lần **được xác nhận**.

| Thí nghiệm | Thao tác | Quan sát |
|---|---|---|
| E1 mất node | `SIGKILL` Patroni và postmaster của primary | Promote sau 17,5 s; ngừng ghi 18,9 s; mất 0/131 |
| E2 quay lại | Khởi động lại Patroni node cũ | Thành replica streaming |
| E3 agent treo | `SIGSTOP` Patroni của primary | Hai primary; ghi thẳng mất 123/575; qua proxy mất 0/757 |
| E4 mất DCS | `SIGSTOP` etcd | Primary hạ cấp sau 10,1 s; không có leader |

Khung `patroni.yml` cho mỗi node:

```yaml
scope: demo
name: n1
restapi: {listen: 127.0.0.1:8008, connect_address: 127.0.0.1:8008}
etcd3: {hosts: 127.0.0.1:2379}
bootstrap:
  dcs: {ttl: 20, loop_wait: 5, retry_timeout: 5, postgresql: {use_pg_rewind: true}}
  initdb: [{encoding: UTF8}, data-checksums]
postgresql:
  listen: 127.0.0.1:5432
  connect_address: 127.0.0.1:5432
  data_dir: /tmp/demo/n1
  bin_dir: /usr/lib/postgresql/16/bin
  authentication: {superuser: {username: postgres}, replication: {username: postgres}, rewind: {username: postgres}}
watchdog: {mode: "off"}
```

Lab dùng xác thực `trust` trên localhost và user superuser cho replication; **không** dùng cấu hình đó ngoài máy thử.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Có etcd quorum là không thể split brain"
> Quorum chỉ quyết ai **được** làm leader. E3 cho hai primary dù DCS hoàn toàn đúng.

> [!question]- "Hai node là đủ HA"
> Hai node dữ liệu được, nhưng quyền quyết định cần số phiếu đa số ở nơi khác.

> [!question]- "Failover tự động luôn tốt hơn thủ công"
> Chỉ khi fencing đúng và đã diễn tập. Failover liên vùng thường để người quyết ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11]]).

> [!question]- "Replica đồng bộ thì không bao giờ mất dữ liệu"
> Chỉ khi cấu hình không tự hạ về async và failover chỉ chọn standby đã đồng bộ; kể cả vậy, commit bị huỷ lúc đang chờ xác nhận vẫn có thể mất (vấn đề 2) [PA4].

---

## 8. Tự kiểm tra

> [!question]- Câu 1. etcd 4 node chịu được mấy node hỏng?
> Một, bằng cụm 3 node: quorum của 4 là 3.

> [!question]- Câu 2. Vì sao primary tự hạ cấp khi mất DCS dù không ai promote được?
> Nó không biết điều đó. Có thể chỉ mình nó mất DCS và phía kia đang promote.

> [!question]- Câu 3. Giảm `ttl` từ 30 xuống 20 được gì, trả giá gì?
> Phát hiện nhanh hơn; dễ failover nhầm hơn khi có stall, và ràng buộc `loop_wait + 2*retry_timeout` chặt hơn.

> [!question]- Câu 4. Vì sao `on-marked-down shutdown-sessions` quan trọng?
> Không có nó, kết nối đã mở tới node bị đánh dấu down vẫn tiếp tục ghi.

> [!question]- Câu 5. Ứng dụng nhận lỗi mạng ngay lúc `COMMIT`. Đã commit chưa?
> Không biết. Phải kiểm tra bằng khoá nghiệp vụ hoặc idempotency key.

---

## 9. Checklist

- [ ] DCS 3 hoặc 5 node ở các miền lỗi khác nhau.
- [ ] Biết cơ chế fencing là gì khi **agent** chết, không chỉ khi database chết.
- [ ] Không client nào đi vòng qua proxy được.
- [ ] Đã chọn sync hay async và hành vi khi mất standby.
- [ ] Health check hỏi vai trò có quyền; cắt session khi down.
- [ ] Pool có timeout, max lifetime; retry idempotent.
- [ ] Đã diễn tập: kill node, treo agent, mất DCS, switchover.
- [ ] Cảnh báo "số primary ≠ 1", lag, DCS mất quorum ([[Database-Mastery/00-Hub-Database-Mastery]]).

---

## 🔗 Liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR]] · [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung]]
- [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]]

---

## 📚 Tài liệu dẫn chứng

### Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| `ttl`, `loop_wait`, ràng buộc, `primary_start_timeout` | PA1 |
| Hạ cấp khi mất DCS; `failsafe_mode` | PA2 |
| Split brain, watchdog, safety margin | PA3 |
| Async mất dữ liệu; sync, strict, quorum | PA4 |
| `/primary`, `/replica?lag` | PA5 |
| Quorum etcd | E1 |
| `on-marked-down shutdown-sessions` | H1 |
| `targetServerType` | J1 |
| `target_session_attrs` | P1 |
| `pg_rewind` | P2 |
| Fencing token, process pause | MK |
| `WAIT FOR LSN` | P19 |
| VIP | VM |
| Cache DNS của JDK | JS |
| STONITH, fabric fencing | PM |
| Số đo E1–E4 | Lab của tôi |

### Danh mục nguồn

- **PA1** — https://raw.githubusercontent.com/patroni/patroni/master/docs/dynamic_configuration.rst
- **PA2** — https://raw.githubusercontent.com/patroni/patroni/master/docs/dcs_failsafe_mode.rst
- **PA3** — https://raw.githubusercontent.com/patroni/patroni/master/docs/watchdog.rst
- **PA4** — https://raw.githubusercontent.com/patroni/patroni/master/docs/replication_modes.rst
- **PA5** — https://raw.githubusercontent.com/patroni/patroni/master/docs/rest_api.rst
- **E1** — https://raw.githubusercontent.com/etcd-io/website/main/content/en/docs/v3.5/faq.md
- **H1** — https://raw.githubusercontent.com/haproxy/haproxy/master/doc/configuration.txt
- **J1** — https://raw.githubusercontent.com/pgjdbc/pgjdbc/master/docs/content/documentation/use.md
- **P1** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/libpq.sgml
- **P2** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ref/pg_rewind.sgml
- **MK** — https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- **P19** — https://postgresql.org/about/news/postgresql-19-released-3449
- **VM** — https://raw.githubusercontent.com/cybertec-postgresql/vip-manager/master/README.md
- **JS** — https://raw.githubusercontent.com/openjdk/jdk21u/master/src/java.base/share/conf/security/java.security
- **PM** — https://raw.githubusercontent.com/ClusterLabs/pacemaker/main/doc/sphinx/Pacemaker_Explained/fencing.rst

> [!warning] Lưu ý trung thực
> Raft paper được dẫn theo tên, không mở trong đợt này. Lab dùng một node etcd trên một máy, không mô phỏng phân vùng mạng, không watchdog, không synchronous mode, không MySQL hay engine khác. Mỗi thí nghiệm chạy một lần; số liệu chỉ minh hoạ cơ chế.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-11-Backup-Khoi-Phuc-Va-DR|L3-11 Backup, khôi phục và DR: RPO/RTO, kiểm thử khôi phục, runbook]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-13-Quan-Sat-Metric-Slow-Query-Wait-Canh-Bao|L3-13 Quan sát database: metric vàng, slow query, wait analysis, cảnh báo]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Replication, HA và CDC|Replication, HA và CDC]]:** ← [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO|REL-X-05 HA và failover: cơ chế, mất dữ liệu có thể xảy ra, RPO/RTO]] · [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]] →
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-17-Database-Tren-Kubernetes|L3-17 Database trên Kubernetes: operator, storage, khi nào nên và không nên]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
