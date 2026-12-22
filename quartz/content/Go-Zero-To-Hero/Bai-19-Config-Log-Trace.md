---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 19: Config, Logging & Distributed Tracing

> **Mục tiêu:** Production-ready observability stack — Viper cho config, Zap cho structured logging, OpenTelemetry cho distributed tracing.

---

## 1. The Observability Stack

```
┌──────────────────────────────────────────────────────────────┐
│                OBSERVABILITY PILLARS                         │
│                                                              │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐ │
│  │    METRICS   │  │    LOGS      │  │      TRACES        │ │
│  │              │  │              │  │                    │ │
│  │  Prometheus  │  │  Zap         │  │  OpenTelemetry     │ │
│  │  + Grafana   │  │  + ELK/Loki  │  │  + Jaeger/Tempo    │ │
│  │              │  │              │  │                    │ │
│  │  "HOW FAST?" │  │  "WHAT HAPPENED?"│ "WHERE IS SLOW?" │ │
│  └──────────────┘  └──────────────┘  └────────────────────┘ │
│                                                              │
│  Library stack:                                              │
│  go.uber.org/zap          → Structured logging               │
│  github.com/spf13/viper   → Config management               │
│  go.opentelemetry.io/otel → Distributed tracing             │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Viper — Config Management

```go
// go get github.com/spf13/viper

type Config struct {
    Server   ServerConfig
    Database DatabaseConfig
    Kafka    KafkaConfig
    JWT      JWTConfig
    Redis    RedisConfig
}

type ServerConfig  struct { Port int; ReadTimeout time.Duration; WriteTimeout time.Duration }
type DatabaseConfig struct { Host, Port, User, Password, DBName, SSLMode string; MaxConns int }
type KafkaConfig   struct { Brokers []string; GroupID string; Topics map[string]string }

func LoadConfig() (*Config, error) {
    v := viper.New()
    
    // Config file locations (priority: last wins)
    v.SetConfigName("config")
    v.SetConfigType("yaml")
    v.AddConfigPath(".")
    v.AddConfigPath("./config")
    v.AddConfigPath("/etc/pdms/")
    
    // Environment variables override file (12-factor app)
    v.AutomaticEnv()
    v.SetEnvKeyReplacer(strings.NewReplacer(".", "_")) // server.port → SERVER_PORT
    v.SetEnvPrefix("PDMS") // PDMS_SERVER_PORT
    
    // Defaults
    v.SetDefault("server.port", 8080)
    v.SetDefault("server.read_timeout", "15s")
    v.SetDefault("database.ssl_mode", "disable")
    v.SetDefault("database.max_conns", 25)
    
    if err := v.ReadInConfig(); err != nil {
        if _, ok := err.(viper.ConfigFileNotFoundError); !ok {
            return nil, fmt.Errorf("read config: %w", err)
        }
        // Config file optional — use env vars + defaults
    }
    
    var cfg Config
    if err := v.Unmarshal(&cfg); err != nil {
        return nil, fmt.Errorf("unmarshal config: %w", err)
    }
    
    return &cfg, nil
}
```

```yaml
# config/config.yaml
server:
  port: 8080
  read_timeout: 15s
  write_timeout: 15s

database:
  host: localhost
  port: 5432
  user: pdms
  password: ${PDMS_DATABASE_PASSWORD}  # From env
  dbname: pdms
  max_conns: 25

kafka:
  brokers:
    - localhost:9092
  group_id: pdms-service
  topics:
    documents: pdms.document-events
    audit: pdms.audit-events

jwt:
  secret: ${PDMS_JWT_SECRET}
  access_ttl: 15m
  refresh_ttl: 168h
```

---

## 3. Zap — Structured Logging

```
┌──────────────────────────────────────────────────────────────┐
│           ZAP vs logrus vs log/slog                          │
├────────────────┬───────────────┬─────────────────────────────┤
│  Library       │  Perf         │  Best for                   │
├────────────────┼───────────────┼─────────────────────────────┤
│  log/slog      │ Good          │ stdlib, simple apps         │
│  logrus        │ Moderate      │ Legacy, familiar API        │
│  zerolog       │ Fastest       │ Extreme perf, JSON only     │
│  Zap           │ Very fast     │ Production, structured      │
└────────────────┴───────────────┴─────────────────────────────┘
```

```go
// go get go.uber.org/zap

func NewLogger(level string, isDev bool) (*zap.Logger, error) {
    var cfg zap.Config
    
    if isDev {
        cfg = zap.NewDevelopmentConfig() // Human-readable, colored
    } else {
        cfg = zap.NewProductionConfig()  // JSON for ELK/Loki
    }
    
    // Set log level
    logLevel, err := zap.ParseAtomicLevel(level)
    if err != nil {
        return nil, err
    }
    cfg.Level = logLevel
    
    // Add caller + stacktrace on error
    cfg.EncoderConfig.EncodeTime = zapcore.ISO8601TimeEncoder
    
    return cfg.Build(
        zap.AddCaller(),
        zap.AddCallerSkip(0),
        zap.Fields(
            zap.String("service", "pdms-service"),
            zap.String("version", Version),
        ),
    )
}

// Usage patterns
func (s *DocumentService) GetDocument(ctx context.Context, id string) (*Document, error) {
    logger := s.logger.With(
        zap.String("doc_id", id),
        zap.String("request_id", GetRequestID(ctx)),
        zap.String("user_id", GetUserID(ctx)),
    )
    
    logger.Info("getting document")
    
    doc, err := s.repo.FindByID(ctx, id)
    if err != nil {
        logger.Error("failed to get document",
            zap.Error(err),
            zap.Duration("elapsed", time.Since(start)),
        )
        return nil, err
    }
    
    logger.Info("document retrieved successfully",
        zap.String("title", doc.Title),
        zap.Duration("elapsed", time.Since(start)),
    )
    
    return doc, nil
}
```

```json
// Production JSON log output (ELK-friendly):
{
  "level": "info",
  "ts": "2026-05-01T10:30:45.123Z",
  "caller": "usecase/document.go:45",
  "msg": "document retrieved successfully",
  "service": "pdms-service",
  "version": "1.2.3",
  "doc_id": "doc-123",
  "request_id": "req-abc",
  "user_id": "user-1",
  "title": "Q1 Report",
  "elapsed": "2.3ms"
}
```

---

## 4. OpenTelemetry — Distributed Tracing

```
┌──────────────────────────────────────────────────────────────┐
│              DISTRIBUTED TRACE EXAMPLE                       │
│                                                              │
│  POST /api/v1/documents                                      │
│  TraceID: abc123                                             │
│  │                                                           │
│  ├── [0ms] Gin Handler (SpanID: A)                           │
│  │   ├── [1ms] JWT Validation (SpanID: B)                   │
│  │   ├── [3ms] DocumentService.Create (SpanID: C)            │
│  │   │   ├── [2ms] DocumentRepo.Save (SpanID: D)            │
│  │   │   │   └── [1ms] PostgreSQL INSERT (SpanID: E)        │
│  │   │   └── [5ms] Kafka.Publish (SpanID: F)               │
│  │   └── [1ms] Response encoding                            │
│  └── Total: 12ms                                             │
│                                                              │
│  → Jaeger UI shows entire trace as waterfall chart           │
└──────────────────────────────────────────────────────────────┘
```

```go
// go get go.opentelemetry.io/otel
// go get go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp
// go get go.opentelemetry.io/contrib/instrumentation/github.com/gin-gonic/gin/otelgin

func InitTracer(serviceName, collectorURL string) (func(context.Context) error, error) {
    exporter, err := otlptracehttp.New(context.Background(),
        otlptracehttp.WithEndpoint(collectorURL), // e.g. "jaeger:4318"
        otlptracehttp.WithInsecure(),
    )
    if err != nil {
        return nil, err
    }
    
    tp := tracesdk.NewTracerProvider(
        tracesdk.WithBatcher(exporter),
        tracesdk.WithResource(resource.NewWithAttributes(
            semconv.SchemaURL,
            semconv.ServiceName(serviceName),
            semconv.ServiceVersion(Version),
            attribute.String("environment", Env),
        )),
        tracesdk.WithSampler(tracesdk.AlwaysSample()), // 100% in dev
        // tracesdk.WithSampler(tracesdk.TraceIDRatioBased(0.1)), // 10% in prod
    )
    
    otel.SetTracerProvider(tp)
    otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
        propagation.TraceContext{},
        propagation.Baggage{},
    ))
    
    return tp.Shutdown, nil
}

// Auto-instrumentation với Gin
r.Use(otelgin.Middleware("pdms-service"))

// Manual span trong service
func (s *DocumentService) Create(ctx context.Context, doc *Document) error {
    tracer := otel.Tracer("pdms-service")
    ctx, span := tracer.Start(ctx, "DocumentService.Create")
    defer span.End()
    
    // Add attributes to span
    span.SetAttributes(
        attribute.String("doc.owner_id", doc.OwnerID),
        attribute.Int("doc.content_length", len(doc.Content)),
    )
    
    if err := s.repo.Save(ctx, doc); err != nil {
        span.RecordError(err)
        span.SetStatus(codes.Error, err.Error())
        return err
    }
    
    span.SetStatus(codes.Ok, "")
    return nil
}

// Auto-instrument GORM
// go get github.com/uptrace/opentelemetry-go-extra/otelgorm
db.Use(otelgorm.NewPlugin())
```

---

## 5. Prometheus Metrics

```go
// go get github.com/prometheus/client_golang

import "github.com/prometheus/client_golang/prometheus"

var (
    httpRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
        Name:    "http_request_duration_seconds",
        Help:    "HTTP request latency distribution",
        Buckets: prometheus.DefBuckets,
    }, []string{"method", "path", "status"})
    
    documentsCreated = prometheus.NewCounterVec(prometheus.CounterOpts{
        Name: "pdms_documents_created_total",
        Help: "Total documents created",
    }, []string{"owner_id", "status"})
    
    activeConnections = prometheus.NewGauge(prometheus.GaugeOpts{
        Name: "pdms_active_connections",
        Help: "Active connections to PDMS service",
    })
)

func init() {
    prometheus.MustRegister(httpRequestDuration, documentsCreated, activeConnections)
}

// Gin middleware to collect metrics
func PrometheusMiddleware() gin.HandlerFunc {
    return func(c *gin.Context) {
        start := time.Now()
        c.Next()
        
        httpRequestDuration.WithLabelValues(
            c.Request.Method,
            c.FullPath(),
            strconv.Itoa(c.Writer.Status()),
        ).Observe(time.Since(start).Seconds())
    }
}

// Expose metrics endpoint
r.GET("/metrics", gin.WrapH(promhttp.Handler()))
```

---

## 6. Tips & Tricks

```
💡 TIP 1: Zap sugar cho fmt-style logging (dev only)
   sugar := logger.Sugar()
   sugar.Infof("User %s created doc %s", userID, docID)
   → sugar.Info() chậm hơn logger.Info() một chút

💡 TIP 2: Log sampling trong production
   zap.NewProductionConfig() mặc định sample 100/s cho same msg
   → Tránh log flood khi có bug gây nhiều errors

💡 TIP 3: Correlation ID trong mọi logs
   logger.With(zap.String("trace_id", span.SpanContext().TraceID().String()))

💡 TIP 4: Never log sensitive data
   ❌ logger.Info("user login", zap.String("password", pwd))
   ✅ logger.Info("user login", zap.String("email", email))

💡 TIP 5: Trace sampling trong production
   AlwaysSample() cho dev, 10% cho production
   Luôn sample nếu error (ParentBased + TraceIDRatio)
```

---

## 7. Tổng kết Bài 19

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Viper: file + env vars, 12-factor app ready     │
│  ✅ Zap: structured JSON logs, ELK/Loki compatible  │
│  ✅ OTEL: auto-instrument Gin + GORM + HTTP client  │
│  ✅ Correlation: request_id + trace_id trong mọi log│
│  ✅ Prometheus: histogram cho latency, counter cho  │
│     business events                                 │
│  ✅ Log sensitive fields là security issue          │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-20-Redis-Caching|Bài 20: Redis Caching & Distributed Locks]]

---
*Tags: #go #viper #zap #opentelemetry #prometheus #observability #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. `[chạy]` = chạy thật trên Go 1.24.7 với **`log/slog` (stdlib)**; không tải được Viper/Zap/OpenTelemetry/Prometheus nên các phát biểu về chúng là `[nguồn]` (đã đọc `config.go` của zap trên GitHub, README Viper, spec OpenTelemetry Trace API) hoặc `[mô hình]`. Liên quan: [[Go-Zero-To-Hero/Bai-43-CLI-Flags-Subcommands-EnvVars|Bài 43]] (flag/env), [[Go-Zero-To-Hero/Bai-18-gRPC|Bài 18]], [[Go-Zero-To-Hero/Bai-21-Docker-Deploy|Bài 21]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 YAML `password: ${PDMS_DATABASE_PASSWORD}` | "From env" | README Viper **không** nói gì về mở rộng `${VAR}` trong file cấu hình. Không có bằng chứng Viper làm điều đó; nếu không, Unmarshal sẽ giữ **chuỗi nguyên văn `${PDMS_DATABASE_PASSWORD}`** làm mật khẩu. Cách đáng tin: không đặt khoá bí mật trong file, để `AutomaticEnv` + khoá có `SetDefault`/`BindEnv` (xem hàng 3). **Chưa chạy Viper** để xác nhận. | `[nguồn]` `[chưa chạy]` |
| 2 | §2 "Config file locations (priority: last wins)" | Comment | README **không nêu** thứ tự `AddConfigPath` (chỉ nói "multiple paths may be searched"); tôi không xác nhận được "last wins". Với Viper, nhiều người hiểu là **đường dẫn thêm trước ưu tiên trước** — đây là hiểu biết chung, **chưa kiểm**. Đừng dựa vào comment này. | `[nguồn]` `[chưa chạy]` |
| 3 | §2 `AutomaticEnv()` + `Unmarshal` | Env ghi đè file | README mô tả `AutomaticEnv` là tìm biến môi trường có tiền tố và nạp vào, **không nói** nó áp dụng cho khoá chưa có trong file/default khi `Unmarshal`. Có báo cáo rộng rãi trong cộng đồng rằng khoá chỉ tồn tại ở env sẽ **không** vào struct nếu chưa `BindEnv`/`SetDefault` (ở một số phiên bản) — **không kiểm trực tiếp** ở đây. Biện pháp chắc chắn: `v.BindEnv("database.password")` cho từng khoá bí mật và kiểm tra **bắt buộc không rỗng** sau Unmarshal (xem Bài 43: `LookupEnv` có thể thành công với giá trị rỗng). | `[nguồn]` `[chưa chạy]` |
| 4 | §2 thứ tự ưu tiên | "Env override file" | README: ưu tiên **Set > flag > env > file > kv store > default** (khớp Bài 43/ghi chú Viper). Hàng "Server.Port int" … `SetEnvKeyReplacer(".","_")` + `SetEnvPrefix("PDMS")` ⇒ `PDMS_SERVER_PORT` đúng như comment trong bài. | `[nguồn]` |
| 5 | §2 `err.(viper.ConfigFileNotFoundError)` | Ép kiểu trực tiếp | README dùng **`errors.As`** và nhắc `viper.FileLookupError` (không thấy `ConfigFileNotFoundError` trên trang đã đọc). Ép kiểu trực tiếp không bắt được lỗi bọc (`%w`). Cách an toàn: `var nf viper.ConfigFileNotFoundError; errors.As(err, &nf)` **hoặc** kiểm tra tên kiểu theo phiên bản bạn dùng. Chưa kiểm tên kiểu trên Viper hiện hành. | `[nguồn]` `[chưa chạy]` |
| 6 | §3 `zap.NewProductionConfig` + `AddCallerSkip(0)` | Cấu hình | Mã zap `config.go`: production mặc định **Level Info**, **sampling `Initial: 100, Thereafter: 100`** (sau 100 log đầu cùng message trong mỗi giây, chỉ giữ mỗi log thứ 100) — Tip 2 "sample 100/s" **nói gần đúng nhưng không chính xác**; development **không bật sampling**, level mặc định Debug. `AddCallerSkip(0)` là **không làm gì** (mặc định 0). `AddCaller()` đã bật sẵn trong config; thêm lần nữa vô hại. | `[nguồn]` |
| 7 | §3 JSON mẫu `"ts": "2026-05-01T10:30:45.123Z"`, `"elapsed": "2.3ms"` | Đầu ra production | Production EncoderConfig: **`EncodeDuration: SecondsDurationEncoder`** ⇒ `zap.Duration` ra **số giây (ví dụ `0.0023`)**, không phải chuỗi `"2.3ms"`; `EncodeTime` mặc định **Epoch** (bài ghi đè sang ISO8601 nên `ts` đúng định dạng nếu đã đặt như trong code). Mẫu JSON trong bài **không khớp** với cấu hình đưa ra. | `[nguồn]` |
| 8 | §3 `zap.ParseAtomicLevel(level)` | Hàm | Trang `config.go` đã đọc không chứa hàm này; **chưa xác nhận tồn tại**. Hàm tôi biết chắc theo docs thường dùng là `zap.NewAtomicLevelAt(...)` / `AtomicLevel.UnmarshalText`. Hãy kiểm tên trong phiên bản bạn dùng. | `[chưa chạy]` |
| 9 | §3 `GetDocument`: biến `start` | Dùng `time.Since(start)` | `start` **chưa khai báo** ⇒ không biên dịch. Thêm `start := time.Now()`. | `[mô hình]` |
| 10 | §3 bảng "Zap vs slog" | "slog: Good" | **`log/slog` có trong stdlib từ Go 1.21** nên với dự án mới là lựa chọn mặc định hợp lý; bài chỉ cho "Good". Đã chạy: `slog.NewJSONHandler` in `"elapsed":2300000` — **Duration thành số nano-giây** (không phải chuỗi), `TextHandler` in `elapsed=2.3ms`; `AddSource` cho `"source":{"function","file","line"}`; **`go vet` bắt lỗi** `call to slog.Logger.Info missing a final value` khi truyền đối số lẻ. Hiệu năng zap vs slog: **không đo**. | `[chạy]` |
| 11 | Tip 4 "không log dữ liệu nhạy cảm" | Cảnh báo | Đã chạy: `slog` in **`"pwd":"secret"` nguyên văn** — logger không tự che gì. Dùng kiểu `LogValuer` che giá trị (xem Bài 43 hàng `%+v`), hoặc `ReplaceAttr`. Chính email (ví dụ trong mẫu "user login") cũng là dữ liệu cá nhân — cân nhắc băm. | `[chạy]` |
| 12 | §4 `span.SetStatus(codes.Ok, "")` | Đặt Ok khi thành công | Spec OTel: **thư viện instrumentation "SHOULD NOT" đặt Ok** (để `Unset`); ứng dụng *được phép* đặt Ok, và Ok là **cuối cùng** (không thể đổi lại). Với mã ứng dụng không bắt buộc; nhiều đội để `Unset`. Với `codes.Error` thì `SetStatus` + `RecordError` đúng như bài. | `[nguồn]` |
| 13 | §4 `AlwaysSample` vs "10% prod" + Tip 5 "luôn sample nếu error" | Cấu hình | `TraceIDRatioBased` quyết định **trước khi biết có lỗi** (head sampling), nên **không thể** "luôn lấy mẫu khi có lỗi" chỉ bằng sampler; cần tail sampling ở Collector. Bài viết "ParentBased + TraceIDRatio" chỉ giúp nhất quán với trace cha. (Spec sampler chưa đọc trong lượt này — dựa vào định nghĩa head sampling.) | `[mô hình]` `[chưa chạy]` |
| 14 | §5 `documentsCreated ... []string{"owner_id","status"}` | Nhãn Prometheus | `owner_id` là nhãn **cardinality cao** (một chuỗi thời gian cho mỗi chủ sở hữu) ⇒ bộ nhớ Prometheus phình. Chỉ dùng nhãn tập hữu hạn (status, method). `c.FullPath()` đúng (mẫu route, không phải URL thật); với route không khớp nó trả chuỗi rỗng — kiểm. | `[mô hình]` `[chưa chạy]` |
| 15 | §5 `/metrics` cùng cổng, không auth | Endpoint | Đặt sau cùng router có `JWTMiddleware` sẽ bị chặn; mở công khai thì lộ số liệu — nên dùng cổng/management riêng. | `[mô hình]` |
| 16 | §4 `semconv.SchemaURL` + `otelgin` + `otelgorm` | Import | Không tải được; tên package semconv có **phiên bản trong đường dẫn** (`.../semconv/v1.x`), `otelgin` thuộc `go.opentelemetry.io/contrib`. Số phiên bản chính xác **chưa kiểm** ⇒ copy bài sẽ cần chỉnh import. | `[chưa chạy]` |
| 17 | §1 "OTEL: auto-instrument Gin + GORM + HTTP client" | Tóm tắt | Là mô tả khả năng; từng gói chưa kiểm. Prometheus/Zap/OTel là ba hệ độc lập — đừng nhầm "tự động" với "không cần cấu hình". | `[chưa chạy]` |

### Mẫu dùng ngay (chạy được: stdlib `slog`)

```go
type Secret string
func (Secret) LogValue() slog.Value { return slog.StringValue("***") }

l := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{AddSource: true}))
l.Info("login", "email_hash", h, "pwd", Secret("hunter2")) // mật khẩu hiển thị ***
```
Đoạn trên dùng chức năng `LogValuer` đã có trong `slog` (cơ chế đã thấy trong docs); **ví dụ cụ thể chưa chạy riêng** — hãy tự chạy rồi ghi `[chạy]`.

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Tin `${VAR}` trong YAML | mật khẩu = chuỗi `${...}` | `BindEnv` + kiểm bắt buộc |
| Mẫu JSON log không khớp config | dashboard parse sai | kiểm đầu ra thật |
| Nhãn Prometheus `owner_id` | cardinality nổ | nhãn hữu hạn |
| Head sampling mà muốn "luôn lấy lỗi" | mất trace lỗi | tail sampling ở Collector |
| Log mật khẩu | rò bí mật | `LogValuer`/`ReplaceAttr` |
| `slog` đối số lẻ | log sai | chạy `go vet` |

### Lab & tự kiểm tra
1. Viết cấu hình bằng `slog` với `ReplaceAttr` che mọi khoá tên `password|token|secret`; kiểm thử bằng bảng.
2. Đặt Viper (cần mạng): thử `${VAR}` trong YAML, `BindEnv`, và ghi kết quả — chỉ khi đó mới đổi nhãn.
3. [ ] Vì sao `elapsed` không phải chuỗi trong zap production? [ ] Head vs tail sampling? [ ] Vì sao `owner_id` không nên là nhãn?
