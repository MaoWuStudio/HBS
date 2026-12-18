// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import { ChatRichMarkdown } from '@/features/chat/components/ChatRichMarkdown'
import { BlockDocumentOutlineNavigator } from '@/components/content/BlockDocumentOutlineNavigator'
import type { BlockDocumentOutlineItem } from '@/components/content/blockDocumentOutline'
import { slugifyHeadingLookup } from '@/features/documents/documentOutlineNavigation'
import { uniqueFileSelectionLineRange, type FileTextSelection } from '@/features/files/fileTextSelection'
import type { MarkdownFileContext } from '@/features/chat/activity/chatRichContent'
import './FileMarkdownPreview.css'
const EMPTY_ANNOTATIONS: readonly FileAnnotationSummary[] = []

export function FileMarkdownPreview({ content, fileContext, onSelection, annotations = EMPTY_ANNOTATIONS, onOpenAnnotation }: { content: string; fileContext: MarkdownFileContext; onSelection: (selection: FileTextSelection | null) => void; annotations?: readonly FileAnnotationSummary[]; onOpenAnnotation?: (id: string) => void }) {
  const root = useRef<HTMLDivElement>(null)
  const headingElements = useRef(new Map<string, HTMLElement>())
  const [outline, setOutline] = useState<BlockDocumentOutlineItem[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [markers, setMarkers] = useState<Array<{ id: string; number: number; top: number }>>([])
  useLayoutEffect(() => {
    const article = root.current?.querySelector('article')
    if (!article) return
    const measure = () => {
      const top = article.getBoundingClientRect().top
      const blocks = [...article.querySelectorAll<HTMLElement>('p,li,pre,td,h1,h2,h3,h4,h5,h6')]
      setMarkers(annotations.flatMap((annotation, index) => {
        const needle = annotation.quotePreview.trim()
        if (!needle) return []
        const candidates = blocks.filter((block) => block.textContent?.includes(needle))
        const precise = candidates.filter((block) => !candidates.some((child) => child !== block && block.contains(child)))
        return precise.length === 1 ? [{ id: annotation.id, number: index + 1, top: precise[0].getBoundingClientRect().top - top }] : []
      }))
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(article)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [annotations, content])
  useEffect(() => {
    const headings = [...(root.current?.querySelectorAll<HTMLElement>('article h1, article h2, article h3, article h4, article h5, article h6') ?? [])]
    const entries = headings.map((element, index) => {
      const id = `file-heading-${index}`
      element.dataset.fileHeading = id
      return { id, label: element.textContent ?? '', level: Number(element.tagName.slice(1)) }
    })
    headingElements.current = new Map(headings.map((element, index) => [entries[index].id, element]))
    setOutline(entries)
    setActiveId(entries[0]?.id ?? null)
  }, [content, fileContext.relativePath, fileContext.workspacePath])
  const captureSelection = () => {
    const selected = window.getSelection()
    if (!selected || selected.rangeCount === 0 || selected.isCollapsed || !root.current?.contains(selected.anchorNode) || !root.current.contains(selected.focusNode)) { onSelection(null); return }
    const text = selected.toString()
    if (!text) { onSelection(null); return }
    const rect = selected.getRangeAt(0).getBoundingClientRect()
    onSelection({ text, ...uniqueFileSelectionLineRange(content, text), rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } })
  }
  const scrollTo = (id: string) => { headingElements.current.get(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); setActiveId(id) }
  return <div className="file-markdown-preview">
    <div ref={root} className="file-markdown-preview__scroll" onPointerUp={captureSelection} onKeyUp={captureSelection} onScroll={() => {
      const edge = (root.current?.getBoundingClientRect().top ?? 0) + 72
      const current = [...headingElements.current].reverse().find(([, element]) => element.getBoundingClientRect().top <= edge)
      setActiveId(current?.[0] ?? outline[0]?.id ?? null)
    }} onClickCapture={(event) => {
      const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
      if (!link) return
      const fragment = link.getAttribute('href')!.slice(1)
      const heading = outline.find((item) => slugifyHeadingLookup(item.label) === slugifyHeadingLookup(fragment))
      if (heading) { event.preventDefault(); scrollTo(heading.id) }
    }}>
      <article className="file-markdown-preview__body"><ChatRichMarkdown text={content} fileContext={fileContext} />{onOpenAnnotation && markers.map((marker) => <button key={marker.id} type="button" className="file-markdown-preview__annotation file-annotation-number" style={{ top: marker.top }} aria-label={`打开批注 ${marker.number}`} data-hbs-tooltip={`批注 ${marker.number}`} onClick={() => onOpenAnnotation(marker.id)}>{marker.number}</button>)}</article>
    </div>
    <BlockDocumentOutlineNavigator items={outline} activeId={activeId} onSelect={(item) => scrollTo(item.id)} className="file-markdown-preview__outline" />
  </div>
}
