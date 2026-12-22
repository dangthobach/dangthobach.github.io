---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 10: GORM & PostgreSQL Integration

> [!info] Phiên bản kiểm chứng — 22/12/2026 (patch, chỉ đối chiếu tài liệu)
> GORM trên pkg.go.dev: **v1.31.2 (22/06/2026)**, trang cảnh báo **đã có bản mới hơn**. Môi trường của tôi **không tải được module GORM/driver Postgres và không có PostgreSQL** ⇒ **không có kết quả `[chạy]` nào cho bài này**; mọi dòng dưới đây là `[nguồn]` (gorm.io docs, `database/sql` trong GOROOT 1.24.7), `[mô hình]` (suy luận thiết kế) hoặc `[chưa chạy]`. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Dùng GORM tạo/đọc/sửa/xoá dữ liệu PostgreSQL an toàn, hiểu **3 cái bẫy** hay gặp: `Save` vs `Updates`, `Preload` vs `Joins`, soft delete. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-2-Syntax-Types-Structs|Bài 2]] (struct, tag), [[Go-Zero-To-Hero/Bai-7-Context-Cancellation|Bài 7]] (ctx), [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]] (`errors.Is`).

```mermaid
flowchart LR
  H[Handler] --> S[Service: Transaction] --> R[Repo: db.WithContext ctx]
  R --> G[GORM] --> P[(sql.DB pool)] --> PG[(PostgreSQL)]
```

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §8 Tip 4 | "`Preload` → **N+1 queries**" | **Sai.** Theo gorm.io/docs/preload: `Preload` chạy **một truy vấn riêng cho mỗi association** (dạng `… WHERE user_id IN (1,2,3,4)`), **không phải mỗi dòng một truy vấn** ⇒ tránh N+1. Số truy vấn = 1 + số association. | `[nguồn]` |
| 2 | §8 Tip 4 | "`Joins` → 1 JOIN query, tốt hơn khi data nhiều" | `Joins` preload (`LEFT JOIN`) theo docs chỉ dùng cho quan hệ **một-một (has one / belongs to)**; `has many`/`many2many` (như `Tags` của `Document`) vẫn cần `Preload`. "Tốt hơn khi data nhiều" là nhận định, **chưa đo**. | `[nguồn]` `[mô hình]` |
| 3 | §8 Tip 3 | "`Updates()` chỉ update non-zero; `Save()` update tất cả" | Khớp tài liệu cho **struct**: `Updates` với struct chỉ ghi trường **khác zero**; với **map** ghi **mọi khóa** kể cả zero (`false`, `0`, `""`). `Save`: không có khoá chính ⇒ `Create`; có khoá chính ⇒ `UPDATE` **toàn bộ** trường, nếu `rows affected = 0` thì **tự rơi về `INSERT`** (upsert). Ghi đè dữ liệu + có thể tạo bản ghi mới: hai nguy cơ khác nhau. | `[nguồn]` |
| 4 | §4 `Update(...)` | Comment: "Updates only non-zero fields (use Map…)" | **Comment mâu thuẫn với mã**: mã dùng `map[string]any` nên ghi **cả `title`, `content`, `status` kể cả rỗng** — nếu `doc.Content == ""` thì **xoá nội dung**. Muốn bỏ qua trường rỗng, dùng struct hoặc `Select(...)`. Khoá `"updated_at": time.Now()` **thừa**: docs cho thấy `Updates` tự đặt `updated_at` (muốn tắt dùng `UpdateColumn`). | `[nguồn]` |
| 5 | §4 `Update(...)` | `Model(doc).Updates(…)` | An toàn vì `doc` có khoá chính. Theo docs: `Model` không có khoá chính ⇒ **batch update**; batch update **không điều kiện** trả `gorm.ErrMissingWhereClause`. Luôn kiểm `result.RowsAffected` để biết có bản ghi nào bị sửa (`Update` im lặng với 0 dòng — khuyến nghị, chưa chạy). | `[nguồn]` `[mô hình]` |
| 6 | §4 `Delete` | "Soft delete nếu có `DeletedAt`" | Đúng: `Delete` chỉ đặt `deleted_at`, truy vấn thường **bỏ qua** dòng đã xoá mềm; `Unscoped()` thấy cả dòng đã xoá và cho phép **xoá vĩnh viễn**. `Delete` không điều kiện bị chặn bằng `ErrMissingWhereClause`. Dạng `Delete(&Document{}, "id = ?", id)` có điều kiện nên chạy (docs chỉ minh hoạ bằng `LIKE`, không đúng mẫu này). | `[nguồn]` |
| 7 | §6 scope `ActiveDocuments` | `… AND deleted_at IS NULL` | Thừa khi truy vấn qua model có `gorm.DeletedAt` (GORM tự thêm điều kiện). **Cần** viết tay trong `Raw` (§7) vì `Raw` không tự lọc soft delete — mã gốc đã làm đúng ở §7. | `[nguồn]` `[mô hình]` |
| 8 | §2 pool | "giống HikariCP" | `database/sql`: **mặc định `MaxIdleConns = 2`** (GOROOT 1.24.7 `database/sql/sql.go`), nên đặt `SetMaxIdleConns` (bài đặt 10) là đúng. `SetMaxIdleConns(n)` bị giảm xuống `MaxOpenConns` nếu lớn hơn. Khác HikariCP: không có "minimumIdle". | `[nguồn]` |
| 9 | §2 DSN | `sslmode=disable`, log `Info` | Hợp cho dev. Với dịch vụ ngân hàng nên bật TLS tới DB; mức `logger.Info` in **mọi câu SQL** ra log (có thể chứa dữ liệu nhạy cảm) — dùng `Warn` + `SlowThreshold` ở production. Đây là khuyến nghị thiết kế. | `[mô hình]` |
| 10 | §2 `PrepareStmt: true` | "Cache prepared statements" | Doc của `Config.PrepareStmt`: "executes the given query in cached statement". Ảnh hưởng với PgBouncer ở chế độ transaction pooling: chưa kiểm. | `[nguồn]` `[chưa chạy]` |
| 11 | §3 `default:gen_random_uuid()` | UUID mặc định | Cần phiên bản PostgreSQL có hàm này (hoặc extension `pgcrypto`) — **chưa kiểm** phiên bản tối thiểu trong lượt này. | `[chưa chạy]` |
| 12 | §4 `FindWithFilter` | `query.Count(&total)` | Bỏ qua `Error` của `Count`; `Page <= 0` làm `Offset` âm. Kiểm đầu vào và kiểm lỗi (suy ra từ mã; không chạy). | `[mô hình]` |
| 13 | §5 `tx.Save(&doc)` | Trong transaction | `Save` ghi **tất cả** trường (hàng 3); khi chỉ đổi `OwnerID` nên dùng `tx.Model(&doc).Update("owner_id", newOwnerID)` để không ghi đè các trường khác do người khác sửa song song. Thiết kế, chưa chạy. | `[mô hình]` |

## 2. Mẫu dùng ngay (chưa chạy — cần GORM + PostgreSQL)

```go
// Cập nhật một phần an toàn: struct chỉ ghi trường khác zero
err := db.WithContext(ctx).Model(&Document{}).
    Where("id = ?", id).
    Updates(Document{Title: in.Title, Status: in.Status}).Error

// Ghi cả giá trị zero có chủ đích
err = db.WithContext(ctx).Model(&Document{}).
    Where("id = ?", id).
    Select("Title", "Content").Updates(Document{Title: "", Content: ""}).Error

// Kiểm số dòng bị ảnh hưởng
res := db.WithContext(ctx).Delete(&Document{}, "id = ?", id)
if res.Error != nil { return res.Error }
if res.RowsAffected == 0 { return ErrNotFound }
```
`[chưa chạy]`: cú pháp theo docs nhưng chưa biên dịch với GORM trong môi trường này.

## 3. Bẫy người mới

| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| `Updates(map)` với giá trị rỗng | xoá dữ liệu | struct hoặc `Select` |
| `Save` | ghi đè cả bản ghi / có thể tạo mới | `Updates`/`Update` cụ thể |
| Tin "Preload = N+1" | tránh `Preload` nhầm | `Preload` = 1 truy vấn/association |
| `Raw` quên `deleted_at IS NULL` | thấy dòng đã xoá | tự thêm điều kiện |
| Log `Info` ở production | log chứa dữ liệu | `Warn` + `SlowThreshold` |
| Bỏ qua `RowsAffected` | "thành công" giả | kiểm `== 0` |

## 4. Lab & đáp án gợi ý
1. Với PostgreSQL local (docker), bật `db.Debug()` rồi đếm số câu SQL của `Preload("Owner").Preload("Tags")` (đáp án kỳ vọng theo docs: 1 + 2 = 3).
2. Cập nhật `Document` với `Content=""` bằng map và bằng struct, so sánh dòng trong DB.
3. Soft delete, `Find` thường và `Unscoped().Find`, `Raw` không có `deleted_at IS NULL`.
4. (Cần mạng) bật `go get gorm.io/gorm gorm.io/driver/postgres`, chạy lại bài và thay nhãn `[chưa chạy]` bằng `[chạy]`.

## 5. Tự kiểm tra
- [ ] `Preload` chạy bao nhiêu truy vấn cho 3 association?
- [ ] `Updates(map{"content": ""})` làm gì với cột `content`?
- [ ] `Save` làm gì khi `rows affected = 0`?
- [ ] Vì sao `Raw` cần tự lọc `deleted_at`?

> [!example]- Tóm tắt kiểm chứng
> **`[nguồn]` đã đọc:** gorm.io/docs/preload, /update, /delete; pkg.go.dev/gorm.io/gorm (v1.31.2, 22/06/2026, có bản mới hơn; `Config.PrepareStmt`); `database/sql` GOROOT 1.24.7 (`defaultMaxIdleConns = 2`). **Không chạy gì** (thiếu module, thiếu PostgreSQL).


> **Mục tiêu:** Làm chủ GORM — ORM phổ biến nhất trong Go ecosystem. So sánh với JPA/Hibernate, học patterns quan trọng cho production.

---

## 1. GORM vs JPA/Hibernate

```
┌──────────────────────────────────────────────────────────────┐
│                GORM vs JPA/Hibernate                         │
├──────────────────────────┬───────────────────────────────────┤
│  JPA/Hibernate           │  GORM                            │
├──────────────────────────┼───────────────────────────────────┤
│  @Entity annotation      │  struct với gorm: tags           │
│  @Column, @Id, @Table    │  gorm:"column:name;primaryKey"   │
│  EntityManager           │  *gorm.DB                        │
│  @Transactional          │  db.Transaction(func(tx))        │
│  CascadeType             │  gorm:"constraint:OnDelete:..."  │
│  Lazy/Eager loading      │  Preload() / Joins()             │
│  JPQL                    │  Raw SQL / Method chaining       │
│  @MappedSuperclass       │  Embedded struct                 │
│  Spring Data Repository  │  GORM Scopes + custom methods    │
└──────────────────────────┴───────────────────────────────────┘
```

---

## 2. Setup & Model Definition

```go
// go get gorm.io/gorm
// go get gorm.io/driver/postgres

import (
    "gorm.io/driver/postgres"
    "gorm.io/gorm"
    "gorm.io/gorm/logger"
)

// ── Connection ──
func NewDB(cfg Config) (*gorm.DB, error) {
    dsn := fmt.Sprintf(
        "host=%s user=%s password=%s dbname=%s port=%d sslmode=disable TimeZone=Asia/Ho_Chi_Minh",
        cfg.Host, cfg.User, cfg.Password, cfg.DBName, cfg.Port,
    )
    
    db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{
        Logger: logger.Default.LogMode(logger.Info), // SQL logging
        NowFunc: time.Now,
        PrepareStmt: true, // Cache prepared statements
    })
    if err != nil {
        return nil, fmt.Errorf("connect db: %w", err)
    }
    
    // Connection Pool (giống HikariCP)
    sqlDB, _ := db.DB()
    sqlDB.SetMaxOpenConns(25)
    sqlDB.SetMaxIdleConns(10)
    sqlDB.SetConnMaxLifetime(5 * time.Minute)
    
    return db, nil
}
```

---

## 3. Model Definition

```go
// Base model (như @MappedSuperclass trong JPA)
type BaseModel struct {
    ID        string         `gorm:"type:uuid;primaryKey;default:gen_random_uuid()"`
    CreatedAt time.Time      `gorm:"autoCreateTime"`
    UpdatedAt time.Time      `gorm:"autoUpdateTime"`
    DeletedAt gorm.DeletedAt `gorm:"index"` // Soft delete support
}

// Domain model
type Document struct {
    BaseModel
    Title     string    `gorm:"not null;size:255"`
    Content   string    `gorm:"type:text"`
    Status    string    `gorm:"not null;default:'draft';check:status IN ('draft','active','archived')"`
    OwnerID   string    `gorm:"type:uuid;not null;index"`
    Owner     User      `gorm:"foreignKey:OwnerID"`          // Belongs-to
    Tags      []Tag     `gorm:"many2many:document_tags;"`    // Many-to-many
    Metadata  JSONB     `gorm:"type:jsonb"`                  // PostgreSQL JSONB
}

type User struct {
    BaseModel
    Name      string     `gorm:"not null;size:100"`
    Email     string     `gorm:"uniqueIndex;not null"`
    Documents []Document `gorm:"foreignKey:OwnerID"` // Has-many
}

// Auto-migrate (development/test only)
db.AutoMigrate(&User{}, &Document{}, &Tag{})
```

---

## 4. CRUD Operations

```go
type DocumentRepo struct {
    db *gorm.DB
}

// ── CREATE ──
func (r *DocumentRepo) Create(ctx context.Context, doc *Document) error {
    result := r.db.WithContext(ctx).Create(doc)
    return result.Error // doc.ID populated after create
}

// Batch insert
func (r *DocumentRepo) BulkCreate(ctx context.Context, docs []*Document) error {
    return r.db.WithContext(ctx).
        CreateInBatches(docs, 100). // 100 per batch
        Error
}

// ── READ ──
func (r *DocumentRepo) FindByID(ctx context.Context, id string) (*Document, error) {
    var doc Document
    result := r.db.WithContext(ctx).
        Preload("Owner").           // Eager load owner (1 extra query)
        Preload("Tags").            // Eager load tags
        First(&doc, "id = ?", id)  // First adds LIMIT 1
    
    if result.Error != nil {
        if errors.Is(result.Error, gorm.ErrRecordNotFound) {
            return nil, ErrNotFound
        }
        return nil, result.Error
    }
    return &doc, nil
}

func (r *DocumentRepo) FindWithFilter(ctx context.Context, filter Filter) ([]*Document, int64, error) {
    var docs []*Document
    var total int64
    
    query := r.db.WithContext(ctx).Model(&Document{})
    
    // Dynamic filters
    if filter.OwnerID != "" {
        query = query.Where("owner_id = ?", filter.OwnerID)
    }
    if filter.Status != "" {
        query = query.Where("status = ?", filter.Status)
    }
    if filter.Search != "" {
        query = query.Where("title ILIKE ?", "%"+filter.Search+"%")
    }
    
    // Count total (for pagination)
    query.Count(&total)
    
    // Paginate
    result := query.
        Offset((filter.Page - 1) * filter.Limit).
        Limit(filter.Limit).
        Order("created_at DESC").
        Find(&docs)
    
    return docs, total, result.Error
}

// ── UPDATE ──
func (r *DocumentRepo) Update(ctx context.Context, doc *Document) error {
    // Updates only non-zero fields (use Map for zero-value updates)
    result := r.db.WithContext(ctx).
        Model(doc).
        Updates(map[string]any{
            "title":      doc.Title,
            "content":    doc.Content,
            "status":     doc.Status,
            "updated_at": time.Now(),
        })
    return result.Error
}

// ── DELETE (Soft delete nếu có DeletedAt field) ──
func (r *DocumentRepo) Delete(ctx context.Context, id string) error {
    result := r.db.WithContext(ctx).Delete(&Document{}, "id = ?", id)
    return result.Error
}

// Hard delete
func (r *DocumentRepo) HardDelete(ctx context.Context, id string) error {
    result := r.db.WithContext(ctx).Unscoped().Delete(&Document{}, "id = ?", id)
    return result.Error
}
```

---

## 5. Transactions

```go
// Transaction với auto rollback
func (s *DocumentService) TransferOwnership(ctx context.Context, docID, newOwnerID string) error {
    return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
        // Tất cả operations trong tx sẽ rollback nếu return error
        
        var doc Document
        if err := tx.First(&doc, "id = ?", docID).Error; err != nil {
            return err
        }
        
        oldOwnerID := doc.OwnerID
        doc.OwnerID = newOwnerID
        
        if err := tx.Save(&doc).Error; err != nil {
            return err // → auto rollback
        }
        
        // Audit log
        audit := AuditLog{
            Action:    "OWNERSHIP_TRANSFER",
            TargetID:  docID,
            OldValue:  oldOwnerID,
            NewValue:  newOwnerID,
        }
        if err := tx.Create(&audit).Error; err != nil {
            return err // → auto rollback
        }
        
        return nil // → commit
    })
}
```

---

## 6. Scopes — Reusable Query Builders

```go
// Define reusable scopes
func ActiveDocuments(db *gorm.DB) *gorm.DB {
    return db.Where("status = ? AND deleted_at IS NULL", "active")
}

func OwnedBy(userID string) func(*gorm.DB) *gorm.DB {
    return func(db *gorm.DB) *gorm.DB {
        return db.Where("owner_id = ?", userID)
    }
}

func PaginatedBy(page, limit int) func(*gorm.DB) *gorm.DB {
    return func(db *gorm.DB) *gorm.DB {
        return db.Offset((page - 1) * limit).Limit(limit)
    }
}

// Usage — compose scopes
var docs []Document
db.Scopes(ActiveDocuments, OwnedBy("user-123"), PaginatedBy(1, 20)).Find(&docs)
```

---

## 7. Raw SQL & Performance

```go
// Raw SQL khi GORM không đủ expressive
var result []struct {
    OwnerID   string
    DocCount  int
    TotalSize int64
}

db.Raw(`
    SELECT owner_id, COUNT(*) as doc_count, SUM(LENGTH(content)) as total_size
    FROM documents
    WHERE status = ? AND deleted_at IS NULL
    GROUP BY owner_id
    HAVING COUNT(*) > ?
    ORDER BY doc_count DESC
`, "active", 10).Scan(&result)

// Exec cho INSERT/UPDATE/DELETE
db.Exec("UPDATE documents SET status = ? WHERE owner_id = ?", "archived", userID)

// Named args (readable)
db.Raw("SELECT * FROM documents WHERE owner_id = @ownerID AND status = @status",
    sql.Named("ownerID", ownerID),
    sql.Named("status", "active"),
).Scan(&docs)
```

---

## 8. Tips & Tricks

```
💡 TIP 1: Luôn dùng WithContext(ctx)
   db.WithContext(ctx).Find(...) → respects cancellation + deadline

💡 TIP 2: db.Model(&T{}) vs db.Model(&instance)
   db.Model(&Document{}).Where(...) → không load existing record
   db.Model(&existingDoc).Updates(...) → update specific instance

💡 TIP 3: Updates() vs Save()
   Updates() → chỉ update non-zero fields
   Save() → update TẤT CẢ fields (có thể xóa data!)

💡 TIP 4: Preload vs Joins
   Preload → N+1 queries (đơn giản, ít data)
   Joins → 1 JOIN query (tốt hơn khi data nhiều)

💡 TIP 5: Debug slow queries
   db.Debug().Find(&docs) // Print SQL to stdout
   GORM logger với threshold: logger.New(..., SlowThreshold: 200ms)
```

---

## 9. Tổng kết Bài 10

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ SetMaxOpenConns/IdleConns như HikariCP pool      │
│  ✅ BaseModel struct cho audit fields chung          │
│  ✅ Soft delete tự động với gorm.DeletedAt           │
│  ✅ Transaction callback auto-rollback on error      │
│  ✅ Scopes để reuse query builders                  │
│  ✅ Updates() an toàn hơn Save() (no zero overwrite)│
│  ✅ Raw SQL khi business logic phức tạp             │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-11-Gin-Core|Bài 11: Gin Framework Core]]

---
*Tags: #go #gorm #postgresql #orm #database #zero-to-hero*
