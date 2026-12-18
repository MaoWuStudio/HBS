// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES, type HbsBrowserAnnotationAttachmentDraft, type HbsBrowserAnnotationAttachmentTarget } from '@hongbaoshu/frontend-api/plugin'
import type { ChatUserTurnDraftAttachment } from './types'
import type { DocumentAnnotationAttachment } from './types'
import { browserClient } from './bridge'
import { FileTypeIcon } from '../../shared/FileTypeIcon'
import { AnnotationTemplate, type AnnotationTemplateValues } from './AnnotationTemplate'
import { usePrototypeText } from './environment'

export interface WorkbenchAnnotationInput { note: string; attachmentDraftIds: string[]; removeAttachmentIds: string[] }
interface AnnotationProps {
  tabId: string
  attachmentTarget: HbsBrowserAnnotationAttachmentTarget
  mode: 'compose' | 'thread'
  quote: string
  note?: string
  createdAt?: string
  attachments?: readonly DocumentAnnotationAttachment[]
  replies?: readonly { id: string; note: string; createdAt: string; attachments?: readonly DocumentAnnotationAttachment[] }[]
  resolved?: boolean
  busy?: boolean
  allowEmpty?: boolean
  error?: string | null
  onSave: (input: WorkbenchAnnotationInput) => Promise<void>
  onResolve?: () => void
  onEdit?: () => void
  onClose: () => void
  readAttachment?: (attachmentId: string) => Promise<ChatUserTurnDraftAttachment>
  saveAttachment?: (attachmentId: string) => Promise<unknown>
}

export function WorkbenchAnnotation(props: AnnotationProps) {
  const uiText = usePrototypeText()
  const [text, setText] = useState(props.mode === 'compose' ? props.note ?? '' : '')
  const [attachments, setAttachments] = useState<HbsBrowserAnnotationAttachmentDraft[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [reading, setReading] = useState(0)
  const [readError, setReadError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [preview, setPreview] = useState<{ title: string; source: string } | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const staged = useRef(new Set<string>())
  const mounted = useRef(true)
  const discard = (id: string) => { void browserClient.request('annotationAttachmentDraft', { action: 'discard', id }).catch(() => {}) }
  useEffect(() => {
    mounted.current = true
    input.current?.focus()
    const drafts = staged.current
    return () => { mounted.current = false; for (const id of drafts) discard(id); drafts.clear() }
  }, [])
  const retained = (props.mode === 'compose' ? props.attachments ?? [] : []).filter((attachment) => !removed.includes(attachment.id))
  const accept = (draft: HbsBrowserAnnotationAttachmentDraft) => {
    if (!mounted.current) { discard(draft.id); return }
    staged.current.add(draft.id)
    setAttachments(current => [...current, draft])
  }
  const pickFiles = async () => {
    setReading(value => value + 1); setReadError(null)
    try {
      const result = await browserClient.request('pickAnnotationAttachments', { tabId: props.tabId, target: props.attachmentTarget })
      for (const draft of result.drafts) accept(draft)
      if (mounted.current && result.issues.length) setReadError(result.issues.join('\n'))
    } catch (error) { if (mounted.current) setReadError(String(error)) }
    finally { if (mounted.current) setReading(value => value - 1) }
  }
  const addFiles = async (files: readonly File[]) => {
    setReadError(null)
    setReading(value => value + files.length)
    for (const file of files) {
      if (!mounted.current) return
      let id: string | undefined
      try {
        const draft = await browserClient.request('annotationAttachmentDraft', { action: 'begin', tabId: props.tabId, target: props.attachmentTarget,
          name: file.name || uiText('粘贴附件'), byteLength: file.size, ...(file.type ? { mimeType: file.type } : {}) })
        if (!draft) throw new Error('browser_annotation_attachment_draft_invalid')
        id = draft.id
        if (!mounted.current) { discard(id); return }
        staged.current.add(id)
        for (let offset = 0; offset < file.size; offset += HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES) {
          const bytes = await file.slice(offset, offset + HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES).arrayBuffer()
          if (!mounted.current) return
          await browserClient.request('annotationAttachmentDraft', { action: 'append', id, offset, bytes })
        }
        const uploaded = await browserClient.request('annotationAttachmentDraft', { action: 'finish', id })
        if (!uploaded) throw new Error('browser_annotation_attachment_incomplete')
        accept(uploaded)
      } catch (error) {
        if (id) { discard(id); staged.current.delete(id) }
        if (mounted.current) setReadError(current => [current, `${file.name}：${String(error)}`].filter(Boolean).join('\n'))
      } finally { if (mounted.current) setReading(value => value - 1) }
    }
  }
  const submit = async () => {
    if (props.busy || submitting || reading || !props.allowEmpty && !text.trim() && !attachments.length && !retained.length) return
    setSubmitting(true); setReadError(null)
    try {
      await props.onSave({ note: text, attachmentDraftIds: attachments.map(attachment => attachment.id), removeAttachmentIds: removed })
      for (const item of attachments) staged.current.delete(item.id)
      if (mounted.current) { setText(''); setAttachments([]); setRemoved([]) }
    } catch (failure) { if (mounted.current) setReadError(failure instanceof Error ? failure.message : uiText('批注未能保存，请重试。')) }
    finally { if (mounted.current) setSubmitting(false) }
  }
  const onKey = (event: SyntheticEvent<HTMLElement>) => {
    const key = event.nativeEvent as KeyboardEvent
    if (key.key === 'Escape') { event.stopPropagation(); props.onClose() }
    if (key.key === 'Enter' && !key.shiftKey && !key.isComposing) { event.preventDefault(); void submit() }
  }
  const paste = (event: SyntheticEvent<HTMLElement>) => {
    const clipboard = (event.nativeEvent as ClipboardEvent).clipboardData
    if (!clipboard?.files.length) return
    event.preventDefault(); event.stopPropagation()
    void addFiles(Array.from(clipboard.files))
    const pastedText = clipboard.getData('text/plain')
    if (pastedText) {
      const field = event.currentTarget as HTMLInputElement
      const start = field.selectionStart ?? text.length
      const end = field.selectionEnd ?? start
      setText((value) => value.slice(0, start) + pastedText + value.slice(end))
    }
  }
  const openAttachment = async (item: DocumentAnnotationAttachment) => {
    if (item.type !== 'image' && props.saveAttachment) {
      try { await props.saveAttachment(item.id) } catch (failure) { setReadError(String(failure)) }
      return
    }
    if (!props.readAttachment) return
    try {
      const attachment = await props.readAttachment(item.id)
      const source = `data:${attachment.mimeType || 'application/octet-stream'};base64,${attachment.content}`
      if (attachment.type === 'image') setPreview({ title: attachment.name, source })
      else { const anchor = document.createElement('a'); anchor.download = attachment.name; anchor.href = source; anchor.click() }
    } catch (failure) { setReadError(String(failure)) }
  }
  const draftAttachments = [
    ...retained.map((item) => ({ isImg: item.type === 'image', isFile: item.type !== 'image', name: item.name, short: item.name, remove: () => setRemoved((value) => [...value, item.id]) })),
    ...attachments.map(item => ({ isImg: item.type === 'image', isFile: item.type !== 'image', name: item.name, short: item.name, remove: () => { discard(item.id); staged.current.delete(item.id); setAttachments(current => current.filter(attachment => attachment.id !== item.id)) } })),
  ]
  const threadAttachments = [...(props.attachments ?? []), ...(props.replies ?? []).flatMap((reply) => reply.attachments ?? [])]
  const values: AnnotationTemplateValues = {
    rootRef: root, inputRef: input, width: '300px', edge: dragOver ? 'var(--accent)' : 'var(--border-subtle)', isCompose: props.mode === 'compose', isThread: props.mode === 'thread',
    hasQuote: Boolean(props.quote), quote: props.quote, value: text, onInput: (event) => setText((event.currentTarget as HTMLInputElement).value), composeKey: onKey, paste,
    placeholder: submitting || props.busy ? uiText('保存中…') : uiText('添加批注…'), clip: () => { void pickFiles() }, enterColor: text.trim() || attachments.length ? 'var(--accent)' : 'var(--text-faint)', hasAtts: Boolean(draftAttachments.length), atts: draftAttachments,
    by: uiText('你'), at: props.createdAt ? new Date(props.createdAt).toLocaleString() : uiText('刚刚'), close: props.onClose, comment: props.note,
    hasThreadAtts: Boolean(threadAttachments.length), threadAtts: threadAttachments.map((item) => ({ isImg: item.type === 'image', isFile: item.type !== 'image', name: item.name, short: item.name, aria: item.name, preview: () => { void openAttachment(item) } })),
    replies: props.replies?.map((reply) => ({ by: uiText('你'), at: new Date(reply.createdAt).toLocaleString(), text: reply.note })),
    reply: text, replyInput: (event) => setText((event.currentTarget as HTMLInputElement).value), replyKey: onKey, replyPaste: paste, replyClip: () => { void pickFiles() }, canResolve: !props.resolved && !props.busy, resolve: props.onResolve,
    hasRatts: Boolean(draftAttachments.length), ratts: draftAttachments,
    dragOver: (event) => { if ((event.nativeEvent as DragEvent).dataTransfer?.types.includes('Files')) { event.preventDefault(); setDragOver(true) } },
    dragLeave: () => setDragOver(false), drop: (event) => { setDragOver(false); const files = (event.nativeEvent as DragEvent).dataTransfer?.files; if (files?.length) { event.preventDefault(); event.stopPropagation(); void addFiles(Array.from(files)) } },
  }
  return <>
    {props.mode === 'thread' && props.onEdit && <button type="button" aria-label={uiText('编辑批注')} disabled={props.busy} onClick={props.onEdit} style={{ position: 'absolute', top: 6, right: 34, zIndex: 1, width: 24, height: 24, color: 'var(--text-tertiary)', borderRadius: 5 }}><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m16 3 5 5M3 21l5-1 13-13a2 2 0 0 0-5-5L3 16v5Z" /></svg></button>}
    <AnnotationTemplate values={values} slots={{ FileIcon: (value) => <FileTypeIcon path={typeof value.path === 'string' ? value.path : ''} size={12} /> }} />
    {(readError || props.error || reading > 0) && <div role={readError || props.error ? 'alert' : 'status'} style={{ fontSize: 11.5, color: readError || props.error ? 'var(--danger)' : 'var(--text-faint)', padding: '5px 10px' }}>{readError || props.error || uiText('正在读取 {{count}} 个附件…', { count: reading })}</div>}
    {preview && <div role="dialog" aria-label={preview.title} style={{ position: 'fixed', inset: 24, zIndex: 120, display: 'flex', flexDirection: 'column', background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 12, padding: 12 }}><button type="button" onClick={() => setPreview(null)} style={{ textAlign: 'right' }}>{uiText('关闭')}</button><img alt={preview.title} src={preview.source} style={{ flex: 1, minHeight: 0, objectFit: 'contain', maxWidth: '100%' }} /></div>}
  </>
}
