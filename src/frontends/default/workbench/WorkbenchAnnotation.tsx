// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { DocumentAnnotationAttachment } from '@shared/documents/documentAnnotations'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import { fitsComposerAttachmentBudget } from '@/features/chat/attachments/composerAttachmentBudget'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { AnnotationTemplate, type AnnotationTemplateValues } from '../templates/AnnotationTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { AnnotationComposerInput } from '@/components/content/AnnotationComposer'

export type WorkbenchAnnotationInput = AnnotationComposerInput
interface DraftAttachment { id: string; value: ChatUserTurnDraftAttachment; byteLength: number; preview?: string }
interface AnnotationProps {
  mode: 'compose' | 'thread'
  quote: string
  note?: string
  createdAt?: string
  attachments?: readonly DocumentAnnotationAttachment[]
  replies?: readonly { id: string; note: string; createdAt: string; attachments?: readonly DocumentAnnotationAttachment[] }[]
  resolved?: boolean
  busy?: boolean
  allowEmpty?: boolean
  localAttachments?: boolean
  error?: string | null
  onSave: (input: WorkbenchAnnotationInput) => Promise<void>
  onResolve?: () => void
  onClose: () => void
  readAttachment?: (attachmentId: string) => Promise<ChatUserTurnDraftAttachment>
  saveAttachment?: (attachmentId: string) => Promise<unknown>
}

export function WorkbenchAnnotation(props: AnnotationProps) {
  const uiText = usePrototypeText()
  const [text, setText] = useState(props.mode === 'compose' ? props.note ?? '' : '')
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [originals, setOriginals] = useState<{ id: string; file: File }[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [reading, setReading] = useState(0)
  const [readError, setReadError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [preview, setPreview] = useState<{ id: string; title: string; source: string } | null>(null)
  const [saveOnly, setSaveOnly] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const pending = useRef(new Map<FileReader, { byteLength: number; image: boolean }>())
  const activeCaptures = useRef(0)
  const saveController = useRef<AbortController | undefined>(undefined)
  const mounted = useRef(true)
  const currentAttachments = useRef(attachments)
  currentAttachments.current = attachments
  useEffect(() => {
    mounted.current = true
    input.current?.focus({ preventScroll: true })
    return () => { mounted.current = false; saveController.current?.abort(); for (const reader of pending.current.keys()) reader.abort(); pending.current.clear(); activeCaptures.current = 0 }
  }, [])
  const retained = (props.mode === 'compose' ? props.attachments ?? [] : []).filter((attachment) => !removed.includes(attachment.id))
  const addFiles = (files: readonly File[]) => {
    if (props.localAttachments) {
      setReadError(null)
      setOriginals(current => [...current, ...files.map(file => ({ id: crypto.randomUUID(), file }))])
      return
    }
    const syncReading = () => { if (mounted.current) setReading(pending.current.size + activeCaptures.current) }
    const capture = window.workbench?.captureSelectedChatFile
    const readInline = (file: File, image: boolean) => {
      const reader = new FileReader()
      pending.current.set(reader, { byteLength: file.size, image })
      const finish = () => { pending.current.delete(reader); syncReading() }
      reader.onload = () => {
        finish()
        if (!mounted.current || typeof reader.result !== 'string') return
        const value: ChatUserTurnDraftAttachment = { type: image ? 'image' : 'file', name: file.name || uiText('粘贴附件'), content: reader.result.slice(reader.result.indexOf(',') + 1), ...(file.type ? { mimeType: file.type } : {}) }
        const next = [...currentAttachments.current, { id: crypto.randomUUID(), value, byteLength: file.size, ...(image ? { preview: reader.result } : {}) }]
        currentAttachments.current = next; setAttachments(next)
      }
      reader.onerror = () => { finish(); if (mounted.current) setReadError(uiText('无法读取附件：{{name}}', { name: file.name })) }
      reader.onabort = finish
      reader.readAsDataURL(file)
      syncReading()
    }
    const budgetItems = () => [
      ...retained.filter((attachment) => attachment.type === 'image').map((attachment) => ({ type: 'image' as const, size: attachment.byteLength })),
      ...currentAttachments.current.map((attachment) => ({ type: attachment.value.type, size: attachment.byteLength, storedFile: attachment.value.storedFile })),
      ...[...pending.current.values()].map((value) => ({ type: value.image ? 'image' as const : 'file' as const, size: value.byteLength })),
    ]
    const readInlineFallback = (file: File) => {
      if (!fitsComposerAttachmentBudget([...budgetItems(), { type: 'file', size: file.size }])) {
        setReadError(file.size > CHAT_USER_TURN_FILE_MAX_BYTES
          ? uiText('附件超出当前上传大小：{{name}}', { name: file.name })
          : uiText('附件超出当前单次上传数量或总大小。'))
        return
      }
      readInline(file, false)
    }
    const captureLocal = (file: File, fallbackToInline: boolean, onUnretained?: () => void) => {
      if (typeof capture !== 'function') {
        if (fallbackToInline) readInlineFallback(file)
        return
      }
      activeCaptures.current += 1
      syncReading()
      void Promise.resolve().then(() => capture(file)).then((captured) => {
        activeCaptures.current = Math.max(0, activeCaptures.current - 1)
        syncReading()
        if (!mounted.current) return
        if (captured) {
          const next = [...currentAttachments.current, { id: crypto.randomUUID(), value: captured, byteLength: captured.storedFile?.byteLength ?? file.size }]
          currentAttachments.current = next; setAttachments(next)
          return
        }
        if (fallbackToInline) readInlineFallback(file)
        else if (onUnretained) onUnretained()
        else setReadError(uiText('附件超出当前上传大小：{{name}}', { name: file.name }))
      }).catch(() => {
        activeCaptures.current = Math.max(0, activeCaptures.current - 1)
        syncReading()
        if (!mounted.current) return
        if (fallbackToInline) readInlineFallback(file)
        else setReadError(uiText('无法读取附件：{{name}}', { name: file.name }))
      })
    }
    setReadError(null)
    for (const file of files) {
      const image = file.type.startsWith('image/')
      if (image) {
        const supportedImage = (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type)
        const reportImageLimit = () => {
          if (!supportedImage) setReadError(uiText('暂不支持图片格式：{{name}}', { name: file.name }))
          else if (file.size > RUNTIME_PROMPT_IMAGE_MAX_BYTES) setReadError(uiText('附件超出当前上传大小：{{name}}', { name: file.name }))
          else setReadError(uiText('附件超出当前单次上传数量或总大小。'))
        }
        if (supportedImage && fitsComposerAttachmentBudget([...budgetItems(), { type: 'image', size: file.size }])) {
          readInline(file, true)
          continue
        }
        if (typeof capture === 'function') {
          captureLocal(file, false, reportImageLimit)
          continue
        }
        reportImageLimit()
        continue
      }
      captureLocal(file, true)
    }
    syncReading()
  }
  const submit = async () => {
    if (props.busy || submitting || saveController.current || reading || !props.allowEmpty && !text.trim() && !attachments.length && !originals.length && !retained.length) return
    setSubmitting(true); setReadError(null)
    const controller = originals.length ? new AbortController() : undefined
    saveController.current = controller
    try {
      await props.onSave({ note: text, attachments: attachments.map((attachment) => attachment.value), ...(controller ? { files: originals.map(item => item.file), signal: controller.signal } : {}), removeAttachmentIds: removed })
      if (mounted.current) { setText(''); setAttachments([]); setOriginals([]); currentAttachments.current = []; setRemoved([]) }
    } catch (failure) { if (mounted.current) setReadError(failure instanceof Error ? failure.message : uiText('批注未能保存，请重试。')) }
    finally { saveController.current = undefined; if (mounted.current) setSubmitting(false) }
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
    addFiles(Array.from(clipboard.files))
    const pastedText = clipboard.getData('text/plain')
    if (pastedText) {
      const field = event.currentTarget as HTMLInputElement
      const start = field.selectionStart ?? text.length
      const end = field.selectionEnd ?? start
      setText((value) => value.slice(0, start) + pastedText + value.slice(end))
    }
  }
  const openAttachment = async (item: DocumentAnnotationAttachment) => {
    setSaveOnly(null)
    try {
      if (item.type === 'file' && props.saveAttachment) { await props.saveAttachment(item.id); return }
      if (!props.readAttachment) return
      const attachment = await props.readAttachment(item.id)
      const source = `data:${attachment.mimeType || 'application/octet-stream'};base64,${attachment.content}`
      if (attachment.type === 'image') setPreview({ id: item.id, title: attachment.name, source })
      else { const anchor = document.createElement('a'); anchor.download = attachment.name; anchor.href = source; anchor.click() }
    } catch (failure) {
      setReadError(String(failure))
      if (item.type === 'image' && props.saveAttachment) setSaveOnly(item.id)
    }
  }
  const saveOriginal = (id: string) => {
    void props.saveAttachment?.(id).catch(failure => setReadError(String(failure)))
  }
  const draftAttachments = [
    ...retained.map((item) => ({ isImg: item.type === 'image', isFile: item.type !== 'image', name: item.name, short: item.name, remove: () => setRemoved((value) => [...value, item.id]) })),
    ...attachments.map((item) => ({ isImg: item.value.type === 'image', isFile: item.value.type !== 'image', name: item.value.name, short: item.value.name, remove: () => { const next = currentAttachments.current.filter((attachment) => attachment.id !== item.id); currentAttachments.current = next; setAttachments(next) } })),
    ...originals.map(({ id, file }) => {
      const isImg = file.type.startsWith('image/'), name = file.name || uiText('粘贴附件')
      return { isImg, isFile: !isImg, name, short: name, remove: () => setOriginals(current => current.filter(item => item.id !== id)) }
    }),
  ]
  const threadAttachments = [...(props.attachments ?? []), ...(props.replies ?? []).flatMap((reply) => reply.attachments ?? [])]
  const values: AnnotationTemplateValues = {
    rootRef: root, inputRef: input, width: '300px', edge: dragOver ? 'var(--accent)' : 'var(--border-subtle)', isCompose: props.mode === 'compose', isThread: props.mode === 'thread',
    hasQuote: Boolean(props.quote), quote: props.quote, value: text, onInput: (event) => setText((event.currentTarget as HTMLInputElement).value), composeKey: onKey, paste,
    placeholder: submitting || props.busy ? uiText('保存中…') : uiText('添加批注…'), clip: () => picker.current?.click(), enterColor: text.trim() || attachments.length || originals.length ? 'var(--accent)' : 'var(--text-faint)', hasAtts: Boolean(draftAttachments.length), atts: draftAttachments,
    by: uiText('你'), at: props.createdAt ? new Date(props.createdAt).toLocaleString() : uiText('刚刚'), close: props.onClose, comment: props.note,
    hasThreadAtts: Boolean(threadAttachments.length), threadAtts: threadAttachments.map((item) => ({ isImg: item.type === 'image', isFile: item.type !== 'image', name: item.name, short: item.name, aria: item.name, preview: () => { void openAttachment(item) } })),
    replies: props.replies?.map((reply) => ({ by: uiText('你'), at: new Date(reply.createdAt).toLocaleString(), text: reply.note })),
    reply: text, replyInput: (event) => setText((event.currentTarget as HTMLInputElement).value), replyKey: onKey, replyPaste: paste, replyClip: () => picker.current?.click(), canResolve: !props.resolved && !props.busy, resolve: props.onResolve,
    hasRatts: Boolean(draftAttachments.length), ratts: draftAttachments,
    dragOver: (event) => { if ((event.nativeEvent as DragEvent).dataTransfer?.types.includes('Files')) { event.preventDefault(); setDragOver(true) } },
    dragLeave: () => setDragOver(false), drop: (event) => { setDragOver(false); const files = (event.nativeEvent as DragEvent).dataTransfer?.files; if (files?.length) { event.preventDefault(); event.stopPropagation(); addFiles(Array.from(files)) } },
  }
  return <>
    <AnnotationTemplate values={values} slots={{ FileIcon: (value) => <FileTypeIcon path={typeof value.path === 'string' ? value.path : ''} size={12} /> }} />
    <input ref={picker} type="file" multiple hidden onChange={(event) => { addFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '' }} />
    {(readError || props.error || reading > 0) && <div role={readError || props.error ? 'alert' : 'status'} style={{ fontSize: 11.5, color: readError || props.error ? 'var(--danger)' : 'var(--text-faint)', padding: '5px 10px' }}>{readError || props.error || uiText('正在读取 {{count}} 个附件…', { count: reading })}</div>}
    {saveOnly && <button type="button" onClick={() => saveOriginal(saveOnly)}>{uiText('另存原件')}</button>}
    {preview && <div role="dialog" aria-label={preview.title} style={{ position: 'fixed', inset: 24, zIndex: 120, display: 'flex', flexDirection: 'column', background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 12, padding: 12 }}><div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>{props.saveAttachment && <button type="button" onClick={() => saveOriginal(preview.id)}>{uiText('另存原件')}</button>}<button type="button" onClick={() => setPreview(null)}>{uiText('关闭')}</button></div><img alt={preview.title} src={preview.source} style={{ flex: 1, minHeight: 0, objectFit: 'contain', maxWidth: '100%' }} /></div>}
  </>
}
