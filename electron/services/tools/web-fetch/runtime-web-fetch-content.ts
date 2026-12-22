// SPDX-License-Identifier: MPL-2.0
import { defaultTreeAdapter, html, parse, serialize, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5'
import TurndownService from 'turndown'
import { readSimpleSvgSymbol } from './runtime-web-fetch-svg'

type HtmlNode = DefaultTreeAdapterTypes.Node
type HtmlElement = DefaultTreeAdapterTypes.Element
export type WebContentRecoverySignal = 'scripted_controls' | 'empty_scripted_regions' | 'collapsed_controls' | 'loading_shell'

const OMITTED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'nav', 'aside'])
const PAGE_NOISE_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary'])
// Match complete identifiers, not substrings such as "ad-" in "download-panel"
// or "cookie" in an article about cookies. Unknown containers remain readable.
const PAGE_NOISE_IDENTIFIERS = new Set([
  'sidebar', 'site-sidebar', 'page-sidebar', 'left-sidebar', 'right-sidebar', 'sidebar-left', 'sidebar-right',
  'cookie-banner', 'cookie-consent', 'cookie-notice', 'cookie-dialog', 'cookie-popup', 'cookie-modal', 'cookie-overlay',
  'consent-banner', 'consent-notice', 'consent-dialog', 'consent-popup', 'consent-modal', 'consent-overlay',
  'ad-banner', 'ad-slot', 'ad-container', 'ad-unit', 'ad-wrapper', 'advert', 'advertisement',
])
const TABLE_ROLE_TAGS = new Map([
  ['table', 'table'], ['grid', 'table'], ['rowgroup', 'tbody'], ['row', 'tr'],
  ['cell', 'td'], ['gridcell', 'td'], ['columnheader', 'th'], ['rowheader', 'th'],
])

function children(node: HtmlNode): HtmlNode[] {
  return 'childNodes' in node ? node.childNodes : []
}

function isElement(node: HtmlNode): node is HtmlElement {
  return 'tagName' in node
}

function attribute(node: HtmlElement, name: string): string | undefined {
  return node.attrs.find(item => item.name === name)?.value
}

function visuallyHidden(node: HtmlElement): boolean {
  return attribute(node, 'hidden') !== undefined
    || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i.test(attribute(node, 'style') ?? '')
}

function allElements(root: HtmlNode): HtmlElement[] {
  const result: HtmlElement[] = []
  const pending = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    if (isElement(node)) result.push(node)
    const nested = children(node)
    for (let index = nested.length - 1; index >= 0; index -= 1) pending.push(nested[index])
  }
  return result
}

function plainText(root: HtmlNode): string {
  const chunks: string[] = []
  const pending = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    if ('value' in node) {
      chunks.push(node.value)
      continue
    }
    if (isElement(node) && ['script', 'style', 'template'].includes(node.tagName)) continue
    if (isElement(node) && (node.tagName === 'img' || (node.tagName === 'svg' && attribute(node, 'aria-label')))) {
      chunks.push(attribute(node, 'alt') ?? attribute(node, 'aria-label') ?? '')
      continue
    }
    const nested = children(node)
    for (let index = nested.length - 1; index >= 0; index -= 1) pending.push(nested[index])
  }
  return chunks.join('')
}

function accessibleLabel(node: HtmlElement, ids: ReadonlyMap<string, HtmlElement>): string | undefined {
  const labelledBy = (attribute(node, 'aria-labelledby') ?? '').split(/\s+/)
    .map(id => ids.get(id)).filter((entry): entry is HtmlElement => entry !== undefined)
    .map(plainText).join(' ').trim()
  const title = children(node).find(child => isElement(child) && child.tagName === 'title')
  const label = attribute(node, 'aria-label') || labelledBy || attribute(node, 'alt')
    || attribute(node, 'title') || (title ? plainText(title) : '')
  return label?.replace(/\s+/g, ' ').trim() || undefined
}

function graphicText(root: HtmlElement): string {
  const chunks: string[] = []
  const pending: HtmlNode[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    if (isElement(node)) {
      if (['defs', 'symbol', 'script', 'style'].includes(node.tagName) || visuallyHidden(node)) continue
      if (node.tagName === 'text') {
        chunks.push(plainText(node))
        continue
      }
    }
    const nested = children(node)
    for (let index = nested.length - 1; index >= 0; index -= 1) pending.push(nested[index])
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim()
}

function role(node: HtmlElement): string {
  return attribute(node, 'role')?.toLowerCase() ?? ''
}

function isCell(node: HtmlElement): boolean {
  return node.tagName === 'td' || node.tagName === 'th'
    || ['cell', 'gridcell', 'columnheader', 'rowheader'].includes(role(node))
}

function spanAnnotation(node: HtmlElement): string {
  return ['colspan', 'rowspan'].flatMap(name => {
    const value = attribute(node, name) ?? attribute(node, 'aria-' + name)
    return value && /^\d+$/.test(value) && value !== '1' ? ['[' + name + '=' + value + '] '] : []
  }).join('')
}

function isPageNoise(node: HtmlElement): boolean {
  if (OMITTED_TAGS.has(node.tagName)) return true
  // Page-wide class/id names must never remove the whole captured body.
  if (node.tagName === 'html' || node.tagName === 'body') return false
  if (PAGE_NOISE_ROLES.has(role(node).trim())) return true
  if (node.tagName === 'header' || node.tagName === 'footer') {
    // Site chrome is noise; a content section's title, author or date is not.
    let parent: HtmlNode | null = node.parentNode
    while (parent) {
      if (isElement(parent) && (['main', 'article', 'section'].includes(parent.tagName)
        || ['main', 'article', 'region'].includes(role(parent).trim()))) return false
      parent = 'parentNode' in parent ? parent.parentNode : null
    }
    return true
  }
  // Names describe layout containers, not headings, code, tables or other content.
  if (!['div', 'section', 'dialog', 'form', 'iframe', 'ins'].includes(node.tagName)) return false
  const identifiers = `${attribute(node, 'id') ?? ''} ${attribute(node, 'class') ?? ''}`.split(/\s+/u)
  return identifiers.some(value => PAGE_NOISE_IDENTIFIERS.has(value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase()))
}

function rename(node: HtmlElement, tag: string): void {
  node.nodeName = node.tagName = tag
  node.namespaceURI = html.NS.HTML
}

function replaceWithText(node: HtmlElement, text: string): void {
  rename(node, 'span')
  node.attrs = []
  node.childNodes = []
  defaultTreeAdapter.insertText(node, text)
}

function prependText(node: HtmlElement, text: string): void {
  if (!text) return
  const fragment = defaultTreeAdapter.createDocumentFragment()
  defaultTreeAdapter.insertText(fragment, text)
  const child = fragment.childNodes[0]!
  child.parentNode = node
  node.childNodes.unshift(child)
}

const characterSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function prepareAnimatedCharacters(parent: HtmlElement): void {
  if (children(parent).length < 2) return
  let ancestor: HtmlNode | null = parent
  while (ancestor) {
    if (isElement(ancestor) && ['pre', 'code', 'table', 'ul', 'ol', 'dl'].includes(ancestor.tagName)) return
    ancestor = 'parentNode' in ancestor ? ancestor.parentNode : null
  }
  const isCharacter = (node: HtmlNode): node is HtmlElement => {
    if (!isElement(node) || node.tagName !== 'div') return false
    const display = [...(attribute(node, 'style') ?? '').matchAll(/(?:^|;)\s*display\s*:\s*([\w-]+)/gi)].at(-1)?.[1]?.toLowerCase()
    if (display ? !/^inline(?:-block|-flex|-grid)?$/.test(display)
      : !/(?:^|\s)inline(?:-block|-flex|-grid)?(?:\s|$)/.test(attribute(node, 'class') ?? '')) return false
    if (allElements(node).some(element => !['div', 'span'].includes(element.tagName) || role(element))) return false
    const text = plainText(node)
    return !/[\r\n\t]/.test(text) && Array.from(characterSegments.segment(text)).length === 1
  }
  let run: HtmlNode[] = [], units: HtmlElement[] = []
  const flush = () => {
    const text = run.map(plainText).join('')
    // Inline class names remain hints, not computed CSS. Only a character run
    // containing letters is joined; independent numbers/blocks retain boundaries.
    // The caller keeps layout-dependent recovery and the immutable source.
    if (units.length > 1 && /\p{L}/u.test(text)) {
      const first = units[0]
      replaceWithText(first, text)
      for (const node of run) if (node !== first && 'parentNode' in node) defaultTreeAdapter.detachNode(node)
      if (parent.tagName === 'div' && parent.parentNode && isElement(parent.parentNode)
        && /^h[1-6]$/.test(parent.parentNode.tagName)
        && children(parent).every(node => node === first || 'value' in node && !node.value.trim())) rename(parent, 'span')
    }
    run = []; units = []
  }
  for (const node of [...children(parent)]) {
    if (isCharacter(node)) { run.push(node); units.push(node) }
    else if (units.length && 'value' in node && !node.value.trim()) run.push(node)
    else flush()
  }
  flush()
}

function htmlInteger(value: string | undefined): bigint | undefined {
  const digits = /^[\t\n\f\r ]*([+-]?\d+)/.exec(value ?? '')?.[1]
  return digits === undefined ? undefined : BigInt(digits)
}

function prepareOrderedList(list: HtmlElement): void {
  const items = children(list).filter((node): node is HtmlElement => isElement(node) && node.tagName === 'li')
  const reversed = attribute(list, 'reversed') !== undefined
  if (!reversed && !items.some(item => attribute(item, 'value') !== undefined)) return
  let ordinal = htmlInteger(attribute(list, 'start')) ?? BigInt(reversed ? items.length : 1)
  for (const item of items) {
    ordinal = htmlInteger(attribute(item, 'value')) ?? ordinal
    prependText(item, `[${ordinal}] `)
    ordinal += reversed ? -1n : 1n
  }
  // Markdown renumbers ordered lists consecutively. Literal labels inside bullet
  // items retain descending/reset ordinals both for the model and after rendering.
  rename(list, 'ul')
}

/** GFM needs a header row. Add empty headings without promoting data to headers. */
function prepareTable(table: HtmlElement): void {
  const rows = allElements(table).filter(node => node.tagName === 'tr' && (() => {
    let parent = node.parentNode
    while (parent && parent !== table) {
      if (isElement(parent) && parent.tagName === 'table') return false
      parent = 'parentNode' in parent ? parent.parentNode : null
    }
    return parent === table
  })())
  const first = rows[0]
  if (!first) { rename(table, 'div'); return }
  for (const caption of [...table.childNodes]) {
    if (!isElement(caption) || caption.tagName !== 'caption') continue
    defaultTreeAdapter.detachNode(caption)
    rename(caption, 'p')
    defaultTreeAdapter.insertBefore(table.parentNode!, caption, table)
  }
  const cells = (row: HtmlElement) => children(row).filter((node): node is HtmlElement => isElement(node) && isCell(node))
  if (first.parentNode?.nodeName === 'thead') return
  const heading = defaultTreeAdapter.createElement('thead', html.NS.HTML, [])
  if (cells(first).length > 0 && cells(first).every(node => node.tagName === 'th')) {
    defaultTreeAdapter.detachNode(first)
    defaultTreeAdapter.appendChild(heading, first)
  } else {
    const row = defaultTreeAdapter.createElement('tr', html.NS.HTML, [])
    defaultTreeAdapter.appendChild(heading, row)
    for (let column = 0; column < Math.max(...rows.map(item => cells(item).length)); column += 1) {
      defaultTreeAdapter.appendChild(row, defaultTreeAdapter.createElement('th', html.NS.HTML, []))
    }
  }
  heading.parentNode = table
  table.childNodes.unshift(heading)
}

/** Recover repeated equal-width comparison rows without using site names or
 * assuming that arbitrary side-by-side cards are a table. Symbols stay literal;
 * their business meaning is supplied by the source's row and column labels. */
function prepareComparisonTables(root: HtmlElement, symbols: ReadonlySet<HtmlElement>): void {
  if (!symbols.size) return
  const declarations = (node: HtmlElement, name: string) => (attribute(node, 'style') ?? '').split(';')
    .map(part => part.split(/:(.*)/s)).filter(([key]) => key.trim().toLowerCase() === name).at(-1)?.[1]?.trim()
  const tokens = (node: HtmlElement) => (attribute(node, 'class') ?? '').split(/\s+/)
  const reordered = (node: HtmlElement) => tokens(node).some(token => /(?:^|:)(?:order-|flex-col|flex-row-reverse|grid-flow-col|col-(?:start|end|span)-)/.test(token))
    || ['order', 'grid-column', 'grid-column-start', 'grid-column-end'].some(name => declarations(node, name) !== undefined)
    || /(?:column|row-reverse)/.test(declarations(node, 'flex-direction') ?? '')
  const row = (branch: HtmlElement): { element: HtmlElement; cells: HtmlElement[] } | undefined => {
    let element = branch
    while (element.tagName === 'div' && !role(element) && !reordered(element)) {
      if (children(element).some(child => 'value' in child && child.value.trim())) return undefined
      const cells = children(element).filter((child): child is HtmlElement => isElement(child) && child.tagName !== 'hr')
      if (cells.length === 1 && cells[0].tagName === 'div') { element = cells[0]; continue }
      const display = declarations(element, 'display')
      if (cells.length < 2 || !cells.every(cell => cell.tagName === 'div' && !role(cell) && !reordered(cell))) return undefined
      if (display ? !/^(?:inline-)?(?:flex|grid)$/.test(display) : !tokens(element).some(token => token === 'flex' || token === 'grid')) return undefined
      return { element, cells }
    }
    return undefined
  }
  const hasSymbol = (node: HtmlElement) => allElements(node).some(element => symbols.has(element))
  const widthMatches = (cell: HtmlElement, count: number) => {
    const width = declarations(cell, 'width')
    return width !== undefined ? /^\d+(?:\.\d+)?%$/.test(width) && Math.abs(parseFloat(width) * count - 100) < 0.1
      : tokens(cell).includes(`w-1/${count}`)
  }
  for (const parent of allElements(root).reverse()) {
    if (parent.tagName !== 'div' || role(parent) || reordered(parent)) continue
    if (children(parent).some(child => 'value' in child && child.value.trim())) continue
    const branches = children(parent).filter((child): child is HtmlElement => isElement(child) && child.tagName !== 'hr')
    if (branches.length < 3) continue
    const rows = branches.map(row)
    if (rows.some(entry => !entry)) continue
    const completeRows = rows.filter(entry => entry!.cells.length >= 3 && entry!.cells.slice(1).some(hasSymbol))
    if (completeRows.length < 2) continue
    const count = completeRows[0]!.cells.length
    if (!completeRows.every(entry => entry!.cells.length === count)) continue
    const header = rows[0]!
    if (header.cells.some(hasSymbol) || !header.cells.slice(header.cells.length === count ? 1 : 0).every(cell => /\p{L}/u.test(plainText(cell)))) continue
    if (!rows.every(entry => {
      const { element, cells } = entry!
      const full = cells.length === count
      const equalGrid = tokens(element).includes(`grid-cols-${count}`)
        || new RegExp(`^repeat\\(\\s*${count}\\s*,`).test(declarations(element, 'grid-template-columns') ?? '')
      if (full && equalGrid) return true
      if (!cells.every(cell => widthMatches(cell, count))) return false
      return full || cells.length === count - 1 && (tokens(element).includes('justify-end') || declarations(element, 'justify-content') === 'flex-end')
    })) continue
    const heading = defaultTreeAdapter.createElement('thead', html.NS.HTML, [])
    const body = defaultTreeAdapter.createElement('tbody', html.NS.HTML, [])
    for (const child of [...children(parent)]) if ('parentNode' in child) defaultTreeAdapter.detachNode(child)
    rename(parent, 'table')
    defaultTreeAdapter.appendChild(parent, heading)
    defaultTreeAdapter.appendChild(parent, body)
    for (const [index, entry] of rows.entries()) {
      const { element, cells } = entry!
      defaultTreeAdapter.detachNode(element)
      for (const child of [...children(element)]) if ('parentNode' in child) defaultTreeAdapter.detachNode(child)
      rename(element, 'tr')
      if (cells.length < count) defaultTreeAdapter.appendChild(element, defaultTreeAdapter.createElement(index ? 'td' : 'th', html.NS.HTML, []))
      for (const cell of cells) { defaultTreeAdapter.detachNode(cell); rename(cell, index ? 'td' : 'th'); defaultTreeAdapter.appendChild(element, cell) }
      defaultTreeAdapter.appendChild(index ? body : heading, element)
    }
  }
}

function declaredDisplay(node: HtmlElement): string | undefined {
  return [...(attribute(node, 'style') ?? '').matchAll(/(?:^|;)\s*display\s*:\s*([\w-]+)/gi)].at(-1)?.[1]?.toLowerCase()
}

function hasLayoutFlow(node: HtmlElement): boolean {
  const display = declaredDisplay(node)
  return display !== undefined ? /^(?:inline-)?(?:flex|grid)$/.test(display)
    : /(?:^|\s)(?:inline-)?(?:flex|grid)(?:\s|$)/.test(attribute(node, 'class') ?? '')
}

/** Drop a responsive column only when every row contains the same authored
 * content in both variants. Equal values in unrelated plan columns survive. */
function prepareResponsiveTableColumns(root: HtmlElement): void {
  const variant = (node: HtmlElement) => {
    const classes = (attribute(node, 'class') ?? '').split(/\s+/)
    const token = classes.find(value => /(?:small|large)-screen$/.test(value))
    return token ? { key: token.replace(/(?:small|large)-screen$/, 'screen'), small: token.endsWith('small-screen'),
      rest: classes.filter(value => value !== token).sort().join(' ') } : undefined
  }
  const sameContent = (a: HtmlElement, b: HtmlElement, heading = false) => {
    const attrs = (node: HtmlElement) => node.attrs.filter(item => !['class', 'id', 'colspan'].includes(item.name))
      .map(item => [item.name, item.value]).sort(([left], [right]) => left.localeCompare(right))
    return a.tagName === b.tagName && (heading || variant(a)?.rest === variant(b)?.rest)
      && JSON.stringify(attrs(a)) === JSON.stringify(attrs(b)) && serialize(a) === serialize(b)
  }
  for (const table of allElements(root).filter(node => node.tagName === 'table')) {
    const rows = allElements(table).filter(node => node.tagName === 'tr' && (() => {
      let parent = node.parentNode
      while (parent && parent !== table) {
        if (isElement(parent) && parent.tagName === 'table') return false
        parent = 'parentNode' in parent ? parent.parentNode : null
      }
      return parent === table
    })()).map(row => children(row).filter((node): node is HtmlElement => isElement(node) && isCell(node)))
    const first = rows.find(cells => cells.some(cell => variant(cell)?.small)) ?? []
    for (const [smallIndex, cell] of first.entries()) {
      const small = variant(cell)
      if (!small?.small) continue
      const largeIndex = first.findIndex(candidate => { const large = variant(candidate); return large && !large.small && large.key === small.key })
      if (largeIndex < 0 || !rows.every(cells => {
        // Full-width footer/group rows carry independent content. Header CSS
        // may use generated names; all data rows still need paired variants.
        if (cells.length === 1 && Number(attribute(cells[0], 'colspan')) >= first.length - 1) return true
        const a = cells[smallIndex], b = cells[largeIndex]
        if (!a || !b || cells.length !== first.length) return false
        if (cells.every(cell => cell.tagName === 'th')) return sameContent(a, b, true)
        return variant(a)?.small && variant(a)?.key === small.key && variant(b)?.small === false
          && variant(b)?.key === small.key && sameContent(a, b)
      })) continue
      for (const cells of rows) if (cells.length === first.length) defaultTreeAdapter.detachNode(cells[smallIndex])
    }
  }
}

function separateTextItems(node: HtmlElement): void {
  let ancestor: HtmlNode | null = node
  while (ancestor) {
    if (isElement(ancestor) && ['pre', 'code', 'svg'].includes(ancestor.tagName)) return
    ancestor = 'parentNode' in ancestor ? ancestor.parentNode : null
  }
  if (['table', 'thead', 'tbody', 'tfoot', 'tr'].includes(node.tagName)) return
  const layout = hasLayoutFlow(node)
  const blockItem = (item: HtmlNode) => isElement(item) && (declaredDisplay(item) !== undefined
    ? declaredDisplay(item) === 'block' : /(?:^|\s)block(?:\s|$)/.test(attribute(item, 'class') ?? ''))
  let previous: HtmlNode | undefined
  let separated = false
  for (const child of [...children(node)]) {
    if (child.nodeName === '#comment') continue
    if ('value' in child && !child.value.trim()) { separated ||= Boolean(child.value); continue }
    if (!plainText(child).trim()) continue
    const controls = previous && isElement(previous) && isElement(child)
      && ['a', 'button'].includes(previous.tagName) && ['a', 'button'].includes(child.tagName)
    if (previous && !separated && (controls || blockItem(previous) || blockItem(child) || layout && (isElement(previous) || isElement(child)))) {
      defaultTreeAdapter.insertTextBefore(node, ' ', child as DefaultTreeAdapterTypes.ChildNode)
    }
    previous = child
    separated = false
  }
}

function isDecorativeGraphic(node: HtmlElement, labels: ReadonlyMap<HtmlElement, string | undefined>): boolean {
  if (attribute(node, 'aria-hidden') !== 'true' && !['none', 'presentation'].includes(role(node))) return false
  const parent = node.parentNode
  if (!parent || !isElement(parent)) return false
  if (['a', 'button'].includes(parent.tagName) && plainText(parent).trim()
    && (labels.get(parent) || ['none', 'presentation'].includes(role(node)))) return true
  // Directory icons can sit beside a link whose accessible name already
  // supplies the missing meaning, e.g. "src, (Directory)".
  const links = allElements(parent).filter(element => element.tagName === 'a')
  if (links.length !== 1) return false
  const visible = plainText(links[0]).trim(), label = labels.get(links[0])
  return Boolean(visible && label && label !== visible && label.includes(visible) && plainText(parent).trim() === visible)
}

// Plain articles already have a parsed tree. Inline markup and richer block
// structures still go through the full HTML/GFM converter.
function plainArticleMarkdown(container: HtmlElement, converter: TurndownService): string | undefined {
  const blocks: string[] = []
  const pending: HtmlNode[] = [container]
  while (pending.length) {
    const node = pending.pop()!
    if (!isElement(node)) {
      if (node.nodeName === '#comment' || ('value' in node && /^[ \t\r\n]*$/u.test(node.value))) continue
      return undefined
    }
    if (node.namespaceURI !== html.NS.HTML) return undefined
    if (['div', 'body', 'article', 'section', 'main'].includes(node.tagName)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i])
      continue
    }
    if (node.tagName !== 'p' && !/^h[1-6]$/u.test(node.tagName)) return undefined
    const [text] = node.childNodes
    if (node.childNodes.length !== 1 || !('value' in text)) return undefined
    const line = text.value.replace(/[ \t\r\n]+/gu, ' ').replace(/^ | $/gu, '')
    if (!line || line.trim() !== line || /[\u0000-\u001f]/u.test(line)) return undefined
    const prefix = node.tagName === 'p' ? '' : '#'.repeat(Number(node.tagName[1])) + ' '
    blocks.push(prefix + converter.escape(line))
  }
  return blocks.join('\n\n')
}

function columnMarker(cell: Element): string {
  switch (cell.getAttribute('align')?.toLowerCase()) {
    case 'left': return ':--'
    case 'center': return ':-:'
    case 'right': return '--:'
    default: return '---'
  }
}

function webMarkdownConverter(): TurndownService {
  // Leave code fences to Turndown so embedded backticks cannot close them early.
  const converter = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' })
  converter.addRule('webDeletion', {
    filter: node => node.nodeName === 'DEL' || node.nodeName === 'S' || node.nodeName === 'STRIKE',
    replacement: content => '~' + content + '~',
  })
  converter.addRule('webTask', {
    filter: node => node.nodeName === 'INPUT' && node.parentNode?.nodeName === 'LI'
      && node.getAttribute('type')?.toLowerCase() === 'checkbox',
    replacement: (_, node) => node.hasAttribute('checked') ? '[x] ' : '[ ] ',
  })
  // prepareTable supplies a thead even for data-only tables. Keep the sections
  // adjacent so Turndown's default block spacing cannot split a single table.
  converter.addRule('webTable', { filter: 'table', replacement: content => '\n\n' + content.trim() + '\n\n' })
  converter.addRule('webTableSection', { filter: ['thead', 'tbody', 'tfoot'], replacement: content => content })
  converter.addRule('webTableRow', {
    filter: 'tr',
    replacement: (content, node) => {
      const row = content.trim() + '\n'
      if (node.parentNode?.nodeName !== 'THEAD') return row
      return row + '| ' + Array.from(node.children, columnMarker).join(' | ') + ' |\n'
    },
  })
  converter.addRule('webTableCell', { filter: ['th', 'td'], replacement: (content, node) =>
    (node.previousElementSibling ? ' ' : '| ') + content.trim().replace(/\|/g, '\\|').replace(/[ \t]*\n+/g, '<br>') + ' |' })
  return converter
}

function renderHtml(roots: readonly HtmlNode[], ids: ReadonlyMap<string, HtmlElement>, url: string, scripted: boolean) {
  // Normalize source semantics before Markdown conversion. Both paths operate on inert HTML.
  const container = defaultTreeAdapter.createElement('div', html.NS.HTML, [])
  for (const root of roots) {
    for (const child of 'parentNode' in root ? [root] : [...children(root)]) {
      if (!('parentNode' in child)) continue
      defaultTreeAdapter.detachNode(child)
      defaultTreeAdapter.appendChild(container, child)
    }
  }
  prepareResponsiveTableColumns(container)
  const sourceElements = allElements(container)
  const labels = new Map(sourceElements.map(node => [node, accessibleLabel(node, ids)]))
  const disclosurePanels = new Set(sourceElements.filter(node => attribute(node, 'aria-expanded') === 'false' && (() => {
    let parent: HtmlNode | null = node
    while (parent && parent !== container) {
      if (isElement(parent) && (isPageNoise(parent) || visuallyHidden(parent))) return false
      parent = 'parentNode' in parent ? parent.parentNode : null
    }
    return parent === container
  })())
    .flatMap(node => (attribute(node, 'aria-controls') ?? '').split(/\s+/).map(id => ids.get(id)))
    .filter((node): node is HtmlElement => Boolean(node && plainText(node).trim())))
  const recoverySignals = new Set<WebContentRecoverySignal>()
  const collapsedControls: HtmlElement[] = []
  const pending = [{ node: container, inCell: false }]
  const retained: HtmlElement[] = []
  const statusSymbols = new Set<HtmlElement>()
  let unlabeledGraphics = 0, layoutDependent = false, dynamicContent = false
  while (pending.length > 0) {
    const { node, inCell } = pending.pop()!
    if (!isElement(node)) continue
    if (isPageNoise(node) || visuallyHidden(node) && !disclosurePanels.has(node)) {
      defaultTreeAdapter.detachNode(node)
      continue
    }
    // Utility names are hints for observation, never evidence of computed display.
    layoutDependent ||= /(?:^|\s)(?:inline(?:-block|-flex|-grid)?|contents|flex|grid)(?:\s|$)/.test(attribute(node, 'class') ?? '')
      || /(?:^|;)\s*display\s*:\s*(?:inline|contents|flex|grid|initial|inherit|unset|revert)\b/i.test(attribute(node, 'style') ?? '')
    dynamicContent ||= attribute(node, 'aria-busy') === 'true' || ['canvas', 'iframe'].includes(node.tagName)
    const tag = node.tagName
    if (disclosurePanels.has(node)) prependText(node, '[Collapsed content] ')
    if (attribute(node, 'aria-expanded') === 'false') collapsedControls.push(node)
    if (scripted && (tag === 'button' || role(node) === 'button'
      || (tag !== 'a' || !attribute(node, 'href')) && (/(?:^|\s)cursor-pointer(?:\s|$)/.test(attribute(node, 'class') ?? '')
      || /(?:^|;)\s*cursor\s*:\s*pointer\b/i.test(attribute(node, 'style') ?? '')))) recoverySignals.add('scripted_controls')
    if (scripted && ['main', 'section', 'div'].includes(tag) && hasLayoutFlow(node)
      && attribute(node, 'aria-hidden') !== 'true' && !['none', 'presentation'].includes(role(node))
      && !/(?:^|\s)(?:absolute|fixed)(?:\s|$)/.test(attribute(node, 'class') ?? '')
      && !/(?:^|;)\s*position\s*:\s*(?:absolute|fixed)\b/i.test(attribute(node, 'style') ?? '')
      && children(node).every(child => child.nodeName === '#comment' || 'value' in child && !child.value.trim())) recoverySignals.add('empty_scripted_regions')
    // aria-hidden alone does not hide visible pricing icons.
    if (tag === 'svg' || tag === 'img') {
      const label = labels.get(node) || (tag === 'svg' ? graphicText(node) : undefined)
      const symbol = tag === 'svg' ? readSimpleSvgSymbol(node) : undefined
      if (symbol === '✓' || symbol === '×') statusSymbols.add(node)
      let text = ''
      if (label) text = '[' + (tag === 'img' ? 'Image: ' : 'Icon: ') + label + ']'
      else if (symbol) text = symbol
      else if (isDecorativeGraphic(node, labels)) { replaceWithText(node, ''); continue }
      else if (inCell) text = '[Unlabeled icon; state unknown]'
      else if (tag === 'svg') text = '[Unlabeled graphic; meaning unknown]'
      else if (attribute(node, 'alt') !== '') text = '[Image without a text description]'
      if (!label && !symbol && text) unlabeledGraphics += 1
      replaceWithText(node, text)
      continue
    }
    const inputType = attribute(node, 'type')?.toLowerCase()
    if (tag === 'input' && inputType === 'checkbox' && node.parentNode?.nodeName !== 'li') {
      replaceWithText(node, attribute(node, 'checked') === undefined ? '[unchecked]' : '[checked]')
      continue
    }
    const checked = attribute(node, 'aria-checked')
    const hasCheckedState = checked === 'true' || checked === 'false' || checked === 'mixed'
    if (tag === 'input' && inputType !== 'checkbox' && hasCheckedState) {
      replaceWithText(node, '[aria-checked=' + checked + '] ')
      continue
    }
    if (tag === 'pre' && !children(node).some(child => isElement(child) && child.tagName === 'code')) {
      const code = defaultTreeAdapter.createElement('code', html.NS.HTML, [])
      code.childNodes = node.childNodes
      for (const child of code.childNodes) child.parentNode = code
      code.parentNode = node
      node.childNodes = [code]
    }
    if (hasCheckedState) prependText(node, '[aria-checked=' + checked + '] ')
    if (isCell(node)) {
      const annotation = spanAnnotation(node)
      prependText(node, annotation)
      // GFM cannot establish the visual column mapping of merged cells.
      if (annotation) layoutDependent = true
    }
    const semanticTag = TABLE_ROLE_TAGS.get(role(node))
    if (semanticTag) rename(node, semanticTag)
    retained.push(node)
    for (const child of [...children(node)].reverse()) {
      if (isElement(child)) pending.push({ node: child, inCell: inCell || isCell(node) })
    }
  }
  const renderedPanels = new Set(retained.filter(node => disclosurePanels.has(node)))
  for (const control of collapsedControls) {
    const panels = (attribute(control, 'aria-controls') ?? '').split(/\s+/).map(id => ids.get(id))
    if (panels.some(panel => !panel || !renderedPanels.has(panel))) recoverySignals.add('collapsed_controls')
  }
  prepareComparisonTables(container, statusSymbols)
  for (const node of retained.reverse()) {
    prepareAnimatedCharacters(node)
    separateTextItems(node)
    if (node.tagName === 'ol') prepareOrderedList(node)
    if (node.tagName === 'table') prepareTable(node)
    if (node.tagName !== 'a') continue
    const visible = plainText(node).trim(), label = labels.get(node)
    if (!visible && label) defaultTreeAdapter.insertText(node, label)
    else if (label && label !== visible && label.includes(visible)) {
      node.childNodes = []
      defaultTreeAdapter.insertText(node, label)
    }
    const href = node.attrs.find(item => item.name === 'href')
    if (!href) continue
    try {
      const target = new URL(href.value, url)
      if (['http:', 'https:'].includes(target.protocol)) { href.value = target.toString(); continue }
    } catch { /* Keep the label of malformed or unsupported links. */ }
    node.attrs = node.attrs.filter(item => item !== href)
  }
  const converter = webMarkdownConverter()
  const text = plainArticleMarkdown(container, converter) ?? converter.turndown(serializeOuter(container))
  if (scripted && /^(?:loading|please wait|加载中|正在加载|请稍候)[.。…\s]*$/iu.test(plainText(container).trim())) recoverySignals.add('loading_shell')
  return { text, unlabeledGraphics, layoutDependent,
    dynamicContent: dynamicContent || recoverySignals.size > 0, ...(recoverySignals.size ? { recoverySignals: [...recoverySignals] } : {}) }
}

function clientRedirect(elements: readonly HtmlElement[], url: string): string | undefined {
  for (const node of elements) {
    // Read a declared Next.js redirect as inert data. Do not execute scripts or
    // follow a cross-origin destination behind the network policy's back.
    const target = node.tagName === 'script'
      ? /NEXT_REDIRECT;(?:replace|push);([^;]+);30[1378];/.exec(children(node).map(child => 'value' in child ? child.value : '').join(''))?.[1]
      : node.tagName === 'meta' && attribute(node, 'http-equiv')?.toLowerCase() === 'refresh'
        ? /(?:^|;)\s*url\s*=\s*["']?([^"']+)/i.exec(attribute(node, 'content') ?? '')?.[1]?.trim()
        : undefined
    if (!target) continue
    try {
      const parsed = new URL(target, url)
      if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.toString()
    } catch { /* Keep malformed declarations as source text only. */ }
  }
  return undefined
}

/** Parse inert HTML; retained source remains available when visual semantics
 * cannot be recovered from text/accessible labels. Markdown/JSON keep spacing. */
export function extractRuntimeWebFetchContent(input: { body: string; contentType: string; url: string }): {
  title?: string
  text: string
  format: 'markdown' | 'text'
  unlabeledGraphics?: number
  layoutDependent?: boolean
  dynamicContent?: boolean
  recoverySignals?: WebContentRecoverySignal[]
  clientRedirectUrl?: string
} {
  const essence = input.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (essence !== 'text/html' && essence !== 'application/xhtml+xml') {
    return { text: input.body.replace(/\r\n?/g, '\n'), format: 'text' }
  }
  const document = parse(input.body)
  const elements = allElements(document)
  const ids = new Map<string, HtmlElement>()
  for (const node of elements) {
    const id = attribute(node, 'id')
    if (id && !ids.has(id)) ids.set(id, node)
  }
  const titleNode = elements.find(node => node.tagName === 'title' && node.parentNode
    && isElement(node.parentNode) && node.parentNode.tagName === 'head')
  const title = titleNode ? plainText(titleNode).replace(/\s+/g, ' ').trim() : ''
  const body = elements.find(node => node.tagName === 'body') ?? document
  let baseUrl = input.url
  const base = elements.find(node => node.tagName === 'base' && attribute(node, 'href') !== undefined)
  if (base) {
    try { baseUrl = new URL(attribute(base, 'href')!, input.url).toString() }
    catch { /* Invalid base URLs leave the document URL as the base. */ }
  }
  const clientRedirectUrl = clientRedirect(elements, baseUrl)
  return {
    ...(title ? { title } : {}),
    // Denoise the whole body without choosing one main/article over its siblings.
    ...renderHtml([body], ids, baseUrl, elements.some(node => node.tagName === 'script'
      && /^(?:|module|(?:text|application)\/(?:javascript|ecmascript))$/i.test(attribute(node, 'type')?.trim() ?? ''))),
    ...(clientRedirectUrl ? { clientRedirectUrl } : {}),
    format: 'markdown',
  }
}
