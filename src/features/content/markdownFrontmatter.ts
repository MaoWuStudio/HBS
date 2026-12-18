// SPDX-License-Identifier: MPL-2.0
import type { Literal, Root } from 'mdast'
import type { VFile } from 'vfile'
import { isMap, parseDocument } from 'yaml'
import { parse as parseToml } from 'smol-toml'

interface Toml extends Literal { type: 'toml' }
declare module 'mdast' { interface RootContentMap { toml: Toml } }

/** A file-only presentation. Keep the input and every subsequent source offset intact. */
export function remarkFileFrontmatter({ label }: { label: string }) {
  return (tree: Root, file: VFile) => {
    const first = tree.children[0]
    if (!first || (first.type !== 'yaml' && first.type !== 'toml')) return
    const raw = String(file.value).slice(first.position?.start.offset, first.position?.end.offset)
    let valid = false
    try {
      if (first.type === 'yaml') {
        const parsed = parseDocument(first.value)
        valid = parsed.errors.length === 0 && isMap(parsed.contents)
      } else {
        parseToml(first.value, { integersAsBigInt: 'asNeeded' })
        valid = true
      }
    } catch { /* Invalid or incomplete metadata remains visible source. */ }
    tree.children[0] = {
      type: 'paragraph', position: first.position, children: [{ type: 'text', value: raw }],
      data: valid ? {
        hName: 'details', hProperties: { dataFrontmatter: true },
        hChildren: [
          { type: 'element', tagName: 'summary', properties: {}, children: [{ type: 'text', value: label }] },
          { type: 'element', tagName: 'pre', properties: {}, children: [{ type: 'element', tagName: 'code', properties: { className: [`language-${first.type}`] }, children: [{ type: 'text', value: raw }] }] },
        ],
      } : { hName: 'pre' },
    }
  }
}
