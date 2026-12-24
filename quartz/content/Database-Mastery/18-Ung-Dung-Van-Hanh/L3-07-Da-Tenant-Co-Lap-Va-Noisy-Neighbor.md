---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 30 min
tags: [database, database-mastery, multi-tenancy, row-level-security, noisy-neighbor, sharding, postgresql, learning]
aliases: [Đa tenant, Multi-tenant database, Shared schema vs schema per tenant, Noisy neighbor]
---

# L3-07 — Đa tenant: schema chung, schema riêng, database riêng; cô lập và noisy neighbor

> **Bài này dành cho ai?** Bạn phải thiết kế tầng dữ liệu cho một hệ phục vụ nhiều khách hàng hoặc đơn vị độc lập, và cần biết mỗi mô hình **hỏng theo cách nào**.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]]. Cơ chế role, privilege và RLS của PostgreSQL đã có ở [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat]]; CDB/PDB của Oracle ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-12-Oracle-Multitenant-CDB-PDB-Va-Co-Lap-Tai-Nguyen]]. Bài này nói về **quyết định kiến trúc**.

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. "Cô lập" gồm những chiều nào, và mỗi mô hình che được chiều nào?
> 2. RLS không bảo vệ bạn trước những đường nào?
> 3. Vì sao khoá ngoại một cột cho phép tham chiếu chéo tenant?
> 4. Vài nghìn schema trong một database gây ra gì?
> 5. Chặn một tenant phá hiệu năng của tenant khác bằng gì, và cái gì PostgreSQL không làm được?
> 6. Di chuyển một tenant lớn ra chỗ riêng cần chuẩn bị từ đâu?

> [!summary] TL;DR
> 1. Tách riêng bốn chiều: **dữ liệu, hiệu năng, lỗi, vận hành**. Không mô hình nào rẻ mà mạnh cả bốn.
> 2. Bảng chung: `tenant_id` phải có trong khoá, index, FK, cache key; RLS là **lưới an toàn**, không thay thiết kế.
> 3. Schema/database riêng đổi rủi ro rò dữ liệu lấy chi phí catalog, migration và kết nối.
> 4. Noisy neighbor cần giới hạn ở **ứng dụng**; database chỉ chặn được một phần.
> 5. Thiết kế sẵn **đường chuyển tenant** ngay từ đầu.

---

## 0. Ẩn dụ: nhà ở

Ký túc xá chung phòng, căn hộ trong một toà, nhà liền kề, biệt thự riêng. Càng riêng thì hàng xóm càng ít ảnh hưởng, nhưng tiền và công bảo trì nhân theo số căn.

---

## 1. Bốn chiều cô lập và bốn mô hình

| Chiều | Câu hỏi |
|---|---|
| Dữ liệu | Một bug có thể làm tenant A đọc dữ liệu B không? |
| Hiệu năng | Job của A có làm B chậm không? |
| Lỗi | Hỏng, đầy đĩa, migration lỗi của A lan tới đâu? |
| Vận hành | Sao lưu, khôi phục, xoá, nâng cấp **một** tenant được không? |

![[Database-Mastery/assets/dbm-l3-07-01-bon-muc-co-lap.svg]]

Tài liệu kiến trúc của Azure xếp từ chia sẻ tới riêng: kho chung cho mật độ cao, chi phí thấp nhưng có trần thông lượng, noisy neighbor và khó đo theo tenant; sharding mở rộng tốt nhưng phức tạp định tuyến; database riêng cho cô lập mạnh, tuỳ biến và khôi phục từng tenant, đổi lại chi phí cao, cần tự động hoá và báo cáo chéo khó hơn. [M1] Họ cũng nói rõ có thể **trộn**: đa số dùng chung, tenant có yêu cầu đặc biệt được tách. [M1]

| Tiêu chí | Bảng chung | Schema riêng | Database riêng | Cụm riêng |
|---|---|---|---|---|
| Số tenant hợp lý | rất lớn | hàng trăm | hàng chục tới trăm | ít |
| Migration | một lần | N lần | N lần + N kết nối | N cụm |
| Báo cáo chéo tenant | dễ | `UNION` N schema | cần gom ra kho | cần gom ra kho |
| Tuỳ biến schema | khó | được (và thành nợ) | được | được |

Cột "số tenant hợp lý" là kinh nghiệm thiết kế, phụ thuộc số bảng và cách pool (nhận định, ◇).

---

## 2. Bảng chung: `tenant_id` đi hết đường

![[Database-Mastery/assets/dbm-l3-07-02-ngu-canh-tenant.svg]]

### 2.1 Khoá và index

```sql
CREATE TABLE doc(
  tenant_id int NOT NULL, id bigint NOT NULL, title text,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE doc_line(
  tenant_id int NOT NULL, id bigint NOT NULL, doc_id bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES doc(tenant_id, id));
```

Citus cũng đòi khoá chính và khoá ngoại chứa cột phân tán, và đặt cùng chỗ các hàng của một tenant để join, ràng buộc và giao dịch trong tenant chạy trên một node. [M2] Thiết kế khoá ghép từ đầu giữ cửa cho sharding.

**Lab (đã chạy).** PostgreSQL 16.16, 1 triệu sự kiện, một tenant chiếm 80%, một nghìn tenant nhỏ chia phần còn lại. Truy vấn 20 sự kiện mới nhất của tenant 500:

| Index | Block chạm | Hàng bị lọc bỏ |
|---|---|---|
| `(created_at)` | 486 (54 hit + 432 read) | 19 478 |
| `(tenant_id, created_at)` | 23 | 0 |

### 2.2 RLS

Bật RLS mà không có policy nghĩa là mặc định từ chối; superuser và role có `BYPASSRLS` luôn bỏ qua; chủ bảng bình thường cũng bỏ qua trừ khi `FORCE ROW LEVEL SECURITY`; kiểm tra unique, primary key, foreign key **luôn** bỏ qua RLS và tài liệu cảnh báo kênh rò gián tiếp; nhiều policy permissive kết hợp bằng `OR`. [M3]

```sql
CREATE POLICY t ON doc
  USING (tenant_id = nullif(current_setting('app.tenant', true), '')::int);
-- trong MỖI giao dịch:
SELECT set_config('app.tenant', '1', true);
```

**Lab (đã chạy).** Hai tenant, role `app` không phải chủ bảng:

```text
owner_r (chủ bảng)            count = 2      -- bỏ qua RLS
app, chưa đặt tenant          count = 0      -- fail closed
app, tenant 1 trong giao dịch chỉ thấy hàng của tenant 1
sau COMMIT                    count = 0      -- ngữ cảnh đã mất
```

Vì `set_config(..., true)` chỉ sống trong giao dịch, nó an toàn với pool theo transaction (REL-PG-45 có lab cho thấy `SET` mức session rò sang client khác).

---

## 3. Schema riêng và database riêng

### 3.1 Schema per tenant

Ứng dụng đặt `search_path` theo tenant. PostgreSQL phân tích lại prepared statement khi `search_path` đổi. [M4]

**Lab (đã chạy).**

```sql
SET search_path = t1; PREPARE q AS SELECT v FROM tbl2 WHERE id = 1; EXECUTE q;  -- tenant-1
SET search_path = t2; EXECUTE q;                                                -- tenant-2
```

Đúng ở đây, nhưng có kẽ: nếu sau đó một bảng cùng tên mới xuất hiện ở schema đứng **trước** trong `search_path`, statement không tự phân tích lại. [M4] Và nếu `search_path` là trạng thái session đi qua pooler thì nó rò như mọi `SET`: dùng `SET LOCAL`, hoặc ghi tên schema tường minh. Hibernate multi-tenant kiểu schema cần để ý cache cấp hai dùng chung, xem [[Database-Patterns/Hibernate-Performance-Deep-Dive]].

### 3.2 Giá của nhiều object

**Lab (đã chạy).** 1 000 schema × 10 bảng rỗng (khoá chính `bigint`, một cột `text`):

| | Trước | Sau |
|---|---|---|
| Kích thước database | 7,6 MB | **239 MB** (chưa có hàng dữ liệu nào) |
| Số hàng `pg_class` | 413 | 40 413 |
| Số hàng `pg_attribute` | — | 203 108 |
| `pg_dump -s` toàn bộ / một schema | — | ~1,0 s / ~0,3 s |

Bốn đối tượng cho mỗi bảng (bảng, index khoá chính, bảng TOAST và index của nó) giải thích con số ~40 nghìn. Hệ quả: catalog cache của mỗi backend lớn lên theo số object nó chạm (lab với 300 schema × 10 bảng: `CacheMemoryContext` khoảng 0,7 MB sau khi chạm 10 bảng, khoảng 20 MB sau khi chạm 3 000 bảng). Autovacuum và công cụ phải duyệt nhiều object hơn, migration phải lặp N lần (suy luận, ◇).

Về khoá: bảng khoá chia sẻ có chỗ cho trung bình `max_locks_per_transaction` object trên mỗi process; một giao dịch đơn lẻ được vượt nếu tổng còn chỗ. [M5] Trong lab (giá trị 64, `max_connections` 100), một giao dịch `ALTER` cả 10 000 bảng **vẫn thành công**; đừng coi đó là bảo đảm, khi nhiều phiên cùng giữ khoá có thể gặp `out of shared memory`. Migration nên đi **từng tenant một giao dịch**, ghi tiến độ để chạy tiếp được.

### 3.3 Database per tenant

Được catalog riêng, quyền `CONNECT` riêng và `pg_dump`/`pg_restore` từng tenant. Đổi lại: mỗi kết nối gắn với một database nên pool nhân theo số tenant; một kết nối chỉ truy cập được một database [M8]; WAL, buffer và PITR vật lý vẫn **chung cả cụm**: continuous archiving chỉ khôi phục được cả database cluster, không phải một phần [M9], nên muốn đưa riêng một database về quá khứ phải dựng cụm tạm rồi trích.

---

## 4. Noisy neighbor: cái gì chặn được

| Tài nguyên | Chốt trong PostgreSQL | Không chặn được |
|---|---|---|
| Kết nối | `CONNECTION LIMIT` theo role (thực thi xấp xỉ, không áp cho superuser) [M6] | theo tenant nếu mọi tenant dùng chung role |
| Thời gian câu lệnh | `statement_timeout` đặt theo role | tổng tải của nhiều câu ngắn |
| Đĩa tạm | `temp_file_limit` theo process [M7] | tổng nhiều process |
| Bộ nhớ | `work_mem` cho **mỗi** phép sort/hash [M7] | tổng bộ nhớ của một tenant |
| CPU, I/O | trang cấu hình tài nguyên không có quota theo database hay role [M7] | cần cgroup/cụm riêng |

**Lab (đã chạy).**

```sql
CREATE ROLE lim LOGIN CONNECTION LIMIT 1;
ALTER ROLE lim SET statement_timeout = '100ms';
```

```text
select pg_sleep(1)          -> ERROR: canceling statement due to statement timeout
kết nối thứ hai cùng lúc    -> FATAL: too many connections for role "lim"
```

Phần còn lại phải làm ở ứng dụng: rate limit và giới hạn đồng thời **theo tenant**, hàng đợi công bằng cho job nền, pool tách cho tenant lớn, phân trang có trần (throttling, rate limiting cũng là gợi ý của Azure [M1]). Với bảng chung, gắn `tenant_id` vào `application_name` hoặc comment SQL để quy trách nhiệm tải (nhận định, ◇).

---

## 5. Những vấn đề hóc búa

### 5.1 Ràng buộc đi xuyên RLS

**Hiện tượng.** RLS bật, vậy mà tenant 1 tạo được dòng trỏ tới tài liệu của tenant 2.

**Cơ chế.** Kiểm tra toàn vẹn bỏ qua RLS. [M3] Policy của `doc_line` chỉ nhìn `tenant_id` của chính dòng đó.

**Lab (đã chạy).** `doc(id PK)`, `doc_line.doc_id REFERENCES doc(id)`; id 20 thuộc tenant 2.

```text
app (tenant 1): INSERT doc_line(tenant_id, doc_id) VALUES (1, 20)  -> INSERT 0 1   !!
app (tenant 1): INSERT INTO doc VALUES (1, 20, 'x')                -> duplicate key "doc_pkey"  (lộ id đã tồn tại)
-- thay bằng FOREIGN KEY (tenant_id, doc_id) REFERENCES doc(tenant_id, id)
app (tenant 1): INSERT ... (1, 20)                                 -> violates foreign key constraint
```

**Xử lý.** FK và UNIQUE luôn bắt đầu bằng `tenant_id`; id khó đoán giảm dò nhưng không thay ràng buộc. **Phát hiện.** Truy vấn đối soát join cha–con lọc `child.tenant_id <> parent.tenant_id`.

### 5.2 Kết nối đúng, ngữ cảnh sai

**Hiện tượng.** Lâu lâu người dùng thấy dữ liệu của tổ chức khác. **Cơ chế.** Ngữ cảnh nằm ở session (`SET`), biến thread-local không được dọn, hoặc job async chạy với tenant của request trước; thread-local không tự sang thread khác: lab JDK 21 cho `null` trong virtual thread mới, còn thread trong pool vẫn giữ giá trị của task trước. Virtual thread và reactive chain vì thế cần truyền ngữ cảnh tường minh. **Xử lý.** Đặt tenant đầu **mỗi** giao dịch ở một điểm chặn duy nhất; thiếu tenant thì policy trả rỗng (mẫu `nullif(current_setting(...,true),'')`); test hai tenant xen kẽ trên pool kích thước 1. **Giới hạn.** RLS tin vào giá trị phiên: kẻ chạy được SQL tuỳ ý có thể tự `set_config` (lab: role thường tự đặt `app.tenant='2'` rồi đọc được hàng của tenant 2).

### 5.3 Cache và chỉ mục ngoài database quên tenant

**Cơ chế.** Cache key `doc:20`, index search không có filter, tên file theo id. RLS không đi theo dữ liệu đã rời database. **Xử lý.** Tenant là thành phần bắt buộc của mọi khoá; filter tenant được gắn ở lớp truy cập chứ không để từng caller nhớ. Xem [[Database-Mastery/00-Ban-Do/L0-03-Polyglot-Persistence-Ban-Ghi-Goc-Ban-Dan-Xuat]] và phần đa tenant của [[Database-Mastery/12-Vector/VEC-04-Van-Hanh-Filtered-Hybrid-Reindex-Da-Tenant]].

### 5.4 Tenant lệch làm plan sai cho số còn lại

**Hiện tượng.** Truy vấn nhanh với đa số, chậm khủng khiếp với tenant lớn (hoặc ngược lại). **Cơ chế.** Trong lab, `pg_stats` ghi tần suất của giá trị phổ biến nhất ≈ 0,80: tenant đó cần plan khác hẳn. Sau năm lần dùng custom plan, PostgreSQL so chi phí và có thể chuyển sang generic plan dùng chung cho mọi tenant. [M4] **Xử lý.** `plan_cache_mode = force_custom_plan` cho đường bị ảnh hưởng; partition hoặc tách tenant lớn; extended statistics khi các cột tương quan với tenant ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-32-Thong-Ke-Va-Uoc-Luong-Nang-Cao]]). **Phát hiện.** `auto_explain` kèm tenant trong log.

### 5.5 Migration N lần và trạng thái nửa vời

**Cơ chế.** Với 1 000 schema, một migration có thể thành công ở 700 rồi lỗi. Ứng dụng phiên bản mới gặp cả hai hình dạng. **Xử lý.** Expand/contract: mã chạy được với cả schema cũ và mới; bảng theo dõi phiên bản theo tenant; chạy theo đợt, canary trước; `lock_timeout` ngắn và thử lại ([[Database-Mastery/03-Relational/PostgreSQL/REL-PG-30-Nang-Cap-Va-Doi-Schema-Khong-Dung]]). Công cụ: [[Database-Patterns/Liquibase/Liquibase-04-Advanced-Enterprise]].

### 5.6 Khôi phục, xoá và di chuyển một tenant

**Cơ chế.** Ở bảng chung, dữ liệu một tenant rải khắp bảng và nằm trong cùng backup với mọi người. Khôi phục "tenant A về 10:00" nghĩa là dựng bản PITR tạm, trích hàng của A theo thứ tự FK, rồi hoà với thay đổi sau đó.

**Xử lý, chuẩn bị từ đầu:**

1. Mọi bảng có `tenant_id` (kể cả bảng con) để trích được bằng một điều kiện.
2. Id **duy nhất toàn cục** hoặc ghép tenant, để nhập sang cụm khác không đụng ([[Database-Patterns/Chon-Kieu-ID-He-Thong-Hien-Dai]]).
3. Bảng định tuyến `tenant → cụm` ngay cả khi chỉ có một cụm.
4. Quy trình chuyển: sao chép, đồng bộ thay đổi, chặn ghi ngắn, đối soát, đổi định tuyến.
5. Xoá lớn theo lô hoặc theo partition để tránh bloat; nhớ cả backup và bản dẫn xuất.

Partition theo `tenant_id` cho phép detach nhanh nhưng hàng nghìn partition có chi phí planning; (planning lâu hơn khi nhiều partition còn lại sau pruning, và mỗi session chạm partition nào thì nạp metadata của partition đó [M10]); thường chỉ tách riêng vài tenant lớn ([[Database-Mastery/02-Co-Che-Chung/L1-10-Partitioning-Va-Sharding]]).

---

## 6. Khung quyết định

1. Có yêu cầu pháp lý hay hợp đồng về tách vật lý, khoá mã hoá riêng, vùng dữ liệu riêng? → nhóm đó đi database/cụm riêng.
2. Số tenant lớn, mỗi tenant nhỏ, schema giống nhau? → bảng chung + khoá ghép + RLS.
3. Cần tuỳ biến schema thật sự? → xem lại: cột `jsonb` mở rộng thường rẻ hơn N schema ([[Database-Mastery/01-Nen-Tang-Quan-He/F-07-Mo-Hinh-Hoa-Phan-Cap-Va-Da-Hinh]]).
4. Vài tenant chiếm phần lớn tải? → mô hình lai, có bảng định tuyến.

---

## 7. Hiểu lầm thường gặp

> [!question]- "Bật RLS là xong phần cô lập"
> Không che chủ bảng, `BYPASSRLS`, kiểm tra ràng buộc [M3], cũng không che cache, search, log.

> [!question]- "Schema riêng thì hết noisy neighbor"
> Vẫn chung buffer, WAL, CPU, autovacuum worker.

> [!question]- "Database riêng thì khôi phục riêng dễ dàng"
> Logical dump thì được; PITR vật lý vẫn ở mức cụm [M9].

> [!question]- "`tenant_id` chỉ cần ở bảng gốc, bảng con suy ra qua join"
> Policy, index, trích dữ liệu và sharding đều cần cột đó tại chỗ.

---

## 8. Tự kiểm tra

> [!question]- Câu 1. Ứng dụng kết nối bằng chính role tạo bảng, RLS đã bật. Kết quả?
> Policy bị bỏ qua. Tách role chủ bảng và role chạy, hoặc dùng `FORCE`.

> [!question]- Câu 2. `UNIQUE(code)` trên bảng chung gây hai vấn đề gì?
> Hai tenant không dùng được cùng mã, và lỗi trùng cho biết tenant khác đã có mã đó.

> [!question]- Câu 3. 500 tenant, database riêng, mỗi pool tối thiểu 5 kết nối. Điều gì xảy ra?
> 2 500 kết nối, vượt xa mức hợp lý của một cụm; cần pooler ngoài, pool theo nhu cầu, hoặc đổi mô hình.

> [!question]- Câu 4. Thiếu `set_config` trong một đường code. Với policy ở mục 2.2 chuyện gì xảy ra?
> Đọc trả rỗng, ghi bị policy từ chối: fail closed, lỗi lộ sớm thay vì rò dữ liệu.

---

## 9. Checklist

- [ ] Đã viết yêu cầu cô lập theo đủ bốn chiều.
- [ ] Mọi PK/UNIQUE/FK/index chính của bảng tenant bắt đầu bằng `tenant_id`.
- [ ] Role chạy không phải chủ bảng, không superuser, không `BYPASSRLS`.
- [ ] Ngữ cảnh tenant đặt trong mỗi giao dịch; có test xen kẽ hai tenant.
- [ ] Cache, search, file, log mang tenant.
- [ ] Có giới hạn tải theo tenant ở ứng dụng và số đo tải theo tenant.
- [ ] Đã tập: xuất, khôi phục, xoá và chuyển một tenant.

---

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-25-Bao-Mat]] · [[Database-Mastery/03-Relational/PostgreSQL/REL-PG-31-Extension-PostGIS-Partman-Cron-FDW-Citus]]
- [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout]] · [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-01-Driver-Wire-Protocol-Prepared-Statement-Pipeline]]
- Bài cũ: [[Database-Patterns/PostgreSQL/10-Sharding-When-Why-Pitfalls]] · [[concepts/zero-trust-architecture]]

---

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Các mức cô lập, noisy neighbor, đánh đổi database riêng, trộn mô hình | M1 |
| Citus: khoá chứa cột phân tán, colocation | M2 |
| Quy tắc RLS | M3 |
| Phân tích lại khi `search_path` đổi; custom/generic plan | M4 |
| Ý nghĩa `max_locks_per_transaction` | M5 |
| `CONNECTION LIMIT` | M6 |
| `temp_file_limit`, `work_mem`, không có quota CPU/IO theo role trên trang đã đọc | M7 |
| Một kết nối chỉ vào một database | M8 |
| PITR ở mức cả cluster | M9 |
| Chi phí nhiều partition | M10 |
| Kết quả lab | Tự chạy ngày 2026-12-24 |

### Nguồn (đã mở ngày 2026-12-24)

- **M1** — Azure Architecture Center, *Storage and data in multitenant solutions*: https://learn.microsoft.com/en-us/azure/architecture/guide/multitenant/approaches/storage-data
- **M2** — Citus, *Multi-tenant Applications*: https://docs.citusdata.com/en/stable/use_cases/multi_tenant.html
- **M3** — https://www.postgresql.org/docs/current/ddl-rowsecurity.html
- **M4** — https://www.postgresql.org/docs/current/sql-prepare.html
- **M5** — https://www.postgresql.org/docs/current/runtime-config-locks.html
- **M6** — https://www.postgresql.org/docs/current/sql-createrole.html
- **M7** — https://www.postgresql.org/docs/current/runtime-config-resource.html
- **M8** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/manage-ag.sgml
- **M9** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/backup.sgml
- **M10** — https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/doc/src/sgml/ddl.sgml

> [!note] Ghi chú phiên bản và lưu ý trung thực (kiểm tra ngày 2026-12-24)
> - Lab chạy PostgreSQL 16.16. Tài liệu `current` mới hơn; mặc định `max_locks_per_transaction` trên trang là 128 còn bản 16 trong lab là 64.
> - Số đo block, kích thước và thời gian `pg_dump` phụ thuộc bản, cấu hình và máy.
> - ◇ còn lại là nhận định thiết kế: ngưỡng số tenant ở mục 1, tác động vận hành của catalog lớn lên autovacuum và công cụ, biện pháp ở tầng ứng dụng. Khung quyết định mục 6 cũng là nhận định.
> - Không chạy lab Citus, Oracle hay MySQL.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-04-Ranh-Gioi-Transaction-Retry-Idempotency-Timeout|L3-04 Ranh giới transaction ở ứng dụng: retry, idempotency, timeout, optimistic lock]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-08-Kiem-Thu-Voi-Database|L3-08 Kiểm thử với database: container, dữ liệu mẫu, migration và đồng thời]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Bảo mật|Bảo mật]]:** ← [[Database-Mastery/18-Ung-Dung-Van-Hanh/L3-15-Bao-Mat-Du-Lieu|L3-15 Bảo mật dữ liệu: xác thực, phân quyền, mã hoá, masking, audit]]
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
