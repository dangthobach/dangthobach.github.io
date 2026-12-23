import { Root as HTMLRoot, Element } from "hast"
import { toString } from "hast-util-to-string"
import { visit, EXIT } from "unist-util-visit"
import { QuartzTransformerPlugin } from "../types"

/**
 * Stores the first H1 and the first real paragraph, so listings can show a readable
 * title and excerpt instead of the file name and the raw start of the page.
 */
export const HeadingTitle: QuartzTransformerPlugin = () => ({
  name: "HeadingTitle",
  htmlPlugins() {
    return [
      () => (tree: HTMLRoot, file) => {
        visit(tree, "element", (node: Element) => {
          if (node.tagName === "h1") file.data.heading ??= toString(node).trim()
          if (node.tagName === "p") {
            const text = toString(node).replace(/\s+/g, " ").trim()
            if (text.length >= 80) file.data.lede ??= text
          }
          if (file.data.heading && file.data.lede) return EXIT
        })
      },
    ]
  },
})

declare module "vfile" {
  interface DataMap {
    heading: string
    lede: string
  }
}
