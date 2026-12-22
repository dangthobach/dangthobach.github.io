---
type: course
domain: languages/go
status: active
created: 2026-08-22
updated: 2026-08-22
tags: []
---

# Bài 44: TCP Server, Advanced HTTP Client, Process Spawning & Signals

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5**. `[chạy]`/`[đo]` = Go **1.24.7**, Linux, loopback (127.0.0.1, `httptest`, tiến trình do chính harness khởi động). `[nguồn]` = đọc `GOROOT/src` hoặc tài liệu chính thức. Không chạy được: `libreoffice`, `clamscan`, Windows/macOS, mạng thật, Kubernetes. Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn viết được TCP server không bị treo/leak, HTTP client dùng lại kết nối đúng cách, chạy tiến trình ngoài có timeout thật sự, và tắt dịch vụ êm bằng signal. **Cần biết trước:** [[Go-Zero-To-Hero/Bai-3-Goroutines-Channels|Bài 3]] (goroutine), [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]], [[Go-Zero-To-Hero/Bai-7-Context-Cancellation|Bài 7]], [[Go-Zero-To-Hero/Bai-9-Net-Http-Deep|Bài 9]], [[Go-Zero-To-Hero/Bai-43-CLI-Flags-Subcommands-EnvVars|Bài 43]].

```mermaid
flowchart TD
  A[net.Listen] --> B[Accept loop] -->|1 goroutine / conn| C[handleConn: deadline + giới hạn dòng]
  D[http.Client] --> E[Transport: clone từ DefaultTransport] --> F[retry: drain body + GetBody + idempotent]
  G[exec.Command] --> H[CommandContext + WaitDelay / Setpgid]
  I[signal.NotifyContext] --> J[stop khi nhận tín hiệu đầu] --> K[graceful shutdown]
```
**Mẹo nhớ:** *Deadline = hạn tuyệt đối, không phải idle timeout. Đọc hết body rồi mới Close. `Wait` sau khi đọc xong pipe. `stop()` ngay khi nhận tín hiệu đầu.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `SetDeadline` | "BẮT BUỘC — không có timeout thì goroutine leak vĩnh viễn" | Phần "leak" đúng: 100 kết nối rảnh, không deadline ⇒ goroutine **1 → 102** (≈ 1 goroutine/kết nối); đóng client thì về 2. **Nhưng `SetDeadline` đặt một lần là hạn TUYỆT ĐỐI cho cả kết nối, không phải idle timeout:** client gửi `PING` mỗi 400 ms, deadline 1 s ⇒ chỉ nhận **3 PONG**, kết nối bị cắt ở **1.21 s** (EOF) dù đang hoạt động. Muốn idle timeout phải gọi lại `SetReadDeadline` trước **mỗi** lần đọc. | `[chạy]` `[đo]` |
| 2 | §1 `bufio.Scanner` trong `handleConn` | Không kiểm lỗi | Gửi dòng 70 KB: server `scanner.Err() = bufio.Scanner: token too long` (`errors.Is(err, bufio.ErrTooLong)` = true) nhưng mã bài **không kiểm `Err()`**, nên kết nối đóng im lặng; client nhận `read: connection reset by peer` (không có thông báo nào). Dùng `sc.Buffer(...)` đặt trần dòng và log `sc.Err()`. | `[chạy]` |
| 3 | §1 vòng `Accept` | `if err != nil { log; continue }` | **Vòng lặp quay vô hạn khi listener đóng.** Sau `ln.Close()`, `Accept` trả `use of closed network connection` ngay lập tức: **627.296 vòng lặp trong 200 ms** (đốt CPU, nếu có log thì ngập log). Sửa: `if errors.Is(err, net.ErrClosed) { return }` (đã chạy: vòng lặp thoát sạch). Với lỗi tạm thời khác (ví dụ hết file descriptor) nên có backoff — `[mô hình]`. | `[chạy]` `[đo]` |
| 4 | §1 "1 connection = 1 goroutine" | Mô hình | Đúng theo đo ở hàng 1 (≈ 1 goroutine/kết nối). Nhớ giới hạn nó (hàng 5). | `[đo]` |
| 5 | §1.1 semaphore | Giới hạn 1000 kết nối | Cơ chế hoạt động (dùng 2 slot để thử): kết nối thứ 3 **vẫn `Dial` thành công** (do hàng đợi của OS) nhưng chỉ nhận `PONG` sau khi một slot được giải phóng: **0.70 s** đúng lúc client 0 đóng. Hệ quả: client bị chặn **không có phản hồi nào** (không báo "server bận"), và vòng `Accept` bị chặn theo. Lần chạy đầu của tôi (dial liên tiếp không nghỉ) **không** nhận PONG trong 3 s vì client bị đóng không phải client đang giữ slot — thứ tự accept không nhất thiết bằng thứ tự dial (suy ra, chưa kiểm sâu). | `[chạy]` |
| 6 | §2 `MaxIdleConnsPerHost` | "mặc định chỉ 2" | **Đúng.** `const DefaultMaxIdleConnsPerHost = 2` (`net/http/transport.go`). Đo: 5 vòng × 50 GET đồng thời tới 1 host, **per-host = 2 ⇒ 242 kết nối TCP mở**; **per-host = 50 ⇒ 50 kết nối**. Ví dụ trong bài đặt `10` nên vẫn thấp hơn mức đồng thời 50 — đặt ≈ số request đồng thời bình thường. | `[nguồn]` `[đo]` |
| 7 | §2 `&http.Transport{…}` tự dựng | Cấu hình production | **Mất HTTP/2.** Server HTTP/2 qua TLS: Transport tự dựng như bài (custom `DialContext`, không `ForceAttemptHTTP2`) ⇒ `resp.Proto = HTTP/1.1`; thêm `ForceAttemptHTTP2: true` ⇒ **`HTTP/2.0`**. `http.DefaultTransport` có `ForceAttemptHTTP2: true` (và `Proxy: ProxyFromEnvironment`); Transport tự dựng thì không (xem `Proxy` nil = không dùng proxy — `[nguồn]`, chưa chạy với proxy). Cách ít lỗi nhất: `tr := http.DefaultTransport.(*http.Transport).Clone()` rồi chỉnh các trường cần. | `[chạy]` `[nguồn]` |
| 8 | §2 `Client.Timeout` | "toàn bộ (connect + write + read)" | **Bao gồm cả đọc body.** Server gửi header và `hello` rồi treo: `Get` trả về ngay (0.00 s), còn `io.ReadAll` lỗi lúc **0.50 s**: `context deadline exceeded (Client.Timeout or context cancellation while reading body)`, và bạn chỉ nhận dữ liệu một phần (`"hello"`). Đừng đưa `resp.Body` cho goroutine khác đọc sau hạn. | `[chạy]` |
| 9 | §2.1 `doWithRetry` — import | Dùng `rand.IntN` | `rand.IntN` chỉ có ở **`math/rand/v2`** (Go 1.22+), không có trong `math/rand`. Đã biên dịch với `math/rand/v2`. | `[chạy]` |
| 10 | §2.1 thử 500, 500, 200 | Bài tập 2 | Đã chạy với mã gốc: **3 lần gọi**, trả 200; khoảng cách giữa các lần **235 ms rồi 431 ms** (backoff 200 ms + jitter, 400 ms + jitter). Backoff đầu là 200 ms (không phải 100 ms) vì công thức `2^attempt`. | `[đo]` |
| 11 | §2.1 `req.Clone(ctx)` | Chú thích: "body đã đọc 1 lần không thể gửi lại" | **Chú thích không chính xác.** `Clone` **không nhân đôi body** (`r.Body == req.Body`, đã in `true`). Quan sát: với `http.NewRequest(…, strings.NewReader("amount=100"))` (có `GetBody`) cả hai lần thử server đều nhận **10 byte**; với body tự tạo bằng `io.NopCloser(strings.NewReader(…))` (không có `GetBody`) lần thử thứ hai lỗi **`http: ContentLength=10 with Body length 0`**. Cơ chế chính xác ở trường hợp đầu tôi **chưa truy ra**; để chắc chắn, mỗi lần thử gán `r.Body, _ = req.GetBody()` và **từ chối retry nếu `GetBody == nil` và có body**. | `[chạy]` `[nguồn]` |
| 12 | §2.1 `resp.Body.Close()` | Đóng không đọc | 30 request tuần tự trả 500 kèm body 64 KB: **chỉ `Close()` ⇒ 30 kết nối TCP; drain (`io.Copy(io.Discard, …)`) rồi `Close()` ⇒ 1 kết nối.** Mất khả năng tái sử dụng kết nối đúng lúc server đang lỗi. Body nhỏ có thể khác — chưa đo. | `[đo]` |
| 13 | §2.1 "KHÔNG BAO GIỜ retry 4xx" | Quy tắc | Đã chạy: server luôn trả 429 ⇒ **1 lần gọi**, hàm trả `resp` 429 và `err == nil` (caller phải tự kiểm status). "Không retry 4xx" là **quy ước thường gặp**, nhưng `429` (kèm `Retry-After`) và `408` thường **đáng** thử lại — đây là khuyến nghị thiết kế, không phải tài liệu Go. | `[chạy]` `[mô hình]` |
| 14 | §2.1 retry với POST | (thiếu) | Retry khi `err != nil` (lỗi mạng) có thể **gửi trùng** lệnh đã được server xử lý (ví dụ chuyển tiền). Chỉ retry request idempotent hoặc kèm idempotency key. | `[mô hình]` |
| 15 | §3 command injection | `sh -c "convert "+filename+…` | **Đã tái hiện bằng lệnh vô hại:** `filename = "x; echo INJECTED > …/pwned"`. Với `sh -c "ls "+filename` ⇒ file `pwned` **được tạo**. Với `exec.Command("ls", filename)` ⇒ **không** tạo. Phần "an toàn" của bài đúng. | `[chạy]` |
| 16 | §3 "chỉ là 1 ARGUMENT" | An toàn tuyệt đối? | **Argument injection:** `exec.Command("ls", "-l")` coi `-l` là **tuỳ chọn** của `ls` (in `total …`). Dữ liệu người dùng bắt đầu bằng `-` vẫn bị chương trình đích diễn giải. Chặn bằng `--` (`ls -- -l` ⇒ tìm file tên `-l`) hoặc tiền tố `./`. Có chương trình không hỗ trợ `--`. | `[chạy]` |
| 17 | §3 `Output()` | (thiếu) | `Output()` khi lệnh lỗi trả `*exec.ExitError` có `ExitCode()` và **`Stderr`** (đã chạy: code 3, `Stderr="err-msg\n"`). Binary không tồn tại ⇒ `errors.Is(err, exec.ErrNotFound)` = true. | `[chạy]` |
| 18 | §3.1 `cmd.Wait()` ngay sau `go streamLog` | Stream log | **Mất dữ liệu không xác định.** Chạy `seq 1 200000`: một lần chạy đọc **198.336 / 194.241 / 192.486** dòng trong 3 trong 5 lần thử (mất dòng cuối, `Wait` vẫn trả `nil`); lần chạy khác của cùng chương trình đọc đủ 200.000 cả 5 lần. Nguyên nhân: `Wait` đóng pipe khi tiến trình thoát, trong lúc goroutine còn đang đọc. Sửa: `sync.WaitGroup` chờ các goroutine đọc xong **rồi mới** `Wait` (đã chạy: 200.000/200.000). | `[chạy]` |
| 19 | §3.2 `exec.CommandContext` | "tự Kill process nếu ctx hết hạn" | **Chỉ kill tiến trình trực tiếp, không kill con cháu.** `sh -c "sleep 4 & wait"` + `CombinedOutput`, timeout 1 s ⇒ **trả về sau 4.01 s** (pipe vẫn bị `sleep` giữ). Với `cmd.WaitDelay = 300ms` ⇒ **1.30 s**; với `Setpgid: true` + `cmd.Cancel` gửi `SIGKILL` cho cả nhóm (`-pid`) ⇒ **1.00 s**. Dùng `WaitDelay` thì tiến trình cháu **vẫn sống** (đã kiểm: `alive`). `libreoffice` có thể sinh tiến trình con (suy ra, **không chạy được ở đây**). Kiểm tra `ctx.Err() == context.DeadlineExceeded` và lỗi `signal: killed` như bài đã đúng. | `[chạy]` `[đo]` `[chưa chạy]` |
| 20 | §3.3 `syscall.Exec` | PID giữ nguyên | Đã chạy: PID **trước và sau `Exec` giống nhau** (`13209`), mã sau `Exec` không chạy khi thành công. | `[chạy]` |
| 21 | §3.3 "chỉ Unix, không có trên Windows" | Mô tả | Chính xác hơn: hàm `syscall.Exec` **có tồn tại** trên Windows nhưng luôn **trả `EWINDOWS`** (`syscall/exec_windows.go`); có cả bản `plan9`. Chương trình biên dịch được và lỗi lúc chạy. Cơ chế Docker `exec "$@"` và PID 1 nhận signal: chưa kiểm. | `[nguồn]` `[chưa chạy]` |
| 22 | §4.1 `signal.Notify` buffer 1 | Số signal xử lý | Gửi **5 × SIGHUP** liên tiếp tới tiến trình có handler chậm 300 ms: chỉ **1** lần xử lý (rồi `SIGTERM` ⇒ `shutdown terminated`, exit 0). Signal **bị gộp/bỏ** khi kênh đầy — đừng đếm signal; handler phải idempotent ("đọc lại config mới nhất"). | `[chạy]` `[đo]` |
| 23 | §4.1 bảng SIGHUP/SIGKILL | Hành vi mặc định | Không gọi `Notify` ⇒ `SIGHUP` **giết tiến trình** (exit **129**). `Notify(SIGKILL)` **không có tác dụng**: tiến trình vẫn bị giết (exit **137**), không nhận được gì. | `[chạy]` |
| 24 | §4.1 Kubernetes | "SIGTERM, mặc định 30 s rồi SIGKILL" | Khớp tài liệu: kubelet gửi **SIGTERM** tới tiến trình chính của container, grace mặc định **30 giây**, hết hạn gửi **KILL** (kubernetes.io, pod lifecycle). Tên trường `terminationGracePeriodSeconds` không xuất hiện trong đoạn đã đọc. | `[nguồn]` |
| 25 | §4.1 `reloadConfig()` | Reload không restart | Mô hình hợp lý, nhưng đọc lại config trong khi goroutine khác đang đọc là **data race** nếu dùng biến thường — thay con trỏ bằng `atomic.Pointer[Config]`. Chưa chạy `-race` cho ví dụ này. Việc reload cert TLS/đổi log level bằng SIGHUP: chưa kiểm. | `[mô hình]` |
| 26 | §4.2 `NotifyContext` | "đơn giản hơn" | **Thiếu `stop()`.** Không gọi `stop()`: `SIGINT` thứ hai **bị nuốt** — chạy: tiến trình sống sau 2 SIGINT và chỉ thoát (exit 0) sau 4 s dọn dẹp. Gọi `stop()` ngay khi `ctx.Done()`: `SIGINT` thứ hai **giết tiến trình** (exit **130**), đúng kỳ vọng "Ctrl+C lần hai = tắt ngay". | `[chạy]` |
| 27 | §4.3 forward signal | Mẫu | Đã chạy: gửi `SIGTERM` tới cha ⇒ con `sleep 8` nhận và thoát (`child Wait err: signal: terminated`), cha exit 0. **Giới hạn:** `SIGKILL` cha ⇒ con **mồ côi và vẫn sống** (đã kiểm rồi dọn bằng pid). Nên đăng ký `Notify` **trước** `cmd.Start()` để không mất tín hiệu đến trong khoảng giữa (suy ra, không đo). | `[chạy]` `[mô hình]` |
| 28 | Liên kết cuối bài | Bài 7, 9, 18 | Stem đúng (`Bai-7-Context-Cancellation`, `Bai-9-Net-Http-Deep`, `Bai-18-gRPC`). Các câu "Bài 9 đã nói…", "Bài 7 đã dùng NotifyContext" chưa đối chiếu lại với nội dung các bài đó trong lượt này. | `[chưa chạy]` |

## 2. Mẫu dùng ngay

```go
// 1) TCP: idle timeout + trần dòng + thoát Accept khi đóng listener
func serve(ln net.Listener) error {
    for {
        c, err := ln.Accept()
        if err != nil {
            if errors.Is(err, net.ErrClosed) { return nil }
            return err
        }
        go handle(c)
    }
}
func handle(c net.Conn) {
    defer c.Close()
    sc := bufio.NewScanner(c)
    sc.Buffer(make([]byte, 0, 4<<10), 64<<10)
    for {
        c.SetReadDeadline(time.Now().Add(30 * time.Second)) // idle timeout
        if !sc.Scan() { break }
        fmt.Fprintln(c, strings.ToUpper(sc.Text()))
    }
    if err := sc.Err(); err != nil { log.Printf("conn %s: %v", c.RemoteAddr(), err) }
}

// 2) HTTP client: bắt đầu từ DefaultTransport
tr := http.DefaultTransport.(*http.Transport).Clone()
tr.MaxIdleConnsPerHost = 50
client := &http.Client{Transport: tr, Timeout: 10 * time.Second}

// 3) Luôn drain rồi Close
defer func() { io.Copy(io.Discard, resp.Body); resp.Body.Close() }()

// 4) Chạy tiến trình ngoài có timeout thật sự
cmd := exec.CommandContext(ctx, "tool", "--arg", userValue)
cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
cmd.WaitDelay = 2 * time.Second
out, err := cmd.CombinedOutput()

// 5) Tắt êm; Ctrl+C lần hai tắt ngay
ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
defer stop()
<-ctx.Done()
stop()
// ... graceful shutdown (xem Bài 9) ...
```
Mẫu 1 là tổ hợp các phần đã chạy riêng (đặt lại deadline theo tin nhắn **chưa** chạy nguyên khối) ⇒ `[mô hình]`. Mẫu 4: `Setpgid`/`Cancel`/`WaitDelay` đã chạy (hàng 19), `Setpgid` chỉ có ở Unix. Mẫu 2, 3, 5: các thành phần đã chạy riêng.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `Accept` lỗi rồi `continue` | CPU 100% sau khi đóng listener | `errors.Is(err, net.ErrClosed)` ⇒ return |
| `SetDeadline` một lần | kết nối đang dùng bị cắt | `SetReadDeadline` trước mỗi lần đọc |
| `Scanner` không kiểm `Err()` | kết nối đóng im lặng với dòng > 64 KB | `Buffer` + log `Err()` |
| Transport tự dựng | mất HTTP/2, mất proxy env | `DefaultTransport.Clone()` |
| `MaxIdleConnsPerHost` mặc định 2 | 242 kết nối thay vì 50 | đặt gần mức đồng thời |
| `resp.Body.Close()` không drain | kết nối không tái dùng | `io.Copy(io.Discard, …)` trước `Close` |
| Retry POST | gửi trùng | idempotency key |
| `go streamLog` + `Wait` | mất dòng cuối ngẫu nhiên | WaitGroup rồi `Wait` |
| `CommandContext` với tiến trình có con | treo tới khi cháu kết thúc | `WaitDelay` + `Setpgid` |
| Dữ liệu người dùng làm argument | bị hiểu là option | `--` hoặc `./` |
| `NotifyContext` không `stop()` | Ctrl+C lần 2 vô tác dụng | `stop()` ngay khi nhận |
| Đếm signal | thiếu | handler idempotent |

## 4. Lab & đáp án gợi ý
1. TCP echo có idle timeout 3 s, trần dòng 1 KB; thử client im lặng, client gửi dòng 2 KB (đáp án: nhận lỗi/đóng có log).
2. Đo số kết nối khi `MaxIdleConnsPerHost` = 2, 10, 50 với 50 goroutine (dùng `httptest` + `ConnState` như bảng hàng 6).
3. Viết `doWithRetry` kiểm `GetBody`, drain body, tôn trọng `Retry-After` cho 429, và chỉ retry method idempotent.
4. Chạy `sh -c "sleep 4 & wait"` với timeout 1 s ở ba chế độ (mặc định, `WaitDelay`, `Setpgid`) và ghi thời gian.
5. Viết chương trình nhận `SIGHUP` để đọc lại file JSON, bảo vệ bằng `atomic.Pointer`, chạy `go test -race`.
6. Thử `NotifyContext` có và không có `stop()` với hai `kill -INT` (chỉ kill pid do bạn khởi động).

## 5. Tự kiểm tra
- [ ] Vì sao vòng `Accept` + `continue` tiêu tốn CPU khi listener đóng?
- [ ] `SetDeadline(now+30s)` có phải idle timeout không?
- [ ] Vì sao Transport tự dựng làm mất HTTP/2?
- [ ] Vì sao không drain body làm tăng số kết nối?
- [ ] `CommandContext` kill những tiến trình nào? `WaitDelay` làm gì?
- [ ] Nếu không gọi `stop()` thì Ctrl+C lần hai có tắt được chương trình không?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy/đo (Go 1.24.7, Linux, loopback):** deadline tuyệt đối (3 PONG, cắt ở 1.21 s), goroutine/kết nối (1→102), `Scanner` dòng 70 KB, `Accept` spin (627.296 vòng/200 ms) và sửa bằng `net.ErrClosed`, semaphore 2 slot (PONG sau 0.70 s), `MaxIdleConnsPerHost` 2 vs 50 (242 vs 50 kết nối), HTTP/2 với Transport tự dựng, `Client.Timeout` khi đọc body, retry 500-500-200 (235/431 ms), `Clone` với/không `GetBody`, 429 không retry, drain vs không drain (30 vs 1 kết nối), injection qua `sh -c` và argument injection, `ExitError.Stderr`, `Wait` trước khi đọc xong pipe (mất dòng), `CommandContext` với tiến trình cháu (4.01/1.30/1.00 s), `syscall.Exec` giữ PID, signal (gộp 5→1, SIGHUP mặc định exit 129, SIGKILL không bắt được exit 137), `NotifyContext` có/không `stop()`, forward SIGTERM, cha bị SIGKILL để lại con mồ côi.
> **`[nguồn]`:** `DefaultMaxIdleConnsPerHost = 2`, `DefaultTransport` có `ForceAttemptHTTP2`, `syscall.Exec` trên Windows trả `EWINDOWS`, kubernetes.io (SIGTERM, 30 s, KILL). **Chưa chạy:** libreoffice/clamscan/psql, Windows/macOS, proxy qua biến môi trường, `Root`-like hardening của exec, cơ chế chính xác khiến `Clone` + `NewRequest` gửi lại body đủ, `-race` cho reload config, Docker `exec "$@"`, cross-check nội dung Bài 7/9/18.


> **Mục tiêu:** Hoàn thành nốt Nhóm 7. [[Bai-9-Net-Http-Deep|Bài 9]] đã cover HTTP server sâu và [[Bai-7-Context-Cancellation|Bài 7]] đã touch graceful shutdown qua signal — bài này lấp phần còn thiếu: TCP thuần (nhìn xuống tầng dưới HTTP), HTTP Client production-grade (connection pooling, retry), chạy external process (`os/exec`) và xử lý signal đầy đủ hơn (reload config không cần restart — rất quan trọng cho banking service uptime cao).
>
> **Level:** Intermediate → Advanced

---

## 1. TCP Server — Tầng Dưới Cùng Mà HTTP Server Xây Trên Đó

Bài 9 đã nói "1 connection = 1 goroutine" cho HTTP — giờ xem RAW TCP, không có lớp HTTP parser nào ở giữa.

```go
func main() {
    ln, err := net.Listen("tcp", ":9000")
    if err != nil {
        log.Fatal(err)
    }
    defer ln.Close()

    for {
        conn, err := ln.Accept() // block tới khi có client kết nối mới
        if err != nil {
            log.Printf("accept error: %v", err)
            continue
        }
        go handleConn(conn) // ĐÚNG pattern Go — 1 goroutine per connection, không cần thread pool
    }
}

func handleConn(conn net.Conn) {
    defer conn.Close()
    conn.SetDeadline(time.Now().Add(30 * time.Second)) // ⚠ BẮT BUỘC — không có timeout, client treo kết nối = goroutine leak vĩnh viễn

    scanner := bufio.NewScanner(conn)
    for scanner.Scan() {
        line := scanner.Text()
        if line == "PING" {
            fmt.Fprintln(conn, "PONG")
            continue
        }
        fmt.Fprintf(conn, "unknown command: %s\n", line)
    }
}
```

```
┌────────────────────────────────────────────────────────────┐
│              HTTP SERVER (Bài 9)  vs  TCP THUẦN (bài này)     │
│                                                              │
│  net.Listen("tcp",...) ──┐                                   │
│                            │  CẢ HAI ĐỀU DÙNG chung nền tảng   │
│  http.Server ─────────────┤  net.Listener + Accept loop        │
│                            │                                   │
│  Khác biệt: http.Server TỰ ĐỘNG parse HTTP request/response   │
│  (header, method, body...) từ raw bytes trên connection —      │
│  TCP thuần thì BẠN tự định nghĩa protocol (ở trên: mỗi dòng    │
│  text là 1 "lệnh", tự parse bằng bufio.Scanner)                │
└────────────────────────────────────────────────────────────┘
```

⚠ **Vì sao PDMS hiếm khi viết TCP server thuần:** hầu hết giao tiếp nội bộ dùng gRPC (Bài 18, chạy trên HTTP/2) hoặc HTTP/REST vì đã có sẵn tooling (load balancer, observability, service mesh) hiểu HTTP. TCP thuần chỉ đáng viết khi: (1) cần latency cực thấp không chịu nổi HTTP overhead, (2) tích hợp protocol nhị phân có sẵn của hệ thống legacy (core banking dùng custom TCP protocol), hoặc (3) học để hiểu tầng dưới của mọi framework HTTP.

### 1.1 Advanced — Connection pool phía server (giới hạn số connection đồng thời)

```go
func main() {
    ln, _ := net.Listen("tcp", ":9000")
    sem := make(chan struct{}, 1000) // semaphore — tối đa 1000 connection xử lý đồng thời

    for {
        conn, err := ln.Accept()
        if err != nil {
            continue
        }
        sem <- struct{}{} // block nếu đã đủ 1000 — tự nhiên throttle, tránh goroutine bùng nổ
        go func() {
            defer func() { <-sem }()
            handleConn(conn)
        }()
    }
}
```

---

## 2. Advanced HTTP Client — Connection Pooling & Retry

Bài 9 chỉ nhắc ngắn "http.Client cần Timeout" — giờ đi sâu vào cấu hình production thật.

```go
var httpClient = &http.Client{
    Timeout: 10 * time.Second, // timeout TOÀN BỘ request (connect + write + read)
    Transport: &http.Transport{
        MaxIdleConns:        100, // tổng số idle connection giữ lại (tái sử dụng, tránh TCP handshake lại)
        MaxIdleConnsPerHost: 10,  // idle connection tối đa CHO MỖI host — quan trọng khi gọi nhiều host khác nhau
        IdleConnTimeout:     90 * time.Second,
        DialContext: (&net.Dialer{
            Timeout:   5 * time.Second, // timeout riêng cho bước TCP connect
            KeepAlive: 30 * time.Second,
        }).DialContext,
        TLSHandshakeTimeout: 5 * time.Second,
    },
}
```

```
┌────────────────────────────────────────────────────────────┐
│  KHÔNG CẤU HÌNH Transport (dùng http.DefaultTransport)        │
│  → vẫn CÓ pooling mặc định, nhưng MaxIdleConnsPerHost mặc     │
│  định CHỈ LÀ 2 — service gọi 1 host với concurrency cao (vd    │
│  gọi core banking API từ 50 goroutine cùng lúc) sẽ liên tục     │
│  mở/đóng TCP connection mới thay vì tái sử dụng → tốn latency   │
│  TCP handshake + TLS handshake lặp lại không cần thiết          │
└────────────────────────────────────────────────────────────┘
```

### 2.1 Advanced — Retry với exponential backoff (KHÔNG tự viết loop retry ngây thơ)

```go
func doWithRetry(ctx context.Context, req *http.Request, maxAttempts int) (*http.Response, error) {
    var lastErr error
    for attempt := 0; attempt < maxAttempts; attempt++ {
        if attempt > 0 {
            backoff := time.Duration(math.Pow(2, float64(attempt))) * 100 * time.Millisecond
            jitter := time.Duration(rand.IntN(50)) * time.Millisecond // jitter tránh "thundering herd" nếu nhiều client retry cùng lúc
            select {
            case <-time.After(backoff + jitter):
            case <-ctx.Done():
                return nil, ctx.Err()
            }
        }

        resp, err := httpClient.Do(req.Clone(ctx)) // Clone — body đã đọc 1 lần không thể gửi lại nguyên request cũ
        if err == nil && resp.StatusCode < 500 {
            return resp, nil // thành công HOẶC lỗi 4xx (client error — KHÔNG retry, retry cũng sẽ fail y hệt)
        }
        if err != nil {
            lastErr = err
        } else {
            lastErr = fmt.Errorf("server error: %d", resp.StatusCode)
            resp.Body.Close()
        }
    }
    return nil, fmt.Errorf("failed after %d attempts: %w", maxAttempts, lastErr)
}
```

⚠ **Trap kinh điển: chỉ retry lỗi 5xx/network error, KHÔNG BAO GIỜ retry 4xx.** Lỗi 400 (bad request)/401 (unauthorized)/404 (not found) sẽ **fail y hệt** ở lần retry tiếp theo — retry vô ích, chỉ tốn thời gian và có thể vi phạm rate limit của API bên thứ 3. Chỉ 5xx (server error, có thể tạm thời) và network-level error (timeout, connection refused) đáng để retry.

---

## 3. Process Spawning — `os/exec` (Fork+Exec, Cha Vẫn Sống)

"Spawning" = chạy 1 process con, cha **tiếp tục tồn tại**, đợi con xong (hoặc không đợi).

```go
// Chạy đơn giản, lấy output
out, err := exec.Command("pdftoppm", "-png", "document.pdf", "thumbnail").Output()

// CombinedOutput — gộp cả stdout + stderr (hữu ích khi debug external tool lỗi)
out, err = exec.Command("clamscan", "--no-summary", "uploaded-file.pdf").CombinedOutput()
```

### 3.1 Advanced #1 — Streaming stdout của long-running external process

```go
// Ví dụ PDMS: gọi tool convert document sang PDF/A (archival format) —
// tool có thể chạy vài giây, muốn stream log ra thay vì đợi xong mới có output
cmd := exec.Command("libreoffice", "--headless", "--convert-to", "pdf", "input.docx")

stdout, _ := cmd.StdoutPipe()
stderr, _ := cmd.StderrPipe()

if err := cmd.Start(); err != nil { // Start() KHÔNG block — khác Run()
    return err
}

go streamLog("stdout", stdout)
go streamLog("stderr", stderr)

if err := cmd.Wait(); err != nil { // Wait() block tới khi process con kết thúc
    return fmt.Errorf("conversion failed: %w", err)
}

func streamLog(prefix string, r io.Reader) {
    scanner := bufio.NewScanner(r)
    for scanner.Scan() {
        log.Printf("[%s] %s", prefix, scanner.Text())
    }
}
```

### 3.2 Advanced #2 — Context timeout cho external process (tránh treo vĩnh viễn)

```go
func convertWithTimeout(ctx context.Context, input, output string) error {
    ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
    defer cancel()

    cmd := exec.CommandContext(ctx, "libreoffice", "--headless", "--convert-to", "pdf", input) // tự động Kill process nếu ctx hết hạn/cancel
    if err := cmd.Run(); err != nil {
        if ctx.Err() == context.DeadlineExceeded {
            return fmt.Errorf("conversion timed out after 30s: %w", err)
        }
        return fmt.Errorf("conversion failed: %w", err)
    }
    return nil
}
```

⚠ **Trap bảo mật — command injection:** **KHÔNG BAO GIỜ** build command bằng string concat rồi chạy qua shell nếu argument đến từ user input.

```go
// ❌ NGUY HIỂM nếu filename từ user input chứa "; rm -rf /"
exec.Command("sh", "-c", "convert "+filename+" output.png") // command injection!

// ✅ AN TOÀN — exec.Command tự tách argument, KHÔNG đi qua shell interpreter
exec.Command("convert", filename, "output.png") // filename dù chứa ký tự đặc biệt cũng chỉ là 1 ARGUMENT, không bị shell diễn giải
```

### 3.3 Exec'ing Processes — `syscall.Exec` (Thay Thế Hoàn Toàn Process Hiện Tại, KHÔNG Fork)

Khác hẳn "spawning" — `syscall.Exec` **thay thế process hiện tại bằng process mới** (cùng PID, memory cũ bị discard hoàn toàn), process gọi **không bao giờ return** nếu thành công (chỉ return khi có lỗi).

```go
import "syscall"

func execReplace() error {
    binary, err := exec.LookPath("psql")
    if err != nil {
        return err
    }
    args := []string{"psql", "-h", "localhost", "-U", "pdms"}
    env := os.Environ() // kế thừa toàn bộ env hiện tại

    // Nếu thành công, dòng code SAU DÒNG NÀY KHÔNG BAO GIỜ CHẠY —
    // process hiện tại đã bị THAY THẾ hoàn toàn bởi "psql"
    return syscall.Exec(binary, args, env)
}
```

```
┌────────────────────────────────────────────────────────────┐
│  exec.Command (Spawning)        │  syscall.Exec (Exec'ing)   │
├──────────────────────────────────┼──────────────────────────────┤
│  FORK process con MỚI, PID khác  │  THAY THẾ process HIỆN TẠI,  │
│  Process cha VẪN SỐNG, tiếp tục  │  CÙNG PID, memory cũ bị xoá   │
│  chạy code sau khi con xong       │  Code SAU lệnh Exec KHÔNG BAO │
│                                    │  GIỜ CHẠY (nếu Exec thành công)│
│  Dùng cho: hầu hết trường hợp —  │  Dùng cho: process supervisor/ │
│  gọi tool, đợi kết quả, xử lý     │  wrapper script (docker        │
│  tiếp                              │  entrypoint pattern: wrapper    │
│                                    │  setup xong rồi "exec" vào     │
│                                    │  process thật, để process thật │
│                                    │  nhận trực tiếp PID 1 và signal │
│                                    │  từ container runtime)          │
└──────────────────────────────────┴──────────────────────────────┘
```

⚠ `syscall.Exec` chỉ hoạt động trên **Unix** (Linux/Mac) — không có trên Windows (khác biệt platform cần lưu ý nếu code chạy đa nền tảng). Đây cũng chính xác là cơ chế `exec` trong Docker `ENTRYPOINT` script (`exec "$@"` ở cuối shell script) — để process thật nhận tín hiệu (mục 4) trực tiếp từ container runtime thay vì bị chặn bởi shell wrapper.

---

## 4. Signals — Sâu Hơn Graceful Shutdown Đã Nói Ở Bài 7

### 4.1 `signal.Notify` — Nhận NHIỀU loại signal, xử lý KHÁC NHAU

```go
sigCh := make(chan os.Signal, 1) // buffer size 1 — signal.Notify không block nếu chưa ai đọc
signal.Notify(sigCh, syscall.SIGHUP, syscall.SIGTERM, syscall.SIGINT)

for sig := range sigCh {
    switch sig {
    case syscall.SIGHUP:
        log.Println("SIGHUP received — reloading config, KHÔNG restart service")
        reloadConfig() // đọc lại config file mà KHÔNG cần restart, không mất connection đang xử lý
    case syscall.SIGTERM, syscall.SIGINT:
        log.Println("shutdown signal received")
        gracefulShutdown()
        return
    }
}
```

```
┌────────────────────────────────────────────────────────────┐
│  SIGHUP   →  truyền thống nghĩa "terminal đóng" — nhiều       │
│              service daemon "tái định nghĩa" thành "reload    │
│              config" (nginx, nhiều Go service làm vậy)          │
│  SIGTERM  →  yêu cầu dừng "lịch sự" — Kubernetes gửi tín hiệu  │
│              này trước khi SIGKILL (mặc định sau 30s grace     │
│              period nếu process chưa tự thoát)                 │
│  SIGINT   →  Ctrl+C từ terminal — hữu ích khi dev local          │
│  SIGKILL  →  KHÔNG THỂ bắt/xử lý — OS kill ngay lập tức,        │
│              không có cách nào chạy cleanup code trước khi chết  │
└────────────────────────────────────────────────────────────┘
```

⚠ **Ứng dụng thực tế cho PDMS:** đổi log level, refresh feature flag, hoặc reload TLS certificate (cert rotation) **không cần restart pod** — chỉ cần gửi `SIGHUP` (`kill -HUP <pid>`), tránh downtime/connection drop mà 1 lần restart pod thông thường gây ra. Đây là kỹ thuật vận hành thực sự dùng trong production banking service muốn giữ uptime cao.

### 4.2 `signal.NotifyContext` (Go 1.16+, đã dùng ở Bài 7) vs `signal.Notify` thô

```
┌────────────────────────────────────────────────────────────┐
│  signal.Notify(ch, ...)      │  signal.NotifyContext(...)     │
├──────────────────────────────┼──────────────────────────────────┤
│  Nhận channel thô, TỰ viết   │  Trả về context.Context — tích  │
│  switch/case xử lý từng loại │  hợp thẳng với ctx.Done() đã     │
│  signal                       │  dùng khắp nơi (Bài 7)            │
│  Linh hoạt hơn khi cần xử lý  │  Đơn giản hơn khi CHỈ CẦN biết   │
│  KHÁC NHAU cho từng loại      │  "có tín hiệu dừng" (không cần   │
│  signal (như SIGHUP ở trên)   │  phân biệt SIGTERM vs SIGINT)      │
└──────────────────────────────┴──────────────────────────────────┘
```

### 4.3 Advanced — Forward signal xuống child process (process supervisor pattern)

```go
// Khi Go service chạy 1 external process con dài hạn (không phải spawn-đợi-xong
// như mục 3), cần forward signal nhận được xuống con để con cũng graceful shutdown
cmd := exec.Command("some-long-running-worker")
cmd.Start()

sigCh := make(chan os.Signal, 1)
signal.Notify(sigCh, syscall.SIGTERM)

go func() {
    <-sigCh
    cmd.Process.Signal(syscall.SIGTERM) // forward CHÍNH signal đó xuống process con
}()

cmd.Wait()
```

---

## 5. Tổng kết Bài 44 — Hoàn Thành Nhóm 7

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ TCP server = net.Listen + Accept loop + goroutine/conn — │
│     HTTP server (Bài 9) xây TRÊN nền này, thêm lớp parse HTTP│
│  ✅ conn.SetDeadline BẮT BUỘC cho raw TCP — không có timeout  │
│     mặc định như http.Server                                  │
│  ✅ http.Transport cấu hình MaxIdleConnsPerHost — mặc định    │
│     chỉ 2, quá thấp cho service gọi 1 host với concurrency cao │
│  ✅ Retry CHỈ cho 5xx/network error, KHÔNG BAO GIỜ retry 4xx — │
│     kèm exponential backoff + jitter                            │
│  ✅ exec.Command = spawn process con, cha vẫn sống; dùng        │
│     CommandContext để tự Kill khi timeout; KHÔNG BAO GIỜ build   │
│     command qua string concat + shell (command injection)        │
│  ✅ syscall.Exec = THAY THẾ process hiện tại, không return nếu   │
│     thành công — dùng cho process supervisor/wrapper pattern      │
│  ✅ signal.Notify xử lý được NHIỀU loại signal khác nhau         │
│     (SIGHUP = reload config không restart); SIGKILL KHÔNG thể     │
│     bắt được                                                       │
└─────────────────────────────────────────────────────────┘
```

**Hoàn thành toàn bộ 7 nhóm từ gobyexample.com gap-check ban đầu, cộng thêm Bài 36 (Scheduler, bonus).**

**Liên quan trong vault:** [[Bai-7-Context-Cancellation|Bài 7]] (graceful shutdown, NotifyContext) · [[Bai-9-Net-Http-Deep|Bài 9]] (HTTP server xây trên net.Listener) · [[Bai-18-gRPC|Bài 18]] (tại sao PDMS ít viết TCP thuần)

---

**Bài tập:**
1. Viết TCP server + client đơn giản dùng protocol text-based tự định nghĩa (vd: `GET <key>`, `SET <key> <value>`) — thêm connection limit bằng semaphore (mục 1.1)
2. Viết `doWithRetry` đầy đủ, test với mock server trả lần lượt: 500, 500, 200 — verify đúng 3 lần gọi và backoff tăng dần
3. Viết wrapper gọi `libreoffice --convert-to pdf` với `CommandContext` timeout 10s, test với 1 file cố tình gây treo (hoặc `sleep` giả lập) verify process bị Kill đúng hạn
4. Viết service nhận `SIGHUP` để reload 1 file config JSON runtime (không cần restart), test bằng cách sửa file rồi `kill -HUP <pid>`, verify service dùng giá trị mới ngay

---
*Tags: #go #tcp #http-client #os-exec #signals #process #zero-to-hero*


> [!warning] Đính chính block depth-pass (22/12/2026)
> Dòng cuối của "Tóm tắt kiểm chứng" có cụm "`Root`-like hardening của exec" — cụm này **không có nội dung kiểm chứng nào đằng sau** (không liên quan `os.Root`, và tôi không thử gì như vậy). Hãy bỏ qua. Danh sách thực sự **chưa chạy** gồm: libreoffice/clamscan/psql, Windows/macOS, proxy qua biến môi trường, cơ chế chính xác khiến `Clone` + `NewRequest` gửi lại đủ body, `-race` cho reload config, Docker `exec "$@"`, đối chiếu nội dung Bài 7/9/18.
