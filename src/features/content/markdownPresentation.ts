// SPDX-License-Identifier: MPL-2.0
import type { Element, Root, RootContent } from 'hast'
import type { VFile } from 'vfile'

function textOf(node: RootContent): string {
  return node.type === 'text' ? node.value : 'children' in node ? node.children.map(textOf).join('') : ''
}

/** Annotate before KaTeX replaces its code nodes; retain exact TeX for copying. */
export function rehypeMarkdownMathSource() {
  return (tree: Root, file: VFile) => {
    const source = String(file.value)
    const walk = (parent: Root | Element) => {
      parent.children = parent.children.map(child => {
        if (child.type !== 'element') return child
        const code = child.tagName === 'pre' && child.children[0]?.type === 'element' ? child.children[0] : child
        const classes = code.properties.className
        if (Array.isArray(classes) && classes.includes('language-math')) {
          const raw = source.slice(child.position?.start.offset, child.position?.end.offset)
          const display = child.tagName === 'pre' || classes.includes('math-display') || raw.startsWith('$$')
          if (display && !classes.includes('math-display')) classes.push('math-display')
          // Unclosed dollar blocks stay readable during streaming.
          if (raw.startsWith('$$') && !/\n[ \t>]*\${2,}[ \t]*$/u.test(raw) && !/^\${2,}[^\n]+\${2,}$/u.test(raw)) {
            return { type: 'element', tagName: 'pre', properties: { className: ['hbs-math-pending'] }, children: [{ type: 'text', value: raw }] } as Element
          }
          return { type: 'element', tagName: child.tagName === 'pre' ? 'div' : 'span', properties: { className: [display ? 'hbs-math-block' : 'hbs-math-inline'], dataMathSource: textOf(code), dataMathDisplay: display }, children: [child] } as Element
        }
        walk(child)
        return child
      })
    }
    walk(tree)
  }
}

/** IDs are scoped to each rendered message/document, including footnote return links. */
export function rehypeMarkdownAnchors({ prefix }: { prefix: string }) {
  return (tree: Root) => {
    const used = new Set<string>(), targets = new Map<string, string>()
    const elements: Element[] = []
    const walk = (node: Root | Element) => {
      for (const child of node.children) if (child.type === 'element') { elements.push(child); walk(child) }
    }
    walk(tree)
    for (const node of elements) {
      const heading = /^h[1-6]$/u.test(node.tagName)
      const existing = typeof node.properties.id === 'string' ? node.properties.id : undefined
      if (!heading && !existing) continue
      const base = existing ?? textOf(node).trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s+/gu, '-')
      let name = base || 'heading', suffix = 0
      while (used.has(name)) name = `${base}-${++suffix}`
      used.add(name)
      const id = `${prefix}-${name}`
      node.properties.id = id
      node.properties.tabIndex = -1
      if (!targets.has(base)) targets.set(base, id)
      targets.set(name, id)
    }
    for (const node of elements) {
      const href = node.properties.href
      if (typeof href === 'string' && href.startsWith('#')) {
        try {
          const target = targets.get(decodeURIComponent(href.slice(1)))
          if (target) node.properties.href = `#${target}`
        } catch { /* An invalid fragment remains an ordinary link. */ }
      }
      for (const key of ['ariaDescribedBy', 'ariaLabelledBy', 'headers']) {
        const value = node.properties[key]
        if (typeof value === 'string') node.properties[key] = value.split(/\s+/u).map(id => targets.get(id) ?? id).join(' ')
        if (Array.isArray(value)) node.properties[key] = value.map(id => targets.get(String(id)) ?? id)
      }
    }
  }
}
