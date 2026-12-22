---
type: course
domain: languages/rust
status: active
created: 2026-08-25
updated: 2026-08-25
tags: []
---

# Bài 59 (Dự án 3): Concurrent Pipeline Triệu-Record vs Go — Capstone Cuối Cùng

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Pipeline Rust và Go được dựng lại từ kiến trúc trong bài và **đo thật** trên máy 2 vCPU, 8 GB RAM, không GPU: rustc 1.97.0 (release), tokio 1.55.0, rayon 1.12.0, num_cpus 1.17.0, dhat 0.3.3, Go 1.24.7. Nội dung gốc được **giữ nguyên**; bảng §6 "cần điền" được điền ở phần dưới **với điều kiện đo ghi rõ**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[đo]` số đo (1 lần chạy, máy 2 vCPU dùng chung, không có khoảng tin cậy) · `[mô hình]` suy luận/ngoại suy · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

> [!warning] Quy mô và độ tin cậy của số đo
> Không chạy 10 triệu record như bài yêu cầu: dùng **200 000 record** (transform nặng ≈21 µs) và **1 000 000 record** (transform nhẹ ≈0,4 µs), thêm 3 triệu record chỉ để đo bộ nhớ. Mỗi cấu hình chạy **một lần**, trên máy 2 core chung với client, nên chỉ nên đọc *thứ tự độ lớn và xu hướng*, không dùng làm benchmark so sánh ngôn ngữ. Transform: vòng lặp FNV `h = (h ^ (amount+i)) * 0x100000001b3` — micro-benchmark đơn luồng cho cùng kết quả hash ở cả hai ngôn ngữ: Rust **21,09 µs/record**, Go **21,53 µs/record** (cùng `sum`).

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §1 kiến trúc — `spawn_blocking` cho từng record + `handles.push(...)` | "Bounded, chống OOM" | **Backpressure bị phá ở consumer.** Channel 1000 chỉ chặn *producer*; consumer rút record ngay và `spawn_blocking` không giới hạn rồi cất `JoinHandle` vào `Vec` → bộ nhớ tăng tuyến tính theo số record. Đo (transform nhẹ): **1 M record → peak RSS 388 MB**, **3 M record → 1 152 MB** (≈0,38 KB/record); bản có `Semaphore` giới hạn số task: **22 MB** (1 M) và **55 MB** (3 M). Ngoại suy 10 M record ≈ 3,8 GB cho thiết kế như bài (không chạy thực tế). | `[đo]` `[mô hình]` |
| 2 | §1 `rayon_pool` | Tạo `rayon::ThreadPoolBuilder` rồi dùng `spawn_blocking` | Biến `rayon_pool` **không bao giờ được dùng** (chỉ `spawn_blocking`), tức bài tạo một thread pool vô ích, và "Tokio + Rayon" thực chất chỉ là Tokio blocking pool. Dùng rayon thật = gom batch rồi `batch.par_iter()` trong **một** `spawn_blocking`. Ngoài ra `num_cpus::get()` có thể thay bằng `std::thread::available_parallelism()`. | `[chạy]` |
| 3 | §3 `dhat` — `cargo run --release --features dhat-heap` | Chỉ khai báo `dhat = { version = "0.3", optional = true }` | **Lệnh không chạy:** `error: the package 'b59' does not contain this feature: dhat-heap`. Dependency optional chỉ tạo feature ẩn tên `dhat`, còn `#[cfg(feature = "dhat-heap")]` cần khai báo `[features] dhat-heap = ["dep:dhat"]`. Đã xác nhận `--features dhat` thì build được. Chưa chạy `dhat` để lấy `dhat-heap.json` (nên chưa có số allocation). | `[chạy]` · `[chưa chạy]` |
| 4 | §4 `measure_pipeline` | "Đo p50/p95/p99 end-to-end" | Hàm trong bài gọi `transform_cpu_heavy` **tuần tự trên một luồng** nên chỉ đo thời gian của *một lần gọi*, không phải latency của pipeline (không có hàng đợi/đồng thời). Tôi đo thay thế: mỗi record gắn `Instant::now()` lúc tạo, ghi `elapsed()` khi transform xong → latency *trong pipeline* gồm cả thời gian chờ. Số kết quả ở bảng dưới. | `[chạy]` |
| 5 | §6 bảng so sánh — **Throughput** (transform ≈21 µs, 200 K record) | `?` | Rust `spawn_blocking`/record (thiết kế bài): **58 389 rec/s**; Rust + `Semaphore`: **41 858**; Rust gom batch + rayon: **88 099**; Go (goroutine + semaphore như bài): **77 885**. Giới hạn lý thuyết cho 2 core: 2 / 21 µs ≈ 95 000 rec/s → rayon đạt ≈93 %. Với transform nặng, khác biệt chủ yếu nằm ở *chi phí điều phối*, không phải ở tốc độ tính toán (đã giống nhau). | `[đo]` |
| 6 | §6 — Throughput (transform ≈0,4 µs, 1 M record) | `?` | Rust `spawn_blocking`/record: **88 052 rec/s**; Rust + `Semaphore`: **94 810**; Rust gom batch + rayon: **2 159 166**; Go: **894 747**. Tức khi việc mỗi record rất nhẹ, `spawn_blocking` theo từng record (≈10 µs/task) chậm hơn Go ≈10×, chậm hơn batch+rayon ≈25×. **Kết luận "Rust nhanh hơn Go" của bài không đúng cho thiết kế đã nêu**; chỉ đúng khi batch hợp lý. | `[đo]` |
| 7 | §6 — **p50/p95/p99** (nội bộ pipeline, ms; 200 K record, ≈21 µs) | `?` | Rust lesson: 21,9 / 88,7 / **104,3**; Rust+Semaphore: 24,7 / 26,5 / **28,6**; Rust rayon-batch: 106,2 / 113,5 / **116,4** (latency cao vì mỗi record chờ cả batch 1000 + hàng đợi); Go: 12,6 / 14,0 / **17,5**. Với transform nhẹ (1 M record): Rust lesson 10,9 / 14,6 / 16,0; Rust+Semaphore 10,1 / 14,8 / 16,4; rayon 4,2 / 4,9 / 5,7; Go 1,0 / 1,5 / 1,7. Throughput cao nhất (rayon) **không** đồng nghĩa latency thấp nhất — đây chính là lý do bài yêu cầu báo p99. Tail latency của thiết kế bài ở Rust (p99 ≫ p50 ở lượt transform nặng) do hàng đợi `spawn_blocking`, không do GC. | `[đo]` |
| 8 | §6 — **Peak RSS** | `?` (bài gọi là "memory footprint") | Bản đo = `VmHWM` cuối chương trình (không phải footprint lúc idle): transform nặng 200 K: Rust lesson **85 MB**, Rust+Semaphore **7 MB**, rayon **5 MB**, Go **7 MB**; transform nhẹ 1 M: Rust lesson **388 MB**, Rust+Semaphore **22 MB**, rayon **11 MB**, Go **19 MB**. "Footprint khi idle" **chưa đo**. | `[đo]` `[chưa chạy]` |
| 9 | §6 — **Tổng allocation** | `?` | **Chưa đo** (cần `dhat` đã sửa feature và `pprof` cho Go). Số peak RSS ở hàng 8 **không** phải tổng allocation. | `[chưa chạy]` |
| 10 | §6 — **Dòng code** | `?` | Bản Rust đo (3 chế độ) ≈ 70 dòng; bản Go ≈ 45 dòng — nhưng khác phạm vi (Rust có 3 biến thể + đo RSS) nên không so sánh được. | `[chưa chạy]` |
| 11 | §5 "Go … không phân biệt tường minh CPU-bound/IO-bound" và "GC stop-the-world có thể gây spike" | Diễn giải | Quan sát p99 của Go thấp hơn các biến thể Rust dùng `spawn_blocking` ở cả hai tải; chưa có bằng chứng về pause GC (không chạy `GODEBUG=gctrace=1`). Giải thích GC trong cột "Giải thích khác biệt" của bài vì thế chưa được số đo ủng hộ. | `[đo]` · `[chưa chạy]` |
| 12 | Cách phân tích kết quả | Rút kết luận | Một **cạm bẫy đo đạc**: lần chạy đầu của Go cho throughput gấp ≈2× lý thuyết vì trình biên dịch loại bỏ vòng lặp khi kết quả `transform` không được dùng (và Rust `let _ =` có rủi ro tương tự). Sau khi tích lũy kết quả vào biến `sink` (xor/cộng nguyên tử) thì số đo khớp giới hạn lý thuyết. Mọi benchmark CPU-bound phải **dùng kết quả** (hoặc `std::hint::black_box`). Tích lũy của Go (cộng) và Rust (xor) khác nhau nên `sink` không so sánh trực tiếp được. | `[chạy]` |
| 13 | Điều kiện chạy | "10 triệu record, cùng seed" | Dữ liệu sinh xác định (`id`, `amount = id*7`) nên hai bản cùng đầu vào; không có seed ngẫu nhiên. Không chạy 10 M record. | `[chạy]` · `[chưa chạy]` |
| 14 | Tham chiếu bài "17, 22, 4c" trong cột giải thích | Liên hệ | Chưa đối chiếu từng số bài với nội dung thực tế. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy:** 3 biến thể Rust (`lesson`, `bounded` + Semaphore, `rayon` batch) và 1 bản Go (goroutine + semaphore) trên 200 K/1 M record (3 M cho RSS); micro-benchmark đơn luồng; thử `--features dhat-heap` / `dhat`.
> **Kết luận chính:** thiết kế `spawn_blocking`-mỗi-record trong bài vừa rò bộ nhớ theo N, vừa kém Go về throughput khi việc nhẹ; batch + rayon mới đạt ≈ giới hạn lý thuyết của 2 core.
> **Không chạy:** 10 M record, `dhat`/`pprof` (allocation), GC trace, đo idle footprint, nhiều lần chạy để có khoảng tin cậy, `criterion`.


Đây là bài tổng kết toàn bộ series — và là bài **duy nhất trực tiếp trả lời câu hỏi ngầm xuyên suốt hành trình học**: "Học Rust xong thì được gì hơn so với việc cứ dùng Go, vốn đã quen thuộc và năng suất?" Không trả lời bằng lý thuyết — trả lời bằng số đo thật.

## Mục tiêu

Xây 1 pipeline xử lý (đọc → biến đổi → ghi) cho **10 triệu record** (giả lập dữ liệu giao dịch/log), viết 2 bản: Rust (dùng Tokio + Rayon kết hợp — Bài 22) và Go (idiomatic, dùng goroutine + channel). So sánh: throughput, tổng allocation, và **tail latency** (p99) — không chỉ trung bình.

## 1. Kiến trúc Pipeline (Bounded, chống OOM)

```rust
use tokio::sync::mpsc;
use std::sync::Arc;

const CHANNEL_CAPACITY: usize = 1000; // bounded — backpressure tự nhiên, tránh producer chạy nhanh hơn consumer gây phình RAM

async fn run_pipeline(records: impl Iterator<Item = Record> + Send + 'static) {
    let (tx, mut rx) = mpsc::channel::<Record>(CHANNEL_CAPACITY);

    // Producer: đọc I/O-bound (file/network) — dùng async task
    let producer = tokio::spawn(async move {
        for record in records {
            if tx.send(record).await.is_err() { break; } // rx đã đóng — dừng sớm
        }
    });

    // Consumer: CPU-bound transform — offload sang rayon, KHÔNG chạy trực tiếp trên tokio worker thread
    let rayon_pool = rayon::ThreadPoolBuilder::new().num_threads(num_cpus::get()).build().unwrap();
    let mut handles = vec![];

    while let Some(record) = rx.recv().await {
        let handle = tokio::task::spawn_blocking(move || {
            transform_cpu_heavy(record) // liên hệ Bài 22: KHÔNG bao giờ chạy CPU-bound trực tiếp trong async fn
        });
        handles.push(handle);
    }

    for h in handles { let _ = h.await; }
    let _ = producer.await;
}
```

**Điểm mấu chốt kiến trúc (liên hệ Bài 22):** producer là I/O-bound → dùng async task bình thường; transform là CPU-bound → BẮT BUỘC qua `spawn_blocking` hoặc rayon pool riêng, không được chạy trực tiếp trong async task (sẽ block hết worker thread của Tokio runtime, làm nghẽn toàn bộ service, kể cả các request không liên quan).

## 2. Bounded Backpressure — vì sao không dùng unbounded channel

```rust
// ❌ unbounded — nếu producer đọc nhanh hơn consumer xử lý, RAM phình vô hạn
// let (tx, rx) = mpsc::unbounded_channel();

// ✅ bounded — tx.send().await tự ĐỢI nếu channel đầy, ép producer chậm lại theo tốc độ consumer
let (tx, rx) = mpsc::channel(1000);
```

Đây chính là "backpressure" nhắc ở Stage 4 của roadmap — cơ chế tự động cân bằng tốc độ giữa các stage của pipeline mà không cần logic throttle thủ công.

## 3. Đo Allocation — `dhat` hoặc `heaptrack`

```toml
# Cargo.toml (chỉ bật khi profile để tránh overhead ở production)
[dependencies]
dhat = { version = "0.3", optional = true }
```

```rust
#[cfg(feature = "dhat-heap")]
#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

fn main() {
    #[cfg(feature = "dhat-heap")]
    let _profiler = dhat::Profiler::new_heap();
    run_pipeline(load_records());
}
```

```bash
cargo run --release --features dhat-heap
# Sinh dhat-heap.json -> mở tại https://nnethercote.github.io/dh_view/dh_view.html
# Cho biết: tổng số byte allocated, số lần allocate, "hot" allocation site nào tốn nhất
```

## 4. Benchmark Throughput & Tail Latency — Criterion + thủ công cho p99

```rust
// benches/pipeline_bench.rs — Criterion đo hàm đơn lẻ tốt, nhưng pipeline end-to-end cần đo tay
use std::time::Instant;

fn measure_pipeline(n: usize) -> Vec<std::time::Duration> {
    let mut latencies = Vec::with_capacity(n);
    for record in generate_records(n) {
        let start = Instant::now();
        let _ = transform_cpu_heavy(record);
        latencies.push(start.elapsed());
    }
    latencies.sort();
    latencies
}

fn percentile(sorted: &[std::time::Duration], p: f64) -> std::time::Duration {
    sorted[((sorted.len() as f64 - 1.0) * p) as usize]
}

// p50, p95, p99 — KHÔNG chỉ báo cáo trung bình (trung bình che giấu outlier)
```

**Nguyên tắc quan trọng khi báo cáo kết quả:** trung bình (mean) dễ đánh lừa — 1 request mất 5s trong 10,000 request có thể không ảnh hưởng mean nhiều, nhưng p99 sẽ lộ ra ngay. Với service thật (như PDMS), p99/p999 mới là con số khách hàng cảm nhận được ("tại sao thỉnh thoảng chậm").

## 5. Bản Go tương ứng — điểm khác biệt cần giải thích

```go
func runPipeline(records <-chan Record) {
    sem := make(chan struct{}, runtime.NumCPU()) // giới hạn concurrency thủ công — Go không có "spawn_blocking" tách biệt
    var wg sync.WaitGroup
    for r := range records {
        wg.Add(1)
        sem <- struct{}{}
        go func(rec Record) {
            defer wg.Done()
            defer func() { <-sem }()
            transformCpuHeavy(rec) // Go scheduler tự multiplex goroutine lên OS thread — không phân biệt tường minh CPU-bound/IO-bound như Tokio
        }(r)
    }
    wg.Wait()
}
```

Go's goroutine scheduler dùng cùng 1 pool OS thread cho mọi việc (M:N scheduling), không có khái niệm tách riêng "async executor" và "blocking thread pool" như Rust/Tokio — đơn giản hơn để viết, nhưng bạn **mất kiểm soát tường minh** về việc CPU-bound work có đang cạnh tranh với goroutine I/O-bound khác hay không (GC + scheduler tự lo, bạn không thấy được ranh giới).

## 6. Bảng So Sánh Cần Điền Sau Khi Chạy Thật

| Chỉ số | Rust (Tokio+Rayon) | Go (goroutine) | Giải thích khác biệt |
|---|---|---|---|
| Throughput (record/s) | ? | ? | Liên hệ: zero-cost abstraction (Bài 17), không GC pause |
| Tổng allocation (MB) | ? | ? | Rust: ownership tránh clone thừa (Bài 4c, 17); Go: GC tự động nhưng escape analysis kém hơn trong pipeline phức tạp |
| p50 latency | ? | ? | |
| p99 latency | ? | ? | Go: GC stop-the-world (dù ngắn) có thể gây spike; Rust: không GC, nhưng lock contention (Bài 22) nếu thiết kế sai vẫn gây spike tương đương |
| Memory footprint khi idle | ? | ? | Go runtime + GC overhead vs Rust binary tối giản |
| Dòng code | ? | ? | Go thường ngắn hơn — đánh đổi control lấy đơn giản |

## Checklist hoàn thành

- [ ] Cả 2 bản (Rust + Go) chạy được với cùng 10 triệu record giống hệt nhau (cùng seed random)
- [ ] Channel/goroutine đều bounded, có backpressure thật (không phải unbounded rồi "may mà đủ RAM")
- [ ] Đo được p50/p95/p99, không chỉ trung bình
- [ ] Có số đo allocation (dhat cho Rust, `pprof` heap profile cho Go)
- [ ] Viết 1 đoạn giải thích bằng lời (không chỉ số liệu) cho MỖI hàng trong bảng so sánh — đây là phần quan trọng nhất, thể hiện bạn hiểu NGUYÊN NHÂN chứ không chỉ đo được con số

---
**Đây là bài capstone cuối của lộ trình.** Hoàn thành nó nghĩa là bạn đã đi qua đủ 5 stage: Core Language → Mental Model → Abstractions → Production Backend → Expert Systems, với bằng chứng thực nghiệm so với chính công cụ nền tảng bạn dùng hàng ngày (Go) — không chỉ dừng ở "biết cú pháp Rust".


> [!check] Đính chính nhãn (22/12/2026, lượt rà soát cuối)
> Bảng "Đính chính" ở đầu bài, **hàng 2** (`rayon_pool` trong bài không được dùng) từng gắn `[chạy]`. Nhãn đúng là **`[nguồn]`** — đó là kết luận từ **đọc mã của bài**, không phải kết quả chạy. Các số đo throughput / p99 / RSS ở các hàng khác vẫn là `[đo]` (1 lần chạy, 2 vCPU).
