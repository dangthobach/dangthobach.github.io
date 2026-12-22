---
type: course
domain: languages/rust
status: active
created: 2026-04-12
updated: 2026-12-22
rust_checked: 1.97.0
tags: [depth-pass, rust, kafka, rdkafka, outbox, at-least-once, idempotency]
prerequisites: ["[[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b]]", "[[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12]]", "[[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13]]"]
---

# Bài 14: Kafka với rdkafka — Messaging Layer

> [!info] Phiên bản & mức kiểm chứng — ĐỌC TRƯỚC
> - Crate: `rdkafka 0.40.0` (21/11/2026; bản cũ của bài ghi `0.36`) → `rdkafka-sys 4.11.1+2.16.0` (đóng gói **librdkafka 2.16.0**). Build `cmake-build` trên máy 2 core, release: ≈ **2 phút** (cần `cmake`, `gcc`).
> - **Sandbox không có Kafka broker** (Maven Central/Apache bị chặn) ⇒ mọi thứ *cần broker thật* **chưa được chạy**: gửi/nhận thành công, rebalance, commit offset, transaction Kafka, throughput. Tôi dán nhãn **[chưa chạy với broker]**.
> - **Đã chạy thật:** cấu hình & lỗi của client không cần broker (A–E bên dưới), **biên dịch** mọi đoạn code Rust của bài, **unit test** bộ theo dõi offset, và toàn bộ **phần Postgres** của outbox/idempotency trên PostgreSQL 16.15 + SQLx 0.9.1.
> - Tên nhãn: **[chạy]** = đã chạy ở đây; **[compile]** = chỉ biên dịch; **[chưa chạy với broker]**.

> [!abstract] Sau bài này bạn làm được
> 1. Cấu hình producer/consumer đúng (acks, idempotence, nén, commit thủ công) và hiểu lỗi cấu hình/timeout khi đọc log.
> 2. Viết consumer **song song nhưng không mất message** bằng watermark offset (bản cũ có thể mất dữ liệu và còn không biên dịch).
> 3. Xây **transactional outbox** đúng (bản cũ để 2 poller lấy trùng mọi dòng) và consumer **idempotent**.
> 4. Biết rõ nơi nào hệ thống chỉ là *at-least-once* và cách chịu trùng lặp.

> [!warning] Đính chính so với bản cũ (22/12/2026)
> Kiến thức cũ giữ nguyên; các chỗ sau được sửa hoặc bổ sung:
> 1. **Parallel consumer cũ không biên dịch**: 3 lỗi `E0507` (move `consumer` ra khỏi closure `FnMut`), `E0597`, `E0505`; và `tokio::spawn` cần message `'static` nhưng `BorrowedMessage<'_>` mượn từ consumer ⇒ dùng `msg.detach()` → `OwnedMessage` (§5).
> 2. **Logic commit cũ có thể mất message**: `commit_message(m)` theo tài liệu `rdkafka` *"cũng commit mọi message có offset thấp hơn trong cùng partition"* — commit offset 12 khi 10 còn đang xử lý ⇒ crash là **mất** message 10. Cũng ở `run()` cũ: lỗi xử lý vẫn bị commit (§4–§5).
> 3. **Outbox cũ lấy trùng:** `SELECT … FOR UPDATE SKIP LOCKED` chạy **ngoài transaction** (autocommit) nhả khóa ngay ⇒ **đo: hai poller cùng lấy `[1,2,3,4,5]`**. Phải chạy trong `BEGIN … COMMIT` (§6).
> 4. Outbox cũ `unwrap_or_default()` **nuốt lỗi DB**; thiếu index riêng; `send_raw` không tồn tại; `KafkaProducer` không `Clone` (§6–§7).
> 5. `tokio::select!` ghép web + consumer + poller **cắt cụt** việc đang làm khi tắt; thay bằng `CancellationToken` + `TaskTracker` (§8).
> 6. **Bảng hiệu năng Spring vs rdkafka trong bản cũ không có nguồn** (msg/s, ms, MB) → **xóa**; không có phép đo nào ở bài này vì không có broker (§10).
> 7. Bổ sung: `queue_timeout` ≠ timeout giao hàng; `StreamConsumer` phải tạo trong Tokio runtime; `acks=all` bắt buộc khi bật idempotence; nén `zstd` cần feature riêng; stream của consumer **không bao giờ kết thúc**.

---

## 1. Cơ chế so sánh: Spring Kafka vs rdkafka

```text
JAVA — Spring Kafka (annotation-driven, vòng đời được quản lý):
@KafkaListener → ConcurrentMessageListenerContainer → ConsumerRecord<K,V>
               → JsonDeserializer (reflection) → ack tự động / thủ công

RUST — rdkafka (tường minh, async):
StreamConsumer::stream() → BorrowedMessage → bạn tự parse payload (serde)
                         → bạn tự quyết định song song / thứ tự
                         → bạn tự quyết định khi nào lưu/commit offset
```

```mermaid
flowchart LR
  subgraph T["Topic: document-events"]
    P0["Partition 0: m1 m3 m5"]
    P1["Partition 1: m2 m4 m6"]
  end
  P0 --> C1["Consumer 1 (nhóm pdms-service)"]
  P1 --> C2["Consumer 2 (cùng nhóm)"]
  C3["Consumer 3: dự phòng<br/>(partition ít hơn consumer)"]
  C1 -. "commit offset" .-> G[("__consumer_offsets")]
  C2 -. "commit offset" .-> G
```

- **Thứ tự chỉ được đảm bảo trong một partition.** Cùng `key` → cùng partition (băm key) → cùng thứ tự. Đây là lý do chọn key = mã hồ sơ.
- Một partition tại một thời điểm chỉ thuộc **một** consumer trong nhóm ⇒ số consumer hữu ích ≤ số partition (consumer thứ 3 ở hình đứng chờ).
- librdkafka (C) chạy các **thread nền riêng** cho mạng; `rdkafka` (Rust) bọc nó và cầu nối sang async. `StreamConsumer`/`FutureProducer` dùng Tokio làm runtime.

---

## 2. Dependencies

```toml
[dependencies]
rdkafka = { version = "0.40", features = ["cmake-build", "tokio"] }   # librdkafka 2.16.0 đóng kèm
# thêm "zstd" nếu cần nén zstd;  "ssl"/"sasl" cho TLS/SASL (chưa thử)
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["full"] }
futures = "0.3"
```

> [!note] `cmake-build` biên dịch librdkafka từ nguồn: cần `cmake` và trình biên dịch C/C++ trong image build (xem Bài 16 về Docker multi-stage). Đo ≈2 phút lần đầu; sau đó cache.

**Bẫy khởi tạo [chạy]:** tạo `StreamConsumer` ngoài Tokio runtime **panic**:

```text
panicked at rdkafka-0.40.0/src/util.rs:501:9:
there is no reactor running, must be called from the context of a Tokio 1.x runtime
```

→ tạo consumer/producer **bên trong** `#[tokio::main]` (hoặc `runtime.block_on`/`enter`), không ở `static`/`lazy` đồng bộ.

---

## 3. Producer — so với KafkaTemplate

### 3.1 Cấu hình đúng

```rust
use rdkafka::{ClientConfig, producer::{FutureProducer, FutureRecord}};
use std::time::Duration;

#[derive(Clone)]                                   // FutureProducer là Clone (đã biên dịch): chia sẻ cùng kết nối
pub struct KafkaProducer { producer: FutureProducer }

impl KafkaProducer {
    pub fn new(brokers: &str) -> Result<Self, rdkafka::error::KafkaError> {
        let producer: FutureProducer = ClientConfig::new()
            .set("bootstrap.servers", brokers)
            .set("message.timeout.ms", "5000")       // tổng thời gian cho 1 message (xếp hàng + gửi + retry)
            .set("acks", "all")                      // chờ toàn bộ ISR
            .set("enable.idempotence", "true")       // không nhân đôi do retry của producer
            .set("compression.type", "snappy")
            .create()?;                              // Result — đừng .expect trong thư viện
        Ok(Self { producer })
    }

    pub async fn send_raw(&self, topic: &str, key: &str, payload: &[u8]) -> Result<(), AppError> {
        let record = FutureRecord::to(topic).key(key).payload(payload);
        self.producer
            .send(record, Duration::from_secs(5))    // ← queue_timeout, KHÔNG phải timeout giao hàng
            .await
            .map(|_delivery| ())                     // Delivery { partition, offset }
            .map_err(|(e, _owned_msg)| AppError::ExternalService { service: "kafka".into(), message: e.to_string() })
    }

    pub async fn send<T: serde::Serialize>(&self, topic: &str, key: &str, payload: &T) -> Result<(), AppError> {
        let json = serde_json::to_vec(payload)?;
        self.send_raw(topic, key, &json).await
    }
}
```

Java: `KafkaTemplate.send(...).addCallback(...)` (đã bỏ ở Spring mới, trả `CompletableFuture`).

### 3.2 Những thứ đã đo (client, không broker) [chạy]

| Thí nghiệm | Kết quả |
|---|---|
| khóa lạ `khong.ton.tai` | `Client config error: No such configuration property: "khong.ton.tai"` |
| `acks=maybe` | `Invalid value for configuration property "request.required.acks"` (**`acks` là bí danh** của `request.required.acks`) |
| `enable.idempotence=true` + `acks=1` | `Client creation error: acks must be set to all when enable.idempotence is true` |
| `retries=3` | OK (bí danh của `message.send.max.retries`) |
| `compression.type=snappy` / `lz4` / `gzip` | OK |
| `compression.type=zstd` | `Unsupported value "zstd" …: libzstd not available at build time` → bật feature `zstd` |
| `FutureProducer: Clone` | biên dịch OK |
| broker không tới được, `message.timeout.ms=1500` | `send().await` trả `Err(MessageTimedOut)` sau **≈2001 ms** (timer quét theo nhịp, không chính xác đến từng ms) |

> [!bug] `queue_timeout` (tham số thứ 2 của `send`) **không** phải timeout giao hàng
> Tài liệu `FutureProducer::send`: nó chỉ điều khiển **bao lâu thì thôi thử lại khi hàng đợi nội bộ đầy** (`QueueFull`); "khi message đã vào hàng đợi, librdkafka dùng các timeout riêng như `delivery.timeout.ms`" (đồng nghĩa `message.timeout.ms`). Vì thế `Duration::from_secs(5)` ở bản cũ không giới hạn thời gian chờ broker; chính `message.timeout.ms` mới giới hạn.

Hệ quả: `send().await` **đợi ack** (kết quả giao hàng), nên gọi tuần tự từng cái sẽ rất chậm; để tăng throughput, **bắn nhiều `send` đồng thời** (`futures::future::join_all` hoặc `FuturesUnordered`) và để librdkafka gom batch (`linger.ms`, `batch.size` — *chưa chỉnh/đo*).

**Ý nghĩa `acks`:** `0` không đợi; `1` đợi leader; `all` đợi đủ ISR (kết hợp `min.insync.replicas` của topic). Với dữ liệu PDMS không được mất: `acks=all` + idempotence. *(Ngữ nghĩa Kafka — kiến thức chung, chưa chạy với broker.)*

---

## 4. Consumer — so với @KafkaListener

### 4.1 Mô hình mức thấp: "nhận → xử lý → commit"

```mermaid
sequenceDiagram
    participant K as Kafka
    participant C as Consumer (app)
    participant DB as PostgreSQL
    K->>C: message offset=10
    C->>DB: xử lý + ghi (idempotent)
    DB-->>C: ok
    C->>K: commit offset 10 (tức "đã xong tới 10", lưu 11)
    Note over C,K: crash TRƯỚC commit ⇒ giao lại 10 (at-least-once)<br/>commit TRƯỚC xử lý ⇒ crash là MẤT 10 (at-most-once)
```

### 4.2 Bản tuần tự đúng

```rust
use rdkafka::consumer::{CommitMode, Consumer, StreamConsumer};
use rdkafka::message::BorrowedMessage;
use rdkafka::{ClientConfig, Message};
use futures::StreamExt;

pub struct KafkaConsumer { consumer: StreamConsumer }

impl KafkaConsumer {
    pub fn new(brokers: &str, group_id: &str, topics: &[&str]) -> Result<Self, rdkafka::error::KafkaError> {
        let consumer: StreamConsumer = ClientConfig::new()
            .set("bootstrap.servers", brokers)
            .set("group.id", group_id)                 // BẮT BUỘC (xem dưới)
            .set("enable.auto.commit", "false")        // commit thủ công: an toàn
            .set("auto.offset.reset", "earliest")      // nhóm MỚI bắt đầu từ đầu
            .set("session.timeout.ms", "10000")
            .create()?;
        consumer.subscribe(topics)?;
        Ok(Self { consumer })
    }

    pub async fn run(&self) {
        let mut stream = self.consumer.stream();
        while let Some(item) = stream.next().await {     // stream KHÔNG kết thúc theo nghĩa bình thường (xem dưới)
            match item {
                Ok(message) => match Self::process_message(&message).await {
                    Ok(()) => {
                        // chỉ commit khi XỬ LÝ XONG (hoặc đã đẩy vào DLQ)
                        if let Err(e) = self.consumer.commit_message(&message, CommitMode::Async) {
                            tracing::error!(?e, "commit offset thất bại");
                        }
                    }
                    Err(e) => {
                        tracing::error!(?e, offset = message.offset(), "xử lý thất bại");
                        // KHÔNG commit và KHÔNG bỏ qua: retry có giới hạn, rồi đẩy DLQ, rồi mới commit
                    }
                },
                Err(e) => tracing::error!(?e, "Kafka error"),
            }
        }
    }
    // process_message như bản cũ: payload → serde_json::from_slice → handle_user_event
}
```

**Đã đo (không broker) [chạy]:**

```text
create() không có group.id        → OK (không báo lỗi lúc tạo)
subscribe() không có group.id     → Err("Subscription error: Local: Unknown group")
subscribe() khi KHÔNG có broker   → Ok (đăng ký không kết nối ngay)
stream khi broker không tới được  → phát LỖI tức thì rồi tiếp tục:
     Message consumption error: BrokerTransportFailure (Local: Broker transport failure)
     Message consumption error: AllBrokersDown (Local: All broker connections are down)
   stream KHÔNG trả `None`, KHÔNG dừng → nhánh `None => break` ở bản cũ gần như không bao giờ chạy
```

Vì vậy: **lỗi tạm thời của broker là sự kiện trong stream**, không phải điều kiện thoát. Vòng lặp phải chịu được chúng (đừng `panic`/thoát) — và log mức `warn` có giới hạn tần suất để khỏi ngập log khi broker sập.

> [!bug] Bản cũ commit **cả khi xử lý lỗi** (`if let Err(e) = process {log}` rồi vẫn `commit_message`). Message lỗi bị coi như xong ⇒ **mất**. Chỉ commit khi thành công hoặc đã đưa vào DLQ (§7.3).

### 4.3 Hợp đồng `commit_message` — quan trọng nhất bài

Trích tài liệu rdkafka 0.40: *"Commit the provided message. Note that this will also automatically commit every message with lower offset within the same partition."* ⇒ commit là **con trỏ**, không phải "đánh dấu từng message". Hệ quả cho §5.

Cũng theo tài liệu: `store_offset(topic, partition, offset)` **lưu `offset + 1`** cho lần auto-commit kế (cần `enable.auto.offset.store=false`); `store_offsets(&tpl)` lưu **nguyên giá trị**, không +1.

---

## 5. Parallel consumer — đúng và sai

### 5.1 Bản cũ — biên dịch lỗi và sai logic [chạy: compile]

```rust
consumer.stream()
    .for_each_concurrent(max_concurrent, |result| {
        let sem = Arc::clone(&semaphore);
        async move {
            let _permit = sem.acquire().await.unwrap();
            if let Ok(msg) = result {
                tokio::spawn(async move {
                    process(&msg).await;
                    consumer.commit_message(&msg, CommitMode::Async).ok();   // ← dùng consumer + msg trong task
                });
            }
        }
    }).await;
```

Trình biên dịch (Rust 1.97, rdkafka 0.40):

```text
error[E0507]: cannot move out of `consumer`, a captured variable in an `FnMut` closure
error[E0597]: `consumer` does not live long enough           (stream mượn consumer; task spawn cần 'static)
error[E0505]: cannot move out of `consumer` because it is borrowed
```

Ngoài lỗi biên dịch, còn **4 vấn đề thiết kế**:
1. `msg: BorrowedMessage<'_>` mượn từ consumer ⇒ không đưa vào `tokio::spawn` (`'static`) được.
2. **Semaphore thừa và sai chỗ**: `for_each_concurrent(n)` đã giới hạn song song; permit được trả ngay khi closure xong (task spawn vẫn chạy tiếp) ⇒ **không giới hạn thật**.
3. **Commit sai thứ tự** (xem §4.3): task 12 xong trước task 10 ⇒ commit 12 ⇒ crash ⇒ **10 mất**.
4. Không có `backpressure` thật: spawn không giới hạn ⇒ bộ nhớ phình khi xử lý chậm.

### 5.2 Bản đúng: giới hạn *in-flight* + **watermark** [chạy: compile + 5 unit test]

Ý tưởng: nhận tuần tự (giữ thứ tự **bắt đầu**), xử lý song song, nhưng chỉ commit tới **offset liên tục cao nhất đã xong** của từng partition.

```mermaid
flowchart LR
  S["stream.next()"] -->|"permit (≤ N)"| SP["tokio::spawn(handle(OwnedMessage))"]
  SP -->|"xong: (topic,partition,offset)"| CH["mpsc"]
  CH --> TR["OffsetTracker.done()"]
  TR -->|"watermark tiến"| ST["consumer.store_offset(w)  → auto-commit w+1"]
```

```rust
use std::collections::{BTreeMap, HashMap};

#[derive(Default)]
pub struct OffsetTracker { parts: HashMap<(String, i32), BTreeMap<i64, bool>> }   // offset → đã xong?
impl OffsetTracker {
    pub fn begin(&mut self, topic: &str, partition: i32, offset: i64) {
        self.parts.entry((topic.to_owned(), partition)).or_default().insert(offset, false);
    }
    /// Trả offset CAO NHẤT hoàn tất LIÊN TỤC từ đầu (an toàn để store), nếu watermark vừa tiến.
    pub fn done(&mut self, topic: &str, partition: i32, offset: i64) -> Option<i64> {
        let m = self.parts.get_mut(&(topic.to_owned(), partition))?;
        if let Some(v) = m.get_mut(&offset) { *v = true; }
        let mut w = None;
        while let Some((&o, &d)) = m.iter().next() { if d { m.remove(&o); w = Some(o); } else { break; } }
        w
    }
    pub fn clear_partition(&mut self, topic: &str, partition: i32) { self.parts.remove(&(topic.to_owned(), partition)); }
}
```

```rust
pub async fn run_parallel(consumer: Arc<StreamConsumer>, max_in_flight: usize) {
    let sem = Arc::new(Semaphore::new(max_in_flight));
    let (tx, mut rx) = mpsc::unbounded_channel::<(String, i32, i64)>();
    let mut tracker = OffsetTracker::default();
    let mut stream = consumer.stream();
    loop {
        // backpressure: xin permit TRƯỚC khi kéo thêm message
        let Ok(permit) = sem.clone().acquire_owned().await else { return };
        tokio::select! {
            Some((t, p, o)) = rx.recv() => {                         // một task vừa xong
                if let Some(w) = tracker.done(&t, p, o) { let _ = consumer.store_offset(&t, p, w); } // lưu w+1
            }
            next = stream.next() => match next {
                Some(Ok(m)) => {
                    let (t, p, o) = (m.topic().to_owned(), m.partition(), m.offset());
                    tracker.begin(&t, p, o);
                    let owned = m.detach();                          // OwnedMessage: 'static
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        if let Err(e) = handle(&owned).await { /* retry giới hạn → DLQ */ }
                        let _ = tx.send((t, p, o));                  // lỗi đã DLQ cũng tính là "xong"
                        drop(permit);
                    });
                }
                Some(Err(e)) => tracing::warn!(?e, "kafka"),
                None => return,
            }
        }
    }
}
```

Cấu hình đi kèm: `enable.auto.commit=true` **và** `enable.auto.offset.store=false` (auto-commit định kỳ chỉ commit những offset bạn đã `store_offset`).

**Unit test của `OffsetTracker` [chạy — 5/5 pass]:**

| Test | Khẳng định |
|---|---|
| out_of_order | begin 10,11,12; done 11→`None`, 12→`None`, 10→`Some(12)` |
| in_order_and_gaps | offset 5 và 9 (có khoảng trống do compaction): `Some(5)`, `Some(9)` |
| partitions_independent | partition 1 xong không ảnh hưởng partition 0 |
| slow_head_blocks_watermark | 100 message, 1..99 xong trước 0 ⇒ `None` 99 lần, rồi `Some(99)` |
| revoke_clears | xóa partition bị thu hồi ⇒ `done` trả `None` |

> [!bug] "Message đầu chậm chặn watermark": một message xử lý rất lâu giữ offset commit tại chỗ; nếu crash, **mọi message sau nó đã xong sẽ bị xử lý lại**. Đó là lý do consumer phải **idempotent** (§7) và cần timeout cho từng message.

**Chưa chạy với broker và chưa làm:**
- **Rebalance**: khi partition bị thu hồi phải `clear_partition` và (tùy) chờ in-flight xong — cần `ConsumerContext::pre_rebalance/post_rebalance`.
- Khi in-flight đang chạy mà tiến trình tắt: chờ task xong rồi `commit_consumer_state` (xem §8).
- `max.poll.interval.ms` (mặc định 5 phút theo tài liệu Kafka): nếu app không lấy message trong khoảng đó (xử lý chặn quá lâu), consumer bị loại khỏi nhóm. Với bản trên, vòng chính luôn quay nên an toàn, nhưng phải xác nhận bằng test broker thật.

### 5.3 Lựa chọn khác

- **Mỗi partition một task** (`split_partition_queue`, cần `Arc<StreamConsumer>`): giữ thứ tự tuyệt đối trong partition, song song giữa partition; đơn giản hơn watermark nếu thứ tự quan trọng hơn thông lượng *(chưa thử)*.
- Muốn thứ tự theo `key` nhưng vẫn song song: băm `key` ra N hàng đợi cục bộ.

---

## 6. Transactional Outbox — PDMS

```mermaid
flowchart TB
  subgraph TX["Một transaction PostgreSQL"]
    A["INSERT documents …"]
    B["INSERT outbox (topic,key,payload)"]
  end
  TX --> OB[("bảng outbox")]
  OB --> POL["Poller (task nền)<br/>BEGIN → SELECT … FOR UPDATE SKIP LOCKED<br/>→ gửi Kafka → UPDATE sent → COMMIT"]
  POL --> K[("Kafka")]
```

Vấn đề cần giải: ghi DB và phát sự kiện không thể cùng một transaction (hai hệ thống). Outbox ghi sự kiện vào **cùng transaction** với dữ liệu nghiệp vụ; một poller riêng đẩy sang Kafka. Đảm bảo là **at-least-once**, không phải exactly-once.

### 6.1 Lỗi nghiêm trọng của bản cũ [chạy]

Bản cũ chạy `SELECT … FOR UPDATE SKIP LOCKED` bằng `.fetch_all(&pool)` — mỗi câu lệnh là một transaction tự động; khóa **được nhả ngay khi câu lệnh kết thúc**. Đo với 10 dòng, 2 poller:

```text
(1) KHÔNG transaction: poller A lấy [1,2,3,4,5], poller B lấy [1,2,3,4,5]   → trùng: true
(2) TRONG transaction: A lấy [1,2,3,4,5], B lấy [6,7,8,9,10]               → giao nhau: false
    poller thứ ba (không còn dòng chưa khóa) lấy []
    sau khi A commit: còn 5 dòng chưa gửi
```

⇒ `SKIP LOCKED` **chỉ có tác dụng khi khóa được giữ qua transaction**.

### 6.2 Poller đúng

```rust
pub async fn outbox_poller(pool: PgPool, producer: KafkaProducer, cancel: CancellationToken) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! { _ = cancel.cancelled() => return, _ = tick.tick() => {} }
        if let Err(e) = drain_once(&pool, &producer).await {
            tracing::error!(?e, "outbox poller lỗi");             // KHÔNG nuốt lỗi (bản cũ: unwrap_or_default)
        }
    }
}

async fn drain_once(pool: &PgPool, producer: &KafkaProducer) -> Result<(), anyhow::Error> {
    let mut tx = pool.begin().await?;                              // giữ khóa dòng tới COMMIT
    let rows = sqlx::query_as!(OutboxEvent,
        r#"SELECT id, topic, key, payload FROM outbox
           WHERE sent = false ORDER BY id LIMIT 100
           FOR UPDATE SKIP LOCKED"#)
        .fetch_all(&mut *tx).await?;
    for e in rows {
        producer.send_raw(&e.topic, &e.key, e.payload.to_string().as_bytes()).await?;   // lỗi → thoát, tx rollback, dòng mở khóa
        sqlx::query!("UPDATE outbox SET sent = true, sent_at = now() WHERE id = $1", e.id)
            .execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}
```

Điểm cần biết (đã đo phần DB):
- **At-least-once [chạy]**: mô phỏng "đã gửi rồi crash trước `UPDATE`": nhật ký gửi `[1,2,3,4,5,6,7,6,7]` ⇒ id `6` và `7` được gửi **hai lần**. Hệ thống đúng vẫn có thể gửi trùng ⇒ **consumer phải idempotent** (§7).
- **Giữ transaction trong lúc gọi Kafka**: connection DB bị giữ suốt thời gian gửi (đến `message.timeout.ms`). Với lô lớn/Kafka chậm sẽ ăn pool (Bài 12 §2.1). Giảm `LIMIT`, hoặc đổi sang "đánh dấu đã nhận" (`UPDATE … SET locked_until`) rồi gửi ngoài transaction *(chưa thử)*.
- **Thứ tự theo key**: nhiều poller + `SKIP LOCKED` có thể gửi sự kiện cùng `key` sai thứ tự giữa các lô. Cần thứ tự ⇒ chỉ **một** poller cho mỗi tập key (ví dụ chia `hashtext(key) % N`), *(mô hình, chưa thử)*.
- **Dọn dẹp**: bảng outbox phình; xóa/archiv `sent = true` theo lịch.
- `unwrap_or_default()` (bản cũ): đo thấy truy vấn tới bảng không tồn tại trả **0 dòng, không log** — poller "im lặng chết".

### 6.3 Index cho truy vấn "chưa gửi" [chạy]

Bảng 300.000 dòng đã gửi + ít dòng chưa gửi, `WHERE sent = false ORDER BY id LIMIT 100`:

```text
không index riêng : Gather → Sort trên Parallel Seq Scan   (quét cả bảng)
partial index     : CREATE INDEX outbox_pending ON outbox (id) WHERE sent = false
                    → Index Only Scan using outbox_pending … Execution Time: 0.023 ms
```

Partial index nhỏ (chỉ chứa dòng chưa gửi) và **không phình** theo lịch sử.

### 6.4 Lựa chọn khác (kiến thức chung)

CDC bằng Debezium đọc WAL thay cho poller; Kafka transaction (`init_transactions`, `send_offsets_to_transaction`) cho consume-transform-produce exactly-once *giữa các topic Kafka* — không thay được outbox khi một đầu là DB *(chưa thử)*.

---

## 7. Consumer idempotent & DLQ

### 7.1 Dedupe trong **cùng transaction** với nghiệp vụ [chạy]

```rust
async fn handle_event(pool: &PgPool, ev: &Event) -> Result<Outcome, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let mark = sqlx::query("INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(ev.id).execute(&mut *tx).await?;
    if mark.rows_affected() == 0 { return Ok(Outcome::Duplicate); }          // đã xử lý
    sqlx::query("INSERT INTO read_model (doc_id, status, version) VALUES ($1,$2,1) \
                 ON CONFLICT (doc_id) DO UPDATE SET status = EXCLUDED.status, version = read_model.version + 1")
        .bind(ev.doc_id).bind(&ev.status).execute(&mut *tx).await?;
    tx.commit().await?;                                                       // dấu đã-xử-lý + dữ liệu: cùng sống hoặc cùng chết
    Ok(Outcome::Processed)
}
```

Đo trên Postgres:

```text
lần 1                         → ĐÃ XỬ LÝ
lần 2 (Kafka giao lại)        → BỎ QUA (đã xử lý);  read_model.version = 1   ✔
sự kiện lỗi giữa chừng        → rollback CẢ dấu: processed_events có 0 dòng cho nó
giao lại                      → ĐÃ XỬ LÝ                                       ✔
```

> [!bug] **Sai:** đánh dấu "đã xử lý" ở một transaction riêng *trước* khi ghi nghiệp vụ. Đo: đánh dấu xong rồi crash ⇒ lần giao lại bị **BỎ QUA** và `read_model` **không có** bản ghi ⇒ mất dữ liệu âm thầm. Dấu dedupe và hiệu ứng nghiệp vụ phải cùng một transaction.

`event_id` phải do **nguồn phát** sinh ổn định (UUID trong payload, ví dụ id của dòng outbox), **không** dùng `(partition, offset)` (đổi khi tái xử lý/di dời topic).

### 7.2 Poison message

Payload sai schema (Bài 13: `unknown variant`, `missing field`) sẽ lỗi **mãi mãi** — retry vô ích và (nếu không commit) chặn partition. Quy trình: parse lỗi ⇒ **đẩy sang topic DLQ** (kèm lý do, topic/partition/offset gốc) ⇒ coi là xong ⇒ commit. Lỗi *tạm thời* (DB sập) ⇒ retry có backoff, không commit.

### 7.3 DLQ trong Spring vs Rust

| Spring Kafka | Rust |
|---|---|
| `DefaultErrorHandler` + `DeadLetterPublishingRecoverer` | tự viết: retry giới hạn → `producer.send_raw("<topic>.DLT", …)` |
| `@RetryableTopic` | tự thiết kế topic retry theo độ trễ |
| `AckMode.MANUAL` | `commit_message`/`store_offset` như §5 |

---

## 8. Khởi động & tắt máy đúng cách

Bản cũ ghép `serve_http`, `consumer.run()`, `outbox_poller` trong **một `tokio::select!`**: bất kỳ nhánh nào kết thúc (hoặc tín hiệu tắt) sẽ **hủy tức thì** các nhánh còn lại — kể cả consumer đang xử lý giữa chừng. Bài 9b đã đo `select!` làm đơn vị công việc bị cắt nửa chừng. Dùng `CancellationToken` + `TaskTracker`/`JoinSet`:

```rust
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cfg = Config::load()?;
    let pool = create_pool(&cfg.database_url).await?;
    let producer = KafkaProducer::new(&cfg.kafka_brokers)?;            // trong runtime Tokio
    let consumer = Arc::new(build_consumer(&cfg)?);

    let cancel = CancellationToken::new();
    let tracker = TaskTracker::new();
    tracker.spawn(serve_http(app, cfg.addr.clone(), cancel.clone()));             // graceful shutdown Axum (Bài 11)
    tracker.spawn(run_parallel(consumer.clone(), 32, cancel.clone()));            // nhận cancel → ngừng kéo message, đợi in-flight
    tracker.spawn(outbox_poller(pool.clone(), producer.clone(), cancel.clone()));
    tracker.close();

    shutdown_signal().await;           // SIGTERM/Ctrl-C
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(30), tracker.wait()).await.ok();     // giới hạn thời gian chờ
    producer.flush(Duration::from_secs(5));                                        // đẩy nốt hàng đợi (Producer::flush)
    Ok(())
}
```

*(Mã đã được biên dịch từng phần; chưa chạy toàn bộ với broker. `TaskTracker`/`CancellationToken` trong `tokio-util`, xem Bài 9b.)* Trên Kubernetes, `terminationGracePeriodSeconds` phải > thời gian chờ tối đa của bạn (Bài 16).

---

## 9. Java ↔ Rust

| Spring Kafka | rdkafka |
|---|---|
| `KafkaTemplate` | `FutureProducer` (async) / `BaseProducer`/`ThreadedProducer` (đồng bộ/poll) |
| `@KafkaListener` | `StreamConsumer::stream()` + vòng lặp của bạn |
| `concurrency = N` (N consumer thread) | N consumer, hoặc 1 consumer + song song hóa như §5 |
| `AckMode.MANUAL_IMMEDIATE` | `commit_message(.., Async/Sync)` |
| `JsonDeserializer` (reflection) | `serde_json::from_slice` (Bài 13) |
| `DeadLetterPublishingRecoverer` | tự viết (§7.2) |
| `ConsumerRebalanceListener` | `ConsumerContext::{pre,post}_rebalance` |
| transactional producer + `@Transactional` | `init_transactions/begin_transaction/send_offsets_to_transaction` |

---

## 10. Hiệu năng — những gì tôi **không** đo được

> [!note] Bản cũ có bảng "Spring ~50K msg/s vs rdkafka ~200–400K; 5–50 ms vs 0,5–5 ms; 300–600 MB vs 20–50 MB" **không có nguồn** → đã xóa. Không có broker nên **không có số đo Kafka nào** ở bài này.

Những gì **đo được** và liên quan: kết nối DB/connection pool (Bài 12), outbox partial index 0,023 ms (§6.3), việc `message.timeout.ms=1500` thành lỗi sau ≈2 s (§3.2). Muốn so sánh thông lượng thật, bạn phải tự đo trên cùng broker, cùng kích thước message, cùng `linger.ms/batch.size/acks/compression`, bản release, có warm-up JVM — và nhớ rằng nút thắt thường là **xử lý nghiệp vụ/DB** chứ không phải client Kafka. Ghi chú thiết kế: bản 0.40 sửa lỗi busy-loop ~1% CPU của producer rảnh (changelog 0.40.0) — nên dùng bản mới.

---

## 11. ⚠️ Lỗi thường gặp (lỗi → nguyên nhân → sửa)

| # | Triệu chứng | Nguyên nhân | Sửa |
|---|---|---|---|
| 1 | panic `there is no reactor running` khi tạo consumer | tạo ngoài Tokio runtime | tạo trong `#[tokio::main]` |
| 2 | `Client config error: No such configuration property` | gõ sai tên khóa | tra tài liệu librdkafka CONFIGURATION |
| 3 | `acks must be set to all when enable.idempotence is true` | cấu hình mâu thuẫn | `acks=all` |
| 4 | `Unsupported value "zstd" … libzstd not available` | thiếu feature | bật feature `zstd` của `rdkafka` |
| 5 | `subscribe` → `Local: Unknown group` | thiếu `group.id` | đặt `group.id` |
| 6 | log ngập `AllBrokersDown` | broker sập, stream báo lỗi liên tục | chịu lỗi, giới hạn tần suất log, health/alert |
| 7 | `send` lỗi `MessageTimedOut` sau vài giây | broker không tới được/`message.timeout.ms` | kiểm mạng/listener (`advertised.listeners`), tăng timeout hợp lý |
| 8 | mất message sau crash | commit trước khi xử lý xong; hoặc commit message sau khi tiến vượt message trước | commit sau xử lý; dùng watermark |
| 9 | `E0507/E0597/E0505` với `for_each_concurrent` + `spawn` | mượn consumer/`BorrowedMessage` | `detach()` + `Arc<StreamConsumer>` + kênh báo hoàn tất |
| 10 | hai poller gửi trùng cùng một sự kiện | `SKIP LOCKED` ngoài transaction | `pool.begin()` bao quanh select+update |
| 11 | read model nhân đôi/bị bỏ sót | dedupe ở transaction khác | dedupe cùng transaction với nghiệp vụ |
| 12 | consumer đứng im, partition kẹt | poison message không bao giờ parse được | DLQ rồi commit |
| 13 | tắt service làm mất việc đang chạy | `select!` hủy ngang | `CancellationToken` + `TaskTracker` |
| 14 | `KafkaProducer` không clone được | thiếu `#[derive(Clone)]` | thêm derive (`FutureProducer: Clone`) |

---

## 12. Bài tập

### Mức 1 — Nhớ
1. At-least-once, at-most-once khác nhau thế nào về thứ tự "xử lý" và "commit"?
2. `queue_timeout` của `FutureProducer::send` điều khiển gì? Cái nào giới hạn thời gian giao hàng?
3. Vì sao `SELECT … FOR UPDATE SKIP LOCKED` không có tác dụng ngoài transaction?
4. `commit_message(m)` commit những offset nào?

### Mức 2 — Hiểu
5. Giải thích vì sao bản parallel cũ có thể mất message ngay cả khi biên dịch được.
6. Vì sao `(partition, offset)` không nên dùng làm `event_id` cho dedupe?
7. Vì sao outbox + Kafka chỉ là at-least-once, và consumer cần làm gì?
8. Một message đầu chậm sẽ ảnh hưởng gì tới watermark và tới số message xử lý lại sau crash?

### Mức 3 — Áp dụng (PDMS)
9. Dựng broker (Docker/Redpanda trên máy bạn), chạy `run_parallel` thật, `kill -9` giữa chừng, và đo số message bị xử lý lại; kiểm tra consumer idempotent giữ `read_model` đúng.
10. Viết producer gửi `DocumentCreatedEvent` (Bài 13: `#[serde(tag="type")]`) mỗi khi `POST /documents`, ghi qua outbox trong cùng transaction với `INSERT documents`; kiểm bằng `kafka-console-consumer`.
11. Thêm DLQ: payload hỏng ⇒ gửi `document-events.DLT` kèm header lý do/offset gốc; viết test khẳng định partition không kẹt.
12. Triển khai thứ tự theo key: 4 poller, mỗi poller chỉ lấy `hashtext(key) % 4 = i`; chứng minh thứ tự trong một key được giữ.

<details>
<summary>💡 Gợi ý</summary>

- (1) at-least-once: xử lý → commit; at-most-once: commit → xử lý.
- (5) commit 12 khi 10 chưa xong ⇒ crash ⇒ khởi động lại từ 13; 10 không bao giờ được xử lý.
- (6) offset đổi khi topic được sao chép/di dời hoặc khi bạn tái phát (replay) vào topic khác; event_id phải do nguồn phát tạo ra.
- (9) `docker run` Redpanda một node; `rpk topic create document-events -p 3`; đặt `enable.auto.commit=true`, `enable.auto.offset.store=false`.
- (12) mọi lô của poller i chỉ chứa key của nó ⇒ không có hai poller cùng gửi một key.
</details>

### ✅ Tự kiểm tra
- [ ] Tôi biết commit là con trỏ theo partition, không phải đánh dấu từng message.
- [ ] Consumer của tôi chỉ commit sau khi xử lý xong hoặc đã đưa vào DLQ.
- [ ] Mọi `SKIP LOCKED` của tôi nằm trong transaction; poller không nuốt lỗi.
- [ ] Dedupe nằm cùng transaction với hiệu ứng nghiệp vụ, dựa trên `event_id` ổn định.
- [ ] Tôi biết điều gì ở bài này **chưa** được chạy với broker thật và sẽ tự kiểm chứng.
- [ ] Tắt service dùng `CancellationToken` + `TaskTracker`, không `select!` cắt ngang.

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: tokio::spawn, select!]] · [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Bài 9b: Semaphore, TaskTracker, backpressure]]
- [[Rust-Zero-To-Hero/Bai-12-SQLx-Database|Bài 12: SQLx — transaction, pool, keyset]]
- [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13: Serde cho payload sự kiện]]
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
- [[MOC-Distributed-Systems]] — Outbox pattern, at-least-once
- [[MOC-PDMS]] — applied context
