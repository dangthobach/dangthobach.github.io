---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 18: gRPC với Go — Protobuf, Unary & Streaming

> **Mục tiêu:** Build gRPC services trong Go — proto3 definition, code generation, interceptors, server/client streaming, health check.

---

## 1. gRPC vs REST — Khi nào dùng?

```
┌──────────────────────────────────────────────────────────────┐
│                   gRPC vs REST                               │
├───────────────────────────┬──────────────────────────────────┤
│  REST                     │  gRPC                           │
├───────────────────────────┼──────────────────────────────────┤
│  JSON (text)              │  Protobuf (binary, 3-10x smaller)│
│  HTTP/1.1 (mostly)        │  HTTP/2 (multiplexed)           │
│  Any client               │  Generated stubs only           │
│  Discoverable/human read  │  Need .proto contract           │
│  No streaming built-in    │  4 streaming modes              │
│  Latency: higher          │  Latency: 2-7x lower            │
│  External APIs            │  Internal microservices         │
└───────────────────────────┴──────────────────────────────────┘

USE gRPC WHEN:
✅ Internal service-to-service communication
✅ High-throughput, low-latency requirements
✅ Bi-directional streaming (real-time)
✅ Multiple languages in the system
✅ Strict API contract enforcement
```

---

## 2. Proto Definition

```protobuf
// proto/document/v1/document.proto
syntax = "proto3";

package document.v1;

option go_package = "github.com/bach/pdms/gen/document/v1;documentv1";

import "google/protobuf/timestamp.proto";
import "google/protobuf/empty.proto";

// Messages
message Document {
  string id          = 1;
  string title       = 2;
  string content     = 3;
  string status      = 4;
  string owner_id    = 5;
  google.protobuf.Timestamp created_at = 6;
  google.protobuf.Timestamp updated_at = 7;
}

message GetDocumentRequest  { string id = 1; }
message CreateDocumentRequest {
  string title    = 1;
  string content  = 2;
  string owner_id = 3;
}
message ListDocumentsRequest {
  string owner_id = 1;
  int32  page     = 2;
  int32  limit    = 3;
}
message ListDocumentsResponse {
  repeated Document documents = 1;
  int64 total = 2;
}
message WatchDocumentRequest { string doc_id = 1; }
message DocumentEvent {
  string event_type = 1;
  Document document = 2;
  google.protobuf.Timestamp occurred_at = 3;
}

// Service definition — 4 types of RPC
service DocumentService {
  // Unary: 1 request → 1 response
  rpc GetDocument(GetDocumentRequest) returns (Document);
  rpc CreateDocument(CreateDocumentRequest) returns (Document);
  
  // Server streaming: 1 request → N responses
  rpc ListDocuments(ListDocumentsRequest) returns (stream Document);
  
  // Client streaming: N requests → 1 response
  rpc BulkCreateDocuments(stream CreateDocumentRequest) returns (ListDocumentsResponse);
  
  // Bidirectional streaming: N requests ↔ N responses
  rpc WatchDocument(stream WatchDocumentRequest) returns (stream DocumentEvent);
}
```

```bash
# Code generation
# Install tools
go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest

# Generate
protoc --go_out=. --go_opt=paths=source_relative \
       --go-grpc_out=. --go-grpc_opt=paths=source_relative \
       proto/document/v1/document.proto
```

---

## 3. Server Implementation

```go
// go get google.golang.org/grpc
// go get google.golang.org/protobuf

import (
    "google.golang.org/grpc"
    "google.golang.org/grpc/codes"
    "google.golang.org/grpc/status"
    pb "github.com/bach/pdms/gen/document/v1"
)

type documentGRPCServer struct {
    pb.UnimplementedDocumentServiceServer // Forward compatibility
    svc *DocumentService
}

// Unary RPC
func (s *documentGRPCServer) GetDocument(ctx context.Context, req *pb.GetDocumentRequest) (*pb.Document, error) {
    doc, err := s.svc.GetDocument(ctx, req.GetId())
    if err != nil {
        if errors.Is(err, ErrNotFound) {
            return nil, status.Errorf(codes.NotFound, "document %s not found", req.GetId())
        }
        return nil, status.Errorf(codes.Internal, "internal error: %v", err)
    }
    return toProto(doc), nil
}

// Server streaming — stream nhiều documents về client
func (s *documentGRPCServer) ListDocuments(req *pb.ListDocumentsRequest, stream pb.DocumentService_ListDocumentsServer) error {
    docs, _, err := s.svc.List(stream.Context(), req.GetOwnerId(), req.GetPage(), req.GetLimit())
    if err != nil {
        return status.Errorf(codes.Internal, "list: %v", err)
    }
    
    for _, doc := range docs {
        // Check if client cancelled
        if err := stream.Context().Err(); err != nil {
            return nil
        }
        
        if err := stream.Send(toProto(doc)); err != nil {
            return status.Errorf(codes.Unavailable, "send: %v", err)
        }
    }
    return nil
}

// Client streaming — nhận nhiều requests từ client
func (s *documentGRPCServer) BulkCreateDocuments(stream pb.DocumentService_BulkCreateDocumentsServer) error {
    var created []*pb.Document
    
    for {
        req, err := stream.Recv()
        if err == io.EOF {
            // Client done sending — send final response
            return stream.SendAndClose(&pb.ListDocumentsResponse{
                Documents: created,
                Total:     int64(len(created)),
            })
        }
        if err != nil {
            return status.Errorf(codes.Internal, "recv: %v", err)
        }
        
        doc, err := s.svc.Create(stream.Context(), req.GetTitle(), req.GetContent(), req.GetOwnerId())
        if err != nil {
            return status.Errorf(codes.Internal, "create: %v", err)
        }
        created = append(created, toProto(doc))
    }
}

// Bidirectional streaming — real-time document watching
func (s *documentGRPCServer) WatchDocument(stream pb.DocumentService_WatchDocumentServer) error {
    events := s.eventBus.Subscribe()
    defer s.eventBus.Unsubscribe(events)
    
    for {
        select {
        case <-stream.Context().Done():
            return nil
            
        case event := <-events:
            if err := stream.Send(&pb.DocumentEvent{
                EventType: event.Type,
                Document:  toProto(event.Doc),
            }); err != nil {
                return err
            }
        }
    }
}
```

---

## 4. Interceptors (Middleware for gRPC)

```go
// Unary interceptor — like middleware for single requests
func UnaryLoggingInterceptor(
    ctx context.Context,
    req interface{},
    info *grpc.UnaryServerInfo,
    handler grpc.UnaryHandler,
) (interface{}, error) {
    start := time.Now()
    
    // Before handler
    log.Printf("gRPC: %s called", info.FullMethod)
    
    resp, err := handler(ctx, req) // Call actual handler
    
    // After handler
    log.Printf("gRPC: %s completed in %v, err: %v", info.FullMethod, time.Since(start), err)
    
    return resp, err
}

// Auth interceptor — validate JWT from metadata
func UnaryAuthInterceptor(secret []byte) grpc.UnaryServerInterceptor {
    return func(ctx context.Context, req interface{}, info *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (interface{}, error) {
        // Skip auth for health check
        if info.FullMethod == "/grpc.health.v1.Health/Check" {
            return handler(ctx, req)
        }
        
        md, ok := metadata.FromIncomingContext(ctx)
        if !ok {
            return nil, status.Error(codes.Unauthenticated, "missing metadata")
        }
        
        tokens := md.Get("authorization")
        if len(tokens) == 0 {
            return nil, status.Error(codes.Unauthenticated, "missing token")
        }
        
        claims, err := parseJWT(strings.TrimPrefix(tokens[0], "Bearer "), secret)
        if err != nil {
            return nil, status.Error(codes.Unauthenticated, "invalid token")
        }
        
        // Inject into context
        ctx = context.WithValue(ctx, "userID", claims.UserID)
        return handler(ctx, req)
    }
}

// Start server với interceptors
func StartGRPCServer(svc *DocumentService, cfg Config) error {
    srv := grpc.NewServer(
        grpc.ChainUnaryInterceptor(
            UnaryLoggingInterceptor,
            UnaryAuthInterceptor(cfg.JWTSecret),
            grpc_recovery.UnaryServerInterceptor(), // recover from panics
        ),
        grpc.ChainStreamInterceptor(
            StreamLoggingInterceptor,
        ),
    )
    
    pb.RegisterDocumentServiceServer(srv, &documentGRPCServer{svc: svc})
    
    // Health check service
    grpc_health_v1.RegisterHealthServer(srv, health.NewServer())
    
    // Reflection — for grpcurl/grpc-ui
    reflection.Register(srv)
    
    lis, _ := net.Listen("tcp", ":50051")
    return srv.Serve(lis)
}
```

---

## 5. gRPC Client

```go
// Connect với options
conn, err := grpc.NewClient(
    "document-service:50051",
    grpc.WithTransportCredentials(insecure.NewCredentials()), // dev
    // grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{})), // prod
    grpc.WithDefaultCallOptions(
        grpc.MaxCallRecvMsgSize(10*1024*1024), // 10MB
    ),
)
defer conn.Close()

client := pb.NewDocumentServiceClient(conn)

// Unary call với timeout
ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
defer cancel()

// Attach JWT to request
ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+jwtToken)

doc, err := client.GetDocument(ctx, &pb.GetDocumentRequest{Id: "doc-123"})

// Client streaming
stream, _ := client.BulkCreateDocuments(ctx)
for _, req := range requests {
    stream.Send(req)
}
response, err := stream.CloseAndRecv()
```

---

## 6. Tips & Tricks

```
💡 TIP 1: Luôn embed UnimplementedXxxServer
   → Forward compatible khi thêm methods mới vào proto
   → Không implement method mới → default "Unimplemented" response

💡 TIP 2: status.Errorf thay vì plain error
   return nil, status.Errorf(codes.NotFound, "doc %s not found", id)
   → Client nhận đúng gRPC status code

💡 TIP 3: grpcurl để test thay vì curl
   grpcurl -plaintext localhost:50051 list
   grpcurl -d '{"id":"doc-123"}' localhost:50051 document.v1.DocumentService/GetDocument

💡 TIP 4: gRPC-gateway cho REST + gRPC cùng lúc
   → Tạo REST API tự động từ proto annotations
   → Giảm duplication giữa REST và gRPC services

💡 TIP 5: Tracing với OpenTelemetry
   grpc.WithUnaryInterceptor(otelgrpc.UnaryClientInterceptor())
   → Auto-propagate trace context qua gRPC calls
```

---

## 7. Tổng kết Bài 18

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Proto3 → codegen → type-safe server/client      │
│  ✅ 4 RPC types: unary, server/client/bidi stream  │
│  ✅ UnimplementedXxxServer cho forward compat       │
│  ✅ Interceptors = middleware cho unary + stream    │
│  ✅ metadata package để pass JWT, trace ID          │
│  ✅ Reflection + health check cho production         │
│  ✅ grpcurl để manual test gRPC endpoints            │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-19-Config-Log-Trace|Bài 19: Config, Logging & Distributed Tracing]]

---
*Tags: #go #grpc #protobuf #streaming #interceptors #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. Không tải được `grpc-go`/`protobuf` ⇒ **không có `[chạy]`**. `[nguồn]` = đã đọc: pkg.go.dev `google.golang.org/grpc` (**v1.86.0, 11/12/2026**; README: hỗ trợ "hai bản Go lớn mới nhất"), mã nguồn `server.go` và `clientconn.go` trên GitHub (nhánh `master`), pkg.go.dev `go-grpc-middleware/v2 .../recovery` (**v2.3.4, 21/08/2026**, trang cảnh báo có bản mới hơn). `[mô hình]` = suy ra từ mã. Liên quan: [[Go-Zero-To-Hero/Bai-7-Context-Cancellation|Bài 7]] (context), [[Go-Zero-To-Hero/Bai-19-Config-Log-Trace|Bài 19]] (OpenTelemetry), [[Go-Zero-To-Hero/Bai-22-Microservices-Patterns|Bài 22]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §4 `grpc.ChainStreamInterceptor(StreamLoggingInterceptor)` | Chỉ có logging cho stream | **Các RPC stream không được xác thực.** `UnaryAuthInterceptor` chỉ áp cho unary; `ListDocuments`, `BulkCreateDocuments`, `WatchDocument` (cả ba là stream) chỉ đi qua `StreamLoggingInterceptor` ⇒ **bất kỳ ai cũng gọi được** nếu cổng 50051 mở. Cần `StreamAuthInterceptor` tương ứng (đọc `metadata.FromIncomingContext(ss.Context())`, và bọc `ServerStream` để truyền context mới). | `[mô hình]` |
| 2 | §4 thứ tự chain | `Logging, Auth, Recovery` | Docs `grpc-go`: **interceptor đầu là ngoài cùng**, cuối là trong cùng quanh lời gọi thật. Docs `go-grpc-middleware` recovery: nên **đặt cuối chuỗi** "để middleware khác thấy trạng thái đã recover" — thứ tự trong bài **phù hợp tài liệu**. Đánh đổi cần biết: panic xảy ra **bên trong** logging/auth (ngoài recovery) sẽ không được bắt. Tên import `grpc_recovery` là của v1; ở v2 dùng `recovery.UnaryServerInterceptor(opts ...Option)`. | `[nguồn]` |
| 3 | §5 `grpc.NewClient` | "Connect với options" | `NewClient` (API mới, thay `Dial`/`DialContext` — hai hàm này ghi "Deprecated: use NewClient instead. Will be supported throughout 1.x"): **"No I/O is performed"** — chỉ kết nối khi có RPC đầu tiên; **resolver mặc định là `dns`**, còn `Dial` mặc định `passthrough`; các option `WithBlock`, `WithTimeout`, `WithReturnConnectionError`, `FailOnNonTempDialError` **bị bỏ qua**. Lỗi sai địa chỉ **không** hiện lúc `NewClient` mà lúc RPC đầu. Với tên như `document-service:50051` trong Kubernetes, hành vi dns vs passthrough đáng chú ý khi nâng cấp từ `Dial`. | `[nguồn]` |
| 4 | §5 `defer conn.Close()` trước khi kiểm `err` | Thứ tự | Nếu `NewClient` lỗi, `conn` là nil ⇒ `defer conn.Close()` chạy trên nil (kết quả không xác định). Kiểm `err` trước rồi mới `defer`. Ngôn ngữ Go. | `[mô hình]` |
| 5 | §5 `MaxCallRecvMsgSize(10MB)` | Client | Docs server: mặc định nhận tối đa **4 MiB**, gửi tối đa **`math.MaxInt32`**. Đặt phía **client** 10MB không giúp nếu **server** vẫn 4MB (`grpc.MaxRecvMsgSize` ở `NewServer`). Gửi payload lớn: chuyển sang stream/chia khúc. | `[nguồn]` |
| 6 | §4 `StartGRPCServer` | `srv.Serve(lis)` | Không có shutdown: docs `GracefulStop` "stops accepting new connections and RPCs and blocks until all pending RPCs are finished" — **stream dài (như `WatchDocument`) sẽ chặn `GracefulStop` mãi**; `Stop` hủy mọi RPC đang chạy. Cần: `GracefulStop` trong goroutine + timer rồi `Stop`. Ngoài ra `lis, _ := net.Listen` bỏ lỗi. | `[nguồn]` `[mô hình]` |
| 7 | §3 `WatchDocument` | "Bidirectional streaming — real-time document watching" | Hàm **không bao giờ gọi `stream.Recv()`** ⇒ trường `WatchDocumentRequest.doc_id` **bị bỏ qua**; mọi client nhận **mọi sự kiện của mọi tài liệu** (rò rỉ dữ liệu giữa người dùng). Cần `Recv` yêu cầu đầu tiên, lọc theo `doc_id` và kiểm quyền. Với một request duy nhất, server-streaming (không phải bidi) là đúng hơn. Ngoài ra `s.eventBus` **không có trong struct** `documentGRPCServer`. | `[mô hình]` |
| 8 | §3 `ListDocuments` | "Server streaming" | Mã gọi `svc.List(...)` lấy **cả trang vào bộ nhớ rồi mới `Send`** ⇒ streaming không tiết kiệm bộ nhớ; chỉ hữu ích nếu repository trả theo con trỏ. `if stream.Context().Err() != nil { return nil }` nên **trả lỗi** (`status.FromContextError`) thay vì `nil` (client sẽ thấy "OK"). | `[mô hình]` |
| 9 | §3 `BulkCreateDocuments` | Tạo tuần tự | Lỗi giữa chừng ⇒ **một phần đã tạo, một phần không** (không giao dịch). `status.Errorf(codes.Internal, "create: %v", err)` bỏ qua việc phân biệt lỗi validation (`InvalidArgument`) / không tìm thấy. | `[mô hình]` |
| 10 | §3 `status.Errorf(codes.Internal, "internal error: %v", err)` | Trả `err` cho client | **Rò thông tin nội bộ** qua thông điệp lỗi (tên bảng, đường dẫn); ghi log chi tiết, trả thông điệp chung. | `[mô hình]` |
| 11 | §2 `CreateDocumentRequest.owner_id` | Client gửi owner | Cho phép gọi giả mạo chủ sở hữu; `owner_id` nên lấy từ **claims trong token**, không phải thân request. | `[mô hình]` |
| 12 | §4 `context.WithValue(ctx, "userID", …)` | Khoá `string` | Có thể va chạm giữa package; dùng kiểu khoá riêng (xem Bài 15 hàng 5). Việc ép kiểu `.(string)` panic: đã chạy ở Bài 15. | `[chạy]` |
| 13 | §4 `info.FullMethod == "/grpc.health.v1.Health/Check"` | Miễn xác thực | Chỉ miễn `Check`; `Watch` của health và dịch vụ **reflection** không được miễn (có thể là chủ ý); ngược lại `reflection.Register(srv)` trên production **công bố toàn bộ schema** — chỉ bật ở dev. | `[mô hình]` |
| 14 | §1 "Protobuf 3-10x smaller", "Latency 2-7x lower" | Con số | **Không nguồn, không đo.** Mức chênh phụ thuộc cấu trúc message và nén; các số này nên coi là truyền miệng. Kích thước JSON và protobuf cho **cùng một message** của bạn có thể đo bằng benchmark thuần Go + `protojson` (cần module). | `[chưa chạy]` |
| 15 | §2 code generation | `go install …@latest` | `@latest` không ghim phiên bản ⇒ build không tái lập; dùng `buf` hoặc ghim phiên bản trong `tools.go`/`go.mod`. `protoc` phải được cài riêng (không có trong `go install`). | `[mô hình]` |
| 16 | §2 `rpc GetDocument(...) returns (Document)` | Trả message miền trực tiếp | Quy ước phổ biến (Buf style): mỗi RPC có cặp `XxxRequest/XxxResponse` riêng để thêm trường về sau mà không đổi chữ ký. Không phải lỗi, là khuyến nghị tiến hoá API (**chưa đối chiếu lại tài liệu Buf trong lượt này**). | `[mô hình]` `[chưa chạy]` |
| 17 | §6 Tip 5 `otelgrpc.UnaryClientInterceptor()` | Interceptor | Bản mới của `otelgrpc` khuyến nghị dùng **stats handler** thay interceptor (chưa đọc lại tài liệu trong lượt này) ⇒ xem Bài 19/Bài 31 trước khi sao chép. | `[chưa chạy]` |

### Mẫu dùng ngay (chưa biên dịch với grpc-go)

```go
// Stream auth: bọc ServerStream để đưa ctx mới xuống handler
type wrapped struct{ grpc.ServerStream; ctx context.Context }
func (w wrapped) Context() context.Context { return w.ctx }

func StreamAuth(secret []byte) grpc.StreamServerInterceptor {
    return func(srv any, ss grpc.ServerStream, _ *grpc.StreamServerInfo, h grpc.StreamHandler) error {
        ctx, err := authenticate(ss.Context(), secret) // dùng chung với unary
        if err != nil { return status.Error(codes.Unauthenticated, "invalid token") }
        return h(srv, wrapped{ss, ctx})
    }
}

// Shutdown có hạn
go srv.Serve(lis)
<-ctx.Done()
done := make(chan struct{})
go func() { srv.GracefulStop(); close(done) }()
select { case <-done: case <-time.After(15*time.Second): srv.Stop() }
```

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Chỉ có auth unary | stream không xác thực | `StreamServerInterceptor` |
| `WatchDocument` không `Recv` | rò sự kiện | đọc `doc_id` + kiểm quyền |
| Tin `NewClient` báo lỗi kết nối | lỗi chỉ ở RPC đầu | health check/`Connect`/retry |
| `GracefulStop` với stream dài | treo khi tắt | hạn giờ + `Stop` |
| Message > 4MB | `ResourceExhausted` | chỉnh server hoặc stream |
| `reflection` trên production | lộ schema | chỉ dev |

### Lab & tự kiểm tra
1. Viết `grpc` server với một unary + một stream, gọi bằng `grpcurl`, chứng minh stream **không** bị auth (sau đó thêm interceptor). Ghi nhãn `[chạy]` chỉ khi bạn tự chạy.
2. Tạo message > 4 MiB và quan sát lỗi; sau đó chỉnh `MaxRecvMsgSize` phía server.
3. [ ] Interceptor nào là ngoài cùng trong `ChainUnaryInterceptor`? [ ] `NewClient` có kết nối ngay không? [ ] Vì sao `GracefulStop` có thể treo?
