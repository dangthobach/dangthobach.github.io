const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()

document.addEventListener("nav", () => {
  const root = document.querySelector<HTMLElement>(".blog-home")
  if (!root) return

  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const all = <T extends HTMLElement>(selector: string, from: ParentNode = root) =>
    Array.from(from.querySelectorAll<T>(selector))

  const input = $<HTMLInputElement>(".bh-query")
  const expand = $<HTMLButtonElement>(".bh-expand")
  const chips = all<HTMLButtonElement>(".bh-areas button")
  const rows = all(".bh-topic li").map((el) => ({ el, text: fold(el.dataset.search ?? "") }))
  const matches = new Map(rows.map((r) => [r.el, true]))
  let area = ""

  const syncExpand = () => {
    const open = all<HTMLDetailsElement>("details").every((d) => d.open)
    expand.textContent = open ? "Thu gọn" : "Mở tất cả"
  }

  const apply = () => {
    const terms = fold(input.value).split(/\s+/).filter(Boolean)
    for (const row of rows) {
      const ok = terms.every((term) => row.text.includes(term))
      row.el.hidden = !ok
      matches.set(row.el, ok)
    }
    let total = 0
    for (const section of all(".bh-area")) {
      const inArea = !area || section.dataset.area === area
      let visible = 0
      for (const topic of all(".bh-topic", section)) {
        const found = all("li", topic).filter((li) => matches.get(li)).length
        topic.hidden = found === 0
        if (terms.length) topic.querySelector("details")!.open = true
        visible += found
      }
      section.hidden = !inArea || visible === 0
      if (!section.hidden) total += visible
    }
    const filtering = terms.length > 0 || area !== ""
    $(".bh-highlights").hidden = filtering
    $(".bh-status").textContent = filtering ? `${total} bài khớp` : ""
    $(".bh-empty").hidden = total > 0
    expand.hidden = total === 0
    syncExpand()
  }

  const collapse = () => all<HTMLDetailsElement>("details").forEach((d) => (d.open = false))

  const onInput = () => {
    if (!input.value.trim()) collapse()
    apply()
  }
  const reset = () => {
    input.value = ""
    area = ""
    chips.forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.area === "")))
    collapse()
    apply()
    input.focus()
  }
  const onClick = (event: Event) => {
    const button = (event.target as HTMLElement).closest("button")
    if (!button) return
    if (button.classList.contains("bh-reset")) return reset()
    if (button === expand) {
      const open = expand.textContent === "Mở tất cả"
      all<HTMLDetailsElement>("details").forEach((d) => (d.open = open))
      return syncExpand()
    }
    if (button.dataset.area !== undefined) {
      area = button.dataset.area
      chips.forEach((c) => c.setAttribute("aria-pressed", String(c === button)))
      apply()
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && input.value) {
      event.preventDefault()
      input.value = ""
      onInput()
    }
  }

  input.addEventListener("input", onInput)
  input.addEventListener("keydown", onKey)
  root.addEventListener("click", onClick)
  root.addEventListener("toggle", syncExpand, true)
  window.addCleanup(() => {
    input.removeEventListener("input", onInput)
    input.removeEventListener("keydown", onKey)
    root.removeEventListener("click", onClick)
    root.removeEventListener("toggle", syncExpand, true)
  })

  apply()
})
