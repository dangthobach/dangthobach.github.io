---
type: course
domain: languages/go
status: active
created: 2026-05-01
updated: 2026-05-01
tags: []
---

# Bài 17: Kafka với Go — Sarama & confluent-kafka-go

> **Mục tiêu:** Build Kafka Producer/Consumer trong Go, consumer group, offset management, error handling — so sánh với Java Kafka client.

---

## 1. Go Kafka Client Options

```
┌──────────────────────────────────────────────────────────────┐
│              GO KAFKA LIBRARIES COMPARISON                   │
├─────────────────┬────────────────┬──────────────────────────┤
│  Library        │  Stars         │  Best for                │
├─────────────────┼────────────────┼──────────────────────────┤
│  Sarama         │ ★10K          │  Pure Go, no C dep        │
│  confluent-go   │ ★4K           │  librdkafka C binding     │
│  segmentio/kafka│ ★6K           │  Simple API, no deps      │
│  franz-go       │ ★2K           │  Modern, feature-rich     │
└─────────────────┴────────────────┴──────────────────────────┘

Recommendation:
- Sarama: Battle-tested, phổ biến nhất, pure Go
- segmentio/kafka-go: Simplest API cho beginners
- confluent-go: Nếu cần Schema Registry, exactly-once semantics
```

---

## 2. Producer với Sarama

```go
// go get github.com/IBM/sarama (Sarama đã được IBM fork)

import "github.com/IBM/sarama"

type KafkaProducer struct {
    producer sarama.SyncProducer
    topic    string
}

func NewKafkaProducer(brokers []string, topic string) (*KafkaProducer, error) {
    config := sarama.NewConfig()
    
    // Reliability settings
    config.Producer.RequiredAcks  = sarama.WaitForAll    // Wait for all ISR
    config.Producer.Retry.Max     = 5
    config.Producer.Retry.Backoff = 100 * time.Millisecond
    
    // Idempotent producer (exactly-once per partition)
    config.Producer.Idempotent    = true
    config.Net.MaxOpenRequests    = 1 // Required for idempotent
    
    // Compression
    config.Producer.Compression   = sarama.CompressionSnappy
    
    // Batching
    config.Producer.Flush.Messages = 100
    config.Producer.Flush.Frequency = 500 * time.Millisecond
    
    // Return success/error
    config.Producer.Return.Successes = true
    config.Producer.Return.Errors    = true
    
    producer, err := sarama.NewSyncProducer(brokers, config)
    if err != nil {
        return nil, fmt.Errorf("create producer: %w", err)
    }
    
    return &KafkaProducer{producer: producer, topic: topic}, nil
}

type DocumentEvent struct {
    EventType string          `json:"event_type"`
    DocID     string          `json:"doc_id"`
    OwnerID   string          `json:"owner_id"`
    Timestamp time.Time       `json:"timestamp"`
    Payload   json.RawMessage `json:"payload"`
}

func (p *KafkaProducer) PublishDocumentEvent(ctx context.Context, event DocumentEvent) error {
    data, err := json.Marshal(event)
    if err != nil {
        return fmt.Errorf("marshal event: %w", err)
    }
    
    msg := &sarama.ProducerMessage{
        Topic: p.topic,
        Key:   sarama.StringEncoder(event.DocID), // Same key → same partition → ordered
        Value: sarama.ByteEncoder(data),
        Headers: []sarama.RecordHeader{
            {Key: []byte("event_type"), Value: []byte(event.EventType)},
            {Key: []byte("source"),     Value: []byte("pdms-service")},
        },
    }
    
    partition, offset, err := p.producer.SendMessage(msg)
    if err != nil {
        return fmt.Errorf("send message: %w", err)
    }
    
    log.Printf("Published to partition %d, offset %d", partition, offset)
    return nil
}

func (p *KafkaProducer) Close() error {
    return p.producer.Close()
}
```

---

## 3. Consumer Group với Sarama

```
┌──────────────────────────────────────────────────────────────┐
│              CONSUMER GROUP ARCHITECTURE                     │
│                                                              │
│  Topic: "document-events" (6 partitions)                     │
│                                                              │
│  Consumer Group: "pdms-notification-service"                 │
│  ├── Instance 1: Partition 0, 1, 2                           │
│  └── Instance 2: Partition 3, 4, 5                           │
│                                                              │
│  Consumer Group: "pdms-audit-service"                        │
│  ├── Instance 1: Partition 0, 1                              │
│  ├── Instance 2: Partition 2, 3                              │
│  └── Instance 3: Partition 4, 5                              │
│                                                              │
│  → Mỗi group nhận TẤT CẢ messages (independent consumption) │
│  → Trong 1 group: mỗi partition chỉ 1 consumer đọc          │
└──────────────────────────────────────────────────────────────┘
```

```go
// Consumer Group Handler (implement sarama.ConsumerGroupHandler)
type documentEventConsumer struct {
    notifier NotificationService
    auditor  AuditService
}

// Setup — called when session starts (partition assignment)
func (c *documentEventConsumer) Setup(session sarama.ConsumerGroupSession) error {
    log.Printf("Consumer setup: partitions %v", session.Claims())
    return nil
}

// Cleanup — called when session ends (rebalance)
func (c *documentEventConsumer) Cleanup(session sarama.ConsumerGroupSession) error {
    log.Println("Consumer cleanup")
    return nil
}

// ConsumeClaim — message processing loop per partition
func (c *documentEventConsumer) ConsumeClaim(
    session sarama.ConsumerGroupSession,
    claim sarama.ConsumerGroupClaim,
) error {
    for {
        select {
        case msg, ok := <-claim.Messages():
            if !ok {
                return nil // Channel closed — rebalance
            }
            
            // Process message
            if err := c.processMessage(session.Context(), msg); err != nil {
                log.Printf("Error processing msg offset %d: %v", msg.Offset, err)
                // Decide: retry? DLQ? skip?
            }
            
            // Mark AFTER successful processing (commit offset)
            session.MarkMessage(msg, "")
            
        case <-session.Context().Done():
            return nil
        }
    }
}

func (c *documentEventConsumer) processMessage(ctx context.Context, msg *sarama.ConsumerMessage) error {
    var event DocumentEvent
    if err := json.Unmarshal(msg.Value, &event); err != nil {
        return fmt.Errorf("unmarshal: %w", err) // Bad message — skip or DLQ
    }
    
    switch event.EventType {
    case "DOCUMENT_CREATED":
        return c.notifier.NotifyOwner(ctx, event.OwnerID, "Document created: "+event.DocID)
    case "DOCUMENT_ARCHIVED":
        return c.auditor.Record(ctx, event.DocID, "archived", event.OwnerID)
    default:
        log.Printf("Unknown event type: %s", event.EventType)
    }
    return nil
}

// Start consuming
func StartConsumer(ctx context.Context, brokers []string, groupID, topic string, handler *documentEventConsumer) error {
    config := sarama.NewConfig()
    config.Consumer.Group.Rebalance.GroupStrategies = []sarama.BalanceStrategy{
        sarama.NewBalanceStrategyRoundRobin(),
    }
    config.Consumer.Offsets.Initial   = sarama.OffsetNewest
    config.Consumer.Offsets.AutoCommit.Enable = false // Manual commit!
    
    client, err := sarama.NewConsumerGroup(brokers, groupID, config)
    if err != nil {
        return err
    }
    defer client.Close()
    
    for {
        // Consume blocks until session ends (rebalance/shutdown)
        if err := client.Consume(ctx, []string{topic}, handler); err != nil {
            if errors.Is(err, sarama.ErrClosedConsumerGroup) {
                return nil
            }
            log.Printf("Consumer error: %v", err)
        }
        
        if ctx.Err() != nil {
            return nil // Context cancelled — graceful shutdown
        }
    }
}
```

---

## 4. Dead Letter Queue (DLQ) Pattern

```go
func (c *documentEventConsumer) processWithDLQ(ctx context.Context, msg *sarama.ConsumerMessage) error {
    maxRetries := 3
    
    for attempt := 1; attempt <= maxRetries; attempt++ {
        err := c.processMessage(ctx, msg)
        if err == nil {
            return nil
        }
        
        if attempt == maxRetries {
            // Send to DLQ
            dlqMsg := &sarama.ProducerMessage{
                Topic: msg.Topic + ".dlq",
                Key:   sarama.ByteEncoder(msg.Key),
                Value: sarama.ByteEncoder(msg.Value),
                Headers: append(msg.Headers,
                    sarama.RecordHeader{Key: []byte("error"),        Value: []byte(err.Error())},
                    sarama.RecordHeader{Key: []byte("retry_count"),  Value: []byte(strconv.Itoa(maxRetries))},
                    sarama.RecordHeader{Key: []byte("original_topic"),Value: []byte(msg.Topic)},
                ),
            }
            c.dlqProducer.SendMessage(dlqMsg)
            return nil // Acknowledge to move on
        }
        
        // Exponential backoff
        time.Sleep(time.Duration(attempt*attempt) * 100 * time.Millisecond)
    }
    return nil
}
```

---

## 5. Case Study: PDMS Document Event Pipeline

```
Document Service                   Kafka                  Consumers
     │                               │                       │
     │ doc created                   │                       │
     ├─── Publish("DOCUMENT_CREATED")──►─── "pdms-events" ──►─ notification-svc
     │                               │                       │ (sends email)
     │ doc archived                  │                       │
     ├─── Publish("DOCUMENT_ARCHIVED")─►─── "pdms-events" ──►─ audit-svc
     │                               │                       │ (writes audit log)
     │                               │                       │
     │                               │                       ├─ search-indexer
     │                               │                       │ (updates ES index)
     │                               │                       │
     │                               │                       └─ analytics-svc
     │                               │                         (updates metrics)
```

---

## 6. Tips & Tricks

```
💡 TIP 1: Key-based partitioning cho ordering
   msg.Key = docID → messages cho cùng doc → cùng partition → ordered

💡 TIP 2: Manual commit sau khi process xong
   config.Consumer.Offsets.AutoCommit.Enable = false
   session.MarkMessage(msg, "") → commit on success only

💡 TIP 3: Graceful shutdown với context
   ctx, cancel := signal.NotifyContext(context.Background(), SIGTERM)
   defer cancel()
   → Consumer tự dừng khi ctx cancelled

💡 TIP 4: Idempotent processing
   Check processed_events table trước khi process
   → Safe với at-least-once delivery

💡 TIP 5: Monitor consumer lag
   kubectl exec kafka -- kafka-consumer-groups.sh --describe --group pdms
   → Lag = committed offset - latest offset
```

---

## 7. Tổng kết Bài 17

```
┌─────────────────────────────────────────────────────┐
│               KEY TAKEAWAYS                         │
├─────────────────────────────────────────────────────┤
│  ✅ Sarama: WaitForAll + Idempotent cho reliability │
│  ✅ Key = entity ID → ordering per entity          │
│  ✅ Consumer Group: shared consumption, scaled      │
│  ✅ Manual commit: MarkMessage sau process success  │
│  ✅ DLQ pattern cho failed messages                 │
│  ✅ Context cancellation cho graceful shutdown      │
│  ✅ Exponential backoff trước khi DLQ              │
└─────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** [[Bai-18-gRPC|Bài 18: gRPC với Go]]

---
*Tags: #go #kafka #sarama #consumer-group #messaging #zero-to-hero*


---

## Phụ lục kiểm chứng — depth-pass 22/12/2026

> [!info] Phạm vi
> Nội dung gốc phía trên giữ nguyên. **Không có Kafka broker và không tải được Sarama** ⇒ không có `[chạy]`. `[nguồn]` = đã đọc: pkg.go.dev `IBM/sarama` (**v1.62.0, 20/11/2026**; trang cảnh báo có bản module mới hơn), mã nguồn `config.go`, `consumer.go`, `async_producer.go` trên GitHub (`main`), README GitHub (**12,5k sao**), README franz-go (**3,2k sao**), cùng các issue #1689/#1843 trong repo Sarama (kết quả tìm kiếm) và `offset_manager.go` v1.46.x (bản Debian). `[mô hình]` = suy ra từ mã. Danh sách client 2026 hiện hành: [[Go-Zero-To-Hero/Bai-31-Go-Data-Messaging-Clients-2026|Bài 31]]. Outbox/idempotency: [[Go-Zero-To-Hero/Bai-22-Microservices-Patterns|Bài 22]].

### Đính chính

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §3 `AutoCommit.Enable = false` + `session.MarkMessage` (cũng Tip 2: "MarkMessage → commit on success only") | Tắt auto-commit rồi chỉ `MarkMessage` = commit thủ công | **Không đúng.** Với `AutoCommit.Enable=false`, `MarkMessage` chỉ đánh dấu trong bộ nhớ; offset **không được gửi lên broker** cho tới khi gọi commit tường minh. `OffsetManager.Commit()` có chú thích "can be used if AutoCommit.Enable is set to false" (v1.46.x). Các issue #1843/#1689 báo cáo hành vi: offset không commit khi đang chạy, **nhưng bị commit lúc dừng consumer/rebalance** (theo mô tả issue; hành vi bản v1.62 chưa kiểm). Hệ quả: nếu process chết giữa chừng, nhận lại message cũ (at-least-once, nhiều hơn dự kiến). Muốn commit sớm phải dùng `session.Commit()` (theo thảo luận PR #1699; **chữ ký trên v1.62 chưa đọc trực tiếp**). Cách đơn giản: để auto-commit mặc định (bật) và chỉ `MarkMessage` sau xử lý thành công. | `[nguồn]` |
| 2 | §3 `ConsumeClaim`: nhận lỗi rồi vẫn `MarkMessage` | Comment "Mark AFTER successful processing" | **Mâu thuẫn với mã**: khi `processMessage` trả lỗi, mã chỉ `log.Printf` rồi **vẫn chạy `session.MarkMessage`** ⇒ message lỗi bị coi là đã xử lý (**mất message**, không retry, không DLQ). Phải `continue` mà không mark, hoặc chuyển DLQ rồi mới mark. | `[mô hình]` |
| 3 | §4 `processWithDLQ` | Mẫu DLQ | (a) **Không được gọi** từ `ConsumeClaim` (nó gọi `processMessage`). (b) `c.dlqProducer` **không có trong struct** `documentEventConsumer`. (c) `append(msg.Headers, sarama.RecordHeader{…})`: `ConsumerMessage.Headers` có kiểu **`[]*RecordHeader`** (con trỏ) còn `ProducerMessage.Headers` là **`[]RecordHeader`** (giá trị) ⇒ **không biên dịch**; phải chuyển đổi từng phần tử. (d) lỗi từ `SendMessage` bị bỏ qua rồi vẫn `return nil` ⇒ nếu DLQ lỗi thì message mất. (e) `time.Sleep` không tôn trọng `ctx`. (f) `Key: sarama.ByteEncoder(msg.Key)`: nếu key nil ⇒ phân vùng khác key gốc (cần xem partitioner). | `[nguồn]` `[mô hình]` |
| 4 | §2 `Idempotent = true` | Có `MaxOpenRequests = 1` | Mã `Validate()` (config.go) yêu cầu **`Version >= V0_11_0_0`**, `Retry.Max >= 1`, `RequiredAcks = WaitForAll`, `MaxOpenRequests = 1` — bài đã đặt ba cái, **thiếu `config.Version`**. `Version` mặc định là **2.8** theo chú thích hiện tại ("Defaults to 2.8"), nên thường OK, nhưng nếu broker cũ hơn phải đặt tường minh; bài không nhắc. Comment bài "exactly-once per partition" không chính xác: idempotent producer chỉ chặn **trùng do retry của producer**, không phải exactly-once end-to-end (consumer vẫn at-least-once, xem Tip 4). | `[nguồn]` |
| 5 | §2 `NewSyncProducer` + `Flush.Messages=100`, `Flush.Frequency=500ms` | "Batching" | Docs: chỉ là **"best-effort"** (trigger flush sau N message hoặc sau khoảng thời gian). Với `SyncProducer` mỗi `SendMessage` **chờ kết quả**; nếu mỗi lần chỉ gửi một message tuần tự, nó có thể phải **đợi tới khoảng thời gian flush (500ms)** trước khi được gửi (suy ra từ mô tả; **chưa đo**). Muốn thông lượng cao dùng `AsyncProducer` hoặc gọi `SendMessages` theo lô. | `[nguồn]` `[chưa chạy]` |
| 6 | §3 `OffsetNewest` | Giá trị khởi đầu | Docs: mặc định `OffsetNewest`. Một **group mới** sẽ **bỏ qua mọi message đã có trước đó**; với audit/notification cần `OffsetOldest` cho lần đầu (offset đã commit vẫn được ưu tiên về sau). | `[nguồn]` |
| 7 | §3 vòng `for { client.Consume … }` | Lỗi khác ErrClosedConsumerGroup chỉ log | Nếu lỗi bền vững (broker down, topic không tồn tại) vòng lặp quay **không có backoff** và đốt CPU/log (cùng mẫu với `Accept` spin ở Bài 44; **chưa tái hiện với Sarama**). Thêm `time.Sleep`/backoff có `ctx`. | `[mô hình]` |
| 8 | §6 Tip 3 `signal.NotifyContext(ctx, SIGTERM)` | `SIGTERM` trần | Phải là `syscall.SIGTERM` (và import `os/signal`, `syscall`); và nhớ `stop()` (Bài 44). Với consumer, đóng `ConsumerGroup` đúng thứ tự để commit offset cuối. | `[mô hình]` |
| 9 | §6 Tip 5 "Lag = committed offset - latest offset" | Công thức | **Ngược dấu**: lag = *log-end offset* − *committed offset* (≥ 0). Công cụ `kafka-consumer-groups.sh --describe` hiển thị đúng cột LAG; chưa chạy lệnh vì không có Kafka. | `[mô hình]` |
| 10 | §1 bảng sao | Sarama 10K, confluent 4K, segmentio 6K, franz-go 2K | GitHub: Sarama **12,5k**, franz-go **3,2k** (bản lưu 2026). confluent-kafka-go và segmentio/kafka-go **không kiểm**. "Sarama đã được IBM fork" cũng chưa chính xác: README hiện đặt repo trong tổ chức **IBM** và tôi không xác nhận được lịch sử chuyển giao (trang không nhắc Shopify). | `[nguồn]` `[chưa chạy]` |
| 11 | §1 franz-go | "Modern, feature-rich" | README franz-go: "Full Exactly-Once-Semantics (EOS)", idempotent & transactional producer, viết bằng **pure Go**, hỗ trợ Kafka ≥ 0.8.0 tới v4.4+. Bài lại khuyến nghị "confluent-go nếu cần exactly-once" — không phải lý do duy nhất. Cân nhắc franz-go cho dự án mới (xem Bài 31). | `[nguồn]` |
| 12 | §3 "Mỗi group nhận TẤT CẢ messages; trong 1 group mỗi partition chỉ 1 consumer" | Mô tả | Đúng theo mô hình consumer group chuẩn; số consumer > số partition thì có consumer **rỗng**. Strategy `RoundRobin` ở bài khác mặc định; chưa đối chiếu mặc định của Sarama. | `[mô hình]` `[chưa chạy]` |
| 13 | §5 Case study | Topic `document-events` (§3) vs `pdms-events` (§5) | Không nhất quán tên topic; và `Publish` sau khi `repo.Save` (Bài 15 §6) **không nguyên tử**: lưu DB OK nhưng publish lỗi ⇒ mất sự kiện. Dùng **transactional outbox** (xem Bài 22). | `[mô hình]` |
| 14 | §2 `PublishDocumentEvent(ctx, …)` | Nhận ctx | `ctx` **không được dùng**: `SendMessage` không nhận ctx ⇒ hủy request không hủy việc gửi. `log.Printf` mỗi message ở mức throughput cao rất tốn. | `[mô hình]` |

### Mẫu dùng ngay (chưa chạy với Sarama)

```go
// Producer: đặt Version tường minh nếu broker cũ; lỗi gửi phải trả về cho caller
cfg.Version = sarama.V2_8_0_0   // chọn theo broker thực tế

// Consumer: chỉ mark khi thành công; lỗi -> retry hữu hạn rồi DLQ rồi mới mark
for msg := range claim.Messages() {
    if err := c.processWithRetry(session.Context(), msg); err != nil {
        if derr := c.sendToDLQ(session.Context(), msg, err); derr != nil {
            return derr              // không mark -> sẽ nhận lại sau rebalance
        }
    }
    session.MarkMessage(msg, "")     // auto-commit (mặc định) sẽ commit định kỳ
}
```
Kiểu header: chuyển `[]*RecordHeader` → `[]RecordHeader` bằng vòng lặp (`h := *p`).

### Bẫy người mới
| Bẫy | Hậu quả | Cách tránh |
|---|---|---|
| Tắt auto-commit nhưng không commit | nhận lại message, hoặc commit lúc rebalance | để mặc định hoặc commit tường minh |
| `MarkMessage` sau khi xử lý lỗi | mất message | chỉ mark khi thành công/DLQ xong |
| `OffsetNewest` cho group mới | bỏ lỡ dữ liệu cũ | `OffsetOldest` lần đầu |
| Idempotent = exactly-once | trùng ở consumer | xử lý idempotent (Tip 4) |
| Publish sau Save không outbox | mất sự kiện | outbox |
| Vòng consume không backoff | spin CPU | backoff theo ctx |

### Lab & tự kiểm tra
1. Dựng Kafka cục bộ (Docker, ngoài phạm vi môi trường này) và tự quan sát offset sau khi tắt consumer với `AutoCommit=false` — ghi `[chạy]` chỉ khi bạn có kết quả.
2. Viết bảng test thuần Go cho `processWithRetry` + DLQ bằng interface giả (không cần Kafka).
3. [ ] Vì sao `MarkMessage` sau lỗi làm mất message? [ ] Lag tính như thế nào? [ ] Idempotent producer có đảm bảo exactly-once end-to-end không?
