// SPDX-License-Identifier: MPL-2.0
import type { Element, Properties, Root } from 'hast'
import type { VFile } from 'vfile'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema, type Options } from 'rehype-sanitize'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'

function hasPendingComment(value: string): boolean {
  if (!value.includes('<!--')) return false
  const pending = (node: DefaultTreeAdapterMap['node']): boolean => {
    if (node.nodeName === '#comment' && node.sourceCodeLocation) {
      const source = value.slice(node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset)
      if (source.startsWith('<!--') && !source.endsWith('-->')) return true
    }
    return 'childNodes' in node && node.childNodes.some(pending)
  }
  return pending(parseFragment(value, { sourceCodeLocationInfo: true }))
}

const SAFE_PLUGIN_CARD_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u

function normalizeSelfClosingPluginCards(raw: string): string {
  if (!raw.includes('plugin-card')) return raw
  return raw.replace(/<plugin-card\b([^>]*?)\s*\/>/giu, '<plugin-card$1></plugin-card>')
}

// URL admission remains with each scene's existing link/media owner. In particular,
// sanitizing before those owners must not remove workspace paths or hbs-media URLs.
const schema: Options = {
  ...defaultSchema,
  clobber: [], // The final anchor transform scopes every ID before anything reaches the DOM.
  protocols: {},
  tagNames: ['a', 'aside', 'b', 'blockquote', 'br', 'caption', 'code', 'del', 'details', 'div', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'plugin-card', 'pre', 's', 'section', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul'],
  attributes: {
    '*': ['id', 'title', 'lang', 'dir', 'ariaLabel', 'ariaDescribedBy', 'ariaLabelledBy'],
    a: [...(defaultSchema.attributes?.a ?? []), 'name'],
    code: [['className', /^language-[\w+-]+$/u, 'math-inline', 'math-display']],
    details: ['open'],
    h2: [['className', 'sr-only']],
    img: ['src', 'alt', 'width', 'height'],
    input: [['type', 'checkbox'], ['disabled', true], 'checked'],
    li: [['className', 'task-list-item'], 'value'],
    ol: [['className', 'contains-task-list'], 'start', 'reversed'],
    'plugin-card': [['catalog-id', SAFE_PLUGIN_CARD_ID_RE], ['dataCatalogId', SAFE_PLUGIN_CARD_ID_RE]],
    ul: [['className', 'contains-task-list']],
    section: ['dataFootnotes', ['className', 'footnotes']],
    td: ['colSpan', 'rowSpan', 'headers', 'align'],
    th: ['colSpan', 'rowSpan', 'headers', 'scope', 'align'],
  },
}

/** Parse HTML before trusted citations, file references, math and highlighting. */
export function rehypeMarkdownHtml() {
  const parse = rehypeRaw({ tagfilter: true })
  const sanitize = rehypeSanitize(schema)
  return (tree: Root, file: VFile): Root => {
    let hasRawHtml = false
    // Only actual Markdown-generated nodes can restore these presentation properties.
    // Their source positions cannot be supplied by HTML attributes.
    const trusted = new Map<string, Properties>()
    const key = (node: Element) => `${node.tagName}:${node.position?.start.offset}`
    const prepare = (parent: Root | Element) => {
      parent.children = parent.children.map(child => {
        if (child.type === 'raw') {
          if (hasPendingComment(child.value)) return { type: 'text', value: child.value, position: child.position }
          hasRawHtml = true
          const normalized = normalizeSelfClosingPluginCards(child.value)
          return normalized === child.value ? child : { ...child, value: normalized }
        }
        if (child.type === 'element') {
          if (child.tagName === 'aside' && typeof child.properties.dataAlert === 'string') trusted.set(key(child), { className: ['hbs-markdown-alert'], dataAlert: child.properties.dataAlert })
          if (child.tagName === 'details' && child.properties.dataFrontmatter === true) trusted.set(key(child), { className: ['hbs-markdown-frontmatter'], dataFrontmatter: true })
          prepare(child)
        }
        return child
      })
    }
    prepare(tree)
    // Markdown-only trees already have their structure. Sending long code/text
    // through an HTML parser again only reconstructs that same tree.
    const result = sanitize(hasRawHtml ? parse(tree, file) : tree)
    const finish = (parent: Root | Element) => {
      const nextChildren: Array<Root['children'][number]> = []
      for (const child of parent.children) {
        if (child.type !== 'element') {
          nextChildren.push(child)
          continue
        }
        Object.assign(child.properties, trusted.get(key(child)))
        if (child.tagName === 'plugin-card') {
          const rawId = child.properties['catalog-id'] ?? child.properties.dataCatalogId
          const catalogId = typeof rawId === 'string' && SAFE_PLUGIN_CARD_ID_RE.test(rawId.trim()) ? rawId.trim() : null
          if (!catalogId) continue
          child.properties = { dataCatalogId: catalogId }
          child.children = []
          nextChildren.push(child)
          continue
        }
        if (child.tagName === 'a' && !child.properties.id && typeof child.properties.name === 'string') child.properties.id = child.properties.name
        delete child.properties.name
        if (child.tagName === 'img') for (const dimension of ['width', 'height']) {
          const raw = child.properties[dimension]
          const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/u.test(raw.trim()) ? Number(raw) : NaN
          if (Number.isSafeInteger(value) && value >= 0) child.properties[dimension] = value
          else delete child.properties[dimension]
        }
        finish(child)
        // Unwrap `<p><plugin-card .../></p>` so standalone plugin cards never nest block layouts inside <p>.
        if (
          child.tagName === 'p'
          && child.children.some(item => item.type === 'element' && item.tagName === 'plugin-card')
          && child.children.every(item =>
            (item.type === 'element' && item.tagName === 'plugin-card')
            || (item.type === 'text' && !item.value.trim()),
          )
        ) {
          for (const card of child.children) {
            if (card.type === 'element' && card.tagName === 'plugin-card') {
              nextChildren.push(card)
            }
          }
          continue
        }
        nextChildren.push(child)
      }
      parent.children = nextChildren as typeof parent.children
    }
    finish(result)
    return result
  }
}
