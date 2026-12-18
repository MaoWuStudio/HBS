// SPDX-License-Identifier: MPL-2.0
import type { RootContent } from 'mdast'
import { parseMarkdownSyntax } from '@/features/content/markdownParser'

export interface MarkdownDocumentEditBlock {
  start: number
  end: number
  kind: RootContent['type']
  language?: string
}

/** Edit the original source range, including its delimiters, without serializing the AST. */
export function getMarkdownDocumentEditBlocks(markdown: string): MarkdownDocumentEditBlock[] {
  const tree = parseMarkdownSyntax(markdown, false)
  if (!tree.children.length) return [{ start: 0, end: markdown.length, kind: 'paragraph' }]
  return tree.children.map((node) => ({
    start: node.position!.start.offset!,
    end: node.position!.end.offset!,
    kind: node.type,
    ...(node.type === 'code' && node.lang ? { language: node.lang } : {}),
  }))
}

/** Textareas normalize line endings; replace only their changed source range. */
export function replaceMarkdownDocumentBlock(
  markdown: string,
  block: Pick<MarkdownDocumentEditBlock, 'start' | 'end'>,
  textareaValue: string,
): string {
  const original = markdown.slice(block.start, block.end)
  const before = original.replace(/\r\n?/gu, '\n')
  const after = textareaValue.replace(/\r\n?/gu, '\n')
  if (before === after) return markdown

  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix += 1

  const rawOffset = (logicalOffset: number) => {
    let raw = 0
    for (let logical = 0; logical < logicalOffset; logical += 1) {
      raw += original[raw] === '\r' && original[raw + 1] === '\n' ? 2 : 1
    }
    return raw
  }
  const ending = original.match(/\r\n|\r|\n/u)?.[0] ?? markdown.match(/\r\n|\r|\n/u)?.[0] ?? '\n'
  const replacement = after.slice(prefix, after.length - suffix).replace(/\n/gu, ending)
  return markdown.slice(0, block.start + rawOffset(prefix)) + replacement
    + markdown.slice(block.start + rawOffset(before.length - suffix))
}

/** Reorder whole source ranges while keeping every delimiter and the original gaps. */
export function moveMarkdownDocumentBlock(markdown: string, from: number, to: number): string {
  const blocks = getMarkdownDocumentEditBlocks(markdown)
  const start = blocks.findIndex(block => block.start === from)
  const target = blocks.findIndex(block => block.start === to)
  if (start < 0 || target < 0 || start === target) return markdown
  const contents = blocks.map(block => markdown.slice(block.start, block.end))
  contents.splice(target, 0, contents.splice(start, 1)[0])
  return markdown.slice(0, blocks[0].start) + blocks.map((block, index) => contents[index]
    + markdown.slice(block.end, blocks[index + 1]?.start ?? markdown.length)).join('')
}
