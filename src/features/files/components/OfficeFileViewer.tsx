// SPDX-License-Identifier: MPL-2.0
import { createElement, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { useOfficeWorkbookPreview } from '@/features/files/useOfficeWorkbookPreview'
import { ImageOff, Loader2 } from 'lucide-react'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { officeColumnLabel, officeRangeLabel, type ChatAttachmentPreviewSource, type OfficeCellRange, type OfficeDocumentNode, type WorkspaceOfficePreview, type WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { bindChatReferenceTarget } from '@/features/chat/attachments/chatReferenceTargets'
import { useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import type { FileViewerMetaItem } from './FileViewerFrame'
import type { DocumentPreviewHandle } from './DocumentPreviewControls'
import { FileSelectionToolbar } from './FileSelectionToolbar'
import { formatBytes } from './fileViewerFormatting'
import { OfficePreviewWarnings } from './OfficePreviewWarnings'
import { OfficePreviewSwitcher } from './OfficePreviewSwitcher'
import './FileMarkdownPreview.css'
import './OfficeFileViewer.css'

const ROW_PAGE = 100
const COLUMN_PAGE = 20
const FIRST_PAGE: Readonly<{ sheetIndex: number; rowOffset: number; columnOffset: number }> = Object.freeze({ sheetIndex: 0, rowOffset: 0, columnOffset: 0 })

function DocumentNodes({ nodes }: { nodes: readonly OfficeDocumentNode[] }) {
  return <>{nodes.map((node, index) => {
    if (node.type === 'text') return node.text
    const children = <DocumentNodes nodes={node.children} />
    if (node.tag === 'img') return node.src ? <img key={index} src={node.src} alt={node.alt ?? ''} /> : <span key={index} className="office-document__missing-image"><ImageOff size={16} />{node.alt}</span>
    if (node.tag === 'br' || node.tag === 'hr') return createElement(node.tag, { key: index })
    if (node.tag === 'a') return node.href ? <a key={index} href={node.href} data-hbs-cap="office-link" ref={(element) => bindChatReferenceTarget(element, { kind: 'web', url: node.href!, title: node.href! })} onClick={(event) => event.preventDefault()}>{children}</a> : <span key={index}>{children}</span>
    if (node.tag === 'table') {
      const groups: ReactNode[] = []
      let rows: OfficeDocumentNode[] = []
      const flush = () => { if (rows.length) { groups.push(<tbody key={`rows-${groups.length}`}><DocumentNodes nodes={rows} /></tbody>); rows = [] } }
      for (const child of node.children) {
        if (child.type === 'element' && child.tag === 'tr') rows.push(child)
        else { flush(); groups.push(<DocumentNodes key={`part-${groups.length}`} nodes={[child]} />) }
      }
      flush()
      return <table key={index}>{groups}</table>
    }
    return createElement(node.tag, { key: index, ...(node.columnSpan ? { colSpan: node.columnSpan } : {}), ...(node.rowSpan ? { rowSpan: node.rowSpan } : {}) }, children)
  })}</>
}

function normalizedRange(anchor: { row: number; column: number }, end: { row: number; column: number }): OfficeCellRange {
  return { startRow: Math.min(anchor.row, end.row), startColumn: Math.min(anchor.column, end.column), endRow: Math.max(anchor.row, end.row), endColumn: Math.max(anchor.column, end.column) }
}

function OfficeFileContent({ file, resourceKey: selectionResourceKey, workspacePath = null, attachmentSource, operationContext = null, loading = false, visible = true, onOpenInSystem = null, statusBarItems = [], onAnnotate, actionsRef }: {
  file: WorkspaceFileResource
  resourceKey?: string
  workspacePath?: string | null
  attachmentSource?: ChatAttachmentPreviewSource
  operationContext?: WorkspaceFileOperationContext | null
  loading?: boolean
  visible?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
  onAnnotate?: (selection: FileTextSelection) => void
  actionsRef?: Ref<DocumentPreviewHandle>
}) {
  const { t } = useI18n()
  const toast = useWorkbenchStore((state) => state.addToast)
  const [pageState, setPageState] = useState({ key: '', ...FIRST_PAGE })
  const [preview, setPreview] = useState<{ key: string; value: WorkspaceOfficePreview } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [range, setRange] = useState<OfficeCellRange | null>(null)
  const [selection, setSelection] = useState<FileTextSelection | null>(null)
  const [copying, setCopying] = useState(false)
  const [expandedSlide, setExpandedSlide] = useState<number | null>(null)
  const anchorCell = useRef<{ row: number; column: number } | null>(null)
  const selectionRect = useRef<FileTextSelection['rect']>({ left: 0, right: 0, top: 0, bottom: 0 })
  const pending = useRef(new Set<string>())
  const copyRequest = useRef<string | null>(null)
  const revision = useRef<string | undefined>(undefined)
  const contentRoot = useRef<HTMLDivElement>(null)
  const contextRef = useRef(operationContext)
  contextRef.current = operationContext
  const contextKey = JSON.stringify(operationContext)
  const attachmentKey = useMemo(() => JSON.stringify(attachmentSource), [attachmentSource])
  const attachmentRef = useRef(attachmentSource)
  attachmentRef.current = attachmentSource
  const resourceKey = `${workspacePath ?? ''}\n${file.path}\n${file.lastModifiedAt}\n${file.byteLength}\n${contextKey}\n${attachmentKey ?? ''}`
  const pageKey = `${resourceKey}\n${reload}`
  const getWorkbookId = useOfficeWorkbookPreview(file.path, pageKey, visible)
  const page = useMemo(() => pageState.key === pageKey ? { sheetIndex: pageState.sheetIndex, rowOffset: pageState.rowOffset, columnOffset: pageState.columnOffset } : FIRST_PAGE, [pageState, pageKey])
  const setPage = (next: typeof FIRST_PAGE) => setPageState({ key: pageKey, ...next })
  const resourceRef = useRef(resourceKey)
  resourceRef.current = resourceKey
  const name = file.path.split(/[\\/]/u).at(-1) ?? file.path
  const data = preview?.key === resourceKey ? preview.value : null
  const sheet = data?.kind === 'sheet' ? data.sheets[data.sheetIndex] : undefined
  const cells = useMemo(() => new Map(data?.kind === 'sheet' ? data.cells.map((cell) => [`${cell.row}:${cell.column}`, cell]) : []), [data])

  const cancel = useCallback((requestId: string) => {
    pending.current.delete(requestId)
    void window.workbench?.cancelWorkspaceOfficePreview?.(requestId).catch(() => undefined)
  }, [])
  const read = useCallback(async (options: Omit<WorkspaceOfficePreviewOptions, 'requestId'>, requestId: string): Promise<WorkspaceOfficePreview> => {
    pending.current.add(requestId)
    try {
      const opening = getWorkbookId()
      if (opening) {
        options = { ...options, workbookId: await opening }
        if (!pending.current.has(requestId)) throw new DOMException('Preview closed', 'AbortError')
      }
      if (attachmentRef.current && window.workbench?.readChatAttachmentOfficePreview) return await window.workbench.readChatAttachmentOfficePreview(attachmentRef.current, { ...options, requestId })
      if (!workspacePath || !window.workbench?.readWorkspaceOfficePreview) throw new Error(t('officePreview.unavailable'))
      return await window.workbench.readWorkspaceOfficePreview(workspacePath, file.path, { ...options, requestId }, contextRef.current)
    }
    finally { pending.current.delete(requestId) }
  }, [workspacePath, file.path, contextKey, attachmentKey, t, getWorkbookId])
  useEffect(() => {
    revision.current = undefined
    setPreview(null); setError(null); setRange(null); setSelection(null); setExpandedSlide(null); setCopying(false)
    anchorCell.current = null
    return () => { for (const id of [...pending.current]) cancel(id); copyRequest.current = null }
  }, [resourceKey, reload, cancel])
  useEffect(() => {
    if (!visible) {
      if (copyRequest.current) { cancel(copyRequest.current); copyRequest.current = null; setCopying(false) }
      setBusy(false)
      return
    }
    let disposed = false
    const requestId = crypto.randomUUID()
    setBusy(true); setError(null)
    void read({ ...page, rowLimit: ROW_PAGE, columnLimit: COLUMN_PAGE, ...(revision.current ? { expectedRevision: revision.current } : {}) }, requestId).then((value) => {
      if (disposed) return
      revision.current = value.revision
      setPreview({ key: resourceKey, value })
    }).catch((cause: unknown) => { if (!disposed) setError(cause instanceof Error ? cause.message : String(cause)) }).finally(() => { if (!disposed) setBusy(false) })
    return () => { disposed = true; cancel(requestId) }
  }, [resourceKey, reload, page, read, cancel, visible])
  useEffect(() => {
    if (!visible || data?.kind !== 'sheet' || !range) return
    let disposed = false
    const requestId = crypto.randomUUID()
    setSelection(null)
    void read({ mode: 'text', sheetIndex: data.sheetIndex, range, expectedRevision: data.revision }, requestId).then((value) => {
      if (disposed || value.kind !== 'text' || !value.text.trim()) return
      setSelection({ text: value.text, sourceLabel: `${name} · ${value.selectionLabel ?? officeRangeLabel(range)}`, rect: selectionRect.current, ...(selectionResourceKey ? { resourceKey: selectionResourceKey } : {}) })
    }).catch((cause: unknown) => { if (!disposed) toast({ type: 'error', message: cause instanceof Error ? cause.message : String(cause) }) })
    return () => { disposed = true; cancel(requestId) }
  }, [range, data, name, resourceKey, selectionResourceKey, read, cancel, toast, visible])

  const clearSelection = () => { setRange(null); setSelection(null); anchorCell.current = null }
  const captureTextSelection = () => {
    const selected = window.getSelection()
    if (!selected || selected.rangeCount === 0 || selected.isCollapsed || !contentRoot.current?.contains(selected.anchorNode) || !contentRoot.current.contains(selected.focusNode)) { setSelection(null); return }
    const text = selected.toString()
    if (!text.trim()) { setSelection(null); return }
    const rect = selected.getRangeAt(0).getBoundingClientRect()
    const element = selected.anchorNode instanceof Element ? selected.anchorNode : selected.anchorNode?.parentElement
    const slide = element?.closest<HTMLElement>('[data-office-slide]')?.dataset.officeSlide
    setSelection({ text, sourceLabel: slide ? `${name} · ${t('officePreview.slideNumber', { page: Number(slide) + 1 })}` : name, ...(selectionResourceKey ? { resourceKey: selectionResourceKey } : {}), rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } })
  }
  const copy = async () => {
    if (copyRequest.current) { cancel(copyRequest.current); copyRequest.current = null; setCopying(false); return }
    if (!data) return
    const identity = resourceKey
    const requestId = crypto.randomUUID()
    copyRequest.current = requestId
    setCopying(true)
    try {
      const value = data.kind === 'document' ? { kind: 'text' as const, text: selection?.text ?? data.text }
        : await read({ mode: 'text', ...(data.kind === 'sheet' ? { sheetIndex: data.sheetIndex, ...(range ? { range } : {}) } : {}), expectedRevision: data.revision }, requestId)
      if (copyRequest.current !== requestId || resourceRef.current !== identity) return
      if (value.kind !== 'text') throw new Error(t('officePreview.unavailable'))
      await navigator.clipboard.writeText(value.text)
      toast({ type: 'success', message: t('officePreview.copied') })
    } catch (cause) { if (copyRequest.current === requestId && resourceRef.current === identity) toast({ type: 'error', message: cause instanceof Error ? cause.message : String(cause) }) }
    finally { if (copyRequest.current === requestId) { copyRequest.current = null; setCopying(false) } }
  }
  const kindLabel = data?.kind === 'sheet' ? t('officePreview.sheet') : data?.kind === 'document' ? 'Word' : data?.kind === 'slides' ? t('officePreview.slides') : 'Office'
  const meta = [
    { key: 'kind', content: kindLabel }, { key: 'size', content: formatBytes(file.byteLength) }, { key: 'readonly', content: t('officePreview.readonly') },
    ...(sheet ? [{ key: 'sheet', content: `${sheet.name} · ${t('officePreview.dimensions', { rows: sheet.rowCount, columns: sheet.columnCount })}` }] : []),
    ...(data?.kind === 'slides' ? [{ key: 'slides', content: t('officePreview.pageCount', { count: data.slides.length }) }] : []),
    ...(range ? [{ key: 'selection', content: officeRangeLabel(range) }] : []),
  ]
  useImperativeHandle(actionsRef, () => ({ getActions: () => [
    { label: copying ? t('officePreview.cancelCopy') : t('officePreview.copy'), click: () => { void copy() }, disabled: !data || busy },
    { label: t('officePreview.reload'), click: () => setReload(value => value + 1) },
    ...(busy ? [{ label: t('officePreview.cancel'), click: () => { for (const id of [...pending.current]) cancel(id) } }] : []),
  ] }))
  return <div className="office-viewer office-viewer__body" aria-busy={loading || busy}>
    {error ? <div className="office-viewer__error" role="alert">{error}</div> : null}
    {!data && busy ? <div className="office-viewer__loading"><Loader2 size={18} className="code-viewer__state-spinner" />{t('officePreview.loading')}</div> : null}
    {data?.kind === 'sheet' && sheet ? <>
      <div className="office-sheet__scroll" onClick={(event) => { if (event.target === event.currentTarget) clearSelection() }}>
        {data.rowCount && data.columnCount ? <table className="office-sheet" role="grid" aria-label={sheet.name} style={{ width: 34 + data.columnCount * 128 }}><thead><tr><th className="office-sheet__corner" />{Array.from({ length: data.columnCount }, (_, column) => <th key={column}>{officeColumnLabel(data.columnOffset + column)}</th>)}</tr></thead><tbody>
          {Array.from({ length: data.rowCount }, (_, localRow) => {
            const row = data.rowOffset + localRow
            return <tr key={row}><th className="office-sheet__row-number">{row + 1}</th>{Array.from({ length: data.columnCount }, (_, localColumn) => {
              const column = data.columnOffset + localColumn
              const cell = cells.get(`${row}:${column}`)
              const address = `${officeColumnLabel(column)}${row + 1}`
              const selected = Boolean(range && row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn)
              const outline = selected && range ? [[column === range.startColumn, 'inset 2px 0 var(--accent)'], [column === range.endColumn, 'inset -2px 0 var(--accent)'], [row === range.startRow, 'inset 0 2px var(--accent)'], [row === range.endRow, 'inset 0 -2px var(--accent)']].filter(([include]) => include).map(([, shadow]) => shadow).join(',') : undefined
              const select = (shift: boolean, element: HTMLElement) => { if (busy) return; const point = { row, column }; if (!shift || !anchorCell.current) anchorCell.current = point; setRange(normalizedRange(anchorCell.current!, point)); const bounds = element.getBoundingClientRect(); selectionRect.current = { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom } }
              return <td key={column} role="gridcell" tabIndex={0} data-office-cell={address} aria-label={`${address}: ${cell?.text ?? ''}`} aria-selected={selected} className={`${selected ? 'is-selected' : ''} ${cell?.numeric ? 'is-numeric' : ''} ${row === 0 ? 'is-first-row' : ''}`} style={{ boxShadow: outline } as CSSProperties} onClick={(event) => select(event.shiftKey, event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(event.shiftKey, event.currentTarget) } }}><span>{cell?.text ?? ''}</span></td>
            })}</tr>
          })}
        </tbody></table> : <div className="office-viewer__empty">{t('officePreview.emptySheet')}</div>}
      </div>
      <div className="office-sheet__pages"><button type="button" disabled={busy || data.rowOffset === 0} onClick={() => setPage({ ...page, rowOffset: Math.max(0, data.rowOffset - ROW_PAGE) })}>{t('officePreview.previousRows')}</button><span>{data.rowCount ? `${data.rowOffset + 1}–${data.rowOffset + data.rowCount}` : '0'} / {sheet.rowCount}</span><button type="button" disabled={busy || data.rowOffset + data.rowCount >= sheet.rowCount} onClick={() => setPage({ ...page, rowOffset: data.rowOffset + ROW_PAGE })}>{t('officePreview.nextRows')}</button><span className="office-sheet__pages-spacer" /><button type="button" disabled={busy || data.columnOffset === 0} onClick={() => setPage({ ...page, columnOffset: Math.max(0, data.columnOffset - COLUMN_PAGE) })}>{t('officePreview.previousColumns')}</button><button type="button" disabled={busy || data.columnOffset + data.columnCount >= sheet.columnCount} onClick={() => setPage({ ...page, columnOffset: data.columnOffset + COLUMN_PAGE })}>{t('officePreview.nextColumns')}</button></div>
      <div className="office-sheet__tabs" role="tablist" aria-label={t('officePreview.worksheets')}>{data.sheets.map((entry) => <button key={entry.index} type="button" role="tab" aria-selected={entry.index === data.sheetIndex} disabled={busy} onClick={() => { clearSelection(); setPage({ sheetIndex: entry.index, rowOffset: 0, columnOffset: 0 }) }}>{entry.name}</button>)}</div>
    </> : null}
    {data?.kind === 'document' ? <div ref={contentRoot} className="office-document__scroll" onPointerUp={captureTextSelection} onKeyUp={captureTextSelection}><article className="file-markdown-preview__body office-document"><DocumentNodes nodes={data.nodes} /></article><OfficePreviewWarnings warnings={data.warnings} /></div> : null}
    {data?.kind === 'slides' ? <div ref={contentRoot} className="office-slides" onPointerUp={captureTextSelection} onKeyUp={captureTextSelection}>{data.slides.map((slide) => <section key={slide.index} data-office-slide={slide.index}><button type="button" className="office-slide" style={{ aspectRatio: data.aspectRatio }} aria-expanded={expandedSlide === slide.index} onClick={() => setExpandedSlide((current) => current === slide.index ? null : slide.index)}><small>{slide.index + 1}</small><strong>{slide.title}</strong></button>{expandedSlide === slide.index ? <div className="office-slide__text">{slide.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div> : null}</section>)}</div> : null}
    {workspacePath ? <FileSelectionToolbar selection={selection} workspacePath={workspacePath} relativePath={file.path} visible={visible} onComplete={clearSelection} onAnnotate={onAnnotate} /> : null}
    <div className="document-preview-metadata">{[...meta, ...statusBarItems].map(item => <span key={item.key}>{item.content}</span>)}</div>
  </div>
}

export function OfficeFileViewer({
  toolbarHost,
  previewRef,
  ...props
}: Omit<Parameters<typeof OfficeFileContent>[0], 'actionsRef'> & {
  toolbarHost?: HTMLElement | null
  previewRef?: Ref<DocumentPreviewHandle>
}) {
  const content = useRef<DocumentPreviewHandle>(null)
  return <OfficePreviewSwitcher ref={previewRef} toolbarHost={toolbarHost} key={`${props.workspacePath ?? ''}\n${props.file.path}\n${JSON.stringify(props.attachmentSource)}`} {...props}
    contentActions={() => content.current?.getActions() ?? []} content={visible => <OfficeFileContent {...props} actionsRef={content} visible={visible} />} />
}
