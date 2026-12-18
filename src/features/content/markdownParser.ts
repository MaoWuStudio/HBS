// SPDX-License-Identifier: MPL-2.0
import type { Root } from 'mdast'
import { unified, type PluggableList } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkStrikethrough from 'remark-cjk-friendly-gfm-strikethrough'
import remarkMath from 'remark-math'
import remarkFrontmatter from 'remark-frontmatter'
import { remarkMarkdownSyntax } from './markdownSyntax'

export const markdownRemarkPlugins: PluggableList = [remarkGfm, remarkCjkFriendly, remarkCjkStrikethrough, [remarkMath, { singleDollarTextMath: false }], remarkMarkdownSyntax]

/** Parse only: the renderer still owns transforms, sanitizing and scene interactions. */
export function parseMarkdownSyntax(text: string, filePreview: boolean): Root {
  const parser = unified().use(remarkParse).use(markdownRemarkPlugins)
  if (filePreview) parser.use(remarkFrontmatter, ['yaml', 'toml'])
  return parser.parse(text)
}
