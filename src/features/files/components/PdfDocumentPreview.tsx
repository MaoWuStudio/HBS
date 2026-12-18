// SPDX-License-Identifier: MPL-2.0
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { ChevronLeft, ChevronRight, Search, X } from 'lucide-react'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { PDFViewer, EventBus, PDFLinkService } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { useI18n } from '@/i18n/I18nProvider'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { OFFICE_LAYOUT_MESSAGES } from '@shared/i18n/catalogs/office-layout'
import { DocumentPreviewControls, DocumentZoomControl, DocumentZoomDialog, type DocumentPreviewAction, type DocumentPreviewHandle, type DocumentZoom } from './DocumentPreviewControls'
import { downloadPdf, printPdf } from './pdfDocumentActions'
import 'pdfjs-dist/web/pdf_viewer.css'
import './PdfDocumentPreview.css'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
interface Runtime { viewer: PDFViewer; bus: EventBus; links: PDFLinkService; pdf?: pdfjs.PDFDocumentProxy; outline?: Promise<Outline> }
type Outline = Awaited<ReturnType<pdfjs.PDFDocumentProxy['getOutline']>> | null

function Thumbnail({ pdf, page, onClick }: { pdf: pdfjs.PDFDocumentProxy; page: number; onClick: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const target = canvas.current!
    let disposed = false, task: pdfjs.RenderTask | undefined
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void pdf.getPage(page).then(async source => {
        if (disposed) return
        const viewport = source.getViewport({ scale: 150 / source.getViewport({ scale: 1 }).width })
        target.width = Math.ceil(viewport.width); target.height = Math.ceil(viewport.height)
        task = source.render({ canvas: target, viewport }); await task.promise
      }).catch(() => {})
    })
    observer.observe(target)
    return () => { disposed = true; observer.disconnect(); task?.cancel(); target.width = target.height = 0 }
  }, [pdf, page])
  return <button type="button" className="pdf-document-thumbnail" onClick={onClick}><canvas ref={canvas} /><span>{page}</span></button>
}

export interface PdfDocumentPreviewProps {
  source: string; title: string; visible?: boolean; toolbarHost?: HTMLElement | null
  ref?: Ref<DocumentPreviewHandle>; controls?: ReactNode; extraActions?: () => DocumentPreviewAction[]
  headerActions?: ReactNode; printRequest?: number; onPrintRequestHandled?: (request: number) => void
  onRefresh?: () => void | Promise<void>; documentKey?: string
}

export function PdfDocumentPreview({ source, title, visible = true, toolbarHost, ref, controls, extraActions, headerActions, printRequest = 0, onPrintRequestHandled, onRefresh, documentKey = source }: PdfDocumentPreviewProps) {
  const { locale } = useI18n(), copy = OFFICE_LAYOUT_MESSAGES[locale]
  const container = useRef<HTMLDivElement>(null), pages = useRef<HTMLDivElement>(null), runtime = useRef<Runtime | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [operationError, setOperationError] = useState('')
  const [reload, setReload] = useState(0), [pdfDocument, setPdfDocument] = useState<pdfjs.PDFDocumentProxy | null>(null), [page, setPage] = useState(1)
  const count = pdfDocument?.numPages ?? 0
  const [zoom, setZoom] = useState<DocumentZoom>('auto'), zoomRef = useRef(zoom); zoomRef.current = zoom
  const [findOpen, setFindOpen] = useState(false), [query, setQuery] = useState(''), [matches, setMatches] = useState('')
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [outline, setOutline] = useState<{ items: Outline } | { error: string }>()
  const [outlineAttempt, setOutlineAttempt] = useState(0)
  const [thumbnails, setThumbnails] = useState(false), [zoomDialog, setZoomDialog] = useState(false)
  const [password, setPassword] = useState<{ update: (value: string) => void; wrong: boolean } | null>(null), [secret, setSecret] = useState('')
  const [printing, setPrinting] = useState(''), printAbort = useRef<AbortController | null>(null), printedRequest = useRef(0)
  const stage = useRef<HTMLDivElement>(null)
  const pager = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = stage.current
    if (!element || !count || !visible) return
    let timer: ReturnType<typeof setTimeout>
    const wake = () => {
      pager.current?.removeAttribute('data-idle')
      clearTimeout(timer)
      timer = setTimeout(() => pager.current?.setAttribute('data-idle', ''), 2000)
    }
    wake()
    element.addEventListener('pointermove', wake)
    return () => { clearTimeout(timer); element.removeEventListener('pointermove', wake) }
  }, [count, visible])
  const [spread, setSpread] = useState(false)
  const savedView = useRef({ source: '', page: 1, top: 0, left: 0 })
  const centerNarrowPageHorizontally = () => {
    const viewer = runtime.current?.viewer as (PDFViewer & { getPageView?: (index: number) => { div?: HTMLElement; viewport?: { width: number } } | undefined }) | undefined
    const host = container.current
    if (!viewer?.pagesCount || !host?.clientWidth || typeof viewer.getPageView !== 'function') return
    const pageView = viewer.getPageView(viewer.currentPageNumber - 1)
    const pageWidth = pageView?.div?.offsetWidth || pageView?.viewport?.width || 0
    if (!pageWidth || pageWidth >= host.clientWidth - 20) return
    if (pageView?.div && host.scrollWidth > host.clientWidth) {
      const targetLeft = pageView.div.offsetLeft - (host.clientWidth - pageWidth) / 2
      host.scrollLeft = Math.max(0, Math.round(targetLeft))
    } else {
      host.scrollLeft = 0
    }
  }
  const applyZoom = (next: DocumentZoom) => {
    zoomRef.current = next; setZoom(next)
    const viewer = runtime.current?.viewer as (PDFViewer & { getPageView?: (index: number) => { div?: HTMLElement; viewport?: { width: number } } | undefined }) | undefined
    const host = container.current
    if (viewer?.pagesCount && host?.clientWidth && host.clientHeight) {
      if (next === 'auto') {
        const pageView = typeof viewer.getPageView === 'function' ? viewer.getPageView(viewer.currentPageNumber - 1) : undefined
        const unscaledWidth = pageView?.viewport?.width && viewer.currentScale > 0
          ? pageView.viewport.width / viewer.currentScale
          : 0
        if (unscaledWidth > 0) {
          const fitWidthScale = (host.clientWidth - 28) / unscaledWidth
          viewer.currentScaleValue = fitWidthScale < 1 ? 'page-width' : '1'
        } else {
          viewer.currentScaleValue = 'page-width'
          if (viewer.currentScale > 1) viewer.currentScaleValue = '1'
        }
        centerNarrowPageHorizontally()
      } else if (next === 'page') {
        viewer.currentScaleValue = 'page-fit'
        const pageView = typeof viewer.getPageView === 'function' ? viewer.getPageView(viewer.currentPageNumber - 1) : undefined
        if (pageView?.viewport) {
          viewer.currentScaleValue = String(Math.min((host.clientWidth - 48) / pageView.viewport.width, (host.clientHeight - 72) / pageView.viewport.height) * viewer.currentScale)
        }
        centerNarrowPageHorizontally()
      } else {
        viewer.currentScaleValue = next === 'width' ? 'page-width' : String(next)
        if (next !== 'width') centerNarrowPageHorizontally()
      }
    }
  }
  const run = (action: () => Promise<void>) => {
    const owner = runtime.current
    setOperationError('')
    void action().catch(cause => { if (runtime.current === owner) setOperationError(cause instanceof Error ? cause.message : String(cause)) })
  }
  const print = async () => {
    const pdf = runtime.current?.pdf
    if (!pdf || printAbort.current) return
    const abort = new AbortController(); printAbort.current = abort
    try { await printPdf(pdf, abort.signal, (index, total) => setPrinting(`${copy.printing} ${index}/${total}`)) }
    catch (cause) { if (!abort.signal.aborted) throw cause }
    finally { if (printAbort.current === abort) { printAbort.current = null; setPrinting('') } }
  }
  const refresh = () => {
    savedView.current = { source: documentKey, page: runtime.current?.viewer.currentPageNumber ?? 1, top: container.current?.scrollTop ?? 0, left: container.current?.scrollLeft ?? 0 }
    if (onRefresh) run(async () => { await onRefresh() }); else setReload(value => value + 1)
  }
  const getActions = (): DocumentPreviewAction[] => [
    { label: copy.zoom, click: () => setZoomDialog(true) },
    { label: copy.find, click: () => setFindOpen(true), disabled: !count },
    { label: copy.outline, click: () => { setOutlineOpen(value => !value); setThumbnails(false) }, disabled: !count },
    { label: copy.thumbnails, click: () => { setThumbnails(value => !value); setOutlineOpen(false) }, disabled: !count },
    { label: copy.rotate, click: () => { const viewer = runtime.current?.viewer; if (viewer) { viewer.pagesRotation = (viewer.pagesRotation + 90) % 360; applyZoom(zoomRef.current) } }, disabled: !count },
    { label: spread ? copy.single : copy.spread, click: () => { const viewer = runtime.current?.viewer; if (viewer) { viewer.spreadMode = spread ? 0 : 1; setSpread(!spread) } }, disabled: !count },
    { label: copy.printAction, click: () => run(print), disabled: !count || Boolean(printing) },
    { label: copy.download, click: () => { const pdf = runtime.current?.pdf; if (pdf) run(() => downloadPdf(pdf, title)) }, disabled: !count },
    ...(extraActions?.() ?? []), { label: copy.refresh, click: refresh },
  ]
  useImperativeHandle(ref, () => ({ getActions }))

  useEffect(() => {
    setPrinting('')
    let disposed = false, task: pdfjs.PDFDocumentLoadingTask | undefined, resize: ResizeObserver | undefined
    let settleTimer: ReturnType<typeof setTimeout> | undefined, raf = 0, resizing: MutationObserver | undefined
    const abort = new AbortController(), host = container.current!, viewerElement = pages.current!
    setLoading(true); setError(''); setOperationError(''); setPdfDocument(null); setPage(1); setPassword(null); setSecret(''); setOutline(undefined); setMatches(''); setSpread(false)
    const restored = savedView.current.source === documentKey ? savedView.current : null
    void (async () => {
      // pdf_viewer consumes the core's global export; import it after the core module.
      const { EventBus, PDFLinkService, PDFFindController, PDFViewer, GenericL10n, DownloadManager } = await import('pdfjs-dist/web/pdf_viewer.mjs')
      if (disposed) return
      const bus = new EventBus(), links = new PDFLinkService({ eventBus: bus, externalLinkTarget: 2, externalLinkRel: 'noopener noreferrer' })
      const find = new PDFFindController({ eventBus: bus, linkService: links })
      const assets = new URL('pdf-preview/', document.baseURI).href
      const options = { container: host, viewer: viewerElement, eventBus: bus, linkService: links, findController: find, downloadManager: new DownloadManager(), l10n: new GenericL10n(locale), imageResourcesPath: `${assets}web/images/`, abortSignal: abort.signal }
      const viewer = new PDFViewer(options)
      runtime.current = { viewer, bus, links }; links.setViewer(viewer)
      bus.on('pagesinit', () => {
        if (!disposed) {
          applyZoom(zoomRef.current)
          if (restored) { viewer.currentPageNumber = restored.page; host.scrollTop = restored.top; host.scrollLeft = restored.left }
          else { host.scrollTop = 0; centerNarrowPageHorizontally() }
        }
      })
      bus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
        if (!disposed) {
          setPage(pageNumber)
          if (zoomRef.current !== 'width') centerNarrowPageHorizontally()
        }
      })
      bus.on('updatefindmatchescount', ({ matchesCount }: { matchesCount: { current: number; total: number } }) => { if (!disposed) setMatches(`${matchesCount.current}/${matchesCount.total}`) })
      bus.on('updatefindcontrolstate', ({ state }: { state: number }) => { if (!disposed && state === 1) setMatches(copy.noMatches) })
      // No scripting manager is installed; document JavaScript is never executed.
      task = pdfjs.getDocument({ url: source, cMapUrl: `${assets}cmaps/`, cMapPacked: true, standardFontDataUrl: `${assets}standard_fonts/`, wasmUrl: `${assets}wasm/`, iccUrl: `${assets}iccs/`, useWorkerFetch: false, enableXfa: true })
      task.onPassword = (update: (value: string) => void, reason: number) => { if (!disposed) { setPassword({ update, wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD }); setLoading(false) } }
      const pdf = await task.promise
      if (disposed) return
      runtime.current.pdf = pdf; links.setDocument(pdf); viewer.setDocument(pdf)
      setPassword(null); setPdfDocument(pdf); setLoading(false)
      const update = () => {
        if (disposed || document.body.hasAttribute('data-hbs-panel-resizing') || !host.clientWidth || !host.clientHeight) return
        if (typeof zoomRef.current !== 'number') applyZoom(zoomRef.current)
        viewer.update()
      }
      const cancelResize = () => { clearTimeout(settleTimer); cancelAnimationFrame(raf) }
      resize = new ResizeObserver(() => {
        cancelResize()
        if (!document.body.hasAttribute('data-hbs-panel-resizing')) settleTimer = setTimeout(() => { raf = requestAnimationFrame(update) }, 100)
      })
      resizing = new MutationObserver(() => { cancelResize(); if (!document.body.hasAttribute('data-hbs-panel-resizing')) update() })
      resizing.observe(document.body, { attributes: true, attributeFilter: ['data-hbs-panel-resizing'] })
      resize.observe(host)
      host.addEventListener('wheel', event => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault(); applyZoom(viewer.currentScale * (event.deltaY < 0 ? 1.1 : 1 / 1.1))
      }, { passive: false, signal: abort.signal })
    })().catch(cause => { if (!disposed) { setLoading(false); setError(cause instanceof Error ? cause.message : String(cause)) } })
    return () => {
      if (runtime.current?.pdf) savedView.current = { source: documentKey, page: runtime.current.viewer.currentPageNumber, top: host.scrollTop, left: host.scrollLeft }
      disposed = true; clearTimeout(settleTimer); cancelAnimationFrame(raf); resizing?.disconnect(); abort.abort(); resize?.disconnect(); printAbort.current?.abort(); printAbort.current = null
      // PDF.js accepts null to detach a document; its component declarations omit that overload.
      runtime.current?.viewer.setDocument(null as unknown as pdfjs.PDFDocumentProxy); runtime.current = null
      void task?.destroy().catch(() => {}); viewerElement.replaceChildren()
    }
  }, [source, documentKey, reload, locale])
  useEffect(() => {
    const owner = runtime.current
    if (!outlineOpen || !pdfDocument || owner?.pdf !== pdfDocument) return
    let active = true
    if (!owner.outline) setOutline(undefined)
    const request = owner.outline ??= Promise.resolve().then(() => pdfDocument.getOutline())
    void request.then(items => {
      if (active && runtime.current === owner) setOutline({ items })
    }).catch(cause => {
      if (owner.outline === request) owner.outline = undefined
      if (active && runtime.current === owner) setOutline({ error: cause instanceof Error ? cause.message : String(cause) })
    })
    return () => { active = false }
  }, [outlineOpen, pdfDocument, outlineAttempt])
  useEffect(() => { if (visible) { const viewer = runtime.current?.viewer; if (viewer?.pagesCount) { applyZoom(zoomRef.current); viewer.update() } } }, [visible])
  useEffect(() => {
    if (visible && count && runtime.current?.pdf && printRequest && printedRequest.current !== printRequest) {
      printedRequest.current = printRequest
      onPrintRequestHandled?.(printRequest)
      run(print)
    }
  }, [count, printRequest, visible])
  const find = (previous = false, again = false) => runtime.current?.bus.dispatch('find', { source: container.current, type: again ? 'again' : '', query, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false })
  useEffect(() => { if (findOpen && count) find() }, [query, findOpen, count])
  const closeFind = () => { setFindOpen(false); runtime.current?.bus.dispatch('findbarclose', { source: container.current }) }
  const navigate = (next: number) => { if (runtime.current && Number.isInteger(next) && next >= 1 && next <= count) runtime.current.viewer.currentPageNumber = next }
  const renderOutline = (items: Outline): ReactNode => items?.map((item, index) => <li key={index}><button type="button" onClick={() => {
    if (item.url) run(() => openPreferredBrowserLink({ url: item.url! }).then(() => undefined))
    else if (item.dest) void runtime.current?.links.goToDestination(item.dest)
  }}>{item.title}</button>{item.items.length ? <ul>{renderOutline(item.items)}</ul> : null}</li>)
  return <div className="document-preview pdf-document-preview" onKeyDown={event => {
    if (!(event.ctrlKey || event.metaKey)) return
    const key = event.key.toLowerCase()
    if (key === 'f') { event.preventDefault(); event.stopPropagation(); setFindOpen(true) }
    if (key === 'p') { event.preventDefault(); event.stopPropagation(); run(print) }
    if (key === 's') { event.preventDefault(); event.stopPropagation(); const pdf = runtime.current?.pdf; if (pdf) run(() => downloadPdf(pdf, title)) }
  }}>
    <DocumentPreviewControls title={title} toolbarHost={toolbarHost} getActions={getActions} headerActions={headerActions}>{controls}<DocumentZoomControl value={zoom} onChange={applyZoom} /></DocumentPreviewControls>
    <div className="pdf-document-body">
      {outlineOpen ? <aside className="pdf-document-outline"><button type="button" aria-label={copy.close} onClick={() => setOutlineOpen(false)}><X size={14} /></button>{
        !outline ? <progress aria-label={copy.outline} />
          : 'error' in outline ? <div role="alert">{outline.error} <button type="button" onClick={() => setOutlineAttempt(value => value + 1)}>{copy.retry}</button></div>
            : outline.items?.length ? <ul>{renderOutline(outline.items)}</ul> : <p>{copy.noOutline}</p>
      }</aside> : null}
      {thumbnails && pdfDocument ? <aside className="pdf-document-outline"><button type="button" aria-label={copy.close} onClick={() => setThumbnails(false)}><X size={14} /></button>{Array.from({ length: count }, (_, index) => <Thumbnail key={index} pdf={pdfDocument} page={index + 1} onClick={() => navigate(index + 1)} />)}</aside> : null}
      <div ref={stage} className="pdf-document-stage">
        <div ref={container} className="pdf-document-scroll" tabIndex={0} aria-label={title} onClick={event => {
          const anchor = (event.target as Element).closest?.('a[href]')
          if (anchor instanceof HTMLAnchorElement && /^https?:/iu.test(anchor.href)) { event.preventDefault(); event.stopPropagation(); run(() => openPreferredBrowserLink({ url: anchor.href }).then(() => undefined)) }
        }}><div ref={pages} className="pdfViewer" /></div>
        {loading ? <div className="document-preview-status" role="status">{copy.pdfLoading}</div> : null}
        {error ? <div className="document-preview-state" role="alert">{copy.pdfFailed}{error} <button type="button" onClick={refresh}>{copy.retry}</button></div> : null}
        {password ? <form className="pdf-document-password" onSubmit={event => { event.preventDefault(); setLoading(true); password.update(secret); setSecret('') }}><label>{password.wrong ? copy.passwordWrong : copy.password}<input autoFocus type="password" aria-label={copy.password} value={secret} onChange={event => setSecret(event.target.value)} /></label><button type="submit">{copy.unlock}</button></form> : null}
        {count ? <div ref={pager} className="pdf-document-pages"><button type="button" aria-label={copy.previous} disabled={page <= 1} onClick={() => navigate(page - 1)}><ChevronLeft size={14} /></button><input aria-label={copy.page} key={page} type="number" defaultValue={page} min={1} max={count} onBlur={event => { navigate(Number(event.target.value)); event.target.value = String(runtime.current?.viewer.currentPageNumber ?? page) }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} /><span>/ {count}</span><button type="button" aria-label={copy.next} disabled={page >= count} onClick={() => navigate(page + 1)}><ChevronRight size={14} /></button></div> : null}
      </div>
    </div>
    {findOpen ? <div className="pdf-document-find"><Search size={14} /><input autoFocus aria-label={copy.find} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') find(event.shiftKey, true); if (event.key === 'Escape') { event.stopPropagation(); closeFind() } }} /><span role="status">{matches}</span><button type="button" aria-label={copy.findPrevious} onClick={() => find(true, true)}><ChevronLeft size={14} /></button><button type="button" aria-label={copy.findNext} onClick={() => find(false, true)}><ChevronRight size={14} /></button><button type="button" aria-label={copy.close} onClick={closeFind}><X size={14} /></button></div> : null}
    {printing || operationError ? <div className="document-preview-status" role={operationError ? 'alert' : 'status'}>{operationError || printing}<button type="button" onClick={() => { printAbort.current?.abort(); setOperationError('') }}>{printing ? copy.cancel : copy.close}</button></div> : null}
    {zoomDialog ? <DocumentZoomDialog value={zoom} onChange={applyZoom} onClose={() => setZoomDialog(false)} /> : null}
  </div>
}
