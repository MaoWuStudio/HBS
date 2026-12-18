// SPDX-License-Identifier: MPL-2.0
import { createElement, type ReactNode } from 'react'
import type { Element, ElementContent, Root } from 'hast'
import type { VFile } from 'vfile'
import { unified } from 'unified'
import rehypeHighlight from 'rehype-highlight'

declare module 'hast' {
  interface ElementData {
    hbsDeferredCodeHighlight?: boolean
  }
}

const processor = unified().use(rehypeHighlight)

export function rehypeSharedCodeHighlight() {
  return (tree: Root, file: VFile) => { processor.runSync(tree, file) }
}

/** Raw HTML can contain links/emphasis or no-highlight classes inside a pre.
 * Keep that pipeline intact; only a plain, single code child delegates display
 * highlighting to the folding view. The marker is AST data, never HTML input. */
export function rehypeDeferredCodeHighlight() {
  return (tree: Root) => {
    const visit = (node: Root | Element) => {
      if (node.type === 'element' && node.tagName === 'pre') {
        const code = node.children.length === 1 ? node.children[0] : undefined
        const classes = code?.type === 'element' ? code.properties.className : undefined
        if (code?.type === 'element' && code.tagName === 'code' && code.children.every(child => child.type === 'text')
          && !(Array.isArray(classes) && classes.some(name => name === 'no-highlight' || name === 'nohighlight'))) {
          node.data = { ...node.data, hbsDeferredCodeHighlight: true }
        } else processor.runSync({ type: 'root', children: [node] } satisfies Root)
        return
      }
      for (const child of node.children) if (child.type === 'element') visit(child)
    }
    visit(tree)
  }
}

function token(node: ElementContent, key: number): ReactNode {
  if (node.type === 'text') return node.value
  if (node.type !== 'element') return null
  const className = node.properties.className
  return createElement('span', { key, className: Array.isArray(className) ? className.join(' ') : typeof className === 'string' ? className : undefined }, node.children.map(token))
}

/** Highlight only the text a folding code view currently presents, using the
 * same engine and language handling as the full Markdown pipeline. */
export function highlightCodeText(text: string, language: string): ReactNode {
  return highlightTree(text, language).map(token)
}

function highlightTree(text: string, language: string): ElementContent[] {
  const tree: Root = { type: 'root', children: [{ type: 'element', tagName: 'pre', properties: {}, children: [
    { type: 'element', tagName: 'code', properties: { className: language ? [`language-${language}`] : [] }, children: [{ type: 'text', value: text }] },
  ] }] }
  processor.runSync(tree)
  const pre = tree.children[0], code = pre.type === 'element' ? pre.children[0] : undefined
  return code?.type === 'element' ? code.children : [{ type: 'text', value: text }]
}

export type HighlightLine = { text: string; classes: string[] }[]

/** Parse one grammar stream so multiline tokens retain their scope across viewport boundaries. */
export function highlightCodeLines(text: string, language: string): HighlightLine[] {
  const lines: HighlightLine[] = [[]]
  function visit(nodes: ElementContent[], classes: string[]) {
    for (const node of nodes) {
      if (node.type === 'element') {
        const names = node.properties.className
        const name = Array.isArray(names) ? names.join(' ') : typeof names === 'string' ? names : ''
        visit(node.children, name ? [...classes, name] : classes)
      } else if (node.type === 'text') {
        const parts = node.value.split('\n')
        for (const [index, part] of parts.entries()) {
          if (index) lines.push([])
          if (part) lines[lines.length - 1]!.push({ text: part, classes })
        }
      }
    }
  }
  visit(highlightTree(text, language), [])
  return lines
}
