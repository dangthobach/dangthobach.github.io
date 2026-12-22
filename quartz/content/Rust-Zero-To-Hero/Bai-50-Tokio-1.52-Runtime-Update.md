---
type: course
domain: languages/rust
status: active
created: 2026-07-24
updated: 2026-07-24
tags: [rust, tokio, tokio-1-52, runtime, channels, cancellation]
source_checked: 2026-07-24
---

# Bài 50 — Tokio 1.52 Runtime Update

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Bài chốt tại **Tokio 1.52.3** (07/2026). Bản mới nhất ngày 22/12/2026 là **tokio 1.55.0** (phát hành 20/12/2026, `rust-version = 1.85`). Kiểm chứng chạy trên tokio 1.55.0 + rustc 1.97.0; các số phiên bản/ngày lấy từ `CHANGELOG.md` đóng gói trong crate. Nội dung gốc bên dưới được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ CHANGELOG/doc của crate · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | Tiêu đề, "Tokio 1.52.3 sửa …" | Tokio 1.52 là bản hiện hành | **Đã lỗi thời.** Dòng 1.52 → 1.53 (17/07/2026) → 1.54 (19/10/2026, MSRV lên **1.85**) → **1.55.0 (20/12/2026)**. Bản 1.52.4 (16/07/2026) và 1.52.2 (04/05/2026) cũng tồn tại; 1.52.2 hoàn tác thay đổi "LIFO slot stealing" của 1.51.0 vì ảnh hưởng hiệu năng. | `[nguồn]` |
| 2 | §Mental model, 1.52.3 | "sửa edge case `mpsc` permit, channel close, `RwLock`" | Đúng, `CHANGELOG` 1.52.3 (08/05/2026) liệt kê đúng bốn mục: sửa underflow ở `mpsc::len()`; thông báo cho receiver trong `OwnedPermit::release()`; `RwLock` yêu cầu `max_readers != 0`; `try_recv()` trả `Empty` khi kênh đóng nhưng vẫn còn permit. | `[nguồn]` |
| 3 | §Permit và backpressure | `let permit = tx.reserve().await?; permit.send(job);` | Compile và chạy trên 1.55.0. Số quan sát với kênh dung lượng 2: sau `reserve` → `tx.capacity()=1` (max 2) và `rx.len()=0` (permit **chưa** tính vào độ dài hàng đợi); sau `permit.send(7)` → `rx.len()=1`, `capacity=1`. | `[chạy]` |
| 4 | §Permit, "cách hiểu 'đóng' khác trực giác" | Outstanding permit khiến kênh "rỗng/đóng" khác trực giác | Đã tái hiện: lấy `reserve_owned()`, rồi `drop(tx)`: `rx.recv()` **vẫn chờ** (không trả `None`) cho đến khi OwnedPermit bị drop; sau khi drop → `None`. Lưu ý: `reserve()` thường mượn `tx` nên không thể drop `tx` trong lúc giữ permit; hiện tượng chỉ rõ với `reserve_owned()`. Với `try_reserve()` hai lần trên kênh dung lượng 2, `try_send(1)` lỗi `no available capacity` — permit chiếm chỗ ngay cả khi chưa gửi gì. | `[chạy]` |
| 5 | §Cancellation | "Future bị drop khi `select!` chọn nhánh khác" | Đúng và quan sát được: kênh dung lượng 1 đã đầy, `select!` giữa `tx.send(2)` và `sleep(50ms)`: nhánh sleep thắng, future `send(2)` bị drop; receiver chỉ nhận `1` rồi không có gì nữa → giá trị `2` **không** được gửi (khớp mục "Cancel safety" trong doc của `reserve`/`send`). Chưa kiểm tra mọi phương thức mpsc/sync khác. | `[chạy]` `[nguồn]` |
| 6 | §Lab (bounded size 10, 100 producer, consumer chậm, hủy một nửa) | Quan sát queue length, permit, shutdown | Kết quả mẫu: sau 50 ms chưa có ai nhận, đúng **10** producer gửi xong và `rx.len()=10`, 90 producer đang chờ chỗ. Hủy (`abort`) các producer chẵn: consumer vẫn nhận **55** giá trị, vì 5 producer chẵn đã gửi xong *trước* khi bị hủy — `abort` không rút lại tin nhắn đã vào hàng đợi. Kênh đóng khi mọi producer hoàn tất/bị hủy (receiver nhận `None`). | `[chạy]` |
| 7 | §Gap — "Giữ `MutexGuard` qua `.await`" | Là lỗi cần tránh | Với `std::sync::MutexGuard` trong `tokio::spawn`, `cargo check` báo `error: future cannot be sent between threads safely` (guard không `Send`). Với `tokio::sync::Mutex` thì giữ guard qua `.await` hợp lệ về mặt type nhưng vẫn có thể gây deadlock logic. | `[chạy]` |
| 8 | Phiên bản sau 1.52.3 liên quan chủ đề mpsc | (bài không đề cập) | `CHANGELOG`: 1.53.0 — receiver `mpsc` drop waker ngay cả khi còn sender; đánh thức receiver khi `reserve[_many]` đang xếp hàng trả permit. 1.53.2 — sửa index wraparound ở block reclamation của `mpsc`; "forget `Permit` trước khi gửi giá trị". 1.55.0 — `UnboundedReceiver::{len, is_empty, try_recv}` tính cả tin đang gửi; tránh đọc `max_capacity` khi reserve một permit. Nếu hệ thống còn ghim 1.52.x, các sửa lỗi này chưa có. | `[nguồn]` |
| 9 | Thay đổi cấu hình 1.55.0 | (bài không đề cập) | `CHANGELOG` 1.55.0: tính năng `full` **không còn bật `parking_lot`**; muốn dùng phải bật tường minh, và `parking_lot` 0.13 nâng MSRV lên **1.95** khi bật. Cũng thêm `#[cfg(...)]` trên nhánh `select!`, `Interval::deadline`, `RwLock::blocking_read_owned`/`blocking_write_owned`. Dự án nào dựa vào `full` để có `parking_lot` cần thêm feature `parking_lot`. Chưa build thử một dự án phụ thuộc vào hành vi cũ. | `[nguồn]` · `[chưa chạy]` |
| 10 | Liên kết `[[concepts/backpressure-explained|…]]` | Ghi chú ngoài thư mục series | Chưa kiểm tra tồn tại — sẽ đối chiếu ở bước kiểm tra liên kết toàn vault. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (tokio 1.55.0):** `reserve`/`permit.send`/`capacity`/`len`; `reserve_owned` giữ kênh mở; `try_reserve`; `select!` hủy `send`; lab 100 producer + `abort`; `MutexGuard` qua `.await` trong `spawn`.
> **Đối chiếu nguồn:** `CHANGELOG.md` của tokio 1.55.0 (các mục 1.52.3–1.55.0).
> **Không chạy:** hành vi dưới tải thật, tác động của `full` không còn `parking_lot`, các đặc tính chỉ có ở `tokio_unstable`.


## Mental model

```mermaid
flowchart LR
    F["Future ready queue"] --> W["Worker"]
    W --> P["poll() với cooperative budget"]
    P -->|Pending| IO["I/O driver / timer"]
    IO --> W
    C["mpsc permits"] --> Q["Bounded queue"]
    Q --> W
```

Tokio 1.52.3 sửa các edge case của `mpsc` permit, channel close và `RwLock`. Đây là lời nhắc rằng channel API có protocol, không chỉ là “gửi/nhận”.

## Permit và backpressure

`reserve()` giữ chỗ trong bounded channel. Outstanding permit có thể khiến cách hiểu “channel đã rỗng/đóng” khác trực giác.

```rust
let permit = tx.reserve().await?;
permit.send(job);
```

Dùng permit khi cần đảm bảo capacity trước khi chuẩn bị payload tốn kém. Không giữ permit qua một await dài không cần thiết.

## Cancellation

Future bị drop khi `select!` chọn nhánh khác. Hãy hỏi:

- Operation đã mutate state chưa?
- Có giữ permit/lock không?
- Có thể retry an toàn không?
- Protocol frame có bị đọc một phần không?

## Lab

1. Bounded `mpsc` size 10.
2. 100 producer.
3. Consumer cố tình chậm.
4. Cancel một nửa producer.
5. Quan sát queue length, permit và shutdown.

## Gap cần tránh

- `spawn` không giới hạn.
- Channel unbounded cho traffic bên ngoài.
- Giữ `MutexGuard` qua `.await`.
- Dùng `select!` mà không audit cancellation safety.
- Shutdown chỉ abort task.

## Liên kết

- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Tokio nền tảng]]
- [[Rust-Zero-To-Hero/Bai-9b-Tokio-Advanced|Tokio Advanced]]
- [[Rust-Zero-To-Hero/Bai-22-Advanced-Concurrency|Advanced Concurrency]]
- [[concepts/backpressure-explained|Backpressure]]

## Nguồn

- [Tokio 1.52.3](https://github.com/tokio-rs/tokio/releases/tag/tokio-1.52.3)

