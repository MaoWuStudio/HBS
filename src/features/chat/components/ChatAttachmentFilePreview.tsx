// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import type { ChatStoredAttachmentPreview, ChatZipArchiveEntryPreview } from '@shared/workspace/chatStoredAttachmentPreview'
import { officePreviewKind, type ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type { DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import { createWorkspaceFileResource } from '@/features/files/fileOpenRegistry'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'

const OfficeFileViewer = lazy(() => import('../../files/components/OfficeFileViewer').then(module => ({ default: module.OfficeFileViewer })))
const PdfDocumentPreview = lazy(() => import('../../files/components/PdfDocumentPreview').then(module => ({ default: module.PdfDocumentPreview })))

interface NotebookCellPreview {
  readonly kind: 'markdown' | 'code' | 'raw'
  readonly executionCount?: number | null
  readonly source: string
  readonly outputs: readonly string[]
}

function readNotebookStringLines(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((line) => typeof line === 'string')) return value.join('')
  return ''
}

function parseNotebookOutputs(rawOutputs: unknown): string[] {
  if (!Array.isArray(rawOutputs)) return []
  const items: string[] = []
  for (const entry of rawOutputs) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const out = entry as { output_type?: unknown; text?: unknown; data?: unknown; ename?: unknown; evalue?: unknown }
    if (out.output_type === 'stream') {
      const text = readNotebookStringLines(out.text).trimEnd()
      if (text) items.push(text)
    } else if ((out.output_type === 'execute_result' || out.output_type === 'display_data') && out.data && typeof out.data === 'object' && !Array.isArray(out.data)) {
      const plain = readNotebookStringLines((out.data as Record<string, unknown>)['text/plain']).trimEnd()
      if (plain) items.push(plain)
    } else if (out.output_type === 'error') {
      const errLine = [typeof out.ename === 'string' ? out.ename : '', typeof out.evalue === 'string' ? out.evalue : ''].filter(Boolean).join(': ')
      if (errLine) items.push(errLine)
    }
  }
  return items
}

function parseNotebookCells(rawText: string): NotebookCellPreview[] | null {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const doc = parsed as { nbformat?: unknown; cells?: unknown }
    if (typeof doc.nbformat !== 'number' || !Array.isArray(doc.cells)) return null
    return doc.cells.flatMap((cell): NotebookCellPreview[] => {
      if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return []
      const record = cell as { cell_type?: unknown; execution_count?: unknown; source?: unknown; outputs?: unknown }
      const kind = record.cell_type === 'markdown' || record.cell_type === 'code' || record.cell_type === 'raw' ? record.cell_type : null
      if (!kind) return []
      const source = readNotebookStringLines(record.source)
      const executionCount = typeof record.execution_count === 'number' ? record.execution_count : null
      const outputs = kind === 'code' ? parseNotebookOutputs(record.outputs) : []
      return [{ kind, executionCount, source, outputs }]
    })
  } catch {
    return null
  }
}

function parseInlineZipEntries(base64Content: string): { entries: ChatZipArchiveEntryPreview[]; totalEntries: number; truncated: boolean } | null {
  try {
    const bytes = Uint8Array.fromBase64(base64Content)
    if (bytes.length < 22) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const minPos = Math.max(0, bytes.length - 65_557)
    let eocd = -1
    for (let i = bytes.length - 22; i >= minPos; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) return null
    const cdSize = view.getUint32(eocd + 12, true)
    const cdOffset = view.getUint32(eocd + 16, true)
    if (cdOffset + cdSize > bytes.length) return null
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const entries: ChatZipArchiveEntryPreview[] = []
    let totalEntries = 0
    let cursor = cdOffset
    const end = cdOffset + cdSize
    while (cursor + 46 <= end) {
      if (view.getUint32(cursor, true) !== 0x02014b50) break
      const uncompressedSize = view.getUint32(cursor + 24, true)
      const nameLen = view.getUint16(cursor + 28, true)
      const extraLen = view.getUint16(cursor + 30, true)
      const commentLen = view.getUint16(cursor + 32, true)
      const nameStart = cursor + 46
      const nameEnd = nameStart + nameLen
      if (nameEnd > end) break
      const entryPath = decoder.decode(bytes.subarray(nameStart, nameEnd))
      totalEntries += 1
      if (entries.length < 500) {
        entries.push({ path: entryPath, byteLength: uncompressedSize, directory: entryPath.endsWith('/') })
      }
      cursor = nameEnd + extraLen + commentLen
    }
    return totalEntries > 0 || cdSize === 0 ? { entries, totalEntries, truncated: totalEntries > entries.length } : null
  } catch {
    return null
  }
}

function detectInlineMediaKind(name: string, mimeType?: string):
  | { kind: 'pdf' | 'video' | 'audio' | 'image'; mimeType: string }
  | null {
  const mime = (mimeType ?? '').trim().toLowerCase().split(';')[0]!.trim()
  if (mime === 'application/pdf' || /\.pdf$/iu.test(name)) return { kind: 'pdf', mimeType: 'application/pdf' }
  if (mime.startsWith('video/') || /\.(?:mp4|webm|mov|m4v|ogv)$/iu.test(name)) {
    return { kind: 'video', mimeType: mime.startsWith('video/') ? mime : 'video/mp4' }
  }
  if (mime.startsWith('audio/') || /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus|weba)$/iu.test(name)) {
    return { kind: 'audio', mimeType: mime.startsWith('audio/') ? mime : 'audio/mpeg' }
  }
  if (/^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/iu.test(mime) || /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/iu.test(name)) {
    return { kind: 'image', mimeType: mime.startsWith('image/') ? mime : 'image/png' }
  }
  return null
}

function ArchiveEntriesView({ entries, totalEntries, truncated, fillViewport = false, uiText }: {
  entries: readonly ChatZipArchiveEntryPreview[]
  totalEntries: number
  truncated: boolean
  fillViewport?: boolean
  uiText: ReturnType<typeof usePrototypeText>
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, ...(fillViewport ? { flex: 1, minHeight: 0, padding: '14px 18px', boxSizing: 'border-box' } : {}) }}>
      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', flex: 'none' }}>
        {uiText('压缩包目录清单 · 共 {{count}} 项', { count: totalEntries })}
      </div>
      <div style={{ ...(fillViewport ? { flex: 1, minHeight: 0 } : { maxHeight: '52vh' }), overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 10, background: 'var(--surface-1)' }}>
        {entries.length === 0 ? (
          <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text-tertiary)' }}>{uiText('压缩包为空')}</div>
        ) : (
          entries.map((entry, idx) => (
            <div key={`${entry.path}:${idx}`} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '6px 12px', borderTop: idx === 0 ? 'none' : '1px solid var(--border-subtle)', fontSize: 12 }}>
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono, monospace)', color: entry.directory ? 'var(--text-secondary)' : 'var(--text-primary)' }}>
                {entry.path}
              </span>
              {!entry.directory && (
                <span style={{ flex: 'none', fontSize: 11, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatBytes(entry.byteLength)}
                </span>
              )}
            </div>
          ))
        )}
      </div>
      {truncated && <p role="status" style={{ margin: 0, fontSize: 12, color: 'var(--text-tertiary)', flex: 'none' }}>{uiText('仅展示前 {{shown}} 项，完整内容可另存为后查看。', { shown: entries.length })}</p>}
    </div>
  )
}

function NotebookPreviewView({ cells, fillViewport = false, uiText }: { cells: readonly NotebookCellPreview[]; fillViewport?: boolean; uiText: ReturnType<typeof usePrototypeText> }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, ...(fillViewport ? { flex: 1, minHeight: 0, overflowY: 'auto', padding: '14px 18px 20px', boxSizing: 'border-box' } : {}) }}>
      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', flex: 'none' }}>
        {uiText('Notebook 预览 · {{count}} 个单元格', { count: cells.length })}
      </div>
      {cells.map((cell, idx) => (
        <div key={idx} style={{ flex: 'none', border: '1px solid var(--border-subtle)', borderRadius: 9, overflow: 'hidden', background: cell.kind === 'code' ? 'var(--code-bg)' : 'var(--surface-1)' }}>
          <div style={{ padding: '4px 10px', fontSize: 11, color: 'var(--text-faint)', borderBottom: '1px solid var(--border-subtle)' }}>
            {cell.kind === 'code' ? `In [${cell.executionCount ?? ' '}]` : cell.kind.toUpperCase()}
          </div>
          <pre style={{ margin: 0, padding: '8px 12px', fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--text-primary)' }}>{cell.source}</pre>
          {cell.outputs.length > 0 && (
            <pre style={{ margin: 0, padding: '6px 12px', fontSize: 11.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', borderTop: '1px dashed var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-secondary)' }}>
              {cell.outputs.join('\n')}
            </pre>
          )}
        </div>
      ))}
    </div>
  )
}

/** Preview the retained original. A source label never substitutes a current disk file. */
export function ChatAttachmentFilePreview({
  attachment,
  source,
  onOpenWorkspaceSource,
  toolbarHost,
  previewActionsRef,
  hideInlineActions = false,
  fillViewport = false,
  renderStoredText,
  onResolvedStoredText,
  children,
}: {
  attachment: ChatAttachment
  source?: ChatAttachmentPreviewSource
  onOpenWorkspaceSource?: () => void
  toolbarHost?: HTMLElement | null
  previewActionsRef?: Ref<DocumentPreviewHandle>
  hideInlineActions?: boolean
  fillViewport?: boolean
  renderStoredText?: (info: { text: string; truncated: boolean }) => ReactNode
  onResolvedStoredText?: (info: { text: string; truncated: boolean } | null) => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const office = officePreviewKind(attachment.name)
  const isNotebook = /\.ipynb$/iu.test(attachment.name)
  const isInlineZip = !office && !attachment.storedFile && attachment.content !== undefined && (attachment.mimeType === 'application/zip' || /\.zip$/iu.test(attachment.name))
  const inlineMedia = useMemo(() => detectInlineMediaKind(attachment.name, attachment.mimeType), [attachment.name, attachment.mimeType])
  const inlineMediaKind = inlineMedia?.kind
  const inlineMediaMime = inlineMedia?.mimeType
  const storedId = attachment.storedFile?.id
  const sourceKey = useMemo(() => JSON.stringify([source, storedId, attachment.name, attachment.mimeType]), [attachment.mimeType, attachment.name, source, storedId])
  const [storedPreview, setStoredPreview] = useState<{ key: string; data?: ChatStoredAttachmentPreview; error?: string } | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const blobKey = `${inlineMediaKind ?? ''}\n${inlineMediaMime ?? ''}\n${attachment.content ?? ''}`
  const [blobPreview, setBlobPreview] = useState<{ key: string; url: string; kind: 'pdf' | 'video' | 'audio' | 'image' } | null>(null)

  useEffect(() => {
    if (storedId || !inlineMediaKind || !inlineMediaMime || !attachment.content) {
      setBlobPreview(null)
      return undefined
    }
    let url: string
    try {
      const bytes = Uint8Array.fromBase64(attachment.content)
      url = URL.createObjectURL(new Blob([bytes], { type: inlineMediaMime }))
    } catch {
      setBlobPreview(null)
      return undefined
    }
    setBlobPreview({ key: blobKey, url, kind: inlineMediaKind })
    return () => {
      setTimeout(() => {
        try { URL.revokeObjectURL(url) } catch { /* ignore */ }
      }, 250)
    }
  }, [attachment.content, blobKey, inlineMediaKind, inlineMediaMime, storedId])

  const onResolvedStoredTextRef = useRef(onResolvedStoredText)
  onResolvedStoredTextRef.current = onResolvedStoredText
  const currentStoredData = storedId && storedPreview?.key === sourceKey ? storedPreview.data : undefined
  const resolvedStoredTextValue = currentStoredData?.kind === 'text' && !isNotebook ? currentStoredData.text : null
  const resolvedStoredTextTruncated = Boolean(currentStoredData?.kind === 'text' && currentStoredData.truncated)
  useEffect(() => {
    if (!onResolvedStoredTextRef.current) return
    if (resolvedStoredTextValue !== null) {
      onResolvedStoredTextRef.current({ text: resolvedStoredTextValue, truncated: resolvedStoredTextTruncated })
    } else {
      onResolvedStoredTextRef.current(null)
    }
  }, [resolvedStoredTextTruncated, resolvedStoredTextValue])

  useEffect(() => {
    if (!storedId || !source || office) return
    let active = true
    const load = window.workbench?.readChatStoredAttachmentPreview
    if (!load) { setStoredPreview({ key: sourceKey, error: 'preview_unavailable' }); return }
    setStoredPreview(null)
    void load(source).then(data => {
      if (active) setStoredPreview({ key: sourceKey, data })
    }, error => { if (active) setStoredPreview({ key: sourceKey, error: String(error) }) })
    return () => { active = false }
  }, [office, refresh, source, sourceKey, storedId])

  const save = async () => {
    const write = window.workbench?.saveChatStoredAttachment
    if (!write || !source || saving) return
    setSaving(true)
    setSaveError('')
    try { await write(source) }
    catch (error) { setSaveError(error instanceof Error ? error.message : String(error)) }
    finally { setSaving(false) }
  }

  const canSave = Boolean(storedId && source && typeof window.workbench?.saveChatStoredAttachment === 'function')
  const workspaceSource = attachment.source
  const canOpenWorkspace = Boolean(workspaceSource || onOpenWorkspaceSource)
  const saveAction = !hideInlineActions && (canSave || canOpenWorkspace) ? (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
      {canSave && (
        <button type="button" onClick={() => { void save() }} disabled={saving} style={{ padding: '4px 10px', borderRadius: 7, border: '1px solid var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-primary)', fontSize: 12, cursor: 'pointer' }}>
          {t('prototype.workbenchData.saveAs')}
        </button>
      )}
      {canOpenWorkspace && (
        <button
          type="button"
          onClick={() => {
            if (onOpenWorkspaceSource) {
              onOpenWorkspaceSource()
              return
            }
            if (workspaceSource) {
              useWorkbenchStore.getState().openWorkbenchSurface('files', {
                path: workspaceSource.relativePath,
                workspacePath: workspaceSource.workspacePath,
                startLine: workspaceSource.startLine,
                endLine: workspaceSource.endLine,
              })
            }
          }}
          style={{ padding: '4px 10px', borderRadius: 7, border: '1px solid var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-primary)', fontSize: 12, cursor: 'pointer' }}
        >
          {uiText('在侧面板中打开')}
        </button>
      )}
      {saveError && <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--danger)' }}>{saveError}</p>}
    </div>
  ) : null

  const file = useMemo(() => createWorkspaceFileResource({
    path: attachment.name, absolutePath: '', extension: attachment.name.match(/\.[^./\\]+$/u)?.[0] ?? '', kind: 'binary',
    mimeType: attachment.mimeType ?? 'application/octet-stream', content: '',
    byteLength: attachment.storedFile?.byteLength ?? (attachment.content === undefined ? 0 : Math.floor(attachment.content.length / 4) * 3 - (attachment.content.match(/=+$/u)?.[0].length ?? 0)),
    isText: false, isPreviewable: false, encoding: '', encodingConfidence: 'certain', encodingSource: 'empty', readMode: 'metadata',
  }), [attachment.name, attachment.mimeType, attachment.content, attachment.storedFile?.byteLength])

  const inlineArchive = useMemo(() => (isInlineZip && attachment.content ? parseInlineZipEntries(attachment.content) : null), [attachment.content, isInlineZip])
  const inlineNotebook = useMemo(() => {
    if (!isNotebook || storedId || !attachment.content) return null
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.fromBase64(attachment.content))
      return parseNotebookCells(decoded)
    } catch { return null }
  }, [attachment.content, isNotebook, storedId])

  const docContainerStyle = fillViewport
    ? { flex: 1, minHeight: 0, width: '100%', height: '100%', display: 'flex' as const, flexDirection: 'column' as const }
    : { height: 'min(65vh, 760px)', minHeight: 280 }

  if (office) return <>{saveAction}<div style={docContainerStyle}>
    <Suspense fallback={<div className="document-preview-state" role="status">{t('officePreview.loading')}</div>}>
      <OfficeFileViewer file={file} attachmentSource={source} toolbarHost={toolbarHost} previewRef={previewActionsRef} />
    </Suspense>
  </div></>

  if (storedId) {
    const current = storedPreview?.key === sourceKey ? storedPreview : null
    const data = current?.data
    const notebookCells = isNotebook && data?.kind === 'text' ? parseNotebookCells(data.text) : null
    return <>
      {saveAction}
      {data?.kind === 'pdf' && parseWorkbenchMediaUrl(data.url) ? (
        <div style={docContainerStyle}>
          <Suspense fallback={<div className="document-preview-state" role="status">{t('officePreview.loading')}</div>}>
            <PdfDocumentPreview ref={previewActionsRef} title={attachment.name} source={data.url} toolbarHost={toolbarHost} onRefresh={() => setRefresh(value => value + 1)} />
          </Suspense>
        </div>
      ) : data?.kind === 'video' && parseWorkbenchMediaUrl(data.url) ? (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}>
          <video controls width={800} height={450} preload="metadata" src={data.url} aria-label={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', borderRadius: 10, background: '#000' }} />
        </div>
      ) : data?.kind === 'audio' && parseWorkbenchMediaUrl(data.url) ? (
        <div style={{ padding: fillViewport ? '24px' : '16px 0' }}>
          <audio controls preload="metadata" src={data.url} aria-label={attachment.name} style={{ width: '100%' }} />
        </div>
      ) : data?.kind === 'image' && parseWorkbenchMediaUrl(data.url) ? (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}>
          <img src={data.url} alt={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', objectFit: 'contain', borderRadius: 8 }} />
        </div>
      ) : data?.kind === 'archive' ? (
        <ArchiveEntriesView entries={data.entries} totalEntries={data.totalEntries} truncated={data.truncated} fillViewport={fillViewport} uiText={uiText} />
      ) : notebookCells ? (
        <NotebookPreviewView cells={notebookCells} fillViewport={fillViewport} uiText={uiText} />
      ) : data?.kind === 'text' ? (
        renderStoredText
          ? renderStoredText({ text: data.text, truncated: Boolean(data.truncated) })
          : <>
              <pre style={{ margin: 0, padding: '10px 12px', borderRadius: 8, background: 'var(--code-bg)', fontSize: 12, lineHeight: 1.65, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.text}</pre>
              {data.truncated && <p role="status">{t('chatHistory.storedAttachmentPreviewTruncated')}</p>}
            </>
      ) : !current ? (
        <div style={fillViewport ? { padding: '24px' } : undefined}><p role="status" style={{ margin: 0 }}>{t('officePreview.loading')}</p></div>
      ) : (
        <div style={fillViewport ? { padding: '24px' } : undefined}><p role="status" style={{ margin: 0 }}>{t(current.error ? 'chatHistory.storedAttachmentUnavailable' : 'chatHistory.storedAttachmentNoPreview')}</p></div>
      )}
    </>
  }

  const previewMediaUrl = !storedId && !attachment.content && inlineMediaKind && attachment.preview && parseWorkbenchMediaUrl(attachment.preview)
    ? attachment.preview
    : null

  if (previewMediaUrl) {
    if (inlineMediaKind === 'pdf') {
      return <>{saveAction}<div style={docContainerStyle}><Suspense fallback={<div className="document-preview-state" role="status">{t('officePreview.loading')}</div>}><PdfDocumentPreview ref={previewActionsRef} title={attachment.name} source={previewMediaUrl} toolbarHost={toolbarHost} /></Suspense></div></>
    }
    if (inlineMediaKind === 'video') {
      return <>{saveAction}<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}><video controls width={800} height={450} preload="metadata" src={previewMediaUrl} aria-label={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', borderRadius: 10, background: '#000' }} /></div></>
    }
    if (inlineMediaKind === 'audio') {
      return <>{saveAction}<div style={{ padding: fillViewport ? '24px' : '16px 0' }}><audio controls preload="metadata" src={previewMediaUrl} aria-label={attachment.name} style={{ width: '100%' }} /></div></>
    }
    if (inlineMediaKind === 'image') {
      return <>{saveAction}<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}><img src={previewMediaUrl} alt={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', objectFit: 'contain', borderRadius: 8 }} /></div></>
    }
  }

  if (blobPreview && blobPreview.key === blobKey) {
    if (blobPreview.kind === 'pdf') {
      return <>{saveAction}<div style={docContainerStyle}><Suspense fallback={<div className="document-preview-state" role="status">{t('officePreview.loading')}</div>}><PdfDocumentPreview ref={previewActionsRef} title={attachment.name} source={blobPreview.url} toolbarHost={toolbarHost} /></Suspense></div></>
    }
    if (blobPreview.kind === 'video') {
      return <>{saveAction}<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}><video controls width={800} height={450} preload="metadata" src={blobPreview.url} aria-label={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', borderRadius: 10, background: '#000' }} /></div></>
    }
    if (blobPreview.kind === 'audio') {
      return <>{saveAction}<div style={{ padding: fillViewport ? '24px' : '16px 0' }}><audio controls preload="metadata" src={blobPreview.url} aria-label={attachment.name} style={{ width: '100%' }} /></div></>
    }
    if (blobPreview.kind === 'image') {
      return <>{saveAction}<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', flex: fillViewport ? 1 : undefined, padding: '12px 0' }}><img src={blobPreview.url} alt={attachment.name} style={{ maxWidth: '100%', maxHeight: '62vh', objectFit: 'contain', borderRadius: 8 }} /></div></>
    }
  }

  if (inlineArchive) {
    return <>{saveAction}<ArchiveEntriesView entries={inlineArchive.entries} totalEntries={inlineArchive.totalEntries} truncated={inlineArchive.truncated} fillViewport={fillViewport} uiText={uiText} /></>
  }

  if (inlineNotebook) {
    return <>{saveAction}<NotebookPreviewView cells={inlineNotebook} fillViewport={fillViewport} uiText={uiText} /></>
  }

  return <>{saveAction}{children}</>
}
