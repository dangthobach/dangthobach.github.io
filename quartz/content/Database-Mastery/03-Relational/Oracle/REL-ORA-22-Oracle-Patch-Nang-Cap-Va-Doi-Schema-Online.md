---
type: guide
domain: database
status: active
created: 2026-12-24
updated: 2026-12-24
source_checked: 2026-12-24
difficulty: ⭐⭐⭐⭐
estimated-read: 35 min
tags: [database, database-mastery, oracle, relational, patching, upgrade, autoupgrade, online-ddl, redefinition, edition-based-redefinition, learning]
aliases: [Oracle Release Update datapatch, AutoUpgrade, DBMS_REDEFINITION, DDL_LOCK_TIMEOUT, Edition-Based Redefinition]
---

# REL-ORA-22 — Patch, nâng cấp và đổi schema online

> **Bài này dành cho ai?** Bạn chịu trách nhiệm cho một hệ Oracle chạy 24/7: phải vá lỗi, lên release mới và đổi bảng trăm triệu hàng mà không làm ứng dụng đứng.
> Thuộc series [[Database-Mastery/00-Hub-Database-Mastery]], track Oracle. Nền: [[Database-Mastery/03-Relational/Oracle/REL-ORA-03-Oracle-Redo-Khoa-Va-Optimizer|REL-ORA-03]] (khoá TM/TX), [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09]] (giữ plan), [[Database-Mastery/03-Relational/Oracle/REL-ORA-11-Oracle-PLSQL-Package-Cursor-Bulk-Va-Giao-Dich|REL-ORA-11]] (invalidation).

> [!question] Đọc xong bạn trả lời được 6 câu này
> 1. Vì sao thay binary xong vẫn chưa phải là đã vá?
> 2. `COMPATIBLE` chặn đường lui ở điểm nào?
> 3. Một câu `ALTER TABLE` chỉ sửa dictionary vẫn làm treo hệ thống bằng cách nào?
> 4. `DBMS_REDEFINITION` giữ bảng tạm khớp bảng gốc ra sao?
> 5. Edition-Based Redefinition làm được gì mà online DDL không làm được?
> 6. Phương án nâng cấp nào cần license thêm?

> [!summary] TL;DR
> 1. Bản vá có hai nửa: binary trong Oracle home và SQL trong dictionary (`datapatch`).
> 2. AutoUpgrade có các chế độ `analyze`, `fixups`, `deploy`, `upgrade`; chỉ `deploy` tự tạo guaranteed restore point.
> 3. Nâng `COMPATIBLE` là một chiều: không hạ được, không downgrade, không flashback về restore point.
> 4. `DDL_LOCK_TIMEOUT` mặc định 0: DDL gặp khoá là lỗi ngay.
> 5. `DBMS_REDEFINITION` đổi cấu trúc bảng khi ứng dụng vẫn ghi; chỉ khoá ngắn lúc kết thúc. Không có ở SE2.
> 6. EBR cho hai phiên bản code cùng chạy; bảng không được version nên cần editioning view và crossedition trigger.

---

## 0. Ẩn dụ: sửa cầu đang có xe chạy

Vá lỗi là thay dầm cầu: thay thép xong còn phải cập nhật hồ sơ kỹ thuật. Đổi schema online là dựng nhịp mới bên cạnh rồi chuyển làn trong một nhịp đèn đỏ. EBR là mở hai làn cho hai thế hệ xe cùng đi trong thời gian chuyển tiếp.

> [!note] Ghi chú phiên bản (kiểm tra ngày 2026-12-24)
> Phiên bản hiện hành trong tài liệu dùng cho bài là Oracle AI Database 26ai; một số mục tham chiếu lấy từ 19c hoặc 23.
> **Phí và edition (theo Licensing Information 26ai [S1]).** `DBMS_REDEFINITION` và online index rebuild: có ở Free và EE, **không** ở SE2. Rolling upgrade (patch set, database, OS): EE, không ở SE2. Rolling upgrade dùng Active Data Guard: cần option Active Data Guard. EBR: theo hiểu biết của tôi có ở mọi edition ◇.

---

## 1. Vá: binary và dictionary

### 1.1 Release Update

Oracle phát hành **Release Update (RU)** hằng quý, gồm sửa lỗi, bảo mật và cả tính năng mới. Từ 26ai, mỗi RU có hai dạng: **gold image** để cài out-of-place, hoặc binary patch áp tại chỗ bằng OPatch/OPatchAuto. [S2] Giữa các RU còn có Monthly Recommended Patch (MRP). [S3]

![[Database-Mastery/assets/dbm-rel-ora-22-ru-hai-nua.svg]]

Out-of-place nghĩa là tạo Oracle home mới giống home cũ rồi chuyển database sang đó (`runInstaller -setupDBHomeAs`). [S2] Lợi: chuẩn bị home mới khi hệ thống đang chạy, thời gian dừng chỉ còn là restart, và home cũ là đường lui. Giá: thêm đĩa, và mọi thứ trỏ cứng tới đường dẫn home (script, service, cron) phải đổi ◇.

### 1.2 datapatch

Một bản vá có thể kèm script SQL phải chạy **sau** khi OPatch xong. `datapatch` làm việc đó và ghi mỗi lần apply hoặc rollback vào `DBA_REGISTRY_SQLPATCH`. [S4]

```sql
SELECT patch_id, action, status, action_time
  FROM dba_registry_sqlpatch ORDER BY action_time;
```

Kiểm cả hai phía: inventory của home (binary) và view này (dictionary). Trong CDB, PDB đóng lúc chạy datapatch sẽ chưa được vá; phải mở và chạy lại ◇.

### 1.3 Giảm downtime khi vá

- **RAC rolling**: vá từng node, node còn lại phục vụ ◇.
- **Data Guard standby-first**: áp bản vá lên physical standby trước, kiểm thử (kể cả bằng snapshot standby), rồi mới áp primary. Chỉ cho các patch bundle/interim được chứng nhận, README ghi `Data Guard Standby-First Installable`; patch set và major upgrade không đủ điều kiện. [S5]

---

## 2. Nâng cấp release

### 2.1 AutoUpgrade

| Mode [S6] | Làm gì | Restore point |
|---|---|---|
| `analyze` | Chỉ `SELECT`, sinh báo cáo sẵn sàng | Không |
| `fixups` | Kiểm tra rồi tự sửa các điểm bắt buộc, **có thay đổi** database nguồn | Không tạo, phải backup trước |
| `deploy` | Trọn quy trình: pre-check, nâng cấp, post-check | Tạo guaranteed restore point |
| `upgrade` | Chạy phần nâng cấp khi database đã được chuyển sang home/máy khác | Không backup tự động |

```bash
java -jar autoupgrade.jar -config db.cfg -mode analyze
java -jar autoupgrade.jar -config db.cfg -mode deploy
```

Guaranteed restore point cần đủ chỗ cho flashback log trong suốt thời gian giữ, và phải được xoá sau khi nghiệm thu nếu không sẽ làm đầy vùng recovery ◇ (cơ chế ở [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]]). Tài liệu vẫn yêu cầu có phương án backup riêng ngoài phần AutoUpgrade tự làm. [S6]

### 2.2 `COMPATIBLE`: cánh cửa một chiều

`COMPATIBLE` quyết định tính năng nào được bật và cấu trúc on-disk nào được sinh ra. Đã nâng thì không hạ được; sau đó không downgrade được và không flashback về restore point được. [S7] Nâng cấp trực tiếp lên 26ai yêu cầu `COMPATIBLE` tối thiểu 19.0.0. [S7]

Quy trình an toàn: nâng cấp **giữ nguyên** `COMPATIBLE` → chạy tải thật đủ lâu (qua cả chu kỳ cuối tháng) → mới nâng. [S7] Trang tài liệu tôi đọc nêu mặc định cho cài mới không nhất quán giữa bảng và phần chữ (23.0.0, 23.6.0 hoặc 23.9.0 tuỳ RU), nên hãy đọc `V$PARAMETER` thay vì giả định. [S7]

### 2.3 Rolling upgrade bằng standby

`DBMS_ROLLING` điều phối nâng cấp lần lượt trên một cấu hình Data Guard: `INIT_PLAN` → `BUILD_PLAN` → `START_PLAN` (standby được chọn thành transient logical standby) → `SWITCHOVER` → `FINISH_PLAN`. `ROLLBACK_PLAN` chỉ dùng được khi chưa switchover. Cần license Active Data Guard. [S8] Downtime thu về cỡ một lần switchover, đổi lại là độ phức tạp và giới hạn của SQL apply về kiểu dữ liệu ◇.

Với physical standby thuần (Redo Apply), primary phải dừng để nâng cấp; standby được nâng theo khi áp redo của quá trình nâng cấp. [S5]

### 2.4 Plan sau nâng cấp

Optimizer mới có thể chọn plan khác. Thu SQL plan baseline **trước** khi nâng, hoặc giữ `OPTIMIZER_FEATURES_ENABLE` cũ tạm thời ◇; chi tiết ở REL-ORA-09.

---

## 3. Đổi schema khi ứng dụng đang chạy

### 3.1 Khoá là vấn đề chính

DDL cần khoá trên đối tượng. `DDL_LOCK_TIMEOUT` là số giây DDL chờ trong hàng đợi khoá DML; mặc định **0** (tức `NOWAIT`), tối đa 1.000.000 (chờ mãi). [S9] Vì vậy trên bảng nóng, `ALTER TABLE` thường lỗi `ORA-00054` ngay ◇.

```sql
ALTER SESSION SET ddl_lock_timeout = 5;
ALTER TABLE orders ADD (channel VARCHAR2(20) DEFAULT 'WEB' NOT NULL);
```

Đặt giá trị nhỏ và retry, đừng đặt rất lớn: trong lúc DDL xếp hàng, các yêu cầu đến sau có thể phải đứng sau nó ◇.

### 3.2 Những DDL rẻ

- **Nonblocking DDL.** Tài liệu liệt kê `create index online` (từ 11.2) và `alter table add column` (từ 23.3); một số dạng bị hạ xuống blocking khi bật supplemental logging. [S10] Nghĩa là trên nguồn đang chạy CDC ([[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21]]) hành vi khoá có thể khác môi trường test.
- **Thêm cột có default.** Với `NOT NULL` kèm default, database có thể tối ưu và rút ngắn mạnh thời gian giữ khoá (tài liệu 11g, với một số loại bảng) [S11]; bản mới hơn làm điều tương tự cho cột nullable bằng metadata ◇. Không có tối ưu thì mọi hàng bị cập nhật trong khi giữ khoá. [S11]
- **Bỏ cột.** `SET UNUSED` ẩn cột ngay, chưa giải phóng chỗ; `DROP UNUSED COLUMNS` xoá vật lý sau, có `CHECKPOINT` để hạn chế undo. [S11]
- **Constraint.** Thêm `ENABLE NOVALIDATE` rồi `VALIDATE` sau để tách việc quét dữ liệu khỏi lúc khoá mạnh ◇.
- **Index.** `CREATE INDEX … ONLINE` vẫn cần chờ transaction đang mở trên bảng ở đầu hoặc cuối ◇.

### 3.3 DBMS_REDEFINITION

Khi cần đổi thứ không `ALTER` được êm (partition hoá bảng thường, đổi kiểu cột, nén lại, chuyển tablespace), dùng redefinition.

![[Database-Mastery/assets/dbm-rel-ora-22-redefinition.svg]]

1. `CAN_REDEF_TABLE` kiểm tra; chọn phương thức theo primary key (mặc định, chấp nhận unique key toàn cột `NOT NULL`) hoặc theo rowid. [S12]
2. Tự tạo **interim table** rỗng cùng schema với cấu trúc mong muốn, rồi `START_REDEF_TABLE`. [S12]
3. `COPY_TABLE_DEPENDENTS` nhân bản index, trigger, constraint, grant; phải kiểm `num_errors`. [S12]
4. `SYNC_INTERIM_TABLE` gọi nhiều lần để giảm việc còn lại cho bước cuối. [S12]
5. `FINISH_REDEF_TABLE`: bảng gốc nhận cấu trúc và dữ liệu của interim, chỉ khoá trong thời gian ngắn; `dml_lock_timeout` giới hạn thời gian chờ khoá. [S12]

```sql
DECLARE
  n PLS_INTEGER;
BEGIN
  DBMS_REDEFINITION.CAN_REDEF_TABLE('APP','ORDERS', DBMS_REDEFINITION.CONS_USE_PK);
  DBMS_REDEFINITION.START_REDEF_TABLE('APP','ORDERS','ORDERS_INT');
  DBMS_REDEFINITION.COPY_TABLE_DEPENDENTS('APP','ORDERS','ORDERS_INT',
      DBMS_REDEFINITION.CONS_ORIG_PARAMS, TRUE, TRUE, TRUE, TRUE, n);
  -- kiểm n = 0, rồi SYNC vài lần
  DBMS_REDEFINITION.SYNC_INTERIM_TABLE('APP','ORDERS','ORDERS_INT');
  DBMS_REDEFINITION.FINISH_REDEF_TABLE(uname => 'APP', orig_table => 'ORDERS',
      int_table => 'ORDERS_INT', dml_lock_timeout => 30);
END;
/
```

(Danh sách tham số của `COPY_TABLE_DEPENDENTS` trong ví dụ là theo trí nhớ ◇.) Bắt kịp thay đổi dựa trên materialized view log, được `ABORT_REDEF_TABLE` dọn đi nếu huỷ. [S12] Trigger trên interim không chạy cho tới khi xong; audit policy đi theo object ID nên phải kiểm tra lại. [S12]

### 3.4 Edition-Based Redefinition

Online DDL đổi **cấu trúc** nhưng không cho hai phiên bản **mã** cùng chạy. EBR làm việc đó: mỗi **edition** là một không gian tên riêng cho object editionable như package, view, trigger; edition mới là con của edition cũ. [S13]

- Bảng **không** được version. Đổi bảng phải đi qua **editioning view** che bảng; mỗi phiên bản ứng dụng thấy một view. [S13]
- Trong thời gian hai phiên bản cùng ghi, **forward crossedition trigger** đổ dữ liệu sang biểu diễn mới, reverse trigger đổ ngược; chúng phải idempotent. [S13]
- Bật editions cho một user (`ALTER USER app ENABLE EDITIONS`) là không đảo ngược. [S13]

```sql
CREATE EDITION v2 AS CHILD OF ora$base;
ALTER SESSION SET EDITION = v2;
CREATE OR REPLACE PACKAGE BODY app.pricing AS ... END;   -- chỉ v2 thấy
```

So với expand/contract thủ công: EBR đưa logic chuyển tiếp xuống database và đổi phiên bản theo **session**, giá là phải thiết kế schema cho nó từ sớm và kỷ luật vận hành cao.

---

## 4. Những vấn đề hóc búa

### 4.1 "Đã vá" mà lỗi vẫn còn

**Hiện tượng.** Home báo đã có RU, lỗi được RU sửa vẫn xảy ra.

**Cơ chế.** Script SQL của bản vá chưa chạy hoặc chạy lỗi: dictionary ở mức cũ. [S4] Hoặc instance vẫn khởi động từ home cũ ◇.

**Đo.** `DBA_REGISTRY_SQLPATCH` có `STATUS = 'WITH ERRORS'` hoặc thiếu patch [S4]; so `ORACLE_HOME` của tiến trình.

**Xử lý.** Đọc `LOGFILE` ghi trong view, sửa nguyên nhân (invalid object, thiếu chỗ), chạy lại datapatch. Đưa truy vấn này vào checklist sau vá.

### 4.2 Đường lui không còn

**Hiện tượng.** Sau nâng cấp một tuần phát hiện plan xấu hoặc bug; muốn quay về.

**Cơ chế.** `COMPATIBLE` đã nâng thì không còn downgrade hay flashback về restore point. [S7] Ngay cả khi chưa nâng, flashback database về restore point cũng vứt toàn bộ giao dịch của một tuần ◇.

**Giới hạn.** Đường lui không mất dữ liệu cần sao chép ngược (GoldenGate, hoặc downgrade) ◇, phải chuẩn bị **trước**.

**Xử lý.** Giữ `COMPATIBLE`, định nghĩa trước tiêu chí và thời hạn quyết định rollback.

### 4.3 Một DDL nhỏ làm treo cả ứng dụng

**Hiện tượng.** `ALTER TABLE` chạy với `ddl_lock_timeout` lớn; connection pool cạn trong vài chục giây.

**Cơ chế ◇.** DDL chờ transaction dài trên bảng; các DML đến sau xếp sau yêu cầu của DDL, hàng đợi dài dần.

**Đo ◇.** `V$SESSION` với `event`, `blocking_session`; `V$LOCK` loại `TM`.

**Xử lý.** Timeout ngắn, retry có backoff, tìm và chặn transaction dài trước cửa sổ đổi schema.

### 4.4 Cursor bị invalid đồng loạt

**Hiện tượng.** DDL xong ngay, nhưng CPU tăng vọt và có `ORA-04068`.

**Cơ chế.** Đối tượng phụ thuộc bị invalid rồi phải biên dịch/parse lại (REL-ORA-08, REL-ORA-11). Redefinition đổi đối tượng nằm dưới tên bảng nên kéo theo việc này ◇.

**Đo.** `DBA_OBJECTS WHERE status='INVALID'` trước và sau ◇.

**Xử lý.** Biên dịch lại chủ động (`utlrp.sql` hoặc `UTL_RECOMP`) ◇, deploy lúc thấp tải, giữ package stateless.

### 4.5 Redefinition kẹt ở bước cuối

**Hiện tượng.** `FINISH_REDEF_TABLE` treo hoặc lỗi timeout sau nhiều giờ nạp.

**Cơ chế.** Bước tráo cần khoá độc quyền [S12]; transaction dài giữ khoá DML. Mặc định `dml_lock_timeout` là NULL, tức chờ. [S12] MV log tích nhiều khiến lần sync cuối lâu ◇.

**Đo.** `DBA_REDEFINITION_STATUS` cho biết thao tác hiện tại, `STATUS`, `ERR_TXT`, `ACTION` gợi ý và có `RESTARTABLE` không. [S14]

**Xử lý.** `SYNC_INTERIM_TABLE` ngay trước khi finish, đặt `dml_lock_timeout`, chuẩn bị đủ chỗ cho hai bản dữ liệu cộng index, và `ABORT_REDEF_TABLE` khi bỏ cuộc. [S12] Lưu ý chữ ký: tham số thứ tư của `FINISH_REDEF_TABLE` là `part_name`, nên hãy truyền `dml_lock_timeout` theo tên. [S12]

### 4.6 Hai phiên bản ghi, dữ liệu lệch

**Hiện tượng.** Trong đợt EBR, hàng do bản cũ ghi thiếu giá trị ở cột mới.

**Cơ chế.** Forward trigger chưa bật trước khi backfill, hoặc không idempotent. [S13]

**Xử lý.** Thứ tự: thêm cột → tạo trigger ở trạng thái disable → enable → chờ transaction cũ kết thúc ◇ → backfill (bằng cách "chạm" hàng qua trigger) → đối soát → mới cho phiên bản mới nhận tải. [S13]

---

## 5. Lab tự chạy

> [!warning] CHƯA chạy
> Không có Oracle trong môi trường viết bài; kết quả là kỳ vọng theo tài liệu.

**Lab 1 — NOWAIT.** Session A `UPDATE` một hàng, không commit. Session B `ALTER TABLE` đổi độ rộng cột. Kỳ vọng: lỗi ngay; đặt `ddl_lock_timeout=30` rồi commit ở A trong 30 giây thì B thành công.

**Lab 2 — Thêm cột.** Bảng vài triệu hàng; đo thời gian và redo (`V$MYSTAT` thống kê `redo size`) khi thêm cột `DEFAULT … NOT NULL` so với `UPDATE` toàn bảng.

**Lab 3 — Redefinition có tải.** Chạy một vòng insert liên tục, partition hoá bảng bằng `DBMS_REDEFINITION`, đối chiếu số hàng và quan sát thời gian bị chặn ở bước finish.

**Lab 4 — EBR.** Tạo editioning view, edition `v2`, sửa package ở `v2`; mở hai session ở hai edition và gọi cùng tên.

---

## 6. Hiểu lầm thường gặp

> [!question]- "Vá xong là restart xong."
> Còn datapatch và kiểm `DBA_REGISTRY_SQLPATCH`. [S4]

> [!question]- "Có restore point thì nâng cấp nào cũng lùi được."
> Không, nếu `COMPATIBLE` đã nâng. [S7]

> [!question]- "`ONLINE` nghĩa là không khoá gì."
> Vẫn có lúc phải đồng bộ với transaction đang mở ◇; `DBMS_REDEFINITION` cũng khoá ngắn lúc finish. [S12]

> [!question]- "EBR version được cả bảng."
> Không. Bảng không bao giờ được editioned. [S13]

## 7. Tự kiểm tra

> [!question]- Câu 1. Mode AutoUpgrade nào an toàn để chạy trên production giờ hành chính?
> `analyze`, vì chỉ đọc. [S6] `fixups` có thay đổi database.

> [!question]- Câu 2. `DDL_LOCK_TIMEOUT` mặc định là gì?
> 0, tức không chờ. [S9]

> [!question]- Câu 3. SE2 có dùng `DBMS_REDEFINITION` được không?
> Không, theo bảng license. [S1]

> [!question]- Câu 4. Khi nào `ROLLBACK_PLAN` của `DBMS_ROLLING` hết dùng được?
> Sau khi đã `SWITCHOVER`. [S8]

## 8. Checklist

- [ ] RU: đã kiểm binary lẫn `DBA_REGISTRY_SQLPATCH`, mọi PDB.
- [ ] Nâng cấp: `analyze` sạch, backup đã thử khôi phục, `COMPATIBLE` giữ nguyên.
- [ ] Plan quan trọng đã có baseline.
- [ ] DDL dùng timeout ngắn, đã kiểm trên môi trường có cùng supplemental logging.
- [ ] Redefinition: đủ chỗ, có kịch bản abort.
- [ ] Đã kiểm license trước khi chọn rolling upgrade.

## 🔗 Chuỗi tri thức liên quan

- [[Database-Mastery/00-Hub-Database-Mastery]]
- [[Database-Mastery/03-Relational/Oracle/REL-ORA-09-Oracle-On-Dinh-Plan-SPM-SQL-Profile-Va-Adaptive-Plan|REL-ORA-09]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-10-Oracle-Backup-Va-Khoi-Phuc-RMAN-Flashback|REL-ORA-10]] · [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21]]

## 📚 Tài liệu dẫn chứng

| Khẳng định | Nguồn |
|---|---|
| Edition/option | S1 |
| RU hằng quý, gold image, out-of-place; MRP | S2, S3 |
| datapatch và `DBA_REGISTRY_SQLPATCH` | S4 |
| Standby-first, nâng cấp với physical standby | S5 |
| Chế độ AutoUpgrade | S6 |
| `COMPATIBLE` | S7 |
| `DBMS_ROLLING` | S8 |
| `DDL_LOCK_TIMEOUT` | S9 |
| Nonblocking DDL | S10 |
| Thêm cột, `SET UNUSED` | S11 |
| `DBMS_REDEFINITION` | S12 |
| Edition-Based Redefinition | S13 |
| View trạng thái redefinition | S14 |

- **S1** https://docs.oracle.com/en/database/oracle/oracle-database/26/dblic/Licensing-Information.html
- **S2** https://docs.oracle.com/en/database/oracle/oracle-database/26/ladbi/about-oracle-database-patches.html
- **S3** https://docs.oracle.com/en/database/oracle/oracle-database/26/rilin/oracle-database-patching.html
- **S4** https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/DBA_REGISTRY_SQLPATCH.html
- **S5** https://docs.oracle.com/en/database/oracle/oracle-database/26/sbydb/upgrading-patching-downgrading-oracle-data-guard-configuration.html
- **S6** https://docs.oracle.com/en/database/oracle/oracle-database/19/upgrd/about-autoupgrade-processing-modes.html
- **S7** https://docs.oracle.com/en/database/oracle/oracle-database/26/upgrd/what-is-oracle-database-compatibility.html
- **S8** https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_ROLLING.html
- **S9** https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/DDL_LOCK_TIMEOUT.html
- **S10** https://docs.oracle.com/en/database/oracle/oracle-database/23/sqlrf/Automatic-and-Manual-Locking-Mechanisms-During-SQL-Operations.html
- **S11** https://docs.oracle.com/cd/B28359%5F01/server.111/b28310/tables006.htm (Administrator's Guide 11g)
- **S12** https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_REDEFINITION.html
- **S13** https://docs.oracle.com/en/database/oracle/oracle-database/23/adfns/editions.html
- **S14** https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/DBA_REDEFINITION_STATUS.html

> Lưu ý trung thực: không lab nào được chạy. Chỗ đánh dấu ◇ là kiến thức nền chưa đối chiếu, gồm: license EBR, RAC rolling, datapatch với PDB đóng, hàng đợi khoá phía sau DDL, `ORA-00054`, metadata default cho cột nullable, `NOVALIDATE`, chữ ký `COPY_TABLE_DEPENDENTS`, invalidation sau redefinition, các view chẩn đoán, giới hạn của rolling upgrade. Một số nguồn là bản 11g/19c/23; kiểm lại trên đúng phiên bản của bạn.

<!-- chain:start -->
## 🧭 Đọc tiếp trong Database Mastery

- **Bài trước trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-21-Oracle-Chuyen-Du-Lieu-Va-CDC-Data-Pump-SQL-Loader-LogMiner-GoldenGate|REL-ORA-21 Chuyển dữ liệu và CDC: Data Pump, SQL*Loader, LogMiner, GoldenGate]]
- **Bài tiếp trong nhánh:** [[Database-Mastery/03-Relational/Oracle/REL-ORA-23-Oracle-JSON-Duality-Va-Vector-Search|REL-ORA-23 JSON, JSON duality và vector search]]
- **Mạch [[Database-Mastery/04-Chuoi-Tri-Thuc#Đổi schema, nâng cấp và chuyển đổi|Đổi schema, nâng cấp và chuyển đổi]]:** ← [[Database-Mastery/03-Relational/MySQL/REL-MY-17-Nang-Cap-Phien-Ban-Va-Tuong-Thich|REL-MY-17 Nâng cấp phiên bản và tương thích]] · [[Database-Mastery/03-Relational/So-Sanh/REL-X-04-Doi-Schema-Khong-Dung-Tren-Bon-Engine|REL-X-04 Đổi schema không dừng trên bốn engine]] →
- **Bản đồ:** [[Database-Mastery/04-Chuoi-Tri-Thuc|Chuỗi tri thức]] · [[Database-Mastery/00-Hub-Database-Mastery|Hub]]
<!-- chain:end -->
