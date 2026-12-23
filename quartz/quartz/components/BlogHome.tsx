import { FullSlug, resolveRelative } from "../util/path"
import { formatDate, getDate } from "./Date"
import { QuartzPluginData } from "../plugins/vfile"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "./types"
import style from "./styles/blogHome.scss"
// @ts-ignore
import script from "./scripts/blogHome.inline"

// Folder -> topic. A folder missing here still shows up under "Khác".
const areas = [
  {
    id: "languages",
    name: "Ngôn ngữ và framework",
    topics: {
      "Rust-Zero-To-Hero": ["Rust Zero to Hero", "Ownership, async, Axum, SQLx đến production"],
      "Go-Zero-To-Hero": ["Go Zero to Hero", "Goroutine, net/http, framework và runtime"],
      "JVM-Frameworks-2026": ["JVM Frameworks", "Quarkus, Micronaut, Vert.x, RxJava"],
    },
  },
  {
    id: "architecture",
    name: "Kiến trúc và hệ phân tán",
    topics: {
      "Deep-Research-Articles": ["Deep Research", "Index, Kafka, export lớn, khoá và idempotency"],
      "Microservices-Patterns": ["Microservices Patterns", "Consistency, giao tiếp, độ tin cậy"],
      "Go-Microservices-Mastery": ["Go Microservices", "Dựng một hệ thống từ đầu đến production"],
      "BPMP-Platform": ["BPMP Platform", "Kiến trúc workflow engine"],
      "Design-Patterns-Go": ["Design Patterns với Go", "Creational, structural, behavioral"],
      "Design-Patterns-Rust": ["Design Patterns với Rust", "Creational, structural, behavioral"],
    },
  },
  {
    id: "data",
    name: "Dữ liệu và hiệu năng",
    topics: {
      "Database-Patterns": ["Database Patterns", "ID, index, migration, persistence"],
      "Performance-System-Programming": ["Performance và hệ thống", "Storage engine và Wasm"],
      "Apache-Fory": ["Apache Fory", "Serialization và cơ chế bên trong"],
    },
  },
  {
    id: "frontend",
    name: "Frontend",
    topics: {
      "Angular-Latest-Series": ["Angular", "Từ component đến bản cập nhật mới"],
      "React-Latest-Series": ["React", "State, hooks, compiler"],
      "SolidJS-Series": ["SolidJS", "Reactivity và store"],
    },
  },
  {
    id: "other",
    name: "Khác",
    topics: {
      concepts: ["Core Concepts", "Ghi chú khái niệm độc lập"],
      _moc: ["Bản đồ kiến thức", "Mục lục theo chủ đề"],
    },
  },
] as const

const skipped = ["index", "HOME"]
const hubName =
  /^(00[-_ ](?!.*Log)|.*(Roadmap|Overview|Lộ-trình-Tổng-quan|Series-Hub|MOC-)|README$)/i
const naturally = (a: string, b: string) =>
  a.localeCompare(b, "vi", { numeric: true, sensitivity: "base" })

export default (() => {
  const BlogHome: QuartzComponent = ({ allFiles, fileData, cfg }: QuartzComponentProps) => {
    const posts = allFiles
      .filter((page) => {
        const slug = page.slug ?? ""
        return !skipped.includes(slug) && !slug.startsWith("tags/") && !/(^|\/)index$/.test(slug)
      })
      .map((page: QuartzPluginData) => {
        const slug = page.slug!
        const parts = slug.split("/")
        const file = parts[parts.length - 1]
        const folder = parts.length > 1 ? parts[0] : ""
        const fm = page.frontmatter?.title
        const stem = page.filePath?.split("/").pop()?.replace(/\.md$/, "")
        const title = fm && fm !== stem ? fm : page.heading || (fm ?? file).replaceAll("-", " ")
        const date = page.dates ? getDate(cfg, page) : undefined
        return {
          slug,
          file,
          folder,
          title,
          date,
          tags: page.frontmatter?.tags ?? [],
          lede: page.lede,
          minutes: Math.max(1, Math.round((page.text?.split(/\s+/).length ?? 0) / 220)),
          href: resolveRelative(fileData.slug!, slug as FullSlug),
        }
      })

    const known = new Set<string>(areas.flatMap((area) => Object.keys(area.topics)))
    const grouped = areas.map((area) => {
      const entries: [string, readonly string[]][] = Object.entries(area.topics)
      if (area.id === "other") {
        const extra = [...new Set(posts.map((p) => p.folder).filter((f) => !known.has(f)))]
        entries.push(...extra.map((f): [string, string[]] => [f, [f || "Ghi chú lẻ", ""]]))
      }
      const topics = entries
        .map(([folder, [name, summary]]) => {
          const items = posts
            .filter((p) => p.folder === folder)
            .sort((a, b) => naturally(a.slug, b.slug))
          const start = items.find((p) => hubName.test(p.file)) ?? items[0]
          return { folder, name, summary, items, start }
        })
        .filter((topic) => topic.items.length > 0)
      return { id: area.id, name: area.name, topics }
    })

    const newest = [...posts].sort(
      (a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0) || naturally(b.slug, a.slug),
    )
    const research = newest.filter((p) => p.folder === "Deep-Research-Articles")
    // At most two per topic, so one bulk update does not fill the whole list.
    const perTopic = new Map<string, number>()
    const recent = newest
      .filter((p) => {
        const seen = perTopic.get(p.folder) ?? 0
        perTopic.set(p.folder, seen + 1)
        return p.folder !== "Deep-Research-Articles" && p.folder !== "_moc" && seen < 2
      })
      .slice(0, 6)

    const day = (date?: Date) =>
      date && <time datetime={date.toISOString()}>{formatDate(date, "vi-VN" as never)}</time>

    const [lead, ...others] = research
    const keywords = (tags: string[]) =>
      tags
        .filter((tag) => tag !== "deep-research")
        .slice(0, 3)
        .map((tag) => <span>{tag.replaceAll("-", " ")}</span>)

    // Topic name and area of a post, used to colour-code the recent cards.
    const topicOf = new Map(
      grouped.flatMap((area) =>
        area.topics.map((t) => [t.folder, { area: area.id, name: t.name }] as const),
      ),
    )

    return (
      <article class="blog-home">
        <div class="bh-intro">
          <h1>Bach — Engineering Knowledge Base</h1>
          <p>
            {posts.length} bài viết về backend, hệ phân tán, dữ liệu và frontend. Chọn một chủ đề để
            bắt đầu, hoặc gõ để tìm.
          </p>
        </div>

        <div class="bh-controls" role="search">
          <input
            type="search"
            class="bh-query"
            placeholder="Tìm theo tên bài, chủ đề hoặc tag (ví dụ: kafka, khoá, axum)"
            aria-label="Lọc bài viết"
            autocomplete="off"
          />
          <div class="bh-areas" role="group" aria-label="Lọc theo lĩnh vực">
            <button type="button" data-area="" aria-pressed="true">
              Tất cả
            </button>
            {grouped.map((area) => (
              <button type="button" data-area={area.id} aria-pressed="false">
                {area.name}
              </button>
            ))}
          </div>
        </div>

        <div class="bh-highlights">
          {lead && (
            <section class="bh-spotlight" aria-labelledby="bh-research">
              <a class="internal bh-lead" href={lead.href}>
                <h2 id="bh-research">Deep research</h2>
                <strong>{lead.title}</strong>
                {lead.lede && <span class="bh-lede">{lead.lede}</span>}
                <span class="bh-lead-foot">
                  <span class="bh-cta">Đọc bài này</span>
                  <span>{lead.minutes} phút đọc</span>
                  {day(lead.date)}
                </span>
              </a>
              <ul class="bh-more">
                {others.map((post) => (
                  <li>
                    <a class="internal" href={post.href}>
                      <strong>{post.title}</strong>
                      <span class="bh-keywords">{keywords(post.tags)}</span>
                      <span class="bh-minutes">{post.minutes} phút</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {recent.length > 0 && (
            <section class="bh-recent" aria-labelledby="bh-recent">
              <h2 id="bh-recent">Mới cập nhật</h2>
              <ul>
                {recent.map((post) => (
                  <li data-tone={topicOf.get(post.folder)?.area ?? "other"}>
                    <a class="internal" href={post.href}>
                      <span class="bh-tone">{topicOf.get(post.folder)?.name}</span>
                      <strong>{post.title}</strong>
                      {post.lede && <span class="bh-lede">{post.lede}</span>}
                      <span class="bh-meta">
                        {day(post.date)}
                        <span>{post.minutes} phút đọc</span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <div class="bh-library-head">
          <h2>Tất cả bài viết</h2>
          <span class="bh-status" role="status"></span>
          <button type="button" class="bh-expand">
            Mở tất cả
          </button>
        </div>

        {grouped.map((area) => (
          <section class="bh-area" data-area={area.id} data-tone={area.id}>
            <h3>{area.name}</h3>
            {area.topics.map((topic) => (
              <div class="bh-topic">
                <details>
                  <summary>
                    <span class="bh-name">{topic.name}</span>
                    <span class="bh-summary">{topic.summary}</span>
                    <span class="bh-count">{topic.items.length} bài</span>
                  </summary>
                  <ol>
                    {topic.items.map((post) => (
                      <li data-search={[post.title, post.file, topic.name, ...post.tags].join(" ")}>
                        <a class="internal" href={post.href}>
                          {post.title}
                        </a>
                        {day(post.date)}
                      </li>
                    ))}
                  </ol>
                </details>
                <a
                  class="internal bh-start"
                  href={topic.start.href}
                  aria-label={`Bắt đầu đọc ${topic.name}: ${topic.start.title}`}
                >
                  Bắt đầu đọc
                </a>
              </div>
            ))}
          </section>
        ))}

        <div class="bh-empty" hidden>
          <p>Không có bài viết nào khớp.</p>
          <button type="button" class="bh-reset">
            Xoá bộ lọc
          </button>
        </div>
      </article>
    )
  }

  BlogHome.css = style
  BlogHome.afterDOMLoaded = script
  return BlogHome
}) satisfies QuartzComponentConstructor
