---
type: course
domain: languages/rust
status: active
created: 2026-08-25
updated: 2026-08-25
tags: []
---

# Bài 57 (Dự án 1): CLI Log Parser — Capstone Stage 1 (Core Language)

> [!info] Phiên bản kiểm chứng — 22/12/2026
> Dự án được dựng lại đầy đủ từ code trong bài và chạy trên rustc 1.97.0 (Edition 2024): clap **4.6.10**, thiserror **2.0.21**, serde_json **1.0.157**, assert_cmd **2.2.2**, predicates 3.1.4. Baseline hiện hành của series là Rust 1.100.1 → [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]. Nội dung gốc được **giữ nguyên**.

> [!tip] Nhãn
> `[chạy]` đã chạy thật · `[nguồn]` lấy từ crate/`cargo search` · `[mô hình]` suy luận · `[chưa chạy]` chưa kiểm chứng.

## Đính chính (Wave 5 — patch, không viết lại)

| # | Vị trí | Nội dung gốc | Đính chính / kết quả kiểm chứng | Nhãn |
|---|--------|--------------|----------------------------------|------|
| 1 | §3 `parse_line` — pattern `[ip, _, _, _, _, _, path, status_str, ..]` | Parse dòng Apache/Nginx | **Lỗi logic, không parse được dòng Apache/Nginx chuẩn.** Với `127.0.0.1 - - [10/Oct/2000:13:55:36 -0700] "GET /apache_pb.gif HTTP/1.0" 200 2326`, `split_whitespace()` cho các token: `ip, -, -, [date, -0700], "GET, /path, HTTP/1.0", 200, 2326`. Vì chuỗi request `"GET /path HTTP/1.0"` tách thành **3** token, `status` nằm ở chỉ số **8**, còn pattern của bài lấy chỉ số 7 = `HTTP/1.0"` → `parse::<u16>()` lỗi → trả `ParseError` ở mọi dòng. Đã chạy: bản của bài → `Err("dòng log không đúng định dạng tại line 1: …")`. Bản sửa: `[ip, _, _, _, _, _method, path, _proto, status_str, ..]` → `status=200, path=/apache_pb.gif, ip=127.0.0.1` (unit test pass). Cách bền hơn: parse theo dấu `"` hoặc dùng regex thay vì đếm token. | `[chạy]` |
| 2 | §3 `top_ips` — "sort theo count giảm dần" | `v.sort_by(\|a, b\| b.1.cmp(&a.1))` | **Kết quả không xác định khi hòa:** `HashMap` dùng `RandomState` nên thứ tự các IP có cùng count thay đổi giữa các lần chạy. Chạy 5 lần cùng input (`a,b,a,b,c`) trong một process test cho `["b","a","c"]` ở hai lần và `["a","b","c"]` ở ba lần. Sửa: `v.sort_by(\|a, b\| b.1.cmp(&a.1).then_with(\|\| a.0.cmp(&b.0)))`. | `[chạy]` |
| 3 | §1 "`--help` được sinh tự động từ chính doc comment" | Claim | Đúng về cơ chế, nhưng code mẫu **không có doc comment** nên `logcheck --help` liệt kê subcommand `count`, `top-ip`, `errors` **không kèm mô tả** (dòng `about` của `#[command]` chỉ áp dụng cho lệnh gốc). Thêm `/// …` lên mỗi variant/field để có mô tả. | `[chạy]` |
| 4 | §1 `format: String` | `--format text\|json` | Giá trị bất kỳ khác `"json"` (ví dụ `xml`) **âm thầm rơi vào nhánh text** (đã chạy: `--format xml` in dạng text, không báo lỗi). Nên dùng `#[derive(clap::ValueEnum)] enum Format { Text, Json }` để clap validate. | `[chạy]` |
| 5 | §1 clap derive | Hành vi CLI | Đã chạy thật: `count --status 500` → `3`; `count` (không status) → `5`; `top-ip --limit 2` in 2 dòng; `errors --format json` ra mảng JSON hợp lệ (field `line, ip, status, path`); `--status abc` → clap in `error: invalid value 'abc' for '--status <STATUS>': invalid digit found in string`. | `[chạy]` |
| 6 | §2 Typed Error — "chỉ ở `main()` mới convert sang exit code" | Nguyên tắc | Đã chạy: file không tồn tại → stderr `lỗi: không đọc được file 'nope.log': No such file or directory (os error 2)`, exit code **1**; dòng rác → `lỗi: dòng log không đúng định dạng tại line 1: junk line`, exit **1**. `#[from] serde_json::Error` + `?` hoạt động (nhánh `--format json`). Lưu ý: `ParseError` chứa cả nội dung dòng, có thể lộ dữ liệu nhạy cảm vào log/stderr — cân nhắc cắt ngắn. | `[chạy]` |
| 7 | §5 Integration test với `assert_cmd` | `Command::cargo_bin("logcheck")` | Với assert_cmd **2.2.2** đoạn mã trong bài compile **không có warning** và test pass (`count --status 500` in `3`; fixture 5 dòng có 3 dòng 500). Fixture `tests/fixtures/sample.log` bài không cung cấp — cần tự tạo. Lưu ý test dùng `contains("3")`: chuỗi như `13` cũng khớp, nên nên so sánh chính xác (`stdout("3\n")`). | `[chạy]` |
| 8 | Sơ đồ file `main.rs / lib.rs / parser.rs / error.rs / commands.rs` | Cấu trúc đề xuất | Bản kiểm chứng đặt gọn trong `lib.rs` + `main.rs`; chưa tách `parser.rs/error.rs/commands.rs`. Hàm `run_count/run_top_ip/run_errors` **không được định nghĩa** trong bài — tôi tự viết để chạy. | `[chạy]` |
| 9 | "Mở rộng: `notify` crate để tail file" | Gợi ý | `notify` hiện là **9.0.1** theo `cargo search`; chưa dùng thử, và khác với `tail -f` ở chỗ cần xử lý rotate/truncate. | `[nguồn]` · `[chưa chạy]` |
| 10 | Tham chiếu "Bài 3c / Bài 8 / Bài 15b / Bài 3b / Bài 4b" | Liên hệ bài | Chưa đối chiếu từng số bài với nội dung thực tế. | `[chưa chạy]` |
| 11 | Frontmatter của bài | `tags: []` | Bài này thiếu tag; khi đồng bộ meta ở bước cuối sẽ cân nhắc bổ sung `rust`, `capstone`. | `[chưa chạy]` |

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (rustc 1.97.0):** biên dịch toàn bộ dự án `logcheck` (lib + bin); 4 unit test; 1 integration test `assert_cmd`; chạy tay 3 subcommand, JSON, lỗi exit code, `--help`, `--status abc`.
> **Phát hiện chính:** `parse_line` của bài sai chỉ số `status` trên dòng Apache chuẩn; `top_ips` không ổn định khi hòa; `--format` không được validate.
> **Không chạy:** `notify`/tail, regex parser, log Nginx dạng JSON, file log lớn (hiệu năng).


Đây là dự án tổng hợp đầu tiên, chốt lại toàn bộ Stage 1 (Bài 1-4c, 7, 23, 23b): Cargo, pattern matching, struct/enum, Option/Result, collections, iterator/closure, và giờ thêm 1 mảnh mới — **CLI argument parsing** với `clap`, thứ chưa bài nào trong series chạm tới.

## Mục tiêu

Xây một CLI tool `logcheck` phân tích log file (dạng Apache/Nginx access log hoặc JSON log tự định nghĩa), hỗ trợ nhiều subcommand, trả lỗi kiểu (typed error, không phải `String` chung chung), và xuất kết quả dạng JSON để pipe sang tool khác.

```bash
logcheck count --file access.log --status 500          # đếm số dòng có status 500
logcheck top-ip --file access.log --limit 10            # top 10 IP truy cập nhiều nhất
logcheck errors --file access.log --format json         # xuất tất cả lỗi dạng JSON
```

## 1. CLI Argument Parsing với `clap` (derive API)

```rust
// Cargo.toml: clap = { version = "4", features = ["derive"] }
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "logcheck", version, about = "Phân tích access log")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Count {
        #[arg(long)]
        file: String,
        #[arg(long)]
        status: Option<u16>,
    },
    TopIp {
        #[arg(long)]
        file: String,
        #[arg(long, default_value_t = 10)]
        limit: usize,
    },
    Errors {
        #[arg(long)]
        file: String,
        #[arg(long, default_value = "text")]
        format: String,
    },
}

fn main() {
    let cli = Cli::parse(); // clap tự generate --help, validate, báo lỗi usage — không cần tự viết
    match cli.command {
        Commands::Count { file, status } => run_count(&file, status),
        Commands::TopIp { file, limit } => run_top_ip(&file, limit),
        Commands::Errors { file, format } => run_errors(&file, &format),
    }
}
```

So với Java: `clap` derive tương đương Picocli với annotation `@Command`/`@Option` — nhưng compile-time, không reflection, và `--help` được sinh tự động từ chính doc comment.

## 2. Typed Error — dùng lại Bài 3c (`From`) + Bài 8 (`thiserror`)

```rust
use thiserror::Error;

#[derive(Debug, Error)]
enum LogCheckError {
    #[error("không đọc được file '{path}': {source}")]
    FileRead { path: String, #[source] source: std::io::Error },

    #[error("dòng log không đúng định dạng tại line {line}: {content}")]
    ParseError { line: usize, content: String },

    #[error("lỗi serialize JSON: {0}")]
    Json(#[from] serde_json::Error), // tự động From<serde_json::Error> — liên hệ Bài 3c
}

fn read_log(path: &str) -> Result<String, LogCheckError> {
    std::fs::read_to_string(path)
        .map_err(|e| LogCheckError::FileRead { path: path.to_string(), source: e })
}
```

**Nguyên tắc:** hàm nội bộ (`read_log`, `parse_line`) trả `Result<T, LogCheckError>` cụ thể; chỉ ở `main()` mới convert sang exit code + message cho user — không dùng `unwrap()`/`expect()` ở tầng xử lý logic (chỉ chấp nhận ở test hoặc script một lần dùng).

## 3. Parse dòng log bằng Pattern Matching + Collections (Bài 3b, 4b)

```rust
struct LogEntry {
    ip: String,
    status: u16,
    path: String,
}

fn parse_line(line: &str, line_no: usize) -> Result<LogEntry, LogCheckError> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    match parts.as_slice() {
        [ip, _, _, _, _, _, path, status_str, ..] => {
            let status = status_str.parse::<u16>()
                .map_err(|_| LogCheckError::ParseError { line: line_no, content: line.to_string() })?;
            Ok(LogEntry { ip: ip.to_string(), status, path: path.to_string() })
        }
        _ => Err(LogCheckError::ParseError { line: line_no, content: line.to_string() }),
    }
}

fn top_ips(entries: &[LogEntry], limit: usize) -> Vec<(String, usize)> {
    use std::collections::HashMap;
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for e in entries {
        *counts.entry(&e.ip).or_insert(0) += 1; // Entry API — Bài 4b
    }
    let mut v: Vec<(String, usize)> = counts.into_iter().map(|(k, c)| (k.to_string(), c)).collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v.truncate(limit);
    v
}
```

## 4. JSON Output với `serde`

```rust
use serde::Serialize;

#[derive(Serialize)]
struct ErrorReport {
    line: usize,
    ip: String,
    status: u16,
    path: String,
}

fn print_json(reports: &[ErrorReport]) -> Result<(), LogCheckError> {
    let json = serde_json::to_string_pretty(reports)?; // ? tự convert nhờ #[from] ở trên
    println!("{json}");
    Ok(())
}
```

## 5. Kiến trúc & Test

```
src/
  main.rs      <- chỉ parse CLI args + gọi lib, KHÔNG chứa logic
  lib.rs       <- re-export public API
  parser.rs    <- parse_line, đơn vị test dễ nhất vì pure function
  error.rs     <- LogCheckError
  commands.rs  <- run_count, run_top_ip, run_errors
tests/
  cli_integration.rs  <- gọi binary thật qua assert_cmd, kiểm tra exit code + stdout
```

```rust
// tests/cli_integration.rs — integration test cho CLI thật (Bài 15b)
use assert_cmd::Command;

#[test]
fn count_status_500() {
    Command::cargo_bin("logcheck").unwrap()
        .args(["count", "--file", "tests/fixtures/sample.log", "--status", "500"])
        .assert()
        .success()
        .stdout(predicates::str::contains("3")); // giả sử fixture có 3 dòng 500
}
```

## Checklist hoàn thành

- [ ] 3 subcommand hoạt động đúng qua `clap`
- [ ] Toàn bộ lỗi đi qua `LogCheckError` (thiserror), không có `unwrap()` ngoài test
- [ ] `parse_line` có unit test cho cả input hợp lệ và input rác (Bài 3b: pattern matching trên slice)
- [ ] Output JSON hợp lệ, parse lại được bằng `serde_json::from_str`
- [ ] Có ít nhất 1 integration test dùng `assert_cmd` gọi binary thật

---
**Mở rộng (tùy chọn):** thêm subcommand `watch --file access.log` dùng `notify` crate để tail file real-time — bước đệm tự nhiên sang Stage 4 (async/Tokio) vì tail file liên tục là bài toán I/O-bound kinh điển.
