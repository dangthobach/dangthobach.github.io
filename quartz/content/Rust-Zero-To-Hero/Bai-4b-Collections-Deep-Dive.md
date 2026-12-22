---
type: course
domain: languages/rust
status: active
created: 2026-08-22
updated: 2026-12-22
tags: [rust, collections, vec, hashmap, btreemap, binaryheap, depth-pass]
rust_checked: 1.97.0
prerequisites: [Bai-4-Error-Handling-Collections, Bai-3c-Standard-Traits-Conversions]
---

# Bài 4b: Collections đầy đủ — Vượt qua "bộ ba" Vec/HashMap/String

> [!info] Version badge
> Ví dụ trong bài đã **chạy thật trên Rust 1.97.0, Edition 2024** (build release cho phần đo). Một số API mới hơn đã dùng và compile trên 1.97: `Vec::extract_if` (nhận range + predicate), `HashMap::get_disjoint_mut`, `Option::is_none_or` (1.82), `slice::chunk_by`, `BTreeMap::pop_first`. Mốc version chính xác từng API chưa tra release notes — nếu ghim MSRV thấp hãy kiểm tra.

> [!abstract] Mục tiêu học
> 1. Chọn đúng collection theo **thao tác chiếm đa số** (đầu/cuối, thứ tự, tra cứu, lấy cực trị) thay vì mặc định `Vec`/`HashMap`.
> 2. Hiểu **cấu trúc bên trong** vừa đủ để dự đoán hiệu năng: `Vec` (con trỏ + dung lượng + độ dài, tăng trưởng nhân đôi), `VecDeque` (ring buffer), `HashMap` (băm), `BTreeMap` (cây B), `BinaryHeap` (heap nhị phân trên `Vec`).
> 3. Dùng thành thạo `entry` API, các phép tập hợp, `BinaryHeap` + `Reverse`, và hiểu vì sao borrow checker **thay thế** `ConcurrentModificationException`.
> 4. Ứng dụng: top-k, Dijkstra, gom nhóm hồ sơ theo trạng thái trong PDMS.
>
> **Điều kiện tiên quyết:** [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4]] (Vec, HashMap, `entry` cơ bản) và [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] (`Eq`/`Hash`/`Ord`).

Chào Chuyên gia Java, Bài 4 mới cho bạn `Vec` (≈ `ArrayList`) và `HashMap`. Nhưng `java.util` có cả `LinkedList`, `TreeMap`, `TreeSet`, `PriorityQueue`, `ArrayDeque` — và Rust cũng có bộ tương đương trong `std::collections`, mỗi loại giải quyết một bài toán khác nhau. Chọn sai collection là một trong những lỗi hiệu năng phổ biến nhất của người mới.

---

## 1. Bức tranh lớn: cây quyết định chọn collection

```mermaid
flowchart TD
    Q{"Thao tác chính?"}
    Q -->|"Truy cập theo vị trí / duyệt tuần tự"| V["Vec&lt;T&gt;"]
    Q -->|"Thêm/xóa ở CẢ HAI đầu (queue, sliding window)"| D["VecDeque&lt;T&gt;"]
    Q -->|"Tra cứu theo khóa"| K{"Cần thứ tự / range?"}
    K -->|Không| H["HashMap / HashSet"]
    K -->|Có| B["BTreeMap / BTreeSet"]
    Q -->|"Luôn lấy phần tử lớn/nhỏ nhất"| P["BinaryHeap&lt;T&gt;"]
```

**Quy tắc ngón tay cái:** bắt đầu bằng `Vec` và `HashMap`; đổi khi bạn **chỉ ra được** thao tác cụ thể làm chúng chậm/sai. `LinkedList` tồn tại trong std nhưng **hiếm khi đúng** (bộ nhớ phân mảnh, cache-unfriendly) — `VecDeque` hầu như luôn tốt hơn.

---

## 2. `Vec<T>` bên trong — nền tảng cho mọi thứ khác

Một `Vec<T>` là **ba từ máy** trên stack: con trỏ tới buffer trên heap, **dung lượng (capacity)**, **độ dài (len)**. Trên 64-bit: `size_of::<Vec<i32>>() == 24` (đã chạy thật), dù chứa bao nhiêu phần tử.

```mermaid
flowchart LR
    S["Stack: Vec<br/>ptr · cap · len"] --> H["Heap: [e0, e1, e2, _, _, _, _, _]<br/>len=3, cap=8"]
```

**Tăng trưởng:** khi `len == cap` mà `push`, `Vec` cấp phát buffer lớn hơn (tăng theo hệ số, thực tế nhân đôi) rồi copy/move sang. Thực nghiệm (đẩy 40 phần tử):

| Kiểu | Dung lượng lần lượt |
|---|---|
| `Vec<i32>` | `0 → 4 → 8 → 16 → 32 → 64` |
| `Vec<u8>` | `0 → 8 → 16 → 32 → 64` |

Dung lượng khởi đầu khác nhau theo kích thước phần tử là chi tiết cài đặt hiện tại — **đừng dựa vào** con số cụ thể; chỉ cần nhớ: `push` là **O(1) khấu hao (amortized)**, nhưng một vài lần đơn lẻ là O(n) vì tái cấp phát. Biết trước kích thước → `Vec::with_capacity(n)`; sau khi dựng xong, `shrink_to_fit()` thu nhỏ về `len`.

**Hệ quả an toàn bộ nhớ:** tái cấp phát làm mọi tham chiếu cũ vào buffer thành rác. Vì vậy Rust cấm giữ `&v[0]` khi `push` (lỗi `E0502`, xem Bài 4) — chính chỗ C++ gây "iterator invalidation" và Java gây `ConcurrentModificationException` **lúc chạy**.

```rust
let mut v = vec![3, 1, 2];
v.retain(|x| x % 2 == 0);                              // xóa tại chỗ theo điều kiện
let ev: Vec<i32> = (0..6).collect::<Vec<_>>();         // ví dụ
let mut r = vec![1, 2, 3, 4, 5, 6];
let evens: Vec<i32> = r.extract_if(.., |x| *x % 2 == 0).collect(); // lấy phần tử chẵn RA, r giữ lẻ
// evens = [2,4,6], r = [1,3,5]   (đã chạy thật)
```

Các thao tác slice thường dùng: `binary_search` (cần đã sắp; `[1,3,5,7].binary_search(&5) == Ok(2)`, `&4 == Err(2)` — `Err` là **vị trí chèn**), `chunk_by` (nhóm các phần tử liền kề: `[1,1,2,3,3]` → `[[1,1],[2],[3,3]]`), `windows`, `chunks`, `dedup`, `drain`.

---

## 3. `VecDeque<T>` — Deque hai đầu, thay cho `ArrayDeque`

```rust
use std::collections::VecDeque;

let mut queue: VecDeque<i32> = VecDeque::new();
queue.push_back(1);   // thêm cuối — O(1) amortized
queue.push_front(0);  // thêm đầu — O(1), Vec thường KHÔNG làm được việc này hiệu quả
let front = queue.pop_front(); // Some(0)
```

Dùng khi: cần queue (FIFO), sliding window, BFS. `Vec::remove(0)` là O(n) — nếu bạn thấy code push/pop ở đầu Vec liên tục, đó là dấu hiệu cần đổi sang `VecDeque`.

**Bên trong:** là **ring buffer** (vòng) trên một mảng liên tục — đầu/cuối là hai chỉ số quay vòng, nên thêm/xóa hai đầu đều O(1) mà không dịch chuyển phần tử. Hệ quả: dữ liệu có thể nằm **hai đoạn** (`as_slices()` trả hai slice); cần một slice liên tục thì gọi `make_contiguous()`.

**Đo thật (build release, sandbox 2 core, n = 100 000, một lần chạy — chỉ để thấy bậc độ lớn):**

| Cách rút phần tử từ đầu | Thời gian |
|---|---|
| `Vec::remove(0)` lặp đến rỗng | ≈ 360 ms |
| `VecDeque::pop_front` lặp đến rỗng | ≈ 0.6 µs *(có thể bị compiler tối ưu mạnh; đừng đọc là "nhanh gấp triệu lần")* |

Điều đúng cần rút ra: O(n) mỗi lần (tổng O(n²)) so với O(1) mỗi lần; con số tuyệt đối phụ thuộc máy và tối ưu hóa, nên **tự đo** với `criterion`/`divan` trên workload thật.

---

## 4. `BTreeMap<K, V>` / `BTreeSet<T>` — khi cần thứ tự, thay `TreeMap`/`TreeSet`

```rust
use std::collections::BTreeMap;

let mut scores: BTreeMap<String, i32> = BTreeMap::new();
scores.insert("Bob".into(), 80);
scores.insert("Alice".into(), 90);
for (name, score) in &scores {
    println!("{name}: {score}"); // luôn in theo thứ tự key: Alice, Bob (sorted)
}

let range = scores.range("A".to_string().."C".to_string()); // range query — HashMap không làm được
```

`HashMap` không đảm bảo thứ tự (và thứ tự có thể đổi giữa các lần chạy vì hash randomization chống DoS). Dùng `BTreeMap` khi: cần duyệt theo thứ tự key, cần range query (`.range()`), hoặc key không implement `Hash` tốt nhưng có `Ord`.

**Đánh đổi:** `BTreeMap` là O(log n) cho insert/lookup, `HashMap` là O(1) trung bình — mặc định nên dùng `HashMap` trừ khi bạn thực sự cần thứ tự.

Thêm các thao tác đã chạy thật (với 3 khóa `Alice`, `Bob`, `Carl`):

| Thao tác | Kết quả |
|---|---|
| `scores.range("A".to_string().."C".to_string())` | `[("Alice", 90), ("Bob", 80)]` |
| `first_key_value()` / `last_key_value()` | `Some(("Alice", 90))` / `Some(("Carl", 70))` |
| `pop_first()` | `Some(("Alice", 90))` (và xóa nó) |
| `BTreeSet::from([5,1,3])` + `range(2..).next()` | duyệt `{1,3,5}`; phần tử đầu ≥ 2 là `Some(3)` |

**Bên trong:** cây B (nhiều khóa mỗi nút, nút liên tục trong bộ nhớ) — thân thiện cache hơn cây đỏ-đen của `TreeMap` Java; key cần `Ord` (không dùng được `f64` — `E0277: f64: Ord`).

---

## 5. `HashSet<T>` / `BTreeSet<T>` — tập hợp không trùng lặp

```rust
use std::collections::HashSet;

let mut seen: HashSet<u32> = HashSet::new();
seen.insert(1);
let is_new = seen.insert(1); // false — đã tồn tại

let a: HashSet<i32> = [1, 2, 3].into_iter().collect();
let b: HashSet<i32> = [2, 3, 4].into_iter().collect();
let common: HashSet<_> = a.intersection(&b).collect(); // {2, 3}
```

Tương đương `HashSet`/`TreeSet` của Java, kèm sẵn các phép toán tập hợp (`union`, `intersection`, `difference`).

Kết quả thật (đã sắp để ổn định): `intersection = [2,3]`, `union = [1,2,3,4]`, `difference(a−b) = [1]`; `insert` trả `true` lần đầu, `false` lần sau (idiom **"đã thấy chưa?"** — một lần băm thay cho `contains` + `insert`).

---

## 6. `BinaryHeap<T>` — Priority Queue, thay `PriorityQueue`

```rust
use std::collections::BinaryHeap;

let mut heap = BinaryHeap::new();
heap.push(3);
heap.push(1);
heap.push(5);
while let Some(max) = heap.pop() {
    println!("{max}"); // 5, 3, 1 — max-heap mặc định
}
```

Mặc định là **max-heap**. Muốn min-heap: bọc giá trị bằng `std::cmp::Reverse`.

```rust
use std::cmp::Reverse;
let mut min_heap = BinaryHeap::new();
min_heap.push(Reverse(3));
min_heap.push(Reverse(1));
// pop() ra Reverse(1) trước — nhỏ nhất trước
```

**Bên trong:** heap nhị phân lưu trên một `Vec`; `push`/`pop` O(log n), `peek` O(1). **Không duyệt theo thứ tự ưu tiên** (iter là thứ tự nội bộ); muốn danh sách đã sắp: `into_sorted_vec()` (tăng dần). Phần tử cần `Ord` — **`f64` không dùng được** (`E0277: f64: Ord`) → bọc newtype có `Ord` (so sánh `total_cmp`) hoặc dùng số nguyên đơn vị nhỏ nhất.

### 6.1 Top-k nhỏ nhất (đã chạy thật)

```rust
fn k_smallest(v: &[i32], k: usize) -> Vec<i32> {
    let mut h = BinaryHeap::new();            // max-heap giữ k phần tử nhỏ nhất
    for &x in v { h.push(x); if h.len() > k { h.pop(); } }
    h.into_sorted_vec()
}
// k_smallest(&[9,4,7,1,8,2], 3) == [1, 2, 4]    — O(n log k), bộ nhớ O(k)
```

### 6.2 Thứ tự tùy biến: Dijkstra (đã chạy thật)

Heap lấy **lớn nhất**, nên để lấy chi phí **nhỏ nhất** ta đảo `Ord`:

```rust
#[derive(Copy, Clone, Eq, PartialEq)]
struct State { cost: u32, node: usize }
impl Ord for State {
    fn cmp(&self, o: &Self) -> Ordering { o.cost.cmp(&self.cost).then_with(|| self.node.cmp(&o.node)) }
}
impl PartialOrd for State { fn partial_cmp(&self, o: &Self) -> Option<Ordering> { Some(self.cmp(o)) } }

fn dijkstra(adj: &Vec<Vec<(usize, u32)>>, s: usize) -> Vec<Option<u32>> {
    let mut dist = vec![None; adj.len()];
    let mut h = BinaryHeap::new();
    dist[s] = Some(0); h.push(State { cost: 0, node: s });
    while let Some(State { cost, node }) = h.pop() {
        if let Some(d) = dist[node] && cost > d { continue; }        // bỏ entry cũ (lazy deletion), let chain
        for &(nx, w) in &adj[node] {
            let nc = cost + w;
            if dist[nx].is_none_or(|d| nc < d) { dist[nx] = Some(nc); h.push(State { cost: nc, node: nx }); }
        }
    }
    dist
}
// Đồ thị 0→1(4), 0→2(1), 1→3(1), 2→1(2), 2→3(5), nút 4 cô lập:
// dijkstra(&adj, 0) == [Some(0), Some(3), Some(1), Some(4), None]
```

Lưu ý ba chi tiết thiết kế: `Ord` **phải nhất quán** với `Eq` (đã `derive` cả hai + `then_with`); `BinaryHeap` **không có `decrease_key`** nên ta "xóa lười" bằng cách bỏ qua entry cũ; chi phí `u32` không thể `f64` (vì `Ord`).

---

## 7. Entry API — pattern "upsert" quan trọng nhất của `HashMap`

Đây là thứ bạn sẽ dùng liên tục nhưng Bài 4 chỉ nhắc sơ. Thay vì check-rồi-insert (2 lần lookup, và dễ sai với borrow checker):

```rust
use std::collections::HashMap;
let mut word_count: HashMap<String, i32> = HashMap::new();

for word in "the quick brown fox the lazy dog the".split_whitespace() {
    // Cách sai/dài dòng (Java-style check-then-act):
    // if word_count.contains_key(word) { *word_count.get_mut(word).unwrap() += 1; }
    // else { word_count.insert(word.to_string(), 1); }

    // Cách đúng, idiomatic — 1 lần lookup duy nhất:
    *word_count.entry(word.to_string()).or_insert(0) += 1;
}

// or_insert_with khi giá trị mặc định cần tính toán (lazy, tránh alloc thừa)
word_count.entry("new".into()).or_insert_with(|| compute_default());

// and_modify để tách rõ "nếu có thì sửa, nếu không thì tạo mới"
word_count.entry("the".into())
    .and_modify(|c| *c += 10)
    .or_insert(1);
```

`entry()` giải quyết đúng vấn đề mà Java dev hay gặp: check-then-act trên map không atomic và tốn 2 lần hash lookup. Rust cho bạn 1 API vừa an toàn với borrow checker, vừa chỉ 1 lần lookup.

### 7.1 `Entry` thực chất là một enum

```rust
use std::collections::hash_map::Entry;
match m.entry("k".into()) {
    Entry::Vacant(e)       => { e.insert(1); }          // chưa có: chèn
    Entry::Occupied(mut e) => { *e.get_mut() += 1; }    // đã có: sửa tại chỗ
}
// gọi hai lần ⇒ {"k": 2}   (đã chạy thật)
```

Dùng dạng `match` khi hai nhánh cần **logic khác nhau phức tạp** (ví dụ chèn mà kèm validate). Với **gom nhóm**: `entry(key).or_default().push(x)` (hoặc `.or_insert_with(Vec::new)`):

```rust
for (name, score) in [("a", 1), ("b", 2), ("a", 3)] {
    grp.entry(name.to_string()).or_insert_with(Vec::new).push(score);
}
// {"a": [1, 3], "b": [2]}
```

### 7.2 Hai thao tác hiện đại hữu ích

```rust
// Lấy hai &mut khác key CÙNG LÚC (get_mut hai lần bị E0499) — đã chạy thật: đổi chỗ giá trị a↔b
if let [Some(x), Some(y)] = hm.get_disjoint_mut(["a", "b"]) { std::mem::swap(x, y); }
// {"a": 1, "b": 2} → {"a": 2, "b": 1}
// Xóa theo điều kiện: hm.retain(|_, v| *v > 0);
```

---

## 8. Bảng so sánh chọn Collection

| Cần gì | Collection | Big-O insert/lookup | Java tương đương |
|---|---|---|---|
| Danh sách, index truy cập | `Vec<T>` | O(1) amortized push / O(1) index | `ArrayList` |
| Thêm/xóa cả 2 đầu | `VecDeque<T>` | O(1) amortized | `ArrayDeque` |
| Key-value, không cần thứ tự | `HashMap<K,V>` | O(1) trung bình | `HashMap` |
| Key-value, cần thứ tự/range | `BTreeMap<K,V>` | O(log n) | `TreeMap` |
| Tập hợp, không trùng | `HashSet<T>` | O(1) trung bình | `HashSet` |
| Tập hợp, cần thứ tự | `BTreeSet<T>` | O(log n) | `TreeSet` |
| Lấy max/min liên tục | `BinaryHeap<T>` | O(log n) push/pop | `PriorityQueue` |
| Danh sách liên kết | `LinkedList<T>` | O(1) hai đầu, **không** index | `LinkedList` (hiếm khi đúng) |

Điều kiện trait cho key/phần tử:

| Collection | Cần trait |
|---|---|
| `HashMap`/`HashSet` key | `Eq + Hash` (nhất quán — Bài 3c) |
| `BTreeMap`/`BTreeSet` key, `BinaryHeap` | `Ord` |
| `Vec::sort`, `binary_search` | `Ord` (`f64`: dùng `sort_by(f64::total_cmp)`) |

---

## 9. Thực chiến PDMS: gom hồ sơ theo trạng thái, hàng đợi xử lý, top-k

```rust
// 1) Gom hồ sơ theo trạng thái để thống kê dashboard (thứ tự hiển thị ổn định → BTreeMap)
let mut by_status: BTreeMap<DocStatus, Vec<DocId>> = BTreeMap::new();   // DocStatus: Ord (derive theo thứ tự variant)
for d in &docs { by_status.entry(d.status).or_default().push(d.id); }

// 2) Hàng đợi công việc quét/OCR theo FIFO (đầu ra/vào đều O(1))
let mut jobs: VecDeque<ScanJob> = VecDeque::new();   // push_back khi nhận, pop_front khi worker rảnh

// 3) 100 hồ sơ nhiều trang nhất trong 10^6 hồ sơ: heap kích thước k, không sort toàn bộ
//    giữ BinaryHeap<Reverse<(pages, id)>> kích thước 100 → O(n log 100)

// 4) Khử trùng lặp mã hồ sơ khi import
let mut seen = HashSet::new();
let unique: Vec<_> = rows.into_iter().filter(|r| seen.insert(r.code.clone())).collect(); // insert trả false nếu đã có
```

Điểm rút ra: chọn **`BTreeMap`** khi đầu ra phải có thứ tự ổn định (báo cáo, test snapshot) — tránh bug "test thỉnh thoảng đỏ" do thứ tự `HashMap` đổi mỗi lần chạy. *(Đoạn mã mục này minh họa — các kiểu `DocStatus`, `DocId`, `ScanJob` là giả định, chưa compile nguyên khối.)*

---

## 10. Java / Go mapping

| Khái niệm | Java | Go | Rust |
|---|---|---|---|
| Mảng động | `ArrayList` | slice `[]T` + `append` | `Vec<T>` |
| Deque | `ArrayDeque` | không có sẵn (tự dùng slice/`container/list`) | `VecDeque<T>` |
| Map băm | `HashMap` (thứ tự theo bucket, ổn định cho cùng dữ liệu) | `map[K]V` (duyệt **ngẫu nhiên có chủ đích**) | `HashMap` (duyệt không ổn định, seed ngẫu nhiên) |
| Map có thứ tự | `TreeMap` | không có sẵn | `BTreeMap` |
| Heap | `PriorityQueue` (min-heap) | `container/heap` (tự cài interface) | `BinaryHeap` (**max**-heap; `Reverse` để min) |
| Sửa trong lúc duyệt | `ConcurrentModificationException` (runtime) | cho phép (hành vi tùy) | **không biên dịch** (`E0502`) |
| Upsert | `merge` / `computeIfAbsent` | `m[k]++` (zero value) | `entry().or_insert…` |

> [!info] Khác biệt `PriorityQueue` ↔ `BinaryHeap`
> Java `PriorityQueue` là **min**-heap theo `Comparator`; Rust `BinaryHeap` là **max**-heap theo `Ord`. Chuyển code Java sang Rust dễ **đảo ngược** thứ tự nếu quên `Reverse`.

---

## 11. Pitfalls — lỗi compiler → nguyên nhân → cách sửa

(Thông báo lấy từ lần chạy thật trên 1.97.0.)

| Lỗi compiler | Nguyên nhân | Cách sửa |
|---|---|---|
| `E0502: cannot borrow v as mutable because also borrowed as immutable` (push trong `for x in &v`) | Sửa collection khi đang duyệt | Gom thay đổi vào vec tạm rồi áp dụng; hoặc `retain`/`extract_if`; hoặc duyệt theo chỉ số |
| `E0502` khi `let r = m.get(&1).unwrap(); m.insert(…); use(r)` | `r` mượn `m` còn sống lúc `insert` | Clone giá trị ra, hoặc thu hẹp phạm vi `r` |
| `E0499: cannot borrow m as mutable more than once` (hai `get_mut`) | Hai `&mut` cùng map | `get_disjoint_mut`, hoặc tách hai bước |
| `E0594: cannot assign to data in a & reference` (`*m.get(k).unwrap() += 1`) | `get` trả `&V` | Dùng `get_mut` hoặc `entry` |
| `E0277: f64: Ord` (`BTreeMap`/`BinaryHeap`/`Vec::sort` với `f64`) | `f64` chỉ `PartialOrd` (NaN) | `sort_by(f64::total_cmp)`; newtype có `Ord`; hoặc số nguyên |
| `E0277: P: Hash is not satisfied` (`HashSet<P>`) | Thiếu `Hash` | `#[derive(PartialEq, Eq, Hash)]` |
| `E0277: [T] cannot be indexed by i32` | Index phải `usize` | `v[i as usize]` sau khi kiểm `i >= 0` (hoặc `usize::try_from(i)`) |
| `E0502` khi `println!("{:?} {:?}", q, q.pop_front())` | Đối số format mượn `q` đồng thời `&mut` | Tách thành hai câu lệnh |

> [!bug] Cạm bẫy `HashMap` trong test
> Assert/in trực tiếp `HashMap` là nguồn "flaky test" (thứ tự đổi mỗi lần). Sắp xếp trước (`let mut v: Vec<_> = m.iter().collect(); v.sort();`) hoặc dùng `BTreeMap` cho đầu ra.

---

## 12. Performance

- **`Vec::remove(0)` là O(n)** (dịch cả mảng) — đo thật ≈ 360 ms cho 100k lần ở trên; dùng `VecDeque` khi cần lấy từ đầu. `swap_remove(i)` O(1) nếu **không cần giữ thứ tự**.
- **`push` amortized O(1)** nhưng có lần O(n); `with_capacity` khi biết trước kích thước giảm tái cấp phát.
- **`entry` một lần băm** so với `contains_key` + `insert` + `get_mut` (ba lần). Ở micro-bench trên (100k thao tác, 1 000 khóa, một lần chạy, nhiễu): check-then-act ≈ 1,8 ms so với `entry` ≈ 0,9 ms — cùng bậc, `entry` nhanh hơn ≈ 2×; số tuyệt đối **không** ngoại suy được.
- **`HashMap`** mặc định dùng hasher chống HashDoS (SipHash-based) — an toàn, không nhanh nhất; hasher nhanh hơn chỉ cho key **nội bộ tin cậy** và sau khi đo.
- **`BTreeMap`** O(log n) nhưng **thân thiện cache** (nhiều khóa mỗi nút) — với n nhỏ-vừa có thể ngang/nhanh hơn `HashMap`; chỉ đo mới biết.
- **`BinaryHeap`**: top-k bằng heap kích thước k là O(n log k) — rẻ hơn sort toàn bộ O(n log n) khi k ≪ n.
- Tránh `.clone()` key chỉ để tra cứu: dùng `&str` với `HashMap<String, _>` (nhờ `Borrow<str>`, Bài 3c).

Cách đo: `criterion`/`divan`, build `--release`, dữ liệu gần thực tế; đừng tin một lần chạy.

---

## 13. Modern Rust note

| Cách cũ | Cách mới | Ghi chú |
|---|---|---|
| Vòng `while i < v.len() { if cond { v.remove(i); } else { i += 1; } }` | `v.retain(|x| …)` / `v.extract_if(.., pred)` | Tránh O(n²) và lỗi chỉ số; `extract_if` lấy phần tử bị loại ra |
| `if let Some(d) = x { if cond { … } }` | `if let Some(d) = x && cond { … }` | Let chains (1.88, Edition 2024) — ví dụ Dijkstra |
| `x.map_or(true, \|d\| p(d))` | `x.is_none_or(\|d\| p(d))` | `is_none_or` có từ 1.82 (đã compile trên 1.97) |
| Hai lần `get_mut` bằng `unsafe`/`remove`-rồi-`insert` | `get_disjoint_mut` | Đã compile trên 1.97; mốc version chưa tra |
| Gom nhóm liền kề bằng vòng tay | `slice::chunk_by` | Đã compile trên 1.97 |

---

## 14. Bài tập

### Tầng 1 — Nhớ
1. Vì sao `Vec::push` là O(1) *khấu hao* mà không phải O(1) tuyệt đối?
2. `BinaryHeap` là max-heap hay min-heap? Làm sao đảo?
3. Liệt kê trait mà key của `HashMap` và `BTreeMap` cần.

### Tầng 2 — Hiểu
4. Giải thích vì sao `for x in &v { v.push(*x); }` không biên dịch, và nó tương ứng lỗi runtime nào ở Java.
5. Vì sao `Dijkstra` ở mục 6.2 cần `if cost > d { continue; }`? Điều gì xảy ra nếu bỏ?
6. Khi nào `BTreeMap` có thể nhanh hơn `HashMap` dù O(log n)?

### Tầng 3 — Áp dụng
7. *(bài tập gốc)* Dùng `entry().or_insert_with(Vec::new)` để group một `Vec<(String, i32)>` (tên, điểm) thành `HashMap<String, Vec<i32>>` (gom điểm theo tên).
8. *(bài tập gốc)* Viết hàm dùng `BinaryHeap<Reverse<i32>>` để tìm k số nhỏ nhất trong một `Vec<i32>`.
9. *(bài tập gốc)* So sánh: dùng `BTreeMap` in ra bảng xếp hạng theo alphabet tên, rồi thử thay bằng `HashMap` xem thứ tự output có ổn định giữa 2 lần chạy không.
10. Viết `fn dedup_keep_order(v: Vec<String>) -> Vec<String>` giữ thứ tự xuất hiện đầu, dùng `HashSet::insert`.
11. Cài hàng đợi ưu tiên cho job OCR theo `(priority: u8, created_at)`: ưu tiên cao trước, cùng ưu tiên thì job cũ trước (FIFO). Dùng `BinaryHeap` + `Ord` tự cài; viết test chứng minh thứ tự.
12. Đo (`divan`/`criterion` hoặc `Instant` trong release) `Vec::remove(0)` vs `VecDeque::pop_front` với n = 10 000, 100 000; vẽ nhanh bảng và nhận xét tăng trưởng.

<details>
<summary>Gợi ý đáp án</summary>

1. Phần lớn `push` là O(1), nhưng khi đầy phải cấp phát lớn hơn rồi chuyển phần tử — O(n); chia đều cho nhiều lần `push` ⇒ trung bình O(1).
2. Max-heap; bọc `Reverse(x)`.
3. `Eq + Hash` cho `HashMap`; `Ord` cho `BTreeMap`.
4. `push` có thể tái cấp phát khiến iterator treo ⇒ `E0502`; Java báo `ConcurrentModificationException` lúc chạy.
5. Heap có thể chứa nhiều entry cũ cho cùng nút (không có `decrease_key`); bỏ kiểm tra vẫn đúng kết quả nhưng xử lý lại các cạnh thừa ⇒ chậm hơn.
6. n nhỏ/vừa và truy cập theo thứ tự/lân cận (cache), hoặc hashing đắt (key dài).
7. `for (n, s) in rows { g.entry(n).or_insert_with(Vec::new).push(s); }`
8. Xem `k_smallest` (mục 6.1); dùng `Reverse` nếu muốn heap min và lấy `k` lần `pop`.
9. `HashMap` đổi thứ tự giữa các lần chạy; `BTreeMap` ổn định.
10. `v.into_iter().filter(|s| seen.insert(s.clone())).collect()`.
11. `struct Job { prio: u8, seq: u64 }` với `cmp`: `self.prio.cmp(&o.prio).then(o.seq.cmp(&self.seq))` (seq nhỏ hơn = lớn hơn trong max-heap).
12. Kỳ vọng `remove(0)` tăng ≈ bình phương theo n; `pop_front` ≈ tuyến tính.
</details>

### Tự kiểm tra
- [ ] Tôi chọn được collection từ cây quyết định ở mục 1 cho một bài toán mới.
- [ ] Tôi giải thích được vì sao Rust không cần `ConcurrentModificationException`.
- [ ] Tôi dùng được `entry`, `retain`/`extract_if`, `Reverse` và biết `BinaryHeap` là max-heap.
- [ ] Tôi biết `HashMap` không có thứ tự ổn định và hậu quả với test/đầu ra.

---

## 🔗 Liên quan
- ← [[Rust-Zero-To-Hero/Bai-4-Error-Handling-Collections|Bài 4]] · → [[Rust-Zero-To-Hero/Bai-4c-String-Numeric-Internals|Bài 4c: String & Numeric Internals]]
- [[Rust-Zero-To-Hero/Bai-3c-Standard-Traits-Conversions|Bài 3c]] — `Eq`/`Hash`/`Ord`, `Borrow`
- [[Rust-Zero-To-Hero/Bai-8b-Cache-Eviction-Policies|Bài 8b: Cache Eviction Policies]] — dùng `HashMap` + danh sách/heap
- [[Rust-Zero-To-Hero/Bai-60-Edition-2024-Modern-Rust-Idioms|Bài 60]] — let chains · [[Rust-Zero-To-Hero/Bai-61-Rust-1.98-to-1.100-Deep-Dive|Bài 61]]
