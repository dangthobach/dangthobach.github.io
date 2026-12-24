---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 33 min
tags: [database, database-mastery, l3, kubernetes, operator, statefulset, storage, cloudnativepg, ha]
aliases: [Database trên Kubernetes, Operator database, CloudNativePG, StatefulSet database]
---

# L3-17 — Database trên Kubernetes: operator, storage, khi nào nên và không nên

> **Bài này dành cho ai?** Bạn chạy ứng dụng trên Kubernetes thành thạo và đang cân nhắc đưa database vào cùng cluster.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], tầng L3. Ví dụ operator là CloudNativePG (PostgreSQL); cơ chế Kubernetes áp dụng chung.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. `StatefulSet` hứa gì và **không** hứa gì cho một database?
> 2. Vì sao node mất mạng thì Pod database không tự chạy lại ở nơi khác?
> 3. Operator làm được gì mà manifest không làm được?
> 4. Nên dùng volume mạng hay đĩa local?
> 5. Memory limit đặt sai gây ra chuyện gì với PostgreSQL?
> 6. Khi nào nên dùng dịch vụ managed hoặc VM thay vì Kubernetes?

> [!summary] TL;DR (7 dòng)
> 1. `StatefulSet` cho **danh tính và volume ổn định**, không biết gì về primary, replication, failover hay backup.
> 2. Operator là controller mã hoá tri thức vận hành vào vòng reconcile quanh custom resource.
> 3. Phát hiện lỗi qua Kubernetes không phân biệt được "node chết" và "node mất mạng": cần lease/fencing.
> 4. Nhân bản ở tầng database + volume riêng mỗi instance là mô hình shared-nothing.
> 5. Đặt `requests = limits` (QoS Guaranteed) và tính bộ nhớ theo cgroup.
> 6. Backup phải nằm **ngoài** cluster và ngoài vòng đời volume.
> 7. Kubernetes không xoá đi công việc DBA; nó đổi chỗ công việc đó.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> **CloudNativePG 1.31.0** phát hành 2026-12-10 (cùng 1.30.3); 1.31 hỗ trợ PostgreSQL 19 và là bản minor cuối còn hỗ trợ Barman Cloud native [REL]. Tài liệu CNPG tôi đọc là nhánh `main`, đã mô tả việc gỡ Barman Cloud native ở 1.32.0 [CBK], nên có thể đi trước bản 1.31. Tài liệu Kubernetes là nhánh `main` của `kubernetes/website`. **Không chạy lab trên cluster thật** cho bài này.

---

## 0. Ẩn dụ: thuê căn hộ cho một người cần két sắt

Kubernetes giống toà nhà chung cư dịch vụ: người thuê (Pod) có thể được chuyển phòng bất cứ lúc nào. Ứng dụng stateless xách vali là đi. Database mang theo một két sắt nặng (dữ liệu): chuyển phòng nghĩa là phải chuyển két, hoặc dựng két mới rồi chép lại đồ. Và tuyệt đối không được để hai người cùng tin mình là chủ két.

---

## 1. Các viên gạch của Kubernetes

### 1.1 StatefulSet

Mỗi Pod có số thứ tự, tên mạng ổn định và volume riêng tạo từ `volumeClaimTemplates`; danh tính đi theo Pod dù được lập lịch lại ở node nào [STS]. Xoá Pod hay StatefulSet **không** xoá PersistentVolume đi kèm [STS]. Mặc định `OrderedReady` tạo và thay Pod tuần tự; khi một rollout không bao giờ Ready, StatefulSet dừng lại và có thể phải can thiệp tay [STS].

StatefulSet không biết Pod nào là primary, không biết replica trễ bao nhiêu, không biết promote.

### 1.2 Volume

| Khái niệm | Điều cần nhớ |
|---|---|
| `reclaimPolicy` | StorageClass không ghi thì mặc định `Delete` [SC]: xoá PVC là xoá luôn đĩa |
| `Retain` | Giữ lại để thu hồi thủ công [PV] |
| `volumeBindingMode: WaitForFirstConsumer` | Hoãn cấp volume tới khi Pod được lập lịch, để volume cùng zone/node với Pod [SC] |
| `allowVolumeExpansion` | Cần bật trên StorageClass mới mở rộng được volume [SC] |

Với database production: StorageClass riêng, `Retain`, `WaitForFirstConsumer`, cho mở rộng.

### 1.3 Gián đoạn

Kubernetes phân biệt gián đoạn **tự nguyện** (drain, nâng cấp, xoá) và **không tự nguyện** (hỏng phần cứng, kernel panic). `PodDisruptionBudget` giới hạn gián đoạn tự nguyện đi qua Eviction API (ví dụ `kubectl drain`); xoá thẳng Pod hay Deployment thì bỏ qua PDB [DIS]. PDB không cứu được node chết.

Khi node cạn tài nguyên, kubelet tự đuổi Pod, **không** tôn trọng PDB; ngưỡng cứng thì kết thúc ngay không ân hạn [EV]. Thứ tự đuổi dựa trên việc dùng có vượt request không, Pod priority, và mức vượt; Pod `Guaranteed` (và `Burstable` dùng dưới request) bị đuổi sau cùng [EV].

---

## 2. Operator

Operator pattern dùng custom resource và controller để mã hoá điều một người vận hành làm: triển khai, sao lưu, khôi phục, nâng cấp [OP].

![[Database-Mastery/assets/dbm-l3-17-01-kien-truc-operator.svg]]

```yaml
# Phác thảo: kiểm với đúng phiên bản CRD bạn cài
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: orders }
spec:
  instances: 3
  storage:    { storageClass: fast-retain, size: 200Gi }
  walStorage: { storageClass: fast-retain, size: 20Gi }
  resources:
    requests: { cpu: "4", memory: 16Gi }
    limits:   { cpu: "4", memory: 16Gi }
  postgresql:
    parameters: { shared_buffers: "4GB" }
    synchronous: { method: any, number: 1, dataDurability: required }
```

CloudNativePG **không dùng StatefulSet**; nó quản lý PVC trực tiếp [CST]. Lý do thiết kế kiểu này: operator cần chọn replica nào được lên, thay volume nào, khởi động lại theo thứ tự nào, là những quyết định mà controller tổng quát không có. Nó tạo service `-rw` và tự chuyển sang primary mới khi failover [CAR].

WAL có thể đặt trên volume riêng bằng `walStorage`; một khi đã thêm thì không gỡ được [CST].

---

## 3. Storage: mạng hay local

CloudNativePG nhân bản **ở tầng ứng dụng** (physical replication dựa trên WAL) và khuyến nghị không nhân bản thêm ở tầng storage; kiến trúc khuyến nghị là shared-nothing: mỗi instance một node, một volume riêng, trải trên 3 availability zone [CAR]. Tài liệu cũng cho rằng local storage cho hiệu năng cao và ổn định hơn volume mạng, đặc biệt với database lớn, ghi nhiều [CST].

| | Volume mạng (cloud block, Ceph…) | Đĩa local |
|---|---|---|
| Node chết | Có thể gắn lại volume vào node khác | Dữ liệu trên node đó coi như mất; dựng replica mới |
| Throughput, latency | Có giới hạn riêng, dao động tăng khi chia sẻ I/O [CST] | Cao và dễ đoán hơn [CST]; vẫn phải đo `fsync` |
| Dựng lại instance | Không cần nếu gắn lại được | Chép lại toàn bộ dữ liệu |
| Nhân đôi bản sao | 3 instance × 3 bản của storage = 9 bản | 3 bản |

Dù chọn gì, đo trước: tài liệu khuyên đo storage bằng `fio` rồi database bằng `pgbench` [CST] ([[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-14-Benchmark-Va-Capacity-Planning]]). Đặc biệt phải biết volume có tôn trọng `fsync` không ([[Database-Mastery/02-Co-Che-Chung/L1-15-Phan-Cung-Va-He-Dieu-Hanh-Duoi-Database]]).

**Snapshot.** CNPG hỗ trợ backup bằng Volume Snapshot của CSI, hoặc ra object storage (plugin Barman Cloud). Object storage luôn đòi WAL archiving và có retention policy; snapshot nhanh khôi phục hơn cho database rất lớn, nhưng vẫn nên bật WAL archiving [CBK].

---

## 4. Tài nguyên

`limits.cpu` được cưỡng chế bằng **throttling**: hết quota trong chu kỳ thì phải đợi chu kỳ sau. `limits.memory` được cưỡng chế bằng **OOM kill** khi kernel thấy áp lực bộ nhớ [RES]. Cả hai đều rất xấu với database: throttle đúng lúc đang giữ lock làm mọi người chờ; kill một backend làm PostgreSQL phải khởi động lại toàn bộ để bảo vệ shared memory ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-20-Kien-Truc-Process-Va-Bo-Nho]]).

CNPG khuyên QoS **Guaranteed** (request bằng limit cho cả CPU và memory); khi đó operator đặt `PG_OOM_ADJUST_VALUE` để postmaster giữ điểm OOM rất thấp còn backend con về 0, nên OOM killer giết backend trước postmaster [CRE]. Đây là áp dụng đúng khuyến nghị của PostgreSQL về OOM score [RUN].

Bộ nhớ tính cho cgroup gồm cả bộ nhớ anonymous của tiến trình (chi phí mỗi backend, `work_mem × số thao tác`, `maintenance_work_mem`), shared memory (`shared_buffers`) và **page cache** phát sinh bởi container [CGV2]. Page cache thu hồi được, nhưng kubelet tính `active_file` là đang dùng khi quyết định eviction [EV]. Công thức ngân sách xem [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-42-Cau-Hinh-Server-Va-He-Dieu-Hanh]].

---

## 5. Những vấn đề hóc búa

### 5.1 "Node chết" hay "node mất mạng"?

![[Database-Mastery/assets/dbm-l3-17-02-node-mat-lien-lac.svg]]

**Hiện tượng.** Node chứa database không trả lời; Pod kẹt `Terminating`/`Unknown`, không có Pod thay.
**Nguyên nhân.** Control plane không biết tiến trình trên node đó còn chạy hay không. StatefulSet đảm bảo *at most one* Pod cho mỗi danh tính; xoá ép (force delete) có thể phá đảm bảo đó và gây split-brain trên hệ dựa quorum [FD]. Pod không tự bị xoá khi node unreachable [FD].
**Cách xử lý của Kubernetes.** Xác nhận node đã tắt hẳn rồi xoá Node object, hoặc gắn taint `node.kubernetes.io/out-of-service` để Pod bị xoá và volume được detach; tài liệu yêu cầu phải kiểm node đã tắt trước khi gắn [NS].
**Hiểu lầm nguy hiểm.** `kubectl delete pod --force --grace-period=0` để "cho nó chạy lại". Lệnh đó xoá **bản ghi** khỏi API, không giết được tiến trình trên node mất liên lạc.

### 5.2 Ai được làm primary

**Hiện tượng.** Sau phân vùng mạng, hai instance cùng nhận ghi.
**Nguyên nhân.** Bầu người mới mà chưa chắc người cũ đã dừng (xem [[Database-Mastery/02-Co-Che-Chung/L1-18-Mo-Hinh-Loi-Va-Kiem-Chung]]).
**Cơ chế của CNPG.** Một Kubernetes `Lease` phải được instance giành và giữ trước khi promote [CFO]. Primary không gia hạn được lease **và** mất liên lạc với một phần cụm sẽ bị dừng (*primary isolation*, bật mặc định); với mặc định, yêu cầu tắt đến khoảng 10–13 giây sau lần gia hạn cuối, lease dài 15 giây [CIM][CFO].
**Giới hạn còn lại, do chính tài liệu nêu.** Nếu instance manager bị **treo**, nó không gia hạn cũng không tự kiểm tra, trong khi PostgreSQL vẫn chạy; khi đó hai primary có thể cùng tồn tại và fencing cũng không giúp vì nó dựa vào chính tiến trình đang treo [CFO]. Tắt `isolationCheck` thì primary cô lập không bị dừng [CIM].
Đừng promote tay khi instance manager của primary đang treo mà chưa chắc PostgreSQL ở đó đã dừng [CFO].
**Phát hiện.** So timeline và LSN giữa các instance; CNPG 1.31 có báo cáo replica phân nhánh [REL].

### 5.3 Failover tự động và mất giao dịch

**Hiện tượng.** Sau failover, vài giao dịch đã `COMMIT` biến mất.
**Nguyên nhân.** Nhân bản bất đồng bộ; hoặc đồng bộ nhưng instance được chọn không phải standby đã nhận dữ liệu.
**Đánh đổi.** `dataDurability: required` (mặc định khi khai báo `synchronous`) chỉ coi giao dịch đã commit khi đủ standby xác nhận, nên thiếu standby thì **ghi bị dừng**; `preferred` ưu tiên tự hồi phục hơn độ bền [CRP]. *Failover quorum* (tuỳ chọn, phải bật `failoverQuorum: true`) chỉ cho promote khi operator xác nhận được ứng viên có đủ dữ liệu commit đồng bộ, nếu không thì không failover; nó không áp dụng cho switchover [CFO].
**Bài học.** RPO=0 đòi chấp nhận có lúc không ghi được. Xem [[Database-Mastery/03-Relational/So-Sanh/REL-X-05-HA-Va-Failover-Mat-Du-Lieu-RPO-RTO]].

### 5.4 Drain và nâng cấp node

**Hiện tượng.** Nâng cấp cluster Kubernetes treo ở node chứa database, hoặc ngược lại drain đuổi primary giữa giờ cao điểm.
**Nguyên nhân.** PDB chặn eviction; hoặc PDB bị tắt. Với volume local, Pod không thể chạy ở node khác với dữ liệu cũ.
**Xử lý.** CNPG tạo hai PDB cho mỗi Cluster và khuyên để bật ở production [CKU]. Switchover có chủ đích trước, rồi drain từng node, đợi replica đuổi kịp mới sang node kế. Trong node maintenance window (`nodeMaintenanceWindow`), `reusePVC` quyết định đợi node quay lại để dùng lại PVC hay dựng instance mới bằng streaming replication [CKU].

### 5.5 Đĩa đầy

**Hiện tượng.** Pod CrashLoop vì hết dung lượng; không khởi động được để dọn.
**Nguyên nhân.** WAL bị giữ (slot, archive lỗi), tăng trưởng dữ liệu. CNPG quản replication slot cho các replica HA để giữ WAL cần thiết trên primary [CRP], nên replica chết lâu có thể làm WAL phình ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-40-Playbook-Su-Co-Production]]).
**Xử lý.** `allowVolumeExpansion`, cảnh báo sớm theo tốc độ tăng, volume WAL riêng, theo dõi archive.

### 5.6 Một manifest sai xoá cả cụm

**Hiện tượng.** GitOps prune xoá custom resource; PVC bị dọn theo; `reclaimPolicy: Delete` xoá đĩa.
**Nguyên nhân.** Vòng đời dữ liệu bị buộc vào vòng đời object Kubernetes.
**Xử lý.** `Retain`; chặn prune cho resource database; quyền RBAC tách riêng; backup ngoài cluster, ở tài khoản/khu vực khác; **diễn tập** dựng lại cụm từ object storage vào cluster trống. Operator cũng là phần mềm: đọc release notes và thử nâng cấp ở môi trường khác trước.

---

## 6. Nên hay không nên

| Điều kiện | Nghiêng về |
|---|---|
| Đội đã vận hành stateful trên K8s, có người hiểu cả database lẫn K8s | K8s + operator |
| Nhiều cụm nhỏ/vừa, cần tự phục vụ, môi trường dev/test | K8s + operator |
| On-prem, không có dịch vụ managed, hạ tầng đã chuẩn hoá trên K8s | K8s + operator với local storage, node dành riêng |
| Cloud có dịch vụ managed đáp ứng RPO/RTO và chi phí | Managed |
| Một database rất lớn, rất nhạy latency, ít thay đổi | VM/bare metal chuyên dụng |
| Đội chưa từng restore một cụm, chưa có on-call | **Chưa** tự vận hành database, dù ở đâu |
| Engine chỉ có operator non trẻ hoặc không còn bảo trì | Không K8s |

Trước khi quyết định, chạy đủ bài diễn tập: tắt nguồn node primary; cắt mạng node (không tắt); làm đầy volume; xoá nhầm PVC của một replica; khôi phục PITR vào namespace mới; nâng cấp operator; nâng cấp Kubernetes.

---

## 7. Lab

> [!info] Chưa chạy
> Sandbox của tôi không dựng cluster Kubernetes cho bài này. Các lệnh dưới đây là kịch bản đề xuất; kết quả là **kỳ vọng theo tài liệu**, không phải quan sát.

```bash
kubectl get cluster,pods,pvc,pdb -l cnpg.io/cluster=orders
kubectl cnpg status orders                 # plugin kubectl
# Ghi liên tục và đánh số từng giao dịch đã được xác nhận, rồi:
kubectl delete pod orders-1                # kỳ vọng: restart hoặc failover
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data
# Sau mỗi kịch bản: đếm xem số nào đã xác nhận mà không còn (đo RPO), đo thời gian ghi lại được (RTO)
```

Phép đo đáng tin nhất là phía client: ghi số tăng dần, lưu lại số đã nhận `COMMIT`, đối chiếu sau sự cố.

---

## 8. Hiểu lầm thường gặp

> [!question]- "Kubernetes tự khởi động lại Pod nên database có HA"
> Khởi động lại không phải failover, và khi node mất liên lạc thì StatefulSet cố ý không tạo Pod thay [FD].

> [!question]- "Có replica thì không cần backup"
> Replica sao chép cả lệnh `DROP TABLE`.

> [!question]- "PDB bảo vệ database khỏi sự cố"
> Chỉ giới hạn gián đoạn tự nguyện qua Eviction API [DIS].

> [!question]- "Không đặt CPU limit hay đặt đều như nhau"
> Limit gây throttling; request bằng limit cho QoS Guaranteed [RES][CRE]. Đo latency p99 và số liệu throttling trước khi chọn.

---

## 9. Tự kiểm tra

> [!question]- Câu 1. Xoá StatefulSet có mất dữ liệu không?
> PVC/PV không tự bị xoá theo mặc định [STS]. Nhưng nếu sau đó xoá PVC và `reclaimPolicy` là `Delete`, đĩa mất [SC].

> [!question]- Câu 2. 3 instance, `number: 1`, `dataDurability: required`, mất 2 replica. Chuyện gì xảy ra?
> Primary không còn standby để xác nhận, giao dịch ghi bị treo.

> [!question]- Câu 3. Vì sao phải xác nhận node đã tắt trước khi gắn taint `out-of-service`?
> Taint làm Pod bị xoá ép và volume detach ngay; nếu node còn chạy, hai nơi có thể cùng dùng dữ liệu hoặc cùng nhận ghi [NS][FD].

> [!question]- Câu 4. Vì sao local storage hợp với nhân bản tầng database?
> Bản sao đã có ở instance khác; thêm nhân bản ở storage chỉ tăng latency ghi và số bản.

---

## 10. Checklist

- [ ] StorageClass `Retain`, `WaitForFirstConsumer`, mở rộng được; đã đo `fsync`.
- [ ] 3 instance trải node/zone (anti-affinity), node dành riêng nếu cần.
- [ ] `requests = limits`; `shared_buffers` khớp memory limit.
- [ ] Đồng bộ hay bất đồng bộ được chọn theo RPO đã viết ra.
- [ ] Backup + WAL archive ra ngoài cluster; đã restore thử vào cluster trống.
- [ ] PDB bật; quy trình drain có switchover.
- [ ] Runbook node mất liên lạc ghi rõ cách xác nhận node đã tắt.
- [ ] Cảnh báo: replica lag, archive lỗi, dung lượng, phân nhánh timeline, throttling.

---

## Chuỗi tri thức liên quan

- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-21-Replication-Va-HA]]
- [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-23-Backup-Va-PITR]]
- [[Database-Mastery/02-Co-Che-Chung/L1-09-Replication]]

---

## Bảng: khẳng định → nguồn

| Khẳng định | Nguồn |
|---|---|
| Danh tính, volume, thứ tự, PV không bị xoá | STS |
| At most one, force delete, node unreachable | FD |
| Non-graceful shutdown, taint | NS |
| Reclaim, binding mode, expansion | SC, PV |
| Gián đoạn, PDB | DIS |
| Node-pressure eviction | EV |
| CPU throttling, OOM | RES |
| Operator pattern | OP |
| Shared-nothing, nhân bản tầng ứng dụng, service -rw | CAR |
| Không dùng StatefulSet, local và network storage, walStorage, fio/pgbench | CST |
| Lease, isolation, giới hạn khi treo, failover quorum | CFO, CIM |
| Đồng bộ, dataDurability, slot | CRP |
| Backup | CBK |
| QoS, OOM score | CRE, RUN |
| PDB của CNPG, reusePVC | CKU |
| Phiên bản CNPG 1.31.0 | REL |
| Page cache tính vào cgroup | CGV2, EV |

## Danh mục nguồn

- **STS** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/controllers/statefulset.md
- **FD** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/tasks/run-application/force-delete-stateful-set-pod.md
- **NS** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/cluster-administration/node-shutdown.md
- **PV** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/storage/persistent-volumes.md
- **SC** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/storage/storage-classes.md
- **DIS** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/workloads/pods/disruptions.md
- **EV** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/scheduling-eviction/node-pressure-eviction.md
- **RES** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/configuration/manage-resources-containers.md
- **OP** — https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/extend-kubernetes/operator.md
- **CAR** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/architecture.md
- **CST** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/storage.md
- **CFO** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/failover.md
- **CIM** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/instance_manager.md
- **CRP** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/replication.md
- **CBK** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/backup.md
- **CRE** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/resource_management.md
- **CKU** — https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/main/docs/src/kubernetes_upgrade.md
- **RUN** — PostgreSQL, *Linux Memory Overcommit*: https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/runtime.sgml
- **REL** — https://www.postgresql.org/about/news/cloudnativepg-1310-and-1303-released-3480/
- **CGV2** — https://raw.githubusercontent.com/torvalds/linux/master/Documentation/admin-guide/cgroup-v2.rst

> [!note] Lưu ý trung thực
> (1) Không chạy lab; YAML là phác thảo chưa apply thử. (2) So sánh local/mạng chỉ dựa trên nhận định của tài liệu CNPG, không có số đo `fsync`. (3) Con số 3×3 = 9 bản giả định storage nhân ba, tuỳ sản phẩm. (4) Bảng "nên hay không nên" là phán đoán của tác giả. (5) Tài liệu CNPG đọc ở nhánh `main`; ngày 2026-12-24 các trang architecture, storage, failover, instance_manager, replication, resource_management, kubernetes_upgrade ở nhánh `release-1.31` giống hệt `main` (trang backup khác). Bản bạn cài có thể khác, hãy đối chiếu đúng tag. (6) Bài chỉ xét CNPG; operator của MySQL, MongoDB, Kafka… có thiết kế khác.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-16-Vong-Doi-Du-Lieu|L3-16 Vòng đời dữ liệu: retention, archival, xoá theo quy định, tiering]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-19-Di-Chuyen-Du-Lieu-Giua-Hai-He|L3-19 Di chuyển dữ liệu giữa hai hệ: dual write, backfill, đối soát, cutover]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Cloud, serverless và vận hành hạ tầng|Cloud, serverless và vận hành hạ tầng]]:** ← [[Database-Mastery/15-Cloud/CLOUD-04-Multi-Region-Va-Global-Database|CLOUD-04 Multi-region và global database]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-12-Kien-Truc-HA-Failover-Quorum-Fencing|L3-12 Kiến trúc HA: failover tự động, quorum, fencing, proxy và service discovery]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
