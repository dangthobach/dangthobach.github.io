---
type: course
domain: languages/go
status: active
created: 2026-08-22
updated: 2026-08-22
tags: []
---

# Bài 43: CLI Arguments, Flags, Subcommands & Environment Variables

> [!info] Phiên bản kiểm chứng — 22/12/2026 (depth-pass)
> Go hiện hành **1.27.5**. `[chạy]`/`[đo]` = Go **1.24.7**, Linux. Viper/cobra/12-factor chỉ đối chiếu tài liệu (`[nguồn]`), **chưa tải được** module để chạy (`[chưa chạy]`). Nội dung gốc giữ nguyên bên dưới. Nhãn: `[chạy]` · `[đo]` · `[nguồn]` · `[mô hình]` · `[chưa chạy]`.

## 0. Mục tiêu (cho người mới)
Sau bài này bạn viết được CLI có flag, subcommand và đọc cấu hình từ biến môi trường **mà không bị 5 cái bẫy phổ biến nhất** (flag sau positional, `--flag false`, env rỗng, secret trong `ps`, gọi `flag.String` hai lần). **Cần biết trước:** [[Go-Zero-To-Hero/Bai-4-Error-Defer-Panic|Bài 4]] (`os.Exit` và defer), [[Go-Zero-To-Hero/Bai-38-Strings-Fmt-Templates-Regex|Bài 38]] (mask secret).

```mermaid
flowchart LR
  A[os.Args] --> B{flag.Parse}
  B -->|dừng ở tham số đầu tiên không phải flag| C[flag.Args = positional]
  D[Env: LookupEnv] --> E[resolve: flag > env > default]
  B --> E
  E --> F[Config đã validate]
  F -->|thiếu/rỗng| G[log.Fatalf exit 1]
```
**Mẹo nhớ:** *Flag đứng TRƯỚC positional. Bool dùng `--x` hoặc `--x=false`, không bao giờ `--x false`. Env "set nhưng rỗng" vẫn qua `LookupEnv`.*

## 1. Đính chính cho nội dung gốc

| # | Mục | Nội dung gốc | Đính chính / kiểm chứng | Nhãn |
|---|-----|--------------|-------------------------|------|
| 1 | §1 `os.Args` | Ví dụ in `["main", "create", …]` | `os.Args[0]` là **đường dẫn như lúc gọi**: với `go run` là `/tmp/go-buildXXXX/b001/exe/t`, với binary đã build là `./t`. Chưa bao giờ là chữ `main`. Phần còn lại đúng (`len = 4` với 3 tham số). Câu so sánh C#/Python trong bài là nhận xét ngoài, chưa kiểm. | `[chạy]` |
| 2 | §2 `flag` cơ bản | Cú pháp | Chạy được cả `--name=x`, `-name x`, `--name x` (flag không phải bool). Trước `flag.Parse()` deref con trỏ ra **giá trị mặc định** (`""`), sau Parse mới có giá trị thật ⇒ mô tả trong bài đúng. | `[chạy]` |
| 3 | §2 (thiếu — **bẫy số 1**) | Parse dừng ở đâu | **Parse dừng ở tham số đầu tiên không phải flag**; mọi thứ sau đó là positional, dù trông như flag. Chạy: `flag create --name=n` ⇒ `name=""`, `Args=["create" "--name=n"]`. Đây là lý do mô hình `tool <lệnh> --flag` phải dùng FlagSet riêng (§3 của bài làm đúng) và flag toàn cục phải đứng **trước** tên lệnh. `--` kết thúc flag: `--name=a -- --notaflag` ⇒ `Args=["--notaflag"]`. | `[chạy]` |
| 4 | §2 (thiếu — **bẫy số 2**) | Flag kiểu bool | `--dry-run false` **không** đặt `false`: nó đặt `dry-run=true` rồi `false` thành positional, và vì Parse dừng nên `--name=n` phía sau **cũng bị bỏ qua** (chạy: `dry=true, name="", Args=["false","--name=n"]`). Dùng `--dry-run=false`. | `[chạy]` |
| 5 | §2 lỗi parse | `flag.Usage()`/exit | `--timeout=abc` ⇒ `invalid value "abc" for flag -timeout: parse error`, exit **2**; flag lạ `-abc` ⇒ `flag provided but not defined: -abc`, exit 2. `-h`/`--help` ⇒ in usage **ra stderr** (stdout 0 byte) và exit **0**. Tự gọi `flag.Usage()` rồi `os.Exit(1)` như bài (thiếu `--name`) là thói quen hợp lý nhưng khác mã thoát chuẩn của lỗi cú pháp (2). | `[chạy]` |
| 6 | §3 FlagSet | "`ExitOnError` tự `os.Exit(2)` khi parse lỗi" | Đúng với lỗi thật (exit 2, đã chạy) nhưng **`-h` thì exit 0**. Với `flag.ContinueOnError`, `Parse` **trả về `error`** (ví dụ `invalid value "x" for flag -n: parse error`) và vẫn in usage — hợp cho test và cho thư viện (không gọi `os.Exit` bất ngờ). | `[chạy]` |
| 7 | §3 subcommand | `default: fmt.Printf("unknown command…"); os.Exit(1)` | Chạy được. Quy ước thường dùng là in thông báo lỗi ra **stderr** và thoát **2**; bài in ra stdout với exit 1. Chỉ là quy ước, không phải lỗi. | `[mô hình]` |
| 8 | §3 | Chỉ có `flag.String/Int/Bool/Duration` | Bổ sung (đã chạy): `flag.Func("tag", …, fn)` gọi `fn` **mỗi lần** flag xuất hiện (`--tag a --tag b` ⇒ `[a b]`); `flag.BoolFunc` (Go 1.21+) được gọi với `"true"`; `flag.TextVar` (1.19+) biên dịch được. Dùng `Func` cho flag lặp lại. | `[chạy]` |
| 9 | §3 cobra | Ví dụ `Run` + `rootCmd.Execute()` | Theo user guide: `Run` không trả lỗi, `RunE` trả `error` và lỗi đi ra từ `Execute`; wrapper mẫu ở `cmd/root.go` in lỗi ra stderr và `os.Exit(1)`. Ví dụ trong bài bỏ qua `error` của `Execute()` nên **mã thoát luôn 0 khi lệnh lỗi** nếu bạn không xử lý. Cobra có sinh shell completion cho bash/zsh/fish/PowerShell. Phiên bản hiện tại của cobra: không có trên trang đã đọc. | `[nguồn]` · `[chưa chạy]` |
| 10 | §4 `Getenv` vs `LookupEnv` | Bảng so sánh | Đúng, đã chạy: `Getenv` unset=`""`, set rỗng=`""`; `LookupEnv` unset=`("",false)`, set rỗng=`("",true)`. | `[chạy]` |
| 11 | §4 bảng: "Dùng `LookupEnv` khi cần validate… **kể cả set rỗng cũng là lỗi**" | Cách kiểm | **Mâu thuẫn với mã §4.1.** `LookupEnv` cho `ok=true` khi biến set rỗng ⇒ để coi "rỗng là lỗi" bạn **phải tự kiểm `v == ""`**. Mã `mustLoadConfig()` của bài chỉ dùng `ok`: đã chạy với `JWT_SECRET=""` và `KAFKA_BROKERS=""` ⇒ `missing=[]` (**qua validate**) — chính là tình huống "JWT_SECRET rỗng → token verify luôn fail" mà bài nói muốn tránh. Sửa: `if v, ok := os.LookupEnv(k); !ok \|\| v == ""`. | `[chạy]` |
| 12 | §4.1 `KafkaBrokers` | `strings.Split(os.Getenv(…), ",")` | `Split("", ",")` = `[""]` (**độ dài 1**, một broker rỗng); `Split("a, b,c", ",")` = `["a" " b" "c"]` giữ khoảng trắng. Dùng `strings.FieldsFunc` hoặc `TrimSpace` từng phần tử (đã chạy: `["a" "b" "c"]`). | `[chạy]` |
| 13 | §4.1 `getEnvOrDefault` | Dùng `LookupEnv` | `PORT=""` ⇒ trả `""` (đã chạy: `ok=true`, **default không được áp dụng**). Nếu muốn "rỗng = dùng default", kiểm `v != ""`. Chọn một hành vi và ghi rõ. | `[chạy]` |
| 14 | §4.2 `resolvePort` | Flag > Env > Default | Thứ tự đã chạy đúng: không gì ⇒ `8080`; `PORT=9000` ⇒ `9000`; `PORT=9000 --port=7000` ⇒ `7000`; `PORT=` (rỗng) ⇒ `""` (trùng hàng 13). **Nhưng** hàm gọi `flag.String("port",…)` **bên trong** nên gọi lần 2 ⇒ **panic `flag redefined: port`** (đã chạy). Khai báo flag một lần (biến package hoặc `main`). | `[chạy]` |
| 15 | §4.2 "chuẩn 12-factor… Viper làm y hệt" | Nguồn gốc quy ước | Trang 12factor.net/config chỉ nói cấu hình nên nằm trong **biến môi trường**; **không** quy định thứ tự giữa flag/env/default và không nhắc flag. Thứ tự "flag > env > default" là **quy ước phổ biến**, không phải điều khoản 12-factor. Viper (README): thứ tự là **Set tường minh > flag > env > file cấu hình > kho key/value > default** (có thêm tầng **file**), dùng **pflag** (stdlib `flag` "không được hỗ trợ trực tiếp"), `AutomaticEnv()` có tồn tại, và biến môi trường **phân biệt hoa thường**. Bài viết ba tầng nên đúng như một mô hình rút gọn, chưa phải toàn bộ Viper. | `[nguồn]` |
| 16 | §4.2 cuối: log struct config | Dùng `Format()`/mask ở Bài 38 | Đã chạy: `%+v` với field `JWT Secret` (kiểu có `String()` trả `"****"`) in `JWT:****`, nhưng field `DBPassword string` thường in **`hunter2`**. Theo kết quả Bài 38: mask bằng `String()`/`Formatter` **vẫn lộ** qua `json.Marshal` và `slog` JSONHandler ⇒ thêm `MarshalText` và `slog.LogValuer`. Cách chắc nhất: đừng bỏ secret vào struct được log. | `[chạy]` |
| 17 | §4 bảo mật (thiếu) | Secret qua flag | `./t sleep --password=hunter2` ⇒ `/proc/<pid>/cmdline` hiện **`--password=hunter2`**: ai xem được tiến trình (ví dụ `ps`) đều thấy. Biến môi trường cũng đọc được qua `/proc/<pid>/environ` (đã chạy cùng user) nhưng chỉ chủ tiến trình/root. Với secret ưu tiên **file mount (K8s Secret) hoặc env**, không nhận qua flag. Mức độ cô lập giữa user khác nhau: không đo. | `[chạy]` |
| 18 | §4.1 `log.Fatalf` | Fail-fast | Đã chạy: `log.Fatalf` in `… missing required environment variables: A, B` rồi **exit 1** và **`defer` không chạy** (không in `deferred ran`). Phù hợp cho lỗi cấu hình lúc khởi động; đừng dùng khi cần dọn dẹp. | `[chạy]` |
| 19 | Bài tập 2 `t.Setenv` | "Go 1.17+, tự cleanup" | Đã chạy: biến đặt bằng `t.Setenv` **được khôi phục sau test** (test sau không thấy). **Không dùng cùng `t.Parallel()`**: panic `testing: test using t.Setenv or t.Chdir can not use t.Parallel`. Để kiểm "không tồn tại", gọi `t.Setenv(k,"x")` rồi `os.Unsetenv(k)` (để test framework vẫn khôi phục). | `[chạy]` |
| 20 | Liên kết cuối bài | `[[Bai-19-Config-Log-Trace\|Bài 19]]` "Viper" | Stem đúng. Nội dung "Viper" trong Bài 19 chưa đối chiếu. | `[chưa chạy]` |

## 2. Mẫu dùng ngay

```go
// Khai báo flag MỘT lần, parse MỘT lần
type Config struct {
    Port string
    DSN  string
}

func load(args []string, getenv func(string) (string, bool)) (Config, error) {
    fs := flag.NewFlagSet("app", flag.ContinueOnError) // test được, không os.Exit
    port := fs.String("port", "", "server port")
    if err := fs.Parse(args); err != nil { return Config{}, err }

    pick := func(flagVal, env, def string) string {
        if flagVal != "" { return flagVal }
        if v, ok := getenv(env); ok && v != "" { return v } // rỗng = coi như không set
        return def
    }
    cfg := Config{Port: pick(*port, "PORT", "8080")}
    dsn, ok := getenv("DATABASE_URL")
    if !ok || dsn == "" { return Config{}, errors.New("DATABASE_URL is required") }
    cfg.DSN = dsn
    return cfg, nil
}

func main() {
    cfg, err := load(os.Args[1:], os.LookupEnv)
    if err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(2) }
    _ = cfg
}
```
Dạng "inject `args` và `getenv`" giúp test mà không cần `t.Setenv`. Mẫu này là **mô hình tổng hợp** từ các điểm đã chạy riêng lẻ, bản đầy đủ chưa biên dịch/chạy nguyên khối ⇒ `[mô hình]`.

## 3. Bẫy người mới

| Bẫy | Thấy gì | Cách tránh |
|---|---|---|
| `tool create --name=x` với flag toàn cục | `name=""`, flag bị coi positional | flag đứng trước lệnh; FlagSet riêng cho từng lệnh |
| `--dry-run false` | bật true, mất các flag sau | `--dry-run=false` |
| `LookupEnv` coi `ok` là hợp lệ | biến rỗng lọt qua | thêm `v != ""` |
| `Split("", ",")` | slice `[""]` | `FieldsFunc`/lọc rỗng |
| Khai báo flag trong hàm gọi nhiều lần | panic `flag redefined` | khai báo một lần |
| Secret qua `--password=` | lộ trong `ps` | env hoặc file mount |
| Mask bằng `String()` | vẫn lộ trong JSON/slog | `MarshalText`, `LogValuer`, hoặc không log struct |
| `rootCmd.Execute()` bỏ qua lỗi | exit 0 khi lỗi | `if err != nil { os.Exit(1) }` |
| `t.Setenv` + `t.Parallel()` | panic | chọn một |

## 4. Lab & đáp án gợi ý
1. Viết CLI `pdms-cli` hai lệnh (`user create`, `healthcheck`) bằng FlagSet; thử `pdms-cli user create --email=a@b` và `pdms-cli --email=a@b user create`, giải thích khác biệt.
2. Viết bảng test 8 tổ hợp (flag/env/default) cho `pick` dùng hàm `getenv` giả (đáp án: 2³ tổ hợp, kết quả luôn theo thứ tự flag>env>default).
3. Viết `load` ở §2 rồi test: `PORT=""`, `DATABASE_URL=""`, thiếu `DATABASE_URL`.
4. Chạy chương trình với `--password=x` rồi đọc `/proc/<pid>/cmdline` (chỉ tiến trình do bạn khởi động).
5. (Tuỳ chọn, cần mạng) viết lại bằng cobra, so sánh `--help`.

## 5. Tự kiểm tra
- [ ] Vì sao `tool create --name=n` cho `name=""` khi `--name` là flag toàn cục?
- [ ] `--dry-run false` làm gì?
- [ ] `LookupEnv` trả `ok` khi biến set rỗng không? Hệ quả cho validate?
- [ ] Vì sao gọi `resolvePort()` hai lần panic?
- [ ] 12-factor có quy định "flag > env > default" không?

> [!example]- Tóm tắt kiểm chứng
> **Đã chạy (Go 1.24.7):** `os.Args`, parse flag (5 dạng cú pháp, `--`, bool với khoảng trắng, dừng ở positional), mã thoát (2 cho lỗi, 0 cho `-h`), usage ra stderr, `FlagSet` ExitOnError/ContinueOnError, `Func`/`BoolFunc`/`TextVar`, `Getenv`/`LookupEnv`, `mustLoadConfig` với biến rỗng, `Split("")`, `getEnvOrDefault` với rỗng, `flag redefined`, `%+v` với Stringer, `/proc/<pid>/cmdline` và `environ`, `log.Fatalf` (exit 1, defer không chạy), `t.Setenv` khôi phục và panic với `t.Parallel`.
> **`[nguồn]`:** Viper README (thứ tự ưu tiên, pflag, AutomaticEnv, phân biệt hoa thường), cobra user guide (`Run`/`RunE`, completion), 12factor.net/config. **Chưa chạy:** cobra/viper (không tải được module), Windows, quyền đọc `/proc` giữa các user khác nhau.


> **Mục tiêu:** [[Bai-19-Config-Log-Trace|Bài 19]] đã dùng Viper cho config production — nhưng đó là tầng CAO, xây trên nền `flag`/`os.Getenv` mà chưa bài nào nói tới. Bài này lấp phần nền tảng: parse argument thủ công, dựng subcommand (kiểu `pdms-cli migrate up`, `pdms-cli user create`), và cách raw env var hoạt động — cần biết TRƯỚC KHI hiểu Viper đang làm gì "phép màu" bên dưới.
>
> **Level:** Foundation (bổ sung Nhóm 6, đọc độc lập được, không cần Bài 19 trước)

---

## 1. `os.Args` — Raw Positional Arguments

```go
// go run main.go create --name="DOC-001" --priority=high
func main() {
    fmt.Println(os.Args)     // ["main", "create", "--name=DOC-001", "--priority=high"]
    fmt.Println(os.Args[0])  // đường dẫn tới binary đang chạy — KHÔNG phải argument thật
    args := os.Args[1:]      // arguments thật sự, bỏ os.Args[0]
}
```

⚠ `os.Args[0]` **luôn là đường dẫn binary**, không phải argument — trap phổ biến cho dev từ ngôn ngữ có `argv` bắt đầu từ argument thật (một số script Python/shell khi dùng `sys.argv` cũng có behavior tương tự nên có thể không lạ, nhưng dev quen C# `Main(string[] args)` — args KHÔNG chứa tên chương trình — dễ bị lệch index 1).

---

## 2. `flag` Package — Parse Chuẩn, Không Cần Tự Viết Parser

```go
func main() {
    name := flag.String("name", "", "document name (required)")
    priority := flag.String("priority", "normal", "priority level: low|normal|high|urgent")
    dryRun := flag.Bool("dry-run", false, "print what would happen without executing")
    timeout := flag.Duration("timeout", 30*time.Second, "operation timeout")

    flag.Parse() // PHẢI gọi sau khi khai báo hết flag, trước khi dùng giá trị

    if *name == "" {
        flag.Usage() // in help text tự động sinh từ description ở trên
        os.Exit(1)
    }
    fmt.Printf("creating %s (priority=%s, dry-run=%v, timeout=%v)\n", *name, *priority, *dryRun, *timeout)
}
// Chạy: go run main.go --name=DOC-001 --priority=high --timeout=1m
// go run main.go --help   → tự động in usage
```

```
┌────────────────────────────────────────────────────────────┐
│  flag.String/Int/Bool/Duration TRẢ VỀ CON TRỎ (*string,...)  │
│  → PHẢI deref (*name) SAU khi gọi flag.Parse(), KHÔNG PHẢI   │
│  trước — giá trị con trỏ trỏ tới chỉ đúng SAU Parse()          │
│                                                              │
│  flag.StringVar(&existingVar, "name", "", "...")  ← biến thể  │
│  ghi trực tiếp vào biến CÓ SẴN thay vì tạo con trỏ mới,        │
│  hữu ích khi bind vào field của 1 config struct               │
└────────────────────────────────────────────────────────────┘
```

### 2.1 Advanced — Bind flag trực tiếp vào struct (`*Var` variants)

```go
type CLIConfig struct {
    Name     string
    Priority string
    DryRun   bool
}

func parseFlags() *CLIConfig {
    cfg := &CLIConfig{}
    flag.StringVar(&cfg.Name, "name", "", "document name")
    flag.StringVar(&cfg.Priority, "priority", "normal", "priority level")
    flag.BoolVar(&cfg.DryRun, "dry-run", false, "dry run mode")
    flag.Parse()
    return cfg
}
```

---

## 3. Subcommands — `pdms-cli migrate up`, `pdms-cli user create`

`flag` package **KHÔNG có subcommand built-in** — nhưng `flag.NewFlagSet` cho phép tự dựng, mỗi subcommand có bộ flag RIÊNG.

```go
func main() {
    if len(os.Args) < 2 {
        fmt.Println("usage: pdms-cli <command> [flags]")
        fmt.Println("commands: migrate, user, healthcheck")
        os.Exit(1)
    }

    switch os.Args[1] {
    case "migrate":
        runMigrateCmd(os.Args[2:]) // os.Args[2:] — bỏ qua binary name VÀ command name
    case "user":
        runUserCmd(os.Args[2:])
    case "healthcheck":
        runHealthcheckCmd(os.Args[2:])
    default:
        fmt.Printf("unknown command: %s\n", os.Args[1])
        os.Exit(1)
    }
}

func runMigrateCmd(args []string) {
    fs := flag.NewFlagSet("migrate", flag.ExitOnError) // ExitOnError = tự os.Exit(2) khi parse lỗi
    direction := fs.String("direction", "up", "up or down")
    steps := fs.Int("steps", 0, "number of steps (0 = all)")
    fs.Parse(args)

    fmt.Printf("running migration %s, steps=%d\n", *direction, *steps)
}

func runUserCmd(args []string) {
    if len(args) < 1 {
        fmt.Println("usage: pdms-cli user <create|delete|list>")
        os.Exit(1)
    }
    switch args[0] { // sub-sub-command — "pdms-cli user create --email=..."
    case "create":
        fs := flag.NewFlagSet("user create", flag.ExitOnError)
        email := fs.String("email", "", "user email (required)")
        fs.Parse(args[1:])
        if *email == "" {
            fmt.Println("--email is required")
            os.Exit(1)
        }
        createUser(*email)
    case "delete":
        // ...
    }
}
```

```
┌────────────────────────────────────────────────────────────┐
│              CẤU TRÚC SUBCOMMAND 2 CẤP                        │
│                                                              │
│  os.Args:  [pdms-cli, user, create, --email=a@b.com]         │
│              │         │      │         │                    │
│              binary    │      │         flag của subcommand   │
│                       lệnh   sub-lệnh   cấp 2                 │
│                        cấp 1                                  │
│                                                              │
│  main() đọc os.Args[1] → dispatch runUserCmd(os.Args[2:])     │
│  runUserCmd() đọc args[0] ("create") → dispatch tiếp,         │
│  tự tạo FlagSet RIÊNG parse phần còn lại (args[1:])            │
└────────────────────────────────────────────────────────────┘
```

⚠ **Khi nào nên chuyển sang `cobra` (`github.com/spf13/cobra`)** thay vì tự viết switch/case: khi CLI có >5-6 subcommand, cần auto-generate help text đẹp, cần shell completion (bash/zsh autocomplete), hoặc cần flag kế thừa giữa parent/child command. Pattern switch/case ở trên hoàn toàn ổn cho CLI nội bộ nhỏ (2-10 lệnh) — không cần thêm dependency chỉ vì "ai cũng dùng cobra".

```go
// Cùng ví dụ migrate/user bằng cobra — khai báo declarative hơn
var rootCmd = &cobra.Command{Use: "pdms-cli"}

var migrateCmd = &cobra.Command{
    Use:   "migrate",
    Short: "Run database migrations",
    Run: func(cmd *cobra.Command, args []string) {
        direction, _ := cmd.Flags().GetString("direction")
        fmt.Println("migrating:", direction)
    },
}

func init() {
    migrateCmd.Flags().String("direction", "up", "up or down")
    rootCmd.AddCommand(migrateCmd)
}

func main() {
    rootCmd.Execute() // tự động xử lý --help, error message, shell completion
}
```

---

## 4. Environment Variables — `os.Getenv` vs `os.LookupEnv`

```go
port := os.Getenv("PORT") // trả "" nếu KHÔNG tồn tại — KHÔNG PHÂN BIỆT được
                            // "biến không tồn tại" với "biến tồn tại nhưng rỗng"

port2, exists := os.LookupEnv("PORT") // exists=false nếu THỰC SỰ không set,
                                        // exists=true, port2="" nếu set rỗng tường minh
```

```
┌────────────────────────────────────────────────────────────┐
│  os.Getenv("X")           │  os.LookupEnv("X")                │
├──────────────────────────────┼──────────────────────────────────┤
│  X không tồn tại  →  ""       │  X không tồn tại  → ("", false)  │
│  X="" (set rỗng)  →  ""       │  X="" (set rỗng)  → ("", true)   │
│  → 2 trường hợp trên GIỐNG    │  → phân biệt được rõ ràng          │
│    HỆT NHAU, không phân biệt  │                                   │
│    được — dùng Getenv cho     │  Dùng LookupEnv khi CẦN validate  │
│    optional config với default│  biến BẮT BUỘC phải được set,      │
│    hợp lý                     │  kể cả set rỗng cũng là lỗi cấu hình│
└──────────────────────────────┴──────────────────────────────────┘
```

### 4.1 Advanced — Fail-fast validate required env vars khi khởi động (rất quan trọng cho service banking)

```go
// ✅ Validate TẤT CẢ env var bắt buộc NGAY LÚC KHỞI ĐỘNG — service crash
// ngay với message rõ ràng, thay vì chạy được vài phút rồi lỗi giữa chừng
// khi code chạm tới đoạn cần biến đó (ví dụ JWT_SECRET rỗng → token verify luôn fail)
func mustLoadConfig() *Config {
    required := []string{"DATABASE_URL", "JWT_SECRET", "KAFKA_BROKERS"}
    var missing []string
    for _, key := range required {
        if _, ok := os.LookupEnv(key); !ok {
            missing = append(missing, key)
        }
    }
    if len(missing) > 0 {
        log.Fatalf("missing required environment variables: %s", strings.Join(missing, ", "))
    }
    return &Config{
        DatabaseURL:  os.Getenv("DATABASE_URL"),
        JWTSecret:    os.Getenv("JWT_SECRET"),
        KafkaBrokers: strings.Split(os.Getenv("KAFKA_BROKERS"), ","),
        Port:         getEnvOrDefault("PORT", "8080"), // optional — có default hợp lý
    }
}

func getEnvOrDefault(key, fallback string) string {
    if v, ok := os.LookupEnv(key); ok {
        return v
    }
    return fallback
}
```

### 4.2 Advanced — Thứ tự ưu tiên: Flag > Env > Default (chuẩn 12-factor app, Viper cũng làm y hệt bên dưới)

```go
func resolvePort() string {
    // 1. Flag command-line có độ ưu tiên CAO NHẤT (dev override tạm thời)
    flagPort := flag.String("port", "", "server port")
    flag.Parse()
    if *flagPort != "" {
        return *flagPort
    }
    // 2. Environment variable (deployment config — Docker/K8s ConfigMap)
    if v, ok := os.LookupEnv("PORT"); ok {
        return v
    }
    // 3. Default cứng trong code — fallback cuối cùng
    return "8080"
}
```

```
┌────────────────────────────────────────────────────────────┐
│         THỨ TỰ ƯU TIÊN CONFIG (12-FACTOR APP CHUẨN)           │
│                                                              │
│  --port=9000 (flag)  >  PORT=9000 (env)  >  "8080" (default)  │
│                                                              │
│  Đây CHÍNH XÁC là cơ chế Viper ở Bài 19 làm bên dưới          │
│  (v.AutomaticEnv() + v.SetDefault()) — giờ đã hiểu "phép      │
│  màu" đó thực chất là gì                                       │
└────────────────────────────────────────────────────────────┘
```

⚠ **Bảo mật — KHÔNG BAO GIỜ log giá trị env var nhạy cảm khi debug:** `log.Printf("config loaded: %+v", cfg)` in ra CẢ `JWTSecret`, `DatabasePassword` nếu chúng là field exported trong struct — dùng pattern `Format()`/mask đã học ở [[Bai-38-Strings-Fmt-Templates-Regex|Bài 38 mục 2.1]] cho các struct config chứa secret.

---

## 5. Tổng kết Bài 43

```
┌─────────────────────────────────────────────────────────┐
│                   KEY TAKEAWAYS                          │
├─────────────────────────────────────────────────────────┤
│  ✅ os.Args[0] là đường dẫn binary, KHÔNG phải argument     │
│     thật — argument thật bắt đầu từ os.Args[1]              │
│  ✅ flag.Parse() phải gọi TRƯỚC khi deref giá trị con trỏ    │
│     (*name); flag.StringVar bind trực tiếp vào struct field  │
│  ✅ Subcommand = tự dispatch qua os.Args[1] + FlagSet riêng   │
│     cho từng lệnh; chuyển sang cobra khi CLI lớn (>5-6 lệnh)  │
│  ✅ os.Getenv không phân biệt "không tồn tại" vs "rỗng" —      │
│     dùng os.LookupEnv khi cần validate bắt buộc phải có         │
│  ✅ Validate TẤT CẢ env var bắt buộc ngay lúc khởi động        │
│     (fail-fast) thay vì để service crash giữa chừng khi         │
│     chạm tới code cần biến đó                                    │
│  ✅ Thứ tự ưu tiên chuẩn 12-factor: Flag > Env > Default —     │
│     đây chính là cơ chế Viper (Bài 19) làm ngầm bên dưới        │
└─────────────────────────────────────────────────────────┘
```

**Bài tiếp theo:** Bài 44 — TCP Server, Advanced HTTP Client, Process Spawning & Signals (Nhóm 7)

**Liên quan trong vault:** [[Bai-19-Config-Log-Trace|Bài 19]] (Viper — làm y hệt cơ chế mục 4.2 nhưng tự động hoá) · [[Bai-38-Strings-Fmt-Templates-Regex|Bài 38]] (mask secret trong log)

---

**Bài tập:**
1. Viết CLI tool `pdms-cli` với 3 subcommand (`migrate up/down`, `user create/list`, `healthcheck`) dùng pattern switch/case + FlagSet, có `--help` hoạt động đúng ở cả 2 cấp
2. Viết `mustLoadConfig()` đầy đủ validate 5 env var bắt buộc, viết test set/unset env var (dùng `t.Setenv` — Go 1.17+, tự cleanup sau test) verify fail-fast hoạt động đúng
3. Refactor CLI tool ở bài tập 1 sang dùng `cobra`, so sánh lượng code và trải nghiệm `--help` giữa 2 cách
4. Viết hàm resolve config theo đúng thứ tự Flag > Env > Default cho ít nhất 3 tham số, viết test cover đủ 8 tổ hợp có/không có ở mỗi tầng

---
*Tags: #go #cli #flags #subcommands #env-vars #zero-to-hero*
