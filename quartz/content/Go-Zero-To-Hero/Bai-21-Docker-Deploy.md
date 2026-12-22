---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 21: Docker, CI/CD & Kubernetes Deployment

> **Mục tiêu:** Đóng gói Go service thành Docker image tối ưu, thiết lập CI/CD pipeline, và deploy lên Kubernetes với health checks, resource limits.

---

## 1. Tại sao Go + Docker là "perfect match"?

```
┌──────────────────────────────────────────────────────────────┐
│             GO + DOCKER — PERFECT MATCH                      │
│                                                              │
│  Go compiles to SINGLE STATIC BINARY                         │
│  → Không cần JVM, Python runtime, Node.js                   │
│  → Image size: Go ~10MB vs Java Spring ~200MB+              │
│                                                              │
│  Java Spring Boot image:                                     │
│  ┌─────────────────────────────────┐                        │
│  │ ubuntu:22.04          ~80MB     │                        │
│  │ + JDK 21              ~180MB    │                        │
│  │ + app.jar             ~50MB     │                        │
│  │ = TOTAL               ~310MB   │                        │
│  └─────────────────────────────────┘                        │
│                                                              │
│  Go service image (distroless):                              │
│  ┌─────────────────────────────────┐                        │
│  │ gcr.io/distroless/static ~2MB   │                        │
│  │ + ./server binary        ~10MB  │                        │
│  │ = TOTAL                  ~12MB  │                        │
│  └─────────────────────────────────┘                        │
│                                                              │
│  → 25x smaller image → faster pull → faster startup         │
└──────────────────────────────────────────────────────────────┘
```

---

## 2. Multi-stage Dockerfile

```dockerfile
# ── Stage 1: Builder ──────────────────────────────────────────
FROM golang:1.22-alpine AS builder

# Security: non-root build
RUN addgroup -g 1001 appgroup && \
    adduser -D -u 1001 -G appgroup appuser

WORKDIR /app

# Cache dependencies (layer cache optimization)
# Copy go.mod/go.sum TRƯỚC khi copy source code
# → Chỉ re-download deps khi go.mod thay đổi
COPY go.mod go.sum ./
RUN go mod download && go mod verify

# Copy source code
COPY . .

# Build với optimizations
RUN CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64 \
    go build \
      -ldflags="-s -w \
        -X main.Version=${VERSION} \
        -X main.BuildTime=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
        -X main.GitCommit=${GIT_COMMIT}" \
      -trimpath \
      -o /app/bin/server \
      ./cmd/server/

# -s: strip symbol table
# -w: strip DWARF debug info
# -trimpath: remove build path from binary
# CGO_ENABLED=0: static binary (no C dependencies)

# ── Stage 2: Runtime (Distroless) ────────────────────────────
# gcr.io/distroless/static: only ca-certificates + timezone data
# No shell, no package manager → minimal attack surface
FROM gcr.io/distroless/static-debian12:nonroot AS runtime

WORKDIR /app

# Copy binary from builder
COPY --from=builder /app/bin/server .

# Copy config (nếu cần — prefer env vars)
COPY --from=builder /app/config/config.yaml ./config/

# Non-root user (security best practice)
USER nonroot:nonroot

# Expose port
EXPOSE 8080

# Health check (Docker will restart if unhealthy)
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["/app/server", "--health-check"]
# Hoặc dùng wget/curl nếu dùng image có shell:
# HEALTHCHECK CMD wget -qO- http://localhost:8080/health || exit 1

ENTRYPOINT ["/app/server"]
```

---

## 3. docker-compose cho local development

```yaml
# docker-compose.yml
version: "3.9"

services:
  pdms-service:
    build:
      context: .
      dockerfile: Dockerfile
      target: builder           # Dùng builder stage cho dev (có shell)
      args:
        - VERSION=dev
        - GIT_COMMIT=local
    image: pdms-service:dev
    container_name: pdms-service
    restart: unless-stopped
    ports:
      - "8080:8080"
      - "2345:2345"             # Delve debugger port
    environment:
      - PDMS_SERVER_PORT=8080
      - PDMS_DATABASE_HOST=postgres
      - PDMS_DATABASE_USER=pdms
      - PDMS_DATABASE_PASSWORD=pdms_dev_password
      - PDMS_DATABASE_NAME=pdms
      - PDMS_KAFKA_BROKERS=kafka:9092
      - PDMS_REDIS_HOST=redis
      - PDMS_JWT_SECRET=dev-secret-change-in-prod
      - PDMS_LOG_LEVEL=debug
      - PDMS_ENV=development
    depends_on:
      postgres:
        condition: service_healthy
      kafka:
        condition: service_healthy
      redis:
        condition: service_healthy
    volumes:
      - .:/app                  # Source mount cho hot reload
    networks:
      - pdms-network

  postgres:
    image: postgres:16-alpine
    container_name: pdms-postgres
    restart: unless-stopped
    environment:
      POSTGRES_USER: pdms
      POSTGRES_PASSWORD: pdms_dev_password
      POSTGRES_DB: pdms
    ports:
      - "5432:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
      - ./migrations:/docker-entrypoint-initdb.d  # Auto-run migrations
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U pdms"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - pdms-network

  kafka:
    image: confluentinc/cp-kafka:7.6.0
    container_name: pdms-kafka
    restart: unless-stopped
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://kafka:9092
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@kafka:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      CLUSTER_ID: MkU3OEVBNTcwNTJENDM2Qk
    ports:
      - "9092:9092"
    healthcheck:
      test: ["CMD", "kafka-broker-api-versions", "--bootstrap-server", "kafka:9092"]
      interval: 15s
      timeout: 10s
      retries: 5
    networks:
      - pdms-network

  redis:
    image: redis:7-alpine
    container_name: pdms-redis
    restart: unless-stopped
    command: redis-server --appendonly yes --requirepass redis_dev_password
    ports:
      - "6379:6379"
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "-a", "redis_dev_password", "ping"]
      interval: 10s
      timeout: 5s
      retries: 3
    networks:
      - pdms-network

  # Optional: Jaeger for tracing (dev only)
  jaeger:
    image: jaegertracing/all-in-one:latest
    container_name: pdms-jaeger
    ports:
      - "16686:16686"   # Jaeger UI
      - "4318:4318"     # OTLP HTTP
    networks:
      - pdms-network

volumes:
  postgres_data:
  redis_data:

networks:
  pdms-network:
    driver: bridge
```

---

## 4. Live Reload với Air

```toml
# .air.toml — hot reload cho Go development
root = "."
tmp_dir = "tmp"

[build]
  cmd = "go build -o ./tmp/main ./cmd/server/"
  bin = "./tmp/main"
  delay = 1000
  include_ext = ["go", "tpl", "tmpl", "html"]
  exclude_dir = ["assets", "tmp", "vendor", "testdata"]
  exclude_file = []
  exclude_regex = ["_test.go"]
  kill_delay = "0s"
  log = "build-errors.log"
  
[log]
  time = false

[color]
  main = "magenta"
  watcher = "cyan"
  build = "yellow"
  runner = "green"

[misc]
  clean_on_exit = true
```

```bash
# go install github.com/air-verse/air@latest
air  # Tự động reload khi thay đổi source code
```

---

## 5. CI/CD Pipeline — GitHub Actions

```yaml
# .github/workflows/ci.yml
name: CI/CD Pipeline

on:
  push:
    branches: [main, develop]
  pull_request:
    branches: [main]

env:
  REGISTRY: ghcr.io
  IMAGE_NAME: ${{ github.repository }}/pdms-service

jobs:
  # ── Job 1: Test ──────────────────────────────────────────────
  test:
    runs-on: ubuntu-latest
    
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_USER: test
          POSTGRES_PASSWORD: test
          POSTGRES_DB: pdms_test
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
    
    steps:
      - uses: actions/checkout@v4
      
      - name: Setup Go
        uses: actions/setup-go@v5
        with:
          go-version: "1.22"
          cache: true                     # Cache go modules
      
      - name: Lint
        uses: golangci/golangci-lint-action@v4
        with:
          version: latest
      
      - name: Test with Race Detection
        run: |
          go test -race -cover -coverprofile=coverage.out ./...
        env:
          DATABASE_URL: postgres://test:test@localhost:5432/pdms_test?sslmode=disable
      
      - name: Upload Coverage
        uses: codecov/codecov-action@v4
        with:
          files: coverage.out
  
  # ── Job 2: Security Scan ─────────────────────────────────────
  security:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - name: Run Gosec Security Scanner
        uses: securego/gosec@master
        with:
          args: ./...
      
      - name: Trivy vulnerability scan
        uses: aquasecurity/trivy-action@master
        with:
          scan-type: fs
          exit-code: 1
          severity: CRITICAL,HIGH

  # ── Job 3: Build & Push Image ────────────────────────────────
  build:
    needs: [test, security]
    runs-on: ubuntu-latest
    if: github.ref == 'refs/heads/main'
    
    outputs:
      image-tag: ${{ steps.meta.outputs.tags }}
      image-digest: ${{ steps.build.outputs.digest }}
    
    steps:
      - uses: actions/checkout@v4
      
      - name: Login to Container Registry
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      
      - name: Extract metadata
        id: meta
        uses: docker/metadata-action@v5
        with:
          images: ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}
          tags: |
            type=sha,prefix={{branch}}-
            type=raw,value=latest,enable={{is_default_branch}}
      
      - name: Build and push
        id: build
        uses: docker/build-push-action@v5
        with:
          context: .
          push: true
          tags: ${{ steps.meta.outputs.tags }}
          labels: ${{ steps.meta.outputs.labels }}
          cache-from: type=gha       # GitHub Actions cache
          cache-to: type=gha,mode=max
          build-args: |
            VERSION=${{ github.sha }}
            GIT_COMMIT=${{ github.sha }}
  
  # ── Job 4: Deploy to K8s ─────────────────────────────────────
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment: production
    
    steps:
      - uses: actions/checkout@v4
      
      - name: Deploy to Kubernetes
        uses: azure/k8s-deploy@v4
        with:
          manifests: |
            k8s/deployment.yaml
            k8s/service.yaml
          images: |
            ${{ needs.build.outputs.image-tag }}
```

---

## 6. Kubernetes Manifests

```yaml
# k8s/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: pdms-service
  namespace: pdms
  labels:
    app: pdms-service
    version: "1.0"
spec:
  replicas: 3
  selector:
    matchLabels:
      app: pdms-service
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1          # Max extra pods during update
      maxUnavailable: 0    # Zero downtime deployment
  template:
    metadata:
      labels:
        app: pdms-service
      annotations:
        prometheus.io/scrape: "true"
        prometheus.io/port: "8080"
        prometheus.io/path: "/metrics"
    spec:
      # Security Context
      securityContext:
        runAsNonRoot: true
        runAsUser: 1001
        fsGroup: 1001
      
      containers:
        - name: pdms-service
          image: ghcr.io/bach/pdms-service:latest
          imagePullPolicy: Always
          
          ports:
            - containerPort: 8080
              name: http
          
          # Environment from Secrets & ConfigMaps
          env:
            - name: PDMS_DATABASE_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: pdms-secrets
                  key: database-password
            - name: PDMS_JWT_SECRET
              valueFrom:
                secretKeyRef:
                  name: pdms-secrets
                  key: jwt-secret
          
          envFrom:
            - configMapRef:
                name: pdms-config
          
          # Resource limits — CRITICAL cho stability
          resources:
            requests:
              memory: "128Mi"
              cpu: "100m"
            limits:
              memory: "512Mi"
              cpu: "500m"
          
          # Health checks
          livenessProbe:               # Restart container nếu fail
            httpGet:
              path: /health/live
              port: 8080
            initialDelaySeconds: 30
            periodSeconds: 10
            failureThreshold: 3
          
          readinessProbe:              # Remove from LB nếu fail
            httpGet:
              path: /health/ready
              port: 8080
            initialDelaySeconds: 10
            periodSeconds: 5
            failureThreshold: 3
          
          startupProbe:                # Cho phép slow startup
            httpGet:
              path: /health/live
              port: 8080
            failureThreshold: 30
            periodSeconds: 10
          
          # Security
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          
          # Graceful shutdown
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
      
      # Graceful termination period
      terminationGracePeriodSeconds: 60
      
      # Spread pods across nodes
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app: pdms-service

---
# k8s/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: pdms-service
  namespace: pdms
spec:
  selector:
    app: pdms-service
  ports:
    - name: http
      port: 80
      targetPort: 8080
  type: ClusterIP

---
# k8s/hpa.yaml — Horizontal Pod Autoscaler
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: pdms-service-hpa
  namespace: pdms
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: pdms-service
  minReplicas: 3
  maxReplicas: 20
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
    - type: Resource
      resource:
        name: memory
        target:
          type: Utilization
          averageUtilization: 80
```

---

## 7. Health Check Endpoints

```go
// Health check handler — K8s expects specific paths
func (h *HealthHandler) RegisterRoutes(r *gin.Engine) {
    health := r.Group("/health")
    {
        health.GET("/live",  h.Liveness)   // K8s livenessProbe
        health.GET("/ready", h.Readiness)  // K8s readinessProbe
        health.GET("",       h.Full)       // Full health report
    }
}

// Liveness: "Is the process alive?"
// → Simple check, chỉ fail nếu process thực sự broken
func (h *HealthHandler) Liveness(c *gin.Context) {
    c.JSON(200, gin.H{"status": "alive"})
}

// Readiness: "Can the service handle requests?"
// → Check dependencies — fail nếu DB/Redis không kết nối được
func (h *HealthHandler) Readiness(c *gin.Context) {
    checks := map[string]string{}
    allOK := true

    // Check PostgreSQL
    if err := h.db.SqlDB().PingContext(c.Request.Context()); err != nil {
        checks["postgres"] = "unhealthy: " + err.Error()
        allOK = false
    } else {
        checks["postgres"] = "healthy"
    }

    // Check Redis
    if err := h.rdb.Ping(c.Request.Context()).Err(); err != nil {
        checks["redis"] = "unhealthy: " + err.Error()
        allOK = false
    } else {
        checks["redis"] = "healthy"
    }

    status := 200
    statusText := "ready"
    if !allOK {
        status = 503
        statusText = "not ready"
    }

    c.JSON(status, gin.H{
        "status": statusText,
        "checks": checks,
    })
}
```

---

## 8. Tips & Tricks

```
💡 TIP 1: Multi-stage build = small + secure image
   Builder stage: có Go toolchain, source code
   Runtime stage: chỉ có binary
   → Không leak source code hay Go tools vào production

💡 TIP 2: distroless vs alpine
   distroless: no shell → harder to debug, most secure
   alpine: có /bin/sh → easier debug, still tiny
   Production: distroless. Debug: alpine + ephemeral containers

💡 TIP 3: ReadinessProbe != LivenessProbe
   Liveness: chỉ fail khi process cần restart (deadlock, OOM)
   Readiness: fail khi dependency down → K8s stop routing traffic
   Cấu hình sai → restart loop hoặc traffic đến pod lỗi

💡 TIP 4: resource.requests = JVM -Xmx equivalent
   Go service dùng ít memory hơn Java nhiều
   Start với requests: 128Mi, limits: 512Mi
   Điều chỉnh sau khi có metrics thực tế

💡 TIP 5: preStop sleep 5s + terminationGracePeriodSeconds: 60
   preStop sleep 5s → K8s cần thời gian update Endpoints
   terminationGracePeriod 60s → service hoàn thành requests hiện tại
```

---

## 9. Tổng kết Bài 21

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Multi-stage Dockerfile → image 12MB vs 310MB    │
│  ✅ CGO_ENABLED=0 → static binary, distroless ready │
│  ✅ docker-compose cho local dev với health checks  │
│  ✅ Air cho hot reload trong development             │
│  ✅ CI: lint → test -race → security scan → build  │
│  ✅ K8s: readiness ≠ liveness probe (rất quan trọng)│
│  ✅ HPA tự động scale theo CPU/memory              │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-22-Microservices-Patterns|Bài 22: Microservices Patterns trong Go]]

---
*Tags: #go #docker #kubernetes #cicd #deployment #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. `[chạy]` = chạy thật trên Go 1.24.7 (biên dịch tĩnh, đo kích thước, thử `-ldflags -X`). **Không có Docker daemon** (client có, daemon không chạy) và registry bị chặn ⇒ **chưa build image, chưa chạy compose, chưa áp manifest K8s**. `[nguồn]` = đã đọc: go.dev/doc/go1.25, docs.github.com (service containers), README distroless, Docker Hub `postgres`. Trang Kubernetes *container lifecycle hooks* bị cắt cụt nên các điểm về `preStop` chỉ là `[mô hình]`/`[chưa chạy]`. Liên quan: [[Go-Zero-To-Hero/Bai-44-TCP-HTTPClient-Exec-Signals|Bài 44]] (SIGTERM, 30 s), [[Go-Zero-To-Hero/Bai-12-Gin-Advanced|Bài 12]] (Shutdown), [[Go-Zero-To-Hero/Bai-43-CLI-Flags-Subcommands-EnvVars|Bài 43]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §2 `-X main.Version=${VERSION}` | Truyền phiên bản | Dockerfile **không khai báo `ARG VERSION`/`GIT_COMMIT`** trong stage `builder` ⇒ `${VERSION}` rỗng. Đã chạy: `VERSION=` rỗng ⇒ `-X main.Version=` làm biến thành **chuỗi rỗng** (in ra `v= `, không phải giá trị mặc định `dev`); `GitCommit` rỗng tương tự. Thêm `ARG VERSION=dev` / `ARG GIT_COMMIT=none` sau `FROM`. `BuildTime=$(date …)` hoạt động (đã chạy) nhưng làm build **không tái lập được**. | `[chạy]` |
| 2 | §1 kích thước "Go ~10MB, tổng ~12MB, nhỏ hơn 25 lần" | Số liệu | Đã đo binary mẫu (net/http, `CGO_ENABLED=0 -trimpath -ldflags "-s -w"`): **5.968.056 byte (≈5,7 MiB)**; không có `-s -w`: **8.891.880 byte**; `file`/`ldd`: *statically linked / not a dynamic executable*. Kích thước **thật của dịch vụ PDMS** (gin+gorm+sarama+…) lớn hơn, chưa đo. README distroless: `static-debian13` "around 2 MiB". Con số Java ~310MB **không đo/không nguồn** (image JRE slim/jlink nhỏ hơn nhiều); "25x" chỉ là phép chia hai số trong bài. | `[chạy]` `[nguồn]` `[chưa chạy]` |
| 3 | §2 `FROM golang:1.22-alpine` + CI `go-version: "1.22"` | Phiên bản | Go 1.22 **đã quá cũ** (bản mới: Go 1.27 phát hành 19/08/2026, Go 1.26 ngày 10/02/2026 — nguồn ở phần tóm tắt các bài 24–25). Ghim bản **đang được hỗ trợ**; nếu `go.mod` yêu cầu cao hơn toolchain trong image, Go có thể cố tải toolchain (cần mạng). `GOARCH=amd64` cố định sẽ sai khi build cho node ARM — dùng `TARGETARCH` của BuildKit. | `[nguồn]` `[mô hình]` |
| 4 | §2 runtime `static-debian12:nonroot` | Tag | README distroless hiện liệt kê **`static-debian13`** và nói không ghi distro thì chọn debian13; trang **không liệt kê debian12** (không có nghĩa tag cũ biến mất — chưa kiểm). README **không nêu** thành phần (ca-certs, tzdata, `/etc/passwd`) hay UID của `nonroot`; câu "chỉ có ca-certificates + timezone data" trong bài **chưa xác nhận từ nguồn đã đọc**. | `[nguồn]` `[chưa chạy]` |
| 5 | §2 `HEALTHCHECK … ["/app/server","--health-check"]` | Docker restart nếu unhealthy | (a) Comment sai: Docker chỉ đánh dấu `unhealthy`; **không tự restart** (restart do orchestrator/`restart` policy phụ thuộc). (b) Kubernetes **không dùng** `HEALTHCHECK` của Dockerfile (dùng probes ở §6) — điều này tôi biết chung nhưng **chưa kiểm lại** với tài liệu K8s trong lượt này. (c) Binary trong bài **không có cờ `--health-check`**; tôi đã viết thử một bản stdlib (gọi `GET /health/live`, `os.Exit(1)` nếu lỗi) để chứng minh khả thi, nhưng **chưa chạy trong container distroless**. | `[mô hình]` `[chưa chạy]` |
| 6 | §3 `target: builder` + `volumes: .:/app` | Dev có shell, hot reload | Mount `.:/app` **che toàn bộ `/app`** của image (kể cả `bin/server` đã build). Stage `builder` **không có `CMD`/`ENTRYPOINT` chạy ứng dụng** (chỉ `golang:alpine` mặc định `sh`) ⇒ container `pdms-service` sẽ **thoát ngay** hoặc không chạy server. Phần Air (§4) mới là thứ cần làm lệnh chạy (`command: air`). Cổng `2345` (Delve) không có Delve trong image. Suy ra từ cấu hình, **chưa chạy compose**. | `[mô hình]` `[chưa chạy]` |
| 7 | §3 Redis `--requirepass redis_dev_password` | Healthcheck dùng `-a` | App được truyền `PDMS_REDIS_HOST=redis` nhưng **không có biến mật khẩu Redis** ⇒ ứng dụng xác thực thất bại (mã Bài 20 dùng `cfg.Password`). Healthcheck `redis-cli -a …` còn đưa mật khẩu lên **dòng lệnh** (hiện trong `ps`) và cảnh báo của redis-cli. Mật khẩu/JWT secret viết thẳng vào `docker-compose.yml` chỉ chấp nhận cho **dev**; đừng commit file `.env` thật. | `[mô hình]` |
| 8 | §3 `./migrations:/docker-entrypoint-initdb.d` | "Auto-run migrations" | Docker Hub `postgres`: chỉ chạy `*.sql`, `*.sql.gz`, `*.sh` theo **thứ tự tên đã sắp xếp**, và **chỉ khi thư mục dữ liệu rỗng** (lần khởi tạo đầu); script lỗi rồi restart thì các script còn lại **không chạy**. Hệ quả: (1) thêm migration mới sau đó **không tự chạy**; (2) nếu dùng quy ước `NNN_x.up.sql` / `NNN_x.down.sql` (như golang-migrate) thì **file `.down.sql` cũng khớp `*.sql`** và sẽ bị chạy — tôi suy ra từ quy tắc khớp đuôi, **chưa chạy**. Dùng công cụ migrate riêng. | `[nguồn]` `[mô hình]` |
| 9 | §3 `version: "3.9"`, `jaegertracing/all-in-one:latest`, Kafka | Compose | `version:` ở compose spec hiện là trường lỗi thời (docs Compose; **chưa đọc lại trong lượt này**). `latest` không ghim ⇒ không tái lập. Cấu hình Kafka KRaft thiếu `KAFKA_LISTENER_SECURITY_PROTOCOL_MAP` (cp-kafka thường cần) và `ADVERTISED_LISTENERS=PLAINTEXT://kafka:9092` khiến **client trên máy host không phân giải được `kafka`** dù đã publish cổng 9092 — **chưa chạy**. | `[chưa chạy]` |
| 10 | §5 job `test` + `DATABASE_URL=…@localhost:5432` | Dịch vụ Postgres | Docs GitHub: job chạy **trực tiếp trên runner** phải **map cổng** (`ports: ["5432:5432"]`) rồi truy cập qua `localhost:<port>`. Service `postgres` trong bài **không có `ports:`** ⇒ kết nối `localhost:5432` sẽ thất bại. Thêm `ports`. | `[nguồn]` |
| 11 | §5 job `deploy` | `azure/k8s-deploy@v4` | **Thiếu bước xác thực/ngữ cảnh cluster** (kubeconfig, `azure/k8s-set-context` hoặc tương đương) ⇒ không biết triển khai tới đâu. `images: ${{ needs.build.outputs.image-tag }}`: đầu ra `tags` của `metadata-action` là **nhiều dòng (nhiều tag)** ⇒ truyền vào `images` cần chọn một tag cụ thể/digest (`image-digest` được khai báo nhưng **không dùng**). Manifest lại ghi `image: …:latest` + `imagePullPolicy: Always` ⇒ nên ghim theo digest. Chưa chạy workflow. | `[mô hình]` `[chưa chạy]` |
| 12 | §5 `uses: …@master` (gosec, trivy), `golangci-lint version: latest` | Action | Dùng nhánh `master`/`latest` nghĩa là code bên thứ ba **thay đổi dưới chân bạn**; thực hành hardening khuyến nghị **ghim theo commit SHA** (khuyến nghị chung, **chưa đối chiếu trang GitHub trong lượt này**). Cũng ghim phiên bản golangci-lint. | `[chưa chạy]` |
| 13 | §6 `resources.limits.cpu: 500m` | "CRITICAL cho stability" | Go 1.25 đổi `GOMAXPROCS` mặc định: runtime **xét giới hạn CPU cgroup** (khớp "CPU limit" của K8s, **không xét CPU request**) và **cập nhật định kỳ**; tắt nếu đặt biến môi trường `GOMAXPROCS`. Với **Go < 1.25 (như 1.22 trong bài)** `GOMAXPROCS` = số CPU của node ⇒ dễ bị **throttle** dưới limit 500m; dùng `automaxprocs` hoặc Go ≥ 1.25. Tương tự nên đặt `GOMEMLIMIT` ~ 80–90% memory limit (đề xuất chung, **chưa đo**). | `[nguồn]` `[chưa chạy]` |
| 14 | §8 Tip 4 "requests = JVM -Xmx" | So sánh | **Không đúng:** `requests` là lượng **đảm bảo cho lập lịch**; giới hạn trần mới gần với `-Xmx` (`limits`, vượt là OOMKill). | `[mô hình]` |
| 15 | §6 `preStop: exec /bin/sh -c "sleep 5"` | Cho K8s cập nhật Endpoints | Image runtime là **distroless (không có shell)** ⇒ `/bin/sh` **không tồn tại**; hook sẽ **lỗi** (hậu quả chính xác chưa đọc được — trang K8s bị cắt). Cách khác: bản K8s có hành động `sleep` gốc cho lifecycle hook (**phiên bản phát hành chưa kiểm**), hoặc để chính ứng dụng ngủ vài giây sau khi nhận SIGTERM trước `Shutdown`. | `[mô hình]` `[chưa chạy]` |
| 16 | §6 `terminationGracePeriodSeconds: 60` | Chờ request hoàn thành | Ứng dụng phải **xử lý SIGTERM** (xem Bài 44: `NotifyContext` + `stop()`; mặc định K8s: SIGTERM, 30 s, rồi SIGKILL — `[nguồn]` đã đọc ở Bài 44). Bài **không có đoạn code shutdown** nên kể cả 60 s cũng vô ích; và `Shutdown` không đợi WebSocket (Bài 12). | `[nguồn]` `[mô hình]` |
| 17 | §6 `readinessProbe` vs `startupProbe` | Cả hai cùng cấu hình | Khi có `startupProbe`, liveness/readiness mới bắt đầu sau khi startup thành công (theo mô tả probe K8s — **hiểu biết chung, chưa đọc lại**); `initialDelaySeconds` của liveness (30) khi đó **thừa**. `failureThreshold: 30 × 10s = 300s` cho phép khởi động tối đa 5 phút. | `[chưa chạy]` |
| 18 | §7 `Readiness` kiểm Redis rồi 503 | "fail nếu DB/Redis không kết nối được" | Nếu Redis chỉ là **cache** (Bài 20) thì readiness fail khiến **toàn bộ pod bị rút khỏi Service** cùng lúc ⇒ sự cố Redis biến thành **sự cố toàn dịch vụ** (suy ra). Chỉ kiểm các phụ thuộc **bắt buộc**. Ngoài ra trả `err.Error()` trong body health lộ chi tiết nội bộ; `h.db.SqlDB()` là hàm minh hoạ (GORM thật: `db.DB()`). | `[mô hình]` |
| 19 | §6 `topologySpreadConstraints: DoNotSchedule` + 3 replica | Rải pod | Cụm có **ít hơn 3 node** thì pod dư ở trạng thái `Pending` (do `maxSkew: 1` trên hostname) — suy ra từ định nghĩa; **chưa chạy**. `HPA` memory 80% của `requests: 128Mi` kích hoạt scale sớm; hiệu quả với Go có GC cần đo thực tế. | `[mô hình]` `[chưa chạy]` |
| 20 | §2 `RUN addgroup … adduser …` ở builder | "non-root build" | `appuser` được tạo nhưng **không bao giờ dùng** (không có `USER` trong builder) — thừa. Runtime `USER nonroot:nonroot` là tên (UID số không xác nhận được từ README); manifest đặt `runAsUser: 1001` nên K8s dùng UID 1001, **khác** UID của `nonroot` trong image — ổn nếu ứng dụng không cần sở hữu file. | `[nguồn]` `[mô hình]` |

### Mẫu dùng ngay (chưa build image)

```dockerfile
FROM golang:1.26-alpine AS builder          # ghim bản đang được hỗ trợ
ARG VERSION=dev
ARG GIT_COMMIT=none
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w -X main.Version=${VERSION} -X main.GitCommit=${GIT_COMMIT}" \
    -o /out/server ./cmd/server
FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=builder /out/server /server
ENTRYPOINT ["/server"]
```
Đã chạy riêng phần `go build` tương đương (binary tĩnh, 5.968.056 byte); **các lệnh Docker chưa chạy**. Tag distroless lấy từ README đã đọc.

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Quên `ARG` | phiên bản rỗng trong binary | khai báo `ARG` + mặc định |
| `preStop` bằng shell trên distroless | hook lỗi | `sleep` gốc hoặc sleep trong ứng dụng |
| Readiness gắn cache | rút cả đội pod | chỉ phụ thuộc bắt buộc |
| initdb làm migration | không chạy lần sau; `.down.sql` bị chạy | công cụ migrate riêng |
| Go < 1.25 + CPU limit | throttle | nâng Go hoặc `automaxprocs` |
| Service Postgres thiếu `ports` | CI không kết nối | map cổng |
| Action `@master` | thay đổi ngoài kiểm soát | ghim SHA |

### Lab & tự kiểm tra
1. Chạy lại `go build -ldflags "-X main.Version=${VERSION}"` khi `VERSION` rỗng/không rỗng và xác nhận bằng chương trình in biến.
2. Khi có Docker daemon: build image theo mẫu và so `docker image ls` với 5,7 MiB đo được.
3. [ ] Vì sao `preStop` dùng shell hỏng trên distroless? [ ] `GOMAXPROCS` thay đổi thế nào từ Go 1.25? [ ] Vì sao readiness kiểm Redis cache nguy hiểm?
