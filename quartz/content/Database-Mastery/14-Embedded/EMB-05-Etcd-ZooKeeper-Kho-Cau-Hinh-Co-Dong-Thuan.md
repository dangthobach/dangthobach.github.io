---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, etcd, zookeeper, raft, consensus, lease, watch, key-value, learning]
aliases: [etcd internals, ZooKeeper internals, coordination service, lease fencing token, etcd NOSPACE]
---

# EMB-05 — etcd và ZooKeeper: kho cấu hình có đồng thuận

> **Bài này dành cho ai?** Bạn dùng Kubernetes, Kafka đời cũ, Patroni hay một framework leader election và muốn hiểu thứ nằm dưới: nó bảo đảm gì, không bảo đảm gì, và vì sao một đĩa chậm có thể làm cả cụm lung lay.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Hai hệ này không phải engine nhúng; chúng nằm ở nhóm này vì cùng là kho key-value nhỏ làm nền cho hệ khác.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Một lệnh ghi phải qua những bước nào trước khi được xác nhận?
> 2. Đọc linearizable khác đọc serializable thế nào; ZooKeeper bảo đảm gì khi đọc?
> 3. Revision, zxid, version dùng để làm gì?
> 4. Watch có thể làm bạn bỏ lỡ sự kiện không?
> 5. Vì sao giữ lease hoặc ephemeral node **chưa đủ** để loại trừ lẫn nhau?
> 6. Vì sao etcd có lúc chỉ cho đọc và xoá?

> [!summary] TL;DR
> 1. Cả hai là kho **nhỏ, nhất quán mạnh khi ghi**, dựa trên đa số (etcd: Raft; ZooKeeper: Zab).
> 2. Không dùng để chứa dữ liệu nghiệp vụ lớn: etcd giới hạn request 1,5 MiB, quota mặc định 2 GiB; znode dưới 1 MB.
> 3. etcd mặc định đọc linearizable; ZooKeeper đọc từ server đang nối, có thể cũ, dùng `sync()` khi cần.
> 4. Lease/session hết hạn do **cụm** quyết định, client có thể chưa biết.
> 5. Lock đúng cần **fencing token** kiểm ở phía tài nguyên.
> 6. Độ trễ `fsync` là chỉ số sống còn.

---

## 0. Ẩn dụ: hội đồng ghi biên bản

Năm thư ký cùng giữ một cuốn biên bản. Mọi mục mới phải được chủ toạ đánh số và đa số thư ký chép xong mới có hiệu lực. Ai muốn "giữ phòng họp" thì đăng ký có thời hạn và phải điểm danh đều; vắng quá hạn thì bị gạch tên, kể cả khi người đó đang ngủ gật và vẫn tưởng phòng là của mình.

| Hội đồng | etcd | ZooKeeper |
|---|---|---|
| Chủ toạ | Raft leader | leader |
| Số thứ tự mục | revision | zxid |
| Đăng ký có hạn | lease | session + ephemeral node |
| Nhờ báo khi có thay đổi | watch stream | watch |

---

## 1. Phiên bản

> [!note] Kiểm tra ngày 2026-12-24
> - **etcd 3.7.0** phát hành 2026-07-08: thêm `RangeStream`, bỏ cờ `--experimental-*` và code v2. [E1] Bản vá 3.7.1 (cùng 3.6.14, 3.5.33, ngày 2026-07-23) sửa rò rỉ sự kiện watch vượt quyền khi bật Auth, chặn cạn tài nguyên ở TLS handshake, và (3.7.1, 3.6.14) lỗi mặc định khiến snapshot phình không giới hạn. [E2] Hãy chạy ít nhất các bản này. Phần cơ chế trong bài đọc từ docs **v3.6**.
> - **ZooKeeper**: trang releases ghi current **3.10.0**, stable **3.9.7**, maintenance 3.8.8. [Z1] Phần cơ chế đọc từ docs 3.10.0.

---

## 2. Đồng thuận và đường ghi

![[Database-Mastery/assets/dbm-emb-05-raft-va-mvcc.svg]]

Cụm n thành viên cần quorum `n/2+1` (chia nguyên). 3 thành viên chịu 1 lỗi, 5 chịu 2, 7 chịu 3; số chẵn không chịu thêm được lỗi nào so với số lẻ ngay dưới. Thêm thành viên làm ghi chậm hơn; tài liệu etcd khuyên không quá bảy, thường là năm. [E3] Nguyên lý Raft: [[concepts/consensus-raft-paxos]].

Lệnh ghi chỉ hoàn tất khi đã **commit qua đồng thuận**. [E4] Mỗi member phải ghi và fsync log trước khi tính vào đa số ◇ (thuộc tính của Raft), nên độ trễ ghi ≥ một round-trip mạng tới đa số cộng fsync.

**Kết quả mơ hồ:** client bị timeout hoặc đứt mạng thì không biết lệnh đã commit hay chưa; etcd có thể bỏ thao tác khi bầu leader mà không gửi phản hồi huỷ. [E4] ZooKeeper cũng vậy. [Z2] Mọi lệnh ghi phải **idempotent** hoặc kiểm tra được.

---

## 3. etcd: MVCC trên B+tree

### 3.1 Revision

etcd giữ một **store revision** 64-bit tăng mỗi khi keyspace đổi, như đồng hồ logic toàn cụm. Mỗi key ghi `create_revision`, `mod_revision` và `version` (số lần sửa, về 0 khi xoá). [E5] Một transaction nhiều key chỉ tăng revision một lần. [E5]

### 3.2 Hai cây

- Trên đĩa: **B+tree bền** (bbolt, file `member/snap/db`), khoá là revision `(major, sub, type)`; xoá ghi **tombstone**. [E6][E7]
- Trong RAM: B-tree ánh xạ key người dùng tới các revision. Đọc: tra cây RAM lấy revision, rồi lấy giá trị từ B+tree. [E6]

bbolt là B+tree copy-on-write một writer, cùng họ thiết kế với [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|LMDB]] ◇.

### 3.3 WAL và snapshot

WAL của Raft nằm ở `member/wal/`, cắt file cỡ 64 triệu byte, mặc định giữ 5 file. bbolt lưu `consistent_index` là chỉ số WAL đã áp, để khi khởi động biết phát lại từ đâu. [E7] Số thay đổi giữa hai snapshot (`--snapshot-count`): trang tuning ghi 10 000 [E8], trang persistent storage ghi 100 000 [E7]; hai trang **mâu thuẫn**, hãy xem `etcd --help` của bản bạn chạy.

### 3.4 Txn

`Txn` là If/Then/Else nguyên tử; điều kiện so `version`, `create_revision`, `mod_revision` hoặc `value`. [E5] Đây là compare-and-swap, công cụ chính cho leader election và cấu hình lạc quan.

```bash
# chỉ ghi nếu chưa tồn tại (create_revision = 0)
etcdctl txn <<'TXN'
create("/leader") = "0"

put /leader node-a

get /leader

TXN
```

---

## 4. ZooKeeper: cây znode

- Cây **znode**, mỗi nút có dữ liệu và con; đọc ghi dữ liệu nguyên tử; mỗi nút có ACL. [Z3]
- **Ephemeral**: biến mất khi session kết thúc, không có con. **Sequential**: server nối số 10 chữ số tăng theo cha (số 4 byte có dấu, tràn sau 2147483647). Từ 3.5.3 có **container** và **TTL node**. [Z3]
- Dữ liệu znode bị giới hạn dưới 1M, thực tế nên chỉ cỡ kB. [Z3]
- **zxid** đánh thứ tự toàn cục; `version`, `cversion`, `aversion` dùng để cập nhật có điều kiện. [Z3]

---

### 4.1 Session: nhịp tim của ephemeral

Handle đi qua các trạng thái `CONNECTING` → `CONNECTED` → `CLOSED`; `CLOSED` chỉ xảy ra khi đóng chủ động hoặc lỗi không phục hồi được như session hết hạn hay lỗi xác thực. [Z5] Các điểm quyết định thiết kế:

- Client **đề nghị** session timeout, server trả giá trị được cấp, nằm trong khoảng **2 đến 20 lần `tickTime`**. [Z5] Đặt 1 giây trên server `tickTime` 2 giây không có tác dụng như bạn tưởng.
- Khi rảnh, client gửi `PING` giữ session. [Z5]
- **Mất kết nối khác hết hạn.** Thư viện tự nối sang server khác trong danh sách; đừng tạo session mới chỉ vì rớt kết nối. [Z5]
- **Cụm** quyết định hết hạn: không nghe gì trong trọn timeout thì xoá ephemeral node và báo watcher. Client bị hết hạn chỉ biết khi nối lại được. [Z5]

Hệ quả cho leader election: khi nhận `Disconnected`, leader nên **ngừng hành động** vì không biết session còn hay mất; chỉ khi `Expired` mới dựng session mới (khuyến nghị thiết kế của tôi ◇, dựa trên các điểm trên).

### 4.2 Lease của etcd

Lease có TTL; key gắn vào lease bị xoá khi lease hết hạn hoặc bị revoke, mỗi key sinh một sự kiện `DELETE`; client gia hạn qua stream `LeaseKeepAlive`. [E5] Khác ZooKeeper, lease **tách khỏi kết nối**: nhiều key gắn một lease, và một kết nối rớt không tự mất lease nếu keepalive kịp nối lại trong TTL. [E9]

| Câu hỏi | Ephemeral node | Lease |
|---|---|---|
| Gắn với | session | đối tượng lease riêng |
| Gia hạn | heartbeat của session | keepalive của lease |
| Thời hạn | 2–20 × tickTime | TTL lúc grant |
| Khi hết | xoá node, báo watch | xoá key, sự kiện DELETE |

---

## 5. Bảo đảm đọc

| | etcd | ZooKeeper |
|---|---|---|
| Ghi | strict serializable, bền [E4] | sequential consistency theo client, nguyên tử, bền [Z2] |
| Đọc mặc định | linearizable [E4] | cục bộ ở server đang nối, có thể cũ [Z2] |
| Đọc nhanh hơn | `serializable` (có thể cũ) [E4] | mặc định |
| Đọc mới nhất | mặc định | gọi `sync()` rồi đọc [Z2] |

ZooKeeper còn bảo đảm *single system image* (đổi server trong cùng session không thấy lùi) và độ trễ view có chặn cỡ hàng chục giây, **không** bảo đảm hai client thấy giống nhau tại cùng một thời điểm. [Z2] Xem [[concepts/consistency-models-spectrum]].

---

## 6. Watch

| | etcd | ZooKeeper |
|---|---|---|
| Kiểu | stream từ một revision, có thể trong quá khứ [E5] | one-time; từ 3.6.0 có persistent/recursive [Z4] |
| Thứ tự | theo revision, không trùng, nguyên tử theo revision [E4] | thấy sự kiện trước khi thấy dữ liệu mới [Z4] |
| Mất kết nối | nối tiếp từ revision cuối trong cửa sổ history [E4] | không nhận khi rớt; đăng ký lại khi nối [Z4] |
| Bỏ lỡ | khi revision đã bị compact thì watch bị huỷ [E5] | giữa lúc nhận và đặt lại watch có thể đổi nhiều lần [Z4] |

Watch của etcd **không** bảo đảm linearizability; hãy kiểm revision của sự kiện. [E4] ZooKeeper: watch là tín hiệu "đi đọc lại", không phải nhật ký thay đổi.

---

## 7. Những vấn đề hóc búa

### Vấn đề 1 — Giữ lock mà vẫn sai

![[Database-Mastery/assets/dbm-emb-05-lease-fencing.svg]]

**Hiện tượng.** Hai worker cùng ghi một tài nguyên dù chỉ một người "giữ lock".

**Cơ chế.** Lease có TTL; cụm thu hồi khi không nhận keepalive. [E5] TTL đo bằng thời gian vật lý ở cả hai phía, nên server có thể thu hồi trong khi client còn tưởng mình giữ. [E9] Tài liệu etcd nói thẳng lock API một mình không đủ loại trừ lẫn nhau. [E9] ZooKeeper tương tự: cụm quyết định session hết hạn và client chỉ biết **khi nối lại**. [Z5]

**Xử lý.** Dùng revision làm **fencing token**: thao tác ghi kèm điều kiện trên revision và lease, hệ đích từ chối token cũ. [E9] Với tài nguyên ngoài etcd (database, object storage), chính nó phải kiểm token; lock chỉ bảo vệ key trong etcd. [E9] Trong SQL: `UPDATE ... SET fence = :t WHERE id = :id AND fence < :t`. Xem [[Deep-Research-Articles/06-Lease-fencing-token-va-idempotency-cho-job-dai]].

**Giới hạn.** Không kiểm được token (gọi API bên thứ ba) thì chỉ còn idempotency key và đối soát.

### Vấn đề 2 — Đĩa chậm làm mất leader

**Hiện tượng.** Log có "failed to send out heartbeat on time", "apply request took too long"; leader đổi liên tục.

**Cơ chế.** `fsync` nằm trên đường ghi của đồng thuận; chậm thì lỡ heartbeat, timeout và bầu lại. [E8] Nguyên nhân thường là đĩa chậm, sau đó là thiếu CPU và mạng. [E3]

**Đo.** p99 `wal_fsync_duration_seconds` dưới 10 ms; p99 `backend_commit_duration_seconds` dưới 25 ms. [E3]

**Xử lý.** SSD riêng; `ionice` ưu tiên đĩa [E8]; cụm trải nhiều vùng thì `heartbeat-interval` (mặc định 100 ms) xấp xỉ RTT, `election-timeout` (mặc định 1000 ms) ít nhất 10 lần RTT theo trang tuning [E8] (FAQ ghi ít nhất 5 lần heartbeat interval [E3]). Mọi member dùng cùng giá trị. [E8] Tăng timeout đổi lấy phát hiện lỗi chậm hơn.

### Vấn đề 3 — `NOSPACE`: cụm ngừng nhận ghi

**Hiện tượng.** Mọi `put` lỗi `mvcc: database space exceeded` ◇.

**Cơ chế.** MVCC giữ mọi revision cho tới khi **compaction**; compaction giải phóng bên trong file nhưng không trả đĩa, cần **defrag**. Vượt quota (mặc định 2 GiB, khuyến nghị tối đa 8 GiB [E10]) thì phát alarm toàn cụm, chỉ còn đọc và xoá. [E11]

**Xử lý** [E11]:
```bash
rev=$(etcdctl endpoint status --write-out=json | grep -o '"revision":[0-9]*' | head -1 | cut -d: -f2)
etcdctl compact "$rev"
etcdctl defrag --cluster
etcdctl alarm disarm
```
Defrag **chặn đọc ghi** trên member đang làm [E11]: chạy từng member. Phòng ngừa: auto compaction (chế độ `periodic` giữ một cửa sổ thời gian, hoặc `revision`) [E11], cảnh báo ở ngưỡng dung lượng.

Lưu ý trang api_guarantees: compaction cũng rút ngắn cửa sổ nối lại của watch. [E4][E5]

### Vấn đề 4 — Watch bị huỷ và bão đọc lại

**Hiện tượng.** Controller sau khi rớt mạng lâu liên tục lỗi watch, hoặc hàng nghìn client cùng list lại.

**Cơ chế.** Revision bắt đầu đã bị compact, server trả `compact_revision` và huỷ watcher. [E5]

**Xử lý.** Mẫu chuẩn *list rồi watch*: đọc toàn bộ, ghi nhận revision R, watch từ R+1; gặp compacted thì làm lại từ đầu, có backoff và jitter.

### Vấn đề 5 — Herd effect và lỗi mơ hồ khi tạo node

**Hiện tượng.** Lock bị thả, cả nghìn client cùng thức; hoặc client tạo node xong không biết tên và kẹt hàng đợi.

**Cơ chế và xử lý** (công thức lock [Z6]):
1. Tạo node sequential ephemeral `locknode/guid-lock-`.
2. `getChildren` không watch; số nhỏ nhất thì giữ lock.
3. Không thì `exists` **chỉ trên node đứng ngay trước**, có watch; mất thì quay lại bước 2.

Mỗi node chỉ một người canh nên mỗi lần xoá đánh thức một người. Nếu `create` lỗi loại recoverable, node có thể đã được tạo: tìm lại theo GUID trong danh sách con. [Z6] Thư viện như Curator cài sẵn ◇.

### Vấn đề 6 — Đổi thành viên làm mất quorum

**Hiện tượng.** Thay node hỏng bằng cách "add trước, remove sau" và cụm chết.

**Cơ chế.** Thêm member làm tăng quorum ngay, kể cả khi member mới chưa chạy hoặc sai peer URL; member mới rỗng còn làm leader quá tải mạng. [E12]

**Xử lý.** `member remove` node hỏng **trước**, rồi add dưới dạng **learner** (nhận log, không bỏ phiếu), promote khi đã đuổi kịp. [E12]

### Vấn đề 7 — Dùng sai làm database

**Hiện tượng.** Nhét trạng thái nghiệp vụ, hàng đợi vào etcd; độ trễ tăng, đụng quota, và trong Kubernetes điều đó ảnh hưởng control plane.

**Cơ chế.** Mọi ghi đi qua một leader và được sao đầy đủ sang mọi member: thêm node không thêm thông lượng ghi. [E3]

**Xử lý.** Chỉ giữ metadata nhỏ, đổi ít: cấu hình, membership, leader, con trỏ. Dữ liệu lớn để nơi khác, lưu tham chiếu. [Z3]

---

## 8. Chọn etcd hay ZooKeeper

Trang so sánh của chính dự án etcd nêu ưu điểm của mình: reconfiguration động, MVCC, watch không âm thầm mất sự kiện, lease tách khỏi kết nối, gRPC; và khuyên ứng dụng mới chọn etcd. [E9] Đây là đánh giá **của một bên**. Thực tế lựa chọn thường do hệ đang dùng quyết định: Kubernetes đi với etcd; nhiều hệ hệ sinh thái Hadoop đi với ZooKeeper; Kafka 4.x đã bỏ ZooKeeper để dùng KRaft ◇.

---

## 9. Lab

> [!warning] Chưa chạy
> Không có etcd/ZooKeeper trong sandbox và lệnh cài gói bị chặn. Kết quả dưới là **kỳ vọng theo tài liệu**. Chỉ chạy trên cụm thử.

```bash
etcdctl put /cfg/a 1; etcdctl put /cfg/a 2
etcdctl get /cfg/a -w json        # xem create_revision, mod_revision, version=2
etcdctl watch /cfg/a --rev=2      # phát lại lịch sử
etcdctl compact <mod_revision hiện tại>
etcdctl watch /cfg/a --rev=2      # kỳ vọng lỗi compacted

etcdctl lease grant 10            # lấy lease id
etcdctl put /lock/x me --lease=<id>
sleep 12; etcdctl get /lock/x     # kỳ vọng rỗng
```

Thử thêm trên cụm 3 member: dừng 1 member (vẫn ghi được), dừng 2 (ghi và đọc linearizable lỗi, đọc `--consistency=s` vẫn trả).

---

## 10. Hiểu lầm thường gặp

> [!question]- "Có consensus nên lock an toàn"
> Consensus làm etcd nhất quán, không dừng được client bị pause. [E9]

> [!question]- "Đọc ZooKeeper luôn mới nhất"
> Không, trừ khi `sync()`. [Z2]

> [!question]- "Watch là message queue"
> Không: có cửa sổ history ở etcd, one-time ở ZooKeeper. [E5][Z4]

> [!question]- "Thêm node để nhanh hơn"
> Ghi chậm đi. [E3]

> [!question]- "Timeout nghĩa là ghi thất bại"
> Không biết được. [E4][Z2]

> [!question]- "Compaction giải phóng đĩa"
> Cần thêm defrag. [E11]

---

## 11. Tự kiểm tra

> [!question]- Câu 1. Cụm 4 member chịu được mấy lỗi?
> 1 (quorum 3), bằng cụm 3.

> [!question]- Câu 2. Client A ghi znode rồi nhắn B qua kênh khác; B đọc ra giá trị cũ. Sửa?
> B gọi `sync()` trước khi đọc.

> [!question]- Câu 3. Put timeout. Có nên retry mù?
> Chỉ khi idempotent; nếu không, đọc lại hoặc dùng Txn so `mod_revision`.

> [!question]- Câu 4. Vì sao watch tiền tụ trong lock ZooKeeper tốt hơn watch node cha?
> Mỗi sự kiện đánh thức đúng một người.

> [!question]- Câu 5. etcd báo NOSPACE, bạn defrag ngay mà không compact. Được gì?
> Gần như không thu hồi được vì revision cũ vẫn còn; compact trước, defrag, rồi disarm.

---

## 12. Checklist

- [ ] Cụm lẻ 3 hoặc 5 member, trải failure domain.
- [ ] Theo dõi p99 fsync WAL và backend commit, số lần đổi leader, dung lượng db so quota.
- [ ] Auto compaction bật; có lịch defrag lần lượt.
- [ ] Snapshot backup định kỳ (`etcdctl snapshot save`) và đã thử khôi phục. [E11]
- [ ] Mọi lock có fencing token được kiểm ở tài nguyên.
- [ ] Client xử lý kết quả mơ hồ, watch bị huỷ, session expired.

---

## 🔗 Liên quan

- Hub: [[Database-Mastery/00-Hub-Database-Mastery]]
- Trong nhánh: [[Database-Mastery/14-Embedded/EMB-03-LMDB-BTree-Copy-On-Write-Va-Mmap|EMB-03 LMDB]] · [[Database-Mastery/14-Embedded/EMB-02-RocksDB-LSM-Compaction-Column-Family-Va-Write-Stall|EMB-02 RocksDB]]
- Đồng thuận và lỗi: [[concepts/consensus-raft-paxos]] · [[concepts/consistency-models-spectrum]] · [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung|L1-18]]
- Dùng trong HA: [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA|REL-PG-21]] · [[Database-Mastery/09-OLAP/OLAP-04-Replication-Keeper-Va-Truy-Van-Phan-Tan|OLAP-04 Keeper]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| etcd 3.7, 3.7.1 | E1, E2 |
| Quorum, cỡ cụm, ngưỡng fsync/commit, cảnh báo | E3 |
| Bảo đảm, watch, kết quả mơ hồ | E4 |
| Revision, Txn, watch compacted, lease | E5 |
| B+tree và index RAM | E6 |
| WAL, bbolt, consistent_index | E7 |
| Heartbeat, election, đĩa, snapshot-count | E8 |
| Lock, fencing, so sánh ZooKeeper | E9 |
| Giới hạn request, quota | E10 |
| Compaction, defrag, NOSPACE, snapshot | E11 |
| Learner và đổi thành viên | E12 |
| ZooKeeper phiên bản, bảo đảm, data model, watch, session, recipe | Z1–Z6 |

- **E1** https://etcd.io/blog/2026/announcing-etcd-3.7/
- **E2** https://etcd.io/blog/2026/july-23-patch-release/
- **E3** https://etcd.io/docs/v3.6/faq/
- **E4** https://etcd.io/docs/v3.6/learning/api_guarantees/
- **E5** https://etcd.io/docs/v3.6/learning/api/
- **E6** https://etcd.io/docs/v3.6/learning/data_model/
- **E7** https://etcd.io/docs/v3.6/learning/persistent-storage-files/
- **E8** https://etcd.io/docs/v3.6/tuning/
- **E9** https://etcd.io/docs/v3.6/learning/why/
- **E10** https://etcd.io/docs/v3.6/dev-guide/limit/
- **E11** https://etcd.io/docs/v3.6/op-guide/maintenance/
- **E12** https://etcd.io/docs/v3.6/learning/design-learner/
- **Z1** https://zookeeper.apache.org/releases/
- **Z2** https://zookeeper.apache.org/doc/r3.10.0/developer/programmers-guide/consistency-guarantees
- **Z3** https://zookeeper.apache.org/doc/r3.10.0/developer/programmers-guide/data-model/
- **Z4** https://zookeeper.apache.org/doc/r3.10.0/developer/programmers-guide/watches/
- **Z5** https://zookeeper.apache.org/doc/r3.10.0/developer/programmers-guide/sessions/
- **Z6** https://zookeeper.apache.org/doc/r3.10.0/developer/recipes/

> Lưu ý trung thực: (1) Không chạy lab. (2) Có thể đã có bản vá etcd mới hơn E2. (3) Trang persistent storage đọc gần hết; con số snapshot-count mâu thuẫn với trang tuning. (4) Zab không được mô tả từ nguồn đã mở (◇). Các điểm ◇ khác: fsync trước khi ack, bbolt giống LMDB, chuỗi lỗi NOSPACE, Curator, KRaft. (5) Lệnh lab và lệnh lấy revision viết theo trí nhớ, chưa chạy.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/14-Embedded/EMB-04-DuckDB-Engine-Phan-Tich-Nhung|EMB-04 DuckDB: engine phân tích nhúng]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Giao dịch phân tán và đồng thuận|Giao dịch phân tán và đồng thuận]]:** ← [[Database-Mastery/06-Document/DOC-06-MongoDB-Transaction-Da-Tai-Lieu|DOC-06 MongoDB: transaction đa tài liệu]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
