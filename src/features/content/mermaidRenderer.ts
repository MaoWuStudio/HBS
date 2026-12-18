// SPDX-License-Identifier: MPL-2.0
import DOMPurify from 'dompurify'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'

let nextId = 0
let queue: Promise<unknown> = Promise.resolve()

/** Check parsed resource fields before Mermaid creates Image objects or DOM styles. */
function checkDiagramMedia(value: unknown, key = '', seen = new Set<object>()): void {
  if (typeof value === 'string') {
    if (/^(?:img|image|imageUrl|imgUrl|imageSrc)$/iu.test(key) && value && !resolveSafeMarkdownImageSource(value)?.startsWith('data:')) {
      throw new Error('Mermaid images must use permitted inline image data; external image loading is disabled by the existing media policy.')
    }
    if (/style|css/iu.test(key)) {
      const css = value.replace(/\\([0-9a-f]{1,6})\s?|\\([^\r\n])/giu, (_, hex: string | undefined, character: string) => hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : character)
      const urls = [...css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/giu)]
      if (/@import/iu.test(css) || urls.some(match => !match[2].trim().startsWith('#'))) throw new Error('Mermaid styles cannot load external resources.')
    }
    return
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (value instanceof Map) { for (const item of value.values()) checkDiagramMedia(item, key, seen); return }
  if (Array.isArray(value)) { for (const item of value) checkDiagramMedia(item, key, seen); return }
  for (const [name, item] of Object.entries(value)) checkDiagramMedia(item, name, seen)
}

/** Mermaid has shared configuration and a DOM measurement lifecycle; serialize both. */
export function renderMermaidDiagram(source: string, dark: boolean): Promise<string> {
  const task = queue.then(async () => {
    const { default: mermaid } = await import('mermaid')
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', htmlLabels: false,
      theme: dark ? 'dark' : 'default', suppressErrorRendering: true,
      maxTextSize: Number.MAX_SAFE_INTEGER, maxEdges: Number.MAX_SAFE_INTEGER,
      secure: ['securityLevel', 'startOnLoad', 'htmlLabels', 'theme', 'themeVariables', 'themeCSS', 'fontFamily', 'maxTextSize', 'maxEdges', 'suppressErrorRendering'],
    })
    const diagram = await mermaid.mermaidAPI.getDiagramFromText(source)
    const db: unknown = diagram.db
    checkDiagramMedia(db)
    if (db && typeof db === 'object') {
      for (const name of ['getData', 'getVertices', 'getActors', 'getClasses', 'getConfig']) {
        const read: unknown = (db as Record<string, unknown>)[name]
        if (typeof read === 'function') checkDiagramMedia(read.call(db))
      }
    }
    const stage = document.createElement('div')
    stage.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none'
    document.body.append(stage)
    try {
      const { svg } = await mermaid.render(`hbs-mermaid-${++nextId}`, source, stage)
      // Display as an SVG image, not interactive document markup. Keep the existing media boundary.
      const sanitized = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'a'] })
      const svgDocument = new DOMParser().parseFromString(sanitized, 'image/svg+xml')
      const root = svgDocument.documentElement
      for (const image of root.querySelectorAll('image')) {
        const href = image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? ''
        if (!resolveSafeMarkdownImageSource(href)?.startsWith('data:')) image.remove()
      }
      const box = root.getAttribute('viewBox')?.split(/[\s,]+/u).map(Number)
      // Percentage SVG dimensions otherwise stretch small diagrams to the entire message width.
      if (box?.length === 4 && box.slice(2).every(size => Number.isFinite(size) && size > 0)) {
        root.setAttribute('width', String(box[2]))
        root.setAttribute('height', String(box[3]))
      }
      return new XMLSerializer().serializeToString(root)
    } finally { stage.remove() }
  })
  queue = task.catch(() => {})
  return task
}
