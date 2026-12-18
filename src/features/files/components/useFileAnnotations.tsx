// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { MessageSquarePlus, StickyNote, X } from 'lucide-react'
import type { FileAnnotationLocation, FileAnnotationMutation, FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import type { DocumentAnnotationAttachment, DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { AnnotationComposer, type AnnotationComposerInput } from '@/components/content/AnnotationComposer'
import { AnnotationThread } from '@/components/content/AnnotationThread'
import { FileTypeIcon } from './FileTypeIcon'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { buildFileAnnotationAttachments, buildFileAnnotationQuotes, collectFileAnnotationRecords, saveFileAnnotationWithOriginals } from '@/features/files/fileAnnotationComposer'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { useWorkbenchStore } from '@/store'
import './FileAnnotations.css'

const message = (failure: unknown) => {
  const reason = failure instanceof Error ? failure.message : String(failure)
  const known = {
    file_annotations_cursor_stale: '批注列表已变化，请重试以读取最新列表。',
    file_annotation_not_found: '找不到这条批注，文件仍可继续阅读。',
    file_annotation_id_invalid: '批注标识无效。',
    file_annotation_body_changed: '批注原文已变化，无法读取完整记录。',
    file_annotation_index_unsupported: '批注索引由其他版本创建或格式不受支持，原始数据已保留。',
    file_annotation_body_unsupported: '批注由其他版本创建或格式不受支持，原始数据已保留。',
    annotation_attachment_changed: '批注附件已变化，无法读取原始内容。',
  }
  return Object.entries(known).find(([code]) => reason.includes(code))?.[1] ?? reason
}
type Draft = { key: string; location: FileAnnotationLocation; selection: FileTextSelection; editing?: DocumentAnnotationRecord }

function SavedAttachment({ attachment, location, annotationId }: { attachment: DocumentAnnotationAttachment; location: FileAnnotationLocation; annotationId: string }) {
  const key = JSON.stringify([location.folderPath, location.relativePath, annotationId, attachment.id, attachment.blobId])
  const [loaded, setLoaded] = useState<{ key: string; value: ChatUserTurnDraftAttachment } | null>(null)
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(null)
  const value = loaded?.key === key ? loaded.value : null
  const error = failure?.key === key ? failure.text : null
  const setError = (text: string) => setFailure({ key, text })
  const read = useCallback(async () => {
    if (value) return value
    if (!window.workbench?.readWorkspaceFileAnnotationAttachment) throw new Error('当前环境无法读取批注附件。')
    const result = await window.workbench.readWorkspaceFileAnnotationAttachment({ ...location, annotationId, attachmentId: attachment.id })
    setLoaded({ key, value: result }); return result
  }, [attachment.id, annotationId, key, location, value])
  useEffect(() => { if (attachment.type === 'image') void read().catch((failure) => setError(message(failure))) }, [attachment.type, read])
  return <span className="file-annotation-attachment">
    <button type="button" data-hbs-tooltip={error ?? `下载原始附件 ${attachment.name}`} onClick={() => {
      const save = window.workbench?.saveWorkspaceFileAnnotationAttachment
      if (save) {
        void save({ ...location, annotationId, attachmentId: attachment.id }).catch(failure => setError(message(failure)))
        return
      }
      void read().then((result) => {
      const bytes = Uint8Array.fromBase64(result.content)
      const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType ?? 'application/octet-stream' }))
      const link = document.createElement('a'); link.href = url; link.download = result.name; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }).catch((failure) => setError(message(failure))) }}>
      {value && attachment.type === 'image' ? <img src={`data:${value.mimeType};base64,${value.content}`} alt={attachment.name} /> : <FileTypeIcon path={attachment.name} />}<span>{attachment.name}</span>
    </button>{error && <span role="alert">{error}</span>}
  </span>
}

/** The location captured by each request and draft stays authoritative through file/workspace switches. */
export function useFileAnnotations({ workspacePath, relativePath, operationContext, resourceKey, file, visible, requestedAnnotationId, navigationToken }: {
  workspacePath: string | null; relativePath: string; operationContext: WorkspaceFileOperationContext | null; resourceKey?: string; file: WorkspaceFileResource | null; visible: boolean; requestedAnnotationId?: string; navigationToken?: number
}) {
  const navigate = useNavigate()
  const toast = useWorkbenchStore((state) => state.addToast)
  const key = JSON.stringify([workspacePath, relativePath])
  const activeKey = useRef(key); activeKey.current = key
  const location = useMemo<FileAnnotationLocation>(() => ({ folderPath: workspacePath ?? '', relativePath, context: operationContext }), [workspacePath, relativePath, operationContext])
  const available = Boolean(workspacePath && relativePath && typeof window.workbench?.listWorkspaceFileAnnotations === 'function' && typeof window.workbench?.readWorkspaceFileAnnotation === 'function')
  const [listing, setListing] = useState<{ key: string; items: FileAnnotationSummary[]; nextCursor: string | null; skippedEntries: number }>({ key, items: [], nextCursor: null, skippedEntries: 0 })
  const [panel, setPanel] = useState<{ key: string; record: DocumentAnnotationRecord | null } | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [error, setError] = useState<{ key: string; text: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const loadRevision = useRef(0)
  const openRevision = useRef(0)
  const currentItems = listing.key === key ? listing.items : []
  const skippedEntries = listing.key === key ? listing.skippedEntries : 0
  const currentPanel = panel?.key === key ? panel : null
  const currentDraft = drafts.find((draft) => draft.key === key)
  const currentError = error?.key === key ? error.text : null
  useNativeSurfaceOverlay(visible && Boolean(currentPanel || currentDraft))
  const refresh = useCallback(async (cursor?: string) => {
    if (!available) return
    const revision = ++loadRevision.current
    const result = await window.workbench!.listWorkspaceFileAnnotations({ ...location, ...(cursor ? { cursor } : {}) })
    if (activeKey.current !== key || revision !== loadRevision.current) return
    setListing((current) => ({ key, items: cursor && current.key === key ? [...current.items, ...result.items] : result.items,
      nextCursor: result.nextCursor, skippedEntries: (cursor && current.key === key ? current.skippedEntries : 0) + (result.skippedEntries ?? 0) }))
  }, [available, key, location])
  useEffect(() => {
    setError(null)
    if (visible) void refresh().catch((failure) => { if (activeKey.current === key) setError({ key, text: message(failure) }) })
    return () => { loadRevision.current += 1 }
  }, [refresh, visible, key])
  const open = useCallback(async (id: string) => {
    if (!available) return
    const revision = ++openRevision.current
    setPanel({ key, record: null }); setBusy(key); setError(null)
    try {
      const record = await window.workbench!.readWorkspaceFileAnnotation({ ...location, annotationId: id })
      if (activeKey.current === key && revision === openRevision.current) setPanel({ key, record })
    } catch (failure) { if (activeKey.current === key && revision === openRevision.current) setError({ key, text: message(failure) }) }
    finally { setBusy((current) => current === key ? null : current) }
  }, [available, key, location])
  const closePanel = () => { openRevision.current += 1; setPanel(null) }
  const openedNavigation = useRef('')
  useEffect(() => {
    const token = JSON.stringify([key, requestedAnnotationId, navigationToken])
    if (!visible || !requestedAnnotationId || !available || openedNavigation.current === token) return
    openedNavigation.current = token; void open(requestedAnnotationId)
  }, [available, key, requestedAnnotationId, navigationToken, open, visible])
  const addDraft = (draft: Draft) => { closePanel(); setDrafts((current) => current.some((item) => item.key === draft.key) ? current : [...current, draft]) }
  const annotate = (selection: FileTextSelection) => {
    if (!available || selection.resourceKey && resourceKey && selection.resourceKey !== resourceKey) return
    addDraft({ key, location, selection })
  }
  const annotateFile = () => {
    if (!available || !file) return
    setError(null)
    annotate({
      resourceKey,
      text: file.isText && file.readMode !== 'metadata' ? file.content : '',
      sourceLabel: file.path.split(/[\\/]/u).at(-1),
      rect: { left: 0, right: 0, top: 0, bottom: 0 },
    })
  }
  const mutate = async (mutation: FileAnnotationMutation, target = location, targetKey = key, originals?: Pick<AnnotationComposerInput, 'files' | 'signal'>) => {
    if (!window.workbench?.mutateWorkspaceFileAnnotations) throw new Error('当前环境无法保存批注。')
    setBusy(targetKey); setError(null)
    try {
      const result = await saveFileAnnotationWithOriginals(target, mutation, originals)
      if (activeKey.current === targetKey) {
        setPanel({ key: targetKey, record: result.annotation })
        void refresh().catch((failure) => { if (activeKey.current === targetKey) setError({ key: targetKey, text: message(failure) }) })
      }
      return result
    } catch (failure) { if (activeKey.current === targetKey) setError({ key: targetKey, text: message(failure) }); throw failure }
    finally { setBusy((current) => current === targetKey ? null : current) }
  }
  const saveDraft = async (draft: Draft, input: AnnotationComposerInput) => {
    const attachments = input.attachments
    await mutate(draft.editing ? { action: 'update', annotationId: draft.editing.id, note: input.note, attachments, removeAttachmentIds: input.removeAttachmentIds }
      : { action: 'create', quote: draft.selection.text, note: input.note, sourceLabel: draft.selection.sourceLabel,
        ...(draft.selection.startLine ? { selection: { startLine: draft.selection.startLine, endLine: draft.selection.endLine ?? draft.selection.startLine } } : {}), attachments }, draft.location, draft.key, input)
    setDrafts((current) => current.filter((item) => item !== draft))
  }
  const stage = async (record?: DocumentAnnotationRecord) => {
    if (!available) return
    const { currentSessionId } = useWorkbenchStore.getState()
    const destination = { scope: 'main', sessionId: currentSessionId } as const
    setBusy(key); setError(null)
    try {
      const { records, omitted } = record ? { records: [record], omitted: 0 } : await collectFileAnnotationRecords(location)
      if (omitted) toast({ type: 'warning', message: `${omitted} 项文件批注未能读取，原始记录已保留。` })
      if (!records.length) { if (!omitted) toast({ type: 'info', message: '此文件还没有批注。' }); return }
      const current = useWorkbenchStore.getState()
      const existingAttachments = current.currentSessionId === currentSessionId ? current.pendingAttachments : []
      for (const insertion of buildFileAnnotationQuotes(records, location)) insertComposerReference(insertion, destination)
      if (activeKey.current === key) { setPanel(null); navigate('/chat') }
      const { insertions, issues } = await buildFileAnnotationAttachments(records, location, (input) => window.workbench!.readWorkspaceFileAnnotationAttachment(input), existingAttachments)
      for (const insertion of insertions) insertComposerReference(insertion, destination)
      if (issues.length) toast({ type: 'warning', message: `批注正文已加入草稿，部分附件未加入：\n${issues.join('\n')}` })
    } catch (failure) { if (activeKey.current === key) { setError({ key, text: message(failure) }); setPanel((current) => current?.key === key ? current : { key, record: null }) } }
    finally { setBusy((current) => current === key ? null : current) }
  }
  const attachments = (record: DocumentAnnotationRecord, values: readonly DocumentAnnotationAttachment[] | undefined) => values?.length ? <div className="annotation-attachment-list">{values.map((attachment) => <SavedAttachment key={attachment.id} attachment={attachment} annotationId={record.id} location={location} />)}</div> : undefined
  const record = currentPanel?.record
  return {
    summaries: currentItems,
    open: (id: string) => { void open(id) },
    annotate: available ? annotate : undefined,
    headerActions: <>
      <button type="button" className="file-view-icon-button file-annotation-header" aria-label="文件批注" data-hbs-tooltip={available ? '查看文件批注' : '当前环境无法读取批注'} disabled={!available} onClick={() => { if (currentPanel) closePanel(); else setPanel({ key, record: null }) }}><StickyNote size={14} /><span>{currentItems.length || ''}{listing.key === key && listing.nextCursor ? '+' : ''}</span>{(currentError || skippedEntries > 0) && <i />}</button>
      <button type="button" className="file-view-icon-button" aria-label="汇总批注到对话" data-hbs-tooltip="汇总全部批注到对话" disabled={!available || busy === key} onClick={() => { void stage() }}><MessageSquarePlus size={14} /></button>
    </>,
    overlay: <>
      {visible && currentPanel && !currentDraft && <aside className="file-annotations-panel" aria-label="文件批注面板">
        {record ? <><AnnotationThread key={record.id} localAttachments quote={record.quote} note={record.note} createdAt={record.createdAt} resolved={record.resolved} saving={busy === key} error={currentError} attachments={attachments(record, record.attachments)} replies={record.replies?.map((reply) => ({ ...reply, attachments: attachments(record, reply.attachments) }))}
          onClose={closePanel} onEdit={() => addDraft({ key, location, editing: record, selection: { text: record.quote, rect: { left: 0, right: 0, top: 0, bottom: 0 } } })}
          onDelete={() => { void mutate({ action: 'delete', annotationId: record.id }).catch(() => undefined) }} onResolve={(resolved) => { void mutate({ action: 'resolve', annotationId: record.id, resolved }).catch(() => undefined) }}
          onReply={async (input) => { await mutate({ action: 'reply', annotationId: record.id, note: input.note, attachments: input.attachments }, location, key, input) }} />
          <button className="file-annotations-stage" type="button" disabled={busy === key} onClick={() => { void stage(record) }}><MessageSquarePlus size={14} />添加此批注到对话</button>
        </> : <>
          <header><strong>文件批注</strong><button type="button" aria-label="关闭文件批注" onClick={closePanel}><X size={15} /></button></header>
          <button type="button" className="file-annotations-create" disabled={!file || busy === key} onClick={annotateFile}>批注此文件</button>
          {currentError && <p className="annotation-error" role="alert">{currentError}<button type="button" onClick={() => { void refresh().then(() => setError(null)).catch((failure) => setError({ key, text: message(failure) })) }}>重试</button></p>}
          {skippedEntries > 0 && <p className="annotation-error" role="status">{skippedEntries} 项文件批注未能读取，原始记录已保留。</p>}
          {busy === key && <p role="status">正在读取…</p>}
          {!currentItems.length && busy !== key && !currentError && !skippedEntries && <p className="file-annotations-empty">选择正文后点“批注”，或批注整个文件。</p>}
          <ol>{currentItems.map((item, index) => <li key={item.id}><button type="button" onClick={() => { void open(item.id) }}><span className="file-annotation-number">{index + 1}</span><span><strong>{item.notePreview || item.quotePreview || '附件批注'}</strong><small>{item.resolved ? '已解决' : item.selection ? `第 ${item.selection.startLine} 行` : item.sourceLabelPreview || '文件批注'}{item.replyCount ? ` · ${item.replyCount} 条回复` : ''}{item.attachmentCount ? ` · ${item.attachmentCount} 个附件` : ''}</small></span></button></li>)}</ol>
          {listing.key === key && listing.nextCursor && <button type="button" onClick={() => { void refresh(listing.nextCursor!).catch((failure) => setError({ key, text: message(failure) })) }}>加载更多批注</button>}
        </>}
      </aside>}
      {drafts.map((draft) => <aside key={draft.key} className="file-annotations-panel" hidden={!visible || draft.key !== key} aria-label="编写文件批注">
        <header><strong>{draft.editing ? '编辑批注' : '新批注'}</strong></header>
        <AnnotationComposer localAttachments quote={draft.selection.text} initialNote={draft.editing?.note} existingAttachments={draft.editing?.attachments} saving={busy === draft.key} error={error?.key === draft.key ? error.text : null} onCancel={() => setDrafts((current) => current.filter((item) => item !== draft))} onSave={(input) => saveDraft(draft, input)} />
      </aside>)}
    </>,
  }
}
