---
type: course
domain: languages/rust
status: active
created: 2026-08-25
updated: 2026-12-22
tags: [rust, cache, lru, ttl, lfu, moka, eviction, data-structures, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-4b-Collections-Deep-Dive, Bai-8-Smart-Pointers-Error-Design]
---

# Bài 8b: Cache Eviction Policies — Từ `HashMap` trần tới LRU thật sự

> [!info] Version badge
> Mọi đoạn code trong bài **chạy thật trên Rust 1.97.0, Edition 2024** với crate **`lru` 0.19.2** và **`moka` 0.12.16** (đã `cargo add`/chạy). Bản gốc ghi `lru = "0.12"` — đã cũ; API `LruCache::new(NonZeroUsize)`, `get`, `put`, `peek`, `pop_lru`, `push` vẫn khớp với các ví dụ dưới. Các con số hiệu năng đo trong sandbox 2 core, **một lần chạy, release, nhiễu** — chỉ dùng để so *bậc độ lớn*.

> [!abstract] Mục tiêu học
> 1. Phân biệt **eviction theo dung lượng** (LRU/LFU/FIFO) với **eviction theo thời gian** (TTL), và biết khi nào cần cả hai.
> 2. Cài được **LRU O(1) an toàn (không `unsafe`)** bằng arena `Vec` + chỉ số; hiểu vì sao bản "tick + min_by_key" là O(n).
> 3. Dùng đúng `lru` (đơn luồng, cần `&mut`) và `moka` (đồng thời, TTL/TTI, tránh *cache stampede*).
> 4. Tránh các bẫy: `RwLock` + `LruCache`, giữ lock qua `.await`, `get` mượn `&mut`, đồng hồ `Instant`.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b]] (HashMap/VecDeque/BinaryHeap), [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8]] (`Arc`, `Mutex`, `RwLock`).

Chào Chuyên gia Java, ở Bài 8 bạn đã có cache dạng `Arc<RwLock<HashMap<K, V>>>` — nhưng đó là cache **không bao giờ xóa gì**, sẽ phình vô hạn (OOM trong production). Java có `LinkedHashMap` với `removeEldestEntry()` cho LRU built-in gần miễn phí; Rust không có sẵn — bạn phải tự ráp hoặc dùng crate `lru`. Bài này lấp đúng phần "eviction" mà Bài 8 còn thiếu.

## 0. Bức tranh lớn

```mermaid
flowchart TD
    Q{"Vì sao phải xóa entry?"}
    Q -- "Hết chỗ (giới hạn bộ nhớ)" --> CAP["Eviction theo DUNG LƯỢNG"]
    Q -- "Dữ liệu hết hạn (đúng đắn)" --> TTL["Eviction theo THỜI GIAN (TTL/TTI)"]
    CAP --> LRU["LRU — bỏ cái lâu chưa dùng nhất"]
    CAP --> LFU["LFU — bỏ cái ít dùng nhất"]
    CAP --> FIFO["FIFO — bỏ cái vào trước nhất"]
    TTL --> LAZY["Lazy: kiểm khi get"]
    TTL --> ACTIVE["Active: task nền quét định kỳ"]
    LRU & LFU & TTL --> MOKA["moka: TinyLFU admission + LRU eviction + TTL/TTI"]
```

Câu hỏi quyết định mọi thứ: **cache này để *tăng tốc* (sai thì chỉ chậm, chọn theo dung lượng) hay để *giữ dữ liệu còn đúng* (sai thì sai nghiệp vụ, chọn theo TTL)?** Cache JWT/session/phân quyền là loại sau — LRU một mình **không** an toàn vì entry "nóng" có thể sống mãi dù quyền đã đổi.

---

## 1. Vì sao `HashMap` trần không đủ

`HashMap` không giữ thứ tự truy cập/chèn — không có cách nào biết "entry nào cũ nhất/ít dùng nhất" để xóa khi đầy. Cần một cấu trúc phụ theo dõi thứ tự.

Bài toán LRU = hai thao tác **O(1)** cùng lúc: (a) *tra theo khóa* (HashMap), (b) *di chuyển phần tử lên đầu / lấy phần tử cuối* (danh sách liên kết đôi). Cấu trúc kinh điển: **`HashMap<K, vị trí trong danh sách>` + danh sách liên kết đôi**.

```mermaid
flowchart LR
    subgraph HM["HashMap&lt;K, idx&gt;"]
        k1["k1 → 2"]; k2["k2 → 0"]; k3["k3 → 1"]
    end
    subgraph DL["Danh sách (MRU ⇄ LRU)"]
        direction LR
        H["head (MRU)"] <--> n2["node 2: k1"] <--> n1["node 1: k3"] <--> n0["node 0: k2"] <--> T["tail (LRU)"]
    end
    k1 -.-> n2
    T -. "evict khi đầy" .-> n0
```

---

## 2. Tự implement LRU: `HashMap` + Doubly Linked List (ý tưởng)

Cách kinh điển (LeetCode "LRU Cache") dùng `HashMap<K, *mut Node>` + doubly linked list để có O(1) cho cả get/put/evict. Ở Rust, linked list chứa con trỏ qua lại là bài toán aliasing khó (đây là lý do `std::collections::LinkedList` gần như không ai dùng thực tế) — nên bản thủ công thường cần `unsafe` hoặc index-based arena thay vì raw pointer:

```rust
use std::collections::HashMap;

struct LruCache<K, V> {
    map: HashMap<K, (V, u64)>, // value + "last used" timestamp/tick
    capacity: usize,
    tick: u64,
}

impl<K: std::hash::Hash + Eq + Clone, V> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self { map: HashMap::new(), capacity, tick: 0 }
    }

    fn get(&mut self, key: &K) -> Option<&V> {
        self.tick += 1;
        let tick = self.tick;
        if let Some(entry) = self.map.get_mut(key) {
            entry.1 = tick; // cập nhật "last used"
            Some(&entry.0)
        } else {
            None
        }
    }

    fn put(&mut self, key: K, value: V) {
        if self.map.len() >= self.capacity && !self.map.contains_key(&key) {
            // Tìm entry có tick nhỏ nhất để evict — O(n), chấp nhận được ở cache nhỏ/vừa
            if let Some(oldest_key) = self.map.iter().min_by_key(|(_, (_, t))| *t).map(|(k, _)| k.clone()) {
                self.map.remove(&oldest_key);
            }
        }
        self.tick += 1;
        self.map.insert(key, (value, self.tick));
    }
}
```

Bản này O(n) khi evict — đủ dùng cho cache vài nghìn entry, nhưng **không phù hợp** cho cache hàng triệu entry cần O(1) tuyệt đối.

**Đã chạy thật:** capacity 2: `put a, put b, get a, put c` → `a = Some(1)`, `b = None` (bị evict), `c = Some(3)`. Đúng ngữ nghĩa LRU.

### 2.1 Đo độ chậm của O(n)

50.000 thao tác (`get` rồi `put` khi miss), khóa ngẫu nhiên trong không gian gấp đôi capacity (≈ một nửa là miss ⇒ evict thường xuyên), release, một lần chạy:

| capacity | tick + `min_by_key` (O(n)) | arena + chỉ số (O(1)) |
|---|---|---|
| 1.000 | ≈ 138 ms | ≈ 2,2 ms |
| 10.000 | ≈ 998 ms | ≈ 2,3 ms |

Thời gian của bản O(n) **tăng ~7× khi capacity tăng 10×**, bản O(1) **gần như phẳng** — đúng như lý thuyết. (Con số tuyệt đối nhiễu; quan sát *xu hướng*.)

### 2.2 LRU O(1) **không `unsafe`**: arena + chỉ số

Thay con trỏ bằng **chỉ số vào `Vec`**; danh sách liên kết đôi sống *trong* mảng `nodes`. Không có aliasing mutable vì mọi thứ truy cập qua `&mut self` + chỉ số:

```rust
const NIL: usize = usize::MAX;
struct Node<K, V> { key: K, val: V, prev: usize, next: usize }
struct LruArena<K, V> { map: HashMap<K, usize>, nodes: Vec<Node<K, V>>, head: usize, tail: usize, cap: usize }

impl<K: Hash + Eq + Clone, V> LruArena<K, V> {
    fn new(cap: usize) -> Self { Self { map: HashMap::with_capacity(cap), nodes: Vec::with_capacity(cap), head: NIL, tail: NIL, cap } }

    fn detach(&mut self, i: usize) {                          // gỡ node i khỏi danh sách
        let (p, n) = (self.nodes[i].prev, self.nodes[i].next);
        if p != NIL { self.nodes[p].next = n } else { self.head = n }
        if n != NIL { self.nodes[n].prev = p } else { self.tail = p }
    }
    fn push_front(&mut self, i: usize) {                      // chèn node i lên đầu (MRU)
        self.nodes[i].prev = NIL; self.nodes[i].next = self.head;
        if self.head != NIL { let h = self.head; self.nodes[h].prev = i } else { self.tail = i }
        self.head = i;
    }
    fn get(&mut self, k: &K) -> Option<&V> {
        let i = *self.map.get(k)?; self.detach(i); self.push_front(i); Some(&self.nodes[i].val)
    }
    fn put(&mut self, k: K, v: V) {
        if let Some(&i) = self.map.get(&k) { self.nodes[i].val = v; self.detach(i); self.push_front(i); return; }
        if self.nodes.len() < self.cap {
            self.nodes.push(Node { key: k.clone(), val: v, prev: NIL, next: NIL });
            let i = self.nodes.len() - 1; self.map.insert(k, i); self.push_front(i);
        } else {
            let i = self.tail; self.detach(i);                // evict LRU = tail, TÁI DÙNG ô nhớ
            let old = std::mem::replace(&mut self.nodes[i], Node { key: k.clone(), val: v, prev: NIL, next: NIL });
            self.map.remove(&old.key); self.map.insert(k, i); self.push_front(i);
        }
    }
}
```

**Đã chạy thật:** capacity 3, `put 1,2,3; get 1; put 4` → thứ tự MRU→LRU = `[4, 1, 3]`, `2` bị evict (`get(&2) = None`), `get(&1) = Some(10)`; sau `put(1, 11)` (cập nhật) → `get(&1) = Some(11)`, thứ tự `[1, 4, 3]`.

Điểm hay của thiết kế này: **không cấp phát khi evict** (tái dùng ô), cache-friendly (mảng liền kề), 100% safe. Điểm yếu: tốn một bản sao `K` (`Clone`) cho cả map và node — nếu `K` đắt, dùng `Rc<K>`/`Arc<K>` hoặc `HashMap<u64 hash, …>` (cần xử lý va chạm).

---

## 3. Production-grade: dùng crate `lru`

Trong code thật (kể cả PDMS), không tự viết linked-list unsafe — dùng crate `lru`, đã giải quyết bài toán aliasing bằng index-based slab thay vì raw pointer:

```rust
// Cargo.toml: lru = "0.12"
use lru::LruCache;
use std::num::NonZeroUsize;

let mut cache: LruCache<String, String> = LruCache::new(NonZeroUsize::new(100).unwrap());
cache.put("key1".to_string(), "value1".to_string());
cache.get("key1"); // đưa key1 lên "mới nhất", O(1)

if cache.len() == cache.cap().get() {
    // cache.put() tự động evict LRU khi đầy — không cần code tay
}
```

Kết hợp với `Mutex`/`RwLock` (Bài 8) để dùng đa luồng: `Arc<Mutex<LruCache<K, V>>>`.

> [!bug] Đính chính (đã đọc mã nguồn `lru` 0.19.2)
> "Giải quyết aliasing bằng index-based slab thay vì raw pointer" là **SAI**. Mã nguồn thật dùng **con trỏ thô**: `map: HashMap<KeyRef<K>, NonNull<LruEntry<K, V>>>`, `head/tail: *mut LruEntry`, nút cấp phát bằng `Box::into_raw`, và có **hàng chục khối `unsafe`** (đếm được 95 lần xuất hiện từ khóa `unsafe` trong `lib.rs`). Nó *đúng và được dùng rộng rãi* nhưng **không "safe by construction"** như bản arena ở §2.2. Lý do chọn `lru`: đã được kiểm thử/ngó nhiều, API đủ tính năng — **không phải** vì nó tránh `unsafe`. Nếu dự án cấm `unsafe` trong cây phụ thuộc (hoặc cần audit), bản arena §2.2 là phương án thay thế tự chứa.

### 3.1 Đã chạy thật (lru 0.19.2)

```rust
let mut l: LruCache<String, String> = LruCache::new(NonZeroUsize::new(2).unwrap());
l.put("k1".into(), "v1".into()); l.put("k2".into(), "v2".into());
l.get("k1");                          // k1 lên MRU
l.put("k3".into(), "v3".into());      // đầy → evict LRU = k2
// k1 = Some("v1"), k2 = None, k3 = Some("v3"), len = 2, cap = 2
l.peek("k1")                          // Some("v1") — KHÔNG đổi thứ tự LRU
l.pop_lru()                           // Some(("k1","v1")) — lấy ra phần tử LRU
z.push(2, "b")                        // với cache cap=1 đang có (1,"a"): trả Some((1,"a")) = phần tử bị evict
```

- **`put`** trả `Option<V>` = **giá trị cũ nếu khóa đã tồn tại**; muốn biết *cái gì bị evict* → dùng **`push`** (trả `Option<(K, V)>`).
- **`peek`** đọc **không** làm "tươi" entry — dùng khi kiểm tra/log mà không muốn đổi thứ tự.
- **`get` cần `&mut self`** (vì phải đổi thứ tự) — hệ quả lớn ở §3.2.

### 3.2 Pitfalls với `lru` — lỗi thật

| Lỗi (chạy thật) | Nguyên nhân | Sửa |
|---|---|---|
| `E0308: mismatched types — expected NonZero<usize>` (`LruCache::new(100)`) | Capacity là `NonZeroUsize` (cache dung lượng 0 vô nghĩa) | `NonZeroUsize::new(100).unwrap()` hoặc `NonZeroUsize::MIN`/hằng `const` |
| `E0596: cannot borrow data in dereference of RwLockReadGuard<LruCache<..>> as mutable` | `get` cần `&mut` nhưng `read()` chỉ cho `&` | **Dùng `Mutex`**, không `RwLock` — LRU **ghi ngay cả khi đọc** nên `RwLock` vô nghĩa. Muốn đọc song song → `peek` + `RwLock` (mất ngữ nghĩa LRU) hoặc `moka` |
| `E0499: cannot borrow c as mutable more than once` (`let v = c.get(&1).unwrap(); c.put(2, ..); use(v)`) | `get` trả `&V` mượn **cả cache** | `clone` giá trị ra trước (`.cloned()`), hoặc bọc giá trị trong `Arc<V>` rồi `Arc::clone` |
| `E0502` khi tự viết evict: `let k = m.iter().min_by_key(..).map(\|(k,_)\| k).unwrap(); m.remove(k);` | `k` còn mượn `m` | `.map(\|(k, _)\| k.clone())` (bản gốc đã làm đúng, nên cần `K: Clone`) |

> [!tip] Mẫu dùng cache trong web app: `Arc<Mutex<LruCache<K, Arc<V>>>>`
> Lấy `Arc<V>` ra **trong vùng khóa ngắn**, thả khóa, rồi dùng `V` (kể cả qua `.await`) — không giữ `MutexGuard` qua await ([[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8 §4.2]]). Đã chạy: 4 thread × 500 `put` vào `Arc<Mutex<LruCache>>` capacity 1000 → `len = 1000` (không vượt capacity).

---

## 4. TTL-based Eviction — xóa theo thời gian, không theo dung lượng

Khác hoàn toàn LRU (xóa khi ĐẦY): TTL xóa khi entry **quá hạn**, dù cache còn chỗ — cần thiết cho cache dữ liệu "hết hạn" như session token, JWT cache, kết quả API có thời hạn:

```rust
use std::collections::HashMap;
use std::time::{Duration, Instant};

struct TtlCache<K, V> {
    map: HashMap<K, (V, Instant)>,
    ttl: Duration,
}

impl<K: std::hash::Hash + Eq, V: Clone> TtlCache<K, V> {
    fn get(&mut self, key: &K) -> Option<V> {
        match self.map.get(key) {
            Some((value, inserted_at)) if inserted_at.elapsed() < self.ttl => Some(value.clone()),
            Some(_) => { self.map.remove(key); None } // hết hạn — xóa lazy khi truy cập
            None => None,
        }
    }

    fn put(&mut self, key: K, value: V) {
        self.map.insert(key, (value, Instant::now()));
    }

    // Active eviction — chạy định kỳ bằng 1 tokio task riêng (liên hệ Bài 9)
    fn purge_expired(&mut self) {
        self.map.retain(|_, (_, t)| t.elapsed() < self.ttl);
    }
}
```

**Lazy vs Active eviction:** lazy (xóa khi `get()` phát hiện hết hạn) tiết kiệm CPU nhưng entry chết vẫn chiếm RAM tới khi có ai đọc; active (task nền gọi `purge_expired()` định kỳ qua `tokio::time::interval`) tốn CPU đều đặn nhưng kiểm soát bộ nhớ chặt hơn — production thường dùng CẢ HAI kết hợp.

**Đã chạy thật** (TTL 50 ms, sleep 70 ms): `get("s")` lúc còn hạn = `Some(1)`; sau khi quá hạn và `put("fresh")`: `purge_expired()` xóa **2** entry cũ, còn **1**; `get("s") = None`. Cả đoạn code trên **biên dịch nguyên văn** (thêm `fn new(ttl)`): nhánh `Some(_) => { self.map.remove(key); … }` hợp lệ nhờ NLL — mượn từ `self.map.get(key)` đã kết thúc ở nhánh đó vì không còn dùng.

### 4.1 Bốn điều hay bị bỏ sót khi tự viết TTL

1. **Đồng hồ**: dùng `Instant` (**đơn điệu**, không nhảy khi chỉnh giờ hệ thống) cho thời hạn tương đối; `SystemTime` chỉ cho thời điểm tuyệt đối (ví dụ `exp` trong JWT) — vì có thể đi lùi.
2. **TTL ≠ TTI**: *time-to-live* tính từ **lúc ghi**; *time-to-idle* tính từ **lần truy cập cuối** (session trượt). `moka` hỗ trợ cả hai (`time_to_live`, `time_to_idle`).
3. **Quét O(n)**: `purge_expired` duyệt toàn bộ map — chặn người khác nếu giữ khóa; với cache lớn dùng **bánh xe thời gian (timer wheel)** hoặc `moka` (đã làm sẵn).
4. **Cache stampede (thundering herd)**: khi một khóa nóng hết hạn, hàng trăm request cùng miss và **cùng gọi DB**. `moka::get_with` **gộp** các lần nạp đồng thời (§5.2).

---

## 5. Crate `moka` — "Caffeine của Rust"

`moka` kết hợp **giới hạn dung lượng + TTL/TTI + đồng thời + thống kê**, thread-safe sẵn (`Cache` là `Clone` rẻ như `Arc`):

```rust
use moka::sync::Cache;
let m: Cache<String, i32> = Cache::builder()
    .max_capacity(2)
    .time_to_live(Duration::from_millis(100))
    .build();
m.insert("a".into(), 1);
m.get("a");                                       // Some(1)
// sau 130 ms: m.get("a") == None                  (đã chạy thật — hết hạn)
```
- Nhiều thread dùng chung: `let c2 = m.clone();` (clone chỉ tăng đếm tham chiếu).
- Bản **async** (`moka::future::Cache`) dùng với Tokio — cần bật feature `future`; bài này **chỉ chạy bản `sync`** (đã cấu hình `features = ["sync"]`), nên API future chưa được kiểm chứng ở đây.

### 5.1 Eviction của `moka` là **bất đồng bộ** — đừng ngạc nhiên

```rust
let m2: Cache<u32, u32> = Cache::new(10);
for i in 0..100 { m2.insert(i, i); }
m2.run_pending_tasks();
m2.entry_count()                 // 10   (đã chạy thật; capacity 10, 100 lần insert)
```
`entry_count()` là **ước lượng**; việc evict/cập nhật bộ đếm được xử lý theo lô nền, nên **trong test hãy gọi `run_pending_tasks()`** trước khi khẳng định. Chính sách: theo README crate — *admission* điều khiển bởi **LFU (TinyLFU)**, *eviction* theo **LRU** ⇒ "gần tối ưu về tỷ lệ trúng". Nghĩa là `moka` **không** phải LRU thuần: một entry mới có thể **bị từ chối nhận vào** nếu tần suất kém entry sắp bị đuổi.

### 5.2 Chống stampede bằng `get_with`

8 thread cùng yêu cầu khóa `7` trong khi loader mất 30 ms:
```rust
let v = cache.get_with(7, || { loads.fetch_add(1, SeqCst); sleep(30ms); 42 });
// kết quả cả 8 thread = 42; số lần loader thực sự chạy = 1   (đã chạy thật)
```
Đây là mẫu **"single-flight"**: các lời gọi đồng thời cho cùng khóa *chờ* kết quả của một loader duy nhất. Với DB/HTTP downstream, đây là khác biệt giữa "cache giảm tải" và "cache sập DB lúc hết hạn". (Caffeine Java có `LoadingCache` tương tự.)

---

## 6. LFU (Least Frequently Used) — khi tần suất quan trọng hơn thời gian

LRU đôi khi evict nhầm entry "hot" nhưng vừa mới không được hỏi tới trong khoảnh khắc ngắn. LFU đếm số lần truy cập, evict entry có count thấp nhất — phù hợp khi pattern truy cập có "hotspot" ổn định (ví dụ cache config ít thay đổi nhưng được đọc rất thường xuyên bởi 1 nhóm request, ít bởi nhóm khác).

```rust
struct LfuEntry<V> { value: V, freq: u32 }
// Cấu trúc: HashMap<K, LfuEntry<V>> + BinaryHeap (Bài 4b) theo freq để tìm min nhanh
```

Thực tế: LFU phức tạp hơn nhiều để làm đúng O(1) (cần bucket theo tần suất) — nếu không có yêu cầu đặc biệt, LRU (crate `lru`) hoặc TTL đã đủ cho tuyệt đại đa số service.

> [!bug] Đính chính kỹ thuật: `BinaryHeap` không phù hợp cho LFU
> Gợi ý "BinaryHeap theo freq để tìm min nhanh" có hai vấn đề: (1) `BinaryHeap` là **max-heap** (cần `Reverse`), (2) quan trọng hơn, nó **không hỗ trợ cập nhật/giảm khóa** — mỗi lần `freq` tăng bạn phải chèn bản sao mới và bỏ bản cũ lười (lazy deletion) ⇒ heap phình ([[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b]]). Cấu trúc LFU O(1) chuẩn: `HashMap<K, entry>` + `HashMap<freq, danh sách LRU>` + biến `min_freq`. Với yêu cầu "gần LFU mà không tự cài" hãy dùng `moka` (TinyLFU).
> Thêm: LFU thuần có điểm yếu **"ô nhiễm tần suất"** — entry từng rất hot nhưng nguội vẫn trụ lại vì count cao; các cài đặt thực tế **làm suy giảm (aging)** count theo thời gian (TinyLFU làm việc đó).

---

## 7. Mô phỏng nhanh: LRU hơn FIFO bao nhiêu?

Workload tổng hợp (xorshift cố định): 80% truy cập rơi vào **50 khóa nóng**, 20% còn lại rải đều trên 5.000 khóa; capacity 100; đo tỷ lệ trúng (hit ratio) trên 10.000 truy cập sau khởi động:

| Chính sách | Hit ratio |
|---|---|
| LRU (arena §2.2) | **0,786** |
| FIFO | 0,663 |

LRU trúng cao hơn ~12 điểm phần trăm vì **giữ lại khóa nóng** (mỗi lần trúng lại làm "tươi"), còn FIFO vẫn đuổi khóa nóng theo thứ tự vào. Đây là **số của workload tổng hợp này**, không phải kết luận tổng quát — hit ratio phụ thuộc hoàn toàn vào phân phối truy cập thực của bạn. (Mô phỏng thêm một đợt "quét" 1.000 khóa duy nhất cho LRU rơi xuống chỉ ~0,76 rồi hồi phục nhanh vì capacity nhỏ; hiện tượng *scan pollution* rõ hơn khi capacity lớn — đó là lý do TinyLFU/ARC/2Q tồn tại.)

> [!tip] Cách chọn thực dụng
> Đo **hit ratio thật** (đếm hit/miss bằng `AtomicU64`) trước khi tinh chỉnh. Một cache hit ratio < ~50% thường **không đáng** độ phức tạp thêm vào; hãy xem lại khóa cache hoặc kích thước.

---

## 8. Bảng chọn chiến lược

| Tình huống | Chiến lược | Công cụ |
|---|---|---|
| Cache RAM có giới hạn dung lượng cố định | LRU | crate `lru` (`Arc<Mutex<…>>`) hoặc arena §2.2 |
| Dữ liệu có hạn dùng rõ ràng (session, token) | TTL | `HashMap` + `Instant`, hoặc crate `moka` |
| Pattern truy cập có hotspot ổn định, ít thay đổi | LFU | tự implement hoặc `moka` |
| Cần cả LRU + TTL + async + thống kê | — | crate `moka` (production-grade, dùng rộng rãi) |
| Nhiều request cùng nạp một khóa | single-flight | `moka::get_with` |

## 9. Cheat Sheet so với Java

| Java | Rust |
|---|---|
| `LinkedHashMap` + `removeEldestEntry` (LRU thủ công) | crate `lru` (hoặc arena §2.2) |
| Guava `CacheBuilder.expireAfterWrite()` | TTL tự viết, hoặc crate `moka` (`time_to_live`) |
| `expireAfterAccess` | `moka` `time_to_idle` |
| Caffeine cache (LRU+LFU hybrid, async) | crate `moka` (tương đương gần nhất; cùng họ TinyLFU) |
| `LoadingCache.get(k)` (single-flight) | `moka` `get_with` |
| `synchronized` quanh LinkedHashMap | `Arc<Mutex<LruCache>>` (không `RwLock`) |

### 9.1 Java / Go mapping thêm

| Chủ đề | Java | Go | Rust |
|---|---|---|---|
| LRU có sẵn | `LinkedHashMap(accessOrder=true)` | `container/list` + map thủ công | `lru`/`moka` hoặc tự viết arena |
| Danh sách liên kết đôi | `LinkedList`/tự nối bằng reference (GC lo) | `container/list` (con trỏ, GC) | **Khó** (aliasing) → arena + chỉ số hoặc `unsafe` |
| Đồng hồ đơn điệu | `System.nanoTime()` | `time.Now()` (có monotonic) | `Instant` |
| Chống stampede | `LoadingCache` | `singleflight.Group` | `moka::get_with` |

---

## 10. Performance & Pitfalls tổng hợp

- **Giữ vùng khóa ngắn**: `Mutex<LruCache>` serialize mọi truy cập (kể cả `get`). Với tải đọc cao nhiều core, `moka` (cấu trúc đồng thời) hoặc **chia shard** (`Vec<Mutex<LruCache>>`, chọn shard theo `hash(key) % N`) giảm tranh chấp — hãy đo.
- **Bộ nhớ**: dung lượng theo *số entry* không bằng dung lượng theo *byte*. Entry kích thước biến thiên (ví dụ `Vec<u8>` kết quả query PDMS) → dùng `moka` với **`weigher`** (chưa chạy trong bài; xem tài liệu crate) hoặc tự tính tổng byte.
- **Khóa đắt**: `String` làm khóa → mỗi lần tra phải băm chuỗi; cân nhắc `Arc<str>`, hoặc băm sẵn ra `u64`.
- **Đừng cache `Result` lỗi vô thời hạn**; đặt TTL ngắn cho kết quả âm ("không tìm thấy") để tránh dội DB nhưng vẫn phản ánh dữ liệu mới.
- **Invalidation** là phần khó nhất: TTL chỉ là chặn trên; khi dữ liệu đổi (ví dụ đổi quyền), **xóa chủ động** khóa (`invalidate`) hoặc đẩy sự kiện (Kafka) tới các instance — cache cục bộ từng pod EKS **không tự đồng bộ**.

## 11. Modern Rust note

| Cũ | Mới |
|---|---|
| `lru = "0.12"` (bản gốc) | `lru` 0.19.x (đã chạy 0.19.2); luôn kiểm tra `cargo add` trước khi ghi version vào tài liệu |
| `once_cell::Lazy<Mutex<LruCache>>` | `std::sync::LazyLock<Mutex<LruCache<..>>>` (1.80) |
| Tự viết LRU bằng raw pointer | Arena + chỉ số (an toàn) hoặc crate |
| Giữ `std::Mutex` guard qua `.await` | Lấy `Arc<V>` rồi thả khóa trước `.await` |

---

## 12. Bài tập

### Tầng 1 — Nhớ
1. LRU, LFU, FIFO, TTL: mỗi chính sách đuổi entry theo tiêu chí nào?
2. Vì sao `LruCache::get` cần `&mut self`?
3. `put` và `push` của `lru` khác nhau thế nào?

### Tầng 2 — Hiểu
4. Vì sao `RwLock<LruCache>` không đem lại lợi ích song song cho `get`?
5. Vì sao bản "tick + `min_by_key`" là O(n) và bản arena là O(1)? Vẽ các bước `get` trên danh sách (detach → push_front).
6. Vì sao crate `lru` **không** thuộc loại "safe by construction"? Bạn xác minh điều đó bằng cách nào?
7. Giải thích *cache stampede* và cách `get_with` xử lý.

### Tầng 3 — Áp dụng
8. *(bài tập gốc)* Dùng crate `lru`, viết một `Arc<Mutex<LruCache<String, Vec<u8>>>>` mô phỏng cache kết quả query PDMS, capacity 1000, viết test chứng minh entry cũ nhất bị evict khi vượt capacity.
9. *(bài tập gốc)* Viết `TtlCache` với TTL 5 giây, kèm 1 `tokio::spawn` chạy `purge_expired()` mỗi 1 giây, log số entry bị xóa mỗi lần purge. (Chú ý: bọc `Arc<Mutex<…>>`, **không** giữ guard qua `.await` — mỗi tick: `interval.tick().await;` rồi mới `lock()`.)
10. *(bài tập gốc)* Giải thích (bằng comment code): tại sao tự viết doubly-linked-list LRU bằng raw pointer trong Rust khó hơn Java, liên hệ lại kiến thức aliasing ở [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19 (Unsafe)]].
11. Thêm vào `LruArena` phương thức `remove(&K) -> Option<V>` (cần "free list" để tái dùng ô) và `peek(&K)`; viết test chứng minh `peek` không đổi thứ tự.
12. Viết bản **sharded**: `struct Sharded { shards: Vec<Mutex<LruArena<…>>> }` chọn shard bằng hash. Đo thông lượng 4 thread so với một `Mutex`.
13. Thêm đếm `hits/misses` bằng `AtomicU64` và in hit ratio; chạy workload "80% khóa nóng" ở §7 với capacity 50/100/200.

<details>
<summary>Gợi ý đáp án</summary>

1. LRU: lâu chưa dùng nhất. LFU: ít được dùng nhất. FIFO: vào trước nhất. TTL: quá hạn thời gian (không liên quan độ đầy).
2. Vì mỗi lần đọc phải **đổi thứ tự** (đưa entry lên MRU) — ghi vào cấu trúc nội bộ.
3. `put` trả giá trị cũ nếu khóa đã có; `push` trả cặp `(K, V)` bị evict (hoặc giá trị cũ nếu cập nhật).
4. `read()` chỉ cho `&`, mà `get` cần `&mut` → `E0596`; thực tế mọi truy cập là ghi nên dùng `Mutex`.
5. Tick: tìm min trên toàn map. Arena: `HashMap` cho vị trí O(1) + `detach`/`push_front` chỉ sửa vài chỉ số.
6. Đọc `lib.rs`: dùng `*mut LruEntry`, `NonNull`, `Box::into_raw` và nhiều `unsafe`; kiểm bằng `grep unsafe`.
7. Nhiều request cùng miss một khóa và cùng gọi nguồn; `get_with` cho một loader chạy, các lời gọi khác chờ kết quả đó (đã chạy: 8 thread → loader 1 lần).
8. `for i in 0..1001 { c.lock().unwrap().put(format!("k{i}"), vec![]) }` rồi `assert!(c.lock().unwrap().peek("k0").is_none())`.
9. `let mut iv = tokio::time::interval(Duration::from_secs(1)); loop { iv.tick().await; let n = cache.lock().unwrap().purge_expired(); tracing::info!(n) }` — guard chết cuối câu lệnh `let n = …;`.
10. Mỗi node vừa được `prev` của nút sau vừa được `next` của nút trước và map trỏ tới → nhiều `&mut` alias; Java chỉ là reference do GC giữ, không có quy tắc alias.
11. Lưu danh sách ô trống (`free: Vec<usize>`); `remove` detach + `map.remove` + đẩy chỉ số vào `free` (cần `Option<Node>` hoặc `mem::take`).
12. `shards[(hash(&k) as usize) % N].lock()`; dùng `std::hash::BuildHasher`/`DefaultHasher`.
13. `hit = get(..).is_some(); if hit {H.fetch_add(1, Relaxed)} else {M.fetch_add(1, Relaxed); put(..)}`.
</details>

### Tự kiểm tra
- [ ] Phân biệt eviction theo dung lượng và theo thời gian, nêu ví dụ PDMS cho mỗi loại.
- [ ] Viết được LRU O(1) an toàn bằng arena + chỉ số.
- [ ] Biết dùng `Mutex` (không `RwLock`) cho `LruCache`; biết `moka` làm bất đồng bộ nền và chống stampede.
- [ ] Biết `lru` dùng `unsafe` nội bộ và hệ quả (audit/dependency).

---

## 🔗 Links
- [[Rust-Zero-To-Hero/Bai-8-Smart-Pointers-Error-Design|Bài 8: Smart Pointers]] — `Arc`, `Mutex`, `RwLock`, giữ lock qua `.await`
- [[Rust-Zero-To-Hero/Bai-4b-Collections-Deep-Dive|Bài 4b: Collections]] — `HashMap`, `VecDeque`, `BinaryHeap`
- [[Rust-Zero-To-Hero/Bai-9-Async-Tokio|Bài 9: Async & Tokio]] — `tokio::time::interval`, task nền
- [[Rust-Zero-To-Hero/Bai-19-Unsafe-FFI|Bài 19: Unsafe]] — aliasing, vì sao list liên kết đôi cần `unsafe`
- [[Rust-Zero-To-Hero/Bai-5-Lifetimes|Bài 5]] · [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
