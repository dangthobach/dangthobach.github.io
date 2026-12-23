import { ComponentChildren } from "preact"
import { htmlToJsx } from "../../util/jsx"
import BlogHome from "../BlogHome"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "../types"

const Home = BlogHome()

const Content: QuartzComponent = (props: QuartzComponentProps) => {
  const { fileData, tree } = props
  // The home page is generated from the whole vault, so it survives `sync-knowledge`
  // overwriting content/index.md.
  if (fileData.slug === "index") return <Home {...props} />

  const content = htmlToJsx(fileData.filePath!, tree) as ComponentChildren
  const classes: string[] = fileData.frontmatter?.cssclasses ?? []
  const classString = ["popover-hint", ...classes].join(" ")
  return <article class={classString}>{content}</article>
}

Content.css = Home.css
Content.afterDOMLoaded = Home.afterDOMLoaded

export default (() => Content) satisfies QuartzComponentConstructor
