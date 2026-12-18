// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileAnnotationLocation, FileAnnotationMutation, FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { buildFileAnnotationAttachments, buildFileAnnotationQuotes, collectFileAnnotationRecords, saveFileAnnotationWithOriginals } from '@/features/files/fileAnnotationComposer'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import type { WorkbenchAnnotationInput } from './WorkbenchAnnotation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import { useWorkbenchStore } from '@/store'
import type { ComposerInsertion } from '@/features/chat/composer/composerInsertion'

type AnnotationDraft = { key: string; location: FileAnnotationLocation; selection: FileTextSelection; editing?: DocumentAnnotationRecord }
const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)

export function useWorkbenchFileAnnotations({ workspacePath, relativePath, operationContext, file, visible, requestedAnnotationId, navigationToken }: {
  workspacePath: string; relativePath: string; operationContext: WorkspaceFileOperationContext | null; file: WorkspaceFileResource | null; visible: boolean; requestedAnnotationId?: string; navigationToken?: number
}) {
  const uiText = usePrototypeText()
  const key = JSON.stringify([workspacePath, relativePath])
  const activeKey = useRef(key)
  activeKey.current = key
  const location = useMemo<FileAnnotationLocation>(() => ({ folderPath: workspacePath, relativePath, context: operationContext }), [workspacePath, relativePath, operationContext])
  const available = Boolean(workspacePath && relativePath && typeof window.workbench?.listWorkspaceFileAnnotations === 'function' && typeof window.workbench?.readWorkspaceFileAnnotation === 'function')
  const [listing, setListing] = useState<{ key: string; items: FileAnnotationSummary[]; nextCursor: string | null; skippedEntries: number }>({ key, items: [], nextCursor: null, skippedEntries: 0 })
  const [panel, setPanel] = useState<{ key: string; record: DocumentAnnotationRecord | null } | null>(null)
  const [drafts, setDrafts] = useState<AnnotationDraft[]>([])
  const [error, setError] = useState<{ key: string; text: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const loadRevision = useRef(0)
  const openRevision = useRef(0)
  const summaries = listing.key === key ? listing.items : []
  const skippedEntries = listing.key === key ? listing.skippedEntries : 0
  const currentPanel = panel?.key === key ? panel : null
  const currentDraft = drafts.find((draft) => draft.key === key)
  const currentError = error?.key === key ? error.text : null
  const refresh = useCallback(async (cursor?: string) => {
    if (!available) return
    const revision = ++loadRevision.current
    try {
      const result = await window.workbench.listWorkspaceFileAnnotations({ ...location, ...(cursor ? { cursor } : {}) })
      if (activeKey.current !== key || revision !== loadRevision.current) return
      setListing((current) => ({ key, items: cursor && current.key === key ? [...current.items, ...result.items] : result.items,
        nextCursor: result.nextCursor, skippedEntries: (cursor && current.key === key ? current.skippedEntries : 0) + (result.skippedEntries ?? 0) }))
    } catch (failure) {
      if (activeKey.current === key && revision === loadRevision.current) setError({ key, text: errorText(failure) })
    }
  }, [available, key, location])
  useEffect(() => {
    setError(null)
    if (visible) void refresh()
    return () => { loadRevision.current += 1 }
  }, [refresh, visible, key])
  const open = useCallback(async (id: string) => {
    if (!available) return
    const revision = ++openRevision.current
    setPanel({ key, record: null }); setBusy(key); setError(null)
    try {
      const record = await window.workbench.readWorkspaceFileAnnotation({ ...location, annotationId: id })
      if (activeKey.current === key && revision === openRevision.current) setPanel({ key, record })
    } catch (failure) { if (activeKey.current === key && revision === openRevision.current) setError({ key, text: errorText(failure) }) }
    finally { setBusy((current) => current === key ? null : current) }
  }, [available, key, location])
  const closePanel = () => { openRevision.current += 1; setPanel(null) }
  const openedNavigation = useRef('')
  useEffect(() => {
    const token = JSON.stringify([key, requestedAnnotationId, navigationToken])
    if (!visible || !requestedAnnotationId || !available || openedNavigation.current === token) return
    openedNavigation.current = token; void open(requestedAnnotationId)
  }, [available, key, requestedAnnotationId, navigationToken, open, visible])
  const addDraft = (draft: AnnotationDraft) => { closePanel(); setDrafts((current) => current.some((item) => item.key === draft.key) ? current : [...current, draft]) }
  const annotate = (selection: FileTextSelection) => { if (available) addDraft({ key, location, selection }) }
  const annotateFile = () => {
    if (!available || !file) return
    setError(null)
    annotate({
      text: file.isText && file.readMode !== 'metadata' ? file.content : '',
      sourceLabel: file.path.split(/[\\/]/u).at(-1),
      rect: { left: 0, right: 0, top: 0, bottom: 0 },
    })
  }
  const mutate = async (mutation: FileAnnotationMutation, target = location, targetKey = key, originals?: Pick<WorkbenchAnnotationInput, 'files' | 'signal'>) => {
    setBusy(targetKey); setError(null)
    try {
      const result = await saveFileAnnotationWithOriginals(target, mutation, originals)
      if (activeKey.current === targetKey) {
        setPanel({ key: targetKey, record: result.annotation })
        void refresh()
      }
      return result
    } catch (failure) { if (activeKey.current === targetKey) setError({ key: targetKey, text: errorText(failure) }); throw failure }
    finally { setBusy((current) => current === targetKey ? null : current) }
  }
  const saveDraft = async (draft: AnnotationDraft, input: WorkbenchAnnotationInput) => {
    const attachments = input.attachments
    await mutate(draft.editing ? { action: 'update', annotationId: draft.editing.id, note: input.note, attachments, removeAttachmentIds: input.removeAttachmentIds }
      : { action: 'create', quote: draft.selection.text, note: input.note, sourceLabel: draft.selection.sourceLabel,
        ...(draft.selection.startLine ? { selection: { startLine: draft.selection.startLine, endLine: draft.selection.endLine ?? draft.selection.startLine } } : {}), attachments }, draft.location, draft.key, input)
    setDrafts((current) => current.filter((item) => item !== draft))
  }
  const captureReferences = async (publish: (insertions: ComposerInsertion[]) => void, existingAttachments?: readonly PendingAttachment[]) => {
    if (!available) return
    setBusy(key); setError(null)
    try {
      const { records, omitted } = await collectFileAnnotationRecords(location, true)
      if (omitted) useWorkbenchStore.getState().addToast({ type: 'warning', message: uiText('{{count}} 项文件批注未能读取，原始记录已保留。', { count: omitted }) })
      if (!records.length) return
      publish(buildFileAnnotationQuotes(records, location))
      if (activeKey.current === key) setPanel(null)
      const { insertions, issues } = await buildFileAnnotationAttachments(records, location, (input) => window.workbench.readWorkspaceFileAnnotationAttachment(input), existingAttachments)
      if (insertions.length) publish(insertions)
      if (issues.length) useWorkbenchStore.getState().addToast({ type: 'warning', message: uiText('批注正文已加入草稿，部分附件未加入：{{issues}}', { issues: `\n${issues.join('\n')}` }) })
    } catch (failure) { if (activeKey.current === key) { setError({ key, text: errorText(failure) }); setPanel((current) => current?.key === key ? current : { key, record: null }) } }
    finally { setBusy((current) => current === key ? null : current) }
  }
  return { key, location, available, summaries, skippedEntries, currentPanel, currentDraft, drafts, error: currentError, busy: busy === key, refresh, nextCursor: listing.key === key ? listing.nextCursor : null,
    open, closePanel, openList: () => setPanel({ key, record: null }), annotate, annotateFile, mutate, saveDraft, captureReferences,
    reply: (annotationId: string, input: WorkbenchAnnotationInput) => mutate({ action: 'reply', annotationId, note: input.note, attachments: input.attachments }, location, key, input),
    cancelDraft: (draft: AnnotationDraft) => setDrafts((current) => current.filter((item) => item !== draft)),
    readAttachment: (annotationId: string, attachmentId: string) => window.workbench.readWorkspaceFileAnnotationAttachment({ ...location, annotationId, attachmentId }),
    saveAttachment: (annotationId: string, attachmentId: string) => window.workbench.saveWorkspaceFileAnnotationAttachment({ ...location, annotationId, attachmentId }),
    edit: (record: DocumentAnnotationRecord) => addDraft({ key, location, editing: record, selection: { text: record.quote, rect: { left: 0, right: 0, top: 0, bottom: 0 } } }),
  }
}
